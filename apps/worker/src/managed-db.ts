import { tr } from '@launchpad/shared';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import type Docker from 'dockerode';
import { eq, sql } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import {
  databaseEvent,
  describeError,
  managedDatabase,
  project,
  type Db,
  type ManagedDatabaseRow,
} from '@launchpad/db';
import {
  databaseUrl,
  dbStatusKey,
  DB_STATUS_INTERVAL_SECONDS,
  managedDbContainerName,
  managedDbVolumeName,
  isAllowedDbImage,
  MANAGED_DB_FLAVORS,
  MANAGED_DB_NAME,
  MANAGED_DB_USER,
  type DatabaseStatusSample,
  type DbFlavor,
  type DbEventKind,
  type SecretValue,
} from '@launchpad/shared';
import { decrypt, managedDbPasswordAad, type Keyring } from '@launchpad/shared/crypto';
import type { Alerter } from './alerts';
import { assertSafeDbSpec, buildDbContainerSpec } from './db-spec';
import { execIn } from './docker-exec';
import {
  assertOwned,
  connectToDbNetwork,
  dbNetworkName,
  dbVolumeExists,
  ensureDbNetwork,
  ensureDbVolume,
  inspectContainer,
  removeDbNetwork,
  removeDbVolume,
  removeOwnedContainer,
} from './docker-resources';

// PostgreSQL gestionado por proyecto (Fase 7): ciclo de vida del contenedor, su red interna y su volumen.
//
// - La fila de managed_database es la fuente de verdad. El worker la revalida (no se fía de la BD para
//   nada que llegue a un comando): la contraseña solo puede tener el formato que genera la API.
// - Todo lo que se hace DENTRO de la BD (crear el rol, consultar el tamaño...) va por `docker exec` con el
//   superusuario y el socket local (confianza local de la imagen oficial). El worker no tiene ningún
//   camino de red hasta la BD, y el superusuario no tiene contraseña guardada.
// - La app usa el rol `app`, SIN superusuario: dueño de su BD y nada más.

export interface DbRuntimeConfig {
  subnetPool: string;
  cpus: number;
  memoryMb: number;
  pidsLimit: number;
}

export interface ManagedDbDeps {
  db: Db;
  docker: Docker;
  keys: Keyring | null;
  dbConfig: DbRuntimeConfig;
  alerter?: Alerter;
}

export class ManagedDbError extends Error {}

// Formato de la contraseña que genera la API (32 bytes en base64url). Se comprueba antes de usarla en SQL.
const PASSWORD_REGEX = /^[A-Za-z0-9_-]{32,128}$/;

export async function loadManagedDb(db: Db, projectId: string) {
  const [row] = await db
    .select()
    .from(managedDatabase)
    .where(eq(managedDatabase.projectId, projectId));
  return row ?? null;
}

export function appPassword(keys: Keyring | null, row: ManagedDatabaseRow): string {
  if (!keys)
    throw new ManagedDbError(
      tr(
        'El worker no tiene MASTER_KEY: no puede usar la BD gestionada',
        'The worker has no MASTER_KEY: it cannot use the managed database',
      ),
    );
  let password: string;
  try {
    password = decrypt(keys, row.appPasswordEnc, managedDbPasswordAad(row.projectId));
  } catch {
    throw new ManagedDbError(
      tr(
        'No se pudo descifrar la contraseña de la BD (¿MASTER_KEY distinta o dato manipulado?)',
        'Could not decrypt the database password (different MASTER_KEY or tampered data?)',
      ),
    );
  }
  if (!PASSWORD_REGEX.test(password)) {
    throw new ManagedDbError(
      tr(
        'La contraseña de la BD no tiene el formato esperado',
        'The database password does not have the expected format',
      ),
    );
  }
  return password;
}

