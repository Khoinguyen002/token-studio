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

const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:(?:$|[/\\])/;

/**
 * Normalize a validated node path to forward slashes, uppercased Windows drive letter
 * (if present), no duplicate slashes, and no trailing slash (so `d:\Projects\` -> `D:/Projects`,
 * `d:/` -> `D:`).
 */
export function normalizeNodePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (WINDOWS_DRIVE_PREFIX_RE.test(trimmed)) {
    const drive = `${trimmed[0]!.toUpperCase()}:`;
    const rest = trimmed
      .slice(2)
      .split(/[\\/]/)
      .filter((s) => s.length > 0 && s !== ".");
    return rest.length > 0 ? `${drive}/${rest.join("/")}` : drive;
  }
  return trimmed
    .split(/[\\/]/)
    .filter((s) => s.length > 0 && s !== ".")
    .join("/");
}

/** Relative-path (and optional Windows drive-rooted path) jail shared by web API, WS terminal, and node MCP bridge. */
export function nodePathError(
  p: string,
  allowEmpty: boolean,
  opts?: { allowDrive?: boolean },
): string | null {
  if (p.includes("\0")) return "Invalid path";
  const trimmed = p.trim();
  if (!trimmed) return allowEmpty ? null : "Missing path";
  if (/^[\\/]/.test(trimmed)) return "Absolute paths are not allowed on a node";

  if (/^[A-Za-z]:/.test(trimmed)) {
    if (opts?.allowDrive === false) {
      return "Drive paths are not allowed inside a scoped project path";
    }
    if (!WINDOWS_DRIVE_PREFIX_RE.test(trimmed)) {
      return "Invalid Windows drive path (expected e.g. D: or D:/folder)";
    }
    const segs = trimmed.slice(2).split(/[\\/]/);
    if (segs.includes("..")) return "Path must stay inside the drive root";
    const norm = segs.filter((s) => s.length > 0 && s !== ".");
    if (norm.length === 0 && !allowEmpty) {
      return "Missing or drive root path is not allowed";
    }
    return null;
  }

  const segs = trimmed.split(/[\\/]/);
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
  const baseTrimmed = baseRel.trim();
  if (baseTrimmed) {
    const baseErr = nodePathError(baseTrimmed, true);
    if (baseErr) return { ok: false, error: baseErr };
  }
  const subErr = nodePathError(subRel, allowEmpty, { allowDrive: !baseTrimmed });
  if (subErr) return { ok: false, error: subErr };

  const baseNorm = normalizeNodePath(baseTrimmed);
  const subNorm = normalizeNodePath(subRel);

  const nodePath = baseNorm && subNorm ? `${baseNorm}/${subNorm}` : baseNorm || subNorm;
  return { ok: true, nodePath, displayPath: subNorm };
}
