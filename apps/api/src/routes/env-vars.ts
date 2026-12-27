import { tr } from '@launchpad/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { deployment, project, projectEnvVar, type Db, type ProjectEnvVarRow } from '@launchpad/db';
import {
  ENV_VAR_LIMITS,
  envVarNameIssue,
  envVarNameSchema,
  envVarWarnings,
  importEnvSchema,
  parseDotenv,
  projectIdSchema,
  suggestedScope,
  upsertEnvVarSchema,
  utf8Bytes,
  type Deployment,
  type EnvVarInfo,
  type EnvVarScope,
  type EnvVarsResponse,
  type ImportEnvResponse,
  type ImportPreviewEntry,
} from '@launchpad/shared';
import {
  decrypt,
  DecryptError,
  encrypt,
  envVarAad,
  plaintextBytes,
  type Keyring,
} from '@launchpad/shared/crypto';
import { keyringFromEnv } from '../env';
import { createApplyDeployment } from '../lib/apply-deployment';
import { assertDatabaseNotBeingReplaced } from '../lib/deploy-guards';
import { envConflictError, managedDbEnvName } from './database';
import { HttpError, parseOrThrow } from '../lib/errors';
import { requireAuth } from './auth';

// Variables de entorno por proyecto (Fase 5).
//
// - Los valores se cifran aquí (AES-256-GCM, AAD con proyecto + ámbito + nombre) y solo los descifra el
//   worker al construir (build) o al crear el contenedor (runtime).
// - El valor de una variable runtime NUNCA sale de la API: ni en las respuestas ni en los logs. Las de
//   build sí se devuelven, porque son públicas por definición (acaban en la imagen y en el bundle).
// - Cada cambio incrementa el contador de su ámbito en el proyecto, en la misma transacción. Guardar no
//   aplica nada: el panel muestra «cambios sin aplicar» hasta el siguiente deploy o «Aplicar».

type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];
type StoredVar = Pick<ProjectEnvVarRow, 'name' | 'scope' | 'valueEnc'>;

function idParam(params: unknown): string {
  return parseOrThrow(projectIdSchema, (params as { id?: unknown }).id);
}

function nameParam(params: unknown): string {
  return parseOrThrow(envVarNameSchema, (params as { name?: unknown }).name);
}

function notFound(): HttpError {
  return new HttpError(404, 'NOT_FOUND', tr('Proyecto no encontrado', 'Project not found'));
}

function invalidName(message: string): HttpError {
  return new HttpError(400, 'VALIDATION_ERROR', tr('Datos inválidos', 'Invalid data'), [
    { path: 'name', message },
  ]);
}

// Bloquea la fila del proyecto hasta el final de la transacción: dos cambios simultáneos no pueden
// saltarse entre los dos los límites de número y tamaño.
async function lockProject(tx: Tx, projectId: string) {
  const [row] = await tx
    .select({ id: project.id })
    .from(project)
    .where(eq(project.id, projectId))
    .for('update');
  if (!row) throw notFound();
  return tx
    .select({
      name: projectEnvVar.name,
      scope: projectEnvVar.scope,
      valueEnc: projectEnvVar.valueEnc,
    })
    .from(projectEnvVar)
    .where(eq(projectEnvVar.projectId, projectId));
}

// Límites del conjunto final de variables (las existentes con los cambios aplicados).
function assertLimits(finalSet: Map<string, number>) {
  if (finalSet.size > ENV_VAR_LIMITS.perProject) {
    throw new HttpError(
      400,
      'ENV_LIMIT',
      tr(
        `Máximo ${ENV_VAR_LIMITS.perProject} variables por proyecto`,
        `Maximum ${ENV_VAR_LIMITS.perProject} variables per project`,
      ),
    );
  }
  let total = 0;
  for (const bytes of finalSet.values()) total += bytes;
  if (total > ENV_VAR_LIMITS.totalBytes) {
    throw new HttpError(
      400,
      'ENV_LIMIT',
      tr(
        `Las variables de un proyecto no pueden ocupar más de ${ENV_VAR_LIMITS.totalBytes / 1024} KB en total`,
        `A project's variables cannot take up more than ${ENV_VAR_LIMITS.totalBytes / 1024} KB in total`,
      ),
    );
  }
}

