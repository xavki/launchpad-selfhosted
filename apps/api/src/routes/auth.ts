import { tr } from '@launchpad/shared';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { adminUser } from '@launchpad/db';
import { loginSchema, type SessionInfo } from '@launchpad/shared';
import { getDummyHash, verifyPassword } from '../auth/password';
import { createSession, deleteSession, findSessionUser, SESSION_COOKIE } from '../auth/session';
import { HttpError, parseOrThrow } from '../lib/errors';

// El prefijo __Host- exige Path=/ (ver auth/session.ts).
const COOKIE_PATH = '/';

// Hook reutilizable: carga el admin a partir de la cookie o responde 401.
export async function requireAuth(request: FastifyRequest): Promise<void> {
  const token = request.cookies[SESSION_COOKIE];
  const user = token ? await findSessionUser(request.server.db, token) : null;
  if (!user)
    throw new HttpError(
      401,
      'UNAUTHENTICATED',
      tr('Sesión no válida o caducada', 'Invalid or expired session'),
    );
  request.admin = user;
}

export const authRoutes: FastifyPluginAsync = async (app) => {
  app.post(
    '/login',
    { config: { rateLimit: { max: app.env.LOGIN_RATE_LIMIT_MAX, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const { username, password } = parseOrThrow(loginSchema, request.body);

      const [admin] = await app.db
        .select()
        .from(adminUser)
        .where(eq(adminUser.username, username))
        .limit(1);

      // Siempre ejecutamos argon2 (con un hash ficticio si el usuario no existe) y devolvemos
      // el mismo mensaje genérico: no se revela si falló el usuario o la contraseña.
      const valid = await verifyPassword(admin?.passwordHash ?? (await getDummyHash()), password);
      if (!admin || !valid) {
        throw new HttpError(
          401,
          'INVALID_CREDENTIALS',
          tr('Usuario o contraseña incorrectos', 'Wrong username or password'),
        );
      }

      const { token, expiresAt } = await createSession(app.db, admin.id, app.env.SESSION_TTL_HOURS);
      reply.setCookie(SESSION_COOKIE, token, {
        httpOnly: true, // el JavaScript del navegador no puede leerla (mitiga robo por XSS)
        secure: true, // solo viaja por HTTPS (los navegadores lo aceptan también en http://localhost)
        sameSite: 'strict', // no se envía en peticiones iniciadas desde otros sitios (CSRF)
        path: COOKIE_PATH,
        expires: expiresAt,
      });
      const body: SessionInfo = { username: admin.username };
      return body;
    },
  );

  app.post('/logout', async (request, reply) => {
    const token = request.cookies[SESSION_COOKIE];
    if (token) await deleteSession(app.db, token);
    reply.clearCookie(SESSION_COOKIE, { path: COOKIE_PATH });
    return reply.status(204).send();
  });

  app.get('/me', { onRequest: requireAuth }, async (request) => {
    const body: SessionInfo = { username: request.admin!.username };
    return body;
  });
};
