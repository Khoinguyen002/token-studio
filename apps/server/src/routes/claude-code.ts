import {
  TestClaudeCodeBodySchema,
  UpdateClaudeCodeConfigBodySchema,
} from "@studio/protocol";
import type { Hono } from "hono";
import type { ServerDeps } from "./deps.js";

export function registerClaudeCodeRoutes(app: Hono, deps: ServerDeps): void {
  app.get("/api/claude-code/status", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const status = await svc.getStatus({ force });
    return c.json({ status });
  });

  app.put("/api/claude-code/config", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = UpdateClaudeCodeConfigBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    try {
      const status = await svc.updateConfig(parsed.data);
      return c.json({ status });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/claude-code/test", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = TestClaudeCodeBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    const result = await svc.testConnection(parsed.data);
    return c.json(result, result.ok ? 200 : 400);
  });

  app.post("/api/claude-code/models/fetch", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = TestClaudeCodeBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    const result = await svc.fetchModels(parsed.data);
    return c.json(result, result.ok ? 200 : 400);
  });

  app.get("/api/claude-code/quota", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const quota = await svc.getQuota({ force });
    return c.json({ quota });
  });
}
