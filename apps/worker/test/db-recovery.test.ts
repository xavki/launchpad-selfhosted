import { randomUUID } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { Queue, Worker, type Job } from 'bullmq';
import Docker from 'dockerode';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { alert, databaseBackup, databaseEvent } from '@launchpad/db';
import { DB_QUEUE, type DbJobData } from '@launchpad/shared';
import { encrypt, managedDbPasswordAad } from '@launchpad/shared/crypto';
import {
  backupAll,
  createBackup,
  manualBackup,
  restoreBackup,
  safeFile,
  upgradeMinor,
} from '../src/db-backup';
import { rotatePassword, type DbJobDeps } from '../src/db-jobs';
import { failInterruptedBackups, recoverDbOperations, UNDO_ATTEMPTS } from '../src/db-recovery';
import { execIn } from '../src/docker-exec';
import { KeyedLock } from '../src/lock';
import { createDbHelpers } from './db-helpers';
import { TEST_KEYS, failingOnce, failingWhen, insertManagedDb, testRedisUrl } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Operaciones de BD que se quedan a medias porque el worker muere (o no puede escribir en Postgres). Antes,
// la fila se quedaba ocupada para siempre: ni copias, ni restaurar, ni borrar la BD o el proyecto. Con cola,
// Docker y Postgres reales.

const ctx = createRuntimeContext();
const db = createDbHelpers(ctx);
const connection = new Redis(testRedisUrl(), { maxRetriesPerRequest: null });
const queue = new Queue<DbJobData>(DB_QUEUE, { connection });
const enqueued: string[] = [];

// Un proceso worker nuevo: cerrojos sin usar.
function jobDeps(overrides: Partial<DbJobDeps> = {}): DbJobDeps {
  return {
    ...db.deps({ alerter: db.alerter() }),
    locks: new KeyedLock(),
    enqueue: async (id) => void enqueued.push(id),
    ...overrides,
  };
}

const LONG_AGO = () => new Date(Date.now() - 5 * 60_000);

// Al arrancar, como en index.ts: primero las copias cortadas y después lo demás.
async function recover(startup = true, overrides: Partial<DbJobDeps> = {}) {
  if (startup) await failInterruptedBackups(jobDeps());
  return recoverDbOperations(jobDeps(overrides), queue, () => {}, { startup });
}

const add = (data: DbJobData) =>
  queue.add(data.kind, data, { jobId: `${data.kind}-${randomUUID()}` });

// Un job que el worker anterior había empezado cuando murió: está en `active` y nadie lo va a terminar.
async function interrupted(data: DbJobData) {
  await add(data);
  const dead = new Worker<DbJobData>(DB_QUEUE, null, { connection });
  const job = await dead.getNextJob('worker-muerto');
  expect(job?.data).toEqual(data);
  await dead.close(true);
}

const events = async (projectId: string) =>
  (await ctx.db.select().from(databaseEvent).where(eq(databaseEvent.projectId, projectId))).map(
    (e) => e.kind,
  );

const target = (proj: { id: string; name: string }) => ({
  projectId: proj.id,
  ownerProjectId: proj.id,
  projectName: proj.name,
});

beforeAll(() => ctx.setup(), 120_000);
afterAll(async () => {
  await queue.close();
  connection.disconnect();
  await ctx.teardown();
}, 120_000);
beforeEach(async () => {
  enqueued.length = 0;
  await ctx.reset();
}, 120_000);

describe('copia interrumpida', () => {
  it('la copia queda «failed» y sin fichero, se avisa y la BD vuelve a estar libre', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id, { status: 'ready' });
    await db.setDb(proj.id, { operation: 'backup' });
    const [copy] = await ctx.db
      .insert(databaseBackup)
      .values({ projectId: proj.id, projectName: proj.name, kind: 'manual', status: 'running' })
      .returning();
    const file = safeFile(db.deps().backup.backupsDir, copy!.id);
    await mkdir(db.deps().backup.backupsDir, { recursive: true });
    await writeFile(file, 'a medias');
    await interrupted({ kind: 'db-backup', projectId: proj.id, backupId: copy!.id });

    expect(await recover()).toBe(1);
    expect(await db.dbRow(proj.id)).toMatchObject({ status: 'ready', operation: null });
    const [closed] = await db.backups(proj.id);
    expect(closed).toMatchObject({ status: 'failed' });
    expect(closed!.error).toMatch(/interrumpió/);
    await expect(stat(file)).rejects.toThrow();
    expect((await ctx.db.select().from(alert)).map((a) => a.kind)).toEqual(['backup_failed']);
  });

  it('también la copia final de un proyecto ya borrado (sin proyecto ni operación)', async () => {
    await ctx.db
      .insert(databaseBackup)
      .values({ projectId: null, projectName: 'borrado', kind: 'final', status: 'running' });
    await recover();
    expect((await db.backups(null))[0]).toMatchObject({ status: 'failed' });
    await ctx.db.delete(databaseBackup);
  });

  it('una copia que empieza mientras se recupera lo demás no se da por interrumpida', async () => {
    await failInterruptedBackups(jobDeps());
    // La cola de los deploys ya está en marcha: una limpieza hace la copia final de su proyecto.
    await ctx.db
      .insert(databaseBackup)
      .values({ projectId: null, projectName: 'borrado', kind: 'final', status: 'running' });
    await recoverDbOperations(jobDeps(), queue, () => {}, { startup: true });
    expect((await db.backups(null))[0]).toMatchObject({ status: 'running' });
    await ctx.db.delete(databaseBackup);
  });
});

