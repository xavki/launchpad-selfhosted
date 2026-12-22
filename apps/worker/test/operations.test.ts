import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { project } from '@launchpad/db';
import { managedDbVolumeName } from '@launchpad/shared';
import { projectRouteId } from '../src/caddy';
import { appContainerName, ensureDbVolume, projectNetworkName } from '../src/docker-resources';
import { handleJob } from '../src/jobs';
import { processDeployment } from '../src/pipeline';
import { reconcileAll } from '../src/reconcile';
import { cleanupProject } from '../src/runtime';
import { httpViaCaddy, projectHostName, TEST, waitForCaddy } from './caddy-harness';
import { failingOnce, fixtureClone, nodeApp } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Operaciones sobre proyectos con Docker y Caddy reales: parar, arrancar, limpiar, sincronizar,
// idempotencia ante jobs duplicados, propiedad de recursos y reconciliación.

const ctx = createRuntimeContext();
const logs: string[] = [];
const log = (message: string) => logs.push(message);
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());
beforeEach(async () => {
  logs.length = 0;
  await ctx.reset();
});

async function exists(name: string) {
  return ctx.docker
    .getContainer(name)
    .inspect()
    .then(
      () => true,
      () => false,
    );
}

describe('parar y arrancar', () => {
  it('parar: página 503 propia, contenedor retirado; arrancar: vuelve la misma versión. Jobs duplicados no rompen nada', async () => {
    const proj = await ctx.newProject({ subdomain: 'stopstart' });
    const { dep } = await ctx.deploy(proj.id, fixtureClone(nodeApp('activa')));
    expect(dep.status).toBe('running');

    expect(await handleJob(ctx.deps(), { kind: 'stop', projectId: proj.id }, log)).toBe('stopped');
    // Duplicado: no hace nada.
    expect(await handleJob(ctx.deps(), { kind: 'stop', projectId: proj.id }, log)).toBe(
      'not-running',
    );
    const stoppedRes = await httpViaCaddy(projectHostName('stopstart'));
    expect(stoppedRes.status).toBe(503);
    expect(stoppedRes.body).toContain('Aplicación detenida');
    expect(stoppedRes.headers['retry-after']).toBe('120');
    expect(await exists(appContainerName(dep.id))).toBe(false);
    expect((await ctx.load(dep.id)).status).toBe('stopped');
    expect((await ctx.load(dep.id)).log).toContain('Parado por el administrador');

    expect(await handleJob(ctx.deps(), { kind: 'start', projectId: proj.id }, log)).toBe('running');
    expect(await handleJob(ctx.deps(), { kind: 'start', projectId: proj.id }, log)).toBe(
      'already-running',
    );
    expect((await ctx.load(dep.id)).status).toBe('running');
    expect((await httpViaCaddy(projectHostName('stopstart'))).body).toBe('activa');
  });

  it('arrancar sin ninguna versión anterior falla con un mensaje claro', async () => {
    const proj = await ctx.newProject();
    expect(await handleJob(ctx.deps(), { kind: 'start', projectId: proj.id }, log)).toMatch(
      /No hay ninguna versión anterior/,
    );
  });
});

describe('jobs duplicados e idempotencia', () => {
  it('el mismo deploy procesado dos veces a la vez: uno se ejecuta y el otro se descarta', async () => {
    const proj = await ctx.newProject({ subdomain: 'dup' });
    const dep = await ctx.newDeployment(proj.id);
    const clone = fixtureClone(nodeApp('una vez'));
    const results = await Promise.all([
      processDeployment(ctx.deps(clone), dep.id),
      processDeployment(ctx.deps(clone), dep.id),
    ]);
    expect(results.sort()).toEqual(['running', 'skipped']);
    const containers = await ctx.docker.listContainers({
      filters: { label: [`launchpad.project=${proj.id}`] },
    });
    expect(containers).toHaveLength(1);
  });

  it('acepta los jobs antiguos de la Fase 2 ({ deploymentId }) y descarta datos inválidos', async () => {
    const proj = await ctx.newProject({ subdomain: 'legacy' });
    const dep = await ctx.newDeployment(proj.id);
    expect(await handleJob(ctx.deps(fixtureClone('static')), { deploymentId: dep.id }, log)).toBe(
      'running',
    );
    expect(await handleJob(ctx.deps(), { kind: 'borrar-todo', projectId: proj.id }, log)).toBe(
      'invalid',
    );
    expect(await handleJob(ctx.deps(), { kind: 'stop', projectId: '../../etc' }, log)).toBe(
      'invalid',
    );
  });
});

