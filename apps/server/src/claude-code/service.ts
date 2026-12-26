import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findBinary, getBinaryVersion } from "@studio/adapters";
import {
  DEFAULT_CLAUDE_CODE_MODELS,
  DEFAULT_CLAUDE_EFFORT_LEVELS,
  mergeSyncedModelEffort,
  normalizeClaudeBaseUrl,
  resolveClaudeAuthHeaderMode,
  isHardDisabledEffortModel,
  resolveEffortSpec,
  sanitizeOpenRouterProviderRouting,
  toEffortOptions,
  type AttachedContext,
  type ClaudeCodeAuthHeaderMode,
  type ClaudeCodeAuthMode,
  type ClaudeCodeFetchModelsResult,
  type ClaudeCodeModelOption,
  type ClaudeCodeModelPricing,
  type ClaudeCodeProfileSummary,
  type ClaudeCodeQuota,
  type ClaudeCodeStatus,
  type ClaudeCodeSyncModelsResult,
  type ClaudeCodeTestResult,
  type ClaudeProviderId,
  type CreateClaudeCodeProfileBody,
  type OpenRouterEndpointsResult,
  type UpdateClaudeCodeConfigBody,
  type UpdateClaudeCodeProfileBody,
} from "@studio/protocol";
import {
  buildCodexTitlePrompt,
  sanitizeSessionTitle,
  SessionTitleError,
  TITLE_SYSTEM_INSTRUCTION,
  validateGeneratedTitle,
} from "../agent/title.js";
import {
  loadStoredConfig,
  SAFE_CLAUDE_PROFILE_ID_RE,
  saveStoredConfig,
  reconcileOrder, orderSettings, prioritize,
  STUDIO_CLAUDE_HOME_DIR,
  STUDIO_CONFIG_DIR,
  syncClaudeRuntimeMirror,
  type ApiKeySource,
  type StoredClaudeCodeProfile,
  type StudioRuntimeConfig,
} from "../config.js";
import type { LoggerBus } from "../logging/bus.js";
import { maskSecretValue } from "../logging/redact.js";
import { fetchOpenRouterModelEndpoints } from "./providers/openrouter.js";
import {
  buildAuthHeaders,
  CLAUDE_GATEWAY_ADAPTERS,
  CLAUDE_HTTP_TIMEOUT_MS,
  detectClaudeProviderId,
  extractApiErrorMessage,
  fetchNoRedirect,
  getClaudeGatewayAdapterById,
  getClaudeProviderAliases,
  getClaudeProviderPresets,
  normalizeClaudeModelList,
  parseContextLabel,
  parseGamikeyPricingHtml,
  parseModelsPayloadDetailed,
  parseStaliAmount,
  parseStaliPricingHtml,
  parseVietnameseDecimal,
  pickDefaultClaudeTitleModel,
  resolveClaudeGatewayAdapter,
  sanitizeClaudePricing,
  sanitizeExtraHeaders,
  tryGetUrlOrigin,
  validateClaudeGatewayUrl,
  type ClaudeGatewayAdapter,
  type ClaudePricingEntry,
} from "./providers/index.js";

export {
  CLAUDE_GATEWAY_ADAPTERS,
  detectClaudeProviderId,
  getClaudeGatewayAdapterById,
  getClaudeProviderAliases,
  getClaudeProviderPresets,
  parseContextLabel,
  parseGamikeyPricingHtml,
  parseStaliAmount,
  parseStaliPricingHtml,
  parseVietnameseDecimal,
  resolveClaudeGatewayAdapter,
  sanitizeClaudePricing,
  tryGetUrlOrigin,
  validateClaudeGatewayUrl,
};

export function parseModelsPayload(payload: unknown): ClaudeCodeModelOption[] {
  return parseModelsPayloadDetailed(payload).models;
}

export function pickTitleModel(input: {
  models: Array<{ id: string }>;
  sessionModel: string;
  fallback: string;
}): string {
  return pickDefaultClaudeTitleModel(
    input.models.map((m) => ({
      id: m.id,
      label: m.id,
      supportsEffort: true,
    })),
    input.sessionModel,
    input.fallback,
  );
}

const BINARY_CACHE_TTL_MS = 30_000;
const QUOTA_CACHE_TTL_MS = 60_000;
const TEST_MESSAGE_TIMEOUT_MS = 20_000;
const TITLE_TIMEOUT_MS = 15_000;
const TITLE_MAX_TOKENS = 512;

const IMAGE_EXT_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

type TitleMessageResult = { rawText: string; stopReason: string | null; blockTypes: string[] };

export class ClaudeCodeServiceError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "ClaudeCodeServiceError";
    this.status = status;
  }
}

export interface ClaudeCodeLifecycleHooks {
  hasActiveTurnForProfile?: (profileId: string) => boolean;
  onInvalidateProfileSessions?: (profileId: string) => number | void;
}

export interface ClaudeCodeServiceOptions {
  config: StudioRuntimeConfig;
  claudeHomeDir?: string;
  profilesRoot?: string;
  cacheFilePath?: string;
  loggerBus?: LoggerBus;
  binaryPathOverride?: string;
  pricingPageUrlOverride?: string;
  fetchImpl?: typeof fetch;
  hasActiveTurnForProfile?: (profileId: string) => boolean;
  onInvalidateProfileSessions?: (profileId: string) => number | void;
}

export interface ResolvedClaudeEffectiveCredentials {
  profileId: string;
  profileLabel: string;
  providerId: ClaudeProviderId;
  adapter: ClaudeGatewayAdapter;
  baseUrl: string;
  baseUrlSource: ApiKeySource;
  origin: string | null;
  authToken: string;
  authTokenSource: ApiKeySource;
  authMode: ClaudeCodeAuthMode;
  authHeaderMode: ClaudeCodeAuthHeaderMode;
  extraHeaders: Record<string, string>;
  configDir: string;
  webSearch: boolean;
  configured: boolean;
}

interface QuotaDiskCacheFile {
  version: 1;
  profiles: Record<
    string,
    {
      fingerprint: string;
      quota: ClaudeCodeQuota;
    }
  >;
}

function pricingImpliedProviderId(pricing?: ClaudeCodeModelPricing): ClaudeProviderId | undefined {
  if (!pricing) return undefined;
  if (pricing.providerId) return pricing.providerId;
  if (pricing.source === "gamikey-web") return "gamikey";
  if (pricing.source === "stali-web") return "stali";
  return undefined;
}

function isForeignPricing(
  pricing: ClaudeCodeModelPricing | undefined,
  adapter: ClaudeGatewayAdapter,
): boolean {
  if (!pricing) return false;
  const implied = pricingImpliedProviderId(pricing);
  if (
    pricing.source === "web" ||
    pricing.source === "gamikey-web" ||
    pricing.source === "stali-web"
  ) {
    if (!adapter.capabilities.webPricing) return true;
    return implied !== undefined && implied !== adapter.id;
  }
  if (implied && implied !== adapter.id) {
    return true;
  }
  return false;
}

function stripForeignPricing(
  models: ClaudeCodeModelOption[],
  adapter: ClaudeGatewayAdapter,
): { models: ClaudeCodeModelOption[]; strippedCount: number } {
  let strippedCount = 0;
  const next = models.map((m) => {
    if (isForeignPricing(m.pricing, adapter)) {
      strippedCount += 1;
      const copy: ClaudeCodeModelOption = { ...m };
      delete copy.pricing;
      return copy;
    }
    return {
      ...m,
      ...(m.pricing ? { pricing: { ...m.pricing } } : {}),
    };
  });
  return { models: next, strippedCount };
}

function emptyTitleError(res: TitleMessageResult, model: string): SessionTitleError {
  return new SessionTitleError(
    `Title model returned an empty label (model=${model}, stop_reason=${res.stopReason ?? "none"}, blocks=${res.blockTypes.join(",") || "none"}).`,
  );
}

function slugifyProfileId(raw: string): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .replace(/[-_]+$/, "")
    .slice(0, 48);
  return slug || "profile";
}

function assertValidProfileId(rawId: string): string {
  const id = rawId.trim();
  if (!SAFE_CLAUDE_PROFILE_ID_RE.test(id)) {
    throw new ClaudeCodeServiceError(
      `Profile ID không hợp lệ "${rawId}". Chỉ dùng chữ, số, '-' và '_' (tối đa 64 ký tự).`,
      400,
    );
  }
  return id;
}

export class ClaudeCodeService {
  private readonly config: StudioRuntimeConfig;
  private readonly claudeHomeDir: string;
  private readonly profilesRoot: string;
  private readonly cacheFilePath?: string;
  private readonly loggerBus?: LoggerBus;
  private readonly binaryPathOverride?: string;
  private readonly pricingPageUrlOverride?: string;
  private readonly fetchImpl: typeof fetch;
  private hasActiveTurnForProfile?: (profileId: string) => boolean;
  private onInvalidateProfileSessions?: (profileId: string) => number | void;

  private cachedBinary?: {
    installed: boolean;
    binaryPath?: string;
    version?: string;
    checkedAt: number;
  };
  private readonly cachedQuotas = new Map<
    string,
    { fingerprint: string; revision: number; quota: ClaudeCodeQuota }
  >();
  private readonly inFlightQuotas = new Map<
    string,
    { fingerprint: string; revision: number; promise: Promise<ClaudeCodeQuota> }
  >();
  private readonly rateLimitedUntilByProfile = new Map<string, number>();
  private readonly profileRevisions = new Map<string, number>();
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(options: ClaudeCodeServiceOptions) {
    this.config = options.config;
    this.claudeHomeDir = options.claudeHomeDir?.trim() || STUDIO_CLAUDE_HOME_DIR;
    this.profilesRoot =
      options.profilesRoot?.trim() || path.join(path.dirname(this.claudeHomeDir), "claude-profiles");
    this.cacheFilePath = options.cacheFilePath?.trim() || undefined;
    this.loggerBus = options.loggerBus;
    this.binaryPathOverride = options.binaryPathOverride?.trim() || undefined;
    this.pricingPageUrlOverride = options.pricingPageUrlOverride?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.hasActiveTurnForProfile = options.hasActiveTurnForProfile;
    this.onInvalidateProfileSessions = options.onInvalidateProfileSessions;

    this.ensureProfilesInitialized();
    this.backfillLegacyEffortMetadata();
    this.loadQuotaDiskCache();
  }

