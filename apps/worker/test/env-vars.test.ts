import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deployment, project, projectEnvVar, type DeploymentRow } from '@launchpad/db';
import { deploymentLogStreamKey } from '@launchpad/shared';
import { encrypt, envVarAad } from '@launchpad/shared/crypto';
import type { CloneFn } from '../src/git';
import { buildArgs, buildEnv } from '../src/docker-build';
import { LogSink, MAX_LINE_CHARS } from '../src/log-sink';
import { processDeployment } from '../src/pipeline';
import { generateDockerfile } from '../src/templates';
import { appContainerName } from '../src/docker-resources';
import { startProject, stopProject } from '../src/runtime';
import { runCommand } from '../src/run-command';
import { httpViaCaddy, projectHostName, underLoad } from './caddy-harness';
import { fixtureClone, insertEnvVar, nodeApp, TEST_KEYS } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Variables de entorno (Fase 5) con Docker y Caddy REALES: el secreto runtime llega al contenedor y
// nunca a la imagen ni a los logs; las variables de build llegan al bundle; «Aplicar» y el rollback
// usan las variables runtime actuales; un valor manipulado no deja arrancar nada.

const ctx = createRuntimeContext();
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());
beforeEach(() => ctx.reset());

const SECRET = `sk_live_${randomBytes(12).toString('hex')}`;
const SECRET_2 = `sk_live_${randomBytes(12).toString('hex')}`;
const PUBLIC = `https://api-${randomBytes(6).toString('hex')}.example.com`;

// App Node que imprime su secreto al arrancar (para probar que se oculta en nuestro log).
function secretApp(tag: string) {
  return nodeApp(tag, "console.log('arrancando con APP_SECRET=' + process.env.APP_SECRET);");
}

async function containerEnv(deploymentId: string): Promise<string[]> {
  const info = await ctx.docker.getContainer(appContainerName(deploymentId)).inspect();
  return info.Config.Env;
}

// Todo lo que Docker sabe de la imagen: configuración e historial completo (como `docker history --no-trunc`).
async function imageMetadata(imageTag: string): Promise<string> {
  const image = ctx.docker.getImage(imageTag);
  const [inspect, history] = await Promise.all([image.inspect(), image.history()]);
  return JSON.stringify(inspect) + JSON.stringify(history);
}

async function streamText(deploymentId: string): Promise<string> {
  const entries = await ctx.redis.xrange(deploymentLogStreamKey(deploymentId), '-', '+');
  return JSON.stringify(entries);
}

async function setVar(projectId: string, name: string, value: string) {
  await ctx.db
    .update(projectEnvVar)
    .set({ valueEnc: encrypt(TEST_KEYS.current, value, envVarAad(projectId, 'runtime', name)) })
    .where(and(eq(projectEnvVar.projectId, projectId), eq(projectEnvVar.name, name)));
  const [proj] = await ctx.db.select().from(project).where(eq(project.id, projectId));
  await ctx.db
    .update(project)
    .set({ envRuntimeVersion: proj!.envRuntimeVersion + 1 })
    .where(eq(project.id, projectId));
}

// Crea el deploy de «Aplicar» igual que la API (POST /api/projects/:id/env/apply).
async function applyRow(running: DeploymentRow) {
  const [row] = await ctx.db
    .insert(deployment)
    .values({
      projectId: running.projectId,
      trigger: 'env',
      sourceDeploymentId: running.id,
      branch: running.branch,
      port: running.port,
      type: running.type,
      healthcheckPath: running.healthcheckPath,
      imageTag: running.imageTag,
      commitSha: running.commitSha,
      envBuildVersion: running.envBuildVersion,
    })
    .returning();
  return row!;
}

const noClone: CloneFn = async () => {
  throw new Error('no debería clonar');
};

