import crypto from "node:crypto";
import {
  toHqTaskReceipt,
  type HqApprovalItem,
  type HqApprovalKind,
  type HqApprovalPayload,
  type HqDeployScope,
  type HqTaskRecord,
  type ProjectRunbook,
  type StudioEvent,
  type TurnCardWidget,
  type TurnWidget,
} from "@studio/protocol";
import type { StudioRepository } from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";
import type { DevOpsRunner } from "./devops-runner.js";
import type { ProjectWriteLockManager } from "./lock-manager.js";
import type { HqRegistryService } from "./registry.js";
import { assertApprovalOwnership, assertProjectInNode, assertTaskOwnership } from "./scope.js";

const STATUS_BADGE_META: Record<
  HqTaskRecord["status"],
  { label: string; tone: NonNullable<TurnCardWidget["statusTone"]> }
> = {
  queued: { label: "Đang chờ", tone: "info" },
  routing: { label: "Đang điều phối", tone: "info" },
  running: { label: "Đang chạy", tone: "info" },
  reviewing: { label: "Đang review", tone: "info" },
  awaiting_approval: { label: "Chờ duyệt", tone: "warning" },
  ready_to_deploy: { label: "Chờ deploy", tone: "warning" },
  deploying: { label: "Đang deploy", tone: "info" },
  completed: { label: "Hoàn thành", tone: "success" },
  failed: { label: "Lỗi", tone: "error" },
  cancelled: { label: "Đã huỷ", tone: "neutral" },
};

export function matchesSimpleGlob(filePath: string, rawPattern: string): boolean {
  const target = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  const pattern = rawPattern.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!pattern) return false;
  let reStr = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          reStr += "(?:.*/)?";
          i += 2;
        } else {
          reStr += ".*";
          i += 1;
        }
      } else {
        reStr += "[^/]*";
      }
    } else if (ch === "?") {
      reStr += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      reStr += `\\${ch}`;
    } else {
      reStr += ch;
    }
  }
  reStr += "$";
  return new RegExp(reStr).test(target);
}

