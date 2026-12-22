import { randomBytes, randomUUID } from 'node:crypto';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Project, WebhookSecretResponse } from '@launchpad/shared';
import type { DeployQueue } from '../src/deploy-queue';
import { webhookSignature } from '../src/webhooks/signature';
import {
  createTestContext,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';

// Cuerpos de webhook que no terminan de llegar. Cualquiera puede abrirlos (la firma no se puede comprobar hasta
// tener el cuerpo entero), así que no pueden llenar la memoria ni dejar fuera a GitHub. Con sockets de verdad:
// `inject` siempre entrega el cuerpo completo.

const MAX_IN_FLIGHT = 3;
const BODY_TIMEOUT_MS = 1500;

let ctx: TestContext;
let cookie: string;
let port: number;
// La cola se puede parar para simular una entrega que ya se recibió y se está procesando.
let queueGate: Promise<void> = Promise.resolve();
const queue: DeployQueue = {
  enqueue: () => queueGate,
  enqueueOperation: async () => {},
  enqueueCleanup: async () => {},
  enqueueDb: async () => {},
  enqueueAlertTest: async () => {},
  enqueueExternalRoutes: async () => {},
  close: async () => {},
};

const sockets: Socket[] = [];

beforeAll(async () => {
  ctx = await createTestContext({
    env: { LOGIN_RATE_LIMIT_MAX: '1000', MASTER_KEY: randomBytes(32).toString('base64') },
    deployQueue: queue,
    webhooks: { maxInFlight: MAX_IN_FLIGHT, bodyTimeoutMs: BODY_TIMEOUT_MS },
  });
  await ctx.app.listen({ host: '127.0.0.1', port: 0 });
  port = (ctx.app.server.address() as AddressInfo).port;
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await resetDb(ctx.db);
  await seedAdmin(ctx.db);
  cookie = await loginCookie(ctx.app);
});
afterEach(async () => {
  queueGate = Promise.resolve();
  for (const socket of sockets.splice(0)) socket.destroy();
  // Que el servidor vea los cierres antes del siguiente test.
  await new Promise((resolve) => setTimeout(resolve, 50));
});

// Envía las cabeceras y solo el principio del cuerpo. `closed`: lo recibido cuando el servidor corta.
function slowBody() {
  const socket = connect(port, '127.0.0.1');
  sockets.push(socket);
  let received = '';
  const state = { open: true };
  socket.on('data', (chunk) => (received += chunk.toString('utf8')));
  socket.on('error', () => {});
  const closed = new Promise<string>((resolve) =>
    socket.on('close', () => {
      state.open = false;
      resolve(received);
    }),
  );
  socket.write(
    [
      `POST /api/webhooks/github/${randomUUID()} HTTP/1.1`,
      'host: launchpad.test',
      'content-type: application/json',
      `content-length: ${1024 * 1024}`,
      '',
      '{"relleno":"',
    ].join('\r\n'),
  );
  return { closed, state };
}

async function slowBodies(count: number) {
  const bodies = [];
  // De una en una: el orden de llegada es el de la lista.
  for (let i = 0; i < count; i++) {
    bodies.push(slowBody());
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return bodies;
}

async function projectWithSecret() {
  const headers = { cookie, origin: WEB_ORIGIN };
  const proj = (
    await ctx.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers,
      payload: { name: 'app', repoUrl: 'https://github.com/usuario/app', subdomain: 'app' },
    })
  ).json<Project>();
  const { secret } = (
    await ctx.app.inject({
      method: 'POST',
      url: `/api/projects/${proj.id}/webhook-secret`,
      headers,
    })
  ).json<WebhookSecretResponse>();
  return { proj, secret };
}

