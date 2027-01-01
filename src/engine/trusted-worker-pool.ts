export class TrustedWorkerPool<Worker extends { lease(): void }> {
  private readonly idle: Worker[] = [];
  private readonly live = new Set<Worker>();
  private readonly waiters = new Set<() => void>();
  private readonly limit: number;
  private readonly spawn: (expired: () => void, exited: () => void) => Worker;

  constructor(limit: number, spawn: (expired: () => void, exited: () => void) => Worker) {
    this.limit = limit;
    this.spawn = spawn;
  }

  private removeIdle(worker: Worker) {
    const index = this.idle.indexOf(worker);
    if (index !== -1) this.idle.splice(index, 1);
    return index !== -1;
  }

  private start(onIdleExpiry: () => void = () => {}) {
    const worker = this.spawn(() => {
      if (this.removeIdle(worker)) onIdleExpiry();
    }, () => {
      this.removeIdle(worker);
      this.live.delete(worker);
      for (const wake of this.waiters) wake();
    });
    this.live.add(worker);
    return worker;
  }

  fill(size: number, onStart: () => void, onIdleExpiry: () => void) {
    while (!this.waiters.size && this.idle.length < size && this.live.size < this.limit) {
      try {
        this.idle.push(this.start(onIdleExpiry));
        onStart();
      } catch {
        return;
      }
    }
  }

  stats() {
    return { idle: this.idle.length, live: this.live.size, limit: this.limit };
  }

  async lease(signal?: AbortSignal) {
    for (;;) {
      signal?.throwIfAborted();
      const spare = this.idle.pop();
      const worker = spare ?? (this.live.size < this.limit ? this.start() : undefined);
      if (worker) {
        worker.lease();
        return { worker, fromReserve: !!spare };
      }
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          this.waiters.delete(wake);
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.waiters.delete(wake);
          reject(signal!.reason);
        };
        this.waiters.add(wake);
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
  }
}
