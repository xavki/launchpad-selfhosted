import { tr } from '@launchpad/shared';
import type Docker from 'dockerode';
import { and, desc, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { deployment, describeError, managedDatabase, project, type Db } from '@launchpad/db';
import {
  createMasker,
  isReservedSubdomain,
  subdomainSchema,
  type HealthCheckKind,
} from '@launchpad/shared';
import type { Keyring } from '@launchpad/shared/crypto';
import type { Alerter } from './alerts';
import type { CaddyClient } from './caddy';
import type { KeyedLock } from './lock';
import { projectRouteId, proxyRoute, stoppedRoute } from './caddy';
import {
  assertSafeSpec,
  buildAppContainerSpec,
  healthKindFor,
  isRootUser,
  resolveHealthcheck,
  type Limits,
} from './container-spec';
import {
  appContainerName,
  assertOwned,
  inspectContainer,
  probeContainerName,
  connectToNetwork,
  ensureProjectNetwork,
  releaseContainerName,
  LABELS,
  listOwnedContainers,
  OwnershipError,
  removeOwnedContainer,
  removeProjectNetwork,
} from './docker-resources';
import { EnvLoadError, loadProjectEnv } from './env-vars';
import {
  appDbAccess,
  connectToDbNetwork,
  ManagedDbError,
  removeManagedDbResources,
  hasManagedDbResources,
  type DbRuntimeConfig,
} from './managed-db';
import { ensureDbNetwork } from './docker-resources';
import { createBackup, type BackupConfig } from './db-backup';
import { containerLogTail, NotReadyError, waitUntilReady } from './health';
import { ReleaseSetupError, runReleaseCommand, type ReleaseSpec } from './release';
import { withRetries } from './retry';

// Ejecución de versiones: arrancar una versión nueva sin cortar la anterior, parar y arrancar un
// proyecto y limpiar sus recursos. Solo lo usa el worker (único escritor de Docker y Caddy).
//
// Cambio de versión (startRelease), en este orden:
//   0. (Fase 9) Release command, si el deploy lo trae: contenedor temporal con la imagen de release.
//      Si falla, no se crea nada más y la versión anterior sigue sirviendo.
//   1. Contenedor nuevo en la red del proyecto. La versión anterior sigue sirviendo.
//   2. Esperar a que esté listo (healthcheck) y comprobar que no corre como root.
//      Si falla: se borra el nuevo y la versión anterior NO se toca.
//   3. Cambiar la ruta de Caddy al contenedor nuevo (atómico).
//   4. Transacción en Postgres: viejo → stopped, nuevo → running.
//   5. Esperar unos segundos (peticiones en curso) y parar el contenedor viejo.
// Estrategia «recrear» (Fase 9, por proyecto): la versión anterior se PARA antes del paso 0 (corte breve,
// sin dos versiones a la vez contra la misma BD). Si algo falla antes del paso 3, se vuelve a arrancar.
// Si el worker muere entre 3 y 4, al volver mira hacia dónde apunta la ruta (ver recoverStarting).

export interface RuntimeConfig {
  baseDomain: string;
  reservedSubdomains: readonly string[];
  caddyContainer: string;
  // Límites por defecto de cada app (APP_CPUS, APP_MEMORY_MB, APP_PIDS_LIMIT). Un proyecto puede fijar
  // los suyos (Fase 9), siempre por debajo de los topes de la VM (APP_MAX_CPUS, APP_MAX_MEMORY_MB).
  limits: Limits;
  maxLimits: { cpus: number; memoryMb: number };
  subnetPool: string;
  healthTimeoutSeconds: number;
  livenessSeconds: number;
  drainSeconds: number;
  probeImage: string;
  // Rutas externas: rango de las redes launchpad-ext-<nombre>.
  externalSubnetPool: string;
  // BD gestionada (Fase 7).
  db: DbRuntimeConfig;
  backup: BackupConfig;
}

// Puntos de interrupción para los tests de recuperación: simulan que el worker muere justo ahí.
export interface ReleaseHooks {
  beforeSwitch?: () => Promise<void>;
  afterSwitch?: () => Promise<void>;
  afterCommit?: () => Promise<void>;
}

export interface RuntimeDeps {
  db: Db;
  docker: Docker;
  caddy: CaddyClient;
  config: RuntimeConfig;
  // Para descifrar las variables del proyecto. null = sin MASTER_KEY (solo valen proyectos sin variables).
  keys: Keyring | null;
  // Alertas a Discord (Fase 6). Opcional: sin él (tests antiguos), no se avisa.
  alerter?: Alerter;
  hooks?: ReleaseHooks;
  // Cerrojo por proyecto de la BD gestionada (Fase 7), compartido con la cola `db`.
  dbLocks?: KeyedLock;
}

export interface ReleaseLog {
  info(message: string): void;
  line(raw: string): void;
}

// Fallo esperado al ejecutar (no arranca, corre como root...): su mensaje va al log y al deploy.
export class RuntimeError extends Error {}

// El cambio de ruta se hizo, pero no se pudo confirmar en Postgres. El deploy se queda en `starting`
// y la recuperación lo completa más tarde mirando la ruta de Caddy (ver recoverStarting).
export class CommitPendingError extends Error {}

export function projectHost(subdomain: string, baseDomain: string): string {
  return `${subdomain}.${baseDomain}`;
}

export function upstreamFor(deploymentId: string, port: number): string {
  return `${appContainerName(deploymentId)}:${port}`;
}

// El worker no se fía de la BD: revalida el subdominio y comprueba la lista de reservados del entorno.
export function assertRoutable(subdomain: string, config: RuntimeConfig): void {
  if (
    !subdomainSchema.safeParse(subdomain).success ||
    isReservedSubdomain(subdomain, config.reservedSubdomains)
  ) {
    throw new RuntimeError(
      tr(
        `El subdominio "${subdomain}" no es válido o está reservado: no se publica`,
        `Subdomain "${subdomain}" is not valid or is reserved: not published`,
      ),
    );
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface ReleaseTarget {
  projectId: string;
  deploymentId: string;
  imageTag: string;
  port: number;
  subdomain: string;
  projectType: string;
  healthcheckPath: string;
  // Fase 9: release command de este deploy. Solo lo pasa un deploy con build; nunca un rollback,
  // «Aplicar variables» ni el arranque de una versión parada (las migraciones no se repiten ni se deshacen).
  release?: ReleaseSpec | null;
}

export async function startRelease(
  deps: RuntimeDeps,
  target: ReleaseTarget,
  log: ReleaseLog,
): Promise<HealthCheckKind> {
  const { db, docker, caddy, config } = deps;
  const name = appContainerName(target.deploymentId);
  const expected = {
    name,
    role: 'app' as const,
    projectId: target.projectId,
    deploymentId: target.deploymentId,
  };
  assertRoutable(target.subdomain, config);
  await assertDbNotBeingReplaced(db, target.projectId);

  // Fase 9: límites y estrategia del PROYECTO (actuales, también en un rollback o al «Aplicar»).
  const [settings] = await db
    .select({
      cpus: project.cpus,
      memoryMb: project.memoryMb,
      deployStrategy: project.deployStrategy,
      runtimeConfigVersion: project.runtimeConfigVersion,
    })
    .from(project)
    .where(eq(project.id, target.projectId));
  if (!settings)
    throw new RuntimeError(tr('El proyecto ya no existe', 'The project no longer exists'));
  const limits = resolveLimits(settings, config);
  const strategy = settings.deployStrategy;
  await db
    .update(deployment)
    .set({
      cpus: limits.cpus,
      memoryMb: limits.memoryMb,
      deployStrategy: strategy,
      runtimeConfigVersion: settings.runtimeConfigVersion,
    })
    .where(eq(deployment.id, target.deploymentId));

  // ── 1. Red, imagen y contenedor nuevo ──────────────────────────────────────
  const network = await ensureProjectNetwork(docker, target.projectId, config.subnetPool);
  await connectToNetwork(docker, network, config.caddyContainer);

  const image = await docker
    .getImage(target.imageTag)
    .inspect()
    .catch(() => null);
  if (!image)
    throw new RuntimeError(
      tr(
        `La imagen ${target.imageTag} no existe en Docker`,
        `Image ${target.imageTag} does not exist in Docker`,
      ),
    );
  if (isRootUser(image.Config.User)) {
    throw new RuntimeError(
      tr(
        `La imagen se ejecuta como root (USER "${image.Config.User || tr('sin definir', 'not set')}"). `,
        `The image runs as root (USER "${image.Config.User || tr('sin definir', 'not set')}"). `,
      ) +
        tr(
          'Añade un USER sin privilegios a tu Dockerfile (por ejemplo USER node o USER 1000).',
          'Add an unprivileged USER to your Dockerfile (for example USER node or USER 1000).',
        ),
    );
  }

  let kind = healthKindFor(target.projectType, image.Config.Healthcheck);
  if (kind === 'http-probe' && !(await ensureImage(docker, config.probeImage))) {
    log.info(
      tr(
        `AVISO: no se pudo obtener la imagen de la sonda (${config.probeImage}); solo se comprobará la supervivencia del proceso`,
        `WARNING: could not get the probe image (${config.probeImage}); only process survival will be checked`,
      ),
    );
    kind = 'liveness';
  }

  // Variables runtime ACTUALES del proyecto (también en un rollback o al volver a arrancar: un secreto
  // rotado no vuelve). Si alguna no se puede descifrar, no se arranca nada y la versión anterior sigue.
  let env;
  try {
    env = await loadProjectEnv(db, deps.keys, target.projectId);
  } catch (error) {
    if (error instanceof EnvLoadError) throw new RuntimeError(error.message);
    throw error;
  }
  // BD gestionada (Fase 7): la app se conecta a su red interna y, si está activada, recibe la URL.
  let dbAccess;
  try {
    dbAccess = await appDbAccess(db, deps.keys, target.projectId);
  } catch (error) {
    if (error instanceof ManagedDbError) throw new RuntimeError(error.message);
    throw error;
  }
  if (dbAccess.env) {
    // Defensa en profundidad: la API ya impide que una variable del usuario tenga el mismo nombre.
    if (env.runtime.some((v) => v.name === dbAccess.env!.name)) {
      throw new RuntimeError(
        tr(
          `La variable ${dbAccess.env.name} existe a la vez como variable del proyecto y como URL de la BD gestionada`,
          `Variable ${dbAccess.env.name} exists both as a project variable and as the managed database URL`,
        ),
      );
    }
    env.runtime.push(dbAccess.env);
  }
  const mask = createMasker([...env.runtime, ...dbAccess.secrets]);
  if (env.runtime.length > 0) {
    // Solo los nombres, nunca los valores.
    log.info(
      tr(
        `Variables runtime: ${env.runtime.map((v) => v.name).join(', ')}`,
        `Runtime variables: ${env.runtime.map((v) => v.name).join(', ')}`,
      ),
    );
  }

  // Estrategia «recrear»: la versión anterior se para ya (antes del release y del arranque de la nueva).
  const paused =
    strategy === 'recreate'
      ? await stopOldVersions(docker, target.projectId, target.deploymentId, log)
      : [];
  let switched = false;
  try {
    // ── 0. Release command (Fase 9) ─────────────────────────────────────────────
    if (target.release) {
      let result;
      try {
        result = await runReleaseCommand(
          docker,
          {
            projectId: target.projectId,
            deploymentId: target.deploymentId,
            network,
            limits,
            env: env.runtime,
            attachDb: dbAccess.attach,
            dbSubnetPool: config.db.subnetPool,
          },
          target.release,
          log,
          mask,
        );
      } catch (error) {
        if (error instanceof ReleaseSetupError) throw new RuntimeError(error.message);
        throw error;
      }
      await db
        .update(deployment)
        .set({
          releaseStatus: result.status,
          releaseExitCode: result.exitCode,
          releaseDurationMs: result.durationMs,
        })
        .where(eq(deployment.id, target.deploymentId));
      const seconds = (result.durationMs / 1000).toFixed(1);
      // Vale para las dos estrategias (con «recrear» la anterior se vuelve a arrancar) y para un primer deploy.
      const notStarted = tr(
        'no se arranca la versión nueva. Si había una anterior, se mantiene',
        'the new version is not started. If there was a previous one, it is kept',
      );
      if (result.status === 'timeout') {
        throw new RuntimeError(
          tr(
            `El release command superó el tiempo máximo (${target.release.timeoutSeconds} s): ${notStarted}`,
            `The release command exceeded the time limit (${target.release.timeoutSeconds} s): ${notStarted}`,
          ),
        );
      }
      if (result.status === 'failed') {
        throw new RuntimeError(
          tr(
            `El release command falló (código ${result.exitCode}): ${notStarted}`,
            `The release command failed (code ${result.exitCode}): ${notStarted}`,
          ),
        );
      }
      log.info(tr(`Release completado en ${seconds} s`, `Release completed in ${seconds} s`));
    }

    // Un intento anterior interrumpido pudo dejar el contenedor creado: se borra (si es nuestro).
    await removeOwnedContainer(docker, expected, 0);
    const spec = buildAppContainerSpec({
      projectId: target.projectId,
      deploymentId: target.deploymentId,
      imageTag: target.imageTag,
      port: target.port,
      network,
      limits,
      healthcheck: resolveHealthcheck(kind, {
        port: target.port,
        path: target.healthcheckPath,
        timeoutSeconds: config.healthTimeoutSeconds,
        image: image.Config.Healthcheck,
      }),
      env: env.runtime,
    });
    assertSafeSpec(spec);
    await db
      .update(deployment)
      .set({ containerName: name, healthCheck: kind, envRuntimeVersion: env.runtimeVersion })
      .where(eq(deployment.id, target.deploymentId));

    log.info(
      tr(
        `Arrancando ${name} (CPU ${limits.cpus}, RAM ${limits.memoryMb} MB, ${limits.pidsLimit} procesos, sin root, sin capacidades)`,
        `Starting ${name} (CPU ${limits.cpus}, RAM ${limits.memoryMb} MB, ${limits.pidsLimit} processes, no root, no capabilities)`,
      ),
    );
    const container = await docker.createContainer(spec);
    try {
      if (dbAccess.attach) {
        // Segunda red, solo la de la BD de este proyecto (interna). Se conecta antes de arrancar.
        await ensureDbNetwork(docker, target.projectId, config.db.subnetPool);
        await connectToDbNetwork(docker, target.projectId, name);
        log.info(
          tr(
            'Conectada a la red de su base de datos gestionada',
            'Connected to its managed database network',
          ),
        );
      }
      await container.start();

      // ── 2. ¿Está lista? ─────────────────────────────────────────────────────
      try {
        await waitUntilReady({
          docker,
          containerName: name,
          kind,
          timeoutMs: config.healthTimeoutSeconds * 1000,
          livenessMs: config.livenessSeconds * 1000,
          probe: {
            image: config.probeImage,
            projectId: target.projectId,
            deploymentId: target.deploymentId,
            network,
            target: upstreamFor(target.deploymentId, target.port),
          },
          log: (message) => log.info(message),
        });
      } catch (error) {
        if (error instanceof NotReadyError) {
          const tail = await containerLogTail(docker, name);
          if (tail.length > 0) {
            log.info(tr('Últimas líneas del log de la app:', 'Last lines of the app log:'));
            // La app puede imprimir sus propias variables: se ocultan antes de copiarlas al log.
            for (const line of tail) log.line(`    ${mask(line)}`);
          }
          // Ocultar primero y cortar después: al revés, un secreto partido por el corte no se reconocería.
          const reason = mask(error.message).slice(0, 400);
          throw new RuntimeError(
            tr(
              `La versión nueva no está lista: ${reason}`,
              `The new version is not ready: ${reason}`,
            ),
          );
        }
        throw error;
      }
      await assertNotRootAtRuntime(docker, name);
      log.info(tr('Versión nueva lista', 'New version ready'));

      // ── 3. Cambio de ruta ───────────────────────────────────────────────────
      await deps.hooks?.beforeSwitch?.();
      const host = projectHost(target.subdomain, config.baseDomain);
      await caddy.upsertRoute(
        proxyRoute(target.projectId, host, upstreamFor(target.deploymentId, target.port)),
      );
      switched = true;
      log.info(`Ruta ${host} → ${name}`);
      await deps.hooks?.afterSwitch?.();
    } catch (error) {
      if (!switched) {
        // La versión anterior sigue intacta: solo se retira el contenedor nuevo.
        await removeOwnedContainer(docker, expected, 0).catch(() => {});
      }
      throw error;
    }
  } catch (error) {
    // «Recrear»: si la versión nueva no llegó a recibir tráfico, la anterior vuelve a arrancar.
    if (!switched && paused.length > 0) await resumeOldVersions(docker, paused, log);
    throw error;
  }

  // ── 4. Confirmación en Postgres (con reintentos) ───────────────────────────
  let old: string[];
  try {
    old = await withRetries(() => commitRelease(db, target.projectId, target.deploymentId));
  } catch (error) {
    throw new CommitPendingError(
      tr(
        `Ruta cambiada pero no confirmada en la BD: ${describeError(error)}`,
        `Route changed but not confirmed in the database: ${describeError(error)}`,
      ),
    );
  }
  await deps.hooks?.afterCommit?.();

  // ── 5. Retirar la versión anterior ─────────────────────────────────────────
  // Con «recrear» la versión anterior ya estaba parada: no hay peticiones en curso que esperar.
  if (old.length > 0 && config.drainSeconds > 0 && strategy !== 'recreate') {
    await sleep(config.drainSeconds * 1000);
  }
  try {
    await removeStaleContainers(docker, target.projectId, target.deploymentId, { log });
  } catch (error) {
    // La versión nueva ya sirve y está confirmada: un fallo aquí no la convierte en fallida. La anterior la
    // retira la siguiente reconciliación.
    log.info(
      tr(
        `AVISO: no se pudo retirar la versión anterior todavía: ${describeError(error)}`,
        `WARNING: could not remove the previous version yet: ${describeError(error)}`,
      ),
    );
  }
  return kind;
}

// Restaurar o importar vacía la BD y la vuelve a cargar: una versión que arranca entonces (y su release, que
// suele migrar la BD) la encontraría a medias. La API ya lo impide; aquí se cierra la carrera. Este deploy ya está
// en `starting` y la restauración mira justo eso después de marcar su operación: al menos uno ve al otro.
async function assertDbNotBeingReplaced(db: Db, projectId: string): Promise<void> {
  const [row] = await db
    .select({ operation: managedDatabase.operation })
    .from(managedDatabase)
    .where(eq(managedDatabase.projectId, projectId));
  if (row?.operation === 'restore' || row?.operation === 'import') {
    throw new RuntimeError(
      tr(
        'La base de datos se está restaurando o importando: despliega cuando termine',
        'The database is being restored or imported: deploy when it finishes',
      ),
    );
  }
}

// Límites de un proyecto (Fase 9): los suyos o los por defecto del worker. El worker no se fía de la BD:
// comprueba los topes de la VM (la API solo conoce los rangos generales de Zod y del CHECK).
export function resolveLimits(
  settings: { cpus: number | null; memoryMb: number | null },
  config: Pick<RuntimeConfig, 'limits' | 'maxLimits'>,
): Limits {
  const limits = {
    cpus: settings.cpus ?? config.limits.cpus,
    memoryMb: settings.memoryMb ?? config.limits.memoryMb,
    pidsLimit: config.limits.pidsLimit,
  };
  if (limits.cpus > config.maxLimits.cpus || limits.memoryMb > config.maxLimits.memoryMb) {
    throw new RuntimeError(
      tr(
        `Los límites del proyecto (CPU ${limits.cpus}, RAM ${limits.memoryMb} MB) superan los topes del servidor `,
        `The project limits (CPU ${limits.cpus}, RAM ${limits.memoryMb} MB) exceed the server's caps `,
      ) + `(APP_MAX_CPUS=${config.maxLimits.cpus}, APP_MAX_MEMORY_MB=${config.maxLimits.memoryMb})`,
    );
  }
  return limits;
}

// «Recrear» (Fase 9): para, SIN borrar, los contenedores de las versiones en marcha del proyecto (con la
// comprobación de propiedad de siempre). Devuelve sus nombres para poder arrancarlos de nuevo si falla.
async function stopOldVersions(
  docker: Docker,
  projectId: string,
  keepDeploymentId: string,
  log: ReleaseLog,
): Promise<string[]> {
  const stopped: string[] = [];
  for (const c of await listOwnedContainers(docker, projectId, 'app')) {
    const deploymentId = c.Labels[LABELS.deployment];
    if (!deploymentId || deploymentId === keepDeploymentId || c.State !== 'running') continue;
    const name = appContainerName(deploymentId);
    const info = await inspectContainer(docker, name);
    if (!info) continue;
    assertOwned(
      { name: info.Name, labels: info.Config.Labels },
      { name, role: 'app', projectId, deploymentId },
    );
    await docker
      .getContainer(info.Id)
      .stop({ t: 10 })
      .catch((error: unknown) => {
        if ((error as { statusCode?: number }).statusCode !== 304) throw error;
      });
    stopped.push(name);
    log.info(
      tr(
        `Estrategia «recrear»: versión anterior ${name} parada (sin servicio hasta que la nueva esté lista)`,
        `«Recreate» strategy: previous version ${name} stopped (no service until the new one is ready)`,
      ),
    );
  }
  return stopped;
}

async function resumeOldVersions(docker: Docker, names: string[], log: ReleaseLog) {
  for (const name of names) {
    try {
      await docker.getContainer(name).start();
      log.info(
        tr(`Versión anterior ${name} arrancada de nuevo`, `Previous version ${name} started again`),
      );
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 304) continue;
      log.info(
        tr(
          `AVISO: no se pudo volver a arrancar ${name}: ${describeError(error)}`,
          `WARNING: could not start ${name} again: ${describeError(error)}`,
        ),
      );
    }
  }
}

// Viejo → stopped y nuevo → running, en una transacción. Primero el viejo: el índice único parcial
// solo admite un `running` por proyecto. Idempotente (si ya está confirmado, no cambia nada).
export async function commitRelease(
  db: Db,
  projectId: string,
  deploymentId: string,
): Promise<string[]> {
  return db.transaction(async (tx) => {
    const now = new Date();
    const old = await tx
      .update(deployment)
      .set({ status: 'stopped', stoppedAt: now })
      .where(
        and(
          eq(deployment.projectId, projectId),
          eq(deployment.status, 'running'),
          ne(deployment.id, deploymentId),
        ),
      )
      .returning({ id: deployment.id });
    await tx
      .update(deployment)
      .set({ status: 'running', runningAt: now, stoppedAt: null, error: null })
      .where(and(eq(deployment.id, deploymentId), eq(deployment.status, 'starting')));
    return old.map((row) => row.id);
  });
}

// Segunda línea de defensa contra root: el uid REAL de los procesos ya arrancados (por si la imagen
// usa un usuario con nombre distinto de root pero uid 0). `docker top` lo ve desde el host.
async function assertNotRootAtRuntime(docker: Docker, name: string): Promise<void> {
  const top = (await docker.getContainer(name).top()) as {
    Titles: string[];
    Processes: string[][];
  };
  const column = top.Titles.findIndex((title) => title === 'UID' || title === 'USER');
  if (column === -1)
    throw new RuntimeError(
      tr(
        'No se pudo comprobar el usuario de los procesos',
        'Could not check the user of the processes',
      ),
    );
  const root = top.Processes.some((proc) => proc[column] === 'root' || proc[column] === '0');
  if (root)
    throw new RuntimeError(
      tr(
        'Un proceso del contenedor se ejecuta como root (uid 0): no se publica',
        'A process in the container runs as root (uid 0): not published',
      ),
    );
}

async function ensureImage(docker: Docker, image: string): Promise<boolean> {
  if (
    await docker
      .getImage(image)
      .inspect()
      .then(
        () => true,
        () => false,
      )
  )
    return true;
  try {
    const stream = await docker.pull(image);
    await new Promise<void>((resolve, reject) =>
      docker.modem.followProgress(stream, (error: Error | null) =>
        error ? reject(error) : resolve(),
      ),
    );
    return true;
  } catch {
    return false;
  }
}

// Borra los contenedores de app (y sondas) de un proyecto que no sean la versión indicada.
// Errores aquí no hacen fallar el deploy (la versión nueva ya sirve): se avisan en el log. Con `strict` los intenta
// todos y, si alguno sigue ahí, lanza el error: es para borrar un proyecto, que nadie más volvería a pasar por él.
export async function removeStaleContainers(
  docker: Docker,
  projectId: string,
  keepDeploymentId: string | null,
  { log, strict = false }: { log?: ReleaseLog; strict?: boolean } = {},
): Promise<number> {
  let removed = 0;
  const failures: unknown[] = [];
  for (const role of ['app', 'probe'] as const) {
    for (const c of await listOwnedContainers(docker, projectId, role)) {
      const deploymentId = c.Labels[LABELS.deployment];
      if (!deploymentId || deploymentId === keepDeploymentId) continue;
      // El nombre esperado se deriva del deploy y del rol (no del propio contenedor): así un contenedor
      // con etiquetas de Launchpad pero otro nombre no pasa la comprobación de propiedad.
      const name =
        role === 'app' ? appContainerName(deploymentId) : probeContainerName(deploymentId);
      try {
        if (await removeOwnedContainer(docker, { name, role, projectId, deploymentId })) {
          removed++;
          log?.info(
            tr(
              `Contenedor anterior ${name} parado y borrado`,
              `Previous container ${name} stopped and removed`,
            ),
          );
        }
      } catch (error) {
        failures.push(error);
        log?.info(
          tr(
            `AVISO: no se pudo retirar ${name}: ${describeError(error)}`,
            `WARNING: could not remove ${name}: ${describeError(error)}`,
          ),
        );
      }
    }
  }
  // Contenedores de release (Fase 9): siempre son temporales. Si queda alguno (el worker murió durante el
  // release), se borra, sea del deploy que sea.
  for (const c of await listOwnedContainers(docker, projectId, 'release')) {
    const deploymentId = c.Labels[LABELS.deployment];
    if (!deploymentId) continue;
    const name = releaseContainerName(deploymentId);
    try {
      if (
        await removeOwnedContainer(docker, { name, role: 'release', projectId, deploymentId }, 0)
      ) {
        removed++;
        log?.info(tr(`Contenedor de release ${name} borrado`, `Release container ${name} removed`));
      }
    } catch (error) {
      failures.push(error);
      log?.info(
        tr(
          `AVISO: no se pudo retirar ${name}: ${describeError(error)}`,
          `WARNING: could not remove ${name}: ${describeError(error)}`,
        ),
      );
    }
  }
  const failure = failures.find((error) => !(error instanceof OwnershipError));
  if (strict && failure) throw failure;
  return removed;
}

// ── Parar / arrancar / limpiar ───────────────────────────────────────────────

async function appendLog(db: Db, deploymentId: string, lines: string[]): Promise<void> {
  const text = lines.join('\n');
  await db
    .update(deployment)
    .set({ log: sql`coalesce(${deployment.log} || chr(10), '') || ${text}` })
    .where(eq(deployment.id, deploymentId));
}

// Parar: BD primero (fuente de verdad), luego la página 503 y por último el contenedor. Si el worker
// muere a mitad, la reconciliación termina el trabajo. Idempotente.
export async function stopProject(
  deps: RuntimeDeps,
  projectId: string,
): Promise<'stopped' | 'not-running'> {
  const { db, docker, caddy, config } = deps;
  const [proj] = await db.select().from(project).where(eq(project.id, projectId));
  if (!proj) return 'not-running';
  const [stopped] = await db
    .update(deployment)
    .set({ status: 'stopped', stoppedAt: new Date() })
    .where(and(eq(deployment.projectId, projectId), eq(deployment.status, 'running')))
    .returning({ id: deployment.id });
  try {
    assertRoutable(proj.subdomain, config);
    await caddy.upsertRoute(
      stoppedRoute(projectId, projectHost(proj.subdomain, config.baseDomain)),
    );
  } catch (error) {
    if (!(error instanceof RuntimeError)) throw error;
  }
  await removeStaleContainers(docker, projectId, null);
  if (!stopped) return 'not-running';
  await appendLog(db, stopped.id, [
    tr(
      `==> ${new Date().toISOString()} Parado por el administrador`,
      `==> ${new Date().toISOString()} Stopped by the administrator`,
    ),
  ]);
  return 'stopped';
}

// Arrancar: vuelve a ejecutar la última versión que estuvo en marcha (su imagen sigue en Docker).
export async function startProject(
  deps: RuntimeDeps,
  projectId: string,
  log: ReleaseLog,
): Promise<'running' | 'already-running'> {
  const { db } = deps;
  const [proj] = await db.select().from(project).where(eq(project.id, projectId));
  if (!proj) throw new RuntimeError(tr('El proyecto ya no existe', 'The project no longer exists'));
  const [running] = await db
    .select({ id: deployment.id })
    .from(deployment)
    .where(and(eq(deployment.projectId, projectId), eq(deployment.status, 'running')));
  if (running) return 'already-running';

  const [candidate] = await db
    .select()
    .from(deployment)
    .where(
      and(
        eq(deployment.projectId, projectId),
        eq(deployment.status, 'stopped'),
        isNotNull(deployment.imageTag),
        isNull(deployment.imageRemovedAt),
      ),
    )
    .orderBy(sql`${deployment.stoppedAt} DESC NULLS LAST`, desc(deployment.createdAt))
    .limit(1);
  if (!candidate)
    throw new RuntimeError(
      tr('No hay ninguna versión anterior que arrancar', 'There is no previous version to start'),
    );

  // stopped → starting. El índice parcial impide hacerlo si hay otro deploy activo.
  const [claimed] = await db
    .update(deployment)
    .set({ status: 'starting' })
    .where(and(eq(deployment.id, candidate.id), eq(deployment.status, 'stopped')))
    .returning({ id: deployment.id })
    .catch(() => []);
  if (!claimed)
    throw new RuntimeError(
      tr(
        'Hay otro deploy en curso para este proyecto',
        'There is another deploy in progress for this project',
      ),
    );

  log.info(
    tr(
      `Arrancando de nuevo la versión ${candidate.id.slice(0, 8)} (${candidate.imageTag})`,
      `Starting version ${candidate.id.slice(0, 8)} again (${candidate.imageTag})`,
    ),
  );
  try {
    await startRelease(
      deps,
      {
        projectId,
        deploymentId: candidate.id,
        imageTag: candidate.imageTag!,
        port: candidate.port,
        subdomain: proj.subdomain,
        projectType: candidate.type ?? proj.type,
        healthcheckPath: candidate.healthcheckPath ?? proj.healthcheckPath,
      },
      log,
    );
    return 'running';
  } catch (error) {
    if (!(error instanceof CommitPendingError)) {
      // Vuelve a `stopped` (no a `failed`): esa versión funcionó y se puede reintentar.
      await db
        .update(deployment)
        .set({
          status: 'stopped',
          error:
            error instanceof RuntimeError
              ? error.message
              : tr('Error interno al arrancar', 'Internal error while starting'),
        })
        .where(and(eq(deployment.id, candidate.id), eq(deployment.status, 'starting')));
    }
    throw error;
  }
}

// Limpieza tras borrar un proyecto: ruta, contenedores, red y su BD gestionada (contenedor, volumen y red
// interna). Las imágenes se conservan (limpieza de la Fase 8). Se niega si el proyecto sigue existiendo:
// nunca borra recursos de un proyecto vivo.
export async function cleanupProject(
  deps: RuntimeDeps,
  projectId: string,
  options: { finalBackup?: boolean; projectName?: string } = {},
) {
  const { db, docker, caddy, config } = deps;
  // El proyecto ya no está en la BD: si un paso se rindiera porque Postgres, Caddy o Docker se están reiniciando, nadie
  // más lo haría y la app seguiría publicada. Repetir un paso no rompe nada; que un recurso no sea nuestro no cambia.
  const insist = <T>(step: () => Promise<T>) =>
    withRetries(step, { retryable: (error) => !(error instanceof OwnershipError) });
  // Y si uno no puede ni así, los demás se hacen igual: al final se dice qué ha quedado.
  const failures: string[] = [];
  const attempt = <T>(step: () => Promise<T>): Promise<T | false> =>
    step().catch((error: unknown) => {
      failures.push(describeError(error));
      return false;
    });
  const [proj] = await insist(() =>
    db.select({ id: project.id }).from(project).where(eq(project.id, projectId)),
  );
  if (proj)
    throw new RuntimeError(
      tr(
        'El proyecto sigue existiendo: no se limpian sus recursos',
        'The project still exists: its resources are not cleaned up',
      ),
    );
  const route = await attempt(() => insist(() => caddy.deleteRoute(projectRouteId(projectId))));
  const containers = await attempt(() =>
    insist(() => removeStaleContainers(docker, projectId, null, { strict: true })),
  );
  const network = await attempt(() =>
    insist(() => removeProjectNetwork(docker, projectId, config.caddyContainer)),
  );
  // La BD con su cerrojo: nunca a la vez que una operación de la cola `db` sobre ella.
  const removeDb = async (): Promise<boolean | 'kept'> => {
    if (options.finalBackup && (await insist(() => hasManagedDbResources(docker, projectId)))) {
      // Copia final ANTES de borrar el volumen. El proyecto ya no existe: la copia queda sin proyecto,
      // con su nombre, 30 días. Si falla, el volumen NO se borra (queda huérfano y se avisa).
      const backup = await createBackup(
        {
          db,
          docker,
          keys: deps.keys,
          dbConfig: config.db,
          alerter: deps.alerter,
          backup: config.backup,
        },
        {
          projectId,
          ownerProjectId: null,
          projectName: options.projectName ?? projectId.slice(0, 8),
        },
        'final',
      );
      if (!backup.ok) return 'kept';
    }
    const removed = await insist(() => removeManagedDbResources(deps, projectId));
    return removed.container || removed.volume;
  };
  const database = await attempt(() =>
    deps.dbLocks ? deps.dbLocks.run(projectId, removeDb) : removeDb(),
  );
  if (failures.length > 0) {
    if (database === 'kept')
      failures.push(
        tr(
          'la base de datos, porque falló su copia final',
          'the database, because its final backup failed',
        ),
      );
    throw new RuntimeError(
      tr(`Quedan restos: ${failures.join('; ')}`, `Leftovers remain: ${failures.join('; ')}`),
    );
  }
  return { route, containers, network, database };
}
