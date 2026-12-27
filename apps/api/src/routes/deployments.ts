import { tr } from '@launchpad/shared';
import { and, desc, eq, getTableColumns, gt } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { deployment, project, type DeploymentRow } from '@launchpad/db';
import {
  deploymentIdSchema,
  projectIdSchema,
  type Deployment,
  type RollbackResponse,
} from '@launchpad/shared';
import { assertDatabaseNotBeingReplaced } from '../lib/deploy-guards';
import { HttpError, parseOrThrow, uniqueViolationConstraint } from '../lib/errors';
import { createLogStreamer, type LogStreamOptions } from '../lib/log-stream';
import { requireAuth } from './auth';

// Todas las columnas menos `log` (puede ocupar megas y va por su propio endpoint) y el nombre interno
// del contenedor.
const { log, containerName, ...publicColumns } = getTableColumns(deployment);

function toDeployment(row: Omit<DeploymentRow, 'log' | 'containerName'>): Deployment {
  return {
    ...row,
    imageRemovedAt: row.imageRemovedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    startedAt: row.startedAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null,
    runningAt: row.runningAt?.toISOString() ?? null,
    stoppedAt: row.stoppedAt?.toISOString() ?? null,
  };
}

// El historial se limita a los últimos deploys: suficiente para el panel y acota la respuesta.
const HISTORY_LIMIT = 50;

function idParam(params: unknown): unknown {
  return (params as { id?: unknown }).id;
}

export interface DeploymentRoutesOptions {
  logStream?: Partial<LogStreamOptions>;
}

