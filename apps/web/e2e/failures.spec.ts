import { apiError, expect, gate, sse, test } from './api';
import {
  alert,
  database,
  DATE_TEXT,
  dbEvent,
  deployment,
  ID,
  oldDeployment,
  OTHER_ID,
  project,
  seed,
  service,
  services,
  webhook,
  DATE,
} from './data';

// Qué enseña el panel cuando algo falla, tarda o caduca: nunca un estado falso ni un error que no se ve.

const BUSY = apiError(409, 'DEPLOY_IN_PROGRESS', 'Hay un deploy en curso: espera a que termine');

test('el webhook no aparece «Sin configurar» mientras se carga', async ({ page, api }) => {
  seed(api);
  const hold = gate();
  api.on(`GET /projects/${ID}/webhook`, { json: webhook(), after: hold });
  await page.goto(`/projects/${ID}`);
  const section = page.locator('section', { hasText: 'Webhook de GitHub' });

  await expect(section).toContainText('Cargando');
  await expect(section).not.toContainText('Sin configurar');
  await expect(section.getByRole('button', { name: /secreto/ })).toHaveCount(0);

  hold.open();
  await expect(section.getByRole('button', { name: 'Rotar secreto' })).toBeVisible();
});

test('si el webhook no se puede leer, no se ofrece generar otro secreto', async ({ page, api }) => {
  seed(api);
  api.on(`GET /projects/${ID}/webhook`, apiError(400, 'ERROR', 'No se pudo leer el webhook'));
  await page.goto(`/projects/${ID}`);
  const section = page.locator('section', { hasText: 'Webhook de GitHub' });

  await expect(section.getByRole('alert')).toContainText('No se pudo leer el webhook');
  await expect(section).not.toContainText('Sin configurar');
  await expect(section.getByRole('button', { name: /secreto/ })).toHaveCount(0);
});

test('un fallo pasajero al refrescar no quita la página ni lo escrito', async ({ page, api }) => {
  seed(api);
  await page.goto(`/projects/${ID}`);
  await page.getByRole('button', { name: 'Añadir variable' }).click();
  await page.getByLabel('Nombre', { exact: true }).fill('A_MEDIAS');

  api.down = true;
  await api.refocus();
  await expect(page.getByText(/se muestran los últimos/)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('heading', { name: 'mi-app', level: 1 })).toBeVisible();
  await expect(page.getByLabel('Nombre', { exact: true })).toHaveValue('A_MEDIAS');

  api.down = false;
  await api.refocus();
  await expect(page.getByText(/se muestran los últimos/)).toBeHidden();
  await expect(page.getByLabel('Nombre', { exact: true })).toHaveValue('A_MEDIAS');
});

test('sin conexión, una página que aún no tiene datos lo dice en vez de cargar sin fin', async ({
  page,
  api,
}) => {
  seed(api);
  await page.goto('/');
  const link = page.getByRole('link', { name: 'mi-app', exact: true });
  await expect(link).toBeVisible();
  await api.setOnline(false);
  await link.click();
  await expect(page.getByText(/Sin conexión/)).toBeVisible();

  await api.setOnline(true);
  await expect(page.getByRole('heading', { name: 'mi-app', level: 1 })).toBeVisible();
  await expect(page.getByText(/Sin conexión/)).toBeHidden();
});

