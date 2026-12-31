import crypto from "node:crypto";
import { observeNativeVpn, withNativeRoute } from "../native-vpn.js";
import fs from "node:fs";
import path from "node:path";
import type { AdapterRegistry } from "@studio/adapters";
import {
  applyThinkingStatus,
  appendTurnBlockDelta,
  appendTurnToolBlock,
  upsertTurnWidgetBlock,
  getModelContextWindow,
  isNightDiscountActive,
  mergeUsageMetrics,
  resolveEffortSpec,
  sanitizeOpenRouterProviderRouting,
  TOKEN_PLAN_ENDPOINTS,
  TOKEN_PLAN_MODELS,
  type ActiveSessionRuntimeSummary,
  type AdapterId,
  type AdapterTurnDiagnostics,
  type AgyNativeArtifact,
  type AgySessionRuntimeState,
  type AttachedContext,
  type CompactSessionResult,
  type HqMcpConfig,
  type HqPersistentRole,
  type HqReplyRef,
  type OpenRouterProviderRouting,
  type PermissionMode,
  type QueuedMessage,
  type RevertSessionResult,
  type SessionDetail,
  type SessionSummary,
  type SessionTodoItem,
  type StartTurnResult,
  type StoredPermissionEvent,
  type StoredToolTrace,
  type StoredTurn,
  type StoredTurnBlock,
  type StudioEvent,
  type TurnStatus,
  type TurnTrigger,
  type UsageMetrics,
} from "@studio/protocol";
import { coerceThinkingLevelForSpec, resolveCompatModelEffort } from "./effort.js";
import { requestSessionTitle } from "./title.js";
import { TurnToolGate } from "./turn-tool-gate.js";
import { extractArtifactsFromStoredTurns, mergeAgyArtifacts } from "../agy/helpers.js";
import { fetchNoRedirect } from "../claude-code/providers/shared.js";
import { loadStoredConfig } from "../config.js";
import type { StudioRepository } from "../db/repository.js";
import type { MuseTurnAnchorCandidate } from "./muse-chrome-transport.js";
import { redactMuseText } from "./muse-guard.js";
import {
  isBuiltinMcpEnabled,
  resolveMuseMcpContext,
  resolveMuseSkillContext,
  resolveTurnExtensions,
  type SkillProjectTarget,
} from "../extensions/manager.js";
import type { LoggerBus } from "../logging/bus.js";
import type { LlmProxyLiveEvent, LlmProxyManager } from "../logging/llm-proxy.js";
import { redactString, type RedactContext } from "../logging/redact.js";
import { traceEdit, type EditTrace } from "../nodes/edit-diagnostics.js";
import type { LogStore } from "../logging/store.js";
import { resolveNodeScopedPath } from "../nodes/paths.js";
import {
  ensureScratchDir,
  ensureSessionArchiveDir,
  safeRemoveAttachmentsDir,
  safeRemoveScratchDir,
  safeRemoveSessionArchivesDir,
} from "../workspace/security.js";

import type { TaskMcpServer } from "../tasks/mcp-server.js";
import type { ScheduleManager } from "../tasks/schedule-manager.js";
import type { BackgroundTaskManager } from "../tasks/task-manager.js";
import type { WakeupDispatcher } from "../tasks/wakeup-dispatcher.js";
import type { ConversationsMcpServer } from "../conversations/mcp-server.js";
import type { SubagentManager } from "../subagents/manager.js";
import type { SubagentMcpServer } from "../subagents/mcp-server.js";
import type { TodoMcpServer } from "../todos/mcp-server.js";
import type { WidgetMcpServer } from "../widgets/mcp-server.js";
import type { SkillsMcpServer } from "../extensions/skills-mcp-server.js";

export interface SessionObservability {
  store: LogStore;
  bus: LoggerBus;
  proxy: LlmProxyManager;
  redactContext?: RedactContext;
  getNativeProxy?: () => { url: string };
}

export interface SessionTaskServices {
  taskManager: BackgroundTaskManager;
  scheduleManager: ScheduleManager;
  wakeupDispatcher: WakeupDispatcher;
  mcpServer: TaskMcpServer;
  nodeMcpServer?: import("../nodes/mcp-server.js").NodeMcpServer;
  extMcpProxy?: import("../extensions/mcp-proxy.js").ExtMcpProxy;
  conversationsMcpServer?: ConversationsMcpServer;
  subagentMcpServer?: SubagentMcpServer;
  todoMcpServer?: TodoMcpServer;
  widgetMcpServer?: WidgetMcpServer;
  skillsMcpServer?: SkillsMcpServer;
  hqMcpServer?: import("../hq/mcp-server.js").HqMcpServer;
  subagentManager?: SubagentManager;
  sfClient?: import("../nodes/sf-client.js").SfClient;
  agyManager?: import("../agy/runtime-manager.js").AgyAcpRuntimeManager;
  codexOpenAiService?: import("../codex-openai/service.js").CodexOpenAiService;
  claudeCodeService?: import("../claude-code/service.js").ClaudeCodeService;
  openAiCompatService?: import("../openai-compat/service.js").OpenAiCompatService;
  museService?: MuseService;
}

import {
  formatMuseSystemPromptPayload,
  getDefaultMuseService,
  MAX_MUSE_SYSTEM_PROMPT_CHARS,
  MuseAccountNotFoundError,
  MuseThreadNotFoundError,
  runMuse,
  type MuseService,
} from "./muse.js";
import { buildMuseOriginSubagentSystemGuard } from "../subagents/muse-origin-guard.js";

function isCodexHubAdapter(id: AdapterId): boolean {
  return id === "codex" || id === "codex-openai";
}

function requiresTokenPlanKey(id: AdapterId): boolean {
  return id !== "muse" && id !== "agy-acp" && id !== "codex-openai" && id !== "claude-code";
}

function engineFamily(id: AdapterId): "muse" | "agy-acp" | "codex-openai" | "claude-code" | "token-plan" {
  if (id === "muse") return "muse";
  if (id === "agy-acp") return "agy-acp";
  if (id === "codex-openai") return "codex-openai";
  if (id === "claude-code") return "claude-code";
  return "token-plan";
}

function backgroundTasksPromptBlock(isRemoteNode: boolean): string {
  return [
    "[BACKGROUND TASKS & SCHEDULING (studio_tasks MCP)]",
    "You have MCP tools under `studio_tasks`: `run_background_command`, `manage_task`, and `schedule`.",
    isRemoteNode
      ? "- Commands started with `studio_tasks:run_background_command` execute on the remote node (inside your project/node scope), just like `studio_node:node_exec`."
      : "- Use your normal shell tool for quick commands (<5s).",
    isRemoteNode
      ? "- Use `studio_node:node_exec` for quick commands (<5s). For long-running commands, builds, dev servers, or interactive prompts on the node, use `studio_tasks:run_background_command` (`isDaemon: true` for servers/watchers)."
      : "- For long-running commands, builds, or interactive prompts/logins (e.g. `gh auth login`, dev servers, test suites), use `studio_tasks:run_background_command` (`tty: true` for interactive prompts, `isDaemon: true` for servers/watchers).",
    isRemoteNode
      ? "- Never run blocking `sleep` loops or background `&` jobs in `node_exec` expecting them to notify you later; start a background task or `studio_tasks:schedule` and finish your turn. You will wake up automatically when it exits, matches `wakeOnPattern`, or a timer/cron fires."
      : "- Never run blocking `sleep` loops or background `&` jobs in Bash expecting them to notify you later; start a background task or `studio_tasks:schedule` and finish your turn. You will wake up automatically when it exits, matches `wakeOnPattern`, or a timer/cron fires.",
    "- Use `studio_tasks:manage_task` to list tasks/schedules, read incremental logs (`fromOffset`), send stdin/Ctrl-C (`\x03`), or kill/cancel.",
  ].join("\n");
}

export function studioContextPromptBlock(opts: {
  session: Pick<SessionSummary, "nodeId">;
  nodeName?: string;
  nodePlatform?: string | null;
  nodeProjectPath: string;
  nodeMcpMode: "always" | "on-demand" | "disabled" | "unavailable";
  adapterId?: AdapterId;
}): string {
  const { session, nodeName, nodePlatform, nodeProjectPath, nodeMcpMode, adapterId } = opts;
  if (!session.nodeId) {
    return [
      "[K STUDIO CONTEXT]",
      "You are running inside K Studio (Hub server).",
      "- Session mode: Hub local (no remote node attached).",
    ].join("\n");
  }
  const label = nodeName ? `"${nodeName}"` : `"${session.nodeId}"`;
  const plat = nodePlatform ? ` (${nodePlatform})` : "";
  const isWindows = /^win/i.test(nodePlatform?.trim() || "");
  const shell = isWindows ? "powershell.exe" : "bash";
  const scope = nodeProjectPath ? `project "${nodeProjectPath}" on the node` : "the node root";
  const accessNote =
    nodeMcpMode === "always"
      ? "Use `studio_node` (`node_*`) for all file ops and shell commands on this node."
      : nodeMcpMode === "on-demand"
        ? `Access this node via \`studio_mcp\` (\`mcp_call_tool\` on \`studio_node\`). Call \`mcp_get_server_info\` on \`studio_node\` for tool details.${
            adapterId === "agy-acp"
              ? " Prefer sequential `node_edit` calls (avoid `node_edit_batch` on this adapter)."
              : ""
          }`
        : nodeMcpMode === "disabled"
          ? "`studio_node` is disabled for this turn — you have no remote file/shell access to this node."
          : "`studio_node` is unavailable for this turn — you have no remote file/shell access to this node.";
  return [
    "[K STUDIO CONTEXT]",
    "You are running inside K Studio (Pure Hub control plane; remote machines connect via ssh-fleet tunnel).",
    `- Bound node: ${label}${plat} | scope: ${scope} | shell: ${shell}.`,
    "- Your local working directory on the Hub is an empty scratch dir: NEVER use native local tools (Bash, Read, Edit, Write, etc.) for user files, even in resumed conversations.",
    `- Remote access: ${accessNote}`,
  ].join("\n");
}

export function nodeWorkPromptBlock(
  nodeName: string,
  projectPath: string,
  platform?: string | null,
  adapterId?: AdapterId,
): string {
  const scopeDesc = projectPath
    ? `project directory "${projectPath}" on "${nodeName}" (paths passed to node_* tools and default node_exec / run_background_command cwd are relative to that project directory)`
    : `the root of "${nodeName}" (paths passed to node_* tools and default cwd are relative to the node root)`;
  const isWindows = /^win/i.test(platform?.trim() || "");
  return [
    `[REMOTE NODE WORKSPACE (studio_node MCP)]`,
    `You have MCP tools: node_list, node_tree, node_glob, node_grep, node_read, node_read_image, node_pull_attachment, node_git_status, node_git_diff, node_git_log, node_edit, node_edit_batch, node_write, node_push_attachment, node_mkdir, node_delete, node_exec.`,
    `- Working scope: ${scopeDesc}.`,
    `- Use node_tree / node_glob / node_grep / node_list / node_read / node_git_status / node_git_diff / node_git_log instead of shell commands for reading, searching, and inspecting git state (all read-only git tools work in plan mode too).`,
    `- Tool efficiency: batch independent node_read / node_grep / node_glob / node_list calls in parallel in one step instead of calling them one by one.`,
    adapterId === "agy-acp"
      ? `- Editing efficiency: prefer sequential \`node_edit\` calls (pass \`expectedHash\` when available); avoid \`node_edit_batch\` because nested \`edits[]\` objects can fail serialization on this adapter.`
      : `- Editing efficiency: use \`node_edit\` for one replacement and \`node_edit_batch\` for multiple changes in one file (1–50 sequential {oldString,newString} objects in edits[]); pass \`expectedHash\` when available.`,
    `- Images & screenshots: use \`node_read_image\` to read PNG/JPEG/WebP/GIF images on the node and embed its returned \`markdown\` (\`![caption](/api/sessions/.../attachments/...)\`) verbatim in your reply so images render inline in chat.`,
    `- Chat attachments → node: use \`node_push_attachment\` to push files/images uploaded in chat (up to 10 MB) from the hub to the remote node (e.g. \`/tmp/studio-attachments/<name>\` on Linux/macOS or a relative/drive path on Windows; call with \`list: true\` to see all session attachments).`,
    `- Node → chat attachments: use \`node_pull_attachment\` to transfer any file (HTML, PDF, XLSX, ZIP, CSV, logs, etc., up to 10 MB) from the remote node into session attachments and embed its returned \`markdown\` link (\`[name](/api/sessions/.../attachments/...)\`) verbatim in your reply so the user can download it directly in chat.`,
    `- ALL file browsing/reading/editing goes through studio_node (node_*), and ALL shell work goes through studio_node (node_exec) or studio_tasks (run_background_command/manage_task/schedule), which execute on this remote node.`,
    isWindows
      ? `- node_exec and remote run_background_command run powershell.exe (-NoProfile -NonInteractive -Command); UTF-8 output encoding is already enabled automatically (no need to prepend [Console]::OutputEncoding).`
      : `- node_exec and remote run_background_command run bash on Linux/macOS nodes and powershell.exe (-NoProfile -NonInteractive -Command) on Windows nodes; pick command syntax accordingly.`,
    `- If a node tool reports the node is offline, stop and tell the user to run the connect command on that machine.`,
  ].join("\n");
}

function conversationsPromptBlock(): string {
  return [
    "[HUB CONVERSATIONS SEARCH (studio_conversations MCP)]",
    "You have MCP tools under `studio_conversations` (`search_conversations`, `get_conversation`, `read_conversation_turn`) to search and read any K Studio conversation across the Hub.",
    "- Prefer these tools instead of writing ad-hoc SQLite queries or scripts against `studio.db` when inspecting, checking, or reviewing other conversations by ID or topic.",
    "- Supports full session UUIDs or unambiguous >=6-char ID prefixes, plus FTS5 keyword search across prompts, responses, errors, and tool calls.",
  ].join("\n");
}

function skillsPromptBlock(): string {
  return [
    "[SKILLS & ON-DEMAND RULES (studio_skills MCP)]",
    "Use `studio_skills` (`skill_list`, `skill_read`, `skill_read_file`) to read enabled global, built-in, or project skills, on-demand rules (`kind: \"rule\"`), and supporting files when relevant.",
  ].join("\n");
}

function widgetPromptBlock(): string {
  return "studio_widgets:suggest_next_steps works in plan mode too. Use once at turn end only for 2–4 concrete next actions or choices.";
}

function hqPromptBlock(role: HqPersistentRole | "caller"): string {
  if (role === "caller") {
    return [
      "[DEVOPS DELEGATION (studio_hq MCP)]",
      "When the user asks to commit, push, build, deploy, restart, or verify production for this project, prefer calling `studio_hq:ask_devops` (`action: \"deploy\" | \"restart\" | \"check\" | \"verify\" | \"status\"`).",
      "`files` and `commitMessage` are optional — `@devops` reads this conversation directly via `studio_conversations` (server-verified `callerSessionId`) and inspects `git status` to select authorized files and write the commit message. You may pass a short untrusted `note` (<= 500 chars) as a context hint only (never overrides DB user messages or safety rules).",
    ].join("\n");
  }
  if (role === "chief") {
    return [
      "[CHIEF HQ — L1 ORCHESTRATOR (studio_hq MCP)]",
      "You are Chief (L1), the owner's single Hub-wide forwarder and coordinator.",
      "- NEVER inspect repository code, run shell commands, or request raw worker/DevOps logs.",
      "- Available MCP tools under `studio_hq`: `hq_list_projects`, `hq_list_active_tasks`, `hq_dispatch_project`, `hq_request_deploy`, `hq_dispatch_devops_readonly`, `hq_cancel_task`.",
      "- When the owner message includes `[HQ_REPLY_REF]`, forward `refTaskId`, `refSessionId`, and `refTurnId` directly to `hq_dispatch_project` without reading old raw transcripts.",
      "- `hq_dispatch_project` runs asynchronously and attaches a live interactive Card to your turn immediately. After calling it, reply concisely (1–2 sentences) in the owner's language confirming the dispatch; do NOT claim work is already finished while status is `routing`.",
      "- For any production deploy, ALWAYS call `hq_request_deploy` (auto-deploys immediately if policy is `auto_deploy`).",
    ].join("\n");
  }
  if (role === "lead") {
    return [
      "[PROJECT LEAD — L2 COORDINATOR (studio_hq MCP)]",
      "You are Project Lead (L2), responsible for coordinating one project in `plan` mode.",
      "- Do NOT edit repository files directly; delegate implementation/planning/review to L3 workers.",
      "- Use `hq_get_project_board` (or the provided board JSON) to inspect open worker sessions, active tasks, write locks, and last deployed SHA.",
      "- Delegate via `hq_assign_worker` (`mode: \"new\" | \"reuse\"`, `role: \"planner\" | \"coder\" | \"reviewer\"`). When `refSessionId` is provided for a follow-up, prefer `mode: \"reuse\"` with that `sessionId` so the worker keeps context.",
      "- `hq_assign_worker` returns ONLY a compact `HqTaskReceipt` (never raw worker output).",
      "- ONLY call `hq_report_to_chief` when the prompt explicitly provides a Chief HQ `taskId` (e.g. `[HQ PROJECT TASK — taskId=...]`) — finish those dispatched tasks with a crisp headline (<=180 chars), `metricsLine`, accurate `needsDeploy`, `deployScope`, and `filesChanged`. When the owner chats with you directly (standalone turn without a Chief `taskId`), skip `hq_report_to_chief` and reply directly and concisely to the owner.",
    ].join("\n");
  }
  return [
    "[DEVOPS SPECIALIST — L2-Ops (studio_hq + studio_conversations MCP)]",
    "You are `@devops` (L2-Ops), the persistent node-wide deployment and verification specialist serving ALL projects on this node.",
    "- Your workspace root is the node `fs_root`: always pass `cwd: \"<project.path>\"` on `node_exec` / git tools and `projectId` on `hq_*` tools.",
    "- CALLER VERIFICATION (mandatory before any commit/push/deploy): check `[TRUSTED CALLER VERIFICATION]` user messages and call `studio_conversations:get_conversation` / `read_conversation_turn` on `callerSessionId` whenever you need more context on what changed or whether the user actually authorized deploy. Fail closed (`ok: false`) if unauthorized or mismatched.",
    "- If a project has no saved runbook, explore deploy instructions minimally once, save them with `hq_update_runbook`, then execute so future runs never re-explore (even after auto-compact/rollover).",
    "- For `check` / `verify` in `plan` mode (read-only), call `hq_run_verify({ projectId })` and `hq_check_deploy_safety({ projectId })` directly.",
    "- Before restarting `token-studio`, ALWAYS check `hq_check_deploy_safety`. For `token-studio` server restarts, NEVER run raw `systemctl --user restart token-studio` directly — call `hq_schedule_restart` so Hub drains active turns to 0 and restarts cleanly with auto-verify.",
    "- Call `hq_mark_pending_restart` before any non-self-restart service restart. ONLY call `hq_report_deploy` when the prompt explicitly provides an `hqTaskId`; skip it for standalone or `ask_devops` runs.",
    "- Return a concise Vietnamese summary plus a ```json summary block.",
  ].join("\n");
}

function todoPromptBlock(): string {
  return [
    "[SESSION TODO CHECKLIST (studio_todo MCP)]",
    "You have MCP tools under `studio_todo` (`todo_list`, `todo_write`) backed by Hub SQLite for THIS session (survives turns, queues, compaction, provider switches, and works in `plan` mode).",
    "- Use `todo_write` (`mode=\"merge\"` default or `\"replace\"`) to track multi-request or multi-step work so nothing gets forgotten. Open items are auto-injected on subsequent turns.",
  ].join("\n");
}

export function resolveEffectiveSystemPrompt(params: {
  globalSystemPrompt?: string | null;
  nodeOverride?: { systemPrompt?: string | null; appendToGlobalPrompt?: boolean } | null;
  project?: { systemPrompt?: string | null; appendToGlobalPrompt?: boolean } | null;
}): string {
  const globalPrompt = (params.globalSystemPrompt ?? "").trim();
  const nodePrompt = (params.nodeOverride?.systemPrompt ?? "").trim();
  const projectPrompt = (params.project?.systemPrompt ?? "").trim();
  // Three-layer inheritance global > node > project. Each layer appends by
  // default; appendToGlobalPrompt=false replaces everything inherited above it.
  const nodeBase =
    params.nodeOverride?.appendToGlobalPrompt === false
      ? nodePrompt
      : [globalPrompt, nodePrompt].filter(Boolean).join("\n\n");
  return params.project?.appendToGlobalPrompt === false
    ? projectPrompt
    : [nodeBase, projectPrompt].filter(Boolean).join("\n\n");
}

export function formatActiveTodosTurnBlock(
  items: SessionTodoItem[],
  opts?: { mode?: "eager" | "lazy" | "muse" | "readonly" },
): string {
  const openItems = items.filter(
    (it) => it.status === "pending" || it.status === "in_progress" || it.status === "blocked",
  );
  if (openItems.length === 0) return "";

  const doneCount = items.filter((it) => it.status === "done").length;
  const cancelledCount = items.filter((it) => it.status === "cancelled").length;
  const statusIcon = (status: SessionTodoItem["status"]): string => {
    if (status === "done") return "[x]";
    if (status === "in_progress") return "[~]";
    if (status === "blocked") return "[!]";
    if (status === "cancelled") return "[-]";
    return "[ ]";
  };

  let visible = items;
  let omittedCompletedCount = 0;
  if (items.length > 25) {
    const completedItems = items
      .filter((it) => it.status === "done" || it.status === "cancelled")
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const keepCompletedIds = new Set(completedItems.slice(0, 5).map((it) => it.id));
    omittedCompletedCount = Math.max(0, completedItems.length - keepCompletedIds.size);
    visible = items.filter(
      (it) =>
        it.status === "pending" ||
        it.status === "in_progress" ||
        it.status === "blocked" ||
        keepCompletedIds.has(it.id),
    );
  }

  const lines: string[] = [
    `[ACTIVE TODO CHECKLIST (${doneCount}/${items.length} done, ${openItems.length} open${cancelledCount > 0 ? `, ${cancelledCount} cancelled` : ""})]`,
  ];
  for (const it of visible) {
    const notePart = it.note ? ` — ${it.note}` : "";
    lines.push(`- ${statusIcon(it.status)} ${it.id}: ${it.content} (${it.status})${notePart}`);
  }
  if (omittedCompletedCount > 0) {
    lines.push(`(+${omittedCompletedCount} earlier completed items omitted)`);
  }

  const mode = opts?.mode ?? "eager";
  if (mode === "eager") {
    lines.push(
      "Update via `studio_todo:todo_write` (`mode=\"merge\"` to update statuses/notes or append new requests without dropping open items).",
    );
  } else if (mode === "lazy") {
    lines.push(
      "Update via `studio_mcp:mcp_call_tool` (`server=\"studio_todo\"`, `tool=\"todo_write\"`, `arguments={mode:\"merge\",items:[...]}`) without dropping open items.",
    );
  } else if (mode === "muse") {
    lines.push(
      'Update via `todo_write` on connector `k-studio` (`mode="merge"`, with `leaseToken`) without dropping open items.',
    );
  } else {
    lines.push("Tracked by the user in this session (studio_todo MCP is unavailable/disabled for this turn).");
  }
  return lines.join("\n");
}

function subagentPromptBlock(session: SessionSummary): string {
  if (session.sessionType === "sub") {
    return [
      "[HUB SUBAGENT CONTEXT (studio_subagent MCP)]",
      `You are a K Studio subagent session (role: ${session.subagentRole || "subagent"}, subagentId: ${session.id}) spawned by parent session ${session.parentSessionId || "(unknown)"}.`,
      "- You work directly with the project/node/tools configured for this turn.",
      "- In read-only `plan` mode, you can inspect uncommitted changes directly via `studio_node:node_git_status`, `node_git_diff`, and `node_git_log` without asking the parent to paste diffs.",
      "- When you finish your turn, your summary/result is automatically delivered to the parent session.",
      "- Only use `studio_subagent:message_parent` with `kind=\"blocked\"` if you are genuinely blocked and must wake the parent immediately; use `kind=\"info\"` (default) for non-blocking progress updates that can wait until turn end.",
      "- You cannot spawn nested subagents from a subagent session.",
    ].join("\n");
  }
  return [
    "[HUB SUBAGENTS (studio_subagent MCP)]",
    "You have MCP tools under `studio_subagent` (`list_subagent_models`, `spawn_subagent`, `send_to_subagent`, `list_subagents`, `read_subagent`, `wait_subagent`, `stop_subagent`, `close_subagent`) to orchestrate K Studio subagent sessions.",
    "- Call `studio_subagent:list_subagent_models` when you need live/available provider IDs, accounts, model IDs, or supported thinkingLevels.",
    "- Read-only subagents (`permissionMode: \"plan\"`) already have `node_git_status`, `node_git_diff`, and `node_git_log` on `studio_node`, so you don't need to paste raw git diffs into their prompt.",
    "- `read_subagent` defaults `includePrompt: false` (returning `promptPreview`, `promptTotalChars`, and full `text`) to avoid oversized tool payloads; pass `includePrompt: true` only when needed. Call `close_subagent` once finished to archive completed subagents.",
    "- Each subagent runs as its own K Studio sub-session (`session_type='sub'`) observable live in the Subagents split tab.",
    "- Prefer letting a subagent run asynchronously and finishing your turn (or doing independent work) instead of calling `wait_subagent`, unless you truly must block. Never use `wait_subagent` while blocking on a single-slot provider pool shared with the child subagent.",
  ].join("\n");
}

const DEFAULT_UNTITLED = new Set([
  "New Chat",
  "New Conversation",
  "New Project Chat",
  "Untitled Chat",
]);

const COMPACT_FLASH_PREFERENCE = ["deepseek-v4.1-flash", "qwen3.8-flash", "qwen3.6-flash"];

export class SessionCompactionError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "SessionCompactionError";
    this.status = status;
  }
}

export class SessionQueueError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "SessionQueueError";
    this.status = status;
  }
}

export class SessionRevertError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "SessionRevertError";
    this.status = status;
  }
}

export class SessionRunError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(message: string, code: string, status = 400) {
    super(message);
    this.name = "SessionRunError";
    this.code = code;
    this.status = status;
  }
}

const CLIENT_TURN_TTL_MS = 10 * 60_000;
const CLIENT_TURN_MAX_ENTRIES = 2_000;

function formatArchiveMarkdown(session: SessionDetail): string {
  const lines: string[] = [
    `# Session Archive: ${session.title}`,
    `- Session ID: \`${session.id}\``,
    `- Kind: ${session.kind}`,
    `- Model: ${session.model}`,
    `- WorkDir: \`${session.workDir}\``,
    `- Archived At: ${new Date().toISOString()}`,
    `- Total Turns: ${session.turns.length}`,
    "",
  ];

  for (const t of session.turns) {
    lines.push(`## Turn #${t.seq} (${t.status}) — ${new Date(t.startedAt).toISOString()}`);
    lines.push(`**Model:** ${t.model} (${t.adapterId})`);
    lines.push("");
    lines.push("### User");
    lines.push(t.prompt);
    lines.push("");

    if (t.tools.length > 0) {
      lines.push("### Tools");
      for (const tool of t.tools) {
        const inputStr =
          typeof tool.input === "string"
            ? tool.input
            : JSON.stringify(tool.input ?? {});
        const shortIn = inputStr.length > 500 ? `${inputStr.slice(0, 500)}…` : inputStr;
        lines.push(`- \`${tool.name}\`${tool.isError ? " [ERROR]" : ""}: ${shortIn}`);
      }
      lines.push("");
    }

    if (t.text.trim()) {
      lines.push("### Assistant");
      lines.push(t.text);
      lines.push("");
    }
    if (t.error) {
      lines.push("### Error");
      lines.push(t.error);
      lines.push("");
    }
    lines.push("---");
    lines.push("");
  }

  return lines.join("\n");
}

const IMPORTANT_TOOL_RE =
  /(?:edit|write|delete|exec|bash|command|run_background|schedule|mkdir|apply_patch|patch)/i;
const HISTORY_MCP_TOOL_RE = /(?:^|:)conversation_(?:search|read_turn)$/i;

function truncateHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const headChars = Math.max(200, Math.floor(maxChars * 0.4));
  const tailChars = Math.max(200, maxChars - headChars);
  const omitted = text.length - headChars - tailChars;
  if (omitted <= 64) return text;
  return `${text.slice(0, headChars)}\n...[middle ${omitted} chars omitted — use conversation_read_turn(seq) for full text]...\n${text.slice(-tailChars)}`;
}

