import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { serviceLogOptIn } from '@launchpad/db';
import {
  HOST_INFO_KEY,
  logsRequireOptIn,
  serviceLogInterestKey,
  serviceLogStreamKey,
  SERVICES_SNAPSHOT_KEY,
  type HostInfo,
  type ServiceInfo,
} from '@launchpad/shared';
import { appContainerName } from '../src/docker-resources';
import { ServiceLogManager } from '../src/service-logs';
import {
  classify,
  DiskSampler,
  ServicesSampler,
  toServiceInfo,
  type InspectLike,
} from '../src/services';
import { fixtureClone, nodeApp } from './helpers';
import { createRuntimeContext } from './runtime-context';

// «Servicios del servidor» (Fase 6b). Lo esencial: de un contenedor AJENO solo sale la lista blanca.

const ctx = createRuntimeContext();
const PLATFORM = ['launchpad-*'];
const SECRET = `s3cr3t-${randomBytes(8).toString('hex')}`;
const created: string[] = [];

async function until(check: () => Promise<boolean> | boolean, timeoutMs = 30_000, stepMs = 300) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('condición no cumplida a tiempo');
}

// Contenedor ajeno a Launchpad (sin etiquetas de Launchpad), lleno de secretos.
async function foreignContainer(name: string, cmd: string, extra: Record<string, unknown> = {}) {
  await ctx.docker
    .getImage('busybox:1.37')
    .inspect()
    .catch(async () => {
      const stream = await ctx.docker.pull('busybox:1.37');
      await new Promise((resolve) => ctx.docker.modem.followProgress(stream, resolve));
    });
  const container = await ctx.docker.createContainer({
    name,
    Image: 'busybox:1.37',
    Cmd: ['sh', '-c', cmd],
    Env: [`PASSWORD=${SECRET}`, `DATABASE_URL=postgres://u:${SECRET}@db/x`],
    Labels: { 'traefik.token': SECRET, 'com.docker.compose.project': 'ajeno' },
    ...extra,
  });
  created.push(name);
  await container.start();
  return container;
}

// Puertos libres DISTINTOS elegidos aquí (se mantienen abiertos a la vez para que no se repitan). Con
// HostPort '' Docker elige el puerto por IP y puede dar el mismo a 0.0.0.0 y a 127.0.0.1, y entonces el
// segundo falla con «address already in use» (pasó en el CI arm64).
async function freePorts(count: number): Promise<number[]> {
  const servers: Server[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const server = createServer();
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '0.0.0.0', resolve);
      });
      servers.push(server);
    }
    return servers.map((server) => (server.address() as { port: number }).port);
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

beforeAll(() => ctx.setup());
afterAll(async () => {
  for (const name of created) {
    await ctx.docker
      .getContainer(name)
      .remove({ force: true })
      .catch(() => {});
  }
  await ctx.teardown();
});
beforeEach(async () => {
  await ctx.reset();
  await ctx.db.execute(sql`TRUNCATE service_log_optin, service_log_audit`);
});

