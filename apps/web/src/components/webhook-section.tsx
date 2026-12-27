import { tr } from '@launchpad/shared';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Copy, KeyRound, Loader2, Webhook } from 'lucide-react';
import type { Project, WebhookOutcome } from '@launchpad/shared';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ErrorText, QueryError } from '@/components/error-text';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';

const OUTCOME_LABELS: Record<WebhookOutcome, string> = {
  processing: tr('En proceso', 'In progress'),
  ping: tr('Ping (configuración correcta)', 'Ping (setup is correct)'),
  queued: tr('Deploy encolado', 'Deploy queued'),
  coalesced: tr(
    'Se desplegará al terminar lo que hay en curso',
    'Will deploy when the current work finishes',
  ),
  ignored_event: tr('Evento ignorado', 'Event ignored'),
  ignored_ref: tr('Otra rama o tag', 'Another branch or tag'),
  ignored_deleted: tr('Rama borrada', 'Branch deleted'),
  repo_mismatch: tr('Repositorio distinto', 'Different repository'),
  auto_deploy_off: tr('Deploy automático desactivado', 'Automatic deploy disabled'),
  project_stopped: tr('Proyecto parado', 'Project stopped'),
  invalid_payload: tr('Payload inválido', 'Invalid payload'),
  queue_unavailable: tr('Cola no disponible', 'Queue not available'),
};

function CopyButton({ value, label }: { value: string; label: string }) {
  const [result, setResult] = useState<'copied' | 'failed' | null>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setResult('copied');
      setTimeout(() => setResult(null), 1500);
    } catch {
      // Permiso denegado, o sin HTTPS (ahí navigator.clipboard ni existe).
      setResult('failed');
    }
  }

  return (
    <span className="flex shrink-0 items-center gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-label={label}
        onClick={() => void copy()}
      >
        {result === 'copied' ? <Check /> : <Copy />}
      </Button>
      <span role="status" className="text-xs empty:hidden">
        {result === 'copied' && tr('Copiado', 'Copied')}
        {result === 'failed' &&
          tr('No se pudo copiar: selecciónalo a mano', 'Could not copy: select it by hand')}
      </span>
    </span>
  );
}

