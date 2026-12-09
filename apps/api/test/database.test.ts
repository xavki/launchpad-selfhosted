import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { databaseEvent, deployment, managedDatabase, project } from '@launchpad/db';
import {
  MANAGED_DB_FLAVORS,
  type DbJobData,
  type ManagedDatabaseInfo,
  type Project,
} from '@launchpad/shared';
import { decrypt, managedDbPasswordAad } from '@launchpad/shared/crypto';
import type { DeployQueue } from '../src/deploy-queue';
import {
  createTestContext,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';

// BD gestionada en la API (Fase 7a): crear, inyección y conflictos con las variables, borrar con
// confirmación por nombre (la BD y el proyecto), rotar la contraseña. La contraseña nunca sale de la API.

const KEY = randomBytes(32);
let ctx: TestContext;
let cookie: string;
const jobs: unknown[] = [];

// Cola que solo apunta lo que se encola (el worker no corre en estos tests).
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
    env: { LOGIN_RATE_LIMIT_MAX: '1000', MASTER_KEY: KEY.toString('base64') },
    deployQueue: queue,
  });
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await resetDb(ctx.db);
  await seedAdmin(ctx.db);
  cookie = await loginCookie(ctx.app);
  jobs.length = 0;
});

function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT', url: string, payload?: object) {
  return ctx.app.inject({
    method,
    url,
    headers: { cookie, origin: WEB_ORIGIN },
    ...(payload ? { payload } : {}),
  });
}

async function newProject(name = 'nebula') {
  const res = await call('POST', '/api/projects', {
    name,
    repoUrl: 'https://github.com/xavki/nebula',
    subdomain: name,
  });
  expect(res.statusCode).toBe(201);
  return res.json<Project>();
}

async function dbRow(projectId: string) {
  const [row] = await ctx.db
    .select()
    .from(managedDatabase)
    .where(eq(managedDatabase.projectId, projectId));
  return row;
}

async function markReady(projectId: string) {
  await ctx.db
    .update(managedDatabase)
    .set({ status: 'ready', pgVersion: '17.12' })
    .where(eq(managedDatabase.projectId, projectId));
}

describe('crear', () => {
  it('202: fila en creating, contraseña cifrada con la AAD del proyecto, job encolado; la contraseña nunca sale', async () => {
    const proj = await newProject();
    const res = await call('POST', `/api/projects/${proj.id}/database`, {});
    expect(res.statusCode).toBe(202);
    const info = res.json<{ database: ManagedDatabaseInfo }>().database;
    expect(info).toMatchObject({ status: 'creating', inject: true, envName: 'DATABASE_URL' });
    expect(info.maskedUrl).toBe(`postgres://app:••••••@lp-db-${proj.id}:5432/app`);
    expect(jobs).toEqual([{ kind: 'db-create', projectId: proj.id }]);

    const row = (await dbRow(proj.id))!;
    const password = decrypt(KEY, row.appPasswordEnc, managedDbPasswordAad(proj.id));
    expect(password).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Con la AAD de otro proyecto no se descifra.
    expect(() =>
      decrypt(KEY, row.appPasswordEnc, managedDbPasswordAad(randomBytes(16).toString('hex'))),
    ).toThrow();
    // Ninguna respuesta contiene la contraseña ni el texto cifrado.
    for (const url of [
      `/api/projects/${proj.id}/database`,
      `/api/projects/${proj.id}`,
      '/api/projects',
    ]) {
      const body = (await call('GET', url)).body;
      expect(body).not.toContain(password);
      expect(body).not.toContain(row.appPasswordEnc);
    }
    expect((await call('GET', `/api/projects/${proj.id}`)).json<Project>().hasDatabase).toBe(true);
    // No se sube el contador de cambios al pedirla: lo hace el worker cuando está LISTA.
    const [p] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(p!.envRuntimeVersion).toBe(0);
  });

  it('409 si ya tiene BD; 404 si el proyecto no existe; 400 con un nombre reservado; 401 sin sesión', async () => {
    const proj = await newProject();
    expect((await call('POST', `/api/projects/${proj.id}/database`, {})).statusCode).toBe(202);
    expect((await call('POST', `/api/projects/${proj.id}/database`, {})).statusCode).toBe(409);
    expect(
      (await call('POST', `/api/projects/${crypto.randomUUID()}/database`, {})).statusCode,
    ).toBe(404);
    const other = await newProject('otro');
    for (const envName of ['PORT', 'LP_DB', 'LAUNCHPAD_URL', '1MAL']) {
      expect(
        (await call('POST', `/api/projects/${other.id}/database`, { envName })).statusCode,
        envName,
      ).toBe(400);
    }
    const anon = await ctx.app.inject({
      method: 'POST',
      url: `/api/projects/${other.id}/database`,
      payload: {},
    });
    expect(anon.statusCode).toBe(401);
  });

  it('si la cola no está disponible: 503 y no queda ninguna fila a medias', async () => {
    const proj = await newProject();
    const original = queue.enqueueDb;
    queue.enqueueDb = async () => {
      throw new Error('Redis caído');
    };
    try {
      expect((await call('POST', `/api/projects/${proj.id}/database`, {})).statusCode).toBe(503);
      expect(await dbRow(proj.id)).toBeUndefined();
    } finally {
      queue.enqueueDb = original;
    }
  });
});

