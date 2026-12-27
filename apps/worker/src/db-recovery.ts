import { tr } from '@launchpad/shared';
import { rm } from 'node:fs/promises';
import type { Queue } from 'bullmq';
import { and, eq, gte, inArray, isNotNull, or, sql } from 'drizzle-orm';
import {
  databaseBackup,
  describeError,
  managedDatabase,
  project,
  type DatabaseBackupRow,
  type ManagedDatabaseRow,
} from '@launchpad/db';
import {
  managedDbContainerName,
  managedDbVolumeName,
  type BackupKind,
  type DbJobData,
} from '@launchpad/shared';
import { endOperation, reloadPrevious, safeFile } from './db-backup';
import { rotatePassword, type DbJobDeps } from './db-jobs';
import { dbVolumeExists, inspectContainer } from './docker-resources';
import {
  deleteManagedDb,
  ensureDbContainer,
  loadManagedDb,
  recordDbEvent,
  waitDbReady,
} from './managed-db';

// Operaciones de BD que se quedaron a medias: el worker murió, o no pudo escribir en Postgres al terminar.
// Sin esto la fila seguía ocupada para siempre y la API respondía 409 a todo.
//
// «A medias» = una operación (o una creación, o un borrado) que nadie va a terminar: no tiene job en la cola
// y el cerrojo de su proyecto está libre. Al arrancar, un job `active` es uno que se cortó (hay un solo
// worker y no se reintenta); en la vuelta periódica, `active` es el que este proceso está haciendo.
// Aquí acaba también una restauración que falló sin poder volver a la copia previa, y lo que terminó sin poder anotar
// su resultado.
//
// - copia: solo leía la BD. La copia queda fallida y sin fichero.
// - restaurar e importar: si ya se había empezado a vaciar la BD (undo_backup_id), se carga la copia previa.
// - actualizar: los datos están en el volumen; la reconciliación recrea el contenedor si falta.
// - rotar la contraseña: la nueva ya está guardada, así que se repite (es idempotente).
// - crear: queda fallida y el panel ofrece «Reintentar» (todavía no había datos).
// - borrar: si no se había retirado nada, la BD vuelve a estar lista; si ya se había empezado, se termina.

type DbQueue = Pick<Queue<DbJobData>, 'getJobs'>;
type Logger = (message: string) => void;

const PENDING = ['waiting', 'delayed', 'prioritized'] as const;
// En la vuelta periódica, margen para una operación que la API acaba de pedir y aún está encolando.
const RECENT_MS = 60_000;
const STOPPED = tr(
  'porque se detuvo el worker o la base de datos de Launchpad',
  "because the worker or Launchpad's database stopped",
);
// Intentos de volver a la copia previa antes de darla por perdida: uno por vuelta (cada minuto), y cada uno espera
// hasta 90 s a que la BD arranque. Lo que lo impide suele ser pasajero: Docker se está reiniciando, o Postgres repasa
// su registro tras un apagón. Se cuentan en memoria: si el worker se reinicia, vuelve a haber los mismos.
export const UNDO_ATTEMPTS = 5;
const failedUndos = new Map<string, number>();

// Copias que constan en marcha y se cortaron, también la final de un proyecto ya borrado (que no tiene fila de
// BD). Solo al arrancar y ANTES de aceptar trabajos: entonces no hay ninguna en marcha de verdad.
export async function failInterruptedBackups(deps: DbJobDeps): Promise<void> {
  const running = await deps.db
    .select()
    .from(databaseBackup)
    .where(eq(databaseBackup.status, 'running'));
  for (const copy of running) await failBackup(deps, copy);
}

