import { tr } from '@launchpad/shared';
import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { Redis } from 'ioredis';
import {
  databaseEvent,
  deployment,
  managedDatabase,
  project,
  projectEnvVar,
  type Db,
  type ManagedDatabaseRow,
} from '@launchpad/db';
import {
  APP_LOG_INTEREST_TTL_SECONDS,
  APP_LOG_TAIL_LINES,
  confirmDeleteSchema,
  createDatabaseSchema,
  dbLogInterestKey,
  dbLogStreamKey,
  dbMetricsLatestKey,
  dbMetricsSeriesKey,
  dbStatusKey,
  MANAGED_DB_FLAVORS,
  maskedDatabaseUrl,
  projectIdSchema,
  updateDatabaseSchema,
  type DatabaseEventInfo,
  type DatabaseStatusSample,
  type DbJobData,
  type DbMetricSample,
  type DbMetricsResponse,
  type ManagedDatabaseInfo,
} from '@launchpad/shared';
import { encrypt, managedDbPasswordAad } from '@launchpad/shared/crypto';
import { closeWhenSessionEnds } from '../auth/session';
import { keyringFromEnv } from '../env';
import { createApplyDeployment } from '../lib/apply-deployment';
import { databaseBusy } from '../lib/database-busy';
import { HttpError, parseOrThrow } from '../lib/errors';
import { requireAuth } from './auth';
import { writeEvent } from './monitoring';

// PostgreSQL gestionado por proyecto (Fase 7). La API guarda la intención (fila en managed_database) y
// encola el trabajo; el worker crea, borra y opera la BD. La API nunca toca Docker.
//
// - La contraseña del rol de la app se genera aquí (32 bytes aleatorios) y se guarda cifrada. Nunca sale
//   de la API: el panel solo ve la URL enmascarada (decisión D5).
// - Inyección de la URL: un interruptor y un nombre (por defecto DATABASE_URL). Si ya hay una variable del
//   proyecto con ese nombre, 409: nunca hay una prioridad silenciosa entre las dos (decisión D2).

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export interface DatabaseOptions {
  redis?: Redis;
  heartbeatMs?: number;
  maxConcurrentLogs?: number;
}

function idParam(params: unknown): string {
  return parseOrThrow(projectIdSchema, (params as { id?: unknown }).id);
}

export function envConflictError(name: string): HttpError {
  return new HttpError(
    409,
    'ENV_CONFLICT',
    tr(
      `Ya existe una variable ${name} en el proyecto. Bórrala o elige otro nombre para la URL de la BD gestionada: nunca se pisan en silencio.`,
      `The project already has a variable named ${name}. Delete it or choose another name for the managed database URL: they are never silently overwritten.`,
    ),
  );
}

// ¿La BD gestionada inyecta su URL con este nombre? (Para impedir crear una variable que choque.)
export async function managedDbEnvName(db: Db | Tx, projectId: string): Promise<string | null> {
  const [row] = await db
    .select({ inject: managedDatabase.inject, envName: managedDatabase.envName })
    .from(managedDatabase)
    .where(eq(managedDatabase.projectId, projectId));
  return row?.inject ? row.envName : null;
}

function noDatabase(): HttpError {
  return new HttpError(
    404,
    'NO_DATABASE',
    tr('Este proyecto no tiene base de datos gestionada', 'This project has no managed database'),
  );
}

async function bumpRuntime(tx: Tx, projectId: string) {
  await tx
    .update(project)
    .set({ envRuntimeVersion: sql`${project.envRuntimeVersion} + 1` })
    .where(eq(project.id, projectId));
}