export const deploymentRoutes: FastifyPluginAsync<DeploymentRoutesOptions> = async (app, opts) => {
  app.addHook('onRequest', requireAuth);
  const streamDeploymentLogs = createLogStreamer(app, opts.logStream);

  app.post('/projects/:id/deployments', async (request, reply) => {
    const projectId = parseOrThrow(projectIdSchema, idParam(request.params));
    const [proj] = await app.db.select().from(project).where(eq(project.id, projectId));
    if (!proj)
      throw new HttpError(404, 'NOT_FOUND', tr('Proyecto no encontrado', 'Project not found'));
    await assertDatabaseNotBeingReplaced(app.db, projectId);

    // El índice único parcial de la BD impide dos deploys activos del mismo proyecto, incluso con
    // dos peticiones simultáneas: la segunda inserción falla y se traduce en un 409.
    // Rama y puerto se copian del proyecto: el historial dice qué se construyó y con qué PORT
    // (queda fijado en la imagen), aunque luego se cambien en el proyecto.
    const [row] = await app.db
      .insert(deployment)
      .values({
        projectId,
        branch: proj.branch,
        port: proj.port,
        healthcheckPath: proj.healthcheckPath,
      })
      .returning(publicColumns)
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

    try {
      await app.deployQueue.enqueue(row!.id);
    } catch (error) {
      // Si Redis no está disponible, el deploy no se queda "en cola" para siempre bloqueando el
      // proyecto: se marca como fallido y se puede volver a intentar.
      request.log.error(error, tr('no se pudo encolar el deploy', 'could not enqueue the deploy'));
      await app.db
        .update(deployment)
        .set({
          status: 'failed',
          error: tr(
            'No se pudo encolar el build (cola no disponible)',
            'Could not enqueue the build (queue not available)',
          ),
          finishedAt: new Date(),
        })
        .where(eq(deployment.id, row!.id));
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        tr(
          'La cola de builds no está disponible. Reintenta en un momento.',
          'The build queue is not available. Try again in a moment.',
        ),
      );
    }

    return reply.status(201).send(toDeployment(row!));
  });

  app.get('/projects/:id/deployments', async (request) => {
    const projectId = parseOrThrow(projectIdSchema, idParam(request.params));
    const [proj] = await app.db
      .select({ id: project.id })
      .from(project)
      .where(eq(project.id, projectId));
    if (!proj)
      throw new HttpError(404, 'NOT_FOUND', tr('Proyecto no encontrado', 'Project not found'));
    const rows = await app.db
      .select(publicColumns)
      .from(deployment)
      .where(eq(deployment.projectId, projectId))
      .orderBy(desc(deployment.createdAt))
      .limit(HISTORY_LIMIT);
    return rows.map(toDeployment);
  });

  app.get('/deployments/:id', async (request) => {
    const id = parseOrThrow(deploymentIdSchema, idParam(request.params));
    const [row] = await app.db.select(publicColumns).from(deployment).where(eq(deployment.id, id));
    if (!row) throw new HttpError(404, 'NOT_FOUND', tr('Deploy no encontrado', 'Deploy not found'));
    return toDeployment(row);
  });

  // Rollback: vuelve a ejecutar la imagen de una versión anterior, con el mismo cambio sin caída que un
  // deploy. Crea un deploy NUEVO (trigger `rollback`, enlazado a la versión de origen) y, en la misma
  // transacción, pausa el deploy automático y descarta un push pendiente: si no, el siguiente push (o
  // el deploy agrupado) desharía el rollback. El worker comprueba que la imagen existe y es de este
  // proyecto antes de ejecutarla (la API no tiene acceso a Docker).
  app.post('/deployments/:id/rollback', async (request, reply) => {
    const id = parseOrThrow(deploymentIdSchema, idParam(request.params));
    const [source] = await app.db.select().from(deployment).where(eq(deployment.id, id));
    if (!source)
      throw new HttpError(404, 'NOT_FOUND', tr('Deploy no encontrado', 'Deploy not found'));
    // Elegibles: versiones que llegaron a estar en marcha, con imagen, y que no son la actual.
    if (source.status === 'running') {
      throw new HttpError(
        422,
        'ALREADY_CURRENT',
        tr('Esa versión ya es la que está en marcha', 'That version is already the one running'),
      );
    }
    if (source.status !== 'stopped' || !source.runningAt || !source.imageTag) {
      throw new HttpError(
        422,
        'NOT_ROLLBACKABLE',
        tr(
          'Solo se puede volver a versiones que estuvieron en marcha',
          'You can only go back to versions that have been running',
        ),
      );
    }
    if (source.imageRemovedAt) {
      throw new HttpError(
        422,
        'IMAGE_REMOVED',
        tr(
          'La imagen de esa versión ya se borró en la limpieza automática',
          'The image of that version has already been removed by the automatic cleanup',
        ),
      );
    }
    await assertDatabaseNotBeingReplaced(app.db, source.projectId);
    let created: Omit<DeploymentRow, 'log' | 'containerName'>;
    // Cómo estaba el proyecto, para dejarlo igual si la cola no responde.
    let before: { autoDeploy: boolean; redeployRequested: boolean };
    try {
      created = await app.db.transaction(async (tx) => {
        const [proj] = await tx
          .select({ autoDeploy: project.autoDeploy, redeployRequested: project.redeployRequested })
          .from(project)
          .where(eq(project.id, source.projectId))
          .for('update');
        before = proj!;
        await tx
          .update(project)
          .set({ autoDeploy: false, redeployRequested: false })
          .where(eq(project.id, source.projectId));
        const [row] = await tx
          .insert(deployment)
          .values({
            projectId: source.projectId,
            trigger: 'rollback',
            sourceDeploymentId: source.id,
            branch: source.branch,
            port: source.port,
            type: source.type,
            healthcheckPath: source.healthcheckPath,
            buildTarget: source.buildTarget,
            imageTag: source.imageTag,
            commitSha: source.commitSha,
            commitMessage: source.commitMessage,
            // Las variables de build van grabadas en la imagen: las de la versión de origen. Las runtime
            // serán las ACTUALES del proyecto (las pone el worker al arrancar): un secreto rotado no vuelve.
            envBuildVersion: source.envBuildVersion,
          })
          .returning(publicColumns);
        return row!;
      });
    } catch (error) {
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
    }
    try {
      await app.deployQueue.enqueue(created.id);
    } catch (error) {
      // El rollback no se va a hacer: ni se queda el deploy automático en pausa ni se pierde el push pendiente.
      request.log.error(
        error,
        tr('no se pudo encolar el rollback', 'could not enqueue the rollback'),
      );
      await app.db.transaction(async (tx) => {
        await tx
          .update(deployment)
          .set({
            status: 'failed',
            error: tr(
              'No se pudo encolar el rollback (cola no disponible)',
              'Could not enqueue the rollback (queue not available)',
            ),
            finishedAt: new Date(),
          })
          .where(eq(deployment.id, created.id));
        await tx.update(project).set(before).where(eq(project.id, source.projectId));
      });
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        tr(
          'La cola no está disponible. Reintenta en un momento.',
          'The queue is not available. Try again in a moment.',
        ),
      );
    }
    // Fase 9: ¿hubo releases (migraciones) después de la versión de destino? El rollback no las deshace.
    const later = await app.db
      .select({ id: deployment.id })
      .from(deployment)
      .where(
        and(
          eq(deployment.projectId, source.projectId),
          eq(deployment.releaseStatus, 'succeeded'),
          gt(deployment.createdAt, source.createdAt),
        ),
      )
      .limit(1);
    const body: RollbackResponse = { ...toDeployment(created), schemaWarning: later.length > 0 };
    return reply.status(201).send(body);
  });

  // Logs en tiempo real por SSE (ver lib/log-stream.ts).
  app.get('/deployments/:id/logs', async (request, reply) => {
    const id = parseOrThrow(deploymentIdSchema, idParam(request.params));
    return streamDeploymentLogs(request, reply, id);
  });
};
