import { tr } from '@launchpad/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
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
import { DeploymentStatusBadge, HEALTH_CHECK_LABELS } from '@/components/deployment-status-badge';
import { LoadError } from '@/components/load-error';
import { LogViewer } from '@/components/log-viewer';
import { PageHeading } from '@/components/page-heading';
import { api } from '@/lib/api';
import {
  formatDate,
  formatDuration,
  formatNumber,
  releaseSummary,
  STRATEGY_LABELS,
} from '@/lib/format';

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

  // Solo para decir de qué proyecto es: si falla, la página sirve igual.
  const projectId = deployment.data?.projectId;
  const project = useQuery({
    queryKey: ['project', projectId],
    queryFn: () => api.getProject(projectId!),
    enabled: projectId !== undefined,
  });

  if (deployment.isPending) {
    return (
      <div className="text-muted-foreground flex items-center justify-center gap-2 py-16">
        <Loader2 className="animate-spin" />
        {tr(' Cargando deploy…', ' Loading deploy…')}
      </div>
    );
  }

  if (deployment.isLoadingError) {
    return (
      <LoadError
        error={deployment.error}
        onRetry={() => void deployment.refetch()}
        backToProjects
      />
    );
  }

  const d = deployment.data;
  const duration = formatDuration(d.startedAt, d.finishedAt);
  const projectName = project.data?.name;
  const title = [
    'Deploy',
    d.commitSha?.slice(0, 7),
    projectName && tr(`de ${projectName}`, `of ${projectName}`),
  ]
    .filter(Boolean)
    .join(' ');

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
        <ArrowLeft className="size-4" /> {projectName ?? tr('Proyecto', 'Project')}
      </Link>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-3">
          <PageHeading title={title} />
          {/* role="status": el paso a «En marcha» o «Fallido» se anuncia sin mover el foco. */}
          <span role="status" className="flex">
            <DeploymentStatusBadge status={d.status} />
          </span>
        </div>
        <div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <span className="flex min-w-0 items-center gap-1">
            <GitBranch className="size-3.5 shrink-0" /> <span className="truncate">{d.branch}</span>
          </span>
          {d.commitSha && (
            <span className="flex min-w-0 items-center gap-1">
              <GitCommitHorizontal className="size-3.5 shrink-0" />
              <code className="text-foreground">{d.commitSha.slice(0, 7)}</code>
              <span className="truncate">{d.commitMessage}</span>
            </span>
          )}
          <span>{formatDate(d.createdAt)}</span>
          {duration && (
            <span>
              {tr('Duración: ', 'Duration: ')}
              {duration}
            </span>
          )}
        </div>
        {d.imageTag && (
          <p className="text-muted-foreground text-sm">
            <Box className="mr-1 inline size-3.5" />
            {tr('Imagen: ', 'Image: ')}
            <code className="text-foreground break-all">{d.imageTag}</code>
            {tr(' · puerto', ' · port')} {d.port}
            {d.buildTarget && (
              <>
                {' '}
                {tr('· etapa ', '· stage ')}
                <code className="text-foreground">{d.buildTarget}</code>
              </>
            )}
            {d.imageRemovedAt && (
              <>
                {tr(' · borrada en la limpieza (', ' · removed by cleanup (')}
                {formatDate(d.imageRemovedAt)})
              </>
            )}
          </p>
        )}
        {d.cpus !== null && d.memoryMb !== null && (
          <p className="text-muted-foreground flex items-center gap-1 text-sm">
            <Gauge className="size-3.5" /> CPU {formatNumber(d.cpus)}
            {tr(' · RAM ', ' · RAM ')}
            {d.memoryMb} MB
            {d.deployStrategy && <> · {STRATEGY_LABELS[d.deployStrategy]}</>}
          </p>
        )}
        {(d.releaseStatus !== null || d.releaseTarget !== null || d.releaseCommand !== null) && (
          <p
            className={
              d.releaseStatus === 'failed' || d.releaseStatus === 'timeout'
                ? 'text-destructive text-sm break-words'
                : 'text-muted-foreground text-sm break-words'
            }
          >
            <DatabaseZap className="mr-1 inline size-3.5" />
            Release
            {d.releaseTarget && (
              <>
                {' '}
                {tr('(etapa ', '(stage ')}
                <code className="text-foreground">{d.releaseTarget}</code>)
              </>
            )}
            :{' '}
            <code className="text-foreground">
              {d.releaseCommand
                ? JSON.stringify(d.releaseCommand)
                : tr('CMD de la imagen', 'image CMD')}
            </code>{' '}
            — {releaseSummary(d)}
          </p>
        )}
        <p className="text-muted-foreground text-sm">
          {tr('Origen: ', 'Source: ')}
          {d.trigger === 'manual' && tr('manual (panel)', 'manual (dashboard)')}
          {d.trigger === 'webhook' && (
            <>
              {tr('push a GitHub', 'push to GitHub')}
              {d.webhookAfterSha && (
                <>
                  {' '}
                  {tr('(anunciado ', '(announced ')}
                  <code>{d.webhookAfterSha.slice(0, 7)}</code>
                  {tr('; se construye el HEAD de la rama)', '; the branch HEAD is built)')}
                </>
              )}
            </>
          )}
          {d.trigger === 'rollback' && d.sourceDeploymentId && (
            <>
              {tr('rollback a', 'rollback to')}{' '}
              <Link
                to={`/deployments/${d.sourceDeploymentId}`}
                className="hover:text-foreground underline"
              >
                {tr('la versión ', 'version ')}
                {d.sourceDeploymentId.slice(0, 8)}
              </Link>
            </>
          )}
          {d.trigger === 'env' && d.sourceDeploymentId && (
            <>
              {tr('configuración aplicada a la imagen de', 'configuration applied to the image of')}{' '}
              <Link
                to={`/deployments/${d.sourceDeploymentId}`}
                className="hover:text-foreground underline"
              >
                {tr('la versión ', 'version ')}
                {d.sourceDeploymentId.slice(0, 8)}
              </Link>
            </>
          )}
        </p>
        {d.healthCheck && (
          <p
            className={
              d.healthCheck === 'liveness'
                ? 'text-sm text-amber-800 dark:text-amber-300'
                : 'text-muted-foreground text-sm'
            }
          >
            <HeartPulse className="mr-1 inline size-3.5" />
            {HEALTH_CHECK_LABELS[d.healthCheck]}
          </p>
        )}
        {d.error && (
          <p
            className="border-destructive/40 bg-destructive/10 dark:text-destructive rounded-md border px-3 py-2 text-sm break-words text-red-700"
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
