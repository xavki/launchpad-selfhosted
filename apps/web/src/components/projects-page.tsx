import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  FolderGit2,
  GitBranch,
  Globe,
  Loader2,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-react';
import { Link } from 'react-router';
import type { Project } from '@launchpad/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { OrphanBackups } from '@/components/database-backups';
import { DeleteProjectDialog } from '@/components/delete-project-dialog';
import { RuntimeBadge } from '@/components/deployment-status-badge';
import { ProjectFormDialog } from '@/components/project-form-dialog';
import { api, errorMessage } from '@/lib/api';

export function ProjectsPage() {
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.listProjects });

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
    <>
      <div className="mb-6 flex items-center justify-between gap-4">
        <h1 className="text-2xl font-semibold">Proyectos</h1>
        {projects.data && projects.data.length > 0 && (
          <Button onClick={openCreate}>
            <Plus /> Nuevo proyecto
          </Button>
        )}
      </div>

      {projects.isPending && (
        <div className="text-muted-foreground flex items-center justify-center gap-2 py-16">
          <Loader2 className="animate-spin" /> Cargando proyectos…
        </div>
      )}

      {projects.isError && (
        <Card className="border-destructive/50">
          <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
            <AlertCircle className="text-destructive size-8" />
            <p>No se pudieron cargar los proyectos: {errorMessage(projects.error)}</p>
            <Button variant="outline" onClick={() => projects.refetch()}>
              Reintentar
            </Button>
          </CardContent>
        </Card>
      )}

      {projects.data?.length === 0 && (
        <Card className="border-dashed">
          <CardContent className="flex flex-col items-center gap-3 py-16 text-center">
            <FolderGit2 className="text-muted-foreground size-10" />
            <h2 className="text-lg font-medium">Aún no hay proyectos</h2>
            <p className="text-muted-foreground max-w-sm text-sm">
              Crea tu primer proyecto a partir de un repositorio de GitHub para empezar a
              desplegarlo.
            </p>
            <Button onClick={openCreate} className="mt-2">
              <Plus /> Crear proyecto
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

      <ProjectFormDialog open={formOpen} onOpenChange={setFormOpen} project={editing} />
      <OrphanBackups />

      <DeleteProjectDialog project={deleting} onOpenChange={(open) => !open && setDeleting(null)} />
    </>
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
          <div className="flex items-center gap-2">
            <h3 className="truncate font-medium">
              <Link to={`/projects/${project.id}`} className="hover:underline">
                {project.name}
              </Link>
            </h3>
            <RuntimeBadge runtime={project.runtime} />
            <Badge variant="secondary">{project.type}</Badge>
          </div>
          <div className="text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <span className="flex min-w-0 items-center gap-1">
              <FolderGit2 className="size-3.5 shrink-0" />
              <span className="truncate">{project.repoUrl.replace('https://github.com/', '')}</span>
            </span>
            <span className="flex items-center gap-1">
              <GitBranch className="size-3.5" /> {project.branch}
            </span>
            <span className="flex items-center gap-1">
              <Globe className="size-3.5" /> {project.subdomain}
            </span>
            <span>:{project.port}</span>
          </div>
        </div>
        <div className="flex shrink-0 gap-2">
          <Button variant="outline" size="sm" onClick={onEdit}>
            <Pencil /> Editar
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={onDelete}
            className="text-destructive hover:text-destructive"
          >
            <Trash2 /> Borrar
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
