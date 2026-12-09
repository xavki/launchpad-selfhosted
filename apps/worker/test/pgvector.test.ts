import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type Docker from 'dockerode';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { managedDatabase } from '@launchpad/db';
import {
  managedDbContainerName,
  MANAGED_DB_FLAVORS,
  MANAGED_DB_PGVECTOR_IMAGE,
} from '@launchpad/shared';
import {
  createBackup,
  dropExtensionComments,
  importDump,
  restoreBackup,
  restoreList,
  safeFile,
  upgradeMinor,
  type BackupDeps,
} from '../src/db-backup';
import { assertSafeDbSpec, buildDbContainerSpec } from '../src/db-spec';
import { execIn } from '../src/docker-exec';
import { createManagedDb, psqlAdmin, reconcileManagedDb } from '../src/managed-db';
import { fixtureClone, insertManagedDb, TEST_KEYS } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Fase 9d: BD gestionada con pgvector. Con Docker y Postgres reales: la imagen de pgvector arranca con su
// usuario (999), el worker crea `vector` como superusuario, la app la usa sin serlo, y copias,
// importaciones, reconciliación y actualización respetan el tipo.

const ctx = createRuntimeContext();
// Una imagen de pgvector ANTERIOR (pgvector 0.8.2 sobre PostgreSQL 17.10), para probar «Actualizar».
const OLD_PGVECTOR_IMAGE =
  'pgvector/pgvector:0.8.2-pg17-bookworm@sha256:feb68f4f15446397d8cac7f4fe48fe4586de83160d1fc48b46283312d1a33966';
const sources: string[] = [];

