import { cp, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Docker from 'dockerode';
import { eq, sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { randomBytes } from 'node:crypto';
import {
  createDb,
  deployment,
  managedDatabase,
  project,
  projectEnvVar,
  type Db,
} from '@launchpad/db';
import type { EnvVarScope } from '@launchpad/shared';
import { encrypt, envVarAad, managedDbPasswordAad, type Keyring } from '@launchpad/shared/crypto';
import { MANAGED_DB_FLAVORS } from '@launchpad/shared';
import type { CloneFn } from '../src/git';
import { runCommand, safeEnv } from '../src/run-command';

export function testDatabaseUrl(): string {
  const url = process.env.DATABASE_URL_TEST;
  if (!url) throw new Error('Falta DATABASE_URL_TEST (ver .env.example)');
  // Salvaguarda: nunca vaciar una BD que no sea de tests.
  if (!new URL(url).pathname.endsWith('_test')) {
    throw new Error('DATABASE_URL_TEST debe apuntar a una BD cuyo nombre termine en _test');
  }
  return url;
}

export function testRedisUrl(): string {
  const url = process.env.REDIS_URL_TEST;
  if (!url) throw new Error('Falta REDIS_URL_TEST (ver .env.example)');
  // Salvaguarda: los tests vacían la BD de Redis, así que nunca la 0 (la de desarrollo).
  const dbIndex = Number(new URL(url).pathname.slice(1));
  if (!Number.isInteger(dbIndex) || dbIndex < 1) {
    throw new Error('REDIS_URL_TEST debe indicar una BD de Redis distinta de la 0 (p. ej. /1)');
  }
  return url;
}

export function createTestServices() {
  const { db, close } = createDb(testDatabaseUrl());
  const redis = new Redis(testRedisUrl(), { maxRetriesPerRequest: 1 });
  const docker = new Docker();
  return {
    db,
    redis,
    docker,
    close: async () => {
      redis.disconnect();
      await close();
    },
  };
}

export async function resetState(db: Db, redis: Redis): Promise<void> {
  await db.execute(sql`TRUNCATE deployment, project RESTART IDENTITY CASCADE`);
  await redis.flushdb();
}

// Clave maestra de los tests (efímera, distinta en cada ejecución).
export const TEST_KEYS: Keyring = { current: randomBytes(32), previous: null };

// Guarda una variable cifrada igual que lo haría la API (y sube el contador de su ámbito).
export async function insertEnvVar(
  db: Db,
  projectId: string,
  name: string,
  scope: EnvVarScope,
  value: string,
  key: Buffer = TEST_KEYS.current,
) {
  await db.insert(projectEnvVar).values({
    projectId,
    name,
    scope,
    valueEnc: encrypt(key, value, envVarAad(projectId, scope, name)),
  });
  await db
    .update(project)
    .set(
      scope === 'runtime'
        ? { envRuntimeVersion: sql`${project.envRuntimeVersion} + 1` }
        : { envBuildVersion: sql`${project.envBuildVersion} + 1` },
    )
    .where(eq(project.id, projectId));
}

let counter = 0;

export async function insertProject(db: Db, overrides: Partial<typeof project.$inferInsert> = {}) {
  counter++;
  const [row] = await db
    .insert(project)
    .values({
      name: `fixture-${counter}`,
      subdomain: `fixture-${counter}`,
      repoUrl: 'https://github.com/usuario/fixture',
      branch: 'main',
      port: 8080,
      ...overrides,
    })
    .returning();
  return row!;
}

export async function insertDeployment(
  db: Db,
  projectId: string,
  overrides: Partial<typeof deployment.$inferInsert> = {},
) {
  const [row] = await db
    .insert(deployment)
    .values({ projectId, branch: 'main', port: 8080, ...overrides })
    .returning();
  return row!;
}

export function fixturePath(name: string): string {
  return fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
}

// Sustituto del clonado para los tests de build: copia un fixture y lo convierte en un repo git
// con un commit (así también se prueba la lectura del commit). El clonado real solo admite HTTPS
// y se prueba aparte en git.test.ts.
export function fixtureClone(
  source: string | Record<string, string>,
  calls: string[] = [],
): CloneFn {
  const name = typeof source === 'string' ? source : 'inline';
  return async (repoUrl, _branch, dest, onLine) => {
    calls.push(repoUrl);
    if (typeof source === 'string') {
      await cp(fixturePath(source), dest, { recursive: true });
    } else {
      // Repo "en línea": ficheros dados en el propio test (variantes v1/v2, root, etc.).
      for (const [file, content] of Object.entries(source)) {
        await mkdir(dirname(join(dest, file)), { recursive: true });
        await writeFile(join(dest, file), content);
      }
    }
    const env = safeEnv({
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    });
    for (const args of [
      ['init', '-q'],
      ['add', '.'],
      ['commit', '-q', '-m', `fixture ${name}`],
    ]) {
      const result = await runCommand('git', args, { cwd: dest, env, onLine });
      if (result.code !== 0) return result;
    }
    onLine(`fixture ${name} copiado`);
    return { code: 0, aborted: false };
  };
}

// Borra las imágenes creadas por los tests (las de los proyectos indicados).
export async function removeProjectImages(docker: Docker, projectIds: string[]): Promise<void> {
  for (const projectId of projectIds) {
    const images = await docker.listImages({
      filters: { label: [`launchpad.project=${projectId}`] },
    });
    for (const image of images) {
      await docker
        .getImage(image.Id)
        .remove({ force: true })
        .catch(() => {});
    }
  }
}

// Borra TODO lo que los tests crearon para estos proyectos: contenedores, redes e imágenes.
// (Solo recursos con las etiquetas de Launchpad y de esos proyectos.)
export async function removeProjectResources(docker: Docker, projectIds: string[]): Promise<void> {
  for (const projectId of projectIds) {
    const containers = await docker.listContainers({
      all: true,
      filters: { label: [`launchpad.project=${projectId}`] },
    });
    for (const c of containers) {
      await docker
        .getContainer(c.Id)
        .remove({ force: true, v: true })
        .catch(() => {});
    }
    const networks = await docker.listNetworks({
      filters: { label: [`launchpad.project=${projectId}`] },
    });
    for (const n of networks) {
      const network = docker.getNetwork(n.Id);
      const info = await network.inspect().catch(() => null);
      for (const id of Object.keys(info?.Containers ?? {})) {
        await network.disconnect({ Container: id, Force: true }).catch(() => {});
      }
      await network.remove().catch(() => {});
    }
  }
  for (const projectId of projectIds) {
    const { Volumes } = await docker.listVolumes({
      filters: { label: [`launchpad.project=${projectId}`] },
    });
    for (const v of Volumes ?? []) {
      await docker
        .getVolume(v.Name)
        .remove({ force: true })
        .catch(() => {});
    }
  }
  await removeProjectImages(docker, projectIds);
}

// Servidor Node mínimo para los repos "en línea": responde `body` y escucha en PORT.
export function nodeApp(body: string, extra = ''): Record<string, string> {
  return {
    'package.json': JSON.stringify({
      name: 'inline-app',
      private: true,
      scripts: { start: 'node server.js' },
    }),
    'server.js': [
      "const http = require('node:http');",
      extra,
      `http.createServer((req, res) => res.end(${JSON.stringify(body)})).listen(Number(process.env.PORT));`,
    ].join('\n'),
  };
}

// Fila de BD gestionada como la crea la API (Fase 7). Devuelve la contraseña generada (solo para el test).
export async function insertManagedDb(
  db: Db,
  projectId: string,
  overrides: {
    inject?: boolean;
    envName?: string;
    status?: 'creating' | 'ready' | 'deleting';
    image?: string;
    flavor?: 'postgres' | 'pgvector';
  } = {},
): Promise<string> {
  const password = randomBytes(32).toString('base64url');
  await db.insert(managedDatabase).values({
    projectId,
    status: overrides.status ?? 'creating',
    flavor: overrides.flavor ?? 'postgres',
    image: overrides.image ?? MANAGED_DB_FLAVORS[overrides.flavor ?? 'postgres'].image,
    appPasswordEnc: encrypt(TEST_KEYS.current, password, managedDbPasswordAad(projectId)),
    inject: overrides.inject ?? true,
    envName: overrides.envName ?? 'DATABASE_URL',
    cpus: 0.5,
    memoryMb: 256,
  });
  return password;
}

// El servicio real, salvo que fallan las llamadas a `method` que cumplan `when` (no responde).
export function failingWhen<T extends object>(
  service: T,
  method: keyof T,
  when: (...args: unknown[]) => boolean,
): T {
  return new Proxy(service, {
    get(target, prop) {
      const value = Reflect.get(target, prop) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        if (prop === method && when(...args)) throw new Error('ECONNREFUSED');
        return Reflect.apply(value, target, args);
      };
    },
  });
}

// Solo falla la primera llamada (se está reiniciando).
export function failingOnce<T extends object>(service: T, method: keyof T): T {
  let calls = 0;
  return failingWhen(service, method, () => calls++ === 0);
}
