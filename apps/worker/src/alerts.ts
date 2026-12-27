import { tr } from '@launchpad/shared';
import { and, desc, eq, gt, lt } from 'drizzle-orm';
import { alert, describeError, project, type Db } from '@launchpad/db';
import {
  ALERT_COOLDOWN_MS,
  ALERT_RETENTION_DAYS,
  createMasker,
  type AlertKind,
} from '@launchpad/shared';
import type { Keyring } from '@launchpad/shared/crypto';
import { loadProjectEnv } from './env-vars';

// Alertas a Discord (Fase 6): deploy fallido, contenedor caído y reinicios repetidos.
//
// - Cada alerta se guarda en Postgres (historial del panel) y, si hay DISCORD_WEBHOOK_URL, se envía.
// - Espera mínima entre dos alertas del mismo tipo para el mismo proyecto: sin avalanchas.
// - El mensaje es corto y pasa por el ocultador con TODAS las variables del proyecto: nunca valores,
//   cabeceras ni logs completos. `allowed_mentions: { parse: [] }` impide que un nombre o un mensaje con
//   "@everyone" o "<@id>" mencione a nadie.
// - Un fallo de Discord nunca rompe un deploy: se registra en la alerta (sin la URL, que es un secreto).
// - Las alertas se procesan de una en una (cola en memoria): dos avisos simultáneos del mismo tipo no se
//   saltan la espera mínima.

export interface AlertInput {
  projectId: string | null;
  kind: AlertKind;
  deploymentId?: string | null;
  message: string;
}

export type AlertResult = 'sent' | 'failed' | 'suppressed' | 'disabled' | 'not-configured';

export interface AlerterOptions {
  db: Db;
  keys: Keyring | null;
  // Ya validada (solo dominios de Discord, ver isDiscordWebhookUrl). null = sin configurar.
  webhookUrl: string | null;
  // Origen del panel, para el enlace de la alerta (p. ej. https://launchpad.example.com).
  panelUrl?: string | null;
  cooldownMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
}

const TITLES: Record<AlertKind, string> = {
  deploy_failed: tr('Deploy fallido', 'Deploy failed'),
  container_down: tr('Contenedor caído', 'Container down'),
  restart_loop: tr('Reinicios repetidos', 'Repeated restarts'),
  test: tr('Alerta de prueba', 'Test alert'),
  db_down: tr('Base de datos caída', 'Database down'),
  backup_failed: tr('Copia de seguridad fallida', 'Backup failed'),
};

const MAX_MESSAGE_CHARS = 1000;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g;

export class Alerter {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: AlerterOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get configured(): boolean {
    return this.options.webhookUrl !== null;
  }

  // Nunca lanza: una alerta no puede romper a quien la pide.
  notify(input: AlertInput): Promise<AlertResult> {
    const run = this.queue.then(() => this.process(input));
    this.queue = run.catch(() => {});
    return run.catch((error: unknown) => {
      this.options.log?.(
        tr(
          `alerta ${input.kind} no procesada: ${describeError(error)}`,
          `alert ${input.kind} not processed: ${describeError(error)}`,
        ),
      );
      return 'failed' as const;
    });
  }

