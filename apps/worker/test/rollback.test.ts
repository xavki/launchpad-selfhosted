import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deployment, project, type DeploymentRow } from '@launchpad/db';
import type { Alerter } from '../src/alerts';
import type { CloneFn } from '../src/git';
import { handleJob } from '../src/jobs';
import { processDeployment } from '../src/pipeline';
import { consumePendingRedeploys } from '../src/redeploy';
import { appContainerName } from '../src/docker-resources';
import { httpViaCaddy, projectHostName, underLoad } from './caddy-harness';
import { fixtureClone, nodeApp } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Rollback y push pendiente con Docker y Caddy REALES.

const ctx = createRuntimeContext();
const logs: string[] = [];
const log = (message: string) => logs.push(message);
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());
beforeEach(async () => {
  logs.length = 0;
  await ctx.reset();
});

// Crea el deploy de rollback igual que la API (POST /api/deployments/:id/rollback).
async function rollbackRow(source: DeploymentRow) {
  const [row] = await ctx.db
    .insert(deployment)
    .values({
      projectId: source.projectId,
      trigger: 'rollback',
      sourceDeploymentId: source.id,
      branch: source.branch,
      port: source.port,
      type: source.type,
      healthcheckPath: source.healthcheckPath,
      imageTag: source.imageTag,
      commitSha: source.commitSha,
    })
    .returning();
  return row!;
}

describe('rollback', () => {
  it('v2 → v1 sin clonar ni construir, sin peticiones fallidas, con la imagen de v1', async () => {
    const proj = await ctx.newProject({ subdomain: 'rollback' });
    const v1 = await ctx.deploy(proj.id, fixtureClone(nodeApp('v1')));
    const v2 = await ctx.deploy(proj.id, fixtureClone(nodeApp('v2')));
    expect([v1.status, v2.status]).toEqual(['running', 'running']);
    expect((await ctx.load(v1.dep.id)).type).toBe('node');

    const row = await rollbackRow(await ctx.load(v1.dep.id));
    const clones: string[] = [];
    const spyClone: CloneFn = async (url) => {
      clones.push(url);
      return { code: 1, aborted: false };
    };
    const { value: status, results } = await underLoad(projectHostName('rollback'), () =>
      processDeployment(ctx.deps(spyClone), row.id),
    );
    expect(status, (await ctx.load(row.id)).log ?? '').toBe('running');
    expect(clones).toEqual([]);
    const failures = results.filter((r) => r.status !== 200);
    expect(failures).toEqual([]);
    const bodies = results.map((r) => r.body);
    const firstV1 = bodies.indexOf('v1');
    expect(firstV1).toBeGreaterThan(0);
    expect(bodies.slice(firstV1).every((b) => b === 'v1')).toBe(true);

    const done = await ctx.load(row.id);
    expect(done).toMatchObject({
      status: 'running',
      imageTag: v1.dep.imageTag,
      trigger: 'rollback',
    });
    expect(done.log).toContain('sin clonar ni construir');
    expect((await ctx.load(v2.dep.id)).status).toBe('stopped');
    expect((await httpViaCaddy(projectHostName('rollback'))).body).toBe('v1');
    console.log(
      `[evidencia] rollback v2→v1: ${results.length} peticiones, ${failures.length} fallos, clones=${clones.length}`,
    );
  });

  it('si la imagen ya no existe, falla con un mensaje claro y la versión actual sigue', async () => {
    const proj = await ctx.newProject({ subdomain: 'rb-missing' });
    const v1 = await ctx.deploy(proj.id, fixtureClone(nodeApp('v1')));
    const v2 = await ctx.deploy(proj.id, fixtureClone(nodeApp('v2')));
    await ctx.docker.getImage(v1.dep.imageTag!).remove({ force: true });
    const row = await rollbackRow(await ctx.load(v1.dep.id));
    expect(await processDeployment(ctx.deps(), row.id)).toBe('failed');
    expect((await ctx.load(row.id)).error).toMatch(/ya no existe en Docker/);
    expect((await ctx.load(v2.dep.id)).status).toBe('running');
    expect((await httpViaCaddy(projectHostName('rb-missing'))).body).toBe('v2');
  });

  it('SEGURIDAD: una imagen etiquetada para OTRO proyecto se rechaza aunque la BD apunte a ella', async () => {
    const victim = await ctx.newProject({ subdomain: 'rb-victim' });
    const other = await ctx.newProject({ subdomain: 'rb-other' });
    const theirs = await ctx.deploy(other.id, fixtureClone(nodeApp('ajena')));
    const mine = await ctx.deploy(victim.id, fixtureClone(nodeApp('mía')));
    // BD manipulada: un deploy "stopped" del proyecto víctima que apunta a la imagen del otro.
    const [forged] = await ctx.db
      .insert(deployment)
      .values({
        projectId: victim.id,
        branch: 'main',
        port: 8080,
        status: 'stopped',
        runningAt: new Date(),
        imageTag: theirs.dep.imageTag,
        type: 'node',
      })
      .returning();
    const row = await rollbackRow(forged!);
    expect(await processDeployment(ctx.deps(), row.id)).toBe('failed');
    expect((await ctx.load(row.id)).error).toMatch(/no pertenece a este proyecto/);
    expect((await ctx.load(mine.dep.id)).status).toBe('running');
    await expect(ctx.docker.getContainer(appContainerName(row.id)).inspect()).rejects.toThrow();
  });

  it('usa el tipo y el healthcheck de la versión de origen, no los actuales del proyecto', async () => {
    const proj = await ctx.newProject({ subdomain: 'rb-type' });
    const v1 = await ctx.deploy(proj.id, fixtureClone('static'));
    await ctx.deploy(proj.id, fixtureClone(nodeApp('v2')));
    // El proyecto ahora "es" dockerfile y su healthcheck apunta a una ruta que v1 no tiene.
    await ctx.db
      .update(project)
      .set({ type: 'dockerfile', healthcheckPath: '/no-existe' })
      .where(eq(project.id, proj.id));
    const row = await rollbackRow(await ctx.load(v1.dep.id));
    expect(await processDeployment(ctx.deps(), row.id)).toBe('running');
    expect((await ctx.load(row.id)).healthCheck).toBe('generated');
    expect((await httpViaCaddy(projectHostName('rb-type'))).body).toContain(
      'sitio estático de prueba',
    );
  });
});

