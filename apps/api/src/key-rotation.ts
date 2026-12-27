import { tr } from '@launchpad/shared';
import { eq, isNotNull } from 'drizzle-orm';
import { managedDatabase, project, projectEnvVar, type Db } from '@launchpad/db';
import {
  decrypt,
  encrypt,
  envVarAad,
  isEncryptedWith,
  managedDbPasswordAad,
  repoTokenAad,
  webhookSecretAad,
  type Keyring,
} from '@launchpad/shared/crypto';

// Rotación de la MASTER_KEY: vuelve a cifrar con la clave nueva TODO lo que esté cifrado con la
// anterior. Hoy son cuatro columnas: el secreto del webhook (project.webhook_secret_enc), el token del repo
// privado (project.repo_token_enc), los valores de las variables (project_env_var.value_enc) y la
// contraseña de la BD gestionada (managed_database.app_password_enc, Fase 7). Si se añade otra columna
// cifrada, hay que añadirla aquí
// (lo comprueba un test que busca columnas *_enc en el esquema).
//
// - Una sola transacción: o se rota todo o nada. Si algo no se puede descifrar con ninguna de las dos
//   claves, se aborta sin tocar nada e indica QUÉ fila falla (nunca su valor).
// - Idempotente: lo que ya está cifrado con la clave nueva no se toca, así que se puede repetir.

export const ENCRYPTED_COLUMNS = [
  'managed_database.app_password_enc',
  'project.repo_token_enc',
  'project.webhook_secret_enc',
  'project_env_var.value_enc',
] as const;

export class RotationError extends Error {}

export interface RotationCounts {
  rotated: number;
  alreadyCurrent: number;
}

export interface RotationResult {
  webhookSecrets: RotationCounts;
  repoTokens: RotationCounts;
  envVars: RotationCounts;
  databases: RotationCounts;
}

function reencrypt(keys: Keyring, stored: string, aad: string, what: string): string | null {
  if (isEncryptedWith(keys.current, stored, aad)) return null;
  if (!keys.previous) {
    throw new RotationError(
      tr(
        `${what}: no está cifrado con MASTER_KEY y falta MASTER_KEY_PREVIOUS`,
        `${what}: not encrypted with MASTER_KEY and MASTER_KEY_PREVIOUS is missing`,
      ),
    );
  }
  let plaintext: string;
  try {
    plaintext = decrypt(keys.previous, stored, aad);
  } catch {
    throw new RotationError(
      tr(
        `${what}: no se puede descifrar con ninguna de las dos claves`,
        `${what}: cannot be decrypted with either of the two keys`,
      ),
    );
  }
  return encrypt(keys.current, plaintext, aad);
}

export async function rotateKeys(db: Db, keys: Keyring): Promise<RotationResult> {
  return db.transaction(async (tx) => {
    const result: RotationResult = {
      webhookSecrets: { rotated: 0, alreadyCurrent: 0 },
      repoTokens: { rotated: 0, alreadyCurrent: 0 },
      envVars: { rotated: 0, alreadyCurrent: 0 },
      databases: { rotated: 0, alreadyCurrent: 0 },
    };

    const projects = await tx
      .select({ id: project.id, enc: project.webhookSecretEnc })
      .from(project)
      .where(isNotNull(project.webhookSecretEnc))
      .for('update');
    for (const row of projects) {
      const next = reencrypt(
        keys,
        row.enc!,
        webhookSecretAad(row.id),
        tr(`Secreto del webhook del proyecto ${row.id}`, `Webhook secret of project ${row.id}`),
      );
      if (next === null) {
        result.webhookSecrets.alreadyCurrent++;
        continue;
      }
      await tx.update(project).set({ webhookSecretEnc: next }).where(eq(project.id, row.id));
      result.webhookSecrets.rotated++;
    }

    const tokens = await tx
      .select({ id: project.id, enc: project.repoTokenEnc })
      .from(project)
      .where(isNotNull(project.repoTokenEnc))
      .for('update');
    for (const row of tokens) {
      const next = reencrypt(
        keys,
        row.enc!,
        repoTokenAad(row.id),
        tr(`Token del repo del proyecto ${row.id}`, `Repo token of project ${row.id}`),
      );
      if (next === null) {
        result.repoTokens.alreadyCurrent++;
        continue;
      }
      await tx.update(project).set({ repoTokenEnc: next }).where(eq(project.id, row.id));
      result.repoTokens.rotated++;
    }

    const vars = await tx.select().from(projectEnvVar).for('update');
    for (const row of vars) {
      const next = reencrypt(
        keys,
        row.valueEnc,
        envVarAad(row.projectId, row.scope, row.name),
        tr(
          `Variable ${row.name} del proyecto ${row.projectId}`,
          `Variable ${row.name} of project ${row.projectId}`,
        ),
      );
      if (next === null) {
        result.envVars.alreadyCurrent++;
        continue;
      }
      // updatedAt no cambia: el valor es el mismo, solo cambia la clave con la que está cifrado.
      await tx
        .update(projectEnvVar)
        .set({ valueEnc: next, updatedAt: row.updatedAt })
        .where(eq(projectEnvVar.id, row.id));
      result.envVars.rotated++;
    }

    const databases = await tx.select().from(managedDatabase).for('update');
    for (const row of databases) {
      const next = reencrypt(
        keys,
        row.appPasswordEnc,
        managedDbPasswordAad(row.projectId),
        tr(
          `Contraseña de la BD del proyecto ${row.projectId}`,
          `Database password of project ${row.projectId}`,
        ),
      );
      if (next === null) {
        result.databases.alreadyCurrent++;
        continue;
      }
      await tx
        .update(managedDatabase)
        .set({ appPasswordEnc: next, updatedAt: row.updatedAt })
        .where(eq(managedDatabase.projectId, row.projectId));
      result.databases.rotated++;
    }
    return result;
  });
}
