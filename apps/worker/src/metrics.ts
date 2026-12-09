import type Docker from 'dockerode';
import { and, eq, isNotNull } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { deployment, managedDatabase, type Db } from '@launchpad/db';
import {
  cpuPercent,
  dbMetricsLatestKey,
  dbMetricsSeriesKey,
  DB_METRICS_SERIES_POINTS,
  managedDbContainerName,
  memoryUsage,
  metricsLatestKey,
  metricsSeriesKey,
  METRICS_SERIES_POINTS,
  METRICS_TTL_SECONDS,
  networkTotals,
  type ContainerHealth,
  type DbMetricSample,
  type DockerStatsLike,
  type MetricSample,
} from '@launchpad/shared';
import { appContainerName, assertOwned } from './docker-resources';

// Métricas de los contenedores en marcha (Fase 6). Cada METRICS_INTERVAL_SECONDS:
//   - lee `docker stats` (una sola muestra) e `inspect` de cada app en marcha;
//   - guarda la última muestra y una serie de 1 hora por proyecto en Redis (caducan solas).
//
// Con muchas apps, leerlas una tras otra podría pasarse del intervalo (`stats` sin stream tarda ~1-2 s
// por contenedor: espera a tener dos lecturas de CPU). Por eso se leen EN PARALELO con un límite de
// concurrencia, y una vuelta nunca se solapa con la anterior: si sigue en curso, la nueva se salta.
// Son solo lecturas: no van por la cola del worker (un build largo no congela las métricas).

export interface SamplerDeps {
  db: Db;
  docker: Docker;
  redis: Redis;
  concurrency: number;
  // Recibe el número de reinicios de cada contenedor (respaldo de la detección de bucles por eventos).
  onRestartCount?: (target: Target, restartCount: number, ts: number) => void;
}

export interface Target {
  projectId: string;
  deploymentId: string;
}

// Ejecuta `fn` sobre todos los elementos con como mucho `limit` a la vez.
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export class MetricsSampler {
  private running = false;
  private runningDb = false;

  constructor(private readonly deps: SamplerDeps) {}

  // 'skipped' si la vuelta anterior sigue en curso; si no, cuántos contenedores se midieron.
  async sampleOnce(): Promise<'skipped' | number> {
    if (this.running) return 'skipped';
    this.running = true;
    try {
      const targets = await this.deps.db
        .select({ projectId: deployment.projectId, deploymentId: deployment.id })
        .from(deployment)
        .where(and(eq(deployment.status, 'running'), isNotNull(deployment.containerName)));
      const results = await mapLimit(targets, this.deps.concurrency, (target) =>
        this.sample(target).catch(() => false),
      );
      return results.filter(Boolean).length;
    } finally {
      this.running = false;
    }
  }

  private async sample(target: Target): Promise<boolean> {
    const name = appContainerName(target.deploymentId);
    const container = this.deps.docker.getContainer(name);
    const info = await container.inspect();
    // Solo contenedores de Launchpad de ESTE proyecto y deploy (la BD podría estar manipulada).
    assertOwned(
      { name: info.Name, labels: info.Config.Labels },
      { name, role: 'app', projectId: target.projectId, deploymentId: target.deploymentId },
    );
    const running = info.State.Running === true;
    // Parado (caído o reiniciándose): no hay stats, pero se guarda una muestra que lo diga, para que el
    // panel no siga mostrando la salud de antes. La serie de CPU/RAM no se toca.
    const stats: DockerStatsLike = running
      ? ((await container.stats({ stream: false })) as DockerStatsLike)
      : {};
    const net = networkTotals(stats);
    const ts = Date.now();
    const sample: MetricSample = {
      ts,
      deploymentId: target.deploymentId,
      cpuPercent: cpuPercent(stats),
      memoryBytes: memoryUsage(stats),
      memoryLimitBytes: stats.memory_stats?.limit ?? info.HostConfig.Memory ?? 0,
      networkRxBytes: net.rx,
      networkTxBytes: net.tx,
      restartCount: info.RestartCount ?? 0,
      health: running
        ? ((info.State.Health?.Status as ContainerHealth | undefined) ?? 'none')
        : 'none',
      containerRunning: running,
    };
    if (!running) {
      await this.deps.redis.set(
        metricsLatestKey(target.projectId),
        JSON.stringify(sample),
        'EX',
        METRICS_TTL_SECONDS,
      );
      return false;
    }
    const point = JSON.stringify({
      ts,
      cpuPercent: sample.cpuPercent,
      memoryBytes: sample.memoryBytes,
    });
    await this.deps.redis
      .multi()
      .set(metricsLatestKey(target.projectId), JSON.stringify(sample), 'EX', METRICS_TTL_SECONDS)
      .lpush(metricsSeriesKey(target.projectId), point)
      .ltrim(metricsSeriesKey(target.projectId), 0, METRICS_SERIES_POINTS - 1)
      .expire(metricsSeriesKey(target.projectId), METRICS_TTL_SECONDS)
      .exec();
    this.deps.onRestartCount?.(target, sample.restartCount, ts);
    return true;
  }

  // CPU/RAM de las BD gestionadas (cierre de la Fase 7), con el mismo muestreador que las apps: lee
  // `docker stats` del contenedor de la BD y guarda la última muestra y una serie de 1 hora.
  async sampleDbOnce(): Promise<'skipped' | number> {
    if (this.runningDb) return 'skipped';
    this.runningDb = true;
    try {
      const rows = await this.deps.db
        .select({ projectId: managedDatabase.projectId })
        .from(managedDatabase)
        .where(eq(managedDatabase.status, 'ready'));
      const results = await mapLimit(rows, this.deps.concurrency, (row) =>
        this.sampleDb(row.projectId).catch(() => false),
      );
      return results.filter(Boolean).length;
    } finally {
      this.runningDb = false;
    }
  }

  private async sampleDb(projectId: string): Promise<boolean> {
    const name = managedDbContainerName(projectId);
    const container = this.deps.docker.getContainer(name);
    const info = await container.inspect();
    assertOwned({ name: info.Name, labels: info.Config.Labels }, { name, role: 'db', projectId });
    const running = info.State.Running === true;
    const stats: DockerStatsLike = running
      ? ((await container.stats({ stream: false })) as DockerStatsLike)
      : {};
    const ts = Date.now();
    const sample: DbMetricSample = {
      ts,
      cpuPercent: cpuPercent(stats),
      memoryBytes: memoryUsage(stats),
      memoryLimitBytes: stats.memory_stats?.limit ?? info.HostConfig.Memory ?? 0,
      containerRunning: running,
    };
    if (!running) {
      await this.deps.redis.set(
        dbMetricsLatestKey(projectId),
        JSON.stringify(sample),
        'EX',
        METRICS_TTL_SECONDS,
      );
      return false;
    }
    const point = JSON.stringify({
      ts,
      cpuPercent: sample.cpuPercent,
      memoryBytes: sample.memoryBytes,
    });
    await this.deps.redis
      .multi()
      .set(dbMetricsLatestKey(projectId), JSON.stringify(sample), 'EX', METRICS_TTL_SECONDS)
      .lpush(dbMetricsSeriesKey(projectId), point)
      .ltrim(dbMetricsSeriesKey(projectId), 0, DB_METRICS_SERIES_POINTS - 1)
      .expire(dbMetricsSeriesKey(projectId), METRICS_TTL_SECONDS)
      .exec();
    return true;
  }
}
