import { tr } from '@launchpad/shared';
import { and, eq, inArray } from 'drizzle-orm';
import {
  deployment,
  describeError,
  externalRoute,
  managedDatabase,
  project,
  type Db,
  type DeploymentRow,
  type ProjectRow,
} from '@launchpad/db';
import { reconcileExternalRoutes } from './external-routes';
import { reconcileManagedDb } from './managed-db';
import {
  externalRouteId,
  projectIdFromRouteId,
  projectRouteId,
  proxyRoute,
  routeUpstream,
  stoppedRoute,
  type CaddyRoute,
} from './caddy';
import {
  appContainerName,
  connectToNetwork,
  ensureProjectNetwork,
  inspectContainer,
  assertOwned,
  LABELS,
  removeOwnedContainer,
} from './docker-resources';
import {
  assertRoutable,
  commitRelease,
  projectHost,
  removeStaleContainers,
  RuntimeError,
  upstreamFor,
  type RuntimeDeps,
} from './runtime';

// La BD es la fuente de verdad; Docker y Caddy se ajustan a ella.
//
// - recoverStarting(): deploys que se quedaron en `starting` porque el worker murió (o no pudo
//   escribir en la BD) a mitad del cambio de versión. SOLO se llama cuando no hay ningún job en
//   curso (al arrancar el worker y desde el tick de reconciliación, que comparte cerrojo con los jobs).
// - reconcileAll(): para cada proyecto, la ruta de Caddy y el contenedor deben corresponder a su
//   deploy `running` (o a la página de detenida). NUNCA toca un proyecto con un deploy `starting`
//   (ese cambio de versión está en curso o pendiente de recuperar), así que no puede revertirlo.
//   Tampoco borra recursos de proyectos que no estén en la BD: solo los avisa (si la BD estuviera
//   vacía por un error de configuración, no se cargaría las apps). Eso lo hace el job `cleanup`.

type Logger = (message: string) => void;

export async function recoverStarting(deps: RuntimeDeps, log: Logger): Promise<number> {
  const pending = await deps.db.select().from(deployment).where(eq(deployment.status, 'starting'));
  let recovered = 0;
  for (const dep of pending) {
    try {
      await recoverOne(deps, dep, log);
      recovered++;
    } catch (error) {
      // Que uno no se pueda resolver ahora (Docker o Caddy no responden) no deja a los demás a medias ni
      // impide que el worker arranque: se vuelve a intentar en la siguiente vuelta.
      log(
        tr(
          `recuperación: deploy ${dep.id}: error: ${describeError(error)}`,
          `recovery: deploy ${dep.id}: error: ${describeError(error)}`,
        ),
      );
    }
  }
  return recovered;
}

