import { tr } from './i18n';
import { z } from 'zod';

// «Servicios del servidor» (Fase 6b): todos los contenedores de la máquina, también los ajenos a
// Launchpad, en SOLO LECTURA. El worker lee Docker y deja en Redis únicamente los campos de la lista
// blanca (ver toServiceInfo en el worker); la API los lee de ahí.

// Grupo, SOLO VISUAL:
// - launchpad-app: contenedor de una app de Launchpad (etiquetas + nombre exacto según el deploy).
// - launchpad-db: BD gestionada de un proyecto (Fase 7; etiquetas + nombre exacto según el proyecto).
// - platform: los del propio Launchpad (Caddy, Postgres, Redis...), reconocidos por NOMBRE
//   (PLATFORM_CONTAINERS). Un nombre lo puede poner cualquiera, así que no da ningún privilegio.
// - external: todo lo demás (n8n, otra web...).
export const SERVICE_GROUPS = ['launchpad-app', 'launchpad-db', 'platform', 'external'] as const;
export type ServiceGroup = (typeof SERVICE_GROUPS)[number];

// ¿Hace falta activar sus logs a mano (con aviso)? Para todo lo que no sea una app de Launchpad: los de la
// plataforma también (decisión del usuario). Las apps de Launchpad tienen sus logs, ocultados, en la página
// del proyecto. La decisión depende de si es una app de Launchpad (etiquetas + propiedad), nunca del nombre.
// Las BD gestionadas tampoco: sus logs, con la contraseña oculta, están en la página del proyecto.
export function logsRequireOptIn(group: ServiceGroup): boolean {
  return group !== 'launchpad-app' && group !== 'launchpad-db';
}

export interface ServicePort {
  hostIp: string;
  hostPort: number;
  containerPort: number;
  protocol: string;
  // Publicado en todas las interfaces (0.0.0.0, ::): accesible desde fuera de la máquina.
  allInterfaces: boolean;
}

export interface ServiceMount {
  type: string;
  // Solo el destino dentro del contenedor; la ruta del host nunca sale del worker.
  destination: string;
}

export const SERVICE_WARNINGS = [
  'port-all-interfaces',
  'docker-socket',
  'privileged',
  'host-network',
] as const;
export type ServiceWarning = (typeof SERVICE_WARNINGS)[number];

export type ServiceHealth = 'healthy' | 'unhealthy' | 'starting' | 'none';

export interface ServiceInfo {
  name: string;
  id: string; // 12 primeros caracteres
  image: string;
  group: ServiceGroup;
  composeProject: string | null;
  composeService: string | null;
  state: string; // running, exited, restarting...
  startedAt: string | null;
  exitCode: number | null;
  oomKilled: boolean;
  health: ServiceHealth;
  restartCount: number;
  memoryLimitBytes: number | null;
  ports: ServicePort[];
  networks: string[];
  mounts: ServiceMount[];
  warnings: ServiceWarning[];
  // Del muestreo de stats (solo si está en marcha).
  cpuPercent: number | null;
  memoryBytes: number | null;
}

export interface ServiceDisk {
  sizeRwBytes: number | null;
  sizeRootFsBytes: number | null;
}

export interface HostInfo {
  ts: number;
  cpus: number;
  memoryTotalBytes: number;
  // Aproximados: lo que ve el worker (en un contenedor, /proc suele mostrar el host). Ver docs.
  memoryFreeBytes: number;
  loadAverage: [number, number, number];
  cpuApproxPercent: number; // carga media de 1 min / núcleos × 100
  diskTotalBytes: number | null;
  diskFreeBytes: number | null;
  dockerVersion: string;
  os: string;
  architecture: string;
  containers: number;
  images: number;
}

export interface DockerDiskUsage {
  ts: number;
  imagesBytes: number;
  containersBytes: number;
  volumesBytes: number;
  buildCacheBytes: number;
  byContainer: Record<string, ServiceDisk>;
}

export interface ServicesResponse {
  ts: number | null;
  host: HostInfo | null;
  disk: DockerDiskUsage | null;
  services: (ServiceInfo & ServiceDisk & { logsEnabled: boolean })[];
}

export interface ServiceLogAuditEntry {
  id: string;
  containerName: string;
  action: 'enabled' | 'disabled';
  createdAt: string;
}

// Avisos de seguridad de un contenedor (funciones puras: se prueban sin Docker).
export function serviceWarnings(info: {
  ports: Pick<ServicePort, 'allInterfaces'>[];
  dockerSocketMounted: boolean;
  privileged: boolean;
  hostNetwork: boolean;
}): ServiceWarning[] {
  const warnings: ServiceWarning[] = [];
  if (info.ports.some((p) => p.allInterfaces)) warnings.push('port-all-interfaces');
  if (info.dockerSocketMounted) warnings.push('docker-socket');
  if (info.privileged) warnings.push('privileged');
  if (info.hostNetwork) warnings.push('host-network');
  return warnings;
}

export function isAllInterfaces(hostIp: string): boolean {
  return hostIp === '' || hostIp === '0.0.0.0' || hostIp === '::' || hostIp === '[::]';
}

// Nombres de contenedor de Docker: [a-zA-Z0-9][a-zA-Z0-9_.-]+. Se valida antes de usarlo en una clave de
// Redis, en la BD o para buscarlo (siempre por nombre exacto en la lista, nunca construyendo rutas).
export const CONTAINER_NAME_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
export const containerNameSchema = z.string().regex(CONTAINER_NAME_REGEX, {
  error: () => tr('Nombre de contenedor inválido', 'Invalid container name'),
});

export const logOptInSchema = z.strictObject({
  // El aviso de que Launchpad no puede ocultar sus secretos tiene que aceptarse explícitamente.
  acknowledge: z.literal(true, {
    error: () =>
      tr(
        'Hay que aceptar el aviso: Launchpad no puede ocultar sus secretos',
        'You must accept the warning: Launchpad cannot hide its secrets',
      ),
  }),
});

// ── Redis ──
export const SERVICES_SNAPSHOT_KEY = 'services:snapshot';
export const SERVICES_DISK_KEY = 'services:disk';
export const HOST_INFO_KEY = 'services:host';
export const SERVICES_INTERVAL_SECONDS = 15;
export const SERVICES_DISK_INTERVAL_SECONDS = 10 * 60;
export const SERVICES_MAX = 200;
export const SERVICE_LOG_TAIL_LINES = 100;
export const SERVICE_LOG_TTL_SECONDS = 10 * 60;
export const SERVICE_LOG_INTEREST_PATTERN = 'service-logs:want:*';

export function serviceLogInterestKey(name: string): string {
  return `service-logs:want:${name}`;
}

export function serviceLogStreamKey(name: string): string {
  return `service:${name}:log`;
}

// PLATFORM_CONTAINERS: lista separada por comas de nombres o prefijos con '*' al final ("launchpad-*").
export function parsePlatformPatterns(raw: string | undefined): string[] {
  return (raw ?? 'launchpad-*')
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

export function matchesPlatform(name: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => (p.endsWith('*') ? name.startsWith(p.slice(0, -1)) : name === p));
}
