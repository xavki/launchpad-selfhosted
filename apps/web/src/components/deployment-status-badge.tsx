import { tr } from '@launchpad/shared';
import { CheckCircle2, CircleStop, Clock, Loader2, MinusCircle, Play, XCircle } from 'lucide-react';
import type { DeploymentStatus, HealthCheckKind, ProjectRuntime } from '@launchpad/shared';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

const STATUS: Record<DeploymentStatus, { label: string; className: string; icon: typeof Clock }> = {
  queued: {
    label: tr('En cola', 'Queued'),
    className: 'bg-secondary text-secondary-foreground',
    icon: Clock,
  },
  building: {
    label: tr('Construyendo', 'Building'),
    className: 'bg-blue-500/15 text-blue-700 dark:text-blue-300',
    icon: Loader2,
  },
  // Solo deploys antiguos: imagen construida que nunca llegó a ejecutarse.
  built: {
    label: tr('Construido', 'Built'),
    className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    icon: CheckCircle2,
  },
  starting: {
    label: tr('Arrancando', 'Starting'),
    className: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
    icon: Loader2,
  },
  running: {
    label: tr('En marcha', 'Running'),
    className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    icon: Play,
  },
  stopped: {
    label: tr('Detenido', 'Stopped'),
    className: 'bg-secondary text-muted-foreground',
    icon: CircleStop,
  },
  failed: {
    label: tr('Fallido', 'Failed'),
    className: 'bg-destructive/15 text-red-700 dark:text-destructive',
    icon: XCircle,
  },
  // Push descartado a propósito (proyecto parado o deploy automático pausado): no es un fallo.
  discarded: {
    label: tr('Descartado', 'Discarded'),
    className: 'bg-secondary text-muted-foreground',
    icon: MinusCircle,
  },
};

export function DeploymentStatusBadge({ status }: { status: DeploymentStatus }) {
  const { label, className, icon: Icon } = STATUS[status];
  return (
    <Badge variant="secondary" className={className}>
      <Icon className={cn((status === 'building' || status === 'starting') && 'animate-spin')} />
      {label}
    </Badge>
  );
}

const RUNTIME: Record<ProjectRuntime, { label: string; className: string }> = {
  running: {
    label: tr('En marcha', 'Running'),
    className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  },
  stopped: { label: tr('Detenido', 'Stopped'), className: 'bg-secondary text-muted-foreground' },
  none: {
    label: tr('Sin desplegar', 'Not deployed'),
    className: 'bg-secondary text-muted-foreground',
  },
};

export function RuntimeBadge({ runtime }: { runtime: ProjectRuntime }) {
  const { label, className } = RUNTIME[runtime];
  return (
    <Badge variant="secondary" className={className}>
      {label}
    </Badge>
  );
}

// Qué se comprobó antes de enviar tráfico a la versión. Distingue disponibilidad de supervivencia.
export const HEALTH_CHECK_LABELS: Record<HealthCheckKind, string> = {
  generated: tr(
    'Disponibilidad: healthcheck HTTP de Launchpad',
    "Readiness: Launchpad's HTTP healthcheck",
  ),
  image: tr(
    'Disponibilidad: HEALTHCHECK del Dockerfile',
    "Readiness: the Dockerfile's HEALTHCHECK",
  ),
  'http-probe': tr('Disponibilidad: sonda HTTP de Launchpad', "Readiness: Launchpad's HTTP probe"),
  liveness: tr(
    'Solo supervivencia del proceso (no se comprobó HTTP)',
    'Process survival only (HTTP was not checked)',
  ),
};
