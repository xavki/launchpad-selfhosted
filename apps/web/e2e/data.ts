import type { Page } from '@playwright/test';
import type {
  AlertInfo,
  AlertsStatus,
  DatabaseBackupInfo,
  DatabaseEventInfo,
  DbMetricsResponse,
  Deployment,
  EnvVarsResponse,
  ExternalRoute,
  ExternalRouteAuditEntry,
  ManagedDatabaseInfo,
  MetricsResponse,
  Project,
  ServiceLogAuditEntry,
  ServicesResponse,
  WebhookInfo,
} from '@launchpad/shared';
import { expect, sse, type FakeApi } from './api';

// Datos inventados. Los tipos son los de packages/shared: si el contrato con la API cambia, el
// typecheck avisa aquí.

export const ID = '11111111-1111-4111-8111-111111111111';
export const OTHER_ID = '22222222-2222-4222-8222-222222222222';
export const DEPLOY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const OLD_DEPLOY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const BACKUP_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const DATE = '2026-03-10T09:30:00.000Z';
const OLDER = '2026-03-09T09:30:00.000Z';
const LATER = '2026-04-09T09:30:00.000Z';

export function project(changes: Partial<Project> = {}): Project {
  return {
    id: ID,
    name: 'mi-app',
    repoUrl: 'https://github.com/usuario/mi-app',
    branch: 'main',
    subdomain: 'mi-app',
    port: 3000,
    healthcheckPath: '/',
    type: 'node',
    buildTarget: null,
    releaseTarget: null,
    releaseCommand: null,
    releaseTimeoutSeconds: 300,
    cpus: null,
    memoryMb: null,
    deployStrategy: 'zero-downtime',
    runtimeConfigPending: false,
    runtime: 'running',
    url: 'https://mi-app.example.com',
    autoDeploy: true,
    alertsEnabled: true,
    redeployRequested: false,
    webhookConfigured: true,
    webhookVerifiedAt: DATE,
    repoTokenConfigured: true,
    hasDatabase: true,
    createdAt: OLDER,
    updatedAt: DATE,
    ...changes,
  };
}

export function deployment(changes: Partial<Deployment> = {}): Deployment {
  return {
    id: DEPLOY_ID,
    projectId: ID,
    status: 'running',
    trigger: 'manual',
    branch: 'main',
    commitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    commitMessage: 'feat: página de inicio con un título bastante largo para comprobar el recorte',
    imageTag: `launchpad/${ID}:${DEPLOY_ID}`,
    imageRemovedAt: null,
    port: 3000,
    type: 'node',
    healthcheckPath: '/',
    buildTarget: null,
    releaseTarget: null,
    releaseCommand: null,
    releaseStatus: null,
    releaseExitCode: null,
    releaseDurationMs: null,
    cpus: 0.5,
    memoryMb: 512,
    deployStrategy: 'zero-downtime',
    runtimeConfigVersion: 1,
    sourceDeploymentId: null,
    envRuntimeVersion: 1,
    envBuildVersion: 1,
    webhookAfterSha: null,
    healthCheck: 'generated',
    error: null,
    createdAt: DATE,
    startedAt: DATE,
    finishedAt: '2026-03-10T09:31:12.000Z',
    runningAt: '2026-03-10T09:31:12.000Z',
    stoppedAt: null,
    ...changes,
  };
}

// Una versión anterior a la que se puede volver, con todas las insignias que caben en su fila.
export function oldDeployment(changes: Partial<Deployment> = {}): Deployment {
  return deployment({
    id: OLD_DEPLOY_ID,
    status: 'stopped',
    trigger: 'webhook',
    imageTag: `launchpad/${ID}:${OLD_DEPLOY_ID}`,
    releaseCommand: ['node', 'dist/migrate.js'],
    releaseStatus: 'succeeded',
    releaseExitCode: 0,
    releaseDurationMs: 2345,
    createdAt: OLDER,
    startedAt: OLDER,
    finishedAt: OLDER,
    runningAt: OLDER,
    stoppedAt: DATE,
    ...changes,
  });
}

export function database(changes: Partial<ManagedDatabaseInfo> = {}): ManagedDatabaseInfo {
  return {
    status: 'ready',
    operation: null,
    error: null,
    flavor: 'postgres',
    image: 'postgres:17.12-alpine',
    pgVersion: '17.12',
    upgradeAvailable: false,
    inject: true,
    envName: 'DATABASE_URL',
    maskedUrl: `postgres://app:••••••@lp-db-${ID}:5432/app`,
    cpus: 0.5,
    memoryMb: 512,
    createdAt: OLDER,
    sample: {
      ts: Date.now(),
      running: true,
      health: 'healthy',
      sizeBytes: 12_345_678,
      connections: 3,
      maxConnections: 50,
      version: '17.12',
    },
    dataLostAt: null,
    ...changes,
  };
}

