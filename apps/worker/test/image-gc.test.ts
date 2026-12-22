import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Docker from 'dockerode';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { deployment } from '@launchpad/db';
import { imageTagFor } from '@launchpad/shared';
import { buildImage } from '../src/docker-build';
import { cleanupImages } from '../src/image-gc';
import {
  createTestServices,
  insertDeployment,
  insertProject,
  removeProjectImages,
  resetState,
} from './helpers';

// Limpieza de imágenes (Fase 8b) con Docker y Postgres REALES: imágenes diminutas con la misma etiqueta
// launchpad.project que las de verdad.

const services = createTestServices();
const { db, redis, docker } = services;
const projectIds: string[] = [];
const FOREIGN_TAG = 'launchpad/ajena:gc-test';
let contextDir: string;
const logs: string[] = [];

// La limpieza mira TODAS las imágenes de Launchpad: en una máquina con una instalación de verdad borraría las
// suyas, que no están en la BD de tests. Aquí solo ve las que crean estos tests.
const testImagesOnly: Docker = Object.create(docker, {
  listImages: {
    value: async (options: Docker.ListImagesOptions) =>
      (await docker.listImages(options)).filter(
        (image) =>
          projectIds.includes(image.Labels?.['launchpad.project'] ?? '') ||
          image.RepoTags?.includes(FOREIGN_TAG),
      ),
  },
});

beforeAll(async () => {
  contextDir = await mkdtemp(join(tmpdir(), 'lp-gc-'));
  await writeFile(join(contextDir, 'Dockerfile'), 'FROM busybox:1.37\nCMD ["true"]\n');
});
afterAll(async () => {
  await removeProjectImages(docker, projectIds);
  await rm(contextDir, { recursive: true, force: true });
  await services.close();
});
beforeEach(async () => {
  logs.length = 0;
  await removeProjectImages(docker, projectIds);
  await resetState(db, redis);
});

async function buildTag(
  projectId: string,
  deploymentId: string,
  tag = imageTagFor(projectId, deploymentId),
) {
  const result = await buildImage({
    contextDir,
    dockerfile: join(contextDir, 'Dockerfile'),
    tag,
    labels: { 'launchpad.project': projectId, 'launchpad.deployment': deploymentId },
    onLine: () => {},
  });
  expect(result.code).toBe(0);
  return tag;
}

async function exists(tag: string) {
  return docker
    .getImage(tag)
    .inspect()
    .then(() => true)
    .catch(() => false);
}

const run = (keepPerProject: number) =>
  cleanupImages({
    db,
    docker: testImagesOnly,
    keepPerProject,
    buildCacheMaxAgeHours: 0,
    log: (m) => logs.push(m),
  });

describe('cleanupImages', () => {
  it('conserva la en marcha y las N paradas recientes, borra el resto y lo marca en la BD', async () => {
    const proj = await insertProject(db);
    projectIds.push(proj.id);
    const minutes = [1, 2, 3];
    const stopped = [];
    for (const m of minutes) {
      const d = await insertDeployment(db, proj.id, {
        status: 'stopped',
        runningAt: new Date(2026, 0, 1, 0, m),
        stoppedAt: new Date(2026, 0, 1, 1, m),
      });
      const tag = await buildTag(proj.id, d.id);
      await db.update(deployment).set({ imageTag: tag }).where(eq(deployment.id, d.id));
      stopped.push({ ...d, imageTag: tag });
    }
    const running = await insertDeployment(db, proj.id, { status: 'running' });
    const runningTag = await buildTag(proj.id, running.id);
    await db.update(deployment).set({ imageTag: runningTag }).where(eq(deployment.id, running.id));
    // Un rollback encolado hacia la más antigua: su imagen no se puede borrar.
    await insertDeployment(db, proj.id, { status: 'queued', imageTag: stopped[0]!.imageTag });
    // Imagen huérfana de un proyecto que ya no existe.
    const orphanProject = '00000000-0000-4000-8000-000000000000';
    projectIds.push(orphanProject);
    const orphan = await buildTag(orphanProject, 'x');

    const result = await run(1);

    expect(await exists(runningTag)).toBe(true);
    expect(await exists(stopped[2]!.imageTag)).toBe(true); // la parada más reciente (cupo 1)
    expect(await exists(stopped[0]!.imageTag)).toBe(true); // destino del rollback encolado
    expect(await exists(stopped[1]!.imageTag)).toBe(false);
    expect(await exists(orphan)).toBe(false);
    expect(result.removed).toBe(2);

    const rows = await db.select().from(deployment).where(eq(deployment.projectId, proj.id));
    const removedAt = (id: string) => rows.find((r) => r.id === id)!.imageRemovedAt;
    expect(removedAt(stopped[1]!.id)).not.toBeNull();
    expect(removedAt(stopped[0]!.id)).toBeNull();
    expect(removedAt(stopped[2]!.id)).toBeNull();

    // Segunda vuelta: nada más que borrar.
    expect((await run(1)).removed).toBe(0);
  });

  it('no toca la imagen que usa un contenedor (Docker se niega sin force) y lo deja para luego', async () => {
    const proj = await insertProject(db);
    projectIds.push(proj.id);
    const failed = await insertDeployment(db, proj.id, { status: 'failed' });
    const tag = await buildTag(proj.id, failed.id);
    await db.update(deployment).set({ imageTag: tag }).where(eq(deployment.id, failed.id));
    const container = await docker.createContainer({
      Image: tag,
      name: `lp-gc-test-${failed.id.slice(0, 8)}`,
    });
    try {
      const result = await run(3);
      expect(await exists(tag)).toBe(true);
      expect(result).toMatchObject({ removed: 0, skipped: 1 });
      const [row] = await db.select().from(deployment).where(eq(deployment.id, failed.id));
      expect(row!.imageRemovedAt).toBeNull();
    } finally {
      await container.remove({ force: true });
    }
    expect((await run(3)).removed).toBe(1);
    expect(await exists(tag)).toBe(false);
  });

  it('ignora imágenes sin la etiqueta launchpad.project aunque se llamen launchpad/*', async () => {
    const built = await buildImage({
      contextDir,
      dockerfile: join(contextDir, 'Dockerfile'),
      tag: FOREIGN_TAG,
      labels: {},
      onLine: () => {},
    });
    expect(built.code).toBe(0);
    try {
      await run(1);
      expect(await exists(FOREIGN_TAG)).toBe(true);
    } finally {
      await docker.getImage(FOREIGN_TAG).remove();
    }
  });
});
