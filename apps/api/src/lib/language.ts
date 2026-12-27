import { AsyncLocalStorage } from 'node:async_hooks';
import { defaultLang, parseLang, setLangProvider, type Lang } from '@launchpad/shared';
import type { FastifyInstance, FastifyRequest, HookHandlerDoneFunction } from 'fastify';

// Cada petición se responde en el idioma que pide (el panel manda el suyo en Accept-Language). Fuera de
// una petición, o sin un idioma conocido, manda LAUNCHPAD_LANG.
const requestLang = new AsyncLocalStorage<Lang>();
setLangProvider(() => requestLang.getStore() ?? defaultLang());

function useRequestLang(
  request: FastifyRequest,
  _reply: unknown,
  done: HookHandlerDoneFunction,
): void {
  requestLang.run(parseLang(request.headers['accept-language']) ?? defaultLang(), done);
}

export function registerLanguage(app: FastifyInstance): void {
  app.addHook('onRequest', useRequestLang);
  // Leer el cuerpo puede perder el contexto: se vuelve a fijar antes de validar y de responder.
  app.addHook('preValidation', useRequestLang);
  app.addHook('preHandler', useRequestLang);
}
