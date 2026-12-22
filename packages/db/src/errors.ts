import { DrizzleQueryError } from 'drizzle-orm';

// Texto de un error para los logs y el panel. Drizzle pone en su mensaje la consulta entera con los parámetros
// (que pueden llevar datos) y deja el motivo de verdad en `cause`: aquí, al revés.
export function describeError(error: unknown): string {
  if (error instanceof DrizzleQueryError) return `PostgreSQL: ${describeError(error.cause)}`;
  if (!(error instanceof Error)) return String(error);
  return error.message || (error as NodeJS.ErrnoException).code || error.name;
}
