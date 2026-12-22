import { Queue } from 'bullmq';
import { eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { alert, deployment, project, session } from '@launchpad/db';
import {
  appLogInterestKey,
  appLogStreamKey,
  BUILD_QUEUE,
  DISCORD_STATUS_KEY,
  metricsLastExitKey,
  metricsLatestKey,
  metricsSeriesKey,
  type AlertInfo,
  type JobData,
  type MetricSample,
  type MetricsResponse,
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

// Monitorización (Fase 6) en la API: métricas y logs de la app leídos de Redis (la API nunca toca
// Docker), historial de alertas, estado de Discord y «Enviar prueba».

let ctx: TestContext;
let redis: Redis;
let queue: Queue<JobData>;
let cookie: string;
let baseUrl: string;

beforeAll(async () => {
  ctx = await createTestContext({
    env: { LOGIN_RATE_LIMIT_MAX: '1000' },
    monitoring: { heartbeatMs: 300, maxConcurrent: 2 },
  });
  baseUrl = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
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

async function projectWithRunning(name = 'mon') {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie, origin: WEB_ORIGIN },
    payload: { name, repoUrl: `https://github.com/usuario/${name}`, subdomain: name },
  });
  const proj = res.json<Project>();
  const [dep] = await ctx.db
    .insert(deployment)
    .values({
      projectId: proj.id,
      branch: 'main',
      port: 3000,
      status: 'running',
      runningAt: new Date(),
      imageTag: 'launchpad/x:y',
      containerName: 'lp-app-x',
    })
    .returning();
  return { proj, dep: dep! };
}

function sample(deploymentId: string, over: Partial<MetricSample> = {}): MetricSample {
  return {
    ts: Date.now(),
    deploymentId,
    cpuPercent: 12.5,
    memoryBytes: 50 * 1024 * 1024,
    memoryLimitBytes: 512 * 1024 * 1024,
    networkRxBytes: 10,
    networkTxBytes: 20,
    restartCount: 0,
    health: 'healthy',
    containerRunning: true,
    ...over,
  };
}

describe('métricas', () => {
  it('devuelve la última muestra, la serie en orden cronológico y la última caída (OOM)', async () => {
    const { proj, dep } = await projectWithRunning();
    await redis.set(metricsLatestKey(proj.id), JSON.stringify(sample(dep.id)));
    await redis.lpush(
      metricsSeriesKey(proj.id),
      JSON.stringify({ ts: 1, cpuPercent: 1, memoryBytes: 1 }),
      JSON.stringify({ ts: 2, cpuPercent: 2, memoryBytes: 2 }),
    );
    await redis.set(
      metricsLastExitKey(proj.id),
      JSON.stringify({
        ts: 3,
        deploymentId: dep.id,
        exitCode: 137,
        oomKilled: true,
        memoryLimitMb: 64,
      }),
    );
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/api/projects/${proj.id}/metrics`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<MetricsResponse>();
    expect(body.running).toBe(true);
    expect(body.latest?.cpuPercent).toBe(12.5);
    expect(body.series.map((p) => p.ts)).toEqual([1, 2]);
    expect(body.lastExit).toMatchObject({ oomKilled: true, memoryLimitMb: 64 });
  });

  it('descarta muestras y caídas de una versión anterior', async () => {
    const { proj } = await projectWithRunning();
    await redis.set(
      metricsLatestKey(proj.id),
      JSON.stringify(sample('00000000-0000-4000-8000-000000000000')),
    );
    const body = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/projects/${proj.id}/metrics`,
        headers: { cookie },
      })
    ).json<MetricsResponse>();
    expect(body.latest).toBeNull();
  });

  it('401 sin sesión y 404 con un proyecto inexistente', async () => {
    const { proj } = await projectWithRunning();
    expect(
      (await ctx.app.inject({ method: 'GET', url: `/api/projects/${proj.id}/metrics` })).statusCode,
    ).toBe(401);
    const missing = await ctx.app.inject({
      method: 'GET',
      url: '/api/projects/00000000-0000-4000-8000-000000000000/metrics',
      headers: { cookie },
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe('logs de la app en vivo (SSE)', () => {
  it('marca el interés en Redis, envía lo reciente y lo que llega, y renueva el interés', async () => {
    const { proj, dep } = await projectWithRunning();
    await redis.xadd(appLogStreamKey(dep.id), '*', 'line', 'línea antigua');
    const client = await openSse(`${baseUrl}/api/projects/${proj.id}/app-logs`, { cookie });
    expect(client.status).toBe(200);
    await client.waitFor((c) => c.events.some((e) => e.data === 'línea antigua'));
    const ttl = await redis.ttl(appLogInterestKey(dep.id));
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30);
    await redis.xadd(appLogStreamKey(dep.id), '*', 'line', 'línea nueva');
    await client.waitFor((c) => c.events.some((e) => e.data === 'línea nueva'));
    client.close();
  });

  it('termina con `end` cuando la versión deja de estar en marcha', async () => {
    const { proj, dep } = await projectWithRunning();
    const client = await openSse(`${baseUrl}/api/projects/${proj.id}/app-logs`, { cookie });
    await client.waitFor((c) => c.events.some((e) => e.event === 'info'));
    await ctx.db.update(deployment).set({ status: 'stopped' }).where(eq(deployment.id, dep.id));
    await client.ended;
    expect(client.events.at(-1)?.event).toBe('end');
  });

  it('SEGURIDAD: se corta cuando la sesión deja de valer', async () => {
    const { proj } = await projectWithRunning();
    const client = await openSse(`${baseUrl}/api/projects/${proj.id}/app-logs`, { cookie });
    await client.waitFor((c) => c.events.some((e) => e.event === 'info'));
    await ctx.db.delete(session);
    await client.ended;
    expect(client.events.map((e) => e.event)).toEqual(['info']);
  }, 5000);

  it('409 si el proyecto no está en marcha, 401 sin sesión y tope de visores', async () => {
    const { proj, dep } = await projectWithRunning();
    const anon = await openSse(`${baseUrl}/api/projects/${proj.id}/app-logs`, {});
    expect(anon.status).toBe(401);
    anon.close();
    const a = await openSse(`${baseUrl}/api/projects/${proj.id}/app-logs`, { cookie });
    const b = await openSse(`${baseUrl}/api/projects/${proj.id}/app-logs`, { cookie });
    const c = await openSse(`${baseUrl}/api/projects/${proj.id}/app-logs`, { cookie });
    expect(c.status).toBe(429);
    a.close();
    b.close();
    c.close();
    await ctx.db.update(deployment).set({ status: 'stopped' }).where(eq(deployment.id, dep.id));
    const stopped = await openSse(`${baseUrl}/api/projects/${proj.id}/app-logs`, { cookie });
    expect(stopped.status).toBe(409);
    stopped.close();
  });
});

describe('alertas', () => {
  it('historial (con filtro por proyecto) y estado de Discord sin la URL', async () => {
    const { proj } = await projectWithRunning('uno');
    const other = await projectWithRunning('dos');
    await ctx.db.insert(alert).values([
      { projectId: proj.id, kind: 'deploy_failed', message: 'build roto', delivered: true },
      { projectId: other.proj.id, kind: 'container_down', message: 'OOM' },
    ]);
    const all = (
      await ctx.app.inject({ method: 'GET', url: '/api/alerts', headers: { cookie } })
    ).json<AlertInfo[]>();
    expect(all).toHaveLength(2);
    const one = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/alerts?projectId=${proj.id}`,
        headers: { cookie },
      })
    ).json<AlertInfo[]>();
    expect(one).toEqual([
      expect.objectContaining({ projectName: 'uno', kind: 'deploy_failed', delivered: true }),
    ]);

    const off = await ctx.app.inject({
      method: 'GET',
      url: '/api/alerts/status',
      headers: { cookie },
    });
    expect(off.json()).toEqual({ discordConfigured: false });
    await redis.set(DISCORD_STATUS_KEY, '1');
    const on = await ctx.app.inject({
      method: 'GET',
      url: '/api/alerts/status',
      headers: { cookie },
    });
    expect(on.json()).toEqual({ discordConfigured: true });
  });

  it('«Enviar prueba» encola un job alert-test (CSRF y sesión exigidos)', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/alerts/test',
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(res.statusCode).toBe(202);
    const jobs = await queue.getJobs(['waiting', 'prioritized', 'delayed']);
    expect(jobs.map((j) => j.data)).toContainEqual({ kind: 'alert-test' });
    const csrf = await ctx.app.inject({
      method: 'POST',
      url: '/api/alerts/test',
      headers: { cookie, origin: 'https://evil.example.com' },
    });
    expect(csrf.statusCode).toBe(403);
  });

  it('silenciar las alertas de un proyecto (alertsEnabled)', async () => {
    const { proj } = await projectWithRunning();
    expect(proj.alertsEnabled).toBe(true);
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${proj.id}`,
      headers: { cookie, origin: WEB_ORIGIN },
      payload: { alertsEnabled: false },
    });
    expect(res.json<Project>().alertsEnabled).toBe(false);
    const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(row?.alertsEnabled).toBe(false);
  });
});