describe('restauración interrumpida', () => {
  it('si ya se había vaciado la BD, se vuelve a cargar la copia previa', async () => {
    const { proj, container } = await db.readyDb();
    await db.seed(container);
    const backup = await createBackup(db.deps(), target(proj), 'manual');
    await db.sqlApp(container, 'DELETE FROM clientes WHERE id > 100;');
    const before = await db.checksum(container, 'clientes');
    await db.setDb(proj.id, { operation: 'restore' });
    await interrupted({ kind: 'db-restore', projectId: proj.id, backupId: backup.id });

    // El worker «muere» justo antes de cargar el dump: la promesa no termina nunca.
    const dying = db.deps({ docker: db.dockerBreaking(db.isLoad, 'hang') });
    void restoreBackup(dying, proj.id, backup.id);
    await expect
      .poll(() => db.tableExists(container, 'clientes'), { timeout: 30_000, interval: 200 })
      .toBe(false);
    const half = await db.dbRow(proj.id);
    const previous = (await db.backups(proj.id)).find((b) => b.kind === 'pre_restore');
    expect(half.undoBackupId).toBe(previous!.id);

    expect(await recover()).toBe(1);
    expect(await db.checksum(container, 'clientes')).toBe(before);
    const row = await db.dbRow(proj.id);
    expect(row).toMatchObject({ status: 'ready', operation: null, undoBackupId: null });
    expect(row.error).toMatch(/interrumpió.*se ha dejado como estaba/);
    expect(await events(proj.id)).toContain('restore_failed');
  });

  it('si la copia previa tampoco se puede cargar, avisa, la nombra y no caduca ninguna de las que hay', async () => {
    const { proj, container } = await db.readyDb();
    await db.seed(container);
    const pre = await createBackup(db.deps(), target(proj), 'pre_import');
    await writeFile(safeFile(db.deps().backup.backupsDir, pre.id), 'PGDMP basura');
    await db.setDb(proj.id, { operation: 'import', undoBackupId: pre.id });

    for (let i = 1; i < UNDO_ATTEMPTS; i++) expect(await recover()).toBe(0);
    expect(await ctx.db.select().from(alert)).toEqual([]);
    // Si la pérdida no se puede apuntar, tampoco se cierra: cerrarla sin decirlo sería lo peor.
    expect(await recover(true, { db: failingOnce(ctx.db, 'transaction') })).toBe(0);
    expect((await db.dbRow(proj.id)).operation).toBe('import');
    expect(await recover()).toBe(1);
    const row = await db.dbRow(proj.id);
    expect(row).toMatchObject({ operation: null, undoBackupId: null });
    expect(row.error).toMatch(/ATENCIÓN/);
    expect(row.error).toContain(pre.id.slice(0, 8));
    expect((await ctx.db.select().from(alert)).map((a) => a.kind)).toEqual(['db_down']);
    // Los datos solo están en las copias: con la pérdida apuntada, la retención respeta las anteriores.
    expect(row.dataLostAt).toBeInstanceOf(Date);
    expect((await db.backups(proj.id))[0]).toMatchObject({ kind: 'pre_import', expiresAt: null });
  });

  it('si Docker falla al arrancar la BD o al cargar la copia, no se rinde: queda pendiente y la vuelta siguiente la recupera', async () => {
    const { proj, container } = await db.readyDb();
    await db.seed(container);
    const before = await db.checksum(container, 'clientes');
    const pre = await createBackup(db.deps(), target(proj), 'pre_restore');
    await db.sqlApp(container, 'DROP TABLE clientes;');
    await db.setDb(proj.id, { operation: 'restore', undoBackupId: pre.id });

    const unreachable = new Docker({ host: '127.0.0.1', port: 1 });
    const cutWhileLoading = db.dockerBreaking(db.isLoad, 'throw');
    for (const [startup, docker] of [
      [true, unreachable],
      [false, cutWhileLoading],
    ] as const) {
      await db.setDb(proj.id, { updatedAt: LONG_AGO() });
      expect(await recover(startup, { docker })).toBe(0);
      expect(await db.dbRow(proj.id)).toMatchObject({
        operation: 'restore',
        undoBackupId: pre.id,
        dataLostAt: null,
      });
    }
    expect(await ctx.db.select().from(alert)).toEqual([]);

    expect(await recover(false)).toBe(1);
    expect(await db.checksum(container, 'clientes')).toBe(before);
    expect(await db.dbRow(proj.id)).toMatchObject({ operation: null, dataLostAt: null });

    // Los fallos de esta vez no cuentan para la siguiente.
    await db.setDb(proj.id, { operation: 'restore', undoBackupId: pre.id });
    for (let i = 1; i < UNDO_ATTEMPTS; i++) {
      expect(await recover(true, { docker: unreachable })).toBe(0);
    }
  });

  it('si la BD no arranca nunca, no se queda ocupada para siempre: se avisa y se dice qué copia restaurar', async () => {
    const proj = await ctx.newProject();
    // Una imagen sin digest no se ejecuta nunca: el contenedor no se puede volver a crear.
    await insertManagedDb(ctx.db, proj.id, { status: 'ready', image: 'postgres:17' });
    const [pre] = await ctx.db
      .insert(databaseBackup)
      .values({ projectId: proj.id, projectName: proj.name, kind: 'pre_restore', status: 'ok' })
      .returning();
    await db.setDb(proj.id, { operation: 'restore', undoBackupId: pre!.id });
    for (let i = 1; i < UNDO_ATTEMPTS; i++) expect(await recover()).toBe(0);
    expect(await recover()).toBe(1);
    const row = await db.dbRow(proj.id);
    expect(row).toMatchObject({ operation: null, undoBackupId: null });
    expect(row.error).toContain(pre!.id.slice(0, 8));
    expect((await ctx.db.select().from(alert)).map((a) => a.kind)).toEqual(['db_down']);
  });

  it('si aún no se había tocado la BD, solo se libera', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id, { status: 'ready' });
    await db.setDb(proj.id, { operation: 'import' });
    expect(await recover()).toBe(1);
    const row = await db.dbRow(proj.id);
    expect(row).toMatchObject({ status: 'ready', operation: null });
    expect(row.error).toMatch(/sigue como estaba/);
    expect(await ctx.db.select().from(alert)).toEqual([]);
  });

  // Las versiones anteriores a la 1.0.0 no apuntaban la copia previa: al actualizar no se sabe si la vaciaron.
  it('si hay copia previa pero no consta que se empezara a vaciar la BD, no asegura que siga intacta', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id, { status: 'ready' });
    await db.setDb(proj.id, { operation: 'restore' });
    await ctx.db
      .insert(databaseBackup)
      .values({ projectId: proj.id, projectName: proj.name, kind: 'pre_restore', status: 'ok' });
    expect(await recover()).toBe(1);
    const { error } = await db.dbRow(proj.id);
    expect(error).toMatch(/Comprueba los datos.*copia previa/);
    expect(error).not.toMatch(/sigue como estaba/);
  });
});

