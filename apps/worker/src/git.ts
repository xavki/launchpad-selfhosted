import { runCommand, safeEnv, type RunResult } from './run-command';

// Argumentos de `git clone`. Se construyen aparte para poder probarlos sin red.
export function cloneArgs(repoUrl: string, branch: string, dest: string): string[] {
  return [
    // Solo HTTPS: ni file://, ni rutas locales, ni ssh://, ni ext:: (que ejecuta comandos).
    '-c',
    'protocol.allow=never',
    '-c',
    'protocol.https.allow=always',
    // Sigue la redirección de un repo renombrado en GitHub, pero no redirecciones posteriores.
    '-c',
    'http.followRedirects=initial',
    // Sin gestor de credenciales: en Windows, Git Credential Manager podría abrir una ventana
    // pidiendo usuario y contraseña para un repo privado o inexistente.
    '-c',
    'credential.helper=',
    'clone',
    '--depth',
    '1',
    '--single-branch',
    '--no-tags',
    // La rama va como argumento propio de --branch: aunque empezara por "-" no sería una opción.
    // (Además ya está validada con branchSchema.)
    '--branch',
    branch,
    // "--" marca el final de las opciones: la URL y el destino nunca se interpretan como flags.
    '--',
    repoUrl,
    dest,
  ];
}

// Entorno de git: sin preguntar nada por terminal y sin leer la configuración del sistema ni la
// del usuario (un `url.<x>.insteadOf` global podría reescribir la URL del repo).
export function gitEnv(): NodeJS.ProcessEnv {
  return safeEnv({
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_CONFIG_NOSYSTEM: '1',
    // "/dev/null" funciona también en Git para Windows; os.devNull ("\\.\nul") no (comprobado).
    GIT_CONFIG_GLOBAL: '/dev/null',
  });
}

// Solo a este prefijo se le manda la cabecera: git solo añade un http.<url>.extraHeader a las peticiones
// cuya URL empieza por <url>. Tras una redirección a otro host, git (vía curl) tampoco la reenvía:
// comprobado en test/git-auth.test.ts con dos servidores locales.
export const GITHUB_PREFIX = 'https://github.com/';

// Repo privado (Fase 5b): entorno de git con el token de GitHub como cabecera HTTP Authorization.
// - Por ENTORNO (GIT_CONFIG_COUNT/KEY_0/VALUE_0), nunca en los argumentos (`-c` se vería con `ps`) ni en
//   la URL: una URL con credenciales queda escrita en el .git/config del clon, que forma parte del contexto
//   del build (y acabaría en la imagen si el .dockerignore del repo no excluye .git), y git la repite en
//   sus mensajes de error.
// - Lo que se configura por entorno no se escribe en ningún fichero.
// - Usuario "x-access-token" + token como contraseña: la convención que usan actions/checkout y los tokens
//   de GitHub Apps. Que funcione con un token fine-grained (PAT) contra un repo privado real lo comprobará el
//   test opcional de test/private-repo.test.ts (pendiente: hace falta un token de prueba).
// - Necesita git 2.31 o posterior (GIT_CONFIG_COUNT). La imagen del worker de la Fase 8 tiene que cumplirlo.
export function gitAuthEnv(token: string, prefix: string = GITHUB_PREFIX): NodeJS.ProcessEnv {
  const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
  return {
    ...gitEnv(),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${prefix}.extraHeader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

export type CloneFn = (
  repoUrl: string,
  branch: string,
  dest: string,
  onLine: (line: string) => void,
  signal?: AbortSignal,
  // Token de GitHub para un repo privado (ya descifrado). Sin él, se clona sin credenciales.
  token?: string | null,
) => Promise<RunResult>;

export const cloneRepo: CloneFn = (repoUrl, branch, dest, onLine, signal, token) =>
  runCommand('git', cloneArgs(repoUrl, branch, dest), {
    env: token ? gitAuthEnv(token) : gitEnv(),
    onLine,
    signal,
  });

export interface CommitInfo {
  sha: string;
  message: string;
}

// Commit clonado: sha completo y primera línea del mensaje.
export async function readCommit(repoDir: string): Promise<CommitInfo | null> {
  const output: string[] = [];
  const result = await runCommand('git', ['-C', repoDir, 'log', '-1', '--format=%H%n%s'], {
    env: gitEnv(),
    onLine: (line) => output.push(line),
  });
  const [sha, message = ''] = output;
  if (result.code !== 0 || !sha || !/^[0-9a-f]{40,64}$/.test(sha)) return null;
  return { sha, message: message.slice(0, 500) };
}