describe('variables runtime', () => {
  it('llegan al Env del contenedor, nunca a la imagen ni a los logs', async () => {
    const proj = await ctx.newProject({ subdomain: 'env-runtime' });
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(secretApp('ok')));
    expect(status, dep.log ?? '').toBe('running');

    expect(await containerEnv(dep.id)).toContain(`APP_SECRET=${SECRET}`);
    expect(await imageMetadata(dep.imageTag!)).not.toContain(SECRET);
    expect(dep.log).not.toContain(SECRET);
    expect(dep.log).toContain('Variables runtime: APP_SECRET');
    expect(await streamText(dep.id)).not.toContain(SECRET);
    expect(dep).toMatchObject({ envRuntimeVersion: 1, envBuildVersion: 0 });
    // La app lo imprime al arrancar: en el log de Docker está (es su salida), pero no en el nuestro.
    const out = (
      await ctx.docker.getContainer(appContainerName(dep.id)).logs({ stdout: true })
    ).toString();
    expect(out).toContain(SECRET);
    expect((await httpViaCaddy(projectHostName('env-runtime'))).body).toBe('ok');
  });

  it('si la app no arranca, las líneas de su log se copian ocultando el valor', async () => {
    const proj = await ctx.newProject({ subdomain: 'env-crash' });
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    const crashing = {
      'package.json': JSON.stringify({
        name: 'x',
        private: true,
        scripts: { start: 'node server.js' },
      }),
      'server.js':
        "console.log('fallo con APP_SECRET=' + process.env.APP_SECRET); process.exit(1);",
    };
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(crashing), {
      config: { healthTimeoutSeconds: 8 },
    });
    expect(status).toBe('failed');
    expect(dep.log).toContain('fallo con APP_SECRET=[oculto:APP_SECRET]');
    expect(dep.log).not.toContain(SECRET);
    expect(dep.error).not.toContain(SECRET);
    expect(await streamText(dep.id)).not.toContain(SECRET);
  });

  it('un valor manipulado (otra clave) hace fallar el deploy antes de clonar; la versión anterior sigue', async () => {
    const proj = await ctx.newProject({ subdomain: 'env-tamper' });
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    const v1 = await ctx.deploy(proj.id, fixtureClone(secretApp('v1')));
    expect(v1.status).toBe('running');

    await ctx.db
      .update(projectEnvVar)
      .set({
        valueEnc: encrypt(randomBytes(32), SECRET_2, envVarAad(proj.id, 'runtime', 'APP_SECRET')),
      })
      .where(eq(projectEnvVar.projectId, proj.id));
    const clones: string[] = [];
    const v2 = await ctx.deploy(proj.id, fixtureClone(secretApp('v2'), clones));
    expect(v2.status).toBe('failed');
    expect(clones).toEqual([]);
    expect(v2.dep.error).toMatch(/No se pudo descifrar la variable APP_SECRET/);
    expect(v2.dep.error).not.toContain(SECRET_2);
    expect((await ctx.load(v1.dep.id)).status).toBe('running');
    expect((await httpViaCaddy(projectHostName('env-tamper'))).body).toBe('v1');
  });

  it('cambiar el ámbito en la BD (runtime → build) hace fallar el descifrado: no acaba en la imagen', async () => {
    const proj = await ctx.newProject({ subdomain: 'env-scope' });
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    await ctx.db
      .update(projectEnvVar)
      .set({ scope: 'build' })
      .where(eq(projectEnvVar.projectId, proj.id));
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone('static'));
    expect(status).toBe('failed');
    expect(dep.error).toMatch(/No se pudo descifrar la variable APP_SECRET/);
    expect(dep.imageTag).toBeNull();
  });

  it('sin MASTER_KEY: falla si hay variables y funciona si no las hay', async () => {
    const withVars = await ctx.newProject({ subdomain: 'env-nokey' });
    await insertEnvVar(ctx.db, withVars.id, 'APP_SECRET', 'runtime', SECRET);
    const failed = await ctx.deploy(withVars.id, fixtureClone('static'), { keys: null });
    expect(failed.status).toBe('failed');
    expect(failed.dep.error).toMatch(/el worker no tiene MASTER_KEY/);

    const plain = await ctx.newProject({ subdomain: 'env-nokey-ok' });
    expect((await ctx.deploy(plain.id, fixtureClone('static'), { keys: null })).status).toBe(
      'running',
    );
  });
});

