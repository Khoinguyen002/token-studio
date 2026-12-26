import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findBinary, getBinaryVersion } from "@studio/adapters";
import {
  getDefaultAlibabaCompatModels,
  isHardDisabledEffortModel,
  isNightDiscountActive,
  mergeSyncedModelEffort,
  normalizeOpenAiCompatBaseUrl,
  resolveEffortSpec,
  sanitizeOpenRouterProviderRouting,
  toEffortOptions,
  toEffectiveEffortSpecFromModel,
  type AttachedContext,
  type CreateOpenAiCompatProfileBody,
  type OpenAiCompatFetchModelsResult,
  type OpenAiCompatModelOption,
  type OpenAiCompatProfileSummary,
  type OpenAiCompatProviderId,
  type OpenAiCompatQuota,
  type OpenAiCompatStatus,
  type OpenAiCompatSyncModelsResult,
  type OpenAiCompatTestResult,
  type OpenRouterEndpointsResult,
  type UpdateOpenAiCompatProfileBody,
} from "@studio/protocol";
import { requestSessionTitle } from "../agent/title.js";
import { fetchOpenRouterModelEndpoints } from "../claude-code/providers/openrouter.js";
import {
  loadStoredConfig,
  SAFE_OPENAI_COMPAT_PROFILE_ID_RE,
  saveStoredConfig,
  reconcileOrder, orderSettings, prioritize,
  STUDIO_CODEX_HOME_DIR,
  STUDIO_CONFIG_DIR,
  syncOpenAiCompatRuntimeMirror,
  type ApiKeySource,
  type StoredOpenAiCompatProfile,
  type StudioRuntimeConfig,
} from "../config.js";
import type { LoggerBus } from "../logging/bus.js";
import { maskSecretValue } from "../logging/redact.js";
import {
  detectOpenAiCompatProviderId,
  getOpenAiCompatGatewayAdapterById,
  getOpenAiCompatProviderAliases,
  getOpenAiCompatProviderPresets,
  normalizeOpenAiCompatModelList,
  OPENAI_COMPAT_GATEWAY_ADAPTERS,
  pickDefaultOpenAiCompatTitleModel,
  resolveOpenAiCompatGatewayAdapter,
  sanitizeExtraHeaders,
  tryGetOpenAiCompatUrlOrigin,
  validateOpenAiCompatGatewayUrl,
  type OpenAiCompatGatewayAdapter,
} from "./providers/index.js";

export {
  detectOpenAiCompatProviderId,
  getOpenAiCompatGatewayAdapterById,
  getOpenAiCompatProviderAliases,
  getOpenAiCompatProviderPresets,
  OPENAI_COMPAT_GATEWAY_ADAPTERS,
  resolveOpenAiCompatGatewayAdapter,
  tryGetOpenAiCompatUrlOrigin,
  validateOpenAiCompatGatewayUrl,
};

const BINARY_CACHE_TTL_MS = 30_000;
const QUOTA_CACHE_TTL_MS = 5 * 60_000;

export class OpenAiCompatServiceError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "OpenAiCompatServiceError";
    this.status = status;
  }
}

export interface OpenAiCompatLifecycleHooks {
  hasActiveTurnForProfile?: (profileId: string) => boolean;
  onInvalidateProfileSessions?: (profileId: string) => number | void;
}

export interface OpenAiCompatServiceOptions {
  config: StudioRuntimeConfig;
  codexHomeDir?: string;
  profilesRoot?: string;
  cacheFilePath?: string;
  loggerBus?: LoggerBus;
  binaryPathOverride?: string;
  fetchImpl?: typeof fetch;
  hasActiveTurnForProfile?: (profileId: string) => boolean;
  onInvalidateProfileSessions?: (profileId: string) => number | void;
}

export interface ResolvedOpenAiCompatCredentials {
  profileId: string;
  profileLabel: string;
  providerId: OpenAiCompatProviderId;
  adapter: OpenAiCompatGatewayAdapter;
  baseUrl: string;
  baseUrlSource: ApiKeySource;
  origin: string | null;
  apiKey: string;
  apiKeySource: ApiKeySource;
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
      quota: OpenAiCompatQuota;
    }
  >;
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
  if (!SAFE_OPENAI_COMPAT_PROFILE_ID_RE.test(id)) {
    throw new OpenAiCompatServiceError(
      `Profile ID không hợp lệ "${rawId}". Chỉ dùng chữ, số, '-' và '_' (tối đa 64 ký tự).`,
      400,
    );
  }
  return id;
}

export class OpenAiCompatService {
  private readonly config: StudioRuntimeConfig;
  private readonly codexHomeDir: string;
  private readonly profilesRoot: string;
  private readonly cacheFilePath?: string;
  private readonly loggerBus?: LoggerBus;
  private readonly binaryPathOverride?: string;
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
    { fingerprint: string; revision: number; quota: OpenAiCompatQuota }
  >();
  private readonly inFlightQuotas = new Map<
    string,
    { fingerprint: string; revision: number; promise: Promise<OpenAiCompatQuota> }
  >();
  private readonly rateLimitedUntilByProfile = new Map<string, number>();
  private readonly profileRevisions = new Map<string, number>();
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(options: OpenAiCompatServiceOptions) {
    this.config = options.config;
    this.codexHomeDir = options.codexHomeDir?.trim() || STUDIO_CODEX_HOME_DIR;
    this.profilesRoot =
      options.profilesRoot?.trim() || path.join(path.dirname(this.codexHomeDir), "codex-profiles");
    this.cacheFilePath = options.cacheFilePath?.trim() || undefined;
    this.loggerBus = options.loggerBus;
    this.binaryPathOverride = options.binaryPathOverride?.trim() || undefined;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.hasActiveTurnForProfile = options.hasActiveTurnForProfile;
    this.onInvalidateProfileSessions = options.onInvalidateProfileSessions;

    this.ensureProfilesInitialized();
    this.backfillLegacyEffortMetadata();
    this.loadQuotaDiskCache();
  }

