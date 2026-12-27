import { tr } from '@launchpad/shared';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import {
  deployment,
  managedDatabase,
  project,
  webhookDelivery,
  type ProjectRow,
} from '@launchpad/db';
import {
  confirmDeleteSchema,
  createProjectSchema,
  isReservedSubdomain,
  projectIdSchema,
  repoTokenSchema,
  updateProjectSchema,
  type Project,
  type ProjectOperation,
  type ProjectRuntime,
  type WebhookInfo,
  type WebhookSecretResponse,
} from '@launchpad/shared';
import { encrypt, repoTokenAad, webhookSecretAad } from '@launchpad/shared/crypto';
import { generateWebhookSecret } from '../webhooks/signature';
import type { Env } from '../env';
import { assertDatabaseNotBeingReplaced, hasActiveDeployment } from '../lib/deploy-guards';
import { HttpError, parseOrThrow, uniqueViolationConstraint } from '../lib/errors';
import { assertNotExternalRoute, lockSubdomains } from '../lib/subdomains';
import { requireAuth } from './auth';

// URL pública de un proyecto: el protocolo y el host (con puerto, si lo hay) de PUBLIC_BASE_URL.
export function projectUrl(env: Env, subdomain: string): string {
  const base = new URL(env.PUBLIC_BASE_URL);
  return `${base.protocol}//${subdomain}.${base.host}`;
}

// Los secretos cifrados (webhook, token del repo) NUNCA salen de la API: se descartan aquí y solo se
// informa de si existen.
// Estado de ejecución de un proyecto y, si hay una versión en marcha, con qué configuración (límites y
// estrategia, Fase 9) arrancó: si no coincide con la actual, hay cambios sin aplicar.
interface RuntimeState {
  runtime: ProjectRuntime;
  runningConfigVersion: number | null;
}

