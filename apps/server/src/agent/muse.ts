import crypto, { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Context, Hono } from "hono";
import type { StudioEvent } from "@studio/protocol";
import { z } from "zod";
import type { LoggerBus } from "../logging/bus.js";
import type { ExactSecretEntry, RedactContext } from "../logging/redact.js";
import { getNodeGitDiff, getNodeGitLog, getNodeGitStatus } from "../nodes/git.js";
import { isLikelyBinaryBuffer, resolveNodeScopedPath } from "../nodes/paths.js";
import type { SfClient } from "../nodes/sf-client.js";
import { isAllowedHost, safeTokenEquals } from "../routes/deps.js";
import { sha256 } from "../workspace/fs.js";
import {
  assertPromptNoSecrets,
  containsRedactedMarker,
  isBlockedMusePath,
  redactMuseText,
  stripBlockedGitDiffSections,
} from "./muse-guard.js";

const MUSE_TOKEN_FILE = "muse-mcp.token";
const DEFAULT_ENDPOINT_URL = "https://agent.dounus.id.vn/muse-mcp";
const LEASE_DURATION_MS = 15 * 60_000;
const ASK_TIMEOUT_MS = 10 * 60_000;
const APPROVAL_TIMEOUT_MS = 5 * 60_000;
const FS_TIMEOUT_MS = 30_000;
const MAX_READ_LINES = 800;
const MAX_READ_BYTES = 64 * 1024;
const MAX_TRACE_OUTPUT_CHARS = 12_000;

export const MUSE_TOOL_NAMES = [
  "node_tree",
  "node_list",
  "node_glob",
  "node_grep",
  "node_read",
  "node_git_status",
  "node_git_diff",
  "node_git_log",
  "node_edit",
  "node_write",
  "node_mkdir",
  "node_delete",
] as const;

