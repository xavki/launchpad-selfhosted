import { tr } from '@launchpad/shared';
import { createDb } from '@launchpad/db';
import { buildApp } from './app';
import { createDeployQueue } from './deploy-queue';
import { loadEnv } from './env';
import { removeStaleImports } from './lib/imports';

const env = loadEnv();
const { db, close } = createDb(env.DATABASE_URL);
const deployQueue = createDeployQueue(env.REDIS_URL);
const app = await buildApp({ db, env, deployQueue });

// Cierre ordenado: deja de aceptar conexiones, termina las peticiones en curso y cierra BD y cola.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    app.log.info(`${signal} recibido, cerrando`);
    await app.close();
    await deployQueue.close();
    await close();
    process.exit(0);
  });
}

try {
  const removed = await removeStaleImports(db, env.IMPORTS_DIR);
  if (removed > 0)
    app.log.info(
      tr(
        `Borrados ${removed} dumps de subidas que no terminaron`,
        `Deleted ${removed} dumps from uploads that never finished`,
      ),
    );
} catch (error) {
  // No es motivo para no arrancar.
  app.log.warn(
    error,
    tr(
      'no se pudieron borrar los dumps de subidas que no terminaron',
      'could not delete the dumps from uploads that never finished',
    ),
  );
}

try {
  await app.listen({ host: env.API_HOST, port: env.API_PORT });
} catch (error) {
  app.log.error(error);
  await deployQueue.close();
  await close();
  process.exit(1);
}
