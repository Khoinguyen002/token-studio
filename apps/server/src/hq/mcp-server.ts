import crypto from "node:crypto";
import {
  HqDeployScopeSchema,
  type AdapterId,
  type HqMcpConfig,
  type HqPersistentRole,
} from "@studio/protocol";
import type { Context } from "hono";
import { z } from "zod";
import type { TurnToolGate } from "../agent/turn-tool-gate.js";
import type { StudioRepository } from "../db/repository.js";
import { redactString } from "../logging/redact.js";
import type { SfClient } from "../nodes/sf-client.js";
import type { HqApprovalService } from "./approval-service.js";
import type { ProjectWriteLockManager } from "./lock-manager.js";
import type { HqOrchestrator } from "./orchestrator.js";
import type { HqRegistryService } from "./registry.js";

const MCP_TOKEN_ENV_VAR = "STUDIO_HQ_MCP_TOKEN";

export interface HqMcpTurnContext {
  role: HqPersistentRole;
  sessionId: string;
  turnId: string;
  projectId: string | null;
  nodeId?: string | null;
  turnGate?: TurnToolGate;
  closed: boolean;
}

const CHIEF_TOOL_NAMES = new Set([
  "hq_list_projects",
  "hq_list_active_tasks",
  "hq_dispatch_project",
  "hq_request_deploy",
  "hq_dispatch_devops_readonly",
  "hq_cancel_task",
]);

const LEAD_TOOL_NAMES = new Set([
  "hq_get_project_board",
  "hq_assign_worker",
  "hq_report_to_chief",
]);

const DEVOPS_TOOL_NAMES = new Set([
  "hq_get_runbook",
  "hq_update_runbook",
  "hq_check_deploy_safety",
  "hq_run_verify",
  "hq_mark_pending_restart",
  "hq_report_deploy",
]);

