import { tr } from '@launchpad/shared';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import {
  AlertTriangle,
  Database,
  FileUp,
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  buildVisibilityWarning,
  envVarNameIssue,
  envVarWarnings,
  suggestedScope,
  type EnvVarInfo,
  type EnvVarScope,
  type ImportEnvResponse,
  type Project,
} from '@launchpad/shared';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { ErrorText, QueryError } from '@/components/error-text';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';

// Variables de entorno del proyecto.
// - runtime (secretos): solo se escriben. Una vez guardado, el valor no se vuelve a mostrar nunca
//   (la API no lo devuelve): editar = reemplazar.
// - build (públicas): se muestran, porque acaban en la imagen y en el bundle.
// Guardar no aplica nada: el banner de «cambios sin aplicar» ofrece «Aplicar» (misma imagen) o un
// deploy nuevo si cambiaron variables de build.

const SCOPE_LABELS: Record<EnvVarScope, string> = {
  runtime: tr('runtime (secreto)', 'runtime (secret)'),
  build: tr('build (pública)', 'build (public)'),
};

function ScopeBadge({ scope }: { scope: EnvVarScope }) {
  return scope === 'build' ? (
    <Badge variant="secondary" className="bg-sky-500/15 text-sky-700 dark:text-sky-300">
      build
    </Badge>
  ) : (
    <Badge variant="secondary">runtime</Badge>
  );
}

