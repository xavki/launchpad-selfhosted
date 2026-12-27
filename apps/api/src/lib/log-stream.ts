import { tr } from '@launchpad/shared';
import type { ServerResponse } from 'node:http';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Redis } from 'ioredis';
import { z } from 'zod';
import { deployment } from '@launchpad/db';
import {
  deploymentLogStreamKey,
  isFinishedStatus,
  logEntryFromFields,
  type DeploymentStatus,
} from '@launchpad/shared';
import { closeWhenSessionEnds } from '../auth/session';
import { HttpError, parseOrThrow } from './errors';

// Logs de un deploy por Server-Sent Events.
//
// El worker escribe cada línea en un Redis Stream (XADD). Aquí se lee con XREAD BLOCK desde el id
// que pida el cliente, así que un único mecanismo sirve para "lo que ya pasó" y para "lo que llega".
// Cada evento lleva el id de su entrada en el stream: si la conexión se corta, EventSource reconecta
// solo enviando Last-Event-ID y se retoma justo donde iba.
//
// Si el stream ya no existe (caduca una hora después del build), el log se sirve desde Postgres.
// El worker guarda el log en Postgres ANTES de escribir la marca final en el stream, así que cuando el
// stream ha desaparecido y el deploy está terminado, el log de la BD está completo.

export interface LogStreamOptions {
  // Cada cuánto se envía un comentario de keep-alive si no hay líneas nuevas. Evita que proxies
  // (Caddy, Vite) o el navegador den la conexión por muerta durante pasos largos del build.
  heartbeatMs: number;
  // Tope de visores simultáneos: cada uno ocupa una conexión a Redis.
  maxConcurrent: number;
}

const DEFAULTS: LogStreamOptions = { heartbeatMs: 15_000, maxConcurrent: 20 };

// Last-Event-ID: un id de Redis Stream ("1700000000000-0") o una línea del log guardado ("db-42").
const lastEventIdSchema = z
  .string()
  .regex(/^(\d{1,20}-\d{1,20}|db-\d{1,9})$/, {
    error: () => tr('Last-Event-ID inválido', 'Invalid Last-Event-ID'),
  })
  .optional();

const READ_BATCH = 500;

function writeEvent(raw: ServerResponse, event: string, data: string, id?: string): void {
  let out = id ? `id: ${id}\n` : '';
  out += `event: ${event}\n`;
  // En SSE un salto de línea dentro de `data` terminaría el campo: cada línea va en su propio `data:`.
  for (const line of data.split(/\r\n|\r|\n/)) out += `data: ${line}\n`;
  raw.write(`${out}\n`);
}

function writeEnd(raw: ServerResponse, status: DeploymentStatus): void {
  writeEvent(raw, 'end', JSON.stringify({ status }));
}

async function loadDeployment(app: FastifyInstance, id: string) {
  const [row] = await app.db
    .select({ status: deployment.status })
    .from(deployment)
    .where(eq(deployment.id, id));
  return row ?? null;
}

// Sirve el log guardado en Postgres. Sus líneas llevan ids "db-N" para que una reconexión no repita
// lo ya recibido. Si el cliente venía siguiendo el stream de Redis (que ya caducó), primero se le
// envía `reset` para que vacíe lo que tenía y no duplique líneas.
async function sendStoredLog(
  app: FastifyInstance,
  raw: ServerResponse,
  id: string,
  lastEventId: string | undefined,
): Promise<void> {
  const [row] = await app.db
    .select({ status: deployment.status, log: deployment.log })
    .from(deployment)
    .where(eq(deployment.id, id));
  if (!row) return;
  const lines = row.log ? row.log.split('\n') : [];
  let from = 0;
  if (lastEventId?.startsWith('db-')) from = Number(lastEventId.slice(3));
  else if (lastEventId) writeEvent(raw, 'reset', '');
  for (let i = from; i < lines.length; i++) writeEvent(raw, 'line', lines[i]!, `db-${i + 1}`);
  writeEnd(raw, row.status);
}

