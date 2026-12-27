import { tr } from '@launchpad/shared';
import type Docker from 'dockerode';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import {
  describeError,
  externalNetwork,
  externalRoute,
  externalRouteAudit,
  project,
  type ExternalRouteRow,
} from '@launchpad/db';
import {
  caddyIpInSubnet,
  externalNetworkName,
  externalSubdomainSchema,
  upstreamHostIssue,
} from '@launchpad/shared';
import { externalIdFromRouteId, externalProxyRoute, externalRouteId } from './caddy';
import { firstFreeSubnet } from './cidr';
import { LABELS, OwnershipError } from './docker-resources';
import { sameRoute } from './reconcile';
import type { RuntimeDeps } from './runtime';

// Rutas externas: <subdominio>.<BASE_DOMAIN> → un servicio de la VM que no despliega Launchpad, por una
// red Docker dedicada (launchpad-ext-<nombre>) entre Caddy y ese servicio.
//
// - La red es INTERNA y sin IP en el bridge del host (gateway_mode_ipv4=isolated): no da salida a nada ni
//   un camino hacia el host. Caddy tiene siempre la .2 de su /24 (guardada en la BD) y las IPs dinámicas
//   salen de .128-.255: el servicio de destino puede fiarse de esa IP (trusted_proxies).
// - La red nunca se borra (el destino la declara como externa en su compose: borrarla le impediría
//   arrancar). Si ya no tiene rutas, Caddy solo se desconecta.
// - El destino se valida contra el DNS de Docker que ve Caddy: tiene que estar en la red de la ruta y en
//   ninguna otra red de Caddy (lp-control, las de los proyectos). Si no, un nombre como "api" pondría la
//   API de Launchpad en un host público.

type Logger = (message: string) => void;

export const EXT_NETWORK_ROLE = 'ext-network';
const EXT_NETWORK_LABEL = 'launchpad.ext-network';

export function dynamicRangeOf(subnet: string): string {
  const [ip] = subnet.split('/');
  const parts = ip!.split('.');
  return `${parts[0]}.${parts[1]}.${parts[2]}.128/25`;
}

function isNotFound(error: unknown): boolean {
  return (error as { statusCode?: number }).statusCode === 404;
}

