import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '@launchpad/db';
import { endOperation } from '../src/db-backup';
import { detectProject, DetectionError, type Detection } from '../src/detect';
import { buildArgs } from '../src/docker-build';
import { loadEnv } from '../src/env';
import { cloneArgs, gitEnv } from '../src/git';
import { MAX_LINE_CHARS, sanitizeLine } from '../src/log-sink';
import { BuildError, validateSource } from '../src/pipeline';
import { LineWriter } from '../src/release';
import { DEFAULT_DOCKERIGNORE, dockerignoreFor, generateDockerfile } from '../src/templates';

describe('argumentos de git clone', () => {
  const args = cloneArgs('https://github.com/a/b', 'main', '/tmp/x');

  it('solo permite HTTPS, sin credenciales y con redirección acotada', () => {
    const configs = args.flatMap((arg, i) => (args[i - 1] === '-c' ? [arg] : []));
    expect(configs).toEqual([
      'protocol.allow=never',
      'protocol.https.allow=always',
      'http.followRedirects=initial',
      'credential.helper=',
    ]);
  });

  it('clon superficial de una sola rama, sin tags', () => {
    expect(args).toEqual(expect.arrayContaining(['--depth', '1', '--single-branch', '--no-tags']));
  });

  it('una rama que parece una opción va como valor de --branch, y la URL tras "--"', () => {
    const evil = cloneArgs('https://github.com/a/b', '--upload-pack=touch /tmp/pwned', '/tmp/x');
    const branchIndex = evil.indexOf('--branch');
    expect(evil[branchIndex + 1]).toBe('--upload-pack=touch /tmp/pwned');
    expect(evil.slice(-3)).toEqual(['--', 'https://github.com/a/b', '/tmp/x']);
  });

  it('git no pregunta nada y no lee la configuración global ni del sistema', () => {
    const env = gitEnv();
    expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' });
    expect(env.GIT_CONFIG_GLOBAL).toBeTruthy();
  });
});

describe('argumentos de docker buildx build', () => {
  it('build en texto plano, cargado en Docker, con -f, tag, etiquetas y contexto tras "--"', () => {
    const args = buildArgs({
      contextDir: '/w/repo',
      dockerfile: '/w/Dockerfile.launchpad',
      tag: 'launchpad/p:d',
      labels: { 'launchpad.project': 'p' },
      onLine: () => {},
    });
    expect(args).toEqual([
      'buildx',
      'build',
      '--progress=plain',
      '--load',
      '-f',
      '/w/Dockerfile.launchpad',
      '-t',
      'launchpad/p:d',
      '--label',
      'launchpad.project=p',
      '--',
      '/w/repo',
    ]);
  });

  it('Fase 9: la etapa elegida va como valor de --target, antes de "--"', () => {
    const args = buildArgs({
      contextDir: '/w/repo',
      dockerfile: '/w/repo/Dockerfile',
      tag: 'launchpad/p:d',
      target: 'web',
      labels: {},
      onLine: () => {},
    });
    const at = args.indexOf('--target');
    expect(args[at + 1]).toBe('web');
    expect(at).toBeLessThan(args.indexOf('--'));
    expect(args.slice(-2)).toEqual(['--', '/w/repo']);
    // Sin etapa, no aparece --target (se construye la última, como siempre).
    expect(
      buildArgs({
        ...{ contextDir: '/w', dockerfile: '/w/D', tag: 't', labels: {} },
        onLine: () => {},
      }),
    ).not.toContain('--target');
  });
});

describe('limpieza de líneas de log', () => {
  it('quita secuencias ANSI y caracteres de control, conserva los tabuladores', () => {
    expect(sanitizeLine('\x1b[31merror\x1b[0m\tfin\x07')).toBe('error\tfin');
    expect(sanitizeLine('\x1b]8;;http://x\x07enlace\x1b]8;;\x07')).toBe('enlace');
  });

  it('trunca las líneas demasiado largas', () => {
    const line = sanitizeLine('a'.repeat(MAX_LINE_CHARS + 100));
    expect(line.startsWith('a'.repeat(MAX_LINE_CHARS))).toBe(true);
    expect(line).toMatch(/línea truncada/);
  });
});

describe('revalidación en el worker', () => {
  it('acepta un repo y una rama válidos', () => {
    expect(validateSource({ repoUrl: 'https://github.com/a/b.git', branch: 'feat/x' })).toEqual({
      repoUrl: 'https://github.com/a/b.git',
      branch: 'feat/x',
    });
  });

  it.each([
    'https://github.com/a/b/../../evil',
    'https://github.com/a/b --upload-pack=x',
    'https://github.com.evil.com/a/b',
    'file:///etc',
  ])('rechaza la URL %s', (repoUrl) => {
    expect(() => validateSource({ repoUrl, branch: 'main' })).toThrow(BuildError);
  });

  it.each(['-x', '--upload-pack=x', 'a..b', 'a b'])('rechaza la rama %s', (branch) => {
    expect(() => validateSource({ repoUrl: 'https://github.com/a/b', branch })).toThrow(BuildError);
  });
});

