import crypto from "node:crypto";
import type http from "node:http";

export interface CloudflareAccessConfig {
  teamDomain: string; // e.g. "myteam.cloudflareaccess.com" (normalized, no scheme)
  audTags: string[]; // Cloudflare Access Application Audience (AUD) tag(s)
  allowedEmails: string[]; // Optional lowercase email allowlist (empty = allow any valid CF Access user for this AUD)
  allowHeaderOnlyFallback: boolean; // Default false (fail-closed)
}

export interface CfAccessVerifyResult {
  ok: boolean;
  email?: string;
  sub?: string;
  reason?: string;
}

interface JwkKey {
  kid?: string;
  kty?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
}

interface CachedVerification {
  email?: string;
  sub?: string;
  expiresAtMs: number;
}

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000;
const JWKS_MIN_REFRESH_INTERVAL_MS = 30 * 1000;
const VERIFIED_TOKEN_CACHE_TTL_MS = 60 * 1000;
const CLOCK_SKEW_SEC = 30;
const MAX_VERIFIED_CACHE_ENTRIES = 256;

export function normalizeCfTeamDomain(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/\/.*$/, "");
}

function decodeBase64UrlJson<T>(segment: string): T | null {
  try {
    const buf = Buffer.from(segment, "base64url");
    return JSON.parse(buf.toString("utf8")) as T;
  } catch {
    return null;
  }
}

