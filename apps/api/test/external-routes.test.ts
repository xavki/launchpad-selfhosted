import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { externalNetwork, externalRoute, externalRouteAudit } from '@launchpad/db';
import type { DbJobData, ExternalRoute } from '@launchpad/shared';
import type { DeployQueue } from '../src/deploy-queue';
import {
  createTestContext,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';

let ctx: TestContext;
let cookie: string;
const jobs: unknown[] = [];
let queueFails = false;

const queue: DeployQueue = {
  enqueue: async (deploymentId) => void jobs.push({ kind: 'deploy', deploymentId }),
  enqueueOperation: async (kind, projectId) => void jobs.push({ kind, projectId }),
  enqueueCleanup: async (projectId, options) =>
    void jobs.push({ kind: 'cleanup', projectId, ...options }),
  enqueueDb: async (data: DbJobData) => void jobs.push(data),
  enqueueAlertTest: async () => {},
  enqueueExternalRoutes: async () => {
    if (queueFails) throw new Error('cola caída');
    jobs.push({ kind: 'external-routes' });
  },
  close: async () => {},
};

const nebula = {
  subdomain: 'nebula',
  network: 'nebula',
  upstreamHost: 'nebula-prod-proxy-1',
  upstreamPort: 8080,
};

function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  return ctx.app.inject({
    method,
    url,
    headers: { cookie, origin: WEB_ORIGIN },
    ...(payload ? { payload } : {}),
  });
}

async function audit() {
  return ctx.db.select().from(externalRouteAudit).orderBy(externalRouteAudit.createdAt);
}

beforeAll(async () => {
  ctx = await createTestContext({
    env: { LOGIN_RATE_LIMIT_MAX: '1000', RESERVED_SUBDOMAINS: 'n8n,nebula' },
    deployQueue: queue,
  });
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await resetDb(ctx.db);
  await ctx.db.execute(
    sql`TRUNCATE external_route, external_network, external_route_audit RESTART IDENTITY CASCADE`,
  );
  await seedAdmin(ctx.db);
  cookie = await loginCookie(ctx.app);
  jobs.length = 0;
  queueFails = false;
});

describe('sin sesión', () => {
  const id = randomUUID();
  it.each([
    ['GET', '/api/external-routes'],
    ['GET', '/api/external-routes/audit'],
    ['POST', '/api/external-routes'],
    ['PATCH', `/api/external-routes/${id}`],
    ['DELETE', `/api/external-routes/${id}`],
  ] as const)('%s %s → 401', async (method, url) => {
    const res = await ctx.app.inject({ method, url, payload: nebula });
    expect(res.statusCode).toBe(401);
  });
});

describe('alta, cambio y baja (con auditoría)', () => {
  it('crea la ruta de Nebula (aunque "nebula" esté reservado para proyectos), su red y avisa al worker', async () => {
    const res = await call('POST', '/api/external-routes', nebula);
    expect(res.statusCode).toBe(201);
    const body = res.json<ExternalRoute>();
    expect(body).toMatchObject({
      ...nebula,
      networkName: 'launchpad-ext-nebula',
      networkSubnet: null,
      caddyIp: null,
      appliedAt: null,
      error: null,
    });
    expect(body.url).toMatch(/^https?:\/\/nebula\./);
    expect(jobs).toEqual([{ kind: 'external-routes' }]);
    const [net] = await ctx.db.select().from(externalNetwork);
    expect(net).toMatchObject({ name: 'nebula', subnet: null });
    expect(await audit()).toEqual([
      expect.objectContaining({
        routeId: body.id,
        action: 'created',
        detail: 'nebula → nebula-prod-proxy-1:8080 (red launchpad-ext-nebula)',
      }),
    ]);
  });

  it('muestra la subred y la IP fija de Caddy (.2) cuando el worker ya la asignó', async () => {
    const { id } = (await call('POST', '/api/external-routes', nebula)).json<ExternalRoute>();
    await ctx.db
      .update(externalNetwork)
      .set({ subnet: '10.204.0.0/24' })
      .where(eq(externalNetwork.name, 'nebula'));
    const list = (await call('GET', '/api/external-routes')).json<ExternalRoute[]>();
    expect(list).toEqual([
      expect.objectContaining({ id, networkSubnet: '10.204.0.0/24', caddyIp: '10.204.0.2' }),
    ]);
  });

  it('cambia el destino: auditoría con antes ⇒ después y el estado vuelve a pendiente', async () => {
    const { id } = (await call('POST', '/api/external-routes', nebula)).json<ExternalRoute>();
    await ctx.db
      .update(externalRoute)
      .set({ appliedAt: new Date(), error: null })
      .where(eq(externalRoute.id, id));
    const res = await call('PATCH', `/api/external-routes/${id}`, { upstreamPort: 9090 });
    expect(res.statusCode).toBe(200);
    expect(res.json<ExternalRoute>()).toMatchObject({ upstreamPort: 9090, appliedAt: null });
    const entries = await audit();
    expect(entries.at(-1)).toMatchObject({
      routeId: id,
      action: 'updated',
      detail:
        'nebula → nebula-prod-proxy-1:8080 (red launchpad-ext-nebula) ⇒ nebula → nebula-prod-proxy-1:9090 (red launchpad-ext-nebula)',
    });
    expect(jobs).toHaveLength(2);
  });

  it('borra: 204, auditoría «deleted» con el id (lo que autoriza al worker a quitarla de Caddy); la red se conserva', async () => {
    const { id } = (await call('POST', '/api/external-routes', nebula)).json<ExternalRoute>();
    expect((await call('DELETE', `/api/external-routes/${id}`)).statusCode).toBe(204);
    expect(await ctx.db.select().from(externalRoute)).toEqual([]);
    expect(await ctx.db.select().from(externalNetwork)).toHaveLength(1);
    expect((await audit()).at(-1)).toMatchObject({ routeId: id, action: 'deleted' });
    expect((await call('DELETE', `/api/external-routes/${id}`)).statusCode).toBe(404);
    expect(jobs).toHaveLength(2);
  });

  it('si la cola falla, el cambio se guarda igual (la reconciliación periódica lo aplica)', async () => {
    queueFails = true;
    const res = await call('POST', '/api/external-routes', nebula);
    expect(res.statusCode).toBe(201);
    expect(await ctx.db.select().from(externalRoute)).toHaveLength(1);
  });

  it('la auditoría se lista de la más reciente a la más antigua', async () => {
    const { id } = (await call('POST', '/api/external-routes', nebula)).json<ExternalRoute>();
    await call('DELETE', `/api/external-routes/${id}`);
    const list = (await call('GET', '/api/external-routes/audit')).json<{ action: string }[]>();
    expect(list.map((e) => e.action)).toEqual(['deleted', 'created']);
  });
});

