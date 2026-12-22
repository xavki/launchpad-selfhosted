import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { alert, deployment, project, projectEnvVar, type DeploymentRow } from '@launchpad/db';
import { encrypt, envVarAad } from '@launchpad/shared/crypto';
import {
  appLogInterestKey,
  appLogStreamKey,
  metricsLastExitKey,
  metricsLatestKey,
  metricsSeriesKey,
} from '@launchpad/shared';
import type { MetricSample } from '@launchpad/shared';
import { Alerter } from '../src/alerts';
import { AppLogManager, injectedEnv, LineLimiter, splitTimestamp } from '../src/app-logs';
import { reconcileProject } from '../src/reconcile';
import { ContainerWatcher, RestartTracker } from '../src/container-watcher';
import { appContainerName } from '../src/docker-resources';
import type { CloneFn } from '../src/git';
import { handleJob } from '../src/jobs';
import { mapLimit, MetricsSampler } from '../src/metrics';
import { processDeployment } from '../src/pipeline';
import { stopProject } from '../src/runtime';
import { fixtureClone, insertEnvVar, nodeApp, TEST_KEYS } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Monitorización (Fase 6) con Docker y Caddy REALES. Discord se sustituye por un `fetch` falso que
// registra lo que se habría enviado (la validación de la URL se prueba aparte, en shared).

const ctx = createRuntimeContext();
const WEBHOOK = 'https://discord.com/api/webhooks/123/abcdefghijklmnopqrstuvwxyz0123';
const SECRET = `sk_live_${randomBytes(12).toString('hex')}`;
const logs: string[] = [];

interface Sent {
  url: string;
  body: { content: string; allowed_mentions: { parse: string[] } };
}

function fakeDiscord(mode: 'ok' | 'down' = 'ok') {
  const sent: Sent[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (mode === 'down') throw new TypeError(`fetch failed ${String(url)}`);
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) as Sent['body'] });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  return { sent, fetchImpl };
}

function alerter(
  fetchImpl: typeof fetch,
  webhookUrl: string | null = WEBHOOK,
  cooldownMs?: number,
) {
  return new Alerter({
    db: ctx.db,
    keys: TEST_KEYS,
    webhookUrl,
    panelUrl: 'https://launchpad.example.com',
    fetchImpl,
    log: (m) => logs.push(m),
    ...(cooldownMs !== undefined ? { cooldownMs } : {}),
  });
}

async function until(check: () => Promise<boolean> | boolean, timeoutMs = 60_000, stepMs = 500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('condición no cumplida a tiempo');
}

async function alertsOf(projectId: string) {
  return ctx.db.select().from(alert).where(eq(alert.projectId, projectId));
}

const failingClone: CloneFn = async (_url, _branch, _dest, onLine) => {
  onLine(`fatal: no se pudo clonar (${SECRET})`);
  return { code: 128, aborted: false };
};

beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());
beforeEach(async () => {
  logs.length = 0;
  await ctx.reset();
});

