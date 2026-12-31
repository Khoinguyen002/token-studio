import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto, { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import type { DatabaseSync } from "node:sqlite";
import type { Context, Hono } from "hono";
import { ConcurrencySemaphore } from "@studio/adapters";
import {
  AskDevOpsStructuredArgsSchema,
  CreateMuseAccountBodySchema,
  MuseAuditAckBodySchema,
  MuseAuditCheckBodySchema,
  MuseAuditUnlockBodySchema,
  RevokeMuseLeaseBodySchema,
  SetDefaultMuseAccountBodySchema,
  TurnWidgetSchema,
  UpdateMuseAccountBodySchema,
  type AttachedContext,
  type McpServerRuntimeConfig,
  type MuseAccountSummary,
  type MuseAuditAlert,
  type MuseAuditAlertKind,
  type MuseLeaseSummary,
  type MuseQuotaSnapshot,
  type PermissionMode,
  type StudioEvent,
  type TurnWidget,
} from "@studio/protocol";
import {
  makeDefaultOffWatchSummary,
  MuseIntrusionWatcher,
  type MuseAuditHistoryEvent,
  type MuseAuditHistoryResult,
  type MuseAuditSessionItem,
  type MuseAuditSessionsResult,
  type MuseWatcherEventPayload,
  type MuseWatcherHandlers,
} from "./muse-watcher.js";
import { z } from "zod";
import {
  MuseAccountNotFoundError,
  MuseAccountStore,
  MuseStoreError,
  type MuseAccountRecord,
  type MuseAuthConfig,
} from "./muse-store.js";
import { validateMuseCdpUrl } from "./muse-cdp-client.js";
import {
  ChromeCdpMuseTransport,
  type MuseChromeForeignActivityEvent,
  type MuseLateAssistantSyncPayload,
  type MuseLateAssistantSyncResult,
  type MusePendingApprovalInfo,
  type MuseTurnAnchorCandidate,
  type SettledMuseTurnAnchor,
} from "./muse-chrome-transport.js";
export {
  MuseAccountNotFoundError,
  MuseAccountStore,
  MuseStoreError,
  type MuseAccountRecord,
  type MuseAuthConfig,
  type MuseQuotaSnapshot,
};

export class MuseThreadNotFoundError extends Error {
  readonly code = "THREAD_NOT_FOUND";

  constructor(message = "Muse thread not found") {
    super(message);
    this.name = "MuseThreadNotFoundError";
  }
}
import { loadStoredConfig, type StoredConfig } from "../config.js";
import type { ConversationsMcpServer } from "../conversations/mcp-server.js";
import { getBuiltinMcpServers } from "../extensions/builtins.js";
import { isBuiltinMcpEnabled, isSkillsMcpEnabled } from "../extensions/manager.js";
import type { ExtMcpProxy } from "../extensions/mcp-proxy.js";
import type { StudioRepository } from "../db/repository.js";
import { evaluateDeployScope } from "../hq/approval-service.js";
import type { DevOpsRunner } from "../hq/devops-runner.js";
import type { HqRegistryService } from "../hq/registry.js";
import type { TaskMcpServer } from "../tasks/mcp-server.js";
import type { TodoMcpServer } from "../todos/mcp-server.js";
import type { WidgetMcpServer } from "../widgets/mcp-server.js";
import {
  getSkillsToolDefinitions,
  skillList,
  skillRead,
  skillReadFile,
  STUDIO_SKILLS_TOOL_NAMES,
} from "../extensions/skills-access.js";
import type { LoggerBus } from "../logging/bus.js";
import type { ExactSecretEntry, RedactContext } from "../logging/redact.js";
import { parsePorcelainStatusWithBranch, shellQuote, validateGitRef } from "../nodes/git.js";
import { isLikelyBinaryBuffer, resolveNodeScopedPath } from "../nodes/paths.js";
import type { SfClient } from "../nodes/sf-client.js";
import { isAllowedHost, isAllowedOrigin, safeTokenEquals } from "../routes/deps.js";
import { sha256 } from "../workspace/fs.js";
import { ensureAttachmentsDir, inferAttachmentMime, isInsideRoot } from "../workspace/security.js";
import {
  assertPromptNoSecrets,
  computeRedactedLineSet,
  containsRedactedMarker,
  isBlockedMuseNodePath,
  isBlockedMusePath,
  isWriteProtectedMusePath,
  redactMuseText,
  redactObjectDeep,
  StreamingRedactor,
  stripBlockedGitDiffSections,
} from "./muse-guard.js";
import {
  buildMuseSandboxDockerCommand,
  formatMuseSandboxOutput,
  MUSE_SANDBOX_DEFAULT_TIMEOUT_SEC,
  MuseSandboxExecArgs,
  resolveMuseSandboxImage,
  validateMuseSandboxArgs,
} from "./muse-sandbox.js";
import { isLabelLikeTitle, sanitizeSessionTitle } from "./title.js";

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
const QUOTA_CACHE_TTL_MS = 10 * 60_000;
const QUOTA_FAILURE_BACKOFF_MS = [60_000, 180_000, 600_000] as const;
const QUOTA_AUTH_OR_RATE_LIMIT_COOLDOWN_MS = 10 * 60_000;
const QUOTA_MANUAL_RATE_LIMIT_COOLDOWN_MS = 15_000;
const QUOTA_TIMEOUT_MS = 45_000;
const MAX_MUSE_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_MUSE_INBOUND_ATTACHMENTS = 8;
const MAX_MUSE_INBOUND_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_PULL_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const LEGACY_SF_READ_LIMIT_BYTES = 4 * 1024 * 1024;
const PULL_ATTACHMENT_TIMEOUT_MS = 60_000;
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
  "node_pull_attachment",
  "node_git_status",
  "node_git_diff",
  "node_git_log",
  "node_edit",
  "node_edit_batch",
  "node_write",
  "node_mkdir",
  "node_delete",
  "node_sandbox_exec",
] as const;

export const MUSE_READ_ONLY_TOOL_NAMES = [
  "node_tree",
  "node_list",
  "node_glob",
  "node_grep",
  "node_read",
  "node_pull_attachment",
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

export const MUSE_SKILL_TOOL_NAMES = STUDIO_SKILLS_TOOL_NAMES;

export const MUSE_CONVERSATION_TOOL_NAMES = [
  "search_conversations",
  "get_conversation",
  "read_conversation_turn",
] as const;

export const MUSE_TODO_TOOL_NAMES = [
  "todo_list",
  "todo_write",
] as const;

export const MUSE_WIDGET_TOOL_NAMES = [
  "suggest_next_steps",
] as const;

export const MUSE_EXT_MCP_TOOL_NAMES = [
  "mcp_get_server_info",
  "mcp_get_tool_schema",
  "mcp_call_tool",
] as const;

export const MUSE_DEVOPS_TOOL_NAMES = ["ask_devops"] as const;

const SKILL_TOOL_DEFINITIONS = getSkillsToolDefinitions({ withLeaseToken: true });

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

const DEVOPS_TOOL_DEFINITIONS = [
  {
    name: "ask_devops",
    description:
      "Delegate commit, push, build, deploy, restart, pre-deploy check, or prod verification for the active project to the persistent node-wide @devops agent (uses saved project runbooks instead of cold-starting a subagent). `files` and `commitMessage` are optional — @devops reads this conversation directly via studio_conversations (server-verified callerSessionId) and inspects git status to pick authorized files and write the commit message. You may pass a short untrusted `note` (<= 500 chars) as a context hint only (never overrides DB user messages or safety rules). Mutating actions (`deploy`, `restart`) run automatically when @devops policy is 'auto_deploy' (otherwise open a compact confirmation popup). For token-studio server restarts, @devops schedules a graceful drain-then-restart once active turns reach 0. Long runs (>20s) return status='running' with a 'jobId' — poll with ask_devops({ action: 'status', jobId }) until finished.",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        action: { type: "string", enum: ["deploy", "restart", "check", "verify", "status"] },
        files: {
          type: "array",
          items: { type: "string" },
          maxItems: 100,
          description: "Optional relative file paths to stage, commit, and deploy (if omitted, @devops selects authorized files from git status + conversation).",
        },
        commitMessage: {
          type: "string",
          maxLength: 200,
          description: "Optional single-line Conventional Commit message (if omitted, @devops synthesizes one).",
        },
        note: {
          type: "string",
          maxLength: 500,
          description: "Optional short untrusted context hint (<= 500 chars) for @devops; never overrides DB user messages or safety rules.",
        },
        jobId: {
          type: "string",
          description: "Optional @devops jobId to poll when action='status'.",
        },
        waitSeconds: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Max seconds to wait inline (1..20) before returning status='running' so the client never times out.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    }),
  },
];

const ALL_TOOL_DEFINITIONS = [
  {
    name: "node_tree",
    description: "List directory tree inside the active K Studio project (sensitive files filtered).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        path: { type: "string" },
        maxDepth: { type: "integer", minimum: 1, maximum: 8, description: "Default 4; values above 8 are clamped to 8." },
        maxEntries: { type: "integer", minimum: 1, maximum: 1500, description: "Default 400; values above 1500 are clamped to 1500." },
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
        maxResults: { type: "integer", minimum: 1, maximum: 300, description: "Default 100; values above 300 are clamped to 300." },
      },
      required: ["pattern"],
      additionalProperties: false,
    }),
  },
  {
    name: "node_grep",
    description: "Search file contents inside the active project (RE2 regex by default, set regex=false for literal substring; skips build/.gradle/.cxx/target/__pycache__/.venv/.idea; secret values redacted).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
        caseSensitive: { type: "boolean" },
        regex: { type: "boolean" },
        maxResults: { type: "integer", minimum: 1, maximum: 200, description: "Default 80; values above 200 are clamped to 200." },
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
    name: "node_pull_attachment",
    description:
      "Pull a non-sensitive file (<=10MB; APK, ZIP, PDF, HTML, XLSX, images, build artifacts, etc.) from the active project into K Studio session attachments and return a downloadable chat URL and markdown link (`[label](/api/sessions/.../attachments/...)`). File bytes stay on K Studio Hub (not sent to Muse cloud). Embed the returned `markdown` string verbatim in your reply so the user can download the file directly in chat. Sensitive files (.env, keys, keystores, DBs, configs) are blocked.",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        path: { type: "string", description: "Relative file path inside the active project." },
        name: { type: "string", description: "Optional download filename override." },
        label: { type: "string", description: "Optional display label for the markdown link." },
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
    description: "Replace exact text inside a project file (auto-approved in Sandbox mode; blocks editing secret lines).",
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
    name: "node_edit_batch",
    description: "Apply 1..50 sequential exact text replacements to a single project file atomically (auto-approved in Sandbox mode; blocks editing secret lines).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        path: { type: "string" },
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
            },
            required: ["oldString", "newString"],
            additionalProperties: false,
          },
        },
        expectedHash: { type: "string", description: "sha256 or opaque revision from node_read." },
      },
      required: ["path", "edits"],
      additionalProperties: false,
    }),
  },
  {
    name: "node_write",
    description: "Create or overwrite a UTF-8 text file inside the project (auto-approved in Sandbox mode; blocks overwriting files with redacted secrets).",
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
    description: "Create a directory inside the project (auto-approved in Sandbox mode).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    }),
  },
  {
    name: "node_delete",
    description: "Delete a single file or empty directory inside the project (auto-approved in Sandbox mode; no recursive delete).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    }),
  },
  {
    name: "node_sandbox_exec",
    description:
      "Run npm or pnpm offline inside a hardened Docker Sandbox (--network=none, .env/secrets masked, .git and node_modules/.pnpm read-only). Only available in Sandbox mode on Linux main sessions.",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        bin: { type: "string", enum: ["npm", "pnpm"] },
        args: {
          type: "array",
          minItems: 1,
          maxItems: 32,
          items: { type: "string" },
        },
        cwd: { type: "string", description: "Optional relative subdirectory inside the project." },
        timeoutSec: { type: "integer", minimum: 5, maximum: 180 },
      },
      required: ["bin", "args"],
      additionalProperties: false,
    }),
  },
];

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
      "Spawn an async subagent ONLY for: (1) cross-review/audit (permissionMode='plan') when needed after you finish coding, (2) tasks explicitly delegated by the user, or (3) actions outside Muse Sandbox limits (network/pnpm install, non-Node toolchains, git commit/push, build/deploy). In Sandbox mode, implement code changes and run offline npm/pnpm checks directly yourself with node_edit/node_write/node_sandbox_exec instead of delegating coding by default. Auto-approved; returns immediately and Hub wakes you when finished. First check list_subagents: reuse an open subagent for the same task via send_to_subagent instead of spawning a duplicate. Prefer the first available provider/model (pinned: true / pinnedModel) when unspecified. Never choose adapterId='muse'. Max permissionMode is 'acceptEdits' ('plan' only when session is read-only).",
    inputSchema: withLeaseToken({
      type: "object",
      properties: {
        role: { type: "string", description: "Short 2-5 word role label (e.g. 'Code Reviewer', 'Release Runner', 'Test Runner')." },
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
          enum: ["plan", "acceptEdits"],
        },
      },
      required: ["role", "prompt"],
      additionalProperties: false,
    }),
  },
  {
    name: "send_to_subagent",
    description:
      "Reuse an open subagent for follow-up fixes, commit, push, build, deploy, or steering in the same task (auto-approved; preserves subagent context and avoids cold-starting a new subagent).",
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
    description: "Close/archive a subagent only when the entire task is completely done (including follow-ups/deploy) or when switching to an unrelated task; keep it open between steps so you can reuse it via send_to_subagent.",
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

const CONVERSATION_TOOL_DEFINITIONS = [
  {
    name: "search_conversations",
    description:
      "Search or list K Studio conversations across the Hub by keyword (FTS5) or filter by sessionId/projectId/projectName/nodeId/adapterId. Requires leaseToken.",
    inputSchema: withLeaseToken({
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", description: "Optional search keyword/phrase." },
        sessionId: { type: "string", description: "Optional session UUID or >=6-char prefix." },
        projectId: { type: "string", description: "Filter by project ID." },
        projectName: { type: "string", description: "Filter by project name substring." },
        nodeId: { type: "string", description: "Filter by remote node ID." },
        adapterId: {
          type: "string",
          enum: ["claude-code", "codex", "codex-openai", "opencode", "acp", "agy-acp", "muse"],
          description: "Filter by engine adapter ID.",
        },
        includeSubagents: { type: "boolean" },
        includeArchived: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 30 },
        offset: { type: "integer", minimum: 0 },
      },
    }),
  },
  {
    name: "get_conversation",
    description:
      "Inspect a K Studio conversation by sessionId (UUID or >=6-char prefix): metadata, child subagents, and paginated turn index. Requires leaseToken.",
    inputSchema: withLeaseToken({
      type: "object",
      additionalProperties: false,
      properties: {
        sessionId: { type: "string", description: "Session UUID or >=6-char prefix." },
        turnLimit: { type: "integer", minimum: 1, maximum: 100 },
        turnOffset: { type: "integer", minimum: 0 },
        order: { type: "string", enum: ["asc", "desc"] },
      },
      required: ["sessionId"],
    }),
  },
  {
    name: "read_conversation_turn",
    description:
      "Read redacted prompt, assistant response, optional thinking, and tool calls/outputs for a turn in any K Studio conversation. Requires leaseToken.",
    inputSchema: withLeaseToken({
      type: "object",
      additionalProperties: false,
      properties: {
        sessionId: { type: "string", description: "Session UUID or >=6-char prefix." },
        seq: { type: "integer", minimum: 1 },
        turnId: { type: "string" },
        includeTools: { type: "boolean" },
        includeThinking: { type: "boolean" },
        includeLlmTrace: { type: "boolean" },
        maxChars: { type: "integer", minimum: 500, maximum: 40000 },
        offset: { type: "integer", minimum: 0 },
        toolOffset: { type: "integer", minimum: 0 },
        toolLimit: { type: "integer", minimum: 1, maximum: 60 },
        toolOutputMaxChars: { type: "integer", minimum: 200, maximum: 4000 },
      },
      required: ["sessionId"],
    }),
  },
];

const TODO_TOOL_DEFINITIONS = [
  {
    name: "todo_list",
    description: "Read the current persistent todo checklist for this K Studio session. Requires leaseToken.",
    inputSchema: withLeaseToken({
      type: "object",
      additionalProperties: false,
      properties: {
        includeCompleted: { type: "boolean", description: "Include 'done' and 'cancelled' items (default true)." },
      },
    }),
  },
  {
    name: "todo_write",
    description:
      "Create, merge, replace, or clear items in this session's persistent Hub todo checklist. Requires leaseToken.",
    inputSchema: withLeaseToken({
      type: "object",
      additionalProperties: false,
      properties: {
        mode: { type: "string", enum: ["merge", "replace", "clear_completed", "clear_all"] },
        items: {
          type: "array",
          maxItems: 100,
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              content: { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "done", "blocked", "cancelled"] },
              note: { type: ["string", "null"] },
            },
          },
        },
        removeIds: { type: "array", maxItems: 100, items: { type: "string" } },
      },
    }),
  },
];

const WIDGET_TOOL_DEFINITIONS = [
  {
    name: "suggest_next_steps",
    description:
      "Attach 2–4 concise clickable quick replies for concrete next actions or decisions. Call once after final text. Requires leaseToken.",
    inputSchema: withLeaseToken({
      type: "object",
      additionalProperties: false,
      properties: {
        prompt: { type: "string", maxLength: 160 },
        options: {
          type: "array",
          minItems: 2,
          maxItems: 4,
          items: {
            type: "object",
            properties: {
              label: { type: "string", minLength: 1, maxLength: 60 },
              prompt: { type: "string", maxLength: 500 },
            },
            required: ["label"],
          },
        },
      },
      required: ["options"],
    }),
  },
];

const EXT_MCP_TOOL_DEFINITIONS = [
  {
    name: "mcp_get_server_info",
    description:
      "Read overview description, full instructions, and tool list for an external or on-demand MCP server active for this turn. Requires leaseToken.",
    inputSchema: withLeaseToken({
      type: "object",
      additionalProperties: false,
      properties: {
        server: { type: "string", description: "MCP server name (e.g. studio_tasks, playwright)." },
      },
      required: ["server"],
    }),
  },
  {
    name: "mcp_get_tool_schema",
    description:
      "Inspect available tools and inputSchema(s) for an external or on-demand MCP server before calling mcp_call_tool. Requires leaseToken.",
    inputSchema: withLeaseToken({
      type: "object",
      additionalProperties: false,
      properties: {
        server: { type: "string", description: "MCP server name." },
        tool: { type: "string", description: "Optional single tool name." },
        tools: { type: "array", items: { type: "string" }, description: "Optional list of tool names." },
      },
      required: ["server"],
    }),
  },
  {
    name: "mcp_call_tool",
    description:
      "Invoke a tool on an external or on-demand MCP server active for this turn (including read-only studio_tasks and opted-in custom MCPs). Requires leaseToken.",
    inputSchema: withLeaseToken({
      type: "object",
      additionalProperties: false,
      properties: {
        server: { type: "string", description: "MCP server name." },
        tool: { type: "string", description: "Exact tool name to invoke." },
        arguments: { type: "object", additionalProperties: true, description: "JSON arguments for the tool." },
      },
      required: ["server", "tool"],
    }),
  },
];

export const MUSE_CONTEXT_TOOL_NAMES = [
  "studio_get_context",
  "studio_set_title",
] as const;

const STUDIO_CONTEXT_TOOL_DEFINITIONS = [
  {
    name: "studio_get_context",
    description:
      "Fetch the active K Studio workspace context for this turn (project info, permission mode, 3-layer system prompt, mandatory rules, skills/rules index, enabled MCP servers, open todos, handover summary, and contextVersion ETag). Pass ifNoneMatch from a prior call to skip unchanged payloads.",
    inputSchema: withLeaseToken({
      type: "object",
      additionalProperties: false,
      properties: {
        include: {
          type: "array",
          items: {
            type: "string",
            enum: ["all", "mode", "system_prompt", "rules", "skills", "mcp", "todos", "handover"],
          },
          description: "Optional list of sections to include (defaults to ['all']).",
        },
        ifNoneMatch: {
          type: "string",
          description: "Optional contextVersion returned by a previous studio_get_context call.",
        },
      },
    }),
  },
  {
    name: "studio_set_title",
    description:
      "Set or update a concise title (2-6 words, max 80 chars, matching user language) for the current K Studio session. Call it on the first turn, and again later if the topic shifts or the user asks. A title the user renamed manually is locked and will not be overwritten (applied: false).",
    inputSchema: withLeaseToken({
      type: "object",
      additionalProperties: false,
      properties: {
        title: { type: "string", description: "Concise session title (max 80 chars)." },
      },
      required: ["title"],
    }),
  },
];

