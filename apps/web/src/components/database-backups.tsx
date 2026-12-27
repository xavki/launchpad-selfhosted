import { tr } from '@launchpad/shared';
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ArrowUpCircle,
  Download,
  HardDriveDownload,
  Loader2,
  Trash2,
  Undo2,
  Upload,
} from 'lucide-react';
import {
  DEFAULT_IMPORT_MAX_MB,
  DUMP_FORMAT_ADVICE,
  type BackupKind,
  type DatabaseBackupInfo,
  type ManagedDatabaseInfo,
  type Project,
} from '@launchpad/shared';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ErrorText, QueryError } from '@/components/error-text';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api, ApiClientError, errorMessage } from '@/lib/api';
import { formatBytes, formatDate } from '@/lib/format';

// Copias de seguridad, importación y actualización. Las copias están en el mismo disco que la BD: protegen de
// errores y borrados, no de perder la máquina.

export const BACKUP_KIND_LABELS: Record<BackupKind, string> = {
  scheduled: tr('Diaria', 'Daily'),
  manual: tr('Manual', 'Manual'),
  pre_restore: tr('Antes de restaurar', 'Before restore'),
  pre_import: tr('Antes de importar', 'Before import'),
  pre_upgrade: tr('Antes de actualizar', 'Before upgrade'),
  final: tr('Final', 'Final'),
};

