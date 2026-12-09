import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Loader2, Lock } from 'lucide-react';
import { GITHUB_TOKEN_REGEX, isClassicGithubToken, type Project } from '@launchpad/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { api, errorMessage } from '@/lib/api';

// Repo privado (Fase 5b): token de GitHub con el que el worker clona. Solo se escribe: una vez guardado,
// la API no lo devuelve nunca (el panel solo sabe si existe). Cambiarlo = reemplazarlo.
export function RepoTokenSection({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const [token, setToken] = useState('');
  const [editing, setEditing] = useState(false);

  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['project', project.id] });
  const save = useMutation({
    mutationFn: () => api.putRepoToken(project.id, token.trim()),
    onSuccess: () => {
      setToken('');
      setEditing(false);
      refresh();
    },
  });
  const remove = useMutation({
    mutationFn: () => api.deleteRepoToken(project.id),
    onSuccess: refresh,
  });

  const trimmed = token.trim();
  const valid = GITHUB_TOKEN_REGEX.test(trimmed);
  const showForm = editing || !project.repoTokenConfigured;

  return (
    <section className="space-y-3">
      <h2 className="flex items-center gap-2 text-lg font-medium">
        <Lock className="size-4" /> Repositorio privado
      </h2>
      <Card>
        <CardContent className="space-y-3 py-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {project.repoTokenConfigured ? (
              <Badge
                variant="secondary"
                className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
              >
                Token configurado (no se puede ver)
              </Badge>
            ) : (
              <Badge variant="secondary">Sin token: el repo se clona como público</Badge>
            )}
            {project.repoTokenConfigured && !editing && (
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
                  Reemplazar token
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => remove.mutate()}
                  disabled={remove.isPending}
                >
                  Quitar token
                </Button>
              </div>
            )}
          </div>

          {showForm && (
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (valid) save.mutate();
              }}
            >
              <Input
                type="password"
                aria-label="Token de GitHub"
                placeholder="github_pat_..."
                autoComplete="off"
                spellCheck={false}
                value={token}
                onChange={(event) => setToken(event.target.value)}
                aria-invalid={trimmed !== '' && !valid}
              />
              {trimmed !== '' && !valid && (
                <p className="text-destructive text-xs">
                  No parece un token de GitHub (github_pat_... o ghp_...)
                </p>
              )}
              {valid && isClassicGithubToken(trimmed) && (
                <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                  Es un token clásico: da acceso a todos tus repos. Mejor uno fine-grained limitado
                  a este repositorio.
                </p>
              )}
              <div className="flex gap-2">
                <Button type="submit" size="sm" disabled={!valid || save.isPending}>
                  {save.isPending && <Loader2 className="animate-spin" />}
                  Guardar token
                </Button>
                {editing && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
                    Cancelar
                  </Button>
                )}
              </div>
            </form>
          )}

          <p className="text-muted-foreground text-xs">
            En GitHub: <em>Settings → Developer settings → Fine-grained tokens</em>. Acceso solo a{' '}
            <code>{project.repoUrl.replace('https://github.com/', '')}</code>, permiso{' '}
            <em>Contents: Read-only</em> y una caducidad. Se guarda cifrado; el worker lo usa solo
            para clonar y nunca aparece en los logs, la URL del repo ni la imagen.
          </p>
          {(save.error ?? remove.error) && (
            <p className="text-destructive" role="alert">
              {errorMessage(save.error ?? remove.error)}
            </p>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
