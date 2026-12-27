import { tr } from '@launchpad/shared';
import { Queue, Worker } from 'bullmq';
import Docker from 'dockerode';
import { sql } from 'drizzle-orm';
import { Redis } from 'ioredis';
import { createDb, describeError } from '@launchpad/db';
import {
  BUILD_QUEUE,
  DB_BACKUP_CRON,
  DB_BACKUP_TZ,
  DB_QUEUE,
  DB_STATUS_INTERVAL_SECONDS,
  DISCORD_STATUS_KEY,
  type DbJobData,
  METRICS_INTERVAL_SECONDS,
  SERVICES_DISK_INTERVAL_SECONDS,
  SERVICES_INTERVAL_SECONDS,
  type JobData,
} from '@launchpad/shared';
import { Alerter } from './alerts';
import { AppLogManager } from './app-logs';
import { ContainerWatcher } from './container-watcher';
import { DbLogManager } from './db-logs';
import { MetricsSampler } from './metrics';
import { ServiceLogManager } from './service-logs';
import { DiskSampler, ServicesSampler } from './services';
import { CaddyClient } from './caddy';
import { keyringFromEnv, loadEnv } from './env';
import { handleJob, runtimeConfigFromEnv } from './jobs';
import { KeyedLock, Lock } from './lock';
import { prepareDataDirs } from './data-dirs';
import { handleDbJob, type DbJobDeps } from './db-jobs';
import {
  deploymentsWaitingForDb,
  failInterruptedBackups,
  recoverDbOperations,
} from './db-recovery';
import { applyRetention, projectsMissingBackup } from './db-backup';
import { cleanupImages } from './image-gc';
import { DbStatusSampler } from './managed-db';
import type { PipelineDeps } from './pipeline';
import { reconcileAll, recoverStarting, restoreMissingRoutes } from './reconcile';
import { consumePendingRedeploys } from './redeploy';
import type { ReleaseHooks } from './runtime';
import { runCommand } from './run-command';
import { untilGone } from './shutdown';
import { requeueInterruptedCleanups, sweepDeployments, sweepOnStartup } from './sweep';

// Proceso worker: consume la cola de BullMQ de uno en uno (deploys, parar, arrancar, limpiar,
// sincronizar) y cada RECONCILE_INTERVAL_SECONDS ajusta Docker y Caddy a lo que dice la BD.
// Es el ÚNICO proceso con acceso al socket de Docker y a la Admin API de Caddy.

const log = (message: string) => console.log(`[worker] ${new Date().toISOString()} ${message}`);

const env = loadEnv();
const { db, close: closeDb } = createDb(env.DATABASE_URL);
// BullMQ exige `maxRetriesPerRequest: null` en la conexión del Worker (usa comandos bloqueantes).
const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
// Conexión aparte para escribir los logs en los streams.
const redis = new Redis(env.REDIS_URL);
const docker = new Docker();
const caddy = new CaddyClient({ adminUrl: env.CADDY_ADMIN_URL, hostHeader: env.CADDY_ADMIN_HOST });

// Falla al arrancar, con un mensaje claro, si falta Docker, el plugin buildx o Caddy.
await docker.ping().catch((error: unknown) => {
  throw new Error(
    tr(
      `No se puede conectar con Docker: ${describeError(error)}`,
      `Cannot connect to Docker: ${describeError(error)}`,
    ),
  );
});
const buildx = await runCommand('docker', ['buildx', 'version'], { onLine: () => {} });
if (buildx.code !== 0)
  throw new Error(
    tr(
      'No está disponible `docker buildx` (plugin de BuildKit)',
      '`docker buildx` (BuildKit plugin) is not available',
    ),
  );
await caddy.ping().catch((error: unknown) => {
  throw new Error(
    tr(
      `No se puede conectar con la Admin API de Caddy: ${describeError(error)}`,
      `Cannot connect to Caddy's Admin API: ${describeError(error)}`,
    ),
  );
});

// Cola persistente (conexión propia) para que el worker pueda encolar el deploy de un push pendiente.
const queueConnection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
const queue = new Queue<JobData>(BUILD_QUEUE, { connection: queueConnection });
async function enqueue(deploymentId: string) {
  await queue.add(
    'build',
    { kind: 'deploy', deploymentId },
    { jobId: deploymentId, attempts: 1, removeOnComplete: 100, removeOnFail: 100 },
  );
}

