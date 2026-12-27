import { tr } from '@launchpad/shared';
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
  {
    group: 'launchpad-app',
    title: tr('Launchpad · apps', 'Launchpad · apps'),
    hint: tr('Desplegadas por Launchpad', 'Deployed by Launchpad'),
  },
  {
    group: 'launchpad-db',
    title: tr('Launchpad · bases de datos', 'Launchpad · databases'),
    hint: tr(
      'PostgreSQL gestionado de cada proyecto (red interna, sin puertos publicados)',
      'Managed PostgreSQL for each project (internal network, no published ports)',
    ),
  },
  {
    group: 'platform',
    title: tr('Launchpad · plataforma', 'Launchpad · platform'),
    hint: tr(
      'Reconocidos por su nombre (solo visual: no tienen ningún permiso especial)',
      'Recognised by name (visual only: they have no special permissions)',
    ),
  },
  {
    group: 'external',
    title: tr('Ajenos a Launchpad', 'Not part of Launchpad'),
    hint: tr('Otros servicios de la máquina', 'Other services on the machine'),
  },
];

const WARNING_TEXT: Record<ServiceWarning, string> = {
  'port-all-interfaces': tr(
    'Puerto publicado en todas las interfaces (accesible desde fuera)',
    'Port published on all interfaces (reachable from outside)',
  ),
  'docker-socket': tr(
    'Monta el socket de Docker (equivale a root en el host)',
    'Mounts the Docker socket (equivalent to root on the host)',
  ),
  privileged: tr('Contenedor privilegiado', 'Privileged container'),
  'host-network': tr(
    'Usa la red del host (sin aislamiento de red)',
    'Uses the host network (no network isolation)',
  ),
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
              <span className="sr-only">{tr('avisos de seguridad', 'security warnings')}</span>
            </Badge>
          )}
        </button>
        <span className="text-muted-foreground text-xs tabular-nums">
          {service.cpuPercent !== null ? `${formatPercent(service.cpuPercent)} CPU · ` : ''}
          {service.memoryBytes !== null ? `${formatBytes(service.memoryBytes)} RAM · ` : ''}
          {service.restartCount}
          {tr(' reinicios', ' restarts')}
        </span>
      </div>
      {open && (
        <div className="space-y-2 pl-6 text-xs break-words">
          <p>
            <span className="text-muted-foreground">{tr('Imagen:', 'Image:')}</span>{' '}
            <code>{service.image}</code>
            {service.composeProject && (
              <>
                {' '}
                · <span className="text-muted-foreground">Compose:</span>{' '}
                <code>
                  {service.composeProject}/{service.composeService}
                </code>
              </>
            )}{' '}
            · <span className="text-muted-foreground">{tr('Disco:', 'Disk:')}</span>{' '}
            {formatBytes(service.sizeRwBytes)}
            {tr(' propios / ', ' own / ')}
            {formatBytes(service.sizeRootFsBytes)} {tr('total', 'total')}
          </p>
          {service.oomKilled && (
            <p className="text-destructive">
              {tr(
                'Última salida por falta de memoria (OOM)',
                'Last exit due to running out of memory (OOM)',
              )}
            </p>
          )}
          {service.exitCode !== null && !running && (
            <p className="text-muted-foreground">
              {tr('Código de salida: ', 'Exit code: ')}
              {service.exitCode}
            </p>
          )}
          {service.warnings.map((w) => (
            <p key={w} className="flex items-center gap-1.5 text-amber-800 dark:text-amber-300">
              <AlertTriangle className="size-3.5" /> {WARNING_TEXT[w]}
            </p>
          ))}
          <p>
            <span className="text-muted-foreground">{tr('Puertos:', 'Ports:')}</span>{' '}
            {service.ports.length === 0
              ? tr('ninguno publicado', 'none published')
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
            <span className="text-muted-foreground">{tr('Redes:', 'Networks:')}</span>{' '}
            {service.networks.join(', ') || '—'}
          </p>
          {service.mounts.length > 0 && (
            <p>
              <span className="text-muted-foreground">
                {tr('Montajes (destino):', 'Mounts (destination):')}
              </span>{' '}
              {service.mounts.map((m) => `${m.destination} (${m.type})`).join(', ')}
            </p>
          )}
          {service.group === 'launchpad-app' || service.group === 'launchpad-db' ? (
            <p className="text-muted-foreground">
              {tr('Sus logs, con', 'Its logs, with')}{' '}
              {service.group === 'launchpad-db'
                ? tr('la contraseña', 'the password')
                : tr('los valores de las variables', 'variable values')}{' '}
              {tr('ocultos, están en la página del proyecto.', 'hidden, are on the project page.')}{' '}
              <Link to="/" className="underline">
                {tr('Ir a proyectos', 'Go to projects')}
              </Link>
            </p>
          ) : service.logsEnabled ? (
            <div className="space-y-2">
              <div className="flex flex-wrap gap-2">
                {running && (
                  <Button variant="outline" size="sm" onClick={() => setShowLogs((v) => !v)}>
                    <ScrollText />{' '}
                    {showLogs ? tr('Ocultar logs', 'Hide logs') : tr('Ver logs', 'View logs')}
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => disable.mutate()}
                  disabled={disable.isPending}
                >
                  {tr('Desactivar logs', 'Disable logs')}
                </Button>
              </div>
              <ErrorText error={disable.error} />
              <p className="text-amber-800 dark:text-amber-300">
                {tr(
                  'Sin ocultación: Launchpad no conoce los secretos de este contenedor.',
                  "No redaction: Launchpad does not know this container's secrets.",
                )}
              </p>
              {showLogs && running && (
                <LiveLogViewer
                  url={api.serviceLogsUrl(service.name)}
                  label={tr(`Logs de ${service.name}`, `Logs of ${service.name}`)}
                  hint={tr('tal cual, sin ocultar nada', 'as they are, with nothing hidden')}
                />
              )}
            </div>
          ) : (
            <Button variant="outline" size="sm" onClick={() => onEnableLogs(service.name)}>
              {tr('Activar logs…', 'Enable logs…')}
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
      <PageHeading title={tr('Servidor', 'Server')}>
        <Server className="size-5" />
        {tr(' Servidor', ' Server')}
      </PageHeading>
      {services.isPending && (
        <p className="text-muted-foreground flex items-center gap-2 text-sm">
          <Loader2 className="size-4 animate-spin" />
          {tr(' Cargando…', ' Loading…')}
        </p>
      )}
      <QueryError query={services}>
        {tr('No se pudieron cargar los servicios: ', 'Could not load the services: ')}
      </QueryError>
      {data && data.ts === null && (
        <p className="text-muted-foreground text-sm">
          {tr(
            'El worker aún no ha enviado datos (cada 15 s).',
            'The worker has not sent data yet (every 15 s).',
          )}
        </p>
      )}

      {host && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Tile
            title={tr('CPU (carga media 1 min)', 'CPU (1 min load average)')}
            value={`${host.cpuApproxPercent.toFixed(0)} %`}
          >
            <Note>
              {host.cpus}
              {tr(' núcleos · aproximado', ' cores · approximate')}
            </Note>
          </Tile>
          <Tile
            title={tr('Memoria', 'Memory')}
            value={`${formatBytes(host.memoryTotalBytes - host.memoryFreeBytes)} / ${formatBytes(host.memoryTotalBytes)}`}
          >
            <Note>{tr('aproximado', 'approximate')}</Note>
          </Tile>
          <Tile
            title={tr('Disco', 'Disk')}
            value={
              host.diskTotalBytes
                ? `${formatBytes(host.diskTotalBytes - (host.diskFreeBytes ?? 0))} / ${formatBytes(host.diskTotalBytes)}`
                : '—'
            }
          >
            <Note>
              {data?.disk
                ? tr(
                    `Docker: imágenes ${formatBytes(data.disk.imagesBytes)}, volúmenes ${formatBytes(data.disk.volumesBytes)}, caché ${formatBytes(data.disk.buildCacheBytes)}`,
                    `Docker: images ${formatBytes(data.disk.imagesBytes)}, volumes ${formatBytes(data.disk.volumesBytes)}, cache ${formatBytes(data.disk.buildCacheBytes)}`,
                  )
                : 'aproximado'}
            </Note>
          </Tile>
          <Tile title="Docker" value={host.dockerVersion}>
            <Note>
              {host.containers}
              {tr(' contenedores · ', ' containers · ')}
              {host.images}
              {tr(' imágenes · ', ' images · ')}
              {host.architecture}
            </Note>
          </Tile>
        </div>
      )}

      {exposed.length > 0 && (
        <Card className="border-amber-500/50">
          <CardContent className="space-y-1 py-3 text-sm">
            <p className="flex items-center gap-2 font-medium text-amber-800 dark:text-amber-300">
              <AlertTriangle className="size-4" />
              {tr(' Avisos de seguridad', ' Security warnings')}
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

      <QueryError query={audit}>
        {tr(
          'No se pudo cargar el registro de logs activados: ',
          'Could not load the log of enabled logs: ',
        )}
      </QueryError>
      {audit.data && audit.data.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-lg font-medium">
            {tr('Registro de logs activados', 'Record of enabled logs')}
          </h2>
          <ul className="divide-y rounded-md border text-sm">
            {audit.data.map((a) => (
              <li key={a.id} className="flex flex-wrap justify-between gap-2 px-3 py-2">
                <span className="min-w-0 break-words">
                  <code>{a.containerName}</code>
                  {tr(' — logs', ' — logs of')}{' '}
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
        title={tr(`¿Activar los logs de ${confirming}?`, `Enable the logs of ${confirming}?`)}
        confirmLabel={tr('Entiendo, activar', 'I understand, enable')}
        action={enable}
        onConfirm={() => confirming && enable.mutate(confirming)}
      >
        {tr(
          'Launchpad no puede ocultar los secretos de este contenedor: no conoce sus variables. Lo que imprima (contraseñas, tokens…) se verá tal cual en el panel. La activación queda registrada y puedes desactivarla en cualquier momento.',
          "Launchpad cannot hide this container's secrets: it does not know its variables. Whatever it prints (passwords, tokens…) will be shown as is in the dashboard. Enabling them is recorded and you can disable them at any time.",
        )}
      </ConfirmDialog>
    </div>
  );
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="text-muted-foreground text-xs">{children}</p>;
}
