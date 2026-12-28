import {
  AgyHubLoginCompleteBodySchema,
  AgyHubLoginStartBodySchema,
  AgyOrchestratorUpdateBodySchema,
} from "@studio/protocol";
import type { Hono } from "hono";
import type { ServerDeps } from "./deps.js";

export function registerAgyRoutes(app: Hono, deps: ServerDeps): void {
  const { agyManager } = deps;

  app.get("/api/agy/status", async (c) => {
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const accountId = c.req.query("accountId")?.trim() || undefined;
    const status = await agyManager.probeHub(force, accountId);
    return c.json({
      status,
      login: agyManager.getHubLoginState(),
    });
  });

  app.get("/api/agy/quota", async (c) => {
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const all = c.req.query("all") === "1" || c.req.query("all") === "true";
    const accountId = c.req.query("accountId")?.trim() || undefined;
    const cachedOnly =
      !force && (c.req.query("cachedOnly") === "1" || c.req.query("cachedOnly") === "true");
    if (cachedOnly) {
      const quotas = agyManager.getCachedHubQuotas();
      const targetId = accountId ?? agyManager.getDefaultHubAccountId() ?? Object.keys(quotas)[0];
      return c.json({
        quota: (targetId ? quotas[targetId] : undefined) ?? null,
        quotas,
        pendingRefreshCount: agyManager.getPendingBackgroundRefreshCount("quota"),
      });
    }
    if (all) {
      const quotas = await agyManager.getAllHubQuotas(force);
      const defaultId = agyManager.getDefaultHubAccountId() ?? Object.keys(quotas)[0];
      return c.json({
        quota: (defaultId ? quotas[defaultId] : undefined) ?? (await agyManager.getHubQuota(force)),
        quotas,
        pendingRefreshCount: agyManager.getPendingBackgroundRefreshCount("quota"),
      });
    }
    const quota = await agyManager.getHubQuota(force, accountId);
    return c.json({ quota });
  });

  app.post("/api/agy/login/start", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = AgyHubLoginStartBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    try {
      const result = await agyManager.startHubLogin(parsed.data);
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/agy/login/complete", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = AgyHubLoginCompleteBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    try {
      const result = await agyManager.completeHubLogin(parsed.data.code);
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/agy/login/cancel", async (c) => {
    const login = await agyManager.cancelHubLogin();
    return c.json({ login });
  });

  app.post("/api/agy/accounts/default", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { accountId?: unknown };
    const accountId = typeof body.accountId === "string" ? body.accountId.trim() : "";
    if (!accountId) {
      return c.json({ error: "accountId is required." }, 400);
    }
    try {
      const status = await agyManager.setDefaultHubAccount(accountId);
      return c.json({ status, login: agyManager.getHubLoginState() });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.patch("/api/agy/accounts/:id", async (c) => {
    const accountId = c.req.param("id")?.trim() ?? "";
    const body = (await c.req.json().catch(() => ({}))) as { label?: unknown };
    const label = typeof body.label === "string" ? body.label : null;
    try {
      const status = await agyManager.renameHubAccount(accountId, label);
      return c.json({ status, login: agyManager.getHubLoginState() });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/agy/logout", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { accountId?: unknown };
    const accountId = typeof body.accountId === "string" && body.accountId.trim()
      ? body.accountId.trim()
      : undefined;
    try {
      const status = await agyManager.logoutHub(accountId);
      return c.json({ status, login: agyManager.getHubLoginState() });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get("/api/agy/orchestrator", (c) => {
    return c.json({ orchestrator: agyManager.getHubOrchestratorConfig() });
  });

  app.patch("/api/agy/orchestrator", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = AgyOrchestratorUpdateBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    try {
      const result = await agyManager.setHubOrchestratorConfig(parsed.data);
      return c.json({
        orchestrator: result.orchestrator,
        status: result.status,
        login: agyManager.getHubLoginState(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: msg }, msg.includes("Hub mode") ? 400 : 500);
    }
  });
}
