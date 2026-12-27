import { tr } from '@launchpad/shared';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { and, eq, gt, inArray, ne } from 'drizzle-orm';
import type { Redis } from 'ioredis';
import { deployment, project, type ProjectRow } from '@launchpad/db';
import {
  branchSchema,
  GITHUB_TOKEN_REGEX,
  hasStage,
  imageTagFor,
  parseDockerfileStages,
  releaseCommandSchema,
  releaseImageTagFor,
  releaseTimeoutSchema,
  repoUrlSchema,
  stageNameSchema,
  type DeploymentStatus,
  type SecretValue,
} from '@launchpad/shared';
import { buildImage, type BuildFn } from './docker-build';
import { decrypt, repoTokenAad } from '@launchpad/shared/crypto';
import { detectProject, DetectionError, isRegularFile } from './detect';
import { EnvLoadError, loadProjectEnv, type ProjectEnv } from './env-vars';
import { cloneRepo, readCommit, type CloneFn } from './git';
import { LogSink } from './log-sink';
import type { ReleaseSpec } from './release';
import { withRetries } from './retry';
import { CommitPendingError, RuntimeError, startRelease, type RuntimeDeps } from './runtime';
import { dockerignoreFor, generateDockerfile } from './templates';

// Un deploy de principio a fin:
//   reclamar → validar → clonar → detectar → construir → arrancar sin cortar la versión anterior.
//
// La fila de Postgres es la fuente de verdad. El job de BullMQ solo trae el id del deploy, y el paso
// de `queued` a `building` es un UPDATE condicional: si el deploy ya no está en cola (por ejemplo,
// el barrido de arranque lo marcó como fallido), no se procesa.

export interface PipelineDeps extends RuntimeDeps {
  redis: Redis;
  // Encola un deploy (lo usa el worker para el push pendiente; ver redeploy.ts).
  enqueue?: (deploymentId: string) => Promise<void>;
  buildRoot: string;
  timeoutMs: number;
  // Inyectables para los tests: el clonado real solo admite HTTPS (ver git.ts).
  clone?: CloneFn;
  build?: BuildFn;
}

const TRIGGER_TEXT: Record<string, string> = {
  manual: tr('deploy manual', 'manual deploy'),
  webhook: 'push a GitHub',
  rollback: 'rollback',
  env: tr('«Aplicar variables»', '«Apply variables»'),
};

// Fallo esperado (repo inexistente, build roto...): su mensaje va al log y a `deployment.error`.
export class BuildError extends Error {}

// Push que el worker descarta a propósito (proyecto parado o deploy automático pausado): no es un fallo.
// El deploy queda `discarded`, con el motivo, y no se envía ninguna alerta.
export class DiscardedError extends BuildError {}

// El worker NO se fía de lo que haya en la BD: vuelve a validar URL y rama con los mismos esquemas
// que la API antes de pasárselos a git. (La BD solo comprueba que la URL empiece por github.com.)
export function validateSource(proj: Pick<ProjectRow, 'repoUrl' | 'branch'>) {
  const repoUrl = repoUrlSchema.safeParse(proj.repoUrl);
  if (!repoUrl.success)
    throw new BuildError(
      tr(
        'URL del repositorio inválida: se rechaza el build',
        'Invalid repository URL: build rejected',
      ),
    );
  const branch = branchSchema.safeParse(proj.branch);
  if (!branch.success)
    throw new BuildError(
      tr('Nombre de rama inválido: se rechaza el build', 'Invalid branch name: build rejected'),
    );
  return { repoUrl: repoUrl.data, branch: branch.data };
}

type Outcome =
  | { status: 'running'; imageTag: string }
  | { status: 'failed'; error: string; imageTag: string | null }
  | { status: 'discarded'; reason: string }
  // La ruta ya apunta a la versión nueva pero la BD no lo confirmó: lo completará la recuperación.
  | { status: 'starting'; imageTag: string };

