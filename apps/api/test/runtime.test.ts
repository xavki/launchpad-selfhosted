import { Queue } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deployment, project } from '@launchpad/db';
import { BUILD_QUEUE, type JobData, type Project } from '@launchpad/shared';
import { loadEnv, parseTrustedProxies } from '../src/env';
import {
  ADMIN,
  createTestContext,
  createTestRedis,
  loginCookie,
  resetDb,
  seedAdmin,
  testDatabaseUrl,
  testRedisUrl,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';

// Fase 3 en la API: estado de ejecución y URL de los proyectos, parar/arrancar, limpieza al borrar,
// subdominios reservados, trustProxy y la cookie __Host- frente a subdominios hermanos.

let ctx: TestContext;
let redis: Redis;
let queue: Queue<JobData>;
let cookie: string;

beforeAll(async () => {
  ctx = await createTestContext({
    env: {
      LOGIN_RATE_LIMIT_MAX: '1000',
      PUBLIC_BASE_URL: 'https://example.com',
      RESERVED_SUBDOMAINS: 'n8n,nebula',
    },
  });
  redis = createTestRedis();
  queue = new Queue<JobData>(BUILD_QUEUE, { connection: redis });
});
afterAll(async () => {
  await queue.close();
  redis.disconnect();
  await ctx.close();
});
beforeEach(async () => {
  await resetDb(ctx.db);
  await redis.flushdb();
  await seedAdmin(ctx.db);
  cookie = await loginCookie(ctx.app);
});

const headers = () => ({ cookie, origin: WEB_ORIGIN });

async function createProject(payload: Record<string, unknown> = {}) {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: headers(),
    payload: {
      name: 'app',
      repoUrl: 'https://github.com/usuario/app',
      subdomain: 'app',
      ...payload,
    },
  });
}

async function addDeployment(
  projectId: string,
  status: 'running' | 'stopped' | 'queued' | 'starting',
) {
  await ctx.db.insert(deployment).values({ projectId, branch: 'main', port: 3000, status });
}

async function jobs() {
  return (await queue.getJobs(['waiting', 'delayed', 'prioritized'])).map((job) => job.data);
}

const post = (url: string, h: Record<string, string> = headers()) =>
  ctx.app.inject({ method: 'POST', url, headers: h });

describe('proyectos: estado de ejecución y URL', () => {
  it('devuelve runtime (none/running/stopped), la URL pública y la ruta del healthcheck', async () => {
    const created = (await createProject()).json<Project>();
    expect(created).toMatchObject({
      runtime: 'none',
      url: 'https://app.example.com',
      healthcheckPath: '/',
    });

    await addDeployment(created.id, 'stopped');
    const get = () =>
      ctx.app.inject({ method: 'GET', url: `/api/projects/${created.id}`, headers: { cookie } });
    expect((await get()).json<Project>().runtime).toBe('stopped');
    await addDeployment(created.id, 'running');
    expect((await get()).json<Project>().runtime).toBe('running');
    const list = await ctx.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie } });
    expect(list.json<Project[]>()[0]!.runtime).toBe('running');
  });

  it('la URL conserva el puerto de PUBLIC_BASE_URL (desarrollo local)', async () => {
    const local = await createTestContext({ env: { PUBLIC_BASE_URL: 'http://localhost:8080' } });
    try {
      await seedAdmin(local.db).catch(() => {});
      const c = await loginCookie(local.app);
      const res = await local.app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { cookie: c, origin: WEB_ORIGIN },
        payload: { name: 'loc', repoUrl: 'https://github.com/a/b', subdomain: 'loc' },
      });
      expect(res.json<Project>().url).toBe('http://loc.localhost:8080');
    } finally {
      await local.close();
    }
  });

  it('valida la ruta del healthcheck', async () => {
    expect((await createProject({ healthcheckPath: '/health?ready=1' })).statusCode).toBe(201);
    for (const bad of ['health', '/a b', '/"x"', '/$(id)', '/`id`', `/${'a'.repeat(300)}`]) {
      expect(
        (await createProject({ name: 'otro', subdomain: 'otro', healthcheckPath: bad })).statusCode,
        bad,
      ).toBe(400);
    }
  });
});

