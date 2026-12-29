import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  toHqTaskReceipt,
  type AdapterId,
  type AttachedContext,
  type HqArchiveResponse,
  type HqBootstrapResponse,
  type HqDeployScope,
  type HqProjectLock,
  type HqReplyRef,
  type HqSendMessageResponse,
  type HqTaskReceipt,
  type HqTaskRecord,
  type HqTaskStatus,
  type HqTrustedAdapterId,
  type ProjectRecord,
  type RemoteNodeSummary,
  type StudioEvent,
  type TurnWidget,
} from "@studio/protocol";
import type { AgentSessionManager } from "../agent/sessions.js";
import type { StudioRepository } from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";
import type { SfClient } from "../nodes/sf-client.js";
import { PathSecurityError } from "../workspace/fs.js";
import { resolveAttachmentPath } from "../workspace/security.js";
import { buildHqTaskCardWidget, type HqApprovalService } from "./approval-service.js";
import type { DevOpsRunner } from "./devops-runner.js";
import type { ProjectWriteLockManager } from "./lock-manager.js";
import { buildProfileId, type HqRegistryService } from "./registry.js";
import { assertProjectInNode, assertTaskOwnership, resolveTaskNodeId } from "./scope.js";

export type HqWorkerRole = "planner" | "coder" | "reviewer";

const ACTIVE_TASK_STATUSES: HqTaskStatus[] = [
  "queued",
  "routing",
  "running",
  "reviewing",
  "awaiting_approval",
  "ready_to_deploy",
  "deploying",
];

const RECENT_TASK_STATUSES: HqTaskStatus[] = ["completed", "failed", "cancelled"];

export interface HqOrchestratorSessionHost {
  runTurn: AgentSessionManager["runTurn"];
  abortTurn: AgentSessionManager["abortTurn"];
  compactSession?: AgentSessionManager["compactSession"];
  upsertTurnWidget: (sessionId: string, turnId: string, widget: TurnWidget) => void;
  getActiveTurnCount?: () => number;
  getRuntimeDefaultsSafe?: () => { apiKey: string; globalSystemPrompt?: string } | undefined;
}

export interface HqOrchestratorDeps {
  repo: StudioRepository;
  registry: HqRegistryService;
  lockManager: ProjectWriteLockManager;
  devopsRunner: DevOpsRunner;
  approvalService: HqApprovalService;
  sessionHost: HqOrchestratorSessionHost;
  broadcast: (event: StudioEvent) => void;
  sfClient?: Pick<SfClient, "listNodes">;
  loggerBus?: LoggerBus;
}

export class HqOrchestratorError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code: string, status = 400) {
    super(message);
    this.name = "HqOrchestratorError";
    this.code = code;
    this.status = status;
  }
}

interface InFlightTaskEntry {
  abortController: AbortController;
  activeSessionId?: string;
  reportedByLead: boolean;
}

