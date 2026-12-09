import { describe, expect, it } from 'vitest';
import { jobDataSchema } from './deployment';
import {
  caddyIpInSubnet,
  createExternalRouteSchema,
  externalNetworkName,
  updateExternalRouteSchema,
  upstreamHostIssue,
} from './external-routes';

const valid = {
  subdomain: 'nebula',
  network: 'nebula',
  upstreamHost: 'nebula-prod-proxy-1',
  upstreamPort: 8080,
};

describe('rutas externas: validación', () => {
  it('acepta la ruta de Nebula', () => {
    expect(createExternalRouteSchema.parse(valid)).toEqual(valid);
  });

  it('acepta subdominios reservados solo por entorno (nebula), pero no los de la plataforma', () => {
    expect(createExternalRouteSchema.safeParse({ ...valid, subdomain: 'nebula' }).success).toBe(
      true,
    );
    for (const subdomain of ['launchpad', 'www', 'api', 'admin', 'mail', 'caddy']) {
      expect(createExternalRouteSchema.safeParse({ ...valid, subdomain }).success, subdomain).toBe(
        false,
      );
    }
  });

  it.each(['Nebula', 'a.b', '-x', 'x-', 'a_b', ''])('rechaza el subdominio %j', (subdomain) => {
    expect(createExternalRouteSchema.safeParse({ ...valid, subdomain }).success).toBe(false);
  });

  // Caddy resuelve nombres en lp-control y en las redes de los proyectos: estos destinos expondrían
  // Launchpad en un host público.
  it.each([
    'api',
    'web',
    'worker',
    'postgres',
    'redis',
    'caddy',
    'localhost',
    'localhost.localdomain',
    'launchpad-caddy',
    'launchpad-api-1',
    'lp-app-1234',
    'lp-0b1e2c3d4f50',
    'ld-0b1e2c3d4f50',
    '10.201.0.2',
    '127.0.0.1',
    '169.254.169.254',
    '::1',
    'host:80',
    'Nebula-Proxy',
    'a/b',
    '',
  ])('SEGURIDAD: rechaza el destino %j', (upstreamHost) => {
    expect(upstreamHostIssue(upstreamHost)).not.toBeNull();
    expect(createExternalRouteSchema.safeParse({ ...valid, upstreamHost }).success).toBe(false);
  });

  it.each(['nebula-prod-proxy-1', 'proxy', 'nebula_proxy', 'svc.internal'])(
    'acepta el destino %j',
    (upstreamHost) => {
      expect(upstreamHostIssue(upstreamHost)).toBeNull();
    },
  );

  it('rechaza puertos fuera de rango, claves desconocidas y redes con formato inválido', () => {
    expect(createExternalRouteSchema.safeParse({ ...valid, upstreamPort: 0 }).success).toBe(false);
    expect(createExternalRouteSchema.safeParse({ ...valid, upstreamPort: 70000 }).success).toBe(
      false,
    );
    expect(createExternalRouteSchema.safeParse({ ...valid, extra: 1 }).success).toBe(false);
    expect(createExternalRouteSchema.safeParse({ ...valid, network: 'a'.repeat(41) }).success).toBe(
      false,
    );
    expect(createExternalRouteSchema.safeParse({ ...valid, network: 'Nebula' }).success).toBe(
      false,
    );
  });

  it('la actualización exige al menos un campo', () => {
    expect(updateExternalRouteSchema.safeParse({}).success).toBe(false);
    expect(updateExternalRouteSchema.safeParse({ upstreamPort: 80 }).success).toBe(true);
  });

  it('nombre de la red y la IP fija de Caddy (.2) en su /24', () => {
    expect(externalNetworkName('nebula')).toBe('launchpad-ext-nebula');
    expect(caddyIpInSubnet('10.204.3.0/24')).toBe('10.204.3.2');
  });
});

describe('job external-routes', () => {
  it('se reconoce (no lo absorbe ninguna otra forma del union)', () => {
    expect(jobDataSchema.parse({ kind: 'external-routes' })).toEqual({ kind: 'external-routes' });
  });
});
