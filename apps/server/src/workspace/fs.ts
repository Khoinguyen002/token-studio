import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { FileNode, FileReadResult } from "@studio/protocol";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  ".pnpm-store",
  ".next",
  ".turbo",
  "coverage",
]);

const MAX_READ_BYTES = 2 * 1024 * 1024; // 2 MB

export class ConflictError extends Error {
  readonly currentHash: string;
  constructor(message: string, currentHash: string) {
    super(message);
    this.name = "ConflictError";
    this.currentHash = currentHash;
  }
}

export class PathSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSecurityError";
  }
}

export function sha256(content: string | Buffer): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function isInsideRoot(realRoot: string, realCandidate: string): boolean {
  if (realCandidate === realRoot) return true;
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return realCandidate.startsWith(prefix);
}

/**
 * Symlink-safe path resolution.
 * For non-existent targets (e.g. creating a new file), walks up to the nearest
 * existing ancestor and validates its realpath is inside workspaceRoot.
 */
export function resolveSafePath(workspaceRoot: string, relPath: string): string {
  const realRoot = fs.realpathSync(workspaceRoot);
  const cleaned = relPath.replace(/^\/+/, "");
  const resolved = path.resolve(realRoot, cleaned);

  if (!isInsideRoot(realRoot, resolved)) {
    throw new PathSecurityError(`Path escapes workspace root: ${relPath}`);
  }

  if (fs.existsSync(resolved)) {
    const realTarget = fs.realpathSync(resolved);
    if (!isInsideRoot(realRoot, realTarget)) {
      throw new PathSecurityError(`Symlink escapes workspace root: ${relPath}`);
    }
    return realTarget;
  }

  // Walk up to nearest existing parent to prevent symlink traversal on creation
  let cursor = path.dirname(resolved);
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  if (fs.existsSync(cursor)) {
    const realParent = fs.realpathSync(cursor);
    if (!isInsideRoot(realRoot, realParent)) {
      throw new PathSecurityError(`Ancestor symlink escapes workspace root: ${relPath}`);
    }
  }

  return resolved;
}

export function inferLanguage(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".ts": "typescript",
    ".tsx": "typescript",
    ".mts": "typescript",
    ".cts": "typescript",
    ".js": "javascript",
    ".jsx": "javascript",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".json": "json",
    ".md": "markdown",
    ".css": "css",
    ".scss": "scss",
    ".html": "html",
    ".py": "python",
    ".go": "go",
    ".rs": "rust",
    ".sh": "shell",
    ".zsh": "shell",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "ini",
    ".sql": "sql",
    ".xml": "xml",
  };
  return map[ext] ?? "plaintext";
}

const MEDIA_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".flac": "audio/flac",
  ".aac": "audio/aac",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".ppt": "application/vnd.ms-powerpoint",
  ".rtf": "application/rtf",
};

/** Best-effort media Content-Type for inline preview of node workspace files. */
export function inferMediaMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MEDIA_MIME_BY_EXT[ext] ?? "application/octet-stream";
}

/** Parse a single `bytes=start-end` Range header (video/audio seeking). */
export function parseByteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const rawStart = m[1] ? Number(m[1]) : NaN;
  let end = m[2] ? Number(m[2]) : NaN;
  let start = rawStart;
  if (!Number.isFinite(start) && Number.isFinite(end)) {
    // Suffix form: bytes=-N -> last N bytes.
    start = Math.max(0, size - end);
    end = size - 1;
  }
  if (!Number.isFinite(start)) return null;
  if (!Number.isFinite(end) || end >= size) end = size - 1;
  if (start < 0 || start >= size || end < start) return null;
  return { start, end };
}

export class WorkspaceFsService {
  private readonly recentWrites = new Map<string, { hash: string; expiresAt: number }>();

  private writeKey(workspaceRoot: string, relPath: string): string {
    let realRoot = workspaceRoot;
    try {
      realRoot = fs.realpathSync(workspaceRoot);
    } catch {
      // fallback to provided root
    }
    return `${realRoot}::${relPath}`;
  }

  isSelfWrite(workspaceRoot: string, relPath: string, currentHash?: string): boolean {
    const key = this.writeKey(workspaceRoot, relPath);
    const rec = this.recentWrites.get(key);
    if (!rec) return false;
    if (Date.now() > rec.expiresAt) {
      this.recentWrites.delete(key);
      return false;
    }
    if (!currentHash) return true;
    return rec.hash === currentHash;
  }

