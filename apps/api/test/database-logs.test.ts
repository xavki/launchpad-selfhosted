import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { managedDatabase, session } from '@launchpad/db';
import {
  dbLogInterestKey,
  dbLogStreamKey,
  dbMetricsLatestKey,
  dbMetricsSeriesKey,
  type DbMetricsResponse,
  type Project,
} from '@launchpad/shared';
import {
  createTestContext,
  createTestRedis,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';
import { openSse } from './sse-client';

// Cierre de la Fase 7: logs de la BD en vivo y CPU/RAM, con el mismo mecanismo SSE/REST que la Fase 6
// (ver monitoring.test.ts). La API nunca toca Docker: solo renueva el interés y lee de Redis.

const KEY = randomBytes(32);
let ctx: TestContext;
let redis: Redis;
let cookie: string;
let baseUrl: string;

beforeAll(async () => {
  ctx = await createTestContext({
    env: { LOGIN_RATE_LIMIT_MAX: '1000', MASTER_KEY: KEY.toString('base64') },
    database: { heartbeatMs: 300, maxConcurrentLogs: 2 },
  });
  baseUrl = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
  redis = createTestRedis();
});
afterAll(async () => {
  redis.disconnect();
  await ctx.close();
});
beforeEach(async () => {
  await resetDb(ctx.db);
  await redis.flushdb();
  await seedAdmin(ctx.db);
  cookie = await loginCookie(ctx.app);
});

function call(method: 'GET' | 'POST', url: string, payload?: object) {
  return ctx.app.inject({
    method,
    url,
    headers: { cookie, origin: WEB_ORIGIN },
    ...(payload ? { payload } : {}),
  });
}

async function readyProject(name = 'db-logs') {
  const created = await call('POST', '/api/projects', {
    name,
    repoUrl: `https://github.com/usuario/${name}`,
    subdomain: name,
  });
  const proj = created.json<Project>();
  const create = await call('POST', `/api/projects/${proj.id}/database`, {});
  expect(create.statusCode).toBe(202);
  await ctx.db
    .update(managedDatabase)
    .set({ status: 'ready', pgVersion: '17.12' })
    .where(eq(managedDatabase.projectId, proj.id));
  return proj;
}

describe('CPU/RAM de la BD', () => {
  it('última muestra y serie cronológica', async () => {
    const proj = await readyProject();
    await redis.set(
      dbMetricsLatestKey(proj.id),
      JSON.stringify({
        ts: 9,
        cpuPercent: 3,
        memoryBytes: 1,
        memoryLimitBytes: 2,
        containerRunning: true,
      }),
    );
    await redis.lpush(
      dbMetricsSeriesKey(proj.id),
      JSON.stringify({ ts: 1, cpuPercent: 1, memoryBytes: 1 }),
      JSON.stringify({ ts: 2, cpuPercent: 2, memoryBytes: 2 }),
    );
    const res = await call('GET', `/api/projects/${proj.id}/database/metrics`);
    expect(res.statusCode).toBe(200);
    const body = res.json<DbMetricsResponse>();
    expect(body.latest?.cpuPercent).toBe(3);
    expect(body.series.map((p) => p.ts)).toEqual([1, 2]);
  });
});

describe('logs de la BD en vivo (SSE)', () => {
  it('marca el interés en Redis, envía lo reciente y lo que llega, y renueva el interés', async () => {
    const proj = await readyProject();
    await redis.xadd(dbLogStreamKey(proj.id), '*', 'line', 'línea antigua');
    const client = await openSse(`${baseUrl}/api/projects/${proj.id}/database-logs`, { cookie });
    expect(client.status).toBe(200);
    await client.waitFor((c) => c.events.some((e) => e.data === 'línea antigua'));
    const ttl = await redis.ttl(dbLogInterestKey(proj.id));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30);
    await redis.xadd(dbLogStreamKey(proj.id), '*', 'line', 'línea nueva');
    await client.waitFor((c) => c.events.some((e) => e.data === 'línea nueva'));
    client.close();
  });

  it('termina con `end` cuando la BD deja de estar lista', async () => {
    const proj = await readyProject();
    const client = await openSse(`${baseUrl}/api/projects/${proj.id}/database-logs`, { cookie });
    await client.waitFor((c) => c.events.some((e) => e.event === 'info'));
    await ctx.db
      .update(managedDatabase)
      .set({ status: 'deleting' })
      .where(eq(managedDatabase.projectId, proj.id));
    await client.ended;
    expect(client.events.at(-1)?.event).toBe('end');
  });

  it('SEGURIDAD: se corta cuando la sesión deja de valer', async () => {
    const proj = await readyProject();
    const client = await openSse(`${baseUrl}/api/projects/${proj.id}/database-logs`, { cookie });
    await client.waitFor((c) => c.events.some((e) => e.event === 'info'));
    await ctx.db.delete(session);
    await client.ended;
    expect(client.events.map((e) => e.event)).toEqual(['info']);
  }, 5000);

  it('409 si la BD no está lista, 401 sin sesión y tope de visores', async () => {
    const proj = await readyProject();
    const anon = await openSse(`${baseUrl}/api/projects/${proj.id}/database-logs`, {});
    expect(anon.status).toBe(401);
    anon.close();
    const a = await openSse(`${baseUrl}/api/projects/${proj.id}/database-logs`, { cookie });
    const b = await openSse(`${baseUrl}/api/projects/${proj.id}/database-logs`, { cookie });
    const c = await openSse(`${baseUrl}/api/projects/${proj.id}/database-logs`, { cookie });
    expect(c.status).toBe(429);
    a.close();
    b.close();
    c.close();
    await ctx.db
      .update(managedDatabase)
      .set({ status: 'deleting' })
      .where(eq(managedDatabase.projectId, proj.id));
    const notReady = await openSse(`${baseUrl}/api/projects/${proj.id}/database-logs`, { cookie });
    expect(notReady.status).toBe(409);
    notReady.close();
  });
});