describe('SEGURIDAD: un push no deshace una parada manual ni una pausa', () => {
  it('push agrupado + Parar antes de que corra: el deploy agrupado se descarta y la app sigue parada (503)', async () => {
    const proj = await ctx.newProject({ subdomain: 'stop-race' });
    const enqueued: string[] = [];
    const deps = ctx.deps(fixtureClone(nodeApp('v1')), {
      enqueue: async (id) => void enqueued.push(id),
    });
    // D1 en marcha con un push pendiente: al terminar, el worker encola D2.
    const d1 = await ctx.newDeployment(proj.id);
    await ctx.db.update(project).set({ redeployRequested: true }).where(eq(project.id, proj.id));
    expect(await handleJob(deps, { kind: 'deploy', deploymentId: d1.id }, log)).toBe('running');
    expect(enqueued).toHaveLength(1);
    // El administrador pulsa Parar; el job de parar corre ANTES que D2 (va antes en la cola).
    expect(await handleJob(deps, { kind: 'stop', projectId: proj.id }, log)).toBe('stopped');
    // Ahora llega el turno de D2: debe descartarse sin arrancar nada (y sin alerta de deploy fallido).
    const alerts: unknown[] = [];
    const alerter = {
      notify: async (a: unknown) => (alerts.push(a), 'sent'),
    } as unknown as Alerter;
    expect(await processDeployment({ ...deps, alerter }, enqueued[0]!)).toBe('discarded');
    expect(alerts).toEqual([]);
    expect((await ctx.load(enqueued[0]!)).status).toBe('discarded');
    expect((await ctx.load(enqueued[0]!)).error).toMatch(/proyecto está parado/);
    const res = await httpViaCaddy(projectHostName('stop-race'));
    expect(res.status).toBe(503);
    const containers = await ctx.docker.listContainers({
      all: true,
      filters: { label: [`launchpad.project=${proj.id}`, 'launchpad.role=app'] },
    });
    expect(containers).toEqual([]);
  });

  it('push encolado y después deploy automático desactivado: se descarta sin construir', async () => {
    const proj = await ctx.newProject({ subdomain: 'auto-off-race' });
    const queued = await ctx.newDeployment(proj.id, { trigger: 'webhook' });
    await ctx.db.update(project).set({ autoDeploy: false }).where(eq(project.id, proj.id));
    const clones: string[] = [];
    const alerts: unknown[] = [];
    const alerter = {
      notify: async (a: unknown) => (alerts.push(a), 'sent'),
    } as unknown as Alerter;
    expect(
      await processDeployment(ctx.deps(fixtureClone('static', clones), { alerter }), queued.id),
    ).toBe('discarded');
    // Descartado a propósito: no es un fallo y no se avisa a Discord.
    expect(await ctx.load(queued.id)).toMatchObject({ status: 'discarded' });
    expect((await ctx.load(queued.id)).error).toMatch(/deploy automático está desactivado/);
    expect(clones).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it('un deploy MANUAL sí se hace aunque el proyecto esté parado (decisión del administrador)', async () => {
    const proj = await ctx.newProject({ subdomain: 'manual-stopped' });
    await ctx.newDeployment(proj.id, { status: 'stopped', runningAt: new Date() });
    const manual = await ctx.newDeployment(proj.id);
    expect(await processDeployment(ctx.deps(fixtureClone('static')), manual.id)).toBe('running');
  });
});

describe('push pendiente (agrupado)', () => {
  it('al terminar un deploy, el worker encola UN deploy más si se pidió (y solo con deploy automático)', async () => {
    const proj = await ctx.newProject({ subdomain: 'pending' });
    const enqueued: string[] = [];
    const deps = ctx.deps(fixtureClone(nodeApp('v1')), {
      enqueue: async (id) => void enqueued.push(id),
    });
    const first = await ctx.newDeployment(proj.id);
    await ctx.db.update(project).set({ redeployRequested: true }).where(eq(project.id, proj.id));
    expect(await handleJob(deps, { kind: 'deploy', deploymentId: first.id }, log)).toBe('running');
    expect(enqueued).toHaveLength(1);
    const [next] = await ctx.db.select().from(deployment).where(eq(deployment.id, enqueued[0]!));
    expect(next).toMatchObject({ trigger: 'webhook', status: 'queued' });
    const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(row!.redeployRequested).toBe(false);

    // Segundo deploy: ya no hay nada pendiente → no encola otro.
    expect(await handleJob(deps, { kind: 'deploy', deploymentId: next!.id }, log)).toBe('running');
    expect(enqueued).toHaveLength(1);
  });

  it('con el deploy automático pausado (tras un rollback) no se consume', async () => {
    const proj = await ctx.newProject({ subdomain: 'pending-off' });
    await ctx.db
      .update(project)
      .set({ redeployRequested: true, autoDeploy: false })
      .where(eq(project.id, proj.id));
    const enqueued: string[] = [];
    expect(
      await consumePendingRedeploys(
        { db: ctx.db, enqueue: async (id) => void enqueued.push(id) },
        log,
      ),
    ).toEqual([]);
    expect(enqueued).toEqual([]);
  });

  it('red de seguridad del tick: pendiente y sin deploy activo → encola; con uno activo → espera', async () => {
    const proj = await ctx.newProject({ subdomain: 'pending-tick' });
    await ctx.db.update(project).set({ redeployRequested: true }).where(eq(project.id, proj.id));
    const active = await ctx.newDeployment(proj.id, { status: 'building' });
    const enqueued: string[] = [];
    const deps = { db: ctx.db, enqueue: async (id: string) => void enqueued.push(id) };
    expect(await consumePendingRedeploys(deps, log)).toEqual([]);
    await ctx.db.update(deployment).set({ status: 'failed' }).where(eq(deployment.id, active.id));
    const created = await consumePendingRedeploys(deps, log);
    expect(created).toHaveLength(1);
    expect(enqueued).toEqual(created);
  });
});