describe('inyección y conflicto con las variables del proyecto (D2)', () => {
  it('con una variable DATABASE_URL propia: crear con inyección → 409; sin inyección → sí', async () => {
    const proj = await newProject();
    expect(
      (
        await call('PUT', `/api/projects/${proj.id}/env/DATABASE_URL`, {
          value: 'postgres://vm',
          scope: 'runtime',
        })
      ).statusCode,
    ).toBe(200);
    const clash = await call('POST', `/api/projects/${proj.id}/database`, {});
    expect(clash.statusCode).toBe(409);
    expect(clash.json()).toMatchObject({ error: 'ENV_CONFLICT' });
    expect(await dbRow(proj.id)).toBeUndefined();
    expect(
      (await call('POST', `/api/projects/${proj.id}/database`, { inject: false })).statusCode,
    ).toBe(202);
    // Activarla más tarde sigue chocando hasta que se borre la propia.
    await markReady(proj.id);
    expect(
      (await call('PATCH', `/api/projects/${proj.id}/database`, { inject: true })).statusCode,
    ).toBe(409);
    expect((await call('DELETE', `/api/projects/${proj.id}/env/DATABASE_URL`)).statusCode).toBe(
      204,
    );
    expect(
      (await call('PATCH', `/api/projects/${proj.id}/database`, { inject: true })).statusCode,
    ).toBe(200);
  });

  it('con la inyección activa no se puede crear (ni importar) una variable con ese nombre', async () => {
    const proj = await newProject();
    await call('POST', `/api/projects/${proj.id}/database`, { envName: 'DB_URL' });
    const put = await call('PUT', `/api/projects/${proj.id}/env/DB_URL`, {
      value: 'x',
      scope: 'runtime',
    });
    expect(put.statusCode).toBe(409);
    expect(put.json()).toMatchObject({ error: 'ENV_CONFLICT' });
    const imported = await call('POST', `/api/projects/${proj.id}/env/import`, {
      content: 'OTRA=1\nDB_URL=postgres://x\n',
      scopes: {},
      dryRun: false,
    });
    expect(imported.statusCode).toBe(409);
    expect(imported.json()).toMatchObject({ error: 'ENV_CONFLICT' });
    // Otro nombre, sin problema.
    expect(
      (
        await call('PUT', `/api/projects/${proj.id}/env/DATABASE_URL`, {
          value: 'x',
          scope: 'runtime',
        })
      ).statusCode,
    ).toBe(200);
  });

  it('cambiar la inyección o su nombre con la BD lista sube el contador (cambios sin aplicar) y se registra', async () => {
    const proj = await newProject();
    await call('POST', `/api/projects/${proj.id}/database`, {});
    await markReady(proj.id);
    const version = async () =>
      (await ctx.db.select().from(project).where(eq(project.id, proj.id)))[0]!.envRuntimeVersion;
    const v0 = await version();
    expect(
      (await call('PATCH', `/api/projects/${proj.id}/database`, { inject: false })).statusCode,
    ).toBe(200);
    expect(await version()).toBe(v0 + 1);
    expect(
      (await call('PATCH', `/api/projects/${proj.id}/database`, { inject: false })).statusCode,
    ).toBe(200);
    expect(await version()).toBe(v0 + 1);
    expect(
      (
        await call('PATCH', `/api/projects/${proj.id}/database`, {
          inject: true,
          envName: 'PG_URL',
        })
      ).statusCode,
    ).toBe(200);
    expect(await version()).toBe(v0 + 2);
    const events = await ctx.db
      .select()
      .from(databaseEvent)
      .where(eq(databaseEvent.projectId, proj.id));
    expect(events.map((e) => e.kind)).toEqual(['injection_changed', 'injection_changed']);
  });
});

