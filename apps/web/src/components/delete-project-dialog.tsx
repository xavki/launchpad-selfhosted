import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import type { Project } from '@launchpad/shared';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api, errorMessage } from '@/lib/api';

interface Props {
  project: Project | null;
  onOpenChange: (open: boolean) => void;
}

export function DeleteProjectDialog({ project, onOpenChange }: Props) {
  const queryClient = useQueryClient();
  const [typed, setTyped] = useState('');
  const [finalBackup, setFinalBackup] = useState(true);
  const needsConfirm = project?.hasDatabase === true;
  const remove = useMutation({
    mutationFn: (id: string) =>
      api.deleteProject(id, needsConfirm ? { confirmName: typed, finalBackup } : undefined),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      onOpenChange(false);
    },
  });

  return (
    <AlertDialog
      open={project !== null}
      onOpenChange={(open) => {
        if (!open) {
          remove.reset();
          setTyped('');
        }
        onOpenChange(open);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>¿Borrar el proyecto {project?.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            Esta acción no se puede deshacer. Se eliminará la configuración del proyecto.
            {needsConfirm && (
              <>
                {' '}
                <strong>También se borrará su base de datos con todos sus datos.</strong> Escribe el
                nombre del proyecto (<code>{project?.name}</code>) para confirmarlo.
              </>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {needsConfirm && (
          <>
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
              Hacer una copia final de la base de datos (se conserva 30 días). Si falla, sus datos
              no se borran.
            </label>
          </>
        )}
        {remove.isError && (
          <p role="alert" className="text-destructive text-sm">
            {errorMessage(remove.error)}
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>Cancelar</AlertDialogCancel>
          {/* Botón normal (no AlertDialogAction) para que el diálogo no se cierre antes de que termine el borrado. */}
          <Button
            variant="destructive"
            disabled={remove.isPending || (needsConfirm && typed !== project?.name)}
            onClick={() => project && remove.mutate(project.id)}
          >
            {remove.isPending && <Loader2 className="animate-spin" />}
            Borrar
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
