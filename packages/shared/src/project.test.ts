import { describe, expect, it } from 'vitest';
import {
  cpusSchema,
  createProjectSchema,
  memoryMbSchema,
  releaseCommandSchema,
  updateProjectSchema,
} from './project';

const valid = {
  name: 'mi-app',
  repoUrl: 'https://github.com/usuario/mi-app',
  subdomain: 'mi-app',
};

describe('createProjectSchema', () => {
  it('acepta un proyecto válido y aplica valores por defecto', () => {
    const result = createProjectSchema.parse(valid);
    expect(result).toEqual({ ...valid, branch: 'main', port: 3000, healthcheckPath: '/' });
  });

  it('acepta repos con sufijo .git y ramas con barras', () => {
    const result = createProjectSchema.safeParse({
      ...valid,
      repoUrl: 'https://github.com/usuario/mi-app.git',
      branch: 'feature/login-v2',
    });
    expect(result.success).toBe(true);
  });

  it.each([
    ['mayúsculas', 'MiApp'],
    ['espacios', 'mi app'],
    ['guion inicial', '-app'],
    ['guion final', 'app-'],
    ['barra', 'a/b'],
    ['path traversal', '..'],
    ['vacío', ''],
    ['más de 63 caracteres', 'a'.repeat(64)],
  ])('rechaza nombre con %s', (_caso, name) => {
    expect(createProjectSchema.safeParse({ ...valid, name }).success).toBe(false);
  });

  it.each(['www', 'api', 'admin', 'launchpad'])('rechaza subdominio reservado %s', (subdomain) => {
    expect(createProjectSchema.safeParse({ ...valid, subdomain }).success).toBe(false);
  });

  it.each([
    ['http (sin TLS)', 'http://github.com/a/b'],
    ['otro host', 'https://gitlab.com/a/b'],
    ['host engañoso', 'https://github.com.evil.com/a/b'],
    ['sin repo', 'https://github.com/a'],
    ['ruta extra', 'https://github.com/a/b/c'],
    ['repo ..', 'https://github.com/a/..'],
    ['ssh', 'git@github.com:a/b.git'],
    ['credenciales embebidas', 'https://user:pass@github.com/a/b'],
  ])('rechaza repoUrl %s', (_caso, repoUrl) => {
    expect(createProjectSchema.safeParse({ ...valid, repoUrl }).success).toBe(false);
  });

  it.each([
    ['inyección de argumento', '--upload-pack=touch /tmp/x'],
    ['..', 'feature/../main'],
    ['espacios', 'mi rama'],
    ['barra final', 'feature/'],
    ['.lock', 'main.lock'],
  ])('rechaza rama con %s', (_caso, branch) => {
    expect(createProjectSchema.safeParse({ ...valid, branch }).success).toBe(false);
  });

  it.each([0, 65536, 3000.5, '3000'])('rechaza puerto %s', (port) => {
    expect(createProjectSchema.safeParse({ ...valid, port }).success).toBe(false);
  });

  it('rechaza campos desconocidos (p. ej. intentar fijar el tipo)', () => {
    expect(createProjectSchema.safeParse({ ...valid, type: 'node' }).success).toBe(false);
  });
});

describe('updateProjectSchema', () => {
  it('acepta actualizaciones parciales', () => {
    expect(updateProjectSchema.parse({ port: 8080 })).toEqual({ port: 8080 });
  });

  it('rechaza un cuerpo vacío', () => {
    expect(updateProjectSchema.safeParse({}).success).toBe(false);
  });

  it('valida los campos presentes', () => {
    expect(updateProjectSchema.safeParse({ subdomain: 'API' }).success).toBe(false);
  });
});

describe('Fase 9: build target', () => {
  it('acepta una etapa válida y null (volver a la última)', () => {
    expect(updateProjectSchema.parse({ buildTarget: 'web' })).toEqual({ buildTarget: 'web' });
    expect(updateProjectSchema.parse({ buildTarget: null })).toEqual({ buildTarget: null });
    expect(createProjectSchema.safeParse({ ...valid, buildTarget: 'runtime' }).success).toBe(true);
  });

  it.each(['--output=type=local,dest=/', 'web app', '', '-x'])('rechaza %j', (buildTarget) => {
    expect(updateProjectSchema.safeParse({ buildTarget }).success).toBe(false);
  });
});

describe('Fase 9: release command, límites y estrategia', () => {
  it('el release command es una lista de argumentos (sin shell)', () => {
    expect(releaseCommandSchema.safeParse(['node', 'dist/migrate.js']).success).toBe(true);
    expect(releaseCommandSchema.safeParse('node dist/migrate.js').success).toBe(false);
    expect(releaseCommandSchema.safeParse([]).success).toBe(false);
    expect(releaseCommandSchema.safeParse(['a\tb']).success).toBe(false);
    expect(releaseCommandSchema.safeParse(['con espacios y "comillas"']).success).toBe(true);
  });

  it('CPU con como mucho dos decimales entre 0,1 y 4; RAM entera entre 64 y 8192', () => {
    expect(cpusSchema.safeParse(0.75).success).toBe(true);
    expect(cpusSchema.safeParse(0.1).success).toBe(true);
    expect(cpusSchema.safeParse(4).success).toBe(true);
    expect(cpusSchema.safeParse(0.125).success).toBe(false);
    expect(cpusSchema.safeParse(0.09).success).toBe(false);
    expect(memoryMbSchema.safeParse(768).success).toBe(true);
    expect(memoryMbSchema.safeParse(63).success).toBe(false);
    expect(memoryMbSchema.safeParse(8193).success).toBe(false);
  });

  it('estrategias admitidas', () => {
    expect(updateProjectSchema.safeParse({ deployStrategy: 'recreate' }).success).toBe(true);
    expect(updateProjectSchema.safeParse({ deployStrategy: 'blue-green' }).success).toBe(false);
  });
});

describe('subdominios reservados del entorno', () => {
  it('parsea la lista y combina fijos y extra', async () => {
    const { isReservedSubdomain, parseReservedList } = await import('./project');
    expect(parseReservedList(' n8n, Nebula ,, ')).toEqual(['n8n', 'nebula']);
    expect(parseReservedList(undefined)).toEqual([]);
    expect(isReservedSubdomain('launchpad')).toBe(true);
    expect(isReservedSubdomain('n8n')).toBe(false);
    expect(isReservedSubdomain('n8n', ['n8n'])).toBe(true);
  });
});
