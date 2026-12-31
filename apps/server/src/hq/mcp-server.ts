import crypto from "node:crypto";
import {
  AskDevOpsStructuredArgsSchema,
  HqDeployScopeSchema,
  type AdapterId,
  type HqMcpConfig,
  type HqPersistentRole,
  type PermissionMode,
} from "@studio/protocol";
import type { Context } from "hono";
import { z } from "zod";
import { isBlockedMusePath, isWriteProtectedMusePath } from "../agent/muse-guard.js";
import type { TurnToolGate } from "../agent/turn-tool-gate.js";
import type { StudioRepository } from "../db/repository.js";
import { redactString } from "../logging/redact.js";
import type { SfClient } from "../nodes/sf-client.js";
import { evaluateDeployScope, type HqApprovalService } from "./approval-service.js";
import type { DevOpsRunner } from "./devops-runner.js";
import type { ProjectWriteLockManager } from "./lock-manager.js";
import type { HqOrchestrator } from "./orchestrator.js";
import { isTokenStudioProject, type HqRegistryService } from "./registry.js";
import type { GracefulRestartController } from "./restart-controller.js";

export { AskDevOpsStructuredArgsSchema };

const MCP_TOKEN_ENV_VAR = "STUDIO_HQ_MCP_TOKEN";

export type HqMcpTokenRole = HqPersistentRole | "caller";

export interface HqMcpTurnContext {
  role: HqMcpTokenRole;
  sessionId: string;
  turnId: string;
  projectId: string | null;
  nodeId?: string | null;
  permissionMode?: PermissionMode;
  adapterId?: AdapterId;
  turnGate?: TurnToolGate;
  closed: boolean;
}

const CALLER_TOOL_NAMES = new Set(["ask_devops"]);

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
  "hq_schedule_restart",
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