export async function recordDbEvent(
  db: Db,
  projectId: string | null,
  projectName: string,
  kind: DbEventKind,
  detail: string | null = null,
) {
  await db.insert(databaseEvent).values({ projectId, projectName, kind, detail });
}

async function projectName(db: Db, projectId: string): Promise<string> {
  const [row] = await db
    .select({ name: project.name })
    .from(project)
    .where(eq(project.id, projectId));
  return row?.name ?? projectId.slice(0, 8);
}

// SQL por stdin con el superusuario (socket local). Devuelve stdout o lanza con el stderr.
export async function psqlAdmin(
  docker: Docker,
  container: string,
  script: string,
  database = 'postgres',
  timeoutMs = 60_000,
): Promise<string> {
  const result = await execIn(
    docker,
    container,
    ['psql', '-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', database],
    { stdin: Readable.from([Buffer.from(script, 'utf8')]), timeoutMs },
  );
  if (result.code !== 0) {
    throw new ManagedDbError(
      tr(
        `psql falló (código ${result.code}): ${result.stderr.trim().slice(0, 500)}`,
        `psql failed (code ${result.code}): ${result.stderr.trim().slice(0, 500)}`,
      ),
    );
  }
  return result.stdout.trim();
}

// La imagen oficial, al iniciar un volumen vacío, arranca un servidor TEMPORAL (solo socket local,
// listen_addresses='') y luego lo reinicia. Solo está lista de verdad cuando escucha en la red.
export async function waitDbReady(docker: Docker, container: string, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const info = await inspectContainer(docker, container);
    if (!info)
      throw new ManagedDbError(
        tr('El contenedor de la BD no existe', 'The database container does not exist'),
      );
    if (!info.State.Running && info.State.Status === 'exited') {
      throw new ManagedDbError(
        tr(
          `La BD se ha detenido al arrancar (código ${info.State.ExitCode})`,
          `The database stopped while starting (code ${info.State.ExitCode})`,
        ),
      );
    }
    const result = await execIn(docker, container, [
      'psql',
      '-X',
      '-t',
      '-A',
      '-U',
      'postgres',
      '-d',
      'postgres',
      '-c',
      "select current_setting('listen_addresses')",
    ]).catch((error: unknown) => ({ code: -1, stdout: '', stderr: describeError(error) }));
    if (result.code === 0 && result.stdout.trim() === '*') return;
    last = result.stderr.trim();
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new ManagedDbError(
    tr(
      `La BD no ha quedado lista a tiempo${last ? `: ${last.slice(0, 200)}` : ''}`,
      `The database was not ready in time${last ? `: ${last.slice(0, 200)}` : ''}`,
    ),
  );
}

// Rol de la app y su BD. Idempotente: si ya existen, solo se asegura la contraseña y los atributos.
export async function ensureAppRole(docker: Docker, container: string, password: string) {
  if (!PASSWORD_REGEX.test(password))
    throw new ManagedDbError(
      tr('Contraseña con formato inválido', 'Password with an invalid format'),
    );
  await psqlAdmin(
    docker,
    container,
    [
      `SELECT 'CREATE ROLE ${MANAGED_DB_USER} LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${MANAGED_DB_USER}')`,
      '\\gexec',
      // Sin superusuario ni privilegios para crear BD o roles.
      `ALTER ROLE ${MANAGED_DB_USER} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}';`,
      `SELECT 'CREATE DATABASE ${MANAGED_DB_NAME} OWNER ${MANAGED_DB_USER}' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '${MANAGED_DB_NAME}')`,
      '\\gexec',
      `REVOKE ALL ON DATABASE ${MANAGED_DB_NAME} FROM PUBLIC;`,
      `GRANT ALL ON DATABASE ${MANAGED_DB_NAME} TO ${MANAGED_DB_USER};`,
      '',
    ].join('\n'),
  );
}

