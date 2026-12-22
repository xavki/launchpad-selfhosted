import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Loader2, Lock } from 'lucide-react';
import { GITHUB_TOKEN_REGEX, isClassicGithubToken, type Project } from '@launchpad/shared';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ErrorText } from '@/components/error-text';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';

// Repo privado: token de GitHub con el que el worker clona. Solo se escribe: una vez guardado,
// la API no lo devuelve nunca (el panel solo sabe si existe). Cambiarlo = reemplazarlo.
export function RepoTokenSection({ project }: { project: Project }) {
  const queryClient = useQueryClient();
  const [token, setToken] = useState('');
  const [editing, setEditing] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['project', project.id] });
  const save = useMutation({
    mutationFn: () => api.putRepoToken(project.id, token.trim()),
    onSuccess: () => {
      setToken('');
      setEditing(false);
      void refresh();
    },
  });
  const remove = useMutation({
    mutationFn: () => api.deleteRepoToken(project.id),
    onSuccess: async () => {
      await refresh();
      setConfirmRemove(false);
    },
  });

  function cancel() {
    // El token a medias no se queda en el campo.
    setToken('');
    save.reset();
    setEditing(false);
  }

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
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" size="sm" onClick={() => setEditing(true)}>
                  Reemplazar token
                </Button>
                <Button variant="outline" size="sm" onClick={() => setConfirmRemove(true)}>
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
                aria-describedby="repo-token-error"
              />
              <p id="repo-token-error" className="text-destructive text-xs">
                {trimmed !== '' &&
                  !valid &&
                  'No parece un token de GitHub (github_pat_... o ghp_...)'}
              </p>
              {valid && isClassicGithubToken(trimmed) && (
                <p className="flex items-start gap-1.5 text-xs text-amber-800 dark:text-amber-300">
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
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={cancel}
                    disabled={save.isPending}
                  >
                    Cancelar
                  </Button>
                )}
              </div>
              <ErrorText error={save.error} />
            </form>
          )}

          <p className="text-muted-foreground text-xs">
            En GitHub: <em>Settings → Developer settings → Fine-grained tokens</em>. Acceso solo a{' '}
            <code>{project.repoUrl.replace('https://github.com/', '')}</code>, permiso{' '}
            <em>Contents: Read-only</em> y una caducidad. Se guarda cifrado; el worker lo usa solo
            para clonar y nunca aparece en los logs, la URL del repo ni la imagen.
          </p>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        title="¿Quitar el token de GitHub?"
        confirmLabel="Quitar token"
        destructive
        action={remove}
        onConfirm={() => remove.mutate()}
      >
        El token se borra y no se puede recuperar. Si el repositorio es privado, los deploys
        fallarán hasta que guardes otro; la versión en marcha no se ve afectada.
      </ConfirmDialog>
    </section>
  );
}
