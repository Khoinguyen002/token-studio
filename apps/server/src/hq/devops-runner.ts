import crypto from "node:crypto";
import type {
  HqDevOpsAction,
  HqDevOpsDispatchResult,
  ProjectRecord,
  ProjectRunbook,
} from "@studio/protocol";
import type { AgentSessionManager } from "../agent/sessions.js";
import type { StudioRepository } from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";
import type { SfClient } from "../nodes/sf-client.js";
import { shellQuote } from "../nodes/git.js";
import { wrapMuseDelegatedPrompt } from "../subagents/muse-origin-guard.js";
import type { ProjectWriteLockManager } from "./lock-manager.js";
import type { HqRegistryService } from "./registry.js";

export interface DevOpsSessionHost {
  runTurn: AgentSessionManager["runTurn"];
  getRuntimeDefaultsSafe?: () => { apiKey: string; globalSystemPrompt?: string } | undefined;
}

export interface DevOpsDispatchInput {
  projectId: string;
  action: HqDevOpsAction;
  files?: string[];
  commitMessage?: string;
  notes?: string;
  hqTaskId?: string | null;
  callerSessionId?: string;
  callerTurnId?: string;
  fromMuse?: boolean;
  approvedByOwner?: boolean;
  skipRestart?: boolean;
}

export interface DevOpsJobSnapshot {
  ok: boolean;
  jobId: string;
  projectId: string;
  action: HqDevOpsAction;
  devopsSessionId: string | null;
  turnId: string | null;
  status: "running" | HqDevOpsDispatchResult["status"];
  startedAt: number;
  finishedAt?: number;
  elapsedMs: number;
  summary: string;
  sha?: string;
  restarted?: boolean;
  verify?: Record<string, unknown>;
  lockHolder?: HqDevOpsDispatchResult["lockHolder"];
  alreadyRunning?: boolean;
}

interface InternalDevOpsJob {
  jobId: string;
  projectId: string;
  action: HqDevOpsAction;
  startedAt: number;
  finishedAt?: number;
  status: "running" | HqDevOpsDispatchResult["status"];
  result?: HqDevOpsDispatchResult;
  promise: Promise<DevOpsJobSnapshot>;
}

const MAX_FINISHED_DEVOPS_JOBS = 50;
const DEVOPS_JOB_TTL_MS = 30 * 60_000;

function tryExtractJsonSummary(text: string): {
  sha?: string;
  restarted?: boolean;
  verify?: Record<string, unknown>;
} {
  const fenced = /```json\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  let lastParsed: Record<string, unknown> | null = null;
  while ((match = fenced.exec(text)) !== null) {
    try {
      const parsed = JSON.parse(match[1]!) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        lastParsed = parsed as Record<string, unknown>;
      }
    } catch {
      // ignore invalid json fence
    }
  }
  if (!lastParsed) return {};
  return {
    sha: typeof lastParsed.sha === "string" ? lastParsed.sha : undefined,
    restarted: typeof lastParsed.restarted === "boolean" ? lastParsed.restarted : undefined,
    verify:
      lastParsed.verify && typeof lastParsed.verify === "object" && !Array.isArray(lastParsed.verify)
        ? (lastParsed.verify as Record<string, unknown>)
        : undefined,
  };
}

function buildDevOpsPrompt(opts: {
  project: ProjectRecord;
  runbook: ProjectRunbook;
  input: DevOpsDispatchInput;
}): string {
  const { project, runbook, input } = opts;
  const lines: string[] = [
    `[HQ @devops TASK — ${input.action.toUpperCase()}]`,
    `Project: ${project.name} (path: ${project.path || "/"}, node: ${project.nodeId})`,
  ];

  if (runbook.deployScript || runbook.runbookMarkdown.trim()) {
    lines.push("");
    lines.push("## Project Runbook (authoritative — do NOT re-read full AGENTS.md unless an error occurs)");
    if (runbook.deployScript) {
      lines.push(`Deploy script: \`${runbook.deployScript}\``);
    }
    if (runbook.runbookMarkdown.trim()) {
      lines.push(runbook.runbookMarkdown.trim());
    }
  } else {
    lines.push("");
    lines.push("No saved runbook found for this project. Inspect repository deploy instructions minimally before acting.");
  }

  lines.push("");
  lines.push("## Requested Action");
  lines.push(`- action: ${input.action}`);
  if (input.files && input.files.length > 0) {
    lines.push(`- files: ${input.files.join(", ")}`);
  }
  if (input.commitMessage) {
    lines.push(`- commitMessage: ${input.commitMessage}`);
  }
  if (input.notes) {
    lines.push(`- notes: ${input.notes}`);
  }
  if (input.hqTaskId) {
    lines.push(`- hqTaskId: ${input.hqTaskId}`);
  }

  if (input.action === "deploy" && runbook.deployScript) {
    const fileArg = input.files && input.files.length > 0 ? input.files.join(",") : "";
    const msgArg = input.commitMessage ? shellQuote(input.commitMessage, false) : shellQuote("chore: deploy changes", false);
    const extraFlags = input.skipRestart ? " --skip-restart" : "";
    const suggestedCmd = fileArg
      ? `${runbook.deployScript} --files ${shellQuote(fileArg, false)} --msg ${msgArg}${extraFlags}`
      : `${runbook.deployScript} --help`;
    lines.push("");
    lines.push("Execute directly in 1 call (do not re-read AGENTS.md if this succeeds):");
    lines.push(`\`${suggestedCmd}\``);
  } else if (input.action === "verify" || input.action === "check") {
    lines.push("");
    lines.push(
      input.action === "verify"
        ? "In `plan` mode (read-only), do NOT look for `node_exec` or `run_background_command`; call `studio_hq:hq_run_verify` (executes the saved `--verify-only` script or read-only git checks) and `studio_hq:hq_check_deploy_safety` directly."
        : "Read-only check only in `plan` mode: do NOT look for `node_exec` or `run_background_command`. Call `studio_hq:hq_run_verify` and `studio_hq:hq_check_deploy_safety` to inspect git status, services, active turns, and write locks. Do NOT mutate files, commit, push, or restart.",
    );
  }

  lines.push("");
  if (input.hqTaskId) {
    lines.push(`When finished, call \`hq_report_deploy\` with \`taskId: "${input.hqTaskId}"\`.`);
  } else {
    lines.push("No HQ taskId is linked to this run — do NOT call `hq_report_deploy`.");
  }
  lines.push("Return a concise Vietnamese summary plus a ```json block containing { ok, sha, scope, restarted, verify }.");
  return lines.join("\n");
}

