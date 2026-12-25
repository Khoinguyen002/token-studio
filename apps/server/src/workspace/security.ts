import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowseDirEntry, BrowseDirResponse } from "@studio/protocol";
import { ARCHIVES_ROOT, ATTACHMENTS_ROOT, CONVERSATIONS_ROOT, STUDIO_CONFIG_DIR } from "../config.js";
import { isLikelyBinaryBuffer } from "../nodes/paths.js";
import { PathSecurityError } from "./fs.js";

const BROWSE_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".pnpm-store",
  "Library",
  ".Trash",
]);

const MAX_BROWSE_ENTRIES = 200;

export function isInsideRoot(realRoot: string, realCandidate: string): boolean {
  if (realCandidate === realRoot) return true;
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return realCandidate.startsWith(prefix);
}

function getRealConfigDir(): string {
  try {
    return fs.realpathSync(STUDIO_CONFIG_DIR);
  } catch {
    return path.resolve(STUDIO_CONFIG_DIR);
  }
}

function getRealHomeDir(): string {
  try {
    return fs.realpathSync(os.homedir());
  } catch {
    return path.resolve(os.homedir());
  }
}

/**
 * Validates that a user-supplied folder path is a safe project / working directory:
 * - Must exist and be a directory
 * - Cannot be filesystem root '/'
 * - Cannot be $HOME itself
 * - Cannot equal, be inside, or enclose ~/.config/token-studio (protects API key, runtime token & studio.db)
 */