describe('limpieza al borrar un proyecto', () => {
  it('borra ruta, contenedores y red; es idempotente y se niega si el proyecto existe', async () => {
    const proj = await ctx.newProject({ subdomain: 'borrame' });
    const { dep } = await ctx.deploy(proj.id, fixtureClone('static'));
    expect(dep.status).toBe('running');

    await expect(cleanupProject(ctx.deps(), proj.id)).rejects.toThrow(/sigue existiendo/);
    expect((await httpViaCaddy(projectHostName('borrame'))).status).toBe(200);

    await ctx.db.delete(project).where(eq(project.id, proj.id));
    expect(await cleanupProject(ctx.deps(), proj.id)).toEqual({
      route: true,
      containers: 1,
      network: true,
      // Sin BD gestionada (Fase 7): no hay nada que retirar.
      database: false,
    });
    expect(await cleanupProject(ctx.deps(), proj.id)).toEqual({
      route: false,
      containers: 0,
      network: false,
      database: false,
    });
    expect((await httpViaCaddy(projectHostName('borrame'))).status).toBe(404);
    expect(await exists(appContainerName(dep.id))).toBe(false);
    await expect(ctx.docker.getNetwork(projectNetworkName(proj.id)).inspect()).rejects.toThrow();
    // La imagen se conserva (la limpieza de imágenes es de la Fase 8).
    await ctx.docker.getImage(dep.imageTag!).inspect();
  });
});

describe('limpieza con un servicio que falla un momento', () => {
  it('insiste: el proyecto ya no existe, así que nadie más retiraría su app', async () => {
    const proj = await ctx.newProject({ subdomain: 'insiste' });
    const { dep } = await ctx.deploy(proj.id, fixtureClone('static'));
    expect(dep.status).toBe('running');
    await ctx.db.delete(project).where(eq(project.id, proj.id));

    const deps = ctx.deps();
    const result = await cleanupProject(
      {
        ...deps,
        db: failingOnce(deps.db, 'select'),
        caddy: failingOnce(deps.caddy, 'deleteRoute'),
        // Al buscar sus contenedores y, después, al ir a retirar el que hay.
        docker: failingOnce(failingOnce(deps.docker, 'listContainers'), 'getContainer'),
      },
      proj.id,
    );
    expect(result).toMatchObject({ route: true, containers: 1, network: true });
    expect((await httpViaCaddy(projectHostName('insiste'))).status).toBe(404);
    expect(await exists(appContainerName(dep.id))).toBe(false);
  });

  it('si algo no hay forma de retirarlo, retira lo demás y dice qué queda', async () => {
    const proj = await ctx.newProject({ subdomain: 'atascado' });
    const { dep } = await ctx.deploy(proj.id, fixtureClone('static'));
    const volume = managedDbVolumeName(proj.id);
    await ensureDbVolume(ctx.docker, proj.id, volume);
    await ctx.db.delete(project).where(eq(project.id, proj.id));

    const remove = () => Promise.reject(new Error('device or resource busy'));
    const stuck = new Proxy(ctx.docker, {
      get(target, prop) {
        if (prop !== 'getContainer') return Reflect.get(target, prop) as unknown;
        return (id: string) => Object.assign(target.getContainer(id), { remove });
      },
    });
    const job = { kind: 'cleanup', projectId: proj.id } as const;
    expect(await handleJob({ ...ctx.deps(), docker: stuck }, job, log)).toMatch(
      /^failed: Quedan restos.*device or resource busy/,
    );
    expect(await exists(appContainerName(dep.id))).toBe(true);
    expect((await httpViaCaddy(projectHostName('atascado'))).status).toBe(404);
    await expect(ctx.docker.getNetwork(projectNetworkName(proj.id)).inspect()).rejects.toThrow();
    await expect(ctx.docker.getVolume(volume).inspect()).rejects.toThrow();
  }, 90_000);
});

