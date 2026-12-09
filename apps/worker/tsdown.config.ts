import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  platform: 'node',
  format: 'esm',
  outDir: 'dist',
  // @launchpad/shared y @launchpad/db se publican como código fuente TS: los incluimos en el bundle.
  // noExternal no cubre las subrutas de "exports" por su cuenta (@launchpad/shared/crypto se quedaba
  // fuera, sin empaquetar: Node no puede ejecutar TS bajo node_modules y el build de producción
  // fallaba al arrancar).
  noExternal: ['@launchpad/shared', '@launchpad/shared/crypto', '@launchpad/db'],
});
