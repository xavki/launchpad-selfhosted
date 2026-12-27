import { tr } from '@launchpad/shared';
import type { ServerResponse } from 'node:http';
import { and, desc, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { alert, deployment, project } from '@launchpad/db';
import {
  appLogInterestKey,
  appLogStreamKey,
  APP_LOG_INTEREST_TTL_SECONDS,
  APP_LOG_TAIL_LINES,
  DISCORD_STATUS_KEY,
  metricsLastExitKey,
  metricsLatestKey,
  metricsSeriesKey,
  projectIdSchema,
  type AlertInfo,
  type AlertsStatus,
  type LastExit,
  type MetricSample,
  type MetricsResponse,
} from '@launchpad/shared';
import { closeWhenSessionEnds } from '../auth/session';
import { HttpError, parseOrThrow } from '../lib/errors';
import { requireAuth } from './auth';

// Monitorización (Fase 6). La API NUNCA habla con Docker: lee lo que el worker deja en Redis.
// - Métricas: última muestra, serie de 1 hora y última caída inesperada (con OOM).
// - Logs de la app en vivo por SSE: mientras el visor está abierto, la API renueva una clave de interés
//   en Redis; el worker sigue el log del contenedor solo mientras esa clave existe.
// - Alertas: historial, estado de Discord (si hay webhook, nunca la URL) y «Enviar prueba».

export interface MonitoringOptions {
  heartbeatMs?: number;
  maxConcurrent?: number;
}

export function writeEvent(raw: ServerResponse, event: string, data: string, id?: string): void {
  let out = id ? `id: ${id}\n` : '';
  out += `event: ${event}\n`;
  for (const line of data.split(/\r\n|\r|\n/)) out += `data: ${line}\n`;
  raw.write(`${out}\n`);
}

const alertsQuerySchema = z.strictObject({
  projectId: projectIdSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const monitoringRoutes: FastifyPluginAsync<MonitoringOptions> = async (app, opts) => {
  app.addHook('onRequest', requireAuth);
  const heartbeatMs = opts.heartbeatMs ?? 10_000;
  const maxConcurrent = opts.maxConcurrent ?? 20;

  // Conexión compartida para lecturas cortas (las de SSE usan la suya: XREAD BLOCK la ocupa).
  const redis = new Redis(app.env.REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 2000 });
  redis.on('error', () => {});
  const openStreams = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const close of openStreams) close();
  });
  app.addHook('onClose', async () => {
    redis.disconnect();
  });

  async function runningDeployment(projectId: string) {
    const [proj] = await app.db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.id, projectId));
    if (!proj)
      throw new HttpError(404, 'NOT_FOUND', tr('Proyecto no encontrado', 'Project not found'));
    const [dep] = await app.db
      .select({ id: deployment.id })
      .from(deployment)
      .where(and(eq(deployment.projectId, projectId), eq(deployment.status, 'running')));
    return dep ?? null;
  }

  app.get('/projects/:id/metrics', async (request) => {
    const id = parseOrThrow(projectIdSchema, (request.params as { id?: unknown }).id);
    const running = await runningDeployment(id);
    const [latestRaw, seriesRaw, lastExitRaw] = await Promise.all([
      redis.get(metricsLatestKey(id)),
      redis.lrange(metricsSeriesKey(id), 0, -1),
      redis.get(metricsLastExitKey(id)),
    ]);
    const latest = latestRaw ? (JSON.parse(latestRaw) as MetricSample) : null;
    const lastExit = lastExitRaw ? (JSON.parse(lastExitRaw) as LastExit) : null;
    const body: MetricsResponse = {
      running: running !== null,
      // Solo si la muestra es de la versión en marcha (tras un deploy, la anterior ya no vale).
      latest: running && latest?.deploymentId === running.id ? latest : null,
      lastExit: running && lastExit?.deploymentId === running.id ? lastExit : null,
      // La lista está de más reciente a más antigua: se da la vuelta para pintarla.
      series: seriesRaw.map((p) => JSON.parse(p) as MetricsResponse['series'][number]).reverse(),
    };
    return body;
  });

  // Logs de la app en vivo. Termina (evento `end`) si la versión deja de estar en marcha; EventSource
  // reconecta solo y entonces sigue a la versión nueva.
  app.get('/projects/:id/app-logs', async (request, reply) => {
    const id = parseOrThrow(projectIdSchema, (request.params as { id?: unknown }).id);
    const running = await runningDeployment(id);
    if (!running)
      throw new HttpError(
        409,
        'NOT_RUNNING',
        tr('El proyecto no está en marcha', 'The project is not running'),
      );
    if (openStreams.size >= maxConcurrent) {
      throw new HttpError(
        429,
        'TOO_MANY_STREAMS',
        tr('Demasiados visores de logs abiertos', 'Too many log viewers open'),
      );
    }
    const deploymentId = running.id;
    const interestKey = appLogInterestKey(deploymentId);
    const streamKey = appLogStreamKey(deploymentId);
    await redis.set(interestKey, '1', 'EX', APP_LOG_INTEREST_TTL_SECONDS);

    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const reader = new Redis(app.env.REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 2000 });
    reader.on('error', () => {});
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      reader.disconnect();
    };
    raw.on('close', close);
    closeWhenSessionEnds(request, raw, close, heartbeatMs);
    openStreams.add(close);

    try {
      writeEvent(raw, 'info', JSON.stringify({ deploymentId }));
      // Lo último que haya (hasta APP_LOG_TAIL_LINES) y, después, lo que vaya llegando.
      const recent = await reader.xrevrange(streamKey, '+', '-', 'COUNT', APP_LOG_TAIL_LINES);
      let cursor = '$';
      for (const [entryId, fields] of recent.reverse()) {
        cursor = entryId;
        writeEvent(raw, 'line', fields[1] ?? '', entryId);
      }
      let lastRefresh = Date.now();
      while (!closed) {
        const result = await reader.xread('BLOCK', heartbeatMs, 'STREAMS', streamKey, cursor);
        if (result) {
          for (const [entryId, fields] of result[0]![1]) {
            cursor = entryId;
            writeEvent(raw, 'line', fields[1] ?? '', entryId);
          }
        } else {
          raw.write(': ping\n\n');
        }
        if (Date.now() - lastRefresh >= heartbeatMs) {
          lastRefresh = Date.now();
          // Sigue mirando: se renueva el interés. Y si la versión ya no está en marcha, se termina.
          await redis.set(interestKey, '1', 'EX', APP_LOG_INTEREST_TTL_SECONDS);
          const current = await runningDeployment(id).catch(() => null);
          if (current?.id !== deploymentId) {
            writeEvent(raw, 'end', JSON.stringify({ reason: 'not-running' }));
            return reply;
          }
        }
      }
    } catch (error) {
      if (!closed)
        request.log.error(
          error,
          tr('error en el stream de logs de la app', 'error in the app log stream'),
        );
    } finally {
      openStreams.delete(close);
      close();
      raw.end();
    }
    return reply;
  });

  app.get('/alerts', async (request) => {
    const query = parseOrThrow(alertsQuerySchema, request.query);
    const rows = await app.db
      .select({
        id: alert.id,
        projectId: alert.projectId,
        projectName: project.name,
        kind: alert.kind,
        deploymentId: alert.deploymentId,
        message: alert.message,
        delivered: alert.delivered,
        createdAt: alert.createdAt,
      })
      .from(alert)
      .leftJoin(project, eq(project.id, alert.projectId))
      .where(query.projectId ? eq(alert.projectId, query.projectId) : undefined)
      .orderBy(desc(alert.createdAt))
      .limit(query.limit);
    return rows.map((row): AlertInfo => ({ ...row, createdAt: row.createdAt.toISOString() }));
  });

  app.get('/alerts/status', async () => {
    const body: AlertsStatus = { discordConfigured: (await redis.get(DISCORD_STATUS_KEY)) === '1' };
    return body;
  });

  app.post('/alerts/test', async (request, reply) => {
    try {
      await app.deployQueue.enqueueAlertTest();
    } catch (error) {
      request.log.error(
        error,
        tr('no se pudo encolar la alerta de prueba', 'could not enqueue the test alert'),
      );
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        tr(
          'La cola no está disponible. Reintenta en un momento.',
          'The queue is not available. Try again in a moment.',
        ),
      );
    }
    return reply.status(202).send({ status: 'queued' });
  });
};
