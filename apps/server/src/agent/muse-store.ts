import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { MuseTransportType } from "@studio/protocol";

export const MUSE_AUTH_FILENAME = "muse-auth.json";
export const MUSE_PROFILES_DIRNAME = "muse-profiles";
export const MUSE_REGISTRY_FILENAME = "muse-accounts.json";
export const MAX_MUSE_ACCOUNTS = 50;
export const SAFE_MUSE_ACCOUNT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export interface MuseAuthConfig {
  cookie: string;
  proxyUrl: string;
  nodeId: string;
  mcpToken?: string;
}

export interface MuseAccountRecord {
  id: string;
  label: string;
  transport?: MuseTransportType;
  cdpUrl?: string | null;
  cleanMessageMode?: boolean;
  tierName?: string | null;
  intrusionWatchEnabled?: boolean;
  createdAt: number;
  updatedAt: number;
  deleting?: boolean;
}

interface PersistedMuseRegistry {
  version: 1;
  migratedLegacy: boolean;
  defaultAccountId: string | null;
  accounts: MuseAccountRecord[];
}

export class MuseAccountNotFoundError extends Error {
  readonly code = "MUSE_ACCOUNT_NOT_FOUND";
  readonly status = 404;

  constructor(accountId: string) {
    super(`Không tìm thấy tài khoản Muse "${accountId}".`);
    this.name = "MuseAccountNotFoundError";
  }
}

export class MuseStoreError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "MuseStoreError";
    this.status = status;
  }
}

const O_NOFOLLOW_FLAG = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;

function readTextNoFollow(filePath: string): string {
  const lst = fs.lstatSync(filePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new MuseStoreError(`Refusing non-regular file or symlink: ${path.basename(filePath)}`, 500);
  }
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW_FLAG);
  try {
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function ensureDir0700(dirPath: string): void {
  if (fs.existsSync(dirPath)) {
    const lst = fs.lstatSync(dirPath);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new MuseStoreError(`Refusing symlink or non-directory: ${path.basename(dirPath)}`, 500);
    }
  } else {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  fs.chmodSync(dirPath, 0o700);
}

function atomicWriteFile0600(filePath: string, content: string): void {
  ensureDir0700(path.dirname(filePath));
  if (fs.existsSync(filePath)) {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new MuseStoreError(`Refusing to overwrite symlink or non-file: ${path.basename(filePath)}`, 500);
    }
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const flags =
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW_FLAG;
  const fd = fs.openSync(tmpPath, flags, 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fchmodSync(fd, 0o600);
  } catch (err) {
    fs.closeSync(fd);
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, filePath);
}

function assertValidAccountId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_MUSE_ACCOUNT_ID_RE.test(trimmed)) {
    throw new MuseStoreError(`ID tài khoản Muse không hợp lệ: "${raw}".`, 400);
  }
  return trimmed;
}

function canonicalizeCdpUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  const host = parsed.hostname.toLowerCase();
  const pinnedHost = host === "localhost" ? "127.0.0.1" : host;
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  return `${parsed.protocol}//${pinnedHost}:${port}`;
}

function generateAccountMcpToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

function normalizeAuthConfig(raw: Partial<MuseAuthConfig> | null | undefined): MuseAuthConfig {
  const mcpToken = typeof raw?.mcpToken === "string" ? raw.mcpToken.trim() : "";
  return {
    cookie: typeof raw?.cookie === "string" ? raw.cookie.trim() : "",
    proxyUrl: typeof raw?.proxyUrl === "string" ? raw.proxyUrl.trim() : "",
    nodeId:
      typeof raw?.nodeId === "string" && raw.nodeId.trim()
        ? raw.nodeId.trim()
        : crypto.randomBytes(8).toString("hex"),
    ...(mcpToken ? { mcpToken } : {}),
  };
}

export interface MuseAccountStoreOptions {
  configDir?: string;
  initialAuthConfig?: Partial<MuseAuthConfig>;
}

export class MuseAccountStore {
  private readonly configDir: string | null;
  private readonly profilesRoot: string | null;
  private readonly registryPath: string | null;
  private state: PersistedMuseRegistry;
  private readonly authCache = new Map<string, MuseAuthConfig>();

