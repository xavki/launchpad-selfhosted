import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { project as projectTable, session } from '@launchpad/db';
import {
  ADMIN,
  createTestContext,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';

let ctx: TestContext;

beforeAll(async () => {
  // Límite alto para que el rate limit no interfiera; se prueba aparte con su propia instancia.
  ctx = await createTestContext({ env: { LOGIN_RATE_LIMIT_MAX: '1000' } });
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await resetDb(ctx.db);
  await seedAdmin(ctx.db);
});

describe('GET /api/health', () => {
  it('responde ok sin sesión', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/api/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  });
});

describe('POST /api/auth/login', () => {
  it('con credenciales correctas devuelve el usuario y una cookie segura', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: ADMIN,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ username: ADMIN.username });

    const cookie = response.cookies.find((c) => c.name === '__Host-lp_session');
    expect(cookie).toBeDefined();
    expect(cookie).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      // __Host-: Path=/ y sin Domain (así ningún subdominio hermano puede plantarla ni pisarla).
      path: '/',
    });
    expect(cookie).not.toHaveProperty('domain');
    const raw = String(response.headers['set-cookie']);
    expect(raw).toMatch(/^__Host-lp_session=[^;]+; /);
    expect(raw).toContain('Secure');
    expect(raw).not.toMatch(/Domain=/i);
  });

  it('guarda solo el hash del token en la BD, nunca el token', async () => {
    const cookie = await loginCookie(ctx.app);
    const token = cookie.split('=')[1]!;
    const rows = await ctx.db.select().from(session);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tokenHash).not.toBe(token);
    expect(rows[0]!.tokenHash).toBe(createHash('sha256').update(token).digest('hex'));
  });

  it('con contraseña incorrecta → 401 con mensaje genérico', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: ADMIN.username, password: 'incorrecta' },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: 'INVALID_CREDENTIALS' });
    expect(response.cookies).toHaveLength(0);
  });

  it('con usuario inexistente → mismo 401 (no revela qué usuarios existen)', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'nadie', password: ADMIN.password },
    });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({
      error: 'INVALID_CREDENTIALS',
      message: 'Usuario o contraseña incorrectos',
    });
  });

  it.each([
    ['cuerpo vacío', {}],
    ['sin contraseña', { username: 'admin' }],
    ['tipos incorrectos', { username: 1, password: true }],
    ['campos extra', { ...ADMIN, admin: true }],
  ])('con %s → 400', async (_caso, payload) => {
    const response = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: 'VALIDATION_ERROR' });
  });

  it('con JSON malformado → 400', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: '{"username":',
    });
    expect(response.statusCode).toBe(400);
  });
});

describe('GET /api/auth/me', () => {
  it('sin cookie → 401', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toMatchObject({ error: 'UNAUTHENTICATED' });
  });

  it('con cookie inventada → 401', async () => {
    const response = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie: '__Host-lp_session=inventada' },
    });
    expect(response.statusCode).toBe(401);
  });

  it('con sesión válida → 200 con el usuario', async () => {
    const cookie = await loginCookie(ctx.app);
    const response = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ username: ADMIN.username });
  });

  it('con sesión caducada → 401', async () => {
    const cookie = await loginCookie(ctx.app);
    await ctx.db.update(session).set({ expiresAt: new Date(Date.now() - 1000) });
    const response = await ctx.app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { cookie },
    });
    expect(response.statusCode).toBe(401);
  });
});

describe('POST /api/auth/logout', () => {
  it('invalida la sesión en el servidor y borra la cookie', async () => {
    const cookie = await loginCookie(ctx.app);
    const logout = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(logout.statusCode).toBe(204);
    expect(logout.cookies.find((c) => c.name === '__Host-lp_session')?.value).toBe('');

    // Reutilizar la cookie antigua ya no sirve: la sesión se borró de la BD.
    const me = await ctx.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
    expect(me.statusCode).toBe(401);
    expect(await ctx.db.select().from(session)).toHaveLength(0);
  });
});

describe('protección CSRF', () => {
  const project = { name: 'csrf', repoUrl: 'https://github.com/usuario/csrf', subdomain: 'csrf' };
  const createProject = (headers: Record<string, string>) =>
    ctx.app.inject({ method: 'POST', url: '/api/projects', headers, payload: project });

  it('con cookie de sesión y sin Origin → 403 (y no se crea nada)', async () => {
    const cookie = await loginCookie(ctx.app);
    const response = await createProject({ cookie });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: 'CSRF_REJECTED' });
    expect(await ctx.db.select().from(projectTable)).toHaveLength(0);
  });

  it('con cookie de sesión y sin Origin, el logout también → 403 (la sesión sigue viva)', async () => {
    const cookie = await loginCookie(ctx.app);
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie },
    });
    expect(response.statusCode).toBe(403);
    expect(await ctx.db.select().from(session)).toHaveLength(1);
  });

  it('con cookie de sesión y Sec-Fetch-Site: same-origin (sin Origin) → OK', async () => {
    const cookie = await loginCookie(ctx.app);
    const response = await createProject({ cookie, 'sec-fetch-site': 'same-origin' });
    expect(response.statusCode).toBe(201);
  });

  it('con cookie de sesión y Sec-Fetch-Site: cross-site (sin Origin) → 403', async () => {
    const cookie = await loginCookie(ctx.app);
    const response = await createProject({ cookie, 'sec-fetch-site': 'cross-site' });
    expect(response.statusCode).toBe(403);
  });

  it('con cookie de sesión y Origin del panel → OK', async () => {
    const cookie = await loginCookie(ctx.app);
    const response = await createProject({ cookie, origin: WEB_ORIGIN });
    expect(response.statusCode).toBe(201);
  });

  it('un Origin ajeno se rechaza aunque diga Sec-Fetch-Site: same-origin → 403', async () => {
    const cookie = await loginCookie(ctx.app);
    const response = await createProject({
      cookie,
      origin: 'https://evil.example',
      'sec-fetch-site': 'same-origin',
    });
    expect(response.statusCode).toBe(403);
  });

  it('sin cookie ni Origin (cliente que no es navegador) el login sigue funcionando', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: ADMIN,
    });
    expect(response.statusCode).toBe(200);
  });

  it('rechaza peticiones que modifican datos desde otro origen → 403', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: 'https://evil.example' },
      payload: ADMIN,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: 'CSRF_REJECTED' });
  });

  it('acepta peticiones desde el origen del panel', async () => {
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: WEB_ORIGIN },
      payload: ADMIN,
    });
    expect(response.statusCode).toBe(200);
  });
});

describe('cabeceras de seguridad', () => {
  it('incluye las cabeceras de helmet', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/api/health' });
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['strict-transport-security']).toBeDefined();
    expect(response.headers['content-security-policy']).toBeDefined();
  });
});

describe('rate limiting del login', () => {
  it('tras 5 intentos por minuto responde 429', async () => {
    const limited = await createTestContext({ env: { LOGIN_RATE_LIMIT_MAX: '5' } });
    try {
      const attempt = () =>
        limited.app.inject({
          method: 'POST',
          url: '/api/auth/login',
          payload: { username: ADMIN.username, password: 'incorrecta' },
        });
      for (let i = 0; i < 5; i++) expect((await attempt()).statusCode).toBe(401);
      const blocked = await attempt();
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json()).toMatchObject({
        error: 'RATE_LIMITED',
        message: expect.stringMatching(/^Demasiados intentos\. Reintenta en \d+ segundos?\.$/),
      });
    } finally {
      await limited.close();
    }
  });
});
