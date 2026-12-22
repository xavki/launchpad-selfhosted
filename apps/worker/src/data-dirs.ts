import { chmod, chown, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackupConfig } from './db-backup';

// El worker (root) y la API (sin privilegios) comparten dos volúmenes: las copias, que escribe el worker y la
// API solo lee para las descargas; y los dumps que se suben, que escribe la API y el worker lee y borra. Docker
// crea los volúmenes de root, así que sin esto la API no podría ni descargar ni importar.

// El usuario de apps/api/Dockerfile (uid y gid).
export const API_UID = 10001;

export async function prepareDataDirs({ backupsDir, importsDir }: BackupConfig): Promise<void> {
  await mkdir(backupsDir, { recursive: true, mode: 0o700 });
  await mkdir(importsDir, { recursive: true, mode: 0o700 });
  // En desarrollo, API y worker son el mismo usuario (y en Windows no hay dueños).
  if (process.getuid?.() !== 0) return;
  // Solo root escribe y la API lee. El 2 (setgid) hace que cada copia nueva herede el grupo.
  await chown(backupsDir, 0, API_UID);
  await chmod(backupsDir, 0o2750);
  // Copias de versiones anteriores, o traídas a mano desde otro servidor.
  for (const file of await readdir(backupsDir)) {
    await chown(join(backupsDir, file), 0, API_UID);
    await chmod(join(backupsDir, file), 0o640);
  }
  await chown(importsDir, API_UID, API_UID);
  await chmod(importsDir, 0o700);
}
