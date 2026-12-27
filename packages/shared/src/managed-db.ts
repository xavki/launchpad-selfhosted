import { tr } from './i18n';
import { z } from 'zod';
import { envVarNameIssue, envVarNameSchema } from './env-vars';
import { METRICS_SERIES_POINTS, METRICS_TTL_SECONDS } from './monitoring';

// PostgreSQL gestionado por proyecto (Fase 7). Un contenedor Postgres por proyecto, en una red interna
// solo para él y las apps de ese proyecto, con su volumen. La app recibe la URL como variable de entorno.

// Imagen fijada por tag Y digest (el del índice multi-arch: vale para amd64 y arm64). Cambiar de versión
// menor = cambiar esta línea; la BD existente se actualiza desde el panel («Actualizar»), con copia previa.
export const MANAGED_DB_IMAGE =
  'postgres:17.12-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73';
export const MANAGED_DB_MAJOR = 17;

// Fase 9d: tipos de BD gestionada. Cada uno con su imagen fijada por digest (índice multi-arch), el usuario
// postgres de ESA imagen (el contenedor arranca con él, nunca como root), su versión mayor y las extensiones
// que el worker crea como superusuario (las que no son «trusted» y el rol de la app no puede crear).
// Las dos son PostgreSQL 17.12: copias e importaciones funcionan igual. El tipo se elige al crear la BD y
// no se cambia después (para cambiarlo: copia, BD nueva del otro tipo e importación).
export const DB_FLAVORS = ['postgres', 'pgvector'] as const;
export type DbFlavor = (typeof DB_FLAVORS)[number];

export const MANAGED_DB_PGVECTOR_IMAGE =
  'pgvector/pgvector:0.8.7-pg17-bookworm@sha256:b513c48566e4777cd3370451400000c78eda6a08131d68f4c31d4a76f27bd8fd';

export interface DbFlavorSpec {
  // Imagen actual de este tipo (la que se usa al crear y al «Actualizar»).
  image: string;
  // Repositorio: una imagen de este tipo (también una anterior, aún sin actualizar) tiene que ser de aquí.
  repository: string;
  uid: number;
  major: number;
  superuserExtensions: readonly string[];
  label: string;
  hint: string;
}

export const MANAGED_DB_FLAVORS: Record<DbFlavor, DbFlavorSpec> = {
  postgres: {
    image: MANAGED_DB_IMAGE,
    repository: 'postgres',
    // Usuario postgres de la imagen alpine.
    uid: 70,
    major: MANAGED_DB_MAJOR,
    superuserExtensions: [],
    label: tr('PostgreSQL 17', 'PostgreSQL 17'),
    hint: tr('La opción normal.', 'The normal option.'),
  },
  pgvector: {
    image: MANAGED_DB_PGVECTOR_IMAGE,
    repository: 'pgvector/pgvector',
    // Usuario postgres de la imagen Debian (bookworm).
    uid: 999,
    major: MANAGED_DB_MAJOR,
    // pgvector no es «trusted»: el worker la crea en la BD de la app; la app la usa con CREATE EXTENSION IF
    // NOT EXISTS (no hace nada si ya existe) y no puede borrarla ni modificarla.
    superuserExtensions: ['vector'],
    label: tr('PostgreSQL 17 + pgvector', 'PostgreSQL 17 + pgvector'),
    hint: tr(
      'Para apps con búsqueda por vectores o IA (extensión vector ya instalada). No se puede cambiar de tipo después.',
      'For apps with vector search or AI (vector extension already installed). The type cannot be changed later.',
    ),
  },
};

// Versión mayor de una imagen de un tipo, leída de su etiqueta (postgres:17.12-alpine, pgvector/pgvector:
// 0.8.7-pg17-bookworm). null si la imagen no es de ese tipo.
export function flavorImageMajor(flavor: DbFlavor, image: string): number | null {
  const pattern =
    flavor === 'postgres'
      ? /^postgres:(\d+)\.\d+[^@\s]*@sha256:[a-f0-9]{64}$/
      : /^pgvector\/pgvector:\d+\.\d+\.\d+-pg(\d+)[^@\s]*@sha256:[a-f0-9]{64}$/;
  const match = pattern.exec(image);
  return match ? Number(match[1]) : null;
}

