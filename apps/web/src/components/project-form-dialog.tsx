import { tr } from '@launchpad/shared';
import { useState, type FormEvent } from 'react';
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import {
  createProjectSchema,
  RELEASE_TIMEOUT_DEFAULT,
  type DeployStrategy,
  type Project,
} from '@launchpad/shared';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ErrorText } from '@/components/error-text';
import { describedBy, FieldHelp, TextField } from '@/components/text-field';
import { Label } from '@/components/ui/label';
import { api, ApiClientError } from '@/lib/api';
import { STRATEGY_LABELS } from '@/lib/format';
import { useFocusFirstError } from '@/lib/use-focus-first-error';
import { cn } from '@/lib/utils';

type BasicField = 'name' | 'repoUrl' | 'branch' | 'subdomain' | 'port' | 'healthcheckPath';
// Configuración de apps completas (multi-stage, migraciones, límites y estrategia).
type AdvancedField =
  | 'buildTarget'
  | 'releaseTarget'
  | 'releaseCommand'
  | 'releaseTimeoutSeconds'
  | 'cpus'
  | 'memoryMb'
  | 'deployStrategy';
type FieldName = BasicField | AdvancedField;
type FieldErrors = Partial<Record<FieldName, string>>;

interface FieldDef<T extends FieldName> {
  name: T;
  label: string;
  placeholder: string;
  hint?: string;
}

const FIELDS: FieldDef<BasicField>[] = [
  {
    name: 'name',
    label: tr('Nombre', 'Name'),
    placeholder: 'mi-app',
    hint: tr('Minúsculas, números y guiones', 'Lowercase letters, numbers and hyphens'),
  },
  {
    name: 'repoUrl',
    label: tr('Repositorio de GitHub', 'GitHub repository'),
    placeholder: tr('https://github.com/usuario/repo', 'https://github.com/user/repo'),
  },
  { name: 'branch', label: tr('Rama', 'Branch'), placeholder: 'main' },
  { name: 'subdomain', label: tr('Subdominio', 'Subdomain'), placeholder: 'mi-app' },
  {
    name: 'port',
    label: tr('Puerto interno', 'Internal port'),
    placeholder: '3000',
    hint: tr(
      'Puerto en el que escucha tu app (un cambio se aplica en el siguiente deploy)',
      'Port your app listens on (a change is applied on the next deploy)',
    ),
  },
  {
    name: 'healthcheckPath',
    label: tr('Ruta del healthcheck', 'Healthcheck path'),
    placeholder: '/',
    hint: tr(
      'Debe responder 2xx/3xx antes de recibir tráfico (apps sin Dockerfile propio)',
      'It must answer 2xx/3xx before receiving traffic (apps without their own Dockerfile)',
    ),
  },
];

const ADVANCED_FIELDS: FieldDef<Exclude<AdvancedField, 'releaseCommand' | 'deployStrategy'>>[] = [
  {
    name: 'buildTarget',
    label: tr('Etapa del Dockerfile (build target)', 'Dockerfile stage (build target)'),
    placeholder: 'web',
    hint: tr(
      'Solo con Dockerfile propio multi-stage. Vacío = la última etapa. Se aplica en el siguiente deploy.',
      'Only with your own multi-stage Dockerfile. Empty = the last stage. Applied on the next deploy.',
    ),
  },
  {
    name: 'releaseTarget',
    label: tr('Etapa de la imagen de release', 'Release image stage'),
    placeholder: 'migrate',
    hint: tr(
      'Se construye del mismo commit. Vacío = el release usa la imagen de la app.',
      'Built from the same commit. Empty = the release uses the app image.',
    ),
  },
  {
    name: 'releaseTimeoutSeconds',
    label: tr('Timeout del release (s)', 'Release timeout (s)'),
    placeholder: String(RELEASE_TIMEOUT_DEFAULT),
  },
  {
    name: 'cpus',
    label: 'CPU',
    placeholder: tr('por defecto', 'default'),
    hint: tr(
      'Entre 0,1 y 4 (y el tope del servidor). Vacío = el valor por defecto.',
      "Between 0.1 and 4 (and the server's cap). Empty = the default value.",
    ),
  },
  {
    name: 'memoryMb',
    label: tr('RAM (MB)', 'RAM (MB)'),
    placeholder: tr('por defecto', 'default'),
    hint: tr(
      'Entre 64 y 8192 (y el tope del servidor). Vacío = el valor por defecto.',
      "Between 64 and 8192 (and the server's cap). Empty = the default value.",
    ),
  },
];

