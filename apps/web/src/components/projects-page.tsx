import { tr } from '@launchpad/shared';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FolderGit2, GitBranch, Globe, Loader2, Pencil, Plus, Trash2 } from 'lucide-react';
import { Link } from 'react-router';
import type { Project } from '@launchpad/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { OrphanBackups } from '@/components/database-backups';
import { DeleteProjectDialog } from '@/components/delete-project-dialog';
import { RuntimeBadge } from '@/components/deployment-status-badge';
import { LoadError } from '@/components/load-error';
import { PageHeading } from '@/components/page-heading';
import { ProjectFormDialog } from '@/components/project-form-dialog';
import { api } from '@/lib/api';
import { PROJECT_TYPE_LABELS } from '@/lib/labels';

export function ProjectsPage() {
  const projects = useQuery({
    queryKey: ['projects'],
    queryFn: api.listProjects,
    // Un push puede desplegar sin que nadie toque el panel.
    refetchInterval: 15_000,
  });

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<Project | undefined>();
  const [deleting, setDeleting] = useState<Project | null>(null);

  function openCreate() {
    setEditing(undefined);
    setFormOpen(true);
  }

  function openEdit(project: Project) {
    setEditing(project);
    setFormOpen(true);
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <PageHeading title={tr('Proyectos', 'Projects')} />
        {projects.data && projects.data.length > 0 && (
          <Button onClick={openCreate}>
            <Plus />
            {tr(' Nuevo proyecto', ' New project')}
          </Button>
        )}
      </div>

      {projects.isPending && (
        <div className="text-muted-foreground flex items-center justify-center gap-2 py-16">
          <Loader2 className="animate-spin" />
          {tr(' Cargando proyectos…', ' Loading projects…')}
        </div>
      )}

      {projects.isLoadingError && (
        <LoadError error={projects.error} onRetry={() => void projects.refetch()}>
          {tr('No se pudieron cargar los proyectos:', 'Could not load the projects:')}{' '}
        </LoadError>
      )}

      {projects.data?.length === 0 && (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
            <FolderGit2 className="text-muted-foreground size-10" />
            <h2 className="text-lg font-medium">{tr('Aún no hay proyectos', 'No projects yet')}</h2>
            <p className="text-muted-foreground max-w-sm text-sm">
              {tr(
                'Crea tu primer proyecto a partir de un repositorio de GitHub para empezar a desplegarlo.',
                'Create your first project from a GitHub repository to start deploying it.',
              )}
            </p>
            <Button onClick={openCreate} className="mt-2">
              <Plus />
              {tr(' Crear proyecto', ' Create project')}
            </Button>
          </CardContent>
        </Card>
      )}

      {projects.data && projects.data.length > 0 && (
        <ul className="grid gap-3">
          {projects.data.map((project) => (
            <li key={project.id}>
              <ProjectCard
                project={project}
                onEdit={() => openEdit(project)}
                onDelete={() => setDeleting(project)}
              />
            </li>
          ))}
        </ul>
      )}

      <OrphanBackups />

      <ProjectFormDialog open={formOpen} onOpenChange={setFormOpen} project={editing} />
      <DeleteProjectDialog project={deleting} onClose={() => setDeleting(null)} />
    </div>
  );
}

function ProjectCard({
  project,
  onEdit,
  onDelete,
}: {
  project: Project;
  onEdit: () => void;
  onDelete: () => void;
}) {
  return (
    <Card className="py-4">
      <CardContent className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="min-w-0 truncate font-medium">
              <Link to={`/projects/${project.id}`} className="hover:underline">
                {project.name}
              </Link>
            </h2>
            <RuntimeBadge runtime={project.runtime} />
            <Badge variant="secondary">{PROJECT_TYPE_LABELS[project.type]}</Badge>
          </div>
          <div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <span className="flex min-w-0 items-center gap-1">
              <FolderGit2 className="size-3.5 shrink-0" />
              <span className="truncate">{project.repoUrl.replace('https://github.com/', '')}</span>
            </span>
            <span className="flex min-w-0 items-center gap-1">
              <GitBranch className="size-3.5 shrink-0" />
              <span className="truncate">{project.branch}</span>
            </span>
            <span className="flex min-w-0 items-center gap-1">
              <Globe className="size-3.5 shrink-0" />
              <span className="truncate">{project.subdomain}</span>
            </span>
            <span>
              {tr('Puerto ', 'Port ')}
              {project.port}
            </span>
          </div>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={onEdit}
            aria-label={`Editar ${project.name}`}
          >
            <Pencil />
            {tr(' Editar', ' Edit')}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={onDelete}
            className="text-destructive"
            aria-label={tr(`Borrar ${project.name}`, `Delete ${project.name}`)}
          >
            <Trash2 />
            {tr(' Borrar', ' Delete')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