describe('crear, actualizar y rotar', () => {
  it('una creación interrumpida queda «failed» para poder reintentarla', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id);
    await interrupted({ kind: 'db-create', projectId: proj.id });
    expect(await recover()).toBe(1);
    const row = await db.dbRow(proj.id);
    expect(row).toMatchObject({ status: 'failed' });
    expect(row.error).toMatch(/«Reintentar creación»/);
  });

  it('una actualización interrumpida se libera y dice que los datos siguen ahí', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id, { status: 'ready' });
    await db.setDb(proj.id, { operation: 'upgrade' });
    expect(await recover()).toBe(1);
    const row = await db.dbRow(proj.id);
    expect(row).toMatchObject({ status: 'ready', operation: null });
    expect(row.error).toMatch(/Actualizar/);
  });

  it('una rotación interrumpida se repite, aunque la BD esté parada: la contraseña guardada funciona y se encola su deploy', async () => {
    const { proj, container } = await db.readyDb();
    const fresh = 'R'.repeat(43);
    await db.setDb(proj.id, {
      operation: 'rotate',
      appPasswordEnc: encrypt(TEST_KEYS.current, fresh, managedDbPasswordAad(proj.id)),
    });
    const deploymentId = randomUUID();
    await interrupted({ kind: 'db-rotate', projectId: proj.id, deploymentId });
    await ctx.docker.getContainer(container).stop();
    expect(await recover()).toBe(1);
    expect(await db.dbRow(proj.id)).toMatchObject({ operation: null, error: null });
    expect(enqueued).toEqual([deploymentId]);
    // Por TCP se exige la contraseña (por el socket local, no).
    const login = await execIn(ctx.docker, container, [
      'psql',
      `postgres://app:${fresh}@${container}:5432/app`,
      '-tAc',
      'SELECT 1',
    ]);
    expect(login.stdout.trim()).toBe('1');
  });
});