// Fase 9d: extensiones que el rol de la app no puede crear (pgvector no es «trusted»). Las crea el
// superusuario por el socket local, en la BD de la app. Idempotente. Con `update`, además las lleva a la
// versión que trae la imagen (tras «Actualizar»).
export async function ensureFlavorExtensions(
  docker: Docker,
  container: string,
  flavor: DbFlavor,
  options: { update?: boolean } = {},
) {
  const extensions = MANAGED_DB_FLAVORS[flavor].superuserExtensions;
  if (extensions.length === 0) return;
  const statements = extensions.flatMap((name) => [
    `CREATE EXTENSION IF NOT EXISTS ${name};`,
    ...(options.update ? [`ALTER EXTENSION ${name} UPDATE;`] : []),
  ]);
  await psqlAdmin(docker, container, [...statements, ''].join('\n'), MANAGED_DB_NAME);
}

// Solo el número («17.12»): la imagen Debian de pgvector añade «(Debian 17.12-1.pgdg12+1)» (Fase 9d).
export async function serverVersion(docker: Docker, container: string): Promise<string> {
  const raw = await psqlAdmin(docker, container, 'SHOW server_version;');
  return raw.trim().split(/\s+/)[0] ?? raw.trim();
}

// Crea (si falta) y arranca (si está parado) el contenedor de la BD sobre su volumen. Idempotente.
export async function ensureDbContainer(
  deps: ManagedDbDeps,
  row: ManagedDatabaseRow,
  image = row.image,
): Promise<'created' | 'started' | 'running'> {
  const { docker, dbConfig } = deps;
  const name = managedDbContainerName(row.projectId);
  // Fase 9d: el worker no se fía de la BD. La imagen tiene que ser de su tipo (repositorio, digest y
  // versión mayor) y el contenedor arranca con el usuario postgres de ESE tipo.
  const flavor = MANAGED_DB_FLAVORS[row.flavor];
  if (!flavor || !isAllowedDbImage(row.flavor, image)) {
    throw new ManagedDbError(
      tr(
        `Imagen de BD no permitida para el tipo ${row.flavor}: ${image}`,
        `Database image not allowed for type ${row.flavor}: ${image}`,
      ),
    );
  }
  const network = await ensureDbNetwork(docker, row.projectId, dbConfig.subnetPool);
  const volume = await ensureDbVolume(docker, row.projectId, managedDbVolumeName(row.projectId));
  const info = await inspectContainer(docker, name);
  if (info) {
    assertOwned(
      { name: info.Name, labels: info.Config.Labels },
      { name, role: 'db', projectId: row.projectId },
    );
    if (info.State.Running) return 'running';
    await docker.getContainer(info.Id).start();
    return 'started';
  }
  const spec = buildDbContainerSpec({
    projectId: row.projectId,
    image,
    uid: flavor.uid,
    network,
    volume,
    cpus: row.cpus,
    memoryMb: row.memoryMb,
    pidsLimit: dbConfig.pidsLimit,
    superuserPassword: randomBytes(32).toString('base64url'),
  });
  assertSafeDbSpec(spec, { network, volume, uid: flavor.uid });
  await ensureImage(docker, image);
  const container = await docker.createContainer(spec);
  await container.start();
  return 'created';
}

async function ensureImage(docker: Docker, image: string) {
  const exists = await docker
    .getImage(image)
    .inspect()
    .then(
      () => true,
      () => false,
    );
  if (exists) return;
  const stream = await docker.pull(image);
  await new Promise<void>((resolve, reject) =>
    docker.modem.followProgress(stream, (error: Error | null) =>
      error ? reject(error) : resolve(),
    ),
  );
}

// Quien cambia a la vez el proyecto y su BD bloquea primero el proyecto, igual que la API. Con el orden contrario,
// una petición y un job podrían quedarse esperando el uno al otro, y Postgres cancelaría uno de los dos.
const lockProject = (tx: Pick<Db, 'select'>, projectId: string) =>
  tx.select({ id: project.id }).from(project).where(eq(project.id, projectId)).for('update');

