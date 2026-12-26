import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AdapterIdSchema,
  DEFAULT_CLAUDE_CODE_MODELS,
  DEFAULT_PROVIDER_CONCURRENCY_LIMITS,
  DEFAULT_PROVIDER_DEFAULT_THINKING_BY_PROVIDER,
  DEFAULT_PROVIDER_ENABLED_MODELS,
  getDefaultAlibabaCompatModels,
  normalizeClaudeBaseUrl,
  normalizeOpenAiCompatBaseUrl,
  normalizeProviderAccountOrder,
  normalizeProviderOrder,
  normalizeProviderPinnedModels,
  type AdapterId,
  type ClaudeCodeAuthMode,
  type ClaudeCodeModelOption,
  type ClaudeProviderId,
  type InlineCodeColor,
  type McpPrefOverride,
  type McpServerConfig,
  type McpTestCacheEntry,
  type NodeConfigOverride,
  type OpenAiCompatModelOption,
  type OpenAiCompatProviderId,
  type ProviderAccountOrder,
  type ProviderConcurrencyLimits,
  type ProviderDefaultThinkingByProvider,
  type ProviderEnabledModels,
  type ProviderOrderId,
  type ProviderPinnedModels,
  type ResolvedProviderAccountOrder,
  type ResolvedProviderConcurrencyLimits,
  type ResolvedProviderDefaultThinkingByProvider,
  type ResolvedProviderEnabledModels,
  type ResolvedProviderPinnedModels,
  type RulePreference,
  type SkillPreference,
  type TtsProviderId,
} from "@studio/protocol";

import {
  detectClaudeProviderId,
  getClaudeGatewayAdapterById,
  resolveClaudeGatewayAdapter,
  tryGetUrlOrigin,
} from "./claude-code/providers/index.js";
import {
  getOpenAiCompatGatewayAdapterById,
  resolveOpenAiCompatGatewayAdapter,
} from "./openai-compat/providers/index.js";

export const SAFE_CLAUDE_PROFILE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const SAFE_OPENAI_COMPAT_PROFILE_ID_RE = SAFE_CLAUDE_PROFILE_ID_RE;

