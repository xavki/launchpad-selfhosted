import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import type { Socket } from 'node:net';
import { eq, sql } from 'drizzle-orm';
import { externalNetwork, externalRoute, externalRouteAudit } from '@launchpad/db';
import { caddyIpInSubnet, externalNetworkName } from '@launchpad/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { externalRouteId, routeUpstream } from '../src/caddy';
import { EXT_NETWORK_ROLE, reconcileExternalRoutes } from '../src/external-routes';
import { sameRoute } from '../src/reconcile';
import { HTTP_URL, httpViaCaddy, projectHostName, TEST } from './caddy-harness';
import { createRuntimeContext } from './runtime-context';

// Rutas externas con Docker, Caddy y Postgres REALES: red dedicada (interna, sin IP en el host, Caddy en
// la .2), validación del destino contra el DNS de Caddy, cabeceras, streaming sin búfer y WebSockets.

const ctx = createRuntimeContext();
const RUN = randomBytes(3).toString('hex');
const SLUG = `t${RUN}`;
const NET = externalNetworkName(SLUG);
const UPSTREAM = `ext-up-${RUN}`;
const DECOY = `ext-decoy-${RUN}`;
const SUB = `ext-${RUN}`;
const HOST = projectHostName(SUB);
const logs: string[] = [];
const log = (m: string) => logs.push(m);

// Servidor del "servicio externo": cabeceras recibidas, respuesta en trozos espaciados y eco por WebSocket.
const UPSTREAM_SCRIPT = `
const http = require('http'); const crypto = require('crypto');
const s = http.createServer((req, res) => {
  if (req.url === '/stream') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('primero\\n');
    setTimeout(() => res.end('segundo\\n'), 2500);
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(req.headers));
});
s.on('upgrade', (req, socket) => {
  const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n');
  socket.on('data', (buf) => {
    const len = buf[1] & 0x7f; const mask = buf.subarray(2, 6); const payload = Buffer.from(buf.subarray(6, 6 + len));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    const out = Buffer.from('eco:' + payload.toString());
    socket.write(Buffer.concat([Buffer.from([0x81, out.length]), out]));
  });
});
s.listen(8080);
`;

async function removeContainer(name: string) {
  await ctx.docker
    .getContainer(name)
    .remove({ force: true })
    .catch(() => {});
}

async function cleanupDocker() {
  await removeContainer(UPSTREAM);
  await removeContainer(DECOY);
  const net = await ctx.docker
    .getNetwork(NET)
    .inspect()
    .catch(() => null);
  if (net) {
    for (const id of Object.keys(net.Containers ?? {}))
      await ctx.docker
        .getNetwork(NET)
        .disconnect({ Container: id, Force: true })
        .catch(() => {});
    await ctx.docker
      .getNetwork(NET)
      .remove()
      .catch(() => {});
  }
}

async function resetExternal() {
  for (const route of await ctx.caddy.listRoutes()) {
    const id = (route as { '@id'?: string })['@id'];
    if (id?.startsWith('lp-external-')) await ctx.caddy.deleteRoute(id);
  }
  await ctx.db.execute(
    sql`TRUNCATE external_route, external_network, external_route_audit RESTART IDENTITY CASCADE`,
  );
}

async function addRoute(overrides: Partial<typeof externalRoute.$inferInsert> = {}) {
  await ctx.db.insert(externalNetwork).values({ name: SLUG }).onConflictDoNothing();
  const [row] = await ctx.db
    .insert(externalRoute)
    .values({
      subdomain: SUB,
      network: SLUG,
      upstreamHost: UPSTREAM,
      upstreamPort: 8080,
      ...overrides,
    })
    .returning();
  return row!;
}

async function loadRoute(id: string) {
  const [row] = await ctx.db.select().from(externalRoute).where(eq(externalRoute.id, id));
  return row!;
}

