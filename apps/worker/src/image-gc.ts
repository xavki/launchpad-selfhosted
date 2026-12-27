import { tr } from '@launchpad/shared';
import type Docker from 'dockerode';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { deployment, describeError, type Db } from '@launchpad/db';
import { releaseImageTagFor, type DeploymentStatus } from '@launchpad/shared';
import { runCommand } from './run-command';

// Limpieza automática de imágenes (Fase 8b). Cada build deja una imagen launchpad/<projectId>:<deployId>
// (y, con release, otra -release) y nada las borraba: el disco de la VM se llenaba poco a poco.
//
// Qué se CONSERVA (una imagen se conserva si CUALQUIER deploy la protege; el rollback y «Aplicar
// variables» copian el imageTag de su origen, así que varias filas comparten imagen):
// - la de cada deploy en curso o en marcha (queued, building, starting, running), y la imagen de release
//   de los que están a medias;
// - por proyecto, las `keep` imágenes DISTINTAS más recientes entre las versiones paradas, en el mismo
//   orden que usa «Arrancar» (startProject): la que arrancaría es siempre la primera.
// Todo lo demás con la etiqueta launchpad.project se borra: versiones fallidas o antiguas, imágenes de
// release ya usadas y las de proyectos borrados (huérfanas).
//
// Seguridad:
// - Solo se listan imágenes con la etiqueta launchpad.project: Caddy, la sonda, Postgres y las imágenes
//   de otros servicios de la VM quedan fuera por construcción.
// - Se borra por TAG y sin `force`: si otra etiqueta comparte la imagen (caché de build), Docker solo
//   quita esa etiqueta; si un contenedor la usa, Docker se niega (409) y se deja para la siguiente vuelta.
// - Corre con el cerrojo de la cola (nunca a la vez que un deploy) y, justo antes de borrar cada tag,
//   vuelve a comprobar en la BD que ningún deploy activo lo usa (un rollback encolado mientras tanto).

const ACTIVE: DeploymentStatus[] = ['queued', 'building', 'starting', 'running'];
const RELEASE_ACTIVE: DeploymentStatus[] = ['queued', 'building', 'starting'];

export interface GcRow {
  id: string;
  projectId: string;
  status: DeploymentStatus;
  imageTag: string | null;
  imageRemovedAt: Date | null;
  stoppedAt: Date | null;
  createdAt: Date;
}

export interface GcImage {
  id: string;
  tags: string[];
}

export interface GcPlan {
  // Tags que se quitan (el último tag de una imagen la borra).
  removeTags: string[];
  // Imágenes etiquetadas como de Launchpad pero sin ningún tag (p. ej. un build que perdió su tag).
  removeIds: string[];
}

// Pura (sin Docker ni BD) para poder probar todas las reglas con tests unitarios.
export function planImageCleanup(rows: GcRow[], images: GcImage[], keep: number): GcPlan {
  const protectedTags = new Set<string>();
  const stoppedByProject = new Map<string, GcRow[]>();
  for (const row of rows) {
    if (ACTIVE.includes(row.status) && row.imageTag) protectedTags.add(row.imageTag);
    if (RELEASE_ACTIVE.includes(row.status)) {
      protectedTags.add(releaseImageTagFor(row.projectId, row.id));
    }
    if (row.status === 'stopped' && row.imageTag && !row.imageRemovedAt) {
      const list = stoppedByProject.get(row.projectId) ?? [];
      list.push(row);
      stoppedByProject.set(row.projectId, list);
    }
  }
  for (const list of stoppedByProject.values()) {
    // Mismo orden que startProject: stoppedAt DESC NULLS LAST, createdAt DESC.
    list.sort(
      (a, b) =>
        (b.stoppedAt?.getTime() ?? -Infinity) - (a.stoppedAt?.getTime() ?? -Infinity) ||
        b.createdAt.getTime() - a.createdAt.getTime(),
    );
    const kept = new Set<string>();
    for (const row of list) {
      if (kept.size >= keep) break;
      kept.add(row.imageTag!);
    }
    for (const tag of kept) protectedTags.add(tag);
  }

  const removeTags: string[] = [];
  const removeIds: string[] = [];
  for (const image of images) {
    const tags = image.tags.filter((tag) => tag !== '<none>:<none>');
    if (tags.length === 0) {
      removeIds.push(image.id);
      continue;
    }
    for (const tag of tags) if (!protectedTags.has(tag)) removeTags.push(tag);
  }
  return { removeTags, removeIds };
}

