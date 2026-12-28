import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AdapterStatus,
  AgentEngine,
  CodexOpenAiModelOption,
  CodexOpenAiQuota,
  CodexOpenAiRateLimitBucket,
  CodexOpenAiRateLimitWindow,
  CodexOpenAiReasoningEffortOption,
  PermissionMode,
  RunTurnInput,
  RunTurnResult,
  StudioEvent,
} from "@studio/protocol";
import {
  CodexAppServerClient,
  type CodexAppServerSpawner,
} from "./codex-app-server-client.js";
import {
  assertEgressProxyReady,
  buildEgressProxyEnv,
  findBinary,
  formatPromptWithContext,
  getBinaryVersion,
} from "./process-utils.js";

const DEFAULT_CODEX_OPENAI_CONFIG_TOML = [
  `cli_auth_credentials_store = "file"`,
  `web_search = "live"`,
  ``,
  `[agents]`,
  `max_threads = 2`,
  ``,
].join("\n");

const STUDIO_NODE_TOOLS = [
  "node_list",
  "node_tree",
  "node_glob",
  "node_grep",
  "node_read",
  "node_read_image",
  "node_pull_attachment",
  "node_edit",
  "node_edit_batch",
  "node_write",
  "node_push_attachment",
  "node_mkdir",
  "node_delete",
  "node_exec",
] as const;

const STUDIO_TASK_TOOLS = [
  "run_background_command",
  "manage_task",
  "schedule",
  "conversation_search",
  "conversation_read_turn",
] as const;

const STUDIO_CONV_TOOLS = [
  "search_conversations",
  "get_conversation",
  "read_conversation_turn",
] as const;

const STUDIO_SUBAGENT_TOOLS = [
  "list_subagent_models",
  "spawn_subagent",
  "send_to_subagent",
  "list_subagents",
  "read_subagent",
  "wait_subagent",
  "stop_subagent",
  "close_subagent",
  "message_parent",
] as const;

const STUDIO_TODO_TOOLS = ["todo_list", "todo_write"] as const;
const STUDIO_WIDGET_TOOLS = ["suggest_next_steps"] as const;
const STUDIO_SKILLS_TOOLS = ["skill_list", "skill_read", "skill_read_file"] as const;
const STUDIO_HQ_TOOLS = [
  "hq_list_projects",
  "hq_list_active_tasks",
  "hq_dispatch_project",
  "hq_request_deploy",
  "hq_dispatch_devops_readonly",
  "hq_cancel_task",
  "hq_get_project_board",
  "hq_assign_worker",
  "hq_report_to_chief",
  "hq_get_runbook",
  "hq_update_runbook",
  "hq_check_deploy_safety",
  "hq_mark_pending_restart",
  "hq_report_deploy",
] as const;

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_]+$/.test(key) ? key : JSON.stringify(key);
}

function escapeTomlString(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function getCodexOpenAiHome(explicitHome?: string): string {
  if (explicitHome?.trim()) return explicitHome.trim();
  const cfgBase =
    process.env.STUDIO_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "token-studio");
  return path.join(cfgBase, "codex-openai-home");
}

/**
 * Ensures the isolated official Codex home directory exists and writes an initial
 * `config.toml` ONLY if absent (never overwriting user config or `auth.json`).
 */
export function ensureCodexOpenAiHomeConfig(explicitHome?: string): string {
  const codexHome = getCodexOpenAiHome(explicitHome);
  fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const configPath = path.join(codexHome, "config.toml");
  if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, DEFAULT_CODEX_OPENAI_CONFIG_TOML, {
      encoding: "utf8",
      mode: 0o600,
    });
  }
  return codexHome;
}

export function buildCodexOpenAiEnv(
  codexHome: string,
  extraEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  // Strictly isolate official Codex from Alibaba / ambient provider keys
  delete childEnv.OPENAI_API_KEY;
  delete childEnv.OPENAI_BASE_URL;
  delete childEnv.ANTHROPIC_API_KEY;
  delete childEnv.ANTHROPIC_AUTH_TOKEN;
  delete childEnv.TOKEN_STUDIO_CODEX_KEY;
  delete childEnv.STUDIO_TASK_MCP_TOKEN;
  delete childEnv.STUDIO_CONV_MCP_TOKEN;
  delete childEnv.STUDIO_SUBAGENT_MCP_TOKEN;
  delete childEnv.STUDIO_NODE_MCP_TOKEN;
  delete childEnv.STUDIO_EXT_MCP_TOKEN;
  delete childEnv.STUDIO_WIDGET_MCP_TOKEN;
  delete childEnv.STUDIO_HQ_MCP_TOKEN;

  childEnv.CODEX_HOME = codexHome;
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      childEnv[k] = v;
    }
  }
  return childEnv;
}

function mapSandboxMode(permissionMode: PermissionMode): "read-only" | "workspace-write" | "danger-full-access" {
  switch (permissionMode) {
    case "plan":
      return "read-only";
    case "default":
    case "acceptEdits":
    case "auto":
    case "dontAsk":
      return "workspace-write";
    case "bypassPermissions":
      return "danger-full-access";
  }
}

