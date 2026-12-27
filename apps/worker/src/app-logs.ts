import { tr } from '@launchpad/shared';
import { PassThrough } from 'node:stream';
import type Docker from 'dockerode';
import { and, eq } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { deployment, type Db } from '@launchpad/db';
import {
  appLogStreamKey,
  APP_LOG_INTEREST_PATTERN,
  APP_LOG_MAX_LINES_PER_SECOND,
  APP_LOG_STREAM_MAXLEN,
  APP_LOG_TAIL_LINES,
  APP_LOG_TTL_SECONDS,
  createMasker,
  type Masker,
  type SecretValue,
} from '@launchpad/shared';
import type { Keyring } from '@launchpad/shared/crypto';
import { appContainerName, assertOwned } from './docker-resources';
import { loadProjectEnv } from './env-vars';
import { stripControl, truncate } from './log-sink';

// Logs de la app en vivo (Fase 6), solo mientras alguien los mira.
//
// La API crea una clave de interés que caduca (app-logs:want:<deployId>) y la renueva mientras el visor
// sigue abierto. Cada pocos segundos el worker mira qué claves hay: empieza a seguir (`logs --follow`,
// con las últimas líneas) los contenedores que alguien mira y deja de seguir los que ya no.
//
// Cada línea: sin códigos de control → valores de las variables del proyecto ocultos → truncada. Y con
// freno de volumen: como mucho APP_LOG_MAX_LINES_PER_SECOND líneas por segundo; las que sobran se cuentan
// y se avisa ("[N líneas omitidas…]"). El stream de Redis tiene tope y caduca: una app muy habladora no
// puede llenar Redis.

export interface AppLogDeps {
  db: Db;
  docker: Docker;
  redis: Redis;
  keys: Keyring | null;
  log?: (message: string) => void;
  maxLinesPerSecond?: number;
}

interface Follower {
  deploymentId: string;
  stop: () => void;
}

// Freno de volumen: líneas por segundo, con aviso de las omitidas al empezar el segundo siguiente.
export class LineLimiter {
  private second = 0;
  private count = 0;
  private dropped = 0;

  constructor(private readonly max: number) {}

  // Devuelve las líneas a escribir (la propia línea, un aviso de omitidas, o nada).
  accept(line: string, now = Date.now()): string[] {
    const second = Math.floor(now / 1000);
    const out: string[] = [];
    if (second !== this.second) {
      if (this.dropped > 0) {
        out.push(
          tr(
            `[${this.dropped} líneas omitidas: la app escribió más de ${this.max} por segundo]`,
            `[${this.dropped} lines omitted: the app wrote more than ${this.max} per second]`,
          ),
        );
      }
      this.second = second;
      this.count = 0;
      this.dropped = 0;
    }
    if (this.count < this.max) {
      this.count++;
      out.push(line);
    } else {
      this.dropped++;
    }
    return out;
  }
}

export class AppLogManager {
  private readonly followers = new Map<string, Follower>();
  // Marca de tiempo (de Docker) de la última línea escrita por deploy: al volver a seguir un contenedor
  // (reconexión, reinicio), Docker repite las últimas líneas y así no se duplican en el stream.
  private readonly lastSeen = new Map<string, string>();

  constructor(private readonly deps: AppLogDeps) {}

  get active(): string[] {
    return [...this.followers.keys()];
  }

  // Una vuelta: empezar los que alguien mira, parar los que ya no.
  async tick(): Promise<void> {
    const wanted = new Set<string>();
    let cursor = '0';
    do {
      const [next, keys] = await this.deps.redis.scan(
        cursor,
        'MATCH',
        APP_LOG_INTEREST_PATTERN,
        'COUNT',
        100,
      );
      cursor = next;
      for (const key of keys) wanted.add(key.slice(APP_LOG_INTEREST_PATTERN.length - 1));
    } while (cursor !== '0');

    for (const [id, follower] of this.followers) {
      if (!wanted.has(id)) {
        follower.stop();
        this.followers.delete(id);
      }
    }
    for (const id of wanted) {
      if (!this.followers.has(id)) await this.start(id).catch(() => {});
    }
  }