async function recoverOne(deps: RuntimeDeps, dep: DeploymentRow, log: Logger): Promise<void> {
  const { db, docker, caddy } = deps;
  const name = appContainerName(dep.id);
  const route = await caddy.getRoute(projectRouteId(dep.projectId));
  const container = await inspectContainer(docker, name);
  const switched = routeUpstream(route) === upstreamFor(dep.id, dep.port);
  if (switched && container?.State.Running) {
    // La ruta ya apunta a la versión nueva y está viva: se completa el cambio.
    await commitRelease(db, dep.projectId, dep.id);
    await removeStaleContainers(docker, dep.projectId, dep.id);
    await appendNote(
      db,
      dep.id,
      tr(
        'Cambio de versión completado por la recuperación del worker',
        'Version switch completed by the worker recovery',
      ),
    );
    log(
      tr(
        `recuperación: deploy ${dep.id} completado (la ruta ya apuntaba a la versión nueva)`,
        `recovery: deploy ${dep.id} completed (the route already pointed to the new version)`,
      ),
    );
    return;
  }
  // No llegó a cambiarse la ruta (o la versión nueva murió): la anterior sigue siendo la buena.
  await removeOwnedContainer(
    docker,
    { name, role: 'app', projectId: dep.projectId, deploymentId: dep.id },
    0,
  );
  // Un `start` de una versión que ya funcionó vuelve a `stopped`; un deploy nuevo queda `failed`.
  const wasRunningBefore = dep.runningAt !== null;
  const error = tr(
    'El worker se detuvo durante el arranque de la versión',
    'The worker stopped while the version was starting',
  );
  await db
    .update(deployment)
    .set(
      wasRunningBefore
        ? {
            status: 'stopped',
            error: tr(
              'El worker se detuvo mientras arrancaba esta versión',
              'The worker stopped while this version was starting',
            ),
          }
        : { status: 'failed', error, finishedAt: new Date() },
    )
    .where(and(eq(deployment.id, dep.id), eq(deployment.status, 'starting')));
  await appendNote(db, dep.id, error);
  if (!wasRunningBefore) {
    await deps.alerter?.notify({
      projectId: dep.projectId,
      kind: 'deploy_failed',
      deploymentId: dep.id,
      message: error,
    });
  }
  log(
    tr(
      `recuperación: deploy ${dep.id} ${wasRunningBefore ? 'vuelve a stopped' : tr('marcado como fallido', 'marked as failed')}`,
      `recovery: deploy ${dep.id} ${wasRunningBefore ? 'vuelve a stopped' : tr('marcado como fallido', 'marked as failed')}`,
    ),
  );
}

async function appendNote(db: Db, id: string, note: string) {
  const [row] = await db
    .select({ log: deployment.log })
    .from(deployment)
    .where(eq(deployment.id, id));
  const line = `==> ${note}`;
  await db
    .update(deployment)
    .set({ log: row?.log ? `${row.log}\n${line}` : line })
    .where(eq(deployment.id, id));
}

// JSON con las claves ordenadas: Caddy devuelve el mismo contenido pero con otro orden de claves.
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

// Solo se toca Caddy si la ruta es distinta: cada cambio recarga su configuración (y corta los
// WebSockets en curso), así que la reconciliación periódica no debe reescribir rutas iguales.
export function sameRoute(a: unknown, b: CaddyRoute | null): boolean {
  return JSON.stringify(canonical(a ?? null)) === JSON.stringify(canonical(b));
}

export type ReconcileResult = 'skipped-starting' | 'ok' | 'fixed';

