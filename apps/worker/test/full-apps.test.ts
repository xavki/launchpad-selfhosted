import type Docker from 'dockerode';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { project } from '@launchpad/db';
import { MANAGED_DB_IMAGE, MANAGED_DB_NAME, managedDbContainerName } from '@launchpad/shared';
import { projectRouteId } from '../src/caddy';
import { assertSafeSpec, buildReleaseContainerSpec } from '../src/container-spec';
import {
  appContainerName,
  dbNetworkName,
  projectNetworkName,
  releaseContainerName,
} from '../src/docker-resources';
import { demux } from '../src/health';
import { createManagedDb, psqlAdmin } from '../src/managed-db';
import { processDeployment } from '../src/pipeline';
import { resolveLimits, RuntimeError } from '../src/runtime';
import { fixtureClone, insertEnvVar, insertManagedDb, TEST_KEYS } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Fase 9: apps completas (build target, release command, límites y estrategia por proyecto), con Docker,
// Postgres y Caddy reales.

const ctx = createRuntimeContext();

beforeAll(() => ctx.setup(), 120_000);
afterAll(() => ctx.teardown(), 120_000);
beforeEach(() => ctx.reset(), 120_000);

async function exec(docker: Docker, container: string, cmd: string[]) {
  const execution = await docker
    .getContainer(container)
    .exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const stream = await execution.start({});
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve());
    stream.on('error', reject);
  });
  return demux(Buffer.concat(chunks)).trim();
}

// Dockerfile multi-stage en el que la web NO es la última etapa.
const SERVE = 'CMD ["sh", "-c", "exec httpd -f -p \\"$PORT\\" -h /www"]';
export function multiStage(extra: Record<string, string> = {}): Record<string, string> {
  return {
    Dockerfile: [
      'FROM busybox:1.37 AS base',
      'RUN mkdir /www',
      'FROM base AS web',
      'RUN echo web > /www/index.html',
      'USER 65534:65534',
      SERVE,
      'FROM base AS migrate',
      'RUN echo migrate > /www/index.html',
      'USER 65534:65534',
      'CMD ["sh", "-c", "echo migrando; exit 0"]',
    ].join('\n'),
    ...extra,
  };
}

describe('build target', () => {
  it('construye la etapa elegida y no la última; el deploy guarda la etapa', async () => {
    const proj = await ctx.newProject({ buildTarget: 'web' });
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(status).toBe('running');
    expect(dep.buildTarget).toBe('web');
    expect(dep.log).toContain('Etapa del Dockerfile: web');
    expect(await exec(ctx.docker, appContainerName(dep.id), ['cat', '/www/index.html'])).toBe(
      'web',
    );
  }, 240_000);

  it('una etapa que no existe falla antes de construir, con las etapas disponibles', async () => {
    const proj = await ctx.newProject({ buildTarget: 'webapp' });
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(status).toBe('failed');
    expect(dep.error).toBe(
      'El Dockerfile no tiene la etapa "webapp" (etapas con nombre: base, web, migrate)',
    );
    expect(dep.log).not.toContain('Construyendo la imagen');
  }, 120_000);

  it('con una plantilla de Launchpad (sin Dockerfile) el build target se rechaza', async () => {
    const proj = await ctx.newProject({ buildTarget: 'web' });
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone('static'));
    expect(status).toBe('failed');
    expect(dep.error).toContain('solo se puede usar con un Dockerfile propio');
  }, 120_000);
});

// ── Release command ─────────────────────────────────────────────────────────────

