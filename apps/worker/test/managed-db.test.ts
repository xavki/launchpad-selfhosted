import type Docker from 'dockerode';
import { eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { alert, managedDatabase, project } from '@launchpad/db';
import {
  databaseUrl,
  managedDbContainerName,
  managedDbVolumeName,
  MANAGED_DB_IMAGE,
} from '@launchpad/shared';
import { encrypt, managedDbPasswordAad } from '@launchpad/shared/crypto';
import { Alerter } from '../src/alerts';
import { ContainerWatcher } from '../src/container-watcher';
import { assertSafeDbSpec, buildDbContainerSpec, DB_DATA_DIR } from '../src/db-spec';
import { handleDbJob } from '../src/db-jobs';
import type { BackupConfig } from '../src/db-backup';
import {
  appContainerName,
  dbNetworkName,
  OwnershipError,
  projectNetworkName,
  removeDbVolume,
} from '../src/docker-resources';
import { demux } from '../src/health';
import { KeyedLock } from '../src/lock';
import {
  createManagedDb,
  deleteManagedDb,
  ensureDbContainer,
  psqlAdmin,
  type ManagedDbDeps,
} from '../src/managed-db';
import { reconcileAll } from '../src/reconcile';
import { cleanupProject } from '../src/runtime';
import { classify } from '../src/services';
import { fixtureClone, insertEnvVar, insertManagedDb, TEST_KEYS } from './helpers';
import { createRuntimeContext } from './runtime-context';

// PostgreSQL gestionado (Fase 7a): crear, inyectar, aislamiento básico, borrado, reconciliación y
// propiedad. Con Docker, Postgres y Caddy reales. El aislamiento entre redes (que Docker Desktop no aplica)
// está en isolation.test.ts.

const ctx = createRuntimeContext();

function dbDeps(): ManagedDbDeps & { backup: BackupConfig } {
  const deps = ctx.deps();
  return {
    db: ctx.db,
    docker: ctx.docker,
    keys: TEST_KEYS,
    dbConfig: deps.config.db,
    backup: deps.config.backup,
  };
}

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

// Cliente psql en un contenedor efímero conectado SOLO a la red de la BD: comprueba la contraseña de
// verdad (por la red se exige scram-sha-256; la confianza es solo local).
async function psqlOverNetwork(projectId: string, url: string, query: string) {
  const name = `lp-test-psql-${Math.random().toString(16).slice(2, 8)}`;
  const network = dbNetworkName(projectId);
  const container = await ctx.docker.createContainer({
    name,
    Image: MANAGED_DB_IMAGE,
    User: '70:70',
    Env: [`URL=${url}`],
    Entrypoint: ['sh', '-c', `psql "$URL" -X -t -A -c "${query}"`],
    Labels: { 'launchpad.test': 'true' },
    HostConfig: { NetworkMode: network },
  });
  try {
    await container.start();
    const { StatusCode } = (await container.wait()) as { StatusCode: number };
    const logs = demux((await container.logs({ stdout: true, stderr: true })) as unknown as Buffer);
    return { code: StatusCode, output: logs.trim() };
  } finally {
    await container.remove({ force: true }).catch(() => {});
  }
}

// App que, al recibir una petición, abre una conexión TCP con el host de DATABASE_URL y responde.
function dbProbeApp(): Record<string, string> {
  return {
    'package.json': JSON.stringify({
      name: 'db-probe',
      private: true,
      scripts: { start: 'node server.js' },
    }),
    'server.js': [
      "const http = require('node:http');",
      "const net = require('node:net');",
      'http.createServer((req, res) => {',
      '  const url = process.env.DATABASE_URL ? new URL(process.env.DATABASE_URL) : null;',
      "  if (!url) return res.end('sin-url');",
      '  const socket = net.connect(5432, url.hostname);',
      "  socket.on('connect', () => { res.end('db-ok:' + url.username + '@' + url.hostname); socket.destroy(); });",
      "  socket.on('error', () => res.end('db-error'));",
      '}).listen(Number(process.env.PORT));',
    ].join('\n'),
  };
}

beforeAll(() => ctx.setup(), 120_000);
afterAll(() => ctx.teardown(), 120_000);
beforeEach(() => ctx.reset(), 120_000);

describe('especificación del contenedor de la BD (sin Docker)', () => {
  const input = {
    projectId: '11111111-1111-4111-8111-111111111111',
    image: MANAGED_DB_IMAGE,
    uid: 70,
    network: 'ld-111111111111',
    volume: 'lp-dbdata-x',
    cpus: 0.5,
    memoryMb: 256,
    pidsLimit: 128,
    superuserPassword: 'x'.repeat(43),
  };
  const expected = { network: input.network, volume: input.volume, uid: 70 };

  it('sin root, sin capacidades, solo lectura, solo su volumen y su red, sin puertos', () => {
    const spec = buildDbContainerSpec(input);
    expect(() => assertSafeDbSpec(spec, expected)).not.toThrow();
    expect(spec.User).toBe('70:70');
    expect(spec.HostConfig?.ReadonlyRootfs).toBe(true);
    expect(spec.HostConfig?.Mounts).toEqual([
      { Type: 'volume', Source: input.volume, Target: DB_DATA_DIR },
    ]);
    expect(spec.HostConfig?.PortBindings).toBeUndefined();
    expect(spec.Labels).toMatchObject({
      'launchpad.role': 'db',
      'launchpad.project': input.projectId,
    });
  });

  it.each([
    [
      'puerto publicado',
      (s: Docker.ContainerCreateOptions) =>
        (s.HostConfig!.PortBindings = { '5432/tcp': [{ HostPort: '5432' }] }),
    ],
    ['bind del host', (s: Docker.ContainerCreateOptions) => (s.HostConfig!.Binds = ['/etc:/x'])],
    [
      'red de la app o de Caddy',
      (s: Docker.ContainerCreateOptions) => (s.HostConfig!.NetworkMode = 'lp-111111111111'),
    ],
    [
      'otra red además de la suya',
      (s: Docker.ContainerCreateOptions) =>
        (s.NetworkingConfig!.EndpointsConfig!['lp-111111111111'] = {}),
    ],
    ['root', (s: Docker.ContainerCreateOptions) => (s.User = '0:0')],
    [
      'sistema de ficheros escribible',
      (s: Docker.ContainerCreateOptions) => (s.HostConfig!.ReadonlyRootfs = false),
    ],
    ['privilegiado', (s: Docker.ContainerCreateOptions) => (s.HostConfig!.Privileged = true)],
    [
      'montaje extra',
      (s: Docker.ContainerCreateOptions) =>
        s.HostConfig!.Mounts!.push({ Type: 'bind', Source: '/var/run/docker.sock', Target: '/s' }),
    ],
  ])('rechaza: %s', (_label, mutate) => {
    const spec = buildDbContainerSpec(input);
    mutate(spec);
    expect(() => assertSafeDbSpec(spec, expected)).toThrow(/insegura/);
  });

  it('la BD se clasifica como «launchpad-db» solo con sus etiquetas Y su nombre exacto', () => {
    const id = input.projectId;
    const labels = { 'launchpad.managed': 'true', 'launchpad.role': 'db', 'launchpad.project': id };
    expect(classify(managedDbContainerName(id), labels, ['launchpad-*'])).toBe('launchpad-db');
    expect(classify('lp-db-otra', labels, ['launchpad-*'])).toBe('external');
    expect(classify(managedDbContainerName(id), {}, ['launchpad-*'])).toBe('external');
  });
});

describe('ciclo de vida con Docker real', () => {
  it('crear: contenedor endurecido, red interna propia, volumen, rol de la app sin superusuario', async () => {
    const proj = await ctx.newProject();
    const password = await insertManagedDb(ctx.db, proj.id);
    expect(await createManagedDb(dbDeps(), proj.id)).toBe('ready');

    const [row] = await ctx.db
      .select()
      .from(managedDatabase)
      .where(eq(managedDatabase.projectId, proj.id));
    expect(row).toMatchObject({ status: 'ready', error: null });
    expect(row!.pgVersion).toMatch(/^17\./);
    // Con inyección: la app tiene «cambios sin aplicar» desde que la BD está lista.
    expect((await ctx.loadProject(proj.id)).envRuntimeVersion).toBe(1);

    const name = managedDbContainerName(proj.id);
    const info = await ctx.docker.getContainer(name).inspect();
    expect(info.Config.User).toBe('70:70');
    expect(info.HostConfig.CapDrop).toEqual(['ALL']);
    expect(info.HostConfig.ReadonlyRootfs).toBe(true);
    expect(info.HostConfig.PortBindings ?? {}).toEqual({});
    expect(Object.keys(info.NetworkSettings.Networks)).toEqual([dbNetworkName(proj.id)]);
    const net = await ctx.docker.getNetwork(dbNetworkName(proj.id)).inspect();
    expect(net.Internal).toBe(true);
    const vol = await ctx.docker.getVolume(managedDbVolumeName(proj.id)).inspect();
    expect(vol.Labels).toMatchObject({
      'launchpad.role': 'db-volume',
      'launchpad.project': proj.id,
    });

    expect((await exec(ctx.docker, name, ['id', '-u'])).output.trim()).toBe('70');
    const caps = await exec(ctx.docker, name, ['sh', '-c', 'grep CapEff /proc/1/status']);
    expect(caps.output).toMatch(/CapEff:\s+0{16}/);
    expect(
      await psqlAdmin(
        ctx.docker,
        name,
        "SELECT rolsuper::text || rolcreatedb::text || rolcreaterole::text FROM pg_roles WHERE rolname = 'app';",
      ),
    ).toBe('falsefalsefalse');

    // La URL funciona por la red de la BD; con otra contraseña, no.
    const ok = await psqlOverNetwork(
      proj.id,
      databaseUrl(proj.id, password),
      'select current_user',
    );
    expect(ok).toMatchObject({ code: 0, output: 'app' });
    const wrong = await psqlOverNetwork(proj.id, databaseUrl(proj.id, 'x'.repeat(43)), 'select 1');
    expect(wrong.code).not.toBe(0);
    expect(wrong.output).toMatch(/password authentication failed/);
    // El rol de la app no puede ejecutar programas del servidor (COPY ... PROGRAM es de superusuario).
    const program = await psqlOverNetwork(
      proj.id,
      databaseUrl(proj.id, password),
      "COPY (select 1) TO PROGRAM 'id'",
    );
    expect(program.code).not.toBe(0);
  });

  it('la app recibe la URL, se conecta a la red de la BD (y solo a la suya) y la URL sale oculta en los logs', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id);
    await createManagedDb(dbDeps(), proj.id);
    const { dep, status } = await ctx.deploy(proj.id, fixtureClone(dbProbeApp()));
    expect(status).toBe('running');
    const app = appContainerName(dep.id);
    const info = await ctx.docker.getContainer(app).inspect();
    expect(Object.keys(info.NetworkSettings.Networks).sort()).toEqual(
      [dbNetworkName(proj.id), projectNetworkName(proj.id)].sort(),
    );
    const res = await exec(ctx.docker, app, ['wget', '-qO-', 'http://127.0.0.1:8080/']);
    expect(res.output).toBe(`db-ok:app@${managedDbContainerName(proj.id)}`);
    expect(dep.log).toContain('Variables runtime: DATABASE_URL');
    expect(dep.envRuntimeVersion).toBe(1);

    // Una app que imprime su URL y muere: en el log del deploy, la URL (y la contraseña) ocultas.
    const leaky = await ctx.newProject();
    const password = await insertManagedDb(ctx.db, leaky.id);
    await createManagedDb(dbDeps(), leaky.id);
    const failed = await ctx.deploy(
      leaky.id,
      fixtureClone({
        'package.json': JSON.stringify({
          name: 'leaky',
          private: true,
          scripts: { start: 'node server.js' },
        }),
        'server.js':
          "console.log('url=' + process.env.DATABASE_URL); console.log('pw=' + new URL(process.env.DATABASE_URL).password); process.exit(1);",
      }),
    );
    expect(failed.status).toBe('failed');
    expect(failed.dep.log).toContain('url=');
    expect(failed.dep.log).not.toContain(password);
  });

  it('sin inyección: la app se conecta a la red pero no recibe la URL; con una variable del mismo nombre, no arranca', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id, { inject: false });
    await createManagedDb(dbDeps(), proj.id);
    const { dep } = await ctx.deploy(proj.id, fixtureClone(dbProbeApp()));
    const res = await exec(ctx.docker, appContainerName(dep.id), [
      'wget',
      '-qO-',
      'http://127.0.0.1:8080/',
    ]);
    expect(res.output).toBe('sin-url');

    // Defensa en profundidad (la API ya lo impide): misma variable del usuario y de la BD → no arranca.
    const clash = await ctx.newProject();
    await insertManagedDb(ctx.db, clash.id);
    await createManagedDb(dbDeps(), clash.id);
    await insertEnvVar(ctx.db, clash.id, 'DATABASE_URL', 'runtime', 'postgres://otra');
    const failed = await ctx.deploy(clash.id, fixtureClone(dbProbeApp()));
    expect(failed.status).toBe('failed');
    expect(failed.dep.error).toMatch(/DATABASE_URL existe a la vez/);
  });

  it('reconciliación: si alguien borra el contenedor, se recrea sobre el mismo volumen (sin perder datos) y avisa', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id);
    await createManagedDb(dbDeps(), proj.id);
    const name = managedDbContainerName(proj.id);
    await psqlAdmin(
      ctx.docker,
      name,
      'CREATE TABLE t (id int); INSERT INTO t SELECT generate_series(1, 42);',
      'app',
    );
    await ctx.docker.getContainer(name).remove({ force: true });

    const sent: string[] = [];
    const alerter = new Alerter({
      db: ctx.db,
      keys: TEST_KEYS,
      webhookUrl: null,
      panelUrl: null,
      log: (m) => sent.push(m),
    });
    await reconcileAll({ ...ctx.deps(), alerter, dbLocks: new KeyedLock() }, () => {});
    const { waitDbReady } = await import('../src/managed-db');
    await waitDbReady(ctx.docker, name);
    expect(await psqlAdmin(ctx.docker, name, 'SELECT count(*) FROM t;', 'app')).toBe('42');
    const alerts = await ctx.db.select().from(alert).where(eq(alert.projectId, proj.id));
    expect(alerts.map((a) => a.kind)).toEqual(['db_down']);
  });

  it('borrar la BD: retira contenedor, volumen y red, borra la fila y la app tiene cambios sin aplicar', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id);
    await createManagedDb(dbDeps(), proj.id);
    await ctx.db
      .update(managedDatabase)
      .set({ status: 'deleting' })
      .where(eq(managedDatabase.projectId, proj.id));
    const before = (await ctx.loadProject(proj.id)).envRuntimeVersion;
    expect(
      await handleDbJob(
        { ...dbDeps(), locks: new KeyedLock() },
        { kind: 'db-delete', projectId: proj.id, finalBackup: false },
        () => {},
      ),
    ).toBe('deleted');
    expect(
      await ctx.docker
        .getContainer(managedDbContainerName(proj.id))
        .inspect()
        .catch(() => null),
    ).toBeNull();
    expect(
      await ctx.docker
        .getVolume(managedDbVolumeName(proj.id))
        .inspect()
        .catch(() => null),
    ).toBeNull();
    expect(
      await ctx.docker
        .getNetwork(dbNetworkName(proj.id))
        .inspect()
        .catch(() => null),
    ).toBeNull();
    expect(
      await ctx.db.select().from(managedDatabase).where(eq(managedDatabase.projectId, proj.id)),
    ).toEqual([]);
    expect((await ctx.loadProject(proj.id)).envRuntimeVersion).toBe(before + 1);
  });

  it('borrar la BD a la vez que se cambia su inyección: ninguna de las dos se queda esperando a la otra', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id, { status: 'deleting', inject: true });
    const waiting = sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    let deleting: Promise<string> | undefined;
    // Lo que hace la API al cambiar la inyección: primero el proyecto y después su BD.
    await ctx.db.transaction(async (tx) => {
      await tx.select().from(project).where(eq(project.id, proj.id)).for('update');
      deleting = deleteManagedDb(dbDeps(), proj.id);
      deleting.catch(() => {}); // si falla, lo dice el expect del final
      await expect.poll(async () => (await ctx.db.execute(waiting)).length).toBe(1);
      await tx
        .update(managedDatabase)
        .set({ envName: 'OTRA_URL' })
        .where(eq(managedDatabase.projectId, proj.id));
    });
    expect(await deleting).toBe('deleted');
  });

  it('un borrado que no se pidió (estado distinto de deleting) no toca nada', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id);
    await createManagedDb(dbDeps(), proj.id);
    expect(await deleteManagedDb(dbDeps(), proj.id)).toMatch(/^ignored/);
    expect(await ctx.docker.getVolume(managedDbVolumeName(proj.id)).inspect()).toBeTruthy();
  });

  it('borrar el proyecto: la limpieza retira también la BD', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id);
    await createManagedDb(dbDeps(), proj.id);
    await ctx.db.delete(project).where(eq(project.id, proj.id));
    const result = await cleanupProject({ ...ctx.deps(), dbLocks: new KeyedLock() }, proj.id);
    expect(result.database).toBe(true);
    expect(
      await ctx.docker
        .getVolume(managedDbVolumeName(proj.id))
        .inspect()
        .catch(() => null),
    ).toBeNull();
  });

  it('rotar la contraseña: la anterior deja de valer y la nueva funciona', async () => {
    const proj = await ctx.newProject();
    const old = await insertManagedDb(ctx.db, proj.id);
    await createManagedDb(dbDeps(), proj.id);
    const fresh = 'N'.repeat(43);
    await ctx.db
      .update(managedDatabase)
      .set({
        operation: 'rotate',
        appPasswordEnc: encrypt(TEST_KEYS.current, fresh, managedDbPasswordAad(proj.id)),
      })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(
      await handleDbJob(
        { ...dbDeps(), locks: new KeyedLock() },
        { kind: 'db-rotate', projectId: proj.id, deploymentId: null },
        () => {},
      ),
    ).toBe('rotated');
    expect((await psqlOverNetwork(proj.id, databaseUrl(proj.id, old), 'select 1')).code).not.toBe(
      0,
    );
    expect((await psqlOverNetwork(proj.id, databaseUrl(proj.id, fresh), 'select 1')).code).toBe(0);
    const [row] = await ctx.db
      .select()
      .from(managedDatabase)
      .where(eq(managedDatabase.projectId, proj.id));
    expect(row!.operation).toBeNull();
  });

  it('contraseña cifrada para OTRO proyecto (AAD distinta): la BD no se crea', async () => {
    const proj = await ctx.newProject();
    const other = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id);
    await ctx.db
      .update(managedDatabase)
      .set({
        appPasswordEnc: encrypt(TEST_KEYS.current, 'Z'.repeat(43), managedDbPasswordAad(other.id)),
      })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(await createManagedDb(dbDeps(), proj.id)).toMatch(/^failed: No se pudo descifrar/);
  });
});

