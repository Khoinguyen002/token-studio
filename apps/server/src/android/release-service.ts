import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFile = promisify(execFileCb);

const DEFAULT_REPO = "Khoinguyen002/token-studio";
const DEFAULT_TAG = "android-latest";
const LATEST_CACHE_TTL_MS = 30_000;
const TOKEN_CACHE_TTL_MS = 5 * 60_000;
const API_TIMEOUT_MS = 10_000;
const ASSET_TIMEOUT_MS = 60_000;

export interface AndroidReleaseMetadata {
  versionName?: string;
  versionCode?: number;
  buildType?: "release" | "debug";
  hasFirebase?: boolean;
  commitSha?: string;
  builtAt?: string;
  runId?: string;
}

export interface AndroidLatestInfo extends AndroidReleaseMetadata {
  available: boolean;
  repo: string;
  tag: string;
  reason?: string;
  assetId?: number;
  fileName?: string;
  sizeBytes?: number;
  updatedAt?: string;
  downloadUrl?: string;
}

interface GitHubAsset {
  id?: unknown;
  name?: unknown;
  size?: unknown;
  updated_at?: unknown;
}

interface GitHubReleasePayload {
  updated_at?: unknown;
  published_at?: unknown;
  assets?: GitHubAsset[];
}

export function parseAndroidRelease(
  repo: string,
  tag: string,
  releaseJson: unknown,
  metaJson?: AndroidReleaseMetadata | null,
): AndroidLatestInfo {
  const rel = (releaseJson && typeof releaseJson === "object" ? releaseJson : {}) as GitHubReleasePayload;
  const assets = Array.isArray(rel.assets) ? rel.assets : [];
  const apkAsset =
    assets.find((a) => a?.name === "kstudio-android.apk") ??
    assets.find((a) => typeof a?.name === "string" && a.name.toLowerCase().endsWith(".apk"));

  if (!apkAsset || typeof apkAsset.id !== "number") {
    return {
      available: false,
      repo,
      tag,
      reason: "Release chưa có file APK nào.",
    };
  }

  const rawName = typeof apkAsset.name === "string" ? apkAsset.name : "kstudio-android.apk";
  const metaVersion =
    metaJson?.versionName && metaJson?.versionCode !== undefined
      ? `kstudio-android-v${metaJson.versionName}-b${metaJson.versionCode}.apk`
      : rawName;
  const fileName = metaVersion.replace(/[^A-Za-z0-9._-]/g, "_");
  const updatedAt =
    (typeof apkAsset.updated_at === "string" && apkAsset.updated_at) ||
    (typeof rel.updated_at === "string" && rel.updated_at) ||
    (typeof rel.published_at === "string" && rel.published_at) ||
    undefined;

  return {
    available: true,
    repo,
    tag,
    assetId: apkAsset.id,
    fileName,
    sizeBytes: typeof apkAsset.size === "number" ? apkAsset.size : undefined,
    updatedAt,
    downloadUrl: "/api/android/download",
    ...(metaJson ?? {}),
  };
}

