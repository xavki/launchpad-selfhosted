import { runMigrations } from './migrator';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('Falta DATABASE_URL');
  process.exit(1);
}
await runMigrations(url);
console.log('Migraciones aplicadas');