const READ_TOOL_DEFINITIONS = [
  {
    name: "node_tree",
    description: "List the directory tree inside the active K Studio project (sensitive files filtered).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative directory path (default: project root)." },
        maxDepth: { type: "integer", minimum: 1, maximum: 8, description: "Max recursion depth (default 4)." },
        maxEntries: { type: "integer", minimum: 1, maximum: 1500, description: "Max entries returned (default 400)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "node_list",
    description: "List entries directly inside a directory in the active project (sensitive files filtered).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative directory path (default: project root)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "node_glob",
    description: "Find file paths matching a glob pattern inside the active project (sensitive files filtered).",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Glob pattern, e.g. **/*.ts" },
        path: { type: "string", description: "Relative base directory (default: project root)." },
        maxResults: { type: "integer", minimum: 1, maximum: 300, description: "Max matches (default 100)." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "node_grep",
    description: "Search file contents inside the active project (sensitive files filtered and secret values redacted).",
    inputSchema: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Search string or regex pattern." },
        path: { type: "string", description: "Relative directory or file path (default: project root)." },
        glob: { type: "string", description: "Optional file glob filter, e.g. *.ts" },
        caseSensitive: { type: "boolean" },
        regex: { type: "boolean" },
        maxResults: { type: "integer", minimum: 1, maximum: 200, description: "Max matches (default 80)." },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "node_read",
    description: "Read a UTF-8 text file inside the active project. Returns 1-based line numbers and sha256. Secret values are redacted.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path inside the project." },
        startLine: { type: "integer", minimum: 1, description: "Optional 1-based inclusive start line." },
        endLine: { type: "integer", minimum: 1, description: "Optional 1-based inclusive end line." },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "node_git_status",
    description: "Inspect git status of the active project (sensitive files filtered).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Optional relative subdirectory inside the project." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "node_git_diff",
    description: "Inspect git diff of the active project (sensitive file diffs omitted and secret values redacted).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        ref: { type: "string" },
        staged: { type: "boolean" },
        paths: { type: "array", items: { type: "string" }, maxItems: 50 },
        statOnly: { type: "boolean" },
        contextLines: { type: "integer", minimum: 0, maximum: 20 },
        maxChars: { type: "integer", minimum: 500, maximum: 120000 },
        offset: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "node_git_log",
    description: "Inspect recent git commits inside the active project.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        path: { type: "string" },
      },
      additionalProperties: false,
    },
  },
] as const;

const WRITE_TOOL_DEFINITIONS = [
  {
    name: "node_edit",
    description: "Replace exact text inside a project file. Requires user approval in K Studio and refuses redacted secret lines.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        oldString: { type: "string" },
        newString: { type: "string" },
        replaceAll: { type: "boolean" },
        expectedHash: { type: "string", description: "Optional sha256 from node_read." },
      },
      required: ["path", "oldString", "newString"],
      additionalProperties: false,
    },
  },
  {
    name: "node_write",
    description: "Create or overwrite a UTF-8 text file inside the project. Requires user approval in K Studio.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        overwrite: { type: "boolean" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "node_mkdir",
    description: "Create a directory inside the project. Requires user approval in K Studio.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "node_delete",
    description: "Delete a file or directory inside the project. Requires user approval in K Studio.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
] as const;

const ALL_TOOL_DEFINITIONS = [...READ_TOOL_DEFINITIONS, ...WRITE_TOOL_DEFINITIONS];

const TreeArgs = z.object({
  path: z.string().max(4096).optional(),
  maxDepth: z.number().int().min(1).max(8).optional(),
  maxEntries: z.number().int().min(1).max(1500).optional(),
});
const OptionalPathArgs = z.object({ path: z.string().max(4096).optional() });
const PathArgs = z.object({ path: z.string().min(1).max(4096) });
const GlobArgs = z.object({
  pattern: z.string().min(1).max(500),
  path: z.string().max(4096).optional(),
  maxResults: z.number().int().min(1).max(300).optional(),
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
const GitStatusArgs = z.object({ cwd: z.string().max(4096).optional() });
const GitDiffArgs = z.object({
  cwd: z.string().max(4096).optional(),
  ref: z.string().trim().min(1).max(200).optional(),
  staged: z.boolean().optional(),
  paths: z.array(z.string().trim().min(1).max(4096)).max(50).optional(),
  statOnly: z.boolean().optional(),
  contextLines: z.number().int().min(0).max(20).optional(),
  maxChars: z.number().int().min(500).max(120_000).optional(),
  offset: z.number().int().min(0).optional(),
});
const GitLogArgs = z.object({
  cwd: z.string().max(4096).optional(),
  limit: z.number().int().min(1).max(50).optional(),
  path: z.string().trim().min(1).max(4096).optional(),
});
const EditArgs = z.object({
  path: z.string().min(1).max(4096),
  oldString: z.string().min(1).max(512_000),
  newString: z.string().max(512_000),
  replaceAll: z.boolean().optional(),
  expectedHash: z.string().trim().min(1).max(128).optional(),
});
const WriteArgs = z.object({
  path: z.string().min(1).max(4096),
  content: z.string().max(512_000),
  overwrite: z.boolean().optional(),
});

function jsonRpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}
function jsonRpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
function mcpToolOk(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: typeof payload === "string" ? payload : JSON.stringify(payload) }],
    isError: false,
  };
}
function mcpToolErr(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true,
  };
}

function clamp(n: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof n !== "number" || !Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function toProjectRelPath(projectPath: string, rawPath: string): string {
  let norm = rawPath.replace(/\\/g, "/");
  const base = projectPath.replace(/\\/g, "/").replace(/\/+$/, "");
  while (norm.startsWith("./")) norm = norm.slice(2);
  if (base && norm === base) return "";
  if (base && norm.startsWith(`${base}/`)) {
    norm = norm.slice(base.length + 1);
  }
  while (norm.startsWith("./")) norm = norm.slice(2);
  return norm;
}

function isNotFoundError(err?: string): boolean {
  return Boolean(err && /not found|no such file|enoent|does not exist/i.test(err));
}

function findExpandedMatchSlices(fullText: string, needle: string, replaceAll: boolean): { count: number; slices: string[] } {
  const occurrences: number[] = [];
  let from = 0;
  while (true) {
    const idx = fullText.indexOf(needle, from);
    if (idx === -1) break;
    occurrences.push(idx);
    if (!replaceAll && occurrences.length > 1) break;
    from = idx + Math.max(1, needle.length);
  }
  const slices = occurrences.map((idx) => {
    const lineStart = fullText.lastIndexOf("\n", idx - 1) + 1;
    const endIdx = idx + needle.length;
    const nextNl = fullText.indexOf("\n", endIdx);
    const lineEnd = nextNl === -1 ? fullText.length : nextNl;
    return fullText.slice(lineStart, lineEnd);
  });
  return { count: occurrences.length, slices };
}

function generateMuseToken(): string {
  return `muse_mcp_${crypto.randomBytes(32).toString("base64url")}`;
}

function truncateTraceOutput(text: string): string {
  if (text.length <= MAX_TRACE_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_TRACE_OUTPUT_CHARS)}\n...[truncated ${text.length - MAX_TRACE_OUTPUT_CHARS} chars]`;
}

export interface MuseServiceOptions {
  sf?: Pick<SfClient, "fsRequest"> & Partial<Pick<SfClient, "exec" | "getNode">>;
  configDir?: string;
  token?: string;
  allowedHostSet?: ReadonlySet<string>;
  redactContext?: RedactContext;
  loggerBus?: LoggerBus;
}

export interface MuseRunInput {
  sessionId: string;
  turnId: string;
  prompt: string;
  base: string;
  projectName?: string;
  node: string;
  sf: Pick<SfClient, "fsRequest"> & Partial<Pick<SfClient, "exec" | "getNode">>;
  emit: (e: StudioEvent) => void;
  signal: AbortSignal;
  writable: boolean;
}

type ApprovalKind = "edit" | "write" | "mkdir" | "delete";

interface AskSlot {
  id: string;
  text: string;
  claimed: boolean;
  emittedText: string;
  emittedLen: number;
  finish: (finalText: string | null) => void;
}

interface ApprovalItem {
  id: string;
  kind: ApprovalKind;
  path: string;
  before?: string;
  text: string;
  summary: string;
  resolve: (approved: boolean) => void;
  cleanup: () => void;
}

interface MuseLease {
  sessionId: string;
  turnId: string;
  nodeId: string;
  projectPath: string;
  projectName: string;
  writable: boolean;
  sf: Pick<SfClient, "fsRequest"> & Partial<Pick<SfClient, "exec" | "getNode">>;
  emit: (e: StudioEvent) => void;
  controller: AbortController;
  signal: AbortSignal;
  expiresAt: number;
  inFlightMcpCalls: number;
  redactedFiles: Map<string, { sha256: string; redactedCount: number }>;
}

export class MuseService {
  private readonly configDir?: string;
  private readonly sfFallback?: MuseServiceOptions["sf"];
  private readonly allowedHostSet?: ReadonlySet<string>;
  private readonly redactContext?: RedactContext;
  private readonly loggerBus?: LoggerBus;
  private token: string;
  private occupied = false;
  private activeLease: MuseLease | null = null;
  private askSlot: { sessionId: string; slot: AskSlot } | null = null;
  private approvalQueue: Array<{ sessionId: string; item: ApprovalItem }> = [];

  constructor(opts: MuseServiceOptions = {}) {
    this.sfFallback = opts.sf;
    this.configDir = opts.configDir;
    this.allowedHostSet = opts.allowedHostSet;
    this.redactContext = opts.redactContext;
    this.loggerBus = opts.loggerBus;
    this.token = opts.token?.trim() || this.loadOrCreateToken();
  }

  private getTokenFilePath(): string | null {
    return this.configDir ? path.join(this.configDir, MUSE_TOKEN_FILE) : null;
  }

  private loadOrCreateToken(): string {
    const filePath = this.getTokenFilePath();
    if (!filePath) return generateMuseToken();
    try {
      if (fs.existsSync(filePath)) {
        const existing = fs.readFileSync(filePath, "utf8").trim();
        if (existing.length >= 24) return existing;
      }
    } catch {
      // regenerate below
    }
    const fresh = generateMuseToken();
    this.persistToken(fresh);
    return fresh;
  }

  private persistToken(value: string): void {
    const filePath = this.getTokenFilePath();
    if (!filePath) return;
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    fs.writeFileSync(tmpPath, `${value}\n`, { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, filePath);
  }

  rotateToken(): string {
    const fresh = generateMuseToken();
    this.persistToken(fresh);
    this.token = fresh;
    return fresh;
  }

  getActiveEphemeralSecrets(): ExactSecretEntry[] {
    if (!this.token) return [];
    return [{ value: this.token, mask: "[REDACTED_MUSE_MCP_TOKEN]" }];
  }

  revokeLease(): void {
    const lease = this.activeLease;
    if (lease && !lease.controller.signal.aborted) {
      lease.controller.abort(new Error("Muse lease đã bị thu hồi."));
    }
    this.clearBridgeState();
    this.activeLease = null;
  }

  private clearBridgeState(sessionId?: string): void {
    if (this.askSlot && (!sessionId || this.askSlot.sessionId === sessionId)) {
      const slot = this.askSlot.slot;
      this.askSlot = null;
      slot.finish(null);
    }
    const remaining: typeof this.approvalQueue = [];
    for (const entry of this.approvalQueue) {
      if (!sessionId || entry.sessionId === sessionId) {
        entry.item.cleanup();
        entry.item.resolve(false);
      } else {
        remaining.push(entry);
      }
    }
    this.approvalQueue = remaining;
  }

  private resolveEndpointUrl(c: Context): string {
    const hostHeader = c.req.header("host")?.trim();
    if (!hostHeader) return DEFAULT_ENDPOINT_URL;
    const hostOnly = hostHeader.split(":")[0]?.toLowerCase() ?? "";
    if (!hostOnly || hostOnly === "127.0.0.1" || hostOnly === "localhost" || hostOnly === "agent.dounus.id.vn") {
      return DEFAULT_ENDPOINT_URL;
    }
    const proto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim() || "https";
    return `${proto}://${hostOnly}/muse-mcp`;
  }

  registerApiRoutes(app: Hono): void {
    app.get("/api/muse/status", (c) => {
      const lease = this.activeLease;
      const isLive = Boolean(lease && Date.now() <= lease.expiresAt && !lease.signal.aborted);
      return c.json({
        endpointUrl: this.resolveEndpointUrl(c),
        token: this.token,
        toolNames: [...MUSE_TOOL_NAMES],
        lease: isLive && lease
          ? {
              active: true,
              sessionId: lease.sessionId,
              projectPath: lease.projectPath,
              projectName: lease.projectName,
              writable: lease.writable,
              expiresAt: lease.expiresAt,
              inFlightMcpCalls: lease.inFlightMcpCalls,
            }
          : { active: false },
      });
    });

    app.post("/api/muse/token/rotate", (c) => {
      const token = this.rotateToken();
      return c.json({ token });
    });

    app.post("/api/muse/lease/revoke", (c) => {
      this.revokeLease();
      return c.json({ ok: true });
    });

    app.post("/api/muse/:session/bridge", async (c) => {
      if (!c.req.header("content-type")?.startsWith("application/json")) return c.body(null, 415);
      const session = c.req.param("session");
      const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
      if (!body || typeof body.action !== "string") return c.body(null, 400);

      if (body.action === "next") {
        let ask: { id: string; text: string } | null = null;
        if (this.askSlot && this.askSlot.sessionId === session && !this.askSlot.slot.claimed) {
          this.askSlot.slot.claimed = true;
          ask = { id: this.askSlot.slot.id, text: this.askSlot.slot.text };
        }
        const firstApproval = this.approvalQueue.find((entry) => entry.sessionId === session)?.item ?? null;
        const approval = firstApproval
          ? {
              id: firstApproval.id,
              kind: firstApproval.kind,
              path: firstApproval.path,
              ...(firstApproval.before !== undefined ? { before: firstApproval.before } : {}),
              text: firstApproval.text,
              summary: firstApproval.summary,
            }
          : null;
        const mcpBusy = Boolean(
          this.activeLease &&
            this.activeLease.sessionId === session &&
            this.activeLease.inFlightMcpCalls > 0,
        );
        return c.json({ ask, approval, mcpBusy });
      }

      if (body.action === "delta") {
        const id = body.id;
        const delta = body.delta;
        if (
          !this.askSlot ||
          this.askSlot.sessionId !== session ||
          this.askSlot.slot.id !== id ||
          typeof delta !== "string"
        ) {
          return c.body(null, 409);
        }
        if (!delta) return c.json({ ok: true });
        const lease = this.activeLease;
        if (lease && lease.sessionId === session && !lease.signal.aborted) {
          const sanitized = redactMuseText(delta, this.redactContext).text;
          this.askSlot.slot.emittedText += delta;
          this.askSlot.slot.emittedLen += delta.length;
          lease.emit({
            sessionId: lease.sessionId,
            turnId: lease.turnId,
            type: "text_delta",
            delta: sanitized,
            blockId: lease.turnId,
          });
        }
        return c.json({ ok: true });
      }

      if (body.action === "reply") {
        const id = body.id;
        const value = body.value;
        if (this.askSlot && this.askSlot.sessionId === session && this.askSlot.slot.id === id) {
          const slot = this.askSlot.slot;
          this.askSlot = null;
          slot.finish(typeof value === "string" ? value : null);
          return c.json({ ok: true });
        }
        const approvalIdx = this.approvalQueue.findIndex(
          (entry) => entry.sessionId === session && entry.item.id === id,
        );
        if (approvalIdx !== -1) {
          const [entry] = this.approvalQueue.splice(approvalIdx, 1);
          entry!.item.cleanup();
          entry!.item.resolve(value === true);
          return c.json({ ok: true });
        }
        return c.body(null, 409);
      }

      return c.body(null, 400);
    });
  }

  private enqueueApproval(
    lease: MuseLease,
    req: { kind: ApprovalKind; path: string; before?: string; text: string; summary: string },
    reqSignal?: AbortSignal,
  ): Promise<boolean> {
    const combined = AbortSignal.any([
      lease.signal,
      AbortSignal.timeout(APPROVAL_TIMEOUT_MS),
      ...(reqSignal ? [reqSignal] : []),
    ]);
    if (combined.aborted) return Promise.resolve(false);

    return new Promise<boolean>((resolve) => {
      const id = randomUUID();
      let settled = false;
      const done = (approved: boolean) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(approved);
      };
      const onAbort = () => {
        this.approvalQueue = this.approvalQueue.filter((e) => e.item.id !== id);
        done(false);
      };
      const cleanup = () => {
        combined.removeEventListener("abort", onAbort);
      };
      combined.addEventListener("abort", onAbort, { once: true });
      this.approvalQueue.push({
        sessionId: lease.sessionId,
        item: {
          id,
          kind: req.kind,
          path: req.path,
          before: req.before,
          text: req.text,
          summary: req.summary,
          resolve: done,
          cleanup,
        },
      });
    });
  }

  async runTurn(input: MuseRunInput): Promise<void> {
    if (this.occupied) {
      throw new Error("Muse đang chạy một phiên khác.");
    }
    const promptText = assertPromptNoSecrets(input.prompt, this.redactContext);
    const scope = resolveNodeScopedPath(input.base, "", true);
    if (!scope.ok || !scope.nodePath || scope.nodePath === ".") {
      throw new Error("Muse cần thư mục project riêng.");
    }

    const controller = new AbortController();
    const leaseSignal = AbortSignal.any([
      input.signal,
      controller.signal,
      AbortSignal.timeout(LEASE_DURATION_MS),
    ]);
    const projectName = input.projectName?.trim() || path.posix.basename(scope.nodePath.replace(/\\/g, "/")) || scope.nodePath;

    const lease: MuseLease = {
      sessionId: input.sessionId,
      turnId: input.turnId,
      nodeId: input.node,
      projectPath: scope.nodePath,
      projectName,
      writable: input.writable,
      sf: input.sf ?? this.sfFallback!,
      emit: input.emit,
      controller,
      signal: leaseSignal,
      expiresAt: Date.now() + LEASE_DURATION_MS,
      inFlightMcpCalls: 0,
      redactedFiles: new Map(),
    };

    this.occupied = true;
    this.activeLease = lease;

    try {
      const writeToolsNote = input.writable ? ", node_edit, node_write, node_mkdir, node_delete" : "";
      const musePrompt = [
        `[K Studio · project: ${projectName} · MCP connector: k-studio]`,
        `Dùng trực tiếp các tool của connector k-studio (node_tree, node_list, node_glob, node_grep, node_read, node_git_status, node_git_diff, node_git_log${writeToolsNote}) khi cần kiểm tra hoặc chỉnh sửa code trong workspace hiện tại. Nếu câu hỏi chỉ là trò chuyện bình thường không cần xem code thì trả lời thẳng. Trả lời ngắn gọn bằng tiếng Việt.`,
        "",
        promptText,
      ].join("\n");

      input.emit({
        sessionId: input.sessionId,
        turnId: input.turnId,
        type: "status",
        message: "Muse · đang gửi tới tab Muse Bridge 0.3",
      });

      const askSignal = AbortSignal.any([leaseSignal, AbortSignal.timeout(ASK_TIMEOUT_MS)]);
      const result = await new Promise<{ finalText: string | null; emittedText: string; emittedLen: number }>(
        (resolve, reject) => {
          const id = randomUUID();
          let settled = false;
          const finish = (finalText: string | null) => {
            if (settled) return;
            settled = true;
            askSignal.removeEventListener("abort", onAbort);
            const emittedText = slot.emittedText;
            const emittedLen = slot.emittedLen;
            if (this.askSlot?.slot.id === id) this.askSlot = null;
            resolve({ finalText, emittedText, emittedLen });
          };
          const onAbort = () => {
            if (settled) return;
            settled = true;
            if (this.askSlot?.slot.id === id) this.askSlot = null;
            reject(new Error("Muse hết hạn hoặc bị dừng."));
          };
          const slot: AskSlot = {
            id,
            text: musePrompt,
            claimed: false,
            emittedText: "",
            emittedLen: 0,
            finish,
          };
          this.askSlot = { sessionId: input.sessionId, slot };
          askSignal.addEventListener("abort", onAbort, { once: true });
        },
      );

      if (result.finalText === null) {
        throw new Error("Kiểm tra Muse Bridge 0.3, đăng nhập muse.ai và mở đúng một tab /thread/...");
      }

      const rawFinal = result.finalText;
      if (result.emittedLen === 0) {
        const sanitizedFinal = redactMuseText(rawFinal, this.redactContext).text.trim();
        if (sanitizedFinal) {
          input.emit({
            sessionId: input.sessionId,
            turnId: input.turnId,
            type: "text_delta",
            delta: sanitizedFinal,
            blockId: input.turnId,
          });
        }
      } else if (rawFinal.length > result.emittedLen && rawFinal.startsWith(result.emittedText)) {
        const tail = rawFinal.slice(result.emittedLen);
        if (tail) {
          const sanitizedTail = redactMuseText(tail, this.redactContext).text;
          input.emit({
            sessionId: input.sessionId,
            turnId: input.turnId,
            type: "text_delta",
            delta: sanitizedTail,
            blockId: input.turnId,
          });
        }
      }
    } finally {
      this.clearBridgeState(input.sessionId);
      if (this.activeLease === lease) this.activeLease = null;
      this.occupied = false;
    }
  }

  async handleMcpRequest(c: Context): Promise<Response> {
    const rawHost = c.req.header("host");
    if (this.allowedHostSet && !isAllowedHost(rawHost, this.allowedHostSet)) {
      return c.json({ error: "Forbidden host" }, 403);
    }

    const authHeader = c.req.header("authorization") ?? "";
    const providedToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!safeTokenEquals(providedToken, this.token)) {
      return c.json({ error: "Unauthorized" }, 401);
    }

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

    const rpcMethod = body?.method ?? "";
    const id = body?.id ?? null;

    if (rpcMethod.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (rpcMethod === "ping") return c.json(jsonRpcResult(id, {}));
    if (rpcMethod === "initialize") {
      const protoVer =
        typeof body.params?.protocolVersion === "string"
          ? body.params.protocolVersion
          : "2025-06-18";
      const sessionHeader = this.activeLease && !this.activeLease.signal.aborted ? this.activeLease.turnId : "idle";
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: protoVer,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "k_studio_muse", version: "1.0.0" },
        }),
        200,
        { "mcp-session-id": sessionHeader },
      );
    }
    if (rpcMethod === "tools/list") {
      return c.json(jsonRpcResult(id, { tools: ALL_TOOL_DEFINITIONS }));
    }
    if (rpcMethod === "tools/call") {
      const lease = this.activeLease;
      if (!lease || Date.now() > lease.expiresAt || lease.signal.aborted) {
        this.loggerBus?.warn(
          "http",
          "muse.mcp.denied_idle",
          "Rejected Muse MCP tools/call because no active K Studio lease is open.",
        );
        return c.json(
          jsonRpcResult(
            id,
            mcpToolErr("No active K Studio Muse turn/lease. Start a turn with Muse in K Studio to access workspace tools."),
          ),
        );
      }

      const toolName = typeof body.params?.name === "string" ? body.params.name : "";
      const args = body.params?.arguments;
      const toolCallId = randomUUID();
      const inputForTrace =
        args && typeof args === "object" && !Array.isArray(args)
          ? (JSON.parse(redactMuseText(JSON.stringify(args), this.redactContext).text) as Record<string, unknown>)
          : {};

      lease.inFlightMcpCalls += 1;
      lease.emit({
        sessionId: lease.sessionId,
        turnId: lease.turnId,
        type: "tool_call",
        toolCallId,
        toolName,
        input: inputForTrace,
      });

      let result: ReturnType<typeof mcpToolOk> | ReturnType<typeof mcpToolErr>;
      try {
        result = await this.executeTool(lease, toolName, args, c.req.raw?.signal);
      } catch (err) {
        result = mcpToolErr(err instanceof Error ? err.message : String(err));
      } finally {
        lease.inFlightMcpCalls = Math.max(0, lease.inFlightMcpCalls - 1);
      }

      const outText = result.content[0]?.text ?? "";
      lease.emit({
        sessionId: lease.sessionId,
        turnId: lease.turnId,
        type: "tool_result",
        toolCallId,
        toolName,
        output: truncateTraceOutput(outText),
        isError: result.isError,
      });

      return c.json(jsonRpcResult(id, result));
    }

    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }

  private async executeTool(
    lease: MuseLease,
    name: string,
    rawArgs: unknown,
    reqSignal?: AbortSignal,
  ): Promise<ReturnType<typeof mcpToolOk> | ReturnType<typeof mcpToolErr>> {
    const a = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
    const combinedSignal = reqSignal ? AbortSignal.any([lease.signal, reqSignal]) : lease.signal;

    const assertRelSafe = (rel: string, allowEmpty = false): string | null => {
      if (allowEmpty && (!rel || rel === ".")) return "";
      if (isBlockedMusePath(rel)) return null;
      return rel;
    };

    switch (name) {
      case "node_tree": {
        const parsed = TreeArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_tree");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        if (scoped.displayPath && isBlockedMusePath(scoped.displayPath)) {
          return mcpToolErr("Access to sensitive path is blocked.");
        }
        const r = await lease.sf.fsRequest(
          lease.nodeId,
          {
            op: "tree",
            path: scoped.nodePath,
            max_depth: clamp(parsed.data.maxDepth, 1, 8, 4),
            max_results: clamp(parsed.data.maxEntries, 1, 1500, 400),
          },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!r.ok) return mcpToolErr(r.error || "node_tree failed");
        const entries = (r.entries ?? []).filter((e) => {
          const rel = toProjectRelPath(lease.projectPath, e.path);
          return rel && !isBlockedMusePath(rel);
        }).map((e) => ({
          name: e.name,
          path: toProjectRelPath(lease.projectPath, e.path),
          type: e.type,
          size: e.size,
        }));
        return mcpToolOk({ entries, truncated: Boolean(r.truncated) });
      }

      case "node_list": {
        const parsed = OptionalPathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_list");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        if (scoped.displayPath && isBlockedMusePath(scoped.displayPath)) {
          return mcpToolErr("Access to sensitive path is blocked.");
        }
        const r = await lease.sf.fsRequest(
          lease.nodeId,
          { op: "list", path: scoped.nodePath },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!r.ok) return mcpToolErr(r.error || "node_list failed");
        const entries = (r.entries ?? []).filter((e) => {
          const rel = toProjectRelPath(lease.projectPath, e.path);
          return rel && !isBlockedMusePath(rel);
        }).map((e) => ({
          name: e.name,
          path: toProjectRelPath(lease.projectPath, e.path),
          type: e.type,
          size: e.size,
        }));
        return mcpToolOk({ entries });
      }

      case "node_glob": {
        const parsed = GlobArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_glob");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        if (scoped.displayPath && isBlockedMusePath(scoped.displayPath)) {
          return mcpToolErr("Access to sensitive path is blocked.");
        }
        const r = await lease.sf.fsRequest(
          lease.nodeId,
          {
            op: "glob",
            path: scoped.nodePath,
            pattern: parsed.data.pattern,
            max_results: clamp(parsed.data.maxResults, 1, 300, 100),
          },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!r.ok) return mcpToolErr(r.error || "node_glob failed");
        const matches = (r.matches ?? [])
          .map((m) => toProjectRelPath(lease.projectPath, m))
          .filter((m) => m && !isBlockedMusePath(m));
        return mcpToolOk({ matches, truncated: Boolean(r.truncated) });
      }

      case "node_grep": {
        const parsed = GrepArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_grep");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        if (scoped.displayPath && isBlockedMusePath(scoped.displayPath)) {
          return mcpToolErr("Access to sensitive path is blocked.");
        }
        const r = await lease.sf.fsRequest(
          lease.nodeId,
          {
            op: "grep",
            path: scoped.nodePath,
            pattern: parsed.data.pattern,
            glob: parsed.data.glob,
            case_sensitive: parsed.data.caseSensitive,
            regex: parsed.data.regex,
            max_results: clamp(parsed.data.maxResults, 1, 200, 80),
          },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!r.ok) return mcpToolErr(r.error || "node_grep failed");
        const matches = (r.grep ?? [])
          .map((m) => ({
            path: toProjectRelPath(lease.projectPath, m.path),
            line: m.line,
            text: m.text,
          }))
          .filter((m) => m.path && !isBlockedMusePath(m.path))
          .map((m) => ({
            path: m.path,
            line: m.line,
            text: redactMuseText(m.text, this.redactContext).text,
          }));
        return mcpToolOk({ matches, truncated: Boolean(r.truncated) });
      }

      case "node_read": {
        const parsed = ReadArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_read");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        if (assertRelSafe(scoped.displayPath) === null) {
          return mcpToolErr("Access to sensitive file is blocked.");
        }
        const r = await lease.sf.fsRequest(
          lease.nodeId,
          { op: "read", path: scoped.nodePath },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!r.ok) return mcpToolErr(r.error || "node_read failed");
        const buf = Buffer.from(r.content_b64 ?? "", "base64");
        if (isLikelyBinaryBuffer(buf)) return mcpToolErr("Binary file cannot be read as UTF-8 text.");
        let fullText: string;
        try {
          fullText = new TextDecoder("utf-8", { fatal: true }).decode(buf);
        } catch {
          return mcpToolErr("File is not valid UTF-8 text.");
        }
        const originalSha256 = sha256(buf);
        const redacted = redactMuseText(fullText, this.redactContext);
        lease.redactedFiles.set(scoped.displayPath, {
          sha256: originalSha256,
          redactedCount: redacted.redactedCount,
        });

        const lines = redacted.text.split("\n");
        const totalLines = lines.length;
        const startLine = clamp(parsed.data.startLine, 1, Math.max(1, totalLines), 1);
        const requestedEnd = parsed.data.endLine !== undefined ? clamp(parsed.data.endLine, startLine, totalLines, totalLines) : Math.min(totalLines, startLine + MAX_READ_LINES - 1);
        const cappedEnd = Math.min(requestedEnd, startLine + MAX_READ_LINES - 1);

        const outLines: string[] = [];
        let byteCount = 0;
        let actualEnd = startLine - 1;
        let truncated = Boolean(r.truncated) || cappedEnd < totalLines;
        for (let ln = startLine; ln <= cappedEnd; ln += 1) {
          const formatted = `${ln}: ${lines[ln - 1] ?? ""}`;
          const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
          if (outLines.length > 0 && byteCount + lineBytes > MAX_READ_BYTES) {
            truncated = true;
            break;
          }
          outLines.push(formatted);
          byteCount += lineBytes;
          actualEnd = ln;
        }

        return mcpToolOk({
          path: scoped.displayPath,
          sha256: originalSha256,
          totalLines,
          startLine,
          endLine: Math.max(startLine, actualEnd),
          truncated,
          redacted: redacted.redactedCount > 0,
          redactedCount: redacted.redactedCount,
          content: outLines.join("\n"),
        });
      }

      case "node_git_status": {
        const parsed = GitStatusArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_git_status");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.cwd ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        if (scoped.displayPath && isBlockedMusePath(scoped.displayPath)) {
          return mcpToolErr("Access to sensitive path is blocked.");
        }
        const res = await getNodeGitStatus(lease.sf as SfClient, lease.nodeId, scoped.nodePath, combinedSignal);
        const entries = res.entries.filter((e) => !isBlockedMusePath(e.path));
        return mcpToolOk({
          isGitRepo: res.isGitRepo,
          branch: res.branch ?? null,
          entries: entries.slice(0, 500),
          truncated: entries.length > 500,
        });
      }

      case "node_git_diff": {
        const parsed = GitDiffArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_git_diff");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.cwd ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        if (parsed.data.paths) {
          for (const p of parsed.data.paths) {
            if (isBlockedMusePath(p)) return mcpToolErr(`Sensitive path blocked in git diff: ${p}`);
          }
        }
        const res = await getNodeGitDiff(lease.sf as SfClient, lease.nodeId, scoped.nodePath, {
          ref: parsed.data.ref,
          staged: parsed.data.staged,
          paths: parsed.data.paths,
          statOnly: parsed.data.statOnly,
          contextLines: parsed.data.contextLines,
          maxChars: parsed.data.maxChars,
          offset: parsed.data.offset,
          signal: combinedSignal,
        });
        const cleaned = stripBlockedGitDiffSections(res.diff, this.redactContext);
        return mcpToolOk({
          isGitRepo: res.isGitRepo,
          diff: cleaned.diff,
          omittedFiles: cleaned.omittedFiles,
          redactedCount: cleaned.redactedCount,
          totalChars: res.totalChars,
          truncated: res.truncated,
          nextOffset: res.nextOffset,
        });
      }

      case "node_git_log": {
        const parsed = GitLogArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_git_log");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.cwd ?? "", true);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        if (parsed.data.path && isBlockedMusePath(parsed.data.path)) {
          return mcpToolErr("Sensitive path blocked in git log.");
        }
        const res = await getNodeGitLog(
          lease.sf as SfClient,
          lease.nodeId,
          scoped.nodePath,
          parsed.data.limit ?? 20,
          { path: parsed.data.path, signal: combinedSignal },
        );
        return mcpToolOk({
          isGitRepo: res.isGitRepo,
          commits: res.commits.map((c) => ({
            ...c,
            subject: redactMuseText(c.subject, this.redactContext).text,
          })),
        });
      }

      case "node_edit": {
        if (!lease.writable) return mcpToolErr("plan mode: edits are disabled");
        const parsed = EditArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_edit");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        if (isBlockedMusePath(scoped.displayPath)) {
          return mcpToolErr("Editing sensitive files is blocked.");
        }
        if (containsRedactedMarker(parsed.data.oldString) || containsRedactedMarker(parsed.data.newString)) {
          return mcpToolErr("Refusing edit containing [REDACTED] marker.");
        }
        const curRes = await lease.sf.fsRequest(
          lease.nodeId,
          { op: "read", path: scoped.nodePath },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!curRes.ok) return mcpToolErr(curRes.error || "Cannot read target file for edit.");
        const curBuf = Buffer.from(curRes.content_b64 ?? "", "base64");
        if (isLikelyBinaryBuffer(curBuf)) return mcpToolErr("Cannot edit binary file.");
        const currentSha256 = sha256(curBuf);
        if (parsed.data.expectedHash && parsed.data.expectedHash !== currentSha256) {
          return mcpToolErr("File hash mismatch; re-read the file first.");
        }
        const currentText = new TextDecoder("utf-8", { fatal: true }).decode(curBuf);
        const matchInfo = findExpandedMatchSlices(currentText, parsed.data.oldString, Boolean(parsed.data.replaceAll));
        if (matchInfo.count === 0) {
          return mcpToolErr("oldString not found in target file.");
        }
        if (!parsed.data.replaceAll && matchInfo.count > 1) {
          return mcpToolErr("oldString matched multiple locations; provide more context or set replaceAll=true.");
        }
        for (const slice of matchInfo.slices) {
          if (redactMuseText(slice, this.redactContext).redactedCount > 0) {
            return mcpToolErr("Refusing to edit a section containing redacted secrets.");
          }
        }
        const approved = await this.enqueueApproval(
          lease,
          {
            kind: "edit",
            path: scoped.displayPath,
            before: parsed.data.oldString,
            text: parsed.data.newString,
            summary: `Sửa file ${scoped.displayPath}`,
          },
          reqSignal,
        );
        if (!approved) return mcpToolErr("User denied edit");
        const writeRes = await lease.sf.fsRequest(
          lease.nodeId,
          {
            op: "edit",
            path: scoped.nodePath,
            expected_hash: currentSha256,
            edits: [
              {
                old_string: parsed.data.oldString,
                new_string: parsed.data.newString,
                replace_all: parsed.data.replaceAll,
              },
            ],
          },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!writeRes.ok) return mcpToolErr(writeRes.error || "Edit failed or file changed.");
        return mcpToolOk({
          ok: true,
          path: scoped.displayPath,
          sha256: writeRes.sha256,
          replacements: writeRes.replacements,
        });
      }

      case "node_write": {
        if (!lease.writable) return mcpToolErr("plan mode: writes are disabled");
        const parsed = WriteArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_write");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        if (isBlockedMusePath(scoped.displayPath)) {
          return mcpToolErr("Writing sensitive files is blocked.");
        }
        if (containsRedactedMarker(parsed.data.content)) {
          return mcpToolErr("Refusing write containing [REDACTED] marker.");
        }

        let exists = false;
        let existingContent: string | undefined;
        const probe = await lease.sf.fsRequest(
          lease.nodeId,
          { op: "read", path: scoped.nodePath },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (probe.ok) {
          exists = true;
          if (!parsed.data.overwrite) {
            return mcpToolErr("File already exists; set overwrite=true or use node_edit.");
          }
          const existingBuf = Buffer.from(probe.content_b64 ?? "", "base64");
          if (isLikelyBinaryBuffer(existingBuf)) {
            return mcpToolErr("Cannot overwrite binary file.");
          }
          existingContent = new TextDecoder("utf-8", { fatal: true }).decode(existingBuf);
          if (redactMuseText(existingContent, this.redactContext).redactedCount > 0) {
            return mcpToolErr(
              "Cannot overwrite file containing redacted secrets with node_write; use node_edit on non-secret sections instead.",
            );
          }
        } else if (!isNotFoundError(probe.error)) {
          return mcpToolErr(probe.error || "Could not verify target file state.");
        }

        const approved = await this.enqueueApproval(
          lease,
          {
            kind: "write",
            path: scoped.displayPath,
            ...(existingContent !== undefined ? { before: existingContent } : {}),
            text: parsed.data.content,
            summary: `${exists ? "Ghi đè" : "Tạo mới"} ${scoped.displayPath}`,
          },
          reqSignal,
        );
        if (!approved) return mcpToolErr("User denied write");
        const writeRes = await lease.sf.fsRequest(
          lease.nodeId,
          {
            op: "write",
            path: scoped.nodePath,
            content_b64: Buffer.from(parsed.data.content, "utf8").toString("base64"),
          },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!writeRes.ok) return mcpToolErr(writeRes.error || "Write failed.");
        return mcpToolOk({
          ok: true,
          path: scoped.displayPath,
          sha256: writeRes.sha256 ?? createHash("sha256").update(parsed.data.content).digest("hex"),
          created: !exists,
        });
      }

      case "node_mkdir": {
        if (!lease.writable) return mcpToolErr("plan mode: writes are disabled");
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_mkdir");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        if (isBlockedMusePath(scoped.displayPath)) {
          return mcpToolErr("Creating sensitive directories is blocked.");
        }
        const approved = await this.enqueueApproval(
          lease,
          {
            kind: "mkdir",
            path: scoped.displayPath,
            text: `Tạo thư mục: ${scoped.displayPath}`,
            summary: `Tạo thư mục ${scoped.displayPath}`,
          },
          reqSignal,
        );
        if (!approved) return mcpToolErr("User denied mkdir");
        const r = await lease.sf.fsRequest(
          lease.nodeId,
          { op: "mkdir", path: scoped.nodePath },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!r.ok) return mcpToolErr(r.error || "mkdir failed.");
        return mcpToolOk({ ok: true, path: scoped.displayPath });
      }

      case "node_delete": {
        if (!lease.writable) return mcpToolErr("plan mode: deletes are disabled");
        const parsed = PathArgs.safeParse(a);
        if (!parsed.success) return mcpToolErr("Invalid args for node_delete");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return mcpToolErr(scoped.error);
        if (!scoped.displayPath || scoped.displayPath === "." || isBlockedMusePath(scoped.displayPath)) {
          return mcpToolErr("Deleting project root or sensitive paths is blocked.");
        }
        const approved = await this.enqueueApproval(
          lease,
          {
            kind: "delete",
            path: scoped.displayPath,
            text: `Xoá file/thư mục: ${scoped.displayPath}`,
            summary: `Xoá ${scoped.displayPath}`,
          },
          reqSignal,
        );
        if (!approved) return mcpToolErr("User denied delete");
        const r = await lease.sf.fsRequest(
          lease.nodeId,
          { op: "delete", path: scoped.nodePath },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!r.ok) return mcpToolErr(r.error || "delete failed.");
        return mcpToolOk({ ok: true, path: scoped.displayPath });
      }

      default:
        return mcpToolErr(`Unknown tool: ${name}`);
    }
  }
}

let defaultMuseService: MuseService | null = null;

export function setDefaultMuseService(service: MuseService): void {
  defaultMuseService = service;
}

export function registerMuse(app: Hono): void {
  if (!defaultMuseService) {
    defaultMuseService = new MuseService();
  }
  defaultMuseService.registerApiRoutes(app);
}

export async function runMuse(input: MuseRunInput): Promise<void> {
  if (!defaultMuseService) {
    defaultMuseService = new MuseService({ sf: input.sf });
  }
  return defaultMuseService.runTurn(input);
}
