import { tr } from '@launchpad/shared';
import type Docker from 'dockerode';
import type { HealthCheckKind, SecretValue } from '@launchpad/shared';
import { appContainerName, ownedLabels, releaseContainerName } from './docker-resources';

// Especificación del contenedor de una app y sus garantías de seguridad.
//
// Se construye en una función pura (fácil de testear) y, antes de crearlo, assertSafeSpec() revisa la
// especificación final: si alguien añade por error un bind mount, un puerto publicado o un modo
// privilegiado, el deploy falla en vez de crear un contenedor inseguro.

export interface Limits {
  cpus: number;
  memoryMb: number;
  pidsLimit: number;
}

export interface AppContainerInput {
  projectId: string;
  deploymentId: string;
  imageTag: string;
  port: number;
  network: string;
  limits: Limits;
  // HEALTHCHECK que se fija al crear el contenedor (ver resolveHealthcheck), o null si no hay.
  healthcheck: Docker.HealthConfig | null;
  // Variables runtime del proyecto, ya descifradas (Fase 5). Solo existen aquí y en Docker.
  env: readonly SecretValue[];
}

const SECOND_NS = 1_000_000_000;

export function healthcheckFor(
  port: number,
  path: string,
  timeoutSeconds: number,
): Docker.HealthConfig {
  return {
    // Forma exec (sin shell): la ruta llega a wget como un único argumento. wget de busybox sale con
    // error ante 4xx/5xx, así que exige una respuesta 2xx/3xx: comprobación de DISPONIBILIDAD.
    Test: ['CMD', 'wget', '-q', '-T', '3', '-O', '/dev/null', `http://127.0.0.1:${port}${path}`],
    Interval: 10 * SECOND_NS,
    Timeout: 5 * SECOND_NS,
    Retries: 3,
    // Mientras arranca, los fallos no cuentan y se comprueba cada segundo.
    StartPeriod: timeoutSeconds * SECOND_NS,
    StartInterval: SECOND_NS,
  };
}

export function buildAppContainerSpec(input: AppContainerInput): Docker.ContainerCreateOptions {
  const memory = input.limits.memoryMb * 1024 * 1024;
  return {
    name: appContainerName(input.deploymentId),
    Image: input.imageTag,
    // PORT y las variables runtime del proyecto: solo en el contenedor, nunca en la imagen. Quien tenga
    // el socket de Docker puede verlas con `docker inspect` (solo la API... y el worker lo tienen).
    Env: [`PORT=${input.port}`, ...input.env.map(({ name, value }) => `${name}=${value}`)],
    Labels: ownedLabels('app', input.projectId, input.deploymentId),
    ...(input.healthcheck ? { Healthcheck: input.healthcheck } : {}),
    StopTimeout: 10,
    HostConfig: {
      // Recursos: una app no puede agotar la CPU, la RAM ni los procesos de la VM.
      NanoCpus: Math.round(input.limits.cpus * SECOND_NS),
      Memory: memory,
      MemorySwap: memory, // igual que Memory = sin swap
      PidsLimit: input.limits.pidsLimit,
      // Privilegios mínimos: sin capacidades de Linux y sin poder ganarlas (setuid, etc.).
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Privileged: false,
      // Proceso init pequeño como PID 1: reenvía señales (parada limpia) y recoge procesos zombi.
      Init: true,
      // Sobrevive a reinicios de Docker o de la VM. Los bucles de caídas se detectan con RestartCount.
      RestartPolicy: { Name: 'unless-stopped' },
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
      // Solo la red del proyecto y SIN puertos publicados: el único camino de entrada es Caddy.
      NetworkMode: input.network,
    },
    NetworkingConfig: { EndpointsConfig: { [input.network]: {} } },
  };
}

