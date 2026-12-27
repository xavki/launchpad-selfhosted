import { tr } from '@launchpad/shared';
import type { z } from 'zod';

// Error HTTP controlado: el manejador global lo convierte en una respuesta JSON coherente.
export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly issues?: { path: string; message: string }[],
  ) {
    super(message);
  }
}

// Valida con Zod y, si falla, lanza un 400 con la lista de problemas por campo.
export function parseOrThrow<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new HttpError(
      400,
      'VALIDATION_ERROR',
      tr('Datos inválidos', 'Invalid data'),
      result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    );
  }
  return result.data;
}

// Postgres devuelve el código 23505 cuando se viola una restricción UNIQUE.
// Drizzle envuelve el error original en `cause`, así que miramos ambos niveles.
export function uniqueViolationConstraint(error: unknown): string | null {
  for (let current: unknown = error; current; current = (current as { cause?: unknown }).cause) {
    const pgError = current as { code?: string; constraint_name?: string };
    if (pgError.code === '23505') return pgError.constraint_name ?? 'unknown';
  }
  return null;
}