export function buildCodexOpenAiTurnArgs(
  input: RunTurnInput,
  sandbox: "read-only" | "workspace-write" | "danger-full-access",
): string[] {
  const args: string[] = [
    "-c",
    `cli_auth_credentials_store="file"`,
    "-c",
    `approval_policy="never"`,
    "-c",
    `sandbox_mode="${sandbox}"`,
  ];

  if (input.extMcp && input.extMcp.servers.length > 0) {
    const extEnvVar = input.extMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
    for (const srv of input.extMcp.servers) {
      if (
        srv.name === "studio_tasks" ||
        srv.name === "studio_node" ||
        srv.name === "studio_conversations" ||
        srv.name === "studio_subagent" ||
        srv.name === "studio_todo" ||
        srv.name === "studio_widgets" ||
        srv.name === "studio_skills" ||
        srv.name === "studio_hq"
      ) {
        continue;
      }
      const escapedExtUrl = escapeTomlString(srv.url);
      const toolsClause =
        srv.approveTools && srv.approveTools.length > 0
          ? `,tools={${srv.approveTools.map((t) => `${tomlKey(t)}={approval_mode="approve"}`).join(",")}}`
          : "";
      args.push(
        "-c",
        `mcp_servers.${tomlKey(srv.name)}={url="${escapedExtUrl}",bearer_token_env_var="${extEnvVar}"${toolsClause}}`,
      );
    }
  }

  if (input.taskMcp) {
    const escapedMcpUrl = escapeTomlString(input.taskMcp.url);
    const envVar = input.taskMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
    const toolsExpr = STUDIO_TASK_TOOLS.map((t) => `${t}={approval_mode="approve"}`).join(",");
    args.push(
      "-c",
      `mcp_servers.studio_tasks={url="${escapedMcpUrl}",bearer_token_env_var="${envVar}",tools={${toolsExpr}}}`,
    );
  }

  if (input.conversationsMcp) {
    const escapedConvUrl = escapeTomlString(input.conversationsMcp.url);
    const convEnvVar = input.conversationsMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
    const convToolsExpr = STUDIO_CONV_TOOLS.map((t) => `${t}={approval_mode="approve"}`).join(",");
    args.push(
      "-c",
      `mcp_servers.studio_conversations={url="${escapedConvUrl}",bearer_token_env_var="${convEnvVar}",tools={${convToolsExpr}}}`,
    );
  }

  if (input.subagentMcp) {
    const escapedSubUrl = escapeTomlString(input.subagentMcp.url);
    const subEnvVar = input.subagentMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
    const subToolsExpr = STUDIO_SUBAGENT_TOOLS.map((t) => `${t}={approval_mode="approve"}`).join(",");
    args.push(
      "-c",
      `mcp_servers.studio_subagent={url="${escapedSubUrl}",bearer_token_env_var="${subEnvVar}",tools={${subToolsExpr}}}`,
    );
  }

  if (input.todoMcp) {
    const escapedTodoUrl = escapeTomlString(input.todoMcp.url);
    const todoEnvVar = input.todoMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
    const todoToolsExpr = STUDIO_TODO_TOOLS.map((t) => `${t}={approval_mode="approve"}`).join(",");
    args.push(
      "-c",
      `mcp_servers.studio_todo={url="${escapedTodoUrl}",bearer_token_env_var="${todoEnvVar}",tools={${todoToolsExpr}}}`,
    );
  }
  if (input.widgetMcp) {
    const escapedWidgetUrl = escapeTomlString(input.widgetMcp.url);
    const widgetEnvVar = input.widgetMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
    const widgetToolsExpr = STUDIO_WIDGET_TOOLS.map((t) => `${t}={approval_mode="approve"}`).join(",");
    args.push(
      "-c",
      `mcp_servers.studio_widgets={url="${escapedWidgetUrl}",bearer_token_env_var="${widgetEnvVar}",tools={${widgetToolsExpr}}}`,
    );
  }
  if (input.skillsMcp) {
    const escapedSkillsUrl = escapeTomlString(input.skillsMcp.url);
    const skillsEnvVar = input.skillsMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
    const skillsToolsExpr = STUDIO_SKILLS_TOOLS.map((t) => `${t}={approval_mode="approve"}`).join(",");
    args.push(
      "-c",
      `mcp_servers.studio_skills={url="${escapedSkillsUrl}",bearer_token_env_var="${skillsEnvVar}",tools={${skillsToolsExpr}}}`,
    );
  }

  if (input.nodeMcp) {
    const escapedNodeMcpUrl = escapeTomlString(input.nodeMcp.url);
    const nodeEnvVar = input.nodeMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
    const nodeToolsExpr = STUDIO_NODE_TOOLS.map((t) => `${t}={approval_mode="approve"}`).join(",");
    args.push("-c", "features.shell_tool=false", "-c", "features.view_image=false");
    args.push(
      "-c",
      `mcp_servers.studio_node={url="${escapedNodeMcpUrl}",bearer_token_env_var="${nodeEnvVar}",tools={${nodeToolsExpr}}}`,
    );
  }
  if (input.hqMcp) {
    const escapedHqUrl = escapeTomlString(input.hqMcp.url);
    const hqEnvVar = input.hqMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
    const hqToolsExpr = STUDIO_HQ_TOOLS.map((t) => `${t}={approval_mode="approve"}`).join(",");
    if (!input.nodeMcp) {
      args.push("-c", "features.shell_tool=false", "-c", "features.view_image=false");
    }
    args.push(
      "-c",
      `mcp_servers.studio_hq={url="${escapedHqUrl}",bearer_token_env_var="${hqEnvVar}",tools={${hqToolsExpr}}}`,
    );
  }

  args.push("app-server", "--listen", "stdio://");
  return args;
}

export function resolveCodexOpenAiReasoningSummary(
  thinkingLevel?: string,
): "detailed" | "none" {
  return thinkingLevel?.trim().toLowerCase() === "none" ? "none" : "detailed";
}

function formatEffortLabel(raw: string): string {
  const lower = raw.trim().toLowerCase();
  switch (lower) {
    case "none":
      return "None";
    case "minimal":
      return "Minimal";
    case "low":
      return "Low";
    case "medium":
      return "Medium";
    case "high":
      return "High";
    case "xhigh":
      return "Extra high";
    case "max":
      return "Max";
    case "ultra":
      return "Ultra";
    default:
      return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : raw;
  }
}

export function normalizeCodexModelList(rawItems: unknown[]): CodexOpenAiModelOption[] {
  const out: CodexOpenAiModelOption[] = [];
  const seen = new Set<string>();

  for (const raw of rawItems) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    if (item.hidden === true) continue;

    const id =
      (typeof item.model === "string" && item.model.trim()) ||
      (typeof item.id === "string" && item.id.trim()) ||
      "";
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const label =
      typeof item.displayName === "string" && item.displayName.trim()
        ? item.displayName.trim()
        : id;
    const description =
      typeof item.description === "string" && item.description.trim()
        ? item.description.trim()
        : undefined;
    const supportsVision = Array.isArray(item.inputModalities)
      ? item.inputModalities.includes("image")
      : true;

    const rawEfforts = Array.isArray(item.supportedReasoningEfforts)
      ? item.supportedReasoningEfforts
      : [];
    const thinkingLevels: CodexOpenAiReasoningEffortOption[] = [];
    for (const eff of rawEfforts) {
      if (!eff || typeof eff !== "object") continue;
      const rec = eff as Record<string, unknown>;
      const val = typeof rec.reasoningEffort === "string" ? rec.reasoningEffort.trim() : "";
      if (!val) continue;
      thinkingLevels.push({
        value: val,
        name: formatEffortLabel(val),
        ...(typeof rec.description === "string" && rec.description.trim()
          ? { description: rec.description.trim() }
          : {}),
      });
    }

    const defaultThinkingLevel =
      typeof item.defaultReasoningEffort === "string" && item.defaultReasoningEffort.trim()
        ? item.defaultReasoningEffort.trim()
        : thinkingLevels[0]?.value;

    out.push({
      id,
      label,
      ...(description ? { description } : {}),
      ...(typeof item.isDefault === "boolean" ? { isDefault: item.isDefault } : {}),
      ...(typeof item.hidden === "boolean" ? { hidden: item.hidden } : {}),
      supportsVision,
      thinkingLevels,
      ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
    });
  }

  return out;
}

function classifyRateLimitWindowLabel(
  windowDurationMins: number | null,
  fallbackSlot: "Primary" | "Secondary",
): string {
  if (typeof windowDurationMins !== "number" || !Number.isFinite(windowDurationMins) || windowDurationMins <= 0) {
    return fallbackSlot;
  }
  if (windowDurationMins === 300) return "5h";
  if (windowDurationMins <= 360) {
    return windowDurationMins % 60 === 0
      ? `${windowDurationMins / 60}h`
      : `${windowDurationMins}m`;
  }
  if (windowDurationMins === 1440) return "24h";
  if (windowDurationMins >= 10080) {
    if (windowDurationMins === 10080) return "Weekly";
    const days = Math.round(windowDurationMins / 1440);
    return `${days}d`;
  }
  if (windowDurationMins % 60 === 0) {
    return `${windowDurationMins / 60}h`;
  }
  return `${windowDurationMins}m`;
}