// El worker no se fía de la imagen guardada en la BD: tiene que ser del repositorio de su tipo, fijada por
// digest y de la misma versión mayor (también vale una imagen anterior del mismo tipo, aún sin actualizar).
export function isAllowedDbImage(flavor: DbFlavor, image: string): boolean {
  return flavorImageMajor(flavor, image) === MANAGED_DB_FLAVORS[flavor].major;
}
export const MANAGED_DB_NAME = 'app';
export const MANAGED_DB_USER = 'app';
export const MANAGED_DB_PORT = 5432;
export const DEFAULT_DB_ENV_NAME = 'DATABASE_URL';

export const DB_STATUSES = ['creating', 'ready', 'failed', 'deleting'] as const;
export type DbStatus = (typeof DB_STATUSES)[number];

// Operación en curso sobre la BD (como mucho una a la vez).
export const DB_OPERATIONS = ['backup', 'restore', 'import', 'upgrade', 'rotate'] as const;
export type DbOperation = (typeof DB_OPERATIONS)[number];

export const BACKUP_KINDS = [
  'scheduled',
  'manual',
  'pre_restore',
  'pre_import',
  'pre_upgrade',
  'final',
] as const;
export type BackupKind = (typeof BACKUP_KINDS)[number];

export const BACKUP_STATUSES = ['queued', 'running', 'ok', 'failed'] as const;
export type BackupStatus = (typeof BACKUP_STATUSES)[number];

export const DB_EVENT_KINDS = [
  'created',
  'create_failed',
  'deleted',
  'delete_failed',
  'backup_failed',
  'restored',
  'restore_failed',
  'imported',
  'import_failed',
  'downloaded',
  'upgraded',
  'upgrade_failed',
  'password_rotated',
  'injection_changed',
] as const;
export type DbEventKind = (typeof DB_EVENT_KINDS)[number];

// Retención (decisión D4): las 7 últimas programadas; manuales hasta que se borren; las previas a una
// restauración, importación o actualización, 7 días; la final de una BD o proyecto borrado, 30 días.
export const BACKUP_RETENTION = { scheduledKeep: 7, preDays: 7, finalDays: 30 } as const;
// Copia diaria a las 03:00, hora de Madrid (BullMQ, cron con zona horaria).
export const DB_BACKUP_CRON = '0 3 * * *';
export const DB_BACKUP_TZ = 'Europe/Madrid';

// Cola aparte para la BD: una copia larga no bloquea los deploys (concurrencia 1 y cerrojo por proyecto).
export const DB_QUEUE = 'db';

export type DbJobData =
  | { kind: 'db-create'; projectId: string }
  // wasFailed: ya estaba averiada. Si la copia final falla, vuelve a ese estado.
  | { kind: 'db-delete'; projectId: string; finalBackup: boolean; wasFailed?: boolean }
  | { kind: 'db-rotate'; projectId: string; deploymentId: string | null }
  | { kind: 'db-backup'; projectId: string; backupId: string }
  | { kind: 'db-restore'; projectId: string; backupId: string }
  | { kind: 'db-import'; projectId: string; importId: string }
  | { kind: 'db-upgrade'; projectId: string }
  // onlyMissing: solo las BD que se quedaron sin su copia diaria.
  | { kind: 'db-backup-all'; onlyMissing?: boolean };

export const dbJobDataSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('db-create'), projectId: z.uuid() }),
  z.object({
    kind: z.literal('db-delete'),
    projectId: z.uuid(),
    finalBackup: z.boolean(),
    wasFailed: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('db-rotate'),
    projectId: z.uuid(),
    deploymentId: z.uuid().nullable(),
  }),
  z.object({ kind: z.literal('db-backup'), projectId: z.uuid(), backupId: z.uuid() }),
  z.object({ kind: z.literal('db-restore'), projectId: z.uuid(), backupId: z.uuid() }),
  z.object({ kind: z.literal('db-import'), projectId: z.uuid(), importId: z.uuid() }),
  z.object({ kind: z.literal('db-upgrade'), projectId: z.uuid() }),
  z.object({ kind: z.literal('db-backup-all'), onlyMissing: z.boolean().optional() }),
]);
export const DB_STATUS_INTERVAL_SECONDS = 60;
export function dbStatusKey(projectId: string): string {
  return `db:status:${projectId}`;
}

