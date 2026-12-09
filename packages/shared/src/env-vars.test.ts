import { describe, expect, it } from 'vitest';
import {
  createMasker,
  envVarNameIssue,
  envVarWarnings,
  importEnvSchema,
  parseDotenv,
  suggestedScope,
  upsertEnvVarSchema,
} from './env-vars';

describe('envVarNameIssue', () => {
  it('acepta nombres normales en ambos ámbitos', () => {
    for (const name of ['DATABASE_URL', 'VITE_API_URL', '_X', 'a1', 'NODE_ENV']) {
      expect(envVarNameIssue(name, 'runtime')).toBeNull();
      expect(envVarNameIssue(name, 'build')).toBeNull();
    }
  });

  it('rechaza formatos inválidos', () => {
    for (const name of ['', '1A', 'A-B', 'A B', 'Ñ', 'A=B', 'X'.repeat(129)]) {
      expect(envVarNameIssue(name, 'runtime')).not.toBeNull();
    }
    expect(envVarNameIssue('X'.repeat(128), 'runtime')).toBeNull();
  });

  it('rechaza los reservados sin distinguir mayúsculas', () => {
    for (const name of [
      'PORT',
      'port',
      'Hostname',
      'PATH',
      'HOME',
      'LD_PRELOAD',
      'launchpad_x',
      'LP_ID',
    ]) {
      expect(envVarNameIssue(name, 'runtime')).not.toBeNull();
      expect(envVarNameIssue(name, 'build')).not.toBeNull();
    }
  });

  it('en build rechaza además las variables que configuran docker y el sistema', () => {
    for (const name of [
      'DOCKER_HOST',
      'BUILDKIT_PROGRESS',
      'BUILDX_BUILDER',
      'TMPDIR',
      'SystemRoot',
    ]) {
      expect(envVarNameIssue(name, 'build')).not.toBeNull();
      expect(envVarNameIssue(name, 'runtime')).toBeNull();
    }
  });
});

describe('avisos', () => {
  it('propone build para prefijos públicos', () => {
    expect(suggestedScope('VITE_API_URL')).toBe('build');
    expect(suggestedScope('NEXT_PUBLIC_X')).toBe('build');
    expect(suggestedScope('DATABASE_URL')).toBe('runtime');
  });

  it('aviso fuerte si un secreto se marca como build, y menciona docker history', () => {
    const [warning] = envVarWarnings('VITE_STRIPE_SECRET_KEY', 'build');
    expect(warning?.code).toBe('BUILD_SECRET_NAME');
    expect(warning?.strong).toBe(true);
    expect(warning?.message).toContain('docker history');
    expect(envVarWarnings('DATABASE_URL', 'build')[0]?.code).toBe('BUILD_SECRET_NAME');
  });

  it('aviso fuerte si una variable de build no lleva prefijo público', () => {
    const [warning] = envVarWarnings('API_BASE', 'build');
    expect(warning?.code).toBe('BUILD_NOT_PUBLIC_PREFIX');
    expect(warning?.message).toContain('docker history');
  });

  it('sin avisos para una variable pública normal o un secreto runtime', () => {
    expect(envVarWarnings('VITE_API_URL', 'build')).toEqual([]);
    expect(envVarWarnings('STRIPE_SECRET', 'runtime', 14)).toEqual([]);
  });

  it('avisa de valores runtime demasiado cortos para ocultarlos', () => {
    expect(envVarWarnings('FLAG', 'runtime', 3).map((w) => w.code)).toEqual(['SHORT_VALUE']);
  });
});

