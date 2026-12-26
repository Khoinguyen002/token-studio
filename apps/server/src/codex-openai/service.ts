import fs from "node:fs";
import os from "node:os";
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
  type AttachedContext,
  type CodexOpenAiAccount,
  type CodexOpenAiAccountSummary,
  type CodexOpenAiLoginState,
  type CodexOpenAiModelOption,
  type CodexOpenAiQuota,
  type CodexOpenAiStatus,
} from "@studio/protocol";
import { z } from "zod";
import {
  AccountProfileStore,
  ensureSharedDirSymlink,
  unlinkIfSymlink,
} from "../accounts/profile-store.js";
import {
  buildCodexTitlePrompt,
  SessionTitleError,
  CODEX_TITLE_INSTRUCTION,
  validateCodexTitle,
} from "../agent/title.js";
import type { LoggerBus } from "../logging/bus.js";

const STATUS_CACHE_TTL_MS = 5 * 60_000;
const QUOTA_CACHE_TTL_MS = 2 * 60_000;
const LOGIN_TIMEOUT_MS = 15 * 60_000;
const TITLE_TIMEOUT_MS = 15_000;
const MAX_MODEL_PAGES = 5;
const LIGHTWEIGHT_MODEL_RE = /(?:^|[-_])(mini|spark|nano|lite|flash|fast)(?:$|[-_])/i;
const LIGHTEST_EFFORT_ORDER = ["none", "minimal", "low", "medium"] as const;

const DiskAccountCacheSchema = z.object({
  account: CodexOpenAiAccountSchema.nullable().optional(),
  models: z.array(CodexOpenAiModelOptionSchema).default([]),
  defaultModel: z.string().optional(),
  quota: CodexOpenAiQuotaSchema.nullable().optional(),
  fetchedAt: z.number().optional(),
});
type CodexOpenAiDiskCache = z.infer<typeof DiskAccountCacheSchema>;

const DiskMultiCacheSchema = z.object({
  version: z.literal(2),
  accounts: z.record(z.string(), DiskAccountCacheSchema).default({}),
});

export interface CodexOpenAiServiceOptions {
  cacheFilePath?: string;
  loggerBus?: LoggerBus;
  spawner?: CodexAppServerSpawner;
  codexHome?: string;
  binaryPathOverride?: string;
  getEgressProxy?: () => { url: string; required: boolean };
}

function hasCodexAuthFile(codexHome: string): boolean {
  const authPath = path.join(codexHome, "auth.json");
  try {
    return fs.existsSync(authPath) && fs.statSync(authPath).size > 2;
  } catch {
    return false;
  }
}

function ensureCodexProfileSharedLinks(profileHome: string, baseCodexHome: string): void {
  const resolvedProfile = path.resolve(profileHome);
  const resolvedBase = path.resolve(baseCodexHome);
  if (resolvedProfile === resolvedBase) return;
  ensureSharedDirSymlink(path.join(resolvedBase, "sessions"), path.join(resolvedProfile, "sessions"));
}

