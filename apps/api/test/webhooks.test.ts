import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { Queue } from 'bullmq';
import { eq, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { deployment, managedDatabase, project, webhookDelivery } from '@launchpad/db';
import {
  BUILD_QUEUE,
  type JobData,
  type Project,
  type WebhookInfo,
  type WebhookSecretResponse,
} from '@launchpad/shared';
import { webhookSignature } from '../src/webhooks/signature';
import {
  createTestContext,
  createTestRedis,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';

// Webhooks de GitHub con peticiones firmadas de verdad (HMAC sobre los bytes exactos), Postgres y la
// cola real. Los payloads siguen la estructura documentada por GitHub para `push` y `ping`.

const MASTER_KEY = randomBytes(32).toString('base64');
const PUSH = readFileSync(new URL('./fixtures/github-push.json', import.meta.url), 'utf8');
const PING = readFileSync(new URL('./fixtures/github-ping.json', import.meta.url), 'utf8');

let ctx: TestContext;
let redis: Redis;
let queue: Queue<JobData>;
let cookie: string;
const logLines: string[] = [];

function contextEnv(extra: Record<string, string> = {}) {
  return {
    LOGIN_RATE_LIMIT_MAX: '1000',
    MASTER_KEY,
    WEBHOOK_PROJECT_LIMIT_PER_MIN: '1000',
    WEBHOOK_INVALID_IP_LIMIT_PER_MIN: '1000',
    ...extra,
  };
}

beforeAll(async () => {
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      logLines.push(chunk.toString('utf8'));
      done();
    },
  });
  ctx = await createTestContext({ env: contextEnv(), logger: { stream } });
  redis = createTestRedis();
  queue = new Queue<JobData>(BUILD_QUEUE, { connection: redis });
});
afterAll(async () => {
  await queue.close();
  redis.disconnect();
  await ctx.close();
});
beforeEach(async () => {
  await resetDb(ctx.db);
  await redis.flushdb();
  await seedAdmin(ctx.db);
  cookie = await loginCookie(ctx.app);
});
afterEach(() => vi.restoreAllMocks());

async function createProject(app = ctx, payload: Record<string, unknown> = {}) {
  const c = app === ctx ? cookie : await loginCookie(app.app);
  const res = await app.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie: c, origin: WEB_ORIGIN },
    payload: {
      name: 'app',
      repoUrl: 'https://github.com/usuario/app',
      subdomain: 'app',
      ...payload,
    },
  });
  expect(res.statusCode).toBe(201);
  const proj = res.json<Project>();
  const secretRes = await app.app.inject({
    method: 'POST',
    url: `/api/projects/${proj.id}/webhook-secret`,
    headers: { cookie: c, origin: WEB_ORIGIN },
  });
  expect(secretRes.statusCode).toBe(200);
  return { proj, secret: secretRes.json<WebhookSecretResponse>().secret };
}

interface SendOptions {
  event?: string;
  body?: string;
  secret?: string;
  signature?: string;
  delivery?: string;
  contentType?: string;
  ip?: string;
}

function send(projectId: string, o: SendOptions = {}, app = ctx) {
  const body = o.body ?? PUSH;
  return app.app.inject({
    method: 'POST',
    url: `/api/webhooks/github/${projectId}`,
    remoteAddress: o.ip ?? '140.82.112.1',
    headers: {
      'content-type': o.contentType ?? 'application/json',
      'user-agent': 'GitHub-Hookshot/abc123',
      'x-github-event': o.event ?? 'push',
      'x-github-delivery': o.delivery ?? randomUUID(),
      'x-hub-signature-256': o.signature ?? webhookSignature.sign(body, o.secret ?? 'x'),
    },
    payload: body,
  });
}

const pushWith = (changes: Record<string, unknown>) =>
  JSON.stringify({ ...JSON.parse(PUSH), ...changes });

async function deployments(projectId: string) {
  return ctx.db.select().from(deployment).where(eq(deployment.projectId, projectId));
}
async function delivery(id: string) {
  const [row] = await ctx.db.select().from(webhookDelivery).where(eq(webhookDelivery.id, id));
  return row;
}
async function jobs() {
  return (await queue.getJobs(['waiting', 'delayed', 'prioritized'])).map((job) => job.data);
}

