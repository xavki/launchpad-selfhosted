import { tr } from '@launchpad/shared';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export type PackageManager = 'npm' | 'pnpm' | 'yarn';

export type Detection =
  | { type: 'dockerfile' }
  | {
      type: 'node';
      packageManager: PackageManager;
      hasLockfile: boolean;
      // Yarn 2+ ("berry") usa otros flags de instalación que Yarn 1.
      yarnBerry: boolean;
      hasBuild: boolean;
      hasStart: boolean;
    }
  | { type: 'static' };

// Error de detección con un mensaje pensado para el log del deploy.
export class DetectionError extends Error {}

// ¿Existe como fichero normal? Los enlaces simbólicos no cuentan: un package.json que apunte a
// /etc/passwd no debe leerse desde el worker.
export async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
}

const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

async function readScripts(path: string): Promise<Record<string, unknown>> {
  const { size } = await lstat(path);
  if (size > MAX_PACKAGE_JSON_BYTES)
    throw new DetectionError(tr('package.json demasiado grande', 'package.json is too large'));
  let pkg: unknown;
  try {
    pkg = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new DetectionError(
      tr('package.json no es un JSON válido', 'package.json is not valid JSON'),
    );
  }
  const scripts = (pkg as { scripts?: unknown } | null)?.scripts;
  return scripts && typeof scripts === 'object' ? (scripts as Record<string, unknown>) : {};
}

// Detecta cómo construir el repo, en este orden: Dockerfile propio, Node, sitio estático.
export async function detectProject(dir: string): Promise<Detection> {
  const has = (name: string) => isRegularFile(join(dir, name));

  if (await has('Dockerfile')) return { type: 'dockerfile' };

  if (await has('package.json')) {
    const scripts = await readScripts(join(dir, 'package.json'));
    const hasBuild = typeof scripts.build === 'string';
    const hasStart = typeof scripts.start === 'string';
    if (!hasBuild && !hasStart) {
      throw new DetectionError(
        tr(
          'package.json no tiene script "start" (servidor) ni "build" (sitio estático en dist/)',
          'package.json has no "start" script (server) or "build" script (static site in dist/)',
        ),
      );
    }
    // El gestor de paquetes sale del lockfile.
    let packageManager: PackageManager = 'npm';
    let hasLockfile = await has('package-lock.json');
    if (await has('pnpm-lock.yaml')) {
      packageManager = 'pnpm';
      hasLockfile = true;
    } else if (await has('yarn.lock')) {
      packageManager = 'yarn';
      hasLockfile = true;
    }
    const yarnBerry = packageManager === 'yarn' && (await has('.yarnrc.yml'));
    return { type: 'node', packageManager, hasLockfile, yarnBerry, hasBuild, hasStart };
  }

  if (await has('index.html')) return { type: 'static' };

  if ((await has('requirements.txt')) || (await has('pyproject.toml'))) {
    throw new DetectionError(
      tr(
        'Proyecto Python detectado: todavía no está soportado. Añade un Dockerfile al repo.',
        'Python project detected: not supported yet. Add a Dockerfile to the repo.',
      ),
    );
  }

  throw new DetectionError(
    tr(
      'No se reconoce el tipo de proyecto: se busca Dockerfile, package.json o index.html en la raíz',
      'Unrecognised project type: looking for a Dockerfile, package.json or index.html at the root',
    ),
  );
}
