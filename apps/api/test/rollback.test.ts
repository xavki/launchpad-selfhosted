import { Queue } from 'bullmq';
import { eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deployment, project } from '@launchpad/db';
import { BUILD_QUEUE, type Deployment, type JobData, type Project } from '@launchpad/shared';
import {
  createTestContext,
  createTestRedis,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';

// POST /api/deployments/:id/rollback: crea un deploy nuevo que reutiliza la imagen de una versión
// anterior, pausa el deploy automático y descarta un push pendiente, todo en una transacción.

let ctx: TestContext;
let redis: Redis;
let queue: Queue<JobData>;
let cookie: string;

beforeAll(async () => {
  ctx = await createTestContext({ env: { LOGIN_RATE_LIMIT_MAX: '1000' } });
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

async function setup() {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie, origin: WEB_ORIGIN },
    payload: { name: 'app', repoUrl: 'https://github.com/usuario/app', subdomain: 'app' },
  });
  const proj = res.json<Project>();
  await ctx.db.update(project).set({ redeployRequested: true }).where(eq(project.id, proj.id));
  const now = new Date();
  const [old] = await ctx.db
    .insert(deployment)
    .values({
      projectId: proj.id,
      branch: 'main',
      port: 8081,
      status: 'stopped',
      runningAt: now,
      stoppedAt: now,
      imageTag: `launchpad/${proj.id}:old`,
      type: 'static',
      healthcheckPath: '/antes',
      buildTarget: 'web',
      commitSha: 'a'.repeat(40),
      commitMessage: 'versión anterior',
    })
    .returning();
  const [current] = await ctx.db
    .insert(deployment)
    .values({
      projectId: proj.id,
      branch: 'main',
      port: 3000,
      status: 'running',
      runningAt: now,
      imageTag: `launchpad/${proj.id}:new`,
      type: 'node',
    })
    .returning();
  return { proj, old: old!, current: current! };
}

const rollback = (id: string, headers: Record<string, string> = { cookie, origin: WEB_ORIGIN }) =>
  ctx.app.inject({ method: 'POST', url: `/api/deployments/${id}/rollback`, headers });

describe('rollback', () => {
  it('crea un deploy `rollback` con la imagen, el puerto, el tipo y el healthcheck de la versión de origen', async () => {
    const { proj, old } = await setup();
    const res = await rollback(old.id);
    expect(res.statusCode).toBe(201);
    const created = res.json<Deployment>();
    expect(created).toMatchObject({
      trigger: 'rollback',
      status: 'queued',
      sourceDeploymentId: old.id,
      imageTag: old.imageTag,
      port: 8081,
      type: 'static',
      healthcheckPath: '/antes',
      // Fase 9: la etapa con la que se construyó la imagen de origen (dato del historial).
      buildTarget: 'web',
      commitSha: old.commitSha,
    });
    expect(await queue.getJobs(['waiting']).then((j) => j.map((x) => x.data))).toEqual([
      { kind: 'deploy', deploymentId: created.id },
    ]);
    // Pausa el deploy automático y descarta el push pendiente (si no, desharía el rollback).
    const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(row).toMatchObject({ autoDeploy: false, redeployRequested: false });
  });

  it('la versión actual no es elegible (422); ni las que nunca estuvieron en marcha', async () => {
    const { proj, current } = await setup();
    expect((await rollback(current.id)).json()).toMatchObject({ error: 'ALREADY_CURRENT' });
    for (const values of [
      { status: 'failed' as const, imageTag: 'x' },
      { status: 'built' as const, imageTag: 'x' },
      { status: 'stopped' as const, imageTag: null, runningAt: new Date() },
      { status: 'stopped' as const, imageTag: 'x', runningAt: null },
    ]) {
      const [dep] = await ctx.db
        .insert(deployment)
        .values({ projectId: proj.id, branch: 'main', port: 3000, ...values })
        .returning();
      const res = await rollback(dep!.id);
      expect(res.statusCode, JSON.stringify(values)).toBe(422);
    }
  });

  it('una versión cuya imagen borró la limpieza no es elegible (422) y no toca el proyecto', async () => {
    const { proj, old } = await setup();
    const removedAt = new Date();
    await ctx.db
      .update(deployment)
      .set({ imageRemovedAt: removedAt })
      .where(eq(deployment.id, old.id));
    const res = await rollback(old.id);
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: 'IMAGE_REMOVED' });
    expect(await queue.getJobs(['waiting'])).toEqual([]);
    const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(row).toMatchObject({ autoDeploy: true, redeployRequested: true });
    // El historial expone la marca (el panel oculta el botón de rollback con ella).
    const list = await ctx.app.inject({
      method: 'GET',
      url: `/api/projects/${proj.id}/deployments`,
      headers: { cookie },
    });
    const listed = list.json<Deployment[]>().find((d) => d.id === old.id);
    expect(listed?.imageRemovedAt).toBe(removedAt.toISOString());
  });

  it('con un deploy activo: 409 y el deploy automático NO cambia (transacción)', async () => {
    const { proj, old } = await setup();
    await ctx.db
      .insert(deployment)
      .values({ projectId: proj.id, branch: 'main', port: 3000, status: 'building' });
    expect((await rollback(old.id)).statusCode).toBe(409);
    const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(row).toMatchObject({ autoDeploy: true, redeployRequested: true });
  });

  it('si la cola falla: 503, y el deploy automático y el push pendiente siguen como estaban', async () => {
    const { proj, old } = await setup();
    vi.spyOn(ctx.app.deployQueue, 'enqueue').mockRejectedValueOnce(new Error('Redis caído'));
    expect((await rollback(old.id)).statusCode).toBe(503);
    const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(row).toMatchObject({ autoDeploy: true, redeployRequested: true });
    // Y se puede repetir.
    expect((await rollback(old.id)).statusCode).toBe(201);
  });

  it('404, 401 sin sesión y 403 desde otro origen (CSRF)', async () => {
    const { old } = await setup();
    expect((await rollback('00000000-0000-4000-8000-000000000000')).statusCode).toBe(404);
    expect((await rollback(old.id, { origin: WEB_ORIGIN })).statusCode).toBe(401);
    expect(
      (await rollback(old.id, { cookie, origin: 'https://evil.example.com' })).statusCode,
    ).toBe(403);
    expect((await rollback(old.id, { cookie, 'sec-fetch-site': 'same-site' })).statusCode).toBe(
      403,
    );
  });
});
