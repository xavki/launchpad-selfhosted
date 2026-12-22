import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  CircleStop,
  DatabaseZap,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  Globe,
  History,
  Loader2,
  Pencil,
  Play,
  Rocket,
  SlidersHorizontal,
  Undo2,
} from 'lucide-react';
import { Link, useNavigate, useParams } from 'react-router';
import { isActiveStatus, releasesAfter, type Deployment } from '@launchpad/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DeploymentStatusBadge, RuntimeBadge } from '@/components/deployment-status-badge';
import { DatabaseBackups } from '@/components/database-backups';
import { DatabaseSection } from '@/components/database-section';
import { EnvVarsSection } from '@/components/env-vars-section';
import { ErrorText, QueryError } from '@/components/error-text';
import { LoadError } from '@/components/load-error';
import { MonitoringSection } from '@/components/monitoring-section';
import { PageHeading } from '@/components/page-heading';
import { ProjectFormDialog } from '@/components/project-form-dialog';
import { RepoTokenSection } from '@/components/repo-token-section';
import { WebhookSection } from '@/components/webhook-section';
import { api } from '@/lib/api';
import {
  formatDate,
  formatDuration,
  formatNumber,
  releaseSummary,
  STRATEGY_LABELS,
} from '@/lib/format';
import { PROJECT_TYPE_LABELS } from '@/lib/labels';

