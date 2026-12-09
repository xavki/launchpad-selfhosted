import type Docker from 'dockerode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { managedDbContainerName } from '@launchpad/shared';
import { appContainerName, dbNetworkName, projectNetworkName } from '../src/docker-resources';
import { createManagedDb } from '../src/managed-db';
import { demux } from '../src/health';
import { hasNetworkIsolation, TEST } from './caddy-harness';
import { fixtureClone, insertManagedDb, nodeApp, TEST_KEYS } from './helpers';
import { createRuntimeContext } from './runtime-context';

// ¿Qué puede alcanzar una app desplegada? Se ejecutan comandos DENTRO del contenedor de la app real
// (como haría un código malicioso o comprometido) contra la Admin API de Caddy, un servicio de datos
// en otra red (como Postgres/Redis de Launchpad), otra app y el host.
//
// Los que dependen del aislamiento entre redes de Docker en Linux se omiten en Docker Desktop, que
// NO lo aplica (comprobado: ver docs/security.md). Se ejecutan en el CI y en un dockerd de Linux (dind).

const ctx = createRuntimeContext();
let isolation = false;
let appA: { id: string; container: string };
let appB: { id: string; container: string; ip: string };
let dataIp = '';
let caddyAppIp = '';
// Fase 7: BD gestionada de cada proyecto (A y B) y su IP en su red interna.
let dbA = { name: '', ip: '' };
let dbB = { name: '', ip: '' };
const DATA_NETWORK = 'lp-test-data';
const DATA_CONTAINER = 'lp-test-data-redis';

async function exec(docker: Docker, container: string, cmd: string[]) {
  const execution = await docker
    .getContainer(container)
    .exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const stream = await execution.start({});
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve());
    stream.on('error', reject);
  });
  const { ExitCode } = await execution.inspect();
  return { code: ExitCode ?? -1, output: demux(Buffer.concat(chunks)) };
}

// TCP connect desde la app: 0 = alcanzable.
async function canConnect(host: string, port: number) {
  return canConnectFrom(appA.container, host, port);
}

async function canConnectFrom(container: string, host: string, port: number) {
  const result = await exec(ctx.docker, container, ['nc', '-z', '-w', '2', host, String(port)]);
  return result.code === 0;
}

beforeAll(async () => {
  await ctx.setup();
  await ctx.reset();
  isolation = await hasNetworkIsolation(ctx.docker);
  console.log(`[evidencia] este Docker aplica el aislamiento entre redes: ${isolation}`);
  const a = await ctx.newProject({ subdomain: 'iso-a' });
  const b = await ctx.newProject({ subdomain: 'iso-b' });
  // Cada proyecto con su BD gestionada (Fase 7), creada antes del deploy para que la app se conecte.
  const dbDeps = {
    db: ctx.db,
    docker: ctx.docker,
    keys: TEST_KEYS,
    dbConfig: ctx.deps().config.db,
  };
  for (const id of [a.id, b.id]) {
    await insertManagedDb(ctx.db, id);
    expect(await createManagedDb(dbDeps, id)).toBe('ready');
  }
  const dbIp = async (id: string) =>
    (await ctx.docker.getContainer(managedDbContainerName(id)).inspect()).NetworkSettings.Networks[
      dbNetworkName(id)
    ]!.IPAddress;
  dbA = { name: managedDbContainerName(a.id), ip: await dbIp(a.id) };
  dbB = { name: managedDbContainerName(b.id), ip: await dbIp(b.id) };
  const depA = await ctx.deploy(a.id, fixtureClone(nodeApp('A')));
  const depB = await ctx.deploy(b.id, fixtureClone(nodeApp('B')));
  expect(depA.status).toBe('running');
  expect(depB.status).toBe('running');
  appA = { id: a.id, container: appContainerName(depA.dep.id) };
  const infoB = await ctx.docker.getContainer(appContainerName(depB.dep.id)).inspect();
  appB = {
    id: b.id,
    container: infoB.Name.slice(1),
    ip: infoB.NetworkSettings.Networks[projectNetworkName(b.id)]!.IPAddress,
  };
  const caddy = await ctx.docker.getContainer(TEST.caddyName).inspect();
  caddyAppIp = caddy.NetworkSettings.Networks[projectNetworkName(a.id)]!.IPAddress;

  // "Servicio de datos" en su propia red, como Postgres/Redis de Launchpad en producción.
  await ctx.docker
    .getContainer(DATA_CONTAINER)
    .remove({ force: true })
    .catch(() => {});
  await ctx.docker
    .getNetwork(DATA_NETWORK)
    .remove()
    .catch(() => {});
  await ctx.docker.createNetwork({ Name: DATA_NETWORK, Labels: { 'launchpad.test': 'true' } });
  const data = await ctx.docker.createContainer({
    name: DATA_CONTAINER,
    Image: 'busybox:1.37',
    Cmd: ['sh', '-c', 'while true; do echo PONG | nc -l -p 6379; done'],
    Labels: { 'launchpad.test': 'true' },
    HostConfig: { NetworkMode: DATA_NETWORK },
  });
  await data.start();
  dataIp = (await data.inspect()).NetworkSettings.Networks[DATA_NETWORK]!.IPAddress;
}, 300_000);

afterAll(async () => {
  await ctx.docker
    .getContainer(DATA_CONTAINER)
    .remove({ force: true })
    .catch(() => {});
  await ctx.docker
    .getNetwork(DATA_NETWORK)
    .remove()
    .catch(() => {});
  await ctx.reset();
  await ctx.teardown();
});

