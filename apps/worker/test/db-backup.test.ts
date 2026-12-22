import { createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  alert,
  databaseBackup,
  databaseEvent,
  deployment,
  managedDatabase,
  project,
} from '@launchpad/db';
import { managedDbVolumeName, MANAGED_DB_IMAGE } from '@launchpad/shared';
import {
  applyRetention,
  backupAll,
  createBackup,
  importDump,
  manualBackup,
  projectsMissingBackup,
  restoreBackup,
  safeFile,
  upgradeMinor,
} from '../src/db-backup';
import { handleDbJob } from '../src/db-jobs';
import { recoverDbOperations } from '../src/db-recovery';
import { execIn } from '../src/docker-exec';
import { projectNetworkName } from '../src/docker-resources';
import { KeyedLock } from '../src/lock';
import { reconcileAll } from '../src/reconcile';
import { consumePendingRedeploys } from '../src/redeploy';
import { cleanupProject } from '../src/runtime';
import { createDbHelpers } from './db-helpers';
import { failingOnce, fixtureClone, insertManagedDb } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Copias, restauración, importación y actualización de la BD gestionada (Fase 7b). Con Docker y Postgres
// reales: las restauraciones se comprueban de verdad (filas y suma de comprobación de los datos).

const ctx = createRuntimeContext();
// Fijada por digest (índice multi-arch): desde la Fase 9d el worker solo ejecuta imágenes con digest.
const OLD_MINOR_IMAGE =
  'postgres:17.11-alpine@sha256:e5d2edd28b1f8d40a0a6c0c9cdc545b19b56a0d5d88f94bc11a97d970d4700d0';
const NEWER_MAJOR_IMAGE = 'postgres:18-alpine';
const sources: string[] = [];
const {
  deps,
  alerter,
  readyDb,
  sqlApp,
  checksum,
  seed,
  dbRow,
  setDb,
  backups,
  volumeExists,
  loseServer,
  dockerBreaking,
  isLoad,
} = createDbHelpers(ctx);

async function ensureImage(image: string) {
  const exists = await ctx.docker
    .getImage(image)
    .inspect()
    .then(
      () => true,
      () => false,
    );
  if (exists) return;
  const stream = await ctx.docker.pull(image);
  await new Promise((resolve) => ctx.docker.modem.followProgress(stream, resolve));
}

// Postgres «de origen», fuera de Launchpad: el de una app que ya existía antes de traerla.
async function sourceDb(image: string): Promise<string> {
  await ensureImage(image);
  const name = `lp-test-origen-${randomUUID().slice(0, 8)}`;
  const container = await ctx.docker.createContainer({
    name,
    Image: image,
    Env: ['POSTGRES_PASSWORD=origen-solo-test', 'POSTGRES_DB=nebula'],
    Labels: { 'launchpad.test': 'true' },
  });
  sources.push(name);
  await container.start();
  for (let i = 0; i < 60; i++) {
    const r = await execIn(ctx.docker, name, [
      'psql',
      '-U',
      'postgres',
      '-d',
      'nebula',
      '-tAc',
      "select current_setting('listen_addresses')",
    ]);
    if (r.code === 0 && r.stdout.trim() === '*') return name;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error('la BD de origen no arranca');
}

async function dumpFrom(container: string, args: string[], importId: string) {
  const file = safeFile(deps().backup.importsDir, importId);
  await mkdir(deps().backup.importsDir, { recursive: true });
  const out = createWriteStream(file);
  const finished = new Promise((resolve) => out.on('finish', resolve));
  const result = await execIn(
    ctx.docker,
    container,
    ['pg_dump', '-U', 'postgres', '-d', 'nebula', ...args],
    { stdout: out },
  );
  out.end();
  await finished;
  expect(result.code, result.stderr).toBe(0);
  return file;
}

beforeAll(async () => {
  await ctx.setup();
  await ensureImage(MANAGED_DB_IMAGE);
}, 300_000);
afterAll(async () => {
  for (const name of sources)
    await ctx.docker
      .getContainer(name)
      .remove({ force: true })
      .catch(() => {});
  await ctx.teardown();
}, 120_000);
beforeEach(() => ctx.reset(), 120_000);

describe('copias', () => {
  it('copia manual: fichero verificado (pg_restore --list), tamaño, sha256 y versión; libera la operación', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    await ctx.db
      .update(managedDatabase)
      .set({ operation: 'backup' })
      .where(eq(managedDatabase.projectId, proj.id));
    const [queued] = await ctx.db
      .insert(databaseBackup)
      .values({ projectId: proj.id, projectName: proj.name, kind: 'manual' })
      .returning();
    expect(await manualBackup(deps(), proj.id, queued!.id)).toBe('ok');
    const [row] = await ctx.db
      .select()
      .from(databaseBackup)
      .where(eq(databaseBackup.id, queued!.id));
    expect(row).toMatchObject({ status: 'ok', kind: 'manual', expiresAt: null, error: null });
    expect(row!.pgVersion).toMatch(/^17\./);
    const file = safeFile(deps().backup.backupsDir, row!.id);
    expect((await stat(file)).size).toBe(row!.sizeBytes);
    expect((await readFile(file)).subarray(0, 5).toString()).toBe('PGDMP');
    const { createHash } = await import('node:crypto');
    expect(
      createHash('sha256')
        .update(await readFile(file))
        .digest('hex'),
    ).toBe(row!.sha256);
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o640);
    expect((await dbRow(proj.id)).operation).toBeNull();
  });

  it('si la copia falla: queda «failed» (nunca ok), sin fichero, con evento y alerta', async () => {
    const { proj, container } = await readyDb();
    await ctx.docker.getContainer(container).stop();
    const result = await createBackup(
      deps({ alerter: alerter() }),
      { projectId: proj.id, ownerProjectId: proj.id, projectName: proj.name },
      'manual',
    );
    expect(result.ok).toBe(false);
    const [row] = await backups(proj.id);
    expect(row).toMatchObject({ status: 'failed' });
    expect(row!.error).toMatch(/no está en marcha/);
    await expect(stat(safeFile(deps().backup.backupsDir, row!.id))).rejects.toThrow();
    expect(
      (await ctx.db.select().from(alert).where(eq(alert.projectId, proj.id))).map((a) => a.kind),
    ).toEqual(['backup_failed']);
    const events = await ctx.db
      .select()
      .from(databaseEvent)
      .where(eq(databaseEvent.projectId, proj.id));
    expect(events.map((e) => e.kind)).toContain('backup_failed');
  });

  // Con la fila ya creada (la API la encola), la primera escritura es marcarla en marcha; sin ella, el resultado.
  it.each([
    { cuando: 'al empezar', queued: true },
    { cuando: 'al apuntar el resultado', queued: false },
  ])(
    'si Postgres no responde $cuando, se reintenta: la copia no se pierde',
    async ({ queued }) => {
      const { proj, container } = await readyDb();
      await seed(container);
      const row = { projectId: proj.id, projectName: proj.name, kind: 'manual' as const };
      const [copy] = queued ? await ctx.db.insert(databaseBackup).values(row).returning() : [];
      let armed = true;
      const flaky = new Proxy(ctx.db, {
        get(target, prop) {
          if (prop === 'update' && armed) {
            armed = false;
            throw new Error('Connection terminated unexpectedly');
          }
          return Reflect.get(target, prop) as unknown;
        },
      });
      const result = await createBackup(
        deps({ db: flaky }),
        { projectId: proj.id, ownerProjectId: proj.id, projectName: proj.name },
        'manual',
        copy?.id,
      );
      expect(result).toMatchObject({ ok: true });
      expect((await backups(proj.id))[0]).toMatchObject({ status: 'ok' });
      expect((await stat(safeFile(deps().backup.backupsDir, result.id))).size).toBeGreaterThan(0);
    },
    30_000,
  );
});

