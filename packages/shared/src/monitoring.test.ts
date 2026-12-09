import { describe, expect, it } from 'vitest';
import {
  cpuPercent,
  describeExit,
  isDiscordWebhookUrl,
  memoryUsage,
  networkTotals,
} from './monitoring';

const TOKEN = 'abcdefghijklmnopqrstuvwxyz0123456789_-ABCDEFGHIJ';

describe('isDiscordWebhookUrl', () => {
  it.each([
    `https://discord.com/api/webhooks/123456789012345678/${TOKEN}`,
    `https://ptb.discord.com/api/webhooks/1/${TOKEN}`,
    `https://canary.discord.com/api/webhooks/1/${TOKEN}`,
    `https://discordapp.com/api/webhooks/1/${TOKEN}`,
  ])('acepta %s', (url) => {
    expect(isDiscordWebhookUrl(url)).toBe(true);
  });

  it.each([
    ['http (sin TLS)', `http://discord.com/api/webhooks/1/${TOKEN}`],
    ['otro dominio', `https://evil.com/api/webhooks/1/${TOKEN}`],
    ['subdominio no permitido', `https://evil.discord.com/api/webhooks/1/${TOKEN}`],
    ['dominio que termina igual', `https://notdiscord.com/api/webhooks/1/${TOKEN}`],
    ['discord.com como subdominio de otro', `https://discord.com.evil.com/api/webhooks/1/${TOKEN}`],
    ['IP interna', `https://127.0.0.1/api/webhooks/1/${TOKEN}`],
    ['puerto explícito', `https://discord.com:8443/api/webhooks/1/${TOKEN}`],
    ['credenciales en la URL', `https://user:pass@discord.com/api/webhooks/1/${TOKEN}`],
    ['otra ruta', `https://discord.com/api/v10/channels/1/${TOKEN}`],
    ['sin token', 'https://discord.com/api/webhooks/1/'],
    ['no es una URL', 'discord.com/api/webhooks/1/x'],
  ])('rechaza %s', (_label, url) => {
    expect(isDiscordWebhookUrl(url)).toBe(false);
  });
});

describe('cpuPercent', () => {
  it('como docker stats: delta del contenedor / delta del sistema × CPUs × 100', () => {
    const stats = {
      cpu_stats: { cpu_usage: { total_usage: 2_000 }, system_cpu_usage: 20_000, online_cpus: 4 },
      precpu_stats: { cpu_usage: { total_usage: 1_000 }, system_cpu_usage: 10_000 },
    };
    // 1000/10000 × 4 × 100 = 40 %
    expect(cpuPercent(stats)).toBe(40);
  });

  it('primera muestra (sin precpu) → 0, nunca NaN', () => {
    expect(cpuPercent({ cpu_stats: { cpu_usage: { total_usage: 5 }, system_cpu_usage: 9 } })).toBe(
      0,
    );
    expect(cpuPercent({})).toBe(0);
  });
});

describe('memoryUsage y networkTotals', () => {
  it('descuenta la caché de ficheros (cgroup v2 y v1)', () => {
    expect(memoryUsage({ memory_stats: { usage: 1000, stats: { inactive_file: 300 } } })).toBe(700);
    expect(memoryUsage({ memory_stats: { usage: 1000, stats: { cache: 100 } } })).toBe(900);
    expect(memoryUsage({})).toBe(0);
  });

  it('suma todas las redes', () => {
    expect(
      networkTotals({
        networks: { a: { rx_bytes: 1, tx_bytes: 2 }, b: { rx_bytes: 3, tx_bytes: 4 } },
      }),
    ).toEqual({ rx: 4, tx: 6 });
  });
});

describe('describeExit', () => {
  it('una muerte por falta de memoria lo dice claramente, con el límite', () => {
    expect(describeExit({ exitCode: 137, oomKilled: true, memoryLimitMb: 64 })).toBe(
      'Sin memoria: superó su límite de 64 MB y Docker lo mató (OOM)',
    );
  });
  it('si no, el código de salida', () => {
    expect(describeExit({ exitCode: 1, oomKilled: false, memoryLimitMb: 64 })).toBe(
      'El contenedor terminó con código 1',
    );
  });
});
