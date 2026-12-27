import { tr } from '@launchpad/shared';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { isDiscordWebhookUrl, parsePlatformPatterns, parseReservedList } from '@launchpad/shared';
import { parseMasterKey, type Keyring } from '@launchpad/shared/crypto';
import { parseCidr } from './cidr';

const hostnameSchema = z.string().regex(/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/, {
  error: () =>
    tr('Dominio inválido (minúsculas, sin puerto)', 'Invalid domain (lowercase, no port)'),
});

function masterKeySchema(name: string) {
  return z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (!value) return null;
      try {
        return parseMasterKey(value);
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          message: (error as Error).message.replace('MASTER_KEY', name),
        });
        return z.NEVER;
      }
    });
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  // Directorio donde se crean los directorios temporales de cada build. Debe ser absoluto: el
  // barrido de arranque borra lo que encuentre dentro con el prefijo de Launchpad.
  BUILD_ROOT: z
    .string()
    .refine(isAbsolute, {
      error: () =>
        tr('BUILD_ROOT debe ser una ruta absoluta', 'BUILD_ROOT must be an absolute path'),
    })
    .default(join(tmpdir(), 'launchpad-builds')),
  // Tiempo máximo de un deploy completo (clonado + build). Al vencer se mata el proceso.
  BUILD_TIMEOUT_MINUTES: z.coerce.number().int().min(1).max(120).default(15),

  // ── Ejecución y routing (Fase 3) ───────────────────────────────────────────
  // Dominio base: cada app se publica en <subdominio>.<BASE_DOMAIN> y el panel en launchpad.<BASE_DOMAIN>.
  BASE_DOMAIN: hostnameSchema.default('localhost'),
  // Subdominios reservados además de los fijos (p. ej. los de otros servicios de la VM).
  RESERVED_SUBDOMAINS: z.string().optional().transform(parseReservedList),
  // Admin API de Caddy. Solo la usa el worker; nunca debe ser accesible desde las apps ni desde fuera.
  CADDY_ADMIN_URL: z.url({ protocol: /^http$/ }).default('http://127.0.0.1:2019'),
  // Cabecera Host que espera la Admin API (su dirección de escucha). Hace falta cuando se llega a ella
  // a través de un puerto publicado (desarrollo con Docker Desktop). Por defecto, el host de la URL.
  CADDY_ADMIN_HOST: z
    .string()
    .regex(/^[A-Za-z0-9.-]+:\d{1,5}$/)
    .optional(),
  // Contenedor de Caddy: el worker lo conecta a la red de cada proyecto.
  CADDY_CONTAINER: z
    .string()
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/)
    .default('launchpad-caddy'),
  // Límites por contenedor de app.
  APP_CPUS: z.coerce.number().min(0.05).max(64).default(0.5),
  APP_MEMORY_MB: z.coerce.number().int().min(32).max(262_144).default(512),
  APP_PIDS_LIMIT: z.coerce.number().int().min(16).max(65_536).default(256),
  // Topes para los límites propios de un proyecto: ninguno pasa de ahí, se pida lo que se pida en el panel. Por
  // defecto, 2 CPU y 2 GB, porque el servidor suele compartirse con otros servicios.
  APP_MAX_CPUS: z.coerce.number().min(0.1).max(64).default(2),
  APP_MAX_MEMORY_MB: z.coerce.number().int().min(64).max(262_144).default(2048),
  // Rango del que se reparte una /24 a cada red de proyecto. Fijarlo permite reglas de firewall
  // concretas en la VM y no agota el pool por defecto de Docker (que comparten otros servicios).
  APP_SUBNET_POOL: z
    .string()
    .refine((value) => parseCidr(value)?.prefix === 16, {
      error: () =>
        tr(
          'Debe ser un rango /16, p. ej. 10.202.0.0/16',
          'Must be a /16 range, e.g. 10.202.0.0/16',
        ),
    })
    .default('10.202.0.0/16'),
  // Tiempo máximo para que una versión nueva esté sana antes de darla por fallida.
  HEALTH_TIMEOUT_SECONDS: z.coerce.number().int().min(5).max(600).default(60),
  // Comprobación de supervivencia (solo si no hay otra posible): segundos vivo sin reiniciarse.
  LIVENESS_SECONDS: z.coerce.number().int().min(1).max(300).default(10),
  // Tras cambiar la ruta, segundos antes de parar la versión anterior (peticiones en curso).
  DRAIN_SECONDS: z.coerce.number().int().min(0).max(300).default(5),
  // Imagen de la sonda HTTP para Dockerfiles propios sin HEALTHCHECK (multi-arch, versión fijada).
  PROBE_IMAGE: z.string().min(1).default('busybox:1.37'),
  // Clave maestra (la misma que la API): descifra las variables del proyecto al construir y al crear
  // el contenedor. Sin ella, los proyectos sin variables funcionan y los que tienen fallan con un
  // mensaje claro. MASTER_KEY_PREVIOUS solo durante una rotación (ver docs/security.md).
  // Ninguna de las dos llega a los procesos hijos (git, docker): ver safeEnv en run-command.ts.
  MASTER_KEY: masterKeySchema('MASTER_KEY'),
  MASTER_KEY_PREVIOUS: masterKeySchema('MASTER_KEY_PREVIOUS'),
  // ── Monitorización y alertas (Fase 6) ──────────────────────────────────────
  // Webhook de Discord para las alertas. Es un secreto: solo aquí, nunca en la BD ni en los logs.
  // Solo se admiten URLs de Discord (ver isDiscordWebhookUrl): el worker hace peticiones a ella.
  DISCORD_WEBHOOK_URL: z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (!value) return null;
      if (!isDiscordWebhookUrl(value.trim())) {
        ctx.addIssue({
          code: 'custom',
          message: tr(
            'Debe ser una URL de webhook de Discord (https://discord.com/api/webhooks/...)',
            'Must be a Discord webhook URL (https://discord.com/api/webhooks/...)',
          ),
        });
        return z.NEVER;
      }
      return value.trim();
    }),
  // Origen del panel, para el enlace de cada alerta (p. ej. https://launchpad.example.com).
  PANEL_URL: z.url({ protocol: /^https?$/ }).optional(),
  // ── Limpieza de imágenes (Fase 8b) ─────────────────────────────────────────
  // Imágenes de versiones paradas que se conservan por proyecto (destinos de rollback). Las de los deploys
  // en curso o en marcha se conservan siempre, aparte de estas.
  IMAGES_KEEP_PER_PROJECT: z.coerce.number().int().min(1).max(50).default(3),
  // Caché de BuildKit: se borra la que tenga más de estas horas. 0 = no se toca (por defecto): la caché es
  // común a todo el host y la usan también otros servicios que construyen en la misma máquina.
  BUILD_CACHE_MAX_AGE_HOURS: z.coerce.number().int().min(0).max(8760).default(0),
  // Contenedores que se miden a la vez en cada vuelta del muestreo de métricas.
  METRICS_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  // ── Servicios del servidor (Fase 6b) ──────────────────────────────────────
  // Contenedores que se muestran como «Launchpad · plataforma» (nombres o prefijos con '*'). SOLO VISUAL:
  // un nombre lo puede poner cualquiera, así que no da ningún privilegio.
  PLATFORM_CONTAINERS: z.string().optional().transform(parsePlatformPatterns),
  // CPU, RAM y disco REALES de la VM (Fase 8a), no los del propio contenedor del worker: solo si se
  // montan el /proc y el disco del HOST en el worker, de solo lectura (docker-compose.prod.yml).
  // Sin fijarlas, se sigue viendo lo que ve el proceso por defecto (aproximado; ver docs/security.md).
  HOST_PROC_PATH: z
    .string()
    .refine(isAbsolute, {
      error: () =>
        tr('HOST_PROC_PATH debe ser una ruta absoluta', 'HOST_PROC_PATH must be an absolute path'),
    })
    .optional(),
  HOST_DISK_PATH: z
    .string()
    .refine(isAbsolute, {
      error: () =>
        tr('HOST_DISK_PATH debe ser una ruta absoluta', 'HOST_DISK_PATH must be an absolute path'),
    })
    .optional(),
  // ── PostgreSQL gestionado (Fase 7) ─────────────────────────────────────────
  // Rango del que se reparte una /24 a la red interna de cada BD (distinto del de las apps).
  DB_SUBNET_POOL: z
    .string()
    .refine((value) => parseCidr(value)?.prefix === 16, {
      error: () =>
        tr(
          'Debe ser un rango /16, p. ej. 10.203.0.0/16',
          'Must be a /16 range, e.g. 10.203.0.0/16',
        ),
    })
    .default('10.203.0.0/16'),
  // Rutas externas: rango del que sale la /24 de cada red launchpad-ext-<nombre> (Caddy, siempre la .2).
  EXTERNAL_SUBNET_POOL: z
    .string()
    .refine((value) => parseCidr(value)?.prefix === 16, {
      error: () =>
        tr(
          'Debe ser un rango /16, p. ej. 10.204.0.0/16',
          'Must be a /16 range, e.g. 10.204.0.0/16',
        ),
    })
    .default('10.204.0.0/16'),
  // Límites del contenedor de cada BD (decisión D8; por proyecto, más adelante).
  DB_CPUS: z.coerce.number().min(0.05).max(64).default(0.5),
  DB_MEMORY_MB: z.coerce.number().int().min(128).max(262_144).default(512),
  DB_PIDS_LIMIT: z.coerce.number().int().min(32).max(65_536).default(256),
  // Copias de seguridad (el worker escribe; la API solo lee, para las descargas) y dumps subidos para
  // importar (la API escribe; el worker los lee y los borra al terminar). Rutas absolutas. En desarrollo,
  // API y worker comparten máquina y estos valores por defecto; en producción, volúmenes compartidos.
  BACKUPS_DIR: z
    .string()
    .refine(isAbsolute, {
      error: () =>
        tr('BACKUPS_DIR debe ser una ruta absoluta', 'BACKUPS_DIR must be an absolute path'),
    })
    .default(join(tmpdir(), 'launchpad-backups')),
  IMPORTS_DIR: z
    .string()
    .refine(isAbsolute, {
      error: () =>
        tr('IMPORTS_DIR debe ser una ruta absoluta', 'IMPORTS_DIR must be an absolute path'),
    })
    .default(join(tmpdir(), 'launchpad-imports')),
  // Cada cuánto el worker compara BD, Docker y Caddy y corrige diferencias.
  RECONCILE_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(3600).default(30),
});

export type WorkerEnv = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): WorkerEnv {
  const result = envSchema
    .refine((env) => !env.MASTER_KEY_PREVIOUS || env.MASTER_KEY, {
      message: tr(
        'MASTER_KEY_PREVIOUS solo tiene sentido junto a MASTER_KEY (la nueva)',
        'MASTER_KEY_PREVIOUS only makes sense together with MASTER_KEY (the new one)',
      ),
      path: ['MASTER_KEY_PREVIOUS'],
    })
    .safeParse(source);
  if (!result.success) {
    // Solo los nombres de las variables que fallan, nunca sus valores.
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new Error(
      tr(
        `Configuración de entorno inválida:\n${problems}`,
        `Invalid environment configuration:\n${problems}`,
      ),
    );
  }
  return result.data;
}

export function keyringFromEnv(
  env: Pick<WorkerEnv, 'MASTER_KEY' | 'MASTER_KEY_PREVIOUS'>,
): Keyring | null {
  return env.MASTER_KEY ? { current: env.MASTER_KEY, previous: env.MASTER_KEY_PREVIOUS } : null;
}