const ScheduleRestartArgsSchema = z.object({
  projectId: z.string().min(1).optional(),
  sha: z.string().trim().min(4).max(64).optional(),
  scope: z.enum(["server_restart", "sf_binary", "custom"]).default("server_restart"),
  verifyCommands: z.array(z.string().min(1).max(300)).max(20).optional(),
  reason: z.string().trim().min(1).max(300).optional(),
  maxWaitSeconds: z.number().int().min(10).max(900).optional(),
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
  devOpsRunner?: DevOpsRunner;
  restartController?: GracefulRestartController;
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

  getToolDefinitions(role: HqMcpTokenRole) {
    if (role === "caller") {
      return [
        {
          name: "ask_devops",
          description:
            "Delegate commit, push, build, deploy, restart, pre-deploy check, or prod verification for this project to the persistent node-wide @devops agent. `files` and `commitMessage` are optional — @devops reads this conversation directly via studio_conversations (server-verified callerSessionId) and inspects git status to pick authorized files and write the commit message. You may pass a short untrusted `note` (<= 500 chars) as a context hint only (never overrides DB user messages or safety rules). Mutating actions (`deploy`, `restart`) run automatically when @devops policy is 'auto_deploy'. For token-studio server restarts, @devops schedules a graceful drain-then-restart once active turns reach 0. Long runs (>20s) return status='running' with a 'jobId' — poll with ask_devops({ action: 'status', jobId }) until finished.",
          inputSchema: {
            type: "object",
            required: ["action"],
            additionalProperties: false,
            properties: {
              action: { type: "string", enum: ["deploy", "restart", "check", "verify", "status"] },
              files: {
                type: "array",
                items: { type: "string" },
                maxItems: 100,
                description: "Optional relative file paths to stage, commit, and deploy (if omitted, @devops selects authorized files from git status + conversation).",
              },
              commitMessage: {
                type: "string",
                maxLength: 200,
                description: "Optional single-line Conventional Commit message (if omitted, @devops synthesizes one).",
              },
              note: {
                type: "string",
                maxLength: 500,
                description: "Optional short untrusted context hint (<= 500 chars) for @devops; never overrides DB user messages or safety rules.",
              },
              jobId: {
                type: "string",
                maxLength: 120,
                description: "Optional @devops jobId to poll when action='status'.",
              },
              waitSeconds: {
                type: "integer",
                minimum: 1,
                maximum: 20,
                description: "Max seconds to wait inline (1..20) before returning status='running'.",
              },
            },
          },
        },
      ];
    }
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
            "Report final compact receipt back to Chief and update the live Card on /hq. ONLY call when the prompt explicitly provides a Chief HQ taskId; skip for direct owner conversations.",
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
        description: "Record a pending restart marker before restarting non-Hub K Studio services.",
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
        name: "hq_schedule_restart",
        description:
          "Schedule a graceful drain-then-restart of the token-studio Hub server once all active turns reach 0 (never interrupts active turns). Records or reuses a pending restart marker for post-boot auto-verify.",
        inputSchema: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            sha: { type: "string" },
            scope: { type: "string", enum: ["server_restart", "sf_binary", "custom"] },
            verifyCommands: { type: "array", items: { type: "string" } },
            reason: { type: "string", maxLength: 300 },
            maxWaitSeconds: { type: "integer", minimum: 10, maximum: 900 },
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

  private isToolAllowedForRole(role: HqMcpTokenRole, toolName: string): boolean {
    if (role === "caller") return CALLER_TOOL_NAMES.has(toolName);
    if (role === "chief") return CHIEF_TOOL_NAMES.has(toolName);
    if (role === "lead") return LEAD_TOOL_NAMES.has(toolName);
    return DEVOPS_TOOL_NAMES.has(toolName);
  }

  private async handleAskDevOpsTool(ctx: HqMcpTurnContext, rawArgs: unknown) {
    if (!this.deps.devOpsRunner) {
      return mcpToolErr("@devops runner is not available.");
    }
    if (!ctx.projectId) {
      return mcpToolErr("ask_devops requires a project session bound to a remote node.");
    }
    const project = this.deps.repo.getProject(ctx.projectId);
    if (!project) {
      return mcpToolErr(`Project not found: ${ctx.projectId}`);
    }
    if (!project.nodeId) {
      return mcpToolErr(`Project "${project.name}" is missing nodeId.`);
    }
    const parsed = AskDevOpsStructuredArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      const hasUnrecognized = parsed.error.issues.some((i) => i.code === "unrecognized_keys");
      const hint = hasUnrecognized
        ? " Allowed keys: action, files, commitMessage, note (<= 500 chars untrusted hint), jobId, waitSeconds. @devops reads this conversation directly via studio_conversations using server-verified callerSessionId."
        : "";
      return mcpToolErr(
        `Invalid args for ask_devops: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}.${hint}`,
      );
    }

    const callStartedAt = Date.now();
    const maxInlineWaitMs = Math.min(parsed.data.waitSeconds ?? 18, 20) * 1_000;

    if (parsed.data.action === "status") {
      const targetJob = parsed.data.jobId
        ? this.deps.devOpsRunner.getJob(parsed.data.jobId)
        : this.deps.devOpsRunner.getLatestJobForProject(project.id);
      if (parsed.data.jobId && (!targetJob || targetJob.projectId !== project.id)) {
        return mcpToolErr(`@devops job not found for this project: ${parsed.data.jobId}`);
      }
      if (!targetJob) {
        return mcpToolOk({
          ok: true,
          status: "idle",
          summary: "No active or recent @devops job for this project.",
        });
      }
      const snap =
        targetJob.status === "running"
          ? (await this.deps.devOpsRunner.waitJob(
              targetJob.jobId,
              Math.min(parsed.data.waitSeconds ?? 15, 20) * 1_000,
              ctx.sessionId,
            )) ?? targetJob
          : targetJob;
      if (snap.status !== "running") this.deps.devOpsRunner.markJobObserved(snap.jobId, ctx.sessionId);
      return mcpToolOk(
        snap.status === "running"
          ? {
              ...snap,
              nextStep: `Still running — keep polling with ask_devops({ action: "status", jobId: "${snap.jobId}" }), or end your turn and K Studio will auto-wake you when @devops finishes.`,
            }
          : snap,
      );
    }

    const files = parsed.data.files ?? [];
    for (const f of files) {
      if (isBlockedMusePath(f) || isWriteProtectedMusePath(f)) {
        return mcpToolErr(`Blocked sensitive or protected path in ask_devops files: ${f}`);
      }
    }
    if (parsed.data.commitMessage && /[\r\n]/.test(parsed.data.commitMessage)) {
      return mcpToolErr("commitMessage must be a single line.");
    }
    const isMutating = parsed.data.action === "deploy" || parsed.data.action === "restart";

    if (isMutating) {
      if (ctx.permissionMode === "plan") {
        return mcpToolErr(
          `Plan mode (read-only) cannot ${parsed.data.action}. Switch the session to Accept Edits / auto mode first.`,
        );
      }

      const profile = await this.deps.registry.getEffectiveProfile("devops", project.nodeId);
      const approvalPolicy = profile?.approvalPolicy ?? "auto_deploy";
      const runbook = this.deps.registry.getEffectiveRunbook(project);
      const scopeEval =
        parsed.data.action === "restart"
          ? { scope: "server_restart" as const, requiresRestart: true, isWebOnly: false }
          : evaluateDeployScope(files, runbook);
      const allowedAuto =
        approvalPolicy === "auto_deploy" ||
        (approvalPolicy === "auto_web_only" &&
          parsed.data.action === "deploy" &&
          files.length > 0 &&
          scopeEval.isWebOnly &&
          !scopeEval.requiresRestart);
      if (!allowedAuto) {
        return mcpToolOk({
          ok: false,
          status: "approval_required",
          scope: scopeEval.scope,
          requiresRestart: scopeEval.requiresRestart,
          approvalPolicy,
          summary: `Current @devops policy ("${approvalPolicy}") requires owner approval for scope "${scopeEval.scope}". Switch @devops policy to "auto_deploy" in Settings → Chief HQ or request deploy via Chief HQ.`,
        });
      }

      const activeJob = this.deps.devOpsRunner.getActiveJobForProject(project.id);
      if (activeJob) {
        return mcpToolOk({
          ...activeJob,
          alreadyRunning: true,
          nextStep: `Call ask_devops({ action: "status", jobId: "${activeJob.jobId}" }) instead of starting a duplicate ${parsed.data.action}.`,
        });
      }
    } else {
      const activeJob = this.deps.devOpsRunner.getActiveJobForProject(project.id);
      if (activeJob) {
        const waited =
          (await this.deps.devOpsRunner.waitJob(activeJob.jobId, Math.min(15_000, maxInlineWaitMs))) ??
          activeJob;
        if (waited.status === "running") {
          return mcpToolOk({
            ...waited,
            alreadyRunning: true,
            summary: `@devops đang bận chạy tác vụ trước đó (${waited.action}). Gọi ask_devops(action='status', jobId='${waited.jobId}') để theo dõi.`,
            nextStep: `Call ask_devops({ action: "status", jobId: "${waited.jobId}" }) until finished.`,
          });
        }
      }
    }

    const started = this.deps.devOpsRunner.startJob({
      projectId: project.id,
      action: parsed.data.action,
      files: files.length > 0 ? files : undefined,
      commitMessage: parsed.data.commitMessage,
      callerNote: parsed.data.note,
      callerSessionId: ctx.sessionId,
      callerTurnId: ctx.turnId,
      callerAdapterId: ctx.adapterId,
      fromMuse: false,
      approvedByOwner: false,
    });
    const remainingWaitMs = Math.max(0, 20_000 - (Date.now() - callStartedAt));
    const finalSnap =
      started.alreadyRunning && started.job.status === "running"
        ? started.job
        : remainingWaitMs >= 2_000
          ? (await this.deps.devOpsRunner.waitJob(
              started.job.jobId,
              Math.min(remainingWaitMs, maxInlineWaitMs),
              ctx.sessionId,
            )) ?? started.job
          : started.job;
    if (finalSnap.status !== "running") this.deps.devOpsRunner.markJobObserved(finalSnap.jobId, ctx.sessionId);
    return mcpToolOk(
      finalSnap.status === "running"
        ? {
            ...finalSnap,
            nextStep: `Still running — poll with ask_devops({ action: "status", jobId: "${finalSnap.jobId}" }) instead of re-calling ${parsed.data.action}, or end your turn and K Studio will auto-wake you when @devops finishes.`,
          }
        : finalSnap,
    );
  }

  private async handleToolCall(ctx: HqMcpTurnContext, toolName: string, rawArgs: unknown) {
    if (ctx.closed) {
      return mcpToolErr("Turn has already ended; cannot invoke studio_hq tool.");
    }
    if (!this.isToolAllowedForRole(ctx.role, toolName)) {
      return mcpToolErr(`Tool "${toolName}" is not permitted for HQ role "${ctx.role}".`);
    }

    // ---- Caller tools (all regular project sessions) ----
    if (ctx.role === "caller" && toolName === "ask_devops") {
      return this.handleAskDevOpsTool(ctx, rawArgs);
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
      if (ctx.nodeId && project.nodeId && project.nodeId !== ctx.nodeId) {
        return mcpToolErr(
          `Project "${project.name}" belongs to node "${project.nodeId}", not "${ctx.nodeId}".`,
        );
      }
      return mcpToolOk({ runbook: this.deps.registry.getEffectiveRunbook(project) });
    }
    if (toolName === "hq_update_runbook") {
      const parsed = UpdateRunbookArgsSchema.safeParse(rawArgs);
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const pid = parsed.data.projectId ?? ctx.projectId;
      if (!pid) return mcpToolErr("projectId is required.");
      const project = this.deps.repo.getProject(pid);
      if (!project) return mcpToolErr(`Project not found: ${pid}`);
      if (ctx.nodeId && project.nodeId && project.nodeId !== ctx.nodeId) {
        return mcpToolErr(
          `Project "${project.name}" belongs to node "${project.nodeId}", not "${ctx.nodeId}".`,
        );
      }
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
        pendingRestarts: pendingRestarts.map((r) => ({
          id: r.id,
          projectId: r.projectId,
          sha: r.sha,
          scope: r.scope,
          createdAt: r.createdAt,
        })),
        restartDrain: this.deps.restartController?.getStatus() ?? null,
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
    if (toolName === "hq_schedule_restart") {
      if (ctx.permissionMode === "plan") {
        return mcpToolErr(
          "Plan mode (read-only) cannot schedule a restart. Dispatch with action='restart' or 'deploy' instead.",
        );
      }
      if (!this.deps.restartController) {
        return mcpToolErr("Graceful restart controller is not available.");
      }
      const parsed = ScheduleRestartArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) return mcpToolErr(parsed.error.issues[0]?.message ?? "Invalid arguments.");
      const pid = parsed.data.projectId ?? ctx.projectId ?? null;
      if (pid) {
        const project = this.deps.repo.getProject(pid);
        if (!project) return mcpToolErr(`Project not found: ${pid}`);
        if (ctx.nodeId && project.nodeId && project.nodeId !== ctx.nodeId) {
          return mcpToolErr(
            `Project "${project.name}" belongs to node "${project.nodeId}", not "${ctx.nodeId}".`,
          );
        }
        if (!isTokenStudioProject(project)) {
          return mcpToolErr(
            `hq_schedule_restart is only for the token-studio Hub server (got "${project.name}"). Use the project runbook restart command for other projects.`,
          );
        }
      }
      const existing =
        this.deps.repo
          .listPendingRestarts()
          .filter((r) => (r.projectId ?? null) === pid)
          .sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
      const sha = parsed.data.sha ?? existing?.sha ?? null;
      if (!sha) {
        return mcpToolErr("sha is required when no pending restart exists for this project.");
      }
      const record =
        existing && existing.sha === sha
          ? existing
          : this.deps.repo.createPendingRestart({
              projectId: pid,
              devopsSessionId: ctx.sessionId,
              callerSessionId: null,
              sha,
              scope: parsed.data.scope,
              verifyCommands:
                parsed.data.verifyCommands && parsed.data.verifyCommands.length > 0
                  ? parsed.data.verifyCommands
                  : ["node scripts/deploy.mjs --verify-only"],
            });
      const drainStatus = this.deps.restartController.scheduleRestart({
        pendingRestartId: record.id,
        sha: record.sha,
        scope: record.scope,
        requestedBySessionId: ctx.sessionId,
        reason: parsed.data.reason ?? null,
        ...(parsed.data.maxWaitSeconds !== undefined
          ? { maxWaitMs: parsed.data.maxWaitSeconds * 1_000 }
          : {}),
      });
      return mcpToolOk({
        ok: true,
        restartScheduled: true,
        pendingRestartId: record.id,
        sha: record.sha,
        scope: record.scope,
        drainStatus,
        message:
          "Graceful restart scheduled. Hub will hold queued turns and restart automatically once all active turns finish.",
      });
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