  constructor(opts: MuseAccountStoreOptions = {}) {
    if (opts.configDir) {
      this.configDir = path.resolve(opts.configDir);
      this.profilesRoot = path.join(this.configDir, MUSE_PROFILES_DIRNAME);
      this.registryPath = path.join(this.configDir, MUSE_REGISTRY_FILENAME);
      this.state = this.loadDiskState();
      this.recoverInterruptedDeletesAndOrphans();
      this.hydrateAuthCache();
    } else {
      this.configDir = null;
      this.profilesRoot = null;
      this.registryPath = null;
      const now = Date.now();
      const initial = normalizeAuthConfig(opts.initialAuthConfig);
      this.state = {
        version: 1,
        migratedLegacy: true,
        defaultAccountId: "default",
        accounts: [
          {
            id: "default",
            label: "Mặc định",
            createdAt: now,
            updatedAt: now,
          },
        ],
      };
      this.authCache.set("default", initial);
    }
  }

  private getAuthFilePathInternal(accountId: string): string {
    const id = assertValidAccountId(accountId);
    if (!this.configDir || !this.profilesRoot) {
      return path.join("/var/lib/token-studio", MUSE_AUTH_FILENAME);
    }
    if (id === "default") {
      return path.join(this.configDir, MUSE_AUTH_FILENAME);
    }
    return path.join(this.profilesRoot, id, MUSE_AUTH_FILENAME);
  }

