import crypto from "node:crypto";
import fs from "node:fs";

interface ServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
}

export class FcmUnregisteredError extends Error {}

const FCM_FETCH_TIMEOUT_MS = 10_000;

/**
 * Returns true only when FCM definitively indicates the device registration token
 * is no longer valid/registered — never on generic payload/config errors.
 */
export function isFcmUnregisteredResponse(status: number, bodyText: string): boolean {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: {
        status?: string;
        details?: Array<{ errorCode?: string }>;
      };
    };
    const details = parsed?.error?.details ?? [];
    if (details.some((d) => d?.errorCode === "UNREGISTERED")) return true;
    if (status === 404 && parsed?.error?.status === "NOT_FOUND") return true;
  } catch {
    // fall through to text check
  }
  if (status === 404 && /UNREGISTERED/i.test(bodyText)) return true;
  if (
    status === 400 &&
    /not a valid FCM registration token|invalid registration token/i.test(bodyText)
  ) {
    return true;
  }
  return false;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/**
 * Minimal FCM HTTP v1 sender: signs an RS256 JWT with the Firebase service account
 * (read from a root-owned file outside git), exchanges it for an OAuth token and POSTs messages.
 */
export class FcmClient {
  private account: ServiceAccount | null = null;
  private token: { value: string; expiresAt: number } | null = null;
  private tokenInFlight: Promise<string> | null = null;

  constructor(private readonly serviceAccountPath: string) {
    this.reload();
  }

  reload(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.serviceAccountPath, "utf8")) as ServiceAccount;
      this.account = raw.project_id && raw.client_email && raw.private_key ? raw : null;
    } catch {
      this.account = null;
    }
  }

  get enabled(): boolean {
    if (!this.account) this.reload();
    return Boolean(this.account);
  }

  private async getAccessToken(): Promise<string> {
    const acct = this.account;
    if (!acct) throw new Error("FCM not configured");
    const now = Math.floor(Date.now() / 1000);
    if (this.token && this.token.expiresAt - 60 > now) return this.token.value;
    if (this.tokenInFlight) return this.tokenInFlight;

    this.tokenInFlight = (async () => {
      const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
      const claims = b64url(
        JSON.stringify({
          iss: acct.client_email,
          scope: "https://www.googleapis.com/auth/firebase.messaging",
          aud: "https://oauth2.googleapis.com/token",
          iat: now,
          exp: now + 3600,
        }),
      );
      const signer = crypto.createSign("RSA-SHA256");
      signer.update(`${header}.${claims}`);
      const sig = signer.sign(acct.private_key).toString("base64url");
      const res = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: `${header}.${claims}.${sig}`,
        }),
        signal: AbortSignal.timeout(FCM_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`FCM oauth failed: ${res.status}`);
      const json = (await res.json()) as { access_token: string; expires_in: number };
      this.token = { value: json.access_token, expiresAt: now + json.expires_in };
      return json.access_token;
    })().finally(() => {
      this.tokenInFlight = null;
    });

    return this.tokenInFlight;
  }

  /** Data-only message: the Android app renders the notification itself (tap → deep-link). */
  async send(
    deviceToken: string,
    payload: { title: string; body: string; url: string; tag: string },
  ): Promise<void> {
    if (!this.account) this.reload();
    const acct = this.account;
    if (!acct) throw new Error("FCM not configured");
    const accessToken = await this.getAccessToken();
    const res = await fetch(
      `https://fcm.googleapis.com/v1/projects/${acct.project_id}/messages:send`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          message: {
            token: deviceToken,
            data: payload,
            android: { priority: "HIGH" },
          },
        }),
        signal: AbortSignal.timeout(FCM_FETCH_TIMEOUT_MS),
      },
    );
    if (res.ok) return;
    const text = await res.text().catch(() => "");
    if (isFcmUnregisteredResponse(res.status, text)) {
      throw new FcmUnregisteredError(text.slice(0, 200));
    }
    throw new Error(`FCM send failed ${res.status}: ${text.slice(0, 200)}`);
  }
}