// db = null: el proyecto no tiene BD (o ya no). Sus copias se siguen viendo y descargando: justo después de
// borrarla, o con ella en «Error», es cuando más falta hacen.
export function DatabaseBackups({
  project,
  db,
}: {
  project: Project;
  db: ManagedDatabaseInfo | null;
}) {
  const queryClient = useQueryClient();
  const [confirmUpgrade, setConfirmUpgrade] = useState(false);
  const [restoring, setRestoring] = useState<DatabaseBackupInfo | null>(null);
  const [deleting, setDeleting] = useState<DatabaseBackupInfo | null>(null);
  const ready = db?.status === 'ready';
  const busy = db !== null && db.operation !== null;
  const backups = useQuery({
    queryKey: ['database-backups', project.id],
    queryFn: () => api.getDatabaseBackups(project.id),
    refetchInterval: busy ? 2000 : 30_000,
  });
  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ['database', project.id] }),
      queryClient.invalidateQueries({ queryKey: ['database-backups', project.id] }),
      queryClient.invalidateQueries({ queryKey: ['database-events', project.id] }),
    ]);
  const backupNow = useMutation({
    mutationFn: () => api.createDatabaseBackup(project.id),
    onSuccess: refresh,
  });
  const upgrade = useMutation({
    mutationFn: () => api.upgradeDatabase(project.id),
    onSuccess: () => {
      setConfirmUpgrade(false);
      void refresh();
    },
  });
  const restore = useMutation({
    mutationFn: (input: { backupId: string; confirmName: string }) =>
      api.restoreDatabaseBackup(project.id, input.backupId, input.confirmName),
    onSuccess: () => {
      setRestoring(null);
      void refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (backupId: string) => api.deleteDatabaseBackup(project.id, backupId),
    onSuccess: async () => {
      await refresh();
      setDeleting(null);
    },
  });
  const list = backups.data ?? [];
  // Un proyecto que nunca ha tenido BD: no hay nada que contar.
  if (!db && list.length === 0) {
    return (
      <QueryError query={backups}>
        {tr('No se pudieron cargar las copias de seguridad: ', 'Could not load the backups: ')}
      </QueryError>
    );
  }

  return (
    <div className="space-y-3 border-t pt-3">
      {ready && db.upgradeAvailable && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-sky-500/40 p-2">
          <ArrowUpCircle className="size-4 text-sky-600" />
          <span>
            {tr(
              'Hay una versión menor nueva de PostgreSQL. Se actualiza con una copia previa.',
              'A new minor version of PostgreSQL is available. It is upgraded after making a backup.',
            )}
          </span>
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => setConfirmUpgrade(true)}
          >
            {tr('Actualizar', 'Upgrade')}
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{tr('Copias de seguridad', 'Backups')}</h3>
        {ready && (
          <Button
            size="sm"
            variant="outline"
            disabled={busy || backupNow.isPending}
            onClick={() => backupNow.mutate()}
          >
            {backupNow.isPending ? <Loader2 className="animate-spin" /> : <HardDriveDownload />}{' '}
            {tr('Copia ahora', 'Back up now')}
          </Button>
        )}
      </div>
      <p className="text-muted-foreground text-xs">
        {db
          ? tr(
              'Diaria a las 03:00 (hora de Madrid); se guardan las 7 últimas. Las manuales, hasta que las borres. Están en el mismo disco que la BD.',
              'Daily at 03:00 (Madrid time); the last 7 are kept. Manual ones stay until you delete them. They are on the same disk as the database.',
            )
          : tr(
              'Son de la base de datos que tuvo este proyecto. Crea una base de datos para restaurar una copia.',
              'These belong to the database this project used to have. Create a database to restore a backup.',
            )}
        {db?.status === 'failed' &&
          tr(
            ' Para restaurar una, la base de datos tiene que volver a estar en marcha.',
            ' To restore one, the database has to be running again.',
          )}
      </p>
      <ErrorText error={backupNow.error} />
      {backups.isPending && (
        <p className="text-muted-foreground flex items-center gap-2 text-xs">
          <Loader2 className="size-3 animate-spin" />
          {tr(' Cargando copias…', ' Loading backups…')}
        </p>
      )}
      <QueryError query={backups}>
        {tr('No se pudieron cargar las copias de seguridad: ', 'Could not load the backups: ')}
      </QueryError>
      {backups.data?.length === 0 && (
        <p className="text-muted-foreground text-xs">
          {tr('Todavía no hay copias.', 'No backups yet.')}
        </p>
      )}
      {list.length > 0 && (
        <ul className="divide-y rounded-md border text-xs">
          {list.map((b) => (
            <li
              key={b.id}
              className="flex flex-wrap items-center justify-between gap-2 px-2 py-1.5"
            >
              <span className="flex min-w-0 flex-wrap items-center gap-2">
                <Badge variant="outline">{BACKUP_KIND_LABELS[b.kind]}</Badge>
                <span className="tabular-nums">{formatDate(b.createdAt)}</span>
                {b.status === 'ok' && (
                  <span className="text-muted-foreground">
                    {formatBytes(b.sizeBytes)}
                    {b.expiresAt &&
                      tr(
                        ` · caduca el ${formatDate(b.expiresAt)}`,
                        ` · expires on ${formatDate(b.expiresAt)}`,
                      )}
                  </span>
                )}
                {(b.status === 'queued' || b.status === 'running') && (
                  <span className="text-muted-foreground flex items-center gap-1">
                    <Loader2 className="size-3 animate-spin" />
                    {tr(' en curso', ' in progress')}
                  </span>
                )}
                {b.status === 'failed' && (
                  <span className="text-destructive min-w-0 break-words">
                    {tr('Fallida: ', 'Failed: ')}
                    {b.error}
                  </span>
                )}
              </span>
              <span className="flex flex-wrap gap-1">
                {b.status === 'ok' && <DownloadLink backup={b} />}
                {b.status === 'ok' && ready && (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setRestoring(b)}
                    aria-label={tr(
                      `Restaurar la copia del ${formatDate(b.createdAt)}`,
                      `Restore the backup from ${formatDate(b.createdAt)}`,
                    )}
                  >
                    <Undo2 />
                    {tr(' Restaurar', ' Restore')}
                  </Button>
                )}
                {(b.status === 'ok' || b.status === 'failed') && (
                  <DeleteButton backup={b} onClick={() => setDeleting(b)} />
                )}
              </span>
            </li>
          ))}
        </ul>
      )}

      {ready && <ImportDump project={project} disabled={busy} onDone={refresh} />}

      <ConfirmDialog
        open={confirmUpgrade}
        onClose={() => setConfirmUpgrade(false)}
        title={tr('¿Actualizar PostgreSQL?', 'Upgrade PostgreSQL?')}
        confirmLabel={tr('Actualizar', 'Upgrade')}
        action={upgrade}
        onConfirm={() => upgrade.mutate()}
      >
        {tr(
          'Primero se hace una copia y después se recrea el contenedor con la versión nueva. Durante unos segundos la base de datos no responderá y la app puede dar errores.',
          'A backup is made first and then the container is recreated with the new version. For a few seconds the database will not respond and the app may return errors.',
        )}
      </ConfirmDialog>

      <ConfirmDialog
        open={restoring !== null}
        onClose={() => setRestoring(null)}
        title={tr('¿Restaurar esta copia?', 'Restore this backup?')}
        confirmLabel={tr('Restaurar', 'Restore')}
        destructive
        nameToType={project.name}
        action={restore}
        onConfirm={({ typed }) =>
          restoring && restore.mutate({ backupId: restoring.id, confirmName: typed })
        }
      >
        {tr(
          'Se reemplazan TODOS los datos actuales por los de la copia del',
          'ALL current data will be replaced with the data from the backup of',
        )}{' '}
        {restoring && formatDate(restoring.createdAt)}
        {tr(
          '. Antes se hace una copia automática; si la restauración falla, la base de datos se deja como estaba.',
          '. An automatic backup is made first; if the restore fails, the database is left as it was.',
        )}
      </ConfirmDialog>

      <DeleteBackupDialog
        backup={deleting}
        lastResort={db === null || deleting?.kind === 'final'}
        onClose={() => setDeleting(null)}
        action={remove}
        onConfirm={remove.mutate}
      />
    </div>
  );
}

