import { getLang, tr } from '@launchpad/shared';
import type {
  AlertInfo,
  AlertsStatus,
  ApiError,
  CreateExternalRouteInput,
  CreateProjectInput,
  DatabaseBackupInfo,
  DatabaseEventInfo,
  DbMetricsResponse,
  ManagedDatabaseInfo,
  DbFlavor,
  Deployment,
  RollbackResponse,
  EnvVarInfo,
  EnvVarsResponse,
  ExternalRoute,
  ExternalRouteAuditEntry,
  ImportEnvInput,
  ImportEnvResponse,
  LoginInput,
  MetricsResponse,
  ServiceLogAuditEntry,
  ServicesResponse,
  Project,
  SessionInfo,
  UpdateExternalRouteInput,
  UpdateProjectInput,
  UpsertEnvVarInput,
  WebhookInfo,
  WebhookSecretResponse,
} from '@launchpad/shared';

// Error de la API con el código HTTP y el cuerpo estándar ({ error, message, issues }).
export class ApiClientError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: ApiError,
  ) {
    super(body.message);
  }
}

// Una respuesta sin el cuerpo de error estándar no la ha dado la API, sino el proxy que tiene delante.
function toClientError(status: number, data: unknown): ApiClientError {
  if (data && typeof data === 'object' && 'message' in data) {
    return new ApiClientError(status, data as ApiError);
  }
  const message =
    status >= 502 && status <= 504
      ? tr(
          `Launchpad no responde (${status}): puede estar reiniciándose. Inténtalo en unos segundos`,
          `Launchpad is not responding (${status}): it may be restarting. Try again in a few seconds`,
        )
      : tr(`Error ${status}`, `Error ${status}`);
  return new ApiClientError(status, { error: 'HTTP_ERROR', message });
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  // Mismo origen (Vite reenvía /api a la API): la cookie httpOnly viaja sola, sin tocarla desde JS.
  const response = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: {
      'accept-language': getLang(),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    // Sin límite, una API colgada sería un «Cargando…» sin fin.
    signal: AbortSignal.timeout(30_000),
  });

  if (response.status === 204) return undefined as T;

  if (!response.ok) {
    throw toClientError(response.status, await response.json().catch(() => null));
  }
  // Sin catch: una respuesta que llega cortada es un error, no unos datos vacíos.
  return (await response.json()) as T;
}

// EventSource no dice por qué no ha podido conectar: se repite la petición solo para leer el motivo.
// null = ahora sí contesta (era pasajero).
export async function streamProblem(url: string): Promise<string | null> {
  const controller = new AbortController();
  try {
    const response = await fetch(url, {
      credentials: 'same-origin',
      headers: { 'accept-language': getLang() },
      signal: controller.signal,
    });
    if (response.ok) return null;
    return errorMessage(toClientError(response.status, await response.json().catch(() => null)));
  } catch (error) {
    return errorMessage(error);
  } finally {
    // Si contestó bien, es un stream que no acaba: hay que soltarlo.
    controller.abort();
  }
}

