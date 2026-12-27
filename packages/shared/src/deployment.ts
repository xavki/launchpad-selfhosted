import { tr } from './i18n';
import { z } from 'zod';
import type { DeployStrategy, ProjectType } from './project';

// Estados de un deploy:
//   queued → building → starting → running → stopped, o failed en cualquier punto.
// - `built`: imagen construida pero no ejecutada. Desde la Fase 3 el pipeline pasa directamente de
//   `building` a `starting`; `built` queda para los deploys de la Fase 2 (nunca se ejecutaron).
// - `starting`: el contenedor nuevo arranca y se espera a su healthcheck; la versión anterior sigue
//   sirviendo hasta que el nuevo está sano.
// - `stopped`: estuvo en marcha y ya no (la sustituyó otra versión o se paró el proyecto).
// El orden respeta el enum original (los valores nuevos van al final).
export const DEPLOYMENT_STATUSES = [
  'queued',
  'building',
  'built',
  'failed',
  'starting',
  'running',
  'stopped',
  // Fase 6: push que el worker descartó a propósito (proyecto parado o deploy automático pausado). No es
  // un fallo y no genera alerta. Es un estado final, como failed.
  'discarded',
] as const;
export type DeploymentStatus = (typeof DEPLOYMENT_STATUSES)[number];

// Estados "activos": como mucho puede haber uno por proyecto (lo garantiza un índice único parcial).
// `starting` cuenta como activo: mientras arranca una versión no puede empezar otro deploy.
export const ACTIVE_DEPLOYMENT_STATUSES = [
  'queued',
  'building',
  'starting',
] as const satisfies readonly DeploymentStatus[];

export function isActiveStatus(status: DeploymentStatus): boolean {
  return (ACTIVE_DEPLOYMENT_STATUSES as readonly string[]).includes(status);
}

// El pipeline del deploy ya terminó: su log no va a crecer más.
export function isFinishedStatus(status: DeploymentStatus): boolean {
  return !isActiveStatus(status);
}

// Cómo se comprobó que el contenedor estaba listo antes de enviarle tráfico:
// - generated: imagen generada por Launchpad → HEALTHCHECK HTTP obligatorio (wget a healthcheckPath,
//   exige 2xx/3xx). Es una comprobación de DISPONIBILIDAD.
// - image: Dockerfile propio con su propio HEALTHCHECK → se respeta el del repo.
// - http-probe: Dockerfile propio sin HEALTHCHECK → Launchpad hace una petición HTTP desde la red del
//   proyecto y acepta cualquier respuesta HTTP. Comprueba DISPONIBILIDAD (el servidor contesta).
// - liveness: solo se comprobó que el proceso sigue vivo sin reiniciarse (SUPERVIVENCIA, no
//   disponibilidad). Solo se usa si la sonda HTTP no se puede ejecutar; el log lo avisa.
export const HEALTH_CHECK_KINDS = ['generated', 'image', 'http-probe', 'liveness'] as const;
export type HealthCheckKind = (typeof HEALTH_CHECK_KINDS)[number];

// Qué originó el deploy: el botón del panel, un push a GitHub, un rollback a una versión anterior o
// «Aplicar variables» (Fase 5: la misma imagen en marcha con las variables runtime actuales).
export const DEPLOYMENT_TRIGGERS = ['manual', 'webhook', 'rollback', 'env'] as const;
export type DeploymentTrigger = (typeof DEPLOYMENT_TRIGGERS)[number];

// Resultado del release command de un deploy (Fase 9). null en el deploy = no se ejecutó ninguno.
export const RELEASE_STATUSES = ['succeeded', 'failed', 'timeout'] as const;
export type ReleaseStatus = (typeof RELEASE_STATUSES)[number];

export const deploymentIdSchema = z.uuid({
  error: () => tr('Id de deploy inválido', 'Invalid deploy id'),
});

// Forma pública de un deploy (sin el log completo, que puede ocupar megas y va por su propio endpoint).
export interface Deployment {
  id: string;
  projectId: string;
  status: DeploymentStatus;
  trigger: DeploymentTrigger;
  branch: string;
  commitSha: string | null;
  commitMessage: string | null;
  imageTag: string | null;
  // Cuándo borró la limpieza la imagen de esta versión (null = sigue en Docker). Sin imagen no hay rollback.
  imageRemovedAt: string | null;
  // Puerto con el que se construyó la imagen (PORT queda fijado en ella). Se copia del proyecto al
  // crear el deploy: cambiar el puerto del proyecto afecta al siguiente deploy, no a los anteriores.
  port: number;
  // Tipo detectado y ruta del healthcheck de ESTA versión: el rollback usa los de la versión de origen,
  // no los actuales del proyecto (que pueden haber cambiado desde entonces).
  type: ProjectType | null;
  healthcheckPath: string | null;
  // Fase 9: etapa del Dockerfile con la que se construyó la imagen (null = la última).
  buildTarget: string | null;
  // Fase 9: release command de este deploy (antes de cambiar el tráfico). Etapa de la imagen de release
  // (null = la imagen de la app), argumentos (null = el CMD de la imagen) y resultado. Todo null si no se
  // ejecutó (proyecto sin release, rollback o «Aplicar variables»).
  releaseTarget: string | null;
  releaseCommand: string[] | null;
  releaseStatus: ReleaseStatus | null;
  releaseExitCode: number | null;
  releaseDurationMs: number | null;
  // Fase 9: límites y estrategia con los que arrancó esta versión (y la versión de esa configuración).
  cpus: number | null;
  memoryMb: number | null;
  deployStrategy: DeployStrategy | null;
  runtimeConfigVersion: number | null;
  // Rollback / «Aplicar variables»: versión cuya imagen se vuelve a ejecutar.
  sourceDeploymentId: string | null;
  // Versión de las variables (Fase 5) con la que arrancó (runtime) o se construyó (build) esta versión.
  // Se comparan con las del proyecto para saber si hay cambios sin aplicar. Sin valores, solo contadores.
  envRuntimeVersion: number | null;
  envBuildVersion: number | null;
  // Webhook: SHA que anunciaba el push. Se construye el HEAD de la rama en el momento del build
  // (commitSha), nunca este SHA: así reenviar un push antiguo no puede bajar de versión.
  webhookAfterSha: string | null;
  healthCheck: HealthCheckKind | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  runningAt: string | null;
  stoppedAt: string | null;
}