  /**
   * Runtime-only backfill for persisted Alibaba OpenAI Compat profiles lacking `xhigh`/`max`
   * levels or still enabling effort on `auto`. Never triggers `persistProfilesToDisk()` during init.
   */
  private backfillLegacyEffortMetadata(): void {
    const oc = this.config.openAiCompat;
    const profiles = Array.isArray(oc?.profiles) ? oc.profiles : [];
    for (const p of profiles) {
      if (!Array.isArray(p.models) || p.models.length === 0) continue;
      const effectiveProvider = resolveOpenAiCompatGatewayAdapter(p.baseUrl, p.providerId).id;
      if (effectiveProvider !== "alibaba") continue;

      for (const m of p.models) {
        if (isHardDisabledEffortModel(m.id, "alibaba")) {
          m.supportsReasoningEffort = false;
          m.thinkingLevels = [];
          delete m.defaultThinkingLevel;
          delete m.effortOverride;
          continue;
        }
        if (m.effortOverride !== undefined) continue;
        if (m.supportsReasoningEffort === false) {
          continue;
        }
        const spec = resolveEffortSpec({
          modelId: m.id,
          engine: "codex",
          providerId: "alibaba",
          preferredDefault: m.defaultThinkingLevel,
        });
        m.supportsReasoningEffort = spec.supported;
        m.thinkingLevels = spec.supported ? toEffortOptions(spec.levels) : [];
        if (spec.supported) {
          m.defaultThinkingLevel = spec.defaultLevel;
        } else {
          delete m.defaultThinkingLevel;
        }
      }
    }
  }

  setLifecycleHooks(hooks: OpenAiCompatLifecycleHooks): void {
    if (hooks.hasActiveTurnForProfile) {
      this.hasActiveTurnForProfile = hooks.hasActiveTurnForProfile;
    }
    if (hooks.onInvalidateProfileSessions) {
      this.onInvalidateProfileSessions = hooks.onInvalidateProfileSessions;
    }
  }

  private ensureStateContainer(): NonNullable<StudioRuntimeConfig["openAiCompat"]> {
    if (!this.config.openAiCompat) {
      const models = getDefaultAlibabaCompatModels();
      this.config.openAiCompat = {
        hasExplicitProfiles: false,
        defaultProfileId: undefined,
        profiles: [],
        baseUrl: "",
        baseUrlSource: "none",
        apiKey: "",
        apiKeySource: "none",
        defaultModel: "qwen4-max-preview",
        models,
      };
      syncOpenAiCompatRuntimeMirror(this.config.openAiCompat);
    }
    return this.config.openAiCompat;
  }

  private getProfileRevision(profileId: string): number {
    return this.profileRevisions.get(profileId) ?? 0;
  }

  private bumpProfileRevision(profileId: string): number {
    const next = this.getProfileRevision(profileId) + 1;
    this.profileRevisions.set(profileId, next);
    return next;
  }

  private ensureProfilesInitialized(): StoredOpenAiCompatProfile[] {
    const oc = this.ensureStateContainer();
    if (!Array.isArray(oc.profiles)) {
      oc.profiles = [];
    }
    return oc.profiles;
  }

  private getStoredProfiles(): StoredOpenAiCompatProfile[] {
    return this.ensureProfilesInitialized();
  }

  private findProfile(profileId: string): StoredOpenAiCompatProfile | undefined {
    const id = profileId.trim();
    if (!id) return undefined;
    return this.getStoredProfiles().find((p) => p.id === id);
  }

  private resolveTargetProfile(requestedProfileId?: string): StoredOpenAiCompatProfile | undefined {
    const profiles = this.getStoredProfiles();
    if (requestedProfileId !== undefined) {
      return this.findProfile(requestedProfileId);
    }
    const oc = this.ensureStateContainer();
    const defId = oc.defaultProfileId;
    return (defId ? profiles.find((p) => p.id === defId) : undefined) ?? profiles[0];
  }

  /**
   * Resolves isolated CODEX_HOME directory for an OpenAI Compat profile.
   * `"default"` keeps legacy `STUDIO_CODEX_HOME_DIR`; all other valid IDs resolve
   * strictly inside `<profilesRoot>/<profileId>` with traversal and symlink checks.
   */
  resolveProfileConfigDir(profileId: string, opts?: { create?: boolean }): string {
    const id = assertValidProfileId(profileId);
    const targetDir =
      id === "default" ? path.resolve(this.codexHomeDir) : path.resolve(this.profilesRoot, id);

    if (id !== "default") {
      const rootResolved = path.resolve(this.profilesRoot);
      if (targetDir === rootResolved || !targetDir.startsWith(`${rootResolved}${path.sep}`)) {
        throw new OpenAiCompatServiceError(`Đường dẫn profile "${id}" không hợp lệ.`, 400);
      }
    }

    if (opts?.create) {
      const parent = path.dirname(targetDir);
      fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      try {
        const st = fs.lstatSync(targetDir);
        if (st.isSymbolicLink()) {
          throw new OpenAiCompatServiceError(
            `Thư mục profile "${id}" không được phép là symlink.`,
            400,
          );
        }
        if (!st.isDirectory()) {
          throw new OpenAiCompatServiceError(
            `Đường dẫn profile "${id}" tồn tại nhưng không phải thư mục.`,
            400,
          );
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
        } else if (err instanceof OpenAiCompatServiceError) {
          throw err;
        } else {
          throw new OpenAiCompatServiceError(
            `Không thể khởi tạo thư mục profile "${id}": ${err instanceof Error ? err.message : String(err)}`,
            500,
          );
        }
      }
    }
    return targetDir;
  }

