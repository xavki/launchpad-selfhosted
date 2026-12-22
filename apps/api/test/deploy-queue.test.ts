import { randomUUID } from 'node:crypto';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { Queue, Worker } from 'bullmq';
import type { Redis } from 'ioredis';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { BUILD_QUEUE, DB_QUEUE, type DbJobData } from '@launchpad/shared';
import { createDeployQueue } from '../src/deploy-queue';
import { createTestRedis, testRedisUrl } from './helpers';

// Un Redis que «vuelve»: un puerto que al principio no contesta y después reenvía al Redis de tests.

let redis: Redis;
let proxy: Server | undefined;

beforeEach(async () => {
  redis = createTestRedis();
  await redis.flushdb();
});
afterEach(async () => {
  redis.disconnect();
  await new Promise<void>((resolve) => (proxy ? proxy.close(() => resolve()) : resolve()));
  proxy = undefined;
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startProxy(port: number, delayMs = 0) {
  const target = new URL(testRedisUrl());
  proxy = createServer((client) => {
    const upstream = connect(Number(target.port || 6379), target.hostname);
    client.pipe(upstream);
    upstream.on('data', (data) => setTimeout(() => client.write(data), delayMs));
    for (const socket of [client, upstream]) {
      socket.on('error', () => {});
      socket.on('close', () => (client.destroy(), upstream.destroy()));
    }
  });
  await new Promise<void>((resolve) => proxy!.listen(port, '127.0.0.1', resolve));
}

function queueAt(port: number) {
  const url = new URL(testRedisUrl());
  url.port = String(port);
  return createDeployQueue(url.toString());
}

it('lo que se rechazó por falta de Redis no se ejecuta solo cuando Redis vuelve', async () => {
  const port = await freePort();
  const deployQueue = queueAt(port);
  const stored = new Queue<DbJobData>(DB_QUEUE, { connection: redis });
  try {
    const projectId = randomUUID();
    // La API responde 503 y deja la BD como estaba...
    await expect(
      deployQueue.enqueueDb({ kind: 'db-restore', projectId, backupId: randomUUID() }),
    ).rejects.toThrow(/cola/);

    // ...y mientras no sepa qué ha sido de ese trabajo, no acepta otro. Si al volver Redis entrasen los dos, el worker
    // podría coger el primero (restaurar una copia) creyendo que es el segundo (restaurar otra).
    const start = Date.now();
    await expect(
      deployQueue.enqueueDb({ kind: 'db-restore', projectId, backupId: randomUUID() }),
    ).rejects.toThrow(/cola/);
    expect(Date.now() - start).toBeLessThan(1000);

    // Con Redis de vuelta, solo se encola lo que se pida entonces.
    await startProxy(port);
    const copy: DbJobData = { kind: 'db-backup', projectId, backupId: randomUUID() };
    await expect
      .poll(() => deployQueue.enqueueDb(copy).then(() => 'encolado', String), { timeout: 10_000 })
      .toBe('encolado');
    await expect
      .poll(async () =>
        (await stored.getJobs(['waiting', 'delayed', 'prioritized'])).map((job) => job.data),
      )
      .toEqual([copy]);
  } finally {
    await stored.close();
    await deployQueue.close();
  }
}, 30_000);

// Un worker que no suelta el trabajo que coge hasta que se le dice.
function holdingWorker(queue: string) {
  const taken: unknown[] = [];
  let letGo = () => {};
  const held = new Promise<void>((resolve) => (letGo = resolve));
  const connection = redis.duplicate({ maxRetriesPerRequest: null });
  const worker = new Worker(
    queue,
    async (job) => {
      taken.push(job.data);
      await held;
    },
    { connection },
  );
  const close = async () => {
    letGo();
    await worker.close();
    connection.disconnect();
  };
  return { taken, letGo: () => letGo(), close };
}

it('si el worker ya ha cogido lo que se rechazó, no se acepta otra petición hasta que lo suelta', async () => {
  const port = await freePort();
  const deployQueue = queueAt(port);
  const worker = holdingWorker(DB_QUEUE);
  const projectId = randomUUID();
  const restore = (): DbJobData => ({ kind: 'db-restore', projectId, backupId: randomUUID() });
  try {
    const rejected = restore();
    await expect(deployQueue.enqueueDb(rejected)).rejects.toThrow(/cola/);
    // Al volver, Redis le contesta tarde a la API: cuando va a retirar el trabajo, el worker ya lo tiene.
    await startProxy(port, 300);
    await expect.poll(() => worker.taken, { timeout: 15_000 }).toEqual([rejected]);
    await sleep(1500);
    await expect(deployQueue.enqueueDb(restore())).rejects.toThrow(/cola/);

    worker.letGo();
    const wanted = restore();
    await expect
      .poll(() => deployQueue.enqueueDb(wanted).then(() => 'encolado', String), { timeout: 10_000 })
      .toBe('encolado');
    await expect.poll(() => worker.taken).toEqual([rejected, wanted]);
  } finally {
    await worker.close();
    await deployQueue.close();
  }
}, 40_000);

it('un «parar» que llegó tarde y ya está en marcha no impide desplegar: no se puede confundir con otro', async () => {
  const port = await freePort();
  const deployQueue = queueAt(port);
  const worker = holdingWorker(BUILD_QUEUE);
  try {
    await expect(deployQueue.enqueueOperation('stop', randomUUID())).rejects.toThrow(/cola/);
    await startProxy(port, 300);
    await expect.poll(() => worker.taken, { timeout: 15_000 }).toHaveLength(1);
    await expect
      .poll(() => deployQueue.enqueue(randomUUID()).then(() => 'encolado', String), {
        timeout: 5000,
      })
      .toBe('encolado');
  } finally {
    await worker.close();
    await deployQueue.close();
  }
}, 40_000);
