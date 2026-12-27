import { tr } from '@launchpad/shared';
import { and, eq, inArray, lt, or, sql } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { deployment, project, webhookDelivery } from '@launchpad/db';
import {
  DELIVERY_ID_REGEX,
  isBranchRef,
  projectIdSchema,
  pushPayloadSchema,
  repoFullName,
  ZERO_SHA,
  type WebhookOutcome,
} from '@launchpad/shared';
import { decrypt, encrypt, webhookSecretAad } from '@launchpad/shared/crypto';
import { keyringFromEnv } from '../env';
import { isDatabaseBeingReplaced } from '../lib/deploy-guards';
import { HttpError, uniqueViolationConstraint } from '../lib/errors';
import { WindowLimiter } from '../webhooks/limiter';
import { DUMMY_SECRET, webhookSignature } from '../webhooks/signature';

// POST /api/webhooks/github/:projectId — entregas de GitHub (eventos push y ping).
//
// Sin sesión ni cookie (lo llama GitHub). Orden de las comprobaciones:
//   1. Cuerpo como Buffer, sin parsear (límite propio de 5 MB; el global de la API es 64 KB), con un plazo
//      para recibirlo y un tope de entregas a la vez (ver inFlight).
//   2. Proyecto y secreto. Si no existe (o no tiene webhook), se usa un secreto FICTICIO y se descifra
//      un valor ficticio: la respuesta cuesta lo mismo y es idéntica (401), así no se puede averiguar
//      qué proyectos existen.
//   3. Firma HMAC-SHA256 sobre los bytes recibidos, en tiempo constante.
//      - Firma inválida → cuenta en el límite por IP (no en el del proyecto) → 401, o 429 si la IP abusa.
//      - Firma válida → cuenta en el límite del proyecto (60/min) → 429 si lo supera.
//   4. GUID de la entrega (X-GitHub-Delivery): si ya se procesó (GitHub lo conserva al reenviar), 200 y nada.
//      Si la vez anterior no se pudo encolar, el reenvío se atiende como si fuera nueva.
//   5. Solo ahora se parsea el JSON y se aplican los filtros (rama, repositorio, deploy automático,
//      proyecto parado). La respuesta llega en milisegundos: el deploy va a la cola.
//
// Lo que se construye es el HEAD de la rama en el momento del build, nunca el SHA del payload: el GUID
// no va firmado, así que alguien que capture una entrega podría reenviarla con otro GUID; lo máximo que
// consigue es un redeploy de lo que ya hay en la rama, nunca volver a código antiguo.

const BODY_LIMIT = 5 * 1024 * 1024;
const RETENTION_DAYS = 30;
const DUMMY_PROJECT_ID = '00000000-0000-4000-8000-000000000000';

interface Params {
  projectId?: string;
}

export interface WebhookOptions {
  // Entregas que se reciben o procesan a la vez. Con BODY_LIMIT, acota la memoria: 20 × 5 MB.
  maxInFlight?: number;
  // Plazo para recibir el cuerpo entero. GitHub da por fallida una entrega a los 10 s.
  bodyTimeoutMs?: number;
}

interface InFlight {
  received: boolean; // el cuerpo ha llegado entero
  cut: (error: HttpError) => void;
}

const tooManyInFlight = () =>
  new HttpError(
    503,
    'TOO_MANY_DELIVERIES',
    tr(
      'Demasiadas entregas a la vez. Reintenta en un momento.',
      'Too many deliveries at once. Try again in a moment.',
    ),
  );

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' ? value : undefined;
}

