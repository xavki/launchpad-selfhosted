import { tr } from '@launchpad/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { deployment, managedDatabase, type Db } from '@launchpad/db';
import { ACTIVE_DEPLOYMENT_STATUSES } from '@launchpad/shared';
import { HttpError } from './errors';

// Un deploy y el reemplazo de los datos de la BD (restaurar o importar) no pueden coincidir: la versión
// nueva arrancaría, y pasaría sus migraciones, sobre una BD a medias.
//
// Son comprobaciones sin bloqueo: entre mirar y escribir cabe otra petición. Esa carrera la cierra el
// worker, que vuelve a mirarlo antes de empezar; aquí se trata de decirlo al momento y sin efectos.

export async function hasActiveDeployment(db: Db, projectId: string): Promise<boolean> {
  const [active] = await db
    .select({ id: deployment.id })
    .from(deployment)
    .where(
      and(
        eq(deployment.projectId, projectId),
        inArray(deployment.status, [...ACTIVE_DEPLOYMENT_STATUSES]),
      ),
    )
    .limit(1);
  return active !== undefined;
}

export async function isDatabaseBeingReplaced(db: Db, projectId: string): Promise<boolean> {
  const [replacing] = await db
    .select({ id: managedDatabase.projectId })
    .from(managedDatabase)
    .where(
      and(
        eq(managedDatabase.projectId, projectId),
        inArray(managedDatabase.operation, ['restore', 'import']),
      ),
    );
  return replacing !== undefined;
}

export async function assertDatabaseNotBeingReplaced(db: Db, projectId: string): Promise<void> {
  if (!(await isDatabaseBeingReplaced(db, projectId))) return;
  throw new HttpError(
    409,
    'DATABASE_BUSY',
    tr(
      'Se están reemplazando los datos de la base de datos del proyecto: espera a que termine',
      "The project's database data is being replaced: wait for it to finish",
    ),
  );
}