describe('alertas', () => {
  it('deploy fallido → una alerta a Discord, sin secretos, sin menciones y con enlace al deploy', async () => {
    const proj = await ctx.newProject({ subdomain: 'mon-fail' });
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    const discord = fakeDiscord();
    const dep = await ctx.newDeployment(proj.id);
    const status = await processDeployment(
      ctx.deps(failingClone, { alerter: alerter(discord.fetchImpl) }),
      dep.id,
    );
    expect(status).toBe('failed');
    expect(discord.sent).toHaveLength(1);
    const { body, url } = discord.sent[0]!;
    expect(url).toBe(WEBHOOK);
    expect(body.content).toContain('Deploy fallido');
    expect(body.content).toContain(proj.name);
    expect(body.content).toContain(`https://launchpad.example.com/deployments/${dep.id}`);
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(JSON.stringify(body)).not.toContain(SECRET);
    const [row] = await alertsOf(proj.id);
    expect(row).toMatchObject({ kind: 'deploy_failed', delivered: true, deploymentId: dep.id });
    expect(row?.message).not.toContain(SECRET);
  });

  it('el mensaje se oculta con las variables del proyecto aunque llegue con el valor', async () => {
    const proj = await ctx.newProject({ subdomain: 'mon-mask' });
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    const discord = fakeDiscord();
    await alerter(discord.fetchImpl).notify({
      projectId: proj.id,
      kind: 'container_down',
      message: `error con ${SECRET} @everyone`,
    });
    expect(discord.sent[0]!.body.content).toContain('[oculto:APP_SECRET]');
    expect(discord.sent[0]!.body.content).not.toContain(SECRET);
    expect(discord.sent[0]!.body.allowed_mentions.parse).toEqual([]);
  });

  it('espera mínima: el mismo tipo no se repite; otro tipo sí', async () => {
    const proj = await ctx.newProject({ subdomain: 'mon-cool' });
    const discord = fakeDiscord();
    const a = alerter(discord.fetchImpl);
    const results = await Promise.all([
      a.notify({ projectId: proj.id, kind: 'container_down', message: 'uno' }),
      a.notify({ projectId: proj.id, kind: 'container_down', message: 'dos' }),
    ]);
    expect(results.sort()).toEqual(['sent', 'suppressed']);
    expect(await a.notify({ projectId: proj.id, kind: 'restart_loop', message: 'bucle' })).toBe(
      'sent',
    );
    expect(discord.sent).toHaveLength(2);
  });

  it('proyecto silenciado: ni alerta ni envío', async () => {
    const proj = await ctx.newProject({ subdomain: 'mon-mute' });
    await ctx.db.update(project).set({ alertsEnabled: false }).where(eq(project.id, proj.id));
    const discord = fakeDiscord();
    expect(
      await alerter(discord.fetchImpl).notify({
        projectId: proj.id,
        kind: 'deploy_failed',
        message: 'x',
      }),
    ).toBe('disabled');
    expect(discord.sent).toEqual([]);
    expect(await alertsOf(proj.id)).toEqual([]);
  });

  it('Discord caído: el deploy no cambia y la alerta queda sin entregar, sin la URL en el error', async () => {
    const proj = await ctx.newProject({ subdomain: 'mon-down' });
    const dep = await ctx.newDeployment(proj.id);
    const status = await processDeployment(
      ctx.deps(failingClone, { alerter: alerter(fakeDiscord('down').fetchImpl) }),
      dep.id,
    );
    expect(status).toBe('failed');
    expect((await ctx.load(dep.id)).error).toMatch(/No se pudo clonar/);
    const [row] = await alertsOf(proj.id);
    expect(row).toMatchObject({ delivered: false, error: 'Error de red' });
    expect(JSON.stringify(row)).not.toContain('discord.com');
    expect(logs.join('\n')).not.toContain(WEBHOOK);
  });

  it('sin DISCORD_WEBHOOK_URL: se guarda en el historial y no se envía', async () => {
    const proj = await ctx.newProject({ subdomain: 'mon-nourl' });
    const discord = fakeDiscord();
    expect(
      await alerter(discord.fetchImpl, null).notify({
        projectId: proj.id,
        kind: 'deploy_failed',
        message: 'x',
      }),
    ).toBe('not-configured');
    expect(discord.sent).toEqual([]);
    expect((await alertsOf(proj.id))[0]?.error).toMatch(/sin configurar/);
  });

  it('el job alert-test envía una alerta de prueba', async () => {
    const discord = fakeDiscord();
    const result = await handleJob(
      ctx.deps(fixtureClone('static'), { alerter: alerter(discord.fetchImpl) }),
      { kind: 'alert-test' },
      () => {},
    );
    expect(result).toBe('alert-test: sent');
    expect(discord.sent[0]!.body.content).toContain('Alerta de prueba');
  });
});

