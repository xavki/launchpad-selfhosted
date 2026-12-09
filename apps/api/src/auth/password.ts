import { hash, verify } from '@node-rs/argon2';

// Argon2id con los parámetros por defecto de @node-rs/argon2 (19 MiB, 2 pasadas, 1 hilo),
// que coinciden con la recomendación mínima de OWASP. El salt aleatorio va dentro del hash (formato PHC).
export function hashPassword(password: string): Promise<string> {
  return hash(password);
}

export function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  return verify(passwordHash, password);
}

// Hash de una contraseña aleatoria que nadie conoce. Cuando el usuario no existe, verificamos
// contra él igualmente para que la respuesta tarde lo mismo y no se pueda averiguar
// qué usuarios existen midiendo tiempos (user enumeration).
// buildApp lo precalcula al arrancar: si se calculara en la primera petición con un usuario
// inexistente, esa petición tardaría el doble (un hash extra) y delataría que el usuario no existe.
let dummyHash: Promise<string> | undefined;
export function getDummyHash(): Promise<string> {
  dummyHash ??= hash(crypto.randomUUID());
  return dummyHash;
}