describe('borrado interrumpido', () => {
  it('si no se había retirado nada, la BD vuelve a estar disponible', async () => {
    const { proj, container } = await db.readyDb();
    await db.seed(container);
    await db.setDb(proj.id, { status: 'deleting' });
    await interrupted({ kind: 'db-delete', projectId: proj.id, finalBackup: true });
    expect(await recover()).toBe(1);
    const row = await db.dbRow(proj.id);
    expect(row).toMatchObject({ status: 'ready' });
    expect(row.error).toMatch(/no se ha borrado nada/i);
    expect(await db.tableExists(container, 'clientes')).toBe(true);
  });

  it('si ya se había retirado el contenedor, con su copia final hecha, se termina', async () => {
    const { proj, container } = await db.readyDb();
    await db.setDb(proj.id, { status: 'deleting' });
    expect((await createBackup(db.deps(), target(proj), 'final')).ok).toBe(true);
    await interrupted({ kind: 'db-delete', projectId: proj.id, finalBackup: true });
    await ctx.docker.getContainer(container).remove({ force: true });
    expect(await recover()).toBe(1);
    expect(await db.dbRow(proj.id)).toBeUndefined();
    expect(await db.volumeExists(proj.id)).toBe(false);
  });

  it('si falta el contenedor pero no se llegó a hacer la copia final pedida, no se borran los datos', async () => {
    const { proj, container } = await db.readyDb();
    await db.setDb(proj.id, { status: 'deleting' });
    await interrupted({ kind: 'db-delete', projectId: proj.id, finalBackup: true });
    await ctx.docker.getContainer(container).remove({ force: true });
    await recover();
    expect(await db.dbRow(proj.id)).toMatchObject({ status: 'ready' });
    expect(await db.volumeExists(proj.id)).toBe(true);
  });
});

