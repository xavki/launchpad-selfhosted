import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// En local, las URLs de test salen del .env de la raíz; en CI vienen del workflow.
const rootEnv = new URL('../../.env', import.meta.url);
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

export default defineConfig({
  test: {
    // Las pruebas comprueban los mensajes en español.
    env: { LAUNCHPAD_LANG: 'es' },
    globalSetup: ['./test/global-setup.ts'],
    // Comparten BD de Postgres, Redis y Docker: en serie para no pisarse.
    fileParallelism: false,
    // Los tests de integración construyen imágenes reales (la primera vez descargan las bases).
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
