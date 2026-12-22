import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appContainerName, projectNetworkName } from '../src/docker-resources';
import { httpViaCaddy, projectHostName } from './caddy-harness';
import { fixtureClone, nodeApp } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Ejecución con Docker y Caddy REALES: build, arranque, healthcheck, cambio de ruta y peticiones
// HTTP de verdad a través de Caddy.

const ctx = createRuntimeContext();
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());
beforeEach(() => ctx.reset());

describe('deploy de principio a fin', () => {
  it('sitio estático: queda running, Caddy lo sirve en su subdominio y el contenedor está endurecido', async () => {
    const proj = await ctx.newProject({ subdomain: 'estatico' });
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone('static'));
    expect(status, dep.log ?? '').toBe('running');
    expect(dep).toMatchObject({
      status: 'running',
      healthCheck: 'generated',
      containerName: appContainerName(dep.id),
      error: null,
    });
    expect(dep.runningAt).not.toBeNull();

    const res = await httpViaCaddy(projectHostName('estatico'));
    expect(res.status).toBe(200);
    expect(res.body).toContain('sitio estático de prueba');

    // Inspección del contenedor REAL.
    const info = await ctx.docker.getContainer(appContainerName(dep.id)).inspect();
    expect(info.HostConfig.CapDrop).toEqual(['ALL']);
    expect(info.HostConfig.SecurityOpt).toContain('no-new-privileges:true');
    expect(info.HostConfig.Privileged).toBe(false);
    expect(info.HostConfig.Memory).toBe(256 * 1024 * 1024);
    expect(info.HostConfig.MemorySwap).toBe(256 * 1024 * 1024);
    expect(info.HostConfig.NanoCpus).toBe(500_000_000);
    expect(info.HostConfig.PidsLimit).toBe(128);
    expect(info.HostConfig.RestartPolicy?.Name).toBe('unless-stopped');
    expect(info.HostConfig.PortBindings ?? {}).toEqual({});
    expect(info.HostConfig.Binds ?? []).toEqual([]);
    expect(info.Mounts).toEqual([]);
    expect(info.HostConfig.NetworkMode).toBe(projectNetworkName(proj.id));
    expect(Object.keys(info.NetworkSettings.Networks)).toEqual([projectNetworkName(proj.id)]);
    expect(info.Config.Labels).toMatchObject({
      'launchpad.managed': 'true',
      'launchpad.role': 'app',
      'launchpad.project': proj.id,
      'launchpad.deployment': dep.id,
    });
    // El proceso no corre como root (uid real visto desde el host).
    const top = (await ctx.docker.getContainer(info.Id).top()) as {
      Titles: string[];
      Processes: string[][];
    };
    const col = top.Titles.findIndex((t) => t === 'UID' || t === 'USER');
    expect(top.Processes.every((p) => p[col] !== 'root' && p[col] !== '0')).toBe(true);
  });

  it('servidor Node con start', async () => {
    const proj = await ctx.newProject({ subdomain: 'nodeapp' });
    const { status, dep } = await ctx.deploy(proj.id, fixtureClone(nodeApp('hola desde node')));
    expect(status, dep.log ?? '').toBe('running');
    expect((await httpViaCaddy(projectHostName('nodeapp'))).body).toBe('hola desde node');
  });
});

// Peticiones continuas a Caddy mientras corre `during`. Devuelve todas las respuestas en orden.
async function underLoad<T>(host: string, during: () => Promise<T>) {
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
    // Unas cuantas peticiones más tras el cambio (y tras parar el viejo).
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return { value, results };
  } finally {
    running = false;
    await loop;
  }
}

const crashingApp = nodeApp('nunca', 'process.exit(1);');
const erroringApp = {
  'package.json': JSON.stringify({ scripts: { start: 'node s.js' } }),
  's.js':
    "require('node:http').createServer((q, r) => { r.statusCode = 500; r.end('mal'); }).listen(Number(process.env.PORT));",
};
const echoHeadersApp = {
  'package.json': JSON.stringify({ scripts: { start: 'node s.js' } }),
  's.js':
    "require('node:http').createServer((q, r) => r.end(JSON.stringify(q.headers))).listen(Number(process.env.PORT));",
};

