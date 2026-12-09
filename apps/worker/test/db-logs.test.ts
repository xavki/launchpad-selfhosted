import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { managedDatabase } from '@launchpad/db';
import { dbLogInterestKey, dbLogStreamKey, managedDbContainerName } from '@launchpad/shared';
import { encrypt, managedDbPasswordAad } from '@launchpad/shared/crypto';
import { randomBytes } from 'node:crypto';
import { DbLogManager } from '../src/db-logs';
import { execIn } from '../src/docker-exec';
import { createManagedDb, ensureAppRole } from '../src/managed-db';
import { insertManagedDb, TEST_KEYS } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Logs de la BD gestionada en vivo (cierre de la Fase 7), con Docker y Postgres REALES: reutiliza el
// mecanismo de interés/seguimiento, el freno y el ocultador de los logs de la app (Fase 6), pero ocultando
// la contraseña del rol de la app (y la URL) en vez de las variables de la app. La mutación (quitar el
// ocultador) se comprobó a mano, igual que las demás mutaciones del proyecto: ver el informe de cierre.

const ctx = createRuntimeContext();

function deps() {
  return { db: ctx.db, docker: ctx.docker, keys: TEST_KEYS, dbConfig: ctx.deps().config.db };
}

async function readyDb() {
  const proj = await ctx.newProject();
  const password = await insertManagedDb(ctx.db, proj.id);
  expect(await createManagedDb(deps(), proj.id)).toBe('ready');
  return { proj, password, container: managedDbContainerName(proj.id) };
}

// Hace fallar una consulta QUE MENCIONA la contraseña, como el rol de la app (no el superusuario): Postgres
// registra el "STATEMENT:" con el texto literal en su log de servidor por defecto (log_min_error_statement
// = error). Es el comportamiento por defecto de la imagen, sin configuración especial.
async function failWithPassword(
  container: string,
  password: string,
  user = 'app',
  database = 'app',
) {
  await execIn(ctx.docker, container, [
    'psql',
    '-X',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    user,
    '-d',
    database,
    '-c',
    `select '${password}' from no_such_table`,
  ]);
}

async function until(check: () => Promise<boolean> | boolean, timeoutMs = 20_000, stepMs = 300) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('condición no cumplida a tiempo');
}

beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());
beforeEach(async () => {
  await ctx.reset();
});

describe('logs de la BD en vivo', () => {
  it('solo mientras alguien mira, con la contraseña del rol de la app oculta', async () => {
    const { proj, password, container } = await readyDb();
    const manager = new DbLogManager({
      db: ctx.db,
      docker: ctx.docker,
      redis: ctx.redis,
      keys: TEST_KEYS,
    });

    await manager.tick();
    expect(manager.active).toEqual([]);

    await ctx.redis.set(dbLogInterestKey(proj.id), '1', 'EX', 30);
    await manager.tick();
    expect(manager.active).toEqual([proj.id]);

    await failWithPassword(container, password);
    await until(async () => (await ctx.redis.xlen(dbLogStreamKey(proj.id))) >= 1);
    const entries = await ctx.redis.xrange(dbLogStreamKey(proj.id), '-', '+');
    const text = JSON.stringify(entries);
    expect(text).toContain('STATEMENT');
    expect(text).toContain('[oculto:DATABASE_URL_PASSWORD]');
    expect(text).not.toContain(password);

    await ctx.redis.del(dbLogInterestKey(proj.id));
    await manager.tick();
    expect(manager.active).toEqual([]);
    manager.stopAll();
  });

  it('una rotación de contraseña reinicia el seguidor con el ocultador nuevo', async () => {
    const { proj, password: oldPassword, container } = await readyDb();
    const manager = new DbLogManager({
      db: ctx.db,
      docker: ctx.docker,
      redis: ctx.redis,
      keys: TEST_KEYS,
    });
    await ctx.redis.set(dbLogInterestKey(proj.id), '1', 'EX', 30);
    await manager.tick();
    expect(manager.active).toEqual([proj.id]);

    // Rota la contraseña como lo hace el job db-rotate: cambia el rol en Postgres y la fila cifrada.
    const newPassword = randomBytes(32).toString('base64url');
    await ensureAppRole(ctx.docker, container, newPassword);
    await ctx.db
      .update(managedDatabase)
      .set({
        appPasswordEnc: encrypt(TEST_KEYS.current, newPassword, managedDbPasswordAad(proj.id)),
      })
      .where(eq(managedDatabase.projectId, proj.id));

    // El siguiente tick debe reiniciar el seguidor (la contraseña cifrada cambió).
    await manager.tick();
    expect(manager.active).toEqual([proj.id]);

    await failWithPassword(container, newPassword);
    await until(async () => (await ctx.redis.xlen(dbLogStreamKey(proj.id))) >= 1);
    const text = JSON.stringify(await ctx.redis.xrange(dbLogStreamKey(proj.id), '-', '+'));
    expect(text).toContain('[oculto:DATABASE_URL_PASSWORD]');
    expect(text).not.toContain(newPassword);
    // La contraseña antigua ya no es válida: no debería aparecer tampoco (defensa en profundidad).
    expect(text).not.toContain(oldPassword);
    manager.stopAll();
  });
});