  stopAll(): void {
    for (const follower of this.followers.values()) follower.stop();
    this.followers.clear();
  }

  private async start(deploymentId: string): Promise<void> {
    if (!/^[0-9a-f-]{36}$/.test(deploymentId)) return;
    const [dep] = await this.deps.db
      .select({ projectId: deployment.projectId })
      .from(deployment)
      .where(and(eq(deployment.id, deploymentId), eq(deployment.status, 'running')));
    if (!dep) return;
    const name = appContainerName(deploymentId);
    const container = this.deps.docker.getContainer(name);
    const info = await container.inspect();
    assertOwned(
      { name: info.Name, labels: info.Config.Labels },
      { name, role: 'app', projectId: dep.projectId, deploymentId },
    );
    // Parado (caído o reiniciándose): no hay nada que seguir. La próxima vuelta lo reintenta.
    if (!info.State.Running) return;

    const key = appLogStreamKey(deploymentId);
    let mask: Masker;
    try {
      const env = await loadProjectEnv(this.deps.db, this.deps.keys, dep.projectId);
      // Los valores ACTUALES del proyecto y, además, los que tiene de verdad este contenedor: si se cambió
      // o borró una variable sin pulsar «Aplicar», la app sigue usando (e imprimiendo) el valor antiguo.
      const injected = await injectedEnv(this.deps.docker, info);
      mask = createMasker([...injected, ...env.runtime, ...env.build]);
    } catch {
      // Sin poder descifrar las variables no se pueden ocultar: mejor no mostrar nada.
      await this.write(
        key,
        tr(
          '[No se pueden mostrar los logs: no se pudieron cargar las variables del proyecto para ocultarlas]',
          "[Logs cannot be shown: the project's variables could not be loaded to hide them]",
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
            const last = this.lastSeen.get(deploymentId);
            if (last && seen <= last) continue;
            this.lastSeen.set(deploymentId, seen);
          }
          for (const line of limiter.accept(truncate(mask(stripControl(raw))))) {
            void this.write(key, line);
          }
        }
      });
    }
    const follower: Follower = {
      deploymentId,
      stop: () => {
        stream.destroy();
        out.destroy();
        err.destroy();
      },
    };
    // Si el contenedor termina (o se corta la conexión), se suelta: la próxima vuelta lo reanuda si
    // alguien sigue mirando y el deploy sigue en marcha.
    stream.on('end', () => this.forget(follower));
    stream.on('error', () => this.forget(follower));
    this.followers.set(deploymentId, follower);
  }

  private forget(follower: Follower): void {
    if (this.followers.get(follower.deploymentId) === follower) {
      this.followers.delete(follower.deploymentId);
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

// Docker antepone a cada línea su marca de tiempo RFC 3339 con nanosegundos (sin ceros finales). Se
// normaliza a una clave de ancho fijo para poder compararlas como texto.
const TIMESTAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z /;

export function splitTimestamp(line: string): { key: string | null; text: string } {
  const match = TIMESTAMP.exec(line);
  if (!match) return { key: null, text: line };
  return {
    key: `${match[1]}.${(match[2] ?? '').padEnd(9, '0')}`,
    text: line.slice(match[0].length),
  };
}

// Variables que Launchpad inyectó en el contenedor al crearlo: su `Env` menos lo que ya traía la imagen
// (PATH, NODE_VERSION...) y menos PORT. Incluye las que luego se cambiaron o borraron sin «Aplicar».
export async function injectedEnv(
  docker: Docker,
  info: { Image: string; Config: { Env?: string[] | null } },
): Promise<SecretValue[]> {
  const image = await docker
    .getImage(info.Image)
    .inspect()
    .catch(() => null);
  const fromImage = new Set(image?.Config.Env ?? []);
  const out: SecretValue[] = [];
  for (const entry of info.Config.Env ?? []) {
    const eq = entry.indexOf('=');
    if (eq <= 0 || fromImage.has(entry)) continue;
    const name = entry.slice(0, eq);
    if (name === 'PORT') continue;
    out.push({ name, value: entry.slice(eq + 1) });
  }
  return out;
}