function compactText(raw: string, maxLen: number): string {
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, Math.max(1, maxLen - 1))}…` : cleaned;
}

function extractHeadlineFromTurnText(text: string, fallback: string): string {
  if (!text.trim()) return compactText(fallback, 180) || "Hoàn tất tác vụ";
  const withoutFences = text.replace(/```[\s\S]*?```/g, " ");
  const lines = withoutFences
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
    .filter(Boolean);
  return compactText(lines[0] ?? fallback, 180) || "Hoàn tất tác vụ";
}

function extractFilesChangedFromTools(
  tools: Array<{ name: string; input?: unknown; isError?: boolean }>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const tool of tools) {
    if (tool.isError) continue;
    if (!/(?:edit|write|delete|patch)/i.test(tool.name)) continue;
    const inp = tool.input;
    if (!inp || typeof inp !== "object") continue;
    const rec = inp as Record<string, unknown>;
    const candidate =
      typeof rec.path === "string"
        ? rec.path
        : typeof rec.Path === "string"
          ? rec.Path
          : typeof rec.file_path === "string"
            ? rec.file_path
            : null;
    if (!candidate) continue;
    const norm = candidate.replace(/\\/g, "/").trim();
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= 20) break;
  }
  return out;
}

function capitalizeRole(role: HqWorkerRole): string {
  if (role === "planner") return "Planner";
  if (role === "coder") return "Coder";
  return "Reviewer";
}

function formatDurationCompact(ms: number): string {
  const sec = Math.max(1, Math.round(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `${m}m${s}s` : `${m}m`;
}

export class HqOrchestrator {
  private readonly inFlightTasks = new Map<string, InFlightTaskEntry>();
  private readonly activeLeadTaskBySession = new Map<string, string>();

  constructor(private readonly deps: HqOrchestratorDeps) {}

  emitTaskUpdate(task: HqTaskRecord): void {
    this.deps.sessionHost.upsertTurnWidget(
      task.chiefSessionId,
      task.chiefTurnId,
      buildHqTaskCardWidget(task),
    );
    this.deps.broadcast({
      type: "hq_task_updated",
      task: toHqTaskReceipt(task),
    });
  }

  private validateChiefAttachments(
    chiefSessionId: string,
    rawAttachments?: AttachedContext[],
  ): AttachedContext[] | undefined {
    if (!rawAttachments || rawAttachments.length === 0) return undefined;
    const out: AttachedContext[] = [];
    for (const item of rawAttachments) {
      if (item.kind && item.kind !== "upload") {
        throw new HqOrchestratorError(
          "Chief HQ only accepts uploaded attachments.",
          "HQ_INVALID_ATTACHMENT",
          400,
        );
      }
      const fileName = path.basename(item.path);
      if (!fileName || fileName === "." || fileName === "..") {
        throw new HqOrchestratorError(
          "Invalid attachment filename.",
          "HQ_INVALID_ATTACHMENT",
          400,
        );
      }
      let resolved: string;
      let actual: string;
      try {
        resolved = resolveAttachmentPath(chiefSessionId, fileName);
        actual = fs.realpathSync(item.path);
      } catch (err) {
        const msg =
          err instanceof PathSecurityError
            ? err.message
            : "Attachment must belong to the active Chief session upload directory.";
        throw new HqOrchestratorError(msg, "HQ_INVALID_ATTACHMENT", 400);
      }
      if (actual !== resolved) {
        throw new HqOrchestratorError(
          "Attachment must belong to the active Chief session upload directory.",
          "HQ_INVALID_ATTACHMENT",
          400,
        );
      }
      out.push({
        ...item,
        path: resolved,
        kind: "upload",
        previewUrl: `/api/sessions/${encodeURIComponent(chiefSessionId)}/attachments/${encodeURIComponent(fileName)}`,
      });
    }
    return out;
  }

  private async resolveNodeContext(opts?: {
    nodeId?: string | null;
    fallbackNodeId?: string | null;
    requireExplicitWhenMultiNode?: boolean;
  }): Promise<{
    nodes: RemoteNodeSummary[];
    activeNodeId: string | null;
    activeNodeName: string | null;
  }> {
    const nodes = (await this.deps.sfClient?.listNodes().catch(() => null))?.nodes ?? [];
    const explicitNodeId = opts?.nodeId?.trim() || null;
    const fallbackNodeId = opts?.fallbackNodeId?.trim() || null;
    const allProjects = this.deps.repo.listProjects();
    if (explicitNodeId) {
      const knownInSf = nodes.some((n) => n.id === explicitNodeId);
      const knownInProjects = allProjects.some((p) => p.nodeId === explicitNodeId);
      const knownInSessions = Boolean(
        this.deps.repo.findHqSession({
          hqRole: "chief",
          hqAgentId: buildProfileId("chief", explicitNodeId),
          projectId: null,
        }),
      );
      if (nodes.length > 0 && !knownInSf && !knownInProjects && !knownInSessions) {
        throw new HqOrchestratorError(
          `Unknown node "${explicitNodeId}".`,
          "HQ_UNKNOWN_NODE",
          400,
        );
      }
    }
    let activeNodeId = explicitNodeId || fallbackNodeId || null;
    if (!activeNodeId) {
      const distinctNodeIds = new Set<string>();
      for (const n of nodes) distinctNodeIds.add(n.id);
      for (const p of allProjects) {
        if (p.nodeId) distinctNodeIds.add(p.nodeId);
      }
      if (opts?.requireExplicitWhenMultiNode && distinctNodeIds.size > 1) {
        throw new HqOrchestratorError(
          "nodeId is required when multiple nodes exist.",
          "HQ_NODE_REQUIRED",
          400,
        );
      }
      activeNodeId =
        nodes.find((n) => n.online)?.id ||
        nodes[0]?.id ||
        allProjects.find((p) => p.nodeId)?.nodeId ||
        null;
    }
    const activeNodeName = activeNodeId
      ? (nodes.find((n) => n.id === activeNodeId)?.name ?? null)
      : null;
    return { nodes, activeNodeId, activeNodeName };
  }

  async getBootstrapState(opts?: {
    nodeId?: string | null;
    turnLimit?: number;
  }): Promise<HqBootstrapResponse> {
    const turnLimit = Math.min(Math.max(Math.floor(opts?.turnLimit ?? 30), 1), 100);
    const { nodes, activeNodeId, activeNodeName } = await this.resolveNodeContext({
      nodeId: opts?.nodeId,
    });
    const allProjects = this.deps.repo.listProjects();
    const projects = activeNodeId
      ? allProjects.filter((p) => p.nodeId === activeNodeId)
      : allProjects;
    const nodeProjectIds = new Set(projects.map((p) => p.id));

    const [chiefProfile, leadDefaultProfile, devopsProfile] = await Promise.all([
      this.deps.registry.getEffectiveProfile("chief", activeNodeId),
      this.deps.registry.getEffectiveProfile("lead", null),
      this.deps.registry.getEffectiveProfile("devops", activeNodeId),
    ]);

    const activeTasks = this.deps.repo.listHqTasks({
      nodeId: activeNodeId ?? undefined,
      statuses: ACTIVE_TASK_STATUSES,
      limit: 50,
    });
    const recentTasks = this.deps.repo.listHqTasks({
      nodeId: activeNodeId ?? undefined,
      statuses: RECENT_TASK_STATUSES,
      limit: 20,
    });
    const pendingApprovals = this.deps.repo.listHqApprovals({
      status: "pending",
      nodeId: activeNodeId ?? undefined,
      limit: 50,
    });
    const allLocks = this.deps.lockManager.listLocks();
    const locks = activeNodeId
      ? allLocks.filter((l) => nodeProjectIds.has(l.projectId))
      : allLocks;

    try {
      const { session: chiefSession } = await this.deps.registry.getOrCreateWarmSession(
        "chief",
        null,
        chiefProfile,
        { nodeId: activeNodeId, nodeName: activeNodeName },
      );
      const detail = this.deps.repo.getSessionWithTurns(chiefSession.id, { turnLimit });
      const turns = detail?.turns ?? [];
      const hasMoreTurns = Boolean(detail && (detail.totalTurns ?? turns.length) > turns.length);
      return {
        nodeId: activeNodeId,
        nodes,
        chiefSession,
        turns,
        hasMoreTurns,
        activeTasks,
        recentTasks,
        pendingApprovals,
        locks,
        projects,
        profiles: {
          chief: chiefProfile,
          leadDefault: leadDefaultProfile,
          devops: devopsProfile,
        },
      };
    } catch (err) {
      return {
        nodeId: activeNodeId,
        nodes,
        chiefSession: null,
        setupRequired: true,
        setupMessage:
          err instanceof Error
            ? err.message
            : "Chưa có provider/model tin cậy (không phải Muse) cho Chief HQ.",
        turns: [],
        hasMoreTurns: false,
        activeTasks,
        recentTasks,
        pendingApprovals,
        locks,
        projects,
        profiles: {
          chief: chiefProfile,
          leadDefault: leadDefaultProfile,
          devops: devopsProfile,
        },
      };
    }
  }

  async sendOwnerMessage(input: {
    prompt: string;
    nodeId?: string;
    projectId?: string;
    replyRef?: HqReplyRef | null;
    attachedContext?: AttachedContext[];
    adapterId?: HqTrustedAdapterId;
    accountId?: string | null;
    model?: string;
    thinkingLevel?: string | null;
    clientTurnId?: string;
  }): Promise<HqSendMessageResponse> {
    if (input.adapterId && (input.adapterId as string) === "muse") {
      throw new HqOrchestratorError(
        "Chief HQ (L1) cannot use the muse adapter.",
        "HQ_MUSE_FORBIDDEN",
        400,
      );
    }
    const targetProject = input.projectId ? this.deps.repo.getProject(input.projectId) : null;
    if (input.projectId && !targetProject) {
      throw new HqOrchestratorError(
        `Project not found: ${input.projectId}`,
        "HQ_PROJECT_NOT_FOUND",
        404,
      );
    }
    if (input.nodeId?.trim() && targetProject) {
      const scope = assertProjectInNode(targetProject, input.nodeId);
      if (!scope.ok) {
        throw new HqOrchestratorError(scope.error, "HQ_NODE_MISMATCH", 400);
      }
    }
    const { activeNodeId, activeNodeName } = await this.resolveNodeContext({
      nodeId: input.nodeId,
      fallbackNodeId: targetProject?.nodeId,
      requireExplicitWhenMultiNode: true,
    });
    if (input.replyRef && activeNodeId) {
      const refTask = this.deps.repo.getHqTask(input.replyRef.taskId);
      if (refTask) {
        const refTaskNodeId = resolveTaskNodeId(this.deps.repo, refTask);
        if (refTaskNodeId !== activeNodeId) {
          throw new HqOrchestratorError(
            `Reply target task "${refTask.id}" belongs to node "${refTaskNodeId ?? "hub"}", not "${activeNodeId}".`,
            "HQ_NODE_MISMATCH",
            400,
          );
        }
      } else if (input.replyRef.projectId) {
        const refProject = this.deps.repo.getProject(input.replyRef.projectId);
        if (refProject) {
          const refScope = assertProjectInNode(refProject, activeNodeId);
          if (!refScope.ok) {
            throw new HqOrchestratorError(refScope.error, "HQ_NODE_MISMATCH", 400);
          }
        }
      }
    }

    let chiefSession;
    let profile;
    try {
      const res = await this.deps.registry.getOrCreateWarmSession(
        "chief",
        null,
        undefined,
        { nodeId: activeNodeId, nodeName: activeNodeName },
      );
      chiefSession = res.session;
      profile = res.profile;
    } catch (err) {
      throw new HqOrchestratorError(
        err instanceof Error ? err.message : "Chief HQ profile unavailable.",
        "CHIEF_UNAVAILABLE",
        400,
      );
    }

    const validatedAttachments = this.validateChiefAttachments(
      chiefSession.id,
      input.attachedContext,
    );

    const effectiveAdapterId = input.adapterId ?? profile.adapterId;
    const effectiveAccountId =
      input.accountId !== undefined ? input.accountId : (profile.accountId ?? null);
    const effectiveModel = input.model ?? profile.model;
    const effectiveThinkingLevel =
      input.thinkingLevel !== undefined ? input.thinkingLevel : (profile.thinkingLevel ?? null);

    const headerLines: string[] = [];
    if (input.replyRef) {
      headerLines.push(
        `[HQ_REPLY_REF] taskId=${input.replyRef.taskId} projectId=${input.replyRef.projectId ?? ""} refSessionId=${input.replyRef.sessionId ?? ""} refTurnId=${input.replyRef.turnId ?? ""} label=${JSON.stringify(input.replyRef.label)}`,
        "(Forward these IDs directly to `hq_dispatch_project`; NEVER ask for or load old raw transcript.)",
      );
    }
    if (targetProject) {
      headerLines.push(
        `[HQ_TARGET_PROJECT] projectId=${targetProject.id} name=${JSON.stringify(targetProject.name)}`,
      );
    }
    const basePrompt =
      input.prompt.trim() ||
      ((validatedAttachments?.length ?? 0) > 0
        ? "Xem tệp đính kèm và xử lý giúp tao."
        : "");
    const promptForChief =
      headerLines.length > 0 ? `${headerLines.join("\n")}\n\n${basePrompt}` : basePrompt;

    const defaults = this.deps.sessionHost.getRuntimeDefaultsSafe?.();
    return new Promise<HqSendMessageResponse>((resolve, reject) => {
      let settled = false;
      const runPromise = this.deps.sessionHost.runTurn(
        {
          sessionId: chiefSession.id,
          clientTurnId: input.clientTurnId,
          trigger: "user",
          prompt: promptForChief,
          attachedContext: validatedAttachments,
          adapterId: effectiveAdapterId,
          accountId: effectiveAccountId,
          model: effectiveModel,
          thinkingLevel: effectiveThinkingLevel,
          permissionMode: "plan",
          apiKey: defaults?.apiKey ?? "",
          globalSystemPrompt: profile.systemPromptOverride ?? defaults?.globalSystemPrompt,
          hqReplyRef: input.replyRef ?? null,
        },
        {
          onAccepted: (info) => {
            if (settled) return;
            settled = true;
            resolve({
              ok: true,
              sessionId: chiefSession.id,
              turnId: info.turnId,
              seq: info.seq,
              status: info.status,
              ...(info.deduplicated ? { deduplicated: true } : {}),
            });
          },
          onRejected: (err) => {
            if (settled) return;
            settled = true;
            reject(new HqOrchestratorError(err.message, err.code, err.status));
          },
        },
      );
      runPromise.catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.deps.loggerBus?.warn("agent", "hq.chief_turn_failed", `Chief turn failed: ${msg}`, {
          sessionId: chiefSession.id,
        });
        if (!settled) {
          settled = true;
          reject(new HqOrchestratorError(msg, "CHIEF_TURN_ERROR", 500));
        }
      });
    });
  }

  listProjects(nodeId?: string | null): Array<{
    id: string;
    name: string;
    path: string;
    nodeId: string | null;
    hasRunbook: boolean;
    deployScript: string | null;
    locked: boolean;
    lockHolder: HqProjectLock | null;
  }> {
    const allProjects = this.deps.repo.listProjects();
    const projects = nodeId ? allProjects.filter((p) => p.nodeId === nodeId) : allProjects;
    return projects.map((project) => {
      const rb = this.deps.registry.getEffectiveRunbook(project);
      const lock = this.deps.lockManager.getLock(project.id);
      return {
        id: project.id,
        name: project.name,
        path: project.path,
        nodeId: project.nodeId,
        hasRunbook: Boolean(rb.runbookMarkdown.trim() || rb.deployScript),
        deployScript: rb.deployScript,
        locked: Boolean(lock),
        lockHolder: lock,
      };
    });
  }

  listActiveTasks(projectId?: string, nodeId?: string | null): HqTaskReceipt[] {
    if (projectId && nodeId) {
      const project = this.deps.repo.getProject(projectId);
      if (!project || project.nodeId !== nodeId) return [];
    }
    const tasks = this.deps.repo.listHqTasks({
      projectId,
      nodeId: !projectId ? (nodeId ?? undefined) : undefined,
      statuses: ACTIVE_TASK_STATUSES,
      limit: 50,
    });
    return tasks.map((t) => toHqTaskReceipt(t));
  }

  buildProjectBoard(projectId: string): {
    project: { id: string; name: string; path: string; nodeId: string | null };
    recentWorkerSessions: Array<{
      sessionId: string;
      title: string;
      adapterId: AdapterId;
      model: string;
      hqRole: string | null;
      lastMessageAt: number;
    }>;
    activeTasks: HqTaskReceipt[];
    writeLock: HqProjectLock | null;
    lastDeployedSha: string | null;
  } | null {
    const project = this.deps.repo.getProject(projectId);
    if (!project) return null;
    const recentSessions = this.deps.repo.listSessions({ projectId, limit: 8 });
    const activeTasks = this.deps.repo
      .listHqTasks({ projectId, statuses: ACTIVE_TASK_STATUSES, limit: 20 })
      .map((t) => toHqTaskReceipt(t));
    const recentCompleted = this.deps.repo.listHqTasks({
      projectId,
      statuses: ["completed"],
      limit: 10,
    });
    const lastDeployedSha =
      recentCompleted.find((t) => Boolean(t.commitSha))?.commitSha ??
      this.deps.repo.listPendingRestarts().find((r) => r.projectId === projectId)?.sha ??
      null;
    return {
      project: {
        id: project.id,
        name: project.name,
        path: project.path,
        nodeId: project.nodeId,
      },
      recentWorkerSessions: recentSessions.map((s) => ({
        sessionId: s.id,
        title: s.title,
        adapterId: s.adapterId,
        model: s.model,
        hqRole: s.hqRole ?? null,
        lastMessageAt: s.lastMessageAt,
      })),
      activeTasks,
      writeLock: this.deps.lockManager.getLock(projectId),
      lastDeployedSha,
    };
  }

  dispatchProject(input: {
    chiefSessionId: string;
    chiefTurnId: string;
    chiefNodeId?: string | null;
    projectId: string;
    instruction: string;
    refTaskId?: string;
    refSessionId?: string;
    refTurnId?: string;
  }):
    | {
        ok: true;
        taskId: string;
        projectId: string;
        projectName: string;
        status: "routing";
        cardAttached: true;
      }
    | { ok: false; error: string } {
    const project = this.deps.repo.getProject(input.projectId);
    if (!project) {
      return { ok: false, error: `Project not found: ${input.projectId}` };
    }
    if (!project.nodeId) {
      return { ok: false, error: `Project "${project.name}" has no remote node attached.` };
    }
    if (input.chiefNodeId && project.nodeId !== input.chiefNodeId) {
      return {
        ok: false,
        error: `Project "${project.name}" thuộc node "${project.nodeId}", không thuộc node hiện tại "${input.chiefNodeId}".`,
      };
    }

    const taskId = crypto.randomUUID();
    const task = this.deps.repo.createHqTask({
      id: taskId,
      chiefSessionId: input.chiefSessionId,
      chiefTurnId: input.chiefTurnId,
      widgetId: `hq-task:${taskId}`,
      parentTaskId: input.refTaskId ?? null,
      projectId: project.id,
      assignedRole: "lead",
      rolePath: "Chief → Lead",
      status: "routing",
      headline: compactText(input.instruction, 140) || `Tác vụ · ${project.name}`,
      metricsLine: "Đang chuyển giao cho Project Lead…",
      needsDeploy: false,
    });
    this.emitTaskUpdate(task);

    void this.runLeadPipeline({
      taskId: task.id,
      project,
      instruction: input.instruction,
      refTaskId: input.refTaskId,
      refSessionId: input.refSessionId,
      refTurnId: input.refTurnId,
    });

    return {
      ok: true,
      taskId: task.id,
      projectId: project.id,
      projectName: project.name,
      status: "routing",
      cardAttached: true,
    };
  }

  private async runLeadPipeline(opts: {
    taskId: string;
    project: ProjectRecord;
    instruction: string;
    refTaskId?: string;
    refSessionId?: string;
    refTurnId?: string;
  }): Promise<void> {
    const entry: InFlightTaskEntry = {
      abortController: new AbortController(),
      reportedByLead: false,
    };
    this.inFlightTasks.set(opts.taskId, entry);
    let leadSessionId: string | null = null;
    let leadTurnId: string | null = null;

    try {
      const { session: leadSession, profile: leadProfile } =
        await this.deps.registry.getOrCreateWarmSession("lead", opts.project);
      if (entry.abortController.signal.aborted) return;

      leadSessionId = leadSession.id;
      entry.activeSessionId = leadSession.id;
      this.activeLeadTaskBySession.set(leadSession.id, opts.taskId);

      const updatedRouting = this.deps.repo.updateHqTask(opts.taskId, {
        leadSessionId: leadSession.id,
      });
      if (updatedRouting) this.emitTaskUpdate(updatedRouting);

      const board = this.buildProjectBoard(opts.project.id);
      const lines = [
        `[HQ PROJECT TASK — taskId=${opts.taskId}]`,
        `Project: ${opts.project.name} (${opts.project.id})`,
        "",
        "## Owner Instruction",
        opts.instruction.trim(),
      ];
      if (opts.refTaskId || opts.refSessionId || opts.refTurnId) {
        lines.push(
          "",
          "## Follow-up Reference (Pass-by-Reference)",
          `- refTaskId: ${opts.refTaskId ?? ""}`,
          `- refSessionId: ${opts.refSessionId ?? ""}`,
          `- refTurnId: ${opts.refTurnId ?? ""}`,
          "Prefer `hq_assign_worker(mode=\"reuse\", sessionId=refSessionId, ...)` when refSessionId is valid for this project.",
        );
      }
      lines.push(
        "",
        "## Project State Board (compact)",
        "```json",
        JSON.stringify(board, null, 2),
        "```",
        "",
        "Delegate via `hq_assign_worker`, then call `hq_report_to_chief` with `taskId=\"" +
          opts.taskId +
          "\"`.",
      );

      const defaults = this.deps.sessionHost.getRuntimeDefaultsSafe?.();
      await this.deps.sessionHost.runTurn(
        {
          sessionId: leadSession.id,
          trigger: "subagent",
          prompt: lines.join("\n"),
          adapterId: leadProfile.adapterId,
          accountId: leadProfile.accountId ?? null,
          model: leadProfile.model,
          thinkingLevel: leadProfile.thinkingLevel ?? null,
          permissionMode: "plan",
          apiKey: defaults?.apiKey ?? "",
          globalSystemPrompt: leadProfile.systemPromptOverride ?? defaults?.globalSystemPrompt,
        },
        {
          onAccepted: (info) => {
            leadTurnId = info.turnId;
          },
          onRejected: (err) => {
            throw new Error(err.message);
          },
        },
      );

      if (entry.abortController.signal.aborted || entry.reportedByLead) return;
      const latest = this.deps.repo.getHqTask(opts.taskId);
      if (!latest || RECENT_TASK_STATUSES.includes(latest.status) || latest.status === "ready_to_deploy") {
        return;
      }
      const leadTurn = leadTurnId ? this.deps.repo.getTurnById(leadSession.id, leadTurnId) : null;
      const failed = leadTurn?.status === "error" || leadTurn?.status === "aborted";
      const fallbackHeadline =
        latest.workerTurnId
          ? latest.headline
          : extractHeadlineFromTurnText(leadTurn?.text ?? leadTurn?.error ?? "", latest.headline);
      const finalized = this.deps.repo.updateHqTask(opts.taskId, {
        status: failed ? "failed" : "completed",
        headline: fallbackHeadline,
        ...(leadSession.id && !latest.workerSessionId ? { workerSessionId: leadSession.id } : {}),
        ...(leadTurnId && !latest.workerTurnId ? { workerTurnId: leadTurnId } : {}),
        metricsLine: latest.metricsLine ?? (failed ? "Lead kết thúc lỗi" : "Lead đã hoàn tất"),
      });
      if (finalized) this.emitTaskUpdate(finalized);
    } catch (err) {
      if (entry.abortController.signal.aborted) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.deps.loggerBus?.warn(
        "agent",
        "hq.lead_pipeline_failed",
        `Lead pipeline failed for task ${opts.taskId}: ${msg}`,
        { data: { taskId: opts.taskId, projectId: opts.project.id } },
      );
      const failed = this.deps.repo.updateHqTask(opts.taskId, {
        status: "failed",
        headline: compactText(msg, 180) || "Project Lead lỗi khi điều phối",
      });
      if (failed) this.emitTaskUpdate(failed);
    } finally {
      if (leadSessionId && this.activeLeadTaskBySession.get(leadSessionId) === opts.taskId) {
        this.activeLeadTaskBySession.delete(leadSessionId);
      }
      this.inFlightTasks.delete(opts.taskId);
    }
  }

  async assignWorker(input: {
    leadSessionId: string;
    leadProjectId: string;
    taskId?: string;
    mode: "new" | "reuse";
    sessionId?: string;
    role: HqWorkerRole;
    adapterId?: AdapterId;
    model?: string;
    thinkingLevel?: string | null;
    title?: string;
    prompt: string;
  }): Promise<
    | { ok: true; receipt: HqTaskReceipt; workerSessionId: string; workerTurnId: string | null }
    | {
        ok: false;
        status?: "conflict" | "error";
        error: string;
        receipt?: HqTaskReceipt;
        holder?: HqProjectLock;
      }
  > {
    const project = this.deps.repo.getProject(input.leadProjectId);
    if (!project || !project.nodeId) {
      return { ok: false, status: "error", error: `Project not found or missing node: ${input.leadProjectId}` };
    }
    const taskId = input.taskId || this.activeLeadTaskBySession.get(input.leadSessionId);
    const task = taskId ? this.deps.repo.getHqTask(taskId) : null;
    if (task && task.projectId !== project.id) {
      return { ok: false, status: "error", error: "Task does not belong to Lead's project." };
    }

    let workerSession;
    if (input.mode === "reuse") {
      if (!input.sessionId) {
        return { ok: false, status: "error", error: "sessionId is required when mode=\"reuse\"." };
      }
      const existing = this.deps.repo.getSession(input.sessionId);
      if (!existing || existing.projectId !== project.id) {
        return { ok: false, status: "error", error: `Worker session not found in project: ${input.sessionId}` };
      }
      if (existing.hqRole && existing.hqRole !== "worker") {
        return { ok: false, status: "error", error: `Cannot reuse HQ system session (${existing.hqRole}) as worker.` };
      }
      workerSession = existing;
    } else {
      const fallbackProfile = await this.deps.registry.getEffectiveProfile("lead", project.id);
      const chosenAdapter: AdapterId | undefined = input.adapterId ?? fallbackProfile?.adapterId;
      const chosenModel: string | undefined = input.model ?? fallbackProfile?.model;
      if (!chosenAdapter || !chosenModel) {
        return { ok: false, status: "error", error: "No adapter/model available for worker session." };
      }
      workerSession = this.deps.repo.createSession({
        kind: "project",
        projectId: project.id,
        workDir: project.path,
        isScratch: false,
        nodeId: project.nodeId,
        title: input.title?.trim() || `[${input.role}] ${compactText(input.prompt, 48) || project.name}`,
        adapterId: chosenAdapter,
        accountId: input.adapterId ? null : (fallbackProfile?.accountId ?? null),
        model: chosenModel,
        thinkingLevel:
          input.thinkingLevel !== undefined
            ? input.thinkingLevel
            : input.adapterId
              ? null
              : (fallbackProfile?.thinkingLevel ?? null),
        permissionMode: input.role === "coder" ? "acceptEdits" : "plan",
        hqRole: "worker",
        hqAgentId: `worker:${input.role}`,
      });
    }

    const lockOwnerTaskId = task?.id ?? crypto.randomUUID();
    let acquiredLock = false;
    if (input.role === "coder") {
      const lockRes = this.deps.lockManager.acquire({
        projectId: project.id,
        ownerTaskId: lockOwnerTaskId,
        ownerSessionId: workerSession.id,
        ownerRole: "worker",
        reason: `Coder · ${compactText(input.prompt, 80)}`,
      });
      if (!lockRes.ok) {
        return {
          ok: false,
          status: "conflict",
          error: `Project "${project.name}" is locked by ${lockRes.holder.ownerRole} (${lockRes.holder.reason}).`,
          holder: lockRes.holder,
        };
      }
      acquiredLock = true;
    }

    const inFlight = task ? this.inFlightTasks.get(task.id) : undefined;
    const prevActiveSession = inFlight?.activeSessionId;
    if (inFlight) inFlight.activeSessionId = workerSession.id;

    const workerRolePath = `Chief → Lead → ${capitalizeRole(input.role)}`;
    if (task) {
      const runningTask = this.deps.repo.updateHqTask(task.id, {
        status: input.role === "reviewer" ? "reviewing" : "running",
        assignedRole: "worker",
        workerSessionId: workerSession.id,
        rolePath: workerRolePath,
      });
      if (runningTask) this.emitTaskUpdate(runningTask);
    }

    const startedAt = Date.now();
    let workerTurnId: string | null = null;
    const defaults = this.deps.sessionHost.getRuntimeDefaultsSafe?.();
    const targetAdapter: AdapterId = input.adapterId ?? workerSession.adapterId;
    const targetModel = input.model ?? workerSession.model;
    const targetThinking =
      input.thinkingLevel !== undefined ? input.thinkingLevel : (workerSession.thinkingLevel ?? null);

    try {
      await this.deps.sessionHost.runTurn(
        {
          sessionId: workerSession.id,
          trigger: "subagent",
          prompt: input.prompt,
          adapterId: targetAdapter,
          accountId: workerSession.accountId ?? null,
          model: targetModel,
          thinkingLevel: targetThinking,
          permissionMode: input.role === "coder" ? "acceptEdits" : "plan",
          apiKey: defaults?.apiKey ?? "",
          globalSystemPrompt: defaults?.globalSystemPrompt,
        },
        {
          onAccepted: (info) => {
            workerTurnId = info.turnId;
          },
          onRejected: (err) => {
            throw new Error(err.message);
          },
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (task) {
        const failed = this.deps.repo.updateHqTask(task.id, {
          status: "failed",
          headline: compactText(msg, 180) || "Worker execution failed",
          workerSessionId: workerSession.id,
          ...(workerTurnId ? { workerTurnId } : {}),
        });
        if (failed) {
          this.emitTaskUpdate(failed);
          return { ok: false, status: "error", error: msg, receipt: toHqTaskReceipt(failed) };
        }
      }
      return { ok: false, status: "error", error: msg };
    } finally {
      if (inFlight) inFlight.activeSessionId = prevActiveSession;
      if (acquiredLock) this.deps.lockManager.release(project.id, lockOwnerTaskId);
    }

    const turn = workerTurnId ? this.deps.repo.getTurnById(workerSession.id, workerTurnId) : null;
    const durationStr = formatDurationCompact(Date.now() - startedAt);
    const toolCount = turn?.tools.length ?? 0;
    const filesChanged = turn ? extractFilesChangedFromTools(turn.tools) : [];
    const metricParts = [durationStr, `${toolCount} tools`];
    if (filesChanged.length > 0) metricParts.push(`${filesChanged.length} files`);
    const metricsLine = metricParts.join(" · ");
    const headline = turn
      ? extractHeadlineFromTurnText(turn.text || turn.error || "", `${capitalizeRole(input.role)} hoàn tất`)
      : `${capitalizeRole(input.role)} hoàn tất`;
    const workerFailed = !turn || turn.status === "error" || turn.status === "aborted";

    if (task) {
      const updated = this.deps.repo.updateHqTask(task.id, {
        workerSessionId: workerSession.id,
        workerTurnId,
        headline,
        metricsLine,
        ...(filesChanged.length > 0 ? { filesChanged } : {}),
        ...(workerFailed ? { status: "failed" } : {}),
      });
      if (updated) {
        this.emitTaskUpdate(updated);
        const receipt = toHqTaskReceipt(updated);
        if (workerFailed) {
          return {
            ok: false,
            status: "error",
            error: compactText(turn?.error ?? headline, 180) || "Worker failed",
            receipt,
          };
        }
        return { ok: true, receipt, workerSessionId: workerSession.id, workerTurnId };
      }
    }

    const syntheticReceipt: HqTaskReceipt = {
      taskId: task?.id ?? lockOwnerTaskId,
      projectId: project.id,
      projectName: project.name,
      rolePath: workerRolePath,
      status: workerFailed ? "failed" : "running",
      headline,
      metricsLine,
      sessionId: workerSession.id,
      turnId: workerTurnId,
      ...(filesChanged.length > 0 ? { filesChanged } : {}),
      needsDeploy: false,
      updatedAt: Date.now(),
    };
    if (workerFailed) {
      return {
        ok: false,
        status: "error",
        error: compactText(turn?.error ?? headline, 180) || "Worker failed",
        receipt: syntheticReceipt,
      };
    }
    return { ok: true, receipt: syntheticReceipt, workerSessionId: workerSession.id, workerTurnId };
  }

  reportToChief(input: {
    leadSessionId: string;
    leadProjectId: string;
    taskId?: string;
    headline: string;
    metricsLine?: string;
    needsDeploy: boolean;
    deployScope?: HqDeployScope;
    filesChanged?: string[];
  }): { ok: true; receipt: HqTaskReceipt } | { ok: false; error: string } {
    const taskId = input.taskId || this.activeLeadTaskBySession.get(input.leadSessionId);
    if (!taskId) return { ok: false, error: "No active taskId found for this Lead session." };
    const task = this.deps.repo.getHqTask(taskId);
    if (!task) return { ok: false, error: `HQ task not found: ${taskId}` };
    if (task.projectId !== input.leadProjectId) {
      return { ok: false, error: "Task does not belong to Lead's project." };
    }
    const inFlight = this.inFlightTasks.get(task.id);
    if (inFlight) inFlight.reportedByLead = true;

    const nextStatus: HqTaskStatus = input.needsDeploy ? "ready_to_deploy" : "completed";
    const updated = this.deps.repo.updateHqTask(task.id, {
      status: nextStatus,
      headline: compactText(input.headline, 180) || task.headline,
      ...(input.metricsLine !== undefined ? { metricsLine: compactText(input.metricsLine, 120) || null } : {}),
      needsDeploy: input.needsDeploy,
      ...(input.deployScope !== undefined ? { deployScope: input.deployScope } : {}),
      ...(input.filesChanged && input.filesChanged.length > 0
        ? { filesChanged: input.filesChanged.slice(0, 20) }
        : {}),
    });
    if (!updated) return { ok: false, error: "Failed to update task." };
    this.emitTaskUpdate(updated);
    return { ok: true, receipt: toHqTaskReceipt(updated) };
  }

  dispatchDevOpsReadonly(input: {
    chiefSessionId: string;
    chiefTurnId: string;
    chiefNodeId?: string | null;
    projectId: string;
    action: "check" | "verify";
    notes?: string;
  }):
    | { ok: true; taskId: string; status: "running"; cardAttached: true }
    | { ok: false; error: string } {
    const project = this.deps.repo.getProject(input.projectId);
    if (!project) return { ok: false, error: `Project not found: ${input.projectId}` };
    if (input.chiefNodeId && project.nodeId && project.nodeId !== input.chiefNodeId) {
      return {
        ok: false,
        error: `Project "${project.name}" thuộc node "${project.nodeId}", không thuộc node hiện tại "${input.chiefNodeId}".`,
      };
    }

    const taskId = crypto.randomUUID();
    const task = this.deps.repo.createHqTask({
      id: taskId,
      chiefSessionId: input.chiefSessionId,
      chiefTurnId: input.chiefTurnId,
      widgetId: `hq-task:${taskId}`,
      projectId: project.id,
      assignedRole: "devops",
      rolePath: "Chief → @devops",
      status: "running",
      headline: `@devops ${input.action} · ${project.name}`,
      needsDeploy: false,
    });
    this.emitTaskUpdate(task);

    const entry: InFlightTaskEntry = {
      abortController: new AbortController(),
      reportedByLead: true,
    };
    this.inFlightTasks.set(taskId, entry);

    void (async () => {
      try {
        const res = await this.deps.devopsRunner.dispatch({
          projectId: project.id,
          action: input.action,
          notes: input.notes,
          callerSessionId: input.chiefSessionId,
          callerTurnId: input.chiefTurnId,
        });
        if (entry.abortController.signal.aborted) return;
        const updated = this.deps.repo.updateHqTask(taskId, {
          status: res.ok ? "completed" : "failed",
          headline: compactText(res.summary, 180) || `@devops ${input.action} ${res.ok ? "OK" : "lỗi"}`,
          ...(res.devopsSessionId ? { workerSessionId: res.devopsSessionId } : {}),
          ...(res.turnId ? { workerTurnId: res.turnId } : {}),
          ...(res.sha ? { commitSha: res.sha } : {}),
        });
        if (updated) this.emitTaskUpdate(updated);
      } catch (err) {
        if (entry.abortController.signal.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
        const failed = this.deps.repo.updateHqTask(taskId, {
          status: "failed",
          headline: compactText(msg, 180) || "@devops lỗi",
        });
        if (failed) this.emitTaskUpdate(failed);
      } finally {
        this.inFlightTasks.delete(taskId);
      }
    })();

    return { ok: true, taskId, status: "running", cardAttached: true };
  }

  cancelTask(
    taskId: string,
    opts?: { expectedNodeId?: string | null; expectedChiefSessionId?: string | null },
  ): { ok: true; task: HqTaskRecord } | { ok: false; status: number; error: string } {
    const task = this.deps.repo.getHqTask(taskId);
    if (!task) return { ok: false, status: 404, error: "HQ task not found." };
    const scope = assertTaskOwnership(this.deps.repo, task, opts);
    if (!scope.ok) return scope;
    const entry = this.inFlightTasks.get(taskId);
    if (entry) {
      entry.abortController.abort();
      if (entry.activeSessionId) {
        this.deps.sessionHost.abortTurn(entry.activeSessionId);
      }
      this.inFlightTasks.delete(taskId);
    }
    return this.deps.approvalService.cancelTask(taskId, opts);
  }

  async archiveOldChiefHistory(opts?: { nodeId?: string | null }): Promise<HqArchiveResponse> {
    const { activeNodeId } = await this.resolveNodeContext({
      nodeId: opts?.nodeId,
      requireExplicitWhenMultiNode: true,
    });
    const chief = this.deps.repo.findHqSession({
      hqRole: "chief",
      hqAgentId: buildProfileId("chief", activeNodeId),
      projectId: null,
    });
    if (!chief) {
      return { ok: true, compacted: false, totalTurns: 0, message: "Chưa có phiên Chief HQ." };
    }
    const detail = this.deps.repo.getSessionWithTurns(chief.id, { turnLimit: 1 });
    const totalTurns = detail?.totalTurns ?? 0;
    if (totalTurns === 0) {
      return { ok: true, compacted: false, totalTurns: 0, message: "Bàn làm việc đang trống." };
    }

    const canSummaryCompact =
      Boolean(this.deps.sessionHost.compactSession) &&
      chief.adapterId !== "agy-acp" &&
      chief.adapterId !== "codex-openai";
    if (canSummaryCompact) {
      try {
        const defaults = this.deps.sessionHost.getRuntimeDefaultsSafe?.();
        await this.deps.sessionHost.compactSession!({
          sessionId: chief.id,
          apiKey: defaults?.apiKey ?? "",
        });
        return { ok: true, compacted: true, totalTurns, message: "Đã nén ngữ cảnh Chief HQ." };
      } catch {
        // Fallback below resets native thread pointer cleanly while preserving visible history.
      }
    }

    const lastSeq = detail?.turns?.[detail.turns.length - 1]?.seq ?? totalTurns;
    this.deps.repo.setSessionCompaction(chief.id, {
      summary: "[Chief HQ desk cleared by owner. Historical cards remain viewable in timeline and Peek.]",
      archivePath: null,
      compactedAt: Date.now(),
      compactedUpToSeq: lastSeq,
      resetExternalSessionId: true,
    });
    return { ok: true, compacted: true, totalTurns, message: "Đã dọn ngữ cảnh Chief HQ (lịch sử vẫn giữ nguyên)." };
  }

  disposeAll(): void {
    for (const entry of this.inFlightTasks.values()) {
      entry.abortController.abort();
      if (entry.activeSessionId) {
        try {
          this.deps.sessionHost.abortTurn(entry.activeSessionId);
        } catch {
          // ignore on shutdown
        }
      }
    }
    this.inFlightTasks.clear();
    this.activeLeadTaskBySession.clear();
  }
}