export async function reconcileProject(
  deps: RuntimeDeps,
  proj: ProjectRow,
  log: Logger,
): Promise<ReconcileResult> {
  const { db, docker, caddy, config } = deps;
  const deps_ = await db
    .select({ id: deployment.id, status: deployment.status, port: deployment.port })
    .from(deployment)
    .where(
      and(
        eq(deployment.projectId, proj.id),
        inArray(deployment.status, ['starting', 'running', 'stopped']),
      ),
    );
  if (deps_.some((d) => d.status === 'starting')) return 'skipped-starting';
  const running = deps_.find((d) => d.status === 'running');
  const hasStopped = deps_.some((d) => d.status === 'stopped');
  let fixed = false;

  let desired: CaddyRoute | null = null;
  let routable = true;
  try {
    assertRoutable(proj.subdomain, config);
  } catch (error) {
    if (!(error instanceof RuntimeError)) throw error;
    routable = false;
    log(
      tr(
        `reconciliación: ${proj.name}: ${error.message}`,
        `reconciliation: ${proj.name}: ${error.message}`,
      ),
    );
  }

  if (running) {
    const network = await ensureProjectNetwork(docker, proj.id, config.subnetPool);
    await connectToNetwork(docker, network, config.caddyContainer);
    const name = appContainerName(running.id);
    const info = await inspectContainer(docker, name);
    if (!info) {
      // La ruta se mantiene (Caddy responderá 502) y se avisa (Fase 6; la espera mínima evita repetirlo en
      // cada vuelta). No se recrea solo: alguien lo borró a mano y conviene que lo vea.
      log(
        tr(
          `reconciliación: ${proj.name}: falta el contenedor ${name} del deploy en marcha`,
          `reconciliation: ${proj.name}: container ${name} of the running deploy is missing`,
        ),
      );
      await deps.alerter?.notify({
        projectId: proj.id,
        kind: 'container_down',
        deploymentId: running.id,
        message: tr(
          'Falta el contenedor de la versión en marcha (¿se borró a mano?). Vuelve a desplegar, o para el proyecto y arráncalo.',
          'The container of the running version is missing (deleted by hand?). Deploy again, or stop the project and start it.',
        ),
      });
    } else {
      assertOwned(
        { name: info.Name, labels: info.Config.Labels },
        { name, role: 'app', projectId: proj.id, deploymentId: running.id },
      );
      if (!info.State.Running) {
        await docker.getContainer(info.Id).start();
        fixed = true;
        log(
          tr(
            `reconciliación: ${proj.name}: contenedor ${name} arrancado de nuevo`,
            `reconciliation: ${proj.name}: container ${name} started again`,
          ),
        );
      }
    }
    if (routable)
      desired = proxyRoute(
        proj.id,
        projectHost(proj.subdomain, config.baseDomain),
        upstreamFor(running.id, running.port),
      );
  } else if (hasStopped && routable) {
    desired = stoppedRoute(proj.id, projectHost(proj.subdomain, config.baseDomain));
  }

  const routeId = projectRouteId(proj.id);
  const current = await caddy.getRoute(routeId);
  if (!sameRoute(current, desired)) {
    if (desired) await caddy.upsertRoute(desired);
    else await caddy.deleteRoute(routeId);
    fixed = true;
    log(
      tr(
        `reconciliación: ${proj.name}: ruta de Caddy corregida`,
        `reconciliation: ${proj.name}: Caddy route fixed`,
      ),
    );
  }

  // Contenedores de versiones antiguas que quedaron vivos (p. ej. el worker murió antes de pararlos).
  if ((await removeStaleContainers(docker, proj.id, running?.id ?? null)) > 0) {
    fixed = true;
    log(
      tr(
        `reconciliación: ${proj.name}: contenedores antiguos retirados`,
        `reconciliation: ${proj.name}: old containers removed`,
      ),
    );
  }
  return fixed ? 'fixed' : 'ok';
}

// La reconciliación espera a que termine el job en curso, y un build puede durar minutos. Si Caddy se reinicia
// justo entonces pierde sus rutas (viven en memoria) y todas las apps darían 404 hasta el final. Esto se puede
// ejecutar a la vez que un job: solo AÑADE las rutas que faltan de las versiones en marcha, y no toca los proyectos
// con un cambio de versión en curso. Devuelve cuántas ha puesto.
export async function restoreMissingRoutes(deps: RuntimeDeps, log: Logger): Promise<number> {
  const { db, docker, caddy, config } = deps;
  const present = new Set(
    (await caddy.listRoutes()).map((route) => (route as { '@id'?: unknown })['@id']),
  );
  const rows = await db
    .select({ proj: project, deploymentId: deployment.id, port: deployment.port })
    .from(deployment)
    .innerJoin(project, eq(project.id, deployment.projectId))
    .where(eq(deployment.status, 'running'));
  const switching = new Set(
    (
      await db
        .select({ projectId: deployment.projectId })
        .from(deployment)
        .where(eq(deployment.status, 'starting'))
    ).map((row) => row.projectId),
  );
  let restored = 0;
  for (const { proj, deploymentId, port } of rows) {
    if (present.has(projectRouteId(proj.id)) || switching.has(proj.id)) continue;
    try {
      assertRoutable(proj.subdomain, config);
      // Un Caddy recreado tampoco está en la red del proyecto.
      const network = await ensureProjectNetwork(docker, proj.id, config.subnetPool);
      await connectToNetwork(docker, network, config.caddyContainer);
      // El job en marcha puede haber cambiado la versión, parado o borrado el proyecto desde que se miró.
      const [still] = await db
        .select({ id: deployment.id })
        .from(deployment)
        .where(and(eq(deployment.id, deploymentId), eq(deployment.status, 'running')));
      const host = projectHost(proj.subdomain, config.baseDomain);
      const route = proxyRoute(proj.id, host, upstreamFor(deploymentId, port));
      if (!still || !(await caddy.addMissingRoute(route))) continue;
      restored++;
      log(
        tr(
          `reconciliación: ${proj.name}: ruta de Caddy repuesta (se había perdido)`,
          `reconciliation: ${proj.name}: Caddy route restored (it had been lost)`,
        ),
      );
    } catch (error) {
      log(
        tr(
          `reconciliación: ${proj.name}: no se pudo reponer su ruta: ${describeError(error)}`,
          `reconciliation: ${proj.name}: could not restore its route: ${describeError(error)}`,
        ),
      );
    }
  }
  const external = await db.select({ id: externalRoute.id }).from(externalRoute);
  if (external.some((row) => !present.has(externalRouteId(row.id)))) {
    await reconcileExternalRoutes(deps, log);
  }
  return restored;
}

