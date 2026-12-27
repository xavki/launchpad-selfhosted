// Rotación de la MASTER_KEY (procedimiento completo en docs/security.md):
//
//   1. Generar la clave nueva: openssl rand -base64 32
//   2. En la API y en el worker: MASTER_KEY=<nueva> y MASTER_KEY_PREVIOUS=<anterior>. Reiniciar ambos.
//   3. En producción, en el contenedor de la API: node dist/scripts/rotate-keys.mjs
//      En desarrollo: pnpm --filter @launchpad/api keys:rotate
//   4. Quitar MASTER_KEY_PREVIOUS de la API y del worker y reiniciar.
//
// Solo imprime cuántos secretos ha vuelto a cifrar; nunca un valor ni una clave.
import { tr } from '@launchpad/shared';
import { createDb } from '@launchpad/db';
import { parseMasterKey } from '@launchpad/shared/crypto';
import { rotateKeys, RotationError } from '../key-rotation';

function readKey(name: string): Buffer | null {
  const raw = process.env[name];
  if (!raw) return null;
  try {
    return parseMasterKey(raw);
  } catch {
    throw new Error(
      tr(
        `${name} no es una clave válida (32 bytes en base64)`,
        `${name} is not a valid key (32 bytes in base64)`,
      ),
    );
  }
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error(tr('Falta DATABASE_URL', 'DATABASE_URL is missing'));
  const current = readKey('MASTER_KEY');
  if (!current)
    throw new Error(tr('Falta MASTER_KEY (la clave NUEVA)', 'MASTER_KEY is missing (the NEW key)'));
  const previous = readKey('MASTER_KEY_PREVIOUS');
  if (!previous) {
    console.log('Sin MASTER_KEY_PREVIOUS: solo se comprueba que todo está cifrado con MASTER_KEY.');
  }
  const { db, close } = createDb(databaseUrl);
  try {
    const result = await rotateKeys(db, { current, previous });
    console.log(
      `Secretos de webhook: ${result.webhookSecrets.rotated} vueltos a cifrar, ${result.webhookSecrets.alreadyCurrent} ya estaban con la clave nueva`,
    );
    console.log(
      `Tokens de repos privados: ${result.repoTokens.rotated} vueltos a cifrar, ${result.repoTokens.alreadyCurrent} ya estaban con la clave nueva`,
    );
    console.log(
      `Variables de entorno: ${result.envVars.rotated} vueltas a cifrar, ${result.envVars.alreadyCurrent} ya estaban con la clave nueva`,
    );
    console.log(
      `Contraseñas de BD gestionadas: ${result.databases.rotated} vueltas a cifrar, ${result.databases.alreadyCurrent} ya estaban con la clave nueva`,
    );
    console.log('Hecho. Ya se puede quitar MASTER_KEY_PREVIOUS de la API y del worker.');
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  // Un RotationError dice qué fila falla, nunca su valor. Nada se ha modificado (una transacción).
  const message =
    error instanceof RotationError || error instanceof Error ? error.message : String(error);
  console.error(`Rotación abortada, no se ha modificado nada: ${message}`);
  process.exit(1);
});
