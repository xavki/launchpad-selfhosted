import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, rm, stat, statfs } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { and, asc, desc, eq, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import { databaseBackup, managedDatabase, project, type Db } from '@launchpad/db';
import {
  BACKUP_RETENTION,
  dumpVersionIssue,
  dumpVersions,
  managedDbContainerName,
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

// Copias de seguridad, restauración, importación y actualización menor de la BD gestionada (Fase 7b).
//
// - Copia: pg_dump -Fc como el rol de la app, por `docker exec`, a <BACKUPS_DIR>/<id>.dump (0600). Se
//   comprueba SIEMPRE con pg_restore --list (cabecera e índice legibles) y se guarda su tamaño y sha256.
//   Si algo falla, la copia queda `failed` (nunca `ok`) y se avisa.
// - Restaurar e importar REEMPLAZAN el contenido: antes, una copia automática; luego se vacía la BD
//   (DROP OWNED BY app, como superusuario) y se carga el dump COMO EL ROL DE LA APP, sin superusuario y en
//   una sola transacción. Si falla, se vuelve a cargar la copia previa.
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
  if (!UUID_REGEX.test(id)) throw new ManagedDbError('Identificador de fichero inválido');
  const base = resolve(dir);
  const path = resolve(base, `${id}.dump`);
  if (!path.startsWith(base + sep)) throw new ManagedDbError('Ruta fuera del directorio');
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
  let id = backupId;
  if (id) {
    await db.update(databaseBackup).set({ status: 'running' }).where(eq(databaseBackup.id, id));
  } else {
    const [row] = await db
      .insert(databaseBackup)
      .values({
        projectId: target.ownerProjectId,
        projectName: target.projectName,
        kind,
        status: 'running',
      })
      .returning({ id: databaseBackup.id });
    id = row!.id;
  }
  const file = safeFile(deps.backup.backupsDir, id);
  try {
    await mkdir(deps.backup.backupsDir, { recursive: true, mode: 0o700 });
    const info = await inspectContainer(docker, container);
    if (!info?.State.Running) throw new ManagedDbError('La base de datos no está en marcha');
    // Espacio: al menos el doble del tamaño de la BD libre en el disco de las copias.
    const size = Number(
      await psqlAdmin(docker, container, `SELECT pg_database_size('${MANAGED_DB_NAME}');`),
    );
    const fs = await statfs(deps.backup.backupsDir);
    const free = Number(fs.bavail) * Number(fs.bsize);
    if (free < size * 2) {
      throw new ManagedDbError(
        `No hay espacio para la copia: libres ${Math.round(free / 1e6)} MB, hacen falta ${Math.round((size * 2) / 1e6)} MB`,
      );
    }
    const out = createWriteStream(file, { mode: 0o600 });
    const finished = new Promise<void>((resolveFinish, reject) => {
      out.on('finish', resolveFinish);
      out.on('error', reject);
    });
    const dump = await execIn(
      docker,
      container,
      ['pg_dump', '-U', MANAGED_DB_USER, '-d', MANAGED_DB_NAME, '-Fc', '--no-owner', '--no-acl'],
      { stdout: out },
    );
    out.end();
    await finished;
    if (dump.code !== 0) {
      throw new ManagedDbError(
        `pg_dump falló (código ${dump.code}): ${dump.stderr.trim().slice(0, 500)}`,
      );
    }
    await deps.hooks?.afterDump?.(file);
    // Comprobación: el fichero es un archivo de pg_dump legible (cabecera e índice).
    // Con plazo propio (como toda lectura del índice): nunca se queda colgada en silencio.
    const list = await execIn(docker, container, ['pg_restore', '--list'], {
      stdin: createReadStream(file),
      timeoutMs: restoreListTimeoutMs((await stat(file)).size),
    });
    if (list.code !== 0) {
      throw new ManagedDbError(
        `La copia no se puede leer con pg_restore: ${list.stderr.trim().slice(0, 300)}`,
      );
    }
    const versions = /Dumped from database version:\s+([\d.]+)/.exec(list.stdout);
    const sizeBytes = (await stat(file)).size;
    await db
      .update(databaseBackup)
      .set({
        status: 'ok',
        sizeBytes,
        sha256: await sha256(file),
        pgVersion: versions?.[1] ?? null,
        error: null,
        finishedAt: new Date(),
        expiresAt: expiresAt(kind),
      })
      .where(eq(databaseBackup.id, id));
    return { id, ok: true, error: null };
  } catch (error) {
    const message =
      error instanceof ManagedDbError ? error.message : `Error en la copia: ${String(error)}`;
    await rm(file, { force: true }).catch(() => {});
    await db
      .update(databaseBackup)
      .set({ status: 'failed', error: message.slice(0, 1000), finishedAt: new Date() })
      .where(eq(databaseBackup.id, id));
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
      message: `Copia de seguridad (${kind}) de ${target.projectName} fallida: ${message}`,
    });
    return { id, ok: false, error: message };
  }
}

