import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cloneArgs, gitAuthEnv, GITHUB_PREFIX } from '../src/git';
import { runCommand } from '../src/run-command';

// Repo privado (Fase 5b): cómo viaja el token con git REAL. Dos servidores HTTP locales que solo
// registran la cabecera Authorization que reciben (no hace falta un repo de verdad: basta con la petición
// inicial de git). El clonado de producción solo admite HTTPS; aquí se permite http con `-c` SOLO en el test
// para poder levantar los servidores sin certificados.

const TOKEN = 'github_pat_' + 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6';
const EXPECTED = 'Basic ' + Buffer.from(`x-access-token:${TOKEN}`).toString('base64');

let origin: Server;
let other: Server;
const seen = { origin: [] as (string | null)[], other: [] as (string | null)[] };

function listen(server: Server): Promise<number> {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
  );
}

let originUrl = '';
let otherUrl = '';

beforeAll(async () => {
  other = http.createServer((req, res) => {
    seen.other.push(req.headers.authorization ?? null);
    res.writeHead(404);
    res.end();
  });
  const otherPort = await listen(other);
  otherUrl = `http://localhost:${otherPort}/`;
  // El "GitHub" falso redirige a OTRO host:puerto (como una redirección a un dominio ajeno).
  origin = http.createServer((req, res) => {
    seen.origin.push(req.headers.authorization ?? null);
    res.writeHead(302, { location: `${otherUrl.slice(0, -1)}${req.url}` });
    res.end();
  });
  originUrl = `http://127.0.0.1:${await listen(origin)}/`;
});
afterAll(() => {
  origin.close();
  other.close();
});

async function lsRemote(url: string, prefix: string) {
  const lines: string[] = [];
  const result = await runCommand(
    'git',
    [
      '-c',
      'protocol.http.allow=always',
      '-c',
      'http.followRedirects=initial',
      '-c',
      'credential.helper=',
      'ls-remote',
      '--',
      url,
    ],
    { env: gitAuthEnv(TOKEN, prefix), onLine: (line) => lines.push(line) },
  );
  return { code: result.code, output: lines.join('\n') };
}

describe('token de GitHub con git real', () => {
  it('llega al host configurado y NO se reenvía tras una redirección a otro host', async () => {
    seen.origin.length = 0;
    seen.other.length = 0;
    const { output } = await lsRemote(`${originUrl}usuario/privado.git`, originUrl);
    expect(seen.origin[0]).toBe(EXPECTED);
    expect(seen.other.length).toBeGreaterThan(0);
    expect(seen.other.every((h) => h === null)).toBe(true);
    // git no repite la cabecera ni el token en su salida.
    expect(output).not.toContain(TOKEN);
    expect(output).not.toContain(EXPECTED);
  });

  it('a una URL fuera del prefijo configurado no se le manda la cabecera', async () => {
    seen.other.length = 0;
    await lsRemote(`${otherUrl}usuario/privado.git`, originUrl);
    expect(seen.other.length).toBeGreaterThan(0);
    expect(seen.other.every((h) => h === null)).toBe(true);
  });

  it('en producción el prefijo es https://github.com/ y el token no va en los argumentos', () => {
    expect(GITHUB_PREFIX).toBe('https://github.com/');
    expect(gitAuthEnv(TOKEN).GIT_CONFIG_KEY_0).toBe('http.https://github.com/.extraHeader');
    expect(
      cloneArgs('https://github.com/usuario/privado', 'main', '/tmp/x').join(' '),
    ).not.toContain(TOKEN);
  });
});
