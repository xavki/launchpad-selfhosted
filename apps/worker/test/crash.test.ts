import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Queue } from 'bullmq';
import { eq } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { deployment, type DeploymentRow } from '@launchpad/db';
import { BUILD_QUEUE, deploymentLogStreamKey, type JobData } from '@launchpad/shared';
import { projectRouteId, routeUpstream } from '../src/caddy';
import { appContainerName } from '../src/docker-resources';
import { upstreamFor } from '../src/runtime';
import { ADMIN_URL, httpViaCaddy, projectHostName, TEST, testCaddyClient } from './caddy-harness';
import {
  createTestServices,
  insertDeployment,
  insertProject,
  removeProjectResources,
  resetState,
  testDatabaseUrl,
  testRedisUrl,
} from './helpers';

// CAÍDAS REALES del worker: se arranca el worker de verdad (src/index.ts) como PROCESO aparte, se le
// encola un deploy de un repo real (octocat/Spoon-Knife, clonado de GitHub) y se le mata con SIGKILL
// (kill -9: sin catch, sin finally, sin cierre ordenado) en mitad del cambio de versión. Después se
// arranca otro worker y se comprueba que su recuperación de arranque deja todo coherente.
//
// Para matarlo en el instante exacto, el worker se congela en ese punto con LP_TEST_PAUSE_AT (solo
// activo con NODE_ENV=test). En Linux (CI, x64 y arm64) es un SIGKILL real; en Windows, Node lo
// traduce a TerminateProcess, que también mata el proceso en el acto.

const services = createTestServices();
const { db, docker } = services;
const caddy = testCaddyClient();
const WORKER_DIR = fileURLToPath(new URL('..', import.meta.url));
const SUBDOMAIN = 'crash';
let buildRoot = '';
let projectId = '';
let queue: Queue<JobData>;
let queueRedis: Redis;
const workers: ChildProcess[] = [];

interface Worker {
  child: ChildProcess;
  output: string[];
  waitFor(pattern: RegExp, timeoutMs?: number): Promise<void>;
}

function startWorker(
  pauseAt?: 'beforeSwitch' | 'afterSwitch' | 'afterCommit',
  databaseUrl = testDatabaseUrl(),
): Worker {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: WORKER_DIR,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DATABASE_URL: databaseUrl,
      REDIS_URL: testRedisUrl(),
      BASE_DOMAIN: TEST.baseDomain,
      CADDY_ADMIN_URL: ADMIN_URL,
      CADDY_CONTAINER: TEST.caddyName,
      APP_SUBNET_POOL: TEST.subnetPool,
      APP_MEMORY_MB: '256',
      BUILD_ROOT: buildRoot,
      RECONCILE_INTERVAL_SECONDS: '3600',
      DRAIN_SECONDS: '1',
      RESERVED_SUBDOMAINS: '',
      LP_TEST_PAUSE_AT: pauseAt ?? '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  workers.push(child);
  const output: string[] = [];
  const listeners = new Set<() => void>();
  const onData = (chunk: Buffer) => {
    output.push(...chunk.toString('utf8').split('\n').filter(Boolean));
    for (const listener of listeners) listener();
  };
  child.stdout!.on('data', onData);
  child.stderr!.on('data', onData);
  return {
    child,
    output,
    waitFor(pattern, timeoutMs = 180_000) {
      return new Promise((resolve, reject) => {
        const check = () => {
          if (output.some((line) => pattern.test(line))) {
            listeners.delete(check);
            clearTimeout(timer);
            resolve();
          }
        };
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(
            new Error(
              `El worker no escribió ${pattern} en ${timeoutMs} ms:\n${output.slice(-20).join('\n')}`,
            ),
          );
        }, timeoutMs);
        listeners.add(check);
        child.once('exit', (code, signal) => {
          if (!output.some((line) => pattern.test(line))) {
            clearTimeout(timer);
            reject(
              new Error(
                `El worker terminó (code=${code}, signal=${signal}):\n${output.slice(-20).join('\n')}`,
              ),
            );
          }
        });
        check();
      });
    },
  };
}

// kill -9 y espera a que el proceso desaparezca de verdad.
async function kill9(worker: Worker) {
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    worker.child.once('exit', (code, signal) => resolve({ code, signal })),
  );
  expect(worker.child.kill('SIGKILL')).toBe(true);
  const result = await exited;
  console.log(
    `[evidencia] worker pid=${worker.child.pid} matado con SIGKILL → exit code=${result.code} signal=${result.signal}`,
  );
  return result;
}

async function stopWorker(worker: Worker) {
  if (worker.child.exitCode !== null || worker.child.signalCode !== null) return;
  const exited = new Promise((resolve) => worker.child.once('exit', resolve));
  worker.child.kill('SIGKILL');
  await exited;
}

