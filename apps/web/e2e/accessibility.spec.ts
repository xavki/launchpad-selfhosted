import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { apiError, expect, test } from './api';
import {
  DEPLOY_ID,
  deployment,
  envVars,
  ID,
  oldDeployment,
  OLD_DEPLOY_ID,
  openPage,
  PAGES,
  project,
  seed,
} from './data';

// Fallos graves de accesibilidad según axe, como «regla: elementos».
async function problems(page: Page): Promise<string[]> {
  const { violations } = await new AxeBuilder({ page }).analyze();
  return violations
    .filter((v) => v.impact === 'critical' || v.impact === 'serious')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(' | ')}`);
}

for (const colorScheme of ['light', 'dark'] as const) {
  test(`axe no encuentra fallos graves en modo ${colorScheme}`, async ({ page, api }) => {
    test.setTimeout(60_000);
    seed(api);
    // Las insignias de peor contraste: «Fallido», «Arrancando» y la caja de error de un deploy.
    const failed = oldDeployment({ status: 'failed', error: 'npm run build terminó con código 1' });
    api
      .on(`GET /deployments/${OLD_DEPLOY_ID}`, { json: failed })
      .on(`GET /projects/${ID}/deployments`, {
        json: [deployment({ status: 'starting' }), failed, oldDeployment({ id: 'otro' })],
      });
    await page.emulateMedia({ colorScheme });

    for (const url of [...PAGES, `/deployments/${OLD_DEPLOY_ID}`]) {
      await openPage(page, url);
      expect(await problems(page), url).toEqual([]);
    }

    await openPage(page, '/');
    await page.getByRole('button', { name: 'Nuevo proyecto' }).click();
    await page.getByText(/^Avanzado/).click();
    expect(await problems(page), 'nuevo proyecto').toEqual([]);

    api.on('GET /auth/me', apiError(401, 'UNAUTHENTICATED', 'Sin sesión'));
    await page.goto('/');
    await expect(page.getByLabel('Contraseña')).toBeVisible();
    expect(await problems(page), 'login').toEqual([]);
  });
}

test('al cerrar un diálogo, el foco vuelve a quien lo abrió', async ({ page, api }) => {
  seed(api);
  await openPage(page, '/');
  for (const name of [/^Editar/, /^Borrar/]) {
    const opener = page.getByRole('button', { name });
    await opener.click();
    await expect(page.locator('[role=dialog], [role=alertdialog]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(opener).toBeFocused();
  }
});

test('si quien abrió el diálogo ya no está, el foco se queda en la página', async ({
  page,
  api,
}) => {
  const projects = [project({ hasDatabase: false, runtime: 'stopped' })];
  seed(api, projects);
  api.on(`DELETE /projects/${ID}`, () => {
    projects.length = 0;
    return { status: 204 };
  });
  await openPage(page, '/');
  await page.getByRole('button', { name: /^Borrar/ }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Borrar' }).click();
  await expect(page.getByText('Aún no hay proyectos')).toBeVisible();
  await expect(page.getByRole('main')).toBeFocused();
});

test('borrar una variable no pierde el foco', async ({ page, api }) => {
  seed(api);
  await openPage(page, `/projects/${ID}`);
  const trash = page.getByRole('button', { name: 'Borrar SESSION_SECRET' });
  await trash.click();
  const cancel = page.getByRole('button', { name: 'Cancelar' });
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(trash).toBeFocused();

  // Al borrarla de verdad, su papelera desaparece: el foco no puede acabar en la nada.
  api
    .on(`DELETE /projects/${ID}/env/SESSION_SECRET`, { status: 204 })
    .on(`GET /projects/${ID}/env`, { json: envVars({ vars: [] }) });
  await trash.click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Borrar' }).click();
  await expect(trash).toHaveCount(0);
  await expect(page.getByRole('main')).toBeFocused();
});

test('cada página tiene su título, y navegar lleva el foco a él', async ({ page, api }) => {
  seed(api);
  const titles: Record<string, string | RegExp> = {
    '/': 'Proyectos · Launchpad',
    [`/projects/${ID}`]: 'mi-app · Launchpad',
    [`/deployments/${DEPLOY_ID}`]: /^Deploy .*mi-app.* · Launchpad$/,
    '/alerts': 'Alertas · Launchpad',
    '/server': 'Servidor · Launchpad',
    '/external-routes': 'Rutas externas · Launchpad',
    '/no-existe': 'Página no encontrada · Launchpad',
  };
  for (const [url, title] of Object.entries(titles)) {
    await page.goto(url);
    await expect(page).toHaveTitle(title);
  }

  await openPage(page, '/');
  await page.getByRole('link', { name: 'mi-app', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'mi-app', level: 1 })).toBeFocused();
  await expect(page).toHaveTitle('mi-app · Launchpad');
  await page.getByRole('link', { name: 'Alertas' }).click();
  await expect(page.getByRole('heading', { name: 'Alertas', level: 1 })).toBeFocused();
  await expect(page.getByRole('link', { name: 'Alertas' })).toHaveAttribute('aria-current', 'page');
});

test('el log se puede recorrer con el teclado y no se lee entero solo', async ({ page, api }) => {
  seed(api);
  await openPage(page, `/deployments/${DEPLOY_ID}`);
  const log = page.getByRole('region', { name: 'Log del build' });
  await expect(log).toHaveAttribute('tabindex', '0');
  await expect(log).not.toHaveAttribute('aria-live');
  // El cambio de estado del deploy sí se anuncia.
  await expect(page.getByRole('status').filter({ hasText: 'En marcha' })).toBeVisible();
});