function normalizeRateLimitWindow(
  raw: unknown,
  slot: "primary" | "secondary",
): CodexOpenAiRateLimitWindow | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.usedPercent !== "number" || !Number.isFinite(obj.usedPercent)) return null;

  const usedPercent = Math.max(0, Math.min(100, Math.round(obj.usedPercent)));
  const remainingPercent = Math.max(0, Math.min(100, 100 - usedPercent));
  const windowDurationMins =
    typeof obj.windowDurationMins === "number" && Number.isFinite(obj.windowDurationMins)
      ? obj.windowDurationMins
      : null;
  const rawReset =
    typeof obj.resetsAt === "number" && Number.isFinite(obj.resetsAt) ? obj.resetsAt : null;
  const resetsAt = rawReset !== null ? (rawReset < 1e12 ? rawReset * 1000 : rawReset) : null;
  const label = classifyRateLimitWindowLabel(
    windowDurationMins,
    slot === "primary" ? "Primary" : "Secondary",
  );

  return {
    id: `${slot}:${windowDurationMins ?? "unknown"}`,
    label,
    usedPercent,
    remainingPercent,
    windowDurationMins,
    resetsAt,
  };
}

function normalizeRateLimitSnapshot(
  raw: unknown,
  fallbackLimitId = "codex",
): CodexOpenAiRateLimitBucket | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const windows: CodexOpenAiRateLimitWindow[] = [];
  const primary = normalizeRateLimitWindow(obj.primary, "primary");
  if (primary) windows.push(primary);
  const secondary = normalizeRateLimitWindow(obj.secondary, "secondary");
  if (secondary) windows.push(secondary);

  if (windows.length === 0) return null;

  const limitId =
    typeof obj.limitId === "string" && obj.limitId.trim()
      ? obj.limitId.trim()
      : fallbackLimitId;
  const limitName =
    typeof obj.limitName === "string" && obj.limitName.trim()
      ? obj.limitName.trim()
      : limitId === "codex"
        ? "Codex"
        : limitId;
  const planType =
    typeof obj.planType === "string" && obj.planType.trim() ? obj.planType.trim() : null;

  return {
    limitId,
    limitName,
    planType,
    windows,
  };
}

export function normalizeCodexRateLimits(
  raw: unknown,
  fetchedAt = Date.now(),
): CodexOpenAiQuota {
  if (!raw || typeof raw !== "object") {
    return {
      available: false,
      buckets: [],
      fetchedAt,
      error: "Rate limit data unavailable.",
    };
  }
  const obj = raw as Record<string, unknown>;
  const ordinaryUsageAllowed =
    typeof obj.ordinaryUsageAllowed === "boolean" ? obj.ordinaryUsageAllowed : null;

  const buckets: CodexOpenAiRateLimitBucket[] = [];
  const byId = obj.rateLimitsByLimitId;
  if (byId && typeof byId === "object" && !Array.isArray(byId)) {
    for (const [k, snap] of Object.entries(byId as Record<string, unknown>)) {
      const bucket = normalizeRateLimitSnapshot(snap, k);
      if (bucket) buckets.push(bucket);
    }
  }

  if (buckets.length === 0 && obj.rateLimits) {
    const single = normalizeRateLimitSnapshot(obj.rateLimits, "codex");
    if (single) buckets.push(single);
  }

  if (buckets.length === 0 && ("primary" in obj || "secondary" in obj || "limitId" in obj)) {
    const direct = normalizeRateLimitSnapshot(obj, "codex");
    if (direct) buckets.push(direct);
  }

  const planType =
    buckets.find((b) => b.planType)?.planType ??
    (typeof (obj.rateLimits as Record<string, unknown> | undefined)?.planType === "string"
      ? String((obj.rateLimits as Record<string, unknown>).planType)
      : null);

  return {
    available: buckets.length > 0,
    planType,
    ordinaryUsageAllowed,
    buckets,
    fetchedAt,
    ...(buckets.length === 0 ? { error: "No active Codex usage windows returned." } : {}),
  };
}

export function mergeCodexLiveRateLimitSnapshot(
  prev: CodexOpenAiQuota | null | undefined,
  rawSnapshot: unknown,
  fetchedAt = Date.now(),
): CodexOpenAiQuota {
  const incomingBucket = normalizeRateLimitSnapshot(rawSnapshot, "codex");
  if (!incomingBucket) {
    return (
      prev ?? {
        available: false,
        buckets: [],
        fetchedAt,
      }
    );
  }

  const existingBuckets = prev?.buckets ? [...prev.buckets] : [];
  const idx = existingBuckets.findIndex((b) => b.limitId === incomingBucket.limitId);
  let mergedWindows = incomingBucket.windows;
  if (idx >= 0) {
    const nextWindows = [...existingBuckets[idx]!.windows];
    for (const incomingWin of incomingBucket.windows) {
      const matchIdx = nextWindows.findIndex(
        (ew) =>
          (typeof incomingWin.windowDurationMins === "number" &&
            incomingWin.windowDurationMins > 0 &&
            ew.windowDurationMins === incomingWin.windowDurationMins) ||
          ew.id === incomingWin.id,
      );
      if (matchIdx >= 0) {
        nextWindows[matchIdx] = incomingWin;
      } else {
        nextWindows.push(incomingWin);
      }
    }
    mergedWindows = nextWindows;
  }
  const mergedBucket: CodexOpenAiRateLimitBucket = {
    ...incomingBucket,
    windows: mergedWindows,
    planType: incomingBucket.planType ?? (idx >= 0 ? existingBuckets[idx]!.planType : prev?.planType) ?? null,
  };
  if (idx >= 0) {
    existingBuckets[idx] = mergedBucket;
  } else {
    existingBuckets.push(mergedBucket);
  }

  return {
    available: existingBuckets.length > 0,
    planType: mergedBucket.planType ?? prev?.planType ?? null,
    ordinaryUsageAllowed: prev?.ordinaryUsageAllowed ?? null,
    buckets: existingBuckets,
    fetchedAt,
  };
}

function sanitizeMcpResultForLog(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.content)) return value;
  const nextContent = obj.content.map((block) => {
    if (!block || typeof block !== "object") return block;
    const rec = block as Record<string, unknown>;
    if (rec.type === "image" && typeof rec.data === "string") {
      const approxBytes = Math.floor((rec.data.length * 3) / 4);
      return { ...rec, data: `[image omitted: ${approxBytes} bytes]` };
    }
    return block;
  });
  return { ...obj, content: nextContent };
}

function formatMcpToolName(server: unknown, tool: unknown): string {
  const srv = typeof server === "string" && server.trim() ? server.trim() : "";
  const tl = typeof tool === "string" && tool.trim() ? tool.trim() : "tool";
  return srv ? `${srv}:${tl}` : tl;
}

function formatWebSearchInput(item: Record<string, unknown>): Record<string, unknown> {
  const action = item.action && typeof item.action === "object" ? (item.action as Record<string, unknown>) : undefined;
  const query =
    (typeof item.query === "string" && item.query) ||
    (typeof action?.query === "string" && action.query) ||
    (typeof action?.url === "string" && action.url) ||
    (typeof action?.pattern === "string" && action.pattern) ||
    "";
  return {
    query,
    ...(item.action !== undefined ? { action: item.action } : {}),
  };
}