describe('lista blanca (toServiceInfo, sin Docker)', () => {
  const inspect: InspectLike & Record<string, unknown> = {
    Id: 'abcdef0123456789abcdef',
    Name: '/nebula-db-1',
    RestartCount: 2,
    Path: `/entrypoint.sh --requirepass ${SECRET}`,
    Args: ['-c', `password=${SECRET}`],
    State: {
      Status: 'running',
      Running: true,
      StartedAt: '2026-11-26T10:00:00Z',
      ExitCode: 0,
      OOMKilled: false,
      Health: { Status: 'healthy' },
    },
    Config: {
      Image: 'postgres:17-alpine',
      Labels: {
        'com.docker.compose.project': 'nebula',
        'com.docker.compose.service': 'db',
        'traefik.http.auth': SECRET,
      },
      Env: [`POSTGRES_PASSWORD=${SECRET}`],
      Cmd: ['postgres', '-c', `password=${SECRET}`],
      Entrypoint: [`/bin/run --token ${SECRET}`],
    } as InspectLike['Config'],
    HostConfig: {
      Privileged: true,
      NetworkMode: 'nebula_default',
      Memory: 0,
      Binds: [`/home/usuario/${SECRET}:/data`],
    } as InspectLike['HostConfig'],
    NetworkSettings: {
      Ports: {
        '5432/tcp': [
          { HostIp: '0.0.0.0', HostPort: '5432' },
          { HostIp: '::', HostPort: '5432' },
        ],
        '6379/tcp': [{ HostIp: '127.0.0.1', HostPort: '6379' }],
        '9000/tcp': null,
      },
      Networks: {
        nebula_default: { IPAddress: '172.30.0.7', Gateway: '172.30.0.1', MacAddress: '02:42:ac' },
      },
    },
    Mounts: [
      { Type: 'bind', Source: `/home/usuario/${SECRET}`, Destination: '/var/lib/postgresql/data' },
      { Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' },
    ],
  };

  it('no deja pasar Env, comandos, etiquetas ajenas, rutas del host ni IPs', () => {
    const info = toServiceInfo(inspect, PLATFORM);
    const text = JSON.stringify(info);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('172.30.0');
    expect(text).not.toContain('02:42');
    expect(text).not.toContain('/home/usuario');
    expect(text).not.toContain('traefik');
    expect(Object.keys(info).sort()).toEqual(
      [
        'composeProject',
        'composeService',
        'cpuPercent',
        'exitCode',
        'group',
        'health',
        'id',
        'image',
        'memoryBytes',
        'memoryLimitBytes',
        'mounts',
        'name',
        'networks',
        'oomKilled',
        'ports',
        'restartCount',
        'startedAt',
        'state',
        'warnings',
      ].sort(),
    );
    expect(info).toMatchObject({
      name: 'nebula-db-1',
      id: 'abcdef012345',
      image: 'postgres:17-alpine',
      group: 'external',
      composeProject: 'nebula',
      composeService: 'db',
      health: 'healthy',
      restartCount: 2,
      networks: ['nebula_default'],
      mounts: [
        { type: 'bind', destination: '/var/lib/postgresql/data' },
        { type: 'bind', destination: '/var/run/docker.sock' },
      ],
    });
  });

  it('avisos: 0.0.0.0 y :: sí, 127.0.0.1 no; socket de Docker, privilegiado y red del host', () => {
    const info = toServiceInfo(inspect, PLATFORM);
    expect(info.ports.map((p) => [p.hostIp, p.allInterfaces])).toEqual([
      ['0.0.0.0', true],
      ['::', true],
      ['127.0.0.1', false],
    ]);
    expect(info.warnings).toEqual(['port-all-interfaces', 'docker-socket', 'privileged']);
    const local = toServiceInfo(
      {
        ...inspect,
        HostConfig: { NetworkMode: 'host' },
        NetworkSettings: { Ports: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '5432' }] } },
        Mounts: [],
      },
      PLATFORM,
    );
    expect(local.warnings).toEqual(['host-network']);
  });

  it('un contenedor parado no muestra la salud de su última ejecución', () => {
    const stopped = toServiceInfo(
      {
        ...inspect,
        State: { Status: 'exited', Running: false, ExitCode: 1, Health: { Status: 'unhealthy' } },
      },
      PLATFORM,
    );
    expect(stopped).toMatchObject({ state: 'exited', health: 'none', exitCode: 1 });
  });

  it('grupos: la app de Launchpad por etiquetas + nombre; «plataforma» solo por nombre y sin privilegios', () => {
    const dep = '11111111-1111-4111-8111-111111111111';
    const labels = {
      'launchpad.managed': 'true',
      'launchpad.role': 'app',
      'launchpad.project': 'p',
      'launchpad.deployment': dep,
    };
    expect(classify(appContainerName(dep), labels, PLATFORM)).toBe('launchpad-app');
    // Etiquetas copiadas con otro nombre: no es una app de Launchpad.
    expect(classify('impostor', labels, PLATFORM)).toBe('external');
    // Un ajeno que se llame launchpad-x se VE como plataforma, pero no gana nada: sus logs siguen exigiendo
    // activación con aviso.
    expect(classify('launchpad-x', {}, PLATFORM)).toBe('platform');
    expect(logsRequireOptIn('platform')).toBe(true);
    expect(logsRequireOptIn('external')).toBe(true);
    expect(logsRequireOptIn('launchpad-app')).toBe(false);
  });
});