describe('release command: especificación del contenedor (sin Docker)', () => {
  const spec = buildReleaseContainerSpec({
    projectId: 'p1',
    deploymentId: 'd1',
    imageTag: 'launchpad/p1:d1-release',
    network: 'lp-p1',
    limits: { cpus: 0.75, memoryMb: 768, pidsLimit: 256 },
    env: [{ name: 'DATABASE_URL', value: 'postgres://u:p@h/db' }],
    command: ['node', 'migrate.js', '--yes'],
  });

  it('mismas garantías que la app: sin capacidades, sin privilegios, límites, sin puertos, red del proyecto', () => {
    expect(() => assertSafeSpec(spec)).not.toThrow();
    expect(spec.name).toBe(releaseContainerName('d1'));
    expect(spec.HostConfig).toMatchObject({
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Privileged: false,
      NanoCpus: 750_000_000,
      Memory: 768 * 1024 * 1024,
      MemorySwap: 768 * 1024 * 1024,
      PidsLimit: 256,
      NetworkMode: 'lp-p1',
      RestartPolicy: { Name: 'no' },
    });
    expect(spec.HostConfig?.PortBindings).toBeUndefined();
    expect(spec.Labels).toMatchObject({
      'launchpad.role': 'release',
      'launchpad.deployment': 'd1',
    });
  });

  it('los argumentos sustituyen al CMD (sin shell) y las variables son las runtime, sin PORT', () => {
    expect(spec.Cmd).toEqual(['node', 'migrate.js', '--yes']);
    expect(spec.Entrypoint).toBeUndefined();
    expect(spec.Env).toEqual(['DATABASE_URL=postgres://u:p@h/db']);
    expect(spec.Healthcheck).toEqual({ Test: ['NONE'] });
    const noCommand = buildReleaseContainerSpec({
      projectId: 'p1',
      deploymentId: 'd1',
      imageTag: 'x',
      network: 'lp-p1',
      limits: { cpus: 0.5, memoryMb: 512, pidsLimit: 256 },
      env: [],
      command: null,
    });
    expect(noCommand.Cmd).toBeUndefined();
  });
});

async function setRelease(projectId: string, values: Partial<typeof project.$inferInsert>) {
  await ctx.db.update(project).set(values).where(eq(project.id, projectId));
}

async function routeUpstream(projectId: string): Promise<string> {
  const route = await ctx.caddy.getRoute(projectRouteId(projectId));
  return JSON.stringify(route);
}

async function leftoverReleaseContainers(projectId: string): Promise<number> {
  const list = await ctx.docker.listContainers({
    all: true,
    filters: { label: [`launchpad.project=${projectId}`, 'launchpad.role=release'] },
  });
  return list.length;
}

// Dockerfile con la web y un migrador en otra etapa (aquí, psql contra la BD gestionada).
function webAndMigrator(sql: string): Record<string, string> {
  return {
    Dockerfile: [
      'FROM busybox:1.37 AS web',
      'RUN mkdir /www && echo web > /www/index.html',
      'USER 65534:65534',
      SERVE,
      `FROM ${MANAGED_DB_IMAGE} AS migrate`,
      'USER 70:70',
      `CMD ["sh", "-c", "echo migrando con url=$DATABASE_URL; psql \\"$DATABASE_URL\\" -v ON_ERROR_STOP=1 -c '${sql}'"]`,
    ].join('\n'),
  };
}