// Job `db-create`: contenedor, red, volumen, rol de la app. Deja la fila en `ready` o en `failed`.
export async function createManagedDb(deps: ManagedDbDeps, projectId: string): Promise<string> {
  const { db, docker, dbConfig } = deps;
  const row = await loadManagedDb(db, projectId);
  if (!row) return 'missing';
  const name = await projectName(db, projectId);
  try {
    // Los límites que se aplican son los del worker en el momento de crearla.
    await db
      .update(managedDatabase)
      .set({ cpus: dbConfig.cpus, memoryMb: dbConfig.memoryMb })
      .where(eq(managedDatabase.projectId, projectId));
    const current = { ...row, cpus: dbConfig.cpus, memoryMb: dbConfig.memoryMb };
    const password = appPassword(deps.keys, current);
    const container = managedDbContainerName(projectId);
    await ensureDbContainer(deps, current);
    await waitDbReady(docker, container);
    await ensureAppRole(docker, container, password);
    await ensureFlavorExtensions(docker, container, row.flavor);
    const version = await serverVersion(docker, container);
    await db.transaction(async (tx) => {
      await lockProject(tx, projectId);
      const [ready] = await tx
        .update(managedDatabase)
        .set({ status: 'ready', error: null, pgVersion: version })
        .where(eq(managedDatabase.projectId, projectId))
        .returning({ inject: managedDatabase.inject });
      // La URL se inyecta desde que la BD está LISTA: es entonces cuando la app tiene «cambios sin aplicar»
      // (si se subiera al pedirla, un deploy durante la creación se daría por actualizado sin la URL).
      if (ready?.inject) {
        await tx
          .update(project)
          .set({ envRuntimeVersion: sql`${project.envRuntimeVersion} + 1` })
          .where(eq(project.id, projectId));
      }
    });
    await recordDbEvent(db, projectId, name, 'created', `PostgreSQL ${version}`);
    return 'ready';
  } catch (error) {
    const message =
      error instanceof ManagedDbError
        ? error.message
        : tr(
            `Error al crear la BD: ${describeError(error)}`,
            `Failed to create the database: ${describeError(error)}`,
          );
    await db
      .update(managedDatabase)
      .set({ status: 'failed', error: message.slice(0, 1000) })
      .where(eq(managedDatabase.projectId, projectId));
    await recordDbEvent(db, projectId, name, 'create_failed', message.slice(0, 1000));
    return `failed: ${message}`;
  }
}

// Retira contenedor, volumen y red de la BD de un proyecto (con comprobación de propiedad). Idempotente.
// Borra los DATOS: solo lo llaman el borrado explícito y la limpieza de un proyecto borrado.
export async function removeManagedDbResources(
  deps: Pick<ManagedDbDeps, 'docker'>,
  projectId: string,
) {
  const { docker } = deps;
  const container = await removeOwnedContainer(
    docker,
    { name: managedDbContainerName(projectId), role: 'db', projectId },
    30,
  );
  const volume = await removeDbVolume(docker, projectId, managedDbVolumeName(projectId));
  const network = await removeDbNetwork(docker, projectId);
  return { container, volume, network };
}

// ¿Queda algo de la BD gestionada de este proyecto en Docker? El volumen cuenta aunque falte el contenedor:
// es donde están los datos.
export async function hasManagedDbResources(docker: Docker, projectId: string): Promise<boolean> {
  return (
    (await inspectContainer(docker, managedDbContainerName(projectId))) !== null ||
    (await dbVolumeExists(docker, managedDbVolumeName(projectId)))
  );
}

