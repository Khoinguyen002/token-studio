import {
  HqApprovalStatusSchema,
  HqDevOpsActionSchema,
  HqSendMessageBodySchema,
  HqTaskStatusSchema,
  PatchHqProfileModelBodySchema,
  UpsertHqAgentProfileSchema,
  UpsertProjectRunbookSchema,
} from "@studio/protocol";
import type { Hono } from "hono";
import { z } from "zod";
import type { ServerDeps } from "../routes/deps.js";
import { HqOrchestratorError } from "./orchestrator.js";
import { buildProfileId } from "./registry.js";
import { assertProjectInNode } from "./scope.js";

const DispatchDevOpsBodySchema = z.object({
  projectId: z.string().min(1),
  nodeId: z.string().min(1).optional(),
  action: HqDevOpsActionSchema,
  files: z.array(z.string().min(1).max(500)).max(100).optional(),
  commitMessage: z.string().trim().min(1).max(200).optional(),
  notes: z.string().max(4_000).optional(),
  skipRestart: z.boolean().optional(),
});

const RequestDeployBodySchema = z.object({
  nodeId: z.string().min(1).optional(),
  files: z.array(z.string().min(1).max(500)).max(100).optional(),
  commitMessage: z.string().trim().min(1).max(200).optional(),
  notes: z.string().max(4_000).optional(),
});

const DecideApprovalBodySchema = z.object({
  nodeId: z.string().min(1).optional(),
  decision: z.enum(["approve", "reject"]),
  note: z.string().max(500).optional(),
});

