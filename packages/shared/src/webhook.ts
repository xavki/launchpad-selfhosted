import { z } from 'zod';

// Webhooks de GitHub (Fase 4). Campos según la documentación oficial de los eventos `push` y `ping`
// (docs.github.com → Webhook events and payloads). Solo se validan los que Launchpad usa.

// Resultado de cada entrega recibida, guardado en `webhook_delivery` (sin payload ni cabeceras).
export const WEBHOOK_OUTCOMES = [
  'processing', // recibida y en proceso (si el proceso falla, la fila se borra para admitir el reenvío)
  'ping', // ping de GitHub: el webhook está bien configurado
  'queued', // push aceptado: deploy encolado
  'coalesced', // push durante otro deploy: se desplegará uno más al terminar
  'ignored_event', // evento distinto de push/ping
  'ignored_ref', // otra rama o un tag
  'ignored_deleted', // borrado de la rama
  'repo_mismatch', // el payload es de otro repositorio
  'auto_deploy_off', // el deploy automático está desactivado (por ejemplo, tras un rollback)
  'project_stopped', // el proyecto está parado a mano: se respeta
  'invalid_payload', // firma válida pero JSON inválido o sin los campos esperados
  'queue_unavailable', // no se pudo encolar el deploy
] as const;
export type WebhookOutcome = (typeof WEBHOOK_OUTCOMES)[number];

export interface WebhookDelivery {
  id: string;
  event: string;
  ref: string | null;
  afterSha: string | null;
  outcome: WebhookOutcome;
  deploymentId: string | null;
  receivedAt: string;
}

export interface WebhookInfo {
  configured: boolean;
  verifiedAt: string | null;
  // URL a configurar en GitHub (Settings → Webhooks → Payload URL).
  url: string;
  deliveries: WebhookDelivery[];
}

// Respuesta al generar o rotar el secreto: es la ÚNICA vez que se muestra.
export interface WebhookSecretResponse {
  secret: string;
  url: string;
}

// GUID de X-GitHub-Delivery.
export const DELIVERY_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SHA_REGEX = /^[0-9a-f]{40}$/;

export const pushPayloadSchema = z.object({
  ref: z.string().max(1024),
  after: z.string().regex(SHA_REGEX),
  deleted: z.boolean().default(false),
  repository: z.object({ full_name: z.string().max(300) }),
  head_commit: z.object({ id: z.string(), message: z.string() }).nullable().optional(),
});
export type PushPayload = z.infer<typeof pushPayloadSchema>;

export const ZERO_SHA = '0'.repeat(40);

// owner/repo de una URL https://github.com/<owner>/<repo>[.git], en minúsculas.
export function repoFullName(repoUrl: string): string {
  return repoUrl
    .replace(/^https:\/\/github\.com\//, '')
    .replace(/\.git$/, '')
    .toLowerCase();
}

// ¿El push es de la rama configurada? Comparación exacta: ni tags ni otras ramas.
export function isBranchRef(ref: string, branch: string): boolean {
  return ref === `refs/heads/${branch}`;
}
