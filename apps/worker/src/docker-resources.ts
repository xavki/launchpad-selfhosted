import { tr } from '@launchpad/shared';
import type Docker from 'dockerode';
import { firstFreeSubnet } from './cidr';

// Recursos de Docker que crea Launchpad (contenedores de apps, sondas y redes de proyecto) y la
// comprobación de PROPIEDAD antes de tocarlos.
//
// El worker comparte el Docker de la VM con otros servicios (n8n, una base de datos...). Antes de parar, borrar
// o desconectar algo comprueba, con los datos que devuelve Docker (no con lo que cree que hay):
//   1. el nombre exacto esperado (no un prefijo),
//   2. la etiqueta launchpad.managed=true y el rol (app, probe, network; y en la Fase 7 db, db-network
//      y db-volume),
//   3. que launchpad.project (y launchpad.deployment) coinciden con los ids esperados.
// Si algo no cuadra se lanza OwnershipError y no se toca el recurso.

export const LABELS = {
  managed: 'launchpad.managed',
  role: 'launchpad.role',
  project: 'launchpad.project',
  deployment: 'launchpad.deployment',
} as const;

export type ResourceRole =
  'app' | 'probe' | 'release' | 'network' | 'db' | 'db-network' | 'db-volume';

export class OwnershipError extends Error {}

// Contenedor de una versión: el id del deploy es único, así dos versiones del mismo proyecto
// pueden coexistir durante el cambio. El nombre es también el host al que enruta Caddy (DNS de Docker).
export function appContainerName(deploymentId: string): string {
  return `lp-app-${deploymentId}`;
}

export function probeContainerName(deploymentId: string): string {
  return `lp-probe-${deploymentId}`;
}

// Contenedor temporal del release command de un deploy (Fase 9). Se borra siempre al terminar.
export function releaseContainerName(deploymentId: string): string {
  return `lp-release-${deploymentId}`;
}

// Red del proyecto. El nombre se usa también como nombre de la interfaz bridge en el host (máx. 15
// caracteres): "lp-" + 12 hex = 15. Así en la VM se pueden escribir reglas con `-i lp-+`.
export function projectNetworkName(projectId: string): string {
  return `lp-${projectId.replace(/-/g, '').slice(0, 12)}`;
}

// Red de la BD gestionada de un proyecto (Fase 7): INTERNA (sin salida a Internet) y solo con la BD y las
// apps de ese proyecto (ni Caddy ni nada más). Prefijo "ld-" (15 caracteres de interfaz, como "lp-"): no
// coincide con la regla `-i lp-+` de la VM, que es para las redes de apps.
export function dbNetworkName(projectId: string): string {
  return `ld-${projectId.replace(/-/g, '').slice(0, 12)}`;
}

export function ownedLabels(
  role: ResourceRole,
  projectId: string,
  deploymentId?: string,
): Record<string, string> {
  return {
    [LABELS.managed]: 'true',
    [LABELS.role]: role,
    [LABELS.project]: projectId,
    ...(deploymentId ? { [LABELS.deployment]: deploymentId } : {}),
  };
}

export interface Expected {
  name: string;
  role: ResourceRole;
  projectId: string;
  deploymentId?: string;
}

