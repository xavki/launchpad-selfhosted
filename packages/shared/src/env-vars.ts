import { tr } from './i18n';
import { z } from 'zod';

// Variables de entorno por proyecto (Fase 5). Dos ámbitos:
// - runtime: secretos. Se inyectan en el `Env` del contenedor al crearlo. Nunca pasan por el build
//   ni quedan en la imagen.
// - build: públicas (VITE_*...). Solo existen durante el build, como build args: quedan visibles en
//   `docker history` de la imagen y, si el código las usa, dentro del bundle que se sirve.
export const ENV_VAR_SCOPES = ['runtime', 'build'] as const;
export type EnvVarScope = (typeof ENV_VAR_SCOPES)[number];

export const ENV_VAR_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

// Límites: los valores llegan a Docker (Env del contenedor) o al proceso de buildx, que tienen topes
// de tamaño; y acotan lo que la API cifra y guarda.
export const ENV_VAR_LIMITS = {
  perProject: 100,
  valueBytes: 32 * 1024,
  totalBytes: 64 * 1024,
  importBytes: 64 * 1024,
} as const;

// Valores más cortos no se ocultan en los logs: sustituir "1" o "true" destrozaría el log entero.
export const MIN_MASKED_LENGTH = 6;

// Nombres reservados (sin distinguir mayúsculas). Los mismos están como CHECK en la BD.
// - PORT lo fija Launchpad (queda en la imagen y en el contenedor).
// - HOSTNAME, PATH, HOME, LD_*: los pone Docker o el sistema; cambiarlos rompe la app de formas raras.
// - LAUNCHPAD_*, LP_*: para la propia plataforma.
export const RESERVED_ENV_NAMES = ['PORT', 'HOSTNAME', 'PATH', 'HOME'] as const;
export const RESERVED_ENV_PREFIXES = ['LD_', 'LAUNCHPAD_', 'LP_'] as const;
// Solo en build: el valor viaja en el entorno del proceso `docker buildx`, así que no puede pisar las
// variables que configuran el propio CLI (DOCKER_HOST, BUILDX_BUILDER...) ni las del sistema que el
// worker le pasa (ver safeEnv en apps/worker/src/run-command.ts).
export const RESERVED_BUILD_ENV_NAMES = [
  'TMPDIR',
  'TEMP',
  'TMP',
  'LANG',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMFILES',
  'PROGRAMDATA',
] as const;
export const RESERVED_BUILD_ENV_PREFIXES = ['DOCKER_', 'BUILDKIT_', 'BUILDX_'] as const;

// Motivo por el que un nombre no se admite en ese ámbito, o null si es válido.
export function envVarNameIssue(name: string, scope: EnvVarScope): string | null {
  if (!ENV_VAR_NAME_REGEX.test(name)) {
    return tr(
      'Solo letras, números y _ (máx. 128), sin empezar por número',
      'Only letters, numbers and _ (max. 128), not starting with a number',
    );
  }
  const upper = name.toUpperCase();
  if ((RESERVED_ENV_NAMES as readonly string[]).includes(upper)) {
    return tr(
      `${name} está reservada (la gestiona Launchpad o Docker)`,
      `${name} is reserved (managed by Launchpad or Docker)`,
    );
  }
  if (RESERVED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
    return tr(
      `Los prefijos ${RESERVED_ENV_PREFIXES.join(', ')} están reservados`,
      `The ${RESERVED_ENV_PREFIXES.join(', ')} prefixes are reserved`,
    );
  }
  if (scope === 'build') {
    if ((RESERVED_BUILD_ENV_NAMES as readonly string[]).includes(upper)) {
      return tr(
        `${name} no se puede usar como variable de build`,
        `${name} cannot be used as a build variable`,
      );
    }
    if (RESERVED_BUILD_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      return tr(
        `Los prefijos ${RESERVED_BUILD_ENV_PREFIXES.join(', ')} no se pueden usar en build`,
        `The ${RESERVED_BUILD_ENV_PREFIXES.join(', ')} prefixes cannot be used at build time`,
      );
    }
  }
  return null;
}

