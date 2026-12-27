import { tr } from '@launchpad/shared';
import { request } from 'node:http';
import { text } from 'node:stream/consumers';
import { KeyedLock } from './lock';

// Cliente mínimo de la Admin API de Caddy y las rutas de los proyectos.
//
// Reglas:
// - Solo se tocan rutas con @id "lp-project-<uuid>" (proyectos) o "lp-external-<uuid>" (rutas externas).
//   La ruta del panel y la de 404 vienen de la configuración base y no se modifican nunca.
// - Nunca se usa POST /load (reemplazaría la configuración entera). Se crea con PUT en el índice 0
//   de la lista de rutas, se cambia con PATCH /id/<id> y se borra con DELETE /id/<id>.
// - Caddy aplica cada cambio de forma atómica; las peticiones en curso terminan con la configuración
//   anterior (grace_period de la configuración base).

export const SERVER_NAME = 'lp';
const ROUTE_PREFIX = 'lp-project-';
const EXTERNAL_ROUTE_PREFIX = 'lp-external-';
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function projectRouteId(projectId: string): string {
  return `${ROUTE_PREFIX}${projectId}`;
}

// Id de proyecto de una ruta gestionada por Launchpad, o null si la ruta no es nuestra.
export function projectIdFromRouteId(id: unknown): string | null {
  if (typeof id !== 'string' || !id.startsWith(ROUTE_PREFIX)) return null;
  const projectId = id.slice(ROUTE_PREFIX.length);
  return UUID_REGEX.test(projectId) ? projectId : null;
}

export function externalRouteId(routeId: string): string {
  return `${EXTERNAL_ROUTE_PREFIX}${routeId}`;
}

// Id de la ruta externa (de la BD) de una ruta de Caddy, o null si no es una ruta externa nuestra.
export function externalIdFromRouteId(id: unknown): string | null {
  if (typeof id !== 'string' || !id.startsWith(EXTERNAL_ROUTE_PREFIX)) return null;
  const routeId = id.slice(EXTERNAL_ROUTE_PREFIX.length);
  return UUID_REGEX.test(routeId) ? routeId : null;
}

function isManagedRouteId(id: unknown): boolean {
  return projectIdFromRouteId(id) !== null || externalIdFromRouteId(id) !== null;
}

// Mismas cabeceras que la configuración base (infra/caddy/generate-templates.mjs): X-Forwarded-For
// = IP de quien conecta con Caddy, y fuera otras cabeceras de IP que el cliente podría falsear.
const PROXY_HEADERS = {
  request: {
    set: { 'X-Forwarded-For': ['{http.request.remote.host}'] },
    delete: ['X-Real-Ip', 'Forwarded', 'True-Client-Ip', 'Cf-Connecting-Ip'],
  },
};

export interface CaddyRoute {
  '@id': string;
  match: { host: string[] }[];
  handle: Record<string, unknown>[];
  terminal: true;
}

export function proxyRoute(projectId: string, host: string, upstream: string): CaddyRoute {
  return {
    '@id': projectRouteId(projectId),
    match: [{ host: [host] }],
    handle: [{ handler: 'reverse_proxy', upstreams: [{ dial: upstream }], headers: PROXY_HEADERS }],
    terminal: true,
  };
}

// Ruta externa: mismas cabeceras que las de los proyectos (X-Forwarded-For = IP del cliente, el destino
// puede fiarse de ella si confía en la IP fija de Caddy) y sin búfer (flush_interval -1): las respuestas
// en streaming (SSE) llegan al cliente al momento. Los WebSockets los pasa reverse_proxy solo.
export function externalProxyRoute(routeId: string, host: string, upstream: string): CaddyRoute {
  return {
    '@id': externalRouteId(routeId),
    match: [{ host: [host] }],
    handle: [
      {
        handler: 'reverse_proxy',
        upstreams: [{ dial: upstream }],
        headers: PROXY_HEADERS,
        flush_interval: -1,
      },
    ],
    terminal: true,
  };
}

const STOPPED_PAGE =
  tr(
    '<!doctype html><html lang="es"><head><meta charset="utf-8"><title>Aplicación detenida</title>',
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Application stopped</title>',
  ) +
  '<meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
  '<body style="font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem">' +
  tr(
    '<h1>Aplicación detenida</h1><p>Esta aplicación está parada en este momento. ',
    '<h1>Application stopped</h1><p>This application is currently stopped. ',
  ) +
  tr(
    'Vuelve a intentarlo más tarde.</p></body></html>',
    'Please try again later.</p></body></html>',
  );

export function stoppedRoute(projectId: string, host: string): CaddyRoute {
  return {
    '@id': projectRouteId(projectId),
    match: [{ host: [host] }],
    handle: [
      {
        handler: 'static_response',
        status_code: 503,
        headers: { 'Content-Type': ['text/html; charset=utf-8'], 'Retry-After': ['120'] },
        body: STOPPED_PAGE,
      },
    ],
    terminal: true,
  };
}

