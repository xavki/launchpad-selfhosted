import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deployment } from '@launchpad/db';
import {
  BUILD_QUEUE,
  deploymentLogStreamKey,
  logEntryToFields,
  type Deployment,
  type LogStreamEntry,
  type Project,
} from '@launchpad/shared';
import { createDeployQueue } from '../src/deploy-queue';
import {
  createTestContext,
  createTestRedis,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';
import { openSse, type SseClient } from './sse-client';

let ctx: TestContext;
let redis: Redis;
let queue: Queue;
let cookie: string;
let baseUrl: string;

beforeAll(async () => {
  // Heartbeat corto para que los tests del keep-alive no tarden 15 s.
  ctx = await createTestContext({
    env: { LOGIN_RATE_LIMIT_MAX: '1000' },
    logStream: { heartbeatMs: 150, maxConcurrent: 3 },
  });
  // Los tests de SSE necesitan un servidor real escuchando (ver sse-client.ts).
  baseUrl = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
  redis = createTestRedis();
  queue = new Queue(BUILD_QUEUE, { connection: redis });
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

const openClients: SseClient[] = [];
afterEach(() => {
  for (const client of openClients.splice(0)) client.close();
});

async function createProject(name = 'mi-app'): Promise<Project> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie, origin: WEB_ORIGIN },
    payload: {
      name,
      repoUrl: `https://github.com/usuario/${name}`,
      subdomain: name,
      branch: 'dev',
    },
  });
  expect(response.statusCode).toBe(201);
  return response.json<Project>();
}

function deploy(
  projectId: string,
  headers: Record<string, string> = { cookie, origin: WEB_ORIGIN },
) {
  return ctx.app.inject({ method: 'POST', url: `/api/projects/${projectId}/deployments`, headers });
}

async function setStatus(id: string, status: 'built' | 'failed', log: string | null = null) {
  await ctx.db
    .update(deployment)
    .set({ status, log, finishedAt: new Date() })
    .where(eq(deployment.id, id));
}

// Simula al worker escribiendo en el stream de logs.
async function xadd(deploymentId: string, entry: LogStreamEntry): Promise<string> {
  const id = await redis.xadd(
    deploymentLogStreamKey(deploymentId),
    '*',
    ...logEntryToFields(entry),
  );
  return id!;
}

async function sse(deploymentId: string, extra: Record<string, string> = {}) {
  const client = await openSse(`${baseUrl}/api/deployments/${deploymentId}/logs`, {
    cookie,
    ...extra,
  });
  openClients.push(client);
  return client;
}

const lines = (client: SseClient) =>
  client.events.filter((e) => e.event === 'line').map((e) => e.data);

