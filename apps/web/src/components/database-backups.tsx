import { useRef, useState } from 'react';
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
  DUMP_FORMAT_ADVICE,
  type BackupKind,
  type DatabaseBackupInfo,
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
import { Input } from '@/components/ui/input';
import { bytes } from '@/components/database-section';
import { api, errorMessage } from '@/lib/api';
import { formatDate } from '@/lib/format';

// Copias de seguridad, importación y actualización (Fase 7b). Las copias están en el mismo disco que la
// BD: protegen de errores y borrados, no de perder la máquina (offsite, en la Fase 8).

export const BACKUP_KIND_LABELS: Record<BackupKind, string> = {
  scheduled: 'Diaria',
  manual: 'Manual',
  pre_restore: 'Antes de restaurar',
  pre_import: 'Antes de importar',
  pre_upgrade: 'Antes de actualizar',
  final: 'Final',
};

export function DatabaseBackups({ project, db }: { project: Project; db: ManagedDatabaseInfo }) {
  const queryClient = useQueryClient();
  const busy = db.operation !== null;
  const backups = useQuery({
    queryKey: ['database-backups', project.id],
    queryFn: () => api.getDatabaseBackups(project.id),
    refetchInterval: busy ? 2000 : 30_000,
  });
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['database', project.id] });
    void queryClient.invalidateQueries({ queryKey: ['database-backups', project.id] });
    void queryClient.invalidateQueries({ queryKey: ['database-events', project.id] });
  };
  const backupNow = useMutation({
    mutationFn: () => api.createDatabaseBackup(project.id),
    onSuccess: refresh,
  });
  const upgrade = useMutation({
    mutationFn: () => api.upgradeDatabase(project.id),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: (backupId: string) => api.deleteDatabaseBackup(project.id, backupId),
    onSuccess: refresh,
  });
  const [restoreTarget, setRestoreTarget] = useState<DatabaseBackupInfo | null>(null);

  return (
    <div className="space-y-3 border-t pt-3">
      {db.upgradeAvailable && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-sky-500/40 p-2">
          <ArrowUpCircle className="size-4 text-sky-600" />
          <span>Hay una versión menor nueva de PostgreSQL. Se actualiza con una copia previa.</span>
          <Button
            size="sm"
            variant="outline"
            disabled={busy || upgrade.isPending}
            onClick={() => upgrade.mutate()}
          >
            Actualizar
          </Button>
          {upgrade.isError && (
            <span className="text-destructive">{errorMessage(upgrade.error)}</span>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Copias de seguridad</h3>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || backupNow.isPending}
          onClick={() => backupNow.mutate()}
        >
          {backupNow.isPending ? <Loader2 className="animate-spin" /> : <HardDriveDownload />} Copia
          ahora
        </Button>
      </div>
      <p className="text-muted-foreground text-xs">
        Diaria a las 03:00 (hora de Madrid); se guardan las 7 últimas. Las manuales, hasta que las
        borres. Están en el mismo disco que la BD.
      </p>
      {backupNow.isError && <p className="text-destructive">{errorMessage(backupNow.error)}</p>}
      {backups.data && backups.data.length === 0 && (
        <p className="text-muted-foreground text-xs">Todavía no hay copias.</p>
      )}
      {backups.data && backups.data.length > 0 && (
        <ul className="divide-y rounded-md border text-xs">
          {backups.data.map((b) => (
            <li
              key={b.id}
              className="flex flex-wrap items-center justify-between gap-2 px-2 py-1.5"
            >
              <span className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{BACKUP_KIND_LABELS[b.kind]}</Badge>
                <span className="tabular-nums">{formatDate(b.createdAt)}</span>
                {b.status === 'ok' && (
                  <span className="text-muted-foreground">{bytes(b.sizeBytes)}</span>
                )}
                {(b.status === 'queued' || b.status === 'running') && (
                  <span className="text-muted-foreground flex items-center gap-1">
                    <Loader2 className="size-3 animate-spin" /> en curso
                  </span>
                )}
                {b.status === 'failed' && (
                  <span className="text-destructive">Fallida: {b.error}</span>
                )}
              </span>
              {b.status === 'ok' && (
                <span className="flex gap-1">
                  <Button asChild size="sm" variant="ghost">
                    <a href={api.databaseBackupDownloadUrl(b.id)} download>
                      <Download /> Descargar
                    </a>
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setRestoreTarget(b)}
                  >
                    <Undo2 /> Restaurar
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="text-destructive"
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(b.id)}
                    aria-label="Borrar copia"
                  >
                    <Trash2 />
                  </Button>
                </span>
              )}
            </li>
          ))}
        </ul>
      )}

      <ImportDump project={project} disabled={busy} onDone={refresh} />

      <RestoreDialog
        project={project}
        target={restoreTarget}
        onClose={() => setRestoreTarget(null)}
        onDone={refresh}
      />
    </div>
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
  const upload = useMutation({
    mutationFn: (f: File) => api.importDatabaseDump(project.id, f),
    onSuccess: () => {
      setFile(null);
      setTyped('');
      if (input.current) input.current.value = '';
      onDone();
    },
  });
  return (
    <div className="space-y-2 rounded-md border p-2">
      <p className="font-medium">Importar un dump</p>
      <p className="text-muted-foreground text-xs">
        Reemplaza TODOS los datos actuales (se hace una copia antes). Usa el formato custom:{' '}
        <code>pg_dump -Fc --no-owner --no-acl -d &lt;bd&gt; &gt; copia.dump</code>. Un dump de una
        versión de PostgreSQL más nueva que la BD se rechaza.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={input}
          type="file"
          accept=".dump,.sql,.backup,application/octet-stream"
          className="text-xs"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          disabled={disabled}
        />
        {file && (
          <>
            <Input
              className="h-8 w-52"
              placeholder={`Escribe ${project.name}`}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              aria-label="Nombre del proyecto para confirmar"
            />
            <Button
              size="sm"
              variant="destructive"
              disabled={disabled || upload.isPending || typed !== project.name}
              onClick={() => upload.mutate(file)}
            >
              {upload.isPending ? <Loader2 className="animate-spin" /> : <Upload />} Importar (
              {bytes(file.size)})
            </Button>
          </>
        )}
      </div>
      {upload.isError && (
        <p className="text-destructive text-xs">
          {errorMessage(upload.error)}
          {!errorMessage(upload.error).includes('pg_dump') && <> {DUMP_FORMAT_ADVICE}</>}
        </p>
      )}
    </div>
  );
}