export function backup(changes: Partial<DatabaseBackupInfo> = {}): DatabaseBackupInfo {
  return {
    id: BACKUP_ID,
    projectId: ID,
    projectName: 'mi-app',
    kind: 'manual',
    status: 'ok',
    sizeBytes: 2_500_000,
    sha256: null,
    pgVersion: '17.12',
    error: null,
    createdAt: DATE,
    finishedAt: DATE,
    expiresAt: null,
    ...changes,
  };
}

export function dbEvent(changes: Partial<DatabaseEventInfo> = {}): DatabaseEventInfo {
  return { id: 'evento-1', kind: 'created', detail: null, createdAt: OLDER, ...changes };
}

export function alert(changes: Partial<AlertInfo> = {}): AlertInfo {
  return {
    id: 'alerta-1',
    projectId: ID,
    projectName: 'mi-app',
    kind: 'deploy_failed',
    deploymentId: OLD_DEPLOY_ID,
    message: 'El build falló: npm run build terminó con código 1',
    delivered: false,
    createdAt: DATE,
    ...changes,
  };
}

export function webhook(changes: Partial<WebhookInfo> = {}): WebhookInfo {
  return {
    configured: true,
    verifiedAt: DATE,
    url: `https://launchpad.example.com/api/webhooks/github/${ID}`,
    deliveries: [
      {
        id: 'entrega-1',
        event: 'push',
        ref: 'refs/heads/main',
        afterSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
        outcome: 'queued',
        deploymentId: DEPLOY_ID,
        receivedAt: DATE,
      },
    ],
    ...changes,
  };
}

export function metrics(changes: Partial<MetricsResponse> = {}): MetricsResponse {
  const now = Date.now();
  return {
    running: true,
    latest: {
      ts: now,
      deploymentId: DEPLOY_ID,
      cpuPercent: 12.5,
      memoryBytes: 150_000_000,
      memoryLimitBytes: 536_870_912,
      networkRxBytes: 1000,
      networkTxBytes: 1000,
      restartCount: 0,
      health: 'healthy',
      containerRunning: true,
    },
    lastExit: null,
    series: [30, 20, 10, 0].map((secondsAgo) => ({
      ts: now - secondsAgo * 1000,
      cpuPercent: 10 + secondsAgo / 10,
      memoryBytes: 150_000_000 + secondsAgo * 1_000_000,
    })),
    ...changes,
  };
}

const dbMetrics: DbMetricsResponse = {
  latest: {
    ts: Date.now(),
    cpuPercent: 1.5,
    memoryBytes: 60_000_000,
    memoryLimitBytes: 536_870_912,
    containerRunning: true,
  },
  series: [
    { ts: Date.now() - 10_000, cpuPercent: 1.2, memoryBytes: 59_000_000 },
    { ts: Date.now(), cpuPercent: 1.5, memoryBytes: 60_000_000 },
  ],
};

export function envVars(changes: Partial<EnvVarsResponse> = {}): EnvVarsResponse {
  return {
    vars: [
      { name: 'SESSION_SECRET', scope: 'runtime', value: null, warnings: [], updatedAt: DATE },
      {
        name: 'NEXT_PUBLIC_SUPABASE_ANON_KEY_PRODUCTION',
        scope: 'build',
        value: 'https://un-valor-publico-bastante-largo.example.com/ruta',
        warnings: [],
        updatedAt: DATE,
      },
    ],
    pending: { runtime: false, build: false },
    running: true,
    ...changes,
  };
}

type Service = ServicesResponse['services'][number];

export function service(changes: Partial<Service> = {}): Service {
  return {
    name: 'mi-servicio-web-1',
    id: 'abcdef012345',
    image: 'nginx:1.29-alpine',
    group: 'external',
    composeProject: 'mi-servicio',
    composeService: 'web',
    state: 'running',
    startedAt: OLDER,
    exitCode: null,
    oomKilled: false,
    health: 'healthy',
    restartCount: 0,
    memoryLimitBytes: null,
    ports: [
      {
        hostIp: '0.0.0.0',
        hostPort: 8080,
        containerPort: 80,
        protocol: 'tcp',
        allInterfaces: true,
      },
    ],
    networks: ['mi-servicio_default'],
    mounts: [{ type: 'volume', destination: '/usr/share/nginx/html' }],
    warnings: ['port-all-interfaces'],
    cpuPercent: 0.5,
    memoryBytes: 20_000_000,
    sizeRwBytes: 1_000_000,
    sizeRootFsBytes: 50_000_000,
    logsEnabled: false,
    ...changes,
  };
}