function compactSingleLine(raw: string, maxLen: number): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen)}…` : flat;
}

function summarizeTurnTools(
  tools: StoredToolTrace[],
  isRecent: boolean,
  redactContext?: RedactContext,
): string {
  // Exclude self-referential history retrieval tool calls so repeated switches don't echo old lookups.
  const filteredTools = tools.filter((tl) => !HISTORY_MCP_TOOL_RE.test(tl.name));
  if (filteredTools.length === 0) return "";
  const cap = isRecent ? 24 : 14;
  const selectedIndices = new Set<number>();
  if (filteredTools.length <= cap) {
    for (let i = 0; i < filteredTools.length; i += 1) selectedIndices.add(i);
  } else {
    // Always prioritize errors and mutating/shell tools (preferring recent ones),
    // then fill remaining slots with head + tail coverage so late verification steps are never lost.
    const important: number[] = [];
    for (let i = 0; i < filteredTools.length; i += 1) {
      const tl = filteredTools[i]!;
      if (tl.isError || IMPORTANT_TOOL_RE.test(tl.name)) {
        important.push(i);
      }
    }
    const maxImportant = Math.max(4, Math.floor(cap * 0.65));
    const importantSlice =
      important.length > maxImportant ? important.slice(-maxImportant) : important;
    for (const idx of importantSlice) selectedIndices.add(idx);

    const headTarget = Math.min(4, Math.floor((cap - selectedIndices.size) / 2));
    for (let i = 0; i < filteredTools.length && selectedIndices.size < cap && i < headTarget; i += 1) {
      selectedIndices.add(i);
    }
    for (let i = filteredTools.length - 1; i >= 0 && selectedIndices.size < cap; i -= 1) {
      selectedIndices.add(i);
    }
  }

  const ordered = [...selectedIndices].sort((a, b) => a - b);
  const rendered = ordered.map((idx) => {
    const tl = filteredTools[idx]!;
    const rawIn = redactString(
      typeof tl.input === "string" ? tl.input : JSON.stringify(tl.input ?? {}),
      redactContext,
    );
    const inSnippet = compactSingleLine(rawIn, 120);
    const includeOutput =
      Boolean(tl.output?.trim()) &&
      (tl.isError || (isRecent && IMPORTANT_TOOL_RE.test(tl.name)));
    const outSnippet = includeOutput
      ? ` -> ${compactSingleLine(redactString(tl.output!, redactContext), tl.isError ? 160 : 90)}`
      : "";
    return `${tl.name}${tl.isError ? "(err)" : ""}(${inSnippet})${outSnippet}`;
  });
  const omittedCount = filteredTools.length - ordered.length;
  const suffix = omittedCount > 0 ? ` [...+${omittedCount} more tool calls]` : "";
  return `Tools (${filteredTools.length}): ${rendered.join("; ")}${suffix}`;
}

function handoverBudgetForModel(model: string): number {
  const ctxWindow = getModelContextWindow(model);
  if (!ctxWindow || ctxWindow <= 0) return 100_000;
  // ~0.25 chars per context token (~6-7% of model window) clamped to [48k, 140k] chars.
  return Math.min(140_000, Math.max(48_000, Math.round(ctxWindow * 0.25)));
}

function buildCompactInputTranscript(
  session: SessionDetail,
  opts?: { maxChars?: number; redactContext?: RedactContext },
): string {
  const MAX_CHARS = opts?.maxChars ?? 100_000;
  const rctx = opts?.redactContext;
  const parts: string[] = [];

  if (session.compactedSummary?.trim()) {
    parts.push(`[PREVIOUS COMPACTED SUMMARY]\n${redactString(session.compactedSummary.trim(), rctx)}`);
  }

  const turns = session.turns;
  const recentStart = Math.max(0, turns.length - 3);
  for (let i = 0; i < turns.length; i += 1) {
    const t = turns[i]!;
    const isRecent = i >= recentStart;
    const promptCap = isRecent ? 6000 : 1800;
    const textCap = isRecent ? 10_000 : 2800;
    // Redact secrets BEFORE truncating so partial tokens are never leaked across providers.
    const promptPart = truncateHeadTail(redactString(t.prompt, rctx), promptCap);
    const textPart = truncateHeadTail(redactString(t.text, rctx), textCap);
    const attachmentsLine =
      t.attachedContext && t.attachedContext.length > 0
        ? `ATTACHMENTS: ${t.attachedContext
            .map((a) => {
              const label = redactString(a.name || a.path, rctx);
              return a.mimeType ? `${label} (${redactString(a.mimeType, rctx)})` : label;
            })
            .join(", ")}`
        : "";
    const toolSummary = summarizeTurnTools(t.tools, isRecent, rctx);

    const block = [
      `=== Turn #${t.seq} [${t.adapterId} / ${t.model} | ${t.status}] ===`,
      `USER: ${promptPart}`,
      attachmentsLine,
      toolSummary,
      textPart ? `ASSISTANT: ${textPart}` : "",
      t.error ? `ERROR: ${redactString(t.error, rctx)}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    parts.push(block);
  }

  const joined = redactString(parts.join("\n\n"), rctx);
  if (joined.length <= MAX_CHARS) return joined;
  const headBudget = Math.floor(MAX_CHARS * 0.25);
  const tailBudget = Math.max(10_000, MAX_CHARS - headBudget - 120);
  return `${joined.slice(0, headBudget)}\n\n...[middle turns truncated due to length — use conversation_search / conversation_read_turn(seq) for exact earlier details]...\n\n${joined.slice(-tailBudget)}`;
}

function canAutoUpdateSessionTitle(session: SessionSummary): boolean {
  if (session.sessionType === "sub" || session.archived || session.titleLocked) return false;
  const trimmed = session.title.trim();
  if (!trimmed || DEFAULT_UNTITLED.has(trimmed) || trimmed.startsWith("Session ")) {
    return true;
  }
  return session.turnCount <= 1;
}

function pickCompactModel(
  preferredModel: string | undefined,
  availableModels: string[] | undefined,
  sessionModel: string,
): string {
  const trimmedPref = preferredModel?.trim();
  if (trimmedPref) return trimmedPref;

  if (availableModels && availableModels.length > 0) {
    const availSet = new Set(availableModels);
    for (const candidate of COMPACT_FLASH_PREFERENCE) {
      if (availSet.has(candidate)) return candidate;
    }
    return sessionModel;
  }

  return COMPACT_FLASH_PREFERENCE[0]!;
}

interface ActiveTurnRuntime {
  sessionId: string;
  parentSessionId?: string | null;
  turnId: string;
  seq: number;
  workDir: string;
  permissionMode: PermissionMode;
  adapterId?: AdapterId;
  accountId?: string | null;
  status: "queued" | "running";
  abortController: AbortController;
  mcpAbortController: AbortController;
  toolGate: TurnToolGate;
  pendingSendNow?: {
    messageId: string;
    requestedAt: number;
    phase: "draining" | "aborting";
  };
  startedAt: number;
  eventSeq: number;
  thinking: string;
  text: string;
  tools: StoredToolTrace[];
  blocks: StoredTurnBlock[];
  permissions: StoredPermissionEvent[];
  statusNote?: string;
  usage?: UsageMetrics;
  error?: string;
  dirty: boolean;
  flushTimer: NodeJS.Timeout | null;
  donePromise: Promise<void>;
  firstThinkingDeltaAt?: number;
  firstTextDeltaAt?: number;
  thinkingDeltaCount: number;
  textDeltaCount: number;
  maxTextDeltaChars: number;
  lastTextDeltaAt?: number;
  maxTextDeltaGapMs: number;
}

interface QueuedTurnPrefs {
  adapterId: AdapterId;
  accountId: string | undefined;
  model: string;
  thinkingLevel: string | undefined;
  permissionMode: PermissionMode;
}

export class AgentSessionManager {
  private readonly activeTurns = new Map<string, ActiveTurnRuntime>();
  private readonly autonomousTurns = new Map<string, ActiveTurnRuntime>();
  private readonly clientTurnMap = new Map<
    string,
    { turnId: string; seq: number; status: "queued" | "running"; createdAt: number }
  >();
  private readonly compactingSessions = new Set<string>();
  private readonly titlingSessions = new Set<string>();
  private readonly codexTitleQueues = new Map<string, Promise<void>>();
  private readonly claudeTitleQueues = new Map<string, Promise<void>>();
  private readonly openAiCompatTitleQueues = new Map<string, Promise<void>>();
  private readonly queueDrainTimers = new Map<string, NodeJS.Timeout>();
  private readonly deletingSessions = new Set<string>();
  private readonly museThreadContextCache = new Map<
    string,
    {
      accountId: string;
      threadId: string;
      mandatoryRulesFp?: string;
      workspaceContextFp?: string;
      systemPromptFp?: string;
      modeInstructionFp?: string;
      mcpFp?: string;
      partialMandatoryRules: boolean;
      needsFullResync: boolean;
    }
  >();
  private readonly subscribers = new Set<(event: StudioEvent) => void>();
  private readonly registry: AdapterRegistry;
  private readonly repo: StudioRepository;
  private readonly obs?: SessionObservability;
  private readonly getAvailableModels?: (apiKey: string) => Promise<string[] | undefined>;
  private readonly getRuntimeDefaults?: () => { apiKey: string; globalSystemPrompt?: string };
  /** Sessions whose queue auto-drain is paused after a manual Stop. */
  private readonly queuePaused = new Set<string>();
  private readonly deferredQueueDrainSessions = new Set<string>();
  private drainingForRestart = false;
  private onActiveTurnCountChange: ((count: number) => void) | null = null;
  private shuttingDown = false;
  private taskServices?: SessionTaskServices;

  constructor(
    registry: AdapterRegistry,
    repo: StudioRepository,
    obs?: SessionObservability,
    getAvailableModels?: (apiKey: string) => Promise<string[] | undefined>,
    getRuntimeDefaults?: () => { apiKey: string; globalSystemPrompt?: string },
  ) {
    this.registry = registry;
    this.repo = repo;
    this.obs = obs;
    this.getAvailableModels = getAvailableModels;
    this.getRuntimeDefaults = getRuntimeDefaults;

    if (this.registry.concurrency) {
      this.registry.concurrency.setOnChange((stats) => {
        this.broadcast({
          type: "concurrency_updated",
          active: stats.active,
          queued: stats.queued,
          max: stats.max,
          byProvider: stats.byProvider,
        });
      });
    } else {
      this.registry.semaphore.setOnChange((stats) => {
        this.broadcast({
          type: "concurrency_updated",
          active: stats.active,
          queued: stats.queued,
          max: stats.max,
        });
      });
    }
  }

  setTaskServices(services: SessionTaskServices): void {
    this.taskServices = services;
    services.agyManager?.setCallbacks({
      onRuntimeUpdated: (sessionId, runtime) => {
        this.broadcast({
          type: "agy_runtime_updated",
          sessionId,
          runtime,
        });
      },
      onSessionTitleUpdated: (sessionId, title) => {
        if (this.deletingSessions.has(sessionId)) return;
        const session = this.repo.getSession(sessionId);
        if (!session || !canAutoUpdateSessionTitle(session) || session.title === title) return;
        const now = Date.now();
        this.repo.updateSession(sessionId, { title });
        this.broadcast({
          type: "session_updated",
          sessionId,
          title,
          updatedAt: now,
          lastMessageAt: session.lastMessageAt,
        });
      },
      onAutonomousEvent: (sessionId, event) => {
        this.handleAgyAutonomousEvent(sessionId, event);
      },
      onAutonomousSettled: (sessionId) => {
        this.settleAgyAutonomousTurn(sessionId);
      },
      getPersistedArtifacts: (sessionId) => this.getPersistedAgyArtifacts(sessionId),
    });
  }

  private getPersistedAgyArtifacts(sessionId: string): AgyNativeArtifact[] {
    const session = this.repo.getSession(sessionId);
    if (!session || session.adapterId !== "agy-acp") return [];
    const turns = this.repo.listSessionTurnsForArtifacts(sessionId);
    if (turns.length === 0) return [];
    return extractArtifactsFromStoredTurns(turns, {
      externalSessionId: session.externalSessionId ?? undefined,
    });
  }

  resolvePermission(
    sessionId: string,
    requestId: string,
    optionId: string,
    allow: boolean,
  ): boolean {
    return this.taskServices?.agyManager?.resolvePermission(sessionId, requestId, optionId, allow) ?? false;
  }

  resolveElicitation(
    sessionId: string,
    requestId: string,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
  ): boolean {
    return (
      this.taskServices?.agyManager?.resolveElicitation(sessionId, requestId, action, content) ??
      false
    );
  }

  getAgyRuntimeState(sessionId: string): AgySessionRuntimeState | null {
    const live = this.taskServices?.agyManager?.getRuntimeState(sessionId) ?? null;
    const session = this.repo.getSession(sessionId);
    if (!session || session.adapterId !== "agy-acp") {
      return live;
    }
    const persistedArtifacts = this.getPersistedAgyArtifacts(sessionId);
    const mergedArtifacts = mergeAgyArtifacts(persistedArtifacts, live?.artifacts);
    if (live) {
      return {
        ...live,
        artifacts: mergedArtifacts,
      };
    }
    if (mergedArtifacts.length === 0) {
      return null;
    }
    return {
      sessionId: session.id,
      nodeId: session.nodeId ?? "",
      connected: false,
      externalSessionId: session.externalSessionId ?? undefined,
      configOptions: [],
      availableCommands: [],
      tasks: [],
      subagents: [],
      artifacts: mergedArtifacts,
      pendingElicitations: [],
      autonomousWakeupActive: false,
      updatedAt: mergedArtifacts[0]?.updatedAt ?? session.updatedAt,
    };
  }

  private handleAgyAutonomousEvent(sessionId: string, event: StudioEvent): void {
    if (this.shuttingDown || this.deletingSessions.has(sessionId)) return;
    if (this.activeTurns.has(sessionId)) return;

    let rt = this.autonomousTurns.get(sessionId);
    if (!rt) {
      const session = this.repo.getSession(sessionId);
      if (!session) return;
      const turnId = crypto.randomUUID();
      const startedAt = Date.now();
      const storedTurn = this.repo.createTurn({
        id: turnId,
        sessionId,
        trigger: "wakeup",
        prompt: "",
        adapterId: "agy-acp",
        model: session.model,
        thinkingLevel: session.thinkingLevel ?? null,
        permissionMode: session.permissionMode,
        status: "running",
        startedAt,
      });
      rt = {
        sessionId,
        turnId,
        seq: storedTurn.seq,
        workDir: session.workDir,
        permissionMode: session.permissionMode,
        status: "running",
        abortController: new AbortController(),
        mcpAbortController: new AbortController(),
        toolGate: new TurnToolGate(),
        startedAt,
        eventSeq: 0,
        thinking: "",
        text: "",
        tools: [],
        blocks: [],
        permissions: [],
        dirty: false,
        flushTimer: null,
        parentSessionId: session.parentSessionId,
        donePromise: Promise.resolve(),
        thinkingDeltaCount: 0,
        textDeltaCount: 0,
        maxTextDeltaChars: 0,
        maxTextDeltaGapMs: 0,
      };
      this.autonomousTurns.set(sessionId, rt);
      rt.eventSeq += 1;
      this.broadcast({
        type: "turn_start",
        sessionId,
        turnId,
        trigger: "wakeup",
        seq: storedTurn.seq,
        prompt: "",
        adapterId: "agy-acp",
        model: session.model,
        permissionMode: session.permissionMode,
        status: "running",
        timestamp: startedAt,
        eventSeq: rt.eventSeq,
      });
    }

    rt.eventSeq += 1;
    const stamped = {
      ...event,
      ...("turnId" in event ? { turnId: rt.turnId } : {}),
      eventSeq: rt.eventSeq,
    } as StudioEvent;
    this.applyEventToRuntime(rt, stamped);
    this.broadcast(stamped);
  }

  private settleAgyAutonomousTurn(sessionId: string): void {
    const rt = this.autonomousTurns.get(sessionId);
    if (!rt) return;
    this.autonomousTurns.delete(sessionId);
    if (rt.flushTimer) {
      clearTimeout(rt.flushTimer);
      rt.flushTimer = null;
    }
    const finishedAt = Date.now();
    const durationMs = Math.max(0, finishedAt - rt.startedAt);
    rt.blocks = rt.blocks.map((b) =>
      b.type === "thinking" && b.finishedAt === undefined ? { ...b, finishedAt } : b,
    );
    const finalStatus: TurnStatus = rt.error ? "error" : "completed";
    if (!this.deletingSessions.has(sessionId)) {
      try {
        this.repo.finishTurn(rt.turnId, {
          thinking: rt.thinking,
          text: rt.text,
          tools: rt.tools,
          blocks: rt.blocks,
          permissions: rt.permissions,
          usage: rt.usage,
          error: rt.error,
          status: finalStatus,
          finishedAt,
          durationMs,
        });
      } catch {
        // ignore if session deleted concurrently
      }
      rt.eventSeq += 1;
      this.broadcast({
        type: "turn_done",
        sessionId,
        turnId: rt.turnId,
        status: finalStatus,
        durationMs,
        eventSeq: rt.eventSeq,
      });
    }
    this.notifyActiveTurnCountChanged();
  }

  private applyEventToRuntime(rt: ActiveTurnRuntime, stamped: StudioEvent): void {
    switch (stamped.type) {
      case "thinking_status":
        rt.blocks = applyThinkingStatus(rt.blocks, stamped);
        this.scheduleFlush(rt, false);
        break;
      case "thinking_delta": {
        const now = Date.now();
        const res = appendTurnBlockDelta(rt.blocks, "thinking", stamped.delta, stamped.blockId, now);
        rt.blocks = res.blocks;
        const sep =
          res.startedNewBlock &&
          rt.thinking.length > 0 &&
          !rt.thinking.endsWith("\n") &&
          !stamped.delta.startsWith("\n")
            ? "\n\n"
            : "";
        rt.thinking += sep + stamped.delta;
        this.scheduleFlush(rt, false);
        break;
      }
      case "turn_widget": {
        rt.blocks = upsertTurnWidgetBlock(rt.blocks, stamped.widget, Date.now());
        this.scheduleFlush(rt, true);
        break;
      }
      case "text_delta": {
        const now = Date.now();
        const res = appendTurnBlockDelta(rt.blocks, "text", stamped.delta, stamped.blockId, now);
        rt.blocks = res.blocks;
        const sep =
          res.startedNewBlock &&
          rt.text.length > 0 &&
          !rt.text.endsWith("\n") &&
          !stamped.delta.startsWith("\n")
            ? "\n\n"
            : "";
        rt.text += sep + stamped.delta;
        this.scheduleFlush(rt, false);
        break;
      }
      case "tool_call": {
        const now = Date.now();
        const existingTool = rt.tools.find((t) => t.id === stamped.toolCallId);
        if (existingTool) {
          existingTool.input = stamped.input;
        } else {
          rt.tools.push({
            id: stamped.toolCallId,
            name: stamped.toolName,
            input: stamped.input,
            startedAt: now,
          });
          rt.blocks = appendTurnToolBlock(rt.blocks, stamped.toolCallId, now);
        }
        this.scheduleFlush(rt, true);
        break;
      }
      case "tool_result": {
        const existing = rt.tools.find((t) => t.id === stamped.toolCallId);
        if (existing) {
          existing.output = stamped.output;
          existing.isError = stamped.isError;
          existing.finishedAt = Date.now();
        }
        this.scheduleFlush(rt, true);
        break;
      }
      case "permission_request":
        rt.permissions.push({
          requestId: stamped.requestId,
          toolName: stamped.toolName,
          summary: stamped.summary,
          decision: stamped.decision,
          options: stamped.options,
        });
        this.scheduleFlush(rt, true);
        break;
      case "permission_resolved": {
        const perm = rt.permissions.find((p) => p.requestId === stamped.requestId);
        if (perm) {
          perm.decision = stamped.decision;
          perm.resolvedOptionId = stamped.optionId;
          this.scheduleFlush(rt, true);
        }
        break;
      }
      case "usage":
        rt.usage = mergeUsageMetrics(rt.usage, stamped.usage);
        this.scheduleFlush(rt, true);
        break;
      case "error":
        rt.error = stamped.message;
        this.scheduleFlush(rt, true);
        break;
    }
  }

  broadcastEvent(event: StudioEvent): void {
    this.broadcast(event);
  }

  upsertTurnWidget(sessionId: string, turnId: string, widget: import("@studio/protocol").TurnWidget): boolean {
    const rt = this.activeTurns.get(sessionId);
    if (rt && rt.turnId === turnId) {
      rt.blocks = upsertTurnWidgetBlock(rt.blocks, widget, Date.now());
      this.scheduleFlush(rt, true);
      rt.eventSeq += 1;
      this.broadcast({
        type: "turn_widget",
        sessionId,
        turnId,
        widget,
        eventSeq: rt.eventSeq,
      });
      return true;
    }
    const updated = this.repo.upsertTurnWidget(sessionId, turnId, widget);
    if (!updated) return false;
    this.broadcast({ type: "turn_widget", sessionId, turnId, widget });
    return true;
  }

  isQueuePaused(sessionId: string): boolean {
    return this.queuePaused.has(sessionId);
  }

  clearQueuePaused(sessionId: string): void {
    this.queuePaused.delete(sessionId);
  }

  hasQueuedMessages(sessionId: string): boolean {
    return this.repo.listQueuedMessages(sessionId).length > 0;
  }

  getRuntimeDefaultsSafe(): { apiKey: string; globalSystemPrompt?: string } | undefined {
    return this.getRuntimeDefaults?.();
  }

  subscribe(listener: (event: StudioEvent) => void): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  private broadcast(event: StudioEvent): void {
    for (const listener of this.subscribers) {
      try {
        listener(event);
      } catch {
        // isolate failing socket subscriber
      }
    }
  }

  hasActiveTurns(): boolean {
    return this.activeTurns.size > 0;
  }

  isSessionActive(sessionId: string): boolean {
    return this.activeTurns.has(sessionId);
  }

  isSessionCompacting(sessionId: string): boolean {
    return this.compactingSessions.has(sessionId);
  }

  applyLateMuseTurnOutput(input: {
    accountId: string;
    studioSessionId: string;
    studioTurnId: string;
    threadId: string;
    museTurnId?: string | null;
    assistants: Array<{ id: string; text: string; fingerprint: string }>;
    mediaItems: Array<{ key: string; bytes: number; markdown: string; storedFilePath?: string }>;
  }): {
    ok: boolean;
    changed: boolean;
    acceptedMediaKeys?: string[];
    rejectedMediaKeys?: string[];
    retryable?: boolean;
  } {
    const allMediaKeys = input.mediaItems.map((m) => m.key);
    if (
      this.shuttingDown ||
      this.deletingSessions.has(input.studioSessionId) ||
      this.compactingSessions.has(input.studioSessionId)
    ) {
      return {
        ok: false,
        changed: false,
        acceptedMediaKeys: [],
        rejectedMediaKeys: allMediaKeys,
        retryable: false,
      };
    }
    const now = Date.now();
    const res = this.repo.appendLateMuseTurnContent({
      accountId: input.accountId,
      studioSessionId: input.studioSessionId,
      studioTurnId: input.studioTurnId,
      threadId: input.threadId,
      museTurnId: input.museTurnId ?? null,
      assistants: input.assistants,
      mediaItems: input.mediaItems.map((m) => ({
        key: m.key,
        bytes: m.bytes,
        markdown: m.markdown,
      })),
      updatedAt: now,
    });
    if (res.reason === "ownership_mismatch") {
      this.taskServices?.museService?.invalidateSettledTurnAnchors(input.accountId, {
        studioTurnId: input.studioTurnId,
      });
      return {
        ok: false,
        changed: false,
        acceptedMediaKeys: [],
        rejectedMediaKeys: res.rejectedMediaKeys,
        retryable: false,
      };
    }
    if (res.changed && res.turn) {
      this.broadcast({
        type: "turn_updated",
        sessionId: input.studioSessionId,
        turnId: input.studioTurnId,
        revision: res.revision,
        text: res.turn.text,
        blocks: res.turn.blocks ?? [],
        updatedAt: now,
      });
      this.broadcast({
        type: "session_updated",
        sessionId: input.studioSessionId,
        updatedAt: now,
        lastMessageAt: now,
      });
    }
    return {
      ok: true,
      changed: res.changed,
      acceptedMediaKeys: res.acceptedMediaKeys,
      rejectedMediaKeys: res.rejectedMediaKeys,
    };
  }

  listActiveSummaries(): ActiveSessionRuntimeSummary[] {
    const out: ActiveSessionRuntimeSummary[] = [];
    for (const rt of this.activeTurns.values()) {
      out.push({
        sessionId: rt.sessionId,
        turnId: rt.turnId,
        workDir: rt.workDir,
        permissionMode: rt.permissionMode,
        status: rt.status,
      });
    }
    return out;
  }

  getActiveTurnCount(): number {
    return this.activeTurns.size;
  }

  getTotalActiveTurnCount(): number {
    return this.activeTurns.size + this.autonomousTurns.size;
  }

  isDrainingForRestart(): boolean {
    return this.drainingForRestart;
  }

  setOnActiveTurnCountChange(cb: ((count: number) => void) | null): void {
    this.onActiveTurnCountChange = cb;
  }

  setDrainingForRestart(draining: boolean): void {
    this.drainingForRestart = draining;
    if (draining) {
      for (const timer of this.queueDrainTimers.values()) clearTimeout(timer);
      this.queueDrainTimers.clear();
      return;
    }
    if (this.shuttingDown) return;
    const deferred = [...this.deferredQueueDrainSessions];
    this.deferredQueueDrainSessions.clear();
    for (const sid of deferred) {
      this.scheduleQueueDrain(sid);
    }
  }

  private notifyActiveTurnCountChanged(): void {
    try {
      this.onActiveTurnCountChange?.(this.getTotalActiveTurnCount());
    } catch {
      // ignore observer error
    }
  }

  getActiveCountsByProjectId(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const rt of this.activeTurns.values()) {
      const session = this.repo.getSession(rt.sessionId);
      if (session?.projectId && session.sessionType !== "sub") {
        counts.set(session.projectId, (counts.get(session.projectId) ?? 0) + 1);
      }
    }
    return counts;
  }

  enrichSessionSummary(summary: SessionSummary): SessionSummary {
    const rt = this.activeTurns.get(summary.id) ?? this.autonomousTurns.get(summary.id);
    let runningSubagentCount = summary.runningSubagentCount;
    if (summary.sessionType !== "sub" && (summary.subagentCount ?? 0) > 0) {
      const liveIds = new Set<string>();
      for (const [id, activeRt] of this.activeTurns) {
        if (activeRt.parentSessionId === summary.id) liveIds.add(id);
      }
      for (const [id, autoRt] of this.autonomousTurns) {
        if (autoRt.parentSessionId === summary.id) liveIds.add(id);
      }
      runningSubagentCount = liveIds.size;
    }
    if (!rt && runningSubagentCount === summary.runningSubagentCount) return summary;
    return {
      ...summary,
      ...(rt ? { activeStatus: rt.status, activeTurnId: rt.turnId } : {}),
      ...(runningSubagentCount !== undefined ? { runningSubagentCount } : {}),
    };
  }

  getSessionWithLiveState(
    sessionId: string,
    options?: { turnLimit?: number },
  ): SessionDetail | null {
    const detail = this.repo.getSessionWithTurns(sessionId, options);
    if (!detail) return null;
    const enrichedSummary = this.enrichSessionSummary(detail);
    const rt = this.activeTurns.get(sessionId) ?? this.autonomousTurns.get(sessionId);
    if (!rt) {
      return enrichedSummary.runningSubagentCount !== detail.runningSubagentCount
        ? { ...detail, runningSubagentCount: enrichedSummary.runningSubagentCount }
        : detail;
    }

    const turns = detail.turns.map((t) =>
      t.id === rt.turnId
        ? {
            ...t,
            status: rt.status,
            thinking: rt.thinking,
            text: rt.text,
            tools: [...rt.tools],
            blocks: [...rt.blocks],
            permissions: [...rt.permissions],
            statusNote: rt.statusNote,
            usage: rt.usage,
            error: rt.error,
            liveEventSeq: rt.eventSeq,
          }
        : t,
    );

    return {
      ...detail,
      runningSubagentCount: enrichedSummary.runningSubagentCount,
      activeStatus: rt.status,
      activeTurnId: rt.turnId,
      ...(rt.pendingSendNow
        ? {
            pendingSendNow: {
              messageId: rt.pendingSendNow.messageId,
              requestedAt: rt.pendingSendNow.requestedAt,
              phase: rt.pendingSendNow.phase,
              waitingTools: rt.toolGate.getInFlightToolNames(),
            },
          }
        : {}),
      turns,
    };
  }

  abortTurn(sessionId: string): boolean {
    const rt = this.activeTurns.get(sessionId);
    if (!rt) return false;
    // Manual Stop: do not auto-start the next queued message behind the user's back.
    rt.toolGate.cancelDrain();
    if (rt.pendingSendNow) {
      rt.pendingSendNow = undefined;
      this.broadcast({
        type: "send_now_updated",
        sessionId,
        messageId: null,
        phase: null,
      });
    }
    this.queuePaused.add(sessionId);
    this.obs?.bus.info("agent", "turn.abort_requested", `Abort requested for turn ${rt.turnId}`, {
      sessionId,
      turnId: rt.turnId,
    });
    rt.mcpAbortController.abort();
    rt.abortController.abort();
    return true;
  }

  async abortAndWait(sessionId: string, timeoutMs = 3000): Promise<void> {
    const rt = this.activeTurns.get(sessionId);
    if (!rt) return;
    if (rt.flushTimer) {
      clearTimeout(rt.flushTimer);
      rt.flushTimer = null;
    }
    rt.toolGate.cancelDrain();
    if (rt.pendingSendNow) {
      rt.pendingSendNow = undefined;
      this.broadcast({
        type: "send_now_updated",
        sessionId,
        messageId: null,
        phase: null,
      });
    }
    rt.mcpAbortController.abort();
    rt.abortController.abort();
    await Promise.race([
      rt.donePromise,
      new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  // ---- Per-session message queue ----

  isSessionDeleting(sessionId: string): boolean {
    return this.deletingSessions.has(sessionId);
  }

  pauseQueue(sessionId: string): void {
    this.queuePaused.add(sessionId);
  }

  clearQueue(sessionId: string): void {
    const removed = this.repo.clearQueuedMessages(sessionId);
    if (removed > 0) {
      this.broadcastQueueUpdated(sessionId);
    }
  }

  private broadcastQueueUpdated(sessionId: string): void {
    this.broadcast({
      type: "queue_updated",
      sessionId,
      items: this.repo.listQueuedMessages(sessionId),
    });
  }

  private scheduleQueueDrain(sessionId: string): void {
    if (this.shuttingDown || this.deletingSessions.has(sessionId)) return;
    if (this.drainingForRestart) {
      this.deferredQueueDrainSessions.add(sessionId);
      return;
    }
    const prev = this.queueDrainTimers.get(sessionId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.queueDrainTimers.delete(sessionId);
      if (this.shuttingDown || this.deletingSessions.has(sessionId)) return;
      void this.maybeDrainQueue(sessionId).catch((err) => {
        if (this.shuttingDown || this.deletingSessions.has(sessionId)) return;
        this.obs?.bus.warn(
          "agent",
          "queue.drain_error",
          `Queue drain failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300),
          { sessionId },
        );
      });
    }, 0);
    timer.unref();
    this.queueDrainTimers.set(sessionId, timer);
  }

  hasActiveTurnForClaudeProfile(profileId: string): boolean {
    for (const rt of this.activeTurns.values()) {
      if (rt.adapterId === "claude-code" && (rt.accountId ?? "default") === profileId) {
        return true;
      }
    }
    return this.claudeTitleQueues.has(`claude-code:${profileId}`);
  }

  hasActiveTurnForOpenAiCompatProfile(profileId: string): boolean {
    for (const rt of this.activeTurns.values()) {
      if (rt.adapterId === "codex" && (rt.accountId ?? "default") === profileId) {
        return true;
      }
    }
    return this.openAiCompatTitleQueues.has(`codex:${profileId}`);
  }

  hasActiveTurnForMuseAccount(accountId: string): boolean {
    const museSvc = this.taskServices?.museService ?? getDefaultMuseService();
    const defaultId = museSvc?.getDefaultAccountId() ?? "default";
    const matchesAccount = (candidate: string | null | undefined): boolean =>
      (candidate && candidate.trim() ? candidate.trim() : defaultId) === accountId;
    for (const rt of this.activeTurns.values()) {
      if (rt.adapterId === "muse" && matchesAccount(rt.accountId)) {
        return true;
      }
    }
    for (const sessionId of this.compactingSessions) {
      const s = this.repo.getSession(sessionId);
      if (s && s.adapterId === "muse" && matchesAccount(s.accountId)) {
        return true;
      }
    }
    const queued = this.repo.listQueuedTargetsForAdapter("muse");
    for (const q of queued) {
      if (matchesAccount(q.accountId)) {
        return true;
      }
    }
    return false;
  }

  getActiveTurnSnapshot(sessionId: string): { adapterId: string; accountId?: string } | null {
    const rt = this.activeTurns.get(sessionId);
    if (!rt?.adapterId) return null;
    return {
      adapterId: rt.adapterId,
      ...(rt.accountId ? { accountId: rt.accountId } : {}),
    };
  }

  /**
   * Resolve the provider/model prefs a queued message should run with.
   * User-queued messages follow the session's CURRENT selection: the picker can be
   * switched while a turn is running, and that choice applies to the next turn
   * (including a queued one). Non-user triggers (wakeup/schedule/subagent) keep the
   * snapshot captured when they were enqueued.
   */
  private resolveQueuedTurnPrefs(
    session: SessionSummary,
    queued: QueuedMessage,
  ): QueuedTurnPrefs {
    if (!queued.trigger || queued.trigger === "user") {
      return {
        adapterId: session.adapterId,
        accountId: session.accountId ?? undefined,
        model: session.model,
        thinkingLevel: session.thinkingLevel ?? undefined,
        permissionMode: session.permissionMode,
      };
    }
    return {
      adapterId: queued.adapterId,
      accountId: queued.accountId ?? undefined,
      model: queued.model,
      thinkingLevel:
        queued.thinkingLevel !== undefined
          ? (queued.thinkingLevel ?? undefined)
          : engineFamily(queued.adapterId) === engineFamily(session.adapterId)
            ? (session.thinkingLevel ?? undefined)
            : undefined,
      permissionMode: queued.permissionMode,
    };
  }

  /** Validate provider/profile readiness for a queued turn (Send now). */
  private assertQueuedProviderReady(input: {
    adapterId: AdapterId;
    accountId?: string;
  }): void {
    const defaults = this.getRuntimeDefaults?.();
    if (input.adapterId === "codex" && this.taskServices?.openAiCompatService) {
      const openAiSvc = this.taskServices.openAiCompatService;
      if (input.accountId) {
        if (!openAiSvc.hasProfile(input.accountId) || !openAiSvc.isConfigured(input.accountId)) {
          throw new SessionQueueError(
            `OpenAI Compat profile "${input.accountId}" không tồn tại hoặc chưa cấu hình Base URL / API Key.`,
            400,
          );
        }
      } else if (!openAiSvc.isConfigured()) {
        throw new SessionQueueError(
          "OpenAI Compat chưa được cấu hình Base URL hoặc API Key. Mở Settings → Providers để cài đặt.",
          400,
        );
      }
    } else if (requiresTokenPlanKey(input.adapterId) && !defaults?.apiKey) {
      throw new SessionQueueError(
        "Missing OpenAI Compat API Key. Configure a profile in Settings → Providers first.",
        400,
      );
    }
    if (input.adapterId === "claude-code") {
      const claudeSvc = this.taskServices?.claudeCodeService;
      if (input.accountId) {
        if (!claudeSvc?.hasProfile(input.accountId) || !claudeSvc.isConfigured(input.accountId)) {
          throw new SessionQueueError(
            `Claude Code profile "${input.accountId}" không tồn tại hoặc chưa cấu hình Base URL / Auth Token.`,
            400,
          );
        }
      } else if (!claudeSvc?.isConfigured()) {
        throw new SessionQueueError(
          "Claude Code chưa được cấu hình Base URL hoặc Auth Token. Mở Settings → Runtime để cài đặt.",
          400,
        );
      }
    }
    if (input.adapterId === "muse") {
      const museSvc = this.taskServices?.museService ?? getDefaultMuseService();
      if (!museSvc) {
        throw new SessionQueueError(
          "Muse chưa được khởi tạo. Mở Settings → Providers → Muse để cài đặt.",
          400,
        );
      }
      let resolvedId: string | null = null;
      try {
        resolvedId = museSvc.resolveAccountIdStrict(input.accountId);
      } catch (err) {
        if (err instanceof MuseAccountNotFoundError) {
          throw new SessionQueueError(err.message, 404);
        }
        throw err;
      }
      if (!resolvedId || !museSvc.isConfigured(resolvedId)) {
        throw new SessionQueueError(
          resolvedId
            ? `Muse account "${resolvedId}" chưa cấu hình cookie. Mở Settings → Providers → Muse để cài đặt.`
            : "Muse chưa được cấu hình cookie. Mở Settings → Providers → Muse để cài đặt.",
          400,
        );
      }
    }
  }

  private async maybeDrainQueue(sessionId: string): Promise<void> {
    if (this.shuttingDown || this.deletingSessions.has(sessionId)) return;
    if (this.drainingForRestart) {
      this.deferredQueueDrainSessions.add(sessionId);
      return;
    }
    if (this.activeTurns.has(sessionId) || this.queuePaused.has(sessionId)) return;
    if (this.compactingSessions.has(sessionId)) return;
    const session = this.repo.getSession(sessionId);
    if (!session) return;
    if (session.subagentClosed) {
      this.clearQueue(sessionId);
      return;
    }
    // Leave messages queued (visible in UI) when the workdir is gone; runTurn would reject them.
    if (!session.isScratch && !fs.existsSync(session.workDir)) return;
    const defaults = this.getRuntimeDefaults?.();
    const peek = this.repo.listQueuedMessages(sessionId)[0];
    if (!peek) return;
    const peekPrefs = this.resolveQueuedTurnPrefs(session, peek);
    if (peekPrefs.adapterId === "codex" && this.taskServices?.openAiCompatService) {
      if (!peekPrefs.accountId && !this.taskServices.openAiCompatService.isConfigured()) {
        return;
      }
    } else if (requiresTokenPlanKey(peekPrefs.adapterId) && !defaults?.apiKey) {
      return;
    }
    if (
      peekPrefs.adapterId === "claude-code" &&
      !peekPrefs.accountId &&
      !this.taskServices?.claudeCodeService?.isConfigured()
    ) {
      return;
    }
    if (
      peekPrefs.adapterId === "muse" &&
      !peekPrefs.accountId &&
      !(this.taskServices?.museService ?? getDefaultMuseService())?.isConfigured()
    ) {
      return;
    }
    const next = this.repo.popNextQueuedMessage(sessionId);
    if (!next) return;
    this.broadcastQueueUpdated(sessionId);
    const nextPrefs = this.resolveQueuedTurnPrefs(session, next);
    await this.runTurn(
      {
        sessionId,
        prompt: next.prompt,
        adapterId: nextPrefs.adapterId,
        accountId: nextPrefs.accountId,
        model: nextPrefs.model,
        thinkingLevel: nextPrefs.thinkingLevel,
        permissionMode: nextPrefs.permissionMode,
        trigger: next.trigger ?? "user",
        apiKey: defaults?.apiKey ?? "",
        globalSystemPrompt: defaults?.globalSystemPrompt,
        attachedContext: next.attachedContext,
      },
      { fromQueue: true },
    );
  }

  enqueueMessage(params: {
    sessionId: string;
    prompt: string;
    adapterId: AdapterId;
    accountId?: string | null;
    model: string;
    thinkingLevel?: string | null;
    permissionMode: PermissionMode;
    trigger?: TurnTrigger;
    attachedContext?: AttachedContext[];
  }): QueuedMessage {
    if (this.deletingSessions.has(params.sessionId)) {
      throw new SessionQueueError("Session is being deleted.", 409);
    }
    const session = this.repo.getSession(params.sessionId);
    if (!session) throw new SessionQueueError("Session not found.", 404);
    const sameFamily = engineFamily(params.adapterId) === engineFamily(session.adapterId);
    let snapshotAccountId =
      params.accountId !== undefined
        ? params.accountId
        : sameFamily
          ? (session.accountId ?? null)
          : null;
    if (params.adapterId === "muse" && params.trigger && params.trigger !== "user") {
      const museSvc = this.taskServices?.museService ?? getDefaultMuseService();
      if (museSvc) {
        snapshotAccountId = museSvc.resolveAccountIdStrict(snapshotAccountId ?? undefined);
      }
    }
    const snapshotThinking =
      params.thinkingLevel !== undefined
        ? params.thinkingLevel
        : sameFamily
          ? (session.thinkingLevel ?? null)
          : null;
    const item = this.repo.insertQueuedMessage({
      id: crypto.randomUUID(),
      sessionId: params.sessionId,
      trigger: params.trigger,
      prompt: params.prompt,
      attachedContext: params.attachedContext,
      adapterId: params.adapterId,
      accountId: snapshotAccountId,
      model: params.model,
      thinkingLevel: snapshotThinking,
      permissionMode: params.permissionMode,
      createdAt: Date.now(),
    });
    this.broadcastQueueUpdated(params.sessionId);
    // Covers the race where the active turn finished before this enqueue landed.
    this.scheduleQueueDrain(params.sessionId);
    return item;
  }

  removeQueuedMessage(sessionId: string, messageId: string): boolean {
    const msg = this.repo.getQueuedMessage(messageId);
    if (!msg || msg.sessionId !== sessionId) return false;
    const rt = this.activeTurns.get(sessionId);
    if (rt?.pendingSendNow?.messageId === messageId) {
      rt.toolGate.cancelDrain();
      rt.pendingSendNow = undefined;
      this.broadcast({
        type: "send_now_updated",
        sessionId,
        messageId: null,
        phase: null,
      });
    }
    const deleted = this.repo.deleteQueuedMessage(messageId);
    if (deleted) this.broadcastQueueUpdated(sessionId);
    return deleted;
  }

  /**
   * Send a queued message immediately: gracefully drains any in-flight tool call
   * on the active turn (unless `force: true`), aborts the active turn cleanly,
   * then runs the target queued message next.
   */
  async sendQueuedNow(
    sessionId: string,
    messageId: string,
    opts?: { force?: boolean; drainTimeoutMs?: number },
  ): Promise<{
    ok: boolean;
    state: "sent" | "draining" | "aborting";
    abortedActive: boolean;
    waitingTools: string[];
  }> {
    if (this.deletingSessions.has(sessionId)) {
      throw new SessionQueueError("Session is being deleted.", 409);
    }
    const session = this.repo.getSession(sessionId);
    if (!session) throw new SessionQueueError("Session not found.", 404);
    const msg = this.repo.getQueuedMessage(messageId);
    if (!msg || msg.sessionId !== sessionId) {
      throw new SessionQueueError("Queued message not found.", 404);
    }
    if (this.compactingSessions.has(sessionId)) {
      throw new SessionQueueError("Session đang compact context — chờ xong rồi gửi ngay.", 409);
    }
    const requestedPrefs = this.resolveQueuedTurnPrefs(session, msg);
    this.assertQueuedProviderReady(requestedPrefs);

    const activeRt = this.activeTurns.get(sessionId);
    if (activeRt) {
      const requestedAt = Date.now();
      if (opts?.force) {
        activeRt.toolGate.cancelDrain();
        activeRt.pendingSendNow = { messageId, requestedAt, phase: "aborting" };
        this.broadcast({
          type: "send_now_updated",
          sessionId,
          messageId,
          phase: "aborting",
          waitingTools: [],
        });
        activeRt.mcpAbortController.abort();
        activeRt.abortController.abort();
        return { ok: true, state: "aborting", abortedActive: true, waitingTools: [] };
      }

      if (activeRt.pendingSendNow?.phase === "aborting") {
        activeRt.pendingSendNow = { messageId, requestedAt, phase: "aborting" };
        this.broadcast({
          type: "send_now_updated",
          sessionId,
          messageId,
          phase: "aborting",
          waitingTools: [],
        });
        return { ok: true, state: "aborting", abortedActive: true, waitingTools: [] };
      }

      activeRt.pendingSendNow = { messageId, requestedAt, phase: "draining" };
      const drainRes = activeRt.toolGate.requestGracefulDrain({
        timeoutMs: opts?.drainTimeoutMs ?? 20_000,
        onReadyToAbort: () => {
          const current = this.activeTurns.get(sessionId);
          if (!current || current !== activeRt || !current.pendingSendNow) return;
          current.pendingSendNow.phase = "aborting";
          this.broadcast({
            type: "send_now_updated",
            sessionId,
            messageId: current.pendingSendNow.messageId,
            phase: "aborting",
            waitingTools: [],
          });
          current.abortController.abort();
        },
        onForceTimeout: () => {
          const current = this.activeTurns.get(sessionId);
          if (!current || current !== activeRt || !current.pendingSendNow) return;
          current.pendingSendNow.phase = "aborting";
          this.broadcast({
            type: "send_now_updated",
            sessionId,
            messageId: current.pendingSendNow.messageId,
            phase: "aborting",
            waitingTools: [],
          });
          current.mcpAbortController.abort();
          current.abortController.abort();
        },
      });

      const phase: "draining" | "aborting" = drainRes.draining ? "draining" : "aborting";
      if (activeRt.pendingSendNow) {
        activeRt.pendingSendNow.phase = phase;
      }
      if (drainRes.draining) {
        this.broadcast({
          type: "send_now_updated",
          sessionId,
          messageId,
          phase: "draining",
          waitingTools: drainRes.waitingTools,
        });
      }
      return {
        ok: true,
        state: phase,
        abortedActive: phase === "aborting",
        waitingTools: drainRes.waitingTools,
      };
    }

    const taken = this.repo.takeQueuedMessage(messageId);
    if (!taken) {
      this.broadcastQueueUpdated(sessionId);
      throw new SessionQueueError("Queued message was already removed.", 409);
    }
    this.queuePaused.delete(sessionId);
    this.broadcastQueueUpdated(sessionId);
    const takenPrefs = this.resolveQueuedTurnPrefs(session, taken);
    const defaults = this.getRuntimeDefaults?.();
    // runTurn registers the active turn synchronously before its first await.
    void this.runTurn({
      sessionId,
      prompt: taken.prompt,
      adapterId: takenPrefs.adapterId,
      accountId: takenPrefs.accountId,
      model: takenPrefs.model,
      thinkingLevel: takenPrefs.thinkingLevel,
      permissionMode: takenPrefs.permissionMode,
      trigger: taken.trigger ?? "user",
      apiKey: defaults?.apiKey ?? "",
      globalSystemPrompt: defaults?.globalSystemPrompt,
      attachedContext: taken.attachedContext,
    });
    return { ok: true, state: "sent", abortedActive: false, waitingTools: [] };
  }

  // ---- Revert ----

  /**
   * Roll the conversation back to just before `turnId`: archive + delete that turn
   * and everything after it, reset the native adapter thread, and stage a transcript
   * handover of the KEPT turns only (the agent must not remember deleted turns).
   * The reverted prompt + its attachments are returned so the FE can restore them
   * into the composer. Files on disk are NOT rolled back.
   */
  async revertToTurn(sessionId: string, turnId: string): Promise<RevertSessionResult> {
    if (this.deletingSessions.has(sessionId)) {
      throw new SessionRevertError("Session is being deleted.", 409);
    }
    if (this.activeTurns.has(sessionId)) {
      throw new SessionRevertError("Phiên đang chạy một turn — hãy Stop trước khi revert.", 409);
    }
    if (this.compactingSessions.has(sessionId)) {
      throw new SessionRevertError("Phiên đang compact context — chờ xong rồi revert.", 409);
    }
    const detail = this.repo.getSessionWithTurns(sessionId);
    if (!detail) throw new SessionRevertError("Session not found.", 404);
    if (detail.adapterId === "agy-acp") {
      throw new SessionRevertError(
        "Phiên Antigravity ACP (Thin Client) giữ lịch sử native trên máy node nên không hỗ trợ revert/replay. Hãy tạo phiên mới.",
        400,
      );
    }
    const target = detail.turns.find((t) => t.id === turnId);
    if (!target) throw new SessionRevertError("Turn not found in this session.", 404);

    if (
      this.autonomousTurns.has(sessionId) ||
      detail.externalSessionAdapterId === "agy-acp" ||
      this.taskServices?.agyManager?.getRuntimeState?.(sessionId)
    ) {
      this.settleAgyAutonomousTurn(sessionId);
      try {
        await this.taskServices?.agyManager?.closeSession(sessionId);
      } catch {
        // ignore close failure on stale AGY slot
      }
      this.taskServices?.agyManager?.forgetSession(sessionId);
    }
    this.museThreadContextCache.delete(sessionId);
    this.repo.deactivateMuseTurnAnchorsForSession(sessionId);
    this.taskServices?.museService?.invalidateSettledTurnAnchors(undefined, {
      studioSessionId: sessionId,
    });

    const removed = detail.turns.filter((t) => t.seq >= target.seq);
    const remaining = detail.turns.filter((t) => t.seq < target.seq);
    const startedAt = Date.now();

    // Archive deleted turns to markdown BEFORE removing them from the DB.
    const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, "-");
    let archiveDir: string;
    if (detail.isScratch) {
      const workDir = fs.existsSync(detail.workDir)
        ? detail.workDir
        : ensureScratchDir(detail.id);
      archiveDir = path.join(workDir, "archive");
      fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
    } else {
      archiveDir = ensureSessionArchiveDir(detail.id);
    }
    const archivePath = path.join(archiveDir, `revert-${stamp}.md`);
    fs.writeFileSync(archivePath, formatArchiveMarkdown({ ...detail, turns: removed }), {
      encoding: "utf8",
      mode: 0o600,
    });

    this.repo.deleteTurnsFromSeq(sessionId, target.seq);
    this.taskServices?.scheduleManager.cancelSessionOneShotTimers(sessionId);

    const now = Date.now();
    if (remaining.length > 0) {
      // Keep the previous compacted summary only if it covers turns strictly before
      // the revert point; otherwise it would leak deleted-turn content to the agent.
      const keepSummary =
        Boolean(detail.compactedSummary?.trim()) &&
        detail.compactedUpToSeq !== undefined &&
        detail.compactedUpToSeq < target.seq;
      const transcriptTurns = keepSummary
        ? remaining.filter((t) => t.seq > (detail.compactedUpToSeq ?? 0))
        : remaining;
      const transcript = buildCompactInputTranscript(
        {
          ...detail,
          turns: transcriptTurns,
          compactedSummary: keepSummary ? detail.compactedSummary : undefined,
        },
        { redactContext: this.obs?.redactContext },
      );
      const lastSeq = remaining[remaining.length - 1]!.seq;
      this.repo.setSessionCompaction(sessionId, {
        summary: transcript,
        archivePath,
        compactedAt: now,
        compactedUpToSeq: lastSeq,
        resetExternalSessionId: true,
        handoverKind: "revert",
      });
    } else {
      // Reverted past the very first turn: fresh brain, no handover.
      this.repo.setSessionCompaction(sessionId, {
        summary: null,
        archivePath: null,
        compactedAt: null,
        compactedUpToSeq: null,
        resetExternalSessionId: true,
        handoverKind: null,
      });
    }
    // Queued messages are intentionally kept — the user can remove chips manually.

    this.obs?.bus.info(
      "agent",
      "session.reverted",
      `Reverted session ${sessionId} from turn #${target.seq} (${removed.length} turn(s) archived)`,
      {
        sessionId,
        data: { fromSeq: target.seq, revertedTurns: removed.length, archivePath },
      },
    );

    const updated = this.getSessionWithLiveState(sessionId);
    if (!updated) throw new SessionRevertError("Session disappeared after revert.", 404);

    this.broadcast({
      type: "turns_reverted",
      sessionId,
      fromSeq: target.seq,
      removedTurnIds: removed.map((t) => t.id),
      turnCount: updated.turnCount,
      updatedAt: now,
    });
    this.broadcast({
      type: "session_updated",
      sessionId,
      updatedAt: now,
      lastMessageAt: updated.lastMessageAt,
    });

    return {
      session: updated,
      revertedTurns: removed.length,
      archivePath,
      restoredPrompt: target.prompt,
      restoredAttachments: target.attachedContext ?? [],
    };
  }

  async deleteSessionSafe(sessionId: string): Promise<boolean> {
    const session = this.repo.getSession(sessionId);
    if (!session) return false;

    const initialChildren = this.repo.listSubagents(sessionId);
    const allIds = new Set<string>([sessionId, ...initialChildren.map((s) => s.id)]);
    const childWorkDirs = new Map<string, { workDir: string; isScratch: boolean }>();
    for (const c of initialChildren) {
      childWorkDirs.set(c.id, { workDir: c.workDir, isScratch: c.isScratch });
    }
    for (const id of allIds) {
      this.deletingSessions.add(id);
    }
    try {
      for (const id of allIds) {
        this.taskServices?.wakeupDispatcher.clearSession(id);
      }
      await this.abortAndWait(sessionId, 3000);
      this.settleAgyAutonomousTurn(sessionId);
      const refreshedChildren = this.repo.listSubagents(sessionId);
      for (const c of refreshedChildren) {
        if (!allIds.has(c.id)) {
          allIds.add(c.id);
          this.deletingSessions.add(c.id);
          this.taskServices?.wakeupDispatcher.clearSession(c.id);
        }
        if (!childWorkDirs.has(c.id)) {
          childWorkDirs.set(c.id, { workDir: c.workDir, isScratch: c.isScratch });
        }
      }
      await this.taskServices?.subagentManager?.abortChildrenOfParent(sessionId);
      for (const id of allIds) {
        if (id !== sessionId) {
          this.settleAgyAutonomousTurn(id);
        }
        await this.taskServices?.agyManager?.closeSession(id);
        this.taskServices?.agyManager?.forgetSession(id);
        this.museThreadContextCache.delete(id);
        this.repo.deactivateMuseTurnAnchorsForSession(id);
        this.taskServices?.museService?.invalidateSettledTurnAnchors(undefined, {
          studioSessionId: id,
        });
        await this.taskServices?.taskManager.killSessionTasks(id);
        this.taskServices?.scheduleManager.cancelSessionJobs(id);
        this.taskServices?.wakeupDispatcher.clearSession(id);
      }
      const deleted = this.repo.deleteSession(sessionId);
      if (deleted) {
        for (const id of allIds) {
          this.obs?.store.deleteSessionLogs(id);
          safeRemoveAttachmentsDir(id);
          safeRemoveSessionArchivesDir(id);
          this.taskServices?.taskManager.removeSessionLogs(id);
        }
        if (session.isScratch) {
          safeRemoveScratchDir(session.workDir, session.id, true);
        }
        for (const [childId, info] of childWorkDirs) {
          if (info.isScratch) {
            safeRemoveScratchDir(info.workDir, childId, true);
          }
        }
      }
      return deleted;
    } finally {
      for (const id of allIds) {
        this.deletingSessions.delete(id);
        this.queuePaused.delete(id);
      }
    }
  }

  async abortAllAndShutdown(timeoutMs = 3000): Promise<void> {
    this.shuttingDown = true;
    for (const t of this.queueDrainTimers.values()) clearTimeout(t);
    this.queueDrainTimers.clear();
    const ids = [...this.activeTurns.keys()];
    await Promise.all(ids.map((id) => this.abortAndWait(id, timeoutMs)));
    for (const sid of [...this.autonomousTurns.keys()]) {
      this.settleAgyAutonomousTurn(sid);
    }
    await this.taskServices?.agyManager?.shutdownAll();
  }

  private scheduleFlush(rt: ActiveTurnRuntime, immediate = false): void {
    if (this.deletingSessions.has(rt.sessionId)) return;

    const doFlush = () => {
      if (rt.flushTimer) {
        clearTimeout(rt.flushTimer);
        rt.flushTimer = null;
      }
      if (!rt.dirty || this.deletingSessions.has(rt.sessionId)) return;
      rt.dirty = false;
      try {
        this.repo.updateTurnLive(rt.turnId, {
          status: rt.status,
          thinking: rt.thinking,
          text: rt.text,
          tools: rt.tools,
          blocks: rt.blocks,
          permissions: rt.permissions,
          usage: rt.usage ?? null,
          error: rt.error ?? null,
        });
      } catch {
        // ignore if row was concurrently removed
      }
    };

    rt.dirty = true;
    if (immediate) {
      doFlush();
      return;
    }
    if (!rt.flushTimer) {
      rt.flushTimer = setTimeout(doFlush, 500);
    }
  }

  private lookupClientTurn(sessionId: string, clientTurnId?: string) {
    if (!clientTurnId) return undefined;
    const key = `${sessionId}:${clientTurnId}`;
    const entry = this.clientTurnMap.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.createdAt > CLIENT_TURN_TTL_MS) {
      this.clientTurnMap.delete(key);
      return undefined;
    }
    return entry;
  }

  private rememberClientTurn(
    sessionId: string,
    clientTurnId: string | undefined,
    entry: { turnId: string; seq: number; status: "queued" | "running"; createdAt: number },
  ): void {
    if (!clientTurnId) return;
    if (this.clientTurnMap.size >= CLIENT_TURN_MAX_ENTRIES) {
      const cutoff = Date.now() - CLIENT_TURN_TTL_MS;
      for (const [k, v] of this.clientTurnMap) {
        if (v.createdAt < cutoff) this.clientTurnMap.delete(k);
      }
      if (this.clientTurnMap.size >= CLIENT_TURN_MAX_ENTRIES) {
        const oldestKey = this.clientTurnMap.keys().next().value;
        if (oldestKey) this.clientTurnMap.delete(oldestKey);
      }
    }
    this.clientTurnMap.set(`${sessionId}:${clientTurnId}`, entry);
  }

  startTurnHttp(params: {
    sessionId: string;
    clientTurnId?: string;
    trigger?: TurnTrigger;
    prompt: string;
    adapterId: AdapterId;
    accountId?: string | null;
    model: string;
    thinkingLevel?: string | null;
    permissionMode: PermissionMode;
    apiKey: string;
    globalSystemPrompt?: string;
    attachedContext?: AttachedContext[];
  }): Promise<StartTurnResult> {
    return new Promise<StartTurnResult>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        fn();
      };
      void this.runTurn(params, {
        onAccepted: (info) =>
          done(() =>
            resolve({
              ok: true,
              turnId: info.turnId,
              seq: info.seq,
              status: info.status,
              ...(info.deduplicated ? { deduplicated: true } : {}),
              ...(params.clientTurnId ? { clientTurnId: params.clientTurnId } : {}),
            }),
          ),
        onRejected: (err) => done(() => reject(new SessionRunError(err.message, err.code, err.status))),
      }).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        done(() => reject(new SessionRunError(message, "INTERNAL_ERROR", 500)));
      });
    });
  }

  async runTurn(params: {
    sessionId: string;
    clientTurnId?: string;
    trigger?: TurnTrigger;
    prompt: string;
    adapterId: AdapterId;
    accountId?: string | null;
    model: string;
    thinkingLevel?: string | null;
    permissionMode: PermissionMode;
    apiKey: string;
    globalSystemPrompt?: string;
    attachedContext?: AttachedContext[];
    hqReplyRef?: HqReplyRef | null;
    isStaleCleanupWakeup?: boolean;
  }, opts?: {
    fromQueue?: boolean;
    onAccepted?: (info: {
      turnId: string;
      seq: number;
      status: "queued" | "running";
      deduplicated?: boolean;
    }) => void;
    onRejected?: (err: { code: string; message: string; status: number }) => void;
  }): Promise<void> {
    const native = params.adapterId === "codex-openai" || params.adapterId === "agy-acp";
    const nodeId = native ? this.repo.getSession(params.sessionId)?.nodeId : undefined;
    return withNativeRoute(nodeId, this.taskServices?.sfClient, () => this.runRoutedTurn(params, opts));
  }

  private async runRoutedTurn(
    ...[params, opts]: Parameters<AgentSessionManager["runTurn"]>
  ): Promise<void> {
    const rejectTurn = (turnId: string, code: string, message: string, status: number) => {
      if (opts?.onRejected) {
        opts.onRejected({ code, message, status });
        return;
      }
      this.broadcast({
        type: "error",
        sessionId: params.sessionId,
        turnId,
        code,
        message,
      });
    };
    const trigger: TurnTrigger = params.trigger ?? "user";
    const isAgyAcp = params.adapterId === "agy-acp";
    const isHubAgyAcp = isAgyAcp && Boolean(this.taskServices?.agyManager?.isHubMode());
    const isNodeThinClientAgy = isAgyAcp && !isHubAgyAcp;
    // An explicit send (user or Send-now) resumes queue auto-drain after a manual Stop.
    if (trigger === "user" && !opts?.fromQueue) this.queuePaused.delete(params.sessionId);
    if (this.shuttingDown) {
      rejectTurn("shutdown", "SERVER_SHUTTING_DOWN", "Server is shutting down.", 503);
      return;
    }
    if (this.drainingForRestart) {
      rejectTurn(
        "restarting",
        "SERVER_RESTARTING",
        "Server đang hoàn tất turn hiện tại để restart (1–2 giây). Thử gửi lại ngay sau đó.",
        503,
      );
      return;
    }

    if (this.deletingSessions.has(params.sessionId)) {
      rejectTurn("deleting", "SESSION_DELETING", "Session is being deleted.", 409);
      return;
    }

    const session = this.repo.getSession(params.sessionId);
    if (!session) {
      rejectTurn("missing", "SESSION_NOT_FOUND", "Session not found.", 404);
      return;
    }

    // Idempotent retry protection: if this clientTurnId was already accepted
    // (e.g. HTTP response dropped after DB insert), return the original turn.
    const existingClientTurn = this.lookupClientTurn(session.id, params.clientTurnId);
    if (existingClientTurn) {
      opts?.onAccepted?.({
        turnId: existingClientTurn.turnId,
        seq: existingClientTurn.seq,
        status: existingClientTurn.status,
        deduplicated: true,
      });
      return;
    }

    if (this.activeTurns.has(params.sessionId)) {
      rejectTurn(
        "busy",
        "SESSION_BUSY",
        "This session already has an active turn running. Abort it first.",
        409,
      );
      return;
    }

    if (!session.nodeId && session.hqRole !== "chief") {
      rejectTurn(
        "local-disabled",
        "LOCAL_WORKSPACE_DISABLED",
        "Local VPS sessions are disabled in Pure Hub mode. Migrate this session to a remote node.",
        400,
      );
      return;
    }

    if (
      session.hqRole &&
      session.hqRole !== "worker" &&
      params.adapterId === "muse"
    ) {
      rejectTurn(
        "hq-muse-forbidden",
        "HQ_MUSE_FORBIDDEN",
        "HQ system roles (chief, lead, devops) cannot use the muse adapter.",
        400,
      );
      return;
    }

    if (
      session.nodeId &&
      params.adapterId !== "muse" &&
      !isCodexHubAdapter(params.adapterId) &&
      params.adapterId !== "agy-acp" &&
      params.adapterId !== "claude-code"
    ) {
      rejectTurn(
        "unsupported-adapter",
        "NODE_ADAPTER_UNSUPPORTED",
        `Remote node workspaces support Codex, Codex Official, Claude Code, or Antigravity ACP (selected: ${params.adapterId}).`,
        400,
      );
      return;
    }

    if (
      session.sessionType === "sub" &&
      session.adapterId === "muse" &&
      params.adapterId !== "muse"
    ) {
      rejectTurn(
        "subagent-adapter-locked",
        "SUBAGENT_ADAPTER_LOCKED",
        "Muse subagent session cannot switch adapter.",
        400,
      );
      return;
    }

    if (params.adapterId === "muse") {
      const museProject = session.projectId ? this.repo.getProject(session.projectId) : null;
      const allowedMuseTrigger =
        trigger === "user" || trigger === "subagent";
      if (
        !museProject ||
        museProject.nodeId !== session.nodeId ||
        !museProject.path.trim() ||
        !allowedMuseTrigger
      ) {
        rejectTurn(
          "muse-project-required",
          "MUSE_PROJECT_REQUIRED",
          "Muse cần chạy trong một project có thư mục riêng.",
          400,
        );
        return;
      }
      if (session.sessionType === "sub") {
        if (params.permissionMode !== "plan") {
          params = { ...params, permissionMode: "plan" };
        }
      } else if (params.permissionMode !== "plan" && params.permissionMode !== "acceptEdits") {
        params = { ...params, permissionMode: "acceptEdits" };
      }
    }

    if (isNodeThinClientAgy && trigger !== "user") {
      rejectTurn(
        "thin-client-only",
        "THIN_CLIENT_INTERACTIVE_ONLY",
        "Antigravity ACP (Strict Thin Client) only runs interactive human-typed prompts.",
        400,
      );
      return;
    }

    // Validate Claude Code profile & credentials BEFORE starting turn / settling handover
    const sameSessionFamilyPre = engineFamily(session.adapterId) === engineFamily(params.adapterId);
    const requestedClaudeAccountPre =
      params.adapterId === "claude-code"
        ? params.accountId === null || params.accountId === ""
          ? undefined
          : params.accountId !== undefined
            ? params.accountId
            : sameSessionFamilyPre
              ? session.accountId
              : undefined
        : undefined;
    if (params.adapterId === "claude-code") {
      const claudeSvc = this.taskServices?.claudeCodeService;
      if (requestedClaudeAccountPre) {
        if (!claudeSvc?.hasProfile(requestedClaudeAccountPre)) {
          rejectTurn(
            "claude-profile-missing",
            "CLAUDE_CODE_PROFILE_NOT_FOUND",
            `Claude Code profile "${requestedClaudeAccountPre}" không còn tồn tại. Vui lòng chọn profile khác.`,
            400,
          );
          return;
        }
        if (!claudeSvc.isConfigured(requestedClaudeAccountPre)) {
          rejectTurn(
            "claude-unconfigured",
            "CLAUDE_CODE_NOT_CONFIGURED",
            `Claude Code profile "${requestedClaudeAccountPre}" chưa cấu hình Base URL hoặc Auth Token.`,
            400,
          );
          return;
        }
      } else if (!claudeSvc?.isConfigured()) {
        rejectTurn(
          "claude-unconfigured",
          "CLAUDE_CODE_NOT_CONFIGURED",
          "Anthropic Compat chưa được cấu hình Base URL hoặc Auth Token. Mở Settings → Providers để cài đặt.",
          400,
        );
        return;
      }
    }

    // Validate OpenAI Compat profile & credentials BEFORE starting turn / settling handover
    const requestedOpenAiCompatAccountPre =
      params.adapterId === "codex"
        ? params.accountId === null || params.accountId === ""
          ? undefined
          : params.accountId !== undefined
            ? params.accountId
            : sameSessionFamilyPre
              ? session.accountId
              : undefined
        : undefined;
    if (params.adapterId === "codex" && this.taskServices?.openAiCompatService) {
      const openAiSvc = this.taskServices.openAiCompatService;
      if (requestedOpenAiCompatAccountPre) {
        if (!openAiSvc.hasProfile(requestedOpenAiCompatAccountPre)) {
          rejectTurn(
            "openai-compat-profile-missing",
            "OPENAI_COMPAT_PROFILE_NOT_FOUND",
            `OpenAI Compat profile "${requestedOpenAiCompatAccountPre}" không còn tồn tại. Vui lòng chọn profile khác.`,
            400,
          );
          return;
        }
        if (!openAiSvc.isConfigured(requestedOpenAiCompatAccountPre)) {
          rejectTurn(
            "openai-compat-unconfigured",
            "OPENAI_COMPAT_NOT_CONFIGURED",
            `OpenAI Compat profile "${requestedOpenAiCompatAccountPre}" chưa cấu hình Base URL hoặc API Key.`,
            400,
          );
          return;
        }
      } else if (!openAiSvc.isConfigured()) {
        rejectTurn(
          "openai-compat-unconfigured",
          "OPENAI_COMPAT_NOT_CONFIGURED",
          "OpenAI Compat chưa được cấu hình Base URL hoặc API Key. Mở Settings → Providers để cài đặt.",
          400,
        );
        return;
      }
    }

    // Settle any autonomous native wakeup turn synchronously before building handover
    // or switching away from agy-acp so its content is flushed and no running row leaks.
    if (this.autonomousTurns.has(params.sessionId)) {
      this.settleAgyAutonomousTurn(params.sessionId);
    }

    // Ensure working directory exists (auto-create scratch dir if needed; reject deleted project folder)
    // Node sessions: the agent's native tools run in a server-side scratch dir;
    // real work happens on the node through the studio_node MCP tools (Codex) or directly on the node (agy-acp).
    let workDir = session.workDir;
    if (session.nodeId) {
      workDir = ensureScratchDir(session.id);
    } else if (session.isScratch && !fs.existsSync(workDir)) {
      workDir = ensureScratchDir(session.id);
    }
    if (!fs.existsSync(workDir) || !fs.statSync(workDir).isDirectory()) {
      rejectTurn(
        "invalid-workdir",
        "WORKDIR_MISSING",
        `Working directory no longer exists on disk: ${workDir}`,
        400,
      );
      return;
    }

    const supportsThinking =
      params.adapterId === "agy-acp" ||
      params.adapterId === "codex-openai" ||
      params.adapterId === "claude-code" ||
      params.adapterId === "codex";
    const sameSessionFamily = engineFamily(session.adapterId) === engineFamily(params.adapterId);
    const requestedAccountId =
      params.accountId === null || params.accountId === ""
        ? undefined
        : params.accountId !== undefined
          ? params.accountId
          : sameSessionFamily
            ? session.accountId
            : undefined;
    let resolvedAccountId: string | undefined;
    if (isHubAgyAcp) {
      resolvedAccountId = this.taskServices?.agyManager?.resolveHubAccountId(requestedAccountId);
    } else if (params.adapterId === "codex-openai") {
      resolvedAccountId =
        this.taskServices?.codexOpenAiService?.resolveAccountId(requestedAccountId);
    } else if (params.adapterId === "claude-code") {
      resolvedAccountId =
        this.taskServices?.claudeCodeService?.resolveProfileId(requestedAccountId);
    } else if (params.adapterId === "codex") {
      resolvedAccountId =
        this.taskServices?.openAiCompatService?.resolveProfileId(requestedAccountId);
    } else if (params.adapterId === "muse") {
      const museSvc = this.taskServices?.museService ?? getDefaultMuseService();
      if (museSvc) {
        try {
          resolvedAccountId = museSvc.resolveAccountIdStrict(requestedAccountId) ?? undefined;
        } catch (err) {
          if (err instanceof MuseAccountNotFoundError) {
            rejectTurn("account-not-found", err.code, err.message, 404);
            return;
          }
          throw err;
        }
      } else {
        resolvedAccountId = requestedAccountId;
      }
    }

    let resolvedThinkingLevel = !supportsThinking
      ? undefined
      : params.thinkingLevel === "" || params.thinkingLevel === null
        ? undefined
        : params.thinkingLevel !== undefined
          ? params.thinkingLevel
          : sameSessionFamily
            ? session.thinkingLevel
            : undefined;
    const compatEffort = resolveCompatModelEffort({
      adapterId: params.adapterId,
      modelId: params.model,
      accountId: resolvedAccountId,
      claudeCodeService: this.taskServices?.claudeCodeService,
      openAiCompatService: this.taskServices?.openAiCompatService,
    });
    if (compatEffort) {
      resolvedThinkingLevel = coerceThinkingLevelForSpec(
        resolvedThinkingLevel,
        compatEffort.spec,
        {
          modelId: params.model,
          engine: compatEffort.engine,
          providerId: compatEffort.providerId,
        },
      );
    }

    // Lazy cross-provider / cross-account handover: only reset native thread
    // when a turn actually starts on a different engine family (or different
    // Codex Official / Claude Code / Muse isolated account/profile).
    let externalSessionId = session.externalSessionId;
    let priorDetail: SessionDetail | null = null;
    const getPriorDetail = (): SessionDetail | null => {
      if (!priorDetail) priorDetail = this.repo.getSessionWithTurns(session.id);
      return priorDetail;
    };
    const lastPriorTurn =
      session.turnCount > 0
        ? (() => {
            const turns = getPriorDetail()?.turns;
            return turns && turns.length > 0 ? turns[turns.length - 1] : undefined;
          })()
        : undefined;

    const ownerAdapterId: AdapterId =
      session.externalSessionAdapterId ?? lastPriorTurn?.adapterId ?? session.adapterId;
    const ownerAccountId: string | undefined =
      session.externalSessionAccountId ??
      (lastPriorTurn && engineFamily(ownerAdapterId) === engineFamily(lastPriorTurn.adapterId)
        ? lastPriorTurn.accountId
        : undefined) ??
      ((engineFamily(ownerAdapterId) === "claude-code" ||
        engineFamily(ownerAdapterId) === "token-plan" ||
        engineFamily(ownerAdapterId) === "muse") &&
      externalSessionId
        ? "default"
        : engineFamily(ownerAdapterId) === engineFamily(session.adapterId)
          ? session.accountId
          : undefined);

    const isInvalidatedOwner = Boolean(ownerAccountId?.startsWith("__invalidated__:"));
    const isCrossProviderSwitch =
      session.turnCount > 0 && engineFamily(ownerAdapterId) !== engineFamily(params.adapterId);
    const isCrossAccountSwitch = Boolean(
      (externalSessionId || isInvalidatedOwner) &&
        !isCrossProviderSwitch &&
        ownerAccountId &&
        resolvedAccountId &&
        ownerAccountId !== resolvedAccountId,
    );
    const shouldProactiveHandover =
      isCrossProviderSwitch ||
      (isCrossAccountSwitch &&
        (params.adapterId === "codex-openai" ||
          params.adapterId === "claude-code" ||
          params.adapterId === "codex" ||
          params.adapterId === "muse"));

    const shouldClosePreviousAgy =
      shouldProactiveHandover &&
      (ownerAdapterId === "agy-acp" ||
        Boolean(this.taskServices?.agyManager?.getRuntimeState?.(session.id))) &&
      params.adapterId !== "agy-acp";

    if (shouldProactiveHandover) {
      const detail = getPriorDetail();
      if (detail && detail.turns.length > 0) {
        const existingCompaction = this.repo.getSessionCompactionState(session.id);
        const meaningfulTurns = detail.turns.filter(
          (t) => !(t.status === "error" && !t.text.trim() && t.tools.length === 0),
        );
        const hasPendingSummary = Boolean(
          existingCompaction?.summary?.trim() && existingCompaction.compactedUpToSeq !== null,
        );
        const lastSeq = detail.turns[detail.turns.length - 1]!.seq;
        if (hasPendingSummary && existingCompaction!.handoverKind === "switch") {
          const newMeaningful = meaningfulTurns.filter(
            (t) => t.seq > (existingCompaction!.compactedUpToSeq ?? 0),
          );
          if (newMeaningful.length === 0) {
            // Prior switch handover already captures all meaningful history; avoid nesting wrappers.
            this.repo.updateSession(session.id, {
              externalSessionId: null,
              externalSessionAdapterId: null,
              externalSessionAccountId: null,
            });
          } else {
            const transcript = buildCompactInputTranscript(
              {
                ...detail,
                turns: meaningfulTurns,
                compactedSummary: undefined,
              },
              {
                maxChars: handoverBudgetForModel(params.model),
                redactContext: this.obs?.redactContext,
              },
            );
            this.repo.setSessionCompaction(session.id, {
              summary: transcript,
              archivePath: existingCompaction?.archivePath ?? null,
              compactedAt: Date.now(),
              compactedUpToSeq: lastSeq,
              resetExternalSessionId: true,
              handoverKind: "switch",
            });
          }
        } else {
          const transcriptTurns = hasPendingSummary
            ? meaningfulTurns.filter((t) => t.seq > (existingCompaction!.compactedUpToSeq ?? 0))
            : meaningfulTurns;
          if (!hasPendingSummary || transcriptTurns.length > 0) {
            const transcript = buildCompactInputTranscript(
              {
                ...detail,
                turns: transcriptTurns,
                compactedSummary: hasPendingSummary ? (existingCompaction!.summary ?? undefined) : undefined,
              },
              {
                maxChars: handoverBudgetForModel(params.model),
                redactContext: this.obs?.redactContext,
              },
            );
            this.repo.setSessionCompaction(session.id, {
              summary: transcript,
              archivePath: existingCompaction?.archivePath ?? null,
              compactedAt: Date.now(),
              compactedUpToSeq: lastSeq,
              resetExternalSessionId: true,
              handoverKind: "switch",
            });
          } else {
            this.repo.updateSession(session.id, {
              externalSessionId: null,
              externalSessionAdapterId: null,
              externalSessionAccountId: null,
            });
          }
        }
      } else {
        this.repo.updateSession(session.id, {
          externalSessionId: null,
          externalSessionAdapterId: null,
          externalSessionAccountId: null,
        });
      }
      externalSessionId = undefined;
      this.obs?.bus.info(
        "agent",
        "session.provider_switched",
        `Handing over session ${session.id} from ${ownerAdapterId}${ownerAccountId ? `(${ownerAccountId})` : ""} to ${params.adapterId}${resolvedAccountId ? `(${resolvedAccountId})` : ""}`,
        {
          sessionId: session.id,
          adapterId: params.adapterId,
          data: {
            fromAdapterId: ownerAdapterId,
            toAdapterId: params.adapterId,
            fromAccountId: ownerAccountId?.replace(/^__invalidated__:/, "") ?? null,
            toAccountId: resolvedAccountId ?? null,
            reason: isCrossProviderSwitch ? "provider_switch" : "account_switch",
          },
        },
      );
    } else if (
      externalSessionId &&
      (engineFamily(ownerAdapterId) !== engineFamily(params.adapterId) ||
        ((params.adapterId === "codex-openai" ||
          params.adapterId === "claude-code" ||
          params.adapterId === "codex" ||
          params.adapterId === "muse") &&
          ownerAccountId &&
          resolvedAccountId &&
          ownerAccountId !== resolvedAccountId))
    ) {
      // Fresh session (turnCount === 0) with an adopted externalSessionId from another provider/profile
      externalSessionId = undefined;
      this.repo.updateSession(session.id, {
        externalSessionId: null,
        externalSessionAdapterId: null,
        externalSessionAccountId: null,
      });
    }

    // Keep session preference columns in sync with user-initiated turns (direct
    // WS/HTTP sends). Non-user turns (wakeup/schedule/subagent) run on their own
    // snapshot and must not overwrite the user's current picker selection.
    if (
      trigger === "user" &&
      (session.adapterId !== params.adapterId ||
        session.accountId !== resolvedAccountId ||
        session.model !== params.model ||
        session.thinkingLevel !== resolvedThinkingLevel ||
        session.permissionMode !== params.permissionMode)
    ) {
      this.repo.updateSession(session.id, {
        adapterId: params.adapterId,
        accountId: resolvedAccountId ?? null,
        model: params.model,
        thinkingLevel: resolvedThinkingLevel ?? null,
        permissionMode: params.permissionMode,
      });
    }

    const turnId = crypto.randomUUID();
    const startedAt = Date.now();
    const museSvcForStats =
      params.adapterId === "muse"
        ? (this.taskServices?.museService ?? getDefaultMuseService())
        : null;
    const statsBefore =
      params.adapterId === "muse"
        ? (museSvcForStats?.slotStats?.(resolvedAccountId) ?? { active: 0, queued: 0, max: 1 })
        : this.registry.concurrency
          ? this.registry.concurrency.statsFor(params.adapterId)
          : this.registry.semaphore.stats();
    const initialStatus: "queued" | "running" =
      params.adapterId === "muse"
        ? museSvcForStats?.isBusy(resolvedAccountId)
          ? "queued"
          : "running"
        : !isNodeThinClientAgy && statsBefore.active >= statsBefore.max
          ? "queued"
          : "running";
    const switchedAccount = isCrossAccountSwitch;

    const storedTurn = this.repo.createTurn({
      id: turnId,
      sessionId: session.id,
      trigger,
      // Only user turns may update the session's picker prefs; non-user turns keep
      // their own snapshot on the turn row without clobbering the user's selection.
      syncSessionPrefs: trigger === "user",
      prompt: params.prompt,
      attachedContext: params.attachedContext,
      adapterId: params.adapterId,
      accountId: resolvedAccountId ?? null,
      model: params.model,
      thinkingLevel: resolvedThinkingLevel ?? null,
      permissionMode: params.permissionMode,
      status: initialStatus,
      startedAt,
      hqReplyRef: params.hqReplyRef ?? null,
    });

    // Auto-title on the first effective user turn (or retry after all earlier user
    // turns failed/aborted) when the title is still a default or a prompt-derived
    // placeholder. A genuinely custom name or title set prior to error is left alone.
    const formatPromptPlaceholder = (raw: string): string => {
      const c = raw.replace(/\s+/g, " ").trim();
      return c.length > 60 ? `${c.slice(0, 60)}…` : c;
    };
    const truncatedPrompt = formatPromptPlaceholder(params.prompt);
    let isEffectiveFirstUserTurn = false;
    let priorPromptPlaceholders: Set<string> | null = null;
    if (trigger === "user" && session.sessionType !== "sub" && !session.hqRole && !session.titleLocked) {
      if (storedTurn.seq === 1) {
        isEffectiveFirstUserTurn = true;
      } else {
        const priorTurns = (getPriorDetail()?.turns ?? []).filter(
          (t) => t.id !== turnId && t.seq < storedTurn.seq,
        );
        const hasPriorNonFailedUserTurn = priorTurns.some(
          (t) =>
            (t.trigger ?? "user") === "user" &&
            t.status !== "error" &&
            t.status !== "aborted",
        );
        isEffectiveFirstUserTurn = !hasPriorNonFailedUserTurn;
        if (isEffectiveFirstUserTurn) {
          priorPromptPlaceholders = new Set(
            priorTurns
              .filter((t) => (t.trigger ?? "user") === "user")
              .map((t) => formatPromptPlaceholder(t.prompt))
              .filter(Boolean),
          );
        }
      }
    }
    const titleIsAuto =
      !session.titleLocked &&
      (DEFAULT_UNTITLED.has(session.title) ||
        session.title.startsWith("Session ") ||
        (truncatedPrompt.length > 0 && session.title === truncatedPrompt) ||
        Boolean(priorPromptPlaceholders?.has(session.title)));
    let codexTitlePlaceholder: string | undefined;
    let claudeTitlePlaceholder: string | undefined;
    let openAiCompatTitlePlaceholder: string | undefined;
    let museTitlePlaceholder: string | undefined;
    if (
      trigger === "user" &&
      isEffectiveFirstUserTurn &&
      titleIsAuto &&
      session.sessionType !== "sub"
    ) {
      const autoTitle = truncatedPrompt || session.title;
      this.repo.updateSession(session.id, { title: autoTitle, lastMessageAt: startedAt });
      this.broadcast({
        type: "session_updated",
        sessionId: session.id,
        title: autoTitle,
        updatedAt: startedAt,
        lastMessageAt: startedAt,
      });
      // For agy-acp, rely on native provider titles. For codex-openai / claude-code / codex compat,
      // generate a title in parallel once the first turn attachments are ready.
      if (
        params.adapterId === "codex" &&
        this.taskServices?.openAiCompatService?.isConfigured(resolvedAccountId)
      ) {
        openAiCompatTitlePlaceholder = autoTitle;
      } else if (
        requiresTokenPlanKey(params.adapterId) &&
        !(params.adapterId === "codex" && this.taskServices?.openAiCompatService) &&
        Boolean(params.apiKey?.trim())
      ) {
        this.maybeGenerateTitle({
          sessionId: session.id,
          placeholderTitle: autoTitle,
          prompt: params.prompt,
          attachedContext: params.attachedContext,
          apiKey: params.apiKey,
          sessionModel: params.model,
        });
      } else if (params.adapterId === "codex-openai" && this.taskServices?.codexOpenAiService) {
        codexTitlePlaceholder = autoTitle;
      } else if (
        params.adapterId === "claude-code" &&
        this.taskServices?.claudeCodeService?.isConfigured(resolvedAccountId)
      ) {
        claudeTitlePlaceholder = autoTitle;
      } else if (params.adapterId === "muse") {
        museTitlePlaceholder = autoTitle;
      }
    } else {
      this.broadcast({
        type: "session_updated",
        sessionId: session.id,
        updatedAt: startedAt,
        lastMessageAt: startedAt,
      });
    }

    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const abortController = new AbortController();
    const mcpAbortController = new AbortController();
    const toolGate = new TurnToolGate();
    const rt: ActiveTurnRuntime = {
      sessionId: session.id,
      parentSessionId: session.parentSessionId,
      turnId,
      seq: storedTurn.seq,
      workDir,
      permissionMode: params.permissionMode,
      adapterId: params.adapterId,
      accountId: resolvedAccountId ?? null,
      status: initialStatus,
      abortController,
      mcpAbortController,
      toolGate,
      startedAt,
      eventSeq: 0,
      thinking: "",
      text: "",
      tools: [],
      blocks: [],
      permissions: [],
      dirty: false,
      flushTimer: null,
      donePromise,
      thinkingDeltaCount: 0,
      textDeltaCount: 0,
      maxTextDeltaChars: 0,
      maxTextDeltaGapMs: 0,
    };

    this.activeTurns.set(session.id, rt);
    this.rememberClientTurn(session.id, params.clientTurnId, {
      turnId,
      seq: storedTurn.seq,
      status: initialStatus,
      createdAt: startedAt,
    });
    const traceId = `trace-${turnId}`;
    const editTrace: EditTrace | undefined = this.obs ? (stage, data) => {
      const { toolCallId, ...details } = data;
      this.obs?.bus.log({
        level: data.valid === false || (stage === "result" && data.outcome !== "success") ? "warn" : "info",
        subsystem: "tool",
        event: "node_edit." + stage,
        traceId,
        sessionId: session.id,
        turnId,
        llmRequestId: this.obs?.store.getLatestLlmRequestId(turnId),
        toolCallId: typeof toolCallId === "string" ? toolCallId : undefined,
        adapterId: params.adapterId,
        durationMs: typeof data.elapsedMs === "number" ? data.elapsedMs : undefined,
        summary: "Node edit " + stage + (data.outcome ? " " + data.outcome : ""),
        data: { version: 1, model: params.model, ...details },
      });
    } : undefined;

    const emitSequenced = (event: StudioEvent) => {
      rt.eventSeq += 1;
      const stamped = { ...event, eventSeq: rt.eventSeq } as StudioEvent;

      switch (stamped.type) {
        case "turn_status":
          rt.status = stamped.status;
          this.scheduleFlush(rt, true);
          break;
        case "status":
          rt.statusNote = stamped.message.trim() ? stamped.message : undefined;
          break;
        case "thinking_status":
          rt.blocks = applyThinkingStatus(rt.blocks, stamped);
          if (stamped.phase === "started") {
            rt.toolGate.onNextModelStepActivity();
          }
          this.scheduleFlush(rt, false);
          break;
        case "thinking_delta": {
          const now = Date.now();
          if (rt.firstThinkingDeltaAt === undefined) rt.firstThinkingDeltaAt = now;
          rt.thinkingDeltaCount += 1;
          const res = appendTurnBlockDelta(rt.blocks, "thinking", stamped.delta, stamped.blockId, now);
          rt.blocks = res.blocks;
          const sep =
            res.startedNewBlock &&
            rt.thinking.length > 0 &&
            !rt.thinking.endsWith("\n") &&
            !stamped.delta.startsWith("\n")
              ? "\n\n"
              : "";
          rt.thinking += sep + stamped.delta;
          this.scheduleFlush(rt, false);
          break;
        }
        case "turn_widget": {
          rt.blocks = upsertTurnWidgetBlock(rt.blocks, stamped.widget, Date.now());
          this.scheduleFlush(rt, true);
          break;
        }
        case "text_delta": {
          rt.toolGate.onNextModelStepActivity();
          const now = Date.now();
          if (rt.firstTextDeltaAt === undefined) rt.firstTextDeltaAt = now;
          if (rt.lastTextDeltaAt !== undefined) {
            const gap = now - rt.lastTextDeltaAt;
            if (gap > rt.maxTextDeltaGapMs) rt.maxTextDeltaGapMs = gap;
          }
          rt.lastTextDeltaAt = now;
          rt.textDeltaCount += 1;
          if (stamped.delta.length > rt.maxTextDeltaChars) {
            rt.maxTextDeltaChars = stamped.delta.length;
          }
          const res = appendTurnBlockDelta(rt.blocks, "text", stamped.delta, stamped.blockId, now);
          rt.blocks = res.blocks;
          const sep =
            res.startedNewBlock &&
            rt.text.length > 0 &&
            !rt.text.endsWith("\n") &&
            !stamped.delta.startsWith("\n")
              ? "\n\n"
              : "";
          rt.text += sep + stamped.delta;
          this.scheduleFlush(rt, false);
          break;
        }
        case "tool_call": {
          const now = Date.now();
          rt.toolGate.onAdapterToolCall(stamped.toolCallId, stamped.toolName);
          const existingTool = rt.tools.find((t) => t.id === stamped.toolCallId);
          if (/(?:^|:|__|\.)node_edit(?:_batch)?$/.test(stamped.toolName)) {
            traceEdit(editTrace, params.adapterId === "agy-acp" ? "acp" : "adapter", {
              toolCallId: stamped.toolCallId, toolName: stamped.toolName, update: !!existingTool,
            }, stamped.input ?? {});
          }
          if (existingTool) {
            existingTool.name = stamped.toolName;
            existingTool.input = stamped.input;
            this.obs?.store.recordToolCall({
              sessionId: session.id,
              turnId,
              toolCallId: stamped.toolCallId,
              toolName: stamped.toolName,
              input: stamped.input,
            });
            this.scheduleFlush(rt, true);
            break;
          }
          rt.tools.push({
            id: stamped.toolCallId,
            name: stamped.toolName,
            input: stamped.input,
            startedAt: now,
          });
          rt.blocks = appendTurnToolBlock(rt.blocks, stamped.toolCallId, now);
          this.obs?.store.recordToolCall({
            sessionId: session.id,
            turnId,
            toolCallId: stamped.toolCallId,
            toolName: stamped.toolName,
            input: stamped.input,
          });
          this.obs?.bus.info("tool", "tool.call", `Tool ${stamped.toolName}`, {
            traceId,
            sessionId: session.id,
            turnId,
            llmRequestId: this.obs?.store.getLatestLlmRequestId(turnId),
            toolCallId: stamped.toolCallId,
            adapterId: params.adapterId,
          });
          this.scheduleFlush(rt, true);
          break;
        }
        case "tool_result": {
          rt.toolGate.onAdapterToolResult(stamped.toolCallId);
          if (rt.pendingSendNow?.phase === "draining") {
            this.broadcast({
              type: "send_now_updated",
              sessionId: session.id,
              messageId: rt.pendingSendNow.messageId,
              phase: "draining",
              waitingTools: rt.toolGate.getInFlightToolNames(),
            });
          }
          const existing = rt.tools.find((t) => t.id === stamped.toolCallId);
          if (existing) {
            existing.output = stamped.output;
            existing.isError = stamped.isError;
            existing.finishedAt = Date.now();
          }
          this.obs?.store.recordToolResult({
            sessionId: session.id,
            turnId,
            toolCallId: stamped.toolCallId,
            output: stamped.output,
            isError: stamped.isError,
          });
          this.obs?.bus.log({
            level: stamped.isError ? "warn" : "debug",
            subsystem: "tool",
            event: "tool.result",
            traceId,
            sessionId: session.id,
            turnId,
            llmRequestId: this.obs?.store.getLatestLlmRequestId(turnId),
            toolCallId: stamped.toolCallId,
            adapterId: params.adapterId,
            summary: `Tool result (${stamped.isError ? "error" : "ok"}, ${stamped.output.length} chars)`,
          });
          this.scheduleFlush(rt, true);
          break;
        }
        case "permission_request":
          rt.permissions.push({
            requestId: stamped.requestId,
            toolName: stamped.toolName,
            summary: stamped.summary,
            decision: stamped.decision,
            options: stamped.options,
          });
          this.obs?.bus.info(
            "agent",
            "permission.decision",
            `${stamped.toolName}: ${stamped.decision}`,
            {
              traceId,
              sessionId: session.id,
              turnId,
              adapterId: params.adapterId,
            },
          );
          this.scheduleFlush(rt, true);
          break;
        case "permission_resolved": {
          const existingPerm = rt.permissions.find((p) => p.requestId === stamped.requestId);
          if (existingPerm) {
            existingPerm.decision = stamped.decision;
            existingPerm.resolvedOptionId = stamped.optionId;
            this.scheduleFlush(rt, true);
          }
          break;
        }
        case "usage":
          rt.usage = mergeUsageMetrics(rt.usage, stamped.usage);
          this.scheduleFlush(rt, true);
          break;
        case "error":
          rt.error = stamped.message;
          this.obs?.bus.error("agent", "turn.error", stamped.message, {
            traceId,
            sessionId: session.id,
            turnId,
            adapterId: params.adapterId,
            data: { code: stamped.code },
          });
          this.scheduleFlush(rt, true);
          break;
      }

      this.broadcast(stamped);
    };

    emitSequenced({
      type: "turn_start",
      sessionId: session.id,
      turnId,
      trigger,
      clientTurnId: params.clientTurnId,
      seq: storedTurn.seq,
      prompt: params.prompt,
      attachedContext: params.attachedContext,
      adapterId: params.adapterId,
      accountId: resolvedAccountId,
      model: params.model,
      permissionMode: params.permissionMode,
      status: initialStatus,
      timestamp: startedAt,
    });
    opts?.onAccepted?.({
      turnId,
      seq: storedTurn.seq,
      status: initialStatus,
    });
    if (session.sessionType === "sub") {
      this.taskServices?.subagentManager?.onSubagentStateChanged(session);
    }

    this.obs?.bus.info(
      "agent",
      initialStatus === "queued" ? "turn.queued" : "turn.start",
      `Turn #${storedTurn.seq} (${params.adapterId} / ${params.model}, mode=${params.permissionMode})`,
      {
        traceId,
        sessionId: session.id,
        turnId,
        adapterId: params.adapterId,
        data: { workDir, concurrency: statsBefore },
      },
    );

    if (initialStatus === "queued") {
      const providerLabel =
        params.adapterId === "muse"
          ? "Muse"
          : params.adapterId === "codex-openai"
            ? "Codex"
            : params.adapterId === "agy-acp"
              ? "Antigravity"
              : params.adapterId === "claude-code"
                ? "Claude Code"
                : "OpenAI Compat";
      emitSequenced({
        type: "status",
        sessionId: session.id,
        turnId,
        message: `Queued (${providerLabel} concurrency limit ${statsBefore.max} reached)...`,
      });
    }

    const openAiCompatCreds =
      params.adapterId === "codex"
        ? (this.taskServices?.openAiCompatService?.getTurnCredentials(resolvedAccountId) ?? undefined)
        : undefined;
    const effectiveTokenPlanKey = openAiCompatCreds?.apiKey ?? params.apiKey;

    // Live SSE bridge for Codex: `codex exec --json` buffers reasoning, text, and web_search
    // until item.completed. Tapping LlmWireProxy SSE streams token-by-token live into the UI
    // while deduplicating against Codex's delayed item.completed events.
    const enableCodexLiveBridge =
      params.adapterId === "codex" && Boolean(this.obs && effectiveTokenPlanKey);
    const proxyTextItems = new Map<string, string>();
    const proxyThinkingItems = new Map<string, string>();
    const proxyWebSearchIds = new Set<string>();
    const suppressedAdapterToolIds = new Set<string>();
    let unmatchedProxyWebSearches = 0;
    let activeSubagentToolCalls = 0;

    const consumeMatchingProxyDelta = (
      bucket: Map<string, string>,
      incoming: string,
    ): boolean => {
      const norm = incoming.trim();
      if (!norm) return true;
      for (const [key, accText] of bucket.entries()) {
        const accNorm = accText.trim();
        if (!accNorm) continue;
        if (
          accNorm === norm ||
          (norm.length >= 12 && accNorm.includes(norm)) ||
          (accNorm.length >= 12 && norm.includes(accNorm))
        ) {
          bucket.delete(key);
          return true;
        }
      }
      return false;
    };

    const handleProxyLiveEvent = enableCodexLiveBridge
      ? (ev: LlmProxyLiveEvent) => {
          if (abortController.signal.aborted || activeSubagentToolCalls > 0) return;
          if (ev.type === "thinking_delta") {
            proxyThinkingItems.set(ev.itemId, (proxyThinkingItems.get(ev.itemId) ?? "") + ev.delta);
            emitSequenced({
              type: "thinking_delta",
              sessionId: session.id,
              turnId,
              delta: ev.delta,
              blockId: ev.itemId,
            });
          } else if (ev.type === "text_delta") {
            proxyTextItems.set(ev.itemId, (proxyTextItems.get(ev.itemId) ?? "") + ev.delta);
            emitSequenced({
              type: "text_delta",
              sessionId: session.id,
              turnId,
              delta: ev.delta,
              blockId: ev.itemId,
            });
          } else if (ev.type === "web_search_start") {
            if (!proxyWebSearchIds.has(ev.itemId)) {
              proxyWebSearchIds.add(ev.itemId);
              unmatchedProxyWebSearches += 1;
              emitSequenced({
                type: "tool_call",
                sessionId: session.id,
                turnId,
                toolCallId: ev.itemId,
                toolName: "WebSearch",
                input: { query: ev.query ?? "", action: ev.action },
              });
            }
          } else if (ev.type === "web_search_done") {
            if (!proxyWebSearchIds.has(ev.itemId)) {
              proxyWebSearchIds.add(ev.itemId);
              unmatchedProxyWebSearches += 1;
            }
            emitSequenced({
              type: "tool_call",
              sessionId: session.id,
              turnId,
              toolCallId: ev.itemId,
              toolName: "WebSearch",
              input: { query: ev.query ?? "", action: ev.action },
            });
            emitSequenced({
              type: "tool_result",
              sessionId: session.id,
              turnId,
              toolCallId: ev.itemId,
              toolName: "WebSearch",
              output: JSON.stringify(ev.action ?? { query: ev.query ?? "" }, null, 2).slice(0, 12000),
              isError: false,
            });
          }
        }
      : undefined;

    const adapterEmit = (event: StudioEvent) => {
      if (
        abortController.signal.aborted &&
        (event.type === "thinking_delta" ||
          event.type === "text_delta" ||
          event.type === "turn_widget" ||
          event.type === "tool_call" ||
          event.type === "tool_result" ||
          event.type === "permission_request" ||
          event.type === "elicitation_request")
      ) {
        return;
      }
      if (enableCodexLiveBridge) {
        if (event.type === "tool_call" && event.toolName.startsWith("Subagent:")) {
          activeSubagentToolCalls += 1;
        } else if (event.type === "tool_result" && event.toolName?.startsWith("Subagent:")) {
          activeSubagentToolCalls = Math.max(0, activeSubagentToolCalls - 1);
        }

        if (event.type === "text_delta" && consumeMatchingProxyDelta(proxyTextItems, event.delta)) {
          return;
        }
        if (
          event.type === "thinking_delta" &&
          consumeMatchingProxyDelta(proxyThinkingItems, event.delta)
        ) {
          return;
        }
        if (
          event.type === "tool_call" &&
          event.toolName === "WebSearch" &&
          unmatchedProxyWebSearches > 0
        ) {
          unmatchedProxyWebSearches -= 1;
          suppressedAdapterToolIds.add(event.toolCallId);
          return;
        }
        if (event.type === "tool_result" && suppressedAdapterToolIds.has(event.toolCallId)) {
          suppressedAdapterToolIds.delete(event.toolCallId);
          return;
        }
      }
      emitSequenced(event);
    };

    let release: (() => void) | undefined;
    let aborted = false;
    let createdFreshThread = !externalSessionId;
    let nextExternalSessionId = externalSessionId;
    let museAnchorCandidate: MuseTurnAnchorCandidate | null = null;
    let adapterDiagnostics: AdapterTurnDiagnostics | undefined;
    let usedPendingCompaction = false;
    let taskMcp: import("@studio/protocol").TaskMcpConfig | undefined;
    let nodeMcp: import("@studio/protocol").NodeMcpConfig | undefined;
    let extMcp: import("@studio/protocol").ExtMcpTurnConfig | undefined;
    let conversationsMcp: import("@studio/protocol").ConversationsMcpConfig | undefined;
    let subagentMcp: import("@studio/protocol").SubagentMcpConfig | undefined;
    let todoMcp: import("@studio/protocol").TodoMcpConfig | undefined;
    let widgetMcp: import("@studio/protocol").WidgetMcpConfig | undefined;
    let skillsMcpCfg: import("@studio/protocol").SkillsMcpConfig | undefined;
    let hqMcp: HqMcpConfig | undefined;
    let hqMcpRole: HqPersistentRole | "caller" | undefined;
    let skillsMcpEager = false;
    let lazyTaskMcp: import("@studio/protocol").TaskMcpConfig | undefined;
    let lazyNodeMcp: import("@studio/protocol").NodeMcpConfig | undefined;
    let lazyConversationsMcp: import("@studio/protocol").ConversationsMcpConfig | undefined;
    let lazySubagentMcp: import("@studio/protocol").SubagentMcpConfig | undefined;
    let lazyTodoMcp: import("@studio/protocol").TodoMcpConfig | undefined;
    let lazyWidgetMcp: import("@studio/protocol").WidgetMcpConfig | undefined;
    const claudeCreds =
      params.adapterId === "claude-code"
        ? (this.taskServices?.claudeCodeService?.getTurnCredentials(resolvedAccountId) ?? undefined)
        : undefined;
    const buildOpenRouterRoutingMap = (
      models?: ReadonlyArray<{ id: string; providerRouting?: OpenRouterProviderRouting }>,
    ): Record<string, OpenRouterProviderRouting> | undefined => {
      if (!models || models.length === 0) return undefined;
      const out: Record<string, OpenRouterProviderRouting> = {};
      for (const m of models) {
        const routing = sanitizeOpenRouterProviderRouting(m.providerRouting);
        if (routing) {
          out[m.id.trim().toLowerCase()] = routing;
        }
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };
    const openAiOpenRouterRouting =
      openAiCompatCreds?.providerId === "openrouter"
        ? buildOpenRouterRoutingMap(openAiCompatCreds.models)
        : undefined;
    const claudeOpenRouterRouting =
      claudeCreds?.providerId === "openrouter"
        ? buildOpenRouterRoutingMap(claudeCreds.models)
        : undefined;
    const proxyConfig =
      requiresTokenPlanKey(params.adapterId) && this.obs && effectiveTokenPlanKey
        ? this.obs.proxy.issueTurnProxyConfig({
            sessionId: session.id,
            turnId,
            traceId,
            adapterId: params.adapterId,
            realApiKey: effectiveTokenPlanKey,
            ...(openAiCompatCreds
              ? {
                  providerId: openAiCompatCreds.providerId,
                  profileId: openAiCompatCreds.profileId,
                  upstreamBaseUrl: openAiCompatCreds.baseUrl,
                  extraHeaders: openAiCompatCreds.extraHeaders,
                  nightDiscountEnabled: openAiCompatCreds.providerId === "alibaba",
                  ...(openAiOpenRouterRouting
                    ? { openRouterProviderRouting: openAiOpenRouterRouting }
                    : {}),
                }
              : compatEffort?.providerId
                ? { providerId: compatEffort.providerId }
                : {}),
            ...(compatEffort
              ? {
                  selectedModelId: params.model,
                  selectedModelEffortSpec: compatEffort.spec,
                  modelEffortSpecs: compatEffort.modelEffortSpecs,
                }
              : {}),
            turnAbortSignal: abortController.signal,
            onLiveEvent: handleProxyLiveEvent,
          })
        : params.adapterId === "claude-code" && this.obs && claudeCreds
          ? this.obs.proxy.issueTurnProxyConfig({
              sessionId: session.id,
              turnId,
              traceId,
              adapterId: params.adapterId,
              realApiKey: claudeCreds.authToken,
              providerId: claudeCreds.providerId,
              profileId: claudeCreds.profileId,
              upstreamBaseUrl: claudeCreds.baseUrl,
              authHeaderMode: claudeCreds.authHeaderMode,
              extraHeaders: claudeCreds.extraHeaders,
              nightDiscountEnabled: claudeCreds.providerId === "alibaba",
              ...(claudeOpenRouterRouting
                ? { openRouterProviderRouting: claudeOpenRouterRouting }
                : {}),
              ...(compatEffort
                ? {
                    selectedModelId: params.model,
                    selectedModelEffortSpec: compatEffort.spec,
                    modelEffortSpecs: compatEffort.modelEffortSpecs,
                  }
                : {}),
              turnAbortSignal: abortController.signal,
            })
          : undefined;

    try {
      if (params.adapterId === "claude-code" && !claudeCreds) {
        throw new Error(
          `Anthropic Compat profile "${resolvedAccountId ?? "default"}" chưa được cấu hình hoặc vừa bị xóa.`,
        );
      }
      if (params.adapterId === "codex" && this.taskServices?.openAiCompatService && !openAiCompatCreds) {
        throw new Error(
          `OpenAI Compat profile "${resolvedAccountId ?? "default"}" chưa được cấu hình hoặc vừa bị xóa.`,
        );
      }
      if (shouldClosePreviousAgy) {
        try {
          await this.taskServices?.agyManager?.closeSession(session.id);
        } catch {
          // Closing a stale AGY runtime should never block switching to the new provider
        }
        this.taskServices?.agyManager?.forgetSession(session.id);
      }

      const consumeUserTurnWakeup = (): string | null =>
        trigger === "user" && this.taskServices?.wakeupDispatcher
          ? this.taskServices.wakeupDispatcher.notifyUserTurn(session.id)
          : null;

      if (params.adapterId === "muse") {
        const project = session.projectId ? this.repo.getProject(session.projectId) : null;
        const sf = this.taskServices?.sfClient;
        const allowedTrigger =
          trigger === "user" || trigger === "subagent";
        if (
          !sf ||
          !project ||
          project.nodeId !== session.nodeId ||
          !project.path.trim() ||
          !allowedTrigger
        ) {
          throw Error("Muse cần chạy trong một project có thư mục riêng.");
        }
        const isMuseSandbox =
          session.sessionType !== "sub" && params.permissionMode === "acceptEdits";
        const writable = isMuseSandbox;
        const museSvc = this.taskServices?.museService ?? getDefaultMuseService();
        const sameMuseOwner =
          session.externalSessionAdapterId === "muse" &&
          (!ownerAccountId || !resolvedAccountId || ownerAccountId === resolvedAccountId);
        const initialMuseThreadId = sameMuseOwner ? externalSessionId : undefined;
        const cacheAccountKey = resolvedAccountId ?? "default";
        const cached = initialMuseThreadId
          ? this.museThreadContextCache.get(session.id)
          : undefined;
        const cacheMatchesThread = Boolean(
          cached && cached.accountId === cacheAccountKey && cached.threadId === initialMuseThreadId,
        );
        const forceResync = Boolean(cacheMatchesThread && cached!.needsFullResync);
        const prevRulesFp = cacheMatchesThread ? cached!.mandatoryRulesFp : undefined;
        const prevWorkspaceFp = cacheMatchesThread ? cached!.workspaceContextFp : undefined;
        const prevMcpFp = cacheMatchesThread ? cached!.mcpFp : undefined;
        const prevSystemPromptFp = cacheMatchesThread ? cached!.systemPromptFp : undefined;
        const prevModeInstructionFp =
          cacheMatchesThread && !forceResync ? cached!.modeInstructionFp : undefined;
        const hadPartialRules = Boolean(cacheMatchesThread && cached!.partialMandatoryRules);
        const stored = loadStoredConfig();
        const museNodeOverride = session.nodeId ? stored.nodeOverrides?.[session.nodeId] : undefined;
        const museEffectiveSystemPrompt = resolveEffectiveSystemPrompt({
          globalSystemPrompt: params.globalSystemPrompt,
          nodeOverride: museNodeOverride,
          project,
        });
        const museSysPayload = formatMuseSystemPromptPayload(
          museEffectiveSystemPrompt,
          this.obs?.redactContext,
        );
        if (museSysPayload.truncated) {
          this.obs?.bus.warn(
            "agent",
            "muse.system_prompt_truncated",
            `Effective system prompt exceeded ${MAX_MUSE_SYSTEM_PROMPT_CHARS} chars and was truncated for Muse.`,
            { traceId, sessionId: session.id, turnId, adapterId: params.adapterId },
          );
        }
        const museSystemPromptFp = museSysPayload.fingerprint;
        const museSystemPromptClearNotice =
          "[SYSTEM INSTRUCTIONS UPDATE]\nPreviously supplied custom system instructions have been cleared. Do not apply previous custom system instructions unless re-supplied.";
        const museSystemPromptRemoved = Boolean(
          !museSystemPromptFp && (prevSystemPromptFp || (forceResync && initialMuseThreadId)),
        );
        const museWidgetsAvailable = Boolean(
          session.sessionType !== "sub" &&
            museSvc?.hasWidgetMcp() &&
            isBuiltinMcpEnabled(stored, "studio_widgets"),
        );
        const museTodosAvailable = Boolean(
          museSvc?.hasTodoMcp() && isBuiltinMcpEnabled(stored, "studio_todo"),
        );
        const museConversationsAvailable = Boolean(
          museSvc?.hasConversationsMcp() && isBuiltinMcpEnabled(stored, "studio_conversations"),
        );
        const museTasksAvailable = Boolean(
          museSvc?.hasTaskMcp() && isBuiltinMcpEnabled(stored, "studio_tasks"),
        );
        const museExtMcpAvailable = Boolean(museSvc?.hasExtMcpProxy());
        const museNodeRecord = session.nodeId
          ? await sf.getNode(session.nodeId).catch(() => null)
          : null;
        const museNodeName = museNodeRecord?.name ?? session.nodeId ?? undefined;
        const museNodePlatform = museNodeRecord?.platform ?? museNodeRecord?.os ?? null;
        const museWorkDir = fs.existsSync(session.workDir) ? session.workDir : "";
        let usedFreshMuseThread = !initialMuseThreadId;
        let museExt: Awaited<ReturnType<typeof resolveMuseSkillContext>> | null = null;
        let museMcp: Awaited<ReturnType<typeof resolveMuseMcpContext>> | null = null;
        try {
          museExt = await resolveMuseSkillContext({
            prompt: params.prompt,
            projectTarget: {
              kind: "remote",
              nodeId: session.nodeId!,
              projectPath: project.path,
              projectId: project.id,
            },
            stored,
            sfClient: sf,
            redactContext: this.obs?.redactContext,
            widgetsAvailable: museWidgetsAvailable,
            todosAvailable: museTodosAvailable,
            previousMandatoryRulesFingerprint: prevRulesFp,
            previousWorkspaceContextFingerprint: prevWorkspaceFp,
            hadPriorPartialMandatoryRules: hadPartialRules,
            forceRefresh: true,
            writable,
            sandboxExec: isMuseSandbox,
            isSubagent: session.sessionType === "sub",
            signal: abortController.signal,
          });
          if (museExt.projectSkillsError) {
            this.obs?.bus.warn(
              "agent",
              "muse.skills_scan_failed",
              `Failed to scan project .agents skills for Muse: ${museExt.projectSkillsError}`,
              { traceId, sessionId: session.id, turnId, adapterId: params.adapterId },
            );
          }
        } catch (extErr) {
          this.obs?.bus.warn(
            "agent",
            "muse.skills_resolve_failed",
            `Muse skill context resolution failed: ${extErr instanceof Error ? extErr.message : String(extErr)}`,
            { traceId, sessionId: session.id, turnId, adapterId: params.adapterId },
          );
        }
        try {
          museMcp = await resolveMuseMcpContext({
            prompt: params.prompt,
            projectTarget: {
              kind: "remote",
              nodeId: session.nodeId!,
              projectPath: project.path,
              projectId: project.id,
            },
            nodeId: session.nodeId ?? undefined,
            stored,
            sfClient: sf,
            redactContext: this.obs?.redactContext,
            signal: abortController.signal,
            previousMcpFingerprint: prevMcpFp,
            conversationsAvailable: museConversationsAvailable,
            todoAvailable: museTodosAvailable,
            widgetsAvailable: museWidgetsAvailable,
            tasksAvailable: museTasksAvailable,
            extMcpAvailable: museExtMcpAvailable,
            writable,
            isSubagent: session.sessionType === "sub",
          });
          if (museMcp.projectMcpError) {
            this.obs?.bus.warn(
              "agent",
              "muse.mcp_scan_failed",
              `Failed to resolve project MCP config for Muse: ${museMcp.projectMcpError}`,
              { traceId, sessionId: session.id, turnId, adapterId: params.adapterId },
            );
          }
        } catch (mcpErr) {
          this.obs?.bus.warn(
            "agent",
            "muse.mcp_resolve_failed",
            `Muse MCP context resolution failed: ${mcpErr instanceof Error ? mcpErr.message : String(mcpErr)}`,
            { traceId, sessionId: session.id, turnId, adapterId: params.adapterId },
          );
        }
        const museTodosContext = formatActiveTodosTurnBlock(
          this.repo.listSessionTodos(session.id),
          { mode: museTodosAvailable ? "muse" : "readonly" },
        );
        let museHandoverContext: string | undefined;
        if (!initialMuseThreadId) {
          const museCompaction = this.repo.getSessionCompactionState(session.id);
          if (museCompaction?.summary?.trim()) {
            usedPendingCompaction = true;
            const isSwitchHandover = museCompaction.handoverKind === "switch";
            const isRevertHandover = museCompaction.handoverKind === "revert";
            const header = isSwitchHandover
              ? "[CONVERSATION CONTEXT HANDOVER AFTER ACCOUNT/PROVIDER SWITCH]"
              : isRevertHandover
                ? "[CONVERSATION CONTEXT HANDOVER AFTER REVERT]"
                : "[COMPACTED CONTEXT HANDOVER FROM PREVIOUS TURNS]";
            museHandoverContext = `${header}\n${museCompaction.summary.trim()}`;
          }
        }
        let sentWorkspaceContext = false;
        let sentMcpContext = false;
        let sentSystemPrompt = false;
        let museSendAttempted = false;
        const absorbedWakeup = abortController.signal.aborted
          ? null
          : consumeUserTurnWakeup();
        let musePrompt = params.prompt;
        if (absorbedWakeup) {
          const userBody = params.prompt.trim()
            ? params.prompt
            : params.attachedContext && params.attachedContext.length > 0
              ? "Phân tích các tệp đính kèm giúp mình."
              : "";
          if (userBody) {
            const safeWakeup = redactMuseText(absorbedWakeup, this.obs?.redactContext).text.trim();
            const truncSuffix = "\n…(truncated — call read_subagent for full output)";
            const maxWakeupBudget = Math.min(12_000, Math.max(0, 32_000 - userBody.length - 64));
            if (safeWakeup && maxWakeupBudget >= 120) {
              const clippedWakeup =
                safeWakeup.length > maxWakeupBudget
                  ? `${safeWakeup.slice(0, Math.max(0, maxWakeupBudget - truncSuffix.length))}${truncSuffix}`
                  : safeWakeup;
              musePrompt = `${clippedWakeup}\n\n${userBody}`;
            }
          }
        }
        const invokeMuse = (threadId: string | undefined, handover: string | undefined) => {
          const forceThisInvoke = Boolean(forceResync && threadId);
          const effectiveSystemPromptBlock =
            museSysPayload.block ||
            (threadId && museSystemPromptRemoved ? museSystemPromptClearNotice : "");
          const shouldSendSystemPrompt = Boolean(
            effectiveSystemPromptBlock &&
              (!threadId ||
                forceThisInvoke ||
                museSystemPromptFp !== prevSystemPromptFp ||
                museSystemPromptRemoved),
          );
          const combinedSystemPromptContext = shouldSendSystemPrompt
            ? effectiveSystemPromptBlock
            : "";
          sentSystemPrompt = Boolean(combinedSystemPromptContext);
          const scanCompleteForRules = Boolean(
            museExt &&
              !museExt.projectSkillsError &&
              !museExt.discoveryIncomplete &&
              !museExt.rulesCapped,
          );
          const workspaceEmptyClearNotice =
            forceThisInvoke && museExt && scanCompleteForRules && !museExt.workspaceContext
              ? "[WORKSPACE CONTEXT UPDATE]\nPreviously supplied workspace mandatory rules and skills/rules index have been cleared or disabled. Do not apply previously supplied workspace rules unless re-supplied."
              : "";
          const shouldSendWorkspaceContext = Boolean(
            workspaceEmptyClearNotice ||
              (museExt &&
                museExt.workspaceContext &&
                (!threadId ||
                  forceThisInvoke ||
                  museExt.mandatoryRulesFingerprint !== prevRulesFp ||
                  museExt.rulesRemovedNotice ||
                  museExt.workspaceContextRemovedNotice ||
                  (scanCompleteForRules && museExt.workspaceContextFingerprint !== prevWorkspaceFp) ||
                  (hadPartialRules && scanCompleteForRules))),
          );
          const combinedWorkspaceContext = shouldSendWorkspaceContext
            ? workspaceEmptyClearNotice || museExt!.workspaceContext
            : "";
          sentWorkspaceContext = Boolean(combinedWorkspaceContext);
          const mcpEmptyClearNotice =
            forceThisInvoke && museMcp && !museMcp.projectMcpError && !museMcp.mcpContext
              ? "[AVAILABLE MCP SERVERS UPDATE]\nAll previously listed optional MCP servers have been disabled or removed. Do not call previously listed optional MCP servers unless re-supplied."
              : "";
          const shouldSendMcpContext = Boolean(
            mcpEmptyClearNotice ||
              (museMcp &&
                museMcp.mcpContext &&
                (!threadId ||
                  forceThisInvoke ||
                  museMcp.mcpFingerprint !== prevMcpFp ||
                  museMcp.mcpRemovedNotice)),
          );
          const combinedMcpContext = shouldSendMcpContext
            ? mcpEmptyClearNotice || museMcp!.mcpContext
            : "";
          sentMcpContext = Boolean(combinedMcpContext);
          const museInput = {
            sessionId: session.id,
            turnId,
            turnSeq: storedTurn.seq,
            accountId: resolvedAccountId,
            prompt: musePrompt,
            handoverContext: handover,
            attachedContext: params.attachedContext,
            base: project.path,
            projectId: project.id,
            projectName: project.name,
            workDir: museWorkDir,
            nodeName: museNodeName,
            nodePlatform: museNodePlatform,
            permissionMode: params.permissionMode,
            systemPromptContext: combinedSystemPromptContext || undefined,
            fullSystemPromptContext: museSysPayload.block || undefined,
            previousModeInstructionFingerprint:
              threadId && !forceThisInvoke ? prevModeInstructionFp : undefined,
            workspaceSkillsContext: combinedWorkspaceContext || undefined,
            fullWorkspaceSkillsContext: museExt?.workspaceContext || undefined,
            activatedSkillsContext: museExt?.activatedSkillsContext || undefined,
            mcpContext: combinedMcpContext || undefined,
            fullMcpContext: museMcp?.mcpContext || undefined,
            activatedMcpContext: museMcp?.activatedMcpContext || undefined,
            todosContext: museTodosContext || undefined,
            mcpBridgeServers: museMcp?.bridgeServers ?? undefined,
            allowedExternalMcpNames: museMcp?.activatedExternalServerNames ?? undefined,
            includeTasksMcp: museTasksAvailable,
            externalSessionId: threadId,
            node: session.nodeId!,
            sf,
            emit: adapterEmit,
            signal: abortController.signal,
            writable,
            autoApproveWrites: isMuseSandbox,
            sandboxExec: isMuseSandbox,
            isSubagent: session.sessionType === "sub",
            isAutoWakeup: trigger !== "user",
            redactPromptInsteadOfThrow: trigger === "subagent",
            requestSessionTitle: Boolean(museTitlePlaceholder),
            onSendStarted: () => {
              museSendAttempted = true;
            },
            // Always wired (not just the first-turn placeholder) so
            // studio_set_title can rename later; a manual rename locks the
            // title and wins over the agent.
            onSessionTitle:
              session.sessionType !== "sub" && !session.hqRole
              ? (rawTitle: string) => {
                  const title = rawTitle.replace(/\s+/g, " ").trim().slice(0, 80);
                  if (!title || this.shuttingDown || this.deletingSessions.has(session.id)) return false;
                  try {
                    const current = this.repo.getSession(session.id);
                    if (!current || current.archived || current.titleLocked) {
                      return false;
                    }
                    if (current.title === title) return true;
                    const now = Date.now();
                    this.repo.updateSession(session.id, { title });
                    this.broadcast({
                      type: "session_updated",
                      sessionId: session.id,
                      title,
                      updatedAt: now,
                      lastMessageAt: current.lastMessageAt,
                    });
                    this.obs?.bus.info(
                      "agent",
                      "session.title_generated",
                      `Auto-title via muse inline tag: ${title}`,
                      { sessionId: session.id, data: { adapterId: "muse", titleChars: title.length } },
                    );
                    return true;
                  } catch {
                    return false;
                  }
                }
              : undefined,
            onSlotAcquired: () => {
              if (rt.status !== "running") {
                rt.statusNote = undefined;
                emitSequenced({ type: "turn_status", sessionId: session.id, turnId, status: "running" });
                if (session.sessionType === "sub") {
                  this.taskServices?.subagentManager?.onSubagentStateChanged(session);
                }
              }
            },
          };
          return museSvc ? museSvc.runTurn(museInput) : runMuse(museInput);
        };
        let museRes:
          | {
              threadId: string | null;
              modeInstructionFingerprint?: string;
              anchorCandidate?: MuseTurnAnchorCandidate | null;
              unfinishedBgWork?: boolean;
            }
          | undefined;
        if (abortController.signal.aborted) {
          aborted = true;
        } else {
        try {
          museRes = await invokeMuse(initialMuseThreadId, museHandoverContext);
        } catch (err) {
          if (
            !(err instanceof MuseThreadNotFoundError) ||
            !initialMuseThreadId ||
            abortController.signal.aborted
          ) {
            if (museSendAttempted) {
              if (cacheMatchesThread && cached) {
                cached.needsFullResync = true;
              } else if (initialMuseThreadId) {
                this.museThreadContextCache.set(session.id, {
                  accountId: cacheAccountKey,
                  threadId: initialMuseThreadId,
                  partialMandatoryRules: false,
                  needsFullResync: true,
                });
              }
            }
            throw err;
          }
          // Upstream thread vanished before prompt was sent: build sanitized handover & retry once.
          this.repo.deactivateMuseTurnAnchorsForSession(session.id);
          this.taskServices?.museService?.invalidateSettledTurnAnchors(undefined, {
            studioSessionId: session.id,
          });
          const detailForHandover = this.repo.getSessionWithTurns(session.id);
          const priorTurns = detailForHandover
            ? {
                ...detailForHandover,
                turns: detailForHandover.turns.filter(
                  (t) =>
                    t.id !== turnId &&
                    !(t.status === "error" && !t.text.trim() && t.tools.length === 0),
                ),
              }
            : null;
          let retryHandover = museHandoverContext;
          if (priorTurns && priorTurns.turns.length > 0) {
            const summary = buildCompactInputTranscript(priorTurns, {
              maxChars: handoverBudgetForModel(params.model),
              redactContext: this.obs?.redactContext,
            });
            const lastPriorSeq = priorTurns.turns[priorTurns.turns.length - 1]!.seq;
            this.repo.setSessionCompaction(session.id, {
              summary,
              archivePath: null,
              compactedAt: Date.now(),
              compactedUpToSeq: lastPriorSeq,
              resetExternalSessionId: true,
              handoverKind: "switch",
            });
            usedPendingCompaction = true;
            retryHandover = `[CONVERSATION CONTEXT HANDOVER AFTER EXPIRED THREAD]\n${summary}`;
          } else {
            this.repo.updateSession(session.id, {
              externalSessionId: null,
              externalSessionAdapterId: null,
              externalSessionAccountId: null,
            });
          }
          nextExternalSessionId = undefined;
          usedFreshMuseThread = true;
          this.museThreadContextCache.delete(session.id);
          museRes = await invokeMuse(undefined, retryHandover);
        }
        const finalThreadId = museRes?.threadId ?? initialMuseThreadId ?? "";
        if (!finalThreadId) {
          this.museThreadContextCache.delete(session.id);
        } else {
          const nextCache =
            cacheMatchesThread && !usedFreshMuseThread && cached
              ? { ...cached, threadId: finalThreadId, needsFullResync: false }
              : {
                  accountId: cacheAccountKey,
                  threadId: finalThreadId,
                  partialMandatoryRules: false,
                  needsFullResync: false,
                };
          if (museExt) {
            const scanCompleteForRules =
              !museExt.projectSkillsError &&
              !museExt.discoveryIncomplete &&
              !museExt.rulesCapped;
            if (
              scanCompleteForRules &&
              museExt.mandatoryRulesIncluded &&
              (sentWorkspaceContext ||
                (!museExt.mandatoryRulesFingerprint && !prevRulesFp && !hadPartialRules))
            ) {
              nextCache.mandatoryRulesFp = museExt.mandatoryRulesFingerprint;
              nextCache.partialMandatoryRules = false;
            } else if (sentWorkspaceContext && museExt.mandatoryRulesFingerprint) {
              // Keep authoritative fingerprint unchanged, but mark thread as carrying partial mandatory rules
              // so the next complete scan forces resync or emits [MANDATORY RULES UPDATE].
              nextCache.partialMandatoryRules = true;
            } else if (usedFreshMuseThread && !museExt.mandatoryRulesFingerprint) {
              delete nextCache.mandatoryRulesFp;
              nextCache.partialMandatoryRules = false;
            }
            if (scanCompleteForRules) {
              if (sentWorkspaceContext && museExt.workspaceContextFingerprint) {
                nextCache.workspaceContextFp = museExt.workspaceContextFingerprint;
              } else if (
                (sentWorkspaceContext && !museExt.workspaceContextFingerprint) ||
                (usedFreshMuseThread && !museExt.workspaceContextFingerprint)
              ) {
                delete nextCache.workspaceContextFp;
              }
            }
          }
          if (museMcp && !museMcp.projectMcpError) {
            if (sentMcpContext && museMcp.mcpFingerprint) {
              nextCache.mcpFp = museMcp.mcpFingerprint;
            } else if (
              (sentMcpContext && !museMcp.mcpFingerprint) ||
              (usedFreshMuseThread && !museMcp.mcpFingerprint)
            ) {
              delete nextCache.mcpFp;
            }
          }
          if (sentSystemPrompt && museSystemPromptFp) {
            nextCache.systemPromptFp = museSystemPromptFp;
          } else if (
            (sentSystemPrompt && !museSystemPromptFp) ||
            (usedFreshMuseThread && !museSystemPromptFp)
          ) {
            delete nextCache.systemPromptFp;
          }
          if (museRes?.modeInstructionFingerprint) {
            nextCache.modeInstructionFp = museRes.modeInstructionFingerprint;
          }
          this.museThreadContextCache.set(session.id, nextCache);
        }
        if (museRes?.threadId) nextExternalSessionId = museRes.threadId;
        if (museRes?.anchorCandidate) museAnchorCandidate = museRes.anchorCandidate;
        }
      } else if (isNodeThinClientAgy) {
        const agyManager = this.taskServices?.agyManager;
        if (!agyManager) {
          throw new Error("Antigravity ACP runtime manager is not initialized.");
        }
        const project = session.projectId ? this.repo.getProject(session.projectId) : null;
        const nodeProjectPath =
          session.nodeId && project && project.nodeId === session.nodeId ? project.path : "";
        if (abortController.signal.aborted) {
          aborted = true;
        } else {
          const absorbedWakeup = consumeUserTurnWakeup();
          const thinCompaction = this.repo.getSessionCompactionState(session.id);
          let thinPrompt = absorbedWakeup
            ? params.prompt.trim()
              ? `${absorbedWakeup}\n\n${params.prompt}`
              : absorbedWakeup
            : params.prompt;
          if (!externalSessionId && thinCompaction?.summary) {
            usedPendingCompaction = true;
            const isSwitchHandover = thinCompaction.handoverKind === "switch";
            const isRevertHandover = thinCompaction.handoverKind === "revert";
            const header = isSwitchHandover
              ? "[CONVERSATION CONTEXT HANDOVER AFTER PROVIDER SWITCH]"
              : isRevertHandover
                ? "[CONVERSATION CONTEXT HANDOVER AFTER REVERT]"
                : "[COMPACTED CONTEXT HANDOVER FROM PREVIOUS TURNS]";
            thinPrompt = [header, thinCompaction.summary.trim(), "", "[NEW USER MESSAGE]", thinPrompt].join(
              "\n",
            );
          }
          const result = await agyManager.runTurn({
            sessionId: session.id,
            turnId,
            nodeId: session.nodeId!,
            projectPath: nodeProjectPath,
            prompt: thinPrompt,
            model: params.model,
            thinkingLevel: resolvedThinkingLevel,
            permissionMode: params.permissionMode,
            externalSessionId,
            attachedContext: params.attachedContext,
            onExternalSessionId: (extId) => {
              if (!extId || extId === nextExternalSessionId) return;
              nextExternalSessionId = extId;
              if (!this.deletingSessions.has(session.id)) {
                try {
                  this.repo.updateSession(session.id, {
                    externalSessionId: extId,
                    externalSessionAdapterId: params.adapterId,
                    externalSessionAccountId: resolvedAccountId ?? null,
                  });
                } catch {
                  // ignore if session removed concurrently
                }
              }
            },
            emit: adapterEmit,
            signal: abortController.signal,
          });
          aborted = Boolean(result.aborted) || abortController.signal.aborted;
          if (result.externalSessionId) {
            nextExternalSessionId = result.externalSessionId;
          }
        }
      } else {
      const useHubMcp =
        isCodexHubAdapter(params.adapterId) || isHubAgyAcp || params.adapterId === "claude-code";
      release = this.registry.concurrency
        ? await this.registry.concurrency.acquire(params.adapterId, abortController.signal)
        : await this.registry.semaphore.acquire(abortController.signal);

      if (rt.status !== "running") {
        rt.statusNote = undefined;
        emitSequenced({
          type: "turn_status",
          sessionId: session.id,
          turnId,
          status: "running",
        });
        if (session.sessionType === "sub") {
          this.taskServices?.subagentManager?.onSubagentStateChanged(session);
        }
        this.obs?.bus.info("agent", "turn.start", `Turn #${storedTurn.seq} acquired concurrency slot`, {
          traceId,
          sessionId: session.id,
          turnId,
          adapterId: params.adapterId,
        });
      }

      const project = session.projectId ? this.repo.getProject(session.projectId) : null;
      const nodeOverride = session.nodeId
        ? loadStoredConfig().nodeOverrides?.[session.nodeId]
        : undefined;
      const baseSystemPrompt = resolveEffectiveSystemPrompt({
        globalSystemPrompt: params.globalSystemPrompt,
        nodeOverride,
        project,
      });

      const nodeProjectPath =
        session.nodeId && project && project.nodeId === session.nodeId ? project.path : "";
      const nodeRecord =
        session.nodeId && this.taskServices?.sfClient
          ? await this.taskServices.sfClient.getNode(session.nodeId).catch(() => null)
          : null;
      const resolvedNodeName = nodeRecord?.name ?? session.nodeId ?? undefined;
      const resolvedNodePlatform = nodeRecord?.platform ?? nodeRecord?.os ?? null;
      const obs = this.obs;
      if (obs?.getNativeProxy && (params.adapterId === "codex-openai" || isHubAgyAcp)) {
        observeNativeVpn(obs.getNativeProxy().url, session.nodeId ?? undefined, resolvedNodeName, vpn => {
          obs.bus.log({
            level: vpn.status === "Connected" ? "info" : "warn",
            subsystem: "agent", event: "vpn.egress", traceId, turnId,
            sessionId: session.id, adapterId: params.adapterId,
            durationMs: vpn.latencyMs,
            summary: ["VPN probe", vpn.status, vpn.node, vpn.egressIp, vpn.protocol].filter(Boolean).join(" · "),
            data: { ...vpn },
          });
        });
      }

      const projectTarget: SkillProjectTarget | undefined =
        session.nodeId && project && project.nodeId === session.nodeId
          ? {
              kind: "remote",
              nodeId: session.nodeId,
              projectPath: nodeProjectPath,
              nodeName: resolvedNodeName,
              projectId: project.id,
            }
          : !session.nodeId && project?.path && fs.existsSync(project.path)
            ? { kind: "local", workDir: project.path, projectId: project.id }
            : !session.nodeId && workDir && fs.existsSync(workDir)
              ? { kind: "local", workDir, projectId: project?.id }
              : undefined;

      const isMuseOriginatedSubagent = (() => {
        if (session.sessionType !== "sub" || !session.parentSessionId) return false;
        const parentSession = this.repo.getSession(session.parentSessionId);
        const parentTurn = session.parentTurnId
          ? this.repo.getTurnById(session.parentSessionId, session.parentTurnId)
          : null;
        if (parentTurn?.adapterId === "muse" || parentSession?.adapterId === "muse") {
          return true;
        }
        const activeParent = this.activeTurns.get(session.parentSessionId);
        return activeParent?.adapterId === "muse";
      })();
      const isHqChief = session.hqRole === "chief";
      const isHqSystemRole =
        session.hqRole === "chief" || session.hqRole === "lead" || session.hqRole === "devops";
      const availableBuiltins: string[] = [];
      if (useHubMcp && !isHqChief && this.taskServices?.mcpServer) {
        availableBuiltins.push("studio_tasks");
      }
      if (useHubMcp && !isHqChief && session.nodeId && this.taskServices?.nodeMcpServer) {
        availableBuiltins.push("studio_node");
      }
      if (useHubMcp && !isHqChief && this.taskServices?.conversationsMcpServer) {
        availableBuiltins.push("studio_conversations");
      }
      if (useHubMcp && !isHqChief && this.taskServices?.subagentMcpServer) {
        availableBuiltins.push("studio_subagent");
      }
      if (useHubMcp && this.taskServices?.todoMcpServer) {
        availableBuiltins.push("studio_todo");
      }
      if (useHubMcp && session.sessionType !== "sub" && this.taskServices?.widgetMcpServer) {
        availableBuiltins.push("studio_widgets");
      }
      if (useHubMcp && this.taskServices?.skillsMcpServer) {
        availableBuiltins.push("studio_skills");
      }
      const forceEagerBuiltins: string[] =
        session.sessionType === "sub" ? ["studio_subagent"] : [];

      const resolvedExt = await resolveTurnExtensions({
        prompt: params.prompt,
        projectTarget,
        nodeId: session.nodeId ?? undefined,
        stored: loadStoredConfig(),
        sfClient: this.taskServices?.sfClient,
        signal: rt.abortController.signal,
        availableBuiltins,
        forceEagerBuiltins,
        lazyBridgeAvailable: Boolean(useHubMcp && this.taskServices?.extMcpProxy),
        excludeStudioSf: isMuseOriginatedSubagent || isHqChief,
      });
      if (isMuseOriginatedSubagent || isHqChief) {
        resolvedExt.mcpServers = resolvedExt.mcpServers.filter(
          (s) => s.name.trim().toLowerCase() !== "studio_sf",
        );
      }

      const hasLazyBridge = Boolean(useHubMcp && this.taskServices?.extMcpProxy);
      const isBuiltinActive = (name: string) => resolvedExt.activeBuiltinMcps.includes(name);
      const isBuiltinDisabled = (name: string) => resolvedExt.disabledBuiltinMcps.includes(name);
      const lazyBuiltinMeta = new Map(resolvedExt.lazyBuiltinMcps.map((b) => [b.name, b]));
      const lazyBuiltins: import("@studio/protocol").McpServerRuntimeConfig[] = [];
      const pushLazyBuiltin = (name: string, url: string, bearerToken: string) => {
        const meta = lazyBuiltinMeta.get(name);
        if (!meta) return;
        lazyBuiltins.push({
          name: meta.name,
          transport: "http",
          enabledForTurn: false,
          runOn: "hub",
          scope: "global",
          source: "builtin",
          alias: meta.alias,
          description: meta.description,
          instructions: meta.instructions,
          url,
          headers: { Authorization: `Bearer ${bearerToken}` },
          cachedTools: meta.cachedTools,
        });
      };

      if (useHubMcp && this.taskServices?.mcpServer && !isBuiltinDisabled("studio_tasks")) {
        const canEager = isBuiltinActive("studio_tasks");
        const canLazy = hasLazyBridge && lazyBuiltinMeta.has("studio_tasks");
        if (canEager || canLazy) {
          const taskCfg = this.taskServices.mcpServer.registerTurnToken({
            sessionId: session.id,
            turnId,
            workDir,
            permissionMode: params.permissionMode,
            nodeId: session.nodeId,
            nodeName: resolvedNodeName,
            nodePlatform: resolvedNodePlatform,
            nodeProjectPath,
            turnGate: rt.toolGate,
          });
          if (canEager) {
            taskMcp = taskCfg;
          } else {
            lazyTaskMcp = taskCfg;
            pushLazyBuiltin("studio_tasks", taskCfg.url, taskCfg.bearerToken);
          }
        }
      }

      if (
        session.nodeId &&
        useHubMcp &&
        this.taskServices?.nodeMcpServer &&
        !isBuiltinDisabled("studio_node")
      ) {
        const canEager = isBuiltinActive("studio_node");
        const canLazy = hasLazyBridge && lazyBuiltinMeta.has("studio_node");
        if (canEager || canLazy) {
          let modelSupportsVision = true;
          if (params.adapterId === "codex-openai") {
            modelSupportsVision =
              this.taskServices.codexOpenAiService?.getModelSupportsVision(
                params.model,
                resolvedAccountId,
              ) ?? true;
          } else if (params.adapterId === "agy-acp" || params.adapterId === "claude-code") {
            modelSupportsVision = true;
          } else {
            const catalogModel = TOKEN_PLAN_MODELS.find((m) => m.id === params.model);
            modelSupportsVision = catalogModel
              ? catalogModel.capabilities.includes("vision")
              : true;
          }
          const nodeCfg = this.taskServices.nodeMcpServer.registerTurnToken({
            editTrace,
            sessionId: session.id,
            turnId,
            nodeId: session.nodeId,
            nodeName: resolvedNodeName ?? session.nodeId,
            nodePlatform: resolvedNodePlatform,
            projectPath: nodeProjectPath,
            permissionMode: params.permissionMode,
            modelSupportsVision,
            abortSignal: rt.mcpAbortController.signal,
            turnGate: rt.toolGate,
          });
          if (canEager) {
            nodeMcp = nodeCfg;
          } else {
            lazyNodeMcp = nodeCfg;
            pushLazyBuiltin("studio_node", nodeCfg.url, nodeCfg.bearerToken);
          }
        }
      }

      if (
        useHubMcp &&
        this.taskServices?.conversationsMcpServer &&
        !isBuiltinDisabled("studio_conversations")
      ) {
        const canEager =
          isBuiltinActive("studio_conversations") || session.hqRole === "devops";
        const canLazy = hasLazyBridge && lazyBuiltinMeta.has("studio_conversations");
        if (canEager || canLazy) {
          const convCfg = this.taskServices.conversationsMcpServer.registerTurnToken({
            sessionId: session.id,
            turnId,
            // No scopedProjectId: conversation reads are cross-project
            // (read-only, redacted), including Muse-originated subagents.
            turnGate: rt.toolGate,
          });
          if (canEager) {
            conversationsMcp = convCfg;
          } else {
            lazyConversationsMcp = convCfg;
            pushLazyBuiltin("studio_conversations", convCfg.url, convCfg.bearerToken);
          }
        }
      }

      if (
        useHubMcp &&
        this.taskServices?.subagentMcpServer &&
        !isBuiltinDisabled("studio_subagent")
      ) {
        const canEager = isBuiltinActive("studio_subagent") || session.sessionType === "sub";
        const canLazy = !canEager && hasLazyBridge && lazyBuiltinMeta.has("studio_subagent");
        if (canEager || canLazy) {
          const subCfg = this.taskServices.subagentMcpServer.registerTurnToken({
            sessionId: session.id,
            turnId,
            sessionType: session.sessionType ?? "main",
            parentSessionId: session.parentSessionId ?? null,
            subagentRole: session.subagentRole ?? null,
            permissionMode: params.permissionMode,
            abortSignal: rt.mcpAbortController.signal,
            turnGate: rt.toolGate,
          });
          if (canEager) {
            subagentMcp = subCfg;
          } else {
            lazySubagentMcp = subCfg;
            pushLazyBuiltin("studio_subagent", subCfg.url, subCfg.bearerToken);
          }
        }
      }

      if (
        useHubMcp &&
        this.taskServices?.todoMcpServer &&
        !isBuiltinDisabled("studio_todo")
      ) {
        const canEager = isBuiltinActive("studio_todo");
        const canLazy = hasLazyBridge && lazyBuiltinMeta.has("studio_todo");
        if (canEager || canLazy) {
          const todoCfg = this.taskServices.todoMcpServer.registerTurnToken({
            sessionId: session.id,
            turnId,
            turnSeq: storedTurn.seq,
            turnGate: rt.toolGate,
          });
          if (canEager) {
            todoMcp = todoCfg;
          } else {
            lazyTodoMcp = todoCfg;
            pushLazyBuiltin("studio_todo", todoCfg.url, todoCfg.bearerToken);
          }
        }
      }

      if (
        useHubMcp &&
        session.sessionType !== "sub" &&
        this.taskServices?.widgetMcpServer &&
        !isBuiltinDisabled("studio_widgets")
      ) {
        const canEager = isBuiltinActive("studio_widgets");
        const canLazy = hasLazyBridge && lazyBuiltinMeta.has("studio_widgets");
        if (canEager || canLazy) {
          const widgetCfg = this.taskServices.widgetMcpServer.registerTurnToken({
            sessionId: session.id,
            turnId,
            emitWidget: (widget) => {
              if (abortController.signal.aborted) return;
              emitSequenced({ type: "turn_widget", sessionId: session.id, turnId, widget });
            },
            turnGate: rt.toolGate,
          });
          if (canEager) {
            widgetMcp = widgetCfg;
          } else {
            lazyWidgetMcp = widgetCfg;
            pushLazyBuiltin("studio_widgets", widgetCfg.url, widgetCfg.bearerToken);
          }
        }
      }

      if (
        useHubMcp &&
        this.taskServices?.skillsMcpServer &&
        !isBuiltinDisabled("studio_skills")
      ) {
        const canEager = isBuiltinActive("studio_skills");
        const canLazy = hasLazyBridge && lazyBuiltinMeta.has("studio_skills");
        if (canEager || canLazy) {
          skillsMcpCfg = this.taskServices.skillsMcpServer.registerTurnToken({
            sessionId: session.id,
            turnId,
            projectTarget,
            widgetsAvailable: Boolean(widgetMcp || lazyWidgetMcp),
            todosAvailable: Boolean(todoMcp || lazyTodoMcp),
            abortSignal: rt.mcpAbortController.signal,
            turnGate: rt.toolGate,
          });
          if (canEager) {
            skillsMcpEager = true;
          } else {
            pushLazyBuiltin("studio_skills", skillsMcpCfg.url, skillsMcpCfg.bearerToken);
          }
        }
      }

      if (useHubMcp && this.taskServices?.hqMcpServer) {
        if (isHqSystemRole) {
          hqMcpRole = session.hqRole as HqPersistentRole;
          hqMcp = this.taskServices.hqMcpServer.registerTurnToken({
            role: hqMcpRole,
            sessionId: session.id,
            turnId,
            projectId: session.projectId ?? null,
            nodeId: session.nodeId ?? null,
            permissionMode: params.permissionMode,
            adapterId: params.adapterId,
            turnGate: rt.toolGate,
          });
        } else if (session.sessionType !== "sub" && session.projectId && session.nodeId) {
          hqMcpRole = "caller";
          hqMcp = this.taskServices.hqMcpServer.registerTurnToken({
            role: "caller",
            sessionId: session.id,
            turnId,
            projectId: session.projectId,
            nodeId: session.nodeId,
            permissionMode: params.permissionMode,
            adapterId: params.adapterId,
            turnGate: rt.toolGate,
          });
        }
      }

      if (hasLazyBridge && this.taskServices?.extMcpProxy) {
        extMcp = this.taskServices.extMcpProxy.registerTurnToken({
          sessionId: session.id,
          turnId,
          workDir,
          servers: resolvedExt.mcpServers,
          lazyBuiltins,
          abortSignal: rt.mcpAbortController.signal,
          turnGate: rt.toolGate,
        });
      }

      const effectiveNodeMcp = nodeMcp ?? lazyNodeMcp;
      const nodeMcpMode: "always" | "on-demand" | "disabled" | "unavailable" = isHqChief
        ? "disabled"
        : !session.nodeId
          ? "unavailable"
          : nodeMcp
            ? "always"
            : lazyNodeMcp
              ? "on-demand"
              : isBuiltinDisabled("studio_node")
              ? "disabled"
              : "unavailable";
      const museOriginGuardBlock = (() => {
        if (!isMuseOriginatedSubagent || !session.parentSessionId) return "";
        const recentUserTurns = this.repo.getRecentUserTurns(session.parentSessionId, { limit: 5 });
        return buildMuseOriginSubagentSystemGuard({
          trustedUserTurns: recentUserTurns.map((t) => ({ seq: t.seq, prompt: t.prompt })),
        });
      })();
      const effectiveSystemPrompt = [
        baseSystemPrompt,
        museOriginGuardBlock,
        studioContextPromptBlock({
          session,
          nodeName: effectiveNodeMcp?.nodeName ?? resolvedNodeName,
          nodePlatform: resolvedNodePlatform,
          nodeProjectPath,
          nodeMcpMode,
          adapterId: params.adapterId,
        }),
        taskMcp ? backgroundTasksPromptBlock(Boolean(session.nodeId)) : "",
        nodeMcp
          ? nodeWorkPromptBlock(
              nodeMcp.nodeName,
              nodeProjectPath,
              resolvedNodePlatform,
              params.adapterId,
            )
          : "",
        conversationsMcp ? conversationsPromptBlock() : "",
        subagentMcp ? subagentPromptBlock(session) : "",
        todoMcp ? todoPromptBlock() : "",
        widgetMcp ? widgetPromptBlock() : "",
        skillsMcpEager ? skillsPromptBlock() : "",
        hqMcp && hqMcpRole ? hqPromptBlock(hqMcpRole) : "",
        resolvedExt.systemPromptAddition.trim(),
      ]
        .filter(Boolean)
        .join("\n\n");

      if (resolvedExt.projectSkillsError) {
        this.obs?.bus.warn(
          "agent",
          "extensions.skills_scan_failed",
          `Failed to scan project .agents skills: ${resolvedExt.projectSkillsError}`,
          {
            traceId,
            sessionId: session.id,
            turnId,
            adapterId: params.adapterId,
            data: {
              nodeId: session.nodeId ?? null,
              projectPath: nodeProjectPath || null,
              error: resolvedExt.projectSkillsError,
            },
          },
        );
      }

      if (resolvedExt.projectMcpError) {
        this.obs?.bus.warn(
          "agent",
          "extensions.mcp_scan_failed",
          `Failed to scan project MCP config: ${resolvedExt.projectMcpError}`,
          {
            traceId,
            sessionId: session.id,
            turnId,
            adapterId: params.adapterId,
            data: {
              nodeId: session.nodeId ?? null,
              projectPath: nodeProjectPath || null,
              error: resolvedExt.projectMcpError,
            },
          },
        );
      }

      if (
        resolvedExt.activatedSkills.length > 0 ||
        resolvedExt.mandatoryRules.length > 0 ||
        resolvedExt.indexedSkills.length > 0 ||
        resolvedExt.indexedRules.length > 0 ||
        resolvedExt.activatedMcpServers.length > 0 ||
        resolvedExt.lazyMcpServers.length > 0
      ) {
        this.obs?.bus.info(
          "agent",
          "extensions.resolved",
          `Activated skills=[${resolvedExt.activatedSkills.join(",") || "none"}] mandatoryRules=[${resolvedExt.mandatoryRules.join(",") || "none"}] indexedSkills=${resolvedExt.indexedSkills.length} indexedRules=${resolvedExt.indexedRules.length} mcp=[${resolvedExt.activatedMcpServers.join(",") || "none"}] lazyMcp=[${resolvedExt.lazyMcpServers.join(",") || "none"}]`,
          {
            traceId,
            sessionId: session.id,
            turnId,
            adapterId: params.adapterId,
            data: {
              activatedSkills: resolvedExt.activatedSkills,
              explicitlyInvokedSkills: resolvedExt.explicitlyInvokedSkills,
              mandatoryRules: resolvedExt.mandatoryRules,
              indexedSkills: resolvedExt.indexedSkills,
              indexedRules: resolvedExt.indexedRules,
              activatedMcpServers: resolvedExt.activatedMcpServers,
              lazyMcpServers: resolvedExt.lazyMcpServers,
              requestedMcpTools: resolvedExt.requestedMcpTools,
            },
          },
        );
      }

      const absorbedWakeup = consumeUserTurnWakeup();

      const compaction = this.repo.getSessionCompactionState(session.id);
      const turnExtensionPrefix = resolvedExt.turnPromptPrefix.trim();
      const activeTodosBlock = formatActiveTodosTurnBlock(
        this.repo.listSessionTodos(session.id),
        {
          mode: todoMcp ? "eager" : lazyTodoMcp ? "lazy" : "readonly",
        },
      );
      const combinedTurnPrefix = [turnExtensionPrefix, activeTodosBlock]
        .filter(Boolean)
        .join("\n\n");
      const userTurnPrompt = combinedTurnPrefix
        ? `${combinedTurnPrefix}\n\n[USER MESSAGE]\n${params.prompt}`
        : params.prompt;
      let adapterPrompt = absorbedWakeup ? `${absorbedWakeup}\n\n${userTurnPrompt}` : userTurnPrompt;
      if (!externalSessionId && compaction?.summary) {
        usedPendingCompaction = true;
        const isSwitchHandover = compaction.handoverKind === "switch";
        const isRevertHandover = compaction.handoverKind === "revert";
        const header = isSwitchHandover
          ? "[CONVERSATION CONTEXT HANDOVER AFTER PROVIDER SWITCH]"
          : isRevertHandover
            ? "[CONVERSATION CONTEXT HANDOVER AFTER REVERT]"
            : "[COMPACTED CONTEXT HANDOVER FROM PREVIOUS TURNS]";
        // Revert/switch handovers must not point the agent at an old compact archive.
        const archiveHint =
          compaction.archivePath && !isRevertHandover && !isSwitchHandover
            ? `\n(Bản archive đầy đủ các turn cũ được lưu tại: ${compaction.archivePath})`
            : "";
        const historyToolHint = taskMcp
          ? "\n(Need full untruncated text or tool details from an earlier turn? Use `studio_tasks:conversation_search` or `studio_tasks:conversation_read_turn`.)"
          : "";
        adapterPrompt = [
          header,
          compaction.summary.trim(),
          archiveHint,
          historyToolHint,
          "",
          "[NEW USER MESSAGE]",
          adapterPrompt,
        ]
          .filter((part) => part !== undefined && part !== "")
          .join("\n");
      }

      let turnAttachedContext = params.attachedContext;
      if (effectiveNodeMcp && turnAttachedContext && turnAttachedContext.length > 0 && this.taskServices?.sfClient) {
        const sf = this.taskServices.sfClient;
        const targetNodeId = session.nodeId!;
        const targetNodeName = nodeRecord?.name ?? targetNodeId;
        turnAttachedContext = await Promise.all(
          turnAttachedContext.map(async (ctx) => {
            if (ctx.kind === "upload") return ctx;
            const scoped = resolveNodeScopedPath(nodeProjectPath, ctx.path, false);
            if (!scoped.ok) {
              return { ...ctx, selection: `(node path rejected: ${scoped.error})` };
            }
            try {
              const res = await sf.fsRequest(
                targetNodeId,
                { op: "read", path: scoped.nodePath },
                15_000,
                rt.abortController.signal,
              );
              let content = res.ok
                ? Buffer.from(res.content_b64 ?? "", "base64").toString("utf8")
                : `(node read failed: ${res.error || "read failed"})`;
              if (res.ok && ctx.startLine && ctx.endLine) {
                content = content.split("\n").slice(ctx.startLine - 1, ctx.endLine).join("\n");
              }
              if (content.length > 200_000) content = content.slice(0, 200_000) + "\n…(truncated)";
              return { ...ctx, path: `node:${targetNodeName}/${scoped.nodePath}`, selection: content };
            } catch (err) {
              return { ...ctx, selection: `(node file unavailable: ${err instanceof Error ? err.message : String(err)})` };
            }
          }),
        );
      }
      if (
        codexTitlePlaceholder &&
        !abortController.signal.aborted &&
        !this.shuttingDown &&
        !this.deletingSessions.has(session.id)
      ) {
        this.maybeGenerateCodexTitle({
          sessionId: session.id,
          placeholderTitle: codexTitlePlaceholder,
          prompt: params.prompt,
          attachedContext: turnAttachedContext,
          accountId: resolvedAccountId,
          sessionModel: params.model,
          workDir: session.workDir,
        });
      }
      if (
        claudeTitlePlaceholder &&
        !abortController.signal.aborted &&
        !this.shuttingDown &&
        !this.deletingSessions.has(session.id)
      ) {
        this.maybeGenerateClaudeTitle({
          sessionId: session.id,
          placeholderTitle: claudeTitlePlaceholder,
          prompt: params.prompt,
          attachedContext: turnAttachedContext,
          accountId: resolvedAccountId,
          sessionModel: params.model,
        });
      }
      if (
        openAiCompatTitlePlaceholder &&
        !abortController.signal.aborted &&
        !this.shuttingDown &&
        !this.deletingSessions.has(session.id)
      ) {
        this.maybeGenerateOpenAiCompatTitle({
          sessionId: session.id,
          placeholderTitle: openAiCompatTitlePlaceholder,
          prompt: params.prompt,
          attachedContext: turnAttachedContext,
          accountId: resolvedAccountId,
          sessionModel: params.model,
        });
      }

      if (abortController.signal.aborted) {
        aborted = true;
      } else if (isHubAgyAcp) {
        const agyManager = this.taskServices?.agyManager;
        if (!agyManager) {
          throw new Error("Antigravity ACP runtime manager is not initialized.");
        }
        const runHubAgy = (extSessId: string | undefined, promptText: string) =>
          agyManager.runTurn({
            sessionId: session.id,
            turnId,
            nodeId: session.nodeId ?? "hub-hq",
            projectPath: nodeProjectPath,
            accountId: resolvedAccountId,
            workDir,
            systemPrompt: effectiveSystemPrompt || undefined,
            nodeMcp,
            taskMcp,
            extMcp,
            conversationsMcp,
            subagentMcp,
            todoMcp,
            widgetMcp,
            skillsMcp: skillsMcpEager ? skillsMcpCfg : undefined,
            hqMcp,
            prompt: promptText,
            model: params.model,
            thinkingLevel: resolvedThinkingLevel,
            permissionMode: params.permissionMode,
            externalSessionId: extSessId,
            attachedContext: turnAttachedContext,
            onExternalSessionId: (extId) => {
              if (!extId || extId === nextExternalSessionId) return;
              nextExternalSessionId = extId;
              if (!this.deletingSessions.has(session.id)) {
                try {
                  this.repo.updateSession(session.id, {
                    externalSessionId: extId,
                    externalSessionAdapterId: params.adapterId,
                    externalSessionAccountId: resolvedAccountId ?? null,
                  });
                } catch {
                  // ignore if session removed concurrently
                }
              }
            },
            emit: adapterEmit,
            signal: abortController.signal,
          });

        let result: import("@studio/protocol").RunTurnResult;
        try {
          result = await runHubAgy(externalSessionId, adapterPrompt);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const canHandoverFallback =
            switchedAccount &&
            !abortController.signal.aborted &&
            /Could not resume native Antigravity session/i.test(msg);
          if (!canHandoverFallback) throw err;
          // Fallback: if switching accounts prevented native resume, persist a switch
          // handover transcript so retries never lose history, then start a fresh thread.
          const detailForHandover = this.repo.getSessionWithTurns(session.id);
          const priorTurns = detailForHandover
            ? {
                ...detailForHandover,
                turns: detailForHandover.turns.filter(
                  (t) =>
                    t.id !== turnId &&
                    !(t.status === "error" && !t.text.trim() && t.tools.length === 0),
                ),
              }
            : null;
          let handoverPrompt = adapterPrompt;
          if (priorTurns && priorTurns.turns.length > 0) {
            const summary = buildCompactInputTranscript(priorTurns, {
              maxChars: handoverBudgetForModel(params.model),
              redactContext: this.obs?.redactContext,
            });
            const lastPriorSeq = priorTurns.turns[priorTurns.turns.length - 1]!.seq;
            this.repo.setSessionCompaction(session.id, {
              summary,
              archivePath: null,
              compactedAt: Date.now(),
              compactedUpToSeq: lastPriorSeq,
              resetExternalSessionId: true,
              handoverKind: "switch",
            });
            usedPendingCompaction = true;
            handoverPrompt = `[CONVERSATION CONTEXT HANDOVER AFTER ACCOUNT SWITCH]\n${summary}\n\n[NEW USER MESSAGE]\n${adapterPrompt}`;
          } else {
            this.repo.updateSession(session.id, {
              externalSessionId: null,
              externalSessionAdapterId: null,
              externalSessionAccountId: null,
            });
          }
          nextExternalSessionId = undefined;
          createdFreshThread = true;
          result = await runHubAgy(undefined, handoverPrompt);
        }
        aborted = Boolean(result.aborted) || abortController.signal.aborted;
        if (result.externalSessionId) {
          nextExternalSessionId = result.externalSessionId;
        }
      } else {
      const adapter = this.registry.get(params.adapterId);
      const codexAccountHome =
        params.adapterId === "codex-openai"
          ? this.taskServices?.codexOpenAiService?.resolveAccountHome(resolvedAccountId)?.codexHome
          : undefined;
      const result = await adapter.runTurn(
        {
          sessionId: session.id,
          turnId,
          prompt: adapterPrompt,
          workspaceRoot: workDir,
          model: params.model,
          thinkingLevel: resolvedThinkingLevel,
          accountId: resolvedAccountId,
          codexHome: codexAccountHome,
          claudeCodeConfig: claudeCreds,
          openaiCompatConfig: openAiCompatCreds,
          apiKey: effectiveTokenPlanKey,
          permissionMode: params.permissionMode,
          systemPrompt: effectiveSystemPrompt || undefined,
          externalSessionId: adapter.supportsResume ? externalSessionId : undefined,
          onExternalSessionId: (extId) => {
            if (!adapter.supportsResume || !extId || extId === nextExternalSessionId) return;
            nextExternalSessionId = extId;
            if (!this.deletingSessions.has(session.id)) {
              try {
                this.repo.updateSession(session.id, {
                  externalSessionId: extId,
                  externalSessionAdapterId: params.adapterId,
                  externalSessionAccountId: resolvedAccountId ?? null,
                });
              } catch {
                // ignore if session removed concurrently
              }
            }
          },
          onSessionTitle: (rawTitle) => {
            const title = rawTitle.replace(/\s+/g, " ").trim().slice(0, 80);
            if (!title || this.deletingSessions.has(session.id)) return;
            try {
              const current = this.repo.getSession(session.id);
              if (!current || !canAutoUpdateSessionTitle(current) || current.title === title) return;
              const now = Date.now();
              this.repo.updateSession(session.id, { title });
              this.broadcast({
                type: "session_updated",
                sessionId: session.id,
                title,
                updatedAt: now,
                lastMessageAt: current.lastMessageAt,
              });
            } catch {
              // ignore if session removed concurrently
            }
          },
          attachedContext: turnAttachedContext,
          proxyConfig,
          taskMcp,
          nodeMcp,
          extMcp,
          conversationsMcp,
          subagentMcp,
          todoMcp,
          widgetMcp,
          skillsMcp: skillsMcpEager ? skillsMcpCfg : undefined,
          hqMcp,
          mcpServers: resolvedExt.mcpServers,
        },
        adapterEmit,
        abortController.signal,
      );

      aborted = Boolean(result.aborted) || abortController.signal.aborted;
      adapterDiagnostics = result.diagnostics;
      // Persist the native thread id even on abort: codex/claude write the user prompt
      // and completed items to their rollout before the process is killed, so resuming
      // keeps full context after Stop / Send-now (verified against codex-cli 0.164.0).
      if (adapter.supportsResume && result.externalSessionId) {
        nextExternalSessionId = result.externalSessionId;
      }
      }
      }
    } catch (err) {
      if (abortController.signal.aborted) {
        aborted = true;
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        emitSequenced({
          type: "error",
          sessionId: session.id,
          turnId,
          code: "ADAPTER_ERROR",
          message: msg,
        });
      }
    } finally {
      release?.();
      const pendingSendNow = rt.pendingSendNow;
      rt.pendingSendNow = undefined;
      rt.toolGate.dispose();
      rt.mcpAbortController.abort();
      if (proxyConfig && this.obs) {
        this.obs.proxy.releaseTurnProxyConfig(proxyConfig.ephemeralToken);
      }
      if (extMcp && this.taskServices?.extMcpProxy) {
        this.taskServices.extMcpProxy.revokeTurnToken(extMcp.bearerToken);
      }
      if (taskMcp && this.taskServices?.mcpServer) {
        this.taskServices.mcpServer.revokeTurnToken(taskMcp.bearerToken);
      }
      if (lazyTaskMcp && this.taskServices?.mcpServer) {
        this.taskServices.mcpServer.revokeTurnToken(lazyTaskMcp.bearerToken);
      }
      if (nodeMcp && this.taskServices?.nodeMcpServer) {
        this.taskServices.nodeMcpServer.revokeTurnToken(nodeMcp.bearerToken);
      }
      if (lazyNodeMcp && this.taskServices?.nodeMcpServer) {
        this.taskServices.nodeMcpServer.revokeTurnToken(lazyNodeMcp.bearerToken);
      }
      if (conversationsMcp && this.taskServices?.conversationsMcpServer) {
        this.taskServices.conversationsMcpServer.revokeTurnToken(conversationsMcp.bearerToken);
      }
      if (lazyConversationsMcp && this.taskServices?.conversationsMcpServer) {
        this.taskServices.conversationsMcpServer.revokeTurnToken(lazyConversationsMcp.bearerToken);
      }
      if (subagentMcp && this.taskServices?.subagentMcpServer) {
        this.taskServices.subagentMcpServer.revokeTurnToken(subagentMcp.bearerToken);
      }
      if (lazySubagentMcp && this.taskServices?.subagentMcpServer) {
        this.taskServices.subagentMcpServer.revokeTurnToken(lazySubagentMcp.bearerToken);
      }
      if (todoMcp && this.taskServices?.todoMcpServer) {
        this.taskServices.todoMcpServer.revokeTurnToken(todoMcp.bearerToken);
      }
      if (lazyTodoMcp && this.taskServices?.todoMcpServer) {
        this.taskServices.todoMcpServer.revokeTurnToken(lazyTodoMcp.bearerToken);
      }
      if (widgetMcp && this.taskServices?.widgetMcpServer) {
        this.taskServices.widgetMcpServer.revokeTurnToken(widgetMcp.bearerToken);
      }
      if (lazyWidgetMcp && this.taskServices?.widgetMcpServer) {
        this.taskServices.widgetMcpServer.revokeTurnToken(lazyWidgetMcp.bearerToken);
      }
      if (skillsMcpCfg && this.taskServices?.skillsMcpServer) {
        this.taskServices.skillsMcpServer.revokeTurnToken(skillsMcpCfg.bearerToken);
      }
      if (hqMcp && this.taskServices?.hqMcpServer) {
        this.taskServices.hqMcpServer.revokeTurnToken(hqMcp.bearerToken);
      }
      if (rt.flushTimer) {
        clearTimeout(rt.flushTimer);
        rt.flushTimer = null;
      }

      const finishedAt = Date.now();
      const durationMs = Math.max(0, finishedAt - startedAt);
      rt.blocks = rt.blocks.map((b) =>
        b.type === "thinking" && b.finishedAt === undefined ? { ...b, finishedAt } : b,
      );
      const finalStatus: TurnStatus = aborted
        ? "aborted"
        : rt.error
          ? "error"
          : "completed";
      const madeProgress =
        rt.text.trim().length > 0 || rt.thinking.trim().length > 0 || rt.tools.length > 0 ||
        rt.blocks.some((b) => b.type === "widget");
      if (
        usedPendingCompaction &&
        createdFreshThread &&
        finalStatus !== "completed" &&
        !madeProgress
      ) {
        // Provider emitted an externalSessionId at thread init, then failed/aborted
        // before producing any progress. Drop the unconfirmed thread ID so the retry
        // re-injects the pending handover context cleanly.
        nextExternalSessionId = undefined;
      }

      if (!this.deletingSessions.has(session.id)) {
        try {
          this.repo.finishTurn(turnId, {
            thinking: rt.thinking,
            text: rt.text,
            tools: rt.tools,
            blocks: rt.blocks,
            permissions: rt.permissions,
            usage: rt.usage,
            error: rt.error,
            status: finalStatus,
            finishedAt,
            durationMs,
          });
          this.repo.updateSession(session.id, {
            externalSessionId: nextExternalSessionId ?? null,
            externalSessionAdapterId: nextExternalSessionId ? params.adapterId : null,
            externalSessionAccountId: nextExternalSessionId ? (resolvedAccountId ?? null) : null,
            lastMessageAt: finishedAt,
          });
          if (
            params.adapterId === "muse" &&
            finalStatus === "completed" &&
            !this.shuttingDown &&
            !this.deletingSessions.has(session.id) &&
            !this.compactingSessions.has(session.id) &&
            museAnchorCandidate &&
            nextExternalSessionId &&
            resolvedAccountId
          ) {
            const savedAnchor = this.repo.upsertMuseTurnAnchor({
              studioTurnId: turnId,
              accountId: resolvedAccountId,
              studioSessionId: session.id,
              threadId: nextExternalSessionId,
              sentUserMsgId: museAnchorCandidate.sentUserMsgId,
              museTurnId: museAnchorCandidate.museTurnId,
              syncedAssistantIds: museAnchorCandidate.syncedAssistantIds,
              assistantFingerprints: museAnchorCandidate.assistantFingerprints,
              syncedMediaKeys: museAnchorCandidate.syncedMediaKeys,
              syncedMediaBytes: museAnchorCandidate.syncedMediaBytes,
            });
            if (savedAnchor) {
              this.taskServices?.museService?.activateSettledTurnAnchor(
                resolvedAccountId,
                savedAnchor,
              );
            }
          }
          if (finalStatus === "completed" && (usedPendingCompaction || Boolean(externalSessionId))) {
            this.repo.clearPendingCompactedSummary(session.id);
          }

          // Fallback adapter_events LLM record when an adapter bypassed the wire proxy (e.g., opencode serve)
          if (this.obs && (rt.text || rt.thinking || rt.usage || rt.error)) {
            const existingProxyReqs = this.obs.store.listLlmRequests({ turnId, limit: 1 });
            if (existingProxyReqs.length === 0) {
              const fallbackId = crypto.randomUUID();
              const fallbackProviderId =
                params.adapterId === "codex"
                  ? openAiCompatCreds?.providerId
                  : params.adapterId === "claude-code"
                    ? claudeCreds?.providerId
                    : undefined;
              const fallbackProfileId =
                params.adapterId === "codex"
                  ? openAiCompatCreds?.profileId
                  : params.adapterId === "claude-code"
                    ? claudeCreds?.profileId
                    : undefined;
              const fallbackBaseUrl =
                params.adapterId === "codex"
                  ? openAiCompatCreds?.baseUrl
                  : params.adapterId === "claude-code"
                    ? claudeCreds?.baseUrl
                    : undefined;
              let fallbackUpstreamOrigin: string | undefined;
              if (fallbackBaseUrl) {
                try {
                  fallbackUpstreamOrigin = new URL(fallbackBaseUrl).origin;
                } catch {
                  // ignore invalid URL
                }
              }
              this.obs.store.createLlmRequest({
                id: fallbackId,
                traceId,
                sessionId: session.id,
                turnId,
                stepIndex: 1,
                adapterId: params.adapterId,
                source: "adapter_events",
                provider: "unknown",
                providerId: fallbackProviderId,
                profileId: fallbackProfileId,
                upstreamOrigin: fallbackUpstreamOrigin,
                authHeaderMode: claudeCreds?.authHeaderMode,
                endpoint: `adapter://${params.adapterId}`,
                requestedModel: params.model,
                streaming: true,
                startedAt,
                nightDiscountActive:
                  (params.adapterId === "codex" &&
                    (!openAiCompatCreds || openAiCompatCreds.providerId === "alibaba")) ||
                  (params.adapterId === "claude-code" &&
                    claudeCreds?.providerId === "alibaba")
                    ? isNightDiscountActive()
                    : false,
                messages: [{ role: "user", content: params.prompt }],
              });
              this.obs.store.finishLlmRequest(fallbackId, {
                status: finalStatus === "completed" ? "completed" : finalStatus === "aborted" ? "aborted" : "error",
                finishedAt,
                durationMs,
                usage: rt.usage,
                toolCallCount: rt.tools.length,
                error: rt.error,
                responsePayload: {
                  thinking: rt.thinking || undefined,
                  text: rt.text || undefined,
                  toolCalls: rt.tools.map((t) => ({ id: t.id, name: t.name, arguments: t.input })),
                },
              });
            }
          }
        } catch {
          // ignore if session was removed concurrently
        }
      }

      const turnMetrics = {
        firstThinkingDeltaMs:
          rt.firstThinkingDeltaAt !== undefined
            ? Math.max(0, rt.firstThinkingDeltaAt - startedAt)
            : undefined,
        firstTextDeltaMs:
          rt.firstTextDeltaAt !== undefined
            ? Math.max(0, rt.firstTextDeltaAt - startedAt)
            : undefined,
        thinkingDeltaCount: rt.thinkingDeltaCount,
        textDeltaCount: rt.textDeltaCount,
        maxTextDeltaChars: rt.maxTextDeltaChars,
        maxTextDeltaGapMs: rt.maxTextDeltaGapMs > 0 ? rt.maxTextDeltaGapMs : undefined,
        thinkingLen: rt.thinking.length,
        textLen: rt.text.length,
        blocksCount: rt.blocks.length,
        toolCount: rt.tools.length,
        lastEventSeq: rt.eventSeq,
        wsSubscriberCount: this.subscribers.size,
      };

      if (adapterDiagnostics?.reasoning) {
        const counts = adapterDiagnostics.reasoning;
        this.obs?.bus.info(
          "adapter",
          "adapter.reasoning",
          `Codex reasoning: ${counts.completed} completed, ${counts.empty} without summary`,
          { traceId, sessionId: session.id, turnId, adapterId: params.adapterId, data: { ...counts } },
        );
      }
      if (
        adapterDiagnostics &&
        ((adapterDiagnostics.unknownEvents?.length ?? 0) > 0 ||
          (adapterDiagnostics.nonJsonLineCount ?? 0) > 0 ||
          (finalStatus === "completed" && Boolean(adapterDiagnostics.stderrPreview)))
      ) {
        this.obs?.bus.warn(
          "adapter",
          "adapter.diagnostics",
          `Adapter ${params.adapterId} reported non-standard output (${[
            adapterDiagnostics.unknownEvents?.length
              ? `${adapterDiagnostics.unknownEvents.length} unknown event(s)`
              : null,
            adapterDiagnostics.nonJsonLineCount
              ? `${adapterDiagnostics.nonJsonLineCount} non-JSON line(s)`
              : null,
            adapterDiagnostics.stderrPreview ? "non-empty stderr" : null,
          ]
            .filter(Boolean)
            .join(", ")})`,
          {
            traceId,
            sessionId: session.id,
            turnId,
            adapterId: params.adapterId,
            data: adapterDiagnostics as unknown as Record<string, unknown>,
          },
        );
      }

      if (finalStatus === "completed" && rt.text.length >= 500 && rt.textDeltaCount === 1) {
        this.obs?.bus.warn(
          "agent",
          "turn.stream_buffered",
          `Turn #${storedTurn.seq} arrived as a single unstreamed burst (${rt.text.length} chars in 1 delta, firstText=${turnMetrics.firstTextDeltaMs ?? "?"}ms)`,
          {
            traceId,
            sessionId: session.id,
            turnId,
            adapterId: params.adapterId,
            data: {
              textLen: rt.text.length,
              firstTextDeltaMs: turnMetrics.firstTextDeltaMs,
              adapterEventCounts: adapterDiagnostics?.eventCounts,
            },
          },
        );
      }

      if (this.obs && finalStatus === "completed" && rt.text.length === 0) {
        const proxyReqs = this.obs.store.listLlmRequests({ turnId, limit: 25 });
        const proxyTextChars = proxyReqs.reduce(
          (sum, req) => sum + (req.streamMetrics?.textChars ?? 0),
          0,
        );
        const proxyOutputNoTool = proxyReqs.some(
          (req) =>
            req.status === "completed" &&
            req.toolCallCount === 0 &&
            (req.usage.outputTokens ?? 0) >= 20,
        );
        if (proxyTextChars > 0 || proxyOutputNoTool) {
          this.obs.bus.warn(
            "agent",
            "turn.output_mismatch",
            `Turn #${storedTurn.seq} saved 0 text chars despite LLM proxy output (proxyTextChars=${proxyTextChars})`,
            {
              traceId,
              sessionId: session.id,
              turnId,
              adapterId: params.adapterId,
              data: {
                proxyRequestCount: proxyReqs.length,
                proxyTextChars,
                adapterDiagnostics,
              },
            },
          );
        }
      }

      this.obs?.bus.log({
        level: finalStatus === "error" ? "error" : finalStatus === "aborted" ? "warn" : "info",
        subsystem: "agent",
        event:
          finalStatus === "aborted"
            ? "turn.abort"
            : finalStatus === "error"
              ? "turn.error"
              : "turn.done",
        traceId,
        sessionId: session.id,
        turnId,
        adapterId: params.adapterId,
        durationMs,
        summary: `Turn #${storedTurn.seq} ${finalStatus} in ${(durationMs / 1000).toFixed(1)}s`,
        data: {
          status: finalStatus,
          toolCount: rt.tools.length,
          usage: rt.usage,
          metrics: turnMetrics,
          adapterEventCounts: adapterDiagnostics?.eventCounts,
        },
      });

      this.activeTurns.delete(session.id);

      emitSequenced({
        type: "turn_done",
        sessionId: session.id,
        turnId,
        externalSessionId: nextExternalSessionId,
        aborted,
        status: finalStatus,
        durationMs,
      });

      this.broadcast({
        type: "session_updated",
        sessionId: session.id,
        updatedAt: finishedAt,
        lastMessageAt: finishedAt,
      });

      let launchedFollowup = false;
      if (pendingSendNow) {
        this.broadcast({
          type: "send_now_updated",
          sessionId: session.id,
          messageId: null,
          phase: null,
        });
        const latestSession = this.repo.getSession(session.id) ?? session;
        const pendingMsg =
          !this.shuttingDown && !this.drainingForRestart && !this.deletingSessions.has(session.id)
            ? this.repo.getQueuedMessage(pendingSendNow.messageId)
            : null;
        if (this.drainingForRestart && !this.shuttingDown && !this.deletingSessions.has(session.id)) {
          this.deferredQueueDrainSessions.add(session.id);
        }
        let taken: QueuedMessage | null = null;
        let takenPrefs: QueuedTurnPrefs | null = null;
        if (pendingMsg) {
          const prefs = this.resolveQueuedTurnPrefs(latestSession, pendingMsg);
          try {
            // Re-validate against the session's CURRENT selection (it may have been
            // switched while the active turn was draining) so an unconfigured
            // profile never pops the message off the queue.
            this.assertQueuedProviderReady(prefs);
            taken = this.repo.takeQueuedMessage(pendingSendNow.messageId);
            if (taken) takenPrefs = prefs;
          } catch (err) {
            this.broadcast({
              type: "error",
              sessionId: session.id,
              turnId,
              code: "QUEUE_PROVIDER_NOT_READY",
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (taken && takenPrefs) {
          launchedFollowup = true;
          this.queuePaused.delete(session.id);
          this.broadcastQueueUpdated(session.id);
          const defaults = this.getRuntimeDefaults?.();
          void this.runTurn(
            {
              sessionId: session.id,
              prompt: taken.prompt,
              adapterId: takenPrefs.adapterId,
              accountId: takenPrefs.accountId,
              model: takenPrefs.model,
              thinkingLevel: takenPrefs.thinkingLevel,
              permissionMode: takenPrefs.permissionMode,
              trigger: taken.trigger ?? "user",
              apiKey: defaults?.apiKey ?? "",
              globalSystemPrompt: defaults?.globalSystemPrompt,
              attachedContext: taken.attachedContext,
            },
            { fromQueue: true },
          ).catch((err) => {
            const errMsg = err instanceof Error ? err.message : String(err);
            this.obs?.bus.error(
              "agent",
              "send_now.launch_failed",
              `Failed to start Send now turn: ${errMsg}`,
              { sessionId: session.id },
            );
            if (session.sessionType === "sub") {
              this.taskServices?.subagentManager?.onSubagentTurnFinished(session, {
                seq: storedTurn.seq,
                adapterId: params.adapterId,
                model: params.model,
                status: "error",
                text: "",
                error: errMsg,
                durationMs,
              });
            }
          });
        } else if (!this.shuttingDown && !this.deletingSessions.has(session.id)) {
          this.scheduleQueueDrain(session.id);
        }
      } else if (!this.shuttingDown && !this.deletingSessions.has(session.id)) {
        this.scheduleQueueDrain(session.id);
      }
      if (!launchedFollowup && session.sessionType === "sub") {
        this.taskServices?.subagentManager?.onSubagentTurnFinished(session, {
          seq: storedTurn.seq,
          adapterId: params.adapterId,
          model: params.model,
          status: finalStatus,
          text: rt.text,
          error: rt.error,
          durationMs,
          trigger: params.trigger,
          toolCount: rt.tools.length,
          isStaleCleanupWakeup: Boolean(params.isStaleCleanupWakeup),
        });
      } else if (launchedFollowup && session.sessionType === "sub") {
        this.taskServices?.subagentManager?.onSubagentStateChanged(session);
      }
      this.taskServices?.wakeupDispatcher?.onTurnFinished(session.id);
      resolveDone();
      this.notifyActiveTurnCountChanged();
    }
  }

  // Fire-and-forget LLM title generation for fresh sessions. The truncated-prompt
  // placeholder stays on any failure; a manual rename/delete/archive wins the race.
  private maybeGenerateTitle(params: {
    sessionId: string;
    placeholderTitle: string;
    prompt: string;
    attachedContext?: AttachedContext[];
    apiKey: string;
    sessionModel: string;
  }): void {
    const { sessionId, placeholderTitle, prompt, attachedContext, apiKey, sessionModel } = params;
    if (!apiKey.trim() || this.titlingSessions.has(sessionId)) return;
    if (!prompt.trim() && !(attachedContext && attachedContext.length > 0)) return;

    this.titlingSessions.add(sessionId);
    const startedAt = Date.now();
    void (async () => {
      try {
        let availableModels: string[] | undefined;
        try {
          availableModels = await this.getAvailableModels?.(apiKey);
        } catch {
          // catalog unavailable — fall back to default flash preference
        }
        const model = pickCompactModel(undefined, availableModels, sessionModel);
        const title = await requestSessionTitle({
          apiKey,
          model,
          effortSpec: resolveEffortSpec({
            modelId: model,
            engine: "codex",
            providerId: "alibaba",
          }),
          prompt,
          attachedContext,
        });
        if (this.shuttingDown) return;
        const current = this.repo.getSession(sessionId);
        // Only replace our own placeholder: user may have renamed/deleted/archived meanwhile.
        if (!current || current.archived || current.titleLocked || current.title !== placeholderTitle) return;
        const now = Date.now();
        this.repo.updateSession(sessionId, { title });
        this.broadcast({
          type: "session_updated",
          sessionId,
          title,
          updatedAt: now,
          lastMessageAt: current.lastMessageAt,
        });
        this.obs?.bus.info(
          "agent",
          "session.title_generated",
          `Auto-title via ${model} (${now - startedAt}ms): ${title}`,
          { sessionId, durationMs: now - startedAt, data: { model, titleChars: title.length } },
        );
      } catch (err) {
        this.obs?.bus.warn(
          "agent",
          "session.title_gen_failed",
          `Auto-title failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300),
          { sessionId },
        );
      } finally {
        this.titlingSessions.delete(sessionId);
      }
    })();
  }

  // Fire-and-forget Codex-native ephemeral title generation at the start of Turn #1.
  // Independent from Alibaba Token Plan; skips if user renamed or provider already set a title.
  private maybeGenerateCodexTitle(params: {
    sessionId: string;
    placeholderTitle: string;
    prompt: string;
    attachedContext?: AttachedContext[];
    accountId?: string;
    sessionModel: string;
    workDir?: string;
  }): void {
    const service = this.taskServices?.codexOpenAiService;
    const { sessionId, placeholderTitle, prompt, attachedContext, accountId, sessionModel, workDir } = params;
    if (!service || this.titlingSessions.has(sessionId)) return;
    if (!prompt.trim() && !(attachedContext && attachedContext.length > 0)) return;

    this.titlingSessions.add(sessionId);
    const startedAt = Date.now();
    const key = accountId ?? "default";
    const previous = this.codexTitleQueues.get(key) ?? Promise.resolve();
    const job = previous.then(async () => {
      try {
        if (this.shuttingDown || this.deletingSessions.has(sessionId)) return;
        const pending = this.repo.getSession(sessionId);
        if (!pending || pending.archived || pending.titleLocked || pending.title !== placeholderTitle) return;
        const { title, model } = await service.generateSessionTitle({
          prompt,
          attachedContext,
          accountId,
          fallbackModel: sessionModel,
          workDir,
        });
        if (this.shuttingDown || this.deletingSessions.has(sessionId)) return;
        const current = this.repo.getSession(sessionId);
        // Only replace our own placeholder: user may have renamed/deleted/archived meanwhile.
        if (!current || current.archived || current.titleLocked || current.title !== placeholderTitle) return;
        const now = Date.now();
        this.repo.updateSession(sessionId, { title });
        this.broadcast({
          type: "session_updated",
          sessionId,
          title,
          updatedAt: now,
          lastMessageAt: current.lastMessageAt,
        });
        this.obs?.bus.info(
          "agent",
          "session.title_generated",
          `Auto-title via codex-openai/${model} (${now - startedAt}ms): ${title}`,
          { sessionId, durationMs: now - startedAt, data: { model, titleChars: title.length, adapterId: "codex-openai" } },
        );
      } catch (err) {
        this.obs?.bus.warn(
          "agent",
          "session.title_gen_failed",
          `Codex auto-title failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300),
          { sessionId },
        );
      } finally {
        this.titlingSessions.delete(sessionId);
        if (this.codexTitleQueues.get(key) === job) this.codexTitleQueues.delete(key);
      }
    });
    this.codexTitleQueues.set(key, job);
  }

  private maybeGenerateClaudeTitle(params: {
    sessionId: string;
    placeholderTitle: string;
    prompt: string;
    attachedContext?: AttachedContext[];
    accountId?: string;
    sessionModel: string;
  }): void {
    const service = this.taskServices?.claudeCodeService;
    const { sessionId, placeholderTitle, prompt, attachedContext, accountId, sessionModel } = params;
    if (!service || !service.isConfigured(accountId) || this.titlingSessions.has(sessionId)) return;
    if (!prompt.trim() && !(attachedContext && attachedContext.length > 0)) return;

    this.titlingSessions.add(sessionId);
    const startedAt = Date.now();
    const key = `claude-code:${accountId ?? "default"}`;
    const previous = this.claudeTitleQueues.get(key) ?? Promise.resolve();
    const job = previous.then(async () => {
      try {
        if (this.shuttingDown || this.deletingSessions.has(sessionId)) return;
        const pending = this.repo.getSession(sessionId);
        if (!pending || pending.archived || pending.titleLocked || pending.title !== placeholderTitle) return;
        const { title, model } = await service.generateSessionTitle({
          prompt,
          attachedContext,
          profileId: accountId,
          sessionModel,
        });
        if (this.shuttingDown || this.deletingSessions.has(sessionId)) return;
        const current = this.repo.getSession(sessionId);
        if (!current || current.archived || current.titleLocked || current.title !== placeholderTitle) return;
        const now = Date.now();
        this.repo.updateSession(sessionId, { title });
        this.broadcast({
          type: "session_updated",
          sessionId,
          title,
          updatedAt: now,
          lastMessageAt: current.lastMessageAt,
        });
        this.obs?.bus.info(
          "agent",
          "session.title_generated",
          `Auto-title via claude-code/${model} (${now - startedAt}ms): ${title}`,
          { sessionId, durationMs: now - startedAt, data: { model, titleChars: title.length, adapterId: "claude-code" } },
        );
      } catch (err) {
        this.obs?.bus.warn(
          "agent",
          "session.title_gen_failed",
          `Claude auto-title failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300),
          { sessionId },
        );
      } finally {
        this.titlingSessions.delete(sessionId);
        if (this.claudeTitleQueues.get(key) === job) this.claudeTitleQueues.delete(key);
      }
    });
    this.claudeTitleQueues.set(key, job);
  }

  private maybeGenerateOpenAiCompatTitle(params: {
    sessionId: string;
    placeholderTitle: string;
    prompt: string;
    attachedContext?: AttachedContext[];
    accountId?: string;
    sessionModel: string;
  }): void {
    const service = this.taskServices?.openAiCompatService;
    const { sessionId, placeholderTitle, prompt, attachedContext, accountId, sessionModel } = params;
    if (!service || !service.isConfigured(accountId) || this.titlingSessions.has(sessionId)) return;
    if (!prompt.trim() && !(attachedContext && attachedContext.length > 0)) return;

    this.titlingSessions.add(sessionId);
    const startedAt = Date.now();
    const key = `codex:${accountId ?? "default"}`;
    const previous = this.openAiCompatTitleQueues.get(key) ?? Promise.resolve();
    const job = previous.then(async () => {
      try {
        if (this.shuttingDown || this.deletingSessions.has(sessionId)) return;
        const pending = this.repo.getSession(sessionId);
        if (!pending || pending.archived || pending.titleLocked || pending.title !== placeholderTitle) return;
        const { title, model } = await service.generateSessionTitle({
          prompt,
          attachedContext,
          profileId: accountId,
          sessionModel,
        });
        if (this.shuttingDown || this.deletingSessions.has(sessionId)) return;
        const current = this.repo.getSession(sessionId);
        if (!current || current.archived || current.titleLocked || current.title !== placeholderTitle) return;
        const now = Date.now();
        this.repo.updateSession(sessionId, { title });
        this.broadcast({
          type: "session_updated",
          sessionId,
          title,
          updatedAt: now,
          lastMessageAt: current.lastMessageAt,
        });
        this.obs?.bus.info(
          "agent",
          "session.title_generated",
          `Auto-title via codex/${model} (${now - startedAt}ms): ${title}`,
          { sessionId, durationMs: now - startedAt, data: { model, titleChars: title.length, adapterId: "codex" } },
        );
      } catch (err) {
        this.obs?.bus.warn(
          "agent",
          "session.title_gen_failed",
          `OpenAI Compat auto-title failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300),
          { sessionId },
        );
      } finally {
        this.titlingSessions.delete(sessionId);
        if (this.openAiCompatTitleQueues.get(key) === job) this.openAiCompatTitleQueues.delete(key);
      }
    });
    this.openAiCompatTitleQueues.set(key, job);
  }

  async compactSession(params: {
    sessionId: string;
    apiKey: string;
    preferredModel?: string;
    availableModels?: string[];
  }): Promise<CompactSessionResult> {
    if (this.shuttingDown) {
      throw new SessionCompactionError("Server is shutting down.", 503);
    }
    if (this.activeTurns.has(params.sessionId)) {
      throw new SessionCompactionError(
        "Session is currently running a turn. Wait for it to finish or abort first.",
        409,
      );
    }
    if (this.compactingSessions.has(params.sessionId)) {
      throw new SessionCompactionError("Compaction is already in progress for this session.", 409);
    }

    const session = this.repo.getSessionWithTurns(params.sessionId);
    if (!session) {
      throw new SessionCompactionError("Session not found.", 404);
    }
    if (session.adapterId === "agy-acp") {
      throw new SessionCompactionError(
        "Phiên Antigravity ACP (Thin Client) dùng context compaction native của `agy` (không dùng summary handover của Token Studio).",
        400,
      );
    }
    if (session.adapterId === "codex-openai") {
      throw new SessionCompactionError(
        "Phiên Codex Official (ChatGPT) dùng context compaction native của Codex App Server (không dùng summary handover của Token Studio).",
        400,
      );
    }
    if (session.adapterId === "claude-code") {
      throw new SessionCompactionError(
        "Phiên Claude Code CLI quản lý context compaction native theo thread `--resume` (không dùng summary handover của Token Studio).",
        400,
      );
    }
    const openAiSvc =
      session.adapterId === "codex" ? this.taskServices?.openAiCompatService : undefined;
    let compactCreds:
      | ReturnType<NonNullable<SessionTaskServices["openAiCompatService"]>["getTurnCredentials"]>
      | undefined;
    let compactApiKey = params.apiKey.trim();
    let compactBase: string = TOKEN_PLAN_ENDPOINTS.openaiBaseUrl;
    if (openAiSvc) {
      if (session.accountId && !openAiSvc.hasProfile(session.accountId)) {
        throw new SessionCompactionError(
          `OpenAI Compat profile "${session.accountId}" không còn tồn tại. Vui lòng chọn profile khác trước khi compact.`,
          400,
        );
      }
      compactCreds = openAiSvc.getTurnCredentials(session.accountId ?? undefined) ?? undefined;
      if (!compactCreds || !compactCreds.apiKey?.trim() || !compactCreds.baseUrl?.trim()) {
        throw new SessionCompactionError(
          "OpenAI Compat profile chưa được cấu hình Base URL hoặc API Key. Mở Settings → Providers để cài đặt.",
          400,
        );
      }
      compactApiKey = compactCreds.apiKey.trim();
      compactBase = compactCreds.baseUrl.trim();
    } else if (!compactApiKey) {
      throw new SessionCompactionError(
        "Missing OpenAI Compat / Token Plan API Key. Configure it in Settings first.",
        400,
      );
    }
    if (session.turns.length === 0) {
      throw new SessionCompactionError("Session has no turns to compact.", 400);
    }

    this.compactingSessions.add(params.sessionId);
    this.repo.deactivateMuseTurnAnchorsForSession(params.sessionId);
    this.taskServices?.museService?.invalidateSettledTurnAnchors(undefined, {
      studioSessionId: params.sessionId,
    });
    const startedAt = Date.now();
    try {
      if (
        this.autonomousTurns.has(params.sessionId) ||
        session.externalSessionAdapterId === "agy-acp" ||
        this.taskServices?.agyManager?.getRuntimeState?.(params.sessionId)
      ) {
        this.settleAgyAutonomousTurn(params.sessionId);
        try {
          await this.taskServices?.agyManager?.closeSession(params.sessionId);
        } catch {
          // ignore close failure on stale AGY slot
        }
        this.taskServices?.agyManager?.forgetSession(params.sessionId);
      }

      const compactAvailableModels = openAiSvc
        ? compactCreds && compactCreds.models.length > 0
          ? compactCreds.models.map((m) => m.id)
          : [session.model]
        : params.availableModels;

      const compactModel = pickCompactModel(
        params.preferredModel,
        compactAvailableModels,
        session.model,
      );

      // Write full original transcript archive before summarizing
      const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, "-");
      let archivePath: string;
      if (session.isScratch) {
        const workDir = fs.existsSync(session.workDir)
          ? session.workDir
          : ensureScratchDir(session.id);
        const archiveDir = path.join(workDir, "archive");
        fs.mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
        archivePath = path.join(archiveDir, `session-archive-${stamp}.md`);
      } else {
        const archiveDir = ensureSessionArchiveDir(session.id);
        archivePath = path.join(archiveDir, `archive-${stamp}.md`);
      }
      fs.writeFileSync(archivePath, formatArchiveMarkdown(session), {
        encoding: "utf8",
        mode: 0o600,
      });

      const transcript = buildCompactInputTranscript(session, {
        redactContext: this.obs?.redactContext,
      });
      const endpoint = `${compactBase.replace(/\/+$/, "")}/chat/completions`;

      const systemInstruction = [
        "You are a precise technical context compactor for a coding/agent workspace.",
        "Summarize the conversation transcript into a concise, high-signal handover brief in the same language as the user's conversation (Vietnamese/English mix as used).",
        "Preserve exact file paths, symbol names, commands, error messages, numbers, and architectural decisions.",
        "Structure the output strictly into 4 short sections:",
        "1. Mục tiêu & bối cảnh chính",
        "2. Các quyết định kỹ thuật đã chốt",
        "3. File, đường dẫn, lệnh & lỗi quan trọng",
        "4. Trạng thái hiện tại & việc còn dở / bước tiếp theo",
      ].join("\n");

      const compactHeaders: Record<string, string> = {};
      if (compactCreds?.extraHeaders) {
        for (const [k, v] of Object.entries(compactCreds.extraHeaders)) {
          const lower = k.trim().toLowerCase();
          if (!lower || lower === "authorization" || lower === "content-type" || /[\r\n\0]/.test(v)) {
            continue;
          }
          compactHeaders[lower] = v;
        }
      }
      compactHeaders.Authorization = `Bearer ${compactApiKey}`;
      compactHeaders["Content-Type"] = "application/json";

      let res: Response;
      try {
        res = await fetchNoRedirect(fetch, endpoint, {
          method: "POST",
          headers: compactHeaders,
          body: JSON.stringify({
            model: compactModel,
            temperature: 0.2,
            max_tokens: 4000,
            messages: [
              { role: "system", content: systemInstruction },
              { role: "user", content: transcript },
            ],
          }),
          signal: AbortSignal.timeout(90_000),
        });
      } catch (err) {
        throw new SessionCompactionError(
          `Compaction request failed: ${err instanceof Error ? err.message : String(err)}`,
          502,
        );
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => "");
        throw new SessionCompactionError(
          `Compaction model HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 240)}` : ""}`,
          502,
        );
      }

      const payload = (await res.json()) as {
        choices?: Array<{
          message?: {
            content?: string | Array<{ type?: string; text?: string }>;
          };
        }>;
      };
      const rawContent = payload.choices?.[0]?.message?.content;
      const summaryText = (
        typeof rawContent === "string"
          ? rawContent
          : Array.isArray(rawContent)
            ? rawContent.map((p) => (typeof p?.text === "string" ? p.text : "")).join("")
            : ""
      ).trim();

      if (!summaryText) {
        throw new SessionCompactionError(
          "Compaction model returned an empty summary; original session kept untouched.",
          502,
        );
      }

      const finalSummary = `${redactString(summaryText, this.obs?.redactContext)}\n\n---\n_Archive transcript gốc đã lưu tại: \`${archivePath}\`_`;
      const now = Date.now();
      const lastSeq = session.turns[session.turns.length - 1]?.seq ?? session.turnCount;

      this.repo.setSessionCompaction(session.id, {
        summary: finalSummary,
        archivePath,
        compactedAt: now,
        compactedUpToSeq: lastSeq,
        resetExternalSessionId: true,
        handoverKind: "compact",
      });

      this.obs?.bus.info(
        "agent",
        "session.compacted",
        `Compacted session ${session.id} (${session.turns.length} turns) via ${compactModel} -> ${finalSummary.length} chars`,
        {
          sessionId: session.id,
          durationMs: now - startedAt,
          data: {
            compactModel,
            compactedTurns: session.turns.length,
            compactedUpToSeq: lastSeq,
            summaryChars: finalSummary.length,
            archivePath,
          },
        },
      );

      this.broadcast({
        type: "session_updated",
        sessionId: session.id,
        updatedAt: now,
        lastMessageAt: session.lastMessageAt,
      });

      // Queued messages were held while compacting — resume them now.
      this.scheduleQueueDrain(session.id);

      const updatedDetail = this.getSessionWithLiveState(session.id);
      if (!updatedDetail) {
        throw new SessionCompactionError("Session disappeared after compaction.", 404);
      }

      return {
        session: updatedDetail,
        compactModel,
        summaryChars: finalSummary.length,
        estimatedSummaryTokens: Math.ceil(finalSummary.length / 4),
        archivePath,
        compactedTurns: session.turns.length,
      };
    } finally {
      this.compactingSessions.delete(params.sessionId);
    }
  }

  async resetSessionContextForRollover(sessionId: string, summary: string): Promise<void> {
    if (this.shuttingDown || this.activeTurns.has(sessionId) || this.compactingSessions.has(sessionId)) {
      return;
    }
    const session = this.repo.getSessionWithTurns(sessionId);
    if (!session) return;
    this.compactingSessions.add(sessionId);
    try {
      if (
        this.autonomousTurns.has(sessionId) ||
        session.externalSessionAdapterId === "agy-acp" ||
        this.taskServices?.agyManager?.getRuntimeState?.(sessionId)
      ) {
        this.settleAgyAutonomousTurn(sessionId);
        try {
          await this.taskServices?.agyManager?.closeSession(sessionId);
        } catch {
          // ignore close failure on stale AGY slot
        }
      }
      const now = Date.now();
      const lastSeq = session.turns[session.turns.length - 1]?.seq ?? session.turnCount;
      this.repo.setSessionCompaction(sessionId, {
        summary: redactString(summary, this.obs?.redactContext),
        archivePath: null,
        compactedAt: now,
        compactedUpToSeq: lastSeq,
        resetExternalSessionId: true,
        handoverKind: "compact",
      });
      this.broadcast({
        type: "session_updated",
        sessionId,
        updatedAt: now,
        lastMessageAt: session.lastMessageAt,
      });
    } finally {
      this.compactingSessions.delete(sessionId);
    }
  }
}