function parseCookieHeader(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

export function extractCfAccessJwt(headers: {
  get?: (name: string) => string | undefined;
  raw?: http.IncomingHttpHeaders;
}): string | null {
  if (headers.get) {
    const assertion = headers.get("cf-access-jwt-assertion")?.trim();
    if (assertion) return assertion;
    return parseCookieHeader(headers.get("cookie"), "CF_Authorization");
  }
  const raw = headers.raw ?? {};
  const assertion =
    typeof raw["cf-access-jwt-assertion"] === "string"
      ? raw["cf-access-jwt-assertion"].trim()
      : "";
  if (assertion) return assertion;
  const cookieStr = typeof raw.cookie === "string" ? raw.cookie : undefined;
  return parseCookieHeader(cookieStr, "CF_Authorization");
}

function extractCfEmailHeader(headers: {
  get?: (name: string) => string | undefined;
  raw?: http.IncomingHttpHeaders;
}): string {
  if (headers.get) {
    return headers.get("cf-access-authenticated-user-email")?.trim().toLowerCase() ?? "";
  }
  const raw = headers.raw ?? {};
  return typeof raw["cf-access-authenticated-user-email"] === "string"
    ? raw["cf-access-authenticated-user-email"].trim().toLowerCase()
    : "";
}

/**
 * Cryptographic Cloudflare Access JWT verifier (RS256 via Node native `node:crypto`).
 * Verifies signature against `https://<teamDomain>/cdn-cgi/access/certs`, plus `iss`, `aud`,
 * `exp`, `nbf`, and optional `email` allowlist.
 */
export class CloudflareAccessVerifier {
  private readonly cfg: CloudflareAccessConfig;
  private readonly allowedEmailSet: Set<string>;
  private readonly audSet: Set<string>;
  private keysByKid = new Map<string, crypto.KeyObject>();
  private jwksFetchedAt = 0;
  private lastRefreshAttemptAt = 0;
  private inFlightFetch: Promise<void> | null = null;
  private readonly verifiedCache = new Map<string, CachedVerification>();

  constructor(cfg: CloudflareAccessConfig) {
    this.cfg = {
      ...cfg,
      teamDomain: normalizeCfTeamDomain(cfg.teamDomain),
    };
    this.audSet = new Set(this.cfg.audTags.map((a) => a.trim()).filter(Boolean));
    this.allowedEmailSet = new Set(
      this.cfg.allowedEmails.map((e) => e.trim().toLowerCase()).filter(Boolean),
    );
  }

  get isJwtConfigured(): boolean {
    return Boolean(this.cfg.teamDomain && this.audSet.size > 0);
  }

  get mode(): "jwt" | "header-only" | "unconfigured" {
    if (this.isJwtConfigured) return "jwt";
    if (this.cfg.allowHeaderOnlyFallback) return "header-only";
    return "unconfigured";
  }

  private async ensureKeys(forceRefresh = false): Promise<void> {
    const now = Date.now();
    if (!forceRefresh && this.keysByKid.size > 0 && now - this.jwksFetchedAt < JWKS_CACHE_TTL_MS) {
      return;
    }
    if (forceRefresh && now - this.lastRefreshAttemptAt < JWKS_MIN_REFRESH_INTERVAL_MS) {
      return;
    }
    if (this.inFlightFetch) {
      return this.inFlightFetch;
    }

    this.lastRefreshAttemptAt = now;
    const certsUrl = `https://${this.cfg.teamDomain}/cdn-cgi/access/certs`;
    this.inFlightFetch = (async () => {
      const res = await fetch(certsUrl, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) {
        throw new Error(`Failed to fetch Cloudflare Access JWKS (${res.status})`);
      }
      const data = (await res.json()) as { keys?: JwkKey[] };
      const nextMap = new Map<string, crypto.KeyObject>();
      for (const jwk of data.keys ?? []) {
        if (!jwk.kid || jwk.kty !== "RSA") continue;
        try {
          const pubKey = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: "jwk" });
          nextMap.set(jwk.kid, pubKey);
        } catch {
          // skip malformed key
        }
      }
      if (nextMap.size === 0) {
        throw new Error("Cloudflare Access JWKS contained no valid RSA public keys");
      }
      this.keysByKid = nextMap;
      this.jwksFetchedAt = Date.now();
    })().finally(() => {
      this.inFlightFetch = null;
    });

    return this.inFlightFetch;
  }

  /**
   * Injectable key loader for unit testing without external network calls.
   */
  setPublicKeyForTesting(kid: string, publicKey: crypto.KeyObject): void {
    this.keysByKid.set(kid, publicKey);
    this.jwksFetchedAt = Date.now();
  }

  async verifyHeaders(headers: {
    get?: (name: string) => string | undefined;
    raw?: http.IncomingHttpHeaders;
  }): Promise<CfAccessVerifyResult> {
    if (!this.isJwtConfigured) {
      if (!this.cfg.allowHeaderOnlyFallback) {
        return {
          ok: false,
          reason:
            "CF Access JWT verification is not configured (set STUDIO_CF_ACCESS_TEAM_DOMAIN and STUDIO_CF_ACCESS_AUD)",
        };
      }
      const email = extractCfEmailHeader(headers);
      const jwt = extractCfAccessJwt(headers);
      if (!email && !jwt) {
        return { ok: false, reason: "Missing Cloudflare Access headers" };
      }
      if (this.allowedEmailSet.size > 0 && (!email || !this.allowedEmailSet.has(email))) {
        return { ok: false, reason: "Cloudflare Access email not in allowlist" };
      }
      return { ok: true, email: email || undefined };
    }

    const token = extractCfAccessJwt(headers);
    if (!token) {
      return { ok: false, reason: "Missing Cf-Access-Jwt-Assertion header or CF_Authorization cookie" };
    }

    return this.verifyJwt(token);
  }

  async verifyJwt(token: string): Promise<CfAccessVerifyResult> {
    if (!this.isJwtConfigured) {
      return { ok: false, reason: "CF Access verifier not configured" };
    }

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const nowMs = Date.now();
    const cached = this.verifiedCache.get(tokenHash);
    if (cached && cached.expiresAtMs > nowMs) {
      return { ok: true, email: cached.email, sub: cached.sub };
    }

    const parts = token.split(".");
    if (parts.length !== 3) {
      return { ok: false, reason: "Malformed JWT structure" };
    }
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerB64);
    const payload = decodeBase64UrlJson<{
      iss?: string;
      aud?: string | string[];
      exp?: number;
      nbf?: number;
      email?: string;
      sub?: string;
    }>(payloadB64);

    if (!header || !payload) {
      return { ok: false, reason: "Invalid JWT base64url JSON" };
    }
    if (header.alg !== "RS256" || !header.kid) {
      return { ok: false, reason: `Unsupported JWT alg (${header.alg ?? "none"}) or missing kid` };
    }

    const expectedIss = `https://${this.cfg.teamDomain}`;
    if (payload.iss !== expectedIss) {
      return { ok: false, reason: "JWT issuer mismatch" };
    }

    const tokenAuds = Array.isArray(payload.aud)
      ? payload.aud
      : typeof payload.aud === "string"
        ? [payload.aud]
        : [];
    const audMatches = tokenAuds.some((a) => this.audSet.has(a));
    if (!audMatches) {
      return { ok: false, reason: "JWT audience (AUD) mismatch" };
    }

    const nowSec = Math.floor(nowMs / 1000);
    if (typeof payload.exp !== "number" || payload.exp <= nowSec - CLOCK_SKEW_SEC) {
      return { ok: false, reason: "JWT expired" };
    }
    if (typeof payload.nbf === "number" && payload.nbf > nowSec + CLOCK_SKEW_SEC) {
      return { ok: false, reason: "JWT not yet valid (nbf)" };
    }

    const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : undefined;
    if (this.allowedEmailSet.size > 0 && (!email || !this.allowedEmailSet.has(email))) {
      return { ok: false, reason: "JWT email not in STUDIO_CF_ACCESS_ALLOWED_EMAILS allowlist" };
    }

    try {
      await this.ensureKeys(false);
    } catch (err) {
      return {
        ok: false,
        reason: err instanceof Error ? err.message : "Failed to load Cloudflare Access JWKS",
      };
    }

    let publicKey = this.keysByKid.get(header.kid);
    if (!publicKey) {
      try {
        await this.ensureKeys(true);
        publicKey = this.keysByKid.get(header.kid);
      } catch {
        // ignore refresh error; handled below
      }
    }
    if (!publicKey) {
      return { ok: false, reason: `Unknown JWT key id (${header.kid})` };
    }

    const signingInput = Buffer.from(`${headerB64}.${payloadB64}`, "utf8");
    const sigBuf = Buffer.from(sigB64, "base64url");
    const valid = crypto.verify("RSA-SHA256", signingInput, publicKey, sigBuf);
    if (!valid) {
      return { ok: false, reason: "Invalid JWT cryptographic signature" };
    }

    if (this.verifiedCache.size >= MAX_VERIFIED_CACHE_ENTRIES) {
      this.verifiedCache.clear();
    }
    const tokenExpMs = payload.exp * 1000;
    this.verifiedCache.set(tokenHash, {
      email,
      sub: typeof payload.sub === "string" ? payload.sub : undefined,
      expiresAtMs: Math.min(tokenExpMs, nowMs + VERIFIED_TOKEN_CACHE_TTL_MS),
    });

    return { ok: true, email, sub: typeof payload.sub === "string" ? payload.sub : undefined };
  }
}