function buildSafeVerifyCommand(deployScript: string | null): { ok: true; command: string } | { ok: false; error: string } {
  const trimmed = deployScript?.trim() ?? "";
  if (!trimmed) {
    return {
      ok: true,
      command: "git status --short --branch && git rev-parse HEAD && (git rev-parse origin/main 2>/dev/null || true)",
    };
  }
  if (
    !/^(?:(?:node|bash|sh)\s+)?[A-Za-z0-9._/-]+$/.test(trimmed) ||
    trimmed.includes("..") ||
    /[;&|`$><\n\r]/.test(trimmed)
  ) {
    return { ok: false, error: `Unsafe deployScript in runbook; cannot run verify: ${trimmed}` };
  }
  const scriptPath = trimmed.replace(/^(?:node|bash|sh)\s+/, "");
  if (scriptPath.startsWith("/")) {
    return { ok: false, error: `deployScript must be a relative path inside the project: ${trimmed}` };
  }
  return { ok: true, command: `${trimmed} --verify-only` };
}

const DispatchProjectArgsSchema = z.object({
  projectId: z.string().min(1),
  instruction: z.string().trim().min(1).max(8_000),
  refTaskId: z.string().min(1).optional(),
  refSessionId: z.string().min(1).optional(),
  refTurnId: z.string().min(1).optional(),
});

const RequestDeployArgsSchema = z.object({
  taskId: z.string().min(1),
  files: z.array(z.string().min(1).max(500)).max(100).optional(),
  commitMessage: z.string().trim().min(1).max(200).optional(),
  notes: z.string().max(4_000).optional(),
});

const DevOpsReadonlyArgsSchema = z.object({
  projectId: z.string().min(1),
  action: z.enum(["check", "verify"]),
  notes: z.string().max(4_000).optional(),
});

const CancelTaskArgsSchema = z.object({
  taskId: z.string().min(1),
});

const ListActiveTasksArgsSchema = z.object({
  projectId: z.string().min(1).optional(),
});

const WorkerAdapterSchema = z.enum([
  "claude-code",
  "codex",
  "codex-openai",
  "opencode",
  "acp",
  "agy-acp",
  "muse",
]);

const AssignWorkerArgsSchema = z.object({
  mode: z.enum(["new", "reuse"]),
  sessionId: z.string().min(1).optional(),
  role: z.enum(["planner", "coder", "reviewer"]),
  adapterId: WorkerAdapterSchema.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  thinkingLevel: z.string().trim().min(1).max(60).optional(),
  title: z.string().trim().min(1).max(120).optional(),
  prompt: z.string().trim().min(1).max(24_000),
  taskId: z.string().min(1).optional(),
});

const ReportToChiefArgsSchema = z.object({
  taskId: z.string().min(1).optional(),
  headline: z.string().trim().min(1).max(180),
  metricsLine: z.string().trim().max(120).optional(),
  needsDeploy: z.boolean(),
  deployScope: HqDeployScopeSchema.optional(),
  filesChanged: z.array(z.string().min(1).max(500)).max(20).optional(),
});

const OptionalProjectIdSchema = z.object({
  projectId: z.string().min(1).optional(),
});

const UpdateRunbookArgsSchema = z.object({
  projectId: z.string().min(1).optional(),
  deployScript: z.string().max(240).nullable().optional(),
  runbookMarkdown: z.string().max(8_000),
  requireRestartGlobs: z.array(z.string().min(1).max(200)).max(50).optional(),
  webOnlyGlobs: z.array(z.string().min(1).max(200)).max(50).optional(),
});

const MarkPendingRestartArgsSchema = z.object({
  projectId: z.string().min(1).optional(),
  sha: z.string().trim().min(4).max(64),
  scope: z.enum(["server_restart", "sf_binary", "custom"]),
  verifyCommands: z.array(z.string().min(1).max(300)).max(20).optional(),
});

const ReportDeployArgsSchema = z.object({
  taskId: z.string().min(1).optional(),
  status: z.enum(["completed", "failed"]),
  sha: z.string().trim().max(64).optional(),
  verifySummary: z.string().max(500).optional(),
});

function jsonRpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function mcpToolOk(payload: unknown) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: false,
  };
}

function mcpToolErr(message: string) {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

export interface HqMcpServerDeps {
  portProvider: () => number;
  repo: StudioRepository;
  registry: HqRegistryService;
  lockManager: ProjectWriteLockManager;
  approvalService: HqApprovalService;
  orchestrator: HqOrchestrator;
  sfClient?: Pick<SfClient, "exec">;
  countActiveTurns?: () => number;
}

export class HqMcpServer {
  private readonly tokens = new Map<string, HqMcpTurnContext>();

  constructor(private readonly deps: HqMcpServerDeps) {}

  registerTurnToken(params: Omit<HqMcpTurnContext, "closed">): HqMcpConfig {
    const token = `ts-hq-${crypto.randomBytes(12).toString("hex")}`;
    this.tokens.set(token, { ...params, closed: false });
    return {
      url: `http://127.0.0.1:${this.deps.portProvider()}/internal/hq-mcp`,
      bearerToken: token,
      envVarName: MCP_TOKEN_ENV_VAR,
    };
  }

  revokeTurnToken(token: string): void {
    const entry = this.tokens.get(token);
    if (!entry) return;
    entry.closed = true;
    this.tokens.delete(token);
  }

  getActiveEphemeralSecrets(): string[] {
    return [...this.tokens.keys()];
  }

  disposeAll(): void {
    for (const ctx of this.tokens.values()) ctx.closed = true;
    this.tokens.clear();
  }

  getToolDefinitions(role: HqPersistentRole) {
    if (role === "chief") {
      return [
        {
          name: "hq_list_projects",
          description: "List all registered K Studio projects with runbook and write-lock status.",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "hq_list_active_tasks",
          description: "List active HQ tasks as compact Pass-by-Reference receipts (no raw logs).",
          inputSchema: {
            type: "object",
            properties: {
              projectId: { type: "string" },
            },
          },
        },
        {
          name: "hq_dispatch_project",
          description:
            "Asynchronously dispatch an owner request to a project's L2 Project Lead. Attaches a live interactive Card immediately to this turn.",
          inputSchema: {
            type: "object",
            required: ["projectId", "instruction"],
            properties: {
              projectId: { type: "string" },
              instruction: { type: "string", maxLength: 8000 },
              refTaskId: { type: "string" },
              refSessionId: { type: "string" },
              refTurnId: { type: "string" },
            },
          },
        },
        {
          name: "hq_request_deploy",
          description:
            "Request owner approval to deploy a completed/ready task via @devops (auto-approves only when policy is auto_web_only and diff is web-only).",
          inputSchema: {
            type: "object",
            required: ["taskId"],
            properties: {
              taskId: { type: "string" },
              files: { type: "array", items: { type: "string" } },
              commitMessage: { type: "string", maxLength: 200 },
              notes: { type: "string", maxLength: 4000 },
            },
          },
        },
        {
          name: "hq_dispatch_devops_readonly",
          description: "Run a read-only @devops check or verify against a project.",
          inputSchema: {
            type: "object",
            required: ["projectId", "action"],
            properties: {
              projectId: { type: "string" },
              action: { type: "string", enum: ["check", "verify"] },
              notes: { type: "string", maxLength: 4000 },
            },
          },
        },
        {
          name: "hq_cancel_task",
          description: "Cancel an active HQ task and abort its running Lead/Worker turn.",
          inputSchema: {
            type: "object",
            required: ["taskId"],
            properties: {
              taskId: { type: "string" },
            },
          },
        },
      ];
    }

    if (role === "lead") {
      return [
        {
          name: "hq_get_project_board",
          description:
            "Get the compact Project State Board (recent worker sessions, active tasks, write lock, last deployed SHA).",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "hq_assign_worker",
          description:
            "Assign an L3 worker (new or reused real project conversation) to plan, code, or review. Acquires write lock for coder. Returns ONLY a compact receipt (never raw worker text).",
          inputSchema: {
            type: "object",
            required: ["mode", "role", "prompt"],
            properties: {
              mode: { type: "string", enum: ["new", "reuse"] },
              sessionId: { type: "string" },
              role: { type: "string", enum: ["planner", "coder", "reviewer"] },
              adapterId: {
                type: "string",
                enum: ["claude-code", "codex", "codex-openai", "opencode", "acp", "agy-acp", "muse"],
              },
              model: { type: "string" },
              thinkingLevel: { type: "string" },
              title: { type: "string" },
              prompt: { type: "string", maxLength: 24000 },
              taskId: { type: "string" },
            },
          },
        },
        {
          name: "hq_report_to_chief",
          description:
            "Report final compact receipt back to Chief and update the live Card on /hq.",
          inputSchema: {
            type: "object",
            required: ["headline", "needsDeploy"],
            properties: {
              taskId: { type: "string" },
              headline: { type: "string", maxLength: 180 },
              metricsLine: { type: "string", maxLength: 120 },
              needsDeploy: { type: "boolean" },
              deployScope: {
                type: "string",
                enum: ["none", "web_only", "server_restart", "sf_binary", "custom"],
              },
              filesChanged: { type: "array", items: { type: "string" }, maxItems: 20 },
            },
          },
        },
      ];
    }

    return [
      {
        name: "hq_get_runbook",
        description: "Read the authoritative deploy runbook for a project.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
          },
        },
      },
      {
        name: "hq_update_runbook",
        description: "Create or update a project's saved deploy runbook.",
        inputSchema: {
          type: "object",
          required: ["runbookMarkdown"],
          properties: {
            projectId: { type: "string" },
            deployScript: { type: ["string", "null"] },
            runbookMarkdown: { type: "string", maxLength: 8000 },
            requireRestartGlobs: { type: "array", items: { type: "string" } },
            webOnlyGlobs: { type: "array", items: { type: "string" } },
          },
        },
      },
      {
        name: "hq_check_deploy_safety",
        description: "Inspect active turns count and project write lock before restart/deploy.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
          },
        },
      },
      {
        name: "hq_run_verify",
        description:
          "Run the project's saved read-only verification command (e.g. '<deployScript> --verify-only' or read-only git status/HEAD check) on its remote node. Safe in plan mode; never accepts arbitrary shell commands.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
          },
        },
      },
      {
        name: "hq_mark_pending_restart",
        description: "Record a pending restart marker before restarting K Studio services.",
        inputSchema: {
          type: "object",
          required: ["sha", "scope"],
          properties: {
            projectId: { type: "string" },
            sha: { type: "string" },
            scope: { type: "string", enum: ["server_restart", "sf_binary", "custom"] },
            verifyCommands: { type: "array", items: { type: "string" } },
          },
        },
      },
      {
        name: "hq_report_deploy",
        description:
          "Report final deploy status back to an HQ task card. ONLY call this when an explicit hqTaskId was provided in the prompt; skip for standalone or ask_devops runs.",
        inputSchema: {
          type: "object",
          required: ["status"],
          properties: {
            taskId: { type: "string" },
            status: { type: "string", enum: ["completed", "failed"] },
            sha: { type: "string" },
            verifySummary: { type: "string", maxLength: 500 },
          },
        },
      },
    ];
  }

  private isToolAllowedForRole(role: HqPersistentRole, toolName: string): boolean {
    if (role === "chief") return CHIEF_TOOL_NAMES.has(toolName);
    if (role === "lead") return LEAD_TOOL_NAMES.has(toolName);
    return DEVOPS_TOOL_NAMES.has(toolName);
  }

  private async handleToolCall(ctx: HqMcpTurnContext, toolName: string, rawArgs: unknown) {
    if (ctx.closed) {
      return mcpToolErr("Turn has already ended; cannot invoke studio_hq tool.");
    }
    if (!this.isToolAllowedForRole(ctx.role, toolName)) {
      return mcpToolErr(`Tool "${toolName}" is not permitted for HQ role "${ctx.role}".`);
    }

    // ---- Chief tools ----
    if (toolName === "hq_list_projects") {
      return mcpToolOk({ projects: this.deps.orchestrator.listProjects(ctx.nodeId ?? null) });
    }
    if (toolName === "hq_list_active_tasks") {
      const parsed = ListActiveTasksArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      if (parsed.data.projectId && ctx.nodeId) {
        const project = this.deps.repo.getProject(parsed.data.projectId);
        if (!project) return mcpToolErr(`Project not found: ${parsed.data.projectId}`);
        if (project.nodeId !== ctx.nodeId) {
          return mcpToolErr(
            `Project "${project.name}" belongs to node "${project.nodeId ?? "hub"}", not "${ctx.nodeId}".`,
          );
        }
      }
      return mcpToolOk({
        tasks: this.deps.orchestrator.listActiveTasks(parsed.data.projectId, ctx.nodeId ?? null),
      });
    }
    if (toolName === "hq_dispatch_project") {
      const parsed = DispatchProjectArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const res = this.deps.orchestrator.dispatchProject({
        chiefSessionId: ctx.sessionId,
        chiefTurnId: ctx.turnId,
        chiefNodeId: ctx.nodeId ?? null,
        ...parsed.data,
      });
      return res.ok ? mcpToolOk(res) : mcpToolErr(res.error);
    }
    if (toolName === "hq_request_deploy") {
      const parsed = RequestDeployArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const res = await this.deps.approvalService.requestDeployApproval({
        ...parsed.data,
        expectedNodeId: ctx.nodeId ?? null,
        expectedChiefSessionId: ctx.sessionId,
      });
      return res.ok ? mcpToolOk(res) : mcpToolErr(res.error);
    }
    if (toolName === "hq_dispatch_devops_readonly") {
      const parsed = DevOpsReadonlyArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const res = this.deps.orchestrator.dispatchDevOpsReadonly({
        chiefSessionId: ctx.sessionId,
        chiefTurnId: ctx.turnId,
        chiefNodeId: ctx.nodeId ?? null,
        ...parsed.data,
      });
      return res.ok ? mcpToolOk(res) : mcpToolErr(res.error);
    }
    if (toolName === "hq_cancel_task") {
      const parsed = CancelTaskArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const res = this.deps.orchestrator.cancelTask(parsed.data.taskId, {
        expectedNodeId: ctx.nodeId ?? null,
        expectedChiefSessionId: ctx.sessionId,
      });
      return res.ok ? mcpToolOk({ ok: true, taskId: res.task.id, status: res.task.status }) : mcpToolErr(res.error);
    }

    // ---- Lead tools ----
    if (toolName === "hq_get_project_board") {
      if (!ctx.projectId) return mcpToolErr("Lead session is not attached to a project.");
      const board = this.deps.orchestrator.buildProjectBoard(ctx.projectId);
      return board ? mcpToolOk(board) : mcpToolErr("Project not found.");
    }
    if (toolName === "hq_assign_worker") {
      if (!ctx.projectId) return mcpToolErr("Lead session is not attached to a project.");
      const parsed = AssignWorkerArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const res = await this.deps.orchestrator.assignWorker({
        leadSessionId: ctx.sessionId,
        leadProjectId: ctx.projectId,
        ...parsed.data,
        adapterId: parsed.data.adapterId as AdapterId | undefined,
      });
      return res.ok ? mcpToolOk(res) : mcpToolErr(JSON.stringify(res));
    }
    if (toolName === "hq_report_to_chief") {
      if (!ctx.projectId) return mcpToolErr("Lead session is not attached to a project.");
      const parsed = ReportToChiefArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const res = this.deps.orchestrator.reportToChief({
        leadSessionId: ctx.sessionId,
        leadProjectId: ctx.projectId,
        ...parsed.data,
      });
      return res.ok ? mcpToolOk(res) : mcpToolErr(res.error);
    }

    // ---- DevOps tools ----
    if (toolName === "hq_get_runbook") {
      const parsed = OptionalProjectIdSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const pid = parsed.data.projectId ?? ctx.projectId;
      if (!pid) return mcpToolErr("projectId is required.");
      const project = this.deps.repo.getProject(pid);
      if (!project) return mcpToolErr(`Project not found: ${pid}`);
      return mcpToolOk({ runbook: this.deps.registry.getEffectiveRunbook(project) });
    }
    if (toolName === "hq_update_runbook") {
      const parsed = UpdateRunbookArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const pid = parsed.data.projectId ?? ctx.projectId;
      if (!pid) return mcpToolErr("projectId is required.");
      const project = this.deps.repo.getProject(pid);
      if (!project) return mcpToolErr(`Project not found: ${pid}`);
      const existing = this.deps.registry.getEffectiveRunbook(project);
      const saved = this.deps.repo.upsertProjectRunbook({
        projectId: pid,
        deployScript: parsed.data.deployScript !== undefined ? parsed.data.deployScript : existing.deployScript,
        runbookMarkdown: parsed.data.runbookMarkdown,
        requireRestartGlobs: parsed.data.requireRestartGlobs ?? existing.requireRestartGlobs,
        webOnlyGlobs: parsed.data.webOnlyGlobs ?? existing.webOnlyGlobs,
      });
      return mcpToolOk({ runbook: saved });
    }
    if (toolName === "hq_check_deploy_safety") {
      const parsed = OptionalProjectIdSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const pid = parsed.data.projectId ?? ctx.projectId;
      const lock = pid ? this.deps.lockManager.getLock(pid) : null;
      const activeTurnsCount = this.deps.countActiveTurns?.() ?? 0;
      const pendingRestarts = this.deps.repo.listPendingRestarts();
      return mcpToolOk({
        projectId: pid ?? null,
        activeTurnsCount,
        lock,
        pendingRestartsCount: pendingRestarts.length,
        safeToRestart: activeTurnsCount <= 1,
      });
    }
    if (toolName === "hq_run_verify") {
      const parsed = OptionalProjectIdSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const pid = parsed.data.projectId ?? ctx.projectId;
      if (!pid) return mcpToolErr("projectId is required.");
      const project = this.deps.repo.getProject(pid);
      if (!project) return mcpToolErr(`Project not found: ${pid}`);
      if (!project.nodeId) {
        return mcpToolErr(`Project "${project.name}" is missing nodeId.`);
      }
      if (ctx.nodeId && project.nodeId !== ctx.nodeId) {
        return mcpToolErr(
          `Project "${project.name}" belongs to node "${project.nodeId}", not "${ctx.nodeId}".`,
        );
      }
      if (!this.deps.sfClient) {
        return mcpToolErr("Remote node exec client (sfClient) is unavailable.");
      }
      const runbook = this.deps.registry.getEffectiveRunbook(project);
      const safeCmd = buildSafeVerifyCommand(runbook.deployScript);
      if (!safeCmd.ok) return mcpToolErr(safeCmd.error);
      try {
        const execRes = await this.deps.sfClient.exec(
          project.nodeId,
          safeCmd.command,
          project.path,
          45_000,
        );
        const safeOutput = redactString(execRes.output ?? "").slice(0, 8_000);
        let parsedJson: unknown = undefined;
        try {
          parsedJson = JSON.parse(safeOutput.trim());
        } catch {
          // non-JSON output is fine
        }
        return mcpToolOk({
          ok: execRes.exitCode === 0,
          exitCode: execRes.exitCode,
          projectId: project.id,
          command: safeCmd.command,
          ...(parsedJson !== undefined ? { parsed: parsedJson } : {}),
          output: safeOutput,
          activeTurnsCount: this.deps.countActiveTurns?.() ?? 0,
          lock: this.deps.lockManager.getLock(project.id),
        });
      } catch (err) {
        return mcpToolErr(`Verify command failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (toolName === "hq_mark_pending_restart") {
      const parsed = MarkPendingRestartArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const record = this.deps.repo.createPendingRestart({
        projectId: parsed.data.projectId ?? ctx.projectId ?? null,
        devopsSessionId: ctx.sessionId,
        callerSessionId: null,
        sha: parsed.data.sha,
        scope: parsed.data.scope,
        verifyCommands: parsed.data.verifyCommands ?? [],
      });
      return mcpToolOk({ ok: true, pendingRestart: record });
    }
    if (toolName === "hq_report_deploy") {
      const parsed = ReportDeployArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      if (!parsed.data.taskId) {
        return mcpToolOk({ ok: true, recorded: false });
      }
      const updated = this.deps.repo.updateHqTask(parsed.data.taskId, {
        status: parsed.data.status,
        ...(parsed.data.sha ? { commitSha: parsed.data.sha } : {}),
        ...(parsed.data.verifySummary ? { metricsLine: parsed.data.verifySummary.slice(0, 120) } : {}),
        needsDeploy: parsed.data.status === "failed",
      });
      if (updated) {
        this.deps.orchestrator.emitTaskUpdate(updated);
        return mcpToolOk({ ok: true, taskId: updated.id, status: updated.status });
      }
      return mcpToolErr("Task not found.");
    }

    return mcpToolErr(`Unknown tool: ${toolName}`);
  }

  invokeTool(
    ctx: Omit<HqMcpTurnContext, "closed">,
    toolName: string,
    rawArgs: unknown,
  ) {
    return this.handleToolCall({ ...ctx, closed: false }, toolName, rawArgs);
  }

  async handleRequest(c: Context): Promise<Response> {
    const hostHeader = c.req.header("host") ?? "";
    const hostName = hostHeader.split(":")[0]?.toLowerCase() ?? "";
    if (hostName !== "127.0.0.1" && hostName !== "localhost") {
      return c.json({ error: "Forbidden host" }, 403);
    }

    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const ctx = token ? this.tokens.get(token) : undefined;
    if (!ctx) {
      return c.json({ error: "Unauthorized MCP token" }, 401);
    }

    const method = c.req.method.toUpperCase();
    if (method === "GET") return c.text("Method Not Allowed", 405);
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method !== "POST") return c.text("Method Not Allowed", 405);

    let body: {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json(jsonRpcError(null, -32700, "Parse error"), 400);
    }

    if (body?.jsonrpc !== "2.0" || typeof body.method !== "string") {
      return c.json(jsonRpcError(null, -32600, "Invalid request"), 400);
    }
    const rpcMethod = body.method;
    const id = body.id ?? null;

    if (rpcMethod.startsWith("notifications/")) {
      return new Response(null, { status: 202 });
    }

    if (rpcMethod === "initialize") {
      const protoVer =
        typeof body.params?.protocolVersion === "string"
          ? body.params.protocolVersion
          : "2025-06-18";
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: protoVer,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "studio_hq", version: "1.0.0" },
        }),
        200,
        { "mcp-session-id": ctx.turnId },
      );
    }

    if (rpcMethod === "ping") {
      return c.json(jsonRpcResult(id, {}));
    }

    if (rpcMethod === "tools/list") {
      return c.json(jsonRpcResult(id, { tools: this.getToolDefinitions(ctx.role) }));
    }

    if (rpcMethod === "tools/call") {
      const toolName = typeof body.params?.name === "string" ? body.params.name : "";
      const args = body.params?.arguments;
      const gate = ctx.turnGate?.beginMcpTool(`studio_hq:${toolName}`);
      if (gate && !gate.allowed) {
        return c.json(
          jsonRpcResult(
            id,
            mcpToolErr(
              "Turn is finishing to deliver an incoming user message; stop invoking new tools.",
            ),
          ),
        );
      }
      try {
        const result = await this.handleToolCall(ctx, toolName, args);
        return c.json(jsonRpcResult(id, result));
      } finally {
        gate?.release();
      }
    }

    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`), 404);
  }
}
