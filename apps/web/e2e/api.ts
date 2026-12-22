import { test as base, expect, type Page, type Route } from '@playwright/test';
import type { ApiError } from '@launchpad/shared';

// API simulada. Cada prueba parte de una API que contesta bien a todo (ver e2e/data.ts) y cambia con
// `api.on(...)` solo lo que le interesa. Lo que nadie ha simulado se corta y hace fallar la prueba.

export interface Call {
  method: string;
  // Ruta sin /api, con la query: '/projects', '/alerts?projectId=...'
  path: string;
  body: unknown;
}

export interface Reply {
  status?: number;
  json?: unknown;
  // Cuerpo de un stream SSE (logs). Al acabarse el cuerpo, el navegador da la conexión por cortada.
  events?: string;
  // Sin respuesta hasta que se cumpla: para ver el panel «mientras tanto».
  after?: Promise<unknown>;
}

type Handler = Reply | ((call: Call) => Reply);

export function apiError(
  status: number,
  error: string,
  message: string,
  issues?: ApiError['issues'],
): Reply {
  return { status, json: { error, message, ...(issues ? { issues } : {}) } };
}

export function sse(...events: [event: string, data: string][]): Reply {
  return { events: events.map(([event, data]) => `event: ${event}\ndata: ${data}\n\n`).join('') };
}

// Una promesa que se cumple a mano: `const hold = gate()` … `hold.open()`.
export function gate(): Promise<void> & { open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => (open = resolve));
  return Object.assign(promise, { open: () => open() });
}

export class FakeApi {
  private readonly handlers = new Map<string, Handler>();
  private readonly received: Call[] = [];
  readonly unexpected: string[] = [];
  private online = true;
  // La API está caída o reiniciándose: contesta el proxy, con un 502 sin cuerpo JSON.
  down = false;

  constructor(private readonly page: Page) {}

  async install(): Promise<void> {
    await this.page.route('**/api/**', (route) => this.handle(route));
  }

  // endpoint: 'GET /projects'. Sustituye a lo que hubiera.
  on(endpoint: string, handler: Handler): this {
    this.handlers.set(endpoint, handler);
    return this;
  }

  // Peticiones que han LLEGADO a la API, como 'DELETE /projects/…'. Con filtro, solo las que empiezan así.
  sent(prefix = ''): string[] {
    return this.received.map((c) => `${c.method} ${c.path}`).filter((c) => c.startsWith(prefix));
  }

  lastBody(prefix: string): unknown {
    return this.received.findLast((c) => `${c.method} ${c.path}`.startsWith(prefix))?.body;
  }

  // Sin red: el navegador lo sabe (evento `offline`) y ninguna petición llega a la API.
  async setOnline(online: boolean): Promise<void> {
    this.online = online;
    await this.page.context().setOffline(!online);
  }

  // Como volver a la pestaña: el panel refresca lo que se está viendo.
  async refocus(): Promise<void> {
    await this.page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  }

  private async handle(route: Route): Promise<void> {
    if (!this.online) return route.abort('internetdisconnected');
    if (this.down) return route.fulfill({ status: 502, contentType: 'text/html', body: '' });
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/api/, '') + url.search;
    const isJson = request.headers()['content-type']?.includes('application/json');
    const call: Call = {
      method: request.method(),
      path,
      body: isJson ? request.postDataJSON() : request.postData(),
    };
    const handler = this.handlers.get(`${call.method} ${path}`);
    if (!handler) {
      this.unexpected.push(`${call.method} ${path}`);
      return route.abort();
    }
    this.received.push(call);
    const reply = typeof handler === 'function' ? handler(call) : handler;
    await reply.after;
    // La prueba puede haber terminado (o la página, navegado) con la petición aún retenida.
    await (
      reply.events !== undefined
        ? route.fulfill({ contentType: 'text/event-stream', body: reply.events })
        : reply.status === 204
          ? route.fulfill({ status: 204 })
          : route.fulfill({ status: reply.status ?? 200, json: reply.json ?? null })
    ).catch(() => {});
  }
}

export const test = base.extend<{ api: FakeApi }>({
  api: async ({ page }, provide) => {
    const api = new FakeApi(page);
    await api.install();
    await provide(api);
    expect(api.unexpected, 'peticiones que la prueba no ha simulado').toEqual([]);
  },
});

export { expect };
