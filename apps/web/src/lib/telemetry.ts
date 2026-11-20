import type { ClientLogPayload, LogLevel } from "@studio/protocol";

const TOKEN_STORAGE_KEY = "token_studio_auth_token";
const WINDOW_MS = 60_000;
const MAX_REPORTS_PER_WINDOW = 30;
const DEDUP_MS = 2_000;

interface TelemetryContext {
  sessionId?: string;
  turnId?: string;
  wsConnected?: boolean;
}

let currentContext: TelemetryContext = {};
const recentTimestamps: number[] = [];
const recentFingerprints = new Map<string, number>();
let globalHandlersInstalled = false;

export function setClientTelemetryContext(patch: Partial<TelemetryContext>): void {
  currentContext = { ...currentContext, ...patch };
}

export function reportClientLog(
  input: Omit<ClientLogPayload, "level"> & { level?: LogLevel },
): void {
  try {
    const now = Date.now();
    while (recentTimestamps.length > 0 && now - recentTimestamps[0]! > WINDOW_MS) {
      recentTimestamps.shift();
    }
    if (recentTimestamps.length >= MAX_REPORTS_PER_WINDOW) return;

    const level: LogLevel = input.level ?? "error";
    const summary = String(input.summary || "Client UI event").slice(0, 400);
    const event = String(input.event || "ui.error").slice(0, 80);
    const fp = `${level}:${event}:${summary}`;
    const lastSent = recentFingerprints.get(fp);
    if (lastSent && now - lastSent < DEDUP_MS) return;

    recentTimestamps.push(now);
    recentFingerprints.set(fp, now);
    if (recentFingerprints.size > 100) {
      for (const [k, ts] of recentFingerprints) {
        if (now - ts > DEDUP_MS * 5) recentFingerprints.delete(k);
      }
    }

    const sessionId = input.sessionId ?? currentContext.sessionId;
    const turnId = input.turnId ?? currentContext.turnId;
    const payload: ClientLogPayload = {
      level,
      event,
      summary,
      sessionId: sessionId && sessionId !== "__draft__" ? sessionId : undefined,
      turnId,
      data: {
        wsConnected: currentContext.wsConnected,
        pathname: typeof window !== "undefined" ? window.location.pathname : undefined,
        ...(input.data ?? {}),
      },
    };

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const token =
      typeof sessionStorage !== "undefined" ? sessionStorage.getItem(TOKEN_STORAGE_KEY) : null;
    if (token) headers["x-studio-token"] = token;

    void fetch("/api/logs/client", {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {
      // Never recurse or surface telemetry transport errors
    });
  } catch {
    // ignore
  }
}

export function installGlobalErrorHandlers(): void {
  if (globalHandlersInstalled || typeof window === "undefined") return;
  globalHandlersInstalled = true;

  window.addEventListener("error", (ev) => {
    const err = ev.error as Error | undefined;
    const msg = ev.message || err?.message || "Uncaught window error";
    reportClientLog({
      level: "error",
      event: "ui.window_error",
      summary: msg,
      data: {
        filename: ev.filename || undefined,
        lineno: ev.lineno || undefined,
        colno: ev.colno || undefined,
        stack: err?.stack ? err.stack.slice(0, 2000) : undefined,
      },
    });
  });

  window.addEventListener("unhandledrejection", (ev) => {
    const reason = ev.reason;
    const isErr = reason instanceof Error;
    const msg = isErr
      ? reason.message
      : typeof reason === "string"
        ? reason
        : "Unhandled promise rejection";
    if (isErr && reason.name === "AbortError") return;
    reportClientLog({
      level: "error",
      event: "ui.unhandled_rejection",
      summary: msg,
      data: {
        stack: isErr && reason.stack ? reason.stack.slice(0, 2000) : undefined,
      },
    });
  });
}
