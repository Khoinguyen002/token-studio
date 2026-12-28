import {
  HqApprovalStatusSchema,
  HqDevOpsActionSchema,
  HqSendMessageBodySchema,
  HqTaskStatusSchema,
  UpsertHqAgentProfileSchema,
  UpsertProjectRunbookSchema,
} from "@studio/protocol";
import type { Hono } from "hono";
import { z } from "zod";
import type { ServerDeps } from "../routes/deps.js";
import { HqOrchestratorError } from "./orchestrator.js";

const DispatchDevOpsBodySchema = z.object({
  projectId: z.string().min(1),
  action: HqDevOpsActionSchema,
  files: z.array(z.string().min(1).max(500)).max(100).optional(),
  commitMessage: z.string().trim().min(1).max(200).optional(),
  notes: z.string().max(4_000).optional(),
  skipRestart: z.boolean().optional(),
});

const RequestDeployBodySchema = z.object({
  files: z.array(z.string().min(1).max(500)).max(100).optional(),
  commitMessage: z.string().trim().min(1).max(200).optional(),
  notes: z.string().max(4_000).optional(),
});

const DecideApprovalBodySchema = z.object({
  decision: z.enum(["approve", "reject"]),
  note: z.string().max(500).optional(),
});

export function registerHqRoutes(app: Hono, deps: ServerDeps): void {
  const { repo, hqRegistry, hqLockManager, hqDevOpsRunner, hqApprovalService, hqOrchestrator } = deps;
  if (!hqRegistry || !hqLockManager || !hqDevOpsRunner) return;

  app.get("/api/hq/profiles", async (c) => {
    const profiles = repo.listHqAgentProfiles();
    const [effectiveChief, effectiveLeadDefault, effectiveDevops] = await Promise.all([
      hqRegistry.getEffectiveProfile("chief", null),
      hqRegistry.getEffectiveProfile("lead", null),
      hqRegistry.getEffectiveProfile("devops", null),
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
    const locks = hqLockManager.listLocks();
    return c.json({ locks });
  });

  app.delete("/api/hq/locks/:projectId", (c) => {
    const projectId = c.req.param("projectId");
    const released = hqLockManager.release(projectId);
    return c.json({ ok: true, released });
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
    const tasks = repo.listHqTasks({ chiefSessionId, projectId, statuses, limit });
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
    const res = await hqApprovalService.requestDeployApproval({
      taskId,
      files: parsed.data.files,
      commitMessage: parsed.data.commitMessage,
      notes: parsed.data.notes,
    });
    if (!res.ok) return c.json({ error: res.error }, res.status as 400);
    return c.json(res);
  });

  app.post("/api/hq/tasks/:id/cancel", (c) => {
    const taskId = c.req.param("id");
    if (hqOrchestrator) {
      const res = hqOrchestrator.cancelTask(taskId);
      if (!res.ok) return c.json({ error: res.error }, res.status as 400);
      return c.json(res);
    }
    if (!hqApprovalService) return c.json({ error: "HQ approval service not available." }, 503);
    const res = hqApprovalService.cancelTask(taskId);
    if (!res.ok) return c.json({ error: res.error }, res.status as 400);
    return c.json(res);
  });

  // ---- Mảnh 3: Chief HQ Bootstrap, Messaging & Archive ----

  app.get("/api/hq/bootstrap", async (c) => {
    if (!hqOrchestrator) return c.json({ error: "HQ orchestrator not available." }, 503);
    const limitParam = Number(c.req.query("limit") ?? "30");
    const turnLimit = Number.isFinite(limitParam) ? Math.min(Math.max(Math.floor(limitParam), 1), 100) : 30;
    const state = await hqOrchestrator.getBootstrapState({ turnLimit });
    return c.json(state);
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
    const res = await hqOrchestrator.archiveOldChiefHistory();
    return c.json(res);
  });

  app.get("/api/hq/approvals", (c) => {
    const statusRaw = c.req.query("status")?.trim();
    const parsedStatus = statusRaw ? HqApprovalStatusSchema.safeParse(statusRaw) : null;
    const chiefSessionId = c.req.query("chiefSessionId")?.trim() || undefined;
    const taskId = c.req.query("taskId")?.trim() || undefined;
    const limitParam = Number(c.req.query("limit") ?? "100");
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(Math.floor(limitParam), 1), 200) : 100;
    const approvals = repo.listHqApprovals({
      status: parsedStatus?.success ? parsedStatus.data : undefined,
      chiefSessionId,
      taskId,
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
    const res = await hqApprovalService.decideApproval(id, parsed.data.decision, parsed.data.note);
    if (!res.ok) return c.json({ error: res.error }, res.status as 400);
    return c.json(res);
  });
}