  // Borra alertas de más de 30 días (lo llama el tick del worker).
  async purgeOld(now = new Date()): Promise<number> {
    const limit = new Date(now.getTime() - ALERT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const rows = await this.options.db
      .delete(alert)
      .where(lt(alert.createdAt, limit))
      .returning({ id: alert.id });
    return rows.length;
  }

  private async process(input: AlertInput): Promise<AlertResult> {
    const { db } = this.options;
    let projectName: string | null = null;
    if (input.projectId) {
      const [proj] = await db
        .select({ name: project.name, alertsEnabled: project.alertsEnabled })
        .from(project)
        .where(eq(project.id, input.projectId));
      if (!proj || !proj.alertsEnabled) return 'disabled';
      projectName = proj.name;

      if (input.kind !== 'test') {
        const since = new Date(Date.now() - (this.options.cooldownMs ?? ALERT_COOLDOWN_MS));
        const [recent] = await db
          .select({ id: alert.id })
          .from(alert)
          .where(
            and(
              eq(alert.projectId, input.projectId),
              eq(alert.kind, input.kind),
              gt(alert.createdAt, since),
            ),
          )
          .orderBy(desc(alert.createdAt))
          .limit(1);
        if (recent) return 'suppressed';
      }
    }

    const message = await this.safeMessage(input);
    const [row] = await db
      .insert(alert)
      .values({
        projectId: input.projectId,
        kind: input.kind,
        deploymentId: input.deploymentId ?? null,
        message,
      })
      .returning({ id: alert.id });

    if (!this.options.webhookUrl) {
      await db
        .update(alert)
        .set({
          error: tr(
            'Discord sin configurar (DISCORD_WEBHOOK_URL)',
            'Discord not configured (DISCORD_WEBHOOK_URL)',
          ),
        })
        .where(eq(alert.id, row!.id));
      return 'not-configured';
    }

    const error = await this.send(this.discordBody(input, projectName, message));
    await db
      .update(alert)
      .set(error ? { error } : { delivered: true })
      .where(eq(alert.id, row!.id));
    if (error)
      this.options.log?.(
        tr(
          `alerta ${input.kind} no entregada: ${error}`,
          `alert ${input.kind} not delivered: ${error}`,
        ),
      );
    return error ? 'failed' : 'sent';
  }

  // Corta, sin caracteres de control y con los valores de las variables del proyecto ocultos.
  private async safeMessage(input: AlertInput): Promise<string> {
    let text = input.message.replace(CONTROL, ' ');
    if (input.projectId) {
      try {
        const env = await loadProjectEnv(this.options.db, this.options.keys, input.projectId);
        text = createMasker([...env.runtime, ...env.build])(text);
      } catch {
        // Sin clave o sin poder descifrar: el mensaje ya viene ocultado por quien lo genera.
      }
    }
    return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS)}…` : text;
  }

  discordBody(input: AlertInput, projectName: string | null, message: string) {
    const panel = this.options.panelUrl?.replace(/\/$/, '');
    const link = !panel
      ? null
      : input.deploymentId
        ? `${panel}/deployments/${input.deploymentId}`
        : input.projectId
          ? `${panel}/projects/${input.projectId}`
          : null;
    const lines = [
      `**Launchpad · ${TITLES[input.kind]}**${projectName ? ` · \`${projectName}\`` : ''}`,
      message,
      ...(link ? [link] : []),
    ];
    return {
      username: 'Launchpad',
      content: lines.join('\n'),
      // Sin menciones: ni @everyone, ni @here, ni usuarios o roles, aunque el texto los contenga.
      allowed_mentions: { parse: [] as string[] },
    };
  }

  // Devuelve el motivo del fallo o null si se entregó. Un reintento (tras un 429 o un error).
  private async send(body: object): Promise<string | null> {
    let lastError = tr('error desconocido', 'unknown error');
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await this.fetchImpl(this.options.webhookUrl!, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
        });
        if (response.ok) return null;
        lastError = tr(
          `Discord respondió HTTP ${response.status}`,
          `Discord answered HTTP ${response.status}`,
        );
        if (response.status === 429) {
          const retry = Number(response.headers.get('retry-after') ?? '1');
          await sleep(Math.min(Number.isFinite(retry) ? retry * 1000 : 1000, 5000));
          continue;
        }
        if (response.status < 500) return lastError;
      } catch (error) {
        // Sin el mensaje original: podría incluir la URL (que lleva el token del webhook).
        lastError =
          (error as Error).name === 'TimeoutError'
            ? tr('Discord no respondió a tiempo', 'Discord did not answer in time')
            : tr('Error de red', 'Network error');
      }
      await sleep(1000);
    }
    return lastError;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