describe('métricas', () => {
  it('mide una app real: RAM > 0 y ≤ límite, CPU ≥ 0, serie de 1 punto', async () => {
    const proj = await ctx.newProject({ subdomain: 'mon-metrics' });
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(nodeApp('ok')));
    expect(status).toBe('running');
    const sampler = new MetricsSampler({
      db: ctx.db,
      docker: ctx.docker,
      redis: ctx.redis,
      concurrency: 4,
    });
    expect(await sampler.sampleOnce()).toBe(1);
    const latest = JSON.parse((await ctx.redis.get(metricsLatestKey(proj.id)))!) as MetricSample;
    expect(latest.deploymentId).toBe(dep.id);
    expect(latest.memoryBytes).toBeGreaterThan(0);
    expect(latest.memoryBytes).toBeLessThanOrEqual(latest.memoryLimitBytes);
    expect(latest.memoryLimitBytes).toBe(256 * 1024 * 1024);
    expect(latest.cpuPercent).toBeGreaterThanOrEqual(0);
    expect(await ctx.redis.llen(metricsSeriesKey(proj.id))).toBe(1);
    expect(await ctx.redis.ttl(metricsLatestKey(proj.id))).toBeGreaterThan(0);
  });

  it('dos muestreos no se solapan y se lee en paralelo con el límite de concurrencia', async () => {
    // Diez proyectos, cada uno con su versión en marcha (la BD solo admite una por proyecto). Docker es
    // falso: cada `stats` tarda 150 ms y se cuenta cuántos hay a la vez.
    for (let i = 0; i < 10; i++) {
      const p = await ctx.newProject({ subdomain: `mon-conc-${i}` });
      await ctx.newDeployment(p.id, { status: 'running', containerName: 'x' });
    }
    const running = await ctx.db
      .select({ id: deployment.id, projectId: deployment.projectId })
      .from(deployment)
      .where(and(eq(deployment.status, 'running')));
    expect(running).toHaveLength(10);

    let inFlight = 0;
    let maxInFlight = 0;
    const fakeDocker = {
      getContainer: (name: string) => {
        const dep = running.find((r) => appContainerName(r.id) === name)!;
        return {
          inspect: async () => ({
            Name: `/${name}`,
            Config: {
              Labels: {
                'launchpad.managed': 'true',
                'launchpad.role': 'app',
                'launchpad.project': dep.projectId,
                'launchpad.deployment': dep.id,
              },
            },
            State: { Running: true },
            HostConfig: { Memory: 1 },
            RestartCount: 0,
          }),
          stats: async () => {
            inFlight++;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 150));
            inFlight--;
            return { memory_stats: { usage: 1, limit: 2 } };
          },
        };
      },
    } as unknown as ConstructorParameters<typeof MetricsSampler>[0]['docker'];
    const sampler = new MetricsSampler({
      db: ctx.db,
      docker: fakeDocker,
      redis: ctx.redis,
      concurrency: 3,
    });
    const started = Date.now();
    const [first, second] = await Promise.all([sampler.sampleOnce(), sampler.sampleOnce()]);
    const elapsed = Date.now() - started;
    expect([first, second]).toContain('skipped');
    expect([first, second]).toContain(10);
    expect(maxInFlight).toBe(3);
    // 10 contenedores a 150 ms con 3 a la vez ≈ 4 tandas (600 ms), no 1,5 s en serie.
    expect(elapsed).toBeLessThan(1400);
  });

  it('mapLimit respeta el límite y conserva el orden', async () => {
    let live = 0;
    let peak = 0;
    const out = await mapLimit([1, 2, 3, 4, 5, 6, 7], 2, async (n) => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 20));
      live--;
      return n * 10;
    });
    expect(peak).toBe(2);
    expect(out).toEqual([10, 20, 30, 40, 50, 60, 70]);
  });
});