// Contenedor temporal del release command (Fase 9): las MISMAS garantías que el de la app (sin
// capacidades, sin poder ganarlas, límites, sin puertos, solo la red del proyecto; la de su BD se conecta
// aparte), las mismas variables runtime y la imagen de release. Diferencias: sin política de reinicio (se
// ejecuta una vez), sin healthcheck (no sirve tráfico) y sin PORT. `command` sustituye al CMD de la imagen y
// respeta su ENTRYPOINT, igual que `docker run <imagen> <args>`; null = el CMD de la imagen.
export function buildReleaseContainerSpec(input: {
  projectId: string;
  deploymentId: string;
  imageTag: string;
  network: string;
  limits: Limits;
  env: readonly SecretValue[];
  command: readonly string[] | null;
}): Docker.ContainerCreateOptions {
  const memory = input.limits.memoryMb * 1024 * 1024;
  return {
    name: releaseContainerName(input.deploymentId),
    Image: input.imageTag,
    ...(input.command ? { Cmd: [...input.command] } : {}),
    Env: input.env.map(({ name, value }) => `${name}=${value}`),
    Labels: ownedLabels('release', input.projectId, input.deploymentId),
    // Un HEALTHCHECK heredado de la imagen no tiene sentido en un proceso que termina.
    Healthcheck: { Test: ['NONE'] },
    StopTimeout: 10,
    HostConfig: {
      NanoCpus: Math.round(input.limits.cpus * SECOND_NS),
      Memory: memory,
      MemorySwap: memory,
      PidsLimit: input.limits.pidsLimit,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Privileged: false,
      Init: true,
      RestartPolicy: { Name: 'no' },
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '1' } },
      NetworkMode: input.network,
    },
    NetworkingConfig: { EndpointsConfig: { [input.network]: {} } },
  };
}

// Sonda HTTP de disponibilidad para Dockerfiles propios sin HEALTHCHECK: un contenedor efímero en la
// red del proyecto (el mismo camino que usará Caddy) que pide la raíz de la app. Cualquier respuesta
// HTTP cuenta como "disponible" (no se exige 2xx porque no sabemos qué rutas tiene la app).
export function buildProbeSpec(input: {
  projectId: string;
  deploymentId: string;
  image: string;
  network: string;
  target: string;
}): Docker.ContainerCreateOptions {
  return {
    name: `lp-probe-${input.deploymentId}`,
    Image: input.image,
    User: '65534:65534',
    Cmd: ['wget', '-S', '-q', '-T', '3', '-O', '/dev/null', `http://${input.target}/`],
    Labels: ownedLabels('probe', input.projectId, input.deploymentId),
    HostConfig: {
      NanoCpus: SECOND_NS / 10,
      Memory: 32 * 1024 * 1024,
      MemorySwap: 32 * 1024 * 1024,
      PidsLimit: 16,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Privileged: false,
      NetworkMode: input.network,
    },
    NetworkingConfig: { EndpointsConfig: { [input.network]: {} } },
  };
}

// Modos de namespace que comparten los del host (o de otro contenedor): rompen el aislamiento.
const FORBIDDEN_NAMESPACE_MODES = [
  'PidMode',
  'IpcMode',
  'UTSMode',
  'UsernsMode',
  'CgroupnsMode',
] as const;

export class UnsafeSpecError extends Error {}

