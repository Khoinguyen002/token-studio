import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto, { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { Context, Hono } from "hono";
import { ConcurrencySemaphore } from "@studio/adapters";
import { TurnWidgetSchema, type TurnWidget, type AttachedContext, type PermissionMode, type StudioEvent } from "@studio/protocol";
import { z } from "zod";
import type { LoggerBus } from "../logging/bus.js";
import type { ExactSecretEntry, RedactContext } from "../logging/redact.js";
import { parsePorcelainStatusWithBranch, shellQuote, validateGitRef } from "../nodes/git.js";
import { isLikelyBinaryBuffer, resolveNodeScopedPath } from "../nodes/paths.js";
import type { SfClient } from "../nodes/sf-client.js";
import { isAllowedHost, isAllowedOrigin, safeTokenEquals } from "../routes/deps.js";
import { sha256 } from "../workspace/fs.js";
import { ensureAttachmentsDir, isInsideRoot } from "../workspace/security.js";
import {
  assertPromptNoSecrets,
  computeRedactedLineSet,
  containsRedactedMarker,
  isBlockedMuseNodePath,
  isBlockedMusePath,
  redactMuseText,
  redactObjectDeep,
  StreamingRedactor,
  stripBlockedGitDiffSections,
} from "./muse-guard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PYTHON_BIN = "/home/admin/tools/muse-venv/bin/python";
const WORKER_SCRIPT_PATH = path.resolve(__dirname, "../../scripts/muse-worker.py");
const MUSE_TOKEN_FILE = "muse-mcp.token";
const MUSE_AUTH_FILE = "muse-auth.json";
const DEFAULT_ENDPOINT_URL = "https://agent.dounus.id.vn/muse-mcp";
const SUPPORTED_MCP_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const MAX_MCP_BODY_BYTES = 1024 * 1024;
const LEASE_DURATION_MS = 15 * 60_000;
const APPROVAL_TIMEOUT_MS = 5 * 60_000;
const DRAIN_TIMEOUT_MS = 30_000;
const FS_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 20_000;
const MAX_READ_LINES = 800;
const MAX_READ_BYTES = 64 * 1024;
const MAX_TRACE_OUTPUT_CHARS = 12_000;
const MAX_DIFF_RAW_BYTES = 512 * 1024;
const MAX_GREP_VERIFY_FILES = 50;
const DEFAULT_CANCEL_ACK_TIMEOUT_MS = 6_000;
const QUOTA_CACHE_TTL_MS = 5 * 60_000;
const QUOTA_TIMEOUT_MS = 45_000;
const MAX_MUSE_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_MUSE_INBOUND_ATTACHMENTS = 8;
const MAX_MUSE_INBOUND_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MUSE_INBOUND_STAGE_PREFIX = "muse-inbound-";
const GIT_LOG_FORMAT = "--pretty=format:%H%x1f%P%x1f%h%x1f%an%x1f%at%x1f%s%x1f%D";

export interface MuseInboundAttachment {
  path: string;
  filename: string;
  mimeType: string;
  size: number;
}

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

export const MUSE_READ_ONLY_TOOL_NAMES = [
  "node_tree",
  "node_list",
  "node_glob",
  "node_grep",
  "node_read",
  "node_git_status",
  "node_git_diff",
  "node_git_log",
] as const;

export const MUSE_SUBAGENT_TOOL_NAMES = [
  "list_subagent_models",
  "spawn_subagent",
  "send_to_subagent",
  "list_subagents",
  "read_subagent",
  "stop_subagent",
  "close_subagent",
] as const;

const MUSE_READ_ONLY_TOOL_SET = new Set<string>(MUSE_READ_ONLY_TOOL_NAMES);

const LEASE_TOKEN_PROP = {
  type: "string",
  description: "Required per-turn leaseToken supplied in the prompt header.",
} as const;

function withLeaseToken(schema: {
  type: "object";
  properties: Record<string, unknown>;
  required?: readonly string[];
  additionalProperties: false;
}) {
  return {
    type: "object" as const,
    properties: { leaseToken: LEASE_TOKEN_PROP, ...schema.properties },
    required: ["leaseToken", ...(schema.required ?? [])],
    additionalProperties: false as const,
  };
}

const ALL_TOOL_DEFINITIONS = [
  {
    name: "node_tree",
    description: "List directory tree inside the active K Studio project (sensitive files filtered).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        path: { type: "string" },
        maxDepth: { type: "integer", minimum: 1, maximum: 8 },
        maxEntries: { type: "integer", minimum: 1, maximum: 1500 },
      },
      additionalProperties: false,
    }),
  },
  {
    name: "node_list",
    description: "List entries directly inside a directory in the active project.",
    inputSchema: withLeaseToken({
      type: "object",
      properties: { path: { type: "string" } },
      additionalProperties: false,
    }),
  },
  {
    name: "node_glob",
    description: "Find file paths matching a glob pattern inside the active project.",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        maxResults: { type: "integer", minimum: 1, maximum: 300 },
      },
      required: ["pattern"],
      additionalProperties: false,
    }),
  },
  {
    name: "node_grep",
    description: "Search file contents inside the active project (secret values redacted).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        caseSensitive: { type: "boolean" },
        regex: { type: "boolean" },
        maxResults: { type: "integer", minimum: 1, maximum: 200 },
      },
      required: ["pattern"],
      additionalProperties: false,
    }),
  },
  {
    name: "node_read",
    description: "Read a UTF-8 text file inside the active project (secret values redacted; returns sha256 or opaque revision).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
      },
      required: ["path"],
      additionalProperties: false,
    }),
  },
  {
    name: "node_git_status",
    description: "Inspect git status scoped strictly to the active project.",
    inputSchema: withLeaseToken({
      type: "object",
      properties: { cwd: { type: "string" } },
      additionalProperties: false,
    }),
  },
  {
    name: "node_git_diff",
    description: "Inspect git diff scoped to the active project (sensitive files excluded before pagination).",
    inputSchema: withLeaseToken({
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
    }),
  },
  {
    name: "node_git_log",
    description: "Inspect recent git commits scoped strictly to the active project.",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        cwd: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        path: { type: "string" },
      },
      additionalProperties: false,
    }),
  },
  {
    name: "node_edit",
    description: "Replace exact text inside a project file (requires user approval; blocks editing secret lines).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        path: { type: "string" },
        oldString: { type: "string" },
        newString: { type: "string" },
        replaceAll: { type: "boolean" },
        expectedHash: { type: "string", description: "sha256 or opaque revision from node_read." },
      },
      required: ["path", "oldString", "newString"],
      additionalProperties: false,
    }),
  },
  {
    name: "node_write",
    description: "Create or overwrite a UTF-8 text file inside the project (requires user approval and atomic check).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
        overwrite: { type: "boolean" },
      },
      required: ["path", "content"],
      additionalProperties: false,
    }),
  },
  {
    name: "node_mkdir",
    description: "Create a directory inside the project (requires user approval).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    }),
  },
  {
    name: "node_delete",
    description: "Delete a single file or empty directory inside the project (requires user approval; no recursive delete).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    }),
  },
];

const READ_ONLY_TOOL_DEFINITIONS = ALL_TOOL_DEFINITIONS.filter((t) =>
  MUSE_READ_ONLY_TOOL_SET.has(t.name),
);

const SUBAGENT_TOOL_DEFINITIONS = [
  {
    name: "list_subagent_models",
    description:
      "List available execution providers/models/accounts (excludes muse) in user-configured order before delegating with spawn_subagent. Each provider may include pinnedModel (and pinned: true on the preferred model).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        provider: {
          type: "string",
          enum: ["agy-acp", "codex-openai", "claude-code", "codex"],
        },
        refresh: { type: "boolean" },
      },
      additionalProperties: false,
    }),
  },
  {
    name: "spawn_subagent",
    description:
      "Delegate an implementation/test task asynchronously to an execution subagent (auto-approved; returns immediately — Hub wakes you up automatically when finished). Prefer a provider's pinnedModel (pinned: true) when the user did not specify another model. Never choose adapterId='muse'.",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        role: { type: "string", description: "Short 2-5 word role label (e.g. 'Code Implementer', 'Test Runner')." },
        prompt: { type: "string", description: "Self-contained instructions, target files, and expected verification." },
        title: { type: "string" },
        adapterId: {
          type: "string",
          enum: ["agy-acp", "codex-openai", "claude-code", "codex"],
        },
        model: { type: "string" },
        accountId: { type: "string" },
        thinkingLevel: { type: "string" },
        permissionMode: {
          type: "string",
          enum: ["plan", "acceptEdits", "bypassPermissions"],
        },
      },
      required: ["role", "prompt"],
      additionalProperties: false,
    }),
  },
  {
    name: "send_to_subagent",
    description:
      "Send follow-up review feedback or steering instructions to an open subagent (auto-approved).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        subagentId: { type: "string" },
        message: { type: "string" },
        mode: { type: "string", enum: ["queue", "graceful", "force"] },
      },
      required: ["subagentId", "message"],
      additionalProperties: false,
    }),
  },
  {
    name: "list_subagents",
    description: "List subagents spawned in this conversation with status and output preview.",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        includeClosed: { type: "boolean" },
      },
      additionalProperties: false,
    }),
  },
  {
    name: "read_subagent",
    description: "Read redacted output and tool calls of a subagent turn.",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        subagentId: { type: "string" },
        turnSeq: { type: "integer", minimum: 1 },
        includeTools: { type: "boolean" },
        includePrompt: { type: "boolean" },
        maxChars: { type: "integer", minimum: 500, maximum: 40_000 },
        offset: { type: "integer", minimum: 0 },
      },
      required: ["subagentId"],
      additionalProperties: false,
    }),
  },
  {
    name: "stop_subagent",
    description: "Stop/abort a currently running subagent.",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        subagentId: { type: "string" },
      },
      required: ["subagentId"],
      additionalProperties: false,
    }),
  },
  {
    name: "close_subagent",
    description: "Close/archive a finished subagent.",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        subagentId: { type: "string" },
      },
      required: ["subagentId"],
      additionalProperties: false,
    }),
  },
];

const PLANNER_TOOL_DEFINITIONS = [...READ_ONLY_TOOL_DEFINITIONS, ...SUBAGENT_TOOL_DEFINITIONS];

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
const ListSubagentModelsArgs = z.object({
  provider: z.enum(["agy-acp", "codex-openai", "claude-code", "codex"]).optional(),
  refresh: z.boolean().optional(),
});
const SpawnSubagentArgs = z.object({
  role: z.string().trim().min(1).max(60),
  prompt: z.string().trim().min(1).max(32_000),
  title: z.string().trim().min(1).max(120).optional(),
  adapterId: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  accountId: z.string().trim().min(1).max(120).optional(),
  thinkingLevel: z.string().trim().min(1).max(64).optional(),
  permissionMode: z.enum(["plan", "acceptEdits", "bypassPermissions"]).optional(),
});
const SendToSubagentArgs = z.object({
  subagentId: z.string().trim().min(1).max(120),
  message: z.string().trim().min(1).max(32_000),
  mode: z.enum(["queue", "graceful", "force"]).optional(),
});
const ListSubagentsArgs = z.object({
  includeClosed: z.boolean().optional(),
});
const ReadSubagentArgs = z.object({
  subagentId: z.string().trim().min(1).max(120),
  turnSeq: z.number().int().min(1).optional(),
  includeTools: z.boolean().optional(),
  includePrompt: z.boolean().optional(),
  maxChars: z.number().int().min(500).max(40_000).optional(),
  offset: z.number().int().min(0).optional(),
});
const SubagentIdArgs = z.object({
  subagentId: z.string().trim().min(1).max(120),
});

function jsonNoStore(c: Context, data: unknown, status = 200): Response {
  return c.json(data, status as 200, { "Cache-Control": "no-store" });
}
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
  if (base && norm.startsWith(`${base}/`)) norm = norm.slice(base.length + 1);
  while (norm.startsWith("./")) norm = norm.slice(2);
  return norm;
}

function isBlockedScopedPath(scoped: { nodePath: string; displayPath: string }): boolean {
  return (
    (Boolean(scoped.displayPath) && isBlockedMusePath(scoped.displayPath)) ||
    isBlockedMuseNodePath(scoped.nodePath)
  );
}

function isNotFoundError(err?: string): boolean {
  return Boolean(err && /not found|no such file|enoent|does not exist/i.test(err));
}

function generateMuseToken(): string {
  return `muse_mcp_${crypto.randomBytes(32).toString("base64url")}`;
}

function fingerprintToken(token: string): string {
  if (!token) return "";
  return token.length > 16 ? `${token.slice(0, 12)}…${token.slice(-4)}` : "…";
}

