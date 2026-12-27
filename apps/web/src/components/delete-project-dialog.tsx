import { tr } from '@launchpad/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { Project } from '@launchpad/shared';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { api } from '@/lib/api';

interface Props {
  project: Project | null;
  onClose: () => void;
}

export function DeleteProjectDialog({ project, onClose }: Props) {
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: (input: { id: string; confirm?: { confirmName: string; finalBackup: boolean } }) =>
      api.deleteProject(input.id, input.confirm),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      // La copia final de su BD pasa a la lista de copias de proyectos borrados.
      void queryClient.invalidateQueries({ queryKey: ['database-orphans'] });
      onClose();
    },
  });

  const hasDatabase = project?.hasDatabase === true;
  const deployed = project !== null && project.runtime !== 'none';
  // El nombre se pide si se pierden datos o se corta una web en marcha.
  const askName = hasDatabase || project?.runtime === 'running';

  return (
    <ConfirmDialog
      open={project !== null}
      onClose={onClose}
      title={tr(`¿Borrar el proyecto ${project?.name}?`, `Delete project ${project?.name}?`)}
      confirmLabel={tr('Borrar', 'Delete')}
      destructive
      nameToType={askName ? project?.name : undefined}
      option={
        hasDatabase
          ? {
              label: tr(
                'Hacer una copia final de la base de datos (se conserva 30 días). Si falla, sus datos no se borran.',
                'Make a final backup of the database (kept for 30 days). If it fails, its data is not deleted.',
              ),
              initial: true,
            }
          : undefined
      }
      action={remove}
      onConfirm={({ typed, checked }) =>
        project &&
        remove.mutate({
          id: project.id,
          ...(hasDatabase ? { confirm: { confirmName: typed, finalBackup: checked } } : {}),
        })
      }
    >
      {deployed && (
        <p>
          <strong className="break-all">{project.url}</strong>
          {tr(' dejará de responder.', ' will stop responding.')}
        </p>
      )}
      <p>
        {tr(
          'Se borran su configuración, sus variables de entorno, el webhook y el historial de deploys con sus logs. No se puede deshacer.',
          'Its configuration, environment variables, webhook and deploy history with its logs are deleted. This cannot be undone.',
        )}
      </p>
      {hasDatabase && (
        <p>
          <strong>
            {tr(
              'También se borra su base de datos con todos sus datos.',
              'Its database is also deleted with all its data.',
            )}
          </strong>
        </p>
      )}
    </ConfirmDialog>
  );
}