describe('caídas detectadas con docker events', () => {
  let discord: ReturnType<typeof fakeDiscord>;
  let watcher: ContainerWatcher;
  const handled: { deploymentId: string; result: string }[] = [];

  async function startWatcher() {
    // Un solo vigilante a la vez, como en producción (el worker es un único proceso).
    watcher?.stop();
    discord = fakeDiscord();
    handled.length = 0;
    watcher = new ContainerWatcher({
      db: ctx.db,
      docker: ctx.docker,
      redis: ctx.redis,
      alerter: alerter(discord.fetchImpl),
      log: (m) => logs.push(m),
    });
    watcher.onHandled = (event, result) =>
      handled.push({
        deploymentId: event.Actor?.Attributes?.['launchpad.deployment'] ?? '',
        result,
      });
    await watcher.start();
  }
  afterAll(() => watcher?.stop());

  it('los contenedores que retira el worker (deploy, rollback, «Aplicar», parar) no generan container_down', async () => {
    await startWatcher();
    const proj = await ctx.newProject({ subdomain: 'mon-retire' });
    const deps = ctx.deps(undefined, {
      alerter: alerter(discord.fetchImpl),
      config: { drainSeconds: 0 },
    });
    const retiredFor = async (deploymentId: string) =>
      until(
        () =>
          handled.some(
            (h) => h.deploymentId === deploymentId && h.result === 'ignored:not-running',
          ),
        20_000,
      );

    // 1. Deploy: v2 retira a v1.
    const v1 = await ctx.deploy(proj.id, fixtureClone(nodeApp('v1')), {
      alerter: alerter(discord.fetchImpl),
      config: { drainSeconds: 0 },
    });
    const v2 = await ctx.deploy(proj.id, fixtureClone(nodeApp('v2')), {
      alerter: alerter(discord.fetchImpl),
      config: { drainSeconds: 0 },
    });
    expect([v1.status, v2.status]).toEqual(['running', 'running']);
    await retiredFor(v1.dep.id);

    // 2. Rollback a v1: retira a v2.
    const source = await ctx.load(v1.dep.id);
    const [rb] = await ctx.db
      .insert(deployment)
      .values({
        projectId: proj.id,
        trigger: 'rollback',
        sourceDeploymentId: source.id,
        branch: 'main',
        port: source.port,
        type: source.type,
        healthcheckPath: source.healthcheckPath,
        imageTag: source.imageTag,
      })
      .returning();
    expect(await processDeployment(deps, rb!.id)).toBe('running');
    await retiredFor(v2.dep.id);

    // 3. «Aplicar»: retira el contenedor del rollback.
    const current = (await ctx.load(rb!.id)) as DeploymentRow;
    const [ap] = await ctx.db
      .insert(deployment)
      .values({
        projectId: proj.id,
        trigger: 'env',
        sourceDeploymentId: current.id,
        branch: 'main',
        port: current.port,
        type: current.type,
        healthcheckPath: current.healthcheckPath,
        imageTag: current.imageTag,
      })
      .returning();
    expect(await processDeployment(deps, ap!.id)).toBe('running');
    await retiredFor(rb!.id);

    // 4. Parar desde el panel.
    expect(await stopProject(deps, proj.id)).toBe('stopped');
    await retiredFor(ap!.id);

    expect((await alertsOf(proj.id)).filter((a) => a.kind === 'container_down')).toEqual([]);
    expect(discord.sent).toEqual([]);
  });

  it('una app que se cae en bucle → una container_down y una restart_loop (espera mínima)', async () => {
    await startWatcher();
    const proj = await ctx.newProject({ subdomain: 'mon-loop' });
    const crashing = nodeApp(
      'vivo',
      'setTimeout(() => { console.log("me caigo"); process.exit(1); }, 6000);',
    );
    const { status } = await ctx.deploy(proj.id, fixtureClone(crashing));
    expect(status).toBe('running');
    await until(
      async () => (await alertsOf(proj.id)).some((a) => a.kind === 'restart_loop'),
      90_000,
      1000,
    );
    // Unos segundos más: siguen las caídas, pero la espera mínima impide más avisos.
    await new Promise((r) => setTimeout(r, 8000));
    const rows = await alertsOf(proj.id);
    expect(rows.filter((a) => a.kind === 'container_down')).toHaveLength(1);
    expect(rows.filter((a) => a.kind === 'restart_loop')).toHaveLength(1);
    expect(rows.find((a) => a.kind === 'container_down')?.message).toMatch(/terminó con código 1/);
    expect(discord.sent).toHaveLength(2);
  });

  it('muerte por falta de memoria: la alerta y el panel dicen «sin memoria, límite X MB»', async () => {
    await startWatcher();
    const proj = await ctx.newProject({ subdomain: 'mon-oom' });
    const hungry = nodeApp(
      'vivo',
      'setTimeout(() => { const a = []; setInterval(() => a.push(Buffer.alloc(8 * 1024 * 1024, 1)), 50); }, 5000);',
    );
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(hungry), {
      config: { limits: { cpus: 0.5, memoryMb: 96, pidsLimit: 256 } },
    });
    expect(status).toBe('running');
    await until(
      async () => (await alertsOf(proj.id)).some((a) => a.kind === 'container_down'),
      60_000,
      1000,
    );
    const down = (await alertsOf(proj.id)).find((a) => a.kind === 'container_down')!;
    expect(down.message).toContain('Sin memoria');
    expect(down.message).toContain('96 MB');
    const lastExit = JSON.parse((await ctx.redis.get(metricsLastExitKey(proj.id)))!);
    expect(lastExit).toMatchObject({ deploymentId: dep.id, oomKilled: true, memoryLimitMb: 96 });
    expect(discord.sent[0]!.body.content).toContain('Sin memoria');
  });

  it('una app cuyo healthcheck empieza a fallar → container_down «no responde a su healthcheck»', async () => {
    await startWatcher();
    const proj = await ctx.newProject({ subdomain: 'mon-unhealthy' });
    // Responde 200 los primeros 4 s (el deploy pasa el healthcheck) y después 500. Docker la marca
    // `unhealthy` tras 3 fallos seguidos (intervalo de 10 s); el proceso sigue vivo, así que no hay `die`.
    const flaky = {
      'package.json': JSON.stringify({
        name: 'flaky',
        private: true,
        scripts: { start: 'node server.js' },
      }),
      'server.js': [
        "const http = require('node:http');",
        'const started = Date.now();',
        'http.createServer((req, res) => {',
        '  res.statusCode = Date.now() - started < 4000 ? 200 : 500;',
        "  res.end('flaky');",
        '}).listen(Number(process.env.PORT));',
      ].join('\n'),
    };
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(flaky), {
      config: { healthTimeoutSeconds: 8 },
    });
    expect(status).toBe('running');
    await until(
      async () => (await alertsOf(proj.id)).some((a) => a.kind === 'container_down'),
      90_000,
      1000,
    );
    const down = (await alertsOf(proj.id)).find((a) => a.kind === 'container_down')!;
    expect(down.message).toMatch(/no responde a su healthcheck/);
    expect(down.deploymentId).toBe(dep.id);
    expect(handled.some((h) => h.deploymentId === dep.id && h.result === 'alert:unhealthy')).toBe(
      true,
    );
    const info = await ctx.docker.getContainer(appContainerName(dep.id)).inspect();
    expect(info.State.Health?.Status).toBe('unhealthy');
    expect(info.State.Running).toBe(true);
  });

  it('ignora contenedores con etiquetas de Launchpad pero otro nombre', async () => {
    await startWatcher();
    const proj = await ctx.newProject({ subdomain: 'mon-fake' });
    const dep = await ctx.newDeployment(proj.id, { status: 'running' });
    const result = await watcher.handle({
      Action: 'die',
      Actor: {
        Attributes: {
          // Todas las etiquetas copiadas (también el rol): solo el nombre lo delata.
          'launchpad.managed': 'true',
          'launchpad.role': 'app',
          'launchpad.project': proj.id,
          'launchpad.deployment': dep.id,
          name: 'impostor',
          exitCode: '1',
        },
      },
    });
    expect(result).toBe('ignored:name');
    expect(await alertsOf(proj.id)).toEqual([]);
  });
});

