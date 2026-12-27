import { tr } from '@launchpad/shared';
import type { SecretValue } from '@launchpad/shared';
import { PASSTHROUGH_ENV, runCommand, safeEnv, type RunResult } from './run-command';

// La imagen se construye con el CLI `docker buildx build` (BuildKit). dockerode.buildImage() usa el
// builder clásico, que está obsoleto y rechaza sintaxis habitual como `RUN --mount`. Además, así es
// Docker quien aplica el .dockerignore y resuelve el contexto (sin seguir symlinks fuera del repo).
// Para todo lo demás (inspeccionar, etiquetar, borrar imágenes) se usa dockerode.

export interface BuildImageOptions {
  contextDir: string;
  dockerfile: string;
  tag: string;
  // Fase 9: etapa del Dockerfile que se construye (--target). Sin ella, la última.
  target?: string | null;
  labels: Record<string, string>;
  // Variables de build del proyecto (públicas). Ver buildEnv().
  buildVars?: readonly SecretValue[];
  onLine: (line: string) => void;
  signal?: AbortSignal;
}

export function buildArgs({
  contextDir,
  dockerfile,
  tag,
  target,
  labels,
  buildVars = [],
}: BuildImageOptions): string[] {
  return [
    'buildx',
    'build',
    // Salida en texto plano, línea a línea (sin la interfaz interactiva de BuildKit).
    '--progress=plain',
    // Deja la imagen en el almacén local de Docker, donde la buscará la Fase 3 para ejecutarla.
    '--load',
    '-f',
    dockerfile,
    '-t',
    tag,
    // Etapa elegida (validada con STAGE_NAME_REGEX en la API, en la BD y otra vez en el worker): va
    // como valor propio de --target y siempre antes de `--`.
    ...(target ? ['--target', target] : []),
    // Etiquetas para encontrar las imágenes de un proyecto (limpieza de la Fase 8).
    ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
    // `--build-arg NOMBRE` SIN valor: docker lo toma de su propio entorno (ver buildEnv). Así el valor
    // no aparece en los argumentos del proceso, que cualquier usuario del host ve con `ps`.
    ...buildVars.flatMap(({ name }) => ['--build-arg', name]),
    '--',
    contextDir,
  ];
}

// Entorno del proceso `docker buildx`: el mínimo de siempre (sin secretos del worker, ni MASTER_KEY)
// más los valores de las variables de build. Una variable no puede pisar las que configuran el propio
// CLI o el sistema (los nombres ya se validan en la API, en la BD y al cargarlas; esto es la última red).
export function buildEnv(buildVars: readonly SecretValue[] = []): NodeJS.ProcessEnv {
  const reserved = new Set(PASSTHROUGH_ENV.map((name) => name.toUpperCase()));
  for (const { name } of buildVars) {
    if (reserved.has(name.toUpperCase()) || /^(DOCKER_|BUILDKIT_|BUILDX_)/i.test(name)) {
      throw new Error(
        tr(
          `La variable de build ${name} pisaría la configuración de docker`,
          `The build variable ${name} would override docker's configuration`,
        ),
      );
    }
  }
  return safeEnv(Object.fromEntries(buildVars.map(({ name, value }) => [name, value])));
}

export type BuildFn = (options: BuildImageOptions) => Promise<RunResult>;

export const buildImage: BuildFn = (options) =>
  runCommand('docker', buildArgs(options), {
    env: buildEnv(options.buildVars),
    onLine: options.onLine,
    signal: options.signal,
  });
