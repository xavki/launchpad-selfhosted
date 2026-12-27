import { tr } from '@launchpad/shared';
import type Docker from 'dockerode';
import type { HealthCheckKind } from '@launchpad/shared';
import { buildProbeSpec, assertSafeSpec } from './container-spec';
import { probeContainerName, removeOwnedContainer } from './docker-resources';

// Espera a que una versión recién arrancada esté lista. Se comprueba SIEMPRE además que el contenedor
// sigue en marcha y que no se ha reiniciado: la política de reinicio podría ocultar un proceso que
// se cae y vuelve a arrancar en bucle.

export class NotReadyError extends Error {}

export interface WaitOptions {
  docker: Docker;
  containerName: string;
  kind: HealthCheckKind;
  timeoutMs: number;
  livenessMs: number;
  probe?: {
    image: string;
    projectId: string;
    deploymentId: string;
    network: string;
    target: string;
  };
  pollMs?: number;
  log: (message: string) => void;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function assertAlive(docker: Docker, name: string) {
  const info = await docker.getContainer(name).inspect();
  if (info.RestartCount > 0) {
    throw new NotReadyError(
      tr(
        `El contenedor se reinició ${info.RestartCount} vez/veces mientras arrancaba`,
        `The container restarted ${info.RestartCount} time(s) while starting`,
      ),
    );
  }
  if (!info.State.Running) {
    throw new NotReadyError(
      tr(
        `El contenedor se detuvo al arrancar (código de salida ${info.State.ExitCode})`,
        `The container stopped while starting (exit code ${info.State.ExitCode})`,
      ),
    );
  }
  return info;
}

export async function waitUntilReady(options: WaitOptions): Promise<void> {
  const { docker, containerName, kind, timeoutMs, log } = options;
  const poll = options.pollMs ?? 500;
  const deadline = Date.now() + timeoutMs;

  if (kind === 'liveness') {
    // Solo SUPERVIVENCIA: no demuestra que la app atienda peticiones.
    log(
      tr(
        `Comprobación de supervivencia: ${Math.round(options.livenessMs / 1000)} s vivo sin reinicios (NO comprueba disponibilidad HTTP)`,
        `Survival check: ${Math.round(options.livenessMs / 1000)} s alive without restarts (does NOT check HTTP availability)`,
      ),
    );
    const until = Date.now() + options.livenessMs;
    while (Date.now() < until) {
      await assertAlive(docker, containerName);
      await sleep(poll);
    }
    await assertAlive(docker, containerName);
    return;
  }

  if (kind === 'http-probe') {
    if (!options.probe)
      throw new Error(
        tr('Falta la configuración de la sonda HTTP', 'The HTTP probe configuration is missing'),
      );
    log(
      tr(
        `Comprobación de disponibilidad: petición HTTP a ${options.probe.target} desde la red del proyecto`,
        `Readiness check: HTTP request to ${options.probe.target} from the project's network`,
      ),
    );
    while (Date.now() < deadline) {
      await assertAlive(docker, containerName);
      if (await runProbe(docker, options.probe, PROBE_TIMEOUT_MS)) return;
      await sleep(poll);
    }
    throw new NotReadyError(
      tr(
        `La app no respondió por HTTP en ${Math.round(timeoutMs / 1000)} s`,
        `The app did not answer over HTTP within ${Math.round(timeoutMs / 1000)} s`,
      ),
    );
  }

  // generated / image: el HEALTHCHECK de Docker decide.
  log(
    kind === 'generated'
      ? tr(
          'Comprobación de disponibilidad: HEALTHCHECK HTTP de Launchpad',
          "Readiness check: Launchpad's HTTP HEALTHCHECK",
        )
      : tr(
          'Comprobación de disponibilidad: HEALTHCHECK definido en el Dockerfile del repo',
          "Readiness check: HEALTHCHECK defined in the repo's Dockerfile",
        ),
  );
  while (Date.now() < deadline) {
    const info = await assertAlive(docker, containerName);
    const health = info.State.Health;
    if (health?.Status === 'healthy') return;
    if (health?.Status === 'unhealthy') {
      // Sin recortar: puede llevar secretos de la app, y quien lo muestra los oculta ANTES de cortarlo.
      const last = health.Log?.at(-1)?.Output?.trim();
      throw new NotReadyError(
        tr(
          `El healthcheck falló${last ? `: ${last}` : ''}`,
          `The healthcheck failed${last ? `: ${last}` : ''}`,
        ),
      );
    }
    await sleep(poll);
  }
  throw new NotReadyError(
    tr(
      `El healthcheck no pasó en ${Math.round(timeoutMs / 1000)} s`,
      `The healthcheck did not pass within ${Math.round(timeoutMs / 1000)} s`,
    ),
  );
}

const PROBE_TIMEOUT_MS = 8000;

// Un intento de la sonda: contenedor efímero que hace una petición HTTP. true si hubo respuesta HTTP
// (cualquier código: lo que se comprueba es que el servidor contesta). Con plazo: una respuesta que no termina
// nunca (un flujo de eventos en la portada) dejaría el deploy, y la cola entera, esperando para siempre.
async function runProbe(
  docker: Docker,
  probe: NonNullable<WaitOptions['probe']>,
  timeoutMs: number,
): Promise<boolean> {
  const expected = {
    name: probeContainerName(probe.deploymentId),
    role: 'probe' as const,
    projectId: probe.projectId,
    deploymentId: probe.deploymentId,
  };
  await removeOwnedContainer(docker, expected, 0);
  const spec = buildProbeSpec(probe);
  assertSafeSpec(spec);
  const container = await docker.createContainer(spec);
  try {
    await container.start();
    await Promise.race([container.wait(), sleep(timeoutMs)]);
    const output = (await container.logs({ stdout: true, stderr: true })).toString('utf8');
    return /HTTP\/\d(?:\.\d)? \d{3}/.test(output);
  } finally {
    await removeOwnedContainer(docker, expected, 0).catch(() => {});
  }
}

// Últimas líneas del log de un contenedor (para explicar por qué no arrancó). Docker multiplexa
// stdout/stderr con una cabecera de 8 bytes por bloque cuando no hay TTY.
export async function containerLogTail(
  docker: Docker,
  name: string,
  lines = 30,
): Promise<string[]> {
  try {
    const buffer = await docker
      .getContainer(name)
      .logs({ stdout: true, stderr: true, tail: lines });
    return demux(buffer)
      .split('\n')
      .filter((line) => line.trim() !== '');
  } catch {
    return [];
  }
}

export function demux(buffer: Buffer): string {
  // Cabecera: [stream (0-2), 0, 0, 0, tamaño (4 bytes)]. Si no la hay, el texto viene sin multiplexar.
  const isHeader = (at: number) =>
    at + 8 <= buffer.length &&
    buffer[at]! <= 2 &&
    buffer[at + 1] === 0 &&
    buffer[at + 2] === 0 &&
    buffer[at + 3] === 0;
  if (!isHeader(0)) return buffer.toString('utf8');
  let out = '';
  let offset = 0;
  while (isHeader(offset)) {
    const size = buffer.readUInt32BE(offset + 4);
    out += buffer.subarray(offset + 8, offset + 8 + size).toString('utf8');
    offset += 8 + size;
  }
  return out;
}
