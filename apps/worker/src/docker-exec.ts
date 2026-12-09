import { randomBytes } from 'node:crypto';
import { PassThrough, type Readable, type Writable } from 'node:stream';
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

// La orden (con stdin) no terminó dentro de su plazo: no consumió la entrada o no salió. Nunca se queda
// colgada en silencio: quien llama recibe este error y decide (p. ej., no tocar la BD).
export class ExecTimeoutError extends Error {}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

const MAX_CAPTURE = 256 * 1024;

function capture(stream: PassThrough, limit: number): () => string {
  const chunks: Buffer[] = [];
  let size = 0;
  stream.on('data', (chunk: Buffer) => {
    if (size >= limit) return;
    chunks.push(chunk);
    size += chunk.length;
  });
  return () => Buffer.concat(chunks).toString('utf8').slice(0, limit);
}

type HijackedStream = NodeJS.ReadWriteStream & { end: () => void; destroy: () => void };

// Exec SIN stdin: la salida llega entera por el stream (stdout a `stdout` si se indica).
async function execPlain(
  docker: Docker,
  container: string,
  cmd: string[],
  stdoutTarget?: Writable,
): Promise<ExecResult> {
  const exec = await docker
    .getContainer(container)
    .exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const stream = (await exec.start({ hijack: true, stdin: false })) as HijackedStream;
  const out = new PassThrough();
  const err = new PassThrough();
  const stderr = capture(err, MAX_CAPTURE);
  const stdout = stdoutTarget ? () => '' : capture(out, MAX_CAPTURE);
  if (stdoutTarget) out.pipe(stdoutTarget, { end: false });
  // Demultiplexado propio (cabecera de 8 bytes: canal + tamaño) dentro del evento 'data'.
  let pending: Buffer = Buffer.alloc(0);
  stream.on('data', (chunk: Buffer) => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    while (pending.length >= 8) {
      const size = pending.readUInt32BE(4);
      if (pending.length < 8 + size) break;
      const payload = pending.subarray(8, 8 + size);
      (pending[0] === 2 ? err : out).write(payload);
      pending = pending.subarray(8 + size);
    }
  });
  await new Promise<void>((resolve, reject) => {
    stream.on('end', resolve);
    stream.on('close', resolve);
    stream.on('error', reject);
  });
  out.end();
  err.end();
  // `out` está en modo "pipe" hacia `stdoutTarget`: lo que se ha escrito en `out` todavía puede no haberse
  // entregado a `stdoutTarget` (por ejemplo, si el disco va más lento que la salida). Desenlazarlo justo
  // después de `end()` cortaba la tubería antes de entregar lo último: con una salida de varios MB, el
  // fichero quedaba truncado sin ningún error (`pg_restore --list` no lo nota, porque solo lee la cabecera;
  // una restauración real sí, con "end of file" o un pg_dump incompleto). Se espera a que `out` termine de
  // vaciarse hacia `stdoutTarget` (su propio 'end', que solo llega cuando el destino ha consumido todo).
  if (stdoutTarget) {
    await new Promise<void>((resolve) => out.once('end', resolve));
    out.unpipe(stdoutTarget);
  }
  return { code: await exitCode(exec, 5_000), stdout: stdout(), stderr: stderr() };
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
          ? `Docker no ha informado del código de salida a tiempo (el proceso sigue en marcha tras ${timeoutMs} ms)`
          : 'Docker no ha informado del código de salida a tiempo (el proceso ha terminado pero el código no se ha asentado)',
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
  if (!opts.stdin) return execPlain(docker, container, cmd, opts.stdout);
  if (opts.stdout) throw new Error('execIn: stdin y stdout a la vez no están soportados');

  // Con stdin: la salida a ficheros de /tmp (ver arriba). Los nombres son aleatorios (no los elige nadie).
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
  const stream = (await exec.start({ hijack: true, stdin: true })) as HijackedStream;
  stream.on('data', () => {});
  const input = opts.stdin;
  // Plazo TOTAL: envío de los datos y espera del código de salida. Si una orden deja de leer su stdin sin
  // terminar (o el daemon no devuelve el control), el envío se quedaría esperando un `drain` que no llega:
  // al agotarse el plazo se cortan el socket y la entrada y se lanza ExecTimeoutError.
  const timeoutMs = opts.timeoutMs ?? 6 * 60 * 60 * 1000;
  const deadline = Date.now() + timeoutMs;
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stream.destroy();
      input.destroy();
      reject(
        new ExecTimeoutError(
          `la orden no terminó en ${Math.round(timeoutMs / 1000)} s (¿no consumió su entrada?)`,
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
    });
    await Promise.race([writing, expired]);
    // Restaurar una BD grande puede tardar: por defecto, hasta 6 horas (en total, con el envío).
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
