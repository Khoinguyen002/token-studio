import { spawn } from "node:child_process";
import { nativeCommand, killProcessTree, LineBuffer, RingBuffer } from "./process-utils.js";

export interface CodexAppServerProcess {
  writeLine(line: string): void;
  close(): void;
  onStdoutLine(cb: (line: string) => void): void;
  onStderr(cb: (chunk: string) => void): void;
  onClose(cb: (code: number | null) => void): void;
  onError(cb: (err: Error) => void): void;
}

export type CodexAppServerSpawner = (opts: {
  binaryPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}) => CodexAppServerProcess;

export class CodexJsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "CodexJsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export function defaultCodexAppServerSpawner(opts: {
  binaryPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}): CodexAppServerProcess {
  const child = spawn(...nativeCommand(opts.binaryPath, opts.args, opts.env), {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const lineBuffer = new LineBuffer();
  const stdoutListeners = new Set<(line: string) => void>();
  const stderrListeners = new Set<(chunk: string) => void>();
  const closeListeners = new Set<(code: number | null) => void>();
  const errorListeners = new Set<(err: Error) => void>();
  let closed = false;

  const emitLine = (line: string) => {
    for (const cb of stdoutListeners) {
      cb(line);
    }
  };

  child.stdin.on("error", () => {
    // Ignore EPIPE / stream closed errors on shutdown
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    lineBuffer.push(chunk, emitLine);
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    for (const cb of stderrListeners) {
      cb(chunk);
    }
  });

  child.on("error", (err) => {
    for (const cb of errorListeners) {
      cb(err);
    }
  });

  child.on("close", (code) => {
    closed = true;
    lineBuffer.flush(emitLine);
    for (const cb of closeListeners) {
      cb(code);
    }
  });

  return {
    writeLine(line: string) {
      if (closed || child.stdin.destroyed || !child.stdin.writable) return;
      try {
        child.stdin.write(`${line}\n`);
      } catch {
        // ignore write errors when process is closing
      }
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        if (!child.stdin.destroyed) child.stdin.end();
      } catch {
        // ignore
      }
      if (child.exitCode === null) {
        killProcessTree(child);
      }
    },
    onStdoutLine(cb) {
      stdoutListeners.add(cb);
    },
    onStderr(cb) {
      stderrListeners.add(cb);
    },
    onClose(cb) {
      closeListeners.add(cb);
    },
    onError(cb) {
      errorListeners.add(cb);
    },
  };
}

export interface CodexAppServerClientOptions {
  binaryPath: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawner?: CodexAppServerSpawner;
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  onServerRequest?: (
    method: string,
    params: Record<string, unknown>,
    id: number | string,
  ) => unknown | Promise<unknown>;
  onClose?: (info: { code: number | null; stderr: string; error?: Error }) => void;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: NodeJS.Timeout;
}

const OVERLOAD_BACKOFF_MS = [150, 400, 1000] as const;

export function stripBenignCodexAppServerStderr(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter((line) => !/^Reading additional input from stdin\.{0,3}$/i.test(line.trim()))
    .join("\n")
    .trim();
}

export class CodexAppServerClient {
  private readonly proc: CodexAppServerProcess;
  private readonly stderrRing = new RingBuffer();
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private closed = false;
  private closeCode: number | null = null;
  private closeError: Error | undefined;
  private nonJsonLineCount = 0;
  private readonly nonJsonSamples: string[] = [];

  private onNotification?: CodexAppServerClientOptions["onNotification"];
  private onServerRequest?: CodexAppServerClientOptions["onServerRequest"];
  private onClose?: CodexAppServerClientOptions["onClose"];

  constructor(opts: CodexAppServerClientOptions) {
    this.onNotification = opts.onNotification;
    this.onServerRequest = opts.onServerRequest;
    this.onClose = opts.onClose;

    const spawner = opts.spawner ?? defaultCodexAppServerSpawner;
    this.proc = spawner({
      binaryPath: opts.binaryPath,
      args: opts.args,
      cwd: opts.cwd,
      env: opts.env,
    });

    this.proc.onStdoutLine((line) => this.handleLine(line));
    this.proc.onStderr((chunk) => this.stderrRing.push(chunk));
    this.proc.onError((err) => {
      this.closeError = err;
      this.handleClosed(null, err);
    });
    this.proc.onClose((code) => {
      this.handleClosed(code, this.closeError);
    });
  }

  setHandlers(handlers: {
    onNotification?: CodexAppServerClientOptions["onNotification"];
    onServerRequest?: CodexAppServerClientOptions["onServerRequest"];
    onClose?: CodexAppServerClientOptions["onClose"];
  }): void {
    if (handlers.onNotification !== undefined) this.onNotification = handlers.onNotification;
    if (handlers.onServerRequest !== undefined) this.onServerRequest = handlers.onServerRequest;
    if (handlers.onClose !== undefined) this.onClose = handlers.onClose;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  getStderrPreview(): string {
    return stripBenignCodexAppServerStderr(this.stderrRing.toString());
  }

  getNonJsonStats(): { nonJsonLineCount: number; nonJsonSamples: string[] } {
    return {
      nonJsonLineCount: this.nonJsonLineCount,
      nonJsonSamples: [...this.nonJsonSamples],
    };
  }

  async initialize(clientInfo?: {
    name?: string;
    title?: string;
    version?: string;
  }): Promise<Record<string, unknown>> {
    const res = await this.request<Record<string, unknown>>("initialize", {
      clientInfo: {
        name: clientInfo?.name ?? "token_studio",
        title: clientInfo?.title ?? "Token Studio",
        version: clientInfo?.version ?? "0.1.0",
      },
      capabilities: null,
    });
    this.notify("initialized");
    return res ?? {};
  }

  notify(method: string, params?: Record<string, unknown>): void {
    if (this.closed) return;
    const msg: Record<string, unknown> = { method };
    if (params !== undefined) {
      msg.params = params;
    }
    this.proc.writeLine(JSON.stringify(msg));
  }

  async request<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number; retriesOnOverload?: number },
  ): Promise<T> {
    const maxRetries = opts?.retriesOnOverload ?? OVERLOAD_BACKOFF_MS.length;
    let attempt = 0;

    while (true) {
      try {
        return await this.sendSingleRequest<T>(method, params, opts?.timeoutMs ?? 60_000);
      } catch (err) {
        const isOverloaded = err instanceof CodexJsonRpcError && err.code === -32001;
        if (!isOverloaded || attempt >= maxRetries || this.closed) {
          throw err;
        }
        const delayMs =
          OVERLOAD_BACKOFF_MS[Math.min(attempt, OVERLOAD_BACKOFF_MS.length - 1)] ?? 1000;
        attempt += 1;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delayMs);
        });
      }
    }
  }

  private sendSingleRequest<T>(
    method: string,
    params: Record<string, unknown> | undefined,
    timeoutMs: number,
  ): Promise<T> {
    if (this.closed) {
      const stderr = this.getStderrPreview();
      return Promise.reject(
        new Error(stderr || `Codex App Server is closed (cannot call ${method}).`),
      );
    }

    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`Codex App Server RPC timed out after ${timeoutMs}ms: ${method}`));
            }, timeoutMs)
          : undefined;
      timer?.unref?.();

      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });

      const payload: Record<string, unknown> = { id, method };
      if (params !== undefined) {
        payload.params = params;
      }
      this.proc.writeLine(JSON.stringify(payload));
    });
  }

  close(): void {
    if (this.closed) return;
    this.proc.close();
    this.handleClosed(this.closeCode, this.closeError);
  }

  private handleClosed(code: number | null, err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    if (err) this.closeError = err;

    const stderr = this.getStderrPreview();
    const failMsg =
      err?.message ||
      stderr ||
      `Codex App Server closed unexpectedly (code=${code === null ? "null" : String(code)}).`;

    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(new Error(`${entry.method}: ${failMsg}`));
    }

    this.onClose?.({ code, stderr, error: err });
  }

  private handleLine(line: string): void {
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(line) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      parsed = raw as Record<string, unknown>;
    } catch {
      const trimmed = line.trim();
      if (trimmed) {
        this.nonJsonLineCount += 1;
        if (this.nonJsonSamples.length < 3) {
          this.nonJsonSamples.push(trimmed.slice(0, 200));
        }
      }
      return;
    }

    const hasId = parsed.id !== undefined && parsed.id !== null;
    const method = typeof parsed.method === "string" ? parsed.method : undefined;
    const rawParams =
      parsed.params && typeof parsed.params === "object" && !Array.isArray(parsed.params)
        ? (parsed.params as Record<string, unknown>)
        : {};

    // Server-initiated request
    if (hasId && method) {
      const reqId = parsed.id as number | string;
      void this.handleServerRequest(method, rawParams, reqId);
      return;
    }

    // Response to a pending client request
    if (hasId && !method) {
      const idNum = typeof parsed.id === "number" ? parsed.id : Number(parsed.id);
      const pending = Number.isFinite(idNum) ? this.pending.get(idNum) : undefined;
      if (!pending) return;
      this.pending.delete(idNum);
      if (pending.timer) clearTimeout(pending.timer);

      if (parsed.error && typeof parsed.error === "object") {
        const errObj = parsed.error as { code?: unknown; message?: unknown; data?: unknown };
        const code = typeof errObj.code === "number" ? errObj.code : -32000;
        const message =
          typeof errObj.message === "string"
            ? errObj.message
            : `Codex App Server error (${code})`;
        pending.reject(new CodexJsonRpcError(code, message, errObj.data));
      } else {
        pending.resolve(parsed.result);
      }
      return;
    }

    // Notification
    if (method) {
      this.onNotification?.(method, rawParams);
    }
  }

  private async handleServerRequest(
    method: string,
    params: Record<string, unknown>,
    id: number | string,
  ): Promise<void> {
    if (!this.onServerRequest) {
      if (!this.closed) {
        this.proc.writeLine(
          JSON.stringify({
            id,
            error: { code: -32601, message: `Server request ${method} not handled by client` },
          }),
        );
      }
      return;
    }
    try {
      const result = await this.onServerRequest(method, params, id);
      if (!this.closed) {
        this.proc.writeLine(JSON.stringify({ id, result: result ?? {} }));
      }
    } catch (err) {
      if (!this.closed) {
        this.proc.writeLine(
          JSON.stringify({
            id,
            error: {
              code: -32000,
              message: err instanceof Error ? err.message : String(err),
            },
          }),
        );
      }
    }
  }
}
