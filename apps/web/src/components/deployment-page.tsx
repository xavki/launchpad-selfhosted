import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowLeft,
  Box,
  DatabaseZap,
  Gauge,
  GitBranch,
  GitCommitHorizontal,
  HeartPulse,
  Loader2,
} from 'lucide-react';
import { Link, useParams } from 'react-router';
import { isActiveStatus } from '@launchpad/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { DeploymentStatusBadge, HEALTH_CHECK_LABELS } from '@/components/deployment-status-badge';
import { LogViewer } from '@/components/log-viewer';
import { api, errorMessage } from '@/lib/api';
import { formatDate, formatDuration, releaseSummary, STRATEGY_LABELS } from '@/lib/format';

export function DeploymentPage() {
  const { id = '' } = useParams();
  const queryClient = useQueryClient();
  const deployment = useQuery({
    queryKey: ['deployment', id],
    queryFn: () => api.getDeployment(id),
    // Mientras está activo, refrescamos para ver el paso de "En cola" a "Construyendo" y "Arrancando".
    refetchInterval: (query) =>
      query.state.data && isActiveStatus(query.state.data.status) ? 3000 : false,
  });

  if (deployment.isPending) {
    return (
      <div className="text-muted-foreground flex items-center justify-center gap-2 py-16">
        <Loader2 className="animate-spin" /> Cargando deploy…
      </div>
    );
  }

  if (deployment.isError) {
    return (
      <Card className="border-destructive/50">
        <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
          <AlertCircle className="text-destructive size-8" />
          <p>{errorMessage(deployment.error)}</p>
          <Button variant="outline" asChild>
            <Link to="/">Volver a proyectos</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  const d = deployment.data;
  const duration = formatDuration(d.startedAt, d.finishedAt);

  // Al terminar el stream, el estado final ya está en la BD: refrescamos el detalle y el historial.
  function handleEnd() {
    void queryClient.invalidateQueries({ queryKey: ['deployment', id] });
    void queryClient.invalidateQueries({ queryKey: ['deployments', d.projectId] });
    void queryClient.invalidateQueries({ queryKey: ['project', d.projectId] });
  }

  return (
    <div className="space-y-6">
      <Link
        to={`/projects/${d.projectId}`}
        className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-sm"
      >
        <ArrowLeft className="size-4" /> Proyecto
      </Link>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-3">
          <h1 className="text-2xl font-semibold">Deploy</h1>
          <DeploymentStatusBadge status={d.status} />
        </div>
        <div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <span className="flex items-center gap-1">
            <GitBranch className="size-3.5" /> {d.branch}
          </span>
          {d.commitSha && (
            <span className="flex min-w-0 items-center gap-1">
              <GitCommitHorizontal className="size-3.5 shrink-0" />
              <code className="text-foreground">{d.commitSha.slice(0, 7)}</code>
              <span className="truncate">{d.commitMessage}</span>
            </span>
          )}
          <span>{formatDate(d.createdAt)}</span>
          {duration && <span>Duración: {duration}</span>}
        </div>
        {d.imageTag && (
          <p className="text-muted-foreground flex items-center gap-1 text-sm">
            <Box className="size-3.5" /> Imagen:{' '}
            <code className="text-foreground">{d.imageTag}</code> · puerto {d.port}
            {d.buildTarget && (
              <>
                {' '}
                · etapa <code className="text-foreground">{d.buildTarget}</code>
              </>
            )}
            {d.imageRemovedAt && <> · borrada en la limpieza ({formatDate(d.imageRemovedAt)})</>}
          </p>
        )}
        {d.cpus !== null && d.memoryMb !== null && (
          <p className="text-muted-foreground flex items-center gap-1 text-sm">
            <Gauge className="size-3.5" /> CPU {d.cpus} · RAM {d.memoryMb} MB
            {d.deployStrategy && <> · {STRATEGY_LABELS[d.deployStrategy]}</>}
          </p>
        )}
        {(d.releaseStatus !== null || d.releaseTarget !== null || d.releaseCommand !== null) && (
          <p
            className={
              d.releaseStatus === 'failed' || d.releaseStatus === 'timeout'
                ? 'text-destructive flex flex-wrap items-center gap-1 text-sm'
                : 'text-muted-foreground flex flex-wrap items-center gap-1 text-sm'
            }
          >
            <DatabaseZap className="size-3.5" /> Release
            {d.releaseTarget && (
              <>
                {' '}
                (etapa <code className="text-foreground">{d.releaseTarget}</code>)
              </>
            )}
            :{' '}
            <code className="text-foreground">
              {d.releaseCommand ? JSON.stringify(d.releaseCommand) : 'CMD de la imagen'}
            </code>{' '}
            — {releaseSummary(d)}
          </p>
        )}
        <p className="text-muted-foreground text-sm">
          Origen: {d.trigger === 'manual' && 'manual (panel)'}
          {d.trigger === 'webhook' && (
            <>
              push a GitHub
              {d.webhookAfterSha && (
                <>
                  {' '}
                  (anunciado <code>{d.webhookAfterSha.slice(0, 7)}</code>; se construye el HEAD de
                  la rama)
                </>
              )}
            </>
          )}
          {d.trigger === 'rollback' && d.sourceDeploymentId && (
            <>
              rollback a{' '}
              <Link
                to={`/deployments/${d.sourceDeploymentId}`}
                className="hover:text-foreground underline"
              >
                la versión {d.sourceDeploymentId.slice(0, 8)}
              </Link>
            </>
          )}
          {d.trigger === 'env' && d.sourceDeploymentId && (
            <>
              variables aplicadas a la imagen de{' '}
              <Link
                to={`/deployments/${d.sourceDeploymentId}`}
                className="hover:text-foreground underline"
              >
                la versión {d.sourceDeploymentId.slice(0, 8)}
              </Link>
            </>
          )}
        </p>
        {d.healthCheck && (
          <p
            className={
              d.healthCheck === 'liveness'
                ? 'flex items-center gap-1 text-sm text-amber-700 dark:text-amber-300'
                : 'text-muted-foreground flex items-center gap-1 text-sm'
            }
          >
            <HeartPulse className="size-3.5" /> {HEALTH_CHECK_LABELS[d.healthCheck]}
          </p>
        )}
        {d.error && (
          <p
            className="border-destructive/40 bg-destructive/10 text-destructive rounded-md border px-3 py-2 text-sm"
            role="alert"
          >
            {d.error}
          </p>
        )}
      </div>

      <LogViewer key={d.id} deploymentId={d.id} onEnd={handleEnd} />
    </div>
  );
}
