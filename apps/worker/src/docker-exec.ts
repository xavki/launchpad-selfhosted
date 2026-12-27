import { tr } from '@launchpad/shared';
import { randomBytes } from 'node:crypto';
import { Writable, type Duplex, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type Docker from 'dockerode';

// `docker exec` dentro de un contenedor de Launchpad (Fase 7: la BD gestionada). El worker administra la
// BD así, por el socket de Docker, sin necesitar ningún camino de red hasta ella:
// - stdin: los datos a restaurar o importar (en streaming, sin cargarlos en memoria);
// - stdout: a un fichero (pg_dump) o, si no se indica, se recoge (con tope) para leer el resultado;
// - stderr: se recoge con tope para el mensaje de error.
// Los argumentos van como lista (sin shell). Nunca se pasan secretos como argumento: van por stdin.
//
// Con stdin hay un problema comprobado: al cerrar stdin (fin de los datos), Docker corta también la salida
// del exec, y lo que el proceso escribe DESPUÉS se pierde (con Docker Desktop, `cat; echo fin` nunca
// devolvía «fin»). Por eso, con stdin, la orden escribe su salida en ficheros de /tmp (tmpfs) y el worker
// los lee al terminar con un segundo exec, sin stdin.

// La orden no terminó dentro de su plazo (con stdin, quizá no consumió la entrada). Nunca se queda colgada en
// silencio: quien llama recibe este error y decide (p. ej., no tocar la BD).
export class ExecTimeoutError extends Error {}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

const MAX_CAPTURE = 256 * 1024;
// Órdenes cortas (psql, rm, cat...). Las largas (pg_dump, pg_restore) indican el suyo.
const DEFAULT_TIMEOUT_MS = 60_000;

// Guarda como mucho `limit` bytes: un resultado corto o un mensaje de error. El resto se descarta.
function capture(limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    add(chunk: Buffer) {
      if (size < limit) chunks.push(chunk);
      size += chunk.length;
    },
    text: () => Buffer.concat(chunks).subarray(0, limit).toString('utf8'),
  };
}

// La salida de Docker llega mezclada: cada trozo lleva una cabecera de 8 bytes (canal y tamaño). Devuelve
// solo la salida normal; los errores van a `onStderr`.
async function* stdoutOf(stream: AsyncIterable<Buffer>, onStderr: (chunk: Buffer) => void) {
  let pending: Buffer = Buffer.alloc(0);
  for await (const chunk of stream) {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    while (pending.length >= 8) {
      const size = pending.readUInt32BE(4);
      if (pending.length < 8 + size) break;
      const payload = pending.subarray(8, 8 + size);
      const channel = pending[0];
      pending = pending.subarray(8 + size);
      if (channel === 2) onStderr(payload);
      else yield payload;
    }
  }
  if (pending.length > 0)
    throw new Error(
      tr('La salida de Docker se ha cortado a medias', 'The Docker output was cut off halfway'),
    );
}

// Exec SIN stdin. `pipeline` se encarga de lo que hacía falta para una copia de seguridad fiable: espera al
// disco (si va lento se deja de leer de Docker, sin acumular la salida en memoria), no termina hasta que el
// último byte está escrito y, si el destino falla (disco lleno), corta la lectura y lanza ese error.
async function execPlain(
  docker: Docker,
  container: string,
  cmd: string[],
  opts: { stdout?: Writable; timeoutMs?: number } = {},
): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const exec = await docker
    .getContainer(container)
    .exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const stream = (await exec.start({ hijack: true, stdin: false })) as Duplex;
  const out = capture(MAX_CAPTURE);
  const err = capture(MAX_CAPTURE);
  const target =
    opts.stdout ??
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        out.add(chunk);
        done();
      },
    });
  const signal = AbortSignal.timeout(timeoutMs);
  // Si se agota el plazo o falla el destino, se corta también la conexión: si no, la lectura seguiría
  // esperando un trozo que quizá no llegue nunca.
  signal.addEventListener('abort', () => stream.destroy(), { once: true });
  target.once('error', () => stream.destroy());
  try {
    await pipeline(stdoutOf(stream, err.add), target, { signal });
  } catch (error) {
    stream.destroy();
    if (signal.aborted) throw timeoutError(timeoutMs);
    // El motivo de verdad es el fallo del destino, no que después se cortara la lectura.
    throw target.errored ?? error;
  }
  return { code: await exitCode(exec, 5_000), stdout: out.text(), stderr: err.text() };
}

