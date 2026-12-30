import type {
  HqAgentProfile,
  HqPersistentRole,
  ProjectRecord,
  ProjectRunbook,
  SessionSummary,
} from "@studio/protocol";
import type { AgentSessionManager } from "../agent/sessions.js";
import type { StudioRepository } from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";
import type { SubagentManager } from "../subagents/manager.js";
import { ensureScratchDir } from "../workspace/security.js";

export const TOKEN_STUDIO_DEFAULT_DEPLOY_SCRIPT = "node scripts/deploy.mjs";

export const TOKEN_STUDIO_DEFAULT_RUNBOOK = [
  "# token-studio Deploy Runbook",
  "- Deploy script: `node scripts/deploy.mjs --files <csv> --msg \"<conventional commit>\"`",
  "- Scope auto-detect:",
  "  - `apps/web/**` only -> typecheck web + build web (no restart; prod serves `apps/web/dist` live).",
  "  - `apps/server/**` or `packages/**` -> run deploy script with `--skip-restart`, then call `hq_schedule_restart({ projectId, sha: \"<newSha>\", scope: \"server_restart\", verifyCommands: [\"node scripts/deploy.mjs --verify-only\"] })` so Hub drains active turns to 0 and restarts cleanly (NEVER run raw `systemctl --user restart token-studio` directly).",
  "  - `services/sf/**` -> `pnpm test:sf` + `pnpm build:sf`; do NOT auto-restart tunnels without explicit owner confirmation.",
  "- Never `rsync`/`scp`, never `git add -A`, never `git push --force`, never read secrets/env files.",
  "- Always verify after deploy: `systemctl --user is-active token-studio infisical-agent`, `curl http://127.0.0.1:4310/` == 200, journal contains `Server listening`, and `index.html` points to built bundle.",
  "- Return concise JSON summary (`ok`, `sha`, `scope`, `restarted`, `restartScheduled`, `pendingRestartId`, `verify`).",
].join("\n");

export function isTokenStudioProject(project: Pick<ProjectRecord, "name" | "path">): boolean {
  const nameLc = project.name.trim().toLowerCase();
  const pathLc = project.path.replace(/\\/g, "/").trim().toLowerCase();
  return nameLc === "token-studio" || pathLc === "token-studio" || pathLc.endsWith("/token-studio");
}

export function buildProfileId(role: HqPersistentRole, scopeId?: string | null): string {
  if (role === "chief") return scopeId ? `chief:${scopeId}` : "chief";
  if (role === "devops") return scopeId ? `devops:${scopeId}` : "devops";
  return scopeId ? `lead:${scopeId}` : "lead:default";
}

export interface HqSessionHost {
  compactSession?: AgentSessionManager["compactSession"];
  getRuntimeDefaultsSafe?: () => { apiKey: string; globalSystemPrompt?: string } | undefined;
}

export class HqRegistryService {
  constructor(
    private readonly repo: StudioRepository,
    private readonly opts: {
      subagentManager?: Pick<SubagentManager, "listValidModels">;
      sessionHost?: HqSessionHost;
      loggerBus?: LoggerBus;
    } = {},
  ) {}

