import crypto from "node:crypto";
import { editOutcome, normalizeEdit, traceEdit, unknownEditKeys, type EditTrace } from "./edit-diagnostics.js";
import fs from "node:fs";
import path from "node:path";
import type { NodeMcpConfig, PermissionMode, RemoteDirEntry } from "@studio/protocol";
import { ensureAttachmentsDir, getAttachmentsDirIfExists, inferAttachmentMime, isInsideRoot } from "../workspace/security.js";
import type { Context } from "hono";
import { z } from "zod";
import {
  isLikelyBinaryBuffer,
  NodeAbortedError,
  NodeOfflineError,
  NodeTimeoutError,
  resolveNodeScopedPath,
  SfHubError,
} from "./paths.js";
import { getNodeGitDiff, getNodeGitLog, getNodeGitStatus } from "./git.js";
import type { SfClient, SfFsRequest, SfFsResponse } from "./sf-client.js";
import { sha256 } from "../workspace/fs.js";
import type { TurnToolGate } from "../agent/turn-tool-gate.js";

const MCP_TOKEN_GRACE_MS = 5_000;
const MCP_TOKEN_ENV_VAR = "STUDIO_NODE_MCP_TOKEN";
const FS_TIMEOUT_MS = 30_000;
const EXEC_TIMEOUT_MS = 120_000;
const EDIT_FALLBACK_TTL_MS = 5 * 60_000;
const MAX_PUSH_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_PULL_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const LEGACY_SF_WRITE_LIMIT_BYTES = 4 * 1024 * 1024;
const LEGACY_SF_READ_LIMIT_BYTES = 4 * 1024 * 1024;
const PUSH_ATTACHMENT_TIMEOUT_MS = 60_000;
const PULL_ATTACHMENT_TIMEOUT_MS = 60_000;

interface NodeMcpTurnContext {
  editTrace?: EditTrace;
  token: string;
  sessionId: string;
  turnId: string;
  nodeId: string;
  nodeName: string;
  nodePlatform?: string | null;
  projectPath: string;
  permissionMode: PermissionMode;
  modelSupportsVision?: boolean;
  abortSignal?: AbortSignal;
  turnGate?: TurnToolGate;
  graceTimer?: NodeJS.Timeout;
}

function combineSignals(a?: AbortSignal, b?: AbortSignal): AbortSignal | undefined {
  if (a && b) return AbortSignal.any([a, b]);
  return a ?? b;
}

const PathArgs = z.object({ path: z.string().max(4096) });
const OptionalPathArgs = z.object({ path: z.string().max(4096).optional() });
const TreeArgs = z.object({
  path: z.string().max(4096).optional(),
  maxEntries: z.number().int().min(1).max(2000).optional(),
});
const GlobArgs = z.object({
  pattern: z.string().min(1).max(500),
  path: z.string().max(4096).optional(),
  maxResults: z.number().int().min(1).max(500).optional(),
});
const GrepArgs = z.object({
  pattern: z.string().min(1).max(500),
  path: z.string().max(4096).optional(),
  glob: z.string().max(256).optional(),
  caseSensitive: z.boolean().optional(),
  regex: z.boolean().optional(),
  maxResults: z.number().int().min(1).max(200).optional(),
});
const ReadArgs = z.object({
  path: z.string().min(1).max(4096),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
});
const ReadImageArgs = z.object({
  path: z.string().min(1).max(4096),
  caption: z.string().max(300).optional(),
  includeImage: z.boolean().optional(),
});
const PullAttachmentArgs = z.object({
  path: z.string().min(1).max(4096),
  name: z.string().trim().min(1).max(160).optional(),
  label: z.string().trim().min(1).max(200).optional(),
});

const IMAGE_ATTACHMENT_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

function detectImageFormat(buf: Buffer): { mimeType: string; ext: string } | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return { mimeType: "image/png", ext: ".png" };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: "image/jpeg", ext: ".jpg" };
  }
  if (buf.length >= 6) {
    const hdr6 = buf.subarray(0, 6).toString("ascii");
    if (hdr6 === "GIF87a" || hdr6 === "GIF89a") {
      return { mimeType: "image/gif", ext: ".gif" };
    }
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP") {
    return { mimeType: "image/webp", ext: ".webp" };
  }
  return null;
}

function sameImageExt(curExt: string, canonicalExt: string): boolean {
  if (curExt === canonicalExt) return true;
  return canonicalExt === ".jpg" && curExt === ".jpeg";
}
const EditOpSchema = z.object({
  oldString: z.string().min(1).max(1024 * 1024),
  newString: z.string().max(1024 * 1024),
  replaceAll: z.boolean().optional(),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
});
const editFile = {
  path: z.string().min(1).max(4096),
  expectedHash: z.string().max(128).optional(),
};
const SingleEdit = EditOpSchema.extend(editFile);
const BatchEdit = z.object({
  ...editFile,
  edits: z.array(EditOpSchema).min(1).max(50),
});
const WriteArgs = z.object({
  path: z.string().min(1).max(4096),
  content: z.string().max(4 * 1024 * 1024),
});
const PushAttachmentArgs = z.object({
  attachment: z.string().trim().min(1).max(512).optional(),
  destPath: z.string().trim().min(1).max(4096).optional(),
  list: z.boolean().optional(),
});

interface SessionAttachmentFile {
  storedName: string;
  name: string;
  diskPath: string;
  size: number;
  mtimeMs: number;
}

