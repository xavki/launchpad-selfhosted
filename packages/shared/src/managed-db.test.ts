import { describe, expect, it } from 'vitest';
import {
  confirmDeleteSchema,
  createDatabaseSchema,
  databaseUrl,
  DB_FLAVORS,
  flavorImageMajor,
  isAllowedDbImage,
  MANAGED_DB_FLAVORS,
  MANAGED_DB_PGVECTOR_IMAGE,
  detectDumpFormat,
  dumpVersionIssue,
  dumpVersions,
  maskedDatabaseUrl,
  parseCustomDumpHeader,
  pgMajor,
  restoreErrorHint,
  updateDatabaseSchema,
} from './managed-db';

const ID = '11111111-1111-4111-8111-111111111111';

// Cabecera de un dump -Fc (formato 1.16, como pg_dump 17/18) con las versiones indicadas.
function header(from: string, by: string, version = [1, 16, 0]): Uint8Array {
  const bytes: number[] = [...Buffer.from('PGDMP'), ...version, 4, 8, 1];
  const int = (v: number) =>
    bytes.push(0, v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >> 24) & 255);
  const str = (s: string) => {
    int(s.length);
    bytes.push(...Buffer.from(s));
  };
  if (version[1]! >= 15) bytes.push(0);
  else int(-1);
  for (const v of [0, 0, 3, 26, 10, 126, 0]) int(v);
  str('nebula');
  str(from);
  str(by);
  return Uint8Array.from(bytes);
}

describe('URL de la BD', () => {
  it('apunta al contenedor de la BD; la enmascarada nunca lleva la contraseña', () => {
    expect(databaseUrl(ID, 'abc_-123')).toBe(`postgres://app:abc_-123@lp-db-${ID}:5432/app`);
    expect(maskedDatabaseUrl(ID)).toBe(`postgres://app:••••••@lp-db-${ID}:5432/app`);
  });
});

describe('esquemas', () => {
  it('nombre de la variable: por defecto DATABASE_URL; los reservados no', () => {
    expect(createDatabaseSchema.parse({})).toEqual({
      inject: true,
      flavor: 'postgres',
      envName: 'DATABASE_URL',
    });
    for (const envName of ['PORT', 'LP_X', 'LAUNCHPAD_DB', 'LD_PRELOAD', '9X', 'a-b']) {
      expect(createDatabaseSchema.safeParse({ envName }).success, envName).toBe(false);
    }
    expect(updateDatabaseSchema.safeParse({}).success).toBe(false);
    expect(createDatabaseSchema.safeParse({ inject: true, extra: 1 }).success).toBe(false);
  });

  it('borrar exige el nombre y decidir la copia final', () => {
    expect(confirmDeleteSchema.safeParse({ confirmName: 'x' }).success).toBe(false);
    expect(confirmDeleteSchema.safeParse({ confirmName: 'x', finalBackup: true }).success).toBe(
      true,
    );
  });
});

describe('versiones de los dumps', () => {
  it('lee la cabecera de un dump -Fc sin Postgres', () => {
    expect(parseCustomDumpHeader(header('17.12', '17.12'))).toEqual({
      from: 17,
      by: 17,
      archive: '1.16.0',
    });
    expect(parseCustomDumpHeader(header('16.4', '18.1'))).toMatchObject({ from: 16, by: 18 });
    // Formato antiguo (1.14, compresión como entero).
    expect(parseCustomDumpHeader(header('15.2', '15.2', [1, 14, 0]))).toMatchObject({
      from: 15,
      by: 15,
    });
    expect(parseCustomDumpHeader(Uint8Array.from(Buffer.from('no es un dump')))).toBeNull();
    expect(parseCustomDumpHeader(header('17.1', '17.1').subarray(0, 20))).toMatchObject({
      from: null,
    });
  });

  it('lee los comentarios de un SQL plano y la salida de pg_restore --list', () => {
    expect(
      dumpVersions('-- Dumped from database version 16.3\n-- Dumped by pg_dump version 17.2'),
    ).toEqual({ from: 16, by: 17 });
    expect(
      dumpVersions(
        ';     Dumped from database version: 17.12\n;     Dumped by pg_dump version: 17.12',
      ),
    ).toEqual({ from: 17, by: 17 });
    expect(dumpVersions('SELECT 1;')).toEqual({ from: null, by: null });
  });

  it('una versión mayor MÁS NUEVA que la BD (17) se rechaza con un mensaje claro; igual o anterior, no', () => {
    expect(dumpVersionIssue({ from: 18, by: 18 })).toMatch(
      /PostgreSQL 18 y la BD gestionada es PostgreSQL 17/,
    );
    expect(dumpVersionIssue({ from: 17, by: 18 })).toMatch(/PostgreSQL 18/);
    expect(dumpVersionIssue({ from: 17, by: 17 })).toBeNull();
    expect(dumpVersionIssue({ from: 14, by: 16 })).toBeNull();
    expect(dumpVersionIssue({ from: null, by: null })).toBeNull();
    expect(pgMajor('17.12')).toBe(17);
    expect(pgMajor(null)).toBeNull();
  });
});

