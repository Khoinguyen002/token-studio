import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowseDirEntry, BrowseDirResponse } from "@studio/protocol";
import { ARCHIVES_ROOT, ATTACHMENTS_ROOT, CONVERSATIONS_ROOT, STUDIO_CONFIG_DIR } from "../config.js";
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
