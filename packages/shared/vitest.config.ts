import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Las pruebas comprueban los mensajes en español.
  test: { env: { LAUNCHPAD_LANG: 'es' } },
});