// Un fichero que no se puede abrir es un error de esa operación. Si nadie lo recoge, se lleva por delante al
// worker entero (y con él, el deploy en curso).
describe('ficheros que no se pueden abrir', () => {
  it('si no se puede crear el de la copia, queda «failed» y el worker sigue', async () => {
    const { proj } = await readyDb();
    const [queued] = await ctx.db
      .insert(databaseBackup)
      .values({ projectId: proj.id, projectName: proj.name, kind: 'manual' })
      .returning();
    // Donde iría el fichero hay un directorio.
    await mkdir(safeFile(deps().backup.backupsDir, queued!.id), { recursive: true });
    expect(await manualBackup(deps(), proj.id, queued!.id)).toMatch(/^failed: .*EISDIR/);
    expect((await backups(proj.id))[0]).toMatchObject({ status: 'failed' });
  });

  it('si ya no está el dump que se iba a importar, la importación falla y la BD queda libre', async () => {
    const { proj } = await readyDb();
    await setDb(proj.id, { operation: 'import' });
    expect(await importDump(deps(), proj.id, randomUUID())).toMatch(/^failed: .*ENOENT/);
    expect((await dbRow(proj.id)).operation).toBeNull();
    // Un error sin recoger llegaría aquí, con la operación ya terminada.
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
});

describe('disco lleno', () => {
  // /dev/full: el propio kernel responde ENOSPC a cada escritura.
  it.skipIf(process.platform !== 'linux')(
    'si se llena el disco durante la copia, queda «failed» con su aviso y la BD libre (el worker no se cae)',
    async () => {
      const { proj, container } = await readyDb();
      await seed(container);
      await setDb(proj.id, { operation: 'backup' });
      const [queued] = await ctx.db
        .insert(databaseBackup)
        .values({ projectId: proj.id, projectName: proj.name, kind: 'manual' })
        .returning();
      const file = safeFile(deps().backup.backupsDir, queued!.id);
      await mkdir(deps().backup.backupsDir, { recursive: true });
      await symlink('/dev/full', file);
      const result = await manualBackup(deps({ alerter: alerter() }), proj.id, queued!.id);
      expect(result).toMatch(/^failed: .*No queda espacio en el disco/);
      expect((await backups(proj.id))[0]).toMatchObject({ status: 'failed' });
      await expect(lstat(file)).rejects.toThrow();
      expect((await dbRow(proj.id)).operation).toBeNull();
      expect((await ctx.db.select().from(alert)).map((a) => a.kind)).toEqual(['backup_failed']);
    },
    30_000,
  );
});

describe('verificación de cada copia', () => {
  it('una copia que no se puede leer (corrupta tras el volcado) queda «failed» y sin fichero', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    const corrupt = {
      ...deps(),
      hooks: { afterDump: (file: string) => writeFile(file, 'PGDMP basura') },
    };
    const result = await createBackup(
      corrupt,
      { projectId: proj.id, ownerProjectId: proj.id, projectName: proj.name },
      'manual',
    );
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/no se puede leer con pg_restore/);
    const [row] = await backups(proj.id);
    expect(row).toMatchObject({ status: 'failed' });
    await expect(stat(safeFile(deps().backup.backupsDir, row!.id))).rejects.toThrow();
  });
});