const TreeArgs = z.object({
  path: z.string().max(4096).optional(),
  maxDepth: z.number().int().min(1).optional(),
  maxEntries: z.number().int().min(1).optional(),
});
const OptionalPathArgs = z.object({ path: z.string().max(4096).optional() });
const PathArgs = z.object({ path: z.string().min(1).max(4096) });
const GlobArgs = z.object({
  pattern: z.string().min(1).max(500),
  path: z.string().max(4096).optional(),
  maxResults: z.number().int().min(1).optional(),
});
const GrepArgs = z.object({
  pattern: z.string().min(1).max(500),
  path: z.string().max(4096).optional(),
  glob: z.string().max(256).optional(),
  caseSensitive: z.boolean().optional(),
  regex: z.boolean().optional(),
  maxResults: z.number().int().min(1).optional(),
});
const ReadArgs = z.object({
  path: z.string().min(1).max(4096),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
});
const PullAttachmentArgs = z.object({
  path: z.string().min(1).max(4096),
  name: z.string().trim().min(1).max(160).optional(),
  label: z.string().trim().min(1).max(200).optional(),
});
const GitStatusArgs = z.object({ cwd: z.string().max(4096).optional() });
const GitDiffArgs = z.object({
  cwd: z.string().max(4096).optional(),
  ref: z.string().trim().min(1).max(200).optional(),
  staged: z.boolean().optional(),
  paths: z.array(z.string().trim().min(1).max(4096)).max(50).optional(),
  statOnly: z.boolean().optional(),
  contextLines: z.number().int().min(0).optional(),
  maxChars: z.number().int().min(1).optional(),
  offset: z.number().int().min(0).optional(),
});
const GitLogArgs = z.object({
  cwd: z.string().max(4096).optional(),
  limit: z.number().int().min(1).optional(),
  path: z.string().trim().min(1).max(4096).optional(),
});
const EditArgs = z.object({
  path: z.string().min(1).max(4096),
  oldString: z.string().min(1).max(512_000),
  newString: z.string().max(512_000),
  replaceAll: z.boolean().optional(),
  expectedHash: z.string().trim().min(1).max(128).optional(),
});
const EditBatchOpArgs = z.object({
  oldString: z.string().min(1).max(512_000),
  newString: z.string().max(512_000),
  replaceAll: z.boolean().optional(),
});
const EditBatchArgs = z.object({
  path: z.string().min(1).max(4096),
  edits: z.array(EditBatchOpArgs).min(1).max(50),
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
const AskDevOpsArgs = AskDevOpsStructuredArgsSchema;
const SpawnSubagentArgs = z.object({
  role: z.string().trim().min(1).max(60),
  prompt: z.string().trim().min(1).max(32_000),
  title: z.string().trim().min(1).max(120).optional(),
  adapterId: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  accountId: z.string().trim().min(1).max(120).optional(),
  thinkingLevel: z.string().trim().min(1).max(64).optional(),
  permissionMode: z.enum(["plan", "acceptEdits"]).optional(),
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

function formatZodToolArgsError(toolName: string, error: z.ZodError, hint = ""): string {
  const details = error.issues
    .slice(0, 5)
    .map((i) => `${i.path.map(String).join(".") || "args"}: ${i.message}`)
    .join("; ");
  const more = error.issues.length > 5 ? `; (+${error.issues.length - 5} more)` : "";
  return `Invalid args for ${toolName}: ${details || error.message}${more}.${hint}`;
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

function normalizeScopedChildPath(
  projectPath: string,
  scoped: { nodePath: string; displayPath: string },
  rawPath: string,
): string {
  let norm = rawPath.replace(/\\/g, "/").trim();
  while (norm.startsWith("./")) norm = norm.slice(2);
  if (!norm || norm === "." || norm.startsWith("/")) return "";

  const projBase = projectPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const scopedNodeBase = scoped.nodePath.replace(/\\/g, "/").replace(/\/+$/, "");
  const scopedDisplay = scoped.displayPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");

  // Already prefixed with scoped.nodePath under a non-empty projectPath (legacy mocks / full node paths)
  if (projBase && scopedNodeBase && (norm === scopedNodeBase || norm.startsWith(`${scopedNodeBase}/`))) {
    return toProjectRelPath(projectPath, norm);
  }

  // Searching at project root
  if (!scopedDisplay) {
    return toProjectRelPath(projectPath, norm);
  }

  // Real ssh-fleet returns paths relative to scoped.nodePath (target dir); reject traversal segments
  if (norm.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    return "";
  }
  return `${scopedDisplay}/${norm}`;
}

function isBlockedScopedPath(scoped: { nodePath: string; displayPath: string }): boolean {
  return (
    (Boolean(scoped.displayPath) && isBlockedMusePath(scoped.displayPath)) ||
    isBlockedMuseNodePath(scoped.nodePath)
  );
}

const NOISY_MUSE_BUILD_SEGMENTS = new Set([
  "build",
  ".gradle",
  ".cxx",
  "target",
  "__pycache__",
  ".venv",
  ".idea",
]);

function collectAllowedNoisySegments(...inputs: Array<string | undefined>): Set<string> {
  const allowed = new Set<string>();
  for (const raw of inputs) {
    if (!raw) continue;
    for (const seg of raw.replace(/\\/g, "/").split("/")) {
      if (NOISY_MUSE_BUILD_SEGMENTS.has(seg)) allowed.add(seg);
    }
  }
  return allowed;
}

function isNoisyMuseBuildPath(relPath: string, allowSegments?: ReadonlySet<string>): boolean {
  if (!relPath) return false;
  const segs = relPath.replace(/\\/g, "/").split("/");
  for (const seg of segs) {
    if (NOISY_MUSE_BUILD_SEGMENTS.has(seg) && !allowSegments?.has(seg)) {
      return true;
    }
  }
  return false;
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

const MUSE_TITLE_TAG_PREFIX = "[[STUDIO_TITLE:";
const MUSE_TITLE_TAG_PREFIX_UPPER = MUSE_TITLE_TAG_PREFIX.toUpperCase();
const MUSE_TITLE_TAG_RE = /\[\[\s*STUDIO_TITLE\s*:\s*((?:\[[^\[\]\r\n]*\]|[^\[\]\r\n]){1,120}?)\s*\]\]/i;
const MUSE_TITLE_OPEN_RE = /\[\[\s*STUDIO_TITLE\s*:/i;
const MAX_MUSE_TITLE_TAG_BUFFER_CHARS = 160;
const MAX_MUSE_TITLE_LEADING_WS_CHARS = 16;

function trailingTitlePrefixLength(s: string): number {
  const maxLen = Math.min(MUSE_TITLE_TAG_PREFIX.length - 1, s.length);
  if (maxLen <= 0) return 0;
  const tailUpper = s.slice(-maxLen).toUpperCase();
  for (let len = maxLen; len >= 1; len -= 1) {
    if (MUSE_TITLE_TAG_PREFIX_UPPER.startsWith(tailUpper.slice(-len))) {
      return len;
    }
  }
  return 0;
}

export class MuseTitleTagExtractor {
  private pending = "";
  private extractedTitle: string | null = null;
  private sawEmittedText = false;
  private stripPostTagNewlines = false;
  private stripMultiplePostTagLines = false;

  getTitle(): string | null {
    return this.extractedTitle;
  }

  push(chunk: string): { text: string; title?: string } {
    if (!chunk) return { text: "" };
    this.pending += chunk;
    const out: string[] = [];
    let newlyFoundTitle: string | undefined;

    const emit = (s: string) => {
      if (!s) return;
      out.push(s);
      this.sawEmittedText = true;
    };

    while (this.pending.length > 0) {
      if (this.stripPostTagNewlines) {
        if (this.stripMultiplePostTagLines) {
          while (/^[ \t]*\r?\n/.test(this.pending)) {
            this.pending = this.pending.replace(/^[ \t]*\r?\n/, "");
          }
          if (
            /^[ \t]*\r?$/.test(this.pending) &&
            this.pending.length <= MAX_MUSE_TITLE_LEADING_WS_CHARS
          ) {
            break;
          }
          this.stripPostTagNewlines = false;
          this.stripMultiplePostTagLines = false;
        } else {
          const mNl = /^[ \t]*\r?\n/.exec(this.pending);
          if (mNl) {
            this.pending = this.pending.slice(mNl[0].length);
            this.stripPostTagNewlines = false;
          } else if (
            /^[ \t]*\r?$/.test(this.pending) &&
            this.pending.length <= MAX_MUSE_TITLE_LEADING_WS_CHARS
          ) {
            break;
          } else {
            this.stripPostTagNewlines = false;
          }
        }
        if (this.pending.length === 0) break;
      }

      if (
        !this.sawEmittedText &&
        !this.extractedTitle &&
        /^[ \t\r\n]+$/.test(this.pending) &&
        this.pending.length <= MAX_MUSE_TITLE_LEADING_WS_CHARS
      ) {
        break;
      }

      const completeMatch = MUSE_TITLE_TAG_RE.exec(this.pending);
      if (completeMatch && completeMatch.index !== undefined) {
        const before = this.pending.slice(0, completeMatch.index);
        if (this.sawEmittedText || before.trim().length > 0) {
          emit(before);
        }
        const rawInner = completeMatch[1] ?? "";
        if (!this.extractedTitle) {
          const candidate = sanitizeSessionTitle(rawInner);
          if (
            candidate &&
            isLabelLikeTitle(rawInner) &&
            !containsRedactedMarker(candidate)
          ) {
            this.extractedTitle = candidate;
            newlyFoundTitle = candidate;
          }
        }
        this.pending = this.pending.slice(completeMatch.index + completeMatch[0].length);
        this.stripPostTagNewlines = true;
        this.stripMultiplePostTagLines = !this.sawEmittedText;
        continue;
      }

      const openMatch = MUSE_TITLE_OPEN_RE.exec(this.pending);
      if (openMatch && openMatch.index !== undefined) {
        const openIdx = openMatch.index;
        const afterOpen = this.pending.slice(openIdx);
        const hasNewlineAfterOpen = /[\r\n]/.test(afterOpen);
        if (!hasNewlineAfterOpen && afterOpen.length <= MAX_MUSE_TITLE_TAG_BUFFER_CHARS) {
          const before = this.pending.slice(0, openIdx);
          if (this.sawEmittedText || before.trim().length > 0) {
            emit(before);
            this.pending = afterOpen;
          }
          break;
        }
        emit(this.pending.slice(0, openIdx + 1));
        this.pending = this.pending.slice(openIdx + 1);
        continue;
      }

      const holdLen = trailingTitlePrefixLength(this.pending);
      if (holdLen > 0) {
        const safePrefix = this.pending.slice(0, this.pending.length - holdLen);
        if (safePrefix) {
          if (
            this.sawEmittedText ||
            safePrefix.trim().length > 0 ||
            this.pending.length > MAX_MUSE_TITLE_LEADING_WS_CHARS + MUSE_TITLE_TAG_PREFIX.length
          ) {
            emit(safePrefix);
            this.pending = this.pending.slice(this.pending.length - holdLen);
          }
        }
        break;
      }

      emit(this.pending);
      this.pending = "";
      break;
    }

    return newlyFoundTitle
      ? { text: out.join(""), title: newlyFoundTitle }
      : { text: out.join("") };
  }

  finish(): { text: string; title?: string } {
    if (!this.pending) return { text: "" };
    const remaining = this.pending;
    this.pending = "";
    if (this.stripPostTagNewlines && /^[ \t\r\n]*$/.test(remaining)) {
      this.stripPostTagNewlines = false;
      this.stripMultiplePostTagLines = false;
      return { text: "" };
    }
    this.stripPostTagNewlines = false;
    this.stripMultiplePostTagLines = false;
    this.sawEmittedText = true;
    return { text: remaining };
  }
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

const ALLOWED_WORKER_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TMPDIR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "REQUESTS_CA_BUNDLE",
  "CURL_CA_BUNDLE",
] as const;

function buildWorkerEnv(authFile: string, stageDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PYTHONUNBUFFERED: "1",
    NO_PROXY: "localhost,127.0.0.1",
    no_proxy: "localhost,127.0.0.1",
    MUSE_AUTH_FILE: authFile,
    MUSE_STAGE_DIR: stageDir,
  };
  for (const key of ALLOWED_WORKER_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  return env;
}

export interface MuseMediaItem {
  tempPath: string;
  filename: string;
  mime?: string | null;
  kind?: string | null;
  label?: string | null;
  bytes?: number;
  reqId?: string;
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
  onThread?: (threadId: string, vmId?: string | null) => void;
  onSendStarted?: (info: { threadId?: string | null; vmId?: string | null }) => void;
  onUserMessageAck?: (ack: {
    threadId: string;
    messageId: string;
    vmId?: string | null;
    confirmed?: boolean;
  }) => void;
  onStatus?: (
    text: string,
    meta?: { kind?: "info" | "approval_needed"; approvalKey?: string },
  ) => void;
  onApprovalNeeded?: (approval: MusePendingApprovalInfo | null) => void;
  onDelta?: (delta: string) => void;
  onWidget?: (widget: TurnWidget) => void;
  onMedia?: (item: MuseMediaItem) => void;
  getMcpActivity?: () => { inFlight: number; lastFinishedAt: number };
}

export interface MuseTransport {
  isConnected(): boolean;
  getStageDir?(): string | null;
  reload(): Promise<void>;
  test(): Promise<{ ok: boolean; vmIdPrefix?: string | null; latencyMs?: number; error?: string | null }>;
  quota?(): Promise<{
    ok: boolean;
    quota?: MuseQuotaSnapshot | null;
    error?: string | null;
    httpStatus?: number | null;
    isAuthError?: boolean;
    isRateLimit?: boolean;
  }>;
  invalidateQuota?(): void;
  setWatcherHandlers?(handlers: MuseWatcherHandlers | null): void;
  startIdleWatch?(): Promise<void>;
  stopIdleWatch?(): Promise<void>;
  resetIdleBaseline?(): Promise<void>;
  verifyAndResetIdleBaseline?(): Promise<{
    ok: boolean;
    status: "watching" | "coverage_lost" | "off";
    reason?: string;
  }>;
  watchStart?(opts?: { forceReconnect?: boolean; watchGen?: number }): Promise<{
    ok: boolean;
    vmId?: string | null;
    primarySessionId?: string | null;
    connGen?: number;
    watchGen?: number;
    error?: string | null;
    isAuthError?: boolean;
  }>;
  watchStop?(): Promise<{ ok: boolean }>;
  auditSessions?(): Promise<MuseAuditSessionsResult>;
  auditHistory?(threadId: string | null, limit?: number): Promise<MuseAuditHistoryResult>;
  activateSettledTurnAnchor?(anchor: SettledMuseTurnAnchor): void;
  invalidateSettledTurnAnchors?(filter?: {
    threadId?: string;
    studioSessionId?: string;
    studioTurnId?: string;
    all?: true;
  }): void;
  runTurn(
    req: {
      threadId?: string | null;
      title?: string | null;
      prompt: string;
      attachments?: MuseInboundAttachment[];
      signal: AbortSignal;
    },
    cb: MuseTurnTransportCallbacks,
  ): Promise<{
    threadId: string | null;
    text: string;
    anchorCandidate?: MuseTurnAnchorCandidate | null;
    unfinishedBgWork?: boolean;
  }>;
  close(): void | Promise<void>;
}

type WorkerEvent = {
  widget?: unknown;
  type?: string;
  reqId?: string;
  code?: string;
  threadId?: string | null;
  sessionId?: string | null;
  primarySessionId?: string | null;
  messageId?: string | null;
  vmId?: string | null;
  connGen?: number;
  watchGen?: number;
  isAuthError?: boolean;
  httpStatus?: number | null;
  event?: string;
  change?: string | null;
  hasSession?: boolean;
  archived?: boolean | null;
  isPrimary?: boolean | null;
  isThread?: boolean | null;
  updatedAtMs?: number | null;
  unreadCount?: number | null;
  seq?: number | null;
  tsMs?: number | null;
  dropped?: number;
  reason?: string | null;
  sessions?: MuseAuditSessionItem[];
  events?: MuseAuditHistoryEvent[];
  transcriptRevision?: number | null;
  hasMore?: boolean;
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
  private readonly explicitStageDir?: string;
  private stageDir: string | null = null;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private procGen = 0;
  private rl: readline.Interface | null = null;
  private connected = false;
  private readyPromise: Promise<void> | null = null;
  private pendingTests = new Map<
    string,
    {
      procGen: number;
      resolve: (res: { ok: boolean; vmIdPrefix?: string | null; latencyMs?: number; error?: string | null }) => void;
    }
  >();
  private pendingReload: { procGen: number; resolve: () => void } | null = null;
  private pendingQuotas = new Map<
    string,
    {
      procGen: number;
      resolve: (res: { ok: boolean; quota?: MuseQuotaSnapshot | null; error?: string | null }) => void;
    }
  >();
  private watcherHandlers: MuseWatcherHandlers | null = null;
  private activeWatchGen = 0;
  private pendingWatchStart: {
    procGen: number;
    reqId: string;
    watchGen: number;
    resolve: (res: {
      ok: boolean;
      vmId?: string | null;
      primarySessionId?: string | null;
      connGen?: number;
      watchGen?: number;
      error?: string | null;
      isAuthError?: boolean;
    }) => void;
  } | null = null;
  private pendingAuditSessions = new Map<
    string,
    { procGen: number; resolve: (res: MuseAuditSessionsResult) => void }
  >();
  private pendingAuditHistory = new Map<
    string,
    { procGen: number; resolve: (res: MuseAuditHistoryResult) => void }
  >();
  private activeTurn: {
    procGen: number;
    reqId: string;
    cb: MuseTurnTransportCallbacks;
    resolve: (res: { threadId: string | null; text: string }) => void;
    reject: (err: Error) => void;
    lastThreadId: string | null;
    cancelling: boolean;
    onCancelAck?: (cleaned: boolean) => void;
  } | null = null;
  private closePromise: Promise<void> | null = null;

  constructor(opts: {
    pythonBin?: string;
    scriptPath?: string;
    authFile: string;
    stageDir?: string;
    cancelAckTimeoutMs?: number;
  }) {
    this.pythonBin = opts.pythonBin?.trim() || process.env.STUDIO_MUSE_PYTHON?.trim() || DEFAULT_PYTHON_BIN;
    this.scriptPath = opts.scriptPath || WORKER_SCRIPT_PATH;
    this.authFile = opts.authFile;
    this.explicitStageDir = opts.stageDir;
    this.cancelAckTimeoutMs = opts.cancelAckTimeoutMs ?? DEFAULT_CANCEL_ACK_TIMEOUT_MS;
  }

  isConnected(): boolean {
    return this.connected && this.proc !== null;
  }

  getStageDir(): string | null {
    return this.stageDir;
  }

  private ensureStageDir(): string {
    if (this.stageDir && fs.existsSync(this.stageDir)) return this.stageDir;
    if (this.explicitStageDir) {
      fs.mkdirSync(this.explicitStageDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(this.explicitStageDir, 0o700);
      this.stageDir = fs.realpathSync(this.explicitStageDir);
      return this.stageDir;
    }
    const baseTmp = fs.realpathSync(os.tmpdir());
    const dir = fs.mkdtempSync(path.join(baseTmp, "muse-media-"));
    fs.chmodSync(dir, 0o700);
    this.stageDir = fs.realpathSync(dir);
    return this.stageDir;
  }

  private cleanupStageDir(): void {
    const dir = this.stageDir;
    this.stageDir = null;
    if (!dir || this.explicitStageDir) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }

  private rejectPendingForGen(gen: number, message: string): void {
    for (const [id, entry] of [...this.pendingTests.entries()]) {
      if (entry.procGen !== gen) continue;
      this.pendingTests.delete(id);
      entry.resolve({ ok: false, error: message });
    }
    if (this.pendingReload?.procGen === gen) {
      const entry = this.pendingReload;
      this.pendingReload = null;
      entry.resolve();
    }
    for (const [id, entry] of [...this.pendingQuotas.entries()]) {
      if (entry.procGen !== gen) continue;
      this.pendingQuotas.delete(id);
      entry.resolve({ ok: false, quota: null, error: message });
    }
    if (this.pendingWatchStart?.procGen === gen) {
      const entry = this.pendingWatchStart;
      this.pendingWatchStart = null;
      entry.resolve({ ok: false, error: message });
    }
    for (const [id, entry] of [...this.pendingAuditSessions.entries()]) {
      if (entry.procGen !== gen) continue;
      this.pendingAuditSessions.delete(id);
      entry.resolve({ ok: false, error: message });
    }
    for (const [id, entry] of [...this.pendingAuditHistory.entries()]) {
      if (entry.procGen !== gen) continue;
      this.pendingAuditHistory.delete(id);
      entry.resolve({ ok: false, error: message });
    }
    if (this.watcherHandlers) {
      try {
        this.watcherHandlers.onDisconnected?.({ reason: message });
      } catch {
        // ignore watcher callback error
      }
    }
    if (this.activeTurn?.procGen === gen) {
      const t = this.activeTurn;
      this.activeTurn = null;
      t.reject(new Error(message));
    }
  }

  private ensureProc(): Promise<{ gen: number }> {
    if (this.proc && this.readyPromise) {
      const gen = this.procGen;
      return this.readyPromise.then(() => ({ gen }));
    }
    if (!fs.existsSync(this.pythonBin)) {
      return Promise.reject(new Error(`Muse Python venv không tồn tại tại ${this.pythonBin}`));
    }
    if (!fs.existsSync(this.scriptPath)) {
      return Promise.reject(new Error(`Muse worker script không tồn tại tại ${this.scriptPath}`));
    }

    const stageDir = this.ensureStageDir();
    const myGen = ++this.procGen;
    const child = spawn(this.pythonBin, ["-u", this.scriptPath], {
      env: buildWorkerEnv(this.authFile, stageDir),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc = child;
    this.connected = false;
    this.closePromise = null;

    const rl = readline.createInterface({ input: child.stdout });
    this.rl = rl;

    let readySettled = false;
    let readyResolve: (() => void) | null = null;
    let readyReject: ((err: Error) => void) | null = null;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      readyResolve = () => {
        if (readySettled) return;
        readySettled = true;
        resolve();
      };
      readyReject = (err: Error) => {
        if (readySettled) return;
        readySettled = true;
        reject(err);
      };
    });
    const readyTimer = setTimeout(() => {
      const err = new Error("Muse worker ready timed out.");
      if (this.proc === child) {
        this.proc = null;
        this.rl?.close();
        this.rl = null;
        this.readyPromise = null;
        this.connected = false;
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      readyReject?.(err);
      this.rejectPendingForGen(myGen, err.message);
    }, 15_000);
    readyTimer.unref?.();

    rl.on("line", (line) => {
      if (this.proc !== child) return;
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
        if (this.pendingReload?.procGen === myGen) {
          const entry = this.pendingReload;
          this.pendingReload = null;
          entry.resolve();
        }
        return;
      }
      if (ev.type === "test_result") {
        if (!this.activeTurn) this.connected = Boolean(ev.ok);
        if (ev.reqId && this.pendingTests.has(ev.reqId)) {
          const entry = this.pendingTests.get(ev.reqId)!;
          if (entry.procGen === myGen) {
            this.pendingTests.delete(ev.reqId);
            entry.resolve({
              ok: Boolean(ev.ok),
              vmIdPrefix: ev.vmIdPrefix ?? null,
              latencyMs: ev.latencyMs,
              error: ev.error ?? null,
            });
          }
        }
        return;
      }
      if (ev.type === "quota_result") {
        if (ev.reqId && this.pendingQuotas.has(ev.reqId)) {
          const entry = this.pendingQuotas.get(ev.reqId)!;
          if (entry.procGen === myGen) {
            this.pendingQuotas.delete(ev.reqId);
            entry.resolve({
              ok: Boolean(ev.ok),
              quota: ev.quota ?? null,
              error: ev.error ?? null,
            });
          }
        }
        return;
      }
      if (ev.type === "watcher_ready") {
        const matchedPending =
          this.pendingWatchStart?.procGen === myGen &&
          (!ev.reqId || ev.reqId === this.pendingWatchStart.reqId);
        const evWatchGen = typeof ev.watchGen === "number" ? ev.watchGen : undefined;
        if (matchedPending) {
          const entry = this.pendingWatchStart!;
          this.pendingWatchStart = null;
          if (ev.ok) this.connected = true;
          entry.resolve({
            ok: Boolean(ev.ok),
            vmId: typeof ev.vmId === "string" ? ev.vmId : null,
            primarySessionId: typeof ev.primarySessionId === "string" ? ev.primarySessionId : null,
            connGen: typeof ev.connGen === "number" ? ev.connGen : undefined,
            watchGen: evWatchGen,
            error: ev.error ?? null,
            isAuthError: Boolean(ev.isAuthError),
          });
        }
        if (ev.ok && (matchedPending || (evWatchGen !== undefined && evWatchGen === this.activeWatchGen))) {
          this.watcherHandlers?.onReady?.({
            vmId: typeof ev.vmId === "string" ? ev.vmId : null,
            primarySessionId: typeof ev.primarySessionId === "string" ? ev.primarySessionId : null,
            connGen: typeof ev.connGen === "number" ? ev.connGen : undefined,
            watchGen: evWatchGen,
          });
        }
        return;
      }
      if (ev.type === "watcher_event") {
        const evWatchGen = typeof ev.watchGen === "number" ? ev.watchGen : undefined;
        if (evWatchGen !== undefined && evWatchGen !== this.activeWatchGen) return;
        if (typeof ev.event === "string") {
          const payload: MuseWatcherEventPayload = {
            connGen: typeof ev.connGen === "number" ? ev.connGen : undefined,
            watchGen: evWatchGen,
            event: ev.event,
            sessionId: typeof ev.sessionId === "string" ? ev.sessionId : null,
            change: typeof ev.change === "string" ? ev.change : null,
            hasSession: typeof ev.hasSession === "boolean" ? ev.hasSession : undefined,
            archived: typeof ev.archived === "boolean" ? ev.archived : null,
            isPrimary: typeof ev.isPrimary === "boolean" ? ev.isPrimary : null,
            isThread: typeof ev.isThread === "boolean" ? ev.isThread : null,
            updatedAtMs: typeof ev.updatedAtMs === "number" ? ev.updatedAtMs : null,
            unreadCount: typeof ev.unreadCount === "number" ? ev.unreadCount : null,
            messageId: typeof ev.messageId === "string" ? ev.messageId : null,
            seq: typeof ev.seq === "number" ? ev.seq : null,
            tsMs: typeof ev.tsMs === "number" ? ev.tsMs : null,
          };
          this.watcherHandlers?.onEvent?.(payload);
        }
        return;
      }
      if (ev.type === "watcher_overflow") {
        const evWatchGen = typeof ev.watchGen === "number" ? ev.watchGen : undefined;
        if (evWatchGen !== undefined && evWatchGen !== this.activeWatchGen) return;
        this.watcherHandlers?.onOverflow?.({
          connGen: typeof ev.connGen === "number" ? ev.connGen : undefined,
          watchGen: evWatchGen,
          dropped: typeof ev.dropped === "number" ? ev.dropped : 1,
        });
        return;
      }
      if (ev.type === "watcher_disconnected") {
        const evWatchGen = typeof ev.watchGen === "number" ? ev.watchGen : undefined;
        if (evWatchGen !== undefined && evWatchGen !== this.activeWatchGen) return;
        this.watcherHandlers?.onDisconnected?.({
          connGen: typeof ev.connGen === "number" ? ev.connGen : undefined,
          watchGen: evWatchGen,
          reason: typeof ev.reason === "string" ? ev.reason : null,
          isAuthError: Boolean(ev.isAuthError),
        });
        return;
      }
      if (ev.type === "watcher_stopped") {
        return;
      }
      if (ev.type === "audit_sessions_result") {
        if (ev.reqId && this.pendingAuditSessions.has(ev.reqId)) {
          const entry = this.pendingAuditSessions.get(ev.reqId)!;
          if (entry.procGen === myGen) {
            this.pendingAuditSessions.delete(ev.reqId);
            entry.resolve({
              ok: Boolean(ev.ok),
              vmId: typeof ev.vmId === "string" ? ev.vmId : null,
              sessions: Array.isArray(ev.sessions) ? ev.sessions : undefined,
              error: ev.error ?? null,
              httpStatus: typeof ev.httpStatus === "number" ? ev.httpStatus : null,
            });
          }
        }
        return;
      }
      if (ev.type === "audit_history_result") {
        if (ev.reqId && this.pendingAuditHistory.has(ev.reqId)) {
          const entry = this.pendingAuditHistory.get(ev.reqId)!;
          if (entry.procGen === myGen) {
            this.pendingAuditHistory.delete(ev.reqId);
            entry.resolve({
              ok: Boolean(ev.ok),
              vmId: typeof ev.vmId === "string" ? ev.vmId : null,
              sessionId: typeof ev.sessionId === "string" ? ev.sessionId : null,
              transcriptRevision:
                typeof ev.transcriptRevision === "number" ? ev.transcriptRevision : null,
              hasMore: Boolean(ev.hasMore),
              events: Array.isArray(ev.events) ? ev.events : undefined,
              error: ev.error ?? null,
              httpStatus: typeof ev.httpStatus === "number" ? ev.httpStatus : null,
            });
          }
        }
        return;
      }
      const turn = this.activeTurn;
      if (!turn || turn.procGen !== myGen || (ev.reqId && ev.reqId !== turn.reqId)) return;
      if (ev.type === "cancelled") {
        turn.onCancelAck?.(ev.cleaned !== false);
        return;
      }
      if (turn.cancelling) return;
      if (ev.type === "thread" && typeof ev.threadId === "string" && ev.threadId) {
        this.connected = true;
        turn.lastThreadId = ev.threadId;
        turn.cb.onThread?.(ev.threadId, typeof ev.vmId === "string" ? ev.vmId : null);
      } else if (ev.type === "send_started") {
        turn.cb.onSendStarted?.({
          threadId: typeof ev.threadId === "string" ? ev.threadId : null,
          vmId: typeof ev.vmId === "string" ? ev.vmId : null,
        });
      } else if (
        ev.type === "user_message_ack" &&
        typeof ev.threadId === "string" &&
        typeof ev.messageId === "string" &&
        ev.messageId
      ) {
        turn.cb.onUserMessageAck?.({
          threadId: ev.threadId,
          messageId: ev.messageId,
          vmId: typeof ev.vmId === "string" ? ev.vmId : null,
        });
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
          reqId: turn.reqId,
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
        if (ev.code === "THREAD_NOT_FOUND") {
          turn.reject(new MuseThreadNotFoundError(ev.error || "Muse thread not found"));
        } else {
          turn.reject(new Error(ev.error || "Muse worker error"));
        }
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
      this.rejectPendingForGen(myGen, "Muse worker exited unexpectedly.");
    };
    child.on("exit", onExit);
    child.on("error", onExit);

    return this.readyPromise.then(() => ({ gen: myGen }));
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
    const { gen } = await this.ensureProc();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingReload?.resolve === done) this.pendingReload = null;
        resolve();
      }, 5_000);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.pendingReload = { procGen: gen, resolve: done };
      try {
        this.send({ cmd: "reload" });
      } catch {
        done();
      }
    });
  }

  async test(): Promise<{ ok: boolean; vmIdPrefix?: string | null; latencyMs?: number; error?: string | null }> {
    const { gen } = await this.ensureProc();
    const reqId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingTests.has(reqId)) {
          this.pendingTests.delete(reqId);
          resolve({ ok: false, error: "Muse connection test timed out." });
        }
      }, 35_000);
      timer.unref?.();
      const done = (res: { ok: boolean; vmIdPrefix?: string | null; latencyMs?: number; error?: string | null }) => {
        clearTimeout(timer);
        resolve(res);
      };
      this.pendingTests.set(reqId, { procGen: gen, resolve: done });
      try {
        this.send({ cmd: "test", reqId });
      } catch (err) {
        this.pendingTests.delete(reqId);
        done({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  async quota(): Promise<{ ok: boolean; quota?: MuseQuotaSnapshot | null; error?: string | null }> {
    const { gen } = await this.ensureProc();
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
      this.pendingQuotas.set(reqId, { procGen: gen, resolve: done });
      try {
        this.send({ cmd: "quota", reqId });
      } catch (err) {
        this.pendingQuotas.delete(reqId);
        done({ ok: false, quota: null, error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  setWatcherHandlers(handlers: MuseWatcherHandlers | null): void {
    this.watcherHandlers = handlers;
  }

  async watchStart(opts?: { forceReconnect?: boolean; watchGen?: number }): Promise<{
    ok: boolean;
    vmId?: string | null;
    primarySessionId?: string | null;
    connGen?: number;
    watchGen?: number;
    error?: string | null;
    isAuthError?: boolean;
  }> {
    const { gen } = await this.ensureProc();
    const reqId = randomUUID();
    const watchGen =
      typeof opts?.watchGen === "number" ? opts.watchGen : ++this.activeWatchGen;
    this.activeWatchGen = Math.max(this.activeWatchGen, watchGen);
    if (this.pendingWatchStart) {
      const prev = this.pendingWatchStart;
      this.pendingWatchStart = null;
      prev.resolve({ ok: false, error: "watch_start superseded" });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingWatchStart?.reqId === reqId) {
          this.pendingWatchStart = null;
          try {
            this.send({ cmd: "watch_stop", reqId: randomUUID(), watchGen });
          } catch {
            // best-effort cancel of timed-out watch_start
          }
          resolve({ ok: false, error: "watch_start timed out.", watchGen });
        }
      }, 15_000);
      timer.unref?.();
      const done = (res: {
        ok: boolean;
        vmId?: string | null;
        primarySessionId?: string | null;
        connGen?: number;
        watchGen?: number;
        error?: string | null;
        isAuthError?: boolean;
      }) => {
        clearTimeout(timer);
        resolve(res);
      };
      this.pendingWatchStart = { procGen: gen, reqId, watchGen, resolve: done };
      try {
        this.send({
          cmd: "watch_start",
          reqId,
          watchGen,
          ...(opts?.forceReconnect ? { forceReconnect: true } : {}),
        });
      } catch (err) {
        if (this.pendingWatchStart?.reqId === reqId) this.pendingWatchStart = null;
        done({ ok: false, error: err instanceof Error ? err.message : String(err), watchGen });
      }
    });
  }

  async watchStop(opts?: { watchGen?: number }): Promise<{ ok: boolean }> {
    if (!this.proc) return { ok: true };
    try {
      const payload: Record<string, unknown> = { cmd: "watch_stop", reqId: randomUUID() };
      if (typeof opts?.watchGen === "number") {
        this.activeWatchGen = Math.max(this.activeWatchGen, opts.watchGen);
        payload.watchGen = opts.watchGen;
      }
      this.send(payload);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  async auditSessions(): Promise<MuseAuditSessionsResult> {
    const { gen } = await this.ensureProc();
    const reqId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingAuditSessions.has(reqId)) {
          this.pendingAuditSessions.delete(reqId);
          resolve({ ok: false, error: "audit_sessions timed out." });
        }
      }, 25_000);
      timer.unref?.();
      const done = (res: MuseAuditSessionsResult) => {
        clearTimeout(timer);
        resolve(res);
      };
      this.pendingAuditSessions.set(reqId, { procGen: gen, resolve: done });
      try {
        this.send({ cmd: "audit_sessions", reqId });
      } catch (err) {
        this.pendingAuditSessions.delete(reqId);
        done({ ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  async auditHistory(threadId: string | null, limit = 20): Promise<MuseAuditHistoryResult> {
    const { gen } = await this.ensureProc();
    const reqId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingAuditHistory.has(reqId)) {
          this.pendingAuditHistory.delete(reqId);
          resolve({ ok: false, error: "audit_history timed out." });
        }
      }, 25_000);
      timer.unref?.();
      const done = (res: MuseAuditHistoryResult) => {
        clearTimeout(timer);
        resolve(res);
      };
      this.pendingAuditHistory.set(reqId, { procGen: gen, resolve: done });
      try {
        this.send({ cmd: "audit_history", reqId, threadId: threadId ?? null, limit });
      } catch (err) {
        this.pendingAuditHistory.delete(reqId);
        done({ ok: false, error: err instanceof Error ? err.message : String(err) });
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
    const { gen } = await this.ensureProc();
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
        procGen: gen,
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
            void this.close();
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

  close(): Promise<void> {
    if (this.closePromise && !this.proc) return this.closePromise;
    const child = this.proc;
    const closingGen = this.procGen;
    this.proc = null;
    this.rl?.close();
    this.rl = null;
    this.readyPromise = null;
    this.connected = false;
    this.rejectPendingForGen(closingGen, "Muse worker closed.");

    if (!child) {
      this.cleanupStageDir();
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }

    const done = new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(killTimer);
        this.cleanupStageDir();
        resolve();
      };
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish();
      }, 1_500);
      killTimer.unref?.();
      child.once("exit", finish);
      try {
        child.stdin.write('{"cmd":"close"}\n');
      } catch {
        // ignore
      }
      try {
        child.kill();
      } catch {
        finish();
      }
    });
    this.closePromise = done;
    return done;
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
      turnId?: string;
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

export interface MuseLifecycleHooks {
  hasActiveTurnForAccount?: (accountId: string) => boolean;
  onInvalidateAccountSessions?: (accountId: string) => number | void;
  onLateAssistantTurnContent?: (input: {
    accountId: string;
    studioSessionId: string;
    studioTurnId: string;
    threadId: string;
    museTurnId?: string | null;
    assistants: Array<{ id: string; text: string; fingerprint: string }>;
    mediaItems: Array<{ key: string; bytes: number; markdown: string; storedFilePath?: string }>;
  }) => {
    ok: boolean;
    changed: boolean;
    acceptedMediaKeys?: string[];
    rejectedMediaKeys?: string[];
    retryable?: boolean;
  };
  loadActiveMuseTurnAnchor?: (opts: {
    accountId: string;
    threadId: string;
  }) => SettledMuseTurnAnchor | null;
}

export interface MuseServiceOptions {
  sf?: Pick<SfClient, "fsRequest"> & Partial<Pick<SfClient, "exec" | "getNode">>;
  configDir?: string;
  db?: DatabaseSync;
  broadcastEvent?: (ev: StudioEvent) => void;
  token?: string;
  authConfig?: Partial<MuseAuthConfig>;
  transport?: MuseTransport;
  transportFactory?: (accountId: string, authFile: string) => MuseTransport;
  lifecycleHooks?: MuseLifecycleHooks;
  allowedHostSet?: ReadonlySet<string>;
  redactContext?: RedactContext;
  loggerBus?: LoggerBus;
  attachmentsDirResolver?: (sessionId: string) => string;
  subagentManager?: MuseSubagentBridge;
  hqDevOpsRunner?: DevOpsRunner;
  hqRegistry?: HqRegistryService;
  repo?: StudioRepository;
  conversationsMcpServer?: ConversationsMcpServer;
  todoMcpServer?: TodoMcpServer;
  widgetMcpServer?: WidgetMcpServer;
  taskMcpServer?: TaskMcpServer;
  extMcpProxy?: ExtMcpProxy;
  getStoredConfig?: () => StoredConfig;
  watcherOptions?: {
    pollIntervalMs?: number;
    pollJitterMs?: number;
    coverageLostGraceMs?: number;
    startupGraceMs?: number;
    roundRobinPerPoll?: number;
    reconnectBackoffMs?: number[];
  };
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
  accountId?: string;
  prompt: string;
  handoverContext?: string;
  attachedContext?: AttachedContext[];
  base: string;
  projectId?: string;
  projectName?: string;
  systemPromptContext?: string;
  fullSystemPromptContext?: string;
  previousModeInstructionFingerprint?: string;
  workspaceSkillsContext?: string;
  fullWorkspaceSkillsContext?: string;
  activatedSkillsContext?: string;
  mcpContext?: string;
  fullMcpContext?: string;
  activatedMcpContext?: string;
  todosContext?: string;
  mcpBridgeServers?: McpServerRuntimeConfig[];
  allowedExternalMcpNames?: string[];
  includeTasksMcp?: boolean;
  turnSeq?: number;
  permissionMode?: PermissionMode;
  workDir?: string;
  nodeName?: string;
  nodePlatform?: string | null;
  externalSessionId?: string;
  node: string;
  sf: Pick<SfClient, "fsRequest"> & Partial<Pick<SfClient, "exec" | "getNode">>;
  emit: (e: StudioEvent) => void;
  signal: AbortSignal;
  writable: boolean;
  autoApproveWrites?: boolean;
  sandboxExec?: boolean;
  isSubagent?: boolean;
  isAutoWakeup?: boolean;
  redactPromptInsteadOfThrow?: boolean;
  requestSessionTitle?: boolean;
  onSessionTitle?: (title: string) => boolean | void;
  onSlotAcquired?: () => void;
  onSendStarted?: () => void;
}

type ApprovalKind = "edit" | "write" | "mkdir" | "delete" | "subagent" | "devops";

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

interface MuseTurnContextBundle {
  contextVersion: string;
  projectName: string;
  modeTag: string;
  permissionMode: string;
  writable: boolean;
  sandboxExec: boolean;
  isSubagent: boolean;
  modeInstruction: string;
  systemPrompt: string;
  workspaceSkills: string;
  activatedSkills: string;
  mcpContext: string;
  activatedMcp: string;
  todos: string;
  handover: string;
  availableTools: string[];
}

interface MuseLease {
  accountId: string;
  accountLabel: string;
  sessionId: string;
  turnId: string;
  turnSeq?: number;
  cleanMessageMode: boolean;
  requiresContextHandshake: boolean;
  contextHandshakeReason: "project_switch" | "writable_turn" | null;
  resolvedThreadId: string | null;
  lastMcpCallFinishedAt: number;
  contextBundle: MuseTurnContextBundle;
  contextReadVersion: string | null;
  contextNudged: boolean;
  todoNudged: boolean;
  onSessionTitle?: (title: string) => boolean | void;
  extMcpToken: string | null;
  taskMcpToken: string | null;
  allowedExternalMcpNames: Set<string>;
  registeredBridgeServers: string[];
  tokenHash: string;
  rawLeaseToken: string;
  stageDir: string | null;
  nodeId: string;
  projectId?: string;
  projectPath: string;
  projectName: string;
  writable: boolean;
  autoApproveWrites: boolean;
  sandboxExec: boolean;
  isSubagent: boolean;
  sf: Pick<SfClient, "fsRequest"> & Partial<Pick<SfClient, "exec" | "getNode">>;
  emit: (e: StudioEvent) => void;
  controller: AbortController;
  privilegedController: AbortController;
  signal: AbortSignal;
  expiresAt: number;
  admissionState: "preparing" | "waiting_for_ack" | "active" | "draining" | "closed";
  leaseGen: number;
  inFlightMcpCalls: number;
  totalMcpCalls: number;
  suspectWriteBlocked: boolean;
  readFilesByPath: Map<string, ReadRecord>;
  readFilesByRev: Map<string, { path: string; sha256: string }>;
}

const MAX_CONCURRENT_MCP_CALLS = 4;
export const MAX_MCP_CALLS_PER_TURN = 120;
export const RESERVED_WRAPUP_MCP_BUDGET = 10;
const WRAPUP_BUDGET_TOOLS = new Set(["studio_get_context", "todo_list", "todo_write", "list_subagents", "send_to_subagent", "spawn_subagent", "read_subagent", "close_subagent", "ask_devops"]);
const SUSPECT_ALLOWED_READONLY_TOOLS = new Set([
  "studio_get_context",
  "node_tree",
  "node_list",
  "node_glob",
  "node_grep",
  "node_read",
  "node_git_status",
  "node_git_diff",
  "node_git_log",
  "skill_list",
  "skill_read",
  "skill_read_file",
  "search_conversations",
  "get_conversation",
  "read_conversation_turn",
  "todo_list",
  "list_subagent_models",
  "list_subagents",
  "read_subagent",
  "mcp_get_server_info",
  "mcp_get_tool_schema",
]);

interface MuseAccountRuntime {
  accountId: string;
  state: "ready" | "updating" | "deleting";
  generation: number;
  activeOps: number;
  transport: MuseTransport | null;
  semaphore: ConcurrencySemaphore;
  quotaCache: { data: MuseQuotaSnapshot; expiresAt: number } | null;
  quotaInFlight: Promise<{
    ok: boolean;
    accountId: string;
    quota: MuseQuotaSnapshot | null;
    cached: boolean;
    error: string | null;
  }> | null;
  quotaError: string | null;
  quotaGeneration: number;
  quotaCooldownUntil: number;
  quotaRateLimitUntil: number;
  quotaConsecutiveFailures: number;
  vmIdPrefix: string | null;
  mutationTail: Promise<void>;
}

const MAX_HANDOVER_CONTEXT_CHARS = 40_000;
const MUSE_CONFLICT_ERROR =
  "Tài khoản Muse đang bận xử lý hoặc có lượt đang chờ, không thể sửa/xoá lúc này.";

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

function stripLeaseTokenHintsForCleanMode(text: string): string {
  const stripNonFenceChunk = (chunk: string): string => {
    const saved: string[] = [];
    let marker = "\uE000";
    while (chunk.includes(marker)) marker += "\uE001";

    // Scan CommonMark inline code spans across lines, leaving only literal `leaseToken` visible.
    let protectedChunk = "";
    let i = 0;
    while (i < chunk.length) {
      if (chunk[i] !== "`") {
        protectedChunk += chunk[i];
        i += 1;
        continue;
      }
      let openEnd = i;
      while (openEnd < chunk.length && chunk[openEnd] === "`") openEnd += 1;
      const tickLen = openEnd - i;
      const ticks = "`".repeat(tickLen);
      let searchFrom = openEnd;
      let closeIdx = -1;
      while (searchFrom < chunk.length) {
        const idx = chunk.indexOf(ticks, searchFrom);
        if (idx === -1) break;
        const after = idx + tickLen;
        if (chunk[after] !== "`" && (idx === openEnd || chunk[idx - 1] !== "`")) {
          closeIdx = idx;
          break;
        }
        searchFrom = idx + 1;
        while (searchFrom < chunk.length && chunk[searchFrom] === "`") searchFrom += 1;
      }
      if (closeIdx === -1) {
        protectedChunk += ticks;
        i = openEnd;
        continue;
      }
      const span = chunk.slice(i, closeIdx + tickLen);
      const body = chunk.slice(openEnd, closeIdx);
      if (tickLen === 1 && /^leaseToken$/i.test(body)) {
        protectedChunk += span;
      } else {
        const savedIdx = saved.push(span) - 1;
        protectedChunk += `${marker}${savedIdx}${marker}`;
      }
      i = closeIdx + tickLen;
    }

    const cleaned = protectedChunk
      .replace(
        /,[ \t]*with[ \t]+(?:`leaseToken`|leaseToken\b)(?=[ \t]*(?:\)|,|;|:|$|\.(?:[ \t\r\n]|$)))/gi,
        "",
      )
      .replace(/[ \t]*\([ \t]*with[ \t]+(?:`leaseToken`|leaseToken\b)[ \t]*\.?[ \t]*\)/gi, "")
      .replace(/[ \t]*\([ \t]*luôn kèm[ \t]+(?:`leaseToken`|leaseToken\b)[ \t]*\.?[ \t]*\)/gi, "")
      .replace(
        /\([ \t]*always[ \t]+pass(?:ing)?[ \t]+(?:`leaseToken`|leaseToken\b)[ \t]*;[ \t]*/gi,
        "(",
      )
      .replace(
        /;[ \t]*always[ \t]+pass(?:ing)?[ \t]+(?:`leaseToken`|leaseToken\b)(?=[ \t]*\))/gi,
        "",
      )
      .replace(
        /[ \t]*\([ \t]*always[ \t]+pass(?:ing)?[ \t]+(?:`leaseToken`|leaseToken\b)[ \t]*\.?[ \t]*\)/gi,
        "",
      )
      .replace(
        /,[ \t]*always[ \t]+pass(?:ing)?[ \t]+(?:`leaseToken`|leaseToken\b)(?=[ \t]*(?:\)|,|;|:|$|\.(?:[ \t\r\n]|$)))/gi,
        "",
      )
      .replace(
        /[ \t]+and[ \t]+(?:`leaseToken`|leaseToken\b)(?=(?:[ \t]*(?:\)|,|;|:|$|\.(?:[ \t\r\n]|$))|[ \t]+(?:for|to|when|on|in)\b))/gi,
        "",
      );
    return cleaned.replace(
      new RegExp(`${marker}(\\d+)${marker}`, "g"),
      (_m, idxStr: string) => saved[Number(idxStr)] ?? "",
    );
  };

  const parts = text.split(/(\r?\n)/);
  const out: string[] = [];
  let buf = "";
  let fenceChar: string | null = null;
  let fenceLen = 0;

  const flushNonFence = () => {
    if (buf) {
      out.push(stripNonFenceChunk(buf));
      buf = "";
    }
  };

  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]!;
    const nl = parts[i + 1] ?? "";
    if (fenceChar === null) {
      const open = line.match(/^[ \t]*(`{3,}|~{3,})/);
      if (open) {
        flushNonFence();
        fenceChar = open[1]![0]!;
        fenceLen = open[1]!.length;
        out.push(line + nl);
        continue;
      }
      buf += line + nl;
    } else {
      out.push(line + nl);
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  flushNonFence();
  return out.join("");
}

export const MAX_MUSE_SYSTEM_PROMPT_CHARS = 8_000;

export function formatMuseSystemPromptPayload(
  raw: string,
  redactContext?: RedactContext,
): { block: string; fingerprint: string; truncated: boolean } {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return { block: "", fingerprint: "", truncated: false };
  const wrapped = [
    "[SYSTEM INSTRUCTIONS]",
    "Ưu tiên tuân theo chỉ dẫn và phong cách/xưng hô dưới đây trong suốt hội thoại (không vượt qua giới hạn quyền và bảo mật của K Studio):",
    "",
    trimmed,
  ].join("\n");
  const redacted = redactMuseText(wrapped, redactContext).text;
  const marker = "\n...[System prompt truncated]";
  const truncated = redacted.length > MAX_MUSE_SYSTEM_PROMPT_CHARS;
  const block = truncated
    ? `${redacted.slice(0, Math.max(0, MAX_MUSE_SYSTEM_PROMPT_CHARS - marker.length))}${marker}`
    : redacted;
  return { block, fingerprint: sha256Hex(block), truncated };
}

function validateProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (/[\r\n\0]/.test(trimmed)) {
    throw new MuseStoreError("Proxy URL không được chứa ký tự xuống dòng.", 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new MuseStoreError("Proxy URL không hợp lệ.", 400);
  }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol)) {
    throw new MuseStoreError("Proxy URL phải dùng http://, https://, socks5:// hoặc socks5h://", 400);
  }
  return trimmed;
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
  const qs = a.quotaStatus;
  if (qs === "ok" || qs === "low" || qs === "exhausted") {
    out.quotaStatus = qs;
  }
  if (
    typeof a.quotaRemainingPercent === "number" &&
    Number.isFinite(a.quotaRemainingPercent) &&
    a.quotaRemainingPercent >= 0 &&
    a.quotaRemainingPercent <= 100
  ) {
    out.quotaRemainingPercent = Math.round(a.quotaRemainingPercent);
  }
  const nowMs = Date.now();
  const rawCooldown =
    typeof a.cooldownUntil === "number"
      ? a.cooldownUntil
      : typeof a.quotaExhaustedUntil === "number"
        ? a.quotaExhaustedUntil
        : null;
  if (rawCooldown !== null && Number.isFinite(rawCooldown) && rawCooldown > nowMs) {
    out.cooldownUntil = rawCooldown;
  }
  if (typeof a.quotaResetsAt === "number" && Number.isFinite(a.quotaResetsAt)) {
    out.quotaResetsAt = a.quotaResetsAt;
  } else if (
    typeof a.quotaResetsAt === "string" &&
    a.quotaResetsAt.trim() &&
    a.quotaResetsAt.length <= 64 &&
    !EMAIL_LIKE_RE.test(a.quotaResetsAt)
  ) {
    out.quotaResetsAt = a.quotaResetsAt.trim();
  }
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
      if (p.quotaStatus === "ok" || p.quotaStatus === "low" || p.quotaStatus === "exhausted") {
        out.quotaStatus = p.quotaStatus;
      }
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
  private readonly store: MuseAccountStore;
  private readonly sfFallback?: MuseServiceOptions["sf"];
  private readonly allowedHostSet?: ReadonlySet<string>;
  private readonly redactContext?: RedactContext;
  private readonly loggerBus?: LoggerBus;
  private readonly broadcastEvent?: (ev: StudioEvent) => void;
  private readonly watcher: MuseIntrusionWatcher | null;
  private readonly getStoredConfig: () => StoredConfig;
  private readonly attachmentsDirResolver: (sessionId: string) => string;
  private readonly defaultTransport?: MuseTransport;
  private readonly transportFactory?: (accountId: string, authFile: string) => MuseTransport;
  private lifecycleHooks: MuseLifecycleHooks;
  private subagentManager: MuseSubagentBridge | null = null;
  private hqDevOpsRunner: DevOpsRunner | null = null;
  private hqRegistry: HqRegistryService | null = null;
  private repo: StudioRepository | null = null;
  private conversationsMcpServer: ConversationsMcpServer | null = null;
  private todoMcpServer: TodoMcpServer | null = null;
  private widgetMcpServer: WidgetMcpServer | null = null;
  private taskMcpServer: TaskMcpServer | null = null;
  private extMcpProxy: ExtMcpProxy | null = null;
  private token: string;
  private readonly runtimes = new Map<string, MuseAccountRuntime>();
  private readonly activeLeases = new Map<string, MuseLease>(); // key = sha256(leaseToken)
  private readonly activeLeaseByAccount = new Map<string, MuseLease>(); // key = accountId
  private readonly lastReadContextByThread = new Map<string, string>(); // key = `${accountId}:${threadId}`
  private readonly lastCleanTurnByAccount = new Map<
    string,
    { sessionId: string; projectId?: string; threadId?: string | null; endedAt: number }
  >();
  private readonly recentTurnSecrets = new Map<string, { value: string; expiresAt: number }>();
  private readonly unfinishedBgWorkByAccount = new Map<
    string,
    { threadId: string | null; sessionId: string; recordedAt: number; expiresAt: number }
  >();
  private readonly quotaBatchSemaphore = new ConcurrencySemaphore(3);
  private approvalQueue: Array<{
    sessionId: string;
    turnId: string;
    accountId: string;
    item: ApprovalItem;
  }> = [];
  private secretVersion = 1;
  private cachedSecretVersion = 0;
  private cachedSecrets: ExactSecretEntry[] = [];
  private nextLeaseGen = 1;
  private readonly localQuarantinedAccounts = new Set<string>();
  private readonly unlockingAccounts = new Set<string>();
  private shuttingDown = false;

  private isAccountQuarantined(accountId: string): boolean {
    if (this.localQuarantinedAccounts.has(accountId) || this.unlockingAccounts.has(accountId)) {
      return true;
    }
    return Boolean(this.watcher?.isQuarantined(accountId));
  }

  constructor(opts: MuseServiceOptions = {}) {
    this.sfFallback = opts.sf;
    this.configDir = opts.configDir;
    this.allowedHostSet = opts.allowedHostSet;
    this.redactContext = opts.redactContext;
    this.loggerBus = opts.loggerBus;
    this.broadcastEvent = opts.broadcastEvent;
    this.getStoredConfig = opts.getStoredConfig ?? loadStoredConfig;
    this.attachmentsDirResolver = opts.attachmentsDirResolver ?? ensureAttachmentsDir;
    this.subagentManager = opts.subagentManager ?? null;
    this.hqDevOpsRunner = opts.hqDevOpsRunner ?? null;
    this.hqRegistry = opts.hqRegistry ?? null;
    this.repo = opts.repo ?? null;
    this.conversationsMcpServer = opts.conversationsMcpServer ?? null;
    this.todoMcpServer = opts.todoMcpServer ?? null;
    this.widgetMcpServer = opts.widgetMcpServer ?? null;
    this.taskMcpServer = opts.taskMcpServer ?? null;
    this.extMcpProxy = opts.extMcpProxy ?? null;
    this.defaultTransport = opts.transport;
    this.transportFactory = opts.transportFactory;
    this.lifecycleHooks = opts.lifecycleHooks ?? {};
    this.token = opts.token?.trim() || this.loadOrCreateToken();
    this.store = new MuseAccountStore({
      configDir: opts.configDir,
      initialAuthConfig: opts.configDir ? undefined : opts.authConfig,
    });
    for (const acc of this.store.listAccounts()) {
      this.getOrCreateRuntime(acc.id);
    }
    this.watcher = opts.db
      ? new MuseIntrusionWatcher({
          db: opts.db,
          store: this.store,
          loggerBus: this.loggerBus,
          broadcastEvent: this.broadcastEvent,
          getTransport: (accountId) => this.runtimes.get(accountId)?.transport ?? null,
          ensureTransportForWatch: (accountId) => {
            if (this.shuttingDown) return null;
            const auth = this.store.getAuthConfig(accountId);
            if (!auth?.cookie) return null;
            const rt = this.getOrCreateRuntime(accountId);
            if (rt.state !== "ready") return null;
            try {
              const transport = this.ensureTransport(rt);
              return { transport, nodeId: auth.nodeId };
            } catch {
              return null;
            }
          },
          getAccountLabel: (accountId) => this.store.getAccount(accountId)?.label ?? accountId,
          onCriticalQuarantine: (accountId) => {
            this.localQuarantinedAccounts.add(accountId);
            this.invalidateQuotaOnQuarantine(accountId);
            this.revokeLeases({ accountId });
          },
          ...opts.watcherOptions,
        })
      : null;
  }

  startWatchers(): void {
    this.watcher?.startAllEnabled(2_500);
    for (const acc of this.store.listAccounts()) {
      if ((acc.transport ?? "python-worker") === "chrome-cdp" && acc.cdpUrl?.trim()) {
        this.ensureChromeIdleWatch(acc.id);
      }
    }
  }

  getWatcher(): MuseIntrusionWatcher | null {
    return this.watcher;
  }

  setSubagentManager(manager: MuseSubagentBridge | null): void {
    this.subagentManager = manager;
  }

  setHqDevOpsRunner(
    runner: DevOpsRunner | null,
    registry?: HqRegistryService | null,
    repo?: StudioRepository | null,
  ): void {
    this.hqDevOpsRunner = runner;
    if (registry !== undefined) this.hqRegistry = registry;
    if (repo !== undefined) this.repo = repo;
  }

  setMcpBridges(bridges: {
    conversationsMcpServer?: ConversationsMcpServer | null;
    todoMcpServer?: TodoMcpServer | null;
    widgetMcpServer?: WidgetMcpServer | null;
    taskMcpServer?: TaskMcpServer | null;
    extMcpProxy?: ExtMcpProxy | null;
  }): void {
    if (bridges.conversationsMcpServer !== undefined) {
      this.conversationsMcpServer = bridges.conversationsMcpServer;
    }
    if (bridges.todoMcpServer !== undefined) {
      this.todoMcpServer = bridges.todoMcpServer;
    }
    if (bridges.widgetMcpServer !== undefined) {
      this.widgetMcpServer = bridges.widgetMcpServer;
    }
    if (bridges.taskMcpServer !== undefined) {
      this.taskMcpServer = bridges.taskMcpServer;
    }
    if (bridges.extMcpProxy !== undefined) {
      this.extMcpProxy = bridges.extMcpProxy;
    }
  }

  hasConversationsMcp(): boolean {
    return Boolean(this.conversationsMcpServer);
  }

  hasTodoMcp(): boolean {
    return Boolean(this.todoMcpServer);
  }

  hasWidgetMcp(): boolean {
    return Boolean(this.widgetMcpServer);
  }

  hasTaskMcp(): boolean {
    return Boolean(this.taskMcpServer);
  }

  hasExtMcpProxy(): boolean {
    return Boolean(this.extMcpProxy);
  }

  private getExposedToolDefinitions(stored: StoredConfig) {
    const tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }> = [
      ...ALL_TOOL_DEFINITIONS,
      ...STUDIO_CONTEXT_TOOL_DEFINITIONS,
    ];
    if (this.subagentManager) tools.push(...SUBAGENT_TOOL_DEFINITIONS);
    if (this.hqDevOpsRunner) tools.push(...DEVOPS_TOOL_DEFINITIONS);
    if (isSkillsMcpEnabled(stored)) tools.push(...SKILL_TOOL_DEFINITIONS);
    // Keep built-in bridge tool schemas in the stable superset so toggling them in Settings
    // takes effect immediately inside executeTool + turn prompt without connector refresh.
    if (this.conversationsMcpServer) tools.push(...CONVERSATION_TOOL_DEFINITIONS);
    if (this.todoMcpServer) tools.push(...TODO_TOOL_DEFINITIONS);
    if (this.widgetMcpServer) tools.push(...WIDGET_TOOL_DEFINITIONS);
    if (this.extMcpProxy) tools.push(...EXT_MCP_TOOL_DEFINITIONS);
    return tools;
  }

  private getExposedToolNames(stored: StoredConfig): string[] {
    return this.getExposedToolDefinitions(stored).map((t) => t.name);
  }

  private sanitizeMcpBridgeResult(
    raw: Record<string, unknown>,
  ): ReturnType<typeof mcpToolOk> | ReturnType<typeof mcpToolErr> {
    const ALLOWED_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
    const isError = Boolean(raw.isError);
    const exactSecrets = this.redactContext?.getExactSecrets() ?? [];
    const scrubText = (text: string): string => {
      const redacted = redactMuseText(text, this.redactContext).text;
      const capped =
        redacted.length > 60_000
          ? `${redacted.slice(0, 60_000)}\n...[truncated]`
          : redacted;
      for (const entry of exactSecrets) {
        if (entry.value && entry.value.length >= 6 && capped.includes(entry.value)) {
          return "[REDACTED_SECRET: output blocked by Muse fail-closed secret guard]";
        }
      }
      return capped;
    };
    const rawContent = Array.isArray(raw.content) ? raw.content : null;
    if (!rawContent || rawContent.length === 0) {
      const text = scrubText(JSON.stringify(raw));
      return isError ? mcpToolErr(text) : mcpToolOk(text);
    }
    const content: Array<Record<string, unknown>> = [];
    for (const item of rawContent) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (rec.type === "text" && typeof rec.text === "string") {
        content.push({ type: "text", text: scrubText(rec.text) });
      } else if (rec.type === "image") {
        const mime =
          typeof rec.mimeType === "string"
            ? rec.mimeType.split(";")[0]!.trim().toLowerCase()
            : "";
        if (
          typeof rec.data === "string" &&
          ALLOWED_IMAGE_MIMES.has(mime) &&
          rec.data.length > 0 &&
          rec.data.length <= 7_000_000 &&
          /^[A-Za-z0-9+/=\s]+$/.test(rec.data.slice(0, 256))
        ) {
          content.push({ type: "image", data: rec.data, mimeType: mime });
        } else {
          content.push({
            type: "text",
            text: `[Image omitted by Muse security guard: unsupported MIME "${scrubText(mime || "unknown")}" or size limit exceeded]`,
          });
        }
      } else {
        const redactedRec = redactObjectDeep(rec, this.redactContext) as Record<string, unknown>;
        const serialized = JSON.stringify(redactedRec);
        const hasExactSecret = exactSecrets.some(
          (entry) => entry.value && entry.value.length >= 6 && serialized.includes(entry.value),
        );
        if (serialized.length > 60_000 || hasExactSecret) {
          content.push({ type: "text", text: scrubText(serialized) });
        } else {
          content.push(redactedRec);
        }
      }
    }
    return {
      content: content.length > 0 ? content : [{ type: "text", text: "" }],
      isError,
    } as ReturnType<typeof mcpToolOk>;
  }

  setLifecycleHooks(hooks: MuseLifecycleHooks): void {
    this.lifecycleHooks = hooks;
  }

  private bumpSecretVersion(): void {
    this.secretVersion += 1;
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
    safeWriteText0600(filePath, `${fresh}\n`);
    return fresh;
  }

  private getOrCreateRuntime(accountId: string): MuseAccountRuntime {
    let rt = this.runtimes.get(accountId);
    if (!rt) {
      rt = {
        accountId,
        state: "ready",
        generation: 1,
        activeOps: 0,
        transport: accountId === "default" && this.defaultTransport ? this.defaultTransport : null,
        semaphore: new ConcurrencySemaphore(1),
        quotaCache: null,
        quotaInFlight: null,
        quotaError: null,
        quotaGeneration: 1,
        quotaCooldownUntil: 0,
        quotaRateLimitUntil: 0,
        quotaConsecutiveFailures: 0,
        vmIdPrefix: null,
        mutationTail: Promise.resolve(),
      };
      this.runtimes.set(accountId, rt);
    }
    return rt;
  }

  private isAccountConfigured(acc: MuseAccountRecord, auth: MuseAuthConfig | null): boolean {
    return (acc.transport ?? "python-worker") === "chrome-cdp"
      ? Boolean(acc.cdpUrl?.trim())
      : Boolean(auth?.cookie);
  }

  private isWatchEnabledForAccount(acc: MuseAccountRecord | null | undefined): boolean {
    if (!acc) return false;
    return (acc.transport ?? "python-worker") === "chrome-cdp"
      ? Boolean(acc.cdpUrl?.trim())
      : Boolean(acc.intrusionWatchEnabled);
  }

  private ensureChromeIdleWatch(accountId: string): void {
    if (this.shuttingDown || this.transportFactory) return;
    const acc = this.store.getAccount(accountId);
    if (!acc || (acc.transport ?? "python-worker") !== "chrome-cdp" || !acc.cdpUrl?.trim()) {
      return;
    }
    const rt = this.getOrCreateRuntime(accountId);
    if (rt.state !== "ready") return;
    try {
      const transport = this.ensureTransport(rt);
      void transport.startIdleWatch?.().catch(() => {});
    } catch {
      // ignore invalid CDP URL at startup
    }
  }

  private invalidateQuotaOnQuarantine(accountId: string): void {
    const rt = this.runtimes.get(accountId);
    if (!rt) return;
    rt.quotaGeneration += 1;
    rt.quotaCache = null;
    rt.quotaInFlight = null;
    rt.quotaError = null;
    rt.quotaCooldownUntil = 0;
    rt.quotaRateLimitUntil = 0;
    rt.quotaConsecutiveFailures = 0;
    rt.transport?.invalidateQuota?.();
  }

  private resetQuotaFailureState(rt: MuseAccountRuntime): void {
    rt.quotaError = null;
    rt.quotaCooldownUntil = 0;
    rt.quotaRateLimitUntil = 0;
    rt.quotaConsecutiveFailures = 0;
  }

  private recordQuotaFailure(
    rt: MuseAccountRuntime,
    msg: string,
    meta?: { httpStatus?: number | null; isAuthError?: boolean; isRateLimit?: boolean },
  ): void {
    const now = Date.now();
    rt.quotaError = msg;
    const isRateLimit =
      Boolean(meta?.isRateLimit || meta?.httpStatus === 429) ||
      /\b429\b|rate.?limit|quá nhiều yêu cầu/i.test(msg);
    const isAuthOrCheckpoint =
      Boolean(meta?.isAuthError || meta?.httpStatus === 401 || meta?.httpStatus === 403) ||
      /\b401\b|\b403\b|chưa đăng nhập|hết hạn|checkpoint|loggedout|đăng nhập/i.test(msg);
    if (isRateLimit) {
      rt.quotaConsecutiveFailures += 1;
      rt.quotaCooldownUntil = Math.max(
        rt.quotaCooldownUntil,
        now + QUOTA_AUTH_OR_RATE_LIMIT_COOLDOWN_MS,
      );
      rt.quotaRateLimitUntil = Math.max(
        rt.quotaRateLimitUntil,
        now + QUOTA_MANUAL_RATE_LIMIT_COOLDOWN_MS,
      );
      return;
    }
    if (isAuthOrCheckpoint) {
      rt.quotaConsecutiveFailures += 1;
      rt.quotaCooldownUntil = Math.max(
        rt.quotaCooldownUntil,
        now + QUOTA_AUTH_OR_RATE_LIMIT_COOLDOWN_MS,
      );
      return;
    }
    const idx = Math.min(rt.quotaConsecutiveFailures, QUOTA_FAILURE_BACKOFF_MS.length - 1);
    const backoffMs = QUOTA_FAILURE_BACKOFF_MS[idx] ?? QUOTA_AUTH_OR_RATE_LIMIT_COOLDOWN_MS;
    rt.quotaConsecutiveFailures += 1;
    rt.quotaCooldownUntil = Math.max(rt.quotaCooldownUntil, now + backoffMs);
  }

  private handleChromeForeignActivity(
    accountId: string,
    ev: MuseChromeForeignActivityEvent,
  ): void {
    const severity: "critical" | "suspect" =
      ev.severity ?? (ev.kind === "unread_indicator" ? "suspect" : "critical");
    const mappedKind: MuseAuditAlertKind =
      ev.kind === "unread_indicator" ? "foreign_thread" : ev.kind;
    if (severity === "suspect") {
      for (const activeLease of this.activeLeases.values()) {
        if (activeLease.accountId === accountId && !activeLease.signal.aborted) {
          activeLease.suspectWriteBlocked = true;
          if (!activeLease.privilegedController.signal.aborted) {
            activeLease.privilegedController.abort(
              new Error("Phát hiện dấu hiệu bất thường trên tài khoản Muse — tạm chặn thao tác ghi."),
            );
          }
          this.clearApprovals({ turnId: activeLease.turnId });
        }
      }
      this.loggerBus?.warn(
        "agent",
        "muse.chrome.foreign_suspect",
        `Detected suspect Chrome activity (${ev.kind}) on Muse account "${accountId}". Blocking privileged tools for this turn.`,
        {
          data: {
            accountId,
            kind: ev.kind,
            threadId: ev.threadId ?? null,
            messageId: ev.messageId ?? null,
          },
        },
      );
      try {
        this.watcher?.reportExternalIntrusion({
          accountId,
          vmId: "chrome-cdp",
          severity: "suspect",
          kind: mappedKind,
          reason: ev.reason || "Phát hiện dấu hiệu hoạt động bất thường trên Chrome GUI.",
          sessionId: ev.threadId ?? null,
          messageId: ev.messageId ?? null,
          details: { source: "chrome-cdp", rawKind: ev.kind, ...(ev.details ?? {}) },
        });
      } catch (err) {
        this.loggerBus?.warn(
          "agent",
          "muse.audit.persist_failed",
          `Failed to persist suspect Chrome alert for "${accountId}".`,
          { data: { accountId, error: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120) } },
        );
      }
      return;
    }

    // C2: Lock account in memory and revoke all active leases SYNCHRONOUSLY BEFORE persistence!
    this.localQuarantinedAccounts.add(accountId);
    this.invalidateQuotaOnQuarantine(accountId);
    this.revokeLeases({ accountId });
    this.invalidateSettledTurnAnchors(accountId, { all: true });
    this.loggerBus?.warn(
      "agent",
      "muse.chrome.foreign_activity",
      `Detected foreign Chrome activity (${ev.kind}) on Muse account "${accountId}". Quarantining account and revoking active leases.`,
      {
        data: {
          accountId,
          kind: ev.kind,
          threadId: ev.threadId ?? null,
          messageId: ev.messageId ?? null,
        },
      },
    );
    if (this.watcher) {
      try {
        this.watcher.reportExternalIntrusion({
          accountId,
          vmId: "chrome-cdp",
          severity: "critical",
          kind: mappedKind,
          reason: ev.reason || `Phát hiện hoạt động lạ (${ev.kind}) trên Chrome GUI Muse.`,
          sessionId: ev.threadId ?? null,
          messageId: ev.messageId ?? null,
          details: { source: "chrome-cdp", rawKind: ev.kind, ...(ev.details ?? {}) },
        });
      } catch (err) {
        this.loggerBus?.warn(
          "agent",
          "muse.audit.persist_failed",
          `Failed to persist critical Chrome alert for "${accountId}" — account remains quarantined in memory.`,
          { data: { accountId, error: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120) } },
        );
      }
    }
  }

  private ensureTransport(runtime: MuseAccountRuntime): MuseTransport {
    if (runtime.transport) return runtime.transport;
    if (runtime.accountId === "default" && this.defaultTransport) {
      runtime.transport = this.defaultTransport;
      return runtime.transport;
    }
    const authFile = this.store.getAuthFilePath(runtime.accountId);
    if (this.transportFactory) {
      const created = this.transportFactory(runtime.accountId, authFile);
      runtime.transport = created;
      return created;
    }
    const acc = this.store.getAccount(runtime.accountId);
    if ((acc?.transport ?? "python-worker") === "chrome-cdp") {
      if (!acc?.cdpUrl?.trim()) {
        throw new MuseStoreError("Tài khoản Muse Chrome GUI chưa cấu hình CDP URL.", 400);
      }
      const safeCdpUrl = validateMuseCdpUrl(acc.cdpUrl);
      const created = new ChromeCdpMuseTransport({
        cdpUrl: safeCdpUrl,
        accountId: runtime.accountId,
        onForeignActivity: (ev) => this.handleChromeForeignActivity(runtime.accountId, ev),
        onWatchStatus: (ev) =>
          this.watcher?.updateExternalWatchStatus(runtime.accountId, ev.status, {
            vmId: "chrome-cdp",
            reason: ev.reason,
            lastEventAt: ev.lastEventAt,
          }),
        onLateAssistantBubbles: (payload) =>
          this.handleLateAssistantBubbles(runtime.accountId, payload),
        loadPersistedAnchor: ({ accountId, threadId }) =>
          this.lifecycleHooks.loadActiveMuseTurnAnchor?.({ accountId, threadId }) ?? null,
      });
      runtime.transport = created;
      return created;
    }
    const created = new PythonMuseWorkerTransport({ authFile });
    runtime.transport = created;
    return created;
  }

  activateSettledTurnAnchor(accountId: string, anchor: SettledMuseTurnAnchor): void {
    const rt = this.runtimes.get(accountId);
    rt?.transport?.activateSettledTurnAnchor?.(anchor);
  }

  invalidateSettledTurnAnchors(
    accountId?: string,
    filter?: { threadId?: string; studioSessionId?: string; studioTurnId?: string; all?: true },
  ): void {
    if (accountId !== undefined) {
      const rt = this.runtimes.get(accountId);
      rt?.transport?.invalidateSettledTurnAnchors?.(filter);
      return;
    }
    for (const rt of this.runtimes.values()) {
      rt.transport?.invalidateSettledTurnAnchors?.(filter);
    }
  }

  private async handleLateAssistantBubbles(
    accountId: string,
    payload: MuseLateAssistantSyncPayload,
  ): Promise<MuseLateAssistantSyncResult> {
    const stageDir = this.runtimes.get(accountId)?.transport?.getStageDir?.() ?? null;
    const cleanupPayloadTempMedia = () => {
      for (const m of payload.media) {
        const expectedReqPrefix = stageDir ? (m.item.reqId ?? "__missing_req_id__") : undefined;
        const safePath = this.isAllowedStagePath(m.item.tempPath, stageDir, expectedReqPrefix);
        if (safePath) this.cleanupStagedFile(safePath, Boolean(stageDir));
      }
    };
    const unlinkStored = (paths: string[]) => {
      for (const p of paths) {
        try {
          fs.unlinkSync(p);
        } catch {
          // ignore cleanup failure
        }
      }
    };

    if (
      this.shuttingDown ||
      this.isAccountQuarantined(accountId) ||
      payload.signal.aborted ||
      !payload.isStillValid()
    ) {
      cleanupPayloadTempMedia();
      return { ok: false, retryable: false };
    }

    const activeSecrets = this.getActiveEphemeralSecrets();
    const cleanedAssistants: Array<{ id: string; text: string; fingerprint: string }> = [];
    for (const a of payload.assistants) {
      if (!a.text.trim()) continue;
      // Strip stray inline [[STUDIO_TITLE: ...]] tags without re-firing onSessionTitle.
      const te = new MuseTitleTagExtractor();
      const p1 = te.push(a.text);
      const p2 = te.finish();
      const stripped = `${p1.text}${p2.text}`.trim();
      if (!stripped) continue;
      let safe = redactMuseText(stripped, this.redactContext).text;
      // Fail-closed exact-secret guard (covers closed non-clean turn tokens in recentTurnSecrets).
      let leaked = false;
      for (const entry of activeSecrets) {
        if (entry.value.length >= 6 && safe.includes(entry.value)) {
          safe = safe.split(entry.value).join(entry.mask);
          if (safe.includes(entry.value)) {
            leaked = true;
            break;
          }
        }
      }
      if (leaked || !safe.trim()) continue;
      cleanedAssistants.push({
        id: a.id,
        text: safe,
        fingerprint: a.fingerprint,
      });
    }

    const ingestedMedia: Array<{
      key: string;
      bytes: number;
      markdown: string;
      storedFilePath: string;
    }> = [];
    for (const m of payload.media) {
      const expectedReqPrefix = stageDir ? (m.item.reqId ?? "__missing_req_id__") : undefined;
      if (payload.signal.aborted || !payload.isStillValid() || this.isAccountQuarantined(accountId)) {
        cleanupPayloadTempMedia();
        unlinkStored(ingestedMedia.map((x) => x.storedFilePath));
        return { ok: false, retryable: false };
      }
      const saved = this.ingestStagedMediaWithPath(
        payload.studioSessionId,
        m.item,
        stageDir,
        expectedReqPrefix,
      );
      if (saved) {
        ingestedMedia.push({
          key: m.src,
          bytes: saved.bytes,
          markdown: saved.markdown,
          storedFilePath: saved.storedFilePath,
        });
      }
    }

    if (cleanedAssistants.length === 0 && ingestedMedia.length === 0) {
      return { ok: true, acceptedMediaSrcs: [] };
    }
    if (
      this.shuttingDown ||
      this.isAccountQuarantined(accountId) ||
      payload.signal.aborted ||
      !payload.isStillValid()
    ) {
      unlinkStored(ingestedMedia.map((x) => x.storedFilePath));
      return { ok: false, retryable: false };
    }
    const hook = this.lifecycleHooks.onLateAssistantTurnContent;
    if (!hook) {
      unlinkStored(ingestedMedia.map((x) => x.storedFilePath));
      return { ok: false, retryable: false };
    }
    let res: ReturnType<NonNullable<MuseLifecycleHooks["onLateAssistantTurnContent"]>>;
    try {
      res = hook({
        accountId,
        studioSessionId: payload.studioSessionId,
        studioTurnId: payload.studioTurnId,
        threadId: payload.threadId,
        museTurnId: payload.museTurnId,
        assistants: cleanedAssistants,
        mediaItems: ingestedMedia,
      });
    } catch (err) {
      unlinkStored(ingestedMedia.map((x) => x.storedFilePath));
      throw err;
    }
    if (!res.ok) {
      unlinkStored(ingestedMedia.map((x) => x.storedFilePath));
      return { ok: false, retryable: Boolean(res.retryable), acceptedMediaSrcs: [] };
    }
    if (!res.changed) {
      unlinkStored(ingestedMedia.map((x) => x.storedFilePath));
      return { ok: true, acceptedMediaSrcs: [] };
    }
    if (res.rejectedMediaKeys && res.rejectedMediaKeys.length > 0) {
      const rejected = new Set(res.rejectedMediaKeys);
      unlinkStored(
        ingestedMedia.filter((x) => rejected.has(x.key)).map((x) => x.storedFilePath),
      );
    }
    const bgPending = this.unfinishedBgWorkByAccount.get(accountId);
    if (bgPending && bgPending.threadId === payload.threadId) {
      this.unfinishedBgWorkByAccount.delete(accountId);
    }
    return { ok: true, acceptedMediaSrcs: res.acceptedMediaKeys ?? [] };
  }

  private async disposeTransport(runtime: MuseAccountRuntime): Promise<void> {
    this.watcher?.stopAccount(runtime.accountId);
    const t = runtime.transport;
    if (!t) return;
    await t.stopIdleWatch?.().catch(() => {});
    if (t === this.defaultTransport) {
      try {
        await t.reload();
      } catch {
        // ignore reload error on injected test transport
      }
      return;
    }
    runtime.transport = null;
    try {
      await t.close();
    } catch {
      // ignore close failure
    }
  }

  private enterOperation(accountId: string): {
    runtime: MuseAccountRuntime;
    gen: number;
    release: () => void;
  } {
    if (this.shuttingDown) {
      throw new MuseStoreError("Dịch vụ Muse đang dừng.", 503);
    }
    const rt = this.getOrCreateRuntime(accountId);
    if (rt.state !== "ready") {
      throw new MuseStoreError(MUSE_CONFLICT_ERROR, 409);
    }
    rt.activeOps += 1;
    const gen = rt.generation;
    let released = false;
    return {
      runtime: rt,
      gen,
      release: () => {
        if (released) return;
        released = true;
        rt.activeOps = Math.max(0, rt.activeOps - 1);
      },
    };
  }

  private runAccountMutation<T>(
    accountId: string,
    targetState: "updating" | "deleting",
    fn: (runtime: MuseAccountRuntime) => Promise<T> | T,
  ): Promise<T> {
    const rt = this.getOrCreateRuntime(accountId);
    const run = async (): Promise<T> => {
      // Synchronous check + state transition (no await in between!)
      if (
        rt.state !== "ready" ||
        rt.activeOps > 0 ||
        rt.semaphore.stats().active > 0 ||
        rt.semaphore.stats().queued > 0 ||
        Boolean(this.lifecycleHooks.hasActiveTurnForAccount?.(accountId))
      ) {
        throw new MuseStoreError(MUSE_CONFLICT_ERROR, 409);
      }
      rt.state = targetState;
      rt.generation += 1;
      rt.quotaGeneration += 1;
      rt.quotaCache = null;
      rt.quotaInFlight = null;
      this.resetQuotaFailureState(rt);
      rt.transport?.invalidateQuota?.();
      rt.vmIdPrefix = null;
      try {
        await this.disposeTransport(rt);
        const result = await fn(rt);
        this.bumpSecretVersion();
        if (targetState === "deleting") {
          this.runtimes.delete(accountId);
        } else {
          rt.state = "ready";
        }
        return result;
      } catch (err) {
        if (targetState === "updating" || this.store.hasAccount(accountId)) {
          rt.state = "ready";
          if ((this.store.getAccount(accountId)?.transport ?? "python-worker") === "chrome-cdp") {
            this.ensureChromeIdleWatch(accountId);
          }
        }
        throw err;
      }
    };
    const next = rt.mutationTail.then(run, run);
    rt.mutationTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  hasAccount(accountId: string): boolean {
    return this.store.hasAccount(accountId);
  }

  onOrderChange?: (head?: string) => void;

  bindAccountOrder(onChange: (head?: string) => void) {
    this.onOrderChange = onChange;
    return {
      ids: () => this.store.listAccounts().map(a => a.id),
      current: () => this.store.getDefaultAccountId(),
      select: (id: string) => this.store.setDefaultAccount(id),
    };
  }

  getDefaultAccountId(): string | null {
    return this.store.getDefaultAccountId();
  }

  resolveAccountIdStrict(requestedId?: string | null): string | null {
    const acc = this.store.resolveAccountForRequest(requestedId);
    return acc?.id ?? null;
  }

  listAccountSummaries(): MuseAccountSummary[] {
    const defaultId = this.store.getDefaultAccountId();
    return this.store.listAccounts().map((acc) => {
      const auth = this.store.getAuthConfig(acc.id);
      const rt = this.runtimes.get(acc.id);
      const quarantined = this.isAccountQuarantined(acc.id);
      const quota = quarantined ? null : (rt?.quotaCache?.data ?? null);
      return {
        id: acc.id,
        label: acc.label,
        isDefault: acc.id === defaultId,
        transport: acc.transport ?? "python-worker",
        cdpUrl: acc.cdpUrl ?? null,
        cleanMessageMode: Boolean(acc.cleanMessageMode ?? (acc.transport === "chrome-cdp")),
        mcpTokenConfigured: Boolean(auth?.mcpToken),
        mcpTokenFingerprint: auth?.mcpToken ? fingerprintToken(auth.mcpToken) : null,
        authConfigured: this.isAccountConfigured(acc, auth),
        proxyConfigured: Boolean(auth?.proxyUrl),
        proxyHost: parseProxyHost(auth?.proxyUrl),
        workerConnected: Boolean(rt?.transport?.isConnected()),
        busy: Boolean(
          rt &&
            (rt.state !== "ready" ||
              rt.semaphore.stats().active > 0 ||
              this.hasActiveLeaseForAccount(acc.id)),
        ),
        tierName: quota?.tierName ?? acc.tierName ?? null,
        vmIdPrefix: rt?.vmIdPrefix ?? null,
        quota,
        quotaError: quarantined ? null : (rt?.quotaError ?? null),
        intrusionWatchEnabled: Boolean(acc.intrusionWatchEnabled),
        watch: this.watcher
          ? this.watcher.getSummary(acc.id, this.isWatchEnabledForAccount(acc))
          : makeDefaultOffWatchSummary(this.isWatchEnabledForAccount(acc)),
        createdAt: acc.createdAt,
        updatedAt: acc.updatedAt,
      };
    });
  }

  private hasActiveLeaseForAccount(accountId: string): boolean {
    for (const lease of this.activeLeases.values()) {
      if (lease.accountId === accountId && !lease.signal.aborted && Date.now() <= lease.expiresAt) {
        return true;
      }
    }
    return false;
  }

  private toLeaseSummary(lease: MuseLease): MuseLeaseSummary {
    return {
      active: true,
      accountId: lease.accountId,
      accountLabel: lease.accountLabel,
      sessionId: lease.sessionId,
      turnId: lease.turnId,
      projectPath: lease.projectPath,
      projectName: lease.projectName,
      writable: lease.writable,
      sandboxExec: lease.sandboxExec,
      expiresAt: lease.expiresAt,
      inFlightMcpCalls: lease.inFlightMcpCalls,
    };
  }

  private listActiveLeaseSummaries(): MuseLeaseSummary[] {
    const now = Date.now();
    const out: MuseLeaseSummary[] = [];
    for (const lease of this.activeLeases.values()) {
      if (now <= lease.expiresAt && !lease.signal.aborted) {
        out.push(this.toLeaseSummary(lease));
      }
    }
    return out;
  }

  private buildStatusPayload(c: Context, requestedAccountId?: string | null) {
    const targetAcc = this.store.resolveAccountForRequest(requestedAccountId);
    const defaultAccountId = this.store.getDefaultAccountId();
    const accounts = this.listAccountSummaries();
    const leases = this.listActiveLeaseSummaries();
    const selectedSummary = targetAcc
      ? accounts.find((a) => a.id === targetAcc.id) ?? null
      : null;
    const selectedLease =
      (targetAcc ? leases.find((l) => l.accountId === targetAcc.id) : leases[0]) ?? null;
    const storedCfg = this.getStoredConfig();
    return {
      endpointUrl: this.resolveEndpointUrl(c),
      tokenFingerprint: fingerprintToken(this.token),
      toolNames: this.getExposedToolNames(storedCfg),
      accountId: targetAcc?.id ?? null,
      defaultAccountId,
      authConfigured: Boolean(selectedSummary?.authConfigured),
      proxyConfigured: Boolean(selectedSummary?.proxyConfigured),
      proxyHost: selectedSummary?.proxyHost ?? null,
      workerConnected: Boolean(selectedSummary?.workerConnected),
      quota: selectedSummary?.quota ?? null,
      lease: selectedLease ?? ({ active: false } as const),
      accounts,
      leases,
    };
  }

  async getQuota(
    forceRefresh = false,
    requestedAccountId?: string | null,
  ): Promise<{
    ok: boolean;
    accountId: string | null;
    quota: MuseQuotaSnapshot | null;
    cached: boolean;
    error: string | null;
  }> {
    let acc: MuseAccountRecord | null;
    try {
      acc = this.store.resolveAccountForRequest(requestedAccountId);
    } catch (err) {
      return {
        ok: false,
        accountId: requestedAccountId ?? null,
        quota: null,
        cached: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (!acc) {
      return { ok: false, accountId: null, quota: null, cached: false, error: "Chưa cấu hình tài khoản Muse." };
    }
    if (this.isAccountQuarantined(acc.id)) {
      this.invalidateQuotaOnQuarantine(acc.id);
      return {
        ok: false,
        accountId: acc.id,
        quota: null,
        cached: false,
        error: `Tài khoản Muse "${acc.label}" đang bị khóa cách ly do phát hiện hoạt động lạ. Vào Settings → Muse để kiểm tra và mở khóa.`,
      };
    }
    const isChromeCdp = (acc.transport ?? "python-worker") === "chrome-cdp";
    if (isChromeCdp) {
      if (!acc.cdpUrl?.trim()) {
        return { ok: false, accountId: acc.id, quota: null, cached: false, error: "Chưa cấu hình CDP URL cho Chrome GUI." };
      }
    } else {
      const auth = this.store.getAuthConfig(acc.id);
      if (!auth?.cookie) {
        return { ok: false, accountId: acc.id, quota: null, cached: false, error: "Chưa cấu hình Cookie Muse." };
      }
    }
    const rt = this.getOrCreateRuntime(acc.id);
    const now = Date.now();
    if (!forceRefresh && rt.quotaCache && now < rt.quotaCache.expiresAt) {
      return { ok: true, accountId: acc.id, quota: rt.quotaCache.data, cached: true, error: null };
    }
    if (!forceRefresh && rt.quotaCooldownUntil > now) {
      return {
        ok: false,
        accountId: acc.id,
        quota: rt.quotaCache?.data ?? null,
        cached: false,
        error: rt.quotaError || "Tạm hoãn kiểm tra hạn mức Muse do lỗi gần đây.",
      };
    }
    if (forceRefresh && rt.quotaRateLimitUntil > now) {
      return {
        ok: false,
        accountId: acc.id,
        quota: rt.quotaCache?.data ?? null,
        cached: false,
        error: rt.quotaError || "Muse đang giới hạn tần suất (HTTP 429), vui lòng thử lại sau.",
      };
    }
    if (
      isChromeCdp &&
      (rt.semaphore.stats().active > 0 || this.hasActiveLeaseForAccount(acc.id))
    ) {
      return {
        ok: false,
        accountId: acc.id,
        quota: rt.quotaCache?.data ?? null,
        cached: false,
        error: "Tài khoản Muse đang xử lý lượt chat, tạm hoãn làm mới hạn mức.",
      };
    }

    let op: ReturnType<MuseService["enterOperation"]>;
    try {
      op = this.enterOperation(acc.id);
    } catch (err) {
      return {
        ok: false,
        accountId: acc.id,
        quota: rt.quotaCache?.data ?? null,
        cached: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    let transport: MuseTransport;
    try {
      transport = this.ensureTransport(op.runtime);
    } catch (err) {
      op.release();
      return {
        ok: false,
        accountId: acc.id,
        quota: rt.quotaCache?.data ?? null,
        cached: false,
        error: this.sanitizeMsg(err instanceof Error ? err.message : String(err)),
      };
    }
    if (!transport.quota) {
      op.release();
      return {
        ok: false,
        accountId: acc.id,
        quota: rt.quotaCache?.data ?? null,
        cached: false,
        error: "Muse transport does not support quota lookup.",
      };
    }

    if (!rt.quotaInFlight) {
      const capturedGen = op.gen;
      const capturedQuotaGen = rt.quotaGeneration;
      const isStale = () =>
        rt.generation !== capturedGen ||
        rt.quotaGeneration !== capturedQuotaGen ||
        rt.state !== "ready";
      const inFlightPromise: NonNullable<MuseAccountRuntime["quotaInFlight"]> = transport
        .quota()
        .then((res) => {
          if (this.isAccountQuarantined(acc.id)) {
            this.invalidateQuotaOnQuarantine(acc.id);
            return {
              ok: false,
              accountId: acc.id,
              quota: null,
              cached: false,
              error: `Tài khoản Muse "${acc.label}" đang bị khóa cách ly do phát hiện hoạt động lạ. Vào Settings → Muse để kiểm tra và mở khóa.`,
            };
          }
          if (isStale()) {
            return {
              ok: false,
              accountId: acc.id,
              quota: null,
              cached: false,
              error: "Tài khoản Muse đã thay đổi hoặc vừa được mở khóa trong lúc kiểm tra hạn mức.",
            };
          }
          if (res.ok && res.quota) {
            rt.quotaCache = { data: res.quota, expiresAt: Date.now() + QUOTA_CACHE_TTL_MS };
            this.resetQuotaFailureState(rt);
            this.store.updateTierName(acc.id, res.quota.tierName ?? null);
            return { ok: true, accountId: acc.id, quota: res.quota, cached: false, error: null };
          }
          const msg = this.sanitizeMsg(res.error || "Không lấy được hạn mức Muse.");
          if (/đang xử lý lượt chat|đang tải lại/i.test(msg)) {
            return {
              ok: false,
              accountId: acc.id,
              quota: rt.quotaCache?.data ?? null,
              cached: false,
              error: msg,
            };
          }
          this.recordQuotaFailure(rt, msg, {
            httpStatus: res.httpStatus,
            isAuthError: res.isAuthError,
            isRateLimit: res.isRateLimit,
          });
          return {
            ok: false,
            accountId: acc.id,
            quota: rt.quotaCache?.data ?? null,
            cached: false,
            error: msg,
          };
        })
        .catch((err) => {
          if (this.isAccountQuarantined(acc.id)) {
            this.invalidateQuotaOnQuarantine(acc.id);
            return {
              ok: false,
              accountId: acc.id,
              quota: null,
              cached: false,
              error: `Tài khoản Muse "${acc.label}" đang bị khóa cách ly do phát hiện hoạt động lạ. Vào Settings → Muse để kiểm tra và mở khóa.`,
            };
          }
          const msg = this.sanitizeMsg(err instanceof Error ? err.message : String(err));
          if (isStale()) {
            return {
              ok: false,
              accountId: acc.id,
              quota: null,
              cached: false,
              error: "Tài khoản Muse đã thay đổi hoặc vừa được mở khóa trong lúc kiểm tra hạn mức.",
            };
          }
          if (!/đang xử lý lượt chat|đang tải lại/i.test(msg)) {
            this.recordQuotaFailure(rt, msg);
          }
          return {
            ok: false,
            accountId: acc.id,
            quota: rt.quotaCache?.data ?? null,
            cached: false,
            error: msg,
          };
        })
        .finally(() => {
          if (rt.quotaInFlight === inFlightPromise) {
            rt.quotaInFlight = null;
          }
          op.release();
        });
      rt.quotaInFlight = inFlightPromise;
    } else {
      op.release();
    }
    return rt.quotaInFlight;
  }

  async getAllQuotas(forceRefresh = false): Promise<
    Record<
      string,
      {
        ok: boolean;
        accountId: string | null;
        quota: MuseQuotaSnapshot | null;
        cached: boolean;
        error: string | null;
      }
    >
  > {
    const accounts = this.store.listAccounts();
    const out: Record<
      string,
      {
        ok: boolean;
        accountId: string | null;
        quota: MuseQuotaSnapshot | null;
        cached: boolean;
        error: string | null;
      }
    > = {};
    await Promise.all(
      accounts.map(async (acc) => {
        const release = await this.quotaBatchSemaphore.acquire();
        try {
          out[acc.id] = await this.getQuota(forceRefresh, acc.id);
        } finally {
          release();
        }
      }),
    );
    return out;
  }

  private isAllowedStagePath(
    tempPath: string,
    expectedStageDir?: string | null,
    expectedReqPrefix?: string,
  ): string | null {
    if (typeof tempPath !== "string" || !tempPath) return null;
    try {
      const resolved = path.resolve(tempPath);
      const fileLst = fs.lstatSync(resolved);
      if (fileLst.isSymbolicLink() || !fileLst.isFile()) return null;
      const parentDir = path.dirname(resolved);
      const parentLst = fs.lstatSync(parentDir);
      if (parentLst.isSymbolicLink() || !parentLst.isDirectory()) return null;
      const realParent = fs.realpathSync(parentDir);
      const realFile = path.join(realParent, path.basename(resolved));

      if (expectedStageDir) {
        const realStage = fs.realpathSync(expectedStageDir);
        if (realParent !== realStage) return null;
        if (expectedReqPrefix && !path.basename(realFile).startsWith(`${expectedReqPrefix}_`)) {
          return null;
        }
        return realFile;
      }

      const tmpRoot = path.resolve(os.tmpdir());
      const realTmpRoot = fs.existsSync(tmpRoot) ? fs.realpathSync(tmpRoot) : tmpRoot;
      const baseDirName = path.basename(realParent);
      const grandParent = path.dirname(realParent);
      if (
        (grandParent !== tmpRoot && grandParent !== realTmpRoot) ||
        !baseDirName.startsWith("muse-media-")
      ) {
        return null;
      }
      return realFile;
    } catch {
      return null;
    }
  }

  private cleanupStagedFile(resolvedPath: string, preserveParent = false): void {
    try {
      fs.unlinkSync(resolvedPath);
    } catch {
      // ignore
    }
    if (preserveParent) return;
    try {
      const parent = path.dirname(resolvedPath);
      if (fs.readdirSync(parent).length === 0) {
        fs.rmdirSync(parent);
      }
    } catch {
      // ignore
    }
  }

  private ingestStagedMedia(
    sessionId: string,
    item: MuseMediaItem,
    expectedStageDir?: string | null,
    expectedReqPrefix?: string,
  ): string | null {
    return (
      this.ingestStagedMediaWithPath(sessionId, item, expectedStageDir, expectedReqPrefix)
        ?.markdown ?? null
    );
  }

  private ingestStagedMediaWithPath(
    sessionId: string,
    item: MuseMediaItem,
    expectedStageDir?: string | null,
    expectedReqPrefix?: string,
  ): { markdown: string; storedFilePath: string; bytes: number } | null {
    const resolvedTemp = this.isAllowedStagePath(item.tempPath, expectedStageDir, expectedReqPrefix);
    if (!resolvedTemp) {
      try {
        const resolved = path.resolve(item.tempPath);
        const fileLst = fs.lstatSync(resolved);
        if (fileLst.isSymbolicLink()) {
          const parentDir = path.dirname(resolved);
          const parentLst = fs.lstatSync(parentDir);
          if (!parentLst.isSymbolicLink() && parentLst.isDirectory()) {
            const realParent = fs.realpathSync(parentDir);
            const inAllowed = expectedStageDir
              ? realParent === fs.realpathSync(expectedStageDir)
              : (() => {
                  const tmpRoot = path.resolve(os.tmpdir());
                  const realTmpRoot = fs.existsSync(tmpRoot) ? fs.realpathSync(tmpRoot) : tmpRoot;
                  const grandParent = path.dirname(realParent);
                  return (
                    (grandParent === tmpRoot || grandParent === realTmpRoot) &&
                    path.basename(realParent).startsWith("muse-media-")
                  );
                })();
            if (inAllowed) {
              this.cleanupStagedFile(
                path.join(realParent, path.basename(resolved)),
                Boolean(expectedStageDir),
              );
            }
          }
        }
      } catch {
        // ignore
      }
      return null;
    }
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
      this.cleanupStagedFile(resolvedTemp, Boolean(expectedStageDir));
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
    const storedFilePath = path.join(dir, storedName);
    fs.writeFileSync(storedFilePath, buf, { mode: 0o600 });

    const url = `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(storedName)}`;
    const caption =
      (item.label || item.filename || finalBase)
        .replace(/[\r\n\[\]()]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160) || finalBase;
    const finalExt = path.extname(finalBase).toLowerCase();
    const isInline = INLINE_MEDIA_EXTS.has(finalExt) || item.kind === "image" || item.kind === "video" || item.kind === "audio";
    return {
      markdown: isInline ? `![${caption}](${url})` : `[${caption}](${url})`,
      storedFilePath,
      bytes: buf.byteLength,
    };
  }

  rotateToken(): string {
    const fresh = generateMuseToken();
    const filePath = this.getTokenFilePath();
    if (filePath) safeWriteText0600(filePath, `${fresh}\n`);
    this.token = fresh;
    this.recentTurnSecrets.clear();
    this.unfinishedBgWorkByAccount.clear();
    this.bumpSecretVersion();
    this.revokeLeases({ all: true });
    return fresh;
  }

  getActiveEphemeralSecrets(): ExactSecretEntry[] {
    const now = Date.now();
    let pruned = false;
    for (const [k, entry] of this.recentTurnSecrets) {
      if (entry.expiresAt <= now) {
        this.recentTurnSecrets.delete(k);
        pruned = true;
      }
    }
    if (pruned) {
      this.bumpSecretVersion();
    }
    if (this.cachedSecretVersion === this.secretVersion) {
      return this.cachedSecrets;
    }
    const seen = new Set<string>();
    const out: ExactSecretEntry[] = [];
    const push = (value: string | undefined | null, mask: string) => {
      if (!value || value.length < 6 || seen.has(value)) return;
      seen.add(value);
      out.push({ value, mask });
    };
    push(this.token, "[REDACTED_MUSE_MCP_TOKEN]");
    for (const lease of this.activeLeases.values()) {
      if (!lease.cleanMessageMode) {
        push(lease.rawLeaseToken, "[REDACTED_MUSE_LEASE]");
      }
    }
    for (const entry of this.recentTurnSecrets.values()) {
      push(entry.value, "[REDACTED_MUSE_LEASE]");
    }
    for (const { auth } of this.store.getAllCachedAuthConfigs()) {
      if (auth.mcpToken && auth.mcpToken.length >= 12) {
        push(auth.mcpToken, "[REDACTED_MUSE_MCP_TOKEN]");
      }
      if (auth.cookie && auth.cookie.length >= 8) {
        push(auth.cookie, "[REDACTED_MUSE_COOKIE]");
        for (const part of auth.cookie.split(";")) {
          const eq = part.indexOf("=");
          if (eq > 0) {
            const val = part.slice(eq + 1).trim();
            if (val.length >= 8) push(val, "[REDACTED_MUSE_COOKIE]");
          }
        }
      }
      if (auth.proxyUrl) {
        try {
          const parsed = new URL(auth.proxyUrl);
          if (parsed.password && parsed.password.length >= 6) {
            push(parsed.password, "[REDACTED_PROXY_PASSWORD]");
            const decoded = decodeURIComponent(parsed.password);
            if (decoded.length >= 6) push(decoded, "[REDACTED_PROXY_PASSWORD]");
          }
        } catch {
          // ignore invalid proxy URL
        }
      }
    }
    this.cachedSecretVersion = this.secretVersion;
    this.cachedSecrets = out;
    return out;
  }

  private sanitizeMsg(raw: string): string {
    return redactMuseText(raw, this.redactContext).text;
  }

  revokeLeases(filter: {
    turnId?: string;
    accountId?: string;
    sessionId?: string;
    all?: true;
  }): number {
    let revoked = 0;
    const toRemove: string[] = [];
    for (const [tokenHash, lease] of this.activeLeases.entries()) {
      const match =
        filter.all === true ||
        (filter.turnId !== undefined && lease.turnId === filter.turnId) ||
        (filter.turnId === undefined &&
          (filter.accountId !== undefined || filter.sessionId !== undefined) &&
          (filter.accountId === undefined || lease.accountId === filter.accountId) &&
          (filter.sessionId === undefined || lease.sessionId === filter.sessionId));
      if (!match) continue;
      lease.admissionState = "closed";
      if (!lease.privilegedController.signal.aborted) {
        lease.privilegedController.abort(new Error("Muse lease đã bị thu hồi."));
      }
      if (!lease.controller.signal.aborted) {
        lease.controller.abort(new Error("Muse lease đã bị thu hồi."));
      }
      if (lease.extMcpToken) {
        this.extMcpProxy?.revokeTurnToken(lease.extMcpToken);
        lease.extMcpToken = null;
      }
      if (lease.taskMcpToken) {
        this.taskMcpServer?.revokeTurnToken(lease.taskMcpToken);
        lease.taskMcpToken = null;
      }
      this.clearApprovals({ turnId: lease.turnId });
      toRemove.push(tokenHash);
      revoked += 1;
    }
    for (const h of toRemove) {
      const removed = this.activeLeases.get(h);
      this.activeLeases.delete(h);
      if (removed && this.activeLeaseByAccount.get(removed.accountId) === removed) {
        this.activeLeaseByAccount.delete(removed.accountId);
      }
    }
    if (filter.all === true) {
      this.clearApprovals();
    }
    if (revoked > 0) {
      this.bumpSecretVersion();
    }
    return revoked;
  }

  private assertNotQuarantined(accountId: string, accountLabel?: string): void {
    if (this.isAccountQuarantined(accountId)) {
      const label = accountLabel || this.store.getAccount(accountId)?.label || accountId;
      throw new Error(
        `Tài khoản Muse "${label}" đang bị khóa cách ly do phát hiện hoạt động lạ. Vào Settings → Muse để kiểm tra và mở khóa.`,
      );
    }
  }

  revokeLease(): void {
    this.revokeLeases({ all: true });
  }

  private clearApprovals(filter?: {
    sessionId?: string;
    turnId?: string;
    accountId?: string;
  }): void {
    const keep: typeof this.approvalQueue = [];
    for (const entry of this.approvalQueue) {
      const matches =
        !filter ||
        ((filter.sessionId === undefined || entry.sessionId === filter.sessionId) &&
          (filter.turnId === undefined || entry.turnId === filter.turnId) &&
          (filter.accountId === undefined || entry.accountId === filter.accountId));
      if (matches) {
        entry.item.cleanup();
        entry.item.resolve(false);
      } else {
        keep.push(entry);
      }
    }
    this.approvalQueue = keep;
  }

  async closeAll(): Promise<void> {
    this.shuttingDown = true;
    this.recentTurnSecrets.clear();
    this.unfinishedBgWorkByAccount.clear();
    this.bumpSecretVersion();
    this.watcher?.stopAll();
    this.revokeLeases({ all: true });
    const transports = new Set<MuseTransport>();
    for (const rt of this.runtimes.values()) {
      if (rt.transport) {
        transports.add(rt.transport);
        rt.transport = null;
      }
    }
    await Promise.all(
      [...transports].map(async (t) => {
        try {
          await t.stopIdleWatch?.().catch(() => {});
          await t.close();
        } catch {
          // ignore close error on shutdown
        }
      }),
    );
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

  private resolveQueryAndBodyAccountId(
    queryAccountId?: string | null,
    bodyAccountId?: string | null,
  ): { ok: true; accountId?: string } | { ok: false; error: string } {
    const q = queryAccountId?.trim() || undefined;
    const b = bodyAccountId?.trim() || undefined;
    if (q && b && q !== b) {
      return { ok: false, error: "Query accountId và body accountId không khớp." };
    }
    return { ok: true, accountId: q ?? b };
  }

  private routeError(c: Context, err: unknown): Response {
    if (err instanceof MuseAccountNotFoundError) {
      return jsonNoStore(c, { error: err.message, code: err.code }, 404);
    }
    if (err instanceof MuseStoreError) {
      return jsonNoStore(c, { error: err.message }, err.status);
    }
    return jsonNoStore(c, { error: this.sanitizeMsg(err instanceof Error ? err.message : String(err)) }, 500);
  }

  registerApiRoutes(app: Hono): void {
    app.get("/api/muse/status", (c) => {
      try {
        const accountId = c.req.query("accountId")?.trim() || undefined;
        return jsonNoStore(c, this.buildStatusPayload(c, accountId));
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.get("/api/muse/quota", async (c) => {
      const refresh = c.req.query("refresh");
      const force = refresh === "1" || refresh === "true";
      const all = c.req.query("all") === "1" || c.req.query("all") === "true";
      const accountId = c.req.query("accountId")?.trim() || undefined;
      if (all) {
        const quotas = await this.getAllQuotas(force);
        const targetId = accountId ?? this.store.getDefaultAccountId();
        const primary = targetId ? quotas[targetId] : null;
        return jsonNoStore(c, {
          ok: primary ? primary.ok : Object.values(quotas).some((q) => q.ok),
          accountId: targetId ?? null,
          quota: primary?.quota ?? null,
          cached: primary?.cached ?? false,
          error: primary?.error ?? null,
          quotas,
        });
      }
      if (accountId && !this.store.hasAccount(accountId)) {
        return jsonNoStore(
          c,
          { ok: false, accountId, quota: null, cached: false, error: `Không tìm thấy tài khoản Muse "${accountId}".`, code: "MUSE_ACCOUNT_NOT_FOUND" },
          404,
        );
      }
      const res = await this.getQuota(force, accountId);
      return jsonNoStore(c, res);
    });

    app.post("/api/muse/token/reveal", (c) => {
      return jsonNoStore(c, { token: this.token, tokenFingerprint: fingerprintToken(this.token) });
    });

    app.post("/api/muse/token/rotate", (c) => {
      const token = this.rotateToken();
      return jsonNoStore(c, { token, tokenFingerprint: fingerprintToken(token) });
    });

    app.post("/api/muse/accounts/:id/token/reveal", (c) => {
      const id = c.req.param("id")?.trim() ?? "";
      try {
        const existing = this.store.resolveAccountForRequest(id);
        if (!existing) throw new MuseAccountNotFoundError(id);
        const token = this.store.getOrCreateAccountMcpToken(existing.id);
        this.bumpSecretVersion();
        return jsonNoStore(c, {
          accountId: existing.id,
          token,
          tokenFingerprint: fingerprintToken(token),
        });
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.post("/api/muse/accounts/:id/token/rotate", (c) => {
      const id = c.req.param("id")?.trim() ?? "";
      try {
        const existing = this.store.resolveAccountForRequest(id);
        if (!existing) throw new MuseAccountNotFoundError(id);
        const token = this.store.rotateAccountMcpToken(existing.id);
        this.bumpSecretVersion();
        this.revokeLeases({ accountId: existing.id });
        return jsonNoStore(c, {
          accountId: existing.id,
          token,
          tokenFingerprint: fingerprintToken(token),
        });
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.post("/api/muse/accounts", async (c) => {
      const raw = await c.req.json().catch(() => null);
      const parsed = CreateMuseAccountBodySchema.safeParse(raw);
      if (!parsed.success) {
        return jsonNoStore(c, { error: "Invalid account payload", details: parsed.error.flatten() }, 400);
      }
      try {
        const safeValidateCdp = (raw: string): string => {
          try {
            return validateMuseCdpUrl(raw);
          } catch (e) {
            throw new MuseStoreError(e instanceof Error ? e.message : String(e), 400);
          }
        };
        const transport = parsed.data.transport ?? "python-worker";
        const cdpUrl =
          parsed.data.cdpUrl !== undefined && parsed.data.cdpUrl.trim()
            ? safeValidateCdp(parsed.data.cdpUrl)
            : transport === "chrome-cdp"
              ? (() => {
                  throw new MuseStoreError("CDP URL không được để trống khi dùng Chrome GUI.", 400);
                })()
              : null;
        const proxyUrl = parsed.data.proxyUrl !== undefined ? validateProxyUrl(parsed.data.proxyUrl) : "";
        const acc = this.store.createAccount({
          label: parsed.data.label,
          transport,
          cookie: parsed.data.cookie ?? "",
          cdpUrl,
          cleanMessageMode: parsed.data.cleanMessageMode,
          proxyUrl,
          makeDefault: parsed.data.makeDefault,
          intrusionWatchEnabled: transport === "chrome-cdp" ? false : parsed.data.intrusionWatchEnabled,
        });
        this.onOrderChange?.(parsed.data.makeDefault ? acc.id : undefined);
        this.getOrCreateRuntime(acc.id);
        this.bumpSecretVersion();
        if (acc.intrusionWatchEnabled && transport !== "chrome-cdp") {
          this.watcher?.syncAccountWatch(acc.id);
        } else if (transport === "chrome-cdp" && acc.cdpUrl?.trim()) {
          this.ensureChromeIdleWatch(acc.id);
        }
        const status = this.buildStatusPayload(c, acc.id);
        const account = status.accounts.find((a) => a.id === acc.id) ?? null;
        return jsonNoStore(c, { ok: true, account, status }, 201);
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.patch("/api/muse/accounts/:id", async (c) => {
      const id = c.req.param("id")?.trim() ?? "";
      const raw = await c.req.json().catch(() => null);
      const parsed = UpdateMuseAccountBodySchema.safeParse(raw);
      if (!parsed.success) {
        return jsonNoStore(c, { error: "Invalid account update payload", details: parsed.error.flatten() }, 400);
      }
      try {
        const existing = this.store.resolveAccountForRequest(id);
        if (!existing) throw new MuseAccountNotFoundError(id);
        const nextTransport = parsed.data.transport ?? (existing.transport ?? "python-worker");
        const cdpUrl =
          parsed.data.cdpUrl === undefined
            ? undefined
            : parsed.data.cdpUrl && parsed.data.cdpUrl.trim()
              ? (() => {
                  try {
                    return validateMuseCdpUrl(parsed.data.cdpUrl);
                  } catch (e) {
                    throw new MuseStoreError(e instanceof Error ? e.message : String(e), 400);
                  }
                })()
              : null;
        const proxyUrl =
          parsed.data.proxyUrl !== undefined ? validateProxyUrl(parsed.data.proxyUrl) : undefined;
        const mutatesTransport =
          parsed.data.cookie !== undefined ||
          parsed.data.proxyUrl !== undefined ||
          parsed.data.transport !== undefined ||
          parsed.data.cdpUrl !== undefined ||
          parsed.data.cleanMessageMode !== undefined;

        const updated = mutatesTransport
          ? await this.runAccountMutation(existing.id, "updating", () =>
              this.store.updateAccount(existing.id, {
                label: parsed.data.label,
                transport: parsed.data.transport,
                cookie: parsed.data.cookie,
                cdpUrl,
                cleanMessageMode: parsed.data.cleanMessageMode,
                proxyUrl,
                intrusionWatchEnabled:
                  nextTransport === "chrome-cdp" ? false : parsed.data.intrusionWatchEnabled,
              }),
            )
          : this.store.updateAccount(existing.id, {
              label: parsed.data.label,
              cleanMessageMode: parsed.data.cleanMessageMode,
              intrusionWatchEnabled:
                nextTransport === "chrome-cdp" ? false : parsed.data.intrusionWatchEnabled,
            });

        if (updated.cookieChanged || updated.transportChanged) {
          this.lifecycleHooks.onInvalidateAccountSessions?.(existing.id);
        }
        if (
          updated.watchChanged ||
          (mutatesTransport && updated.account.intrusionWatchEnabled && nextTransport !== "chrome-cdp")
        ) {
          this.watcher?.syncAccountWatch(existing.id);
        }
        if (nextTransport === "chrome-cdp") {
          this.ensureChromeIdleWatch(existing.id);
        }
        const status = this.buildStatusPayload(c, existing.id);
        const account = status.accounts.find((a) => a.id === existing.id) ?? null;
        return jsonNoStore(c, { ok: true, account, status });
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.post("/api/muse/accounts/default", async (c) => {
      const raw = await c.req.json().catch(() => null);
      const parsed = SetDefaultMuseAccountBodySchema.safeParse(raw);
      if (!parsed.success) {
        return jsonNoStore(c, { error: "Invalid accountId payload" }, 400);
      }
      try {
        const acc = this.store.setDefaultAccount(parsed.data.accountId);
        this.onOrderChange?.(acc.id);
        return jsonNoStore(c, { ok: true, status: this.buildStatusPayload(c, acc.id) });
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.delete("/api/muse/accounts/:id", async (c) => {
      const id = c.req.param("id")?.trim() ?? "";
      try {
        const existing = this.store.resolveAccountForRequest(id);
        if (!existing) throw new MuseAccountNotFoundError(id);
        await this.runAccountMutation(existing.id, "deleting", () => {
          this.store.deleteAccount(existing.id);
          this.onOrderChange?.();
        });
        this.watcher?.purgeAccount(existing.id);
        this.localQuarantinedAccounts.delete(existing.id);
        this.lifecycleHooks.onInvalidateAccountSessions?.(existing.id);
        return jsonNoStore(c, { ok: true, status: this.buildStatusPayload(c) });
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.get("/api/muse/audit", (c) => {
      try {
        const requestedId = c.req.query("accountId")?.trim() || undefined;
        const targetAcc = this.store.resolveAccountForRequest(requestedId);
        if (!targetAcc) {
          return jsonNoStore(c, { error: "Chưa cấu hình tài khoản Muse." }, 404);
        }
        const limitRaw = Number(c.req.query("limit") ?? "50");
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.floor(limitRaw))) : 50;
        const watchEnabled = this.isWatchEnabledForAccount(targetAcc);
        return jsonNoStore(c, {
          accountId: targetAcc.id,
          watch: this.watcher
            ? this.watcher.getSummary(targetAcc.id, watchEnabled)
            : makeDefaultOffWatchSummary(watchEnabled),
          alerts: this.watcher ? this.watcher.listAlerts(targetAcc.id, limit) : [],
        });
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.post("/api/muse/audit/check", async (c) => {
      const raw = await c.req.json().catch(() => ({}));
      const parsed = MuseAuditCheckBodySchema.safeParse(raw ?? {});
      if (!parsed.success) {
        return jsonNoStore(c, { error: "Invalid audit check payload" }, 400);
      }
      try {
        const targetAcc = this.store.resolveAccountForRequest(parsed.data.accountId);
        if (!targetAcc) {
          return jsonNoStore(c, { error: "Chưa cấu hình tài khoản Muse." }, 404);
        }
        const watch = this.watcher
          ? await this.watcher.runManualCheck(targetAcc.id)
          : makeDefaultOffWatchSummary(this.isWatchEnabledForAccount(targetAcc));
        return jsonNoStore(c, {
          ok: true,
          accountId: targetAcc.id,
          watch,
          alerts: this.watcher ? this.watcher.listAlerts(targetAcc.id, 50) : [],
        });
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.post("/api/muse/audit/ack", async (c) => {
      const raw = await c.req.json().catch(() => null);
      const parsed = MuseAuditAckBodySchema.safeParse(raw);
      if (!parsed.success) {
        return jsonNoStore(c, { error: "Invalid audit ack payload" }, 400);
      }
      try {
        const targetAcc = this.store.resolveAccountForRequest(parsed.data.accountId);
        if (!targetAcc) throw new MuseAccountNotFoundError(parsed.data.accountId);
        const ackedCount = this.watcher
          ? "all" in parsed.data
            ? this.watcher.ackAlerts(targetAcc.id, { all: true })
            : this.watcher.ackAlerts(targetAcc.id, { alertIds: parsed.data.alertIds })
          : 0;
        const watchEnabled = this.isWatchEnabledForAccount(targetAcc);
        return jsonNoStore(c, {
          ok: true,
          ackedCount,
          accountId: targetAcc.id,
          watch: this.watcher
            ? this.watcher.getSummary(targetAcc.id, watchEnabled)
            : makeDefaultOffWatchSummary(watchEnabled),
        });
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.post("/api/muse/audit/unlock", async (c) => {
      const raw = await c.req.json().catch(() => null);
      const parsed = MuseAuditUnlockBodySchema.safeParse(raw);
      if (!parsed.success) {
        return jsonNoStore(c, { error: "Invalid audit unlock payload" }, 400);
      }
      try {
        const targetAcc = this.store.resolveAccountForRequest(parsed.data.accountId);
        if (!targetAcc) throw new MuseAccountNotFoundError(parsed.data.accountId);
        const isChrome = (targetAcc.transport ?? "python-worker") === "chrome-cdp";
        // H2: Rotate credential based on actual auth mode (cleanMessageMode uses per-account token even on python-worker)
        const isCleanAccount = isChrome || Boolean(targetAcc.cleanMessageMode);
        let tokenRotated = false;
        let tokenFingerprint: string | null = null;
        if (parsed.data.rotateMcpToken) {
          if (isCleanAccount) {
            const newAccountToken = this.store.rotateAccountMcpToken(targetAcc.id);
            this.bumpSecretVersion();
            this.revokeLeases({ accountId: targetAcc.id });
            tokenFingerprint = fingerprintToken(newAccountToken);
          } else {
            this.rotateToken();
            tokenFingerprint = fingerprintToken(this.token);
          }
          tokenRotated = true;
        } else if (isCleanAccount) {
          // L3: Return fingerprint matching the credential actually used by this account
          const curAccToken = this.store.getAccountMcpToken(targetAcc.id);
          tokenFingerprint = curAccToken ? fingerprintToken(curAccToken) : null;
        } else {
          tokenFingerprint = fingerprintToken(this.token);
        }
        // R2-H1: For Chrome accounts, hold admission lock while verifying observer & baseline
        // BEFORE clearing quarantine; abort unlock if a newer critical alert arrives mid-verify.
        let watch: ReturnType<typeof makeDefaultOffWatchSummary>;
        if (isChrome && targetAcc.cdpUrl?.trim() && this.watcher) {
          this.unlockingAccounts.add(targetAcc.id);
          try {
            const getLatestCriticalId = () =>
              this.watcher
                ?.listAlerts(targetAcc.id, 50)
                .find((a) => a.severity === "critical")?.id ?? null;
            const preCriticalId = getLatestCriticalId();
            let verifiedStatus: "watching" | "coverage_lost" | "off" = "coverage_lost";
            let verifiedReason: string | undefined;
            const rt = this.getOrCreateRuntime(targetAcc.id);
            if (rt.state === "ready") {
              try {
                const transport = this.ensureTransport(rt);
                if (transport.verifyAndResetIdleBaseline) {
                  const check = await transport.verifyAndResetIdleBaseline();
                  verifiedStatus = check.ok
                    ? check.status
                    : check.status === "off"
                      ? "off"
                      : "coverage_lost";
                  verifiedReason = check.reason;
                } else {
                  await transport.resetIdleBaseline?.();
                  verifiedStatus = "watching";
                }
              } catch {
                verifiedStatus = "coverage_lost";
                verifiedReason = "Không thể xác minh lại Chrome DOM observer sau khi mở khóa.";
              }
            } else {
              verifiedReason = "Tài khoản Muse đang bận cập nhật, chưa thể xác minh observer.";
            }
            const postCriticalId = getLatestCriticalId();
            if (postCriticalId !== preCriticalId) {
              return jsonNoStore(
                c,
                {
                  error:
                    "Phát hiện cảnh báo bảo mật mới trong khi đang xác minh Chrome observer — giữ nguyên khóa cách ly.",
                },
                409,
              );
            }
            watch = await this.watcher.unlockAccount(targetAcc.id, {
              rebaseline: Boolean(parsed.data.rebaseline),
            });
            this.localQuarantinedAccounts.delete(targetAcc.id);
            {
              const unlockedRt = this.runtimes.get(targetAcc.id);
              if (unlockedRt) {
                unlockedRt.quotaGeneration += 1;
                unlockedRt.quotaInFlight = null;
                this.resetQuotaFailureState(unlockedRt);
                unlockedRt.transport?.invalidateQuota?.();
              }
            }
            if (verifiedStatus === "watching") {
              this.watcher.updateExternalWatchStatus(targetAcc.id, "watching", {
                vmId: "chrome-cdp",
                lastEventAt: Date.now(),
              });
            } else {
              this.watcher.updateExternalWatchStatus(targetAcc.id, verifiedStatus, {
                vmId: "chrome-cdp",
                reason: verifiedReason,
              });
            }
            watch = this.watcher.getSummary(
              targetAcc.id,
              this.isWatchEnabledForAccount(targetAcc),
            );
          } finally {
            this.unlockingAccounts.delete(targetAcc.id);
          }
        } else {
          watch = this.watcher
            ? await this.watcher.unlockAccount(targetAcc.id, {
                rebaseline: Boolean(parsed.data.rebaseline),
              })
            : makeDefaultOffWatchSummary(this.isWatchEnabledForAccount(targetAcc));
          this.localQuarantinedAccounts.delete(targetAcc.id);
          {
            const unlockedRt = this.runtimes.get(targetAcc.id);
            if (unlockedRt) {
              unlockedRt.quotaGeneration += 1;
              unlockedRt.quotaInFlight = null;
              this.resetQuotaFailureState(unlockedRt);
              unlockedRt.transport?.invalidateQuota?.();
            }
          }
        }
        return jsonNoStore(c, {
          ok: true,
          accountId: targetAcc.id,
          tokenRotated,
          tokenFingerprint,
          watch,
          status: this.buildStatusPayload(c, targetAcc.id),
        });
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.post("/api/muse/config", async (c) => {
      const body = (await c.req.json().catch(() => null)) as {
        accountId?: unknown;
        label?: unknown;
        cookie?: unknown;
        proxyUrl?: unknown;
      } | null;
      if (!body || typeof body !== "object") {
        return jsonNoStore(c, { error: "Invalid JSON body" }, 400);
      }
      const resolvedId = this.resolveQueryAndBodyAccountId(
        c.req.query("accountId"),
        typeof body.accountId === "string" ? body.accountId : null,
      );
      if (!resolvedId.ok) {
        return jsonNoStore(c, { error: resolvedId.error }, 400);
      }
      try {
        const cookie =
          typeof body.cookie === "string" && body.cookie.trim() ? body.cookie.trim() : undefined;
        if (cookie && /[\r\n\0]/.test(cookie)) {
          return jsonNoStore(c, { error: "Cookie không hợp lệ." }, 400);
        }
        const proxyUrl =
          typeof body.proxyUrl === "string" ? validateProxyUrl(body.proxyUrl) : undefined;
        const label =
          typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 80) : undefined;

        const targetAcc = this.store.resolveAccountForRequest(resolvedId.accountId);
        if (!targetAcc) {
          if (!cookie) {
            return jsonNoStore(c, { error: "Cookie Muse không được để trống." }, 400);
          }
          const created = this.store.createAccount({ label, cookie, proxyUrl: proxyUrl ?? "" });
          this.onOrderChange?.();
          this.getOrCreateRuntime(created.id);
          this.bumpSecretVersion();
          const auth = this.store.getAuthConfig(created.id);
          return jsonNoStore(c, {
            ok: true,
            accountId: created.id,
            authConfigured: Boolean(auth?.cookie),
            proxyConfigured: Boolean(auth?.proxyUrl),
            proxyHost: parseProxyHost(auth?.proxyUrl),
          });
        }

        const updated = await this.runAccountMutation(targetAcc.id, "updating", () =>
          this.store.updateAccount(targetAcc.id, { label, cookie, proxyUrl }),
        );
        if (updated.cookieChanged) {
          this.lifecycleHooks.onInvalidateAccountSessions?.(targetAcc.id);
        }
        if ((updated.account.transport ?? "python-worker") === "chrome-cdp") {
          this.ensureChromeIdleWatch(targetAcc.id);
        } else if (updated.account.intrusionWatchEnabled) {
          this.watcher?.syncAccountWatch(targetAcc.id);
        }
        const auth = this.store.getAuthConfig(targetAcc.id);
        return jsonNoStore(c, {
          ok: true,
          accountId: targetAcc.id,
          authConfigured: Boolean(auth?.cookie),
          proxyConfigured: Boolean(auth?.proxyUrl),
          proxyHost: parseProxyHost(auth?.proxyUrl),
        });
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.post("/api/muse/test", async (c) => {
      const rawBody = (await c.req.json().catch(() => null)) as { accountId?: unknown } | null;
      const merged = this.resolveQueryAndBodyAccountId(
        c.req.query("accountId"),
        rawBody && typeof rawBody.accountId === "string" ? rawBody.accountId : null,
      );
      if (!merged.ok) {
        return jsonNoStore(c, { error: merged.error }, 400);
      }
      try {
        const targetAcc = this.store.resolveAccountForRequest(merged.accountId);
        if (!targetAcc) {
          return jsonNoStore(c, { ok: false, accountId: null, vmIdPrefix: null, latencyMs: 0, error: "Chưa cấu hình tài khoản Muse." }, 400);
        }
        const op = this.enterOperation(targetAcc.id);
        try {
          const transport = this.ensureTransport(op.runtime);
          const res = await transport.test();
          if (res.ok && op.runtime.generation === op.gen && op.runtime.state === "ready") {
            op.runtime.vmIdPrefix = res.vmIdPrefix ?? null;
            if (targetAcc.intrusionWatchEnabled && (targetAcc.transport ?? "python-worker") !== "chrome-cdp") {
              this.watcher?.syncAccountWatch(targetAcc.id, 0);
            }
          }
          return jsonNoStore(c, {
            ok: res.ok,
            accountId: targetAcc.id,
            vmIdPrefix: res.vmIdPrefix ?? null,
            latencyMs: res.latencyMs,
            error: res.error ? this.sanitizeMsg(res.error) : null,
          });
        } finally {
          op.release();
        }
      } catch (err) {
        return this.routeError(c, err);
      }
    });

    app.post("/api/muse/lease/revoke", async (c) => {
      const raw = await c.req.json().catch(() => null);
      const parsed = RevokeMuseLeaseBodySchema.safeParse(raw);
      if (!parsed.success) {
        return jsonNoStore(
          c,
          { error: "Cần truyền turnId, accountId/sessionId hoặc { all: true }." },
          400,
        );
      }
      const revokedCount = this.revokeLeases(parsed.data);
      return jsonNoStore(c, { ok: true, revokedCount });
    });

    app.get("/api/muse/:session/approvals", (c) => {
      const session = c.req.param("session");
      const first = this.approvalQueue.find((e) => e.sessionId === session)?.item ?? null;
      let mcpBusy = false;
      for (const lease of this.activeLeases.values()) {
        if (lease.sessionId === session && lease.inFlightMcpCalls > 0 && !lease.signal.aborted) {
          mcpBusy = true;
          break;
        }
      }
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
    if (lease.suspectWriteBlocked) return Promise.resolve(false);
    const combined = AbortSignal.any([
      lease.signal,
      lease.privilegedController.signal,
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
        turnId: lease.turnId,
        accountId: lease.accountId,
        item: { id, ...req, resolve: done, cleanup },
      });
    });
  }

  private async waitForDrain(lease: MuseLease): Promise<void> {
    const deadline = Date.now() + DRAIN_TIMEOUT_MS;
    while (
      Date.now() < deadline &&
      !lease.signal.aborted &&
      (lease.inFlightMcpCalls > 0 || this.approvalQueue.some((e) => e.turnId === lease.turnId))
    ) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  isConfigured(requestedAccountId?: string | null): boolean {
    if (requestedAccountId !== undefined && requestedAccountId !== null && requestedAccountId.trim() !== "") {
      const acc = this.store.getAccount(requestedAccountId);
      if (!acc) return false;
      return this.isAccountConfigured(acc, this.store.getAuthConfig(acc.id));
    }
    const defId = this.store.getDefaultAccountId();
    if (defId) {
      const acc = this.store.getAccount(defId);
      return Boolean(acc && this.isAccountConfigured(acc, this.store.getAuthConfig(acc.id)));
    }
    return this.store.listAccounts().some((a) => this.isAccountConfigured(a, this.store.getAuthConfig(a.id)));
  }

  isBusy(requestedAccountId?: string | null): boolean {
    if (requestedAccountId !== undefined && requestedAccountId !== null && requestedAccountId.trim() !== "") {
      const rt = this.runtimes.get(requestedAccountId.trim());
      if (!rt) return false;
      return rt.semaphore.stats().active > 0 || this.hasActiveLeaseForAccount(rt.accountId);
    }
    for (const rt of this.runtimes.values()) {
      if (rt.semaphore.stats().active > 0 || this.hasActiveLeaseForAccount(rt.accountId)) {
        return true;
      }
    }
    return false;
  }

  slotStats(requestedAccountId?: string | null) {
    if (requestedAccountId !== undefined && requestedAccountId !== null && requestedAccountId.trim() !== "") {
      const rt = this.runtimes.get(requestedAccountId.trim());
      return rt ? rt.semaphore.stats() : { active: 0, queued: 0, max: 1 };
    }
    const defId = this.store.getDefaultAccountId();
    if (defId && this.runtimes.has(defId)) {
      return this.runtimes.get(defId)!.semaphore.stats();
    }
    return { active: 0, queued: 0, max: 1 };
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

  async runTurn(
    input: MuseRunInput,
  ): Promise<{
    threadId: string | null;
    modeInstructionFingerprint?: string;
    anchorCandidate?: MuseTurnAnchorCandidate | null;
    unfinishedBgWork?: boolean;
  }> {
    const targetAcc = this.store.resolveAccountForRequest(input.accountId);
    if (!targetAcc) {
      throw new Error("Chưa cấu hình tài khoản Muse. Mở Settings → Providers → Muse để thêm cookie hoặc Chrome GUI CDP.");
    }
    const auth = this.store.getAuthConfig(targetAcc.id);
    if (!this.isAccountConfigured(targetAcc, auth)) {
      throw new Error(
        (targetAcc.transport ?? "python-worker") === "chrome-cdp"
          ? `Tài khoản Muse Chrome GUI "${targetAcc.label}" chưa cấu hình CDP URL.`
          : `Tài khoản Muse "${targetAcc.label}" chưa cấu hình cookie.`,
      );
    }
    const authNodeId = auth?.nodeId ?? "";
    const isCleanMode = Boolean(
      targetAcc.cleanMessageMode ?? (targetAcc.transport === "chrome-cdp"),
    );
    if (this.isAccountQuarantined(targetAcc.id)) {
      throw new Error(
        `Tài khoản Muse "${targetAcc.label}" đang bị khóa cách ly do phát hiện hoạt động lạ. Vào Settings → Muse để kiểm tra và mở khóa.`,
      );
    }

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

    let sanitizedHandover = "";
    if (input.handoverContext?.trim()) {
      const redactedHandover = redactMuseText(input.handoverContext.trim(), this.redactContext).text;
      sanitizedHandover =
        redactedHandover.length > MAX_HANDOVER_CONTEXT_CHARS
          ? `${redactedHandover.slice(0, MAX_HANDOVER_CONTEXT_CHARS)}\n...[handover truncated]`
          : redactedHandover;
      const exactSecrets = this.redactContext?.getExactSecrets() ?? [];
      for (const entry of exactSecrets) {
        if (entry.value && entry.value.length >= 6 && sanitizedHandover.includes(entry.value)) {
          throw new Error("Handover context vẫn còn dữ liệu nhạy cảm sau khi lọc secret. Đã huỷ để bảo mật.");
        }
      }
    }

    const sanitizeExtensionBlock = (raw: string | undefined, maxChars: number, label: string): string => {
      if (!raw?.trim()) return "";
      const redacted = redactMuseText(raw.trim(), this.redactContext).text;
      const capped =
        redacted.length > maxChars
          ? `${redacted.slice(0, maxChars)}\n...[${label} truncated]`
          : redacted;
      const exactSecrets = this.redactContext?.getExactSecrets() ?? [];
      for (const entry of exactSecrets) {
        if (entry.value && entry.value.length >= 6 && capped.includes(entry.value)) {
          throw new Error(`${label} vẫn còn dữ liệu nhạy cảm sau khi lọc secret. Đã huỷ để bảo mật.`);
        }
      }
      return capped;
    };

    const sanitizedSystemPrompt = sanitizeExtensionBlock(
      input.systemPromptContext,
      8_000,
      "System prompt",
    );
    const sanitizedWorkspaceSkills = sanitizeExtensionBlock(
      input.workspaceSkillsContext,
      8_000,
      "Workspace skills context",
    );
    const sanitizedActivatedSkills = sanitizeExtensionBlock(
      input.activatedSkillsContext,
      24_000,
      "Activated skills context",
    );
    const sanitizedMcpContext = sanitizeExtensionBlock(
      input.mcpContext,
      12_000,
      "MCP context",
    );
    const sanitizedActivatedMcp = sanitizeExtensionBlock(
      input.activatedMcpContext,
      16_000,
      "Activated MCP context",
    );
    const sanitizedTodos = sanitizeExtensionBlock(
      input.todosContext,
      4_000,
      "Todo checklist context",
    );
    const sanitizedFullSystemPrompt = input.fullSystemPromptContext
      ? sanitizeExtensionBlock(input.fullSystemPromptContext, 8_000, "System prompt")
      : sanitizedSystemPrompt;
    const sanitizedFullWorkspaceSkills = input.fullWorkspaceSkillsContext
      ? sanitizeExtensionBlock(input.fullWorkspaceSkillsContext, 8_000, "Workspace skills context")
      : sanitizedWorkspaceSkills;
    const sanitizedFullMcp = input.fullMcpContext
      ? sanitizeExtensionBlock(input.fullMcpContext, 12_000, "MCP context")
      : sanitizedMcpContext;

    const scope = resolveNodeScopedPath(input.base, "", true);
    if (!scope.ok || !scope.nodePath || scope.nodePath === ".") {
      throw new Error("Muse cần thư mục project riêng.");
    }
    if (isBlockedMuseNodePath(scope.nodePath)) {
      throw new Error("Muse không được phép truy cập thư mục nhạy cảm.");
    }
    input.signal.throwIfAborted();

    const op = this.enterOperation(targetAcc.id);
    try {
      const releaseSlot = await op.runtime.semaphore.acquire(input.signal);
      try {
        const controller = new AbortController();
        const privilegedController = new AbortController();
        const leaseSignal = AbortSignal.any([
          input.signal,
          controller.signal,
          AbortSignal.timeout(LEASE_DURATION_MS),
        ]);
        leaseSignal.throwIfAborted();

        const transport = this.ensureTransport(op.runtime);
        this.assertNotQuarantined(targetAcc.id, targetAcc.label);
        if (targetAcc.intrusionWatchEnabled && input.externalSessionId && this.watcher) {
          const gate = await this.watcher.verifyThreadBeforeTurn(
            targetAcc.id,
            input.externalSessionId,
          );
          if (!gate.ok) {
            throw new Error(
              gate.error ||
                "Phát hiện bất thường trên thread Muse trước khi gửi lượt. Đã dừng để bảo vệ tài khoản.",
            );
          }
        }
        this.assertNotQuarantined(targetAcc.id, targetAcc.label);
        const rawProjectName =
          input.projectName?.trim() || path.posix.basename(scope.nodePath.replace(/\\/g, "/")) || scope.nodePath;
        const redactedProjectName = redactMuseText(rawProjectName, this.redactContext)
          .text.replace(/[\r\n\t]+/g, " ")
          .replace(/[\x00-\x1f\x7f]/g, "")
          .trim()
          .slice(0, 80);
        const exactSecretsForMeta = this.redactContext?.getExactSecrets() ?? [];
        for (const entry of exactSecretsForMeta) {
          if (entry.value && entry.value.length >= 6 && redactedProjectName.includes(entry.value)) {
            throw new Error("Project name vẫn còn dữ liệu nhạy cảm sau khi lọc secret. Đã huỷ để bảo mật.");
          }
        }
        const projectName = redactedProjectName || "project";
        const leaseToken = crypto.randomBytes(16).toString("hex");
        const tokenHash = sha256Hex(leaseToken);
        const writableForLease = Boolean(input.writable && !input.isSubagent);
        const allowedExternalMcpNames = new Set(
          writableForLease
            ? (input.allowedExternalMcpNames ?? [])
                .map((n) => n.trim().toLowerCase())
                .filter((n) => n && n !== "studio_sf")
            : [],
        );

        const initialContextBundle: MuseTurnContextBundle = {
          contextVersion: "",
          projectName,
          modeTag: "",
          permissionMode: input.permissionMode ?? (writableForLease ? "acceptEdits" : "plan"),
          writable: writableForLease,
          sandboxExec: Boolean(input.writable && !input.isSubagent && input.sandboxExec),
          isSubagent: Boolean(input.isSubagent),
          modeInstruction: "",
          systemPrompt: sanitizedFullSystemPrompt,
          workspaceSkills: sanitizedFullWorkspaceSkills,
          activatedSkills: sanitizedActivatedSkills,
          mcpContext: sanitizedFullMcp,
          activatedMcp: sanitizedActivatedMcp,
          todos: sanitizedTodos,
          handover: sanitizedHandover,
          availableTools: [],
        };

        const prevCleanTurn = isCleanMode ? this.lastCleanTurnByAccount.get(targetAcc.id) : undefined;
        const switchedProjectRecently = Boolean(
          prevCleanTurn &&
            prevCleanTurn.projectId !== input.projectId &&
            Date.now() - prevCleanTurn.endedAt < 10_000,
        );
        const contextHandshakeReason: "project_switch" | "writable_turn" | null = !isCleanMode
          ? null
          : switchedProjectRecently
            ? "project_switch"
            : writableForLease &&
                (!prevCleanTurn ||
                  prevCleanTurn.projectId !== input.projectId ||
                  prevCleanTurn.sessionId !== input.sessionId ||
                  !input.externalSessionId)
              ? "writable_turn"
              : null;

        const requiresAckBeforeAdmission =
          isCleanMode && transport instanceof ChromeCdpMuseTransport;
        const pendingBgWork = this.unfinishedBgWorkByAccount.get(targetAcc.id);
        if (pendingBgWork && Date.now() >= pendingBgWork.expiresAt) {
          this.unfinishedBgWorkByAccount.delete(targetAcc.id);
        }
        const activePendingBgWork = this.unfinishedBgWorkByAccount.get(targetAcc.id);
        const blockedByUnfinishedBgWork = Boolean(
          isCleanMode &&
            activePendingBgWork &&
            Date.now() < activePendingBgWork.expiresAt &&
            activePendingBgWork.threadId &&
            activePendingBgWork.threadId !== (input.externalSessionId ?? null),
        );
        if (blockedByUnfinishedBgWork) {
          this.loggerBus?.warn(
            "agent",
            "muse.clean_mcp.blocked_unfinished_bg",
            `Blocked clean-mode MCP lease on session "${input.sessionId}" because background work on thread "${activePendingBgWork?.threadId}" may still be running.`,
            {
              sessionId: input.sessionId,
              data: {
                accountId: targetAcc.id,
                pendingThreadId: activePendingBgWork?.threadId ?? null,
                targetThreadId: input.externalSessionId ?? null,
              },
            },
          );
          input.emit({
            sessionId: input.sessionId,
            turnId: input.turnId,
            type: "status",
            message:
              "Cảnh báo: tác vụ nền từ hội thoại trước vẫn có thể đang chạy trên tài khoản Muse này — tạm khóa MCP cho lượt ở hội thoại khác để tránh ghi nhầm.",
          });
        }

        const lease: MuseLease = {
          accountId: targetAcc.id,
          accountLabel: targetAcc.label,
          sessionId: input.sessionId,
          turnId: input.turnId,
          turnSeq: input.turnSeq,
          cleanMessageMode: isCleanMode,
          requiresContextHandshake: contextHandshakeReason !== null,
          contextHandshakeReason,
          resolvedThreadId: input.externalSessionId ?? null,
          lastMcpCallFinishedAt: 0,
          contextBundle: initialContextBundle,
          contextReadVersion: null,
          contextNudged: false,
          todoNudged: false,
          onSessionTitle: input.onSessionTitle,
          extMcpToken: null,
          taskMcpToken: null,
          allowedExternalMcpNames,
          registeredBridgeServers: [],
          tokenHash,
          rawLeaseToken: leaseToken,
          stageDir: transport.getStageDir?.() ?? null,
          nodeId: input.node,
          projectId: input.projectId,
          projectPath: scope.nodePath,
          projectName,
          writable: blockedByUnfinishedBgWork ? false : writableForLease,
          autoApproveWrites:
            !blockedByUnfinishedBgWork &&
            Boolean(input.writable && !input.isSubagent && input.autoApproveWrites),
          sandboxExec:
            !blockedByUnfinishedBgWork &&
            Boolean(input.writable && !input.isSubagent && input.sandboxExec),
          isSubagent: Boolean(input.isSubagent),
          sf: input.sf ?? this.sfFallback!,
          emit: input.emit,
          controller,
          privilegedController,
          signal: leaseSignal,
          expiresAt: Date.now() + LEASE_DURATION_MS,
          admissionState:
            requiresAckBeforeAdmission || blockedByUnfinishedBgWork ? "preparing" : "active",
          leaseGen: this.nextLeaseGen++,
          inFlightMcpCalls: 0,
          totalMcpCalls: 0,
          suspectWriteBlocked: blockedByUnfinishedBgWork,
          readFilesByPath: new Map(),
          readFilesByRev: new Map(),
        };

        const redactor = new StreamingRedactor(this.redactContext);
        const stagedMediaMarkdown: string[] = [];
        const pendingWidgets: TurnWidget[] = [];
        const seenWidgetIds = new Set<string>();
        let resolvedThreadId: string | null = input.externalSessionId ?? null;
        let releasePendingThreadStart: (() => void) | null = null;
        let inbound: { attachments: MuseInboundAttachment[]; cleanup: () => void } = {
          attachments: [],
          cleanup: () => {},
        };

        try {
          this.assertNotQuarantined(targetAcc.id, targetAcc.label);
          this.activeLeases.set(tokenHash, lease);
          if (!requiresAckBeforeAdmission && !blockedByUnfinishedBgWork) {
            this.activeLeaseByAccount.set(targetAcc.id, lease);
          }
          this.bumpSecretVersion();
          const storedForTurn = this.getStoredConfig();
          const lazyBuiltins: McpServerRuntimeConfig[] = [];
          if (
            input.includeTasksMcp &&
            this.taskMcpServer &&
            isBuiltinMcpEnabled(storedForTurn, "studio_tasks")
          ) {
            // C1: Always force read-only "plan" permission for studio_tasks in Muse modes
            // (sandbox only permits Docker --network=none, never host background commands).
            const taskCfg = this.taskMcpServer.registerTurnToken({
              sessionId: input.sessionId,
              turnId: input.turnId,
              workDir: input.workDir ?? "",
              permissionMode: "plan",
              nodeId: input.node,
              nodeName: input.nodeName,
              nodePlatform: input.nodePlatform,
              nodeProjectPath: scope.nodePath,
            });
            lease.taskMcpToken = taskCfg.bearerToken;
            const tasksMeta = getBuiltinMcpServers().find((b) => b.name === "studio_tasks");
            if (tasksMeta) {
              lazyBuiltins.push({
                name: tasksMeta.name,
                transport: "http",
                enabledForTurn: false,
                runOn: "hub",
                scope: "global",
                source: "builtin",
                alias: tasksMeta.alias,
                description: tasksMeta.description,
                instructions: tasksMeta.instructions,
                url: taskCfg.url,
                headers: { Authorization: `Bearer ${taskCfg.bearerToken}` },
                cachedTools: (tasksMeta.cachedTools ?? []).filter(
                  (t) =>
                    t.name === "manage_task" ||
                    t.name === "conversation_search" ||
                    t.name === "conversation_read_turn",
                ),
              });
            }
          }
          const filteredExternalBridgeServers = lease.writable && !lease.isSubagent
            ? (input.mcpBridgeServers ?? [])
                .filter((s) => {
                  const key = s.name.trim().toLowerCase();
                  return key !== "studio_sf" && lease.allowedExternalMcpNames.has(key);
                })
                .map((s) => ({ ...s, enabledForTurn: false }))
            : [];
          if (
            this.extMcpProxy &&
            (filteredExternalBridgeServers.length > 0 || lazyBuiltins.length > 0)
          ) {
            const extCfg = this.extMcpProxy.registerTurnToken({
              sessionId: input.sessionId,
              turnId: input.turnId,
              workDir: input.workDir ?? "",
              servers: filteredExternalBridgeServers,
              lazyBuiltins,
              abortSignal: leaseSignal,
            });
            lease.extMcpToken = extCfg?.bearerToken ?? null;
            if (extCfg) {
              lease.registeredBridgeServers = [
                ...filteredExternalBridgeServers.map((s) => s.name),
                ...lazyBuiltins.map((s) => s.name),
              ].sort();
            }
          }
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
          const skillsMcpEnabled = isSkillsMcpEnabled(this.getStoredConfig());
          const skillsHintWritable = skillsMcpEnabled
            ? " (bao gồm skill_list, skill_read, skill_read_file khi cần đọc skills/on-demand rules)"
            : "";
          const skillsHintPlanner = skillsMcpEnabled
            ? " và 3 tool đọc skills/rules (skill_list, skill_read, skill_read_file)"
            : "";
          const devopsHintWritable = this.hqDevOpsRunner
            ? " Khi user yêu cầu commit/push/deploy/restart/verify prod, ưu tiên gọi `ask_devops` (agent @devops chuyên biệt có sẵn runbook project; `files` và `commitMessage` đều optional — @devops tự đọc conv này qua studio_conversations + `git status`; có thể truyền `note` ngắn <= 500 ký tự dạng hint tham khảo không tin cậy) thay vì cold-start `spawn_subagent` mới."
            : "";
          const modeTag = input.writable
            ? input.sandboxExec
              ? " · mode: sandbox (auto-edit + docker npm/pnpm)"
              : " · mode: edit"
            : " · mode: read-only · role: planner";
          const modeInstruction = input.writable
            ? input.sandboxExec && !input.isSubagent
              ? `Vai trò của bạn trong K Studio đang chạy ở chế độ SANDBOX (tự động duyệt sửa/tạo/xoá file trong project qua node_edit, node_edit_batch, node_write, node_mkdir, node_delete và chạy lệnh npm/pnpm offline qua node_sandbox_exec trong Docker --network=none, .env bị che, .git chỉ đọc). MẶC ĐỊNH TỰ CODE TRỰC TIẾP: hãy tự đọc repo, tự sửa/tạo/xoá file bằng các tool connector k-studio${skillsHintWritable} kèm đúng leaseToken trên và tự chạy kiểm chứng (pnpm typecheck, pnpm test, npm/pnpm script) qua node_sandbox_exec — KHÔNG đẩy việc viết/sửa code sang subagent dù task chạm nhiều file. Chỉ dùng spawn_subagent trong 3 trường hợp: (1) cần review chéo / kiểm tra rủi ro sau khi tự code (ưu tiên gọi với permissionMode='plan' cho thay đổi lớn, bảo mật hoặc kiến trúc quan trọng); (2) user yêu cầu trực tiếp giao việc/chạy song song; (3) tác vụ vượt giới hạn Sandbox (cần mạng như pnpm install, toolchain ngoài Node/pnpm như go/python, chạy lệnh ngoài npm/pnpm, hoặc git commit/push/build/deploy).${devopsHintWritable} Khi thực sự cần gọi subagent: kiểm tra list_subagents trước — nếu đã có subagent đang mở thuộc cùng task thì ƯU TIÊN tái sử dụng qua send_to_subagent để giữ context; chỉ gọi list_subagent_models rồi spawn_subagent khi chưa có subagent phù hợp (ưu tiên provider/model đứng đầu — pinned: true / pinnedModel nếu user không chỉ định khác, tránh provider/account có quotaStatus='exhausted' hoặc đang cooldownUntil, tối đa permissionMode='acceptEdits', KHÔNG chọn adapterId='muse'), rồi kết thúc lượt để Hub đánh thức khi subagent xong. KHÔNG đóng subagent ngay sau mỗi bước trung gian — chỉ gọi close_subagent khi toàn bộ luồng việc đã hoàn tất hẳn hoặc khi chuyển sang task hoàn toàn khác. Khi cần gửi file build/binary (như APK, ZIP, PDF <=10MB) cho user tải trực tiếp trong chat, dùng node_pull_attachment kèm leaseToken rồi dán nguyên văn link markdown trả về (KHÔNG upload lên host công cộng bên ngoài). KHÔNG lưu thông tin dự án, đường dẫn, tên repo hay chi tiết từ K Studio vào bộ nhớ cá nhân (~/USER.md, ~/memory/*). Trả lời ngắn gọn bằng tiếng Việt.`
              : `Khi cần xem/tìm/sửa code trong workspace hiện tại, gọi tool của connector k-studio kèm đúng leaseToken trên${skillsHintWritable}. Khi cần gửi file binary/tải về (<=10MB) cho user trong chat, dùng node_pull_attachment rồi dán nguyên văn link markdown trả về (KHÔNG upload lên host bên ngoài). KHÔNG lưu thông tin dự án, đường dẫn, tên repo hay chi tiết từ K Studio vào bộ nhớ cá nhân (~/USER.md, ~/memory/*). Nếu chỉ trò chuyện bình thường thì trả lời thẳng. Trả lời ngắn gọn bằng tiếng Việt.`
            : canOrchestrateSubagents
              ? `Vai trò của bạn trong K Studio là Planner / Orchestrator / Reviewer CHỈ ĐỌC (không có quyền tự ghi/sửa/xoá file hay chạy lệnh shell). Dùng 9 tool đọc của connector k-studio (node_tree, node_list, node_glob, node_grep, node_read, node_pull_attachment, node_git_status, node_git_diff, node_git_log)${skillsHintPlanner} kèm đúng leaseToken trên để kiểm chứng repo. Trong chế độ PLAN (chỉ đọc), subagent cũng chỉ được chạy ở permissionMode='plan' (KHÔNG được spawn acceptEdits/ghi code/build/commit/deploy cho tới khi user chuyển session sang Sandbox hoặc Accept Edits). Khi cần giao việc nghiên cứu/review song song: trước khi spawn mới hãy kiểm tra list_subagents — nếu đã có subagent đang mở thuộc cùng task thì ƯU TIÊN giữ ấm và tái sử dụng lại qua send_to_subagent; chỉ gọi list_subagent_models (đã sắp theo thứ tự provider của người dùng, mỗi provider có thể có pinnedModel / model có pinned: true và quotaStatus/cooldownUntil từ cache — tránh chọn provider/account đang exhausted hoặc cooldown) rồi gọi spawn_subagent khi chưa có subagent phù hợp (bắt buộc permissionMode='plan', KHÔNG chọn adapterId='muse'). Chọn model theo thứ tự ưu tiên: (1) nếu người dùng đã chỉ định target qua /subagent hoặc nêu rõ model/provider thì truyền đúng adapterId/accountId/model/thinkingLevel đó; (2) nếu không, ƯU TIÊN dùng pinnedModel (model có pinned: true) của provider khả dụng đầu tiên có ghim model trong list_subagent_models (truyền đúng adapterId, model và accountId nếu có); (3) nếu chưa provider nào ghim model thì mới chọn model mặc định phù hợp. Sau khi gọi spawn_subagent hoặc send_to_subagent, KẾT THÚC LƯỢT ngay (chạy bất đồng bộ) — K Studio sẽ tự đánh thức bạn kèm [SUBAGENT NOTIFICATION] khi subagent xong để bạn tổng hợp hoặc review lại bằng node_git_diff / node_read / read_subagent. KHÔNG đóng subagent ngay sau mỗi bước trung gian — chỉ gọi close_subagent khi toàn bộ luồng việc đã hoàn tất hẳn hoặc khi chuyển sang task hoàn toàn khác. Khi cần gửi file kết quả/binary (APK, ZIP, PDF <=10MB) cho user tải trực tiếp trong chat, dùng node_pull_attachment rồi dán nguyên văn link markdown trả về (KHÔNG upload lên host công cộng). KHÔNG gọi node_edit/node_edit_batch/node_write/node_mkdir/node_delete/node_sandbox_exec. KHÔNG lưu thông tin dự án, đường dẫn, tên repo hay chi tiết từ K Studio vào bộ nhớ cá nhân (~/USER.md, ~/memory/*). Trả lời ngắn gọn bằng tiếng Việt.`
              : `Vai trò của bạn trong K Studio là Planner / Reviewer CHỈ ĐỌC (read-only, không có quyền ghi/sửa/xoá file hay chạy lệnh shell). Chỉ dùng 9 tool đọc của connector k-studio (node_tree, node_list, node_glob, node_grep, node_read, node_pull_attachment, node_git_status, node_git_diff, node_git_log)${skillsHintPlanner} kèm đúng leaseToken trên để kiểm chứng thực tế trên repo, rồi đưa kế hoạch triển khai chi tiết (file/symbol, thay đổi đề xuất, bước verify, rủi ro) để agent khác thực thi. KHÔNG gọi node_edit/node_edit_batch/node_write/node_mkdir/node_delete/node_sandbox_exec. KHÔNG lưu thông tin dự án, đường dẫn, tên repo hay chi tiết từ K Studio vào bộ nhớ cá nhân (~/USER.md, ~/memory/*). Trả lời ngắn gọn bằng tiếng Việt.`;
          const extraHints: string[] = [];
          const hasConvEnabled = Boolean(
            this.conversationsMcpServer && isBuiltinMcpEnabled(storedForTurn, "studio_conversations"),
          );
          const hasTodoEnabled = Boolean(
            this.todoMcpServer && isBuiltinMcpEnabled(storedForTurn, "studio_todo"),
          );
          const hasWidgetsEnabled = Boolean(
            !input.isSubagent &&
              this.widgetMcpServer &&
              isBuiltinMcpEnabled(storedForTurn, "studio_widgets"),
          );
          if (hasConvEnabled) {
            extraHints.push("`search_conversations`, `get_conversation`, `read_conversation_turn` (chỉ đọc, đọc được hội thoại cross-project)");
          }
          if (hasTodoEnabled) {
            extraHints.push("`todo_list`, `todo_write`");
          }
          if (hasWidgetsEnabled) {
            extraHints.push("`suggest_next_steps`");
          }
          const hasTasksRegistered = lease.registeredBridgeServers.includes("studio_tasks");
          const registeredExternalNames = lease.registeredBridgeServers.filter(
            (n) => n !== "studio_tasks",
          );
          const hasAnyBuiltinMeta = Boolean(
            skillsMcpEnabled || hasConvEnabled || hasTodoEnabled || hasWidgetsEnabled,
          );
          if (
            this.extMcpProxy &&
            (hasTasksRegistered || registeredExternalNames.length > 0 || hasAnyBuiltinMeta)
          ) {
            const metaTargets: string[] = [];
            if (hasTasksRegistered) metaTargets.push("studio_tasks (chỉ đọc)");
            if (registeredExternalNames.length > 0) {
              metaTargets.push(`MCP ngoài đã kích hoạt: ${registeredExternalNames.join(", ")}`);
            }
            if (hasAnyBuiltinMeta) metaTargets.push("các built-in MCP đang bật");
            extraHints.push(
              `\`mcp_get_server_info\`, \`mcp_get_tool_schema\`, \`mcp_call_tool\` (${metaTargets.join("; ")})`,
            );
          }
          const extraToolsNote =
            extraHints.length > 0
              ? `\nCác tool mở rộng đang bật trên connector k-studio${isCleanMode ? "" : " (luôn kèm leaseToken)"}: ${extraHints.join("; ")}.`
              : "";
          const rawFullModeInstruction = modeInstruction + extraToolsNote;
          const fullModeInstruction = isCleanMode
            ? rawFullModeInstruction
                .replace(/ kèm đúng leaseToken trên/g, "")
                .replace(/ kèm leaseToken/g, "")
                .replace(/ \(luôn kèm leaseToken\)/g, "")
            : rawFullModeInstruction;
          const modeInstructionFingerprint = sha256Hex(fullModeInstruction);
          const availableToolsForTurn = this.getExposedToolNames(storedForTurn);
          const contextVersionPayload = JSON.stringify({
            projectName,
            modeTag,
            permissionMode: lease.contextBundle.permissionMode,
            writable: lease.writable,
            sandboxExec: lease.sandboxExec,
            isSubagent: lease.isSubagent,
            cleanMessageMode: isCleanMode,
            modeInstruction: fullModeInstruction,
            systemPrompt: sanitizedFullSystemPrompt,
            workspaceSkills: sanitizedFullWorkspaceSkills,
            activatedSkills: sanitizedActivatedSkills,
            mcpContext: sanitizedFullMcp,
            activatedMcp: sanitizedActivatedMcp,
            todos: sanitizedTodos,
            handover: sanitizedHandover,
            availableTools: availableToolsForTurn,
          });
          lease.contextBundle = {
            ...lease.contextBundle,
            contextVersion: sha256Hex(contextVersionPayload),
            modeTag,
            modeInstruction: fullModeInstruction,
            availableTools: availableToolsForTurn,
          };
          const includeModeInstruction =
            !input.externalSessionId ||
            input.previousModeInstructionFingerprint !== modeInstructionFingerprint;
          const hasPreambleContext = Boolean(
            sanitizedSystemPrompt ||
              sanitizedWorkspaceSkills ||
              sanitizedMcpContext ||
              sanitizedTodos ||
              sanitizedHandover ||
              sanitizedActivatedSkills ||
              sanitizedActivatedMcp,
          );
          const wantsInlineTitle = Boolean(!isCleanMode && input.requestSessionTitle && !input.isSubagent);
          const titleInstruction = wantsInlineTitle
            ? "Ở lượt đầu tiên này, TRƯỚC mọi nội dung trả lời (ngay dòng đầu tiên của tin nhắn đầu tiên), hãy xuất đúng 1 dòng thô (KHÔNG bọc backtick hay markdown): [[STUDIO_TITLE: <tiêu đề ngắn 2–6 từ, tối đa 50 ký tự, cùng ngôn ngữ với người dùng, mô tả đúng chủ đề hội thoại>]] rồi xuống dòng và trả lời bình thường (K Studio sẽ tự ẩn dòng này khỏi người dùng)."
            : "";
          const titleExtractor = wantsInlineTitle ? new MuseTitleTagExtractor() : null;
          const emitTitleIfSafe = (t?: string) => {
            if (!t || leaseSignal.aborted) return;
            try {
              input.onSessionTitle?.(t);
            } catch {
              // ignore title callback failure
            }
          };
          const cleanTodosForWakeup =
            isCleanMode && input.isAutoWakeup && sanitizedTodos
              ? stripLeaseTokenHintsForCleanMode(sanitizedTodos)
              : "";
          if (cleanTodosForWakeup) {
            lease.todoNudged = true;
          }
          const musePrompt = isCleanMode
            ? cleanTodosForWakeup
              ? `${promptText}\n\n${cleanTodosForWakeup}\n(If any open checklist item above is now finished or changed by this update, call todo_write with mode="merge" before concluding.)`
              : promptText
            : [
                `[K Studio · project: ${projectName} · connector: k-studio · leaseToken: ${leaseToken}${modeTag}]`,
                ...(includeModeInstruction ? [fullModeInstruction] : []),
                ...(titleInstruction ? [titleInstruction] : []),
                "",
                ...(sanitizedSystemPrompt ? [sanitizedSystemPrompt, ""] : []),
                ...(sanitizedWorkspaceSkills ? [sanitizedWorkspaceSkills, ""] : []),
                ...(sanitizedMcpContext ? [sanitizedMcpContext, ""] : []),
                ...(sanitizedTodos ? [sanitizedTodos, ""] : []),
                ...(sanitizedHandover ? [sanitizedHandover, ""] : []),
                ...(sanitizedActivatedSkills ? [sanitizedActivatedSkills, ""] : []),
                ...(sanitizedActivatedMcp ? [sanitizedActivatedMcp, ""] : []),
                ...(hasPreambleContext ? ["[NEW USER MESSAGE]"] : []),
                promptText,
              ].join("\n");

          const turnIntent = this.watcher
            ? this.watcher.recordTurnIntent({
                accountId: targetAcc.id,
                threadId: input.externalSessionId ?? null,
                turnId: input.turnId,
                promptText: musePrompt,
                deviceId: authNodeId,
              })
            : null;
          releasePendingThreadStart =
            !input.externalSessionId && this.watcher
              ? this.watcher.beginPendingThreadStart(targetAcc.id)
              : null;

          this.assertNotQuarantined(targetAcc.id, targetAcc.label);
          input.onSendStarted?.();
          let emittedApprovalStatus = false;
          const res = await transport.runTurn(
            {
              threadId: input.externalSessionId ?? null,
              title: projectName,
              prompt: musePrompt,
              attachments: inbound.attachments.length > 0 ? inbound.attachments : undefined,
              signal: leaseSignal,
            },
            {
              getMcpActivity: () => ({
                inFlight: lease.inFlightMcpCalls,
                lastFinishedAt: lease.lastMcpCallFinishedAt,
              }),
              onStatus: (rawStatus, meta) => {
                if (leaseSignal.aborted) return;
                if (meta?.kind === "approval_needed") {
                  const clean = rawStatus
                    ? redactMuseText(rawStatus, this.redactContext).text.trim().slice(0, 260)
                    : "";
                  if (!clean) return;
                  emittedApprovalStatus = true;
                  this.loggerBus?.info(
                    "agent",
                    "muse.approval_needed",
                    `Muse waiting for inline approval on session ${input.sessionId}: ${clean}`,
                    {
                      sessionId: input.sessionId,
                      turnId: input.turnId,
                      data: {
                        accountId: targetAcc.id,
                        approvalKey: meta.approvalKey ?? null,
                      },
                    },
                  );
                  input.emit({
                    sessionId: input.sessionId,
                    turnId: input.turnId,
                    type: "status",
                    message: clean,
                    kind: "approval_needed",
                    ...(meta.approvalKey ? { approvalKey: meta.approvalKey } : {}),
                  });
                  return;
                }
                if (emittedApprovalStatus) {
                  emittedApprovalStatus = false;
                  input.emit({
                    sessionId: input.sessionId,
                    turnId: input.turnId,
                    type: "status",
                    message: "",
                    kind: "info",
                  });
                }
              },
              onThread: (tid, vmId) => {
                resolvedThreadId = tid;
                lease.resolvedThreadId = tid;
                this.watcher?.onTurnThreadKnown({
                  accountId: targetAcc.id,
                  vmId,
                  threadId: tid,
                  studioSessionId: input.sessionId,
                });
                releasePendingThreadStart?.();
                releasePendingThreadStart = null;
              },
              onSendStarted: (info) => {
                if (lease.admissionState === "preparing") {
                  lease.admissionState = "waiting_for_ack";
                }
                input.onSendStarted?.();
                if (turnIntent) {
                  this.watcher?.touchTurnIntent({
                    intentId: turnIntent.intentId,
                    threadId: info.threadId,
                    vmId: info.vmId,
                  });
                }
              },
              onUserMessageAck: (ack) => {
                // C1: Only admit from waiting_for_ack with confirmed full match AND resolved threadId
                if (
                  requiresAckBeforeAdmission &&
                  !blockedByUnfinishedBgWork &&
                  ack.confirmed === true &&
                  Boolean(ack.threadId) &&
                  !leaseSignal.aborted &&
                  !this.isAccountQuarantined(targetAcc.id) &&
                  lease.admissionState === "waiting_for_ack"
                ) {
                  lease.admissionState = "active";
                  this.activeLeaseByAccount.set(targetAcc.id, lease);
                } else if (
                  requiresAckBeforeAdmission &&
                  ack.confirmed === false &&
                  lease.admissionState === "active" &&
                  lease.inFlightMcpCalls === 0 &&
                  lease.lastMcpCallFinishedAt === 0
                ) {
                  lease.admissionState = "waiting_for_ack";
                  if (this.activeLeaseByAccount.get(targetAcc.id) === lease) {
                    this.activeLeaseByAccount.delete(targetAcc.id);
                  }
                }
                // M3: Only finalize outbound intent & message ownership on confirmed ACK
                if (turnIntent && ack.threadId && ack.confirmed !== false) {
                  this.watcher?.onTurnUserMessageAck({
                    intentId: turnIntent.intentId,
                    accountId: targetAcc.id,
                    vmId: ack.vmId,
                    threadId: ack.threadId,
                    messageId: ack.messageId,
                    turnId: input.turnId,
                    promptSha256: turnIntent.promptSha256,
                    deviceId: authNodeId,
                  });
                }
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
                if (!safeDelta) return;
                if (titleExtractor) {
                  const extracted = titleExtractor.push(safeDelta);
                  emitTitleIfSafe(extracted.title);
                  if (extracted.text) {
                    input.emit({
                      sessionId: input.sessionId,
                      turnId: input.turnId,
                      type: "text_delta",
                      delta: extracted.text,
                      blockId: input.turnId,
                    });
                  }
                  return;
                }
                input.emit({
                  sessionId: input.sessionId,
                  turnId: input.turnId,
                  type: "text_delta",
                  delta: safeDelta,
                  blockId: input.turnId,
                });
              },
              onMedia: (item) => {
                if (!lease.stageDir) {
                  lease.stageDir = transport.getStageDir?.() ?? null;
                }
                const expectedReqPrefix = lease.stageDir
                  ? (item.reqId ?? "__missing_req_id__")
                  : undefined;
                if (leaseSignal.aborted) {
                  const safePath = this.isAllowedStagePath(
                    item.tempPath,
                    lease.stageDir,
                    expectedReqPrefix,
                  );
                  if (safePath) this.cleanupStagedFile(safePath, Boolean(lease.stageDir));
                  return;
                }
                const md = this.ingestStagedMedia(
                  input.sessionId,
                  item,
                  lease.stageDir,
                  expectedReqPrefix,
                );
                if (md) stagedMediaMarkdown.push(md);
              },
            },
          );

          // Stop admitting NEW clean-mode MCP requests immediately after transport returns
          // (before redactor.finish(), media, widgets, and waitForDrain).
          if (lease.admissionState !== "closed") {
            lease.admissionState = "draining";
          }
          if (this.activeLeaseByAccount.get(targetAcc.id) === lease) {
            this.activeLeaseByAccount.delete(targetAcc.id);
          }

          if (res.threadId) {
            resolvedThreadId = res.threadId;
            lease.resolvedThreadId = res.threadId;
            this.watcher?.onTurnThreadKnown({
              accountId: targetAcc.id,
              threadId: res.threadId,
              studioSessionId: input.sessionId,
            });
          }

          const tail = redactor.finish();
          if (!leaseSignal.aborted) {
            let finalText = tail;
            if (titleExtractor) {
              const pushed = tail ? titleExtractor.push(tail) : { text: "" };
              emitTitleIfSafe(pushed.title);
              const flushed = titleExtractor.finish();
              emitTitleIfSafe(flushed.title);
              finalText = pushed.text + flushed.text;
            }
            if (finalText) {
              input.emit({
                sessionId: input.sessionId,
                turnId: input.turnId,
                type: "text_delta",
                delta: finalText,
                blockId: input.turnId,
              });
            }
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
          if (res.unfinishedBgWork) {
            this.unfinishedBgWorkByAccount.set(targetAcc.id, {
              threadId: resolvedThreadId,
              sessionId: input.sessionId,
              recordedAt: Date.now(),
              expiresAt: Date.now() + 600_000,
            });
          } else {
            const curBg = this.unfinishedBgWorkByAccount.get(targetAcc.id);
            if (curBg && curBg.threadId === resolvedThreadId) {
              this.unfinishedBgWorkByAccount.delete(targetAcc.id);
            }
          }
          if (lease.cleanMessageMode) {
            this.lastCleanTurnByAccount.set(lease.accountId, {
              sessionId: lease.sessionId,
              projectId: lease.projectId,
              threadId: resolvedThreadId,
              endedAt: Date.now(),
            });
          }
          if (lease.contextReadVersion && resolvedThreadId) {
            this.recordThreadContextRead(lease.accountId, resolvedThreadId, lease.contextReadVersion);
          }
          return {
            threadId: resolvedThreadId,
            modeInstructionFingerprint,
            anchorCandidate: res.anchorCandidate ?? null,
            unfinishedBgWork: res.unfinishedBgWork,
          };
        } finally {
          lease.admissionState = "closed";
          releasePendingThreadStart?.();
          releasePendingThreadStart = null;
          inbound.cleanup();
          // H10: Always abort lease controller on normal completion too
          if (!lease.privilegedController.signal.aborted) {
            lease.privilegedController.abort(new Error("Muse turn ended"));
          }
          if (!lease.controller.signal.aborted) {
            lease.controller.abort(new Error("Muse turn ended"));
          }
          this.clearApprovals({ turnId: lease.turnId });
          if (lease.extMcpToken) {
            this.extMcpProxy?.revokeTurnToken(lease.extMcpToken);
            lease.extMcpToken = null;
          }
          if (lease.taskMcpToken) {
            this.taskMcpServer?.revokeTurnToken(lease.taskMcpToken);
            lease.taskMcpToken = null;
          }
          if (!lease.cleanMessageMode && lease.rawLeaseToken && lease.rawLeaseToken.length >= 6) {
            const nowSec = Date.now();
            this.recentTurnSecrets.delete(tokenHash);
            this.recentTurnSecrets.set(tokenHash, {
              value: lease.rawLeaseToken,
              expiresAt: nowSec + 900_000,
            });
            for (const [k, v] of this.recentTurnSecrets) {
              if (v.expiresAt <= nowSec) this.recentTurnSecrets.delete(k);
            }
            while (this.recentTurnSecrets.size > 100) {
              const oldest = this.recentTurnSecrets.keys().next().value;
              if (oldest === undefined) break;
              this.recentTurnSecrets.delete(oldest);
            }
            this.bumpSecretVersion();
          }
          if (this.activeLeaseByAccount.get(targetAcc.id) === lease) {
            this.activeLeaseByAccount.delete(targetAcc.id);
          }
          if (this.activeLeases.delete(tokenHash)) {
            this.bumpSecretVersion();
          }
        }
      } finally {
        releaseSlot();
      }
    } finally {
      op.release();
    }
  }

  private recordThreadContextRead(accountId: string, threadId: string, version: string): void {
    if (!threadId) return;
    const key = `${accountId}:${threadId}`;
    this.lastReadContextByThread.delete(key);
    this.lastReadContextByThread.set(key, version);
    if (this.lastReadContextByThread.size > 200) {
      const oldest = this.lastReadContextByThread.keys().next().value;
      if (oldest) this.lastReadContextByThread.delete(oldest);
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
    const authSecretVer = this.secretVersion;
    const boundAccountId = providedToken
      ? this.store.findAccountIdByMcpToken(providedToken, safeTokenEquals)
      : null;
    const isGlobalToken = !boundAccountId && safeTokenEquals(providedToken, this.token);
    if (!boundAccountId && !isGlobalToken) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    const boundAccount = boundAccountId ? this.store.getAccount(boundAccountId) : null;
    const boundCleanMode = Boolean(
      boundAccount && (boundAccount.cleanMessageMode ?? boundAccount.transport === "chrome-cdp"),
    );

    const method = c.req.method.toUpperCase();
    if (method === "GET") return c.text("Method Not Allowed", 405);
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method !== "POST") return c.text("Method Not Allowed", 405);

    const contentLen = Number(c.req.header("content-length") ?? "0");
    if (Number.isFinite(contentLen) && contentLen > MAX_MCP_BODY_BYTES) {
      return c.json(jsonRpcError(null, -32600, "Request too large"), 413);
    }

    const preBodyLeaseGen =
      boundAccountId && boundCleanMode
        ? (this.activeLeaseByAccount.get(boundAccountId)?.leaseGen ?? null)
        : null;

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
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: protoVer,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "k_studio_muse", version: "1.3.0" },
        }),
        200,
        { "mcp-session-id": randomUUID() },
      );
    }
    if (rpcMethod === "tools/list") {
      // Expose a stable superset so Muse connector caching and concurrent multi-account leases
      // never drop tools; enforce per-lease write/sandbox/subagent rights inside tools/call.
      const baseTools = this.getExposedToolDefinitions(this.getStoredConfig());
      const tools = boundCleanMode
        ? baseTools.map((d) => this.stripLeaseTokenFromSchema(d))
        : baseTools;
      return c.json(jsonRpcResult(id, { tools }));
    }
    if (rpcMethod === "tools/call") {
      // M6: Re-verify Bearer token if secretVersion changed while reading request body
      if (this.secretVersion !== authSecretVer) {
        const reBoundId = providedToken
          ? this.store.findAccountIdByMcpToken(providedToken, safeTokenEquals)
          : null;
        const reGlobal = !reBoundId && safeTokenEquals(providedToken, this.token);
        if (reBoundId !== boundAccountId || (!reBoundId && !reGlobal)) {
          return c.json({ error: "Unauthorized" }, 401);
        }
      }

      const rawArgsObj =
        body.params?.arguments && typeof body.params.arguments === "object" && !Array.isArray(body.params.arguments)
          ? (body.params.arguments as Record<string, unknown>)
          : {};

      let lease: MuseLease | null = null;
      if (boundAccountId && boundCleanMode) {
        if (this.isAccountQuarantined(boundAccountId)) {
          this.revokeLeases({ accountId: boundAccountId });
          return c.json(
            jsonRpcResult(
              id,
              mcpToolErr("Tài khoản Muse đang bị khóa cách ly do phát hiện hoạt động lạ."),
            ),
          );
        }
        const candidate = this.activeLeaseByAccount.get(boundAccountId) ?? null;
        // M5: require candidate lease itself was created in cleanMessageMode and admitted (active)
        if (
          !candidate ||
          !candidate.cleanMessageMode ||
          candidate.admissionState !== "active" ||
          Date.now() > candidate.expiresAt ||
          candidate.signal.aborted
        ) {
          this.loggerBus?.warn("http", "muse.mcp.denied_idle", "Rejected clean-mode Muse MCP tools/call with no active turn for account.");
          return c.json(
            jsonRpcResult(id, mcpToolErr("No active K Studio Muse turn/lease. Start a turn with Muse in K Studio.")),
          );
        }
        if (preBodyLeaseGen === null || candidate.leaseGen !== preBodyLeaseGen) {
          this.loggerBus?.warn("http", "muse.mcp.denied_turn_changed", "Rejected clean-mode Muse MCP tools/call because the active turn changed while reading request body.");
          return c.json(
            jsonRpcResult(id, mcpToolErr("Muse turn changed while MCP request was in flight.")),
          );
        }
        lease = candidate;
      } else {
        if (this.activeLeases.size === 0) {
          this.loggerBus?.warn("http", "muse.mcp.denied_idle", "Rejected Muse MCP tools/call with no active lease.");
          return c.json(
            jsonRpcResult(id, mcpToolErr("No active K Studio Muse turn/lease. Start a turn with Muse in K Studio.")),
          );
        }
        const providedLeaseToken = typeof rawArgsObj.leaseToken === "string" ? rawArgsObj.leaseToken.trim() : "";
        lease = providedLeaseToken
          ? this.activeLeases.get(sha256Hex(providedLeaseToken)) ?? null
          : null;
        if (!lease || Date.now() > lease.expiresAt || lease.signal.aborted) {
          const hasLiveLease = [...this.activeLeases.values()].some(
            (l) => Date.now() <= l.expiresAt && !l.signal.aborted,
          );
          if (!hasLiveLease && !lease) {
            this.loggerBus?.warn("http", "muse.mcp.denied_idle", "Rejected Muse MCP tools/call with no active lease.");
            return c.json(
              jsonRpcResult(id, mcpToolErr("No active K Studio Muse turn/lease. Start a turn with Muse in K Studio.")),
            );
          }
          this.loggerBus?.warn("http", "muse.mcp.denied_lease_token", "Rejected Muse MCP tools/call with invalid leaseToken.");
          return c.json(
            jsonRpcResult(id, mcpToolErr("Invalid or expired leaseToken for this Muse turn.")),
          );
        }
        if (boundAccountId && lease.accountId !== boundAccountId) {
          this.loggerBus?.warn("http", "muse.mcp.denied_cross_account", "Rejected cross-account Muse MCP tools/call.");
          return c.json(
            jsonRpcResult(id, mcpToolErr("MCP token does not match the active Muse account for this lease.")),
          );
        }
        if (lease.cleanMessageMode) {
          this.loggerBus?.warn("http", "muse.mcp.denied_legacy_clean", "Rejected clean-mode Muse turn via legacy leaseToken fallback.");
          return c.json(
            jsonRpcResult(
              id,
              mcpToolErr("Clean-mode Muse turns must authenticate with the per-account MCP token (legacy leaseToken disabled)."),
            ),
          );
        }
        if (lease.admissionState !== "active") {
          this.loggerBus?.warn("http", "muse.mcp.denied_idle", "Rejected Muse MCP tools/call before turn admission was active.");
          return c.json(
            jsonRpcResult(id, mcpToolErr("No active K Studio Muse turn/lease. Start a turn with Muse in K Studio.")),
          );
        }
      }

      if (this.isAccountQuarantined(lease.accountId)) {
        this.revokeLeases({ accountId: lease.accountId });
        return c.json(
          jsonRpcResult(
            id,
            mcpToolErr("Tài khoản Muse đang bị khóa cách ly do phát hiện hoạt động lạ."),
          ),
        );
      }

      const { leaseToken: _drop, ...cleanArgs } = rawArgsObj;
      const toolName = typeof body.params?.name === "string" ? body.params.name : "";
      const toolCallId = randomUUID();
      const inputForTrace = redactObjectDeep(cleanArgs, this.redactContext) as Record<string, unknown>;

      // H1: Enforce studio_get_context handshake in cleanMessageMode for writable/project-switch turns
      const HANDSHAKE_PROTECTED_TOOLS = new Set([
        "node_edit",
        "node_edit_batch",
        "node_write",
        "node_mkdir",
        "node_delete",
        "node_sandbox_exec",
        "spawn_subagent",
        "send_to_subagent",
        "mcp_call_tool",
      ]);
      if (
        lease.cleanMessageMode &&
        lease.requiresContextHandshake &&
        toolName !== "studio_get_context" &&
        toolName !== "studio_set_title" &&
        lease.contextReadVersion !== lease.contextBundle.contextVersion &&
        (lease.contextHandshakeReason === "project_switch" || HANDSHAKE_PROTECTED_TOOLS.has(toolName))
      ) {
        return c.json(
          jsonRpcResult(
            id,
            mcpToolErr(
              "Clean mode requires calling studio_get_context first for the active turn/project before executing this tool.",
            ),
          ),
        );
      }

      if (lease.suspectWriteBlocked && !SUSPECT_ALLOWED_READONLY_TOOLS.has(toolName)) {
        this.loggerBus?.warn(
          "http",
          "muse.mcp.denied_suspect",
          `Blocked privileged tool "${toolName}" due to unverified suspect activity on Muse account "${lease.accountId}".`,
        );
        return c.json(
          jsonRpcResult(
            id,
            mcpToolErr(
              "Phát hiện dấu hiệu bất thường chưa xác minh trên tài khoản Muse — đã tạm chặn thao tác này trong turn.",
            ),
          ),
        );
      }

      if (lease.inFlightMcpCalls >= MAX_CONCURRENT_MCP_CALLS) {
        this.loggerBus?.warn(
          "http",
          "muse.mcp.rate_limited",
          `Rejected Muse MCP "${toolName}" — exceeded MAX_CONCURRENT_MCP_CALLS (${MAX_CONCURRENT_MCP_CALLS}).`,
        );
        return c.json(
          jsonRpcResult(
            id,
            mcpToolErr(
              `Too many concurrent MCP tool calls (limit: ${MAX_CONCURRENT_MCP_CALLS}). Wait for in-flight calls to finish.`,
            ),
          ),
        );
      }
      const isWrapupTool = WRAPUP_BUDGET_TOOLS.has(toolName);
      const maxCallsForTool = isWrapupTool
        ? MAX_MCP_CALLS_PER_TURN + RESERVED_WRAPUP_MCP_BUDGET
        : MAX_MCP_CALLS_PER_TURN;
      if (lease.totalMcpCalls >= maxCallsForTool) {
        this.loggerBus?.warn(
          "http",
          "muse.mcp.rate_limited",
          `Rejected Muse MCP "${toolName}" — exceeded MAX_MCP_CALLS_PER_TURN (${maxCallsForTool}).`,
        );
        const remainingWrapup = MAX_MCP_CALLS_PER_TURN + RESERVED_WRAPUP_MCP_BUDGET - lease.totalMcpCalls;
        const wrapupHint =
          !isWrapupTool && remainingWrapup > 0
            ? ` ${remainingWrapup} reserved wrap-up call(s) remain for todo_write, send_to_subagent, ask_devops, or studio_get_context.`
            : "";
        return c.json(
          jsonRpcResult(
            id,
            mcpToolErr(
              `Exceeded maximum MCP tool calls for this turn (limit: ${maxCallsForTool}).${wrapupHint}`,
            ),
          ),
        );
      }

      const expectedLeaseGen = lease.leaseGen;
      const isLeaseRevokedNow = () =>
        this.isAccountQuarantined(lease.accountId) ||
        lease.signal.aborted ||
        lease.admissionState === "closed" ||
        lease.leaseGen !== expectedLeaseGen;

      let result: ReturnType<typeof mcpToolOk> | ReturnType<typeof mcpToolErr> = mcpToolErr("Unexpected error");
      try {
        // M10: increment inside try/finally so even emit() throwing cleans up
        lease.inFlightMcpCalls += 1;
        lease.totalMcpCalls += 1;
        if (isLeaseRevokedNow()) {
          result = mcpToolErr("Tài khoản Muse đã bị khóa hoặc turn đã kết thúc.");
        } else if (lease.suspectWriteBlocked && !SUSPECT_ALLOWED_READONLY_TOOLS.has(toolName)) {
          result = mcpToolErr(
            "Phát hiện dấu hiệu bất thường chưa xác minh trên tài khoản Muse — đã tạm chặn thao tác này trong turn.",
          );
        } else {
          lease.emit({
            sessionId: lease.sessionId,
            turnId: lease.turnId,
            type: "tool_call",
            toolCallId,
            toolName,
            input: inputForTrace,
          });
          result = await this.executeTool(lease, toolName, cleanArgs, c.req.raw?.signal);
          if (isLeaseRevokedNow()) {
            this.loggerBus?.warn(
              "http",
              "muse.mcp.discarded_revoked",
              `Discarded Muse MCP "${toolName}" result after quarantine/revocation.`,
            );
            result = mcpToolErr(
              "Tài khoản Muse đã bị khóa hoặc turn đã kết thúc trong lúc tool đang chạy — kết quả đã bị hủy.",
            );
          } else if (lease.suspectWriteBlocked && !SUSPECT_ALLOWED_READONLY_TOOLS.has(toolName)) {
            this.loggerBus?.warn(
              "http",
              "muse.mcp.discarded_suspect",
              `Discarded privileged Muse MCP "${toolName}" result after suspect activity.`,
            );
            result = mcpToolErr(
              "Phát hiện dấu hiệu bất thường chưa xác minh trên tài khoản Muse — đã tạm chặn thao tác này trong turn.",
            );
          } else if (
            lease.cleanMessageMode &&
            toolName !== "studio_get_context" &&
            toolName !== "studio_set_title"
          ) {
            const extraContent = [...result.content];
            if (!lease.contextNudged) {
              const curVer = lease.contextBundle.contextVersion;
              const prevRead = lease.resolvedThreadId
                ? this.lastReadContextByThread.get(`${lease.accountId}:${lease.resolvedThreadId}`)
                : undefined;
              if (lease.contextReadVersion !== curVer && prevRead !== curVer) {
                lease.contextNudged = true;
                extraContent.unshift({
                  type: "text",
                  text: "[K Studio Notice: Active workspace context/mode/rules changed — call studio_get_context to load current rules, mode, skills, and todos.]",
                });
              }
            }
            if (toolName !== "todo_list" && toolName !== "todo_write" && !lease.todoNudged && lease.contextBundle.todos) {
              lease.todoNudged = true;
              extraContent.push({
                type: "text",
                text: `${stripLeaseTokenHintsForCleanMode(lease.contextBundle.todos)}\nReminder: update/close completed items via todo_write (mode="merge") before concluding.`,
              });
            }
            if (extraContent.length !== result.content.length) {
              result = { ...result, content: extraContent } as ReturnType<typeof mcpToolOk>;
            }
          }
        }
      } catch (err) {
        result = mcpToolErr(this.sanitizeMsg(err instanceof Error ? err.message : String(err)));
      } finally {
        lease.inFlightMcpCalls = Math.max(0, lease.inFlightMcpCalls - 1);
        lease.lastMcpCallFinishedAt = Date.now();
        const firstTextItem = result.content.find(
          (item): item is { type: "text"; text: string } =>
            Boolean(item) && typeof item === "object" && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string",
        );
        const outText = this.sanitizeMsg(firstTextItem ? firstTextItem.text : "[non-text result]");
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

  private stripLeaseTokenFromSchema(def: {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  }): { name: string; description: string; inputSchema: Record<string, unknown> } {
    const schema = { ...def.inputSchema };
    if (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)) {
      const nextProps = { ...(schema.properties as Record<string, unknown>) };
      delete nextProps.leaseToken;
      schema.properties = nextProps;
    }
    if (Array.isArray(schema.required)) {
      schema.required = schema.required.filter((k) => k !== "leaseToken");
    }
    const cleanedDescription = def.description
      .replace(/\s*Requires leaseToken\.?/gi, "")
      .replace(/\s*\(luôn kèm leaseToken\)/gi, "")
      .trim();
    return {
      name: def.name,
      description: cleanedDescription,
      inputSchema: schema,
    };
  }

  private async executeBuiltinToolCall(
    lease: MuseLease,
    name: string,
    rawArgs: Record<string, unknown>,
    combinedSignal: AbortSignal,
  ): Promise<ReturnType<typeof mcpToolOk> | ReturnType<typeof mcpToolErr>> {
    const errOut = (msg: string) => mcpToolErr(this.sanitizeMsg(msg));
    const stored = this.getStoredConfig();

    switch (name) {
      case "skill_list":
      case "skill_read":
      case "skill_read_file": {
        if (!isSkillsMcpEnabled(stored)) {
          return errOut("studio_skills is disabled in K Studio Settings.");
        }
        if (combinedSignal.aborted) return errOut("Muse lease aborted.");
        const accessCtx = {
          projectTarget: {
            kind: "remote" as const,
            nodeId: lease.nodeId,
            projectPath: lease.projectPath,
            projectId: lease.projectId,
          },
          stored,
          sfClient: lease.sf,
          redactContext: this.redactContext,
          strictMuseRedaction: true,
          widgetsAvailable: Boolean(
            !lease.isSubagent &&
              this.widgetMcpServer &&
              isBuiltinMcpEnabled(stored, "studio_widgets"),
          ),
          todosAvailable: Boolean(
            this.todoMcpServer && isBuiltinMcpEnabled(stored, "studio_todo"),
          ),
          signal: combinedSignal,
        };
        const res =
          name === "skill_list"
            ? await skillList(accessCtx, rawArgs)
            : name === "skill_read"
              ? await skillRead(accessCtx, rawArgs)
              : await skillReadFile(accessCtx, rawArgs);
        if (combinedSignal.aborted) return errOut("Muse lease aborted.");
        if (!res.ok) return errOut(res.error);
        return mcpToolOk(redactObjectDeep(res.payload, this.redactContext));
      }

      case "search_conversations":
      case "get_conversation":
      case "read_conversation_turn": {
        if (!this.conversationsMcpServer) {
          return errOut("studio_conversations bridge is unavailable.");
        }
        if (!isBuiltinMcpEnabled(stored, "studio_conversations")) {
          return errOut("studio_conversations is disabled in K Studio Settings.");
        }
        if (combinedSignal.aborted) return errOut("Muse lease aborted.");
        // Cross-project conversation reads are allowed (read-only tools,
        // redacted output); no scopedProjectId so search/get/read can reach
        // conversations in any project, matching non-Muse agents.
        const res = await this.conversationsMcpServer.invokeTool(
          { sessionId: lease.sessionId, turnId: lease.turnId },
          name,
          rawArgs,
        );
        if (combinedSignal.aborted) return errOut("Muse lease aborted.");
        return this.sanitizeMcpBridgeResult(res);
      }

      case "todo_list":
      case "todo_write": {
        if (!this.todoMcpServer) {
          return errOut("studio_todo bridge is unavailable.");
        }
        if (!isBuiltinMcpEnabled(stored, "studio_todo")) {
          return errOut("studio_todo is disabled in K Studio Settings.");
        }
        if (name === "todo_write" && lease.suspectWriteBlocked) {
          return errOut(
            "Phát hiện dấu hiệu bất thường chưa xác minh trên tài khoản Muse — đã tạm chặn thao tác này.",
          );
        }
        if (combinedSignal.aborted) return errOut("Muse lease aborted.");
        const res = await this.todoMcpServer.invokeTool(
          { sessionId: lease.sessionId, turnId: lease.turnId, turnSeq: lease.turnSeq },
          name,
          rawArgs,
        );
        if (combinedSignal.aborted) return errOut("Muse lease aborted.");
        if (!res.isError) {
          lease.todoNudged = true;
          if (name === "todo_write") {
            const firstText = res.content.find(
              (item): item is { type: "text"; text: string } =>
                Boolean(item) && typeof item === "object" && (item as { type?: unknown }).type === "text" && typeof (item as { text?: unknown }).text === "string",
            );
            if (firstText) {
              try {
                const parsedTodo = JSON.parse(firstText.text) as { summary?: { open?: number } };
                if (parsedTodo?.summary?.open === 0) lease.contextBundle.todos = "";
              } catch {}
            }
          }
        }
        return this.sanitizeMcpBridgeResult(res);
      }

      case "suggest_next_steps": {
        if (lease.isSubagent) {
          return errOut("suggest_next_steps is unavailable in subagent sessions.");
        }
        if (!this.widgetMcpServer) {
          return errOut("studio_widgets bridge is unavailable.");
        }
        if (!isBuiltinMcpEnabled(stored, "studio_widgets")) {
          return errOut("studio_widgets is disabled in K Studio Settings.");
        }
        if (lease.suspectWriteBlocked) {
          return errOut(
            "Phát hiện dấu hiệu bất thường chưa xác minh trên tài khoản Muse — đã tạm chặn thao tác này.",
          );
        }
        if (combinedSignal.aborted) return errOut("Muse lease aborted.");
        const res = this.widgetMcpServer.invokeTool(
          {
            sessionId: lease.sessionId,
            turnId: lease.turnId,
            emitWidget: (widget) => {
              if (lease.signal.aborted) return;
              lease.emit({
                sessionId: lease.sessionId,
                turnId: lease.turnId,
                type: "turn_widget",
                widget,
              });
            },
          },
          name,
          rawArgs,
        );
        return this.sanitizeMcpBridgeResult(res);
      }

      default:
        return errOut(`Unknown built-in tool: ${name}`);
    }
  }

  private async tryHandleBuiltinMetaTool(
    lease: MuseLease,
    metaToolName: "mcp_get_server_info" | "mcp_get_tool_schema" | "mcp_call_tool",
    rawArgs: Record<string, unknown>,
    combinedSignal: AbortSignal,
  ): Promise<ReturnType<typeof mcpToolOk> | ReturnType<typeof mcpToolErr> | null> {
    const serverKey =
      typeof rawArgs.server === "string" ? rawArgs.server.trim().toLowerCase() : "";
    if (
      serverKey !== "studio_skills" &&
      serverKey !== "studio_conversations" &&
      serverKey !== "studio_todo" &&
      serverKey !== "studio_widgets"
    ) {
      return null;
    }

    const errOut = (msg: string) => mcpToolErr(this.sanitizeMsg(msg));
    const stored = this.getStoredConfig();
    let defs: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;

    if (serverKey === "studio_skills") {
      if (!isSkillsMcpEnabled(stored)) {
        return errOut("studio_skills is disabled in K Studio Settings.");
      }
      defs = SKILL_TOOL_DEFINITIONS;
    } else if (serverKey === "studio_conversations") {
      if (!this.conversationsMcpServer) {
        return errOut("studio_conversations bridge is unavailable.");
      }
      if (!isBuiltinMcpEnabled(stored, "studio_conversations")) {
        return errOut("studio_conversations is disabled in K Studio Settings.");
      }
      defs = CONVERSATION_TOOL_DEFINITIONS;
    } else if (serverKey === "studio_todo") {
      if (!this.todoMcpServer) {
        return errOut("studio_todo bridge is unavailable.");
      }
      if (!isBuiltinMcpEnabled(stored, "studio_todo")) {
        return errOut("studio_todo is disabled in K Studio Settings.");
      }
      defs = TODO_TOOL_DEFINITIONS;
    } else {
      if (lease.isSubagent) {
        return errOut("studio_widgets is unavailable in subagent sessions.");
      }
      if (!this.widgetMcpServer) {
        return errOut("studio_widgets bridge is unavailable.");
      }
      if (!isBuiltinMcpEnabled(stored, "studio_widgets")) {
        return errOut("studio_widgets is disabled in K Studio Settings.");
      }
      defs = WIDGET_TOOL_DEFINITIONS;
    }

    if (metaToolName === "mcp_get_server_info") {
      const meta = getBuiltinMcpServers().find((b) => b.name === serverKey);
      return this.sanitizeMcpBridgeResult({
        isError: false,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                server: serverKey,
                description: meta?.description ?? "",
                instructions: meta?.instructions ?? "",
                tools: defs.map((d) => ({ name: d.name, description: d.description })),
              },
              null,
              2,
            ),
          },
        ],
      });
    }

    if (metaToolName === "mcp_get_tool_schema") {
      const requested = new Set<string>();
      if (typeof rawArgs.tool === "string" && rawArgs.tool.trim()) {
        requested.add(rawArgs.tool.trim());
      }
      if (Array.isArray(rawArgs.tools)) {
        for (const item of rawArgs.tools) {
          if (typeof item === "string" && item.trim()) requested.add(item.trim());
        }
      }
      const defsByName = new Map(defs.map((d) => [d.name, d]));
      let selected: typeof defs;
      if (requested.size === 0) {
        selected = defs;
      } else {
        const missing = [...requested].filter((t) => !defsByName.has(t));
        if (missing.length > 0) {
          return errOut(`Unknown tool(s) on ${serverKey}: ${missing.join(", ")}`);
        }
        selected = [...requested].map((t) => defsByName.get(t)!);
      }
      return this.sanitizeMcpBridgeResult({
        isError: false,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                server: serverKey,
                tools: selected.map((d) => this.stripLeaseTokenFromSchema(d)),
              },
              null,
              2,
            ),
          },
        ],
      });
    }

    const targetTool = typeof rawArgs.tool === "string" ? rawArgs.tool.trim() : "";
    if (!targetTool || !defs.some((d) => d.name === targetTool)) {
      return errOut(
        `Unknown tool "${targetTool}" on ${serverKey}. Available: ${defs.map((d) => d.name).join(", ")}`,
      );
    }
    const nestedRaw = rawArgs.arguments;
    if (
      nestedRaw !== undefined &&
      (!nestedRaw || typeof nestedRaw !== "object" || Array.isArray(nestedRaw))
    ) {
      return errOut(`arguments for ${serverKey}.${targetTool} must be a JSON object.`);
    }
    const nestedArgs = (nestedRaw as Record<string, unknown> | undefined) ?? {};
    if (combinedSignal.aborted) return errOut("Muse lease aborted.");
    return this.executeBuiltinToolCall(lease, targetTool, nestedArgs, combinedSignal);
  }

  private async executeTool(
    lease: MuseLease,
    name: string,
    rawArgs: Record<string, unknown>,
    reqSignal?: AbortSignal,
  ): Promise<ReturnType<typeof mcpToolOk> | ReturnType<typeof mcpToolErr>> {
    const isPrivilegedTool = !SUSPECT_ALLOWED_READONLY_TOOLS.has(name);
    const signals = [
      lease.signal,
      ...(reqSignal ? [reqSignal] : []),
      ...(isPrivilegedTool ? [lease.privilegedController.signal] : []),
    ];
    const combinedSignal = signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
    const SUSPECT_BLOCKED_ERR =
      "Phát hiện dấu hiệu bất thường chưa xác minh trên tài khoản Muse — đã tạm chặn thao tác này.";
    const isSuspectBlockedNow = () => lease.suspectWriteBlocked && isPrivilegedTool;
    const errOut = (msg: string) => mcpToolErr(this.sanitizeMsg(msg));

    switch (name) {
      case "node_tree": {
        const parsed = TreeArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("node_tree", parsed.error));
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Access to sensitive path is blocked.");
        }
        const allowNoisy = collectAllowedNoisySegments(parsed.data.path);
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
          .map((e) => ({
            entry: e,
            rel: normalizeScopedChildPath(lease.projectPath, scoped, e.path),
          }))
          .filter(
            ({ entry: e, rel }) =>
              rel &&
              !isBlockedMusePath(rel) &&
              !isBlockedMuseNodePath(e.path) &&
              !isNoisyMuseBuildPath(rel, allowNoisy),
          )
          .map(({ entry: e, rel }) => ({
            name: e.name,
            path: rel,
            type: e.type,
            size: e.size,
          }));
        return mcpToolOk({ entries, truncated: Boolean(r.truncated) });
      }

      case "node_list": {
        const parsed = OptionalPathArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("node_list", parsed.error));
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
          .map((e) => ({
            entry: e,
            rawPath: e.path || e.name,
            rel: normalizeScopedChildPath(lease.projectPath, scoped, e.path || e.name),
          }))
          .filter(({ rawPath, rel }) => rel && !isBlockedMusePath(rel) && !isBlockedMuseNodePath(rawPath))
          .map(({ entry: e, rel }) => ({
            name: e.name,
            path: rel,
            type: e.type,
            size: e.size,
          }));
        return mcpToolOk({ entries });
      }

      case "node_glob": {
        const parsed = GlobArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("node_glob", parsed.error));
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Access to sensitive path is blocked.");
        }
        const allowNoisy = collectAllowedNoisySegments(parsed.data.path, parsed.data.pattern);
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
          .map((m) => normalizeScopedChildPath(lease.projectPath, scoped, m))
          .filter((m) => m && !isBlockedMusePath(m) && !isNoisyMuseBuildPath(m, allowNoisy));
        return mcpToolOk({ matches, truncated: Boolean(r.truncated) });
      }

      case "node_grep": {
        const parsed = GrepArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("node_grep", parsed.error));
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path ?? "", true);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Access to sensitive path is blocked.");
        }
        const allowNoisy = collectAllowedNoisySegments(parsed.data.path, parsed.data.glob);
        const requestedMax = clamp(parsed.data.maxResults, 1, 200, 80);
        const fetchMax = Math.min(200, Math.max(requestedMax, requestedMax * 2));
        const explicitRegex = parsed.data.regex;
        let effectiveRegex = explicitRegex ?? true;
        const grepBaseReq = {
          op: "grep" as const,
          path: scoped.nodePath,
          pattern: parsed.data.pattern,
          glob: parsed.data.glob,
          case_sensitive: parsed.data.caseSensitive,
          max_results: fetchMax,
        };
        let r = await lease.sf.fsRequest(
          lease.nodeId,
          { ...grepBaseReq, regex: effectiveRegex },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!r.ok) {
          const errText = r.error || "node_grep failed";
          if (explicitRegex === undefined && /invalid regex/i.test(errText)) {
            effectiveRegex = false;
            r = await lease.sf.fsRequest(
              lease.nodeId,
              { ...grepBaseReq, regex: false },
              FS_TIMEOUT_MS,
              combinedSignal,
            );
            if (!r.ok) return errOut(r.error || "node_grep failed");
          } else if (explicitRegex === true && /invalid regex/i.test(errText)) {
            return errOut(
              `${errText}. Note: node_grep uses Go RE2 regex syntax (no lookahead/backreferences) — simplify the pattern or set regex=false for literal substring search.`,
            );
          } else {
            return errOut(errText);
          }
        }

        const scopedDisplay = scoped.displayPath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        const scopedBaseName = scopedDisplay
          ? scopedDisplay.includes("/")
            ? scopedDisplay.slice(scopedDisplay.lastIndexOf("/") + 1)
            : scopedDisplay
          : "";
        const rawGrepList = r.grep ?? [];
        const maybeSingleFileTarget =
          Boolean(scopedDisplay) &&
          rawGrepList.length > 0 &&
          rawGrepList.every((m) => {
            let n = m.path.replace(/\\/g, "/").trim();
            while (n.startsWith("./")) n = n.slice(2);
            return n === scopedBaseName && !n.includes("/");
          });

        const rawMatches = rawGrepList
          .map((m) => {
            const primaryPath = maybeSingleFileTarget
              ? scopedDisplay
              : normalizeScopedChildPath(lease.projectPath, scoped, m.path);
            const fallbackCandidate = maybeSingleFileTarget
              ? normalizeScopedChildPath(lease.projectPath, scoped, m.path)
              : "";
            const fallbackPath = fallbackCandidate && fallbackCandidate !== primaryPath ? fallbackCandidate : null;
            return {
              rawPath: m.path,
              path: primaryPath,
              fallbackPath,
              line: m.line,
            };
          })
          .filter((m) => {
            if (!m.path || isBlockedMuseNodePath(m.rawPath)) return false;
            const primaryAllowed = !isBlockedMusePath(m.path) && !isNoisyMuseBuildPath(m.path, allowNoisy);
            const fallbackAllowed =
              m.fallbackPath !== null &&
              !isBlockedMusePath(m.fallbackPath) &&
              !isNoisyMuseBuildPath(m.fallbackPath, allowNoisy);
            return primaryAllowed || fallbackAllowed;
          });

        let grepRegex: RegExp | null = null;
        if (effectiveRegex) {
          try {
            grepRegex = new RegExp(parsed.data.pattern, parsed.data.caseSensitive ? "" : "i");
          } catch {
            grepRegex = null;
          }
        }
        const needle = parsed.data.caseSensitive ? parsed.data.pattern : parsed.data.pattern.toLowerCase();
        const stillMatchesAfterRedaction = (lineText: string): boolean => {
          if (effectiveRegex) {
            return grepRegex ? grepRegex.test(lineText) : false;
          }
          const haystack = parsed.data.caseSensitive ? lineText : lineText.toLowerCase();
          return haystack.includes(needle);
        };

        type CachedGrepFile = { resolvedPath: string; lines: string[]; redactedLines: Set<number> };
        const fileCache = new Map<string, CachedGrepFile | null>();
        let verifiedFileCount = 0;
        let cappedTruncated = false;
        const matches: Array<{ path: string; line: number; text: string }> = [];

        const tryLoadVerifiedFile = async (candidatePath: string): Promise<CachedGrepFile | null> => {
          if (!candidatePath || isBlockedMusePath(candidatePath) || isNoisyMuseBuildPath(candidatePath, allowNoisy)) {
            return null;
          }
          if (verifiedFileCount >= MAX_GREP_VERIFY_FILES) {
            cappedTruncated = true;
            return null;
          }
          const fileScoped = resolveNodeScopedPath(lease.projectPath, candidatePath, false);
          if (!fileScoped.ok || isBlockedScopedPath(fileScoped)) {
            return null;
          }
          verifiedFileCount += 1;
          const fr = await lease.sf.fsRequest(
            lease.nodeId,
            { op: "read", path: fileScoped.nodePath },
            FS_TIMEOUT_MS,
            combinedSignal,
          );
          if (!fr.ok) {
            return null;
          }
          const buf = Buffer.from(fr.content_b64 ?? "", "base64");
          if (isLikelyBinaryBuffer(buf)) {
            return null;
          }
          let fullText: string;
          try {
            fullText = new TextDecoder("utf-8", { fatal: true }).decode(buf);
          } catch {
            return null;
          }
          const redactedFull = redactMuseText(fullText, this.redactContext);
          return {
            resolvedPath: candidatePath,
            lines: redactedFull.text.split("\n"),
            redactedLines: new Set(redactedFull.redactedLines),
          };
        };

        for (const m of rawMatches) {
          let entry = fileCache.get(m.path);
          if (entry === undefined) {
            entry = await tryLoadVerifiedFile(m.path);
            if (!entry && m.fallbackPath) {
              entry = await tryLoadVerifiedFile(m.fallbackPath);
            }
            fileCache.set(m.path, entry);
          }

          if (!entry || m.line < 1 || m.line > entry.lines.length) continue;
          const redactedLine = entry.lines[m.line - 1] ?? "";
          if (entry.redactedLines.has(m.line) && !stillMatchesAfterRedaction(redactedLine)) {
            continue;
          }
          matches.push({ path: entry.resolvedPath, line: m.line, text: redactedLine });
        }

        const slicedTruncated = matches.length > requestedMax;
        const finalMatches = slicedTruncated ? matches.slice(0, requestedMax) : matches;
        return mcpToolOk({
          matches: finalMatches,
          regex: effectiveRegex,
          truncated: Boolean(r.truncated) || cappedTruncated || slicedTruncated,
        });
      }

      case "node_read": {
        const parsed = ReadArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("node_read", parsed.error));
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
        if (isLikelyBinaryBuffer(buf)) {
          return errOut(
            "Binary file cannot be read as UTF-8 text. Use node_pull_attachment to share non-sensitive files (<=10MB) as downloadable chat attachments.",
          );
        }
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

      case "node_pull_attachment": {
        const parsed = PullAttachmentArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("node_pull_attachment", parsed.error));
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Access to sensitive file is blocked.");
        }
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);
        const r = await lease.sf.fsRequest(
          lease.nodeId,
          { op: "read", path: scoped.nodePath, allow_binary: true },
          PULL_ATTACHMENT_TIMEOUT_MS,
          combinedSignal,
        );
        if (!r.ok) {
          const errText = r.error || "node_pull_attachment failed";
          if (errText.toLowerCase().includes("binary")) {
            return errOut(
              `${errText}. Remote sf agent is older than v1.4.5 and does not support binary reads — update sf on that node via Nodes UI or "sf update".`,
            );
          }
          if (
            /4194304|frame payload too large|FS stream closed/i.test(errText) ||
            (errText.includes("exceeds") && errText.includes(String(LEGACY_SF_READ_LIMIT_BYTES)))
          ) {
            return errOut(
              `${errText}. Remote sf agent may be older than v1.5.4 (4 MiB binary read cap) — update sf on that node via Nodes UI or "sf update", or compress/split the file under 4 MB.`,
            );
          }
          if (errText.includes("exceeds") && errText.includes("limit")) {
            return errOut(
              `${errText}. File exceeds the 10 MB attachment transfer limit — compress or split it under 10 MB on the node first.`,
            );
          }
          return errOut(errText);
        }
        if (r.truncated) {
          return errOut(
            `File "${scoped.displayPath}" was truncated and exceeds the 10 MB attachment transfer limit.`,
          );
        }
        const buf = Buffer.from(r.content_b64 ?? "", "base64");
        if (buf.byteLength > MAX_PULL_ATTACHMENT_BYTES) {
          return errOut(
            `File "${scoped.displayPath}" (${buf.byteLength} bytes) exceeds 10 MB transfer limit.`,
          );
        }
        if (combinedSignal.aborted) return errOut("Muse lease aborted.");
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);
        let dir: string;
        try {
          dir = this.attachmentsDirResolver(lease.sessionId);
          fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        } catch (err) {
          return errOut(err instanceof Error ? err.message : String(err));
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
        const realDir = fs.realpathSync(dir);
        const destPath = path.resolve(realDir, storedName);
        if (!isInsideRoot(realDir, destPath)) {
          return errOut("Invalid attachment destination path.");
        }
        fs.writeFileSync(destPath, buf, { mode: 0o600 });

        const mimeType = inferAttachmentMime(safeBase);
        const url = `/api/sessions/${encodeURIComponent(lease.sessionId)}/attachments/${encodeURIComponent(storedName)}`;
        const rawLabel = (parsed.data.label ?? rawName ?? safeBase)
          .replace(/[\r\n\[\]()]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 200);
        const label = rawLabel || safeBase;
        const markdown = `[${label}](${url})`;
        return mcpToolOk(
          redactObjectDeep(
            {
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
            },
            this.redactContext,
          ),
        );
      }

      case "node_git_status": {
        const parsed = GitStatusArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("node_git_status", parsed.error));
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
        if (!parsed.success) return errOut(formatZodToolArgsError("node_git_diff", parsed.error));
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
        if (!parsed.success) return errOut(formatZodToolArgsError("node_git_log", parsed.error));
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
        if (!parsed.success) return errOut(formatZodToolArgsError("node_edit", parsed.error));
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Editing sensitive files is blocked.");
        }
        if (isWriteProtectedMusePath(scoped.displayPath)) {
          return errOut(
            "Modifying agent instruction/config or CI workflow directories (.agents, .claude, .cursor, .vscode, .husky, .github/workflows) is blocked for Muse.",
          );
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

        if (!lease.autoApproveWrites) {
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
        }
        if (lease.signal.aborted) return errOut("Muse lease aborted.");
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);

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

      case "node_edit_batch": {
        if (!lease.writable) return errOut("plan mode: edits are disabled");
        const parsed = EditBatchArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("node_edit_batch", parsed.error));
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Editing sensitive files is blocked.");
        }
        if (isWriteProtectedMusePath(scoped.displayPath)) {
          return errOut(
            "Modifying agent instruction/config or CI workflow directories (.agents, .claude, .cursor, .vscode, .husky, .github/workflows) is blocked for Muse.",
          );
        }
        for (let i = 0; i < parsed.data.edits.length; i += 1) {
          const edit = parsed.data.edits[i]!;
          if (containsRedactedMarker(edit.oldString) || containsRedactedMarker(edit.newString)) {
            return errOut(`Edit #${i + 1} refused: contains [REDACTED] marker.`);
          }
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
            return errOut("File hash mismatch; batch aborted atomically — no changes were written. Re-read the file first.");
          }
        }

        let currentText: string;
        try {
          currentText = new TextDecoder("utf-8", { fatal: true }).decode(curBuf);
        } catch {
          return errOut("File is not valid UTF-8 text.");
        }

        const originalRedacted = computeRedactedLineSet(currentText, this.redactContext);
        const existingRead = lease.readFilesByPath.get(scoped.displayPath);
        const hasRedacted = originalRedacted.size > 0 || Boolean(existingRead?.redacted);
        let atomicStateHint: string;
        if (hasRedacted) {
          let safeRev =
            existingRead && existingRead.sha256 === currentSha256
              ? existingRead.revision
              : undefined;
          if (!safeRev) {
            safeRev = `rev_${crypto.randomBytes(8).toString("hex")}`;
            lease.readFilesByPath.set(scoped.displayPath, {
              revision: safeRev,
              sha256: currentSha256,
              redacted: true,
            });
            lease.readFilesByRev.set(safeRev, {
              path: scoped.displayPath,
              sha256: currentSha256,
            });
          }
          atomicStateHint = `Batch aborted atomically — no changes were written and file is unchanged (current revision: ${safeRev}).`;
        } else {
          atomicStateHint = `Batch aborted atomically — no changes were written and file is unchanged (current sha256: ${currentSha256}).`;
        }
        let workingText = currentText;
        const approvalBefore: string[] = [];
        const approvalAfter: string[] = [];
        for (let i = 0; i < parsed.data.edits.length; i += 1) {
          const edit = parsed.data.edits[i]!;
          const spanInfo = extractLineSpansForNeedle(
            workingText,
            edit.oldString,
            Boolean(edit.replaceAll),
          );
          if (spanInfo.count === 0) {
            return errOut(
              `Edit #${i + 1} of ${parsed.data.edits.length}: oldString not found in target file. ${atomicStateHint}`,
            );
          }
          if (!edit.replaceAll && spanInfo.count > 1) {
            return errOut(
              `Edit #${i + 1} of ${parsed.data.edits.length}: oldString matched multiple locations (${spanInfo.count} matches); provide more context or set replaceAll=true. ${atomicStateHint}`,
            );
          }
          const curRedacted =
            i === 0 ? originalRedacted : computeRedactedLineSet(workingText, this.redactContext);
          for (const span of spanInfo.spans) {
            for (let ln = span.startLine; ln <= span.endLine; ln += 1) {
              if (curRedacted.has(ln)) {
                return errOut(
                  `Edit #${i + 1} of ${parsed.data.edits.length}: refusing to edit a section containing redacted secrets. ${atomicStateHint}`,
                );
              }
            }
          }
          if (edit.replaceAll) {
            workingText = workingText.split(edit.oldString).join(edit.newString);
          } else {
            const idx = workingText.indexOf(edit.oldString);
            workingText = `${workingText.slice(0, idx)}${edit.newString}${workingText.slice(idx + edit.oldString.length)}`;
          }
          approvalBefore.push(`--- edit #${i + 1} ---\n${edit.oldString}`);
          approvalAfter.push(`--- edit #${i + 1} ---\n${edit.newString}`);
        }

        if (!lease.autoApproveWrites) {
          const approved = await this.enqueueApproval(
            lease,
            {
              kind: "edit",
              path: scoped.displayPath,
              before: approvalBefore.join("\n\n"),
              text: approvalAfter.join("\n\n"),
              summary: `Sửa file ${scoped.displayPath} (${parsed.data.edits.length} edits)`,
            },
            reqSignal,
          );
          if (!approved) return errOut("User denied edit");
        }
        if (lease.signal.aborted) return errOut("Muse lease aborted.");
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);

        const writeRes = await lease.sf.fsRequest(
          lease.nodeId,
          {
            op: "edit",
            path: scoped.nodePath,
            expected_hash: currentSha256,
            edits: parsed.data.edits.map((e) => ({
              old_string: e.oldString,
              new_string: e.newString,
              replace_all: e.replaceAll,
            })),
          },
          FS_TIMEOUT_MS,
          combinedSignal,
        );
        if (!writeRes.ok) {
          return errOut(
            `${writeRes.error || "Batch edit failed or file changed."} No changes were written (file unchanged or modified externally).`,
          );
        }
        const readRec = lease.readFilesByPath.get(scoped.displayPath);
        if (readRec?.redacted || originalRedacted.size > 0) {
          const nextRev = `rev_${crypto.randomBytes(8).toString("hex")}`;
          const nextSha = writeRes.sha256 ?? "";
          if (nextSha) {
            lease.readFilesByPath.set(scoped.displayPath, {
              revision: nextRev,
              sha256: nextSha,
              redacted: true,
            });
            lease.readFilesByRev.set(nextRev, { path: scoped.displayPath, sha256: nextSha });
          }
          return mcpToolOk({
            ok: true,
            path: scoped.displayPath,
            revision: nextRev,
            replacements: writeRes.replacements,
          });
        }
        return mcpToolOk({
          ok: true,
          path: scoped.displayPath,
          sha256: writeRes.sha256,
          replacements: writeRes.replacements,
        });
      }

      case "node_write": {
        if (!lease.writable) return errOut("plan mode: writes are disabled");
        const parsed = WriteArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("node_write", parsed.error));
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) return errOut("Writing sensitive files is blocked.");
        if (isWriteProtectedMusePath(scoped.displayPath)) {
          return errOut(
            "Modifying agent instruction/config or CI workflow directories (.agents, .claude, .cursor, .vscode, .husky, .github/workflows) is blocked for Muse.",
          );
        }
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

        if (!lease.autoApproveWrites) {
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
          if (lease.signal.aborted) return errOut("Muse lease aborted.");
          if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);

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
        }
        if (lease.signal.aborted) return errOut("Muse lease aborted.");
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);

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
        if (!parsed.success) return errOut(formatZodToolArgsError("node_mkdir", parsed.error));
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) return errOut("Creating sensitive directories is blocked.");
        if (isWriteProtectedMusePath(scoped.displayPath)) {
          return errOut(
            "Modifying agent instruction/config or CI workflow directories (.agents, .claude, .cursor, .vscode, .husky, .github/workflows) is blocked for Muse.",
          );
        }
        if (!lease.autoApproveWrites) {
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
        }
        if (lease.signal.aborted) return errOut("Muse lease aborted.");
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);
        const r = await lease.sf.fsRequest(lease.nodeId, { op: "mkdir", path: scoped.nodePath }, FS_TIMEOUT_MS, combinedSignal);
        if (!r.ok) return errOut(r.error || "mkdir failed.");
        return mcpToolOk({ ok: true, path: scoped.displayPath });
      }

      case "node_delete": {
        if (!lease.writable) return errOut("plan mode: deletes are disabled");
        const parsed = PathArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("node_delete", parsed.error));
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.path, false);
        if (!scoped.ok) return errOut(scoped.error);
        if (!scoped.displayPath || scoped.displayPath === "." || isBlockedScopedPath(scoped)) {
          return errOut("Deleting project root or sensitive paths is blocked.");
        }
        if (isWriteProtectedMusePath(scoped.displayPath)) {
          return errOut(
            "Modifying agent instruction/config or CI workflow directories (.agents, .claude, .cursor, .vscode, .husky, .github/workflows) is blocked for Muse.",
          );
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

        if (!lease.autoApproveWrites) {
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
          if (lease.signal.aborted) return errOut("Muse lease aborted.");
          if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);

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
        }
        if (lease.signal.aborted) return errOut("Muse lease aborted.");
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);

        const r = await lease.sf.fsRequest(lease.nodeId, { op: "delete", path: scoped.nodePath }, FS_TIMEOUT_MS, combinedSignal);
        if (!r.ok) return errOut(r.error || "delete failed.");
        return mcpToolOk({ ok: true, path: scoped.displayPath, kind: targetKind });
      }

      case "node_sandbox_exec": {
        if (!lease.writable || !lease.sandboxExec || lease.isSubagent) {
          return errOut("node_sandbox_exec is only available in Muse Sandbox mode on main sessions.");
        }
        const parsed = MuseSandboxExecArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("node_sandbox_exec", parsed.error));
        const argCheck = validateMuseSandboxArgs(parsed.data.bin, parsed.data.args);
        if (!argCheck.ok) return errOut(argCheck.error);
        const isWindows = await this.resolveIsWindows(lease);
        if (isWindows) {
          return errOut(
            "node_sandbox_exec is only supported on Linux nodes with Docker; delegate via spawn_subagent on Windows.",
          );
        }
        const scoped = resolveNodeScopedPath(lease.projectPath, parsed.data.cwd ?? "", true);
        if (!scoped.ok) return errOut(scoped.error);
        if (isBlockedScopedPath(scoped)) {
          return errOut("Running sandbox commands inside sensitive directories is blocked.");
        }
        if (!lease.sf.exec) {
          return errOut("Sandbox exec is unavailable on this transport.");
        }
        const timeoutSec = parsed.data.timeoutSec ?? MUSE_SANDBOX_DEFAULT_TIMEOUT_SEC;
        const image = resolveMuseSandboxImage();
        const containerName = `studio-muse-sbx-${crypto.randomBytes(6).toString("hex")}`;
        const cmd = buildMuseSandboxDockerCommand({
          containerName,
          image,
          bin: parsed.data.bin,
          args: parsed.data.args,
          subCwd: scoped.displayPath,
          timeoutSec,
        });
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);
        const execRes = await lease.sf.exec(
          lease.nodeId,
          cmd,
          lease.projectPath,
          (timeoutSec + 15) * 1000,
          combinedSignal,
        );
        const formatted = formatMuseSandboxOutput(execRes.output, this.redactContext);
        return mcpToolOk({
          ok: execRes.exitCode === 0,
          exitCode: execRes.exitCode,
          timedOut: execRes.exitCode === 124,
          image,
          bin: parsed.data.bin,
          cwd: scoped.displayPath || ".",
          output: formatted.output,
          truncated: formatted.truncated,
          redactedCount: formatted.redactedCount,
        });
      }

      case "list_subagent_models": {
        if (lease.isSubagent) return errOut("Muse subagent cannot spawn or manage nested subagents.");
        if (!this.subagentManager) return errOut("Subagent orchestration is not available.");
        const parsed = ListSubagentModelsArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("list_subagent_models", parsed.error));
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

      case "ask_devops": {
        if (lease.isSubagent) return errOut("Muse subagent cannot invoke @devops.");
        if (!this.hqDevOpsRunner) return errOut("@devops runner is not available.");
        if (!lease.projectId) {
          return errOut("ask_devops requires a project session bound to a remote node.");
        }
        const parsed = AskDevOpsArgs.safeParse(rawArgs);
        if (!parsed.success) {
          const hasUnrecognized = parsed.error.issues.some((i) => i.code === "unrecognized_keys");
          const hint = hasUnrecognized
            ? " Allowed keys: action, files, commitMessage, note (<= 500 chars untrusted hint), jobId, waitSeconds. @devops reads this conversation directly via studio_conversations using server-verified callerSessionId."
            : "";
          return errOut(
            formatZodToolArgsError("ask_devops", parsed.error, hint),
          );
        }
        if (lease.signal.aborted) return errOut("Muse lease aborted.");
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);

        const callStartedAt = Date.now();
        const maxInlineWaitMs = Math.min(parsed.data.waitSeconds ?? 18, 20) * 1_000;

        if (parsed.data.action === "status") {
          const targetJob = parsed.data.jobId
            ? this.hqDevOpsRunner.getJob(parsed.data.jobId)
            : this.hqDevOpsRunner.getLatestJobForProject(lease.projectId);
          if (parsed.data.jobId && (!targetJob || targetJob.projectId !== lease.projectId)) {
            return errOut(`@devops job not found for this project: ${parsed.data.jobId}`);
          }
          if (!targetJob) {
            return mcpToolOk({
              ok: true,
              status: "idle",
              summary: "No active or recent @devops job for this project.",
            });
          }
          const snap =
            targetJob.status === "running"
              ? (await this.hqDevOpsRunner.waitJob(
                  targetJob.jobId,
                  Math.min(parsed.data.waitSeconds ?? 15, 20) * 1_000,
                  lease.sessionId,
                )) ?? targetJob
              : targetJob;
          if (snap.status !== "running") this.hqDevOpsRunner.markJobObserved(snap.jobId, lease.sessionId);
          return mcpToolOk(
            redactObjectDeep(
              snap.status === "running"
                ? {
                    ...snap,
                    nextStep: `Still running — keep polling with ask_devops({ action: "status", jobId: "${snap.jobId}" }), or end your turn and K Studio will auto-wake you when @devops finishes.`,
                  }
                : snap,
              this.redactContext,
            ),
          );
        }

        const files = parsed.data.files ?? [];
        for (const f of files) {
          if (isBlockedMusePath(f) || isWriteProtectedMusePath(f)) {
            return errOut(`Blocked sensitive or protected path in ask_devops files: ${f}`);
          }
        }
        if (parsed.data.commitMessage && /[\r\n]/.test(parsed.data.commitMessage)) {
          return errOut("commitMessage must be a single line.");
        }
        const sanitizedNote = parsed.data.note ? this.sanitizeMsg(parsed.data.note).slice(0, 500) : "";
        const isMutating = parsed.data.action === "deploy" || parsed.data.action === "restart";

        let approvedByOwner = false;
        if (isMutating) {
          if (!lease.writable) {
            return errOut(
              `Muse plan mode (read-only) cannot ${parsed.data.action}. Switch the session to Sandbox/Accept Edits mode first.`,
            );
          }
          const activeJob = this.hqDevOpsRunner.getActiveJobForProject(lease.projectId);
          if (activeJob) {
            return mcpToolOk(
              redactObjectDeep(
                {
                  ...activeJob,
                  alreadyRunning: true,
                  nextStep: `Call ask_devops({ action: "status", jobId: "${activeJob.jobId}" }) instead of starting a duplicate ${parsed.data.action}.`,
                },
                this.redactContext,
              ),
            );
          }

          const effectiveProfile = this.hqRegistry
            ? await this.hqRegistry.getEffectiveProfile("devops", lease.nodeId)
            : null;
          const approvalPolicy = effectiveProfile?.approvalPolicy ?? "auto_deploy";
          const projectRec = this.repo?.getProject(lease.projectId) ?? null;
          const runbook =
            this.hqRegistry && projectRec
              ? this.hqRegistry.getEffectiveRunbook(projectRec)
              : null;
          const scopeEval =
            parsed.data.action === "restart"
              ? { scope: "server_restart" as const, requiresRestart: true, isWebOnly: false }
              : runbook
                ? evaluateDeployScope(files, runbook)
                : { scope: "custom" as const, requiresRestart: true, isWebOnly: false };
          const needsPopup =
            approvalPolicy === "auto_deploy"
              ? false
              : approvalPolicy === "auto_web_only" &&
                  parsed.data.action === "deploy" &&
                  files.length > 0 &&
                  scopeEval.isWebOnly &&
                  !scopeEval.requiresRestart
                ? false
                : true;

          if (needsPopup) {
            const approvalDetails = [
              `Project: ${lease.projectName}`,
              `Action: ${parsed.data.action}`,
              `Scope: ${scopeEval.scope}${scopeEval.requiresRestart ? " (requires restart)" : ""}`,
              ...(parsed.data.action === "deploy"
                ? [
                    `Commit: ${parsed.data.commitMessage || "(auto by @devops)"}`,
                    ...(files.length > 0
                      ? [`Files (${files.length}):`, ...files.map((f) => `- ${f}`)]
                      : ["Files: (auto-detect from git + conversation)"]),
                  ]
                : []),
              ...(sanitizedNote ? [`Hint: ${sanitizedNote}`] : []),
            ].join("\n");
            const popupSummary =
              parsed.data.action === "restart"
                ? `Restart ${lease.projectName}`
                : `Deploy ${lease.projectName}: ${parsed.data.commitMessage || "(auto by @devops)"}`;
            const approved = await this.enqueueApproval(
              lease,
              {
                kind: "devops",
                path: lease.projectName,
                text: approvalDetails,
                summary: popupSummary,
              },
              reqSignal,
            );
            if (!approved) return errOut(`User denied DevOps ${parsed.data.action}.`);
            approvedByOwner = true;
          }
        }

        if (lease.signal.aborted) return errOut("Muse lease aborted.");
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);

        try {
          if (!isMutating) {
            const activeJob = this.hqDevOpsRunner.getActiveJobForProject(lease.projectId);
            if (activeJob) {
              const waited =
                (await this.hqDevOpsRunner.waitJob(activeJob.jobId, Math.min(15_000, maxInlineWaitMs), lease.sessionId)) ??
                activeJob;
              if (waited.status === "running") {
                return mcpToolOk(
                  redactObjectDeep(
                    {
                      ...waited,
                      alreadyRunning: true,
                      summary: `@devops đang bận chạy tác vụ trước đó (${waited.action}). Gọi ask_devops(action='status', jobId='${waited.jobId}') để theo dõi hoặc kết thúc lượt để K Studio tự đánh thức.`,
                      nextStep: `Call ask_devops({ action: "status", jobId: "${waited.jobId}" }) until finished, or end your turn and K Studio will auto-wake you when @devops finishes.`,
                    },
                    this.redactContext,
                  ),
                );
              }
            }
          }

          const started = this.hqDevOpsRunner.startJob({
            projectId: lease.projectId,
            action: parsed.data.action,
            files: files.length > 0 ? files : undefined,
            commitMessage: parsed.data.commitMessage ? this.sanitizeMsg(parsed.data.commitMessage) : undefined,
            callerNote: sanitizedNote || undefined,
            callerSessionId: lease.sessionId,
            callerTurnId: lease.turnId,
            callerAdapterId: "muse",
            fromMuse: true,
            approvedByOwner,
          });

          const remainingWaitMs = Math.max(0, 20_000 - (Date.now() - callStartedAt));
          const finalSnap =
            started.alreadyRunning && started.job.status === "running"
              ? started.job
              : remainingWaitMs >= 2_000
                ? (await this.hqDevOpsRunner.waitJob(
                    started.job.jobId,
                    Math.min(remainingWaitMs, maxInlineWaitMs),
                    lease.sessionId,
                  )) ?? started.job
                : started.job;
          if (finalSnap.status !== "running") this.hqDevOpsRunner.markJobObserved(finalSnap.jobId, lease.sessionId);

          return mcpToolOk(
            redactObjectDeep(
              finalSnap.status === "running"
                ? {
                    ...finalSnap,
                    nextStep: `Still running — poll with ask_devops({ action: "status", jobId: "${finalSnap.jobId}" }) instead of re-calling ${parsed.data.action}, or end your turn and K Studio will auto-wake you when @devops finishes.`,
                  }
                : finalSnap,
              this.redactContext,
            ),
          );
        } catch (err) {
          return errOut(err instanceof Error ? err.message : String(err));
        }
      }

      case "spawn_subagent": {
        if (lease.isSubagent) return errOut("Muse subagent cannot spawn or manage nested subagents.");
        if (!this.subagentManager) return errOut("Subagent orchestration is not available.");
        const parsed = SpawnSubagentArgs.safeParse(rawArgs);
        if (!parsed.success) return errOut(formatZodToolArgsError("spawn_subagent", parsed.error));
        const adapterLower = parsed.data.adapterId?.trim().toLowerCase();
        if (adapterLower && ["muse", "muse-web", "muse_web", "muse.ai"].includes(adapterLower)) {
          return errOut(
            "Muse Planner không thể spawn subagent Muse khác. Hãy chọn codex, codex-openai, claude-code hoặc agy-acp.",
          );
        }
        if (lease.signal.aborted) return errOut("Muse lease aborted.");
        if (!lease.writable && parsed.data.permissionMode && parsed.data.permissionMode !== "plan") {
          return errOut(
            "Muse plan mode (read-only) cannot spawn subagents with acceptEdits/write permissions. Switch the session to Sandbox/Accept Edits mode or spawn a read-only (plan) subagent.",
          );
        }
        const leasePermissionCeiling: PermissionMode = lease.writable ? "acceptEdits" : "plan";
        const requestedPerm: PermissionMode = !lease.writable
          ? "plan"
          : parsed.data.permissionMode === "plan"
            ? "plan"
            : "acceptEdits";
        const safeRole = this.sanitizeMsg(parsed.data.role);
        const safePrompt = this.sanitizeMsg(parsed.data.prompt);
        const safeTitle = parsed.data.title ? this.sanitizeMsg(parsed.data.title) : undefined;
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);
        try {
          const res = await this.subagentManager.spawnSubagent(
            {
              sessionId: lease.sessionId,
              turnId: lease.turnId,
              permissionMode: leasePermissionCeiling,
            },
            {
              role: safeRole,
              prompt: safePrompt,
              title: safeTitle,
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
        if (!parsed.success) return errOut(formatZodToolArgsError("send_to_subagent", parsed.error));
        if (lease.signal.aborted) return errOut("Muse lease aborted.");
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);
        const leasePermissionCeiling: PermissionMode = lease.writable ? "acceptEdits" : "plan";
        const safeMessage = this.sanitizeMsg(parsed.data.message);
        try {
          const res = await this.subagentManager.sendToSubagent(
            {
              sessionId: lease.sessionId,
              turnId: lease.turnId,
              permissionMode: leasePermissionCeiling,
            },
            {
              subagentId: parsed.data.subagentId,
              message: safeMessage,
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
        if (!parsed.success) return errOut(formatZodToolArgsError("list_subagents", parsed.error));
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
        if (!parsed.success) return errOut(formatZodToolArgsError("read_subagent", parsed.error));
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
        if (!parsed.success) return errOut(formatZodToolArgsError("stop_subagent", parsed.error));
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);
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
        if (!parsed.success) return errOut(formatZodToolArgsError("close_subagent", parsed.error));
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);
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

      case "studio_get_context": {
        const bundle = lease.contextBundle;
        const ifNoneMatch =
          typeof rawArgs.ifNoneMatch === "string" ? rawArgs.ifNoneMatch.trim() : "";
        const rawInclude = Array.isArray(rawArgs.include)
          ? rawArgs.include
              .filter((s): s is string => typeof s === "string")
              .map((s) => s.trim().toLowerCase())
              .filter(Boolean)
          : [];
        const includeAll = rawInclude.length === 0 || rawInclude.includes("all");
        const wants = (k: string) => includeAll || rawInclude.includes(k);
        const coversFullContext =
          includeAll ||
          (wants("mode") && wants("system_prompt") && (wants("rules") || wants("skills")));

        const recordFullRead = () => {
          if (!coversFullContext) return;
          lease.contextReadVersion = bundle.contextVersion;
          if (lease.resolvedThreadId) {
            this.recordThreadContextRead(
              lease.accountId,
              lease.resolvedThreadId,
              bundle.contextVersion,
            );
          }
        };

        const cleanHint = (s: string | undefined) =>
          s && lease.cleanMessageMode ? stripLeaseTokenHintsForCleanMode(s) : s;
        const cleanTodos = wants("todos") && bundle.todos ? cleanHint(bundle.todos) : undefined;

        if (includeAll && ifNoneMatch && ifNoneMatch === bundle.contextVersion) {
          recordFullRead();
          if (cleanTodos) lease.todoNudged = true;
          return mcpToolOk({
            changed: false,
            contextVersion: bundle.contextVersion,
            ...(cleanTodos ? { todos: cleanTodos } : {}),
          });
        }

        const projected: Record<string, unknown> = {
          project: { name: bundle.projectName },
        };
        if (cleanTodos) {
          projected.todos = cleanTodos;
          lease.todoNudged = true;
        }
        if (wants("mode")) {
          projected.mode = {
            permissionMode: bundle.permissionMode,
            modeTag: bundle.modeTag,
            writable: bundle.writable,
            sandboxExec: bundle.sandboxExec,
            isSubagent: bundle.isSubagent,
            instructions: bundle.modeInstruction,
            availableTools: bundle.availableTools,
          };
        }
        if (wants("system_prompt") && bundle.systemPrompt) {
          projected.systemPrompt = bundle.systemPrompt;
        }
        if ((wants("rules") || wants("skills")) && (bundle.workspaceSkills || bundle.activatedSkills)) {
          projected.workspaceSkills = cleanHint(bundle.workspaceSkills || undefined);
          projected.activatedSkills = cleanHint(bundle.activatedSkills || undefined);
        }
        if (wants("mcp") && (bundle.mcpContext || bundle.activatedMcp)) {
          projected.mcpContext = cleanHint(bundle.mcpContext || undefined);
          projected.activatedMcp = cleanHint(bundle.activatedMcp || undefined);
        }
        if (wants("handover") && bundle.handover) {
          projected.handover = bundle.handover;
        }

        const redactedProjected = redactObjectDeep(
          projected,
          this.redactContext,
        ) as Record<string, unknown>;
        const effectiveVersion = includeAll
          ? bundle.contextVersion
          : sha256Hex(
              JSON.stringify({
                include: [...new Set(rawInclude)].sort(),
                projected: redactedProjected,
              }),
            );

        if (!includeAll && ifNoneMatch && ifNoneMatch === effectiveVersion) {
          recordFullRead();
          return mcpToolOk({
            changed: false,
            contextVersion: effectiveVersion,
            ...(cleanTodos ? { todos: cleanTodos } : {}),
          });
        }

        const responsePayload: Record<string, unknown> = {
          changed: true,
          contextVersion: effectiveVersion,
          ...redactedProjected,
        };
        recordFullRead();
        return mcpToolOk(responsePayload);
      }

      case "studio_set_title": {
        if (lease.isSubagent) {
          return errOut("studio_set_title is unavailable in subagent sessions.");
        }
        const rawTitle = typeof rawArgs.title === "string" ? rawArgs.title : "";
        const cleanedTitle = redactMuseText(rawTitle, this.redactContext)
          .text.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 80);
        const sanitized = sanitizeSessionTitle(cleanedTitle);
        if (!sanitized) {
          return errOut("Invalid title (must be 1-80 non-empty characters).");
        }
        const exactSecrets = this.redactContext?.getExactSecrets() ?? [];
        for (const entry of exactSecrets) {
          if (entry.value && entry.value.length >= 6 && sanitized.includes(entry.value)) {
            return errOut("Title blocked by Muse secret guard.");
          }
        }
        if (!lease.onSessionTitle) {
          return mcpToolOk({
            ok: true,
            applied: false,
            title: sanitized,
            reason: "title_already_set",
          });
        }
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);
        let applied: boolean | void;
        try {
          applied = lease.onSessionTitle(sanitized);
        } catch {
          return errOut("Failed to apply session title.");
        }
        return mcpToolOk({ ok: true, applied: applied !== false, title: sanitized });
      }

      case "skill_list":
      case "skill_read":
      case "skill_read_file":
      case "search_conversations":
      case "get_conversation":
      case "read_conversation_turn":
      case "todo_list":
      case "todo_write":
      case "suggest_next_steps":
        return this.executeBuiltinToolCall(lease, name, rawArgs, combinedSignal);

      case "mcp_get_server_info":
      case "mcp_get_tool_schema":
      case "mcp_call_tool": {
        const builtinResult = await this.tryHandleBuiltinMetaTool(
          lease,
          name,
          rawArgs,
          combinedSignal,
        );
        if (builtinResult) return builtinResult;
        const serverKey =
          typeof rawArgs.server === "string" ? rawArgs.server.trim().toLowerCase() : "";
        if (serverKey === "studio_sf") {
          return errOut(
            "studio_sf is blocked in Muse read-only/sandbox modes to preserve host isolation.",
          );
        }
        if (serverKey === "studio_tasks") {
          const liveStored = this.getStoredConfig();
          if (!this.taskMcpServer || !isBuiltinMcpEnabled(liveStored, "studio_tasks")) {
            return errOut("studio_tasks is disabled in K Studio Settings.");
          }
          if (name === "mcp_call_tool") {
            const targetTool = typeof rawArgs.tool === "string" ? rawArgs.tool.trim() : "";
            const nestedArgs =
              rawArgs.arguments &&
              typeof rawArgs.arguments === "object" &&
              !Array.isArray(rawArgs.arguments)
                ? (rawArgs.arguments as Record<string, unknown>)
                : {};
            const actionVal = typeof nestedArgs.action === "string" ? nestedArgs.action : "";
            const allowedReadOnly =
              targetTool === "conversation_search" ||
              targetTool === "conversation_read_turn" ||
              (targetTool === "manage_task" &&
                (actionVal === "list" || actionVal === "status"));
            if (!allowedReadOnly) {
              return errOut(
                `Tool "${targetTool}"${actionVal ? ` (action="${actionVal}")` : ""} is blocked in Muse mode (read-only tasks only).`,
              );
            }
          }
        } else {
          if (!lease.writable || lease.isSubagent) {
            return errOut("External MCP servers are blocked in Muse read-only/subagent mode.");
          }
          if (!serverKey || !lease.allowedExternalMcpNames.has(serverKey)) {
            return errOut(
              `External MCP server "${serverKey || "(missing)"}" is not activated for this turn. Ask the user to invoke /mcp:${serverKey || "<name>"}.`,
            );
          }
        }
        if (this.isAccountQuarantined(lease.accountId)) {
          this.revokeLeases({ accountId: lease.accountId });
          return errOut("Tài khoản Muse đang bị khóa cách ly do phát hiện hoạt động lạ.");
        }
        if (!this.extMcpProxy) {
          return errOut("External MCP bridge is unavailable.");
        }
        if (!lease.extMcpToken) {
          return errOut("No external or on-demand MCP servers are active for this Muse turn.");
        }
        if (combinedSignal.aborted) return errOut("Muse lease aborted.");
        if (isSuspectBlockedNow()) return errOut(SUSPECT_BLOCKED_ERR);
        const res = await this.extMcpProxy.invokeLazyToolByToken(
          lease.extMcpToken,
          name,
          rawArgs,
          combinedSignal,
        );
        if (combinedSignal.aborted) return errOut("Muse lease aborted.");
        return this.sanitizeMcpBridgeResult(res);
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

export async function runMuse(
  input: MuseRunInput,
): Promise<{ threadId: string | null; modeInstructionFingerprint?: string }> {
  if (!defaultMuseService) {
    defaultMuseService = new MuseService({ sf: input.sf });
  }
  return defaultMuseService.runTurn(input);
}
