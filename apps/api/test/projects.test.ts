import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Project } from '@launchpad/shared';
import { project } from '@launchpad/db';
import {
  createTestContext,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';

let ctx: TestContext;
let cookie: string;

const validProject = {
  name: 'mi-app',
  repoUrl: 'https://github.com/usuario/mi-app',
  subdomain: 'mi-app',
};

beforeAll(async () => {
  ctx = await createTestContext({ env: { LOGIN_RATE_LIMIT_MAX: '1000' } });
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await resetDb(ctx.db);
  await seedAdmin(ctx.db);
  cookie = await loginCookie(ctx.app);
});

async function createProject(payload: object = validProject) {
  return ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie, origin: WEB_ORIGIN },
    payload,
  });
}

describe('sin sesión', () => {
  const someId = randomUUID();
  it.each([
    ['GET', '/api/projects', undefined],
    ['GET', `/api/projects/${someId}`, undefined],
    ['POST', '/api/projects', validProject],
    // Aunque el cuerpo sea inválido, sin sesión la respuesta es 401 (no se valida nada antes).
    ['POST', '/api/projects', { name: 'MAL' }],
    ['PATCH', `/api/projects/${someId}`, { port: 8080 }],
    ['DELETE', `/api/projects/${someId}`, undefined],
  ] as const)('%s %s → 401', async (method, url, payload) => {
    const response = await ctx.app.inject({ method, url, ...(payload ? { payload } : {}) });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: 'UNAUTHENTICATED' });
  });
});

describe('POST /api/projects', () => {
  it('crea un proyecto con valores por defecto y tipo unknown', async () => {
    const response = await createProject();
    expect(response.statusCode).toBe(201);
    const body = response.json<Project>();
    expect(body).toMatchObject({
      ...validProject,
      branch: 'main',
      port: 3000,
      type: 'unknown',
    });
    expect(body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(new Date(body.createdAt).toString()).not.toBe('Invalid Date');
  });

  it.each([
    ['nombre con mayúsculas', { ...validProject, name: 'MiApp' }],
    ['subdominio reservado', { ...validProject, subdomain: 'admin' }],
    ['repo fuera de GitHub', { ...validProject, repoUrl: 'https://evil.com/a/b' }],
    ['rama con inyección', { ...validProject, branch: '--upload-pack=x' }],
    ['puerto fuera de rango', { ...validProject, port: 70000 }],
    ['tipo fijado a mano', { ...validProject, type: 'node' }],
    ['campos obligatorios ausentes', {}],
  ])('con %s → 400 con detalle por campo', async (_caso, payload) => {
    const response = await createProject(payload);
    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.error).toBe('VALIDATION_ERROR');
    expect(body.issues.length).toBeGreaterThan(0);
  });

  it('con subdominio duplicado → 409', async () => {
    await createProject();
    const response = await createProject({ ...validProject, name: 'otra-app' });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ message: 'Ese subdominio ya está en uso' });
  });

  it('con nombre duplicado → 409', async () => {
    await createProject();
    const response = await createProject({ ...validProject, subdomain: 'otra' });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ message: 'Ya existe un proyecto con ese nombre' });
  });
});

describe('GET /api/projects', () => {
  it('devuelve una lista vacía al principio', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual([]);
  });

  it('devuelve los proyectos, el más reciente primero', async () => {
    await createProject();
    await createProject({ ...validProject, name: 'segunda', subdomain: 'segunda' });
    const response = await ctx.app.inject({
      method: 'GET',
      url: '/api/projects',
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(response.json<Project[]>().map((p) => p.name)).toEqual(['segunda', 'mi-app']);
  });
});

describe('GET /api/projects/:id', () => {
  it('devuelve el proyecto', async () => {
    const created = (await createProject()).json<Project>();
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/api/projects/${created.id}`,
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(created);
  });

  it('con id inexistente → 404', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: `/api/projects/${randomUUID()}`,
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(response.statusCode).toBe(404);
  });

  it('con id mal formado → 400', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: '/api/projects/no-es-un-uuid',
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(response.statusCode).toBe(400);
  });
});

describe('PATCH /api/projects/:id', () => {
  it('actualiza los campos enviados y updatedAt', async () => {
    const created = (await createProject()).json<Project>();
    const response = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${created.id}`,
      headers: { cookie, origin: WEB_ORIGIN },
      payload: { port: 8080, branch: 'develop' },
    });
    expect(response.statusCode).toBe(200);
    const updated = response.json<Project>();
    expect(updated).toMatchObject({ ...validProject, port: 8080, branch: 'develop' });
    expect(new Date(updated.updatedAt).getTime()).toBeGreaterThan(
      new Date(created.updatedAt).getTime(),
    );
  });

  it('con cuerpo vacío → 400', async () => {
    const created = (await createProject()).json<Project>();
    const response = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${created.id}`,
      headers: { cookie, origin: WEB_ORIGIN },
      payload: {},
    });
    expect(response.statusCode).toBe(400);
  });

  it('con datos inválidos → 400', async () => {
    const created = (await createProject()).json<Project>();
    const response = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${created.id}`,
      headers: { cookie, origin: WEB_ORIGIN },
      payload: { subdomain: 'Con Espacios' },
    });
    expect(response.statusCode).toBe(400);
  });

  it('a un subdominio ya usado → 409', async () => {
    await createProject();
    const other = (
      await createProject({ ...validProject, name: 'otra', subdomain: 'otra' })
    ).json<Project>();
    const response = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${other.id}`,
      headers: { cookie, origin: WEB_ORIGIN },
      payload: { subdomain: 'mi-app' },
    });
    expect(response.statusCode).toBe(409);
  });

  it('con id inexistente → 404', async () => {
    const response = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/projects/${randomUUID()}`,
      headers: { cookie, origin: WEB_ORIGIN },
      payload: { port: 8080 },
    });
    expect(response.statusCode).toBe(404);
  });
});

describe('DELETE /api/projects/:id', () => {
  it('borra el proyecto → 204, y después 404', async () => {
    const created = (await createProject()).json<Project>();
    const url = `/api/projects/${created.id}`;
    const first = await ctx.app.inject({
      method: 'DELETE',
      url,
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(first.statusCode).toBe(204);
    const second = await ctx.app.inject({
      method: 'DELETE',
      url,
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(second.statusCode).toBe(404);
  });
});

describe('restricciones en la base de datos (defensa en profundidad)', () => {
  it('Postgres rechaza un subdominio inválido aunque se salte la API', async () => {
    await expect(
      ctx.db.insert(project).values({ ...validProject, subdomain: 'NO VALIDO' }),
    ).rejects.toThrow();
  });

  it('Postgres rechaza un puerto fuera de rango', async () => {
    await expect(ctx.db.insert(project).values({ ...validProject, port: 0 })).rejects.toThrow();
  });
});
