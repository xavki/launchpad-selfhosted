import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { eq, isNull } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { alert, databaseBackup, databaseEvent, managedDatabase, project } from '@launchpad/db';
import { managedDbContainerName, managedDbVolumeName, MANAGED_DB_IMAGE } from '@launchpad/shared';
import { Alerter } from '../src/alerts';
import {
  applyRetention,
  backupAll,
  createBackup,
  importDump,
  manualBackup,
  restoreBackup,
  safeFile,
  upgradeMinor,
  type BackupDeps,
} from '../src/db-backup';
import { handleDbJob } from '../src/db-jobs';
import { execIn } from '../src/docker-exec';
import { KeyedLock } from '../src/lock';
import { createManagedDb } from '../src/managed-db';
import { cleanupProject } from '../src/runtime';
import { insertManagedDb, TEST_KEYS } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Copias, restauración, importación y actualización de la BD gestionada (Fase 7b). Con Docker y Postgres
// reales: las restauraciones se comprueban de verdad (filas y suma de comprobación de los datos).

const ctx = createRuntimeContext();
// Fijada por digest (índice multi-arch): desde la Fase 9d el worker solo ejecuta imágenes con digest.
const OLD_MINOR_IMAGE =
  'postgres:17.11-alpine@sha256:e5d2edd28b1f8d40a0a6c0c9cdc545b19b56a0d5d88f94bc11a97d970d4700d0';
const NEWER_MAJOR_IMAGE = 'postgres:18-alpine';
const sources: string[] = [];

function deps(alerter?: Alerter): BackupDeps {
  const config = ctx.deps().config;
  return {
    db: ctx.db,
    docker: ctx.docker,
    keys: TEST_KEYS,
    dbConfig: config.db,
    backup: config.backup,
    ...(alerter ? { alerter } : {}),
  };
}

async function readyDb(overrides: Parameters<typeof insertManagedDb>[2] = {}) {
  const proj = await ctx.newProject();
  await insertManagedDb(ctx.db, proj.id, overrides);
  expect(await createManagedDb(deps(), proj.id)).toBe('ready');
  return { proj, container: managedDbContainerName(proj.id) };
}

// SQL como el ROL DE LA APP (como lo haría la app: sus tablas son suyas), por el socket local.
async function sqlApp(container: string, query: string): Promise<string> {
  const r = await execIn(ctx.docker, container, [
    'psql',
    '-X',
    '-q',
    '-t',
    '-A',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'app',
    '-d',
    'app',
    '-c',
    query,
  ]);
  if (r.code !== 0) throw new Error(`psql como app falló: ${r.stderr}`);
  return r.stdout.trim();
}
// Suma de comprobación de una tabla: si cambia un solo valor, cambia.
const checksum = (container: string, table: string) =>
  sqlApp(
    container,
    `SELECT count(*) || ':' || md5(coalesce(string_agg(t::text, ',' ORDER BY t::text), '')) FROM ${table} t;`,
  );

async function seed(container: string) {
  await sqlApp(
    container,
    "CREATE TABLE clientes (id int PRIMARY KEY, nombre text, alta timestamptz DEFAULT now()); INSERT INTO clientes (id, nombre) SELECT g, 'cliente ' || g FROM generate_series(1, 500) g; CREATE INDEX clientes_nombre ON clientes (nombre);",
  );
}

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

// Postgres «de origen» (como la BD actual de Nebula en la VM), fuera de Launchpad.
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

async function dbRow(projectId: string) {
  const [row] = await ctx.db
    .select()
    .from(managedDatabase)
    .where(eq(managedDatabase.projectId, projectId));
  return row!;
}

async function backups(projectId: string | null) {
  return ctx.db
    .select()
    .from(databaseBackup)
    .where(projectId ? eq(databaseBackup.projectId, projectId) : isNull(databaseBackup.projectId));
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
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await dbRow(proj.id)).operation).toBeNull();
  });

  it('si la copia falla: queda «failed» (nunca ok), sin fichero, con evento y alerta', async () => {
    const { proj, container } = await readyDb();
    await ctx.docker.getContainer(container).stop();
    const alerter = new Alerter({
      db: ctx.db,
      keys: TEST_KEYS,
      webhookUrl: null,
      panelUrl: null,
      log: () => {},
    });
    const result = await createBackup(
      deps(alerter),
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
    expect(await importDump(deps(), b.proj.id, importId, 'custom')).toBe('imported');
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

describe('importar (D6, el caso de Nebula)', () => {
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
    expect(await importDump(deps(), proj.id, importId, 'custom')).toBe('imported');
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
    expect(await importDump(deps(), proj.id, importId, 'custom')).toBe('imported');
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

  it('SQL plano con ALTER ... OWNER TO: falla explicando cómo generar el dump y la BD queda como estaba', async () => {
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
    // Sin --no-owner: incluye «ALTER TABLE public.t OWNER TO postgres;».
    const file = await dumpFrom(source, [], importId);
    expect((await readFile(file, 'utf8')).includes('OWNER TO postgres')).toBe(true);

    const { proj, container } = await readyDb();
    await seed(container);
    const before = await checksum(container, 'clientes');
    const result = await importDump(deps(), proj.id, importId, 'plain');
    expect(result).toMatch(/^failed/);
    expect(result).toMatch(/pg_dump -Fc/);
    expect(result).toMatch(/--no-owner/);
    expect(result).toMatch(/se ha dejado como estaba/);
    expect(await checksum(container, 'clientes')).toBe(before);
    expect((await dbRow(proj.id)).error).toMatch(/No se pudo importar/);

    // El mismo dump con --no-owner --no-acl sí se importa.
    const okId = randomUUID();
    await dumpFrom(source, ['--no-owner', '--no-acl'], okId);
    expect(await importDump(deps(), proj.id, okId, 'plain')).toBe('imported');
    expect(await sqlApp(container, 'SELECT count(*) FROM t;')).toBe('1');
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
    for (const [format, args] of [
      ['custom', ['-Fc']],
      ['plain', ['--no-owner']],
    ] as const) {
      const importId = randomUUID();
      await dumpFrom(source, [...args], importId);
      const result = await importDump(deps(), proj.id, importId, format);
      expect(result, format).toMatch(/^failed/);
      expect(result, format).toMatch(/PostgreSQL 18|pg_dump más nuevo/);
      expect(result, format).toMatch(/17/);
    }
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

  it('borrar el PROYECTO con copia final: la copia queda sin proyecto (con su nombre); si falla, el volumen se conserva', async () => {
    const { proj, container } = await readyDb();
    await seed(container);
    await ctx.db.delete(project).where(eq(project.id, proj.id));
    const result = await cleanupProject({ ...ctx.deps(), dbLocks: new KeyedLock() }, proj.id, {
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
});