describe('cambio de versión sin caída', () => {
  it('v1 → v2: ninguna petición falla durante el cambio y al final solo queda v2', async () => {
    const proj = await ctx.newProject({ subdomain: 'zerodown' });
    const v1 = await ctx.deploy(proj.id, fixtureClone(nodeApp('v1')));
    expect(v1.status, v1.dep.log ?? '').toBe('running');

    const { value: v2, results } = await underLoad(projectHostName('zerodown'), () =>
      ctx.deploy(proj.id, fixtureClone(nodeApp('v2'))),
    );
    expect(v2.status, v2.dep.log ?? '').toBe('running');

    const failures = results.filter((r) => r.status !== 200);
    expect(failures, JSON.stringify(failures.slice(0, 3))).toEqual([]);
    expect(results.length).toBeGreaterThan(20);
    // Primero v1, luego v2, sin volver atrás.
    const bodies = results.map((r) => r.body);
    const firstV2 = bodies.indexOf('v2');
    expect(firstV2).toBeGreaterThan(0);
    expect(bodies.slice(0, firstV2).every((b) => b === 'v1')).toBe(true);
    expect(bodies.slice(firstV2).every((b) => b === 'v2')).toBe(true);

    // BD: v1 stopped, v2 running. Docker: solo el contenedor de v2. La imagen de v1 se conserva.
    const old = await ctx.load(v1.dep.id);
    expect(old.status).toBe('stopped');
    expect(old.stoppedAt).not.toBeNull();
    await expect(ctx.docker.getContainer(appContainerName(v1.dep.id)).inspect()).rejects.toThrow();
    await ctx.docker.getImage(v1.dep.imageTag!).inspect();
    console.log(
      `[evidencia] cambio v1→v2: ${results.length} peticiones, ${failures.length} fallos, primera v2 en la #${firstV2 + 1}`,
    );
  });

  it.each([
    ['se cae al arrancar', crashingApp, /se reinició|se detuvo/],
    ['responde 500 (healthcheck HTTP falla)', erroringApp, /healthcheck/],
  ])('si la v2 %s, el deploy falla y la v1 sigue sirviendo', async (_caso, files, error) => {
    const proj = await ctx.newProject({ subdomain: 'keepold' });
    const v1 = await ctx.deploy(proj.id, fixtureClone(nodeApp('v1 estable')));
    expect(v1.status).toBe('running');

    const { value: v2, results } = await underLoad(projectHostName('keepold'), () =>
      ctx.deploy(proj.id, fixtureClone(files), { config: { healthTimeoutSeconds: 8 } }),
    );
    expect(v2.status).toBe('failed');
    expect(v2.dep.error).toMatch(error);
    expect(v2.dep.imageTag).not.toBeNull(); // la imagen sí se construyó
    const bad = results.filter((r) => r.status !== 200 || r.body !== 'v1 estable');
    expect(bad).toEqual([]);
    expect((await ctx.load(v1.dep.id)).status).toBe('running');
    await expect(ctx.docker.getContainer(appContainerName(v2.dep.id)).inspect()).rejects.toThrow();
    expect((await httpViaCaddy(projectHostName('keepold'))).body).toBe('v1 estable');
    console.log(
      `[evidencia] v2 que ${_caso}: ${results.length} peticiones durante el intento, todas 200 con v1`,
    );
  });
});