// El contenedor ajeno usa busybox:1.37 sin pasar por buildImage: hay que tenerlo en caché nosotros
// mismos (a diferencia de MANAGED_DB_IMAGE, que sí se pull-ea en el flujo real que se está probando).
async function ensureImage(image: string) {
  const exists = await ctx.docker
    .getImage(image)
    .inspect()
    .then(
      () => true,
      () => false,
    );
  if (exists) return;
  const stream = await ctx.docker.pull(image);
  await new Promise((resolve) => ctx.docker.modem.followProgress(stream, resolve));
}

describe('propiedad: nunca se toca lo que no es de Launchpad', () => {
  it('un contenedor ajeno con el nombre de la BD no se usa ni se borra; un volumen ajeno tampoco', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id, { status: 'ready' });
    const name = managedDbContainerName(proj.id);
    await ensureImage('busybox:1.37');
    const foreign = await ctx.docker.createContainer({
      name,
      Image: 'busybox:1.37',
      Cmd: ['sleep', '600'],
      Labels: { 'launchpad.test': 'true' },
    });
    try {
      const [row] = await ctx.db
        .select()
        .from(managedDatabase)
        .where(eq(managedDatabase.projectId, proj.id));
      await expect(ensureDbContainer(dbDeps(), row!)).rejects.toThrow(OwnershipError);
      await ctx.db
        .update(managedDatabase)
        .set({ status: 'deleting' })
        .where(eq(managedDatabase.projectId, proj.id));
      expect(await deleteManagedDb(dbDeps(), proj.id)).toMatch(/^failed/);
      expect(await foreign.inspect()).toBeTruthy();
    } finally {
      await foreign.remove({ force: true });
    }

    const volName = managedDbVolumeName(proj.id);
    await ctx.docker
      .getVolume(volName)
      .remove()
      .catch(() => {});
    await ctx.docker.createVolume({ Name: volName, Labels: { 'launchpad.test': 'true' } });
    try {
      await expect(removeDbVolume(ctx.docker, proj.id, volName)).rejects.toThrow(OwnershipError);
      expect(await ctx.docker.getVolume(volName).inspect()).toBeTruthy();
    } finally {
      await ctx.docker
        .getVolume(volName)
        .remove()
        .catch(() => {});
    }
  });
});

