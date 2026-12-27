import { tr } from './i18n';

// Monitorización (Fase 6): métricas por contenedor, logs de la app en vivo y alertas a Discord.
//
// Solo el worker habla con Docker. Escribe métricas y logs en Redis; la API los lee de ahí y los
// retransmite (JSON o SSE). Nada de esto va a Postgres salvo el historial de alertas.

// ── Métricas ──────────────────────────────────────────────────────────────────

export const METRICS_INTERVAL_SECONDS = 10;
// Una hora de muestras (360 × 10 s) por proyecto.
export const METRICS_SERIES_POINTS = 360;
export const METRICS_TTL_SECONDS = 2 * 60 * 60;

export function metricsLatestKey(projectId: string): string {
  return `metrics:${projectId}:latest`;
}

export function metricsSeriesKey(projectId: string): string {
  return `metrics:${projectId}:series`;
}

export type ContainerHealth = 'healthy' | 'unhealthy' | 'starting' | 'none';

export interface MetricSample {
  ts: number; // ms
  deploymentId: string;
  cpuPercent: number; // 100 = un núcleo entero
  memoryBytes: number;
  memoryLimitBytes: number;
  networkRxBytes: number;
  networkTxBytes: number;
  restartCount: number;
  health: ContainerHealth;
  // false = el contenedor de la versión en marcha está parado (caído o reiniciándose): el resto de valores
  // son 0 y el panel no debe mostrar la salud anterior.
  containerRunning: boolean;
}

// Última caída inesperada del contenedor en marcha, la guarda el vigilante de eventos de Docker. Tras un
// reinicio, Docker borra State.OOMKilled enseguida: por eso no se saca de la muestra periódica.
export interface LastExit {
  ts: number;
  deploymentId: string;
  exitCode: number | null;
  oomKilled: boolean;
  memoryLimitMb: number | null;
}

export function metricsLastExitKey(projectId: string): string {
  return `metrics:${projectId}:last-exit`;
}

// Texto para el panel y para las alertas: si fue por falta de memoria se dice claramente.
export function describeExit(
  exit: Pick<LastExit, 'exitCode' | 'oomKilled' | 'memoryLimitMb'>,
): string {
  if (exit.oomKilled) {
    return exit.memoryLimitMb
      ? tr(
          `Sin memoria: superó su límite de ${exit.memoryLimitMb} MB y Docker lo mató (OOM)`,
          `Out of memory: it exceeded its ${exit.memoryLimitMb} MB limit and Docker killed it (OOM)`,
        )
      : tr(
          'Sin memoria: superó su límite y Docker lo mató (OOM)',
          'Out of memory: it exceeded its limit and Docker killed it (OOM)',
        );
  }
  return exit.exitCode === null
    ? tr('El contenedor se detuvo', 'The container stopped')
    : tr(
        `El contenedor terminó con código ${exit.exitCode}`,
        `The container exited with code ${exit.exitCode}`,
      );
}

export interface MetricsResponse {
  running: boolean;
  latest: MetricSample | null;
  lastExit: LastExit | null;
  series: Pick<MetricSample, 'ts' | 'cpuPercent' | 'memoryBytes'>[];
}

