import crypto from "node:crypto";
import type { RemoteDirEntry } from "@studio/protocol";

export type NodeOp = "list" | "read" | "write" | "mkdir" | "delete" | "exec" | "tree";

export interface NodeCommand {
  id: string;
  op: NodeOp;
  /** Relative path inside the node root ("" = root). */
  path: string;
  /** Relative working directory for exec. */
  cwd: string;
  /** Raw request body: file content for write, command text for exec. */
  body: Buffer | null;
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

const ONLINE_WINDOW_MS = 40_000;
const POLL_HOLD_MS = 25_000;
const DB_TOUCH_INTERVAL_MS = 30_000;

interface Inflight {
  resolve: (result: NodeCommandResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface NodeState {
  queue: NodeCommand[];
  waiter: ((cmd: NodeCommand | null) => void) | null;
  inflight: Map<string, Inflight>;
  lastPollAt: number;
  lastDbTouchAt: number;
}

/**
 * In-memory rendezvous between web API requests and the node's outbound
 * long-poll. Commands are queued per node; the node picks them up on
 * GET /tunnel/poll and posts outcomes to POST /tunnel/result.
 */
export class NodeHub {
  private readonly states = new Map<string, NodeState>();

  private state(nodeId: string): NodeState {
    let st = this.states.get(nodeId);
    if (!st) {
      st = { queue: [], waiter: null, inflight: new Map(), lastPollAt: 0, lastDbTouchAt: 0 };
      this.states.set(nodeId, st);
    }
    return st;
  }

  isOnline(nodeId: string, lastSeenAt: number | null): boolean {
    const st = this.states.get(nodeId);
    const last = Math.max(st?.lastPollAt ?? 0, lastSeenAt ?? 0);
    return Date.now() - last < ONLINE_WINDOW_MS;
  }

  /** True at most once per DB_TOUCH_INTERVAL_MS so poll traffic doesn't hammer SQLite. */
  consumeDbTouch(nodeId: string): boolean {
    const st = this.state(nodeId);
    const now = Date.now();
    if (now - st.lastDbTouchAt < DB_TOUCH_INTERVAL_MS) return false;
    st.lastDbTouchAt = now;
    return true;
  }

  enqueue(
    nodeId: string,
    lastSeenAt: number | null,
    input: Omit<NodeCommand, "id">,
    timeoutMs: number,
  ): Promise<NodeCommandResult> {
    if (!this.isOnline(nodeId, lastSeenAt)) return Promise.reject(new NodeOfflineError());
    const st = this.state(nodeId);
    const cmd: NodeCommand = { id: crypto.randomUUID(), ...input };
    return new Promise<NodeCommandResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        st.inflight.delete(cmd.id);
        const qi = st.queue.indexOf(cmd);
        if (qi >= 0) st.queue.splice(qi, 1);
        reject(new NodeTimeoutError(cmd.op, timeoutMs));
      }, timeoutMs);
      st.inflight.set(cmd.id, { resolve, reject, timer });
      if (st.waiter) {
        const waiter = st.waiter;
        st.waiter = null;
        waiter(cmd);
      } else {
        st.queue.push(cmd);
      }
    });
  }

  /** Node long-poll: resolves with the next command, or null after the hold window. */
  poll(nodeId: string): Promise<NodeCommand | null> {
    const st = this.state(nodeId);
    st.lastPollAt = Date.now();
    const queued = st.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      // A newer poll supersedes an older held one.
      if (st.waiter) st.waiter(null);
      const timer = setTimeout(() => {
        if (st.waiter === waiter) st.waiter = null;
        resolve(null);
      }, POLL_HOLD_MS);
      const waiter = (cmd: NodeCommand | null) => {
        clearTimeout(timer);
        resolve(cmd);
      };
      st.waiter = waiter;
    });
  }

  complete(nodeId: string, commandId: string, result: NodeCommandResult): boolean {
    const st = this.states.get(nodeId);
    const pending = st?.inflight.get(commandId);
    if (!st || !pending) return false;
    st.inflight.delete(commandId);
    clearTimeout(pending.timer);
    pending.resolve(result);
    return true;
  }

  drop(nodeId: string): void {
    const st = this.states.get(nodeId);
    if (!st) return;
    if (st.waiter) st.waiter(null);
    for (const pending of st.inflight.values()) {
      clearTimeout(pending.timer);
      pending.reject(new NodeOfflineError());
    }
    this.states.delete(nodeId);
  }
}

/** Relative-path jail shared by the web API and the node MCP bridge. */
export function nodePathError(p: string, allowEmpty: boolean): string | null {
  if (!p) return allowEmpty ? null : "Missing path";
  if (/^[\\/]/.test(p) || /^[A-Za-z]:/.test(p)) return "Absolute paths are not allowed on a node";
  if (p.split(/[\\/]/).includes("..")) return "Path must stay inside the node root";
  return null;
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
