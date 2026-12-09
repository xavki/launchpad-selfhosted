import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Docker from 'dockerode';
import { CaddyClient } from '../src/caddy';
import type { RuntimeConfig } from '../src/runtime';
import { runCommand, safeEnv } from '../src/run-command';

// Caddy REAL para los tests: la misma imagen que en producción (infra/caddy), en modo local (HTTP),
// con su red de control y la Admin API ligada a su IP en esa red, igual que en el despliegue.
// Los puertos se pueden cambiar por entorno para ejecutar la suite contra un Docker remoto (dind).

const env = process.env;
export const TEST = {
  image: 'launchpad-caddy:test',
  caddyName: 'lp-test-caddy',
  adminBridgeName: 'lp-test-caddy-admin',
  httpBridgeName: 'lp-test-caddy-http',
  controlNetwork: 'lp-test-control',
  controlSubnet: '10.209.0.0/24',
  caddyIp: '10.209.0.2',
  adminPort: Number(env.TEST_CADDY_ADMIN_PORT ?? 12019),
  httpPort: Number(env.TEST_CADDY_HTTP_PORT ?? 18080),
  publishHost: env.TEST_PUBLISH_HOST ?? '127.0.0.1',
  baseDomain: 'lp.test',
  subnetPool: '10.208.0.0/16',
  dbSubnetPool: '10.210.0.0/16',
  externalSubnetPool: '10.211.0.0/16',
};
export const ADMIN_LISTEN = `${TEST.caddyIp}:2019`;
export const ADMIN_URL = env.TEST_CADDY_ADMIN_URL ?? `http://127.0.0.1:${TEST.adminPort}`;
export const HTTP_URL = env.TEST_CADDY_HTTP_URL ?? `http://127.0.0.1:${TEST.httpPort}`;

// Se llega a la Admin API por el "puente" (ver startTestCaddy), que ya reescribe la cabecera Host.
export function testCaddyClient(): CaddyClient {
  return new CaddyClient({ adminUrl: ADMIN_URL });
}

export function testRuntimeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    baseDomain: TEST.baseDomain,
    reservedSubdomains: ['n8n', 'nebula'],
    caddyContainer: TEST.caddyName,
    limits: { cpus: 0.5, memoryMb: 256, pidsLimit: 128 },
    maxLimits: { cpus: 2, memoryMb: 2048 },
    subnetPool: TEST.subnetPool,
    externalSubnetPool: TEST.externalSubnetPool,
    healthTimeoutSeconds: 40,
    livenessSeconds: 3,
    drainSeconds: 1,
    probeImage: 'busybox:1.37',
    db: { subnetPool: TEST.dbSubnetPool, cpus: 0.5, memoryMb: 256, pidsLimit: 128 },
    backup: {
      backupsDir: join(tmpdir(), 'lp-test-backups'),
      importsDir: join(tmpdir(), 'lp-test-imports'),
    },
    ...overrides,
  };
}

const caddyDir = fileURLToPath(new URL('../../../infra/caddy', import.meta.url));

function isNotFound(error: unknown) {
  return (error as { statusCode?: number }).statusCode === 404;
}

