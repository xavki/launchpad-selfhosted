import type { DbOperation, DbStatus } from '@launchpad/shared';
import { HttpError } from './errors';

// Por qué no se puede usar ahora la BD gestionada, en palabras: el panel enseña este mensaje tal cual.
const OPERATION_TEXT: Record<DbOperation, string> = {
  backup: 'se está haciendo una copia',
  restore: 'se está restaurando una copia',
  import: 'se está importando un dump',
  upgrade: 'se está actualizando',
  rotate: 'se está cambiando su contraseña',
};
const STATUS_TEXT: Record<DbStatus, string> = {
  creating: 'todavía se está creando',
  failed: 'está averiada',
  deleting: 'se está borrando',
  // La operación que lo impedía ha terminado entre la comprobación y esta lectura.
  ready: 'estaba ocupada, pero ya está libre; vuelve a intentarlo',
};

export function databaseBusy(row: { status: DbStatus; operation: DbOperation | null }): HttpError {
  const reason = row.operation
    ? `${OPERATION_TEXT[row.operation]}; espera a que termine`
    : STATUS_TEXT[row.status];
  return new HttpError(409, 'DATABASE_BUSY', `La base de datos no está disponible: ${reason}`);
}