describe('restaurar (de verdad)', () => {
  it('copia → se modifican los datos → restaurar: vuelven exactamente (filas y suma de comprobación); hay copia previa', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    const before = await checksum(container, 'clientes');
    const backup = await createBackup(
      deps(),
      { projectId: proj.id, ownerProjectId: proj.id, projectName: proj.name },
      'manual',
    );
    expect(backup.ok).toBe(true);

    await sqlApp(
      container,
      "DELETE FROM clientes WHERE id > 100; UPDATE clientes SET nombre = 'cambiado' WHERE id = 1; CREATE TABLE basura (x int);",
    );
    expect(await checksum(container, 'clientes')).not.toBe(before);

    await ctx.db
      .update(managedDatabase)
      .set({ operation: 'restore' })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(await restoreBackup(deps(), proj.id, backup.id)).toBe('restored');
    expect(await checksum(container, 'clientes')).toBe(before);
    // Reemplaza: lo que no estaba en la copia desaparece.
    expect(
      await sqlApp(container, "SELECT count(*) FROM pg_tables WHERE tablename = 'basura';"),
    ).toBe('0');
    // El índice también vuelve.
    expect(
      await sqlApp(
        container,
        "SELECT count(*) FROM pg_indexes WHERE indexname = 'clientes_nombre';",
      ),
    ).toBe('1');
    const kinds = (await backups(proj.id)).map((b) => b.kind).sort();
    expect(kinds).toEqual(['manual', 'pre_restore']);
    expect((await dbRow(proj.id)).operation).toBeNull();
  });

  it('una copia restaura en una BD NUEVA y vacía (como tras perder la anterior)', async () => {
    const a = await readyDb();
    await seed(a.container);
    const before = await checksum(a.container, 'clientes');
    const backup = await createBackup(
      deps(),
      { projectId: a.proj.id, ownerProjectId: a.proj.id, projectName: a.proj.name },
      'manual',
    );
    const b = await readyDb();
    const importId = randomUUID();
    await mkdir(deps().backup.importsDir, { recursive: true });
    await copyFile(
      safeFile(deps().backup.backupsDir, backup.id),
      safeFile(deps().backup.importsDir, importId),
    );
    expect(await importDump(deps(), b.proj.id, importId)).toBe('imported');
    expect(await checksum(b.container, 'clientes')).toBe(before);
  });

  it('si el fichero de la copia ha cambiado (sha256 distinto), no se restaura nada', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    const backup = await createBackup(
      deps(),
      { projectId: proj.id, ownerProjectId: proj.id, projectName: proj.name },
      'manual',
    );
    await sqlApp(container, 'DELETE FROM clientes WHERE id > 10;');
    const file = safeFile(deps().backup.backupsDir, backup.id);
    const content = await readFile(file);
    content[content.length - 10] = content[content.length - 10]! ^ 0xff;
    await writeFile(file, content);
    expect(await restoreBackup(deps(), proj.id, backup.id)).toMatch(/sha256 distinto/);
    expect(await sqlApp(container, 'SELECT count(*) FROM clientes;')).toBe('10');
  });

  it('si la carga se corta (conexión con Docker perdida) después de vaciar, se recupera la copia previa', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    const backup = await createBackup(
      deps(),
      { projectId: proj.id, ownerProjectId: proj.id, projectName: proj.name },
      'manual',
    );
    await sqlApp(container, 'DELETE FROM clientes WHERE id > 100;');
    const before = await checksum(container, 'clientes');
    // Tampoco llegan las órdenes siguientes, como cuando la propia carga hace que la BD se reinicie: se la espera.
    let cut = false;
    const docker = dockerBreaking((cmd) => (cut ||= isLoad(cmd)), 'throw', 4);
    const result = await restoreBackup(deps({ docker }), proj.id, backup.id);
    expect(result).toMatch(/^failed: .*socket hang up\. La base de datos se ha dejado como estaba/);
    expect(await checksum(container, 'clientes')).toBe(before);
    expect(await dbRow(proj.id)).toMatchObject({ operation: null, undoBackupId: null });
  });

  it('si tampoco se puede volver a cargar la copia previa, no se da por perdida: lo repite la vuelta periódica', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    const backup = await createBackup(
      deps(),
      { projectId: proj.id, ownerProjectId: proj.id, projectName: proj.name },
      'manual',
    );
    await sqlApp(container, 'DELETE FROM clientes WHERE id > 100;');
    const before = await checksum(container, 'clientes');
    await setDb(proj.id, { operation: 'restore' });
    const broken = deps({ docker: dockerBreaking(isLoad, 'throw', 2) });
    await expect(restoreBackup(broken, proj.id, backup.id)).rejects.toThrow(/socket hang up/);
    const half = await dbRow(proj.id);
    expect(half).toMatchObject({ operation: 'restore', dataLostAt: null });
    expect(half.undoBackupId).not.toBeNull();
    expect(half.error).toMatch(/^No se pudo restaurar: .*socket hang up/);

    // Sin trabajo en la cola y pasado su margen: lo que encuentra la vuelta de cada minuto.
    await setDb(proj.id, { updatedAt: new Date(Date.now() - 5 * 60_000) });
    const recovery = { ...deps(), locks: new KeyedLock() };
    const emptyQueue = { getJobs: async () => [] };
    expect(await recoverDbOperations(recovery, emptyQueue, () => {}, { startup: false })).toBe(1);
    expect(await checksum(container, 'clientes')).toBe(before);
    const after = await dbRow(proj.id);
    expect(after).toMatchObject({ operation: null, undoBackupId: null, dataLostAt: null });
    expect(after.error).toMatch(/^No se pudo restaurar: .*se ha dejado como estaba/);
  });

  it('si se restaura pero no se puede anotar en el historial, no dice que ha fallado', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    const backup = await createBackup(
      deps(),
      { projectId: proj.id, ownerProjectId: proj.id, projectName: proj.name },
      'manual',
    );
    const saved = await checksum(container, 'clientes');
    await sqlApp(container, 'DELETE FROM clientes;');
    await setDb(proj.id, { operation: 'restore' });
    const noHistory = new Proxy(ctx.db, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]): unknown => {
          if (prop === 'insert' && args[0] === databaseEvent) throw new Error('ECONNREFUSED');
          return Reflect.apply(value, target, args);
        };
      },
    });
    await restoreBackup(deps({ db: noHistory }), proj.id, backup.id).catch(() => {});
    expect(await checksum(container, 'clientes')).toBe(saved);
    expect(await dbRow(proj.id)).toMatchObject({ operation: null, error: null });
  });

  it('si la app tiene una transacción abierta, no se queda esperando: la corta y restaura', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    const before = await checksum(container, 'clientes');
    const backup = await createBackup(
      deps(),
      { projectId: proj.id, ownerProjectId: proj.id, projectName: proj.name },
      'manual',
    );
    // Una transacción que ha leído la tabla y no termina bloquea cualquier DROP.
    const open = execIn(ctx.docker, container, [
      'psql',
      '-X',
      '-U',
      'app',
      '-d',
      'app',
      '-c',
      'BEGIN; SELECT count(*) FROM clientes; SELECT pg_sleep(600);',
    ]).catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await restoreBackup(deps(), proj.id, backup.id)).toBe('restored');
    expect(await checksum(container, 'clientes')).toBe(before);
    await open;
  }, 60_000);

  it('una copia de OTRO proyecto no se restaura aquí', async () => {
    const a = await readyDb();
    const b = await readyDb();
    const backup = await createBackup(
      deps(),
      { projectId: a.proj.id, ownerProjectId: a.proj.id, projectName: a.proj.name },
      'manual',
    );
    expect(await restoreBackup(deps(), b.proj.id, backup.id)).toMatch(/no es de este proyecto/);
  });
});