describe('entregas válidas', () => {
  it('ping: 200, webhook verificado y entrega registrada (sin cookie ni Origin: el CSRF no la bloquea)', async () => {
    const { proj, secret } = await createProject();
    const id = randomUUID();
    const res = await send(proj.id, { event: 'ping', body: PING, secret, delivery: id });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ping' });
    expect((await delivery(id))?.outcome).toBe('ping');
    const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(row!.webhookVerifiedAt).not.toBeNull();
  });

  it('push a la rama: deploy `webhook` encolado con el SHA anunciado y la ruta del healthcheck', async () => {
    const { proj, secret } = await createProject(ctx, { healthcheckPath: '/salud' });
    const id = randomUUID();
    const res = await send(proj.id, { secret, delivery: id });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ status: 'queued' });
    const [dep] = await deployments(proj.id);
    expect(dep).toMatchObject({
      trigger: 'webhook',
      status: 'queued',
      webhookAfterSha: '0d1a26e67d8f5eaf1f6ba5c57fc3c7d91ac0fd1c',
      healthcheckPath: '/salud',
      branch: 'main',
    });
    expect(await jobs()).toEqual([{ kind: 'deploy', deploymentId: dep!.id }]);
    expect(await delivery(id)).toMatchObject({
      outcome: 'queued',
      deploymentId: dep!.id,
      ref: 'refs/heads/main',
    });
  });

  it('REPETICIÓN: el mismo GUID (como un reenvío de GitHub) no dispara otro deploy', async () => {
    const { proj, secret } = await createProject();
    const id = randomUUID();
    expect((await send(proj.id, { secret, delivery: id })).statusCode).toBe(202);
    const again = await send(proj.id, { secret, delivery: id });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ status: 'duplicate' });
    expect(await deployments(proj.id)).toHaveLength(1);
    expect(await jobs()).toHaveLength(1);
  });

  it('con la cola caída: 503, y el reenvío del mismo GUID sí despliega', async () => {
    const { proj, secret } = await createProject();
    const id = randomUUID();
    vi.spyOn(ctx.app.deployQueue, 'enqueue').mockRejectedValueOnce(new Error('Redis caído'));
    const failed = await send(proj.id, { secret, delivery: id });
    expect(failed.statusCode).toBe(503);
    expect(await delivery(id)).toMatchObject({ outcome: 'queue_unavailable' });

    const again = await send(proj.id, { secret, delivery: id });
    expect(again.json()).toEqual({ status: 'queued' });
    expect((await deployments(proj.id)).map((d) => d.status).sort()).toEqual(['failed', 'queued']);
    expect(await jobs()).toHaveLength(1);
    // Ya procesada: a partir de aquí, duplicada.
    expect((await send(proj.id, { secret, delivery: id })).json()).toEqual({ status: 'duplicate' });
  });

  it('una entrega que se quedó a medias (murió la API) se puede reenviar; una que está en curso, no', async () => {
    const { proj, secret } = await createProject();
    const [cut, ongoing] = [randomUUID(), randomUUID()];
    await ctx.db.insert(webhookDelivery).values([
      {
        id: cut,
        projectId: proj.id,
        event: 'push',
        receivedAt: new Date(Date.now() - 2 * 60_000),
      },
      { id: ongoing, projectId: proj.id, event: 'push' },
    ]);
    expect((await send(proj.id, { secret, delivery: ongoing })).json()).toEqual({
      status: 'duplicate',
    });
    expect((await send(proj.id, { secret, delivery: cut })).json()).toEqual({ status: 'queued' });
  });

  it.each(['restore', 'import'] as const)(
    'push durante «%s» de la BD: se queda pendiente en vez de desplegar',
    async (operation) => {
      const { proj, secret } = await createProject();
      await ctx.db.insert(managedDatabase).values({
        projectId: proj.id,
        status: 'ready',
        operation,
        image: 'postgres:17',
        appPasswordEnc: 'x',
        cpus: 0.5,
        memoryMb: 512,
      });
      const res = await send(proj.id, { secret });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ status: 'coalesced' });
      expect(await deployments(proj.id)).toEqual([]);
      const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
      expect(row!.redeployRequested).toBe(true);
    },
  );

  it('push durante otro deploy: se agrupa (un solo aviso pendiente, ningún deploy más ahora)', async () => {
    const { proj, secret } = await createProject();
    expect((await send(proj.id, { secret })).statusCode).toBe(202);
    // Repetición con OTRO GUID (cabecera no firmada) o un push nuevo: se agrupa.
    for (let i = 0; i < 3; i++) {
      const res = await send(proj.id, { secret });
      expect(res.json()).toEqual({ status: 'coalesced' });
    }
    expect(await deployments(proj.id)).toHaveLength(1);
    const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(row!.redeployRequested).toBe(true);
  });
});

