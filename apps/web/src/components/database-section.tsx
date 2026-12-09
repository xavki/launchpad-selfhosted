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
import { Input } from '@/components/ui/input';
import { api, errorMessage } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { formatBytes, LiveLogViewer, Sparkline, Tile } from './live-logs';

// PostgreSQL gestionado (Fase 7). La URL nunca se muestra en claro (decisión D5): sin puertos publicados no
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

export function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(value / 1024)} KB`;
}

export function DatabaseSection({
  project,
  children,
}: {
  project: Project;
  // Fase 7b: copias de seguridad, importación y actualización (se muestran con la BD lista).
  children?: (db: ManagedDatabaseInfo) => React.ReactNode;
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
          {query.isError && <p className="text-destructive">{errorMessage(query.error)}</p>}
          {query.isSuccess && !db && <CreateDatabase project={project} onDone={refresh} />}
          {db && <DatabaseDetails project={project} db={db} onChange={refresh} />}
          {db?.status === 'ready' && children?.(db)}
          {events.data && events.data.length > 0 && (
            <details>
              <summary className="text-muted-foreground cursor-pointer text-xs">
                Registro de la base de datos ({events.data.length})
              </summary>
              <ul className="mt-2 space-y-1 text-xs">
                {events.data.map((e) => (
                  <li key={e.id} className="flex flex-wrap justify-between gap-2">
                    <span>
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
  // Fase 9d: tipo de BD (solo al crearla).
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
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={inject} onChange={(e) => setInject(e.target.checked)} />
        Inyectar la URL en la app como
        <Input
          className="h-8 w-48 font-mono"
          value={envName}
          onChange={(e) => setEnvName(e.target.value)}
          disabled={!inject}
          aria-label="Nombre de la variable"
        />
      </label>
      <p className="text-muted-foreground text-xs">
        Si migras datos de otra BD, créala sin inyectar, importa el dump y activa la inyección al
        final.
      </p>
      {create.isError && <p className="text-destructive">{errorMessage(create.error)}</p>}
      <Button onClick={() => create.mutate()} disabled={create.isPending}>
        {create.isPending ? <Loader2 className="animate-spin" /> : <Database />} Crear base de datos
      </Button>
    </div>
  );
}

function DatabaseDetails({
  project,
  db,
  onChange,
}: {
  project: Project;
  db: ManagedDatabaseInfo;
  onChange: () => void;
}) {
  const [envName, setEnvName] = useState(db.envName);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [typed, setTyped] = useState('');
  const [finalBackup, setFinalBackup] = useState(true);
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
    onSuccess: onChange,
  });
  const retry = useMutation({
    mutationFn: () => api.retryDatabase(project.id),
    onSuccess: onChange,
  });
  const rotate = useMutation({
    mutationFn: () => api.rotateDatabasePassword(project.id),
    onSuccess: () => {
      setConfirmRotate(false);
      onChange();
    },
  });
  const remove = useMutation({
    mutationFn: () => api.deleteDatabase(project.id, typed, finalBackup),
    onSuccess: () => {
      setConfirmDelete(false);
      setTyped('');
      onChange();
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
                ? 'bg-destructive/15 text-destructive'
                : ''
          }
        >
          {db.status !== 'ready' && db.status !== 'failed' && <Loader2 className="animate-spin" />}
          {STATUS_LABEL[db.status]}
        </Badge>
        {db.operation && (
          <Badge variant="outline">
            <Loader2 className="animate-spin" /> {db.operation}
          </Badge>
        )}
        {sample && sample.health !== 'none' && <Badge variant="outline">{sample.health}</Badge>}
        <span className="text-muted-foreground text-xs">
          {MANAGED_DB_FLAVORS[db.flavor].label} ({db.pgVersion ?? '—'}) · CPU {db.cpus} · RAM{' '}
          {db.memoryMb} MB
        </span>
      </div>
      {db.error && (
        <p className="text-destructive flex items-start gap-1.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" /> {db.error}
        </p>
      )}
      {db.status === 'failed' && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => retry.mutate()}
          disabled={retry.isPending}
        >
          <RotateCw /> Reintentar
        </Button>
      )}
      {db.status === 'ready' && (
        <div className="grid gap-2 sm:grid-cols-3">
          <div className="rounded-md border p-2">
            <p className="text-muted-foreground text-xs">Tamaño</p>
            <p className="font-medium tabular-nums">{bytes(sample?.sizeBytes)}</p>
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
            title={`CPU (100 % = un núcleo, límite ${db.cpus})`}
            value={metricsLatest ? `${metricsLatest.cpuPercent.toFixed(1)} %` : '—'}
          >
            <Sparkline
              label="CPU de la BD"
              points={metricsSeries.map((p) => ({ ts: p.ts, value: p.cpuPercent }))}
              format={(v) => `${v.toFixed(1)} %`}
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
      <div className="space-y-1">
        <p className="text-muted-foreground text-xs">URL (la contraseña nunca se muestra)</p>
        <code className="bg-muted block overflow-x-auto rounded px-2 py-1 text-xs">
          {db.maskedUrl}
        </code>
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
          onChange={(e) => setEnvName(e.target.value)}
          aria-label="Nombre de la variable"
        />
        {envName.trim() !== db.envName && (
          <Button
            size="sm"
            variant="outline"
            onClick={() => update.mutate({ envName: envName.trim() })}
          >
            Guardar nombre
          </Button>
        )}
      </div>
      <p className="text-muted-foreground text-xs">
        Los cambios de inyección se aplican con el siguiente deploy o con «Aplicar» en las
        variables. Un rollback NO devuelve la base de datos a su estado anterior.
      </p>
      {update.isError && <p className="text-destructive">{errorMessage(update.error)}</p>}
      <div className="flex flex-wrap gap-2">
        {db.status === 'ready' && (
          <Button variant="outline" size="sm" onClick={() => setShowLogs((v) => !v)}>
            <ScrollText /> {showLogs ? 'Ocultar logs' : 'Ver logs en directo'}
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={busy} onClick={() => setConfirmRotate(true)}>
          <KeyRound /> Rotar contraseña
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="text-destructive"
          disabled={db.status === 'creating' || db.status === 'deleting' || db.operation !== null}
          onClick={() => setConfirmDelete(true)}
        >
          <Trash2 /> Borrar base de datos
        </Button>
      </div>

      {showLogs && db.status === 'ready' && (
        <LiveLogViewer url={api.databaseLogsUrl(project.id)} hint="la contraseña se oculta" />
      )}

      <AlertDialog open={confirmRotate} onOpenChange={setConfirmRotate}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>¿Rotar la contraseña de la base de datos?</AlertDialogTitle>
            <AlertDialogDescription>
              Se genera una contraseña nueva y, si la app está en marcha, se recrea con la URL
              nueva. Mientras tanto (unos segundos) sus conexiones nuevas a la BD fallarán; las
              abiertas siguen.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {rotate.isError && (
            <p className="text-destructive text-sm">{errorMessage(rotate.error)}</p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <Button onClick={() => rotate.mutate()} disabled={rotate.isPending}>
              {rotate.isPending && <Loader2 className="animate-spin" />} Rotar
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={confirmDelete}
        onOpenChange={(open) => {
          setConfirmDelete(open);
          if (!open) setTyped('');
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>¿Borrar la base de datos y sus datos?</AlertDialogTitle>
            <AlertDialogDescription>
              Se borran el contenedor y el volumen con TODOS los datos. Escribe el nombre del
              proyecto (<code>{project.name}</code>) para confirmarlo.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            aria-label="Nombre del proyecto"
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={finalBackup}
              onChange={(e) => setFinalBackup(e.target.checked)}
            />
            Hacer una copia final antes (se conserva 30 días). Si falla, no se borra nada.
          </label>
          {remove.isError && (
            <p className="text-destructive text-sm">{errorMessage(remove.error)}</p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <Button
              variant="destructive"
              disabled={typed !== project.name || remove.isPending}
              onClick={() => remove.mutate()}
            >
              {remove.isPending && <Loader2 className="animate-spin" />} Borrar
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
