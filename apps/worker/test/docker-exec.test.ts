import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type Docker from 'dockerode';
import { execIn } from '../src/docker-exec';

// El resto de tests de este paquete usan Docker real. Aquí no, porque esta prueba reproduce una carrera del
// DEMONIO de Docker que no se puede provocar a voluntad: `exec.inspect()` puede devolver `Running: false` un instante
// antes de que `ExitCode` quede registrado, más probable con el demonio bajo carga (un runner de CI
// compartido). Se simula esa secuencia exacta con un `exec.inspect()` falso.
function fakeExec(inspectSequence: ReadonlyArray<{ Running: boolean; ExitCode: number | null }>) {
  let calls = 0;
  return {
    start: async () => {
      // Salida vacía que termina enseguida.
      const stream = new PassThrough();
      stream.end();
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

it('si Docker no llega a lanzar la orden, los ficheros que se le pasaron se cierran', async () => {
  const docker = {
    getContainer: () => ({ exec: () => Promise.reject(new Error('socket hang up')) }),
  } as unknown as Docker;
  const [stdin, stdout] = [new PassThrough(), new PassThrough()];
  await expect(execIn(docker, 'c', ['cat'], { stdin })).rejects.toThrow(/socket hang up/);
  await expect(execIn(docker, 'c', ['cat'], { stdout })).rejects.toThrow(/socket hang up/);
  expect([stdin.destroyed, stdout.destroyed]).toEqual([true, true]);
});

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
    // El código de salida se espera 5 s como mucho desde que termina la salida. -1 es un
    // código de salida real (y el único con el que psql suele morir por señal): devolverlo también para
    // "Docker no ha dicho nada todavía" confundiría ambos casos, así que el plazo agotado lanza en vez de
    // devolver un código.
    const docker = fakeDocker([{ Running: false, ExitCode: null }]);
    await expect(execIn(docker, 'c', ['true'])).rejects.toThrow(
      /no ha informado del código de salida/,
    );
  }, 10_000);
});