describe('alertas de la BD', () => {
  it('si la BD lista cae → db_down; con una operación en curso o con otro nombre → nada', async () => {
    const proj = await ctx.newProject();
    await insertManagedDb(ctx.db, proj.id, { status: 'ready' });
    const alerter = new Alerter({
      db: ctx.db,
      keys: TEST_KEYS,
      webhookUrl: null,
      panelUrl: null,
      log: () => {},
    });
    const watcher = new ContainerWatcher({
      db: ctx.db,
      docker: ctx.docker,
      redis: ctx.redis,
      alerter,
      log: () => {},
    });
    const attrs = {
      'launchpad.managed': 'true',
      'launchpad.role': 'db',
      'launchpad.project': proj.id,
      name: managedDbContainerName(proj.id),
      exitCode: '1',
    };
    expect(
      await watcher.handle({
        Action: 'die',
        Actor: { Attributes: { ...attrs, name: 'lp-db-copia' } },
      }),
    ).toBe('ignored:name');
    await ctx.db
      .update(managedDatabase)
      .set({ operation: 'upgrade' })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(await watcher.handle({ Action: 'die', Actor: { Attributes: attrs } })).toBe(
      'ignored:db-not-ready',
    );
    await ctx.db
      .update(managedDatabase)
      .set({ operation: null })
      .where(eq(managedDatabase.projectId, proj.id));
    expect(await watcher.handle({ Action: 'die', Actor: { Attributes: attrs } })).toBe(
      'alert:db-die',
    );
    const [row] = await ctx.db
      .select({ n: sql<number>`count(*)::int` })
      .from(alert)
      .where(eq(alert.kind, 'db_down'));
    expect(row!.n).toBe(1);
  });
});
