import type { Deployment, DeployStrategy } from '@launchpad/shared';

// Formato de fechas, duraciones y cantidades del panel: en español y en la zona horaria del navegador.

const dateFormat = new Intl.DateTimeFormat('es-ES', { dateStyle: 'medium', timeStyle: 'short' });
const timeFormat = new Intl.DateTimeFormat('es-ES', { timeStyle: 'medium' });
const numberFormat = new Intl.NumberFormat('es-ES', { maximumFractionDigits: 1 });

export function formatDate(iso: string): string {
  return dateFormat.format(new Date(iso));
}

export function formatTime(ms: number): string {
  return timeFormat.format(ms);
}

// Tiempo transcurrido, en la unidad más grande que toque: «12 s», «5 min», «3 h».
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min`;
  return `${Math.floor(seconds / 3600)} h`;
}

export function formatNumber(value: number): string {
  return numberFormat.format(value);
}

export function formatPercent(value: number): string {
  return `${formatNumber(value)} %`;
}

export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (value >= 1024 ** 3) return `${formatNumber(value / 1024 ** 3)} GB`;
  if (value >= 1024 ** 2) return `${formatNumber(value / 1024 ** 2)} MB`;
  return `${Math.round(value / 1024)} KB`;
}

export function formatDuration(startIso: string | null, endIso: string | null): string | null {
  if (!startIso || !endIso) return null;
  const seconds = Math.max(0, Math.round((Date.parse(endIso) - Date.parse(startIso)) / 1000));
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

// Estrategia de cambio de versión y resultado del release command.
export const STRATEGY_LABELS: Record<DeployStrategy, string> = {
  'zero-downtime': 'Sin corte (zero-downtime)',
  recreate: 'Recrear (corte breve)',
};

export function releaseSummary(
  d: Pick<Deployment, 'releaseStatus' | 'releaseExitCode' | 'releaseDurationMs'>,
): string {
  const seconds =
    d.releaseDurationMs !== null ? ` en ${formatNumber(d.releaseDurationMs / 1000)} s` : '';
  if (d.releaseStatus === 'succeeded') return `correcto${seconds}`;
  if (d.releaseStatus === 'failed') return `falló (código ${d.releaseExitCode})${seconds}`;
  if (d.releaseStatus === 'timeout') return 'superó el tiempo máximo';
  return 'pendiente';
}