function truncateTraceOutput(text: string): string {
  if (text.length <= MAX_TRACE_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_TRACE_OUTPUT_CHARS)}\n...[truncated ${text.length - MAX_TRACE_OUTPUT_CHARS} chars]`;
}

function parseProxyHost(proxyUrl?: string): string | null {
  const trimmed = proxyUrl?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return null;
  }
}

function extractLineSpansForNeedle(
  fullText: string,
  needle: string,
  replaceAll: boolean,
): { count: number; spans: Array<{ startLine: number; endLine: number }> } {
  const spans: Array<{ startLine: number; endLine: number }> = [];
  let line = 1;
  let searchPos = 0;
  let lastLineCountPos = 0;

  while (spans.length < 500) {
    const idx = fullText.indexOf(needle, searchPos);
    if (idx === -1) break;
    for (let i = lastLineCountPos; i < idx; i += 1) {
      if (fullText.charCodeAt(i) === 10) line += 1;
    }
    const startLine = line;
    const endIdx = idx + needle.length;
    let endLine = startLine;
    for (let i = idx; i < endIdx && i < fullText.length; i += 1) {
      if (fullText.charCodeAt(i) === 10) endLine += 1;
    }
    lastLineCountPos = idx;
    spans.push({ startLine, endLine });
    if (!replaceAll && spans.length > 1) break;
    searchPos = idx + Math.max(1, needle.length);
  }
  return { count: spans.length, spans };
}

function stripAuthorEmail(name: string): string {
  return name.replace(/<[^>]+>/g, "").trim();
}

export interface MuseAuthConfig {
  cookie: string;
  proxyUrl: string;
  nodeId: string;
}

export interface MuseQuotaSnapshot {
  tierId: string | null;
  tierName: string | null;
  isPaid: boolean;
  percentUsed: number;
  quotaStatus: string | null;
  resetsAt: number | null;
  usageLabel: string | null;
  usageValueLabel: string | null;
  topupLabel: string | null;
  topupValueLabel: string | null;
  topupBalance: number | null;
  topupTotal: number | null;
  topupPercentUsed: number | null;
  renewsAt: number | null;
  fetchedAt: number;
}

export interface MuseMediaItem {
  tempPath: string;
  filename: string;
  mime?: string | null;
  kind?: string | null;
  label?: string | null;
  bytes?: number;
}

const MAX_WIDGETS_PER_TURN = 12;

export function sanitizeMuseWidget(raw: unknown, context?: RedactContext): TurnWidget | null {
  const parsed = TurnWidgetSchema.safeParse(raw);
  if (!parsed.success) return null;
  const clean = (value?: string) =>
    redactMuseText((value ?? "").replace(/[ \t]*\[\[?hatch_widget:[^\]\s]+\]\]?/g, ""), context).text.trim();
  const widget = parsed.data;
  const id = clean(widget.id);
  if (!id) return null;
  if (widget.kind === "options") {
    const options = widget.options.flatMap((option) => {
      const label = clean(option.label);
      const prompt = clean(option.prompt);
      const optionId = clean(option.id);
      return label ? [{ label, ...(prompt && { prompt }), ...(optionId && { id: optionId }) }] : [];
    }).slice(0, 12);
    const prompt = clean(widget.prompt);
    return options.length ? { id, kind: "options", options, ...(prompt && { prompt }) } : null;
  }
  const title = clean(widget.title);
  if (!title) return null;
  const card: TurnWidget = { id, kind: "card", title };
  for (const key of ["cardKind", "subtitle", "status"] as const) {
    const value = clean(widget[key]);
    if (value) card[key] = value;
  }
  const url = clean(widget.url);
  if (url && URL.canParse(url) && ["http:", "https:"].includes(new URL(url).protocol)) {
    card.url = url;
  }
  return card;
}

export interface MuseTurnTransportCallbacks {
  onThread?: (threadId: string) => void;
  onStatus?: (text: string) => void;
  onDelta?: (delta: string) => void;
  onWidget?: (widget: TurnWidget) => void;
  onMedia?: (item: MuseMediaItem) => void;
}

export interface MuseTransport {
  isConnected(): boolean;
  reload(): Promise<void>;
  test(): Promise<{ ok: boolean; vmIdPrefix?: string | null; latencyMs?: number; error?: string | null }>;
  quota?(): Promise<{ ok: boolean; quota?: MuseQuotaSnapshot | null; error?: string | null }>;
  runTurn(
    req: {
      threadId?: string | null;
      title?: string | null;
      prompt: string;
      attachments?: MuseInboundAttachment[];
      signal: AbortSignal;
    },
    cb: MuseTurnTransportCallbacks,
  ): Promise<{ threadId: string | null; text: string }>;
  close(): void;
}

type WorkerEvent = {
  widget?: unknown;
  type?: string;
  reqId?: string;
  threadId?: string | null;
  text?: string;
  delta?: string;
  ok?: boolean;
  connected?: boolean;
  cleaned?: boolean;
  deferred?: boolean;
  vmIdPrefix?: string | null;
  latencyMs?: number;
  error?: string | null;
  quota?: MuseQuotaSnapshot | null;
  tempPath?: string;
  filename?: string;
  mime?: string | null;
  kind?: string | null;
  label?: string | null;
  bytes?: number;
};

export class PythonMuseWorkerTransport implements MuseTransport {
  private readonly pythonBin: string;
  private readonly scriptPath: string;
  private readonly authFile: string;
  private readonly cancelAckTimeoutMs: number;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private connected = false;
  private readyPromise: Promise<void> | null = null;
  private pendingTest: ((res: { ok: boolean; vmIdPrefix?: string | null; latencyMs?: number; error?: string | null }) => void) | null = null;
  private pendingReload: (() => void) | null = null;
  private pendingQuotas = new Map<
    string,
    (res: { ok: boolean; quota?: MuseQuotaSnapshot | null; error?: string | null }) => void
  >();
  private activeTurn: {
    reqId: string;
    cb: MuseTurnTransportCallbacks;
    resolve: (res: { threadId: string | null; text: string }) => void;
    reject: (err: Error) => void;
    lastThreadId: string | null;
    cancelling: boolean;
    onCancelAck?: (cleaned: boolean) => void;
  } | null = null;

  constructor(opts: {
    pythonBin?: string;
    scriptPath?: string;
    authFile: string;
    cancelAckTimeoutMs?: number;
  }) {
    this.pythonBin = opts.pythonBin?.trim() || process.env.STUDIO_MUSE_PYTHON?.trim() || DEFAULT_PYTHON_BIN;
    this.scriptPath = opts.scriptPath || WORKER_SCRIPT_PATH;
    this.authFile = opts.authFile;
    this.cancelAckTimeoutMs = opts.cancelAckTimeoutMs ?? DEFAULT_CANCEL_ACK_TIMEOUT_MS;
  }

  isConnected(): boolean {
    return this.connected && this.proc !== null;
  }

  private ensureProc(): Promise<void> {
    if (this.proc && this.readyPromise) return this.readyPromise;
    if (!fs.existsSync(this.pythonBin)) {
      return Promise.reject(new Error(`Muse Python venv không tồn tại tại ${this.pythonBin}`));
    }
    if (!fs.existsSync(this.scriptPath)) {
      return Promise.reject(new Error(`Muse worker script không tồn tại tại ${this.scriptPath}`));
    }

    const child = spawn(this.pythonBin, ["-u", this.scriptPath], {
      env: { ...process.env, MUSE_AUTH_FILE: this.authFile, PYTHONUNBUFFERED: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = child;
    this.connected = false;

    const rl = readline.createInterface({ input: child.stdout });
    this.rl = rl;

    let readyResolve: (() => void) | null = null;
    let readyReject: ((err: Error) => void) | null = null;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      readyResolve = resolve;
      readyReject = reject;
    });
    const readyTimer = setTimeout(() => {
      readyReject?.(new Error("Muse worker ready timed out."));
    }, 15_000);
    readyTimer.unref?.();

    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev: WorkerEvent;
      try {
        ev = JSON.parse(trimmed) as WorkerEvent;
      } catch {
        return;
      }
      if (ev.type === "ready") {
        clearTimeout(readyTimer);
        readyResolve?.();
        return;
      }
      if (ev.type === "pong") {
        this.connected = Boolean(ev.connected);
        return;
      }
      if (ev.type === "reloaded") {
        if (!ev.deferred) this.connected = false;
        const fn = this.pendingReload;
        this.pendingReload = null;
        fn?.();
        return;
      }
      if (ev.type === "test_result") {
        if (!this.activeTurn) this.connected = Boolean(ev.ok);
        const fn = this.pendingTest;
        this.pendingTest = null;
        fn?.({
          ok: Boolean(ev.ok),
          vmIdPrefix: ev.vmIdPrefix ?? null,
          latencyMs: ev.latencyMs,
          error: ev.error ?? null,
        });
        return;
      }
      if (ev.type === "quota_result") {
        const key = ev.reqId && this.pendingQuotas.has(ev.reqId)
          ? ev.reqId
          : this.pendingQuotas.keys().next().value;
        if (key) {
          const fn = this.pendingQuotas.get(key);
          this.pendingQuotas.delete(key);
          fn?.({
            ok: Boolean(ev.ok),
            quota: ev.quota ?? null,
            error: ev.error ?? null,
          });
        }
        return;
      }
      const turn = this.activeTurn;
      if (!turn || (ev.reqId && ev.reqId !== turn.reqId)) return;
      if (ev.type === "cancelled") {
        turn.onCancelAck?.(ev.cleaned !== false);
        return;
      }
      if (turn.cancelling) return;
      if (ev.type === "thread" && typeof ev.threadId === "string" && ev.threadId) {
        this.connected = true;
        turn.lastThreadId = ev.threadId;
        turn.cb.onThread?.(ev.threadId);
      } else if (ev.type === "status" && typeof ev.text === "string") {
        turn.cb.onStatus?.(ev.text);
      } else if (ev.type === "delta" && typeof ev.delta === "string") {
        this.connected = true;
        turn.cb.onDelta?.(ev.delta);
      } else if (ev.type === "widget" && ev.widget && typeof ev.widget === "object") {
        turn.cb.onWidget?.(ev.widget as TurnWidget);
      } else if (ev.type === "media" && typeof ev.tempPath === "string") {
        turn.cb.onMedia?.({
          tempPath: ev.tempPath,
          filename: typeof ev.filename === "string" && ev.filename ? ev.filename : "attachment",
          mime: typeof ev.mime === "string" ? ev.mime : null,
          kind: typeof ev.kind === "string" ? ev.kind : null,
          label: typeof ev.label === "string" ? ev.label : null,
          bytes: typeof ev.bytes === "number" ? ev.bytes : undefined,
        });
      } else if (ev.type === "done") {
        this.connected = true;
        this.activeTurn = null;
        turn.resolve({
          threadId: typeof ev.threadId === "string" ? ev.threadId : turn.lastThreadId,
          text: typeof ev.text === "string" ? ev.text : "",
        });
      } else if (ev.type === "error") {
        this.activeTurn = null;
        turn.reject(new Error(ev.error || "Muse worker error"));
      }
    });

    child.stderr.on("data", () => {
      // Suppress raw Python stderr to avoid accidental token/URL leakage
    });

    const onExit = () => {
      clearTimeout(readyTimer);
      if (this.proc === child) {
        this.proc = null;
        this.rl?.close();
        this.rl = null;
        this.readyPromise = null;
        this.connected = false;
      }
      readyReject?.(new Error("Muse worker exited unexpectedly."));
      if (this.pendingTest) {
        const fn = this.pendingTest;
        this.pendingTest = null;
        fn({ ok: false, error: "Muse worker exited unexpectedly." });
      }
      if (this.pendingReload) {
        const fn = this.pendingReload;
        this.pendingReload = null;
        fn();
      }
      if (this.pendingQuotas.size > 0) {
        const fns = [...this.pendingQuotas.values()];
        this.pendingQuotas.clear();
        for (const fn of fns) fn({ ok: false, quota: null, error: "Muse worker exited unexpectedly." });
      }
      if (this.activeTurn) {
        const t = this.activeTurn;
        this.activeTurn = null;
        t.reject(new Error("Muse worker exited unexpectedly."));
      }
    };
    child.on("exit", onExit);
    child.on("error", onExit);

    return this.readyPromise;
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.proc?.stdin.writable) throw new Error("Muse worker stdin is closed.");
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  async reload(): Promise<void> {
    if (!this.proc) {
      this.connected = false;
      return;
    }
    await this.ensureProc();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingReload === done) this.pendingReload = null;
        resolve();
      }, 5_000);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.pendingReload = done;
      try {
        this.send({ cmd: "reload" });
      } catch {
        done();
      }
    });
  }

  async test(): Promise<{ ok: boolean; vmIdPrefix?: string | null; latencyMs?: number; error?: string | null }> {
    if (this.pendingTest) {
      return { ok: false, error: "Đang kiểm tra kết nối Muse..." };
    }
    await this.ensureProc();
    if (this.pendingTest) {
      return { ok: false, error: "Đang kiểm tra kết nối Muse..." };
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingTest === done) this.pendingTest = null;
        resolve({ ok: false, error: "Muse connection test timed out." });
      }, 35_000);
      const done = (res: { ok: boolean; vmIdPrefix?: string | null; latencyMs?: number; error?: string | null }) => {
        clearTimeout(timer);
        resolve(res);
      };
      this.pendingTest = done;
      try {
        this.send({ cmd: "test" });
      } catch (err) {
        done({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  async quota(): Promise<{ ok: boolean; quota?: MuseQuotaSnapshot | null; error?: string | null }> {
    await this.ensureProc();
    const reqId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingQuotas.has(reqId)) {
          this.pendingQuotas.delete(reqId);
          resolve({ ok: false, quota: null, error: "Kiểm tra hạn mức Muse quá thời gian." });
        }
      }, QUOTA_TIMEOUT_MS);
      timer.unref?.();
      const done = (res: { ok: boolean; quota?: MuseQuotaSnapshot | null; error?: string | null }) => {
        clearTimeout(timer);
        resolve(res);
      };
      this.pendingQuotas.set(reqId, done);
      try {
        this.send({ cmd: "quota", reqId });
      } catch (err) {
        this.pendingQuotas.delete(reqId);
        done({ ok: false, quota: null, error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  async runTurn(
    req: {
      threadId?: string | null;
      title?: string | null;
      prompt: string;
      attachments?: MuseInboundAttachment[];
      signal: AbortSignal;
    },
    cb: MuseTurnTransportCallbacks,
  ): Promise<{ threadId: string | null; text: string }> {
    req.signal.throwIfAborted();
    await this.ensureProc();
    if (this.activeTurn) throw new Error("Muse worker is already running a turn.");

    const reqId = randomUUID();
    return new Promise((resolve, reject) => {
      let settled = false;
      let cancelTimer: ReturnType<typeof setTimeout> | null = null;
      const clearCancelTimer = () => {
        if (cancelTimer) {
          clearTimeout(cancelTimer);
          cancelTimer = null;
        }
      };
      const cleanup = () => {
        req.signal.removeEventListener("abort", onAbort);
        clearCancelTimer();
      };
      const turnState: NonNullable<PythonMuseWorkerTransport["activeTurn"]> = {
        reqId,
        cb,
        lastThreadId: req.threadId ?? null,
        cancelling: false,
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
      };
      const onAbort = () => {
        if (settled || turnState.cancelling) return;
        turnState.cancelling = true;
        req.signal.removeEventListener("abort", onAbort);
        const finishCancel = (cleaned: boolean) => {
          if (settled) return;
          settled = true;
          cleanup();
          if (!cleaned) {
            this.close();
          } else if (this.activeTurn?.reqId === reqId) {
            this.activeTurn = null;
          }
          reject(new Error("Muse hết hạn hoặc bị dừng."));
        };
        turnState.onCancelAck = finishCancel;
        cancelTimer = setTimeout(() => finishCancel(false), this.cancelAckTimeoutMs);
        cancelTimer.unref?.();
        try {
          this.send({ cmd: "cancel", reqId });
        } catch {
          finishCancel(false);
        }
      };
      this.activeTurn = turnState;
      req.signal.addEventListener("abort", onAbort, { once: true });
      if (req.signal.aborted) {
        onAbort();
        return;
      }
      try {
        const turnPayload: Record<string, unknown> = {
          cmd: "turn",
          reqId,
          threadId: req.threadId ?? null,
          title: req.title ?? null,
          prompt: req.prompt,
        };
        if (req.attachments && req.attachments.length > 0) {
          turnPayload.attachments = req.attachments;
        }
        this.send(turnPayload);
      } catch (err) {
        if (this.activeTurn?.reqId === reqId) this.activeTurn = null;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    const child = this.proc;
    this.proc = null;
    try {
      child?.stdin.write('{"cmd":"close"}\n');
    } catch {
      // ignore
    }
    try {
      child?.kill();
    } catch {
      // ignore
    }
    this.rl?.close();
    this.rl = null;
    this.readyPromise = null;
    this.connected = false;
    if (this.pendingTest) {
      const fn = this.pendingTest;
      this.pendingTest = null;
      fn({ ok: false, error: "Muse worker closed." });
    }
    if (this.pendingReload) {
      const fn = this.pendingReload;
      this.pendingReload = null;
      fn();
    }
    if (this.pendingQuotas.size > 0) {
      const fns = [...this.pendingQuotas.values()];
      this.pendingQuotas.clear();
      for (const fn of fns) fn({ ok: false, quota: null, error: "Muse worker closed." });
    }
    if (this.activeTurn) {
      const t = this.activeTurn;
      this.activeTurn = null;
      t.reject(new Error("Muse worker closed."));
    }
  }
}

export interface MuseSubagentBridge {
  listValidModels(opts?: {
    provider?: string;
    refresh?: boolean;
    parentSessionId?: string;
    excludeMuse?: boolean;
  }): Promise<unknown>;
  spawnSubagent(
    ctx: {
      sessionId: string;
      turnId: string;
      permissionMode: PermissionMode;
      allowElevatedFromMusePlanner?: boolean;
    },
    args: {
      role: string;
      prompt: string;
      title?: string;
      adapterId?: string;
      model?: string;
      thinkingLevel?: string;
      accountId?: string;
      permissionMode?: PermissionMode;
    },
  ): Promise<unknown>;
  sendToSubagent(
    ctx: {
      sessionId: string;
      permissionMode: PermissionMode;
      allowElevatedFromMusePlanner?: boolean;
    },
    args: {
      subagentId: string;
      message: string;
      mode?: "queue" | "graceful" | "force";
    },
  ): Promise<unknown>;
  listSubagents(parentSessionId: string, opts?: { includeClosed?: boolean }): unknown;
  readSubagent(
    ctx: { sessionId: string },
    args: {
      subagentId: string;
      turnSeq?: number;
      includeTools?: boolean;
      includePrompt?: boolean;
      maxChars?: number;
      offset?: number;
    },
  ): unknown;
  stopSubagent(ctx: { sessionId: string }, subagentId: string): Promise<unknown>;
  closeSubagent(ctx: { sessionId: string }, subagentId: string): Promise<unknown>;
}

export interface MuseServiceOptions {
  sf?: Pick<SfClient, "fsRequest"> & Partial<Pick<SfClient, "exec" | "getNode">>;
  configDir?: string;
  token?: string;
  authConfig?: Partial<MuseAuthConfig>;
  transport?: MuseTransport;
  allowedHostSet?: ReadonlySet<string>;
  redactContext?: RedactContext;
  loggerBus?: LoggerBus;
  attachmentsDirResolver?: (sessionId: string) => string;
  subagentManager?: MuseSubagentBridge;
}

const INLINE_MEDIA_EXTS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".mp4",
  ".webm",
  ".mov",
  ".m4v",
  ".mp3",
  ".wav",
  ".ogg",
  ".m4a",
]);

function detectImageExt(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return ".png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return ".jpg";
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return ".webp";
  }
  if (buf.length >= 6) {
    const hdr = buf.subarray(0, 6).toString("ascii");
    if (hdr === "GIF87a" || hdr === "GIF89a") return ".gif";
  }
  return null;
}

function extFromMime(mime?: string | null): string | null {
  const clean = mime?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!clean) return null;
  const map: Record<string, string> = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "video/mp4": ".mp4",
    "video/webm": ".webm",
    "video/quicktime": ".mov",
    "audio/mpeg": ".mp3",
    "audio/wav": ".wav",
    "audio/ogg": ".ogg",
    "audio/mp4": ".m4a",
    "application/pdf": ".pdf",
    "application/json": ".json",
    "text/plain": ".txt",
    "text/csv": ".csv",
    "text/html": ".html",
    "application/zip": ".zip",
  };
  return map[clean] ?? null;
}

function inferInboundMime(filename: string, rawMime?: string | null, buf?: Buffer): string {
  if (buf) {
    const imgExt = detectImageExt(buf);
    if (imgExt === ".png") return "image/png";
    if (imgExt === ".jpg") return "image/jpeg";
    if (imgExt === ".webp") return "image/webp";
    if (imgExt === ".gif") return "image/gif";
  }
  const clean = rawMime?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (clean && clean !== "application/octet-stream") {
    return clean === "image/jpg" ? "image/jpeg" : clean;
  }
  const ext = path.extname(filename).toLowerCase();
  const byExt: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".json": "application/json",
    ".csv": "text/csv",
    ".tsv": "text/tab-separated-values",
    ".html": "text/html",
    ".htm": "text/html",
    ".xml": "application/xml",
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".log": "text/plain",
    ".yaml": "application/x-yaml",
    ".yml": "application/x-yaml",
    ".toml": "application/toml",
    ".ts": "text/plain",
    ".tsx": "text/plain",
    ".js": "text/plain",
    ".jsx": "text/plain",
    ".mjs": "text/plain",
    ".cjs": "text/plain",
    ".py": "text/plain",
    ".go": "text/plain",
    ".rs": "text/plain",
    ".java": "text/plain",
    ".sh": "text/plain",
    ".sql": "text/plain",
    ".css": "text/css",
    ".zip": "application/zip",
    ".gz": "application/gzip",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".ppt": "application/vnd.ms-powerpoint",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  };
  return byExt[ext] ?? "application/octet-stream";
}

function isTextAttachmentForMuse(mimeType: string, buf: Buffer): boolean {
  const clean = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    (clean.startsWith("image/") && clean !== "image/svg+xml") ||
    clean.startsWith("video/") ||
    clean.startsWith("audio/") ||
    clean === "application/pdf" ||
    clean === "application/zip" ||
    clean === "application/gzip"
  ) {
    return false;
  }
  return !isLikelyBinaryBuffer(buf);
}

function sanitizeInboundStageName(filename: string): string {
  const base = path.basename(filename.replace(/\\/g, "/")).trim();
  return base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 80) || "file";
}

export interface MuseRunInput {
  sessionId: string;
  turnId: string;
  prompt: string;
  attachedContext?: AttachedContext[];
  base: string;
  projectName?: string;
  externalSessionId?: string;
  node: string;
  sf: Pick<SfClient, "fsRequest"> & Partial<Pick<SfClient, "exec" | "getNode">>;
  emit: (e: StudioEvent) => void;
  signal: AbortSignal;
  writable: boolean;
  isSubagent?: boolean;
  redactPromptInsteadOfThrow?: boolean;
  onSlotAcquired?: () => void;
}

type ApprovalKind = "edit" | "write" | "mkdir" | "delete" | "subagent";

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

interface ReadRecord {
  revision: string;
  sha256: string;
  redacted: boolean;
}

interface MuseLease {
  sessionId: string;
  turnId: string;
  leaseToken: string;
  nodeId: string;
  projectPath: string;
  projectName: string;
  writable: boolean;
  isSubagent: boolean;
  sf: Pick<SfClient, "fsRequest"> & Partial<Pick<SfClient, "exec" | "getNode">>;
  emit: (e: StudioEvent) => void;
  controller: AbortController;
  signal: AbortSignal;
  expiresAt: number;
  inFlightMcpCalls: number;
  readFilesByPath: Map<string, ReadRecord>;
  readFilesByRev: Map<string, { path: string; sha256: string }>;
}

const EMAIL_LIKE_RE = /[^\s@]+@[^\s@]+\.[^\s@]+/;

function sanitizeSubagentModelOption(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof m.id === "string") out.id = m.id;
  if (typeof m.label === "string") out.label = m.label;
  if (Array.isArray(m.thinkingLevels)) out.thinkingLevels = m.thinkingLevels;
  if (typeof m.defaultThinkingLevel === "string") out.defaultThinkingLevel = m.defaultThinkingLevel;
  if (m.pinned === true) out.pinned = true;
  if (typeof m.description === "string" && !EMAIL_LIKE_RE.test(m.description)) {
    out.description = m.description;
  }
  return out;
}

function sanitizeSubagentAccountForMuse(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const a = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof a.id === "string") out.id = a.id;
  if (typeof a.label === "string" && a.label.trim() && !EMAIL_LIKE_RE.test(a.label)) {
    out.label = a.label;
  }
  if (typeof a.providerId === "string") out.providerId = a.providerId;
  if (typeof a.isDefault === "boolean") out.isDefault = a.isDefault;
  if (typeof a.authenticated === "boolean") out.authenticated = a.authenticated;
  if (typeof a.defaultModel === "string") out.defaultModel = a.defaultModel;
  if (Array.isArray(a.models)) {
    const models = a.models.map(sanitizeSubagentModelOption).filter(Boolean);
    if (models.length > 0) out.models = models;
  }
  return out;
}

function sanitizeSubagentModelsForMuse(raw: unknown): unknown[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p): p is Record<string, unknown> => Boolean(p && typeof p === "object" && !Array.isArray(p)))
    .map((p) => {
      const out: Record<string, unknown> = {};
      if (typeof p.adapterId === "string") out.adapterId = p.adapterId;
      if (typeof p.label === "string") out.label = p.label;
      if (typeof p.available === "boolean") out.available = p.available;
      if (typeof p.defaultModel === "string") out.defaultModel = p.defaultModel;
      if (p.pinnedModel && typeof p.pinnedModel === "object" && !Array.isArray(p.pinnedModel)) {
        const pm = p.pinnedModel as Record<string, unknown>;
        if (typeof pm.model === "string" && pm.model.trim()) {
          const cleanPinned: Record<string, unknown> = { model: pm.model.trim() };
          if (typeof pm.accountId === "string" && pm.accountId.trim()) {
            cleanPinned.accountId = pm.accountId.trim();
          }
          out.pinnedModel = cleanPinned;
        }
      }
      if (Array.isArray(p.accounts)) {
        const accounts = p.accounts.map(sanitizeSubagentAccountForMuse).filter(Boolean);
        if (accounts.length > 0) out.accounts = accounts;
      }
      if (Array.isArray(p.models)) {
        out.models = p.models.map(sanitizeSubagentModelOption).filter(Boolean);
      }
      return out;
    });
}

function safeWriteJson0600(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data)}\n`, { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
}

