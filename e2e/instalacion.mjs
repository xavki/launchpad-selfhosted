// Prueba de extremo a extremo de una instalación real: las imágenes y el compose de PRODUCCIÓN, en modo local
// (HTTP, sin dominio), siguiendo los pasos de docs/install.md. Todo pasa por Caddy, como en un servidor.
//
//   node e2e/instalacion.mjs                 instala, prueba y lo retira todo
//   node e2e/instalacion.mjs --conservar     deja la instalación en marcha al terminar
//
// Para CI o una máquina de pruebas con Docker, Internet y el puerto 80 libre. Se niega a ejecutarse si ya hay un
// `.env` o un Launchpad en la máquina: usa los mismos nombres que una instalación de verdad.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENV_FILE = `${ROOT}.env`;
const PANEL = 'launchpad.localhost';
const WORKER = 'launchpad-worker-1';
const admin = { username: 'admin', password: randomBytes(18).toString('base64url') };
// Al rellenar el compose, lo exportado en el shell manda sobre el .env: un DATABASE_URL o un PANEL_URL (los de un
// Launchpad de desarrollo, p. ej.) cambiarían la instalación que se prueba. Se quitan todas las que usa.
const composeFile = readFileSync(`${ROOT}docker-compose.prod.yml`, 'utf8');
const used = [...composeFile.matchAll(/\$\{(\w+)/g)].map((match) => match[1]);
const environment = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !used.includes(name)),
);
let cookie = '';

// ── Utilidades ───────────────────────────────────────────────────────────────

const docker = (...args) =>
  execFileSync('docker', args, {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    env: { ...environment, ADMIN_USERNAME: admin.username, ADMIN_PASSWORD: admin.password },
  }).trim();
const compose = (...args) => docker('compose', '-f', 'docker-compose.prod.yml', ...args);
const lines = (text) => text.split('\n').filter(Boolean);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

// Petición a Caddy en 127.0.0.1 con la cabecera Host que toque (`*.localhost` no resuelve en todos los sistemas).
function request(method, path, { body, host = PANEL, headers = {} } = {}) {
  const data = body === undefined || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: 80,
        method,
        path,
        timeout: 60_000,
        headers: {
          Host: host,
          ...(method === 'GET' ? {} : { Origin: `http://${PANEL}` }),
          ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
          ...(data && !Buffer.isBuffer(data) ? { 'Content-Type': 'application/json' } : {}),
          ...(host === PANEL && cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          const isJson = res.headers['content-type']?.startsWith('application/json');
          const json = isJson && bytes.length > 0 ? JSON.parse(bytes.toString('utf8')) : null;
          resolve({ status: res.statusCode, headers: res.headers, bytes, json });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error(`${method} ${path}: sin respuesta en 60 s`)));
    req.on('error', reject);
    req.end(data);
  });
}

async function api(method, path, body) {
  const res = await request(method, `/api${path}`, { body });
  const detail = res.json?.message ?? res.bytes.toString('utf8').slice(0, 200);
  check(res.status < 300, `${method} /api${path} → ${res.status}: ${detail}`);
  return res.json;
}

const appStatus = async (subdomain) =>
  (await request('GET', '/', { host: `${subdomain}.localhost` })).status;

// Repite hasta que `fn` devuelva algo; si se agota el plazo, dice a qué esperaba.
async function until(what, seconds, fn) {
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    const value = await fn().catch(() => null);
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`no ocurrió en ${seconds} s: ${what}`);
}

const FINISHED = ['running', 'failed', 'stopped', 'discarded'];
const deployment = (id) => api('GET', `/deployments/${id}`);
const finished = (id) =>
  until(`que acabe el despliegue ${id}`, 300, async () => {
    const dep = await deployment(id);
    return FINISHED.includes(dep.status) ? dep : null;
  });

async function deploy(project) {
  const { id } = await api('POST', `/projects/${project.id}/deployments`, {});
  const dep = await finished(id);
  check(dep.status === 'running', `${project.name}: ${dep.status}: ${dep.error}`);
  check((await appStatus(project.subdomain)) === 200, `${project.name} no responde 200`);
  return dep;
}