describe('SEGURIDAD: subdominios reservados', () => {
  it('los reservados por entorno (n8n, nebula) se rechazan al crear y al editar', async () => {
    const res = await createProject({ subdomain: 'n8n' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      issues: [{ path: 'subdomain', message: 'Ese subdominio está reservado' }],
    });
    const created = (await createProject()).json<Project>();
    const patch = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${created.id}`,
      headers: headers(),
      payload: { subdomain: 'nebula' },
    });
    expect(patch.statusCode).toBe(400);
  });

  it('el subdominio del panel (launchpad) está bloqueado también en la BD (CHECK)', async () => {
    expect((await createProject({ subdomain: 'launchpad' })).statusCode).toBe(400);
    await expect(
      ctx.db
        .insert(project)
        .values({ name: 'x', repoUrl: 'https://github.com/a/b', subdomain: 'launchpad' }),
    ).rejects.toThrow();
  });
});

describe('parar, arrancar, borrar y cambiar de subdominio encolan trabajo para el worker', () => {
  it('parar: 202 + job; si no está en marcha, 409', async () => {
    const p = (await createProject()).json<Project>();
    expect((await post(`/api/projects/${p.id}/stop`)).statusCode).toBe(409);
    await addDeployment(p.id, 'running');
    const res = await post(`/api/projects/${p.id}/stop`);
    expect(res.statusCode).toBe(202);
    expect(await jobs()).toContainEqual({ kind: 'stop', projectId: p.id });
  });

  it('arrancar: 202 + job si está parado; 409 si ya corre, si nunca corrió o con un deploy en curso', async () => {
    const p = (await createProject()).json<Project>();
    expect((await post(`/api/projects/${p.id}/start`)).json()).toMatchObject({
      error: 'NOTHING_TO_START',
    });
    await addDeployment(p.id, 'stopped');
    await addDeployment(p.id, 'queued');
    expect((await post(`/api/projects/${p.id}/start`)).json()).toMatchObject({
      error: 'DEPLOY_IN_PROGRESS',
    });
    await ctx.db
      .update(deployment)
      .set({ status: 'failed' })
      .where(eq(deployment.status, 'queued'));
    const res = await post(`/api/projects/${p.id}/start`);
    expect(res.statusCode).toBe(202);
    expect(await jobs()).toContainEqual({ kind: 'start', projectId: p.id });
    await addDeployment(p.id, 'running');
    expect((await post(`/api/projects/${p.id}/start`)).json()).toMatchObject({
      error: 'ALREADY_RUNNING',
    });
  });

  it('borrar encola la limpieza; con una versión arrancando (starting), 409', async () => {
    const p = (await createProject()).json<Project>();
    await addDeployment(p.id, 'starting');
    const del = () =>
      ctx.app.inject({ method: 'DELETE', url: `/api/projects/${p.id}`, headers: headers() });
    expect((await del()).statusCode).toBe(409);
    await ctx.db.update(deployment).set({ status: 'failed' });
    expect((await del()).statusCode).toBe(204);
    expect(await jobs()).toContainEqual({ kind: 'cleanup', projectId: p.id });
    // Se encola antes de borrar el proyecto, y el worker no limpia uno que siga en la BD: necesita un margen.
    const [cleanup] = await queue.getJobs(['delayed']);
    expect(cleanup?.data).toEqual({ kind: 'cleanup', projectId: p.id });
  });

  it('cambiar el subdominio encola una sincronización; cambiar otra cosa, no', async () => {
    const p = (await createProject()).json<Project>();
    const patch = (payload: object) =>
      ctx.app.inject({
        method: 'PATCH',
        url: `/api/projects/${p.id}`,
        headers: headers(),
        payload,
      });
    expect((await patch({ port: 8080 })).statusCode).toBe(200);
    expect(await jobs()).toEqual([]);
    expect((await patch({ subdomain: 'nuevo' })).statusCode).toBe(200);
    expect(await jobs()).toEqual([{ kind: 'sync', projectId: p.id }]);
  });

  it('un 404 para proyectos inexistentes y 401 sin sesión', async () => {
    const id = '00000000-0000-4000-8000-000000000000';
    expect((await post(`/api/projects/${id}/stop`)).statusCode).toBe(404);
    expect((await post(`/api/projects/${id}/start`, { origin: WEB_ORIGIN })).statusCode).toBe(401);
  });
});

describe('SEGURIDAD: CSRF desde un subdominio hermano (una app desplegada)', () => {
  it('una app en evil.example.com es "mismo sitio" pero no "mismo origen": se rechaza', async () => {
    const p = (await createProject()).json<Project>();
    await addDeployment(p.id, 'running');
    expect(
      (await post(`/api/projects/${p.id}/stop`, { cookie, origin: 'https://evil.example.com' }))
        .statusCode,
    ).toBe(403);
    // Navegador sin Origin pero con Sec-Fetch-Site: same-site (petición desde un subdominio hermano).
    expect(
      (await post(`/api/projects/${p.id}/stop`, { cookie, 'sec-fetch-site': 'same-site' }))
        .statusCode,
    ).toBe(403);
    expect(await jobs()).toEqual([]);
  });
});

describe('trustProxy', () => {
  async function contextWith(env: Record<string, string>) {
    const c = await createTestContext({ env: { LOGIN_RATE_LIMIT_MAX: '2', ...env } });
    await resetDb(c.db);
    await seedAdmin(c.db);
    return c;
  }
  const badLogin = (c: TestContext, remoteAddress: string, xff: string) =>
    c.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress,
      headers: { 'x-forwarded-for': xff },
      payload: { username: ADMIN.username, password: 'mala' },
    });

  it('desde la IP de Caddy, el rate limit usa la IP real del cliente (X-Forwarded-For)', async () => {
    const c = await contextWith({ TRUST_PROXY: '10.201.0.2' });
    try {
      expect((await badLogin(c, '10.201.0.2', '203.0.113.1')).statusCode).toBe(401);
      expect((await badLogin(c, '10.201.0.2', '203.0.113.1')).statusCode).toBe(401);
      expect((await badLogin(c, '10.201.0.2', '203.0.113.1')).statusCode).toBe(429);
      // Otro cliente detrás del mismo Caddy no comparte el límite.
      expect((await badLogin(c, '10.201.0.2', '203.0.113.2')).statusCode).toBe(401);
    } finally {
      await c.close();
    }
  });

  it('desde otra IP, X-Forwarded-For se ignora (no se puede falsificar la IP para saltarse el límite)', async () => {
    const c = await contextWith({ TRUST_PROXY: '10.201.0.2' });
    try {
      expect((await badLogin(c, '198.51.100.9', '1.1.1.1')).statusCode).toBe(401);
      expect((await badLogin(c, '198.51.100.9', '2.2.2.2')).statusCode).toBe(401);
      expect((await badLogin(c, '198.51.100.9', '3.3.3.3')).statusCode).toBe(429);
    } finally {
      await c.close();
    }
  });

  it('sin TRUST_PROXY no se confía en ningún proxy', async () => {
    const c = await contextWith({});
    try {
      expect((await badLogin(c, '10.201.0.2', '1.1.1.1')).statusCode).toBe(401);
      expect((await badLogin(c, '10.201.0.2', '2.2.2.2')).statusCode).toBe(401);
      expect((await badLogin(c, '10.201.0.2', '3.3.3.3')).statusCode).toBe(429);
    } finally {
      await c.close();
    }
  });

  it.each(['true', '*', '0.0.0.0/0', '::/0', '10.0.0.0/0', 'caddy', '10.0.0.1/33', '10.0.0.1/8/1'])(
    'rechaza TRUST_PROXY=%s',
    (value) => {
      expect(() => parseTrustedProxies(value)).toThrow();
    },
  );

  it('acepta IPs y redes concretas, y es obligatorio en producción', () => {
    expect(parseTrustedProxies('10.201.0.2, 10.201.0.0/24,::1')).toEqual([
      '10.201.0.2',
      '10.201.0.0/24',
      '::1',
    ]);
    const base = { DATABASE_URL: testDatabaseUrl(), REDIS_URL: testRedisUrl() };
    expect(() => loadEnv({ ...base, NODE_ENV: 'production' })).toThrow(/TRUST_PROXY/);
    expect(
      loadEnv({ ...base, NODE_ENV: 'production', TRUST_PROXY: '10.201.0.2' }).TRUST_PROXY,
    ).toEqual(['10.201.0.2']);
  });
});

it('el puerto del deploy se copia del proyecto al crearlo', async () => {
  const p = (await createProject({ port: 4321 })).json<Project>();
  const res = await post(`/api/projects/${p.id}/deployments`);
  expect(res.statusCode).toBe(201);
  expect(res.json()).toMatchObject({
    port: 4321,
    runningAt: null,
    stoppedAt: null,
    healthCheck: null,
  });
  expect(res.json()).not.toHaveProperty('containerName');
  const [{ port }] = (await ctx.db.execute(sql`SELECT port FROM deployment`)) as unknown as [
    { port: number },
  ];
  expect(port).toBe(4321);
});
