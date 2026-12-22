import type { ContainerHealth, DbOperation, ProjectType } from '@launchpad/shared';

// Nombres en español de los códigos que devuelve la API. Con Record, un código nuevo sin nombre no compila.

export const PROJECT_TYPE_LABELS: Record<ProjectType, string> = {
  unknown: 'Sin detectar',
  dockerfile: 'Dockerfile',
  node: 'Node.js',
  static: 'Estático',
  python: 'Python',
};

export const HEALTH_LABELS: Record<ContainerHealth, string> = {
  healthy: 'Sano',
  unhealthy: 'No sano',
  starting: 'Arrancando',
  none: 'Sin healthcheck',
};

export const DB_OPERATION_LABELS: Record<DbOperation, string> = {
  backup: 'Haciendo una copia',
  restore: 'Restaurando',
  import: 'Importando',
  upgrade: 'Actualizando',
  rotate: 'Rotando la contraseña',
};

// La salud y el estado de un contenedor los pone Docker: lo que no conozcamos se enseña tal cual.
export function healthLabel(health: string): string {
  return (HEALTH_LABELS as Record<string, string>)[health] ?? health;
}

const CONTAINER_STATES: Record<string, string> = {
  created: 'Creado',
  running: 'En marcha',
  paused: 'En pausa',
  restarting: 'Reiniciando',
  removing: 'Borrándose',
  exited: 'Parado',
  dead: 'Muerto',
};

export function containerStateLabel(state: string): string {
  return CONTAINER_STATES[state] ?? state;
}
