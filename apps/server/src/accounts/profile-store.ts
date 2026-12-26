import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface AccountProfileRecord {
  id: string;
  label?: string;
  email?: string;
  tier?: string;
  createdAt: number;
  updatedAt: number;
}

interface PersistedRegistry {
  version: 1;
  defaultAccountId: string | null;
  accounts: AccountProfileRecord[];
}

export interface AccountProfileStoreOptions {
  /** Base/legacy home directory (used directly by the "default" profile and as the shared conversation/brain host). */
  baseHome: string;
  /** Parent directory holding additional per-account profile homes (`<profilesRoot>/<accountId>`). */
  profilesRoot: string;
  /** JSON registry file persisting account metadata and `defaultAccountId`. */
  registryPath: string;
  /** Detects whether `baseHome` already contains legacy auth credentials for zero-disruption migration. */
  detectLegacyAuth?: (baseHome: string) => boolean;
  /** Sets up shared conversation/artifact symlinks inside a non-default profile home. */
  ensureProfileLinks?: (profileHome: string, baseHome: string) => void;
  /** Unlinks shared symlinks inside a non-default profile home prior to deletion. */
  cleanupProfileLinks?: (profileHome: string) => void;
}

const SAFE_ACCOUNT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function sanitizeAccountId(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_ACCOUNT_ID_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Ensures `linkPath` is a directory symlink pointing to `targetDir`,
 * creating `targetDir` first if needed. Never deletes non-empty real directories.
 */
export function ensureSharedDirSymlink(targetDir: string, linkPath: string): void {
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(linkPath), { recursive: true, mode: 0o700 });

  const resolvedTarget = path.resolve(targetDir);
  if (path.resolve(linkPath) === resolvedTarget) return;

  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink()) {
      const current = path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath));
      if (current === resolvedTarget) return;
      fs.unlinkSync(linkPath);
    } else if (stat.isDirectory()) {
      const entries = fs.readdirSync(linkPath);
      if (entries.length === 0) {
        fs.rmdirSync(linkPath);
      } else {
        // Never destroy non-empty real data; leave in place.
        return;
      }
    } else {
      return;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw err;
    }
  }

  fs.symlinkSync(resolvedTarget, linkPath, "dir");
}

/**
 * Safely unlinks a symlink without touching its target directory.
 */
export function unlinkIfSymlink(linkPath: string): void {
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(linkPath);
    }
  } catch {
    // ignore missing
  }
}

export class AccountProfileStore {
  private readonly baseHome: string;
  private readonly profilesRoot: string;
  private readonly registryPath: string;
  private readonly detectLegacyAuth?: (baseHome: string) => boolean;
  private readonly ensureProfileLinks?: (profileHome: string, baseHome: string) => void;
  private readonly cleanupProfileLinks?: (profileHome: string) => void;
  private state: PersistedRegistry;

  constructor(opts: AccountProfileStoreOptions) {
    this.baseHome = path.resolve(opts.baseHome);
    this.profilesRoot = path.resolve(opts.profilesRoot);
    this.registryPath = path.resolve(opts.registryPath);
    this.detectLegacyAuth = opts.detectLegacyAuth;
    this.ensureProfileLinks = opts.ensureProfileLinks;
    this.cleanupProfileLinks = opts.cleanupProfileLinks;
    this.state = this.load();
  }

  getBaseHome(): string {
    return this.baseHome;
  }

  private load(): PersistedRegistry {
    let loaded: PersistedRegistry | null = null;
    try {
      if (fs.existsSync(this.registryPath)) {
        const raw = JSON.parse(fs.readFileSync(this.registryPath, "utf8")) as unknown;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          const rec = raw as Record<string, unknown>;
          const accounts: AccountProfileRecord[] = [];
          const seen = new Set<string>();
          if (Array.isArray(rec.accounts)) {
            for (const item of rec.accounts) {
              if (!item || typeof item !== "object") continue;
              const a = item as Record<string, unknown>;
              const id = typeof a.id === "string" ? sanitizeAccountId(a.id) : null;
              if (!id || seen.has(id)) continue;
              seen.add(id);
              accounts.push({
                id,
                ...(typeof a.label === "string" && a.label.trim() ? { label: a.label.trim() } : {}),
                ...(typeof a.email === "string" && a.email.trim() ? { email: a.email.trim() } : {}),
                ...(typeof a.tier === "string" && a.tier.trim() ? { tier: a.tier.trim() } : {}),
                createdAt: typeof a.createdAt === "number" ? a.createdAt : Date.now(),
                updatedAt: typeof a.updatedAt === "number" ? a.updatedAt : Date.now(),
              });
            }
          }
          const rawDefault =
            typeof rec.defaultAccountId === "string" ? sanitizeAccountId(rec.defaultAccountId) : null;
          const defaultAccountId =
            rawDefault && accounts.some((a) => a.id === rawDefault)
              ? rawDefault
              : (accounts[0]?.id ?? null);
          loaded = { version: 1, defaultAccountId, accounts };
        }
      }
    } catch {
      loaded = null;
    }