describe('logs de la app en vivo', () => {
  it('solo mientras alguien mira, con los valores de las variables ocultos', async () => {
    const proj = await ctx.newProject({ subdomain: 'mon-logs' });
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    // Cada línea lleva un contador: así se puede comprobar que no hay líneas repetidas.
    const chatty = nodeApp(
      'ok',
      'let n = 0; setInterval(() => console.log("linea " + n++ + " usando " + process.env.APP_SECRET), 300);',
    );
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(chatty));
    expect(status).toBe('running');
    const manager = new AppLogManager({
      db: ctx.db,
      docker: ctx.docker,
      redis: ctx.redis,
      keys: TEST_KEYS,
    });

    await manager.tick();
    expect(manager.active).toEqual([]);

    await ctx.redis.set(appLogInterestKey(dep.id), '1', 'EX', 30);
    await manager.tick();
    expect(manager.active).toEqual([dep.id]);
    await until(async () => (await ctx.redis.xlen(appLogStreamKey(dep.id))) >= 3, 15_000);
    const entries = await ctx.redis.xrange(appLogStreamKey(dep.id), '-', '+');
    const text = JSON.stringify(entries);
    expect(text).toContain('usando [oculto:APP_SECRET]');
    expect(text).not.toContain(SECRET);

    // Reabrir el seguimiento (como tras una reconexión): Docker repite las últimas líneas, pero no se
    // duplican en el stream.
    manager.stopAll();
    await manager.tick();
    expect(manager.active).toEqual([dep.id]);
    await new Promise((r) => setTimeout(r, 1500));
    const lines = (await ctx.redis.xrange(appLogStreamKey(dep.id), '-', '+')).map(
      ([, fields]) => fields[1],
    );
    // Solo las de la app (npm imprime también líneas vacías, que son distintas aunque se parezcan).
    const counted = lines.filter((l) => l?.startsWith('linea '));
    expect(counted.length).toBeGreaterThan(5);
    expect(new Set(counted).size).toBe(counted.length);

    await ctx.redis.del(appLogInterestKey(dep.id));
    await manager.tick();
    expect(manager.active).toEqual([]);
    const before = await ctx.redis.xlen(appLogStreamKey(dep.id));
    await new Promise((r) => setTimeout(r, 1500));
    expect(await ctx.redis.xlen(appLogStreamKey(dep.id))).toBe(before);
    manager.stopAll();
  });

  it('freno de volumen: como mucho N líneas por segundo y aviso de las omitidas', () => {
    const limiter = new LineLimiter(100);
    const out: string[] = [];
    for (let i = 0; i < 150; i++) out.push(...limiter.accept(`l${i}`, 1_000_000));
    expect(out).toHaveLength(100);
    expect(limiter.accept('siguiente', 1_001_000)).toEqual([
      '[50 líneas omitidas: la app escribió más de 100 por segundo]',
      'siguiente',
    ]);
  });
});

