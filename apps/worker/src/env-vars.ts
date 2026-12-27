import { tr } from '@launchpad/shared';
import { eq } from 'drizzle-orm';
import { project, projectEnvVar, type Db } from '@launchpad/db';
import { envVarNameIssue, type EnvVarScope, type SecretValue } from '@launchpad/shared';
import { decrypt, envVarAad, type Keyring } from '@launchpad/shared/crypto';

// Variables de un proyecto, descifradas en el momento de usarlas (Fase 5):
// - runtime: al crear el contenedor (startRelease), van a su `Env`.
// - build: al construir, como build args (el valor viaja en el entorno del proceso docker, nunca en
//   sus argumentos).
// Nunca se guardan descifradas ni se escriben en logs. Si UNA variable falla al descifrar, falla todo:
// jamás se arranca ni se construye con un entorno incompleto.

export class EnvLoadError extends Error {}

export interface ProjectEnv {
  runtime: SecretValue[];
  build: SecretValue[];
  // Contadores de cambios del proyecto en el momento de leer (ver la migración 0004).
  runtimeVersion: number;
  buildVersion: number;
}

export async function loadProjectEnv(
  db: Db,
  keys: Keyring | null,
  projectId: string,
): Promise<ProjectEnv> {
  // Variables y contadores en UNA consulta: una sola sentencia de Postgres ve una foto consistente, así
  // que nunca se mezclan las variables de antes de un cambio con el contador de después (la API cambia
  // ambos en la misma transacción).
  const joined = await db
    .select({
      runtimeVersion: project.envRuntimeVersion,
      buildVersion: project.envBuildVersion,
      variable: projectEnvVar,
    })
    .from(project)
    .leftJoin(projectEnvVar, eq(projectEnvVar.projectId, project.id))
    .where(eq(project.id, projectId));
  const first = joined[0];
  if (!first)
    throw new EnvLoadError(tr('El proyecto ya no existe', 'The project no longer exists'));
  const rows = joined.flatMap((row) => (row.variable ? [row.variable] : []));

  const env: ProjectEnv = {
    runtime: [],
    build: [],
    runtimeVersion: first.runtimeVersion,
    buildVersion: first.buildVersion,
  };
  if (rows.length === 0) return env;
  if (!keys) {
    throw new EnvLoadError(
      tr(
        'El proyecto tiene variables de entorno, pero el worker no tiene MASTER_KEY',
        'The project has environment variables, but the worker has no MASTER_KEY',
      ),
    );
  }
  for (const row of rows) {
    // El worker no se fía de la BD: vuelve a validar el nombre en su ámbito (por ejemplo, que una
    // variable de build no pise DOCKER_HOST en el entorno del proceso docker).
    if (envVarNameIssue(row.name, row.scope as EnvVarScope)) {
      throw new EnvLoadError(
        tr(
          `La variable ${row.name} tiene un nombre no permitido`,
          `Variable ${row.name} has a name that is not allowed`,
        ),
      );
    }
    let value: string;
    try {
      value = decrypt(keys, row.valueEnc, envVarAad(projectId, row.scope, row.name));
    } catch {
      // Solo el nombre: ni el valor ni el texto cifrado.
      throw new EnvLoadError(
        tr(
          `No se pudo descifrar la variable ${row.name} (¿MASTER_KEY distinta o dato manipulado?)`,
          `Could not decrypt variable ${row.name} (different MASTER_KEY or tampered data?)`,
        ),
      );
    }
    env[row.scope].push({ name: row.name, value });
  }
  return env;
}