function DownloadLink({ backup }: { backup: DatabaseBackupInfo }) {
  return (
    <Button asChild size="sm" variant="ghost">
      <a
        href={api.databaseBackupDownloadUrl(backup.id)}
        download
        aria-label={tr(
          `Descargar la copia del ${formatDate(backup.createdAt)}`,
          `Download the backup from ${formatDate(backup.createdAt)}`,
        )}
      >
        <Download />
        {tr(' Descargar', ' Download')}
      </a>
    </Button>
  );
}

function DeleteButton({ backup, onClick }: { backup: DatabaseBackupInfo; onClick: () => void }) {
  return (
    <Button
      size="sm"
      variant="ghost"
      className="text-destructive"
      onClick={onClick}
      aria-label={tr(
        `Borrar la copia del ${formatDate(backup.createdAt)}`,
        `Delete the backup from ${formatDate(backup.createdAt)}`,
      )}
    >
      <Trash2 />
    </Button>
  );
}

// Borrar una copia no tiene vuelta atrás. Si ya no existe la BD de la que salió (lastResort), puede ser lo
// único que queda de esos datos: se pide además escribir el nombre.
function DeleteBackupDialog({
  backup,
  lastResort,
  onClose,
  action,
  onConfirm,
}: {
  backup: DatabaseBackupInfo | null;
  lastResort: boolean;
  onClose: () => void;
  action: { isPending: boolean; error: unknown; reset: () => void };
  onConfirm: (backupId: string) => void;
}) {
  const failed = backup?.status === 'failed';
  return (
    <ConfirmDialog
      open={backup !== null}
      onClose={onClose}
      title={
        failed
          ? tr('¿Quitar esta copia fallida?', 'Remove this failed backup?')
          : tr('¿Borrar esta copia de seguridad?', 'Delete this backup?')
      }
      confirmLabel={failed ? tr('Quitar', 'Remove') : tr('Borrar copia', 'Delete backup')}
      destructive
      nameToType={lastResort && !failed ? backup?.projectName : undefined}
      action={action}
      onConfirm={() => backup && onConfirm(backup.id)}
    >
      {backup && (
        <>
          <p>
            {BACKUP_KIND_LABELS[backup.kind]} · {formatDate(backup.createdAt)}
            {!failed && ` · ${formatBytes(backup.sizeBytes)}`}
            {tr(' · proyecto', ' · project')} <code>{backup.projectName}</code>
          </p>
          <p>
            {failed
              ? tr(
                  'No contiene datos: solo desaparece de la lista.',
                  'It holds no data: it just disappears from the list.',
                )
              : tr(
                  'Se borra para siempre: no se podrá descargar ni restaurar.',
                  'It is deleted for good: you will not be able to download or restore it.',
                )}
            {lastResort &&
              !failed &&
              tr(
                ' Puede ser la única copia que queda de esos datos.',
                ' It may be the only remaining copy of that data.',
              )}
          </p>
        </>
      )}
    </ConfirmDialog>
  );
}