export async function processDeployment(
  deps: PipelineDeps,
  deploymentId: string,
): Promise<DeploymentStatus | 'skipped'> {
  const { db } = deps;
  // Con reintentos: el job no se repite, y si Postgres se está reiniciando justo ahora el deploy se perdería.
  const [claimed] = await withRetries(() =>
    db
      .update(deployment)
      .set({ status: 'building', startedAt: new Date() })
      .where(and(eq(deployment.id, deploymentId), eq(deployment.status, 'queued')))
      .returning({
        id: deployment.id,
        projectId: deployment.projectId,
        port: deployment.port,
        healthcheckPath: deployment.healthcheckPath,
        sourceDeploymentId: deployment.sourceDeploymentId,
        imageTag: deployment.imageTag,
        type: deployment.type,
        trigger: deployment.trigger,
      }),
  );
  if (!claimed) return 'skipped';

  const sink = new LogSink(deps.redis, deploymentId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs);
  let workDir: string | undefined;
  let outcome: Outcome;

  let imageTag: string | null = null;
  try {
    // Un push que se encoló antes de que el administrador parara el proyecto o desactivara el deploy
    // automático (o el deploy agrupado que el worker encola al terminar otro) no debe deshacer esa
    // decisión: se comprueba de nuevo aquí, justo antes de hacer nada.
    if (claimed.trigger === 'webhook')
      await assertWebhookStillAllowed(deps, claimed.projectId, claimed.id);
    // Variables del proyecto, ANTES de clonar: si alguna no se puede descifrar, se falla ya (sin un
    // build de minutos para nada) y la versión en marcha sigue intacta. Desde aquí, todos sus valores
    // se ocultan en el log del deploy.
    let projectEnv: ProjectEnv;
    try {
      projectEnv = await loadProjectEnv(deps.db, deps.keys, claimed.projectId);
    } catch (error) {
      if (error instanceof EnvLoadError) throw new BuildError(error.message);
      throw error;
    }
    sink.addSecrets([...projectEnv.runtime, ...projectEnv.build]);
    // Rollback / «Aplicar variables»: no se clona ni se construye; se vuelve a ejecutar una imagen
    // existente (las variables runtime las pone startRelease, las ACTUALES).
    let built: Built;
    if (claimed.sourceDeploymentId) {
      built = await prepareRollback(deps, claimed, sink);
    } else {
      workDir = await prepareWorkDir(deps.buildRoot, deploymentId);
      built = await runSteps(deps, claimed, workDir, sink, controller.signal, projectEnv);
    }
    imageTag = built.imageTag;
    clearTimeout(timer);
    if (!claimed.sourceDeploymentId)
      sink.info(tr(`Imagen construida: ${imageTag}`, `Image built: ${imageTag}`));

    // Ruta del healthcheck de esta versión: la copiada al crear el deploy o, si falta (deploys antiguos o
    // creados fuera de la API), la actual del proyecto. Se guarda la que se usa: un rollback futuro a esta
    // versión usará exactamente la misma.
    const healthcheckPath = claimed.healthcheckPath ?? built.project.healthcheckPath;
    // building → starting. Desde aquí cuenta el tiempo del healthcheck, no el del build.
    await db
      .update(deployment)
      .set({ status: 'starting', imageTag, healthcheckPath })
      .where(
        and(eq(deployment.id, deploymentId), inArray(deployment.status, ['building', 'starting'])),
      );
    await startRelease(
      deps,
      {
        projectId: built.project.id,
        deploymentId,
        imageTag,
        port: claimed.port,
        subdomain: built.project.subdomain,
        projectType: built.type,
        healthcheckPath,
        release: built.release,
      },
      sink,
    );
    sink.info(
      tr(
        `Deploy completado: ${built.project.subdomain}.${deps.config.baseDomain} sirve la versión nueva`,
        `Deploy complete: ${built.project.subdomain}.${deps.config.baseDomain} is serving the new version`,
      ),
    );
    outcome = { status: 'running', imageTag };
  } catch (error) {
    if (error instanceof DiscardedError) {
      sink.info(error.message);
      outcome = { status: 'discarded', reason: error.message };
    } else if (error instanceof CommitPendingError) {
      console.error(`[worker] deploy ${deploymentId}:`, error.message);
      sink.info(
        tr(
          'La ruta ya apunta a la versión nueva, pero no se pudo confirmar en la BD; se completará automáticamente',
          'The route already points to the new version, but it could not be confirmed in the database; it will be completed automatically',
        ),
      );
      outcome = { status: 'starting', imageTag: imageTag! };
    } else {
      // También el mensaje de error pasa por el ocultador antes de ir al log y a `deployment.error`.
      const message = sink.mask(
        error instanceof BuildError || error instanceof RuntimeError
          ? error.message
          : tr(
              'Error interno del worker (ver logs del worker)',
              'Internal worker error (see the worker logs)',
            ),
      );
      if (!(error instanceof BuildError || error instanceof RuntimeError)) {
        console.error(`[worker] deploy ${deploymentId}:`, error);
      }
      sink.info(tr(`Deploy fallido: ${message}`, `Deploy failed: ${message}`));
      outcome = { status: 'failed', error: message, imageTag };
    }
  } finally {
    clearTimeout(timer);
    // El directorio temporal se borra siempre (y, si el worker muere, en el barrido de arranque).
    if (workDir) await rm(workDir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }

  // Primero Postgres y después la marca final del stream: así, cuando un visor ve el final (o el
  // stream ya ha caducado), el log guardado en la BD está completo.
  await sink.flush();
  if (outcome.status === 'failed') {
    const { imageTag, error } = outcome;
    await withRetries(() =>
      db
        .update(deployment)
        .set({
          status: 'failed',
          // Si la imagen llegó a construirse se conserva la referencia (la imagen sigue en Docker).
          imageTag,
          error,
          log: sink.text(),
          finishedAt: new Date(),
        })
        // Nunca sobre uno en marcha: la reconciliación publicaría la página de «detenida».
        .where(
          and(
            eq(deployment.id, deploymentId),
            inArray(deployment.status, ['building', 'starting']),
          ),
        ),
    );
    // Alerta (Fase 6). El error ya pasó por el ocultador del log; el notificador nunca lanza, así que
    // un fallo de Discord no cambia el resultado del deploy.
    await deps.alerter?.notify({
      projectId: claimed.projectId,
      kind: 'deploy_failed',
      deploymentId,
      message: `${TRIGGER_TEXT[claimed.trigger] ?? 'deploy'}: ${outcome.error}`,
    });
  } else if (outcome.status === 'discarded') {
    // Descartado a propósito: se guarda el motivo para el historial, pero no es un fallo ni se avisa.
    const { reason } = outcome;
    await withRetries(() =>
      db
        .update(deployment)
        .set({ status: 'discarded', error: reason, log: sink.text(), finishedAt: new Date() })
        .where(eq(deployment.id, deploymentId)),
    );
  } else {
    // running: el estado ya lo puso la transacción del cambio de versión. starting: lo dejará la
    // recuperación. En ambos casos solo se guarda el log (si la BD responde).
    await db
      .update(deployment)
      .set({
        log: sink.text(),
        ...(outcome.status === 'running' ? { finishedAt: new Date() } : {}),
      })
      .where(eq(deployment.id, deploymentId))
      .catch(() => {});
  }
  await sink.end(outcome.status);
  return outcome.status;
}

interface Built {
  imageTag: string;
  project: ProjectRow;
  type: string;
  // Fase 9: release command de este deploy (null = no hay; nunca en un rollback ni en «Aplicar»).
  release: ReleaseSpec | null;
}

// Rollback: comprueba que la imagen de la versión de origen sigue en Docker y que es de ESTE proyecto
// (etiqueta launchpad.project): la BD podría estar manipulada y apuntar a la imagen de otro proyecto.
// El usuario sin privilegios se comprueba después, en startRelease, como en cualquier deploy.
async function assertWebhookStillAllowed(
  deps: PipelineDeps,
  projectId: string,
  deploymentId: string,
) {
  const [proj] = await deps.db
    .select({ autoDeploy: project.autoDeploy })
    .from(project)
    .where(eq(project.id, projectId));
  if (!proj) throw new BuildError(tr('El proyecto ya no existe', 'The project no longer exists'));
  if (!proj.autoDeploy) {
    throw new DiscardedError(
      tr(
        'Push descartado: el deploy automático está desactivado (por ejemplo, tras un rollback)',
        'Push discarded: automatic deploy is disabled (for example, after a rollback)',
      ),
    );
  }
  const others = await deps.db
    .select({ status: deployment.status })
    .from(deployment)
    .where(
      and(
        eq(deployment.projectId, projectId),
        ne(deployment.id, deploymentId),
        inArray(deployment.status, ['running', 'stopped']),
      ),
    );
  if (others.length > 0 && !others.some((row) => row.status === 'running')) {
    throw new DiscardedError(
      tr(
        'Push descartado: el proyecto está parado (se respeta la parada manual)',
        'Push discarded: the project is stopped (the manual stop is respected)',
      ),
    );
  }
}

async function prepareRollback(
  deps: PipelineDeps,
  claimed: {
    id: string;
    projectId: string;
    imageTag: string | null;
    type: ProjectRow['type'] | null;
    sourceDeploymentId: string | null;
    trigger: string;
  },
  sink: LogSink,
): Promise<Built> {
  const [proj] = await deps.db.select().from(project).where(eq(project.id, claimed.projectId));
  if (!proj) throw new BuildError(tr('El proyecto ya no existe', 'The project no longer exists'));
  if (!claimed.imageTag)
    throw new BuildError(
      tr('La versión de origen no tiene imagen', 'The source version has no image'),
    );
  if (claimed.trigger === 'rollback') await warnReleasesSince(deps, claimed, sink);
  const source = claimed.sourceDeploymentId?.slice(0, 8);
  sink.info(
    claimed.trigger === 'env'
      ? tr(
          `Aplicando las variables actuales a la versión ${source}: misma imagen ${claimed.imageTag} (sin clonar ni construir)`,
          `Applying the current variables to version ${source}: same image ${claimed.imageTag} (no clone or build)`,
        )
      : tr(
          `Rollback a la versión ${source}: imagen ${claimed.imageTag} (sin clonar ni construir)`,
          `Rollback to version ${source}: image ${claimed.imageTag} (no clone or build)`,
        ),
  );
  const image = await deps.docker
    .getImage(claimed.imageTag)
    .inspect()
    .catch(() => null);
  if (!image) {
    throw new BuildError(
      tr(
        `La imagen ${claimed.imageTag} ya no existe en Docker: no se puede volver a esa versión`,
        `Image ${claimed.imageTag} no longer exists in Docker: cannot go back to that version`,
      ),
    );
  }
  if (image.Config.Labels?.['launchpad.project'] !== proj.id) {
    throw new BuildError(
      tr(
        'La imagen no pertenece a este proyecto: rollback rechazado',
        'The image does not belong to this project: rollback rejected',
      ),
    );
  }
  await deps.db
    .update(deployment)
    .set({ status: 'starting' })
    .where(and(eq(deployment.id, claimed.id), eq(deployment.status, 'building')));
  // Ni el rollback ni «Aplicar variables» ejecutan el release command: la imagen ya pasó por él.
  return {
    imageTag: claimed.imageTag,
    project: proj,
    type: claimed.type ?? proj.type,
    release: null,
  };
}

// Fase 9: si después de la versión de destino se ejecutó algún release (migraciones), la BD puede tener un
// esquema más nuevo que el código al que se vuelve. El rollback NO deshace migraciones: se avisa en el log.
async function warnReleasesSince(
  deps: PipelineDeps,
  claimed: { projectId: string; sourceDeploymentId: string | null },
  sink: LogSink,
) {
  if (!claimed.sourceDeploymentId) return;
  const [source] = await deps.db
    .select({ createdAt: deployment.createdAt })
    .from(deployment)
    .where(eq(deployment.id, claimed.sourceDeploymentId));
  if (!source) return;
  const later = await deps.db
    .select({ id: deployment.id })
    .from(deployment)
    .where(
      and(
        eq(deployment.projectId, claimed.projectId),
        eq(deployment.releaseStatus, 'succeeded'),
        gt(deployment.createdAt, source.createdAt),
      ),
    );
  if (later.length > 0) {
    sink.info(
      tr(
        `AVISO: después de esta versión se ejecutaron ${later.length} release(s) (por ejemplo, migraciones). El rollback no las deshace: la BD puede tener un esquema más nuevo que esta versión.`,
        `WARNING: after this version, ${later.length} release(s) were run (for example, migrations). The rollback does not undo them: the database may have a newer schema than this version.`,
      ),
    );
  }
}

// Directorio del build: <BUILD_ROOT>/lp-<deployId>-XXXXXX, con el clon en repo/ y el Dockerfile
// generado al lado, fuera del contexto del build.
async function prepareWorkDir(buildRoot: string, deploymentId: string): Promise<string> {
  await mkdir(buildRoot, { recursive: true });
  return mkdtemp(join(buildRoot, `lp-${deploymentId}-`));
}

async function runSteps(
  deps: PipelineDeps,
  claimed: { id: string; projectId: string; port: number },
  workDir: string,
  sink: LogSink,
  signal: AbortSignal,
  projectEnv: ProjectEnv,
): Promise<Built> {
  const { db } = deps;
  const clone = deps.clone ?? cloneRepo;
  const build = deps.build ?? buildImage;
  const timeoutMessage = tr(
    `Tiempo máximo del deploy superado (${Math.round(deps.timeoutMs / 1000)} s)`,
    `Deploy time limit exceeded (${Math.round(deps.timeoutMs / 1000)} s)`,
  );

  const [proj] = await db.select().from(project).where(eq(project.id, claimed.projectId));
  if (!proj) throw new BuildError(tr('El proyecto ya no existe', 'The project no longer exists'));
  const { repoUrl, branch } = validateSource(proj);
  const token = repoToken(deps, proj);
  if (token) {
    // Por si git o un mensaje propio lo repitieran: el token (y su forma en la cabecera) se ocultan.
    sink.addSecrets([
      { name: 'REPO_TOKEN', value: token },
      {
        name: 'REPO_TOKEN',
        value: Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64'),
      },
    ]);
  }

  const repoDir = join(workDir, 'repo');
  sink.info(
    tr(
      `Clonando ${repoUrl} (rama ${branch})${token ? tr(' con el token del repo privado', ' with the private repo token') : ''}`,
      `Cloning ${repoUrl} (branch ${branch})${token ? tr(' con el token del repo privado', ' with the private repo token') : ''}`,
    ),
  );
  const cloned = await clone(repoUrl, branch, repoDir, (line) => sink.line(line), signal, token);
  if (cloned.aborted) throw new BuildError(timeoutMessage);
  if (cloned.code !== 0) {
    throw new BuildError(
      token
        ? tr(
            `No se pudo clonar el repositorio privado. ¿Existe la rama "${branch}" y el token tiene acceso (Contents: Read-only) y no ha caducado?`,
            `Could not clone the private repository. Does branch "${branch}" exist, and does the token have access (Contents: Read-only) and not expired?`,
          )
        : tr(
            `No se pudo clonar el repositorio. ¿Existe, es público y tiene la rama "${branch}"? Si es privado, configura un token.`,
            `Could not clone the repository. Does it exist, is it public and does it have branch "${branch}"? If it is private, set up a token.`,
          ),
    );
  }

  const commit = await readCommit(repoDir);
  if (commit) {
    sink.info(`Commit ${commit.sha.slice(0, 7)}: ${commit.message}`);
    await db
      .update(deployment)
      .set({ commitSha: commit.sha, commitMessage: commit.message })
      .where(eq(deployment.id, claimed.id));
  }

  let detection;
  try {
    detection = await detectProject(repoDir);
  } catch (error) {
    if (error instanceof DetectionError) throw new BuildError(error.message);
    throw error;
  }
  await db.update(project).set({ type: detection.type }).where(eq(project.id, proj.id));
  // También en el deploy: un rollback a esta versión necesitará el tipo con el que se construyó.
  await db.update(deployment).set({ type: detection.type }).where(eq(deployment.id, claimed.id));
  sink.info(tr(`Tipo detectado: ${detection.type}`, `Detected type: ${detection.type}`));

  const buildVars: SecretValue[] = projectEnv.build;
  explainBuildVars(sink, detection, buildVars);
  // La imagen queda construida con esta versión de las variables de build (un rollback a ella también).
  await db
    .update(deployment)
    .set({ envBuildVersion: projectEnv.buildVersion })
    .where(eq(deployment.id, claimed.id));

  let dockerfile = join(repoDir, 'Dockerfile');
  // Fase 9: etapa elegida del Dockerfile. Se comprueba aquí (antes de un build de minutos) que existe.
  const { buildTarget, releaseTarget } = await resolveTargets(
    proj,
    detection.type,
    dockerfile,
    sink,
  );
  await db.update(deployment).set({ buildTarget }).where(eq(deployment.id, claimed.id));
  if (detection.type !== 'dockerfile') {
    dockerfile = join(workDir, 'Dockerfile.launchpad');
    // El puerto del DEPLOY (copiado del proyecto al crearlo): es el que quedará fijado en la imagen.
    const content = generateDockerfile(
      detection,
      claimed.port,
      buildVars.map((v) => v.name),
    );
    await writeFile(dockerfile, content);
    const ownIgnore = join(repoDir, '.dockerignore');
    const rules = (await isRegularFile(ownIgnore)) ? await readFile(ownIgnore, 'utf8') : null;
    await writeFile(`${dockerfile}.dockerignore`, dockerignoreFor(rules));
    sink.info(tr('Dockerfile generado por Launchpad:', 'Dockerfile generated by Launchpad:'));
    for (const line of content.trimEnd().split('\n')) sink.line(`    ${line}`);
  }

  const imageTag = imageTagFor(proj.id, claimed.id);
  sink.info(tr(`Construyendo la imagen ${imageTag}`, `Building image ${imageTag}`));
  const built = await build({
    contextDir: repoDir,
    dockerfile,
    tag: imageTag,
    target: buildTarget,
    labels: { 'launchpad.project': proj.id, 'launchpad.deployment': claimed.id },
    buildVars,
    onLine: (line) => sink.line(line),
    signal,
  });
  if (built.aborted) throw new BuildError(timeoutMessage);
  if (built.code !== 0)
    throw new BuildError(
      tr(
        `El build de la imagen falló (código ${built.code})`,
        `The image build failed (code ${built.code})`,
      ),
    );

  // Comprobación final: la imagen existe en el Docker local.
  try {
    await deps.docker.getImage(imageTag).inspect();
  } catch {
    throw new BuildError(
      tr(
        'El build terminó pero la imagen no aparece en Docker',
        'The build finished but the image does not show up in Docker',
      ),
    );
  }

  // Fase 9: release command. Con release target, su imagen se construye del MISMO commit y contexto, con la
  // otra etapa (BuildKit reutiliza las etapas comunes de la caché). Sin él, se usa la imagen de la app.
  let release: ReleaseSpec | null = null;
  if (releaseTarget || proj.releaseCommand) {
    let command: string[] | null = null;
    if (proj.releaseCommand) {
      const parsed = releaseCommandSchema.safeParse(proj.releaseCommand);
      if (!parsed.success)
        throw new BuildError(
          tr(
            'Release command inválido: se rechaza el deploy',
            'Invalid release command: deploy rejected',
          ),
        );
      command = parsed.data;
    }
    const timeout = releaseTimeoutSchema.safeParse(proj.releaseTimeoutSeconds);
    if (!timeout.success)
      throw new BuildError(
        tr(
          'Timeout del release inválido: se rechaza el deploy',
          'Invalid release timeout: deploy rejected',
        ),
      );
    let releaseImage = imageTag;
    if (releaseTarget) {
      releaseImage = releaseImageTagFor(proj.id, claimed.id);
      sink.info(
        tr(
          `Construyendo la imagen de release ${releaseImage} (etapa ${releaseTarget})`,
          `Building release image ${releaseImage} (stage ${releaseTarget})`,
        ),
      );
      const builtRelease = await build({
        contextDir: repoDir,
        dockerfile,
        tag: releaseImage,
        target: releaseTarget,
        labels: {
          'launchpad.project': proj.id,
          'launchpad.deployment': claimed.id,
          'launchpad.image': 'release',
        },
        buildVars,
        onLine: (line) => sink.line(line),
        signal,
      });
      if (builtRelease.aborted) throw new BuildError(timeoutMessage);
      if (builtRelease.code !== 0) {
        throw new BuildError(
          tr(
            `El build de la imagen de release falló (código ${builtRelease.code})`,
            `The release image build failed (code ${builtRelease.code})`,
          ),
        );
      }
    }
    release = { imageTag: releaseImage, command, timeoutSeconds: timeout.data };
    await db
      .update(deployment)
      .set({ releaseTarget, releaseCommand: command })
      .where(eq(deployment.id, claimed.id));
  }
  return { imageTag, project: proj, type: detection.type, release };
}

// Etapa del Dockerfile que se construye (Fase 9). El worker no se fía de la BD: revalida el nombre con el
// mismo esquema que la API y comprueba en el Dockerfile clonado que la etapa existe; si no, el deploy falla
// con las etapas disponibles en vez de con el error crudo de BuildKit.
export async function resolveTargets(
  proj: Pick<ProjectRow, 'buildTarget' | 'releaseTarget'>,
  type: string,
  dockerfile: string,
  sink: { info(message: string): void },
): Promise<{ buildTarget: string | null; releaseTarget: string | null }> {
  const wanted = [
    { label: 'build target', value: proj.buildTarget },
    { label: 'release target', value: proj.releaseTarget },
  ];
  if (wanted.every((w) => !w.value)) return { buildTarget: null, releaseTarget: null };
  const resolved: (string | null)[] = [];
  let stages: string[] | null = null;
  for (const { label, value } of wanted) {
    if (!value) {
      resolved.push(null);
      continue;
    }
    if (type !== 'dockerfile') {
      throw new BuildError(
        tr(
          `El ${label} solo se puede usar con un Dockerfile propio (este proyecto usa una plantilla de Launchpad)`,
          `The ${label} can only be used with your own Dockerfile (this project uses a Launchpad template)`,
        ),
      );
    }
    const parsed = stageNameSchema.safeParse(value);
    if (!parsed.success)
      throw new BuildError(
        tr(
          `El ${label} es inválido: se rechaza el build`,
          `The ${label} is invalid: build rejected`,
        ),
      );
    stages ??= parseDockerfileStages(await readFile(dockerfile, 'utf8'));
    if (!hasStage(stages, parsed.data)) {
      throw new BuildError(
        tr(
          `El Dockerfile no tiene la etapa "${parsed.data}" (etapas con nombre: ${stages.join(', ') || 'ninguna'})`,
          `The Dockerfile has no stage "${parsed.data}" (named stages: ${stages.join(', ') || 'ninguna'})`,
        ),
      );
    }
    resolved.push(parsed.data);
  }
  const [buildTarget = null, releaseTarget = null] = resolved;
  if (buildTarget)
    sink.info(tr(`Etapa del Dockerfile: ${buildTarget}`, `Dockerfile stage: ${buildTarget}`));
  if (releaseTarget)
    sink.info(
      tr(
        `Etapa de la imagen de release: ${releaseTarget}`,
        `Release image stage: ${releaseTarget}`,
      ),
    );
  return { buildTarget, releaseTarget };
}

// Qué pasa con las variables de build según el tipo de proyecto (solo nombres, nunca valores).
function explainBuildVars(
  sink: LogSink,
  detection: Awaited<ReturnType<typeof detectProject>>,
  buildVars: readonly SecretValue[],
) {
  if (buildVars.length === 0) return;
  const names = buildVars.map((v) => v.name).join(', ');
  if (detection.type === 'dockerfile') {
    sink.info(
      tr(
        `Variables de build: ${names}. Tu Dockerfile solo recibe las que declare con ARG <NOMBRE>.`,
        `Build variables: ${names}. Your Dockerfile only receives the ones it declares with ARG <NAME>.`,
      ),
    );
  } else if (detection.type === 'node' && detection.hasBuild) {
    sink.info(
      tr(
        `Variables de build: ${names} (disponibles durante \`run build\`)`,
        `Build variables: ${names} (available during \`run build\`)`,
      ),
    );
  } else {
    sink.info(
      tr(
        `AVISO: el proyecto tiene variables de build (${names}), pero no tiene paso de build: no se usan`,
        `WARNING: the project has build variables (${names}), but no build step: they are not used`,
      ),
    );
  }
}

// Token de GitHub del repo privado, descifrado justo antes de clonar (Fase 5b). null = repo público.
// El worker no se fía de la BD: vuelve a validar el formato (el token acaba en una cabecera HTTP; un salto
// de línea permitiría inyectar otras cabeceras).
function repoToken(deps: PipelineDeps, proj: ProjectRow): string | null {
  if (!proj.repoTokenEnc) return null;
  if (!deps.keys) {
    throw new BuildError(
      tr(
        'El proyecto tiene token de repo privado, pero el worker no tiene MASTER_KEY',
        'The project has a private repo token, but the worker has no MASTER_KEY',
      ),
    );
  }
  let token: string;
  try {
    token = decrypt(deps.keys, proj.repoTokenEnc, repoTokenAad(proj.id));
  } catch {
    throw new BuildError(
      tr(
        'No se pudo descifrar el token del repo privado (¿MASTER_KEY distinta o dato manipulado?)',
        'Could not decrypt the private repo token (different MASTER_KEY or tampered data?)',
      ),
    );
  }
  if (!GITHUB_TOKEN_REGEX.test(token)) {
    throw new BuildError(
      tr(
        'El token del repo privado no tiene un formato válido: se rechaza el build',
        'The private repo token does not have a valid format: build rejected',
      ),
    );
  }
  return token;
}
