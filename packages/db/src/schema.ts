import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import {
  ALERT_KINDS,
  BACKUP_KINDS,
  BACKUP_STATUSES,
  DB_EVENT_KINDS,
  DB_FLAVORS,
  DB_OPERATIONS,
  DB_STATUSES,
  DEPLOYMENT_STATUSES,
  DEPLOYMENT_TRIGGERS,
  ENV_VAR_SCOPES,
  EXTERNAL_ROUTE_ACTIONS,
  HEALTH_CHECK_KINDS,
  DEPLOY_STRATEGIES,
  PROJECT_TYPES,
  RELEASE_STATUSES,
  RESERVED_BUILD_ENV_NAMES,
  RESERVED_BUILD_ENV_PREFIXES,
  RESERVED_ENV_NAMES,
  RESERVED_ENV_PREFIXES,
  RESERVED_SUBDOMAINS,
  WEBHOOK_OUTCOMES,
} from '@launchpad/shared';

const timestamps = {
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
};

// Administrador único. El id está fijado a 1 con un CHECK: la propia BD impide crear un segundo admin.
export const adminUser = pgTable(
  'admin_user',
  {
    id: integer('id').primaryKey().default(1),
    username: varchar('username', { length: 64 }).notNull(),
    passwordHash: text('password_hash').notNull(),
    ...timestamps,
  },
  (table) => [check('admin_user_singleton', sql`${table.id} = 1`)],
);

