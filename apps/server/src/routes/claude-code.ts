import {
  CreateClaudeCodeProfileBodySchema,
  SetDefaultClaudeCodeProfileBodySchema,
  TestClaudeCodeBodySchema,
  UpdateClaudeCodeConfigBodySchema,
  UpdateClaudeCodeProfileBodySchema,
} from "@studio/protocol";
import type { Hono } from "hono";
import { ClaudeCodeServiceError } from "../claude-code/service.js";
import type { ServerDeps } from "./deps.js";

function mapServiceErrorStatus(err: unknown): 400 | 404 | 409 | 500 {
  if (err instanceof ClaudeCodeServiceError) {
    if (err.status === 404 || err.status === 409 || err.status === 500) {
      return err.status;
    }
  }
  return 400;
}

export function registerClaudeCodeRoutes(app: Hono, deps: ServerDeps): void {
  app.get("/api/claude-code/status", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const profileId = c.req.query("profileId")?.trim() || undefined;
    try {
      const status = await svc.getStatus({ force, profileId });
      return c.json({ status });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        mapServiceErrorStatus(err),
      );
    }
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
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        mapServiceErrorStatus(err),
      );
    }
  });

  app.post("/api/claude-code/profiles", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = CreateClaudeCodeProfileBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    try {
      const status = await svc.createProfile(parsed.data);
      return c.json({ status }, 201);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        mapServiceErrorStatus(err),
      );
    }
  });

  app.put("/api/claude-code/profiles/:id", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const profileId = c.req.param("id")?.trim() ?? "";
    if (!profileId) {
      return c.json({ error: "profileId is required." }, 400);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = UpdateClaudeCodeProfileBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    try {
      const status = await svc.updateProfile(profileId, parsed.data);
      return c.json({ status });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        mapServiceErrorStatus(err),
      );
    }
  });

  app.delete("/api/claude-code/profiles/:id", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const profileId = c.req.param("id")?.trim() ?? "";
    if (!profileId) {
      return c.json({ error: "profileId is required." }, 400);
    }
    try {
      const status = await svc.deleteProfile(profileId);
      return c.json({ status });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        mapServiceErrorStatus(err),
      );
    }
  });

  app.post("/api/claude-code/profiles/default", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const body = await c.req.json().catch(() => ({}));
    const parsed = SetDefaultClaudeCodeProfileBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    try {
      const status = await svc.setDefaultProfile(parsed.data.profileId);
      return c.json({ status });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        mapServiceErrorStatus(err),
      );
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

  app.post("/api/claude-code/profiles/:id/sync-models", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const profileId = c.req.param("id")?.trim() ?? "";
    if (!profileId) {
      return c.json({ error: "profileId is required." }, 400);
    }
    try {
      const result = await svc.syncProfileModels(profileId);
      return c.json(result);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : String(err) },
        mapServiceErrorStatus(err),
      );
    }
  });

  app.get("/api/claude-code/quota", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const all = c.req.query("all") === "1" || c.req.query("all") === "true";
    const profileId = c.req.query("profileId")?.trim() || undefined;
    if (all) {
      const quotas = await svc.getAllQuotas(force);
      const defaultId = svc.getDefaultProfileId() ?? Object.keys(quotas)[0];
      return c.json({
        quota: defaultId ? quotas[defaultId] : await svc.getQuota({ force }),
        quotas,
      });
    }
    const quota = await svc.getQuota({ force, profileId });
    return c.json({ quota });
  });

  app.get("/api/claude-code/openrouter/endpoints", async (c) => {
    const svc = deps.claudeCodeService;
    if (!svc) {
      return c.json({ error: "Claude Code service is not initialized." }, 503);
    }
    const model = c.req.query("model")?.trim() ?? "";
    if (!model) {
      return c.json({ error: "model query parameter is required." }, 400);
    }
    const profileId = c.req.query("profileId")?.trim() || undefined;
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const result = await svc.fetchOpenRouterEndpoints({ model, profileId, force });
    return c.json(result, result.ok ? 200 : 400);
  });
}
