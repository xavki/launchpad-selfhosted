import { tr } from '@launchpad/shared';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isIP } from 'node:net';
import { z } from 'zod';
import { parseReservedList, DEFAULT_IMPORT_MAX_MB } from '@launchpad/shared';
import { parseMasterKey, type Keyring } from '@launchpad/shared/crypto';

// IP o red (CIDR) de confianza para leer X-Forwarded-For. Se rechaza "true", "*" y cualquier red /0:
// confiar en todo el mundo permitiría a cualquiera falsificar su IP (y saltarse el rate limit).
export function parseTrustedProxies(raw: string | undefined): string[] {
  const items = (raw ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  for (const item of items) {
    const [ip, prefix, ...rest] = item.split('/');
    const version = isIP(ip ?? '');
    const maxPrefix = version === 4 ? 32 : 128;
    const validPrefix =
      prefix === undefined ||
      (/^\d{1,3}$/.test(prefix) && Number(prefix) >= 1 && Number(prefix) <= maxPrefix);
    if (version === 0 || rest.length > 0 || !validPrefix) {
      throw new Error(
        tr(
          `"${item}" no es una IP o red concreta (se rechazan true, * y /0)`,
          `"${item}" is not a specific IP or network (true, * and /0 are rejected)`,
        ),
      );
    }
  }
  return items;
}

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
  API_HOST: z.string().default('127.0.0.1'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  // Redis: cola de builds (BullMQ) y streams de logs.
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),
  WEB_ORIGIN: z.url().default('http://localhost:5173'),
  // Proxy (Caddy) del que se acepta X-Forwarded-For: lista de IPs/redes concretas. Vacío = no se
  // confía en ningún proxy (request.ip es la IP de la conexión). Obligatorio en producción.
  TRUST_PROXY: z
    .string()
    .optional()
    .transform((value, ctx) => {
      try {
        return parseTrustedProxies(value);
      } catch (error) {
        ctx.addIssue({ code: 'custom', message: (error as Error).message });
        return z.NEVER;
      }
    }),
  // URL base pública de las apps: cada proyecto vive en <protocolo>//<subdominio>.<host>.
  // Producción: https://example.com. Desarrollo local con Caddy: http://localhost:8080.
  PUBLIC_BASE_URL: z.url({ protocol: /^https?$/ }).default('http://localhost:8080'),
  // Subdominios reservados además de los fijos (p. ej. los de otros servicios de la VM).
  RESERVED_SUBDOMAINS: z.string().optional().transform(parseReservedList),
  SESSION_TTL_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .max(24 * 30)
    .default(24 * 7),
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(5),
  // Clave maestra para cifrar secretos en la BD (32 bytes en base64). La tienen la API y el worker.
  // Sin ella no se pueden configurar webhooks ni variables (los endpoints responden 503).
  MASTER_KEY: masterKeySchema('MASTER_KEY'),
  // Solo durante una rotación: la clave anterior, para descifrar lo que aún no se ha vuelto a cifrar
  // (con src/scripts/rotate-keys.ts; el procedimiento está en docs/security.md).
  MASTER_KEY_PREVIOUS: masterKeySchema('MASTER_KEY_PREVIOUS'),
  // Webhooks: peticiones por minuto con firma VÁLIDA por proyecto, y peticiones con firma inválida
  // (o proyecto inexistente) por IP. Son contadores separados: sin conocer el secreto de un proyecto
  // nadie puede agotar su límite.
  WEBHOOK_PROJECT_LIMIT_PER_MIN: z.coerce.number().int().min(1).max(10_000).default(60),
  WEBHOOK_INVALID_IP_LIMIT_PER_MIN: z.coerce.number().int().min(1).max(10_000).default(30),
  // ── BD gestionada (Fase 7) ─────────────────────────────────────────────────
  // Copias (la API solo las lee, para descargarlas) y dumps subidos para importar (la API los escribe).
  // Deben ser los mismos directorios que en el worker.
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
  // Tamaño máximo de un dump subido para importar.
  IMPORT_MAX_MB: z.coerce.number().int().min(1).max(100_000).default(DEFAULT_IMPORT_MAX_MB),
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema
    .refine((env) => env.NODE_ENV !== 'production' || env.TRUST_PROXY.length > 0, {
      message: tr(
        'En producción hay que indicar la IP o red de Caddy',
        "In production you must set Caddy's IP or network",
      ),
      path: ['TRUST_PROXY'],
    })
    .refine((env) => !env.MASTER_KEY_PREVIOUS || env.MASTER_KEY, {
      message: tr(
        'MASTER_KEY_PREVIOUS solo tiene sentido junto a MASTER_KEY (la nueva)',
        'MASTER_KEY_PREVIOUS only makes sense together with MASTER_KEY (the new one)',
      ),
      path: ['MASTER_KEY_PREVIOUS'],
    })
    .refine(
      (env) =>
        !env.MASTER_KEY_PREVIOUS ||
        !env.MASTER_KEY ||
        !env.MASTER_KEY_PREVIOUS.equals(env.MASTER_KEY),
      {
        message: tr(
          'MASTER_KEY_PREVIOUS es igual a MASTER_KEY',
          'MASTER_KEY_PREVIOUS is the same as MASTER_KEY',
        ),
        path: ['MASTER_KEY_PREVIOUS'],
      },
    )
    .safeParse(source);
  if (!result.success) {
    // No imprimimos los valores (podrían ser secretos), solo qué variables fallan.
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

// Llavero para descifrar: la clave actual y, durante una rotación, la anterior. null = sin MASTER_KEY.
export function keyringFromEnv(
  env: Pick<Env, 'MASTER_KEY' | 'MASTER_KEY_PREVIOUS'>,
): Keyring | null {
  return env.MASTER_KEY ? { current: env.MASTER_KEY, previous: env.MASTER_KEY_PREVIOUS } : null;
}
