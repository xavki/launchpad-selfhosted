import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Loader2,
  ScrollText,
  Server,
} from 'lucide-react';
import { Link } from 'react-router';
import type { ServiceGroup, ServicesResponse, ServiceWarning } from '@launchpad/shared';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ErrorText, QueryError } from '@/components/error-text';
import { LiveLogViewer, Tile } from '@/components/live-logs';
import { PageHeading } from '@/components/page-heading';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { api } from '@/lib/api';
import { formatBytes, formatDate, formatPercent } from '@/lib/format';
import { containerStateLabel, healthLabel } from '@/lib/labels';

// «Servicios del servidor», SOLO LECTURA: todos los contenedores de la máquina. No hay botones para
// arrancar, parar ni borrar. De los contenedores ajenos solo llega una lista blanca de campos
// (nunca variables de entorno, comandos ni rutas del host). Sus logs, y los de la plataforma, están
// desactivados hasta que se activan uno a uno aceptando que Launchpad no puede ocultar sus secretos.

type Service = ServicesResponse['services'][number];

const GROUPS: { group: ServiceGroup; title: string; hint: string }[] = [
  { group: 'launchpad-app', title: 'Launchpad · apps', hint: 'Desplegadas por Launchpad' },
  {
    group: 'launchpad-db',
    title: 'Launchpad · bases de datos',
    hint: 'PostgreSQL gestionado de cada proyecto (red interna, sin puertos publicados)',
  },
  {
    group: 'platform',
    title: 'Launchpad · plataforma',
    hint: 'Reconocidos por su nombre (solo visual: no tienen ningún permiso especial)',
  },
  { group: 'external', title: 'Ajenos a Launchpad', hint: 'Otros servicios de la máquina' },
];

const WARNING_TEXT: Record<ServiceWarning, string> = {
  'port-all-interfaces': 'Puerto publicado en todas las interfaces (accesible desde fuera)',
  'docker-socket': 'Monta el socket de Docker (equivale a root en el host)',
  privileged: 'Contenedor privilegiado',
  'host-network': 'Usa la red del host (sin aislamiento de red)',
};

