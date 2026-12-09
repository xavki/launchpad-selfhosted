import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import {
  BUILD_QUEUE,
  DB_QUEUE,
  type DbJobData,
  type JobData,
  type ProjectOperation,
} from '@launchpad/shared';

// Lo único que la API necesita de la cola: encolar trabajos para el worker. Se inyecta en buildApp
// (como la BD) para que index.ts controle su ciclo de vida. La API nunca toca Docker ni Caddy.
export interface DeployQueue {
  enqueue(deploymentId: string): Promise<void>;
  // Parar, arrancar, limpiar o sincronizar un proyecto.
  enqueueOperation(kind: ProjectOperation, projectId: string): Promise<void>;
  // Fase 7: limpieza de un proyecto borrado con BD gestionada (copia final, nombre para la copia).
  enqueueCleanup(
    projectId: string,
    options: { finalBackup: boolean; projectName: string },
  ): Promise<void>;
  // Fase 7: operaciones de la BD gestionada (cola aparte: una copia larga no bloquea los deploys).
  enqueueDb(data: DbJobData): Promise<void>;
  // Fase 6: «Enviar prueba» de las alertas (la URL de Discord solo la tiene el worker).
  enqueueAlertTest(): Promise<void>;
  // Rutas externas: aplicar los cambios ya (sin esperar a la reconciliación periódica).
  enqueueExternalRoutes(): Promise<void>;
  close(): Promise<void>;
}

export function createDeployQueue(redisUrl: string): DeployQueue {
  // Conexión que falla rápido: si Redis no está, queue.add() debe rechazar enseguida (la API responde
  // 503 y marca el deploy como fallido) en vez de quedarse esperando con la petición colgada.
  // `maxRetriesPerRequest: null` es solo para el Worker de BullMQ, no para quien encola.
  const connection = new Redis(redisUrl, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
  });
  // Sin este listener, ioredis imprime cada error de reconexión como "Unhandled error event".
  connection.on('error', () => {});
  const queue = new Queue<JobData>(BUILD_QUEUE, { connection });
  const dbQueue = new Queue<DbJobData>(DB_QUEUE, { connection });

  return {
    async enqueue(deploymentId) {
      // Además, un tope de tiempo: si Redis no está, BullMQ espera a que la conexión esté lista antes
      // de encolar (y no rechaza nunca). Comprobado en el test "cola no disponible".
      // jobId = deploymentId: BullMQ ignora un segundo add con el mismo id, así que no hay duplicados.
      await withTimeout(
        addJob('build', { kind: 'deploy', deploymentId }, deploymentId),
        ENQUEUE_TIMEOUT_MS,
      );
    },
    async enqueueOperation(kind, projectId) {
      // Id único: dos "parar" seguidos son dos jobs, y el worker hace el segundo como no-op
      // (todas las operaciones son idempotentes).
      await withTimeout(
        addJob(kind, { kind, projectId }, `${kind}-${projectId}-${randomUUID()}`),
        ENQUEUE_TIMEOUT_MS,
      );
    },
    async enqueueCleanup(projectId, options) {
      await withTimeout(
        addJob(
          'cleanup',
          { kind: 'cleanup', projectId, ...options },
          `cleanup-${projectId}-${randomUUID()}`,
        ),
        ENQUEUE_TIMEOUT_MS,
      );
    },
    async enqueueDb(data) {
      await withTimeout(
        dbQueue.add(data.kind, data, {
          jobId: `${data.kind}-${randomUUID()}`,
          attempts: 1,
          removeOnComplete: 100,
          removeOnFail: 100,
        }),
        ENQUEUE_TIMEOUT_MS,
      );
    },
    async enqueueAlertTest() {
      await withTimeout(
        addJob('alert-test', { kind: 'alert-test' }, `alert-test-${randomUUID()}`),
        ENQUEUE_TIMEOUT_MS,
      );
    },
    async enqueueExternalRoutes() {
      await withTimeout(
        addJob('external-routes', { kind: 'external-routes' }, `external-routes-${randomUUID()}`),
        ENQUEUE_TIMEOUT_MS,
      );
    },
    async close() {
      await queue.close();
      await dbQueue.close();
      connection.disconnect();
    },
  };

  function addJob(name: string, data: JobData, jobId: string) {
    return queue.add(name, data, {
      jobId,
      // Sin reintentos: un build que falla suele volver a fallar igual.
      attempts: 1,
      // El resultado vive en Postgres; en Redis solo guardamos los últimos jobs para depurar.
      removeOnComplete: 100,
      removeOnFail: 100,
    });
  }
}

// Si se agota el tiempo, el add podría completarse más tarde (al volver Redis). No pasa nada: el
// deploy ya está marcado como fallido y el worker solo procesa deploys en estado `queued`.
const ENQUEUE_TIMEOUT_MS = 3000;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Sin respuesta de la cola en ${ms} ms`)), ms);
  });
  // Evita un "unhandled rejection" si el add falla después de que haya ganado el timeout.
  promise.catch(() => {});
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