describe('detección del tipo de proyecto', () => {
  let dir: string;
  afterEach(() => rm(dir, { recursive: true, force: true }));

  async function repoWith(files: Record<string, string>): Promise<string> {
    dir = await mkdtemp(join(tmpdir(), 'lp-detect-'));
    for (const [name, content] of Object.entries(files)) await writeFile(join(dir, name), content);
    return dir;
  }
  const pkg = (scripts: object) => JSON.stringify({ scripts });

  it('Dockerfile tiene prioridad sobre todo lo demás', async () => {
    const d = await repoWith({ Dockerfile: 'FROM x', 'package.json': pkg({ start: 'x' }) });
    expect(await detectProject(d)).toEqual({ type: 'dockerfile' });
  });

  it('node con npm y package-lock', async () => {
    const d = await repoWith({
      'package.json': pkg({ start: 'node .' }),
      'package-lock.json': '{}',
    });
    expect(await detectProject(d)).toMatchObject({
      type: 'node',
      packageManager: 'npm',
      hasLockfile: true,
      hasStart: true,
      hasBuild: false,
    });
  });

  it('el gestor sale del lockfile: pnpm, yarn clásico y yarn berry', async () => {
    let d = await repoWith({ 'package.json': pkg({ build: 'vite build' }), 'pnpm-lock.yaml': '' });
    expect(await detectProject(d)).toMatchObject({ packageManager: 'pnpm', hasBuild: true });
    await rm(d, { recursive: true });
    d = await repoWith({ 'package.json': pkg({ start: 'x' }), 'yarn.lock': '' });
    expect(await detectProject(d)).toMatchObject({ packageManager: 'yarn', yarnBerry: false });
    await rm(d, { recursive: true });
    d = await repoWith({ 'package.json': pkg({ start: 'x' }), 'yarn.lock': '', '.yarnrc.yml': '' });
    expect(await detectProject(d)).toMatchObject({ packageManager: 'yarn', yarnBerry: true });
  });

  it('package.json sin start ni build, o con JSON inválido: error claro', async () => {
    let d = await repoWith({ 'package.json': pkg({ test: 'vitest' }) });
    await expect(detectProject(d)).rejects.toThrow(/start.*build/);
    await rm(d, { recursive: true });
    d = await repoWith({ 'package.json': '{ no es json' });
    await expect(detectProject(d)).rejects.toThrow(DetectionError);
  });

  it('index.html sin package.json → estático', async () => {
    const d = await repoWith({ 'index.html': '<p>hola</p>' });
    expect(await detectProject(d)).toEqual({ type: 'static' });
  });

  it('Python: mensaje explícito de "todavía no soportado"', async () => {
    const d = await repoWith({ 'requirements.txt': 'flask' });
    await expect(detectProject(d)).rejects.toThrow(/Python.*no está soportado/);
  });

  it('nada reconocible: error que explica qué se busca', async () => {
    const d = await repoWith({ 'README.md': 'hola' });
    await expect(detectProject(d)).rejects.toThrow(/Dockerfile, package.json o index.html/);
  });

  it('un package.json que es un enlace simbólico no se lee', async (ctx) => {
    dir = await mkdtemp(join(tmpdir(), 'lp-detect-'));
    await mkdir(join(dir, 'real'));
    await writeFile(join(dir, 'real', 'pkg.json'), pkg({ start: 'x' }));
    try {
      await symlink(join(dir, 'real', 'pkg.json'), join(dir, 'package.json'));
    } catch {
      // En Windows crear symlinks puede requerir permisos especiales.
      ctx.skip();
    }
    await expect(detectProject(dir)).rejects.toThrow(/No se reconoce/);
  });
});

