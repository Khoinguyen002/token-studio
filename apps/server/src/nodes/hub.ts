import crypto from "node:crypto";
import type { RemoteDirEntry } from "@studio/protocol";

export type NodeOp =
  | "list"
  | "read"
  | "write"
  | "mkdir"
  | "delete"
  | "exec"
  | "tree"
  | "glob"
  | "grep"
  | "cancel";

export interface NodeSocketHandle {
  send: (cmd: NodeCommand) => boolean;
  close: (code: number, reason: string) => void;
}

export interface NodeCommand {
  id: string;
  op: NodeOp;
  /** Relative path inside the node root ("" = root). */
  path: string;
  /** Relative working directory for exec. */
  cwd: string;
  /** Raw request body: file content for write, command text for exec. */
  body: Buffer | null;
  /** Execution timeout advertised to the node script (ms). */
  timeoutMs?: number;
}

export interface NodeCommandResult {
  ok: boolean;
  exitCode: number | null;
  mtimeMs: number | null;
  body: Buffer;
}

export class NodeOfflineError extends Error {
  constructor() {
    super("Node is offline. Run the connect command on the machine first.");
    this.name = "NodeOfflineError";
  }
}

export class NodeTimeoutError extends Error {
  constructor(op: string, timeoutMs: number) {
    super(`Node did not answer "${op}" within ${Math.round(timeoutMs / 1000)}s.`);
    this.name = "NodeTimeoutError";
  }
}

export class NodeAbortedError extends Error {
  constructor(op: string) {
    super(`Node command "${op}" was aborted.`);
    this.name = "NodeAbortedError";
  }
}

const ONLINE_WINDOW_MS = 40_000;
const POLL_HOLD_MS = 25_000;
const DB_TOUCH_INTERVAL_MS = 30_000;

export interface PollOutcome {
  cmd: NodeCommand | null;
  superseded?: boolean;
}

