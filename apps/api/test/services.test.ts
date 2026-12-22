import { sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { serviceLogAudit, session } from '@launchpad/db';
import {
  serviceLogStreamKey,
  SERVICES_DISK_KEY,
  SERVICES_SNAPSHOT_KEY,
  type ServiceInfo,
  type ServiceLogAuditEntry,
  type ServicesResponse,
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

// «Servicios del servidor» en la API (Fase 6b): lee la instantánea del worker, logs de ajenos y de la
// plataforma solo con activación (aviso aceptado) y registro de cada activación. Sin acciones.

let ctx: TestContext;
let redis: Redis;
let cookie: string;
let baseUrl: string;

function service(
  name: string,
  group: ServiceInfo['group'],
  over: Partial<ServiceInfo> = {},
): ServiceInfo {
  return {
    name,
    id: '0123456789ab',
    image: 'img:1',
    group,
    composeProject: null,
    composeService: null,
    state: 'running',
    startedAt: null,
    exitCode: null,
    oomKilled: false,
    health: 'none',
    restartCount: 0,
    memoryLimitBytes: null,
    ports: [],
    networks: ['red'],
    mounts: [],
    warnings: [],
    cpuPercent: 1,
    memoryBytes: 1024,
    ...over,
  };
}

beforeAll(async () => {
  ctx = await createTestContext({
    env: { LOGIN_RATE_LIMIT_MAX: '1000' },
    services: { heartbeatMs: 300 },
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
  await ctx.db.execute(sql`TRUNCATE service_log_optin, service_log_audit`);
  await redis.flushdb();
  await seedAdmin(ctx.db);
  cookie = await loginCookie(ctx.app);
  await redis.set(
    SERVICES_SNAPSHOT_KEY,
    JSON.stringify({
      ts: Date.now(),
      services: [
        service('nebula-db-1', 'external', { warnings: ['port-all-interfaces'] }),
        service('launchpad-caddy', 'platform'),
        service('lp-app-11111111-1111-4111-8111-111111111111', 'launchpad-app'),
      ],
    }),
  );
});

function optin(name: string, payload: unknown, origin = WEB_ORIGIN) {
  return ctx.app.inject({
    method: 'PUT',
    url: `/api/services/${name}/log-optin`,
    headers: { cookie, origin },
    payload: payload as object,
  });
}

describe('listado', () => {
  it('devuelve la instantánea con el disco y si sus logs están activados', async () => {
    await redis.set(
      SERVICES_DISK_KEY,
      JSON.stringify({
        ts: 1,
        imagesBytes: 1,
        containersBytes: 2,
        volumesBytes: 3,
        buildCacheBytes: 4,
        byContainer: { 'nebula-db-1': { sizeRwBytes: 10, sizeRootFsBytes: 20 } },
      }),
    );
    await optin('nebula-db-1', { acknowledge: true });
    const res = await ctx.app.inject({ method: 'GET', url: '/api/services', headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const body = res.json<ServicesResponse>();
    const nebula = body.services.find((s) => s.name === 'nebula-db-1')!;
    expect(nebula).toMatchObject({
      logsEnabled: true,
      sizeRwBytes: 10,
      warnings: ['port-all-interfaces'],
    });
    expect(body.services.find((s) => s.name === 'launchpad-caddy')?.logsEnabled).toBe(false);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/services' })).statusCode).toBe(401);
  });
});

describe('activar los logs', () => {
  it.each([
    ['sin cuerpo', undefined],
    ['sin aceptar el aviso', { acknowledge: false }],
    ['con otro valor', { acknowledge: 'sí' }],
  ])('400 %s', async (_label, payload) => {
    expect((await optin('nebula-db-1', payload ?? {})).statusCode).toBe(400);
  });

  it('con el aviso aceptado se activa y se registra; repetir no duplica; desactivar también se registra', async () => {
    expect((await optin('nebula-db-1', { acknowledge: true })).statusCode).toBe(200);
    expect((await optin('nebula-db-1', { acknowledge: true })).statusCode).toBe(200);
    // También los de la plataforma exigen la activación (y se pueden activar).
    expect((await optin('launchpad-caddy', { acknowledge: true })).statusCode).toBe(200);
    const del = await ctx.app.inject({
      method: 'DELETE',
      url: '/api/services/nebula-db-1/log-optin',
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(del.statusCode).toBe(204);
    const audit = (
      await ctx.app.inject({ method: 'GET', url: '/api/services/log-audit', headers: { cookie } })
    ).json<ServiceLogAuditEntry[]>();
    expect(audit.map((a) => [a.containerName, a.action]).reverse()).toEqual([
      ['nebula-db-1', 'enabled'],
      ['launchpad-caddy', 'enabled'],
      ['nebula-db-1', 'disabled'],
    ]);
    expect(await ctx.db.select().from(serviceLogAudit)).toHaveLength(3);
  });

  it('una app de Launchpad → 409; un contenedor que no existe → 404; un nombre inválido → 400; CSRF → 403', async () => {
    expect(
      (await optin('lp-app-11111111-1111-4111-8111-111111111111', { acknowledge: true }))
        .statusCode,
    ).toBe(409);
    expect((await optin('no-existe', { acknowledge: true })).statusCode).toBe(404);
    expect((await optin('..%2Fetc', { acknowledge: true })).statusCode).toBe(400);
    expect(
      (await optin('nebula-db-1', { acknowledge: true }, 'https://evil.example.com')).statusCode,
    ).toBe(403);
  });
});

describe('logs por SSE', () => {
  it('403 si no están activados; con activación se reciben; se cortan al desactivarlos', async () => {
    const closed = await openSse(`${baseUrl}/api/services/nebula-db-1/logs`, { cookie });
    expect(closed.status).toBe(403);
    closed.close();

    await optin('nebula-db-1', { acknowledge: true });
    await redis.xadd(serviceLogStreamKey('nebula-db-1'), '*', 'line', 'hola desde nebula');
    const client = await openSse(`${baseUrl}/api/services/nebula-db-1/logs`, { cookie });
    expect(client.status).toBe(200);
    await client.waitFor((c) => c.events.some((e) => e.data === 'hola desde nebula'));
    await ctx.app.inject({
      method: 'DELETE',
      url: '/api/services/nebula-db-1/log-optin',
      headers: { cookie, origin: WEB_ORIGIN },
    });
    await client.ended;
    expect(client.events.at(-1)?.event).toBe('end');
  });

  it('SEGURIDAD: se cortan cuando la sesión deja de valer', async () => {
    await optin('nebula-db-1', { acknowledge: true });
    const client = await openSse(`${baseUrl}/api/services/nebula-db-1/logs`, { cookie });
    expect(client.status).toBe(200);
    await ctx.db.delete(session);
    await client.ended;
    expect(client.events.map((e) => e.event)).not.toContain('end');
  }, 5000);
});

describe('solo lectura', () => {
  it('no existe ningún endpoint para arrancar, parar, reiniciar o borrar contenedores', async () => {
    for (const [method, url] of [
      ['POST', '/api/services/nebula-db-1/start'],
      ['POST', '/api/services/nebula-db-1/stop'],
      ['POST', '/api/services/nebula-db-1/restart'],
      ['DELETE', '/api/services/nebula-db-1'],
      ['PATCH', '/api/services/nebula-db-1'],
      ['POST', '/api/services'],
    ] as const) {
      const res = await ctx.app.inject({ method, url, headers: { cookie, origin: WEB_ORIGIN } });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
    }
  });
});