  recordSelfWrite(workspaceRoot: string, relPath: string, hash: string): void {
    const key = this.writeKey(workspaceRoot, relPath);
    this.recentWrites.set(key, { hash, expiresAt: Date.now() + 1800 });
  }

  listTree(workspaceRoot: string, maxDepth = 5, maxNodes = 5000): FileNode[] {
    const realRoot = fs.realpathSync(workspaceRoot);
    let nodeCount = 0;

    const walk = (dir: string, depth: number): FileNode[] => {
      if (depth > maxDepth || nodeCount >= maxNodes) return [];
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return [];
      }

      const nodes: FileNode[] = [];
      for (const entry of entries) {
        if (nodeCount >= maxNodes) break;
        if (IGNORED_DIRS.has(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        const relPath = path.relative(realRoot, fullPath).split(path.sep).join("/");

        if (entry.isDirectory()) {
          nodeCount++;
          nodes.push({
            name: entry.name,
            path: relPath,
            type: "directory",
            children: walk(fullPath, depth + 1),
          });
        } else if (entry.isFile()) {
          nodeCount++;
          let size: number | undefined;
          try {
            size = fs.statSync(fullPath).size;
          } catch {
            // ignore
          }
          nodes.push({
            name: entry.name,
            path: relPath,
            type: "file",
            size,
          });
        }
      }

      nodes.sort((a, b) => {
        if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return nodes;
    };

    return walk(realRoot, 0);
  }

  readFile(workspaceRoot: string, relPath: string): FileReadResult {
    const fullPath = resolveSafePath(workspaceRoot, relPath);
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) {
      throw new Error(`Not a file: ${relPath}`);
    }
    if (stat.size > MAX_READ_BYTES) {
      throw new Error(
        `File exceeds 2MB editor limit (${(stat.size / 1024 / 1024).toFixed(2)} MB): ${relPath}`,
      );
    }

    const buf = fs.readFileSync(fullPath);
    // Detect binary via null byte in first 8KB
    const probeLen = Math.min(buf.length, 8192);
    for (let i = 0; i < probeLen; i++) {
      if (buf[i] === 0) {
        throw new Error(`Binary file cannot be opened in text editor: ${relPath}`);
      }
    }

    const content = buf.toString("utf8");
    const hash = sha256(buf);
    return {
      path: relPath,
      content,
      hash,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      language: inferLanguage(relPath),
    };
  }

  writeFile(
    workspaceRoot: string,
    relPath: string,
    content: string,
    expectedHash?: string,
    force = false,
  ): { path: string; hash: string; mtimeMs: number } {
    const fullPath = resolveSafePath(workspaceRoot, relPath);

    if (expectedHash && !force && fs.existsSync(fullPath)) {
      const currentHash = sha256(fs.readFileSync(fullPath));
      if (currentHash !== expectedHash) {
        throw new ConflictError(
          "File has changed on disk since you opened it (possibly edited by an Agent).",
          currentHash,
        );
      }
    }

    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const buf = Buffer.from(content, "utf8");
    const newHash = sha256(buf);
    this.recordSelfWrite(workspaceRoot, relPath, newHash);
    fs.writeFileSync(fullPath, buf);
    const stat = fs.statSync(fullPath);
    return { path: relPath, hash: newHash, mtimeMs: stat.mtimeMs };
  }

  createPath(
    workspaceRoot: string,
    relPath: string,
    type: "file" | "directory",
    content = "",
  ): { path: string } {
    const fullPath = resolveSafePath(workspaceRoot, relPath);
    if (fs.existsSync(fullPath)) {
      throw new Error(`Path already exists: ${relPath}`);
    }
    if (type === "directory") {
      fs.mkdirSync(fullPath, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      const buf = Buffer.from(content, "utf8");
      this.recordSelfWrite(workspaceRoot, relPath, sha256(buf));
      fs.writeFileSync(fullPath, buf);
    }
    return { path: relPath };
  }

  deletePath(workspaceRoot: string, relPath: string): void {
    const fullPath = resolveSafePath(workspaceRoot, relPath);
    const realRoot = fs.realpathSync(workspaceRoot);
    if (fullPath === realRoot) {
      throw new PathSecurityError("Cannot delete workspace root");
    }
    fs.rmSync(fullPath, { recursive: true, force: true });
  }
}
