import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, KeyRound, Loader2, Webhook } from 'lucide-react';
import type { Project, WebhookOutcome } from '@launchpad/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { api, errorMessage } from '@/lib/api';
import { formatDate } from '@/lib/format';

const OUTCOME_LABELS: Record<WebhookOutcome, string> = {
  processing: 'En proceso',
  ping: 'Ping (configuración correcta)',
  queued: 'Deploy encolado',
  coalesced: 'Agrupado con el deploy en curso',
  ignored_event: 'Evento ignorado',
  ignored_ref: 'Otra rama o tag',
  ignored_deleted: 'Rama borrada',
  repo_mismatch: 'Repositorio distinto',
  auto_deploy_off: 'Deploy automático desactivado',
  project_stopped: 'Proyecto parado',
  invalid_payload: 'Payload inválido',
  queue_unavailable: 'Cola no disponible',
};

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-label={label}
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <Check /> : <Copy />}
    </Button>
  );
}

export function WebhookSection({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  // El secreto solo existe en memoria del navegador tras generarlo: la API no vuelve a darlo.
  const [secret, setSecret] = useState<string | null>(null);
  const webhook = useQuery({
    queryKey: ['webhook', project.id],
    queryFn: () => api.getWebhook(project.id),
    refetchInterval: 10_000,
  });

  const generate = useMutation({
    mutationFn: () => api.createWebhookSecret(project.id),
    onSuccess: (result) => {
      setSecret(result.secret);
      void queryClient.invalidateQueries({ queryKey: ['webhook', project.id] });
      void queryClient.invalidateQueries({ queryKey: ['project', project.id] });
    },
  });
  const disable = useMutation({
    mutationFn: () => api.deleteWebhookSecret(project.id),
    onSuccess: () => {
      setSecret(null);
      void queryClient.invalidateQueries({ queryKey: ['webhook', project.id] });
      void queryClient.invalidateQueries({ queryKey: ['project', project.id] });
    },
  });
  const toggleAuto = useMutation({
    mutationFn: (autoDeploy: boolean) => api.updateProject(project.id, { autoDeploy }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['project', project.id] }),
  });

  const info = webhook.data;
  const error = generate.error ?? disable.error ?? toggleAuto.error;

  return (
    <section className="space-y-3">
      <h2 className="flex items-center gap-2 text-lg font-medium">
        <Webhook className="size-4" /> Webhook de GitHub
      </h2>
      <Card>
        <CardContent className="space-y-4 py-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {info?.configured ? (
                info.verifiedAt ? (
                  <Badge
                    variant="secondary"
                    className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  >
                    Verificado {formatDate(info.verifiedAt)}
                  </Badge>
                ) : (
                  <Badge variant="secondary">Configurado (sin ping todavía)</Badge>
                )
              ) : (
                <Badge variant="secondary">Sin configurar</Badge>
              )}
            </div>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={project.autoDeploy}
                disabled={toggleAuto.isPending}
                onChange={(event) => toggleAuto.mutate(event.target.checked)}
              />
              Deploy automático con cada push a <code>{project.branch}</code>
            </label>
          </div>

          {info && (
            <div className="space-y-1">
              <p className="text-muted-foreground">Payload URL</p>
              <div className="flex items-center gap-2">
                <code className="bg-muted min-w-0 flex-1 truncate rounded px-2 py-1">
                  {info.url}
                </code>
                <CopyButton value={info.url} label="Copiar URL" />
              </div>
            </div>
          )}

          {secret && (
            <div className="space-y-1 rounded-md border border-amber-500/50 p-3">
              <p className="font-medium">Secreto (solo se muestra ahora: cópialo en GitHub)</p>
              <div className="flex items-center gap-2">
                <code className="bg-muted min-w-0 flex-1 truncate rounded px-2 py-1">{secret}</code>
                <CopyButton value={secret} label="Copiar secreto" />
              </div>
            </div>
          )}

          <p className="text-muted-foreground">
            En GitHub: <em>Settings → Webhooks → Add webhook</em>. Payload URL la de arriba, Content
            type <code>application/json</code>, el secreto generado y solo el evento <em>push</em>.
          </p>

          <div className="flex flex-wrap gap-2">
            <Button
              variant="outline"
              onClick={() => generate.mutate()}
              disabled={generate.isPending}
            >
              {generate.isPending ? <Loader2 className="animate-spin" /> : <KeyRound />}
              {info?.configured ? 'Rotar secreto' : 'Generar secreto'}
            </Button>
            {info?.configured && (
              <Button
                variant="outline"
                onClick={() => disable.mutate()}
                disabled={disable.isPending}
              >
                Desactivar webhook
              </Button>
            )}
          </div>
          {error && (
            <p className="text-destructive" role="alert">
              {errorMessage(error)}
            </p>
          )}

          {info && info.deliveries.length > 0 && (
            <div className="space-y-1">
              <p className="text-muted-foreground">Últimas entregas</p>
              <ul className="divide-y rounded-md border">
                {info.deliveries.map((d) => (
                  <li
                    key={d.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                  >
                    <span>
                      <code>{d.event}</code>{' '}
                      {d.ref && <span className="text-muted-foreground">{d.ref}</span>}{' '}
                      {d.afterSha && (
                        <code className="text-muted-foreground">{d.afterSha.slice(0, 7)}</code>
                      )}
                    </span>
                    <span className="text-muted-foreground text-xs">
                      {OUTCOME_LABELS[d.outcome]} · {formatDate(d.receivedAt)}
                    </span>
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
