import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { describeError } from './errors';

describe('describeError', () => {
  it('SEGURIDAD: de una consulta fallida dice el motivo, no la consulta ni sus parámetros', () => {
    const cause = new Error('connect ECONNREFUSED 10.0.0.2:5432');
    const error = new DrizzleQueryError('update project set token_enc = $1', ['dato'], cause);
    expect(describeError(error)).toBe('PostgreSQL: connect ECONNREFUSED 10.0.0.2:5432');
  });

  it('de cualquier otro error, su mensaje', () => {
    expect(describeError(new Error('socket hang up'))).toBe('socket hang up');
    expect(describeError('texto suelto')).toBe('texto suelto');
  });

  it('si el error no trae mensaje (varias direcciones que no contestan), su código', () => {
    const error = Object.assign(new AggregateError([]), { code: 'ECONNREFUSED' });
    expect(describeError(error)).toBe('ECONNREFUSED');
  });
});