async function projectName(db: Db, projectId: string): Promise<string> {
  const [row] = await db
    .select({ name: project.name })
    .from(project)
    .where(eq(project.id, projectId));
  return row?.name ?? projectId.slice(0, 8);
}

async function setOperation(
  db: Db,
  projectId: string,
  operation: 'backup' | 'restore' | 'import' | 'upgrade' | null,
) {
  await db
    .update(managedDatabase)
    .set({ operation })
    .where(eq(managedDatabase.projectId, projectId));
}

// Job `db-backup` (copia manual encolada por la API, que ya marcó la operación).
export async function manualBackup(deps: BackupDeps, projectId: string, backupId: string) {
  const name = await projectName(deps.db, projectId);
  try {
    const result = await createBackup(
      deps,
      { projectId, ownerProjectId: projectId, projectName: name },
      'manual',
      backupId,
    );
    return result.ok ? 'ok' : `failed: ${result.error}`;
  } finally {
    await setOperation(deps.db, projectId, null);
  }
}

// ── Cargar un dump (restaurar o importar) ────────────────────────────────────

// Vacía la BD: todo lo que pertenece al rol de la app (tablas, secuencias, esquemas...).
async function wipe(deps: BackupDeps, container: string) {
  await psqlAdmin(
    deps.docker,
    container,
    [
      `DROP OWNED BY ${MANAGED_DB_USER} CASCADE;`,
      // El esquema public es del dueño de la BD (pg_database_owner): por si un dump lo había borrado.
      'CREATE SCHEMA IF NOT EXISTS public AUTHORIZATION pg_database_owner;',
      'GRANT USAGE ON SCHEMA public TO PUBLIC;',
      '',
    ].join('\n'),
    MANAGED_DB_NAME,
  );
}

// Fase 9d: los comentarios de las extensiones (COMMENT ON EXTENSION) no se cargan. Solo el dueño de la
// extensión puede ponerlos, y `vector` (pgvector) la crea el superusuario: el rol de la app no puede, y con
// --exit-on-error la restauración entera fallaría (también la de la copia previa). Son solo texto descriptivo.
export const EXTENSION_COMMENT_ENTRY = / COMMENT - EXTENSION /;
export const EXTENSION_COMMENT_SQL = /^COMMENT ON EXTENSION /;

// Quita las líneas `COMMENT ON EXTENSION ...;` de un dump en SQL plano (pg_dump las escribe en una línea).
export function dropExtensionComments(): Transform {
  let rest = '';
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      const text = rest + chunk.toString('utf8');
      const lines = text.split('\n');
      rest = lines.pop() ?? '';
      done(
        null,
        lines
          .filter((line) => !EXTENSION_COMMENT_SQL.test(line))
          .map((l) => `${l}\n`)
          .join(''),
      );
    },
    flush(done) {
      done(null, EXTENSION_COMMENT_SQL.test(rest) ? '' : rest);
    },
  });
}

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
      { stdin: createReadStream(file), timeoutMs: limit },
    );
  } catch (error) {
    await execIn(deps.docker, container, ['rm', '-f', raw]).catch(() => {});
    if (error instanceof ExecTimeoutError) {
      throw new ManagedDbError(
        `No se pudo leer el índice del dump: ${error.message}; no se ha tocado la BD`,
      );
    }
    throw error;
  }
  if (result.code !== 0) {
    await execIn(deps.docker, container, ['rm', '-f', raw]).catch(() => {});
    throw new ManagedDbError(
      `No se pudo leer el índice del dump: ${result.stderr.trim().slice(0, 300)}`,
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
      `No se pudo preparar la lista de restauración: ${filtered.stderr.trim()}`,
    );
  }
  return list;
}

