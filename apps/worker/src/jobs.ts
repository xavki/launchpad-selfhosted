import { tr } from '@launchpad/shared';
import { eq } from 'drizzle-orm';
import { project } from '@launchpad/db';
import { jobDataSchema } from '@launchpad/shared';
import { deployment } from '@launchpad/db';
import { processDeployment, type PipelineDeps } from './pipeline';
import { consumeRedeploy } from './redeploy';
import { reconcileExternalRoutes } from './external-routes';
import { reconcileProject } from './reconcile';
import { cleanupProject, RuntimeError, startProject, stopProject } from './runtime';
import type { WorkerEnv } from './env';
import type { RuntimeConfig } from './runtime';

// Despacho de los jobs de la cola. Todas las operaciones son IDEMPOTENTES: un job duplicado (o
// reintentado tras una caída) no rompe nada. Deploy: el paso queued → building es condicional.
// Parar/arrancar: comprueban el estado antes de actuar. Limpiar: borra solo lo que exista.

export function runtimeConfigFromEnv(env: WorkerEnv): RuntimeConfig {
  return {
    baseDomain: env.BASE_DOMAIN,
    reservedSubdomains: env.RESERVED_SUBDOMAINS,
    caddyContainer: env.CADDY_CONTAINER,
    limits: { cpus: env.APP_CPUS, memoryMb: env.APP_MEMORY_MB, pidsLimit: env.APP_PIDS_LIMIT },
    maxLimits: { cpus: env.APP_MAX_CPUS, memoryMb: env.APP_MAX_MEMORY_MB },
    subnetPool: env.APP_SUBNET_POOL,
    externalSubnetPool: env.EXTERNAL_SUBNET_POOL,
    healthTimeoutSeconds: env.HEALTH_TIMEOUT_SECONDS,
    livenessSeconds: env.LIVENESS_SECONDS,
    drainSeconds: env.DRAIN_SECONDS,
    probeImage: env.PROBE_IMAGE,
    db: {
      subnetPool: env.DB_SUBNET_POOL,
      cpus: env.DB_CPUS,
      memoryMb: env.DB_MEMORY_MB,
      pidsLimit: env.DB_PIDS_LIMIT,
    },
    backup: { backupsDir: env.BACKUPS_DIR, importsDir: env.IMPORTS_DIR },
  };
}

export async function handleJob(
  deps: PipelineDeps,
  raw: unknown,
  log: (message: string) => void,
): Promise<string> {
  const parsed = jobDataSchema.safeParse(raw);
  if (!parsed.success) {
    log(tr('job con datos inválidos: se descarta', 'job with invalid data: discarded'));
    return 'invalid';
  }
  const job = parsed.data;
  if (job.kind === 'deploy') {
    const result = await processDeployment(deps, job.deploymentId);
    // ¿Llegó un push mientras tanto? Se despliega una vez más (agrupando todos los pendientes).
    if (result !== 'skipped' && deps.enqueue) {
      const [row] = await deps.db
        .select({ projectId: deployment.projectId })
        .from(deployment)
        .where(eq(deployment.id, job.deploymentId));
      if (row) await consumeRedeploy({ db: deps.db, enqueue: deps.enqueue }, row.projectId, log);
    }
    return result;
  }
  if (job.kind === 'alert-test') {
    // «Enviar prueba» del panel: la URL de Discord solo la tiene el worker.
    if (!deps.alerter) return tr('alert-test: sin notificador', 'alert-test: no notifier');
    return `alert-test: ${await deps.alerter.notify({
      projectId: null,
      kind: 'test',
      message: tr(
        'Alerta de prueba enviada desde el panel. Si la ves en Discord, las alertas funcionan.',
        'Test alert sent from the dashboard. If you see it in Discord, alerts are working.',
      ),
    })}`;
  }

  if (job.kind === 'external-routes') {
    const r = await reconcileExternalRoutes(deps, log);
    return tr(
      `external-routes: ${r.applied} aplicadas, ${r.errors} con problemas`,
      `external-routes: ${r.applied} applied, ${r.errors} with problems`,
    );
  }

  const { projectId } = job;
  try {
    switch (job.kind) {
      case 'stop':
        return await stopProject(deps, projectId);
      case 'start': {
        // El arranque se registra en el log del worker y en el propio deploy (error, si falla).
        const sink = new ConsoleLog(log);
        return await startProject(deps, projectId, sink);
      }
      case 'cleanup': {
        const result = await cleanupProject(deps, projectId, {
          finalBackup: job.kind === 'cleanup' && 'finalBackup' in job ? job.finalBackup : false,
          projectName: 'projectName' in job ? job.projectName : undefined,
        });
        return tr(
          `cleanup ruta=${result.route} contenedores=${result.containers} red=${result.network} bd=${result.database}`,
          `cleanup route=${result.route} containers=${result.containers} network=${result.network} db=${result.database}`,
        );
      }
      case 'sync': {
        const [proj] = await deps.db.select().from(project).where(eq(project.id, projectId));
        return proj ? await reconcileProject(deps, proj, log) : 'missing';
      }
    }
  } catch (error) {
    if (error instanceof RuntimeError) {
      log(`${job.kind} ${projectId}: ${error.message}`);
      return `failed: ${error.message}`;
    }
    throw error;
  }
}

class ConsoleLog {
  constructor(private readonly log: (message: string) => void) {}
  info(message: string) {
    this.log(`==> ${message}`);
  }
  line(raw: string) {
    this.log(raw);
  }
}