const RELEASE_COMMAND_HINT = tr(
  'Un argumento por línea, sin shell (sustituye al CMD de la imagen y respeta su ENTRYPOINT). Vacío con etapa de release = su CMD. Se ejecuta antes de arrancar la versión nueva; si falla, se mantiene la anterior. Ni el rollback ni «Aplicar» lo ejecutan.',
  'One argument per line, no shell (replaces the image CMD and respects its ENTRYPOINT). Empty with a release stage = its CMD. It runs before the new version starts; if it fails, the previous one is kept. Neither rollback nor «Apply» runs it.',
);

const ADVANCED_NAMES: FieldName[] = [
  ...ADVANCED_FIELDS.map((field) => field.name),
  'releaseCommand',
  'deployStrategy',
];

const CONTROL_CLASS =
  'w-full min-w-0 rounded-md border border-input bg-transparent px-3 py-1 text-base shadow-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring aria-invalid:border-destructive md:text-sm dark:bg-input/30';

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  // Si se pasa un proyecto, el diálogo funciona en modo edición.
  project?: Project;
}

export function ProjectFormDialog({ open, onOpenChange, project }: Props) {
  // Guardando: cerrar el diálogo no cancelaría la petición.
  const saving = useIsMutating({ mutationKey: ['save-project'] }) > 0;
  return (
    <Dialog open={open} onOpenChange={(next) => !saving && onOpenChange(next)}>
      {/* Un clic fuera, sin querer, perdería lo escrito. */}
      <DialogContent onInteractOutside={(event) => event.preventDefault()}>
        {/* Se monta de nuevo en cada apertura, así el formulario siempre parte de los valores actuales. */}
        {open && <ProjectForm project={project} onDone={() => onOpenChange(false)} />}
      </DialogContent>
    </Dialog>
  );
}

// Un argumento por línea (sin shell): las líneas vacías se ignoran; sin ninguna, no hay comando.
export function parseReleaseCommand(text: string): string[] | null {
  const args = text
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => line.trim() !== '');
  return args.length > 0 ? args : null;
}

function optionalNumber(text: string): number | null {
  const value = text.trim().replace(',', '.');
  return value === '' ? null : Number(value);
}

