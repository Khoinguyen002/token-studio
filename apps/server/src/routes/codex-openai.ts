import { CodexOpenAiLoginStartBodySchema } from "@studio/protocol";
import type { Hono } from "hono";
import type { ServerDeps } from "./deps.js";

export function registerCodexOpenAiRoutes(app: Hono, deps: ServerDeps): void {
  const { codexOpenAiService } = deps;

  app.get("/api/codex-openai/status", async (c) => {
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const accountId = c.req.query("accountId")?.trim() || undefined;
    const status = await codexOpenAiService.getStatus({
      force,
      refreshToken: force,
      accountId,
    });
    return c.json({ status });
  });

  app.get("/api/codex-openai/quota", async (c) => {
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const all = c.req.query("all") === "1" || c.req.query("all") === "true";
    const accountId = c.req.query("accountId")?.trim() || undefined;
    if (all) {
      const quotas = await codexOpenAiService.getAllQuotas(force);
      const defaultId = codexOpenAiService.getDefaultAccountId() ?? Object.keys(quotas)[0];
      return c.json({
        quota: defaultId ? quotas[defaultId] : await codexOpenAiService.getQuota({ force }),
        quotas,
      });
    }
    const quota = await codexOpenAiService.getQuota({ force, accountId });
    return c.json({ quota });
  });

  app.post("/api/codex-openai/login/start", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const parsed = CodexOpenAiLoginStartBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    if (parsed.data.mode === "apiKey" && !parsed.data.apiKey?.trim()) {
      return c.json({ error: "apiKey is required when mode is 'apiKey'." }, 400);
    }
    try {
      const result = await codexOpenAiService.startLogin(parsed.data);
      return c.json(result);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/codex-openai/login/cancel", async (c) => {
    const login = await codexOpenAiService.cancelLogin();
    return c.json({ login });
  });

  app.post("/api/codex-openai/accounts/default", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { accountId?: unknown };
    const accountId = typeof body.accountId === "string" ? body.accountId.trim() : "";
    if (!accountId) {
      return c.json({ error: "accountId is required." }, 400);
    }
    try {
      const status = await codexOpenAiService.setDefaultAccount(accountId);
      return c.json({ status });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.patch("/api/codex-openai/accounts/:id", async (c) => {
    const accountId = c.req.param("id")?.trim() ?? "";
    const body = (await c.req.json().catch(() => ({}))) as { label?: unknown };
    const label = typeof body.label === "string" ? body.label : null;
    try {
      const status = await codexOpenAiService.renameAccount(accountId, label);
      return c.json({ status });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/codex-openai/logout", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { accountId?: unknown };
    const accountId = typeof body.accountId === "string" && body.accountId.trim()
      ? body.accountId.trim()
      : undefined;
    try {
      const status = await codexOpenAiService.logout(accountId);
      return c.json({ status });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });
}
