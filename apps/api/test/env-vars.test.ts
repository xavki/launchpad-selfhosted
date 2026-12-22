import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { Queue } from 'bullmq';
import { and, eq, getTableColumns, getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as schema from '@launchpad/db';
import { managedDatabase, deployment, project, projectEnvVar } from '@launchpad/db';
import {
  BUILD_QUEUE,
  type Deployment,
  type EnvVarInfo,
  type EnvVarsResponse,
  type ImportEnvResponse,
  type JobData,
  type Project,
} from '@launchpad/shared';
import {
  decrypt,
  encrypt,
  envVarAad,
  repoTokenAad,
  webhookSecretAad,
  managedDbPasswordAad,
} from '@launchpad/shared/crypto';
import { ENCRYPTED_COLUMNS, rotateKeys, RotationError } from '../src/key-rotation';
import {
  createTestContext,
  createTestRedis,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';

// Variables de entorno (Fase 5): cifrado, el valor runtime nunca sale de la API ni de sus logs,
// límites, contadores de cambios, importación de .env, «Aplicar» y rotación de la MASTER_KEY.

const KEY = randomBytes(32);
const SECRET = 'sk_live_valor_muy_secreto_123';
const PUBLIC = 'https://api.publica.example.com';

let ctx: TestContext;
let redis: Redis;
let queue: Queue<JobData>;
let cookie: string;
let logs = '';

beforeAll(async () => {
  const stream = new Writable({
    write(chunk, _enc, done) {
      logs += String(chunk);
      done();
    },
  });
  ctx = await createTestContext({
    env: { LOGIN_RATE_LIMIT_MAX: '1000', MASTER_KEY: KEY.toString('base64') },
    logger: { stream },
  });
  redis = createTestRedis();
  queue = new Queue<JobData>(BUILD_QUEUE, { connection: redis });
});
afterAll(async () => {
  await queue.close();
  redis.disconnect();
  await ctx.close();
});
beforeEach(async () => {
  await resetDb(ctx.db);
  await redis.flushdb();
  await seedAdmin(ctx.db);
  cookie = await loginCookie(ctx.app);
  logs = '';
});

function headers() {
  return { cookie, origin: WEB_ORIGIN };
}

async function newProject(name = 'app') {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: headers(),
    payload: { name, repoUrl: `https://github.com/usuario/${name}`, subdomain: name },
  });
  return res.json<Project>();
}

function put(projectId: string, name: string, payload: object) {
  return ctx.app.inject({
    method: 'PUT',
    url: `/api/projects/${projectId}/env/${name}`,
    headers: headers(),
    payload,
  });
}

async function getEnv(projectId: string) {
  const res = await ctx.app.inject({
    method: 'GET',
    url: `/api/projects/${projectId}/env`,
    headers: { cookie },
  });
  expect(res.statusCode).toBe(200);
  return res.json<EnvVarsResponse>();
}

async function versions(projectId: string) {
  const [row] = await ctx.db
    .select({ runtime: project.envRuntimeVersion, build: project.envBuildVersion })
    .from(project)
    .where(eq(project.id, projectId));
  return row!;
}

async function stored(projectId: string, name: string) {
  const [row] = await ctx.db
    .select()
    .from(projectEnvVar)
    .where(and(eq(projectEnvVar.projectId, projectId), eq(projectEnvVar.name, name)));
  return row!;
}

