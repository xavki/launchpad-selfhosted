import { tr } from '@launchpad/shared';
import { and, eq, isNotNull } from 'drizzle-orm';
import { deployment, type Db, type DeploymentRow } from '@launchpad/db';
import { HttpError, uniqueViolationConstraint } from './errors';

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

// Deploy que vuelve a ejecutar la imagen en marcha con el entorno ACTUAL (variables y, en la Fase 7, la
// URL de la BD gestionada). Lo usan «Aplicar variables» y «Rotar contraseña» de la BD.
// Devuelve null si el proyecto no tiene ninguna versión en marcha.
export async function createApplyDeployment(
  db: Db | Tx,
  projectId: string,
): Promise<DeploymentRow | null> {
  const [running] = await db
    .select()
    .from(deployment)
    .where(
      and(
        eq(deployment.projectId, projectId),
        eq(deployment.status, 'running'),
        isNotNull(deployment.imageTag),
      ),
    );
  if (!running) return null;
  const [created] = await db
    .insert(deployment)
    .values({
      projectId,
      trigger: 'env',
      sourceDeploymentId: running.id,
      branch: running.branch,
      port: running.port,
      type: running.type,
      healthcheckPath: running.healthcheckPath,
      buildTarget: running.buildTarget,
      imageTag: running.imageTag,
      commitSha: running.commitSha,
      commitMessage: running.commitMessage,
      envBuildVersion: running.envBuildVersion,
    })
    .returning()
    .catch((error: unknown) => {
      if (uniqueViolationConstraint(error) === 'deployment_one_active_per_project') {
        throw new HttpError(
          409,
          'DEPLOY_IN_PROGRESS',
          tr(
            'Ya hay un deploy en curso para este proyecto',
            'There is already a deploy in progress for this project',
          ),
        );
      }
      throw error;
    });
  return created!;
}
