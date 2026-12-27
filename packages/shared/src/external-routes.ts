import { tr } from './i18n';
import { z } from 'zod';
import { portSchema, RESERVED_SUBDOMAINS, SLUG_REGEX } from './project';

// Rutas externas: <subdominio>.<BASE_DOMAIN> → un servicio de la VM que no despliega Launchpad (p. ej. el
// proxy de otra web). Caddy termina el TLS con el certificado comodín y reenvía por una red Docker DEDICADA
// a ese servicio (launchpad-ext-<red>), a la que solo se conecta Caddy por parte de Launchpad.

export const EXTERNAL_NETWORK_PREFIX = 'launchpad-ext-';
// Nombre corto de la red (lo que va tras el prefijo). Etiqueta DNS de hasta 40 caracteres.
export const EXTERNAL_NETWORK_SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

export function externalNetworkName(slug: string): string {
  return `${EXTERNAL_NETWORK_PREFIX}${slug}`;
}

// Caddy tiene SIEMPRE la .2 de la /24 de su red externa (las IPs dinámicas salen de .128-.255): así el
// servicio de destino puede fijar esa IP como proxy de confianza (trusted_proxies).
export function caddyIpInSubnet(subnet: string): string {
  const [ip] = subnet.split('/');
  const parts = ip!.split('.');
  return `${parts[0]}.${parts[1]}.${parts[2]}.2`;
}

// Las rutas externas pueden usar subdominios reservados por entorno (RESERVED_SUBDOMAINS de la VM, como
// "n8n", que impiden a un PROYECTO quedárselos), pero nunca los fijos de la plataforma (launchpad...).
export const externalSubdomainSchema = z
  .string()
  .trim()
  .regex(SLUG_REGEX, {
    error: () =>
      tr(
        'Subdominio inválido: minúsculas, números y guiones (1-63)',
        'Invalid subdomain: lowercase letters, numbers and hyphens (1-63)',
      ),
  })
  .refine((value) => !(RESERVED_SUBDOMAINS as readonly string[]).includes(value), {
    error: () => tr('Ese subdominio es de la plataforma', 'That subdomain belongs to the platform'),
  });

export const externalNetworkSlugSchema = z
  .string()
  .trim()
  .regex(EXTERNAL_NETWORK_SLUG_REGEX, {
    error: () =>
      tr(
        'Red inválida: minúsculas, números y guiones (1-40)',
        'Invalid network: lowercase letters, numbers and hyphens (1-40)',
      ),
  });

// Nombres que Caddy resolvería hacia Launchpad (está en lp-control y en las redes de los proyectos): una
// ruta pública nunca puede apuntar a ellos. El worker comprueba además, al aplicarla, que el destino está
// en la red externa de la ruta y en ninguna otra red de Caddy.
const FORBIDDEN_UPSTREAMS = ['api', 'web', 'worker', 'postgres', 'redis', 'caddy', 'localhost'];
const FORBIDDEN_UPSTREAM_PREFIXES = ['launchpad', 'lp-', 'ld-'];
export const UPSTREAM_HOST_REGEX = /^[a-z0-9](?:[a-z0-9_.-]{0,126}[a-z0-9])?$/;

export function upstreamHostIssue(value: string): string | null {
  if (!UPSTREAM_HOST_REGEX.test(value))
    return tr(
      'Nombre de contenedor inválido: minúsculas, números, ".", "_" y "-"',
      'Invalid container name: lowercase letters, numbers, ".", "_" and "-"',
    );
  // Sin IPs literales: el destino se identifica por nombre en su red, nunca por dirección.
  if (/^[0-9.]+$/.test(value))
    return tr('Usa el nombre del contenedor, no una IP', 'Use the container name, not an IP');
  if (FORBIDDEN_UPSTREAMS.includes(value) || value.split('.')[0] === 'localhost')
    return tr('Ese nombre es de Launchpad', 'That name belongs to Launchpad');
  if (FORBIDDEN_UPSTREAM_PREFIXES.some((prefix) => value.startsWith(prefix)))
    return tr(
      `Los nombres que empiezan por ${FORBIDDEN_UPSTREAM_PREFIXES.join(', ')} son de Launchpad`,
      `Names starting with ${FORBIDDEN_UPSTREAM_PREFIXES.join(', ')} belong to Launchpad`,
    );
  return null;
}

export const upstreamHostSchema = z
  .string()
  .trim()
  .superRefine((value, ctx) => {
    const issue = upstreamHostIssue(value);
    if (issue) ctx.addIssue({ code: 'custom', message: issue });
  });

export const createExternalRouteSchema = z.strictObject({
  subdomain: externalSubdomainSchema,
  network: externalNetworkSlugSchema,
  upstreamHost: upstreamHostSchema,
  upstreamPort: portSchema,
});
export type CreateExternalRouteInput = z.infer<typeof createExternalRouteSchema>;

export const updateExternalRouteSchema = createExternalRouteSchema
  .partial()
  .refine((value) => Object.keys(value).length > 0, {
    error: () => tr('No hay nada que cambiar', 'There is nothing to change'),
  });
export type UpdateExternalRouteInput = z.infer<typeof updateExternalRouteSchema>;

export interface ExternalRoute {
  id: string;
  subdomain: string;
  url: string;
  network: string;
  networkName: string;
  // Subred de la red externa y la IP fija de Caddy en ella; null hasta que el worker crea la red.
  networkSubnet: string | null;
  caddyIp: string | null;
  upstreamHost: string;
  upstreamPort: number;
  // Estado que escribe el worker: aplicada en Caddy (appliedAt sin error) o por qué no (error).
  appliedAt: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export const EXTERNAL_ROUTE_ACTIONS = ['created', 'updated', 'deleted'] as const;
export type ExternalRouteAction = (typeof EXTERNAL_ROUTE_ACTIONS)[number];

export interface ExternalRouteAuditEntry {
  id: string;
  routeId: string;
  subdomain: string;
  action: ExternalRouteAction;
  detail: string;
  createdAt: string;
}
