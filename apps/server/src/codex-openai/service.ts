import fs from "node:fs";
import path from "node:path";
import {
  assertEgressProxyReady,
  buildCodexOpenAiEnv,
  buildEgressProxyEnv,
  CodexAppServerClient,
  ensureCodexOpenAiHomeConfig,
  findBinary,
  getBinaryVersion,
  getCodexOpenAiHome,
  mergeCodexLiveRateLimitSnapshot,
  normalizeCodexModelList,
  normalizeCodexRateLimits,
  type CodexAppServerSpawner,
} from "@studio/adapters";
import {
  CodexOpenAiAccountSchema,
  CodexOpenAiModelOptionSchema,
  CodexOpenAiQuotaSchema,
  type CodexOpenAiAccount,
  type CodexOpenAiLoginState,
  type CodexOpenAiModelOption,
  type CodexOpenAiQuota,
  type CodexOpenAiStatus,
} from "@studio/protocol";
import { z } from "zod";
import type { LoggerBus } from "../logging/bus.js";

const STATUS_CACHE_TTL_MS = 5 * 60_000;
const QUOTA_CACHE_TTL_MS = 2 * 60_000;
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const MAX_MODEL_PAGES = 5;

const DiskCacheSchema = z.object({
  account: CodexOpenAiAccountSchema.nullable().optional(),
  models: z.array(CodexOpenAiModelOptionSchema).default([]),
  defaultModel: z.string().optional(),
  quota: CodexOpenAiQuotaSchema.nullable().optional(),
  fetchedAt: z.number().optional(),
});
type CodexOpenAiDiskCache = z.infer<typeof DiskCacheSchema>;

export interface CodexOpenAiServiceOptions {
  cacheFilePath?: string;
  loggerBus?: LoggerBus;
  spawner?: CodexAppServerSpawner;
  codexHome?: string;
  binaryPathOverride?: string;
  getEgressProxy?: () => { url: string; required: boolean };
}

function normalizeAccount(raw: unknown): CodexOpenAiAccount | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const typeRaw = typeof obj.type === "string" ? obj.type.trim() : "";
  if (typeRaw === "chatgpt") {
    return {
      type: "chatgpt",
      email: typeof obj.email === "string" ? obj.email : null,
      planType: typeof obj.planType === "string" ? obj.planType : null,
      workspaceName: typeof obj.workspaceName === "string" ? obj.workspaceName : null,
    };
  }
  if (typeRaw === "apiKey") {
    return { type: "apiKey" };
  }
  if (typeRaw) {
    return { type: "other" };
  }
  return null;
}

export class CodexOpenAiService {
  private readonly cacheFilePath?: string;
  private readonly loggerBus?: LoggerBus;
  private readonly spawner?: CodexAppServerSpawner;
  private readonly explicitCodexHome?: string;
  private readonly binaryPathOverride?: string;
  private readonly getEgressProxy?: () => { url: string; required: boolean };

  private probeCache: { expiresAt: number; status: CodexOpenAiStatus } | null = null;
  private probeInFlight: Promise<CodexOpenAiStatus> | null = null;
  private quotaCache: { expiresAt: number; quota: CodexOpenAiQuota } | null = null;
  private quotaInFlight: Promise<CodexOpenAiQuota> | null = null;
  private diskCache: CodexOpenAiDiskCache | null = null;
  private stateEpoch = 0;
  private probeSeq = 0;
  private quotaSeq = 0;

  private loginState: CodexOpenAiLoginState = { status: "idle" };
  private activeLoginClient: CodexAppServerClient | null = null;
  private activeLoginId: string | null = null;
  private activeLoginTimer: NodeJS.Timeout | null = null;

  constructor(opts: CodexOpenAiServiceOptions = {}) {
    this.cacheFilePath = opts.cacheFilePath;
    this.loggerBus = opts.loggerBus;
    this.spawner = opts.spawner;
    this.explicitCodexHome = opts.codexHome;
    this.binaryPathOverride = opts.binaryPathOverride;
    this.getEgressProxy = opts.getEgressProxy;
    this.loadDiskCache();
  }

  private resolveBinary(): string | undefined {
    if (this.binaryPathOverride?.trim()) return this.binaryPathOverride.trim();
    const found = findBinary("codex");
    if (found) return found;
    return this.spawner ? "codex" : undefined;
  }

