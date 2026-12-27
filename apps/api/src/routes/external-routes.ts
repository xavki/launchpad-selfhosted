import { tr } from '@launchpad/shared';
import { desc, eq } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  externalNetwork,
  externalRoute,
  externalRouteAudit,
  type ExternalRouteRow,
} from '@launchpad/db';
import {
  caddyIpInSubnet,
  createExternalRouteSchema,
  externalNetworkName,
  updateExternalRouteSchema,
  type ExternalRoute,
  type ExternalRouteAuditEntry,
} from '@launchpad/shared';
import { HttpError, parseOrThrow, uniqueViolationConstraint } from '../lib/errors';
import { assertNotProject, lockSubdomains } from '../lib/subdomains';
import { requireAuth } from './auth';
import { projectUrl } from './projects';

// Rutas externas desde el panel (con auditoría). La API solo escribe la BD y avisa al worker; el worker es
// quien crea la red dedicada, conecta Caddy y escribe la ruta en Caddy (la API nunca toca Docker ni Caddy).
// Si la cola falla, no pasa nada: la reconciliación periódica del worker aplica la BD igualmente, y al
// borrar, el «deleted» de la auditoría es lo que autoriza al worker a quitar la ruta de Caddy.

const idSchema = z.uuid();

function summary(
  row: Pick<ExternalRouteRow, 'subdomain' | 'network' | 'upstreamHost' | 'upstreamPort'>,
) {
  return `${row.subdomain} → ${row.upstreamHost}:${row.upstreamPort} (red ${externalNetworkName(row.network)})`;
}

function rethrowConflict(error: unknown): never {
  if (uniqueViolationConstraint(error) === 'external_route_subdomain_unique') {
    throw new HttpError(
      409,
      'CONFLICT',
      tr(
        'Ese subdominio ya tiene una ruta externa',
        'That subdomain already has an external route',
      ),
    );
  }
  throw error;
}

export const externalRouteRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', requireAuth);

  function toExternalRoute(row: ExternalRouteRow, subnet: string | null): ExternalRoute {
    return {
      id: row.id,
      subdomain: row.subdomain,
      url: projectUrl(app.env, row.subdomain),
      network: row.network,
      networkName: externalNetworkName(row.network),
      networkSubnet: subnet,
      caddyIp: subnet ? caddyIpInSubnet(subnet) : null,
      upstreamHost: row.upstreamHost,
      upstreamPort: row.upstreamPort,
      appliedAt: row.appliedAt?.toISOString() ?? null,
      error: row.error,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async function load(id: string): Promise<ExternalRoute> {
    const [row] = await app.db
      .select({ route: externalRoute, subnet: externalNetwork.subnet })
      .from(externalRoute)
      .innerJoin(externalNetwork, eq(externalNetwork.name, externalRoute.network))
      .where(eq(externalRoute.id, id));
    if (!row)
      throw new HttpError(
        404,
        'NOT_FOUND',
        tr('Ruta externa no encontrada', 'External route not found'),
      );
    return toExternalRoute(row.route, row.subnet);
  }

  async function notifyWorker(request: FastifyRequest) {
    await app.deployQueue.enqueueExternalRoutes().catch((error: unknown) => {
      request.log.error(
        error,
        tr(
          'no se pudo avisar al worker (lo aplicará su reconciliación periódica)',
          'could not notify the worker (its periodic reconciliation will apply it)',
        ),
      );
    });
  }

  app.get('/external-routes', async () => {
    const rows = await app.db
      .select({ route: externalRoute, subnet: externalNetwork.subnet })
      .from(externalRoute)
      .innerJoin(externalNetwork, eq(externalNetwork.name, externalRoute.network))
      .orderBy(externalRoute.subdomain);
    return rows.map((r) => toExternalRoute(r.route, r.subnet));
  });

  app.get('/external-routes/audit', async () => {
    const rows = await app.db
      .select()
      .from(externalRouteAudit)
      .orderBy(desc(externalRouteAudit.createdAt))
      .limit(100);
    return rows.map((r): ExternalRouteAuditEntry => ({
      id: r.id,
      routeId: r.routeId,
      subdomain: r.subdomain,
      action: r.action,
      detail: r.detail,
      createdAt: r.createdAt.toISOString(),
    }));
  });

  app.post('/external-routes', async (request, reply) => {
    const input = parseOrThrow(createExternalRouteSchema, request.body);
    const id = await app.db
      .transaction(async (tx) => {
        await lockSubdomains(tx);
        await assertNotProject(tx, input.subdomain);
        await tx.insert(externalNetwork).values({ name: input.network }).onConflictDoNothing();
        const [row] = await tx.insert(externalRoute).values(input).returning();
        await tx.insert(externalRouteAudit).values({
          routeId: row!.id,
          subdomain: row!.subdomain,
          action: 'created',
          detail: summary(row!),
        });
        return row!.id;
      })
      .catch(rethrowConflict);
    await notifyWorker(request);
    return reply.status(201).send(await load(id));
  });

  app.patch('/external-routes/:id', async (request) => {
    const id = parseOrThrow(idSchema, (request.params as { id?: unknown }).id);
    const input = parseOrThrow(updateExternalRouteSchema, request.body);
    await app.db
      .transaction(async (tx) => {
        await lockSubdomains(tx);
        const [before] = await tx.select().from(externalRoute).where(eq(externalRoute.id, id));
        if (!before)
          throw new HttpError(
            404,
            'NOT_FOUND',
            tr('Ruta externa no encontrada', 'External route not found'),
          );
        if (input.subdomain && input.subdomain !== before.subdomain) {
          await assertNotProject(tx, input.subdomain);
        }
        if (input.network) {
          await tx.insert(externalNetwork).values({ name: input.network }).onConflictDoNothing();
        }
        // El destino cambia: el estado anterior ya no vale hasta que el worker lo aplique.
        const [after] = await tx
          .update(externalRoute)
          .set({ ...input, appliedAt: null, error: null })
          .where(eq(externalRoute.id, id))
          .returning();
        await tx.insert(externalRouteAudit).values({
          routeId: id,
          subdomain: after!.subdomain,
          action: 'updated',
          detail: `${summary(before)} ⇒ ${summary(after!)}`,
        });
      })
      .catch(rethrowConflict);
    await notifyWorker(request);
    return load(id);
  });

  app.delete('/external-routes/:id', async (request, reply) => {
    const id = parseOrThrow(idSchema, (request.params as { id?: unknown }).id);
    await app.db.transaction(async (tx) => {
      const [row] = await tx.delete(externalRoute).where(eq(externalRoute.id, id)).returning();
      if (!row)
        throw new HttpError(
          404,
          'NOT_FOUND',
          tr('Ruta externa no encontrada', 'External route not found'),
        );
      await tx
        .insert(externalRouteAudit)
        .values({ routeId: id, subdomain: row.subdomain, action: 'deleted', detail: summary(row) });
    });
    await notifyWorker(request);
    return reply.status(204).send();
  });
};
