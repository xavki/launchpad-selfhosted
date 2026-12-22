import { randomBytes, randomUUID } from 'node:crypto';
import type * as NodeFs from 'node:fs';
import { createWriteStream } from 'node:fs';
import type * as NodeFsPromises from 'node:fs/promises';
import { mkdir, open, readdir, rm, statfs, writeFile } from 'node:fs/promises';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseBackup, databaseEvent, deployment, managedDatabase, project } from '@launchpad/db';
import {
  ACTIVE_DEPLOYMENT_STATUSES,
  type DatabaseBackupInfo,
  type DbJobData,
  type Project,
} from '@launchpad/shared';
import type { DeployQueue } from '../src/deploy-queue';
import { removeStaleImports } from '../src/lib/imports';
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

// Los fallos de disco y de permisos no se pueden provocar igual en todos los sistemas (root lo lee todo): se simulan.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof NodeFs>();
  return { ...fs, createWriteStream: vi.fn(fs.createWriteStream) };
});
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof NodeFsPromises>();
  return { ...fs, open: vi.fn(fs.open), statfs: vi.fn(fs.statfs) };
});
const fsError = (code: string) => Object.assign(new Error(`${code}: simulado`), { code });

const KEY = randomBytes(32);
const BACKUPS_DIR = join(tmpdir(), `lp-api-backups-${process.pid}`);
const IMPORTS_DIR = join(tmpdir(), `lp-api-imports-${process.pid}`);
let ctx: TestContext;
let cookie: string;
const jobs: unknown[] = [];
const logLines: string[] = [];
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
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logLines.push(chunk.toString('utf8'));
      done();
    },
  });
  ctx = await createTestContext({
    logger: { stream },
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
  logLines.length = 0;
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
    repoUrl: 'https://github.com/usuario/nebula',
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

  it('si el servidor no puede leer el fichero: 500 que lo dice, el error en el log y sin constar como descargada', async () => {
    const proj = await readyProject();
    const backup = await okBackup(proj.id, proj.name);
    vi.mocked(open).mockRejectedValueOnce(fsError('EACCES'));
    const res = await call('GET', `/api/database-backups/${backup.id}/download`);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ error: 'BACKUP_UNREADABLE' });
    expect(logLines.join('')).toContain('EACCES');
    const events = await ctx.db
      .select()
      .from(databaseEvent)
      .where(eq(databaseEvent.projectId, proj.id));
    expect(events.map((e) => e.kind)).not.toContain('downloaded');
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

  it('un dump de PostgreSQL 18 se rechaza con un mensaje claro', async () => {
    const proj = await readyProject();
    const custom = await upload(proj.id, customDumpHeader('18.1', '18.1'));
    expect(custom.statusCode).toBe(400);
    expect(custom.json()).toMatchObject({ error: 'DUMP_TOO_NEW' });
    expect(custom.json().message).toMatch(/PostgreSQL 18.*PostgreSQL 17/);
    // pg_dump 18 contra un servidor 17 también: el formato lo escribió un pg_dump más nuevo.
    expect((await upload(proj.id, customDumpHeader('17.12', '18.1'))).statusCode).toBe(400);
    expect(jobs).toEqual([]);
    expect(await readdir(IMPORTS_DIR).catch(() => [])).toEqual([]);
  });

  it('un dump en SQL plano no se importa: dice qué formato hace falta', async () => {
    const proj = await readyProject();
    const plain = await upload(
      proj.id,
      '--\n-- PostgreSQL database dump\n--\n\n-- Dumped from database version 17.12\n\nSET statement_timeout = 0;\n',
    );
    expect(plain.statusCode).toBe(400);
    expect(plain.json()).toMatchObject({ error: 'INVALID_DUMP' });
    expect(plain.json().message).toMatch(/SQL plano.*pg_dump -Fc/);
    expect(jobs).toEqual([]);
    expect(await readdir(IMPORTS_DIR).catch(() => [])).toEqual([]);
    expect(await dbOperation(proj.id)).toBeNull();
  });

  it('un dump válido de PostgreSQL 17: se guarda, se marca la operación y se encola', async () => {
    const proj = await readyProject();
    const res = await upload(proj.id, customDumpHeader('17.11', '17.11'));
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ status: 'importing', sourceVersion: 17 });
    const files = await readdir(IMPORTS_DIR);
    expect(files).toHaveLength(1);
    const job = jobs[0] as { kind: string; importId: string };
    expect(job).toMatchObject({ kind: 'db-import', projectId: proj.id });
    expect(files[0]).toBe(`${job.importId}.dump`);
    expect(await dbOperation(proj.id)).toBe('import');
    // Ocupada: otra importación → 409 y no queda el fichero.
    expect((await upload(proj.id, customDumpHeader('17.11', '17.11'))).statusCode).toBe(409);
    expect(await readdir(IMPORTS_DIR)).toHaveLength(1);
  });
});