  /**
   * Runtime-only backfill for legacy Alibaba Claude profiles persisted with hardcoded
   * `supportsEffort: false, thinkingLevels: []`. Mutates only in-memory model metadata
   * so `hasExplicitProfiles` and legacy env-token credential fallbacks stay untouched.
   */
  private backfillLegacyEffortMetadata(): void {
    const cc = this.config.claudeCode;
    const profiles = Array.isArray(cc.profiles) ? cc.profiles : [];
    if (profiles.length === 0) return;
    const { envBase } = this.getEnvSnapshot();
    const defId = cc.defaultProfileId ?? "default";
    for (const p of profiles) {
      if (!Array.isArray(p.models) || p.models.length === 0) continue;
      const isDef = p.id === defId || profiles.length === 1;
      const effBase = normalizeClaudeBaseUrl(p.baseUrl) || (isDef ? envBase : "");
      const effectiveProvider = resolveClaudeGatewayAdapter(effBase, p.providerId).id;
      if (effectiveProvider !== "alibaba") continue;

      for (const m of p.models) {
        if (isHardDisabledEffortModel(m.id, "alibaba")) {
          m.supportsEffort = false;
          m.thinkingLevels = [];
          delete m.defaultThinkingLevel;
          delete m.effortOverride;
          continue;
        }
        if (m.effortOverride !== undefined) continue;
        const matchesLegacyHardcoded =
          m.supportsEffort === false && (!m.thinkingLevels || m.thinkingLevels.length === 0);
        if (!matchesLegacyHardcoded) continue;
        const spec = resolveEffortSpec({
          modelId: m.id,
          engine: "claude-code",
          providerId: "alibaba",
          preferredDefault: m.defaultThinkingLevel,
        });
        m.supportsEffort = spec.supported;
        m.thinkingLevels = spec.supported ? toEffortOptions(spec.levels) : [];
        if (spec.supported) {
          m.defaultThinkingLevel = spec.defaultLevel;
        } else {
          delete m.defaultThinkingLevel;
        }
      }
    }
  }

  setLifecycleHooks(hooks: ClaudeCodeLifecycleHooks): void {
    if (hooks.hasActiveTurnForProfile) {
      this.hasActiveTurnForProfile = hooks.hasActiveTurnForProfile;
    }
    if (hooks.onInvalidateProfileSessions) {
      this.onInvalidateProfileSessions = hooks.onInvalidateProfileSessions;
    }
  }

  private getProfileRevision(profileId: string): number {
    return this.profileRevisions.get(profileId) ?? 0;
  }

  private bumpProfileRevision(profileId: string): number {
    const next = this.getProfileRevision(profileId) + 1;
    this.profileRevisions.set(profileId, next);
    return next;
  }

  private getEnvSnapshot(): { envBase: string; envToken: string } {
    const envBase = normalizeClaudeBaseUrl(
      this.config.claudeCode.envBaseUrl ?? process.env.STUDIO_CLAUDE_BASE_URL ?? "",
    );
    const envToken = (
      this.config.claudeCode.envAuthToken ??
      process.env.STUDIO_CLAUDE_AUTH_TOKEN ??
      ""
    ).trim();
    return { envBase, envToken };
  }

  /**
   * Lazily normalizes partial test fixtures (`config = { claudeCode: { baseUrl, authToken, ... } }`)
   * without mutating disk config.
   */
  private ensureProfilesInitialized(): StoredClaudeCodeProfile[] {
    const cc = this.config.claudeCode;
    if (Array.isArray(cc.profiles)) {
      return cc.profiles;
    }
    const { envBase, envToken } = this.getEnvSnapshot();
    const storedBase = normalizeClaudeBaseUrl(cc.baseUrl ?? "");
    const storedToken = (cc.authToken ?? "").trim();
    const hasLegacy = Boolean(
      storedBase ||
        storedToken ||
        (Array.isArray(cc.models) && cc.models.length > 0) ||
        envBase ||
        envToken,
    );
    cc.hasExplicitProfiles = false;
    cc.envBaseUrl = cc.envBaseUrl ?? envBase;
    cc.envAuthToken = cc.envAuthToken ?? envToken;
    if (!hasLegacy) {
      cc.profiles = [];
      cc.defaultProfileId = undefined;
      return cc.profiles;
    }

    const effBase = storedBase || envBase;
    const providerId = detectClaudeProviderId(effBase);
    const adapter = getClaudeGatewayAdapterById(providerId);
    const models =
      Array.isArray(cc.models) && cc.models.length > 0
        ? cc.models.map((m) => ({ ...m }))
        : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
    cc.profiles = [
      {
        id: "default",
        label: providerId !== "custom" ? adapter.label : "Default",
        providerId,
        baseUrl: cc.baseUrlSource === "env" ? "" : storedBase,
        authToken: cc.authTokenSource === "env" ? "" : storedToken,
        authMode: cc.authMode ?? "auto",
        defaultModel: cc.defaultModel?.trim() || models[0]?.id || "claude-sonnet-4-6",
        models,
        enabledModels: null,
      },
    ];
    cc.defaultProfileId = "default";
    return cc.profiles;
  }

  private getStoredProfiles(): StoredClaudeCodeProfile[] {
    return this.ensureProfilesInitialized();
  }

  private findProfile(profileId: string): StoredClaudeCodeProfile | undefined {
    const id = profileId.trim();
    if (!id) return undefined;
    return this.getStoredProfiles().find((p) => p.id === id);
  }

  private resolveTargetProfile(requestedProfileId?: string): StoredClaudeCodeProfile | undefined {
    const profiles = this.getStoredProfiles();
    if (requestedProfileId !== undefined) {
      return this.findProfile(requestedProfileId);
    }
    const defId = this.config.claudeCode.defaultProfileId;
    return (defId ? profiles.find((p) => p.id === defId) : undefined) ?? profiles[0];
  }

  /**
   * Resolves isolated CLAUDE_CONFIG_DIR for a profile.
   * `"default"` keeps legacy `STUDIO_CLAUDE_HOME_DIR`; all other valid IDs resolve
   * strictly inside `<profilesRoot>/<profileId>` with traversal and symlink checks.
   */
  resolveProfileConfigDir(profileId: string, opts?: { create?: boolean }): string {
    const id = assertValidProfileId(profileId);
    const targetDir =
      id === "default" ? path.resolve(this.claudeHomeDir) : path.resolve(this.profilesRoot, id);

    if (id !== "default") {
      const rootResolved = path.resolve(this.profilesRoot);
      if (targetDir === rootResolved || !targetDir.startsWith(`${rootResolved}${path.sep}`)) {
        throw new ClaudeCodeServiceError(`Đường dẫn profile "${id}" không hợp lệ.`, 400);
      }
    }

    if (opts?.create) {
      const parent = path.dirname(targetDir);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      try {
        const st = fs.lstatSync(targetDir);
        if (st.isSymbolicLink()) {
          throw new ClaudeCodeServiceError(
            `Thư mục profile "${id}" không được phép là symlink.`,
            400,
          );
        }
        if (!st.isDirectory()) {
          throw new ClaudeCodeServiceError(
            `Đường dẫn profile "${id}" tồn tại nhưng không phải thư mục.`,
            400,
          );
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
        } else if (err instanceof ClaudeCodeServiceError) {
          throw err;
        } else {
          throw new ClaudeCodeServiceError(
            `Không thể khởi tạo thư mục profile "${id}": ${err instanceof Error ? err.message : String(err)}`,
            500,
          );
        }
      }
    }
    return targetDir;
  }

