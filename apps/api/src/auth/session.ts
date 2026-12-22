import { createHash, randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { and, eq, gt, lt } from 'drizzle-orm';
import type { FastifyRequest } from 'fastify';
import { adminUser, session, type Db } from '@launchpad/db';

// Prefijo __Host-: el navegador solo acepta la cookie si es Secure, con Path=/ y SIN Domain. Así
// ninguna app desplegada en otro subdominio (<app>.example.com) puede plantar o pisar una cookie con
// este nombre para launchpad.example.com ("cookie tossing" desde un subdominio hermano).
export const SESSION_COOKIE = '__Host-lp_session';

// El token viaja en la cookie; en la BD solo guardamos su SHA-256.
// 32 bytes aleatorios = 256 bits: imposible de adivinar, así que basta un hash rápido (no hace falta argon2).
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function createSession(db: Db, adminUserId: number, ttlHours: number) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000);
  // Aprovechamos cada login para limpiar sesiones caducadas.
  await db.delete(session).where(lt(session.expiresAt, new Date()));
  await db.insert(session).values({ tokenHash: hashToken(token), adminUserId, expiresAt });
  return { token, expiresAt };
}

export async function findSessionUser(db: Db, token: string) {
  const [row] = await db
    .select({ id: adminUser.id, username: adminUser.username })
    .from(session)
    .innerJoin(adminUser, eq(session.adminUserId, adminUser.id))
    .where(and(eq(session.tokenHash, hashToken(token)), gt(session.expiresAt, new Date())))
    .limit(1);
  return row ?? null;
}

export async function deleteSession(db: Db, token: string): Promise<void> {
  await db.delete(session).where(eq(session.tokenHash, hashToken(token)));
}

// La sesión se comprueba al abrir un stream de logs, pero el stream puede seguir abierto horas. Esto llama a
// `close` cuando la sesión se cierra o caduca. Va en su propio temporizador y no en el latido del stream,
// que no llega a ejecutarse mientras no paran de entrar líneas.
export function closeWhenSessionEnds(
  request: FastifyRequest,
  raw: ServerResponse,
  close: () => void,
  everyMs: number,
): void {
  const token = request.cookies[SESSION_COOKIE] ?? '';
  const timer = setInterval(async () => {
    // Si la BD no responde no se sabe si la sesión vale: se vuelve a mirar en el siguiente turno.
    const user = await findSessionUser(request.server.db, token).catch(() => undefined);
    if (user !== null && !raw.destroyed) return;
    clearInterval(timer);
    close();
  }, everyMs);
  raw.once('close', () => clearInterval(timer));
}