describe('borrar con confirmación', () => {
  it('borrar la BD: el nombre debe coincidir; con una operación en curso → 409', async () => {
    const proj = await newProject();
    await call('POST', `/api/projects/${proj.id}/database`, {});
    await markReady(proj.id);
    jobs.length = 0;
    expect((await call('DELETE', `/api/projects/${proj.id}/database`)).statusCode).toBe(400);
    expect(
      (
        await call('DELETE', `/api/projects/${proj.id}/database`, {
          confirmName: 'otro',
          finalBackup: false,
        })
      ).statusCode,
    ).toBe(400);
    await ctx.db
      .update(managedDatabase)
      .set({ operation: 'backup' })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(
      (
        await call('DELETE', `/api/projects/${proj.id}/database`, {
          confirmName: 'nebula',
          finalBackup: false,
        })
      ).statusCode,
    ).toBe(409);
    await ctx.db
      .update(managedDatabase)
      .set({ operation: null })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(jobs).toEqual([]);
    expect(
      (
        await call('DELETE', `/api/projects/${proj.id}/database`, {
          confirmName: 'nebula',
          finalBackup: false,
        })
      ).statusCode,
    ).toBe(202);
    expect((await dbRow(proj.id))!.status).toBe('deleting');
    expect(jobs).toEqual([{ kind: 'db-delete', projectId: proj.id, finalBackup: false }]);
  });

  it('borrar un proyecto CON BD exige escribir su nombre; sin BD, no', async () => {
    const proj = await newProject();
    await call('POST', `/api/projects/${proj.id}/database`, {});
    await markReady(proj.id);
    expect((await call('DELETE', `/api/projects/${proj.id}`)).statusCode).toBe(400);
    expect(
      (
        await call('DELETE', `/api/projects/${proj.id}`, {
          confirmName: 'nexor',
          finalBackup: false,
        })
      ).statusCode,
    ).toBe(400);
    expect((await ctx.db.select().from(project)).length).toBe(1);
    expect(
      (
        await call('DELETE', `/api/projects/${proj.id}`, {
          confirmName: 'nebula',
          finalBackup: false,
        })
      ).statusCode,
    ).toBe(204);
    expect(await ctx.db.select().from(project)).toEqual([]);

    const plain = await newProject('sin-bd');
    expect((await call('DELETE', `/api/projects/${plain.id}`)).statusCode).toBe(204);
  });
});

describe('rotar la contraseña', () => {
  it('BD no lista → 409; lista → contraseña nueva, operación en curso y job (con el deploy si la app está en marcha)', async () => {
    const proj = await newProject();
    await call('POST', `/api/projects/${proj.id}/database`, {});
    expect(
      (await call('POST', `/api/projects/${proj.id}/database/rotate-password`)).statusCode,
    ).toBe(409);
    await markReady(proj.id);
    const before = (await dbRow(proj.id))!.appPasswordEnc;
    jobs.length = 0;
    const res = await call('POST', `/api/projects/${proj.id}/database/rotate-password`);
    expect(res.statusCode).toBe(202);
    const row = (await dbRow(proj.id))!;
    expect(row.operation).toBe('rotate');
    expect(row.appPasswordEnc).not.toBe(before);
    expect(jobs).toEqual([{ kind: 'db-rotate', projectId: proj.id, deploymentId: null }]);
    expect(
      (await call('POST', `/api/projects/${proj.id}/database/rotate-password`)).statusCode,
    ).toBe(409);

    // Con una versión en marcha: se prepara el deploy que la recrea con la URL nueva.
    await ctx.db
      .update(managedDatabase)
      .set({ operation: null })
      .where(eq(managedDatabase.projectId, proj.id));
    const [running] = await ctx.db
      .insert(deployment)
      .values({
        projectId: proj.id,
        branch: 'main',
        port: 3000,
        status: 'running',
        imageTag: 'launchpad/x:y',
      })
      .returning();
    jobs.length = 0;
    const withApp = await call('POST', `/api/projects/${proj.id}/database/rotate-password`);
    const { deploymentId } = withApp.json<{ deploymentId: string }>();
    expect(deploymentId).toBeTruthy();
    expect(jobs).toEqual([{ kind: 'db-rotate', projectId: proj.id, deploymentId }]);
    const [apply] = await ctx.db.select().from(deployment).where(eq(deployment.id, deploymentId));
    expect(apply).toMatchObject({ status: 'queued', imageTag: running!.imageTag, trigger: 'env' });
  });

  it('si la cola falla: la contraseña guardada vuelve a la de antes y el deploy preparado queda fallido', async () => {
    const proj = await newProject();
    await call('POST', `/api/projects/${proj.id}/database`, {});
    await markReady(proj.id);
    await ctx.db.insert(deployment).values({
      projectId: proj.id,
      branch: 'main',
      port: 3000,
      status: 'running',
      imageTag: 'launchpad/x:y',
    });
    const before = (await dbRow(proj.id))!.appPasswordEnc;
    const original = queue.enqueueDb;
    queue.enqueueDb = async () => {
      throw new Error('Redis caído');
    };
    try {
      expect(
        (await call('POST', `/api/projects/${proj.id}/database/rotate-password`)).statusCode,
      ).toBe(503);
    } finally {
      queue.enqueueDb = original;
    }
    const row = (await dbRow(proj.id))!;
    expect(row).toMatchObject({ operation: null, appPasswordEnc: before });
    const deps = await ctx.db.select().from(deployment).where(eq(deployment.projectId, proj.id));
    expect(deps.find((d) => d.trigger === 'env')?.status).toBe('failed');
  });
});