export interface ImageGcDeps {
  db: Db;
  docker: Docker;
  keepPerProject: number;
  // Antigüedad máxima de la caché de BuildKit en horas; 0 = no se toca (es común a todo el host).
  buildCacheMaxAgeHours: number;
  log: (message: string) => void;
}

export interface ImageGcResult {
  removed: number;
  skipped: number;
  cachePruned: boolean | null;
}

export async function cleanupImages(deps: ImageGcDeps): Promise<ImageGcResult> {
  const { db, docker, log } = deps;
  const rows = await db
    .select({
      id: deployment.id,
      projectId: deployment.projectId,
      status: deployment.status,
      imageTag: deployment.imageTag,
      imageRemovedAt: deployment.imageRemovedAt,
      stoppedAt: deployment.stoppedAt,
      createdAt: deployment.createdAt,
    })
    .from(deployment);
  const listed = await docker.listImages({ filters: { label: ['launchpad.project'] } });
  const images = listed.map((image) => ({ id: image.Id, tags: image.RepoTags ?? [] }));
  const plan = planImageCleanup(rows, images, deps.keepPerProject);

  let removed = 0;
  let skipped = 0;
  const removedTags: string[] = [];
  for (const tag of plan.removeTags) {
    const [inUse] = await db
      .select({ id: deployment.id })
      .from(deployment)
      .where(and(eq(deployment.imageTag, tag), inArray(deployment.status, ACTIVE)))
      .limit(1);
    if (inUse) {
      skipped++;
      continue;
    }
    try {
      await docker.getImage(tag).remove();
      removed++;
      removedTags.push(tag);
    } catch (error) {
      skipped++;
      log(
        tr(
          `limpieza: no se pudo borrar ${tag}: ${errorText(error)}`,
          `cleanup: could not delete ${tag}: ${errorText(error)}`,
        ),
      );
    }
  }
  for (const id of plan.removeIds) {
    try {
      await docker.getImage(id).remove();
      removed++;
    } catch (error) {
      skipped++;
      log(
        tr(
          `limpieza: no se pudo borrar la imagen sin tag ${id.slice(0, 19)}: ${errorText(error)}`,
          `cleanup: could not delete the untagged image ${id.slice(0, 19)}: ${errorText(error)}`,
        ),
      );
    }
  }
  if (removedTags.length > 0) {
    await db
      .update(deployment)
      .set({ imageRemovedAt: new Date() })
      .where(and(inArray(deployment.imageTag, removedTags), isNull(deployment.imageRemovedAt)));
  }

  let cachePruned: boolean | null = null;
  if (deps.buildCacheMaxAgeHours > 0) {
    const result = await runCommand(
      'docker',
      ['buildx', 'prune', '--force', '--filter', `until=${deps.buildCacheMaxAgeHours}h`],
      { onLine: () => {} },
    );
    cachePruned = result.code === 0;
    if (!cachePruned)
      log(
        tr(
          `limpieza: docker buildx prune terminó con código ${result.code}`,
          `cleanup: docker buildx prune ended with code ${result.code}`,
        ),
      );
  }
  if (removed > 0 || skipped > 0) {
    log(
      tr(
        `limpieza de imágenes: ${removed} borradas, ${skipped} pendientes`,
        `image cleanup: ${removed} deleted, ${skipped} pending`,
      ),
    );
  }
  return { removed, skipped, cachePruned };
}

function errorText(error: unknown): string {
  const status = (error as { statusCode?: number }).statusCode;
  return status ? `HTTP ${status}` : describeError(error);
}