// Nombres de los recursos (el contenedor es también el host de la URL, por el DNS de Docker).
export function managedDbContainerName(projectId: string): string {
  return `lp-db-${projectId}`;
}
export function managedDbVolumeName(projectId: string): string {
  return `lp-dbdata-${projectId}`;
}

export function databaseUrl(projectId: string, password: string): string {
  return `postgres://${MANAGED_DB_USER}:${encodeURIComponent(password)}@${managedDbContainerName(projectId)}:${MANAGED_DB_PORT}/${MANAGED_DB_NAME}`;
}

// Lo único que ve el panel (decisión D5: la URL nunca se muestra en claro).
export function maskedDatabaseUrl(projectId: string): string {
  return databaseUrl(projectId, '••••••').replace(encodeURIComponent('••••••'), '••••••');
}

// ── Logs de la BD en vivo ────────────────────────────────────────────────────
//
// Mismo mecanismo que los logs de la app (Fase 6, ver monitoring.ts): una clave de interés que la API
// renueva mientras alguien mira, y el worker sigue el contenedor solo mientras existe. La clave es el
// projectId, no un deploymentId: la BD gestionada es una por proyecto. La contraseña del rol de la app
// (y la URL completa) se ocultan igual que las variables de entorno en los logs de la app.
export function dbLogInterestKey(projectId: string): string {
  return `db-logs:want:${projectId}`;
}

export const DB_LOG_INTEREST_PATTERN = 'db-logs:want:*';

export function dbLogStreamKey(projectId: string): string {
  return `db:${projectId}:log`;
}

// ── CPU/RAM de la BD en vivo ─────────────────────────────────────────────────
//
// Mismo muestreador que las apps (Fase 6, ver monitoring.ts cpuPercent/memoryUsage): `docker stats` del
// contenedor de la BD, con su propia serie de 1 hora en Redis.
export interface DbMetricSample {
  ts: number;
  cpuPercent: number;
  memoryBytes: number;
  memoryLimitBytes: number;
  containerRunning: boolean;
}

export interface DbMetricsResponse {
  latest: DbMetricSample | null;
  series: Pick<DbMetricSample, 'ts' | 'cpuPercent' | 'memoryBytes'>[];
}

export function dbMetricsLatestKey(projectId: string): string {
  return `db-metrics:${projectId}:latest`;
}

export function dbMetricsSeriesKey(projectId: string): string {
  return `db-metrics:${projectId}:series`;
}

export {
  METRICS_SERIES_POINTS as DB_METRICS_SERIES_POINTS,
  METRICS_TTL_SECONDS as DB_METRICS_TTL_SECONDS,
};

// ── Validación ────────────────────────────────────────────────────────────────

const dbEnvNameSchema = envVarNameSchema.refine((name) => !envVarNameIssue(name, 'runtime'), {
  message: tr('Nombre reservado', 'Reserved name'),
});

export const createDatabaseSchema = z.strictObject({
  inject: z.boolean().default(true),
  envName: dbEnvNameSchema.default(DEFAULT_DB_ENV_NAME),
  // Fase 9d: tipo de BD (solo al crearla).
  flavor: z.enum(DB_FLAVORS).default('postgres'),
});

export const updateDatabaseSchema = z
  .strictObject({ inject: z.boolean().optional(), envName: dbEnvNameSchema.optional() })
  .refine((v) => v.inject !== undefined || v.envName !== undefined, {
    error: () => tr('Nada que cambiar', 'Nothing to change'),
  });

// Borrar (la BD o el proyecto entero si tiene BD): escribir el nombre del proyecto y decidir la copia.
export const confirmDeleteSchema = z.strictObject({
  confirmName: z.string().min(1).max(63),
  finalBackup: z.boolean(),
});

