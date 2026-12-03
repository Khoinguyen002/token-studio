import crypto from "node:crypto";
import type { Hono } from "hono";
import { extractClientIp, requestEmail } from "../notifications/service.js";
import {
  isAllowedHost,
  isAllowedOrigin,
  safeTokenEquals,
  verifyCloudflareAccessIdentity,
  type ServerDeps,
} from "./deps.js";

/**
 * Strict Host + Auth/Origin security + HTTP Audit Logging middleware for all /api/* routes.
 */
export function registerApiAuthMiddleware(app: Hono, deps: ServerDeps): void {
  const { config, loggerBus, allowedHostSet } = deps;

  app.use("/api/*", async (c, next) => {
    const startedAt = Date.now();
    const reqPath = c.req.path;
    const method = c.req.method;
    const host = c.req.header("host");
    if (!isAllowedHost(host, allowedHostSet)) {
      loggerBus.warn(
        "http",
        "http.forbidden_host",
        `Blocked ${method} ${reqPath} from host ${host || "unknown"}`,
      );
      return c.json({ error: "Forbidden host" }, 403);
    }

    const isDirectAssetRead =
      method === "GET" &&
      (/^\/api\/sessions\/[^/]+\/attachments\/[^/]+$/.test(reqPath) ||
        /^\/api\/nodes\/[^/]+\/agy\/artifact\/raw$/.test(reqPath) ||
        reqPath === "/api/workspace/raw" ||
        reqPath === "/api/android/download");
    const token =
      c.req.header("x-studio-token") ??
      (c.req.header("authorization")?.startsWith("Bearer ")
        ? c.req.header("authorization")?.slice(7).trim()
        : undefined) ??
      (isDirectAssetRead ? c.req.query("token") : undefined);

    const origin = c.req.header("origin");
    const isMutating = !["GET", "HEAD", "OPTIONS"].includes(method);

    const tokenOk = safeTokenEquals(token, config.authToken);
    const cfResult = tokenOk
      ? { ok: false }
      : await verifyCloudflareAccessIdentity(deps, {
          get: (name) => c.req.header(name),
        });

    if (!tokenOk && !cfResult.ok) {
      loggerBus.warn(
        "http",
        "http.unauthorized",
        `Unauthorized ${method} ${reqPath}${cfResult.reason ? ` (${cfResult.reason})` : ""}`,
      );
      return c.json({ error: "Unauthorized: invalid or missing Studio token" }, 401);
    }

    const identity = cfResult.ok ? ((cfResult as { email?: string }).email ?? "cf-access") : "token";
    requestEmail.set(c.req.raw, identity);
    deps.notifications.recordAccess(
      identity,
      extractClientIp((n) => c.req.header(n)),
      c.req.header("user-agent"),
      c.req.header("cf-ipcountry"),
    );

    if (isMutating && origin && !isAllowedOrigin(origin, allowedHostSet)) {
      loggerBus.warn(
        "http",
        "http.forbidden_origin",
        `Forbidden origin ${origin} on ${method} ${reqPath}`,
      );
      return c.json({ error: "Forbidden origin" }, 403);
    }

    await next();

    // Exclude high-frequency polling/log-viewing endpoints to avoid noise & circular logging
    const skipAudit =
      (method === "GET" && reqPath === "/api/health") ||
      (method === "GET" && reqPath.startsWith("/api/logs/")) ||
      (method === "POST" && reqPath === "/api/logs/client");
    if (!skipAudit) {
      const status = c.res.status;
      const durationMs = Date.now() - startedAt;
      if (status >= 400 || isMutating) {
        const sessionMatch = /^\/api\/sessions\/([^/]+)/.exec(reqPath);
        const inferredSessionId =
          c.req.query("sessionId") ||
          (sessionMatch ? decodeURIComponent(sessionMatch[1]!) : undefined);
        const reqTraceId = `req-${crypto.randomUUID().slice(0, 8)}`;
        loggerBus.log({
          level: status >= 500 ? "error" : status >= 400 ? "warn" : "debug",
          subsystem: reqPath.startsWith("/api/workspace/") ? "fs" : "http",
          event:
            status === 409 ? "fs.conflict" : status === 403 ? "security.blocked" : "http.request",
          traceId: reqTraceId,
          sessionId: inferredSessionId,
          durationMs,
          summary: `${method} ${reqPath} -> ${status} (${durationMs}ms)`,
          data: { method, path: reqPath, status },
        });
      }
    }
  });
}
