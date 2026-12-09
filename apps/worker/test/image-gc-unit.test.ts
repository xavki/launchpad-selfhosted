import { describe, expect, it } from 'vitest';
import { releaseImageTagFor, type DeploymentStatus } from '@launchpad/shared';
import { planImageCleanup, type GcImage, type GcRow } from '../src/image-gc';

// Reglas de la limpieza de imágenes (Fase 8b), sin Docker ni BD.

const P = 'p1';
let seq = 0;
function row(status: DeploymentStatus, overrides: Partial<GcRow> = {}): GcRow {
  seq++;
  const id = overrides.id ?? `d${seq}`;
  return {
    id,
    projectId: P,
    status,
    imageTag: `launchpad/${overrides.projectId ?? P}:${id}`,
    imageRemovedAt: null,
    stoppedAt: null,
    createdAt: new Date(2026, 0, 1, 0, seq),
    ...overrides,
  };
}
const at = (minute: number) => new Date(2026, 0, 2, 0, minute);
const imagesOf = (...tags: string[]): GcImage[] =>
  tags.map((tag, i) => ({ id: `sha${i}`, tags: [tag] }));

describe('planImageCleanup', () => {
  it('conserva la versión en marcha y las N paradas más recientes (orden de «Arrancar»)', () => {
    const running = row('running');
    const old = [1, 2, 3, 4, 5].map((m) => row('stopped', { stoppedAt: at(m) }));
    const plan = planImageCleanup(
      [running, ...old],
      imagesOf(running.imageTag!, ...old.map((r) => r.imageTag!)),
      3,
    );
    // Se quedan la en marcha y las paradas en los minutos 5, 4 y 3; se van las de los minutos 1 y 2.
    expect(plan.removeTags.sort()).toEqual([old[0]!.imageTag!, old[1]!.imageTag!].sort());
  });

  it('una parada sin stoppedAt va detrás de las que lo tienen (NULLS LAST)', () => {
    const noDate = row('stopped');
    const dated = row('stopped', { stoppedAt: at(1) });
    const plan = planImageCleanup([noDate, dated], imagesOf(noDate.imageTag!, dated.imageTag!), 1);
    expect(plan.removeTags).toEqual([noDate.imageTag]);
  });

  it('cuenta imágenes DISTINTAS: varios rollbacks a la misma imagen no ocupan todo el cupo', () => {
    const v1 = row('stopped', { stoppedAt: at(1) });
    const v2 = row('stopped', { stoppedAt: at(2) });
    // Tres rollbacks a v2 (copian su imageTag) y luego parados.
    const rb = [3, 4, 5].map((m) => row('stopped', { stoppedAt: at(m), imageTag: v2.imageTag }));
    const plan = planImageCleanup([v1, v2, ...rb], imagesOf(v1.imageTag!, v2.imageTag!), 2);
    expect(plan.removeTags).toEqual([]);
  });

  it('una imagen compartida se conserva si CUALQUIER deploy la protege', () => {
    const source = row('stopped', { stoppedAt: at(1) });
    const newer = [2, 3].map((m) => row('stopped', { stoppedAt: at(m) }));
    // Rollback en curso a la versión vieja: su fila está en `queued` con el tag de origen.
    const rollback = row('queued', { imageTag: source.imageTag });
    const plan = planImageCleanup(
      [source, ...newer, rollback],
      imagesOf(source.imageTag!, ...newer.map((r) => r.imageTag!)),
      1,
    );
    expect(plan.removeTags).toEqual([newer[0]!.imageTag]);
  });

  it.each(['queued', 'building', 'starting', 'running'] as const)(
    'nunca borra la imagen de un deploy %s',
    (status) => {
      const active = row(status);
      const plan = planImageCleanup([active], imagesOf(active.imageTag!), 1);
      expect(plan.removeTags).toEqual([]);
    },
  );

  it('borra las de versiones fallidas o solo construidas', () => {
    const failed = row('failed');
    const built = row('built');
    const plan = planImageCleanup([failed, built], imagesOf(failed.imageTag!, built.imageTag!), 3);
    expect(plan.removeTags.sort()).toEqual([failed.imageTag!, built.imageTag!].sort());
  });

  it('imágenes de release: se conservan solo mientras su deploy está a medias', () => {
    const building = row('building');
    const done = row('running');
    const plan = planImageCleanup(
      [building, done],
      imagesOf(releaseImageTagFor(P, building.id), releaseImageTagFor(P, done.id)),
      3,
    );
    expect(plan.removeTags).toEqual([releaseImageTagFor(P, done.id)]);
  });

  it('borra todas las imágenes de un proyecto borrado (sin filas)', () => {
    const plan = planImageCleanup([], imagesOf('launchpad/gone:a', 'launchpad/gone:b'), 3);
    expect(plan.removeTags).toEqual(['launchpad/gone:a', 'launchpad/gone:b']);
  });

  it('las imágenes ya marcadas como borradas no ocupan cupo', () => {
    const removed = row('stopped', { stoppedAt: at(5), imageRemovedAt: at(6) });
    const older = row('stopped', { stoppedAt: at(1) });
    const plan = planImageCleanup([removed, older], imagesOf(older.imageTag!), 1);
    expect(plan.removeTags).toEqual([]);
  });

  it('cada proyecto tiene su propio cupo', () => {
    const a = row('stopped', { stoppedAt: at(1) });
    const b = row('stopped', { stoppedAt: at(2), projectId: 'p2' });
    const plan = planImageCleanup([a, b], imagesOf(a.imageTag!, b.imageTag!), 1);
    expect(plan.removeTags).toEqual([]);
  });

  it('solo quita los tags no protegidos de una imagen con varios tags; sin tag, por id', () => {
    const keep = row('running');
    const images: GcImage[] = [
      { id: 'shaA', tags: [keep.imageTag!, 'launchpad/p1:viejo'] },
      { id: 'shaB', tags: ['<none>:<none>'] },
      { id: 'shaC', tags: [] },
    ];
    const plan = planImageCleanup([keep], images, 1);
    expect(plan.removeTags).toEqual(['launchpad/p1:viejo']);
    expect(plan.removeIds).toEqual(['shaB', 'shaC']);
  });
});