describe('BD ocupada: el mensaje lo dice en palabras, sin códigos internos', () => {
  it.each([
    [{ operation: 'backup' }, /se está haciendo una copia/],
    [{ operation: 'restore' }, /se está restaurando/],
    [{ operation: 'import' }, /se está importando/],
    [{ operation: 'upgrade' }, /se está actualizando/],
    [{ operation: 'rotate' }, /se está cambiando su contraseña/],
    [{ status: 'creating' }, /se está creando/],
    [{ status: 'failed' }, /está averiada/],
    [{ status: 'deleting' }, /se está borrando/],
  ] as const)('%o', async (state, words) => {
    const proj = await readyProject();
    await ctx.db.update(managedDatabase).set(state).where(eq(managedDatabase.projectId, proj.id));
    for (const url of ['backups', 'rotate-password']) {
      const res = await call('POST', `/api/projects/${proj.id}/database/${url}`);
      expect(res.statusCode).toBe(409);
      const { error, message } = res.json<{ error: string; message: string }>();
      expect(error).toBe('DATABASE_BUSY');
      expect(message).toMatch(words);
      expect(message).not.toMatch(
        /backup|restore|import\b|upgrade|rotate|creating|failed|deleting/,
      );
    }
  });
});

describe('importar: disco y permisos', () => {
  const dump = customDumpHeader('17.11', '17.11');

  it.each([
    ['disco lleno', 'ENOSPC', 507, 'DISK_FULL'],
    ['sin permiso para escribir', 'EACCES', 500, 'IMPORT_NOT_SAVED'],
  ])('%s: es un fallo del servidor, no una subida cortada', async (_caso, code, status, error) => {
    const proj = await readyProject();
    vi.mocked(createWriteStream).mockImplementationOnce(
      () =>
        new Writable({ write: (_chunk, _encoding, done) => done(fsError(code)) }) as ReturnType<
          typeof createWriteStream
        >,
    );
    const res = await upload(proj.id, dump);
    expect(res.statusCode).toBe(status);
    expect(res.json()).toMatchObject({ error });
    expect(logLines.join('')).toContain(`${code}: simulado`);
    expect(await dbOperation(proj.id)).toBeNull();
    expect(jobs).toEqual([]);
  });

  it('la carpeta de importaciones no se puede crear: 500 que lo dice', async () => {
    const proj = await readyProject();
    // En su sitio hay un fichero: mkdir falla de verdad.
    await writeFile(IMPORTS_DIR, '');
    const res = await upload(proj.id, dump);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toMatchObject({ error: 'IMPORT_NOT_SAVED' });
  });

  it('una subida que se corta: 400 en el log, con su causa, y sin restos', async () => {
    const proj = await readyProject();
    if (!ctx.app.server.listening) await ctx.app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = ctx.app.server.address() as AddressInfo;
    const socket = connect(port, '127.0.0.1');
    socket.write(
      [
        `POST /api/projects/${proj.id}/database/import HTTP/1.1`,
        'host: launchpad.test',
        `cookie: ${cookie}`,
        `origin: ${WEB_ORIGIN}`,
        'content-type: application/octet-stream',
        'content-length: 100000',
        '',
        'PGDMP',
      ].join('\r\n'),
    );
    await expect.poll(() => readdir(IMPORTS_DIR).catch(() => [])).toHaveLength(1);
    socket.destroy();
    await expect.poll(() => readdir(IMPORTS_DIR)).toEqual([]);
    await expect.poll(() => logLines.join('')).toMatch(/subida del dump se ha cortado/);
    expect(logLines.join('')).toMatch(/aborted/);
    expect(logLines.join('')).not.toMatch(/IMPORT_NOT_SAVED|no se pudo guardar/);
  });

  it('sin espacio para el tamaño anunciado: 507 antes de recibir nada', async () => {
    const proj = await readyProject();
    vi.mocked(statfs).mockResolvedValueOnce({ bavail: 1, bsize: dump.length } as never);
    vi.mocked(createWriteStream).mockClear();
    const res = await upload(proj.id, dump);
    expect(res.statusCode).toBe(507);
    expect(res.json()).toMatchObject({ error: 'DISK_FULL' });
    expect(createWriteStream).not.toHaveBeenCalled();
    expect(await dbOperation(proj.id)).toBeNull();
  });

  it('restos de subidas cortadas al morir la API: se borran al arrancar, si nadie está importando', async () => {
    const proj = await readyProject();
    const stale = `${randomUUID()}.dump`;
    await mkdir(IMPORTS_DIR, { recursive: true });
    for (const name of [stale, 'ajeno.dump']) await writeFile(join(IMPORTS_DIR, name), 'x');
    await ctx.db
      .update(managedDatabase)
      .set({ operation: 'import' })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(await removeStaleImports(ctx.db, IMPORTS_DIR)).toBe(0);
    await ctx.db
      .update(managedDatabase)
      .set({ operation: null })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(await removeStaleImports(ctx.db, IMPORTS_DIR)).toBe(1);
    expect(await readdir(IMPORTS_DIR)).toEqual(['ajeno.dump']);
    // Sin la carpeta (todavía no se ha importado nada) no hay nada que hacer.
    await rm(IMPORTS_DIR, { recursive: true });
    expect(await removeStaleImports(ctx.db, IMPORTS_DIR)).toBe(0);
  });
});