export interface StoredOpenAiCompatProfile {
  id: string;
  label: string;
  providerId?: OpenAiCompatProviderId;
  baseUrl: string;
  apiKey: string;
  defaultModel?: string;
  models?: OpenAiCompatModelOption[];
  enabledModels?: string[] | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface StoredOpenAiCompatConfig {
  defaultProfileId?: string;
  profiles?: StoredOpenAiCompatProfile[];
}

export interface StoredClaudeCodeProfile {
  id: string;
  label: string;
  providerId?: ClaudeProviderId;
  baseUrl: string;
  authToken: string;
  authMode?: ClaudeCodeAuthMode;
  defaultModel?: string;
  models?: ClaudeCodeModelOption[];
  enabledModels?: string[] | null;
  createdAt?: number;
  updatedAt?: number;
}

export interface StoredClaudeCodeConfig {
  defaultProfileId?: string;
  profiles?: StoredClaudeCodeProfile[];
  // Legacy v1 flat fields (read-only migration fallback)
  baseUrl?: string;
  authToken?: string;
  authMode?: ClaudeCodeAuthMode;
  defaultModel?: string;
  models?: ClaudeCodeModelOption[];
}

export interface StoredTtsConfig {
  enabled?: boolean;
  provider?: TtsProviderId;
  googleCloudApiKey?: string;
  geminiApiKey?: string;
  voice?: string;
  speakingRate?: number;
  geminiModel?: string;
  monthlyCharLimit?: number | null;
  autoFallbackToNeural2?: boolean;
  stripCodeBlocks?: boolean;
}

export interface StoredConfig {
  orderVersion?: 1;
  modelOrderByProvider?: ProviderAccountOrder;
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
  providerOrder?: ProviderOrderId[] | null;
  accountOrderByProvider?: ProviderAccountOrder | null;
  defaultThinkingByProvider?: ProviderDefaultThinkingByProvider;
  pinnedModelsByProvider?: ProviderPinnedModels;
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
  openAiCompat?: StoredOpenAiCompatConfig;
  tts?: StoredTtsConfig;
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
  migrateAccountOrder?: boolean;
  refreshOrder?: () => void;
  port: number;
  authToken: string;
  authMode: StudioAuthMode;
  cfAccess: StudioCfAccessConfig;
  allowedHosts: string[];
  workspaceRoot: string;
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
  modelOrderByProvider?: ResolvedProviderAccountOrder;
  providerOrder: ProviderOrderId[];
  accountOrderByProvider: ResolvedProviderAccountOrder;
  defaultThinkingByProvider: ResolvedProviderDefaultThinkingByProvider;
  pinnedModelsByProvider: ResolvedProviderPinnedModels;
  nodeOverrides: Record<string, NodeConfigOverride>;
  inlineCodeColor: InlineCodeColor;
  inlineCodeCustomColor: string;
  egressProxyUrl: string;
  egressProxySource: ApiKeySource;
  egressProxyRequired: boolean;
  claudeCode: {
    hasExplicitProfiles?: boolean;
    defaultProfileId?: string;
    profiles?: StoredClaudeCodeProfile[];
    envBaseUrl?: string;
    envAuthToken?: string;
    baseUrl: string;
    baseUrlSource: ApiKeySource;
    authToken: string;
    authTokenSource: ApiKeySource;
    authMode: ClaudeCodeAuthMode;
    defaultModel: string;
    models: ClaudeCodeModelOption[];
  };
  openAiCompat: {
    hasExplicitProfiles?: boolean;
    defaultProfileId?: string;
    profiles?: StoredOpenAiCompatProfile[];
    baseUrl: string;
    baseUrlSource: ApiKeySource;
    apiKey: string;
    apiKeySource: ApiKeySource;
    defaultModel: string;
    models: OpenAiCompatModelOption[];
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
export const STUDIO_CODEX_HOME_DIR = path.join(STUDIO_CONFIG_DIR, "codex-home");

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

function normalizeEnabledListPreserveEmpty(
  raw?: string[] | null,
): string[] | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!Array.isArray(raw)) return undefined;
  return [...new Set(raw.map((id) => id.trim()).filter(Boolean))];
}

function resolveDefaultProfileEffective(
  claudeCode: StudioRuntimeConfig["claudeCode"],
): {
  baseUrl: string;
  baseUrlSource: ApiKeySource;
  authToken: string;
  authTokenSource: ApiKeySource;
  authMode: ClaudeCodeAuthMode;
  defaultModel: string;
  models: ClaudeCodeModelOption[];
} {
  const profiles = claudeCode.profiles ?? [];
  const active =
    (claudeCode.defaultProfileId
      ? profiles.find((p) => p.id === claudeCode.defaultProfileId)
      : undefined) ?? profiles[0];
  const envBase = normalizeClaudeBaseUrl(claudeCode.envBaseUrl ?? "");
  const envToken = (claudeCode.envAuthToken ?? "").trim();

  if (!active) {
    return {
      baseUrl: "",
      baseUrlSource: "none",
      authToken: "",
      authTokenSource: "none",
      authMode: "auto",
      defaultModel: "claude-sonnet-4-6",
      models: DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m })),
    };
  }

  const storedBase = normalizeClaudeBaseUrl(active.baseUrl ?? "");
  const baseUrl = storedBase || (active.id === "default" ? envBase : "");
  const baseUrlSource: ApiKeySource = storedBase
    ? "config"
    : active.id === "default" && envBase
      ? "env"
      : "none";

  const storedToken = (active.authToken ?? "").trim();
  const baseOrigin = tryGetUrlOrigin(baseUrl);
  const envOrigin = tryGetUrlOrigin(envBase);
  const allowEnvToken =
    active.id === "default" &&
    !storedToken &&
    Boolean(envToken) &&
    ((!envBase && !claudeCode.hasExplicitProfiles) ||
      (Boolean(envBase) && Boolean(baseOrigin) && baseOrigin === envOrigin));
  const authToken = storedToken || (allowEnvToken ? envToken : "");
  const authTokenSource: ApiKeySource = storedToken
    ? "config"
    : allowEnvToken
      ? "env"
      : "none";

  const models =
    Array.isArray(active.models) && active.models.length > 0
      ? active.models.map((m) => ({ ...m }))
      : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
  const defaultModel = active.enabledModels
    ? active.enabledModels.find(id => models.some(m => m.id === id)) ?? ""
    : active.defaultModel?.trim() || models[0]?.id || "claude-sonnet-4-6";
  const authMode: ClaudeCodeAuthMode =
    active.authMode ??
    getClaudeGatewayAdapterById(resolveClaudeGatewayAdapter(baseUrl, active.providerId).id)
      .defaultAuthMode;

  return {
    baseUrl,
    baseUrlSource,
    authToken,
    authTokenSource,
    authMode,
    defaultModel,
    models,
  };
}