describe('Dockerfiles propios', () => {
  it('sin HEALTHCHECK: comprobación HTTP de disponibilidad con la sonda', async () => {
    const proj = await ctx.newProject({ subdomain: 'custom-http' });
    const { status, dep } = await ctx.deploy(proj.id, fixtureClone('dockerfile-http'));
    expect(status, dep.log ?? '').toBe('running');
    expect(dep.healthCheck).toBe('http-probe');
    expect(dep.log).toContain('Comprobación de disponibilidad: petición HTTP');
    expect((await httpViaCaddy(projectHostName('custom-http'))).body).toContain(
      'dockerfile http fixture',
    );
    // La sonda no deja contenedores.
    const probes = await ctx.docker.listContainers({
      all: true,
      filters: { label: ['launchpad.role=probe'] },
    });
    expect(probes).toEqual([]);
  });

  it('una portada que no termina de enviarse (un flujo de eventos) también está lista', async () => {
    const proj = await ctx.newProject({ subdomain: 'sin-fin' });
    const server = "res.write('hola'); setInterval(() => res.write('.'), 500);";
    const files = {
      Dockerfile:
        'FROM node:24-alpine\nUSER node\nCOPY server.js /server.js\nCMD ["node", "/server.js"]\n',
      'server.js': `require('node:http').createServer((req, res) => { ${server} }).listen(8080);`,
    };
    const { status, dep } = await ctx.deploy(proj.id, fixtureClone(files), {
      config: { healthTimeoutSeconds: 20 },
    });
    expect(status, dep.log ?? '').toBe('running');
    expect(dep.healthCheck).toBe('http-probe');
  }, 90_000);

  it('con HEALTHCHECK: se usa el del repo (con nuestro ritmo de arranque)', async () => {
    const proj = await ctx.newProject({ subdomain: 'custom-hc' });
    const { status, dep } = await ctx.deploy(proj.id, fixtureClone('dockerfile-healthcheck'));
    expect(status, dep.log ?? '').toBe('running');
    expect(dep.healthCheck).toBe('image');
    const info = await ctx.docker.getContainer(appContainerName(dep.id)).inspect();
    expect(info.Config.Healthcheck?.Test?.join(' ')).toContain('wget -q -O /dev/null');
    expect(info.Config.Healthcheck?.StartInterval).toBe(1_000_000_000);
  });

  it('un proceso que no habla HTTP no se publica (disponibilidad, no solo supervivencia)', async () => {
    const proj = await ctx.newProject({ subdomain: 'not-http' });
    const files = { Dockerfile: 'FROM busybox:1.37\nUSER 65534\nCMD ["sleep", "3600"]\n' };
    const { status, dep } = await ctx.deploy(proj.id, fixtureClone(files), {
      config: { healthTimeoutSeconds: 6 },
    });
    expect(status).toBe('failed');
    expect(dep.error).toMatch(/no respondió por HTTP/);
    expect((await httpViaCaddy(projectHostName('not-http'))).status).toBe(404);
  });

  it('si la sonda no puede ejecutarse, se avisa y solo se comprueba la supervivencia', async () => {
    const proj = await ctx.newProject({ subdomain: 'liveness' });
    const { status, dep } = await ctx.deploy(proj.id, fixtureClone('dockerfile-http'), {
      config: { probeImage: 'launchpad-no-existe/sonda:0' },
    });
    expect(status, dep.log ?? '').toBe('running');
    expect(dep.healthCheck).toBe('liveness');
    expect(dep.log).toContain('solo se comprobará la supervivencia');
    expect(dep.log).toContain('NO comprueba disponibilidad HTTP');
  });

  it.each(['root', '0', 'root:root', '0:0', 'root:0', '0:root', '00'])(
    'SEGURIDAD: rechaza una imagen con USER "%s"',
    async (user) => {
      const proj = await ctx.newProject();
      const files = { Dockerfile: `FROM busybox:1.37\nUSER ${user}\nCMD ["sleep", "3600"]\n` };
      const { status, dep } = await ctx.deploy(proj.id, fixtureClone(files));
      expect(status).toBe('failed');
      expect(dep.error).toMatch(/se ejecuta como root/);
      const containers = await ctx.docker.listContainers({
        all: true,
        filters: { label: [`launchpad.project=${proj.id}`] },
      });
      expect(containers).toEqual([]);
    },
  );

  it('SEGURIDAD: rechaza una imagen sin USER (Docker usaría root)', async () => {
    const proj = await ctx.newProject();
    const { status, dep } = await ctx.deploy(proj.id, fixtureClone('dockerfile-ok'));
    expect(status).toBe('failed');
    expect(dep.error).toMatch(/se ejecuta como root \(USER "sin definir"\)/);
    // El build sí se hizo, pero no se ejecutó nada.
    expect(dep.log).toMatch(/RUN echo "construyendo fixture"/);
  });

  it('SEGURIDAD: un usuario con otro nombre pero uid 0 se detecta al ejecutar (docker top)', async () => {
    const proj = await ctx.newProject();
    // "toor" con uid 0: el nombre no es root, pero el proceso sí.
    const files = {
      Dockerfile: [
        'FROM busybox:1.37',
        'RUN echo "toor:x:0:0::/:/bin/sh" >> /etc/passwd',
        'USER toor',
        'CMD ["sh", "-c", "exec httpd -f -p \\"$PORT\\" -h /"]',
        '',
      ].join('\n'),
    };
    const { status, dep } = await ctx.deploy(proj.id, fixtureClone(files));
    expect(status, dep.log ?? '').toBe('failed');
    expect(dep.error).toMatch(/root \(uid 0\)/);
  });
});

describe('Caddy', () => {
  it('sobrescribe X-Forwarded-For y quita cabeceras de IP falsificables', async () => {
    const proj = await ctx.newProject({ subdomain: 'headers' });
    expect((await ctx.deploy(proj.id, fixtureClone(echoHeadersApp))).status).toBe('running');
    const res = await httpViaCaddy(projectHostName('headers'), '/', {
      'X-Forwarded-For': '6.6.6.6',
      'X-Real-IP': '6.6.6.6',
      Forwarded: 'for=6.6.6.6',
    });
    const headers = JSON.parse(res.body) as Record<string, string>;
    expect(headers['x-forwarded-for']).not.toContain('6.6.6.6');
    expect(headers['x-forwarded-for']).toMatch(/^[\d.]+$|^[0-9a-f:]+$/);
    expect(headers['x-real-ip']).toBeUndefined();
    expect(headers.forwarded).toBeUndefined();
    console.log(
      `[evidencia] X-Forwarded-For enviado=6.6.6.6 recibido por la app=${headers['x-forwarded-for']}`,
    );
  });

  it('un host desconocido recibe 404 y la ruta del panel sigue en la configuración', async () => {
    expect((await httpViaCaddy(projectHostName('no-existe'))).status).toBe(404);
    expect((await httpViaCaddy('otro-dominio.example')).status).toBe(404);
    const ids = (await ctx.caddy.listRoutes()).map((r) => (r as { '@id'?: string })['@id']);
    expect(ids).toContain('lp-panel');
    expect(ids.at(-1)).toBe('lp-fallback');
  });
});
