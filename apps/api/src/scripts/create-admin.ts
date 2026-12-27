// Crea el administrador único desde la terminal.
//
//   pnpm --filter @launchpad/api admin:create            → pide usuario y contraseña
//   pnpm --filter @launchpad/api admin:create --reset    → cambia la contraseña y cierra todas las sesiones
//
// La contraseña nunca se acepta como argumento (quedaría en el historial del shell y en `ps`).
// Para automatizar se puede pasar por la variable de entorno ADMIN_PASSWORD.
import { tr } from '@launchpad/shared';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { eq } from 'drizzle-orm';
import { adminUser, createDb, session } from '@launchpad/db';
import { ADMIN_PASSWORD_MIN_LENGTH } from '@launchpad/shared';
import { hashPassword } from '../auth/password';

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

// Lee la contraseña sin mostrarla en pantalla (modo raw del terminal).
function askHidden(question: string): Promise<string> {
  if (!stdin.isTTY) {
    throw new Error(
      tr(
        'No hay terminal interactiva: usa la variable de entorno ADMIN_PASSWORD',
        'No interactive terminal: use the ADMIN_PASSWORD environment variable',
      ),
    );
  }
  return new Promise((resolve) => {
    stdout.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          stdout.write('\n');
          resolve(value);
          return;
        }
        if (char === '\u0003') process.exit(130); // Ctrl+C
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on('data', onData);
  });
}

async function readPassword(): Promise<string> {
  if (process.env.ADMIN_PASSWORD) return process.env.ADMIN_PASSWORD;
  const password = await askHidden(tr('Contraseña: ', 'Password: '));
  const repeated = await askHidden(tr('Repite la contraseña: ', 'Repeat the password: '));
  if (password !== repeated)
    throw new Error(tr('Las contraseñas no coinciden', 'The passwords do not match'));
  return password;
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error(tr('Falta DATABASE_URL', 'DATABASE_URL is missing'));
  const reset = process.argv.includes('--reset');

  const { db, close } = createDb(databaseUrl);
  try {
    const [existing] = await db.select().from(adminUser).limit(1);
    if (existing && !reset) {
      throw new Error(
        tr(
          `Ya existe el administrador "${existing.username}". Usa --reset para cambiar su contraseña.`,
          `The administrator "${existing.username}" already exists. Use --reset to change the password.`,
        ),
      );
    }
    if (!existing && reset)
      throw new Error(
        tr('No hay administrador que resetear', 'There is no administrator to reset'),
      );

    const username =
      existing?.username ??
      process.env.ADMIN_USERNAME ??
      (await ask(tr('Usuario: ', 'Username: ')));
    if (!/^[A-Za-z0-9._-]{3,64}$/.test(username)) {
      throw new Error(
        tr(
          'Usuario inválido: 3-64 caracteres (letras, números, ".", "_" o "-")',
          'Invalid username: 3-64 characters (letters, numbers, ".", "_" or "-")',
        ),
      );
    }

    const password = await readPassword();
    if (password.length < ADMIN_PASSWORD_MIN_LENGTH) {
      throw new Error(
        tr(
          `La contraseña debe tener al menos ${ADMIN_PASSWORD_MIN_LENGTH} caracteres`,
          `The password must be at least ${ADMIN_PASSWORD_MIN_LENGTH} characters long`,
        ),
      );
    }
    const passwordHash = await hashPassword(password);

    if (existing) {
      await db.transaction(async (tx) => {
        await tx.update(adminUser).set({ passwordHash }).where(eq(adminUser.id, existing.id));
        // Al cambiar la contraseña invalidamos todas las sesiones abiertas.
        await tx.delete(session).where(eq(session.adminUserId, existing.id));
      });
      console.log(
        tr(
          `Contraseña de "${username}" actualizada y sesiones cerradas.`,
          `Password of "${username}" updated and sessions closed.`,
        ),
      );
    } else {
      await db.insert(adminUser).values({ username, passwordHash });
      console.log(
        tr(`Administrador "${username}" creado.`, `Administrator "${username}" created.`),
      );
    }
  } finally {
    await close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