async function startUpstream() {
  const container = await ctx.docker.createContainer({
    name: UPSTREAM,
    Image: 'node:24-alpine',
    User: 'node',
    Cmd: ['node', '-e', UPSTREAM_SCRIPT],
    Labels: { 'launchpad.test': 'true' },
    HostConfig: { CapDrop: ['ALL'], SecurityOpt: ['no-new-privileges:true'] },
  });
  await container.start();
  // Como hace el compose del servicio de destino: se une a la red externa que creó el worker.
  await ctx.docker.getNetwork(NET).connect({ Container: container.id });
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

const reconcile = () => reconcileExternalRoutes(ctx.deps(), log);

beforeAll(async () => {
  execFileSync('docker', ['pull', '-q', 'node:24-alpine'], { stdio: 'pipe' });
  await ctx.setup();
  // Otros ficheros de tests pueden dejar proyectos en la BD (el CI los ejecuta en otro orden).
  await ctx.reset();
  await cleanupDocker();
  await resetExternal();
});
afterAll(async () => {
  await resetExternal();
  await cleanupDocker();
  await ctx.teardown();
});
beforeEach(() => {
  logs.length = 0;
});

describe('rutas externas: red dedicada y destino', () => {
  let routeId = '';

  it('crea la red interna, sin IP en el host, con la subred guardada y Caddy en la .2; el destino aún no está → pendiente', async () => {
    const row = await addRoute();
    routeId = row.id;
    const result = await reconcile();
    expect(result).toMatchObject({ applied: 0, errors: 1 });

    const [net] = await ctx.db.select().from(externalNetwork).where(eq(externalNetwork.name, SLUG));
    expect(net!.subnet).toMatch(/^10\.211\.\d+\.0\/24$/);
    const info = await ctx.docker.getNetwork(NET).inspect();
    expect(info.Internal).toBe(true);
    expect(info.Options!['com.docker.network.bridge.gateway_mode_ipv4']).toBe('isolated');
    expect(info.IPAM!.Config![0]).toMatchObject({
      Subnet: net!.subnet,
      IPRange: net!.subnet!.replace('.0/24', '.128/25'),
    });
    expect(info.Labels).toMatchObject({
      'launchpad.managed': 'true',
      'launchpad.role': EXT_NETWORK_ROLE,
      'launchpad.ext-network': SLUG,
    });
    const caddy = await ctx.docker.getContainer(TEST.caddyName).inspect();
    expect(info.Containers![caddy.Id]!.IPv4Address).toBe(`${caddyIpInSubnet(net!.subnet!)}/24`);

    // Sin destino conectado: ni ruta en Caddy ni falsa sensación de que funciona.
    expect(await ctx.caddy.getRoute(externalRouteId(routeId))).toBeNull();
    const loaded = await loadRoute(routeId);
    expect(loaded.appliedAt).toBeNull();
    expect(loaded.error).toContain('no está conectado');
  });

  it('con el destino en la red: ruta aplicada y servida por Caddy; solo Caddy y el destino en la red', async () => {
    await startUpstream();
    expect(await reconcile()).toMatchObject({ applied: 1, errors: 0 });
    const loaded = await loadRoute(routeId);
    expect(loaded.error).toBeNull();
    expect(loaded.appliedAt).not.toBeNull();

    const res = await httpViaCaddy(HOST, '/');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toHaveProperty('host', HOST);

    const info = await ctx.docker.getNetwork(NET).inspect();
    const names = Object.values(info.Containers ?? {})
      .map((c) => c.Name)
      .sort();
    expect(names).toEqual([TEST.caddyName, UPSTREAM].sort());
  });

  it('SEGURIDAD: X-Forwarded-For = IP de quien conecta con Caddy; las cabeceras de IP falsas no llegan', async () => {
    const res = await httpViaCaddy(HOST, '/', {
      'X-Forwarded-For': '6.6.6.6',
      'X-Real-IP': '6.6.6.6',
      Forwarded: 'for=6.6.6.6',
      'CF-Connecting-IP': '6.6.6.6',
    });
    const headers = JSON.parse(res.body) as Record<string, string>;
    expect(headers['x-forwarded-for']).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(headers['x-forwarded-for']).not.toContain('6.6.6.6');
    expect(headers['x-real-ip']).toBeUndefined();
    expect(headers.forwarded).toBeUndefined();
    expect(headers['cf-connecting-ip']).toBeUndefined();
  });

  it('la ruta vuelve de Caddy igual: una segunda reconciliación no la reescribe (cada escritura corta el SSE)', async () => {
    const current = await ctx.caddy.getRoute(externalRouteId(routeId));
    expect(routeUpstream(current)).toBe(`${UPSTREAM}:8080`);
    expect(current?.handle[0]).toMatchObject({ flush_interval: -1 });
    const again = await reconcile();
    expect(again).toMatchObject({ applied: 1, errors: 0, changed: 0 });
    const third = await reconcile();
    expect(third.changed).toBe(0);
    expect(sameRoute(current, await ctx.caddy.getRoute(externalRouteId(routeId)))).toBe(true);
  });

  it('streaming sin búfer: el primer trozo llega antes de que el destino termine la respuesta', async () => {
    const url = new URL(HTTP_URL);
    const firstChunkMs = await new Promise<number>((resolve, reject) => {
      const start = Date.now();
      const req = request(
        { host: url.hostname, port: url.port, path: '/stream', headers: { Host: HOST } },
        (res) => {
          res.once('data', () => {
            resolve(Date.now() - start);
            res.destroy();
          });
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(firstChunkMs).toBeLessThan(1500);
  });

  it('WebSocket: el upgrade pasa por Caddy y el eco vuelve', async () => {
    const url = new URL(HTTP_URL);
    const key = randomBytes(16).toString('base64');
    const reply = await new Promise<string>((resolve, reject) => {
      const req = request({
        host: url.hostname,
        port: url.port,
        path: '/ws',
        headers: {
          Host: HOST,
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': key,
        },
      });
      req.on('upgrade', (res, socket: Socket) => {
        const expected = createHash('sha1')
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest('base64');
        if (res.headers['sec-websocket-accept'] !== expected) reject(new Error('accept inválido'));
        socket.on('data', (buf: Buffer) => {
          const len = buf[1]! & 0x7f;
          resolve(buf.subarray(2, 2 + len).toString());
          socket.destroy();
        });
        const payload = Buffer.from('hola');
        const mask = randomBytes(4);
        const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]!));
        socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
      });
      req.on('response', (res) => reject(new Error(`sin upgrade: ${res.statusCode}`)));
      req.on('error', reject);
      req.setTimeout(5000, () => req.destroy(new Error('timeout')));
      req.end();
    });
    expect(reply).toBe('eco:hola');
  });

  it('si Caddy pierde la red (p. ej. al recrearlo), la reconciliación lo vuelve a conectar con su .2', async () => {
    const caddy = await ctx.docker.getContainer(TEST.caddyName).inspect();
    await ctx.docker.getNetwork(NET).disconnect({ Container: caddy.Id, Force: true });
    const result = await reconcile();
    expect(result.applied).toBe(1);
    const [net] = await ctx.db.select().from(externalNetwork).where(eq(externalNetwork.name, SLUG));
    const info = await ctx.docker.getNetwork(NET).inspect();
    expect(info.Containers![caddy.Id]!.IPv4Address).toBe(`${caddyIpInSubnet(net!.subnet!)}/24`);
    expect((await httpViaCaddy(HOST, '/')).status).toBe(200);
  });

  it('SEGURIDAD: si el nombre del destino existe también en otra red de Caddy, la ruta se retira', async () => {
    // Un contenedor en la red de control de Caddy que también responde al nombre del destino.
    const decoy = await ctx.docker.createContainer({
      name: DECOY,
      Image: 'busybox:1.37',
      Cmd: ['sleep', '600'],
      Labels: { 'launchpad.test': 'true' },
      HostConfig: { NetworkMode: TEST.controlNetwork },
      NetworkingConfig: { EndpointsConfig: { [TEST.controlNetwork]: { Aliases: [UPSTREAM] } } },
    });
    await decoy.start();
    try {
      const result = await reconcile();
      expect(result.errors).toBe(1);
      expect(await ctx.caddy.getRoute(externalRouteId(routeId))).toBeNull();
      expect((await loadRoute(routeId)).error).toContain('otra red de Caddy');
    } finally {
      await removeContainer(DECOY);
    }
    expect(await reconcile()).toMatchObject({ applied: 1, errors: 0 });
  });

  it('un proyecto con el mismo subdominio gana: la ruta externa no se publica', async () => {
    await ctx.newProject({ subdomain: SUB });
    try {
      const result = await reconcile();
      expect(result.errors).toBe(1);
      expect(await ctx.caddy.getRoute(externalRouteId(routeId))).toBeNull();
      expect((await loadRoute(routeId)).error).toContain('proyecto');
    } finally {
      await ctx.reset();
    }
    expect(await reconcile()).toMatchObject({ applied: 1, errors: 0 });
  });

  it('borrada en la BD: sin auditoría de borrado solo se avisa; con ella se retira. La red no se borra: Caddy se desconecta', async () => {
    await ctx.db.delete(externalRoute).where(eq(externalRoute.id, routeId));
    await reconcile();
    expect(await ctx.caddy.getRoute(externalRouteId(routeId))).not.toBeNull();
    expect(logs.some((l) => l.includes('no se borran automáticamente'))).toBe(true);

    // Un «deleted» de OTRA ruta no autoriza nada.
    await ctx.db.insert(externalRouteAudit).values({
      routeId: '0b1e2c3d-4f50-4a61-8b72-9c8d7e6f5a4b',
      subdomain: SUB,
      action: 'deleted',
      detail: 'otra',
    });
    await reconcile();
    expect(await ctx.caddy.getRoute(externalRouteId(routeId))).not.toBeNull();

    // Lo que escribe la API al borrar desde el panel.
    await ctx.db
      .insert(externalRouteAudit)
      .values({ routeId, subdomain: SUB, action: 'deleted', detail: 'borrada' });
    await reconcile();
    expect(await ctx.caddy.getRoute(externalRouteId(routeId))).toBeNull();
    expect((await httpViaCaddy(HOST, '/')).status).toBe(404);

    const info = await ctx.docker.getNetwork(NET).inspect();
    const caddy = await ctx.docker.getContainer(TEST.caddyName).inspect();
    expect(info.Containers?.[caddy.Id]).toBeUndefined();
    expect(Object.values(info.Containers ?? {}).map((c) => c.Name)).toEqual([UPSTREAM]);
  });

  it('SEGURIDAD: una red con ese nombre que no es de Launchpad no se toca', async () => {
    await cleanupDocker();
    await resetExternal();
    await ctx.docker.createNetwork({ Name: NET, Labels: { 'launchpad.test': 'true' } });
    const row = await addRoute();
    const result = await reconcile();
    expect(result.errors).toBe(1);
    expect((await loadRoute(row.id)).error).toContain('no la gestiona Launchpad');
    const info = await ctx.docker.getNetwork(NET).inspect();
    expect(Object.keys(info.Containers ?? {})).toEqual([]);
  });
});