describe('variables de build', () => {
  // App "tipo Vite": `npm run build` escribe dist/index.html con la variable pública, y además intenta
  // leer el secreto runtime (no debe existir durante el build).
  const viteLike = {
    'package.json': JSON.stringify({
      name: 'vite-like',
      private: true,
      scripts: { build: 'node build.js' },
    }),
    'build.js': [
      "const fs = require('node:fs');",
      "fs.mkdirSync('dist', { recursive: true });",
      "console.log('build con VITE_API_URL=' + process.env.VITE_API_URL);",
      "console.log('APP_SECRET en el build: ' + (process.env.APP_SECRET === undefined ? 'no existe' : 'EXISTE'));",
      "fs.writeFileSync('dist/index.html', '<p>' + process.env.VITE_API_URL + '</p>');",
    ].join('\n'),
  };

  it('llegan al bundle, se ocultan en el log y los secretos runtime no llegan al build', async () => {
    const proj = await ctx.newProject({ subdomain: 'env-build' });
    await insertEnvVar(ctx.db, proj.id, 'VITE_API_URL', 'build', PUBLIC);
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(viteLike));
    expect(status, dep.log ?? '').toBe('running');

    expect((await httpViaCaddy(projectHostName('env-build'))).body).toContain(PUBLIC);
    expect(dep.log).toContain('build con VITE_API_URL=[oculto:VITE_API_URL]');
    expect(dep.log).toContain('APP_SECRET en el build: no existe');
    expect(dep.log).toContain('ARG VITE_API_URL');
    expect(dep.log).not.toContain(PUBLIC);
    expect(dep.log).not.toContain(SECRET);
    expect(await streamText(dep.id)).not.toContain(PUBLIC);
    expect(await imageMetadata(dep.imageTag!)).not.toContain(SECRET);
    expect(dep).toMatchObject({ envBuildVersion: 1, envRuntimeVersion: 1 });
  });

  it('con Dockerfile propio: solo las recibe si las declara con ARG, y quedan en docker history', async () => {
    const proj = await ctx.newProject({ subdomain: 'env-dockerfile', port: 8080 });
    await insertEnvVar(ctx.db, proj.id, 'VITE_API_URL', 'build', PUBLIC);
    const repo = {
      Dockerfile: [
        'FROM busybox:1.37',
        'ARG VITE_API_URL',
        'RUN mkdir /www && echo "$VITE_API_URL" > /www/index.html',
        'USER 65534',
        'CMD ["httpd", "-f", "-p", "8080", "-h", "/www"]',
      ].join('\n'),
    };
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(repo));
    expect(status, dep.log ?? '').toBe('running');
    expect((await httpViaCaddy(projectHostName('env-dockerfile'))).body.trim()).toBe(PUBLIC);
    expect(dep.log).toContain('solo recibe las que declare con ARG');
    // Lo que avisa el panel: una variable de build usada en un RUN queda en el historial de la imagen.
    expect(await imageMetadata(dep.imageTag!)).toContain(PUBLIC);
    expect(dep.log).not.toContain(PUBLIC);
  });
});