export async function recoverDbOperations(
  deps: DbJobDeps,
  queue: DbQueue,
  log: Logger,
  { startup }: { startup: boolean },
): Promise<number> {
  const { db } = deps;
  const busy = await db
    .select({ projectId: managedDatabase.projectId })
    .from(managedDatabase)
    .where(
      or(
        isNotNull(managedDatabase.operation),
        inArray(managedDatabase.status, ['creating', 'deleting']),
      ),
    );
  const cut = startup ? await queue.getJobs(['active']) : [];

  let recovered = 0;
  for (const { projectId } of busy) {
    try {
      const done = await deps.locks.tryRun(projectId, async () => {
        // Se mira ahora, ya con el cerrojo: recuperar la anterior puede haber tardado minutos.
        const row = await loadManagedDb(db, projectId);
        if (!row || !(await isAbandoned(row, queue, startup))) return false;
        await recoverOne(deps, row, cut.find(jobOf(projectId))?.data, log);
        return true;
      });
      if (done) recovered++;
    } catch (error) {
      log(
        tr(
          `recuperación: BD de ${projectId}: error: ${describeError(error)}`,
          `recovery: database of ${projectId}: error: ${describeError(error)}`,
        ),
      );
    }
  }
  return recovered;
}

const jobOf = (projectId: string) => (job: { data: DbJobData }) =>
  'projectId' in job.data && job.data.projectId === projectId;

async function isAbandoned(row: ManagedDatabaseRow, queue: DbQueue, startup: boolean) {
  if (!row.operation && row.status !== 'creating' && row.status !== 'deleting') return false;
  if (!startup && row.updatedAt.getTime() > Date.now() - RECENT_MS) return false;
  const alive = await queue.getJobs(startup ? [...PENDING] : [...PENDING, 'active']);
  return !alive.some(jobOf(row.projectId));
}

// Deploys preparados por una rotación de contraseña que aún no se ha aplicado: todavía no tienen job, pero no
// están perdidos (el barrido de arranque los daría por fallidos).
export async function deploymentsWaitingForDb(queue: DbQueue): Promise<Set<string>> {
  const jobs = await queue.getJobs([...PENDING, 'active']);
  return new Set(
    jobs.flatMap(({ data }) =>
      data.kind === 'db-rotate' && data.deploymentId ? [data.deploymentId] : [],
    ),
  );
}

