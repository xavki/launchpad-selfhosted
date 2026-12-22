import { defineConfig } from 'tsdown';

export default defineConfig({
  // Las migraciones viven en @launchpad/db, que compila su propio script (packages/db/dist/migrate.mjs).
  entry: {
    index: 'src/index.ts',
    // La imagen no lleva ni el código fuente ni tsx: los scripts que se ejecutan en producción van en el build.
    'scripts/create-admin': 'src/scripts/create-admin.ts',
    'scripts/rotate-keys': 'src/scripts/rotate-keys.ts',
  },
  platform: 'node',
  format: 'esm',
  outDir: 'dist',
  // @launchpad/shared y @launchpad/db se publican como código fuente TS: los incluimos en el bundle.
  // noExternal no cubre las subrutas de "exports" por su cuenta (@launchpad/shared/crypto se quedaba
  // fuera, sin empaquetar: Node no puede ejecutar TS bajo node_modules y el build de producción
  // fallaba al arrancar). El resto de dependencias (incluido el binario nativo de argon2) se cargan
  // de node_modules.
  noExternal: ['@launchpad/shared', '@launchpad/shared/crypto', '@launchpad/db'],
});