async function inspectNetwork(docker: Docker, name: string) {
  try {
    return await docker.getNetwork(name).inspect();
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

type NetworkInfo = NonNullable<Awaited<ReturnType<typeof inspectNetwork>>>;

function assertOwnedExtNetwork(info: NetworkInfo, slug: string): void {
  const labels = info.Labels ?? {};
  if (
    info.Name !== externalNetworkName(slug) ||
    labels[LABELS.managed] !== 'true' ||
    labels[LABELS.role] !== EXT_NETWORK_ROLE ||
    labels[EXT_NETWORK_LABEL] !== slug
  ) {
    throw new OwnershipError(
      tr(
        `La red "${info.Name}" no la gestiona Launchpad como red externa "${slug}": no se toca`,
        `Launchpad does not manage network "${info.Name}" as external network "${slug}": leaving it alone`,
      ),
    );
  }
}

// Crea (o valida) la red externa con su subred guardada. Idempotente.
export async function ensureExternalNetwork(
  docker: Docker,
  slug: string,
  subnet: string,
): Promise<NetworkInfo> {
  const name = externalNetworkName(slug);
  const existing = await inspectNetwork(docker, name);
  if (existing) {
    assertOwnedExtNetwork(existing, slug);
    const actual = existing.IPAM?.Config?.[0]?.Subnet;
    if (actual !== subnet) {
      throw new Error(
        tr(
          `La red ${name} existe con la subred ${actual ?? '?'} y no con ${subnet}: no se toca`,
          `Network ${name} exists with subnet ${actual ?? '?'} and not ${subnet}: leaving it alone`,
        ),
      );
    }
    return existing;
  }
  await docker.createNetwork({
    Name: name,
    Driver: 'bridge',
    CheckDuplicate: true,
    Internal: true,
    // Sin Gateway: en modo isolated no hay pasarela (ni IP en el bridge del host).
    Options: { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated' },
    IPAM: { Config: [{ Subnet: subnet, IPRange: dynamicRangeOf(subnet) }] },
    Labels: {
      [LABELS.managed]: 'true',
      [LABELS.role]: EXT_NETWORK_ROLE,
      [EXT_NETWORK_LABEL]: slug,
    },
  });
  return (await inspectNetwork(docker, name))!;
}

// Conecta Caddy a la red con su IP fija. Si estaba con otra IP, lo reconecta. Devuelve true si cambió algo.
export async function connectCaddyWithIp(
  docker: Docker,
  network: NetworkInfo,
  caddyContainer: string,
  ip: string,
): Promise<boolean> {
  const caddy = await docker.getContainer(caddyContainer).inspect();
  const endpoint = network.Containers?.[caddy.Id];
  if (endpoint?.IPv4Address?.split('/')[0] === ip) return false;
  const net = docker.getNetwork(network.Id);
  if (endpoint) await net.disconnect({ Container: caddy.Id, Force: true });
  await net.connect({ Container: caddy.Id, EndpointConfig: { IPAMConfig: { IPv4Address: ip } } });
  return true;
}

// Nombres por los que el DNS de Docker resuelve a cada contenedor de una red (nombre, alias, DNSNames).
async function dnsNamesOn(docker: Docker, network: NetworkInfo): Promise<Set<string>> {
  const names = new Set<string>();
  for (const id of Object.keys(network.Containers ?? {})) {
    const info = await docker
      .getContainer(id)
      .inspect()
      .catch(() => null);
    if (!info) continue;
    names.add(info.Name.replace(/^\//, ''));
    const endpoint = info.NetworkSettings.Networks[network.Name] as
      { Aliases?: string[] | null; DNSNames?: string[] | null } | undefined;
    for (const alias of [...(endpoint?.Aliases ?? []), ...(endpoint?.DNSNames ?? [])]) {
      names.add(alias);
    }
  }
  return names;
}

export type UpstreamCheck = 'ok' | 'missing' | 'ambiguous';

// ¿El destino está en la red de la ruta, y en ninguna otra red de Caddy?
export async function checkUpstream(
  docker: Docker,
  caddyContainer: string,
  extNetwork: NetworkInfo,
  upstreamHost: string,
): Promise<UpstreamCheck> {
  const caddy = await docker.getContainer(caddyContainer).inspect();
  for (const netName of Object.keys(caddy.NetworkSettings.Networks)) {
    if (netName === extNetwork.Name) continue;
    const other = await inspectNetwork(docker, netName);
    if (other && (await dnsNamesOn(docker, other)).has(upstreamHost)) return 'ambiguous';
  }
  return (await dnsNamesOn(docker, extNetwork)).has(upstreamHost) ? 'ok' : 'missing';
}

// Subred de una red externa: la guardada, o la primera /24 libre del rango (y se guarda).
async function subnetFor(
  deps: RuntimeDeps,
  slug: string,
  stored: string | null,
): Promise<string | null> {
  if (stored) return stored;
  const { db, docker, config } = deps;
  const dockerSubnets = (await docker.listNetworks()).flatMap((n) =>
    (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? ''),
  );
  const rowSubnets = (await db.select({ subnet: externalNetwork.subnet }).from(externalNetwork))
    .map((r) => r.subnet)
    .filter((s): s is string => s !== null);
  const subnet = firstFreeSubnet(config.externalSubnetPool, [...dockerSubnets, ...rowSubnets]);
  if (!subnet)
    throw new Error(
      tr(
        `No quedan subredes libres en ${config.externalSubnetPool}`,
        `No free subnets left in ${config.externalSubnetPool}`,
      ),
    );
  const [row] = await db
    .update(externalNetwork)
    .set({ subnet })
    .where(and(eq(externalNetwork.name, slug), isNull(externalNetwork.subnet)))
    .returning({ subnet: externalNetwork.subnet });
  return row?.subnet ?? null;
}

async function setStatus(deps: RuntimeDeps, row: ExternalRouteRow, error: string | null) {
  const applied = error === null;
  if (row.error === error && (applied ? row.appliedAt !== null : true)) return;
  await deps.db
    .update(externalRoute)
    .set(applied ? { error: null, appliedAt: row.appliedAt ?? new Date() } : { error })
    .where(eq(externalRoute.id, row.id));
}

export interface ExternalReconcileResult {
  applied: number;
  errors: number;
  changed: number;
}

// La BD manda. Una ruta externa que está en Caddy pero no en la BD solo se quita si la auditoría dice que se
// borró desde el panel; si no, solo se avisa (como con los proyectos: una BD vacía por un error de
// configuración no debe dejar sin ruta a un servicio que funciona).
export async function reconcileExternalRoutes(
  deps: RuntimeDeps,
  log: Logger,
): Promise<ExternalReconcileResult> {
  const { db, docker, caddy, config } = deps;
  const result: ExternalReconcileResult = { applied: 0, errors: 0, changed: 0 };

  const routes = await db.select().from(externalRoute);
  const networks = await db.select().from(externalNetwork);
  const projectSubdomains = new Map(
    (await db.select({ subdomain: project.subdomain, name: project.name }).from(project)).map(
      (p) => [p.subdomain, p.name],
    ),
  );

  // Redes con rutas: subred, red de Docker y Caddy con su IP fija. Sin rutas: Caddy se desconecta.
  const ready = new Map<string, NetworkInfo>();
  const networkErrors = new Map<string, string>();
  for (const net of networks) {
    const inUse = routes.some((r) => r.network === net.name);
    try {
      if (!inUse) {
        const info = await inspectNetwork(docker, externalNetworkName(net.name));
        const caddyInfo = await docker.getContainer(config.caddyContainer).inspect();
        if (info && info.Containers?.[caddyInfo.Id]) {
          assertOwnedExtNetwork(info, net.name);
          await docker.getNetwork(info.Id).disconnect({ Container: caddyInfo.Id, Force: true });
          result.changed++;
          log(
            tr(
              `rutas externas: Caddy desconectado de ${info.Name} (sin rutas)`,
              `external routes: Caddy disconnected from ${info.Name} (no routes)`,
            ),
          );
        }
        continue;
      }
      const subnet = await subnetFor(deps, net.name, net.subnet);
      if (!subnet)
        throw new Error(
          tr(
            'la subred se está asignando; se reintenta en la próxima vuelta',
            'the subnet is being assigned; retrying on the next pass',
          ),
        );
      let info = await ensureExternalNetwork(docker, net.name, subnet);
      if (await connectCaddyWithIp(docker, info, config.caddyContainer, caddyIpInSubnet(subnet))) {
        result.changed++;
        log(
          tr(
            `rutas externas: Caddy conectado a ${info.Name} con ${caddyIpInSubnet(subnet)}`,
            `external routes: Caddy connected to ${info.Name} with ${caddyIpInSubnet(subnet)}`,
          ),
        );
        info = (await inspectNetwork(docker, info.Name))!;
      }
      ready.set(net.name, info);
    } catch (error) {
      const message = describeError(error);
      networkErrors.set(net.name, message);
      log(
        tr(
          `rutas externas: red ${net.name}: ${message}`,
          `external routes: network ${net.name}: ${message}`,
        ),
      );
    }
  }

  for (const row of routes) {
    const routeId = externalRouteId(row.id);
    const current = await caddy.getRoute(routeId);
    const host = `${row.subdomain}.${config.baseDomain}`;
    const upstream = `${row.upstreamHost}:${row.upstreamPort}`;
    let problem: string | null = null;
    // ¿Quitar la ruta de Caddy (inválida o insegura) o mantener la que haya (destino aún no conectado)?
    let remove = false;

    if (
      !externalSubdomainSchema.safeParse(row.subdomain).success ||
      upstreamHostIssue(row.upstreamHost)
    ) {
      problem = tr(
        'Subdominio o destino no válidos: no se publica',
        'Invalid subdomain or target: not published',
      );
      remove = true;
    } else if (projectSubdomains.has(row.subdomain)) {
      problem = tr(
        `El subdominio lo usa el proyecto ${projectSubdomains.get(row.subdomain)}: no se publica`,
        `The subdomain is used by project ${projectSubdomains.get(row.subdomain)}: not published`,
      );
      remove = true;
    } else if (networkErrors.has(row.network)) {
      problem = `Red ${externalNetworkName(row.network)}: ${networkErrors.get(row.network)}`;
    } else {
      const check = await checkUpstream(
        docker,
        config.caddyContainer,
        ready.get(row.network)!,
        row.upstreamHost,
      );
      if (check === 'ambiguous') {
        problem = tr(
          `"${row.upstreamHost}" también existe en otra red de Caddy (podría ser de Launchpad): no se publica`,
          `"${row.upstreamHost}" also exists on another Caddy network (it could be Launchpad's): not published`,
        );
        remove = true;
      } else if (check === 'missing') {
        problem = tr(
          `"${row.upstreamHost}" no está conectado a la red ${externalNetworkName(row.network)} (añádela como red externa en su compose)`,
          `"${row.upstreamHost}" is not connected to network ${externalNetworkName(row.network)} (add it as an external network in its compose file)`,
        );
      }
    }

    if (problem) {
      result.errors++;
      if (remove && current) {
        await caddy.deleteRoute(routeId);
        result.changed++;
      }
      await setStatus(deps, row, problem);
      continue;
    }

    const desired = externalProxyRoute(row.id, host, upstream);
    if (!sameRoute(current, desired)) {
      await caddy.upsertRoute(desired);
      result.changed++;
      log(
        tr(
          `rutas externas: ${host} → ${upstream} aplicada`,
          `external routes: ${host} → ${upstream} applied`,
        ),
      );
    }
    result.applied++;
    await setStatus(deps, row, null);
  }

  const known = new Set(routes.map((r) => r.id));
  const orphans = (await caddy.listRoutes())
    .map((route) => externalIdFromRouteId((route as { '@id'?: unknown })['@id']))
    .filter((id): id is string => id !== null && !known.has(id));
  if (orphans.length > 0) {
    const deleted = new Set(
      (
        await db
          .select({ routeId: externalRouteAudit.routeId })
          .from(externalRouteAudit)
          .where(
            and(
              inArray(externalRouteAudit.routeId, orphans),
              eq(externalRouteAudit.action, 'deleted'),
            ),
          )
      ).map((r) => r.routeId),
    );
    for (const id of orphans) {
      if (!deleted.has(id)) continue;
      await caddy.deleteRoute(externalRouteId(id));
      result.changed++;
      log(
        tr(
          `rutas externas: ruta ${id} (borrada en el panel) retirada de Caddy`,
          `external routes: route ${id} (deleted in the dashboard) removed from Caddy`,
        ),
      );
    }
    const unexplained = orphans.filter((id) => !deleted.has(id)).length;
    if (unexplained > 0) {
      log(
        tr(
          `rutas externas: ${unexplained} rutas en Caddy que no están en la BD ni constan como borradas (no se borran automáticamente)`,
          `external routes: ${unexplained} routes in Caddy that are neither in the database nor recorded as deleted (not removed automatically)`,
        ),
      );
    }
  }
  return result;
}