describe('SEGURIDAD: propiedad de los recursos', () => {
  it('un contenedor ajeno con el nombre esperado no se toca: el deploy falla', async () => {
    const proj = await ctx.newProject({ subdomain: 'ajeno' });
    const dep = await ctx.newDeployment(proj.id);
    // Alguien (otro servicio de la VM) tiene un contenedor con ese nombre, sin etiquetas.
    const foreign = await ctx.docker.createContainer({
      name: appContainerName(dep.id),
      Image: 'busybox:1.37',
      Cmd: ['sleep', '600'],
    });
    await foreign.start();
    try {
      const status = await processDeployment(ctx.deps(fixtureClone('static')), dep.id);
      expect(status).toBe('failed');
      expect((await ctx.load(dep.id)).error).toBe('Error interno del worker (ver logs del worker)');
      const info = await foreign.inspect();
      expect(info.State.Running).toBe(true);
    } finally {
      await foreign.remove({ force: true });
    }
  });

  it('etiquetas de Launchpad pero de otro proyecto (inexistente): ni la limpieza ni la reconciliación lo borran', async () => {
    const proj = await ctx.newProject({ subdomain: 'victima' });
    // Un proyecto que no está en la BD: la reconciliación solo avisa, nunca borra.
    const other = { id: '00000000-0000-4000-8000-000000000abc' };
    const decoy = await ctx.docker.createContainer({
      name: `lp-app-00000000-0000-4000-8000-${Date.now().toString().padStart(12, '0').slice(-12)}`,
      Image: 'busybox:1.37',
      Cmd: ['sleep', '600'],
      Labels: {
        'launchpad.managed': 'true',
        'launchpad.role': 'app',
        'launchpad.project': other.id,
        'launchpad.deployment': 'x',
      },
    });
    await decoy.start();
    try {
      await ctx.db.delete(project).where(eq(project.id, proj.id));
      await cleanupProject(ctx.deps(), proj.id);
      await reconcileAll(ctx.deps(), log);
      expect((await decoy.inspect()).State.Running).toBe(true);
    } finally {
      await decoy.remove({ force: true });
    }
  });

  it('etiquetas correctas de un proyecto existente pero otro nombre: la reconciliación no lo borra', async () => {
    const proj = await ctx.newProject({ subdomain: 'nombre-raro' });
    const odd = await ctx.docker.createContainer({
      name: `otro-servicio-${Date.now()}`,
      Image: 'busybox:1.37',
      Cmd: ['sleep', '600'],
      Labels: {
        'launchpad.managed': 'true',
        'launchpad.role': 'app',
        'launchpad.project': proj.id,
        'launchpad.deployment': '00000000-0000-4000-8000-000000000def',
      },
    });
    await odd.start();
    try {
      await reconcileAll(ctx.deps(), log);
      await cleanupProject(ctx.deps(), proj.id).catch(() => {});
      expect((await odd.inspect()).State.Running).toBe(true);
    } finally {
      await odd.remove({ force: true });
    }
  });

  it('una red ajena con el nombre de la red del proyecto no se reutiliza ni se borra', async () => {
    const proj = await ctx.newProject({ subdomain: 'redajena' });
    const network = await ctx.docker.createNetwork({ Name: projectNetworkName(proj.id) });
    try {
      const { status, dep } = await ctx.deploy(proj.id, fixtureClone('static'));
      expect(status).toBe('failed');
      expect(dep.error).toBe('Error interno del worker (ver logs del worker)');
      await ctx.db.delete(project).where(eq(project.id, proj.id));
      await expect(cleanupProject(ctx.deps(), proj.id)).rejects.toThrow(
        /no gestionado por Launchpad/,
      );
      await network.inspect();
    } finally {
      await network.remove();
    }
  });

  it('los contenedores que no son de Launchpad siguen igual tras limpiar y reconciliar', async () => {
    const before = (await ctx.docker.listContainers({ all: true }))
      .filter((c) => c.Labels['launchpad.managed'] !== 'true')
      .map((c) => `${c.Id}:${c.State}`)
      .sort();
    const proj = await ctx.newProject({ subdomain: 'neutral' });
    await ctx.deploy(proj.id, fixtureClone('static'));
    await ctx.db.delete(project).where(eq(project.id, proj.id));
    await cleanupProject(ctx.deps(), proj.id);
    await reconcileAll(ctx.deps(), log);
    const after = (await ctx.docker.listContainers({ all: true }))
      .filter((c) => c.Labels['launchpad.managed'] !== 'true')
      .map((c) => `${c.Id}:${c.State}`)
      .sort();
    expect(after).toEqual(before);
  });

  it('un subdominio reservado por entorno (n8n) nunca se publica aunque esté en la BD', async () => {
    const proj = await ctx.newProject({ subdomain: 'n8n' });
    const { status, dep } = await ctx.deploy(proj.id, fixtureClone('static'));
    expect(status).toBe('failed');
    expect(dep.error).toMatch(/reservado/);
    expect(await ctx.caddy.getRoute(projectRouteId(proj.id))).toBeNull();
  });
});