  /**
   * Single credential resolver shared by CRUD, legacy `/config`, test, fetchModels,
   * quota probing, runtime turns, and auto-title generation.
   */
  resolveEffectiveCredentials(
    profileId?: string,
    overrides?: {
      providerId?: ClaudeProviderId;
      baseUrl?: string;
      authToken?: string;
      clearAuthToken?: boolean;
      authMode?: ClaudeCodeAuthMode;
    },
  ): ResolvedClaudeEffectiveCredentials {
    const profiles = this.getStoredProfiles();
    let profile: StoredClaudeCodeProfile | undefined;
    if (profileId !== undefined) {
      const validId = assertValidProfileId(profileId);
      profile = profiles.find((p) => p.id === validId);
      if (!profile && !overrides?.baseUrl) {
        throw new ClaudeCodeServiceError(`Không tìm thấy Claude Code profile "${validId}".`, 404);
      }
    } else {
      profile = this.resolveTargetProfile();
    }

    const { envBase, envToken } = this.getEnvSnapshot();
    const isDefaultProfile = profile?.id === "default";
    const curStoredBase = normalizeClaudeBaseUrl(profile?.baseUrl ?? "");
    const curEffectiveBase = curStoredBase || (isDefaultProfile ? envBase : "");
    const curOrigin = curEffectiveBase ? tryGetUrlOrigin(curEffectiveBase) : null;

    let nextBaseUrl = curEffectiveBase;
    let nextBaseUrlSource: ApiKeySource = curStoredBase
      ? "config"
      : isDefaultProfile && envBase
        ? "env"
        : "none";

    if (overrides?.baseUrl !== undefined) {
      const validated = validateClaudeGatewayUrl(overrides.baseUrl);
      const rawOrigin = validated.baseUrl ? tryGetUrlOrigin(validated.baseUrl) : null;
      const preOriginChanged = Boolean(
        validated.baseUrl &&
          curEffectiveBase &&
          (!curOrigin || !rawOrigin || curOrigin !== rawOrigin),
      );
      const preAdapter = resolveClaudeGatewayAdapter(
        validated.baseUrl,
        overrides.providerId ?? (preOriginChanged ? undefined : profile?.providerId),
      );
      nextBaseUrl = validated.baseUrl
        ? (preAdapter.normalizeBaseUrl?.(validated.baseUrl) ?? validated.baseUrl)
        : "";
      nextBaseUrlSource = nextBaseUrl ? "config" : "none";
    }

    const nextOrigin = nextBaseUrl ? tryGetUrlOrigin(nextBaseUrl) : null;
    const originChanged = Boolean(
      overrides?.baseUrl !== undefined &&
        nextBaseUrl &&
        curEffectiveBase &&
        (!curOrigin || !nextOrigin || curOrigin !== nextOrigin),
    );
    const hasNoCurrentProfileAndOverride = !profile && overrides?.baseUrl !== undefined;
    const explicitToken = overrides?.authToken?.trim() || "";

    if ((originChanged || hasNoCurrentProfileAndOverride) && !explicitToken) {
      // Allow draft fetchModels/test when editing an existing profile whose origin matches curOrigin;
      // block ONLY when origin actually changed across domains or no profile matches.
      if (originChanged) {
        throw new ClaudeCodeServiceError(
          "Đổi Base URL sang domain/origin khác yêu cầu nhập Auth Token mới.",
          400,
        );
      }
    }

    let effectiveToken = "";
    let authTokenSource: ApiKeySource = "none";
    if (explicitToken) {
      effectiveToken = explicitToken;
      authTokenSource = "config";
    } else if (!overrides?.clearAuthToken) {
      const storedToken = profile?.authToken?.trim() || "";
      if (storedToken && (!originChanged || !profile)) {
        effectiveToken = storedToken;
        authTokenSource = "config";
      } else if (
        isDefaultProfile &&
        !originChanged &&
        Boolean(envToken) &&
        ((!envBase && !this.config.claudeCode.hasExplicitProfiles) ||
          (Boolean(envBase) && Boolean(nextOrigin) && nextOrigin === tryGetUrlOrigin(envBase)))
      ) {
        effectiveToken = envToken;
        authTokenSource = "env";
      }
    }

    const adapter = resolveClaudeGatewayAdapter(
      nextBaseUrl,
      overrides?.providerId ?? (originChanged ? undefined : profile?.providerId),
    );
    const authMode: ClaudeCodeAuthMode = overrides?.authMode ?? profile?.authMode ?? "auto";
    const authHeaderMode = resolveClaudeAuthHeaderMode(nextBaseUrl, authMode);
    const extraHeaders = sanitizeExtraHeaders(adapter.getExtraHeaders?.({ baseUrl: nextBaseUrl }));
    const effectivePid = profile?.id ?? (profileId || "default");
    const configDir = SAFE_CLAUDE_PROFILE_ID_RE.test(effectivePid)
      ? this.resolveProfileConfigDir(effectivePid)
      : path.resolve(this.claudeHomeDir);

    return {
      profileId: effectivePid,
      profileLabel: profile?.label || adapter.label,
      providerId: adapter.id,
      adapter,
      baseUrl: nextBaseUrl,
      baseUrlSource: nextBaseUrlSource,
      origin: nextOrigin,
      authToken: effectiveToken,
      authTokenSource,
      authMode,
      authHeaderMode,
      extraHeaders,
      configDir,
      webSearch: adapter.capabilities.webSearch,
      configured: Boolean(nextBaseUrl && effectiveToken),
    };
  }

  private runSerializedMutation<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(fn, fn);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private persistProfilesToDisk(): void {
    const state = this.config.claudeCode;
    const ids = this.config.accountOrderByProvider?.["claude-code"];
    if (ids && state.defaultProfileId && (!ids[0] || state.profiles?.some(p => p.id === ids[0]))) {
      this.config.accountOrderByProvider["claude-code"] = prioritize(ids, state.defaultProfileId);
    }
    reconcileOrder(this.config);
    this.config.refreshOrder?.();
    const cc = this.config.claudeCode;
    const profiles = (cc.profiles ?? []).map((p) => {
      const copy: StoredClaudeCodeProfile = {
        id: p.id,
        label: p.label,
        ...(p.providerId ? { providerId: p.providerId } : {}),
        baseUrl: normalizeClaudeBaseUrl(p.baseUrl),
        authToken: p.authToken.trim(),
        authMode: p.authMode ?? "auto",
        defaultModel: p.defaultModel ?? "claude-sonnet-4-6",
        ...(p.models ? { models: p.models.map((m) => ({ ...m })) } : {}),
        ...(p.enabledModels !== undefined ? { enabledModels: p.enabledModels } : {}),
        ...(p.createdAt !== undefined ? { createdAt: p.createdAt } : {}),
        ...(p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}),
      };
      return copy;
    });

    cc.hasExplicitProfiles = true;
    if (cc.defaultProfileId && !profiles.some((p) => p.id === cc.defaultProfileId)) {
      cc.defaultProfileId = profiles[0]?.id;
    }

    const storedPayload = {
      ...(cc.defaultProfileId ? { defaultProfileId: cc.defaultProfileId } : {}),
      profiles,
    };