function extractReasoningText(item: Record<string, unknown>): string {
  const summaryParts = Array.isArray(item.summary) ? item.summary : [];
  return summaryParts
    .map((p) => {
      if (typeof p === "string") return p;
      if (p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string") {
        return String((p as Record<string, unknown>).text);
      }
      return "";
    })
    .filter(Boolean)
    .join("\n\n");
}

function toFiniteNonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

const MAX_GENERATED_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_GENERATED_IMAGE_B64_CHARS = 21 * 1024 * 1024;

export function detectGeneratedImageFormat(buf: Buffer): { mimeType: string; ext: string } | null {
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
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
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { mimeType: "image/webp", ext: ".webp" };
  }
  return null;
}

function isInsideRealDir(rootDir: string, candidatePath: string): boolean {
  try {
    const realRoot = fs.realpathSync(rootDir);
    const realCandidate = fs.realpathSync(candidatePath);
    const rel = path.relative(realRoot, realCandidate);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

function readTrustedImageFile(filePath: string, allowedRoots: string[]): Buffer | null {
  try {
    const realCandidate = fs.realpathSync(filePath);
    if (!allowedRoots.some((root) => isInsideRealDir(root, realCandidate))) {
      return null;
    }
    const st = fs.statSync(realCandidate);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_GENERATED_IMAGE_BYTES) {
      return null;
    }
    return fs.readFileSync(realCandidate);
  } catch {
    return null;
  }
}

export function persistCodexGeneratedImage(opts: {
  item: Record<string, unknown>;
  sessionId: string;
  callId: string;
  codexHome: string;
  activeThreadId?: string;
  workspaceRoot: string;
  getSessionAttachmentsDir?: (sessionId: string) => string;
}): { url: string; storedName: string; diskPath: string; mimeType: string; size: number } | null {
  if (!opts.getSessionAttachmentsDir) return null;

  const { item, codexHome, workspaceRoot, activeThreadId, callId } = opts;
  const allowedRoots = [codexHome, workspaceRoot, os.tmpdir()];
  let buf: Buffer | null = null;

  if (typeof item.savedPath === "string" && item.savedPath.trim()) {
    buf = readTrustedImageFile(item.savedPath.trim(), allowedRoots);
  }

  if (!buf && typeof item.result === "string" && item.result.trim()) {
    const raw = item.result.trim();
    const rawB64 = raw.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
    if (rawB64.length > 0 && rawB64.length <= MAX_GENERATED_IMAGE_B64_CHARS) {
      const decoded = Buffer.from(rawB64, "base64");
      if (decoded.length > 0 && decoded.length <= MAX_GENERATED_IMAGE_BYTES) {
        buf = decoded;
      }
    }
  }

  if (
    !buf &&
    activeThreadId &&
    callId &&
    /^[a-zA-Z0-9._-]+$/.test(activeThreadId) &&
    /^[a-zA-Z0-9._-]+$/.test(callId)
  ) {
    for (const ext of [".png", ".jpg", ".jpeg", ".webp", ".gif"]) {
      const candidate = path.join(codexHome, "generated_images", activeThreadId, `${callId}${ext}`);
      buf = readTrustedImageFile(candidate, [codexHome]);
      if (buf) break;
    }
  }

  if (!buf) return null;
  const fmt = detectGeneratedImageFormat(buf);
  if (!fmt) return null;

  let dir: string;
  try {
    dir = opts.getSessionAttachmentsDir(opts.sessionId);
  } catch {
    return null;
  }

  const rawId = (typeof item.id === "string" && item.id.trim()) || callId || "generated-image";
  const cleanedBase =
    rawId
      .replace(/[^a-zA-Z0-9._-]/g, "_")
      .replace(/\.(png|jpe?g|webp|gif)$/i, "")
      .slice(0, 64) || "generated-image";
  const storedName = `${crypto.randomBytes(4).toString("hex")}-${cleanedBase}${fmt.ext}`;
  const diskPath = path.join(dir, storedName);
  try {
    fs.writeFileSync(diskPath, buf, { mode: 0o600 });
  } catch {
    return null;
  }

  return {
    url: `/api/sessions/${encodeURIComponent(opts.sessionId)}/attachments/${encodeURIComponent(storedName)}`,
    storedName,
    diskPath,
    mimeType: fmt.mimeType,
    size: buf.byteLength,
  };
}

function formatImageGenerationFailure(item: Record<string, unknown>): string {
  const failure =
    item.failure && typeof item.failure === "object"
      ? (item.failure as Record<string, unknown>)
      : undefined;
  if (failure) {
    const msg = typeof failure.message === "string" && failure.message.trim();
    if (msg) return msg;
    const type = typeof failure.type === "string" ? failure.type : "unknown";
    const limitId = typeof failure.limitId === "string" ? failure.limitId : "";
    const resetsAt = typeof failure.resetsAt === "number" ? failure.resetsAt : null;
    const parts = [`Image generation failed (${type})`];
    if (limitId) parts.push(`limit=${limitId}`);
    if (resetsAt !== null) parts.push(`resetsAt=${resetsAt}`);
    return parts.join(", ");
  }
  const status = typeof item.status === "string" ? item.status : "";
  return `Image generation failed (status=${status || "failed"}).`;
}

export interface CodexOpenAiAdapterOptions {
  spawner?: CodexAppServerSpawner;
  explicitCodexHome?: string;
  onRateLimitsUpdated?: (rawSnapshot: unknown, accountId?: string) => void;
  getModelSupportsVision?: (modelId: string) => boolean;
  getAccountType?: () => "chatgpt" | "apiKey" | "other" | null | undefined;
  getEgressProxy?: () => { url: string; required: boolean };
  getSessionAttachmentsDir?: (sessionId: string) => string;
}

export class CodexOpenAiAdapter implements AgentEngine {
  readonly id = "codex-openai" as const;
  readonly label = "Codex Official (ChatGPT Plus / App Server)";
  readonly description =
    "Official OpenAI Codex CLI via JSON-RPC 2.0 App Server (`codex app-server`) using ChatGPT Plus/Pro subscription or OpenAI account with token-by-token streaming.";
  readonly protocol = "codex app-server (JSON-RPC 2.0 stdio)";
  readonly supportsResume = true;

  private readonly options: CodexOpenAiAdapterOptions;

  constructor(options: CodexOpenAiAdapterOptions = {}) {
    this.options = options;
  }

  async checkAvailability(): Promise<AdapterStatus> {
    const binaryPath = findBinary("codex");
    if (!binaryPath) {
      return {
        id: this.id,
        label: this.label,
        description: this.description,
        protocol: this.protocol,
        supportsResume: this.supportsResume,
        available: false,
        reason: "Binary `codex` not found in PATH",
        installHint: "npm install -g @openai/codex",
      };
    }

    const version = await getBinaryVersion(binaryPath, this.options.getEgressProxy);
    return {
      id: this.id,
      label: this.label,
      description: this.description,
      protocol: this.protocol,
      supportsResume: this.supportsResume,
      available: true,
      binaryPath,
      version,
    };
  }

  async runTurn(
    input: RunTurnInput,
    emit: (event: StudioEvent) => void,
    signal: AbortSignal,
  ): Promise<RunTurnResult> {
    const binaryPath = findBinary("codex") ?? (this.options.spawner ? "codex" : undefined);
    if (!binaryPath) {
      throw new Error("Codex CLI (`codex`) is not installed.");
    }

    const proxyCfg = this.options.getEgressProxy?.();
    if (proxyCfg) {
      await assertEgressProxyReady({
        proxyUrl: proxyCfg.url,
        required: proxyCfg.required,
      });
    }

    const codexHome = ensureCodexOpenAiHomeConfig(
      input.codexHome ?? this.options.explicitCodexHome,
    );
    const modelSupportsVision = this.options.getModelSupportsVision
      ? this.options.getModelSupportsVision(input.model)
      : true;
    const imageAttachments = modelSupportsVision
      ? (input.attachedContext ?? []).filter(
          (ctx) => ctx.kind === "upload" && ctx.mimeType?.startsWith("image/"),
        )
      : [];
    const promptText = formatPromptWithContext(input.prompt, input.attachedContext, {
      nativeImages: imageAttachments.length > 0,
      remoteNode: Boolean(input.nodeMcp),
    });

    const sandbox = input.nodeMcp || input.hqMcp
      ? ("read-only" as const)
      : mapSandboxMode(input.permissionMode);

    const extraEnv: Record<string, string> = {
      ...buildEgressProxyEnv(proxyCfg?.url),
    };
    if (input.taskMcp) {
      extraEnv[input.taskMcp.envVarName] = input.taskMcp.bearerToken;
    }
    if (input.conversationsMcp) {
      extraEnv[input.conversationsMcp.envVarName] = input.conversationsMcp.bearerToken;
    }
    if (input.subagentMcp) {
      extraEnv[input.subagentMcp.envVarName] = input.subagentMcp.bearerToken;
    }
    if (input.todoMcp) {
      extraEnv[input.todoMcp.envVarName] = input.todoMcp.bearerToken;
    }
    if (input.widgetMcp) {
      extraEnv[input.widgetMcp.envVarName] = input.widgetMcp.bearerToken;
    }
    if (input.skillsMcp) {
      extraEnv[input.skillsMcp.envVarName] = input.skillsMcp.bearerToken;
    }
    if (input.nodeMcp) {
      extraEnv[input.nodeMcp.envVarName] = input.nodeMcp.bearerToken;
    }
    if (input.hqMcp) {
      extraEnv[input.hqMcp.envVarName] = input.hqMcp.bearerToken;
    }
    if (input.extMcp && input.extMcp.servers.length > 0) {
      extraEnv[input.extMcp.envVarName] = input.extMcp.bearerToken;
    }

    const args = buildCodexOpenAiTurnArgs(input, sandbox);
    const childEnv = buildCodexOpenAiEnv(codexHome, extraEnv);

    const emittedToolCalls = new Set<string>();
    const streamedTextIds = new Set<string>();
    const streamedReasoningIds = new Set<string>();
    const reasoning = {
      completed: 0, missingSummaryArray: 0, summaryParts: 0,
      summaryChars: 0, streamedChars: 0, empty: 0,
    };
    const emitThinkingStatus = (blockId: string, phase: "started" | "completed") => {
      emit({
        type: "thinking_status", sessionId: input.sessionId, turnId: input.turnId,
        blockId, phase, at: Date.now(),
      });
    };
    const eventCounts: Record<string, number> = {};
    const unknownEvents = new Set<string>();
    let activeThreadId = input.externalSessionId;
    let codexTurnId: string | undefined;
    let aborted = signal.aborted;
    let emittedTurnError = false;

    let lastUsageSignature = "";
    let turnInputTokens = 0;
    let turnOutputTokens = 0;
    let turnCachedTokens = 0;
    let turnCacheWriteTokens = 0;

    let resolveTurn!: (turn: Record<string, unknown>) => void;
    let rejectTurn!: (err: Error) => void;
    const turnDonePromise = new Promise<Record<string, unknown>>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    let turnSettled = false;

    const settleSuccess = (turn: Record<string, unknown>) => {
      if (turnSettled) return;
      turnSettled = true;
      resolveTurn(turn);
    };
    const settleFailure = (err: Error) => {
      if (turnSettled) return;
      turnSettled = true;
      rejectTurn(err);
    };

    const bumpEvent = (key: string) => {
      eventCounts[key] = (eventCounts[key] ?? 0) + 1;
    };
    const recordUnknown = (key: string) => {
      if (unknownEvents.size < 15) unknownEvents.add(key);
    };

    const denyLocalTools = Boolean(input.nodeMcp) || sandbox === "read-only";

    const emitToolStartIfNeeded = (callId: string, item: Record<string, unknown>) => {
      if (emittedToolCalls.has(callId)) return;
      const itemType = typeof item.type === "string" ? item.type : "";
      if (itemType === "mcpToolCall") {
        emittedToolCalls.add(callId);
        emit({
          type: "tool_call",
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolCallId: callId,
          toolName: formatMcpToolName(item.server, item.tool),
          input: item.arguments ?? {},
        });
      } else if (itemType === "commandExecution") {
        emittedToolCalls.add(callId);
        emit({
          type: "tool_call",
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolCallId: callId,
          toolName: "Bash",
          input: { command: typeof item.command === "string" ? item.command : "" },
        });
      } else if (itemType === "fileChange") {
        emittedToolCalls.add(callId);
        emit({
          type: "tool_call",
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolCallId: callId,
          toolName: "FileChange",
          input: item.changes ?? {},
        });
      } else if (itemType === "webSearch") {
        emittedToolCalls.add(callId);
        emit({
          type: "tool_call",
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolCallId: callId,
          toolName: "WebSearch",
          input: formatWebSearchInput(item),
        });
      } else if (itemType === "collabAgentToolCall") {
        emittedToolCalls.add(callId);
        emit({
          type: "tool_call",
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolCallId: callId,
          toolName: `Subagent:${typeof item.tool === "string" ? item.tool : "agent"}`,
          input: {
            prompt: item.prompt ?? undefined,
            receiver_thread_ids: Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : [],
          },
        });
      } else if (itemType === "dynamicToolCall") {
        emittedToolCalls.add(callId);
        emit({
          type: "tool_call",
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolCallId: callId,
          toolName: formatMcpToolName(item.namespace, item.tool),
          input: item.arguments ?? {},
        });
      } else if (itemType === "imageView") {
        emittedToolCalls.add(callId);
        emit({
          type: "tool_call",
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolCallId: callId,
          toolName: "ImageView",
          input: { path: item.path ?? "" },
        });
      } else if (itemType === "imageGeneration") {
        emittedToolCalls.add(callId);
        emit({
          type: "tool_call",
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolCallId: callId,
          toolName: "ImageGeneration",
          input:
            typeof item.revisedPrompt === "string" && item.revisedPrompt
              ? { prompt: item.revisedPrompt }
              : {},
        });
      }
    };

    const client = new CodexAppServerClient({
      binaryPath,
      args,
      cwd: input.workspaceRoot,
      env: childEnv,
      spawner: this.options.spawner,
      onServerRequest: (method) => {
        if (method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval") {
          return { decision: denyLocalTools ? "decline" : "accept" };
        }
        if (method === "execCommandApproval" || method === "applyPatchApproval") {
          return { decision: denyLocalTools ? "denied" : "approved" };
        }
        if (method === "mcpServer/elicitation/request") {
          return { action: "cancel" };
        }
        if (method === "item/permissions/requestApproval") {
          return { permissions: {}, scope: "turn" };
        }
        if (method === "item/tool/requestUserInput") {
          return { answers: {} };
        }
        if (method === "item/tool/call") {
          return { contentItems: [], success: false };
        }
        return {};
      },
      onNotification: (method, params) => {
        const paramThreadId = typeof params.threadId === "string" ? params.threadId : undefined;
        const itemObj =
          params.item && typeof params.item === "object"
            ? (params.item as Record<string, unknown>)
            : undefined;
        const eventKey = itemObj?.type ? `${method}:${String(itemObj.type)}` : method;
        bumpEvent(eventKey);

        if (method === "account/rateLimits/updated") {
          if (params.rateLimits !== undefined) {
            this.options.onRateLimitsUpdated?.(params.rateLimits, input.accountId);
          }
          return;
        }

        if (method === "thread/started") {
          const thr = params.thread as Record<string, unknown> | undefined;
          const tid = typeof thr?.id === "string" ? thr.id : undefined;
          if (tid && !activeThreadId) {
            activeThreadId = tid;
            input.onExternalSessionId?.(tid);
          }
          return;
        }

        // Scope thread-specific events to the active parent thread once known
        if (activeThreadId && paramThreadId && paramThreadId !== activeThreadId) {
          return;
        }

        if (method === "item/agentMessage/delta") {
          const delta = typeof params.delta === "string" ? params.delta : "";
          const itemId = typeof params.itemId === "string" ? params.itemId : "msg";
          if (delta) {
            streamedTextIds.add(itemId);
            emit({
              type: "text_delta",
              sessionId: input.sessionId,
              turnId: input.turnId,
              delta,
              blockId: itemId,
            });
          }
          return;
        }

        if (method === "item/plan/delta") {
          const delta = typeof params.delta === "string" ? params.delta : "";
          const itemId = typeof params.itemId === "string" ? params.itemId : "plan";
          if (delta) {
            const blockId = `plan:${itemId}`;
            streamedTextIds.add(blockId);
            emit({
              type: "text_delta",
              sessionId: input.sessionId,
              turnId: input.turnId,
              delta,
              blockId,
            });
          }
          return;
        }

        if (method === "item/reasoning/summaryTextDelta") {
          const delta = typeof params.delta === "string" ? params.delta : "";
          const itemId = typeof params.itemId === "string" ? params.itemId : "reason";
          if (delta) {
            streamedReasoningIds.add(itemId);
            reasoning.streamedChars += delta.length;
            emit({
              type: "thinking_delta",
              sessionId: input.sessionId,
              turnId: input.turnId,
              delta,
              blockId: itemId,
            });
          }
          return;
        }

        if (method === "item/reasoning/summaryPartAdded") {
          const itemId = typeof params.itemId === "string" ? params.itemId : "reason";
          const summaryIndex = typeof params.summaryIndex === "number" ? params.summaryIndex : 0;
          if (summaryIndex > 0 && streamedReasoningIds.has(itemId)) {
            emit({
              type: "thinking_delta",
              sessionId: input.sessionId,
              turnId: input.turnId,
              delta: "\n\n",
              blockId: itemId,
            });
          }
          return;
        }

        if (method === "item/started" && itemObj) {
          if (itemObj.type === "reasoning") {
            emitThinkingStatus(typeof itemObj.id === "string" ? itemObj.id : "reason", "started");
            return;
          }
          const callId =
            typeof itemObj.id === "string"
              ? itemObj.id
              : `codex-openai-${emittedToolCalls.size + 1}`;
          emitToolStartIfNeeded(callId, itemObj);
          return;
        }

        if (method === "item/completed" && itemObj) {
          const itemType = typeof itemObj.type === "string" ? itemObj.type : "";
          const callId = typeof itemObj.id === "string" ? itemObj.id : "codex-openai-item";

          if (itemType === "agentMessage") {
            const text = typeof itemObj.text === "string" ? itemObj.text : "";
            if (text && !streamedTextIds.has(callId)) {
              streamedTextIds.add(callId);
              emit({
                type: "text_delta",
                sessionId: input.sessionId,
                turnId: input.turnId,
                delta: text,
                blockId: callId,
              });
            }
            return;
          }

          if (itemType === "plan") {
            const text = typeof itemObj.text === "string" ? itemObj.text : "";
            const blockId = `plan:${callId}`;
            if (text && !streamedTextIds.has(blockId)) {
              streamedTextIds.add(blockId);
              emit({
                type: "text_delta",
                sessionId: input.sessionId,
                turnId: input.turnId,
                delta: text,
                blockId,
              });
            }
            return;
          }

          if (itemType === "reasoning") {
            const blockId = typeof itemObj.id === "string" ? itemObj.id : "reason";
            const full = extractReasoningText(itemObj);
            reasoning.completed++;
            if (Array.isArray(itemObj.summary)) reasoning.summaryParts += itemObj.summary.length;
            else reasoning.missingSummaryArray++;
            reasoning.summaryChars += full.length;
            if (!streamedReasoningIds.has(blockId)) {
              if (full.trim()) {
                streamedReasoningIds.add(blockId);
                emit({
                  type: "thinking_delta",
                  sessionId: input.sessionId,
                  turnId: input.turnId,
                  delta: full,
                  blockId,
                });
              } else {
                reasoning.empty++;
              }
            }
            emitThinkingStatus(blockId, "completed");
            return;
          }

          if (itemType === "mcpToolCall") {
            emitToolStartIfNeeded(callId, itemObj);
            const sanitized = sanitizeMcpResultForLog(itemObj.result ?? itemObj.error ?? "");
            emit({
              type: "tool_result",
              sessionId: input.sessionId,
              turnId: input.turnId,
              toolCallId: callId,
              toolName: formatMcpToolName(itemObj.server, itemObj.tool),
              output: JSON.stringify(sanitized, null, 2).slice(0, 12000),
              isError: Boolean(itemObj.error) || itemObj.status === "failed",
            });
            return;
          }

          if (itemType === "commandExecution") {
            emitToolStartIfNeeded(callId, itemObj);
            const exitCode = typeof itemObj.exitCode === "number" ? itemObj.exitCode : null;
            emit({
              type: "tool_result",
              sessionId: input.sessionId,
              turnId: input.turnId,
              toolCallId: callId,
              toolName: "Bash",
              output: String(itemObj.aggregatedOutput ?? "").slice(0, 12000),
              isError:
                (exitCode !== null && exitCode !== 0) || itemObj.status === "failed",
            });
            return;
          }

          if (itemType === "fileChange") {
            emitToolStartIfNeeded(callId, itemObj);
            emit({
              type: "tool_result",
              sessionId: input.sessionId,
              turnId: input.turnId,
              toolCallId: callId,
              toolName: "FileChange",
              output: JSON.stringify(itemObj.changes ?? {}, null, 2).slice(0, 12000),
              isError: itemObj.status === "failed",
            });
            return;
          }

          if (itemType === "webSearch") {
            emitToolStartIfNeeded(callId, itemObj);
            emit({
              type: "tool_result",
              sessionId: input.sessionId,
              turnId: input.turnId,
              toolCallId: callId,
              toolName: "WebSearch",
              output: JSON.stringify(itemObj.action ?? { query: itemObj.query ?? "" }, null, 2).slice(
                0,
                12000,
              ),
              isError: false,
            });
            return;
          }

          if (itemType === "collabAgentToolCall") {
            emitToolStartIfNeeded(callId, itemObj);
            const states =
              itemObj.agentsStates && typeof itemObj.agentsStates === "object"
                ? (itemObj.agentsStates as Record<string, { status?: string; message?: string }>)
                : undefined;
            const statesText = states
              ? Object.entries(states)
                  .map(
                    ([tid, st]) =>
                      `[${tid.slice(0, 8)}] (${st.status ?? "done"}): ${st.message ?? ""}`,
                  )
                  .join("\n\n")
              : JSON.stringify({
                  receiverThreadIds: Array.isArray(itemObj.receiverThreadIds)
                    ? itemObj.receiverThreadIds
                    : [],
                });
            emit({
              type: "tool_result",
              sessionId: input.sessionId,
              turnId: input.turnId,
              toolCallId: callId,
              toolName: `Subagent:${typeof itemObj.tool === "string" ? itemObj.tool : "agent"}`,
              output: statesText.slice(0, 12000),
              isError: itemObj.status === "failed",
            });
            return;
          }

          if (itemType === "dynamicToolCall") {
            emitToolStartIfNeeded(callId, itemObj);
            emit({
              type: "tool_result",
              sessionId: input.sessionId,
              turnId: input.turnId,
              toolCallId: callId,
              toolName: formatMcpToolName(itemObj.namespace, itemObj.tool),
              output: JSON.stringify(itemObj.contentItems ?? [], null, 2).slice(0, 12000),
              isError: itemObj.success === false || itemObj.status === "failed",
            });
            return;
          }

          if (itemType === "imageView") {
            emitToolStartIfNeeded(callId, itemObj);
            emit({
              type: "tool_result",
              sessionId: input.sessionId,
              turnId: input.turnId,
              toolCallId: callId,
              toolName: "ImageView",
              output: String(itemObj.path ?? ""),
              isError: false,
            });
            return;
          }

          if (itemType === "imageGeneration") {
            emitToolStartIfNeeded(callId, itemObj);
            const genStatus = typeof itemObj.status === "string" ? itemObj.status.toLowerCase() : "";
            const isFailed = genStatus === "failed" || Boolean(itemObj.failure);
            if (isFailed) {
              emit({
                type: "tool_result",
                sessionId: input.sessionId,
                turnId: input.turnId,
                toolCallId: callId,
                toolName: "ImageGeneration",
                output: formatImageGenerationFailure(itemObj),
                isError: true,
              });
              return;
            }

            const persisted = persistCodexGeneratedImage({
              item: itemObj,
              sessionId: input.sessionId,
              callId,
              codexHome,
              activeThreadId,
              workspaceRoot: input.workspaceRoot,
              getSessionAttachmentsDir: this.options.getSessionAttachmentsDir,
            });
            const markdown = persisted ? `![Generated image](${persisted.url})` : undefined;
            const revisedPrompt =
              typeof itemObj.revisedPrompt === "string" && itemObj.revisedPrompt.trim()
                ? itemObj.revisedPrompt.trim().slice(0, 1500)
                : undefined;

            emit({
              type: "tool_result",
              sessionId: input.sessionId,
              turnId: input.turnId,
              toolCallId: callId,
              toolName: "ImageGeneration",
              output: JSON.stringify(
                persisted
                  ? {
                      url: persisted.url,
                      markdown,
                      mimeType: persisted.mimeType,
                      size: persisted.size,
                      ...(revisedPrompt ? { revisedPrompt } : {}),
                    }
                  : {
                      ...(revisedPrompt ? { revisedPrompt } : {}),
                      note: "Image generated but could not be persisted to session attachments.",
                    },
                null,
                2,
              ),
              isError: false,
            });

            if (markdown) {
              const blockId = `imagegen:${callId}`;
              if (!streamedTextIds.has(blockId)) {
                streamedTextIds.add(blockId);
                emit({
                  type: "text_delta",
                  sessionId: input.sessionId,
                  turnId: input.turnId,
                  delta: markdown,
                  blockId,
                });
              }
            }
            return;
          }

          if (itemType === "contextCompaction") {
            emit({
              type: "status",
              sessionId: input.sessionId,
              turnId: input.turnId,
              message: "Codex compacted conversation context.",
            });
            return;
          }

          if (itemType !== "userMessage" && itemType !== "hookPrompt") {
            recordUnknown(eventKey);
          }
          return;
        }

        if (method === "thread/tokenUsage/updated") {
          const tokenUsage =
            params.tokenUsage && typeof params.tokenUsage === "object"
              ? (params.tokenUsage as Record<string, unknown>)
              : undefined;
          if (!tokenUsage) return;

          const total =
            tokenUsage.total && typeof tokenUsage.total === "object"
              ? (tokenUsage.total as Record<string, unknown>)
              : undefined;
          const last =
            tokenUsage.last && typeof tokenUsage.last === "object"
              ? (tokenUsage.last as Record<string, unknown>)
              : undefined;
          if (!last) return;

          const sig = total
            ? `${toFiniteNonNeg(total.totalTokens)}:${toFiniteNonNeg(total.inputTokens)}:${toFiniteNonNeg(total.outputTokens)}:${toFiniteNonNeg(total.cachedInputTokens)}`
            : `last:${toFiniteNonNeg(last.totalTokens)}:${toFiniteNonNeg(last.inputTokens)}:${toFiniteNonNeg(last.outputTokens)}`;

          if (sig !== lastUsageSignature) {
            lastUsageSignature = sig;
            turnInputTokens += toFiniteNonNeg(last.inputTokens);
            turnOutputTokens += toFiniteNonNeg(last.outputTokens);
            turnCachedTokens += toFiniteNonNeg(last.cachedInputTokens);
            turnCacheWriteTokens += toFiniteNonNeg(last.cacheWriteInputTokens);
          }

          const lastTotal = toFiniteNonNeg(last.totalTokens);
          const contextUsedTokens =
            lastTotal > 0
              ? lastTotal
              : toFiniteNonNeg(last.inputTokens) + toFiniteNonNeg(last.outputTokens);
          const modelContextWindow =
            typeof tokenUsage.modelContextWindow === "number" &&
            Number.isFinite(tokenUsage.modelContextWindow) &&
            tokenUsage.modelContextWindow > 0
              ? tokenUsage.modelContextWindow
              : undefined;

          const accountType = this.options.getAccountType?.();
          const totalCostNote =
            accountType === "apiKey"
              ? "Billed via OpenAI API Key (Codex App Server)"
              : "Included in ChatGPT Subscription (Codex App Server)";

          emit({
            type: "usage",
            sessionId: input.sessionId,
            turnId: input.turnId,
            usage: {
              inputTokens: turnInputTokens,
              outputTokens: turnOutputTokens,
              cachedTokens: turnCachedTokens,
              cacheWriteTokens: turnCacheWriteTokens,
              contextUsedTokens,
              ...(modelContextWindow !== undefined ? { contextWindowTokens: modelContextWindow } : {}),
              totalCostNote,
            },
          });
          return;
        }

        if (method === "error") {
          const willRetry = Boolean(params.willRetry);
          const errObj =
            params.error && typeof params.error === "object"
              ? (params.error as Record<string, unknown>)
              : undefined;
          const msg =
            (typeof errObj?.message === "string" && errObj.message) ||
            (typeof params.message === "string" && params.message) ||
            "Codex turn error";
          if (willRetry) {
            emit({
              type: "status",
              sessionId: input.sessionId,
              turnId: input.turnId,
              message: msg,
            });
          } else {
            emittedTurnError = true;
            emit({
              type: "error",
              sessionId: input.sessionId,
              turnId: input.turnId,
              code: "CODEX_OPENAI_ERROR",
              message: msg,
            });
          }
          return;
        }

        if (method === "turn/completed") {
          const turnObj =
            params.turn && typeof params.turn === "object"
              ? (params.turn as Record<string, unknown>)
              : {};
          const completedTurnId = typeof turnObj.id === "string" ? turnObj.id : undefined;
          if (!codexTurnId || !completedTurnId || completedTurnId === codexTurnId) {
            settleSuccess(turnObj);
          }
          return;
        }

        if (method === "thread/name/updated") {
          const rawName =
            (typeof params.threadName === "string" && params.threadName) ||
            (typeof params.name === "string" && params.name) ||
            (typeof params.title === "string" && params.title) ||
            "";
          const trimmedName = rawName.trim();
          if (trimmedName) {
            input.onSessionTitle?.(trimmedName);
          }
          return;
        }

        if (
          method !== "turn/started" &&
          method !== "account/updated" &&
          method !== "item/commandExecution/outputDelta" &&
          method !== "item/fileChange/outputDelta" &&
          method !== "item/fileChange/patchUpdated" &&
          method !== "item/mcpToolCall/progress" &&
          method !== "turn/diff/updated" &&
          method !== "turn/plan/updated" &&
          method !== "thread/status/changed" &&
          method !== "rawResponse/completed" &&
          method !== "rawResponseItem/completed"
        ) {
          recordUnknown(eventKey);
        }
      },
      onClose: ({ code, stderr, error }) => {
        if (aborted) {
          settleSuccess({ status: "interrupted" });
          return;
        }
        settleFailure(
          error ??
            new Error(
              stderr ||
                `Codex App Server exited unexpectedly (code=${code === null ? "null" : String(code)}) before turn completed.`,
            ),
        );
      },
    });

    const onAbort = () => {
      aborted = true;
      if (activeThreadId && codexTurnId && !client.isClosed) {
        void client
          .request(
            "turn/interrupt",
            { threadId: activeThreadId, turnId: codexTurnId },
            { timeoutMs: 2000, retriesOnOverload: 0 },
          )
          .catch(() => {
            client.close();
          });
        const forceClose = setTimeout(() => {
          if (!turnSettled) {
            client.close();
          }
        }, 2000);
        forceClose.unref?.();
      } else {
        client.close();
        settleSuccess({ status: "interrupted" });
      }
    };

    if (signal.aborted) {
      onAbort();
      client.close();
      return { externalSessionId: activeThreadId, aborted: true };
    }
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      await client.initialize();

      const devInstructions = input.systemPrompt?.trim() || undefined;
      if (input.externalSessionId) {
        const resumeRes = await client.request<{ thread?: { id?: string } }>("thread/resume", {
          threadId: input.externalSessionId,
          model: input.model,
          cwd: input.workspaceRoot,
          approvalPolicy: "never",
          sandbox,
          excludeTurns: true,
          ...(devInstructions ? { developerInstructions: devInstructions } : {}),
        });
        if (resumeRes?.thread?.id) {
          activeThreadId = resumeRes.thread.id;
          input.onExternalSessionId?.(activeThreadId);
        }
      } else {
        const startRes = await client.request<{ thread?: { id?: string } }>("thread/start", {
          model: input.model,
          cwd: input.workspaceRoot,
          approvalPolicy: "never",
          sandbox,
          ...(devInstructions ? { developerInstructions: devInstructions } : {}),
        });
        const newTid = startRes?.thread?.id;
        if (!newTid) {
          throw new Error("Codex App Server did not return thread.id from thread/start.");
        }
        activeThreadId = newTid;
        input.onExternalSessionId?.(newTid);
      }

      if (!activeThreadId) {
        throw new Error("Missing Codex thread ID.");
      }

      if (aborted || signal.aborted) {
        return { externalSessionId: activeThreadId, aborted: true };
      }

      const userInputs: Array<Record<string, unknown>> = [];
      for (const img of imageAttachments) {
        userInputs.push({ type: "localImage", path: img.path });
      }
      userInputs.push({ type: "text", text: promptText, text_elements: [] });

      const reasoningSummary = resolveCodexOpenAiReasoningSummary(input.thinkingLevel);
      const turnStartRes = await client.request<{ turn?: { id?: string } }>("turn/start", {
        threadId: activeThreadId,
        input: userInputs,
        model: input.model,
        cwd: input.workspaceRoot,
        approvalPolicy: "never",
        ...(input.thinkingLevel ? { effort: input.thinkingLevel } : {}),
        summary: reasoningSummary,
      });
      if (turnStartRes?.turn?.id) {
        codexTurnId = turnStartRes.turn.id;
      }

      const completedTurn = await turnDonePromise;
      const status = typeof completedTurn.status === "string" ? completedTurn.status : "completed";
      const turnErr =
        completedTurn.error && typeof completedTurn.error === "object"
          ? (completedTurn.error as Record<string, unknown>)
          : undefined;

      const nonJsonStats = client.getNonJsonStats();
      const stderrPreview = client.getStderrPreview();
      const diagnostics = {
        eventCounts,
        reasoning: reasoning.completed || reasoning.streamedChars ? reasoning : undefined,
        unknownEvents: unknownEvents.size > 0 ? Array.from(unknownEvents) : undefined,
        nonJsonLineCount:
          nonJsonStats.nonJsonLineCount > 0 ? nonJsonStats.nonJsonLineCount : undefined,
        nonJsonSamples:
          nonJsonStats.nonJsonSamples.length > 0 ? nonJsonStats.nonJsonSamples : undefined,
        stderrPreview: stderrPreview ? stderrPreview.slice(0, 1500) : undefined,
      };

      if (aborted || status === "interrupted") {
        return { externalSessionId: activeThreadId, aborted: true, diagnostics };
      }

      if (status === "failed" && !emittedTurnError) {
        const msg =
          (typeof turnErr?.message === "string" && turnErr.message) ||
          stderrPreview ||
          "Codex turn failed.";
        emit({
          type: "error",
          sessionId: input.sessionId,
          turnId: input.turnId,
          code: "CODEX_OPENAI_TURN_FAILED",
          message: msg,
        });
      }

      return { externalSessionId: activeThreadId, aborted: false, diagnostics };
    } catch (err) {
      if (aborted || signal.aborted) {
        return { externalSessionId: activeThreadId, aborted: true };
      }
      throw err;
    } finally {
      signal.removeEventListener("abort", onAbort);
      client.close();
    }
  }
}
