export class NodeOfflineError extends Error {
  constructor(message = "Node is offline. Start sf agent or wake the machine first.") {
    super(message);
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

export class SfHubError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status = 502, code?: string) {
    super(message);
    this.name = "SfHubError";
    this.status = status;
    this.code = code;
  }
}

const SAFE_NODE_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;

export function assertSafeNodeId(id: string): boolean {
  const trimmed = id.trim();
  return trimmed.length > 0 && SAFE_NODE_ID_RE.test(trimmed) && trimmed !== "." && trimmed !== "..";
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

/** Relative-path jail shared by the web API, WS terminal, and the node MCP bridge. */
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

  const nodePath = baseNorm && subNorm ? `${baseNorm}/${subNorm}` : baseNorm || subNorm;
  return { ok: true, nodePath, displayPath: subNorm };
}
