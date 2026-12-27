import { tr } from '@launchpad/shared';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Job, Queue } from 'bullmq';
import { and, eq, lt } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { deployment, type Db } from '@launchpad/db';
import {
  deploymentLogStreamKey,
  logEntryFromFields,
  logEntryToFields,
  type JobData,
} from '@launchpad/shared';
import type { Alerter } from './alerts';

// Deploys "activos" que ya nadie va a terminar: bloquearían su proyecto para siempre (solo puede haber uno
// activo). Pasa si el worker murió a mitad de un build o si Postgres no respondía cuando le tocó a un job.

export interface SweepDeps {
  db: Db;
  redis: Redis;
  queue: { getJob(id: string): Promise<Pick<Job, 'getState'> | undefined> };
  // Deploys que aún no tienen job porque esperan a una operación de su BD (rotar la contraseña).
  waitingForDb?: ReadonlySet<string>;
  alerter?: Pick<Alerter, 'notify'>;
}

// Margen para no marcar como perdido un deploy que la API acaba de insertar y aún está encolando.
const QUEUED_GRACE_MS = 60_000;

// Al arrancar y en cada vuelta de reconciliación. SOLO sin ningún job en marcha (antes de consumir la cola, o
// con el cerrojo de los jobs): un deploy en `building` es entonces uno que se cortó.
export async function sweepDeployments({
  db,
  redis,
  queue,
  waitingForDb,
  alerter,
}: SweepDeps): Promise<{ interrupted: number; lost: number }> {
  const alert = (row: { id: string; projectId: string }, message: string) =>
    alerter?.notify({
      projectId: row.projectId,
      kind: 'deploy_failed',
      deploymentId: row.id,
      message,
    });

  const interrupted = await db
    .update(deployment)
    .set({
      status: 'failed',
      error: tr('El worker se detuvo durante el build', 'The worker stopped during the build'),
      finishedAt: new Date(),
    })
    .where(eq(deployment.status, 'building'))
    .returning({ id: deployment.id, projectId: deployment.projectId });
  for (const row of interrupted) {
    await closeInterruptedStream(db, redis, row.id);
    await alert(
      row,
      tr('El worker se detuvo durante el build', 'The worker stopped during the build'),
    );
  }

  // En cola, pero sin un job que lo vaya a ejecutar: o no existe (se vació Redis) o ya terminó sin poder
  // empezar el deploy (Postgres no respondía).
  const queued = await db
    .select({ id: deployment.id, projectId: deployment.projectId })
    .from(deployment)
    .where(
      and(
        eq(deployment.status, 'queued'),
        lt(deployment.createdAt, new Date(Date.now() - QUEUED_GRACE_MS)),
      ),
    );
  let lost = 0;
  for (const row of queued) {
    if (waitingForDb?.has(row.id)) continue;
    const state = await (await queue.getJob(row.id))?.getState();
    if (state && state !== 'failed' && state !== 'completed' && state !== 'unknown') continue;
    const error = tr('El job se perdió antes de empezar', 'The job was lost before it started');
    await db
      .update(deployment)
      .set({ status: 'failed', error, finishedAt: new Date() })
      .where(and(eq(deployment.id, row.id), eq(deployment.status, 'queued')));
    await alert(row, `${error}: vuelve a desplegar`);
    lost++;
  }
  return { interrupted: interrupted.length, lost };
}

// Barrido de arranque, ANTES de empezar a consumir la cola.
export async function sweepOnStartup({ buildRoot, ...deps }: SweepDeps & { buildRoot: string }) {
  const swept = await sweepDeployments(deps);

  // Directorios temporales huérfanos. Solo se tocan los creados por Launchpad (prefijo lp-).
  let cleaned = 0;
  const entries = await readdir(buildRoot).catch(() => [] as string[]);
  for (const entry of entries) {
    if (!entry.startsWith('lp-')) continue;
    await rm(join(buildRoot, entry), { recursive: true, force: true, maxRetries: 3 });
    cleaned++;
  }
  return { ...swept, cleaned };
}

// Limpiezas de proyectos borrados que se cortaron al morir el worker (BullMQ no las reintenta). El proyecto ya
// no está en la BD, así que nadie más las terminaría: su app seguiría en marcha y publicada. Al arrancar, antes
// de consumir la cola; repetir una limpieza no rompe nada.
export async function requeueInterruptedCleanups(
  queue: Pick<Queue<JobData>, 'getJobs' | 'add'>,
): Promise<number> {
  const cut = (await queue.getJobs(['active'])).filter(
    ({ data }) => 'kind' in data && data.kind === 'cleanup',
  );
  for (const { data } of cut) {
    await queue.add('cleanup', data, { attempts: 1, removeOnComplete: 100, removeOnFail: 100 });
  }
  return cut.length;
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
  lines.push(
    tr('==> El worker se detuvo durante el build', '==> The worker stopped during the build'),
  );
  await db
    .update(deployment)
    .set({ log: lines.join('\n') })
    .where(eq(deployment.id, id));
  await redis.xadd(key, '*', ...logEntryToFields({ type: 'end', status: 'failed' }));
}