// Un paso intermedio hasta Postgres. Al cortarlo, para quien lo usa es como si Postgres se hubiera parado.
async function stoppablePostgres() {
  const real = new URL(testDatabaseUrl());
  const sockets = new Set<Socket>();
  const server = createServer((client) => {
    const upstream = connect(Number(real.port || 5432), real.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => [client, upstream].forEach((end) => end.destroy()));
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = new URL(real);
  url.host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url: url.href,
    stop() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

async function load(id: string): Promise<DeploymentRow> {
  const [row] = await db.select().from(deployment).where(eq(deployment.id, id));
  return row!;
}

async function waitStatus(id: string, status: DeploymentRow['status'], timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await load(id);
    if (row.status === status) return row;
    if (Date.now() > deadline)
      throw new Error(`deploy ${id}: estado ${row.status}, se esperaba ${status}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

async function newDeployment() {
  const dep = await insertDeployment(db, projectId, { port: 8080 });
  await queue.add(
    'build',
    { kind: 'deploy', deploymentId: dep.id },
    { jobId: dep.id, attempts: 1 },
  );
  return dep;
}

async function upstream() {
  return routeUpstream(await caddy.getRoute(projectRouteId(projectId)));
}

async function containerExists(deploymentId: string) {
  return docker
    .getContainer(appContainerName(deploymentId))
    .inspect()
    .then(
      () => true,
      () => false,
    );
}

let current: DeploymentRow;
let first: DeploymentRow;

beforeAll(async () => {
  buildRoot = await mkdtemp(join(tmpdir(), 'lp-crash-'));
  await resetState(db, services.redis);
  queueRedis = new Redis(testRedisUrl(), { maxRetriesPerRequest: null });
  queue = new Queue<JobData>(BUILD_QUEUE, { connection: queueRedis });
  const proj = await insertProject(db, {
    subdomain: SUBDOMAIN,
    repoUrl: 'https://github.com/octocat/Spoon-Knife',
    branch: 'main',
    port: 8080,
  });
  projectId = proj.id;

  // Versión inicial con un worker normal.
  const worker = startWorker();
  await worker.waitFor(/escuchando la cola/);
  const v1 = await newDeployment();
  current = await waitStatus(v1.id, 'running');
  first = current;
  await stopWorker(worker);
  expect((await httpViaCaddy(projectHostName(SUBDOMAIN))).status).toBe(200);
}, 300_000);

afterAll(async () => {
  for (const child of workers)
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  await queue?.close();
  queueRedis?.disconnect();
  for (const route of await caddy.listRoutes()) {
    const id = (route as { '@id'?: string })['@id'];
    if (id?.startsWith('lp-project-')) await caddy.deleteRoute(id);
  }
  await removeProjectResources(docker, [projectId]);
  await rm(buildRoot, { recursive: true, force: true });
  await services.close();
}, 120_000);

describe('kill -9 del worker en mitad de un cambio de versión', () => {
  it('ANTES del cambio de ruta: al reiniciar, la versión nueva queda fallida y la anterior sigue', async () => {
    const worker = startWorker('beforeSwitch');
    await worker.waitFor(/escuchando la cola/);
    const next = await newDeployment();
    await worker.waitFor(/PAUSA beforeSwitch/);
    expect((await load(next.id)).status).toBe('starting');
    expect(await containerExists(next.id)).toBe(true);
    expect(await upstream()).toBe(upstreamFor(current.id, current.port));

    await kill9(worker);

    // El estado a medias sobrevive a la muerte del proceso (nadie limpió nada).
    expect((await load(next.id)).status).toBe('starting');
    expect(await containerExists(next.id)).toBe(true);
    expect((await httpViaCaddy(projectHostName(SUBDOMAIN))).status).toBe(200);

    const restarted = startWorker();
    await restarted.waitFor(/escuchando la cola/);
    expect(restarted.output.join('\n')).toMatch(/recuperación: deploy .* marcado como fallido/);
    expect(await load(next.id)).toMatchObject({ status: 'failed' });
    expect(await containerExists(next.id)).toBe(false);
    expect((await load(current.id)).status).toBe('running');
    expect(await upstream()).toBe(upstreamFor(current.id, current.port));
    expect((await httpViaCaddy(projectHostName(SUBDOMAIN))).status).toBe(200);
    await stopWorker(restarted);
  });

  it('DESPUÉS del cambio de ruta (antes de confirmar en la BD): al reiniciar, se completa a la nueva', async () => {
    const worker = startWorker('afterSwitch');
    await worker.waitFor(/escuchando la cola/);
    const next = await newDeployment();
    await worker.waitFor(/PAUSA afterSwitch/);
    expect(await upstream()).toBe(upstreamFor(next.id, next.port));
    expect((await load(next.id)).status).toBe('starting');
    expect((await load(current.id)).status).toBe('running');

    await kill9(worker);
    expect((await httpViaCaddy(projectHostName(SUBDOMAIN))).status).toBe(200);

    const restarted = startWorker();
    await restarted.waitFor(/escuchando la cola/);
    expect(restarted.output.join('\n')).toMatch(/recuperación: deploy .* completado/);
    expect((await load(next.id)).status).toBe('running');
    expect((await load(current.id)).status).toBe('stopped');
    expect(await containerExists(current.id)).toBe(false);
    expect(await upstream()).toBe(upstreamFor(next.id, next.port));
    expect((await httpViaCaddy(projectHostName(SUBDOMAIN))).status).toBe(200);
    current = await load(next.id);
    await stopWorker(restarted);
  });

  it('DESPUÉS de confirmar en la BD (sin parar la anterior): al reiniciar, se retira el contenedor viejo', async () => {
    const worker = startWorker('afterCommit');
    await worker.waitFor(/escuchando la cola/);
    const next = await newDeployment();
    await worker.waitFor(/PAUSA afterCommit/);
    expect((await load(next.id)).status).toBe('running');
    expect(await containerExists(current.id)).toBe(true);

    await kill9(worker);

    const restarted = startWorker();
    await restarted.waitFor(/escuchando la cola/);
    expect(restarted.output.join('\n')).toMatch(/contenedores antiguos retirados/);
    expect(await containerExists(current.id)).toBe(false);
    expect(await containerExists(next.id)).toBe(true);
    expect(await upstream()).toBe(upstreamFor(next.id, next.port));
    expect((await httpViaCaddy(projectHostName(SUBDOMAIN))).status).toBe(200);
    await stopWorker(restarted);
  });

  it('ROLLBACK interrumpido después del cambio de ruta: al reiniciar, la versión antigua queda en marcha', async () => {
    const source = await load(first.id);
    expect(source.status).toBe('stopped');
    const [row] = await db
      .insert(deployment)
      .values({
        projectId,
        trigger: 'rollback',
        sourceDeploymentId: source.id,
        branch: source.branch,
        port: source.port,
        type: source.type,
        healthcheckPath: source.healthcheckPath,
        imageTag: source.imageTag,
      })
      .returning();
    const worker = startWorker('afterSwitch');
    await worker.waitFor(/escuchando la cola/);
    await queue.add(
      'build',
      { kind: 'deploy', deploymentId: row!.id },
      { jobId: row!.id, attempts: 1 },
    );
    await worker.waitFor(/PAUSA afterSwitch/);
    // El log del deploy (stream de Redis) confirma que no se clonó ni se construyó nada.
    const streamed = await services.redis.xrange(deploymentLogStreamKey(row!.id), '-', '+');
    expect(streamed.flatMap(([, fields]) => fields).join('\n')).toMatch(/sin clonar ni construir/);
    expect(await upstream()).toBe(upstreamFor(row!.id, row!.port));

    await kill9(worker);

    const restarted = startWorker();
    await restarted.waitFor(/escuchando la cola/);
    expect((await load(row!.id)).status).toBe('running');
    expect((await load(current.id)).status).toBe('stopped');
    expect(await containerExists(current.id)).toBe(false);
    expect((await httpViaCaddy(projectHostName(SUBDOMAIN))).status).toBe(200);
    await stopWorker(restarted);
  });
});

describe('parar el worker con un job en curso', () => {
  // En Windows no hay SIGTERM: Node mata el proceso en el acto.
  it.skipIf(process.platform === 'win32')(
    'lo espera, pero no si Postgres ya se ha parado: sería esperar a algo que no vuelve hasta que él termine',
    async () => {
      const postgres = await stoppablePostgres();
      const worker = startWorker('beforeSwitch', postgres.url);
      await worker.waitFor(/escuchando la cola/);
      await newDeployment();
      await worker.waitFor(/PAUSA beforeSwitch/);
      const exited = new Promise((resolve) => worker.child.once('exit', resolve));
      worker.child.kill('SIGTERM');
      await worker.waitFor(/SIGTERM recibido/);
      await new Promise((resolve) => setTimeout(resolve, 5000));
      expect(worker.child.exitCode).toBeNull();

      postgres.stop();
      const late = new Promise((resolve) => setTimeout(resolve, 20_000, 'sigue esperando'));
      expect(await Promise.race([exited, late])).toBe(1);
    },
  );
});
