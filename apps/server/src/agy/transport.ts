import { spawn } from "node:child_process";
import { killProcessTree, LineBuffer, RingBuffer } from "@studio/adapters";
import type { SfClient, SfExecStream } from "../nodes/sf-client.js";

export interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
}

export class AcpJsonRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpJsonRpcError";
    this.code = code;
    this.data = data;
  }
}

export interface AcpStreamCallbacks {
  onStdout: (chunk: Buffer) => void;
  onStderr: (chunk: Buffer) => void;
  onExit: (exitCode: number, error?: string) => void;
  onError: (err: Error) => void;
}

export type AcpStreamSpawner = (
  opts: {
    nodeId: string;
    command: string;
    args: string[];
    dir: string;
    env?: Record<string, string>;
  },
  callbacks: AcpStreamCallbacks,
) => Promise<SfExecStream>;

export function createSfAcpSpawner(sfClient: SfClient): AcpStreamSpawner {
  return (opts, callbacks) =>
    sfClient.openExecStream(opts.nodeId, {
      command: opts.command,
      args: opts.args,
      dir: opts.dir,
      env: opts.env,
      direct: true,
      onStdout: callbacks.onStdout,
      onStderr: callbacks.onStderr,
      onExit: callbacks.onExit,
      onError: callbacks.onError,
    });
}

/**
 * Spawns `agy acp` directly on the local VPS Hub host with isolated env & cwd,
 * adapting Node's `ChildProcess` to the exact `SfExecStream` interface used by
 * `JsonRpcAcpConnection`.
 */