export async function reconcileAll(deps: RuntimeDeps, log: Logger) {
  const { db, docker, caddy } = deps;
  const projects = await db.select().from(project);
  const results: Record<string, ReconcileResult | 'error'> = {};
  for (const proj of projects) {
    try {
      results[proj.id] = await reconcileProject(deps, proj, log);
    } catch (error) {
      results[proj.id] = 'error';
      log(
        tr(
          `reconciliación: ${proj.name}: error: ${describeError(error)}`,
          `reconciliation: ${proj.name}: error: ${describeError(error)}`,
        ),
      );
    }
  }

  // BD gestionadas (Fase 7): el contenedor de cada BD lista debe estar en marcha. Con el cerrojo de su
  // proyecto: si hay una operación en curso (copia, restauración...), se salta esta vuelta.
  for (const row of await db.select().from(managedDatabase)) {
    try {
      const run = () =>
        reconcileManagedDb(
          { db, docker, keys: deps.keys, dbConfig: deps.config.db, alerter: deps.alerter },
          row,
          log,
        );
      if (deps.dbLocks) await deps.dbLocks.tryRun(row.projectId, run);
      else await run();
    } catch (error) {
      log(
        tr(
          `reconciliación: BD de ${row.projectId}: error: ${describeError(error)}`,
          `reconciliation: database of ${row.projectId}: error: ${describeError(error)}`,
        ),
      );
    }
  }

  // Rutas externas (después de los proyectos: si un subdominio chocara, gana el proyecto).
  try {
    await reconcileExternalRoutes(deps, log);
  } catch (error) {
    log(
      tr(
        `reconciliación: rutas externas: error: ${describeError(error)}`,
        `reconciliation: external routes: error: ${describeError(error)}`,
      ),
    );
  }

  // Recursos de proyectos que no están en la BD: solo se avisan (nunca se borra un volumen de datos).
  const known = new Set(projects.map((p) => p.id));
  const orphanRoutes = (await caddy.listRoutes())
    .map((route) => projectIdFromRouteId((route as { '@id'?: unknown })['@id']))
    .filter((id): id is string => id !== null && !known.has(id));
  const orphanContainers = (
    await docker.listContainers({ all: true, filters: { label: [`${LABELS.managed}=true`] } })
  ).filter((c) => c.Labels[LABELS.project] && !known.has(c.Labels[LABELS.project]!));
  if (orphanRoutes.length > 0 || orphanContainers.length > 0) {
    log(
      tr(
        `reconciliación: recursos de proyectos inexistentes (no se borran automáticamente): ${orphanRoutes.length} rutas, ${orphanContainers.length} contenedores`,
        `reconciliation: resources of projects that do not exist (not removed automatically): ${orphanRoutes.length} routes, ${orphanContainers.length} containers`,
      ),
    );
  }
  return { results, orphanRoutes, orphanContainers: orphanContainers.length };
}