export function registerHqRoutes(app: Hono, deps: ServerDeps): void {
  const {
    repo,
    hqRegistry,
    hqLockManager,
    hqDevOpsRunner,
    hqApprovalService,
    hqOrchestrator,
    subagentManager,
  } = deps;
  if (!hqRegistry || !hqLockManager || !hqDevOpsRunner) return;

  app.get("/api/hq/models", async (c) => {
    if (!subagentManager) {
      return c.json({ providers: [] });
    }
    const refresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const catalogs = await subagentManager.listValidModels({ excludeMuse: true, refresh });
    const providers = catalogs
      .filter((cat) => cat.adapterId !== "muse")
      .map((cat) => ({
        adapterId: cat.adapterId,
        label: cat.label,
        available: cat.available,
        ...(cat.defaultModel ? { defaultModel: cat.defaultModel } : {}),
        ...(cat.accounts
          ? {
              accounts: cat.accounts.map((a) => ({
                id: a.id,
                ...(a.label ? { label: a.label } : {}),
                ...(a.email ? { email: a.email } : {}),
                ...(a.providerId ? { providerId: a.providerId } : {}),
                isDefault: a.isDefault,
                authenticated: a.authenticated,
                ...(a.defaultModel ? { defaultModel: a.defaultModel } : {}),
                models: (a.models ?? []).map((m) => ({
                  id: m.id,
                  label: m.label,
                  thinkingLevels: m.thinkingLevels,
                  ...(m.defaultThinkingLevel ? { defaultThinkingLevel: m.defaultThinkingLevel } : {}),
                  ...(m.description ? { description: m.description } : {}),
                })),
              })),
            }
          : {}),
        models: cat.models.map((m) => ({
          id: m.id,
          label: m.label,
          thinkingLevels: m.thinkingLevels,
          ...(m.defaultThinkingLevel ? { defaultThinkingLevel: m.defaultThinkingLevel } : {}),
          ...(m.description ? { description: m.description } : {}),
        })),
      }));
    return c.json({ providers });
  });

  app.get("/api/hq/profiles", async (c) => {
    const nodeId = c.req.query("nodeId")?.trim() || null;
    const profiles = repo.listHqAgentProfiles();
    const [effectiveChief, effectiveLeadDefault, effectiveDevops] = await Promise.all([
      hqRegistry.getEffectiveProfile("chief", nodeId),
      hqRegistry.getEffectiveProfile("lead", null),
      hqRegistry.getEffectiveProfile("devops", nodeId),
    ]);
    return c.json({ profiles, effectiveChief, effectiveLeadDefault, effectiveDevops });
  });

  app.put("/api/hq/profiles/:id", async (c) => {
    const id = c.req.param("id").trim();
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const parsed = UpsertHqAgentProfileSchema.safeParse({ ...body, id });
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid HQ profile payload.", details: parsed.error.flatten() },
        400,
      );
    }
    try {
      const profile = repo.upsertHqAgentProfile(parsed.data);
      return c.json({ profile });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.patch("/api/hq/profiles/:id/model", async (c) => {
    const id = c.req.param("id").trim();
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const parsed = PatchHqProfileModelBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid model patch payload.", details: parsed.error.flatten() },
        400,
      );
    }
    try {
      const globalFallbackId =
        parsed.data.role === "chief"
          ? "chief"
          : parsed.data.role === "lead"
            ? "lead:default"
            : "devops";
      const fallback = id !== globalFallbackId ? repo.getHqAgentProfile(globalFallbackId) : null;
      const profile = repo.patchHqProfileModel(id, parsed.data, fallback);
      return c.json({ profile });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete("/api/hq/profiles/:id", (c) => {
    const deleted = repo.deleteHqAgentProfile(c.req.param("id").trim());
    if (!deleted) return c.json({ error: "Profile not found." }, 404);
    return c.json({ ok: true });
  });

  app.get("/api/hq/runbooks", (c) => {
    const projects = repo.listProjects();
    const items = projects.map((project) => ({
      projectId: project.id,
      projectName: project.name,
      nodeId: project.nodeId,
      path: project.path,
      runbook: hqRegistry.getEffectiveRunbook(project),
    }));
    return c.json({ runbooks: items });
  });

  app.get("/api/hq/runbooks/:projectId", (c) => {
    const projectId = c.req.param("projectId");
    const project = repo.getProject(projectId);
    if (!project) return c.json({ error: "Project not found." }, 404);
    return c.json({ runbook: hqRegistry.getEffectiveRunbook(project) });
  });

  app.put("/api/hq/runbooks/:projectId", async (c) => {
    const projectId = c.req.param("projectId");
    const project = repo.getProject(projectId);
    if (!project) return c.json({ error: "Project not found." }, 404);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") {
      return c.json({ error: "Invalid JSON body." }, 400);
    }
    const parsed = UpsertProjectRunbookSchema.safeParse({ ...body, projectId });
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid runbook payload.", details: parsed.error.flatten() },
        400,
      );
    }
    const runbook = repo.upsertProjectRunbook(parsed.data);
    return c.json({ runbook });
  });

  app.get("/api/hq/locks", (c) => {
    const nodeId = c.req.query("nodeId")?.trim() || null;
    const allLocks = hqLockManager.listLocks();
    if (!nodeId) return c.json({ locks: allLocks });
    const nodeProjectIds = new Set(
      repo
        .listProjects()
        .filter((p) => p.nodeId === nodeId)
        .map((p) => p.id),
    );
    return c.json({ locks: allLocks.filter((l) => nodeProjectIds.has(l.projectId)) });
  });

  app.delete("/api/hq/locks/:projectId", (c) => {
    const projectId = c.req.param("projectId");
    const nodeId = c.req.query("nodeId")?.trim() || null;
    if (nodeId) {
      const project = repo.getProject(projectId);
      if (!project) return c.json({ error: "Project not found." }, 404);
      const scope = assertProjectInNode(project, nodeId);
      if (!scope.ok) return c.json({ error: scope.error }, scope.status);
    }
    const released = hqLockManager.release(projectId);
    return c.json({ ok: true, released });
  });

  app.get("/api/hq/devops/session", async (c) => {
    const nodeId = c.req.query("nodeId")?.trim() || null;
    if (!nodeId) {
      return c.json({ error: "nodeId query parameter is required." }, 400);
    }
    try {
      const nodeRec = await deps.sfClient?.getNode(nodeId).catch(() => null);
      const { session, profile } = await hqRegistry.getOrCreateWarmSession(
        "devops",
        null,
        null,
        { nodeId, nodeName: nodeRec?.name ?? null },
      );
      const stats = deps.logStore?.getSessionContextStats?.(
        session.id,
        session.adapterId,
        session.compactedAt ?? undefined,
      );
      return c.json({
        session,
        profile,
        contextStats: {
          lastContextUsedTokens: stats?.lastContextUsedTokens ?? null,
          lastInputTokens: stats?.lastInputTokens ?? 0,
          compactTokenThreshold: profile.compactTokenThreshold ?? 80_000,
        },
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get("/api/hq/lead/session", async (c) => {
    const projectId = c.req.query("projectId")?.trim() || null;
    const nodeId = c.req.query("nodeId")?.trim() || null;
    if (!projectId) {
      return c.json({ error: "projectId query parameter is required." }, 400);
    }
    const project = repo.getProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found." }, 404);
    }
    if (!project.nodeId) {
      return c.json({ error: `Project "${project.name}" has no remote node attached.` }, 400);
    }
    if (nodeId) {
      const scope = assertProjectInNode(project, nodeId);
      if (!scope.ok) return c.json({ error: scope.error }, scope.status);
    }
    try {
      const { session, profile } = await hqRegistry.getOrCreateWarmSession("lead", project);
      const stats = deps.logStore?.getSessionContextStats?.(
        session.id,
        session.adapterId,
        session.compactedAt ?? undefined,
      );
      return c.json({
        session,
        profile,
        contextStats: {
          lastContextUsedTokens: stats?.lastContextUsedTokens ?? null,
          lastInputTokens: stats?.lastInputTokens ?? 0,
          compactTokenThreshold: profile.compactTokenThreshold ?? 80_000,
        },
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get("/api/hq/sessions", (c) => {
    const nodeId = c.req.query("nodeId")?.trim() || null;
    if (!nodeId) {
      return c.json({ error: "nodeId query parameter is required." }, 400);
    }
    const chief = repo.findHqSession({
      hqRole: "chief",
      hqAgentId: buildProfileId("chief", nodeId),
      projectId: null,
    });
    const devops = repo.findHqSession({
      hqRole: "devops",
      hqAgentId: buildProfileId("devops", nodeId),
      projectId: null,
    });
    const rawLeads = repo.listSessions({ nodeId, hqRole: "lead", limit: 200 });
    const seenProjects = new Set<string>();
    const leads = [];
    for (const s of rawLeads) {
      if (!s.projectId || seenProjects.has(s.projectId)) continue;
      seenProjects.add(s.projectId);
      leads.push(s);
    }
    return c.json({ nodeId, chief, devops, leads });
  });

  app.post("/api/hq/devops/dispatch", async (c) => {
    const body = (await c.req.json().catch(() => null)) as unknown;
    const parsed = DispatchDevOpsBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid dispatch payload.", details: parsed.error.flatten() },
        400,
      );
    }
    const nodeId = parsed.data.nodeId ?? c.req.query("nodeId")?.trim() ?? null;
    if (nodeId) {
      const project = repo.getProject(parsed.data.projectId);
      if (!project) return c.json({ error: "Project not found." }, 404);
      const scope = assertProjectInNode(project, nodeId);
      if (!scope.ok) return c.json({ error: scope.error }, scope.status);
    }
    const result = await hqDevOpsRunner.dispatch(parsed.data);
    const statusCode = result.status === "conflict" ? 409 : result.ok ? 200 : 500;
    return c.json(result, statusCode);
  });

  // ---- Mảnh 2: Peek original turn, HQ Tasks, HQ Approvals ----

  app.get("/api/hq/peek/:sessionId/:turnId", (c) => {
    const sessionId = c.req.param("sessionId");
    const turnId = c.req.param("turnId");
    const peek = repo.getTurnForPeek(sessionId, turnId);
    if (!peek) return c.json({ error: "Turn not found." }, 404);
    return c.json(peek);
  });

  app.get("/api/hq/tasks", (c) => {
    const chiefSessionId = c.req.query("chiefSessionId")?.trim() || undefined;
    const projectId = c.req.query("projectId")?.trim() || undefined;
    const nodeId = c.req.query("nodeId")?.trim() || undefined;
    const statusRaw = c.req.query("status")?.trim();
    const statuses = statusRaw
      ? statusRaw
          .split(",")
          .map((s) => HqTaskStatusSchema.safeParse(s.trim()))
          .filter((r): r is { success: true; data: z.infer<typeof HqTaskStatusSchema> } => r.success)
          .map((r) => r.data)
      : undefined;
    const limitParam = Number(c.req.query("limit") ?? "100");
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(Math.floor(limitParam), 1), 200) : 100;
    const tasks = repo.listHqTasks({ chiefSessionId, projectId, nodeId, statuses, limit });
    return c.json({ tasks });
  });

  app.post("/api/hq/tasks/:id/deploy", async (c) => {
    if (!hqApprovalService) return c.json({ error: "HQ approval service not available." }, 503);
    const taskId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as unknown;
    const parsed = RequestDeployBodySchema.safeParse(body ?? {});
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid deploy request.", details: parsed.error.flatten() },
        400,
      );
    }
    const expectedNodeId = parsed.data.nodeId ?? c.req.query("nodeId")?.trim() ?? null;
    const res = await hqApprovalService.requestDeployApproval({
      taskId,
      files: parsed.data.files,
      commitMessage: parsed.data.commitMessage,
      notes: parsed.data.notes,
      expectedNodeId,
    });
    if (!res.ok) return c.json({ error: res.error }, res.status as 400);
    return c.json(res);
  });

  app.post("/api/hq/tasks/:id/cancel", async (c) => {
    const taskId = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as { nodeId?: unknown } | null;
    const bodyNodeId = typeof body?.nodeId === "string" && body.nodeId.trim() ? body.nodeId.trim() : null;
    const expectedNodeId = bodyNodeId ?? c.req.query("nodeId")?.trim() ?? null;
    if (hqOrchestrator) {
      const res = hqOrchestrator.cancelTask(taskId, { expectedNodeId });
      if (!res.ok) return c.json({ error: res.error }, res.status as 400);
      return c.json(res);
    }
    if (!hqApprovalService) return c.json({ error: "HQ approval service not available." }, 503);
    const res = hqApprovalService.cancelTask(taskId, { expectedNodeId });
    if (!res.ok) return c.json({ error: res.error }, res.status as 400);
    return c.json(res);
  });

  // ---- Mảnh 3: Chief HQ Bootstrap, Messaging & Archive ----

  app.get("/api/hq/bootstrap", async (c) => {
    if (!hqOrchestrator) return c.json({ error: "HQ orchestrator not available." }, 503);
    const nodeId = c.req.query("nodeId")?.trim() || null;
    const limitParam = Number(c.req.query("limit") ?? "30");
    const turnLimit = Number.isFinite(limitParam) ? Math.min(Math.max(Math.floor(limitParam), 1), 100) : 30;
    try {
      const state = await hqOrchestrator.getBootstrapState({ nodeId, turnLimit });
      return c.json(state);
    } catch (err) {
      if (err instanceof HqOrchestratorError) {
        return c.json({ error: err.message, code: err.code }, err.status as 400);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post("/api/hq/message", async (c) => {
    if (!hqOrchestrator) return c.json({ error: "HQ orchestrator not available." }, 503);
    const body = (await c.req.json().catch(() => null)) as unknown;
    const parsed = HqSendMessageBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid message payload.", details: parsed.error.flatten() },
        400,
      );
    }
    try {
      const res = await hqOrchestrator.sendOwnerMessage(parsed.data);
      return c.json(res);
    } catch (err) {
      if (err instanceof HqOrchestratorError) {
        return c.json({ error: err.message, code: err.code }, err.status as 400);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post("/api/hq/archive-old", async (c) => {
    if (!hqOrchestrator) return c.json({ error: "HQ orchestrator not available." }, 503);
    const body = (await c.req.json().catch(() => null)) as { nodeId?: unknown } | null;
    const nodeId = typeof body?.nodeId === "string" && body.nodeId.trim() ? body.nodeId.trim() : null;
    try {
      const res = await hqOrchestrator.archiveOldChiefHistory({ nodeId });
      return c.json(res);
    } catch (err) {
      if (err instanceof HqOrchestratorError) {
        return c.json({ error: err.message, code: err.code }, err.status as 400);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.get("/api/hq/approvals", (c) => {
    const statusRaw = c.req.query("status")?.trim();
    const parsedStatus = statusRaw ? HqApprovalStatusSchema.safeParse(statusRaw) : null;
    const chiefSessionId = c.req.query("chiefSessionId")?.trim() || undefined;
    const nodeId = c.req.query("nodeId")?.trim() || undefined;
    const taskId = c.req.query("taskId")?.trim() || undefined;
    const limitParam = Number(c.req.query("limit") ?? "100");
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(Math.floor(limitParam), 1), 200) : 100;
    const approvals = repo.listHqApprovals({
      status: parsedStatus?.success ? parsedStatus.data : undefined,
      chiefSessionId,
      taskId,
      nodeId,
      limit,
    });
    return c.json({ approvals });
  });

  app.post("/api/hq/approvals/:id/decide", async (c) => {
    if (!hqApprovalService) return c.json({ error: "HQ approval service not available." }, 503);
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => null)) as unknown;
    const parsed = DecideApprovalBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid decision payload.", details: parsed.error.flatten() },
        400,
      );
    }
    const expectedNodeId = parsed.data.nodeId ?? c.req.query("nodeId")?.trim() ?? null;
    const res = await hqApprovalService.decideApproval(id, parsed.data.decision, parsed.data.note, {
      expectedNodeId,
    });
    if (!res.ok) return c.json({ error: res.error }, res.status as 400);
    return c.json(res);
  });
}
