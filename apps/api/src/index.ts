import { createDb } from '@launchpad/db';
import { buildApp } from './app';
import { createDeployQueue } from './deploy-queue';
import { loadEnv } from './env';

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
  await app.listen({ host: env.API_HOST, port: env.API_PORT });
} catch (error) {
  app.log.error(error);
  await deployQueue.close();
  await close();
  process.exit(1);
}
