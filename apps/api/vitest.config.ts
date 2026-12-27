import { existsSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

// En local, DATABASE_URL_TEST sale del .env de la raíz; en CI viene del workflow.
const rootEnv = new URL('../../.env', import.meta.url);
if (existsSync(rootEnv)) process.loadEnvFile(rootEnv);

export default defineConfig({
  test: {
    // Las pruebas comprueban los mensajes en español.
    env: { LAUNCHPAD_LANG: 'es' },
    globalSetup: ['./test/global-setup.ts'],
    // Todos los ficheros comparten la misma BD de tests: se ejecutan en serie para no pisarse.
    fileParallelism: false,
    testTimeout: 15_000,
  },
});