export function evaluateDeployScope(
  files: string[],
  runbook: Pick<ProjectRunbook, "requireRestartGlobs" | "webOnlyGlobs">,
): {
  scope: Exclude<HqDeployScope, "none">;
  requiresRestart: boolean;
  isWebOnly: boolean;
} {
  const normalized = files
    .map((f) => f.replace(/\\/g, "/").replace(/^\.\//, "").trim())
    .filter(Boolean);
  if (normalized.length === 0) {
    return { scope: "custom", requiresRestart: true, isWebOnly: false };
  }
  if (normalized.some((f) => f.startsWith("services/sf/"))) {
    return { scope: "sf_binary", requiresRestart: true, isWebOnly: false };
  }
  const hardcodedRestart = normalized.some(
    (f) =>
      f.startsWith("apps/server/") ||
      f.startsWith("packages/") ||
      f === "package.json" ||
      f === "pnpm-lock.yaml" ||
      f === "pnpm-workspace.yaml" ||
      f.startsWith("tsconfig"),
  );
  const globRestart =
    runbook.requireRestartGlobs.length > 0 &&
    normalized.some((f) => runbook.requireRestartGlobs.some((g) => matchesSimpleGlob(f, g)));
  if (hardcodedRestart || globRestart) {
    return { scope: "server_restart", requiresRestart: true, isWebOnly: false };
  }
  const webGlobs = runbook.webOnlyGlobs.length > 0 ? runbook.webOnlyGlobs : ["apps/web/**"];
  const allWeb = normalized.every((f) => webGlobs.some((g) => matchesSimpleGlob(f, g)));
  if (allWeb) {
    return { scope: "web_only", requiresRestart: false, isWebOnly: true };
  }
  return { scope: "custom", requiresRestart: true, isWebOnly: false };
}

export function buildHqTaskCardWidget(task: HqTaskRecord): TurnCardWidget {
  const badge = STATUS_BADGE_META[task.status];
  const isDeployCard = task.assignedRole === "devops" || task.status === "deploying";
  const subtitleParts: string[] = [];
  if (task.metricsLine) subtitleParts.push(task.metricsLine);
  if (task.commitSha) subtitleParts.push(`SHA ${task.commitSha.slice(0, 7)}`);
  return {
    id: task.widgetId,
    kind: "card",
    cardKind: isDeployCard ? "hq_deploy" : "hq_task",
    title: task.headline || "Tác vụ HQ",
    ...(subtitleParts.length > 0 ? { subtitle: subtitleParts.join(" · ") } : {}),
    status: badge.label,
    statusTone: badge.tone,
    hqTaskId: task.id,
    ...(task.projectId ? { projectId: task.projectId } : {}),
    ...(task.projectName ? { projectName: task.projectName } : {}),
    rolePath: task.rolePath,
    ...(task.workerSessionId ? { targetSessionId: task.workerSessionId } : {}),
    ...(task.workerTurnId ? { targetTurnId: task.workerTurnId } : {}),
    needsDeploy:
      task.needsDeploy &&
      task.status !== "completed" &&
      task.status !== "deploying" &&
      task.status !== "cancelled",
  };
}

export function buildHqApprovalCardWidget(approval: HqApprovalItem): TurnCardWidget {
  const statusMeta =
    approval.status === "pending"
      ? { label: "Chờ duyệt", tone: "warning" as const }
      : approval.status === "approved"
        ? { label: "Đã duyệt", tone: "success" as const }
        : approval.status === "rejected"
          ? { label: "Đã để sau", tone: "neutral" as const }
          : { label: "Hết hạn", tone: "neutral" as const };
  return {
    id: approval.widgetId,
    kind: "card",
    cardKind: "hq_approval",
    title: approval.summary,
    subtitle: approval.payload.commitMessage,
    status: statusMeta.label,
    statusTone: statusMeta.tone,
    hqTaskId: approval.taskId,
    hqApprovalId: approval.id,
    ...(approval.projectId ? { projectId: approval.projectId } : {}),
    ...(approval.projectName ? { projectName: approval.projectName } : {}),
    rolePath: "@devops",
    deployMeta: {
      scope: approval.payload.scope,
      requiresRestart: approval.payload.requiresRestart,
      ...(approval.payload.activeTurnsCount !== undefined
        ? { activeTurnsCount: approval.payload.activeTurnsCount }
        : {}),
      ...(approval.payload.commitMessage ? { commitMessage: approval.payload.commitMessage } : {}),
      ...(approval.payload.files.length > 0 ? { files: approval.payload.files } : {}),
    },
  };
}

export interface HqApprovalSessionHost {
  upsertTurnWidget: (sessionId: string, turnId: string, widget: TurnWidget) => boolean;
  broadcastEvent: (event: StudioEvent) => void;
  abortTurn?: (sessionId: string) => boolean;
  countActiveTurns?: () => number;
}

export class HqApprovalService {
  constructor(
    private readonly repo: StudioRepository,
    private readonly registry: HqRegistryService,
    private readonly devOpsRunner: DevOpsRunner,
    private readonly lockManager: ProjectWriteLockManager,
    private readonly opts: {
      sessionHost: HqApprovalSessionHost;
      loggerBus?: LoggerBus;
    },
  ) {}

  private emitTaskUpdate(task: HqTaskRecord): void {
    this.opts.sessionHost.upsertTurnWidget(
      task.chiefSessionId,
      task.chiefTurnId,
      buildHqTaskCardWidget(task),
    );
    this.opts.sessionHost.broadcastEvent({
      type: "hq_task_updated",
      task: toHqTaskReceipt(task),
    });
  }

  private emitApprovalUpdate(approval: HqApprovalItem): void {
    this.opts.sessionHost.upsertTurnWidget(
      approval.chiefSessionId,
      approval.chiefTurnId,
      buildHqApprovalCardWidget(approval),
    );
    this.opts.sessionHost.broadcastEvent({
      type: "hq_approval_updated",
      approval,
    });
  }

  async requestDeployApproval(input: {
    taskId: string;
    files?: string[];
    commitMessage?: string;
    notes?: string;
    awaitExecution?: boolean;
    expectedNodeId?: string | null;
    expectedChiefSessionId?: string | null;
  }): Promise<
    | { ok: true; autoApproved: boolean; approval: HqApprovalItem; task: HqTaskRecord }
    | { ok: false; status: number; error: string }
  > {
    const task = this.repo.getHqTask(input.taskId);
    if (!task) return { ok: false, status: 404, error: "HQ task not found." };
    const taskScope = assertTaskOwnership(this.repo, task, {
      expectedNodeId: input.expectedNodeId,
      expectedChiefSessionId: input.expectedChiefSessionId,
    });
    if (!taskScope.ok) return taskScope;
    if (!task.projectId) {
      return { ok: false, status: 400, error: "Task is not linked to a project." };
    }
    const project = this.repo.getProject(task.projectId);
    if (!project) return { ok: false, status: 404, error: "Project not found." };
    const projectScope = assertProjectInNode(project, input.expectedNodeId);
    if (!projectScope.ok) return projectScope;

    const files = (input.files && input.files.length > 0 ? input.files : task.filesChanged) ?? [];
    const runbook = this.registry.getEffectiveRunbook(project);
    const scopeEval = evaluateDeployScope(files, runbook);
    const profile = await this.registry.getEffectiveProfile("devops", project.nodeId);
    const approvalPolicy = profile?.approvalPolicy ?? "auto_deploy";
    const activeTurnsCount = this.opts.sessionHost.countActiveTurns?.() ?? 0;

    const payload: HqApprovalPayload = {
      files,
      commitMessage: input.commitMessage?.trim() || `chore(${project.name}): deploy updates`,
      scope: scopeEval.scope,
      requiresRestart: scopeEval.requiresRestart,
      activeTurnsCount,
      ...(input.notes ? { notes: input.notes } : {}),
    };
    const kind: HqApprovalKind = scopeEval.requiresRestart ? "restart" : "deploy";
    const summary = scopeEval.requiresRestart
      ? `Deploy ${project.name} (cần restart)`
      : `Deploy ${project.name} (web only)`;

    const canAutoApprove =
      approvalPolicy === "auto_deploy" ||
      (approvalPolicy === "auto_web_only" &&
        files.length > 0 &&
        scopeEval.isWebOnly &&
        !scopeEval.requiresRestart);

    const approvalId = crypto.randomUUID();
    const approval = this.repo.createHqApproval({
      id: approvalId,
      taskId: task.id,
      chiefSessionId: task.chiefSessionId,
      chiefTurnId: task.chiefTurnId,
      widgetId: task.widgetId,
      projectId: project.id,
      kind,
      summary,
      payload,
      status: canAutoApprove ? "approved" : "pending",
      decisionNote: canAutoApprove ? approvalPolicy : null,
      resolvedAt: canAutoApprove ? Date.now() : null,
    });

    if (canAutoApprove) {
      const deployingTask =
        this.repo.updateHqTask(task.id, {
          status: "deploying",
          assignedRole: "devops",
          rolePath: "@devops",
          deployScope: scopeEval.scope,
        }) ?? task;
      this.opts.sessionHost.broadcastEvent({ type: "hq_approval_updated", approval });
      this.emitTaskUpdate(deployingTask);
      const execPromise = this.executeApprovedDeploy(deployingTask, approval);
      if (input.awaitExecution) {
        await execPromise;
      } else {
        void execPromise;
      }
      return {
        ok: true,
        autoApproved: true,
        approval,
        task: this.repo.getHqTask(task.id) ?? deployingTask,
      };
    }

    const waitingTask =
      this.repo.updateHqTask(task.id, {
        status: "awaiting_approval",
        deployScope: scopeEval.scope,
      }) ?? task;
    this.opts.sessionHost.broadcastEvent({
      type: "hq_task_updated",
      task: toHqTaskReceipt(waitingTask),
    });
    this.emitApprovalUpdate(approval);
    return { ok: true, autoApproved: false, approval, task: waitingTask };
  }

  async decideApproval(
    approvalId: string,
    decision: "approve" | "reject",
    note?: string,
    opts: { awaitExecution?: boolean; expectedNodeId?: string | null; expectedChiefSessionId?: string | null } = {},
  ): Promise<
    | { ok: true; approval: HqApprovalItem; task: HqTaskRecord | null }
    | { ok: false; status: number; error: string }
  > {
    if (opts.expectedNodeId || opts.expectedChiefSessionId) {
      const existing = this.repo.getHqApproval(approvalId);
      if (!existing) return { ok: false, status: 404, error: "Approval not found." };
      const scope = assertApprovalOwnership(this.repo, existing, {
        expectedNodeId: opts.expectedNodeId,
        expectedChiefSessionId: opts.expectedChiefSessionId,
      });
      if (!scope.ok) return scope;
    }
    const targetStatus = decision === "approve" ? "approved" : "rejected";
    const resolved = this.repo.resolveHqApproval(approvalId, {
      status: targetStatus,
      decisionNote: note ?? null,
    });
    if (!resolved.ok) {
      if (!resolved.current) return { ok: false, status: 404, error: "Approval not found." };
      return {
        ok: false,
        status: 409,
        error: `Approval already resolved with status "${resolved.current.status}".`,
      };
    }
    const approval = resolved.approval;
    const task = this.repo.getHqTask(approval.taskId);

    if (decision === "reject") {
      const reverted = task
        ? this.repo.updateHqTask(task.id, {
            status: "ready_to_deploy",
            needsDeploy: true,
          })
        : null;
      this.opts.sessionHost.broadcastEvent({ type: "hq_approval_updated", approval });
      if (reverted) {
        this.emitTaskUpdate(reverted);
      } else {
        this.emitApprovalUpdate(approval);
      }
      return { ok: true, approval, task: reverted };
    }

    const deployingTask = task
      ? this.repo.updateHqTask(task.id, {
          status: "deploying",
          assignedRole: "devops",
          rolePath: "@devops",
        })
      : null;
    this.opts.sessionHost.broadcastEvent({ type: "hq_approval_updated", approval });
    if (deployingTask) {
      this.emitTaskUpdate(deployingTask);
      const execPromise = this.executeApprovedDeploy(deployingTask, approval);
      if (opts.awaitExecution) {
        await execPromise;
      } else {
        void execPromise;
      }
      return {
        ok: true,
        approval,
        task: this.repo.getHqTask(deployingTask.id) ?? deployingTask,
      };
    }
    return { ok: true, approval, task: null };
  }

  private async executeApprovedDeploy(
    task: HqTaskRecord,
    approval: HqApprovalItem,
  ): Promise<void> {
    if (!task.projectId) return;
    try {
      const res = await this.devOpsRunner.dispatch({
        projectId: task.projectId,
        action: "deploy",
        files: approval.payload.files.length > 0 ? approval.payload.files : undefined,
        commitMessage: approval.payload.commitMessage,
        notes: approval.payload.notes,
        hqTaskId: task.id,
        callerSessionId: task.workerSessionId ?? task.chiefSessionId,
        callerTurnId: task.workerTurnId ?? task.chiefTurnId,
        approvedByOwner: true,
      });

      const nextStatus = res.ok ? "completed" : "failed";
      const summaryLine = res.ok
        ? res.sha
          ? `Đã deploy · ${res.sha.slice(0, 7)}`
          : "Deploy hoàn tất"
        : res.summary.slice(0, 180) || "Deploy thất bại";
      const metricsLine = res.ok
        ? res.restarted
          ? "Đã restart · verified"
          : res.restartScheduled
            ? "Đang chờ restart · auto-verify"
            : "Không cần restart"
        : res.status === "conflict"
          ? "Project đang bị khoá ghi"
          : undefined;

      const updated = this.repo.updateHqTask(task.id, {
        status: nextStatus,
        headline: summaryLine,
        ...(metricsLine ? { metricsLine } : {}),
        ...(res.sha ? { commitSha: res.sha } : {}),
        ...(res.devopsSessionId ? { workerSessionId: res.devopsSessionId } : {}),
        ...(res.turnId ? { workerTurnId: res.turnId } : {}),
        needsDeploy: !res.ok,
      });
      if (updated) this.emitTaskUpdate(updated);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.opts.loggerBus?.error(
        "agent",
        "hq.deploy_failed",
        `Approved deploy failed for task ${task.id}: ${msg}`,
        { data: { taskId: task.id, approvalId: approval.id } },
      );
      const failed = this.repo.updateHqTask(task.id, {
        status: "failed",
        headline: msg.slice(0, 180) || "Deploy thất bại",
        needsDeploy: true,
      });
      if (failed) this.emitTaskUpdate(failed);
    }
  }

  cancelTask(
    taskId: string,
    opts?: { expectedNodeId?: string | null; expectedChiefSessionId?: string | null },
  ): { ok: true; task: HqTaskRecord } | { ok: false; status: number; error: string } {
    const task = this.repo.getHqTask(taskId);
    if (!task) return { ok: false, status: 404, error: "HQ task not found." };
    const scope = assertTaskOwnership(this.repo, task, opts);
    if (!scope.ok) return scope;
    if (task.projectId) {
      const lock = this.lockManager.getLock(task.projectId);
      if (lock && lock.ownerTaskId === task.id) {
        this.lockManager.release(task.projectId, task.id);
      }
    }
    if (task.workerSessionId) {
      this.opts.sessionHost.abortTurn?.(task.workerSessionId);
    }
    const cancelled =
      this.repo.updateHqTask(task.id, {
        status: "cancelled",
        needsDeploy: false,
      }) ?? task;
    this.emitTaskUpdate(cancelled);
    return { ok: true, task: cancelled };
  }
}
