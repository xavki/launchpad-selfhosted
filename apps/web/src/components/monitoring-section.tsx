import { tr } from '@launchpad/shared';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, AlertTriangle, Bell, BellOff, Loader2, ScrollText } from 'lucide-react';
import { Link } from 'react-router';
import {
  describeExit,
  type AlertKind,
  type MetricsResponse,
  type Project,
} from '@launchpad/shared';
import { ErrorText, QueryError } from '@/components/error-text';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { api } from '@/lib/api';
import { formatBytes, formatDate, formatElapsed, formatPercent } from '@/lib/format';
import { HEALTH_LABELS } from '@/lib/labels';
import { useNow } from '@/lib/use-now';
import { LiveLogViewer, Sparkline, Tile } from './live-logs';

// Monitorización del proyecto: estado, CPU/RAM de la última hora, última caída (dice
// claramente si fue por falta de memoria), logs de la app en directo e historial de alertas.
// Todo sale de la API, que lo lee de Redis: el panel nunca habla con Docker.

export const ALERT_LABELS: Record<AlertKind, string> = {
  deploy_failed: tr('Deploy fallido', 'Deploy failed'),
  container_down: tr('Contenedor caído', 'Container down'),
  restart_loop: tr('Reinicios repetidos', 'Repeated restarts'),
  test: tr('Prueba', 'Test'),
  db_down: tr('Base de datos caída', 'Database down'),
  backup_failed: tr('Copia de seguridad fallida', 'Backup failed'),
};

// El worker toma una muestra cada pocos segundos: si la última es más vieja que esto, algo no va bien.
const STALE_SAMPLE_MS = 60_000;