describe('Fase 9d: tipo de BD', () => {
  it('por defecto «postgres» con su imagen; «pgvector» guarda la imagen de pgvector', async () => {
    const a = await newProject('app-a');
    const plain = await call('POST', `/api/projects/${a.id}/database`, {});
    expect(plain.statusCode).toBe(202);
    expect(plain.json<{ database: ManagedDatabaseInfo }>().database.flavor).toBe('postgres');
    expect((await dbRow(a.id))!).toMatchObject({
      flavor: 'postgres',
      image: MANAGED_DB_FLAVORS.postgres.image,
    });

    const b = await newProject('app-b');
    const vec = await call('POST', `/api/projects/${b.id}/database`, { flavor: 'pgvector' });
    expect(vec.statusCode).toBe(202);
    expect(vec.json<{ database: ManagedDatabaseInfo }>().database.flavor).toBe('pgvector');
    expect((await dbRow(b.id))!).toMatchObject({
      flavor: 'pgvector',
      image: MANAGED_DB_FLAVORS.pgvector.image,
    });
  });

  it('un tipo desconocido → 400; el tipo no se puede cambiar después', async () => {
    const proj = await newProject();
    expect(
      (await call('POST', `/api/projects/${proj.id}/database`, { flavor: 'timescale' })).statusCode,
    ).toBe(400);
    expect((await call('POST', `/api/projects/${proj.id}/database`, {})).statusCode).toBe(202);
    const change = await call('PATCH', `/api/projects/${proj.id}/database`, { flavor: 'pgvector' });
    expect(change.statusCode).toBe(400);
    expect((await dbRow(proj.id))!.flavor).toBe('postgres');
  });

  it('una fila creada sin tipo (BD anterior a la 9d) queda como «postgres», con su imagen intacta', async () => {
    const proj = await newProject();
    await ctx.db.insert(managedDatabase).values({
      projectId: proj.id,
      status: 'ready',
      image: MANAGED_DB_FLAVORS.postgres.image,
      appPasswordEnc: 'x',
      cpus: 0.5,
      memoryMb: 512,
    });
    expect((await dbRow(proj.id))!).toMatchObject({
      flavor: 'postgres',
      image: MANAGED_DB_FLAVORS.postgres.image,
    });
  });

  it('«actualización disponible» compara con la imagen de SU tipo', async () => {
    const proj = await newProject();
    await call('POST', `/api/projects/${proj.id}/database`, { flavor: 'pgvector' });
    await markReady(proj.id);
    const info = async () =>
      (await call('GET', `/api/projects/${proj.id}/database`)).json<{
        database: ManagedDatabaseInfo;
      }>().database;
    expect((await info()).upgradeAvailable).toBe(false);
    const upToDate = await call('POST', `/api/projects/${proj.id}/database/upgrade`);
    expect(upToDate.statusCode).toBe(409);
    await ctx.db
      .update(managedDatabase)
      .set({
        image:
          'pgvector/pgvector:0.8.2-pg17-bookworm@sha256:feb68f4f15446397d8cac7f4fe48fe4586de83160d1fc48b46283312d1a33966',
      })
      .where(eq(managedDatabase.projectId, proj.id));
    expect((await info()).upgradeAvailable).toBe(true);
  });
});