export const confirmNameSchema = z.strictObject({ confirmName: z.string().min(1).max(63) });

// Subidas para importar: como mucho este tamaño (configurable en la API).
export const DEFAULT_IMPORT_MAX_MB = 1024;

// ── Respuestas ───────────────────────────────────────────────────────────────

export interface DatabaseStatusSample {
  ts: number;
  running: boolean;
  health: string;
  sizeBytes: number | null;
  connections: number | null;
  maxConnections: number | null;
  version: string | null;
}

export interface ManagedDatabaseInfo {
  status: DbStatus;
  operation: DbOperation | null;
  error: string | null;
  // Fase 9d: tipo de BD (postgres o pgvector) y la imagen que ejecuta.
  flavor: DbFlavor;
  image: string;
  pgVersion: string | null;
  // Hay una imagen más nueva de la misma versión mayor (menor): se puede actualizar.
  upgradeAvailable: boolean;
  inject: boolean;
  envName: string;
  maskedUrl: string;
  cpus: number;
  memoryMb: number;
  createdAt: string;
  // Cuándo se quedó sin sus datos (volumen perdido, o una restauración fallida que no se pudo deshacer). null al
  // restaurar o importar una copia.
  dataLostAt: string | null;
  sample: DatabaseStatusSample | null;
}

export interface DatabaseBackupInfo {
  id: string;
  projectId: string | null;
  projectName: string;
  kind: BackupKind;
  status: BackupStatus;
  sizeBytes: number | null;
  sha256: string | null;
  pgVersion: string | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  expiresAt: string | null;
}

export interface DatabaseEventInfo {
  id: string;
  kind: DbEventKind;
  detail: string | null;
  createdAt: string;
}

// ── Versiones de los dumps ───────────────────────────────────────────────────

export function pgMajor(version: string | null | undefined): number | null {
  const match = /(\d+)(?:\.\d+)?/.exec(version ?? '');
  return match ? Number(match[1]) : null;
}

// Versiones de un dump, de la salida de `pg_restore --list`.
export function dumpVersions(text: string): { from: number | null; by: number | null } {
  const from = /Dumped from database version:?\s+(\d+)/.exec(text);
  const by = /Dumped by pg_dump version:?\s+(\d+)/.exec(text);
  return { from: from ? Number(from[1]) : null, by: by ? Number(by[1]) : null };
}

// Un dump de una versión mayor MÁS NUEVA que la BD gestionada no se importa (Postgres no garantiza que
// funcione y pg_restore puede no entender el formato). Al revés sí: restaurar en una versión más nueva.
export function dumpVersionIssue(
  versions: { from: number | null; by: number | null },
  target: number = MANAGED_DB_MAJOR,
): string | null {
  const newest = Math.max(versions.from ?? 0, versions.by ?? 0);
  if (newest > target) {
    return (
      tr(
        `El dump es de PostgreSQL ${newest} y la BD gestionada es PostgreSQL ${target}: no se puede importar `,
        `The dump is from PostgreSQL ${newest} and the managed database is PostgreSQL ${target}: it cannot import `,
      ) +
      tr(
        `un dump de una versión mayor más nueva. Genera el dump con pg_dump ${target} desde la BD de origen `,
        `a dump from a newer major version. Generate the dump with pg_dump ${target} from the source database `,
      ) +
      tr(
        `o usa una BD de origen de versión ${target} o anterior.`,
        `or use a source database of version ${target} or older.`,
      )
    );
  }
  return null;
}

export const DUMP_FORMAT_ADVICE = tr(
  'Genera el dump en el formato propio de pg_dump: pg_dump -Fc --no-owner --no-acl -d <bd> > copia.dump',
  "Generate the dump in pg_dump's custom format: pg_dump -Fc --no-owner --no-acl -d <db> > backup.dump",
);