async function recoverOne(
  deps: DbJobDeps,
  row: ManagedDatabaseRow,
  job: DbJobData | undefined,
  log: Logger,
): Promise<void> {
  const { db } = deps;
  const { projectId } = row;
  const what = row.operation ?? row.status;
  const [proj] = await db
    .select({ name: project.name })
    .from(project)
    .where(eq(project.id, projectId));
  const name = proj?.name ?? projectId.slice(0, 8);

  // Una copia encolada cuyo job se perdió, o en marcha cuando se cortó (en la vuelta periódica).
  for (const copy of await db
    .select()
    .from(databaseBackup)
    .where(
      and(
        eq(databaseBackup.projectId, projectId),
        inArray(databaseBackup.status, ['queued', 'running']),
      ),
    )) {
    await failBackup(deps, copy);
  }

  switch (what) {
    case 'backup':
      await endOperation(db, projectId);
      break;
    case 'restore':
    case 'import': {
      // El dump subido no se va a usar: lo que se recupera es la copia previa.
      if (job?.kind === 'db-import') {
        await rm(safeFile(deps.backup.importsDir, job.importId), { force: true }).catch(() => {});
      }
      let state = tr(
        'No se había tocado la base de datos: sigue como estaba. Vuelve a intentarlo.',
        'The database had not been touched: it is as it was. Try again.',
      );
      if (row.undoBackupId) {
        state = await undo(deps, row, row.undoBackupId, log);
      } else if (await copySince(deps, row, what === 'restore' ? 'pre_restore' : 'pre_import')) {
        // Lo normal es que no se llegara a tocar, pero las versiones anteriores a la 1.0.0 no apuntaban qué
        // copia lo deshace: si era una de ellas, la BD puede haber quedado vacía.
        state = tr(
          'Comprueba los datos: si falta algo, restaura la copia previa, que está en la lista.',
          'Check the data: if anything is missing, restore the previous backup, which is in the list.',
        );
      }
      // Si falló antes de llegar aquí, ya consta por qué (la API lo vacía al pedirla).
      const reason =
        row.error ??
        tr(
          `La ${what === 'restore' ? 'restauración' : 'importación'} se interrumpió.`,
          `The ${what === 'restore' ? 'restore' : 'import'} was interrupted.`,
        );
      const error = `${reason} ${state}`;
      await endOperation(db, projectId, { error });
      await recordDbEvent(
        db,
        projectId,
        name,
        what === 'restore' ? 'restore_failed' : 'import_failed',
        error,
      );
      break;
    }
    case 'upgrade': {
      const error = tr(
        `La actualización se interrumpió ${STOPPED}. Los datos están intactos: pulsa «Actualizar» otra vez.`,
        `The upgrade was interrupted ${STOPPED}. The data is intact: press «Upgrade» again.`,
      );
      await endOperation(db, projectId, { error });
      await recordDbEvent(db, projectId, name, 'upgrade_failed', error);
      break;
    }
    case 'rotate':
      // Un solo intento: qué deploy espera a la rotación solo se sabe al arrancar, y repetirla es un botón del panel.
      // Si la BD no arranca, la rotación falla con su motivo y cierra la operación.
      await ensureDbContainer(deps, row)
        .then(() => waitDbReady(deps.docker, managedDbContainerName(projectId)))
        .catch((error: unknown) =>
          log(
            tr(
              `recuperación: la BD de ${name} no arranca: ${describeError(error)}`,
              `recovery: the database of ${name} does not start: ${describeError(error)}`,
            ),
          ),
        );
      await rotatePassword(deps, projectId, job?.kind === 'db-rotate' ? job.deploymentId : null);
      break;
    case 'creating': {
      const error = tr(
        `La creación se interrumpió ${STOPPED}. Pulsa «Reintentar creación».`,
        `The creation was interrupted ${STOPPED}. Press «Retry creation».`,
      );
      await db
        .update(managedDatabase)
        .set({ status: 'failed', error })
        .where(eq(managedDatabase.projectId, projectId));
      await recordDbEvent(db, projectId, name, 'create_failed', error);
      break;
    }
    case 'deleting':
      // Sin el job (se perdió la cola) no se sabe si se pidió copia final: se supone que sí.
      await recoverDelete(deps, row, name, job?.kind === 'db-delete' ? job : { finalBackup: true });
      break;
  }
  log(
    tr(
      `recuperación: BD de ${name}: «${what}» interrumpida, resuelta`,
      `recovery: database of ${name}: interrupted «${what}», resolved`,
    ),
  );
}

// Vuelve a la copia previa; antes arranca la BD, que puede estar parada o sin contenedor (el servidor se reinició a
// medias). Si no puede, lanza el error y la operación sigue pendiente para la vuelta siguiente. En el último intento la
// da por perdida: si no, la BD quedaría ocupada sin fin y nadie se enteraría.
async function undo(
  deps: DbJobDeps,
  row: ManagedDatabaseRow,
  backupId: string,
  log: Logger,
): Promise<string> {
  const { projectId } = row;
  let state: string;
  try {
    await ensureDbContainer(deps, row);
    state = await reloadPrevious(deps, projectId, backupId);
  } catch (error) {
    const failed = (failedUndos.get(projectId) ?? 0) + 1;
    failedUndos.set(projectId, failed);
    if (failed < UNDO_ATTEMPTS) throw error;
    log(
      tr(
        `recuperación: se da por perdida la BD de ${projectId}: ${describeError(error)}`,
        `recovery: giving up on the database of ${projectId}: ${describeError(error)}`,
      ),
    );
    state = await recordDataLoss(deps, projectId, backupId);
  }
  failedUndos.delete(projectId);
  return state;
}