  private readAuthFileIfExists(filePath: string): MuseAuthConfig | null {
    if (!fs.existsSync(filePath)) return null;
    const rawText = readTextNoFollow(filePath);
    const parsed = JSON.parse(rawText) as Partial<MuseAuthConfig>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new MuseStoreError(`Corrupt Muse auth file: ${path.basename(filePath)}`, 500);
    }
    return normalizeAuthConfig(parsed);
  }

  private loadDiskState(): PersistedMuseRegistry {
    const registryPath = this.registryPath!;
    const configDir = this.configDir!;

    if (!fs.existsSync(registryPath)) {
      const legacyPath = path.join(configDir, MUSE_AUTH_FILENAME);
      let legacyAuth: MuseAuthConfig | null = null;
      if (fs.existsSync(legacyPath)) {
        try {
          legacyAuth = this.readAuthFileIfExists(legacyPath);
        } catch {
          legacyAuth = null;
        }
      }
      const now = Date.now();
      const initial: PersistedMuseRegistry =
        legacyAuth && legacyAuth.cookie
          ? {
              version: 1,
              migratedLegacy: true,
              defaultAccountId: "default",
              accounts: [
                {
                  id: "default",
                  label: "Mặc định",
                  createdAt: now,
                  updatedAt: now,
                },
              ],
            }
          : {
              version: 1,
              migratedLegacy: true,
              defaultAccountId: null,
              accounts: [],
            };
      this.persistRegistry(initial);
      return initial;
    }

    const rawText = readTextNoFollow(registryPath);
    let raw: unknown;
    try {
      raw = JSON.parse(rawText);
    } catch (err) {
      throw new MuseStoreError(
        `Muse accounts registry is corrupt (${registryPath}): ${err instanceof Error ? err.message : String(err)}`,
        500,
      );
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new MuseStoreError(`Muse accounts registry must be a JSON object.`, 500);
    }
    const obj = raw as Record<string, unknown>;
    if (obj.version !== 1 || !Array.isArray(obj.accounts)) {
      throw new MuseStoreError(`Muse accounts registry has invalid version or accounts list.`, 500);
    }
    const seen = new Set<string>();
    const accounts: MuseAccountRecord[] = [];
    for (const entry of obj.accounts) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new MuseStoreError(`Muse accounts registry contains an invalid account record.`, 500);
      }
      const rec = entry as Record<string, unknown>;
      if (typeof rec.id !== "string") {
        throw new MuseStoreError(`Muse accounts registry record missing string id.`, 500);
      }
      const id = assertValidAccountId(rec.id);
      if (seen.has(id)) {
        throw new MuseStoreError(`Duplicate Muse account id "${id}" in registry.`, 500);
      }
      seen.add(id);
      accounts.push({
        id,
        label:
          typeof rec.label === "string" && rec.label.trim()
            ? rec.label.trim()
            : id === "default"
              ? "Mặc định"
              : id,
        ...(rec.transport === "chrome-cdp" || rec.transport === "python-worker"
          ? { transport: rec.transport }
          : {}),
        ...(typeof rec.cdpUrl === "string" && rec.cdpUrl.trim()
          ? { cdpUrl: rec.cdpUrl.trim() }
          : rec.cdpUrl === null
            ? { cdpUrl: null }
            : {}),
        ...(typeof rec.cleanMessageMode === "boolean"
          ? { cleanMessageMode: rec.cleanMessageMode }
          : {}),
        ...(typeof rec.tierName === "string" && rec.tierName.trim()
          ? { tierName: rec.tierName.trim() }
          : rec.tierName === null
            ? { tierName: null }
            : {}),
        ...(rec.intrusionWatchEnabled === true ? { intrusionWatchEnabled: true } : {}),
        createdAt: typeof rec.createdAt === "number" ? rec.createdAt : Date.now(),
        updatedAt: typeof rec.updatedAt === "number" ? rec.updatedAt : Date.now(),
        ...(rec.deleting === true ? { deleting: true } : {}),
      });
    }
    const liveAccounts = accounts.filter((a) => !a.deleting);
    const rawDefault =
      typeof obj.defaultAccountId === "string" ? obj.defaultAccountId.trim() : null;
    const defaultAccountId =
      rawDefault && liveAccounts.some((a) => a.id === rawDefault)
        ? rawDefault
        : (liveAccounts[0]?.id ?? null);
    return {
      version: 1,
      migratedLegacy: obj.migratedLegacy === true,
      defaultAccountId,
      accounts,
    };
  }

  private persistRegistry(next: PersistedMuseRegistry = this.state): void {
    if (!this.registryPath) return;
    atomicWriteFile0600(this.registryPath, `${JSON.stringify(next, null, 2)}\n`);
  }

  private removeAccountFiles(accountId: string): void {
    if (!this.configDir || !this.profilesRoot) return;
    const id = assertValidAccountId(accountId);
    if (id === "default") {
      const legacyAuthPath = path.join(this.configDir, MUSE_AUTH_FILENAME);
      if (fs.existsSync(legacyAuthPath)) {
        const lst = fs.lstatSync(legacyAuthPath);
        if (lst.isSymbolicLink() || lst.isFile()) {
          fs.unlinkSync(legacyAuthPath);
        }
      }
      const legacyActionCache = path.join(this.configDir, "muse-action-id.json");
      if (fs.existsSync(legacyActionCache)) {
        try {
          fs.unlinkSync(legacyActionCache);
        } catch {
          // ignore optional action cache cleanup failure
        }
      }
      return;
    }
    const profileDir = path.join(this.profilesRoot, id);
    if (fs.existsSync(profileDir)) {
      const lst = fs.lstatSync(profileDir);
      if (lst.isSymbolicLink()) {
        fs.unlinkSync(profileDir);
      } else {
        fs.rmSync(profileDir, { recursive: true, force: true });
      }
    }
  }

  private recoverInterruptedDeletesAndOrphans(): void {
    if (!this.configDir || !this.profilesRoot) return;
    let changed = false;
    const pendingDeletes = this.state.accounts.filter((a) => a.deleting);
    for (const acc of pendingDeletes) {
      try {
        this.removeAccountFiles(acc.id);
        this.state.accounts = this.state.accounts.filter((a) => a.id !== acc.id);
        changed = true;
      } catch {
        // leave marked deleting so next restart retries
      }
    }
    if (changed) {
      const live = this.state.accounts.filter((a) => !a.deleting);
      if (
        !this.state.defaultAccountId ||
        !live.some((a) => a.id === this.state.defaultAccountId)
      ) {
        this.state.defaultAccountId = live[0]?.id ?? null;
      }
      this.persistRegistry();
    }

    if (fs.existsSync(this.profilesRoot)) {
      const knownIds = new Set(this.state.accounts.map((a) => a.id));
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(this.profilesRoot, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (knownIds.has(entry.name)) continue;
        const orphanPath = path.join(this.profilesRoot, entry.name);
        try {
          if (entry.isSymbolicLink()) {
            fs.unlinkSync(orphanPath);
          } else {
            fs.rmSync(orphanPath, { recursive: true, force: true });
          }
        } catch {
          // ignore orphan cleanup error
        }
      }
    }
  }

  private hydrateAuthCache(): void {
    this.authCache.clear();
    for (const acc of this.state.accounts) {
      if (acc.deleting) continue;
      const filePath = this.getAuthFilePathInternal(acc.id);
      try {
        const cfg = this.readAuthFileIfExists(filePath);
        if (cfg) {
          this.authCache.set(acc.id, cfg);
        }
      } catch {
        // keep absent in cache so authConfigured reports false
      }
    }
  }

  private liveAccounts(): MuseAccountRecord[] {
    return this.state.accounts.filter((a) => !a.deleting);
  }

  listAccounts(): MuseAccountRecord[] {
    return this.liveAccounts().map((a) => ({ ...a }));
  }

  getDefaultAccountId(): string | null {
    const live = this.liveAccounts();
    if (
      this.state.defaultAccountId &&
      live.some((a) => a.id === this.state.defaultAccountId)
    ) {
      return this.state.defaultAccountId;
    }
    return live[0]?.id ?? null;
  }

  hasAccount(accountId: string): boolean {
    const trimmed = accountId?.trim() ?? "";
    if (!trimmed || !SAFE_MUSE_ACCOUNT_ID_RE.test(trimmed)) return false;
    return this.liveAccounts().some((a) => a.id === trimmed);
  }

  getAccount(accountId: string): MuseAccountRecord | null {
    const trimmed = accountId?.trim() ?? "";
    if (!trimmed || !SAFE_MUSE_ACCOUNT_ID_RE.test(trimmed)) return null;
    const found = this.liveAccounts().find((a) => a.id === trimmed);
    return found ? { ...found } : null;
  }

  /**
   * Strict resolver:
   * - If `requestedId` is explicitly supplied, it MUST exist (never silently falls back to default).
   * - If omitted/empty, returns the current default account record (or null when none exist).
   */
  resolveAccountForRequest(requestedId?: string | null): MuseAccountRecord | null {
    if (requestedId !== undefined && requestedId !== null && requestedId.trim() !== "") {
      const id = requestedId.trim();
      if (!SAFE_MUSE_ACCOUNT_ID_RE.test(id)) {
        throw new MuseAccountNotFoundError(id);
      }
      const found = this.liveAccounts().find((a) => a.id === id);
      if (!found) {
        throw new MuseAccountNotFoundError(id);
      }
      return { ...found };
    }
    const defId = this.getDefaultAccountId();
    if (!defId) return null;
    const def = this.liveAccounts().find((a) => a.id === defId);
    return def ? { ...def } : null;
  }

  getAuthFilePath(accountId: string): string {
    const acc = this.resolveAccountForRequest(accountId);
    if (!acc) throw new MuseAccountNotFoundError(accountId);
    return this.getAuthFilePathInternal(acc.id);
  }

  getAuthConfig(accountId: string): MuseAuthConfig | null {
    const acc = this.getAccount(accountId);
    if (!acc) return null;
    const cached = this.authCache.get(acc.id);
    if (cached) return { ...cached };
    return null;
  }

  getAllCachedAuthConfigs(): Array<{ accountId: string; auth: MuseAuthConfig }> {
    const out: Array<{ accountId: string; auth: MuseAuthConfig }> = [];
    for (const acc of this.liveAccounts()) {
      const auth = this.authCache.get(acc.id);
      if (auth) out.push({ accountId: acc.id, auth });
    }
    return out;
  }

  private allocateNewId(): string {
    const existing = new Set(this.state.accounts.map((a) => a.id));
    for (let i = 0; i < 32; i += 1) {
      const candidate = `acc_${crypto.randomBytes(6).toString("hex")}`;
      if (!existing.has(candidate)) return candidate;
    }
    return `acc_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
  }

  createAccount(input: {
    label?: string;
    transport?: MuseTransportType;
    cookie?: string;
    cdpUrl?: string | null;
    cleanMessageMode?: boolean;
    proxyUrl?: string;
    makeDefault?: boolean;
    intrusionWatchEnabled?: boolean;
  }): MuseAccountRecord {
    if (this.liveAccounts().length >= MAX_MUSE_ACCOUNTS) {
      throw new MuseStoreError(`Đã đạt giới hạn tối đa ${MAX_MUSE_ACCOUNTS} tài khoản Muse.`, 400);
    }
    const transport: MuseTransportType = input.transport ?? "python-worker";
    const cookie = (input.cookie ?? "").trim();
    const cdpUrl = input.cdpUrl?.trim() || null;
    if (transport === "chrome-cdp") {
      if (!cdpUrl) {
        throw new MuseStoreError("CDP URL không được để trống khi dùng Chrome GUI.", 400);
      }
      const canonical = canonicalizeCdpUrl(cdpUrl);
      const dup = this.liveAccounts().find(
        (a) => (a.transport ?? "python-worker") === "chrome-cdp" && a.cdpUrl && canonicalizeCdpUrl(a.cdpUrl) === canonical,
      );
      if (dup) {
        throw new MuseStoreError(
          `CDP URL này đang được dùng bởi tài khoản "${dup.label}". Mỗi tài khoản Chrome GUI cần 1 container/port CDP riêng.`,
          409,
        );
      }
    } else if (!cookie) {
      throw new MuseStoreError("Cookie Muse không được để trống.", 400);
    }
    const cleanMessageMode =
      input.cleanMessageMode !== undefined ? Boolean(input.cleanMessageMode) : transport === "chrome-cdp";
    const id = this.allocateNewId();
    const now = Date.now();
    const defaultLabel = `Muse ${this.liveAccounts().length + 1}`;
    const label = input.label?.trim() || defaultLabel;
    const auth: MuseAuthConfig = {
      cookie,
      proxyUrl: (input.proxyUrl ?? "").trim(),
      nodeId: crypto.randomBytes(8).toString("hex"),
      mcpToken: generateAccountMcpToken(),
    };
    const record: MuseAccountRecord = {
      id,
      label,
      ...(transport !== "python-worker" ? { transport } : {}),
      ...(cdpUrl ? { cdpUrl } : {}),
      ...(transport === "chrome-cdp" || input.cleanMessageMode !== undefined ? { cleanMessageMode } : {}),
      ...(input.intrusionWatchEnabled === true ? { intrusionWatchEnabled: true } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const nextState: PersistedMuseRegistry = {
      ...this.state,
      migratedLegacy: true,
      defaultAccountId:
        input.makeDefault || !this.state.defaultAccountId ? id : this.state.defaultAccountId,
      accounts: [...this.state.accounts, record],
    };

    if (this.configDir && this.profilesRoot) {
      const profileDir = path.join(this.profilesRoot, id);
      const authPath = path.join(profileDir, MUSE_AUTH_FILENAME);
      ensureDir0700(this.profilesRoot);
      ensureDir0700(profileDir);
      try {
        atomicWriteFile0600(authPath, `${JSON.stringify(auth)}\n`);
        this.persistRegistry(nextState);
      } catch (err) {
        try {
          fs.rmSync(profileDir, { recursive: true, force: true });
        } catch {
          // ignore rollback error
        }
        throw err;
      }
    }

    this.state = nextState;
    this.authCache.set(id, auth);
    return { ...record };
  }

  updateAccount(
    accountId: string,
    patch: {
      label?: string | null;
      transport?: MuseTransportType;
      cookie?: string;
      cdpUrl?: string | null;
      cleanMessageMode?: boolean;
      proxyUrl?: string;
      intrusionWatchEnabled?: boolean;
    },
  ): {
    account: MuseAccountRecord;
    cookieChanged: boolean;
    proxyChanged: boolean;
    watchChanged: boolean;
    transportChanged: boolean;
  } {
    const id = assertValidAccountId(accountId);
    const idx = this.state.accounts.findIndex((a) => a.id === id && !a.deleting);
    if (idx < 0) {
      throw new MuseAccountNotFoundError(id);
    }
    const current = this.state.accounts[idx]!;
    const currentAuth = this.authCache.get(id) ?? normalizeAuthConfig(null);
    const prevTransport: MuseTransportType = current.transport ?? "python-worker";
    const nextTransport: MuseTransportType = patch.transport ?? prevTransport;
    const prevCdpUrl = current.cdpUrl ?? null;
    const nextCdpUrl =
      patch.cdpUrl === undefined
        ? prevCdpUrl
        : patch.cdpUrl && patch.cdpUrl.trim()
          ? patch.cdpUrl.trim()
          : null;
    if (nextTransport === "chrome-cdp") {
      if (!nextCdpUrl) {
        throw new MuseStoreError("CDP URL không được để trống khi dùng Chrome GUI.", 400);
      }
      const canonical = canonicalizeCdpUrl(nextCdpUrl);
      const dup = this.liveAccounts().find(
        (a) =>
          a.id !== id &&
          (a.transport ?? "python-worker") === "chrome-cdp" &&
          a.cdpUrl &&
          canonicalizeCdpUrl(a.cdpUrl) === canonical,
      );
      if (dup) {
        throw new MuseStoreError(
          `CDP URL này đang được dùng bởi tài khoản "${dup.label}". Mỗi tài khoản Chrome GUI cần 1 container/port CDP riêng.`,
          409,
        );
      }
    }
    const nextCookie = patch.cookie !== undefined ? patch.cookie.trim() : currentAuth.cookie;
    if (nextTransport === "python-worker" && !nextCookie) {
      throw new MuseStoreError("Cookie Muse không được để trống khi dùng Python Worker.", 400);
    }
    const nextProxy = patch.proxyUrl !== undefined ? patch.proxyUrl.trim() : currentAuth.proxyUrl;
    const cookieChanged = patch.cookie !== undefined && nextCookie !== currentAuth.cookie;
    const proxyChanged = patch.proxyUrl !== undefined && nextProxy !== currentAuth.proxyUrl;
    const transportChanged = nextTransport !== prevTransport || nextCdpUrl !== prevCdpUrl;
    const nextCleanMode =
      patch.cleanMessageMode !== undefined
        ? Boolean(patch.cleanMessageMode)
        : nextTransport !== prevTransport
          ? nextTransport === "chrome-cdp"
          : current.cleanMessageMode;
    const cleanModeChanged = nextCleanMode !== current.cleanMessageMode;
    const nextWatch =
      patch.intrusionWatchEnabled !== undefined
        ? Boolean(patch.intrusionWatchEnabled)
        : Boolean(current.intrusionWatchEnabled);
    const watchChanged = nextWatch !== Boolean(current.intrusionWatchEnabled);
    const generatedToken =
      nextTransport === "chrome-cdp" && !currentAuth.mcpToken
        ? generateAccountMcpToken()
        : undefined;
    const nextMcpToken = currentAuth.mcpToken || generatedToken;
    const authFileDirty = cookieChanged || proxyChanged || Boolean(generatedToken);
    const nextAuth: MuseAuthConfig = {
      cookie: nextCookie,
      proxyUrl: nextProxy,
      nodeId: currentAuth.nodeId || crypto.randomBytes(8).toString("hex"),
      ...(nextMcpToken ? { mcpToken: nextMcpToken } : {}),
    };
    const nextLabel =
      patch.label === undefined
        ? current.label
        : patch.label && patch.label.trim()
          ? patch.label.trim()
          : id === "default"
            ? "Mặc định"
            : id;
    const {
      intrusionWatchEnabled: _prevWatch,
      transport: _prevT,
      cdpUrl: _prevCdp,
      cleanMessageMode: _prevClean,
      ...baseCurrent
    } = current;
    const updated: MuseAccountRecord = {
      ...baseCurrent,
      label: nextLabel,
      ...(nextTransport !== "python-worker" ? { transport: nextTransport } : {}),
      ...(nextCdpUrl ? { cdpUrl: nextCdpUrl } : {}),
      ...(nextCleanMode !== undefined ? { cleanMessageMode: nextCleanMode } : {}),
      ...(nextWatch ? { intrusionWatchEnabled: true } : {}),
      updatedAt: Date.now(),
    };
    const nextAccounts = [...this.state.accounts];
    nextAccounts[idx] = updated;
    const nextState: PersistedMuseRegistry = {
      ...this.state,
      accounts: nextAccounts,
    };

    if (this.configDir && authFileDirty) {
      atomicWriteFile0600(this.getAuthFilePathInternal(id), `${JSON.stringify(nextAuth)}\n`);
    }
    if (
      this.configDir &&
      (nextLabel !== current.label ||
        authFileDirty ||
        watchChanged ||
        transportChanged ||
        cleanModeChanged)
    ) {
      this.persistRegistry(nextState);
    }

    this.state = nextState;
    this.authCache.set(id, nextAuth);
    return {
      account: { ...updated },
      cookieChanged,
      proxyChanged,
      watchChanged,
      transportChanged,
    };
  }

  getAccountMcpToken(accountId: string): string | null {
    const acc = this.getAccount(accountId);
    if (!acc) return null;
    const tok = this.authCache.get(acc.id)?.mcpToken?.trim() ?? "";
    return tok || null;
  }

  getOrCreateAccountMcpToken(accountId: string): string {
    const acc = this.resolveAccountForRequest(accountId);
    if (!acc) throw new MuseAccountNotFoundError(accountId);
    const currentAuth = this.authCache.get(acc.id) ?? normalizeAuthConfig(null);
    if (currentAuth.mcpToken && currentAuth.mcpToken.length >= 24) {
      return currentAuth.mcpToken;
    }
    const fresh = generateAccountMcpToken();
    const nextAuth: MuseAuthConfig = {
      cookie: currentAuth.cookie,
      proxyUrl: currentAuth.proxyUrl,
      nodeId: currentAuth.nodeId || crypto.randomBytes(8).toString("hex"),
      mcpToken: fresh,
    };
    if (this.configDir) {
      atomicWriteFile0600(this.getAuthFilePathInternal(acc.id), `${JSON.stringify(nextAuth)}\n`);
    }
    this.authCache.set(acc.id, nextAuth);
    return fresh;
  }

  rotateAccountMcpToken(accountId: string): string {
    const acc = this.resolveAccountForRequest(accountId);
    if (!acc) throw new MuseAccountNotFoundError(accountId);
    const currentAuth = this.authCache.get(acc.id) ?? normalizeAuthConfig(null);
    const fresh = generateAccountMcpToken();
    const nextAuth: MuseAuthConfig = {
      cookie: currentAuth.cookie,
      proxyUrl: currentAuth.proxyUrl,
      nodeId: currentAuth.nodeId || crypto.randomBytes(8).toString("hex"),
      mcpToken: fresh,
    };
    if (this.configDir) {
      atomicWriteFile0600(this.getAuthFilePathInternal(acc.id), `${JSON.stringify(nextAuth)}\n`);
    }
    this.authCache.set(acc.id, nextAuth);
    return fresh;
  }

  findAccountIdByMcpToken(
    providedToken: string,
    equalsFn: (a: string, b: string) => boolean,
  ): string | null {
    const candidate = providedToken?.trim() ?? "";
    if (!candidate) return null;
    for (const acc of this.liveAccounts()) {
      const stored = this.authCache.get(acc.id)?.mcpToken?.trim() ?? "";
      if (stored && equalsFn(candidate, stored)) {
        return acc.id;
      }
    }
    return null;
  }

  updateTierName(accountId: string, tierName: string | null): void {
    const idx = this.state.accounts.findIndex((a) => a.id === accountId && !a.deleting);
    if (idx < 0) return;
    const current = this.state.accounts[idx]!;
    if ((current.tierName ?? null) === (tierName ?? null)) return;
    const nextAccounts = [...this.state.accounts];
    nextAccounts[idx] = { ...current, tierName: tierName ?? null };
    const nextState: PersistedMuseRegistry = { ...this.state, accounts: nextAccounts };
    if (this.configDir) {
      try {
        this.persistRegistry(nextState);
      } catch {
        return;
      }
    }
    this.state = nextState;
  }

  setDefaultAccount(accountId: string): MuseAccountRecord {
    const acc = this.resolveAccountForRequest(accountId);
    if (!acc) throw new MuseAccountNotFoundError(accountId);
    const nextState: PersistedMuseRegistry = {
      ...this.state,
      defaultAccountId: acc.id,
    };
    this.persistRegistry(nextState);
    this.state = nextState;
    return acc;
  }

  deleteAccount(accountId: string): void {
    const id = assertValidAccountId(accountId);
    const idx = this.state.accounts.findIndex((a) => a.id === id && !a.deleting);
    if (idx < 0) {
      throw new MuseAccountNotFoundError(id);
    }
    const remaining = this.state.accounts.filter((a) => a.id !== id && !a.deleting);
    const nextDefault =
      this.state.defaultAccountId === id
        ? (remaining[0]?.id ?? null)
        : this.state.defaultAccountId;

    // Phase 1: mark deleting + reassign default atomically
    const markedAccounts = this.state.accounts.map((a) =>
      a.id === id ? { ...a, deleting: true, updatedAt: Date.now() } : a,
    );
    const phase1State: PersistedMuseRegistry = {
      ...this.state,
      defaultAccountId: nextDefault,
      accounts: markedAccounts,
    };
    this.persistRegistry(phase1State);
    this.state = phase1State;
    this.authCache.delete(id);

    // Phase 2: remove auth file/dir on disk (propagate errors!)
    this.removeAccountFiles(id);

    // Phase 3: drop entry from registry
    const phase3State: PersistedMuseRegistry = {
      ...this.state,
      defaultAccountId: nextDefault,
      accounts: this.state.accounts.filter((a) => a.id !== id),
    };
    this.persistRegistry(phase3State);
    this.state = phase3State;
  }
}
