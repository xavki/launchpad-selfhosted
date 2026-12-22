import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { project } from '@launchpad/db';
import type { Project } from '@launchpad/shared';
import { decrypt, repoTokenAad } from '@launchpad/shared/crypto';
import {
  createTestContext,
  loginCookie,
  resetDb,
  seedAdmin,
  WEB_ORIGIN,
  type TestContext,
} from './helpers';

// Repos privados (Fase 5b): el token de GitHub se cifra con la AAD del proyecto, solo se escribe y
// nunca sale de la API (ni en respuestas ni en logs).

const KEY = randomBytes(32);
const TOKEN = `github_pat_${randomBytes(20).toString('hex')}`;

let ctx: TestContext;
let cookie: string;
let logs = '';

beforeAll(async () => {
  const stream = new Writable({
    write(chunk, _enc, done) {
      logs += String(chunk);
      done();
    },
  });
  ctx = await createTestContext({
    env: { LOGIN_RATE_LIMIT_MAX: '1000', MASTER_KEY: KEY.toString('base64') },
    logger: { stream },
  });
});
afterAll(() => ctx.close());
beforeEach(async () => {
  await resetDb(ctx.db);
  await seedAdmin(ctx.db);
  cookie = await loginCookie(ctx.app);
  logs = '';
});

async function newProject() {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { cookie, origin: WEB_ORIGIN },
    payload: {
      name: 'privado',
      repoUrl: 'https://github.com/usuario/privado',
      subdomain: 'privado',
    },
  });
  return res.json<Project>();
}

function putToken(id: string, token: unknown, c = cookie) {
  return ctx.app.inject({
    method: 'PUT',
    url: `/api/projects/${id}/repo-token`,
    headers: { cookie: c, origin: WEB_ORIGIN },
    payload: { token },
  });
}

describe('token del repo privado', () => {
  it('se guarda cifrado con la AAD del proyecto y nunca se devuelve', async () => {
    const proj = await newProject();
    expect(proj.repoTokenConfigured).toBe(false);
    const res = await putToken(proj.id, TOKEN);
    expect(res.statusCode).toBe(200);
    expect(res.json<Project>().repoTokenConfigured).toBe(true);
    expect(res.body).not.toContain(TOKEN);

    const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(row!.repoTokenEnc).not.toContain(TOKEN);
    expect(decrypt(KEY, row!.repoTokenEnc!, repoTokenAad(proj.id))).toBe(TOKEN);

    for (const url of ['/api/projects', `/api/projects/${proj.id}`]) {
      const get = await ctx.app.inject({ method: 'GET', url, headers: { cookie } });
      expect(get.body).not.toContain(TOKEN);
      expect(get.body).not.toContain(row!.repoTokenEnc!);
      expect(get.body).toContain('"repoTokenConfigured":true');
    }
  });

  it('borrar el token', async () => {
    const proj = await newProject();
    await putToken(proj.id, TOKEN);
    const del = await ctx.app.inject({
      method: 'DELETE',
      url: `/api/projects/${proj.id}/repo-token`,
      headers: { cookie, origin: WEB_ORIGIN },
    });
    expect(del.statusCode).toBe(204);
    const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(row!.repoTokenEnc).toBeNull();
  });

  it.each([
    ['vacío', ''],
    ['sin prefijo de GitHub', 'abcdefghijklmnopqrstuvwxyz0123456789'],
    ['con salto de línea (inyección de cabeceras)', `${TOKEN}\nX-Inyectada: 1`],
    ['con espacios dentro', `github_pat_abc def${'x'.repeat(20)}`],
    ['clásico con longitud incorrecta', 'ghp_corto'],
    ['de otro tipo', 123],
  ])('400 con un token %s, sin repetirlo en el error', async (_label, token) => {
    const proj = await newProject();
    const res = await putToken(proj.id, token);
    expect(res.statusCode).toBe(400);
    if (typeof token === 'string' && token.length > 0) expect(res.body).not.toContain(token);
    const [row] = await ctx.db.select().from(project).where(eq(project.id, proj.id));
    expect(row!.repoTokenEnc).toBeNull();
  });

  it('admite un token clásico ghp_ bien formado', async () => {
    const proj = await newProject();
    const res = await putToken(proj.id, `ghp_${'a1B2'.repeat(9)}`);
    expect(res.statusCode).toBe(200);
  });

  it('sin sesión 401, origen ajeno 403, proyecto inexistente 404', async () => {
    const proj = await newProject();
    const noSession = await ctx.app.inject({
      method: 'PUT',
      url: `/api/projects/${proj.id}/repo-token`,
      payload: { token: TOKEN },
    });
    expect(noSession.statusCode).toBe(401);
    const csrf = await ctx.app.inject({
      method: 'PUT',
      url: `/api/projects/${proj.id}/repo-token`,
      headers: { cookie, origin: 'https://evil.example.com' },
      payload: { token: TOKEN },
    });
    expect(csrf.statusCode).toBe(403);
    const missing = await putToken('00000000-0000-4000-8000-000000000000', TOKEN);
    expect(missing.statusCode).toBe(404);
  });

  it('sin MASTER_KEY → 503', async () => {
    const noKey = await createTestContext({ env: { LOGIN_RATE_LIMIT_MAX: '1000' } });
    try {
      const c = await loginCookie(noKey.app);
      const proj = await newProject();
      const res = await noKey.app.inject({
        method: 'PUT',
        url: `/api/projects/${proj.id}/repo-token`,
        headers: { cookie: c, origin: WEB_ORIGIN },
        payload: { token: TOKEN },
      });
      expect(res.statusCode).toBe(503);
    } finally {
      await noKey.close();
    }
  });

  it('el token no aparece en los logs de la API (ni al guardarlo ni al fallar)', async () => {
    const proj = await newProject();
    await putToken(proj.id, TOKEN);
    await putToken(proj.id, `${TOKEN}\n`);
    await putToken(proj.id, `${TOKEN} `);
    expect(logs.length).toBeGreaterThan(0);
    expect(logs).not.toContain(TOKEN);
  });
});