// Espera a que termine la operación en curso de la BD de un proyecto y falla si dejó un error.
async function databaseIdle(project) {
  const db = await until('que termine la operación de la base de datos', 120, async () => {
    const { database } = await api('GET', `/projects/${project.id}/database`);
    return database.status === 'ready' && database.operation === null ? database : null;
  });
  check(db.error === null, `la base de datos dejó un error: ${db.error}`);
}

const psql = (project, query) =>
  docker(
    ...['exec', `lp-db-${project.id}`, 'psql', '-X', '-At', '-v', 'ON_ERROR_STOP=1'],
    ...['-U', 'app', '-d', 'app', '-c', query],
  );

// ── Pasos ────────────────────────────────────────────────────────────────────

const steps = [];
const step = (name, fn) => steps.push({ name, fn });
const site = {
  name: 'sitio',
  subdomain: 'sitio',
  repoUrl: 'https://github.com/octocat/Spoon-Knife',
};
const app = {
  name: 'app',
  subdomain: 'app',
  repoUrl: 'https://github.com/heroku/node-js-getting-started',
};
let backup;
let firstVersion;

step('instalar: imágenes, migraciones, administrador y arranque', async () => {
  writeFileSync(
    ENV_FILE,
    [
      'LP_TLS_MODE=local',
      'LP_BASE_DOMAIN=localhost',
      'LP_HTTPS_PORT=80',
      'LP_HTTPS_BIND=127.0.0.1',
      `WEB_ORIGIN=http://${PANEL}`,
      'PUBLIC_BASE_URL=http://localhost',
      `PANEL_URL=http://${PANEL}`,
      `POSTGRES_PASSWORD=${randomBytes(24).toString('hex')}`,
      `MASTER_KEY=${randomBytes(32).toString('base64')}`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  // De una en una: compilarlas a la vez agota la memoria de una máquina pequeña.
  for (const service of ['caddy', 'api', 'worker', 'web']) compose('build', service);
  compose('up', '-d', '--wait', 'postgres', 'redis');
  compose('run', '--rm', 'api', 'node', 'db/dist/migrate.mjs');
  compose(
    ...['run', '--rm', '-e', 'ADMIN_USERNAME', '-e', 'ADMIN_PASSWORD'],
    ...['api', 'node', 'dist/scripts/create-admin.mjs'],
  );
  compose('up', '-d', '--wait');
});

step('el panel responde y solo entra quien tiene la contraseña', async () => {
  const page = await request('GET', '/');
  check(page.status === 200 && page.bytes.includes('<div id="root">'), `panel: ${page.status}`);
  const policy = page.headers['content-security-policy'] ?? '(sin cabecera)';
  check(/script-src 'self';.*frame-ancestors 'none'/.test(policy), `CSP del panel: ${policy}`);
  check((await request('GET', '/api/projects')).status === 401, 'la API responde sin sesión');
  const wrong = { ...admin, password: 'incorrecta' };
  const denied = await request('POST', '/api/auth/login', { body: wrong });
  check(denied.status === 401, `contraseña incorrecta: ${denied.status}`);
  const ok = await request('POST', '/api/auth/login', { body: admin });
  check(ok.status === 200, `login: ${ok.status}`);
  cookie = ok.headers['set-cookie'][0].split(';')[0];
});

step('desplegar un sitio estático', async () => {
  Object.assign(site, await api('POST', '/projects', { ...site, branch: 'main', port: 8080 }));
  await deploy(site);
});

step('desplegar una app de Node con variable secreta y base de datos', async () => {
  Object.assign(app, await api('POST', '/projects', { ...app, branch: 'main', port: 3000 }));
  const secret = { value: 'valor-secreto-de-prueba', scope: 'runtime' };
  await api('PUT', `/projects/${app.id}/env/SECRETO`, secret);
  await api('POST', `/projects/${app.id}/database`, {});
  await databaseIdle(app);
  firstVersion = await deploy(app);
  const env = docker('exec', `lp-app-${firstVersion.id}`, 'env');
  check(env.includes('SECRETO=valor-secreto-de-prueba'), 'la app no recibe su variable');
  check(/^DATABASE_URL=postgres/m.test(env), 'la app no recibe la URL de su base de datos');
  const log = await request('GET', `/api/deployments/${firstVersion.id}/logs`);
  check(log.bytes.includes('Clonando'), 'el log del despliegue llega vacío');
  check(!log.bytes.includes('valor-secreto-de-prueba'), 'el secreto sale en el log');
});

step('copia de la base de datos: descargar, restaurar e importar', async () => {
  psql(app, "CREATE TABLE notas (texto text); INSERT INTO notas VALUES ('camión, año, 日本');");
  const { id } = await api('POST', `/projects/${app.id}/database/backups`, {});
  await databaseIdle(app);
  const list = await api('GET', `/projects/${app.id}/database/backups`);
  check(list.find((b) => b.id === id)?.status === 'ok', 'la copia no terminó bien');
  const file = await request('GET', `/api/database-backups/${id}/download`);
  check(file.status === 200, `descarga: ${file.status}`);
  check(file.bytes.subarray(0, 5).toString() === 'PGDMP', 'lo descargado no es una copia');
  backup = file.bytes;

  psql(app, 'DROP TABLE notas;');
  await api('POST', `/projects/${app.id}/database/backups/${id}/restore`, { confirmName: 'app' });
  await databaseIdle(app);
  check(psql(app, 'SELECT texto FROM notas;') === 'camión, año, 日本', 'no se restauró igual');

  psql(app, "UPDATE notas SET texto = 'otro';");
  const upload = await request('POST', `/api/projects/${app.id}/database/import`, {
    body: backup,
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  check(upload.status === 202, `importar: ${upload.status} ${upload.json?.message ?? ''}`);
  await databaseIdle(app);
  check(psql(app, 'SELECT texto FROM notas;') === 'camión, año, 日本', 'no se importó igual');
});

step('push de GitHub: solo con la firma correcta', async () => {
  const { secret } = await api('POST', `/projects/${site.id}/webhook-secret`, {});
  const body = JSON.stringify({
    ref: 'refs/heads/main',
    after: randomBytes(20).toString('hex'),
    deleted: false,
    repository: { full_name: 'octocat/Spoon-Knife' },
  });
  const push = (key) =>
    request('POST', `/api/webhooks/github/${site.id}`, {
      body: Buffer.from(body),
      headers: {
        'Content-Type': 'application/json',
        'X-GitHub-Event': 'push',
        'X-GitHub-Delivery': randomUUID(),
        'X-Hub-Signature-256': `sha256=${createHmac('sha256', key).update(body).digest('hex')}`,
      },
    });
  check((await push('otro-secreto')).status === 401, 'aceptó una firma falsa');
  const accepted = await push(secret);
  check(accepted.status === 202, `push firmado: ${accepted.status}`);
  const [latest] = await api('GET', `/projects/${site.id}/deployments`);
  check(latest.trigger === 'webhook', `el último despliegue es ${latest.trigger}`);
  check((await finished(latest.id)).status === 'running', 'el despliegue del push falló');
});

step('versión nueva y rollback a la anterior', async () => {
  const second = await deploy(app);
  const { id } = await api('POST', `/deployments/${firstVersion.id}/rollback`, {});
  const back = await finished(id);
  check(back.status === 'running', `rollback: ${back.status}: ${back.error}`);
  check((await deployment(second.id)).status === 'stopped', 'la versión nueva sigue en marcha');
  check((await appStatus('app')) === 200, 'la app no responde tras el rollback');
});

step('el worker muere a mitad de un despliegue: nada se pierde ni se bloquea', async () => {
  const { id } = await api('POST', `/projects/${app.id}/deployments`, {});
  await until('que empiece', 30, async () => (await deployment(id)).status !== 'queued');
  docker('kill', '-s', 'KILL', WORKER);
  check((await appStatus('app')) === 200, 'la app dejó de responder al morir el worker');
  docker('start', WORKER);
  const cut = await finished(id);
  check(cut.status === 'failed', `el despliegue interrumpido quedó ${cut.status}`);
  await deploy(app);
});

step('parar y volver a arrancar un proyecto', async () => {
  await api('POST', `/projects/${site.id}/stop`, {});
  await until('la página de «detenida»', 30, async () => (await appStatus('sitio')) === 503);
  await api('POST', `/projects/${site.id}/start`, {});
  await until('que vuelva', 60, async () => (await appStatus('sitio')) === 200);
});

step('borrar un proyecto: se guarda la copia final y no queda nada más', async () => {
  await api('DELETE', `/projects/${app.id}`, { confirmName: 'app', finalBackup: true });
  const owned = `label=launchpad.project=${app.id}`;
  await until('que se retire todo', 120, async () =>
    [
      docker('ps', '-aq', '--filter', owned),
      docker('volume', 'ls', '-q', '--filter', owned),
      docker('network', 'ls', '-q', '--filter', owned),
    ].every((ids) => ids === ''),
  );
  check((await appStatus('app')) === 404, 'la dirección sigue publicada');
  const kept = await api('GET', '/database-backups/orphans');
  const final = kept.find((copy) => copy.kind === 'final');
  check(final?.status === 'ok' && final.expiresAt !== null, 'no está la copia final');
});

step('cerrar sesión', async () => {
  await api('POST', '/auth/logout', {});
  check((await request('GET', '/api/projects')).status === 401, 'la sesión sigue valiendo');
});

// ── Ejecución ────────────────────────────────────────────────────────────────

function assertCleanMachine() {
  if (existsSync(ENV_FILE))
    throw new Error(`ya existe ${ENV_FILE}: no se toca una instalación real`);
  const existing = [
    ...lines(docker('ps', '-aq', '--filter', 'label=com.docker.compose.project=launchpad')),
    ...lines(docker('ps', '-aq', '--filter', 'label=launchpad.managed=true')),
    ...lines(
      docker('volume', 'ls', '-q', '--filter', 'label=com.docker.compose.project=launchpad'),
    ),
    ...lines(docker('volume', 'ls', '-q', '--filter', 'label=launchpad.managed=true')),
  ];
  if (existing.length > 0) throw new Error('ya hay un Launchpad en este Docker: no se toca');
}

const managed = ['--filter', 'label=launchpad.managed=true'];
const networks = () => lines(docker('network', 'ls', '-q', ...managed));
const images = () => lines(docker('images', '-q', '--filter', 'label=launchpad.project'));

// Solo lo que ha creado esta prueba: al empezar no había contenedores ni volúmenes con estas etiquetas, y las redes y
// las imágenes que hubiera (de un Launchpad de desarrollo, p. ej.) se apuntaron en `before`.
function uninstall() {
  const remove = (ids, ...command) => ids.length > 0 && docker(...command, ...ids);
  remove(lines(docker('ps', '-aq', ...managed)), 'rm', '-f', '-v');
  compose('down', '-v', '--remove-orphans');
  remove(lines(docker('volume', 'ls', '-q', ...managed)), 'volume', 'rm');
  const isNew = (id) => !before.has(id);
  remove(networks().filter(isNew), 'network', 'rm');
  remove([...new Set(images())].filter(isNew), 'rmi', '-f');
  rmSync(ENV_FILE);
}

assertCleanMachine();
const before = new Set([...networks(), ...images()]);
let failed = false;
for (const { name, fn } of steps) {
  const start = Date.now();
  try {
    await fn();
    console.log(`OK     ${name} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
  } catch (error) {
    failed = true;
    const logs = ['compose', '-f', 'docker-compose.prod.yml', 'logs', '--tail', '40'];
    const { stdout } = spawnSync('docker', [...logs, 'caddy', 'api', 'worker'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: environment,
    });
    console.log(`${stdout}\n${error.stderr ?? ''}\nFALLO  ${name}: ${error.message}`);
    break;
  }
}
if (!process.argv.includes('--conservar')) uninstall();
process.exit(failed ? 1 : 0);