// Sesiones de login. Guardamos el SHA-256 del token, nunca el token en claro:
// si alguien lee la BD (backup filtrado, SQL injection...) no puede reutilizar las sesiones.
export const session = pgTable(
  'session',
  {
    tokenHash: varchar('token_hash', { length: 64 }).primaryKey(),
    adminUserId: integer('admin_user_id')
      .notNull()
      .references(() => adminUser.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  // Índice para limpiar sesiones caducadas eficientemente.
  (table) => [index('session_expires_at_idx').on(table.expiresAt)],
);

export const projectType = pgEnum('project_type', PROJECT_TYPES);
export const deployStrategy = pgEnum('deploy_strategy', DEPLOY_STRATEGIES);

// Las mismas reglas que valida Zod se repiten como CHECK en la BD (defensa en profundidad).
const SLUG_SQL = '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$';
const RESERVED_SQL = RESERVED_SUBDOMAINS.map((value) => `'${value}'`).join(', ');
const HEALTHCHECK_PATH_SQL = '^/[A-Za-z0-9._~/%?=&-]{0,254}$';
// Nombre de etapa de un Dockerfile (Fase 9): el mismo que STAGE_NAME_REGEX de shared.
const STAGE_NAME_SQL = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';

export const project = pgTable(
  'project',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: varchar('name', { length: 63 }).notNull().unique('project_name_unique'),
    repoUrl: text('repo_url').notNull(),
    branch: varchar('branch', { length: 255 }).notNull().default('main'),
    subdomain: varchar('subdomain', { length: 63 }).notNull().unique('project_subdomain_unique'),
    port: integer('port').notNull().default(3000),
    // Ruta del healthcheck HTTP (imágenes generadas por Launchpad).
    healthcheckPath: varchar('healthcheck_path', { length: 255 }).notNull().default('/'),
    type: projectType('type').notNull().default('unknown'),
    // Webhook de GitHub: secreto cifrado con AES-256-GCM (MASTER_KEY, ver apps/api/src/crypto.ts).
    // HMAC necesita el secreto en claro, así que no puede guardarse como hash.
    webhookSecretEnc: text('webhook_secret_enc'),
    // Repo privado (Fase 5b): token de GitHub cifrado con AES-256-GCM (AAD repo-token:<id>). Solo lo
    // descifra el worker para clonar, y se pasa a git por entorno (nunca en la URL ni en los argumentos).
    repoTokenEnc: text('repo_token_enc'),
    // Último ping recibido de GitHub con firma válida.
    webhookVerifiedAt: timestamp('webhook_verified_at', { withTimezone: true }),
    // Deploy automático con cada push a la rama (el rollback lo pausa).
    autoDeploy: boolean('auto_deploy').notNull().default(true),
    // Llegó un push durante otro deploy: el worker encola uno más al terminar.
    redeployRequested: boolean('redeploy_requested').notNull().default(false),
    // Alertas a Discord de este proyecto (Fase 6). Se pueden silenciar por proyecto.
    alertsEnabled: boolean('alerts_enabled').notNull().default(true),
    // Contadores de cambios de las variables (Fase 5), uno por ámbito. Cada deploy guarda los que usó:
    // si no coinciden con estos, hay cambios sin aplicar. Contadores y no hashes: no revelan nada.
    envRuntimeVersion: integer('env_runtime_version').notNull().default(0),
    envBuildVersion: integer('env_build_version').notNull().default(0),
    // Fase 9: etapa del Dockerfile que se construye (`--target`). null = la última, como siempre.
    buildTarget: varchar('build_target', { length: 64 }),
    // Fase 9: release command antes de cambiar el tráfico (por ejemplo, migraciones). Etapa de su imagen
    // (null = la imagen de la app), argumentos sin shell (null = el CMD de esa imagen) y timeout.
    releaseTarget: varchar('release_target', { length: 64 }),
    releaseCommand: jsonb('release_command').$type<string[]>(),
    releaseTimeoutSeconds: integer('release_timeout_seconds').notNull().default(300),
    // Fase 9: límites propios (null = los por defecto del worker) y estrategia de cambio de versión. El
    // contador sube con cada cambio: si no coincide con el de la versión en marcha, hay algo sin aplicar.
    cpus: doublePrecision('cpus'),
    memoryMb: integer('memory_mb'),
    deployStrategy: deployStrategy('deploy_strategy').notNull().default('zero-downtime'),
    runtimeConfigVersion: integer('runtime_config_version').notNull().default(0),
    ...timestamps,
  },
  (table) => [
    check('project_name_format', sql`${table.name} ~ ${sql.raw(`'${SLUG_SQL}'`)}`),
    check('project_subdomain_format', sql`${table.subdomain} ~ ${sql.raw(`'${SLUG_SQL}'`)}`),
    // Un proyecto nunca puede quedarse el subdominio del panel ni otros reservados.
    check(
      'project_subdomain_not_reserved',
      sql`${table.subdomain} NOT IN (${sql.raw(RESERVED_SQL)})`,
    ),
    check(
      'project_healthcheck_path_format',
      sql`${table.healthcheckPath} ~ ${sql.raw(`'${HEALTHCHECK_PATH_SQL}'`)}`,
    ),
    check('project_port_range', sql`${table.port} BETWEEN 1 AND 65535`),
    check('project_repo_url_github', sql`${table.repoUrl} LIKE 'https://github.com/%'`),
    check(
      'project_build_target_format',
      sql`${table.buildTarget} ~ ${sql.raw(`'${STAGE_NAME_SQL}'`)}`,
    ),
    check(
      'project_release_target_format',
      sql`${table.releaseTarget} ~ ${sql.raw(`'${STAGE_NAME_SQL}'`)}`,
    ),
    // Una lista JSON de 1 a 32 argumentos (Zod valida además cada argumento).
    check(
      'project_release_command_array',
      sql`jsonb_typeof(${table.releaseCommand}) = 'array' AND jsonb_array_length(${table.releaseCommand}) BETWEEN 1 AND 32`,
    ),
    check('project_release_timeout_range', sql`${table.releaseTimeoutSeconds} BETWEEN 10 AND 1800`),
    check('project_cpus_range', sql`${table.cpus} BETWEEN 0.1 AND 4`),
    check('project_memory_mb_range', sql`${table.memoryMb} BETWEEN 64 AND 8192`),
    // Listado del panel ordenado por fecha de creación.
    index('project_created_at_idx').on(table.createdAt),
  ],
);

export const deploymentStatus = pgEnum('deployment_status', DEPLOYMENT_STATUSES);
export const deploymentTrigger = pgEnum('deployment_trigger', DEPLOYMENT_TRIGGERS);
export const healthCheckKind = pgEnum('health_check_kind', HEALTH_CHECK_KINDS);
export const releaseStatus = pgEnum('release_status', RELEASE_STATUSES);

// Un deploy = un intento de construir y ejecutar una versión de un proyecto.
export const deployment = pgTable(
  'deployment',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => project.id, { onDelete: 'cascade' }),
    status: deploymentStatus('status').notNull().default('queued'),
    trigger: deploymentTrigger('trigger').notNull().default('manual'),
    // La rama se copia del proyecto al crear el deploy: si luego se cambia en el proyecto,
    // el historial sigue diciendo qué se construyó.
    branch: varchar('branch', { length: 255 }).notNull(),
    commitSha: varchar('commit_sha', { length: 64 }),
    commitMessage: text('commit_message'),
    // Tag completo de la imagen (launchpad/<projectId>:<deployId>); lo necesitará el rollback.
    imageTag: text('image_tag'),
    // Cuándo borró la limpieza (Fase 8b) la imagen de esta versión. Se conserva `imageTag` para el
    // historial; con esta marca, el panel deja de ofrecer el rollback y la API lo rechaza.
    imageRemovedAt: timestamp('image_removed_at', { withTimezone: true }),
    // Puerto con el que se construyó la imagen (PORT queda fijado en ella). Se copia del proyecto.
    port: integer('port').notNull(),
    // Nombre del contenedor de esta versión (lp-app-<deployId>) y cómo se comprobó que estaba lista.
    containerName: varchar('container_name', { length: 63 }),
    // Tipo detectado y ruta del healthcheck de esta versión (el rollback usa los de la versión de origen).
    type: projectType('type'),
    healthcheckPath: varchar('healthcheck_path', { length: 255 }),
    // Fase 9: etapa con la que se construyó la imagen de esta versión (null = la última del Dockerfile).
    buildTarget: varchar('build_target', { length: 64 }),
    // Fase 9: release command de este deploy (lo que se ejecutó y cómo acabó). null = no hubo release.
    releaseTarget: varchar('release_target', { length: 64 }),
    releaseCommand: jsonb('release_command').$type<string[]>(),
    releaseStatus: releaseStatus('release_status'),
    releaseExitCode: integer('release_exit_code'),
    releaseDurationMs: integer('release_duration_ms'),
    // Fase 9: límites, estrategia y versión de esa configuración con los que arrancó.
    cpus: doublePrecision('cpus'),
    memoryMb: integer('memory_mb'),
    deployStrategy: deployStrategy('deploy_strategy'),
    runtimeConfigVersion: integer('runtime_config_version'),
    // Versión de las variables con la que arrancó (runtime) y con la que se construyó la imagen (build).
    envRuntimeVersion: integer('env_runtime_version'),
    envBuildVersion: integer('env_build_version'),
    // Rollback / «Aplicar variables»: deploy cuya imagen se vuelve a ejecutar.
    sourceDeploymentId: uuid('source_deployment_id').references((): AnyPgColumn => deployment.id, {
      onDelete: 'set null',
    }),
    // Webhook: SHA que anunciaba el push (se construye el HEAD de la rama, no este SHA).
    webhookAfterSha: varchar('webhook_after_sha', { length: 40 }),
    healthCheck: healthCheckKind('health_check'),
    error: text('error'),
    // Log completo del build, guardado al terminar (con tope de tamaño, ver el worker).
    log: text('log'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    runningAt: timestamp('running_at', { withTimezone: true }),
    stoppedAt: timestamp('stopped_at', { withTimezone: true }),
  },
  (table) => [
    // Historial de un proyecto, del más reciente al más antiguo.
    index('deployment_project_created_at_idx').on(table.projectId, table.createdAt.desc()),
    // Como mucho un deploy activo por proyecto. Lo garantiza la BD, así que dos peticiones
    // simultáneas no pueden encolar dos builds: la segunda viola el índice y la API responde 409.
    uniqueIndex('deployment_one_active_per_project')
      .on(table.projectId)
      .where(sql`${table.status} IN ('queued', 'building', 'starting')`),
    // Como mucho una versión en marcha por proyecto. Durante el cambio de versión, el viejo pasa a
    // `stopped` y el nuevo a `running` en la misma transacción (primero el viejo).
    uniqueIndex('deployment_one_running_per_project')
      .on(table.projectId)
      .where(sql`${table.status} = 'running'`),
    check('deployment_port_range', sql`${table.port} BETWEEN 1 AND 65535`),
  ],
);

