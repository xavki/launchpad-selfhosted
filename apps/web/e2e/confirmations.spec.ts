import { apiError, expect, test } from './api';
import { database, ID, OLD_DEPLOY_ID, project, seed } from './data';

// Acciones que cortan algo o borran un secreto: dicen qué va a pasar y esperan a que se confirme.
const ACTIONS = [
  { button: 'Parar', consequence: /503/, request: `POST /projects/${ID}/stop` },
  {
    button: 'Rotar secreto',
    consequence: /hasta que lo cambies en GitHub/,
    request: `POST /projects/${ID}/webhook-secret`,
  },
  {
    button: 'Desactivar webhook',
    consequence: /dejarán de desplegarse/,
    request: `DELETE /projects/${ID}/webhook-secret`,
  },
  {
    button: 'Quitar token',
    consequence: /no se puede recuperar/,
    request: `DELETE /projects/${ID}/repo-token`,
  },
  {
    button: 'Actualizar',
    consequence: /no responderá/,
    request: `POST /projects/${ID}/database/upgrade`,
  },
];

for (const { button, consequence, request } of ACTIONS) {
  test(`«${button}» explica la consecuencia y pide confirmación`, async ({ page, api }) => {
    seed(api);
    api
      .on(`GET /projects/${ID}/database`, {
        json: { database: database({ upgradeAvailable: true }) },
      })
      .on(request, { json: { status: 'ok', secret: 'secreto-inventado', url: '' } });
    await page.goto(`/projects/${ID}`);
    const dialog = page.getByRole('alertdialog');
    const trigger = page.getByRole('button', { name: button, exact: true });

    await trigger.click();
    await expect(dialog).toContainText(consequence);
    await dialog.getByRole('button', { name: 'Cancelar' }).click();
    await expect(dialog).toBeHidden();
    expect(api.sent(request), 'cancelar no envía nada').toEqual([]);

    await trigger.click();
    await dialog.getByRole('button', { name: button, exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(api.sent(request)).toEqual([request]);
  });
}

test('borrar un proyecto cuenta lo que se pierde y, en marcha, pide su nombre', async ({
  page,
  api,
}) => {
  seed(api, [project({ hasDatabase: false })]);
  api.on(`DELETE /projects/${ID}`, { status: 204 });
  await page.goto('/');
  await page
    .getByRole('listitem')
    .getByRole('button', { name: /^Borrar/ })
    .click();

  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('https://mi-app.example.com');
  await expect(dialog).toContainText(/variables/);
  await expect(dialog).toContainText(/historial/);
  const confirm = dialog.getByRole('button', { name: 'Borrar' });
  await expect(confirm).toBeDisabled();
  await dialog.getByRole('textbox').fill('mi-app');
  await confirm.click();
  await expect(dialog).toBeHidden();
  expect(api.sent('DELETE')).toEqual([`DELETE /projects/${ID}`]);
});

test('el error de un rollback se ve dentro del diálogo', async ({ page, api }) => {
  seed(api);
  api.on(
    `POST /deployments/${OLD_DEPLOY_ID}/rollback`,
    apiError(409, 'DEPLOY_IN_PROGRESS', 'Ya hay un deploy en curso para este proyecto'),
  );
  await page.goto(`/projects/${ID}`);
  await page.getByRole('button', { name: /^Volver a/ }).click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('button', { name: /Volver a esta/ }).click();
  await expect(dialog.getByRole('alert')).toHaveText(
    'Ya hay un deploy en curso para este proyecto',
  );
});