export function createLogStreamer(app: FastifyInstance, overrides: Partial<LogStreamOptions> = {}) {
  const options = { ...DEFAULTS, ...overrides };
  // Funciones de cierre de los streams abiertos (su tamaño es el número de visores activos).
  const openStreams = new Set<() => void>();

  // Al apagar la API se cortan los streams abiertos; si no, app.close() esperaría a que terminen.
  app.addHook('preClose', async () => {
    for (const close of openStreams) close();
  });

  return async function streamDeploymentLogs(
    request: FastifyRequest,
    reply: FastifyReply,
    id: string,
  ): Promise<FastifyReply> {
    // Todo lo que puede fallar con un error HTTP normal se comprueba ANTES de tomar el control de la
    // respuesta: después ya no se puede responder con un 4xx.
    const lastEventId = parseOrThrow(lastEventIdSchema, request.headers['last-event-id']);
    const initial = await loadDeployment(app, id);
    if (!initial)
      throw new HttpError(404, 'NOT_FOUND', tr('Deploy no encontrado', 'Deploy not found'));
    if (openStreams.size >= options.maxConcurrent) {
      throw new HttpError(
        429,
        'TOO_MANY_STREAMS',
        tr('Demasiados visores de logs abiertos', 'Too many log viewers open'),
      );
    }

    // A partir de aquí escribimos directamente en la respuesta HTTP de Node.
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no', // que ningún proxy acumule los eventos
    });

    // Cada visor usa su propia conexión: XREAD BLOCK la deja ocupada mientras espera.
    const redis = new Redis(app.env.REDIS_URL, { maxRetriesPerRequest: 1, connectTimeout: 2000 });
    redis.on('error', () => {});

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      // Desconectar rechaza el XREAD pendiente, y el bucle de abajo termina.
      redis.disconnect();
    };
    // El cliente se ha ido. Se escucha en la respuesta, no en la petición: el `close` de la petición
    // puede dispararse en cuanto se ha leído su cuerpo (vacío en un GET), no cuando cae la conexión.
    raw.on('close', close);
    closeWhenSessionEnds(request, raw, close, options.heartbeatMs);
    openStreams.add(close);

    try {
      const key = deploymentLogStreamKey(id);
      let cursor = lastEventId && !lastEventId.startsWith('db-') ? lastEventId : '0';

      // Deploy terminado y stream caducado (o reconexión sobre el log guardado): se sirve la BD.
      if (
        lastEventId?.startsWith('db-') ||
        (isFinishedStatus(initial.status) && !(await redis.exists(key)))
      ) {
        await sendStoredLog(app, raw, id, lastEventId);
        return reply;
      }

      while (!closed) {
        const result = await redis.xread(
          'COUNT',
          READ_BATCH,
          'BLOCK',
          options.heartbeatMs,
          'STREAMS',
          key,
          cursor,
        );
        if (result) {
          for (const [entryId, fields] of result[0]![1]) {
            cursor = entryId;
            const entry = logEntryFromFields(fields);
            if (!entry) continue;
            if (entry.type === 'end') {
              writeEnd(raw, entry.status);
              return reply;
            }
            writeEvent(raw, 'line', entry.line, entryId);
          }
          continue;
        }

        // Sin novedades durante heartbeatMs: keep-alive (un comentario SSE, el navegador lo ignora).
        raw.write(': ping\n\n');

        // ¿Terminó el deploy sin marca final en el stream? Pasa si el worker murió y el barrido de
        // arranque lo marcó como fallido. Se leen las últimas líneas que pudieran quedar y se cierra.
        const current = await loadDeployment(app, id);
        if (!current) return reply;
        if (isFinishedStatus(current.status)) {
          const rest = await redis.xread('COUNT', READ_BATCH, 'STREAMS', key, cursor);
          for (const [entryId, fields] of rest?.[0]?.[1] ?? []) {
            const entry = logEntryFromFields(fields);
            if (entry?.type === 'line') writeEvent(raw, 'line', entry.line, entryId);
          }
          writeEnd(raw, current.status);
          return reply;
        }
      }
    } catch (error) {
      // Al desconectarse el cliente, el XREAD pendiente se rechaza: es el final normal, no un error.
      if (!closed)
        request.log.error(error, tr('error en el stream de logs', 'error in the log stream'));
    } finally {
      openStreams.delete(close);
      close();
      raw.end();
    }
    return reply;
  };
}
