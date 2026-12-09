import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '@launchpad/db';
import { projectRouteId, routeUpstream } from '../src/caddy';
import { appContainerName } from '../src/docker-resources';
import { handleJob } from '../src/jobs';
import { Lock } from '../src/lock';
import { processDeployment } from '../src/pipeline';
import { reconcileAll, recoverStarting } from '../src/reconcile';
import { upstreamFor, type ReleaseHooks } from '../src/runtime';
import { httpViaCaddy, projectHostName } from './caddy-harness';
import { fixtureClone, nodeApp } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Interrupciones del worker en los puntos delicados del cambio de versión, con Docker, Caddy y
// Postgres reales.
//
// Cómo se simula que el worker "muere": un hook del pipeline que NUNCA resuelve. El pipeline se queda
// congelado en ese punto (sin ejecutar ningún catch ni finally, como si el proceso hubiera muerto) y
// el test hace lo que haría el worker al volver a arrancar: recoverStarting() + reconcileAll() con
// dependencias nuevas. El estado de BD, Docker y Caddy que se recupera es el real.

const ctx = createRuntimeContext();
const logs: string[] = [];
const log = (message: string) => logs.push(message);
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());
beforeEach(async () => {
  logs.length = 0;
  await ctx.reset();
});

// Hook que avisa al llegar y luego se queda colgado para siempre (= el proceso murió aquí).
function crashAt(point: keyof ReleaseHooks) {
  let reached!: () => void;
  const arrived = new Promise<void>((resolve) => (reached = resolve));
  const hooks: ReleaseHooks = {
    [point]: () => {
      reached();
      return new Promise<void>(() => {});
    },
  };
  return { hooks, arrived };
}

async function currentUpstream(projectId: string) {
  return routeUpstream(await ctx.caddy.getRoute(projectRouteId(projectId)));
}

async function containerExists(deploymentId: string) {
  return ctx.docker
    .getContainer(appContainerName(deploymentId))
    .inspect()
    .then(
      () => true,
      () => false,
    );
}

async function withV1(subdomain: string) {
  const proj = await ctx.newProject({ subdomain });
  const v1 = await ctx.deploy(proj.id, fixtureClone(nodeApp('v1')));
  expect(v1.status).toBe('running');
  return { proj, v1: v1.dep };
}