export const webhookOutcome = pgEnum('webhook_outcome', WEBHOOK_OUTCOMES);

// Entregas de webhook recibidas con firma válida. La clave es el GUID de X-GitHub-Delivery: GitHub
// lo conserva en los reenvíos, así que una entrega repetida no dispara otro deploy. Solo metadatos:
// nunca el payload ni las cabeceras. Se borran a los 30 días.
export const webhookDelivery = pgTable(
  'webhook_delivery',
  {
    id: varchar('id', { length: 64 }).primaryKey(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => project.id, { onDelete: 'cascade' }),
    event: varchar('event', { length: 64 }).notNull(),
    ref: varchar('ref', { length: 1024 }),
    afterSha: varchar('after_sha', { length: 40 }),
    outcome: webhookOutcome('outcome').notNull().default('processing'),
    deploymentId: uuid('deployment_id').references(() => deployment.id, { onDelete: 'set null' }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'webhook_delivery_id_format',
      sql`${table.id} ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'`,
    ),
    index('webhook_delivery_project_received_idx').on(table.projectId, table.receivedAt.desc()),
    index('webhook_delivery_received_idx').on(table.receivedAt),
  ],
);

export const envVarScope = pgEnum('env_var_scope', ENV_VAR_SCOPES);

const ENV_NAME_SQL = '^[A-Za-z_][A-Za-z0-9_]{0,127}$';
const sqlList = (items: readonly string[]) => items.map((item) => `'${item}'`).join(', ');
const sqlPrefixes = (items: readonly string[]) => `'^(${items.join('|')})'`;

