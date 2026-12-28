import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  AgyOrchestratorConfig,
  ConversationsMcpConfig,
  ExtMcpTurnConfig,
  HqMcpConfig,
  NodeMcpConfig,
  SkillsMcpConfig,
  SubagentMcpConfig,
  TaskMcpConfig,
  TodoMcpConfig,
  WidgetMcpConfig,
} from "@studio/protocol";
import { ensureSharedDirSymlink, unlinkIfSymlink } from "../accounts/profile-store.js";
import { extractAcpMcpCall } from "./helpers.js";

export interface AcpHttpMcpServerSpec {
  type: "http";
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}

const PURE_HUB_DENY_RULES = ["command(*)", "execute_url(*)"] as const;
const PURE_HUB_ALLOW_RULES = [
  "mcp(studio_node/*)",
  "mcp(studio_tasks/*)",
  "mcp(studio_conversations/*)",
  "mcp(studio_subagent/*)",
  "mcp(studio_todo/*)",
  "mcp(studio_widgets/*)",
  "mcp(studio_skills/*)",
  "mcp(studio_hq/*)",
  "mcp(studio_sf/*)",
] as const;
const LEGACY_PURE_HUB_ALLOW_RULES = new Set(["mcp(studio_node)", "mcp(studio_tasks)"]);

export function getAgyHubHome(explicitHome?: string): string {
  if (explicitHome?.trim()) return explicitHome.trim();
  const cfgBase =
    process.env.STUDIO_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "token-studio");
  return path.join(cfgBase, "agy-home");
}

export function getAgyHubBrainRoot(agyHome: string): string {
  return path.join(agyHome, ".gemini", "antigravity-cli", "brain");
}

const AGY_SHARED_SUBDIRS = ["conversations", "brain", "annotations"] as const;

export function hasAgyHubAuthToken(agyHome: string): boolean {
  const tokenPath = path.join(
    agyHome,
    ".gemini",
    "antigravity-cli",
    "antigravity-oauth-token-unified",
  );
  try {
    return fs.existsSync(tokenPath) && fs.statSync(tokenPath).size > 0;
  } catch {
    return false;
  }
}

/**
 * Symlinks shared AGY conversation/brain/annotations directories from a per-account
 * profile HOME to the base Hub `agyHome` so switching accounts inside the same
 * conversation seamlessly shares history while keeping OAuth tokens & caches isolated.
 */
export function ensureAgyProfileSharedLinks(profileHome: string, baseAgyHome: string): void {
  const resolvedProfile = path.resolve(profileHome);
  const resolvedBase = path.resolve(baseAgyHome);
  if (resolvedProfile === resolvedBase) return;
  const baseCli = path.join(resolvedBase, ".gemini", "antigravity-cli");
  const profileCli = path.join(resolvedProfile, ".gemini", "antigravity-cli");
  for (const sub of AGY_SHARED_SUBDIRS) {
    ensureSharedDirSymlink(path.join(baseCli, sub), path.join(profileCli, sub));
  }
}

export function cleanupAgyProfileSharedLinks(profileHome: string): void {
  const profileCli = path.join(path.resolve(profileHome), ".gemini", "antigravity-cli");
  for (const sub of AGY_SHARED_SUBDIRS) {
    unlinkIfSymlink(path.join(profileCli, sub));
  }
}

export function normalizeAgyOrchestratorConfig(
  raw?: Partial<AgyOrchestratorConfig> | null,
): AgyOrchestratorConfig {
  const planner = typeof raw?.planner === "string" ? raw.planner.trim() : "";
  const executor = typeof raw?.executor === "string" ? raw.executor.trim() : "";
  return { planner, executor };
}

