import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import type Docker from 'dockerode';
import { afterAll, describe, expect, it } from 'vitest';
import { jobDataSchema } from '@launchpad/shared';
import {
  CaddyClient,
  projectIdFromRouteId,
  projectRouteId,
  proxyRoute,
  routeUpstream,
  stoppedRoute,
  type CaddyRoute,
} from '../src/caddy';
import { firstFreeSubnet, parseCidr } from '../src/cidr';
import {
  assertSafeSpec,
  buildAppContainerSpec,
  healthKindFor,
  isRootUser,
  resolveHealthcheck,
} from '../src/container-spec';
import {
  assertOwned,
  dbNetworkName,
  ensureDbNetwork,
  ensureProjectNetwork,
  OwnershipError,
  projectNetworkName,
} from '../src/docker-resources';
import { loadEnv } from '../src/env';
import { demux, waitUntilReady } from '../src/health';
import { sameRoute } from '../src/reconcile';
import { safeEnv } from '../src/run-command';

const PROJECT = '0b1e2c3d-4f50-4a61-8b72-9c8d7e6f5a4b';
const DEPLOY = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function spec(healthcheck: Docker.HealthConfig | null = null) {
  return buildAppContainerSpec({
    projectId: PROJECT,
    deploymentId: DEPLOY,
    imageTag: `launchpad/${PROJECT}:${DEPLOY}`,
    port: 3000,
    network: projectNetworkName(PROJECT),
    limits: { cpus: 0.5, memoryMb: 512, pidsLimit: 256 },
    healthcheck,
    env: [],
  });
}

describe('waitUntilReady', () => {
  // Cortarla aquí partiría un secreto que quedase justo en el corte, y ya nadie lo reconocería para ocultarlo.
  it('SEGURIDAD: el error de un healthcheck lleva su salida entera (la corta quien la oculta)', async () => {
    const output = `${'0'.repeat(290)}clave-muy-secreta`;
    const Health = { Status: 'unhealthy', Log: [{ Output: output }] };
    const inspect = async () => ({ RestartCount: 0, State: { Running: true, Health } });
    const docker = { getContainer: () => ({ inspect }) } as unknown as Docker;
    const options = { docker, containerName: 'x', timeoutMs: 1000, livenessMs: 0, log: () => {} };
    await expect(waitUntilReady({ ...options, kind: 'image' })).rejects.toThrow(
      `El healthcheck falló: ${output}`,
    );
  });
});

describe('usuario root', () => {
  it.each([
    '',
    '   ',
    'root',
    'ROOT',
    'root:root',
    '0',
    '00',
    '0:0',
    'root:0',
    '0:root',
    ' 0 ',
    '+0',
    '-00:1000',
    ':1000',
  ])('"%s" es root', (user) => expect(isRootUser(user)).toBe(true));
  it.each([undefined, null])('%s (sin USER) es root', (user) =>
    expect(isRootUser(user)).toBe(true),
  );
  it.each(['node', '1000', '1000:1000', 'nobody', '65534:65534', '1000:0', 'rooter', '10'])(
    '"%s" no es root',
    (user) => expect(isRootUser(user)).toBe(false),
  );
});