interface Inflight {
  resolve: (result: NodeCommandResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

interface NodeState {
  queue: NodeCommand[];
  waiter: ((outcome: PollOutcome) => void) | null;
  socket: NodeSocketHandle | null;
  inflight: Map<string, Inflight>;
  lastPollAt: number;
  lastDbTouchAt: number;
}

/**
 * In-memory rendezvous between web API requests and the node's outbound
 * WebSocket (/tunnel/ws) or HTTP long-poll (/tunnel/poll). Commands are
 * pushed over the active socket or picked up via poll and completed on
 * WS frames / POST /tunnel/result.
 */
export class NodeHub {
  private readonly states = new Map<string, NodeState>();

  private state(nodeId: string): NodeState {
    let st = this.states.get(nodeId);
    if (!st) {
      st = {
        queue: [],
        waiter: null,
        socket: null,
        inflight: new Map(),
        lastPollAt: 0,
        lastDbTouchAt: 0,
      };
      this.states.set(nodeId, st);
    }
    return st;
  }

  private dispatchToNode(st: NodeState, cmd: NodeCommand, priority = false): void {
    if (st.socket) {
      if (st.socket.send(cmd)) return;
      st.socket = null;
    }
    if (st.waiter) {
      const waiter = st.waiter;
      st.waiter = null;
      waiter({ cmd });
      return;
    }
    if (priority) st.queue.unshift(cmd);
    else st.queue.push(cmd);
  }

  isOnline(nodeId: string, lastSeenAt: number | null): boolean {
    const st = this.states.get(nodeId);
    if (st && (st.socket !== null || st.waiter !== null || st.inflight.size > 0)) return true;
    const last = Math.max(st?.lastPollAt ?? 0, lastSeenAt ?? 0);
    return Date.now() - last < ONLINE_WINDOW_MS;
  }

  attachSocket(nodeId: string, socket: NodeSocketHandle): void {
    const st = this.state(nodeId);
    st.lastPollAt = Date.now();
    if (st.socket && st.socket !== socket) {
      const prev = st.socket;
      st.socket = null;
      prev.close(4009, "Superseded by another tunnel connection");
    }
    if (st.waiter) {
      const waiter = st.waiter;
      st.waiter = null;
      waiter({ cmd: null, superseded: true });
    }
    st.socket = socket;
    while (st.queue.length > 0) {
      const next = st.queue[0]!;
      if (!socket.send(next)) break;
      st.queue.shift();
    }
  }

  detachSocket(nodeId: string, socket: NodeSocketHandle): void {
    const st = this.states.get(nodeId);
    if (st && st.socket === socket) {
      st.socket = null;
    }
  }

  heartbeat(nodeId: string): void {
    this.state(nodeId).lastPollAt = Date.now();
  }

  /** True at most once per DB_TOUCH_INTERVAL_MS so poll traffic doesn't hammer SQLite. */
  consumeDbTouch(nodeId: string): boolean {
    const st = this.state(nodeId);
    const now = Date.now();
    if (now - st.lastDbTouchAt < DB_TOUCH_INTERVAL_MS) return false;
    st.lastDbTouchAt = now;
    return true;
  }

  /** Best-effort high-priority cancel command for a dispatched exec job. */
  sendCancel(nodeId: string, targetCmdId: string): void {
    const st = this.states.get(nodeId);
    if (!st) return;
    const cancelCmd: NodeCommand = {
      id: crypto.randomUUID(),
      op: "cancel",
      path: targetCmdId,
      cwd: "",
      body: null,
      timeoutMs: 5_000,
    };
    this.dispatchToNode(st, cancelCmd, true);
  }

  enqueue(
    nodeId: string,
    lastSeenAt: number | null,
    input: Omit<NodeCommand, "id" | "timeoutMs">,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<NodeCommandResult> {
    if (signal?.aborted) return Promise.reject(new NodeAbortedError(input.op));
    if (!this.isOnline(nodeId, lastSeenAt)) return Promise.reject(new NodeOfflineError());
    const st = this.state(nodeId);
    const cmd: NodeCommand = { id: crypto.randomUUID(), ...input, timeoutMs };
    return new Promise<NodeCommandResult>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        st.inflight.delete(cmd.id);
        const qi = st.queue.indexOf(cmd);
        if (qi >= 0) st.queue.splice(qi, 1);
        reject(new NodeTimeoutError(cmd.op, timeoutMs));
      }, timeoutMs);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        st.inflight.delete(cmd.id);
        const qi = st.queue.indexOf(cmd);
        if (qi >= 0) {
          st.queue.splice(qi, 1);
        } else if (cmd.op === "exec") {
          this.sendCancel(nodeId, cmd.id);
        }
        reject(new NodeAbortedError(cmd.op));
      };
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      st.inflight.set(cmd.id, {
        resolve: (res) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(res);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
        timer,
        cleanup,
      });
      this.dispatchToNode(st, cmd, false);
    });
  }

  /**
   * Node long-poll: resolves with the next command, null after the hold window
   * or client abort, or `{ cmd: null, superseded: true }` if another poll took over.
   */
  poll(nodeId: string, signal?: AbortSignal): Promise<PollOutcome> {
    const st = this.state(nodeId);
    st.lastPollAt = Date.now();
    if (st.socket) {
      const prev = st.socket;
      st.socket = null;
      prev.close(4009, "Superseded by long-poll");
    }
    if (signal?.aborted) return Promise.resolve({ cmd: null });

    const queued = st.queue.shift();
    if (queued) return Promise.resolve({ cmd: queued });

    return new Promise((resolve) => {
      // A newer poll supersedes an older held one.
      if (st.waiter) {
        const prev = st.waiter;
        st.waiter = null;
        prev({ cmd: null, superseded: true });
      }

      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };

      const finish = (outcome: PollOutcome) => {
        if (settled) return;
        settled = true;
        if (st.waiter === finish) st.waiter = null;
        cleanup();
        resolve(outcome);
      };

      const onAbort = () => finish({ cmd: null });

      const timer = setTimeout(() => {
        finish({ cmd: null });
      }, POLL_HOLD_MS);

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      st.waiter = finish;
    });
  }

  complete(nodeId: string, commandId: string, result: NodeCommandResult): boolean {
    const st = this.states.get(nodeId);
    if (!st) return false;
    st.lastPollAt = Date.now();
    const pending = st.inflight.get(commandId);
    if (!pending) return false;
    st.inflight.delete(commandId);
    pending.cleanup();
    pending.resolve(result);
    return true;
  }

  drop(nodeId: string): void {
    const st = this.states.get(nodeId);
    if (!st) return;
    if (st.socket) {
      const sock = st.socket;
      st.socket = null;
      sock.close(4001, "Node disconnected");
    }
    if (st.waiter) {
      const waiter = st.waiter;
      st.waiter = null;
      waiter({ cmd: null });
    }
    for (const pending of st.inflight.values()) {
      pending.cleanup();
      pending.reject(new NodeOfflineError());
    }
    this.states.delete(nodeId);
  }

  dropAll(): void {
    for (const nodeId of [...this.states.keys()]) {
      this.drop(nodeId);
    }
  }
}