describe('servidor nuevo (sin contenedor ni volumen)', () => {
  it('la BD se crea de nuevo, vacía y utilizable; se marca, se avisa y una copia se restaura', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    const before = await checksum(container, 'clientes');
    const backup = await createBackup(
      deps(),
      { projectId: proj.id, ownerProjectId: proj.id, projectName: proj.name },
      'scheduled',
    );
    await loseServer(proj.id);

    await reconcileAll({ ...ctx.deps(), alerter: alerter(), dbLocks: new KeyedLock() }, () => {});
    const lost = await dbRow(proj.id);
    expect(lost).toMatchObject({ status: 'ready', operation: null, error: null });
    expect(lost.dataLostAt).toBeInstanceOf(Date);
    // La app puede entrar (su rol y su BD existen), pero no hay nada.
    expect(
      await sqlApp(container, "SELECT count(*) FROM pg_tables WHERE schemaname = 'public';"),
    ).toBe('0');
    const [warning] = await ctx.db.select().from(alert).where(eq(alert.projectId, proj.id));
    expect(warning).toMatchObject({ kind: 'db_down' });
    expect(warning!.message).toMatch(/VACÍA/);
    expect(warning!.message).not.toMatch(/sin perder datos/);

    expect(await restoreBackup(deps(), proj.id, backup.id)).toBe('restored');
    expect(await checksum(container, 'clientes')).toBe(before);
    expect((await dbRow(proj.id)).dataLostAt).toBeNull();
  });

  it('con otra MASTER_KEY no se crea nada y queda «failed» con el motivo', async () => {
    const { proj } = await readyDb();
    await loseServer(proj.id);
    const wrong = { current: Buffer.alloc(32, 7), previous: null };
    await reconcileAll({ ...ctx.deps(), keys: wrong, dbLocks: new KeyedLock() }, () => {});
    const row = await dbRow(proj.id);
    expect(row).toMatchObject({ status: 'failed' });
    expect(row.error).toMatch(/MASTER_KEY/);
    expect(await volumeExists(proj.id)).toBe(false);
  });
});

