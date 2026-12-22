import { readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { apiError, expect, test } from './api';
import { backup, DEPLOY_ID, ID, openPage, PAGES, seed } from './data';

// El panel cabe en un móvil: ni la página se desplaza en horizontal ni los diálogos se cortan.

// Lo que se sale por la derecha, con nombre y apellidos: el mensaje del fallo ya dice qué arreglar.
function overflowing(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    if (document.documentElement.scrollWidth <= window.innerWidth) return [];
    return [...document.querySelectorAll('body *')]
      .filter((el) => el.getBoundingClientRect().right > window.innerWidth + 1)
      .map((el) => `${el.tagName.toLowerCase()} «${el.textContent.trim().slice(0, 40)}»`);
  });
}

for (const width of [390, 320]) {
  test(`ninguna página se sale de la pantalla a ${width} px`, async ({ page, api }) => {
    seed(api);
    await page.setViewportSize({ width, height: 700 });
    for (const url of PAGES) {
      await openPage(page, url);
      expect(await overflowing(page), url).toEqual([]);
      await expect(page.getByRole('button', { name: 'Cerrar sesión' })).toBeInViewport({
        ratio: 1,
      });
      await expect(page.getByRole('link', { name: 'Alertas' })).toBeInViewport({ ratio: 1 });
    }

    api.on('GET /auth/me', apiError(401, 'UNAUTHENTICATED', 'Sin sesión'));
    await page.goto('/');
    await expect(page.getByLabel('Contraseña')).toBeVisible();
    expect(await overflowing(page), 'login').toEqual([]);
  });
}

const DIALOGS = [
  { url: '/', open: 'Nuevo proyecto' },
  { url: '/', open: /^Borrar/ },
  { url: '/external-routes', open: 'Nueva ruta' },
  { url: `/projects/${ID}`, open: 'Borrar base de datos' },
  { url: `/projects/${ID}`, open: /^Borrar (la )?copia/ },
  { url: `/projects/${ID}`, open: /^Volver a/ },
];

test('los diálogos altos se pueden recorrer en un móvil pequeño', async ({ page, api }) => {
  seed(api);
  api.on(`GET /projects/${ID}/database/backups`, { json: [backup({ kind: 'final' })] });
  await page.setViewportSize({ width: 375, height: 667 });
  for (const { url, open } of DIALOGS) {
    await openPage(page, url);
    await page.getByRole('button', { name: open }).click();
    const dialog = page.locator('[role=dialog], [role=alertdialog]');
    const box = await dialog.boundingBox();
    expect(box!.y, `${open}: el borde de arriba se ve`).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height, `${open}: el borde de abajo se ve`).toBeLessThanOrEqual(667);
    for (const part of [
      dialog.getByRole('button', { name: 'Cancelar' }),
      dialog.getByRole('heading'),
    ]) {
      await part.scrollIntoViewIfNeeded();
      await expect(part).toBeInViewport({ ratio: 1 });
    }
  }
});

test('la página de un deploy dice de qué proyecto es y vuelve a él', async ({ page, api }) => {
  seed(api);
  await openPage(page, `/deployments/${DEPLOY_ID}`);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('mi-app');
  await page.getByRole('main').getByRole('link', { name: 'mi-app' }).first().click();
  await expect(page).toHaveURL(`/projects/${ID}`);
  await page.getByRole('button', { name: 'Editar' }).first().click();
  await expect(page.getByRole('dialog', { name: 'Editar mi-app' })).toBeVisible();
});

test('el pie dice la versión del package.json raíz', async ({ page, api }) => {
  const root = readFileSync(new URL('../../../package.json', import.meta.url), 'utf8');
  const { version } = JSON.parse(root) as { version?: string };
  seed(api);
  await openPage(page, '/');
  // Sin versión no hay pie: mejor nada que «Launchpad undefined».
  await expect(page.getByRole('contentinfo')).toHaveText(version ? [`Launchpad ${version}`] : []);
});
