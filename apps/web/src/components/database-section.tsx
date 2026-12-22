import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Database,
  KeyRound,
  Loader2,
  RotateCw,
  ScrollText,
  Trash2,
} from 'lucide-react';
import {
  DB_FLAVORS,
  MANAGED_DB_FLAVORS,
  type DbFlavor,
  DEFAULT_DB_ENV_NAME,
  type DbEventKind,
  type ManagedDatabaseInfo,
  type Project,
} from '@launchpad/shared';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ErrorText, QueryError } from '@/components/error-text';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import { formatBytes, formatDate, formatNumber, formatPercent } from '@/lib/format';
import { DB_OPERATION_LABELS, healthLabel } from '@/lib/labels';
import { LiveLogViewer, Sparkline, Tile } from './live-logs';

// PostgreSQL gestionado. La URL nunca se muestra en claro (decisión D5): sin puertos publicados no
// sirve fuera de la máquina, así que mostrarla solo aumentaría el riesgo. Si hace falta una contraseña
// nueva, «Rotar contraseña».

const STATUS_LABEL: Record<ManagedDatabaseInfo['status'], string> = {
  creating: 'Creando…',
  ready: 'Lista',
  failed: 'Error',
  deleting: 'Borrando…',
};

export const DB_EVENT_LABELS: Record<DbEventKind, string> = {
  created: 'Creada',
  create_failed: 'Error al crear',
  deleted: 'Borrada',
  delete_failed: 'Error al borrar',
  backup_failed: 'Copia fallida',
  restored: 'Copia restaurada',
  restore_failed: 'Error al restaurar',
  imported: 'Dump importado',
  import_failed: 'Error al importar',
  downloaded: 'Copia descargada',
  upgraded: 'Versión actualizada',
  upgrade_failed: 'Error al actualizar',
  password_rotated: 'Contraseña rotada',
  injection_changed: 'Inyección cambiada',
};

