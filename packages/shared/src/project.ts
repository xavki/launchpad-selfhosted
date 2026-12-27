import { tr } from './i18n';
import { z } from 'zod';
import { stageNameSchema } from './dockerfile';

// Etiqueta DNS válida (RFC 1123) en minúsculas: 1-63 caracteres, letras/dígitos/guiones,
// sin guion al principio ni al final. La usamos para subdominios y para nombres de proyecto,
// porque el nombre puede acabar en nombres de contenedor: así nunca contiene "/", "..",
// espacios ni mayúsculas. (Las imágenes se etiquetan con el id del proyecto, no con el nombre.)
export const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// Subdominios que no se pueden asignar a una app porque los usa (o podría usar) la plataforma.
// `launchpad` es el panel: si una app pudiera quedárselo, secuestraría el login del administrador.
// La misma lista está como CHECK en la BD. Se pueden reservar más con RESERVED_SUBDOMAINS (env),
// por ejemplo los de servicios que ya existen en la VM (n8n, grafana...).
export const RESERVED_SUBDOMAINS = ['www', 'api', 'admin', 'launchpad', 'mail', 'caddy'] as const;

// Lista extra de la variable de entorno RESERVED_SUBDOMAINS ("n8n,grafana"). Ignora huecos.
export function parseReservedList(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
}

export function isReservedSubdomain(value: string, extra: readonly string[] = []): boolean {
  return (RESERVED_SUBDOMAINS as readonly string[]).includes(value) || extra.includes(value);
}

// Solo repos de GitHub por HTTPS: https://github.com/<owner>/<repo>[.git]
export const GITHUB_REPO_REGEX =
  /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.\.?(?:\.git)?$)[A-Za-z0-9._-]{1,100}?(?:\.git)?$/;

// Subconjunto seguro de nombres de rama de git. Evita que empiece por "-" (inyección de
// argumentos en `git clone --branch`), "..", espacios y caracteres de control.
export const BRANCH_REGEX =
  /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!\/)(?!.*\/$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,255}$/;

export const PROJECT_TYPES = ['unknown', 'dockerfile', 'node', 'static', 'python'] as const;
export type ProjectType = (typeof PROJECT_TYPES)[number];

export const projectNameSchema = z
  .string()
  .trim()
  .regex(SLUG_REGEX, {
    error: () =>
      tr(
        'Solo minúsculas, números y guiones (1-63), sin guion al inicio/fin',
        'Only lowercase letters, numbers and hyphens (1-63), not starting or ending with a hyphen',
      ),
  });

export const subdomainSchema = z
  .string()
  .trim()
  .regex(SLUG_REGEX, {
    error: () =>
      tr(
        'Subdominio inválido: minúsculas, números y guiones (1-63)',
        'Invalid subdomain: lowercase letters, numbers and hyphens (1-63)',
      ),
  })
  .refine((value) => !(RESERVED_SUBDOMAINS as readonly string[]).includes(value), {
    error: () => tr('Ese subdominio está reservado', 'That subdomain is reserved'),
  });

export const repoUrlSchema = z
  .string()
  .trim()
  .regex(GITHUB_REPO_REGEX, {
    error: () =>
      tr(
        'Debe ser https://github.com/<usuario>/<repo>',
        'Must be https://github.com/<user>/<repo>',
      ),
  });

export const branchSchema = z
  .string()
  .trim()
  .regex(BRANCH_REGEX, { error: () => tr('Nombre de rama inválido', 'Invalid branch name') });

const PORT_RANGE = {
  error: () => tr('El puerto debe estar entre 1 y 65535', 'The port must be between 1 and 65535'),
};
export const portSchema = z
  .int({ error: () => tr('El puerto debe ser un entero', 'The port must be an integer') })
  .min(1, PORT_RANGE)
  .max(65535, PORT_RANGE);

// Ruta que se consulta para saber si la app está lista (healthcheck HTTP). Se pasa a wget como un
// único argumento (sin shell), pero aun así se limita a caracteres de URL sin espacios ni comillas.
export const HEALTHCHECK_PATH_REGEX = /^\/[A-Za-z0-9._~/%?=&-]{0,254}$/;
export const healthcheckPathSchema = z
  .string()
  .trim()
  .regex(HEALTHCHECK_PATH_REGEX, {
    error: () =>
      tr(
        'Debe empezar por / y no contener espacios ni comillas',
        'Must start with / and contain no spaces or quotes',
      ),
  });