describe('muestreo con Docker real', () => {
  it('un contenedor ajeno con secretos: en Redis solo la lista blanca, y sus puertos marcados', async () => {
    const name = `lp6b-ajeno-${randomBytes(3).toString('hex')}`;
    const hostPath = `/tmp/lp6b-ruta-${SECRET}`;
    // Entre elegir los puertos y que Docker los abra otro proceso puede ocuparlos: un reintento.
    for (let attempt = 1; ; attempt++) {
      const [allPort, localPort] = await freePorts(2);
      try {
        await foreignContainer(name, `sleep 600 # --requirepass ${SECRET}`, {
          ExposedPorts: { '80/tcp': {}, '81/tcp': {} },
          HostConfig: {
            Binds: [`${hostPath}:/datos`],
            PortBindings: {
              '80/tcp': [{ HostIp: '0.0.0.0', HostPort: String(allPort) }],
              '81/tcp': [{ HostIp: '127.0.0.1', HostPort: String(localPort) }],
            },
          },
        });
        break;
      } catch (error) {
        if (attempt >= 2 || !String(error).includes('address already in use')) throw error;
        await ctx.docker
          .getContainer(name)
          .remove({ force: true })
          .catch(() => {});
      }
    }
    const sampler = new ServicesSampler({
      docker: ctx.docker,
      redis: ctx.redis,
      concurrency: 4,
      platformPatterns: PLATFORM,
    });
    expect(await sampler.sampleOnce()).toBeGreaterThan(0);
    const raw = (await ctx.redis.get(SERVICES_SNAPSHOT_KEY))!;
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain('requirepass');
    expect(raw).not.toContain('traefik');
    const service = (JSON.parse(raw) as { services: ServiceInfo[] }).services.find(
      (s) => s.name === name,
    )!;
    expect(service).toMatchObject({
      group: 'external',
      composeProject: 'ajeno',
      state: 'running',
      image: 'busybox:1.37',
    });
    expect(service.mounts).toEqual([{ type: 'bind', destination: '/datos' }]);
    expect(service.warnings).toContain('port-all-interfaces');
    const flags = Object.fromEntries(service.ports.map((p) => [p.containerPort, p.allInterfaces]));
    expect(flags).toEqual({ 80: true, 81: false });
    expect(service.memoryBytes).toBeGreaterThan(0);

    const host = JSON.parse((await ctx.redis.get(HOST_INFO_KEY))!) as HostInfo;
    expect(host.cpus).toBeGreaterThan(0);
    expect(host.memoryTotalBytes).toBeGreaterThan(0);
    expect(host.dockerVersion).not.toBe('');
  });

  it('dos muestreos de servicios o de disco no se solapan; el de disco mide por contenedor', async () => {
    const sampler = new ServicesSampler({
      docker: ctx.docker,
      redis: ctx.redis,
      concurrency: 4,
      platformPatterns: PLATFORM,
    });
    const [a, b] = await Promise.all([sampler.sampleOnce(), sampler.sampleOnce()]);
    expect([a, b]).toContain('skipped');

    const name = `lp6b-disco-${randomBytes(3).toString('hex')}`;
    await foreignContainer(
      name,
      'dd if=/dev/zero of=/relleno bs=1M count=3 2>/dev/null; sleep 600',
    );
    await new Promise((r) => setTimeout(r, 1500));
    const disk = new DiskSampler({ docker: ctx.docker, redis: ctx.redis });
    const [first, second] = await Promise.all([disk.sampleOnce(), disk.sampleOnce()]);
    expect([first, second]).toContain('skipped');
    const usage = [first, second].find((r) => r !== 'skipped') as Exclude<typeof first, 'skipped'>;
    expect(usage.byContainer[name]?.sizeRwBytes).toBeGreaterThanOrEqual(3 * 1024 * 1024);
    expect(usage.imagesBytes).toBeGreaterThan(0);
  });

  // Fase 8a: CPU/RAM reales de la VM (procPath), no las del propio contenedor del worker.
  it('con procPath: lee /proc del host indicado, no el del contenedor del worker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lp-hostinfo-'));
    try {
      await writeFile(join(dir, 'loadavg'), '2.50 1.75 1.10 3/456 7890\n');
      await writeFile(
        join(dir, 'meminfo'),
        'MemTotal:       16000000 kB\nMemFree:         1000000 kB\nMemAvailable:    9000000 kB\n',
      );
      const sampler = new ServicesSampler({
        docker: ctx.docker,
        redis: ctx.redis,
        concurrency: 4,
        platformPatterns: PLATFORM,
        procPath: dir,
      });
      const host = await sampler.hostInfo();
      expect(host.loadAverage).toEqual([2.5, 1.75, 1.1]);
      // MemAvailable (9 GB), no el MemFree crudo (1 GB): es la misma cifra que "disponible" en `free`.
      expect(host.memoryTotalBytes).toBe(16_000_000 * 1024);
      expect(host.memoryFreeBytes).toBe(9_000_000 * 1024);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('logs de contenedores ajenos o de la plataforma', () => {
  function manager() {
    return new ServiceLogManager({
      db: ctx.db,
      docker: ctx.docker,
      redis: ctx.redis,
      platformPatterns: PLATFORM,
    });
  }

  it('un ajeno llamado launchpad-x se ve como «plataforma» pero no gana nada: sin activación no se siguen sus logs', async () => {
    const name = `launchpad-x-${randomBytes(3).toString('hex')}`;
    await foreignContainer(name, 'while true; do echo latido; sleep 0.3; done');
    const m = manager();
    await ctx.redis.set(serviceLogInterestKey(name), '1', 'EX', 30);
    await m.tick();
    expect(m.active).toEqual([]);
    await new Promise((r) => setTimeout(r, 1000));
    expect(await ctx.redis.xlen(serviceLogStreamKey(name))).toBe(0);
    m.stopAll();
  });

  it('con activación: se siguen con los frenos de la Fase 6 (control, truncado, líneas por segundo) y se cortan al desactivar', async () => {
    const name = `lp6b-logs-${randomBytes(3).toString('hex')}`;
    // Una línea con colores ANSI, otra larguísima y una ráfaga de 250 líneas en el mismo segundo; al final,
    // una línea más (dispara el aviso de las omitidas).
    const script = [
      'sleep 2',
      'printf "\\033[31mrojo\\033[0m con control\\n"',
      'head -c 6000 /dev/zero | tr "\\0" x; echo',
      'i=0; while [ $i -lt 250 ]; do echo rafaga $i; i=$((i+1)); done',
      'sleep 1.5; echo fin; sleep 600',
    ].join('; ');
    await foreignContainer(name, script);
    await ctx.db.insert(serviceLogOptIn).values({ containerName: name });
    const m = manager();
    await ctx.redis.set(serviceLogInterestKey(name), '1', 'EX', 60);
    await m.tick();
    expect(m.active).toEqual([name]);
    await until(async () => {
      const entries = await ctx.redis.xrange(serviceLogStreamKey(name), '-', '+');
      return entries.some(([, f]) => f[1] === 'fin');
    }, 30_000);
    const lines = (await ctx.redis.xrange(serviceLogStreamKey(name), '-', '+')).map(
      ([, f]) => f[1]!,
    );
    expect(lines).toContain('rojo con control');
    expect(lines.join('\n')).not.toContain('\u001b');
    const long = lines.find((l) => l.startsWith('xxxx'))!;
    expect(long.length).toBeLessThan(4200);
    expect(long).toContain('[línea truncada]');
    expect(lines.some((l) => /^\[\d+ líneas omitidas/.test(l))).toBe(true);
    expect(lines.filter((l) => l.startsWith('rafaga')).length).toBeLessThan(250);
    expect(await ctx.redis.ttl(serviceLogStreamKey(name))).toBeLessThanOrEqual(600);

    // Desactivar mientras se siguen: se corta en la siguiente vuelta.
    await ctx.db.execute(sql`DELETE FROM service_log_optin`);
    await m.tick();
    expect(m.active).toEqual([]);
    m.stopAll();
  });

  it('una app de Launchpad nunca se sigue por aquí (sus logs, ocultados, van por la página del proyecto)', async () => {
    const proj = await ctx.newProject({ subdomain: 'svc-app' });
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(nodeApp('ok')));
    expect(status).toBe('running');
    const name = appContainerName(dep.id);
    await ctx.db.insert(serviceLogOptIn).values({ containerName: name });
    const m = manager();
    await ctx.redis.set(serviceLogInterestKey(name), '1', 'EX', 30);
    await m.tick();
    expect(m.active).toEqual([]);
    m.stopAll();
  });
});
