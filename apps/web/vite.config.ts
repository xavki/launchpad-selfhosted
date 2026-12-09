import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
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