describe('crear, leer y borrar', () => {
  it('runtime: se cifra con su AAD y su valor nunca se devuelve', async () => {
    const proj = await newProject();
    const res = await put(proj.id, 'STRIPE_KEY', { scope: 'runtime', value: SECRET });
    expect(res.statusCode).toBe(200);
    expect(res.json<EnvVarInfo>()).toMatchObject({
      name: 'STRIPE_KEY',
      scope: 'runtime',
      value: null,
    });
    expect(res.body).not.toContain(SECRET);

    const row = await stored(proj.id, 'STRIPE_KEY');
    expect(row.valueEnc).not.toContain(SECRET);
    expect(decrypt(KEY, row.valueEnc, envVarAad(proj.id, 'runtime', 'STRIPE_KEY'))).toBe(SECRET);

    const listed = await getEnv(proj.id);
    expect(listed.vars).toEqual([expect.objectContaining({ name: 'STRIPE_KEY', value: null })]);
    expect(JSON.stringify(listed)).not.toContain(SECRET);
  });

  it('build: el valor sí se devuelve (es público) y lleva el aviso si parece un secreto', async () => {
    const proj = await newProject();
    await put(proj.id, 'VITE_API_URL', { scope: 'build', value: PUBLIC });
    const res = await put(proj.id, 'VITE_SECRET_TOKEN', { scope: 'build', value: 'abcdefgh' });
    expect(res.json<EnvVarInfo>().warnings[0]).toMatchObject({
      code: 'BUILD_SECRET_NAME',
      strong: true,
    });
    const listed = await getEnv(proj.id);
    expect(listed.vars.find((v) => v.name === 'VITE_API_URL')?.value).toBe(PUBLIC);
  });

  it('borrar una variable', async () => {
    const proj = await newProject();
    await put(proj.id, 'A_VAR', { scope: 'runtime', value: SECRET });
    const del = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/projects/${proj.id}/env/A_VAR`,
      headers: headers(),
    });
    expect(del.statusCode).toBe(204);
    expect((await getEnv(proj.id)).vars).toEqual([]);
    const again = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/projects/${proj.id}/env/A_VAR`,
      headers: headers(),
    });
    expect(again.statusCode).toBe(404);
  });

  it('borrar el proyecto borra sus variables', async () => {
    const proj = await newProject();
    await put(proj.id, 'A_VAR', { scope: 'runtime', value: SECRET });
    await ctx.app.inject({ method: 'DELETE', url: `/api/projects/${proj.id}`, headers: headers() });
    expect(await ctx.db.select().from(projectEnvVar)).toEqual([]);
  });

  it('cambiar el ámbito sin valor vuelve a cifrar con la AAD nueva', async () => {
    const proj = await newProject();
    await put(proj.id, 'VITE_X', { scope: 'runtime', value: PUBLIC });
    const res = await put(proj.id, 'VITE_X', { scope: 'build' });
    expect(res.statusCode).toBe(200);
    expect(res.json<EnvVarInfo>().value).toBe(PUBLIC);
    const row = await stored(proj.id, 'VITE_X');
    expect(decrypt(KEY, row.valueEnc, envVarAad(proj.id, 'build', 'VITE_X'))).toBe(PUBLIC);
    expect(() => decrypt(KEY, row.valueEnc, envVarAad(proj.id, 'runtime', 'VITE_X'))).toThrow();
  });
});