describe('release command con Docker real', () => {
  it('release target: imagen -release del mismo commit, migración en la BD gestionada ANTES de arrancar la web', async () => {
    const proj = await ctx.newProject({ buildTarget: 'web', releaseTarget: 'migrate' });
    const password = await insertManagedDb(ctx.db, proj.id);
    await createManagedDb(
      { db: ctx.db, docker: ctx.docker, keys: TEST_KEYS, dbConfig: ctx.deps().config.db },
      proj.id,
    );
    const { dep, status } = await ctx.deploy(
      proj.id,
      fixtureClone(webAndMigrator('create table migrated (id int)')),
    );
    expect(status).toBe('running');
    expect(dep).toMatchObject({
      buildTarget: 'web',
      releaseTarget: 'migrate',
      releaseCommand: null,
      releaseStatus: 'succeeded',
      releaseExitCode: 0,
    });
    expect(dep.releaseDurationMs).toBeGreaterThan(0);
    const log = dep.log!;
    expect(log).toContain(
      `Construyendo la imagen de release launchpad/${proj.id}:${dep.id}-release`,
    );
    expect(log).toContain('migrando con url=');
    // La URL de la BD gestionada (y su contraseña) salen ocultas en el log del release.
    expect(log).not.toContain(password);
    expect(log).toContain('CREATE TABLE');
    // El release va ANTES de crear el contenedor de la versión nueva.
    expect(log.indexOf('Release completado')).toBeLessThan(log.indexOf('Arrancando lp-app-'));
    // La tabla existe en la BD gestionada (la migración llegó por la red ld- con la URL inyectada).
    const tables = await psqlAdmin(
      ctx.docker,
      managedDbContainerName(proj.id),
      "select count(*) from information_schema.tables where table_name = 'migrated';",
      MANAGED_DB_NAME,
    );
    expect(tables.trim()).toBe('1');
    expect(await leftoverReleaseContainers(proj.id)).toBe(0);
    // La imagen de release lleva las etiquetas del proyecto (limpieza y propiedad).
    const releaseImage = await ctx.docker
      .getImage(`launchpad/${proj.id}:${dep.id}-release`)
      .inspect();
    expect(releaseImage.Config.Labels).toMatchObject({
      'launchpad.project': proj.id,
      'launchpad.image': 'release',
    });
  }, 300_000);

  it('si el release falla, el deploy falla, no se crea la versión nueva y la anterior sigue sirviendo', async () => {
    const proj = await ctx.newProject({ buildTarget: 'web' });
    const v1 = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(v1.status).toBe('running');
    const routeBefore = await routeUpstream(proj.id);
    expect(routeBefore).toContain(appContainerName(v1.dep.id));

    await setRelease(proj.id, { releaseCommand: ['sh', '-c', 'echo la migración falla; exit 3'] });
    const v2 = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(v2.status).toBe('failed');
    expect(v2.dep.error).toBe(
      'El release command falló (código 3): no se arranca la versión nueva. Si había una anterior, se mantiene',
    );
    expect(v2.dep).toMatchObject({ releaseStatus: 'failed', releaseExitCode: 3 });
    expect(v2.dep.log).toContain('la migración falla');
    expect(v2.dep.log).not.toContain('Arrancando lp-app-');
    expect(
      await ctx.docker
        .getContainer(appContainerName(v2.dep.id))
        .inspect()
        .catch(() => null),
    ).toBeNull();
    expect((await ctx.load(v1.dep.id)).status).toBe('running');
    expect(await routeUpstream(proj.id)).toBe(routeBefore);
    expect(
      (await ctx.docker.getContainer(appContainerName(v1.dep.id)).inspect()).State.Running,
    ).toBe(true);
    expect(await leftoverReleaseContainers(proj.id)).toBe(0);
  }, 300_000);

  it('si supera el timeout, se mata y se borra el contenedor, y el deploy falla', async () => {
    const proj = await ctx.newProject({
      buildTarget: 'web',
      releaseCommand: ['sleep', '60'],
      releaseTimeoutSeconds: 10,
    });
    const started = Date.now();
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(status).toBe('failed');
    expect(Date.now() - started).toBeLessThan(55_000);
    expect(dep.error).toBe(
      'El release command superó el tiempo máximo (10 s): no se arranca la versión nueva. Si había una anterior, se mantiene',
    );
    expect(dep).toMatchObject({ releaseStatus: 'timeout', releaseExitCode: null });
    expect(await leftoverReleaseContainers(proj.id)).toBe(0);
  }, 180_000);

  it('sin release target usa la imagen de la app, con sus variables runtime, y oculta los secretos en el log', async () => {
    const proj = await ctx.newProject({
      buildTarget: 'web',
      releaseCommand: ['sh', '-c', 'echo "token=$API_TOKEN"; id -u'],
    });
    await insertEnvVar(ctx.db, proj.id, 'API_TOKEN', 'runtime', 'valor-secreto-del-release-123');
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(status).toBe('running');
    expect(dep.releaseCommand).toEqual(['sh', '-c', 'echo "token=$API_TOKEN"; id -u']);
    expect(dep.log).toContain('token=');
    expect(dep.log).not.toContain('valor-secreto-del-release-123');
    // Sin root (la imagen fija USER 65534).
    expect(dep.log).toContain('    65534');
  }, 240_000);

  it('ni el rollback ni «Aplicar variables» ejecutan el release; el rollback avisa del esquema', async () => {
    const proj = await ctx.newProject({ buildTarget: 'web' });
    const v1 = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(v1.status).toBe('running');
    await setRelease(proj.id, { releaseCommand: ['sh', '-c', 'echo migración v2'] });
    const v2 = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(v2.dep.releaseStatus).toBe('succeeded');

    const rollback = await ctx.newDeployment(proj.id, {
      trigger: 'rollback',
      sourceDeploymentId: v1.dep.id,
      imageTag: v1.dep.imageTag,
      type: v1.dep.type,
      healthcheckPath: v1.dep.healthcheckPath,
    });
    expect(await processDeployment(ctx.deps(), rollback.id)).toBe('running');
    const rolled = await ctx.load(rollback.id);
    expect(rolled.releaseStatus).toBeNull();
    expect(rolled.log).not.toContain('Release:');
    expect(rolled.log).toContain('AVISO: después de esta versión se ejecutaron 1 release(s)');

    const apply = await ctx.newDeployment(proj.id, {
      trigger: 'env',
      sourceDeploymentId: rollback.id,
      imageTag: rolled.imageTag,
      type: rolled.type,
      healthcheckPath: rolled.healthcheckPath,
    });
    expect(await processDeployment(ctx.deps(), apply.id)).toBe('running');
    const applied = await ctx.load(apply.id);
    expect(applied.releaseStatus).toBeNull();
    expect(applied.log).not.toContain('Release:');
    expect(applied.log).not.toContain('AVISO: después de esta versión');
  }, 300_000);
});

