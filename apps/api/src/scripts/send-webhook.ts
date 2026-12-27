import { tr } from '@launchpad/shared';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { parseArgs } from 'node:util';
import { webhookSignature } from '../webhooks/signature';

// Simula una entrega de GitHub contra una instancia LOCAL de Launchpad (pruebas manuales, sin URL
// pública). Firma el cuerpo con HMAC-SHA256 exactamente como GitHub.
//
//   LP_WEBHOOK_SECRET=<secreto> pnpm --filter @launchpad/api webhook:send -- \
//     --url http://launchpad.localhost:8080/api/webhooks/github/<projectId> \
//     --repo usuario/portfolio --ref refs/heads/main [--event push|ping] [--delivery <guid>]
//
// El secreto se lee de la variable de entorno LP_WEBHOOK_SECRET (no como argumento: quedaría en el
// historial de la shell). Nunca se imprime.

const { values } = parseArgs({
  // pnpm deja pasar el separador `--`: se descarta.
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    url: { type: 'string' },
    repo: { type: 'string', default: 'usuario/portfolio' },
    ref: { type: 'string', default: 'refs/heads/main' },
    event: { type: 'string', default: 'push' },
    delivery: { type: 'string' },
    after: { type: 'string', default: '0d1a26e67d8f5eaf1f6ba5c57fc3c7d91ac0fd1c' },
  },
});

const secret = process.env.LP_WEBHOOK_SECRET;
if (!values.url || !secret) {
  console.error(
    'Uso: LP_WEBHOOK_SECRET=... webhook:send -- --url <payload url> [--repo owner/repo] [--ref refs/heads/main] [--event push|ping]',
  );
  process.exit(64);
}

const body =
  values.event === 'ping'
    ? JSON.stringify({
        zen: 'Keep it logically awesome.',
        hook_id: 1,
        hook: { type: 'Repository', events: ['push'] },
      })
    : JSON.stringify({
        ref: values.ref,
        before: '6113728f27ae82c7b1a177c8d03f9e96e0adf246',
        after: values.after,
        created: false,
        deleted: false,
        forced: false,
        commits: [],
        head_commit: {
          id: values.after,
          message: tr('Prueba manual de webhook', 'Manual webhook test'),
        },
        pusher: { name: 'manual' },
        repository: { full_name: values.repo },
      });

const delivery = values.delivery ?? randomUUID();
// *.localhost lo resuelven los navegadores pero no siempre el sistema (Windows): se conecta a 127.0.0.1
// y se envía la cabecera Host original (fetch no permite fijarla; por eso node:http).
const target = new URL(values.url);
const viaLoopback = target.hostname === 'localhost' || target.hostname.endsWith('.localhost');
const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
  const req = send(
    {
      host: viaLoopback ? '127.0.0.1' : target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      path: target.pathname + target.search,
      method: 'POST',
      headers: {
        host: target.host,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'user-agent': 'GitHub-Hookshot/launchpad-manual',
        'x-github-event': values.event!,
        'x-github-delivery': delivery,
        'x-hub-signature-256': webhookSignature.sign(body, secret),
      },
    },
    (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    },
  );
  req.on('error', reject);
  req.end(body);
});
console.log(`delivery=${delivery} event=${values.event} → HTTP ${result.status} ${result.body}`);