// Alertas a Discord (Fase 6). La URL (un secreto) solo vive aquí; al panel solo se le dice si existe.
const alerter = new Alerter({
  db,
  keys: keyringFromEnv(env),
  webhookUrl: env.DISCORD_WEBHOOK_URL,
  panelUrl: env.PANEL_URL ?? null,
  log,
});
await redis.set(DISCORD_STATUS_KEY, alerter.configured ? '1' : '0');

const dbLocks = new KeyedLock();
const deps: PipelineDeps = {
  db,
  redis,
  docker,
  caddy,
  alerter,
  config: runtimeConfigFromEnv(env),
  keys: keyringFromEnv(env),
  buildRoot: env.BUILD_ROOT,
  timeoutMs: env.BUILD_TIMEOUT_MINUTES * 60_000,
  hooks: testPauseHooks(),
  enqueue,
  dbLocks,
};
const lock = new Lock();
const dbJobDeps: DbJobDeps = {
  db,
  docker,
  keys: deps.keys,
  dbConfig: deps.config.db,
  backup: deps.config.backup,
  alerter,
  locks: dbLocks,
  enqueue,
  log,
};
const dbQueue = new Queue<DbJobData>(DB_QUEUE, { connection: queueConnection });

// SOLO PARA EL TEST DE CAÍDAS REALES (test/crash.test.ts): congela el worker en un punto del cambio de
// versión para que el test lo mate con SIGKILL justo ahí. Sin NODE_ENV=test no hace nada.
function testPauseHooks(): ReleaseHooks | undefined {
  const point = env.NODE_ENV === 'test' ? process.env.LP_TEST_PAUSE_AT : undefined;
  if (point !== 'beforeSwitch' && point !== 'afterSwitch' && point !== 'afterCommit')
    return undefined;
  return {
    [point]: async () => {
      log(`PAUSA ${point}`);
      await new Promise<never>(() => {});
    },
  };
}

await prepareDataDirs(deps.config.backup).catch((error: unknown) =>
  log(
    tr(
      `AVISO: permisos de las copias y las importaciones: ${describeError(error)}`,
      `WARNING: permissions of backups and imports: ${describeError(error)}`,
    ),
  ),
);

// Arranque, antes de consumir la cola: builds interrumpidos, cambios de versión a medias y
// reconciliación completa (Caddy pudo reiniciarse y perder sus rutas, que viven en memoria).
const swept = await sweepOnStartup({
  db,
  redis,
  queue,
  alerter,
  buildRoot: env.BUILD_ROOT,
  waitingForDb: await deploymentsWaitingForDb(dbQueue),
});
const cleanups = await requeueInterruptedCleanups(queue);
if (cleanups > 0)
  log(
    tr(
      `barrido: ${cleanups} limpiezas interrumpidas, encoladas de nuevo`,
      `sweep: ${cleanups} interrupted cleanups, queued again`,
    ),
  );
log(
  tr(
    `barrido: ${swept.interrupted} interrumpidos, ${swept.lost} perdidos, ${swept.cleaned} temporales borrados`,
    `sweep: ${swept.interrupted} interrupted, ${swept.lost} lost, ${swept.cleaned} temporary files deleted`,
  ),
);
const recovered = await recoverStarting(deps, log);
if (recovered > 0)
  log(
    tr(
      `recuperación: ${recovered} cambios de versión a medias resueltos`,
      `recovery: ${recovered} unfinished version switches resolved`,
    ),
  );
await reconcileAll(deps, log);
await consumePendingRedeploys({ db, enqueue }, log);
await failInterruptedBackups(dbJobDeps).catch((error: unknown) =>
  log(
    tr(
      `copias de BD interrumpidas: ${describeError(error)}`,
      `interrupted database backups: ${describeError(error)}`,
    ),
  ),
);

