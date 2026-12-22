import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_UID, prepareDataDirs } from '../src/data-dirs';

// En producción el worker es root y la API no. Solo se puede probar siendo root (en CI no lo es; allí lo
// comprueba el e2e con las imágenes de producción).
describe.runIf(process.getuid?.() === 0)('volúmenes compartidos con la API', () => {
  let base = '';
  let backupsDir = '';
  let importsDir = '';
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'lp-dirs-'));
    await chmod(base, 0o755);
    backupsDir = join(base, 'backups');
    importsDir = join(base, 'imports');
  });
  afterAll(() => rm(base, { recursive: true, force: true }));

  // Lo mismo que haría la API: otro usuario, sin privilegios.
  function asApi(script: string) {
    const result = spawnSync(process.execPath, ['-e', script], {
      uid: API_UID,
      gid: API_UID,
      cwd: '/',
      encoding: 'utf8',
    });
    return { ok: result.status === 0, output: result.stdout + result.stderr };
  }
  const read = (path: string) =>
    asApi(`process.stdout.write(require('fs').readFileSync(${JSON.stringify(path)}))`);
  const write = (path: string) =>
    asApi(`require('fs').writeFileSync(${JSON.stringify(path)}, 'x')`);

  it('la API lee las copias (también las de antes) y escribe los dumps, pero no toca las copias', async () => {
    // Como los deja Docker y como los dejaban las versiones anteriores: todo de root.
    await mkdir(backupsDir, { mode: 0o755 });
    await mkdir(importsDir, { mode: 0o755 });
    const old = join(backupsDir, 'vieja.dump');
    await writeFile(old, 'datos', { mode: 0o600 });
    expect(read(old).ok).toBe(false);
    expect(write(join(importsDir, 'subido.dump')).ok).toBe(false);

    await prepareDataDirs({ backupsDir, importsDir });

    expect(read(old)).toEqual({ ok: true, output: 'datos' });
    // Una copia nueva hereda el grupo del directorio.
    const recent = join(backupsDir, 'nueva.dump');
    await writeFile(recent, 'nuevos', { mode: 0o640 });
    expect(read(recent)).toEqual({ ok: true, output: 'nuevos' });
    expect(write(recent).ok).toBe(false);
    expect(write(join(backupsDir, 'otra.dump')).ok).toBe(false);
    expect(write(join(importsDir, 'subido.dump')).ok).toBe(true);
  });
});

it('la imagen de la API usa ese mismo usuario', async () => {
  const dockerfile = await readFile(new URL('../../api/Dockerfile', import.meta.url), 'utf8');
  expect(dockerfile).toMatch(new RegExp(`addgroup .*-g ${API_UID} launchpad`));
  expect(dockerfile).toMatch(new RegExp(`adduser .*-u ${API_UID} .*launchpad`));
});