describe('pushes que NO despliegan', () => {
  it.each([
    ['otra rama', { ref: 'refs/heads/develop' }, 'ignored_ref'],
    ['un tag con el nombre de la rama', { ref: 'refs/tags/main' }, 'ignored_ref'],
    ['borrado de la rama', { deleted: true, after: '0'.repeat(40) }, 'ignored_deleted'],
    ['SHA a ceros', { after: '0'.repeat(40) }, 'ignored_deleted'],
    ['otro repositorio', { repository: { full_name: 'otro/app' } }, 'repo_mismatch'],
  ])('%s → 202 %s, sin deploy', async (_caso, changes, outcome) => {
    const { proj, secret } = await createProject();
    const id = randomUUID();
    const res = await send(proj.id, { secret, delivery: id, body: pushWith(changes) });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({ status: outcome });
    expect(await deployments(proj.id)).toHaveLength(0);
    expect((await delivery(id))?.outcome).toBe(outcome);
  });

  it('repositorio con otras mayúsculas o .git en la URL del proyecto: sí coincide', async () => {
    const { proj, secret } = await createProject(ctx, {
      repoUrl: 'https://github.com/Usuario/App.git',
    });
    expect((await send(proj.id, { secret })).json()).toEqual({ status: 'queued' });
  });

  it('deploy automático desactivado → auto_deploy_off', async () => {
    const { proj, secret } = await createProject();
    await ctx.db.update(project).set({ autoDeploy: false }).where(eq(project.id, proj.id));
    expect((await send(proj.id, { secret })).json()).toEqual({ status: 'auto_deploy_off' });
    expect(await deployments(proj.id)).toHaveLength(0);
  });

  it('proyecto parado a mano → project_stopped (se respeta)', async () => {
    const { proj, secret } = await createProject();
    await ctx.db
      .insert(deployment)
      .values({ projectId: proj.id, branch: 'main', port: 3000, status: 'stopped' });
    expect((await send(proj.id, { secret })).json()).toEqual({ status: 'project_stopped' });
  });

  it('otro evento → 202 ignored_event; JSON inválido con firma válida → 400 invalid_payload', async () => {
    const { proj, secret } = await createProject();
    expect((await send(proj.id, { secret, event: 'issues', body: '{}' })).json()).toEqual({
      status: 'ignored_event',
    });
    const bad = await send(proj.id, { secret, body: '{"ref": "refs/heads/main"' });
    expect(bad.statusCode).toBe(400);
    expect((await send(proj.id, { secret, body: '{"ref":"refs/heads/main"}' })).statusCode).toBe(
      400,
    );
  });

  it('form-urlencoded con firma válida → 415 con instrucciones', async () => {
    const { proj, secret } = await createProject();
    const body = `payload=${encodeURIComponent(PUSH)}`;
    const res = await send(proj.id, {
      secret,
      body,
      contentType: 'application/x-www-form-urlencoded',
    });
    expect(res.statusCode).toBe(415);
    expect(res.json().message).toMatch(/application\/json/);
  });

  it('cuerpo de más de 5 MB → 413', async () => {
    const { proj, secret } = await createProject();
    const body = JSON.stringify({ ...JSON.parse(PUSH), relleno: 'x'.repeat(5 * 1024 * 1024) });
    expect((await send(proj.id, { secret, body })).statusCode).toBe(413);
  });

  it('faltan las cabeceras de GitHub (GUID inválido) con firma válida → 400', async () => {
    const { proj, secret } = await createProject();
    expect((await send(proj.id, { secret, delivery: 'no-es-un-guid' })).statusCode).toBe(400);
  });
});

