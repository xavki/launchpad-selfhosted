import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowLeft,
  CircleStop,
  DatabaseZap,
  SlidersHorizontal,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  Globe,
  History,
  Loader2,
  Play,
  Rocket,
  Undo2,
} from 'lucide-react';
import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { isActiveStatus, releasesAfter, type Deployment } from '@launchpad/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { DeploymentStatusBadge, RuntimeBadge } from '@/components/deployment-status-badge';
import { DatabaseBackups } from '@/components/database-backups';
import { DatabaseSection } from '@/components/database-section';
import { EnvVarsSection } from '@/components/env-vars-section';
import { MonitoringSection } from '@/components/monitoring-section';
import { RepoTokenSection } from '@/components/repo-token-section';
import { WebhookSection } from '@/components/webhook-section';
import { api, errorMessage } from '@/lib/api';
import { formatDate, formatDuration, releaseSummary, STRATEGY_LABELS } from '@/lib/format';

export function ProjectPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  // Parar/arrancar es asíncrono (lo hace el worker): durante unos segundos se refresca el estado.
  const [pendingUntil, setPendingUntil] = useState(0);
  const polling = (busy: boolean) => (busy || Date.now() < pendingUntil ? 2000 : false);

  const project = useQuery({
    queryKey: ['project', id],
    queryFn: () => api.getProject(id),
    refetchInterval: () => polling(false),
  });
  const deployments = useQuery({
    queryKey: ['deployments', id],
    queryFn: () => api.listDeployments(id),
    // Mientras haya un deploy activo, refrescamos el historial para ver cómo cambia de estado.
    refetchInterval: (query) =>
      polling(query.state.data?.some((d) => isActiveStatus(d.status)) ?? false),
  });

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
  // Fase 9: aplicar límites o estrategia cambiados (misma imagen, sin build ni release).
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

  const runtimeAction = useMutation({
    mutationFn: (action: 'stop' | 'start') =>
      action === 'stop' ? api.stopProject(id) : api.startProject(id),
    onSuccess: () => {
      setPendingUntil(Date.now() + 60_000);
      void queryClient.invalidateQueries({ queryKey: ['project', id] });
      void queryClient.invalidateQueries({ queryKey: ['deployments', id] });
    },
  });

  if (project.isPending) {
    return (
      <div className="text-muted-foreground flex items-center justify-center gap-2 py-16">
        <Loader2 className="animate-spin" /> Cargando proyecto…
      </div>
    );
  }

  if (project.isError) {
    return (
      <Card className="border-destructive/50">
        <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
          <AlertCircle className="text-destructive size-8" />
          <p>{errorMessage(project.error)}</p>
          <Button variant="outline" asChild>
            <Link to="/">Volver a proyectos</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  const p = project.data;
  const active = deployments.data?.find((d) => isActiveStatus(d.status));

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
          <div className="flex items-center gap-2">
            <h1 className="truncate text-2xl font-semibold">{p.name}</h1>
            <RuntimeBadge runtime={p.runtime} />
            <Badge variant="secondary">{p.type}</Badge>
          </div>
          {p.runtime !== 'none' && (
            <a
              href={p.url}
              target="_blank"
              rel="noreferrer"
              className="text-primary inline-flex items-center gap-1 text-sm hover:underline"
            >
              {p.url.replace(/^https?:\/\//, '')} <ExternalLink className="size-3.5" />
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
            <span className="flex items-center gap-1">
              <GitBranch className="size-3.5" /> {p.branch}
            </span>
            <span className="flex items-center gap-1">
              <Globe className="size-3.5" /> {p.subdomain}
            </span>
            <span title="Puerto interno. Un cambio se aplica en el siguiente deploy.">
              :{p.port}
            </span>
            {(p.cpus !== null || p.memoryMb !== null || p.deployStrategy !== 'zero-downtime') && (
              <span className="flex items-center gap-1" title="Límites y estrategia del proyecto">
                <SlidersHorizontal className="size-3.5" />
                {p.cpus !== null && `CPU ${p.cpus}`}
                {p.cpus !== null && p.memoryMb !== null && ' · '}
                {p.memoryMb !== null && `RAM ${p.memoryMb} MB`}
                {p.deployStrategy !== 'zero-downtime' && ` · ${STRATEGY_LABELS[p.deployStrategy]}`}
              </span>
            )}
            {(p.releaseTarget !== null || p.releaseCommand !== null) && (
              <span
                className="flex items-center gap-1"
                title="Release command antes de cambiar el tráfico"
              >
                <DatabaseZap className="size-3.5" /> release
                {p.releaseTarget && <code>{p.releaseTarget}</code>}
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-stretch gap-1 sm:items-end">
          <div className="flex flex-wrap gap-2 sm:justify-end">
            {p.runtime === 'running' && !active && (
              <Button
                variant="outline"
                onClick={() => runtimeAction.mutate('stop')}
                disabled={runtimeAction.isPending}
              >
                <CircleStop /> Parar
              </Button>
            )}
            {p.runtime === 'stopped' && !active && (
              <Button
                variant="outline"
                onClick={() => runtimeAction.mutate('start')}
                disabled={runtimeAction.isPending}
              >
                <Play /> Arrancar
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
          {(deploy.isError || runtimeAction.isError) && (
            <p className="text-destructive text-sm" role="alert">
              {errorMessage(deploy.error ?? runtimeAction.error)}
            </p>
          )}
        </div>
      </div>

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
          </CardContent>
          {applyConfig.isError && (
            <p className="text-destructive px-6 pb-3 text-sm" role="alert">
              {errorMessage(applyConfig.error)}
            </p>
          )}
        </Card>
      )}

      <MonitoringSection project={p} />

      <RepoTokenSection project={p} />

      <EnvVarsSection project={p} onRedeploy={() => deploy.mutate()} />

      <DatabaseSection project={p}>
        {(db) => <DatabaseBackups project={p} db={db} />}
      </DatabaseSection>

      <WebhookSection project={p} />

      <section className="space-y-3">
        <h2 className="flex items-center gap-2 text-lg font-medium">
          <History className="size-4" /> Historial de deploys
        </h2>

        {deployments.isPending && (
          <div className="text-muted-foreground flex items-center gap-2 py-6 text-sm">
            <Loader2 className="size-4 animate-spin" /> Cargando historial…
          </div>
        )}
        {deployments.isError && (
          <p className="text-destructive text-sm">
            No se pudo cargar el historial: {errorMessage(deployments.error)}
          </p>
        )}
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
        {rollback.isError && (
          <p className="text-destructive text-sm" role="alert">
            {errorMessage(rollback.error)}
          </p>
        )}
      </section>

      <AlertDialog
        open={rollbackTarget !== null}
        onOpenChange={(open) => !open && setRollbackTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>¿Volver a esta versión?</AlertDialogTitle>
            <AlertDialogDescription>
              Se volverá a ejecutar la imagen de{' '}
              <code>
                {rollbackTarget?.commitSha?.slice(0, 7) ?? rollbackTarget?.id.slice(0, 8)}
              </code>{' '}
              {p.deployStrategy === 'recreate'
                ? 'parando antes la versión actual (estrategia «recrear»: corte breve).'
                : 'sin cortar la versión actual hasta que la anterior esté lista.'}{' '}
              Los deploys automáticos se pausarán.
              {p.hasDatabase && (
                <>
                  {' '}
                  <strong>La base de datos NO vuelve atrás:</strong> el código anterior funcionará
                  con los datos y el esquema actuales.
                </>
              )}
              {rollbackTarget &&
                deployments.data &&
                releasesAfter(deployments.data, rollbackTarget) > 0 && (
                  <>
                    {' '}
                    <strong className="text-destructive">
                      Después de esta versión se ejecutaron{' '}
                      {releasesAfter(deployments.data, rollbackTarget)} release(s) (por ejemplo,
                      migraciones):
                    </strong>{' '}
                    el rollback no las deshace y el código anterior puede no entender el esquema
                    nuevo.
                  </>
                )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <Button
              onClick={() => rollbackTarget && rollback.mutate(rollbackTarget.id)}
              disabled={rollback.isPending}
            >
              {rollback.isPending ? <Loader2 className="animate-spin" /> : <Undo2 />} Volver a esta
              versión
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

const TRIGGER_LABELS: Record<Deployment['trigger'], string> = {
  manual: 'manual',
  webhook: 'push',
  rollback: 'rollback',
  env: 'variables',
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
    <li className="hover:bg-muted/50 flex items-center gap-2 pr-3">
      <Link
        to={`/deployments/${d.id}`}
        className="flex min-w-0 flex-1 flex-col gap-1 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="flex min-w-0 items-center gap-3">
          <DeploymentStatusBadge status={d.status} />
          <Badge variant="outline">{TRIGGER_LABELS[d.trigger]}</Badge>
          {d.releaseStatus && (
            <Badge
              variant={d.releaseStatus === 'succeeded' ? 'secondary' : 'destructive'}
              title={`Release: ${releaseSummary(d)}`}
            >
              release {d.releaseStatus === 'succeeded' ? '✓' : '✗'}
            </Badge>
          )}
          <span className="text-muted-foreground flex min-w-0 items-center gap-1 text-sm">
            <GitCommitHorizontal className="size-3.5 shrink-0" />
            {d.commitSha ? (
              <>
                <code className="text-foreground">{d.commitSha.slice(0, 7)}</code>
                <span className="truncate">{d.commitMessage}</span>
              </>
            ) : (
              <span>{d.branch}</span>
            )}
          </span>
        </div>
        <span className="text-muted-foreground shrink-0 text-xs">
          {formatDate(d.createdAt)}
          {duration && ` · ${duration}`}
        </span>
      </Link>
      {canRollback && (
        <Button variant="outline" size="sm" onClick={onRollback} title="Volver a esta versión">
          <Undo2 /> Volver
        </Button>
      )}
    </li>
  );
}