describe('restaurar o importar y desplegar a la vez', () => {
  async function setOperation(
    projectId: string,
    operation: 'restore' | 'import' | 'backup' | null,
  ) {
    await ctx.db
      .update(managedDatabase)
      .set({ operation })
      .where(eq(managedDatabase.projectId, projectId));
  }

  it.each([...ACTIVE_DEPLOYMENT_STATUSES])(
    'con un deploy en «%s» no se restaura ni se importa: 409 y no cambia nada',
    async (status) => {
      const proj = await readyProject();
      const backup = await okBackup(proj.id, proj.name);
      await ctx.db
        .insert(deployment)
        .values({ projectId: proj.id, branch: 'main', port: 3000, status });
      const restored = await call(
        'POST',
        `/api/projects/${proj.id}/database/backups/${backup.id}/restore`,
        { confirmName: proj.name },
      );
      expect(restored.statusCode).toBe(409);
      expect(restored.json()).toMatchObject({ error: 'DEPLOY_IN_PROGRESS' });
      const imported = await upload(proj.id, customDumpHeader('17.11', '17.11'));
      expect(imported.statusCode).toBe(409);
      expect(imported.json()).toMatchObject({ error: 'DEPLOY_IN_PROGRESS' });
      expect(await dbOperation(proj.id)).toBeNull();
      expect(jobs).toEqual([]);
      expect(await readdir(IMPORTS_DIR).catch(() => [])).toEqual([]);
      // Una copia solo lee: esa sí.
      expect((await call('POST', `/api/projects/${proj.id}/database/backups`)).statusCode).toBe(
        202,
      );
    },
  );

  it.each(['restore', 'import'] as const)(
    'durante «%s» no se despliega, ni rollback, ni aplicar variables, ni arrancar: 409 y no cambia nada',
    async (operation) => {
      const proj = await readyProject();
      const base = { projectId: proj.id, branch: 'main', port: 3000, runningAt: new Date() };
      const [old] = await ctx.db
        .insert(deployment)
        .values({ ...base, status: 'stopped', imageTag: 'launchpad/x:1', stoppedAt: new Date() })
        .returning();
      await setOperation(proj.id, operation);
      const blocked = async (url: string) => {
        const res = await call('POST', url);
        expect(res.statusCode, url).toBe(409);
        expect(res.json(), url).toMatchObject({ error: 'DATABASE_BUSY' });
      };
      // Con la versión parada, «Arrancar»; con otra en marcha, «Aplicar variables».
      await blocked(`/api/projects/${proj.id}/start`);
      await ctx.db
        .insert(deployment)
        .values({ ...base, status: 'running', imageTag: 'launchpad/x:2' });
      await blocked(`/api/projects/${proj.id}/env/apply`);
      await blocked(`/api/projects/${proj.id}/deployments`);
      await blocked(`/api/deployments/${old!.id}/rollback`);
      expect(jobs).toEqual([]);
      const rows = await ctx.db
        .select({ status: deployment.status })
        .from(deployment)
        .where(eq(deployment.projectId, proj.id));
      expect(rows.map((r) => r.status).sort()).toEqual(['running', 'stopped']);
      const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
      expect(row!.autoDeploy).toBe(true);
      // Una copia no lo impide.
      await setOperation(proj.id, 'backup');
      expect((await call('POST', `/api/projects/${proj.id}/deployments`)).statusCode).toBe(201);
    },
  );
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
    expect(jobs).toEqual([
      { kind: 'db-delete', projectId: proj.id, finalBackup: true, wasFailed: false },
    ]);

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
