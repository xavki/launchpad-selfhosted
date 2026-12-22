import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deployment, project } from '@launchpad/db';
import {
  deploymentLogStreamKey,
  logEntryFromFields,
  LOG_STREAM_TTL_SECONDS,
} from '@launchpad/shared';
import { buildImage, type BuildFn } from '../src/docker-build';
import type { CloneFn } from '../src/git';
import { LogSink } from '../src/log-sink';
import { processDeployment, type PipelineDeps } from '../src/pipeline';
import { testCaddyClient, testRuntimeConfig } from './caddy-harness';
import {
  createTestServices,
  fixtureClone,
  insertDeployment,
  insertProject,
  removeProjectResources,
  resetState,
  TEST_KEYS,
} from './helpers';

// Tests de integración con Postgres, Redis, Docker y Caddy reales: construyen imágenes de verdad y,
// desde la Fase 3, las ejecutan (el deploy termina en `running`).

const services = createTestServices();
const { db, redis, docker } = services;
const caddy = testCaddyClient();
let buildRoot: string;
const projectIds: string[] = [];

beforeAll(async () => {
  buildRoot = await mkdtemp(join(tmpdir(), 'lp-buildroot-'));
});
afterAll(async () => {
  await removeProjectResources(docker, projectIds);
  await rm(buildRoot, { recursive: true, force: true });
  await services.close();
});
beforeEach(async () => {
  for (const route of await caddy.listRoutes()) {
    const id = (route as { '@id'?: string })['@id'];
    if (id?.startsWith('lp-project-')) await caddy.deleteRoute(id);
  }
  await resetState(db, redis);
});

function deps(clone: CloneFn, overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  return {
    db,
    redis,
    docker,
    caddy,
    config: testRuntimeConfig(),
    keys: TEST_KEYS,
    buildRoot,
    timeoutMs: 120_000,
    clone,
    ...overrides,
  };
}

async function setup(projectOverrides: Parameters<typeof insertProject>[1] = {}) {
  const proj = await insertProject(db, projectOverrides);
  projectIds.push(proj.id);
  const dep = await insertDeployment(db, proj.id);
  return { proj, dep };
}

async function load(id: string) {
  const [row] = await db.select().from(deployment).where(eq(deployment.id, id));
  return row!;
}

async function streamEntries(id: string) {
  const entries = await redis.xrange(deploymentLogStreamKey(id), '-', '+');
  return entries.map(([, fields]) => logEntryFromFields(fields));
}