// Docker devuelve el nombre de los contenedores con "/" delante.
function cleanName(name: string | undefined): string {
  return (name ?? '').replace(/^\//, '');
}

export function assertOwned(
  actual: { name: string | undefined; labels: Record<string, string> | null | undefined },
  expected: Expected,
): void {
  const labels = actual.labels ?? {};
  const problems: string[] = [];
  if (cleanName(actual.name) !== expected.name)
    problems.push(tr('nombre distinto', 'different name'));
  if (labels[LABELS.managed] !== 'true')
    problems.push(tr('sin etiqueta launchpad.managed', 'no launchpad.managed label'));
  if (labels[LABELS.role] !== expected.role) problems.push(tr('rol distinto', 'different role'));
  if (labels[LABELS.project] !== expected.projectId)
    problems.push(tr('pertenece a otro proyecto', 'belongs to another project'));
  if (expected.deploymentId !== undefined && labels[LABELS.deployment] !== expected.deploymentId) {
    problems.push(tr('pertenece a otro deploy', 'belongs to another deploy'));
  }
  if (problems.length > 0) {
    throw new OwnershipError(
      tr(
        `Recurso "${cleanName(actual.name)}" no gestionado por Launchpad para este proyecto (${problems.join(', ')}): no se toca`,
        `Resource "${cleanName(actual.name)}" is not managed by Launchpad for this project (${problems.join(', ')}): leaving it alone`,
      ),
    );
  }
}

function isNotFound(error: unknown): boolean {
  return (error as { statusCode?: number }).statusCode === 404;
}

export async function inspectContainer(docker: Docker, name: string) {
  try {
    return await docker.getContainer(name).inspect();
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

// Para y borra un contenedor de Launchpad. Idempotente: si no existe, no hace nada (devuelve false).
export async function removeOwnedContainer(
  docker: Docker,
  expected: Expected,
  stopTimeoutSeconds = 10,
): Promise<boolean> {
  const info = await inspectContainer(docker, expected.name);
  if (!info) return false;
  assertOwned({ name: info.Name, labels: info.Config.Labels }, expected);
  const container = docker.getContainer(info.Id);
  if (info.State.Running) {
    await container.stop({ t: stopTimeoutSeconds }).catch((error: unknown) => {
      // 304 = ya estaba parado; 404 = desapareció entretanto.
      const status = (error as { statusCode?: number }).statusCode;
      if (status !== 304 && status !== 404) throw error;
    });
  }
  // v: borra también los volúmenes anónimos que declare la imagen (VOLUME en el Dockerfile).
  await container.remove({ force: true, v: true }).catch((error: unknown) => {
    if (!isNotFound(error)) throw error;
  });
  return true;
}

// Contenedores de apps de un proyecto (filtrados por etiquetas en Docker y revalidados aquí).
export async function listOwnedContainers(docker: Docker, projectId: string, role: ResourceRole) {
  const list = await docker.listContainers({
    all: true,
    filters: {
      label: [`${LABELS.managed}=true`, `${LABELS.project}=${projectId}`, `${LABELS.role}=${role}`],
    },
  });
  return list.filter(
    (c) =>
      c.Labels[LABELS.managed] === 'true' &&
      c.Labels[LABELS.project] === projectId &&
      c.Labels[LABELS.role] === role,
  );
}

// ── Redes ───────────────────────────────────────────────────────────────────

async function inspectNetwork(docker: Docker, name: string) {
  try {
    return await docker.getNetwork(name).inspect();
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

// Crea (o reutiliza) la red del proyecto con una /24 libre del pool. Idempotente.
export async function ensureProjectNetwork(
  docker: Docker,
  projectId: string,
  subnetPool: string,
): Promise<string> {
  const name = projectNetworkName(projectId);
  const existing = await inspectNetwork(docker, name);
  if (existing) {
    assertOwned(
      { name: existing.Name, labels: existing.Labels },
      { name, role: 'network', projectId },
    );
    return name;
  }
  const networks = await docker.listNetworks();
  const used = networks.flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? ''));
  const subnet = firstFreeSubnet(subnetPool, used);
  if (!subnet)
    throw new Error(
      tr(`No quedan subredes libres en ${subnetPool}`, `No free subnets left in ${subnetPool}`),
    );
  await docker.createNetwork({
    Name: name,
    Driver: 'bridge',
    CheckDuplicate: true,
    // Con salida a Internet (las apps pueden llamar a APIs externas), pero aislada de las demás redes.
    Internal: false,
    Options: { 'com.docker.network.bridge.name': name },
    IPAM: { Config: [{ Subnet: subnet }] },
    Labels: ownedLabels('network', projectId),
  });
  return name;
}

// Conecta Caddy a la red del proyecto (para llegar a sus contenedores por nombre). Idempotente.
export async function connectToNetwork(docker: Docker, network: string, container: string) {
  const info = await inspectNetwork(docker, network);
  if (!info)
    throw new Error(tr(`La red ${network} no existe`, `Network ${network} does not exist`));
  const target = await docker.getContainer(container).inspect();
  if (info.Containers && target.Id in info.Containers) return;
  await docker.getNetwork(network).connect({ Container: target.Id });
}

// Borra la red de un proyecto (desconectando antes a Caddy). Idempotente.
export async function removeProjectNetwork(docker: Docker, projectId: string, caddy: string) {
  const name = projectNetworkName(projectId);
  const info = await inspectNetwork(docker, name);
  if (!info) return false;
  assertOwned({ name: info.Name, labels: info.Labels }, { name, role: 'network', projectId });
  const network = docker.getNetwork(info.Id);
  await network.disconnect({ Container: caddy, Force: true }).catch(() => {});
  await network.remove();
  return true;
}

// ── BD gestionada (Fase 7): red interna y volumen ───────────────────────────

// Crea (o reutiliza) la red interna de la BD de un proyecto. Idempotente.
export async function ensureDbNetwork(
  docker: Docker,
  projectId: string,
  subnetPool: string,
): Promise<string> {
  const name = dbNetworkName(projectId);
  const existing = await inspectNetwork(docker, name);
  if (existing) {
    assertOwned(
      { name: existing.Name, labels: existing.Labels },
      { name, role: 'db-network', projectId },
    );
    return name;
  }
  const networks = await docker.listNetworks();
  const used = networks.flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? ''));
  const subnet = firstFreeSubnet(subnetPool, used);
  if (!subnet)
    throw new Error(
      tr(`No quedan subredes libres en ${subnetPool}`, `No free subnets left in ${subnetPool}`),
    );
  await docker.createNetwork({
    Name: name,
    Driver: 'bridge',
    CheckDuplicate: true,
    // Interna: ni la BD ni nada en esta red sale a Internet.
    Internal: true,
    Options: {
      'com.docker.network.bridge.name': name,
      // Sin esto, Docker da al bridge del host una IP de pasarela incluso en una red interna, y una app
      // conectada a esta red llega por ella a los servicios del host (comprobado en dind 29.10.1).
      // `isolated` (Docker 28+, solo con Internal) no asigna IP al bridge. Segunda capa de
      // `INPUT -i ld-+ -j DROP` en la VM.
      'com.docker.network.bridge.gateway_mode_ipv4': 'isolated',
    },
    IPAM: { Config: [{ Subnet: subnet }] },
    Labels: ownedLabels('db-network', projectId),
  });
  return name;
}

// Conecta un contenedor (la app) a la red de la BD de su proyecto. Idempotente.
export async function connectToDbNetwork(docker: Docker, projectId: string, container: string) {
  const name = dbNetworkName(projectId);
  const info = await inspectNetwork(docker, name);
  if (!info) throw new Error(tr(`La red ${name} no existe`, `Network ${name} does not exist`));
  assertOwned({ name: info.Name, labels: info.Labels }, { name, role: 'db-network', projectId });
  const target = await docker.getContainer(container).inspect();
  if (info.Containers && target.Id in info.Containers) return;
  await docker.getNetwork(info.Id).connect({ Container: target.Id });
}

// Borra la red de la BD (desconectando antes lo que quede). Idempotente.
export async function removeDbNetwork(docker: Docker, projectId: string): Promise<boolean> {
  const name = dbNetworkName(projectId);
  const info = await inspectNetwork(docker, name);
  if (!info) return false;
  assertOwned({ name: info.Name, labels: info.Labels }, { name, role: 'db-network', projectId });
  const network = docker.getNetwork(info.Id);
  for (const id of Object.keys(info.Containers ?? {})) {
    await network.disconnect({ Container: id, Force: true }).catch(() => {});
  }
  await network.remove();
  return true;
}

async function inspectVolume(docker: Docker, name: string) {
  try {
    return await docker.getVolume(name).inspect();
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

// Crea (o reutiliza) el volumen de datos de la BD. Idempotente.
export async function ensureDbVolume(docker: Docker, projectId: string, name: string) {
  const existing = await inspectVolume(docker, name);
  if (existing) {
    assertOwned(
      { name: existing.Name, labels: existing.Labels },
      { name, role: 'db-volume', projectId },
    );
    return name;
  }
  await docker.createVolume({ Name: name, Labels: ownedLabels('db-volume', projectId) });
  return name;
}

export async function dbVolumeExists(docker: Docker, name: string): Promise<boolean> {
  return (await inspectVolume(docker, name)) !== null;
}

// Borra el volumen de datos (¡los datos!). Solo lo llaman el borrado explícito de la BD y la limpieza de un
// proyecto borrado, tras la copia final si se pidió. La reconciliación NUNCA borra volúmenes.
export async function removeDbVolume(docker: Docker, projectId: string, name: string) {
  const info = await inspectVolume(docker, name);
  if (!info) return false;
  assertOwned({ name: info.Name, labels: info.Labels }, { name, role: 'db-volume', projectId });
  await docker.getVolume(name).remove();
  return true;
}
