import { expect, gate, test } from './api';
import { database, ID, openPage, project, seed } from './data';

test('al fallar la validación, el foco va al primer error y se lee con su campo', async ({
  page,
  api,
}) => {
  seed(api);
  await openPage(page, '/');
  await page.getByRole('button', { name: 'Nuevo proyecto' }).click();
  const submit = page.getByRole('button', { name: 'Crear proyecto' });
  await submit.click();
  const name = page.getByLabel('Nombre', { exact: true });
  await expect(name).toBeFocused();
  // La ayuda no desaparece al salir el error: los dos están asociados al campo.
  await expect(name).toHaveAccessibleDescription(/Minúsculas, números y guiones/);
  await expect(name).toHaveAccessibleDescription(/.+Minúsculas|guiones.+/);

  await name.fill('mi-app-2');
  await page.getByLabel('Repositorio de GitHub').fill('https://github.com/usuario/mi-app-2');
  await page.getByLabel('Subdominio').fill('mi-app-2');
  // El error está en «Avanzado», que está plegado: se abre solo.
  await page.getByText(/^Avanzado/).click();
  await page.getByLabel('RAM (MB)').fill('1');
  await page.getByText(/^Avanzado/).click();
  await expect(page.getByLabel('RAM (MB)')).toBeHidden();
  await submit.click();
  await expect(page.getByLabel('RAM (MB)')).toBeFocused();
  expect(api.sent('POST')).toEqual([]);
});

test('un clic fuera no cierra un formulario a medias', async ({ page, api }) => {
  seed(api);
  await openPage(page, '/');
  await page.getByRole('button', { name: 'Nuevo proyecto' }).click();
  await page.getByLabel('Nombre', { exact: true }).fill('a-medias');
  await page.mouse.click(5, 5);
  await expect(page.getByLabel('Nombre', { exact: true })).toHaveValue('a-medias');
});

test('un formulario que se está guardando no se puede cancelar', async ({ page, api }) => {
  seed(api);
  const hold = gate();
  api.on(`PATCH /projects/${ID}`, { json: project(), after: hold });
  await openPage(page, '/');
  await page.getByRole('button', { name: /^Editar/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Guardar cambios' }).click();
  await expect(dialog.getByRole('button', { name: 'Cancelar' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  hold.open();
  await expect(dialog).toBeHidden();
});

test('el token escrito no se queda en el campo al cancelar', async ({ page, api }) => {
  seed(api);
  await openPage(page, `/projects/${ID}`);
  await page.getByRole('button', { name: 'Reemplazar token' }).click();
  await page.getByLabel('Token de GitHub').fill('a-medias');
  await expect(page.getByLabel('Token de GitHub')).toHaveAccessibleDescription(
    /No parece un token/,
  );
  await page.getByRole('button', { name: 'Cancelar' }).click();
  await page.getByRole('button', { name: 'Reemplazar token' }).click();
  await expect(page.getByLabel('Token de GitHub')).toHaveValue('');
});

test('el ámbito elegido a mano no cambia al seguir escribiendo el nombre', async ({
  page,
  api,
}) => {
  seed(api);
  await openPage(page, `/projects/${ID}`);
  await page.getByRole('button', { name: 'Añadir variable' }).click();
  const scope = page.getByRole('group', { name: /Ámbito/ });
  // Sin elegir nada, lo propone el nombre.
  await page.getByLabel('Nombre', { exact: true }).fill('VITE_API_URL');
  await expect(scope.getByRole('radio', { name: /build/ })).toBeChecked();
  await scope.getByRole('radio', { name: /runtime/ }).check();
  await page.getByLabel('Nombre', { exact: true }).fill('VITE_API_URL_2');
  await expect(scope.getByRole('radio', { name: /runtime/ })).toBeChecked();
});

test('el nombre de la variable de la BD sigue al servidor, salvo que se esté escribiendo', async ({
  page,
  api,
}) => {
  seed(api);
  // Otra pestaña cambia el nombre. La versión solo sirve para saber que ya se ha refrescado.
  const changeOnServer = async (envName: string, pgVersion: string) => {
    api.on(`GET /projects/${ID}/database`, {
      json: { database: database({ envName, pgVersion }) },
    });
    await api.refocus();
    await expect(page.getByText(pgVersion)).toBeVisible();
  };
  await openPage(page, `/projects/${ID}`);
  const name = page.getByLabel('Nombre de la variable');
  await expect(name).toHaveValue('DATABASE_URL');

  await changeOnServer('OTRA_URL', '17.98');
  await expect(name).toHaveValue('OTRA_URL');

  await name.fill('A_MEDIAS');
  await changeOnServer('TERCERA_URL', '17.99');
  await expect(name).toHaveValue('A_MEDIAS');
  await expect(page.getByRole('button', { name: 'Guardar nombre' })).toBeVisible();
});

test('los textos no hablan de fases ni prometen lo que ya existe', async ({ page, api }) => {
  seed(api, [project({ deployStrategy: 'recreate' })]);
  api.on(`GET /projects/${ID}/env`, {
    json: { vars: [], pending: { runtime: true, build: false }, running: true },
  });
  await openPage(page, `/projects/${ID}`);
  await expect(page.getByRole('main')).not.toContainText(/\bFase \d/);
  // Con la estrategia «recrear» sí hay corte: el botón no puede prometer lo contrario.
  await expect(page.getByRole('button', { name: /^Aplicar/ })).toHaveAccessibleName(/corte breve/);
});