// Job `db-delete` (borrar solo la BD; el proyecto sigue). La API ya pidió la confirmación por nombre.
export async function deleteManagedDb(deps: ManagedDbDeps, projectId: string): Promise<string> {
  const { db } = deps;
  const row = await loadManagedDb(db, projectId);
  if (!row) return 'missing';
  if (row.status !== 'deleting') return `ignored: estado ${row.status}`;
  const name = await projectName(db, projectId);
  try {
    await removeManagedDbResources(deps, projectId);
  } catch (error) {
    await db
      .update(managedDatabase)
      .set({
        status: 'failed',
        error: tr(
          `No se pudo borrar la BD: ${describeError(error)}`,
          `Could not delete the database: ${describeError(error)}`,
        ).slice(0, 1000),
      })
      .where(eq(managedDatabase.projectId, projectId));
    await recordDbEvent(db, projectId, name, 'delete_failed', describeError(error).slice(0, 1000));
    return `failed: ${describeError(error)}`;
  }
  await db.transaction(async (tx) => {
    await lockProject(tx, projectId);
    await tx.delete(managedDatabase).where(eq(managedDatabase.projectId, projectId));
    // La app pierde la variable inyectada: «cambios sin aplicar» hasta el siguiente deploy o «Aplicar».
    if (row.inject) {
      await tx
        .update(project)
        .set({ envRuntimeVersion: sql`${project.envRuntimeVersion} + 1` })
        .where(eq(project.id, projectId));
    }
  });
  await recordDbEvent(db, projectId, name, 'deleted');
  return 'deleted';
}

// ── Para las apps ─────────────────────────────────────────────────────────────

export interface AppDbAccess {
  // La app se conecta a la red de la BD (si la BD está lista, aunque no se inyecte la URL).
  attach: boolean;
  env: SecretValue | null;
  // Valores a ocultar en los logs (la URL y la contraseña sola).
  secrets: SecretValue[];
}

export async function appDbAccess(
  db: Db,
  keys: Keyring | null,
  projectId: string,
): Promise<AppDbAccess> {
  const row = await loadManagedDb(db, projectId);
  if (!row || row.status !== 'ready') return { attach: false, env: null, secrets: [] };
  if (!row.inject) return { attach: true, env: null, secrets: [] };
  const password = appPassword(keys, row);
  const url = databaseUrl(projectId, password);
  return {
    attach: true,
    env: { name: row.envName, value: url },
    secrets: [
      { name: row.envName, value: url },
      { name: `${row.envName}_PASSWORD`, value: password },
    ],
  };
}

export { connectToDbNetwork, dbNetworkName };

// ── Reconciliación ───────────────────────────────────────────────────────────

// Una BD `ready` sin operación en curso debe tener su contenedor en marcha. Si falta (alguien lo borró),
// se recrea sobre el MISMO volumen (los datos no se pierden) y se avisa. Si tampoco hay volumen, se crea de
// nuevo, vacía. Nunca se borra nada aquí.
export async function reconcileManagedDb(
  deps: ManagedDbDeps,
  row: ManagedDatabaseRow,
  log: (message: string) => void,
): Promise<'ok' | 'fixed' | 'skipped'> {
  if (row.status !== 'ready' || row.operation !== null) return 'skipped';
  if (!(await hasManagedDbResources(deps.docker, row.projectId)))
    return recreateLost(deps, row, log);
  const result = await ensureDbContainer(deps, row);
  if (result === 'running') return 'ok';
  // Recreado o arrancado sobre su volumen: las extensiones siguen ahí, pero se asegura igualmente (Fase 9d).
  const container = managedDbContainerName(row.projectId);
  await waitDbReady(deps.docker, container);
  await ensureFlavorExtensions(deps.docker, container, row.flavor);
  const name = await projectName(deps.db, row.projectId);
  log(
    tr(
      `reconciliación: ${name}: contenedor de la BD ${result === 'created' ? 'recreado' : 'arrancado'}`,
      `reconciliation: ${name}: database container ${result === 'created' ? 'recreado' : 'arrancado'}`,
    ),
  );
  if (result === 'created') {
    await deps.alerter?.notify({
      projectId: row.projectId,
      kind: 'db_down',
      message: tr(
        'Faltaba el contenedor de la base de datos (¿se borró a mano?): se ha recreado sobre su volumen, sin perder datos.',
        'The database container was missing (deleted by hand?): it has been recreated on its volume, with no data lost.',
      ),
    });
  }
  return 'fixed';
}