function RestoreDialog({
  project,
  target,
  onClose,
  onDone,
}: {
  project: Project;
  target: DatabaseBackupInfo | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [typed, setTyped] = useState('');
  const restore = useMutation({
    mutationFn: () => api.restoreDatabaseBackup(project.id, target!.id, typed),
    onSuccess: () => {
      setTyped('');
      onClose();
      onDone();
    },
  });
  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) {
          setTyped('');
          restore.reset();
          onClose();
        }
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>¿Restaurar esta copia?</AlertDialogTitle>
          <AlertDialogDescription>
            Se reemplazan TODOS los datos actuales por los de la copia del{' '}
            {target ? formatDate(target.createdAt) : ''}. Antes se hace una copia automática; si la
            restauración falla, la base de datos se deja como estaba. Escribe{' '}
            <code>{project.name}</code> para confirmarlo.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <Input
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          aria-label="Nombre del proyecto"
        />
        {restore.isError && (
          <p className="text-destructive text-sm">{errorMessage(restore.error)}</p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancelar</AlertDialogCancel>
          <Button
            variant="destructive"
            disabled={typed !== project.name || restore.isPending}
            onClick={() => restore.mutate()}
          >
            {restore.isPending && <Loader2 className="animate-spin" />} Restaurar
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// Copias finales de proyectos borrados (30 días): en la lista de proyectos.
export function OrphanBackups() {
  const queryClient = useQueryClient();
  const orphans = useQuery({ queryKey: ['database-orphans'], queryFn: api.getOrphanBackups });
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteOrphanBackup(id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['database-orphans'] }),
  });
  if (!orphans.data || orphans.data.length === 0) return null;
  return (
    <section className="space-y-2">
      <h2 className="text-lg font-medium">Copias de bases de datos de proyectos borrados</h2>
      <p className="text-muted-foreground text-xs">
        Se conservan 30 días desde que se borró el proyecto.
      </p>
      <ul className="divide-y rounded-md border text-sm">
        {orphans.data.map((b) => (
          <li key={b.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <span>
              <code>{b.projectName}</code> — {formatDate(b.createdAt)} · {bytes(b.sizeBytes)}
              {b.expiresAt && (
                <span className="text-muted-foreground">
                  {' '}
                  · caduca el {formatDate(b.expiresAt)}
                </span>
              )}
            </span>
            <span className="flex gap-1">
              <Button asChild size="sm" variant="ghost">
                <a href={api.databaseBackupDownloadUrl(b.id)} download>
                  <Download /> Descargar
                </a>
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="text-destructive"
                onClick={() => remove.mutate(b.id)}
                aria-label="Borrar copia"
              >
                <Trash2 />
              </Button>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
