import { tr } from './i18n';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

// Cifrado de secretos en la BD con AES-256-GCM: secreto del webhook (Fase 4) y variables de entorno
// (Fase 5). Solo para Node: se importa como `@launchpad/shared/crypto`, nunca desde el panel.
//
// - Clave maestra de 32 bytes en MASTER_KEY (base64), en el entorno de la API y del worker (el worker
//   la necesita para inyectar las variables al crear el contenedor; ver docs/security.md). Nunca en la
//   BD, el repo, los logs ni los procesos hijos (git, docker).
// - IV aleatorio de 12 bytes por cifrado y etiqueta de autenticación de 16 bytes: cualquier cambio en
//   el texto cifrado, el IV o la etiqueta hace fallar el descifrado.
// - AAD ("datos adicionales autenticados"): el contexto del secreto, p. ej. "webhook-secret:<projectId>".
//   Va firmado pero no cifrado: si alguien copia el secreto cifrado de un proyecto a otro en la BD,
//   el descifrado falla, porque la AAD ya no coincide.
// - Rotación: durante el cambio de clave conviven la nueva (MASTER_KEY) y la anterior
//   (MASTER_KEY_PREVIOUS). Se descifra probando primero la nueva y luego la anterior; es seguro porque
//   GCM autentica: con la clave equivocada falla la etiqueta, nunca devuelve basura.
//
// Formato guardado: v1:<iv base64url>:<tag base64url>:<texto cifrado base64url>

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';

export class DecryptError extends Error {}

// Clave con la que se cifra y, opcionalmente, la anterior (solo para descifrar durante la rotación).
export interface Keyring {
  current: Buffer;
  previous: Buffer | null;
}

export function parseMasterKey(raw: string): Buffer {
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32 || key.toString('base64') !== raw.replace(/\s/g, '')) {
    throw new Error(
      tr(
        'MASTER_KEY debe ser 32 bytes aleatorios en base64 (openssl rand -base64 32)',
        'MASTER_KEY must be 32 random bytes in base64 (openssl rand -base64 32)',
      ),
    );
  }
  return key;
}

export function encrypt(key: Buffer, plaintext: string, aad: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [
    VERSION,
    iv.toString('base64url'),
    tag.toString('base64url'),
    ciphertext.toString('base64url'),
  ].join(':');
}

function decryptWith(key: Buffer, stored: string, aad: string): string {
  const [version, iv, tag, ciphertext, ...rest] = stored.split(':');
  if (version !== VERSION || !iv || !tag || ciphertext === undefined || rest.length > 0) {
    throw new DecryptError(
      tr('Formato de secreto cifrado desconocido', 'Unknown encrypted secret format'),
    );
  }
  try {
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    // No se distingue el motivo (clave, AAD o datos manipulados) ni se incluye nada del secreto.
    throw new DecryptError(tr('No se pudo descifrar el secreto', 'Could not decrypt the secret'));
  }
}

// Descifra con una clave o con el llavero (la nueva primero y, si falla, la anterior).
export function decrypt(keys: Buffer | Keyring, stored: string, aad: string): string {
  if (Buffer.isBuffer(keys)) return decryptWith(keys, stored, aad);
  try {
    return decryptWith(keys.current, stored, aad);
  } catch (error) {
    if (!keys.previous) throw error;
    return decryptWith(keys.previous, stored, aad);
  }
}

// ¿Está cifrado con la clave actual? Lo usa el script de rotación para no tocar lo ya rotado.
export function isEncryptedWith(key: Buffer, stored: string, aad: string): boolean {
  try {
    decryptWith(key, stored, aad);
    return true;
  } catch {
    return false;
  }
}

// Bytes del texto en claro sin descifrar: GCM no añade relleno, así que el texto cifrado mide lo
// mismo que el original. Sirve para comprobar el tamaño total de las variables de un proyecto.
export function plaintextBytes(stored: string): number {
  const ciphertext = stored.split(':')[3] ?? '';
  return Math.floor((ciphertext.length * 6) / 8);
}

export function webhookSecretAad(projectId: string): string {
  return `webhook-secret:${projectId}`;
}

// El ÁMBITO va en la AAD: si alguien cambia en la BD una variable de `runtime` a `build` (con lo que
// acabaría grabada en la imagen), el descifrado falla. El nombre también: no se puede reutilizar el
// valor cifrado de una variable con otro nombre.
export function envVarAad(projectId: string, scope: string, name: string): string {
  return `env-var:${projectId}:${scope}:${name}`;
}

// Token de GitHub para clonar un repo privado (Fase 5b): ligado a su proyecto.
export function repoTokenAad(projectId: string): string {
  return `repo-token:${projectId}`;
}

// Contraseña del rol de la app en su BD gestionada (Fase 7): ligada a su proyecto.
export function managedDbPasswordAad(projectId: string): string {
  return `managed-db:${projectId}:app-password`;
}