describe('especificación del contenedor', () => {
  it('incluye todos los límites y endurecimientos, sin puertos ni montajes', () => {
    const s = spec();
    expect(s.name).toBe(`lp-app-${DEPLOY}`);
    expect(s.Env).toEqual(['PORT=3000']);
    expect(s.HostConfig).toMatchObject({
      NanoCpus: 500_000_000,
      Memory: 512 * 1024 * 1024,
      MemorySwap: 512 * 1024 * 1024,
      PidsLimit: 256,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Privileged: false,
      RestartPolicy: { Name: 'unless-stopped' },
      NetworkMode: projectNetworkName(PROJECT),
    });
    expect(s.HostConfig?.PortBindings).toBeUndefined();
    expect(s.HostConfig?.Binds).toBeUndefined();
    expect(s.Labels).toEqual({
      'launchpad.managed': 'true',
      'launchpad.role': 'app',
      'launchpad.project': PROJECT,
      'launchpad.deployment': DEPLOY,
    });
    expect(() => assertSafeSpec(s)).not.toThrow();
  });

  const mutations: [string, (s: Docker.ContainerCreateOptions) => void][] = [
    ['privilegiado', (s) => (s.HostConfig!.Privileged = true)],
    [
      'socket de Docker por bind',
      (s) => (s.HostConfig!.Binds = ['/var/run/docker.sock:/var/run/docker.sock']),
    ],
    ['montaje', (s) => (s.HostConfig!.Mounts = [{ Type: 'bind', Source: '/', Target: '/host' }])],
    ['volumes-from', (s) => (s.HostConfig!.VolumesFrom = ['otro'])],
    [
      'dispositivo',
      (s) =>
        (s.HostConfig!.Devices = [
          { PathOnHost: '/dev/sda', PathInContainer: '/dev/sda', CgroupPermissions: 'rwm' },
        ]),
    ],
    ['GPU', (s) => (s.HostConfig!.DeviceRequests = [{ Count: -1, Capabilities: [['gpu']] }])],
    ['capacidad añadida', (s) => (s.HostConfig!.CapAdd = ['SYS_ADMIN'])],
    ['sin CapDrop', (s) => (s.HostConfig!.CapDrop = [])],
    ['sin no-new-privileges', (s) => (s.HostConfig!.SecurityOpt = [])],
    ['seccomp unconfined', (s) => s.HostConfig!.SecurityOpt!.push('seccomp=unconfined')],
    [
      'puerto publicado',
      (s) => (s.HostConfig!.PortBindings = { '3000/tcp': [{ HostPort: '3000' }] }),
    ],
    ['publish-all', (s) => (s.HostConfig!.PublishAllPorts = true)],
    ['red del host', (s) => (s.HostConfig!.NetworkMode = 'host')],
    ['red de otro contenedor', (s) => (s.HostConfig!.NetworkMode = 'container:launchpad-caddy')],
    ['bridge por defecto', (s) => (s.HostConfig!.NetworkMode = 'bridge')],
    ['PID del host', (s) => (s.HostConfig!.PidMode = 'host')],
    ['IPC del host', (s) => (s.HostConfig!.IpcMode = 'host')],
    ['UTS del host', (s) => (s.HostConfig!.UTSMode = 'host')],
    ['userns del host', (s) => (s.HostConfig!.UsernsMode = 'host')],
    ['cgroupns del host', (s) => ((s.HostConfig as Record<string, unknown>).CgroupnsMode = 'host')],
    ['sysctls', (s) => (s.HostConfig!.Sysctls = { 'net.ipv4.ip_forward': '1' })],
    ['sin límite de memoria', (s) => (s.HostConfig!.Memory = 0)],
    ['sin límite de procesos', (s) => (s.HostConfig!.PidsLimit = 0)],
    [
      'volumen del socket',
      (s) => ((s as Record<string, unknown>).Volumes = { '/var/run/docker.sock': {} }),
    ],
  ];
  it.each(mutations)('SEGURIDAD: rechaza %s', (_name, mutate) => {
    const s = spec();
    mutate(s);
    expect(() => assertSafeSpec(s)).toThrow(/insegura/);
  });
});

describe('healthcheck', () => {
  it('imágenes generadas: HTTP en forma exec (sin shell), la ruta como un solo argumento', () => {
    const hc = resolveHealthcheck('generated', {
      port: 3000,
      path: '/health?x=1&y=2',
      timeoutSeconds: 60,
    })!;
    expect(hc.Test).toEqual([
      'CMD',
      'wget',
      '-q',
      '-T',
      '3',
      '-O',
      '/dev/null',
      'http://127.0.0.1:3000/health?x=1&y=2',
    ]);
    expect(hc.StartPeriod).toBe(60_000_000_000);
    expect(hc.StartInterval).toBe(1_000_000_000);
  });

  it('Dockerfile propio: su comando, con nuestro ritmo de arranque', () => {
    const image = { Test: ['CMD-SHELL', 'curl -f localhost'], Interval: 30_000_000_000 };
    const hc = resolveHealthcheck('image', { port: 3000, path: '/', timeoutSeconds: 40, image })!;
    expect(hc.Test).toEqual(image.Test);
    expect(hc.StartInterval).toBe(1_000_000_000);
    expect(hc.StartPeriod).toBe(40_000_000_000);
    expect(resolveHealthcheck('http-probe', { port: 1, path: '/', timeoutSeconds: 1 })).toBeNull();
    expect(resolveHealthcheck('liveness', { port: 1, path: '/', timeoutSeconds: 1 })).toBeNull();
  });

  it('tipo de comprobación según el proyecto y la imagen', () => {
    expect(healthKindFor('node', undefined)).toBe('generated');
    expect(healthKindFor('static', { Test: ['CMD', 'x'] })).toBe('generated');
    expect(healthKindFor('dockerfile', { Test: ['CMD-SHELL', 'x'] })).toBe('image');
    expect(healthKindFor('dockerfile', { Test: ['NONE'] })).toBe('http-probe');
    expect(healthKindFor('dockerfile', undefined)).toBe('http-probe');
  });
});

describe('propiedad de recursos', () => {
  const expected = {
    name: `lp-app-${DEPLOY}`,
    role: 'app' as const,
    projectId: PROJECT,
    deploymentId: DEPLOY,
  };
  const labels = {
    'launchpad.managed': 'true',
    'launchpad.role': 'app',
    'launchpad.project': PROJECT,
    'launchpad.deployment': DEPLOY,
  };

  it('acepta solo nombre exacto + etiquetas + ids correctos', () => {
    expect(() => assertOwned({ name: `/lp-app-${DEPLOY}`, labels }, expected)).not.toThrow();
  });

  it.each([
    ['solo el prefijo del nombre', { name: '/lp-app-otro', labels }],
    ['sin etiquetas', { name: `/lp-app-${DEPLOY}`, labels: {} }],
    ['etiquetas nulas', { name: `/lp-app-${DEPLOY}`, labels: null }],
    [
      'managed=false',
      { name: `/lp-app-${DEPLOY}`, labels: { ...labels, 'launchpad.managed': 'false' } },
    ],
    [
      'otro proyecto',
      { name: `/lp-app-${DEPLOY}`, labels: { ...labels, 'launchpad.project': 'otro' } },
    ],
    [
      'otro deploy',
      { name: `/lp-app-${DEPLOY}`, labels: { ...labels, 'launchpad.deployment': 'otro' } },
    ],
    ['otro rol', { name: `/lp-app-${DEPLOY}`, labels: { ...labels, 'launchpad.role': 'probe' } }],
  ])('SEGURIDAD: rechaza %s', (_caso, actual) => {
    expect(() => assertOwned(actual, expected)).toThrow(OwnershipError);
  });

  it('el nombre de la red cabe en un nombre de interfaz (15) y empieza por lp-', () => {
    expect(projectNetworkName(PROJECT)).toBe('lp-0b1e2c3d4f50');
    expect(projectNetworkName(PROJECT)).toHaveLength(15);
  });
});

