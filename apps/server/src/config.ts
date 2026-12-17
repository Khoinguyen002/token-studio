import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AdapterIdSchema,
  DEFAULT_CLAUDE_CODE_MODELS,
  DEFAULT_PROVIDER_CONCURRENCY_LIMITS,
  DEFAULT_PROVIDER_ENABLED_MODELS,
  normalizeClaudeBaseUrl,
  type AdapterId,
  type ClaudeCodeAuthMode,
  type ClaudeCodeModelOption,
  type InlineCodeColor,
  type McpPrefOverride,
  type McpServerConfig,
  type McpTestCacheEntry,
  type NodeConfigOverride,
  type ProviderConcurrencyLimits,
  type ProviderEnabledModels,
  type ResolvedProviderConcurrencyLimits,
  type ResolvedProviderEnabledModels,
  type RulePreference,
  type SkillPreference,
} from "@studio/protocol";

export interface StoredClaudeCodeConfig {
  baseUrl?: string;
  authToken?: string;
  authMode?: ClaudeCodeAuthMode;
  defaultModel?: string;
  models?: ClaudeCodeModelOption[];
}

export interface StoredConfig {
  tokenPlanApiKey?: string;
  defaultAdapter?: AdapterId;
  defaultModel?: string;
  defaultThinkingLevel?: string | null;
  systemPrompt?: string;
  maxConcurrentAgents?: number;
  providerConcurrencyLimits?: ProviderConcurrencyLimits;
  openCodeServerUrl?: string;
  acpCommand?: string;
  acpArgs?: string;
  enabledModels?: string[] | null;
  enabledModelsByProvider?: ProviderEnabledModels;
  nodeOverrides?: Record<string, NodeConfigOverride>;
  inlineCodeColor?: InlineCodeColor;
  inlineCodeCustomColor?: string;
  skillPrefs?: Record<string, SkillPreference>;
  rulePrefs?: Record<string, RulePreference>;
  mcpServers?: Record<string, McpServerConfig>;
  nodeMcpServers?: Record<string, Record<string, McpServerConfig>>;
  projectMcpServers?: Record<string, Record<string, McpServerConfig>>;
  mcpPrefs?: Record<string, McpPrefOverride>;
  mcpSecrets?: Record<string, Record<string, string>>;
  mcpTestCache?: Record<string, McpTestCacheEntry>;
  egressProxyUrl?: string;
  egressProxyRequired?: boolean;
  claudeCode?: StoredClaudeCodeConfig;
}

export type StudioAuthMode = "token" | "cf-access";
export type ApiKeySource = "env" | "config" | "none";

export interface StudioCfAccessConfig {
  teamDomain: string;
  audTags: string[];
  allowedEmails: string[];
  allowHeaderOnlyFallback: boolean;
}

export interface StudioSfHubConfig {
  url: string;
  token: string;
  publicUrl: string;
  cfClientId: string;
  cfClientSecret: string;
}

export interface StudioRuntimeConfig {
  port: number;
  authToken: string;
  authMode: StudioAuthMode;
  cfAccess: StudioCfAccessConfig;
  allowedHosts: string[];
  workspaceRoot: string;
  tokenPlanApiKey: string;
  apiKeySource: ApiKeySource;
  defaultAdapter: AdapterId;
  defaultModel: string;
  defaultThinkingLevel: string | null;
  systemPrompt: string;
  maxConcurrentAgents: number;
  providerConcurrencyLimits: ResolvedProviderConcurrencyLimits;
  openCodeServerUrl: string;
  acpCommand: string;
  acpArgs: string;
  enabledModels: string[] | null;
  enabledModelsByProvider: ResolvedProviderEnabledModels;
  nodeOverrides: Record<string, NodeConfigOverride>;
  inlineCodeColor: InlineCodeColor;
  inlineCodeCustomColor: string;
  egressProxyUrl: string;
  egressProxySource: ApiKeySource;
  egressProxyRequired: boolean;
  claudeCode: {
    baseUrl: string;
    baseUrlSource: ApiKeySource;
    authToken: string;
    authTokenSource: ApiKeySource;
    authMode: ClaudeCodeAuthMode;
    defaultModel: string;
    models: ClaudeCodeModelOption[];
  };
  sfHub: StudioSfHubConfig;
}

export const STUDIO_CONFIG_DIR =
  process.env.STUDIO_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "token-studio");
