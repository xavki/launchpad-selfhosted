import { tr } from '@launchpad/shared';
import { and, eq, inArray, notExists } from 'drizzle-orm';
import { deployment, managedDatabase, project, type Db } from '@launchpad/db';
import { ACTIVE_DEPLOYMENT_STATUSES } from '@launchpad/shared';

// Pushes que llegaron mientras otro deploy estaba en marcha: la API marca `redeploy_requested` y aquí
// se consume. Al terminar un deploy (y en el tick periódico, por si la marca llegó justo después) se
// crea UN deploy más del HEAD de la rama: varios pushes seguidos se agrupan en uno solo.

export interface RedeployDeps {
  db: Db;
  enqueue: (deploymentId: string) => Promise<void>;
}

export async function consumeRedeploy(
  deps: RedeployDeps,
  projectId: string,
  log: (message: string) => void,
): Promise<string | null> {
  const { db } = deps;
  // Consumo atómico: solo si sigue pedido y el deploy automático está activo (el rollback lo pausa).
  const [proj] = await db
    .update(project)
    .set({ redeployRequested: false })
    .where(
      and(
        eq(project.id, projectId),
        eq(project.redeployRequested, true),
        eq(project.autoDeploy, true),
        // Mientras se restaura o importa su BD, el push sigue pendiente (lo consumirá el tick).
        notExists(
          db
            .select({ id: managedDatabase.projectId })
            .from(managedDatabase)
            .where(
              and(
                eq(managedDatabase.projectId, projectId),
                inArray(managedDatabase.operation, ['restore', 'import']),
              ),
            ),
        ),
      ),
    )
    .returning();
  if (!proj) return null;
  let id: string;
  try {
    const [row] = await db
      .insert(deployment)
      .values({
        projectId,
        trigger: 'webhook',
        branch: proj.branch,
        port: proj.port,
        healthcheckPath: proj.healthcheckPath,
      })
      .returning({ id: deployment.id });
    id = row!.id;
  } catch {
    // Hay otro deploy activo (no debería, con un solo worker): se deja pedido para la próxima vez.
    await db.update(project).set({ redeployRequested: true }).where(eq(project.id, projectId));
    return null;
  }
  try {
    await deps.enqueue(id);
  } catch {
    await db
      .update(deployment)
      .set({
        status: 'failed',
        error: tr(
          'No se pudo encolar el build (cola no disponible)',
          'Could not enqueue the build (queue not available)',
        ),
        finishedAt: new Date(),
      })
      .where(eq(deployment.id, id));
    return null;
  }
  log(
    tr(
      `push pendiente de ${proj.name}: deploy ${id} encolado`,
      `pending push for ${proj.name}: deploy ${id} queued`,
    ),
  );
  return id;
}

// Red de seguridad del tick: proyectos con un push pendiente y ningún deploy activo.
export async function consumePendingRedeploys(deps: RedeployDeps, log: (message: string) => void) {
  const { db } = deps;
  const pending = await db
    .select({ id: project.id })
    .from(project)
    .where(
      and(
        eq(project.redeployRequested, true),
        notExists(
          db
            .select({ id: deployment.id })
            .from(deployment)
            .where(
              and(
                eq(deployment.projectId, project.id),
                inArray(deployment.status, [...ACTIVE_DEPLOYMENT_STATUSES]),
              ),
            ),
        ),
      ),
    );
  const created: string[] = [];
  for (const { id } of pending) {
    const deploymentId = await consumeRedeploy(deps, id, log);
    if (deploymentId) created.push(deploymentId);
  }
  return created;
}
