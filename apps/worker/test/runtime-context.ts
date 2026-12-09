import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { deployment, project } from '@launchpad/db';
import type { CloneFn } from '../src/git';
import { processDeployment, type PipelineDeps } from '../src/pipeline';
import type { RuntimeConfig } from '../src/runtime';
import { testCaddyClient, testRuntimeConfig } from './caddy-harness';
import {
  createTestServices,
  fixtureClone,
  insertDeployment,
  insertProject,
  removeProjectResources,
  resetState,
  TEST_KEYS,
} from './helpers';

export type DepsOverrides = Partial<Omit<PipelineDeps, 'config'>> & {
  config?: Partial<RuntimeConfig>;
};

// Contexto común de los tests de ejecución: servicios reales (Postgres, Redis, Docker y Caddy).
export function createRuntimeContext() {
  const services = createTestServices();
  const caddy = testCaddyClient();
  const projectIds: string[] = [];
  let buildRoot = '';

  const ctx = {
    ...services,
    caddy,
    projectIds,
    async setup() {
      buildRoot = await mkdtemp(join(tmpdir(), 'lp-buildroot-'));
    },
    async teardown() {
      await removeProjectResources(services.docker, projectIds);
      await rm(buildRoot, { recursive: true, force: true });
      await services.close();
    },
    async reset() {
      // Rutas de proyectos de tests anteriores fuera de Caddy (la configuración base se conserva).
      for (const route of await caddy.listRoutes()) {
        const id = (route as { '@id'?: string })['@id'];
        if (id?.startsWith('lp-project-')) await caddy.deleteRoute(id);
      }
      await removeProjectResources(services.docker, projectIds.splice(0));
      await resetState(services.db, services.redis);
    },
    deps(clone: CloneFn = fixtureClone('static'), overrides: DepsOverrides = {}): PipelineDeps {
      const { config, ...rest } = overrides;
      return {
        db: services.db,
        redis: services.redis,
        docker: services.docker,
        caddy,
        config: testRuntimeConfig(config),
        keys: TEST_KEYS,
        buildRoot,
        timeoutMs: 180_000,
        clone,
        ...rest,
      };
    },
    async newProject(overrides: Parameters<typeof insertProject>[1] = {}) {
      const proj = await insertProject(services.db, overrides);
      projectIds.push(proj.id);
      return proj;
    },
    async newDeployment(projectId: string, overrides: Parameters<typeof insertDeployment>[2] = {}) {
      return insertDeployment(services.db, projectId, overrides);
    },
    // Crea un deploy en cola y lo ejecuta entero (build real + arranque real).
    async deploy(projectId: string, clone: CloneFn, overrides: DepsOverrides = {}) {
      const dep = await insertDeployment(services.db, projectId);
      const status = await processDeployment(this.deps(clone, overrides), dep.id);
      return { dep: await this.load(dep.id), status };
    },
    async load(id: string): Promise<typeof deployment.$inferSelect> {
      const [row] = await services.db.select().from(deployment).where(eq(deployment.id, id));
      return row!;
    },
    async loadProject(id: string) {
      const [row] = await services.db.select().from(project).where(eq(project.id, id));
      return row!;
    },
  };
  return ctx;
}
