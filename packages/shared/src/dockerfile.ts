import { tr } from './i18n';
import { z } from 'zod';

// Etapas de un Dockerfile multi-stage (Fase 9). Un proyecto puede elegir cuál construir
// (`docker buildx build --target <etapa>`) y con qué etapa se construye su imagen de release.

// Nombre de etapa: el alfabeto que acepta BuildKit, sin "-" ni "." al principio (no se puede confundir con
// una opción del CLI aunque el argumento ya vaya separado). Hasta 64 caracteres. La misma regla está como
// CHECK en la BD.
export const STAGE_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export const stageNameSchema = z
  .string()
  .trim()
  .regex(STAGE_NAME_REGEX, {
    error: () =>
      tr(
        'Etapa inválida: letras, números, ".", "_" o "-" (1-64), sin "-" al inicio',
        'Invalid stage: letters, numbers, ".", "_" or "-" (1-64), not starting with "-"',
      ),
  });

// Nombres de las etapas (`FROM <imagen> AS <nombre>`) en el orden del fichero. Tiene en cuenta comentarios,
// líneas partidas con "\" y opciones como --platform. Las etapas sin nombre no aparecen (no se pueden
// elegir con --target por nombre).
export function parseDockerfileStages(content: string): string[] {
  const logical: string[] = [];
  let current = '';
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    // Las líneas de comentario no cortan una instrucción partida (igual que en Docker).
    if (line.startsWith('#')) continue;
    if (line.endsWith('\\')) {
      current += `${line.slice(0, -1)} `;
      continue;
    }
    logical.push(current + line);
    current = '';
  }
  if (current) logical.push(current);

  const stages: string[] = [];
  for (const instruction of logical) {
    const words = instruction.trim().split(/\s+/);
    if (words[0]?.toUpperCase() !== 'FROM') continue;
    const args = words.slice(1).filter((word) => !word.startsWith('--'));
    // FROM <imagen> AS <nombre>
    if (args.length >= 3 && args[1]!.toUpperCase() === 'AS') stages.push(args[2]!);
  }
  return stages;
}

// BuildKit compara los nombres de etapa sin distinguir mayúsculas.
export function hasStage(stages: readonly string[], target: string): boolean {
  const wanted = target.toLowerCase();
  return stages.some((stage) => stage.toLowerCase() === wanted);
}
