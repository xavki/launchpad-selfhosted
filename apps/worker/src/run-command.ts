import { tr } from '@launchpad/shared';
import { execFile, spawn } from 'node:child_process';

// Ejecuta un programa externo (git, docker) de forma segura y emite su salida línea a línea.
//
// - spawn SIN shell y con los argumentos en un array: nada de lo que venga del repo o de la BD
//   puede interpretarse como código de shell.
// - Entorno mínimo (lista blanca): los secretos del worker (DATABASE_URL, REDIS_URL, MASTER_KEY,
//   MASTER_KEY_PREVIOUS...) nunca llegan a git, a docker ni a los pasos RUN del Dockerfile.
// - Al cancelar se mata el ÁRBOL de procesos. Comprobado en la fase de diseño: matar solo `docker`
//   deja vivo el plugin `docker-buildx`, que termina el build y crea la imagen igualmente.

export const PASSTHROUGH_ENV = [
  // Comunes
  'PATH',
  'HOME',
  'LANG',
  'TMPDIR',
  // Windows (desarrollo local con Docker Desktop)
  'Path',
  'PATHEXT',
  'SystemRoot',
  'windir',
  'ComSpec',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramFiles',
  'ProgramData',
  // Cómo llegar al daemon de Docker
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
];

export function safeEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of PASSTHROUGH_ENV) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onLine: (line: string) => void;
  signal?: AbortSignal;
}

export interface RunResult {
  code: number | null;
  // true si se mató el proceso porque se abortó (timeout del build).
  aborted: boolean;
}

const isWindows = process.platform === 'win32';

export function killTree(pid: number): void {
  if (isWindows) {
    // /T = el proceso y todos sus descendientes; /F = forzado.
    execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {});
  } else {
    // El hijo se lanzó como líder de su propio grupo de procesos (detached), así que -pid
    // señala a todo el grupo: docker, docker-buildx y lo que estos hayan lanzado.
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // El grupo ya no existe.
    }
  }
}

export function runCommand(
  command: string,
  args: string[],
  options: RunOptions,
): Promise<RunResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) return resolve({ code: null, aborted: true });

    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? safeEnv(),
      shell: false,
      detached: !isWindows,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let aborted = false;
    const onAbort = () => {
      aborted = true;
      if (child.pid !== undefined) killTree(child.pid);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    // stdout y stderr se cortan en líneas por separado (docker escribe el progreso en stderr).
    for (const stream of [child.stdout, child.stderr]) {
      let pending = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        pending += chunk;
        const parts = pending.split(/\r\n|\n|\r/);
        pending = parts.pop() ?? '';
        for (const line of parts) options.onLine(line);
      });
      stream.on('end', () => {
        if (pending) options.onLine(pending);
        pending = '';
      });
    }

    child.on('error', (error) => {
      // Por ejemplo, ENOENT: el programa no está instalado.
      options.onLine(
        tr(
          `No se pudo ejecutar ${command}: ${error.message}`,
          `Could not run ${command}: ${error.message}`,
        ),
      );
    });
    child.on('close', (code) => {
      options.signal?.removeEventListener('abort', onAbort);
      resolve({ code, aborted });
    });
  });
}
