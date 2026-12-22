import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decrypt,
  DecryptError,
  encrypt,
  parseMasterKey,
  webhookSecretAad,
} from '@launchpad/shared/crypto';
import { WindowLimiter } from '../src/webhooks/limiter';
import { webhookSignature } from '../src/webhooks/signature';
import { isBranchRef, repoFullName } from '@launchpad/shared';

const KEY = randomBytes(32);
const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';

describe('cifrado AES-256-GCM', () => {
  it('ida y vuelta, con IV distinto en cada cifrado', () => {
    const a = encrypt(KEY, 'secreto', webhookSecretAad(P1));
    const b = encrypt(KEY, 'secreto', webhookSecretAad(P1));
    expect(a).not.toBe(b);
    expect(a).toMatch(/^v1:[\w-]+:[\w-]+:[\w-]+$/);
    expect(a).not.toContain('secreto');
    expect(decrypt(KEY, a, webhookSecretAad(P1))).toBe('secreto');
  });

  it('SEGURIDAD: el secreto cifrado de un proyecto no sirve en otro (AAD)', () => {
    const stored = encrypt(KEY, 'secreto', webhookSecretAad(P1));
    expect(() => decrypt(KEY, stored, webhookSecretAad(P2))).toThrow(DecryptError);
  });

  it.each([
    ['IV', 1],
    ['etiqueta', 2],
    ['texto cifrado', 3],
  ])('SEGURIDAD: detecta la manipulación de %s', (_parte, index) => {
    const parts = encrypt(KEY, 'secreto', webhookSecretAad(P1)).split(':');
    const raw = Buffer.from(parts[index]!, 'base64url');
    raw[0] = raw[0]! ^ 0xff;
    parts[index] = raw.toString('base64url');
    expect(() => decrypt(KEY, parts.join(':'), webhookSecretAad(P1))).toThrow(DecryptError);
  });

  it('con otra clave o un formato desconocido, falla sin revelar nada', () => {
    const stored = encrypt(KEY, 'secreto', webhookSecretAad(P1));
    expect(() => decrypt(randomBytes(32), stored, webhookSecretAad(P1))).toThrow(
      'No se pudo descifrar el secreto',
    );
    expect(() => decrypt(KEY, 'v2:a:b:c', webhookSecretAad(P1))).toThrow(DecryptError);
    expect(() => decrypt(KEY, 'texto', webhookSecretAad(P1))).toThrow(DecryptError);
  });

  it('MASTER_KEY: exactamente 32 bytes en base64', () => {
    expect(parseMasterKey(KEY.toString('base64'))).toEqual(KEY);
    expect(() => parseMasterKey(randomBytes(16).toString('base64'))).toThrow(/32 bytes/);
    expect(() => parseMasterKey('no es base64 !!')).toThrow(/32 bytes/);
  });
});

describe('firma de GitHub (X-Hub-Signature-256)', () => {
  const secret = 'a'.repeat(64);
  const body = Buffer.from('{"ref":"refs/heads/main","after":"x"}');
  const good = webhookSignature.sign(body, secret);

  it('acepta la firma correcta del cuerpo exacto', () => {
    expect(good).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(webhookSignature.verify(body, good, secret)).toBe(true);
  });

  it.each([
    ['otro secreto', webhookSignature.sign(body, 'b'.repeat(64))],
    ['sin cabecera', undefined],
    ['sin el prefijo sha256=', good.slice(7)],
    ['prefijo sha1', good.replace('sha256=', 'sha1=')],
    ['hexadecimal en mayúsculas', good.replace(/[a-f]/g, (c) => c.toUpperCase())],
    ['longitud distinta', good.slice(0, -2)],
    ['más larga', `${good}00`],
    ['no hexadecimal', `sha256=${'z'.repeat(64)}`],
    ['vacía', ''],
  ])('SEGURIDAD: rechaza %s (sin lanzar)', (_caso, header) => {
    expect(() => webhookSignature.verify(body, header, secret)).not.toThrow();
    expect(webhookSignature.verify(body, header, secret)).toBe(false);
  });

  it('SEGURIDAD: un byte distinto en el cuerpo invalida la firma', () => {
    const tampered = Buffer.from(body);
    tampered[tampered.length - 2] = 'y'.charCodeAt(0);
    expect(webhookSignature.verify(tampered, good, secret)).toBe(false);
  });

  it('SEGURIDAD: el mismo JSON con otros espacios NO vale (se firma el cuerpo, no el JSON re-serializado)', () => {
    const pretty = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 2));
    expect(webhookSignature.verify(pretty, good, secret)).toBe(false);
  });
});

describe('filtros del push', () => {
  it('rama: coincidencia exacta con refs/heads/<rama>', () => {
    expect(isBranchRef('refs/heads/main', 'main')).toBe(true);
    expect(isBranchRef('refs/heads/feature/login', 'feature/login')).toBe(true);
    expect(isBranchRef('refs/tags/main', 'main')).toBe(false);
    expect(isBranchRef('refs/heads/main-old', 'main')).toBe(false);
    expect(isBranchRef('refs/heads/feature/main', 'main')).toBe(false);
    expect(isBranchRef('main', 'main')).toBe(false);
  });
  it('repositorio: owner/repo sin distinguir mayúsculas ni .git', () => {
    expect(repoFullName('https://github.com/Usuario/App.git')).toBe('usuario/app');
    expect(repoFullName('https://github.com/usuario/app')).toBe('usuario/app');
  });
});

describe('limitador por ventanas', () => {
  it('cuenta por clave y se reinicia al pasar la ventana', () => {
    let now = 0;
    const limiter = new WindowLimiter(2, 60_000, () => now);
    expect([limiter.hit('a'), limiter.hit('a'), limiter.hit('a')]).toEqual([false, false, true]);
    expect(limiter.hit('b')).toBe(false);
    now = 60_001;
    expect(limiter.hit('a')).toBe(false);
  });
});