async function upsertVar(
  tx: Tx,
  keys: Keyring,
  projectId: string,
  name: string,
  scope: EnvVarScope,
  value: string,
) {
  const valueEnc = encrypt(keys.current, value, envVarAad(projectId, scope, name));
  await tx
    .insert(projectEnvVar)
    .values({ projectId, name, scope, valueEnc })
    .onConflictDoUpdate({
      target: [projectEnvVar.projectId, projectEnvVar.name],
      set: { scope, valueEnc, updatedAt: new Date() },
    });
}

async function bumpVersions(tx: Tx, projectId: string, scopes: Set<EnvVarScope>) {
  if (scopes.size === 0) return;
  await tx
    .update(project)
    .set({
      ...(scopes.has('runtime')
        ? { envRuntimeVersion: sql`${project.envRuntimeVersion} + 1` }
        : {}),
      ...(scopes.has('build') ? { envBuildVersion: sql`${project.envBuildVersion} + 1` } : {}),
    })
    .where(eq(project.id, projectId));
}

function toInfo(row: StoredVar & { updatedAt: Date }, buildValue: string | null): EnvVarInfo {
  return {
    name: row.name,
    scope: row.scope,
    // Solo las de build. Una runtime devuelve null SIEMPRE, aunque la API pueda descifrarla.
    value: row.scope === 'build' ? buildValue : null,
    warnings: envVarWarnings(row.name, row.scope, plaintextBytes(row.valueEnc)),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const envVarRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onRequest', requireAuth);

  function requireKeys(): Keyring {
    const keys = keyringFromEnv(app.env);
    if (!keys) {
      throw new HttpError(
        503,
        'MASTER_KEY_MISSING',
        tr(
          'Falta MASTER_KEY en el entorno de la API',
          'MASTER_KEY is missing from the API environment',
        ),
      );
    }
    return keys;
  }

  // Descifra una variable de build para mostrarla. Si falla (clave rotada sin script, BD manipulada),
  // se muestra sin valor en vez de romper la página.
  function buildValue(row: StoredVar, projectId: string): string | null {
    const keys = keyringFromEnv(app.env);
    if (!keys || row.scope !== 'build') return null;
    try {
      return decrypt(keys, row.valueEnc, envVarAad(projectId, row.scope, row.name));
    } catch {
      return null;
    }
  }

  app.get('/:id/env', async (request) => {
    const id = idParam(request.params);
    const [proj] = await app.db
      .select({ runtime: project.envRuntimeVersion, build: project.envBuildVersion })
      .from(project)
      .where(eq(project.id, id));
    if (!proj) throw notFound();
    const rows = await app.db
      .select()
      .from(projectEnvVar)
      .where(eq(projectEnvVar.projectId, id))
      .orderBy(asc(projectEnvVar.name));
    const [running] = await app.db
      .select({ runtime: deployment.envRuntimeVersion, build: deployment.envBuildVersion })
      .from(deployment)
      .where(and(eq(deployment.projectId, id), eq(deployment.status, 'running')));
    const body: EnvVarsResponse = {
      vars: rows.map((row) => toInfo(row, buildValue(row, id))),
      pending: {
        runtime: running !== undefined && (running.runtime ?? 0) !== proj.runtime,
        build: running !== undefined && (running.build ?? 0) !== proj.build,
      },
      running: running !== undefined,
    };
    return body;
  });

  // Crea o reemplaza una variable. Sin `value`, cambia solo el ámbito de una existente (se descifra y
  // se vuelve a cifrar con la AAD del ámbito nuevo).
  app.put('/:id/env/:name', async (request) => {
    const id = idParam(request.params);
    const name = nameParam(request.params);
    const input = parseOrThrow(upsertEnvVarSchema, request.body);
    const issue = envVarNameIssue(name, input.scope);
    if (issue) throw invalidName(issue);
    const keys = requireKeys();

    const saved = await app.db.transaction(async (tx) => {
      const vars = await lockProject(tx, id);
      // Fase 7: la BD gestionada ya inyecta una variable con ese nombre.
      if ((await managedDbEnvName(tx, id)) === name) throw envConflictError(name);
      const existing = vars.find((v) => v.name === name);
      let value = input.value;
      if (value === undefined) {
        if (!existing) {
          throw new HttpError(400, 'VALIDATION_ERROR', tr('Datos inválidos', 'Invalid data'), [
            { path: 'value', message: tr('Falta el valor', 'The value is missing') },
          ]);
        }
        try {
          value = decrypt(keys, existing.valueEnc, envVarAad(id, existing.scope, name));
        } catch (error) {
          if (!(error instanceof DecryptError)) throw error;
          throw new HttpError(
            409,
            'DECRYPT_FAILED',
            tr(
              'No se pudo descifrar el valor guardado: vuelve a introducirlo',
              'The saved value could not be decrypted: enter it again',
            ),
          );
        }
      }
      const finalSet = new Map(vars.map((v) => [v.name, plaintextBytes(v.valueEnc)]));
      finalSet.set(name, utf8Bytes(value));
      assertLimits(finalSet);
      await upsertVar(tx, keys, id, name, input.scope, value);
      await bumpVersions(tx, id, new Set([input.scope, ...(existing ? [existing.scope] : [])]));
      const [row] = await tx
        .select()
        .from(projectEnvVar)
        .where(and(eq(projectEnvVar.projectId, id), eq(projectEnvVar.name, name)));
      return { row: row!, value };
    });
    return toInfo(saved.row, saved.value);
  });

  app.delete('/:id/env/:name', async (request, reply) => {
    const id = idParam(request.params);
    const name = nameParam(request.params);
    await app.db.transaction(async (tx) => {
      await lockProject(tx, id);
      const [deleted] = await tx
        .delete(projectEnvVar)
        .where(and(eq(projectEnvVar.projectId, id), eq(projectEnvVar.name, name)))
        .returning({ scope: projectEnvVar.scope });
      if (!deleted)
        throw new HttpError(404, 'NOT_FOUND', tr('Variable no encontrada', 'Variable not found'));
      await bumpVersions(tx, id, new Set([deleted.scope]));
    });
    return reply.status(204).send();
  });

  // Importar un .env pegado en el panel. Primero vista previa (dryRun, sin escribir nada) y luego
  // confirmación. Las variables que ya existen se sobrescriben. La respuesta nunca incluye valores.
  app.post(
    '/:id/env/import',
    // 64 KB de texto pegado, más el JSON que lo envuelve (comillas y escapes).
    { bodyLimit: 4 * ENV_VAR_LIMITS.importBytes },
    async (request) => {
      const id = idParam(request.params);
      const input = parseOrThrow(importEnvSchema, request.body);
      const parsed = parseDotenv(input.content);

      const run = async (tx: Tx | null): Promise<ImportEnvResponse> => {
        const vars = tx
          ? await lockProject(tx, id)
          : await (async () => {
              const [proj] = await app.db
                .select({ id: project.id })
                .from(project)
                .where(eq(project.id, id));
              if (!proj) throw notFound();
              return app.db
                .select({
                  name: projectEnvVar.name,
                  scope: projectEnvVar.scope,
                  valueEnc: projectEnvVar.valueEnc,
                })
                .from(projectEnvVar)
                .where(eq(projectEnvVar.projectId, id));
            })();
        const existing = new Map(vars.map((v) => [v.name, v]));
        const entries: ImportPreviewEntry[] = parsed.entries.map((entry) => {
          const before = existing.get(entry.name);
          const scope = input.scopes[entry.name] ?? before?.scope ?? suggestedScope(entry.name);
          const bytes = utf8Bytes(entry.value);
          const issue =
            envVarNameIssue(entry.name, scope) ??
            (bytes > ENV_VAR_LIMITS.valueBytes
              ? tr(
                  `Máximo ${ENV_VAR_LIMITS.valueBytes / 1024} KB por valor`,
                  `Maximum ${ENV_VAR_LIMITS.valueBytes / 1024} KB per value`,
                )
              : null);
          return {
            line: entry.line,
            name: entry.name,
            scope,
            exists: before !== undefined,
            existingScope: before?.scope ?? null,
            issue,
            warnings: envVarWarnings(entry.name, scope, entry.value.length),
          };
        });
        const response: ImportEnvResponse = {
          dryRun: tx === null,
          entries,
          errors: parsed.errors,
          duplicates: parsed.duplicates,
          imported: 0,
        };
        if (!tx) return response;

        if (parsed.errors.length > 0 || entries.some((e) => e.issue !== null)) {
          throw new HttpError(
            400,
            'IMPORT_INVALID',
            tr(
              'Hay líneas con errores: corrígelas antes de importar',
              'Some lines have errors: fix them before importing',
            ),
          );
        }
        const dbEnv = await managedDbEnvName(tx, id);
        if (dbEnv && entries.some((e) => e.name === dbEnv)) throw envConflictError(dbEnv);
        if (entries.length === 0) {
          throw new HttpError(
            400,
            'IMPORT_EMPTY',
            tr('No hay ninguna variable que importar', 'There are no variables to import'),
          );
        }
        const finalSet = new Map(vars.map((v) => [v.name, plaintextBytes(v.valueEnc)]));
        for (const entry of parsed.entries) finalSet.set(entry.name, utf8Bytes(entry.value));
        assertLimits(finalSet);
        const keys = requireKeys();
        const scopes = new Set<EnvVarScope>();
        for (const [i, entry] of parsed.entries.entries()) {
          const scope = entries[i]!.scope;
          await upsertVar(tx, keys, id, entry.name, scope, entry.value);
          scopes.add(scope);
          const before = existing.get(entry.name);
          if (before) scopes.add(before.scope);
        }
        await bumpVersions(tx, id, scopes);
        return { ...response, imported: parsed.entries.length };
      };

      if (input.dryRun) return run(null);
      requireKeys();
      return app.db.transaction((tx) => run(tx));
    },
  );

  // «Aplicar»: vuelve a ejecutar la imagen en marcha con las variables runtime actuales, con el mismo
  // cambio sin caída que un deploy (contenedor nuevo, healthcheck, cambio de ruta, parar el viejo).
  // A diferencia del rollback, NO pausa el deploy automático. Las variables de build no cambian: están
  // grabadas en la imagen (para eso hace falta un deploy nuevo).
  app.post('/:id/env/apply', async (request, reply) => {
    const id = idParam(request.params);
    const [proj] = await app.db.select({ id: project.id }).from(project).where(eq(project.id, id));
    if (!proj) throw notFound();
    await assertDatabaseNotBeingReplaced(app.db, id);
    const created = await createApplyDeployment(app.db, id);
    if (!created)
      throw new HttpError(
        409,
        'NOT_RUNNING',
        tr('El proyecto no está en marcha', 'The project is not running'),
      );
    await enqueueOrFail(request, created.id);
    const { log, containerName, ...rest } = created;
    const body: Deployment = {
      ...rest,
      imageRemovedAt: null,
      createdAt: rest.createdAt.toISOString(),
      startedAt: null,
      finishedAt: null,
      runningAt: null,
      stoppedAt: null,
    };
    return reply.status(201).send(body);
  });

  async function enqueueOrFail(request: FastifyRequest, deploymentId: string) {
    try {
      await app.deployQueue.enqueue(deploymentId);
    } catch (error) {
      request.log.error(
        error,
        tr('no se pudo encolar «Aplicar variables»', 'could not enqueue «Apply variables»'),
      );
      await app.db
        .update(deployment)
        .set({
          status: 'failed',
          error: tr(
            'No se pudo encolar (cola no disponible)',
            'Could not enqueue (queue not available)',
          ),
          finishedAt: new Date(),
        })
        .where(eq(deployment.id, deploymentId));
      throw new HttpError(
        503,
        'QUEUE_UNAVAILABLE',
        tr(
          'La cola no está disponible. Reintenta en un momento.',
          'The queue is not available. Try again in a moment.',
        ),
      );
    }
  }
};
