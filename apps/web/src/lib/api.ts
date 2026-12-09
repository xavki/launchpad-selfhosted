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

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  // Mismo origen (Vite reenvía /api a la API): la cookie httpOnly viaja sola, sin tocarla desde JS.
  const response = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  if (response.status === 204) return undefined as T;

  const data: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const apiError =
      data && typeof data === 'object' && 'message' in data
        ? (data as ApiError)
        : { error: 'HTTP_ERROR', message: `Error ${response.status}` };
    throw new ApiClientError(response.status, apiError);
  }
  return data as T;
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
  logout: () => request<void>('POST', '/auth/logout'),

  listProjects: () => request<Project[]>('GET', '/projects'),
  getProject: (id: string) => request<Project>('GET', `/projects/${encodeURIComponent(id)}`),
  createProject: (input: CreateProjectInput) => request<Project>('POST', '/projects', input),
  updateProject: (id: string, input: UpdateProjectInput) =>
    request<Project>('PATCH', `/projects/${encodeURIComponent(id)}`, input),
  // Con BD gestionada hay que escribir el nombre del proyecto (confirmName).
  deleteProject: (id: string, confirm?: { confirmName: string; finalBackup: boolean }) =>
    request<void>('DELETE', `/projects/${encodeURIComponent(id)}`, confirm),
  // BD gestionada (Fase 7).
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
  // Copias de seguridad, importación y actualización (Fase 7b).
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
  // El dump va como cuerpo binario: fetch envía el File en streaming.
  importDatabaseDump: async (id: string, file: File) => {
    const response = await fetch(`/api/projects/${encodeURIComponent(id)}/database/import`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/octet-stream' },
      body: file,
    });
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const apiError =
        data && typeof data === 'object' && 'message' in data
          ? (data as ApiError)
          : { error: 'HTTP_ERROR', message: `Error ${response.status}` };
      throw new ApiClientError(response.status, apiError);
    }
    return data as { status: string; format: string };
  },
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
  // Monitorización (Fase 6).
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
  // Servicios del servidor (Fase 6b), solo lectura.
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
  if (error instanceof ApiClientError) return error.message;
  if (error instanceof TypeError) return 'No se pudo conectar con la API';
  return 'Error inesperado';
}