// Los datos hay que recuperarlos a mano desde esa copia. Mientras tanto no se retira ninguna: esa deja de caducar y las
// diarias anteriores se quedan (applyRetention).
async function recordDataLoss(deps: DbJobDeps, projectId: string, backupId: string) {
  await deps.db.transaction(async (tx) => {
    await tx
      .update(managedDatabase)
      .set({ dataLostAt: sql`coalesce(${managedDatabase.dataLostAt}, now())` })
      .where(eq(managedDatabase.projectId, projectId));
    await tx.update(databaseBackup).set({ expiresAt: null }).where(eq(databaseBackup.id, backupId));
  });
  const state = tr(
    `ATENCIÓN: no se pudo recuperar la copia previa automáticamente; está en la lista de copias (${backupId.slice(0, 8)}).`,
    `WARNING: the previous backup could not be recovered automatically; it is in the list of backups (${backupId.slice(0, 8)}).`,
  );
  await deps.alerter?.notify({
    projectId,
    kind: 'db_down',
    message: tr(
      `La base de datos puede estar vacía o incompleta. ${state} Restáurala desde el panel.`,
      `The database may be empty or incomplete. ${state} Restore it from the dashboard.`,
    ),
  });
  return state;
}

// ¿Terminó la operación su copia de este tipo? (posterior a cuando se pidió)
async function copySince(
  { db }: DbJobDeps,
  { projectId, updatedAt }: ManagedDatabaseRow,
  kind: BackupKind,
): Promise<boolean> {
  const copies = await db
    .select({ id: databaseBackup.id })
    .from(databaseBackup)
    .where(
      and(
        eq(databaseBackup.projectId, projectId),
        eq(databaseBackup.kind, kind),
        eq(databaseBackup.status, 'ok'),
        gte(databaseBackup.createdAt, updatedAt),
      ),
    );
  return copies.length > 0;
}

// El contenedor es lo primero que retira un borrado, y solo después de la copia final (si se pidió). Si sigue
// ahí, o falta esa copia, no se borra nada y la BD vuelve a como estaba; si no, se termina el borrado.
async function recoverDelete(
  deps: DbJobDeps,
  row: ManagedDatabaseRow,
  name: string,
  { finalBackup, wasFailed }: { finalBackup: boolean; wasFailed?: boolean },
) {
  const { db, docker } = deps;
  const { projectId } = row;
  const container = await inspectContainer(docker, managedDbContainerName(projectId));
  const volume = await dbVolumeExists(docker, managedDbVolumeName(projectId));
  const missingCopy = finalBackup && !(await copySince(deps, row, 'final'));
  if (volume && (container || missingCopy)) {
    const error = tr(
      `El borrado se interrumpió ${STOPPED}: no se ha borrado nada. Vuelve a pedirlo.`,
      `The deletion was interrupted ${STOPPED}: nothing has been deleted. Request it again.`,
    );
    await db
      .update(managedDatabase)
      .set({ status: wasFailed ? 'failed' : 'ready', error })
      .where(eq(managedDatabase.projectId, projectId));
    await recordDbEvent(db, projectId, name, 'delete_failed', error);
    return;
  }
  await deleteManagedDb(deps, projectId);
}

async function failBackup(deps: DbJobDeps, copy: DatabaseBackupRow) {
  const { db } = deps;
  const error = tr(`La copia se interrumpió ${STOPPED}`, `The backup was interrupted ${STOPPED}`);
  await rm(safeFile(deps.backup.backupsDir, copy.id), { force: true }).catch(() => {});
  await db
    .update(databaseBackup)
    .set({ status: 'failed', error, finishedAt: new Date() })
    .where(eq(databaseBackup.id, copy.id));
  await recordDbEvent(db, copy.projectId, copy.projectName, 'backup_failed', error);
  await deps.alerter?.notify({
    projectId: copy.projectId,
    kind: 'backup_failed',
    message: tr(
      `Copia de seguridad (${copy.kind}) de ${copy.projectName}: ${error}.`,
      `Backup (${copy.kind}) of ${copy.projectName}: ${error}.`,
    ),
  });
}