describe('POST /api/projects/:id/deployments', () => {
  it('crea el deploy en cola con la rama del proyecto y encola el job', async () => {
    const proj = await createProject();
    const response = await deploy(proj.id);
    expect(response.statusCode).toBe(201);
    const body = response.json<Deployment>();
    expect(body).toMatchObject({
      projectId: proj.id,
      status: 'queued',
      trigger: 'manual',
      branch: 'dev',
      imageTag: null,
      startedAt: null,
    });
    expect(body).not.toHaveProperty('log');

    const job = await queue.getJob(body.id);
    expect(job?.data).toEqual({ kind: 'deploy', deploymentId: body.id });
  });

  it('rechaza un segundo deploy mientras hay uno activo (409) y lo permite al terminar', async () => {
    const proj = await createProject();
    const first = (await deploy(proj.id)).json<Deployment>();

    const second = await deploy(proj.id);
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: 'DEPLOY_IN_PROGRESS' });

    await setStatus(first.id, 'built');
    expect((await deploy(proj.id)).statusCode).toBe(201);
  });

  it('el límite es por proyecto: otro proyecto puede desplegar a la vez', async () => {
    const a = await createProject('app-a');
    const b = await createProject('app-b');
    expect((await deploy(a.id)).statusCode).toBe(201);
    expect((await deploy(b.id)).statusCode).toBe(201);
  });

  it('dos peticiones simultáneas: solo una crea el deploy', async () => {
    const proj = await createProject();
    const results = await Promise.all([deploy(proj.id), deploy(proj.id), deploy(proj.id)]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409]);
  });

  it('404 si el proyecto no existe y 400 si el id no es un uuid', async () => {
    expect((await deploy(randomUUID())).statusCode).toBe(404);
    expect((await deploy('no-es-un-uuid')).statusCode).toBe(400);
  });

  it('exige sesión y aplica la protección CSRF', async () => {
    const proj = await createProject();
    expect((await deploy(proj.id, { origin: WEB_ORIGIN })).statusCode).toBe(401);
    expect((await deploy(proj.id, { cookie, origin: 'https://evil.example' })).statusCode).toBe(
      403,
    );
    // Con cookie pero sin Origin ni Sec-Fetch-Site: no se puede verificar el origen.
    expect((await deploy(proj.id, { cookie })).statusCode).toBe(403);
    const rows = await ctx.db.select().from(deployment);
    expect(rows).toHaveLength(0);
  });

  it('si la cola no está disponible responde 503, marca el deploy como fallido y no bloquea el proyecto', async () => {
    // Redis inexistente (puerto 1): la conexión de la cola debe fallar rápido, sin colgarse.
    const brokenQueue = createDeployQueue('redis://127.0.0.1:1/1');
    const broken = await createTestContext({
      env: { LOGIN_RATE_LIMIT_MAX: '1000' },
      deployQueue: brokenQueue,
    });
    try {
      const proj = await createProject();
      const started = Date.now();
      const response = await broken.app.inject({
        method: 'POST',
        url: `/api/projects/${proj.id}/deployments`,
        headers: { cookie, origin: WEB_ORIGIN },
      });
      expect(response.statusCode).toBe(503);
      expect(Date.now() - started).toBeLessThan(5000);

      const [row] = await ctx.db.select().from(deployment);
      expect(row).toMatchObject({ status: 'failed' });
      expect(row!.error).toMatch(/encolar/);
      expect(row!.finishedAt).not.toBeNull();

      // El fallido no ocupa el hueco de "deploy activo": con la cola buena se puede desplegar.
      expect((await deploy(proj.id)).statusCode).toBe(201);
    } finally {
      await broken.close();
    }
  });
});

describe('restricciones de la tabla deployment', () => {
  it('el índice único parcial impide dos deploys activos aunque se inserte directamente', async () => {
    const proj = await createProject();
    await ctx.db.insert(deployment).values({ projectId: proj.id, branch: 'main', port: 3000 });
    await expect(
      ctx.db
        .insert(deployment)
        .values({ projectId: proj.id, branch: 'main', port: 3000, status: 'building' }),
    ).rejects.toThrow();
    // `starting` también es activo (una versión arrancando bloquea otro deploy).
    await expect(
      ctx.db
        .insert(deployment)
        .values({ projectId: proj.id, branch: 'main', port: 3000, status: 'starting' }),
    ).rejects.toThrow();
    // Los terminados no cuentan.
    await ctx.db.insert(deployment).values([
      { projectId: proj.id, branch: 'main', port: 3000, status: 'built' },
      { projectId: proj.id, branch: 'main', port: 3000, status: 'failed' },
      { projectId: proj.id, branch: 'main', port: 3000, status: 'stopped' },
      { projectId: proj.id, branch: 'main', port: 3000, status: 'stopped' },
      { projectId: proj.id, branch: 'main', port: 3000, status: 'running' },
    ]);
  });

  it('como mucho una versión running por proyecto, aunque se inserte directamente', async () => {
    const proj = await createProject();
    await ctx.db
      .insert(deployment)
      .values({ projectId: proj.id, branch: 'main', port: 3000, status: 'running' });
    await expect(
      ctx.db
        .insert(deployment)
        .values({ projectId: proj.id, branch: 'main', port: 3000, status: 'running' }),
    ).rejects.toThrow();
  });

  it('el puerto del deploy debe ser válido (CHECK)', async () => {
    const proj = await createProject();
    await expect(
      ctx.db
        .insert(deployment)
        .values({ projectId: proj.id, branch: 'main', port: 0, status: 'failed' }),
    ).rejects.toThrow();
  });

  it('borrar el proyecto borra sus deploys (con un deploy activo, 409)', async () => {
    const proj = await createProject();
    const created = (await deploy(proj.id)).json<Deployment>();
    const del = () =>
      ctx.app.inject({
        method: 'DELETE',
        url: `/api/projects/${proj.id}`,
        headers: { cookie, origin: WEB_ORIGIN },
      });
    expect((await del()).statusCode).toBe(409);
    await ctx.db.update(deployment).set({ status: 'failed' }).where(eq(deployment.id, created.id));
    expect((await del()).statusCode).toBe(204);
    const [{ count }] = (await ctx.db.execute(
      sql`SELECT count(*)::int AS count FROM deployment`,
    )) as unknown as [{ count: number }];
    expect(count).toBe(0);
  });
});

