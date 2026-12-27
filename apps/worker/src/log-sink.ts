import { tr } from '@launchpad/shared';
import type { Redis } from 'ioredis';
import {
  createMasker,
  deploymentLogStreamKey,
  logEntryToFields,
  LOG_STREAM_TTL_SECONDS,
  type DeploymentStatus,
  type Masker,
  type SecretValue,
} from '@launchpad/shared';

// Recoge el log de un deploy: lo emite en directo al Redis Stream (que la API retransmite por SSE)
// y lo acumula para guardarlo en Postgres al terminar.

export const MAX_LINE_CHARS = 4096;
export const MAX_LOG_CHARS = 5 * 1024 * 1024;
// Tope de entradas del stream (aproximado, "~" deja a Redis recortar de forma eficiente). Con el
// tope de tamaño total, en la práctica nunca se alcanza: es una red de seguridad.
const STREAM_MAXLEN = 100_000;

// Secuencias de escape ANSI (colores, movimiento del cursor) y caracteres de control: no aportan
// nada en un visor web y podrían usarse para ensuciar o falsear lo que se muestra.
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_REGEX = /[\x00-\x08\x0b-\x1f\x7f]/g;

export function stripControl(raw: string): string {
  return raw.replace(ANSI_REGEX, '').replace(CONTROL_REGEX, '');
}

export function truncate(clean: string): string {
  return clean.length > MAX_LINE_CHARS
    ? tr(
        `${clean.slice(0, MAX_LINE_CHARS)} …[línea truncada]`,
        `${clean.slice(0, MAX_LINE_CHARS)} …[line truncated]`,
      )
    : clean;
}

export function sanitizeLine(raw: string): string {
  return truncate(stripControl(raw));
}

export class LogSink {
  private readonly lines: string[] = [];
  private size = 0;
  private truncated = false;
  // Las escrituras en Redis se encadenan para conservar el orden de las líneas.
  private pending: Promise<unknown> = Promise.resolve();
  private readonly key: string;
  // Valores de las variables del proyecto que nunca deben aparecer en el log (Fase 5).
  private secrets: SecretValue[] = [];
  private masker: Masker = (line) => line;

  constructor(
    private readonly redis: Redis,
    deploymentId: string,
    private readonly maxChars = MAX_LOG_CHARS,
  ) {
    this.key = deploymentLogStreamKey(deploymentId);
  }

  // Registra valores a ocultar en las líneas siguientes (antes de emitir nada del build).
  addSecrets(secrets: readonly SecretValue[]): void {
    this.secrets = [...this.secrets, ...secrets];
    this.masker = createMasker(this.secrets);
  }

  mask(text: string): string {
    return this.masker(text);
  }

  line(raw: string): void {
    if (this.truncated) return;
    // Orden: quitar códigos de control (podrían partir un valor en dos), ocultar y, solo entonces,
    // truncar (truncar antes podría dejar medio valor sin ocultar al final de la línea).
    let line = truncate(this.masker(stripControl(raw)));
    if (this.size + line.length + 1 > this.maxChars) {
      this.truncated = true;
      line = tr(
        `[log truncado: se superó el tamaño máximo de ${Math.round(this.maxChars / 1024)} KB]`,
        `[log truncated: the maximum size of ${Math.round(this.maxChars / 1024)} KB was exceeded]`,
      );
    }
    this.lines.push(line);
    this.size += line.length + 1;
    this.write(logEntryToFields({ type: 'line', line }));
  }

  // Mensajes del propio Launchpad, distinguibles de la salida de git/docker.
  info(message: string): void {
    this.line(`==> ${message}`);
  }

  text(): string {
    return this.lines.join('\n');
  }

  // Marca final. Se llama DESPUÉS de guardar el estado y el log en Postgres (ver pipeline.ts).
  async end(status: DeploymentStatus): Promise<void> {
    this.write(logEntryToFields({ type: 'end', status }));
    await this.flush();
  }

  async flush(): Promise<void> {
    await this.pending;
  }

  private write(fields: string[]): void {
    this.pending = this.pending
      .then(() =>
        this.redis
          .multi()
          .xadd(this.key, 'MAXLEN', '~', STREAM_MAXLEN, '*', ...fields)
          // El stream caduca solo: si el worker muriera, no quedaría basura en Redis.
          .expire(this.key, LOG_STREAM_TTL_SECONDS)
          .exec(),
      )
      // Si Redis falla, el build sigue: el log completo se guarda igualmente en Postgres.
      .catch(() => {});
  }
}