async function removeList(deps: Pick<BackupDeps, 'docker'>, container: string, list: string) {
  await execIn(deps.docker, container, ['rm', '-f', list]).catch(() => {});
}

// Carga un fichero en la BD como el rol de la app, en una sola transacción. Un dump custom se carga con
// su lista de restauración (restoreList), calculada ANTES de vaciar la BD.
async function load(
  deps: BackupDeps,
  container: string,
  file: string,
  format: 'custom' | 'plain',
  list: string | null,
) {
  if (format === 'custom') {
    if (!list) throw new ManagedDbError('Falta la lista de restauración del dump');
    try {
      return await execIn(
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
        { stdin: createReadStream(file) },
      );
    } finally {
      await removeList(deps, container, list);
    }
  }
  const cmd = [
    'psql',
    '-X',
    '-q',
    '-v',
    'ON_ERROR_STOP=1',
    '--single-transaction',
    '-U',
    MANAGED_DB_USER,
    '-d',
    MANAGED_DB_NAME,
  ];
  return execIn(deps.docker, container, cmd, {
    stdin: createReadStream(file).pipe(dropExtensionComments()),
  });
}

// Reemplaza el contenido de la BD con un fichero. Antes: copia automática. Si falla: se recupera esa copia.
async function replaceWith(
  deps: BackupDeps,
  projectId: string,
  file: string,
  format: 'custom' | 'plain',
  preKind: 'pre_restore' | 'pre_import',
): Promise<{ ok: boolean; error: string | null }> {
  const container = managedDbContainerName(projectId);
  const name = await projectName(deps.db, projectId);
  const pre = await createBackup(
    deps,
    { projectId, ownerProjectId: projectId, projectName: name },
    preKind,
  );
  if (!pre.ok) {
    return {
      ok: false,
      error: `No se hizo la copia previa, así que no se ha tocado nada: ${pre.error}`,
    };
  }
  // La lista del dump se prepara ANTES de vaciar la BD: si falla (o se agota su plazo), no se ha tocado nada.
  const list = format === 'custom' ? await restoreList(deps, container, file) : null;
  await wipe(deps, container);
  const result = await load(deps, container, file, format, list);
  if (result.code === 0) return { ok: true, error: null };

  const detail = result.stderr.trim().split('\n').slice(-5).join(' ').slice(0, 600);
  const hint = restoreErrorHint(result.stderr);
  // Recuperación: vuelve a cargar la copia previa (la BD queda como estaba antes).
  let recovered: boolean;
  try {
    const preFile = safeFile(deps.backup.backupsDir, pre.id);
    const preList = await restoreList(deps, container, preFile);
    await wipe(deps, container);
    recovered = (await load(deps, container, preFile, 'custom', preList)).code === 0;
  } catch {
    recovered = false;
  }
  const state = recovered
    ? 'La base de datos se ha dejado como estaba (copia previa recuperada).'
    : `ATENCIÓN: no se pudo recuperar la copia previa automáticamente; está en la lista de copias (${pre.id.slice(0, 8)}).`;
  return { ok: false, error: `${hint ? `${hint} ` : ''}Error: ${detail} ${state}` };
}

// Job `db-restore`: restaurar una copia de ESTE proyecto (la API ya pidió la confirmación por nombre).
export async function restoreBackup(deps: BackupDeps, projectId: string, backupId: string) {
  const { db } = deps;
  const name = await projectName(db, projectId);
  try {
    const [backup] = await db.select().from(databaseBackup).where(eq(databaseBackup.id, backupId));
    if (!backup || backup.projectId !== projectId || backup.status !== 'ok') {
      throw new ManagedDbError('La copia no existe, no es de este proyecto o no está completa');
    }
    const file = safeFile(deps.backup.backupsDir, backupId);
    // Integridad: el fichero es el mismo que se guardó.
    if (backup.sha256 && (await sha256(file)) !== backup.sha256) {
      throw new ManagedDbError(
        'El fichero de la copia ha cambiado desde que se hizo (sha256 distinto): no se restaura',
      );
    }
    const result = await replaceWith(deps, projectId, file, 'custom', 'pre_restore');
    if (!result.ok) throw new ManagedDbError(result.error ?? 'Error al restaurar');
    await db
      .update(managedDatabase)
      .set({ error: null })
      .where(eq(managedDatabase.projectId, projectId));
    await recordDbEvent(
      db,
      projectId,
      name,
      'restored',
      `Copia del ${backup.createdAt.toISOString()}`,
    );
    return 'restored';
  } catch (error) {
    const message = error instanceof ManagedDbError ? error.message : String(error);
    await db
      .update(managedDatabase)
      .set({ error: `No se pudo restaurar: ${message}`.slice(0, 1000) })
      .where(eq(managedDatabase.projectId, projectId));
    await recordDbEvent(db, projectId, name, 'restore_failed', message.slice(0, 1000));
    return `failed: ${message}`;
  } finally {
    await setOperation(db, projectId, null);
  }
}