export function ProjectPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  // Parar/arrancar es asíncrono (lo hace el worker): durante un minuto se refresca el estado a menudo.
  const [pendingUntil, setPendingUntil] = useState(0);

  const deployments = useQuery({
    queryKey: ['deployments', id],
    queryFn: () => api.listDeployments(id),
    // Con un deploy en curso, para ver cómo cambia de estado; si no, por si llega un push.
    refetchInterval: (query) =>
      findActive(query.state.data) || Date.now() < pendingUntil ? 2000 : 15_000,
  });
  const active = findActive(deployments.data);
  const deploying = active !== undefined;
  const project = useQuery({
    queryKey: ['project', id],
    queryFn: () => api.getProject(id),
    refetchInterval: () => (deploying || Date.now() < pendingUntil ? 2000 : 15_000),
  });
  // Cuando deja de haber un deploy en curso, el proyecto cambia de estado (en marcha, con URL…): se pide ya,
  // sin esperar al siguiente sondeo.
  useEffect(() => {
    if (!deploying) return;
    return () => void queryClient.invalidateQueries({ queryKey: ['project', id] });
  }, [queryClient, id, deploying]);

  const [editing, setEditing] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);

  const deploy = useMutation({
    mutationFn: () => api.createDeployment(id),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['deployments', id] });
      void navigate(`/deployments/${created.id}`);
    },
  });

  const [rollbackTarget, setRollbackTarget] = useState<Deployment | null>(null);
  const rollback = useMutation({
    mutationFn: (deploymentId: string) => api.rollback(deploymentId),
    onSuccess: (created) => {
      setRollbackTarget(null);
      void queryClient.invalidateQueries({ queryKey: ['project', id] });
      void queryClient.invalidateQueries({ queryKey: ['deployments', id] });
      void navigate(`/deployments/${created.id}`);
    },
  });
  // Aplicar límites o estrategia cambiados (misma imagen, sin build ni release).
  const applyConfig = useMutation({
    mutationFn: () => api.applyEnv(id),
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['project', id] });
      void queryClient.invalidateQueries({ queryKey: ['deployments', id] });
      void navigate(`/deployments/${created.id}`);
    },
  });
  const resumeAuto = useMutation({
    mutationFn: () => api.updateProject(id, { autoDeploy: true }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['project', id] }),
  });

  function afterRuntimeAction() {
    setPendingUntil(Date.now() + 60_000);
    void queryClient.invalidateQueries({ queryKey: ['project', id] });
    void queryClient.invalidateQueries({ queryKey: ['deployments', id] });
  }
  const start = useMutation({
    mutationFn: () => api.startProject(id),
    onSuccess: afterRuntimeAction,
  });
  const stop = useMutation({
    mutationFn: () => api.stopProject(id),
    onSuccess: () => {
      setConfirmStop(false);
      afterRuntimeAction();
    },
  });

  if (project.isPending) {
    return (
      <div className="text-muted-foreground flex items-center justify-center gap-2 py-16">
        <Loader2 className="animate-spin" /> Cargando proyecto…
      </div>
    );
  }

  if (project.isLoadingError) {
    return (
      <LoadError error={project.error} onRetry={() => void project.refetch()} backToProjects />
    );
  }

  const p = project.data;
  const startError = p.runtime === 'stopped' && !active ? lastStartError(deployments.data) : null;
  const releases =
    rollbackTarget && deployments.data ? releasesAfter(deployments.data, rollbackTarget) : 0;

  return (
    <div className="space-y-6">
      <Link
        to="/"
        className="text-muted-foreground hover:text-foreground inline-flex items-center gap-1 text-sm"
      >
        <ArrowLeft className="size-4" /> Proyectos
      </Link>

      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <PageHeading title={p.name} />
            <RuntimeBadge runtime={p.runtime} />
            <Badge variant="secondary">{PROJECT_TYPE_LABELS[p.type]}</Badge>
          </div>
          {p.runtime !== 'none' && (
            <a
              href={p.url}
              target="_blank"
              rel="noreferrer"
              className="text-primary inline-flex max-w-full items-center gap-1 text-sm hover:underline"
            >
              <span className="break-all">{p.url.replace(/^https?:\/\//, '')}</span>
              <ExternalLink className="size-3.5 shrink-0" />
            </a>
          )}
          <div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <a
              href={p.repoUrl}
              target="_blank"
              rel="noreferrer"
              className="hover:text-foreground flex min-w-0 items-center gap-1"
            >
              <FolderGit2 className="size-3.5 shrink-0" />
              <span className="truncate">{p.repoUrl.replace('https://github.com/', '')}</span>
            </a>
            <span className="flex min-w-0 items-center gap-1">
              <GitBranch className="size-3.5 shrink-0" />
              <span className="truncate">{p.branch}</span>
            </span>
            <span className="flex min-w-0 items-center gap-1">
              <Globe className="size-3.5 shrink-0" />
              <span className="truncate">{p.subdomain}</span>
            </span>
            <span>Puerto interno {p.port}</span>
            {(p.cpus !== null || p.memoryMb !== null || p.deployStrategy !== 'zero-downtime') && (
              <span className="flex items-center gap-1">
                <SlidersHorizontal className="size-3.5 shrink-0" />
                {[
                  p.cpus !== null && `CPU ${formatNumber(p.cpus)}`,
                  p.memoryMb !== null && `RAM ${p.memoryMb} MB`,
                  p.deployStrategy !== 'zero-downtime' && STRATEGY_LABELS[p.deployStrategy],
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </span>
            )}
            {(p.releaseTarget !== null || p.releaseCommand !== null) && (
              <span className="flex items-center gap-1">
                <DatabaseZap className="size-3.5 shrink-0" /> Release antes de cambiar el tráfico
                {p.releaseTarget && <code>{p.releaseTarget}</code>}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-stretch gap-1 sm:items-end">
          <div className="flex flex-wrap gap-2 sm:justify-end">
            <Button variant="outline" onClick={() => setEditing(true)}>
              <Pencil /> Editar
            </Button>
            {p.runtime === 'running' && !active && (
              <Button variant="outline" onClick={() => setConfirmStop(true)}>
                <CircleStop /> Parar
              </Button>
            )}
            {p.runtime === 'stopped' && !active && (
              <Button variant="outline" onClick={() => start.mutate()} disabled={start.isPending}>
                {start.isPending ? <Loader2 className="animate-spin" /> : <Play />} Arrancar
              </Button>
            )}
            {active ? (
              <Button asChild>
                <Link to={`/deployments/${active.id}`}>
                  <Loader2 className="animate-spin" /> Ver deploy en curso
                </Link>
              </Button>
            ) : (
              <Button onClick={() => deploy.mutate()} disabled={deploy.isPending}>
                {deploy.isPending ? <Loader2 className="animate-spin" /> : <Rocket />} Desplegar
              </Button>
            )}
          </div>
          <ErrorText error={deploy.error ?? start.error} />
        </div>
      </div>

      {startError && (
        <p
          role="alert"
          className="border-destructive/40 bg-destructive/10 dark:text-destructive rounded-md border px-3 py-2 text-sm break-words text-red-700"
        >
          No se pudo arrancar: {startError}
        </p>
      )}

      {!p.autoDeploy && (
        <Card className="border-amber-500/50">
          <CardContent className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
            <span>
              Deploys automáticos <strong>pausados</strong> (por ejemplo, tras un rollback): los
              pushes a <code>{p.branch}</code> no se despliegan.
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => resumeAuto.mutate()}
              disabled={resumeAuto.isPending}
            >
              Reanudar deploys automáticos
            </Button>
            <ErrorText error={resumeAuto.error} className="w-full" />
          </CardContent>
        </Card>
      )}

      {p.runtimeConfigPending && !active && (
        <Card className="border-amber-500/50">
          <CardContent className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
            <span>
              Hay cambios de <strong>límites o estrategia</strong> que la versión en marcha todavía
              no usa. «Aplicar» vuelve a arrancar la misma imagen con ellos (sin build ni release).
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => applyConfig.mutate()}
              disabled={applyConfig.isPending}
            >
              {applyConfig.isPending && <Loader2 className="animate-spin" />} Aplicar
            </Button>
            <ErrorText error={applyConfig.error} className="w-full" />
          </CardContent>
        </Card>
      )}

      <MonitoringSection project={p} />

      <section className="space-y-3">
        <h2 className="flex items-center gap-2 text-lg font-medium">
          <History className="size-4" /> Historial de deploys
        </h2>

        {deployments.isPending && (
          <div className="text-muted-foreground flex items-center gap-2 py-6 text-sm">
            <Loader2 className="size-4 animate-spin" /> Cargando historial…
          </div>
        )}
        <QueryError query={deployments}>No se pudo cargar el historial: </QueryError>
        {deployments.data?.length === 0 && (
          <Card className="border-dashed">
            <CardContent className="text-muted-foreground py-10 text-center text-sm">
              Este proyecto aún no se ha desplegado. Pulsa «Desplegar» para construirlo y
              publicarlo.
            </CardContent>
          </Card>
        )}
        {deployments.data && deployments.data.length > 0 && (
          <ul className="divide-y rounded-lg border">
            {deployments.data.map((d) => (
              <DeploymentRow
                key={d.id}
                deployment={d}
                canRollback={
                  !active &&
                  d.status === 'stopped' &&
                  d.runningAt !== null &&
                  d.imageTag !== null &&
                  d.imageRemovedAt === null
                }
                onRollback={() => setRollbackTarget(d)}
              />
            ))}
          </ul>
        )}
      </section>

      <RepoTokenSection project={p} />

      <EnvVarsSection project={p} deploying={deploying} />

      <DatabaseSection project={p}>
        {(db) => <DatabaseBackups project={p} db={db} />}
      </DatabaseSection>

      <WebhookSection project={p} />

      <ProjectFormDialog open={editing} onOpenChange={setEditing} project={p} />

      <ConfirmDialog
        open={confirmStop}
        onClose={() => setConfirmStop(false)}
        title={`¿Parar ${p.name}?`}
        confirmLabel="Parar"
        destructive
        action={stop}
        onConfirm={() => stop.mutate()}
      >
        <strong className="break-all">{p.url}</strong> responderá con un error 503 hasta que lo
        arranques o lo despliegues de nuevo. Mientras esté parado, los push tampoco lo despliegan.
      </ConfirmDialog>

      <ConfirmDialog
        open={rollbackTarget !== null}
        onClose={() => setRollbackTarget(null)}
        title="¿Volver a esta versión?"
        confirmLabel="Volver a esta versión"
        action={rollback}
        onConfirm={() => rollbackTarget && rollback.mutate(rollbackTarget.id)}
      >
        <p>
          Se volverá a ejecutar la imagen de{' '}
          <code>{rollbackTarget && versionName(rollbackTarget)}</code>{' '}
          {p.deployStrategy === 'recreate'
            ? 'parando antes la versión actual (estrategia «recrear»: corte breve).'
            : 'sin cortar la versión actual hasta que la anterior esté lista.'}{' '}
          Los deploys automáticos se pausarán.
        </p>
        {p.hasDatabase && (
          <p>
            <strong>La base de datos NO vuelve atrás:</strong> el código anterior funcionará con los
            datos y el esquema actuales.
          </p>
        )}
        {releases > 0 && (
          <p>
            <strong className="text-destructive">
              Después de esta versión se ejecutaron {releases} release(s) (por ejemplo,
              migraciones):
            </strong>{' '}
            el rollback no las deshace y el código anterior puede no entender el esquema nuevo.
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}

function findActive(deployments: Deployment[] | undefined): Deployment | undefined {
  return deployments?.find((d) => isActiveStatus(d.status));
}

// «Arrancar» lo hace el worker: si no puede, deja el motivo en el deploy que ha intentado arrancar, que es el
// último que se paró de los que aún tienen imagen. Un arranque correcto borra ese motivo.
function lastStartError(deployments: Deployment[] = []): string | null {
  const [candidate] = deployments
    .filter((d) => d.status === 'stopped' && d.imageTag !== null && d.imageRemovedAt === null)
    .sort((a, b) => (b.stoppedAt ?? '').localeCompare(a.stoppedAt ?? ''));
  return candidate?.error ?? null;
}

// Cómo se nombra una versión: por su commit o, si no se llegó a clonar, por el id del deploy.
function versionName(d: Deployment): string {
  return (d.commitSha ?? d.id).slice(0, 7);
}

const TRIGGER_LABELS: Record<Deployment['trigger'], string> = {
  manual: 'manual',
  webhook: 'push',
  rollback: 'rollback',
  // Variables, límites, estrategia o contraseña de la BD, aplicados a la misma imagen.
  env: 'configuración',
};

function DeploymentRow({
  deployment: d,
  canRollback,
  onRollback,
}: {
  deployment: Deployment;
  canRollback: boolean;
  onRollback: () => void;
}) {
  const duration = formatDuration(d.startedAt, d.finishedAt);
  return (
    <li className="hover:bg-muted/50 flex flex-wrap items-center gap-x-2">
      <Link
        to={`/deployments/${d.id}`}
        className="flex min-w-0 flex-1 basis-64 flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 sm:flex-nowrap">
          <DeploymentStatusBadge status={d.status} />
          <Badge variant="outline">{TRIGGER_LABELS[d.trigger]}</Badge>
          {d.releaseStatus && (
            <Badge
              variant={d.releaseStatus === 'succeeded' ? 'secondary' : 'destructive'}
              title={releaseSummary(d)}
            >
              release <span aria-hidden>{d.releaseStatus === 'succeeded' ? '✓' : '✗'}</span>
              <span className="sr-only">{releaseSummary(d)}</span>
            </Badge>
          )}
          <span className="text-muted-foreground flex max-w-full min-w-0 items-center gap-1 text-sm">
            <GitCommitHorizontal className="size-3.5 shrink-0" />
            {d.commitSha ? (
              <>
                <code className="text-foreground">{versionName(d)}</code>
                <span className="truncate">{d.commitMessage}</span>
              </>
            ) : (
              <span className="truncate">{d.branch}</span>
            )}
          </span>
        </div>
        <span className="text-muted-foreground shrink-0 text-xs">
          {formatDate(d.createdAt)}
          {duration && ` · ${duration}`}
        </span>
      </Link>
      {canRollback && (
        <Button
          variant="outline"
          size="sm"
          className="mr-3 mb-2 ml-auto sm:mb-0"
          onClick={onRollback}
          aria-label={`Volver a ${versionName(d)}`}
        >
          <Undo2 /> Volver
        </Button>
      )}
    </li>
  );
}
