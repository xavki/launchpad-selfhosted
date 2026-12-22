import { CheckCircle2, CircleStop, Clock, Loader2, MinusCircle, Play, XCircle } from 'lucide-react';
import type { DeploymentStatus, HealthCheckKind, ProjectRuntime } from '@launchpad/shared';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

const STATUS: Record<DeploymentStatus, { label: string; className: string; icon: typeof Clock }> = {
  queued: { label: 'En cola', className: 'bg-secondary text-secondary-foreground', icon: Clock },
  building: {
    label: 'Construyendo',
    className: 'bg-blue-500/15 text-blue-700 dark:text-blue-300',
    icon: Loader2,
  },
  // Solo deploys antiguos: imagen construida que nunca llegó a ejecutarse.
  built: {
    label: 'Construido',
    className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    icon: CheckCircle2,
  },
  starting: {
    label: 'Arrancando',
    className: 'bg-amber-500/15 text-amber-800 dark:text-amber-300',
    icon: Loader2,
  },
  running: {
    label: 'En marcha',
    className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
    icon: Play,
  },
  stopped: { label: 'Detenido', className: 'bg-secondary text-muted-foreground', icon: CircleStop },
  failed: {
    label: 'Fallido',
    className: 'bg-destructive/15 text-red-700 dark:text-destructive',
    icon: XCircle,
  },
  // Push descartado a propósito (proyecto parado o deploy automático pausado): no es un fallo.
  discarded: {
    label: 'Descartado',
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
    label: 'En marcha',
    className: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
  },
  stopped: { label: 'Detenido', className: 'bg-secondary text-muted-foreground' },
  none: { label: 'Sin desplegar', className: 'bg-secondary text-muted-foreground' },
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
  generated: 'Disponibilidad: healthcheck HTTP de Launchpad',
  image: 'Disponibilidad: HEALTHCHECK del Dockerfile',
  'http-probe': 'Disponibilidad: sonda HTTP de Launchpad',
  liveness: 'Solo supervivencia del proceso (no se comprobó HTTP)',
};
