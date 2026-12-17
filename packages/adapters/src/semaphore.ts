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

export type ConcurrencyProviderBucket = "codex" | "codex-openai" | "agy-acp" | "claude-code";

export interface ProviderConcurrencyStats extends SemaphoreStats {
  byProvider: Record<ConcurrencyProviderBucket, SemaphoreStats>;
}

export function resolveConcurrencyProviderBucket(adapterId: string): ConcurrencyProviderBucket {
  if (adapterId === "codex-openai") return "codex-openai";
  if (adapterId === "agy-acp") return "agy-acp";
  if (adapterId === "claude-code") return "claude-code";
  return "codex";
}

export class ProviderConcurrencyPool {
  private readonly pools: Record<ConcurrencyProviderBucket, ConcurrencySemaphore>;
  private onChange?: (stats: ProviderConcurrencyStats) => void;
  private suppressNotify = false;

  constructor(limits: Record<ConcurrencyProviderBucket, number>) {
    this.pools = {
      codex: new ConcurrencySemaphore(limits.codex),
      "codex-openai": new ConcurrencySemaphore(limits["codex-openai"]),
      "agy-acp": new ConcurrencySemaphore(limits["agy-acp"]),
      "claude-code": new ConcurrencySemaphore(limits["claude-code"]),
    };
    const emit = () => {
      if (this.suppressNotify) return;
      this.onChange?.(this.stats());
    };
    this.pools.codex.setOnChange(emit);
    this.pools["codex-openai"].setOnChange(emit);
    this.pools["agy-acp"].setOnChange(emit);
    this.pools["claude-code"].setOnChange(emit);
  }

  setOnChange(listener: ((stats: ProviderConcurrencyStats) => void) | undefined): void {
    this.onChange = listener;
  }

  semaphoreFor(adapterId: string): ConcurrencySemaphore {
    return this.pools[resolveConcurrencyProviderBucket(adapterId)];
  }

  setLimit(bucket: ConcurrencyProviderBucket, max: number): void {
    this.pools[bucket].setMax(max);
  }

  setLimits(limits: Partial<Record<ConcurrencyProviderBucket, number>>): void {
    this.suppressNotify = true;
    try {
      if (typeof limits.codex === "number") this.pools.codex.setMax(limits.codex);
      if (typeof limits["codex-openai"] === "number") {
        this.pools["codex-openai"].setMax(limits["codex-openai"]);
      }
      if (typeof limits["agy-acp"] === "number") this.pools["agy-acp"].setMax(limits["agy-acp"]);
      if (typeof limits["claude-code"] === "number") {
        this.pools["claude-code"].setMax(limits["claude-code"]);
      }
    } finally {
      this.suppressNotify = false;
    }
    this.onChange?.(this.stats());
  }

  statsFor(adapterId: string): SemaphoreStats {
    return this.semaphoreFor(adapterId).stats();
  }

  stats(): ProviderConcurrencyStats {
    const codex = this.pools.codex.stats();
    const codexOpenAi = this.pools["codex-openai"].stats();
    const agyAcp = this.pools["agy-acp"].stats();
    const claudeCode = this.pools["claude-code"].stats();
    return {
      active: codex.active + codexOpenAi.active + agyAcp.active + claudeCode.active,
      queued: codex.queued + codexOpenAi.queued + agyAcp.queued + claudeCode.queued,
      max: codex.max + codexOpenAi.max + agyAcp.max + claudeCode.max,
      byProvider: {
        codex,
        "codex-openai": codexOpenAi,
        "agy-acp": agyAcp,
        "claude-code": claudeCode,
      },
    };
  }

  acquire(adapterId: string, signal?: AbortSignal): Promise<() => void> {
    return this.semaphoreFor(adapterId).acquire(signal);
  }
}
