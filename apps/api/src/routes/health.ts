import { sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';

export const healthRoutes: FastifyPluginAsync = async (app) => {
  // Público y sin datos sensibles: lo usarán el healthcheck de Docker y la monitorización.
  app.get('/health', async () => {
    await app.db.execute(sql`select 1`);
    return { status: 'ok' };
  });
};
