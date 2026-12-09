import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import Docker from 'dockerode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execIn, ExecTimeoutError } from '../src/docker-exec';

// Fase 9d (fix del CI): una orden con stdin que NO consume su entrada ni termina no puede dejar al worker
// colgado en silencio. Con Docker real: el envío se queda sin `drain` (o la orden no sale) y, al agotarse
// el plazo, execIn corta el socket y la entrada y lanza ExecTimeoutError.

const docker = new Docker();
const name = `lp-test-exec-timeout-${randomUUID().slice(0, 8)}`;

beforeAll(async () => {
  const container = await docker.createContainer({
    name,
    Image: 'busybox:1.37',
    Cmd: ['sleep', '3600'],
    Labels: { 'launchpad.test': 'true' },
  });
  await container.start();
}, 120_000);

afterAll(async () => {
  await docker
    .getContainer(name)
    .remove({ force: true })
    .catch(() => {});
});

// Entrada sin fin: trozos de 64 KB mientras alguien los pida.
function endless(): Readable {
  const chunk = Buffer.alloc(64 * 1024, 120);
  return new Readable({
    read() {
      this.push(chunk);
    },
  });
}

describe('execIn con stdin: plazo total', () => {
  it('una orden que no lee su stdin ni termina falla con ExecTimeoutError al agotar el plazo', async () => {
    const started = Date.now();
    const run = execIn(docker, name, ['sleep', '600'], { stdin: endless(), timeoutMs: 3000 });
    await expect(run).rejects.toBeInstanceOf(ExecTimeoutError);
    await expect(run).rejects.toThrow(/no terminó en 3 s/);
    // Bastante antes que el plazo del test: no se ha quedado esperando.
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it('una orden normal con stdin sigue funcionando dentro de su plazo', async () => {
    const result = await execIn(docker, name, ['wc', '-c'], {
      stdin: Readable.from([Buffer.from('hola\n')]),
      timeoutMs: 20_000,
    });
    expect(result.code).toBe(0);
    expect(result.stdout.trim()).toBe('5');
  }, 30_000);
});