function ServiceRow({
  service,
  onEnableLogs,
}: {
  service: Service;
  onEnableLogs: (name: string) => void;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  const disable = useMutation({
    mutationFn: () => api.disableServiceLogs(service.name),
    onSuccess: () => {
      setShowLogs(false);
      void queryClient.invalidateQueries({ queryKey: ['services'] });
      void queryClient.invalidateQueries({ queryKey: ['service-log-audit'] });
    },
  });
  const running = service.state === 'running';
  return (
    <li className="space-y-2 px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          className="flex min-w-0 flex-wrap items-center gap-2 text-left"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          {open ? (
            <ChevronDown className="size-4 shrink-0" />
          ) : (
            <ChevronRight className="size-4 shrink-0" />
          )}
          <code className="min-w-0 font-medium break-all">{service.name}</code>
          <Badge
            variant="secondary"
            className={running ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : ''}
          >
            {containerStateLabel(service.state)}
          </Badge>
          {service.health !== 'none' && (
            <Badge variant="outline">{healthLabel(service.health)}</Badge>
          )}
          {service.warnings.length > 0 && (
            <Badge
              variant="secondary"
              className="bg-amber-500/15 text-amber-800 dark:text-amber-300"
            >
              <AlertTriangle /> {service.warnings.length}
              <span className="sr-only">avisos de seguridad</span>
            </Badge>
          )}
        </button>
        <span className="text-muted-foreground text-xs tabular-nums">
          {service.cpuPercent !== null ? `${formatPercent(service.cpuPercent)} CPU · ` : ''}
          {service.memoryBytes !== null ? `${formatBytes(service.memoryBytes)} RAM · ` : ''}
          {service.restartCount} reinicios
        </span>
      </div>
      {open && (
        <div className="space-y-2 pl-6 text-xs break-words">
          <p>
            <span className="text-muted-foreground">Imagen:</span> <code>{service.image}</code>
            {service.composeProject && (
              <>
                {' '}
                · <span className="text-muted-foreground">Compose:</span>{' '}
                <code>
                  {service.composeProject}/{service.composeService}
                </code>
              </>
            )}{' '}
            · <span className="text-muted-foreground">Disco:</span>{' '}
            {formatBytes(service.sizeRwBytes)} propios / {formatBytes(service.sizeRootFsBytes)}{' '}
            total
          </p>
          {service.oomKilled && (
            <p className="text-destructive">Última salida por falta de memoria (OOM)</p>
          )}
          {service.exitCode !== null && !running && (
            <p className="text-muted-foreground">Código de salida: {service.exitCode}</p>
          )}
          {service.warnings.map((w) => (
            <p key={w} className="flex items-center gap-1.5 text-amber-800 dark:text-amber-300">
              <AlertTriangle className="size-3.5" /> {WARNING_TEXT[w]}
            </p>
          ))}
          <p>
            <span className="text-muted-foreground">Puertos:</span>{' '}
            {service.ports.length === 0
              ? 'ninguno publicado'
              : service.ports.map((p) => (
                  <code
                    key={`${p.hostIp}:${p.hostPort}/${p.protocol}`}
                    className={`mr-2 ${p.allInterfaces ? 'text-amber-800 dark:text-amber-300' : ''}`}
                  >
                    {p.hostIp || '0.0.0.0'}:{p.hostPort}→{p.containerPort}/{p.protocol}
                  </code>
                ))}
          </p>
          <p>
            <span className="text-muted-foreground">Redes:</span>{' '}
            {service.networks.join(', ') || '—'}
          </p>
          {service.mounts.length > 0 && (
            <p>
              <span className="text-muted-foreground">Montajes (destino):</span>{' '}
              {service.mounts.map((m) => `${m.destination} (${m.type})`).join(', ')}
            </p>
          )}
          {service.group === 'launchpad-app' || service.group === 'launchpad-db' ? (
            <p className="text-muted-foreground">
              Sus logs, con{' '}
              {service.group === 'launchpad-db' ? 'la contraseña' : 'los valores de las variables'}{' '}
              ocultos, están en la página del proyecto.{' '}
              <Link to="/" className="underline">
                Ir a proyectos
              </Link>
            </p>
          ) : service.logsEnabled ? (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-2">
                {running && (
                  <Button variant="outline" size="sm" onClick={() => setShowLogs((v) => !v)}>
                    <ScrollText /> {showLogs ? 'Ocultar logs' : 'Ver logs'}
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => disable.mutate()}
                  disabled={disable.isPending}
                >
                  Desactivar logs
                </Button>
              </div>
              <ErrorText error={disable.error} />
              <p className="text-amber-800 dark:text-amber-300">
                Sin ocultación: Launchpad no conoce los secretos de este contenedor.
              </p>
              {showLogs && running && (
                <LiveLogViewer
                  url={api.serviceLogsUrl(service.name)}
                  label={`Logs de ${service.name}`}
                  hint="tal cual, sin ocultar nada"
                />
              )}
            </div>
          ) : (
            <Button variant="outline" size="sm" onClick={() => onEnableLogs(service.name)}>
              Activar logs…
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

export function ServicesPage() {
  const queryClient = useQueryClient();
  const services = useQuery({
    queryKey: ['services'],
    queryFn: api.getServices,
    refetchInterval: 15_000,
  });
  const audit = useQuery({ queryKey: ['service-log-audit'], queryFn: api.getServiceLogAudit });
  const [confirming, setConfirming] = useState<string | null>(null);
  const enable = useMutation({
    mutationFn: (name: string) => api.enableServiceLogs(name),
    onSuccess: async () => {
      void queryClient.invalidateQueries({ queryKey: ['service-log-audit'] });
      await queryClient.invalidateQueries({ queryKey: ['services'] });
      setConfirming(null);
    },
  });

  const data = services.data;
  const host = data?.host ?? null;
  const exposed = (data?.services ?? []).filter((s) => s.warnings.length > 0);

  return (
    <div className="space-y-6">
      <PageHeading title="Servidor">
        <Server className="size-5" /> Servidor
      </PageHeading>
      {services.isPending && (
        <p className="text-muted-foreground flex items-center gap-2 text-sm">
          <Loader2 className="size-4 animate-spin" /> Cargando…
        </p>
      )}
      <QueryError query={services}>No se pudieron cargar los servicios: </QueryError>
      {data && data.ts === null && (
        <p className="text-muted-foreground text-sm">
          El worker aún no ha enviado datos (cada 15 s).
        </p>
      )}

      {host && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Tile title="CPU (carga media 1 min)" value={`${host.cpuApproxPercent.toFixed(0)} %`}>
            <Note>{host.cpus} núcleos · aproximado</Note>
          </Tile>
          <Tile
            title="Memoria"
            value={`${formatBytes(host.memoryTotalBytes - host.memoryFreeBytes)} / ${formatBytes(host.memoryTotalBytes)}`}
          >
            <Note>aproximado</Note>
          </Tile>
          <Tile
            title="Disco"
            value={
              host.diskTotalBytes
                ? `${formatBytes(host.diskTotalBytes - (host.diskFreeBytes ?? 0))} / ${formatBytes(host.diskTotalBytes)}`
                : '—'
            }
          >
            <Note>
              {data?.disk
                ? `Docker: imágenes ${formatBytes(data.disk.imagesBytes)}, volúmenes ${formatBytes(data.disk.volumesBytes)}, caché ${formatBytes(data.disk.buildCacheBytes)}`
                : 'aproximado'}
            </Note>
          </Tile>
          <Tile title="Docker" value={host.dockerVersion}>
            <Note>
              {host.containers} contenedores · {host.images} imágenes · {host.architecture}
            </Note>
          </Tile>
        </div>
      )}

      {exposed.length > 0 && (
        <Card className="border-amber-500/50">
          <CardContent className="space-y-1 py-3 text-sm">
            <p className="flex items-center gap-2 font-medium text-amber-800 dark:text-amber-300">
              <AlertTriangle className="size-4" /> Avisos de seguridad
            </p>
            {exposed.map((s) => (
              <p key={s.name} className="text-xs break-words">
                <code>{s.name}</code>: {s.warnings.map((w) => WARNING_TEXT[w]).join(' · ')}
              </p>
            ))}
          </CardContent>
        </Card>
      )}

      {data &&
        GROUPS.map(({ group, title, hint }) => {
          const list = data.services.filter((s) => s.group === group);
          if (list.length === 0) return null;
          return (
            <section key={group} className="space-y-2">
              <h2 className="text-lg font-medium">
                {title}{' '}
                <span className="text-muted-foreground text-sm font-normal">({list.length})</span>
              </h2>
              <p className="text-muted-foreground text-xs">{hint}</p>
              <ul className="divide-y rounded-md border">
                {list.map((s) => (
                  <ServiceRow key={s.name} service={s} onEnableLogs={setConfirming} />
                ))}
              </ul>
            </section>
          );
        })}

      <QueryError query={audit}>No se pudo cargar el registro de logs activados: </QueryError>
      {audit.data && audit.data.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-lg font-medium">Registro de logs activados</h2>
          <ul className="divide-y rounded-md border text-sm">
            {audit.data.map((a) => (
              <li key={a.id} className="flex flex-wrap justify-between gap-2 px-3 py-2">
                <span className="min-w-0 break-words">
                  <code>{a.containerName}</code> — logs{' '}
                  {a.action === 'enabled' ? 'activados' : 'desactivados'}
                </span>
                <span className="text-muted-foreground text-xs">{formatDate(a.createdAt)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <ConfirmDialog
        open={confirming !== null}
        onClose={() => setConfirming(null)}
        title={`¿Activar los logs de ${confirming}?`}
        confirmLabel="Entiendo, activar"
        action={enable}
        onConfirm={() => confirming && enable.mutate(confirming)}
      >
        Launchpad no puede ocultar los secretos de este contenedor: no conoce sus variables. Lo que
        imprima (contraseñas, tokens…) se verá tal cual en el panel. La activación queda registrada
        y puedes desactivarla en cualquier momento.
      </ConfirmDialog>
    </div>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="text-muted-foreground text-xs">{children}</p>;
}
