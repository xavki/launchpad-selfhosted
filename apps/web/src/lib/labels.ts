import { tr } from '@launchpad/shared';
import type { ContainerHealth, DbOperation, ProjectType } from '@launchpad/shared';

// Nombres en español de los códigos que devuelve la API. Con Record, un código nuevo sin nombre no compila.

export const PROJECT_TYPE_LABELS: Record<ProjectType, string> = {
  unknown: tr('Sin detectar', 'Not detected'),
  dockerfile: 'Dockerfile',
  node: 'Node.js',
  static: tr('Estático', 'Static'),
  python: 'Python',
};

export const HEALTH_LABELS: Record<ContainerHealth, string> = {
  healthy: tr('Sano', 'Healthy'),
  unhealthy: tr('No sano', 'Unhealthy'),
  starting: tr('Arrancando', 'Starting'),
  none: tr('Sin healthcheck', 'No healthcheck'),
};

export const DB_OPERATION_LABELS: Record<DbOperation, string> = {
  backup: tr('Haciendo una copia', 'Backing up'),
  restore: tr('Restaurando', 'Restoring'),
  import: tr('Importando', 'Importing'),
  upgrade: tr('Actualizando', 'Upgrading'),
  rotate: tr('Rotando la contraseña', 'Rotating the password'),
};

// La salud y el estado de un contenedor los pone Docker: lo que no conozcamos se enseña tal cual.
export function healthLabel(health: string): string {
  return (HEALTH_LABELS as Record<string, string>)[health] ?? health;
}

const CONTAINER_STATES: Record<string, string> = {
  created: tr('Creado', 'Created'),
  running: tr('En marcha', 'Running'),
  paused: tr('En pausa', 'Paused'),
  restarting: tr('Reiniciando', 'Restarting'),
  removing: tr('Borrándose', 'Being removed'),
  exited: tr('Parado', 'Stopped'),
  dead: tr('Muerto', 'Dead'),
};

export function containerStateLabel(state: string): string {
  return CONTAINER_STATES[state] ?? state;
}
