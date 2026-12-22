import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// La versión de Launchpad es la del package.json raíz; el panel la enseña en el pie.
const { version = null } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
) as { version?: string };

// Las pruebas del panel (vite preview) corren con la misma política de contenido que el servidor de verdad.
const caddyfile = readFileSync(new URL('./Caddyfile', import.meta.url), 'utf8');
const csp = /Content-Security-Policy "([^"]+)"/.exec(caddyfile)![1]!;

export default defineConfig({
  plugins: [react(), tailwindcss()],
  preview: { headers: { 'Content-Security-Policy': csp } },
  define: { __APP_VERSION__: JSON.stringify(version) },
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    port: 5173,
    strictPort: true,
    // El panel llama a /api en su mismo origen y Vite lo reenvía a la API.
    // Así la cookie de sesión es same-origin: sin CORS y con SameSite=Strict funcionando.
    // VITE_API_PROXY permite apuntar a otra API (por ejemplo, una instancia de pruebas en otro puerto).
    proxy: {
      '/api': process.env.VITE_API_PROXY ?? 'http://127.0.0.1:4000',
    },
  },
});
