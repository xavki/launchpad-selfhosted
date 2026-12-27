import { tr } from '@launchpad/shared';
import type Docker from 'dockerode';
import { managedDbContainerName } from '@launchpad/shared';
import { ownedLabels } from './docker-resources';

// Especificación del contenedor de una BD gestionada (Fase 7) y sus garantías, igual que con las apps:
// una función pura (fácil de testear) y assertSafeDbSpec() revisa la especificación final antes de crearlo.
//
// - Sin root: arranca directamente con el usuario postgres de la imagen (uid 70 en la alpine, 999 en la de
//   pgvector; Fase 9d: MANAGED_DB_FLAVORS). Comprobado en el spike:
//   con un volumen nuevo, Docker copia los permisos del directorio de datos de la imagen.
// - Sin capacidades, sin poder ganarlas y con el sistema de ficheros de solo lectura (salvo el volumen y
//   dos tmpfs: el socket local y /tmp).
// - Solo la red interna de su proyecto y SIN puertos publicados: nadie de fuera llega a ella.
// - Límites de CPU, RAM y procesos, reinicio automático y healthcheck con pg_isready.

export interface DbContainerInput {
  projectId: string;
  image: string;
  // Usuario postgres de ESA imagen (Fase 9d: depende del tipo de BD).
  uid: number;
  network: string;
  volume: string;
  cpus: number;
  memoryMb: number;
  pidsLimit: number;
  // Contraseña del superusuario: la imagen la exige para iniciar un volumen vacío. No se guarda en ningún
  // sitio (el worker administra por el socket local) y en un volumen ya iniciado se ignora.
  superuserPassword: string;
}

const SECOND_NS = 1_000_000_000;
export const DB_DATA_DIR = '/var/lib/postgresql/data';

export function buildDbContainerSpec(input: DbContainerInput): Docker.ContainerCreateOptions {
  const memory = input.memoryMb * 1024 * 1024;
  return {
    name: managedDbContainerName(input.projectId),
    Image: input.image,
    User: `${input.uid}:${input.uid}`,
    Env: [`POSTGRES_PASSWORD=${input.superuserPassword}`],
    Labels: ownedLabels('db', input.projectId),
    Healthcheck: {
      Test: ['CMD', 'pg_isready', '-q', '-h', '/var/run/postgresql'],
      Interval: 10 * SECOND_NS,
      Timeout: 5 * SECOND_NS,
      Retries: 3,
      StartPeriod: 60 * SECOND_NS,
      StartInterval: SECOND_NS,
    },
    // Parada limpia (Postgres hace checkpoint al recibir SIGINT/SIGTERM).
    StopTimeout: 30,
    HostConfig: {
      NanoCpus: Math.round(input.cpus * SECOND_NS),
      Memory: memory,
      MemorySwap: memory,
      PidsLimit: input.pidsLimit,
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges:true'],
      Privileged: false,
      ReadonlyRootfs: true,
      Tmpfs: {
        '/var/run/postgresql': `rw,noexec,nosuid,size=16m,uid=${input.uid},gid=${input.uid},mode=0775`,
        '/tmp': 'rw,noexec,nosuid,size=64m',
      },
      // Memoria compartida de Postgres (por defecto Docker da 64 MB).
      ShmSize: 128 * 1024 * 1024,
      // El volumen de datos: el ÚNICO montaje. Volumen con nombre de Docker, nunca una ruta del host.
      Mounts: [{ Type: 'volume', Source: input.volume, Target: DB_DATA_DIR }],
      RestartPolicy: { Name: 'unless-stopped' },
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
      NetworkMode: input.network,
    },
    NetworkingConfig: { EndpointsConfig: { [input.network]: {} } },
  };
}

export class UnsafeDbSpecError extends Error {}

// Revisión de la especificación FINAL. Si alguien añade un puerto, un bind, la red del host o la de Caddy,
// la BD no se crea.
export function assertSafeDbSpec(
  spec: Docker.ContainerCreateOptions,
  expected: { network: string; volume: string; uid: number },
): void {
  const host = (spec.HostConfig ?? {}) as Docker.HostConfig & Record<string, unknown>;
  const problems: string[] = [];
  if (host.Privileged) problems.push(tr('contenedor privilegiado', 'privileged container'));
  if ((host.Binds?.length ?? 0) > 0) problems.push('bind mounts');
  const mounts = (host.Mounts ?? []) as { Type?: string; Source?: string; Target?: string }[];
  if (
    mounts.length !== 1 ||
    mounts[0]!.Type !== 'volume' ||
    mounts[0]!.Source !== expected.volume ||
    mounts[0]!.Target !== DB_DATA_DIR
  ) {
    problems.push(
      tr('montajes distintos del volumen de datos', 'mounts other than the data volume'),
    );
  }
  if ((host.VolumesFrom?.length ?? 0) > 0)
    problems.push(tr('volúmenes de otro contenedor', 'volumes from another container'));
  if ((host.Devices?.length ?? 0) > 0) problems.push(tr('dispositivos del host', 'host devices'));
  if ((host.CapAdd?.length ?? 0) > 0)
    problems.push(tr('capacidades añadidas', 'added capabilities'));
  if (!host.CapDrop?.includes('ALL'))
    problems.push(tr('falta CapDrop ALL', 'CapDrop ALL is missing'));
  if (!host.SecurityOpt?.includes('no-new-privileges:true'))
    problems.push(tr('falta no-new-privileges', 'no-new-privileges is missing'));
  if (!host.ReadonlyRootfs) problems.push(tr('falta ReadonlyRootfs', 'ReadonlyRootfs is missing'));
  if (Object.keys(host.PortBindings ?? {}).length > 0 || host.PublishAllPorts) {
    problems.push(tr('puertos publicados', 'published ports'));
  }
  if (Object.keys((spec as { ExposedPorts?: object }).ExposedPorts ?? {}).length > 0) {
    problems.push(tr('puertos expuestos', 'exposed ports'));
  }
  if (host.NetworkMode !== expected.network)
    problems.push(tr('red distinta de la de la BD', "network other than the database's"));
  const endpoints = Object.keys(spec.NetworkingConfig?.EndpointsConfig ?? {});
  if (endpoints.length !== 1 || endpoints[0] !== expected.network) {
    problems.push(tr('conectada a otras redes', 'connected to other networks'));
  }
  for (const mode of ['PidMode', 'IpcMode', 'UTSMode', 'UsernsMode', 'CgroupnsMode'] as const) {
    const value = host[mode];
    if (typeof value === 'string' && (value === 'host' || value.startsWith('container:'))) {
      problems.push(`${mode}=${value}`);
    }
  }
  const user = (spec.User ?? '').split(':')[0]!;
  if (user === '' || user === 'root' || /^0+$/.test(user))
    problems.push(tr('se ejecuta como root', 'runs as root'));
  else if (spec.User !== `${expected.uid}:${expected.uid}`) {
    problems.push(tr('usuario distinto del de la imagen', "user other than the image's"));
  }
  if (!host.Memory || !host.NanoCpus || !host.PidsLimit)
    problems.push(tr('faltan límites de recursos', 'resource limits are missing'));
  if (problems.length > 0) {
    throw new UnsafeDbSpecError(
      tr(
        `Especificación de la BD insegura: ${problems.join(', ')}`,
        `Unsafe database specification: ${problems.join(', ')}`,
      ),
    );
  }
}
