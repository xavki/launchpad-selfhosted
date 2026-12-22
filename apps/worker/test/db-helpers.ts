import type Docker from 'dockerode';
import { eq, isNull } from 'drizzle-orm';
import { expect } from 'vitest';
import { databaseBackup, managedDatabase } from '@launchpad/db';
import { managedDbContainerName, managedDbVolumeName } from '@launchpad/shared';
import { Alerter } from '../src/alerts';
import type { BackupDeps } from '../src/db-backup';
import { execIn } from '../src/docker-exec';
import { createManagedDb } from '../src/managed-db';
import { insertManagedDb, TEST_KEYS } from './helpers';
import type { createRuntimeContext } from './runtime-context';

// Utilidades de los tests de la BD gestionada, con Docker y Postgres reales.
export function createDbHelpers(ctx: ReturnType<typeof createRuntimeContext>) {
  function deps(overrides: Partial<BackupDeps> = {}): BackupDeps {
    const config = ctx.deps().config;
    return {
      db: ctx.db,
      docker: ctx.docker,
      keys: TEST_KEYS,
      dbConfig: config.db,
      backup: config.backup,
      ...overrides,
    };
  }

  // Avisos reales (se guardan en Postgres), sin Discord.
  const alerter = () =>
    new Alerter({ db: ctx.db, keys: TEST_KEYS, webhookUrl: null, panelUrl: null, log: () => {} });

  async function readyDb(overrides: Parameters<typeof insertManagedDb>[2] = {}) {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id, overrides);
    expect(await createManagedDb(deps(), proj.id)).toBe('ready');
    return { proj, container: managedDbContainerName(proj.id) };
  }

  // SQL como el ROL DE LA APP (como lo haría la app: sus tablas son suyas), por el socket local.
  async function sqlApp(container: string, query: string): Promise<string> {
    const cmd = ['psql', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-U', 'app', '-d', 'app'];
    const r = await execIn(ctx.docker, container, [...cmd, '-c', query]);
    if (r.code !== 0) throw new Error(`psql como app falló: ${r.stderr}`);
    return r.stdout.trim();
  }

  // Suma de comprobación de una tabla: si cambia un solo valor, cambia.
  const checksum = (container: string, table: string) =>
    sqlApp(
      container,
      `SELECT count(*) || ':' || md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) FROM ${table} t;`,
    );

  const tableExists = async (container: string, table: string) =>
    (await sqlApp(container, `SELECT count(*) FROM pg_tables WHERE tablename = '${table}';`)) ===
    '1';

  async function seed(container: string) {
    await sqlApp(
      container,
      "CREATE TABLE clientes (id int PRIMARY KEY, nombre text, alta timestamptz DEFAULT now()); INSERT INTO clientes (id, nombre) SELECT g, 'cliente ' || g FROM generate_series(1, 500) g; CREATE INDEX clientes_nombre ON clientes (nombre);",
    );
  }

  async function dbRow(projectId: string) {
    const [row] = await ctx.db
      .select()
      .from(managedDatabase)
      .where(eq(managedDatabase.projectId, projectId));
    return row!;
  }

  const setDb = (projectId: string, values: Partial<typeof managedDatabase.$inferInsert>) =>
    ctx.db.update(managedDatabase).set(values).where(eq(managedDatabase.projectId, projectId));

  async function backups(projectId: string | null) {
    return ctx.db
      .select()
      .from(databaseBackup)
      .where(
        projectId ? eq(databaseBackup.projectId, projectId) : isNull(databaseBackup.projectId),
      );
  }

  const volumeExists = (projectId: string) =>
    ctx.docker
      .getVolume(managedDbVolumeName(projectId))
      .inspect()
      .then(
        () => true,
        () => false,
      );

  // Pierde los datos, como al montar un servidor nuevo: ni contenedor ni volumen.
  async function loseServer(projectId: string) {
    await ctx.docker.getContainer(managedDbContainerName(projectId)).remove({ force: true });
    await ctx.docker.getVolume(managedDbVolumeName(projectId)).remove();
  }

  // Docker real, salvo que las PRIMERAS órdenes que cumplan `match` (una, si no se dice) fallan al lanzarse (se corta
  // la conexión con Docker) o se quedan colgadas (el worker muere justo ahí y nadie termina la operación).
  function dockerBreaking(
    match: (cmd: string[]) => boolean,
    how: 'throw' | 'hang',
    times = 1,
  ): Docker {
    let left = times;
    return new Proxy(ctx.docker, {
      get(target, prop) {
        const value = Reflect.get(target, prop) as unknown;
        if (prop !== 'getContainer') return value;
        return (id: string) => {
          const container = target.getContainer(id);
          const exec = container.exec.bind(container);
          container.exec = (async (options: Docker.ExecCreateOptions) => {
            if (left > 0 && match(options.Cmd ?? [])) {
              left--;
              if (how === 'throw') throw new Error('socket hang up');
              await new Promise(() => {});
            }
            return exec(options);
          }) as typeof container.exec;
          return container;
        };
      },
    });
  }
  // La carga del dump (pg_restore en una sola transacción), que va después de vaciar la BD.
  const isLoad = (cmd: string[]) => cmd.includes('--single-transaction');

  return {
    deps,
    alerter,
    readyDb,
    sqlApp,
    checksum,
    tableExists,
    seed,
    dbRow,
    setDb,
    backups,
    volumeExists,
    loseServer,
    dockerBreaking,
    isLoad,
  };
}
