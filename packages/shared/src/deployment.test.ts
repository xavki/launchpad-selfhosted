import { describe, expect, it } from 'vitest';
import {
  imageTagFor,
  isActiveStatus,
  isFinishedStatus,
  logEntryFromFields,
  logEntryToFields,
} from './deployment';

describe('entradas del stream de logs', () => {
  it('ida y vuelta de una línea y de la marca final', () => {
    const line = { type: 'line', line: 'Step 1/3 : FROM node:24-alpine' } as const;
    const end = { type: 'end', status: 'built' } as const;
    expect(logEntryFromFields(logEntryToFields(line))).toEqual(line);
    expect(logEntryFromFields(logEntryToFields(end))).toEqual(end);
  });

  it('una línea vacía sigue siendo una línea', () => {
    expect(logEntryFromFields(['type', 'line', 'line', ''])).toEqual({ type: 'line', line: '' });
  });

  it('descarta entradas desconocidas o con un estado inválido', () => {
    expect(logEntryFromFields(['type', 'otro'])).toBeNull();
    expect(logEntryFromFields(['type', 'end', 'status', 'hacked'])).toBeNull();
    expect(logEntryFromFields([])).toBeNull();
  });
});

describe('estados', () => {
  it('activos y terminados', () => {
    expect(isActiveStatus('queued')).toBe(true);
    expect(isActiveStatus('building')).toBe(true);
    expect(isActiveStatus('built')).toBe(false);
    // Una versión arrancando bloquea otro deploy.
    expect(isActiveStatus('starting')).toBe(true);
    expect(isActiveStatus('running')).toBe(false);
    expect(isFinishedStatus('running')).toBe(true);
    expect(isFinishedStatus('stopped')).toBe(true);
    expect(isFinishedStatus('starting')).toBe(false);
    expect(isFinishedStatus('built')).toBe(true);
    expect(isFinishedStatus('failed')).toBe(true);
    expect(isFinishedStatus('building')).toBe(false);
  });
});

it('el tag de imagen usa el id del proyecto y el del deploy', () => {
  expect(imageTagFor('p-1', 'd-2')).toBe('launchpad/p-1:d-2');
});