// Construye la imagen (con caché es instantáneo) y arranca un Caddy limpio.
export async function startTestCaddy(docker: Docker): Promise<void> {
  const output: string[] = [];
  const build = await runCommand('docker', ['build', '-q', '-t', TEST.image, caddyDir], {
    env: safeEnv(),
    onLine: (line) => output.push(line),
  });
  if (build.code !== 0)
    throw new Error(`No se pudo construir ${TEST.image}:\n${output.join('\n')}`);
  await stopTestCaddy(docker);
  await docker.createNetwork({
    Name: TEST.controlNetwork,
    IPAM: { Config: [{ Subnet: TEST.controlSubnet }] },
    Labels: { 'launchpad.test': 'true' },
  });
  const container = await docker.createContainer({
    name: TEST.caddyName,
    Image: TEST.image,
    Env: [
      'LP_TLS_MODE=local',
      `LP_BASE_DOMAIN=${TEST.baseDomain}`,
      `LP_ADMIN_LISTEN=${ADMIN_LISTEN}`,
      'LP_PANEL_API=lp-test-panel-api:4000',
      'LP_PANEL_WEB=lp-test-panel-web:80',
    ],
    Labels: { 'launchpad.test': 'true' },
    HostConfig: {
      NetworkMode: TEST.controlNetwork,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
    },
    NetworkingConfig: {
      EndpointsConfig: {
        // GwPriority: la red de control da la pasarela por defecto aunque Caddy se conecte a las
        // redes de los proyectos (Docker publica los puertos en esa red).
        [TEST.controlNetwork]: {
          IPAMConfig: { IPv4Address: TEST.caddyIp },
          GwPriority: 100,
        } as Record<string, unknown>,
      },
    },
  });
  await container.start();

  // Puente de la Admin API (solo desarrollo y tests). En Docker Desktop, tras reiniciar un contenedor
  // conectado a varias redes, el puerto publicado puede acabar en la IP de otra red (comprobado), y la
  // Admin API solo escucha en la IP de control. Este contenedor está SOLO en la red de control y
  // reenvía 127.0.0.1:<puerto> a la Admin API. En producción el worker llega a la IP de control directo.
  const bridge = await docker.createContainer({
    name: TEST.adminBridgeName,
    Image: TEST.image,
    Entrypoint: ['caddy'],
    Cmd: ['reverse-proxy', '--from', ':2020', '--to', ADMIN_LISTEN, '--change-host-header'],
    Labels: { 'launchpad.test': 'true' },
    HostConfig: {
      NetworkMode: TEST.controlNetwork,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      PortBindings: {
        '2020/tcp': [{ HostIp: TEST.publishHost, HostPort: String(TEST.adminPort) }],
      },
    },
    ExposedPorts: { '2020/tcp': {} },
  });
  await bridge.start();

  // Puente HTTP (solo tests), por el mismo motivo: un test reinicia Caddy estando conectado a redes de
  // proyectos y, en Docker Desktop, el puerto publicado puede quedarse apuntando a una de esas redes y
  // morir cuando se borra (comprobado). Conserva la cabecera Host. En un dockerd de Linux el puerto
  // publicado del propio Caddy sobrevive a reinicios y borrados de redes (comprobado en dind).
  const httpBridge = await docker.createContainer({
    name: TEST.httpBridgeName,
    Image: TEST.image,
    Entrypoint: ['caddy'],
    Cmd: ['reverse-proxy', '--from', ':8081', '--to', `${TEST.caddyIp}:80`],
    Labels: { 'launchpad.test': 'true' },
    HostConfig: {
      NetworkMode: TEST.controlNetwork,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      PortBindings: { '8081/tcp': [{ HostIp: TEST.publishHost, HostPort: String(TEST.httpPort) }] },
    },
    ExposedPorts: { '8081/tcp': {} },
  });
  await httpBridge.start();
  await waitForCaddy();
  // El puente HTTP también tiene que estar listo (un host desconocido → 404 de la ruta final).
  const deadline = Date.now() + 20_000;
  for (;;) {
    const status = await httpViaCaddy('listo.example').then(
      (r) => r.status,
      () => 0,
    );
    if (status === 404) break;
    if (Date.now() > deadline) throw new Error(`El puente HTTP de Caddy no responde (${status})`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

export async function waitForCaddy(timeoutMs = 20_000): Promise<void> {
  const caddy = testCaddyClient();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await caddy.ping();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

export async function stopTestCaddy(docker: Docker): Promise<void> {
  for (const name of [TEST.adminBridgeName, TEST.httpBridgeName, TEST.caddyName]) {
    await docker
      .getContainer(name)
      .remove({ force: true })
      .catch((error: unknown) => {
        if (!isNotFound(error)) throw error;
      });
  }
  await docker
    .getNetwork(TEST.controlNetwork)
    .remove()
    .catch((error: unknown) => {
      if (!isNotFound(error)) throw error;
    });
}

export interface HttpResult {
  status: number;
  body: string;
  headers: Record<string, string | string[] | undefined>;
}

// Petición a Caddy con la cabecera Host del proyecto (no hace falta DNS para *.lp.test).
export function httpViaCaddy(
  host: string,
  path = '/',
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  const url = new URL(HTTP_URL);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: url.hostname,
        port: url.port,
        path,
        method: 'GET',
        headers: { Host: host, Connection: 'close', ...headers },
        timeout: 5000,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

export function projectHostName(subdomain: string): string {
  return `${subdomain}.${TEST.baseDomain}`;
}

// ¿El Docker de los tests aplica el aislamiento entre redes de Linux? Docker Desktop (WSL2) no lo
// hace (comprobado: sus reglas DROP tienen 0 paquetes), así que ahí se omiten esos tests.
export async function hasNetworkIsolation(docker: Docker): Promise<boolean> {
  const info = (await docker.info()) as { OperatingSystem?: string };
  return !(info.OperatingSystem ?? '').includes('Docker Desktop');
}

// Peticiones continuas a Caddy mientras corre `during`.
export async function underLoad<T>(host: string, during: () => Promise<T>) {
  const results: { status: number; body: string }[] = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      try {
        const res = await httpViaCaddy(host);
        results.push({ status: res.status, body: res.body });
      } catch (error) {
        results.push({ status: 0, body: String(error) });
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  })();
  try {
    const value = await during();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return { value, results };
  } finally {
    running = false;
    await loop;
  }
}