const RUNTIME_TOKEN_FILE = path.join(STUDIO_CONFIG_DIR, "runtime.token");
export const CONVERSATIONS_ROOT = path.join(STUDIO_CONFIG_DIR, "conversations");
export const ATTACHMENTS_ROOT = path.join(STUDIO_CONFIG_DIR, "attachments");
export const ARCHIVES_ROOT = path.join(STUDIO_CONFIG_DIR, "archives");
export const TASKS_ROOT = path.join(STUDIO_CONFIG_DIR, "tasks");
export const STUDIO_DB_PATH =
  process.env.STUDIO_DB_PATH?.trim() || path.join(STUDIO_CONFIG_DIR, "studio.db");
export const STUDIO_LOGS_DIR =
  process.env.STUDIO_LOGS_DIR?.trim() || path.join(STUDIO_CONFIG_DIR, "logs");
export const STUDIO_LOGS_DB_PATH = path.join(STUDIO_LOGS_DIR, "logs.db");
export const STUDIO_CLAUDE_HOME_DIR = path.join(STUDIO_CONFIG_DIR, "claude-home");

function resolveActiveConfigDir(): string {
  return process.env.STUDIO_CONFIG_DIR?.trim() || STUDIO_CONFIG_DIR;
}

function resolveConfigFilePath(): string {
  return path.join(resolveActiveConfigDir(), "config.json");
}

function ensureConfigDir(): void {
  const activeDir = resolveActiveConfigDir();
  fs.mkdirSync(activeDir, { recursive: true, mode: 0o700 });
  if (activeDir === STUDIO_CONFIG_DIR) {
    fs.mkdirSync(CONVERSATIONS_ROOT, { recursive: true, mode: 0o700 });
    fs.mkdirSync(ATTACHMENTS_ROOT, { recursive: true, mode: 0o700 });
    fs.mkdirSync(ARCHIVES_ROOT, { recursive: true, mode: 0o700 });
    fs.mkdirSync(TASKS_ROOT, { recursive: true, mode: 0o700 });
    fs.mkdirSync(STUDIO_LOGS_DIR, { recursive: true, mode: 0o700 });
  }
}

let storedConfigCache: StoredConfig | null = null;

export function invalidateStoredConfigCache(): void {
  storedConfigCache = null;
}

export function loadStoredConfig(): StoredConfig {
  if (storedConfigCache !== null) {
    return storedConfigCache;
  }
  try {
    const configFile = resolveConfigFilePath();
    if (!fs.existsSync(configFile)) {
      storedConfigCache = {};
      return storedConfigCache;
    }
    const raw = fs.readFileSync(configFile, "utf8");
    const parsed = JSON.parse(raw) as StoredConfig;
    storedConfigCache = parsed && typeof parsed === "object" ? parsed : {};
    return storedConfigCache;
  } catch {
    return {};
  }
}