export function syncClaudeRuntimeMirror(claudeCode: StudioRuntimeConfig["claudeCode"]): void {
  const mirror = resolveDefaultProfileEffective(claudeCode);
  claudeCode.baseUrl = mirror.baseUrl;
  claudeCode.baseUrlSource = mirror.baseUrlSource;
  claudeCode.authToken = mirror.authToken;
  claudeCode.authTokenSource = mirror.authTokenSource;
  claudeCode.authMode = mirror.authMode;
  claudeCode.defaultModel = mirror.defaultModel;
  claudeCode.models = mirror.models;
}

function resolveDefaultOpenAiCompatProfileEffective(
  openAiCompat: StudioRuntimeConfig["openAiCompat"],
): {
  baseUrl: string;
  baseUrlSource: ApiKeySource;
  apiKey: string;
  apiKeySource: ApiKeySource;
  defaultModel: string;
  models: OpenAiCompatModelOption[];
} {
  const profiles = openAiCompat.profiles ?? [];
  const active =
    (openAiCompat.defaultProfileId
      ? profiles.find((p) => p.id === openAiCompat.defaultProfileId)
      : undefined) ?? profiles[0];

  if (!active) {
    const models = getDefaultAlibabaCompatModels();
    return {
      baseUrl: "",
      baseUrlSource: "none",
      apiKey: "",
      apiKeySource: "none",
      defaultModel: models[0]?.id || "qwen4-max-preview",
      models,
    };
  }

  const baseUrl = normalizeOpenAiCompatBaseUrl(active.baseUrl ?? "");
  const baseUrlSource: ApiKeySource = baseUrl ? "config" : "none";
  const apiKey = (active.apiKey ?? "").trim();
  const apiKeySource: ApiKeySource = apiKey ? "config" : "none";

  const models =
    Array.isArray(active.models) && active.models.length > 0
      ? active.models.map((m) => ({ ...m }))
      : getDefaultAlibabaCompatModels();
  const defaultModel = active.enabledModels
    ? active.enabledModels.find(id => models.some(m => m.id === id)) ?? ""
    : active.defaultModel?.trim() || models[0]?.id || "qwen4-max-preview";

  return {
    baseUrl,
    baseUrlSource,
    apiKey,
    apiKeySource,
    defaultModel,
    models,
  };
}

export function syncOpenAiCompatRuntimeMirror(
  openAiCompat: StudioRuntimeConfig["openAiCompat"],
): void {
  const mirror = resolveDefaultOpenAiCompatProfileEffective(openAiCompat);
  openAiCompat.baseUrl = mirror.baseUrl;
  openAiCompat.baseUrlSource = mirror.baseUrlSource;
  openAiCompat.apiKey = mirror.apiKey;
  openAiCompat.apiKeySource = mirror.apiKeySource;
  openAiCompat.defaultModel = mirror.defaultModel;
  openAiCompat.models = mirror.models;
}

type ModelProvider = keyof ResolvedProviderEnabledModels;
type OrderPatch = Pick<StoredConfig, "defaultAdapter" | "defaultModel" | "pinnedModelsByProvider" | "enabledModelsByProvider">;

export function prioritize(ids: string[], ...heads: (string | undefined | null)[]): string[] {
  return [...new Set([...heads, ...ids].filter((id): id is string => Boolean(id)))];
}

export function liveOrder(ids: string[], live: string[]): string[] {
  const available = new Set(live);
  return prioritize(live, ...ids.filter(id => available.has(id)));
}