function ImportDump({
  project,
  disabled,
  onDone,
}: {
  project: Project;
  disabled: boolean;
  onDone: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [typed, setTyped] = useState('');
  const [percent, setPercent] = useState(0);
  const upload = useMutation({
    mutationFn: (f: File) => api.importDatabaseDump(project.id, f, setPercent),
    onMutate: () => setPercent(0),
    onSuccess: () => {
      setFile(null);
      setTyped('');
      if (input.current) input.current.value = '';
      onDone();
    },
  });

  // Cerrar la pestaña corta la subida: el navegador pregunta antes.
  useEffect(() => {
    if (!upload.isPending) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [upload.isPending]);

  return (
    <div className="space-y-2 rounded-md border p-2">
      <h3 className="font-medium">{tr('Importar un dump', 'Import a dump')}</h3>
      <p id="dump-help" className="text-muted-foreground text-xs">
        {tr(
          'Reemplaza TODOS los datos actuales (se hace una copia antes). Solo vale el formato propio de',
          'Replaces ALL current data (a backup is made first). Only the custom format of',
        )}{' '}
        <code>pg_dump</code>
        {tr(', no un fichero SQL:', 'works, not a SQL file:')}{' '}
        <code>
          {tr(
            'pg_dump -Fc --no-owner --no-acl -d <bd> > copia.dump',
            'pg_dump -Fc --no-owner --no-acl -d <db> > backup.dump',
          )}
        </code>
        {tr(
          '. Un dump de una versión de PostgreSQL más nueva que la BD se rechaza. Tamaño máximo por defecto:',
          '. A dump from a PostgreSQL version newer than the database is rejected. Default maximum size:',
        )}{' '}
        {DEFAULT_IMPORT_MAX_MB} MB.
      </p>
      <div className="space-y-1">
        <Label htmlFor="dump-file">{tr('Fichero del dump', 'Dump file')}</Label>
        <input
          id="dump-file"
          ref={input}
          type="file"
          accept=".dump,.backup,application/octet-stream"
          aria-describedby="dump-help"
          className="max-w-full text-xs"
          onChange={(e) => {
            // Otro fichero, otra confirmación.
            setFile(e.target.files?.[0] ?? null);
            setTyped('');
            upload.reset();
          }}
          disabled={disabled || upload.isPending}
        />
      </div>
      {file && (
        <div className="flex flex-wrap items-end gap-2">
          <div className="space-y-1">
            <Label htmlFor="dump-confirm">
              <span>
                {tr('Escribe ', 'Type ')}
                <code>{project.name}</code>
                {tr(' para confirmarlo', ' to confirm')}
              </span>
            </Label>
            <Input
              id="dump-confirm"
              className="h-8 w-60"
              value={typed}
              autoComplete="off"
              onChange={(e) => setTyped(e.target.value)}
              disabled={upload.isPending}
            />
          </div>
          <Button
            size="sm"
            variant="destructive"
            disabled={disabled || upload.isPending || typed !== project.name}
            onClick={() => upload.mutate(file)}
          >
            {upload.isPending ? <Loader2 className="animate-spin" /> : <Upload />}
            {tr(' Importar (', ' Import (')}
            {formatBytes(file.size)})
          </Button>
          {upload.isPending && (
            <div className="flex w-full items-center gap-2 text-xs">
              <progress
                max={100}
                value={percent}
                aria-label={tr('Subida del dump', 'Dump upload')}
              />
              {percent < 100
                ? tr(
                    `Subiendo: ${percent} %. No cierres esta página.`,
                    `Uploading: ${percent}%. Do not close this page.`,
                  )
                : tr('Comprobando…', 'Checking…')}
            </div>
          )}
        </div>
      )}
      {upload.isError && (
        <p role="alert" className="text-destructive text-sm">
          {errorMessage(upload.error)} {needsFormatAdvice(upload.error) && DUMP_FORMAT_ADVICE}
        </p>
      )}
    </div>
  );
}

// El consejo de formato solo tiene sentido si lo que falla es el formato, y si el mensaje no lo trae ya.
function needsFormatAdvice(error: unknown): boolean {
  return (
    error instanceof ApiClientError &&
    error.body.error === 'INVALID_DUMP' &&
    !errorMessage(error).includes('pg_dump')
  );
}

// Copias finales de proyectos borrados (30 días): en la lista de proyectos.
export function OrphanBackups() {
  const queryClient = useQueryClient();
  const orphans = useQuery({ queryKey: ['database-orphans'], queryFn: api.getOrphanBackups });
  const [deleting, setDeleting] = useState<DatabaseBackupInfo | null>(null);
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteOrphanBackup(id),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['database-orphans'] });
      setDeleting(null);
    },
  });
  const list = orphans.data ?? [];
  if (list.length === 0) {
    return (
      <QueryError query={orphans}>
        {tr(
          'No se pudieron cargar las copias de proyectos borrados:',
          'Could not load the backups of deleted projects:',
        )}{' '}
      </QueryError>
    );
  }
  return (
    <section className="space-y-2">
      <h2 className="text-lg font-medium">
        {tr(
          'Copias de bases de datos de proyectos borrados',
          'Database backups of deleted projects',
        )}
      </h2>
      <p className="text-muted-foreground text-xs">
        {tr(
          'Se conservan 30 días desde que se borró el proyecto.',
          'They are kept for 30 days after the project is deleted.',
        )}
      </p>
      <ul className="divide-y rounded-md border text-sm">
        {list.map((b) => (
          <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <span className="min-w-0 break-words">
              <code>{b.projectName}</code> — {formatDate(b.createdAt)} · {formatBytes(b.sizeBytes)}
              {b.expiresAt &&
                tr(
                  ` · caduca el ${formatDate(b.expiresAt)}`,
                  ` · expires on ${formatDate(b.expiresAt)}`,
                )}
            </span>
            <span className="flex gap-1">
              <DownloadLink backup={b} />
              <DeleteButton backup={b} onClick={() => setDeleting(b)} />
            </span>
          </li>
        ))}
      </ul>
      <DeleteBackupDialog
        backup={deleting}
        lastResort
        onClose={() => setDeleting(null)}
        action={remove}
        onConfirm={remove.mutate}
      />
    </section>
  );
}