// Ámbito de una variable. fieldset + legend: un lector de pantalla dice de qué variable es cada opción.
function ScopePicker({
  value,
  onChange,
  name,
  legend,
  hideLegend = false,
}: {
  value: EnvVarScope;
  onChange: (scope: EnvVarScope) => void;
  name: string;
  legend: string;
  hideLegend?: boolean;
}) {
  return (
    <fieldset className="text-sm">
      <legend className={hideLegend ? 'sr-only' : 'mb-1 font-medium'}>{legend}</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {(['runtime', 'build'] as const).map((scope) => (
          <label key={scope} className="flex items-center gap-1.5">
            <input
              type="radio"
              name={name}
              checked={value === scope}
              onChange={() => onChange(scope)}
            />
            {SCOPE_LABELS[scope]}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

interface FormState {
  name: string;
  scope: EnvVarScope;
  // El ámbito se ha elegido a mano: ya no lo propone el nombre.
  scopeChosen: boolean;
  value: string;
  editing: EnvVarInfo | null;
}

export function EnvVarsSection({
  project,
  deploying,
}: {
  project: Project;
  // Hay un deploy en curso: aplicar cambios o lanzar otro daría un 409.
  deploying: boolean;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // Se refresca solo: el banner de «cambios sin aplicar» cambia cuando termina un deploy.
  const env = useQuery({
    queryKey: ['env', project.id],
    queryFn: () => api.getEnv(project.id),
    refetchInterval: 10_000,
  });
  const [form, setForm] = useState<FormState | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const refresh = () => queryClient.invalidateQueries({ queryKey: ['env', project.id] });

  const save = useMutation({
    mutationFn: (f: FormState) =>
      api.putEnvVar(project.id, f.name, {
        scope: f.scope,
        // Al editar, vacío = conservar el valor actual (solo cambia el ámbito).
        ...(f.editing && f.value === '' ? {} : { value: f.value }),
      }),
    onSuccess: () => {
      setForm(null);
      void refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (name: string) => api.deleteEnvVar(project.id, name),
    onSuccess: async () => {
      await refresh();
      setDeleting(null);
    },
  });
  // Las dos formas de aplicar los cambios crean un deploy.
  function openDeployment(created: { id: string }) {
    void queryClient.invalidateQueries({ queryKey: ['deployments', project.id] });
    void navigate(`/deployments/${created.id}`);
  }
  const apply = useMutation({
    mutationFn: () => api.applyEnv(project.id),
    onSuccess: openDeployment,
  });
  const redeploy = useMutation({
    mutationFn: () => api.createDeployment(project.id),
    onSuccess: openDeployment,
  });

  const data = env.data;

  // Validación y avisos en el propio formulario (las mismas funciones que usa la API).
  const nameIssue = form ? envVarNameIssue(form.name, form.scope) : null;
  const warnings = form
    ? envVarWarnings(form.name, form.scope, form.value === '' ? undefined : form.value.length)
    : [];
  const needsConfirm = warnings.some((w) => w.strong);
  const canSave =
    form !== null &&
    form.name !== '' &&
    nameIssue === null &&
    (form.editing !== null || form.value !== '') &&
    (!needsConfirm || confirmed);

  function openForm(state: FormState) {
    setForm(state);
    setConfirmed(false);
    save.reset();
  }

  return (
    <section className="space-y-3">
      <h2 className="flex items-center gap-2 text-lg font-medium">
        <KeyRound className="size-4" />
        {tr(' Variables de entorno', ' Environment variables')}
      </h2>

      {data && (data.pending.runtime || data.pending.build) && (
        <Card className="border-amber-500/50">
          <CardContent className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
            <span>
              {tr('Hay ', 'There are ')}
              <strong>{tr('cambios sin aplicar', 'unapplied changes')}</strong>:{' '}
              {data.pending.build
                ? tr(
                    'cambiaron variables de build, que van grabadas en la imagen: hace falta un deploy nuevo.',
                    'build variables changed, and they are baked into the image: a new deploy is needed.',
                  )
                : tr(
                    'la versión en marcha usa las variables anteriores.',
                    'the running version is using the previous variables.',
                  )}
            </span>
            {deploying ? (
              <span className="text-muted-foreground">
                {tr(
                  'Hay un deploy en curso: podrás aplicarlos cuando termine.',
                  'There is a deploy in progress: you can apply them when it finishes.',
                )}
              </span>
            ) : (
              <div className="flex flex-wrap gap-2">
                {data.pending.runtime && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => apply.mutate()}
                    disabled={apply.isPending}
                  >
                    {apply.isPending ? <Loader2 className="animate-spin" /> : <RefreshCw />}
                    {tr('Aplicar (misma imagen,', 'Apply (same image,')}{' '}
                    {project.deployStrategy === 'recreate'
                      ? tr('corte breve', 'short downtime')
                      : tr('sin corte', 'no downtime')}
                    )
                  </Button>
                )}
                {data.pending.build && (
                  <Button size="sm" onClick={() => redeploy.mutate()} disabled={redeploy.isPending}>
                    {redeploy.isPending && <Loader2 className="animate-spin" />}
                    {tr('Desplegar de nuevo', 'Deploy again')}
                  </Button>
                )}
              </div>
            )}
            <ErrorText error={apply.error ?? redeploy.error} className="w-full" />
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="space-y-4 py-4 text-sm">
          {env.isPending && (
            <div className="text-muted-foreground flex items-center gap-2">
              <Loader2 className="size-4 animate-spin" />
              {tr(' Cargando variables…', ' Loading variables…')}
            </div>
          )}
          <QueryError query={env} />

          {data && data.vars.length === 0 && !form && (
            <p className="text-muted-foreground">
              {tr('Este proyecto no tiene variables.', 'This project has no variables.')}
            </p>
          )}
          {data && data.vars.length > 0 && (
            <ul className="divide-y rounded-md border">
              {data.vars.map((v) => (
                <li key={v.name} className="space-y-1 px-3 py-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <code className="font-medium break-all">{v.name}</code>
                      <ScopeBadge scope={v.scope} />
                      {v.scope === 'build' ? (
                        <code className="text-muted-foreground break-all">{v.value ?? '—'}</code>
                      ) : (
                        <span className="text-muted-foreground">
                          {tr('•••••• guardada', '•••••• saved')}
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      <span className="text-muted-foreground mr-2 text-xs">
                        {formatDate(v.updatedAt)}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Editar ${v.name}`}
                        onClick={() =>
                          openForm({
                            name: v.name,
                            scope: v.scope,
                            scopeChosen: true,
                            value: '',
                            editing: v,
                          })
                        }
                      >
                        <Pencil />
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={tr(`Borrar ${v.name}`, `Delete ${v.name}`)}
                        onClick={() => setDeleting(v.name)}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  </div>
                  {v.warnings.map((w) => (
                    <p key={w.code} className="text-xs text-amber-800 dark:text-amber-300">
                      {w.message}
                    </p>
                  ))}
                </li>
              ))}
            </ul>
          )}

          {form && (
            <form
              className="space-y-3 rounded-md border p-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (canSave) save.mutate(form);
              }}
            >
              <div className="space-y-1">
                <Label htmlFor="env-name">{tr('Nombre', 'Name')}</Label>
                <Input
                  id="env-name"
                  value={form.name}
                  disabled={form.editing !== null}
                  autoComplete="off"
                  onChange={(event) => {
                    const name = event.target.value;
                    // El nombre propone el ámbito, pero no pisa el que se haya elegido a mano.
                    setForm({
                      ...form,
                      name,
                      scope: form.scopeChosen ? form.scope : suggestedScope(name),
                    });
                  }}
                  aria-invalid={form.name !== '' && nameIssue !== null}
                  aria-describedby="env-name-error"
                />
                <p id="env-name-error" className="text-destructive text-xs">
                  {form.name !== '' && nameIssue}
                </p>
              </div>
              <ScopePicker
                name="env-scope"
                legend={tr('Ámbito', 'Scope')}
                value={form.scope}
                onChange={(scope) => {
                  setForm({ ...form, scope, scopeChosen: true });
                  setConfirmed(false);
                }}
              />
              <div className="space-y-1">
                <Label htmlFor="env-value">{tr('Valor', 'Value')}</Label>
                <textarea
                  id="env-value"
                  className="border-input dark:bg-input/30 min-h-20 w-full rounded-md border bg-transparent px-3 py-2 font-mono text-sm"
                  value={form.value}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={
                    form.editing
                      ? tr(
                          `Déjalo vacío para conservar el valor actual${form.editing.scope === 'runtime' ? tr(' (no se puede mostrar)', ' (it cannot be shown)') : ''}`,
                          `Leave it empty to keep the current value${form.editing.scope === 'runtime' ? tr(' (no se puede mostrar)', ' (it cannot be shown)') : ''}`,
                        )
                      : ''
                  }
                  onChange={(event) => setForm({ ...form, value: event.target.value })}
                />
              </div>
              {form.scope === 'build' && (
                <p className="text-muted-foreground text-xs">{buildVisibilityWarning()}</p>
              )}
              {warnings.map((w) => (
                <p
                  key={w.code}
                  className="flex items-start gap-1.5 text-xs text-amber-800 dark:text-amber-300"
                >
                  <AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> {w.message}
                </p>
              ))}
              {needsConfirm && (
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(event) => setConfirmed(event.target.checked)}
                  />
                  {tr(
                    'Entiendo que este valor será público',
                    'I understand this value will be public',
                  )}
                </label>
              )}
              <ErrorText error={save.error} />
              <div className="flex gap-2">
                <Button type="submit" size="sm" disabled={!canSave || save.isPending}>
                  {save.isPending && <Loader2 className="animate-spin" />}
                  {tr('Guardar', 'Save')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setForm(null)}
                  disabled={save.isPending}
                >
                  {tr('Cancelar', 'Cancel')}
                </Button>
              </div>
            </form>
          )}

          {importing && (
            <ImportPanel
              projectId={project.id}
              onDone={() => {
                setImporting(false);
                void refresh();
              }}
            />
          )}

          {!form && !importing && (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  openForm({
                    name: '',
                    scope: 'runtime',
                    scopeChosen: false,
                    value: '',
                    editing: null,
                  })
                }
              >
                <Plus />
                {tr(' Añadir variable', ' Add variable')}
              </Button>
              <Button variant="outline" size="sm" onClick={() => setImporting(true)}>
                <FileUp />
                {tr(' Importar .env', ' Import .env')}
              </Button>
            </div>
          )}
          <div className="text-muted-foreground flex items-start gap-2 rounded-md border border-dashed p-3 text-xs">
            <Database className="mt-0.5 size-3.5 shrink-0" />
            <p>
              <strong>{tr('Bases de datos:', 'Databases:')}</strong>
              {tr(
                ' la red de la app está aislada de las demás y sale a Internet. Una base de datos externa (Neon, Supabase, RDS…) funciona poniendo',
                " the app's network is isolated from the others and has Internet access. An external database (Neon, Supabase, RDS…) works by setting",
              )}{' '}
              <code>DATABASE_URL</code>
              {tr(' como variable ', ' as a ')}
              <em>runtime</em>
              {tr(
                '. Para tener una en este servidor, créala más abajo, en «Base de datos»: a otra que ya haya en él, las apps solo llegan si publica un puerto.',
                ' variable. To have one on this server, create it below, under «Database»: apps can only reach another one already on it if it publishes a port.',
              )}
            </p>
          </div>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={tr(`¿Borrar la variable ${deleting}?`, `Delete the variable ${deleting}?`)}
        confirmLabel={tr('Borrar', 'Delete')}
        destructive
        action={remove}
        onConfirm={() => deleting && remove.mutate(deleting)}
      >
        {tr(
          'La app dejará de recibirla cuando se apliquen los cambios. Su valor no se puede recuperar.',
          'The app will stop receiving it once the changes are applied. Its value cannot be recovered.',
        )}
      </ConfirmDialog>
    </section>
  );
}

function ImportPanel({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const [content, setContent] = useState('');
  const [preview, setPreview] = useState<ImportEnvResponse | null>(null);
  const [scopes, setScopes] = useState<Record<string, EnvVarScope>>({});
  const [confirmed, setConfirmed] = useState(false);

  const check = useMutation({
    mutationFn: (overrides: Record<string, EnvVarScope>) =>
      api.importEnv(projectId, { content, dryRun: true, scopes: overrides }),
    onSuccess: (result) => {
      setPreview(result);
      setConfirmed(false);
    },
  });
  const commit = useMutation({
    mutationFn: () => api.importEnv(projectId, { content, dryRun: false, scopes }),
    onSuccess: onDone,
  });

  const blocking =
    preview !== null &&
    (preview.errors.length > 0 ||
      preview.entries.length === 0 ||
      preview.entries.some((e) => e.issue !== null));
  const needsConfirm = preview?.entries.some((e) => e.warnings.some((w) => w.strong)) ?? false;

  return (
    <div className="space-y-3 rounded-md border p-3">
      <Label htmlFor="env-import">
        {tr('Pega el contenido de un .env', 'Paste the contents of a .env file')}
      </Label>
      <textarea
        id="env-import"
        className="border-input dark:bg-input/30 min-h-32 w-full rounded-md border bg-transparent px-3 py-2 font-mono text-sm"
        value={content}
        spellCheck={false}
        autoComplete="off"
        placeholder={'DATABASE_URL="postgres://..."\nVITE_API_URL=https://api.example.com'}
        onChange={(event) => {
          setContent(event.target.value);
          setPreview(null);
        }}
      />
      <p className="text-muted-foreground text-xs">
        {tr('No se expanden referencias como', 'References such as')}{' '}
        <code>
          ${'{'}
          {tr('OTRA', 'OTHER')}
          {'}'}
        </code>
        {tr(
          '. Las variables que ya existan se sobrescriben.',
          'are not expanded. Existing variables are overwritten.',
        )}
      </p>

      {preview && (
        <div className="space-y-2">
          {preview.errors.map((e) => (
            <p key={e.line} className="text-destructive text-xs">
              {tr('Línea ', 'Line ')}
              {e.line}: {e.message}
            </p>
          ))}
          {preview.duplicates.length > 0 && (
            <p className="text-xs text-amber-800 dark:text-amber-300">
              {tr('Repetidas (se usa la última): ', 'Repeated (the last one is used): ')}
              {preview.duplicates.join(', ')}
            </p>
          )}
          <ul className="divide-y rounded-md border">
            {preview.entries.map((e) => (
              <li key={e.name} className="space-y-1 px-3 py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <code className="break-all">{e.name}</code>
                    {e.exists && (
                      <Badge variant="outline">{tr('se sobrescribe', 'will be overwritten')}</Badge>
                    )}
                  </span>
                  <ScopePicker
                    name={`scope-${e.name}`}
                    legend={tr(`Ámbito de ${e.name}`, `Scope of ${e.name}`)}
                    hideLegend
                    value={e.scope}
                    onChange={(scope) => {
                      const next = { ...scopes, [e.name]: scope };
                      setScopes(next);
                      check.mutate(next);
                    }}
                  />
                </div>
                {e.issue && <p className="text-destructive text-xs">{e.issue}</p>}
                {e.warnings.map((w) => (
                  <p key={w.code} className="text-xs text-amber-800 dark:text-amber-300">
                    {w.message}
                  </p>
                ))}
              </li>
            ))}
          </ul>
          {needsConfirm && !blocking && (
            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              {tr(
                'Entiendo que las variables de build marcadas serán públicas',
                'I understand the selected build variables will be public',
              )}
            </label>
          )}
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          onClick={() => check.mutate(scopes)}
          disabled={content.trim() === '' || check.isPending}
        >
          {check.isPending && <Loader2 className="animate-spin" />}
          {tr('Vista previa', 'Preview')}
        </Button>
        {preview && (
          <Button
            size="sm"
            onClick={() => commit.mutate()}
            disabled={blocking || (needsConfirm && !confirmed) || commit.isPending}
          >
            {commit.isPending && <Loader2 className="animate-spin" />}
            {tr('Importar ', 'Import ')}
            {preview.entries.length}
            {tr(' variables', ' variables')}
          </Button>
        )}
        <Button variant="ghost" size="sm" onClick={onDone} disabled={commit.isPending}>
          {tr('Cancelar', 'Cancel')}
        </Button>
      </div>
      <ErrorText error={check.error ?? commit.error} />
    </div>
  );
}