export function WebhookSection({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  // El secreto solo existe en memoria del navegador tras generarlo: la API no vuelve a darlo.
  const [secret, setSecret] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<'rotate' | 'disable' | null>(null);
  const webhook = useQuery({
    queryKey: ['webhook', project.id],
    queryFn: () => api.getWebhook(project.id),
    refetchInterval: 10_000,
  });

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['webhook', project.id] }),
      queryClient.invalidateQueries({ queryKey: ['project', project.id] }),
    ]);
  const generate = useMutation({
    mutationFn: () => api.createWebhookSecret(project.id),
    onSuccess: async (result) => {
      setSecret(result.secret);
      await refresh();
      setConfirming(null);
    },
  });
  const disable = useMutation({
    mutationFn: () => api.deleteWebhookSecret(project.id),
    onSuccess: async () => {
      setSecret(null);
      await refresh();
      setConfirming(null);
    },
  });
  const toggleAuto = useMutation({
    mutationFn: (autoDeploy: boolean) => api.updateProject(project.id, { autoDeploy }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['project', project.id] }),
  });

  // Sin datos (cargando o con error) no se sabe si hay webhook: no se dice que falte ni se ofrece generar un
  // secreto, porque si ya había uno lo cambiaría y los push dejarían de desplegar.
  const info = webhook.data;

  return (
    <section className="space-y-3">
      <h2 className="flex items-center gap-2 text-lg font-medium">
        <Webhook className="size-4" />
        {tr(' Webhook de GitHub', ' GitHub webhook')}
      </h2>
      <Card>
        <CardContent className="space-y-4 py-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              {webhook.isPending && (
                <span className="text-muted-foreground flex items-center gap-2">
                  <Loader2 className="size-4 animate-spin" />
                  {tr(' Cargando…', ' Loading…')}
                </span>
              )}
              <QueryError query={webhook}>
                {tr('No se pudo cargar el webhook: ', 'Could not load the webhook: ')}
              </QueryError>
              {info && !info.configured && (
                <Badge variant="secondary">{tr('Sin configurar', 'Not configured')}</Badge>
              )}
              {info?.configured && !info.verifiedAt && (
                <Badge variant="secondary">
                  {tr('Configurado (sin ping todavía)', 'Configured (no ping yet)')}
                </Badge>
              )}
              {info?.configured && info.verifiedAt && (
                <Badge
                  variant="secondary"
                  className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                >
                  {tr('Verificado ', 'Verified ')}
                  {formatDate(info.verifiedAt)}
                </Badge>
              )}
            </div>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={project.autoDeploy}
                disabled={toggleAuto.isPending}
                onChange={(event) => toggleAuto.mutate(event.target.checked)}
              />
              <span>
                {tr('Deploy automático con cada push a ', 'Automatic deploy on every push to ')}
                <code>{project.branch}</code>
              </span>
            </label>
          </div>
          <ErrorText error={toggleAuto.error} />

          {info && (
            <div className="space-y-1">
              <p className="text-muted-foreground">Payload URL</p>
              <div className="flex flex-wrap items-center gap-2">
                <code className="bg-muted min-w-0 flex-1 rounded px-2 py-1 break-all">
                  {info.url}
                </code>
                <CopyButton value={info.url} label={tr('Copiar URL', 'Copy URL')} />
              </div>
            </div>
          )}

          {secret && (
            <div className="space-y-1 rounded-md border border-amber-500/50 p-3">
              <p className="font-medium">
                {tr(
                  'Secreto (solo se muestra ahora: cópialo en GitHub)',
                  'Secret (shown only now: copy it into GitHub)',
                )}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <code className="bg-muted min-w-0 flex-1 rounded px-2 py-1 break-all">
                  {secret}
                </code>
                <CopyButton value={secret} label={tr('Copiar secreto', 'Copy secret')} />
              </div>
            </div>
          )}

          {info && (
            <p className="text-muted-foreground">
              {tr('En GitHub: ', 'On GitHub: ')}
              <em>Settings → Webhooks → Add webhook</em>
              {tr(
                '. Payload URL la de arriba, Content type ',
                '. Payload URL: the one above, Content type ',
              )}
              <code>application/json</code>
              {tr(
                ', el secreto generado y solo el evento',
                ', the generated secret and only this event:',
              )}{' '}
              <em>push</em>.
            </p>
          )}

          {info && (
            <div className="flex flex-wrap gap-2">
              {info.configured ? (
                <>
                  <Button variant="outline" onClick={() => setConfirming('rotate')}>
                    <KeyRound />
                    {tr(' Rotar secreto', ' Rotate secret')}
                  </Button>
                  <Button variant="outline" onClick={() => setConfirming('disable')}>
                    {tr('Desactivar webhook', 'Disable webhook')}
                  </Button>
                </>
              ) : (
                <Button
                  variant="outline"
                  onClick={() => generate.mutate()}
                  disabled={generate.isPending}
                >
                  {generate.isPending ? <Loader2 className="animate-spin" /> : <KeyRound />}
                  {tr('Generar secreto', 'Generate secret')}
                </Button>
              )}
            </div>
          )}
          {confirming === null && <ErrorText error={generate.error} />}

          {info && info.deliveries.length > 0 && (
            <div className="space-y-1">
              <p className="text-muted-foreground">{tr('Últimas entregas', 'Latest deliveries')}</p>
              <ul className="divide-y rounded-md border">
                {info.deliveries.map((d) => (
                  <li
                    key={d.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                  >
                    <span className="min-w-0 break-words">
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

      <ConfirmDialog
        open={confirming === 'rotate'}
        onClose={() => setConfirming(null)}
        title={tr('¿Rotar el secreto del webhook?', 'Rotate the webhook secret?')}
        confirmLabel={tr('Rotar secreto', 'Rotate secret')}
        action={generate}
        onConfirm={() => generate.mutate()}
      >
        {tr(
          'El secreto actual deja de valer al instante: los push a ',
          'The current secret stops working immediately: pushes to ',
        )}
        <code>{project.branch}</code>
        {tr(
          ' no se desplegarán hasta que lo cambies en GitHub por el nuevo, que solo se enseña una vez.',
          ' will not be deployed until you replace it on GitHub with the new one, which is only shown once.',
        )}
      </ConfirmDialog>
      <ConfirmDialog
        open={confirming === 'disable'}
        onClose={() => setConfirming(null)}
        title={tr('¿Desactivar el webhook?', 'Disable the webhook?')}
        confirmLabel={tr('Desactivar webhook', 'Disable webhook')}
        destructive
        action={disable}
        onConfirm={() => disable.mutate()}
      >
        {tr('Se borra el secreto y los push a ', 'The secret is deleted and pushes to ')}
        <code>{project.branch}</code>
        {tr(
          ' dejarán de desplegarse. GitHub recibirá un error 401 en cada entrega: borra también el webhook allí.',
          ' will stop deploying. GitHub will get a 401 error on every delivery: delete the webhook there too.',
        )}
      </ConfirmDialog>
    </section>
  );
}
