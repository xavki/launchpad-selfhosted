import type * as ChildProcess from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Qué entorno reciben DE VERDAD los procesos que lanza el worker (git y docker buildx): se intercepta
// `spawn` y se guarda el `env` con el que se llama. Así se comprueba el cableado completo
// (cloneRepo → gitEnv, buildImage → buildEnv), no solo las funciones que construyen el entorno.
// El proceso real se sustituye por un `node -e ""` que sale enseguida: no hace falta red ni Docker.

const calls: { command: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined }[] =
  [];

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: (command: string, args: readonly string[], options: SpawnOptions) => {
      calls.push({ command, args, env: options.env });
      return actual.spawn(process.execPath, ['-e', ''], { ...options, env: options.env });
    },
  };
});

const { cloneRepo, readCommit } = await import('../src/git');
const { buildImage } = await import('../src/docker-build');

const KEY = 'clave-maestra-que-no-debe-salir';
const PREVIOUS = 'clave-anterior-que-no-debe-salir';
const saved = {
  key: process.env.MASTER_KEY,
  previous: process.env.MASTER_KEY_PREVIOUS,
  db: process.env.DATABASE_URL,
};

beforeAll(() => {
  process.env.MASTER_KEY = KEY;
  process.env.MASTER_KEY_PREVIOUS = PREVIOUS;
  process.env.DATABASE_URL = 'postgres://worker:secreto-del-worker@db/launchpad';
});
afterAll(() => {
  for (const [name, value] of [
    ['MASTER_KEY', saved.key],
    ['MASTER_KEY_PREVIOUS', saved.previous],
    ['DATABASE_URL', saved.db],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function lastEnv(command: string): NodeJS.ProcessEnv {
  const call = calls.filter((c) => c.command === command).at(-1);
  expect(call, `no se lanzó ${command}`).toBeDefined();
  expect(
    call!.env,
    `${command} se lanzó sin un entorno explícito (heredaría el del worker)`,
  ).toBeDefined();
  return call!.env!;
}

function expectNoWorkerSecrets(env: NodeJS.ProcessEnv) {
  const text = JSON.stringify(env);
  expect(text).not.toContain(KEY);
  expect(text).not.toContain(PREVIOUS);
  expect(text).not.toContain('secreto-del-worker');
  expect(env.MASTER_KEY).toBeUndefined();
  expect(env.MASTER_KEY_PREVIOUS).toBeUndefined();
  expect(env.DATABASE_URL).toBeUndefined();
}

describe('entorno de los procesos hijos (spawn interceptado)', () => {
  it('cloneRepo lanza git con el entorno de gitEnv(), sin los secretos del worker', async () => {
    await cloneRepo('https://github.com/usuario/fixture', 'main', '/tmp/no-se-usa', () => {});
    const env = lastEnv('git');
    expectNoWorkerSecrets(env);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');
  });

  it('readCommit también', async () => {
    await readCommit('/tmp/no-se-usa');
    const env = lastEnv('git');
    expectNoWorkerSecrets(env);
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
  });

  it('buildImage lanza docker con el entorno de buildEnv(): variables de build sí, secretos del worker no', async () => {
    await buildImage({
      contextDir: '/tmp/no-se-usa',
      dockerfile: '/tmp/no-se-usa/Dockerfile',
      tag: 'launchpad/test:test',
      labels: {},
      buildVars: [{ name: 'VITE_API_URL', value: 'https://publica.example.com' }],
      onLine: () => {},
    });
    const env = lastEnv('docker');
    expectNoWorkerSecrets(env);
    expect(env.VITE_API_URL).toBe('https://publica.example.com');
  });

  it('con token (repo privado): va solo en el entorno, como cabecera para github.com, nunca en los argumentos', async () => {
    const token = 'github_pat_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';
    await cloneRepo(
      'https://github.com/usuario/privado',
      'main',
      '/tmp/no-se-usa',
      () => {},
      undefined,
      token,
    );
    const call = calls.filter((c) => c.command === 'git').at(-1)!;
    expect(call.args.join(' ')).not.toContain(token);
    expect(call.args).toContain('https://github.com/usuario/privado');
    const env = call.env!;
    expectNoWorkerSecrets(env);
    expect(env.GIT_CONFIG_COUNT).toBe('1');
    expect(env.GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraHeader');
    expect(env.GIT_CONFIG_VALUE_0).toBe(
      'Authorization: Basic ' + Buffer.from('x-access-token:' + token).toString('base64'),
    );
  });

  it('sin token no se añade ninguna cabecera', async () => {
    await cloneRepo('https://github.com/usuario/publico', 'main', '/tmp/no-se-usa', () => {});
    const env = lastEnv('git');
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_0).toBeUndefined();
  });
});
