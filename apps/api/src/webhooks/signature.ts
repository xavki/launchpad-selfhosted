import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Firma de los webhooks de GitHub: cabecera X-Hub-Signature-256 = "sha256=" + HMAC-SHA256 en hexadecimal
// del CUERPO tal cual llegó (bytes), con el secreto del webhook. Se calcula sobre el Buffer original,
// nunca sobre el JSON parseado y vuelto a serializar (cambiaría espacios y orden, y la firma no cuadraría;
// o peor, aceptaría cuerpos que no son los firmados).

const PREFIX = 'sha256=';
const HEX_SHA256 = /^[0-9a-f]{64}$/;

// Objeto (y no funciones sueltas) para que los tests puedan comprobar que la verificación se ejecuta
// SIEMPRE, también cuando el proyecto no existe (con un secreto ficticio).
export const webhookSignature = {
  verify(body: Buffer, header: string | undefined, secret: string): boolean {
    const expected = createHmac('sha256', secret).update(body).digest();
    const value =
      typeof header === 'string' && header.startsWith(PREFIX) ? header.slice(PREFIX.length) : '';
    // Si el formato es inválido se compara igualmente contra un valor fijo de la misma longitud, para
    // que todas las respuestas negativas cuesten lo mismo.
    const received = HEX_SHA256.test(value)
      ? Buffer.from(value, 'hex')
      : Buffer.alloc(expected.length);
    // timingSafeEqual lanza si las longitudes difieren (sería un 500): se comprueba antes.
    const sameLength = received.length === expected.length;
    const equal = timingSafeEqual(sameLength ? received : expected, expected);
    return sameLength && HEX_SHA256.test(value) && equal;
  },
  sign(body: Buffer | string, secret: string): string {
    return PREFIX + createHmac('sha256', secret).update(body).digest('hex');
  },
};

// Secreto ficticio (aleatorio, por proceso) para calcular el HMAC cuando el proyecto no existe o no
// tiene webhook: así la respuesta tarda lo mismo y nadie puede averiguar qué proyectos existen
// midiendo tiempos. Misma longitud que un secreto real (32 bytes en hex).
export const DUMMY_SECRET = randomBytes(32).toString('hex');

export function generateWebhookSecret(): string {
  return randomBytes(32).toString('hex');
}
