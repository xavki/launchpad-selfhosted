import { readFile, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';
import type Docker from 'dockerode';
import type { Redis } from 'ioredis';
import {
  managedDbContainerName,
  cpuPercent,
  HOST_INFO_KEY,
  isAllInterfaces,
  matchesPlatform,
  memoryUsage,
  serviceWarnings,
  SERVICES_DISK_KEY,
  SERVICES_MAX,
  SERVICES_SNAPSHOT_KEY,
  type DockerDiskUsage,
  type DockerStatsLike,
  type HostInfo,
  type ServiceGroup,
  type ServiceHealth,
  type ServiceInfo,
  type ServicePort,
} from '@launchpad/shared';
import { appContainerName, LABELS } from './docker-resources';
import { mapLimit } from './metrics';

// «Servicios del servidor» (Fase 6b), SOLO LECTURA: ningún código de aquí arranca, para o borra nada.
//
// LISTA BLANCA: de lo que devuelve `docker inspect` solo pasan los campos de toServiceInfo, que construye
// un objeto NUEVO. Nunca se copian Config.Env (contraseñas de otros servicios), Config.Cmd / Entrypoint /
// Args / Path (comandos con secretos), las rutas del host de los montajes, las IPs de las redes ni las
// etiquetas (salvo launchpad.* y el proyecto/servicio de Compose). Es lo único que llega a Redis.

// Lo mínimo que se usa de `docker inspect` (el resto ni se tipa, para no tentar a usarlo).
export interface InspectLike {
  Id: string;
  Name: string;
  RestartCount?: number;
  State: {
    Status: string;
    Running?: boolean;
    StartedAt?: string;
    ExitCode?: number;
    OOMKilled?: boolean;
    Health?: { Status?: string };
  };
  Config: { Image?: string; Labels?: Record<string, string> | null };
  HostConfig: { Privileged?: boolean; NetworkMode?: string; Memory?: number };
  NetworkSettings: {
    Ports?: Record<string, { HostIp?: string; HostPort?: string }[] | null> | null;
    Networks?: Record<string, unknown> | null;
  };
  Mounts?: { Type?: string; Source?: string; Destination?: string }[];
}

const DOCKER_SOCKET = /(^|\/)docker\.sock$/;

function cleanName(name: string): string {
  return name.replace(/^\//, '');
}

// Imagen legible: "repo:tag" tal cual; un id ("sha256:…") se acorta.
function imageName(image: string | undefined): string {
  if (!image) return '';
  return image.startsWith('sha256:') ? image.slice(0, 19) : image;
}

// App de Launchpad: etiquetas de Launchpad Y el nombre exacto que Launchpad da a ese deploy. Un contenedor
// ajeno que copie las etiquetas con otro nombre no pasa (misma regla que la comprobación de propiedad).
export function isLaunchpadApp(name: string, labels: Record<string, string>): boolean {
  const deploymentId = labels[LABELS.deployment];
  return (
    labels[LABELS.managed] === 'true' &&
    labels[LABELS.role] === 'app' &&
    !!deploymentId &&
    name === appContainerName(deploymentId)
  );
}

// BD gestionada de Launchpad (Fase 7): etiquetas de rol db + el nombre exacto que le da Launchpad.
export function isLaunchpadDb(name: string, labels: Record<string, string>): boolean {
  const projectId = labels[LABELS.project];
  return (
    labels[LABELS.managed] === 'true' &&
    labels[LABELS.role] === 'db' &&
    !!projectId &&
    name === managedDbContainerName(projectId)
  );
}

export function classify(
  name: string,
  labels: Record<string, string>,
  platformPatterns: readonly string[],
): ServiceGroup {
  if (isLaunchpadApp(name, labels)) return 'launchpad-app';
  if (isLaunchpadDb(name, labels)) return 'launchpad-db';
  // Solo visual: el nombre no da ningún privilegio (ver logsRequireOptIn).
  if (matchesPlatform(name, platformPatterns)) return 'platform';
  return 'external';
}

export function toServiceInfo(info: InspectLike, platformPatterns: readonly string[]): ServiceInfo {
  const name = cleanName(info.Name);
  const labels = info.Config.Labels ?? {};
  const ports: ServicePort[] = [];
  for (const [key, bindings] of Object.entries(info.NetworkSettings.Ports ?? {})) {
    const [containerPort, protocol = 'tcp'] = key.split('/');
    for (const b of bindings ?? []) {
      if (!b.HostPort) continue;
      const hostIp = b.HostIp ?? '';
      ports.push({
        hostIp,
        hostPort: Number(b.HostPort),
        containerPort: Number(containerPort),
        protocol,
        allInterfaces: isAllInterfaces(hostIp),
      });
    }
  }
  const mounts = (info.Mounts ?? []).map((m) => ({
    type: m.Type ?? 'unknown',
    destination: m.Destination ?? '',
  }));
  const dockerSocketMounted = (info.Mounts ?? []).some(
    (m) => DOCKER_SOCKET.test(m.Source ?? '') || DOCKER_SOCKET.test(m.Destination ?? ''),
  );
  const privileged = info.HostConfig.Privileged === true;
  const hostNetwork = info.HostConfig.NetworkMode === 'host';
  return {
    name,
    id: info.Id.slice(0, 12),
    image: imageName(info.Config.Image),
    group: classify(name, labels, platformPatterns),
    composeProject: labels['com.docker.compose.project'] ?? null,
    composeService: labels['com.docker.compose.service'] ?? null,
    state: info.State.Status,
    startedAt:
      info.State.StartedAt && !info.State.StartedAt.startsWith('0001')
        ? info.State.StartedAt
        : null,
    exitCode: info.State.Running ? null : (info.State.ExitCode ?? null),
    oomKilled: info.State.OOMKilled === true,
    // Docker conserva el último estado de salud de un contenedor parado: solo cuenta si está en marcha.
    health: info.State.Running
      ? ((info.State.Health?.Status as ServiceHealth | undefined) ?? 'none')
      : 'none',
    restartCount: info.RestartCount ?? 0,
    memoryLimitBytes: info.HostConfig.Memory ? info.HostConfig.Memory : null,
    ports,
    networks: Object.keys(info.NetworkSettings.Networks ?? {}),
    mounts,
    warnings: serviceWarnings({ ports, dockerSocketMounted, privileged, hostNetwork }),
    cpuPercent: null,
    memoryBytes: null,
  };
}

export interface ServicesDeps {
  docker: Docker;
  redis: Redis;
  concurrency: number;
  platformPatterns: readonly string[];
  // Inyectable para los tests. En desarrollo, el disco y el /proc del propio contenedor del worker
  // (aproximado). En producción (Fase 8a), los del HOST, montados de solo lectura: docker-compose.prod.yml
  // los fija con HOST_DISK_PATH y HOST_PROC_PATH.
  diskPath?: string;
  procPath?: string;
}

// `os.loadavg()/totalmem()/freemem()` leen el /proc del propio contenedor (aproximado). Con
// `procPath` puesto (el /proc del host, montado de solo lectura), se parsean sus ficheros
// directamente: Node no deja elegir la ruta de esas funciones.
async function readLoadAvg(procPath: string): Promise<[number, number, number]> {
  const text = await readFile(join(procPath, 'loadavg'), 'utf8');
  const [one, five, fifteen] = text.trim().split(/\s+/).map(Number);
  return [one ?? 0, five ?? 0, fifteen ?? 0];
}

// MemAvailable (no MemFree): es la misma cifra que muestra `free -h` en su columna "disponible"
// (cuenta la caché reclamable), más fiel que el "libre" crudo de `os.freemem()`.
async function readMemInfo(procPath: string): Promise<{ totalBytes: number; freeBytes: number }> {
  const text = await readFile(join(procPath, 'meminfo'), 'utf8');
  const kb = (label: string) => {
    const match = text.match(new RegExp(`^${label}:\\s*(\\d+)\\s*kB`, 'm'));
    return match ? Number(match[1]) * 1024 : 0;
  };
  const totalBytes = kb('MemTotal');
  const freeBytes = kb('MemAvailable') || kb('MemFree');
  return { totalBytes, freeBytes };
}

// Muestreo de servicios y del host cada SERVICES_INTERVAL_SECONDS. Nunca se solapa con la vuelta anterior.
export class ServicesSampler {
  private running = false;

  constructor(private readonly deps: ServicesDeps) {}

  async sampleOnce(): Promise<'skipped' | number> {
    if (this.running) return 'skipped';
    this.running = true;
    try {
      const list = (await this.deps.docker.listContainers({ all: true })).slice(0, SERVICES_MAX);
      const services = (
        await mapLimit(list, this.deps.concurrency, async (c) => {
          try {
            const info = (await this.deps.docker
              .getContainer(c.Id)
              .inspect()) as unknown as InspectLike;
            const service = toServiceInfo(info, this.deps.platformPatterns);
            if (info.State.Running) {
              const stats = (await this.deps.docker
                .getContainer(c.Id)
                .stats({ stream: false })) as DockerStatsLike;
              service.cpuPercent = cpuPercent(stats);
              service.memoryBytes = memoryUsage(stats);
            }
            return service;
          } catch {
            return null; // desapareció entre la lista y el inspect
          }
        })
      ).filter((s): s is ServiceInfo => s !== null);
      services.sort((a, b) => a.name.localeCompare(b.name));
      const host = await this.hostInfo();
      await this.deps.redis
        .multi()
        .set(SERVICES_SNAPSHOT_KEY, JSON.stringify({ ts: Date.now(), services }), 'EX', 120)
        .set(HOST_INFO_KEY, JSON.stringify(host), 'EX', 120)
        .exec();
      return services.length;
    } finally {
      this.running = false;
    }
  }

  // `docker info` siempre es del host real (lo da el propio demonio). CPU/RAM/disco, solo si
  // HOST_PROC_PATH/HOST_DISK_PATH están montados (Fase 8a); si no, lo que ve el contenedor del
  // worker (aproximado; ver docs/security.md).
  async hostInfo(): Promise<HostInfo> {
    const info = (await this.deps.docker.info()) as {
      NCPU?: number;
      MemTotal?: number;
      ServerVersion?: string;
      OperatingSystem?: string;
      Architecture?: string;
      Containers?: number;
      Images?: number;
    };
    const cpus = info.NCPU || os.cpus().length || 1;
    const procPath = this.deps.procPath;
    const load = procPath
      ? await readLoadAvg(procPath)
      : (os.loadavg() as [number, number, number]);
    const mem = procPath
      ? await readMemInfo(procPath)
      : { totalBytes: info.MemTotal ?? os.totalmem(), freeBytes: os.freemem() };
    let diskTotalBytes: number | null = null;
    let diskFreeBytes: number | null = null;
    try {
      const fs = await statfs(this.deps.diskPath ?? '/');
      diskTotalBytes = fs.blocks * fs.bsize;
      diskFreeBytes = fs.bavail * fs.bsize;
    } catch {
      // Sin acceso al disco: se deja vacío.
    }
    return {
      ts: Date.now(),
      cpus,
      memoryTotalBytes: mem.totalBytes,
      memoryFreeBytes: mem.freeBytes,
      loadAverage: load,
      cpuApproxPercent: Math.round((load[0] / cpus) * 1000) / 10,
      diskTotalBytes,
      diskFreeBytes,
      dockerVersion: info.ServerVersion ?? '',
      os: info.OperatingSystem ?? '',
      architecture: info.Architecture ?? '',
      containers: info.Containers ?? 0,
      images: info.Images ?? 0,
    };
  }
}

// Disco por contenedor y de Docker, cada SERVICES_DISK_INTERVAL_SECONDS: `docker ps --size` y
// `docker system df` son caros. Nunca se solapa con la medida anterior.
export class DiskSampler {
  private running = false;

  constructor(private readonly deps: Pick<ServicesDeps, 'docker' | 'redis'>) {}

  async sampleOnce(): Promise<'skipped' | DockerDiskUsage> {
    if (this.running) return 'skipped';
    this.running = true;
    try {
      const list = (await this.deps.docker.listContainers({ all: true, size: true })) as {
        Names?: string[];
        SizeRw?: number;
        SizeRootFs?: number;
      }[];
      const byContainer: DockerDiskUsage['byContainer'] = {};
      for (const c of list.slice(0, SERVICES_MAX)) {
        const name = cleanName(c.Names?.[0] ?? '');
        if (name)
          byContainer[name] = {
            sizeRwBytes: c.SizeRw ?? null,
            sizeRootFsBytes: c.SizeRootFs ?? null,
          };
      }
      const df = (await this.deps.docker.df()) as {
        LayersSize?: number;
        Containers?: { SizeRw?: number }[];
        Volumes?: { UsageData?: { Size?: number } }[];
        BuildCache?: { Size?: number }[];
      };
      const usage: DockerDiskUsage = {
        ts: Date.now(),
        imagesBytes: df.LayersSize ?? 0,
        containersBytes: (df.Containers ?? []).reduce(
          (sum, c) => sum + Math.max(0, c.SizeRw ?? 0),
          0,
        ),
        volumesBytes: (df.Volumes ?? []).reduce(
          (sum, v) => sum + Math.max(0, v.UsageData?.Size ?? 0),
          0,
        ),
        buildCacheBytes: (df.BuildCache ?? []).reduce(
          (sum, b) => sum + Math.max(0, b.Size ?? 0),
          0,
        ),
        byContainer,
      };
      await this.deps.redis.set(SERVICES_DISK_KEY, JSON.stringify(usage), 'EX', 60 * 60);
      return usage;
    } finally {
      this.running = false;
    }
  }
}