export function assertSafeProjectPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new PathSecurityError("Directory path cannot be empty.");
  }

  const expanded = trimmed.startsWith("~/")
    ? path.join(os.homedir(), trimmed.slice(2))
    : trimmed === "~"
      ? os.homedir()
      : trimmed;

  const resolved = path.resolve(expanded);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Directory does not exist: ${resolved}`);
  }
  const stat = fs.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`Path is not a directory: ${resolved}`);
  }

  const realTarget = fs.realpathSync(resolved);
  const realHome = getRealHomeDir();
  const realConfigDir = getRealConfigDir();

  if (realTarget === path.parse(realTarget).root) {
    throw new PathSecurityError("Refusing to open filesystem root '/' as a project.");
  }
  if (realTarget === realHome) {
    throw new PathSecurityError(
      "Refusing to open entire home directory as a project. Choose a subfolder instead.",
    );
  }
  if (isInsideRoot(realConfigDir, realTarget) || isInsideRoot(realTarget, realConfigDir)) {
    throw new PathSecurityError(
      "Refusing to access K Studio config directory (protects local API keys and database).",
    );
  }

  return realTarget;
}

export function ensureScratchDir(sessionId: string): string {
  fs.mkdirSync(CONVERSATIONS_ROOT, { recursive: true, mode: 0o700 });
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) {
    throw new PathSecurityError("Invalid session id for scratch directory.");
  }
  const target = path.join(CONVERSATIONS_ROOT, safeId);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  return fs.realpathSync(target);
}

export function safeRemoveScratchDir(workDir: string, sessionId: string, isScratch: boolean): void {
  if (!isScratch) return;
  try {
    if (!fs.existsSync(workDir)) return;
    const realRoot = fs.realpathSync(CONVERSATIONS_ROOT);
    const realTarget = fs.realpathSync(workDir);
    if (path.dirname(realTarget) !== realRoot) return;
    if (path.basename(realTarget) !== sessionId) return;
    fs.rmSync(realTarget, { recursive: true, force: true });
  } catch {
    // best-effort cleanup only
  }
}

export function ensureAttachmentsDir(sessionId: string): string {
  fs.mkdirSync(ATTACHMENTS_ROOT, { recursive: true, mode: 0o700 });
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) {
    throw new PathSecurityError("Invalid session id for attachments directory.");
  }
  const target = path.join(ATTACHMENTS_ROOT, safeId);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  return fs.realpathSync(target);
}

/** Read-only counterpart to ensureAttachmentsDir: avoids creating empty directories on GET. */
export function getAttachmentsDirIfExists(sessionId: string): string | null {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId || safeId !== sessionId) {
    throw new PathSecurityError("Invalid session id for attachments directory.");
  }
  if (!fs.existsSync(ATTACHMENTS_ROOT)) return null;
  const realRoot = fs.realpathSync(ATTACHMENTS_ROOT);
  const candidate = path.join(realRoot, safeId);
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isDirectory()) {
    return null;
  }
  const realCandidate = fs.realpathSync(candidate);
  if (!isInsideRoot(realRoot, realCandidate) || path.dirname(realCandidate) !== realRoot) {
    throw new PathSecurityError("Attachments directory escapes root.");
  }
  return realCandidate;
}

export function resolveAttachmentPath(sessionId: string, fileName: string): string {
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId || safeId !== sessionId) {
    throw new PathSecurityError("Invalid session id.");
  }
  if (
    !fileName ||
    fileName.includes("/") ||
    fileName.includes("\\") ||
    fileName.includes("..")
  ) {
    throw new PathSecurityError("Invalid attachment filename.");
  }
  const sessionDir = path.join(ATTACHMENTS_ROOT, safeId);
  if (!fs.existsSync(sessionDir)) {
    throw new PathSecurityError("Attachment not found.");
  }
  const realRoot = fs.realpathSync(sessionDir);
  const candidate = path.resolve(realRoot, fileName);
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    throw new PathSecurityError("Attachment not found.");
  }
  const realCandidate = fs.realpathSync(candidate);
  if (!isInsideRoot(realRoot, realCandidate) || path.dirname(realCandidate) !== realRoot) {
    throw new PathSecurityError("Attachment path escapes session directory.");
  }
  return realCandidate;
}

export function safeRemoveAttachmentsDir(sessionId: string): void {
  try {
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safeId) return;
    const target = path.join(ATTACHMENTS_ROOT, safeId);
    if (!fs.existsSync(target)) return;
    const realRoot = fs.realpathSync(ATTACHMENTS_ROOT);
    const realTarget = fs.realpathSync(target);
    if (path.dirname(realTarget) !== realRoot) return;
    if (path.basename(realTarget) !== safeId) return;
    fs.rmSync(realTarget, { recursive: true, force: true });
  } catch {
    // best-effort cleanup only
  }
}

export function ensureSessionArchiveDir(sessionId: string): string {
  fs.mkdirSync(ARCHIVES_ROOT, { recursive: true, mode: 0o700 });
  const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!safeId) {
    throw new PathSecurityError("Invalid session id for archives directory.");
  }
  const target = path.join(ARCHIVES_ROOT, safeId);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  return fs.realpathSync(target);
}

export function safeRemoveSessionArchivesDir(sessionId: string): void {
  try {
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
    if (!safeId) return;
    const target = path.join(ARCHIVES_ROOT, safeId);
    if (!fs.existsSync(target)) return;
    const realRoot = fs.realpathSync(ARCHIVES_ROOT);
    const realTarget = fs.realpathSync(target);
    if (path.dirname(realTarget) !== realRoot) return;
    if (path.basename(realTarget) !== safeId) return;
    fs.rmSync(realTarget, { recursive: true, force: true });
  } catch {
    // best-effort cleanup only
  }
}

export function getFastGitBranch(dirPath: string): { isGitRepo: boolean; gitBranch?: string } {
  try {
    const dotGit = path.join(dirPath, ".git");
    if (!fs.existsSync(dotGit)) {
      return { isGitRepo: false };
    }
    const stat = fs.statSync(dotGit);
    let headFile: string;
    if (stat.isDirectory()) {
      headFile = path.join(dotGit, "HEAD");
    } else if (stat.isFile()) {
      const content = fs.readFileSync(dotGit, "utf8").trim();
      const match = /^gitdir:\s*(.+)$/i.exec(content);
      if (!match?.[1]) return { isGitRepo: true };
      const gitDir = path.resolve(dirPath, match[1].trim());
      headFile = path.join(gitDir, "HEAD");
    } else {
      return { isGitRepo: false };
    }

    if (!fs.existsSync(headFile)) return { isGitRepo: true };
    const head = fs.readFileSync(headFile, "utf8").trim();
    const refPrefix = "ref: refs/heads/";
    if (head.startsWith(refPrefix)) {
      return { isGitRepo: true, gitBranch: head.slice(refPrefix.length) };
    }
    if (head.length >= 7) {
      return { isGitRepo: true, gitBranch: head.slice(0, 7) };
    }
    return { isGitRepo: true };
  } catch {
    return { isGitRepo: false };
  }
}

export async function browseDirectoriesInHome(requestedPath?: string): Promise<BrowseDirResponse> {
  const realHome = getRealHomeDir();
  const realConfigDir = getRealConfigDir();

  let targetRaw = requestedPath?.trim() || realHome;
  if (targetRaw.startsWith("~/")) {
    targetRaw = path.join(realHome, targetRaw.slice(2));
  } else if (targetRaw === "~") {
    targetRaw = realHome;
  }

  const resolved = path.resolve(targetRaw);
  let realTarget: string;
  try {
    realTarget = await fs.promises.realpath(resolved);
  } catch {
    throw new Error(`Directory does not exist: ${resolved}`);
  }

  if (!isInsideRoot(realHome, realTarget)) {
    throw new PathSecurityError("Directory browsing is restricted to inside your home folder.");
  }
  if (isInsideRoot(realConfigDir, realTarget)) {
    throw new PathSecurityError("Refusing to browse K Studio internal config directory.");
  }

  const stat = await fs.promises.stat(realTarget);
  if (!stat.isDirectory()) {
    throw new Error(`Not a directory: ${realTarget}`);
  }

  const dirents = await fs.promises.readdir(realTarget, { withFileTypes: true });
  const entries: BrowseDirEntry[] = [];
  let truncated = false;

  const sorted = dirents
    .filter((d) => d.isDirectory() && !BROWSE_SKIP_DIRS.has(d.name))
    .sort((a, b) => {
      const aDot = a.name.startsWith(".");
      const bDot = b.name.startsWith(".");
      if (aDot !== bDot) return aDot ? 1 : -1;
      return a.name.localeCompare(b.name);
    });

  for (const dirent of sorted) {
    if (entries.length >= MAX_BROWSE_ENTRIES) {
      truncated = true;
      break;
    }
    const candidate = path.join(realTarget, dirent.name);
    let realCandidate: string;
    try {
      realCandidate = await fs.promises.realpath(candidate);
    } catch {
      continue;
    }
    if (!isInsideRoot(realHome, realCandidate)) continue;
    if (isInsideRoot(realConfigDir, realCandidate)) continue;

    const isGitRepo = fs.existsSync(path.join(realCandidate, ".git"));
    entries.push({
      name: dirent.name,
      path: realCandidate,
      isGitRepo,
    });
  }

  const parentCandidate = path.dirname(realTarget);
  const parentPath =
    realTarget !== realHome && isInsideRoot(realHome, parentCandidate) ? parentCandidate : null;

  return {
    currentPath: realTarget,
    parentPath,
    homePath: realHome,
    entries,
    truncated,
  };
}

export const MAX_INLINE_TEXT_BYTES = 128 * 1024; // inline UTF-8 text up to 128 KB
export const MAX_INLINE_TEXT_CHARS = 60_000;

export const TEXT_ATTACHMENT_EXTS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".mdx",
  ".json",
  ".jsonl",
  ".csv",
  ".tsv",
  ".log",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".zsh",
  ".bash",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sql",
  ".graphql",
  ".env",
]);

export function isLikelyTextAttachment(fileName: string, mimeType: string, buf: Buffer): boolean {
  if (buf.byteLength > MAX_INLINE_TEXT_BYTES) return false;
  const ext = path.extname(fileName).toLowerCase();
  const mimeLower = mimeType.toLowerCase();
  const hint =
    mimeLower.startsWith("text/") ||
    mimeLower === "application/json" ||
    mimeLower === "application/xml" ||
    mimeLower === "application/javascript" ||
    mimeLower.startsWith("application/json;") ||
    mimeLower.startsWith("application/xml;") ||
    mimeLower.startsWith("text/javascript") ||
    TEXT_ATTACHMENT_EXTS.has(ext);
  if (!hint) return false;
  return !isLikelyBinaryBuffer(buf);
}

const ATTACHMENT_FORCE_DOWNLOAD_EXTS = new Set([
  ".html",
  ".htm",
  ".xhtml",
  ".mhtml",
  ".mht",
  ".xml",
  ".js",
  ".mjs",
  ".cjs",
]);

export function inferAttachmentMime(fileName: string, fallback?: string): string {
  const ext = path.extname(fileName).toLowerCase();
  const byExt: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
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
    ".json": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".mdx": "text/markdown; charset=utf-8",
    ".log": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".tsv": "text/tab-separated-values; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".xhtml": "application/xhtml+xml; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".cjs": "text/javascript; charset=utf-8",
    ".zip": "application/zip",
    ".gz": "application/gzip",
    ".tar": "application/x-tar",
    ".apk": "application/vnd.android.package-archive",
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
  return byExt[ext] ?? (fallback || "application/octet-stream");
}

export function shouldForceDownloadAttachment(fileName: string): boolean {
  return ATTACHMENT_FORCE_DOWNLOAD_EXTS.has(path.extname(fileName).toLowerCase());
}

export function buildAttachmentDisposition(storedOrOriginalName: string): string {
  const stripped = storedOrOriginalName.replace(/^[0-9a-f]{8}-/i, "");
  const cleanOriginal = stripped.replace(/[\r\n/\\]+/g, "_").trim() || "attachment";
  const ascii =
    cleanOriginal
      .replace(/["\\]/g, "_")
      .replace(/[^\x20-\x7E]/g, "_") || "attachment";
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(cleanOriginal)}`;
}
