import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { build } from 'tsdown';
import config from '../tsdown.config';

// Los scripts de administración que la documentación manda ejecutar en producción tienen que estar en el build:
// la imagen no lleva ni el código fuente ni tsx. Se compila de verdad y se arranca cada uno.

// Dentro de apps/api, para que node encuentre sus dependencias.
const OUT_DIR = fileURLToPath(new URL('../node_modules/.build-test', import.meta.url));

beforeAll(async () => {
  await build({ ...config, config: false, outDir: OUT_DIR, logLevel: 'silent' });
}, 60_000);
afterAll(() => rm(OUT_DIR, { recursive: true, force: true }));

it.each(['create-admin', 'rotate-keys'])(
  '%s arranca desde el build: sin entorno dice qué variable falta',
  async (script) => {
    const run = promisify(execFile)(process.execPath, [`${OUT_DIR}/scripts/${script}.mjs`], {
      env: { PATH: process.env.PATH, LAUNCHPAD_LANG: 'es' },
    });
    await expect(run).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('Falta DATABASE_URL'),
    });
  },
);