// Forma mínima de lo que devuelve `docker stats --no-stream` (GET /containers/:id/stats?stream=false).
export interface DockerStatsLike {
  cpu_stats?: {
    cpu_usage?: { total_usage?: number; percpu_usage?: number[] };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
  memory_stats?: { usage?: number; limit?: number; stats?: Record<string, number> };
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
}

// CPU % como lo calcula el propio `docker stats`: diferencia de uso del contenedor entre la muestra
// actual y la anterior (precpu), dividida entre la del sistema, por el número de CPU. 100 % = un núcleo.
// En la primera muestra de un contenedor recién arrancado no hay muestra anterior: 0.
export function cpuPercent(stats: DockerStatsLike): number {
  const total = stats.cpu_stats?.cpu_usage?.total_usage ?? 0;
  const prevTotal = stats.precpu_stats?.cpu_usage?.total_usage ?? 0;
  const system = stats.cpu_stats?.system_cpu_usage ?? 0;
  const prevSystem = stats.precpu_stats?.system_cpu_usage ?? 0;
  const cpus =
    stats.cpu_stats?.online_cpus || stats.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;
  const cpuDelta = total - prevTotal;
  const systemDelta = system - prevSystem;
  if (prevSystem === 0 || systemDelta <= 0 || cpuDelta < 0) return 0;
  return Math.round((cpuDelta / systemDelta) * cpus * 100 * 10) / 10;
}

// Memoria usada como en `docker stats`: el uso total menos la caché de ficheros (inactive_file en
// cgroup v2, cache en v1), que el kernel puede liberar.
export function memoryUsage(stats: DockerStatsLike): number {
  const usage = stats.memory_stats?.usage ?? 0;
  const s = stats.memory_stats?.stats ?? {};
  const cache = s.inactive_file ?? s.total_inactive_file ?? s.cache ?? 0;
  return Math.max(0, usage - cache);
}

export function networkTotals(stats: DockerStatsLike): { rx: number; tx: number } {
  let rx = 0;
  let tx = 0;
  for (const n of Object.values(stats.networks ?? {})) {
    rx += n.rx_bytes ?? 0;
    tx += n.tx_bytes ?? 0;
  }
  return { rx, tx };
}

// ── Logs de la app en vivo ──────────────────────────────────────────────────────

// La API marca "alguien está mirando" con una clave que caduca; mientras el visor sigue abierto la
// renueva. El worker sigue el log del contenedor solo mientras exista la clave.
export const APP_LOG_INTEREST_TTL_SECONDS = 30;
export const APP_LOG_TAIL_LINES = 200;
// Tope del stream y de líneas por segundo por contenedor: una app muy habladora no puede llenar Redis.
export const APP_LOG_STREAM_MAXLEN = 2000;
export const APP_LOG_MAX_LINES_PER_SECOND = 100;
export const APP_LOG_TTL_SECONDS = 60 * 60;

export function appLogInterestKey(deploymentId: string): string {
  return `app-logs:want:${deploymentId}`;
}

export const APP_LOG_INTEREST_PATTERN = 'app-logs:want:*';

export function appLogStreamKey(deploymentId: string): string {
  return `app:${deploymentId}:log`;
}

// ── Alertas ─────────────────────────────────────────────────────────────────────

export const ALERT_KINDS = [
  'deploy_failed',
  'container_down',
  'restart_loop',
  'test',
  // Fase 7: BD gestionada caída y copia de seguridad fallida.
  'db_down',
  'backup_failed',
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

// Bucle de reinicios: tantos reinicios en esa ventana.
export const RESTART_LOOP = { count: 3, windowMs: 10 * 60 * 1000 } as const;
// Espera mínima entre dos avisos del mismo tipo para el mismo proyecto.
export const ALERT_COOLDOWN_MS = 15 * 60 * 1000;
export const ALERT_RETENTION_DAYS = 30;

// El worker publica aquí si tiene DISCORD_WEBHOOK_URL (sin la URL, que es un secreto).
export const DISCORD_STATUS_KEY = 'alerts:discord-configured';

export interface AlertInfo {
  id: string;
  projectId: string | null;
  projectName: string | null;
  kind: AlertKind;
  deploymentId: string | null;
  message: string;
  delivered: boolean;
  createdAt: string;
}

export interface AlertsStatus {
  discordConfigured: boolean;
}

// URL de webhook de Discord. Solo HTTPS y solo los dominios de Discord (estable, PTB y Canary, y el
// antiguo discordapp.com): el worker hace una petición a esta URL, así que aceptar cualquier dominio
// permitiría usarlo para llegar a servicios internos (SSRF).
const DISCORD_HOSTS = new Set([
  'discord.com',
  'ptb.discord.com',
  'canary.discord.com',
  'discordapp.com',
]);

export function isDiscordWebhookUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    DISCORD_HOSTS.has(url.hostname) &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    /^\/api\/webhooks\/\d{1,25}\/[A-Za-z0-9_-]{20,200}\/?$/.test(url.pathname)
  );
}