    if (!loaded) {
      loaded = { version: 1, defaultAccountId: null, accounts: [] };
    }

    // Zero-disruption auto-migration: if legacy auth exists in baseHome, register it as "default".
    if (loaded.accounts.length === 0 && this.detectLegacyAuth?.(this.baseHome)) {
      const now = Date.now();
      loaded.accounts.push({ id: "default", createdAt: now, updatedAt: now });
      loaded.defaultAccountId = "default";
      this.persistState(loaded);
    }

    return loaded;
  }

  private persistState(state: PersistedRegistry = this.state): void {
    try {
      fs.mkdirSync(path.dirname(this.registryPath), { recursive: true, mode: 0o700 });
      const tmp = `${this.registryPath}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, this.registryPath);
    } catch {
      // ignore disk write errors in constrained environments
    }
  }

  onOrderChange?: (head?: string) => void;

  listAccounts(): AccountProfileRecord[] {
    if (this.state.accounts.length === 0 && this.detectLegacyAuth?.(this.baseHome)) {
      const now = Date.now();
      this.state.accounts.push({ id: "default", createdAt: now, updatedAt: now });
      this.state.defaultAccountId = "default";
      this.persistState();
    }
    return this.state.accounts.map((a) => ({ ...a }));
  }

  getDefaultAccountId(): string | null {
    const accounts = this.listAccounts();
    if (
      this.state.defaultAccountId &&
      accounts.some((a) => a.id === this.state.defaultAccountId)
    ) {
      return this.state.defaultAccountId;
    }
    return accounts[0]?.id ?? null;
  }

  getAccount(accountId: string): AccountProfileRecord | null {
    const safe = sanitizeAccountId(accountId);
    if (!safe) return null;
    const found = this.listAccounts().find((a) => a.id === safe);
    return found ? { ...found } : null;
  }

  findByEmail(email: string): AccountProfileRecord | null {
    const needle = email.trim().toLowerCase();
    if (!needle) return null;
    const found = this.listAccounts().find((a) => a.email?.trim().toLowerCase() === needle);
    return found ? { ...found } : null;
  }

  /**
   * Resolves a requested accountId to an existing registered account, falling back
   * to `defaultAccountId`, then the first account, or `"default"` when none exist yet.
   */
  resolveAccountId(requestedId?: string | null): string {
    const accounts = this.listAccounts();
    const safe = requestedId ? sanitizeAccountId(requestedId) : null;
    if (safe && accounts.some((a) => a.id === safe)) {
      return safe;
    }
    return this.getDefaultAccountId() ?? "default";
  }

  /**
   * Resolves the filesystem HOME directory for `accountId` without mutating state.
   */
  getProfileHome(accountId: string): string {
    const safe = sanitizeAccountId(accountId) ?? "default";
    if (safe === "default") {
      return this.baseHome;
    }
    return path.join(this.profilesRoot, safe);
  }

  /**
   * Ensures the profile HOME directory and its shared symlinks exist on disk.
   */
  prepareProfileHome(accountId: string): string {
    const safe = sanitizeAccountId(accountId) ?? "default";
    const profileHome = this.getProfileHome(safe);
    fs.mkdirSync(this.baseHome, { recursive: true, mode: 0o700 });
    fs.mkdirSync(profileHome, { recursive: true, mode: 0o700 });
    if (safe !== "default") {
      this.ensureProfileLinks?.(profileHome, this.baseHome);
    }
    return profileHome;
  }

  /**
   * Allocates a fresh account ID for a new login (`"default"` if no profiles exist yet,
   * otherwise a unique `acc_<8hex>`).
   */
  allocateNewAccountId(): string {
    const accounts = this.listAccounts();
    if (accounts.length === 0 && !this.detectLegacyAuth?.(this.baseHome)) {
      return "default";
    }
    const existing = new Set(accounts.map((a) => a.id));
    for (let i = 0; i < 16; i += 1) {
      const candidate = `acc_${crypto.randomBytes(4).toString("hex")}`;
      if (!existing.has(candidate)) return candidate;
    }
    return `acc_${Date.now().toString(36)}`;
  }

  upsertAccount(
    input: { id: string; label?: string; email?: string; tier?: string },
    opts?: { makeDefaultIfEmpty?: boolean; makeDefault?: boolean },
  ): AccountProfileRecord {
    const id = sanitizeAccountId(input.id);
    if (!id) {
      throw new Error(`Invalid account ID: ${input.id}`);
    }
    const now = Date.now();
    const idx = this.state.accounts.findIndex((a) => a.id === id);
    let record: AccountProfileRecord;
    if (idx >= 0) {
      const cur = this.state.accounts[idx]!;
      record = {
        ...cur,
        ...(input.label !== undefined ? { label: input.label.trim() || undefined } : {}),
        ...(input.email !== undefined ? { email: input.email.trim() || undefined } : {}),
        ...(input.tier !== undefined ? { tier: input.tier.trim() || undefined } : {}),
        updatedAt: now,
      };
      this.state.accounts[idx] = record;
    } else {
      record = {
        id,
        ...(input.label?.trim() ? { label: input.label.trim() } : {}),
        ...(input.email?.trim() ? { email: input.email.trim() } : {}),
        ...(input.tier?.trim() ? { tier: input.tier.trim() } : {}),
        createdAt: now,
        updatedAt: now,
      };
      this.state.accounts.push(record);
    }

    if (
      opts?.makeDefault ||
      (!this.state.defaultAccountId && opts?.makeDefaultIfEmpty !== false)
    ) {
      this.state.defaultAccountId = id;
    }
    this.persistState();
    this.onOrderChange?.(opts?.makeDefault ? id : undefined);
    return { ...record };
  }

  setDefaultAccount(accountId: string, notify = true): boolean {
    const safe = sanitizeAccountId(accountId);
    if (!safe || !this.state.accounts.some((a) => a.id === safe)) return false;
    this.state.defaultAccountId = safe;
    this.persistState();
    if (notify) this.onOrderChange?.(safe);
    return true;
  }

  renameAccount(accountId: string, label: string | null): AccountProfileRecord | null {
    const safe = sanitizeAccountId(accountId);
    if (!safe) return null;
    const idx = this.state.accounts.findIndex((a) => a.id === safe);
    if (idx < 0) return null;
    const cur = this.state.accounts[idx]!;
    const trimmed = label?.trim() ?? "";
    const next: AccountProfileRecord = {
      ...cur,
      ...(trimmed ? { label: trimmed } : { label: undefined }),
      updatedAt: Date.now(),
    };
    if (!trimmed) delete next.label;
    this.state.accounts[idx] = next;
    this.persistState();
    return { ...next };
  }

  /**
   * Removes an account from the registry. For non-default profiles, unlinks shared
   * symlinks first and deletes only the isolated profile directory (never `baseHome`).
   */
  removeAccount(accountId: string, opts?: { deleteProfileDir?: boolean }): boolean {
    const safe = sanitizeAccountId(accountId);
    if (!safe) return false;
    const before = this.state.accounts.length;
    this.state.accounts = this.state.accounts.filter((a) => a.id !== safe);
    if (this.state.defaultAccountId === safe) {
      this.state.defaultAccountId = this.state.accounts[0]?.id ?? null;
    }
    this.persistState();

    this.onOrderChange?.();
    if (opts?.deleteProfileDir !== false && safe !== "default") {
      const profileHome = this.getProfileHome(safe);
      this.cleanupProfileLinks?.(profileHome);
      try {
        if (fs.existsSync(profileHome)) {
          fs.rmSync(profileHome, { recursive: true, force: true });
        }
      } catch {
        // ignore cleanup failure
      }
    }
    return this.state.accounts.length !== before;
  }

  /**
   * Cleans up an abandoned pending profile home (never touches `"default"` or registered accounts).
   */
  discardPendingProfile(accountId: string): void {
    const safe = sanitizeAccountId(accountId);
    if (!safe || safe === "default") return;
    if (this.state.accounts.some((a) => a.id === safe)) return;
    const profileHome = this.getProfileHome(safe);
    this.cleanupProfileLinks?.(profileHome);
    try {
      if (fs.existsSync(profileHome)) {
        fs.rmSync(profileHome, { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  }
}