export function reconcileOrder(c: StudioRuntimeConfig, patch: OrderPatch = {}, migrate = false): void {
  c.providerOrder = normalizeProviderOrder([patch.defaultAdapter ?? "", ...(c.providerOrder ?? [])]);
  c.defaultAdapter = c.providerOrder[0]!;
  c.accountOrderByProvider ??= normalizeProviderAccountOrder();
  c.modelOrderByProvider ??= normalizeProviderAccountOrder();
  c.enabledModelsByProvider ??= { ...DEFAULT_PROVIDER_ENABLED_MODELS };
  const derived = normalizeProviderPinnedModels();
  for (const key of c.providerOrder) {
    if (key === "muse") continue;
    const state = key === "claude-code" ? c.claudeCode : key === "codex" ? c.openAiCompat : undefined;
    const profiles = state?.profiles ?? [];
    const pin = patch.pinnedModelsByProvider?.[key];
    const requested = c.defaultAdapter === key ? patch.defaultModel : undefined;
    let accounts = prioritize(c.accountOrderByProvider[key],
      migrate ? state?.defaultProfileId : undefined, pin?.accountId);
    if (state?.hasExplicitProfiles && !profiles.length) {
      c.accountOrderByProvider[key] = [];
      state.defaultProfileId = undefined;
      continue;
    }
    if (state && profiles.length) {
      accounts = liveOrder(accounts, profiles.map(p => p.id));
      state.defaultProfileId = accounts[0];
    }
    c.accountOrderByProvider[key] = accounts;
    const accountId = accounts[0];
    const enabled = c.enabledModelsByProvider[key];
    const preferred = prioritize([], requested, pin?.model);
    // An explicit allowlist already carries order. In all-enabled mode keep
    // a separate catalog order so future discoveries remain enabled.
    if (!profiles.length) {
      if (enabled) c.enabledModelsByProvider[key] = liveOrder(preferred, enabled);
      else c.modelOrderByProvider[key] = prioritize(c.modelOrderByProvider[key], ...preferred);
    }
    for (const profile of profiles) {
      const first = profile.id === accountId;
      const ids = (profile.models ?? []).map(m => m.id);
      const heads = prioritize([], first ? requested : undefined,
        (first || profile.id === pin?.accountId) ? pin?.model : undefined,
        migrate ? profile.defaultModel : undefined);
      if (first && patch.enabledModelsByProvider?.[key] !== undefined) {
        profile.enabledModels = enabled;
      }
      if (profile.enabledModels === undefined && profile.id === "default" && enabled) {
        profile.enabledModels = enabled;
      }
      if (profile.enabledModels != null) {
        const valid = new Set(ids);
        profile.enabledModels = liveOrder(heads, profile.enabledModels);
        profile.defaultModel = profile.enabledModels.find(id => valid.has(id)) ?? "";
      } else {
        if (!heads.length) {
          profile.defaultModel = ids[0] ?? "";
          continue;
        }
        const order = liveOrder(heads, ids);
        const rank = new Map(order.map((id, i) => [id, i]));
        profile.models?.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
        profile.defaultModel = order[0] ?? "";
      }
    }
    const current = profiles.find(p => p.id === accountId);
    const model = current ? current.defaultModel :
      (c.enabledModelsByProvider[key] ?? c.modelOrderByProvider[key])[0] ?? state?.models?.[0]?.id;
    if (model) derived[key] = { model, ...(accountId ? { accountId } : {}) };
  }
  c.enabledModels = c.enabledModelsByProvider.codex;
  c.pinnedModelsByProvider = derived;
  if (c.claudeCode?.profiles?.length) syncClaudeRuntimeMirror(c.claudeCode);
  if (c.openAiCompat?.profiles?.length) syncOpenAiCompatRuntimeMirror(c.openAiCompat);
  c.defaultModel = c.defaultAdapter === "muse" ? "Muse Web" :
    derived[c.defaultAdapter as ModelProvider]?.model ?? "";
}

