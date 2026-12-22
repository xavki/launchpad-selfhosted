import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import Docker from 'dockerode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execIn, ExecTimeoutError } from '../src/docker-exec';

// Órdenes SIN stdin, con Docker real. Es el camino de las copias de seguridad (pg_dump a un fichero): si el
// destino falla, va lento o la orden no termina, el worker ni se cae, ni acumula la salida en memoria, ni se
// queda esperando para siempre.

const docker = new Docker();
const name = `lp-test-exec-stdout-${randomUUID().slice(0, 8)}`;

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

const MB = 1024 * 1024;

describe('execIn con la salida a un destino', () => {
  it('si el destino falla a mitad (disco lleno), rechaza con ese error', async () => {
    let received = 0;
    const full = new Writable({
      write(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        done(
          received > MB
            ? Object.assign(new Error('ENOSPC: disco lleno'), { code: 'ENOSPC' })
            : null,
        );
      },
    });
    full.on('error', () => {});
    const run = execIn(docker, name, ['head', '-c', String(20 * MB), '/dev/zero'], {
      stdout: full,
    });
    await expect(run).rejects.toThrow(/ENOSPC/);
  }, 15_000);

  it('con un destino lento no acumula la salida: la orden espera', async () => {
    // El destino acepta el primer trozo y no pide más hasta que se le deja. La orden apunta cada MB que
    // consigue escribir: sin contrapresión llegaría a los 200 aunque nadie los hubiera guardado.
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => (unblock = resolve));
    let received = 0;
    const slow = new Writable({
      write(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        void blocked.then(() => done());
      },
    });
    const run = execIn(
      docker,
      name,
      [
        'sh',
        '-c',
        'for i in $(seq 1 200); do head -c 1048576 /dev/zero; echo $i > /tmp/escritos; done',
      ],
      { stdout: slow },
    );
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const written = Number((await execIn(docker, name, ['cat', '/tmp/escritos'])).stdout || '0');
    unblock();
    expect((await run).code).toBe(0);
    expect(received).toBe(200 * MB);
    expect(written).toBeLessThan(50);
  }, 60_000);

  it('una orden que no termina falla con ExecTimeoutError al agotar su plazo', async () => {
    const run = execIn(docker, name, ['sleep', '600'], { timeoutMs: 2000 });
    await expect(run).rejects.toBeInstanceOf(ExecTimeoutError);
  }, 15_000);
});