export const webhookRoutes: FastifyPluginAsync<WebhookOptions> = async (app, options) => {
  const { env } = app;
  const maxInFlight = options.maxInFlight ?? 20;
  const bodyTimeoutMs = options.bodyTimeoutMs ?? 10_000;
  const projectLimiter = new WindowLimiter(env.WEBHOOK_PROJECT_LIMIT_PER_MIN);
  const invalidIpLimiter = new WindowLimiter(env.WEBHOOK_INVALID_IP_LIMIT_PER_MIN);
  const dummyEncrypted = env.MASTER_KEY
    ? encrypt(env.MASTER_KEY, DUMMY_SECRET, webhookSecretAad(DUMMY_PROJECT_ID))
    : null;

  // En este plugin el cuerpo llega como Buffer (la firma se calcula sobre los bytes exactos).
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(
    ['application/json', 'application/x-www-form-urlencoded'],
    { parseAs: 'buffer', bodyLimit: BODY_LIMIT },
    (_request, body, done) => done(null, body),
  );

  // La firma no se puede comprobar hasta tener el cuerpo entero: hasta entonces, cualquiera puede ocupar
  // memoria enviándolo despacio o a medias. Por eso hay un plazo para recibirlo y un cupo.
  //
  // Con el cupo lleno se corta la entrega más antigua que aún no ha llegado entera, y entra la nueva. Si se
  // rechazara la nueva, bastaría con dejar 20 conexiones a medias para dejar fuera a GitHub, que envía el
  // cuerpo de una vez. Las que ya han llegado enteras se están procesando y no se cortan.
  const inFlight = new Set<InFlight>(); // en orden de llegada

  app.addHook('onRequest', async (request, reply) => {
    if (inFlight.size >= maxInFlight) {
      const oldest = [...inFlight].find((delivery) => !delivery.received);
      if (!oldest) {
        reply.header('connection', 'close'); // sin leer el cuerpo
        throw tooManyInFlight();
      }
      oldest.cut(tooManyInFlight());
    }
    const free = () => {
      clearTimeout(timer);
      inFlight.delete(delivery);
    };
    const delivery: InFlight = {
      received: false,
      cut: (error) => {
        free();
        // Cerrar la conexión es lo que suelta la memoria: el resto del cuerpo ya no se lee.
        void reply.header('connection', 'close').send(error);
      },
    };
    const timer = setTimeout(
      () =>
        delivery.cut(
          new HttpError(
            408,
            'BODY_TIMEOUT',
            tr('El cuerpo no ha llegado a tiempo', 'The request body did not arrive in time'),
          ),
        ),
      bodyTimeoutMs,
    );
    inFlight.add(delivery);
    request.raw.once('end', () => {
      delivery.received = true;
      clearTimeout(timer);
    });
    reply.raw.once('close', free);
  });

  function reject(request: FastifyRequest, reply: FastifyReply) {
    const limited = invalidIpLimiter.hit(request.ip);
    if (limited) {
      return reply.status(429).send({
        error: 'RATE_LIMITED',
        message: tr('Demasiadas peticiones no válidas', 'Too many invalid requests'),
      });
    }
    return reply
      .status(401)
      .send({ error: 'UNAUTHORIZED', message: tr('Firma no válida', 'Invalid signature') });
  }

  app.post<{ Params: Params }>(
    '/github/:projectId',
    { bodyLimit: BODY_LIMIT },
    async (request, reply) => {
      const body = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      const parsedId = projectIdSchema.safeParse(request.params.projectId);
      const projectId = parsedId.success ? parsedId.data : null;

      // ── 2-3. Proyecto, secreto y firma (mismo trabajo exista o no) ─────────────
      const [proj] = projectId
        ? await app.db.select().from(project).where(eq(project.id, projectId))
        : [];
      let secret = DUMMY_SECRET;
      let hasSecret = false;
      if (env.MASTER_KEY && proj?.webhookSecretEnc) {
        try {
          // Con el llavero: durante una rotación de la clave, los secretos aún sin rotar siguen valiendo.
          secret = decrypt(keyringFromEnv(env)!, proj.webhookSecretEnc, webhookSecretAad(proj.id));
          hasSecret = true;
        } catch {
          request.log.warn(
            { projectId: proj.id },
            tr(
              'no se pudo descifrar el secreto del webhook',
              'could not decrypt the webhook secret',
            ),
          );
        }
      } else if (env.MASTER_KEY && dummyEncrypted) {
        decrypt(keyringFromEnv(env)!, dummyEncrypted, webhookSecretAad(DUMMY_PROJECT_ID));
      }
      const signatureOk = webhookSignature.verify(
        body,
        header(request, 'x-hub-signature-256'),
        secret,
      );
      if (!proj || !hasSecret || !signatureOk) return reject(request, reply);

      // ── Firma válida: límite del proyecto ──────────────────────────────────────
      if (projectLimiter.hit(proj.id)) {
        return reply.status(429).send({
          error: 'RATE_LIMITED',
          message: tr(
            'Demasiadas entregas para este proyecto',
            'Too many deliveries for this project',
          ),
        });
      }
      const contentType = header(request, 'content-type') ?? '';
      if (!contentType.startsWith('application/json')) {
        return reply.status(415).send({
          error: 'UNSUPPORTED_MEDIA_TYPE',
          message: tr(
            'Configura el webhook con "Content type: application/json"',
            'Set up the webhook with "Content type: application/json"',
          ),
        });
      }

      // ── 4. Entrega única ────────────────────────────────────────────────────────
      const deliveryId = header(request, 'x-github-delivery') ?? '';
      const event = (header(request, 'x-github-event') ?? '').slice(0, 64);
      if (!DELIVERY_ID_REGEX.test(deliveryId) || !event) {
        return reply.status(400).send({
          error: 'BAD_REQUEST',
          message: tr('Faltan las cabeceras de GitHub', 'GitHub headers are missing'),
        });
      }
      // Una entrega repetida se descarta, salvo que la anterior no llegara a procesarse: la cola no respondió
      // (503) o la API murió a medias (lleva más de un minuto en `processing`). GitHub la reenvía con el mismo
      // GUID, y si se descartara, ese push no se desplegaría nunca.
      const inserted = await app.db
        .insert(webhookDelivery)
        .values({ id: deliveryId.toLowerCase(), projectId: proj.id, event })
        .onConflictDoUpdate({
          target: webhookDelivery.id,
          set: { event, outcome: 'processing', receivedAt: sql`now()` },
          setWhere: and(
            eq(webhookDelivery.projectId, proj.id),
            or(
              eq(webhookDelivery.outcome, 'queue_unavailable'),
              and(
                eq(webhookDelivery.outcome, 'processing'),
                lt(webhookDelivery.receivedAt, sql`now() - interval '1 minute'`),
              ),
            ),
          ),
        })
        .returning({ id: webhookDelivery.id });
      if (inserted.length === 0) return reply.status(200).send({ status: 'duplicate' });
      // Retención: las entregas de más de 30 días se borran.
      await app.db
        .delete(webhookDelivery)
        .where(
          lt(webhookDelivery.receivedAt, sql`now() - make_interval(days => ${RETENTION_DAYS})`),
        );

      const finish = async (
        status: number,
        outcome: WebhookOutcome,
        extra: { ref?: string; afterSha?: string; deploymentId?: string } = {},
      ) => {
        await app.db
          .update(webhookDelivery)
          .set({
            outcome,
            ref: extra.ref ?? null,
            afterSha: extra.afterSha ?? null,
            deploymentId: extra.deploymentId ?? null,
          })
          .where(eq(webhookDelivery.id, deliveryId.toLowerCase()));
        return reply.status(status).send({ status: outcome });
      };

      try {
        // ── 5. Eventos ────────────────────────────────────────────────────────────
        if (event === 'ping') {
          await app.db
            .update(project)
            .set({ webhookVerifiedAt: new Date() })
            .where(eq(project.id, proj.id));
          return await finish(200, 'ping');
        }
        if (event !== 'push') return await finish(202, 'ignored_event');

        let payload;
        try {
          payload = pushPayloadSchema.parse(JSON.parse(body.toString('utf8')));
        } catch {
          return await finish(400, 'invalid_payload');
        }
        const info = { ref: payload.ref.slice(0, 1024), afterSha: payload.after };
        if (payload.repository.full_name.toLowerCase() !== repoFullName(proj.repoUrl)) {
          return await finish(202, 'repo_mismatch', info);
        }
        // El ref solo se COMPARA con la rama configurada; nunca se pasa a git.
        if (!isBranchRef(payload.ref, proj.branch)) return await finish(202, 'ignored_ref', info);
        if (payload.deleted || payload.after === ZERO_SHA)
          return await finish(202, 'ignored_deleted', info);
        if (!proj.autoDeploy) return await finish(202, 'auto_deploy_off', info);
        if (await isStopped(proj.id)) return await finish(202, 'project_stopped', info);

        const created = await createWebhookDeployment(proj, payload.after);
        if (!created) return await finish(202, 'coalesced', info);
        try {
          await app.deployQueue.enqueue(created);
        } catch (error) {
          request.log.error(
            error,
            tr('no se pudo encolar el deploy del webhook', 'could not enqueue the webhook deploy'),
          );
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
            .where(eq(deployment.id, created));
          return await finish(503, 'queue_unavailable', { ...info, deploymentId: created });
        }
        return await finish(202, 'queued', { ...info, deploymentId: created });
      } catch (error) {
        // Error inesperado: se borra la entrega para que el reenvío de GitHub pueda procesarse.
        await app.db
          .delete(webhookDelivery)
          .where(eq(webhookDelivery.id, deliveryId.toLowerCase()));
        throw error;
      }
    },
  );

  // Proyecto parado a mano: tiene versiones detenidas y ninguna en marcha.
  async function isStopped(projectId: string): Promise<boolean> {
    const rows = await app.db
      .select({ status: deployment.status })
      .from(deployment)
      .where(
        and(
          eq(deployment.projectId, projectId),
          inArray(deployment.status, ['running', 'stopped']),
        ),
      );
    return rows.length > 0 && !rows.some((row) => row.status === 'running');
  }

  // Crea el deploy del push. Si hay otro activo (el índice único lo impide) o se están reemplazando los
  // datos de la BD (ver lib/deploy-guards.ts), marca el proyecto para que el worker despliegue una vez más al
  // terminar, y reintenta UNA vez por si aquello acabó justo entre medias (si no, el aviso podría quedarse
  // sin consumir; el tick del worker es la red de seguridad). Devuelve el id del deploy creado, o null si
  // queda pendiente.
  async function createWebhookDeployment(
    proj: typeof project.$inferSelect,
    afterSha: string,
  ): Promise<string | null> {
    const values = {
      projectId: proj.id,
      branch: proj.branch,
      port: proj.port,
      healthcheckPath: proj.healthcheckPath,
      trigger: 'webhook' as const,
      webhookAfterSha: afterSha,
    };
    const tryInsert = async () => {
      if (await isDatabaseBeingReplaced(app.db, proj.id)) return null;
      return app.db
        .insert(deployment)
        .values(values)
        .returning({ id: deployment.id })
        .then((rows) => rows[0]!.id)
        .catch((error: unknown) => {
          if (uniqueViolationConstraint(error) === 'deployment_one_active_per_project') return null;
          throw error;
        });
    };
    const first = await tryInsert();
    if (first) return first;
    await app.db.update(project).set({ redeployRequested: true }).where(eq(project.id, proj.id));
    const second = await tryInsert();
    if (second) {
      await app.db.update(project).set({ redeployRequested: false }).where(eq(project.id, proj.id));
    }
    return second;
  }
};