// Persist order and remove legacy independent selections. Never serialize
// runtime credentials or synthesized profiles from the environment.
export function orderSettings(c: StudioRuntimeConfig): StoredConfig {
  const stored = loadStoredConfig();
  const result: StoredConfig = {
    orderVersion: 1, providerOrder: c.providerOrder,
    accountOrderByProvider: c.accountOrderByProvider, modelOrderByProvider: c.modelOrderByProvider,
    enabledModelsByProvider: c.enabledModelsByProvider, enabledModels: c.enabledModels,
    defaultAdapter: undefined, defaultModel: undefined, pinnedModelsByProvider: undefined,
  };
  for (const name of ["claudeCode", "openAiCompat"] as const) {
    const saved = stored[name];
    const runtime = c[name];
    if (!saved?.profiles || !runtime) continue;
    const profiles = saved.profiles.map(p => {
      const current = runtime.profiles?.find(x => x.id === p.id);
      if (!current) return p;
      const rank = new Map(current.models?.map((m, index) => [m.id, index]));
      return { ...p, defaultModel: current.defaultModel, enabledModels: current.enabledModels,
        models: p.models?.slice().sort((a, b) => (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size)) };
    });
    Object.assign(result, { [name]: { ...saved, defaultProfileId: runtime.defaultProfileId, profiles } });
  }
  return result;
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

  const normalizeThinkingMap = (raw: unknown): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [modelId, level] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof modelId !== "string" || typeof level !== "string") continue;
      const id = modelId.trim();
      const lvl = level.trim().toLowerCase();
      if (!id || !lvl) continue;
      out[id] = lvl;
    }
    return out;
  };
  const storedThinkingByProv = stored.defaultThinkingByProvider;
  const defaultThinkingByProvider: ResolvedProviderDefaultThinkingByProvider = {
    ...DEFAULT_PROVIDER_DEFAULT_THINKING_BY_PROVIDER,
    codex: normalizeThinkingMap(storedThinkingByProv?.codex),
    "codex-openai": normalizeThinkingMap(storedThinkingByProv?.["codex-openai"]),
    "agy-acp": normalizeThinkingMap(storedThinkingByProv?.["agy-acp"]),
    "claude-code": normalizeThinkingMap(storedThinkingByProv?.["claude-code"]),
  };

  const envClaudeBase = normalizeClaudeBaseUrl(process.env.STUDIO_CLAUDE_BASE_URL ?? "");
  const envClaudeToken = process.env.STUDIO_CLAUDE_AUTH_TOKEN?.trim() || "";
  const hasExplicitProfiles = Array.isArray(stored.claudeCode?.profiles);

  let claudeProfiles: StoredClaudeCodeProfile[] = [];
  if (hasExplicitProfiles) {
    const seenIds = new Set<string>();
    for (const rawProf of stored.claudeCode!.profiles!) {
      if (!rawProf || typeof rawProf !== "object") continue;
      const id = String(rawProf.id ?? "").trim();
      if (!id || !SAFE_CLAUDE_PROFILE_ID_RE.test(id) || seenIds.has(id)) continue;
      seenIds.add(id);
      const baseUrl = normalizeClaudeBaseUrl(String(rawProf.baseUrl ?? ""));
      const adapter = resolveClaudeGatewayAdapter(
        baseUrl || (id === "default" ? envClaudeBase : ""),
        rawProf.providerId,
      );
      const label =
        typeof rawProf.label === "string" && rawProf.label.trim()
          ? rawProf.label.trim().slice(0, 80)
          : adapter.label || (id === "default" ? "Default" : id);
      const models =
        Array.isArray(rawProf.models) && rawProf.models.length > 0
          ? rawProf.models.map((m) => ({ ...m }))
          : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
      const defaultModel = rawProf.defaultModel?.trim() || models[0]?.id || "claude-sonnet-4-6";
      const enabledModels = normalizeEnabledListPreserveEmpty(rawProf.enabledModels);
      claudeProfiles.push({
        id,
        label,
        providerId: adapter.id,
        baseUrl,
        authToken: typeof rawProf.authToken === "string" ? rawProf.authToken.trim() : "",
        authMode: rawProf.authMode ?? "auto",
        defaultModel,
        models,
        ...(enabledModels !== undefined ? { enabledModels } : {}),
        ...(typeof rawProf.createdAt === "number" ? { createdAt: rawProf.createdAt } : {}),
        ...(typeof rawProf.updatedAt === "number" ? { updatedAt: rawProf.updatedAt } : {}),
      });
    }
  } else {
    const storedClaudeBase = normalizeClaudeBaseUrl(stored.claudeCode?.baseUrl ?? "");
    const storedClaudeToken = stored.claudeCode?.authToken?.trim() || "";
    const legacyModels = stored.claudeCode?.models;
    const hasLegacy = Boolean(
      storedClaudeBase ||
        storedClaudeToken ||
        (Array.isArray(legacyModels) && legacyModels.length > 0) ||
        envClaudeBase ||
        envClaudeToken,
    );
    if (hasLegacy) {
      const effBase = storedClaudeBase || envClaudeBase;
      const providerId = detectClaudeProviderId(effBase);
      const adapter = getClaudeGatewayAdapterById(providerId);
      const models =
        Array.isArray(legacyModels) && legacyModels.length > 0
          ? legacyModels.map((m) => ({ ...m }))
          : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
      const defaultModel = stored.claudeCode?.defaultModel?.trim() || models[0]?.id || "claude-sonnet-4-6";
      claudeProfiles = [
        {
          id: "default",
          label: providerId !== "custom" ? adapter.label : "Default",
          providerId,
          baseUrl: storedClaudeBase,
          authToken: storedClaudeToken,
          authMode: stored.claudeCode?.authMode ?? "auto",
          defaultModel,
          models,
          enabledModels: enabledModelsByProvider["claude-code"] ?? null,
        },
      ];
    }
  }

  const storedDefaultProfileId = stored.claudeCode?.defaultProfileId?.trim();
  const claudeDefaultProfileId =
    storedDefaultProfileId && claudeProfiles.some((p) => p.id === storedDefaultProfileId)
      ? storedDefaultProfileId
      : claudeProfiles[0]?.id;

  const claudeCodeState: StudioRuntimeConfig["claudeCode"] = {
    hasExplicitProfiles,
    defaultProfileId: claudeDefaultProfileId,
    profiles: claudeProfiles,
    envBaseUrl: envClaudeBase,
    envAuthToken: envClaudeToken,
    baseUrl: "",
    baseUrlSource: "none",
    authToken: "",
    authTokenSource: "none",
    authMode: "auto",
    defaultModel: "claude-sonnet-4-6",
    models: DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m })),
  };
  syncClaudeRuntimeMirror(claudeCodeState);

  const hasExplicitOpenAiProfiles = Array.isArray(stored.openAiCompat?.profiles);
  const legacyOpenAiDefaultModel =
    (!stored.defaultAdapter || stored.defaultAdapter === "codex") && stored.defaultModel?.trim()
      ? stored.defaultModel.trim()
      : "qwen4-max-preview";

  const openAiCompatProfiles: StoredOpenAiCompatProfile[] = [];
  if (hasExplicitOpenAiProfiles) {
    const seenIds = new Set<string>();
    for (const rawProf of stored.openAiCompat!.profiles!) {
      if (!rawProf || typeof rawProf !== "object") continue;
      const id = String(rawProf.id ?? "").trim();
      if (!id || !SAFE_OPENAI_COMPAT_PROFILE_ID_RE.test(id) || seenIds.has(id)) continue;
      seenIds.add(id);
      const rawBase = normalizeOpenAiCompatBaseUrl(String(rawProf.baseUrl ?? ""));
      const adapter = resolveOpenAiCompatGatewayAdapter(rawBase, rawProf.providerId);
      const baseUrl = rawBase ? (adapter.normalizeBaseUrl?.(rawBase) ?? rawBase) : "";
      const label =
        typeof rawProf.label === "string" && rawProf.label.trim()
          ? rawProf.label.trim().slice(0, 80)
          : adapter.label || id;
      const models =
        Array.isArray(rawProf.models) && rawProf.models.length > 0
          ? rawProf.models.map((m) => ({ ...m }))
          : adapter.id === "alibaba"
            ? getDefaultAlibabaCompatModels()
            : [];
      const defaultModel =
        rawProf.defaultModel?.trim() || models[0]?.id || "qwen4-max-preview";
      const enabledModels = normalizeEnabledListPreserveEmpty(rawProf.enabledModels);
      openAiCompatProfiles.push({
        id,
        label,
        providerId: adapter.id,
        baseUrl,
        apiKey: typeof rawProf.apiKey === "string" ? rawProf.apiKey.trim() : "",
        defaultModel,
        models,
        ...(enabledModels !== undefined ? { enabledModels } : {}),
        ...(typeof rawProf.createdAt === "number" ? { createdAt: rawProf.createdAt } : {}),
        ...(typeof rawProf.updatedAt === "number" ? { updatedAt: rawProf.updatedAt } : {}),
      });
    }
  }

  const storedOpenAiDefaultId = stored.openAiCompat?.defaultProfileId?.trim();
  const openAiDefaultProfileId =
    storedOpenAiDefaultId && openAiCompatProfiles.some((p) => p.id === storedOpenAiDefaultId)
      ? storedOpenAiDefaultId
      : openAiCompatProfiles[0]?.id;

  const openAiCompatState: StudioRuntimeConfig["openAiCompat"] = {
    hasExplicitProfiles: hasExplicitOpenAiProfiles,
    defaultProfileId: openAiDefaultProfileId,
    profiles: openAiCompatProfiles,
    baseUrl: "",
    baseUrlSource: "none",
    apiKey: "",
    apiKeySource: "none",
    defaultModel: legacyOpenAiDefaultModel,
    models: getDefaultAlibabaCompatModels(),
  };
  syncOpenAiCompatRuntimeMirror(openAiCompatState);

  const runtime: StudioRuntimeConfig = {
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
    providerOrder: normalizeProviderOrder(stored.providerOrder),
    modelOrderByProvider: Object.fromEntries(normalizeProviderOrder().map(key => [
      key, Array.isArray(stored.modelOrderByProvider?.[key])
        ? stored.modelOrderByProvider[key]!.filter(id => typeof id === "string") : [],
    ])) as ResolvedProviderAccountOrder,
    accountOrderByProvider: normalizeProviderAccountOrder(stored.accountOrderByProvider),
    defaultThinkingByProvider,
    pinnedModelsByProvider: normalizeProviderPinnedModels(stored.pinnedModelsByProvider),
    nodeOverrides: stored.nodeOverrides ?? {},
    inlineCodeColor: stored.inlineCodeColor ?? "amber",
    inlineCodeCustomColor: stored.inlineCodeCustomColor ?? "#cabca5",
    egressProxyUrl,
    egressProxySource,
    egressProxyRequired,
    claudeCode: claudeCodeState,
    openAiCompat: openAiCompatState,
    sfHub: {
      url: envSfUrl || fallbackSfUrl || "http://127.0.0.1:8090",
      token: envSfToken || fallbackSfToken,
      publicUrl: envSfPublicUrl,
      cfClientId: envSfCfId || fallbackSfCfId,
      cfClientSecret: envSfCfSecret || fallbackSfCfSecret,
    },
  };
  const migrate = stored.orderVersion !== 1;
  runtime.migrateAccountOrder = migrate;
  reconcileOrder(runtime, migrate ? {
    defaultAdapter: stored.defaultAdapter || process.env.STUDIO_DEFAULT_ADAPTER || stored.defaultModel
      ? defaultAdapter : undefined,
    defaultModel: stored.defaultModel?.trim() || process.env.STUDIO_DEFAULT_MODEL?.trim(),
    pinnedModelsByProvider: runtime.pinnedModelsByProvider,
  } : {}, migrate);
  return runtime;
}