describe('importar los datos de una app que ya existía', () => {
  it('dump -Fc de una BD de origen (PostgreSQL 17, fuera de Launchpad): reemplaza el contenido', async () => {
    const source = await sourceDb(MANAGED_DB_IMAGE);
    await execIn(ctx.docker, source, [
      'psql',
      '-U',
      'postgres',
      '-d',
      'nebula',
      '-c',
      'CREATE TABLE pedidos (id serial PRIMARY KEY, total numeric); INSERT INTO pedidos (total) SELECT g * 1.5 FROM generate_series(1, 300) g; CREATE VIEW grandes AS SELECT * FROM pedidos WHERE total > 100;',
    ]);
    const expected = (
      await execIn(ctx.docker, source, [
        'psql',
        '-U',
        'postgres',
        '-d',
        'nebula',
        '-tAc',
        "SELECT count(*) || ':' || md5(string_agg(t::text, ',' ORDER BY t::text)) FROM pedidos t;",
      ])
    ).stdout.trim();
    const importId = randomUUID();
    await dumpFrom(source, ['-Fc'], importId);

    const { proj, container } = await readyDb();
    await sqlApp(container, 'CREATE TABLE antigua (x int);');
    expect(await importDump(deps(), proj.id, importId)).toBe('imported');
    expect(await checksum(container, 'pedidos')).toBe(expected);
    expect(await sqlApp(container, 'SELECT count(*) FROM grandes;')).toBe('234');
    expect(
      await sqlApp(container, "SELECT count(*) FROM pg_tables WHERE tablename = 'antigua';"),
    ).toBe('0');
    // La app puede seguir usando las tablas importadas (son suyas).
    expect(await sqlApp(container, 'INSERT INTO pedidos (total) VALUES (1) RETURNING id;')).toBe(
      '301',
    );
    // El fichero subido se borra al terminar; hay copia previa.
    await expect(stat(safeFile(deps().backup.importsDir, importId))).rejects.toThrow();
    expect((await backups(proj.id)).map((b) => b.kind)).toEqual(['pre_import']);
  });

  it('dump de varios MB: ni se trunca al escribirlo a disco ni falla al importarlo (dos fallos encontrados en la prueba manual del punto 3)', async () => {
    // Encontrados al probar de verdad la importación desde el navegador a través del Caddy local (punto 3
    // del cierre), con un dump de 6+ MB (uno pequeño, de 118 KB, nunca los había disparado):
    // 1. `execPlain` (docker-exec.ts) desenlazaba el PassThrough interno del `stdout` del exec justo
    //    después de `end()`, sin esperar a que acabara de entregarse al fichero: con una salida grande y
    //    un disco más lento, el fichero quedaba truncado en un punto aleatorio, CON CÓDIGO DE SALIDA 0 (sin
    //    ningún error). Afecta también a las copias de seguridad (`createBackup` usa el mismo camino), cuya
    //    única verificación (`pg_restore --list`) solo lee la cabecera y nunca lo habría notado.
    // 2. `pg_restore --list` (que solo lee la cabecera) termina antes de agotar la entrada: con un fichero
    //    grande, seguir escribiendo en su stdin ya cerrado daba "write EPIPE" (socket) o "write EOF"
    //    (stream de dockerode), y la importación fallaba sin tocar nada real.
    const source = await sourceDb(MANAGED_DB_IMAGE);
    await execIn(ctx.docker, source, [
      'psql',
      '-U',
      'postgres',
      '-d',
      'nebula',
      '-c',
      'CREATE TABLE bigdata (id serial PRIMARY KEY, payload text); INSERT INTO bigdata (payload) SELECT md5(random()::text) || md5(random()::text) || md5(random()::text) FROM generate_series(1, 60000);',
    ]);
    const expected = (
      await execIn(ctx.docker, source, [
        'psql',
        '-U',
        'postgres',
        '-d',
        'nebula',
        '-tAc',
        "SELECT count(*) || ':' || md5(string_agg(t::text, ',' ORDER BY t::text)) FROM bigdata t;",
      ])
    ).stdout.trim();
    const direct = (
      await execIn(ctx.docker, source, [
        'sh',
        '-c',
        'pg_dump -U postgres -d nebula -Fc --compress=0 | wc -c',
      ])
    ).stdout.trim();
    const importId = randomUUID();
    const file = await dumpFrom(source, ['-Fc', '--compress=0'], importId);
    // Fallo 1: el fichero escrito a disco debe ser BYTE A BYTE el mismo tamaño que `pg_dump` produjo.
    expect((await stat(file)).size).toBe(Number(direct));

    const { proj, container } = await readyDb();
    // Fallo 2: antes de la corrección, esto fallaba con "write EPIPE"/"write EOF" sin tocar la BD.
    expect(await importDump(deps(), proj.id, importId)).toBe('imported');
    expect(await checksum(container, 'bigdata')).toBe(expected);
  });

  it('una copia de seguridad de varios MB se puede restaurar completa (mismo camino que usa createBackup)', async () => {
    // Misma causa que el test anterior (truncamiento silencioso de execPlain), pero por el camino de las
    // copias de seguridad (createBackup), no el de importar: una copia grande también se podía truncar sin
    // que `pg_restore --list` lo notara, y una restauración posterior habría perdido datos sin avisar.
    const { proj, container } = await readyDb();
    await sqlApp(
      container,
      'CREATE TABLE bigdata (id serial PRIMARY KEY, payload text); INSERT INTO bigdata (payload) SELECT md5(random()::text) || md5(random()::text) || md5(random()::text) FROM generate_series(1, 60000);',
    );
    const expected = await checksum(container, 'bigdata');
    const backup = await createBackup(
      deps(),
      { projectId: proj.id, ownerProjectId: proj.id, projectName: 'bigdata' },
      'manual',
    );
    expect(backup.ok).toBe(true);
    await sqlApp(container, 'TRUNCATE bigdata;');
    expect(await restoreBackup(deps(), proj.id, backup.id)).toBe('restored');
    expect(await checksum(container, 'bigdata')).toBe(expected);
  });

  it('un dump en SQL plano no se importa: dice cómo generarlo y no toca la BD', async () => {
    const source = await sourceDb(MANAGED_DB_IMAGE);
    await execIn(ctx.docker, source, [
      'psql',
      '-U',
      'postgres',
      '-d',
      'nebula',
      '-c',
      'CREATE TABLE t (x int); INSERT INTO t VALUES (1);',
    ]);
    const importId = randomUUID();
    await dumpFrom(source, ['--no-owner', '--no-acl'], importId);

    const { proj, container } = await readyDb();
    await seed(container);
    const before = await checksum(container, 'clientes');
    const result = await importDump(deps(), proj.id, importId);
    expect(result).toMatch(/^failed/);
    expect(result).toMatch(/pg_dump -Fc/);
    expect(await checksum(container, 'clientes')).toBe(before);
    // Se rechaza antes de tocar nada: ni siquiera hay copia previa.
    expect(await backups(proj.id)).toEqual([]);
  });

  it('un dump de PostgreSQL 18 (más nuevo que la BD gestionada) se rechaza con un mensaje claro, sin tocar nada', async () => {
    const source = await sourceDb(NEWER_MAJOR_IMAGE);
    await execIn(ctx.docker, source, [
      'psql',
      '-U',
      'postgres',
      '-d',
      'nebula',
      '-c',
      'CREATE TABLE t (x int);',
    ]);
    const { proj, container } = await readyDb();
    await seed(container);
    const before = await checksum(container, 'clientes');
    const importId = randomUUID();
    await dumpFrom(source, ['-Fc'], importId);
    const result = await importDump(deps(), proj.id, importId);
    expect(result).toMatch(/^failed/);
    expect(result).toMatch(/PostgreSQL 18|pg_dump más nuevo/);
    expect(result).toMatch(/17/);
    expect(await checksum(container, 'clientes')).toBe(before);
    // Ni siquiera se hizo copia previa: se rechaza antes de tocar nada.
    expect(await backups(proj.id)).toEqual([]);
  });
});

