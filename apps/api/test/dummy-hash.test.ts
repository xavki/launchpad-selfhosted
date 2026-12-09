import type * as Argon2 from '@node-rs/argon2';
import { describe, expect, it, vi } from 'vitest';
import { createTestContext } from './helpers';

// Espiamos `hash` de argon2 manteniendo su implementación real.
const argon2 = vi.hoisted(() => ({ hash: vi.fn() }));
vi.mock('@node-rs/argon2', async (importOriginal) => {
  const actual = await importOriginal<typeof Argon2>();
  argon2.hash.mockImplementation(actual.hash);
  return { ...actual, hash: argon2.hash };
});

describe('hash ficticio para usuarios inexistentes', () => {
  it('se calcula al arrancar la app, no durante la primera petición', async () => {
    // Este fichero tiene su propio módulo aislado: el hash ficticio aún no existe (arranque en frío).
    expect(argon2.hash).not.toHaveBeenCalled();

    const ctx = await createTestContext({ env: { LOGIN_RATE_LIMIT_MAX: '1000' } });
    try {
      // buildApp lo calcula antes de aceptar peticiones.
      expect(argon2.hash).toHaveBeenCalledTimes(1);
      argon2.hash.mockClear();

      const response = await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'no-existe', password: 'lo-que-sea' },
      });

      expect(response.statusCode).toBe(401);
      // La primera petición con usuario inexistente no paga un hash extra: solo hace verify.
      expect(argon2.hash).not.toHaveBeenCalled();
    } finally {
      await ctx.close();
    }
  });
});
