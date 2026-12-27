// Idioma de los textos que ve el usuario. Inglés por defecto y español como alternativa.
//   Panel: el que se haya elegido en él y, si no, el del navegador.
//   API, worker y scripts: la variable de entorno LAUNCHPAD_LANG («en» o «es»). La API, además,
//   responde a cada petición en el idioma que pida el panel (ver apps/api/src/lib/language.ts).

export type Lang = 'en' | 'es';

export const LANG_STORAGE_KEY = 'launchpad-lang';

export function parseLang(value: string | null | undefined): Lang | null {
  const code = value?.trim().slice(0, 2).toLowerCase();
  return code === 'en' || code === 'es' ? code : null;
}

interface Globals {
  document?: unknown;
  localStorage?: { getItem(key: string): string | null };
  navigator?: { language?: string };
  process?: { env: Record<string, string | undefined> };
}

export function defaultLang(): Lang {
  const g = globalThis as unknown as Globals;
  // Node también tiene `navigator`: solo cuenta si hay un documento, es decir, en el navegador.
  if (g.document === undefined) return parseLang(g.process?.env.LAUNCHPAD_LANG) ?? 'en';
  let saved: string | null = null;
  try {
    saved = g.localStorage?.getItem(LANG_STORAGE_KEY) ?? null;
  } catch {
    // Almacenamiento bloqueado: se usa el idioma del navegador.
  }
  return parseLang(saved) ?? parseLang(g.navigator?.language) ?? 'en';
}

let provider: () => Lang = defaultLang;

export function setLangProvider(next: () => Lang): void {
  provider = next;
}

export function getLang(): Lang {
  return provider();
}

export function tr(es: string, en: string): string {
  return provider() === 'es' ? es : en;
}
