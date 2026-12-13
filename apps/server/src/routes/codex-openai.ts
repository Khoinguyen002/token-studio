import { CodexOpenAiLoginStartBodySchema } from "@studio/protocol";
import type { Hono } from "hono";
import type { ServerDeps } from "./deps.js";

export function registerCodexOpenAiRoutes(app: Hono, deps: ServerDeps): void {
  const { codexOpenAiService } = deps;

  app.get("/api/codex-openai/status", async (c) => {
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const status = await codexOpenAiService.getStatus({
      force,
      refreshToken: force,
    });
    return c.json({ status });
  });

  app.get("/api/codex-openai/quota", async (c) => {
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const quota = await codexOpenAiService.getQuota({ force });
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

  app.post("/api/codex-openai/logout", async (c) => {
    try {
      const status = await codexOpenAiService.logout();
      return c.json({ status });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });
}