describe('plantillas de Dockerfile', () => {
  const node = (overrides: Partial<Extract<Detection, { type: 'node' }>>) =>
    generateDockerfile(
      {
        type: 'node',
        packageManager: 'npm',
        hasLockfile: true,
        yarnBerry: false,
        hasBuild: false,
        hasStart: true,
        ...overrides,
      },
      3000,
    );

  it('node con start: instala, construye si hay build y arranca con el gestor detectado', () => {
    const file = node({ packageManager: 'pnpm', hasBuild: true });
    expect(file).toMatch(/^FROM node:24-alpine\n/);
    expect(file).toContain('RUN corepack enable pnpm');
    expect(file).toContain('RUN pnpm install --frozen-lockfile');
    expect(file).toContain('RUN pnpm run build');
    expect(file).toContain('CMD ["pnpm", "start"]');
    expect(file).toContain('ENV NODE_ENV=production PORT=3000');
    expect(file).not.toContain('caddy');
  });

  it('corre sin root y copia con --chown', () => {
    const file = node({});
    expect(file).toContain('USER node');
    expect(file).toContain('COPY --chown=node:node . .');
    // corepack enable (si lo hay) se ejecuta antes de dejar de ser root.
    const yarn = node({ packageManager: 'yarn' });
    expect(yarn.indexOf('corepack enable')).toBeLessThan(yarn.indexOf('USER node'));
  });

  it('flags de instalación por gestor', () => {
    expect(node({ hasLockfile: true })).toContain('RUN npm ci');
    expect(node({ hasLockfile: false })).toContain('RUN npm install');
    expect(node({ packageManager: 'yarn' })).toContain('yarn install --frozen-lockfile');
    expect(node({ packageManager: 'yarn', yarnBerry: true })).toContain('yarn install --immutable');
  });

  it('node solo con build: construye y sirve dist/ con Caddy como SPA', () => {
    const file = node({ hasStart: false, hasBuild: true });
    expect(file).toContain('FROM node:24-alpine AS build');
    expect(file).toContain('FROM caddy:2-alpine');
    expect(file).toContain('COPY --from=build /app/dist /srv');
    expect(file).toContain('try_files {path} /index.html');
    expect(file).toContain("COPY <<'EOF' /etc/caddy/Caddyfile");
    expect(file).toContain(':{$PORT} {');
    expect(file).toContain('USER 65534:65534');
  });

  it('estático: Caddy sirviendo el repo, sin fallback de SPA y sin admin', () => {
    const file = generateDockerfile({ type: 'static' }, 8080);
    expect(file).toContain('COPY . /srv');
    expect(file).toContain('admin off');
    expect(file).toContain('ENV PORT=8080');
    expect(file).not.toContain('try_files');
    expect(file).not.toContain('node');
  });

  it('con .dockerignore propio se respetan sus reglas, pero el .git tampoco entra', () => {
    // En un sitio estático se publicaría con el resto, y con él todo el historial del repo.
    expect(dockerignoreFor('borradores\n!.git').trimEnd().split('\n')).toEqual([
      'borradores',
      '!.git',
      '.git', // manda la última regla que coincide
    ]);
    expect(dockerignoreFor(null)).toBe(DEFAULT_DOCKERIGNORE);
  });

  it('el .dockerignore por defecto excluye .git, node_modules y ficheros .env', () => {
    expect(DEFAULT_DOCKERIGNORE.split('\n')).toEqual(
      expect.arrayContaining(['.git', 'node_modules', '.env', '.env.*']),
    );
  });
});

describe('entorno del worker', () => {
  const base = { DATABASE_URL: 'postgres://u:p@h/db', REDIS_URL: 'redis://h:6379' };

  it('valores por defecto: BUILD_ROOT absoluto y timeout de 15 minutos', () => {
    const env = loadEnv(base);
    expect(env.BUILD_TIMEOUT_MINUTES).toBe(15);
    expect(env.BUILD_ROOT).toMatch(/launchpad-builds$/);
  });

  it('rechaza un BUILD_ROOT relativo sin mostrar valores', () => {
    expect(() => loadEnv({ ...base, BUILD_ROOT: 'builds' })).toThrow(/BUILD_ROOT/);
    expect(() => loadEnv({ ...base, BUILD_ROOT: 'builds' })).not.toThrow(/u:p/);
  });
});

describe('salida del release', () => {
  function written(chunks: string[]): string[] {
    const lines: string[] = [];
    const writer = new LineWriter((line) => lines.push(line));
    for (const chunk of chunks) writer.write(Buffer.from(chunk));
    writer.flushRest();
    return lines;
  }

  it('la corta en líneas, lleguen como lleguen', () => {
    expect(written(['uno\r\nd', 'os\n\ntr', 'es'])).toEqual(['uno', 'dos', '', 'tres']);
  });

  it('un proceso que nunca salta de línea no llena la memoria del worker', () => {
    const lines = written([...Array<string>(200).fill('x'.repeat(64 * 1024)), '\nfin']);
    expect(lines).toHaveLength(2);
    expect(lines[0]!.length).toBeLessThanOrEqual(64 * 1024);
    expect(lines[1]).toBe('fin');
  });
});

describe('cerrar una operación de BD', () => {
  afterEach(() => vi.useRealTimers());

  it('insiste varios minutos: si se rindiera, se desharía una restauración que ya estaba hecha', async () => {
    vi.useFakeTimers();
    let down = true;
    const where = async () => {
      if (down) throw new Error('ECONNREFUSED');
    };
    const db = { update: () => ({ set: () => ({ where }) }) } as unknown as Db;
    const closing = endOperation(db, 'proyecto').then(
      () => 'cerrada',
      () => 'se rinde',
    );
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    down = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(await closing).toBe('cerrada');
  });
});
