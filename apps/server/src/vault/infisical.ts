export interface InfisicalBootstrapConfig {
  siteUrl: string;
  clientId: string;
  clientSecret: string;
  projectId: string;
  environment: string;
  secretPath: string;
}

export interface InfisicalSyncStatus {
  configured: boolean;
  siteUrl?: string;
  environment?: string;
  secretPath?: string;
  loadedCount: number;
  loadedKeys: string[];
  lastSyncedAt: number | null;
  error?: string;
}

export interface InfisicalFetchOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function readInfisicalBootstrapFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): InfisicalBootstrapConfig | null {
  const clientId = env.INFISICAL_CLIENT_ID?.trim() || "";
  const clientSecret = env.INFISICAL_CLIENT_SECRET?.trim() || "";
  const projectId = env.INFISICAL_PROJECT_ID?.trim() || "";
  if (!clientId || !clientSecret || !projectId) {
    return null;
  }
  const siteUrl = (env.INFISICAL_SITE_URL?.trim() || "https://app.infisical.com").replace(
    /\/+$/,
    "",
  );
  const environment = env.INFISICAL_ENVIRONMENT?.trim() || "prod";
  const rawPath = env.INFISICAL_SECRET_PATH?.trim() || "/";
  const secretPath = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;

  return {
    siteUrl,
    clientId,
    clientSecret,
    projectId,
    environment,
    secretPath,
  };
}

/**
 * Authenticates via Infisical Machine Identity Universal Auth and fetches all raw secrets
 * for the configured project/environment/path. Uses zero external dependencies.
 */
export async function fetchInfisicalSecrets(
  cfg: InfisicalBootstrapConfig,
  opts: InfisicalFetchOptions = {},
): Promise<Record<string, string>> {
  const fetchFn = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 12_000;

  const loginUrl = `${cfg.siteUrl}/api/v1/auth/universal-auth/login`;
  const loginRes = await fetchFn(loginUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientId: cfg.clientId,
      clientSecret: cfg.clientSecret,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!loginRes.ok) {
    const errText = await loginRes.text().catch(() => "");
    throw new Error(
      `Infisical Universal Auth failed (HTTP ${loginRes.status})${errText ? `: ${errText.slice(0, 200)}` : ""}`,
    );
  }

  const loginBody = (await loginRes.json()) as { accessToken?: unknown };
  const accessToken = typeof loginBody?.accessToken === "string" ? loginBody.accessToken.trim() : "";
  if (!accessToken) {
    throw new Error("Infisical Universal Auth response did not include accessToken.");
  }

  const params = new URLSearchParams({
    workspaceId: cfg.projectId,
    environment: cfg.environment,
    secretPath: cfg.secretPath,
    expandSecretReferences: "true",
    include_imports: "true",
  });
  const secretsUrl = `${cfg.siteUrl}/api/v3/secrets/raw?${params.toString()}`;
  const secretsRes = await fetchFn(secretsUrl, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!secretsRes.ok) {
    const errText = await secretsRes.text().catch(() => "");
    throw new Error(
      `Infisical secrets fetch failed (HTTP ${secretsRes.status})${errText ? `: ${errText.slice(0, 200)}` : ""}`,
    );
  }

  const secretsBody = (await secretsRes.json()) as {
    secrets?: Array<{ secretKey?: unknown; secretValue?: unknown }>;
    imports?: Array<{
      secrets?: Array<{ secretKey?: unknown; secretValue?: unknown }>;
    }>;
  };

  const out: Record<string, string> = {};

  // Imported secrets first so direct folder secrets override imports
  if (Array.isArray(secretsBody?.imports)) {
    for (const imp of secretsBody.imports) {
      if (!Array.isArray(imp?.secrets)) continue;
      for (const item of imp.secrets) {
        if (typeof item?.secretKey === "string" && typeof item?.secretValue === "string") {
          out[item.secretKey] = item.secretValue;
        }
      }
    }
  }

  if (Array.isArray(secretsBody?.secrets)) {
    for (const item of secretsBody.secrets) {
      if (typeof item?.secretKey === "string" && typeof item?.secretValue === "string") {
        out[item.secretKey] = item.secretValue;
      }
    }
  }

  return out;
}

const BOOTSTRAP_ENV_KEYS = new Set([
  "INFISICAL_SITE_URL",
  "INFISICAL_CLIENT_ID",
  "INFISICAL_CLIENT_SECRET",
  "INFISICAL_PROJECT_ID",
  "INFISICAL_ENVIRONMENT",
  "INFISICAL_SECRET_PATH",
]);

/**
 * Manages centralized static secrets synced from Infisical Cloud (Universal Auth).
 * Static keys pulled from Infisical are injected into `process.env` (except bootstrap keys)
 * and tracked so they can be hot-reloaded without restarting the Hub.
 */
export class InfisicalSecretManager {
  private readonly bootstrap: InfisicalBootstrapConfig | null;
  private readonly fetchImpl?: typeof fetch;
  private readonly targetEnv: NodeJS.ProcessEnv;
  private managedValues = new Map<string, string>();
  private lastSyncedAt: number | null = null;
  private lastError: string | undefined;

  constructor(opts?: {
    bootstrap?: InfisicalBootstrapConfig | null;
    fetchImpl?: typeof fetch;
    targetEnv?: NodeJS.ProcessEnv;
  }) {
    this.targetEnv = opts?.targetEnv ?? process.env;
    this.bootstrap =
      opts?.bootstrap !== undefined
        ? opts.bootstrap
        : readInfisicalBootstrapFromEnv(this.targetEnv);
    this.fetchImpl = opts?.fetchImpl;
  }

  isConfigured(): boolean {
    return this.bootstrap !== null;
  }

  getStatus(): InfisicalSyncStatus {
    return {
      configured: this.bootstrap !== null,
      ...(this.bootstrap
        ? {
            siteUrl: this.bootstrap.siteUrl,
            environment: this.bootstrap.environment,
            secretPath: this.bootstrap.secretPath,
          }
        : {}),
      loadedCount: this.managedValues.size,
      loadedKeys: [...this.managedValues.keys()].sort(),
      lastSyncedAt: this.lastSyncedAt,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  getSecretValuesForRedaction(): string[] {
    const out: string[] = [];
    if (this.bootstrap?.clientSecret) {
      out.push(this.bootstrap.clientSecret);
    }
    for (const val of this.managedValues.values()) {
      if (val && val.length >= 6) out.push(val);
    }
    return out;
  }

  async sync(): Promise<{ status: InfisicalSyncStatus; secrets: Record<string, string> }> {
    if (!this.bootstrap) {
      return { status: this.getStatus(), secrets: {} };
    }
    try {
      const secrets = await fetchInfisicalSecrets(this.bootstrap, {
        fetchImpl: this.fetchImpl,
      });

      // Remove previously managed keys that were deleted in Infisical
      for (const prevKey of this.managedValues.keys()) {
        if (!(prevKey in secrets) && !BOOTSTRAP_ENV_KEYS.has(prevKey)) {
          delete this.targetEnv[prevKey];
        }
      }

      const nextManaged = new Map<string, string>();
      for (const [k, v] of Object.entries(secrets)) {
        if (BOOTSTRAP_ENV_KEYS.has(k)) continue;
        this.targetEnv[k] = v;
        nextManaged.set(k, v);
      }

      this.managedValues = nextManaged;
      this.lastSyncedAt = Date.now();
      this.lastError = undefined;
      return { status: this.getStatus(), secrets };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.lastError = msg;
      throw err;
    }
  }
}