describe('detector de bucles de reinicios', () => {
  it('3 caídas en 10 min es un bucle; 2 no; las que salen de la ventana no cuentan', () => {
    const tracker = new RestartTracker({ count: 3, windowMs: 10 * 60_000 });
    expect(tracker.recordDie('d', 0)).toBe(false);
    expect(tracker.recordDie('d', 60_000)).toBe(false);
    expect(tracker.recordDie('d', 120_000)).toBe(true);
    // Otro contenedor no comparte cuenta.
    expect(tracker.recordDie('otro', 120_000)).toBe(false);
    // Muy separadas: nunca llegan a 3 dentro de la ventana.
    const spaced = new RestartTracker({ count: 3, windowMs: 10 * 60_000 });
    expect(spaced.recordDie('d', 0)).toBe(false);
    expect(spaced.recordDie('d', 11 * 60_000)).toBe(false);
    expect(spaced.recordDie('d', 22 * 60_000)).toBe(false);
  });

  it('con el RestartCount del muestreo: +3 dentro de la ventana es un bucle', () => {
    const tracker = new RestartTracker({ count: 3, windowMs: 10 * 60_000 });
    expect(tracker.recordRestartCount('d', 5, 0)).toBe(false);
    expect(tracker.recordRestartCount('d', 7, 60_000)).toBe(false);
    expect(tracker.recordRestartCount('d', 8, 120_000)).toBe(true);
  });
});

