import { tr } from '@launchpad/shared';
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
  if (!path.startsWith(base + sep))
    throw new HttpError(400, 'BAD_PATH', tr('Ruta inválida', 'Invalid path'));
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
    tr(
      `No hay espacio en el servidor para importar el dump: quedan ${mb(free)} MB libres y hacen falta ${mb(needed)} MB`,
      `Not enough space on the server to import the dump: ${mb(free)} MB free and ${mb(needed)} MB needed`,
    ),
  );
}

// Por qué no se ha podido guardar un dump: o se ha cortado quien lo subía (400) o ha fallado el servidor (5xx).
// El error original va siempre al log.
function uploadError(request: FastifyRequest, error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  const { code } = error as NodeJS.ErrnoException;
  if (code === 'ECONNRESET' || code === 'ERR_STREAM_PREMATURE_CLOSE') {
    request.log.warn(error, tr('la subida del dump se ha cortado', 'the dump upload was cut off'));
    return new HttpError(
      400,
      'UPLOAD_FAILED',
      tr('La subida se ha interrumpido', 'The upload was interrupted'),
    );
  }
  request.log.error(
    error,
    tr('no se pudo guardar el dump subido', 'could not save the uploaded dump'),
  );
  if (code === 'ENOSPC' || code === 'EDQUOT') {
    return new HttpError(
      507,
      'DISK_FULL',
      tr(
        'El servidor se ha quedado sin espacio en disco al guardar el dump',
        'The server ran out of disk space while saving the dump',
      ),
    );
  }
  return new HttpError(
    500,
    'IMPORT_NOT_SAVED',
    tr(
      'El servidor no ha podido guardar el dump (permisos o disco). El detalle está en el log de la API.',
      'The server could not save the dump (permissions or disk). Details are in the API log.',
    ),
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
    if (!proj)
      throw new HttpError(404, 'NOT_FOUND', tr('Proyecto no encontrado', 'Project not found'));
    return proj;
  }

  async function loadDb(id: string) {
    const [row] = await app.db
      .select()
      .from(managedDatabase)
      .where(eq(managedDatabase.projectId, id));
    if (!row) {
      throw new HttpError(
        404,
        'NO_DATABASE',
        tr(
          'Este proyecto no tiene base de datos gestionada',
          'This project has no managed database',
        ),
      );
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
        tr(
          'Hay un deploy en curso: espera a que termine para reemplazar los datos',
          'There is a deploy in progress: wait for it to finish before replacing the data',
        ),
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
      request.log.error(
        error,
        tr('no se pudo encolar la operación de la BD', 'could not enqueue the database operation'),
      );
      await release(id);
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
      request.log.error(error, tr('no se pudo encolar la copia', 'could not enqueue the backup'));
      await release(id);
      await app.db
        .update(databaseBackup)
        .set({
          status: 'failed',
          error: tr(
            'No se pudo encolar (cola no disponible)',
            'Could not enqueue (queue not available)',
          ),
          finishedAt: new Date(),
        })
        .where(eq(databaseBackup.id, row!.id));
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        tr(
          'La cola no está disponible. Reintenta en un momento.',
          'The queue is not available. Try again in a moment.',
        ),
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
        tr(
          'El nombre escrito no coincide con el del proyecto',
          "The name you typed does not match the project's name",
        ),
      );
    }
    const [backup] = await app.db
      .select()
      .from(databaseBackup)
      .where(eq(databaseBackup.id, backupId));
    // Solo copias de ESTE proyecto (no la de otro, aunque se conozca su id).
    if (!backup || backup.projectId !== id) {
      throw new HttpError(404, 'NOT_FOUND', tr('Copia no encontrada', 'Backup not found'));
    }
    if (backup.status !== 'ok') {
      throw new HttpError(
        409,
        'BACKUP_NOT_READY',
        tr('La copia no está completa', 'The backup is not complete'),
      );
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
    if (!updated)
      throw new HttpError(
        404,
        'NOT_FOUND',
        tr('Copia no encontrada (o en curso)', 'Backup not found (or in progress)'),
      );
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
        tr(
          'Envía el dump como application/octet-stream',
          'Send the dump as application/octet-stream',
        ),
      );
    }
    const limit = app.env.IMPORT_MAX_MB * 1024 * 1024;
    const tooLarge = () =>
      new HttpError(
        413,
        'TOO_LARGE',
        tr(
          `El dump no puede superar ${app.env.IMPORT_MAX_MB} MB`,
          `The dump cannot be larger than ${app.env.IMPORT_MAX_MB} MB`,
        ),
      );
    const announced = Number(request.headers['content-length'] ?? 0);
    if (announced > limit) throw tooLarge();

    const importId = randomUUID();
    const file = insideDir(app.env.IMPORTS_DIR, importId);
    // Que no se pueda borrar no debe tapar el error que se está tratando.
    const discard = () =>
      rm(file, { force: true }).catch((error: unknown) =>
        request.log.warn(
          error,
          tr('no se pudo borrar el dump subido', 'could not delete the uploaded dump'),
        ),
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
      if (received === 0)
        throw new HttpError(400, 'EMPTY_DUMP', tr('El fichero está vacío', 'The file is empty'));
      const head = await readHead(file);
      const format = detectDumpFormat(head);
      if (format !== 'custom') {
        throw new HttpError(
          400,
          'INVALID_DUMP',
          `${format === 'plain' ? tr('Es un dump en SQL plano, que no se importa.', 'It is a plain SQL dump, which cannot be imported.') : tr('No parece un dump de PostgreSQL.', 'It does not look like a PostgreSQL dump.')} ${DUMP_FORMAT_ADVICE}`,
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
      throw new HttpError(
        409,
        'UP_TO_DATE',
        tr('Ya está en la última versión', 'It is already on the latest version'),
      );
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
    if (!updated)
      throw new HttpError(404, 'NOT_FOUND', tr('Copia no encontrada', 'Backup not found'));
    return reply.status(204).send();
  });

  app.get('/database-backups/:backupId/download', async (request, reply) => {
    const backupId = backupIdParam(request.params);
    const [row] = await app.db.select().from(databaseBackup).where(eq(databaseBackup.id, backupId));
    if (!row || row.status !== 'ok' || (row.expiresAt && row.expiresAt <= new Date())) {
      throw new HttpError(404, 'NOT_FOUND', tr('Copia no encontrada', 'Backup not found'));
    }
    const file = insideDir(app.env.BACKUPS_DIR, row.id);
    // Se abre ANTES de responder: si no se puede leer, el panel recibe un error (y no una descarga cortada), y
    // solo consta como descargada una copia que se ha podido abrir.
    const handle = await open(file, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        throw new HttpError(
          404,
          'NOT_FOUND',
          tr('El fichero de la copia no existe', 'The backup file does not exist'),
        );
      }
      request.log.error(
        error,
        tr('no se pudo leer el fichero de la copia', 'could not read the backup file'),
      );
      throw new HttpError(
        500,
        'BACKUP_UNREADABLE',
        tr(
          'El servidor no puede leer el fichero de la copia. El detalle está en el log de la API.',
          'The server cannot read the backup file. Details are in the API log.',
        ),
      );
    });
    try {
      const info = await handle.stat();
      if (!info.isFile())
        throw new HttpError(
          404,
          'NOT_FOUND',
          tr('El fichero de la copia no existe', 'The backup file does not exist'),
        );
      await app.db.insert(databaseEvent).values({
        projectId: row.projectId,
        projectName: row.projectName,
        kind: 'downloaded',
        detail: tr(
          `Copia ${row.kind} del ${row.createdAt.toISOString()}`,
          `Backup ${row.kind} from ${row.createdAt.toISOString()}`,
        ),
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