  async getEffectiveProfile(
    role: HqPersistentRole,
    scopeId?: string | null,
  ): Promise<HqAgentProfile | null> {
    const exactId = buildProfileId(role, scopeId);
    const exact = this.repo.getHqAgentProfile(exactId);
    if (exact && (exact.adapterId as string) !== "muse") return exact;

    if (scopeId) {
      const globalFallbackId = buildProfileId(role, null);
      const globalFallback = this.repo.getHqAgentProfile(globalFallbackId);
      if (globalFallback && (globalFallback.adapterId as string) !== "muse") {
        return globalFallback;
      }
    }

    // Fallback to the first configured trusted provider/model (never muse).
    if (!this.opts.subagentManager) return null;
    try {
      const catalogs = await this.opts.subagentManager.listValidModels({ excludeMuse: true });
      for (const cat of catalogs) {
        if (cat.adapterId === "muse" || !cat.available) continue;
        if (cat.quotaStatus === "exhausted") continue;
        const chosenModelId = cat.pinnedModel?.model ?? cat.defaultModel ?? cat.models[0]?.id;
        if (!chosenModelId) continue;
        const chosenModel = cat.models.find((m) => m.id === chosenModelId) ?? cat.models[0];
        const lowThinking =
          chosenModel?.thinkingLevels.find((lvl) => lvl.toLowerCase() === "low") ??
          chosenModel?.defaultThinkingLevel ??
          null;
        return {
          id: exactId,
          role,
          projectId: role === "lead" ? (scopeId ?? null) : null,
          adapterId: cat.adapterId,
          accountId: cat.pinnedModel?.accountId ?? cat.accounts?.find((a) => a.isDefault)?.id ?? null,
          model: chosenModelId,
          thinkingLevel: lowThinking,
          systemPromptOverride: null,
          approvalPolicy: role === "devops" ? "auto_deploy" : "always_ask",
          compactTokenThreshold: 80_000,
          updatedAt: Date.now(),
        };
      }
    } catch (err) {
      this.opts.loggerBus?.warn(
        "agent",
        "hq.profile_fallback_failed",
        `Failed to resolve fallback HQ profile for role=${role}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return null;
  }

  ensureDefaultTokenStudioRunbook(project: ProjectRecord): ProjectRunbook | null {
    if (!isTokenStudioProject(project)) return null;
    const existing = this.repo.getProjectRunbook(project.id);
    if (existing) return existing;
    return this.repo.upsertProjectRunbook({
      projectId: project.id,
      deployScript: TOKEN_STUDIO_DEFAULT_DEPLOY_SCRIPT,
      runbookMarkdown: TOKEN_STUDIO_DEFAULT_RUNBOOK,
      requireRestartGlobs: ["apps/server/**", "packages/**", "package.json", "pnpm-lock.yaml"],
      webOnlyGlobs: ["apps/web/**"],
    });
  }

  getEffectiveRunbook(project: ProjectRecord): ProjectRunbook {
    const stored = this.repo.getProjectRunbook(project.id);
    if (stored) return stored;
    if (isTokenStudioProject(project)) {
      return (
        this.ensureDefaultTokenStudioRunbook(project) ?? {
          projectId: project.id,
          deployScript: TOKEN_STUDIO_DEFAULT_DEPLOY_SCRIPT,
          runbookMarkdown: TOKEN_STUDIO_DEFAULT_RUNBOOK,
          requireRestartGlobs: ["apps/server/**", "packages/**", "package.json", "pnpm-lock.yaml"],
          webOnlyGlobs: ["apps/web/**"],
          updatedAt: Date.now(),
        }
      );
    }
    return {
      projectId: project.id,
      deployScript: null,
      runbookMarkdown: "",
      requireRestartGlobs: ["apps/server/**", "packages/**"],
      webOnlyGlobs: ["apps/web/**"],
      updatedAt: 0,
    };
  }

  async getOrCreateWarmSession(
    role: HqPersistentRole,
    project: ProjectRecord | null,
    profileOverride?: HqAgentProfile | null,
    opts?: { nodeId?: string | null; nodeName?: string | null },
  ): Promise<{ session: SessionSummary; profile: HqAgentProfile; created: boolean }> {
    const targetNodeId =
      role === "chief"
        ? (opts?.nodeId ?? null)
        : role === "devops"
          ? (opts?.nodeId ?? project?.nodeId ?? null)
          : (project?.nodeId ?? null);
    const scopeId =
      role === "chief" || role === "devops"
        ? targetNodeId
        : (project?.id ?? opts?.nodeId ?? null);
    const profile = profileOverride ?? (await this.getEffectiveProfile(role, scopeId));
    if (!profile) {
      throw new Error(
        `No configured trusted adapter/model available for HQ role "${role}". Configure a non-Muse provider in Settings first.`,
      );
    }
    if ((profile.adapterId as string) === "muse") {
      throw new Error(`HQ role "${role}" cannot use muse adapter.`);
    }
    const hqAgentId =
      role === "devops"
        ? targetNodeId
          ? `devops:${targetNodeId}`
          : "devops"
        : buildProfileId(role, scopeId);
    const lookupProjectId = role === "devops" ? null : (project?.id ?? null);

    const existing = this.repo.findHqSession({
      hqRole: role,
      hqAgentId,
      projectId: lookupProjectId,
    });

    if (existing) {
      const needsPatch =
        existing.adapterId !== profile.adapterId ||
        existing.model !== profile.model ||
        (existing.accountId ?? null) !== (profile.accountId ?? null) ||
        (existing.thinkingLevel ?? null) !== (profile.thinkingLevel ?? null);
      if (needsPatch) {
        const updated = this.repo.updateSession(existing.id, {
          adapterId: profile.adapterId,
          model: profile.model,
          accountId: profile.accountId ?? null,
          thinkingLevel: profile.thinkingLevel ?? null,
        });
        if (updated) return { session: updated, profile, created: false };
      }
      return { session: existing, profile, created: false };
    }

    const workDir =
      role === "devops"
        ? ""
        : project
          ? project.path
          : ensureScratchDir(`hq-${hqAgentId.replace(/[^a-zA-Z0-9_-]/g, "-")}`);
    const title =
      role === "devops"
        ? `@devops · ${opts?.nodeName ?? targetNodeId ?? "global"}`
        : role === "chief"
          ? opts?.nodeName
            ? `Chief HQ · ${opts.nodeName}`
            : targetNodeId
              ? `Chief HQ · ${targetNodeId}`
              : "Chief HQ"
          : `Lead · ${project?.name ?? "default"}`;

    const created = this.repo.createSession({
      kind: role === "devops" ? "conversation" : project ? "project" : "conversation",
      projectId: lookupProjectId,
      workDir,
      isScratch: role === "devops" ? true : !project,
      nodeId: targetNodeId,
      title,
      adapterId: profile.adapterId,
      accountId: profile.accountId ?? null,
      model: profile.model,
      thinkingLevel: profile.thinkingLevel ?? null,
      permissionMode: role === "devops" ? "acceptEdits" : "plan",
      hqRole: role,
      hqAgentId,
    });
    return { session: created, profile, created: true };
  }
}
