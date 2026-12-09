import type { Deployment, DeployStrategy } from '@launchpad/shared';

// Formato de fechas y duraciones para el panel (en el idioma y zona horaria del navegador).

const dateFormat = new Intl.DateTimeFormat('es-ES', { dateStyle: 'medium', timeStyle: 'short' });

export function formatDate(iso: string): string {
  return dateFormat.format(new Date(iso));
}

export function formatDuration(startIso: string | null, endIso: string | null): string | null {
  if (!startIso || !endIso) return null;
  const seconds = Math.max(0, Math.round((Date.parse(endIso) - Date.parse(startIso)) / 1000));
  if (seconds < 60) return `${seconds} s`;
  return `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

// Fase 9: estrategia de cambio de versión y resultado del release command.
export const STRATEGY_LABELS: Record<DeployStrategy, string> = {
  'zero-downtime': 'Sin corte (zero-downtime)',
  recreate: 'Recrear (corte breve)',
};

export function releaseSummary(
  d: Pick<Deployment, 'releaseStatus' | 'releaseExitCode' | 'releaseDurationMs'>,
): string {
  const seconds =
    d.releaseDurationMs !== null ? ` en ${(d.releaseDurationMs / 1000).toFixed(1)} s` : '';
  if (d.releaseStatus === 'succeeded') return `correcto${seconds}`;
  if (d.releaseStatus === 'failed') return `falló (código ${d.releaseExitCode})${seconds}`;
  if (d.releaseStatus === 'timeout') return 'superó el tiempo máximo';
  return 'pendiente';
}