// Variables de entorno de un proyecto (Fase 5). El valor va cifrado con AES-256-GCM y una AAD con
// proyecto, ámbito y nombre (ver packages/shared/src/crypto.ts). Nunca se guarda en claro.
export const projectEnvVar = pgTable(
  'project_env_var',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => project.id, { onDelete: 'cascade' }),
    name: varchar('name', { length: 128 }).notNull(),
    scope: envVarScope('scope').notNull(),
    valueEnc: text('value_enc').notNull(),
    ...timestamps,
  },
  (table) => [
    // Un nombre, un ámbito: no puede existir a la vez como runtime y como build.
    uniqueIndex('project_env_var_project_name_unique').on(table.projectId, table.name),
    // Mismas reglas que envVarNameIssue() en shared (defensa en profundidad).
    check('project_env_var_name_format', sql`${table.name} ~ ${sql.raw(`'${ENV_NAME_SQL}'`)}`),
    check(
      'project_env_var_name_not_reserved',
      sql`upper(${table.name}) NOT IN (${sql.raw(sqlList(RESERVED_ENV_NAMES))}) AND upper(${table.name}) !~ ${sql.raw(sqlPrefixes(RESERVED_ENV_PREFIXES))}`,
    ),
    check(
      'project_env_var_build_name_not_reserved',
      sql`${table.scope} <> 'build' OR (upper(${table.name}) NOT IN (${sql.raw(sqlList(RESERVED_BUILD_ENV_NAMES))}) AND upper(${table.name}) !~ ${sql.raw(sqlPrefixes(RESERVED_BUILD_ENV_PREFIXES))})`,
    ),
  ],
);

export const alertKind = pgEnum('alert_kind', ALERT_KINDS);

// Historial de alertas (Fase 6): las enviadas a Discord y las que no se pudieron enviar. Solo
// metadatos y un mensaje corto ya ocultado; nunca logs completos ni valores de variables. 30 días.
export const alert = pgTable(
  'alert',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => project.id, { onDelete: 'cascade' }),
    kind: alertKind('kind').notNull(),
    deploymentId: uuid('deployment_id').references(() => deployment.id, { onDelete: 'set null' }),
    message: text('message').notNull(),
    delivered: boolean('delivered').notNull().default(false),
    // Por qué no se entregó (Discord sin configurar, timeout, código HTTP). Nunca la URL.
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Para la espera mínima entre alertas del mismo tipo y proyecto.
    index('alert_project_kind_created_idx').on(table.projectId, table.kind, table.createdAt.desc()),
    index('alert_created_idx').on(table.createdAt),
  ],
);

// Logs de contenedores ajenos o de la plataforma (Fase 6b): desactivados por defecto. Una fila = activados
// para ese contenedor (por NOMBRE: así sobrevive a que Compose lo recree con otro id).
const CONTAINER_NAME_SQL = '^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$';

export const serviceLogOptIn = pgTable(
  'service_log_optin',
  {
    containerName: varchar('container_name', { length: 128 }).primaryKey(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'service_log_optin_name_format',
      sql`${table.containerName} ~ ${sql.raw(`'${CONTAINER_NAME_SQL}'`)}`,
    ),
  ],
);

export const serviceLogAction = pgEnum('service_log_action', ['enabled', 'disabled']);

// Registro de cada activación y desactivación (qué contenedor y cuándo), visible en el panel.
export const serviceLogAudit = pgTable(
  'service_log_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    containerName: varchar('container_name', { length: 128 }).notNull(),
    action: serviceLogAction('action').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('service_log_audit_created_idx').on(table.createdAt.desc())],
);

