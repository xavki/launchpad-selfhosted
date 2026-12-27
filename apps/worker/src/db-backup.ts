import { tr } from '@launchpad/shared';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, rm, stat, statfs } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { and, asc, desc, eq, gte, isNotNull, isNull, lt, notExists, sql } from 'drizzle-orm';
import {
  databaseBackup,
  deployment,
  describeError,
  managedDatabase,
  project,
  type Db,
} from '@launchpad/db';
import {
  BACKUP_RETENTION,
  DUMP_FORMAT_ADVICE,
  dumpVersionIssue,
  dumpVersions,
  managedDbContainerName,
  managedDbVolumeName,
  flavorImageMajor,
  MANAGED_DB_FLAVORS,
  MANAGED_DB_MAJOR,
  MANAGED_DB_NAME,
  MANAGED_DB_USER,
  pgMajor,
  restoreErrorHint,
  type BackupKind,
} from '@launchpad/shared';
import { execIn, ExecTimeoutError } from './docker-exec';
import { inspectContainer, removeOwnedContainer } from './docker-resources';
import {
  ensureDbContainer,
  ensureFlavorExtensions,
  loadManagedDb,
  ManagedDbError,
  psqlAdmin,
  recordDbEvent,
  serverVersion,
  waitDbReady,
  type ManagedDbDeps,
} from './managed-db';
import { withRetries } from './retry';

// Copias de seguridad, restauración, importación y actualización menor de la BD gestionada (Fase 7b).
//
// - Copia: pg_dump -Fc como el rol de la app, por `docker exec`, a <BACKUPS_DIR>/<id>.dump (0640). Se
//   comprueba SIEMPRE con pg_restore --list (cabecera e índice legibles) y se guarda su tamaño y sha256.
//   Si algo falla, la copia queda `failed` (nunca `ok`) y se avisa.
// - Restaurar e importar REEMPLAZAN el contenido: antes, una copia automática; luego se vacía la BD
//   (DROP OWNED BY app, como superusuario) y se carga el dump COMO EL ROL DE LA APP, sin superusuario y en
//   una sola transacción. Si falla, se vuelve a cargar la copia previa. Si no se puede, o el worker muere en
//   medio, lo hace db-recovery.ts: antes de vaciar se apunta qué copia era (undo_backup_id).
// - Solo se importa el formato propio de pg_dump (-Fc). Un SQL plano habría que ejecutarlo con psql, que
//   además de SQL interpreta órdenes suyas (\! lanza programas): demasiado para un fichero subido.
// - Las rutas de los ficheros salen del id (un uuid generado por la API o aquí), nunca del usuario.

export interface BackupConfig {
  backupsDir: string;
  importsDir: string;
}