export function DatabaseSection({
  project,
  children,
}: {
  project: Project;
  // Copias de seguridad, importación y actualización. Sin BD también: sus copias siguen ahí al borrarla.
  children: (db: ManagedDatabaseInfo | null) => React.ReactNode;
}) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ['database', project.id],
    queryFn: () => api.getDatabase(project.id),
    refetchInterval: (q) => {
      const db = q.state.data?.database;
      return db && (db.status === 'creating' || db.status === 'deleting' || db.operation)
        ? 2000
        : 30_000;
    },
  });
  const events = useQuery({
    queryKey: ['database-events', project.id],
    queryFn: () => api.getDatabaseEvents(project.id),
    refetchInterval: 15_000,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['database', project.id] });
    void queryClient.invalidateQueries({ queryKey: ['database-events', project.id] });
    void queryClient.invalidateQueries({ queryKey: ['project', project.id] });
    void queryClient.invalidateQueries({ queryKey: ['env', project.id] });
  };

  const db = query.data?.database ?? null;
  // Con la BD en «Error», qué fue lo último que falló: crearla o borrarla. Se arreglan de forma distinta.
  const lastFailure = events.data?.find(
    (e) => e.kind === 'create_failed' || e.kind === 'delete_failed',
  )?.kind;

  return (
    <section className="space-y-3">
      <h2 className="flex items-center gap-2 text-lg font-medium">
        <Database className="size-4" /> Base de datos
      </h2>
      <Card>
        <CardContent className="space-y-4 py-4 text-sm">
          {query.isPending && (
            <p className="text-muted-foreground flex items-center gap-2">
              <Loader2 className="size-4 animate-spin" /> Cargando…
            </p>
          )}
          <QueryError query={query}>No se pudo cargar la base de datos: </QueryError>
          {query.data && !db && <CreateDatabase project={project} onDone={refresh} />}
          {db && (
            <DatabaseDetails
              project={project}
              db={db}
              deleteFailed={lastFailure === 'delete_failed'}
              onChange={refresh}
            />
          )}
          {query.data && children(db)}
          <QueryError query={events}>
            No se pudo cargar el registro de la base de datos:{' '}
          </QueryError>
          {events.data && events.data.length > 0 && (
            <details>
              <summary className="text-muted-foreground cursor-pointer text-xs">
                Registro de la base de datos ({events.data.length})
              </summary>
              <ul className="mt-2 space-y-1 text-xs">
                {events.data.map((e) => (
                  <li key={e.id} className="flex flex-wrap justify-between gap-2">
                    <span className="min-w-0 break-words">
                      {DB_EVENT_LABELS[e.kind]}
                      {e.detail ? (
                        <span className="text-muted-foreground"> — {e.detail}</span>
                      ) : null}
                    </span>
                    <span className="text-muted-foreground">{formatDate(e.createdAt)}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </CardContent>
      </Card>
    </section>
  );
}

function CreateDatabase({ project, onDone }: { project: Project; onDone: () => void }) {
  const [inject, setInject] = useState(true);
  const [envName, setEnvName] = useState(DEFAULT_DB_ENV_NAME);
  // El tipo de BD solo se elige al crearla.
  const [flavor, setFlavor] = useState<DbFlavor>('postgres');
  const create = useMutation({
    mutationFn: () => api.createDatabase(project.id, { inject, envName: envName.trim(), flavor }),
    onSuccess: onDone,
  });
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground">
        Un PostgreSQL solo para este proyecto: en una red interna a la que solo llegan sus apps, sin
        puertos publicados, con sus datos en un volumen propio.
      </p>
      <div className="space-y-1">
        <label className="flex items-center gap-2" htmlFor="db-flavor">
          Tipo
          <select
            id="db-flavor"
            className="border-input h-8 rounded-md border bg-transparent px-2 text-sm dark:bg-input/30"
            value={flavor}
            onChange={(e) => setFlavor(e.target.value as DbFlavor)}
          >
            {DB_FLAVORS.map((value) => (
              <option key={value} value={value}>
                {MANAGED_DB_FLAVORS[value].label}
              </option>
            ))}
          </select>
        </label>
        <p className="text-muted-foreground text-xs">{MANAGED_DB_FLAVORS[flavor].hint}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={inject} onChange={(e) => setInject(e.target.checked)} />
          Inyectar la URL en la app como
        </label>
        <Input
          className="h-8 w-48 font-mono"
          value={envName}
          onChange={(e) => setEnvName(e.target.value)}
          disabled={!inject}
          aria-label="Nombre de la variable"
        />
      </div>
      <p className="text-muted-foreground text-xs">
        Si migras datos de otra BD, créala sin inyectar, importa el dump y activa la inyección al
        final.
      </p>
      <ErrorText error={create.error} />
      <Button onClick={() => create.mutate()} disabled={create.isPending}>
        {create.isPending ? <Loader2 className="animate-spin" /> : <Database />} Crear base de datos
      </Button>
    </div>
  );
}

function DatabaseDetails({
  project,
  db,
  deleteFailed,
  onChange,
}: {
  project: Project;
  db: ManagedDatabaseInfo;
  deleteFailed: boolean;
  onChange: () => void;
}) {
  const queryClient = useQueryClient();
  // Lo que se está escribiendo; sin cambios a medias, el campo sigue a lo que diga la API.
  const [draftName, setDraftName] = useState<string | null>(null);
  const envName = draftName ?? db.envName;
  const [confirming, setConfirming] = useState<'delete' | 'rotate' | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const metrics = useQuery({
    queryKey: ['database-metrics', project.id],
    queryFn: () => api.getDatabaseMetrics(project.id),
    refetchInterval: 10_000,
    enabled: db.status === 'ready',
  });
  const metricsLatest = metrics.data?.latest ?? null;
  const metricsSeries = metrics.data?.series ?? [];
  const update = useMutation({
    mutationFn: (input: { inject?: boolean; envName?: string }) =>
      api.updateDatabase(project.id, input),
    onSuccess: (result, input) => {
      queryClient.setQueryData(['database', project.id], result);
      if (input.envName !== undefined) setDraftName(null);
      onChange();
    },
  });
  const retry = useMutation({
    mutationFn: () => api.retryDatabase(project.id),
    onSuccess: onChange,
  });
  const rotate = useMutation({
    mutationFn: () => api.rotateDatabasePassword(project.id),
    onSuccess: () => {
      setConfirming(null);
      onChange();
    },
  });
  const remove = useMutation({
    mutationFn: (input: { typed: string; checked: boolean }) =>
      api.deleteDatabase(project.id, input.typed, input.checked),
    onSuccess: () => {
      setConfirming(null);
      onChange();
      // La copia final aparece en la lista de copias.
      void queryClient.invalidateQueries({ queryKey: ['database-backups', project.id] });
    },
  });
  const sample = db.sample;
  const busy = db.status !== 'ready' || db.operation !== null;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Badge
          variant="secondary"
          className={
            db.status === 'ready'
              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
              : db.status === 'failed'
                ? 'bg-destructive/15 text-red-700 dark:text-destructive'
                : ''
          }
        >
          {db.status !== 'ready' && db.status !== 'failed' && <Loader2 className="animate-spin" />}
          {STATUS_LABEL[db.status]}
        </Badge>
        {db.operation && (
          <Badge variant="outline">
            <Loader2 className="animate-spin" /> {DB_OPERATION_LABELS[db.operation]}
          </Badge>
        )}
        {sample && sample.health !== 'none' && (
          <Badge variant="outline">{healthLabel(sample.health)}</Badge>
        )}
        <span className="text-muted-foreground text-xs">
          {MANAGED_DB_FLAVORS[db.flavor].label} ({db.pgVersion ?? '—'}) · CPU{' '}
          {formatNumber(db.cpus)} · RAM {db.memoryMb} MB
        </span>
      </div>
      {db.dataLostAt && (
        <p className="rounded-md border border-amber-500/50 p-3 text-amber-800 dark:text-amber-300">
          Esta base de datos perdió sus datos el {formatDate(db.dataLostAt)}: faltaba su volumen
          (por ejemplo, al cambiar de servidor) y se creó de nuevo vacía, o una restauración falló y
          no se pudo deshacer. Restaura una copia de seguridad o importa un dump para recuperarlos.
        </p>
      )}
      {db.error && (
        <p className="text-destructive flex items-start gap-1.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span className="min-w-0 break-words">{db.error}</span>
        </p>
      )}
      {db.status === 'failed' && (
        <div className="flex flex-wrap items-center gap-2">
          {deleteFailed && (
            <Button variant="outline" size="sm" onClick={() => setConfirming('delete')}>
              <RotateCw /> Reintentar borrado
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => retry.mutate()}
            disabled={retry.isPending}
          >
            <RotateCw /> {deleteFailed ? 'Volver a ponerla en marcha' : 'Reintentar creación'}
          </Button>
          <ErrorText error={retry.error} className="w-full" />
        </div>
      )}
      {db.status === 'ready' && (
        <div className="grid gap-2 sm:grid-cols-3">
          <div className="rounded-md border p-2">
            <p className="text-muted-foreground text-xs">Tamaño</p>
            <p className="font-medium tabular-nums">{formatBytes(sample?.sizeBytes)}</p>
          </div>
          <div className="rounded-md border p-2">
            <p className="text-muted-foreground text-xs">Conexiones</p>
            <p className="font-medium tabular-nums">
              {sample?.connections ?? '—'} / {sample?.maxConnections ?? '—'}
            </p>
          </div>
          <div className="rounded-md border p-2">
            <p className="text-muted-foreground text-xs">Estado del contenedor</p>
            <p className="font-medium">
              {sample ? (sample.running ? 'En marcha' : 'Parado') : '—'}
            </p>
          </div>
        </div>
      )}
      {db.status === 'ready' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Tile
            title={`CPU (100 % = un núcleo, límite ${formatNumber(db.cpus)})`}
            value={metricsLatest ? formatPercent(metricsLatest.cpuPercent) : '—'}
          >
            <Sparkline
              label="CPU de la BD"
              points={metricsSeries.map((p) => ({ ts: p.ts, value: p.cpuPercent }))}
              format={formatPercent}
            />
          </Tile>
          <Tile
            title={`Memoria (límite ${db.memoryMb} MB)`}
            value={
              metricsLatest
                ? `${formatBytes(metricsLatest.memoryBytes)} / ${formatBytes(metricsLatest.memoryLimitBytes)}`
                : '—'
            }
          >
            <Sparkline
              label="Memoria de la BD"
              points={metricsSeries.map((p) => ({ ts: p.ts, value: p.memoryBytes }))}
              format={formatBytes}
              {...(metricsLatest ? { max: metricsLatest.memoryLimitBytes } : {})}
            />
          </Tile>
        </div>
      )}
      <QueryError query={metrics}>No se pudieron cargar las métricas: </QueryError>
      <div className="space-y-1">
        <p className="text-muted-foreground text-xs">URL (la contraseña nunca se muestra)</p>
        <code className="bg-muted block rounded px-2 py-1 text-xs break-all">{db.maskedUrl}</code>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={db.inject}
            disabled={update.isPending}
            onChange={(e) => update.mutate({ inject: e.target.checked })}
          />
          Inyectar en la app como
        </label>
        <Input
          className="h-8 w-48 font-mono"
          value={envName}
          onChange={(e) => setDraftName(e.target.value)}
          aria-label="Nombre de la variable"
        />
        {envName.trim() !== db.envName && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => update.mutate({ envName: envName.trim() })}
            disabled={update.isPending}
          >
            Guardar nombre
          </Button>
        )}
      </div>
      <p className="text-muted-foreground text-xs">
        Los cambios de inyección se aplican con el siguiente deploy o con «Aplicar» en las
        variables. Un rollback NO devuelve la base de datos a su estado anterior.
      </p>
      <ErrorText error={update.error} />
      <div className="flex flex-wrap gap-2">
        {db.status === 'ready' && (
          <Button variant="outline" size="sm" onClick={() => setShowLogs((v) => !v)}>
            <ScrollText /> {showLogs ? 'Ocultar logs' : 'Ver logs en directo'}
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirming('rotate')}>
          <KeyRound /> Rotar contraseña
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="text-destructive"
          disabled={db.status === 'creating' || db.status === 'deleting' || db.operation !== null}
          onClick={() => setConfirming('delete')}
        >
          <Trash2 /> Borrar base de datos
        </Button>
      </div>

      {showLogs && db.status === 'ready' && (
        <LiveLogViewer
          url={api.databaseLogsUrl(project.id)}
          label="Logs de la base de datos"
          hint="la contraseña se oculta"
        />
      )}

      <ConfirmDialog
        open={confirming === 'rotate'}
        onClose={() => setConfirming(null)}
        title="¿Rotar la contraseña de la base de datos?"
        confirmLabel="Rotar contraseña"
        action={rotate}
        onConfirm={() => rotate.mutate()}
      >
        Se genera una contraseña nueva y, si la app está en marcha, se recrea con la URL nueva.
        Mientras tanto (unos segundos) sus conexiones nuevas a la BD fallarán; las abiertas siguen.
      </ConfirmDialog>

      <ConfirmDialog
        open={confirming === 'delete'}
        onClose={() => setConfirming(null)}
        title="¿Borrar la base de datos y sus datos?"
        confirmLabel="Borrar"
        destructive
        nameToType={project.name}
        option={{
          label: 'Hacer una copia final antes (se conserva 30 días). Si falla, no se borra nada.',
          initial: db.status !== 'failed',
        }}
        action={remove}
        onConfirm={remove.mutate}
      >
        <p>Se borran el contenedor y el volumen con TODOS los datos.</p>
        {db.status === 'failed' && (
          <p>
            Está en «Error»: lo normal es que la copia final falle y no se borre nada, por eso viene
            sin marcar. Si sus datos te importan, ponla antes en marcha y haz una copia.
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}