// Las reglas de la VM (`-i lp-+`, `-i ld-+`) filtran por NOMBRE DE INTERFAZ del bridge, no por el nombre
// de la red de Docker: sin la opción bridge.name, la interfaz sería br-<id> y ninguna regla la cubriría.
describe('redes del worker: nombre de la interfaz en el host', () => {
  function fakeDocker() {
    const created: Docker.NetworkCreateOptions[] = [];
    const docker = {
      getNetwork: () => ({
        inspect: () => Promise.reject(Object.assign(new Error('no existe'), { statusCode: 404 })),
      }),
      listNetworks: () => Promise.resolve([]),
      createNetwork: (options: Docker.NetworkCreateOptions) => {
        created.push(options);
        return Promise.resolve({});
      },
    } as unknown as Docker;
    return { docker, created };
  }

  it('SEGURIDAD: la red de la app usa su nombre lp-<12hex> como interfaz (cubierta por -i lp-+)', async () => {
    const { docker, created } = fakeDocker();
    await ensureProjectNetwork(docker, PROJECT, '10.202.0.0/16');
    expect(created).toHaveLength(1);
    expect(created[0]!.Options!['com.docker.network.bridge.name']).toBe('lp-0b1e2c3d4f50');
    expect(created[0]!.Options!['com.docker.network.bridge.name']).toMatch(/^lp-.{12}$/);
  });

  it('SEGURIDAD: la red de la BD usa ld-<12hex> como interfaz (cubierta por -i ld-+) y sin IP de pasarela', async () => {
    const { docker, created } = fakeDocker();
    await ensureDbNetwork(docker, PROJECT, '10.203.0.0/16');
    expect(created).toHaveLength(1);
    expect(created[0]!.Internal).toBe(true);
    expect(created[0]!.Options!['com.docker.network.bridge.name']).toBe(dbNetworkName(PROJECT));
    expect(created[0]!.Options!['com.docker.network.bridge.name']).toMatch(/^ld-.{12}$/);
    expect(created[0]!.Options!['com.docker.network.bridge.gateway_mode_ipv4']).toBe('isolated');
  });
});

describe('subredes', () => {
  it('reparte la primera /24 libre del pool sin solaparse con ninguna red', () => {
    expect(firstFreeSubnet('10.202.0.0/16', [])).toBe('10.202.0.0/24');
    expect(firstFreeSubnet('10.202.0.0/16', ['10.202.0.0/24', '172.17.0.0/16'])).toBe(
      '10.202.1.0/24',
    );
    // Una red ajena más grande que solapa parte del pool.
    expect(firstFreeSubnet('10.202.0.0/16', ['10.202.0.0/23'])).toBe('10.202.2.0/24');
    expect(firstFreeSubnet('10.202.0.0/16', ['10.0.0.0/8'])).toBeNull();
  });
  it('valida CIDR', () => {
    expect(parseCidr('10.202.0.0/16')).toEqual({ base: 10 * 2 ** 24 + 202 * 2 ** 16, prefix: 16 });
    expect(parseCidr('10.202.3.4/16')).toBeNull();
    expect(parseCidr('300.0.0.0/8')).toBeNull();
    expect(parseCidr('10.0.0.0')).toBeNull();
  });
});