function deps(): BackupDeps {
  const config = ctx.deps().config;
  return {
    db: ctx.db,
    docker: ctx.docker,
    keys: TEST_KEYS,
    dbConfig: config.db,
    backup: config.backup,
  };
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

async function readyDb(overrides: Parameters<typeof insertManagedDb>[2] = {}) {
  const proj = await ctx.newProject();
  await insertManagedDb(ctx.db, proj.id, overrides);
  expect(await createManagedDb(deps(), proj.id)).toBe('ready');
  return { proj, container: managedDbContainerName(proj.id) };
}

// SQL como el ROL DE LA APP (sin superusuario), por el socket local.
async function sqlApp(container: string, query: string) {
  return execIn(ctx.docker, container, [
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
}

async function vectorVersion(container: string): Promise<string> {
  return (
    await psqlAdmin(
      ctx.docker,
      container,
      "SELECT coalesce((SELECT extversion FROM pg_extension WHERE extname = 'vector'), 'ninguna');",
      'app',
    )
  ).trim();
}

async function dbRow(projectId: string) {
  const [row] = await ctx.db
    .select()
    .from(managedDatabase)
    .where(eq(managedDatabase.projectId, projectId));
  return row!;
}

// Un Postgres con pgvector fuera de Launchpad (como la BD actual de una app que se migra) y un dump suyo.
async function pgvectorDump(importId: string): Promise<string> {
  const name = `lp-test-pgv-origen-${randomUUID().slice(0, 8)}`;
  const container = await ctx.docker.createContainer({
    name,
    Image: MANAGED_DB_PGVECTOR_IMAGE,
    Env: ['POSTGRES_PASSWORD=origen-solo-test', 'POSTGRES_DB=origen'],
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
      'origen',
      '-tAc',
      "select current_setting('listen_addresses')",
    ]);
    if (r.code === 0 && r.stdout.trim() === '*') break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  const created = await execIn(ctx.docker, name, [
    'psql',
    '-U',
    'postgres',
    '-d',
    'origen',
    '-v',
    'ON_ERROR_STOP=1',
    '-c',
    "CREATE EXTENSION vector; CREATE TABLE emb (id int PRIMARY KEY, e vector(3)); INSERT INTO emb VALUES (1, '[1,2,3]'), (2, '[4,5,6]');",
  ]);
  expect(created.code, created.stderr).toBe(0);
  const file = safeFile(deps().backup.importsDir, importId);
  await mkdir(deps().backup.importsDir, { recursive: true });
  const out = createWriteStream(file);
  const finished = new Promise((resolve) => out.on('finish', resolve));
  const result = await execIn(
    ctx.docker,
    name,
    ['pg_dump', '-U', 'postgres', '-d', 'origen', '-Fc', '--no-owner', '--no-acl'],
    { stdout: out },
  );
  out.end();
  await finished;
  expect(result.code, result.stderr).toBe(0);
  return file;
}

beforeAll(async () => {
  await ctx.setup();
  await ensureImage(MANAGED_DB_PGVECTOR_IMAGE);
}, 600_000);
afterAll(async () => {
  for (const name of sources) {
    await ctx.docker
      .getContainer(name)
      .remove({ force: true, v: true })
      .catch(() => {});
  }
  await ctx.teardown();
}, 120_000);
beforeEach(() => ctx.reset(), 120_000);

describe('especificación de la BD pgvector (sin Docker)', () => {
  const base = {
    projectId: '11111111-1111-4111-8111-111111111111',
    image: MANAGED_DB_PGVECTOR_IMAGE,
    network: 'ld-111111111111',
    volume: 'lp-dbdata-x',
    cpus: 0.5,
    memoryMb: 256,
    pidsLimit: 128,
    superuserPassword: 'x'.repeat(43),
  };

  it('arranca con el usuario postgres de SU imagen (999), con el socket local de ese usuario', () => {
    const spec = buildDbContainerSpec({ ...base, uid: 999 });
    expect(() =>
      assertSafeDbSpec(spec, { network: base.network, volume: base.volume, uid: 999 }),
    ).not.toThrow();
    expect(spec.User).toBe('999:999');
    expect(spec.HostConfig?.Tmpfs?.['/var/run/postgresql']).toContain('uid=999,gid=999');
    expect(spec.HostConfig?.ReadonlyRootfs).toBe(true);
  });

  it('rechaza un usuario distinto del de la imagen (el de la alpine con la imagen de pgvector)', () => {
    const spec = buildDbContainerSpec({ ...base, uid: 70 });
    expect(() =>
      assertSafeDbSpec(spec, { network: base.network, volume: base.volume, uid: 999 }),
    ).toThrow(/usuario distinto/);
  });
});

describe('dump en SQL plano: sin COMMENT ON EXTENSION (sin Docker)', () => {
  it('quita solo esas líneas, aunque lleguen partidas entre trozos', async () => {
    const input = [
      'CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;',
      "COMMENT ON EXTENSION vector IS 'vector data type and ivfflat and hnsw access methods';",
      "COMMENT ON TABLE public.emb IS 'se conserva';",
      'CREATE TABLE public.emb (e public.vector(3));',
      "COMMENT ON EXTENSION pg_trgm IS 'x';",
    ].join('\n');
    const filter = dropExtensionComments();
    const out: string[] = [];
    filter.on('data', (c: Buffer | string) => out.push(c.toString()));
    const done = new Promise((resolve) => filter.on('end', resolve));
    // Trozos que cortan una línea por la mitad.
    for (let i = 0; i < input.length; i += 7) filter.write(Buffer.from(input.slice(i, i + 7)));
    filter.end();
    await done;
    expect(out.join('')).toBe(
      [
        'CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;',
        "COMMENT ON TABLE public.emb IS 'se conserva';",
        'CREATE TABLE public.emb (e public.vector(3));',
        '',
      ].join('\n'),
    );
  });
});

describe('BD pgvector con Docker real', () => {
  it('crear: arranca con uid 999, el worker deja `vector` instalada y la app la usa sin ser superusuario', async () => {
    const { proj, container } = await readyDb({ flavor: 'pgvector' });
    const info = await ctx.docker.getContainer(container).inspect();
    expect(info.Config.User).toBe('999:999');
    expect(info.Config.Image).toBe(MANAGED_DB_PGVECTOR_IMAGE);
    expect(await dbRow(proj.id)).toMatchObject({ flavor: 'pgvector', status: 'ready' });
    expect((await dbRow(proj.id)).pgVersion).toBe('17.12');
    expect(await vectorVersion(container)).toBe('0.8.7');
    // Una migración típica (CREATE EXTENSION IF NOT EXISTS vector) como el rol de la app: no hace nada.
    const again = await sqlApp(container, 'CREATE EXTENSION IF NOT EXISTS vector;');
    expect(again.code, again.stderr).toBe(0);
    const use = await sqlApp(
      container,
      "CREATE TABLE emb (e vector(3)); INSERT INTO emb VALUES ('[1,2,3]'); SELECT e <-> '[1,2,4]' FROM emb;",
    );
    expect(use.code, use.stderr).toBe(0);
    expect(use.stdout.trim()).toBe('1');
    // La app no puede quitarla (es del superusuario).
    expect((await sqlApp(container, 'DROP EXTENSION vector CASCADE;')).code).not.toBe(0);
  }, 300_000);

  it('una BD «PostgreSQL 17» sigue como antes: uid 70 y sin pgvector disponible', async () => {
    const { proj, container } = await readyDb();
    const info = await ctx.docker.getContainer(container).inspect();
    expect(info.Config.User).toBe('70:70');
    expect((await dbRow(proj.id)).flavor).toBe('postgres');
    expect(await vectorVersion(container)).toBe('ninguna');
    const missing = await sqlApp(container, 'CREATE EXTENSION IF NOT EXISTS vector;');
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toMatch(/not available|must be superuser/);
  }, 300_000);

  it('el worker no ejecuta una imagen que no es de su tipo, aunque esté en la BD', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id, {
      flavor: 'pgvector',
      image: MANAGED_DB_FLAVORS.postgres.image,
    });
    const result = await createManagedDb(deps(), proj.id);
    expect(result).toMatch(/^failed: Imagen de BD no permitida para el tipo pgvector/);
    expect(
      await ctx.docker
        .getContainer(managedDbContainerName(proj.id))
        .inspect()
        .catch(() => null),
    ).toBeNull();
  }, 120_000);

  it('un release (Fase 9) que migra con CREATE EXTENSION IF NOT EXISTS vector termina bien antes de la web', async () => {
    const proj = await ctx.newProject({ buildTarget: 'web', releaseTarget: 'migrate' });
    await insertManagedDb(ctx.db, proj.id, { flavor: 'pgvector' });
    expect(await createManagedDb(deps(), proj.id)).toBe('ready');
    const sql =
      'CREATE EXTENSION IF NOT EXISTS vector; CREATE TABLE IF NOT EXISTS docs (id int, e vector(3));';
    const { dep, status } = await ctx.deploy(
      proj.id,
      fixtureClone({
        Dockerfile: [
          'FROM busybox:1.37 AS web',
          'RUN mkdir /www && echo web > /www/index.html',
          'USER 65534:65534',
          'CMD ["sh", "-c", "exec httpd -f -p \\"$PORT\\" -h /www"]',
          `FROM ${MANAGED_DB_PGVECTOR_IMAGE} AS migrate`,
          'USER 999:999',
          `CMD ["sh", "-c", "psql \\"$DATABASE_URL\\" -v ON_ERROR_STOP=1 -c '${sql}'"]`,
        ].join('\n'),
      }),
    );
    expect(dep.error).toBeNull();
    expect(status).toBe('running');
    expect(dep.releaseStatus).toBe('succeeded');
    const tables = await psqlAdmin(
      ctx.docker,
      managedDbContainerName(proj.id),
      "SELECT format_type(atttypid, atttypmod) FROM pg_attribute WHERE attrelid = 'docs'::regclass AND attname = 'e';",
      'app',
    );
    expect(tables.trim()).toBe('vector(3)');
  }, 600_000);

  it('copia y restauración de una BD pgvector con datos en una columna vector', async () => {
    const { proj, container } = await readyDb({ flavor: 'pgvector' });
    expect(
      (
        await sqlApp(
          container,
          "CREATE TABLE emb (id int PRIMARY KEY, e vector(3)); INSERT INTO emb VALUES (1, '[1,2,3]'), (2, '[4,5,6]');",
        )
      ).code,
    ).toBe(0);
    const backup = await createBackup(
      deps(),
      { projectId: proj.id, ownerProjectId: proj.id, projectName: proj.name },
      'manual',
    );
    expect(backup.ok, backup.error ?? '').toBe(true);
    await sqlApp(container, "UPDATE emb SET e = '[0,0,0]'; DELETE FROM emb WHERE id = 2;");
    await ctx.db
      .update(managedDatabase)
      .set({ operation: 'restore' })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(await restoreBackup(deps(), proj.id, backup.id)).toBe('restored');
    const rows = await sqlApp(container, "SELECT id || '=' || e::text FROM emb ORDER BY id;");
    expect(rows.stdout.trim().split('\n')).toEqual(['1=[1,2,3]', '2=[4,5,6]']);
    expect(await vectorVersion(container)).toBe('0.8.7');
  }, 300_000);

  it('si el índice del dump no se lee a tiempo: error claro y la BD no se toca (nunca colgado)', async () => {
    const { proj, container } = await readyDb({ flavor: 'pgvector' });
    await sqlApp(container, "CREATE TABLE emb (e vector(3)); INSERT INTO emb VALUES ('[1,2,3]');");
    const backup = await createBackup(
      deps(),
      { projectId: proj.id, ownerProjectId: proj.id, projectName: proj.name },
      'manual',
    );
    const started = Date.now();
    await expect(
      restoreList(deps(), container, safeFile(deps().backup.backupsDir, backup.id), 1),
    ).rejects.toThrow(
      /No se pudo leer el índice del dump: la orden no terminó en 0 s .*no se ha tocado la BD/,
    );
    expect(Date.now() - started).toBeLessThan(15_000);
    expect((await sqlApp(container, 'SELECT e::text FROM emb;')).stdout.trim()).toBe('[1,2,3]');
  }, 300_000);

  it('importar un dump con vector: en una BD pgvector funciona; en una «PostgreSQL 17», error claro', async () => {
    const plain = await readyDb();
    const vec = await readyDb({ flavor: 'pgvector' });

    const importA = randomUUID();
    await pgvectorDump(importA);
    await ctx.db
      .update(managedDatabase)
      .set({ operation: 'import' })
      .where(eq(managedDatabase.projectId, plain.proj.id));
    const failed = await importDump(deps(), plain.proj.id, importA, 'custom');
    expect(failed).toMatch(/^failed:/);
    expect(failed).toContain('PostgreSQL 17 + pgvector');

    const importB = randomUUID();
    await pgvectorDump(importB);
    await ctx.db
      .update(managedDatabase)
      .set({ operation: 'import' })
      .where(eq(managedDatabase.projectId, vec.proj.id));
    expect(await importDump(deps(), vec.proj.id, importB, 'custom')).toBe('imported');
    const rows = await sqlApp(vec.container, 'SELECT count(*) FROM emb;');
    expect(rows.stdout.trim()).toBe('2');
  }, 600_000);

  it('reconciliación: si alguien borra el contenedor, se recrea con su imagen y su usuario, con los datos y la extensión', async () => {
    const { proj, container } = await readyDb({ flavor: 'pgvector' });
    await sqlApp(container, "CREATE TABLE emb (e vector(3)); INSERT INTO emb VALUES ('[1,2,3]');");
    await ctx.docker.getContainer(container).remove({ force: true });
    const logs: string[] = [];
    expect(await reconcileManagedDb(deps(), await dbRow(proj.id), (m) => logs.push(m))).toBe(
      'fixed',
    );
    const info = await ctx.docker.getContainer(container).inspect();
    expect(info.Config.User).toBe('999:999');
    expect(info.Config.Image).toBe(MANAGED_DB_PGVECTOR_IMAGE);
    expect((await sqlApp(container, 'SELECT e::text FROM emb;')).stdout.trim()).toBe('[1,2,3]');
    expect(await vectorVersion(container)).toBe('0.8.7');
  }, 300_000);

  it('«Actualizar» una BD pgvector: dentro de su tipo, con copia previa y ALTER EXTENSION vector UPDATE', async () => {
    await ensureImage(OLD_PGVECTOR_IMAGE);
    const { proj, container } = await readyDb({ flavor: 'pgvector', image: OLD_PGVECTOR_IMAGE });
    expect((await dbRow(proj.id)).pgVersion).toBe('17.10');
    expect(await vectorVersion(container)).toBe('0.8.2');
    await sqlApp(container, "CREATE TABLE emb (e vector(3)); INSERT INTO emb VALUES ('[1,2,3]');");
    await ctx.db
      .update(managedDatabase)
      .set({ operation: 'upgrade' })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(await upgradeMinor(deps(), proj.id)).toBe('upgraded');
    const row = await dbRow(proj.id);
    expect(row).toMatchObject({ flavor: 'pgvector', image: MANAGED_DB_PGVECTOR_IMAGE });
    expect(row.pgVersion).toBe('17.12');
    const info = await ctx.docker.getContainer(container).inspect();
    expect(info.Config.Image).toBe(MANAGED_DB_PGVECTOR_IMAGE);
    expect(info.Config.User).toBe('999:999');
    expect(await vectorVersion(container)).toBe('0.8.7');
    expect((await sqlApp(container, 'SELECT e::text FROM emb;')).stdout.trim()).toBe('[1,2,3]');
    // Ya está en la imagen de su tipo: nada que hacer.
    await ctx.db
      .update(managedDatabase)
      .set({ operation: 'upgrade' })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(await upgradeMinor(deps(), proj.id)).toBe('up-to-date');
  }, 600_000);
});

export type { Docker };