/**
 * Re-reads env-backed secrets (e.g. after hot-reloading Infisical Cloud) and
 * updates the live `StudioRuntimeConfig` object in place without restarting.
 */
export function refreshRuntimeSecretsFromEnv(config: StudioRuntimeConfig): void {
  const stored = loadStoredConfig();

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

  const envClaudeBase = normalizeClaudeBaseUrl(process.env.STUDIO_CLAUDE_BASE_URL ?? "");
  const envClaudeToken = process.env.STUDIO_CLAUDE_AUTH_TOKEN?.trim() || "";
  config.claudeCode.envBaseUrl = envClaudeBase;
  config.claudeCode.envAuthToken = envClaudeToken;
  if (
    !config.claudeCode.hasExplicitProfiles &&
    (!config.claudeCode.profiles || config.claudeCode.profiles.length === 0) &&
    (envClaudeBase || envClaudeToken)
  ) {
    const providerId = detectClaudeProviderId(envClaudeBase);
    const adapter = getClaudeGatewayAdapterById(providerId);
    config.claudeCode.profiles = [
      {
        id: "default",
        label: providerId !== "custom" ? adapter.label : "Default",
        providerId,
        baseUrl: normalizeClaudeBaseUrl(stored.claudeCode?.baseUrl ?? ""),
        authToken: stored.claudeCode?.authToken?.trim() || "",
        authMode: stored.claudeCode?.authMode ?? "auto",
        defaultModel:
          stored.claudeCode?.defaultModel?.trim() ||
          DEFAULT_CLAUDE_CODE_MODELS[0]?.id ||
          "claude-sonnet-4-6",
        models:
          Array.isArray(stored.claudeCode?.models) && stored.claudeCode.models.length > 0
            ? stored.claudeCode.models.map((m) => ({ ...m }))
            : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m })),
      },
    ];
    config.claudeCode.defaultProfileId = "default";
  }
  syncClaudeRuntimeMirror(config.claudeCode);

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