describe('«Aplicar» y rollback usan las variables runtime ACTUALES', () => {
  it('«Aplicar»: misma imagen, sin clonar, sin peticiones fallidas y con el valor nuevo', async () => {
    const proj = await ctx.newProject({ subdomain: 'env-apply' });
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    const v1 = await ctx.deploy(proj.id, fixtureClone(secretApp('v1')));
    expect(v1.status).toBe('running');
    await setVar(proj.id, 'APP_SECRET', SECRET_2);

    const row = await applyRow(await ctx.load(v1.dep.id));
    const { value: status, results } = await underLoad(projectHostName('env-apply'), () =>
      processDeployment(ctx.deps(noClone), row.id),
    );
    const done = await ctx.load(row.id);
    expect(status, done.log ?? '').toBe('running');
    const failures = results.filter((r) => r.status !== 200);
    expect(failures).toEqual([]);
    expect(done).toMatchObject({ imageTag: v1.dep.imageTag, trigger: 'env', envRuntimeVersion: 2 });
    expect(done.log).toContain('Aplicando las variables actuales');
    expect(await containerEnv(row.id)).toContain(`APP_SECRET=${SECRET_2}`);
    expect(done.log).not.toContain(SECRET_2);
    expect((await ctx.load(v1.dep.id)).status).toBe('stopped');
    const [after] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(after?.autoDeploy).toBe(true);
    console.log(
      `[evidencia] aplicar variables: ${results.length} peticiones, ${failures.length} fallos`,
    );
  });

  it('rollback: la imagen antigua arranca con el secreto actual (uno rotado no vuelve)', async () => {
    const proj = await ctx.newProject({ subdomain: 'env-rollback' });
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    const v1 = await ctx.deploy(proj.id, fixtureClone(secretApp('v1')));
    await setVar(proj.id, 'APP_SECRET', SECRET_2);
    const v2 = await ctx.deploy(proj.id, fixtureClone(secretApp('v2')));
    expect([v1.status, v2.status]).toEqual(['running', 'running']);

    const source = await ctx.load(v1.dep.id);
    const [row] = await ctx.db
      .insert(deployment)
      .values({
        projectId: proj.id,
        trigger: 'rollback',
        sourceDeploymentId: source.id,
        branch: source.branch,
        port: source.port,
        type: source.type,
        healthcheckPath: source.healthcheckPath,
        imageTag: source.imageTag,
        envBuildVersion: source.envBuildVersion,
      })
      .returning();
    expect(await processDeployment(ctx.deps(noClone), row!.id)).toBe('running');
    expect(await containerEnv(row!.id)).toContain(`APP_SECRET=${SECRET_2}`);
    expect(await containerEnv(row!.id)).not.toContain(`APP_SECRET=${SECRET}`);
    expect((await httpViaCaddy(projectHostName('env-rollback'))).body).toBe('v1');
  });

  it('parar y volver a arrancar también toma las variables actuales', async () => {
    const proj = await ctx.newProject({ subdomain: 'env-restart' });
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    const v1 = await ctx.deploy(proj.id, fixtureClone(secretApp('v1')));
    await stopProject(ctx.deps(), proj.id);
    await setVar(proj.id, 'APP_SECRET', SECRET_2);
    const lines: string[] = [];
    await startProject(ctx.deps(), proj.id, {
      info: (m) => lines.push(m),
      line: (l) => lines.push(l),
    });
    expect(await containerEnv(v1.dep.id)).toContain(`APP_SECRET=${SECRET_2}`);
    expect((await ctx.load(v1.dep.id)).envRuntimeVersion).toBe(2);
    expect(lines.join('\n')).not.toContain(SECRET_2);
  });

  it('al volver a arrancar, si la app no arranca, su log se copia ocultando el valor', async () => {
    // Arrancar no pasa por el LogSink del pipeline: startRelease tiene que ocultar por su cuenta.
    const proj = await ctx.newProject({ subdomain: 'env-restart-crash' });
    const app = nodeApp(
      'v1',
      "if (process.env.APP_SECRET) { console.log('fallo con ' + process.env.APP_SECRET); process.exit(1); }",
    );
    const v1 = await ctx.deploy(proj.id, fixtureClone(app));
    expect(v1.status).toBe('running');
    await stopProject(ctx.deps(), proj.id);
    await insertEnvVar(ctx.db, proj.id, 'APP_SECRET', 'runtime', SECRET);
    const lines: string[] = [];
    await expect(
      startProject(ctx.deps(undefined, { config: { healthTimeoutSeconds: 8 } }), proj.id, {
        info: (m) => lines.push(m),
        line: (l) => lines.push(l),
      }),
    ).rejects.toThrow(/no está lista/);
    expect(lines.join('\n')).toContain('fallo con [oculto:APP_SECRET]');
    expect(lines.join('\n')).not.toContain(SECRET);
  });
});