export async function fetchGitHubAssetBytes(
  assetUrl: string,
  token: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<Buffer> {
  const headers: Record<string, string> = {
    Accept: "application/octet-stream",
    "User-Agent": "token-studio",
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetchImpl(assetUrl, {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(ASSET_TIMEOUT_MS),
  });

  if ([301, 302, 303, 307, 308].includes(res.status)) {
    const loc = res.headers.get("location");
    if (!loc) {
      throw new Error(`GitHub asset redirect (${res.status}) missing Location header`);
    }
    const nextUrl = new URL(loc, assetUrl).toString();
    // Strip Authorization so GitHub's signed S3/Objects URL does not reject dual auth.
    const redirected = await fetchImpl(nextUrl, {
      headers: { "User-Agent": "token-studio" },
      signal: AbortSignal.timeout(ASSET_TIMEOUT_MS),
    });
    if (!redirected.ok) {
      throw new Error(`GitHub asset download failed (${redirected.status})`);
    }
    return Buffer.from(await redirected.arrayBuffer());
  }

  if (!res.ok) {
    throw new Error(`GitHub asset fetch failed (${res.status})`);
  }
  return Buffer.from(await res.arrayBuffer());
}

export class AndroidReleaseService {
  private readonly cacheDir: string;
  private readonly repo: string;
  private readonly tag: string;
  private readonly fetchImpl: typeof fetch;
  private readonly customTokenProvider?: () => Promise<string | null>;

  private cachedToken: { value: string | null; expiresAt: number } | null = null;
  private cachedLatest: { info: AndroidLatestInfo; fetchedAt: number } | null = null;
  private readonly downloadInFlight = new Map<
    number,
    Promise<{ filePath: string; fileName: string; sizeBytes: number }>
  >();

  constructor(opts: {
    cacheDir: string;
    repo?: string;
    tag?: string;
    tokenProvider?: () => Promise<string | null>;
    fetchImpl?: typeof fetch;
  }) {
    this.cacheDir = opts.cacheDir;
    this.repo = opts.repo?.trim() || process.env.STUDIO_GITHUB_REPO?.trim() || DEFAULT_REPO;
    this.tag = opts.tag?.trim() || process.env.STUDIO_ANDROID_RELEASE_TAG?.trim() || DEFAULT_TAG;
    this.customTokenProvider = opts.tokenProvider;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async getToken(): Promise<string | null> {
    if (this.customTokenProvider) return this.customTokenProvider();

    const envTok = process.env.STUDIO_GITHUB_TOKEN?.trim();
    if (envTok) return envTok;

    const now = Date.now();
    if (this.cachedToken && this.cachedToken.expiresAt > now) {
      return this.cachedToken.value;
    }

    try {
      const { stdout } = await execFile("gh", ["auth", "token"], { timeout: 5_000 });
      const tok = stdout.trim() || null;
      this.cachedToken = { value: tok, expiresAt: now + (tok ? TOKEN_CACHE_TTL_MS : 15_000) };
      return tok;
    } catch {
      this.cachedToken = { value: null, expiresAt: now + 15_000 };
      return null;
    }
  }

  async getLatest(forceRefresh = false): Promise<AndroidLatestInfo> {
    const now = Date.now();
    if (!forceRefresh && this.cachedLatest && now - this.cachedLatest.fetchedAt < LATEST_CACHE_TTL_MS) {
      return this.cachedLatest.info;
    }

    const token = await this.getToken();
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "token-studio",
    };
    if (token) headers.Authorization = `Bearer ${token}`;

    const releaseUrl = `https://api.github.com/repos/${this.repo}/releases/tags/${encodeURIComponent(this.tag)}`;
    const res = await this.fetchImpl(releaseUrl, {
      headers,
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });

    if (res.status === 404) {
      const info: AndroidLatestInfo = {
        available: false,
        repo: this.repo,
        tag: this.tag,
        reason: "Chưa có bản build Android nào được publish lên GitHub Release.",
      };
      this.cachedLatest = { info, fetchedAt: Date.now() };
      return info;
    }

    if (!res.ok) {
      throw new Error(`GitHub Releases API error (${res.status})`);
    }

    const releaseJson = (await res.json()) as GitHubReleasePayload;
    const assets = Array.isArray(releaseJson?.assets) ? releaseJson.assets : [];
    const metaAsset = assets.find((a) => a?.name === "kstudio-android.json");

    let metaJson: AndroidReleaseMetadata | null = null;
    if (metaAsset && typeof metaAsset.id === "number") {
      try {
        const metaBuf = await fetchGitHubAssetBytes(
          `https://api.github.com/repos/${this.repo}/releases/assets/${metaAsset.id}`,
          token,
          this.fetchImpl,
        );
        const parsed = JSON.parse(metaBuf.toString("utf8")) as AndroidReleaseMetadata;
        if (parsed && typeof parsed === "object") metaJson = parsed;
      } catch {
        // Metadata is optional; continue with base APK asset info.
      }
    }

    const info = parseAndroidRelease(this.repo, this.tag, releaseJson, metaJson);
    this.cachedLatest = { info, fetchedAt: Date.now() };
    return info;
  }

  async getApkFile(): Promise<{ filePath: string; fileName: string; sizeBytes: number } | null> {
    const info = await this.getLatest(false);
    if (!info.available || !info.assetId) return null;

    const assetId = info.assetId;
    const fileName = info.fileName || "kstudio-android.apk";
    fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
    const filePath = path.join(this.cacheDir, `kstudio-${assetId}.apk`);

    try {
      const st = fs.statSync(filePath);
      if (st.isFile() && st.size > 0 && (info.sizeBytes === undefined || st.size === info.sizeBytes)) {
        return { filePath, fileName, sizeBytes: st.size };
      }
    } catch {
      // Cache miss
    }

    const existing = this.downloadInFlight.get(assetId);
    if (existing) return existing;

    const job = (async () => {
      const token = await this.getToken();
      const buf = await fetchGitHubAssetBytes(
        `https://api.github.com/repos/${this.repo}/releases/assets/${assetId}`,
        token,
        this.fetchImpl,
      );
      const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, buf, { mode: 0o600 });
      fs.renameSync(tmp, filePath);

      const keepBase = path.basename(filePath);
      try {
        for (const entry of fs.readdirSync(this.cacheDir)) {
          if (entry !== keepBase && /^kstudio-.*\.apk(\.tmp-.*)?$/.test(entry)) {
            fs.rmSync(path.join(this.cacheDir, entry), { force: true });
          }
        }
      } catch {
        // Ignore cleanup failures
      }

      return { filePath, fileName, sizeBytes: buf.length };
    })().finally(() => {
      this.downloadInFlight.delete(assetId);
    });

    this.downloadInFlight.set(assetId, job);
    return job;
  }
}
