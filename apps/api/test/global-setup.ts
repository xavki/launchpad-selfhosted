import { runMigrations } from '@launchpad/db/migrator';
import { testDatabaseUrl } from './helpers';

// Antes de toda la suite: deja el esquema de la BD de tests al día.
export default async function setup() {
  await runMigrations(testDatabaseUrl());
}