// Upstream de una ruta de proxy ("lp-app-<id>:3000"), o null si es la página de detenida.
export function routeUpstream(route: unknown): string | null {
  const handle = (route as { handle?: { handler?: string; upstreams?: { dial?: string }[] }[] })
    ?.handle?.[0];
  return handle?.handler === 'reverse_proxy' ? (handle.upstreams?.[0]?.dial ?? null) : null;
}

export class CaddyError extends Error {}

export interface CaddyClientOptions {
  adminUrl: string;
  // Cabecera Host (la dirección de escucha de la Admin API, que Caddy exige).
  hostHeader?: string;
  timeoutMs?: number;
}

export class CaddyClient {
  private readonly url: URL;
  private readonly hostHeader: string;
  private readonly timeoutMs: number;
  private readonly writes = new KeyedLock();

  constructor(options: CaddyClientOptions) {
    this.url = new URL(options.adminUrl);
    this.hostHeader = options.hostHeader ?? this.url.host;
    this.timeoutMs = options.timeoutMs ?? 5000;
  }

  private call(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; text: string }> {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const fail = (error: Error) =>
        reject(
          error instanceof CaddyError
            ? error
            : new CaddyError(
                tr(
                  `Admin API de Caddy no disponible: ${error.message}`,
                  `Caddy Admin API not available: ${error.message}`,
                ),
              ),
        );
      const req = request(
        {
          host: this.url.hostname,
          port: this.url.port || 80,
          method,
          path,
          timeout: this.timeoutMs,
          headers: {
            Host: this.hostHeader,
            ...(payload
              ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
              : {}),
          },
        },
        (res) => {
          // text() falla si la conexión se corta a la mitad (Caddy se reinicia justo entonces). Escuchando
          // solo 'end', la promesa no terminaría nunca y el worker se quedaría parado.
          text(res).then((body) => resolve({ status: res.statusCode ?? 0, text: body }), fail);
        },
      );
      req.on('timeout', () =>
        req.destroy(
          new CaddyError(
            tr(
              `Caddy no respondió en ${this.timeoutMs} ms`,
              `Caddy did not answer within ${this.timeoutMs} ms`,
            ),
          ),
        ),
      );
      req.on('error', fail);
      req.end(payload);
    });
  }

  private async expectOk(method: string, path: string, body?: unknown): Promise<string> {
    const { status, text } = await this.call(method, path, body);
    if (status < 200 || status >= 300) {
      throw new CaddyError(`Caddy ${method} ${path} → ${status}: ${text.slice(0, 300)}`);
    }
    return text;
  }

  async ping(): Promise<void> {
    await this.expectOk('GET', `/config/apps/http/servers/${SERVER_NAME}/listen`);
  }

  async getRoute(id: string): Promise<CaddyRoute | null> {
    const { status, text } = await this.call('GET', `/id/${encodeURIComponent(id)}`);
    // Caddy responde 404 si el @id no existe (versiones antiguas: 400/500 con "unknown object ID").
    if (status === 404 || (status >= 400 && text.includes('unknown object ID'))) return null;
    if (status < 200 || status >= 300)
      throw new CaddyError(`Caddy GET /id/${id} → ${status}: ${text.slice(0, 300)}`);
    return JSON.parse(text) as CaddyRoute;
  }

  async listRoutes(): Promise<unknown[]> {
    const text = await this.expectOk('GET', `/config/apps/http/servers/${SERVER_NAME}/routes`);
    return (JSON.parse(text) as unknown[] | null) ?? [];
  }

  // Escribir una ruta son dos peticiones: mirar si existe y después cambiarla. Van de una en una por ruta, porque
  // las que se pierden se reponen con un job en marcha (restoreMissingRoutes) y a la vez saldría duplicada.
  private async write<T>(id: string, fn: (exists: boolean) => Promise<T>): Promise<T> {
    if (!isManagedRouteId(id))
      throw new CaddyError(
        tr(
          `Id de ruta no gestionado por Launchpad: ${id}`,
          `Route id not managed by Launchpad: ${id}`,
        ),
      );
    return this.writes.run(id, async () => fn((await this.getRoute(id)) !== null));
  }

  // PUT en un índice de una lista = insertar en esa posición: antes de la ruta de 404.
  private insertRoute(route: CaddyRoute) {
    return this.expectOk('PUT', `/config/apps/http/servers/${SERVER_NAME}/routes/0`, route);
  }

  // Crea o reemplaza la ruta (idempotente).
  async upsertRoute(route: CaddyRoute): Promise<void> {
    const id = route['@id'];
    await this.write(id, (exists) =>
      exists
        ? this.expectOk('PATCH', `/id/${encodeURIComponent(id)}`, route)
        : this.insertRoute(route),
    );
  }

  // Solo si no está: la que haya es más nueva. Devuelve true si la ha puesto.
  async addMissingRoute(route: CaddyRoute): Promise<boolean> {
    return this.write(route['@id'], async (exists) => {
      if (!exists) await this.insertRoute(route);
      return !exists;
    });
  }

  // Borra la ruta si existe (idempotente). Devuelve true si había algo que borrar.
  async deleteRoute(id: string): Promise<boolean> {
    return this.write(id, async (exists) => {
      if (exists) await this.expectOk('DELETE', `/id/${encodeURIComponent(id)}`);
      return exists;
    });
  }
}
