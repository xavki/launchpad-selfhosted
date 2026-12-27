import { tr } from '@launchpad/shared';
import { Writable } from 'node:stream';
import type Docker from 'dockerode';
import type { ReleaseStatus, SecretValue } from '@launchpad/shared';
import {
  assertSafeSpec,
  buildReleaseContainerSpec,
  isRootUser,
  type Limits,
} from './container-spec';
import {
  connectToDbNetwork,
  ensureDbNetwork,
  releaseContainerName,
  removeOwnedContainer,
} from './docker-resources';

// Release command (Fase 9): un proceso que se ejecuta UNA vez por deploy, antes de cambiar el tráfico
// (por ejemplo, las migraciones de la BD). Va en un contenedor temporal con la imagen de release, las mismas
// variables runtime que la app (incluida la URL de su BD gestionada) y la red de la BD. Mientras tanto, la
// versión anterior sigue sirviendo (con la estrategia zero-downtime). Si sale con un código distinto de 0 o
// supera el timeout, el deploy falla y no se arranca la versión nueva.

export interface ReleaseSpec {
  imageTag: string;
  // Argumentos sin shell (sustituyen al CMD de la imagen); null = el CMD de la imagen.
  command: string[] | null;
  timeoutSeconds: number;
}

export interface ReleaseResult {
  status: ReleaseStatus;
  exitCode: number | null;
  durationMs: number;
}

export interface ReleaseInput {
  projectId: string;
  deploymentId: string;
  network: string;
  limits: Limits;
  env: readonly SecretValue[];
  // Conectar también a la red de la BD gestionada del proyecto (ld-*).
  attachDb: boolean;
  dbSubnetPool: string;
}

// Un release muy hablador no puede inundar el log del deploy: a partir de aquí se cuentan, no se copian.
export const RELEASE_MAX_LINES = 5000;

// Error esperado (la imagen no existe, corre como root...): lo traduce a RuntimeError quien llama.
export class ReleaseSetupError extends Error {}

// Lo que se guarda de una línea; el resto se descarta. El log solo enseña el principio (MAX_LINE_CHARS), y sin este
// tope un proceso que nunca salta de línea llenaría la memoria del worker.
const MAX_PENDING_CHARS = 64 * 1024;

// Corta la salida en líneas y las pasa (ya ocultas) al log del deploy.
export class LineWriter extends Writable {
  private buffer = '';
  constructor(private readonly onLine: (line: string) => void) {
    super();
  }
  override _write(chunk: Buffer, _enc: BufferEncoding, done: () => void) {
    const [first = '', ...rest] = chunk.toString('utf8').split('\n');
    this.append(first);
    for (const text of rest) {
      this.onLine(this.buffer.replace(/\r$/, ''));
      this.buffer = '';
      this.append(text);
    }
    done();
  }
  private append(text: string) {
    this.buffer += text.slice(0, MAX_PENDING_CHARS - this.buffer.length);
  }
  flushRest() {
    if (this.buffer.length > 0) this.onLine(this.buffer);
    this.buffer = '';
  }
}

export async function runReleaseCommand(
  docker: Docker,
  input: ReleaseInput,
  spec: ReleaseSpec,
  log: { info(message: string): void; line(raw: string): void },
  mask: (text: string) => string,
): Promise<ReleaseResult> {
  const image = await docker
    .getImage(spec.imageTag)
    .inspect()
    .catch(() => null);
  if (!image)
    throw new ReleaseSetupError(
      tr(
        `La imagen de release ${spec.imageTag} no existe en Docker`,
        `Release image ${spec.imageTag} does not exist in Docker`,
      ),
    );
  if (isRootUser(image.Config.User)) {
    throw new ReleaseSetupError(
      tr(
        `La imagen de release se ejecuta como root (USER "${image.Config.User || tr('sin definir', 'not set')}"). `,
        `The release image runs as root (USER "${image.Config.User || tr('sin definir', 'not set')}"). `,
      ) +
        tr(
          'Añade un USER sin privilegios a esa etapa del Dockerfile.',
          'Add an unprivileged USER to that stage of the Dockerfile.',
        ),
    );
  }

  const name = releaseContainerName(input.deploymentId);
  const expected = {
    name,
    role: 'release' as const,
    projectId: input.projectId,
    deploymentId: input.deploymentId,
  };
  // Un intento anterior interrumpido pudo dejarlo creado: se borra (si es nuestro).
  await removeOwnedContainer(docker, expected, 0);
  const containerSpec = buildReleaseContainerSpec({
    projectId: input.projectId,
    deploymentId: input.deploymentId,
    imageTag: spec.imageTag,
    network: input.network,
    limits: input.limits,
    env: input.env,
    command: spec.command,
  });
  assertSafeSpec(containerSpec);

  const what = spec.command
    ? JSON.stringify(spec.command)
    : tr('el CMD de la imagen', 'the image CMD');
  log.info(
    tr(
      `Release: ${mask(what)} con ${spec.imageTag} (timeout ${spec.timeoutSeconds} s, CPU ${input.limits.cpus}, RAM ${input.limits.memoryMb} MB)`,
      `Release: ${mask(what)} with ${spec.imageTag} (timeout ${spec.timeoutSeconds} s, CPU ${input.limits.cpus}, RAM ${input.limits.memoryMb} MB)`,
    ),
  );

  const container = await docker.createContainer(containerSpec);
  let lines = 0;
  const emit = (line: string) => {
    lines++;
    if (lines <= RELEASE_MAX_LINES) log.line(`    ${mask(line)}`);
  };
  const stdout = new LineWriter(emit);
  const stderr = new LineWriter(emit);
  const started = Date.now();
  try {
    if (input.attachDb) {
      await ensureDbNetwork(docker, input.projectId, input.dbSubnetPool);
      await connectToDbNetwork(docker, input.projectId, name);
    }
    // Se engancha a la salida ANTES de arrancar: así no se pierde ninguna línea.
    const stream = (await container.attach({
      stream: true,
      stdout: true,
      stderr: true,
    })) as NodeJS.ReadableStream;
    const ended = new Promise<void>((resolve) => {
      stream.on('end', () => resolve());
      stream.on('close', () => resolve());
      stream.on('error', () => resolve());
    });
    docker.modem.demuxStream(stream, stdout, stderr);
    await container.start();

    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), spec.timeoutSeconds * 1000);
    });
    const outcome = await Promise.race([
      container.wait() as Promise<{ StatusCode: number }>,
      timedOut,
    ]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      await container.kill().catch(() => {});
    }
    // La salida termina de llegar justo después de que el proceso acabe (con un tope).
    await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 2000))]);
    stdout.flushRest();
    stderr.flushRest();
    if (lines > RELEASE_MAX_LINES) {
      log.info(
        tr(
          `(${lines - RELEASE_MAX_LINES} líneas más del release no se copian al log)`,
          `(${lines - RELEASE_MAX_LINES} more release lines are not copied to the log)`,
        ),
      );
    }
    const durationMs = Date.now() - started;
    if (outcome === 'timeout') return { status: 'timeout', exitCode: null, durationMs };
    return {
      status: outcome.StatusCode === 0 ? 'succeeded' : 'failed',
      exitCode: outcome.StatusCode,
      durationMs,
    };
  } finally {
    // Siempre se borra: no queda ningún proceso de release suelto ni sus variables en Docker.
    await removeOwnedContainer(docker, expected, 0).catch(() => {});
  }
}