export function assertSafeSpec(spec: Docker.ContainerCreateOptions): void {
  const host = (spec.HostConfig ?? {}) as Docker.HostConfig & Record<string, unknown>;
  const problems: string[] = [];
  if (host.Privileged) problems.push(tr('contenedor privilegiado', 'privileged container'));
  if ((host.Binds?.length ?? 0) > 0) problems.push('bind mounts');
  if ((host.Mounts?.length ?? 0) > 0) problems.push('montajes');
  if ((host.VolumesFrom?.length ?? 0) > 0)
    problems.push(tr('volúmenes de otro contenedor', 'volumes from another container'));
  if ((host.Devices?.length ?? 0) > 0) problems.push(tr('dispositivos del host', 'host devices'));
  if ((host.DeviceRequests?.length ?? 0) > 0)
    problems.push(tr('dispositivos (GPU)', 'devices (GPU)'));
  if ((host.DeviceCgroupRules?.length ?? 0) > 0)
    problems.push(tr('reglas de dispositivos', 'device rules'));
  if ((host.CapAdd?.length ?? 0) > 0)
    problems.push(tr('capacidades añadidas', 'added capabilities'));
  if (!host.CapDrop?.includes('ALL'))
    problems.push(tr('falta CapDrop ALL', 'CapDrop ALL is missing'));
  if (!host.SecurityOpt?.includes('no-new-privileges:true'))
    problems.push(tr('falta no-new-privileges', 'no-new-privileges is missing'));
  if (host.SecurityOpt?.some((opt: string) => opt.includes('unconfined')))
    problems.push(tr('perfil unconfined', 'unconfined profile'));
  if (Object.keys(host.PortBindings ?? {}).length > 0 || host.PublishAllPorts) {
    problems.push(tr('puertos publicados', 'published ports'));
  }
  const networkMode = host.NetworkMode ?? '';
  if (
    ['host', 'none', 'default', 'bridge', ''].includes(networkMode) ||
    networkMode.startsWith('container:')
  ) {
    problems.push(
      tr(
        `modo de red no permitido (${networkMode || 'vacío'})`,
        `network mode not allowed (${networkMode || 'empty'})`,
      ),
    );
  }
  for (const mode of FORBIDDEN_NAMESPACE_MODES) {
    const value = host[mode];
    if (typeof value === 'string' && (value === 'host' || value.startsWith('container:'))) {
      problems.push(`${mode}=${value}`);
    }
  }
  if (host.Sysctls && Object.keys(host.Sysctls).length > 0) problems.push('sysctls');
  // PORT lo fija Launchpad: una variable del proyecto no puede redefinirlo (ni otro nombre reservado).
  const envNames = (spec.Env ?? []).map((entry) =>
    entry.slice(0, entry.indexOf('=')).toUpperCase(),
  );
  if (envNames.filter((name) => name === 'PORT').length > 1)
    problems.push(tr('PORT duplicado', 'duplicate PORT'));
  if (!host.Memory || !host.NanoCpus || !host.PidsLimit)
    problems.push(tr('faltan límites de recursos', 'resource limits are missing'));
  // El socket de Docker (o cualquier ruta del host) no puede llegar al contenedor por ninguna vía.
  const volumes = Object.keys((spec as { Volumes?: Record<string, unknown> }).Volumes ?? {});
  if (volumes.some((path) => path.includes('docker.sock')))
    problems.push(tr('socket de Docker', 'Docker socket'));
  if (problems.length > 0) {
    throw new UnsafeSpecError(
      tr(
        `Especificación de contenedor insegura: ${problems.join(', ')}`,
        `Unsafe container specification: ${problems.join(', ')}`,
      ),
    );
  }
}

// ¿El usuario configurado en la imagen es root? Docker usa root si no hay USER. Variantes: "", "root",
// "0", "root:root", "0:0", "root:0", "0:root", "00", "+0" (Docker lo lee como 0)... Solo cuenta la parte del
// usuario (antes de ":"); un grupo 0 con un usuario sin privilegios no da privilegios de root.
export function isRootUser(user: string | undefined | null): boolean {
  const value = (user ?? '').trim();
  if (value === '') return true;
  const name = value.split(':')[0]!.trim().toLowerCase();
  return name === '' || name === 'root' || /^[+-]?0+$/.test(name);
}

// HEALTHCHECK a fijar según el tipo de comprobación:
// - generated: el HTTP de Launchpad (obligatorio en imágenes generadas).
// - image: el COMANDO del Dockerfile del repo, pero con nuestro ritmo durante el arranque (cada
//   segundo y con periodo de gracia = timeout). Sin esto, un HEALTHCHECK con el intervalo por defecto
//   (30 s) tardaría medio minuto en dar el primer resultado.
// - http-probe / liveness: ninguno (lo comprueba el worker desde fuera).
export function resolveHealthcheck(
  kind: HealthCheckKind,
  opts: { port: number; path: string; timeoutSeconds: number; image?: Docker.HealthConfig },
): Docker.HealthConfig | null {
  if (kind === 'generated') return healthcheckFor(opts.port, opts.path, opts.timeoutSeconds);
  if (kind === 'image' && opts.image?.Test) {
    return {
      Test: opts.image.Test,
      Interval: opts.image.Interval || 30 * SECOND_NS,
      Timeout: opts.image.Timeout || 30 * SECOND_NS,
      Retries: opts.image.Retries || 3,
      StartPeriod: Math.max(opts.image.StartPeriod ?? 0, opts.timeoutSeconds * SECOND_NS),
      StartInterval: SECOND_NS,
    };
  }
  return null;
}

export function healthKindFor(
  projectType: string,
  imageHealthcheck: { Test?: string[] } | undefined,
): HealthCheckKind {
  if (projectType !== 'dockerfile') return 'generated';
  const test = imageHealthcheck?.Test ?? [];
  // ["NONE"] desactiva explícitamente el healthcheck heredado de la imagen base.
  if (test.length > 0 && test[0] !== 'NONE') return 'image';
  return 'http-probe';
}
