import { tr } from '@launchpad/shared';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Queue, type Job } from 'bullmq';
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
  // Parar, arrancar, limpiar o sincronizar un proyecto. La limpieza se encola ANTES de borrar el proyecto
  // (ver CLEANUP_DELAY_MS).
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
  // Envíos que agotaron su plazo y todavía no se sabe en qué acaban (ver send).
  let unsettled = 0;

  return {
    async enqueue(deploymentId) {
      // Además, un tope de tiempo: si Redis no está, BullMQ espera a que la conexión esté lista antes
      // de encolar (y no rechaza nunca). Comprobado en el test "cola no disponible".
      // jobId = deploymentId: BullMQ ignora un segundo add con el mismo id, así que no hay duplicados.
      await send(() => addJob('build', { kind: 'deploy', deploymentId }, deploymentId));
    },
    async enqueueOperation(kind, projectId) {
      // Id único: dos "parar" seguidos son dos jobs, y el worker hace el segundo como no-op
      // (todas las operaciones son idempotentes).
      await send(() => addJob(kind, { kind, projectId }, `${kind}-${projectId}-${randomUUID()}`));
    },
    async enqueueCleanup(projectId, options) {
      await send(() =>
        addJob(
          'cleanup',
          { kind: 'cleanup', projectId, ...options },
          `cleanup-${projectId}-${randomUUID()}`,
        ),
      );
    },
    async enqueueDb(data) {
      await send(() =>
        dbQueue.add(data.kind, data, {
          jobId: `${data.kind}-${randomUUID()}`,
          attempts: 1,
          removeOnComplete: 100,
          removeOnFail: 100,
        }),
      );
    },
    async enqueueAlertTest() {
      await send(() => addJob('alert-test', { kind: 'alert-test' }, `alert-test-${randomUUID()}`));
    },
    async enqueueExternalRoutes() {
      await send(() =>
        addJob('external-routes', { kind: 'external-routes' }, `external-routes-${randomUUID()}`),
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
      delay: data.kind === 'cleanup' ? CLEANUP_DELAY_MS : 0,
      // Sin reintentos: un build que falla suele volver a fallar igual.
      attempts: 1,
      // El resultado vive en Postgres; en Redis solo guardamos los últimos jobs para depurar.
      removeOnComplete: 100,
      removeOnFail: 100,
    });
  }

  // Agotado el plazo, quien llama responde 503 y deja la BD como estaba; pero el envío sigue pendiente y se
  // completaría al volver Redis. Ese trabajo se retira: una restauración que se dio por fallida no puede
  // ejecutarse sola más tarde. Si el worker ya lo ha cogido, no se puede retirar hasta que lo suelta, pero ve que
  // nadie lo pide y lo descarta. Por eso no se acepta nada más hasta saber en qué acaba: si entretanto se pidiera
  // otra restauración, el worker tomaría la primera por la segunda.
  async function send(add: () => Promise<Job>): Promise<void> {
    if (unsettled > 0)
      throw new Error(
        tr(
          'La cola no responde: hay un envío anterior sin resolver',
          'The queue is not responding: a previous submission is still unresolved',
        ),
      );
    let expired = false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        expired = true;
        unsettled++;
        reject(
          new Error(
            tr(
              `Sin respuesta de la cola en ${ENQUEUE_TIMEOUT_MS} ms`,
              `No response from the queue after ${ENQUEUE_TIMEOUT_MS} ms`,
            ),
          ),
        );
      }, ENQUEUE_TIMEOUT_MS);
    });
    const added = add();
    // El catch evita además un "unhandled rejection" si el envío falla después del plazo.
    void added
      .then((job) => (expired ? withdraw(job) : undefined))
      .catch(() => {})
      .finally(() => {
        if (expired) unsettled--;
      });
    try {
      await Promise.race([added, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}

// Falla mientras el worker lo tenga cogido. Solo se insiste, cada segundo, con los que se pueden confundir con una
// petición posterior: operaciones de BD y limpiezas. Con un tope, para no dejar la API sin poder encolar nada.
async function withdraw(job: Job): Promise<void> {
  const mistakable = job.queueName === DB_QUEUE || job.name === 'cleanup';
  for (let attempts = mistakable ? 100 : 1; attempts > 0; attempts--) {
    try {
      return await job.remove();
    } catch {
      await sleep(1000, undefined, { ref: false });
    }
  }
}

// Al borrar un proyecto, primero se encola su limpieza y después se borra la fila: si la cola no responde,
// no se ha borrado nada y se puede repetir. El worker se niega a limpiar un proyecto que siga en la BD, así
// que el trabajo espera lo justo para que la fila ya no esté.
const CLEANUP_DELAY_MS = 5000;

const ENQUEUE_TIMEOUT_MS = 3000;