// Prefijos que los frameworks exponen al navegador: su valor acaba en el bundle (público).
export const PUBLIC_ENV_PREFIXES = ['VITE_', 'NEXT_PUBLIC_', 'PUBLIC_', 'REACT_APP_'] as const;
const SECRET_NAME_REGEX =
  /SECRET|PASSWORD|PASSWD|TOKEN|PRIVATE|CREDENTIAL|API_?KEY|DATABASE_URL|DSN/;

export function isPublicEnvName(name: string): boolean {
  return PUBLIC_ENV_PREFIXES.some((prefix) => name.toUpperCase().startsWith(prefix));
}

// Ámbito propuesto para un nombre nuevo (el panel y la importación lo usan por defecto).
export function suggestedScope(name: string): EnvVarScope {
  return isPublicEnvName(name) ? 'build' : 'runtime';
}

export const buildVisibilityWarning = (): string =>
  tr(
    'Las variables de build son públicas: pueden quedar visibles en `docker history` de la imagen y, si ',
    "Build variables are public: they may stay visible in the image's `docker history` and, if ",
  ) +
  tr(
    'el código las usa, dentro del bundle que se sirve al navegador. No pongas secretos aquí.',
    'the code uses them, inside the bundle served to the browser. Do not put secrets here.',
  );

// Avisos (no bloquean): posibles secretos marcados como build, valores que no se pueden ocultar...
// `strong` = el panel pide confirmación explícita antes de guardar.
export interface EnvVarWarning {
  code: 'BUILD_SECRET_NAME' | 'BUILD_NOT_PUBLIC_PREFIX' | 'SHORT_VALUE' | 'NODE_ENV';
  message: string;
  strong: boolean;
}

// Recibe la LONGITUD del valor, no el valor: la API calcula los avisos sin descifrar los secretos.
export function envVarWarnings(
  name: string,
  scope: EnvVarScope,
  valueLength?: number,
): EnvVarWarning[] {
  const warnings: EnvVarWarning[] = [];
  const upper = name.toUpperCase();
  if (scope === 'build' && SECRET_NAME_REGEX.test(upper)) {
    warnings.push({
      code: 'BUILD_SECRET_NAME',
      message: tr(
        `${name} parece un secreto. ${buildVisibilityWarning()}`,
        `${name} looks like a secret. ${buildVisibilityWarning()}`,
      ),
      strong: true,
    });
  } else if (scope === 'build' && !isPublicEnvName(name)) {
    warnings.push({
      code: 'BUILD_NOT_PUBLIC_PREFIX',
      message: tr(
        `${name} no lleva un prefijo público (${PUBLIC_ENV_PREFIXES.join(', ')}). ${buildVisibilityWarning()}`,
        `${name} does not have a public prefix (${PUBLIC_ENV_PREFIXES.join(', ')}). ${buildVisibilityWarning()}`,
      ),
      strong: true,
    });
  }
  if (
    scope === 'runtime' &&
    valueLength !== undefined &&
    valueLength > 0 &&
    valueLength < MIN_MASKED_LENGTH
  ) {
    warnings.push({
      code: 'SHORT_VALUE',
      message: tr(
        `Los valores de menos de ${MIN_MASKED_LENGTH} caracteres no se ocultan en los logs`,
        `Values shorter than ${MIN_MASKED_LENGTH} characters are not hidden in the logs`,
      ),
      strong: false,
    });
  }
  if (upper === 'NODE_ENV') {
    warnings.push({
      code: 'NODE_ENV',
      message: tr(
        'Las imágenes generadas ya usan NODE_ENV=production; cambiarlo afecta a la app',
        'Generated images already use NODE_ENV=production; changing it affects the app',
      ),
      strong: false,
    });
  }
  return warnings;
}

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

export const envVarNameSchema = z.string().regex(ENV_VAR_NAME_REGEX, {
  error: () => tr('Nombre de variable inválido', 'Invalid variable name'),
});

