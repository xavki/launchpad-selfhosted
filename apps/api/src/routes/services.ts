import { tr } from '@launchpad/shared';
import type { ServerResponse } from 'node:http';
import { desc, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { Redis } from 'ioredis';
import { serviceLogAudit, serviceLogOptIn } from '@launchpad/db';
import {
  containerNameSchema,
  HOST_INFO_KEY,
  logOptInSchema,
  logsRequireOptIn,
  SERVICE_LOG_TAIL_LINES,
  SERVICE_LOG_TTL_SECONDS,
  serviceLogInterestKey,
  serviceLogStreamKey,
  SERVICES_DISK_KEY,
  SERVICES_SNAPSHOT_KEY,
  type DockerDiskUsage,
  type HostInfo,
  type ServiceInfo,
  type ServiceLogAuditEntry,
  type ServicesResponse,
} from '@launchpad/shared';
import { closeWhenSessionEnds } from '../auth/session';
import { HttpError, parseOrThrow } from '../lib/errors';
import { requireAuth } from './auth';

// «Servicios del servidor» (Fase 6b), SOLO LECTURA. No hay ningún endpoint para arrancar, parar ni borrar
// contenedores (eso será la Fase 6c, con confirmación). Lo único que se escribe es la activación de logs.
//
// La API no toca Docker: lee la instantánea que el worker deja en Redis (ya filtrada por su lista blanca).
// Logs de un contenedor ajeno o de la plataforma: solo si están activados (con el aviso aceptado). Cada
// activación y desactivación queda registrada.

export interface ServicesOptions {
  heartbeatMs?: number;
  maxConcurrent?: number;
}

function writeEvent(raw: ServerResponse, event: string, data: string, id?: string): void {
  let out = id ? `id: ${id}\n` : '';
  out += `event: ${event}\n`;
  for (const line of data.split(/\r\n|\r|\n/)) out += `data: ${line}\n`;
  raw.write(`${out}\n`);
}

export const servicesRoutes: FastifyPluginAsync<ServicesOptions> = async (app, opts) => {
  app.addHook('onRequest', requireAuth);
  const heartbeatMs = opts.heartbeatMs ?? 10_000;
  const maxConcurrent = opts.maxConcurrent ?? 10;
  const redis = new Redis(app.env.REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 2000 });
  redis.on('error', () => {});
  const openStreams = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const close of openStreams) close();
  });
  app.addHook('onClose', async () => {
    redis.disconnect();
  });

  async function snapshot(): Promise<{ ts: number | null; services: ServiceInfo[] }> {
    const raw = await redis.get(SERVICES_SNAPSHOT_KEY);
    return raw
      ? (JSON.parse(raw) as { ts: number; services: ServiceInfo[] })
      : { ts: null, services: [] };
  }

  async function optedIn(name: string): Promise<boolean> {
    const [row] = await app.db
      .select({ name: serviceLogOptIn.containerName })
      .from(serviceLogOptIn)
      .where(eq(serviceLogOptIn.containerName, name));
    return row !== undefined;
  }

  // El contenedor tiene que existir en la última instantánea y no ser una app de Launchpad (esas tienen sus
  // logs, ocultados, en la página del proyecto). El grupo lo calculó el worker con etiquetas + nombre.
  async function findService(name: string): Promise<ServiceInfo> {
    const service = (await snapshot()).services.find((s) => s.name === name);
    if (!service)
      throw new HttpError(404, 'NOT_FOUND', tr('Contenedor no encontrado', 'Container not found'));
    if (!logsRequireOptIn(service.group)) {
      throw new HttpError(
        409,
        'LAUNCHPAD_APP',
        tr(
          'Es una app de Launchpad: sus logs están en la página del proyecto',
          'This is a Launchpad app: its logs are on the project page',
        ),
      );
    }
    return service;
  }

  function nameParam(params: unknown): string {
    return parseOrThrow(containerNameSchema, (params as { name?: unknown }).name);
  }

  app.get('/services', async () => {
    const [snap, hostRaw, diskRaw, optins] = await Promise.all([
      snapshot(),
      redis.get(HOST_INFO_KEY),
      redis.get(SERVICES_DISK_KEY),
      app.db.select({ name: serviceLogOptIn.containerName }).from(serviceLogOptIn),
    ]);
    const disk = diskRaw ? (JSON.parse(diskRaw) as DockerDiskUsage) : null;
    const enabled = new Set(optins.map((o) => o.name));
    const body: ServicesResponse = {
      ts: snap.ts,
      host: hostRaw ? (JSON.parse(hostRaw) as HostInfo) : null,
      disk,
      services: snap.services.map((s) => ({
        ...s,
        sizeRwBytes: disk?.byContainer[s.name]?.sizeRwBytes ?? null,
        sizeRootFsBytes: disk?.byContainer[s.name]?.sizeRootFsBytes ?? null,
        logsEnabled: logsRequireOptIn(s.group) && enabled.has(s.name),
      })),
    };
    return body;
  });

  app.get('/services/log-audit', async () => {
    const rows = await app.db
      .select()
      .from(serviceLogAudit)
      .orderBy(desc(serviceLogAudit.createdAt))
      .limit(100);
    return rows.map((r): ServiceLogAuditEntry => ({ ...r, createdAt: r.createdAt.toISOString() }));
  });

  // Activar los logs de un contenedor ajeno o de la plataforma: exige aceptar el aviso.
  app.put('/services/:name/log-optin', async (request) => {
    const name = nameParam(request.params);
    parseOrThrow(logOptInSchema, request.body);
    await findService(name);
    await app.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(serviceLogOptIn)
        .values({ containerName: name })
        .onConflictDoNothing()
        .returning({ name: serviceLogOptIn.containerName });
      if (inserted.length > 0)
        await tx.insert(serviceLogAudit).values({ containerName: name, action: 'enabled' });
    });
    return { containerName: name, logsEnabled: true };
  });

  app.delete('/services/:name/log-optin', async (request, reply) => {
    const name = nameParam(request.params);
    await app.db.transaction(async (tx) => {
      const deleted = await tx
        .delete(serviceLogOptIn)
        .where(eq(serviceLogOptIn.containerName, name))
        .returning({ name: serviceLogOptIn.containerName });
      if (deleted.length > 0)
        await tx.insert(serviceLogAudit).values({ containerName: name, action: 'disabled' });
    });
    // Lo ya recogido se borra también.
    await redis.del(serviceLogStreamKey(name), serviceLogInterestKey(name));
    return reply.status(204).send();
  });

  app.get('/services/:name/logs', async (request, reply) => {
    const name = nameParam(request.params);
    await findService(name);
    if (!(await optedIn(name))) {
      throw new HttpError(
        403,
        'LOGS_DISABLED',
        tr(
          'Los logs de este contenedor están desactivados',
          'Logs for this container are disabled',
        ),
      );
    }
    if (openStreams.size >= maxConcurrent) {
      throw new HttpError(
        429,
        'TOO_MANY_STREAMS',
        tr('Demasiados visores de logs abiertos', 'Too many log viewers open'),
      );
    }
    const interestKey = serviceLogInterestKey(name);
    const streamKey = serviceLogStreamKey(name);
    await redis.set(interestKey, '1', 'EX', 30);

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
      const recent = await reader.xrevrange(streamKey, '+', '-', 'COUNT', SERVICE_LOG_TAIL_LINES);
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
          // Si se desactivaron mientras se miraban, se corta.
          if (!(await optedIn(name).catch(() => false))) {
            writeEvent(raw, 'end', JSON.stringify({ reason: 'disabled' }));
            return reply;
          }
          await redis.set(interestKey, '1', 'EX', 30);
          await redis.expire(streamKey, SERVICE_LOG_TTL_SECONDS).catch(() => 0);
        }
      }
    } catch (error) {
      if (!closed)
        request.log.error(
          error,
          tr('error en el stream de logs del servicio', 'error in the service log stream'),
        );
    } finally {
      openStreams.delete(close);
      close();
      raw.end();
    }
    return reply;
  });
};