function ProjectForm({ project, onDone }: { project?: Project; onDone: () => void }) {
  const queryClient = useQueryClient();
  const [values, setValues] = useState<Record<Exclude<FieldName, 'deployStrategy'>, string>>({
    name: project?.name ?? '',
    repoUrl: project?.repoUrl ?? '',
    branch: project?.branch ?? 'main',
    subdomain: project?.subdomain ?? '',
    port: String(project?.port ?? 3000),
    healthcheckPath: project?.healthcheckPath ?? '/',
    buildTarget: project?.buildTarget ?? '',
    releaseTarget: project?.releaseTarget ?? '',
    releaseCommand: project?.releaseCommand?.join('\n') ?? '',
    releaseTimeoutSeconds: String(project?.releaseTimeoutSeconds ?? RELEASE_TIMEOUT_DEFAULT),
    cpus: project?.cpus?.toString() ?? '',
    memoryMb: project?.memoryMb?.toString() ?? '',
  });
  const [strategy, setStrategy] = useState<DeployStrategy>(
    project?.deployStrategy ?? 'zero-downtime',
  );
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const form = useFocusFirstError(fieldErrors);
  const hasAdvanced =
    project !== undefined &&
    (project.buildTarget !== null ||
      project.releaseTarget !== null ||
      project.releaseCommand !== null ||
      project.cpus !== null ||
      project.memoryMb !== null ||
      project.deployStrategy !== 'zero-downtime');
  const [advancedOpen, setAdvancedOpen] = useState(hasAdvanced);

  function showErrors(errors: FieldErrors) {
    setFieldErrors(errors);
    // Un error en «Avanzado» no se vería con el bloque plegado.
    if (ADVANCED_NAMES.some((name) => errors[name])) setAdvancedOpen(true);
  }

  const save = useMutation({
    mutationKey: ['save-project'],
    mutationFn: (input: Parameters<typeof api.createProject>[0]) =>
      project ? api.updateProject(project.id, input) : api.createProject(input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['projects'] });
      if (project) await queryClient.invalidateQueries({ queryKey: ['project', project.id] });
      onDone();
    },
    onError: (error) => {
      // Si el servidor devuelve errores por campo (400), los mostramos junto a cada input.
      if (error instanceof ApiClientError && error.body.issues) {
        showErrors(issuesToFieldErrors(error.body.issues));
      }
    },
  });

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    // Validamos en el navegador con el MISMO esquema Zod que usa la API (packages/shared).
    const result = createProjectSchema.safeParse({
      name: values.name,
      repoUrl: values.repoUrl,
      branch: values.branch,
      subdomain: values.subdomain,
      port: Number(values.port),
      healthcheckPath: values.healthcheckPath,
      buildTarget: values.buildTarget.trim() || null,
      releaseTarget: values.releaseTarget.trim() || null,
      releaseCommand: parseReleaseCommand(values.releaseCommand),
      releaseTimeoutSeconds: Number(values.releaseTimeoutSeconds),
      cpus: optionalNumber(values.cpus),
      memoryMb: optionalNumber(values.memoryMb),
      deployStrategy: strategy,
    });
    if (!result.success) {
      showErrors(
        issuesToFieldErrors(
          result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        ),
      );
      return;
    }
    setFieldErrors({});
    save.mutate(result.data);
  }

  // Los errores de un campo se ven junto a él; el resto, abajo.
  const byField = save.error instanceof ApiClientError && save.error.body.issues;

  const set = (name: Exclude<FieldName, 'deployStrategy'>, value: string) =>
    setValues((v) => ({ ...v, [name]: value }));

  return (
    <form ref={form} onSubmit={onSubmit} noValidate className="space-y-4">
      <DialogHeader>
        <DialogTitle>
          {project ? `Editar ${project.name}` : tr('Nuevo proyecto', 'New project')}
        </DialogTitle>
        <DialogDescription>
          {tr(
            'El tipo de proyecto se detectará automáticamente al construirlo.',
            'The project type is detected automatically when it is built.',
          )}
        </DialogDescription>
      </DialogHeader>

      {FIELDS.map((field) => (
        <TextField
          key={field.name}
          {...fieldProps(field)}
          // Al guardar, el proyecto pasa a la dirección nueva en el momento.
          hint={
            field.name === 'subdomain' && project
              ? tr(
                  'Si lo cambias, la dirección anterior deja de funcionar al guardar',
                  'If you change it, the old address stops working when you save',
                )
              : field.hint
          }
          type={field.name === 'port' ? 'number' : 'text'}
          value={values[field.name]}
          error={fieldErrors[field.name]}
          onChange={(value) => set(field.name, value)}
        />
      ))}

      <details
        className="space-y-4 rounded-md border px-3 py-2"
        open={advancedOpen}
        onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
      >
        <summary className="cursor-pointer text-sm font-medium">
          {tr(
            'Avanzado: apps completas (Dockerfile multi-stage, migraciones, límites)',
            'Advanced: full apps (multi-stage Dockerfile, migrations, limits)',
          )}
        </summary>
        <div className="space-y-4 pt-3">
          {ADVANCED_FIELDS.slice(0, 2).map((field) => (
            <TextField
              key={field.name}
              {...fieldProps(field)}
              value={values[field.name]}
              error={fieldErrors[field.name]}
              onChange={(value) => set(field.name, value)}
            />
          ))}

          <div className="space-y-1.5">
            <Label htmlFor="releaseCommand">{tr('Release command', 'Release command')}</Label>
            <textarea
              id="releaseCommand"
              rows={3}
              className={cn(CONTROL_CLASS, 'font-mono')}
              placeholder={'node\ndist/migrate.js'}
              value={values.releaseCommand}
              onChange={(e) => set('releaseCommand', e.target.value)}
              {...describedBy('releaseCommand', RELEASE_COMMAND_HINT, fieldErrors.releaseCommand)}
            />
            <FieldHelp
              id="releaseCommand"
              hint={RELEASE_COMMAND_HINT}
              error={fieldErrors.releaseCommand}
            />
          </div>

          {ADVANCED_FIELDS.slice(2).map((field) => (
            <TextField
              key={field.name}
              {...fieldProps(field)}
              type={
                field.name === 'releaseTimeoutSeconds' || field.name === 'memoryMb'
                  ? 'number'
                  : 'text'
              }
              value={values[field.name]}
              error={fieldErrors[field.name]}
              onChange={(value) => set(field.name, value)}
            />
          ))}

          <div className="space-y-1.5">
            <Label htmlFor="deployStrategy">
              {tr('Estrategia de cambio de versión', 'Version switch strategy')}
            </Label>
            <select
              id="deployStrategy"
              className={cn(CONTROL_CLASS, 'h-9')}
              value={strategy}
              onChange={(e) => setStrategy(e.target.value as DeployStrategy)}
              aria-describedby="deployStrategy-help"
            >
              {(Object.keys(STRATEGY_LABELS) as DeployStrategy[]).map((value) => (
                <option key={value} value={value}>
                  {STRATEGY_LABELS[value]}
                </option>
              ))}
            </select>
            <p id="deployStrategy-help" className="text-muted-foreground text-xs">
              {strategy === 'zero-downtime'
                ? tr(
                    'Sin corte: las dos versiones conviven unos segundos contra la misma BD, así que las migraciones deben ser compatibles con la versión anterior (primero añadir, quitar en un deploy posterior).',
                    'No downtime: both versions run side by side for a few seconds against the same database, so migrations must be compatible with the previous version (add first, remove in a later deploy).',
                  )
                : tr(
                    'Corte breve: la versión anterior se para antes del release y del arranque de la nueva. Si algo falla antes del cambio de ruta, vuelve a arrancar.',
                    'Short downtime: the previous version is stopped before the release and before the new one starts. If something fails before the route changes, it is started again.',
                  )}
            </p>
          </div>
        </div>
      </details>

      <ErrorText error={byField ? null : save.error} />

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onDone} disabled={save.isPending}>
          {tr('Cancelar', 'Cancel')}
        </Button>
        <Button type="submit" disabled={save.isPending}>
          {save.isPending && <Loader2 className="animate-spin" />}
          {project ? tr('Guardar cambios', 'Save changes') : tr('Crear proyecto', 'Create project')}
        </Button>
      </DialogFooter>
    </form>
  );
}

function fieldProps({ name, label, placeholder, hint }: FieldDef<FieldName>) {
  return { id: name, label, placeholder, hint };
}

function issuesToFieldErrors(issues: { path: string; message: string }[]): FieldErrors {
  const errors: FieldErrors = {};
  for (const issue of issues) {
    // "releaseCommand.2" → el error va junto al campo del comando.
    const field = issue.path.split('.')[0] as FieldName;
    errors[field] ??= issue.message;
  }
  return errors;
}
