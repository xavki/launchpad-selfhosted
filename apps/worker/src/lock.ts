// Cerrojo en memoria del proceso del worker. Los jobs y la reconciliación periódica lo comparten:
// mientras un deploy está en curso (de principio a fin), la reconciliación no corre, y viceversa.
// Funciona porque hay UN solo proceso worker con concurrencia 1 (ver docs/architecture.md).

export class Lock {
  private tail: Promise<void> = Promise.resolve();
  // Tareas en curso o esperando turno.
  private pending = 0;

  get busy(): boolean {
    return this.pending > 0;
  }

  // Espera su turno y ejecuta fn en exclusiva.
  async run<T>(fn: () => Promise<T>): Promise<T> {
    this.pending++;
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => (release = resolve));
    try {
      await previous;
      return await fn();
    } finally {
      this.pending--;
      release();
    }
  }

  // Ejecuta fn solo si no hay nada en curso ni esperando (para el tick periódico: si hay un job, se
  // salta esta vuelta en vez de acumular reconciliaciones pendientes).
  async tryRun<T>(fn: () => Promise<T>): Promise<T | undefined> {
    if (this.busy) return undefined;
    return this.run(fn);
  }
}

// Un cerrojo por proyecto para su BD gestionada (Fase 7): las operaciones de la cola `db` (copias,
// restauraciones...), la limpieza de un proyecto borrado y la reconciliación de su BD nunca se pisan.
// Proyectos distintos sí pueden ir a la vez (una copia larga de uno no frena al otro).
export class KeyedLock {
  private readonly locks = new Map<string, Lock>();

  private get(key: string): Lock {
    let lock = this.locks.get(key);
    if (!lock) {
      lock = new Lock();
      this.locks.set(key, lock);
    }
    return lock;
  }

  busy(key: string): boolean {
    return this.locks.get(key)?.busy ?? false;
  }

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const lock = this.get(key);
    try {
      return await lock.run(fn);
    } finally {
      if (!lock.busy) this.locks.delete(key);
    }
  }

  async tryRun<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> {
    if (this.busy(key)) return undefined;
    return this.run(key, fn);
  }
}