// Valor: texto sin bytes NUL (no caben en un entorno de proceso) y con tope de tamaño.
export const envVarValueSchema = z
  .string()
  .refine((value) => !value.includes('\0'), {
    error: () => tr('El valor no puede contener bytes NUL', 'The value cannot contain NUL bytes'),
  })
  .refine((value) => utf8Bytes(value) <= ENV_VAR_LIMITS.valueBytes, {
    error: () =>
      tr(
        `Máximo ${ENV_VAR_LIMITS.valueBytes / 1024} KB por valor`,
        `Maximum ${ENV_VAR_LIMITS.valueBytes / 1024} KB per value`,
      ),
  });

// PUT /projects/:id/env/:name. Sin `value` solo se cambia el ámbito de una variable existente.
export const upsertEnvVarSchema = z.strictObject({
  scope: z.enum(ENV_VAR_SCOPES),
  value: envVarValueSchema.optional(),
});
export type UpsertEnvVarInput = z.input<typeof upsertEnvVarSchema>;

// POST /projects/:id/env/import. `dryRun` = solo vista previa. `scopes` = ámbito elegido por nombre
// (si falta, el propuesto).
export const importEnvSchema = z.strictObject({
  content: z.string().refine((value) => utf8Bytes(value) <= ENV_VAR_LIMITS.importBytes, {
    error: () =>
      tr(
        `Máximo ${ENV_VAR_LIMITS.importBytes / 1024} KB`,
        `Maximum ${ENV_VAR_LIMITS.importBytes / 1024} KB`,
      ),
  }),
  dryRun: z.boolean().default(true),
  scopes: z.record(envVarNameSchema, z.enum(ENV_VAR_SCOPES)).default({}),
});
export type ImportEnvInput = z.input<typeof importEnvSchema>;

// Forma pública de una variable. `value` solo existe en las de build (son públicas por definición);
// el valor de una variable runtime NUNCA sale de la API.
export interface EnvVarInfo {
  name: string;
  scope: EnvVarScope;
  value: string | null;
  warnings: EnvVarWarning[];
  updatedAt: string;
}

export interface EnvVarsResponse {
  vars: EnvVarInfo[];
  // Cambios guardados que aún no usa la versión en marcha. runtime → «Aplicar» (misma imagen);
  // build → hace falta un deploy nuevo (las variables de build están grabadas en la imagen).
  pending: { runtime: boolean; build: boolean };
  running: boolean;
}

export interface ImportPreviewEntry {
  line: number;
  name: string;
  scope: EnvVarScope;
  exists: boolean;
  existingScope: EnvVarScope | null;
  issue: string | null;
  warnings: EnvVarWarning[];
}

export interface ImportEnvResponse {
  dryRun: boolean;
  entries: ImportPreviewEntry[];
  // Errores de formato por número de línea. Nunca incluyen el valor.
  errors: { line: number; message: string }[];
  // Nombres repetidos en el texto pegado (se usa la última aparición).
  duplicates: string[];
  imported: number;
}

// ── Parser de .env ─────────────────────────────────────────────────────────────
// Admite: comentarios (#), líneas vacías, prefijo `export `, CRLF, `=` dentro del valor, comillas
// simples (texto literal), comillas dobles (con \n, \r, \t, \", \\ y varias líneas) y comentarios
// al final de un valor sin comillas (` # ...`). NO expande ${VAR}: se guarda tal cual.
// Si un nombre se repite, gana el último (y se avisa).

export interface DotenvEntry {
  line: number;
  name: string;
  value: string;
}

export interface DotenvResult {
  entries: DotenvEntry[];
  errors: { line: number; message: string }[];
  duplicates: string[];
}

const DOUBLE_QUOTE_ESCAPES: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  '"': '"',
  '\\': '\\',
};

