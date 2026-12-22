import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, rm, statfs } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  databaseBackup,
  databaseEvent,
  managedDatabase,
  project,
  type DatabaseBackupRow,
} from '@launchpad/db';
import {
  confirmNameSchema,
  detectDumpFormat,
  DUMP_FORMAT_ADVICE,
  dumpVersionIssue,
  MANAGED_DB_FLAVORS,
  parseCustomDumpHeader,
  projectIdSchema,
  type DatabaseBackupInfo,
  type DbJobData,
  type DbOperation,
} from '@launchpad/shared';
import { databaseBusy } from '../lib/database-busy';
import { hasActiveDeployment } from '../lib/deploy-guards';
import { HttpError, parseOrThrow } from '../lib/errors';
import { requireAuth } from './auth';

// Copias de seguridad, importación y actualización de la BD gestionada (Fase 7b).
//
// - La API solo LEE las copias (para descargarlas). Las crea, restaura y borra el worker. Borrar desde el
//   panel = marcarla como caducada; el worker borra el fichero.
// - Restaurar e importar REEMPLAZAN los datos (con copia previa automática en el worker): restaurar pide
//   escribir el nombre del proyecto.
// - Importar: el dump llega como cuerpo binario en streaming a <IMPORTS_DIR>/<uuid>.dump, con tope de
//   tamaño. El formato y la versión se comprueban al momento (cabecera) y otra vez en el worker.
// - Los ficheros se nombran por un uuid generado aquí o en el worker: nunca por lo que envía el usuario.

function idParam(params: unknown): string {
  return parseOrThrow(projectIdSchema, (params as { id?: unknown }).id);
}

function backupIdParam(params: unknown): string {
  return parseOrThrow(projectIdSchema, (params as { backupId?: unknown }).backupId);
}

function insideDir(dir: string, id: string): string {
  const base = resolve(dir);
  const path = resolve(base, `${id}.dump`);
  if (!path.startsWith(base + sep)) throw new HttpError(400, 'BAD_PATH', 'Ruta inválida');
  return path;
}

export function toBackupInfo(row: DatabaseBackupRow): DatabaseBackupInfo {
  return {
    id: row.id,
    projectId: row.projectId,
    projectName: row.projectName,
    kind: row.kind,
    status: row.status,
    sizeBytes: row.sizeBytes,
    sha256: row.sha256,
    pgVersion: row.pgVersion,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
  };
}

async function readHead(file: string): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

// Antes de recibir un dump: que quepa. Con el mismo margen que las copias del worker (el doble), porque
// después se restaura en el mismo disco, con una copia previa de los datos actuales.
async function assertDiskSpace(dir: string, bytes: number) {
  const { bavail, bsize } = await statfs(dir);
  const free = bavail * bsize;
  const needed = bytes * 2;
  if (free >= needed) return;
  const mb = (value: number) => Math.ceil(value / 1024 / 1024);
  throw new HttpError(
    507,
    'DISK_FULL',
    `No hay espacio en el servidor para importar el dump: quedan ${mb(free)} MB libres y hacen falta ${mb(needed)} MB`,
  );
}

// Por qué no se ha podido guardar un dump: o se ha cortado quien lo subía (400) o ha fallado el servidor (5xx).
// El error original va siempre al log.
function uploadError(request: FastifyRequest, error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  const { code } = error as NodeJS.ErrnoException;
  if (code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE') {
    request.log.warn(error, 'la subida del dump se ha cortado');
    return new HttpError(400, 'UPLOAD_FAILED', 'La subida se ha interrumpido');
  }
  request.log.error(error, 'no se pudo guardar el dump subido');
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return new HttpError(
      507,
      'DISK_FULL',
      'El servidor se ha quedado sin espacio en disco al guardar el dump',
    );
  }
  return new HttpError(
    500,
    'IMPORT_NOT_SAVED',
    'El servidor no ha podido guardar el dump (permisos o disco). El detalle está en el log de la API.',
  );
}

// Visibles: sin caducar (las marcadas para borrar ya no se muestran; el worker borra su fichero).
const notExpired = () =>
  or(isNull(databaseBackup.expiresAt), gt(databaseBackup.expiresAt, new Date()));

