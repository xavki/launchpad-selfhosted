import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cloneRepo, readCommit } from '../src/git';
import { runCommand, safeEnv } from '../src/run-command';
import { fixtureClone } from './helpers';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'lp-proc-'));
});
afterEach(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('runCommand', () => {
  it('emite stdout y stderr línea a línea y devuelve el código de salida', async () => {
    const lines: string[] = [];
    const result = await runCommand(
      process.execPath,
      ['-e', 'console.log("uno\\ndos"); console.error("tres"); process.exit(4)'],
      { onLine: (line) => lines.push(line), env: safeEnv() },
    );
    expect(result).toEqual({ code: 4, aborted: false });
    expect(lines.sort()).toEqual(['dos', 'tres', 'uno']);
  });

  it('un programa que no existe no lanza: devuelve error y lo explica en el log', async () => {
    const lines: string[] = [];
    const result = await runCommand('programa-que-no-existe-xyz', [], {
      onLine: (line) => lines.push(line),
    });
    expect(result.code).not.toBe(0);
    expect(lines.join('\n')).toMatch(/No se pudo ejecutar/);
  });

  it('el proceso hijo no hereda los secretos del worker', async () => {
    process.env.DATABASE_URL_SECRET_PROBE = 'postgres://secreto';
    try {
      const lines: string[] = [];
      await runCommand(
        process.execPath,
        ['-e', 'console.log(Object.keys(process.env).join(","))'],
        {
          onLine: (line) => lines.push(line),
        },
      );
      expect(lines.join('')).not.toContain('DATABASE_URL_SECRET_PROBE');
      expect(Object.keys(safeEnv())).not.toContain('DATABASE_URL');
      expect(Object.keys(safeEnv())).not.toContain('REDIS_URL');
    } finally {
      delete process.env.DATABASE_URL_SECRET_PROBE;
    }
  });

  it('al abortar mata el árbol completo, incluidos los nietos', async () => {
    // El hijo lanza un nieto de larga duración y escribe su pid; luego se queda esperando.
    const pidFile = join(dir, 'grandchild.pid');
    const script = `
      const { spawn } = require('node:child_process');
      const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
      console.log('listo');
      setInterval(() => {}, 1000);
    `;
    const controller = new AbortController();
    const done = runCommand(process.execPath, ['-e', script], {
      onLine: (line) => {
        if (line === 'listo') controller.abort();
      },
      signal: controller.signal,
    });
    const result = await done;
    expect(result.aborted).toBe(true);
    const grandchild = Number(await readFile(pidFile, 'utf8'));
    await expect.poll(() => isAlive(grandchild), { timeout: 5000 }).toBe(false);
  });
});

describe('git', () => {
  it('SEGURIDAD: rechaza clonar una ruta local (solo se permite HTTPS)', async () => {
    // Un repo git local válido...
    const source = join(dir, 'source');
    const prepared = await fixtureClone('static')('x', 'main', source, () => {});
    expect(prepared.code).toBe(0);
    // ...que el clonado real se niega a usar, tanto como ruta como con file://.
    for (const url of [source, `file://${source.replaceAll('\\', '/')}`]) {
      const lines: string[] = [];
      const result = await cloneRepo(url, 'master', join(dir, 'dest'), (l) => lines.push(l));
      expect(result.code).not.toBe(0);
      expect(lines.join('\n')).toMatch(/transport 'file' not allowed/);
    }
  });

  it('un repo inexistente falla rápido, sin quedarse esperando credenciales', async () => {
    const started = Date.now();
    const result = await cloneRepo(
      'https://github.com/octocat/este-repo-no-existe-launchpad-test',
      'main',
      join(dir, 'dest'),
      () => {},
    );
    expect(result.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(30_000);
  });

  it('clona un repo público real por HTTPS y lee su commit (necesita red)', async () => {
    const dest = join(dir, 'hello');
    const result = await cloneRepo(
      'https://github.com/octocat/Hello-World',
      'master',
      dest,
      () => {},
    );
    expect(result.code).toBe(0);
    const commit = await readCommit(dest);
    expect(commit?.sha).toMatch(/^[0-9a-f]{40}$/);
  });
});