describe('pipeline de build', () => {
  it('repo con Dockerfile: construye la imagen etiquetada, la ejecuta y guarda todo', async () => {
    const { proj, dep } = await setup();
    const status = await processDeployment(deps(fixtureClone('dockerfile-http')), dep.id);
    expect(status).toBe('running');

    const row = await load(dep.id);
    expect(row).toMatchObject({
      status: 'running',
      imageTag: `launchpad/${proj.id}:${dep.id}`,
      error: null,
      commitMessage: 'fixture dockerfile-http',
    });
    expect(row.commitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(row.startedAt).not.toBeNull();
    expect(row.finishedAt).not.toBeNull();
    // La salida de BuildKit (los pasos aparecen siempre; su salida, solo si no salen de la caché).
    expect(row.log).toMatch(/\[\d\/\d\] COPY www \/www/);

    // La imagen existe, con las etiquetas de Launchpad.
    const info = await docker.getImage(row.imageTag!).inspect();
    expect(info.Config.Labels).toMatchObject({
      'launchpad.project': proj.id,
      'launchpad.deployment': dep.id,
    });

    // Tipo detectado guardado en el proyecto.
    const [p] = await db.select().from(project).where(eq(project.id, proj.id));
    expect(p!.type).toBe('dockerfile');

    // El stream tiene las mismas líneas que el log guardado y termina con la marca final.
    const entries = await streamEntries(dep.id);
    expect(entries.at(-1)).toEqual({ type: 'end', status: 'running' });
    const streamed = entries.flatMap((e) => (e?.type === 'line' ? [e.line] : []));
    expect(streamed.join('\n')).toBe(row.log);
    const ttl = await redis.ttl(deploymentLogStreamKey(dep.id));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(LOG_STREAM_TTL_SECONDS);

    // El directorio temporal se ha borrado.
    expect(await readdir(buildRoot)).toEqual([]);
  });

  it('sitio estático: genera el Dockerfile fuera del repo y construye con Caddy', async () => {
    const { proj, dep } = await setup();
    let seen: { contextDir: string; dockerfile: string } | undefined;
    const spyBuild: BuildFn = (options) => {
      seen = options;
      return buildImage(options);
    };
    const status = await processDeployment(
      deps(fixtureClone('static'), { build: spyBuild }),
      dep.id,
    );
    expect(status).toBe('running');
    // El Dockerfile generado no está dentro del contexto (el repo clonado).
    expect(relative(seen!.contextDir, seen!.dockerfile).startsWith('..')).toBe(true);
    const row = await load(dep.id);
    expect(row.log).toContain('Dockerfile generado por Launchpad');
    expect(row.log).toContain('FROM caddy:2-alpine');
    const [p] = await db.select().from(project).where(eq(project.id, proj.id));
    expect(p!.type).toBe('static');
  });

  it('node solo con build (tipo Vite): construye y sirve dist/', async () => {
    const { dep } = await setup();
    expect(await processDeployment(deps(fixtureClone('node-spa')), dep.id)).toBe('running');
    const row = await load(dep.id);
    expect(row.log).toMatch(/\[build \d\/\d\] RUN npm run build/);
    expect(row.log).toContain('COPY --from=build /app/dist /srv');
  });

  it('el Dockerfile generado usa el puerto del DEPLOY, no el actual del proyecto', async () => {
    const proj = await insertProject(db, { port: 8080 });
    projectIds.push(proj.id);
    // El deploy se creó con el puerto 9090; después alguien cambió el proyecto a 8080.
    const dep = await insertDeployment(db, proj.id, { port: 9090 });
    expect(await processDeployment(deps(fixtureClone('node-start')), dep.id)).toBe('running');
    const row = await load(dep.id);
    expect(row.log).toContain('ENV NODE_ENV=production PORT=9090');
    expect(row.log).toContain(`lp-app-${dep.id}`);
  });

  it('node con start: construye la imagen del servidor', async () => {
    const { dep } = await setup();
    expect(await processDeployment(deps(fixtureClone('node-start')), dep.id)).toBe('running');
    expect((await load(dep.id)).log).toContain('CMD ["npm", "start"]');
  });

  it('un Dockerfile que falla deja el deploy en failed con el motivo y el log', async () => {
    const { dep } = await setup();
    expect(await processDeployment(deps(fixtureClone('dockerfile-fails')), dep.id)).toBe('failed');
    const row = await load(dep.id);
    expect(row.status).toBe('failed');
    expect(row.error).toMatch(/build de la imagen falló/);
    expect(row.imageTag).toBeNull();
    expect(row.log).toContain('este paso falla a propósito');
    expect((await streamEntries(dep.id)).at(-1)).toEqual({ type: 'end', status: 'failed' });
    expect(await readdir(buildRoot)).toEqual([]);
  });

  it('al superar el tiempo máximo mata el build y no se crea la imagen', async () => {
    const { proj, dep } = await setup();
    const started = Date.now();
    const status = await processDeployment(
      deps(fixtureClone('dockerfile-slow'), { timeoutMs: 8000 }),
      dep.id,
    );
    expect(status).toBe('failed');
    expect(Date.now() - started).toBeLessThan(60_000);
    const row = await load(dep.id);
    expect(row.error).toMatch(/Tiempo máximo/);
    // El paso lento llegó a empezar (BuildKit imprime el texto del RUN, así que no basta con buscar
    // el último echo: la prueba de que se cortó es que la imagen no existe).
    expect(row.log).toMatch(/^#\d+ \d+\.\d+ empieza paso lento$/m);
    // Espera un poco por si el build siguiera vivo en segundo plano: la imagen no debe aparecer.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await expect(docker.getImage(`launchpad/${proj.id}:${dep.id}`).inspect()).rejects.toThrow();
  });

  it('Python y repos sin tipo reconocible fallan con un mensaje claro', async () => {
    const python = await setup();
    await processDeployment(deps(fixtureClone('python')), python.dep.id);
    expect((await load(python.dep.id)).error).toMatch(/Python.*no está soportado/);

    const empty = await setup();
    await processDeployment(deps(fixtureClone('empty')), empty.dep.id);
    expect((await load(empty.dep.id)).error).toMatch(/No se reconoce/);
  });

  it('si el clonado falla, el deploy falla con un mensaje útil', async () => {
    const { dep } = await setup({ branch: 'no-existe' });
    const failingClone: CloneFn = async (_url, _branch, _dest, onLine) => {
      onLine('fatal: Remote branch no-existe not found');
      return { code: 128, aborted: false };
    };
    expect(await processDeployment(deps(failingClone), dep.id)).toBe('failed');
    const row = await load(dep.id);
    expect(row.error).toMatch(/No se pudo clonar.*"no-existe"/);
    expect(row.log).toContain('Remote branch no-existe not found');
  });

  it('si Postgres no responde un momento, el deploy no se pierde: ni al empezar ni al acabar', async () => {
    const { dep } = await setup();
    // Falla la primera escritura (queued → building) y, tras el clonado, la que guarda el resultado.
    let down = 1;
    const flaky = new Proxy(db, {
      get(target, prop) {
        if (prop === 'update' && down > 0) {
          down--;
          throw new Error('connect ECONNREFUSED');
        }
        return Reflect.get(target, prop) as unknown;
      },
    });
    const clone: CloneFn = async () => {
      down = 1;
      return { code: 128, aborted: false };
    };
    expect(await processDeployment(deps(clone, { db: flaky }), dep.id)).toBe('failed');
    expect(await load(dep.id)).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('No se pudo clonar') as string,
    });
  });

  it('SEGURIDAD: revalida la URL y la rama de la BD antes de llamar a git', async () => {
    const calls: string[] = [];
    // La BD solo exige que la URL empiece por https://github.com/, y la rama no tiene CHECK.
    const badUrl = await setup({ repoUrl: 'https://github.com/a/b --upload-pack=touch /tmp/x' });
    const badBranch = await setup({ branch: '--upload-pack=touch /tmp/x' });
    for (const { dep } of [badUrl, badBranch]) {
      expect(await processDeployment(deps(fixtureClone('static', calls)), dep.id)).toBe('failed');
      expect((await load(dep.id)).error).toMatch(/inválid[ao]: se rechaza el build/);
    }
    expect(calls).toEqual([]);
  });

  it('solo procesa deploys en cola: uno ya terminado se ignora', async () => {
    const proj = await insertProject(db);
    const dep = await insertDeployment(db, proj.id, { status: 'failed' });
    const calls: string[] = [];
    expect(await processDeployment(deps(fixtureClone('static', calls)), dep.id)).toBe('skipped');
    expect(calls).toEqual([]);
    expect((await load(dep.id)).status).toBe('failed');
  });
});

describe('LogSink', () => {
  it('conserva el orden y trunca al superar el tamaño máximo', async () => {
    const sink = new LogSink(redis, 'sink-test', 100);
    for (let i = 0; i < 20; i++) sink.line(`línea número ${i}`);
    await sink.end('built');
    const text = sink.text();
    expect(text.split('\n')[0]).toBe('línea número 0');
    expect(text).toMatch(/log truncado/);
    expect(text.length).toBeLessThan(200);
    const entries = await streamEntries('sink-test');
    expect(
      entries.filter((e) => e?.type === 'line').map((e) => (e as { line: string }).line),
    ).toEqual(text.split('\n'));
  });
});