it('las redes del release: la del proyecto y la de su BD gestionada (comprobado en el test de migración)', () => {
  // Nombres usados por el release (documentación viva de lo que se conecta).
  expect(projectNetworkName('00000000-0000-0000-0000-000000000000')).toMatch(/^lp-/);
  expect(dbNetworkName('00000000-0000-0000-0000-000000000000')).toMatch(/^ld-/);
});

// ── Límites por proyecto y estrategia ──────────────────────────────────────────

describe('límites por proyecto (sin Docker)', () => {
  const config = {
    limits: { cpus: 0.5, memoryMb: 512, pidsLimit: 256 },
    maxLimits: { cpus: 2, memoryMb: 2048 },
  };

  it('sin valores propios, los por defecto del worker; con ellos, los del proyecto (los procesos, globales)', () => {
    expect(resolveLimits({ cpus: null, memoryMb: null }, config)).toEqual(config.limits);
    expect(resolveLimits({ cpus: 1.25, memoryMb: 768 }, config)).toEqual({
      cpus: 1.25,
      memoryMb: 768,
      pidsLimit: 256,
    });
  });

  it('por encima de los topes del servidor, error claro (el worker no se fía de la BD)', () => {
    expect(() => resolveLimits({ cpus: 3, memoryMb: null }, config)).toThrow(RuntimeError);
    expect(() => resolveLimits({ cpus: null, memoryMb: 4096 }, config)).toThrow(
      'Los límites del proyecto (CPU 0.5, RAM 4096 MB) superan los topes del servidor (APP_MAX_CPUS=2, APP_MAX_MEMORY_MB=2048)',
    );
  });
});

