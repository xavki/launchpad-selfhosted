// Contador por ventanas fijas de un minuto, en memoria (una sola instancia de la API, como el rate
// limit del login). Se usa con dos claves distintas en los webhooks:
//   - por IP, solo para peticiones con firma inválida o proyecto inexistente;
//   - por proyecto, solo para peticiones con firma válida.
// Así una avalancha de peticiones mal firmadas no consume el límite de ningún proyecto.

export class WindowLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  // Registra una petición y dice si supera el límite.
  hit(key: string): boolean {
    const now = this.now();
    let window = this.windows.get(key);
    if (!window || window.resetAt <= now) {
      window = { count: 0, resetAt: now + this.windowMs };
      this.windows.set(key, window);
      this.prune(now);
    }
    window.count++;
    return window.count > this.max;
  }

  // Evita que el mapa crezca sin límite con claves antiguas (IPs distintas).
  private prune(now: number) {
    if (this.windows.size < 10_000) return;
    for (const [key, window] of this.windows) if (window.resetAt <= now) this.windows.delete(key);
  }
}