export function services(list: Service[] = [service()]): ServicesResponse {
  return {
    ts: Date.now(),
    host: {
      ts: Date.now(),
      cpus: 4,
      memoryTotalBytes: 25_000_000_000,
      memoryFreeBytes: 15_000_000_000,
      loadAverage: [0.4, 0.3, 0.2],
      cpuApproxPercent: 10,
      diskTotalBytes: 200_000_000_000,
      diskFreeBytes: 120_000_000_000,
      dockerVersion: '29.1.0',
      os: 'Ubuntu',
      architecture: 'aarch64',
      containers: 8,
      images: 20,
    },
    disk: {
      ts: Date.now(),
      imagesBytes: 5_000_000_000,
      containersBytes: 100_000_000,
      volumesBytes: 1_000_000_000,
      buildCacheBytes: 2_000_000_000,
      byContainer: {},
    },
    services: list,
  };
}

export function externalRoute(changes: Partial<ExternalRoute> = {}): ExternalRoute {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    subdomain: 'mi-servicio',
    url: 'https://mi-servicio.example.com',
    network: 'mi-servicio',
    networkName: 'launchpad-ext-mi-servicio',
    networkSubnet: '10.202.0.0/24',
    caddyIp: '10.202.0.2',
    upstreamHost: 'mi-servicio-web-1',
    upstreamPort: 80,
    appliedAt: DATE,
    error: null,
    createdAt: OLDER,
    updatedAt: DATE,
    ...changes,
  };
}

const routeAudit: ExternalRouteAuditEntry[] = [
  {
    id: 'cambio-1',
    routeId: '33333333-3333-4333-8333-333333333333',
    subdomain: 'mi-servicio',
    action: 'created',
    detail: 'mi-servicio → mi-servicio-web-1:80 (launchpad-ext-mi-servicio)',
    createdAt: OLDER,
  },
];

const logAudit: ServiceLogAuditEntry[] = [
  { id: 'registro-1', containerName: 'mi-servicio-web-1', action: 'enabled', createdAt: OLDER },
];

const discord: AlertsStatus = { discordConfigured: true };

const buildLog = sse(
  ['line', '==> Clonando el repositorio'],
  ['line', 'Cloning into /tmp/build...'],
  ['line', ''],
  ['line', '==> Construyendo la imagen'],
  ['end', JSON.stringify({ status: 'running' })],
);

// Un Launchpad con sesión abierta y de todo un poco: un proyecto en marcha con BD, copias, variables,
// webhook, alertas y dos versiones. Con `projects` se cambia la lista entera.
export function seed(api: FakeApi, projects: Project[] = [project()]): void {
  api
    .on('GET /auth/me', { json: { username: 'admin' } })
    .on('GET /projects', () => ({ json: projects }))
    .on('GET /database-backups/orphans', { json: [] })
    .on('GET /alerts', { json: [alert()] })
    .on('GET /alerts/status', { json: discord })
    .on('GET /services', () => ({ json: services() }))
    .on('GET /services/log-audit', { json: logAudit })
    .on('GET /external-routes', { json: [externalRoute()] })
    .on('GET /external-routes/audit', { json: routeAudit });

  for (const p of projects) {
    const base = `/projects/${p.id}`;
    api
      .on(`GET ${base}`, { json: p })
      .on(`GET ${base}/deployments`, { json: [deployment(), oldDeployment()] })
      .on(`GET ${base}/metrics`, () => ({ json: metrics() }))
      .on(`GET /alerts?projectId=${p.id}`, { json: [alert()] })
      .on(`GET ${base}/env`, { json: envVars() })
      .on(`GET ${base}/webhook`, { json: webhook({ configured: p.webhookConfigured }) })
      .on(`GET ${base}/database`, () => ({ json: { database: p.hasDatabase ? database() : null } }))
      .on(`GET ${base}/database/events`, { json: p.hasDatabase ? [dbEvent()] : [] })
      .on(`GET ${base}/database/metrics`, { json: dbMetrics })
      .on(`GET ${base}/database/backups`, { json: p.hasDatabase ? [backup()] : [] });
  }

  for (const d of [deployment(), oldDeployment()]) {
    api.on(`GET /deployments/${d.id}`, { json: d }).on(`GET /deployments/${d.id}/logs`, buildLog);
  }
}

// Las páginas con sesión, con todo lo que se pinta en ellas.
export const PAGES = [
  '/',
  `/projects/${ID}`,
  `/deployments/${DEPLOY_ID}`,
  '/alerts',
  '/server',
  '/external-routes',
];

// Abre una página y espera a que termine de cargar sus datos.
export async function openPage(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByText('Cargando')).toHaveCount(0);
}

// Fecha de las copias y deploys de arriba (10/03/2026 a las 10:30 en Madrid), como la pinta el panel.
export const DATE_TEXT = /10 mar 2026/;
export { DATE, LATER, OLDER };