// ── PostgreSQL gestionado por proyecto (Fase 7) ─────────────────────────────

export const dbStatus = pgEnum('managed_db_status', DB_STATUSES);
export const dbOperation = pgEnum('managed_db_operation', DB_OPERATIONS);
export const backupKind = pgEnum('db_backup_kind', BACKUP_KINDS);
export const backupStatus = pgEnum('db_backup_status', BACKUP_STATUSES);
export const dbEventKind = pgEnum('db_event_kind', DB_EVENT_KINDS);

// Una BD gestionada por proyecto (como mucho). La contraseña del rol de la app va cifrada (AES-256-GCM,
// AAD managed-db:<projectId>:app-password). El superusuario no tiene contraseña guardada: el worker
// administra por el socket local del contenedor (docker exec).
// Al borrar el proyecto, la fila desaparece en cascada; el contenedor y el volumen los retira el job
// `cleanup` (con la copia final, si se pidió). La BD nunca borra recursos de Docker.
// Fase 9d: tipo de BD gestionada (imagen, usuario y extensiones: MANAGED_DB_FLAVORS de shared).
export const dbFlavor = pgEnum('db_flavor', DB_FLAVORS);

export const managedDatabase = pgTable(
  'managed_database',
  {
    projectId: uuid('project_id')
      .primaryKey()
      .references(() => project.id, { onDelete: 'cascade' }),
    status: dbStatus('status').notNull().default('creating'),
    operation: dbOperation('operation'),
    error: text('error'),
    // Las BD creadas antes de la Fase 9d quedan como `postgres` (su imagen no cambia).
    flavor: dbFlavor('flavor').notNull().default('postgres'),
    image: text('image').notNull(),
    pgVersion: varchar('pg_version', { length: 32 }),
    appPasswordEnc: text('app_password_enc').notNull(),
    inject: boolean('inject').notNull().default(true),
    envName: varchar('env_name', { length: 128 }).notNull().default('DATABASE_URL'),
    cpus: doublePrecision('cpus').notNull(),
    memoryMb: integer('memory_mb').notNull(),
    // Copia previa que deshace la restauración o importación en curso. Se apunta JUSTO ANTES de vaciar la BD
    // y se quita al terminar: si el worker muere en medio, al arrancar sabe que la BD pudo quedar vacía y qué
    // copia hay que volver a cargar. null = no hay nada que deshacer.
    undoBackupId: uuid('undo_backup_id').references(() => databaseBackup.id, {
      onDelete: 'set null',
    }),
    // La BD se quedó sin sus datos: faltaba su volumen (p. ej., un servidor nuevo) y se volvió a crear VACÍA, o
    // no se pudo deshacer una restauración fallida. Se quita al restaurar o importar una copia; hasta entonces no
    // se retiran las copias anteriores a esta fecha.
    dataLostAt: timestamp('data_lost_at', { withTimezone: true }),
    ...timestamps,
  },
  (table) => [
    check('managed_db_env_name_format', sql`${table.envName} ~ ${sql.raw(`'${ENV_NAME_SQL}'`)}`),
    check(
      'managed_db_env_name_not_reserved',
      sql`upper(${table.envName}) NOT IN (${sql.raw(sqlList(RESERVED_ENV_NAMES))}) AND upper(${table.envName}) !~ ${sql.raw(sqlPrefixes(RESERVED_ENV_PREFIXES))}`,
    ),
  ],
);

// Copias de seguridad. El fichero es <BACKUPS_DIR>/<id>.dump (el nombre sale del id, nunca del usuario).
// project_id pasa a NULL al borrar el proyecto: la copia final se conserva (30 días) con su nombre.
export const databaseBackup = pgTable(
  'database_backup',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => project.id, { onDelete: 'set null' }),
    projectName: varchar('project_name', { length: 63 }).notNull(),
    kind: backupKind('kind').notNull(),
    status: backupStatus('status').notNull().default('queued'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    sha256: varchar('sha256', { length: 64 }),
    pgVersion: varchar('pg_version', { length: 32 }),
    error: text('error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
  },
  (table) => [
    index('database_backup_project_created_idx').on(table.projectId, table.createdAt.desc()),
    index('database_backup_expires_idx').on(table.expiresAt),
  ],
);

