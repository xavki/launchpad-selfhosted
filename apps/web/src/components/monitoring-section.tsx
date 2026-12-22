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
  deploy_failed: 'Deploy fallido',
  container_down: 'Contenedor caído',
  restart_loop: 'Reinicios repetidos',
  test: 'Prueba',
  db_down: 'Base de datos caída',
  backup_failed: 'Copia de seguridad fallida',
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
        <Activity className="size-4" /> Monitorización
      </h2>
      <Card>
        <CardContent className="space-y-4 py-4 text-sm">
          {metrics.isPending && (
            <p className="text-muted-foreground flex items-center gap-2">
              <Loader2 className="size-4 animate-spin" /> Cargando métricas…
            </p>
          )}
          <QueryError query={metrics}>No se pudieron cargar las métricas: </QueryError>
          {data && !data.running && (
            <p className="text-muted-foreground">El proyecto no está en marcha: no hay métricas.</p>
          )}

          {data?.lastExit && (
            <div
              role="alert"
              className={`flex items-start gap-2 rounded-md border p-3 ${data.lastExit.oomKilled ? 'border-destructive/50 text-destructive' : 'border-amber-500/50 text-amber-800 dark:text-amber-300'}`}
            >
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>
                <strong>
                  Última caída ({formatDate(new Date(data.lastExit.ts).toISOString())}):
                </strong>{' '}
                {describeExit(data.lastExit)}.
              </span>
            </div>
          )}

          {data?.running && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Tile
                title="Salud"
                value={
                  !latest
                    ? '—'
                    : // Solo si lo dice la muestra: las de un worker anterior no traen el campo.
                      latest.containerRunning === false
                      ? 'Contenedor parado'
                      : HEALTH_LABELS[latest.health]
                }
              />
              <Tile title="Reinicios" value={latest ? String(latest.restartCount) : '—'} />
              <Tile
                title="CPU (100 % = un núcleo)"
                value={latest ? formatPercent(latest.cpuPercent) : '—'}
              >
                <Sparkline
                  label="CPU"
                  points={series.map((p) => ({ ts: p.ts, value: p.cpuPercent }))}
                  format={formatPercent}
                />
              </Tile>
              <Tile
                title="Memoria"
                value={
                  latest
                    ? `${formatBytes(latest.memoryBytes)} / ${formatBytes(latest.memoryLimitBytes)}`
                    : '—'
                }
              >
                <Sparkline
                  label="Memoria"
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
                ? `Sin datos nuevos desde hace ${formatElapsed(sampleAge)}: puede que el worker esté parado y esto ya no sea cierto.`
                : `Actualizado hace ${formatElapsed(sampleAge)}`}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {data?.running && (
              <Button variant="outline" size="sm" onClick={() => setShowLogs((v) => !v)}>
                <ScrollText /> {showLogs ? 'Ocultar logs' : 'Ver logs en directo'}
              </Button>
            )}
            <Button
              variant="outline"
              size="sm"
              disabled={toggleAlerts.isPending}
              onClick={() => toggleAlerts.mutate(!project.alertsEnabled)}
            >
              {project.alertsEnabled ? <BellOff /> : <Bell />}
              {project.alertsEnabled ? 'Silenciar alertas' : 'Reactivar alertas'}
            </Button>
            {!project.alertsEnabled && <Badge variant="secondary">Alertas silenciadas</Badge>}
          </div>
          <ErrorText error={toggleAlerts.error} />

          {showLogs && data?.running && (
            <LiveLogViewer
              url={api.appLogsUrl(project.id)}
              label="Logs de la app"
              hint="los valores de las variables se ocultan"
            />
          )}

          <QueryError query={alerts}>No se pudieron cargar las alertas: </QueryError>
          {alerts.data && alerts.data.length > 0 && (
            <div className="space-y-1">
              <p className="text-muted-foreground">Últimas alertas</p>
              <ul className="divide-y rounded-md border">
                {alerts.data.slice(0, 10).map((a) => (
                  <li key={a.id} className="space-y-0.5 px-3 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="flex flex-wrap items-center gap-2">
                        <Badge variant="outline">{ALERT_LABELS[a.kind]}</Badge>
                        {!a.delivered && (
                          <span className="text-muted-foreground text-xs">
                            no enviada a Discord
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
                          Ver el deploy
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
