// Genera las tres plantillas de configuración de Caddy (local, staging y production) a partir de
// las mismas piezas, para que solo difieran en lo que deben diferir: el TLS.
//
//   node infra/caddy/generate-templates.mjs           → reescribe templates/*.json
//   node infra/caddy/generate-templates.mjs --check   → falla si no están al día (lo usa un test)
//
// Los marcadores __X__ los sustituye entrypoint.sh al arrancar el contenedor.
import { readFileSync, writeFileSync } from 'node:fs';

const SERVER = 'lp';

// Cabeceras hacia las apps y la API: X-Forwarded-For se fija a la IP de quien conecta con Caddy.
// Así lo que mande el cliente en esa cabecera se descarta (no se puede falsear la IP). Caddy, sin
// trusted_proxies, ya reemplaza X-Forwarded-For/Proto/Host; aquí se deja explícito y además se
// eliminan otras cabeceras de IP que algunas apps leen.
const PROXY_HEADERS = {
  request: {
    set: { 'X-Forwarded-For': ['{http.request.remote.host}'] },
    delete: ['X-Real-Ip', 'Forwarded', 'True-Client-Ip', 'Cf-Connecting-Ip'],
  },
};

const html = (title, text) =>
  `<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${title}</title>` +
  `<meta name="viewport" content="width=device-width,initial-scale=1"></head>` +
  `<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem">` +
  `<h1>${title}</h1><p>${text}</p></body></html>`;

const panelRoute = {
  '@id': 'lp-panel',
  match: [{ host: ['launchpad.__BASE_DOMAIN__'] }],
  handle: [
    {
      handler: 'subroute',
      routes: [
        {
          match: [{ path: ['/api/*'] }],
          handle: [
            {
              handler: 'reverse_proxy',
              upstreams: [{ dial: '__PANEL_API__' }],
              headers: PROXY_HEADERS,
              // SSE de los logs: sin buffer.
              flush_interval: -1,
            },
          ],
        },
        {
          handle: [
            {
              handler: 'reverse_proxy',
              upstreams: [{ dial: '__PANEL_WEB__' }],
              headers: PROXY_HEADERS,
            },
          ],
        },
      ],
    },
  ],
  terminal: true,
};

// Cualquier host que no sea el panel ni un proyecto: 404. Nunca se emiten certificados bajo demanda.
const fallbackRoute = {
  '@id': 'lp-fallback',
  handle: [
    {
      handler: 'static_response',
      status_code: 404,
      headers: { 'Content-Type': ['text/html; charset=utf-8'] },
      body: html('No encontrado', 'No hay ninguna aplicación publicada en esta dirección.'),
    },
  ],
};

function config({ tls }) {
  const server = {
    // Las rutas de los proyectos las inserta el worker al principio de esta lista (Admin API).
    routes: [panelRoute, fallbackRoute],
  };
  if (tls) {
    // El puerto 443 no siempre está libre (Fase 8a: en la VM de Oracle ya lo usa otro servicio) —
    // configurable con LP_HTTPS_PORT (por defecto 443).
    server.listen = ['__HTTPS_LISTEN__'];
    // TLS en el servidor, con el certificado comodín que gestiona la app tls.
    server.tls_connection_policies = [{}];
    // Sin certificados por host (los cubre el comodín) y sin la redirección automática HTTP → HTTPS
    // en el puerto 80: DNS-01 no depende de él, los dominios de Launchpad suelen tener HSTS
    // precargado, y si el 443 no está libre, el 80 tampoco tiene por qué estarlo (puede ser de otro
    // servicio de la VM, como el que haya ahí).
    server.automatic_https = { disable_certificates: true, disable_redirects: true };
  } else {
    server.listen = [':80'];
    server.automatic_https = { disable: true };
  }

  const apps = {
    http: {
      // Al cambiar la configuración, las conexiones en curso tienen hasta 30 s para terminar.
      grace_period: '30s',
      servers: { [SERVER]: server },
    },
  };
  if (tls) {
    apps.tls = {
      certificates: { automate: ['*.__BASE_DOMAIN__'] },
      automation: {
        policies: [
          {
            subjects: ['*.__BASE_DOMAIN__'],
            issuers: [
              {
                module: 'acme',
                ca: tls.ca,
                email: '__ACME_EMAIL__',
                challenges: {
                  dns: {
                    // El token se lee de la variable de entorno al arrancar: nunca se escribe en disco.
                    provider: { name: 'cloudflare', api_token: '{env.CLOUDFLARE_API_TOKEN}' },
                    // Solo para localizar los nameservers autoritativos de la zona; la comprobación de
                    // que el TXT existe se hace contra ellos directamente.
                    resolvers: ['1.1.1.1', '1.0.0.1'],
                    // Cuánto espera Caddy a ver el TXT en los nameservers autoritativos antes de pedir la
                    // validación. El valor por defecto (2 min) se quedaba corto: medido el 2026-11-26, un
                    // TXT nuevo en example.com tardó ~119 s y ~206 s en aparecer en los nameservers autoritativos
                    // (.ns.cloudflare.com), y los intentos fallaban con "timed out waiting for record to
                    // fully propagate". Caddy sigue comprobando cada pocos segundos, así que un plazo
                    // mayor no retrasa nada cuando la propagación es rápida. Ver docs/deploy.md §2.
                    propagation_timeout: '10m',
                  },
                },
              },
            ],
          },
        ],
      },
    };
  }

  return {
    // La Admin API escucha solo en la IP de Caddy en la red de control (ver entrypoint.sh).
    admin: { listen: '__ADMIN_LISTEN__', origins: ['__ADMIN_LISTEN__'] },
    logging: { logs: { default: { level: 'INFO' } } },
    apps,
  };
}

const TEMPLATES = {
  local: config({ tls: null }),
  staging: config({ tls: { ca: 'https://acme-staging-v02.api.letsencrypt.org/directory' } }),
  production: config({ tls: { ca: 'https://acme-v02.api.letsencrypt.org/directory' } }),
};

const check = process.argv.includes('--check');
let stale = false;
for (const [mode, value] of Object.entries(TEMPLATES)) {
  const path = new URL(`./templates/${mode}.json`, import.meta.url);
  const content = `${JSON.stringify(value, null, 2)}\n`;
  if (!check) {
    writeFileSync(path, content);
    continue;
  }
  let current = '';
  try {
    current = readFileSync(path, 'utf8');
  } catch {
    // Si no existe, cuenta como desactualizada.
  }
  if (current !== content) {
    console.error(`templates/${mode}.json no está al día`);
    stale = true;
  }
}
if (stale) process.exit(1);