// Ni contenedor ni volumen: los datos no están en este servidor (lo normal al recuperar Launchpad en uno
// nuevo). Se crea otra vez, como el primer día (con el rol y la BD de la app), y se apunta la pérdida: el panel
// pide restaurar una copia y, hasta entonces, las anteriores no se retiran (applyRetention).
async function recreateLost(
  deps: ManagedDbDeps,
  row: ManagedDatabaseRow,
  log: (message: string) => void,
): Promise<'fixed'> {
  await deps.db
    .update(managedDatabase)
    .set({ status: 'creating', dataLostAt: row.dataLostAt ?? new Date() })
    .where(eq(managedDatabase.projectId, row.projectId));
  const result = await createManagedDb(deps, row.projectId);
  log(
    tr(
      `reconciliación: BD de ${row.projectId}: sin contenedor ni volumen, creada de nuevo: ${result}`,
      `reconciliation: database of ${row.projectId}: no container or volume, created again: ${result}`,
    ),
  );
  await deps.alerter?.notify({
    projectId: row.projectId,
    kind: 'db_down',
    message:
      result === 'ready'
        ? tr(
            'Los datos de la base de datos no están en este servidor (falta su volumen): se ha creado de nuevo, VACÍA. Restaura una copia desde el panel.',
            'The database data is not on this server (its volume is missing): it has been recreated EMPTY. Restore a backup from the dashboard.',
          )
        : tr(
            `Los datos de la base de datos no están en este servidor (falta su volumen) y no se ha podido crear de nuevo: ${result}`,
            `The database data is not on this server (its volume is missing) and it could not be recreated: ${result}`,
          ),
  });
  return 'fixed';
}

// ── Estado para el panel ─────────────────────────────────────────────────────

export class DbStatusSampler {
  private running = false;

  constructor(private readonly deps: { db: Db; docker: Docker; redis: Redis }) {}

  async sampleOnce(): Promise<'skipped' | number> {
    if (this.running) return 'skipped';
    this.running = true;
    try {
      const rows = await this.deps.db.select().from(managedDatabase);
      let count = 0;
      for (const row of rows) {
        if (row.status !== 'ready') continue;
        const sample = await this.sample(row.projectId).catch(() => null);
        if (!sample) continue;
        await this.deps.redis.set(
          dbStatusKey(row.projectId),
          JSON.stringify(sample),
          'EX',
          DB_STATUS_INTERVAL_SECONDS * 3,
        );
        count++;
      }
      return count;
    } finally {
      this.running = false;
    }
  }

  async sample(projectId: string): Promise<DatabaseStatusSample> {
    const name = managedDbContainerName(projectId);
    const info = await inspectContainer(this.deps.docker, name);
    const base: DatabaseStatusSample = {
      ts: Date.now(),
      running: info?.State.Running === true,
      health: info?.State.Health?.Status ?? 'none',
      sizeBytes: null,
      connections: null,
      maxConnections: null,
      version: null,
    };
    if (!info?.State.Running) return base;
    const out = await psqlAdmin(
      this.deps.docker,
      name,
      `SELECT pg_database_size('${MANAGED_DB_NAME}') || '|' || (SELECT count(*) FROM pg_stat_activity WHERE datname = '${MANAGED_DB_NAME}') || '|' || current_setting('max_connections') || '|' || current_setting('server_version');`,
    );
    const [size, connections, max, version] = out.split('|');
    return {
      ...base,
      sizeBytes: Number(size),
      connections: Number(connections),
      maxConnections: Number(max),
      version: version ?? null,
    };
  }
}