describe('límites y estrategia con Docker real', () => {
  it('la app y su release usan los límites del proyecto (768 MB) y el deploy los guarda', async () => {
    const proj = await ctx.newProject({
      buildTarget: 'web',
      cpus: 0.75,
      memoryMb: 768,
      releaseCommand: ['sh', '-c', 'echo release con límites'],
    });
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(status).toBe('running');
    const info = await ctx.docker.getContainer(appContainerName(dep.id)).inspect();
    expect(info.HostConfig.Memory).toBe(768 * 1024 * 1024);
    expect(info.HostConfig.MemorySwap).toBe(768 * 1024 * 1024);
    expect(info.HostConfig.NanoCpus).toBe(750_000_000);
    expect(dep).toMatchObject({
      cpus: 0.75,
      memoryMb: 768,
      deployStrategy: 'zero-downtime',
      runtimeConfigVersion: 0,
    });
    expect(dep.log).toContain('(timeout 300 s, CPU 0.75, RAM 768 MB)');
    expect(dep.log).toContain('Arrancando lp-app-');
    expect(dep.log).toContain('(CPU 0.75, RAM 768 MB, 128 procesos');
  }, 240_000);

  it('unos límites por encima de los topes del servidor no arrancan nada', async () => {
    const proj = await ctx.newProject({ buildTarget: 'web', memoryMb: 4096 });
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(status).toBe('failed');
    expect(dep.error).toContain('superan los topes del servidor');
    expect(
      await ctx.docker
        .getContainer(appContainerName(dep.id))
        .inspect()
        .catch(() => null),
    ).toBeNull();
  }, 180_000);

  it('«recrear»: la versión anterior se para ANTES del release y se retira al terminar', async () => {
    const proj = await ctx.newProject({ buildTarget: 'web' });
    const v1 = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(v1.status).toBe('running');
    // El release comprueba que la versión anterior ya no responde (no hay dos versiones a la vez).
    await setRelease(proj.id, {
      deployStrategy: 'recreate',
      releaseCommand: [
        'sh',
        '-c',
        `if wget -q -T 2 -O /dev/null http://${appContainerName(v1.dep.id)}:8080/; then echo anterior-viva; exit 1; fi; echo anterior-parada`,
      ],
    });
    const v2 = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(v2.status).toBe('running');
    const log = v2.dep.log!;
    expect(log).toContain(
      `Estrategia «recrear»: versión anterior ${appContainerName(v1.dep.id)} parada`,
    );
    expect(log).toContain('anterior-parada');
    expect(log.indexOf('Estrategia «recrear»')).toBeLessThan(log.indexOf('Release:'));
    expect(v2.dep.deployStrategy).toBe('recreate');
    expect((await ctx.load(v1.dep.id)).status).toBe('stopped');
    expect(
      await ctx.docker
        .getContainer(appContainerName(v1.dep.id))
        .inspect()
        .catch(() => null),
    ).toBeNull();
    expect(await routeUpstream(proj.id)).toContain(appContainerName(v2.dep.id));
  }, 300_000);

  it('«recrear» con un release que falla: la versión anterior vuelve a arrancar y sigue en la ruta', async () => {
    const proj = await ctx.newProject({ buildTarget: 'web' });
    const v1 = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(v1.status).toBe('running');
    const routeBefore = await routeUpstream(proj.id);
    await setRelease(proj.id, {
      deployStrategy: 'recreate',
      releaseCommand: ['sh', '-c', 'exit 2'],
    });
    const v2 = await ctx.deploy(proj.id, fixtureClone(multiStage()));
    expect(v2.status).toBe('failed');
    // Ha estado parada durante el release: no se puede decir que siguiera sirviendo.
    expect(v2.dep.error).not.toContain('sigue sirviendo');
    expect(v2.dep.log).toContain(
      `Versión anterior ${appContainerName(v1.dep.id)} arrancada de nuevo`,
    );
    const old = await ctx.docker.getContainer(appContainerName(v1.dep.id)).inspect();
    expect(old.State.Running).toBe(true);
    expect((await ctx.load(v1.dep.id)).status).toBe('running');
    expect(await routeUpstream(proj.id)).toBe(routeBefore);
    // Y vuelve a responder.
    expect(
      await exec(ctx.docker, appContainerName(v1.dep.id), [
        'wget',
        '-qO-',
        'http://127.0.0.1:8080/',
      ]),
    ).toBe('web');
  }, 300_000);
});