function toProject(env: Env, row: ProjectRow, state: RuntimeState, hasDatabase = false): Project {
  const { webhookSecretEnc, webhookVerifiedAt, repoTokenEnc, runtimeConfigVersion, ...rest } = row;
  return {
    ...rest,
    runtime: state.runtime,
    // Las versiones arrancadas antes de la Fase 9 no guardaban el contador: cuentan como 0.
    runtimeConfigPending:
      state.runtime === 'running' && (state.runningConfigVersion ?? 0) !== runtimeConfigVersion,
    url: projectUrl(env, row.subdomain),
    webhookConfigured: webhookSecretEnc !== null,
    repoTokenConfigured: repoTokenEnc !== null,
    hasDatabase,
    webhookVerifiedAt: webhookVerifiedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// URL que hay que configurar en GitHub: la API es accesible en el mismo origen que el panel.
export function webhookUrl(env: Env, projectId: string): string {
  return `${env.WEB_ORIGIN}/api/webhooks/github/${projectId}`;
}

const conflictMessages = (): Record<string, string> => ({
  project_name_unique: tr(
    'Ya existe un proyecto con ese nombre',
    'A project with that name already exists',
  ),
  project_subdomain_unique: tr('Ese subdominio ya está en uso', 'That subdomain is already in use'),
});

// Convierte una violación de UNIQUE en un 409 legible; el resto de errores se propaga.
function rethrowConflict(error: unknown): never {
  const constraint = uniqueViolationConstraint(error);
  if (constraint) {
    throw new HttpError(
      409,
      'CONFLICT',
      conflictMessages()[constraint] ?? tr('Valor duplicado', 'Duplicate value'),
    );
  }
  throw error;
}

// Validar el id antes de consultar evita que un id mal formado llegue a Postgres (y acabe en 500).
function parseId(params: unknown): string {
  return parseOrThrow(projectIdSchema, (params as { id?: unknown }).id);
}

function notFound(): HttpError {
  return new HttpError(404, 'NOT_FOUND', tr('Proyecto no encontrado', 'Project not found'));
}

export const projectRoutes: FastifyPluginAsync = async (app) => {
  // Todas las rutas de proyectos requieren sesión. Se comprueba en onRequest, antes de validar
  // el cuerpo: sin sesión siempre es 401 y no se revela nada sobre la validación.
  app.addHook('onRequest', requireAuth);

  // Además de la lista fija (Zod + CHECK en la BD), los reservados por entorno (n8n, grafana...).
  function assertNotReserved(subdomain: string | undefined) {
    if (subdomain && isReservedSubdomain(subdomain, app.env.RESERVED_SUBDOMAINS)) {
      throw new HttpError(400, 'VALIDATION_ERROR', tr('Datos inválidos', 'Invalid data'), [
        {
          path: 'subdomain',
          message: tr('Ese subdominio está reservado', 'That subdomain is reserved'),
        },
      ]);
    }
  }

  // Estado de ejecución de varios proyectos con una sola consulta.
  async function runtimes(ids: string[]): Promise<Map<string, RuntimeState>> {
    const none: RuntimeState = { runtime: 'none', runningConfigVersion: null };
    const result = new Map<string, RuntimeState>(ids.map((id) => [id, none]));
    if (ids.length === 0) return result;
    const rows = await app.db
      .select({
        projectId: deployment.projectId,
        status: deployment.status,
        runtimeConfigVersion: deployment.runtimeConfigVersion,
      })
      .from(deployment)
      .where(
        and(inArray(deployment.projectId, ids), inArray(deployment.status, ['running', 'stopped'])),
      );
    for (const row of rows) {
      if (row.status === 'running') {
        result.set(row.projectId, {
          runtime: 'running',
          runningConfigVersion: row.runtimeConfigVersion,
        });
      } else if (result.get(row.projectId)?.runtime !== 'running') {
        result.set(row.projectId, { runtime: 'stopped', runningConfigVersion: null });
      }
    }
    return result;
  }

  async function runtimeOf(id: string): Promise<RuntimeState> {
    return (await runtimes([id])).get(id) ?? { runtime: 'none', runningConfigVersion: null };
  }

  async function enqueue(request: FastifyRequest, kind: ProjectOperation, id: string) {
    try {
      await app.deployQueue.enqueueOperation(kind, id);
    } catch (error) {
      request.log.error(
        error,
        tr(`no se pudo encolar la operación ${kind}`, `could not enqueue operation ${kind}`),
      );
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

  async function hasDb(id: string): Promise<boolean> {
    const [row] = await app.db
      .select({ id: managedDatabase.projectId })
      .from(managedDatabase)
      .where(eq(managedDatabase.projectId, id));
    return row !== undefined;
  }

  app.get('/', async () => {
    const rows = await app.db.select().from(project).orderBy(desc(project.createdAt));
    const states = await runtimes(rows.map((row) => row.id));
    const withDb = new Set(
      (await app.db.select({ id: managedDatabase.projectId }).from(managedDatabase)).map(
        (r) => r.id,
      ),
    );
    return rows.map((row) =>
      toProject(
        app.env,
        row,
        states.get(row.id) ?? { runtime: 'none', runningConfigVersion: null },
        withDb.has(row.id),
      ),
    );
  });

  app.get('/:id', async (request) => {
    const id = parseId(request.params);
    const [row] = await app.db.select().from(project).where(eq(project.id, id));
    if (!row) throw notFound();
    return toProject(app.env, row, await runtimeOf(id), await hasDb(id));
  });

  app.post('/', async (request, reply) => {
    const input = parseOrThrow(createProjectSchema, request.body);
    assertNotReserved(input.subdomain);
    const [row] = await app.db
      .transaction(async (tx) => {
        await lockSubdomains(tx);
        await assertNotExternalRoute(tx, input.subdomain);
        return tx.insert(project).values(input).returning();
      })
      .catch(rethrowConflict);
    return reply
      .status(201)
      .send(toProject(app.env, row!, { runtime: 'none', runningConfigVersion: null }));
  });

  app.patch('/:id', async (request) => {
    const id = parseId(request.params);
    const input = parseOrThrow(updateProjectSchema, request.body);
    assertNotReserved(input.subdomain);
    const [before] = await app.db
      .select({
        subdomain: project.subdomain,
        cpus: project.cpus,
        memoryMb: project.memoryMb,
        deployStrategy: project.deployStrategy,
      })
      .from(project)
      .where(eq(project.id, id));
    if (!before) throw notFound();
    // Fase 9: cambiar límites o estrategia deja la versión en marcha «pendiente de aplicar».
    const runtimeConfigChanged =
      (input.cpus !== undefined && input.cpus !== before.cpus) ||
      (input.memoryMb !== undefined && input.memoryMb !== before.memoryMb) ||
      (input.deployStrategy !== undefined && input.deployStrategy !== before.deployStrategy);
    const [row] = await app.db
      .transaction(async (tx) => {
        if (input.subdomain && input.subdomain !== before.subdomain) {
          await lockSubdomains(tx);
          await assertNotExternalRoute(tx, input.subdomain);
        }
        return (
          tx
            .update(project)
            // Desactivar el deploy automático descarta también un push pendiente.
            .set({
              ...input,
              ...(input.autoDeploy === false ? { redeployRequested: false } : {}),
              ...(runtimeConfigChanged
                ? { runtimeConfigVersion: sql`${project.runtimeConfigVersion} + 1` }
                : {}),
            })
            .where(eq(project.id, id))
            .returning()
        );
      })
      .catch(rethrowConflict);
    if (!row) throw notFound();
    // Nuevo subdominio: el worker mueve la ruta de Caddy. Si la cola falla no se deshace el cambio:
    // la reconciliación periódica del worker también lo corrige.
    if (row.subdomain !== before.subdomain) {
      await app.deployQueue.enqueueOperation('sync', id).catch((error: unknown) => {
        request.log.error(
          error,
          tr('no se pudo encolar la sincronización de la ruta', 'could not enqueue the route sync'),
        );
      });
    }
    return toProject(app.env, row, await runtimeOf(id), await hasDb(id));
  });

  app.delete('/:id', async (request, reply) => {
    const id = parseId(request.params);
    const [row] = await app.db
      .select({ id: project.id, name: project.name })
      .from(project)
      .where(eq(project.id, id));
    if (!row) throw notFound();
    // Fase 7: con BD gestionada, borrar el proyecto borra sus DATOS. Hay que escribir su nombre y decidir
    // si se hace la copia final (el worker la hace ANTES de borrar el volumen; si falla, no lo borra).
    let finalBackup: boolean | null = null;
    const [db] = await app.db
      .select({ status: managedDatabase.status, operation: managedDatabase.operation })
      .from(managedDatabase)
      .where(eq(managedDatabase.projectId, id));
    if (db) {
      const input = parseOrThrow(confirmDeleteSchema, request.body);
      finalBackup = input.finalBackup;
      if (input.confirmName !== row.name) {
        throw new HttpError(
          400,
          'CONFIRM_MISMATCH',
          tr(
            'El nombre escrito no coincide con el del proyecto',
            "The name you typed does not match the project's name",
          ),
        );
      }
      if (db.operation !== null || db.status === 'creating' || db.status === 'deleting') {
        throw new HttpError(
          409,
          'DATABASE_BUSY',
          tr(
            'La base de datos está ocupada: espera a que termine para borrar',
            'The database is busy: wait for it to finish before deleting',
          ),
        );
      }
    }
    // Con un deploy a medias, el worker podría crear un contenedor después de la limpieza.
    if (await hasActiveDeployment(app.db, id)) {
      throw new HttpError(
        409,
        'DEPLOY_IN_PROGRESS',
        tr(
          'Hay un deploy en curso: espera a que termine para borrar',
          'There is a deploy in progress: wait for it to finish before deleting',
        ),
      );
    }
    // Primero se encola la limpieza (el worker retira ruta, contenedores, red y BD) y después se borra la
    // fila. Al revés, con la cola caída el proyecto desaparecería del panel sin que nadie hiciera su copia
    // final ni retirara sus recursos. Una limpieza de más es inofensiva: el worker no toca un proyecto que
    // siga en la BD.
    try {
      if (finalBackup === null) await app.deployQueue.enqueueOperation('cleanup', id);
      else await app.deployQueue.enqueueCleanup(id, { finalBackup, projectName: row.name });
    } catch (error) {
      request.log.error(
        error,
        tr('no se pudo encolar la limpieza del proyecto', 'could not enqueue the project cleanup'),
      );
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        tr(
          'La cola no está disponible y no se ha borrado nada. Reintenta en un momento.',
          'The queue is not available and nothing has been deleted. Try again in a moment.',
        ),
      );
    }
    await app.db.delete(project).where(eq(project.id, id));
    return reply.status(204).send();
  });

  // Parar y arrancar: la API solo comprueba el estado y encola; el worker hace el trabajo
  // (comprobándolo de nuevo, porque el estado puede cambiar entretanto).
  app.post('/:id/stop', async (request, reply) => {
    const id = parseId(request.params);
    const [row] = await app.db.select({ id: project.id }).from(project).where(eq(project.id, id));
    if (!row) throw notFound();
    if ((await runtimeOf(id)).runtime !== 'running') {
      throw new HttpError(
        409,
        'NOT_RUNNING',
        tr('El proyecto no está en marcha', 'The project is not running'),
      );
    }
    await enqueue(request, 'stop', id);
    return reply.status(202).send({ status: 'stopping' });
  });

  app.post('/:id/start', async (request, reply) => {
    const id = parseId(request.params);
    const [row] = await app.db.select({ id: project.id }).from(project).where(eq(project.id, id));
    if (!row) throw notFound();
    const { runtime } = await runtimeOf(id);
    if (runtime === 'running')
      throw new HttpError(
        409,
        'ALREADY_RUNNING',
        tr('El proyecto ya está en marcha', 'The project is already running'),
      );
    if (runtime === 'none') {
      throw new HttpError(
        409,
        'NOTHING_TO_START',
        tr(
          'El proyecto no tiene ninguna versión que arrancar',
          'The project has no version to start',
        ),
      );
    }
    if (await hasActiveDeployment(app.db, id)) {
      throw new HttpError(
        409,
        'DEPLOY_IN_PROGRESS',
        tr(
          'Ya hay un deploy en curso para este proyecto',
          'There is already a deploy in progress for this project',
        ),
      );
    }
    await assertDatabaseNotBeingReplaced(app.db, id);
    await enqueue(request, 'start', id);
    return reply.status(202).send({ status: 'starting' });
  });

  // ── Repo privado (Fase 5b) ──────────────────────────────────────────────────

  // Guarda (o reemplaza) el token de GitHub con el que el worker clona el repo. Solo se escribe: ninguna
  // respuesta lo devuelve, tampoco esta. Se cifra con la AAD del proyecto.
  app.put('/:id/repo-token', async (request) => {
    const id = parseId(request.params);
    const { token } = parseOrThrow(repoTokenSchema, request.body);
    if (!app.env.MASTER_KEY) {
      throw new HttpError(
        503,
        'MASTER_KEY_MISSING',
        tr(
          'Falta MASTER_KEY en el entorno de la API',
          'MASTER_KEY is missing from the API environment',
        ),
      );
    }
    const [row] = await app.db
      .update(project)
      .set({ repoTokenEnc: encrypt(app.env.MASTER_KEY, token, repoTokenAad(id)) })
      .where(eq(project.id, id))
      .returning();
    if (!row) throw notFound();
    return toProject(app.env, row, await runtimeOf(id), await hasDb(id));
  });

  // Borra el token: el repo se vuelve a clonar sin credenciales (solo funciona si es público).
  app.delete('/:id/repo-token', async (request, reply) => {
    const id = parseId(request.params);
    const [row] = await app.db
      .update(project)
      .set({ repoTokenEnc: null })
      .where(eq(project.id, id))
      .returning({ id: project.id });
    if (!row) throw notFound();
    return reply.status(204).send();
  });

  // ── Webhook de GitHub ────────────────────────────────────────────────────────

  // Genera (o rota) el secreto. Es la ÚNICA vez que se devuelve en claro: en la BD queda cifrado y
  // ningún otro endpoint lo muestra. Rotarlo invalida el anterior al instante.
  app.post('/:id/webhook-secret', async (request) => {
    const id = parseId(request.params);
    if (!app.env.MASTER_KEY) {
      throw new HttpError(
        503,
        'MASTER_KEY_MISSING',
        tr(
          'Falta MASTER_KEY en el entorno de la API',
          'MASTER_KEY is missing from the API environment',
        ),
      );
    }
    const secret = generateWebhookSecret();
    const [row] = await app.db
      .update(project)
      .set({
        webhookSecretEnc: encrypt(app.env.MASTER_KEY, secret, webhookSecretAad(id)),
        webhookVerifiedAt: null,
      })
      .where(eq(project.id, id))
      .returning({ id: project.id });
    if (!row) throw notFound();
    const body: WebhookSecretResponse = { secret, url: webhookUrl(app.env, id) };
    return body;
  });

  // Desactiva el webhook (borra el secreto): las entregas siguientes responden 401.
  app.delete('/:id/webhook-secret', async (request, reply) => {
    const id = parseId(request.params);
    const [row] = await app.db
      .update(project)
      .set({ webhookSecretEnc: null, webhookVerifiedAt: null })
      .where(eq(project.id, id))
      .returning({ id: project.id });
    if (!row) throw notFound();
    return reply.status(204).send();
  });

  // Estado del webhook y últimas entregas (sin el secreto).
  app.get('/:id/webhook', async (request) => {
    const id = parseId(request.params);
    const [row] = await app.db
      .select({ enc: project.webhookSecretEnc, verifiedAt: project.webhookVerifiedAt })
      .from(project)
      .where(eq(project.id, id));
    if (!row) throw notFound();
    const deliveries = await app.db
      .select()
      .from(webhookDelivery)
      .where(eq(webhookDelivery.projectId, id))
      .orderBy(desc(webhookDelivery.receivedAt))
      .limit(20);
    const body: WebhookInfo = {
      configured: row.enc !== null,
      verifiedAt: row.verifiedAt?.toISOString() ?? null,
      url: webhookUrl(app.env, id),
      deliveries: deliveries.map((d) => ({
        id: d.id,
        event: d.event,
        ref: d.ref,
        afterSha: d.afterSha,
        outcome: d.outcome,
        deploymentId: d.deploymentId,
        receivedAt: d.receivedAt.toISOString(),
      })),
    };
    return body;
  });
};