describe('cuando no se puede anotar cómo ha acabado', () => {
  it('una copia o una restauración siguen pendientes: la vuelta periódica las cierra y avisa', async () => {
    // Postgres deja de responder al acabar el volcado y vuelve cuando ya se ha dejado de insistir.
    const losingResult = () => {
      let lost = false;
      return jobDeps({
        db: failingWhen(ctx.db, 'update', (table) => lost && table === databaseBackup),
        hooks: { afterDump: async () => void (lost = true) },
      });
    };
    const manual = await db.readyDb();
    const daily = await db.readyDb();
    const restored = await db.readyDb();
    await db.seed(restored.container);
    const before = await db.checksum(restored.container, 'clientes');
    const old = await createBackup(db.deps(), target(restored.proj), 'manual');
    const { id, name } = manual.proj;
    const row = { projectId: id, projectName: name, kind: 'manual' as const };
    const [queued] = await ctx.db.insert(databaseBackup).values(row).returning();
    await db.setDb(id, { operation: 'backup' });
    await db.setDb(restored.proj.id, { operation: 'restore' });
    await Promise.allSettled([
      manualBackup(losingResult(), id, queued!.id),
      backupAll(losingResult()),
      restoreBackup(losingResult(), restored.proj.id, old.id),
    ]);

    const projects = [manual.proj, daily.proj, restored.proj];
    const rows = () => Promise.all(projects.map((proj) => db.dbRow(proj.id)));
    expect((await rows()).map(({ operation }) => operation)).toEqual([
      'backup',
      'backup',
      'restore',
    ]);
    for (const proj of projects) await db.setDb(proj.id, { updatedAt: LONG_AGO() });
    expect(await recover(false)).toBe(3);
    expect((await rows()).map(({ operation }) => operation)).toEqual([null, null, null]);
    for (const proj of projects) {
      const copies = (await db.backups(proj.id)).filter((copy) => copy.id !== old.id);
      expect(copies.map(({ status }) => status)).toEqual(['failed']);
      expect(await events(proj.id)).toContain('backup_failed');
      const alerts = await ctx.db.select().from(alert).where(eq(alert.projectId, proj.id));
      expect(alerts.map(({ kind }) => kind)).toEqual(['backup_failed']);
    }
    expect((await db.dbRow(restored.proj.id)).error).toMatch(/No se había tocado/);
    expect(await db.checksum(restored.container, 'clientes')).toBe(before);
  }, 180_000);

  it.each([
    { operation: 'upgrade' as const, run: upgradeMinor, says: /se interrumpió/ },
    {
      operation: 'rotate' as const,
      run: (deps: DbJobDeps, id: string) => rotatePassword(deps, id, null),
      says: /No se pudo rotar/,
    },
  ])('un fallo que no se ha podido anotar no se calla: $operation', async (job) => {
    const proj = await ctx.newProject();
    // Las dos fallan: es de otra versión mayor y no tiene contenedor.
    await insertManagedDb(ctx.db, proj.id, { status: 'ready', image: 'postgres:16-alpine' });
    await db.setDb(proj.id, { operation: job.operation });
    const flaky = jobDeps({ db: failingOnce(ctx.db, 'update') });
    await expect(job.run(flaky, proj.id)).rejects.toThrow('ECONNREFUSED');
    expect(await db.dbRow(proj.id)).toMatchObject({ operation: job.operation, error: null });
    await db.setDb(proj.id, { updatedAt: LONG_AGO() });
    expect(await recover(false)).toBe(1);
    const row = await db.dbRow(proj.id);
    expect(row.operation).toBeNull();
    expect(row.error).toMatch(job.says);
  });
});

describe('lo que NO está interrumpido no se toca', () => {
  it('un job que espera su turno se ejecutará: la fila sigue ocupada', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id);
    await add({ kind: 'db-create', projectId: proj.id });
    expect(await recover()).toBe(0);
    expect(await db.dbRow(proj.id)).toMatchObject({ status: 'creating' });
  });

  it('en la vuelta periódica: ni la operación en marcha ni la recién pedida; sí la abandonada', async () => {
    const running = await ctx.newProject();
    const recent = await ctx.newProject();
    const abandoned = await ctx.newProject();
    for (const proj of [running, recent, abandoned]) {
      await insertManagedDb(ctx.db, proj.id, { status: 'ready' });
      await db.setDb(proj.id, { operation: 'upgrade' });
    }
    for (const proj of [running, abandoned]) await db.setDb(proj.id, { updatedAt: LONG_AGO() });
    await interrupted({ kind: 'db-upgrade', projectId: running.id });

    expect(await recover(false)).toBe(1);
    expect((await db.dbRow(running.id)).operation).toBe('upgrade');
    expect((await db.dbRow(recent.id)).operation).toBe('upgrade');
    expect((await db.dbRow(abandoned.id)).operation).toBeNull();
  });

  it.each([
    { when: 'su trabajo ya está en la cola', queued: true },
    { when: 'la API todavía lo está encolando', queued: false },
  ])(
    'lo que se pide mientras se recupera otra BD, que puede tardar minutos, no se da por abandonado: $when',
    async ({ queued }) => {
      const projects = [await ctx.newProject(), await ctx.newProject()];
      const request = (updatedAt: Date) =>
        Promise.all(
          projects.map(({ id }) => db.setDb(id, { operation: 'upgrade' as const, updatedAt })),
        );
      for (const proj of projects) await insertManagedDb(ctx.db, proj.id, { status: 'ready' });
      await request(LONG_AGO());

      // La cola se mira por primera vez al recuperar una de las dos; para cuando le toca a la otra, se ha vuelto a pedir.
      const jobs = projects.map(
        ({ id }) => ({ data: { kind: 'db-upgrade', projectId: id } }) as Job,
      );
      let looks = 0;
      const queue = {
        getJobs: async () => {
          if (looks++ > 0) return queued ? jobs : [];
          if (!queued) await request(new Date());
          return [];
        },
      };
      expect(await recoverDbOperations(jobDeps(), queue, () => {}, { startup: false })).toBe(1);
      const rows = await Promise.all(projects.map(({ id }) => db.dbRow(id)));
      expect(rows.filter((row) => row.operation === 'upgrade')).toHaveLength(1);
    },
  );
});