export class DevOpsRunner {
  private readonly jobs = new Map<string, InternalDevOpsJob>();
  private readonly activeJobByProject = new Map<string, string>();

  constructor(
    private readonly repo: StudioRepository,
    private readonly registry: HqRegistryService,
    private readonly lockManager: ProjectWriteLockManager,
    private readonly opts: {
      sessionHost: DevOpsSessionHost;
      sfClient?: Pick<SfClient, "exec">;
      loggerBus?: LoggerBus;
    },
  ) {}

  private toSnapshot(job: InternalDevOpsJob, alreadyRunning?: boolean): DevOpsJobSnapshot {
    const now = job.finishedAt ?? Date.now();
    const res = job.result;
    return {
      ok: job.status === "running" ? true : Boolean(res?.ok),
      jobId: job.jobId,
      projectId: job.projectId,
      action: job.action,
      devopsSessionId: res?.devopsSessionId ?? null,
      turnId: res?.turnId ?? null,
      status: job.status,
      startedAt: job.startedAt,
      ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
      elapsedMs: Math.max(0, now - job.startedAt),
      summary:
        job.status === "running"
          ? `@devops (${job.action}) is still running (${Math.round((now - job.startedAt) / 1000)}s elapsed).`
          : res?.summary ?? "DevOps job finished.",
      ...(res?.sha ? { sha: res.sha } : {}),
      ...(res?.restarted !== undefined ? { restarted: res.restarted } : {}),
      ...(res?.verify ? { verify: res.verify } : {}),
      ...(res?.lockHolder ? { lockHolder: res.lockHolder } : {}),
      ...(alreadyRunning ? { alreadyRunning: true } : {}),
    };
  }

  private pruneJobs(): void {
    const cutoff = Date.now() - DEVOPS_JOB_TTL_MS;
    const finished: InternalDevOpsJob[] = [];
    for (const [id, job] of this.jobs.entries()) {
      if (job.status === "running") continue;
      if ((job.finishedAt ?? job.startedAt) < cutoff) {
        this.jobs.delete(id);
      } else {
        finished.push(job);
      }
    }
    if (finished.length > MAX_FINISHED_DEVOPS_JOBS) {
      finished.sort((a, b) => (a.finishedAt ?? a.startedAt) - (b.finishedAt ?? b.startedAt));
      const excess = finished.length - MAX_FINISHED_DEVOPS_JOBS;
      for (let i = 0; i < excess; i++) {
        this.jobs.delete(finished[i]!.jobId);
      }
    }
  }

  getJob(jobId: string): DevOpsJobSnapshot | null {
    const job = this.jobs.get(jobId);
    return job ? this.toSnapshot(job) : null;
  }

  getActiveJobForProject(projectId: string): DevOpsJobSnapshot | null {
    const activeId = this.activeJobByProject.get(projectId);
    if (!activeId) return null;
    const job = this.jobs.get(activeId);
    if (!job || job.status !== "running") {
      this.activeJobByProject.delete(projectId);
      return null;
    }
    return this.toSnapshot(job);
  }