describe('validación', () => {
  it.each([
    ['nombre inválido', '1BAD', { scope: 'runtime', value: 'x' }],
    ['PORT reservada', 'PORT', { scope: 'runtime', value: '1' }],
    ['prefijo LAUNCHPAD_', 'LAUNCHPAD_ID', { scope: 'runtime', value: 'x' }],
    ['DOCKER_HOST en build', 'DOCKER_HOST', { scope: 'build', value: 'x' }],
    ['byte NUL', 'A_VAR', { scope: 'runtime', value: 'a\u0000b' }],
    ['valor de más de 32 KB', 'A_VAR', { scope: 'runtime', value: 'x'.repeat(32 * 1024 + 1) }],
    ['ámbito desconocido', 'A_VAR', { scope: 'public', value: 'x' }],
    ['variable nueva sin valor', 'A_VAR', { scope: 'runtime' }],
  ])('400: %s', async (_label, name, payload) => {
    const proj = await newProject();
    const res = await put(proj.id, name, payload);
    expect(res.statusCode).toBe(400);
    expect(await ctx.db.select().from(projectEnvVar)).toEqual([]);
  });

  it('la BD rechaza un nombre reservado aunque se salte la API (CHECK)', async () => {
    const proj = await newProject();
    await expect(
      ctx.db
        .insert(projectEnvVar)
        .values({ projectId: proj.id, name: 'port', scope: 'runtime', valueEnc: 'v1:x:y:z' }),
    ).rejects.toThrow();
    await expect(
      ctx.db.insert(projectEnvVar).values({
        projectId: proj.id,
        name: 'BUILDX_BUILDER',
        scope: 'build',
        valueEnc: 'v1:x:y:z',
      }),
    ).rejects.toThrow();
  });

  it('límite de 100 variables por proyecto', async () => {
    const proj = await newProject();
    const enc = (name: string) => encrypt(KEY, 'v', envVarAad(proj.id, 'runtime', name));
    await ctx.db.insert(projectEnvVar).values(
      Array.from({ length: 100 }, (_, i) => ({
        projectId: proj.id,
        name: `V${i}`,
        scope: 'runtime' as const,
        valueEnc: enc(`V${i}`),
      })),
    );
    const res = await put(proj.id, 'ONE_MORE', { scope: 'runtime', value: 'x' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'ENV_LIMIT' });
    // Reemplazar una existente sí se puede.
    expect((await put(proj.id, 'V1', { scope: 'runtime', value: 'y' })).statusCode).toBe(200);
  });

  it('límite de 64 KB en total', async () => {
    const proj = await newProject();
    expect(
      (await put(proj.id, 'BIG1', { scope: 'runtime', value: 'x'.repeat(32 * 1024) })).statusCode,
    ).toBe(200);
    expect(
      (await put(proj.id, 'BIG2', { scope: 'runtime', value: 'x'.repeat(32 * 1024) })).statusCode,
    ).toBe(200);
    const res = await put(proj.id, 'BIG3', { scope: 'runtime', value: 'x' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'ENV_LIMIT' });
  });

  it('sin sesión 401, sin origen verificable 403, proyecto inexistente 404', async () => {
    const proj = await newProject();
    const noSession = await ctx.app.inject({ method: 'GET', url: `/api/projects/${proj.id}/env` });
    expect(noSession.statusCode).toBe(401);
    const csrf = await ctx.app.inject({
      method: 'PUT',
      url: `/api/projects/${proj.id}/env/A_VAR`,
      headers: { cookie, origin: 'https://evil.example.com' },
      payload: { scope: 'runtime', value: 'x' },
    });
    expect(csrf.statusCode).toBe(403);
    const missing = await put('00000000-0000-4000-8000-000000000000', 'A_VAR', {
      scope: 'runtime',
      value: 'x',
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe('contadores de cambios y «cambios sin aplicar»', () => {
  it('cada cambio incrementa solo el contador de su ámbito (y ambos al cambiar de ámbito)', async () => {
    const proj = await newProject();
    await put(proj.id, 'SECRET_A', { scope: 'runtime', value: SECRET });
    expect(await versions(proj.id)).toEqual({ runtime: 1, build: 0 });
    await put(proj.id, 'VITE_A', { scope: 'build', value: PUBLIC });
    expect(await versions(proj.id)).toEqual({ runtime: 1, build: 1 });
    await put(proj.id, 'VITE_A', { scope: 'runtime' });
    expect(await versions(proj.id)).toEqual({ runtime: 2, build: 2 });
    await ctx.app.inject({
      method: 'DELETE',
      url: `/api/projects/${proj.id}/env/SECRET_A`,
      headers: headers(),
    });
    expect(await versions(proj.id)).toEqual({ runtime: 3, build: 2 });
  });

  it('pending compara con la versión en marcha', async () => {
    const proj = await newProject();
    expect((await getEnv(proj.id)).pending).toEqual({ runtime: false, build: false });
    await ctx.db.insert(deployment).values({
      projectId: proj.id,
      branch: 'main',
      port: 3000,
      status: 'running',
      runningAt: new Date(),
      imageTag: 'launchpad/x:y',
      envRuntimeVersion: 0,
      envBuildVersion: 0,
    });
    expect((await getEnv(proj.id)).pending).toEqual({ runtime: false, build: false });
    await put(proj.id, 'SECRET_A', { scope: 'runtime', value: SECRET });
    expect((await getEnv(proj.id)).pending).toEqual({ runtime: true, build: false });
    await put(proj.id, 'VITE_A', { scope: 'build', value: PUBLIC });
    expect((await getEnv(proj.id)).pending).toEqual({ runtime: true, build: true });
  });
});

describe('importar un .env', () => {
  const content = [
    '# pegado desde un .env',
    `export DATABASE_URL="postgres://u:${SECRET}@db.example.com/app"`,
    `VITE_API_URL=${PUBLIC}`,
    'PORT=3000',
    'sin-igual',
  ].join('\r\n');

  it('vista previa: no escribe nada, errores por línea, sin valores', async () => {
    const proj = await newProject();
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/projects/${proj.id}/env/import`,
      headers: headers(),
      payload: { content, dryRun: true },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<ImportEnvResponse>();
    expect(body.entries.map((e) => [e.name, e.scope, e.issue !== null])).toEqual([
      ['DATABASE_URL', 'runtime', false],
      ['VITE_API_URL', 'build', false],
      ['PORT', 'runtime', true],
    ]);
    expect(body.errors).toEqual([{ line: 5, message: expect.any(String) }]);
    expect(res.body).not.toContain(SECRET);
    expect(res.body).not.toContain(PUBLIC);
    expect(await ctx.db.select().from(projectEnvVar)).toEqual([]);
  });

  it('confirmar con errores → 400 y nada escrito', async () => {
    const proj = await newProject();
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/projects/${proj.id}/env/import`,
      headers: headers(),
      payload: { content, dryRun: false },
    });
    expect(res.statusCode).toBe(400);
    expect(await ctx.db.select().from(projectEnvVar)).toEqual([]);
  });

  it('confirmar: escribe, sobrescribe las existentes y respeta el ámbito elegido', async () => {
    const proj = await newProject();
    await put(proj.id, 'DATABASE_URL', { scope: 'runtime', value: 'antiguo-valor' });
    const ok =
      'export DATABASE_URL="postgres://nuevo-valor"\nVITE_API_URL=' +
      PUBLIC +
      '\nAPI_BASE=https://x.example';
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/projects/${proj.id}/env/import`,
      headers: headers(),
      payload: { content: ok, dryRun: false, scopes: { API_BASE: 'build' } },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<ImportEnvResponse>();
    expect(body.imported).toBe(3);
    expect(body.entries.find((e) => e.name === 'DATABASE_URL')?.exists).toBe(true);
    const row = await stored(proj.id, 'DATABASE_URL');
    expect(decrypt(KEY, row.valueEnc, envVarAad(proj.id, 'runtime', 'DATABASE_URL'))).toBe(
      'postgres://nuevo-valor',
    );
    expect((await stored(proj.id, 'API_BASE')).scope).toBe('build');
    expect(await versions(proj.id)).toEqual({ runtime: 2, build: 1 });
  });
});

describe('«Aplicar»', () => {
  async function running(projId: string) {
    const [row] = await ctx.db
      .insert(deployment)
      .values({
        projectId: projId,
        branch: 'main',
        port: 3000,
        status: 'running',
        runningAt: new Date(),
        imageTag: `launchpad/${projId}:actual`,
        type: 'node',
        healthcheckPath: '/salud',
        commitSha: 'b'.repeat(40),
        envRuntimeVersion: 0,
        envBuildVersion: 4,
      })
      .returning();
    return row!;
  }

  it('sin versión en marcha → 409', async () => {
    const proj = await newProject();
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/projects/${proj.id}/env/apply`,
      headers: headers(),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: 'NOT_RUNNING' });
  });

  it('crea un deploy `env` con la misma imagen, encola y NO pausa el deploy automático', async () => {
    const proj = await newProject();
    const current = await running(proj.id);
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/projects/${proj.id}/env/apply`,
      headers: headers(),
    });
    expect(res.statusCode).toBe(201);
    const created = res.json<Deployment>();
    expect(created).toMatchObject({
      trigger: 'env',
      status: 'queued',
      sourceDeploymentId: current.id,
      imageTag: current.imageTag,
      port: 3000,
      type: 'node',
      healthcheckPath: '/salud',
      envBuildVersion: 4,
    });
    const jobs = await queue.getJobs(['waiting', 'prioritized', 'delayed']);
    expect(jobs.map((j) => j.data)).toContainEqual({ kind: 'deploy', deploymentId: created.id });
    const [after] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(after?.autoDeploy).toBe(true);
    // Un segundo «Aplicar» mientras el primero está en cola → 409.
    const again = await ctx.app.inject({
      method: 'POST',
      url: `/api/projects/${proj.id}/env/apply`,
      headers: headers(),
    });
    expect(again.statusCode).toBe(409);
  });

  it('el rollback copia la versión de build de la imagen de origen', async () => {
    const proj = await newProject();
    await running(proj.id);
    const [old] = await ctx.db
      .insert(deployment)
      .values({
        projectId: proj.id,
        branch: 'main',
        port: 3000,
        status: 'stopped',
        runningAt: new Date(),
        stoppedAt: new Date(),
        imageTag: `launchpad/${proj.id}:vieja`,
        envBuildVersion: 2,
      })
      .returning();
    const res = await ctx.app.inject({
      method: 'POST',
      url: `/api/deployments/${old!.id}/rollback`,
      headers: headers(),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json<Deployment>().envBuildVersion).toBe(2);
  });
});

describe('sin MASTER_KEY', () => {
  it('escribir → 503; leer sigue funcionando', async () => {
    const noKey = await createTestContext({ env: { LOGIN_RATE_LIMIT_MAX: '1000' } });
    try {
      const c = await loginCookie(noKey.app);
      const proj = await newProject();
      const res = await noKey.app.inject({
        method: 'PUT',
        url: `/api/projects/${proj.id}/env/A_VAR`,
        headers: { cookie: c, origin: WEB_ORIGIN },
        payload: { scope: 'runtime', value: 'x' },
      });
      expect(res.statusCode).toBe(503);
      const get = await noKey.app.inject({
        method: 'GET',
        url: `/api/projects/${proj.id}/env`,
        headers: { cookie: c },
      });
      expect(get.statusCode).toBe(200);
    } finally {
      await noKey.close();
    }
  });
});

describe('los valores nunca aparecen en los logs de la API', () => {
  it('ni al guardar, importar, leer o fallar la validación', async () => {
    const proj = await newProject();
    await put(proj.id, 'STRIPE_KEY', { scope: 'runtime', value: SECRET });
    await put(proj.id, 'VITE_API_URL', { scope: 'build', value: PUBLIC });
    await put(proj.id, 'BAD', { scope: 'runtime', value: `${SECRET}\u0000` });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/projects/${proj.id}/env/import`,
      headers: headers(),
      payload: { content: `OTHER=${SECRET}-2\nBROKEN="${SECRET}-3`, dryRun: false },
    });
    await getEnv(proj.id);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs).not.toContain(SECRET);
    expect(logs).not.toContain(PUBLIC);
  });
});