// Registro de lo que se hace con cada BD (crear, borrar, restaurar, importar, descargar...), en el panel.
export const databaseEvent = pgTable(
  'database_event',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id').references(() => project.id, { onDelete: 'set null' }),
    projectName: varchar('project_name', { length: 63 }).notNull(),
    kind: dbEventKind('kind').notNull(),
    detail: text('detail'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('database_event_project_created_idx').on(table.projectId, table.createdAt.desc()),
  ],
);

// ── Rutas externas: subdominio → servicio de la VM que no despliega Launchpad ──────────────────────

// Red Docker dedicada (launchpad-ext-<name>) entre Caddy y el servicio de destino. La subred la elige el
// worker la primera vez y queda guardada: así la IP fija de Caddy (.2) no cambia aunque la red se recree,
// y el destino puede tenerla como proxy de confianza. Las filas no se borran solas (la subred queda
// reservada) y la red de Docker tampoco: el servicio de destino la declara como externa en su compose.
const EXTERNAL_NETWORK_SLUG_SQL = '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$';
const UPSTREAM_HOST_SQL = '^[a-z0-9]([a-z0-9_.-]{0,126}[a-z0-9])?$';

export const externalNetwork = pgTable(
  'external_network',
  {
    name: varchar('name', { length: 40 }).primaryKey(),
    subnet: varchar('subnet', { length: 18 }).unique('external_network_subnet_unique'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'external_network_name_format',
      sql`${table.name} ~ ${sql.raw(`'${EXTERNAL_NETWORK_SLUG_SQL}'`)}`,
    ),
  ],
);

export const externalRoute = pgTable(
  'external_route',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    subdomain: varchar('subdomain', { length: 63 })
      .notNull()
      .unique('external_route_subdomain_unique'),
    network: varchar('network', { length: 40 })
      .notNull()
      .references(() => externalNetwork.name, { onDelete: 'restrict' }),
    upstreamHost: varchar('upstream_host', { length: 128 }).notNull(),
    upstreamPort: integer('upstream_port').notNull(),
    // Lo escribe el worker: cuándo quedó aplicada en Caddy y, si no se pudo, por qué (se ve en el panel).
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    error: text('error'),
    ...timestamps,
  },
  (table) => [
    check('external_route_subdomain_format', sql`${table.subdomain} ~ ${sql.raw(`'${SLUG_SQL}'`)}`),
    // Los subdominios fijos de la plataforma, nunca (los reservados por entorno, sí: ver shared).
    check(
      'external_route_subdomain_not_reserved',
      sql`${table.subdomain} NOT IN (${sql.raw(RESERVED_SQL)})`,
    ),
    check(
      'external_route_upstream_host_format',
      sql`${table.upstreamHost} ~ ${sql.raw(`'${UPSTREAM_HOST_SQL}'`)} AND ${table.upstreamHost} !~ '^[0-9.]+$'`,
    ),
    check('external_route_upstream_port_range', sql`${table.upstreamPort} BETWEEN 1 AND 65535`),
  ],
);

export const externalRouteAction = pgEnum('external_route_action', EXTERNAL_ROUTE_ACTIONS);

// Registro de cada alta, cambio y baja (con el destino), visible en el panel. Sobrevive al borrado.
export const externalRouteAudit = pgTable(
  'external_route_audit',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Sin clave foránea: el registro sobrevive a la ruta. Un «deleted» con este id es lo que autoriza al
    // worker a quitar de Caddy una ruta externa que ya no está en la BD (nunca borra rutas sin él).
    routeId: uuid('route_id').notNull(),
    subdomain: varchar('subdomain', { length: 63 }).notNull(),
    action: externalRouteAction('action').notNull(),
    detail: text('detail').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('external_route_audit_created_idx').on(table.createdAt.desc()),
    index('external_route_audit_route_idx').on(table.routeId),
  ],
);

export type ExternalRouteRow = typeof externalRoute.$inferSelect;
export type ExternalNetworkRow = typeof externalNetwork.$inferSelect;
export type ManagedDatabaseRow = typeof managedDatabase.$inferSelect;
export type DatabaseBackupRow = typeof databaseBackup.$inferSelect;
export type AdminUserRow = typeof adminUser.$inferSelect;
export type AlertRow = typeof alert.$inferSelect;
export type ProjectRow = typeof project.$inferSelect;
export type DeploymentRow = typeof deployment.$inferSelect;
export type WebhookDeliveryRow = typeof webhookDelivery.$inferSelect;
export type ProjectEnvVarRow = typeof projectEnvVar.$inferSelect;