export const databaseRoutes: FastifyPluginAsync<DatabaseOptions> = async (app, options) => {
  app.addHook('onRequest', requireAuth);
  const redis =
    options.redis ?? new Redis(app.env.REDIS_URL, { maxRetriesPerRequest: 1, lazyConnect: true });
  redis.on('error', () => {});
  if (!options.redis) app.addHook('onClose', async () => redis.disconnect());
  const heartbeatMs = options.heartbeatMs ?? 10_000;
  const maxConcurrentLogs = options.maxConcurrentLogs ?? 20;
  const openLogStreams = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const close of openLogStreams) close();
  });

  function requireKeys() {
    const keys = keyringFromEnv(app.env);
    if (!keys) {
      throw new HttpError(
        503,
        'MASTER_KEY_MISSING',
        tr(
          'Falta MASTER_KEY en el entorno de la API',
          'MASTER_KEY is missing from the API environment',
        ),
      );
    }
    return keys;
  }

  async function loadProject(id: string) {
    const [proj] = await app.db.select().from(project).where(eq(project.id, id));
    if (!proj)
      throw new HttpError(404, 'NOT_FOUND', tr('Proyecto no encontrado', 'Project not found'));
    return proj;
  }

  async function loadDb(id: string): Promise<ManagedDatabaseRow> {
    const [row] = await app.db
      .select()
      .from(managedDatabase)
      .where(eq(managedDatabase.projectId, id));
    if (!row) throw noDatabase();
    return row;
  }

  function assertIdle(row: ManagedDatabaseRow) {
    if (row.status !== 'ready' || row.operation !== null) throw databaseBusy(row);
  }

  async function enqueue(request: FastifyRequest, data: DbJobData) {
    try {
      await app.deployQueue.enqueueDb(data);
    } catch (error) {
      request.log.error(
        error,
        tr('no se pudo encolar la operación de la BD', 'could not enqueue the database operation'),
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
  }

  async function toInfo(row: ManagedDatabaseRow): Promise<ManagedDatabaseInfo> {
    const raw = await redis.get(dbStatusKey(row.projectId)).catch(() => null);
    return {
      status: row.status,
      operation: row.operation,
      error: row.error,
      flavor: row.flavor,
      image: row.image,
      pgVersion: row.pgVersion,
      // Fase 9d: la imagen más nueva de SU tipo (una BD pgvector nunca «se actualiza» a la otra).
      upgradeAvailable:
        row.status === 'ready' && row.image !== MANAGED_DB_FLAVORS[row.flavor].image,
      inject: row.inject,
      envName: row.envName,
      maskedUrl: maskedDatabaseUrl(row.projectId),
      cpus: row.cpus,
      memoryMb: row.memoryMb,
      createdAt: row.createdAt.toISOString(),
      dataLostAt: row.dataLostAt?.toISOString() ?? null,
      sample: raw ? (JSON.parse(raw) as DatabaseStatusSample) : null,
    };
  }

  app.get('/:id/database', async (request) => {
    const id = idParam(request.params);
    await loadProject(id);
    const [row] = await app.db
      .select()
      .from(managedDatabase)
      .where(eq(managedDatabase.projectId, id));
    return { database: row ? await toInfo(row) : null };
  });

  app.get('/:id/database/events', async (request) => {
    const id = idParam(request.params);
    await loadProject(id);
    const rows = await app.db
      .select()
      .from(databaseEvent)
      .where(eq(databaseEvent.projectId, id))
      .orderBy(desc(databaseEvent.createdAt))
      .limit(50);
    return rows.map((r): DatabaseEventInfo => ({
      id: r.id,
      kind: r.kind,
      detail: r.detail,
      createdAt: r.createdAt.toISOString(),
    }));
  });

  // CPU/RAM de la BD (cierre de la Fase 7), con el mismo muestreador que las apps (Fase 6).
  app.get('/:id/database/metrics', async (request) => {
    const id = idParam(request.params);
    await loadProject(id);
    const [latestRaw, seriesRaw] = await Promise.all([
      redis.get(dbMetricsLatestKey(id)),
      redis.lrange(dbMetricsSeriesKey(id), 0, -1),
    ]);
    const body: DbMetricsResponse = {
      latest: latestRaw ? (JSON.parse(latestRaw) as DbMetricSample) : null,
      series: seriesRaw.map((p) => JSON.parse(p) as DbMetricsResponse['series'][number]).reverse(),
    };
    return body;
  });

  // Logs de la BD en vivo (cierre de la Fase 7), con el mismo mecanismo de interés/SSE que los logs de la
  // app (Fase 6, ver monitoring.ts): mientras el visor está abierto, la API renueva la clave de interés y
  // el worker sigue el contenedor y oculta la contraseña del rol de la app.
  app.get('/:id/database-logs', async (request, reply) => {
    const id = idParam(request.params);
    await loadProject(id);
    const row = await loadDb(id);
    if (row.status !== 'ready') {
      throw new HttpError(
        409,
        'NOT_READY',
        tr('La base de datos no está lista', 'The database is not ready'),
      );
    }
    if (openLogStreams.size >= maxConcurrentLogs) {
      throw new HttpError(
        429,
        'TOO_MANY_STREAMS',
        tr('Demasiados visores de logs abiertos', 'Too many log viewers open'),
      );
    }
    const interestKey = dbLogInterestKey(id);
    const streamKey = dbLogStreamKey(id);
    await redis.set(interestKey, '1', 'EX', APP_LOG_INTEREST_TTL_SECONDS);

    reply.hijack();
    const raw: ServerResponse = reply.raw;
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
    openLogStreams.add(close);

    try {
      writeEvent(raw, 'info', JSON.stringify({ projectId: id }));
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
          await redis.set(interestKey, '1', 'EX', APP_LOG_INTEREST_TTL_SECONDS);
          const current = await loadDb(id).catch(() => null);
          if (!current || current.status !== 'ready') {
            writeEvent(raw, 'end', JSON.stringify({ reason: 'not-ready' }));
            return reply;
          }
        }
      }
    } catch (error) {
      if (!closed)
        request.log.error(
          error,
          tr('error en el stream de logs de la BD', 'error in the database log stream'),
        );
    } finally {
      openLogStreams.delete(close);
      close();
      raw.end();
    }
    return reply;
  });

  // Crear la BD. La URL se inyecta cuando esté LISTA (el worker sube entonces el contador de cambios).
  app.post('/:id/database', async (request, reply) => {
    const id = idParam(request.params);
    const input = parseOrThrow(createDatabaseSchema, request.body ?? {});
    const keys = requireKeys();
    const password = randomBytes(32).toString('base64url');
    await app.db.transaction(async (tx) => {
      const [proj] = await tx
        .select({ id: project.id })
        .from(project)
        .where(eq(project.id, id))
        .for('update');
      if (!proj)
        throw new HttpError(404, 'NOT_FOUND', tr('Proyecto no encontrado', 'Project not found'));
      const [existing] = await tx
        .select({ id: managedDatabase.projectId })
        .from(managedDatabase)
        .where(eq(managedDatabase.projectId, id));
      if (existing) {
        throw new HttpError(
          409,
          'DATABASE_EXISTS',
          tr(
            'Este proyecto ya tiene base de datos gestionada',
            'This project already has a managed database',
          ),
        );
      }
      if (input.inject) await assertNoEnvVar(tx, id, input.envName);
      await tx.insert(managedDatabase).values({
        projectId: id,
        status: 'creating',
        flavor: input.flavor,
        image: MANAGED_DB_FLAVORS[input.flavor].image,
        appPasswordEnc: encrypt(keys.current, password, managedDbPasswordAad(id)),
        inject: input.inject,
        envName: input.envName,
        // Los que aplica el worker al crearla (DB_CPUS, DB_MEMORY_MB) sustituyen a estos.
        cpus: 0.5,
        memoryMb: 512,
      });
    });
    try {
      await app.deployQueue.enqueueDb({ kind: 'db-create', projectId: id });
    } catch (error) {
      request.log.error(
        error,
        tr('no se pudo encolar la creación de la BD', 'could not enqueue the database creation'),
      );
      await app.db.delete(managedDatabase).where(eq(managedDatabase.projectId, id));
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        tr(
          'La cola no está disponible. Reintenta en un momento.',
          'The queue is not available. Try again in a moment.',
        ),
      );
    }
    return reply.status(202).send({ database: await toInfo(await loadDb(id)) });
  });

  // Reintentar la creación de una BD que falló.
  app.post('/:id/database/retry', async (request, reply) => {
    const id = idParam(request.params);
    const row = await loadDb(id);
    // Condicional en SQL: dos reintentos a la vez no encolan dos creaciones.
    const [claimed] = await app.db
      .update(managedDatabase)
      .set({ status: 'creating', error: null })
      .where(and(eq(managedDatabase.projectId, id), eq(managedDatabase.status, 'failed')))
      .returning({ id: managedDatabase.projectId });
    if (!claimed)
      throw new HttpError(
        409,
        'NOT_FAILED',
        tr('La base de datos no ha fallado', 'The database has not failed'),
      );
    try {
      await enqueue(request, { kind: 'db-create', projectId: id });
    } catch (error) {
      // Sin trabajo en la cola, `creating` no avanzaría: vuelve a `failed`, que se puede reintentar.
      await app.db
        .update(managedDatabase)
        .set({ status: 'failed', error: row.error })
        .where(and(eq(managedDatabase.projectId, id), eq(managedDatabase.status, 'creating')));
      throw error;
    }
    return reply.status(202).send({ database: await toInfo(await loadDb(id)) });
  });

  // Activar/desactivar la inyección o cambiar su nombre. Cambia el entorno de la app: «cambios sin aplicar».
  app.patch('/:id/database', async (request) => {
    const id = idParam(request.params);
    const input = parseOrThrow(updateDatabaseSchema, request.body);
    await loadProject(id);
    const row = await loadDb(id);
    const inject = input.inject ?? row.inject;
    const envName = input.envName ?? row.envName;
    if (inject === row.inject && envName === row.envName) return { database: await toInfo(row) };
    await app.db.transaction(async (tx) => {
      await tx.select({ id: project.id }).from(project).where(eq(project.id, id)).for('update');
      if (inject) await assertNoEnvVar(tx, id, envName);
      await tx
        .update(managedDatabase)
        .set({ inject, envName })
        .where(eq(managedDatabase.projectId, id));
      if (row.status === 'ready') await bumpRuntime(tx, id);
    });
    const proj = await loadProject(id);
    await app.db.insert(databaseEvent).values({
      projectId: id,
      projectName: proj.name,
      kind: 'injection_changed',
      detail: inject
        ? tr(`Inyectada como ${envName}`, `Injected as ${envName}`)
        : tr('No se inyecta', 'Not injected'),
    });
    return { database: await toInfo(await loadDb(id)) };
  });

  // Borrar SOLO la BD (el proyecto sigue). Hay que escribir el nombre del proyecto y decidir la copia
  // final (por defecto sí en el panel). Si la copia final falla, el worker no borra nada.
  app.delete('/:id/database', async (request, reply) => {
    const id = idParam(request.params);
    const input = parseOrThrow(confirmDeleteSchema, request.body);
    const proj = await loadProject(id);
    if (input.confirmName !== proj.name) {
      throw new HttpError(
        400,
        'CONFIRM_MISMATCH',
        tr(
          'El nombre escrito no coincide con el del proyecto',
          "The name you typed does not match the project's name",
        ),
      );
    }
    const row = await loadDb(id);
    if (row.status === 'creating' || row.status === 'deleting') throw databaseBusy(row);
    // Condicional en SQL: solo si sigue como se ha leído y libre. Así no coincide con otra operación que
    // empiece a la vez (una copia, otro borrado).
    const [claimed] = await app.db
      .update(managedDatabase)
      .set({ status: 'deleting' })
      .where(
        and(
          eq(managedDatabase.projectId, id),
          eq(managedDatabase.status, row.status),
          isNull(managedDatabase.operation),
        ),
      )
      .returning({ id: managedDatabase.projectId });
    if (!claimed) throw databaseBusy(await loadDb(id));
    try {
      await app.deployQueue.enqueueDb({
        kind: 'db-delete',
        projectId: id,
        finalBackup: input.finalBackup,
        // Si la copia final falla, el worker la deja como estaba: averiada, no «lista».
        wasFailed: row.status === 'failed',
      });
    } catch (error) {
      request.log.error(
        error,
        tr('no se pudo encolar el borrado de la BD', 'could not enqueue the database deletion'),
      );
      await app.db
        .update(managedDatabase)
        .set({ status: row.status })
        .where(eq(managedDatabase.projectId, id));
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        tr(
          'La cola no está disponible. Reintenta en un momento.',
          'The queue is not available. Try again in a moment.',
        ),
      );
    }
    return reply.status(202).send({ status: 'deleting' });
  });

  // Rotar la contraseña del rol de la app. Si la app está en marcha, se prepara el deploy que la recrea
  // con la URL nueva; el worker lo encola después de cambiarla en Postgres.
  app.post('/:id/database/rotate-password', async (request, reply) => {
    const id = idParam(request.params);
    const keys = requireKeys();
    assertIdle(await loadDb(id));
    const password = randomBytes(32).toString('base64url');
    // Reservar la BD, guardar la contraseña nueva y crear el deploy que la aplica: todo o nada, y una sola
    // petición a la vez. Se bloquea primero el proyecto y después su BD, el mismo orden que al crearla o
    // cambiar su inyección: con órdenes distintos, dos peticiones podrían esperarse la una a la otra.
    const { previousPasswordEnc, apply } = await app.db.transaction(async (tx) => {
      await tx.select({ id: project.id }).from(project).where(eq(project.id, id)).for('update');
      const [row] = await tx
        .select()
        .from(managedDatabase)
        .where(eq(managedDatabase.projectId, id))
        .for('update');
      if (!row) throw noDatabase();
      assertIdle(row);
      await tx
        .update(managedDatabase)
        .set({
          operation: 'rotate',
          error: null,
          appPasswordEnc: encrypt(keys.current, password, managedDbPasswordAad(id)),
        })
        .where(eq(managedDatabase.projectId, id));
      return {
        previousPasswordEnc: row.appPasswordEnc,
        apply: row.inject ? await createApplyDeployment(tx, id) : null,
      };
    });
    try {
      await app.deployQueue.enqueueDb({
        kind: 'db-rotate',
        projectId: id,
        deploymentId: apply?.id ?? null,
      });
    } catch (error) {
      // Sin encolar no se cambia nada en Postgres: se deja la contraseña guardada como estaba.
      request.log.error(
        error,
        tr(
          'no se pudo encolar la rotación de la contraseña',
          'could not enqueue the password rotation',
        ),
      );
      await app.db
        .update(managedDatabase)
        .set({ operation: null, appPasswordEnc: previousPasswordEnc })
        .where(eq(managedDatabase.projectId, id));
      if (apply) {
        await app.db
          .update(deployment)
          .set({
            status: 'failed',
            error: tr(
              'No se pudo encolar (cola no disponible)',
              'Could not enqueue (queue not available)',
            ),
            finishedAt: new Date(),
          })
          .where(eq(deployment.id, apply.id));
      }
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        tr(
          'La cola no está disponible. Reintenta en un momento.',
          'The queue is not available. Try again in a moment.',
        ),
      );
    }
    return reply.status(202).send({ deploymentId: apply?.id ?? null });
  });

  async function assertNoEnvVar(tx: Tx, projectId: string, name: string) {
    const [clash] = await tx
      .select({ name: projectEnvVar.name })
      .from(projectEnvVar)
      .where(sql`${projectEnvVar.projectId} = ${projectId} AND ${projectEnvVar.name} = ${name}`);
    if (clash) throw envConflictError(name);
  }
};