export function readAgyOrchestratorConfig(explicitHome?: string): AgyOrchestratorConfig {
  const agyHome = getAgyHubHome(explicitHome);
  const settingsPath = path.join(agyHome, ".gemini", "antigravity-cli", "settings.json");
  try {
    if (!fs.existsSync(settingsPath)) return { planner: "", executor: "" };
    const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { planner: "", executor: "" };
    }
    const orch = (parsed as Record<string, unknown>).orchestrator;
    if (!orch || typeof orch !== "object" || Array.isArray(orch)) {
      return { planner: "", executor: "" };
    }
    const rec = orch as Record<string, unknown>;
    return {
      planner: typeof rec.planner === "string" ? rec.planner.trim() : "",
      executor: typeof rec.executor === "string" ? rec.executor.trim() : "",
    };
  } catch {
    return { planner: "", executor: "" };
  }
}

export interface EnsureAgyHubHomeOptions {
  /** When provided, sets (or clears when both roles are empty) the `orchestrator` key in settings.json. */
  orchestrator?: AgyOrchestratorConfig;
}

/**
 * Ensures the isolated Hub `agy` HOME exists and enforces Pure Hub permission
 * guardrails inside `<agyHome>/.gemini/antigravity-cli/settings.json` so Hub-side
 * `agy acp` cannot execute VPS shell commands or browse outside MCP.
 */
