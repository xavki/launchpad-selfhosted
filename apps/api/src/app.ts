import { tr } from '@launchpad/shared';
import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import type { Db } from '@launchpad/db';
import type { ApiError } from '@launchpad/shared';
import { getDummyHash } from './auth/password';
import { SESSION_COOKIE } from './auth/session';
import type { DeployQueue } from './deploy-queue';
import type { Env } from './env';
import type { LogStreamOptions } from './lib/log-stream';
import { registerLanguage } from './lib/language';
import { HttpError } from './lib/errors';
import { authRoutes } from './routes/auth';
import { databaseRoutes, type DatabaseOptions } from './routes/database';
import { backupDownloadRoutes, databaseBackupRoutes } from './routes/database-backups';
import { deploymentRoutes } from './routes/deployments';
import { envVarRoutes } from './routes/env-vars';
import { monitoringRoutes, type MonitoringOptions } from './routes/monitoring';
import { externalRouteRoutes } from './routes/external-routes';
import { servicesRoutes, type ServicesOptions } from './routes/services';
import { healthRoutes } from './routes/health';
import { projectRoutes } from './routes/projects';
import { webhookRoutes, type WebhookOptions } from './routes/webhooks';

declare module 'fastify' {
  interface FastifyInstance {
    db: Db;
    env: Env;
    deployQueue: DeployQueue;
  }
  interface FastifyRequest {
    admin: { id: number; username: string } | null;
  }
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export interface BuildAppOptions {
  db: Db;
  env: Env;
  deployQueue: DeployQueue;
  // true = nivel según el entorno; false = sin logs; o un destino concreto (los tests lo capturan).
  logger?: boolean | { stream: NodeJS.WritableStream };
  logStream?: Partial<LogStreamOptions>;
  monitoring?: MonitoringOptions;
  services?: ServicesOptions;
  database?: DatabaseOptions;
  webhooks?: WebhookOptions;
}

export async function buildApp({
  db,
  env,
  deployQueue,
  logger = true,
  logStream,
  monitoring,
  services,
  database,
  webhooks,
}: BuildAppOptions) {
  const app = Fastify({
    logger:
      logger === false
        ? false
        : {
            level: env.NODE_ENV === 'production' ? 'info' : 'debug',
            ...(logger === true ? {} : { stream: logger.stream }),
          },
    // La API solo recibe JSON pequeño: limitar el cuerpo reduce la superficie de abuso.
    bodyLimit: 64 * 1024,
    // Detrás de Caddy, request.ip (rate limit, logs) sale de X-Forwarded-For SOLO si la conexión viene
    // de una IP/red de TRUST_PROXY. Nunca `true`: cualquiera podría falsificar su IP con esa cabecera.
    trustProxy: env.TRUST_PROXY.length > 0 ? env.TRUST_PROXY : false,
  });

  // Precalcula el hash ficticio del login antes de aceptar peticiones (ver auth/password.ts).
  await getDummyHash();

  app.decorate('db', db);
  app.decorate('env', env);
  app.decorate('deployQueue', deployQueue);
  app.decorateRequest('admin', null);

  // Primero, para que también los errores de los demás hooks salgan en el idioma de la petición.
  registerLanguage(app);

  await app.register(helmet);
  await app.register(cookie);
  // global: false → el rate limit solo se aplica a las rutas que lo configuran (login).
  await app.register(rateLimit, {
    global: false,
    errorResponseBuilder: (_request, context) => {
      // context.after ya trae el tiempo escrito, pero en inglés.
      const seconds = Math.ceil(context.ttl / 1000);
      return new HttpError(
        429,
        'RATE_LIMITED',
        tr(
          `Demasiados intentos. Reintenta en ${seconds} ${seconds === 1 ? 'segundo' : 'segundos'}.`,
          `Too many attempts. Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`,
        ),
      );
    },
  });

  // Protección CSRF (además de la cookie SameSite=Strict), en peticiones que modifican datos:
  // 1. Un Origin distinto del panel se rechaza siempre.
  // 2. Si la petición trae cookie de sesión, además debe demostrar que viene del propio panel:
  //    Origin igual a WEB_ORIGIN o Sec-Fetch-Site: same-origin (ambas las pone el navegador y una
  //    web ajena no puede falsificarlas). Así se cubren navegadores o extensiones que omiten Origin.
  // Sin cookie (curl, scripts, el propio login) no hay sesión que secuestrar y no se exige nada más.
  // El hook de @fastify/cookie está registrado antes, así que request.cookies ya está parseado.
  app.addHook('onRequest', async (request) => {
    if (SAFE_METHODS.has(request.method)) return;
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== env.WEB_ORIGIN) {
      throw new HttpError(403, 'CSRF_REJECTED', tr('Origen no permitido', 'Origin not allowed'));
    }
    const hasSessionCookie = request.cookies[SESSION_COOKIE] !== undefined;
    const sameOrigin =
      origin === env.WEB_ORIGIN || request.headers['sec-fetch-site'] === 'same-origin';
    if (hasSessionCookie && !sameOrigin) {
      throw new HttpError(
        403,
        'CSRF_REJECTED',
        tr(
          'Petición con sesión sin origen verificable',
          'Request with a session but no verifiable origin',
        ),
      );
    }
  });

  app.setErrorHandler<FastifyError | HttpError>((error, request, reply) => {
    if (error instanceof HttpError) {
      const body: ApiError = { error: error.code, message: error.message };
      if (error.issues) body.issues = error.issues;
      return reply.status(error.statusCode).send(body);
    }
    // Errores 4xx de Fastify (JSON malformado, content-type no soportado, cuerpo demasiado grande...).
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      const body: ApiError = { error: error.code ?? 'BAD_REQUEST', message: error.message };
      return reply.status(status).send(body);
    }
    // Errores inesperados: se registran completos, pero al cliente no se le filtran detalles internos.
    request.log.error(error);
    const body: ApiError = {
      error: 'INTERNAL_ERROR',
      message: tr('Error interno del servidor', 'Internal server error'),
    };
    return reply.status(500).send(body);
  });

  app.setNotFoundHandler((_request, reply) => {
    const body: ApiError = {
      error: 'NOT_FOUND',
      message: tr('Ruta no encontrada', 'Route not found'),
    };
    return reply.status(404).send(body);
  });

  await app.register(healthRoutes, { prefix: '/api' });
  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(projectRoutes, { prefix: '/api/projects' });
  await app.register(envVarRoutes, { prefix: '/api/projects' });
  await app.register(databaseRoutes, { prefix: '/api/projects', ...database });
  await app.register(databaseBackupRoutes, { prefix: '/api/projects' });
  await app.register(backupDownloadRoutes, { prefix: '/api' });
  await app.register(deploymentRoutes, { prefix: '/api', logStream });
  await app.register(monitoringRoutes, { prefix: '/api', ...monitoring });
  await app.register(servicesRoutes, { prefix: '/api', ...services });
  await app.register(externalRouteRoutes, { prefix: '/api' });
  // Sin sesión (lo llama GitHub): plugin aparte, con su propio parser de cuerpo y sus límites.
  await app.register(webhookRoutes, { prefix: '/api/webhooks', ...webhooks });

  return app;
}