describe('esquemas', () => {
  it('rechaza bytes NUL y valores de más de 32 KB', () => {
    expect(upsertEnvVarSchema.safeParse({ scope: 'runtime', value: 'a\0b' }).success).toBe(false);
    expect(
      upsertEnvVarSchema.safeParse({ scope: 'runtime', value: 'x'.repeat(32 * 1024 + 1) }).success,
    ).toBe(false);
    expect(
      upsertEnvVarSchema.safeParse({ scope: 'runtime', value: 'x'.repeat(32 * 1024) }).success,
    ).toBe(true);
    // 32 KB en bytes UTF-8, no en caracteres.
    expect(
      upsertEnvVarSchema.safeParse({ scope: 'runtime', value: 'ñ'.repeat(16 * 1024 + 1) }).success,
    ).toBe(false);
  });

  it('los errores de validación no repiten el valor', () => {
    const result = upsertEnvVarSchema.safeParse({ scope: 'runtime', value: 'valor-secreto\0' });
    expect(JSON.stringify(result.error?.issues)).not.toContain('valor-secreto');
    const bad = importEnvSchema.safeParse({ content: 'S=valor-secreto', scopes: { S: 'otro' } });
    expect(JSON.stringify(bad.error?.issues)).not.toContain('valor-secreto');
  });

  it('rechaza ámbitos desconocidos y campos extra', () => {
    expect(upsertEnvVarSchema.safeParse({ scope: 'public', value: 'x' }).success).toBe(false);
    expect(upsertEnvVarSchema.safeParse({ scope: 'build', value: 'x', extra: 1 }).success).toBe(
      false,
    );
  });
});

describe('parseDotenv', () => {
  it('formatos habituales', () => {
    const { entries, errors } = parseDotenv(
      [
        '# comentario',
        '',
        'A=1',
        'export B=dos',
        'C = con espacios  ',
        'D=a=b=c',
        "E='literal $X \\n'",
        'F="linea1\\nlinea2 \\"q\\""',
        'G=valor # comentario',
        'H=sin#comentario',
        'I=${A}',
        'J=',
      ].join('\n'),
    );
    expect(errors).toEqual([]);
    expect(Object.fromEntries(entries.map((e) => [e.name, e.value]))).toEqual({
      A: '1',
      B: 'dos',
      C: 'con espacios',
      D: 'a=b=c',
      E: 'literal $X \\n',
      F: 'linea1\nlinea2 "q"',
      G: 'valor',
      H: 'sin#comentario',
      I: '${A}',
      J: '',
    });
  });

  it('CRLF de un pegado en Windows', () => {
    const { entries } = parseDotenv('A=1\r\nB="x"\r\n');
    expect(entries.map((e) => [e.name, e.value])).toEqual([
      ['A', '1'],
      ['B', 'x'],
    ]);
  });

  it('comillas dobles en varias líneas (clave PEM)', () => {
    const { entries, errors } = parseDotenv('KEY="-----BEGIN-----\nabc\n-----END-----"\nNEXT=1');
    expect(errors).toEqual([]);
    expect(entries[0]).toEqual({
      line: 1,
      name: 'KEY',
      value: '-----BEGIN-----\nabc\n-----END-----',
    });
    expect(entries[1]?.name).toBe('NEXT');
  });

  it('errores por número de línea, sin el valor', () => {
    const { errors } = parseDotenv(
      'OK=1\nsin-igual-secreto\n1BAD=valor-secreto\nQ="abierta-secreta',
    );
    expect(errors.map((e) => e.line)).toEqual([2, 3, 4]);
    expect(JSON.stringify(errors)).not.toContain('secret');
  });

  it('duplicados: gana el último y se avisa', () => {
    const result = parseDotenv('A=1\nB=2\nA=3');
    expect(result.entries.find((e) => e.name === 'A')?.value).toBe('3');
    expect(result.duplicates).toEqual(['A']);
  });
});

describe('createMasker', () => {
  it('oculta los valores y deja el resto', () => {
    const mask = createMasker([{ name: 'TOKEN', value: 'abc123secret' }]);
    expect(mask('auth abc123secret ok abc123secret')).toBe('auth [oculto:TOKEN] ok [oculto:TOKEN]');
    expect(mask('nada que ocultar')).toBe('nada que ocultar');
  });

  it('no oculta valores cortos', () => {
    const mask = createMasker([{ name: 'FLAG', value: 'true' }]);
    expect(mask('flag=true')).toBe('flag=true');
  });

  it('valores con varias líneas: cada línea por separado', () => {
    const mask = createMasker([
      { name: 'PEM', value: '-----BEGIN KEY-----\nMIIEvQIBADANBg\n-----END KEY-----' },
    ]);
    expect(mask('MIIEvQIBADANBg')).toBe('[oculto:PEM]');
  });

  it('el valor más largo gana si uno contiene a otro', () => {
    const mask = createMasker([
      { name: 'SHORT', value: 'secret' },
      { name: 'LONG', value: 'secret-extended' },
    ]);
    expect(mask('x secret-extended y secret')).toBe('x [oculto:LONG] y [oculto:SHORT]');
  });
});
