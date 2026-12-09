import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { project } from '@launchpad/db';
import { encrypt, repoTokenAad } from '@launchpad/shared/crypto';
import { cloneRepo, type CloneFn } from '../src/git';
import { fixtureClone, TEST_KEYS } from './helpers';
import { createRuntimeContext } from './runtime-context';

// Repos privados (Fase 5b) en el pipeline, con Docker y Caddy reales: el worker descifra el token justo
// antes de clonar, se lo pasa a git y lo oculta en el log. El clonado de GitHub se sustituye por un espía
// (salvo en la prueba opcional con un repo privado real, al final).

const ctx = createRuntimeContext();
beforeAll(() => ctx.setup());
afterAll(() => ctx.teardown());
beforeEach(() => ctx.reset());

const TOKEN = `github_pat_${randomBytes(16).toString('hex')}`;

async function setToken(
  projectId: string,
  value: string,
  key = TEST_KEYS.current,
  aadId = projectId,
) {
  await ctx.db
    .update(project)
    .set({ repoTokenEnc: encrypt(key, value, repoTokenAad(aadId)) })
    .where(eq(project.id, projectId));
}

// Espía: registra el token recibido, lo "imprime" (como haría un git que lo repitiera) y delega en el fixture.
function spyClone(received: (string | null | undefined)[], ok = true): CloneFn {
  const inner = fixtureClone('static');
  return async (repoUrl, branch, dest, onLine, signal, token) => {
    received.push(token);
    onLine(`fatal: autenticación con ${token} en ${repoUrl}`);
    if (!ok) return { code: 128, aborted: false };
    return inner(repoUrl, branch, dest, onLine, signal);
  };
}

describe('repo privado en el pipeline', () => {
  it('el clonado recibe el token descifrado y el log lo oculta', async () => {
    const proj = await ctx.newProject({ subdomain: 'private-ok' });
    await setToken(proj.id, TOKEN);
    const received: (string | null | undefined)[] = [];
    const { dep, status } = await ctx.deploy(proj.id, spyClone(received));
    expect(status, dep.log ?? '').toBe('running');
    expect(received).toEqual([TOKEN]);
    expect(dep.log).toContain('con el token del repo privado');
    expect(dep.log).toContain('[oculto:REPO_TOKEN]');
    expect(dep.log).not.toContain(TOKEN);
  });

  it('sin token se clona sin credenciales', async () => {
    const proj = await ctx.newProject({ subdomain: 'public-ok' });
    const received: (string | null | undefined)[] = [];
    const { status } = await ctx.deploy(proj.id, spyClone(received));
    expect(status).toBe('running');
    expect(received).toEqual([null]);
  });

  it('si el clonado falla con token, el mensaje apunta al token y no lo muestra', async () => {
    const proj = await ctx.newProject({ subdomain: 'private-denied' });
    await setToken(proj.id, TOKEN);
    const { dep, status } = await ctx.deploy(proj.id, spyClone([], false));
    expect(status).toBe('failed');
    expect(dep.error).toMatch(/token tiene acceso/);
    expect(dep.log).not.toContain(TOKEN);
  });

  it.each([
    ['cifrado con otra clave', (id: string) => setToken(id, TOKEN, randomBytes(32))],
    [
      'copiado de otro proyecto (AAD distinta)',
      (id: string) =>
        setToken(id, TOKEN, TEST_KEYS.current, '11111111-1111-4111-8111-111111111111'),
    ],
    [
      'con un formato inválido (salto de línea)',
      (id: string) => setToken(id, `${TOKEN}\nX-Inyectada: 1`),
    ],
  ])('token %s: falla antes de clonar', async (_label, tamper) => {
    const proj = await ctx.newProject({
      subdomain: `private-bad-${randomBytes(3).toString('hex')}`,
    });
    await tamper(proj.id);
    const received: (string | null | undefined)[] = [];
    const { dep, status } = await ctx.deploy(proj.id, spyClone(received));
    expect(status).toBe('failed');
    expect(received).toEqual([]);
    expect(dep.error).toMatch(/token del repo privado/);
    expect(dep.log).not.toContain(TOKEN);
  });

  it('sin MASTER_KEY en el worker: falla con un mensaje claro', async () => {
    const proj = await ctx.newProject({ subdomain: 'private-nokey' });
    await setToken(proj.id, TOKEN);
    const received: (string | null | undefined)[] = [];
    const { dep, status } = await ctx.deploy(proj.id, spyClone(received), { keys: null });
    expect(status).toBe('failed');
    expect(received).toEqual([]);
    expect(dep.error).toMatch(/el worker no tiene MASTER_KEY/);
  });
});

// Opcional: un repo privado REAL de GitHub. Necesita LP_TEST_GITHUB_TOKEN (fine-grained, solo lectura de
// ese repo) y, si no es el de por defecto, LP_TEST_PRIVATE_REPO=owner/repo. Nunca se imprime el token.
const realToken = process.env.LP_TEST_GITHUB_TOKEN;
const realRepo = `https://github.com/${process.env.LP_TEST_PRIVATE_REPO ?? 'xavki/launchpad-private-test'}`;

describe.skipIf(!realToken)('repo privado REAL de GitHub', () => {
  it('se clona con el token, sin él no, y el token no queda en .git/config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lp-private-'));
    try {
      const output: string[] = [];
      const denied = await cloneRepo(realRepo, 'main', join(dir, 'sin-token'), (l) =>
        output.push(l),
      );
      expect(denied.code).not.toBe(0);

      const ok = await cloneRepo(
        realRepo,
        'main',
        join(dir, 'con-token'),
        (l) => output.push(l),
        undefined,
        realToken,
      );
      expect(ok.code).toBe(0);
      const config = await readFile(join(dir, 'con-token', '.git', 'config'), 'utf8');
      // Comprobaciones booleanas con mensajes neutros: si fallaran, vitest NO debe imprimir el token
      // (con toContain mostraría el texto buscado, es decir, el token real).
      const basic = Buffer.from(`x-access-token:${realToken}`).toString('base64');
      expect(config.includes(realToken!), '.git/config contiene el token').toBe(false);
      expect(config.includes(basic), '.git/config contiene la cabecera').toBe(false);
      expect(/extraheader/i.test(config), '.git/config contiene un extraHeader').toBe(false);
      expect(output.join('\n').includes(realToken!), 'la salida de git contiene el token').toBe(
        false,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
