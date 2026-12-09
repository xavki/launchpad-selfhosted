import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appContainerName } from '../src/docker-resources';
import { httpViaCaddy, projectHostName } from './caddy-harness';
import { fixtureClone, insertEnvVar } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Una app desplegada llega a una base de datos EXTERNA (por Internet) con DATABASE_URL como variable
// runtime: la red de la app tiene salida a Internet aunque esté aislada de las demás redes.
//
// Opcional: necesita una base de datos real accesible por Internet, así que solo se ejecuta con
//   LP_TEST_EXTERNAL_DATABASE_URL=postgres://usuario:clave@host:5432/bd
// (En el CI no se define: no dependemos de un servicio externo.)

const url = process.env.LP_TEST_EXTERNAL_DATABASE_URL;
const ctx = createRuntimeContext();

describe.skipIf(!url)('base de datos externa por Internet', () => {
  beforeAll(() => ctx.setup());
  afterAll(() => ctx.teardown());
  beforeEach(() => ctx.reset());

  it('la app consulta la BD con el DATABASE_URL inyectado y el valor no sale en los logs', async () => {
    const proj = await ctx.newProject({ subdomain: 'external-db' });
    await insertEnvVar(ctx.db, proj.id, 'DATABASE_URL', 'runtime', url!);
    const app = {
      'package.json': JSON.stringify({
        name: 'external-db',
        private: true,
        scripts: { start: 'node server.js' },
        dependencies: { postgres: '3.4.7' },
      }),
      'server.js': [
        "const http = require('node:http');",
        "const postgres = require('postgres');",
        'const sql = postgres(process.env.DATABASE_URL, { max: 1, connect_timeout: 10 });',
        'http.createServer(async (req, res) => {',
        '  try {',
        '    const [row] = await sql`select current_database() as db, version() as version`;',
        "    res.end('db-ok:' + row.db + ':' + row.version.split(' ').slice(0, 2).join(' '));",
        '  } catch (error) {',
        "    res.end('db-error:' + (error.code || error.message));",
        '  }',
        '}).listen(Number(process.env.PORT));',
      ].join('\n'),
    };
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(app));
    expect(status, dep.log ?? '').toBe('running');

    const res = await httpViaCaddy(projectHostName('external-db'));
    console.log(`[evidencia] respuesta de la app: ${res.body}`);
    expect(res.body).toMatch(/^db-ok:/);

    const info = await ctx.docker.getContainer(appContainerName(dep.id)).inspect();
    expect(info.Config.Env).toContain(`DATABASE_URL=${url}`);
    expect(dep.log).not.toContain(url!);
    expect(dep.log).not.toContain(new URL(url!).password);
  });
});