describe('actualización menor', () => {
  it('17.11 → 17.12 sobre el mismo volumen: datos intactos, con copia previa', async () => {
    await ensureImage(OLD_MINOR_IMAGE);
    const { proj, container } = await readyDb({ image: OLD_MINOR_IMAGE });
    expect((await dbRow(proj.id)).pgVersion).toBe('17.11');
    await seed(container);
    const before = await checksum(container, 'clientes');
    await ctx.db
      .update(managedDatabase)
      .set({ operation: 'upgrade' })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(await upgradeMinor(deps(), proj.id)).toBe('upgraded');
    const row = await dbRow(proj.id);
    expect(row).toMatchObject({ image: MANAGED_DB_IMAGE, operation: null });
    expect(row.pgVersion).toMatch(/^17\.1[2-9]/);
    expect(await checksum(container, 'clientes')).toBe(before);
    expect((await backups(proj.id)).map((b) => b.kind)).toEqual(['pre_upgrade']);
    const info = await ctx.docker.getContainer(container).inspect();
    expect(info.Config.Image).toBe(MANAGED_DB_IMAGE);
  });
});

describe('retención y programadas', () => {
  it('7 programadas por proyecto; caducadas fuera; las manuales vigentes nunca', async () => {
    const proj = await ctx.newProject();
    const dir = deps().backup.backupsDir;
    await mkdir(dir, { recursive: true });
    const make = async (
      kind: 'scheduled' | 'manual' | 'pre_restore',
      minutesAgo: number,
      expires: Date | null = null,
    ) => {
      const [row] = await ctx.db
        .insert(databaseBackup)
        .values({
          projectId: proj.id,
          projectName: proj.name,
          kind,
          status: 'ok',
          createdAt: new Date(Date.now() - minutesAgo * 60_000),
          expiresAt: expires,
        })
        .returning();
      await writeFile(safeFile(dir, row!.id), 'x');
      return row!.id;
    };
    const scheduled = [];
    for (let i = 0; i < 9; i++) scheduled.push(await make('scheduled', i));
    const oldManual = await make('manual', 100_000);
    const expired = await make('pre_restore', 50, new Date(Date.now() - 1000));
    const fresh = await make('pre_restore', 5, new Date(Date.now() + 86_400_000));
    expect(await applyRetention(deps())).toBe(3);
    const left = new Set((await backups(proj.id)).map((b) => b.id));
    expect(scheduled.slice(0, 7).every((id) => left.has(id))).toBe(true);
    expect(left.has(scheduled[7]!)).toBe(false);
    expect(left.has(scheduled[8]!)).toBe(false);
    expect(left.has(oldManual)).toBe(true);
    expect(left.has(expired)).toBe(false);
    expect(left.has(fresh)).toBe(true);
    await expect(stat(safeFile(dir, scheduled[8]!))).rejects.toThrow();
  });

  it('las copias de un proyecto borrado se quedan 30 días, sin repartirse el cupo con las de otros', async () => {
    const orphan = (projectName: string, kind: 'scheduled' | 'manual') => ({
      projectId: null,
      projectName,
      kind,
      status: 'ok' as const,
    });
    await ctx.db
      .insert(databaseBackup)
      .values([
        ...Array.from({ length: 5 }, () => orphan('borrado-a', 'scheduled')),
        ...Array.from({ length: 5 }, () => orphan('borrado-b', 'scheduled')),
        orphan('borrado-a', 'manual'),
      ]);
    expect(await applyRetention(deps())).toBe(0);
    const left = await ctx.db.select().from(databaseBackup).where(isNull(databaseBackup.projectId));
    expect(left).toHaveLength(11);
    const days = left.map((b) => Math.round((b.expiresAt!.getTime() - Date.now()) / 86_400_000));
    expect(new Set(days)).toEqual(new Set([30]));
  });

  it('tras perder los datos, las copias anteriores no se retiran hasta restaurar o importar', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id, { status: 'ready' });
    await mkdir(deps().backup.backupsDir, { recursive: true });
    const lostAt = Date.now() - 60 * 60_000;
    const make = async (at: number) => {
      const [row] = await ctx.db
        .insert(databaseBackup)
        .values({
          projectId: proj.id,
          projectName: proj.name,
          kind: 'scheduled',
          status: 'ok',
          createdAt: new Date(at),
        })
        .returning();
      await writeFile(safeFile(deps().backup.backupsDir, row!.id), 'x');
      return row!.id;
    };
    const good = [];
    for (let i = 1; i <= 7; i++) good.push(await make(lostAt - i * 60_000));
    // Copias de la BD vacía: más de las que se guardan.
    const empty = [];
    for (let i = 1; i <= 9; i++) empty.push(await make(lostAt + i * 60_000));
    await setDb(proj.id, { dataLostAt: new Date(lostAt) });

    await applyRetention(deps());
    const kept = new Set((await backups(proj.id)).map((b) => b.id));
    expect(good.every((id) => kept.has(id))).toBe(true);
    expect(empty.filter((id) => kept.has(id))).toHaveLength(7);

    // Al restaurar deja de estar marcada y la retención vuelve a ser la normal.
    await setDb(proj.id, { dataLostAt: null });
    await applyRetention(deps());
    expect(await backups(proj.id)).toHaveLength(7);
  });

  it('la copia diaria que no se hizo se recupera: solo la de las BD que llevan más de un día sin ella', async () => {
    const old = await readyDb();
    const covered = await readyDb();
    const fresh = await readyDb();
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60_000);
    for (const { proj } of [old, covered]) await setDb(proj.id, { createdAt: twoDaysAgo });
    const scheduled = (projectId: string, createdAt: Date) =>
      ctx.db
        .insert(databaseBackup)
        .values({ projectId, projectName: 'x', kind: 'scheduled', status: 'ok', createdAt });
    await scheduled(old.proj.id, twoDaysAgo);
    await scheduled(covered.proj.id, new Date(Date.now() - 60 * 60_000));

    expect(await projectsMissingBackup(ctx.db)).toEqual([old.proj.id]);
    expect(await backupAll({ ...deps(), locks: new KeyedLock() }, { onlyMissing: true })).toMatch(
      /1 ok, 0 fallidas, 0 saltadas/,
    );
    expect(await projectsMissingBackup(ctx.db)).toEqual([]);
    expect(await backups(old.proj.id)).toHaveLength(2);
    expect(await backups(covered.proj.id)).toHaveLength(1);
    expect(await backups(fresh.proj.id)).toHaveLength(0);
  });

  it('copia programada de todas: una BD ocupada se salta (no se pisa su operación)', async () => {
    const a = await readyDb();
    const b = await readyDb();
    await ctx.db
      .update(managedDatabase)
      .set({ operation: 'import' })
      .where(eq(managedDatabase.projectId, b.proj.id));
    const result = await backupAll({ ...deps(), locks: new KeyedLock() });
    expect(result).toMatch(/1 ok, 0 fallidas, 1 saltadas/);
    expect((await backups(a.proj.id)).map((r) => r.kind)).toEqual(['scheduled']);
    expect(await backups(b.proj.id)).toEqual([]);
    expect((await dbRow(b.proj.id)).operation).toBe('import');
  });
});

