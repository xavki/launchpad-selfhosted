import { PassThrough } from 'node:stream';
import type Docker from 'dockerode';
import { eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { serviceLogOptIn, type Db } from '@launchpad/db';
import {
  APP_LOG_MAX_LINES_PER_SECOND,
  APP_LOG_STREAM_MAXLEN,
  CONTAINER_NAME_REGEX,
  logsRequireOptIn,
  SERVICE_LOG_INTEREST_PATTERN,
  SERVICE_LOG_TAIL_LINES,
  SERVICE_LOG_TTL_SECONDS,
  serviceLogStreamKey,
} from '@launchpad/shared';
import { LineLimiter, splitTimestamp } from './app-logs';
import { stripControl, truncate } from './log-sink';
import { classify } from './services';

// Logs de contenedores AJENOS o de la PLATAFORMA (Fase 6b). Desactivados por defecto.
//
// - Solo se siguen si hay una activación en la BD (service_log_optin) para ese nombre: el worker lo
//   comprueba él mismo, aunque la API ya lo haya hecho (una clave de interés en Redis no basta).
// - Las apps de Launchpad no se siguen aquí: sus logs, ocultados, están en la página del proyecto. Si es o
//   no una app de Launchpad se decide por etiquetas + nombre exacto, NUNCA por PLATFORM_CONTAINERS.
// - Sin ocultación (Launchpad no conoce sus secretos: el panel lo avisa), pero con los mismos frenos que en
//   la Fase 6: sin códigos de control, líneas truncadas, como mucho N líneas por segundo. Stream corto
//   (10 min) y nunca se guarda en Postgres.

export interface ServiceLogDeps {
  db: Db;
  docker: Docker;
  redis: Redis;
  platformPatterns: readonly string[];
  maxLinesPerSecond?: number;
}

interface Follower {
  name: string;
  stop: () => void;
}

export class ServiceLogManager {
  private readonly followers = new Map<string, Follower>();
  private readonly lastSeen = new Map<string, string>();

  constructor(private readonly deps: ServiceLogDeps) {}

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
        SERVICE_LOG_INTEREST_PATTERN,
        'COUNT',
        100,
      );
      cursor = next;
      for (const key of keys) wanted.add(key.slice(SERVICE_LOG_INTEREST_PATTERN.length - 1));
    } while (cursor !== '0');

    for (const [name, follower] of this.followers) {
      // Ya nadie mira, o se desactivaron sus logs mientras se seguían.
      if (!wanted.has(name) || !(await this.optedIn(name))) {
        follower.stop();
        this.followers.delete(name);
      }
    }
    for (const name of wanted) {
      if (!this.followers.has(name)) await this.start(name).catch(() => {});
    }
  }

  stopAll(): void {
    for (const follower of this.followers.values()) follower.stop();
    this.followers.clear();
  }

  private async optedIn(name: string): Promise<boolean> {
    const [row] = await this.deps.db
      .select({ name: serviceLogOptIn.containerName })
      .from(serviceLogOptIn)
      .where(eq(serviceLogOptIn.containerName, name));
    return row !== undefined;
  }

  private async start(name: string): Promise<void> {
    if (!CONTAINER_NAME_REGEX.test(name)) return;
    // Búsqueda por nombre EXACTO en la lista (el filtro `name` de Docker es por subcadena).
    const list = await this.deps.docker.listContainers({ all: true, filters: { name: [name] } });
    const found = list.find((c) => (c.Names ?? []).some((n) => n.replace(/^\//, '') === name));
    if (!found || found.State !== 'running') return;
    const group = classify(name, found.Labels ?? {}, this.deps.platformPatterns);
    if (!logsRequireOptIn(group)) return; // app de Launchpad: sus logs van por la página del proyecto
    if (!(await this.optedIn(name))) return;

    const key = serviceLogStreamKey(name);
    const container = this.deps.docker.getContainer(found.Id);
    const stream = (await container.logs({
      follow: true,
      stdout: true,
      stderr: true,
      tail: SERVICE_LOG_TAIL_LINES,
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
          const { key: seen, text } = splitTimestamp(stamped);
          if (seen) {
            const last = this.lastSeen.get(name);
            if (last && seen <= last) continue;
            this.lastSeen.set(name, seen);
          }
          for (const line of limiter.accept(truncate(stripControl(text)))) {
            void this.write(key, line);
          }
        }
      });
    }
    const follower: Follower = {
      name,
      stop: () => {
        stream.destroy();
        out.destroy();
        err.destroy();
      },
    };
    const forget = () => {
      if (this.followers.get(name) === follower) this.followers.delete(name);
    };
    stream.on('end', forget);
    stream.on('error', forget);
    this.followers.set(name, follower);
  }

  private async write(key: string, line: string): Promise<void> {
    await this.deps.redis
      .multi()
      .xadd(key, 'MAXLEN', '~', APP_LOG_STREAM_MAXLEN, '*', 'line', line)
      .expire(key, SERVICE_LOG_TTL_SECONDS)
      .exec()
      .catch(() => {});
  }
}