describe('unitarios: LogSink', () => {
  // Redis falso: solo hace falta que acepte las escrituras.
  const fakeRedis = {
    multi: () => ({ xadd: () => ({ expire: () => ({ exec: async () => [] }) }) }),
  } as unknown as ConstructorParameters<typeof LogSink>[0];

  it('oculta ANTES de truncar: un valor partido por el límite de línea no deja ni un trozo', () => {
    const sink = new LogSink(fakeRedis, 'dep');
    sink.addSecrets([{ name: 'APP_SECRET', value: SECRET }]);
    sink.line(`${'x'.repeat(MAX_LINE_CHARS - 4)}${SECRET}`);
    expect(sink.text()).not.toContain(SECRET.slice(0, 4));
  });

  it('oculta aunque el valor llegue partido por códigos de color ANSI', () => {
    const sink = new LogSink(fakeRedis, 'dep');
    sink.addSecrets([{ name: 'APP_SECRET', value: SECRET }]);
    sink.line(`token ${SECRET.slice(0, 5)}\x1b[0m${SECRET.slice(5)}`);
    expect(sink.text()).toBe('token [oculto:APP_SECRET]');
  });
});

describe('MASTER_KEY nunca llega a los procesos hijos', () => {
  it('ni a git ni a docker buildx (con variables de build incluidas)', async () => {
    const saved = { current: process.env.MASTER_KEY, previous: process.env.MASTER_KEY_PREVIOUS };
    process.env.MASTER_KEY = 'clave-maestra-que-no-debe-salir';
    process.env.MASTER_KEY_PREVIOUS = 'clave-anterior-que-no-debe-salir';
    try {
      const { gitEnv } = await import('../src/git');
      const script =
        "console.log([process.env.MASTER_KEY, process.env.MASTER_KEY_PREVIOUS, process.env.VITE_X].join('|'))";
      for (const env of [buildEnv([{ name: 'VITE_X', value: 'publica' }]), gitEnv()]) {
        const out: string[] = [];
        const result = await runCommand(process.execPath, ['-e', script], {
          env,
          onLine: (l) => out.push(l),
        });
        expect(result.code).toBe(0);
        expect(out.join('\n')).not.toContain('no-debe-salir');
      }
      const out: string[] = [];
      await runCommand(process.execPath, ['-e', script], {
        env: buildEnv([{ name: 'VITE_X', value: 'publica' }]),
        onLine: (l) => out.push(l),
      });
      expect(out).toEqual(['||publica']);
    } finally {
      for (const [key, value] of [
        ['MASTER_KEY', saved.current],
        ['MASTER_KEY_PREVIOUS', saved.previous],
      ] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('unitarios: build args', () => {
  it('--build-arg NOMBRE sin valor: el valor nunca va en los argumentos', () => {
    const args = buildArgs({
      contextDir: '/ctx',
      dockerfile: '/ctx/Dockerfile',
      tag: 't',
      labels: {},
      buildVars: [{ name: 'VITE_X', value: PUBLIC }],
      onLine: () => {},
    });
    expect(args).toContain('VITE_X');
    expect(args[args.indexOf('VITE_X') - 1]).toBe('--build-arg');
    expect(args.join(' ')).not.toContain(PUBLIC);
  });

  it('una variable de build no puede pisar la configuración de docker ni del sistema', () => {
    for (const name of ['DOCKER_HOST', 'BUILDX_BUILDER', 'PATH', 'Path', 'TMPDIR']) {
      expect(() => buildEnv([{ name, value: 'x' }])).toThrow();
    }
  });

  it('la plantilla declara ARG solo antes del paso de build', () => {
    const detection = {
      type: 'node' as const,
      packageManager: 'npm' as const,
      hasLockfile: false,
      yarnBerry: false,
      hasBuild: true,
      hasStart: false,
    };
    const content = generateDockerfile(detection, 3000, ['VITE_A', 'VITE_B']);
    expect(content).toContain(['ARG VITE_A', 'ARG VITE_B', 'RUN npm run build'].join('\n'));
    const noBuild = generateDockerfile({ ...detection, hasBuild: false, hasStart: true }, 3000, [
      'VITE_A',
    ]);
    expect(noBuild).not.toContain('ARG');
  });
});
