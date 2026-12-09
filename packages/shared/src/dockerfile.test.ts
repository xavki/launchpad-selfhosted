import { describe, expect, it } from 'vitest';
import { hasStage, parseDockerfileStages, stageNameSchema } from './dockerfile';

describe('parseDockerfileStages', () => {
  it('devuelve las etapas con nombre en orden (como un Dockerfile multi-stage)', () => {
    const content = [
      'ARG NODE_VERSION=22',
      'FROM node:${NODE_VERSION}-alpine AS deps',
      'FROM node:${NODE_VERSION}-alpine AS builder',
      'FROM node:${NODE_VERSION}-alpine AS runtime-base',
      'FROM runtime-base AS web',
      'CMD ["node", "server.js"]',
      'FROM runtime-base AS migrate',
    ].join('\n');
    expect(parseDockerfileStages(content)).toEqual([
      'deps',
      'builder',
      'runtime-base',
      'web',
      'migrate',
    ]);
  });

  it('acepta "as" en minúsculas, --platform, CRLF, comentarios y líneas partidas con "\\"', () => {
    const content = [
      '# syntax=docker/dockerfile:1',
      'from --platform=$BUILDPLATFORM node:22 as build',
      'FROM \\',
      '  # comentario dentro de una instrucción partida',
      '  busybox:1.37 \\',
      '  AS final',
    ].join('\r\n');
    expect(parseDockerfileStages(content)).toEqual(['build', 'final']);
  });

  it('ignora las etapas sin nombre y las palabras FROM que no son instrucciones', () => {
    const content = ['FROM busybox', 'RUN echo FROM x AS fake', 'COPY --from=0 /a /b'].join('\n');
    expect(parseDockerfileStages(content)).toEqual([]);
  });
});

describe('hasStage', () => {
  it('compara sin distinguir mayúsculas (como BuildKit)', () => {
    expect(hasStage(['Web', 'migrate'], 'web')).toBe(true);
    expect(hasStage(['web'], 'MIGRATE')).toBe(false);
  });
});

describe('stageNameSchema', () => {
  it.each(['web', 'migrate', 'runtime-base', 'Stage_2', 'v1.2', 'a'.repeat(64)])(
    'acepta %s',
    (name) => {
      expect(stageNameSchema.safeParse(name).success).toBe(true);
    },
  );

  it.each([
    ['vacío', ''],
    ['guion inicial (opción del CLI)', '--output=type=local'],
    ['punto inicial', '.hidden'],
    ['espacios', 'web app'],
    ['barra', 'a/b'],
    ['igual', 'a=b'],
    ['salto de línea', 'web\nmigrate'],
    ['más de 64 caracteres', 'a'.repeat(65)],
  ])('rechaza %s', (_caso, name) => {
    expect(stageNameSchema.safeParse(name).success).toBe(false);
  });
});