// Versiones del dump, leídas por Postgres (custom: pg_restore --list) o de sus comentarios (SQL plano).
async function inspectDump(
  deps: BackupDeps,
  container: string,
  file: string,
  format: 'custom' | 'plain',
) {
  if (format === 'custom') {
    const limit = restoreListTimeoutMs((await stat(file)).size);
    let list;
    try {
      list = await execIn(deps.docker, container, ['pg_restore', '--list'], {
        stdin: createReadStream(file),
        timeoutMs: limit,
      });
    } catch (error) {
      if (error instanceof ExecTimeoutError) {
        throw new ManagedDbError(
          `No se pudo leer el índice del dump: ${error.message}; no se ha tocado la BD`,
        );
      }
      throw error;
    }
    if (list.code !== 0) {
      if (/unsupported version/i.test(list.stderr)) {
        throw new ManagedDbError(
          `El dump lo generó un pg_dump más nuevo que PostgreSQL ${MANAGED_DB_MAJOR} y no se puede leer. ` +
            `Genera el dump con pg_dump ${MANAGED_DB_MAJOR} (o anterior) desde la BD de origen.`,
        );
      }
      throw new ManagedDbError(
        `El fichero no es un dump válido: ${list.stderr.trim().slice(0, 300)}`,
      );
    }
    return dumpVersions(list.stdout);
  }
  const handle = await open(file, 'r');
  try {
    const buf = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return dumpVersions(buf.subarray(0, bytesRead).toString('utf8'));
  } finally {
    await handle.close();
  }
}

// Job `db-import`: importar un dump subido por el panel (REEMPLAZA el contenido, con copia previa).
export async function importDump(
  deps: BackupDeps,
  projectId: string,
  importId: string,
  format: 'custom' | 'plain',
) {
  const { db } = deps;
  const name = await projectName(db, projectId);
  const file = safeFile(deps.backup.importsDir, importId);
  try {
    const container = managedDbContainerName(projectId);
    const versions = await inspectDump(deps, container, file, format);
    const issue = dumpVersionIssue(versions);
    if (issue) throw new ManagedDbError(issue);
    const result = await replaceWith(deps, projectId, file, format, 'pre_import');
    if (!result.ok) throw new ManagedDbError(result.error ?? 'Error al importar');
    await db
      .update(managedDatabase)
      .set({ error: null })
      .where(eq(managedDatabase.projectId, projectId));
    const from = versions.from ? `PostgreSQL ${versions.from}` : 'versión desconocida';
    await recordDbEvent(
      db,
      projectId,
      name,
      'imported',
      `Dump ${format === 'custom' ? '-Fc' : 'SQL'} (${from})`,
    );
    return 'imported';
  } catch (error) {
    const message = error instanceof ManagedDbError ? error.message : String(error);
    await db
      .update(managedDatabase)
      .set({ error: `No se pudo importar: ${message}`.slice(0, 1000) })
      .where(eq(managedDatabase.projectId, projectId));
    await recordDbEvent(db, projectId, name, 'import_failed', message.slice(0, 1000));
    return `failed: ${message}`;
  } finally {
    await rm(file, { force: true }).catch(() => {});
    await setOperation(db, projectId, null);
  }
}

// ── Actualización de versión MENOR ───────────────────────────────────────────