export function MonitoringSection({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const [showLogs, setShowLogs] = useState(false);
  const metrics = useQuery({
    queryKey: ['metrics', project.id],
    queryFn: () => api.getMetrics(project.id),
    refetchInterval: 10_000,
  });
  const alerts = useQuery({
    queryKey: ['alerts', project.id],
    queryFn: () => api.getAlerts(project.id),
    refetchInterval: 30_000,
  });
  const toggleAlerts = useMutation({
    mutationFn: (alertsEnabled: boolean) => api.updateProject(project.id, { alertsEnabled }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['project', project.id] }),
  });

  const data: MetricsResponse | undefined = metrics.data;
  const latest = data?.latest ?? null;
  const series = data?.series ?? [];
  const sampleAge = useNow(5_000) - (latest?.ts ?? 0);

  return (
    <section className="space-y-3">
      <h2 className="flex items-center gap-2 text-lg font-medium">
        <Activity className="size-4" />
        {tr(' Monitorización', ' Monitoring')}
      </h2>
      <Card>
        <CardContent className="space-y-4 py-4 text-sm">
          {metrics.isPending && (
            <p className="text-muted-foreground flex items-center gap-2">
              <Loader2 className="size-4 animate-spin" />
              {tr(' Cargando métricas…', ' Loading metrics…')}
            </p>
          )}
          <QueryError query={metrics}>
            {tr('No se pudieron cargar las métricas: ', 'Could not load the metrics: ')}
          </QueryError>
          {data && !data.running && (
            <p className="text-muted-foreground">
              {tr(
                'El proyecto no está en marcha: no hay métricas.',
                'The project is not running: there are no metrics.',
              )}
            </p>
          )}

          {data?.lastExit && (
            <div
              role="alert"
              className={`flex items-start gap-2 rounded-md border p-3 ${data.lastExit.oomKilled ? 'border-destructive/50 text-destructive' : 'border-amber-500/50 text-amber-800 dark:text-amber-300'}`}
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>
                <strong>
                  {tr('Última caída (', 'Last crash (')}
                  {formatDate(new Date(data.lastExit.ts).toISOString())}):
                </strong>{' '}
                {describeExit(data.lastExit)}.
              </span>
            </div>
          )}

          {data?.running && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Tile
                title={tr('Salud', 'Health')}
                value={
                  !latest
                    ? '—'
                    : // Solo si lo dice la muestra: las de un worker anterior no traen el campo.
                      latest.containerRunning === false
                      ? tr('Contenedor parado', 'Container stopped')
                      : HEALTH_LABELS[latest.health]
                }
              />
              <Tile
                title={tr('Reinicios', 'Restarts')}
                value={latest ? String(latest.restartCount) : '—'}
              />
              <Tile
                title={tr('CPU (100 % = un núcleo)', 'CPU (100% = one core)')}
                value={latest ? formatPercent(latest.cpuPercent) : '—'}
              >
                <Sparkline
                  label="CPU"
                  points={series.map((p) => ({ ts: p.ts, value: p.cpuPercent }))}
                  format={formatPercent}
                />
              </Tile>
              <Tile
                title={tr('Memoria', 'Memory')}
                value={
                  latest
                    ? `${formatBytes(latest.memoryBytes)} / ${formatBytes(latest.memoryLimitBytes)}`
                    : '—'
                }
              >
                <Sparkline
                  label={tr('Memoria', 'Memory')}
                  points={series.map((p) => ({ ts: p.ts, value: p.memoryBytes }))}
                  format={formatBytes}
                  {...(latest ? { max: latest.memoryLimitBytes } : {})}
                />
              </Tile>
            </div>
          )}

          {data?.running && latest && (
            <p
              className={`text-xs ${sampleAge > STALE_SAMPLE_MS ? 'text-amber-800 dark:text-amber-300' : 'text-muted-foreground'}`}
            >
              {sampleAge > STALE_SAMPLE_MS
                ? tr(
                    `Sin datos nuevos desde hace ${formatElapsed(sampleAge)}: puede que el worker esté parado y esto ya no sea cierto.`,
                    `No new data for ${formatElapsed(sampleAge)}: the worker may be stopped and this may no longer be true.`,
                  )
                : tr(
                    `Actualizado hace ${formatElapsed(sampleAge)}`,
                    `Updated ${formatElapsed(sampleAge)} ago`,
                  )}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {data?.running && (
              <Button variant="outline" size="sm" onClick={() => setShowLogs((v) => !v)}>
                <ScrollText />{' '}
                {showLogs
                  ? tr('Ocultar logs', 'Hide logs')
                  : tr('Ver logs en directo', 'View live logs')}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={toggleAlerts.isPending}
              onClick={() => toggleAlerts.mutate(!project.alertsEnabled)}
            >
              {project.alertsEnabled ? <BellOff /> : <Bell />}
              {project.alertsEnabled
                ? tr('Silenciar alertas', 'Mute alerts')
                : tr('Reactivar alertas', 'Unmute alerts')}
            </Button>
            {!project.alertsEnabled && (
              <Badge variant="secondary">{tr('Alertas silenciadas', 'Alerts muted')}</Badge>
            )}
          </div>
          <ErrorText error={toggleAlerts.error} />

          {showLogs && data?.running && (
            <LiveLogViewer
              url={api.appLogsUrl(project.id)}
              label={tr('Logs de la app', 'App logs')}
              hint={tr('los valores de las variables se ocultan', 'variable values are hidden')}
            />
          )}

          <QueryError query={alerts}>
            {tr('No se pudieron cargar las alertas: ', 'Could not load the alerts: ')}
          </QueryError>
          {alerts.data && alerts.data.length > 0 && (
            <div className="space-y-1">
              <p className="text-muted-foreground">{tr('Últimas alertas', 'Latest alerts')}</p>
              <ul className="divide-y rounded-md border">
                {alerts.data.slice(0, 10).map((a) => (
                  <li key={a.id} className="space-y-0.5 px-3 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline">{ALERT_LABELS[a.kind]}</Badge>
                        {!a.delivered && (
                          <span className="text-muted-foreground text-xs">
                            {tr('no enviada a Discord', 'not sent to Discord')}
                          </span>
                        )}
                      </span>
                      <span className="text-muted-foreground text-xs">
                        {formatDate(a.createdAt)}
                      </span>
                    </div>
                    <p className="text-xs break-words">
                      {a.message}{' '}
                      {a.deploymentId && (
                        <Link to={`/deployments/${a.deploymentId}`} className="underline">
                          {tr('Ver el deploy', 'View deploy')}
                        </Link>
                      )}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