describe('rutas de Caddy', () => {
  it('ids gestionados: solo lp-project-<uuid>', () => {
    expect(projectIdFromRouteId(`lp-project-${PROJECT}`)).toBe(PROJECT);
    expect(projectIdFromRouteId('lp-panel')).toBeNull();
    expect(projectIdFromRouteId('lp-fallback')).toBeNull();
    expect(projectIdFromRouteId('lp-project-../../config')).toBeNull();
    expect(projectIdFromRouteId(42)).toBeNull();
  });

  it('el cliente se niega a tocar rutas que no son de proyectos', async () => {
    const client = new CaddyClient({ adminUrl: 'http://127.0.0.1:1' });
    await expect(client.deleteRoute('lp-panel')).rejects.toThrow(/no gestionado/);
    await expect(
      client.upsertRoute({ ...proxyRoute(PROJECT, 'a.b', 'x:1'), '@id': 'lp-panel' }),
    ).rejects.toThrow(/no gestionado/);
  });

  // Servidor TCP que responde a medias, como un Caddy que se reinicia justo entonces.
  async function halfAnswer(thenClose: boolean, run: (client: CaddyClient) => Promise<void>) {
    const server = createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n[{"@id"');
        if (thenClose) setTimeout(() => socket.destroy(), 50);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await run(new CaddyClient({ adminUrl: `http://127.0.0.1:${port}`, timeoutMs: 300 }));
    } finally {
      server.close();
    }
  }

  it('una respuesta de Caddy cortada a la mitad es un error, no una espera sin fin', async () => {
    await halfAnswer(true, async (client) => {
      await expect(client.listRoutes()).rejects.toThrow(/Admin API de Caddy no disponible/);
    });
  }, 5000);

  it('una respuesta de Caddy que no termina de llegar falla al agotar su plazo', async () => {
    await halfAnswer(false, async (client) => {
      await expect(client.listRoutes()).rejects.toThrow(/no respondió en 300 ms/);
    });
  }, 5000);

  // Admin API mínima que guarda las rutas. Tarda un poco en contestar: dos escrituras a la vez se cruzan.
  async function withRoutes(run: (client: CaddyClient, routes: CaddyRoute[]) => Promise<void>) {
    const routes: CaddyRoute[] = [];
    const server = createHttpServer(async (req, res) => {
      const body = await text(req);
      await new Promise((resolve) => setTimeout(resolve, 20));
      const at = routes.findIndex((route) => req.url === `/id/${route['@id']}`);
      if (req.method === 'PUT') routes.unshift(JSON.parse(body) as CaddyRoute);
      else if (at === -1) res.statusCode = 404;
      else if (req.method === 'PATCH') routes[at] = JSON.parse(body) as CaddyRoute;
      else if (req.method === 'DELETE') routes.splice(at, 1);
      res.end(req.method === 'GET' && at !== -1 ? JSON.stringify(routes[at]) : '');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      await run(new CaddyClient({ adminUrl: `http://127.0.0.1:${port}` }), routes);
    } finally {
      server.close();
    }
  }

  it('dos escrituras a la vez de una ruta no la duplican: queda la última', async () => {
    await withRoutes(async (client, routes) => {
      await Promise.all([
        client.upsertRoute(proxyRoute(PROJECT, 'a.b', 'vieja:1')),
        client.upsertRoute(proxyRoute(PROJECT, 'a.b', 'nueva:1')),
      ]);
      expect(routes.map(routeUpstream)).toEqual(['nueva:1']);
    });
  });

  it('reponer una ruta que faltaba no pisa la que un job acaba de poner', async () => {
    await withRoutes(async (client, routes) => {
      const [, added] = await Promise.all([
        client.upsertRoute(proxyRoute(PROJECT, 'a.b', 'nueva:1')),
        client.addMissingRoute(proxyRoute(PROJECT, 'a.b', 'vieja:1')),
      ]);
      expect(added).toBe(false);
      expect(routes.map(routeUpstream)).toEqual(['nueva:1']);
      await client.deleteRoute(projectRouteId(PROJECT));
      expect(await client.addMissingRoute(proxyRoute(PROJECT, 'a.b', 'vieja:1'))).toBe(true);
      expect(routes.map(routeUpstream)).toEqual(['vieja:1']);
    });
  });

  it('ruta de proxy y página de detenida (503)', () => {
    const proxy = proxyRoute(PROJECT, 'app.example.com', `lp-app-${DEPLOY}:3000`);
    expect(routeUpstream(proxy)).toBe(`lp-app-${DEPLOY}:3000`);
    expect(JSON.stringify(proxy)).toContain('"X-Forwarded-For":["{http.request.remote.host}"]');
    const stopped = stoppedRoute(PROJECT, 'app.example.com');
    expect(routeUpstream(stopped)).toBeNull();
    expect(stopped.handle[0]).toMatchObject({ handler: 'static_response', status_code: 503 });
  });

  it('compara rutas sin depender del orden de las claves', () => {
    const route = proxyRoute(PROJECT, 'a.b', 'x:1');
    const reordered = JSON.parse(
      JSON.stringify({
        terminal: true,
        handle: route.handle,
        match: route.match,
        '@id': route['@id'],
      }),
    ) as unknown;
    expect(sameRoute(reordered, route)).toBe(true);
    expect(sameRoute(reordered, proxyRoute(PROJECT, 'a.b', 'x:2'))).toBe(false);
    expect(sameRoute(null, null)).toBe(true);
  });
});

describe('jobs', () => {
  it('valida los datos y acepta el formato antiguo', () => {
    expect(jobDataSchema.parse({ deploymentId: DEPLOY })).toEqual({
      kind: 'deploy',
      deploymentId: DEPLOY,
    });
    expect(jobDataSchema.parse({ kind: 'stop', projectId: PROJECT })).toEqual({
      kind: 'stop',
      projectId: PROJECT,
    });
    expect(jobDataSchema.safeParse({ kind: 'rm', projectId: PROJECT }).success).toBe(false);
    expect(jobDataSchema.safeParse({ kind: 'stop', projectId: 'x' }).success).toBe(false);
  });
});

describe('logs de contenedor', () => {
  it('separa el formato multiplexado de Docker', () => {
    const frame = (text: string) => {
      const body = Buffer.from(text);
      const header = Buffer.alloc(8);
      header[0] = 1;
      header.writeUInt32BE(body.length, 4);
      return Buffer.concat([header, body]);
    };
    expect(demux(Buffer.concat([frame('hola\n'), frame('adiós\n')]))).toBe('hola\nadiós\n');
    expect(demux(Buffer.from('texto plano'))).toBe('texto plano');
  });
});

describe('configuración del worker', () => {
  const base = { DATABASE_URL: 'postgres://u:p@h/db', REDIS_URL: 'redis://h' };
  it('valores por defecto: 0,5 CPU, 512 MB y 256 procesos', () => {
    const env = loadEnv(base);
    expect(env).toMatchObject({
      APP_CPUS: 0.5,
      APP_MEMORY_MB: 512,
      APP_PIDS_LIMIT: 256,
      BASE_DOMAIN: 'localhost',
      RESERVED_SUBDOMAINS: [],
    });
  });
  it.each([
    ['BASE_DOMAIN', 'Example.com:443'],
    ['APP_SUBNET_POOL', '10.202.0.0/24'],
    ['APP_MEMORY_MB', '0'],
    ['CADDY_ADMIN_URL', 'https://caddy:2019'],
    ['HOST_PROC_PATH', 'proc'],
    ['HOST_DISK_PATH', 'host/root'],
  ])('rechaza %s=%s', (key, value) => {
    expect(() => loadEnv({ ...base, [key]: value })).toThrow(new RegExp(key));
  });
  it('HOST_PROC_PATH/HOST_DISK_PATH (Fase 8a): sin fijarlas, undefined; con una ruta absoluta, se aceptan', () => {
    expect(loadEnv(base).HOST_PROC_PATH).toBeUndefined();
    expect(loadEnv(base).HOST_DISK_PATH).toBeUndefined();
    const env = loadEnv({ ...base, HOST_PROC_PATH: '/host/proc', HOST_DISK_PATH: '/host/root' });
    expect(env.HOST_PROC_PATH).toBe('/host/proc');
    expect(env.HOST_DISK_PATH).toBe('/host/root');
  });
  it('lista de reservados del entorno', () => {
    expect(
      loadEnv({ ...base, RESERVED_SUBDOMAINS: ' n8n, Nebula ,,' }).RESERVED_SUBDOMAINS,
    ).toEqual(['n8n', 'nebula']);
  });
});

describe('SEGURIDAD: la Admin API (2019) nunca se publica desde el contenedor de Caddy', () => {
  const compose = fileURLToPath(new URL('../../../docker-compose.dev.yml', import.meta.url));
  it.each(['local', 'staging', 'production'])('LP_TLS_MODE=%s', (mode) => {
    const out = execFileSync('docker', ['compose', '-f', compose, 'config', '--format', 'json'], {
      env: { ...process.env, LP_TLS_MODE: mode },
      encoding: 'utf8',
    });
    const services = (
      JSON.parse(out) as {
        services: Record<
          string,
          { ports?: { target: number; published: string; host_ip?: string }[] }
        >;
      }
    ).services;
    // Caddy solo publica 80/443 y solo en 127.0.0.1 (desarrollo).
    expect(services.caddy!.ports!.map((p) => p.target).sort()).toEqual([443, 80]);
    for (const [name, service] of Object.entries(services)) {
      for (const port of service.ports ?? []) {
        expect(port.host_ip, `${name}:${port.published}`).toBe('127.0.0.1');
        if (port.published === '2019' || port.target === 2019) {
          // El único 2019 es el puente de desarrollo, nunca el propio Caddy.
          expect(name).toBe('caddy-admin');
        }
      }
    }
  });
});

describe('docker-compose.prod.yml', () => {
  // IMPORTANTE: nunca se valida este fichero contra el .env real del repo — "env_file: .env" se
  // resuelve contra el directorio del proyecto, no contra --env-file, así que un `docker compose
  // config` lanzado desde la raíz del repo imprimiría los secretos reales. Se copia el compose a un
  // directorio temporal con un .env de pega propio.
  const composeSource = fileURLToPath(new URL('../../../docker-compose.prod.yml', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'lp-compose-prod-'));
  writeFileSync(join(dir, 'docker-compose.prod.yml'), readFileSync(composeSource));
  writeFileSync(
    join(dir, '.env'),
    [
      'POSTGRES_PASSWORD=fake-postgres-password',
      'LP_BASE_DOMAIN=example.invalid',
      'LP_ACME_EMAIL=fake@example.invalid',
      'CLOUDFLARE_API_TOKEN=fake-cloudflare-token-0000000000000000',
      `MASTER_KEY=${Buffer.alloc(32, 7).toString('base64')}`,
      'DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/123/abcdefghijklmnopqrstuvwxyz0123',
      // El 443 lo puede estar usando otro servicio.
      'LP_HTTPS_PORT=8443',
    ].join('\n'),
  );
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // docker compose da prioridad a las variables del propio entorno sobre las del .env del directorio, y
  // vitest.config.ts carga el .env REAL del repo: aquí solo pasan las que Docker necesita para funcionar.
  const hermeticEnv = safeEnv();

  const config = () =>
    JSON.parse(
      execFileSync(
        'docker',
        ['compose', '-f', 'docker-compose.prod.yml', 'config', '--format', 'json'],
        {
          cwd: dir,
          encoding: 'utf8',
          env: hermeticEnv,
        },
      ),
    ) as {
      services: Record<
        string,
        {
          ports?: { target: number; published: string; host_ip?: string }[];
          volumes?: { type: string; source?: string; read_only?: boolean }[];
          networks?: Record<string, unknown>;
          environment?: Record<string, string>;
        }
      >;
    };

  it('solo Caddy publica puertos del host, y es el de LP_HTTPS_PORT (nunca el 80)', () => {
    const { services } = config();
    expect(services.caddy!.ports!.map((p) => p.target)).toEqual([8443]);
    for (const [name, service] of Object.entries(services)) {
      if (name !== 'caddy') expect(service.ports ?? []).toEqual([]);
    }
  });

  type CaddyPorts = { target: number; published: string; host_ip?: string }[];
  const caddyPorts = (files: string[], extraEnv: Record<string, string>): CaddyPorts => {
    const out = execFileSync(
      'docker',
      ['compose', ...files.flatMap((f) => ['-f', f]), 'config', '--format', 'json'],
      { cwd: dir, encoding: 'utf8', env: { ...hermeticEnv, ...extraEnv } },
    );
    return (JSON.parse(out) as { services: { caddy: { ports: CaddyPorts } } }).services.caddy.ports;
  };

  // Tailscale escucha en <su IP>:443 y arranca antes que Docker: publicar 0.0.0.0:443 falla al arrancar.
  it('LP_HTTPS_BIND: por defecto 0.0.0.0; en la VM, la IP privada (y nada más publicado)', () => {
    expect(caddyPorts(['docker-compose.prod.yml'], {})).toEqual([
      expect.objectContaining({ host_ip: '0.0.0.0', published: '8443', target: 8443 }),
    ]);
    const ports = caddyPorts(['docker-compose.prod.yml'], {
      LP_HTTPS_BIND: '10.0.0.10',
      LP_HTTPS_PORT: '443',
    });
    expect(ports).toEqual([
      expect.objectContaining({ host_ip: '10.0.0.10', published: '443', target: 443 }),
    ]);
  });

  it('con el .env mínimo, el worker recibe una configuración completa y válida', () => {
    expect(loadEnv(config().services.worker!.environment)).toMatchObject({
      DATABASE_URL: 'postgres://launchpad:fake-postgres-password@postgres:5432/launchpad',
      REDIS_URL: 'redis://redis:6379',
      BASE_DOMAIN: 'example.invalid',
      PANEL_URL: 'https://launchpad.example.invalid',
      CADDY_ADMIN_URL: 'http://10.201.0.2:2019',
    });
    expect(config().services.api!.environment).toMatchObject({
      WEB_ORIGIN: 'https://launchpad.example.invalid',
      PUBLIC_BASE_URL: 'https://example.invalid',
    });
  });

  it('SEGURIDAD: cada secreto llega solo a quien lo usa', () => {
    const { services } = config();
    const receivers = (name: string) =>
      Object.keys(services).filter((service) => services[service]!.environment?.[name]);
    expect(receivers('CLOUDFLARE_API_TOKEN')).toEqual(['caddy']);
    expect(receivers('DISCORD_WEBHOOK_URL')).toEqual(['worker']);
    expect(receivers('MASTER_KEY').sort()).toEqual(['api', 'worker']);
  });

  it('las variables obligatorias están en .env.production.example', () => {
    const example = readFileSync(new URL('../../../.env.production.example', import.meta.url));
    writeFileSync(join(dir, 'ejemplo.env'), example);
    const args = ['compose', '--env-file', 'ejemplo.env', '-f', 'docker-compose.prod.yml'];
    execFileSync('docker', [...args, 'config', '--quiet'], { cwd: dir, env: hermeticEnv });
  });

  it('LP_TLS_MODE: por defecto production, y el .env lo puede cambiar a staging', () => {
    expect(config().services.caddy!.environment!.LP_TLS_MODE).toBe('production');
    writeFileSync(
      join(dir, '.env'),
      readFileSync(join(dir, '.env'), 'utf8') + '\nLP_TLS_MODE=staging\n',
    );
    try {
      expect(config().services.caddy!.environment!.LP_TLS_MODE).toBe('staging');
    } finally {
      // Las demás pruebas de este describe dan por hecho el valor por defecto (production).
      writeFileSync(
        join(dir, '.env'),
        readFileSync(join(dir, '.env'), 'utf8').replace(/\nLP_TLS_MODE=staging\n/, '\n'),
      );
    }
  });

  it('la Admin API (2019) no aparece en ningún puerto publicado ni en ninguna variable fija', () => {
    const { services } = config();
    for (const service of Object.values(services)) {
      for (const port of service.ports ?? []) {
        expect(port.published).not.toBe('2019');
        expect(port.target).not.toBe(2019);
      }
    }
    // No existe el puente de desarrollo.
    expect(services['caddy-admin']).toBeUndefined();
  });

  it('el worker monta solo 4 ficheros de /proc (nunca /proc entero) y una carpeta vacía del disco, de solo lectura, y nadie más', () => {
    const { services } = config();
    expect(services.worker!.environment!.HOST_PROC_PATH).toBe('/host/proc');
    expect(services.worker!.environment!.HOST_DISK_PATH).toBe('/host/diskprobe');
    const hostBindSources = (services.worker!.volumes ?? [])
      .filter((v) => v.type === 'bind' && v.source !== '/var/run/docker.sock')
      .map((v) => v.source);
    // Nunca "/proc" ni "/" enteros: solo los 4 ficheros concretos y la carpeta dedicada del disco.
    expect(hostBindSources.sort()).toEqual([
      '/proc/loadavg',
      '/proc/meminfo',
      '/proc/stat',
      '/proc/uptime',
      '/var/lib/launchpad/diskprobe',
    ]);
    for (const mount of services.worker!.volumes ?? []) {
      if (mount.type === 'bind' && mount.source !== '/var/run/docker.sock') {
        expect(mount.read_only, mount.source).toBe(true);
      }
    }
    for (const [name, service] of Object.entries(services)) {
      if (name === 'worker') continue;
      const hasHostMount = (service.volumes ?? []).some(
        (v) =>
          v.type === 'bind' &&
          (v.source?.startsWith('/proc') || v.source === '/var/lib/launchpad/diskprobe'),
      );
      expect(hasHostMount, name).toBe(false);
    }
  });

  it('el worker tiene el socket de Docker; ningún otro servicio lo monta', () => {
    const { services } = config();
    for (const [name, service] of Object.entries(services)) {
      const hasSocket = (service.volumes ?? []).some(
        (v) => v.type === 'bind' && v.source === '/var/run/docker.sock',
      );
      expect(hasSocket, name).toBe(name === 'worker');
    }
  });

  it('lp-data es una red interna (sin salida), y solo la usan postgres, redis, api y worker', () => {
    const out = execFileSync(
      'docker',
      ['compose', '-f', 'docker-compose.prod.yml', 'config', '--format', 'json'],
      { cwd: dir, encoding: 'utf8' },
    );
    const parsed = JSON.parse(out) as {
      networks: Record<string, { internal?: boolean }>;
      services: Record<string, { networks?: Record<string, unknown> }>;
    };
    expect(parsed.networks['lp-data']!.internal).toBe(true);
    const onLpData = Object.entries(parsed.services)
      .filter(([, s]) => s.networks && 'lp-data' in s.networks)
      .map(([name]) => name)
      .sort();
    expect(onLpData).toEqual(['api', 'postgres', 'redis', 'worker']);
  });

  // Si una red de la plataforma tuviera una interfaz lp-* o ld-*, las reglas de la VM
  // `INPUT -i lp-+ DROP` y `DOCKER-USER -i lp-+ -d 10.201.0.0/24 DROP` cortarían el tráfico del worker
  // hacia la Admin API de Caddy (y hacia Postgres/Redis). Sin bridge.name, la interfaz es br-<id>.
  it('SEGURIDAD: ninguna red del compose tiene una interfaz que encaje con lp-+ o ld-+', () => {
    const out = execFileSync(
      'docker',
      ['compose', '-f', 'docker-compose.prod.yml', 'config', '--format', 'json'],
      { cwd: dir, encoding: 'utf8', env: hermeticEnv },
    );
    const parsed = JSON.parse(out) as {
      networks: Record<string, { driver_opts?: Record<string, string> }>;
    };
    expect(Object.keys(parsed.networks).sort()).toEqual(['lp-control', 'lp-data']);
    for (const [name, network] of Object.entries(parsed.networks)) {
      const bridge = network.driver_opts?.['com.docker.network.bridge.name'];
      expect(bridge === undefined || !/^l[pd]-/.test(bridge), `${name}: ${bridge}`).toBe(true);
    }
  });

  // En la VM, web arrancó antes que Caddy, se quedó la 10.201.0.2 y Caddy falló con "Address already in
  // use" (y el worker, sin Admin API, en bucle de reinicios). Con ip_range, ninguna IP dinámica puede
  // caer en una fija, sea cual sea el orden de arranque.
  it('SEGURIDAD: en lp-control, las IPs fijas quedan fuera del rango dinámico (cualquier orden de arranque)', () => {
    const out = execFileSync(
      'docker',
      ['compose', '-f', 'docker-compose.prod.yml', 'config', '--format', 'json'],
      { cwd: dir, encoding: 'utf8', env: hermeticEnv },
    );
    const parsed = JSON.parse(out) as {
      networks: Record<
        string,
        { ipam?: { config?: { subnet?: string; gateway?: string; ip_range?: string }[] } }
      >;
      services: Record<
        string,
        {
          networks?: Record<string, { ipv4_address?: string } | null>;
          environment?: Record<string, string>;
        }
      >;
    };
    const ipam = parsed.networks['lp-control']!.ipam!.config!;
    expect(ipam).toHaveLength(1);
    expect(ipam[0]!.ip_range, 'falta ip_range en lp-control').toBeDefined();
    expect(ipam[0]!.gateway, 'falta gateway en lp-control').toBeDefined();
    const subnet = parseCidr(ipam[0]!.subnet!)!;
    const dynamic = parseCidr(ipam[0]!.ip_range!)!;
    expect(subnet).not.toBeNull();
    expect(dynamic).not.toBeNull();
    const ip = (value: string) => parseCidr(`${value}/32`)!.base;
    const inside = (value: number, range: { base: number; prefix: number }) =>
      value >= range.base && value < range.base + 2 ** (32 - range.prefix);

    expect(inside(dynamic.base, subnet)).toBe(true);
    const gateway = ip(ipam[0]!.gateway!);
    expect(inside(gateway, subnet)).toBe(true);
    expect(inside(gateway, dynamic)).toBe(false);

    const fixed = Object.entries(parsed.services).flatMap(([name, s]) => {
      const address = s.networks?.['lp-control']?.ipv4_address;
      return address ? [[name, address] as const] : [];
    });
    expect(fixed).toEqual([['caddy', '10.201.0.2']]);
    for (const [name, address] of fixed) {
      expect(inside(ip(address), subnet), name).toBe(true);
      expect(inside(ip(address), dynamic), `${name} ${address} dentro del rango dinámico`).toBe(
        false,
      );
      expect(ip(address), name).not.toBe(gateway);
    }
    // Lo que depende de la IP fija de Caddy sigue apuntando a ella.
    expect(parsed.services.caddy!.environment!.LP_ADMIN_LISTEN).toBe('10.201.0.2:2019');
    expect(parsed.services.api!.environment!.TRUST_PROXY).toBe('10.201.0.2');
  });

  it('api monta las copias de seguridad solo en lectura; el worker, en lectura y escritura', () => {
    const { services } = config();
    const backupsVolume = (name: string) =>
      (services[name]!.volumes ?? []).find((v) => v.source === 'lp-backups');
    expect(backupsVolume('api')!.read_only).toBe(true);
    expect(backupsVolume('worker')!.read_only).toBeFalsy();
  });
});

// JSON de configuración de Caddy: se recorre libremente en los tests.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type CaddyConfig = Record<string, any>;

describe('plantillas de Caddy', () => {
  const dir = fileURLToPath(new URL('../../../infra/caddy/', import.meta.url));
  const load = (mode: string) =>
    JSON.parse(readFileSync(`${dir}templates/${mode}.json`, 'utf8')) as CaddyConfig;

  it('están al día con el generador', () => {
    execFileSync(process.execPath, [`${dir}generate-templates.mjs`, '--check']);
  });

  it('staging y producción solo difieren en la CA; local no tiene TLS', () => {
    const staging = load('staging');
    const production = load('production');
    const ca = (c: CaddyConfig) => c.apps.tls.automation.policies[0].issuers[0].ca as string;
    expect(ca(staging)).toBe('https://acme-staging-v02.api.letsencrypt.org/directory');
    expect(ca(production)).toBe('https://acme-v02.api.letsencrypt.org/directory');
    staging.apps.tls.automation.policies[0].issuers[0].ca = 'X';
    production.apps.tls.automation.policies[0].issuers[0].ca = 'X';
    expect(staging).toEqual(production);
    expect(load('local').apps.tls).toBeUndefined();
    expect(load('local').apps.http.servers.lp.listen).toEqual([':80']);
  });

  it('staging y producción escuchan en un puerto configurable (LP_HTTPS_PORT) y sin redirección en el 80', () => {
    // El 443 no siempre está libre (puede usarlo otro servicio del servidor); el 80 tampoco tiene por qué
    // estarlo, así que la redirección automática queda desactivada.
    for (const mode of ['staging', 'production']) {
      const server = load(mode).apps.http.servers.lp;
      expect(server.listen).toEqual(['__HTTPS_LISTEN__']);
      expect(server.automatic_https).toMatchObject({ disable_redirects: true });
    }
  });

  it('DNS-01 espera hasta 10 min a que el TXT se propague (el valor por defecto, 2 min, se quedaba corto)', () => {
    for (const mode of ['staging', 'production']) {
      const dns = load(mode).apps.tls.automation.policies[0].issuers[0].challenges.dns;
      expect(dns.propagation_timeout).toBe('10m');
      expect(dns.resolvers).toEqual(['1.1.1.1', '1.0.0.1']);
    }
  });

  it('SEGURIDAD: sin TLS bajo demanda, comodín por DNS-01, token solo como placeholder y admin en una IP concreta', () => {
    for (const mode of ['local', 'staging', 'production']) {
      const text = readFileSync(`${dir}templates/${mode}.json`, 'utf8');
      expect(text).not.toContain('on_demand');
      expect(text).not.toMatch(/"listen":\s*"(0\.0\.0\.0|):2019"/);
      expect(load(mode).admin.listen).toBe('__ADMIN_LISTEN__');
    }
    const production = load('production');
    expect(production.apps.tls.certificates.automate).toEqual(['*.__BASE_DOMAIN__']);
    expect(production.apps.tls.automation.policies[0].issuers[0].challenges.dns.provider).toEqual({
      name: 'cloudflare',
      api_token: '{env.CLOUDFLARE_API_TOKEN}',
    });
  });
});
