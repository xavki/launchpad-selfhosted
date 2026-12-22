import { sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { adminUser, createDb, type Db } from '@launchpad/db';
import { buildApp, type BuildAppOptions } from '../src/app';
import { createDeployQueue, type DeployQueue } from '../src/deploy-queue';
import { hashPassword } from '../src/auth/password';
import { loadEnv } from '../src/env';

export const ADMIN = { username: 'admin', password: 'una-contraseña-larga' };
export const WEB_ORIGIN = 'http://localhost:5173';

export function testDatabaseUrl(): string {
  const url = process.env.DATABASE_URL_TEST;
  if (!url) throw new Error('Falta DATABASE_URL_TEST (ver .env.example)');
  // Salvaguarda: nunca vaciar una BD que no sea de tests.
  if (!new URL(url).pathname.endsWith('_test')) {
    throw new Error('DATABASE_URL_TEST debe apuntar a una BD cuyo nombre termine en _test');
  }
  return url;
}

export function testRedisUrl(): string {
  const url = process.env.REDIS_URL_TEST;
  if (!url) throw new Error('Falta REDIS_URL_TEST (ver .env.example)');
  // Salvaguarda: los tests vacían la BD de Redis, así que nunca la 0 (la de desarrollo).
  const dbIndex = Number(new URL(url).pathname.slice(1));
  if (!Number.isInteger(dbIndex) || dbIndex < 1) {
    throw new Error('REDIS_URL_TEST debe indicar una BD de Redis distinta de la 0 (p. ej. /1)');
  }
  return url;
}

export interface TestContext {
  app: FastifyInstance;
  db: Db;
  close: () => Promise<void>;
}

export interface TestContextOptions {
  env?: Record<string, string>;
  deployQueue?: DeployQueue;
  logStream?: BuildAppOptions['logStream'];
  monitoring?: BuildAppOptions['monitoring'];
  services?: BuildAppOptions['services'];
  database?: BuildAppOptions['database'];
  webhooks?: BuildAppOptions['webhooks'];
  logger?: BuildAppOptions['logger'];
}

export async function createTestContext(options: TestContextOptions = {}) {
  const env = loadEnv({
    NODE_ENV: 'test',
    DATABASE_URL: testDatabaseUrl(),
    REDIS_URL: testRedisUrl(),
    WEB_ORIGIN,
    ...options.env,
  });
  const { db, close: closeDb } = createDb(env.DATABASE_URL);
  const deployQueue = options.deployQueue ?? createDeployQueue(env.REDIS_URL);
  const app = await buildApp({
    db,
    env,
    deployQueue,
    logger: options.logger ?? false,
    logStream: options.logStream,
    monitoring: options.monitoring,
    services: options.services,
    database: options.database,
    webhooks: options.webhooks,
  });
  await app.ready();
  return {
    app,
    db,
    close: async () => {
      await app.close();
      await deployQueue.close();
      await closeDb();
    },
  } satisfies TestContext;
}

export async function resetDb(db: Db): Promise<void> {
  await db.execute(sql`TRUNCATE deployment, project, session, admin_user RESTART IDENTITY CASCADE`);
}

// Conexión directa a la BD de Redis de tests (para simular al worker y para vaciarla).
export function createTestRedis(): Redis {
  return new Redis(testRedisUrl(), { maxRetriesPerRequest: 1 });
}

export async function seedAdmin(db: Db): Promise<void> {
  await db.insert(adminUser).values({
    username: ADMIN.username,
    passwordHash: await hashPassword(ADMIN.password),
  });
}

// Hace login y devuelve la cabecera Cookie lista para reutilizar en otras peticiones.
export async function loginCookie(app: FastifyInstance): Promise<string> {
  const response = await app.inject({ method: 'POST', url: '/api/auth/login', payload: ADMIN });
  if (response.statusCode !== 200) throw new Error(`Login falló: ${response.statusCode}`);
  const cookie = response.cookies.find((c) => c.name === '__Host-lp_session');
  if (!cookie) throw new Error('El login no devolvió cookie de sesión');
  return `${cookie.name}=${cookie.value}`;
}