describe('restaurar y desplegar a la vez', () => {
  it('un trabajo que llega tarde, cuando la API ya lo ha dado por fallido, no se hace', async () => {
    const proj = await ctx.newProject();
    // Libre: la API la soltó al no contestar la cola.
    await insertManagedDb(ctx.db, proj.id, { status: 'ready' });
    const jobDeps = { ...deps(), locks: new KeyedLock() };
    const late = [
      { kind: 'db-restore', projectId: proj.id, backupId: randomUUID() },
      { kind: 'db-import', projectId: proj.id, importId: randomUUID() },
      { kind: 'db-upgrade', projectId: proj.id },
      { kind: 'db-backup', projectId: proj.id, backupId: randomUUID() },
      { kind: 'db-rotate', projectId: proj.id, deploymentId: null },
    ];
    for (const job of late) expect(await handleDbJob(jobDeps, job, () => {})).toMatch(/^ignored/);
    expect(await dbRow(proj.id)).toMatchObject({ status: 'ready', error: null });
  });

  it('con una versión arrancando no se restaura; durante una restauración no arranca ninguna versión', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    const [copy] = await ctx.db
      .insert(databaseBackup)
      .values({ projectId: proj.id, projectName: 'x', kind: 'manual', status: 'queued' })
      .returning();
    await manualBackup(deps(), proj.id, copy!.id);
    const before = await checksum(container, 'clientes');

    // La versión que arranca puede estar migrando la BD.
    const dep = await ctx.newDeployment(proj.id, { status: 'starting' });
    await setDb(proj.id, { operation: 'restore' });
    expect(await restoreBackup(deps(), proj.id, copy!.id)).toMatch(/despliegue en curso/);
    expect(await checksum(container, 'clientes')).toBe(before);
    expect(await dbRow(proj.id)).toMatchObject({ operation: null });

    await ctx.db.update(deployment).set({ status: 'failed' }).where(eq(deployment.id, dep.id));
    await setDb(proj.id, { operation: 'restore' });
    const blocked = await ctx.deploy(proj.id, fixtureClone('static'));
    expect(blocked.status).toBe('failed');
    expect(blocked.dep.error).toMatch(/restaurando o importando/);

    // Un push que llega entonces se queda pendiente hasta que termine.
    await ctx.db.update(project).set({ redeployRequested: true }).where(eq(project.id, proj.id));
    const redeploy = { db: ctx.db, enqueue: async () => {} };
    expect(await consumePendingRedeploys(redeploy, () => {})).toEqual([]);
    await setDb(proj.id, { operation: null });
    expect(await consumePendingRedeploys(redeploy, () => {})).toHaveLength(1);
  });
});

