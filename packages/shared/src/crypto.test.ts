import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decrypt,
  DecryptError,
  encrypt,
  envVarAad,
  isEncryptedWith,
  plaintextBytes,
} from './crypto';

const oldKey = randomBytes(32);
const newKey = randomBytes(32);
const PROJECT = '11111111-1111-4111-8111-111111111111';

describe('llavero (rotación de la MASTER_KEY)', () => {
  it('descifra con la clave nueva y, si falla, con la anterior', () => {
    const aad = envVarAad(PROJECT, 'runtime', 'X');
    const withOld = encrypt(oldKey, 'valor', aad);
    const withNew = encrypt(newKey, 'valor', aad);
    const keyring = { current: newKey, previous: oldKey };
    expect(decrypt(keyring, withOld, aad)).toBe('valor');
    expect(decrypt(keyring, withNew, aad)).toBe('valor');
  });

  it('sin la clave anterior, lo cifrado con ella ya no se descifra', () => {
    const aad = envVarAad(PROJECT, 'runtime', 'X');
    const withOld = encrypt(oldKey, 'valor', aad);
    expect(() => decrypt({ current: newKey, previous: null }, withOld, aad)).toThrow(DecryptError);
  });

  it('isEncryptedWith distingue la clave usada', () => {
    const aad = envVarAad(PROJECT, 'build', 'VITE_X');
    const stored = encrypt(oldKey, 'v', aad);
    expect(isEncryptedWith(oldKey, stored, aad)).toBe(true);
    expect(isEncryptedWith(newKey, stored, aad)).toBe(false);
  });
});

describe('AAD de las variables', () => {
  it('cambiar el ámbito, el nombre o el proyecto hace fallar el descifrado', () => {
    const stored = encrypt(newKey, 'secreto', envVarAad(PROJECT, 'runtime', 'API_KEY'));
    expect(() => decrypt(newKey, stored, envVarAad(PROJECT, 'build', 'API_KEY'))).toThrow(
      DecryptError,
    );
    expect(() => decrypt(newKey, stored, envVarAad(PROJECT, 'runtime', 'OTHER'))).toThrow(
      DecryptError,
    );
    expect(() =>
      decrypt(
        newKey,
        stored,
        envVarAad('22222222-2222-4222-8222-222222222222', 'runtime', 'API_KEY'),
      ),
    ).toThrow(DecryptError);
    expect(decrypt(newKey, stored, envVarAad(PROJECT, 'runtime', 'API_KEY'))).toBe('secreto');
  });
});

describe('plaintextBytes', () => {
  it('mide el texto en claro sin descifrar', () => {
    for (const value of ['', 'a', 'ñandú', 'x'.repeat(1000)]) {
      expect(plaintextBytes(encrypt(newKey, value, 'aad'))).toBe(Buffer.byteLength(value));
    }
  });
});