describe('SEGURIDAD: firma y existencia del proyecto', () => {
  it('firma inválida, proyecto inexistente, id mal formado y proyecto sin webhook: misma respuesta 401', async () => {
    const { proj, secret } = await createProject();
    const noWebhook = await ctx.app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: { cookie, origin: WEB_ORIGIN },
      payload: { name: 'sin', repoUrl: 'https://github.com/usuario/sin', subdomain: 'sin' },
    });
    const cases = [
      await send(proj.id, { secret: 'secreto-equivocado' }),
      await send(proj.id, { signature: '' }),
      await send(proj.id, {
        secret,
        body: `${PUSH} `,
        signature: webhookSignature.sign(PUSH, secret),
      }),
      await send(randomUUID(), { secret }),
      await send('no-es-un-uuid', { secret }),
      await send(noWebhook.json<Project>().id, { secret }),
    ];
    for (const res of cases) {
      expect(res.statusCode).toBe(401);
      expect(res.body).toBe('{"error":"UNAUTHORIZED","message":"Firma no válida"}');
    }
    expect(await deployments(proj.id)).toHaveLength(0);
    const [{ count }] = (await ctx.db.execute(
      sql`SELECT count(*)::int AS count FROM webhook_delivery`,
    )) as unknown as [{ count: number }];
    expect(count).toBe(0);
  });

  it('MISMO TIEMPO: con proyecto inexistente o sin webhook también se calcula el HMAC (secreto ficticio)', async () => {
    const spy = vi.spyOn(webhookSignature, 'verify');
    await send(randomUUID());
    await send('no-es-un-uuid');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(
      spy.mock.calls.every(([, , secret]) => typeof secret === 'string' && secret.length === 64),
    ).toBe(true);
  });

  it('evidencia de tiempos: proyecto inexistente vs firma inválida (medianas de 200, intercaladas)', async () => {
    const { proj } = await createProject();
    const ghost = randomUUID();
    const unknownTimes: number[] = [];
    const badSigTimes: number[] = [];
    const time = async (fn: () => Promise<unknown>) => {
      const t = process.hrtime.bigint();
      await fn();
      return Number(process.hrtime.bigint() - t) / 1e6;
    };
    // Intercaladas para que cualquier deriva (caché, GC, carga del equipo) afecte por igual a las dos.
    for (let i = 0; i < 200; i++) {
      unknownTimes.push(await time(() => send(ghost, { secret: 'x' })));
      badSigTimes.push(await time(() => send(proj.id, { secret: 'x' })));
    }
    const median = (values: number[]) =>
      values.sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
    const unknown = median(unknownTimes);
    const badSig = median(badSigTimes);
    console.log(
      `[evidencia] mediana proyecto inexistente=${unknown.toFixed(3)} ms, firma inválida=${badSig.toFixed(3)} ms`,
    );
    // Holgado: la garantía dura es el test del HMAC ficticio; esto es evidencia del mismo orden de magnitud.
    expect(unknown / badSig).toBeGreaterThan(0.5);
    expect(unknown / badSig).toBeLessThan(2);
  });
});

describe('SEGURIDAD: límites de peticiones', () => {
  let limited: TestContext;
  beforeAll(async () => {
    limited = await createTestContext({
      env: contextEnv({
        WEBHOOK_PROJECT_LIMIT_PER_MIN: '3',
        WEBHOOK_INVALID_IP_LIMIT_PER_MIN: '3',
      }),
    });
  });
  afterAll(() => limited.close());

  it('muchas peticiones mal firmadas (misma IP y otras) no impiden que pase una bien firmada', async () => {
    const { proj, secret } = await createProject(limited);
    const attacker = '203.0.113.66';
    const codes: number[] = [];
    for (let i = 0; i < 20; i++)
      codes.push((await send(proj.id, { secret: 'mal', ip: attacker }, limited)).statusCode);
    expect(codes.slice(0, 3)).toEqual([401, 401, 401]);
    expect(codes.slice(3).every((c) => c === 429)).toBe(true);
    // Una entrega legítima: desde otra IP y desde la MISMA IP del atacante (GitHub comparte IPs).
    expect((await send(proj.id, { secret, event: 'ping', body: PING }, limited)).statusCode).toBe(
      200,
    );
    expect(
      (await send(proj.id, { secret, event: 'ping', body: PING, ip: attacker }, limited))
        .statusCode,
    ).toBe(200);
    console.log(
      `[evidencia] 20 mal firmadas: ${codes.filter((c) => c === 401).length}×401, ${codes.filter((c) => c === 429).length}×429; luego 2 bien firmadas → 200`,
    );
  });

  it('el límite del proyecto (3/min aquí) solo cuenta las peticiones con firma válida', async () => {
    const { proj, secret } = await createProject(limited, {
      name: 'app2',
      subdomain: 'app2',
      repoUrl: 'https://github.com/usuario/app2',
    });
    for (let i = 0; i < 10; i++)
      await send(proj.id, { secret: 'mal', ip: `198.51.100.${i}` }, limited);
    const valid: number[] = [];
    for (let i = 0; i < 4; i++)
      valid.push((await send(proj.id, { secret, event: 'ping', body: PING }, limited)).statusCode);
    expect(valid).toEqual([200, 200, 200, 429]);
  });
});

