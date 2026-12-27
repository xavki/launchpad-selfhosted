import { tr } from '@launchpad/shared';
import { useState, type FormEvent } from 'react';
import { useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2, Pencil, Plus, Route, Trash2 } from 'lucide-react';
import {
  createExternalRouteSchema,
  type ExternalRoute,
  type ExternalRouteAction,
} from '@launchpad/shared';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ErrorText, QueryError } from '@/components/error-text';
import { PageHeading } from '@/components/page-heading';
import { TextField } from '@/components/text-field';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { api, ApiClientError } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { useFocusFirstError } from '@/lib/use-focus-first-error';

// Rutas externas: <subdominio> → un servicio de la VM que no despliega Launchpad (p. ej. el proxy de otra
// aplicación), por una red Docker dedicada. El worker crea la red y aplica la ruta; aquí se ve su estado, la
// IP fija de Caddy en esa red (para el trusted_proxies del destino) y el registro de cambios.

const ACTION_LABELS: Record<ExternalRouteAction, string> = {
  created: 'creada',
  updated: 'cambiada',
  deleted: 'borrada',
};

export function ExternalRoutesPage() {
  const routes = useQuery({
    queryKey: ['external-routes'],
    queryFn: api.listExternalRoutes,
    // El worker la aplica en segundo plano (job inmediato o reconciliación cada 30 s).
    refetchInterval: 5_000,
  });
  const audit = useQuery({
    queryKey: ['external-routes-audit'],
    queryFn: api.getExternalRouteAudit,
  });
  const [editing, setEditing] = useState<ExternalRoute | 'new' | null>(null);
  const [deleting, setDeleting] = useState<ExternalRoute | null>(null);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <PageHeading title={tr('Rutas externas', 'External routes')}>
          <Route className="size-5" />
          {tr(' Rutas externas', ' External routes')}
        </PageHeading>
        <Button onClick={() => setEditing('new')}>
          <Plus />
          {tr(' Nueva ruta', ' New route')}
        </Button>
      </div>
      <p className="text-muted-foreground text-sm">
        {tr(
          'Un subdominio de Launchpad que lleva a un servicio del servidor que no despliega Launchpad. Caddy pone el HTTPS (certificado comodín) y reenvía por una red dedicada, a la que solo se conecta Caddy por parte de Launchpad. Cada vez que Caddy recarga su configuración (un deploy, un cambio de ruta) se cortan las conexiones largas en curso (SSE, WebSockets): los clientes se reconectan solos.',
          'A Launchpad subdomain that points to a service on the server that Launchpad does not deploy. Caddy provides HTTPS (wildcard certificate) and forwards over a dedicated network, which Caddy is the only part of Launchpad to join. Every time Caddy reloads its configuration (a deploy, a route change) long-lived connections (SSE, WebSockets) are cut: clients reconnect on their own.',
        )}
      </p>

      {routes.isPending && (
        <p className="text-muted-foreground flex items-center gap-2 text-sm">
          <Loader2 className="size-4 animate-spin" />
          {tr(' Cargando rutas…', ' Loading routes…')}
        </p>
      )}
      <QueryError query={routes}>
        {tr('No se pudieron cargar las rutas: ', 'Could not load the routes: ')}
      </QueryError>
      {routes.data?.length === 0 && (
        <p className="text-muted-foreground text-sm">
          {tr('Todavía no hay rutas externas.', 'No external routes yet.')}
        </p>
      )}
      {routes.data?.map((r) => (
        <Card key={r.id}>
          <CardContent className="space-y-3 py-4 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <a
                href={r.url}
                target="_blank"
                rel="noreferrer"
                className="flex min-w-0 items-center gap-1 font-medium hover:underline"
              >
                <h2 className="min-w-0 font-medium break-all">{r.url}</h2>
                <ExternalLink className="size-3.5 shrink-0" />
              </a>
              <div className="flex items-center gap-1">
                <RouteStatus route={r} />
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setEditing(r)}
                  aria-label={`Editar ${r.subdomain}`}
                >
                  <Pencil />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setDeleting(r)}
                  aria-label={tr(`Borrar ${r.subdomain}`, `Delete ${r.subdomain}`)}
                >
                  <Trash2 />
                </Button>
              </div>
            </div>
            <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
              <dt className="text-muted-foreground">{tr('Destino', 'Target')}</dt>
              <dd className="font-mono break-all">
                {r.upstreamHost}:{r.upstreamPort}
              </dd>
              <dt className="text-muted-foreground">{tr('Red', 'Network')}</dt>
              <dd className="font-mono break-all">
                {r.networkName}
                {r.networkSubnet ? ` (${r.networkSubnet})` : ''}
              </dd>
              <dt className="text-muted-foreground">{tr('IP de Caddy', 'Caddy IP')}</dt>
              <dd className="font-mono break-words">
                {r.caddyIp ??
                  tr(
                    'pendiente (el worker crea la red)',
                    'pending (the worker creates the network)',
                  )}
              </dd>
            </dl>
            {r.error && <p className="text-destructive text-xs break-words">{r.error}</p>}
            <p className="text-muted-foreground text-xs break-words">
              {tr('En el servicio de destino: declara ', 'On the target service: declare ')}
              <code>{r.networkName}</code>
              {tr(
                ' como red externa en su compose y confía solo en ',
                ' as an external network in its compose file and trust only ',
              )}
              <code>{r.caddyIp ?? tr('la IP de Caddy', "Caddy's IP")}</code>
              {tr(
                ' como proxy (trusted_proxies) para tomar la IP del cliente de ',
                ' as a proxy (trusted_proxies) to get the client IP from ',
              )}
              <code>X-Forwarded-For</code>.
            </p>
          </CardContent>
        </Card>
      ))}

      <section className="space-y-2">
        <h2 className="text-lg font-medium">{tr('Registro de cambios', 'Change log')}</h2>
        <QueryError query={audit}>
          {tr('No se pudo cargar el registro: ', 'Could not load the log: ')}
        </QueryError>
        {audit.data?.length === 0 && (
          <p className="text-muted-foreground text-sm">
            {tr('Sin cambios todavía.', 'No changes yet.')}
          </p>
        )}
        {audit.data && audit.data.length > 0 && (
          <ul className="divide-y rounded-md border text-sm">
            {audit.data.map((e) => (
              <li
                key={e.id}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2"
              >
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <Badge variant="outline">{ACTION_LABELS[e.action]}</Badge>
                  <span className="font-mono text-xs break-all">{e.detail}</span>
                </span>
                <span className="text-muted-foreground text-xs">{formatDate(e.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <ExternalRouteFormDialog
        route={editing === 'new' ? undefined : (editing ?? undefined)}
        open={editing !== null}
        onOpenChange={(open) => !open && setEditing(null)}
      />
      <DeleteExternalRouteDialog route={deleting} onClose={() => setDeleting(null)} />
    </div>
  );
}

function RouteStatus({ route }: { route: ExternalRoute }) {
  if (route.error) return <Badge variant="destructive">{tr('no aplicada', 'not applied')}</Badge>;
  if (route.appliedAt)
    return (
      <Badge
        variant="secondary"
        className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
      >
        {tr('activa', 'active')}
      </Badge>
    );
  return <Badge variant="secondary">{tr('pendiente', 'pending')}</Badge>;
}

type FieldName = 'subdomain' | 'network' | 'upstreamHost' | 'upstreamPort';
type FieldErrors = Partial<Record<FieldName, string>>;

const FIELDS: { name: FieldName; label: string; placeholder: string; hint: string }[] = [
  {
    name: 'subdomain',
    label: tr('Subdominio', 'Subdomain'),
    placeholder: 'mi-servicio',
    hint: tr(
      'Puede ser uno reservado para proyectos (RESERVED_SUBDOMAINS), nunca uno de la plataforma',
      "It can be one reserved for projects (RESERVED_SUBDOMAINS), never one of the platform's",
    ),
  },
  {
    name: 'network',
    label: tr('Red dedicada', 'Dedicated network'),
    placeholder: 'mi-servicio',
    hint: tr(
      'Se crea como launchpad-ext-<nombre>; varias rutas pueden compartirla',
      'It is created as launchpad-ext-<name>; several routes can share it',
    ),
  },
  {
    name: 'upstreamHost',
    label: tr('Contenedor de destino', 'Target container'),
    placeholder: 'mi-servicio-proxy-1',
    hint: tr(
      'Nombre (o alias) del contenedor en esa red. Nunca una IP ni un contenedor de Launchpad',
      'Name (or alias) of the container on that network. Never an IP or a Launchpad container',
    ),
  },
  {
    name: 'upstreamPort',
    label: tr('Puerto', 'Port'),
    placeholder: '8080',
    hint: tr('Puerto HTTP del destino', 'HTTP port of the target'),
  },
];

function ExternalRouteFormDialog({
  route,
  open,
  onOpenChange,
}: {
  route?: ExternalRoute;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  // Guardando: cerrar el diálogo no cancelaría la petición.
  const saving = useIsMutating({ mutationKey: ['save-external-route'] }) > 0;
  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      {/* Un clic fuera, sin querer, perdería lo escrito. */}
      <DialogContent onInteractOutside={(event) => event.preventDefault()}>
        {open && <ExternalRouteForm route={route} onDone={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

function ExternalRouteForm({ route, onDone }: { route?: ExternalRoute; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [values, setValues] = useState<Record<FieldName, string>>({
    subdomain: route?.subdomain ?? '',
    network: route?.network ?? '',
    upstreamHost: route?.upstreamHost ?? '',
    upstreamPort: String(route?.upstreamPort ?? ''),
  });
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const form = useFocusFirstError(fieldErrors);

  const save = useMutation({
    mutationKey: ['save-external-route'],
    mutationFn: (input: Parameters<typeof api.createExternalRoute>[0]) =>
      route ? api.updateExternalRoute(route.id, input) : api.createExternalRoute(input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['external-routes'] });
      await queryClient.invalidateQueries({ queryKey: ['external-routes-audit'] });
      onDone();
    },
    onError: (error) => {
      if (error instanceof ApiClientError && error.body.issues) {
        setFieldErrors(toFieldErrors(error.body.issues));
      }
    },
  });

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    // El mismo esquema Zod que la API (packages/shared).
    const result = createExternalRouteSchema.safeParse({
      ...values,
      upstreamPort: Number(values.upstreamPort),
    });
    if (!result.success) {
      setFieldErrors(
        toFieldErrors(
          result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        ),
      );
      return;
    }
    setFieldErrors({});
    save.mutate(result.data);
  }

  // Los errores de un campo se ven junto a él; el resto, abajo.
  const byField = save.error instanceof ApiClientError && save.error.body.issues;

  return (
    <form ref={form} onSubmit={onSubmit} noValidate className="space-y-4">
      <DialogHeader>
        <DialogTitle>
          {route ? `Editar ${route.subdomain}` : tr('Nueva ruta externa', 'New external route')}
        </DialogTitle>
        <DialogDescription>
          {tr(
            'El worker crea la red, conecta Caddy con su IP fija y aplica la ruta cuando el destino esté conectado a la red.',
            'The worker creates the network, connects Caddy with its fixed IP and applies the route once the target is connected to the network.',
          )}
        </DialogDescription>
      </DialogHeader>
      {FIELDS.map((field) => (
        <TextField
          key={field.name}
          id={`ext-${field.name}`}
          label={field.label}
          placeholder={field.placeholder}
          hint={field.hint}
          type={field.name === 'upstreamPort' ? 'number' : 'text'}
          value={values[field.name]}
          error={fieldErrors[field.name]}
          onChange={(value) => setValues((v) => ({ ...v, [field.name]: value }))}
        />
      ))}
      <ErrorText error={byField ? null : save.error} />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone} disabled={save.isPending}>
          {tr('Cancelar', 'Cancel')}
        </Button>
        <Button type="submit" disabled={save.isPending}>
          {save.isPending && <Loader2 className="animate-spin" />}
          {route ? tr('Guardar cambios', 'Save changes') : tr('Crear ruta', 'Create route')}
        </Button>
      </DialogFooter>
    </form>
  );
}

function DeleteExternalRouteDialog({
  route,
  onClose,
}: {
  route: ExternalRoute | null;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteExternalRoute(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['external-routes'] });
      await queryClient.invalidateQueries({ queryKey: ['external-routes-audit'] });
      onClose();
    },
  });
  return (
    <ConfirmDialog
      open={route !== null}
      onClose={onClose}
      title={tr(`¿Borrar la ruta ${route?.subdomain}?`, `Delete the route ${route?.subdomain}?`)}
      confirmLabel={tr('Borrar', 'Delete')}
      destructive
      action={remove}
      onConfirm={() => route && remove.mutate(route.id)}
    >
      <span className="break-all">{route?.url}</span>
      {tr(' dejará de llevar a', ' will stop pointing to')}{' '}
      <span className="break-all">
        {route?.upstreamHost}:{route?.upstreamPort}
      </span>{' '}
      {tr('(responderá 404). La red ', '(it will return 404). The network ')}
      {route?.networkName}
      {tr(
        ' no se borra: el destino la usa en su compose.',
        ' is not deleted: the target uses it in its compose file.',
      )}
    </ConfirmDialog>
  );
}

function toFieldErrors(issues: { path: string; message: string }[]): FieldErrors {
  const errors: FieldErrors = {};
  for (const issue of issues) errors[issue.path as FieldName] ??= issue.message;
  return errors;
}