export function saveStoredConfig(update: StoredConfig): StoredConfig {
  ensureConfigDir();
  const configFile = resolveConfigFilePath();
  const current = loadStoredConfig();
  const merged: StoredConfig = { ...current, ...update };
  fs.writeFileSync(configFile, JSON.stringify(merged, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    fs.chmodSync(configFile, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  storedConfigCache = merged;
  return merged;
}

export function redactApiKey(key: string): string | null {
  const trimmed = key.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 10) return "***";
  return `${trimmed.slice(0, 8)}…${trimmed.slice(-4)}`;
}

export function initRuntimeConfig(): StudioRuntimeConfig {
  ensureConfigDir();
  const stored = loadStoredConfig();

  const port = Number(process.env.STUDIO_PORT ?? 4310);
  const authToken =
    process.env.STUDIO_AUTH_TOKEN?.trim() || crypto.randomBytes(24).toString("hex");

  fs.writeFileSync(RUNTIME_TOKEN_FILE, authToken, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(RUNTIME_TOKEN_FILE, 0o600);
  } catch {
    // ignore
  }

  const initialWorkspace = process.env.STUDIO_WORKSPACE_ROOT
    ? path.resolve(process.env.STUDIO_WORKSPACE_ROOT)
    : process.cwd();

  const envApiKey =
    process.env.TOKEN_PLAN_API_KEY?.trim() ||
    process.env.ALIBABA_TOKEN_PLAN_API_KEY?.trim() ||
    "";
  const storedApiKey = stored.tokenPlanApiKey?.trim() || "";
  const tokenPlanApiKey = envApiKey || storedApiKey;
  const apiKeySource: ApiKeySource = envApiKey
    ? "env"
    : storedApiKey
      ? "config"
      : "none";

  const authMode: StudioAuthMode =
    process.env.STUDIO_AUTH_MODE?.trim().toLowerCase() === "cf-access"
      ? "cf-access"
      : "token";

  const cfTeamDomain = (process.env.STUDIO_CF_ACCESS_TEAM_DOMAIN ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
  const cfAudTags = (process.env.STUDIO_CF_ACCESS_AUD ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const cfAllowedEmails = (process.env.STUDIO_CF_ACCESS_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const cfAllowHeaderOnlyFallback =
    process.env.STUDIO_CF_ALLOW_HEADER_ONLY?.trim().toLowerCase() === "true";

  const extraHosts = (process.env.STUDIO_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase().replace(/^https?:\/\//, "").split(":")[0] ?? "")
    .filter(Boolean);
  const allowedHosts = [...new Set(["127.0.0.1", "localhost", ...extraHosts])];

  const envSfUrl = process.env.SF_HUB_URL?.trim().replace(/\/+$/, "") || "";
  const envSfToken = process.env.SF_HUB_TOKEN?.trim() || "";
  const envSfPublicUrl = process.env.SF_HUB_PUBLIC_URL?.trim().replace(/\/+$/, "") || "";
  const envSfCfId = process.env.SF_CF_CLIENT_ID?.trim() || "";
  const envSfCfSecret = process.env.SF_CF_CLIENT_SECRET?.trim() || "";

  let fallbackSfUrl = "";
  let fallbackSfToken = "";
  let fallbackSfCfId = "";
  let fallbackSfCfSecret = "";
  if (!envSfToken) {
    try {
      const sfConfigPath =
        process.env.SF_CONFIG?.trim() ||
        path.join(os.homedir(), ".config", "ssh-fleet", "config.json");
      if (fs.existsSync(sfConfigPath)) {
        const sfParsed = JSON.parse(fs.readFileSync(sfConfigPath, "utf8")) as {
          hub_url?: unknown;
          hub_token?: unknown;
          token?: unknown;
          cf_client_id?: unknown;
          cf_client_secret?: unknown;
        };
        if (typeof sfParsed.hub_token === "string") fallbackSfToken = sfParsed.hub_token.trim();
        else if (typeof sfParsed.token === "string") fallbackSfToken = sfParsed.token.trim();
        if (typeof sfParsed.hub_url === "string") {
          fallbackSfUrl = sfParsed.hub_url.trim().replace(/\/+$/, "");
        }
        if (typeof sfParsed.cf_client_id === "string") {
          fallbackSfCfId = sfParsed.cf_client_id.trim();
        }
        if (typeof sfParsed.cf_client_secret === "string") {
          fallbackSfCfSecret = sfParsed.cf_client_secret.trim();
        }
      }
    } catch {
      // ignore missing/unreadable ssh-fleet config
    }
  }

  const envEgressProxyUrl = process.env.STUDIO_EGRESS_PROXY_URL?.trim() || "";
  const storedEgressProxyUrl = stored.egressProxyUrl?.trim() || "";
  const egressProxyUrl = envEgressProxyUrl || storedEgressProxyUrl;
  const egressProxySource: ApiKeySource = envEgressProxyUrl
    ? "env"
    : storedEgressProxyUrl
      ? "config"
      : "none";
  const envEgressRequiredRaw = process.env.STUDIO_EGRESS_PROXY_REQUIRED?.trim().toLowerCase();
  const egressProxyRequired =
    envEgressRequiredRaw === "true" || envEgressRequiredRaw === "1"
      ? true
      : envEgressRequiredRaw === "false" || envEgressRequiredRaw === "0"
        ? false
        : Boolean(stored.egressProxyRequired);

  const rawDefaultAdapter =
    stored.defaultAdapter?.trim() || process.env.STUDIO_DEFAULT_ADAPTER?.trim() || "codex";
  const parsedDefaultAdapter = AdapterIdSchema.safeParse(rawDefaultAdapter);
  const defaultAdapter: AdapterId = parsedDefaultAdapter.success
    ? parsedDefaultAdapter.data
    : "codex";
  const defaultThinkingLevel =
    stored.defaultThinkingLevel !== undefined
      ? stored.defaultThinkingLevel?.trim() || null
      : process.env.STUDIO_DEFAULT_THINKING_LEVEL?.trim() || null;

  const clampConcurrency = (raw: unknown, fallback: number): number => {
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(1, Math.min(16, Math.round(n)));
  };
  const providerConcurrencyLimits: ResolvedProviderConcurrencyLimits = {
    codex: clampConcurrency(
      stored.providerConcurrencyLimits?.codex ??
        stored.maxConcurrentAgents ??
        process.env.MAX_CONCURRENT_AGENTS,
      DEFAULT_PROVIDER_CONCURRENCY_LIMITS.codex,
    ),
    "codex-openai": clampConcurrency(
      stored.providerConcurrencyLimits?.["codex-openai"] ??
        process.env.MAX_CONCURRENT_CODEX_OPENAI,
      DEFAULT_PROVIDER_CONCURRENCY_LIMITS["codex-openai"],
    ),
    "agy-acp": clampConcurrency(
      stored.providerConcurrencyLimits?.["agy-acp"] ?? process.env.MAX_CONCURRENT_AGY,
      DEFAULT_PROVIDER_CONCURRENCY_LIMITS["agy-acp"],
    ),
    "claude-code": clampConcurrency(
      stored.providerConcurrencyLimits?.["claude-code"] ?? process.env.MAX_CONCURRENT_CLAUDE_CODE,
      DEFAULT_PROVIDER_CONCURRENCY_LIMITS["claude-code"],
    ),
  };

  const storedClaudeBase = normalizeClaudeBaseUrl(stored.claudeCode?.baseUrl ?? "");
  const envClaudeBase = normalizeClaudeBaseUrl(process.env.STUDIO_CLAUDE_BASE_URL ?? "");
  const claudeBaseUrl = storedClaudeBase || envClaudeBase;
  const claudeBaseUrlSource: ApiKeySource = storedClaudeBase
    ? "config"
    : envClaudeBase
      ? "env"
      : "none";

  const storedClaudeToken = stored.claudeCode?.authToken?.trim() || "";
  const envClaudeToken = process.env.STUDIO_CLAUDE_AUTH_TOKEN?.trim() || "";
  const claudeAuthToken = storedClaudeToken || envClaudeToken;
  const claudeAuthTokenSource: ApiKeySource = storedClaudeToken
    ? "config"
    : envClaudeToken
      ? "env"
      : "none";

  const claudeAuthMode: ClaudeCodeAuthMode = stored.claudeCode?.authMode ?? "auto";
  const claudeModels: ClaudeCodeModelOption[] =
    Array.isArray(stored.claudeCode?.models) && stored.claudeCode.models.length > 0
      ? stored.claudeCode.models.map((m) => ({ ...m }))
      : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
  const claudeDefaultModel =
    stored.claudeCode?.defaultModel?.trim() || claudeModels[0]?.id || "claude-sonnet-4-6";

  const normalizeEnabledList = (raw?: string[] | null): string[] | null => {
    if (!Array.isArray(raw)) return null;
    const cleaned = [...new Set(raw.map((id) => id.trim()).filter(Boolean))];
    return cleaned.length > 0 ? cleaned : null;
  };
  const legacyEnabledModels = normalizeEnabledList(stored.enabledModels);
  const storedByProv = stored.enabledModelsByProvider;
  const enabledModelsByProvider: ResolvedProviderEnabledModels = {
    codex:
      storedByProv?.codex !== undefined
        ? normalizeEnabledList(storedByProv.codex)
        : legacyEnabledModels,
    "codex-openai":
      storedByProv?.["codex-openai"] !== undefined
        ? normalizeEnabledList(storedByProv["codex-openai"])
        : DEFAULT_PROVIDER_ENABLED_MODELS["codex-openai"],
    "agy-acp":
      storedByProv?.["agy-acp"] !== undefined
        ? normalizeEnabledList(storedByProv["agy-acp"])
        : DEFAULT_PROVIDER_ENABLED_MODELS["agy-acp"],
    "claude-code":
      storedByProv?.["claude-code"] !== undefined
        ? normalizeEnabledList(storedByProv["claude-code"])
        : DEFAULT_PROVIDER_ENABLED_MODELS["claude-code"],
  };

  return {
    port,
    authToken,
    authMode,
    cfAccess: {
      teamDomain: cfTeamDomain,
      audTags: cfAudTags,
      allowedEmails: cfAllowedEmails,
      allowHeaderOnlyFallback: cfAllowHeaderOnlyFallback,
    },
    allowedHosts,
    workspaceRoot: fs.realpathSync(initialWorkspace),
    tokenPlanApiKey,
    apiKeySource,
    defaultAdapter,
    defaultModel:
      stored.defaultModel?.trim() || process.env.STUDIO_DEFAULT_MODEL?.trim() || "glm-5.3",
    defaultThinkingLevel,
    systemPrompt: stored.systemPrompt ?? process.env.STUDIO_SYSTEM_PROMPT ?? "",
    maxConcurrentAgents: providerConcurrencyLimits.codex,
    providerConcurrencyLimits,
    openCodeServerUrl:
      stored.openCodeServerUrl ?? process.env.OPENCODE_SERVER_URL ?? "http://127.0.0.1:4096",
    acpCommand: stored.acpCommand ?? process.env.ACP_COMMAND ?? "qwen",
    acpArgs: stored.acpArgs ?? process.env.ACP_ARGS ?? "--acp",
    enabledModels: enabledModelsByProvider.codex,
    enabledModelsByProvider,
    nodeOverrides: stored.nodeOverrides ?? {},
    inlineCodeColor: stored.inlineCodeColor ?? "amber",
    inlineCodeCustomColor: stored.inlineCodeCustomColor ?? "#cabca5",
    egressProxyUrl,
    egressProxySource,
    egressProxyRequired,
    claudeCode: {
      baseUrl: claudeBaseUrl,
      baseUrlSource: claudeBaseUrlSource,
      authToken: claudeAuthToken,
      authTokenSource: claudeAuthTokenSource,
      authMode: claudeAuthMode,
      defaultModel: claudeDefaultModel,
      models: claudeModels,
    },
    sfHub: {
      url: envSfUrl || fallbackSfUrl || "http://127.0.0.1:8090",
      token: envSfToken || fallbackSfToken,
      publicUrl: envSfPublicUrl,
      cfClientId: envSfCfId || fallbackSfCfId,
      cfClientSecret: envSfCfSecret || fallbackSfCfSecret,
    },
  };
}

/**
 * Re-reads env-backed secrets (e.g. after hot-reloading Infisical Cloud) and
 * updates the live `StudioRuntimeConfig` object in place without restarting.
 */
export function refreshRuntimeSecretsFromEnv(config: StudioRuntimeConfig): void {
  const stored = loadStoredConfig();

  const envApiKey =
    process.env.TOKEN_PLAN_API_KEY?.trim() ||
    process.env.ALIBABA_TOKEN_PLAN_API_KEY?.trim() ||
    "";
  const storedApiKey = stored.tokenPlanApiKey?.trim() || "";
  config.tokenPlanApiKey = envApiKey || storedApiKey;
  config.apiKeySource = envApiKey ? "env" : storedApiKey ? "config" : "none";

  const envEgressProxyUrl = process.env.STUDIO_EGRESS_PROXY_URL?.trim() || "";
  const storedEgressProxyUrl = stored.egressProxyUrl?.trim() || "";
  config.egressProxyUrl = envEgressProxyUrl || storedEgressProxyUrl;
  config.egressProxySource = envEgressProxyUrl
    ? "env"
    : storedEgressProxyUrl
      ? "config"
      : "none";

  const envEgressRequiredRaw = process.env.STUDIO_EGRESS_PROXY_REQUIRED?.trim().toLowerCase();
  config.egressProxyRequired =
    envEgressRequiredRaw === "true" || envEgressRequiredRaw === "1"
      ? true
      : envEgressRequiredRaw === "false" || envEgressRequiredRaw === "0"
        ? false
        : Boolean(stored.egressProxyRequired);

  const storedClaudeBase = normalizeClaudeBaseUrl(stored.claudeCode?.baseUrl ?? "");
  const envClaudeBase = normalizeClaudeBaseUrl(process.env.STUDIO_CLAUDE_BASE_URL ?? "");
  config.claudeCode.baseUrl = storedClaudeBase || envClaudeBase;
  config.claudeCode.baseUrlSource = storedClaudeBase
    ? "config"
    : envClaudeBase
      ? "env"
      : "none";

  const storedClaudeToken = stored.claudeCode?.authToken?.trim() || "";
  const envClaudeToken = process.env.STUDIO_CLAUDE_AUTH_TOKEN?.trim() || "";
  config.claudeCode.authToken = storedClaudeToken || envClaudeToken;
  config.claudeCode.authTokenSource = storedClaudeToken
    ? "config"
    : envClaudeToken
      ? "env"
      : "none";

  const envSfUrl = process.env.SF_HUB_URL?.trim().replace(/\/+$/, "");
  const envSfToken = process.env.SF_HUB_TOKEN?.trim();
  const envSfPublicUrl = process.env.SF_HUB_PUBLIC_URL?.trim().replace(/\/+$/, "");
  const envSfCfId = process.env.SF_CF_CLIENT_ID?.trim();
  const envSfCfSecret = process.env.SF_CF_CLIENT_SECRET?.trim();
  if (envSfUrl) config.sfHub.url = envSfUrl;
  if (envSfToken) config.sfHub.token = envSfToken;
  if (envSfPublicUrl) config.sfHub.publicUrl = envSfPublicUrl;
  if (envSfCfId) config.sfHub.cfClientId = envSfCfId;
  if (envSfCfSecret) config.sfHub.cfClientSecret = envSfCfSecret;
}