function deliver(projectId: string, secret: string, event: 'ping' | 'push') {
  const body =
    event === 'ping'
      ? '{"zen":"x"}'
      : JSON.stringify({
          ref: 'refs/heads/main',
          after: 'a'.repeat(40),
          repository: { full_name: 'usuario/app' },
        });
  return fetch(`http://127.0.0.1:${port}/api/webhooks/github/${projectId}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-github-event': event,
      'x-github-delivery': randomUUID(),
      'x-hub-signature-256': webhookSignature.sign(body, secret),
    },
    body,
  });
}

describe('SEGURIDAD: cuerpos de webhook a medias', () => {
  it('con el cupo lleno se corta el más antiguo, así que una entrega de GitHub entra igual', async () => {
    const { proj, secret } = await projectWithSecret();
    const slow = await slowBodies(10);
    // Solo quedan abiertos los últimos: los demás se han cortado con un 503.
    const cut = await Promise.all(slow.slice(0, 10 - MAX_IN_FLIGHT).map((s) => s.closed));
    for (const response of cut) expect(response).toMatch(/^HTTP\/1\.1 503 /);
    expect(slow.map((s) => s.state.open)).toEqual([...Array(7).fill(false), true, true, true]);

    expect((await deliver(proj.id, secret, 'ping')).status).toBe(200);
  });

  it('un cuerpo que no llega entero a tiempo se corta con un 408', async () => {
    const started = Date.now();
    const [slow] = await slowBodies(1);
    expect(await slow!.closed).toMatch(/^HTTP\/1\.1 408 [^]*BODY_TIMEOUT/);
    expect(Date.now() - started).toBeGreaterThan(BODY_TIMEOUT_MS - 100);
  });

  it('una entrega ya recibida no se corta: ni por el cupo ni por el plazo del cuerpo', async () => {
    const { proj, secret } = await projectWithSecret();
    let release = () => {};
    queueGate = new Promise((resolve) => (release = resolve));
    const push = deliver(proj.id, secret, 'push');
    await new Promise((resolve) => setTimeout(resolve, 200));

    const slow = await slowBodies(MAX_IN_FLIGHT);
    expect(await slow[0]!.closed).toMatch(/^HTTP\/1\.1 503 /);
    await new Promise((resolve) => setTimeout(resolve, BODY_TIMEOUT_MS));
    release();
    expect((await push).status).toBe(202);
  });

  it('si todo el cupo se está procesando, la siguiente recibe un 503 sin leer su cuerpo', async () => {
    const tiny = await createTestContext({
      env: { LOGIN_RATE_LIMIT_MAX: '1000', MASTER_KEY: randomBytes(32).toString('base64') },
      deployQueue: queue,
      webhooks: { maxInFlight: 1 },
    });
    try {
      const headers = { cookie, origin: WEB_ORIGIN };
      const { id } = (
        await tiny.app.inject({
          method: 'POST',
          url: '/api/projects',
          headers,
          payload: { name: 'uno', repoUrl: 'https://github.com/usuario/app', subdomain: 'uno' },
        })
      ).json<Project>();
      const { secret } = (
        await tiny.app.inject({
          method: 'POST',
          url: `/api/projects/${id}/webhook-secret`,
          headers,
        })
      ).json<WebhookSecretResponse>();
      const send = () => {
        const payload = JSON.stringify({
          ref: 'refs/heads/main',
          after: 'a'.repeat(40),
          repository: { full_name: 'usuario/app' },
        });
        return tiny.app.inject({
          method: 'POST',
          url: `/api/webhooks/github/${id}`,
          headers: {
            'content-type': 'application/json',
            'x-github-event': 'push',
            'x-github-delivery': randomUUID(),
            'x-hub-signature-256': webhookSignature.sign(payload, secret),
          },
          payload,
        });
      };
      let release = () => {};
      queueGate = new Promise((resolve) => (release = resolve));
      const first = send();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect((await send()).statusCode).toBe(503);
      release();
      expect((await first).statusCode).toBe(202);
      // El hueco se libera al terminar.
      expect((await send()).statusCode).toBe(202);
    } finally {
      await tiny.close();
    }
  });
});