    if (
      process.env.STUDIO_CONFIG_DIR?.trim() ||
      loadStoredConfig().claudeCode !== undefined ||
      fs.existsSync(STUDIO_CONFIG_DIR)
    ) {
      saveStoredConfig({ ...orderSettings(this.config), claudeCode: storedPayload });
    }
    syncClaudeRuntimeMirror(cc);
  }

  private computeFingerprint(
    baseUrl: string,
    authToken: string,
    authHeaderMode: ClaudeCodeAuthHeaderMode,
  ): string {
    const hash = crypto.createHash("sha256").update(authToken).digest("hex");
    return `${baseUrl}|${hash}|${authHeaderMode}`;
  }

  private loadQuotaDiskCache(): void {
    if (!this.cacheFilePath) return;
    try {
      if (!fs.existsSync(this.cacheFilePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.cacheFilePath, "utf8")) as QuotaDiskCacheFile;
      if (!raw || raw.version !== 1 || !raw.profiles || typeof raw.profiles !== "object") return;
      for (const [pid, entry] of Object.entries(raw.profiles)) {
        if (!SAFE_CLAUDE_PROFILE_ID_RE.test(pid) || !entry?.fingerprint || !entry?.quota) continue;
        const prof = this.findProfile(pid);
        if (!prof) continue;
        try {
          const creds = this.resolveEffectiveCredentials(pid);
          if (!creds.configured) continue;
          const expectedFp = this.computeFingerprint(
            creds.baseUrl,
            creds.authToken,
            creds.authHeaderMode,
          );
          if (entry.fingerprint === expectedFp) {
            this.cachedQuotas.set(pid, {
              fingerprint: expectedFp,
              revision: this.getProfileRevision(pid),
              quota: { ...entry.quota, profileId: pid },
            });
          }
        } catch {
          // ignore stale/invalid profile cache
        }
      }
    } catch {
      // ignore corrupted disk cache
    }
  }

  private saveQuotaDiskCache(): void {
    if (!this.cacheFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.cacheFilePath), { recursive: true, mode: 0o700 });
      const profiles: QuotaDiskCacheFile["profiles"] = {};
      for (const [pid, entry] of this.cachedQuotas.entries()) {
        if (!this.findProfile(pid)) continue;
        profiles[pid] = {
          fingerprint: entry.fingerprint,
          quota: entry.quota,
        };
      }
      const payload: QuotaDiskCacheFile = { version: 1, profiles };
      fs.writeFileSync(this.cacheFilePath, JSON.stringify(payload, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // non-fatal disk cache write failure
    }
  }

  private clearProfileQuotaCache(profileId: string): void {
    this.cachedQuotas.delete(profileId);
    this.inFlightQuotas.delete(profileId);
    this.rateLimitedUntilByProfile.delete(profileId);
    this.saveQuotaDiskCache();
  }

  hasProfile(profileId?: string): boolean {
    if (!profileId?.trim()) return false;
    return Boolean(this.findProfile(profileId));
  }

  resolveProfileId(requestedProfileId?: string): string | undefined {
    const profiles = this.getStoredProfiles();
    if (requestedProfileId !== undefined) {
      const trimmed = requestedProfileId.trim();
      if (!trimmed) return this.getDefaultProfileId();
      return profiles.find((p) => p.id === trimmed)?.id;
    }
    return this.getDefaultProfileId();
  }

  getDefaultProfileId(): string | undefined {
    const profiles = this.getStoredProfiles();
    const defId = this.config.claudeCode.defaultProfileId;
    if (defId && profiles.some((p) => p.id === defId)) return defId;
    for (const p of profiles) {
      try {
        if (this.resolveEffectiveCredentials(p.id).configured) return p.id;
      } catch {
        // ignore
      }
    }
    return profiles[0]?.id;
  }

  isConfigured(profileId?: string): boolean {
    const profiles = this.getStoredProfiles();
    if (profileId !== undefined) {
      const prof = this.findProfile(profileId);
      if (!prof) return false;
      try {
        return this.resolveEffectiveCredentials(prof.id).configured;
      } catch {
        return false;
      }
    }
    return profiles.some((p) => {
      try {
        return this.resolveEffectiveCredentials(p.id).configured;
      } catch {
        return false;
      }
    });
  }

  getModels(profileId?: string): ClaudeCodeModelOption[] {
    const prof = this.resolveTargetProfile(profileId);
    if (prof && Array.isArray(prof.models) && prof.models.length > 0) {
      return prof.models;
    }
    return this.config.claudeCode.models.length > 0
      ? this.config.claudeCode.models
      : DEFAULT_CLAUDE_CODE_MODELS;
  }

  getDefaultModel(profileId?: string): string {
    const prof = this.resolveTargetProfile(profileId);
    const models = this.getModels(prof?.id);
    if (prof?.enabledModels) {
      return prof.enabledModels.find(id => models.some(m => m.id === id)) ?? "";
    }
    const candidate = prof?.defaultModel?.trim() || this.config.claudeCode.defaultModel.trim();
    if (candidate && models.some((m) => m.id === candidate)) {
      return candidate;
    }
    return models[0]?.id || candidate || "claude-sonnet-4-6";
  }

  getTurnCredentials(profileId?: string): {
    profileId: string;
    providerId: ClaudeProviderId;
    baseUrl: string;
    authToken: string;
    authHeaderMode: ClaudeCodeAuthHeaderMode;
    configDir: string;
    extraHeaders: Record<string, string>;
    webSearch: boolean;
    models: ClaudeCodeModelOption[];
  } | null {
    const resolvedId = this.resolveProfileId(profileId);
    if (!resolvedId) return null;
    try {
      const creds = this.resolveEffectiveCredentials(resolvedId);
      if (!creds.configured) return null;
      return {
        profileId: creds.profileId,
        providerId: creds.providerId,
        baseUrl: creds.baseUrl,
        authToken: creds.authToken,
        authHeaderMode: creds.authHeaderMode,
        configDir: creds.configDir,
        extraHeaders: creds.extraHeaders,
        webSearch: creds.webSearch,
        models: this.getModels(creds.profileId),
      };
    } catch {
      return null;
    }
  }

  getProfiles(): ClaudeCodeProfileSummary[] {
    const profiles = this.getStoredProfiles();
    const defId = this.getDefaultProfileId();
    return profiles.map((p) => {
      const creds = this.resolveEffectiveCredentials(p.id);
      const cached = this.cachedQuotas.get(p.id);
      const currentFp = creds.configured
        ? this.computeFingerprint(creds.baseUrl, creds.authToken, creds.authHeaderMode)
        : null;
      const quota =
        currentFp && cached && cached.fingerprint === currentFp ? cached.quota : undefined;
      const rawModels =
        Array.isArray(p.models) && p.models.length > 0
          ? p.models
          : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
      const models = stripForeignPricing(rawModels, creds.adapter).models;
      const defaultModel = p.enabledModels
        ? p.enabledModels.find(id => models.some(m => m.id === id)) ?? ""
        : p.defaultModel && models.some((m) => m.id === p.defaultModel)
          ? p.defaultModel
          : (models[0]?.id ?? "claude-sonnet-4-6");

      return {
        id: p.id,
        label: p.label,
        providerId: creds.providerId,
        providerLabel: creds.adapter.label,
        baseUrl: creds.baseUrl,
        baseUrlSource: creds.baseUrlSource,
        authTokenConfigured: Boolean(creds.authToken),
        authTokenMasked: creds.authToken ? maskSecretValue(creds.authToken) : null,
        authTokenSource: creds.authTokenSource,
        authMode: creds.authMode,
        resolvedAuthHeader: creds.authHeaderMode,
        configured: creds.configured,
        isDefault: p.id === defId,
        models,
        defaultModel,
        ...(p.enabledModels !== undefined ? { enabledModels: p.enabledModels } : {}),
        ...(quota ? { quota, fetchedAt: quota.fetchedAt } : {}),
        capabilities: { ...creds.adapter.capabilities },
      };
    });
  }

  private async checkBinary(force = false): Promise<{
    installed: boolean;
    binaryPath?: string;
    version?: string;
  }> {
    if (
      !force &&
      this.cachedBinary &&
      Date.now() - this.cachedBinary.checkedAt < BINARY_CACHE_TTL_MS
    ) {
      return {
        installed: this.cachedBinary.installed,
        binaryPath: this.cachedBinary.binaryPath,
        version: this.cachedBinary.version,
      };
    }

    const binaryPath = this.binaryPathOverride
      ? findBinary(this.binaryPathOverride)
      : findBinary("claude");
    if (!binaryPath) {
      this.cachedBinary = { installed: false, checkedAt: Date.now() };
      return { installed: false };
    }

    const version = await getBinaryVersion(binaryPath);
    this.cachedBinary = {
      installed: true,
      binaryPath,
      version,
      checkedAt: Date.now(),
    };
    return {
      installed: true,
      binaryPath,
      version,
    };
  }

  private effectivePricingAdapter(creds: ResolvedClaudeEffectiveCredentials): ClaudeGatewayAdapter {
    if (creds.adapter.loadPricing) return creds.adapter;
    if (this.pricingPageUrlOverride && creds.providerId === "custom") {
      return getClaudeGatewayAdapterById("gamikey");
    }
    return creds.adapter;
  }

  private async enrichProfilePricing(
    profile: StoredClaudeCodeProfile,
    creds: ResolvedClaudeEffectiveCredentials,
    force = false,
  ): Promise<ClaudeCodeModelOption[]> {
    const rawModels =
      Array.isArray(profile.models) && profile.models.length > 0
        ? profile.models
        : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
    const pricingAdapter = this.effectivePricingAdapter(creds);
    const { models, strippedCount } = stripForeignPricing(rawModels, pricingAdapter);
    let mutatedAny = strippedCount > 0;

    if (
      creds.configured &&
      pricingAdapter.loadPricing &&
      (force || models.some((m) => !m.pricing))
    ) {
      const pricingMap: Map<string, ClaudePricingEntry> = await pricingAdapter.loadPricing({
        fetchImpl: this.fetchImpl,
        pricingPageUrlOverride: this.pricingPageUrlOverride,
        force,
      });
      if (pricingMap.size > 0) {
        for (const m of models) {
          const match = pricingMap.get(m.id.toLowerCase());
          if (!match) continue;
          const shouldSetPricing =
            !m.pricing ||
            (force &&
              (m.pricing.source === "web" ||
                m.pricing.source === "gamikey-web" ||
                m.pricing.source === "stali-web") &&
              JSON.stringify(m.pricing) !== JSON.stringify(match.pricing));
          if (shouldSetPricing) {
            m.pricing = { ...match.pricing };
            mutatedAny = true;
          }
          if (
            match.contextWindow &&
            (!m.contextWindow || m.contextWindow === 200_000) &&
            m.contextWindow !== match.contextWindow
          ) {
            m.contextWindow = match.contextWindow;
            mutatedAny = true;
          }
        }
      }
    }

    if (mutatedAny && Array.isArray(profile.models) && profile.models.length > 0) {
      profile.models = models.map((m) => ({
        ...m,
        ...(m.pricing ? { pricing: { ...m.pricing } } : {}),
      }));
    }
    return models;
  }

  async getStatus(opts?: { force?: boolean; profileId?: string }): Promise<ClaudeCodeStatus> {
    const force = Boolean(opts?.force);
    const bin = await this.checkBinary(force);
    const profiles = this.getStoredProfiles();
    const defId = this.getDefaultProfileId();
    const targetId = opts?.profileId?.trim() || defId;

    const summaries: ClaudeCodeProfileSummary[] = [];
    for (const prof of profiles) {
      const creds = this.resolveEffectiveCredentials(prof.id);
      const shouldEnrich = Boolean(
        creds.configured &&
          (prof.id === targetId || !prof.models?.some((m) => Boolean(m.pricing))),
      );
      const enrichedModels = shouldEnrich
        ? await this.enrichProfilePricing(prof, creds, force && prof.id === targetId)
        : stripForeignPricing(
            prof.models && prof.models.length > 0
              ? prof.models
              : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m })),
            this.effectivePricingAdapter(creds),
          ).models;

      const cached = this.cachedQuotas.get(prof.id);
      const fp = creds.configured
        ? this.computeFingerprint(creds.baseUrl, creds.authToken, creds.authHeaderMode)
        : null;
      const quota = fp && cached && cached.fingerprint === fp ? cached.quota : undefined;
      const defaultModel = prof.enabledModels
        ? prof.enabledModels.find(id => enrichedModels.some(m => m.id === id)) ?? ""
        : prof.defaultModel && enrichedModels.some((m) => m.id === prof.defaultModel)
          ? prof.defaultModel
          : (enrichedModels[0]?.id ?? "claude-sonnet-4-6");

      summaries.push({
        id: prof.id,
        label: prof.label,
        providerId: creds.providerId,
        providerLabel: creds.adapter.label,
        baseUrl: creds.baseUrl,
        baseUrlSource: creds.baseUrlSource,
        authTokenConfigured: Boolean(creds.authToken),
        authTokenMasked: creds.authToken ? maskSecretValue(creds.authToken) : null,
        authTokenSource: creds.authTokenSource,
        authMode: creds.authMode,
        resolvedAuthHeader: creds.authHeaderMode,
        configured: creds.configured,
        isDefault: prof.id === defId,
        models: enrichedModels,
        defaultModel,
        ...(prof.enabledModels !== undefined ? { enabledModels: prof.enabledModels } : {}),
        ...(quota ? { quota, fetchedAt: quota.fetchedAt } : {}),
        capabilities: { ...creds.adapter.capabilities },
      });
    }

    syncClaudeRuntimeMirror(this.config.claudeCode);
    const active =
      (targetId ? summaries.find((s) => s.id === targetId) : undefined) ??
      (defId ? summaries.find((s) => s.id === defId) : undefined) ??
      summaries[0];

    const fallbackCreds = active
      ? this.resolveEffectiveCredentials(active.id)
      : this.resolveEffectiveCredentials(undefined);

    return {
      installed: bin.installed,
      ...(bin.binaryPath ? { binaryPath: bin.binaryPath } : {}),
      ...(bin.version ? { version: bin.version } : {}),
      configDir: fallbackCreds.configDir,
      configured: Boolean(active?.configured ?? false),
      providerId: active?.providerId ?? fallbackCreds.providerId,
      ...(active?.id ? { profileId: active.id } : {}),
      ...(defId ? { defaultProfileId: defId } : {}),
      profiles: summaries,
      presets: getClaudeProviderPresets(),
      baseUrl: active?.baseUrl ?? "",
      baseUrlSource: active?.baseUrlSource ?? "none",
      authTokenConfigured: active?.authTokenConfigured ?? false,
      authTokenMasked: active?.authTokenMasked ?? null,
      authTokenSource: active?.authTokenSource ?? "none",
      authMode: active?.authMode ?? "auto",
      resolvedAuthHeader: active?.resolvedAuthHeader ?? fallbackCreds.authHeaderMode,
      defaultModel: active?.defaultModel ?? "claude-sonnet-4-6",
      models: active?.models ?? DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m })),
      ...(active?.quota ? { quota: active.quota, fetchedAt: active.quota.fetchedAt } : {}),
      ...(!bin.installed
        ? { error: "Binary `claude` chưa được cài đặt trên Hub host." }
        : {}),
    };
  }

  async createProfile(input: CreateClaudeCodeProfileBody): Promise<ClaudeCodeStatus> {
    return this.runSerializedMutation(async () => {
      const profiles = this.getStoredProfiles();
      const validated = validateClaudeGatewayUrl(input.baseUrl);
      if (!validated.baseUrl) {
        throw new ClaudeCodeServiceError("Thiếu Base URL.", 400);
      }
      const token = input.authToken.trim();
      if (!token) {
        throw new ClaudeCodeServiceError("Thiếu Auth Token.", 400);
      }

      const preAdapter = resolveClaudeGatewayAdapter(validated.baseUrl, input.providerId);
      const baseUrl = preAdapter.normalizeBaseUrl?.(validated.baseUrl) ?? validated.baseUrl;
      const adapter = resolveClaudeGatewayAdapter(baseUrl, input.providerId);

      let profileId: string;
      if (input.id?.trim()) {
        profileId = assertValidProfileId(input.id);
        if (profileId === "default") {
          throw new ClaudeCodeServiceError("ID 'default' được dành riêng cho hồ sơ mặc định.", 400);
        }
        if (profiles.some((p) => p.id === profileId)) {
          throw new ClaudeCodeServiceError(`Profile ID "${profileId}" đã tồn tại.`, 409);
        }
      } else {
        const baseSlug = slugifyProfileId(
          adapter.id !== "custom" ? adapter.id : input.label || "custom",
        );
        let candidate = baseSlug === "default" ? "profile" : baseSlug;
        let idx = 2;
        while (candidate === "default" || profiles.some((p) => p.id === candidate)) {
          candidate = `${baseSlug}-${idx}`;
          idx += 1;
        }
        profileId = candidate;
      }

      // Create & verify isolated CLAUDE_CONFIG_DIR fail-closed before saving
      this.resolveProfileConfigDir(profileId, { create: true });

      const starterModels = adapter.getStarterModels?.();
      const rawModels =
        input.models && input.models.length > 0
          ? normalizeClaudeModelList(input.models, { providerId: adapter.id })
          : starterModels && starterModels.length > 0
            ? starterModels.map((m) => ({ ...m }))
            : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
      const pricingAdapter =
        adapter.loadPricing || !this.pricingPageUrlOverride
          ? adapter
          : getClaudeGatewayAdapterById("gamikey");
      const effectiveModels = stripForeignPricing(rawModels, pricingAdapter).models;
      let defaultModel = input.defaultModel?.trim() || effectiveModels[0]?.id || "claude-sonnet-4-6";
      if (!effectiveModels.some((m) => m.id === defaultModel)) {
        defaultModel = effectiveModels[0]?.id || defaultModel;
      }

      const now = Date.now();
      const created: StoredClaudeCodeProfile = {
        id: profileId,
        label: input.label.trim().slice(0, 80) || adapter.label,
        providerId: adapter.id,
        baseUrl,
        authToken: token,
        authMode: input.authMode ?? adapter.defaultAuthMode,
        defaultModel,
        models: effectiveModels,
        ...(input.enabledModels !== undefined ? { enabledModels: input.enabledModels } : {}),
        createdAt: now,
        updatedAt: now,
      };

      const dummyCreds: ResolvedClaudeEffectiveCredentials = {
        profileId,
        profileLabel: created.label,
        providerId: adapter.id,
        adapter,
        baseUrl,
        baseUrlSource: "config",
        origin: tryGetUrlOrigin(baseUrl),
        authToken: token,
        authTokenSource: "config",
        authMode: created.authMode ?? "auto",
        authHeaderMode: resolveClaudeAuthHeaderMode(baseUrl, created.authMode ?? "auto"),
        extraHeaders: sanitizeExtraHeaders(adapter.getExtraHeaders?.({ baseUrl })),
        configDir: this.resolveProfileConfigDir(profileId),
        webSearch: adapter.capabilities.webSearch,
        configured: true,
      };
      await this.enrichProfilePricing(created, dummyCreds, false);

      if (input.defaultModel && created.enabledModels == null) {
        created.models?.sort((a, b) => Number(b.id === defaultModel) - Number(a.id === defaultModel));
      }
      profiles.push(created);
      if (input.setAsDefault || !this.config.claudeCode.defaultProfileId || profiles.length === 1) {
        this.config.claudeCode.defaultProfileId = profileId;
      }
      this.bumpProfileRevision(profileId);
      this.persistProfilesToDisk();

      const createdOrigin = tryGetUrlOrigin(baseUrl);
      this.loggerBus?.info(
        "agent",
        "claude_code.profile_created",
        `Created Claude Code profile ${profileId} (${adapter.id}, baseUrl=${createdOrigin ?? "(none)"})`,
        {
          adapterId: "claude-code",
          data: {
            profileId,
            providerId: adapter.id,
            label: created.label,
            baseUrl: createdOrigin,
            authMode: created.authMode ?? "auto",
            authHeaderMode: dummyCreds.authHeaderMode,
            defaultModel: created.defaultModel,
            modelsCount: effectiveModels.length,
            isDefault: this.config.claudeCode.defaultProfileId === profileId,
          },
        },
      );
      return this.getStatus({ profileId });
    });
  }

  private async applyProfileMutation(
    profileId: string,
    patch: UpdateClaudeCodeProfileBody & { allowSynthesizeDefault?: boolean },
  ): Promise<ClaudeCodeStatus> {
    return this.runSerializedMutation(async () => {
      const profiles = this.getStoredProfiles();
      const id = assertValidProfileId(profileId);
      let existing = profiles.find((p) => p.id === id);

      if (!existing) {
        if (id === "default" && patch.allowSynthesizeDefault) {
          const validated = validateClaudeGatewayUrl(patch.baseUrl ?? "");
          const adapter = resolveClaudeGatewayAdapter(validated.baseUrl, patch.providerId);
          existing = {
            id: "default",
            label: patch.label?.trim() || (adapter.id !== "custom" ? adapter.label : "Default"),
            providerId: adapter.id,
            baseUrl: validated.baseUrl,
            authToken: patch.authToken?.trim() || "",
            authMode: patch.authMode ?? "auto",
            defaultModel: patch.defaultModel?.trim() || "claude-sonnet-4-6",
            models: DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m })),
            createdAt: Date.now(),
          };
          profiles.unshift(existing);
          if (!this.config.claudeCode.defaultProfileId) {
            this.config.claudeCode.defaultProfileId = "default";
          }
        } else {
          throw new ClaudeCodeServiceError(`Không tìm thấy Claude Code profile "${id}".`, 404);
        }
      }

      const prevCreds = this.resolveEffectiveCredentials(id);
      const prevFp = prevCreds.configured
        ? this.computeFingerprint(prevCreds.baseUrl, prevCreds.authToken, prevCreds.authHeaderMode)
        : null;

      const patchOrigin = patch.baseUrl !== undefined ? tryGetUrlOrigin(patch.baseUrl) : null;
      const baseOriginChanged = Boolean(
        patch.baseUrl !== undefined &&
          prevCreds.origin &&
          patchOrigin &&
          patchOrigin !== prevCreds.origin,
      );

      // Resolve effective updated credentials (validates URL syntax + origin-change guard!)
      const nextCreds = this.resolveEffectiveCredentials(id, {
        providerId: patch.providerId ?? (baseOriginChanged ? undefined : existing.providerId),
        baseUrl: patch.baseUrl,
        authToken: patch.authToken,
        clearAuthToken: patch.clearAuthToken,
        authMode: patch.authMode,
      });

      const originChanged = Boolean(
        patch.baseUrl !== undefined &&
          prevCreds.origin &&
          nextCreds.origin &&
          prevCreds.origin !== nextCreds.origin,
      );
      const tokenChanged = Boolean(
        patch.clearAuthToken || (patch.authToken !== undefined && patch.authToken.trim().length > 0),
      );
      if ((originChanged || tokenChanged || patch.baseUrl !== undefined) && this.hasActiveTurnForProfile?.(id)) {
        throw new ClaudeCodeServiceError(
          `Không thể sửa cấu hình kết nối của profile "${existing.label}" khi đang có turn Claude Code chạy.`,
          409,
        );
      }

      if (patch.label !== undefined) {
        const trimmed = patch.label.trim().slice(0, 80);
        if (!trimmed) {
          throw new ClaudeCodeServiceError("Tên profile không được rỗng.", 400);
        }
        existing.label = trimmed;
      } else if (originChanged && existing.label === prevCreds.adapter.label && nextCreds.adapter.id !== "custom") {
        existing.label = nextCreds.adapter.label;
      }

      if (patch.baseUrl !== undefined) {
        existing.baseUrl = nextCreds.baseUrl;
      }
      if (patch.clearAuthToken) {
        existing.authToken = "";
      } else if (patch.authToken !== undefined && patch.authToken.trim().length > 0) {
        existing.authToken = patch.authToken.trim();
      }
      existing.providerId = nextCreds.providerId;
      existing.authMode = patch.authMode ?? existing.authMode ?? nextCreds.authMode;
      existing.updatedAt = Date.now();

      const pricingAdapter =
        nextCreds.adapter.loadPricing || !this.pricingPageUrlOverride
          ? nextCreds.adapter
          : getClaudeGatewayAdapterById("gamikey");

      const existingByLowerId = new Map<string, ClaudeCodeModelOption>();
      for (const m of existing.models ?? []) {
        existingByLowerId.set(m.id.toLowerCase(), m);
      }
      const providerChanged = originChanged || prevCreds.providerId !== nextCreds.providerId;
      let nextModels: ClaudeCodeModelOption[] =
        patch.models !== undefined
          ? normalizeClaudeModelList(patch.models, {
              providerId: nextCreds.providerId,
              existingByLowerId,
              originChanged: providerChanged,
            })
          : Array.isArray(existing.models) && existing.models.length > 0
            ? providerChanged
              ? normalizeClaudeModelList(
                  existing.models.map(
                    ({
                      supportsEffort: _se,
                      thinkingLevels: _tl,
                      defaultThinkingLevel: _dtl,
                      effortOverride: _eo,
                      providerRouting: _pr,
                      ...rest
                    }) => rest,
                  ),
                  {
                    providerId: nextCreds.providerId,
                    originChanged: true,
                  },
                )
              : existing.models.map((m) => ({ ...m }))
            : DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
      if (nextModels.length === 0) {
        nextModels = DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m }));
      }
      nextModels = stripForeignPricing(nextModels, pricingAdapter).models;
      existing.models = nextModels;

      let nextDefault =
        patch.defaultModel?.trim() || existing.defaultModel?.trim() || nextModels[0]!.id;
      if (!nextModels.some((m) => m.id === nextDefault)) {
        nextDefault = nextModels[0]!.id;
      }
      existing.defaultModel = nextDefault;

      if (patch.enabledModels !== undefined) {
        existing.enabledModels =
          patch.enabledModels === null
            ? null
            : [...new Set(patch.enabledModels.map((x) => x.trim()).filter(Boolean))];
      }

      // Enrich BEFORE writing disk once (eliminates double write + race)
      await this.enrichProfilePricing(existing, nextCreds, originChanged);

      if (patch.defaultModel && patch.enabledModels === undefined) {
        if (existing.enabledModels) {
          if (existing.enabledModels.includes(patch.defaultModel)) {
            existing.enabledModels = prioritize(existing.enabledModels, patch.defaultModel);
          }
        } else {
          existing.models?.sort((a,b) => Number(b.id === patch.defaultModel) - Number(a.id === patch.defaultModel));
        }
      }
      const nextFp = nextCreds.configured
        ? this.computeFingerprint(nextCreds.baseUrl, nextCreds.authToken, nextCreds.authHeaderMode)
        : null;
      this.bumpProfileRevision(id);
      if (prevFp !== nextFp || patch.clearAuthToken || originChanged) {
        this.clearProfileQuotaCache(id);
      }
      if (originChanged) {
        this.onInvalidateProfileSessions?.(id);
      }

      this.persistProfilesToDisk();

      const nextOrigin = tryGetUrlOrigin(nextCreds.baseUrl);
      this.loggerBus?.info(
        "agent",
        "claude_code.profile_updated",
        `Updated Claude Code profile ${id} (provider=${nextCreds.providerId}, baseUrl=${nextOrigin ?? "(none)"}, models=${existing.models.length}, defaultModel=${existing.defaultModel})`,
        {
          adapterId: "claude-code",
          data: {
            profileId: id,
            providerId: nextCreds.providerId,
            label: existing.label,
            baseUrl: nextOrigin,
            authMode: existing.authMode ?? "auto",
            authHeaderMode: nextCreds.authHeaderMode,
            modelsCount: existing.models.length,
            defaultModel: existing.defaultModel,
            baseUrlChanged: prevCreds.baseUrl !== nextCreds.baseUrl,
            originChanged,
            tokenChanged,
          },
        },
      );
      return this.getStatus({ profileId: id });
    });
  }

  async updateProfile(profileId: string, patch: UpdateClaudeCodeProfileBody): Promise<ClaudeCodeStatus> {
    return this.applyProfileMutation(profileId, patch);
  }

  async updateConfig(patch: UpdateClaudeCodeConfigBody): Promise<ClaudeCodeStatus> {
    const targetId = patch.profileId?.trim() || this.getDefaultProfileId() || "default";
    return this.applyProfileMutation(targetId, {
      ...patch,
      allowSynthesizeDefault: targetId === "default",
    });
  }

  async deleteProfile(profileId: string): Promise<ClaudeCodeStatus> {
    return this.runSerializedMutation(async () => {
      const id = assertValidProfileId(profileId);
      const profiles = this.getStoredProfiles();
      const idx = profiles.findIndex((p) => p.id === id);
      if (idx === -1) {
        throw new ClaudeCodeServiceError(`Không tìm thấy Claude Code profile "${id}".`, 404);
      }
      if (this.hasActiveTurnForProfile?.(id)) {
        throw new ClaudeCodeServiceError(
          `Không thể xóa profile "${profiles[idx]!.label}" khi đang có turn hoặc auto-title đang chạy.`,
          409,
        );
      }

      const removed = profiles[idx]!;
      const wasDefault = this.config.claudeCode.defaultProfileId === id;
      profiles.splice(idx, 1);
      this.bumpProfileRevision(id);
      this.clearProfileQuotaCache(id);
      this.onInvalidateProfileSessions?.(id);

      if (this.config.claudeCode.defaultProfileId === id) {
        const nextConfigured = profiles.find((p) => {
          try {
            return this.resolveEffectiveCredentials(p.id).configured;
          } catch {
            return false;
          }
        });
        this.config.claudeCode.defaultProfileId = nextConfigured?.id ?? profiles[0]?.id;
      }

      this.persistProfilesToDisk();

      if (id !== "default") {
        try {
          const rootResolved = path.resolve(this.profilesRoot);
          const dir = path.resolve(this.profilesRoot, id);
          if (dir !== rootResolved && dir.startsWith(`${rootResolved}${path.sep}`)) {
            if (fs.existsSync(dir)) {
              const st = fs.lstatSync(dir);
              if (st.isSymbolicLink()) fs.unlinkSync(dir);
              else fs.rmSync(dir, { recursive: true, force: true });
            }
          }
        } catch {
          // ignore filesystem cleanup failure
        }
      }

      this.loggerBus?.info("agent", "claude_code.profile_deleted", `Deleted Claude Code profile ${id}`, {
        adapterId: "claude-code",
        data: {
          profileId: id,
          providerId: removed.providerId,
          label: removed.label,
          baseUrl: tryGetUrlOrigin(removed.baseUrl),
          wasDefault,
          nextDefaultProfileId: this.config.claudeCode.defaultProfileId ?? null,
        },
      });
      return this.getStatus();
    });
  }

  async setDefaultProfile(profileId: string): Promise<ClaudeCodeStatus> {
    return this.runSerializedMutation(async () => {
      const id = assertValidProfileId(profileId);
      const profiles = this.getStoredProfiles();
      const target = profiles.find((p) => p.id === id);
      if (!target) {
        throw new ClaudeCodeServiceError(`Không tìm thấy Claude Code profile "${id}".`, 404);
      }
      this.config.claudeCode.defaultProfileId = id;
      this.persistProfilesToDisk();
      this.loggerBus?.info(
        "agent",
        "claude_code.default_profile_changed",
        `Set default Claude Code profile to ${id}`,
        {
          adapterId: "claude-code",
          data: {
            profileId: id,
            providerId: target.providerId,
            label: target.label,
            baseUrl: tryGetUrlOrigin(target.baseUrl),
          },
        },
      );
      return this.getStatus({ profileId: id });
    });
  }

  private resolveDraftCredentials(opts?: {
    profileId?: string;
    providerId?: ClaudeProviderId;
    baseUrl?: string;
    authToken?: string;
    authMode?: ClaudeCodeAuthMode;
  }): ResolvedClaudeEffectiveCredentials {
    const resolved = this.resolveEffectiveCredentials(opts?.profileId, {
      providerId: opts?.providerId,
      baseUrl: opts?.baseUrl,
      authToken: opts?.authToken,
      authMode: opts?.authMode,
    });
    if (!resolved.baseUrl) {
      throw new ClaudeCodeServiceError("Thiếu Base URL (vd: https://api.stali.vn).", 400);
    }
    if (!resolved.authToken) {
      throw new ClaudeCodeServiceError("Thiếu Auth Token để xác thực với API endpoint.", 400);
    }
    return resolved;
  }

  async fetchModels(opts?: {
    profileId?: string;
    providerId?: ClaudeProviderId;
    baseUrl?: string;
    authToken?: string;
    authMode?: ClaudeCodeAuthMode;
  }): Promise<ClaudeCodeFetchModelsResult> {
    const startedAt = Date.now();
    let creds: ResolvedClaudeEffectiveCredentials;
    try {
      creds = this.resolveDraftCredentials(opts);
    } catch (err) {
      return {
        ok: false,
        models: [],
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const gatewayAdapter =
      creds.adapter.loadPricing || !this.pricingPageUrlOverride || creds.providerId !== "custom"
        ? creds.adapter
        : getClaudeGatewayAdapterById("gamikey");

    if (gatewayAdapter.fetchModels) {
      return gatewayAdapter.fetchModels({
        baseUrl: creds.baseUrl,
        authToken: creds.authToken,
        authHeaderMode: creds.authHeaderMode,
        extraHeaders: creds.extraHeaders,
        fetchImpl: this.fetchImpl,
        pricingPageUrlOverride: this.pricingPageUrlOverride,
      });
    }

    return {
      ok: false,
      models: [],
      latencyMs: Date.now() - startedAt,
      error: `Provider "${creds.adapter.label}" chưa hỗ trợ fetch models.`,
    };
  }

  async syncProfileModels(profileId: string): Promise<ClaudeCodeSyncModelsResult> {
    const id = assertValidProfileId(profileId);
    if (!this.findProfile(id)) {
      throw new ClaudeCodeServiceError(`Không tìm thấy Claude Code profile "${id}".`, 404);
    }

    const startRevision = this.getProfileRevision(id);
    const creds = this.resolveEffectiveCredentials(id);
    if (!creds.configured) {
      throw new ClaudeCodeServiceError(
        `Profile "${creds.profileLabel}" chưa cấu hình Base URL hoặc Auth Token.`,
        400,
      );
    }
    if (!creds.adapter.capabilities.modelsApi || !creds.adapter.fetchModels) {
      throw new ClaudeCodeServiceError(
        `Provider "${creds.adapter.label}" không hỗ trợ đồng bộ danh sách model từ API.`,
        400,
      );
    }

    const fetchResult = await this.fetchModels({ profileId: id });
    if (!fetchResult.ok) {
      throw new ClaudeCodeServiceError(
        fetchResult.error || "Không lấy được danh sách model từ API.",
        400,
      );
    }

    const stats = await this.runSerializedMutation(async () => {
      const profile = this.findProfile(id);
      if (!profile) {
        throw new ClaudeCodeServiceError(`Không tìm thấy Claude Code profile "${id}".`, 404);
      }
      if (this.getProfileRevision(id) !== startRevision) {
        throw new ClaudeCodeServiceError(
          "Profile đã thay đổi trong lúc đồng bộ model — vui lòng thử lại.",
          409,
        );
      }

      const existingModels = Array.isArray(profile.models) ? profile.models : [];
      const prevByLowerId = new Map<string, ClaudeCodeModelOption>();
      for (const existing of existingModels) {
        prevByLowerId.set(existing.id.toLowerCase(), existing);
      }
      const fetchedLowerIds = new Set(fetchResult.models.map((m) => m.id.toLowerCase()));

      let addedCount = 0;
      let updatedCount = 0;
      const nextModels: ClaudeCodeModelOption[] = fetchResult.models.map((fetched) => {
        const existing = prevByLowerId.get(fetched.id.toLowerCase());
        if (!existing) {
          addedCount += 1;
          return { ...fetched };
        }
        const merged = mergeSyncedModelEffort({
          engine: "claude-code",
          providerId: creds.providerId,
          existing,
          fetched,
          preserveLegacyDisable: creds.providerId !== "alibaba",
        });
        const next: ClaudeCodeModelOption = {
          ...fetched,
          supportsEffort: merged.supported,
          thinkingLevels: merged.thinkingLevels,
        };
        if (merged.defaultThinkingLevel !== undefined) {
          next.defaultThinkingLevel = merged.defaultThinkingLevel;
        } else {
          delete next.defaultThinkingLevel;
        }
        if (merged.effortOverride !== undefined) {
          next.effortOverride = merged.effortOverride;
        } else {
          delete next.effortOverride;
        }
        if (creds.providerId === "openrouter" && existing.providerRouting) {
          const preservedRouting = sanitizeOpenRouterProviderRouting(existing.providerRouting);
          if (preservedRouting) {
            next.providerRouting = preservedRouting;
          }
        }
        if (JSON.stringify(next) !== JSON.stringify(existing)) {
          updatedCount += 1;
        }
        return next;
      });

      const removedCount = existingModels.filter(
        (m) => !fetchedLowerIds.has(m.id.toLowerCase()),
      ).length;
      const prevDefault = profile.defaultModel?.trim();
      const nextDefaultModel =
        prevDefault && nextModels.some((m) => m.id === prevDefault)
          ? prevDefault
          : (nextModels.find((m) => /claude-sonnet/i.test(m.id))?.id ??
            nextModels[0]?.id ??
            prevDefault ??
            "claude-sonnet-4-6");

      // A catalog refresh can add entries but must not change the user's order.
      const rank = new Map(existingModels.map((m, index) => [m.id, index]));
      nextModels.sort((a, b) => (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size));
      profile.models = nextModels;
      profile.defaultModel = nextDefaultModel;
      profile.updatedAt = Date.now();
      this.bumpProfileRevision(id);
      this.persistProfilesToDisk();

      this.loggerBus?.info(
        "agent",
        "claude_code.models_synced",
        `Synced ${nextModels.length} Claude Code models for ${id} (+${addedCount}/~${updatedCount}/-${removedCount})`,
        {
          adapterId: "claude-code",
          data: {
            profileId: id,
            providerId: profile.providerId,
            baseUrl: tryGetUrlOrigin(profile.baseUrl),
            modelsCount: nextModels.length,
            addedCount,
            updatedCount,
            removedCount,
            defaultModel: profile.defaultModel,
            pricingSource: fetchResult.pricingSource ?? null,
          },
        },
      );

      return {
        fetchedCount: nextModels.length,
        addedCount,
        updatedCount,
        removedCount,
      };
    });

    const status = await this.getStatus({ profileId: id });
    return {
      status,
      fetchedCount: stats.fetchedCount,
      addedCount: stats.addedCount,
      updatedCount: stats.updatedCount,
      removedCount: stats.removedCount,
      ...(fetchResult.pricingSource !== undefined
        ? { pricingSource: fetchResult.pricingSource }
        : {}),
      ...(fetchResult.pricingSourceLabel !== undefined
        ? { pricingSourceLabel: fetchResult.pricingSourceLabel }
        : {}),
      ...(fetchResult.pricedModelsCount !== undefined
        ? { pricedModelsCount: fetchResult.pricedModelsCount }
        : {}),
    };
  }

  async getQuota(opts?: { force?: boolean; profileId?: string }): Promise<ClaudeCodeQuota> {
    const targetId = opts?.profileId?.trim() || this.getDefaultProfileId();
    if (!targetId || !this.findProfile(targetId)) {
      if (opts?.profileId) {
        return {
          profileId: opts.profileId,
          available: false,
          fetchedAt: Date.now(),
          error: `Không tìm thấy Claude Code profile "${opts.profileId}".`,
        };
      }
      return {
        available: false,
        fetchedAt: Date.now(),
        error: "Chưa cấu hình Base URL hoặc Auth Token.",
      };
    }

    let creds: ResolvedClaudeEffectiveCredentials;
    try {
      creds = this.resolveEffectiveCredentials(targetId);
    } catch (err) {
      return {
        profileId: targetId,
        available: false,
        fetchedAt: Date.now(),
        error: err instanceof Error ? err.message : String(err),
      };
    }

    if (!creds.configured) {
      this.cachedQuotas.delete(targetId);
      return {
        profileId: targetId,
        available: false,
        fetchedAt: Date.now(),
        error: "Chưa cấu hình Base URL hoặc Auth Token.",
      };
    }

    const fp = this.computeFingerprint(creds.baseUrl, creds.authToken, creds.authHeaderMode);
    const startRevision = this.getProfileRevision(targetId);
    const existingCache = this.cachedQuotas.get(targetId);

    if (
      !opts?.force &&
      existingCache &&
      existingCache.fingerprint === fp &&
      existingCache.revision === startRevision &&
      Date.now() - existingCache.quota.fetchedAt < QUOTA_CACHE_TTL_MS
    ) {
      return existingCache.quota;
    }

    const rateUntil = this.rateLimitedUntilByProfile.get(targetId) ?? 0;
    if (rateUntil > Date.now()) {
      if (existingCache && existingCache.fingerprint === fp) {
        return existingCache.quota;
      }
      return {
        profileId: targetId,
        available: false,
        fetchedAt: Date.now(),
        error: "Gateway đang giới hạn tần suất (HTTP 429). Vui lòng thử lại sau.",
      };
    }

    const existingFlight = this.inFlightQuotas.get(targetId);
    if (
      existingFlight &&
      existingFlight.fingerprint === fp &&
      existingFlight.revision === startRevision
    ) {
      return existingFlight.promise;
    }

    const cacheIfCurrent = (rawQuota: ClaudeCodeQuota): ClaudeCodeQuota => {
      const quota: ClaudeCodeQuota = { ...rawQuota, profileId: targetId };
      if (!this.findProfile(targetId) || this.getProfileRevision(targetId) !== startRevision) {
        return quota;
      }
      try {
        const nowCreds = this.resolveEffectiveCredentials(targetId);
        const nowFp = nowCreds.configured
          ? this.computeFingerprint(nowCreds.baseUrl, nowCreds.authToken, nowCreds.authHeaderMode)
          : null;
        if (nowFp === fp) {
          this.cachedQuotas.set(targetId, { fingerprint: fp, revision: startRevision, quota });
          this.saveQuotaDiskCache();
        }
      } catch {
        // ignore if removed concurrently
      }
      return quota;
    };

    const promise = (async (): Promise<ClaudeCodeQuota> => {
      if (!creds.adapter.capabilities.balanceQuota || !creds.adapter.fetchBalance) {
        return cacheIfCurrent({
          available: false,
          unsupported: true,
          fetchedAt: Date.now(),
        });
      }

      try {
        const resQuota = await creds.adapter.fetchBalance({
          baseUrl: creds.baseUrl,
          authToken: creds.authToken,
          authHeaderMode: creds.authHeaderMode,
          extraHeaders: creds.extraHeaders,
          fetchImpl: this.fetchImpl,
          onRateLimit: (retryMs) => {
            this.rateLimitedUntilByProfile.set(targetId, Date.now() + retryMs);
          },
        });
        const stamped: ClaudeCodeQuota = { ...resQuota, profileId: targetId };
        if (stamped.available || stamped.unsupported) {
          return cacheIfCurrent(stamped);
        }
        return stamped;
      } catch (err) {
        return {
          profileId: targetId,
          available: false,
          fetchedAt: Date.now(),
          error: `Không lấy được quota từ ${creds.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    })();

    this.inFlightQuotas.set(targetId, { fingerprint: fp, revision: startRevision, promise });
    try {
      return await promise;
    } finally {
      if (this.inFlightQuotas.get(targetId)?.promise === promise) {
        this.inFlightQuotas.delete(targetId);
      }
    }
  }

  async getAllQuotas(force = false): Promise<Record<string, ClaudeCodeQuota>> {
    const profiles = this.getStoredProfiles();
    const out: Record<string, ClaudeCodeQuota> = {};
    const batchSize = 4;
    for (let i = 0; i < profiles.length; i += batchSize) {
      const slice = profiles.slice(i, i + batchSize);
      const settled = await Promise.all(
        slice.map(async (p) => [p.id, await this.getQuota({ force, profileId: p.id })] as const),
      );
      for (const [id, quota] of settled) {
        out[id] = quota;
      }
    }
    return out;
  }

  async testConnection(opts?: {
    profileId?: string;
    providerId?: ClaudeProviderId;
    baseUrl?: string;
    authToken?: string;
    authMode?: ClaudeCodeAuthMode;
    model?: string;
  }): Promise<ClaudeCodeTestResult> {
    const startedAt = Date.now();
    let creds: ResolvedClaudeEffectiveCredentials;
    try {
      creds = this.resolveDraftCredentials(opts);
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        resolvedAuthHeader: resolveClaudeAuthHeaderMode(
          opts?.baseUrl ?? this.config.claudeCode.baseUrl,
          opts?.authMode ?? this.config.claudeCode.authMode,
        ),
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const headers = buildAuthHeaders(creds.authToken, creds.authHeaderMode, creds.extraHeaders);
    try {
      const modelsRes = await fetchNoRedirect(this.fetchImpl, `${creds.baseUrl}/v1/models`, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(CLAUDE_HTTP_TIMEOUT_MS),
      });
      if (modelsRes.ok) {
        const payload = (await modelsRes.json().catch(() => null)) as unknown;
        const discovered = parseModelsPayload(payload);
        return {
          ok: true,
          latencyMs: Date.now() - startedAt,
          httpStatus: modelsRes.status,
          resolvedAuthHeader: creds.authHeaderMode,
          discoveredModelsCount: discovered.length,
          message:
            discovered.length > 0
              ? `Kết nối thành công · Tìm thấy ${discovered.length} model từ /v1/models.`
              : "Kết nối thành công (/v1/models OK).",
        };
      }

      if (modelsRes.status === 401 || modelsRes.status === 403) {
        return {
          ok: false,
          latencyMs: Date.now() - startedAt,
          httpStatus: modelsRes.status,
          resolvedAuthHeader: creds.authHeaderMode,
          error: `Xác thực thất bại (HTTP ${modelsRes.status}). Kiểm tra lại Auth Token hoặc Auth Header mode (${creds.authHeaderMode}).`,
        };
      }

      // Some gateways do not expose GET /v1/models and return 404/405/501.
      if (modelsRes.status === 404 || modelsRes.status === 405 || modelsRes.status === 501) {
        const probeModel =
          opts?.model?.trim() ||
          (this.findProfile(creds.profileId)
            ? this.getDefaultModel(creds.profileId)
            : (creds.adapter.getStarterModels?.()[0]?.id ||
              this.getDefaultModel(creds.profileId)));
        const msgRes = await fetchNoRedirect(this.fetchImpl, `${creds.baseUrl}/v1/messages`, {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: probeModel,
            max_tokens: 1,
            messages: [{ role: "user", content: "ping" }],
          }),
          signal: AbortSignal.timeout(TEST_MESSAGE_TIMEOUT_MS),
        });
        const latencyMs = Date.now() - startedAt;
        if (msgRes.ok) {
          return {
            ok: true,
            latencyMs,
            httpStatus: msgRes.status,
            resolvedAuthHeader: creds.authHeaderMode,
            message: `Kết nối thành công qua /v1/messages (${probeModel}).`,
          };
        }
        if (msgRes.status === 401 || msgRes.status === 403) {
          return {
            ok: false,
            latencyMs,
            httpStatus: msgRes.status,
            resolvedAuthHeader: creds.authHeaderMode,
            error: `Xác thực thất bại (HTTP ${msgRes.status}). Kiểm tra lại Auth Token hoặc Auth Header mode (${creds.authHeaderMode}).`,
          };
        }
        const errBody = await msgRes.text().catch(() => "");
        return {
          ok: false,
          latencyMs,
          httpStatus: msgRes.status,
          resolvedAuthHeader: creds.authHeaderMode,
          error: extractApiErrorMessage(errBody, msgRes.status),
        };
      }

      const errBody = await modelsRes.text().catch(() => "");
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        httpStatus: modelsRes.status,
        resolvedAuthHeader: creds.authHeaderMode,
        error: extractApiErrorMessage(errBody, modelsRes.status),
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        resolvedAuthHeader: creds.authHeaderMode,
        error: `Không kết nối được ${creds.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async generateSessionTitle(params: {
    prompt: string;
    attachedContext?: AttachedContext[];
    sessionModel: string;
    profileId?: string;
    signal?: AbortSignal;
  }): Promise<{ title: string; model: string }> {
    const resolvedId = this.resolveProfileId(params.profileId);
    if (!resolvedId) {
      throw new SessionTitleError("Claude Code is not configured.");
    }
    const creds = this.resolveEffectiveCredentials(resolvedId);
    if (!creds.configured) {
      throw new SessionTitleError("Claude Code is not configured.");
    }
    const prepared = buildCodexTitlePrompt(params.prompt, params.attachedContext);
    if (!prepared) {
      throw new SessionTitleError("No prompt text or readable attachments to title.");
    }

    const models = this.getModels(creds.profileId);
    const fallback = this.getDefaultModel(creds.profileId);
    const model = creds.adapter.pickTitleModel
      ? creds.adapter.pickTitleModel(models, params.sessionModel, fallback)
      : pickDefaultClaudeTitleModel(models, params.sessionModel, fallback);

    const content: Array<Record<string, unknown>> = [{ type: "text", text: prepared.text }];
    for (const imgPath of prepared.imagePaths) {
      try {
        const mime = IMAGE_EXT_MIMES[path.extname(imgPath).toLowerCase()];
        if (!mime) continue;
        const data = fs.readFileSync(imgPath).toString("base64");
        content.push({
          type: "image",
          source: { type: "base64", media_type: mime, data },
        });
      } catch {
        // Ignore unreadable image
      }
    }

    const first = await this.postTitleMessage({ creds, model, content, signal: params.signal });
    if (sanitizeSessionTitle(first.rawText)) {
      return { title: validateGeneratedTitle(first.rawText), model };
    }

    // Empty label with max_tokens stop: retry once on the session model if it differs.
    if (first.stopReason === "max_tokens" && params.sessionModel && params.sessionModel !== model) {
      const retry = await this.postTitleMessage({
        creds,
        model: params.sessionModel,
        content,
        signal: params.signal,
      });
      if (sanitizeSessionTitle(retry.rawText)) {
        return { title: validateGeneratedTitle(retry.rawText), model: params.sessionModel };
      }
      throw emptyTitleError(retry, params.sessionModel);
    }
    throw emptyTitleError(first, model);
  }

  private async postTitleMessage(input: {
    creds: ResolvedClaudeEffectiveCredentials;
    model: string;
    content: Array<Record<string, unknown>>;
    signal?: AbortSignal;
  }): Promise<TitleMessageResult> {
    const timeoutSignal = AbortSignal.timeout(TITLE_TIMEOUT_MS);
    const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
    const send = (thinkingOff: boolean) =>
      fetchNoRedirect(this.fetchImpl, `${input.creds.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          ...buildAuthHeaders(
            input.creds.authToken,
            input.creds.authHeaderMode,
            input.creds.extraHeaders,
          ),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: input.model,
          max_tokens: TITLE_MAX_TOKENS,
          temperature: 0.3,
          system: TITLE_SYSTEM_INSTRUCTION,
          messages: [{ role: "user", content: input.content }],
          ...(thinkingOff ? { thinking: { type: "disabled" } } : {}),
        }),
        signal,
      });

    let res = await send(true);
    if (res.status === 400) {
      res = await send(false);
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      throw new SessionTitleError(extractApiErrorMessage(errBody, res.status));
    }

    const payload = (await res.json()) as {
      content?: Array<{ type?: string; text?: string }>;
      stop_reason?: string | null;
    };
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    return {
      rawText: blocks
        .filter((b) => b?.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join(""),
      stopReason: payload.stop_reason ?? null,
      blockTypes: blocks.map((b) => b?.type ?? "unknown"),
    };
  }

  async fetchOpenRouterEndpoints(opts: {
    model: string;
    profileId?: string;
    force?: boolean;
  }): Promise<OpenRouterEndpointsResult> {
    let baseUrl = "https://openrouter.ai/api";
    let authToken: string | undefined;
    if (opts.profileId) {
      try {
        const creds = this.resolveEffectiveCredentials(opts.profileId);
        if (creds.providerId === "openrouter") {
          if (creds.baseUrl) baseUrl = creds.baseUrl;
          if (creds.authToken) authToken = creds.authToken;
        }
      } catch {
        // Fall back to default public OpenRouter endpoints URL
      }
    }
    return fetchOpenRouterModelEndpoints(opts.model, {
      baseUrl,
      authToken,
      force: opts.force,
      fetchImpl: this.fetchImpl,
    });
  }
}

export { DEFAULT_CLAUDE_EFFORT_LEVELS };