function listSessionAttachmentFiles(dir: string): SessionAttachmentFile[] {
  if (!fs.existsSync(dir)) return [];
  const realDir = fs.realpathSync(dir);
  const out: SessionAttachmentFile[] = [];
  for (const entry of fs.readdirSync(realDir, { withFileTypes: true })) {
    let realPath: string;
    try {
      realPath = fs.realpathSync(path.join(realDir, entry.name));
    } catch {
      continue;
    }
    if (!isInsideRoot(realDir, realPath) || realPath === realDir) continue;
    let st: fs.Stats;
    try {
      st = fs.statSync(realPath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    out.push({
      storedName: entry.name,
      name: entry.name.replace(/^[0-9a-f]{8}-/, ""),
      diskPath: realPath,
      size: st.size,
      mtimeMs: st.mtimeMs,
    });
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

function matchSessionAttachment(
  entries: SessionAttachmentFile[],
  rawQuery: string,
): SessionAttachmentFile | null {
  const trimmed = rawQuery.trim();
  if (!trimmed) return null;
  if (trimmed.split(/[\\/]/).includes("..")) return null;
  let candidate = trimmed;
  if (/[\\/]/.test(trimmed)) {
    const segs = trimmed.split(/[\\/]/).filter(Boolean);
    const last = segs[segs.length - 1] ?? "";
    if (!last) return null;
    try {
      candidate = decodeURIComponent(last);
    } catch {
      candidate = last;
    }
  }
  if (candidate === "." || candidate === ".." || /[\\/]/.test(candidate)) return null;
  const candidateLower = candidate.toLowerCase();
  return (
    entries.find((e) => e.storedName === candidate) ??
    entries.find((e) => e.name === candidate) ??
    entries.find((e) => e.storedName.toLowerCase() === candidateLower) ??
    entries.find((e) => e.name.toLowerCase() === candidateLower) ??
    null
  );
}
const ExecArgs = z.object({
  command: z.string().min(1).max(20_000),
  cwd: z.string().max(4096).optional(),
});
const gitCwdProperty = {
  type: "string",
  description: "Git working directory relative to workspace root (default: root). Set this to the nested repository directory.",
  maxLength: 4096,
} as const;
const GitStatusArgs = z.object({ cwd: z.string().max(4096).optional() });
const GitDiffArgs = GitStatusArgs.extend({
  ref: z.string().trim().min(1).max(200).optional(),
  staged: z.boolean().optional(),
  paths: z.array(z.string().trim().min(1).max(4096)).max(50).optional(),
  statOnly: z.boolean().optional(),
  contextLines: z.number().int().min(0).max(20).optional(),
  maxChars: z.number().int().min(500).max(120_000).optional(),
  offset: z.number().int().min(0).optional(),
});
const GitLogArgs = GitStatusArgs.extend({
  limit: z.number().int().min(1).max(50).optional(),
  path: z.string().trim().min(1).max(4096).optional(),
});

interface LineDiffHunk {
  startLine: number;
  endLine: number;
  added: number;
  removed: number;
}

interface LineDiffSummary {
  added: number;
  removed: number;
  startLine: number;
  endLine: number;
  hunks?: LineDiffHunk[];
}

function splitNormalizedLines(text: string): string[] {
  if (!text) return [];
  const norm = text.replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function lcsLength1D(a: string[], b: string[]): number {
  const m = a.length;
  const n = b.length;
  if (m === 0 || n === 0) return 0;
  if (m * n > 2_000_000) {
    // Fallback for unusually huge diffs: multiset overlap estimate
    const counts = new Map<string, number>();
    for (const line of b) counts.set(line, (counts.get(line) ?? 0) + 1);
    let shared = 0;
    for (const line of a) {
      const c = counts.get(line) ?? 0;
      if (c > 0) {
        shared += 1;
        counts.set(line, c - 1);
      }
    }
    return shared;
  }
  // Keep shorter side as column array
  const [rows, cols] = m >= n ? [a, b] : [b, a];
  let prev = new Uint32Array(cols.length + 1);
  let curr = new Uint32Array(cols.length + 1);
  for (let i = 1; i <= rows.length; i++) {
    const ri = rows[i - 1];
    for (let j = 1; j <= cols.length; j++) {
      curr[j] = ri === cols[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return prev[cols.length] ?? 0;
}

function computeLineDiffSummary(before: string, after: string): LineDiffSummary {
  const oldLines = splitNormalizedLines(before);
  const newLines = splitNormalizedLines(after);
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);
  if (oldMid.length === 0 && newMid.length === 0) {
    const line = Math.max(1, prefix);
    return { added: 0, removed: 0, startLine: line, endLine: line };
  }
  const lcs = lcsLength1D(oldMid, newMid);
  const added = Math.max(0, newMid.length - lcs);
  const removed = Math.max(0, oldMid.length - lcs);
  const startLine = prefix + 1;
  const endLine = Math.max(startLine, newLines.length - suffix);
  return { added, removed, startLine, endLine };
}

function lineNumberAtOffset(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function offsetForLineRange(text: string, startLine?: number, endLine?: number): { startIdx: number; endIdx: number } {
  if (startLine === undefined && endLine === undefined) {
    return { startIdx: 0, endIdx: text.length };
  }
  const sLine = startLine ?? 1;
  const eLine = endLine ?? Number.MAX_SAFE_INTEGER;
  let line = 1;
  let startIdx = sLine <= 1 ? 0 : text.length;
  let endIdx = text.length;
  if (sLine > 1 || eLine < Number.MAX_SAFE_INTEGER) {
    for (let i = 0; i < text.length; i++) {
      if (line === sLine && startIdx === text.length && sLine > 1) {
        startIdx = i;
      }
      if (text.charCodeAt(i) === 10) {
        if (line === eLine) {
          endIdx = i + 1;
          break;
        }
        line++;
        if (line === sLine) startIdx = i + 1;
      }
    }
  }
  if (startIdx > endIdx) return { startIdx: 0, endIdx: 0 };
  return { startIdx, endIdx };
}

function findNearLineHint(content: string, needle: string): string {
  const firstNonEmpty = needle
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length >= 6);
  if (!firstNonEmpty) return "";
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim().includes(firstNonEmpty)) {
      return ` (similar line found near line ${i + 1} — check indentation/whitespace)`;
    }
  }
  return "";
}

function applySingleTextEdit(
  content: string,
  op: z.infer<typeof EditOpSchema>,
  displayPath: string,
):
  | { ok: true; nextContent: string; replacements: number; hunk: LineDiffHunk }
  | { ok: false; error: string } {
  if (op.oldString === op.newString) {
    return { ok: false, error: `No changes in ${displayPath}: oldString and newString are identical` };
  }
  if (op.startLine !== undefined && op.endLine !== undefined && op.endLine < op.startLine) {
    return { ok: false, error: `Invalid line range: endLine (${op.endLine}) < startLine (${op.startLine})` };
  }
  const { startIdx, endIdx } = offsetForLineRange(content, op.startLine, op.endLine);
  const slice = content.slice(startIdx, endIdx);

  let matchOld = op.oldString;
  let matchNew = op.newString;
  let parts = slice.split(matchOld);
  if (parts.length === 1 && slice.includes("\r\n") && !matchOld.includes("\r\n")) {
    const crlfOld = matchOld.replace(/\n/g, "\r\n");
    const crlfParts = slice.split(crlfOld);
    if (crlfParts.length > 1) {
      matchOld = crlfOld;
      matchNew = matchNew.replace(/\r?\n/g, "\r\n");
      parts = crlfParts;
    }
  }
  const count = parts.length - 1;
  if (count === 0) {
    const scopeNote =
      op.startLine !== undefined || op.endLine !== undefined
        ? ` within lines ${op.startLine ?? 1}..${op.endLine ?? "EOF"}`
        : "";
    const hint = findNearLineHint(content, op.oldString);
    return { ok: false, error: `oldString not found in ${displayPath}${scopeNote}${hint}` };
  }
  if (count > 1 && !op.replaceAll) {
    return {
      ok: false,
      error: `oldString matched ${count} places in ${displayPath}; provide more context, pass startLine/endLine, or set replaceAll=true`,
    };
  }
  const replacedSlice = op.replaceAll
    ? parts.join(matchNew)
    : parts[0]! + matchNew + parts.slice(1).join(matchOld);
  const nextContent = content.slice(0, startIdx) + replacedSlice + content.slice(endIdx);
  const firstMatchOffset = startIdx + parts[0]!.length;
  const opDiff = computeLineDiffSummary(matchOld, matchNew);
  const baseLine = lineNumberAtOffset(content, firstMatchOffset);
  const startLine = baseLine + opDiff.startLine - 1;
  const endLine = Math.max(startLine, baseLine + opDiff.endLine - 1);
  return {
    ok: true,
    nextContent,
    replacements: op.replaceAll ? count : 1,
    hunk: {
      startLine,
      endLine,
      added: opDiff.added * (op.replaceAll ? count : 1),
      removed: opDiff.removed * (op.replaceAll ? count : 1),
    },
  };
}

function jsonRpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}
function jsonRpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
function mcpToolOk(payload: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: false };
}
function mcpToolErr(message: string) {
  return { content: [{ type: "text", text: message }], isError: true };
}

/**
 * MCP bridge: the VPS-side codex CLI talks MCP over HTTP to this server;
 * each tool call is translated into an ssh-fleet (sf hub) stream request
 * executed by the remote machine's `sf agent`.
 */
export class NodeMcpServer {
  private readonly portProvider: () => number;
  private readonly sf: SfClient;
  private readonly attachmentsDirResolver: (sessionId: string) => string;
  private readonly tokens = new Map<string, NodeMcpTurnContext>();
  private readonly editFallbackNodes = new Map<string, number>();

  constructor(opts: {
    portProvider: () => number;
    sf: SfClient;
    attachmentsDirResolver?: (sessionId: string) => string;
  }) {
    this.portProvider = opts.portProvider;
    this.sf = opts.sf;
    this.attachmentsDirResolver = opts.attachmentsDirResolver ?? ensureAttachmentsDir;
  }

  registerTurnToken(params: {
    editTrace?: EditTrace;
    sessionId: string;
    turnId: string;
    nodeId: string;
    nodeName: string;
    nodePlatform?: string | null;
    projectPath?: string;
    permissionMode: PermissionMode;
    modelSupportsVision?: boolean;
    abortSignal?: AbortSignal;
    turnGate?: TurnToolGate;
  }): NodeMcpConfig {
    const projectPath = params.projectPath ?? "";
    const token = `node-mcp-${crypto.randomBytes(24).toString("hex")}`;
    this.tokens.set(token, {
      token,
      ...params,
      nodePlatform: params.nodePlatform ?? null,
      projectPath,
    });
    return {
      url: `http://127.0.0.1:${this.portProvider()}/internal/node-mcp`,
      bearerToken: token,
      envVarName: MCP_TOKEN_ENV_VAR,
      nodeName: params.nodeName,
      projectPath,
    };
  }

  revokeTurnToken(token: string): void {
    const entry = this.tokens.get(token);
    if (!entry) return;
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    if (entry.abortSignal?.aborted) {
      this.tokens.delete(token);
      return;
    }
    entry.graceTimer = setTimeout(() => this.tokens.delete(token), MCP_TOKEN_GRACE_MS);
    entry.graceTimer.unref?.();
  }

  getActiveEphemeralSecrets(): Array<{ value: string; mask: string }> {
    return [...this.tokens.values()].map((e) => ({
      value: e.token,
      mask: `node-mcp-…${e.token.slice(-4)}`,
    }));
  }

  disposeAll(): void {
    for (const entry of this.tokens.values()) {
      if (entry.graceTimer) clearTimeout(entry.graceTimer);
    }
    this.tokens.clear();
    this.editFallbackNodes.clear();
  }

  private toolDefinitions(ctx: NodeMcpTurnContext) {
    const readOnly = ctx.permissionMode === "plan";
    const platform = ctx.nodePlatform?.trim() || "";
    const isWindows = /^win/i.test(platform);
    const hasKnownPosix = Boolean(platform && !isWindows);
    const targetLabel = `"${ctx.nodeName}"${platform ? ` (${platform})` : ""}`;
    const execShellDesc = isWindows
      ? "powershell.exe -NoProfile -NonInteractive -Command"
      : hasKnownPosix
        ? "bash"
        : "bash on Linux/macOS, powershell.exe (-NoProfile -NonInteractive -Command) on Windows";
    const execCmdDesc = isWindows
      ? `PowerShell command text for ${targetLabel} (powershell.exe; use PowerShell syntax, not bash/POSIX)`
      : hasKnownPosix
        ? `Bash command text for ${targetLabel}`
        : `Shell command text for ${targetLabel}`;
    const winDriveHint =
      isWindows && !ctx.projectPath
        ? ' On Windows nodes without a project scope, "" lists mounted drives (C:, D:, ...) and drive-rooted paths like "D:/Projects" or "A:/Work" are supported across all node_* tools.'
        : "";
    const posixTmpHint = !isWindows ? ' (or "/tmp/..." for temporary files)' : "";
    const winPathHint =
      isWindows && !ctx.projectPath
        ? ' (or Windows drive path like "D:/Projects/file.ts")'
        : posixTmpHint;
    const posixNoSlashRule = isWindows
      ? ""
      : ' Paths must be relative to the scope root (no leading "/"), except temporary files under "/tmp/...". Use node_exec to access paths outside scope.';
    const tools: Array<Record<string, unknown>> = [
      {
        name: "node_list",
        description:
          `List a directory on the remote node. Paths are relative to the active project directory (or node root); "" = current scope root.${posixNoSlashRule}${winDriveHint}`,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: isWindows && !ctx.projectPath
                ? 'Relative path or Windows drive path ("" lists drives like C:, D:; e.g. "D:/Projects")'
                : `Relative directory path${posixTmpHint} (default scope root)`,
            },
          },
        },
      },
      {
        name: "node_tree",
        description:
          `List recursive directory tree (depth <=4, skips node_modules/.git/dist) on the remote node in one call.${winDriveHint}`,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: `Relative directory path${winPathHint} (default scope root)` },
            maxEntries: {
              type: "integer",
              description: "Max entries to return (1..2000, default 500)",
            },
          },
        },
      },
      {
        name: "node_glob",
        description:
          `Find files matching a glob pattern (e.g. "**/*.ts", "*.json") on the remote node.${winDriveHint}`,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Glob pattern to match file paths" },
            path: { type: "string", description: `Relative search directory${winPathHint} (default scope root)` },
            maxResults: {
              type: "integer",
              description: "Max matches to return (1..500, default 200)",
            },
          },
          required: ["pattern"],
        },
      },
      {
        name: "node_grep",
        description:
          `Search text/code inside files on the remote node (skips node_modules/.git/binary files). Returns matching file, line number, and snippet. Prefer parallel node_grep calls for independent queries.${winDriveHint}`,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            pattern: {
              type: "string",
              description: "Search pattern (RE2 regex by default; set regex=false for literal substring search)",
            },
            path: {
              type: "string",
              description: `Relative directory or file path${winPathHint} (default scope root)`,
            },
            glob: { type: "string", description: 'Optional file glob filter (e.g. "*.ts")' },
            caseSensitive: { type: "boolean", description: "Case-sensitive search (default false)" },
            regex: {
              type: "boolean",
              description: "Treat pattern as RE2 regex (default true; set false for literal substring match)",
            },
            maxResults: {
              type: "integer",
              description: "Max matches to return (1..200, default 100)",
            },
          },
          required: ["pattern"],
        },
      },
      {
        name: "node_read",
        description:
          `Read a UTF-8 text file (<=4MB) on the remote node; rejects binary files (use node_read_image for images). Supports optional 1-based startLine/endLine slicing and returns 1-based line-numbered content (\`N: text\`) plus sha256 hash for node_edit. Batch independent file reads in parallel.${posixNoSlashRule}${winDriveHint}`,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: `Relative file path${winPathHint}` },
            startLine: { type: "integer", description: "Optional 1-based inclusive start line" },
            endLine: { type: "integer", description: "Optional 1-based inclusive end line" },
          },
          required: ["path"],
        },
      },
      {
        name: "node_read_image",
        description:
          `Read an image file (<=4MB; PNG, JPEG, WebP, GIF) from the remote node, persist a session attachment URL, and optionally pass it as visual context. Embed the returned \`markdown\` string (\`![caption](/api/sessions/...)\`) in your reply to display the image inline in chat.${posixNoSlashRule}${winDriveHint}`,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: `Relative image file path${winPathHint}` },
            caption: { type: "string", description: "Optional short alt/caption text for inline display" },
            includeImage: {
              type: "boolean",
              description: "Include raw image block in tool response for vision models (default true when supported; set false when only returning the image URL to the user)",
            },
          },
          required: ["path"],
        },
      },
      {
        name: "node_pull_attachment",
        description:
          `Pull any file (<=10MB; HTML, PDF, XLSX, ZIP, CSV, JSON, logs, binaries, etc.) from the remote node into this session's Hub attachments and return a downloadable chat URL and markdown link (\`[label](/api/sessions/.../attachments/...)\`). Include the returned \`markdown\` string verbatim in your reply so the user can download the file directly in chat (and find it in the conversation Attachments menu). For images that should display inline or be inspected visually, prefer \`node_read_image\`.${posixNoSlashRule}${winDriveHint}`,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: `Relative file path${winPathHint}` },
            name: { type: "string", description: "Optional download filename override" },
            label: { type: "string", description: "Optional display label for the markdown link" },
          },
          required: ["path"],
        },
      },
      {
        name: "node_git_status",
        description:
          "Read-only `git status` in the current workspace on the remote node (available even in `plan` mode). Returns branch name, counts, and dirty/untracked file entries.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: { cwd: gitCwdProperty },
        },
      },
      {
        name: "node_git_diff",
        description:
          "Read-only `git diff` in the current workspace on the remote node (available even in `plan` mode). Supports unstaged/staged diff, comparison ref (e.g. `HEAD`, `origin/main`), path scoping, `--stat`, context lines, and character pagination (`maxChars`/`offset`).",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            cwd: gitCwdProperty,
            ref: {
              type: "string",
              description: "Optional git revision/range (e.g. `HEAD`, `origin/main`, `HEAD~3..HEAD`).",
            },
            staged: {
              type: "boolean",
              description: "Inspect staged (`--cached`) changes instead of working tree changes.",
            },
            paths: {
              type: "array",
              maxItems: 50,
              items: { type: "string" },
              description: `Optional list of relative paths relative to cwd to filter the diff.`,
            },
            statOnly: {
              type: "boolean",
              description: "Return `--stat` summary instead of patch hunks.",
            },
            contextLines: {
              type: "integer",
              minimum: 0,
              maximum: 20,
              description: "Unified diff context lines (`-U`, 0..20).",
            },
            maxChars: {
              type: "integer",
              minimum: 500,
              maximum: 120000,
              description: "Max diff characters returned per call (default 40000).",
            },
            offset: {
              type: "integer",
              minimum: 0,
              description: "Character offset into the diff output for pagination.",
            },
          },
        },
      },
      {
        name: "node_git_log",
        description:
          "Read-only `git log` in the current workspace on the remote node (available even in `plan` mode). Supports commit limit (1..50) and optional relative file/directory filter.",
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            cwd: gitCwdProperty,
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 50,
              description: "Max commits to return (1..50, default 20).",
            },
            path: {
              type: "string",
              description: `Optional relative file or directory path relative to cwd to filter history.`,
            },
          },
        },
      },
    ];
    if (readOnly) return tools;
    tools.push(
      {
        name: "node_edit",
        description:
          `Replace one exact raw match (exclude node_read line prefixes). Example: {"path":"app.ts","oldString":"x","newString":"y"}. For multiple changes use node_edit_batch with edits[]. Pass expectedHash from node_read.${posixNoSlashRule}${winDriveHint}`,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: `Relative file path${winPathHint}` },
            oldString: { type: "string", description: "Exact raw text to find and replace without line-number prefixes" },
            newString: { type: "string", description: "Replacement text" },
            replaceAll: {
              type: "boolean",
              description: "Replace all occurrences instead of requiring a unique match",
            },
            startLine: {
              type: "integer",
              description: "Optional 1-based inclusive start line to scope matching",
            },
            endLine: {
              type: "integer",
              description: "Optional 1-based inclusive end line to scope matching",
            },
            expectedHash: {
              type: "string",
              description: "Optional sha256 hash from node_read for optimistic concurrency check",
            },
          },
          required: ["path", "oldString", "newString"],
        },
      },
      {
        name: "node_edit_batch",
        description:
          `Apply 1–50 sequential replacements atomically in one file. Match raw text without node_read prefixes. Pass expectedHash from node_read. Example: {"path":"app.ts","edits":[{"oldString":"a","newString":"b"},{"oldString":"c","newString":"d"}]}.${posixNoSlashRule}${winDriveHint}`,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: `Relative file path${winPathHint}` },
            edits: {
              type: "array",
              minItems: 1,
              maxItems: 50,
              items: {
                type: "object",
                properties: {
                  oldString: { type: "string" },
                  newString: { type: "string" },
                  replaceAll: { type: "boolean" },
                  startLine: { type: "integer" },
                  endLine: { type: "integer" },
                },
                required: ["oldString", "newString"],
              },
            },
            expectedHash: {
              type: "string",
              description: "Optional sha256 hash from node_read for optimistic concurrency check",
            },
          },
          required: ["path", "edits"],
        },
      },
      {
        name: "node_write",
        description:
          `Write/overwrite a full text file on the remote node (creates parent dirs). Prefer node_edit or node_edit_batch for existing files; use node_write for new files or full rewrites.${posixNoSlashRule}${winDriveHint}`,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: `Relative file path${winPathHint}` },
            content: { type: "string", description: "Full new file content (UTF-8)" },
          },
          required: ["path", "content"],
        },
      },
      {
        name: "node_push_attachment",
        description:
          `Transfer a chat attachment (<=10MB, binary or text) from this session on the Hub to the remote node, or list available attachments in this session (list: true). Defaults to "${isWindows ? ".studio-attachments/<name>" : "/tmp/studio-attachments/<name>"}" on the node and returns \`path\` and \`absPath\` (ready for CDP DOM.setFileInputFiles or shell commands).${posixNoSlashRule}${winDriveHint}`,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            attachment: {
              type: "string",
              description:
                'Session attachment `storedName` or original filename (e.g. "banve.pdf" or "a1b2c3d4-banve.pdf"). Omit or set `list: true` to list available attachments.',
            },
            destPath: {
              type: "string",
              description: `Optional destination path on the remote node${winPathHint} (defaults to "${isWindows ? ".studio-attachments/<name>" : "/tmp/studio-attachments/<name>"}")`,
            },
            list: {
              type: "boolean",
              description: "List available attachments in this session without transferring",
            },
          },
        },
      },
      {
        name: "node_mkdir",
        description: `Create a directory (recursive) on the remote node.${winDriveHint}`,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: { path: { type: "string", description: `Directory path${winPathHint}` } },
          required: ["path"],
        },
      },
      {
        name: "node_delete",
        description:
          `Delete a file or directory (recursive) on the remote node. Destructive — confirm intent with the user first.${winDriveHint}`,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: { path: { type: "string", description: `Target path${winPathHint}` } },
          required: ["path"],
        },
      },
      {
        name: "node_exec",
        description:
          `Run a shell command ON REMOTE NODE ${targetLabel} via ${execShellDesc}. Prefer node_read/node_grep/node_glob/node_list/node_tree over shell commands for file inspection.${isWindows ? " UTF-8 output encoding is already enabled automatically — do not prepend [Console]::OutputEncoding boilerplate." : ""} Never run blocking, GUI, daemon, or >60s commands in node_exec (hard 120s timeout) — use studio_tasks:run_background_command instead. Output capped at 1MB.`,
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string", description: execCmdDesc },
            cwd: {
              type: "string",
              description: `Relative working directory inside scope${winPathHint} (default scope root)`,
            },
          },
          required: ["command"],
        },
      },
    );
    return tools;
  }

  private translateError(ctx: NodeMcpTurnContext, err: unknown) {
    if (err instanceof NodeAbortedError) return mcpToolErr("Turn aborted");
    if (err instanceof NodeOfflineError) {
      return mcpToolErr(
        `Node "${ctx.nodeName}" is offline. Ask the user to start sf agent or wake that machine.`,
      );
    }
    if (err instanceof NodeTimeoutError) return mcpToolErr(err.message);
    if (err instanceof SfHubError) return mcpToolErr(err.message);
    return mcpToolErr(err instanceof Error ? err.message : String(err));
  }

  private async runFs(
    ctx: NodeMcpTurnContext,
    req: Omit<SfFsRequest, "id">,
    reqSignal?: AbortSignal,
    timeoutMs = FS_TIMEOUT_MS,
  ): Promise<SfFsResponse | ReturnType<typeof mcpToolErr>> {
    try {
      const res = await this.sf.fsRequest(
        ctx.nodeId,
        req,
        timeoutMs,
        combineSignals(ctx.abortSignal, reqSignal),
      );
      if (!res.ok) return mcpToolErr(res.error || `${req.op} failed on node`);
      return res;
    } catch (err) {
      return this.translateError(ctx, err);
    }
  }

  private async handleToolCall(
    ctx: NodeMcpTurnContext,
    name: string,
    args: unknown,
    reqSignal?: AbortSignal,
    editId?: string,
  ) {
    const a = (args ?? {}) as Record<string, unknown>;
    switch (name) {
      case "node_list": {
        const parsed = OptionalPathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_list");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path ?? "", true, { allowTmp: true });
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runFs(ctx, { op: "list", path: scoped.nodePath }, reqSignal);
        if ("isError" in r) return r;
        const entries: RemoteDirEntry[] = (r.entries ?? []).map((e) => ({
          name: e.name,
          path: scoped.displayPath ? `${scoped.displayPath}/${e.name}` : e.name,
          type: e.type,
          size: e.size,
          mtimeMs: e.mtime_ms,
        }));
        entries.sort((x, y) =>
          x.type === y.type ? x.name.localeCompare(y.name) : x.type === "directory" ? -1 : 1,
        );
        return mcpToolOk({ path: scoped.displayPath, entries });
      }
      case "node_tree": {
        const parsed = TreeArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_tree");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path ?? "", true, { allowTmp: true });
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const maxEntries = parsed.data.maxEntries ?? 500;
        const r = await this.runFs(
          ctx,
          { op: "tree", path: scoped.nodePath, max_depth: 4, max_results: maxEntries },
          reqSignal,
        );
        if ("isError" in r) return r;
        const all = (r.entries ?? []).map((e) => ({
          path: e.path,
          type: e.type,
          size: e.size,
        }));
        const entries = all.slice(0, maxEntries);
        return mcpToolOk({
          path: scoped.displayPath,
          count: entries.length,
          truncated: Boolean(r.truncated || all.length > maxEntries),
          entries,
        });
      }
      case "node_glob": {
        const parsed = GlobArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: pattern required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path ?? "", true, { allowTmp: true });
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const maxResults = parsed.data.maxResults ?? 200;
        const r = await this.runFs(
          ctx,
          {
            op: "glob",
            path: scoped.nodePath,
            pattern: parsed.data.pattern,
            max_results: maxResults,
          },
          reqSignal,
        );
        if ("isError" in r) return r;
        const all = r.matches ?? [];
        const matches = all.slice(0, maxResults);
        return mcpToolOk({
          basePath: scoped.displayPath,
          pattern: parsed.data.pattern,
          count: matches.length,
          truncated: Boolean(r.truncated || all.length > maxResults),
          matches,
        });
      }
      case "node_grep": {
        const parsed = GrepArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: pattern required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path ?? "", true, { allowTmp: true });
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const maxResults = parsed.data.maxResults ?? 100;
        const explicitRegex = parsed.data.regex;
        let effectiveRegex = explicitRegex ?? true;
        const grepBaseReq = {
          op: "grep" as const,
          path: scoped.nodePath,
          pattern: parsed.data.pattern,
          glob: parsed.data.glob || undefined,
          case_sensitive: Boolean(parsed.data.caseSensitive),
          max_results: maxResults,
        };
        let r = await this.runFs(ctx, { ...grepBaseReq, regex: effectiveRegex }, reqSignal);
        if ("isError" in r) {
          const errText = r.content[0]?.text ?? "";
          // Fall back to literal substring search when an omitted regex parameter fails to compile.
          if (explicitRegex === undefined && /invalid regex/i.test(errText)) {
            effectiveRegex = false;
            r = await this.runFs(ctx, { ...grepBaseReq, regex: false }, reqSignal);
            if ("isError" in r) return r;
          } else {
            return r;
          }
        }
        const all = r.grep ?? [];
        const matches = all.slice(0, maxResults);
        return mcpToolOk({
          basePath: scoped.displayPath,
          pattern: parsed.data.pattern,
          regex: effectiveRegex,
          count: matches.length,
          truncated: Boolean(r.truncated || all.length > maxResults),
          matches,
        });
      }
      case "node_read": {
        const parsed = ReadArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        if (parsed.data.startLine && parsed.data.endLine && parsed.data.endLine < parsed.data.startLine) {
          return mcpToolErr("Invalid args: endLine must be >= startLine");
        }
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false, { allowTmp: true });
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runFs(
          ctx,
          {
            op: "read",
            path: scoped.nodePath,
            ...(parsed.data.startLine !== undefined ? { start_line: parsed.data.startLine } : {}),
            ...(parsed.data.endLine !== undefined ? { end_line: parsed.data.endLine } : {}),
          },
          reqSignal,
        );
        if ("isError" in r) {
          const first = r.content?.[0];
          const errText = first && "text" in first ? first.text : "";
          const ext = path.extname(scoped.displayPath).toLowerCase();
          if (errText.toLowerCase().includes("binary")) {
            return mcpToolErr(
              IMAGE_ATTACHMENT_EXTS.has(ext)
                ? `${errText}. Use node_read_image to inspect or display image files.`
                : `${errText}. Use node_pull_attachment to share binary files as downloadable chat attachments.`,
            );
          }
          return r;
        }
        const formatNumbered = (text: string, startLine: number): string => {
          if (text.length === 0) return "";
          return text
            .split(/\r?\n/)
            .map((line, idx) => `${startLine + idx}: ${line}`)
            .join("\n");
        };
        if (r.sliced === true && typeof r.sha256 === "string" && r.sha256.length > 0) {
          const sliceText = Buffer.from(r.content_b64 ?? "", "base64").toString("utf8");
          const startLine = r.start_line ?? 1;
          return mcpToolOk({
            path: scoped.displayPath,
            hash: r.sha256,
            size: r.size ?? 0,
            mtimeMs: r.mtime_ms ?? 0,
            totalLines: r.total_lines ?? 0,
            startLine,
            endLine: r.end_line ?? 0,
            content: formatNumbered(sliceText, startLine),
          });
        }
        const buf = Buffer.from(r.content_b64 ?? "", "base64");
        if (isLikelyBinaryBuffer(buf)) {
          const ext = path.extname(scoped.displayPath).toLowerCase();
          const hint = IMAGE_ATTACHMENT_EXTS.has(ext)
            ? ". Use node_read_image to inspect or display image files."
            : ". Use node_pull_attachment to share this file as a downloadable chat attachment.";
          return mcpToolErr(
            `Refusing to read binary file: ${scoped.displayPath} (${buf.length} bytes)${hint}`,
          );
        }
        const hash = sha256(buf);
        const fullText = buf.toString("utf8");
        const lines = buf.length === 0 ? [] : fullText.split(/\r?\n/);
        const totalLines = lines.length;
        if (parsed.data.startLine !== undefined || parsed.data.endLine !== undefined) {
          const from = Math.max(1, parsed.data.startLine ?? 1);
          const to = Math.min(totalLines, parsed.data.endLine ?? totalLines);
          const slice =
            totalLines === 0 || from > to
              ? ""
              : lines
                  .slice(from - 1, to)
                  .map((line, idx) => `${from + idx}: ${line}`)
                  .join("\n");
          return mcpToolOk({
            path: scoped.displayPath,
            hash,
            size: buf.length,
            mtimeMs: r.mtime_ms ?? 0,
            totalLines,
            startLine: from,
            endLine: to,
            content: slice,
          });
        }
        return mcpToolOk({
          path: scoped.displayPath,
          hash,
          size: buf.length,
          mtimeMs: r.mtime_ms ?? 0,
          totalLines,
          content: formatNumbered(fullText, 1),
        });
      }
      case "node_read_image": {
        const parsed = ReadImageArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false, { allowTmp: true });
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runFs(
          ctx,
          { op: "read", path: scoped.nodePath, allow_binary: true },
          reqSignal,
        );
        if ("isError" in r) {
          const first = r.content?.[0];
          const errText = first && "text" in first ? first.text : "";
          if (errText.toLowerCase().includes("binary")) {
            return mcpToolErr(
              `${errText}. Remote sf agent is older than v1.4.5 and does not support binary image reads — update sf on that node via Nodes UI or "sf update".`,
            );
          }
          if (errText.includes("exceeds") && errText.includes("limit")) {
            return mcpToolErr(
              `${errText}. Compress/resize the image under 4MB on the node first before calling node_read_image.`,
            );
          }
          return r;
        }
        const buf = Buffer.from(r.content_b64 ?? "", "base64");
        if (buf.length === 0) {
          return mcpToolErr(`Empty image file: ${scoped.displayPath}`);
        }
        const fmt = detectImageFormat(buf);
        if (!fmt) {
          return mcpToolErr(
            `Unsupported or invalid image file: ${scoped.displayPath} (supported formats: PNG, JPEG, WebP, GIF)`,
          );
        }
        const dir = this.attachmentsDirResolver(ctx.sessionId);
        const rawBase = path.basename(scoped.displayPath) || `image${fmt.ext}`;
        const cleanedBase = rawBase.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 70) || "image";
        const curExt = path.extname(cleanedBase).toLowerCase();
        const safeBase = sameImageExt(curExt, fmt.ext)
          ? cleanedBase
          : `${cleanedBase}${fmt.ext}`;
        const storedName = `${crypto.randomBytes(4).toString("hex")}-${safeBase}`;
        const diskPath = path.join(dir, storedName);
        fs.writeFileSync(diskPath, buf, { mode: 0o600 });

        const url = `/api/sessions/${encodeURIComponent(ctx.sessionId)}/attachments/${encodeURIComponent(storedName)}`;
        const rawCaption = (parsed.data.caption ?? rawBase)
          .replace(/[\r\n\[\]]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 200);
        const caption = rawCaption || rawBase;
        const markdown = `![${caption}](${url})`;
        const visionIncluded =
          (parsed.data.includeImage ?? true) && ctx.modelSupportsVision !== false;

        const content: Array<Record<string, unknown>> = [
          {
            type: "text",
            text: JSON.stringify(
              {
                path: scoped.displayPath,
                mimeType: fmt.mimeType,
                size: buf.byteLength,
                url,
                markdown,
                visionIncluded,
                note: "Embed the exact `markdown` string in your reply to display this image inline to the user.",
              },
              null,
              2,
            ),
          },
        ];
        if (visionIncluded) {
          content.push({
            type: "image",
            data: buf.toString("base64"),
            mimeType: fmt.mimeType,
          });
        }
        return { content, isError: false };
      }
      case "node_pull_attachment": {
        const parsed = PullAttachmentArgs.safeParse(a);
        if (!parsed.success) {
          return mcpToolErr(
            `Invalid args: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
          );
        }
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false, { allowTmp: true });
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runFs(
          ctx,
          { op: "read", path: scoped.nodePath, allow_binary: true },
          reqSignal,
          PULL_ATTACHMENT_TIMEOUT_MS,
        );
        if ("isError" in r) {
          const first = r.content?.[0];
          const errText = first && "text" in first ? first.text : "";
          if (errText.toLowerCase().includes("binary")) {
            return mcpToolErr(
              `${errText}. Remote sf agent is older than v1.4.5 and does not support binary reads — update sf on that node via Nodes UI or "sf update".`,
            );
          }
          if (
            /4194304|frame payload too large|FS stream closed/i.test(errText) ||
            (errText.includes("exceeds") && errText.includes(String(LEGACY_SF_READ_LIMIT_BYTES)))
          ) {
            return mcpToolErr(
              `${errText}. Remote sf agent may be older than v1.5.4 (4 MiB binary read cap) — update sf on that node via Nodes UI or "sf update", or compress/split the file under 4 MB.`,
            );
          }
          if (errText.includes("exceeds") && errText.includes("limit")) {
            return mcpToolErr(
              `${errText}. File exceeds the 10 MB attachment transfer limit — compress or split it under 10 MB on the node first.`,
            );
          }
          return r;
        }
        const buf = Buffer.from(r.content_b64 ?? "", "base64");
        if (buf.byteLength > MAX_PULL_ATTACHMENT_BYTES) {
          return mcpToolErr(
            `File "${scoped.displayPath}" (${buf.byteLength} bytes) exceeds 10 MB transfer limit.`,
          );
        }
        let dir: string;
        try {
          dir = this.attachmentsDirResolver(ctx.sessionId);
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        } catch (err) {
          return mcpToolErr(err instanceof Error ? err.message : String(err));
        }
        const rawName = parsed.data.name
          ? path.basename(parsed.data.name.replace(/\\/g, "/"))
          : path.basename(scoped.displayPath.replace(/\\/g, "/"));
        const safeBase =
          (rawName || "file")
            .replace(/[^a-zA-Z0-9._-]/g, "_")
            .replace(/^\.+/, "")
            .slice(0, 80) || "file";
        const storedName = `${crypto.randomBytes(4).toString("hex")}-${safeBase}`;
        fs.writeFileSync(path.join(dir, storedName), buf, { mode: 0o600 });

        const mimeType = inferAttachmentMime(safeBase);
        const url = `/api/sessions/${encodeURIComponent(ctx.sessionId)}/attachments/${encodeURIComponent(storedName)}`;
        const rawLabel = (parsed.data.label ?? rawName ?? safeBase)
          .replace(/[\r\n\[\]()]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 200);
        const label = rawLabel || safeBase;
        const markdown = `[${label}](${url})`;
        return mcpToolOk({
          ok: true,
          path: scoped.displayPath,
          storedName,
          name: safeBase,
          mimeType,
          size: buf.byteLength,
          sha256: r.sha256 || sha256(buf),
          url,
          markdown,
          note: "Embed the exact `markdown` link verbatim in your reply so the user can download this file directly in chat (it also appears in the conversation Attachments menu).",
        });
      }
      case "node_edit":
      case "node_edit_batch": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: edits are disabled");
        // Older clients may still submit edits[] through node_edit.
        const batch =
          name === "node_edit_batch" ||
          (Object.hasOwn(a, "edits") &&
            ((a.edits !== undefined && a.edits !== null) ||
              (!Object.hasOwn(a, "oldString") && !Object.hasOwn(a, "newString"))));
        const { value, normalized, issues, aliasErrorPrefixes } = normalizeEdit(args, batch);
        const parsed = batch ? BatchEdit.safeParse(value) : SingleEdit.safeParse(value);
        if (!parsed.success) {
          for (const issue of parsed.error.issues.slice(0, 12)) {
            const field = issue.path.map(k => typeof k === "number" ? "[" + k + "]" : "." + String(k)).join("").replace(/^\./, "");
            if (
              aliasErrorPrefixes.some((p) =>
                p === "root"
                  ? field === "oldString" || field === "newString"
                  : field === `${p}.oldString` || field === `${p}.newString`,
              )
            ) {
              continue;
            }
            const reason = issue.code === "unrecognized_keys" ? "unexpected fields" : issue.message;
            issues.push((field || "root") + ": " + reason);
          }
        }
        const invalid = !parsed.success || issues.length > 0;
        const extraKeys = invalid ? unknownEditKeys(args) : [];
        traceEdit(ctx.editTrace, "validation", {
          editId, batch, legacyBatch: batch && name === "node_edit", normalized,
          valid: !invalid, issues: issues.slice(0, 12),
          ...(extraKeys.length > 0 ? { unknownKeys: extraKeys } : {}),
        });
        if (invalid) {
          const example = batch
            ? 'node_edit_batch {"path":"app.ts","edits":[{"oldString":"x","newString":"y"}]}'
            : 'node_edit {"path":"app.ts","oldString":"x","newString":"y"}';
          const unknownHint = extraKeys.length > 0 ? ` (unrecognized keys: ${extraKeys.join(", ")})` : "";
          return mcpToolErr("Invalid args: " + issues.slice(0, 12).join("; ") + unknownHint + ". Example: " + example);
        }
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false, { allowTmp: true });
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const ops = "edits" in parsed.data ? parsed.data.edits : [parsed.data];

        const fallbackCachedAt = this.editFallbackNodes.get(ctx.nodeId);
        const fallbackFresh =
          fallbackCachedAt !== undefined && Date.now() - fallbackCachedAt < EDIT_FALLBACK_TTL_MS;
        if (!fallbackFresh) {
          if (fallbackCachedAt !== undefined) this.editFallbackNodes.delete(ctx.nodeId);
          const eRes = await this.runFs(
            ctx,
            {
              op: "edit",
              path: scoped.nodePath,
              edits: ops.map((op) => ({
                old_string: op.oldString,
                new_string: op.newString,
                ...(op.replaceAll ? { replace_all: true } : {}),
                ...(op.startLine !== undefined ? { start_line: op.startLine } : {}),
                ...(op.endLine !== undefined ? { end_line: op.endLine } : {}),
              })),
              ...(parsed.data.expectedHash ? { expected_hash: parsed.data.expectedHash } : {}),
            },
            reqSignal,
          );
          if (!("isError" in eRes)) {
            return mcpToolOk({
              ok: true,
              path: scoped.displayPath,
              replacements: eRes.replacements ?? ops.length,
              hash: eRes.sha256 ?? "",
              size: eRes.size ?? 0,
              diff: {
                added: eRes.diff?.added ?? 0,
                removed: eRes.diff?.removed ?? 0,
                startLine: eRes.diff?.start_line ?? 1,
                endLine: eRes.diff?.end_line ?? 1,
                hunks: (eRes.diff?.hunks ?? []).map((h) => ({
                  startLine: h.start_line,
                  endLine: h.end_line,
                  added: h.added,
                  removed: h.removed,
                })),
              },
            });
          }
          const first = eRes.content?.[0];
          const errText = first && "text" in first ? first.text : "";
          if (!/unknown fs op:\s*edit/i.test(errText)) {
            return eRes;
          }
          this.editFallbackNodes.set(ctx.nodeId, Date.now());
        }

        const cur = await this.runFs(ctx, { op: "read", path: scoped.nodePath }, reqSignal);
        if ("isError" in cur) return cur;
        const curBuf = Buffer.from(cur.content_b64 ?? "", "base64");
        if (isLikelyBinaryBuffer(curBuf)) {
          return mcpToolErr(`Refusing to edit binary file: ${scoped.displayPath}`);
        }
        const currentHash = sha256(curBuf);
        if (parsed.data.expectedHash && parsed.data.expectedHash !== currentHash) {
          return mcpToolErr(
            `Conflict: ${scoped.displayPath} changed on node (expected ${parsed.data.expectedHash}, current ${currentHash}). Re-read the file first.`,
          );
        }
        const content = curBuf.toString("utf8");

        let working = content;
        let totalReplacements = 0;
        const hunks: LineDiffHunk[] = [];
        for (let i = 0; i < ops.length; i++) {
          const step = applySingleTextEdit(working, ops[i]!, scoped.displayPath);
          if (!step.ok) {
            return mcpToolErr(ops.length > 1 ? `edits[${i}]: ${step.error}` : step.error);
          }
          working = step.nextContent;
          totalReplacements += step.replacements;
          if (hunks.length < 20) hunks.push(step.hunk);
        }

        const nextBytes = Buffer.from(working, "utf8");
        const wRes = await this.runFs(
          ctx,
          { op: "write", path: scoped.nodePath, content_b64: nextBytes.toString("base64") },
          reqSignal,
        );
        if ("isError" in wRes) return wRes;

        const totalDiff = computeLineDiffSummary(content, working);
        const firstHunk = hunks[0];
        return mcpToolOk({
          ok: true,
          path: scoped.displayPath,
          replacements: totalReplacements,
          hash: sha256(nextBytes),
          size: nextBytes.length,
          diff: {
            added: totalDiff.added,
            removed: totalDiff.removed,
            startLine: firstHunk ? firstHunk.startLine : totalDiff.startLine,
            endLine: firstHunk ? firstHunk.endLine : totalDiff.endLine,
            hunks,
          },
        });
      }
      case "node_write": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: writes are disabled");
        const parsed = WriteArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path + content required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false, { allowTmp: true });
        if (!scoped.ok) return mcpToolErr(scoped.error);

        const bytes = Buffer.from(parsed.data.content, "utf8");
        const r = await this.runFs(
          ctx,
          {
            op: "write",
            path: scoped.nodePath,
            content_b64: bytes.toString("base64"),
            include_diff: true,
          },
          reqSignal,
        );
        if ("isError" in r) return r;

        const hash = r.sha256 || sha256(bytes);
        if (r.diff) {
          return mcpToolOk({
            ok: true,
            path: scoped.displayPath,
            created: Boolean(r.created),
            size: bytes.length,
            hash,
            diff: {
              added: r.diff.added ?? 0,
              removed: r.diff.removed ?? 0,
              startLine: r.diff.start_line ?? 1,
              endLine: r.diff.end_line ?? 1,
            },
          });
        }

        const newLinesCount = splitNormalizedLines(parsed.data.content).length;
        return mcpToolOk({
          ok: true,
          path: scoped.displayPath,
          created: false,
          size: bytes.length,
          hash,
          diff: {
            added: newLinesCount,
            removed: 0,
            startLine: 1,
            endLine: Math.max(1, newLinesCount),
          },
        });
      }
      case "node_push_attachment": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: writes are disabled");
        const parsed = PushAttachmentArgs.safeParse(a);
        if (!parsed.success) {
          return mcpToolErr(
            `Invalid args: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
          );
        }
        let dir: string | null;
        try {
          dir =
            this.attachmentsDirResolver === ensureAttachmentsDir
              ? getAttachmentsDirIfExists(ctx.sessionId)
              : this.attachmentsDirResolver(ctx.sessionId);
        } catch (err) {
          return mcpToolErr(err instanceof Error ? err.message : String(err));
        }
        const entries = dir ? listSessionAttachmentFiles(dir) : [];
        if (parsed.data.list === true || !parsed.data.attachment) {
          return mcpToolOk({
            count: entries.length,
            attachments: entries.map(({ storedName, name, size, mtimeMs }) => ({
              storedName,
              name,
              size,
              mtimeMs,
            })),
          });
        }
        const entry = matchSessionAttachment(entries, parsed.data.attachment);
        if (!entry) {
          if (entries.length === 0) {
            return mcpToolErr("No attachments found in this session.");
          }
          const available = entries
            .slice(0, 15)
            .map((e) => `${e.storedName} (${e.name})`)
            .join(", ");
          return mcpToolErr(
            `Attachment not found: ${parsed.data.attachment}. Available: ${available}`,
          );
        }
        if (entry.size > MAX_PUSH_ATTACHMENT_BYTES) {
          return mcpToolErr(
            `Attachment "${entry.name}" (${entry.size} bytes) exceeds 10 MB transfer limit.`,
          );
        }
        const isWindows = /^win/i.test(ctx.nodePlatform?.trim() || "");
        let rawDestPath = parsed.data.destPath;
        if (!rawDestPath) {
          const cleaned = entry.name
            .replace(/[^a-zA-Z0-9._-]/g, "_")
            .replace(/^\.+/, "")
            .slice(0, 100);
          const safeName = cleaned || "attachment";
          rawDestPath = isWindows
            ? `.studio-attachments/${safeName}`
            : `/tmp/studio-attachments/${safeName}`;
        }
        const scoped = resolveNodeScopedPath(ctx.projectPath, rawDestPath, false, {
          allowTmp: !isWindows,
        });
        if (!scoped.ok) return mcpToolErr(scoped.error);

        const bytes = fs.readFileSync(entry.diskPath);
        if (bytes.length > MAX_PUSH_ATTACHMENT_BYTES) {
          return mcpToolErr(
            `Attachment "${entry.name}" (${bytes.length} bytes) exceeds 10 MB transfer limit.`,
          );
        }
        const r = await this.runFs(
          ctx,
          {
            op: "write",
            path: scoped.nodePath,
            content_b64: bytes.toString("base64"),
          },
          reqSignal,
          PUSH_ATTACHMENT_TIMEOUT_MS,
        );
        if ("isError" in r) {
          const first = r.content?.[0];
          const errText = first && "text" in first ? first.text : "";
          if (
            bytes.length > LEGACY_SF_WRITE_LIMIT_BYTES &&
            /exceeds|frame payload too large|FS stream closed/i.test(errText)
          ) {
            return mcpToolErr(
              `${errText}. Remote sf agent may be older than v1.5.3 (4 MiB write cap) — update sf on that node via Nodes UI or "sf update".`,
            );
          }
          return r;
        }
        const absPath =
          r.abs_path ||
          (scoped.displayPath.startsWith("/tmp/") || /^[A-Za-z]:\//.test(scoped.displayPath)
            ? scoped.displayPath
            : undefined);
        return mcpToolOk({
          ok: true,
          attachment: entry.storedName,
          name: entry.name,
          path: scoped.displayPath,
          ...(absPath ? { absPath } : {}),
          size: bytes.length,
          sha256: r.sha256 || sha256(bytes),
        });
      }
      case "node_mkdir": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: writes are disabled");
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false, { allowTmp: true });
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runFs(ctx, { op: "mkdir", path: scoped.nodePath }, reqSignal);
        if ("isError" in r) return r;
        return mcpToolOk({ ok: true, path: scoped.displayPath });
      }
      case "node_delete": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: deletes are disabled");
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args: path required");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.path, false, { allowTmp: true });
        if (!scoped.ok) return mcpToolErr(scoped.error);
        const r = await this.runFs(ctx, { op: "delete", path: scoped.nodePath }, reqSignal);
        if ("isError" in r) return r;
        return mcpToolOk({ ok: true, path: scoped.displayPath });
      }
      case "node_git_status": {
        const parsed = GitStatusArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_git_status");
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.cwd ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        try {
          const res = await getNodeGitStatus(
            this.sf,
            ctx.nodeId,
            scoped.nodePath,
            combineSignals(ctx.abortSignal, reqSignal),
          );
          let staged = 0;
          let modified = 0;
          let untracked = 0;
          for (const e of res.entries) {
            if (e.staged) staged += 1;
            if (e.status === "??") untracked += 1;
            else modified += 1;
          }
          return mcpToolOk({
            isGitRepo: res.isGitRepo,
            branch: res.branch ?? null,
            counts: {
              total: res.entries.length,
              staged,
              modified,
              untracked,
            },
            entries: res.entries.slice(0, 500),
            truncated: res.entries.length > 500,
          });
        } catch (err) {
          return this.translateError(ctx, err);
        }
      }
      case "node_git_diff": {
        const parsed = GitDiffArgs.safeParse(a);
        if (!parsed.success) {
          return mcpToolErr(
            `Invalid args: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
          );
        }
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.cwd ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        try {
          const res = await getNodeGitDiff(this.sf, ctx.nodeId, scoped.nodePath, {
            ref: parsed.data.ref,
            staged: parsed.data.staged,
            paths: parsed.data.paths,
            statOnly: parsed.data.statOnly,
            contextLines: parsed.data.contextLines,
            maxChars: parsed.data.maxChars,
            offset: parsed.data.offset,
            signal: combineSignals(ctx.abortSignal, reqSignal),
          });
          return mcpToolOk(res);
        } catch (err) {
          return this.translateError(ctx, err);
        }
      }
      case "node_git_log": {
        const parsed = GitLogArgs.safeParse(a);
        if (!parsed.success) {
          return mcpToolErr(
            `Invalid args: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
          );
        }
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.cwd ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        try {
          const res = await getNodeGitLog(
            this.sf,
            ctx.nodeId,
            scoped.nodePath,
            parsed.data.limit ?? 20,
            {
              path: parsed.data.path,
              signal: combineSignals(ctx.abortSignal, reqSignal),
            },
          );
          return mcpToolOk(res);
        } catch (err) {
          return this.translateError(ctx, err);
        }
      }
      case "node_exec": {
        if (ctx.permissionMode === "plan") return mcpToolErr("plan mode: exec is disabled");
        const parsed = ExecArgs.safeParse(a);
        if (!parsed.success) {
          const details = parsed.error.issues
            .slice(0, 6)
            .map((i) => `${i.path.join(".") || "root"}: ${i.message}`)
            .join("; ");
          const tooLong = parsed.error.issues.some((i) => i.path[0] === "command" && i.code === "too_big");
          return mcpToolErr(
            `Invalid args: ${details || "command required"}${tooLong ? " (max 20000 chars; write a script with node_write or split the command)" : ""}`,
          );
        }
        const scoped = resolveNodeScopedPath(ctx.projectPath, parsed.data.cwd ?? "", true, { allowTmp: true });
        if (!scoped.ok) return mcpToolErr(scoped.error);
        try {
          const r = await this.sf.exec(
            ctx.nodeId,
            parsed.data.command,
            scoped.nodePath,
            EXEC_TIMEOUT_MS,
            combineSignals(ctx.abortSignal, reqSignal),
          );
          return mcpToolOk({ exitCode: r.exitCode, output: r.output });
        } catch (err) {
          return this.translateError(ctx, err);
        }
      }
      default:
        return mcpToolErr(`Unknown tool: ${name}`);
    }
  }

  async handleRequest(c: Context): Promise<Response> {
    const host = c.req.header("host")?.split(":")[0] ?? "";
    if (host !== "127.0.0.1" && host !== "localhost") {
      return c.json({ error: "Forbidden host" }, 403);
    }
    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const ctx = token ? this.tokens.get(token) : undefined;
    if (!ctx) return c.json({ error: "Unauthorized MCP token" }, 401);

    const method = c.req.method.toUpperCase();
    if (method === "GET") return c.text("Method Not Allowed", 405);
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method !== "POST") return c.text("Method Not Allowed", 405);

    let body: {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json(jsonRpcError(null, -32700, "Parse error"), 400);
    }
    const rpcMethod = body.method ?? "";
    const id = body.id ?? null;

    if (rpcMethod.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (rpcMethod === "initialize") {
      const protoVer =
        typeof body.params?.protocolVersion === "string"
          ? body.params.protocolVersion
          : "2025-06-18";
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: protoVer,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "studio_node", version: "1.0.0" },
        }),
        200,
        { "mcp-session-id": ctx.turnId },
      );
    }
    if (rpcMethod === "ping") return c.json(jsonRpcResult(id, {}));
    if (rpcMethod === "tools/list") {
      return c.json(jsonRpcResult(id, { tools: this.toolDefinitions(ctx) }));
    }
    if (rpcMethod === "tools/call") {
      const toolName = typeof body.params?.name === "string" ? body.params.name : "";
      const args = body.params?.arguments;
      const gate = ctx.turnGate?.beginMcpTool(toolName);
      if (gate && !gate.allowed) {
        return c.json(
          jsonRpcResult(
            id,
            mcpToolErr(
              "Turn is finishing to deliver an incoming user message; stop invoking new tools.",
            ),
          ),
        );
      }
      try {
        if (toolName !== "node_edit" && toolName !== "node_edit_batch") {
          return c.json(jsonRpcResult(id, await this.handleToolCall(ctx, toolName, args, c.req.raw?.signal)));
        }
        const editId = crypto.randomUUID();
        const start = Date.now();
        const traceArgs = args === undefined ? {} : args;
        traceEdit(ctx.editTrace, "ingress", { editId, toolName }, traceArgs);
        let outcome = "exception";
        try {
          const result = await this.handleToolCall(ctx, toolName, args, c.req.raw?.signal, editId);
          const first = result.content[0];
          const message = first && "text" in first && typeof first.text === "string" ? first.text : "";
          outcome = editOutcome(result.isError ? message : undefined);
          return c.json(jsonRpcResult(id, result));
        } finally {
          traceEdit(ctx.editTrace, "result", { editId, toolName, outcome, elapsedMs: Date.now() - start });
        }
      } finally {
        gate?.release();
      }
    }
    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }
}