  getLatestJobForProject(projectId: string): DevOpsJobSnapshot | null {
    let latest: InternalDevOpsJob | null = null;
    for (const job of this.jobs.values()) {
      if (job.projectId !== projectId) continue;
      if (!latest || job.startedAt > latest.startedAt) {
        latest = job;
      }
    }
    return latest ? this.toSnapshot(latest) : null;
  }

  startJob(input: DevOpsDispatchInput): {
    started: boolean;
    alreadyRunning: boolean;
    job: DevOpsJobSnapshot;
  } {
    this.pruneJobs();
    const existing = this.getActiveJobForProject(input.projectId);
    if (existing) {
      return { started: false, alreadyRunning: true, job: { ...existing, alreadyRunning: true } };
    }
    const jobId = `devops-${crypto.randomUUID().slice(0, 12)}`;
    const job: InternalDevOpsJob = {
      jobId,
      projectId: input.projectId,
      action: input.action,
      startedAt: Date.now(),
      status: "running",
      promise: null as unknown as Promise<DevOpsJobSnapshot>,
    };
    this.jobs.set(jobId, job);
    this.activeJobByProject.set(input.projectId, jobId);

    job.promise = this.dispatch(input)
      .then((res) => {
        job.result = res;
        job.status = res.status;
        job.finishedAt = Date.now();
        return this.toSnapshot(job);
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        job.result = {
          ok: false,
          devopsSessionId: null,
          turnId: null,
          status: "failed",
          summary: msg,
        };
        job.status = "failed";
        job.finishedAt = Date.now();
        return this.toSnapshot(job);
      })
      .finally(() => {
        if (this.activeJobByProject.get(input.projectId) === jobId) {
          this.activeJobByProject.delete(input.projectId);
        }
        this.pruneJobs();
      });

    return { started: true, alreadyRunning: false, job: this.toSnapshot(job) };
  }

