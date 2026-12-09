import { fileURLToPath } from 'node:url';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createDb } from './client';

// Carpeta con el SQL versionado generado por drizzle-kit (packages/db/drizzle).
// La ruta es relativa a este fichero; src/ y dist/ están a la misma profundidad.
const migrationsFolder = fileURLToPath(new URL('../drizzle', import.meta.url));

// Se usa el migrator de drizzle-orm (no drizzle-kit) para que producción no necesite herramientas de desarrollo.
export async function runMigrations(databaseUrl: string): Promise<void> {
  const { db, close } = createDb(databaseUrl);
  try {
    await migrate(db, { migrationsFolder });
  } finally {
    await close();
  }
}