describe('reconciliación', () => {
  it('si Caddy se reinicia (pierde las rutas), la reconciliación las restaura', async () => {
    const a = await ctx.newProject({ subdomain: 'rec-a' });
    const b = await ctx.newProject({ subdomain: 'rec-b' });
    await ctx.deploy(a.id, fixtureClone(nodeApp('A')));
    await ctx.deploy(b.id, fixtureClone(nodeApp('B')));
    await handleJob(ctx.deps(), { kind: 'stop', projectId: b.id }, log);

    await ctx.docker.getContainer(TEST.caddyName).restart();
    await waitForCaddy();
    expect((await httpViaCaddy(projectHostName('rec-a'))).status).toBe(404);

    const result = await reconcileAll(ctx.deps(), log);
    expect(result.results[a.id]).toBe('fixed');
    expect((await httpViaCaddy(projectHostName('rec-a'))).body).toBe('A');
    expect((await httpViaCaddy(projectHostName('rec-b'))).status).toBe(503);
    // Segunda pasada: nada que corregir.
    expect((await reconcileAll(ctx.deps(), log)).results[a.id]).toBe('ok');
  });

  it('vuelve a arrancar un contenedor en marcha que se paró, y cambia la ruta si cambia el subdominio', async () => {
    const proj = await ctx.newProject({ subdomain: 'antes' });
    const { dep } = await ctx.deploy(proj.id, fixtureClone(nodeApp('X')));
    await ctx.docker.getContainer(appContainerName(dep.id)).stop({ t: 1 });

    await ctx.db.update(project).set({ subdomain: 'despues' }).where(eq(project.id, proj.id));
    expect(await handleJob(ctx.deps(), { kind: 'sync', projectId: proj.id }, log)).toBe('fixed');
    expect((await ctx.docker.getContainer(appContainerName(dep.id)).inspect()).State.Running).toBe(
      true,
    );
    // Da tiempo a que el proceso escuche tras el arranque.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect((await httpViaCaddy(projectHostName('despues'))).body).toBe('X');
    expect((await httpViaCaddy(projectHostName('antes'))).status).toBe(404);
  });

  it('avisa de recursos de proyectos inexistentes pero no los borra', async () => {
    const proj = await ctx.newProject({ subdomain: 'huerfano' });
    const { dep } = await ctx.deploy(proj.id, fixtureClone('static'));
    await ctx.db.delete(project).where(eq(project.id, proj.id));
    const result = await reconcileAll(ctx.deps(), log);
    expect(result.orphanRoutes).toEqual([proj.id]);
    expect(result.orphanContainers).toBe(1);
    expect(await exists(appContainerName(dep.id))).toBe(true);
    expect(logs.join('\n')).toContain('no se borran automáticamente');
  });
});
