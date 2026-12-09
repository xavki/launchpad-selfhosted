import { eq } from 'drizzle-orm';
import { deployment, managedDatabase, project } from '@launchpad/db';
import { dbJobDataSchema, managedDbContainerName } from '@launchpad/shared';
import {
  applyRetention,
  backupAll,
  createBackup,
  importDump,
  manualBackup,
  restoreBackup,
  upgradeMinor,
  type BackupConfig,
} from './db-backup';
import type { KeyedLock } from './lock';
import {
  appPassword,
  createManagedDb,
  deleteManagedDb,
  ensureAppRole,
  loadManagedDb,
  ManagedDbError,
  recordDbEvent,
  type ManagedDbDeps,
} from './managed-db';

// Despacho de la cola `db` (Fase 7). Un cerrojo POR PROYECTO: dos operaciones sobre la misma BD (o una
// operación y la limpieza o reconciliación de esa BD) nunca se pisan; proyectos distintos sí van a la vez.

export interface DbJobDeps extends ManagedDbDeps {
  locks: KeyedLock;
  backup: BackupConfig;
  // Para «Rotar contraseña»: encola el deploy que recrea la app con la URL nueva.
  enqueue?: (deploymentId: string) => Promise<void>;
}

export async function handleDbJob(
  deps: DbJobDeps,
  raw: unknown,
  log: (message: string) => void,
): Promise<string> {
  const parsed = dbJobDataSchema.safeParse(raw);
  if (!parsed.success) {
    log('job de BD con datos inválidos: se descarta');
    return 'invalid';
  }
  const job = parsed.data;
  if (job.kind === 'db-backup-all') return backupAll(deps);
  const { projectId } = job;
  const result = await deps.locks.run(projectId, async () => {
    switch (job.kind) {
      case 'db-create':
        return createManagedDb(deps, projectId);
      case 'db-delete':
        return deleteWithFinalBackup(deps, projectId, job.finalBackup);
      case 'db-rotate':
        return rotatePassword(deps, projectId, job.deploymentId);
      case 'db-backup':
        return manualBackup(deps, projectId, job.backupId);
      case 'db-restore':
        return restoreBackup(deps, projectId, job.backupId);
      case 'db-import':
        return importDump(deps, projectId, job.importId, job.format);
      case 'db-upgrade':
        return upgradeMinor(deps, projectId);
    }
  });
  // Tras cada operación, la retención (borra las caducadas y las programadas de más).
  await applyRetention(deps).catch((error: unknown) => log(`retención: ${String(error)}`));
  return result;
}

// Borrar la BD (el proyecto sigue): primero la copia final si se pidió. Si falla, NO se borra nada.
async function deleteWithFinalBackup(deps: DbJobDeps, projectId: string, finalBackup: boolean) {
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
          status: 'ready',
          error: `No se borró la BD: falló la copia final (${backup.error})`.slice(0, 1000),
        })
        .where(eq(managedDatabase.projectId, projectId));
      await recordDbEvent(
        deps.db,
        projectId,
        name,
        'delete_failed',
        'Falló la copia final: no se ha borrado nada',
      );
      return `failed: copia final: ${backup.error}`;
    }
  }
  return deleteManagedDb(deps, projectId);
}

// La API ya guardó la contraseña nueva (cifrada). Aquí se aplica en Postgres y, si la app está en marcha,
// se encola el deploy que la recrea con la URL nueva. Entre los dos pasos, las conexiones NUEVAS de la app
// fallan unos segundos (las abiertas siguen): documentado.
async function rotatePassword(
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
  try {
    await ensureAppRole(docker, managedDbContainerName(projectId), appPassword(deps.keys, row));
    await recordDbEvent(db, projectId, name, 'password_rotated');
    if (deploymentId && deps.enqueue) await deps.enqueue(deploymentId);
    return 'rotated';
  } catch (error) {
    const message = error instanceof ManagedDbError ? error.message : String(error);
    // La contraseña guardada ya es la nueva: hasta que se aplique en Postgres, la app no se recrea (el deploy
    // preparado se marca como fallido). Reintentar la rotación lo arregla (es idempotente).
    await db
      .update(managedDatabase)
      .set({ error: `No se pudo rotar la contraseña (reintenta): ${message}`.slice(0, 1000) })
      .where(eq(managedDatabase.projectId, projectId));
    if (deploymentId) {
      await db
        .update(deployment)
        .set({
          status: 'failed',
          error: 'No se pudo rotar la contraseña de la BD',
          finishedAt: new Date(),
        })
        .where(eq(deployment.id, deploymentId));
    }
    return `failed: ${message}`;
  } finally {
    await db
      .update(managedDatabase)
      .set({ operation: null })
      .where(eq(managedDatabase.projectId, projectId));
  }
}
