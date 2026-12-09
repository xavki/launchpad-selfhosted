import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { DB_FLAVORS, MANAGED_DB_FLAVORS } from '@launchpad/shared';

// Cierre de la Fase 7 (límite D del plan): el digest fijado de postgres debe ser el del ÍNDICE
// multi-arch, no el de un manifiesto de una sola arquitectura, porque la imagen se usa tanto en el CI
// x64 como en la VM de producción (ARM64, Oracle Ampere). Si alguien lo fija a un manifiesto amd64 por
// error, el worker no arrancaría la BD en la VM: este test tiene que detectarlo.

interface Manifest {
  platform?: { architecture: string; os: string; variant?: string };
}

interface ImageIndex {
  manifests?: Manifest[];
}

function imagetoolsInspect(ref: string): ImageIndex {
  const raw = execFileSync('docker', ['buildx', 'imagetools', 'inspect', '--raw', ref], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return JSON.parse(raw) as ImageIndex;
}

// Fase 9d: lo mismo para la imagen de CADA tipo de BD (postgres y pgvector).
describe.each(DB_FLAVORS)('imagen del tipo %s (digest fijado)', (flavor) => {
  it('es el índice multi-arch: incluye linux/amd64 y linux/arm64', () => {
    const index = imagetoolsInspect(MANAGED_DB_FLAVORS[flavor].image);
    const linux = (index.manifests ?? []).filter((m) => m.platform?.os === 'linux');
    const architectures = linux.map(
      (m) => `${m.platform!.architecture}${m.platform!.variant ?? ''}`,
    );
    expect(architectures).toContain('amd64');
    // El child manifest arm64 lleva variant "v8": se busca por prefijo.
    expect(architectures.some((a) => a.startsWith('arm64'))).toBe(true);
  });
});
