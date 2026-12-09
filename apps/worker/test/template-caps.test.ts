import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Docker from 'dockerode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildAppContainerSpec } from '../src/container-spec';
import { execIn } from '../src/docker-exec';
import { CADDY_IMAGE, generateDockerfile } from '../src/templates';

// Las plantillas que sirven ficheros con Caddy (sitio estático y apps Node con solo "build") arrancadas
// con la especificación REAL de las apps (CapDrop ALL, no-new-privileges, init, usuario 65534) y, además,
// raíz de solo lectura. En la VM, el binario de caddy de la imagen base tenía cap_net_bind_service=ep y
// el contenedor no llegaba a arrancar ("exec caddy failed: Operation not permitted"). La imagen actual de
// caddy:2-alpine trae =p (sin el bit effective), que el kernel sí ejecuta: por eso el resto de tests,
// en Docker Desktop y en el CI, pasaban. Aquí la base se fuerza al PEOR caso (=ep) para que el test no
// dependa de la versión de la imagen oficial que haya en cada máquina.

const docker = new Docker();
const RUN = randomUUID().slice(0, 8);
const WORST_BASE = `lp-test/caddy-ep:${RUN}`;
const NETWORK = `lp-capt-${RUN}`;
const PORT = 8080;
const images: string[] = [];
const containers: string[] = [];
const dirs: string[] = [];

function build(tag: string, dockerfile: string, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'lp-caps-'));
  dirs.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  writeFileSync(join(dir, 'Dockerfile.lp'), dockerfile);
  execFileSync(
    'docker',
    ['buildx', 'build', '--load', '-t', tag, '-f', join(dir, 'Dockerfile.lp'), dir],
    {
      stdio: 'pipe',
    },
  );
  images.push(tag);
}

function onWorstBase(dockerfile: string): string {
  expect(dockerfile).toContain(`FROM ${CADDY_IMAGE}\n`);
  return dockerfile.replace(`FROM ${CADDY_IMAGE}\n`, `FROM ${WORST_BASE}\n`);
}

async function fileCaps(image: string): Promise<string> {
  return execFileSync(
    'docker',
    ['run', '--rm', '--entrypoint', 'getcap', image, '/usr/bin/caddy'],
    {
      encoding: 'utf8',
    },
  ).trim();
}

// Arranca la imagen con la especificación real de las apps y devuelve el estado HTTP de la raíz.
async function runRestricted(
  image: string,
): Promise<{ status: string; logs: string; restarts: number }> {
  const deploymentId = randomUUID();
  const spec = buildAppContainerSpec({
    projectId: randomUUID(),
    deploymentId,
    imageTag: image,
    port: PORT,
    network: NETWORK,
    limits: { cpus: 0.5, memoryMb: 256, pidsLimit: 128 },
    healthcheck: null,
    env: [],
  });
  spec.HostConfig = { ...spec.HostConfig, ReadonlyRootfs: true, Tmpfs: { '/tmp': 'rw,size=16m' } };
  const container = await docker.createContainer(spec);
  containers.push(container.id);
  await container.start();

  let status = '';
  for (let i = 0; i < 30 && !status.includes(' 200 '); i++) {
    const info = await container.inspect();
    if (info.State.Running) {
      const res = await execIn(docker, container.id, [
        'wget',
        '-S',
        '-q',
        '-T',
        '2',
        '-O',
        '/dev/null',
        `http://127.0.0.1:${PORT}/`,
      ]).catch(() => null);
      // wget -S escribe la cabecera de la respuesta ("HTTP/1.1 200 OK") en stderr.
      status = res ? res.stderr + res.stdout : '';
    }
    if (!status.includes(' 200 ')) await new Promise((r) => setTimeout(r, 500));
  }
  const info = await container.inspect();
  const logs = (await container.logs({ stdout: true, stderr: true })).toString('utf8');
  return { status, logs, restarts: info.RestartCount };
}

beforeAll(async () => {
  await docker.createNetwork({ Name: NETWORK, Driver: 'bridge' });
  build(
    WORST_BASE,
    `FROM ${CADDY_IMAGE}\nRUN setcap cap_net_bind_service=+ep /usr/bin/caddy\n`,
    {},
  );
  expect(await fileCaps(WORST_BASE)).toMatch(/cap_net_bind_service=ep/);
}, 300_000);

afterAll(async () => {
  for (const id of containers)
    await docker
      .getContainer(id)
      .remove({ force: true })
      .catch(() => {});
  await docker
    .getNetwork(NETWORK)
    .remove()
    .catch(() => {});
  for (const tag of images.reverse())
    await docker
      .getImage(tag)
      .remove({ force: true })
      .catch(() => {});
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('plantillas con Caddy: arrancan sin capacidades (CapDrop ALL, no-new-privileges)', () => {
  it('SEGURIDAD: sitio estático sobre una base con cap_net_bind_service=ep → responde 200', async () => {
    const tag = `lp-test/caps-static:${RUN}`;
    build(tag, onWorstBase(generateDockerfile({ type: 'static' }, PORT)), {
      'index.html': '<h1>estático sin capacidades</h1>',
    });
    const { status, logs, restarts } = await runRestricted(tag);
    expect(logs).not.toContain('Operation not permitted');
    expect(restarts).toBe(0);
    expect(status, logs).toContain(' 200 ');
    expect(await fileCaps(tag)).toBe('');
  });

  it('SEGURIDAD: app Node con solo "build" (sirve dist/ con Caddy) sobre la misma base → responde 200', async () => {
    const tag = `lp-test/caps-spa:${RUN}`;
    const dockerfile = generateDockerfile(
      {
        type: 'node',
        packageManager: 'npm',
        hasLockfile: false,
        yarnBerry: false,
        hasBuild: true,
        hasStart: false,
      },
      PORT,
    );
    build(tag, onWorstBase(dockerfile), {
      'package.json': JSON.stringify({
        name: 'spa',
        private: true,
        scripts: { build: 'mkdir -p dist && echo "<h1>spa</h1>" > dist/index.html' },
      }),
    });
    const { status, logs, restarts } = await runRestricted(tag);
    expect(logs).not.toContain('Operation not permitted');
    expect(restarts).toBe(0);
    expect(status, logs).toContain(' 200 ');
    expect(await fileCaps(tag)).toBe('');
  });

  it('con la base oficial actual, la imagen generada tampoco conserva capacidades de fichero', async () => {
    const tag = `lp-test/caps-official:${RUN}`;
    build(tag, generateDockerfile({ type: 'static' }, PORT), { 'index.html': 'ok' });
    expect(await fileCaps(tag)).toBe('');
  });
});
