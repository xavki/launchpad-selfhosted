import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import type { Project, RollbackResponse } from '@launchpad/shared';
import { deployment, project } from '@launchpad/db';
import {
  createTestContext,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';

// Fase 9: configuración de apps completas en la API (build target, release command, límites y
// estrategia), con su validación en Zod y sus CHECK en Postgres.

let ctx: TestContext;
let cookie: string;

const base = { name: 'app', repoUrl: 'https://github.com/usuario/app', subdomain: 'app' };

beforeAll(async () => {
  ctx = await createTestContext({ env: { LOGIN_RATE_LIMIT_MAX: '1000' } });
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await resetDb(ctx.db);
  await seedAdmin(ctx.db);
  cookie = await loginCookie(ctx.app);
});

async function create(payload: object = base) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie, origin: WEB_ORIGIN },
    payload,
  });
  return res;
}

async function patch(id: string, payload: object) {
  return ctx.app.inject({
    method: 'PATCH',
    url: `/api/projects/${id}`,
    headers: { cookie, origin: WEB_ORIGIN },
    payload,
  });
}

describe('build target', () => {
  it('se crea sin etapa (null) y se puede fijar y quitar', async () => {
    const created = (await create()).json<Project>();
    expect(created.buildTarget).toBeNull();
    const set = await patch(created.id, { buildTarget: 'web' });
    expect(set.statusCode).toBe(200);
    expect(set.json<Project>().buildTarget).toBe('web');
    const cleared = await patch(created.id, { buildTarget: null });
    expect(cleared.json<Project>().buildTarget).toBeNull();
    const withTarget = await create({ ...base, name: 'b', subdomain: 'b', buildTarget: 'runtime' });
    expect(withTarget.json<Project>().buildTarget).toBe('runtime');
  });

  it.each(['--output=type=local,dest=/', '-web', 'web app', 'a/b', 'a'.repeat(65)])(
    'una etapa inválida (%j) → 400',
    async (buildTarget) => {
      const created = (await create()).json<Project>();
      const res = await patch(created.id, { buildTarget });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR' });
    },
  );

  it('Postgres rechaza una etapa inválida aunque se salte la API', async () => {
    await expect(
      ctx.db.insert(project).values({ ...base, buildTarget: '--target=x' }),
    ).rejects.toThrow();
  });
});

