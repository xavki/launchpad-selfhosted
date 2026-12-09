import { defineConfig } from 'tsdown';

// Solo se compila el script de migraciones, para poder ejecutarlo en producción con `node`
// (sin tsx ni drizzle-kit). El resto del paquete lo consumen api y worker como código fuente.
// dist/ está a la misma profundidad que src/, así que la ruta relativa a ../drizzle sigue valiendo.
export default defineConfig({
  entry: { migrate: 'src/migrate.ts' },
  platform: 'node',
  format: 'esm',
  outDir: 'dist',
  noExternal: ['@launchpad/shared'],
});