describe('correcciones de la prueba manual', () => {
  it('splitTimestamp normaliza las marcas de Docker a una clave comparable', () => {
    const a = splitTimestamp('2026-11-26T19:14:05.1Z hola');
    const b = splitTimestamp('2026-11-26T19:14:05.12Z adiós');
    expect(a).toEqual({ key: '2026-11-26T19:14:05.100000000', text: 'hola' });
    expect(b.key! > a.key!).toBe(true);
    expect(splitTimestamp('sin marca')).toEqual({ key: null, text: 'sin marca' });
  });

  it('un contenedor parado se refleja en la muestra (no sigue «sano») y no se siguen sus logs', async () => {
    const proj = await ctx.newProject({ subdomain: 'mon-stopped' });
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(nodeApp('ok')));
    expect(status).toBe('running');
    const sampler = new MetricsSampler({
      db: ctx.db,
      docker: ctx.docker,
      redis: ctx.redis,
      concurrency: 2,
    });
    await sampler.sampleOnce();
    expect(JSON.parse((await ctx.redis.get(metricsLatestKey(proj.id)))!).containerRunning).toBe(
      true,
    );
    // Una parada explícita: Docker no lo reinicia (unless-stopped).
    await ctx.docker.getContainer(appContainerName(dep.id)).kill();
    await sampler.sampleOnce();
    const latest = JSON.parse((await ctx.redis.get(metricsLatestKey(proj.id)))!) as MetricSample;
    expect(latest).toMatchObject({ containerRunning: false, health: 'none' });

    const manager = new AppLogManager({
      db: ctx.db,
      docker: ctx.docker,
      redis: ctx.redis,
      keys: TEST_KEYS,
    });
    await ctx.redis.set(appLogInterestKey(dep.id), '1', 'EX', 30);
    await manager.tick();
    expect(manager.active).toEqual([]);
  });

  it('si falta el contenedor de la versión en marcha, la reconciliación avisa (una vez)', async () => {
    const proj = await ctx.newProject({ subdomain: 'mon-missing' });
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(nodeApp('ok')));
    expect(status).toBe('running');
    await ctx.docker.getContainer(appContainerName(dep.id)).remove({ force: true });
    const discord = fakeDiscord();
    const deps = ctx.deps(undefined, { alerter: alerter(discord.fetchImpl) });
    const row = await ctx.loadProject(proj.id);
    await reconcileProject(deps, row, () => {});
    await reconcileProject(deps, row, () => {});
    const downs = (await alertsOf(proj.id)).filter((a) => a.kind === 'container_down');
    expect(downs).toHaveLength(1);
    // Lo que aconseja se puede hacer: mientras consta en marcha, «Arrancar» lo rechaza la API.
    expect(downs[0]?.message).toBe(
      'Falta el contenedor de la versión en marcha (¿se borró a mano?). Vuelve a desplegar, o para el proyecto y arráncalo.',
    );
  });
});

describe('logs en vivo tras cambiar una variable sin «Aplicar»', () => {
  it('se oculta el valor que tiene de verdad el contenedor (el antiguo) y también el nuevo', async () => {
    const proj = await ctx.newProject({ subdomain: 'mon-rotated' });
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    const app = nodeApp(
      'ok',
      'setInterval(() => console.log("usando " + process.env.APP_SECRET), 300);',
    );
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(app));
    expect(status).toBe('running');
    // Se cambia el secreto en la BD, pero la versión en marcha sigue con el antiguo.
    const NEW = `sk_live_nuevo_${randomBytes(8).toString('hex')}`;
    await ctx.db
      .update(projectEnvVar)
      .set({
        valueEnc: encrypt(TEST_KEYS.current, NEW, envVarAad(proj.id, 'runtime', 'APP_SECRET')),
      })
      .where(eq(projectEnvVar.projectId, proj.id));

    const manager = new AppLogManager({
      db: ctx.db,
      docker: ctx.docker,
      redis: ctx.redis,
      keys: TEST_KEYS,
    });
    await ctx.redis.set(appLogInterestKey(dep.id), '1', 'EX', 30);
    await manager.tick();
    await until(async () => (await ctx.redis.xlen(appLogStreamKey(dep.id))) >= 3, 15_000);
    const text = JSON.stringify(await ctx.redis.xrange(appLogStreamKey(dep.id), '-', '+'));
    manager.stopAll();
    expect(text).toContain('usando [oculto:APP_SECRET]');
    expect(text.includes(SECRET), 'el valor antiguo (activo en el contenedor) aparece').toBe(false);
    expect(text.includes(NEW), 'el valor nuevo aparece').toBe(false);
  });

  it('injectedEnv: lo que inyectó Launchpad, sin lo de la imagen ni PORT', async () => {
    const fakeDocker = {
      getImage: () => ({
        inspect: async () => ({ Config: { Env: ['PATH=/usr/bin', 'NODE_VERSION=24'] } }),
      }),
    } as unknown as Parameters<typeof injectedEnv>[0];
    const env = await injectedEnv(fakeDocker, {
      Image: 'sha256:x',
      Config: {
        Env: ['PATH=/usr/bin', 'NODE_VERSION=24', 'PORT=3000', 'APP_SECRET=a=b=c', 'OTRA=1'],
      },
    });
    expect(env).toEqual([
      { name: 'APP_SECRET', value: 'a=b=c' },
      { name: 'OTRA', value: '1' },
    ]);
  });
});