// Release command (Fase 9): lista de argumentos, SIN shell (como `docker run <imagen> <args>`: se respeta el
// ENTRYPOINT de la imagen). Cada argumento sin caracteres de control; tope de número y de tamaño.
export const RELEASE_COMMAND_MAX_ARGS = 32;
export const releaseCommandSchema = z
  .array(
    z
      .string()
      .min(1, {
        error: () => tr('Un argumento no puede estar vacío', 'An argument cannot be empty'),
      })
      .max(1024, {
        error: () => tr('Argumento demasiado largo (máx. 1024)', 'Argument too long (max. 1024)'),
      })
      // Rechazar caracteres de control es justo el propósito de esta expresión.
      // eslint-disable-next-line no-control-regex
      .regex(/^[^\x00-\x1f\x7f]+$/, {
        error: () =>
          tr(
            'Sin saltos de línea ni caracteres de control',
            'No line breaks or control characters',
          ),
      }),
  )
  .min(1, {
    error: () =>
      tr(
        'Indica al menos un argumento (o deja el comando vacío para usar el CMD de la imagen)',
        'Give at least one argument (or leave the command empty to use the image CMD)',
      ),
  })
  .max(RELEASE_COMMAND_MAX_ARGS, {
    error: () =>
      tr(
        `Como mucho ${RELEASE_COMMAND_MAX_ARGS} argumentos`,
        `At most ${RELEASE_COMMAND_MAX_ARGS} arguments`,
      ),
  })
  .refine((args) => args.join('').length <= 4096, {
    error: () =>
      tr('El comando es demasiado largo (máx. 4096)', 'The command is too long (max. 4096)'),
  });

export const RELEASE_TIMEOUT_DEFAULT = 300;
const RELEASE_TIMEOUT_RANGE = {
  error: () =>
    tr(
      'El tiempo máximo debe estar entre 10 y 1800 segundos',
      'The time limit must be between 10 and 1800 seconds',
    ),
};
export const releaseTimeoutSchema = z
  .int({
    error: () =>
      tr(
        'El tiempo máximo debe ser un número entero de segundos',
        'The time limit must be a whole number of seconds',
      ),
  })
  .min(10, RELEASE_TIMEOUT_RANGE)
  .max(1800, RELEASE_TIMEOUT_RANGE);

// Límites por proyecto (Fase 9). Rango general; el worker los compara además con los topes de la VM
// (APP_MAX_CPUS, APP_MAX_MEMORY_MB). null = los límites por defecto del worker.
export const PROJECT_CPUS_MIN = 0.1;
export const PROJECT_CPUS_MAX = 4;
export const PROJECT_MEMORY_MB_MIN = 64;
export const PROJECT_MEMORY_MB_MAX = 8192;
export const cpusSchema = z
  .number({ error: () => tr('La CPU debe ser un número', 'CPU must be a number') })
  .min(PROJECT_CPUS_MIN, {
    error: () => tr(`Mínimo ${PROJECT_CPUS_MIN} CPU`, `Minimum ${PROJECT_CPUS_MIN} CPU`),
  })
  .max(PROJECT_CPUS_MAX, {
    error: () => tr(`Máximo ${PROJECT_CPUS_MAX} CPU`, `Maximum ${PROJECT_CPUS_MAX} CPU`),
  })
  .refine(
    (value) =>
      Number.isInteger(Math.round(value * 100)) &&
      Math.abs(value * 100 - Math.round(value * 100)) < 1e-9,
    { error: () => tr('Como mucho dos decimales', 'At most two decimals') },
  );
export const memoryMbSchema = z
  .int({
    error: () => tr('La RAM debe ser un número entero de MB', 'RAM must be a whole number of MB'),
  })
  .min(PROJECT_MEMORY_MB_MIN, {
    error: () => tr(`Mínimo ${PROJECT_MEMORY_MB_MIN} MB`, `Minimum ${PROJECT_MEMORY_MB_MIN} MB`),
  })
  .max(PROJECT_MEMORY_MB_MAX, {
    error: () => tr(`Máximo ${PROJECT_MEMORY_MB_MAX} MB`, `Maximum ${PROJECT_MEMORY_MB_MAX} MB`),
  });

// Cómo se cambia de versión (Fase 9):
//   zero-downtime: la nueva arranca y pasa el healthcheck mientras la anterior sigue sirviendo.
//   recreate: la anterior se para antes del release y del arranque de la nueva (corte breve), para apps que
//   no admiten dos versiones a la vez contra la misma BD.
export const DEPLOY_STRATEGIES = ['zero-downtime', 'recreate'] as const;
export type DeployStrategy = (typeof DEPLOY_STRATEGIES)[number];

export const createProjectSchema = z.strictObject({
  name: projectNameSchema,
  repoUrl: repoUrlSchema,
  branch: branchSchema.default('main'),
  subdomain: subdomainSchema,
  port: portSchema.default(3000),
  healthcheckPath: healthcheckPathSchema.default('/'),
  // Fase 9: etapa del Dockerfile que se construye (--target). null/ausente = la última.
  buildTarget: stageNameSchema.nullable().optional(),
  releaseTarget: stageNameSchema.nullable().optional(),
  releaseCommand: releaseCommandSchema.nullable().optional(),
  releaseTimeoutSeconds: releaseTimeoutSchema.optional(),
  cpus: cpusSchema.nullable().optional(),
  memoryMb: memoryMbSchema.nullable().optional(),
  deployStrategy: z.enum(DEPLOY_STRATEGIES).optional(),
});

