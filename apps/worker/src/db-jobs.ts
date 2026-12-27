import { tr } from '@launchpad/shared';
import { eq } from 'drizzle-orm';
import { deployment, describeError, managedDatabase, project } from '@launchpad/db';
import {
  dbJobDataSchema,
  managedDbContainerName,
  type DbJobData,
  type DbOperation,
} from '@launchpad/shared';
import {
  applyRetention,
  backupAll,
  createBackup,
  endOperation,
  importDump,
  manualBackup,
  restoreBackup,
  upgradeMinor,
  type BackupDeps,
} from './db-backup';
import type { KeyedLock } from './lock';
import {
  appPassword,
  createManagedDb,
  deleteManagedDb,
  ensureAppRole,
  loadManagedDb,
  recordDbEvent,
} from './managed-db';

// Despacho de la cola `db` (Fase 7). Un cerrojo POR PROYECTO: dos operaciones sobre la misma BD (o una
// operación y la limpieza o reconciliación de esa BD) nunca se pisan; proyectos distintos sí van a la vez.

export interface DbJobDeps extends BackupDeps {
  locks: KeyedLock;
  // Para «Rotar contraseña»: encola el deploy que recrea la app con la URL nueva.
  enqueue?: (deploymentId: string) => Promise<void>;
}

// Lo que la API deja marcado en la BD al pedir cada operación. Si la cola no contesta a tiempo, la API responde
// «no disponible» y lo quita: un trabajo que entre después ya no lo ha pedido nadie.
const REQUESTED_AS: Partial<Record<DbJobData['kind'], DbOperation>> = {
  'db-backup': 'backup',
  'db-rotate': 'rotate',
  'db-restore': 'restore',
  'db-import': 'import',
  'db-upgrade': 'upgrade',
};

export async function handleDbJob(
  deps: DbJobDeps,
  raw: unknown,
  log: (message: string) => void,
): Promise<string> {
  const parsed = dbJobDataSchema.safeParse(raw);
  if (!parsed.success) {
    log(
      tr('job de BD con datos inválidos: se descarta', 'database job with invalid data: discarded'),
    );
    return 'invalid';
  }
  const job = parsed.data;
  if (job.kind === 'db-backup-all') return backupAll(deps, { onlyMissing: job.onlyMissing });
  const { projectId } = job;
  const result = await deps.locks.run(projectId, async () => {
    const requested = REQUESTED_AS[job.kind];
    if (requested && (await loadManagedDb(deps.db, projectId))?.operation !== requested) {
      log(
        tr(
          `job de BD ${job.kind} de ${projectId}: ya no está pedido, se descarta`,
          `database job ${job.kind} of ${projectId}: no longer requested, discarded`,
        ),
      );
      return tr('ignored: ya no está pedido', 'ignored: no longer requested');
    }
    switch (job.kind) {
      case 'db-create':
        return createManagedDb(deps, projectId);
      case 'db-delete':
        return deleteWithFinalBackup(deps, projectId, job);
      case 'db-rotate':
        return rotatePassword(deps, projectId, job.deploymentId);
      case 'db-backup':
        return manualBackup(deps, projectId, job.backupId);
      case 'db-restore':
        return restoreBackup(deps, projectId, job.backupId);
      case 'db-import':
        return importDump(deps, projectId, job.importId);
      case 'db-upgrade':
        return upgradeMinor(deps, projectId);
    }
  });
  // Tras cada operación, la retención (borra las caducadas y las programadas de más).
  await applyRetention(deps).catch((error: unknown) =>
    log(tr(`retención: ${describeError(error)}`, `retention: ${describeError(error)}`)),
  );
  return result;
}

// Borrar la BD (el proyecto sigue): primero la copia final si se pidió. Si falla, NO se borra nada.
async function deleteWithFinalBackup(
  deps: DbJobDeps,
  projectId: string,
  { finalBackup, wasFailed }: { finalBackup: boolean; wasFailed?: boolean },
) {
  const row = await loadManagedDb(deps.db, projectId);
  if (!row || row.status !== 'deleting') return deleteManagedDb(deps, projectId);
  if (finalBackup) {
    const [proj] = await deps.db
      .select({ name: project.name })
      .from(project)
      .where(eq(project.id, projectId));
    const name = proj?.name ?? projectId.slice(0, 8);
    const backup = await createBackup(
      deps,
      { projectId, ownerProjectId: projectId, projectName: name },
      'final',
    );
    if (!backup.ok) {
      await deps.db
        .update(managedDatabase)
        .set({
          status: wasFailed ? 'failed' : 'ready',
          error: tr(
            `No se borró la BD: falló la copia final (${backup.error})`,
            `The database was not deleted: the final backup failed (${backup.error})`,
          ).slice(0, 1000),
        })
        .where(eq(managedDatabase.projectId, projectId));
      await recordDbEvent(
        deps.db,
        projectId,
        name,
        'delete_failed',
        tr(
          'Falló la copia final: no se ha borrado nada',
          'The final backup failed: nothing has been deleted',
        ),
      );
      return tr(`failed: copia final: ${backup.error}`, `failed: final backup: ${backup.error}`);
    }
  }
  return deleteManagedDb(deps, projectId);
}

// La API ya guardó la contraseña nueva (cifrada). Aquí se aplica en Postgres y, si la app está en marcha,
// se encola el deploy que la recrea con la URL nueva. Entre los dos pasos, las conexiones NUEVAS de la app
// fallan unos segundos (las abiertas siguen): documentado.
export async function rotatePassword(
  deps: DbJobDeps,
  projectId: string,
  deploymentId: string | null,
): Promise<string> {
  const { db, docker } = deps;
  const row = await loadManagedDb(db, projectId);
  if (!row) return 'missing';
  const [proj] = await db
    .select({ name: project.name })
    .from(project)
    .where(eq(project.id, projectId));
  const name = proj?.name ?? projectId.slice(0, 8);
  let result = 'rotated';
  try {
    await ensureAppRole(docker, managedDbContainerName(projectId), appPassword(deps.keys, row));
    await recordDbEvent(db, projectId, name, 'password_rotated');
    if (deploymentId && deps.enqueue) await deps.enqueue(deploymentId);
  } catch (error) {
    const message = describeError(error);
    // La contraseña guardada ya es la nueva: hasta que se aplique en Postgres, la app no se recrea (el deploy
    // preparado se marca como fallido). Reintentar la rotación lo arregla (es idempotente).
    await db
      .update(managedDatabase)
      .set({
        error: tr(
          `No se pudo rotar la contraseña (reintenta): ${message}`,
          `Could not rotate the password (try again): ${message}`,
        ).slice(0, 1000),
      })
      .where(eq(managedDatabase.projectId, projectId));
    if (deploymentId) {
      await db
        .update(deployment)
        .set({
          status: 'failed',
          error: tr(
            'No se pudo rotar la contraseña de la BD',
            'Could not rotate the database password',
          ),
          finishedAt: new Date(),
        })
        .where(eq(deployment.id, deploymentId));
    }
    result = `failed: ${message}`;
  }
  await endOperation(db, projectId);
  return result;
}
