import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { databaseBackup, databaseEvent, managedDatabase } from '@launchpad/db';
import type { DatabaseBackupInfo, DbJobData, Project } from '@launchpad/shared';
import type { DeployQueue } from '../src/deploy-queue';
import {
  createTestContext,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';

// Copias, importación, descarga y actualización en la API (Fase 7b). El worker no corre: se comprueba lo
// que la API valida, guarda y encola. Lo que hace el worker está en apps/worker/test/db-backup.test.ts.

const KEY = randomBytes(32);
const BACKUPS_DIR = join(tmpdir(), `lp-api-backups-${process.pid}`);
const IMPORTS_DIR = join(tmpdir(), `lp-api-imports-${process.pid}`);
let ctx: TestContext;
let cookie: string;
const jobs: unknown[] = [];
const queue: DeployQueue = {
  enqueue: async (deploymentId) => void jobs.push({ kind: 'deploy', deploymentId }),
  enqueueOperation: async (kind, projectId) => void jobs.push({ kind, projectId }),
  enqueueCleanup: async (projectId, options) =>
    void jobs.push({ kind: 'cleanup', projectId, ...options }),
  enqueueDb: async (data: DbJobData) => void jobs.push(data),
  enqueueAlertTest: async () => {},
  enqueueExternalRoutes: async () => {},
  close: async () => {},
};

beforeAll(async () => {
  ctx = await createTestContext({
    env: {
      LOGIN_RATE_LIMIT_MAX: '1000',
      MASTER_KEY: KEY.toString('base64'),
      BACKUPS_DIR,
      IMPORTS_DIR,
      IMPORT_MAX_MB: '1',
    },
    deployQueue: queue,
  });
});
afterAll(async () => {
  await ctx.close();
  await rm(BACKUPS_DIR, { recursive: true, force: true });
  await rm(IMPORTS_DIR, { recursive: true, force: true });
});
beforeEach(async () => {
  await resetDb(ctx.db);
  await seedAdmin(ctx.db);
  cookie = await loginCookie(ctx.app);
  jobs.length = 0;
  await rm(IMPORTS_DIR, { recursive: true, force: true });
});

function call(method: 'GET' | 'POST' | 'DELETE', url: string, payload?: object) {
  return ctx.app.inject({
    method,
    url,
    headers: { cookie, origin: WEB_ORIGIN },
    ...(payload ? { payload } : {}),
  });
}

function upload(
  projectId: string,
  body: Buffer | string,
  contentType = 'application/octet-stream',
) {
  return ctx.app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/database/import`,
    headers: { cookie, origin: WEB_ORIGIN, 'content-type': contentType },
    payload: body,
  });
}

async function readyProject(name = 'nebula', image?: string) {
  const res = await call('POST', '/api/projects', {
    name,
    repoUrl: 'https://github.com/xavki/nebula',
    subdomain: name,
  });
  const proj = res.json<Project>();
  expect(
    (await call('POST', `/api/projects/${proj.id}/database`, { inject: false })).statusCode,
  ).toBe(202);
  await ctx.db
    .update(managedDatabase)
    .set({ status: 'ready', pgVersion: '17.12', ...(image ? { image } : {}) })
    .where(eq(managedDatabase.projectId, proj.id));
  jobs.length = 0;
  return proj;
}

async function okBackup(
  projectId: string | null,
  projectName: string,
  content = 'PGDMP-contenido',
) {
  const [row] = await ctx.db
    .insert(databaseBackup)
    .values({
      projectId,
      projectName,
      kind: projectId ? 'manual' : 'final',
      status: 'ok',
      sizeBytes: content.length,
    })
    .returning();
  await mkdir(BACKUPS_DIR, { recursive: true });
  await writeFile(join(BACKUPS_DIR, `${row!.id}.dump`), content);
  return row!;
}

// Cabecera de un dump -Fc como la escribe pg_dump (formato 1.16) con las versiones indicadas.
function customDumpHeader(from: string, by: string): Buffer {
  const int = (v: number) =>
    Buffer.from([0, v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >> 24) & 255]);
  const str = (s: string) => Buffer.concat([int(s.length), Buffer.from(s)]);
  return Buffer.concat([
    Buffer.from('PGDMP'),
    Buffer.from([1, 16, 0, 4, 8, 1, 0]),
    ...[0, 0, 3, 26, 10, 126, 0].map(int),
    str('nebula'),
    str(from),
    str(by),
    Buffer.alloc(200, 0),
  ]);
}

async function dbOperation(projectId: string) {
  const [row] = await ctx.db
    .select()
    .from(managedDatabase)
    .where(eq(managedDatabase.projectId, projectId));
  return row!.operation;
}

describe('copias', () => {
  it('copia manual: fila en cola, operación marcada y job; otra a la vez → 409; si la cola falla → 503 y se libera', async () => {
    const proj = await readyProject();
    const res = await call('POST', `/api/projects/${proj.id}/database/backups`);
    expect(res.statusCode).toBe(202);
    const backup = res.json<DatabaseBackupInfo>();
    expect(backup).toMatchObject({ kind: 'manual', status: 'queued', projectName: 'nebula' });
    expect(jobs).toEqual([{ kind: 'db-backup', projectId: proj.id, backupId: backup.id }]);
    expect(await dbOperation(proj.id)).toBe('backup');
    expect((await call('POST', `/api/projects/${proj.id}/database/backups`)).statusCode).toBe(409);

    await ctx.db
      .update(managedDatabase)
      .set({ operation: null })
      .where(eq(managedDatabase.projectId, proj.id));
    const original = queue.enqueueDb;
    queue.enqueueDb = async () => {
      throw new Error('Redis caído');
    };
    try {
      expect((await call('POST', `/api/projects/${proj.id}/database/backups`)).statusCode).toBe(
        503,
      );
    } finally {
      queue.enqueueDb = original;
    }
    expect(await dbOperation(proj.id)).toBeNull();
    const list = (await call('GET', `/api/projects/${proj.id}/database/backups`)).json<
      DatabaseBackupInfo[]
    >();
    expect(list.map((b) => b.status).sort()).toEqual(['failed', 'queued']);
  });

  it('restaurar: hay que escribir el nombre; solo copias de ESTE proyecto y completas', async () => {
    const proj = await readyProject();
    const other = await readyProject('otro');
    const mine = await okBackup(proj.id, proj.name);
    const theirs = await okBackup(other.id, other.name);
    const url = (id: string) => `/api/projects/${proj.id}/database/backups/${id}/restore`;
    expect((await call('POST', url(mine.id))).statusCode).toBe(400);
    expect((await call('POST', url(mine.id), { confirmName: 'otro' })).statusCode).toBe(400);
    expect((await call('POST', url(theirs.id), { confirmName: 'nebula' })).statusCode).toBe(404);
    const [running] = await ctx.db
      .insert(databaseBackup)
      .values({ projectId: proj.id, projectName: proj.name, kind: 'manual', status: 'running' })
      .returning();
    expect((await call('POST', url(running!.id), { confirmName: 'nebula' })).statusCode).toBe(409);
    expect(jobs).toEqual([]);
    expect((await call('POST', url(mine.id), { confirmName: 'nebula' })).statusCode).toBe(202);
    expect(jobs).toEqual([{ kind: 'db-restore', projectId: proj.id, backupId: mine.id }]);
    expect(await dbOperation(proj.id)).toBe('restore');
  });

  it('borrar una copia: deja de verse (el worker borra el fichero); una en curso no se puede borrar', async () => {
    const proj = await readyProject();
    const backup = await okBackup(proj.id, proj.name);
    expect(
      (await call('DELETE', `/api/projects/${proj.id}/database/backups/${backup.id}`)).statusCode,
    ).toBe(204);
    expect((await call('GET', `/api/projects/${proj.id}/database/backups`)).json()).toEqual([]);
    const [running] = await ctx.db
      .insert(databaseBackup)
      .values({ projectId: proj.id, projectName: proj.name, kind: 'manual', status: 'running' })
      .returning();
    expect(
      (await call('DELETE', `/api/projects/${proj.id}/database/backups/${running!.id}`)).statusCode,
    ).toBe(404);
  });
});

describe('descargar', () => {
  it('descarga el fichero con su nombre y lo registra; caducada o sin fichero → 404; un id que no es uuid → 400', async () => {
    const proj = await readyProject();
    const backup = await okBackup(proj.id, proj.name, 'PGDMP-datos-de-prueba');
    const res = await call('GET', `/api/database-backups/${backup.id}/download`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('PGDMP-datos-de-prueba');
    expect(res.headers['content-disposition']).toMatch(
      /^attachment; filename="nebula-manual-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}\.dump"$/,
    );
    expect(res.headers['cache-control']).toBe('no-store');
    const events = await ctx.db
      .select()
      .from(databaseEvent)
      .where(eq(databaseEvent.projectId, proj.id));
    expect(events.map((e) => e.kind)).toContain('downloaded');

    await ctx.db
      .update(databaseBackup)
      .set({ expiresAt: new Date(0) })
      .where(eq(databaseBackup.id, backup.id));
    expect((await call('GET', `/api/database-backups/${backup.id}/download`)).statusCode).toBe(404);
    const missing = await okBackup(proj.id, proj.name);
    await rm(join(BACKUPS_DIR, `${missing.id}.dump`));
    expect((await call('GET', `/api/database-backups/${missing.id}/download`)).statusCode).toBe(
      404,
    );
    for (const bad of ['..%2F..%2Fetc%2Fpasswd', 'no-es-uuid']) {
      expect((await call('GET', `/api/database-backups/${bad}/download`)).statusCode, bad).toBe(
        400,
      );
    }
    expect(
      (await ctx.app.inject({ method: 'GET', url: `/api/database-backups/${backup.id}/download` }))
        .statusCode,
    ).toBe(401);
  });

  it('copias finales de proyectos borrados: se listan, se descargan y se pueden borrar', async () => {
    const orphan = await okBackup(null, 'borrado');
    const list = (await call('GET', '/api/database-backups/orphans')).json<DatabaseBackupInfo[]>();
    expect(list.map((b) => b.projectName)).toEqual(['borrado']);
    expect((await call('GET', `/api/database-backups/${orphan.id}/download`)).statusCode).toBe(200);
    expect((await call('DELETE', `/api/database-backups/${orphan.id}`)).statusCode).toBe(204);
    expect((await call('GET', '/api/database-backups/orphans')).json()).toEqual([]);
  });
});

describe('importar', () => {
  it('rechaza al momento: otro tipo de contenido, demasiado grande, vacío o que no es un dump (y lo explica)', async () => {
    const proj = await readyProject();
    expect((await upload(proj.id, 'x', 'text/plain')).statusCode).toBe(415);
    expect((await upload(proj.id, Buffer.alloc(2 * 1024 * 1024, 65))).statusCode).toBe(413);
    expect((await upload(proj.id, Buffer.alloc(0))).statusCode).toBe(400);
    const binary = await upload(proj.id, randomBytes(4096));
    expect(binary.statusCode).toBe(400);
    expect(binary.json().message).toMatch(/pg_dump -Fc/);
    expect(jobs).toEqual([]);
    expect(await readdir(IMPORTS_DIR).catch(() => [])).toEqual([]);
    expect(await dbOperation(proj.id)).toBeNull();
  });

  it('un dump de PostgreSQL 18 se rechaza con un mensaje claro (custom y SQL plano)', async () => {
    const proj = await readyProject();
    const custom = await upload(proj.id, customDumpHeader('18.1', '18.1'));
    expect(custom.statusCode).toBe(400);
    expect(custom.json()).toMatchObject({ error: 'DUMP_TOO_NEW' });
    expect(custom.json().message).toMatch(/PostgreSQL 18.*PostgreSQL 17/);
    // pg_dump 18 contra un servidor 17 también: el formato lo escribió un pg_dump más nuevo.
    expect((await upload(proj.id, customDumpHeader('17.12', '18.1'))).statusCode).toBe(400);
    const plain = await upload(
      proj.id,
      '--\n-- PostgreSQL database dump\n--\n\n-- Dumped from database version 18.1\n-- Dumped by pg_dump version 18.1\n\nSET statement_timeout = 0;\n',
    );
    expect(plain.statusCode).toBe(400);
    expect(plain.json().message).toMatch(/PostgreSQL 18/);
    expect(jobs).toEqual([]);
    expect(await readdir(IMPORTS_DIR).catch(() => [])).toEqual([]);
  });

  it('un dump válido de PostgreSQL 17: se guarda, se marca la operación y se encola', async () => {
    const proj = await readyProject();
    const res = await upload(proj.id, customDumpHeader('17.11', '17.11'));
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ format: 'custom', sourceVersion: 17 });
    const files = await readdir(IMPORTS_DIR);
    expect(files).toHaveLength(1);
    const job = jobs[0] as { kind: string; importId: string; format: string };
    expect(job).toMatchObject({ kind: 'db-import', projectId: proj.id, format: 'custom' });
    expect(files[0]).toBe(`${job.importId}.dump`);
    expect(await dbOperation(proj.id)).toBe('import');
    // Ocupada: otra importación → 409 y no queda el fichero.
    expect((await upload(proj.id, '-- SQL\nSELECT 1;\n')).statusCode).toBe(409);
    expect(await readdir(IMPORTS_DIR)).toHaveLength(1);
  });
});

describe('borrar con copia final y actualizar', () => {
  it('la copia final viaja al worker al borrar la BD y al borrar el proyecto', async () => {
    const proj = await readyProject();
    expect(
      (await call('DELETE', `/api/projects/${proj.id}/database`, { confirmName: 'nebula' }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await call('DELETE', `/api/projects/${proj.id}/database`, {
          confirmName: 'nebula',
          finalBackup: true,
        })
      ).statusCode,
    ).toBe(202);
    expect(jobs).toEqual([{ kind: 'db-delete', projectId: proj.id, finalBackup: true }]);

    const other = await readyProject('otro');
    expect(
      (await call('DELETE', `/api/projects/${other.id}`, { confirmName: 'otro' })).statusCode,
    ).toBe(400);
    expect(
      (
        await call('DELETE', `/api/projects/${other.id}`, {
          confirmName: 'otro',
          finalBackup: false,
        })
      ).statusCode,
    ).toBe(204);
    expect(jobs.at(-1)).toEqual({
      kind: 'cleanup',
      projectId: other.id,
      finalBackup: false,
      projectName: 'otro',
    });
  });

  it('actualizar: ya en la última → 409; con una imagen anterior → job', async () => {
    const proj = await readyProject();
    expect((await call('POST', `/api/projects/${proj.id}/database/upgrade`)).statusCode).toBe(409);
    const old = await readyProject('viejo', 'postgres:17.11-alpine');
    const info = (await call('GET', `/api/projects/${old.id}/database`)).json();
    expect(info.database.upgradeAvailable).toBe(true);
    expect((await call('POST', `/api/projects/${old.id}/database/upgrade`)).statusCode).toBe(202);
    expect(jobs).toEqual([{ kind: 'db-upgrade', projectId: old.id }]);
  });
});