test('una respuesta que llega cortada es un error, no unos datos vacíos', async ({ page, api }) => {
  seed(api);
  api.on('GET /projects', sse()); // Un 200 sin cuerpo.
  await page.goto('/');
  // Antes hay dos reintentos.
  await expect(page.getByRole('alert')).toContainText('Error inesperado', { timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Reintentar' })).toBeVisible();
});

test('una API colgada no deja el panel cargando sin fin', async ({ page, api }) => {
  // El límite real son 30 s: aquí, uno.
  await page.addInitScript(() => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = () => timeout(1_000);
  });
  seed(api);
  const hold = gate();
  api.on('GET /projects', { json: [], after: hold });
  await page.goto('/');
  await expect(page.getByRole('main').getByRole('alert')).toContainText(
    'no ha contestado a tiempo',
  );
  hold.open();
});

test('si una página falla al pintarse lo dice, y las demás siguen funcionando', async ({
  page,
  api,
}) => {
  seed(api);
  api.on('GET /projects', { json: [null] }); // Leer el nombre de `null` lanza una excepción.
  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Esta página ha fallado al mostrarse');
  await page.getByRole('link', { name: 'Alertas' }).click();
  await expect(page.getByRole('heading', { name: 'Alertas', level: 1 })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('si la sesión caduca, se vuelve a entrar sin perder lo escrito', async ({ page, api }) => {
  seed(api);
  const expired = apiError(401, 'UNAUTHENTICATED', 'Sesión no válida o caducada');
  api
    .on('POST /projects', expired)
    .on('POST /auth/login', apiError(401, 'INVALID_CREDENTIALS', 'Contraseña incorrecta'));
  await page.goto('/');
  await page.getByRole('button', { name: 'Nuevo proyecto' }).click();
  await page.getByLabel('Nombre', { exact: true }).fill('a-medias');
  await page.getByLabel('Repositorio de GitHub').fill('https://github.com/usuario/a-medias');
  await page.getByLabel('Subdominio').fill('a-medias');
  await page.getByRole('button', { name: 'Crear proyecto' }).click();

  const login = page.getByRole('dialog', { name: /sesión ha caducado/ });
  await expect(login).toBeVisible();
  // Ni Escape ni una contraseña equivocada lo quitan de en medio.
  await page.keyboard.press('Escape');
  await login.getByLabel('Contraseña').fill('mal');
  await login.getByRole('button', { name: 'Entrar' }).click();
  await expect(login.getByRole('alert')).toHaveText('Contraseña incorrecta');

  api.on('POST /auth/login', { json: { username: 'admin' } });
  await login.getByLabel('Contraseña').fill('buena');
  await login.getByRole('button', { name: 'Entrar' }).click();
  await expect(login).toBeHidden();
  await expect(page.getByLabel('Nombre', { exact: true })).toHaveValue('a-medias');
});

test('si nunca hubo sesión, sale el login de siempre, sin aviso de caducidad', async ({
  page,
  api,
}) => {
  api
    .on('GET /auth/me', apiError(401, 'UNAUTHENTICATED', 'Sesión no válida o caducada'))
    .on('POST /auth/login', apiError(401, 'INVALID_CREDENTIALS', 'Contraseña incorrecta'));
  await page.goto('/alerts');
  await page.getByLabel('Usuario').fill('admin');
  await page.getByLabel('Contraseña').fill('mal');
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('alert')).toHaveText('Contraseña incorrecta');
  await expect(page.getByText(/ha caducado/)).toBeHidden();
});

test('cerrar sesión no finge haber funcionado', async ({ page, api }) => {
  seed(api);
  api.on('POST /auth/logout', apiError(500, 'INTERNAL_ERROR', 'Error interno del servidor'));
  await page.goto('/');
  await page.getByRole('button', { name: 'Cerrar sesión' }).click();
  await expect(page.getByRole('alert')).toContainText('No se pudo cerrar la sesión');
  await expect(page.getByRole('heading', { name: 'Proyectos', level: 1 })).toBeVisible();

  api.on('POST /auth/logout', { status: 204 });
  await page.getByRole('button', { name: 'Cerrar sesión' }).click();
  await expect(page.getByLabel('Contraseña')).toBeVisible();
  await expect(page.getByText(/ha caducado/)).toBeHidden();
});

test('si no se pudo arrancar, se dice por qué en la página del proyecto', async ({ page, api }) => {
  seed(api, [project({ runtime: 'stopped' })]);
  api.on(`GET /projects/${ID}/deployments`, {
    json: [
      deployment({
        status: 'stopped',
        stoppedAt: DATE,
        error: 'La versión nueva no está lista: puerto cerrado',
      }),
    ],
  });
  await page.goto(`/projects/${ID}`);
  await expect(page.getByRole('alert')).toContainText(
    'No se pudo arrancar: La versión nueva no está lista: puerto cerrado',
  );
});

test('las acciones que fallan lo dicen junto a su botón', async ({ page, api }) => {
  seed(api, [project({ autoDeploy: false, webhookConfigured: false })]);
  api
    .on(`PATCH /projects/${ID}`, BUSY)
    .on(`POST /projects/${ID}/deployments`, BUSY)
    .on(`POST /projects/${ID}/database/retry`, BUSY)
    .on(`GET /projects/${ID}/env`, {
      json: { vars: [], pending: { runtime: false, build: true }, running: true },
    })
    .on(`GET /projects/${ID}/database`, {
      json: { database: database({ status: 'failed', error: 'No se pudo crear' }) },
    });
  await page.goto(`/projects/${ID}`);

  const cases = [
    { button: 'Reanudar deploys automáticos', near: 'pausados' },
    { button: 'Silenciar alertas', near: 'Reinicios' },
    { button: 'Desplegar de nuevo', near: 'cambios sin aplicar' },
    { button: 'Reintentar creación', near: 'No se pudo crear' },
  ];
  for (const { button, near } of cases) {
    const trigger = page.getByRole('button', { name: button });
    await trigger.click();
    // La tarjeta más pequeña con el botón y su texto: el error sale ahí, no en la otra punta de la página.
    const card = page
      .locator('[data-slot=card]')
      .filter({ hasText: near })
      .filter({ has: trigger });
    await expect(card.getByRole('alert').filter({ hasText: 'deploy en curso' })).toBeVisible();
  }
});

test('las listas que no se pueden cargar lo dicen', async ({ page, api }) => {
  seed(api);
  const broken = (what: string) => apiError(400, 'ERROR', `Fallo en ${what}`);
  api
    .on(`GET /projects/${ID}/database/backups`, broken('copias'))
    .on(`GET /projects/${ID}/database/events`, broken('eventos'))
    .on(`GET /projects/${ID}/database/metrics`, broken('métricas de la BD'))
    .on(`GET /alerts?projectId=${ID}`, broken('alertas'))
    .on('GET /alerts', broken('todas las alertas'))
    .on('GET /alerts/status', broken('Discord'))
    .on('GET /database-backups/orphans', broken('copias huérfanas'))
    .on('GET /services/log-audit', broken('registro de logs'))
    .on('GET /external-routes/audit', broken('registro de rutas'));
  const pages: Record<string, string[]> = {
    [`/projects/${ID}`]: ['copias', 'eventos', 'métricas de la BD', 'alertas'],
    '/': ['copias huérfanas'],
    '/alerts': ['todas las alertas', 'Discord'],
    '/server': ['registro de logs'],
    '/external-routes': ['registro de rutas'],
  };
  for (const [url, failures] of Object.entries(pages)) {
    await page.goto(url);
    for (const what of failures) {
      await expect(
        page.getByRole('alert').filter({ hasText: `Fallo en ${what}` }),
        `${url}: ${what}`,
      ).toBeVisible();
    }
  }
});

test('desactivar los logs de un servicio avisa si falla', async ({ page, api }) => {
  seed(api);
  api
    .on('GET /services', () => ({ json: services([service({ logsEnabled: true })]) }))
    .on('DELETE /services/mi-servicio-web-1/log-optin', apiError(400, 'ERROR', 'No se ha podido'));
  await page.goto('/server');
  await page.getByRole('button', { name: /mi-servicio-web-1/ }).click();
  await page.getByRole('button', { name: 'Desactivar logs' }).click();
  await expect(page.getByRole('alert')).toHaveText('No se ha podido');
});

test('una BD que no se pudo crear ofrece reintentar la creación, y borrarla sin copia', async ({
  page,
  api,
}) => {
  seed(api);
  api
    .on(`GET /projects/${ID}/database`, {
      json: { database: database({ status: 'failed', error: 'No se pudo crear' }) },
    })
    .on(`GET /projects/${ID}/database/events`, { json: [dbEvent({ kind: 'create_failed' })] });
  await page.goto(`/projects/${ID}`);
  await expect(page.getByRole('button', { name: 'Reintentar creación' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reintentar borrado' })).toBeHidden();

  // Con la BD en «Error» la copia final falla y no se borra nada: no se marca por defecto.
  await page.getByRole('button', { name: 'Borrar base de datos' }).click();
  await expect(page.getByRole('alertdialog').getByRole('checkbox')).not.toBeChecked();
});

test('una BD que no se pudo borrar ofrece reintentar el borrado', async ({ page, api }) => {
  seed(api);
  api
    .on(`GET /projects/${ID}/database`, {
      json: { database: database({ status: 'failed', error: 'No se pudo borrar la BD' }) },
    })
    .on(`GET /projects/${ID}/database/events`, {
      json: [dbEvent({ id: 'evento-2', kind: 'delete_failed' }), dbEvent()],
    });
  await page.goto(`/projects/${ID}`);
  await expect(page.getByRole('button', { name: 'Reintentar creación' })).toBeHidden();
  await page.getByRole('button', { name: 'Reintentar borrado' }).click();
  await expect(page.getByRole('alertdialog')).toContainText('¿Borrar la base de datos');
  expect(api.sent('POST')).toEqual([]);
});

test('si la BD perdió sus datos, se avisa con la fecha y se dice cómo recuperarlos', async ({
  page,
  api,
}) => {
  seed(api);
  api.on(`GET /projects/${ID}/database`, { json: { database: database({ dataLostAt: DATE }) } });
  await page.goto(`/projects/${ID}`);
  const notice = page.getByText(/vacía/i);
  await expect(notice).toContainText(DATE_TEXT);
  await expect(notice).toContainText(/restaura una copia/i);
});

test('importar: solo se aconseja el formato cuando el dump no vale', async ({ page, api }) => {
  seed(api);
  const endpoint = `POST /projects/${ID}/database/import`;
  await page.goto(`/projects/${ID}`);
  const picker = page.getByLabel(/Fichero del dump/);
  await expect(picker).not.toHaveAttribute('accept', /sql/);
  const importWith = async () => {
    await picker.setInputFiles({
      name: 'copia.dump',
      mimeType: 'application/octet-stream',
      buffer: Buffer.from('PGDMP'),
    });
    await page.getByLabel(/para confirmar/).fill('mi-app');
    await page.getByRole('button', { name: /^Importar \(/ }).click();
  };

  api.on(endpoint, apiError(409, 'DATABASE_BUSY', 'La base de datos está ocupada'));
  await importWith();
  await expect(page.getByRole('alert')).toHaveText('La base de datos está ocupada');

  api.on(endpoint, apiError(400, 'INVALID_DUMP', 'No parece un dump de PostgreSQL.'));
  await importWith();
  await expect(page.getByRole('alert')).toContainText('No parece un dump de PostgreSQL.');
  await expect(page.getByRole('alert')).toContainText('pg_dump -Fc');
});

test('los errores dicen qué corregir', async ({ page, api }) => {
  seed(api, [project({ hasDatabase: false })]);
  api.on(
    `POST /projects/${ID}/database`,
    apiError(400, 'VALIDATION_ERROR', 'Datos inválidos', [
      { path: 'envName', message: 'Nombre reservado' },
    ]),
  );
  await page.goto(`/projects/${ID}`);
  await page.getByRole('button', { name: 'Crear base de datos' }).click();
  await expect(page.getByRole('alert')).toContainText('Nombre reservado');

  api.down = true;
  await page.getByRole('button', { name: 'Crear base de datos' }).click();
  await expect(page.getByRole('alert')).toContainText('Launchpad no responde (502)');
});

test('no se ven códigos internos en inglés', async ({ page, api }) => {
  seed(api, [project({ type: 'unknown', runtime: 'none' })]);
  api
    .on(`GET /projects/${ID}/database`, { json: { database: database({ operation: 'backup' }) } })
    .on('GET /services', () => ({
      json: services([service(), service({ name: 'otro', state: 'exited', health: 'unhealthy' })]),
    }));
  for (const url of ['/', `/projects/${ID}`, '/server']) {
    await page.goto(url);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByText('Cargando')).toHaveCount(0);
    for (const code of ['unknown', 'backup', 'healthy', 'unhealthy', 'running', 'exited']) {
      await expect(page.getByText(code, { exact: true }), `${url}: ${code}`).toHaveCount(0);
    }
  }
});

test('sin Discord configurado no se puede enviar la prueba', async ({ page, api }) => {
  seed(api);
  api.on('GET /alerts/status', { json: { discordConfigured: false } });
  await page.goto('/alerts');
  await expect(page.getByText('DISCORD_WEBHOOK_URL')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enviar prueba' })).toBeDisabled();
});

test('un push que llega con la página abierta aparece solo', async ({ page, api }) => {
  await page.clock.install();
  seed(api, [project(), project({ id: OTHER_ID, name: 'otra' })]);
  await page.goto(`/projects/${ID}`);
  await expect(page.getByText('En marcha').first()).toBeVisible();
  api.on(`GET /projects/${ID}/deployments`, {
    json: [
      deployment({ id: OTHER_ID, status: 'building', trigger: 'webhook' }),
      deployment(),
      oldDeployment(),
    ],
  });
  await page.clock.runFor(16_000);
  await expect(page.getByText('Construyendo')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Ver deploy en curso' })).toBeVisible();
});

test('una alerta de deploy fallido lleva a ese deploy', async ({ page, api }) => {
  seed(api);
  api.on('GET /alerts', { json: [alert()] });
  await page.goto('/alerts');
  await page.getByRole('link', { name: /Ver (el )?deploy/ }).click();
  await expect(page).toHaveURL(/\/deployments\//);
});