describe('validación', () => {
  it.each([
    ['subdominio de la plataforma', { subdomain: 'launchpad' }],
    ['destino de Launchpad', { upstreamHost: 'api' }],
    ['destino lp-*', { upstreamHost: 'lp-app-x' }],
    ['destino por IP', { upstreamHost: '10.201.0.2' }],
    ['puerto inválido', { upstreamPort: 0 }],
    ['clave desconocida', { extra: true }],
  ])('SEGURIDAD: rechaza %s', async (_caso, change) => {
    const res = await call('POST', '/api/external-routes', { ...nebula, ...change });
    expect(res.statusCode).toBe(400);
    expect(await ctx.db.select().from(externalRoute)).toEqual([]);
  });

  it('id mal formado → 400; inexistente → 404', async () => {
    expect((await call('PATCH', '/api/external-routes/x', { upstreamPort: 1 })).statusCode).toBe(
      400,
    );
    expect(
      (await call('PATCH', `/api/external-routes/${randomUUID()}`, { upstreamPort: 1 })).statusCode,
    ).toBe(404);
  });
});

describe('un subdominio es de un proyecto o de una ruta externa, nunca de los dos', () => {
  const project = (subdomain: string) => ({
    name: `p-${subdomain}`,
    repoUrl: 'https://github.com/usuario/p',
    subdomain,
  });

  it('una ruta externa no puede quedarse el subdominio de un proyecto (ni al crear ni al cambiar)', async () => {
    expect((await call('POST', '/api/projects', project('blog'))).statusCode).toBe(201);
    const res = await call('POST', '/api/external-routes', { ...nebula, subdomain: 'blog' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ message: 'Ese subdominio lo usa el proyecto p-blog' });

    const { id } = (await call('POST', '/api/external-routes', nebula)).json<ExternalRoute>();
    expect(
      (await call('PATCH', `/api/external-routes/${id}`, { subdomain: 'blog' })).statusCode,
    ).toBe(409);
  });

  it('un proyecto no puede quedarse el subdominio de una ruta externa (ni al crear ni al cambiar)', async () => {
    await call('POST', '/api/external-routes', { ...nebula, subdomain: 'tienda' });
    const res = await call('POST', '/api/projects', project('tienda'));
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ message: 'Ese subdominio lo usa una ruta externa' });

    const created = (await call('POST', '/api/projects', project('otro'))).json<{ id: string }>();
    expect(
      (await call('PATCH', `/api/projects/${created.id}`, { subdomain: 'tienda' })).statusCode,
    ).toBe(409);
  });

  it('dos rutas externas no pueden tener el mismo subdominio', async () => {
    await call('POST', '/api/external-routes', nebula);
    expect((await call('POST', '/api/external-routes', nebula)).statusCode).toBe(409);
  });

  it('peticiones simultáneas (proyecto y ruta con el mismo subdominio): solo una lo consigue', async () => {
    for (let i = 0; i < 10; i++) {
      const sub = `carrera-${i}`;
      const [a, b] = await Promise.all([
        call('POST', '/api/projects', project(sub)),
        call('POST', '/api/external-routes', { ...nebula, subdomain: sub }),
      ]);
      expect([a.statusCode, b.statusCode].sort(), sub).toEqual([201, 409]);
    }
  });
});
