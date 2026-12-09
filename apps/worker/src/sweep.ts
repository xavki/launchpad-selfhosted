import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, lt } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { deployment, type Db } from '@launchpad/db';
import { deploymentLogStreamKey, logEntryFromFields, logEntryToFields } from '@launchpad/shared';

// Barrido al arrancar el worker, ANTES de empezar a consumir la cola. Deja la BD coherente tras una
// caída (o un reinicio a mitad de build) para que ningún proyecto quede bloqueado con un deploy
// "activo" que ya nadie va a terminar.

export interface SweepDeps {
  db: Db;
  redis: Redis;
  queue: { getJob(id: string): Promise<unknown> };
  buildRoot: string;
}

// Margen para no marcar como perdido un deploy que la API acaba de insertar y aún está encolando.
const QUEUED_GRACE_MS = 60_000;

export async function sweepOnStartup({ db, redis, queue, buildRoot }: SweepDeps) {
  // 1. Builds interrumpidos: con concurrencia 1 y un único worker, si al arrancar hay alguno en
  //    `building`, es que el worker anterior murió durante el build.
  const interrupted = await db
    .update(deployment)
    .set({
      status: 'failed',
      error: 'El worker se detuvo durante el build',
      finishedAt: new Date(),
    })
    .where(eq(deployment.status, 'building'))
    .returning({ id: deployment.id });
  for (const { id } of interrupted) await closeInterruptedStream(db, redis, id);

  // 2. Deploys en cola cuyo job ya no existe en Redis (por ejemplo, si se vació Redis).
  const queued = await db
    .select({ id: deployment.id })
    .from(deployment)
    .where(
      and(
        eq(deployment.status, 'queued'),
        lt(deployment.createdAt, new Date(Date.now() - QUEUED_GRACE_MS)),
      ),
    );
  let lost = 0;
  for (const { id } of queued) {
    if (await queue.getJob(id)) continue;
    await db
      .update(deployment)
      .set({ status: 'failed', error: 'El job se perdió antes de empezar', finishedAt: new Date() })
      .where(and(eq(deployment.id, id), eq(deployment.status, 'queued')));
    lost++;
  }

  // 3. Directorios temporales huérfanos. Solo se tocan los creados por Launchpad (prefijo lp-).
  let cleaned = 0;
  const entries = await readdir(buildRoot).catch(() => [] as string[]);
  for (const entry of entries) {
    if (!entry.startsWith('lp-')) continue;
    await rm(join(buildRoot, entry), { recursive: true, force: true, maxRetries: 3 });
    cleaned++;
  }

  return { interrupted: interrupted.length, lost, cleaned };
}

// Guarda en Postgres lo que llegó a emitirse del build interrumpido y cierra el stream con la marca
// final, para que los visores conectados terminen.
async function closeInterruptedStream(db: Db, redis: Redis, id: string): Promise<void> {
  const key = deploymentLogStreamKey(id);
  const entries = await redis.xrange(key, '-', '+');
  if (entries.length === 0) return;
  const lines = entries
    .map(([, fields]) => logEntryFromFields(fields))
    .flatMap((entry) => (entry?.type === 'line' ? [entry.line] : []));
  lines.push('==> El worker se detuvo durante el build');
  await db
    .update(deployment)
    .set({ log: lines.join('\n') })
    .where(eq(deployment.id, id));
  await redis.xadd(key, '*', ...logEntryToFields({ type: 'end', status: 'failed' }));
}
