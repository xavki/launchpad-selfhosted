import type { Detection, PackageManager } from './detect';

// Dockerfiles generados para repos sin Dockerfile propio. Se escriben FUERA del directorio clonado
// y se pasan con -f: nunca se modifica ni se añade nada a los ficheros del repo.
//
// Comunes a todas las plantillas:
// - Imágenes base oficiales y multi-arch (funcionan en ARM64), con versión mayor fijada.
// - La app corre con un usuario sin privilegios.
// - Escucha en PORT = puerto interno del proyecto (donde enrutará Caddy en la Fase 3).
// - Ningún secreto como ARG/ENV: quedaría grabado en las capas de la imagen. Solo las variables de
//   BUILD del proyecto (públicas por definición) se declaran como ARG, justo antes del paso de build.

export const NODE_IMAGE = 'node:24-alpine';
export const CADDY_IMAGE = 'caddy:2-alpine';

// .dockerignore de los Dockerfile generados. Se escribe al lado, como "<Dockerfile>.dockerignore", que BuildKit
// usa en lugar del que haya en el contexto. Este es el de un repo que no trae el suyo.
export const DEFAULT_DOCKERIGNORE = [
  '.git',
  'node_modules',
  '.env',
  '.env.*',
  'npm-debug.log*',
].join('\n');

// El de un repo que trae el suyo: sus reglas, y además el .git fuera siempre. En un sitio estático se publicaría con
// el resto de ficheros, y con él todo el historial.
export function dockerignoreFor(own: string | null): string {
  return own === null ? DEFAULT_DOCKERIGNORE : `${own}\n.git\n`;
}

function installCommand(pm: PackageManager, hasLockfile: boolean, yarnBerry: boolean): string {
  if (pm === 'pnpm') return 'pnpm install --frozen-lockfile';
  if (pm === 'yarn')
    return yarnBerry ? 'yarn install --immutable' : 'yarn install --frozen-lockfile';
  return hasLockfile ? 'npm ci' : 'npm install';
}

// Caddy sin API de administración ni HTTPS propio (el HTTPS lo pone el Caddy de Launchpad).
// Sus ficheros de estado van a /tmp porque corre sin privilegios.
function caddyfile(spa: boolean): string {
  return [
    '{',
    '\tadmin off',
    '\tauto_https off',
    '\tpersist_config off',
    '}',
    ':{$PORT} {',
    '\troot * /srv',
    '\tencode gzip',
    // En una SPA, cualquier ruta desconocida sirve index.html (el router del cliente decide).
    ...(spa ? ['\ttry_files {path} /index.html'] : []),
    '\tfile_server',
    '}',
  ].join('\n');
}

function caddyStage(port: number, spa: boolean, copyLine: string): string[] {
  return [
    `FROM ${CADDY_IMAGE}`,
    copyLine,
    // Delimitador entre comillas: sin expansión de variables al construir; {$PORT} lo resuelve Caddy al arrancar.
    "COPY <<'EOF' /etc/caddy/Caddyfile",
    caddyfile(spa),
    'EOF',
    // Algunas versiones de la imagen oficial marcan el binario con cap_net_bind_service=ep. Con CapDrop ALL
    // el kernel se niega entonces a ejecutarlo ("exec caddy failed: Operation not permitted"; pasó en la
    // VM). Se quitan sus capacidades de fichero; no hacen falta: Docker permite abrir puertos bajos sin
    // ellas. Condicional porque `setcap -r` falla si el binario ya no tiene ninguna.
    'RUN if [ -n "$(getcap /usr/bin/caddy)" ]; then setcap -r /usr/bin/caddy; fi',
    `ENV PORT=${port} XDG_CONFIG_HOME=/tmp/caddy XDG_DATA_HOME=/tmp/caddy`,
    // 65534 = nobody: sin privilegios (el binario de caddy de la imagen puede abrir puertos bajos).
    'USER 65534:65534',
    `EXPOSE ${port}`,
    'CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]',
  ];
}

export function generateDockerfile(
  detection: Exclude<Detection, { type: 'dockerfile' }>,
  port: number,
  buildArgNames: readonly string[] = [],
): string {
  if (detection.type === 'static') {
    return [...caddyStage(port, false, 'COPY . /srv'), ''].join('\n');
  }

  const { packageManager: pm, hasLockfile, yarnBerry, hasBuild, hasStart } = detection;
  const buildSteps = [
    `FROM ${NODE_IMAGE}${hasStart ? '' : ' AS build'}`,
    // Sin preguntas interactivas de corepack al descargar pnpm/yarn.
    'ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0',
    // corepack enable crea los binarios de pnpm/yarn: necesita root, así que va antes de USER.
    ...(pm === 'npm' ? [] : [`RUN corepack enable ${pm}`]),
    'WORKDIR /app',
    'RUN chown node:node /app',
    'USER node',
    // --chown: el usuario sin privilegios necesita poder escribir (node_modules, dist...).
    'COPY --chown=node:node . .',
    `RUN ${installCommand(pm, hasLockfile, yarnBerry)}`,
    // ARG solo con el nombre: el valor llega con `--build-arg NOMBRE` desde el entorno de docker. Durante
    // el RUN siguiente es una variable de entorno más (lo que necesitan Vite y compañía).
    ...(hasBuild ? [...buildArgNames.map((name) => `ARG ${name}`), `RUN ${pm} run build`] : []),
  ];

  if (hasStart) {
    // Servidor Node: arranca con el gestor detectado.
    return [
      ...buildSteps,
      `ENV NODE_ENV=production PORT=${port}`,
      `EXPOSE ${port}`,
      `CMD ["${pm}", "start"]`,
      '',
    ].join('\n');
  }

  // Solo "build" (típico de Vite/React): se construye y se sirve dist/ con Caddy.
  return [
    ...buildSteps,
    '',
    ...caddyStage(port, true, 'COPY --from=build /app/dist /srv'),
    '',
  ].join('\n');
}