function timeoutError(timeoutMs: number, hint = ''): ExecTimeoutError {
  return new ExecTimeoutError(
    tr(
      `la orden no terminó en ${Math.round(timeoutMs / 1000)} s${hint}`,
      `the command did not finish within ${Math.round(timeoutMs / 1000)} s${hint}`,
    ),
  );
}

async function exitCode(exec: Docker.Exec, timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = await exec.inspect();
    // El daemon puede dar "Running: false" un instante antes de tener el ExitCode ya registrado (más
    // probable con el demonio bajo carga, como un runner de CI compartido). Tratar ese hueco como si el
    // proceso hubiera salido con código -1 confundiría "todavía no se sabe" con un fallo real: se sigue
    // esperando a que el ExitCode se asiente, dentro del mismo plazo.
    if (!info.Running && info.ExitCode !== null && info.ExitCode !== undefined)
      return info.ExitCode;
    if (Date.now() > deadline) {
      // Agotado el plazo sin ExitCode: no se inventa un código (-1 es un código de salida real y
      // confundiría "Docker no ha dicho nada" con "el proceso ha fallado"). Se dice explícitamente.
      throw new Error(
        info.Running
          ? tr(
              `Docker no ha informado del código de salida a tiempo (el proceso sigue en marcha tras ${timeoutMs} ms)`,
              `Docker did not report the exit code in time (the process is still running after ${timeoutMs} ms)`,
            )
          : tr(
              'Docker no ha informado del código de salida a tiempo (el proceso ha terminado pero el código no se ha asentado)',
              'Docker did not report the exit code in time (the process has finished but the code has not settled)',
            ),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

export async function execIn(
  docker: Docker,
  container: string,
  cmd: string[],
  opts: { stdin?: Readable; stdout?: Writable; timeoutMs?: number } = {},
): Promise<ExecResult> {
  try {
    if (!opts.stdin) return await execPlain(docker, container, cmd, opts);
    if (opts.stdout)
      throw new Error(
        tr(
          'execIn: stdin y stdout a la vez no están soportados',
          'execIn: stdin and stdout at the same time are not supported',
        ),
      );
    return await execWithInput(docker, container, cmd, opts.stdin, opts.timeoutMs);
  } finally {
    // También si Docker no llega a lanzar la orden: nadie más cerraría esos ficheros.
    opts.stdin?.destroy();
    opts.stdout?.destroy();
  }
}

async function execWithInput(
  docker: Docker,
  container: string,
  cmd: string[],
  input: Readable,
  // Restaurar una BD grande puede tardar: por defecto, hasta 6 horas (en total, con el envío).
  timeoutMs = 6 * 60 * 60 * 1000,
): Promise<ExecResult> {
  // La salida va a ficheros de /tmp (ver arriba). Los nombres son aleatorios (no los elige nadie).
  const id = randomBytes(8).toString('hex');
  const outFile = `/tmp/lp-exec-${id}.out`;
  const errFile = `/tmp/lp-exec-${id}.err`;
  const exec = await docker.getContainer(container).exec({
    // "$@" = la orden original, sin pasar por el shell: sus argumentos no se interpretan.
    Cmd: ['sh', '-c', `"$@" >${outFile} 2>${errFile}`, 'sh', ...cmd],
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
  });
  const stream = (await exec.start({ hijack: true, stdin: true })) as Duplex;
  stream.on('data', () => {});
  // Plazo TOTAL: envío de los datos y espera del código de salida. Si una orden deja de leer su stdin sin
  // terminar (o el daemon no devuelve el control), el envío se quedaría esperando un `drain` que no llega:
  // al agotarse el plazo se cortan el socket y la entrada y se lanza ExecTimeoutError.
  const deadline = Date.now() + timeoutMs;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stream.destroy();
      input.destroy();
      reject(
        timeoutError(
          timeoutMs,
          tr(' (¿no consumió su entrada?)', ' (did it not consume its input?)'),
        ),
      );
    }, timeoutMs);
  });
  try {
    // Una orden como `pg_restore --list` lee solo la cabecera y termina sin agotar la entrada: con un
    // fichero grande, seguir escribiendo en su stdin ya cerrado falla ("write EPIPE" en un socket; "write
    // EOF" en el stream del propio dockerode). No se trata como un fallo aquí: se deja de escribir y se
    // sigue solo con el código de salida y la salida ya capturados, que es lo que de verdad dice si la
    // orden fue bien. Si la entrada se cortó y la orden SÍ necesitaba el resto (una restauración real), la
    // propia orden termina con un código distinto de cero y un mensaje claro (p. ej. «unexpected end of
    // file»), que ya comprueban sus llamantes (`load()` en db-backup.ts) — así que no hay que adivinar aquí
    // si la orden ha terminado por eso o porque ya tenía lo que necesitaba. Detectado con un dump de varios
    // MB (uno pequeño cabía en una sola escritura antes de que el proceso remoto terminara).
    const isClosedPipeError = (error: unknown): boolean =>
      (error as NodeJS.ErrnoException)?.code === 'EPIPE' || /\bEOF\b/.test(String(error));
    const writing = new Promise<void>((resolve, reject) => {
      let doneWriting = false;
      // Si el proceso ya ha terminado (una orden como `pg_restore --list` lee la cabecera y sale), se deja de
      // enviar. No basta con esperar al EPIPE: en el Docker de Linux puede no llegar nunca, y el envío se
      // quedaba esperando un `drain` para siempre (CI de la 9d; reproducido en dind con el código de la Fase 7).
      const watcher = setInterval(() => {
        void exec
          .inspect()
          .then((info) => {
            if (!info.Running) stopWriting();
          })
          .catch(() => {});
      }, 500);
      const finish = () => {
        clearInterval(watcher);
        resolve();
      };
      const stopWriting = () => {
        if (doneWriting) return;
        doneWriting = true;
        input.destroy();
        finish();
      };
      input.on('data', (chunk: Buffer) => {
        if (doneWriting) return;
        try {
          // Contrapresión: si el socket no admite más, se pausa la lectura del origen.
          if (!stream.write(chunk)) {
            input.pause();
            stream.once('drain', () => input.resume());
          }
        } catch (error) {
          if (isClosedPipeError(error)) stopWriting();
          else reject(error);
        }
      });
      input.on('end', () => {
        if (doneWriting) return;
        doneWriting = true;
        stream.end();
        finish();
      });
      input.on('error', (error) => {
        if (doneWriting) return;
        doneWriting = true;
        clearInterval(watcher);
        stream.destroy();
        reject(error);
      });
      stream.on('error', (error) => {
        if (isClosedPipeError(error)) stopWriting();
        else reject(error);
      });
      // Conexión cerrada (la orden acabó, o Docker se reinició): no hay a quién escribir. Lo que ha pasado lo
      // dice el código de salida.
      stream.on('close', stopWriting);
    });
    await Promise.race([writing, expired]);
    const code = await Promise.race([
      exitCode(exec, Math.max(1000, deadline - Date.now())),
      expired,
    ]);
    const read = (file: string) =>
      execPlain(docker, container, ['head', '-c', String(MAX_CAPTURE), file]).then((r) => r.stdout);
    const stdout = await read(outFile);
    const stderr = await read(errFile);
    await execPlain(docker, container, ['rm', '-f', outFile, errFile]).catch(() => {});
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}
