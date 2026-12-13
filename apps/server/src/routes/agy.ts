import { AgyHubLoginCompleteBodySchema } from "@studio/protocol";
import type { Hono } from "hono";
import type { ServerDeps } from "./deps.js";

export function registerAgyRoutes(app: Hono, deps: ServerDeps): void {
  const { agyManager } = deps;

  app.get("/api/agy/status", async (c) => {
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const status = await agyManager.probeHub(force);
    return c.json({
      status,
      login: agyManager.getHubLoginState(),
    });
  });

  app.get("/api/agy/quota", async (c) => {
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const quota = await agyManager.getHubQuota(force);
    return c.json({ quota });
  });

  app.post("/api/agy/login/start", async (c) => {
    try {
      const result = await agyManager.startHubLogin();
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

  app.post("/api/agy/logout", async (c) => {
    try {
      const status = await agyManager.logoutHub();
      return c.json({ status, login: agyManager.getHubLoginState() });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });
}
