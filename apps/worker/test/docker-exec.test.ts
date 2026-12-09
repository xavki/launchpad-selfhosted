import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type Docker from 'dockerode';
import { execIn } from '../src/docker-exec';

// El resto de tests de este paquete usan Docker real ): aquí no, porque
// esta prueba reproduce una carrera del DEMONIO de Docker que no se puede provocar a voluntad con un
// contenedor real (ver "causa" en el commit): `exec.inspect()` puede devolver `Running: false` un instante
// antes de que `ExitCode` quede registrado, más probable con el demonio bajo carga (un runner de CI
// compartido). Se simula esa secuencia exacta con un `exec.inspect()` falso.
function fakeExec(inspectSequence: ReadonlyArray<{ Running: boolean; ExitCode: number | null }>) {
  let calls = 0;
  return {
    start: async () => {
      const stream = new EventEmitter() as EventEmitter & {
        write: () => boolean;
        end: () => void;
        destroy: () => void;
      };
      stream.write = () => true;
      stream.end = () => {};
      stream.destroy = () => {};
      // Con un microtask, 'end' saldría antes de que execPlain llegara a escuchar (la propia función
      // start es async y ya se resuelve mediante microtasks): con un macrotask, se espera a que el resto
      // de la configuración síncrona (los listeners) termine primero.
      setTimeout(() => stream.emit('end'), 0);
      return stream;
    },
    inspect: async () => {
      const step = inspectSequence[Math.min(calls, inspectSequence.length - 1)]!;
      calls++;
      return step;
    },
  };
}

function fakeDocker(inspectSequence: ReadonlyArray<{ Running: boolean; ExitCode: number | null }>) {
  return {
    getContainer: () => ({ exec: async () => fakeExec(inspectSequence) }),
  } as unknown as Docker;
}

describe('exitCode (carrera del demonio: Running:false antes de que ExitCode se asiente)', () => {
  it('sigue esperando y devuelve el código real en vez de -1', async () => {
    const docker = fakeDocker([
      { Running: false, ExitCode: null },
      { Running: false, ExitCode: null },
      { Running: false, ExitCode: 0 },
    ]);
    const result = await execIn(docker, 'c', ['true']);
    expect(result.code).toBe(0);
  });

  it('si el ExitCode nunca se asienta, al agotar el plazo lo dice explícitamente (no inventa un código)', async () => {
    // Sin stdin, execIn delega en execPlain, con su plazo fijo de 5 s (no en opts.timeoutMs). -1 es un
    // código de salida real (y el único con el que psql suele morir por señal): devolverlo también para
    // "Docker no ha dicho nada todavía" confundiría ambos casos, así que el plazo agotado lanza en vez de
    // devolver un código.
    const docker = fakeDocker([{ Running: false, ExitCode: null }]);
    await expect(execIn(docker, 'c', ['true'])).rejects.toThrow(
      /no ha informado del código de salida/,
    );
  }, 10_000);
});