// Job `db-upgrade`: recrea el contenedor con la imagen actual DE SU TIPO (Fase 9d) sobre el mismo volumen,
// con copia previa. Solo dentro de la misma versión mayor (el formato de los datos no cambia); la mayor se
// hace con copia + BD nueva + importación (documentado).
export async function upgradeMinor(deps: BackupDeps, projectId: string) {
  const { db, docker } = deps;
  const name = await projectName(db, projectId);
  const row = await loadManagedDb(db, projectId);
  try {
    if (!row) throw new ManagedDbError('El proyecto no tiene BD');
    // Siempre dentro del mismo tipo: una BD pgvector nunca pasa a la imagen sin pgvector, ni al revés.
    const flavor = MANAGED_DB_FLAVORS[row.flavor];
    const target = flavor.image;
    if (row.image === target) return 'up-to-date';
    if (flavorImageMajor(row.flavor, row.image) !== flavor.major) {
      throw new ManagedDbError(
        'Cambio de versión MAYOR: no se hace automáticamente (ver docs/deploy.md)',
      );
    }
    const pre = await createBackup(
      deps,
      { projectId, ownerProjectId: projectId, projectName: name },
      'pre_upgrade',
    );
    if (!pre.ok)
      throw new ManagedDbError(`No se hizo la copia previa, así que no se actualiza: ${pre.error}`);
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
      throw new ManagedDbError(`Versión inesperada: ${version}`);
    await db
      .update(managedDatabase)
      .set({ image: target, pgVersion: version, error: null })
      .where(eq(managedDatabase.projectId, projectId));
    await recordDbEvent(db, projectId, name, 'upgraded', `${row.pgVersion ?? '?'} → ${version}`);
    return 'upgraded';
  } catch (error) {
    const message = error instanceof ManagedDbError ? error.message : String(error);
    await db
      .update(managedDatabase)
      .set({ error: `No se pudo actualizar: ${message}`.slice(0, 1000) })
      .where(eq(managedDatabase.projectId, projectId));
    await recordDbEvent(db, projectId, name, 'upgrade_failed', message.slice(0, 1000));
    return `failed: ${message}`;
  } finally {
    await setOperation(db, projectId, null);
  }
}

// ── Programadas y retención ──────────────────────────────────────────────────

// Job `db-backup-all` (cada día a las 03:00, hora de Madrid): una copia de cada BD lista y sin operación.
export async function backupAll(
  deps: BackupDeps & {
    locks: { tryRun<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> };
  },
) {
  const rows = await deps.db
    .select()
    .from(managedDatabase)
    .where(eq(managedDatabase.status, 'ready'));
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
      try {
        const name = await projectName(deps.db, row.projectId);
        const backup = await createBackup(
          deps,
          { projectId: row.projectId, ownerProjectId: row.projectId, projectName: name },
          'scheduled',
        );
        return backup.ok ? 'ok' : 'failed';
      } finally {
        await setOperation(deps.db, row.projectId, null);
      }
    });
    if (result === 'ok') ok++;
    else if (result === 'failed') failed++;
    else skipped++;
  }
  const purged = await applyRetention(deps);
  return `copias programadas: ${ok} ok, ${failed} fallidas, ${skipped} saltadas (ocupadas); ${purged} borradas por retención`;
}

// Retención (D4). Nunca borra copias manuales vigentes (sin caducidad) ni copias en curso.
export async function applyRetention(deps: BackupDeps): Promise<number> {
  const { db } = deps;
  const doomed = new Set<string>();
  // 1. Caducadas (previas a 7 días, finales a 30 días, y las que el panel marcó para borrar).
  for (const row of await db
    .select({ id: databaseBackup.id })
    .from(databaseBackup)
    .where(and(isNotNull(databaseBackup.expiresAt), lt(databaseBackup.expiresAt, new Date())))) {
    doomed.add(row.id);
  }
  // 2. Programadas: solo las N últimas correctas por proyecto.
  const scheduled = await db
    .select({ id: databaseBackup.id, projectId: databaseBackup.projectId })
    .from(databaseBackup)
    .where(and(eq(databaseBackup.kind, 'scheduled'), eq(databaseBackup.status, 'ok')))
    .orderBy(asc(databaseBackup.projectId), desc(databaseBackup.createdAt));
  const seen = new Map<string, number>();
  for (const row of scheduled) {
    const key = row.projectId ?? 'sin-proyecto';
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
  for (const id of doomed) {
    await rm(safeFile(deps.backup.backupsDir, id), { force: true });
    await db
      .delete(databaseBackup)
      .where(and(eq(databaseBackup.id, id), sql`${databaseBackup.status} <> 'running'`));
  }
  return doomed.size;
}
