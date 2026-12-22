import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, Loader2, Send } from 'lucide-react';
import { Link } from 'react-router';
import { ErrorText, QueryError } from '@/components/error-text';
import { PageHeading } from '@/components/page-heading';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { ALERT_LABELS } from '@/components/monitoring-section';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';

// Alertas: si Discord está configurado (el panel nunca ve la URL), «Enviar prueba» y el
// historial de todas las alertas.
export function AlertsPage() {
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: ['alerts-status'], queryFn: api.getAlertsStatus });
  const alerts = useQuery({
    queryKey: ['alerts'],
    queryFn: () => api.getAlerts(),
    refetchInterval: 15_000,
  });
  const test = useMutation({
    mutationFn: api.sendTestAlert,
    // El worker la envía en segundo plano: unos segundos después aparece en el historial.
    onSuccess: () =>
      setTimeout(() => void queryClient.invalidateQueries({ queryKey: ['alerts'] }), 3000),
  });

  return (
    <div className="space-y-6">
      <PageHeading title="Alertas">
        <Bell className="size-5" /> Alertas
      </PageHeading>
      <Card>
        <CardContent className="flex flex-wrap items-center justify-between gap-3 py-4 text-sm">
          <div>
            Discord: {status.isPending && <span className="text-muted-foreground">Cargando…</span>}
            <QueryError query={status}>no se pudo comprobar: </QueryError>
            {status.data?.discordConfigured && (
              <Badge
                variant="secondary"
                className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
              >
                configurado
              </Badge>
            )}
            {status.data?.discordConfigured === false && (
              <>
                <Badge variant="secondary">sin configurar</Badge>
                <p className="text-muted-foreground mt-1 text-xs">
                  Las alertas solo se ven aquí. Para recibirlas, pon la URL de un webhook de Discord
                  en <code>DISCORD_WEBHOOK_URL</code>, en el <code>.env</code> del servidor.
                </p>
              </>
            )}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => test.mutate()}
            disabled={test.isPending || status.data?.discordConfigured !== true}
          >
            {test.isPending ? <Loader2 className="animate-spin" /> : <Send />} Enviar prueba
          </Button>
        </CardContent>
      </Card>
      <ErrorText error={test.error} />
      {test.isSuccess && (
        <p role="status" className="text-muted-foreground text-sm">
          Prueba encolada: aparecerá abajo en unos segundos.
        </p>
      )}

      {alerts.isPending && (
        <p className="text-muted-foreground flex items-center gap-2 text-sm">
          <Loader2 className="size-4 animate-spin" /> Cargando alertas…
        </p>
      )}
      <QueryError query={alerts}>No se pudieron cargar las alertas: </QueryError>
      {alerts.data?.length === 0 && (
        <p className="text-muted-foreground text-sm">Todavía no hay alertas.</p>
      )}
      {alerts.data && alerts.data.length > 0 && (
        <ul className="divide-y rounded-md border text-sm">
          {alerts.data.map((a) => (
            <li key={a.id} className="space-y-0.5 px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <Badge variant="outline">{ALERT_LABELS[a.kind]}</Badge>
                  {a.projectId && a.projectName ? (
                    <Link to={`/projects/${a.projectId}`} className="font-medium hover:underline">
                      {a.projectName}
                    </Link>
                  ) : null}
                  {!a.delivered && (
                    <span className="text-muted-foreground text-xs">no enviada a Discord</span>
                  )}
                </span>
                <span className="text-muted-foreground text-xs">{formatDate(a.createdAt)}</span>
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
      )}
    </div>
  );
}