describe('aislamiento de las apps (siempre)', () => {
  it('la Admin API de Caddy NO escucha en la IP de Caddy dentro de la red de la app', async () => {
    expect(await canConnect(caddyAppIp, 2019)).toBe(false);
    // En cambio el proxy (puerto 80) sí: es el único camino de entrada previsto.
    expect(await canConnect(caddyAppIp, 80)).toBe(true);
  });

  it('el nombre de otra app no resuelve desde esta red (DNS de Docker por red)', async () => {
    const result = await exec(ctx.docker, appA.container, ['nslookup', appB.container]);
    expect(result.output).not.toContain(appB.ip);
  });

  it('el socket de Docker no existe dentro de la app y la app no tiene montajes', async () => {
    const result = await exec(ctx.docker, appA.container, ['ls', '/var/run/docker.sock']);
    expect(result.code).not.toBe(0);
    const info = await ctx.docker.getContainer(appA.container).inspect();
    expect(info.Mounts).toEqual([]);
  });

  it('la app no es root y no tiene capacidades efectivas', async () => {
    const id = await exec(ctx.docker, appA.container, ['id', '-u']);
    expect(id.output.trim()).not.toBe('0');
    const caps = await exec(ctx.docker, appA.container, ['sh', '-c', 'grep CapEff /proc/1/status']);
    expect(caps.output).toMatch(/CapEff:\s+0{16}/);
    const nnp = await exec(ctx.docker, appA.container, [
      'sh',
      '-c',
      'grep NoNewPrivs /proc/1/status',
    ]);
    expect(nnp.output).toMatch(/NoNewPrivs:\s+1/);
  });
});

describe('aislamiento entre redes (Linux; omitido en Docker Desktop)', () => {
  it('NO llega a la Admin API de Caddy por la red de control', async ({ skip }) => {
    if (!isolation) skip('Docker Desktop no aplica el aislamiento entre redes');
    expect(await canConnect(TEST.caddyIp, 2019)).toBe(false);
  });

  it('NO llega a un servicio de datos en otra red (como Postgres/Redis de Launchpad)', async ({
    skip,
  }) => {
    if (!isolation) skip('Docker Desktop no aplica el aislamiento entre redes');
    expect(await canConnect(dataIp, 6379)).toBe(false);
  });

  it('NO llega a otra app por su IP', async ({ skip }) => {
    if (!isolation) skip('Docker Desktop no aplica el aislamiento entre redes');
    expect(await canConnect(appB.ip, 8080)).toBe(false);
  });

  it('NO llega a los contenedores reales de Postgres/Redis que haya en este Docker', async ({
    skip,
  }) => {
    if (!isolation) skip('Docker Desktop no aplica el aislamiento entre redes');
    const containers = await ctx.docker.listContainers();
    const targets = containers
      // Menos la BD gestionada de la propia app A (a esa sí debe llegar: es la suya).
      .filter(
        (c) =>
          /postgres|redis/.test(c.Image) &&
          c.Names[0] !== `/${DATA_CONTAINER}` &&
          c.Names[0] !== `/${dbA.name}`,
      )
      .flatMap((c) =>
        Object.values(c.NetworkSettings.Networks).map((n) => ({
          ip: n.IPAddress,
          port: c.Image.includes('redis') ? 6379 : 5432,
        })),
      )
      .filter((t) => t.ip);
    for (const target of targets)
      expect(await canConnect(target.ip, target.port), target.ip).toBe(false);
    console.log(`[evidencia] Postgres/Redis reales probados desde la app: ${targets.length}`);
  });
});

describe('BD gestionada (Fase 7)', () => {
  it('la app llega a SU base de datos por nombre (control positivo)', async () => {
    expect(await canConnect(dbA.name, 5432)).toBe(true);
  });

  it('la BD solo está en su red interna; ni Caddy ni la otra app están en ella', async () => {
    const info = await ctx.docker.getContainer(dbA.name).inspect();
    expect(Object.keys(info.NetworkSettings.Networks)).toEqual([dbNetworkName(appA.id)]);
    expect(info.HostConfig.PortBindings ?? {}).toEqual({});
    const net = await ctx.docker.getNetwork(dbNetworkName(appA.id)).inspect();
    expect(net.Internal).toBe(true);
    const members = Object.values(net.Containers ?? {}).map((c) => c.Name);
    expect(members).not.toContain(TEST.caddyName);
    expect(members).not.toContain(appB.container);
    expect(members.sort()).toEqual([appA.container, dbA.name].sort());
  });

  it('el nombre de la BD de otro proyecto no resuelve desde esta app', async () => {
    const result = await exec(ctx.docker, appA.container, ['nslookup', dbB.name]);
    expect(result.output).not.toContain(dbB.ip);
  });

  it('NO llega a la BD de otro proyecto por su IP', async ({ skip }) => {
    if (!isolation) skip('Docker Desktop no aplica el aislamiento entre redes');
    expect(await canConnect(dbB.ip, 5432)).toBe(false);
  });

  it('un contenedor ajeno en otra red NO llega a la BD por su IP', async ({ skip }) => {
    if (!isolation) skip('Docker Desktop no aplica el aislamiento entre redes');
    expect(await canConnectFrom(DATA_CONTAINER, dbA.ip, 5432)).toBe(false);
  });

  it('la BD no tiene salida: ni a Internet ni a la pasarela de la red de la app', async ({
    skip,
  }) => {
    if (!isolation) skip('Docker Desktop no aplica el aislamiento entre redes');
    expect(await canConnectFrom(dbA.name, '1.1.1.1', 53)).toBe(false);
    const gateway = (await ctx.docker.getNetwork(projectNetworkName(appA.id)).inspect()).IPAM
      ?.Config?.[0]?.Gateway;
    if (gateway) expect(await canConnectFrom(dbA.name, gateway, 80)).toBe(false);
    expect(await canConnectFrom(dbA.name, caddyAppIp, 80)).toBe(false);
  });
});
