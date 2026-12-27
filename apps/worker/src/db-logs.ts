import { tr } from '@launchpad/shared';
import { PassThrough } from 'node:stream';
import type Docker from 'dockerode';
import type { Redis } from 'ioredis';
import { type Db } from '@launchpad/db';
import {
  APP_LOG_MAX_LINES_PER_SECOND,
  APP_LOG_STREAM_MAXLEN,
  APP_LOG_TAIL_LINES,
  APP_LOG_TTL_SECONDS,
  databaseUrl,
  dbLogStreamKey,
  DB_LOG_INTEREST_PATTERN,
  createMasker,
  managedDbContainerName,
  type Masker,
} from '@launchpad/shared';
import type { Keyring } from '@launchpad/shared/crypto';
import { LineLimiter, splitTimestamp } from './app-logs';
import { assertOwned } from './docker-resources';
import { stripControl, truncate } from './log-sink';
import { appPassword, loadManagedDb } from './managed-db';

// Logs de la BD gestionada en vivo (cierre de la Fase 7), reutilizando el visor, los frenos y el
// ocultador de la Fase 6 (ver app-logs.ts): misma clave de interés que caduca, mismo LineLimiter, mismo
// stripControl/truncate y el mismo createMasker, pero ocultando la contraseña del rol de la app (y la URL
// completa) en lugar de las variables de la app.
//
// La contraseña puede rotar mientras el visor está abierto: si cambia, el seguidor se reinicia con el
// ocultador nuevo (si no, la contraseña nueva saldría sin ocultar en cualquier línea que la mencione, por
// ejemplo un error de autenticación).

export interface DbLogDeps {
  db: Db;
  docker: Docker;
  redis: Redis;
  keys: Keyring | null;
  log?: (message: string) => void;
  maxLinesPerSecond?: number;
}

interface Follower {
  projectId: string;
  passwordEnc: string;
  stop: () => void;
}

export class DbLogManager {
  private readonly followers = new Map<string, Follower>();
  private readonly lastSeen = new Map<string, string>();

  constructor(private readonly deps: DbLogDeps) {}

  get active(): string[] {
    return [...this.followers.keys()];
  }

  async tick(): Promise<void> {
    const wanted = new Set<string>();
    let cursor = '0';
    do {
      const [next, keys] = await this.deps.redis.scan(
        cursor,
        'MATCH',
        DB_LOG_INTEREST_PATTERN,
        'COUNT',
        100,
      );
      cursor = next;
      for (const key of keys) wanted.add(key.slice(DB_LOG_INTEREST_PATTERN.length - 1));
    } while (cursor !== '0');

    for (const [id, follower] of this.followers) {
      if (!wanted.has(id)) {
        follower.stop();
        this.followers.delete(id);
      }
    }
    for (const id of wanted) {
      const current = this.followers.get(id);
      if (current) {
        // ¿Ha rotado la contraseña mientras se seguía? El ocultador se construyó con la antigua.
        const row = await loadManagedDb(this.deps.db, id).catch(() => null);
        if (row && row.appPasswordEnc !== current.passwordEnc) {
          current.stop();
          this.followers.delete(id);
        }
      }
      if (!this.followers.has(id)) await this.start(id).catch(() => {});
    }
  }

  stopAll(): void {
    for (const follower of this.followers.values()) follower.stop();
    this.followers.clear();
  }

  private async start(projectId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/.test(projectId)) return;
    const row = await loadManagedDb(this.deps.db, projectId);
    if (!row || row.status !== 'ready') return;
    const name = managedDbContainerName(projectId);
    const container = this.deps.docker.getContainer(name);
    const info = await container.inspect();
    assertOwned({ name: info.Name, labels: info.Config.Labels }, { name, role: 'db', projectId });
    if (!info.State.Running) return;

    const key = dbLogStreamKey(projectId);
    let mask: Masker;
    try {
      const password = appPassword(this.deps.keys, row);
      const url = databaseUrl(projectId, password);
      mask = createMasker([
        { name: row.envName, value: url },
        { name: `${row.envName}_PASSWORD`, value: password },
      ]);
    } catch {
      await this.write(
        key,
        tr(
          '[No se pueden mostrar los logs: no se pudo descifrar la contraseña de la base de datos]',
          '[Logs cannot be shown: the database password could not be decrypted]',
        ),
      );
      return;
    }

    const stream = (await container.logs({
      follow: true,
      stdout: true,
      stderr: true,
      tail: APP_LOG_TAIL_LINES,
      timestamps: true,
    })) as unknown as NodeJS.ReadableStream & { destroy: () => void };
    const limiter = new LineLimiter(this.deps.maxLinesPerSecond ?? APP_LOG_MAX_LINES_PER_SECOND);
    const out = new PassThrough();
    const err = new PassThrough();
    this.deps.docker.modem.demuxStream(stream, out, err);
    for (const part of [out, err]) {
      let pending = '';
      part.setEncoding('utf8');
      part.on('data', (chunk: string) => {
        pending += chunk;
        const lines = pending.split(/\r\n|\n|\r/);
        pending = lines.pop() ?? '';
        for (const stamped of lines) {
          const { key: seen, text: raw } = splitTimestamp(stamped);
          if (seen) {
            const last = this.lastSeen.get(projectId);
            if (last && seen <= last) continue;
            this.lastSeen.set(projectId, seen);
          }
          for (const line of limiter.accept(truncate(mask(stripControl(raw))))) {
            void this.write(key, line);
          }
        }
      });
    }
    const follower: Follower = {
      projectId,
      passwordEnc: row.appPasswordEnc,
      stop: () => {
        stream.destroy();
        out.destroy();
        err.destroy();
      },
    };
    stream.on('end', () => this.forget(follower));
    stream.on('error', () => this.forget(follower));
    this.followers.set(projectId, follower);
  }

  private forget(follower: Follower): void {
    if (this.followers.get(follower.projectId) === follower) {
      this.followers.delete(follower.projectId);
    }
  }

  private async write(key: string, line: string): Promise<void> {
    await this.deps.redis
      .multi()
      .xadd(key, 'MAXLEN', '~', APP_LOG_STREAM_MAXLEN, '*', 'line', line)
      .expire(key, APP_LOG_TTL_SECONDS)
      .exec()
      .catch(() => {});
  }
}
