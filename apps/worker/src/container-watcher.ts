import { tr } from '@launchpad/shared';
import type Docker from 'dockerode';
import { and, eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { deployment, describeError, managedDatabase, type Db } from '@launchpad/db';
import {
  describeExit,
  managedDbContainerName,
  metricsLastExitKey,
  METRICS_TTL_SECONDS,
  RESTART_LOOP,
  type LastExit,
} from '@launchpad/shared';
import type { Alerter } from './alerts';
import { appContainerName, LABELS } from './docker-resources';

// Vigilante de los contenedores de las apps (Fase 6): escucha `docker events` y avisa de caídas.
//
// - Solo contenedores de app de Launchpad (filtro por etiquetas + nombre esperado según el deploy).
// - **Solo se avisa si ese deploy sigue `running` en la BD.** El worker siempre cambia la BD ANTES de
//   retirar un contenedor (el viejo pasa a `stopped` en el cambio de versión, en un rollback y en
//   «Aplicar»; al parar, la BD es lo primero). Así, los contenedores que retira el propio worker no
//   generan alertas, y un contenedor nuevo que no llega a arrancar (`starting`) tampoco: eso ya es un
//   «deploy fallido».
// - OOM: Docker emite `oom` justo antes de `die`. Se recuerda unos segundos, porque al reiniciar el
//   contenedor State.OOMKilled vuelve a false enseguida y `inspect` llega tarde.
// - Bucle de reinicios: RESTART_LOOP.count caídas en RESTART_LOOP.windowMs. También se alimenta con el
//   RestartCount del muestreo de métricas (por si se perdieron eventos durante una reconexión).

interface DockerEvent {
  Type?: string;
  Action?: string;
  status?: string;
  time?: number;
  Actor?: { ID?: string; Attributes?: Record<string, string> };
}

// Cuenta caídas por contenedor dentro de una ventana deslizante.
export class RestartTracker {
  private readonly dies = new Map<string, number[]>();
  private readonly counts = new Map<string, { ts: number; count: number }[]>();

  constructor(private readonly loop: { count: number; windowMs: number } = RESTART_LOOP) {}

  // Registra una caída y dice si ya es un bucle.
  recordDie(key: string, ts: number): boolean {
    const list = (this.dies.get(key) ?? []).filter((t) => ts - t < this.loop.windowMs);
    list.push(ts);
    this.dies.set(key, list);
    return list.length >= this.loop.count;
  }

  // Con el RestartCount de Docker: ¿ha subido al menos `count` dentro de la ventana?
  recordRestartCount(key: string, count: number, ts: number): boolean {
    const list = (this.counts.get(key) ?? []).filter((p) => ts - p.ts < this.loop.windowMs);
    list.push({ ts, count });
    this.counts.set(key, list);
    return count - list[0]!.count >= this.loop.count;
  }
}

export interface WatcherDeps {
  db: Db;
  docker: Docker;
  redis: Redis;
  alerter: Alerter;
  log: (message: string) => void;
  tracker?: RestartTracker;
  // Límite de memoria configurado (MB), por si el contenedor ya no existe al inspeccionarlo.
  memoryLimitMb?: number;
}

const OOM_MEMORY_MS = 10_000;

export class ContainerWatcher {
  private stream: NodeJS.ReadableStream | null = null;
  private stopped = false;
  private readonly recentOom = new Map<string, number>();
  readonly tracker: RestartTracker;
  // Para los tests: cada evento procesado (o descartado) resuelve aquí.
  onHandled?: (event: DockerEvent, result: string) => void;

  constructor(private readonly deps: WatcherDeps) {
    this.tracker = deps.tracker ?? new RestartTracker();
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  stop(): void {
    this.stopped = true;
    (this.stream as unknown as { destroy?: () => void } | null)?.destroy?.();
    this.stream = null;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    try {
      const stream = (await this.deps.docker.getEvents({
        filters: {
          type: ['container'],
          event: ['die', 'oom', 'health_status'],
          // Apps y (Fase 7) BD gestionadas: el rol se mira al procesar cada evento.
          label: [`${LABELS.managed}=true`],
        },
      })) as NodeJS.ReadableStream;
      this.stream = stream;
      let pending = '';
      stream.on('data', (chunk: Buffer) => {
        pending += chunk.toString('utf8');
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let event: DockerEvent;
          try {
            event = JSON.parse(line) as DockerEvent;
          } catch {
            continue;
          }
          void this.handle(event).catch((error: unknown) =>
            this.deps.log(
              tr(
                `evento de Docker no procesado: ${describeError(error)}`,
                `Docker event not processed: ${describeError(error)}`,
              ),
            ),
          );
        }
      });
      const reconnect = () => {
        if (this.stream !== stream) return;
        this.stream = null;
        if (!this.stopped) setTimeout(() => void this.connect(), 2000);
      };
      stream.on('end', reconnect);
      stream.on('error', reconnect);
    } catch (error) {
      this.deps.log(
        tr(
          `no se pudo escuchar los eventos de Docker: ${describeError(error)}; reintento en 5 s`,
          `could not listen to Docker events: ${describeError(error)}; retrying in 5 s`,
        ),
      );
      if (!this.stopped) setTimeout(() => void this.connect(), 5000);
    }
  }

  // Público para los tests (también se puede llamar con eventos construidos a mano).
  async handle(event: DockerEvent): Promise<string> {
    const result = await this.process(event);
    this.onHandled?.(event, result);
    return result;
  }

  private async process(event: DockerEvent): Promise<string> {
    const attrs = event.Actor?.Attributes ?? {};
    const action = event.Action ?? event.status ?? '';
    if (attrs[LABELS.role] === 'db') return this.processDb(attrs, action);
    if (attrs[LABELS.role] !== 'app') return 'ignored:role';
    const deploymentId = attrs[LABELS.deployment];
    const projectId = attrs[LABELS.project];
    if (!deploymentId || !projectId) return 'ignored:labels';
    // El nombre debe ser exactamente el que Launchpad da a ese deploy (etiquetas copiadas no bastan).
    if (attrs.name !== appContainerName(deploymentId)) return 'ignored:name';
    const now = (event.time ?? Math.floor(Date.now() / 1000)) * 1000;

    if (action === 'oom') {
      this.recentOom.set(deploymentId, now);
      return 'oom-recorded';
    }

    const [dep] = await this.deps.db
      .select({ status: deployment.status })
      .from(deployment)
      .where(and(eq(deployment.id, deploymentId), eq(deployment.projectId, projectId)));
    // Retirado por el worker (deploy, rollback, «Aplicar», parar), arranque fallido o proyecto borrado.
    if (dep?.status !== 'running') return 'ignored:not-running';

    if (action.startsWith('health_status')) {
      if (!action.includes('unhealthy')) return 'ignored:healthy';
      await this.deps.alerter.notify({
        projectId,
        kind: 'container_down',
        deploymentId,
        message: tr(
          'La app no responde a su healthcheck (unhealthy)',
          'The app is not answering its healthcheck (unhealthy)',
        ),
      });
      return 'alert:unhealthy';
    }

    if (action !== 'die') return 'ignored:action';
    const exit = await this.lastExit(deploymentId, attrs, now);
    await this.deps.redis.set(
      metricsLastExitKey(projectId),
      JSON.stringify(exit),
      'EX',
      METRICS_TTL_SECONDS,
    );
    const description = describeExit(exit);
    const loop = this.tracker.recordDie(deploymentId, now);
    await this.deps.alerter.notify({
      projectId,
      kind: 'container_down',
      deploymentId,
      message: `${description}.`,
    });
    if (loop) {
      await this.deps.alerter.notify({
        projectId,
        kind: 'restart_loop',
        deploymentId,
        message: tr(
          `${RESTART_LOOP.count} o más caídas en ${RESTART_LOOP.windowMs / 60000} min. Última: ${description}.`,
          `${RESTART_LOOP.count} or more crashes in ${RESTART_LOOP.windowMs / 60000} min. Last: ${description}.`,
        ),
      });
    }
    return exit.oomKilled ? 'alert:oom' : 'alert:die';
  }

  // BD gestionada (Fase 7): se avisa si cae o deja de estar sana, solo si la BD está `ready` y sin operación
  // en curso (una actualización o un borrado retiran el contenedor a propósito).
  private async processDb(attrs: Record<string, string>, action: string): Promise<string> {
    const projectId = attrs[LABELS.project];
    if (!projectId) return 'ignored:labels';
    if (attrs.name !== managedDbContainerName(projectId)) return 'ignored:name';
    if (action === 'oom') return 'ignored:db-oom';
    const [row] = await this.deps.db
      .select({ status: managedDatabase.status, operation: managedDatabase.operation })
      .from(managedDatabase)
      .where(eq(managedDatabase.projectId, projectId));
    if (row?.status !== 'ready' || row.operation !== null) return 'ignored:db-not-ready';
    if (action.startsWith('health_status')) {
      if (!action.includes('unhealthy')) return 'ignored:healthy';
      await this.deps.alerter.notify({
        projectId,
        kind: 'db_down',
        message: tr(
          'La base de datos no responde a su healthcheck (unhealthy)',
          'The database is not answering its healthcheck (unhealthy)',
        ),
      });
      return 'alert:db-unhealthy';
    }
    if (action !== 'die') return 'ignored:action';
    const exitCode = attrs.exitCode !== undefined ? Number(attrs.exitCode) : null;
    await this.deps.alerter.notify({
      projectId,
      kind: 'db_down',
      message: tr(
        `La base de datos se ha detenido (código ${exitCode ?? 'desconocido'}). Docker la reinicia sola; si se repite, revisa sus logs.`,
        `The database has stopped (code ${exitCode ?? 'desconocido'}). Docker restarts it on its own; if it keeps happening, check its logs.`,
      ),
    });
    return 'alert:db-die';
  }

  private async lastExit(
    deploymentId: string,
    attrs: Record<string, string>,
    now: number,
  ): Promise<LastExit> {
    const exitCode = attrs.exitCode !== undefined ? Number(attrs.exitCode) : null;
    let oomKilled = now - (this.recentOom.get(deploymentId) ?? 0) < OOM_MEMORY_MS;
    let memoryLimitMb = this.deps.memoryLimitMb ?? null;
    const info = await this.deps.docker
      .getContainer(appContainerName(deploymentId))
      .inspect()
      .catch(() => null);
    if (info) {
      oomKilled ||= info.State.OOMKilled === true;
      if (info.HostConfig.Memory) memoryLimitMb = Math.round(info.HostConfig.Memory / 1024 / 1024);
    }
    return { ts: now, deploymentId, exitCode, oomKilled, memoryLimitMb };
  }

  // Respaldo de la detección de bucles con el RestartCount del muestreo de métricas.
  async observeRestartCount(projectId: string, deploymentId: string, count: number, ts: number) {
    if (!this.tracker.recordRestartCount(deploymentId, count, ts)) return;
    await this.deps.alerter.notify({
      projectId,
      kind: 'restart_loop',
      deploymentId,
      message: tr(
        `${RESTART_LOOP.count} o más reinicios en ${RESTART_LOOP.windowMs / 60000} min (RestartCount ${count}).`,
        `${RESTART_LOOP.count} or more restarts in ${RESTART_LOOP.windowMs / 60000} min (RestartCount ${count}).`,
      ),
    });
  }
}