export const api = {
  // Devuelve null si no hay sesión, en lugar de lanzar: "no logueado" es un estado normal.
  me: async (): Promise<SessionInfo | null> => {
    try {
      return await request<SessionInfo>('GET', '/auth/me');
    } catch (error) {
      if (error instanceof ApiClientError && error.status === 401) return null;
      throw error;
    }
  },
  login: (input: LoginInput) => request<SessionInfo>('POST', '/auth/login', input),
  logout: async (): Promise<void> => {
    try {
      await request<void>('POST', '/auth/logout');
    } catch (error) {
      // Si la sesión ya había caducado, ya se está fuera: no es un error.
      if (!(error instanceof ApiClientError && error.status === 401)) throw error;
    }
  },

  listProjects: () => request<Project[]>('GET', '/projects'),
  getProject: (id: string) => request<Project>('GET', `/projects/${encodeURIComponent(id)}`),
  createProject: (input: CreateProjectInput) => request<Project>('POST', '/projects', input),
  updateProject: (id: string, input: UpdateProjectInput) =>
    request<Project>('PATCH', `/projects/${encodeURIComponent(id)}`, input),
  // Con BD gestionada hay que escribir el nombre del proyecto (confirmName).
  deleteProject: (id: string, confirm?: { confirmName: string; finalBackup: boolean }) =>
    request<void>('DELETE', `/projects/${encodeURIComponent(id)}`, confirm),
  // BD gestionada.
  getDatabase: (id: string) =>
    request<{ database: ManagedDatabaseInfo | null }>(
      'GET',
      `/projects/${encodeURIComponent(id)}/database`,
    ),
  getDatabaseEvents: (id: string) =>
    request<DatabaseEventInfo[]>('GET', `/projects/${encodeURIComponent(id)}/database/events`),
  getDatabaseMetrics: (id: string) =>
    request<DbMetricsResponse>('GET', `/projects/${encodeURIComponent(id)}/database/metrics`),
  databaseLogsUrl: (id: string) => `/api/projects/${encodeURIComponent(id)}/database-logs`,
  createDatabase: (id: string, input: { inject: boolean; envName: string; flavor: DbFlavor }) =>
    request<{ database: ManagedDatabaseInfo }>(
      'POST',
      `/projects/${encodeURIComponent(id)}/database`,
      input,
    ),
  retryDatabase: (id: string) =>
    request<{ database: ManagedDatabaseInfo }>(
      'POST',
      `/projects/${encodeURIComponent(id)}/database/retry`,
    ),
  updateDatabase: (id: string, input: { inject?: boolean; envName?: string }) =>
    request<{ database: ManagedDatabaseInfo }>(
      'PATCH',
      `/projects/${encodeURIComponent(id)}/database`,
      input,
    ),
  deleteDatabase: (id: string, confirmName: string, finalBackup: boolean) =>
    request<{ status: string }>('DELETE', `/projects/${encodeURIComponent(id)}/database`, {
      confirmName,
      finalBackup,
    }),
  // Copias de seguridad, importación y actualización.
  getDatabaseBackups: (id: string) =>
    request<DatabaseBackupInfo[]>('GET', `/projects/${encodeURIComponent(id)}/database/backups`),
  createDatabaseBackup: (id: string) =>
    request<DatabaseBackupInfo>('POST', `/projects/${encodeURIComponent(id)}/database/backups`),
  deleteDatabaseBackup: (id: string, backupId: string) =>
    request<void>(
      'DELETE',
      `/projects/${encodeURIComponent(id)}/database/backups/${encodeURIComponent(backupId)}`,
    ),
  restoreDatabaseBackup: (id: string, backupId: string, confirmName: string) =>
    request<{ status: string }>(
      'POST',
      `/projects/${encodeURIComponent(id)}/database/backups/${encodeURIComponent(backupId)}/restore`,
      { confirmName },
    ),
  upgradeDatabase: (id: string) =>
    request<{ status: string }>('POST', `/projects/${encodeURIComponent(id)}/database/upgrade`),
  databaseBackupDownloadUrl: (backupId: string) =>
    `/api/database-backups/${encodeURIComponent(backupId)}/download`,
  getOrphanBackups: () => request<DatabaseBackupInfo[]>('GET', '/database-backups/orphans'),
  deleteOrphanBackup: (backupId: string) =>
    request<void>('DELETE', `/database-backups/${encodeURIComponent(backupId)}`),
  // El dump va como cuerpo binario. Con XMLHttpRequest y no con fetch porque puede pesar cientos de MB y
  // fetch no informa de cuánto lleva subido.
  importDatabaseDump: (id: string, file: File, onProgress: (percent: number) => void) =>
    new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/projects/${encodeURIComponent(id)}/database/import`);
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.responseType = 'json';
      xhr.upload.onprogress = (event) =>
        onProgress(Math.floor((event.loaded / Math.max(event.total, 1)) * 100));
      xhr.onload = () =>
        xhr.status < 400 ? resolve() : reject(toClientError(xhr.status, xhr.response));
      // El mismo tipo de error que da fetch cuando no hay conexión.
      xhr.onerror = () => reject(new TypeError(tr('sin conexión', 'offline')));
      xhr.send(file);
    }),
  rotateDatabasePassword: (id: string) =>
    request<{ deploymentId: string | null }>(
      'POST',
      `/projects/${encodeURIComponent(id)}/database/rotate-password`,
    ),
  // Parar y arrancar devuelven 202: el worker hace el trabajo en segundo plano.
  stopProject: (id: string) =>
    request<{ status: string }>('POST', `/projects/${encodeURIComponent(id)}/stop`),
  startProject: (id: string) =>
    request<{ status: string }>('POST', `/projects/${encodeURIComponent(id)}/start`),

  getWebhook: (id: string) =>
    request<WebhookInfo>('GET', `/projects/${encodeURIComponent(id)}/webhook`),
  // Devuelve el secreto UNA vez (al generarlo o rotarlo).
  createWebhookSecret: (id: string) =>
    request<WebhookSecretResponse>('POST', `/projects/${encodeURIComponent(id)}/webhook-secret`),
  deleteWebhookSecret: (id: string) =>
    request<void>('DELETE', `/projects/${encodeURIComponent(id)}/webhook-secret`),
  // Variables de entorno: el valor de una runtime nunca vuelve (solo se escribe).
  getEnv: (id: string) =>
    request<EnvVarsResponse>('GET', `/projects/${encodeURIComponent(id)}/env`),
  putEnvVar: (id: string, name: string, input: UpsertEnvVarInput) =>
    request<EnvVarInfo>(
      'PUT',
      `/projects/${encodeURIComponent(id)}/env/${encodeURIComponent(name)}`,
      input,
    ),
  deleteEnvVar: (id: string, name: string) =>
    request<void>('DELETE', `/projects/${encodeURIComponent(id)}/env/${encodeURIComponent(name)}`),
  importEnv: (id: string, input: ImportEnvInput) =>
    request<ImportEnvResponse>('POST', `/projects/${encodeURIComponent(id)}/env/import`, input),
  applyEnv: (id: string) =>
    request<Deployment>('POST', `/projects/${encodeURIComponent(id)}/env/apply`),
  // Token del repo privado: solo se escribe (la API nunca lo devuelve).
  putRepoToken: (id: string, token: string) =>
    request<Project>('PUT', `/projects/${encodeURIComponent(id)}/repo-token`, { token }),
  deleteRepoToken: (id: string) =>
    request<void>('DELETE', `/projects/${encodeURIComponent(id)}/repo-token`),
  rollback: (deploymentId: string) =>
    request<RollbackResponse>('POST', `/deployments/${encodeURIComponent(deploymentId)}/rollback`),

  listDeployments: (projectId: string) =>
    request<Deployment[]>('GET', `/projects/${encodeURIComponent(projectId)}/deployments`),
  createDeployment: (projectId: string) =>
    request<Deployment>('POST', `/projects/${encodeURIComponent(projectId)}/deployments`),
  getDeployment: (id: string) =>
    request<Deployment>('GET', `/deployments/${encodeURIComponent(id)}`),
  // Monitorización.
  getMetrics: (projectId: string) =>
    request<MetricsResponse>('GET', `/projects/${encodeURIComponent(projectId)}/metrics`),
  appLogsUrl: (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/app-logs`,
  getAlerts: (projectId?: string) =>
    request<AlertInfo[]>(
      'GET',
      projectId ? `/alerts?projectId=${encodeURIComponent(projectId)}` : '/alerts',
    ),
  getAlertsStatus: () => request<AlertsStatus>('GET', '/alerts/status'),

  // Rutas externas (servicios de la VM que no despliega Launchpad, detrás de su Caddy).
  listExternalRoutes: () => request<ExternalRoute[]>('GET', '/external-routes'),
  getExternalRouteAudit: () => request<ExternalRouteAuditEntry[]>('GET', '/external-routes/audit'),
  createExternalRoute: (input: CreateExternalRouteInput) =>
    request<ExternalRoute>('POST', '/external-routes', input),
  updateExternalRoute: (id: string, input: UpdateExternalRouteInput) =>
    request<ExternalRoute>('PATCH', `/external-routes/${encodeURIComponent(id)}`, input),
  deleteExternalRoute: (id: string) =>
    request<void>('DELETE', `/external-routes/${encodeURIComponent(id)}`),
  sendTestAlert: () => request<{ status: string }>('POST', '/alerts/test'),
  // Servicios del servidor, solo lectura.
  getServices: () => request<ServicesResponse>('GET', '/services'),
  getServiceLogAudit: () => request<ServiceLogAuditEntry[]>('GET', '/services/log-audit'),
  enableServiceLogs: (name: string) =>
    request<{ logsEnabled: boolean }>('PUT', `/services/${encodeURIComponent(name)}/log-optin`, {
      acknowledge: true,
    }),
  disableServiceLogs: (name: string) =>
    request<void>('DELETE', `/services/${encodeURIComponent(name)}/log-optin`),
  serviceLogsUrl: (name: string) => `/api/services/${encodeURIComponent(name)}/logs`,
  // URL del stream SSE de logs (lo abre EventSource, no fetch).
  deploymentLogsUrl: (id: string) => `/api/deployments/${encodeURIComponent(id)}/logs`,
};

export function errorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    const { error: code, message, issues = [] } = error.body;
    // «Datos inválidos» no dice qué corregir: los detalles van aparte.
    if (issues.length > 0) return `${message}: ${issues.map((i) => i.message).join('. ')}`;
    // Lo primero que ve quien instala Launchpad y entra por otra dirección.
    if (code === 'CSRF_REJECTED') {
      return tr(
        `${message}: entra por la dirección configurada en WEB_ORIGIN, o corrígela en el servidor`,
        `${message}: use the address configured in WEB_ORIGIN, or fix it on the server`,
      );
    }
    return message;
  }
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return tr(
      'Launchpad no ha contestado a tiempo. Si era una acción, puede que se haya hecho: compruébalo antes de repetirla',
      'Launchpad did not answer in time. If this was an action, it may have gone through: check before repeating it',
    );
  }
  if (error instanceof TypeError)
    return tr('No se pudo conectar con la API', 'Could not connect to the API');
  return tr('Error inesperado', 'Unexpected error');
}