describe('gestión del secreto', () => {
  it('se muestra una sola vez; nunca sale en el proyecto ni en el estado del webhook; rotarlo invalida el anterior', async () => {
    const { proj, secret } = await createProject();
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const projectRes = await ctx.app.inject({
      method: 'GET',
      url: `/api/projects/${proj.id}`,
      headers: { cookie },
    });
    const info = await ctx.app.inject({
      method: 'GET',
      url: `/api/projects/${proj.id}/webhook`,
      headers: { cookie },
    });
    for (const res of [projectRes, info]) {
      expect(res.body).not.toContain(secret);
      expect(res.body).not.toContain('webhookSecretEnc');
      expect(res.body).not.toMatch(/v1:[\w-]+:/);
    }
    expect(projectRes.json<Project>()).toMatchObject({ webhookConfigured: true, autoDeploy: true });
    expect(info.json<WebhookInfo>()).toMatchObject({
      configured: true,
      url: `${WEB_ORIGIN}/api/webhooks/github/${proj.id}`,
    });

    const rotated = await ctx.app.inject({
      method: 'POST',
      url: `/api/projects/${proj.id}/webhook-secret`,
      headers: { cookie, origin: WEB_ORIGIN },
    });
    const newSecret = rotated.json<WebhookSecretResponse>().secret;
    expect(newSecret).not.toBe(secret);
    expect((await send(proj.id, { secret, event: 'ping', body: PING })).statusCode).toBe(401);
    expect((await send(proj.id, { secret: newSecret, event: 'ping', body: PING })).statusCode).toBe(
      200,
    );

    const del = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/projects/${proj.id}/webhook-secret`,
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(del.statusCode).toBe(204);
    expect((await send(proj.id, { secret: newSecret, event: 'ping', body: PING })).statusCode).toBe(
      401,
    );
  });

  it('SEGURIDAD: el secreto no aparece en los logs de la API', async () => {
    logLines.length = 0;
    const { proj, secret } = await createProject();
    await send(proj.id, { secret });
    await send(proj.id, { secret: 'mal' });
    await send(proj.id, { secret, event: 'ping', body: PING });
    const text = logLines.join('');
    expect(text.length).toBeGreaterThan(0);
    expect(text).not.toContain(secret);
    expect(text).not.toContain(webhookSignature.sign(PUSH, secret));
  });

  it('sin MASTER_KEY no se pueden configurar webhooks (503) y todas las entregas son 401', async () => {
    const noKey = await createTestContext({ env: { LOGIN_RATE_LIMIT_MAX: '1000' } });
    try {
      const c = await loginCookie(noKey.app);
      const p = await noKey.app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { cookie: c, origin: WEB_ORIGIN },
        payload: { name: 'nokey', repoUrl: 'https://github.com/usuario/nokey', subdomain: 'nokey' },
      });
      const id = p.json<Project>().id;
      const res = await noKey.app.inject({
        method: 'POST',
        url: `/api/projects/${id}/webhook-secret`,
        headers: { cookie: c, origin: WEB_ORIGIN },
      });
      expect(res.statusCode).toBe(503);
      expect((await send(id, {}, noKey)).statusCode).toBe(401);
    } finally {
      await noKey.close();
    }
  });

  it('las entregas de más de 30 días se borran', async () => {
    const { proj, secret } = await createProject();
    const old = randomUUID();
    await ctx.db.insert(webhookDelivery).values({
      id: old,
      projectId: proj.id,
      event: 'push',
      outcome: 'queued',
      receivedAt: new Date(Date.now() - 31 * 24 * 3600 * 1000),
    });
    await send(proj.id, { secret, event: 'ping', body: PING });
    expect(await delivery(old)).toBeUndefined();
  });
});

describe('deploy automático', () => {
  it('desactivarlo descarta un push pendiente', async () => {
    const { proj } = await createProject();
    await ctx.db.update(project).set({ redeployRequested: true }).where(eq(project.id, proj.id));
    const res = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${proj.id}`,
      headers: { cookie, origin: WEB_ORIGIN },
      payload: { autoDeploy: false },
    });
    expect(res.json<Project>()).toMatchObject({ autoDeploy: false, redeployRequested: false });
  });
});
