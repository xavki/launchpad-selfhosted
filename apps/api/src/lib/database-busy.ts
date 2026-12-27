import { tr } from '@launchpad/shared';
import type { DbOperation, DbStatus } from '@launchpad/shared';
import { HttpError } from './errors';

// Por qué no se puede usar ahora la BD gestionada, en palabras: el panel enseña este mensaje tal cual.
const operationText = (): Record<DbOperation, string> => ({
  backup: tr('se está haciendo una copia', 'a backup is being made'),
  restore: tr('se está restaurando una copia', 'a backup is being restored'),
  import: tr('se está importando un dump', 'a dump is being imported'),
  upgrade: tr('se está actualizando', 'it is being upgraded'),
  rotate: tr('se está cambiando su contraseña', 'its password is being changed'),
});
const statusText = (): Record<DbStatus, string> => ({
  creating: tr('todavía se está creando', 'it is still being created'),
  failed: tr('está averiada', 'it is broken'),
  deleting: tr('se está borrando', 'it is being deleted'),
  // La operación que lo impedía ha terminado entre la comprobación y esta lectura.
  ready: tr(
    'estaba ocupada, pero ya está libre; vuelve a intentarlo',
    'it was busy, but it is free now; try again',
  ),
});

export function databaseBusy(row: { status: DbStatus; operation: DbOperation | null }): HttpError {
  const reason = row.operation
    ? tr(
        `${operationText()[row.operation]}; espera a que termine`,
        `${operationText()[row.operation]}; wait for it to finish`,
      )
    : statusText()[row.status];
  return new HttpError(
    409,
    'DATABASE_BUSY',
    tr(
      `La base de datos no está disponible: ${reason}`,
      `The database is not available: ${reason}`,
    ),
  );
}