// ── Contrato entre API y worker ─────────────────────────────────────────────

// Cola de BullMQ. Los jobs solo llevan ids: la fila de Postgres es la fuente de verdad.
// Todas las operaciones (deploy, parar, arrancar, limpiar, sincronizar) van por la MISMA cola con
// concurrencia 1: el worker es el único que toca Docker y Caddy, y nunca hace dos cosas a la vez.
export const BUILD_QUEUE = 'builds';
export const PROJECT_OPERATIONS = ['stop', 'start', 'cleanup', 'sync'] as const;
export type ProjectOperation = (typeof PROJECT_OPERATIONS)[number];
export type JobData =
  | { kind: 'deploy'; deploymentId: string }
  | { kind: ProjectOperation; projectId: string }
  // Fase 7: al limpiar un proyecto borrado con BD gestionada, ¿copia final antes de borrar su volumen?
  | { kind: 'cleanup'; projectId: string; finalBackup?: boolean; projectName?: string }
  // Fase 6: enviar una alerta de prueba a Discord (la URL solo la tiene el worker).
  | { kind: 'alert-test' }
  // Rutas externas: aplicar la BD a Caddy y Docker (lo mismo que hace la reconciliación periódica, ya).
  | { kind: 'external-routes' };

export const jobDataSchema = z.union([
  z.object({ kind: z.literal('deploy'), deploymentId: z.uuid() }),
  // Antes que la genérica: z.object descarta las claves que no conoce.
  z.object({
    kind: z.literal('cleanup'),
    projectId: z.uuid(),
    finalBackup: z.boolean().optional(),
    projectName: z.string().max(63).optional(),
  }),
  z.object({ kind: z.enum(PROJECT_OPERATIONS), projectId: z.uuid() }),
  z.object({ kind: z.literal('alert-test') }),
  z.object({ kind: z.literal('external-routes') }),
  // Jobs encolados por la versión de la Fase 2 (sin `kind`): son deploys.
  z.object({ deploymentId: z.uuid() }).transform((value) => ({
    kind: 'deploy' as const,
    deploymentId: value.deploymentId,
  })),
]);

// Redis Stream con las líneas del log de un deploy. El worker escribe y la API lo retransmite por SSE.
export function deploymentLogStreamKey(deploymentId: string): string {
  return `deploy:${deploymentId}:log`;
}

// El stream caduca una hora después del último uso: para entonces el log completo ya está en Postgres.
export const LOG_STREAM_TTL_SECONDS = 60 * 60;

// Entradas del stream: una línea de log, o la marca final con el estado en que terminó el deploy.
export type LogStreamEntry =
  { type: 'line'; line: string } | { type: 'end'; status: DeploymentStatus };

// Un Redis Stream guarda cada entrada como una lista plana [campo, valor, campo, valor...].
export function logEntryToFields(entry: LogStreamEntry): string[] {
  return entry.type === 'line'
    ? ['type', 'line', 'line', entry.line]
    : ['type', 'end', 'status', entry.status];
}

export function logEntryFromFields(fields: string[]): LogStreamEntry | null {
  const map = new Map<string, string>();
  for (let i = 0; i + 1 < fields.length; i += 2) map.set(fields[i]!, fields[i + 1]!);
  const type = map.get('type');
  if (type === 'line') return { type: 'line', line: map.get('line') ?? '' };
  const status = map.get('status');
  if (type === 'end' && (DEPLOYMENT_STATUSES as readonly string[]).includes(status ?? '')) {
    return { type: 'end', status: status as DeploymentStatus };
  }
  return null;
}

// Tag de imagen: se usa el id del proyecto (no el nombre) para que renombrarlo no afecte a sus imágenes.
export function imageTagFor(projectId: string, deploymentId: string): string {
  return `launchpad/${projectId}:${deploymentId}`;
}

// Imagen de release (Fase 9): misma versión, otra etapa del Dockerfile (por ejemplo, la del migrador).
export function releaseImageTagFor(projectId: string, deploymentId: string): string {
  return `${imageTagFor(projectId, deploymentId)}-release`;
}

// ¿Se ejecutó algún release (migraciones) DESPUÉS de una versión? Si es así, volver a ella deja la BD con un
// esquema más nuevo que su código: el rollback no deshace migraciones. Lo usan la API y el panel.
export function releasesAfter(
  history: readonly Pick<Deployment, 'createdAt' | 'releaseStatus'>[],
  source: Pick<Deployment, 'createdAt'>,
): number {
  return history.filter(
    (dep) => dep.releaseStatus === 'succeeded' && dep.createdAt > source.createdAt,
  ).length;
}

// Respuesta del rollback: el deploy creado y si hubo releases después de la versión de destino.
export type RollbackResponse = Deployment & { schemaWarning: boolean };
