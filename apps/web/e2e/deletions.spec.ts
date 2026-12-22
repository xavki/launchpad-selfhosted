import { apiError, expect, gate, test } from './api';
import { backup, BACKUP_ID, DATE_TEXT, ID, LATER, OTHER_ID, project, seed } from './data';

// Los cuatro fallos con los que se podían perder datos sin querer.

test('borrar una copia pide confirmación antes de enviar nada', async ({ page, api }) => {
  seed(api);
  api.on(`DELETE /projects/${ID}/database/backups/${BACKUP_ID}`, { status: 204 });
  await page.goto(`/projects/${ID}`);

  await page.getByRole('button', { name: /^Borrar (la )?copia/ }).click();
  const dialog = page.getByRole('alertdialog');
  await expect.soft(dialog, 'se pide confirmación').toBeVisible();
  expect(api.sent('DELETE'), 'todavía no se ha borrado nada').toEqual([]);

  await expect(dialog).toContainText(DATE_TEXT);
  await dialog.getByRole('button', { name: 'Borrar copia' }).click();
  await expect(dialog).toBeHidden();
  expect(api.sent('DELETE')).toEqual([`DELETE /projects/${ID}/database/backups/${BACKUP_ID}`]);
});

test('la copia de un proyecto borrado pide además su nombre, y dice si no se pudo borrar', async ({
  page,
  api,
}) => {
  seed(api);
  api
    .on('GET /database-backups/orphans', {
      json: [backup({ projectId: null, projectName: 'borrado', kind: 'final', expiresAt: LATER })],
    })
    .on(`DELETE /database-backups/${BACKUP_ID}`, apiError(400, 'ERROR', 'No se ha podido borrar'));
  await page.goto('/');

  await page.getByRole('button', { name: /^Borrar la copia/ }).click();
  const dialog = page.getByRole('alertdialog');
  const confirm = dialog.getByRole('button', { name: 'Borrar copia' });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('textbox').fill('borrado');
  await confirm.click();
  await expect(dialog.getByRole('alert')).toHaveText('No se ha podido borrar');
});

test('la copia final vuelve a estar marcada al borrar otro proyecto', async ({ page, api }) => {
  seed(api, [
    project({ name: 'de-prueba' }),
    project({ id: OTHER_ID, name: 'importante', subdomain: 'importante' }),
  ]);
  await page.goto('/');
  const row = (name: string) => page.getByRole('listitem').filter({ hasText: name });
  const dialog = page.getByRole('alertdialog');

  await row('de-prueba')
    .getByRole('button', { name: /^Borrar/ })
    .click();
  await dialog.getByRole('checkbox').uncheck();
  await dialog.getByRole('button', { name: 'Cancelar' }).click();

  await row('importante')
    .getByRole('button', { name: /^Borrar/ })
    .click();
  await expect(dialog).toContainText('importante');
  await expect(dialog.getByRole('checkbox'), 'copia final marcada').toBeChecked();

  api.on(`DELETE /projects/${OTHER_ID}`, { status: 204 });
  await dialog.getByRole('textbox').fill('importante');
  await dialog.getByRole('button', { name: 'Borrar' }).click();
  await expect(dialog).toBeHidden();
  expect(api.lastBody('DELETE')).toEqual({ confirmName: 'importante', finalBackup: true });
});

test('las copias siguen a la vista después de borrar solo la base de datos', async ({
  page,
  api,
}) => {
  seed(api, [project({ hasDatabase: false })]);
  api.on(`GET /projects/${ID}/database/backups`, {
    json: [backup({ kind: 'final', expiresAt: LATER })],
  });
  await page.goto(`/projects/${ID}`);

  await expect(page.getByRole('button', { name: 'Crear base de datos' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Copias de seguridad' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Descargar/ })).toHaveAttribute(
    'href',
    `/api/database-backups/${BACKUP_ID}/download`,
  );
});

test('sin conexión, un borrado cancelado no sale al volver la red', async ({ page, api }) => {
  seed(api, [project({ hasDatabase: false, runtime: 'stopped' })]);
  api.on(`DELETE /projects/${ID}`, { status: 204 });
  await page.goto('/');
  const dialog = page.getByRole('alertdialog');
  await expect(page.getByRole('link', { name: 'mi-app', exact: true })).toBeVisible();

  await api.setOnline(false);
  await page
    .getByRole('listitem')
    .getByRole('button', { name: /^Borrar/ })
    .click();
  await dialog.getByRole('button', { name: 'Borrar' }).click();
  await dialog.getByRole('button', { name: 'Cancelar' }).click();
  await expect(dialog).toBeHidden();

  // Al volver la red, el panel refresca la lista DESPUÉS de soltar lo que tuviera en espera: cuando
  // llega ese refresco, un borrado en pausa ya habría salido.
  const refreshes = api.sent('GET /projects').length;
  await api.setOnline(true);
  await expect.poll(() => api.sent('GET /projects').length).toBeGreaterThan(refreshes);
  expect(api.sent('DELETE'), 'no se borra nada').toEqual([]);
});

test('mientras se borra, el diálogo no se puede cancelar ni cerrar', async ({ page, api }) => {
  seed(api, [project({ hasDatabase: false, runtime: 'stopped' })]);
  const hold = gate();
  api.on(`DELETE /projects/${ID}`, { status: 204, after: hold });
  await page.goto('/');
  const dialog = page.getByRole('alertdialog');

  await page
    .getByRole('listitem')
    .getByRole('button', { name: /^Borrar/ })
    .click();
  await dialog.getByRole('button', { name: 'Borrar' }).click();
  await expect(dialog.getByRole('button', { name: 'Cancelar' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();

  hold.open();
  await expect(dialog).toBeHidden();
  expect(api.sent('DELETE')).toEqual([`DELETE /projects/${ID}`]);
});