  async waitJob(jobId: string, timeoutMs: number): Promise<DevOpsJobSnapshot | null> {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    if (job.status !== "running" || timeoutMs <= 0) {
      return this.toSnapshot(job);
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        job.promise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return this.toSnapshot(job);
  }

  async dispatch(input: DevOpsDispatchInput): Promise<HqDevOpsDispatchResult> {
    const project = this.repo.getProject(input.projectId);
    if (!project) {
      return {
        ok: false,
        devopsSessionId: null,
        turnId: null,
        status: "failed",
        summary: `Project not found: ${input.projectId}`,
      };
    }
    if (!project.nodeId) {
      return {
        ok: false,
        devopsSessionId: null,
        turnId: null,
        status: "failed",
        summary: `Project "${project.name}" is missing nodeId (Pure Hub mode requires a remote node).`,
      };
    }

    const runbook = this.registry.getEffectiveRunbook(project);
    const { session, profile } = await this.registry.getOrCreateWarmSession("devops", project);
    const taskId = `devops-${crypto.randomUUID().slice(0, 12)}`;
    const needsWriteLock = input.action === "deploy";

    let acquiredLock = false;
    if (needsWriteLock) {
      const lockRes = this.lockManager.acquire({
        projectId: project.id,
        ownerTaskId: taskId,
        ownerSessionId: session.id,
        ownerRole: "devops",
        reason: `${input.action}: ${input.commitMessage ?? (input.files?.join(", ") || "project deploy")}`,
      });
      if (!lockRes.ok) {
        return {
          ok: false,
          devopsSessionId: session.id,
          turnId: null,
          status: "conflict",
          summary: `Project "${project.name}" is currently locked by ${lockRes.holder.ownerRole} (task=${lockRes.holder.ownerTaskId}, reason=${lockRes.holder.reason}).`,
          lockHolder: lockRes.holder,
        };
      }
      acquiredLock = true;
    }

    try {
      const rawPrompt = buildDevOpsPrompt({ project, runbook, input });
      let effectivePrompt = rawPrompt;
      if (input.fromMuse && input.callerSessionId && input.callerTurnId) {
        const callerTurn = this.repo.getTurnById(input.callerSessionId, input.callerTurnId);
        const recentUserTurns = this.repo.getRecentUserTurns(input.callerSessionId, {
          limit: 5,
          upToSeq: callerTurn?.seq,
        });
        const wrapped = wrapMuseDelegatedPrompt({
          trustedUserTurns: recentUserTurns.map((t) => ({ seq: t.seq, prompt: t.prompt })),
          delegatedPrompt: rawPrompt,
          kind: "spawn",
        });
        effectivePrompt = input.approvedByOwner
          ? `[HUB HUMAN APPROVAL CONFIRMED: The human owner explicitly clicked Approve on the K Studio DEVOPS approval dialog for this request]\n\n${wrapped}`
          : wrapped;
      }

      const defaults = this.opts.sessionHost.getRuntimeDefaultsSafe?.();
      let acceptedTurnId: string | null = null;
      let rejectedError: { code: string; message: string; status: number } | null = null;

      await this.opts.sessionHost.runTurn(
        {
          sessionId: session.id,
          trigger: "subagent",
          prompt: effectivePrompt,
          adapterId: profile.adapterId,
          accountId: profile.accountId ?? undefined,
          model: profile.model,
          thinkingLevel: profile.thinkingLevel ?? undefined,
          permissionMode: input.action === "deploy" ? "acceptEdits" : "plan",
          apiKey: defaults?.apiKey ?? "",
          globalSystemPrompt: profile.systemPromptOverride?.trim() || defaults?.globalSystemPrompt,
        },
        {
          onAccepted: (info) => {
            acceptedTurnId = info.turnId;
          },
          onRejected: (err) => {
            rejectedError = err;
          },
        },
      );

      if (rejectedError !== null) {
        const errInfo = rejectedError as { code: string; message: string; status: number };
        return {
          ok: false,
          devopsSessionId: session.id,
          turnId: acceptedTurnId,
          status: "failed",
          summary: `DevOps turn rejected (${errInfo.code}): ${errInfo.message}`,
        };
      }

      const finishedTurn = acceptedTurnId
        ? this.repo.getTurnById(session.id, acceptedTurnId)
        : null;
      const text = finishedTurn?.text?.trim() ?? "";
      const extracted = tryExtractJsonSummary(text);
      const turnStatus = finishedTurn?.status ?? "completed";

      if (turnStatus === "aborted") {
        return {
          ok: false,
          devopsSessionId: session.id,
          turnId: acceptedTurnId,
          status: "aborted",
          summary: text || finishedTurn?.error || "DevOps turn aborted.",
          ...extracted,
        };
      }
      if (turnStatus === "error") {
        return {
          ok: false,
          devopsSessionId: session.id,
          turnId: acceptedTurnId,
          status: "failed",
          summary: finishedTurn?.error || text || "DevOps turn failed.",
          ...extracted,
        };
      }

      return {
        ok: true,
        devopsSessionId: session.id,
        turnId: acceptedTurnId,
        status: "completed",
        summary: text || "DevOps task completed.",
        ...extracted,
      };
    } catch (err) {
      return {
        ok: false,
        devopsSessionId: session.id,
        turnId: null,
        status: "failed",
        summary: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (acquiredLock) {
        this.lockManager.release(project.id, taskId);
      }
    }
  }

  async recoverPendingRestartsOnBoot(): Promise<Array<{ id: string; ok: boolean; output: string }>> {
    const pending = this.repo.listPendingRestarts();
    if (pending.length === 0) return [];
    const results: Array<{ id: string; ok: boolean; output: string }> = [];

    for (const item of pending) {
      try {
        const project = item.projectId ? this.repo.getProject(item.projectId) : null;
        if (!project?.nodeId || !this.opts.sfClient) {
          this.opts.loggerBus?.warn(
            "system",
            "hq.restart_verify_skipped",
            `Skipped post-restart verify for ${item.id} (missing project nodeId or sfClient).`,
            { data: { id: item.id, sha: item.sha } },
          );
          this.repo.deletePendingRestart(item.id);
          results.push({ id: item.id, ok: false, output: "Skipped: missing nodeId or sfClient" });
          continue;
        }
        const commands =
          item.verifyCommands.length > 0
            ? item.verifyCommands
            : [
                "systemctl --user is-active token-studio infisical-agent",
                "curl -s -o /dev/null -w '%{http_code}\\n' http://127.0.0.1:4310/",
                "journalctl --user -u token-studio -n 15 --no-pager | tail -5",
              ];
        const joined = commands.join(" && ");
        const execRes = await this.opts.sfClient.exec(project.nodeId, joined, project.path, 30_000);
        const ok = execRes.exitCode === 0;
        this.opts.loggerBus?.info(
          "system",
          ok ? "hq.restart_verify_ok" : "hq.restart_verify_failed",
          `Post-restart verify for ${project.name} (${item.sha.slice(0, 7)}): ${ok ? "OK" : `exit=${execRes.exitCode}`}`,
          {
            sessionId: item.devopsSessionId,
            data: { id: item.id, sha: item.sha, output: execRes.output.slice(0, 2_000) },
          },
        );
        this.repo.deletePendingRestart(item.id);
        results.push({ id: item.id, ok, output: execRes.output });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.opts.loggerBus?.warn(
          "system",
          "hq.restart_verify_error",
          `Post-restart verify error for ${item.id}: ${msg}`,
          { data: { id: item.id, sha: item.sha } },
        );
        this.repo.deletePendingRestart(item.id);
        results.push({ id: item.id, ok: false, output: msg });
      }
    }

    return results;
  }
}
