export interface GracefulDrainCallbacks {
  timeoutMs?: number;
  settleMs?: number;
  onReadyToAbort: () => void;
  onForceTimeout: () => void;
}

/**
 * Coordinates graceful step draining when the user triggers "Send now" on a
 * queued message while a turn is active. In-flight MCP and adapter tools are
 * allowed to complete cleanly while newly requested MCP tools are blocked.
 */
export class TurnToolGate {
  private nextToken = 1;
  private readonly inFlightMcpTools = new Map<number, string>();
  private readonly openAdapterTools = new Map<string, string>();

  private draining = false;
  private settled = false;
  private settleMs = 150;
  private settleTimer: NodeJS.Timeout | null = null;
  private timeoutTimer: NodeJS.Timeout | null = null;
  private callbacks: { onReadyToAbort: () => void; onForceTimeout: () => void } | null = null;

  isDraining(): boolean {
    return this.draining;
  }

  hasInFlightTools(): boolean {
    return this.inFlightMcpTools.size > 0 || this.openAdapterTools.size > 0;
  }

  getInFlightToolNames(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const name of this.inFlightMcpTools.values()) {
      if (!seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
    for (const name of this.openAdapterTools.values()) {
      if (!seen.has(name)) {
        seen.add(name);
        out.push(name);
      }
    }
    return out;
  }

  beginMcpTool(toolName: string): { allowed: true; release: () => void } | { allowed: false } {
    if (this.draining) {
      if (!this.hasInFlightTools() && !this.settled) {
        this.scheduleReadyToAbort(50);
      }
      return { allowed: false };
    }
    const token = this.nextToken++;
    this.inFlightMcpTools.set(token, toolName);
    let released = false;
    return {
      allowed: true,
      release: () => {
        if (released) return;
        released = true;
        this.inFlightMcpTools.delete(token);
        this.maybeScheduleReadyToAbort();
      },
    };
  }

  onAdapterToolCall(toolCallId: string, toolName: string): void {
    if (!toolCallId) return;
    this.openAdapterTools.set(toolCallId, toolName);
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
  }

  onAdapterToolResult(toolCallId: string): void {
    if (!toolCallId) return;
    this.openAdapterTools.delete(toolCallId);
    this.maybeScheduleReadyToAbort();
  }

  onNextModelStepActivity(): void {
    if (!this.draining || this.settled) return;
    if (this.hasInFlightTools()) return;
    this.fireReadyToAbort();
  }

  requestGracefulDrain(opts: GracefulDrainCallbacks): {
    draining: boolean;
    waitingTools: string[];
  } {
    const timeoutMs = Math.max(500, opts.timeoutMs ?? 20_000);
    this.settleMs = Math.max(0, opts.settleMs ?? 150);
    this.draining = true;
    this.settled = false;
    this.callbacks = {
      onReadyToAbort: opts.onReadyToAbort,
      onForceTimeout: opts.onForceTimeout,
    };

    const waitingTools = this.getInFlightToolNames();
    if (waitingTools.length === 0) {
      this.fireReadyToAbort();
      return { draining: false, waitingTools: [] };
    }

    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
    }
    this.timeoutTimer = setTimeout(() => {
      this.timeoutTimer = null;
      if (!this.draining || this.settled) return;
      this.settled = true;
      if (this.settleTimer) {
        clearTimeout(this.settleTimer);
        this.settleTimer = null;
      }
      const cb = this.callbacks?.onForceTimeout;
      this.callbacks = null;
      cb?.();
    }, timeoutMs);
    this.timeoutTimer.unref?.();

    return { draining: true, waitingTools };
  }

  cancelDrain(): void {
    this.draining = false;
    this.settled = false;
    this.callbacks = null;
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  dispose(): void {
    this.cancelDrain();
    this.inFlightMcpTools.clear();
    this.openAdapterTools.clear();
  }

  private maybeScheduleReadyToAbort(): void {
    if (!this.draining || this.settled) return;
    if (this.hasInFlightTools()) return;
    this.scheduleReadyToAbort(this.settleMs);
  }

  private scheduleReadyToAbort(delayMs: number): void {
    if (!this.draining || this.settled) return;
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
    }
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      if (!this.draining || this.settled) return;
      if (this.hasInFlightTools()) return;
      this.fireReadyToAbort();
    }, delayMs);
    this.settleTimer.unref?.();
  }

  private fireReadyToAbort(): void {
    if (this.settled) return;
    this.settled = true;
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    const cb = this.callbacks?.onReadyToAbort;
    this.callbacks = null;
    cb?.();
  }
}