export function parseDotenv(content: string): DotenvResult {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const byName = new Map<string, DotenvEntry>();
  const errors: DotenvResult['errors'] = [];
  const duplicates = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const lineNumber = i + 1;
    const line = lines[i]!.trim();
    if (line === '' || line.startsWith('#')) continue;

    const body = line.startsWith('export ') ? line.slice('export '.length).trimStart() : line;
    const eq = body.indexOf('=');
    if (eq === -1) {
      errors.push({
        line: lineNumber,
        message: tr('Falta "=" (formato NOMBRE=valor)', 'Missing "=" (format NAME=value)'),
      });
      continue;
    }
    const name = body.slice(0, eq).trim();
    if (!ENV_VAR_NAME_REGEX.test(name)) {
      errors.push({
        line: lineNumber,
        message: tr('Nombre de variable inválido', 'Invalid variable name'),
      });
      continue;
    }
    const rest = body.slice(eq + 1).trimStart();
    let value: string;

    if (rest.startsWith("'")) {
      const end = rest.indexOf("'", 1);
      if (end === -1) {
        errors.push({
          line: lineNumber,
          message: tr('Falta la comilla simple de cierre', 'Missing closing single quote'),
        });
        continue;
      }
      value = rest.slice(1, end);
    } else if (rest.startsWith('"')) {
      // Puede continuar en las líneas siguientes hasta la comilla doble de cierre sin escapar.
      let out = '';
      let closed = false;
      let current = rest.slice(1);
      let j = 0;
      for (;;) {
        while (j < current.length) {
          const ch = current[j]!;
          if (ch === '\\' && j + 1 < current.length) {
            const next = current[j + 1]!;
            out += DOUBLE_QUOTE_ESCAPES[next] ?? `\\${next}`;
            j += 2;
          } else if (ch === '"') {
            closed = true;
            break;
          } else {
            out += ch;
            j++;
          }
        }
        if (closed || i + 1 >= lines.length) break;
        i++;
        out += '\n';
        current = lines[i]!;
        j = 0;
      }
      if (!closed) {
        errors.push({
          line: lineNumber,
          message: tr('Falta la comilla doble de cierre', 'Missing closing double quote'),
        });
        continue;
      }
      value = out;
    } else {
      // Sin comillas: hasta el final, quitando un comentario precedido de espacio.
      const hash = rest.search(/\s#/);
      value = (hash === -1 ? rest : rest.slice(0, hash)).trim();
    }

    if (value.includes('\0')) {
      errors.push({
        line: lineNumber,
        message: tr('El valor contiene bytes NUL', 'The value contains NUL bytes'),
      });
      continue;
    }
    if (byName.has(name)) {
      duplicates.add(name);
      byName.delete(name);
    }
    byName.set(name, { line: lineNumber, name, value });
  }

  return { entries: [...byName.values()], errors, duplicates: [...duplicates] };
}

// ── Ocultar valores en logs ────────────────────────────────────────────────────
// Sustituye cada valor (de MIN_MASKED_LENGTH caracteres o más) por [oculto:NOMBRE]. Los valores con
// varias líneas (claves PEM) se ocultan línea a línea, porque los logs se procesan por líneas.
// Es una protección de buen esfuerzo: si la app imprime el valor transformado (base64, partido en
// trozos), no se detecta.

export interface SecretValue {
  name: string;
  value: string;
}

export type Masker = (line: string) => string;

export function createMasker(secrets: readonly SecretValue[]): Masker {
  const pieces: { text: string; replacement: string }[] = [];
  for (const { name, value } of secrets) {
    for (const piece of value.split(/\r\n|\n|\r/)) {
      const text = piece.trim();
      if (text.length >= MIN_MASKED_LENGTH) pieces.push({ text, replacement: `[oculto:${name}]` });
    }
  }
  // Los más largos primero: si un valor contiene a otro, se oculta entero.
  pieces.sort((a, b) => b.text.length - a.text.length);
  if (pieces.length === 0) return (line) => line;
  return (line) => {
    let out = line;
    for (const { text, replacement } of pieces) {
      if (out.includes(text)) out = out.split(text).join(replacement);
    }
    return out;
  };
}
