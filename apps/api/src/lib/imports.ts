import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { managedDatabase, type Db } from '@launchpad/db';

// Un dump subido vive en IMPORTS_DIR hasta que el worker lo importa y lo borra. Si la API muere a mitad de
// una subida, su fichero se queda ahí. Se borra al arrancar, antes de aceptar peticiones: en ese momento
// no puede haber ninguna subida en curso.
//
// Si alguna BD está importando, su dump está en esta carpeta y la fila no dice cuál es: no se toca nada y
// los restos esperan al siguiente arranque.
const IMPORT_FILE = /^[0-9a-f-]{36}\.dump$/;

export async function removeStaleImports(db: Db, dir: string): Promise<number> {
  const [importing] = await db
    .select({ id: managedDatabase.projectId })
    .from(managedDatabase)
    .where(eq(managedDatabase.operation, 'import'))
    .limit(1);
  if (importing) return 0;
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []; // todavía no se ha importado nada
    throw error;
  });
  const stale = names.filter((name) => IMPORT_FILE.test(name));
  for (const name of stale) await rm(join(dir, name), { force: true });
  return stale.length;
}