export function ensureAgyHubHome(
  explicitHome?: string,
  opts?: EnsureAgyHubHomeOptions,
): string {
  const agyHome = getAgyHubHome(explicitHome);
  const cliDir = path.join(agyHome, ".gemini", "antigravity-cli");
  fs.mkdirSync(cliDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(agyHome, ".config"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(agyHome, ".local", "share"), { recursive: true, mode: 0o700 });

  const settingsPath = path.join(cliDir, "settings.json");
  let existing: Record<string, unknown> = {};
  if (fs.existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      existing = {};
    }
  }

  const existingPerms =
    existing.permissions &&
    typeof existing.permissions === "object" &&
    !Array.isArray(existing.permissions)
      ? (existing.permissions as Record<string, unknown>)
      : {};
  const existingDeny = Array.isArray(existingPerms.deny)
    ? existingPerms.deny.filter((v): v is string => typeof v === "string")
    : [];
  const existingAllow = Array.isArray(existingPerms.allow)
    ? existingPerms.allow.filter(
        (v): v is string => typeof v === "string" && !LEGACY_PURE_HUB_ALLOW_RULES.has(v),
      )
    : [];

  const mergedDeny = [...new Set([...PURE_HUB_DENY_RULES, ...existingDeny])];
  const mergedAllow = [...new Set([...PURE_HUB_ALLOW_RULES, ...existingAllow])];

  const nextSettings: Record<string, unknown> = {
    ...existing,
    toolPermission: "request-review",
    enableTerminalSandbox: false,
    allowNonWorkspaceAccess: false,
    permissions: {
      ...existingPerms,
      deny: mergedDeny,
      allow: mergedAllow,
    },
  };

  if (opts?.orchestrator !== undefined) {
    const normalized = normalizeAgyOrchestratorConfig(opts.orchestrator);
    if (normalized.planner || normalized.executor) {
      nextSettings.orchestrator = {
        planner: normalized.planner,
        executor: normalized.executor,
      };
    } else {
      delete nextSettings.orchestrator;
    }
  }

  const payload = `${JSON.stringify(nextSettings, null, 2)}\n`;
  const tmpPath = `${settingsPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, settingsPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }

  return agyHome;
}

export function writeAgyOrchestratorConfig(
  explicitHome: string | undefined,
  config: Partial<AgyOrchestratorConfig>,
): AgyOrchestratorConfig {
  const normalized = normalizeAgyOrchestratorConfig(config);
  ensureAgyHubHome(explicitHome, { orchestrator: normalized });
  return normalized;
}

/**
 * Builds an isolated environment for Hub-hosted `agy` processes:
 * - Isolated `HOME` / `XDG_*` inside `agyHome`
 * - `DBUS_SESSION_BUS_ADDRESS=""` so headless VPS never hangs waiting for desktop keyring
 * - Strips unrelated third-party provider API keys
 * - Merges fail-closed Egress Proxy env (with `NO_PROXY=127.0.0.1,localhost,::1`)
 */
export function buildAgyHubEnv(
  agyHome: string,
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") out[k] = v;
  }

  delete out.OPENAI_API_KEY;
  delete out.OPENAI_BASE_URL;
  delete out.ANTHROPIC_API_KEY;
  delete out.ANTHROPIC_AUTH_TOKEN;
  delete out.TOKEN_STUDIO_CODEX_KEY;
  delete out.TOKEN_PLAN_API_KEY;
  delete out.ALIBABA_TOKEN_PLAN_API_KEY;
  delete out.STUDIO_TASK_MCP_TOKEN;
  delete out.STUDIO_CONV_MCP_TOKEN;
  delete out.STUDIO_SUBAGENT_MCP_TOKEN;
  delete out.STUDIO_NODE_MCP_TOKEN;
  delete out.STUDIO_EXT_MCP_TOKEN;
  delete out.CODEX_HOME;

  out.HOME = agyHome;
  out.XDG_CONFIG_HOME = path.join(agyHome, ".config");
  out.XDG_DATA_HOME = path.join(agyHome, ".local", "share");
  out.DBUS_SESSION_BUS_ADDRESS = "";

  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Converts Token Studio's per-turn internal HTTP MCP configs into the ACP
 * `session/new` & `session/resume` `mcpServers` specification accepted by `agy acp`.
 */
export function buildAgyMcpServers(opts: {
  nodeMcp?: NodeMcpConfig;
  taskMcp?: TaskMcpConfig;
  conversationsMcp?: ConversationsMcpConfig;
  subagentMcp?: SubagentMcpConfig;
  todoMcp?: TodoMcpConfig;
  widgetMcp?: WidgetMcpConfig;
  skillsMcp?: SkillsMcpConfig;
  hqMcp?: HqMcpConfig;
  extMcp?: ExtMcpTurnConfig;
}): AcpHttpMcpServerSpec[] {
  const out: AcpHttpMcpServerSpec[] = [];

  if (opts.nodeMcp) {
    out.push({
      type: "http",
      name: "studio_node",
      url: opts.nodeMcp.url,
      headers: [{ name: "Authorization", value: `Bearer ${opts.nodeMcp.bearerToken}` }],
    });
  }

  if (opts.taskMcp) {
    out.push({
      type: "http",
      name: "studio_tasks",
      url: opts.taskMcp.url,
      headers: [{ name: "Authorization", value: `Bearer ${opts.taskMcp.bearerToken}` }],
    });
  }

  if (opts.conversationsMcp) {
    out.push({
      type: "http",
      name: "studio_conversations",
      url: opts.conversationsMcp.url,
      headers: [{ name: "Authorization", value: `Bearer ${opts.conversationsMcp.bearerToken}` }],
    });
  }

  if (opts.subagentMcp) {
    out.push({
      type: "http",
      name: "studio_subagent",
      url: opts.subagentMcp.url,
      headers: [{ name: "Authorization", value: `Bearer ${opts.subagentMcp.bearerToken}` }],
    });
  }

  if (opts.todoMcp) {
    out.push({
      type: "http",
      name: "studio_todo",
      url: opts.todoMcp.url,
      headers: [{ name: "Authorization", value: `Bearer ${opts.todoMcp.bearerToken}` }],
    });
  }
  if (opts.widgetMcp) {
    out.push({
      type: "http",
      name: "studio_widgets",
      url: opts.widgetMcp.url,
      headers: [{ name: "Authorization", value: `Bearer ${opts.widgetMcp.bearerToken}` }],
    });
  }
  if (opts.skillsMcp) {
    out.push({
      type: "http",
      name: "studio_skills",
      url: opts.skillsMcp.url,
      headers: [{ name: "Authorization", value: `Bearer ${opts.skillsMcp.bearerToken}` }],
    });
  }
  if (opts.hqMcp) {
    out.push({
      type: "http",
      name: "studio_hq",
      url: opts.hqMcp.url,
      headers: [{ name: "Authorization", value: `Bearer ${opts.hqMcp.bearerToken}` }],
    });
  }

  if (opts.extMcp && opts.extMcp.servers.length > 0) {
    for (const srv of opts.extMcp.servers) {
      if (
        srv.name === "studio_node" ||
        srv.name === "studio_tasks" ||
        srv.name === "studio_conversations" ||
        srv.name === "studio_subagent" ||
        srv.name === "studio_todo" ||
        srv.name === "studio_widgets" ||
        srv.name === "studio_skills" ||
        srv.name === "studio_hq"
      ) {
        continue;
      }
      out.push({
        type: "http",
        name: srv.name,
        url: srv.url,
        headers: [{ name: "Authorization", value: `Bearer ${opts.extMcp.bearerToken}` }],
      });
    }
  }

  return out;
}

/**
 * Returns the resolved canonical path if `rawPath` is strictly inside the Hub's
 * isolated AGY brain directory (`<agyHome>/.gemini/antigravity-cli/brain/...`),
 * or `null` otherwise (preventing arbitrary Hub disk reads).
 */
function resolveCanonicalWithExistingAncestor(targetPath: string): string {
  const abs = path.resolve(targetPath);
  if (fs.existsSync(abs)) {
    return fs.realpathSync(abs);
  }
  const trailing: string[] = [];
  let cur = abs;
  while (true) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    trailing.unshift(path.basename(cur));
    cur = parent;
    if (fs.existsSync(cur)) {
      return path.join(fs.realpathSync(cur), ...trailing);
    }
  }
}

export function resolveSafeHubBrainArtifactPath(
  agyHome: string,
  rawPath: string,
): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const brainRoot = path.resolve(getAgyHubBrainRoot(agyHome));
  const candidate = path.resolve(trimmed);
  try {
    const realRoot = resolveCanonicalWithExistingAncestor(brainRoot);
    const realCandidate = resolveCanonicalWithExistingAncestor(candidate);
    if (realCandidate === realRoot || !realCandidate.startsWith(`${realRoot}${path.sep}`)) {
      return null;
    }
    return realCandidate;
  } catch {
    return null;
  }
}

/**
 * Evaluates a Hub-mode `session/request_permission` tool call against Pure Hub
 * boundaries:
 * - `"allow"`: MCP tools (`studio_node`, `studio_tasks`, or configured external MCP)
 *   or artifact files strictly inside `<agyHome>/.gemini/antigravity-cli/brain/`.
 * - `"deny"`: Any local VPS shell command or host FS access outside the brain dir.
 */
export function classifyHubAgyPermission(
  agyHome: string,
  toolCall: Record<string, unknown>,
  toolName: string,
  allowedMcpServers: ReadonlySet<string>,
): "allow" | "deny" {
  const allowedLower = new Set(
    [...allowedMcpServers].map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
  const lowerName = toolName.trim().toLowerCase();
  const kind = typeof toolCall.kind === "string" ? toolCall.kind.trim().toLowerCase() : "";

  // 1. Always evaluate MCP calls BEFORE the `kind === "execute"` check because
  // `agy acp` emits `kind: "execute"` and `title: "MCP Tool <name>"` for `call_mcp_tool`.
  const exactSkillsTools = new Set(["skill_list", "skill_read", "skill_read_file"]);
  const mcpCall = extractAcpMcpCall(toolCall.rawInput);
  if (mcpCall) {
    const srvLower = mcpCall.serverName.toLowerCase();
    if (!allowedLower.has(srvLower)) return "deny";
    if (srvLower === "studio_skills") {
      return exactSkillsTools.has(mcpCall.toolName.trim().toLowerCase()) ? "allow" : "deny";
    }
    return "allow";
  }

  const rawInputObj =
    toolCall.rawInput && typeof toolCall.rawInput === "object" && !Array.isArray(toolCall.rawInput)
      ? (toolCall.rawInput as Record<string, unknown>)
      : null;
  const hasShellKey = Boolean(
    rawInputObj &&
      ["CommandLine", "command", "cmd"].some(
        (k) => typeof rawInputObj[k] === "string" && (rawInputObj[k] as string).trim().length > 0,
      ),
  );
  const hasNativeFileKey = Boolean(
    rawInputObj &&
      ["Path", "TargetFile", "file_path", "filePath", "AbsolutePath"].some(
        (k) => typeof rawInputObj[k] === "string" && (rawInputObj[k] as string).trim().length > 0,
      ),
  );
  const hasAnyFileKey =
    hasNativeFileKey ||
    Boolean(rawInputObj && typeof rawInputObj.path === "string" && rawInputObj.path.trim().length > 0);
  const hasShellOrFileKey = hasShellKey || hasAnyFileKey;
  const titleTrimmed = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  const isMcpTitle = /^mcp\s+tool\s+/i.test(titleTrimmed);

  // H1: Deny shell/command fallback before any non-structured MCP allow check.
  // Structured call_mcp_tool (e.g. studio_node:node_exec) already returned in step 1 above.
  if (hasShellKey) {
    return "deny";
  }

  const displayLabels = new Set<string>();
  const summaryLabels = new Set<string>();
  for (const raw of [rawInputObj?.toolSummary, rawInputObj?.summary]) {
    if (typeof raw === "string" && raw.trim()) {
      const norm = raw.trim().toLowerCase();
      summaryLabels.add(norm);
      displayLabels.add(norm);
    }
  }
  if (titleTrimmed) displayLabels.add(titleTrimmed.toLowerCase());

  const candidateNames = new Set<string>();
  const addCandidate = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return;
    candidateNames.add(trimmed);
    const stripped = trimmed.replace(/^mcp\s+tool\s+/i, "").trim();
    if (stripped) candidateNames.add(stripped);
  };
  const structuredName = typeof toolCall.name === "string" ? toolCall.name.trim().toLowerCase() : "";
  if (structuredName) addCandidate(toolCall.name);
  if (isMcpTitle) addCandidate(toolCall.title);
  if (
    lowerName &&
    !summaryLabels.has(lowerName) &&
    (isMcpTitle || !titleTrimmed || lowerName !== titleTrimmed.toLowerCase() || structuredName === lowerName)
  ) {
    addCandidate(toolName);
  }

  // M8 / HIGH-1: Strict exact allowlist for `studio_skills` using structured identity only.
  // Never allow via display labels (title/toolSummary/summary) or when shell/file keys are present.
  if (
    allowedLower.has("studio_skills") &&
    kind !== "execute" &&
    kind !== "command" &&
    !hasShellOrFileKey
  ) {
    const strictCandidates = new Set<string>();
    if (structuredName) {
      strictCandidates.add(structuredName);
    } else if (lowerName && !displayLabels.has(lowerName)) {
      strictCandidates.add(lowerName);
    }
    for (const c of strictCandidates) {
      if (exactSkillsTools.has(c)) return "allow";
      for (const tool of exactSkillsTools) {
        if (
          c === `studio_skills:${tool}` ||
          c === `studio_skills/${tool}` ||
          c === `mcp_studio_skills_${tool}` ||
          c === `mcp__studio_skills__${tool}`
        ) {
          return "allow";
        }
      }
    }
  }

  if (!hasNativeFileKey && (!hasAnyFileKey || isMcpTitle)) {
    for (const candidate of candidateNames) {
      if (
        allowedLower.has("studio_node") &&
        (candidate.startsWith("studio_node") ||
          candidate.startsWith("mcp_studio_node") ||
          candidate.startsWith("mcp__studio_node__") ||
          candidate.startsWith("node_"))
      ) {
        return "allow";
      }
      if (
        allowedLower.has("studio_tasks") &&
        (candidate.startsWith("studio_tasks") ||
          candidate.startsWith("mcp_studio_tasks") ||
          candidate.startsWith("mcp__studio_tasks__") ||
          candidate === "run_background_command" ||
          candidate === "manage_task" ||
          candidate === "schedule" ||
          candidate === "conversation_search" ||
          candidate === "conversation_read_turn")
      ) {
        return "allow";
      }
      if (
        allowedLower.has("studio_conversations") &&
        (candidate.startsWith("studio_conversations") ||
          candidate.startsWith("mcp_studio_conversations") ||
          candidate.startsWith("mcp__studio_conversations__") ||
          candidate === "search_conversations" ||
          candidate === "get_conversation" ||
          candidate === "read_conversation_turn")
      ) {
        return "allow";
      }
      if (
        allowedLower.has("studio_subagent") &&
        (candidate.startsWith("studio_subagent") ||
          candidate.startsWith("mcp_studio_subagent") ||
          candidate.startsWith("mcp__studio_subagent__") ||
          candidate === "list_subagent_models" ||
          candidate === "spawn_subagent" ||
          candidate === "send_to_subagent" ||
          candidate === "list_subagents" ||
          candidate === "read_subagent" ||
          candidate === "wait_subagent" ||
          candidate === "stop_subagent" ||
          candidate === "close_subagent" ||
          candidate === "message_parent")
      ) {
        return "allow";
      }
      if (
        allowedLower.has("studio_todo") &&
        (candidate.startsWith("studio_todo") ||
          candidate.startsWith("mcp_studio_todo") ||
          candidate.startsWith("mcp__studio_todo__") ||
          candidate === "todo_list" ||
          candidate === "todo_write")
      ) {
        return "allow";
      }
      if (
        allowedLower.has("studio_widgets") &&
        (candidate.startsWith("studio_widgets") ||
          candidate.startsWith("mcp_studio_widgets") ||
          candidate.startsWith("mcp__studio_widgets__") ||
          candidate === "suggest_next_steps")
      ) {
        return "allow";
      }
      for (const lowerSrv of allowedLower) {
        if (lowerSrv === "studio_skills") continue;
        if (
          candidate.startsWith(`${lowerSrv}:`) ||
          candidate.startsWith(`${lowerSrv}/`) ||
          candidate.startsWith(`${lowerSrv}_`) ||
          candidate.startsWith(`mcp_${lowerSrv}_`) ||
          candidate.startsWith(`mcp__${lowerSrv}__`)
        ) {
          return "allow";
        }
      }
    }
  }

  // 2. Always deny local VPS shell/command/browser execution
  if (
    kind === "execute" ||
    kind === "command" ||
    /^(run_command|bash|shell|terminal|exec|command|browser|execute_url)/i.test(lowerName)
  ) {
    return "deny";
  }

  // 3. Allow file reads/writes ONLY if every referenced path is inside AGY's isolated brain dir
  const rawInput =
    toolCall.rawInput && typeof toolCall.rawInput === "object"
      ? (toolCall.rawInput as Record<string, unknown>)
      : {};
  const locations = Array.isArray(toolCall.locations) ? toolCall.locations : [];
  const candidatePaths: string[] = [];
  for (const key of ["path", "Path", "file_path", "filePath", "TargetFile", "AbsolutePath"]) {
    const v = rawInput[key];
    if (typeof v === "string" && v.trim()) candidatePaths.push(v.trim());
  }
  for (const loc of locations) {
    if (loc && typeof loc === "object" && typeof (loc as { path?: unknown }).path === "string") {
      candidatePaths.push(String((loc as { path: string }).path));
    }
  }

  if (
    candidatePaths.length > 0 &&
    candidatePaths.every((p) => resolveSafeHubBrainArtifactPath(agyHome, p) !== null)
  ) {
    return "allow";
  }

  return "deny";
}