describe('copia final al borrar', () => {
  it('borrar la BD con copia final: la copia queda (30 días) y luego se borra; si la copia falla, no se borra nada', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    await ctx.db
      .update(managedDatabase)
      .set({ status: 'deleting' })
      .where(eq(managedDatabase.projectId, proj.id));
    const jobDeps = { ...deps(), locks: new KeyedLock() };
    expect(
      await handleDbJob(
        jobDeps,
        { kind: 'db-delete', projectId: proj.id, finalBackup: true },
        () => {},
      ),
    ).toBe('deleted');
    const [final] = await backups(proj.id);
    expect(final).toMatchObject({ kind: 'final', status: 'ok' });
    const days = (final!.expiresAt!.getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(29);
    expect(days).toBeLessThanOrEqual(30);
    expect(
      await ctx.docker
        .getVolume(managedDbVolumeName(proj.id))
        .inspect()
        .catch(() => null),
    ).toBeNull();

    // Copia final imposible (BD parada): la BD NO se borra.
    const other = await readyDb();
    await ctx.docker.getContainer(other.container).stop();
    await ctx.db
      .update(managedDatabase)
      .set({ status: 'deleting' })
      .where(eq(managedDatabase.projectId, other.proj.id));
    expect(
      await handleDbJob(
        jobDeps,
        { kind: 'db-delete', projectId: other.proj.id, finalBackup: true },
        () => {},
      ),
    ).toMatch(/^failed: copia final/);
    expect(await ctx.docker.getVolume(managedDbVolumeName(other.proj.id)).inspect()).toBeTruthy();
    expect(await dbRow(other.proj.id)).toMatchObject({ status: 'ready' });
  });

  it('si la BD ya estaba averiada y falla su copia final, sigue averiada: no pasa a «lista»', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id);
    await ctx.db
      .update(managedDatabase)
      .set({ status: 'deleting' })
      .where(eq(managedDatabase.projectId, proj.id));
    const job = { kind: 'db-delete', projectId: proj.id, finalBackup: true, wasFailed: true };
    expect(await handleDbJob({ ...deps(), locks: new KeyedLock() }, job, () => {})).toMatch(
      /^failed: copia final/,
    );
    expect(await dbRow(proj.id)).toMatchObject({ status: 'failed' });
  });

  it('borrar el PROYECTO con copia final: la copia queda sin proyecto (con su nombre); si falla, el volumen se conserva', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    await ctx.db.delete(project).where(eq(project.id, proj.id));
    // Postgres no responde justo al ir a apuntar la copia: se reintenta, que ya nadie más la va a pedir.
    const flaky = { ...ctx.deps(), db: failingOnce(ctx.db, 'insert'), dbLocks: new KeyedLock() };
    const result = await cleanupProject(flaky, proj.id, {
      finalBackup: true,
      projectName: proj.name,
    });
    expect(result.database).toBe(true);
    const orphans = await backups(null);
    expect(orphans.find((b) => b.projectName === proj.name)).toMatchObject({
      kind: 'final',
      status: 'ok',
    });

    const other = await readyDb();
    await ctx.docker.getContainer(other.container).stop();
    await ctx.db.delete(project).where(eq(project.id, other.proj.id));
    const kept = await cleanupProject({ ...ctx.deps(), dbLocks: new KeyedLock() }, other.proj.id, {
      finalBackup: true,
      projectName: other.proj.name,
    });
    expect(kept.database).toBe('kept');
    expect(await ctx.docker.getVolume(managedDbVolumeName(other.proj.id)).inspect()).toBeTruthy();
    // Limpieza del test: el volumen huérfano.
    await ctx.docker.getContainer(other.container).remove({ force: true });
    await ctx.docker.getVolume(managedDbVolumeName(other.proj.id)).remove();
  });

  it('borrar el PROYECTO con copia final cuando falta el contenedor: el volumen no se borra y se avisa', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    await ctx.docker.getContainer(container).remove({ force: true });
    await ctx.db.delete(project).where(eq(project.id, proj.id));
    const result = await cleanupProject(
      { ...ctx.deps(), alerter: alerter(), dbLocks: new KeyedLock() },
      proj.id,
      { finalBackup: true, projectName: proj.name },
    );
    expect(result.database).toBe('kept');
    expect(await volumeExists(proj.id)).toBe(true);
    const [warning] = await ctx.db.select().from(alert);
    expect(warning!.message).toMatch(new RegExp(managedDbVolumeName(proj.id)));
    await ctx.docker.getVolume(managedDbVolumeName(proj.id)).remove();
  });

  it('borrar el PROYECTO: si falla la copia final y además queda otra cosa, se nombran las dos', async () => {
    const { proj, container } = await readyDb();
    await ctx.docker.getContainer(container).remove({ force: true });
    await ctx.db.delete(project).where(eq(project.id, proj.id));
    // Una red con el nombre de la suya que no es de Launchpad: no se toca.
    const foreign = await ctx.docker.createNetwork({ Name: projectNetworkName(proj.id) });
    try {
      await expect(
        cleanupProject({ ...ctx.deps(), dbLocks: new KeyedLock() }, proj.id, {
          finalBackup: true,
          projectName: proj.name,
        }),
      ).rejects.toThrow(/^Quedan restos: .*lp-.*; la base de datos/);
      expect(await volumeExists(proj.id)).toBe(true);
    } finally {
      await foreign.remove();
      await ctx.docker.getVolume(managedDbVolumeName(proj.id)).remove();
    }
  });
});