export function createLocalAcpSpawner(): AcpStreamSpawner {
  return async (opts, callbacks) => {
    const child = spawn(opts.command, opts.args, {
      cwd: opts.dir || process.cwd(),
      env: opts.env ?? process.env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let closed = false;
    let exitEmitted = false;

    const emitExitOnce = (code: number, error?: string) => {
      if (exitEmitted) return;
      exitEmitted = true;
      closed = true;
      callbacks.onExit(code, error);
    };

    child.stdin.on("error", () => {
      // ignore EPIPE on shutdown
    });
    child.stdout.on("data", (chunk: Buffer | string) => {
      callbacks.onStdout(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      callbacks.onStderr(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8"));
    });
    child.on("error", (err) => {
      closed = true;
      callbacks.onError(err);
      emitExitOnce(-1, err.message);
    });
    child.on("close", (code, signal) => {
      emitExitOnce(
        typeof code === "number" ? code : -1,
        signal ? `terminated by signal ${signal}` : undefined,
      );
    });

    const stream: SfExecStream = {
      get closed() {
        return closed;
      },
      writeStdin(data: Buffer | string) {
        if (closed || child.stdin.destroyed || !child.stdin.writable) return;
        try {
          child.stdin.write(data);
        } catch {
          // ignore write race during shutdown
        }
      },
      closeStdin() {
        if (child.stdin.destroyed) return;
        try {
          child.stdin.end();
        } catch {
          // ignore
        }
      },
      cancel() {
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
    };

    return stream;
  };
}

export interface JsonRpcAcpConnectionOptions {
  stream: SfExecStream;
  onServerRequest?: (id: number | string, method: string, params: Record<string, unknown>) => void;
  onNotification?: (method: string, params: Record<string, unknown>) => void;
  onClose?: (info: { exitCode?: number; error?: string; stderr: string }) => void;
}

/**
 * Bidirectional NDJSON JSON-RPC 2.0 connection over an `SfExecStream` (remote node stdio).
 */
export class JsonRpcAcpConnection {
  private readonly stream: SfExecStream;
  private readonly lineBuffer = new LineBuffer();
  private readonly stderrRing = new RingBuffer();
  private readonly pending = new Map<
    number,
    {
      method: string;
      resolve: (res: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer?: NodeJS.Timeout;
    }
  >();
  private nextId = 1;
  private closed = false;
  private onServerRequest?: JsonRpcAcpConnectionOptions["onServerRequest"];
  private onNotification?: JsonRpcAcpConnectionOptions["onNotification"];
  private onClose?: JsonRpcAcpConnectionOptions["onClose"];

  constructor(opts: JsonRpcAcpConnectionOptions) {
    this.stream = opts.stream;
    this.onServerRequest = opts.onServerRequest;
    this.onNotification = opts.onNotification;
    this.onClose = opts.onClose;
  }

  get isClosed(): boolean {
    return this.closed || this.stream.closed;
  }

  getStderrPreview(): string {
    return this.stderrRing.toString().trim();
  }

  setHandlers(handlers: {
    onServerRequest?: JsonRpcAcpConnectionOptions["onServerRequest"];
    onNotification?: JsonRpcAcpConnectionOptions["onNotification"];
    onClose?: JsonRpcAcpConnectionOptions["onClose"];
  }): void {
    if (handlers.onServerRequest !== undefined) this.onServerRequest = handlers.onServerRequest;
    if (handlers.onNotification !== undefined) this.onNotification = handlers.onNotification;
    if (handlers.onClose !== undefined) this.onClose = handlers.onClose;
  }

  feedStdout(chunk: Buffer): void {
    if (this.closed) return;
    this.lineBuffer.push(chunk.toString("utf8"), (line) => this.handleLine(line));
  }

  feedStderr(chunk: Buffer): void {
    this.stderrRing.push(chunk.toString("utf8"));
  }

  notifyExit(exitCode?: number, error?: string): void {
    if (this.closed) return;
    this.closed = true;
    const stderr = this.getStderrPreview();
    const detail = error || stderr || `agy acp exited (code ${String(exitCode ?? -1)})`;
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error(`ACP stream closed during ${entry.method}: ${detail}`));
    }
    this.pending.clear();
    this.onClose?.({ exitCode, error, stderr });
  }

  private sendRaw(payload: object): void {
    if (this.closed || this.stream.closed) {
      throw new Error("ACP stream is closed.");
    }
    this.stream.writeStdin(`${JSON.stringify(payload)}\n`);
  }

  sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    if (this.isClosed) {
      return Promise.reject(new Error(`Cannot send ${method}: ACP stream is closed.`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          reject(new Error(`ACP request ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.sendRaw({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  sendNotification(method: string, params: Record<string, unknown>): void {
    if (this.isClosed) return;
    try {
      this.sendRaw({ jsonrpc: "2.0", method, params });
    } catch {
      // ignore notification failure on closing stream
    }
  }

  replyResult(id: number | string, result: Record<string, unknown>): void {
    if (this.isClosed) return;
    try {
      this.sendRaw({ jsonrpc: "2.0", id, result });
    } catch {
      // ignore write failure on closing stream
    }
  }

  replyError(id: number | string, code: number, message: string): void {
    if (this.isClosed) return;
    try {
      this.sendRaw({ jsonrpc: "2.0", id, error: { code, message } });
    } catch {
      // ignore write failure on closing stream
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error(`ACP connection closed during ${entry.method}`));
    }
    this.pending.clear();
    try {
      this.stream.closeStdin();
    } catch {
      // ignore
    }
    try {
      this.stream.cancel();
    } catch {
      // ignore
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: JsonRpcMessage;
    try {
      msg = JSON.parse(trimmed) as JsonRpcMessage;
    } catch {
      return;
    }

    // 1. Response to outgoing client -> agent request
    if (msg.id !== undefined && !msg.method) {
      const entry = this.pending.get(Number(msg.id));
      if (!entry) return;
      this.pending.delete(Number(msg.id));
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(
          new AcpJsonRpcError(
            typeof msg.error.code === "number" ? msg.error.code : -32000,
            msg.error.message ?? "ACP JSON-RPC error",
            msg.error.data,
          ),
        );
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    // 2. Bidirectional agent -> client request (MUST reply!)
    if (msg.id !== undefined && msg.method) {
      if (this.onServerRequest) {
        this.onServerRequest(msg.id, msg.method, msg.params ?? {});
      } else {
        this.replyError(msg.id, -32601, `Method ${msg.method} not supported by client`);
      }
      return;
    }

    // 3. One-way notification
    if (msg.method) {
      this.onNotification?.(msg.method, msg.params ?? {});
    }
  }
}