  /**
   * Single credential resolver shared across CRUD, test, fetchModels, syncModels,
   * quota probing, runtime turns, and title generation.
   */
  resolveEffectiveCredentials(
    profileId?: string,
    overrides?: {
      providerId?: OpenAiCompatProviderId;
      baseUrl?: string;
      apiKey?: string;
      clearApiKey?: boolean;
    },
  ): ResolvedOpenAiCompatCredentials {
    const profiles = this.getStoredProfiles();
    let profile: StoredOpenAiCompatProfile | undefined;
    if (profileId !== undefined) {
      const validId = assertValidProfileId(profileId);
      profile = profiles.find((p) => p.id === validId);
      if (!profile && overrides?.baseUrl === undefined) {
        throw new OpenAiCompatServiceError(`Không tìm thấy OpenAI Compat profile "${validId}".`, 404);
      }
    } else {
      profile = this.resolveTargetProfile();
    }

    const curStoredBase = normalizeOpenAiCompatBaseUrl(profile?.baseUrl ?? "");
    const curEffectiveBase = curStoredBase;
    const curOrigin = curEffectiveBase ? tryGetOpenAiCompatUrlOrigin(curEffectiveBase) : null;

    let nextBaseUrl = curEffectiveBase;
    let nextBaseUrlSource: ApiKeySource = curStoredBase ? "config" : "none";

    if (overrides?.baseUrl !== undefined) {
      const validated = validateOpenAiCompatGatewayUrl(overrides.baseUrl);
      const rawOrigin = validated.baseUrl ? tryGetOpenAiCompatUrlOrigin(validated.baseUrl) : null;
      const preOriginChanged = Boolean(
        validated.baseUrl &&
          curEffectiveBase &&
          (!curOrigin || !rawOrigin || curOrigin !== rawOrigin),
      );
      const preAdapter = resolveOpenAiCompatGatewayAdapter(
        validated.baseUrl,
        overrides.providerId ?? (preOriginChanged ? undefined : profile?.providerId),
      );
      nextBaseUrl = validated.baseUrl
        ? (preAdapter.normalizeBaseUrl?.(validated.baseUrl) ?? validated.baseUrl)
        : "";
      nextBaseUrlSource = nextBaseUrl ? "config" : "none";
    }

    const nextOrigin = nextBaseUrl ? tryGetOpenAiCompatUrlOrigin(nextBaseUrl) : null;
    const baseUrlCleared = Boolean(overrides?.baseUrl !== undefined && !nextBaseUrl && curEffectiveBase);
    const originSetOverStoredKey = Boolean(
      overrides?.baseUrl !== undefined &&
        nextBaseUrl &&
        !curEffectiveBase &&
        Boolean(profile?.apiKey?.trim()),
    );
    const originChanged = Boolean(
      overrides?.baseUrl !== undefined &&
        nextBaseUrl &&
        curEffectiveBase &&
        (!curOrigin || !nextOrigin || curOrigin !== nextOrigin),
    );
    const explicitKey = overrides?.apiKey?.trim() || "";

    if ((originChanged || originSetOverStoredKey) && !explicitKey && !overrides?.clearApiKey) {
      throw new OpenAiCompatServiceError(
        "Đổi Base URL sang domain/origin khác yêu cầu nhập API Key mới.",
        400,
      );
    }

    let effectiveKey = "";
    let apiKeySource: ApiKeySource = "none";
    if (explicitKey) {
      effectiveKey = explicitKey;
      apiKeySource = "config";
    } else if (!overrides?.clearApiKey && !baseUrlCleared) {
      const storedKey = profile?.apiKey?.trim() || "";
      if (storedKey && !originChanged && !originSetOverStoredKey) {
        effectiveKey = storedKey;
        apiKeySource = "config";
      }
    }

    const adapter = resolveOpenAiCompatGatewayAdapter(
      nextBaseUrl,
      overrides?.providerId ?? (originChanged ? undefined : profile?.providerId),
    );
    const extraHeaders = sanitizeExtraHeaders(adapter.getExtraHeaders?.({ baseUrl: nextBaseUrl }));
    const effectivePid = profile?.id ?? (profileId || "default");
    const configDir = SAFE_OPENAI_COMPAT_PROFILE_ID_RE.test(effectivePid)
      ? this.resolveProfileConfigDir(effectivePid)
      : path.resolve(this.codexHomeDir);

    return {
      profileId: effectivePid,
      profileLabel: profile?.label || adapter.label,
      providerId: adapter.id,
      adapter,
      baseUrl: nextBaseUrl,
      baseUrlSource: nextBaseUrlSource,
      origin: nextOrigin,
      apiKey: effectiveKey,
      apiKeySource,
      extraHeaders,
      configDir,
      webSearch: adapter.capabilities.webSearch,
      configured: Boolean(nextBaseUrl && effectiveKey),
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
    const state = this.config.openAiCompat;
    const ids = this.config.accountOrderByProvider?.["codex"];
    if (ids && state.defaultProfileId && (!ids[0] || state.profiles?.some(p => p.id === ids[0]))) {
      this.config.accountOrderByProvider["codex"] = prioritize(ids, state.defaultProfileId);
    }
    reconcileOrder(this.config);
    this.config.refreshOrder?.();
    const oc = this.ensureStateContainer();
    const profiles = (oc.profiles ?? []).map((p) => {
      const adapter = resolveOpenAiCompatGatewayAdapter(p.baseUrl, p.providerId);
      const copy: StoredOpenAiCompatProfile = {
        id: p.id,
        label: p.label,
        providerId: adapter.id,
        baseUrl: adapter.normalizeBaseUrl?.(p.baseUrl) ?? normalizeOpenAiCompatBaseUrl(p.baseUrl),
        apiKey: p.apiKey.trim(),
        defaultModel: p.defaultModel ?? (adapter.id === "alibaba" ? "qwen4-max-preview" : ""),
        ...(p.models ? { models: p.models.map((m) => ({ ...m })) } : {}),
        ...(p.enabledModels !== undefined ? { enabledModels: p.enabledModels } : {}),
        ...(p.createdAt !== undefined ? { createdAt: p.createdAt } : {}),
        ...(p.updatedAt !== undefined ? { updatedAt: p.updatedAt } : {}),
      };
      return copy;
    });

    oc.hasExplicitProfiles = true;
    if (oc.defaultProfileId && !profiles.some((p) => p.id === oc.defaultProfileId)) {
      oc.defaultProfileId = profiles[0]?.id;
    }

    const storedPayload = {
      ...(oc.defaultProfileId ? { defaultProfileId: oc.defaultProfileId } : {}),
      profiles,
    };

    if (
      process.env.STUDIO_CONFIG_DIR?.trim() ||
      loadStoredConfig().openAiCompat !== undefined ||
      fs.existsSync(STUDIO_CONFIG_DIR)
    ) {
      saveStoredConfig({ ...orderSettings(this.config), openAiCompat: storedPayload });
    }
    syncOpenAiCompatRuntimeMirror(oc);
  }

  private computeFingerprint(baseUrl: string, apiKey: string): string {
    const hash = crypto.createHash("sha256").update(apiKey).digest("hex");
    return `${baseUrl}|${hash}`;
  }

  private loadQuotaDiskCache(): void {
    if (!this.cacheFilePath) return;
    try {
      if (!fs.existsSync(this.cacheFilePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.cacheFilePath, "utf8")) as QuotaDiskCacheFile;
      if (!raw || raw.version !== 1 || !raw.profiles || typeof raw.profiles !== "object") return;
      for (const [pid, entry] of Object.entries(raw.profiles)) {
        if (!SAFE_OPENAI_COMPAT_PROFILE_ID_RE.test(pid) || !entry?.fingerprint || !entry?.quota) {
          continue;
        }
        const prof = this.findProfile(pid);
        if (!prof) continue;
        try {
          const creds = this.resolveEffectiveCredentials(pid);
          if (!creds.configured) continue;
          const expectedFp = this.computeFingerprint(creds.baseUrl, creds.apiKey);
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

  listProfileIds(): string[] {
    return this.getStoredProfiles().map((p) => p.id);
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
    const oc = this.ensureStateContainer();
    const profiles = this.getStoredProfiles();
    const defId = oc.defaultProfileId;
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

  getModels(profileId?: string): OpenAiCompatModelOption[] {
    const prof = this.resolveTargetProfile(profileId);
    if (prof && Array.isArray(prof.models) && prof.models.length > 0) {
      return prof.models;
    }
    if (prof) {
      const adapter = resolveOpenAiCompatGatewayAdapter(prof.baseUrl, prof.providerId);
      const starter = adapter.getStarterModels?.();
      if (starter && starter.length > 0) return starter;
    }
    const oc = this.ensureStateContainer();
    return oc.models.length > 0 ? oc.models : getDefaultAlibabaCompatModels();
  }

  getDefaultModel(profileId?: string): string {
    const prof = this.resolveTargetProfile(profileId);
    const models = this.getModels(prof?.id);
    if (prof?.enabledModels) {
      return prof.enabledModels.find(id => models.some(m => m.id === id)) ?? "";
    }
    const oc = this.ensureStateContainer();
    const candidate = prof?.defaultModel?.trim() || oc.defaultModel.trim();
    if (candidate && models.some((m) => m.id === candidate)) {
      return candidate;
    }
    return models[0]?.id || candidate || "qwen4-max-preview";
  }

  getTurnCredentials(profileId?: string): {
    profileId: string;
    providerId: OpenAiCompatProviderId;
    baseUrl: string;
    apiKey: string;
    configDir: string;
    extraHeaders: Record<string, string>;
    webSearch: boolean;
    models: OpenAiCompatModelOption[];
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
        apiKey: creds.apiKey,
        configDir: creds.configDir,
        extraHeaders: creds.extraHeaders,
        webSearch: creds.webSearch,
        models: this.getModels(creds.profileId),
      };
    } catch {
      return null;
    }
  }

  getProfiles(): OpenAiCompatProfileSummary[] {
    const profiles = this.getStoredProfiles();
    const defId = this.getDefaultProfileId();
    return profiles.map((p) => {
      const creds = this.resolveEffectiveCredentials(p.id);
      const cached = this.cachedQuotas.get(p.id);
      const currentFp = creds.configured
        ? this.computeFingerprint(creds.baseUrl, creds.apiKey)
        : null;
      const quota =
        currentFp && cached && cached.fingerprint === currentFp ? cached.quota : undefined;
      const models =
        Array.isArray(p.models) && p.models.length > 0
          ? p.models.map((m) => ({ ...m }))
          : (creds.adapter.getStarterModels?.() ?? []);
      const defaultModel = p.enabledModels
        ? p.enabledModels.find(id => models.some(m => m.id === id)) ?? ""
        : p.defaultModel && (models.length === 0 || models.some((m) => m.id === p.defaultModel))
          ? p.defaultModel
          : (models[0]?.id ?? "qwen4-max-preview");

      return {
        id: p.id,
        label: p.label,
        providerId: creds.providerId,
        providerLabel: creds.adapter.label,
        baseUrl: creds.baseUrl,
        baseUrlSource: creds.baseUrlSource,
        apiKeyConfigured: Boolean(creds.apiKey),
        apiKeyMasked: creds.apiKey ? maskSecretValue(creds.apiKey) : null,
        apiKeySource: creds.apiKeySource,
        configured: creds.configured,
        isDefault: p.id === defId,
        models,
        defaultModel,
        ...(p.enabledModels !== undefined ? { enabledModels: p.enabledModels } : {}),
        ...(quota ? { quota, fetchedAt: quota.fetchedAt } : {}),
        capabilities: { ...creds.adapter.capabilities },
        codexHome: creds.configDir,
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
      : findBinary("codex");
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

  async getStatus(opts?: { force?: boolean; profileId?: string }): Promise<OpenAiCompatStatus> {
    const force = Boolean(opts?.force);
    const bin = await this.checkBinary(force);
    const summaries = this.getProfiles();
    const defId = this.getDefaultProfileId();
    const targetId = opts?.profileId?.trim() || defId;

    const oc = this.ensureStateContainer();
    syncOpenAiCompatRuntimeMirror(oc);

    const active =
      (targetId ? summaries.find((s) => s.id === targetId) : undefined) ??
      (defId ? summaries.find((s) => s.id === defId) : undefined) ??
      summaries[0];

    const fallbackCreds = active
      ? this.resolveEffectiveCredentials(active.id)
      : this.resolveEffectiveCredentials(undefined);

    const quotasByProfile: Record<string, OpenAiCompatQuota> = {};
    for (const s of summaries) {
      if (s.quota) quotasByProfile[s.id] = s.quota;
    }

    return {
      installed: bin.installed,
      ...(bin.binaryPath ? { binaryPath: bin.binaryPath } : {}),
      ...(bin.version ? { version: bin.version } : {}),
      codexHome: active?.codexHome ?? fallbackCreds.configDir,
      configured: Boolean(active?.configured ?? false),
      providerId: active?.providerId ?? fallbackCreds.providerId,
      ...(active?.id ? { profileId: active.id } : {}),
      ...(defId ? { defaultProfileId: defId } : {}),
      ...(active?.label ? { label: active.label } : {}),
      profiles: summaries,
      presets: getOpenAiCompatProviderPresets(),
      baseUrl: active?.baseUrl ?? "",
      baseUrlSource: active?.baseUrlSource ?? "none",
      apiKeyConfigured: active?.apiKeyConfigured ?? false,
      apiKeyMasked: active?.apiKeyMasked ?? null,
      apiKeySource: active?.apiKeySource ?? "none",
      defaultModel: active?.defaultModel ?? oc.defaultModel ?? "qwen4-max-preview",
      models: active?.models ?? getDefaultAlibabaCompatModels(),
      ...(active?.quota ? { quota: active.quota, fetchedAt: active.quota.fetchedAt } : {}),
      ...(Object.keys(quotasByProfile).length > 0 ? { quotasByProfile } : {}),
      capabilities: active?.capabilities ?? { ...fallbackCreds.adapter.capabilities },
      nightDiscountActive:
        (active?.providerId ?? "alibaba") === "alibaba" ? isNightDiscountActive() : false,
      ...(!bin.installed
        ? { error: "Binary `codex` chưa được cài đặt trên Hub host." }
        : {}),
    };
  }

  async createProfile(input: CreateOpenAiCompatProfileBody): Promise<OpenAiCompatStatus> {
    return this.runSerializedMutation(async () => {
      const profiles = this.getStoredProfiles();
      const validated = validateOpenAiCompatGatewayUrl(input.baseUrl);
      if (!validated.baseUrl) {
        throw new OpenAiCompatServiceError("Thiếu Base URL.", 400);
      }
      const key = input.apiKey.trim();
      if (!key) {
        throw new OpenAiCompatServiceError("Thiếu API Key.", 400);
      }

      const preAdapter = resolveOpenAiCompatGatewayAdapter(validated.baseUrl, input.providerId);
      const baseUrl = preAdapter.normalizeBaseUrl?.(validated.baseUrl) ?? validated.baseUrl;
      const adapter = resolveOpenAiCompatGatewayAdapter(baseUrl, input.providerId);

      let profileId: string;
      if (input.id?.trim()) {
        profileId = assertValidProfileId(input.id);
        if (profileId === "default") {
          throw new OpenAiCompatServiceError(
            "ID 'default' được dành riêng cho hồ sơ mặc định.",
            400,
          );
        }
        if (profiles.some((p) => p.id === profileId)) {
          throw new OpenAiCompatServiceError(`Profile ID "${profileId}" đã tồn tại.`, 409);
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

      // Create & verify isolated CODEX_HOME fail-closed before saving
      this.resolveProfileConfigDir(profileId, { create: true });

      const starterModels = adapter.getStarterModels?.();
      const effectiveModels =
        input.models && input.models.length > 0
          ? normalizeOpenAiCompatModelList(input.models, { providerId: adapter.id })
          : starterModels && starterModels.length > 0
            ? starterModels.map((m) => ({ ...m }))
            : [];

      let defaultModel =
        input.defaultModel?.trim() ||
        effectiveModels[0]?.id ||
        (adapter.id === "alibaba" ? "qwen4-max-preview" : "gpt-5.4");
      if (effectiveModels.length > 0 && !effectiveModels.some((m) => m.id === defaultModel)) {
        defaultModel = effectiveModels[0]!.id;
      }

      const now = Date.now();
      const created: StoredOpenAiCompatProfile = {
        id: profileId,
        label: input.label.trim().slice(0, 80) || adapter.label,
        providerId: adapter.id,
        baseUrl,
        apiKey: key,
        defaultModel,
        models: effectiveModels,
        ...(input.enabledModels !== undefined ? { enabledModels: input.enabledModels } : {}),
        createdAt: now,
        updatedAt: now,
      };

      const oc = this.ensureStateContainer();
      if (input.defaultModel && created.enabledModels == null) {
        created.models?.sort((a, b) => Number(b.id === defaultModel) - Number(a.id === defaultModel));
      }
      profiles.push(created);
      const wantsDefault = Boolean(input.makeDefault ?? input.setAsDefault);
      if (wantsDefault || !oc.defaultProfileId || profiles.length === 1) {
        oc.defaultProfileId = profileId;
      }
      this.bumpProfileRevision(profileId);
      this.persistProfilesToDisk();

      const createdOrigin = tryGetOpenAiCompatUrlOrigin(baseUrl);
      this.loggerBus?.info(
        "agent",
        "openai_compat.profile_created",
        `Created OpenAI Compat profile ${profileId} (${adapter.id}, baseUrl=${createdOrigin ?? "(none)"})`,
        {
          adapterId: "codex",
          data: {
            profileId,
            providerId: adapter.id,
            label: created.label,
            baseUrl: createdOrigin,
            defaultModel: created.defaultModel,
            modelsCount: effectiveModels.length,
            isDefault: oc.defaultProfileId === profileId,
          },
        },
      );
      return this.getStatus({ profileId });
    });
  }

  async updateProfile(
    profileId: string,
    patch: UpdateOpenAiCompatProfileBody,
  ): Promise<OpenAiCompatStatus> {
    return this.runSerializedMutation(async () => {
      const profiles = this.getStoredProfiles();
      const id = assertValidProfileId(profileId);
      const existing = profiles.find((p) => p.id === id);
      if (!existing) {
        throw new OpenAiCompatServiceError(`Không tìm thấy OpenAI Compat profile "${id}".`, 404);
      }

      const prevCreds = this.resolveEffectiveCredentials(id);
      const prevFp = prevCreds.configured
        ? this.computeFingerprint(prevCreds.baseUrl, prevCreds.apiKey)
        : null;

      if (patch.baseUrl !== undefined) {
        const validatedPatchBase = validateOpenAiCompatGatewayUrl(patch.baseUrl);
        if (!validatedPatchBase.baseUrl) {
          throw new OpenAiCompatServiceError("Base URL không được để trống.", 400);
        }
      }

      const patchOrigin =
        patch.baseUrl !== undefined ? tryGetOpenAiCompatUrlOrigin(patch.baseUrl) : null;
      const baseOriginChanged = Boolean(
        patch.baseUrl !== undefined &&
          prevCreds.origin &&
          patchOrigin &&
          patchOrigin !== prevCreds.origin,
      );

      const nextCreds = this.resolveEffectiveCredentials(id, {
        providerId: patch.providerId ?? (baseOriginChanged ? undefined : existing.providerId),
        baseUrl: patch.baseUrl,
        apiKey: patch.apiKey,
        clearApiKey: patch.clearApiKey,
      });

      const originSetOverEmpty = Boolean(
        patch.baseUrl !== undefined && !prevCreds.origin && nextCreds.origin,
      );
      const originChanged = Boolean(
        patch.baseUrl !== undefined &&
          prevCreds.origin &&
          nextCreds.origin &&
          prevCreds.origin !== nextCreds.origin,
      );
      const keyChanged = Boolean(
        patch.clearApiKey || (patch.apiKey !== undefined && patch.apiKey.trim().length > 0),
      );

      if (
        (originChanged || originSetOverEmpty || keyChanged || patch.baseUrl !== undefined) &&
        this.hasActiveTurnForProfile?.(id)
      ) {
        throw new OpenAiCompatServiceError(
          `Không thể sửa cấu hình kết nối của profile "${existing.label}" khi đang có turn OpenAI Compat chạy.`,
          409,
        );
      }

      if (patch.label !== undefined) {
        const trimmed = patch.label.trim().slice(0, 80);
        if (!trimmed) {
          throw new OpenAiCompatServiceError("Tên profile không được rỗng.", 400);
        }
        existing.label = trimmed;
      } else if (
        originChanged &&
        existing.label === prevCreds.adapter.label &&
        nextCreds.adapter.id !== "custom"
      ) {
        existing.label = nextCreds.adapter.label;
      }

      if (patch.baseUrl !== undefined) {
        existing.baseUrl = nextCreds.baseUrl;
      }
      if (patch.clearApiKey) {
        existing.apiKey = "";
      } else if (patch.apiKey !== undefined && patch.apiKey.trim().length > 0) {
        existing.apiKey = patch.apiKey.trim();
      }
      existing.providerId = nextCreds.providerId;
      existing.updatedAt = Date.now();

      const existingByLowerId = new Map<string, OpenAiCompatModelOption>();
      for (const m of existing.models ?? []) {
        existingByLowerId.set(m.id.toLowerCase(), m);
      }
      const providerChanged = originChanged || prevCreds.providerId !== nextCreds.providerId;

      if (patch.models !== undefined) {
        existing.models = normalizeOpenAiCompatModelList(patch.models, {
          providerId: nextCreds.providerId,
          existingByLowerId,
          originChanged: providerChanged,
        });
      } else if (!Array.isArray(existing.models) || existing.models.length === 0) {
        const starter = nextCreds.adapter.getStarterModels?.();
        if (starter && starter.length > 0) {
          existing.models = starter.map((m) => ({ ...m }));
        }
      } else if (providerChanged) {
        const sanitizedPricing = existing.models.map((m) => {
          if (!originChanged || !m.pricing || m.pricing.source === "manual") return m;
          const implied =
            m.pricing.providerId ??
            (m.pricing.source === "gamikey-web"
              ? "gamikey"
              : m.pricing.source === "stali-web"
                ? "stali"
                : undefined);
          if (!implied || implied !== nextCreds.adapter.id) {
            const copy = { ...m };
            delete copy.pricing;
            return copy;
          }
          return m;
        });
        const strippedForRecompute = sanitizedPricing.map(
          ({
            supportsReasoningEffort: _sre,
            thinkingLevels: _tl,
            defaultThinkingLevel: _dtl,
            effortOverride: _eo,
            providerRouting: _pr,
            ...rest
          }) => rest,
        );
        existing.models = normalizeOpenAiCompatModelList(strippedForRecompute, {
          providerId: nextCreds.providerId,
          originChanged: true,
        });
      }

      const models = existing.models ?? [];
      let nextDefault =
        patch.defaultModel?.trim() || existing.defaultModel?.trim() || models[0]?.id || "";
      if (models.length > 0 && !models.some((m) => m.id === nextDefault)) {
        nextDefault = models[0]!.id;
      }
      if (nextDefault) {
        existing.defaultModel = nextDefault;
      }

      if (patch.enabledModels !== undefined) {
        existing.enabledModels =
          patch.enabledModels === null
            ? null
            : [...new Set(patch.enabledModels.map((x) => x.trim()).filter(Boolean))];
      }

      if (patch.makeDefault) {
        this.ensureStateContainer().defaultProfileId = id;
      }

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
        ? this.computeFingerprint(nextCreds.baseUrl, nextCreds.apiKey)
        : null;
      this.bumpProfileRevision(id);
      if (prevFp !== nextFp || patch.clearApiKey || originChanged) {
        this.clearProfileQuotaCache(id);
      }
      if (originChanged) {
        this.onInvalidateProfileSessions?.(id);
      }

      this.persistProfilesToDisk();

      const nextOrigin = tryGetOpenAiCompatUrlOrigin(nextCreds.baseUrl);
      this.loggerBus?.info(
        "agent",
        "openai_compat.profile_updated",
        `Updated OpenAI Compat profile ${id} (provider=${nextCreds.providerId}, baseUrl=${nextOrigin ?? "(none)"}, models=${models.length}, defaultModel=${existing.defaultModel})`,
        {
          adapterId: "codex",
          data: {
            profileId: id,
            providerId: nextCreds.providerId,
            label: existing.label,
            baseUrl: nextOrigin,
            modelsCount: models.length,
            defaultModel: existing.defaultModel,
            baseUrlChanged: prevCreds.baseUrl !== nextCreds.baseUrl,
            originChanged,
            credentialsChanged: prevFp !== nextFp,
            apiKeyCleared: Boolean(patch.clearApiKey),
          },
        },
      );
      return this.getStatus({ profileId: id });
    });
  }

  async deleteProfile(profileId: string): Promise<OpenAiCompatStatus> {
    return this.runSerializedMutation(async () => {
      const id = assertValidProfileId(profileId);
      const profiles = this.getStoredProfiles();
      const idx = profiles.findIndex((p) => p.id === id);
      if (idx === -1) {
        throw new OpenAiCompatServiceError(`Không tìm thấy OpenAI Compat profile "${id}".`, 404);
      }
      if (this.hasActiveTurnForProfile?.(id)) {
        throw new OpenAiCompatServiceError(
          `Không thể xóa profile "${profiles[idx]!.label}" khi đang có turn hoặc auto-title đang chạy.`,
          409,
        );
      }

      const removed = profiles[idx]!;
      const wasDefault = this.ensureStateContainer().defaultProfileId === id;
      profiles.splice(idx, 1);
      this.bumpProfileRevision(id);
      this.clearProfileQuotaCache(id);
      this.onInvalidateProfileSessions?.(id);

      const oc = this.ensureStateContainer();
      if (oc.defaultProfileId === id) {
        const nextConfigured = profiles.find((p) => {
          try {
            return this.resolveEffectiveCredentials(p.id).configured;
          } catch {
            return false;
          }
        });
        oc.defaultProfileId = nextConfigured?.id ?? profiles[0]?.id;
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

      this.loggerBus?.info(
        "agent",
        "openai_compat.profile_deleted",
        `Deleted OpenAI Compat profile ${id}`,
        {
          adapterId: "codex",
          data: {
            profileId: id,
            providerId: removed.providerId,
            label: removed.label,
            baseUrl: tryGetOpenAiCompatUrlOrigin(removed.baseUrl),
            wasDefault,
            nextDefaultProfileId: oc.defaultProfileId ?? null,
          },
        },
      );
      return this.getStatus();
    });
  }

  async setDefaultProfile(profileId: string): Promise<OpenAiCompatStatus> {
    return this.runSerializedMutation(async () => {
      const id = assertValidProfileId(profileId);
      const profiles = this.getStoredProfiles();
      const target = profiles.find((p) => p.id === id);
      if (!target) {
        throw new OpenAiCompatServiceError(`Không tìm thấy OpenAI Compat profile "${id}".`, 404);
      }
      this.ensureStateContainer().defaultProfileId = id;
      this.persistProfilesToDisk();
      this.loggerBus?.info(
        "agent",
        "openai_compat.default_profile_changed",
        `Set default OpenAI Compat profile to ${id}`,
        {
          adapterId: "codex",
          data: {
            profileId: id,
            providerId: target.providerId,
            label: target.label,
            baseUrl: tryGetOpenAiCompatUrlOrigin(target.baseUrl),
          },
        },
      );
      return this.getStatus({ profileId: id });
    });
  }

  private resolveDraftCredentials(opts?: {
    profileId?: string;
    providerId?: OpenAiCompatProviderId;
    baseUrl?: string;
    apiKey?: string;
  }): ResolvedOpenAiCompatCredentials {
    const resolved = this.resolveEffectiveCredentials(opts?.profileId, {
      providerId: opts?.providerId,
      baseUrl: opts?.baseUrl,
      apiKey: opts?.apiKey,
    });
    if (!resolved.baseUrl) {
      throw new OpenAiCompatServiceError(
        "Thiếu Base URL (vd: https://openrouter.ai/api/v1).",
        400,
      );
    }
    if (!resolved.apiKey) {
      throw new OpenAiCompatServiceError("Thiếu API Key để xác thực với endpoint.", 400);
    }
    return resolved;
  }

  async testConnection(opts?: {
    profileId?: string;
    providerId?: OpenAiCompatProviderId;
    baseUrl?: string;
    apiKey?: string;
  }): Promise<OpenAiCompatTestResult> {
    const startedAt = Date.now();
    let creds: ResolvedOpenAiCompatCredentials;
    try {
      creds = this.resolveDraftCredentials(opts);
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - startedAt,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    return creds.adapter.testConnection({
      profileId: creds.profileId,
      baseUrl: creds.baseUrl,
      apiKey: creds.apiKey,
      extraHeaders: creds.extraHeaders,
      fetchImpl: this.fetchImpl,
    });
  }

  async fetchModels(opts?: {
    profileId?: string;
    providerId?: OpenAiCompatProviderId;
    baseUrl?: string;
    apiKey?: string;
  }): Promise<OpenAiCompatFetchModelsResult> {
    const startedAt = Date.now();
    let creds: ResolvedOpenAiCompatCredentials;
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

    return creds.adapter.fetchModels({
      profileId: creds.profileId,
      baseUrl: creds.baseUrl,
      apiKey: creds.apiKey,
      extraHeaders: creds.extraHeaders,
      fetchImpl: this.fetchImpl,
    });
  }

  async syncProfileModels(profileId: string): Promise<OpenAiCompatSyncModelsResult> {
    const id = assertValidProfileId(profileId);
    if (!this.findProfile(id)) {
      throw new OpenAiCompatServiceError(`Không tìm thấy OpenAI Compat profile "${id}".`, 404);
    }

    const startRevision = this.getProfileRevision(id);
    const creds = this.resolveEffectiveCredentials(id);
    if (!creds.configured) {
      throw new OpenAiCompatServiceError(
        `Profile "${creds.profileLabel}" chưa cấu hình Base URL hoặc API Key.`,
        400,
      );
    }
    if (!creds.adapter.capabilities.modelsApi) {
      throw new OpenAiCompatServiceError(
        `Provider "${creds.adapter.label}" không hỗ trợ đồng bộ danh sách model từ API.`,
        400,
      );
    }

    const fetchResult = await this.fetchModels({ profileId: id });
    if (!fetchResult.ok) {
      throw new OpenAiCompatServiceError(
        fetchResult.error || "Không lấy được danh sách model từ API.",
        400,
      );
    }

    const stats = await this.runSerializedMutation(async () => {
      const profile = this.findProfile(id);
      if (!profile) {
        throw new OpenAiCompatServiceError(`Không tìm thấy OpenAI Compat profile "${id}".`, 404);
      }
      if (this.getProfileRevision(id) !== startRevision) {
        throw new OpenAiCompatServiceError(
          "Profile đã thay đổi trong lúc đồng bộ model — vui lòng thử lại.",
          409,
        );
      }

      const existingModels = Array.isArray(profile.models) ? profile.models : [];
      const prevByLowerId = new Map<string, OpenAiCompatModelOption>();
      for (const existing of existingModels) {
        prevByLowerId.set(existing.id.toLowerCase(), existing);
      }
      const fetchedLowerIds = new Set(fetchResult.models.map((m) => m.id.toLowerCase()));

      let addedCount = 0;
      let updatedCount = 0;
      const nextModels: OpenAiCompatModelOption[] = fetchResult.models.map((fetched) => {
        const existing = prevByLowerId.get(fetched.id.toLowerCase());
        if (!existing) {
          addedCount += 1;
          return { ...fetched };
        }
        const merged = mergeSyncedModelEffort({
          engine: "codex",
          providerId: creds.providerId,
          existing,
          fetched,
          preserveLegacyDisable: true,
        });
        const next: OpenAiCompatModelOption = {
          ...fetched,
          supportsReasoningEffort: merged.supported,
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

      // Preserve user enabledModels selection intersected with the synced catalog when non-empty.
      if (Array.isArray(profile.enabledModels)) {
        const validIds = new Set(nextModels.map((m) => m.id));
        const filteredEnabled = profile.enabledModels.filter((eid) => validIds.has(eid));
        if (filteredEnabled.length > 0) {
          profile.enabledModels = filteredEnabled;
        }
      }

      const prevDefault = profile.defaultModel?.trim();
      const nextDefaultModel =
        prevDefault && nextModels.some((m) => m.id === prevDefault)
          ? prevDefault
          : (nextModels[0]?.id ?? prevDefault ?? "qwen4-max-preview");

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
        "openai_compat.models_synced",
        `Synced ${nextModels.length} OpenAI Compat models for ${id} (+${addedCount}/~${updatedCount}/-${removedCount})`,
        {
          adapterId: "codex",
          data: {
            profileId: id,
            providerId: profile.providerId,
            baseUrl: tryGetOpenAiCompatUrlOrigin(profile.baseUrl),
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
        totalCount: nextModels.length,
        addedCount,
        updatedCount,
        removedCount,
      };
    });

    const status = await this.getStatus({ profileId: id });
    return {
      ok: true,
      status,
      profileId: id,
      fetchedCount: stats.fetchedCount,
      totalCount: stats.totalCount,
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
      latencyMs: fetchResult.latencyMs,
      ...(fetchResult.httpStatus !== undefined ? { httpStatus: fetchResult.httpStatus } : {}),
    };
  }

  async getQuota(opts?: { force?: boolean; profileId?: string }): Promise<OpenAiCompatQuota> {
    const targetId = opts?.profileId?.trim() || this.getDefaultProfileId();
    if (!targetId || !this.findProfile(targetId)) {
      if (opts?.profileId) {
        return {
          profileId: opts.profileId,
          available: false,
          fetchedAt: Date.now(),
          error: `Không tìm thấy OpenAI Compat profile "${opts.profileId}".`,
        };
      }
      return {
        available: false,
        fetchedAt: Date.now(),
        error: "Chưa cấu hình Base URL hoặc API Key.",
      };
    }

    let creds: ResolvedOpenAiCompatCredentials;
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
        error: "Chưa cấu hình Base URL hoặc API Key.",
      };
    }

    const fp = this.computeFingerprint(creds.baseUrl, creds.apiKey);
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

    const cacheIfCurrent = (rawQuota: OpenAiCompatQuota): OpenAiCompatQuota => {
      const quota: OpenAiCompatQuota = { ...rawQuota, profileId: targetId };
      if (!this.findProfile(targetId) || this.getProfileRevision(targetId) !== startRevision) {
        return quota;
      }
      try {
        const nowCreds = this.resolveEffectiveCredentials(targetId);
        const nowFp = nowCreds.configured
          ? this.computeFingerprint(nowCreds.baseUrl, nowCreds.apiKey)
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

    const promise = (async (): Promise<OpenAiCompatQuota> => {
      if (!creds.adapter.capabilities.balanceQuota || !creds.adapter.fetchBalance) {
        return cacheIfCurrent({
          available: false,
          unsupported: true,
          fetchedAt: Date.now(),
        });
      }

      try {
        const resQuota = await creds.adapter.fetchBalance({
          profileId: targetId,
          baseUrl: creds.baseUrl,
          apiKey: creds.apiKey,
          extraHeaders: creds.extraHeaders,
          fetchImpl: this.fetchImpl,
          onRateLimit: (retryMs) => {
            this.rateLimitedUntilByProfile.set(targetId, Date.now() + retryMs);
          },
        });
        const stamped: OpenAiCompatQuota = { ...resQuota, profileId: targetId };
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

  async getAllQuotas(opts?: { force?: boolean } | boolean): Promise<Record<string, OpenAiCompatQuota>> {
    const force = typeof opts === "boolean" ? opts : Boolean(opts?.force);
    const profiles = this.getStoredProfiles();
    const out: Record<string, OpenAiCompatQuota> = {};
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

  pickTitleModel(profileId: string | undefined, sessionModel: string): string {
    const resolvedId = this.resolveProfileId(profileId);
    const models = this.getModels(resolvedId);
    const fallback = this.getDefaultModel(resolvedId);
    if (resolvedId) {
      try {
        const creds = this.resolveEffectiveCredentials(resolvedId);
        if (creds.adapter.pickTitleModel) {
          return creds.adapter.pickTitleModel(models, sessionModel, fallback);
        }
      } catch {
        // fall back cleanly
      }
    }
    return pickDefaultOpenAiCompatTitleModel(models, sessionModel, fallback);
  }

  async generateSessionTitle(params: {
    prompt: string;
    attachedContext?: AttachedContext[];
    sessionModel: string;
    profileId?: string;
  }): Promise<{ title: string; model: string }> {
    const resolvedId = this.resolveProfileId(params.profileId);
    if (!resolvedId) {
      throw new OpenAiCompatServiceError("OpenAI Compat is not configured.", 400);
    }
    const creds = this.resolveEffectiveCredentials(resolvedId);
    if (!creds.configured) {
      throw new OpenAiCompatServiceError("OpenAI Compat is not configured.", 400);
    }
    const model = this.pickTitleModel(resolvedId, params.sessionModel);
    const modelMeta = this.getModels(resolvedId).find((m) => m.id === model);
    const effortSpec = modelMeta
      ? toEffectiveEffortSpecFromModel(modelMeta, { engine: "codex", providerId: creds.providerId })
      : resolveEffortSpec({
          modelId: model,
          engine: "codex",
          providerId: creds.providerId,
        });
    const title = await requestSessionTitle({
      baseUrl: creds.baseUrl,
      apiKey: creds.apiKey,
      extraHeaders: creds.extraHeaders,
      model,
      effortSpec,
      prompt: params.prompt,
      attachedContext: params.attachedContext,
    });
    return { title, model };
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
          if (creds.apiKey) authToken = creds.apiKey;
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