const worker = new Worker<JobData>(
  BUILD_QUEUE,
  async (job) => {
    const label = 'kind' in job.data ? job.data.kind : 'deploy';
    log(`job ${job.id} (${label}): empieza`);
    const result = await lock.run(() => handleJob(deps, job.data, log));
    log(`job ${job.id} (${label}): ${result}`);
  },
  {
    connection,
    // Una operación cada vez: el worker nunca hace dos cambios de Docker/Caddy a la vez.
    concurrency: 1,
    autorun: false,
    // Si el worker muere a mitad de un job, no se reintenta: el barrido y la recuperación lo resuelven.
    maxStalledCount: 0,
  },
);
worker.on('failed', (job, error) =>
  log(
    tr(
      `job ${job?.id} falló: ${describeError(error)}`,
      `job ${job?.id} failed: ${describeError(error)}`,
    ),
  ),
);

// ── BD gestionadas (Fase 7): cola aparte ────────────────────────────────────────
// Una copia o restauración larga no bloquea los deploys. Coordinación con la limpieza y la reconciliación
// de cada BD: el cerrojo POR PROYECTO (deps.dbLocks).
const dbWorker = new Worker<DbJobData>(
  DB_QUEUE,
  async (job) => {
    log(
      tr(
        `job de BD ${job.id} (${job.data.kind}): empieza`,
        `database job ${job.id} (${job.data.kind}): starting`,
      ),
    );
    const result = await handleDbJob(dbJobDeps, job.data, log);
    log(
      tr(
        `job de BD ${job.id} (${job.data.kind}): ${result}`,
        `database job ${job.id} (${job.data.kind}): ${result}`,
      ),
    );
  },
  { connection, concurrency: 1, autorun: false, maxStalledCount: 0 },
);
dbWorker.on('failed', (job, error) =>
  log(
    tr(
      `job de BD ${job?.id} falló: ${describeError(error)}`,
      `database job ${job?.id} failed: ${describeError(error)}`,
    ),
  ),
);
dbWorker.on('error', (error) =>
  log(
    tr(
      `error del worker de BD: ${describeError(error)}`,
      `database worker error: ${describeError(error)}`,
    ),
  ),
);
// Copia diaria de todas las BD a las 03:00, hora de Madrid (D4). Job scheduler de BullMQ: vive en Redis,
// así que sobrevive a reinicios del worker y no se duplica (upsert con un id fijo).
await dbQueue.upsertJobScheduler(
  'db-daily-backups',
  { pattern: DB_BACKUP_CRON, tz: DB_BACKUP_TZ },
  {
    name: 'db-backup-all',
    data: { kind: 'db-backup-all' },
    opts: { removeOnComplete: 30, removeOnFail: 30 },
  },
);
// Cada hora: la retención (copias que el panel marcó para borrar, caducadas...) y las copias diarias que no se
// hicieron (servidor apagado a las 03:00, BD ocupada, disco lleno...).
async function hourlyBackupCheck() {
  await applyRetention(dbJobDeps);
  if ((await projectsMissingBackup(db)).length === 0) return;
  await dbQueue.add(
    'db-backup-all',
    { kind: 'db-backup-all', onlyMissing: true },
    // Con un id fijo no se acumula si el anterior sigue en marcha.
    { jobId: 'db-backup-missing', removeOnComplete: true, removeOnFail: true },
  );
}
const retentionTick = setInterval(
  () => {
    void hourlyBackupCheck().catch((error: unknown) =>
      log(
        tr(
          `repaso de las copias: ${describeError(error)}`,
          `backup review: ${describeError(error)}`,
        ),
      ),
    );
  },
  60 * 60 * 1000,
);
// Operaciones de BD que nadie va a terminar (p. ej., Postgres no estaba cuando acabó una copia).
const dbRecoveryTick = setInterval(() => {
  void recoverDbOperations(dbJobDeps, dbQueue, log, { startup: false }).catch((error: unknown) =>
    log(
      tr(
        `recuperación de BD: ${describeError(error)}`,
        `database recovery: ${describeError(error)}`,
      ),
    ),
  );
}, 60_000);
const dbStatus = new DbStatusSampler({ db, docker, redis });
const dbStatusTick = setInterval(() => {
  void dbStatus
    .sampleOnce()
    .catch((error: unknown) =>
      log(
        tr(`estado de las BD: ${describeError(error)}`, `database status: ${describeError(error)}`),
      ),
    );
}, DB_STATUS_INTERVAL_SECONDS * 1000);
void dbStatus.sampleOnce().catch(() => {});
worker.on('error', (error) =>
  log(tr(`error del worker: ${describeError(error)}`, `worker error: ${describeError(error)}`)),
);

