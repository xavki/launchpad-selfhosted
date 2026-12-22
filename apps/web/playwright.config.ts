import { defineConfig } from '@playwright/test';

// Pruebas del panel en un navegador real y sin backend: la API se simula en e2e/api.ts.
// Se prueba el panel COMPILADO, que es lo que se despliega. El build forma parte del comando del
// servidor y nunca se reutiliza uno ya abierto: así no se prueba por error un compilado viejo.
const PORT = 47813;
const ci = process.env.CI !== undefined;

export default defineConfig({
  testDir: './e2e',
  fullyParallel: true,
  forbidOnly: ci,
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    // En local, el Chrome ya instalado; en CI, el Chromium que descarga Playwright.
    ...(ci ? {} : { channel: 'chrome' }),
    // Las fechas del panel salen en el idioma y la zona del navegador: fijos, o cambiarían por máquina.
    locale: 'es-ES',
    timezoneId: 'Europe/Madrid',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: `pnpm exec vite build && pnpm exec vite preview --host 127.0.0.1 --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: false,
    timeout: 120_000,
    // `vite preview` hereda el proxy de /api. Si alguna petición se escapara de la simulación, que no
    // llegue nunca a una API de verdad: el puerto 9 no escucha.
    env: { VITE_API_PROXY: 'http://127.0.0.1:9' },
  },
});