describe('rotación de la MASTER_KEY', () => {
  async function seedEncrypted(key: Buffer) {
    const proj = await newProject();
    await ctx.db
      .update(project)
      .set({
        webhookSecretEnc: encrypt(key, 'webhook-secret-x', webhookSecretAad(proj.id)),
        repoTokenEnc: encrypt(key, 'github_pat_rotacion', repoTokenAad(proj.id)),
      })
      .where(eq(project.id, proj.id));
    await ctx.db.insert(projectEnvVar).values([
      {
        projectId: proj.id,
        name: 'A_VAR',
        scope: 'runtime',
        valueEnc: encrypt(key, 'valor-a', envVarAad(proj.id, 'runtime', 'A_VAR')),
      },
      {
        projectId: proj.id,
        name: 'VITE_B',
        scope: 'build',
        valueEnc: encrypt(key, 'valor-b', envVarAad(proj.id, 'build', 'VITE_B')),
      },
    ]);
    // Fase 7: la contraseña de la BD gestionada también va cifrada con la MASTER_KEY.
    await ctx.db.insert(managedDatabase).values({
      projectId: proj.id,
      image: 'postgres:17',
      appPasswordEnc: encrypt(key, 'pw-de-la-bd', managedDbPasswordAad(proj.id)),
      cpus: 0.5,
      memoryMb: 512,
    });
    return proj;
  }

  it('vuelve a cifrar webhooks y variables con la clave nueva; es idempotente', async () => {
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    const proj = await seedEncrypted(oldKey);
    const first = await rotateKeys(ctx.db, { current: newKey, previous: oldKey });
    expect(first).toEqual({
      webhookSecrets: { rotated: 1, alreadyCurrent: 0 },
      repoTokens: { rotated: 1, alreadyCurrent: 0 },
      envVars: { rotated: 2, alreadyCurrent: 0 },
      databases: { rotated: 1, alreadyCurrent: 0 },
    });
    const [mdb] = await ctx.db
      .select()
      .from(managedDatabase)
      .where(eq(managedDatabase.projectId, proj.id));
    expect(decrypt(newKey, mdb!.appPasswordEnc, managedDbPasswordAad(proj.id))).toBe('pw-de-la-bd');
    const [p] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(decrypt(newKey, p!.webhookSecretEnc!, webhookSecretAad(proj.id))).toBe(
      'webhook-secret-x',
    );
    expect(decrypt(newKey, p!.repoTokenEnc!, repoTokenAad(proj.id))).toBe('github_pat_rotacion');
    const a = await stored(proj.id, 'A_VAR');
    expect(decrypt(newKey, a.valueEnc, envVarAad(proj.id, 'runtime', 'A_VAR'))).toBe('valor-a');
    const b = await stored(proj.id, 'VITE_B');
    expect(decrypt(newKey, b.valueEnc, envVarAad(proj.id, 'build', 'VITE_B'))).toBe('valor-b');
    // Sin la clave anterior todo sigue descifrándose: ya no hace falta.
    const second = await rotateKeys(ctx.db, { current: newKey, previous: null });
    expect(second).toEqual({
      webhookSecrets: { rotated: 0, alreadyCurrent: 1 },
      repoTokens: { rotated: 0, alreadyCurrent: 1 },
      envVars: { rotated: 0, alreadyCurrent: 2 },
      databases: { rotated: 0, alreadyCurrent: 1 },
    });
  });

  it('si una fila no se puede descifrar, aborta sin modificar nada', async () => {
    const oldKey = randomBytes(32);
    const newKey = randomBytes(32);
    const proj = await seedEncrypted(oldKey);
    // Una variable cifrada con una clave desconocida.
    await ctx.db.insert(projectEnvVar).values({
      projectId: proj.id,
      name: 'ZZ_UNKNOWN',
      scope: 'runtime',
      valueEnc: encrypt(randomBytes(32), 'x', envVarAad(proj.id, 'runtime', 'ZZ_UNKNOWN')),
    });
    const before = await ctx.db.select().from(projectEnvVar);
    const [projBefore] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    const error = await rotateKeys(ctx.db, { current: newKey, previous: oldKey }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(RotationError);
    expect((error as Error).message).toContain('ZZ_UNKNOWN');
    expect(await ctx.db.select().from(projectEnvVar)).toEqual(before);
    const [projAfter] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(projAfter?.webhookSecretEnc).toBe(projBefore?.webhookSecretEnc);
  });

  it('cubre todas las columnas cifradas del esquema (*_enc)', () => {
    const found: string[] = [];
    for (const value of Object.values(schema)) {
      if (!is(value, PgTable)) continue;
      for (const column of Object.values(getTableColumns(value))) {
        if (column.name.endsWith('_enc')) found.push(`${getTableName(value)}.${column.name}`);
      }
    }
    expect(found.sort()).toEqual([...ENCRYPTED_COLUMNS].sort());
  });
});
