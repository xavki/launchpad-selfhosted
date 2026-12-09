import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { deployment } from '@launchpad/db';
import { deploymentLogStreamKey, logEntryFromFields, logEntryToFields } from '@launchpad/shared';
import { sweepOnStartup } from '../src/sweep';
import { createTestServices, insertDeployment, insertProject, resetState } from './helpers';

const services = createTestServices();
const { db, redis } = services;

afterAll(() => services.close());
beforeEach(() => resetState(db, redis));

// BUILD_ROOT inexistente para los tests que no prueban la limpieza: nunca el TEMP del sistema.
const NO_ROOT = join(tmpdir(), 'lp-no-existe-nunca-xyz');

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

async function load(id: string) {
  const [row] = await db.select().from(deployment).where(eq(deployment.id, id));
  return row!;
}

describe('barrido de arranque', () => {
  it('marca como fallidos los builds interrumpidos, guarda su log parcial y cierra el stream', async () => {
    const proj = await insertProject(db);
    const dep = await insertDeployment(db, proj.id, { status: 'building' });
    const key = deploymentLogStreamKey(dep.id);
    await redis.xadd(key, '*', ...logEntryToFields({ type: 'line', line: 'paso 1' }));

    const result = await sweepOnStartup({
      db,
      redis,
      queue: { getJob: async () => undefined },
      buildRoot: NO_ROOT,
    });
    expect(result.interrupted).toBe(1);

    const row = await load(dep.id);
    expect(row).toMatchObject({ status: 'failed', error: 'El worker se detuvo durante el build' });
    expect(row.log).toBe('paso 1\n==> El worker se detuvo durante el build');
    const entries = await redis.xrange(key, '-', '+');
    expect(logEntryFromFields(entries.at(-1)![1])).toEqual({ type: 'end', status: 'failed' });
  });

  it('falla los deploys en cola cuyo job se perdió, pero respeta los recientes y los que tienen job', async () => {
    const proj = await insertProject(db);
    const proj2 = await insertProject(db);
    const proj3 = await insertProject(db);
    const lost = await insertDeployment(db, proj.id, { createdAt: minutesAgo(10) });
    const recent = await insertDeployment(db, proj2.id);
    const withJob = await insertDeployment(db, proj3.id, { createdAt: minutesAgo(10) });

    const result = await sweepOnStartup({
      db,
      redis,
      queue: { getJob: async (id) => (id === withJob.id ? { id } : undefined) },
      buildRoot: NO_ROOT,
    });
    expect(result.lost).toBe(1);
    expect(await load(lost.id)).toMatchObject({
      status: 'failed',
      error: 'El job se perdió antes de empezar',
    });
    expect((await load(recent.id)).status).toBe('queued');
    expect((await load(withJob.id)).status).toBe('queued');
  });

  it('borra los directorios temporales huérfanos de Launchpad y nada más', async () => {
    const root = await mkdtemp(join(tmpdir(), 'lp-sweep-root-'));
    try {
      await mkdir(join(root, 'lp-orphan-1', 'repo'), { recursive: true });
      await mkdir(join(root, 'otra-cosa'));
      const result = await sweepOnStartup({
        db,
        redis,
        queue: { getJob: async () => undefined },
        buildRoot: root,
      });
      expect(result.cleaned).toBe(1);
      expect(await readdir(root)).toEqual(['otra-cosa']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('si BUILD_ROOT aún no existe, no falla', async () => {
    const result = await sweepOnStartup({
      db,
      redis,
      queue: { getJob: async () => undefined },
      buildRoot: join(tmpdir(), 'lp-no-existe-nunca-xyz'),
    });
    expect(result.cleaned).toBe(0);
  });
});
