import { tr } from '@launchpad/shared';
import type { Deployment, DeployStrategy } from '@launchpad/shared';

// Formato de fechas, duraciones y cantidades del panel: en español y en la zona horaria del navegador.

const locale = tr('es-ES', 'en-GB');

const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' });
const timeFormat = new Intl.DateTimeFormat(locale, { timeStyle: 'medium' });
const numberFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });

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
  'zero-downtime': tr('Sin corte (zero-downtime)', 'No downtime (zero-downtime)'),
  recreate: tr('Recrear (corte breve)', 'Recreate (short downtime)'),
};

export function releaseSummary(
  d: Pick<Deployment, 'releaseStatus' | 'releaseExitCode' | 'releaseDurationMs'>,
): string {
  const seconds =
    d.releaseDurationMs !== null
      ? tr(
          ` en ${formatNumber(d.releaseDurationMs / 1000)} s`,
          ` in ${formatNumber(d.releaseDurationMs / 1000)} s`,
        )
      : '';
  if (d.releaseStatus === 'succeeded') return `correcto${seconds}`;
  if (d.releaseStatus === 'failed')
    return tr(
      `falló (código ${d.releaseExitCode})${seconds}`,
      `failed (code ${d.releaseExitCode})${seconds}`,
    );
  if (d.releaseStatus === 'timeout')
    return tr('superó el tiempo máximo', 'exceeded the time limit');
  return tr('pendiente', 'pending');
}
