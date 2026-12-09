import { request as httpRequest, type IncomingMessage } from 'node:http';

// Cliente SSE mínimo para los tests. `app.inject()` no sirve aquí porque espera a que la respuesta
// termine, y un stream SSE queda abierto: hace falta un servidor real y leer el cuerpo según llega.

export interface SseEvent {
  id?: string;
  event: string;
  data: string;
}

export interface SseClient {
  status: number;
  headers: IncomingMessage['headers'];
  events: SseEvent[];
  comments: string[];
  // Espera hasta que se cumpla la condición (o falla tras `timeoutMs`).
  waitFor(predicate: (client: SseClient) => boolean, timeoutMs?: number): Promise<void>;
  // Resuelve cuando el servidor cierra la conexión.
  ended: Promise<void>;
  close(): void;
}

export function openSse(url: string, headers: Record<string, string>): Promise<SseClient> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      url,
      { headers: { accept: 'text/event-stream', ...headers } },
      (res) => {
        let buffer = '';
        let ended = false;
        const listeners = new Set<() => void>();
        const notify = () => listeners.forEach((fn) => fn());

        const client: SseClient = {
          status: res.statusCode ?? 0,
          headers: res.headers,
          events: [],
          comments: [],
          ended: new Promise((done) =>
            res.on('close', () => {
              ended = true;
              notify();
              done();
            }),
          ),
          waitFor(predicate, timeoutMs = 5000) {
            return new Promise((done, fail) => {
              const check = () => {
                if (predicate(client)) {
                  cleanup();
                  done();
                } else if (ended) {
                  cleanup();
                  fail(new Error('El stream terminó sin cumplir la condición'));
                }
              };
              const timer = setTimeout(() => {
                cleanup();
                fail(new Error(`Timeout esperando el stream: ${JSON.stringify(client.events)}`));
              }, timeoutMs);
              const cleanup = () => {
                clearTimeout(timer);
                listeners.delete(check);
              };
              listeners.add(check);
              check();
            });
          },
          close: () => req.destroy(),
        };

        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buffer += chunk;
          let index;
          while ((index = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, index);
            buffer = buffer.slice(index + 2);
            const event: SseEvent = { event: 'message', data: '' };
            const data: string[] = [];
            let isComment = true;
            for (const line of block.split('\n')) {
              if (line.startsWith(':')) {
                client.comments.push(line.slice(1).trim());
                continue;
              }
              isComment = false;
              const sep = line.indexOf(': ');
              const field = sep === -1 ? line : line.slice(0, sep);
              const value = sep === -1 ? '' : line.slice(sep + 2);
              if (field === 'id') event.id = value;
              else if (field === 'event') event.event = value;
              else if (field === 'data') data.push(value);
            }
            if (!isComment) {
              event.data = data.join('\n');
              client.events.push(event);
            }
          }
          notify();
        });
        res.on('error', () => {});
        resolve(client);
      },
    );
    req.on('error', reject);
    req.end();
  });
}