function cleanupCodexProfileSharedLinks(profileHome: string): void {
  unlinkIfSymlink(path.join(path.resolve(profileHome), "sessions"));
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
  private readonly baseCodexHome: string;
  private readonly profileStore: AccountProfileStore;
  private readonly binaryPathOverride?: string;
  private readonly getEgressProxy?: () => { url: string; required: boolean };

  private readonly probeCache = new Map<string, { expiresAt: number; status: CodexOpenAiStatus }>();
  private readonly probeInFlight = new Map<string, Promise<CodexOpenAiStatus>>();
  private readonly quotaCache = new Map<string, { expiresAt: number; quota: CodexOpenAiQuota }>();
  private readonly quotaInFlight = new Map<string, Promise<CodexOpenAiQuota>>();
  private readonly diskCache = new Map<string, CodexOpenAiDiskCache>();
  private readonly accountEpoch = new Map<string, number>();
  private readonly accountProbeSeq = new Map<string, number>();
  private readonly accountQuotaSeq = new Map<string, number>();

  private loginState: CodexOpenAiLoginState = { status: "idle" };
  private activeLoginClient: CodexAppServerClient | null = null;
  private activeLoginId: string | null = null;
  private activeLoginTimer: NodeJS.Timeout | null = null;
  private activeLoginAccountId: string | null = null;
  private activeLoginLabel?: string;
  private activeLoginIsNew = false;
  private readonly activeTitleClients = new Set<CodexAppServerClient>();

  constructor(opts: CodexOpenAiServiceOptions = {}) {
    this.cacheFilePath = opts.cacheFilePath;
    this.loggerBus = opts.loggerBus;
    this.spawner = opts.spawner;
    this.baseCodexHome = getCodexOpenAiHome(opts.codexHome);
    const parentDir = path.dirname(path.resolve(this.baseCodexHome));
    this.profileStore = new AccountProfileStore({
      baseHome: this.baseCodexHome,
      profilesRoot: path.join(parentDir, "codex-openai-profiles"),
      registryPath: path.join(parentDir, "codex-openai-accounts.json"),
      detectLegacyAuth: hasCodexAuthFile,
      ensureProfileLinks: ensureCodexProfileSharedLinks,
      cleanupProfileLinks: cleanupCodexProfileSharedLinks,
    });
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

  resolveAccountId(requestedId?: string | null): string {
    return this.profileStore.resolveAccountId(requestedId);
  }

  private orderModels?: (live: string[]) => { order: string[]; first?: string };

  bindAccountOrder(onChange: (head?: string) => void, orderModels: NonNullable<CodexOpenAiService["orderModels"]>) {
    this.orderModels = orderModels;
    this.profileStore.onOrderChange = onChange;
    return {
      ids: () => this.profileStore.listAccounts().map(a => a.id),
      current: () => this.profileStore.getDefaultAccountId(),
      select: (id: string) => this.profileStore.setDefaultAccount(id, false),
    };
  }

  getDefaultAccountId(): string | undefined {
    return this.profileStore.getDefaultAccountId() ?? undefined;
  }

  resolveAccountHome(requestedId?: string | null): { accountId: string; codexHome: string } {
    const accountId = this.profileStore.resolveAccountId(requestedId);
    const profileHome = this.profileStore.prepareProfileHome(accountId);
    const codexHome = ensureCodexOpenAiHomeConfig(profileHome);
    return { accountId, codexHome };
  }

  private bumpEpoch(accountId: string): number {
    const next = (this.accountEpoch.get(accountId) ?? 0) + 1;
    this.accountEpoch.set(accountId, next);
    return next;
  }

  private nextProbeSeq(accountId: string): number {
    const next = (this.accountProbeSeq.get(accountId) ?? 0) + 1;
    this.accountProbeSeq.set(accountId, next);
    return next;
  }

  private nextQuotaSeq(accountId: string): number {
    const next = (this.accountQuotaSeq.get(accountId) ?? 0) + 1;
    this.accountQuotaSeq.set(accountId, next);
    return next;
  }

  private loadDiskCache(): void {
    if (!this.cacheFilePath) return;
    try {
      if (!fs.existsSync(this.cacheFilePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.cacheFilePath, "utf8")) as unknown;
      const v2 = DiskMultiCacheSchema.safeParse(raw);
      if (v2.success) {
        for (const [id, entry] of Object.entries(v2.data.accounts)) {
          this.diskCache.set(id, entry);
          if (entry.quota) {
            this.quotaCache.set(id, {
              expiresAt: (entry.quota.fetchedAt ?? 0) + QUOTA_CACHE_TTL_MS,
              quota: { ...entry.quota, accountId: id },
            });
          }
        }
        return;
      }
      // Backward-compatible legacy single-account cache -> map to "default"
      const v1 = DiskAccountCacheSchema.safeParse(raw);
      if (v1.success) {
        this.diskCache.set("default", v1.data);
        if (v1.data.quota) {
          this.quotaCache.set("default", {
            expiresAt: (v1.data.quota.fetchedAt ?? 0) + QUOTA_CACHE_TTL_MS,
            quota: { ...v1.data.quota, accountId: "default" },
          });
        }
      }
    } catch {
      // ignore corrupted cache file
    }
  }

  private persistDiskCache(): void {
    if (!this.cacheFilePath) return;
    try {
      const accounts: Record<string, CodexOpenAiDiskCache> = {};
      for (const [id, entry] of this.diskCache) {
        accounts[id] = entry;
      }
      fs.mkdirSync(path.dirname(this.cacheFilePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.cacheFilePath}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 2, accounts }, null, 2), {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmp, this.cacheFilePath);
    } catch {
      // ignore cache write failure
    }
  }

  private saveAccountDiskCache(accountId: string, cache: CodexOpenAiDiskCache): void {
    this.diskCache.set(accountId, cache);
    this.persistDiskCache();
  }

  private clearAccountDiskCache(accountId: string): void {
    this.diskCache.delete(accountId);
    if (this.diskCache.size === 0 && this.cacheFilePath) {
      try {
        if (fs.existsSync(this.cacheFilePath)) fs.unlinkSync(this.cacheFilePath);
      } catch {
        // ignore
      }
      return;
    }
    this.persistDiskCache();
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

  getCachedDefaultModel(accountId?: string): string | undefined {
    const id = this.profileStore.resolveAccountId(accountId);
    return this.probeCache.get(id)?.status.defaultModel ?? this.diskCache.get(id)?.defaultModel;
  }

  getCachedModelsSnapshot(): {
    defaultAccountId?: string;
    accounts: CodexOpenAiAccountSummary[];
  } {
    return {
      defaultAccountId: this.profileStore.getDefaultAccountId() ?? undefined,
      accounts: this.buildAccountSummaries(),
    };
  }

  async getModelCatalog(opts?: {
    refresh?: boolean;
    accountId?: string;
  }): Promise<{
    defaultAccountId?: string;
    accounts: CodexOpenAiAccountSummary[];
  }> {
    const snap = this.getCachedModelsSnapshot();
    const explicitAccountId = opts?.accountId?.trim() || undefined;
    const needsProbe = explicitAccountId
      ? Boolean(opts?.refresh) ||
        Boolean(
          snap.accounts.find((a) => a.id === explicitAccountId && a.authenticated && a.models.length === 0),
        )
      : Boolean(opts?.refresh) ||
        snap.accounts.some((a) => a.authenticated && a.models.length === 0);
    if (needsProbe) {
      await this.getStatus({
        force: Boolean(opts?.refresh),
        accountId: explicitAccountId,
      }).catch(() => null);
    }
    return this.getCachedModelsSnapshot();
  }

  getCachedAccountType(accountId?: string): CodexOpenAiAccount["type"] | null {
    const id = this.profileStore.resolveAccountId(accountId);
    return this.probeCache.get(id)?.status.account?.type ?? this.diskCache.get(id)?.account?.type ?? null;
  }

  getModelSupportsVision(modelId: string, accountId?: string): boolean {
    const id = this.profileStore.resolveAccountId(accountId);
    const models = this.probeCache.get(id)?.status.models ?? this.diskCache.get(id)?.models ?? [];
    const found = models.find((m) => m.id === modelId);
    if (found) return found.supportsVision ?? true;
    for (const entry of this.probeCache.values()) {
      const m = entry.status.models.find((x) => x.id === modelId);
      if (m) return m.supportsVision ?? true;
    }
    return true;
  }

  private buildAccountSummaries(): CodexOpenAiAccountSummary[] {
    const records = this.profileStore.listAccounts();
    const defaultId = this.profileStore.getDefaultAccountId();
    return records.map((rec) => {
      const probe = this.probeCache.get(rec.id)?.status;
      const disk = this.diskCache.get(rec.id);
      const quota = this.quotaCache.get(rec.id)?.quota ?? probe?.quota ?? disk?.quota ?? null;
      const account =
        probe?.account ??
        disk?.account ??
        (rec.email || rec.tier
          ? {
              type: "chatgpt" as const,
              email: rec.email ?? null,
              planType: rec.tier ?? null,
            }
          : null);
      const authenticated = probe
        ? probe.authenticated
        : Boolean(disk?.account || hasCodexAuthFile(this.profileStore.getProfileHome(rec.id)));
      const models = [...(probe?.models ?? disk?.models ?? [])];
      const ordered = this.orderModels?.(models.map(m => m.id));
      if (ordered) {
        const rank = new Map(ordered.order.map((id, idx) => [id, idx]));
        models.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
      }
      return {
        id: rec.id,
        ...(rec.label ? { label: rec.label } : {}),
        authenticated,
        isDefault: rec.id === defaultId,
        account,
        models,
        defaultModel: ordered ? ordered.first : probe?.defaultModel ?? disk?.defaultModel,
        quota: quota ? { ...quota, accountId: rec.id } : null,
        ...(probe?.fetchedAt ?? disk?.fetchedAt ? { fetchedAt: probe?.fetchedAt ?? disk?.fetchedAt } : {}),
        ...(probe?.error ? { error: probe.error } : {}),
      };
    });
  }

  private attachAccountMetadata(status: CodexOpenAiStatus, accountId: string): CodexOpenAiStatus {
    const defaultAccountId = this.profileStore.getDefaultAccountId() ?? undefined;
    const accounts = this.buildAccountSummaries();
    return {
      ...status,
      accountId,
      ...(this.orderModels ? {
        defaultModel: this.orderModels(status.models.map(m => m.id)).first,
      } : {}),
      ...(defaultAccountId ? { defaultAccountId } : {}),
      accounts,
      login: { ...this.loginState },
    };
  }

  async getStatus(opts?: {
    force?: boolean;
    refreshToken?: boolean;
    accountId?: string;
  }): Promise<CodexOpenAiStatus> {
    const registered = this.profileStore.listAccounts();
    const targetId = opts?.accountId
      ? this.profileStore.resolveAccountId(opts.accountId)
      : (this.profileStore.getDefaultAccountId() ?? "default");

    if (!opts?.accountId && registered.length > 1) {
      await Promise.all(
        registered.map((rec) =>
          this.getSingleAccountStatus(rec.id, Boolean(opts?.force), Boolean(opts?.refreshToken)).catch(
            () => null,
          ),
        ),
      );
    }

    const res = await this.getSingleAccountStatus(
      targetId,
      Boolean(opts?.force),
      Boolean(opts?.refreshToken),
    );
    return this.attachAccountMetadata(res, targetId);
  }

  private async getSingleAccountStatus(
    accountId: string,
    force: boolean,
    refreshToken: boolean,
  ): Promise<CodexOpenAiStatus> {
    const now = Date.now();
    const cached = this.probeCache.get(accountId);
    if (!force && cached && now < cached.expiresAt) {
      return cached.status;
    }

    const existing = this.probeInFlight.get(accountId);
    if (existing && !force) {
      return existing;
    }

    const myEpoch = this.accountEpoch.get(accountId) ?? 0;
    const mySeq = this.nextProbeSeq(accountId);
    const promise = this.probeStatusInternal(accountId, refreshToken, myEpoch, mySeq).finally(() => {
      if (this.probeInFlight.get(accountId) === promise) {
        this.probeInFlight.delete(accountId);
      }
    });
    this.probeInFlight.set(accountId, promise);
    return promise;
  }

  private async probeStatusInternal(
    accountId: string,
    refreshToken: boolean,
    expectedEpoch: number,
    expectedSeq: number,
  ): Promise<CodexOpenAiStatus> {
    const isLatest = () =>
      expectedEpoch === (this.accountEpoch.get(accountId) ?? 0) &&
      expectedSeq === (this.accountProbeSeq.get(accountId) ?? 0);
    const now = Date.now();
    const codexHome = this.profileStore.getProfileHome(accountId);
    const binaryPath = this.resolveBinary();

    if (!binaryPath) {
      const status: CodexOpenAiStatus = {
        installed: false,
        codexHome,
        authenticated: false,
        accountId,
        account: null,
        models: [],
        quota: null,
        login: { ...this.loginState },
        fetchedAt: now,
        error: "Binary `codex` not found in PATH on Hub server.",
      };
      if (isLatest()) {
        this.probeCache.set(accountId, { expiresAt: now + 30_000, status });
      }
      return status;
    }

    const version =
      this.spawner && !this.binaryPathOverride ? undefined : await getBinaryVersion(binaryPath, this.getEgressProxy);

    const preparedHome = ensureCodexOpenAiHomeConfig(this.profileStore.prepareProfileHome(accountId));
    let client: CodexAppServerClient | null = null;

    try {
      const proxyEnv = await this.ensureEgressProxyReady();
      client = this.spawnShortLivedClient(binaryPath, preparedHome, proxyEnv);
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
          quota = { ...normalizeCodexRateLimits(rateRes, Date.now()), accountId };
          if (isLatest()) {
            this.quotaCache.set(accountId, {
              expiresAt: quota.fetchedAt + QUOTA_CACHE_TTL_MS,
              quota,
            });
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          quota = {
            accountId,
            available: false,
            buckets: [],
            fetchedAt: Date.now(),
            error: msg,
          };
        }

        if (isLatest()) {
          this.profileStore.upsertAccount(
            {
              id: accountId,
              ...(account?.email ? { email: account.email } : {}),
              ...(account?.planType ? { tier: account.planType } : {}),
            },
            { makeDefaultIfEmpty: true },
          );
          this.saveAccountDiskCache(accountId, {
            account,
            models,
            defaultModel,
            quota,
            fetchedAt: now,
          });
        }
      } else if (isLatest()) {
        this.quotaCache.delete(accountId);
        this.clearAccountDiskCache(accountId);
      }

      const status: CodexOpenAiStatus = {
        installed: true,
        binaryPath,
        ...(version ? { version } : {}),
        codexHome: preparedHome,
        authenticated,
        accountId,
        account,
        requiresOpenaiAuth,
        models,
        ...(defaultModel ? { defaultModel } : {}),
        quota,
        login: { ...this.loginState },
        fetchedAt: now,
      };
      if (isLatest()) {
        this.probeCache.set(accountId, {
          expiresAt: now + (authenticated ? STATUS_CACHE_TTL_MS : 30_000),
          status,
        });
      }
      return status;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.loggerBus?.warn(
        "agent",
        "codex_openai.status_failed",
        `Failed to probe Codex App Server (${accountId}): ${msg}`,
      );
      const status: CodexOpenAiStatus = {
        installed: true,
        binaryPath,
        ...(version ? { version } : {}),
        codexHome: preparedHome,
        authenticated: false,
        accountId,
        account: null,
        models: [],
        quota: null,
        login: { ...this.loginState },
        fetchedAt: now,
        error: msg,
      };
      if (isLatest()) {
        this.probeCache.set(accountId, { expiresAt: now + 15_000, status });
      }
      return status;
    } finally {
      client?.close();
    }
  }

  async getQuota(opts?: { force?: boolean; accountId?: string }): Promise<CodexOpenAiQuota> {
    const targetId = opts?.accountId
      ? this.profileStore.resolveAccountId(opts.accountId)
      : (this.profileStore.getDefaultAccountId() ?? "default");
    const now = Date.now();
    const cached = this.quotaCache.get(targetId);
    if (!opts?.force && cached && now < cached.expiresAt) {
      return cached.quota;
    }
    const existing = this.quotaInFlight.get(targetId);
    if (existing && !opts?.force) {
      return existing;
    }

    const myEpoch = this.accountEpoch.get(targetId) ?? 0;
    const myQuotaSeq = this.nextQuotaSeq(targetId);
    const promise = this.fetchQuotaInternal(targetId, myEpoch, myQuotaSeq).finally(() => {
      if (this.quotaInFlight.get(targetId) === promise) {
        this.quotaInFlight.delete(targetId);
      }
    });
    this.quotaInFlight.set(targetId, promise);
    return promise;
  }

  async getAllQuotas(force = false): Promise<Record<string, CodexOpenAiQuota>> {
    const accounts = this.profileStore.listAccounts();
    if (accounts.length === 0) {
      return { default: await this.getQuota({ force }) };
    }
    const entries = await Promise.all(
      accounts.map(async (rec) => [rec.id, await this.getQuota({ force, accountId: rec.id })] as const),
    );
    return Object.fromEntries(entries);
  }

  private async fetchQuotaInternal(
    accountId: string,
    expectedEpoch: number,
    expectedQuotaSeq: number,
  ): Promise<CodexOpenAiQuota> {
    const isLatest = () =>
      expectedEpoch === (this.accountEpoch.get(accountId) ?? 0) &&
      expectedQuotaSeq === (this.accountQuotaSeq.get(accountId) ?? 0);
    const now = Date.now();
    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      return {
        accountId,
        available: false,
        buckets: [],
        fetchedAt: now,
        error: "Binary `codex` not found in PATH.",
      };
    }

    const codexHome = ensureCodexOpenAiHomeConfig(this.profileStore.prepareProfileHome(accountId));
    let client: CodexAppServerClient | null = null;
    try {
      const proxyEnv = await this.ensureEgressProxyReady();
      client = this.spawnShortLivedClient(binaryPath, codexHome, proxyEnv);
      await client.initialize();
      const raw = await client.request<Record<string, unknown>>("account/rateLimits/read");
      const quota: CodexOpenAiQuota = { ...normalizeCodexRateLimits(raw, Date.now()), accountId };
      if (isLatest()) {
        this.quotaCache.set(accountId, {
          expiresAt: quota.fetchedAt + QUOTA_CACHE_TTL_MS,
          quota,
        });
        const prevProbe = this.probeCache.get(accountId);
        if (prevProbe) {
          this.probeCache.set(accountId, {
            ...prevProbe,
            status: { ...prevProbe.status, quota },
          });
        }
        const prevDisk = this.diskCache.get(accountId);
        if (prevDisk) {
          this.saveAccountDiskCache(accountId, { ...prevDisk, quota });
        }
      }
      return quota;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        accountId,
        available: false,
        buckets: [],
        fetchedAt: Date.now(),
        error: msg,
      };
    } finally {
      client?.close();
    }
  }

  applyLiveRateLimits(rawSnapshot: unknown, accountId?: string): void {
    const targetId = this.profileStore.resolveAccountId(accountId);
    const now = Date.now();
    const prev =
      this.quotaCache.get(targetId)?.quota ??
      this.probeCache.get(targetId)?.status.quota ??
      this.diskCache.get(targetId)?.quota;
    const next: CodexOpenAiQuota = {
      ...mergeCodexLiveRateLimitSnapshot(prev, rawSnapshot, now),
      accountId: targetId,
    };
    this.quotaCache.set(targetId, {
      expiresAt: now + QUOTA_CACHE_TTL_MS,
      quota: next,
    });
    const prevProbe = this.probeCache.get(targetId);
    if (prevProbe) {
      this.probeCache.set(targetId, {
        ...prevProbe,
        status: { ...prevProbe.status, quota: next },
      });
    }
    const prevDisk = this.diskCache.get(targetId);
    if (prevDisk) {
      this.saveAccountDiskCache(targetId, { ...prevDisk, quota: next });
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

  private discardPendingLoginProfile(): void {
    if (this.activeLoginIsNew && this.activeLoginAccountId) {
      this.profileStore.discardPendingProfile(this.activeLoginAccountId);
    }
    this.activeLoginAccountId = null;
    this.activeLoginLabel = undefined;
    this.activeLoginIsNew = false;
  }

  private async finalizeCompletedLogin(
    targetId: string,
    label: string | undefined,
    isNew: boolean,
  ): Promise<CodexOpenAiStatus> {
    this.profileStore.upsertAccount(
      { id: targetId, ...(label ? { label } : {}) },
      { makeDefaultIfEmpty: true },
    );
    this.bumpEpoch(targetId);
    this.probeCache.delete(targetId);
    this.quotaCache.delete(targetId);

    const fresh = await this.getStatus({ force: true, accountId: targetId });
    const email = fresh.account?.email?.trim();
    if (isNew && email) {
      const existingDup = this.profileStore.findByEmail(email);
      if (existingDup && existingDup.id !== targetId) {
        const srcAuth = path.join(this.profileStore.getProfileHome(targetId), "auth.json");
        const dstHome = ensureCodexOpenAiHomeConfig(this.profileStore.prepareProfileHome(existingDup.id));
        const dstAuth = path.join(dstHome, "auth.json");
        try {
          if (fs.existsSync(srcAuth)) {
            fs.copyFileSync(srcAuth, dstAuth);
            fs.chmodSync(dstAuth, 0o600);
          }
        } catch {
          // ignore copy failure
        }
        this.probeCache.delete(targetId);
        this.quotaCache.delete(targetId);
        this.clearAccountDiskCache(targetId);
        this.profileStore.removeAccount(targetId, { deleteProfileDir: true });
        if (label) {
          this.profileStore.renameAccount(existingDup.id, label);
        }
        this.bumpEpoch(existingDup.id);
        this.probeCache.delete(existingDup.id);
        this.quotaCache.delete(existingDup.id);
        this.loginState = { ...this.loginState, accountId: existingDup.id };
        return this.getStatus({ force: true, accountId: existingDup.id });
      }
    }
    return fresh;
  }

  async startLogin(params: {
    mode: "chatgptDeviceCode" | "apiKey";
    apiKey?: string;
    accountId?: string;
    label?: string;
    addNew?: boolean;
  }): Promise<{ login: CodexOpenAiLoginState; status?: CodexOpenAiStatus }> {
    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      throw new Error("Codex CLI (`codex`) is not installed on Hub server.");
    }

    if (this.activeLoginClient && this.activeLoginId) {
      await this.cancelLogin().catch(() => {});
    } else {
      this.clearActiveLoginHandle();
      this.discardPendingLoginProfile();
    }

    const targetAccountId = params.accountId?.trim()
      ? params.accountId.trim()
      : params.addNew
        ? this.profileStore.allocateNewAccountId()
        : (this.profileStore.getDefaultAccountId() ?? this.profileStore.allocateNewAccountId());
    const isNew = !this.profileStore.getAccount(targetAccountId);
    const label = params.label?.trim() || undefined;
    const codexHome = ensureCodexOpenAiHomeConfig(this.profileStore.prepareProfileHome(targetAccountId));
    const proxyEnv = await this.ensureEgressProxyReady();

    if (params.mode === "apiKey") {
      const key = params.apiKey?.trim() ?? "";
      if (!key) {
        if (isNew) this.profileStore.discardPendingProfile(targetAccountId);
        throw new Error("API Key is required for mode 'apiKey'.");
      }
      const client = this.spawnShortLivedClient(binaryPath, codexHome, proxyEnv);
      try {
        await client.initialize();
        await client.request("account/login/start", {
          type: "apiKey",
          apiKey: key,
        });
      } catch (err) {
        if (isNew) this.profileStore.discardPendingProfile(targetAccountId);
        throw err;
      } finally {
        client.close();
      }
      this.loginState = {
        status: "succeeded",
        accountId: targetAccountId,
        ...(label ? { label } : {}),
        mode: "apiKey",
        completedAt: Date.now(),
      };
      const status = await this.finalizeCompletedLogin(targetAccountId, label, isNew);
      return { login: { ...this.loginState }, status };
    }

    // Device Code login (headless-friendly ChatGPT Plus/Pro OAuth)
    this.activeLoginAccountId = targetAccountId;
    this.activeLoginLabel = label;
    this.activeLoginIsNew = isNew;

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
        const completedAccountId = this.activeLoginAccountId ?? targetAccountId;
        const completedLabel = this.activeLoginLabel;
        const completedIsNew = this.activeLoginIsNew;
        this.loginState = {
          ...this.loginState,
          status: success ? "succeeded" : "failed",
          accountId: completedAccountId,
          completedAt: Date.now(),
          ...(success ? { error: undefined } : { error: errMsg || "Login failed." }),
        };
        this.clearActiveLoginHandle();
        this.activeLoginAccountId = null;
        this.activeLoginLabel = undefined;
        this.activeLoginIsNew = false;

        if (success) {
          this.loggerBus?.info(
            "agent",
            "codex_openai.login_succeeded",
            `ChatGPT device code login completed (${completedAccountId}).`,
          );
          void this.finalizeCompletedLogin(completedAccountId, completedLabel, completedIsNew).catch(
            () => {},
          );
        } else {
          if (completedIsNew) {
            this.profileStore.discardPendingProfile(completedAccountId);
          }
          this.loggerBus?.warn(
            "agent",
            "codex_openai.login_failed",
            `ChatGPT device code login failed: ${errMsg ?? "unknown"}`,
          );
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
          this.discardPendingLoginProfile();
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
        accountId: targetAccountId,
        ...(label ? { label } : {}),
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
      this.discardPendingLoginProfile();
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
    this.discardPendingLoginProfile();
    this.loginState = {
      ...this.loginState,
      status: "cancelled",
      completedAt: Date.now(),
    };
    return { ...this.loginState };
  }

  async setDefaultAccount(accountId: string): Promise<CodexOpenAiStatus> {
    if (!this.profileStore.setDefaultAccount(accountId)) {
      throw new Error(`Account "${accountId}" not found.`);
    }
    return this.getStatus({ force: false, accountId });
  }

  async renameAccount(accountId: string, label: string | null): Promise<CodexOpenAiStatus> {
    const updated = this.profileStore.renameAccount(accountId, label);
    if (!updated) {
      throw new Error(`Account "${accountId}" not found.`);
    }
    return this.getStatus({ force: false, accountId });
  }

  async logout(accountId?: string): Promise<CodexOpenAiStatus> {
    this.clearActiveLoginHandle();
    this.discardPendingLoginProfile();
    this.loginState = { status: "idle" };
    const targetId = accountId?.trim()
      ? accountId.trim()
      : (this.profileStore.getDefaultAccountId() ?? "default");
    this.bumpEpoch(targetId);
    this.probeCache.delete(targetId);
    this.quotaCache.delete(targetId);
    this.clearAccountDiskCache(targetId);

    const binaryPath = this.resolveBinary();
    if (binaryPath) {
      try {
        const codexHome = ensureCodexOpenAiHomeConfig(this.profileStore.prepareProfileHome(targetId));
        const proxyEnv = await this.ensureEgressProxyReady();
        const client = this.spawnShortLivedClient(binaryPath, codexHome, proxyEnv);
        try {
          await client.initialize();
          await client.request("account/logout");
        } finally {
          client.close();
        }
      } catch {
        // still remove profile if proxy/binary unavailable
      }
    }

    this.bumpEpoch(targetId);
    this.probeCache.delete(targetId);
    this.quotaCache.delete(targetId);
    this.clearAccountDiskCache(targetId);
    this.profileStore.removeAccount(targetId, { deleteProfileDir: targetId !== "default" });
    this.loginState = { status: "idle" };
    return this.getStatus({ force: true });
  }

  private pickTitleModelAndEffort(
    accountId: string,
    fallbackModel?: string,
  ): { model: string; effort?: string; supportsVision: boolean } {
    const models =
      this.probeCache.get(accountId)?.status.models ?? this.diskCache.get(accountId)?.models ?? [];
    const lightweight = models.find((m) => !m.hidden && LIGHTWEIGHT_MODEL_RE.test(m.id));
    const trimmedFallback = fallbackModel?.trim();
    const chosenId =
      lightweight?.id ??
      (trimmedFallback || undefined) ??
      this.getCachedDefaultModel(accountId) ??
      models[0]?.id ??
      "gpt-5.4";
    const meta = models.find((m) => m.id === chosenId);

    let effort: string | undefined = "low";
    if (meta && meta.thinkingLevels.length > 0) {
      const supported = new Set(meta.thinkingLevels.map((lvl) => lvl.value));
      const lightest = LIGHTEST_EFFORT_ORDER.find((candidate) => supported.has(candidate));
      effort = lightest ?? meta.defaultThinkingLevel ?? meta.thinkingLevels[0]?.value;
    }

    return {
      model: chosenId,
      ...(effort ? { effort } : {}),
      supportsVision: meta?.supportsVision ?? true,
    };
  }

  /**
   * Generates an ultra-short session title directly via an isolated, ephemeral
   * `codex app-server` turn (read-only, no shell/web_search/MCP tools, no retry loop).
   * Always routes through the configured egress proxy (fail-closed) and uses the
   * exact Codex account profile associated with the session.
   */
  async generateSessionTitle(params: {
    prompt: string;
    attachedContext?: AttachedContext[];
    accountId?: string | null;
    fallbackModel?: string;
    workDir?: string;
    timeoutMs?: number;
  }): Promise<{ title: string; model: string }> {
    const binaryPath = this.resolveBinary();
    if (!binaryPath) {
      throw new SessionTitleError("Binary `codex` not found on Hub server.");
    }

    const { accountId, codexHome } = this.resolveAccountHome(params.accountId);
    const startEpoch = this.accountEpoch.get(accountId) ?? 0;
    const { model, effort, supportsVision } = this.pickTitleModelAndEffort(
      accountId,
      params.fallbackModel,
    );

    const titlePrompt = buildCodexTitlePrompt(params.prompt, params.attachedContext, {
      includeImages: supportsVision,
    });
    if (!titlePrompt) {
      throw new SessionTitleError("No prompt text or readable attachments to title.");
    }

    const proxyEnv = await this.ensureEgressProxyReady();

    let cwd = "";
    let tempCwd: string | null = null;
    if (params.workDir?.trim()) {
      try {
        if (fs.statSync(params.workDir).isDirectory()) {
          cwd = params.workDir;
        }
      } catch {
        // fall through to temp scratch dir
      }
    }
    if (!cwd) {
      tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), "studio-codex-title-"));
      cwd = tempCwd;
    }

    const timeoutMs = Math.max(2_000, params.timeoutMs ?? TITLE_TIMEOUT_MS);
    const deadline = Date.now() + timeoutMs;
    const remainingMs = () => Math.max(1_000, deadline - Date.now());

    let deltaText = "";
    let completedItemText = "";
    let activeThreadId: string | undefined;
    let activeTurnId: string | undefined;
    let settled = false;
    let resolveTurn!: (turnObj: Record<string, unknown>) => void;
    let rejectTurn!: (err: Error) => void;
    const turnDone = new Promise<Record<string, unknown>>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    // Prevent unhandledRejection if handshake fails and triggers onClose before `await turnDone`.
    turnDone.catch(() => {});

    const settleSuccess = (turnObj: Record<string, unknown>) => {
      if (settled) return;
      settled = true;
      resolveTurn(turnObj);
    };
    const settleFailure = (err: Error) => {
      if (settled) return;
      settled = true;
      rejectTurn(err);
    };

    const client = new CodexAppServerClient({
      binaryPath,
      args: [
        "-c",
        `cli_auth_credentials_store="file"`,
        "-c",
        `approval_policy="never"`,
        "-c",
        `sandbox_mode="read-only"`,
        "-c",
        `web_search="disabled"`,
        "-c",
        "features.shell_tool=false",
        "-c",
        "features.view_image=false",
        "-c",
        "mcp_servers={}",
        "app-server",
        "--listen",
        "stdio://",
      ],
      cwd,
      env: buildCodexOpenAiEnv(codexHome, proxyEnv),
      spawner: this.spawner,
      onServerRequest: (method) => {
        if (
          method === "item/commandExecution/requestApproval" ||
          method === "item/fileChange/requestApproval"
        ) {
          return { decision: "decline" };
        }
        if (method === "execCommandApproval" || method === "applyPatchApproval") {
          return { decision: "denied" };
        }
        if (method === "mcpServer/elicitation/request") {
          return { action: "cancel" };
        }
        if (method === "item/permissions/requestApproval") {
          return { permissions: {}, scope: "turn" };
        }
        return {};
      },
      onNotification: (method, rawParams) => {
        const p =
          rawParams && typeof rawParams === "object"
            ? (rawParams as Record<string, unknown>)
            : {};
        if (method === "item/agentMessage/delta") {
          const delta = typeof p.delta === "string" ? p.delta : "";
          if (delta) deltaText += delta;
          return;
        }
        if (method === "item/completed") {
          const item =
            p.item && typeof p.item === "object" ? (p.item as Record<string, unknown>) : null;
          if (item && item.type === "agentMessage" && typeof item.text === "string" && item.text) {
            completedItemText = item.text;
          }
          return;
        }
        if (method === "error") {
          if (p.willRetry === true) return;
          const errObj =
            p.error && typeof p.error === "object" ? (p.error as Record<string, unknown>) : {};
          const msg =
            (typeof errObj.message === "string" && errObj.message) ||
            (typeof p.message === "string" && p.message) ||
            "Codex title generation error.";
          settleFailure(new SessionTitleError(msg));
          return;
        }
        if (method === "turn/completed") {
          const turnObj =
            p.turn && typeof p.turn === "object" ? (p.turn as Record<string, unknown>) : {};
          const completedId = typeof turnObj.id === "string" ? turnObj.id : undefined;
          if (!activeTurnId || !completedId || completedId === activeTurnId) {
            settleSuccess(turnObj);
          }
        }
      },
      onClose: ({ code, stderr, error }) => {
        settleFailure(
          error ??
            new SessionTitleError(
              stderr ||
                `Codex title app-server closed before turn completed (code=${code === null ? "null" : String(code)}).`,
            ),
        );
      },
    });

    this.activeTitleClients.add(client);
    const timer = setTimeout(() => {
      settleFailure(new SessionTitleError(`Codex title generation timed out after ${timeoutMs}ms.`));
      client.close();
    }, timeoutMs);
    timer.unref?.();

    try {
      await client.initialize();

      const startRes = await client.request<{ thread?: { id?: string } }>(
        "thread/start",
        {
          model,
          cwd,
          approvalPolicy: "never",
          sandbox: "read-only",
          ephemeral: true,
          developerInstructions: CODEX_TITLE_INSTRUCTION,
        },
        { timeoutMs: remainingMs(), retriesOnOverload: 0 },
      );
      activeThreadId = startRes?.thread?.id;
      if (!activeThreadId) {
        throw new SessionTitleError("Codex App Server did not return thread.id for title turn.");
      }

      const userInputs: Array<Record<string, unknown>> = [];
      for (const imgPath of titlePrompt.imagePaths) {
        userInputs.push({ type: "localImage", path: imgPath });
      }
      userInputs.push({ type: "text", text: titlePrompt.text, text_elements: [] });

      const turnStartRes = await client.request<{ turn?: { id?: string } }>(
        "turn/start",
        {
          threadId: activeThreadId,
          model,
          cwd,
          approvalPolicy: "never",
          ...(effort ? { effort } : {}),
          input: userInputs,
        },
        { timeoutMs: remainingMs(), retriesOnOverload: 0 },
      );
      if (turnStartRes?.turn?.id) {
        activeTurnId = turnStartRes.turn.id;
      }

      const completedTurn = await turnDone;
      const status = typeof completedTurn.status === "string" ? completedTurn.status : "completed";
      if (status !== "completed") {
        const turnErr =
          completedTurn.error && typeof completedTurn.error === "object"
            ? (completedTurn.error as Record<string, unknown>)
            : undefined;
        const msg =
          (typeof turnErr?.message === "string" && turnErr.message) ||
          `Codex title turn ended with status=${status}.`;
        throw new SessionTitleError(msg);
      }

      if ((this.accountEpoch.get(accountId) ?? 0) !== startEpoch) {
        throw new SessionTitleError("Codex account state changed during title generation.");
      }

      const rawText = (completedItemText || deltaText).trim();
      const title = validateCodexTitle(rawText);
      return { title, model };
    } finally {
      clearTimeout(timer);
      this.activeTitleClients.delete(client);
      client.close();
      if (tempCwd) {
        try {
          fs.rmSync(tempCwd, { recursive: true, force: true });
        } catch {
          // ignore temp cleanup failure
        }
      }
    }
  }

  disposeAll(): void {
    this.clearActiveLoginHandle();
    for (const client of this.activeTitleClients) {
      client.close();
    }
    this.activeTitleClients.clear();
  }
}