export interface BackupDeps extends ManagedDbDeps {
  backup: BackupConfig;
  log?: (message: string) => void;
  // Solo para los tests: se llama justo después de escribir el volcado (p. ej. para corromperlo y
  // comprobar que la verificación lo detecta).
  hooks?: { afterDump?: (file: string) => Promise<void> };
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function safeFile(dir: string, id: string): string {
  if (!UUID_REGEX.test(id))
    throw new ManagedDbError(tr('Identificador de fichero inválido', 'Invalid file identifier'));
  const base = resolve(dir);
  const path = resolve(base, `${id}.dump`);
  if (!path.startsWith(base + sep))
    throw new ManagedDbError(tr('Ruta fuera del directorio', 'Path outside the directory'));
  return path;
}

function expiresAt(kind: BackupKind, now = new Date()): Date | null {
  const days =
    kind === 'final'
      ? BACKUP_RETENTION.finalDays
      : kind === 'pre_restore' || kind === 'pre_import' || kind === 'pre_upgrade'
        ? BACKUP_RETENTION.preDays
        : null;
  return days === null ? null : new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
}

// Ficheros que van a una orden de Docker o vienen de ella. Se abren antes de pasarlos: un stream que no se puede
// abrir lo avisa con un evento y, si llega antes de que Docker conteste, no hay nadie escuchando y se cae el worker.
const readFrom = async (file: string) => (await open(file)).createReadStream();
// 0640: el grupo es el de la API, que lee las copias para las descargas (data-dirs.ts).
const writeTo = async (file: string) => (await open(file, 'w', 0o640)).createWriteStream();

async function sha256(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

// Copia de la BD de un proyecto. Si `backupId` existe (copia manual encolada por la API), se usa su fila;
// si no, se crea. `projectId: null` = proyecto ya borrado (copia final de la limpieza).
export async function createBackup(
  deps: BackupDeps,
  target: { projectId: string; ownerProjectId: string | null; projectName: string },
  kind: BackupKind,
  backupId?: string,
): Promise<{ id: string; ok: boolean; error: string | null }> {
  const { db, docker } = deps;
  const container = managedDbContainerName(target.projectId);
  // Con el id puesto de antemano, repetir el INSERT no crea otra fila si lo único que se perdió fue la respuesta.
  const id = backupId ?? randomUUID();
  const status = 'running';
  const { ownerProjectId, projectName } = target;
  const row = { id, projectId: ownerProjectId, projectName, kind, status } as const;
  await withRetries(() =>
    backupId
      ? db.update(databaseBackup).set({ status }).where(eq(databaseBackup.id, id))
      : db.insert(databaseBackup).values(row).onConflictDoNothing(),
  );
  const file = safeFile(deps.backup.backupsDir, id);
  try {
    await mkdir(deps.backup.backupsDir, { recursive: true, mode: 0o700 });
    const info = await inspectContainer(docker, container);
    if (!info?.State.Running)
      throw new ManagedDbError(
        tr('La base de datos no está en marcha', 'The database is not running'),
      );
    // Espacio: al menos el doble del tamaño de la BD libre en el disco de las copias.
    const size = Number(
      await psqlAdmin(docker, container, `SELECT pg_database_size('${MANAGED_DB_NAME}');`),
    );
    const fs = await statfs(deps.backup.backupsDir);
    const free = Number(fs.bavail) * Number(fs.bsize);
    if (free < size * 2) {
      throw new ManagedDbError(
        tr(
          `No hay espacio para la copia: libres ${Math.round(free / 1e6)} MB, hacen falta ${Math.round((size * 2) / 1e6)} MB`,
          `No space for the backup: ${Math.round(free / 1e6)} MB free, ${Math.round((size * 2) / 1e6)} MB needed`,
        ),
      );
    }
    const dump = await execIn(
      docker,
      container,
      [
        'pg_dump',
        '-U',
        MANAGED_DB_USER,
        '-d',
        MANAGED_DB_NAME,
        '-Fc',
        '--no-owner',
        '--no-acl',
        // Si la app tiene una tabla bloqueada (una migración a medias), falla en vez de esperar sin fin.
        '--lock-wait-timeout=60s',
      ],
      { stdout: await writeTo(file), timeoutMs: dumpTimeoutMs(size) },
    );
    if (dump.code !== 0) {
      throw new ManagedDbError(
        tr(
          `pg_dump falló (código ${dump.code}): ${dump.stderr.trim().slice(0, 500)}`,
          `pg_dump failed (code ${dump.code}): ${dump.stderr.trim().slice(0, 500)}`,
        ),
      );
    }
    await deps.hooks?.afterDump?.(file);
    // Comprobación: el fichero es un archivo de pg_dump legible (cabecera e índice).
    // Con plazo propio (como toda lectura del índice): nunca se queda colgada en silencio.
    const list = await execIn(docker, container, ['pg_restore', '--list'], {
      timeoutMs: restoreListTimeoutMs((await stat(file)).size),
      stdin: await readFrom(file),
    });
    if (list.code !== 0) {
      throw new ManagedDbError(
        tr(
          `La copia no se puede leer con pg_restore: ${list.stderr.trim().slice(0, 300)}`,
          `The backup cannot be read with pg_restore: ${list.stderr.trim().slice(0, 300)}`,
        ),
      );
    }
    const versions = /Dumped from database version:\s+([\d.]+)/.exec(list.stdout);
    const done = {
      status: 'ok' as const,
      sizeBytes: (await stat(file)).size,
      sha256: await sha256(file),
      pgVersion: versions?.[1] ?? null,
      error: null,
      finishedAt: new Date(),
      expiresAt: expiresAt(kind),
    };
    await withRetries(() => db.update(databaseBackup).set(done).where(eq(databaseBackup.id, id)));
    return { id, ok: true, error: null };
  } catch (error) {
    const message = backupError(error, target.projectId, kind);
    await rm(file, { force: true }).catch(() => {});
    const failed = {
      status: 'failed' as const,
      error: message.slice(0, 1000),
      finishedAt: new Date(),
    };
    await withRetries(() => db.update(databaseBackup).set(failed).where(eq(databaseBackup.id, id)));
    await recordDbEvent(
      db,
      target.ownerProjectId,
      target.projectName,
      'backup_failed',
      message.slice(0, 1000),
    );
    await deps.alerter?.notify({
      projectId: target.ownerProjectId,
      kind: 'backup_failed',
      message: tr(
        `Copia de seguridad (${kind}) de ${target.projectName} fallida: ${message}`,
        `Backup (${kind}) of ${target.projectName} failed: ${message}`,
      ),
    });
    return { id, ok: false, error: message };
  }
}

// Plazo de una copia: 10 minutos más 1 s por MB (un volcado sano va a decenas de MB por segundo).
export function dumpTimeoutMs(bytes: number): number {
  return 10 * 60_000 + Math.ceil(bytes / (1024 * 1024)) * 1000;
}

function backupError(error: unknown, projectId: string, kind: BackupKind): string {
  const reason =
    error instanceof ManagedDbError
      ? error.message
      : (error as NodeJS.ErrnoException)?.code === 'ENOSPC'
        ? tr('No queda espacio en el disco del servidor', "No space left on the server's disk")
        : tr(`Error en la copia: ${describeError(error)}`, `Backup error: ${describeError(error)}`);
  // La copia final va antes de borrar: si falla, no se borra nada, y hay que saber dónde están los datos.
  return kind === 'final'
    ? tr(
        `${reason}. No se ha borrado nada: los datos siguen en el volumen ${managedDbVolumeName(projectId)}`,
        `${reason}. Nothing has been deleted: the data is still in volume ${managedDbVolumeName(projectId)}`,
      )
    : reason;
}

async function projectName(db: Db, projectId: string): Promise<string> {
  const [row] = await db
    .select({ name: project.name })
    .from(project)
    .where(eq(project.id, projectId));
  return row?.name ?? projectId.slice(0, 8);
}

// Cierra la operación en curso: la BD vuelve a estar libre. Insiste 10 minutos: mientras no conste que ha
// terminado, la vuelta periódica de db-recovery.ts la daría por cortada y desharía una restauración ya hecha.
// Nunca en un `finally`: si no se pudo anotar cómo acabó, tiene que seguir pendiente para que esa vuelta lo haga.
export async function endOperation(
  db: Db,
  projectId: string,
  values: { error?: string | null; dataLostAt?: null } = {},
) {
  await withRetries(
    () =>
      db
        .update(managedDatabase)
        .set({ operation: null, undoBackupId: null, ...values })
        .where(eq(managedDatabase.projectId, projectId)),
    { attempts: 200 },
  );
}

// Job `db-backup` (copia manual encolada por la API, que ya marcó la operación).
export async function manualBackup(deps: BackupDeps, projectId: string, backupId: string) {
  const name = await projectName(deps.db, projectId);
  const result = await createBackup(
    deps,
    { projectId, ownerProjectId: projectId, projectName: name },
    'manual',
    backupId,
  );
  await endOperation(deps.db, projectId);
  return result.ok ? 'ok' : `failed: ${result.error}`;
}

// ── Cargar un dump (restaurar o importar) ────────────────────────────────────

// Vacía la BD: todo lo que pertenece al rol de la app (tablas, secuencias, esquemas...). En una transacción:
// o se vacía entera o no cambia nada.
async function wipe(deps: BackupDeps, container: string) {
  await psqlAdmin(
    deps.docker,
    container,
    [
      'BEGIN;',
      // Una transacción abierta (de la app, o de una carga que se interrumpió) tendría bloqueadas las tablas:
      // se corta. Las conexiones sin nada entre manos siguen. Y si aun así no se puede en un minuto, se
      // falla en vez de esperar sin fin.
      "SET LOCAL lock_timeout = '60s';",
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${MANAGED_DB_NAME}' AND pid <> pg_backend_pid() AND state <> 'idle';`,
      `DROP OWNED BY ${MANAGED_DB_USER} CASCADE;`,
      // El esquema public es del dueño de la BD (pg_database_owner): por si un dump lo había borrado.
      'CREATE SCHEMA IF NOT EXISTS public AUTHORIZATION pg_database_owner;',
      'GRANT USAGE ON SCHEMA public TO PUBLIC;',
      'COMMIT;',
      '',
    ].join('\n'),
    MANAGED_DB_NAME,
    10 * 60_000,
  );
}

// Fase 9d: los comentarios de las extensiones (COMMENT ON EXTENSION) no se cargan. Solo el dueño de la
// extensión puede ponerlos, y `vector` (pgvector) la crea el superusuario: el rol de la app no puede, y con
// --exit-on-error la restauración entera fallaría (también la de la copia previa). Son solo texto descriptivo.
export const EXTENSION_COMMENT_ENTRY = / COMMENT - EXTENSION /;

// Plazo para leer el índice de un dump: 60 s más 1 s por cada 5 MB (hay que pasar el fichero entero).
export function restoreListTimeoutMs(bytes: number): number {
  return 60_000 + Math.ceil(bytes / (5 * 1024 * 1024)) * 1000;
}

// Lista de restauración de un dump custom SIN los comentarios de extensiones, en el /tmp (tmpfs) del
// contenedor de la BD: se calcula y se filtra allí mismo (la lista puede ser grande; nunca pasa por el
// worker). El dump está en el disco del WORKER, no en el contenedor de la BD (que solo tiene su volumen de
// datos y un tmpfs pequeño, a propósito), así que llega por stdin.
// - `pg_restore --list` lee solo la cabecera y termina: después `cat > /dev/null` consume el resto de la
//   entrada. Sin eso, en el Docker de Linux el envío se quedaba esperando para siempre (CI de la 9d).
// - El filtrado va en otro exec SIN stdin.
// - Con plazo propio: si algo no termina, error claro (ExecTimeoutError) y la BD no se ha tocado.
// Devuelve la ruta de la lista dentro del contenedor; quien llama la borra (removeList).
export async function restoreList(
  deps: Pick<BackupDeps, 'docker'>,
  container: string,
  file: string,
  timeoutMs?: number,
): Promise<string> {
  const id = randomBytes(8).toString('hex');
  const raw = `/tmp/lp-restore-${id}.raw`;
  const list = `/tmp/lp-restore-${id}.list`;
  const limit = timeoutMs ?? restoreListTimeoutMs((await stat(file)).size);
  let result;
  try {
    result = await execIn(
      deps.docker,
      container,
      [
        'sh',
        '-c',
        // $1 es la ruta (sin interpolar nada del usuario en el shell).
        'pg_restore --list > "$1"; rc=$?; cat > /dev/null; exit $rc',
        'sh',
        raw,
      ],
      { stdin: await readFrom(file), timeoutMs: limit },
    );
  } catch (error) {
    await execIn(deps.docker, container, ['rm', '-f', raw]).catch(() => {});
    if (error instanceof ExecTimeoutError) {
      throw new ManagedDbError(
        tr(
          `No se pudo leer el índice del dump: ${error.message}; no se ha tocado la BD`,
          `Could not read the dump index: ${error.message}; the database was not touched`,
        ),
      );
    }
    throw error;
  }
  if (result.code !== 0) {
    await execIn(deps.docker, container, ['rm', '-f', raw]).catch(() => {});
    throw new ManagedDbError(
      tr(
        `No se pudo leer el índice del dump: ${result.stderr.trim().slice(0, 300)}`,
        `Could not read the dump index: ${result.stderr.trim().slice(0, 300)}`,
      ),
    );
  }
  const filtered = await execIn(deps.docker, container, [
    'sh',
    '-c',
    'grep -v " COMMENT - EXTENSION " "$1" > "$2"; rc=$?; rm -f "$1"; exit $rc',
    'sh',
    raw,
    list,
  ]);
  if (filtered.code !== 0) {
    await removeList(deps, container, list);
    throw new ManagedDbError(
      tr(
        `No se pudo preparar la lista de restauración: ${filtered.stderr.trim()}`,
        `Could not prepare the restore list: ${filtered.stderr.trim()}`,
      ),
    );
  }
  return list;
}

async function removeList(deps: Pick<BackupDeps, 'docker'>, container: string, list: string) {
  await execIn(deps.docker, container, ['rm', '-f', list]).catch(() => {});
}

// Vacía la BD y carga el fichero como el rol de la app, en una sola transacción, con su lista de restauración
// (restoreList), calculada ANTES de vaciar. No lanza: pase lo que pase, quien llama tiene que saber si la BD
// sigue intacta o hay que recuperar la copia previa.
async function wipeAndLoad(
  deps: BackupDeps,
  container: string,
  file: string,
  list: string,
): Promise<{ ok: true } | { ok: false; intact: boolean; error: string }> {
  let wiped = false;
  try {
    await wipe(deps, container);
    wiped = true;
    const result = await execIn(
      deps.docker,
      container,
      [
        'pg_restore',
        '-U',
        MANAGED_DB_USER,
        '-d',
        MANAGED_DB_NAME,
        '--no-owner',
        '--no-acl',
        '--exit-on-error',
        '--single-transaction',
        '--use-list',
        list,
      ],
      { stdin: await readFrom(file) },
    );
    if (result.code === 0) return { ok: true };
    const detail = result.stderr.trim().split('\n').slice(-5).join(' ').slice(0, 600);
    const hint = restoreErrorHint(result.stderr);
    return {
      ok: false,
      intact: false,
      error: tr(
        `${hint ? `${hint} ` : ''}Error: ${detail}`,
        `${hint ? `${hint} ` : ''}Error: ${detail}`,
      ),
    };
  } catch (error) {
    // Si es Postgres quien dice que no ha podido vaciarla, no ha cambiado nada (va en una transacción). Con
    // cualquier otro error (se cortó la conexión con Docker) no se sabe.
    const intact = !wiped && error instanceof ManagedDbError;
    return {
      ok: false,
      intact,
      error: tr(`Error: ${describeError(error)}`, `Error: ${describeError(error)}`),
    };
  } finally {
    await removeList(deps, container, list);
  }
}

// No se puede cerrar todavía: falta volver a la copia previa (la BD está vacía o a medias) o anotar cómo acabó esa
// copia.
class StillPendingError extends Error {}

// Vuelve a cargar la copia previa de una restauración o importación que falló o se interrumpió: la BD queda
// como estaba antes. Si no puede, lanza el error: suele ser pasajero (Docker o esta BD se están reiniciando, a
// veces por la propia carga) y db-recovery.ts lo repite.
export async function reloadPrevious(
  deps: BackupDeps,
  projectId: string,
  backupId: string,
): Promise<string> {
  const container = managedDbContainerName(projectId);
  await waitDbReady(deps.docker, container);
  const file = safeFile(deps.backup.backupsDir, backupId);
  const list = await restoreList(deps, container, file);
  const result = await wipeAndLoad(deps, container, file, list);
  if (!result.ok) throw new Error(result.error);
  return tr(
    'La base de datos se ha dejado como estaba (copia previa recuperada).',
    'The database has been left as it was (previous backup recovered).',
  );
}

// Reemplaza el contenido de la BD con un dump. Antes: copia automática. Si falla: se recupera esa copia.
async function replaceWith(
  deps: BackupDeps,
  projectId: string,
  file: string,
  preKind: 'pre_restore' | 'pre_import',
): Promise<void> {
  const container = managedDbContainerName(projectId);
  const name = await projectName(deps.db, projectId);
  // La otra mitad de assertDbNotBeingReplaced (runtime.ts).
  const [starting] = await deps.db
    .select({ id: deployment.id })
    .from(deployment)
    .where(and(eq(deployment.projectId, projectId), eq(deployment.status, 'starting')));
  if (starting) {
    throw new ManagedDbError(
      tr(
        'Hay un despliegue en curso, que puede estar usando la base de datos: no se ha tocado nada. Repítelo cuando termine.',
        'There is a deploy in progress that may be using the database: nothing was touched. Try again when it finishes.',
      ),
    );
  }
  const pre = await createBackup(
    deps,
    { projectId, ownerProjectId: projectId, projectName: name },
    preKind,
  ).catch((error: unknown) => {
    throw new StillPendingError(
      tr(
        `No se pudo hacer la copia previa (${describeError(error)}).`,
        `The safety backup could not be made (${describeError(error)}).`,
      ),
    );
  });
  if (!pre.ok) {
    throw new ManagedDbError(
      tr(
        `No se hizo la copia previa, así que no se ha tocado nada: ${pre.error}`,
        `The safety backup was not made, so nothing was touched: ${pre.error}`,
      ),
    );
  }
  // La lista del dump se prepara ANTES de vaciar la BD: si falla (o se agota su plazo), no se ha tocado nada.
  const list = await restoreList(deps, container, file);
  // Desde aquí la BD puede quedar vacía: antes se apunta qué copia la recupera (ver db-recovery.ts).
  await deps.db
    .update(managedDatabase)
    .set({ undoBackupId: pre.id })
    .where(eq(managedDatabase.projectId, projectId));
  const result = await wipeAndLoad(deps, container, file, list);
  if (result.ok) return;
  const cause = result.error.replace(/[.;]?$/, '.');
  if (result.intact)
    throw new ManagedDbError(
      tr(`${cause} La base de datos sigue como estaba.`, `${cause} The database is as it was.`),
    );
  const state = await reloadPrevious(deps, projectId, pre.id).catch((error: unknown) => {
    deps.log?.(
      tr(
        `no se pudo volver a la copia previa ${pre.id}: ${describeError(error)}`,
        `could not go back to the previous backup ${pre.id}: ${describeError(error)}`,
      ),
    );
    throw new StillPendingError(
      tr(
        `${cause} Se intenta volver a la copia previa.`,
        `${cause} Trying to go back to the previous backup.`,
      ),
    );
  });
  throw new ManagedDbError(`${cause} ${state}`);
}

// Una restauración o importación que no ha salido bien. Si le falta algo (StillPendingError) NO se cierra: la BD
// sigue ocupada, con el motivo a la vista, y la vuelta periódica de db-recovery.ts lo termina.
async function replaceFailed(
  db: Db,
  projectId: string,
  name: string,
  operation: 'restore' | 'import',
  error: unknown,
): Promise<string> {
  const message = describeError(error);
  const verb = operation === 'restore' ? 'restaurar' : 'importar';
  const shown = {
    error: tr(`No se pudo ${verb}: ${message}`, `Could not ${verb}: ${message}`).slice(0, 1000),
  };
  if (error instanceof StillPendingError) {
    const row = db.update(managedDatabase).set(shown);
    await row.where(eq(managedDatabase.projectId, projectId)).catch(() => {});
    throw error;
  }
  await endOperation(db, projectId, shown);
  await recordDbEvent(db, projectId, name, `${operation}_failed`, message.slice(0, 1000));
  return `failed: ${message}`;
}

// Job `db-restore`: restaurar una copia de ESTE proyecto (la API ya pidió la confirmación por nombre).
export async function restoreBackup(deps: BackupDeps, projectId: string, backupId: string) {
  const { db } = deps;
  const name = await projectName(db, projectId);
  let detail: string;
  try {
    const [backup] = await db.select().from(databaseBackup).where(eq(databaseBackup.id, backupId));
    if (!backup || backup.projectId !== projectId || backup.status !== 'ok') {
      throw new ManagedDbError(
        tr(
          'La copia no existe, no es de este proyecto o no está completa',
          'The backup does not exist, does not belong to this project or is not complete',
        ),
      );
    }
    const file = safeFile(deps.backup.backupsDir, backupId);
    // Integridad: el fichero es el mismo que se guardó.
    if (backup.sha256 && (await sha256(file)) !== backup.sha256) {
      throw new ManagedDbError(
        tr(
          'El fichero de la copia ha cambiado desde que se hizo (sha256 distinto): no se restaura',
          'The backup file has changed since it was made (different sha256): it is not restored',
        ),
      );
    }
    await replaceWith(deps, projectId, file, 'pre_restore');
    await endOperation(db, projectId, { error: null, dataLostAt: null });
    detail = tr(
      `Copia del ${backup.createdAt.toISOString()}`,
      `Backup from ${backup.createdAt.toISOString()}`,
    );
  } catch (error) {
    return await replaceFailed(db, projectId, name, 'restore', error);
  }
  // Ya está restaurada: si no se puede anotar en el historial, eso no la convierte en fallida.
  await recordDbEvent(db, projectId, name, 'restored', detail);
  return 'restored';
}

// Versiones del dump, leídas por Postgres (pg_restore --list).
async function inspectDump(deps: BackupDeps, container: string, file: string) {
  let list;
  try {
    list = await execIn(deps.docker, container, ['pg_restore', '--list'], {
      timeoutMs: restoreListTimeoutMs((await stat(file)).size),
      stdin: await readFrom(file),
    });
  } catch (error) {
    if (error instanceof ExecTimeoutError) {
      throw new ManagedDbError(
        tr(
          `No se pudo leer el índice del dump: ${error.message}; no se ha tocado la BD`,
          `Could not read the dump index: ${error.message}; the database was not touched`,
        ),
      );
    }
    throw error;
  }
  if (list.code === 0) return dumpVersions(list.stdout);
  if (/unsupported version/i.test(list.stderr)) {
    throw new ManagedDbError(
      tr(
        `El dump lo generó un pg_dump más nuevo que PostgreSQL ${MANAGED_DB_MAJOR} y no se puede leer. `,
        `The dump was generated by a pg_dump newer than PostgreSQL ${MANAGED_DB_MAJOR} and cannot be read. `,
      ) +
        tr(
          `Genera el dump con pg_dump ${MANAGED_DB_MAJOR} (o anterior) desde la BD de origen.`,
          `Generate the dump with pg_dump ${MANAGED_DB_MAJOR} (or older) from the source database.`,
        ),
    );
  }
  if (/text format dump/i.test(list.stderr)) {
    throw new ManagedDbError(
      tr(
        `El fichero es un dump en SQL plano. ${DUMP_FORMAT_ADVICE}`,
        `The file is a plain SQL dump. ${DUMP_FORMAT_ADVICE}`,
      ),
    );
  }
  throw new ManagedDbError(
    tr(
      `El fichero no es un dump válido: ${list.stderr.trim().slice(0, 300)}`,
      `The file is not a valid dump: ${list.stderr.trim().slice(0, 300)}`,
    ),
  );
}

// Job `db-import`: importar un dump subido por el panel (REEMPLAZA el contenido, con copia previa).
export async function importDump(deps: BackupDeps, projectId: string, importId: string) {
  const { db } = deps;
  const name = await projectName(db, projectId);
  const file = safeFile(deps.backup.importsDir, importId);
  let detail: string;
  try {
    const container = managedDbContainerName(projectId);
    const versions = await inspectDump(deps, container, file);
    const issue = dumpVersionIssue(versions);
    if (issue) throw new ManagedDbError(issue);
    await replaceWith(deps, projectId, file, 'pre_import');
    await endOperation(db, projectId, { error: null, dataLostAt: null });
    detail = tr(
      `Dump de ${versions.from ? `PostgreSQL ${versions.from}` : tr('versión desconocida', 'unknown version')}`,
      `Dump of ${versions.from ? `PostgreSQL ${versions.from}` : tr('versión desconocida', 'unknown version')}`,
    );
  } catch (error) {
    return await replaceFailed(db, projectId, name, 'import', error);
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
  await recordDbEvent(db, projectId, name, 'imported', detail);
  return 'imported';
}

// ── Actualización de versión MENOR ───────────────────────────────────────────

// Job `db-upgrade`: recrea el contenedor con la imagen actual DE SU TIPO (Fase 9d) sobre el mismo volumen,
// con copia previa. Solo dentro de la misma versión mayor (el formato de los datos no cambia); la mayor se
// hace con copia + BD nueva + importación (documentado).
export async function upgradeMinor(deps: BackupDeps, projectId: string) {
  const { db, docker } = deps;
  const name = await projectName(db, projectId);
  const row = await loadManagedDb(db, projectId);
  let result = 'upgraded';
  try {
    if (!row)
      throw new ManagedDbError(tr('El proyecto no tiene BD', 'The project has no database'));
    // Siempre dentro del mismo tipo: una BD pgvector nunca pasa a la imagen sin pgvector, ni al revés.
    const flavor = MANAGED_DB_FLAVORS[row.flavor];
    const target = flavor.image;
    if (row.image === target) {
      await endOperation(db, projectId);
      return 'up-to-date';
    }
    if (flavorImageMajor(row.flavor, row.image) !== flavor.major) {
      throw new ManagedDbError(
        tr(
          'Pasar a otra versión MAYOR de PostgreSQL no se hace solo: descarga una copia, borra la base de datos, créala de nuevo e importa la copia',
          'Moving to another MAJOR version of PostgreSQL is not automatic: download a backup, delete the database, create it again and import the backup',
        ),
      );
    }
    const pre = await createBackup(
      deps,
      { projectId, ownerProjectId: projectId, projectName: name },
      'pre_upgrade',
    );
    if (!pre.ok)
      throw new ManagedDbError(
        tr(
          `No se hizo la copia previa, así que no se actualiza: ${pre.error}`,
          `The safety backup was not made, so it is not upgraded: ${pre.error}`,
        ),
      );
    const container = managedDbContainerName(projectId);
    const recreate = async (image: string) => {
      await removeOwnedContainer(docker, { name: container, role: 'db', projectId }, 30);
      await ensureDbContainer(deps, row, image);
      await waitDbReady(docker, container);
      return serverVersion(docker, container);
    };
    let version: string;
    try {
      version = await recreate(target);
      // pgvector: la extensión pasa a la versión que trae la imagen nueva (la app no puede hacerlo).
      await ensureFlavorExtensions(docker, container, row.flavor, { update: true });
    } catch (error) {
      // Vuelta atrás: la imagen anterior sobre el mismo volumen.
      await recreate(row.image).catch(() => {});
      throw error;
    }
    if (pgMajor(version) !== flavor.major)
      throw new ManagedDbError(
        tr(`Versión inesperada: ${version}`, `Unexpected version: ${version}`),
      );
    await db
      .update(managedDatabase)
      .set({ image: target, pgVersion: version, error: null })
      .where(eq(managedDatabase.projectId, projectId));
    await recordDbEvent(db, projectId, name, 'upgraded', `${row.pgVersion ?? '?'} → ${version}`);
  } catch (error) {
    const message = describeError(error);
    await db
      .update(managedDatabase)
      .set({
        error: tr(`No se pudo actualizar: ${message}`, `Could not upgrade: ${message}`).slice(
          0,
          1000,
        ),
      })
      .where(eq(managedDatabase.projectId, projectId));
    await recordDbEvent(db, projectId, name, 'upgrade_failed', message.slice(0, 1000));
    result = `failed: ${message}`;
  }
  await endOperation(db, projectId);
  return result;
}

// ── Programadas y retención ──────────────────────────────────────────────────

// BD que llevan más de un día sin su copia diaria: el servidor estaba apagado a las 03:00, la BD estaba ocupada, la
// copia falló... El margen de 25 h deja terminar la de hoy antes de darla por perdida.
export async function projectsMissingBackup(db: Db): Promise<string[]> {
  const limit = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const rows = await db
    .select({ projectId: managedDatabase.projectId })
    .from(managedDatabase)
    .where(
      and(
        eq(managedDatabase.status, 'ready'),
        lt(managedDatabase.createdAt, limit),
        notExists(
          db
            .select({ id: databaseBackup.id })
            .from(databaseBackup)
            .where(
              and(
                eq(databaseBackup.projectId, managedDatabase.projectId),
                eq(databaseBackup.kind, 'scheduled'),
                eq(databaseBackup.status, 'ok'),
                gte(databaseBackup.createdAt, limit),
              ),
            ),
        ),
      ),
    );
  return rows.map((row) => row.projectId);
}

// Job `db-backup-all` (cada día a las 03:00, hora de Madrid): una copia de cada BD lista y sin operación. Con
// onlyMissing, solo las que se han quedado sin la suya (lo encola el repaso de cada hora).
export async function backupAll(
  deps: BackupDeps & {
    locks: { tryRun<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> };
  },
  { onlyMissing = false }: { onlyMissing?: boolean } = {},
) {
  const missing = onlyMissing ? new Set(await projectsMissingBackup(deps.db)) : null;
  const rows = (
    await deps.db.select().from(managedDatabase).where(eq(managedDatabase.status, 'ready'))
  ).filter((row) => !missing || missing.has(row.projectId));
  let ok = 0;
  let failed = 0;
  let skipped = 0;
  for (const row of rows) {
    const result = await deps.locks.tryRun(row.projectId, async () => {
      const [fresh] = await deps.db
        .update(managedDatabase)
        .set({ operation: 'backup' })
        .where(and(eq(managedDatabase.projectId, row.projectId), isNull(managedDatabase.operation)))
        .returning({ id: managedDatabase.projectId });
      if (!fresh) return 'busy';
      const name = await projectName(deps.db, row.projectId);
      const backup = await createBackup(
        deps,
        { projectId: row.projectId, ownerProjectId: row.projectId, projectName: name },
        'scheduled',
      );
      await endOperation(deps.db, row.projectId);
      return backup.ok ? 'ok' : 'failed';
    });
    if (result === 'ok') ok++;
    else if (result === 'failed') failed++;
    else skipped++;
  }
  const purged = await applyRetention(deps);
  return tr(
    `copias programadas: ${ok} ok, ${failed} fallidas, ${skipped} saltadas (ocupadas); ${purged} borradas por retención`,
    `scheduled backups: ${ok} ok, ${failed} failed, ${skipped} skipped (busy); ${purged} removed by retention`,
  );
}

// Retención (D4). Nunca borra copias manuales vigentes (sin caducidad) ni copias en curso.
export async function applyRetention(deps: BackupDeps): Promise<number> {
  const { db } = deps;
  const doomed = new Set<string>();
  // Las de un proyecto borrado dejan de seguir sus reglas: se quedan 30 días más, como dice el panel.
  await db
    .update(databaseBackup)
    .set({ expiresAt: expiresAt('final') })
    .where(and(isNull(databaseBackup.projectId), isNull(databaseBackup.expiresAt)));
  // 1. Caducadas (previas a 7 días, finales a 30 días, y las que el panel marcó para borrar).
  for (const row of await db
    .select({ id: databaseBackup.id })
    .from(databaseBackup)
    .where(and(isNotNull(databaseBackup.expiresAt), lt(databaseBackup.expiresAt, new Date())))) {
    doomed.add(row.id);
  }
  // 2. Programadas: solo las N últimas correctas por proyecto. Si los datos se perdieron y aún no se ha
  //    restaurado, las anteriores a la pérdida ni cuentan ni se retiran: las nuevas son de una BD vacía.
  const scheduled = await db
    .select({
      id: databaseBackup.id,
      projectId: databaseBackup.projectId,
      createdAt: databaseBackup.createdAt,
      dataLostAt: managedDatabase.dataLostAt,
    })
    .from(databaseBackup)
    .leftJoin(managedDatabase, eq(managedDatabase.projectId, databaseBackup.projectId))
    .where(
      and(
        isNotNull(databaseBackup.projectId),
        eq(databaseBackup.kind, 'scheduled'),
        eq(databaseBackup.status, 'ok'),
      ),
    )
    .orderBy(asc(databaseBackup.projectId), desc(databaseBackup.createdAt));
  const seen = new Map<string, number>();
  for (const row of scheduled) {
    if (row.dataLostAt && row.createdAt < row.dataLostAt) continue;
    const key = row.projectId!;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    if (n > BACKUP_RETENTION.scheduledKeep) doomed.add(row.id);
  }
  // 3. Fallidas de hace más de 7 días (no tienen fichero).
  for (const row of await db
    .select({ id: databaseBackup.id })
    .from(databaseBackup)
    .where(
      and(
        eq(databaseBackup.status, 'failed'),
        lt(databaseBackup.createdAt, new Date(Date.now() - BACKUP_RETENTION.preDays * 86_400_000)),
      ),
    )) {
    doomed.add(row.id);
  }
  // La copia que deshace una operación en curso no se toca, aunque se haya pedido borrarla.
  for (const row of await db.select({ id: managedDatabase.undoBackupId }).from(managedDatabase)) {
    if (row.id) doomed.delete(row.id);
  }
  for (const id of doomed) {
    await rm(safeFile(deps.backup.backupsDir, id), { force: true });
    await db
      .delete(databaseBackup)
      .where(and(eq(databaseBackup.id, id), sql`${databaseBackup.status} <> 'running'`));
  }
  return doomed.size;
}