describe('formato del fichero', () => {
  it('custom por la cabecera, SQL plano por su texto; cualquier otra cosa, no', () => {
    expect(detectDumpFormat(header('17.1', '17.1'))).toBe('custom');
    expect(detectDumpFormat(Buffer.from('--\n-- PostgreSQL database dump\n'))).toBe('plain');
    expect(detectDumpFormat(Buffer.from('SET statement_timeout = 0;'))).toBe('plain');
    expect(detectDumpFormat(Buffer.from('\\connect app\n'))).toBe('plain');
    expect(detectDumpFormat(Buffer.from([0x50, 0x4b, 3, 4, 0, 0]))).toBeNull(); // un zip
    expect(detectDumpFormat(Buffer.from('hola, esto es un texto cualquiera'))).toBeNull();
    expect(detectDumpFormat(Buffer.alloc(0))).toBeNull();
  });
});

describe('pista cuando el dump necesita superusuario', () => {
  it.each([
    'ERROR:  must be owner of table t',
    'ERROR:  must be able to SET ROLE "postgres"',
    'ERROR:  must be member of role "postgres"',
    'ALTER TABLE public.t OWNER TO postgres;',
    'ERROR:  role "nebula" does not exist',
    'ERROR:  permission denied to create extension "x"',
  ])('%s → explica cómo generar el dump', (stderr) => {
    const hint = restoreErrorHint(stderr);
    expect(hint).toMatch(/pg_dump -Fc --no-owner --no-acl/);
  });

  it('otros errores no llevan la pista', () => {
    expect(restoreErrorHint('ERROR:  syntax error at or near "x"')).toBeNull();
  });
});

describe('Fase 9d: tipos de BD', () => {
  it('las dos imágenes del catálogo son PostgreSQL 17, fijadas por digest, de su repositorio', () => {
    for (const flavor of DB_FLAVORS) {
      expect(isAllowedDbImage(flavor, MANAGED_DB_FLAVORS[flavor].image)).toBe(true);
      expect(flavorImageMajor(flavor, MANAGED_DB_FLAVORS[flavor].image)).toBe(17);
    }
    expect(MANAGED_DB_FLAVORS.postgres.uid).toBe(70);
    expect(MANAGED_DB_FLAVORS.pgvector.uid).toBe(999);
    expect(MANAGED_DB_FLAVORS.pgvector.superuserExtensions).toEqual(['vector']);
  });

  it.each([
    ['la imagen del otro tipo', 'postgres', MANAGED_DB_PGVECTOR_IMAGE],
    ['la imagen del otro tipo', 'pgvector', MANAGED_DB_FLAVORS.postgres.image],
    ['sin digest', 'postgres', 'postgres:17.12-alpine'],
    ['otra versión mayor', 'postgres', `postgres:18.1-alpine@sha256:${'a'.repeat(64)}`],
    ['otro repositorio', 'pgvector', `evil/pgvector:0.8.7-pg17@sha256:${'a'.repeat(64)}`],
    ['pgvector de otra mayor', 'pgvector', `pgvector/pgvector:0.8.7-pg16@sha256:${'a'.repeat(64)}`],
  ] as const)('rechaza %s (%s)', (_caso, flavor, image) => {
    expect(isAllowedDbImage(flavor, image)).toBe(false);
  });

  it('acepta una imagen anterior del mismo tipo (aún sin actualizar)', () => {
    expect(
      isAllowedDbImage(
        'pgvector',
        'pgvector/pgvector:0.8.2-pg17-bookworm@sha256:feb68f4f15446397d8cac7f4fe48fe4586de83160d1fc48b46283312d1a33966',
      ),
    ).toBe(true);
  });

  it('el tipo por defecto al crear es postgres y solo se admiten los del catálogo', () => {
    expect(createDatabaseSchema.parse({}).flavor).toBe('postgres');
    expect(createDatabaseSchema.parse({ flavor: 'pgvector' }).flavor).toBe('pgvector');
    expect(createDatabaseSchema.safeParse({ flavor: 'timescale' }).success).toBe(false);
  });

  it('pista clara si se importa un dump con vector en una BD sin pgvector', () => {
    expect(
      restoreErrorHint(
        'ERROR:  extension "vector" is not available\nDETAIL: Could not open extension control file',
      ),
    ).toContain('PostgreSQL 17 + pgvector');
  });
});