describe('release command', () => {
  it('por defecto no hay release (timeout 300 s); se configura etapa, argumentos y timeout', async () => {
    const created = (await create()).json<Project>();
    expect(created).toMatchObject({
      releaseTarget: null,
      releaseCommand: null,
      releaseTimeoutSeconds: 300,
    });
    const res = await patch(created.id, {
      releaseTarget: 'migrate',
      releaseCommand: ['node', 'dist/migrate.js', '--name=con espacios'],
      releaseTimeoutSeconds: 600,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<Project>()).toMatchObject({
      releaseTarget: 'migrate',
      releaseCommand: ['node', 'dist/migrate.js', '--name=con espacios'],
      releaseTimeoutSeconds: 600,
    });
    const cleared = await patch(created.id, { releaseTarget: null, releaseCommand: null });
    expect(cleared.json<Project>()).toMatchObject({ releaseTarget: null, releaseCommand: null });
  });

  it.each([
    ['una cadena en vez de lista (no hay shell)', { releaseCommand: 'npm run migrate' }],
    ['una lista vacía', { releaseCommand: [] }],
    ['un argumento vacío', { releaseCommand: ['node', ''] }],
    ['un salto de línea', { releaseCommand: ['sh', '-c', 'a\nb'] }],
    ['un carácter NUL', { releaseCommand: ['a\u0000b'] }],
    ['más de 32 argumentos', { releaseCommand: Array.from({ length: 33 }, () => 'x') }],
    ['un argumento de más de 1024', { releaseCommand: ['x'.repeat(1025)] }],
    ['timeout por debajo de 10 s', { releaseTimeoutSeconds: 5 }],
    ['timeout por encima de 1800 s', { releaseTimeoutSeconds: 1801 }],
    ['timeout no entero', { releaseTimeoutSeconds: 30.5 }],
    ['etapa de release inválida', { releaseTarget: '--output=x' }],
  ])('%s → 400', async (_caso, payload) => {
    const created = (await create()).json<Project>();
    const res = await patch(created.id, payload);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR' });
  });

  it('Postgres rechaza un comando que no es una lista y un timeout fuera de rango', async () => {
    await expect(
      ctx.db
        .insert(project)
        .values({ ...base, releaseCommand: sql`'"npm run migrate"'::jsonb` as never }),
    ).rejects.toThrow();
    await expect(
      ctx.db.insert(project).values({ ...base, releaseCommand: sql`'[]'::jsonb` as never }),
    ).rejects.toThrow();
    await expect(
      ctx.db.insert(project).values({ ...base, releaseTimeoutSeconds: 5 }),
    ).rejects.toThrow();
    await expect(ctx.db.insert(project).values({ ...base, releaseTarget: '-x' })).rejects.toThrow();
  });
});

describe('rollback y releases', () => {
  async function history(withLaterRelease: boolean) {
    const proj = (await create()).json<Project>();
    const t = (s: number) => new Date(Date.UTC(2026, 10, 29, 12, 0, s));
    const [old] = await ctx.db
      .insert(deployment)
      .values({
        projectId: proj.id,
        branch: 'main',
        port: 3000,
        status: 'stopped',
        runningAt: t(1),
        stoppedAt: t(2),
        imageTag: `launchpad/${proj.id}:v1`,
        createdAt: t(0),
        // Un release ANTERIOR (o el de la propia versión de destino) no cuenta.
        releaseStatus: 'succeeded',
      })
      .returning();
    await ctx.db.insert(deployment).values({
      projectId: proj.id,
      branch: 'main',
      port: 3000,
      status: 'running',
      runningAt: t(3),
      imageTag: `launchpad/${proj.id}:v2`,
      createdAt: t(2),
      releaseStatus: withLaterRelease ? 'succeeded' : null,
    });
    return old!;
  }

  it.each([
    [true, 'hubo una migración después de la versión de destino'],
    [false, 'no hubo releases después'],
  ])('schemaWarning = %s cuando %s', async (expected) => {
    const old = await history(expected);
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/deployments/${old.id}/rollback`,
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json<RollbackResponse>();
    expect(body.schemaWarning).toBe(expected);
    expect(body.releaseStatus).toBeNull();
  });
});

describe('límites y estrategia', () => {
  async function runningVersion(projectId: string, runtimeConfigVersion: number | null) {
    await ctx.db.insert(deployment).values({
      projectId,
      branch: 'main',
      port: 3000,
      status: 'running',
      runningAt: new Date(),
      imageTag: `launchpad/${projectId}:v1`,
      runtimeConfigVersion,
    });
  }

  it('por defecto, sin límites propios y zero-downtime; se fijan y se quitan', async () => {
    const created = (await create()).json<Project>();
    expect(created).toMatchObject({
      cpus: null,
      memoryMb: null,
      deployStrategy: 'zero-downtime',
      runtimeConfigPending: false,
    });
    const res = await patch(created.id, { cpus: 0.75, memoryMb: 768, deployStrategy: 'recreate' });
    expect(res.statusCode).toBe(200);
    expect(res.json<Project>()).toMatchObject({
      cpus: 0.75,
      memoryMb: 768,
      deployStrategy: 'recreate',
    });
    expect(res.json()).not.toHaveProperty('runtimeConfigVersion');
    const cleared = await patch(created.id, { cpus: null, memoryMb: null });
    expect(cleared.json<Project>()).toMatchObject({ cpus: null, memoryMb: null });
  });

  it.each([
    ['CPU por debajo de 0,1', { cpus: 0.05 }],
    ['CPU por encima de 4', { cpus: 4.5 }],
    ['CPU con tres decimales', { cpus: 0.125 }],
    ['CPU como texto', { cpus: '1' }],
    ['RAM por debajo de 64 MB', { memoryMb: 32 }],
    ['RAM por encima de 8192 MB', { memoryMb: 9000 }],
    ['RAM no entera', { memoryMb: 512.5 }],
    ['estrategia desconocida', { deployStrategy: 'blue-green' }],
  ])('%s → 400', async (_caso, payload) => {
    const created = (await create()).json<Project>();
    const res = await patch(created.id, payload);
    expect(res.statusCode).toBe(400);
  });

  it('Postgres rechaza límites fuera de rango aunque se salte la API', async () => {
    await expect(ctx.db.insert(project).values({ ...base, cpus: 8 })).rejects.toThrow();
    await expect(ctx.db.insert(project).values({ ...base, memoryMb: 16 })).rejects.toThrow();
  });

  it('cambiar límites o estrategia deja la versión en marcha «pendiente de aplicar»; otros campos no', async () => {
    const created = (await create()).json<Project>();
    await runningVersion(created.id, 0);
    expect(
      (await patch(created.id, { autoDeploy: false })).json<Project>().runtimeConfigPending,
    ).toBe(false);
    // El mismo valor que ya tenía no cuenta como cambio.
    expect(
      (await patch(created.id, { deployStrategy: 'zero-downtime' })).json<Project>()
        .runtimeConfigPending,
    ).toBe(false);
    const changed = await patch(created.id, { memoryMb: 768 });
    expect(changed.json<Project>().runtimeConfigPending).toBe(true);
    const [row] = await ctx.db
      .select()
      .from(project)
      .where(sql`${project.id} = ${created.id}`);
    expect(row!.runtimeConfigVersion).toBe(1);
    // Cuando la versión en marcha arranca con esa configuración (lo hace «Aplicar»), deja de estar pendiente.
    await ctx.db
      .update(deployment)
      .set({ runtimeConfigVersion: 1 })
      .where(sql`${deployment.projectId} = ${created.id}`);
    const get = await ctx.app.inject({
      method: 'GET',
      url: `/api/projects/${created.id}`,
      headers: { cookie },
    });
    expect(get.json<Project>().runtimeConfigPending).toBe(false);
  });

  it('una versión arrancada antes de la Fase 9 (sin contador) cuenta como configuración 0', async () => {
    const created = (await create()).json<Project>();
    await runningVersion(created.id, null);
    const list = await ctx.app.inject({ method: 'GET', url: '/api/projects', headers: { cookie } });
    expect(list.json<Project[]>()[0]!.runtimeConfigPending).toBe(false);
  });
});
