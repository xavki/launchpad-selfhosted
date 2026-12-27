import { tr } from '@launchpad/shared';
import { and, eq, ne, sql } from 'drizzle-orm';
import { externalRoute, project, type Db } from '@launchpad/db';
import { HttpError } from './errors';

// Un subdominio es de un proyecto O de una ruta externa, nunca de los dos. Son tablas distintas, así que
// ningún UNIQUE lo garantiza: las altas y los cambios de subdominio de ambas toman este cerrojo de
// transacción y comprueban la otra tabla. Dos peticiones simultáneas no pueden quedarse el mismo.

export type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

export async function lockSubdomains(tx: Tx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('launchpad:subdomains'))`);
}

export async function assertNotExternalRoute(
  tx: Tx,
  subdomain: string,
  exceptRouteId?: string,
): Promise<void> {
  const [row] = await tx
    .select({ id: externalRoute.id })
    .from(externalRoute)
    .where(
      exceptRouteId
        ? and(eq(externalRoute.subdomain, subdomain), ne(externalRoute.id, exceptRouteId))
        : eq(externalRoute.subdomain, subdomain),
    );
  if (row) {
    throw new HttpError(
      409,
      'CONFLICT',
      tr('Ese subdominio lo usa una ruta externa', 'That subdomain is used by an external route'),
    );
  }
}

export async function assertNotProject(tx: Tx, subdomain: string): Promise<void> {
  const [row] = await tx
    .select({ name: project.name })
    .from(project)
    .where(eq(project.subdomain, subdomain));
  if (row) {
    throw new HttpError(
      409,
      'CONFLICT',
      tr(
        `Ese subdominio lo usa el proyecto ${row.name}`,
        `That subdomain is used by project ${row.name}`,
      ),
    );
  }
}