function safeWriteText0600(filePath: string, text: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  fs.writeFileSync(tmpPath, text, { mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
}

export class MuseService {
  private readonly configDir?: string;
  private readonly sfFallback?: MuseServiceOptions["sf"];
  private readonly allowedHostSet?: ReadonlySet<string>;
  private readonly redactContext?: RedactContext;
  private readonly loggerBus?: LoggerBus;
  private readonly attachmentsDirResolver: (sessionId: string) => string;
  private readonly transport: MuseTransport;
  private subagentManager: MuseSubagentBridge | null = null;
  private token: string;
  private authConfig: MuseAuthConfig;
  private occupied = false;
  private readonly slotSemaphore = new ConcurrencySemaphore(1);
  private activeLease: MuseLease | null = null;
  private approvalQueue: Array<{ sessionId: string; item: ApprovalItem }> = [];
  private quotaCache: { data: MuseQuotaSnapshot; expiresAt: number } | null = null;
  private quotaInFlight: Promise<{
    ok: boolean;
    quota: MuseQuotaSnapshot | null;
    cached: boolean;
    error: string | null;
  }> | null = null;

  constructor(opts: MuseServiceOptions = {}) {
    this.sfFallback = opts.sf;
    this.configDir = opts.configDir;
    this.allowedHostSet = opts.allowedHostSet;
    this.redactContext = opts.redactContext;
    this.loggerBus = opts.loggerBus;
    this.attachmentsDirResolver = opts.attachmentsDirResolver ?? ensureAttachmentsDir;
    this.subagentManager = opts.subagentManager ?? null;
    this.token = opts.token?.trim() || this.loadOrCreateToken();
    this.authConfig = this.loadAuthConfig(opts.authConfig);
    this.transport =
      opts.transport ??
      new PythonMuseWorkerTransport({
        authFile: this.getAuthFilePath() ?? path.join("/var/lib/token-studio", MUSE_AUTH_FILE),
      });
  }

  setSubagentManager(manager: MuseSubagentBridge | null): void {
    this.subagentManager = manager;
  }

  private getTokenFilePath(): string | null {
    return this.configDir ? path.join(this.configDir, MUSE_TOKEN_FILE) : null;
  }

  private getAuthFilePath(): string | null {
    return this.configDir ? path.join(this.configDir, MUSE_AUTH_FILE) : null;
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
    safeWriteText0600(filePath, `${fresh}\n`);
    return fresh;
  }

  private loadAuthConfig(override?: Partial<MuseAuthConfig>): MuseAuthConfig {
    let loaded: Partial<MuseAuthConfig> = {};
    const filePath = this.getAuthFilePath();
    if (filePath && fs.existsSync(filePath)) {
      try {
        loaded = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<MuseAuthConfig>;
      } catch {
        loaded = {};
      }
    }
    return {
      cookie: (override?.cookie ?? loaded.cookie ?? "").trim(),
      proxyUrl: (override?.proxyUrl ?? loaded.proxyUrl ?? "").trim(),
      nodeId: (override?.nodeId ?? loaded.nodeId ?? "").trim() || crypto.randomBytes(8).toString("hex"),
    };
  }

  private saveAuthConfig(patch: { cookie?: string; proxyUrl?: string }): void {
    const next: MuseAuthConfig = {
      cookie: patch.cookie !== undefined ? patch.cookie.trim() : this.authConfig.cookie,
      proxyUrl: patch.proxyUrl !== undefined ? patch.proxyUrl.trim() : this.authConfig.proxyUrl,
      nodeId: this.authConfig.nodeId || crypto.randomBytes(8).toString("hex"),
    };
    const filePath = this.getAuthFilePath();
    if (filePath) safeWriteJson0600(filePath, next);
    this.authConfig = next;
    if (patch.cookie !== undefined || patch.proxyUrl !== undefined) {
      this.quotaCache = null;
    }
  }

  async getQuota(forceRefresh = false): Promise<{
    ok: boolean;
    quota: MuseQuotaSnapshot | null;
    cached: boolean;
    error: string | null;
  }> {
    if (!this.isConfigured()) {
      return { ok: false, quota: null, cached: false, error: "Chưa cấu hình Cookie Muse." };
    }
    if (!forceRefresh && this.quotaCache && Date.now() < this.quotaCache.expiresAt) {
      return { ok: true, quota: this.quotaCache.data, cached: true, error: null };
    }
    if (!this.transport.quota) {
      return {
        ok: false,
        quota: this.quotaCache?.data ?? null,
        cached: false,
        error: "Muse transport does not support quota lookup.",
      };
    }
    if (!this.quotaInFlight) {
      this.quotaInFlight = this.transport
        .quota()
        .then((res) => {
          if (res.ok && res.quota) {
            this.quotaCache = { data: res.quota, expiresAt: Date.now() + QUOTA_CACHE_TTL_MS };
            return { ok: true, quota: res.quota, cached: false, error: null };
          }
          return {
            ok: false,
            quota: this.quotaCache?.data ?? null,
            cached: false,
            error: this.sanitizeMsg(res.error || "Không lấy được hạn mức Muse."),
          };
        })
        .catch((err) => ({
          ok: false,
          quota: this.quotaCache?.data ?? null,
          cached: false,
          error: this.sanitizeMsg(err instanceof Error ? err.message : String(err)),
        }))
        .finally(() => {
          this.quotaInFlight = null;
        });
    }
    return this.quotaInFlight;
  }

  private isAllowedStagePath(tempPath: string): string | null {
    if (typeof tempPath !== "string" || !tempPath) return null;
    const resolved = path.resolve(tempPath);
    const tmpRoot = path.resolve(os.tmpdir());
    const prefix = path.join(tmpRoot, "muse-media-");
    if (!resolved.startsWith(prefix)) return null;
    const rel = resolved.slice(tmpRoot.length + 1);
    const parts = rel.split(path.sep);
    if (parts.length !== 2 || !parts[0]?.startsWith("muse-media-") || !parts[1]) return null;
    return resolved;
  }

  private cleanupStagedFile(resolvedPath: string): void {
    try {
      fs.unlinkSync(resolvedPath);
    } catch {
      // ignore
    }
    try {
      const parent = path.dirname(resolvedPath);
      if (fs.readdirSync(parent).length === 0) {
        fs.rmdirSync(parent);
      }
    } catch {
      // ignore
    }
  }

  private ingestStagedMedia(sessionId: string, item: MuseMediaItem): string | null {
    const resolvedTemp = this.isAllowedStagePath(item.tempPath);
    if (!resolvedTemp) return null;
    let buf: Buffer | null = null;
    try {
      const stat = fs.lstatSync(resolvedTemp);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_MUSE_MEDIA_BYTES) {
        return null;
      }
      buf = fs.readFileSync(resolvedTemp);
    } catch {
      return null;
    } finally {
      this.cleanupStagedFile(resolvedTemp);
    }
    if (!buf || buf.byteLength <= 0 || buf.byteLength > MAX_MUSE_MEDIA_BYTES) return null;

    const magicExt = detectImageExt(buf);
    const mimeExt = extFromMime(item.mime);
    const rawBase = path.basename(item.filename || "muse-file");
    const cleaned = rawBase.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 70) || "muse-file";
    const curExt = path.extname(cleaned).toLowerCase();
    let finalBase = cleaned;
    if (magicExt && curExt !== magicExt && !(magicExt === ".jpg" && curExt === ".jpeg")) {
      finalBase = `${curExt ? cleaned.slice(0, -curExt.length) : cleaned}${magicExt}`;
    } else if (!curExt && mimeExt) {
      finalBase = `${cleaned}${mimeExt}`;
    }

    const dir = this.attachmentsDirResolver(sessionId);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const storedName = `${crypto.randomBytes(4).toString("hex")}-${finalBase}`;
    fs.writeFileSync(path.join(dir, storedName), buf, { mode: 0o600 });

    const url = `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(storedName)}`;
    const caption =
      (item.label || item.filename || finalBase)
        .replace(/[\r\n\[\]()]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160) || finalBase;
    const finalExt = path.extname(finalBase).toLowerCase();
    const isInline = INLINE_MEDIA_EXTS.has(finalExt) || item.kind === "image" || item.kind === "video" || item.kind === "audio";
    return isInline ? `![${caption}](${url})` : `[${caption}](${url})`;
  }

  rotateToken(): string {
    const fresh = generateMuseToken();
    const filePath = this.getTokenFilePath();
    if (filePath) safeWriteText0600(filePath, `${fresh}\n`);
    this.token = fresh;
    return fresh;
  }

  getActiveEphemeralSecrets(): ExactSecretEntry[] {
    const out: ExactSecretEntry[] = [];
    if (this.token) out.push({ value: this.token, mask: "[REDACTED_MUSE_MCP_TOKEN]" });
    if (this.activeLease?.leaseToken) {
      out.push({ value: this.activeLease.leaseToken, mask: "[REDACTED_MUSE_LEASE]" });
    }
    if (this.authConfig.cookie && this.authConfig.cookie.length >= 8) {
      out.push({ value: this.authConfig.cookie, mask: "[REDACTED_MUSE_COOKIE]" });
      for (const part of this.authConfig.cookie.split(";")) {
        const eq = part.indexOf("=");
        if (eq > 0) {
          const val = part.slice(eq + 1).trim();
          if (val.length >= 8) out.push({ value: val, mask: "[REDACTED_MUSE_COOKIE]" });
        }
      }
    }
    if (this.authConfig.proxyUrl) {
      try {
        const parsed = new URL(this.authConfig.proxyUrl);
        if (parsed.password && parsed.password.length >= 6) {
          out.push({ value: parsed.password, mask: "[REDACTED_PROXY_PASSWORD]" });
          const decoded = decodeURIComponent(parsed.password);
          if (decoded.length >= 6) out.push({ value: decoded, mask: "[REDACTED_PROXY_PASSWORD]" });
        }
      } catch {
        // ignore invalid proxy URL
      }
    }
    return out;
  }

  private sanitizeMsg(raw: string): string {
    return redactMuseText(raw, this.redactContext).text;
  }

  revokeLease(): void {
    const lease = this.activeLease;
    if (lease && !lease.controller.signal.aborted) {
      lease.controller.abort(new Error("Muse lease đã bị thu hồi."));
    }
    this.clearApprovals();
    this.activeLease = null;
  }

  private clearApprovals(sessionId?: string): void {
    const keep: typeof this.approvalQueue = [];
    for (const entry of this.approvalQueue) {
      if (!sessionId || entry.sessionId === sessionId) {
        entry.item.cleanup();
        entry.item.resolve(false);
      } else {
        keep.push(entry);
      }
    }
    this.approvalQueue = keep;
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
      return jsonNoStore(c, {
        endpointUrl: this.resolveEndpointUrl(c),
        tokenFingerprint: fingerprintToken(this.token),
        toolNames: this.subagentManager
          ? [...MUSE_READ_ONLY_TOOL_NAMES, ...MUSE_SUBAGENT_TOOL_NAMES]
          : [...MUSE_READ_ONLY_TOOL_NAMES],
        authConfigured: Boolean(this.authConfig.cookie),
        proxyConfigured: Boolean(this.authConfig.proxyUrl),
        proxyHost: parseProxyHost(this.authConfig.proxyUrl),
        workerConnected: this.transport.isConnected(),
        quota: this.quotaCache?.data ?? null,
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

    app.get("/api/muse/quota", async (c) => {
      const refresh = c.req.query("refresh");
      const force = refresh === "1" || refresh === "true";
      const res = await this.getQuota(force);
      return jsonNoStore(c, res);
    });

    app.post("/api/muse/token/reveal", (c) => {
      return jsonNoStore(c, { token: this.token, tokenFingerprint: fingerprintToken(this.token) });
    });

    app.post("/api/muse/token/rotate", (c) => {
      const token = this.rotateToken();
      return jsonNoStore(c, { token, tokenFingerprint: fingerprintToken(token) });
    });

    app.post("/api/muse/config", async (c) => {
      const body = (await c.req.json().catch(() => null)) as { cookie?: unknown; proxyUrl?: unknown } | null;
      if (!body || typeof body !== "object") {
        return jsonNoStore(c, { error: "Invalid JSON body" }, 400);
      }
      const patch: { cookie?: string; proxyUrl?: string } = {};
      if (typeof body.cookie === "string" && body.cookie.trim()) {
        patch.cookie = body.cookie.trim();
      }
      if (typeof body.proxyUrl === "string") {
        const trimmed = body.proxyUrl.trim();
        if (trimmed) {
          try {
            const parsed = new URL(trimmed);
            if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol)) {
              return jsonNoStore(c, { error: "Proxy URL phải dùng http://, https://, socks5:// hoặc socks5h://" }, 400);
            }
          } catch {
            return jsonNoStore(c, { error: "Proxy URL không hợp lệ." }, 400);
          }
        }
        patch.proxyUrl = trimmed;
      }
      this.saveAuthConfig(patch);
      await this.transport.reload();
      return jsonNoStore(c, {
        ok: true,
        authConfigured: Boolean(this.authConfig.cookie),
        proxyConfigured: Boolean(this.authConfig.proxyUrl),
        proxyHost: parseProxyHost(this.authConfig.proxyUrl),
      });
    });

    app.post("/api/muse/test", async (c) => {
      const res = await this.transport.test();
      return jsonNoStore(c, {
        ok: res.ok,
        vmIdPrefix: res.vmIdPrefix ?? null,
        latencyMs: res.latencyMs,
        error: res.error ? this.sanitizeMsg(res.error) : null,
      });
    });

    app.post("/api/muse/lease/revoke", (c) => {
      this.revokeLease();
      return jsonNoStore(c, { ok: true });
    });

    app.get("/api/muse/:session/approvals", (c) => {
      const session = c.req.param("session");
      const first = this.approvalQueue.find((e) => e.sessionId === session)?.item ?? null;
      const mcpBusy = Boolean(
        this.activeLease &&
          this.activeLease.sessionId === session &&
          this.activeLease.inFlightMcpCalls > 0,
      );
      return jsonNoStore(c, {
        approval: first
          ? {
              id: first.id,
              kind: first.kind,
              path: first.path,
              ...(first.before !== undefined ? { before: first.before } : {}),
              text: first.text,
              summary: first.summary,
            }
          : null,
        mcpBusy,
      });
    });

    app.post("/api/muse/:session/approvals/:id", async (c) => {
      const session = c.req.param("session");
      const id = c.req.param("id");
      const body = (await c.req.json().catch(() => null)) as { approved?: unknown } | null;
      if (!body || typeof body.approved !== "boolean") {
        return jsonNoStore(c, { error: "approved boolean required" }, 400);
      }
      const idx = this.approvalQueue.findIndex((e) => e.sessionId === session && e.item.id === id);
      if (idx === -1) return jsonNoStore(c, { error: "Approval not found or expired" }, 409);
      const [entry] = this.approvalQueue.splice(idx, 1);
      entry!.item.cleanup();
      entry!.item.resolve(body.approved);
      return jsonNoStore(c, { ok: true });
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
      const cleanup = () => combined.removeEventListener("abort", onAbort);
      combined.addEventListener("abort", onAbort, { once: true });
      this.approvalQueue.push({
        sessionId: lease.sessionId,
        item: { id, ...req, resolve: done, cleanup },
      });
    });
  }

  private async waitForDrain(lease: MuseLease): Promise<void> {
    const deadline = Date.now() + DRAIN_TIMEOUT_MS;
    while (
      Date.now() < deadline &&
      !lease.signal.aborted &&
      (lease.inFlightMcpCalls > 0 || this.approvalQueue.some((e) => e.sessionId === lease.sessionId))
    ) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  isConfigured(): boolean {
    return Boolean(this.authConfig.cookie);
  }

  isBusy(): boolean {
    return this.occupied || this.slotSemaphore.stats().active > 0;
  }

  slotStats() {
    return this.slotSemaphore.stats();
  }

  private async prepareInboundAttachments(params: {
    sessionId: string;
    turnId: string;
    nodeId: string;
    projectPath: string;
    attachedContext?: AttachedContext[];
    sf: Pick<SfClient, "fsRequest"> & Partial<Pick<SfClient, "exec" | "getNode">>;
    signal: AbortSignal;
  }): Promise<{ attachments: MuseInboundAttachment[]; cleanup: () => void }> {
    const items = params.attachedContext ?? [];
    if (items.length === 0) {
      return { attachments: [], cleanup: () => {} };
    }
    if (items.length > MAX_MUSE_INBOUND_ATTACHMENTS) {
      throw new Error(`Muse hỗ trợ tối đa ${MAX_MUSE_INBOUND_ATTACHMENTS} tệp đính kèm mỗi lượt.`);
    }

    let stageDir: string | null = null;
    const ensureStageDir = () => {
      if (!stageDir) {
        const prefix = `${MUSE_INBOUND_STAGE_PREFIX}${params.turnId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8)}-`;
        stageDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        fs.chmodSync(stageDir, 0o700);
      }
      return stageDir;
    };
    const cleanup = () => {
      if (stageDir) {
        try {
          fs.rmSync(stageDir, { recursive: true, force: true });
        } catch {
          // best-effort cleanup
        }
        stageDir = null;
      }
    };

    const writeStagedFile = (idx: number, displayName: string, data: Buffer): string => {
      const dir = ensureStageDir();
      const target = path.join(dir, `${idx}_${sanitizeInboundStageName(displayName)}`);
      fs.writeFileSync(target, data, { mode: 0o600 });
      fs.chmodSync(target, 0o600);
      return target;
    };

    try {
      const prepared: MuseInboundAttachment[] = [];
      let realAttachDir: string | null = null;

      for (let idx = 0; idx < items.length; idx += 1) {
        params.signal.throwIfAborted();
        const ctx = items[idx]!;
        if (!ctx.path || typeof ctx.path !== "string") {
          throw new Error(`Tệp đính kèm thứ ${idx + 1} thiếu đường dẫn.`);
        }

        if (ctx.kind === "upload") {
          if (realAttachDir === null) {
            const rawAttachDir = this.attachmentsDirResolver(params.sessionId);
            if (!fs.existsSync(rawAttachDir)) {
              throw new Error("Không tìm thấy thư mục tệp đính kèm của phiên chat.");
            }
            realAttachDir = fs.realpathSync(rawAttachDir);
          }

          let lst: fs.Stats;
          try {
            lst = fs.lstatSync(ctx.path);
          } catch {
            throw new Error(`Không tìm thấy tệp đính kèm: ${ctx.name || path.basename(ctx.path)}`);
          }
          if (lst.isSymbolicLink() || !lst.isFile()) {
            throw new Error(`Từ chối tệp đính kèm không hợp lệ (symlink hoặc không phải file): ${ctx.name || path.basename(ctx.path)}`);
          }
          const realPath = fs.realpathSync(ctx.path);
          if (!isInsideRoot(realAttachDir, realPath) || path.dirname(realPath) !== realAttachDir) {
            throw new Error(`Từ chối tệp đính kèm ngoài thư mục phiên chat: ${ctx.name || path.basename(ctx.path)}`);
          }

          const displayName = path.basename((ctx.name || path.basename(realPath)).replace(/\\/g, "/")).trim() || "attachment";
          if (isBlockedMusePath(displayName)) {
            throw new Error(`Muse không được phép gửi tệp nhạy cảm: ${displayName}`);
          }
          if (lst.size <= 0 || lst.size > MAX_MUSE_INBOUND_ATTACHMENT_BYTES) {
            throw new Error(
              `Kích thước tệp không hợp lệ (${displayName}): ${lst.size} bytes (tối đa ${MAX_MUSE_INBOUND_ATTACHMENT_BYTES} bytes).`,
            );
          }

          const buf = fs.readFileSync(realPath);
          const mimeType = inferInboundMime(displayName, ctx.mimeType, buf);
          if (isTextAttachmentForMuse(mimeType, buf)) {
            const text = buf.toString("utf8");
            const redacted = redactMuseText(text, this.redactContext);
            if (redacted.redactedCount > 0) {
              const redactedBuf = Buffer.from(redacted.text, "utf8");
              if (redactedBuf.byteLength > MAX_MUSE_INBOUND_ATTACHMENT_BYTES) {
                throw new Error(`Tệp sau khi lọc secret vượt giới hạn: ${displayName}`);
              }
              const stagedPath = writeStagedFile(idx, displayName, redactedBuf);
              prepared.push({ path: stagedPath, filename: displayName, mimeType, size: redactedBuf.byteLength });
            } else {
              prepared.push({ path: realPath, filename: displayName, mimeType, size: buf.byteLength });
            }
          } else {
            prepared.push({ path: realPath, filename: displayName, mimeType, size: buf.byteLength });
          }
          continue;
        }

        // Workspace file attachment
        const scoped = resolveNodeScopedPath(params.projectPath, ctx.path, false);
        if (!scoped.ok || !scoped.displayPath) {
          throw new Error(`Từ chối đường dẫn tệp workspace không hợp lệ: ${ctx.path}`);
        }
        if (isBlockedMusePath(scoped.displayPath) || isBlockedMuseNodePath(scoped.nodePath)) {
          throw new Error(`Muse không được phép truy cập tệp nhạy cảm: ${scoped.displayPath}`);
        }

        const displayName =
          path.basename((ctx.name || scoped.displayPath).replace(/\\/g, "/")).trim() ||
          path.posix.basename(scoped.displayPath);
        if (isBlockedMusePath(displayName)) {
          throw new Error(`Muse không được phép gửi tệp nhạy cảm: ${displayName}`);
        }

        if (typeof ctx.selection === "string" && ctx.selection.length > 0) {
          const redacted = redactMuseText(ctx.selection, this.redactContext);
          const buf = Buffer.from(redacted.text, "utf8");
          if (buf.byteLength <= 0 || buf.byteLength > MAX_MUSE_INBOUND_ATTACHMENT_BYTES) {
            throw new Error(`Kích thước tệp workspace không hợp lệ: ${displayName}`);
          }
          const mimeType = inferInboundMime(displayName, ctx.mimeType, buf);
          const stagedPath = writeStagedFile(idx, displayName, buf);
          prepared.push({ path: stagedPath, filename: displayName, mimeType, size: buf.byteLength });
          continue;
        }

        const res = await params.sf.fsRequest(
          params.nodeId,
          { op: "read", path: scoped.nodePath },
          FS_TIMEOUT_MS,
          params.signal,
        );
        if (!res.ok) {
          throw new Error(`Không đọc được tệp workspace (${displayName}): ${res.error || "read failed"}`);
        }
        let buf: Buffer = Buffer.from(res.content_b64 ?? "", "base64");
        if (buf.byteLength <= 0 || buf.byteLength > MAX_MUSE_INBOUND_ATTACHMENT_BYTES) {
          throw new Error(
            `Kích thước tệp workspace không hợp lệ (${displayName}): ${buf.byteLength} bytes (tối đa ${MAX_MUSE_INBOUND_ATTACHMENT_BYTES} bytes).`,
          );
        }
        const mimeType = inferInboundMime(displayName, ctx.mimeType, buf);
        if (isTextAttachmentForMuse(mimeType, buf)) {
          let text = buf.toString("utf8");
          if (ctx.startLine && ctx.endLine) {
            text = text.split("\n").slice(ctx.startLine - 1, ctx.endLine).join("\n");
          }
          const redacted = redactMuseText(text, this.redactContext);
          buf = Buffer.from(redacted.text, "utf8");
          if (buf.byteLength <= 0 || buf.byteLength > MAX_MUSE_INBOUND_ATTACHMENT_BYTES) {
            throw new Error(`Kích thước tệp workspace sau lọc secret không hợp lệ: ${displayName}`);
          }
        }
        const stagedPath = writeStagedFile(idx, displayName, buf);
        prepared.push({ path: stagedPath, filename: displayName, mimeType, size: buf.byteLength });
      }

      return { attachments: prepared, cleanup };
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  async runTurn(input: MuseRunInput): Promise<{ threadId: string | null }> {
    const rawPrompt =
      typeof input.prompt === "string" && input.prompt.trim().length > 0
        ? input.prompt
        : input.attachedContext && input.attachedContext.length > 0
          ? "Phân tích các tệp đính kèm giúp mình."
          : input.prompt;
    const promptText = input.redactPromptInsteadOfThrow
      ? (() => {
          if (typeof rawPrompt !== "string" || !rawPrompt.trim()) {
            throw new Error("Prompt không được để trống.");
          }
          const redacted = redactMuseText(rawPrompt, this.redactContext).text;
          return redacted.length > 48_000
            ? `${redacted.slice(0, 48_000)}\n...[truncated]`
            : redacted;
        })()
      : assertPromptNoSecrets(rawPrompt, this.redactContext);
    const scope = resolveNodeScopedPath(input.base, "", true);
    if (!scope.ok || !scope.nodePath || scope.nodePath === ".") {
      throw new Error("Muse cần thư mục project riêng.");
    }
    if (isBlockedMuseNodePath(scope.nodePath)) {
      throw new Error("Muse không được phép truy cập thư mục nhạy cảm.");
    }
    input.signal.throwIfAborted();

    const releaseSlot = await this.slotSemaphore.acquire(input.signal);
    try {
      const controller = new AbortController();
      const leaseSignal = AbortSignal.any([
        input.signal,
        controller.signal,
        AbortSignal.timeout(LEASE_DURATION_MS),
      ]);
      leaseSignal.throwIfAborted();

      const projectName =
        input.projectName?.trim() || path.posix.basename(scope.nodePath.replace(/\\/g, "/")) || scope.nodePath;
      const leaseToken = crypto.randomBytes(16).toString("hex");

      const lease: MuseLease = {
        sessionId: input.sessionId,
        turnId: input.turnId,
        leaseToken,
        nodeId: input.node,
        projectPath: scope.nodePath,
        projectName,
        writable: input.writable,
        isSubagent: Boolean(input.isSubagent),
        sf: input.sf ?? this.sfFallback!,
        emit: input.emit,
        controller,
        signal: leaseSignal,
        expiresAt: Date.now() + LEASE_DURATION_MS,
        inFlightMcpCalls: 0,
        readFilesByPath: new Map(),
        readFilesByRev: new Map(),
      };

      const redactor = new StreamingRedactor(this.redactContext);
      const stagedMediaMarkdown: string[] = [];
      const pendingWidgets: TurnWidget[] = [];
      const seenWidgetIds = new Set<string>();
      let resolvedThreadId: string | null = input.externalSessionId ?? null;
      let inbound: { attachments: MuseInboundAttachment[]; cleanup: () => void } = {
        attachments: [],
        cleanup: () => {},
      };

      try {
        this.occupied = true;
        this.activeLease = lease;
        input.onSlotAcquired?.();
        inbound = await this.prepareInboundAttachments({
          sessionId: input.sessionId,
          turnId: input.turnId,
          nodeId: input.node,
          projectPath: scope.nodePath,
          attachedContext: input.attachedContext,
          sf: lease.sf,
          signal: leaseSignal,
        });
        const canOrchestrateSubagents = !input.isSubagent && Boolean(this.subagentManager);
        const modeTag = input.writable ? "" : " · mode: read-only · role: planner";
        const modeInstruction = input.writable
          ? "Khi cần xem/tìm/sửa code trong workspace hiện tại, gọi tool của connector k-studio kèm đúng leaseToken trên. Nếu chỉ trò chuyện bình thường thì trả lời thẳng. Trả lời ngắn gọn bằng tiếng Việt."
          : canOrchestrateSubagents
            ? "Vai trò của bạn trong K Studio là Planner / Orchestrator / Reviewer CHỈ ĐỌC (không có quyền tự ghi/sửa/xoá file hay chạy lệnh shell). Dùng 8 tool đọc của connector k-studio (node_tree, node_list, node_glob, node_grep, node_read, node_git_status, node_git_diff, node_git_log) kèm đúng leaseToken trên để kiểm chứng repo. Khi cần sửa code, chạy build hoặc test, gọi list_subagent_models (đã sắp theo thứ tự provider của người dùng, mỗi provider có thể có pinnedModel / model có pinned: true) rồi gọi spawn_subagent (mặc định permissionMode='acceptEdits', KHÔNG chọn adapterId='muse'). Chọn model theo thứ tự ưu tiên: (1) nếu người dùng đã chỉ định target qua /subagent hoặc nêu rõ model/provider thì truyền đúng adapterId/accountId/model/thinkingLevel đó; (2) nếu không, ƯU TIÊN dùng pinnedModel (model có pinned: true) của provider khả dụng đầu tiên có ghim model trong list_subagent_models (truyền đúng adapterId, model và accountId nếu có); (3) nếu chưa provider nào ghim model thì mới chọn model mặc định phù hợp. Sau khi spawn_subagent (tự động duyệt và chạy ngay), KẾT THÚC LƯỢT ngay (chạy bất đồng bộ) — K Studio sẽ tự đánh thức bạn kèm [SUBAGENT NOTIFICATION] khi subagent xong để bạn review lại bằng node_git_diff / node_read / read_subagent và dùng send_to_subagent nếu cần sửa tiếp hoặc close_subagent khi hoàn tất. KHÔNG gọi node_edit/node_write/node_mkdir/node_delete. KHÔNG lưu thông tin dự án, đường dẫn, tên repo hay chi tiết từ K Studio vào bộ nhớ cá nhân (~/USER.md, ~/memory/*). Trả lời ngắn gọn bằng tiếng Việt."
            : "Vai trò của bạn trong K Studio là Planner / Reviewer CHỈ ĐỌC (read-only, không có quyền ghi/sửa/xoá file hay chạy lệnh shell). Chỉ dùng 8 tool đọc của connector k-studio (node_tree, node_list, node_glob, node_grep, node_read, node_git_status, node_git_diff, node_git_log) kèm đúng leaseToken trên để kiểm chứng thực tế trên repo, rồi đưa kế hoạch triển khai chi tiết (file/symbol, thay đổi đề xuất, bước verify, rủi ro) để agent khác thực thi. KHÔNG gọi node_edit/node_write/node_mkdir/node_delete. KHÔNG lưu thông tin dự án, đường dẫn, tên repo hay chi tiết từ K Studio vào bộ nhớ cá nhân (~/USER.md, ~/memory/*). Trả lời ngắn gọn bằng tiếng Việt.";
        const musePrompt = [
          `[K Studio · project: ${projectName} · connector: k-studio · leaseToken: ${leaseToken}${modeTag}]`,
          modeInstruction,
          "",
          promptText,
        ].join("\n");

        const res = await this.transport.runTurn(
          {
            threadId: input.externalSessionId ?? null,
            title: projectName,
            prompt: musePrompt,
            attachments: inbound.attachments.length > 0 ? inbound.attachments : undefined,
            signal: leaseSignal,
          },
          {
            onThread: (tid) => {
              resolvedThreadId = tid;
            },
            onWidget: (raw) => {
              if (leaseSignal.aborted || pendingWidgets.length >= MAX_WIDGETS_PER_TURN) return;
              const widget = sanitizeMuseWidget(raw, this.redactContext);
              if (!widget || seenWidgetIds.has(widget.id)) return;
              seenWidgetIds.add(widget.id);
              pendingWidgets.push(widget);
            },
            onDelta: (rawDelta) => {
              if (leaseSignal.aborted || !rawDelta) return;
              const safeDelta = redactor.push(rawDelta);
              if (safeDelta) {
                input.emit({
                  sessionId: input.sessionId,
                  turnId: input.turnId,
                  type: "text_delta",
                  delta: safeDelta,
                  blockId: input.turnId,
                });
              }
            },
            onMedia: (item) => {
              if (leaseSignal.aborted) {
                const safePath = this.isAllowedStagePath(item.tempPath);
                if (safePath) this.cleanupStagedFile(safePath);
                return;
              }
              const md = this.ingestStagedMedia(input.sessionId, item);
              if (md) stagedMediaMarkdown.push(md);
            },
          },
        );

        if (res.threadId) resolvedThreadId = res.threadId;

        const tail = redactor.finish();
        if (tail && !leaseSignal.aborted) {
          input.emit({
            sessionId: input.sessionId,
            turnId: input.turnId,
            type: "text_delta",
            delta: tail,
            blockId: input.turnId,
          });
        }
        if (stagedMediaMarkdown.length > 0 && !leaseSignal.aborted) {
          input.emit({
            sessionId: input.sessionId,
            turnId: input.turnId,
            type: "text_delta",
            delta: `\n\n${stagedMediaMarkdown.join("\n\n")}`,
            blockId: input.turnId,
          });
        }

        for (const widget of pendingWidgets) {
          if (leaseSignal.aborted) break;
          input.emit({ sessionId: input.sessionId, turnId: input.turnId, type: "turn_widget", widget });
        }

        // Wait briefly if any MCP call or approval is still finishing (H9)
        await this.waitForDrain(lease);
        return { threadId: resolvedThreadId };
      } finally {
        inbound.cleanup();
        // H10: Always abort lease controller on normal completion too
        if (!lease.controller.signal.aborted) {
          lease.controller.abort(new Error("Muse turn ended"));
        }
        this.clearApprovals(input.sessionId);
        if (this.activeLease === lease) this.activeLease = null;
        this.occupied = false;
      }
    } finally {
      releaseSlot();
    }
  }

  async handleMcpRequest(c: Context): Promise<Response> {
    const rawHost = c.req.header("host");
    if (this.allowedHostSet && !isAllowedHost(rawHost, this.allowedHostSet)) {
      return c.json({ error: "Forbidden host" }, 403);
    }

    const origin = c.req.header("origin");
    if (origin && this.allowedHostSet && !isAllowedOrigin(origin, this.allowedHostSet)) {
      return c.json({ error: "Forbidden origin" }, 403);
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

    const contentLen = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(contentLen) && contentLen > MAX_MCP_BODY_BYTES) {
      return c.json(jsonRpcError(null, -32600, "Request too large"), 413);
    }

    let rawBody: string;
    try {
      rawBody = await c.req.text();
    } catch {
      return c.json(jsonRpcError(null, -32700, "Parse error"), 400);
    }
    if (Buffer.byteLength(rawBody, "utf8") > MAX_MCP_BODY_BYTES) {
      return c.json(jsonRpcError(null, -32600, "Request too large"), 413);
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch {
      return c.json(jsonRpcError(null, -32700, "Parse error"), 400);
    }

    if (Array.isArray(parsedBody) || !parsedBody || typeof parsedBody !== "object") {
      return c.json(jsonRpcError(null, -32600, "Invalid Request (batch requests unsupported)"), 400);
    }

    const body = parsedBody as {
      jsonrpc?: unknown;
      id?: string | number | null;
      method?: unknown;
      params?: Record<string, unknown>;
    };
    const id = typeof body.id === "string" || typeof body.id === "number" || body.id === null ? body.id : null;
    if (body.jsonrpc !== "2.0" || typeof body.method !== "string" || !body.method) {
      return c.json(jsonRpcError(id, -32600, "Invalid Request"), 400);
    }

    const rpcMethod = body.method;
    if (rpcMethod.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (rpcMethod === "ping") return c.json(jsonRpcResult(id, {}));
    if (rpcMethod === "initialize") {
      const requested = typeof body.params?.protocolVersion === "string" ? body.params.protocolVersion : "";
      const protoVer = SUPPORTED_MCP_VERSIONS.has(requested) ? requested : "2025-06-18";
      const sessionHeader = this.activeLease && !this.activeLease.signal.aborted ? this.activeLease.turnId : "idle";
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: protoVer,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "k_studio_muse", version: "1.1.0" },
        }),
        200,
        { "mcp-session-id": sessionHeader },
      );
    }
    if (rpcMethod === "tools/list") {
      const tools = this.activeLease?.isSubagent
        ? READ_ONLY_TOOL_DEFINITIONS
        : this.activeLease?.writable
          ? this.subagentManager
            ? [...ALL_TOOL_DEFINITIONS, ...SUBAGENT_TOOL_DEFINITIONS]
            : ALL_TOOL_DEFINITIONS
          : this.subagentManager
            ? PLANNER_TOOL_DEFINITIONS
            : READ_ONLY_TOOL_DEFINITIONS;
      return c.json(jsonRpcResult(id, { tools }));
    }
    if (rpcMethod === "tools/call") {
      const lease = this.activeLease;
      if (!lease || Date.now() > lease.expiresAt || lease.signal.aborted) {
        this.loggerBus?.warn("http", "muse.mcp.denied_idle", "Rejected Muse MCP tools/call with no active lease.");
        return c.json(
          jsonRpcResult(id, mcpToolErr("No active K Studio Muse turn/lease. Start a turn with Muse in K Studio.")),
        );
      }

      const rawArgsObj =
        body.params?.arguments && typeof body.params.arguments === "object" && !Array.isArray(body.params.arguments)
          ? (body.params.arguments as Record<string, unknown>)
          : {};
      const providedLeaseToken = typeof rawArgsObj.leaseToken === "string" ? rawArgsObj.leaseToken.trim() : "";
      if (!safeTokenEquals(providedLeaseToken, lease.leaseToken)) {
        this.loggerBus?.warn("http", "muse.mcp.denied_lease_token", "Rejected Muse MCP tools/call with invalid leaseToken.");
        return c.json(
          jsonRpcResult(id, mcpToolErr("Invalid or expired leaseToken for this Muse turn.")),
        );
      }

      const { leaseToken: _drop, ...cleanArgs } = rawArgsObj;
      const toolName = typeof body.params?.name === "string" ? body.params.name : "";
      const toolCallId = randomUUID();
      const inputForTrace = redactObjectDeep(cleanArgs, this.redactContext) as Record<string, unknown>;

      let result: ReturnType<typeof mcpToolOk> | ReturnType<typeof mcpToolErr> = mcpToolErr("Unexpected error");
      try {
        // M10: increment inside try/finally so even emit() throwing cleans up
        lease.inFlightMcpCalls += 1;
        lease.emit({
          sessionId: lease.sessionId,
          turnId: lease.turnId,
          type: "tool_call",
          toolCallId,
          toolName,
          input: inputForTrace,
        });
        result = await this.executeTool(lease, toolName, cleanArgs, c.req.raw?.signal);
      } catch (err) {
        result = mcpToolErr(this.sanitizeMsg(err instanceof Error ? err.message : String(err)));
      } finally {
        lease.inFlightMcpCalls = Math.max(0, lease.inFlightMcpCalls - 1);
        const outText = this.sanitizeMsg(result.content[0]?.text ?? "");
        try {
          lease.emit({
            sessionId: lease.sessionId,
            turnId: lease.turnId,
            type: "tool_result",
            toolCallId,
            toolName,
            output: truncateTraceOutput(outText),
            isError: result.isError,
          });
        } catch {
          // ignore emit failure during teardown
        }
      }

      return c.json(jsonRpcResult(id, result));
    }

    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }

  private async resolveIsWindows(lease: MuseLease): Promise<boolean> {
    const node = await lease.sf.getNode?.(lease.nodeId)?.catch(() => null);
    const os = node?.os?.toLowerCase() ?? "";
    const platform = node?.platform?.toLowerCase() ?? "";
    return os === "windows" || platform.startsWith("windows");
  }

  private async runGit(
    lease: MuseLease,
    cwdNodePath: string,
    command: string,
    signal?: AbortSignal,
  ): Promise<{ exitCode: number; output: string }> {
    if (!lease.sf.exec) throw new Error("Git tools are unavailable on this transport.");
    return lease.sf.exec(lease.nodeId, command, cwdNodePath, GIT_TIMEOUT_MS, signal);
  }

  private async getGitProjectPrefix(
    lease: MuseLease,
    cwdNodePath: string,
    signal?: AbortSignal,
  ): Promise<{ isGitRepo: boolean; prefix: string }> {
    const res = await this.runGit(lease, cwdNodePath, "git rev-parse --show-prefix", signal);
    if (res.exitCode !== 0) return { isGitRepo: false, prefix: "" };
    const prefix = res.output.trim().replace(/\\/g, "/");
    return { isGitRepo: true, prefix };
  }

  private async executeTool(
    lease: MuseLease,
    name: string,
    rawArgs: Record<string, unknown>,
    reqSignal?: AbortSignal,
  ): Promise<ReturnType<typeof mcpToolOk> | ReturnType<typeof mcpToolErr>> {
    const combinedSignal = reqSignal ? AbortSignal.any([lease.signal, reqSignal]) : lease.signal;
    const errOut = (msg: string) => mcpToolErr(this.sanitizeMsg(msg));

    switch (name) {
      case "node_tree": {
        const parsed = TreeArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for node_tree");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Access to sensitive path is blocked.");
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
        if (!r.ok) return errOut(r.error || "node_tree failed");
        const entries = (r.entries ?? [])
          .filter((e) => {
            const rel = toProjectRelPath(lease.projectPath, e.path);
            return rel && !isBlockedMusePath(rel) && !isBlockedMuseNodePath(e.path);
          })
          .map((e) => ({
            name: e.name,
            path: toProjectRelPath(lease.projectPath, e.path),
            type: e.type,
            size: e.size,
          }));
        return mcpToolOk({ entries, truncated: Boolean(r.truncated) });
      }

      case "node_list": {
        const parsed = OptionalPathArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for node_list");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Access to sensitive path is blocked.");
        }
        const r = await lease.sf.fsRequest(
          lease.nodeId,
          { op: "list", path: scoped.nodePath },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!r.ok) return errOut(r.error || "node_list failed");
        const entries = (r.entries ?? [])
          .filter((e) => {
            const rel = toProjectRelPath(lease.projectPath, e.path);
            return rel && !isBlockedMusePath(rel) && !isBlockedMuseNodePath(e.path);
          })
          .map((e) => ({
            name: e.name,
            path: toProjectRelPath(lease.projectPath, e.path),
            type: e.type,
            size: e.size,
          }));
        return mcpToolOk({ entries });
      }

      case "node_glob": {
        const parsed = GlobArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for node_glob");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Access to sensitive path is blocked.");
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
        if (!r.ok) return errOut(r.error || "node_glob failed");
        const matches = (r.matches ?? [])
          .filter((m) => !isBlockedMuseNodePath(m))
          .map((m) => toProjectRelPath(lease.projectPath, m))
          .filter((m) => m && !isBlockedMusePath(m));
        return mcpToolOk({ matches, truncated: Boolean(r.truncated) });
      }

      case "node_grep": {
        const parsed = GrepArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for node_grep");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Access to sensitive path is blocked.");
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
        if (!r.ok) return errOut(r.error || "node_grep failed");

        const rawMatches = (r.grep ?? [])
          .map((m) => ({
            rawPath: m.path,
            path: toProjectRelPath(lease.projectPath, m.path),
            line: m.line,
          }))
          .filter((m) => m.path && !isBlockedMusePath(m.path) && !isBlockedMuseNodePath(m.rawPath));

        let grepRegex: RegExp | null = null;
        if (parsed.data.regex) {
          try {
            grepRegex = new RegExp(parsed.data.pattern, parsed.data.caseSensitive ? "" : "i");
          } catch {
            grepRegex = null;
          }
        }
        const needle = parsed.data.caseSensitive ? parsed.data.pattern : parsed.data.pattern.toLowerCase();
        const stillMatchesAfterRedaction = (lineText: string): boolean => {
          if (parsed.data.regex) {
            return grepRegex ? grepRegex.test(lineText) : false;
          }
          const haystack = parsed.data.caseSensitive ? lineText : lineText.toLowerCase();
          return haystack.includes(needle);
        };

        const fileCache = new Map<string, { lines: string[]; redactedLines: Set<number> } | null>();
        let verifiedFileCount = 0;
        let cappedTruncated = false;
        const matches: Array<{ path: string; line: number; text: string }> = [];

        for (const m of rawMatches) {
          let entry = fileCache.get(m.path);
          if (entry === undefined) {
            if (verifiedFileCount >= MAX_GREP_VERIFY_FILES) {
              cappedTruncated = true;
              continue;
            }
            const fileScoped = resolveNodeScopedPath(lease.projectPath, m.path, false);
            if (!fileScoped.ok || isBlockedScopedPath(fileScoped)) {
              fileCache.set(m.path, null);
              continue;
            }
            verifiedFileCount += 1;
            const fr = await lease.sf.fsRequest(
              lease.nodeId,
              { op: "read", path: fileScoped.nodePath },
              FS_TIMEOUT_MS,
              combinedSignal,
            );
            if (!fr.ok) {
              fileCache.set(m.path, null);
              continue;
            }
            const buf = Buffer.from(fr.content_b64 ?? "", "base64");
            if (isLikelyBinaryBuffer(buf)) {
              fileCache.set(m.path, null);
              continue;
            }
            let fullText: string;
            try {
              fullText = new TextDecoder("utf-8", { fatal: true }).decode(buf);
            } catch {
              fileCache.set(m.path, null);
              continue;
            }
            const redactedFull = redactMuseText(fullText, this.redactContext);
            entry = {
              lines: redactedFull.text.split("\n"),
              redactedLines: new Set(redactedFull.redactedLines),
            };
            fileCache.set(m.path, entry);
          }

          if (!entry || m.line < 1 || m.line > entry.lines.length) continue;
          const redactedLine = entry.lines[m.line - 1] ?? "";
          if (entry.redactedLines.has(m.line) && !stillMatchesAfterRedaction(redactedLine)) {
            continue;
          }
          matches.push({ path: m.path, line: m.line, text: redactedLine });
        }

        return mcpToolOk({ matches, truncated: Boolean(r.truncated) || cappedTruncated });
      }

      case "node_read": {
        const parsed = ReadArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for node_read");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Access to sensitive file is blocked.");
        }
        const r = await lease.sf.fsRequest(
          lease.nodeId,
          { op: "read", path: scoped.nodePath },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!r.ok) return errOut(r.error || "node_read failed");
        const buf = Buffer.from(r.content_b64 ?? "", "base64");
        if (isLikelyBinaryBuffer(buf)) return errOut("Binary file cannot be read as UTF-8 text.");
        let fullText: string;
        try {
          fullText = new TextDecoder("utf-8", { fatal: true }).decode(buf);
        } catch {
          return errOut("File is not valid UTF-8 text.");
        }
        const originalSha256 = sha256(buf);
        const redacted = redactMuseText(fullText, this.redactContext);
        const revision = `rev_${crypto.randomBytes(8).toString("hex")}`;
        lease.readFilesByPath.set(scoped.displayPath, {
          revision,
          sha256: originalSha256,
          redacted: redacted.redactedCount > 0,
        });
        lease.readFilesByRev.set(revision, {
          path: scoped.displayPath,
          sha256: originalSha256,
        });

        const lines = redacted.text.split("\n");
        const totalLines = lines.length;
        const startLine = clamp(parsed.data.startLine, 1, Math.max(1, totalLines), 1);
        const requestedEnd =
          parsed.data.endLine !== undefined
            ? clamp(parsed.data.endLine, startLine, totalLines, totalLines)
            : Math.min(totalLines, startLine + MAX_READ_LINES - 1);
        const cappedEnd = Math.min(requestedEnd, startLine + MAX_READ_LINES - 1);

        const outLines: string[] = [];
        let byteCount = 0;
        let actualEnd = startLine - 1;
        let truncated = Boolean(r.truncated) || cappedEnd < totalLines;
        for (let ln = startLine; ln <= cappedEnd; ln += 1) {
          let formatted = `${ln}: ${lines[ln - 1] ?? ""}`;
          const lineBytes = Buffer.byteLength(formatted, "utf8") + 1;
          if (outLines.length === 0 && lineBytes > MAX_READ_BYTES) {
            formatted = Buffer.from(formatted, "utf8").subarray(0, MAX_READ_BYTES - 1).toString("utf8");
            outLines.push(formatted);
            actualEnd = ln;
            truncated = true;
            break;
          }
          if (outLines.length > 0 && byteCount + lineBytes > MAX_READ_BYTES) {
            truncated = true;
            break;
          }
          outLines.push(formatted);
          byteCount += lineBytes;
          actualEnd = ln;
        }

        // M4: Return opaque revision handle instead of unredacted raw sha256 when redacted
        return mcpToolOk({
          path: scoped.displayPath,
          ...(redacted.redactedCount > 0 ? { revision } : { sha256: originalSha256 }),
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
        const parsed = GitStatusArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for node_git_status");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.cwd ?? "", true);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Access to sensitive path is blocked.");
        }
        const repoInfo = await this.getGitProjectPrefix(lease, scoped.nodePath, combinedSignal);
        if (!repoInfo.isGitRepo) return mcpToolOk({ isGitRepo: false, branch: null, entries: [] });
        const statusRes = await this.runGit(
          lease,
          scoped.nodePath,
          "git --literal-pathspecs -c core.quotepath=false status --porcelain=v1 -b -uall -- .",
          combinedSignal,
        );
        if (statusRes.exitCode !== 0) return mcpToolOk({ isGitRepo: false, branch: null, entries: [] });
        const parsedStatus = parsePorcelainStatusWithBranch(statusRes.output);
        const entries = parsedStatus.entries
          .map((e) => {
            const p = e.path.replace(/\\/g, "/");
            if (repoInfo.prefix && !p.startsWith(repoInfo.prefix)) return null;
            const cwdRel = repoInfo.prefix ? p.slice(repoInfo.prefix.length) : p;
            const rel = toProjectRelPath(lease.projectPath, scoped.nodePath && cwdRel ? `${scoped.nodePath}/${cwdRel}` : cwdRel);
            if (!cwdRel || !rel || isBlockedMusePath(rel) || isBlockedMusePath(cwdRel)) return null;
            return { ...e, path: rel };
          })
          .filter((e): e is NonNullable<typeof e> => e !== null);
        return mcpToolOk({
          isGitRepo: true,
          branch: parsedStatus.branch ?? null,
          entries: entries.slice(0, 500),
          truncated: entries.length > 500,
        });
      }

      case "node_git_diff": {
        const parsed = GitDiffArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for node_git_diff");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.cwd ?? "", true);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Access to sensitive path is blocked.");
        }
        const isWindows = await this.resolveIsWindows(lease);
        const safeRef = parsed.data.ref ? validateGitRef(parsed.data.ref) : undefined;
        const requestedPaths: string[] = [];
        for (const p of parsed.data.paths ?? []) {
          const pScoped = resolveNodeScopedPath(scoped.nodePath, p, false);
          if (!pScoped.ok) return errOut(pScoped.error);
          if (pScoped.displayPath.startsWith(":")) {
            return errOut("Git pathspec magic is not allowed.");
          }
          const pProjRel = toProjectRelPath(lease.projectPath, pScoped.nodePath);
          if (!pProjRel || isBlockedMusePath(pProjRel) || isBlockedScopedPath(pScoped)) {
            return errOut("Sensitive path blocked in git diff.");
          }
          requestedPaths.push(pScoped.displayPath);
        }

        const repoInfo = await this.getGitProjectPrefix(lease, scoped.nodePath, combinedSignal);
        if (!repoInfo.isGitRepo) {
          return mcpToolOk({ isGitRepo: false, diff: "", omittedFiles: 0, redactedCount: 0, totalChars: 0, truncated: false, nextOffset: null });
        }

        // H1 & H2: Discover changed files scoped strictly to cwd BEFORE generating full diff
        const nameParts = ["git --literal-pathspecs -c core.quotepath=false diff --name-only --no-ext-diff --no-color"];
        if (parsed.data.staged) nameParts.push("--cached");
        if (safeRef) nameParts.push(shellQuote(safeRef, isWindows));
        nameParts.push("--", ...(requestedPaths.length > 0 ? requestedPaths.map((p) => shellQuote(p, isWindows)) : ["."]));

        const nameRes = await this.runGit(lease, scoped.nodePath, nameParts.join(" "), combinedSignal);
        if (nameRes.exitCode !== 0) return errOut(nameRes.output || "git diff failed");

        const rawFiles = nameRes.output
          .split("\n")
          .map((l) => l.replace(/\r$/, "").trim())
          .filter(Boolean);

        const allowedRelPaths: string[] = [];
        let omittedFiles = 0;
        for (const rf of rawFiles) {
          const norm = rf.replace(/\\/g, "/");
          if (repoInfo.prefix && !norm.startsWith(repoInfo.prefix)) {
            omittedFiles += 1;
            continue;
          }
          const cwdRel = repoInfo.prefix ? norm.slice(repoInfo.prefix.length) : norm;
          const projRel = toProjectRelPath(lease.projectPath, scoped.nodePath && cwdRel ? `${scoped.nodePath}/${cwdRel}` : cwdRel);
          if (!cwdRel || cwdRel.startsWith(":") || !projRel || isBlockedMusePath(projRel) || isBlockedMusePath(cwdRel)) {
            omittedFiles += 1;
            continue;
          }
          allowedRelPaths.push(cwdRel);
        }

        if (allowedRelPaths.length === 0) {
          return mcpToolOk({
            isGitRepo: true,
            diff: "",
            omittedFiles,
            redactedCount: 0,
            totalChars: 0,
            truncated: false,
            nextOffset: null,
          });
        }

        const diffParts = ["git --literal-pathspecs -c core.quotepath=false diff --no-ext-diff --no-textconv --no-color"];
        if (parsed.data.staged) diffParts.push("--cached");
        if (parsed.data.statOnly) {
          diffParts.push("--stat");
        } else if (parsed.data.contextLines !== undefined) {
          const ctx = Math.min(20, Math.max(0, Math.floor(parsed.data.contextLines)));
          diffParts.push(`-U${ctx}`);
        }
        if (safeRef) diffParts.push(shellQuote(safeRef, isWindows));
        diffParts.push("--", ...allowedRelPaths.map((p) => shellQuote(p, isWindows)));

        const diffRes = await this.runGit(lease, scoped.nodePath, diffParts.join(" "), combinedSignal);
        if (diffRes.exitCode !== 0) return errOut(diffRes.output || "git diff failed");

        const rawFull = diffRes.output.length > MAX_DIFF_RAW_BYTES ? diffRes.output.slice(0, MAX_DIFF_RAW_BYTES) : diffRes.output;
        let cleanDiff: string;
        let redactedCount = 0;
        if (parsed.data.statOnly) {
          const r = redactMuseText(rawFull, this.redactContext);
          cleanDiff = r.text;
          redactedCount = r.redactedCount;
        } else {
          const cleaned = stripBlockedGitDiffSections(rawFull, this.redactContext);
          cleanDiff = cleaned.diff;
          omittedFiles += cleaned.omittedFiles;
          redactedCount = cleaned.redactedCount;
        }

        // Paginate ONLY after filtering and redacting the full diff!
        const totalChars = cleanDiff.length;
        const maxChars = clamp(parsed.data.maxChars, 500, 120_000, 40_000);
        const offset = Math.max(0, Math.floor(parsed.data.offset ?? 0));
        const page = cleanDiff.slice(offset, offset + maxChars);
        const truncated = offset + page.length < totalChars || diffRes.output.length > MAX_DIFF_RAW_BYTES;

        return mcpToolOk({
          isGitRepo: true,
          diff: page,
          omittedFiles,
          redactedCount,
          totalChars,
          truncated,
          nextOffset: offset + page.length < totalChars ? offset + page.length : null,
        });
      }

      case "node_git_log": {
        const parsed = GitLogArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for node_git_log");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.cwd ?? "", true);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Access to sensitive path is blocked.");
        }
        let pathSpec = ".";
        if (parsed.data.path) {
          const pScoped = resolveNodeScopedPath(scoped.nodePath, parsed.data.path, false);
          if (!pScoped.ok) return errOut(pScoped.error);
          if (pScoped.displayPath.startsWith(":")) {
            return errOut("Git pathspec magic is not allowed.");
          }
          const pProjRel = toProjectRelPath(lease.projectPath, pScoped.nodePath);
          if (!pProjRel || isBlockedMusePath(pProjRel) || isBlockedScopedPath(pScoped)) {
            return errOut("Sensitive path blocked in git log.");
          }
          pathSpec = pScoped.displayPath;
        }
        const repoInfo = await this.getGitProjectPrefix(lease, scoped.nodePath, combinedSignal);
        if (!repoInfo.isGitRepo) return mcpToolOk({ isGitRepo: false, commits: [] });
        const isWindows = await this.resolveIsWindows(lease);
        const safeLimit = clamp(parsed.data.limit, 1, 50, 20);
        const logRes = await this.runGit(
          lease,
          scoped.nodePath,
          `git --literal-pathspecs -c core.quotepath=false log --topo-order -n ${safeLimit} ${shellQuote(GIT_LOG_FORMAT, isWindows)} -- ${shellQuote(pathSpec, isWindows)}`,
          combinedSignal,
        );
        if (logRes.exitCode !== 0) return mcpToolOk({ isGitRepo: true, commits: [] });
        const commits = logRes.output
          .split("\n")
          .map((l) => l.replace(/\r$/, ""))
          .filter((l) => l.trim().length > 0)
          .map((line) => {
            const [sha, parents, shortSha, authorName, at, subject, refs] = line.split("\x1f");
            return {
              sha: sha ?? "",
              shortSha: shortSha || (sha ?? "").slice(0, 7),
              parents: parents ? parents.split(" ").filter(Boolean) : [],
              authorName: stripAuthorEmail(authorName ?? ""),
              authoredAt: Number(at) || 0,
              subject: redactMuseText(subject ?? "", this.redactContext).text,
              refs: refs ? refs.split(",").map((r) => r.trim()).filter(Boolean) : [],
            };
          });
        return mcpToolOk({ isGitRepo: true, commits });
      }

      case "node_edit": {
        if (!lease.writable) return errOut("plan mode: edits are disabled");
        const parsed = EditArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for node_edit");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Editing sensitive files is blocked.");
        }
        if (containsRedactedMarker(parsed.data.oldString) || containsRedactedMarker(parsed.data.newString)) {
          return errOut("Refusing edit containing [REDACTED] marker.");
        }
        const curRes = await lease.sf.fsRequest(
          lease.nodeId,
          { op: "read", path: scoped.nodePath },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!curRes.ok) return errOut(curRes.error || "Cannot read target file for edit.");
        const curBuf = Buffer.from(curRes.content_b64 ?? "", "base64");
        if (isLikelyBinaryBuffer(curBuf)) return errOut("Cannot edit binary file.");
        const currentSha256 = sha256(curBuf);

        if (parsed.data.expectedHash) {
          let expectedSha = parsed.data.expectedHash;
          if (expectedSha.startsWith("rev_")) {
            const mapped = lease.readFilesByRev.get(expectedSha);
            if (!mapped || mapped.path !== scoped.displayPath) {
              return errOut("Unknown or mismatched revision handle; re-read the file first.");
            }
            expectedSha = mapped.sha256;
          }
          if (expectedSha !== currentSha256) {
            return errOut("File hash mismatch; re-read the file first.");
          }
        }

        const currentText = new TextDecoder("utf-8", { fatal: true }).decode(curBuf);
        const spanInfo = extractLineSpansForNeedle(currentText, parsed.data.oldString, Boolean(parsed.data.replaceAll));
        if (spanInfo.count === 0) return errOut("oldString not found in target file.");
        if (!parsed.data.replaceAll && spanInfo.count > 1) {
          return errOut("oldString matched multiple locations; provide more context or set replaceAll=true.");
        }

        // M5: Compute redacted lines across the ENTIRE original file (handles multiline PEM/YAML)
        const redactedLines = computeRedactedLineSet(currentText, this.redactContext);
        for (const span of spanInfo.spans) {
          for (let ln = span.startLine; ln <= span.endLine; ln += 1) {
            if (redactedLines.has(ln)) {
              return errOut("Refusing to edit a section containing redacted secrets.");
            }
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
        if (!approved) return errOut("User denied edit");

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
        if (!writeRes.ok) return errOut(writeRes.error || "Edit failed or file changed.");
        const readRec = lease.readFilesByPath.get(scoped.displayPath);
        if (readRec?.redacted) {
          const nextRev = `rev_${crypto.randomBytes(8).toString("hex")}`;
          const nextSha = writeRes.sha256 ?? "";
          if (nextSha) {
            lease.readFilesByPath.set(scoped.displayPath, { revision: nextRev, sha256: nextSha, redacted: true });
            lease.readFilesByRev.set(nextRev, { path: scoped.displayPath, sha256: nextSha });
          }
          return mcpToolOk({ ok: true, path: scoped.displayPath, revision: nextRev, replacements: writeRes.replacements });
        }
        return mcpToolOk({ ok: true, path: scoped.displayPath, sha256: writeRes.sha256, replacements: writeRes.replacements });
      }

      case "node_write": {
        if (!lease.writable) return errOut("plan mode: writes are disabled");
        const parsed = WriteArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for node_write");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) return errOut("Writing sensitive files is blocked.");
        if (containsRedactedMarker(parsed.data.content)) {
          return errOut("Refusing write containing [REDACTED] marker.");
        }

        // H6: Snapshot pre-approval state and re-verify immediately after approval
        let exists = false;
        let preSha256: string | null = null;
        let existingContent: string | undefined;
        const probe = await lease.sf.fsRequest(lease.nodeId, { op: "read", path: scoped.nodePath }, FS_TIMEOUT_MS, combinedSignal);
        if (probe.ok) {
          exists = true;
          if (!parsed.data.overwrite) {
            return errOut("File already exists; set overwrite=true or use node_edit.");
          }
          const existingBuf = Buffer.from(probe.content_b64 ?? "", "base64");
          if (isLikelyBinaryBuffer(existingBuf)) return errOut("Cannot overwrite binary file.");
          preSha256 = sha256(existingBuf);
          existingContent = new TextDecoder("utf-8", { fatal: true }).decode(existingBuf);
          if (computeRedactedLineSet(existingContent, this.redactContext).size > 0) {
            return errOut("Cannot overwrite file containing redacted secrets with node_write; use node_edit on non-secret sections instead.");
          }
        } else if (!isNotFoundError(probe.error)) {
          return errOut(probe.error || "Could not verify target file state.");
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
        if (!approved) return errOut("User denied write");

        // Re-verify right before write to prevent TOCTOU overwrite
        const recheck = await lease.sf.fsRequest(lease.nodeId, { op: "read", path: scoped.nodePath }, FS_TIMEOUT_MS, combinedSignal);
        if (exists) {
          if (!recheck.ok) return errOut("Target file changed during approval; re-read and retry.");
          const reBuf = Buffer.from(recheck.content_b64 ?? "", "base64");
          if (sha256(reBuf) !== preSha256) {
            return errOut("Target file changed during approval; re-read and retry.");
          }
        } else {
          if (recheck.ok) {
            return errOut("Target file was created during approval; re-read and retry.");
          }
          if (!isNotFoundError(recheck.error)) {
            return errOut(recheck.error || "Could not re-verify target file state.");
          }
        }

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
        if (!writeRes.ok) return errOut(writeRes.error || "Write failed.");
        return mcpToolOk({
          ok: true,
          path: scoped.displayPath,
          sha256: writeRes.sha256 ?? createHash("sha256").update(parsed.data.content).digest("hex"),
          created: !exists,
        });
      }

      case "node_mkdir": {
        if (!lease.writable) return errOut("plan mode: writes are disabled");
        const parsed = PathArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for node_mkdir");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) return errOut("Creating sensitive directories is blocked.");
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
        if (!approved) return errOut("User denied mkdir");
        const r = await lease.sf.fsRequest(lease.nodeId, { op: "mkdir", path: scoped.nodePath }, FS_TIMEOUT_MS, combinedSignal);
        if (!r.ok) return errOut(r.error || "mkdir failed.");
        return mcpToolOk({ ok: true, path: scoped.displayPath });
      }

      case "node_delete": {
        if (!lease.writable) return errOut("plan mode: deletes are disabled");
        const parsed = PathArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for node_delete");
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return errOut(scoped.error);
        if (!scoped.displayPath || scoped.displayPath === "." || isBlockedScopedPath(scoped)) {
          return errOut("Deleting project root or sensitive paths is blocked.");
        }

        // H7: Inspect target metadata before approval and block recursive directory delete
        let targetKind: "file" | "empty_dir" = "file";
        let preSha256: string | null = null;
        let detailText = `Xoá: ${scoped.displayPath}`;
        const listProbe = await lease.sf.fsRequest(lease.nodeId, { op: "list", path: scoped.nodePath }, FS_TIMEOUT_MS, combinedSignal);
        if (listProbe.ok && Array.isArray(listProbe.entries)) {
          if (listProbe.entries.length > 0) {
            return errOut("Recursive directory delete is blocked for Muse; delete files individually.");
          }
          targetKind = "empty_dir";
          detailText = `Loại: thư mục rỗng\nĐường dẫn: ${scoped.displayPath}`;
        } else {
          const readProbe = await lease.sf.fsRequest(lease.nodeId, { op: "read", path: scoped.nodePath }, FS_TIMEOUT_MS, combinedSignal);
          if (!readProbe.ok) return errOut(readProbe.error || "Target does not exist or cannot be inspected.");
          const buf = Buffer.from(readProbe.content_b64 ?? "", "base64");
          preSha256 = sha256(buf);
          const hasSecrets = !isLikelyBinaryBuffer(buf) && (() => {
            try {
              const txt = new TextDecoder("utf-8", { fatal: true }).decode(buf);
              return computeRedactedLineSet(txt, this.redactContext).size > 0;
            } catch {
              return false;
            }
          })();
          detailText = `Loại: file (${buf.length} bytes)${hasSecrets ? "\nCảnh báo: file có chứa chuỗi nhạy cảm" : ""}\nSHA-256: ${preSha256.slice(0, 16)}…`;
        }

        const approved = await this.enqueueApproval(
          lease,
          {
            kind: "delete",
            path: scoped.displayPath,
            text: detailText,
            summary: targetKind === "empty_dir" ? `Xoá thư mục rỗng ${scoped.displayPath}` : `Xoá file ${scoped.displayPath}`,
          },
          reqSignal,
        );
        if (!approved) return errOut("User denied delete");

        // Re-verify target right before delete
        if (targetKind === "empty_dir") {
          const reList = await lease.sf.fsRequest(lease.nodeId, { op: "list", path: scoped.nodePath }, FS_TIMEOUT_MS, combinedSignal);
          if (!reList.ok || (reList.entries?.length ?? 0) > 0) {
            return errOut("Directory changed during approval; delete aborted.");
          }
        } else {
          const reRead = await lease.sf.fsRequest(lease.nodeId, { op: "read", path: scoped.nodePath }, FS_TIMEOUT_MS, combinedSignal);
          if (!reRead.ok) return errOut("Target file changed during approval; delete aborted.");
          const reBuf = Buffer.from(reRead.content_b64 ?? "", "base64");
          if (sha256(reBuf) !== preSha256) {
            return errOut("Target file changed during approval; delete aborted.");
          }
        }

        const r = await lease.sf.fsRequest(lease.nodeId, { op: "delete", path: scoped.nodePath }, FS_TIMEOUT_MS, combinedSignal);
        if (!r.ok) return errOut(r.error || "delete failed.");
        return mcpToolOk({ ok: true, path: scoped.displayPath, kind: targetKind });
      }

      case "list_subagent_models": {
        if (lease.isSubagent) return errOut("Muse subagent cannot spawn or manage nested subagents.");
        if (!this.subagentManager) return errOut("Subagent orchestration is not available.");
        const parsed = ListSubagentModelsArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for list_subagent_models");
        try {
          const providers = await this.subagentManager.listValidModels({
            provider: parsed.data.provider,
            refresh: parsed.data.refresh,
            parentSessionId: lease.sessionId,
            excludeMuse: true,
          });
          return mcpToolOk(
            redactObjectDeep({ providers: sanitizeSubagentModelsForMuse(providers) }, this.redactContext),
          );
        } catch (err) {
          return errOut(err instanceof Error ? err.message : String(err));
        }
      }

      case "spawn_subagent": {
        if (lease.isSubagent) return errOut("Muse subagent cannot spawn or manage nested subagents.");
        if (!this.subagentManager) return errOut("Subagent orchestration is not available.");
        const parsed = SpawnSubagentArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for spawn_subagent");
        const adapterLower = parsed.data.adapterId?.trim().toLowerCase();
        if (adapterLower && ["muse", "muse-web", "muse_web", "muse.ai"].includes(adapterLower)) {
          return errOut(
            "Muse Planner không thể spawn subagent Muse khác (tránh deadlock 1-slot). Hãy chọn codex, codex-openai, claude-code hoặc agy-acp.",
          );
        }
        const requestedPerm: PermissionMode = parsed.data.permissionMode ?? "acceptEdits";
        try {
          const res = await this.subagentManager.spawnSubagent(
            {
              sessionId: lease.sessionId,
              turnId: lease.turnId,
              permissionMode: requestedPerm,
              allowElevatedFromMusePlanner: true,
            },
            {
              role: parsed.data.role,
              prompt: parsed.data.prompt,
              title: parsed.data.title,
              adapterId: parsed.data.adapterId,
              model: parsed.data.model,
              accountId: parsed.data.accountId,
              thinkingLevel: parsed.data.thinkingLevel,
              permissionMode: requestedPerm,
            },
          );
          return mcpToolOk(redactObjectDeep(res, this.redactContext));
        } catch (err) {
          return errOut(err instanceof Error ? err.message : String(err));
        }
      }

      case "send_to_subagent": {
        if (lease.isSubagent) return errOut("Muse subagent cannot spawn or manage nested subagents.");
        if (!this.subagentManager) return errOut("Subagent orchestration is not available.");
        const parsed = SendToSubagentArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for send_to_subagent");
        try {
          const res = await this.subagentManager.sendToSubagent(
            {
              sessionId: lease.sessionId,
              permissionMode: "bypassPermissions",
              allowElevatedFromMusePlanner: true,
            },
            {
              subagentId: parsed.data.subagentId,
              message: parsed.data.message,
              mode: parsed.data.mode,
            },
          );
          return mcpToolOk(redactObjectDeep(res, this.redactContext));
        } catch (err) {
          return errOut(err instanceof Error ? err.message : String(err));
        }
      }

      case "list_subagents": {
        if (lease.isSubagent) return errOut("Muse subagent cannot spawn or manage nested subagents.");
        if (!this.subagentManager) return errOut("Subagent orchestration is not available.");
        const parsed = ListSubagentsArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for list_subagents");
        try {
          return mcpToolOk(
            redactObjectDeep(
              this.subagentManager.listSubagents(lease.sessionId, {
                includeClosed: parsed.data.includeClosed,
              }),
              this.redactContext,
            ),
          );
        } catch (err) {
          return errOut(err instanceof Error ? err.message : String(err));
        }
      }

      case "read_subagent": {
        if (lease.isSubagent) return errOut("Muse subagent cannot spawn or manage nested subagents.");
        if (!this.subagentManager) return errOut("Subagent orchestration is not available.");
        const parsed = ReadSubagentArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for read_subagent");
        try {
          return mcpToolOk(
            redactObjectDeep(
              this.subagentManager.readSubagent({ sessionId: lease.sessionId }, parsed.data),
              this.redactContext,
            ),
          );
        } catch (err) {
          return errOut(err instanceof Error ? err.message : String(err));
        }
      }

      case "stop_subagent": {
        if (lease.isSubagent) return errOut("Muse subagent cannot spawn or manage nested subagents.");
        if (!this.subagentManager) return errOut("Subagent orchestration is not available.");
        const parsed = SubagentIdArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for stop_subagent");
        try {
          return mcpToolOk(
            redactObjectDeep(
              await this.subagentManager.stopSubagent({ sessionId: lease.sessionId }, parsed.data.subagentId),
              this.redactContext,
            ),
          );
        } catch (err) {
          return errOut(err instanceof Error ? err.message : String(err));
        }
      }

      case "close_subagent": {
        if (lease.isSubagent) return errOut("Muse subagent cannot spawn or manage nested subagents.");
        if (!this.subagentManager) return errOut("Subagent orchestration is not available.");
        const parsed = SubagentIdArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut("Invalid args for close_subagent");
        try {
          return mcpToolOk(
            redactObjectDeep(
              await this.subagentManager.closeSubagent({ sessionId: lease.sessionId }, parsed.data.subagentId),
              this.redactContext,
            ),
          );
        } catch (err) {
          return errOut(err instanceof Error ? err.message : String(err));
        }
      }

      default:
        return errOut(`Unknown tool: ${name}`);
    }
  }
}

let defaultMuseService: MuseService | null = null;

export function setDefaultMuseService(service: MuseService): void {
  defaultMuseService = service;
}

export function getDefaultMuseService(): MuseService | null {
  return defaultMuseService;
}

export function registerMuse(app: Hono): void {
  if (!defaultMuseService) {
    defaultMuseService = new MuseService();
  }
  defaultMuseService.registerApiRoutes(app);
}

export async function runMuse(input: MuseRunInput): Promise<{ threadId: string | null }> {
  if (!defaultMuseService) {
    defaultMuseService = new MuseService({ sf: input.sf });
  }
  return defaultMuseService.runTurn(input);
}