  private loadDiskCache(): void {
    if (!this.cacheFilePath) return;
    try {
      if (!fs.existsSync(this.cacheFilePath)) return;
      const raw = fs.readFileSync(this.cacheFilePath, "utf8");
      const parsed = DiskCacheSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        this.diskCache = parsed.data;
        if (parsed.data.quota) {
          this.quotaCache = {
            expiresAt: (parsed.data.quota.fetchedAt ?? 0) + QUOTA_CACHE_TTL_MS,
            quota: parsed.data.quota,
          };
        }
      }
    } catch {
      // ignore corrupted cache file
    }
  }

  private saveDiskCache(cache: CodexOpenAiDiskCache): void {
    this.diskCache = cache;
    if (!this.cacheFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.cacheFilePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.cacheFilePath, JSON.stringify(cache, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      // ignore cache write failure
    }
  }

  private clearDiskCache(): void {
    this.diskCache = null;
    if (!this.cacheFilePath) return;
    try {
      if (fs.existsSync(this.cacheFilePath)) {
        fs.unlinkSync(this.cacheFilePath);
      }
    } catch {
      // ignore
    }
  }

  private async ensureEgressProxyReady(): Promise<Record<string, string>> {
    const cfg = this.getEgressProxy?.();
    if (!cfg) return {};
    await assertEgressProxyReady({
      proxyUrl: cfg.url,
      required: cfg.required,
    });
    return buildEgressProxyEnv(cfg.url);
  }

  private spawnShortLivedClient(
    binaryPath: string,
    codexHome: string,
    extraEnv?: Record<string, string>,
  ): CodexAppServerClient {
    return new CodexAppServerClient({
      binaryPath,
      args: ["-c", `cli_auth_credentials_store="file"`, "app-server", "--listen", "stdio://"],
      cwd: codexHome,
      env: buildCodexOpenAiEnv(codexHome, extraEnv),
      spawner: this.spawner,
    });
  }

  getCachedDefaultModel(): string | undefined {
    return this.probeCache?.status.defaultModel ?? this.diskCache?.defaultModel;
  }

  getCachedAccountType(): CodexOpenAiAccount["type"] | null {
    return this.probeCache?.status.account?.type ?? this.diskCache?.account?.type ?? null;
  }

  getModelSupportsVision(modelId: string): boolean {
    const models = this.probeCache?.status.models ?? this.diskCache?.models ?? [];
    const found = models.find((m) => m.id === modelId);
    return found?.supportsVision ?? true;
  }

  async getStatus(opts?: {
    force?: boolean;
    refreshToken?: boolean;
  }): Promise<CodexOpenAiStatus> {
    const now = Date.now();
    if (!opts?.force && this.probeCache && now < this.probeCache.expiresAt) {
      return {
        ...this.probeCache.status,
        login: { ...this.loginState },
      };
    }

    if (this.probeInFlight && !opts?.force) {
      return this.probeInFlight;
    }

    const myEpoch = this.stateEpoch;
    const mySeq = ++this.probeSeq;
    const promise = this.probeStatusInternal(Boolean(opts?.refreshToken), myEpoch, mySeq).finally(
      () => {
        if (this.probeInFlight === promise) {
          this.probeInFlight = null;
        }
      },
    );
    this.probeInFlight = promise;
    return promise;
  }

  private async probeStatusInternal(
    refreshToken: boolean,
    expectedEpoch: number,
    expectedSeq: number,
  ): Promise<CodexOpenAiStatus> {
    const isLatest = () => expectedEpoch === this.stateEpoch && expectedSeq === this.probeSeq;
    const now = Date.now();
    const codexHome = getCodexOpenAiHome(this.explicitCodexHome);
    const binaryPath = this.resolveBinary();

    if (!binaryPath) {
      const status: CodexOpenAiStatus = {
        installed: false,
        codexHome,
        authenticated: false,
        account: null,
        models: [],
        quota: null,
        login: { ...this.loginState },
        fetchedAt: now,
        error: "Binary `codex` not found in PATH on Hub server.",
      };
      if (isLatest()) {
        this.probeCache = { expiresAt: now + 30_000, status };
      }
      return status;
    }

    const version =
      this.spawner && !this.binaryPathOverride
        ? undefined
        : await getBinaryVersion(binaryPath);

    ensureCodexOpenAiHomeConfig(this.explicitCodexHome);
    let client: CodexAppServerClient | null = null;

    try {
      const proxyEnv = await this.ensureEgressProxyReady();
      client = this.spawnShortLivedClient(binaryPath, codexHome, proxyEnv);
      await client.initialize();

      const accountRes = await client.request<Record<string, unknown>>("account/read", {
        refreshToken,
      });
      const account = normalizeAccount(accountRes?.account);
      const authenticated = Boolean(account);
      const requiresOpenaiAuth =
        typeof accountRes?.requiresOpenaiAuth === "boolean"
          ? accountRes.requiresOpenaiAuth
          : true;

      let models: CodexOpenAiModelOption[] = [];
      let defaultModel: string | undefined;
      let quota: CodexOpenAiQuota | null = null;

      if (authenticated) {
        const rawModels: unknown[] = [];
        let cursor: string | null = null;
        for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
          const modelRes: Record<string, unknown> = await client.request<Record<string, unknown>>(
            "model/list",
            {
              includeHidden: false,
              ...(cursor ? { cursor } : {}),
            },
          );
          if (Array.isArray(modelRes?.data)) {
            rawModels.push(...modelRes.data);
          }
          const nextCursor: string | null =
            typeof modelRes?.nextCursor === "string" && modelRes.nextCursor
              ? modelRes.nextCursor
              : null;
          if (!nextCursor) break;
          cursor = nextCursor;
        }
        models = normalizeCodexModelList(rawModels);
        defaultModel = models.find((m) => m.isDefault)?.id ?? models[0]?.id;

        try {
          const rateRes = await client.request<Record<string, unknown>>("account/rateLimits/read");
          quota = normalizeCodexRateLimits(rateRes, Date.now());
          if (isLatest()) {
            this.quotaCache = {
              expiresAt: quota.fetchedAt + QUOTA_CACHE_TTL_MS,
              quota,
            };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          quota = {
            available: false,
            buckets: [],
            fetchedAt: Date.now(),
            error: msg,
          };
        }

        if (isLatest()) {
          this.saveDiskCache({
            account,
            models,
            defaultModel,
            quota,
            fetchedAt: now,
          });
        }
      } else if (isLatest()) {
        this.quotaCache = null;
        this.clearDiskCache();
      }

      const status: CodexOpenAiStatus = {
        installed: true,
        binaryPath,
        ...(version ? { version } : {}),
        codexHome,
        authenticated,
        account,
        requiresOpenaiAuth,
        models,
        ...(defaultModel ? { defaultModel } : {}),
        quota,
        login: { ...this.loginState },
        fetchedAt: now,
      };
      if (isLatest()) {
        this.probeCache = {
          expiresAt: now + (authenticated ? STATUS_CACHE_TTL_MS : 30_000),
          status,
        };
      }
      return status;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.loggerBus?.warn("agent", "codex_openai.status_failed", `Failed to probe Codex App Server: ${msg}`);
      const status: CodexOpenAiStatus = {
        installed: true,
        binaryPath,
        ...(version ? { version } : {}),
        codexHome,
        authenticated: false,
        account: null,
        models: [],
        quota: null,
        login: { ...this.loginState },
        fetchedAt: now,
        error: msg,
      };
      if (isLatest()) {
        this.probeCache = { expiresAt: now + 15_000, status };
      }
      return status;
    } finally {
      client?.close();
    }
  }

  async getQuota(opts?: { force?: boolean }): Promise<CodexOpenAiQuota> {
    const now = Date.now();
    if (!opts?.force && this.quotaCache && now < this.quotaCache.expiresAt) {
      return this.quotaCache.quota;
    }
    if (this.quotaInFlight && !opts?.force) {
      return this.quotaInFlight;
    }

    const myEpoch = this.stateEpoch;
    const myQuotaSeq = ++this.quotaSeq;
    const promise = this.fetchQuotaInternal(myEpoch, myQuotaSeq).finally(() => {
      if (this.quotaInFlight === promise) {
        this.quotaInFlight = null;
      }
    });
    this.quotaInFlight = promise;
    return promise;
  }

  private async fetchQuotaInternal(
    expectedEpoch: number,
    expectedQuotaSeq: number,
  ): Promise<CodexOpenAiQuota> {
    const isLatest = () =>
      expectedEpoch === this.stateEpoch && expectedQuotaSeq === this.quotaSeq;
    const now = Date.now();
    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      return {
        available: false,
        buckets: [],
        fetchedAt: now,
        error: "Binary `codex` not found in PATH.",
      };
    }

    const codexHome = ensureCodexOpenAiHomeConfig(this.explicitCodexHome);
    let client: CodexAppServerClient | null = null;
    try {
      const proxyEnv = await this.ensureEgressProxyReady();
      client = this.spawnShortLivedClient(binaryPath, codexHome, proxyEnv);
      await client.initialize();
      const raw = await client.request<Record<string, unknown>>("account/rateLimits/read");
      const quota = normalizeCodexRateLimits(raw, Date.now());
      if (isLatest()) {
        this.quotaCache = {
          expiresAt: quota.fetchedAt + QUOTA_CACHE_TTL_MS,
          quota,
        };
        if (this.probeCache) {
          this.probeCache = {
            ...this.probeCache,
            status: { ...this.probeCache.status, quota },
          };
        }
        if (this.diskCache) {
          this.saveDiskCache({ ...this.diskCache, quota });
        }
      }
      return quota;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        available: false,
        buckets: [],
        fetchedAt: Date.now(),
        error: msg,
      };
    } finally {
      client?.close();
    }
  }

  applyLiveRateLimits(rawSnapshot: unknown): void {
    const now = Date.now();
    const prev = this.quotaCache?.quota ?? this.probeCache?.status.quota ?? this.diskCache?.quota;
    const next = mergeCodexLiveRateLimitSnapshot(prev, rawSnapshot, now);
    this.quotaCache = {
      expiresAt: now + QUOTA_CACHE_TTL_MS,
      quota: next,
    };
    if (this.probeCache) {
      this.probeCache = {
        ...this.probeCache,
        status: { ...this.probeCache.status, quota: next },
      };
    }
    if (this.diskCache) {
      this.saveDiskCache({ ...this.diskCache, quota: next });
    }
  }

  private clearActiveLoginHandle(): void {
    if (this.activeLoginTimer) {
      clearTimeout(this.activeLoginTimer);
      this.activeLoginTimer = null;
    }
    const client = this.activeLoginClient;
    this.activeLoginClient = null;
    this.activeLoginId = null;
    client?.close();
  }

  async startLogin(params: {
    mode: "chatgptDeviceCode" | "apiKey";
    apiKey?: string;
  }): Promise<{ login: CodexOpenAiLoginState; status?: CodexOpenAiStatus }> {
    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      throw new Error("Codex CLI (`codex`) is not installed on Hub server.");
    }

    if (this.activeLoginClient && this.activeLoginId) {
      await this.cancelLogin().catch(() => {});
    } else {
      this.clearActiveLoginHandle();
    }

    const codexHome = ensureCodexOpenAiHomeConfig(this.explicitCodexHome);
    const proxyEnv = await this.ensureEgressProxyReady();

    if (params.mode === "apiKey") {
      const key = params.apiKey?.trim() ?? "";
      if (!key) {
        throw new Error("API Key is required for mode 'apiKey'.");
      }
      const client = this.spawnShortLivedClient(binaryPath, codexHome, proxyEnv);
      try {
        await client.initialize();
        await client.request("account/login/start", {
          type: "apiKey",
          apiKey: key,
        });
      } finally {
        client.close();
      }
      this.stateEpoch += 1;
      this.probeCache = null;
      this.quotaCache = null;
      this.loginState = {
        status: "succeeded",
        mode: "apiKey",
        completedAt: Date.now(),
      };
      const status = await this.getStatus({ force: true });
      return { login: { ...this.loginState }, status };
    }

    // Device Code login (headless-friendly ChatGPT Plus/Pro OAuth)
    const client = this.spawnShortLivedClient(binaryPath, codexHome, proxyEnv);
    this.activeLoginClient = client;

    client.setHandlers({
      onNotification: (method, notifParams) => {
        if (this.activeLoginClient !== client) return;
        if (method !== "account/login/completed") return;
        const notifLoginId =
          typeof notifParams.loginId === "string" ? notifParams.loginId : null;
        if (
          this.activeLoginId &&
          notifLoginId &&
          notifLoginId !== this.activeLoginId
        ) {
          return;
        }
        const success = Boolean(notifParams.success);
        const errMsg =
          typeof notifParams.error === "string" && notifParams.error.trim()
            ? notifParams.error.trim()
            : undefined;
        this.loginState = {
          ...this.loginState,
          status: success ? "succeeded" : "failed",
          completedAt: Date.now(),
          ...(success ? { error: undefined } : { error: errMsg || "Login failed." }),
        };
        this.clearActiveLoginHandle();
        this.stateEpoch += 1;
        this.probeCache = null;
        this.quotaCache = null;
        if (success) {
          this.loggerBus?.info("agent", "codex_openai.login_succeeded", "ChatGPT device code login completed.");
          void this.getStatus({ force: true }).catch(() => {});
        } else {
          this.loggerBus?.warn("agent", "codex_openai.login_failed", `ChatGPT device code login failed: ${errMsg ?? "unknown"}`);
        }
      },
      onClose: ({ stderr, error }) => {
        if (this.activeLoginClient !== client) return;
        if (this.loginState.status === "pending") {
          this.loginState = {
            ...this.loginState,
            status: "failed",
            completedAt: Date.now(),
            error:
              error?.message ||
              stderr ||
              "Codex App Server closed before device code authorization finished.",
          };
        }
        this.clearActiveLoginHandle();
      },
    });

    try {
      await client.initialize();
      if (this.activeLoginClient !== client) {
        client.close();
        throw new Error("Login flow was superseded by a newer login request.");
      }
      const res = await client.request<Record<string, unknown>>("account/login/start", {
        type: "chatgptDeviceCode",
      });
      if (this.activeLoginClient !== client) {
        client.close();
        throw new Error("Login flow was superseded by a newer login request.");
      }
      const loginId = typeof res?.loginId === "string" ? res.loginId : "";
      const verificationUrl =
        (typeof res?.verificationUrl === "string" && res.verificationUrl) ||
        (typeof res?.verificationUrlComplete === "string" && res.verificationUrlComplete) ||
        "";
      const userCode = typeof res?.userCode === "string" ? res.userCode : "";

      if (!loginId || !verificationUrl || !userCode) {
        throw new Error("Codex App Server did not return verificationUrl / userCode.");
      }

      this.activeLoginId = loginId;
      this.loginState = {
        status: "pending",
        mode: "chatgptDeviceCode",
        loginId,
        verificationUrl,
        userCode,
        startedAt: Date.now(),
      };

      this.activeLoginTimer = setTimeout(() => {
        if (this.activeLoginId === loginId && this.loginState.status === "pending") {
          void this.cancelLogin().catch(() => {});
        }
      }, LOGIN_TIMEOUT_MS);
      this.activeLoginTimer.unref?.();

      return { login: { ...this.loginState } };
    } catch (err) {
      if (this.activeLoginClient !== client) {
        client.close();
        throw err;
      }
      this.clearActiveLoginHandle();
      const rawMsg = err instanceof Error ? err.message : String(err);
      const isDisabledHint = /not enabled|disabled|404|device|unsupported|-32600/i.test(rawMsg);
      const finalMsg = isDisabledHint
        ? `Không khởi tạo được Device Code login (${rawMsg}). Bật 'Device code login' trong ChatGPT Settings → Security rồi thử lại.`
        : rawMsg;
      this.loginState = {
        status: "failed",
        mode: "chatgptDeviceCode",
        completedAt: Date.now(),
        error: finalMsg,
      };
      throw new Error(finalMsg);
    }
  }

  async cancelLogin(): Promise<CodexOpenAiLoginState> {
    const client = this.activeLoginClient;
    const loginId = this.activeLoginId;
    if (client && loginId && !client.isClosed) {
      await client
        .request(
          "account/login/cancel",
          { loginId },
          { timeoutMs: 3000, retriesOnOverload: 0 },
        )
        .catch(() => {});
    }
    this.clearActiveLoginHandle();
    this.loginState = {
      ...this.loginState,
      status: "cancelled",
      completedAt: Date.now(),
    };
    return { ...this.loginState };
  }

  async logout(): Promise<CodexOpenAiStatus> {
    this.stateEpoch += 1;
    this.clearActiveLoginHandle();
    this.probeCache = null;
    this.quotaCache = null;
    this.clearDiskCache();
    this.loginState = { status: "idle" };
    const binaryPath = this.resolveBinary();
    if (binaryPath) {
      const codexHome = ensureCodexOpenAiHomeConfig(this.explicitCodexHome);
      const proxyEnv = await this.ensureEgressProxyReady();
      const client = this.spawnShortLivedClient(binaryPath, codexHome, proxyEnv);
      try {
        await client.initialize();
        await client.request("account/logout");
      } finally {
        client.close();
      }
    }
    this.stateEpoch += 1;
    this.probeCache = null;
    this.quotaCache = null;
    this.clearDiskCache();
    this.loginState = { status: "idle" };
    return this.getStatus({ force: true });
  }

  disposeAll(): void {
    this.clearActiveLoginHandle();
  }
}
