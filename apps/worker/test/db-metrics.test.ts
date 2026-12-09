import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dbMetricsLatestKey, dbMetricsSeriesKey, managedDbContainerName } from '@launchpad/shared';
import { MetricsSampler } from '../src/metrics';
import { createManagedDb } from '../src/managed-db';
import { insertManagedDb, TEST_KEYS } from './helpers';
import { createRuntimeContext } from './runtime-context';

// CPU/RAM de la BD gestionada (cierre de la Fase 7), con el mismo muestreador que las apps (Fase 6):
// `docker stats` del contenedor real de la BD.

const ctx = createRuntimeContext();

function deps() {
  return { db: ctx.db, docker: ctx.docker, keys: TEST_KEYS, dbConfig: ctx.deps().config.db };
}

beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());
beforeEach(async () => {
  await ctx.reset();
});

describe('CPU/RAM de la BD', () => {
  it('una BD lista deja una muestra real en Redis, con serie', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id);
    expect(await createManagedDb(deps(), proj.id)).toBe('ready');

    const sampler = new MetricsSampler({
      db: ctx.db,
      docker: ctx.docker,
      redis: ctx.redis,
      concurrency: 2,
    });
    expect(await sampler.sampleDbOnce()).toBe(1);

    const latestRaw = await ctx.redis.get(dbMetricsLatestKey(proj.id));
    expect(latestRaw).not.toBeNull();
    const latest = JSON.parse(latestRaw!);
    expect(latest.containerRunning).toBe(true);
    expect(latest.memoryBytes).toBeGreaterThan(0);
    expect(latest.memoryLimitBytes).toBeGreaterThan(0);

    const series = await ctx.redis.lrange(dbMetricsSeriesKey(proj.id), 0, -1);
    expect(series.length).toBe(1);
  });

  it('una BD sin contenedor (parada a mano) no cuenta y no lanza', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id);
    expect(await createManagedDb(deps(), proj.id)).toBe('ready');
    await ctx.docker.getContainer(managedDbContainerName(proj.id)).kill();

    const sampler = new MetricsSampler({
      db: ctx.db,
      docker: ctx.docker,
      redis: ctx.redis,
      concurrency: 2,
    });
    expect(await sampler.sampleDbOnce()).toBe(0);
    const latest = JSON.parse((await ctx.redis.get(dbMetricsLatestKey(proj.id)))!);
    expect(latest.containerRunning).toBe(false);
  });
});
