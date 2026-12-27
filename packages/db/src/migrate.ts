import { tr } from '@launchpad/shared';
import { runMigrations } from './migrator';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error(tr('Falta DATABASE_URL', 'DATABASE_URL is missing'));
  process.exit(1);
}
await runMigrations(url);
console.log(tr('Migraciones aplicadas', 'Migrations applied'));