// En la edición todos los campos son opcionales, pero si vienen deben ser válidos.
// El tipo (`type`) no es editable: lo detectará el motor de build en la Fase 2.
export const updateProjectSchema = z
  .strictObject({
    name: projectNameSchema,
    repoUrl: repoUrlSchema,
    branch: branchSchema,
    subdomain: subdomainSchema,
    port: portSchema,
    healthcheckPath: healthcheckPathSchema,
    // Fase 9: etapa del Dockerfile que se construye (--target). null = la última (lo normal).
    buildTarget: stageNameSchema.nullable(),
    // Fase 9: release command (por ejemplo, migraciones) antes de cambiar el tráfico. Etapa con la que se
    // construye su imagen (null = la imagen de la app), argumentos (null = el CMD de esa imagen) y timeout.
    releaseTarget: stageNameSchema.nullable(),
    releaseCommand: releaseCommandSchema.nullable(),
    releaseTimeoutSeconds: releaseTimeoutSchema,
    // Fase 9: límites (null = los por defecto del worker) y estrategia. Se aplican en el siguiente
    // arranque: «Aplicar» los usa sin construir.
    cpus: cpusSchema.nullable(),
    memoryMb: memoryMbSchema.nullable(),
    deployStrategy: z.enum(DEPLOY_STRATEGIES),
    // Deploy automático al recibir un push de GitHub (el rollback lo pausa).
    autoDeploy: z.boolean(),
    // Alertas a Discord de este proyecto (Fase 6).
    alertsEnabled: z.boolean(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, {
    error: () => tr('No hay campos que actualizar', 'There are no fields to update'),
  });

export const projectIdSchema = z.uuid({
  error: () => tr('Id de proyecto inválido', 'Invalid project id'),
});

// Token de GitHub para clonar un repo privado (Fase 5b). Se recomienda un token fine-grained
// (github_pat_...) limitado a ESE repositorio y con solo «Contents: Read-only». También se admite uno
// clásico (ghp_...), que da acceso a todos los repos de la cuenta: el panel lo desaconseja.
// Solo caracteres del alfabeto de GitHub: nada de espacios ni saltos de línea que pudieran colarse en
// la cabecera HTTP que se construye con él.
export const GITHUB_TOKEN_REGEX = /^(?:github_pat_[A-Za-z0-9_]{20,255}|ghp_[A-Za-z0-9]{36})$/;

export const repoTokenSchema = z.strictObject({
  token: z
    .string()
    .trim()
    .regex(GITHUB_TOKEN_REGEX, {
      error: () =>
        tr(
          'Debe ser un token de GitHub (github_pat_... o ghp_...)',
          'Must be a GitHub token (github_pat_... or ghp_...)',
        ),
    }),
});
export type RepoTokenInput = z.input<typeof repoTokenSchema>;

export function isClassicGithubToken(token: string): boolean {
  return token.startsWith('ghp_');
}

export type CreateProjectInput = z.input<typeof createProjectSchema>;
export type UpdateProjectInput = z.input<typeof updateProjectSchema>;

// Forma pública de un proyecto tal como la devuelve la API (fechas en ISO 8601).
export interface Project {
  id: string;
  name: string;
  repoUrl: string;
  branch: string;
  subdomain: string;
  port: number;
  healthcheckPath: string;
  type: ProjectType;
  // Fase 9: etapa del Dockerfile que se construye (null = la última). Solo con Dockerfile propio.
  buildTarget: string | null;
  // Fase 9: release command (ver releaseCommandSchema). Sin etapa ni comando, no hay release.
  releaseTarget: string | null;
  releaseCommand: string[] | null;
  releaseTimeoutSeconds: number;
  // Fase 9: límites del proyecto (null = los por defecto del worker) y estrategia de cambio de versión.
  cpus: number | null;
  memoryMb: number | null;
  deployStrategy: DeployStrategy;
  // Hay cambios de límites o de estrategia que la versión en marcha todavía no usa («Aplicar»).
  runtimeConfigPending: boolean;
  // Estado de ejecución, calculado a partir de los deploys:
  //   running = tiene un deploy en marcha · stopped = lo estuvo y se paró · none = nunca se ejecutó.
  runtime: ProjectRuntime;
  // URL pública: https://<subdominio>.<dominio base>.
  url: string;
  autoDeploy: boolean;
  alertsEnabled: boolean;
  // Hay un push pendiente que llegó durante un deploy (se desplegará al terminar).
  redeployRequested: boolean;
  // Webhook de GitHub: si tiene secreto y cuándo llegó el último ping. El secreto NUNCA se devuelve.
  webhookConfigured: boolean;
  webhookVerifiedAt: string | null;
  // Repo privado (Fase 5b): si hay un token de GitHub guardado. El token NUNCA se devuelve.
  repoTokenConfigured: boolean;
  // Fase 7: tiene BD gestionada (borrar el proyecto pide escribir su nombre).
  hasDatabase: boolean;
  createdAt: string;
  updatedAt: string;
}

export const PROJECT_RUNTIMES = ['running', 'stopped', 'none'] as const;
export type ProjectRuntime = (typeof PROJECT_RUNTIMES)[number];