// Rutas bajo /api/projects/:id/database/...
export const databaseBackupRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', requireAuth);
  // El dump se recibe como stream (sin cargarlo en memoria); el tope se aplica al escribirlo.
  app.addContentTypeParser('application/octet-stream', (_request, payload, done) =>
    done(null, payload),
  );

  async function loadProject(id: string) {
    const [proj] = await app.db.select().from(project).where(eq(project.id, id));
    if (!proj) throw new HttpError(404, 'NOT_FOUND', 'Proyecto no encontrado');
    return proj;
  }

  async function loadDb(id: string) {
    const [row] = await app.db
      .select()
      .from(managedDatabase)
      .where(eq(managedDatabase.projectId, id));
    if (!row) {
      throw new HttpError(404, 'NO_DATABASE', 'Este proyecto no tiene base de datos gestionada');
    }
    return row;
  }

  // Marca la operación SOLO si la BD está lista y libre: condicional en SQL, así dos peticiones a la vez
  // no pueden lanzar dos operaciones.
  async function claim(id: string, operation: DbOperation) {
    const [claimed] = await app.db
      .update(managedDatabase)
      .set({ operation, error: null })
      .where(
        and(
          eq(managedDatabase.projectId, id),
          eq(managedDatabase.status, 'ready'),
          isNull(managedDatabase.operation),
        ),
      )
      .returning({ id: managedDatabase.projectId });
    if (!claimed) throw databaseBusy(await loadDb(id));
  }

  // Con un deploy a medias no se reemplazan los datos (ver lib/deploy-guards.ts).
  async function assertNoActiveDeployment(id: string) {
    if (await hasActiveDeployment(app.db, id)) {
      throw new HttpError(
        409,
        'DEPLOY_IN_PROGRESS',
        'Hay un deploy en curso: espera a que termine para reemplazar los datos',
      );
    }
  }

  async function release(id: string) {
    await app.db
      .update(managedDatabase)
      .set({ operation: null })
      .where(eq(managedDatabase.projectId, id));
  }

  async function enqueueOrRelease(request: FastifyRequest, id: string, data: DbJobData) {
    try {
      await app.deployQueue.enqueueDb(data);
    } catch (error) {
      request.log.error(error, 'no se pudo encolar la operación de la BD');
      await release(id);
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        'La cola no está disponible. Reintenta en un momento.',
      );
    }
  }

  app.get('/:id/database/backups', async (request) => {
    const id = idParam(request.params);
    await loadProject(id);
    const rows = await app.db
      .select()
      .from(databaseBackup)
      .where(and(eq(databaseBackup.projectId, id), notExpired()))
      .orderBy(desc(databaseBackup.createdAt))
      .limit(100);
    return rows.map(toBackupInfo);
  });

  // Copia manual (se conserva hasta que se borre).
  app.post('/:id/database/backups', async (request, reply) => {
    const id = idParam(request.params);
    const proj = await loadProject(id);
    await claim(id, 'backup');
    const [row] = await app.db
      .insert(databaseBackup)
      .values({ projectId: id, projectName: proj.name, kind: 'manual', status: 'queued' })
      .returning();
    try {
      await app.deployQueue.enqueueDb({ kind: 'db-backup', projectId: id, backupId: row!.id });
    } catch (error) {
      request.log.error(error, 'no se pudo encolar la copia');
      await release(id);
      await app.db
        .update(databaseBackup)
        .set({
          status: 'failed',
          error: 'No se pudo encolar (cola no disponible)',
          finishedAt: new Date(),
        })
        .where(eq(databaseBackup.id, row!.id));
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        'La cola no está disponible. Reintenta en un momento.',
      );
    }
    return reply.status(202).send(toBackupInfo(row!));
  });

  // Restaurar REEMPLAZA los datos actuales (con copia previa automática): hay que escribir el nombre.
  app.post('/:id/database/backups/:backupId/restore', async (request, reply) => {
    const id = idParam(request.params);
    const backupId = backupIdParam(request.params);
    const input = parseOrThrow(confirmNameSchema, request.body);
    const proj = await loadProject(id);
    if (input.confirmName !== proj.name) {
      throw new HttpError(
        400,
        'CONFIRM_MISMATCH',
        'El nombre escrito no coincide con el del proyecto',
      );
    }
    const [backup] = await app.db
      .select()
      .from(databaseBackup)
      .where(eq(databaseBackup.id, backupId));
    // Solo copias de ESTE proyecto (no la de otro, aunque se conozca su id).
    if (!backup || backup.projectId !== id) {
      throw new HttpError(404, 'NOT_FOUND', 'Copia no encontrada');
    }
    if (backup.status !== 'ok') {
      throw new HttpError(409, 'BACKUP_NOT_READY', 'La copia no está completa');
    }
    await assertNoActiveDeployment(id);
    await claim(id, 'restore');
    await enqueueOrRelease(request, id, { kind: 'db-restore', projectId: id, backupId });
    return reply.status(202).send({ status: 'restoring' });
  });

  // Borrar una copia: se marca como caducada y el worker borra el fichero (la API solo lee las copias).
  app.delete('/:id/database/backups/:backupId', async (request, reply) => {
    const id = idParam(request.params);
    const backupId = backupIdParam(request.params);
    const [updated] = await app.db
      .update(databaseBackup)
      .set({ expiresAt: new Date(0) })
      .where(
        and(
          eq(databaseBackup.id, backupId),
          eq(databaseBackup.projectId, id),
          sql`${databaseBackup.status} IN ('ok', 'failed')`,
        ),
      )
      .returning({ id: databaseBackup.id });
    if (!updated) throw new HttpError(404, 'NOT_FOUND', 'Copia no encontrada (o en curso)');
    return reply.status(204).send();
  });

  // Importar un dump: REEMPLAZA los datos (copia previa automática en el worker).
  app.post('/:id/database/import', async (request, reply) => {
    const id = idParam(request.params);
    await loadProject(id);
    const row = await loadDb(id);
    if (row.status !== 'ready' || row.operation !== null) throw databaseBusy(row);
    await assertNoActiveDeployment(id);
    if (!request.headers['content-type']?.startsWith('application/octet-stream')) {
      throw new HttpError(
        415,
        'UNSUPPORTED_MEDIA_TYPE',
        'Envía el dump como application/octet-stream',
      );
    }
    const limit = app.env.IMPORT_MAX_MB * 1024 * 1024;
    const tooLarge = () =>
      new HttpError(413, 'TOO_LARGE', `El dump no puede superar ${app.env.IMPORT_MAX_MB} MB`);
    const announced = Number(request.headers['content-length'] ?? 0);
    if (announced > limit) throw tooLarge();

    const importId = randomUUID();
    const file = insideDir(app.env.IMPORTS_DIR, importId);
    // Que no se pueda borrar no debe tapar el error que se está tratando.
    const discard = () =>
      rm(file, { force: true }).catch((error: unknown) =>
        request.log.warn(error, 'no se pudo borrar el dump subido'),
      );
    let received = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > limit) return callback(tooLarge());
        callback(null, chunk);
      },
    });
    try {
      await mkdir(app.env.IMPORTS_DIR, { recursive: true, mode: 0o700 });
      await assertDiskSpace(app.env.IMPORTS_DIR, announced);
      await pipeline(
        request.body as NodeJS.ReadableStream,
        counter,
        createWriteStream(file, { mode: 0o600 }),
      );
    } catch (error) {
      await discard();
      throw uploadError(request, error);
    }
    try {
      if (received === 0) throw new HttpError(400, 'EMPTY_DUMP', 'El fichero está vacío');
      const head = await readHead(file);
      const format = detectDumpFormat(head);
      if (format !== 'custom') {
        throw new HttpError(
          400,
          'INVALID_DUMP',
          `${format === 'plain' ? 'Es un dump en SQL plano, que no se importa.' : 'No parece un dump de PostgreSQL.'} ${DUMP_FORMAT_ADVICE}`,
        );
      }
      const versions = parseCustomDumpHeader(head) ?? { from: null, by: null };
      const issue = dumpVersionIssue(versions);
      if (issue) throw new HttpError(400, 'DUMP_TOO_NEW', issue);
      // Otra vez: la subida puede haber durado minutos.
      await assertNoActiveDeployment(id);
      await claim(id, 'import');
      await enqueueOrRelease(request, id, { kind: 'db-import', projectId: id, importId });
      return reply
        .status(202)
        .send({ status: 'importing', sizeBytes: received, sourceVersion: versions.from });
    } catch (error) {
      await discard();
      throw error;
    }
  });

  // Actualizar a la versión menor que trae esta versión de Launchpad (con copia previa en el worker).
  app.post('/:id/database/upgrade', async (request, reply) => {
    const id = idParam(request.params);
    const row = await loadDb(id);
    if (row.image === MANAGED_DB_FLAVORS[row.flavor].image) {
      throw new HttpError(409, 'UP_TO_DATE', 'Ya está en la última versión');
    }
    await claim(id, 'upgrade');
    await enqueueOrRelease(request, id, { kind: 'db-upgrade', projectId: id });
    return reply.status(202).send({ status: 'upgrading' });
  });
};