describe('GET historial y detalle', () => {
  it('devuelve el historial del proyecto, del más reciente al más antiguo, sin el log', async () => {
    const proj = await createProject();
    const other = await createProject('otra');
    const first = (await deploy(proj.id)).json<Deployment>();
    await setStatus(first.id, 'failed', 'log largo');
    const second = (await deploy(proj.id)).json<Deployment>();
    await deploy(other.id);

    const response = await ctx.app.inject({
      method: 'GET',
      url: `/api/projects/${proj.id}/deployments`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    const list = response.json<Deployment[]>();
    expect(list.map((d) => d.id)).toEqual([second.id, first.id]);
    expect(list[1]).toMatchObject({ status: 'failed' });
    expect(list[1]).not.toHaveProperty('log');
  });

  it('detalle de un deploy, 404 si no existe y 401 sin sesión', async () => {
    const proj = await createProject();
    const created = (await deploy(proj.id)).json<Deployment>();
    const ok = await ctx.app.inject({
      method: 'GET',
      url: `/api/deployments/${created.id}`,
      headers: { cookie },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ id: created.id, status: 'queued' });

    const missing = await ctx.app.inject({
      method: 'GET',
      url: `/api/deployments/${randomUUID()}`,
      headers: { cookie },
    });
    expect(missing.statusCode).toBe(404);
    const anon = await ctx.app.inject({ method: 'GET', url: `/api/deployments/${created.id}` });
    expect(anon.statusCode).toBe(401);
    const anonHistory = await ctx.app.inject({
      method: 'GET',
      url: `/api/projects/${proj.id}/deployments`,
    });
    expect(anonHistory.statusCode).toBe(401);
  });

  it('historial de un proyecto inexistente: 404', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/api/projects/${randomUUID()}/deployments`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('GET /api/deployments/:id/logs (SSE)', () => {
  it('repite lo ya emitido, sigue en directo y termina con la marca final', async () => {
    const proj = await createProject();
    const dep = (await deploy(proj.id)).json<Deployment>();
    const firstId = await xadd(dep.id, { type: 'line', line: 'clonando' });

    const client = await sse(dep.id);
    expect(client.status).toBe(200);
    expect(client.headers['content-type']).toMatch(/^text\/event-stream/);
    await client.waitFor((c) => lines(c).length === 1);
    expect(client.events[0]).toEqual({ id: firstId, event: 'line', data: 'clonando' });

    await xadd(dep.id, { type: 'line', line: 'construyendo' });
    await xadd(dep.id, { type: 'end', status: 'built' });
    await client.ended;
    expect(lines(client)).toEqual(['clonando', 'construyendo']);
    expect(client.events.at(-1)).toEqual({ event: 'end', data: '{"status":"built"}' });
  });

  it('con Last-Event-ID retoma justo después de ese evento', async () => {
    const proj = await createProject();
    const dep = (await deploy(proj.id)).json<Deployment>();
    await xadd(dep.id, { type: 'line', line: 'uno' });
    const secondId = await xadd(dep.id, { type: 'line', line: 'dos' });
    await xadd(dep.id, { type: 'line', line: 'tres' });
    await xadd(dep.id, { type: 'end', status: 'failed' });

    const client = await sse(dep.id, { 'last-event-id': secondId });
    await client.ended;
    expect(lines(client)).toEqual(['tres']);
  });

  it('si el stream caducó, sirve el log guardado en Postgres con ids db-N', async () => {
    const proj = await createProject();
    const dep = (await deploy(proj.id)).json<Deployment>();
    await setStatus(dep.id, 'failed', 'linea 1\nlinea 2\nlinea 3');

    const client = await sse(dep.id);
    await client.ended;
    expect(client.events).toEqual([
      { id: 'db-1', event: 'line', data: 'linea 1' },
      { id: 'db-2', event: 'line', data: 'linea 2' },
      { id: 'db-3', event: 'line', data: 'linea 3' },
      { event: 'end', data: '{"status":"failed"}' },
    ]);

    // Reconexión sobre el log guardado: no repite lo ya recibido.
    const resumed = await sse(dep.id, { 'last-event-id': 'db-2' });
    await resumed.ended;
    expect(lines(resumed)).toEqual(['linea 3']);

    // Venía siguiendo el stream de Redis, que ya no existe: `reset` y el log entero.
    const fromRedis = await sse(dep.id, { 'last-event-id': '1700000000000-0' });
    await fromRedis.ended;
    expect(fromRedis.events[0]).toEqual({ event: 'reset', data: '' });
    expect(lines(fromRedis)).toEqual(['linea 1', 'linea 2', 'linea 3']);
  });

  it('envía heartbeats y cierra si el deploy termina sin marca final (worker caído)', async () => {
    const proj = await createProject();
    const dep = (await deploy(proj.id)).json<Deployment>();
    await xadd(dep.id, { type: 'line', line: 'empezando' });

    const client = await sse(dep.id);
    await client.waitFor((c) => c.comments.includes('ping'));
    expect(client.ended).toBeInstanceOf(Promise);

    // El barrido del worker lo marca como fallido, sin escribir en el stream.
    await setStatus(dep.id, 'failed');
    await client.ended;
    expect(lines(client)).toEqual(['empezando']);
    expect(client.events.at(-1)).toEqual({ event: 'end', data: '{"status":"failed"}' });
  });

  it('SEGURIDAD: al cerrar la sesión se corta, aunque el build no pare de escribir', async () => {
    const proj = await createProject();
    const dep = (await deploy(proj.id)).json<Deployment>();
    const client = await sse(dep.id);
    const writer = setInterval(() => void xadd(dep.id, { type: 'line', line: 'más' }), 20);
    try {
      await client.waitFor((c) => lines(c).length > 0);
      await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/logout',
        headers: { cookie, origin: WEB_ORIGIN },
      });
      let cut = false;
      void client.ended.then(() => (cut = true));
      await expect.poll(() => cut, { timeout: 3000 }).toBe(true);
    } finally {
      clearInterval(writer);
    }
  });

  it('valida antes de abrir el stream: 401, 404 y Last-Event-ID inválido', async () => {
    const proj = await createProject();
    const dep = (await deploy(proj.id)).json<Deployment>();

    const anon = await openSse(`${baseUrl}/api/deployments/${dep.id}/logs`, {});
    openClients.push(anon);
    expect(anon.status).toBe(401);
    expect((await sse(randomUUID())).status).toBe(404);
    expect((await sse(dep.id, { 'last-event-id': 'abc' })).status).toBe(400);
  });

  it('limita los visores simultáneos y libera el hueco cuando el cliente se desconecta', async () => {
    const proj = await createProject();
    const dep = (await deploy(proj.id)).json<Deployment>();
    const clients = [await sse(dep.id), await sse(dep.id), await sse(dep.id)];
    expect(clients.map((c) => c.status)).toEqual([200, 200, 200]);
    expect((await sse(dep.id)).status).toBe(429);

    // Al cerrar un cliente, el servidor lo detecta y libera su conexión a Redis.
    clients[0]!.close();
    await expect
      .poll(async () => (await sse(dep.id)).status, { timeout: 3000, interval: 100 })
      .toBe(200);
  });
});