// Reconciliación periódica. Si hay un job en curso, se salta la vuelta (nunca corre a la vez que un
// cambio de versión). El barrido y recoverStarting son seguros aquí: con el cerrojo libre no hay ningún job
// vivo, así que un deploy en `building` o `starting` es uno que se quedó a medias.
// ── Monitorización (Fase 6) ─────────────────────────────────────────────────
// Lecturas de Docker que no van por la cola: un build largo no congela métricas, logs ni alertas.
const watcher = new ContainerWatcher({
  db,
  docker,
  redis,
  alerter,
  log,
  memoryLimitMb: env.APP_MEMORY_MB,
});
await watcher.start();
const sampler = new MetricsSampler({
  db,
  docker,
  redis,
  concurrency: env.METRICS_CONCURRENCY,
  onRestartCount: (target, count, ts) =>
    void watcher
      .observeRestartCount(target.projectId, target.deploymentId, count, ts)
      .catch(() => {}),
});
const metricsTick = setInterval(() => {
  void sampler
    .sampleOnce()
    .catch((error: unknown) =>
      log(tr(`métricas: ${describeError(error)}`, `metrics: ${describeError(error)}`)),
    );
  void sampler
    .sampleDbOnce()
    .catch((error: unknown) =>
      log(
        tr(
          `métricas de la BD: ${describeError(error)}`,
          `database metrics: ${describeError(error)}`,
        ),
      ),
    );
}, METRICS_INTERVAL_SECONDS * 1000);
const appLogs = new AppLogManager({ db, docker, redis, keys: keyringFromEnv(env), log });
const appLogsTick = setInterval(() => {
  void appLogs
    .tick()
    .catch((error: unknown) =>
      log(tr(`logs de apps: ${describeError(error)}`, `app logs: ${describeError(error)}`)),
    );
}, 2000);
const dbLogs = new DbLogManager({ db, docker, redis, keys: keyringFromEnv(env), log });
const dbLogsTick = setInterval(() => {
  void dbLogs
    .tick()
    .catch((error: unknown) =>
      log(tr(`logs de la BD: ${describeError(error)}`, `database logs: ${describeError(error)}`)),
    );
}, 2000);

// ── Servicios del servidor (Fase 6b), solo lectura ─────────────────────────────
const services = new ServicesSampler({
  docker,
  redis,
  concurrency: env.METRICS_CONCURRENCY,
  platformPatterns: env.PLATFORM_CONTAINERS,
  diskPath: env.HOST_DISK_PATH,
  procPath: env.HOST_PROC_PATH,
});
const servicesTick = setInterval(() => {
  void services.sampleOnce().catch((error: unknown) => log(`servicios: ${describeError(error)}`));
}, SERVICES_INTERVAL_SECONDS * 1000);
void services.sampleOnce().catch(() => {});
const disk = new DiskSampler({ docker, redis });
const diskTick = setInterval(() => {
  void disk.sampleOnce().catch((error: unknown) => log(`disco: ${describeError(error)}`));
}, SERVICES_DISK_INTERVAL_SECONDS * 1000);
void disk.sampleOnce().catch(() => {});
const serviceLogs = new ServiceLogManager({
  db,
  docker,
  redis,
  platformPatterns: env.PLATFORM_CONTAINERS,
});
const serviceLogsTick = setInterval(() => {
  void serviceLogs
    .tick()
    .catch((error: unknown) =>
      log(
        tr(`logs de servicios: ${describeError(error)}`, `service logs: ${describeError(error)}`),
      ),
    );
}, 2000);

// Limpieza de imágenes (Fase 8b): como mucho una vez por hora, dentro de la vuelta de reconciliación para
// compartir su cerrojo (nunca a la vez que un deploy o un rollback). La primera, en la primera vuelta.
const IMAGE_GC_INTERVAL_MS = 60 * 60 * 1000;
let lastImageGc = 0;

