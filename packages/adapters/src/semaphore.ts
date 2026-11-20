export interface SemaphoreStats {
  active: number;
  queued: number;
  max: number;
}

export class ConcurrencySemaphore {
  private active = 0;
  private max: number;
  private onChange?: (stats: SemaphoreStats) => void;
  private readonly queue: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(max: number) {
    this.max = Math.max(1, max);
  }

  setOnChange(listener: ((stats: SemaphoreStats) => void) | undefined): void {
    this.onChange = listener;
  }

  private notify(): void {
    this.onChange?.(this.stats());
  }

  setMax(newMax: number): void {
    this.max = Math.max(1, newMax);
    this.drain();
    this.notify();
  }

  stats(): SemaphoreStats {
    return {
      active: this.active,
      queued: this.queue.length,
      max: this.max,
    };
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw new Error("Aborted while waiting for concurrency slot");
    }

    if (this.active < this.max) {
      this.active++;
      this.notify();
      return this.makeRelease();
    }

    await new Promise<void>((resolve, reject) => {
      const entry = { resolve, reject };
      this.queue.push(entry);
      this.notify();

      const onAbort = () => {
        const idx = this.queue.indexOf(entry);
        if (idx !== -1) {
          this.queue.splice(idx, 1);
          this.notify();
          reject(new Error("Aborted while waiting for concurrency slot"));
        }
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
        const origResolve = entry.resolve;
        entry.resolve = () => {
          signal.removeEventListener("abort", onAbort);
          origResolve();
        };
      }
    });

    return this.makeRelease();
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.drain();
      this.notify();
    };
  }

  private drain(): void {
    while (this.active < this.max && this.queue.length > 0) {
      const next = this.queue.shift();
      if (next) {
        this.active++;
        next.resolve();
      }
    }
  }
}