/** Heuristic binary check: NUL byte or >30% non-printable control bytes in first 8KB. */
export function isLikelyBinaryBuffer(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8192);
  if (len === 0) return false;
  let ctrlCount = 0;
  for (let i = 0; i < len; i++) {
    const b = buf[i]!;
    if (b === 0) return true;
    if (b < 32 && b !== 9 && b !== 10 && b !== 13 && b !== 12 && b !== 8 && b !== 27) {
      ctrlCount++;
    }
  }
  return len >= 16 && ctrlCount / len > 0.3;
}

/** Relative-path jail shared by the web API and the node MCP bridge. */
export function nodePathError(p: string, allowEmpty: boolean): string | null {
  if (p.includes("\0")) return "Invalid path";
  if (!p) return allowEmpty ? null : "Missing path";
  if (/^[\\/]/.test(p) || /^[A-Za-z]:/.test(p)) return "Absolute paths are not allowed on a node";
  const segs = p.split(/[\\/]/);
  if (segs.includes("..")) return "Path must stay inside the node root";
  const norm = segs.filter((s) => s.length > 0 && s !== ".");
  if (norm.length === 0 && !allowEmpty) return "Missing or root path is not allowed";
  return null;
}

/**
 * Scope a relative user/agent path inside an optional project base path on a node.
 * Returns both the path sent over the tunnel (`nodePath`) and the normalized path
 * shown back to the scoped workspace/agent (`displayPath`).
 */
export function resolveNodeScopedPath(
  baseRel: string,
  subRel: string,
  allowEmpty: boolean,
): { ok: true; nodePath: string; displayPath: string } | { ok: false; error: string } {
  if (baseRel) {
    const baseErr = nodePathError(baseRel, true);
    if (baseErr) return { ok: false, error: baseErr };
  }
  const subErr = nodePathError(subRel, allowEmpty);
  if (subErr) return { ok: false, error: subErr };

  const baseNorm = baseRel
    .split(/[\\/]/)
    .filter((s) => s.length > 0 && s !== ".")
    .join("/");
  const subNorm = subRel
    .split(/[\\/]/)
    .filter((s) => s.length > 0 && s !== ".")
    .join("/");

  const nodePath =
    baseNorm && subNorm ? `${baseNorm}/${subNorm}` : baseNorm || subNorm;
  return { ok: true, nodePath, displayPath: subNorm };
}

/** Fixed-window per-key rate limiter for public /tunnel/* endpoints. */
export class TunnelRateLimiter {
  private readonly windowMs: number;
  private readonly maxHits: number;
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(opts: { windowMs: number; maxHits: number }) {
    this.windowMs = opts.windowMs;
    this.maxHits = opts.maxHits;
  }

  private prune(now: number): void {
    if (this.buckets.size <= 500) return;
    for (const [k, b] of this.buckets) {
      if (b.resetAt <= now) this.buckets.delete(k);
    }
  }

  /** Check current status without incrementing (useful for auth-failure blocks). */
  isBlocked(key: string): { blocked: boolean; retryAfterSec: number } {
    const now = Date.now();
    const b = this.buckets.get(key);
    if (!b || b.resetAt <= now) return { blocked: false, retryAfterSec: 0 };
    if (b.count < this.maxHits) return { blocked: false, retryAfterSec: 0 };
    return {
      blocked: true,
      retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
    };
  }

  /** Increment hit counter and return whether the request is allowed. */
  check(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    this.prune(now);
    let b = this.buckets.get(key);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, b);
    }
    b.count += 1;
    if (b.count > this.maxHits) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((b.resetAt - now) / 1000)),
      };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  /** Record an event (e.g. failed auth); returns true if still under limit. */
  record(key: string): boolean {
    return this.check(key).allowed;
  }
}

/** Parse the tab-separated listing produced by the node scripts. */
export function parseDirList(body: Buffer, basePath: string): RemoteDirEntry[] {
  const entries: RemoteDirEntry[] = [];
  for (const line of body.toString("utf8").split("\n")) {
    if (!line) continue;
    const t1 = line.indexOf("\t");
    const t2 = line.indexOf("\t", t1 + 1);
    const t3 = line.indexOf("\t", t2 + 1);
    if (t1 < 1 || t2 < 0 || t3 < 0) continue;
    const name = line.slice(t3 + 1);
    if (!name) continue;
    entries.push({
      name,
      path: basePath ? `${basePath}/${name}` : name,
      type: line.slice(0, t1) === "d" ? "directory" : "file",
      size: Number(line.slice(t1 + 1, t2)) || 0,
      mtimeMs: (Number(line.slice(t2 + 1, t3)) || 0) * 1000,
    });
  }
  entries.sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1,
  );
  return entries;
}