const tick = setInterval(() => {
  if (lock.busy) {
    void restoreMissingRoutes(deps, log).catch((error: unknown) =>
      log(tr(`rutas perdidas: ${describeError(error)}`, `lost routes: ${describeError(error)}`)),
    );
    return;
  }
  void lock
    .tryRun(async () => {
      const waitingForDb = await deploymentsWaitingForDb(dbQueue);
      await sweepDeployments({ db, redis, queue, alerter, waitingForDb });
      await recoverStarting(deps, log);
      await reconcileAll(deps, log);
      // Red de seguridad: un push pendiente que llegó justo cuando terminaba el deploy anterior.
      await consumePendingRedeploys({ db, enqueue }, log);
      // Historial de alertas: 30 días.
      await alerter.purgeOld();
      if (Date.now() - lastImageGc >= IMAGE_GC_INTERVAL_MS) {
        lastImageGc = Date.now();
        await cleanupImages({
          db,
          docker,
          keepPerProject: env.IMAGES_KEEP_PER_PROJECT,
          buildCacheMaxAgeHours: env.BUILD_CACHE_MAX_AGE_HOURS,
          log,
        }).catch((error: unknown) =>
          log(
            tr(
              `limpieza de imágenes: ${describeError(error)}`,
              `image cleanup: ${describeError(error)}`,
            ),
          ),
        );
      }
    })
    .catch((error: unknown) =>
      log(
        tr(
          `reconciliación fallida: ${describeError(error)}`,
          `reconciliation failed: ${describeError(error)}`,
        ),
      ),
    );
}, env.RECONCILE_INTERVAL_SECONDS * 1000);

// Cierre ordenado: deja de aceptar jobs y espera a que termine el que está en curso.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    log(
      tr(
        `${signal} recibido, esperando al job en curso`,
        `${signal} received, waiting for the current job`,
      ),
    );
    clearInterval(tick);
    clearInterval(metricsTick);
    clearInterval(appLogsTick);
    clearInterval(dbLogsTick);
    clearInterval(servicesTick);
    clearInterval(diskTick);
    clearInterval(serviceLogsTick);
    clearInterval(dbStatusTick);
    clearInterval(retentionTick);
    clearInterval(dbRecoveryTick);
    serviceLogs.stopAll();
    watcher.stop();
    appLogs.stopAll();
    dbLogs.stopAll();
    // Las dos colas a la vez: que una espere a la otra dejaría entrar jobs nuevos mientras tanto.
    const finished = Promise.all([worker.close(), dbWorker.close()]);
    // Al actualizar o al reiniciar el servidor, Postgres y Redis pueden pararse antes que este proceso, y no vuelven
    // hasta que termina. Un job que los necesita los esperaría en vano hasta agotar el plazo de Docker, con las webs
    // caídas mientras tanto. Lo que queda a medias se resuelve al volver a arrancar.
    const gone = untilGone(() => Promise.all([db.execute(sql`select 1`), redis.ping()]));
    if (await Promise.race([finished.then(() => false), gone.then(() => true)])) {
      log(
        tr(
          'Postgres o Redis ya se han parado: no se espera al job en curso',
          'Postgres or Redis have already stopped: not waiting for the current job',
        ),
      );
      process.exit(1);
    }
    await dbQueue.close();
    await queue.close();
    queueConnection.disconnect();
    connection.disconnect();
    redis.disconnect();
    await closeDb();
    process.exit(0);
  });
}

log(
  tr(
    `escuchando la cola "${BUILD_QUEUE}" (dominio ${env.BASE_DOMAIN}, Caddy ${env.CADDY_ADMIN_URL})`,
    `listening on queue "${BUILD_QUEUE}" (domain ${env.BASE_DOMAIN}, Caddy ${env.CADDY_ADMIN_URL})`,
  ),
);
void worker.run();
// Las operaciones de BD que se cortaron se resuelven antes de aceptar otras, pero sin esperar aquí: volver a
// cargar una copia puede tardar, y los deploys no tienen por qué pararse.
void recoverDbOperations(dbJobDeps, dbQueue, log, { startup: true })
  .catch((error: unknown) =>
    log(
      tr(
        `recuperación de BD: ${describeError(error)}`,
        `database recovery: ${describeError(error)}`,
      ),
    ),
  )
  .finally(() => void dbWorker.run());
