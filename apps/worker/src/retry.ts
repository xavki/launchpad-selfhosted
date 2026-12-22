// Reintenta una escritura en Postgres. Para las que cierran una operación (el estado final de un deploy o de
// una copia): si Postgres se está reiniciando justo entonces, perderlas dejaría la fila a medias.
export async function withRetries<T>(
  fn: () => Promise<T>,
  {
    attempts = 10,
    delayMs = 3000,
    retryable = () => true,
  }: { attempts?: number; delayMs?: number; retryable?: (error: unknown) => boolean } = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= attempts || !retryable(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