// Si la importación falla por órdenes que exigen superusuario o cambiar de dueño, el mensaje explica cómo
// generar el dump correctamente.
export function restoreErrorHint(stderr: string): string | null {
  // Fase 9d: el dump usa pgvector y la BD es del tipo sin pgvector (antes que la pista genérica).
  if (
    /extension "vector" is not available|extension "vector" does not exist|type "vector" does not exist/i.test(
      stderr,
    )
  ) {
    return (
      tr(
        'El dump usa la extensión vector (pgvector) y esta BD es «PostgreSQL 17», sin pgvector. ',
        'The dump uses the vector extension (pgvector) and this database is «PostgreSQL 17», without pgvector. ',
      ) +
      tr(
        'Crea la BD como «PostgreSQL 17 + pgvector» para importarlo.',
        'Create the database as «PostgreSQL 17 + pgvector» to import it.',
      )
    );
  }
  if (
    /OWNER TO|must be owner|must be superuser|must be member of role|must be able to SET ROLE|permission denied|role ".*" does not exist|SET SESSION AUTHORIZATION/i.test(
      stderr,
    )
  ) {
    return (
      tr(
        'El dump contiene órdenes que necesitan superusuario o cambiar de dueño (ALTER ... OWNER, GRANT, ',
        'The dump contains commands that need a superuser or change ownership (ALTER ... OWNER, GRANT, ',
      ) +
      tr(
        'roles...). La BD gestionada importa con un usuario sin privilegios. ',
        'roles...). The managed database imports as an unprivileged user. ',
      ) +
      DUMP_FORMAT_ADVICE
    );
  }
  return null;
}

// Cabecera de un dump en formato custom (pg_dump -Fc), leída de los primeros bytes SIN Postgres: así la
// API rechaza al momento un dump de una versión más nueva. El worker lo vuelve a comprobar con
// pg_restore --list (la comprobación que manda). Formato: ReadHead() de pg_backup_archiver.c.
export function parseCustomDumpHeader(
  buf: Uint8Array,
): { from: number | null; by: number | null; archive: string } | null {
  try {
    const text = (start: number, length: number) =>
      String.fromCharCode(...buf.subarray(start, start + length));
    if (text(0, 5) !== 'PGDMP') return null;
    const vmaj = buf[5]!;
    const vmin = buf[6]!;
    const vrev = buf[7]!;
    const intSize = buf[8]!;
    let at = 11; // offSize (9) y formato (10)
    const readInt = () => {
      const sign = buf[at]!;
      let value = 0;
      for (let i = 0; i < intSize; i++) value += buf[at + 1 + i]! * 2 ** (8 * i);
      at += 1 + intSize;
      return sign ? -value : value;
    };
    const readStr = () => {
      const length = readInt();
      if (length < 0) return null;
      const value = text(at, length);
      at += length;
      return value;
    };
    const version = vmaj * 10000 + vmin * 100 + vrev;
    if (version < 11000 || intSize < 1 || intSize > 8) return null;
    if (version >= 11500)
      at += 1; // algoritmo de compresión (1 byte)
    else readInt(); // nivel de compresión
    for (let i = 0; i < 7; i++) readInt(); // fecha de creación
    readStr(); // nombre de la BD
    const remote = readStr();
    const dumper = readStr();
    return { from: pgMajor(remote), by: pgMajor(dumper), archive: `${vmaj}.${vmin}.${vrev}` };
  } catch {
    return null;
  }
}

// ¿Qué tipo de dump es? custom (cabecera PGDMP), SQL plano (texto) o ninguno de los dos.
export function detectDumpFormat(head: Uint8Array): 'custom' | 'plain' | null {
  if (head.length >= 5 && String.fromCharCode(...head.subarray(0, 5)) === 'PGDMP') return 'custom';
  if (head.length === 0) return null;
  // Texto: sin bytes nulos y empieza como un fichero SQL (comentarios, SET, CREATE, BEGIN...).
  if (head.includes(0)) return null;
  const start = new TextDecoder().decode(head.subarray(0, 4096)).trimStart();
  return /^(--|\/\*|SET |CREATE |BEGIN|SELECT |INSERT |\\)/i.test(start) ? 'plain' : null;
}