describe('interrupciones del worker durante el cambio de versión', () => {
  it('ANTES del cambio de ruta: la v2 se marca fallida, se borra su contenedor y la v1 sigue', async () => {
    const { proj, v1 } = await withV1('crash-before');
    const v2 = await ctx.newDeployment(proj.id);
    const crash = crashAt('beforeSwitch');
    void processDeployment(ctx.deps(fixtureClone(nodeApp('v2')), { hooks: crash.hooks }), v2.id);
    await crash.arrived;
    expect((await ctx.load(v2.id)).status).toBe('starting');
    expect(await containerExists(v2.id)).toBe(true);
    expect(await currentUpstream(proj.id)).toBe(upstreamFor(v1.id, v1.port));

    // "Reinicio" del worker.
    expect(await recoverStarting(ctx.deps(), log)).toBe(1);
    await reconcileAll(ctx.deps(), log);

    expect(await ctx.load(v2.id)).toMatchObject({
      status: 'failed',
      error: 'El worker se detuvo durante el arranque de la versión',
    });
    expect(await containerExists(v2.id)).toBe(false);
    expect((await ctx.load(v1.id)).status).toBe('running');
    expect((await httpViaCaddy(projectHostName('crash-before'))).body).toBe('v1');
  });

  it('DESPUÉS del cambio de ruta y ANTES de la transacción: la recuperación completa el cambio a v2', async () => {
    const { proj, v1 } = await withV1('crash-after-switch');
    const v2 = await ctx.newDeployment(proj.id);
    const crash = crashAt('afterSwitch');
    void processDeployment(ctx.deps(fixtureClone(nodeApp('v2')), { hooks: crash.hooks }), v2.id);
    await crash.arrived;
    // Estado intermedio real: Caddy ya sirve v2, pero la BD aún dice v1 running / v2 starting.
    expect((await httpViaCaddy(projectHostName('crash-after-switch'))).body).toBe('v2');
    expect((await ctx.load(v1.id)).status).toBe('running');
    expect((await ctx.load(v2.id)).status).toBe('starting');

    expect(await recoverStarting(ctx.deps(), log)).toBe(1);
    await reconcileAll(ctx.deps(), log);

    expect((await ctx.load(v2.id)).status).toBe('running');
    expect((await ctx.load(v1.id)).status).toBe('stopped');
    expect(await containerExists(v1.id)).toBe(false);
    expect((await ctx.load(v2.id)).log).toContain('completado por la recuperación');
    expect((await httpViaCaddy(projectHostName('crash-after-switch'))).body).toBe('v2');
  });

  it('DESPUÉS de la transacción (sin parar la v1): la reconciliación retira el contenedor viejo', async () => {
    const { proj, v1 } = await withV1('crash-after-commit');
    const v2 = await ctx.newDeployment(proj.id);
    const crash = crashAt('afterCommit');
    void processDeployment(ctx.deps(fixtureClone(nodeApp('v2')), { hooks: crash.hooks }), v2.id);
    await crash.arrived;
    expect((await ctx.load(v2.id)).status).toBe('running');
    expect(await containerExists(v1.id)).toBe(true); // la v1 sigue viva: el worker murió antes de pararla

    expect(await recoverStarting(ctx.deps(), log)).toBe(0);
    const result = await reconcileAll(ctx.deps(), log);
    expect(result.results[proj.id]).toBe('fixed');
    expect(await containerExists(v1.id)).toBe(false);
    expect((await httpViaCaddy(projectHostName('crash-after-commit'))).body).toBe('v2');
  });

  it('primer deploy interrumpido antes del cambio de ruta: queda fallido y sin ruta (404)', async () => {
    const proj = await ctx.newProject({ subdomain: 'crash-first' });
    const dep = await ctx.newDeployment(proj.id);
    const crash = crashAt('beforeSwitch');
    void processDeployment(ctx.deps(fixtureClone(nodeApp('v1')), { hooks: crash.hooks }), dep.id);
    await crash.arrived;
    await recoverStarting(ctx.deps(), log);
    await reconcileAll(ctx.deps(), log);
    expect((await ctx.load(dep.id)).status).toBe('failed');
    expect((await httpViaCaddy(projectHostName('crash-first'))).status).toBe(404);
  });

  it('la transacción de Postgres falla tras cambiar la ruta: el deploy queda pendiente y se completa después', async () => {
    const { proj, v1 } = await withV1('tx-fails');
    const v2 = await ctx.newDeployment(proj.id);
    // BD que falla SOLO en transacciones (el commit del cambio de versión), como una caída de Postgres.
    const flaky = new Proxy(ctx.db, {
      get(target, prop, receiver) {
        if (prop === 'transaction')
          return () => Promise.reject(new Error('conexión con Postgres perdida'));
        return Reflect.get(target, prop, receiver) as unknown;
      },
    }) as Db;
    const status = await processDeployment(
      ctx.deps(fixtureClone(nodeApp('v2')), { db: flaky }),
      v2.id,
    );
    expect(status).toBe('starting');
    expect((await ctx.load(v2.id)).status).toBe('starting');
    expect((await ctx.load(v1.id)).status).toBe('running');
    // Nadie se queda sin servicio: Caddy ya apunta a la v2, que está sana.
    expect((await httpViaCaddy(projectHostName('tx-fails'))).body).toBe('v2');

    // La siguiente vuelta de recuperación (con la BD ya bien) lo completa.
    await recoverStarting(ctx.deps(), log);
    expect((await ctx.load(v2.id)).status).toBe('running');
    expect((await ctx.load(v1.id)).status).toBe('stopped');
    expect(await containerExists(v1.id)).toBe(false);
  });

  it('un arranque (start) interrumpido devuelve la versión a stopped, no a failed', async () => {
    const proj = await ctx.newProject({ subdomain: 'crash-start' });
    const { dep } = await ctx.deploy(proj.id, fixtureClone(nodeApp('v1')));
    await handleJob(ctx.deps(), { kind: 'stop', projectId: proj.id }, log);
    const crash = crashAt('beforeSwitch');
    void handleJob(
      ctx.deps(undefined, { hooks: crash.hooks }),
      { kind: 'start', projectId: proj.id },
      log,
    );
    await crash.arrived;
    await recoverStarting(ctx.deps(), log);
    await reconcileAll(ctx.deps(), log);
    expect((await ctx.load(dep.id)).status).toBe('stopped');
    expect((await httpViaCaddy(projectHostName('crash-start'))).status).toBe(503);
  });
});

describe('reconciliación concurrente', () => {
  it('una reconciliación en mitad de un cambio de versión NO lo revierte', async () => {
    const { proj } = await withV1('concurrent');
    const v2 = await ctx.newDeployment(proj.id);
    let reached!: () => void;
    let resume!: () => void;
    const arrived = new Promise<void>((resolve) => (reached = resolve));
    const paused = new Promise<void>((resolve) => (resume = resolve));
    const hooks: ReleaseHooks = {
      afterSwitch: async () => {
        reached();
        await paused;
      },
    };
    const deploying = processDeployment(ctx.deps(fixtureClone(nodeApp('v2')), { hooks }), v2.id);
    await arrived;

    // Ruta ya en v2 y BD todavía con v1 running: el peor momento para reconciliar.
    const result = await reconcileAll(ctx.deps(), log);
    expect(result.results[proj.id]).toBe('skipped-starting');
    expect(await currentUpstream(proj.id)).toBe(upstreamFor(v2.id, 8080));
    expect((await httpViaCaddy(projectHostName('concurrent'))).body).toBe('v2');

    resume();
    expect(await deploying).toBe('running');
    expect((await httpViaCaddy(projectHostName('concurrent'))).body).toBe('v2');
  });

  it('el tick periódico se salta la vuelta mientras un job tiene el cerrojo', async () => {
    const lock = new Lock();
    let release!: () => void;
    const job = lock.run(() => new Promise<void>((resolve) => (release = resolve)));
    let ran = false;
    expect(
      await lock.tryRun(async () => {
        ran = true;
      }),
    ).toBeUndefined();
    expect(ran).toBe(false);
    release();
    await job;
    expect(await lock.tryRun(async () => 'ok')).toBe('ok');
  });
});