// Rutas bajo /api: descarga por id de copia (también de proyectos borrados) y copias finales de proyectos
// borrados (30 días).
export const backupDownloadRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', requireAuth);

  app.get('/database-backups/orphans', async () => {
    const rows = await app.db
      .select()
      .from(databaseBackup)
      .where(and(isNull(databaseBackup.projectId), eq(databaseBackup.status, 'ok'), notExpired()))
      .orderBy(desc(databaseBackup.createdAt));
    return rows.map(toBackupInfo);
  });

  app.delete('/database-backups/:backupId', async (request, reply) => {
    const backupId = backupIdParam(request.params);
    const [updated] = await app.db
      .update(databaseBackup)
      .set({ expiresAt: new Date(0) })
      .where(and(eq(databaseBackup.id, backupId), isNull(databaseBackup.projectId)))
      .returning({ id: databaseBackup.id });
    if (!updated) throw new HttpError(404, 'NOT_FOUND', 'Copia no encontrada');
    return reply.status(204).send();
  });

  app.get('/database-backups/:backupId/download', async (request, reply) => {
    const backupId = backupIdParam(request.params);
    const [row] = await app.db.select().from(databaseBackup).where(eq(databaseBackup.id, backupId));
    if (!row || row.status !== 'ok' || (row.expiresAt && row.expiresAt <= new Date())) {
      throw new HttpError(404, 'NOT_FOUND', 'Copia no encontrada');
    }
    const file = insideDir(app.env.BACKUPS_DIR, row.id);
    // Se abre ANTES de responder: si no se puede leer, el panel recibe un error (y no una descarga cortada), y
    // solo consta como descargada una copia que se ha podido abrir.
    const handle = await open(file, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        throw new HttpError(404, 'NOT_FOUND', 'El fichero de la copia no existe');
      }
      request.log.error(error, 'no se pudo leer el fichero de la copia');
      throw new HttpError(
        500,
        'BACKUP_UNREADABLE',
        'El servidor no puede leer el fichero de la copia. El detalle está en el log de la API.',
      );
    });
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new HttpError(404, 'NOT_FOUND', 'El fichero de la copia no existe');
      await app.db.insert(databaseEvent).values({
        projectId: row.projectId,
        projectName: row.projectName,
        kind: 'downloaded',
        detail: `Copia ${row.kind} del ${row.createdAt.toISOString()}`,
      });
      const stamp = row.createdAt.toISOString().slice(0, 16).replace(/[:T]/g, '-');
      // El nombre del proyecto es un slug validado ([a-z0-9-]): seguro en la cabecera.
      const filename = `${row.projectName}-${row.kind}-${stamp}.dump`;
      return reply
        .header('content-type', 'application/octet-stream')
        .header('content-length', String(info.size))
        .header('content-disposition', `attachment; filename="${filename}"`)
        .header('cache-control', 'no-store')
        .send(handle.createReadStream());
    } catch (error) {
      await handle.close();
      throw error;
    }
  });
};
