// Utilidades mínimas de IPv4/CIDR para repartir subredes a las redes de los proyectos.

export interface Cidr {
  base: number; // dirección de red como entero de 32 bits
  prefix: number;
}

function ipToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = value * 256 + n;
  }
  return value;
}

function intToIp(value: number): string {
  return [24, 16, 8, 0].map((shift) => Math.floor(value / 2 ** shift) % 256).join('.');
}

export function parseCidr(value: string): Cidr | null {
  const [ip, prefixText] = value.split('/');
  if (!ip || prefixText === undefined || !/^\d{1,2}$/.test(prefixText)) return null;
  const prefix = Number(prefixText);
  const base = ipToInt(ip);
  if (base === null || prefix > 32) return null;
  const size = 2 ** (32 - prefix);
  // La dirección debe ser la de red (10.202.0.0/16, no 10.202.3.4/16).
  if (base % size !== 0) return null;
  return { base, prefix };
}

function overlaps(a: Cidr, b: Cidr): boolean {
  const aEnd = a.base + 2 ** (32 - a.prefix);
  const bEnd = b.base + 2 ** (32 - b.prefix);
  return a.base < bEnd && b.base < aEnd;
}

// Primera /24 del pool que no se solape con ninguna subred existente (de cualquier red de Docker).
export function firstFreeSubnet(pool: string, used: readonly string[]): string | null {
  const range = parseCidr(pool);
  if (!range || range.prefix > 24) return null;
  const taken = used.map(parseCidr).filter((cidr): cidr is Cidr => cidr !== null);
  const count = 2 ** (24 - range.prefix);
  for (let i = 0; i < count; i++) {
    const candidate = { base: range.base + i * 256, prefix: 24 };
    if (!taken.some((cidr) => overlaps(cidr, candidate))) return `${intToIp(candidate.base)}/24`;
  }
  return null;
}
