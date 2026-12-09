import { useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2, Pencil, Plus, Route, Trash2 } from 'lucide-react';
import {
  createExternalRouteSchema,
  type ExternalRoute,
  type ExternalRouteAction,
} from '@launchpad/shared';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api, ApiClientError, errorMessage } from '@/lib/api';
import { formatDate } from '@/lib/format';

// Rutas externas: <subdominio> → un servicio de la VM que no despliega Launchpad (p. ej. el proxy de
// Nebula), por una red Docker dedicada. El worker crea la red y aplica la ruta; aquí se ve su estado, la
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
        <h1 className="flex items-center gap-2 text-2xl font-semibold">
          <Route className="size-5" /> Rutas externas
        </h1>
        <Button onClick={() => setEditing('new')}>
          <Plus /> Nueva ruta
        </Button>
      </div>
      <p className="text-muted-foreground text-sm">
        Un subdominio de Launchpad que lleva a un servicio de la VM que no despliega Launchpad.
        Caddy pone el HTTPS (certificado comodín) y reenvía por una red dedicada, a la que solo se
        conecta Caddy por parte de Launchpad. Cada vez que Caddy recarga su configuración (un
        deploy, un cambio de ruta) se cortan las conexiones largas en curso (SSE, WebSockets): los
        clientes se reconectan solos.
      </p>

      {routes.isError && <p className="text-destructive text-sm">{errorMessage(routes.error)}</p>}
      {routes.data?.length === 0 && (
        <p className="text-muted-foreground text-sm">Todavía no hay rutas externas.</p>
      )}
      {routes.data?.map((r) => (
        <Card key={r.id}>
          <CardContent className="space-y-3 py-4 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <a
                href={r.url}
                target="_blank"
                rel="noreferrer"
                className="flex items-center gap-1 font-medium hover:underline"
              >
                {r.url} <ExternalLink className="size-3.5" />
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
                  aria-label={`Borrar ${r.subdomain}`}
                >
                  <Trash2 />
                </Button>
              </div>
            </div>
            <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
              <dt className="text-muted-foreground">Destino</dt>
              <dd className="font-mono break-all">
                {r.upstreamHost}:{r.upstreamPort}
              </dd>
              <dt className="text-muted-foreground">Red</dt>
              <dd className="font-mono break-all">
                {r.networkName}
                {r.networkSubnet ? ` (${r.networkSubnet})` : ''}
              </dd>
              <dt className="text-muted-foreground">IP de Caddy</dt>
              <dd className="font-mono">{r.caddyIp ?? 'pendiente (el worker crea la red)'}</dd>
            </dl>
            {r.error && <p className="text-destructive text-xs break-words">{r.error}</p>}
            <p className="text-muted-foreground text-xs">
              En el servicio de destino: declara <code>{r.networkName}</code> como red externa en su
              compose y confía solo en <code>{r.caddyIp ?? 'la IP de Caddy'}</code> como proxy
              (trusted_proxies) para tomar la IP del cliente de <code>X-Forwarded-For</code>.
            </p>
          </CardContent>
        </Card>
      ))}

      <section className="space-y-2">
        <h2 className="text-lg font-medium">Registro de cambios</h2>
        {audit.data?.length === 0 && (
          <p className="text-muted-foreground text-sm">Sin cambios todavía.</p>
        )}
        {audit.data && audit.data.length > 0 && (
          <ul className="divide-y rounded-md border text-sm">
            {audit.data.map((e) => (
              <li
                key={e.id}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2"
              >
                <span className="flex items-center gap-2">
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
  if (route.error) return <Badge variant="destructive">no aplicada</Badge>;
  if (route.appliedAt)
    return (
      <Badge
        variant="secondary"
        className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
      >
        activa
      </Badge>
    );
  return <Badge variant="secondary">pendiente</Badge>;
}

type FieldName = 'subdomain' | 'network' | 'upstreamHost' | 'upstreamPort';
type FieldErrors = Partial<Record<FieldName, string>>;

const FIELDS: { name: FieldName; label: string; placeholder: string; hint: string }[] = [
  {
    name: 'subdomain',
    label: 'Subdominio',
    placeholder: 'mi-servicio',
    hint: 'Puede ser uno reservado para proyectos (RESERVED_SUBDOMAINS), nunca uno de la plataforma',
  },
  {
    name: 'network',
    label: 'Red dedicada',
    placeholder: 'mi-servicio',
    hint: 'Se crea como launchpad-ext-<nombre>; varias rutas pueden compartirla',
  },
  {
    name: 'upstreamHost',
    label: 'Contenedor de destino',
    placeholder: 'mi-servicio-proxy-1',
    hint: 'Nombre (o alias) del contenedor en esa red. Nunca una IP ni un contenedor de Launchpad',
  },
  { name: 'upstreamPort', label: 'Puerto', placeholder: '8080', hint: 'Puerto HTTP del destino' },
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
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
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

  const save = useMutation({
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

  const generalError =
    save.isError && !(save.error instanceof ApiClientError && save.error.body.issues)
      ? errorMessage(save.error)
      : null;

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      <DialogHeader>
        <DialogTitle>{route ? `Editar ${route.subdomain}` : 'Nueva ruta externa'}</DialogTitle>
        <DialogDescription>
          El worker crea la red, conecta Caddy con su IP fija y aplica la ruta cuando el destino
          esté conectado a la red.
        </DialogDescription>
      </DialogHeader>
      {FIELDS.map((field) => {
        const error = fieldErrors[field.name];
        return (
          <div key={field.name} className="space-y-1.5">
            <Label htmlFor={`ext-${field.name}`}>{field.label}</Label>
            <Input
              id={`ext-${field.name}`}
              type={field.name === 'upstreamPort' ? 'number' : 'text'}
              placeholder={field.placeholder}
              value={values[field.name]}
              onChange={(e) => setValues((v) => ({ ...v, [field.name]: e.target.value }))}
              aria-invalid={error ? true : undefined}
              aria-describedby={`ext-${field.name}-help`}
            />
            <p
              id={`ext-${field.name}-help`}
              className={error ? 'text-destructive text-xs' : 'text-muted-foreground text-xs'}
            >
              {error ?? field.hint}
            </p>
          </div>
        );
      })}
      {generalError && (
        <p role="alert" className="text-destructive text-sm">
          {generalError}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone}>
          Cancelar
        </Button>
        <Button type="submit" disabled={save.isPending}>
          {save.isPending && <Loader2 className="animate-spin" />}
          {route ? 'Guardar cambios' : 'Crear ruta'}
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
    <AlertDialog open={route !== null} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>¿Borrar la ruta {route?.subdomain}?</AlertDialogTitle>
          <AlertDialogDescription>
            {route?.url} dejará de llevar a {route?.upstreamHost}:{route?.upstreamPort} (responderá
            404). La red {route?.networkName} no se borra: el destino la usa en su compose.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {remove.isError && <p className="text-destructive text-sm">{errorMessage(remove.error)}</p>}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancelar</AlertDialogCancel>
          <Button
            variant="destructive"
            onClick={() => route && remove.mutate(route.id)}
            disabled={remove.isPending}
          >
            {remove.isPending && <Loader2 className="animate-spin" />} Borrar
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function toFieldErrors(issues: { path: string; message: string }[]): FieldErrors {
  const errors: FieldErrors = {};
  for (const issue of issues) errors[issue.path as FieldName] ??= issue.message;
  return errors;
}
