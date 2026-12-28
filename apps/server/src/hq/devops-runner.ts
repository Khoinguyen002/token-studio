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
  callerSessionId?: string;
  callerTurnId?: string;
  fromMuse?: boolean;
  approvedByOwner?: boolean;
  skipRestart?: boolean;
}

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
  } else if (input.action === "verify" && runbook.deployScript) {
    lines.push("");
    lines.push(`Execute directly: \`${runbook.deployScript} --verify-only\``);
  } else if (input.action === "check") {
    lines.push("");
    lines.push("Read-only check only: inspect git status, active turns/services, and report readiness. Do NOT mutate files, commit, push, or restart.");
  }

  lines.push("");
  lines.push("Return a concise Vietnamese summary plus a ```json block containing { ok, sha, scope, restarted, verify }.");
  return lines.join("\n");
}

export class DevOpsRunner {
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
      await this.registry.maybeAutoCompactSession(session.id, profile.compactTokenThreshold);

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
