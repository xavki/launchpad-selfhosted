import { tr } from '@launchpad/shared';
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
  creating: tr('Creando…', 'Creating…'),
  ready: tr('Lista', 'Ready'),
  failed: tr('Error', 'Error'),
  deleting: tr('Borrando…', 'Deleting…'),
};

export const DB_EVENT_LABELS: Record<DbEventKind, string> = {
  created: tr('Creada', 'Created'),
  create_failed: tr('Error al crear', 'Creation failed'),
  deleted: tr('Borrada', 'Deleted'),
  delete_failed: tr('Error al borrar', 'Deletion failed'),
  backup_failed: tr('Copia fallida', 'Backup failed'),
  restored: tr('Copia restaurada', 'Backup restored'),
  restore_failed: tr('Error al restaurar', 'Restore failed'),
  imported: tr('Dump importado', 'Dump imported'),
  import_failed: tr('Error al importar', 'Import failed'),
  downloaded: tr('Copia descargada', 'Backup downloaded'),
  upgraded: tr('Versión actualizada', 'Version upgraded'),
  upgrade_failed: tr('Error al actualizar', 'Upgrade failed'),
  password_rotated: tr('Contraseña rotada', 'Password rotated'),
  injection_changed: tr('Inyección cambiada', 'Injection changed'),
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
        <Database className="size-4" />
        {tr(' Base de datos', ' Database')}
      </h2>
      <Card>
        <CardContent className="space-y-4 py-4 text-sm">
          {query.isPending && (
            <p className="text-muted-foreground flex items-center gap-2">
              <Loader2 className="size-4 animate-spin" />
              {tr(' Cargando…', ' Loading…')}
            </p>
          )}
          <QueryError query={query}>
            {tr('No se pudo cargar la base de datos: ', 'Could not load the database: ')}
          </QueryError>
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
            {tr(
              'No se pudo cargar el registro de la base de datos:',
              'Could not load the database log:',
            )}{' '}
          </QueryError>
          {events.data && events.data.length > 0 && (
            <details>
              <summary className="text-muted-foreground cursor-pointer text-xs">
                {tr('Registro de la base de datos (', 'Database log (')}
                {events.data.length})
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
        {tr(
          'Un PostgreSQL solo para este proyecto: en una red interna a la que solo llegan sus apps, sin puertos publicados, con sus datos en un volumen propio.',
          'A PostgreSQL just for this project: on an internal network only its apps can reach, with no published ports and its data in its own volume.',
        )}
      </p>
      <div className="space-y-1">
        <label className="flex items-center gap-2" htmlFor="db-flavor">
          {tr('Tipo', 'Type')}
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
          {tr('Inyectar la URL en la app como', 'Inject the URL into the app as')}
        </label>
        <Input
          className="h-8 w-48 font-mono"
          value={envName}
          onChange={(e) => setEnvName(e.target.value)}
          disabled={!inject}
          aria-label={tr('Nombre de la variable', 'Variable name')}
        />
      </div>
      <p className="text-muted-foreground text-xs">
        {tr(
          'Si migras datos de otra BD, créala sin inyectar, importa el dump y activa la inyección al final.',
          'If you are migrating data from another database, create it without injecting, import the dump and turn injection on at the end.',
        )}
      </p>
      <ErrorText error={create.error} />
      <Button onClick={() => create.mutate()} disabled={create.isPending}>
        {create.isPending ? <Loader2 className="animate-spin" /> : <Database />}
        {tr(' Crear base de datos', ' Create database')}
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
          {MANAGED_DB_FLAVORS[db.flavor].label} ({db.pgVersion ?? '—'}
          {tr(') · CPU', ') · CPU')} {formatNumber(db.cpus)}
          {tr(' · RAM ', ' · RAM ')}
          {db.memoryMb} MB
        </span>
      </div>
      {db.dataLostAt && (
        <p className="rounded-md border border-amber-500/50 p-3 text-amber-800 dark:text-amber-300">
          {tr('Esta base de datos perdió sus datos el ', 'This database lost its data on ')}
          {formatDate(db.dataLostAt)}
          {tr(
            ': faltaba su volumen (por ejemplo, al cambiar de servidor) y se creó de nuevo vacía, o una restauración falló y no se pudo deshacer. Restaura una copia de seguridad o importa un dump para recuperarlos.',
            ': its volume was missing (for example, after moving to another server) and it was recreated empty, or a restore failed and could not be undone. Restore a backup or import a dump to recover the data.',
          )}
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
              <RotateCw />
              {tr(' Reintentar borrado', ' Retry deletion')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => retry.mutate()}
            disabled={retry.isPending}
          >
            <RotateCw />{' '}
            {deleteFailed
              ? tr('Volver a ponerla en marcha', 'Start it again')
              : tr('Reintentar creación', 'Retry creation')}
          </Button>
          <ErrorText error={retry.error} className="w-full" />
        </div>
      )}
      {db.status === 'ready' && (
        <div className="grid gap-2 sm:grid-cols-3">
          <div className="rounded-md border p-2">
            <p className="text-muted-foreground text-xs">{tr('Tamaño', 'Size')}</p>
            <p className="font-medium tabular-nums">{formatBytes(sample?.sizeBytes)}</p>
          </div>
          <div className="rounded-md border p-2">
            <p className="text-muted-foreground text-xs">{tr('Conexiones', 'Connections')}</p>
            <p className="font-medium tabular-nums">
              {sample?.connections ?? '—'} / {sample?.maxConnections ?? '—'}
            </p>
          </div>
          <div className="rounded-md border p-2">
            <p className="text-muted-foreground text-xs">
              {tr('Estado del contenedor', 'Container status')}
            </p>
            <p className="font-medium">
              {sample
                ? sample.running
                  ? tr('En marcha', 'Running')
                  : tr('Parado', 'Stopped')
                : '—'}
            </p>
          </div>
        </div>
      )}
      {db.status === 'ready' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Tile
            title={tr(
              `CPU (100 % = un núcleo, límite ${formatNumber(db.cpus)})`,
              `CPU (100% = one core, limit ${formatNumber(db.cpus)})`,
            )}
            value={metricsLatest ? formatPercent(metricsLatest.cpuPercent) : '—'}
          >
            <Sparkline
              label={tr('CPU de la BD', 'Database CPU')}
              points={metricsSeries.map((p) => ({ ts: p.ts, value: p.cpuPercent }))}
              format={formatPercent}
            />
          </Tile>
          <Tile
            title={tr(`Memoria (límite ${db.memoryMb} MB)`, `Memory (limit ${db.memoryMb} MB)`)}
            value={
              metricsLatest
                ? `${formatBytes(metricsLatest.memoryBytes)} / ${formatBytes(metricsLatest.memoryLimitBytes)}`
                : '—'
            }
          >
            <Sparkline
              label={tr('Memoria de la BD', 'Database memory')}
              points={metricsSeries.map((p) => ({ ts: p.ts, value: p.memoryBytes }))}
              format={formatBytes}
              {...(metricsLatest ? { max: metricsLatest.memoryLimitBytes } : {})}
            />
          </Tile>
        </div>
      )}
      <QueryError query={metrics}>
        {tr('No se pudieron cargar las métricas: ', 'Could not load the metrics: ')}
      </QueryError>
      <div className="space-y-1">
        <p className="text-muted-foreground text-xs">
          {tr('URL (la contraseña nunca se muestra)', 'URL (the password is never shown)')}
        </p>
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
          {tr('Inyectar en la app como', 'Inject into the app as')}
        </label>
        <Input
          className="h-8 w-48 font-mono"
          value={envName}
          onChange={(e) => setDraftName(e.target.value)}
          aria-label={tr('Nombre de la variable', 'Variable name')}
        />
        {envName.trim() !== db.envName && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => update.mutate({ envName: envName.trim() })}
            disabled={update.isPending}
          >
            {tr('Guardar nombre', 'Save name')}
          </Button>
        )}
      </div>
      <p className="text-muted-foreground text-xs">
        {tr(
          'Los cambios de inyección se aplican con el siguiente deploy o con «Aplicar» en las variables. Un rollback NO devuelve la base de datos a su estado anterior.',
          'Injection changes are applied with the next deploy or with «Apply» in the variables. A rollback does NOT return the database to its previous state.',
        )}
      </p>
      <ErrorText error={update.error} />
      <div className="flex flex-wrap gap-2">
        {db.status === 'ready' && (
          <Button variant="outline" size="sm" onClick={() => setShowLogs((v) => !v)}>
            <ScrollText />{' '}
            {showLogs
              ? tr('Ocultar logs', 'Hide logs')
              : tr('Ver logs en directo', 'View live logs')}
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirming('rotate')}>
          <KeyRound />
          {tr(' Rotar contraseña', ' Rotate password')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="text-destructive"
          disabled={db.status === 'creating' || db.status === 'deleting' || db.operation !== null}
          onClick={() => setConfirming('delete')}
        >
          <Trash2 />
          {tr(' Borrar base de datos', ' Delete database')}
        </Button>
      </div>

      {showLogs && db.status === 'ready' && (
        <LiveLogViewer
          url={api.databaseLogsUrl(project.id)}
          label={tr('Logs de la base de datos', 'Database logs')}
          hint={tr('la contraseña se oculta', 'the password is hidden')}
        />
      )}

      <ConfirmDialog
        open={confirming === 'rotate'}
        onClose={() => setConfirming(null)}
        title={tr('¿Rotar la contraseña de la base de datos?', 'Rotate the database password?')}
        confirmLabel={tr('Rotar contraseña', 'Rotate password')}
        action={rotate}
        onConfirm={() => rotate.mutate()}
      >
        {tr(
          'Se genera una contraseña nueva y, si la app está en marcha, se recrea con la URL nueva. Mientras tanto (unos segundos) sus conexiones nuevas a la BD fallarán; las abiertas siguen.',
          'A new password is generated and, if the app is running, it is recreated with the new URL. Meanwhile (a few seconds) its new connections to the database will fail; open ones carry on.',
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={confirming === 'delete'}
        onClose={() => setConfirming(null)}
        title={tr('¿Borrar la base de datos y sus datos?', 'Delete the database and its data?')}
        confirmLabel={tr('Borrar', 'Delete')}
        destructive
        nameToType={project.name}
        option={{
          label: tr(
            'Hacer una copia final antes (se conserva 30 días). Si falla, no se borra nada.',
            'Make a final backup first (kept for 30 days). If it fails, nothing is deleted.',
          ),
          initial: db.status !== 'failed',
        }}
        action={remove}
        onConfirm={remove.mutate}
      >
        <p>
          {tr(
            'Se borran el contenedor y el volumen con TODOS los datos.',
            'The container and the volume are deleted with ALL the data.',
          )}
        </p>
        {db.status === 'failed' && (
          <p>
            {tr(
              'Está en «Error»: lo normal es que la copia final falle y no se borre nada, por eso viene sin marcar. Si sus datos te importan, ponla antes en marcha y haz una copia.',
              'It is in «Error»: the final backup will most likely fail and nothing would be deleted, so it is unchecked. If you care about its data, start it first and make a backup.',
            )}
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}
