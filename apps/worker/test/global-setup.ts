import Docker from 'dockerode';
import { runMigrations } from '@launchpad/db/migrator';
import { startTestCaddy, stopTestCaddy } from './caddy-harness';
import { testDatabaseUrl } from './helpers';

// Antes de toda la suite: esquema de la BD de tests al día y un Caddy real recién arrancado.
export default async function setup() {
  await runMigrations(testDatabaseUrl());
  const docker = new Docker();
  await startTestCaddy(docker);
  return async () => {
    await stopTestCaddy(docker);
  };
}
