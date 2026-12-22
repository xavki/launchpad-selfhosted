import { apiError, expect, sse, test } from './api';
import { DEPLOY_ID, ID, openPage, seed, service, services } from './data';

// Visores de logs: un log cortado no puede parecer uno terminado.

const TOO_MANY = apiError(429, 'TOO_MANY_STREAMS', 'Demasiados visores de logs abiertos');

test('el log de un deploy cortado lo dice, con el motivo, y se puede reconectar', async ({
  page,
  api,
}) => {
  seed(api);
  api.on(`GET /deployments/${DEPLOY_ID}/logs`, TOO_MANY);
  await page.goto(`/deployments/${DEPLOY_ID}`);
  const main = page.getByRole('main');
  await expect(main).toContainText('Conexión perdida');
  await expect(main).toContainText('Demasiados visores de logs abiertos');
  await expect(main).not.toContainText('Sin líneas de log');

  api.on(
    `GET /deployments/${DEPLOY_ID}/logs`,
    sse(['line', '==> Clonando'], ['line', 'hecho'], ['end', '{"status":"running"}']),
  );
  await page.getByRole('button', { name: 'Reconectar' }).click();
  await expect(main).toContainText('2 líneas');
  await expect(main).not.toContainText('Conexión perdida');
});

test('un log larguísimo se recorta por arriba y lo dice', async ({ page, api }) => {
  seed(api);
  const lines = Array.from({ length: 25_000 }, (_, i): [string, string] => ['line', `línea ${i}`]);
  api.on(`GET /deployments/${DEPLOY_ID}/logs`, sse(...lines, ['end', '{"status":"running"}']));
  await page.goto(`/deployments/${DEPLOY_ID}`);
  const log = page.getByRole('region', { name: 'Log del build' });
  await expect(log).toContainText('línea 24999');
  await expect(log).toContainText(/Solo se muestran las últimas/);
  await expect(log.getByText('línea 0', { exact: true })).toHaveCount(0);
});

test('al reconectar, el log de la app no repite las líneas que ya tenía', async ({ page, api }) => {
  seed(api);
  let connections = 0;
  api.on(`GET /projects/${ID}/app-logs`, () => {
    connections++;
    const { events = '' } = sse(
      ['line', 'uno'],
      ['line', 'dos'],
      ...(connections > 1 ? [['line', 'tres'] as [string, string]] : []),
    );
    // El cuerpo se acaba: para el navegador es un corte, y vuelve a conectar a los 50 ms.
    return { events: `retry: 50\n\n${events}` };
  });
  await openPage(page, `/projects/${ID}`);
  await page.getByRole('button', { name: 'Ver logs en directo' }).first().click();
  const log = page.getByRole('region', { name: /Logs de la app/ });
  await expect(log).toContainText('tres');
  await expect.poll(() => connections).toBeGreaterThan(3);
  await expect(log).toHaveText('uno dos tres');
});

test('los logs en directo dicen por qué no conectan', async ({ page, api }) => {
  seed(api);
  api
    .on(`GET /projects/${ID}/app-logs`, TOO_MANY)
    .on('GET /services', () => ({ json: services([service({ logsEnabled: true })]) }))
    .on('GET /services/mi-servicio-web-1/logs', TOO_MANY);
  await openPage(page, `/projects/${ID}`);
  await page.getByRole('button', { name: 'Ver logs en directo' }).first().click();
  await expect(page.getByText(/Demasiados visores de logs abiertos/)).toBeVisible();

  await openPage(page, '/server');
  await page.getByRole('button', { name: /mi-servicio-web-1/ }).click();
  await page.getByRole('button', { name: 'Ver logs' }).click();
  await expect(page.getByText(/Demasiados visores de logs abiertos/)).toBeVisible();
});
