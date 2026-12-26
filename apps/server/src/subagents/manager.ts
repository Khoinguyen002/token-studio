import crypto from "node:crypto";
import { resolveConcurrencyProviderBucket, type AdapterRegistry } from "@studio/adapters";
import {
  normalizeProviderOrder,
  resolveEffortSpec,
  TOKEN_PLAN_MODELS,
  toEffectiveEffortSpecFromModel,
  type AdapterId,
  type AgyNodeQuota,
  type ClaudeCodeQuota,
  type CodexOpenAiQuota,
  type PermissionMode,
  type QueuedMessage,
  type SessionDetail,
  type SessionSummary,
  type StudioEvent,
  type SubagentStatus,
  type SubagentSummary,
  type TurnStatus,
  type TurnTrigger,
} from "@studio/protocol";
import type { AgyAcpRuntimeManager } from "../agy/runtime-manager.js";
import type { MuseService } from "../agent/muse.js";
import {
  coerceThinkingLevelForSpec,
  lookupProviderDefaultThinking,
  resolveCompatModelEffort,
} from "../agent/effort.js";
import type { ClaudeCodeService } from "../claude-code/service.js";
import { getClaudeProviderAliases } from "../claude-code/providers/index.js";
import type { CodexOpenAiService } from "../codex-openai/service.js";
import type { OpenAiCompatService } from "../openai-compat/service.js";
import { getOpenAiCompatProviderAliases } from "../openai-compat/providers/index.js";
import type { StudioRuntimeConfig } from "../config.js";
import type { StudioRepository, SubagentSessionRow } from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";
import { redactString, type RedactContext } from "../logging/redact.js";
import type { ModelCatalogService } from "../models/catalog.js";
import type { ScheduleManager } from "../tasks/schedule-manager.js";
import type { BackgroundTaskManager } from "../tasks/task-manager.js";
import type { WakeupDispatcher } from "../tasks/wakeup-dispatcher.js";
import { ensureScratchDir } from "../workspace/security.js";
import { wrapMuseDelegatedPrompt } from "./muse-origin-guard.js";

export const MAX_SUBAGENT_DEPTH = 1;
export const MAX_ACTIVE_SUBAGENTS_PER_PARENT = 5;

export interface SubagentModelOption {
  id: string;
  label: string;
  thinkingLevels: string[];
  defaultThinkingLevel?: string;
  description?: string;
  pinned?: boolean;
}

export type SubagentQuotaStatus = "ok" | "low" | "exhausted" | "unknown";

export interface SubagentProviderCatalog {
  adapterId: "agy-acp" | "codex-openai" | "claude-code" | "codex" | "muse";
  label: string;
  available: boolean;
  defaultModel?: string;
  pinnedModel?: { model: string; accountId?: string } | null;
  quotaStatus?: SubagentQuotaStatus;
  accounts?: Array<{
    id: string;
    label?: string;
    email?: string;
    providerId?: string;
    isDefault: boolean;
    authenticated: boolean;
    defaultModel?: string;
    models?: SubagentModelOption[];
    quota?: AgyNodeQuota | null;
    quotaExhaustedUntil?: number;
    quotaStatus?: SubagentQuotaStatus;
    quotaRemainingPercent?: number;
    cooldownUntil?: number;
    quotaResetsAt?: number | string;
  }>;
  models: SubagentModelOption[];
}

function promotePinnedSubagentModels(
  models: SubagentModelOption[],
  pinnedModelId?: string | null,
): SubagentModelOption[] {
  const target = pinnedModelId?.trim();
  if (!target) return models;
  const idx = models.findIndex((m) => m.id === target);
  if (idx === -1) return models;
  const pinnedItem: SubagentModelOption = { ...models[idx]!, pinned: true };
  if (idx === 0) return [pinnedItem, ...models.slice(1)];
  return [pinnedItem, ...models.slice(0, idx), ...models.slice(idx + 1)];
}

type SubagentAccountCatalogItem = NonNullable<SubagentProviderCatalog["accounts"]>[number];

function pickDefaultThinkingLevel(
  configured: string | undefined,
  levels: string[],
  fallback: string | undefined,
): string | undefined {
  if (levels.length === 0) return undefined;
  for (const candidate of [configured, fallback]) {
    const trimmed = candidate?.trim().toLowerCase();
    if (!trimmed) continue;
    const match = levels.find((lvl) => lvl.toLowerCase() === trimmed);
    if (match) return match;
  }
  return undefined;
}

function pickAgyQuotaGroup(quota: AgyNodeQuota, modelId?: string) {
  const groups = quota.groups ?? [];
  if (groups.length === 0) return undefined;
  const lower = modelId?.trim().toLowerCase() ?? "";
  if (lower.startsWith("claude-") || lower.startsWith("gpt-")) {
    return (
      groups.find((g) => /claude|gpt/i.test(g.name)) ??
      groups.find((g) => g.buckets.some((b) => b.id.toLowerCase().startsWith("3p"))) ??
      groups[0]
    );
  }
  return groups.find((g) => /gemini/i.test(g.name)) ?? groups[0];
}

function getAgyAccountQuotaState(
  acct: SubagentAccountCatalogItem,
  modelId?: string,
  nowMs = Date.now(),
): { exhausted: boolean; minRemainingFraction?: number } {
  if (acct.quotaExhaustedUntil && acct.quotaExhaustedUntil > nowMs) {
    return { exhausted: true, minRemainingFraction: 0 };
  }
  const quota = acct.quota;
  if (!quota || !quota.available) return { exhausted: false };
  const group = pickAgyQuotaGroup(quota, modelId);
  if (!group) return { exhausted: false };
  let minFrac: number | undefined;
  for (const b of group.buckets) {
    if (b.disabled) continue;
    if (typeof b.remainingFraction === "number" && Number.isFinite(b.remainingFraction)) {
      minFrac = minFrac === undefined ? b.remainingFraction : Math.min(minFrac, b.remainingFraction);
    }
  }
  if (minFrac === undefined) return { exhausted: false };
  return { exhausted: minFrac <= 0, minRemainingFraction: minFrac };
}

type CompactQuotaHint = {
  quotaStatus?: SubagentQuotaStatus;
  quotaRemainingPercent?: number;
  cooldownUntil?: number;
  quotaResetsAt?: number | string;
};

function summarizeAgyAccountQuota(
  quota: AgyNodeQuota | null | undefined,
  cooldownUntil: number | undefined,
  modelId: string | undefined,
  nowMs: number,
): CompactQuotaHint {
  if (cooldownUntil && cooldownUntil > nowMs) {
    return {
      quotaStatus: "exhausted",
      quotaRemainingPercent: 0,
      cooldownUntil,
    };
  }
  if (!quota || !quota.available) return {};
  const primaryGroup = pickAgyQuotaGroup(quota, modelId);
  const collectMinFrac = (groups: AgyNodeQuota["groups"]): number | undefined => {
    let minFrac: number | undefined;
    for (const g of groups) {
      for (const b of g.buckets) {
        if (b.disabled) continue;
        if (typeof b.remainingFraction === "number" && Number.isFinite(b.remainingFraction)) {
          minFrac = minFrac === undefined ? b.remainingFraction : Math.min(minFrac, b.remainingFraction);
        }
      }
    }
    return minFrac;
  };
  let minFrac = primaryGroup ? collectMinFrac([primaryGroup]) : undefined;
  if (minFrac === undefined) minFrac = collectMinFrac(quota.groups ?? []);
  if (minFrac === undefined) return {};
  const pct = Math.max(0, Math.min(100, Math.round(minFrac * 100)));
  return {
    quotaStatus: pct <= 0 ? "exhausted" : pct <= 15 ? "low" : "ok",
    quotaRemainingPercent: pct,
  };
}

function summarizeCodexOpenAiAccountQuota(
  quota: CodexOpenAiQuota | null | undefined,
): CompactQuotaHint {
  if (!quota || !quota.available) return {};
  let minRem: number | null = null;
  let earliestReset: number | undefined;
  for (const bucket of quota.buckets ?? []) {
    for (const w of bucket.windows ?? []) {
      if (typeof w.remainingPercent === "number" && Number.isFinite(w.remainingPercent)) {
        minRem = minRem === null ? w.remainingPercent : Math.min(minRem, w.remainingPercent);
        if (w.remainingPercent <= 0 && typeof w.resetsAt === "number" && Number.isFinite(w.resetsAt)) {
          earliestReset = earliestReset === undefined ? w.resetsAt : Math.min(earliestReset, w.resetsAt);
        }
      }
    }
  }
  if (quota.ordinaryUsageAllowed === false || (minRem !== null && minRem <= 0)) {
    return {
      quotaStatus: "exhausted",
      quotaRemainingPercent: 0,
      ...(earliestReset !== undefined ? { quotaResetsAt: earliestReset } : {}),
    };
  }
  if (minRem !== null) {
    const pct = Math.max(0, Math.min(100, Math.round(minRem)));
    return {
      quotaStatus: pct <= 15 ? "low" : "ok",
      quotaRemainingPercent: pct,
    };
  }
  return {};
}

function summarizeCompatProfileQuota(
  quota: ClaudeCodeQuota | null | undefined,
): CompactQuotaHint {
  if (!quota || !quota.available) return {};
  const remPct =
    typeof quota.remainingPercent === "number" && Number.isFinite(quota.remainingPercent)
      ? Math.max(0, Math.min(100, Math.round(quota.remainingPercent)))
      : undefined;
  const remUsd =
    typeof quota.remainingUsd === "number" && Number.isFinite(quota.remainingUsd)
      ? quota.remainingUsd
      : undefined;
  if (
    quota.status === "exhausted" ||
    quota.status === "expired" ||
    quota.status === "paused" ||
    (remPct !== undefined && remPct <= 0) ||
    (remUsd !== undefined && remUsd <= 0)
  ) {
    return {
      quotaStatus: "exhausted",
      ...(remPct !== undefined ? { quotaRemainingPercent: remPct } : {}),
      ...(quota.resetsAt ? { quotaResetsAt: quota.resetsAt } : {}),
    };
  }
  if (remPct !== undefined && remPct <= 15) {
    return { quotaStatus: "low", quotaRemainingPercent: remPct };
  }
  if (quota.status === "active" || remPct !== undefined || (remUsd !== undefined && remUsd > 0)) {
    return {
      quotaStatus: "ok",
      ...(remPct !== undefined ? { quotaRemainingPercent: remPct } : {}),
    };
  }
  return {};
}

function aggregateProviderQuotaStatus(
  accounts: SubagentAccountCatalogItem[],
): SubagentQuotaStatus | undefined {
  const authed = accounts.filter((a) => a.authenticated);
  if (authed.length === 0) return undefined;
  if (authed.some((a) => a.quotaStatus === "ok")) return "ok";
  if (authed.some((a) => a.quotaStatus === "low")) return "low";
  if (authed.some((a) => !a.quotaStatus || a.quotaStatus === "unknown")) return undefined;
  return "exhausted";
}

function chooseBestAgyAccount(
  accounts: SubagentAccountCatalogItem[],
  opts: { requestedModel?: string; parentAccountId?: string | null },
): SubagentAccountCatalogItem | undefined {
  const authed = accounts.filter((a) => a.authenticated);
  if (authed.length === 0) return undefined;

  let modelPool = authed;
  if (opts.requestedModel) {
    const needle = opts.requestedModel.toLowerCase();
    const withModel = authed.filter((a) =>
      a.models?.some((m) => m.id.toLowerCase() === needle),
    );
    if (withModel.length > 0) {
      modelPool = withModel;
    }
  }

  const nowMs = Date.now();
  const withQuota = modelPool.map((acct, index) => ({
    acct,
    index,
    ...getAgyAccountQuotaState(acct, opts.requestedModel, nowMs),
  }));
  const healthy = withQuota.filter((entry) => !entry.exhausted);
  const candidates = healthy.length > 0 ? healthy : withQuota;

  if (opts.parentAccountId) {
    const parentHit = candidates.find((c) => c.acct.id === opts.parentAccountId);
    if (parentHit) return parentHit.acct;
  }
  const defaultHit = candidates.find((c) => c.acct.isDefault);
  if (defaultHit) return defaultHit.acct;

  candidates.sort((a, b) => {
    const fa = a.minRemainingFraction ?? 0.5;
    const fb = b.minRemainingFraction ?? 0.5;
    if (fb !== fa) return fb - fa;
    return a.index - b.index;
  });
  return candidates[0]?.acct;
}

export interface SubagentSessionHost {
  isSessionActive(sessionId: string): boolean;
  isSessionDeleting?(sessionId: string): boolean;
  getActiveTurnSnapshot?(sessionId: string): { adapterId: string; accountId?: string } | null;
  getSessionWithLiveState(sessionId: string, options?: { turnLimit?: number }): SessionDetail | null;
  runTurn(
    params: {
      sessionId: string;
      prompt: string;
      trigger?: TurnTrigger;
      adapterId: AdapterId;
      accountId?: string | null;
      model: string;
      thinkingLevel?: string | null;
      permissionMode: PermissionMode;
      apiKey: string;
      globalSystemPrompt?: string;
    },
    options?: { fromQueue?: boolean },
  ): Promise<void>;
  abortTurn(sessionId: string): boolean;
  abortAndWait(sessionId: string, timeoutMs?: number): Promise<void>;
  pauseQueue?(sessionId: string): void;
  clearQueue?(sessionId: string): void;
  enqueueMessage(params: {
    sessionId: string;
    prompt: string;
    adapterId: AdapterId;
    accountId?: string | null;
    model: string;
    thinkingLevel?: string | null;
    permissionMode: PermissionMode;
    trigger?: TurnTrigger;
  }): QueuedMessage;
  sendQueuedNow(
    sessionId: string,
    messageId: string,
    opts?: { force?: boolean; drainTimeoutMs?: number },
  ): Promise<{
    ok: boolean;
    state: "sent" | "draining" | "aborting";
    abortedActive: boolean;
    waitingTools: string[];
  }>;
  getRuntimeDefaultsSafe(): { apiKey: string; globalSystemPrompt?: string } | undefined;
  broadcast(event: StudioEvent): void;
}

function normalizeProviderAlias(
  raw?: string,
): "agy-acp" | "codex-openai" | "claude-code" | "codex" | "muse" | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (!s) return undefined;
  if (s === "muse" || s === "muse-web" || s === "muse_web" || s === "muse.ai") {
    return "muse";
  }
  if (s === "agy-acp" || s === "agy" || s === "antigravity" || s === "antigravity-acp") {
    return "agy-acp";
  }
  if (
    s === "codex-openai" ||
    s === "codex_openai" ||
    s === "openai" ||
    s === "chatgpt" ||
    s === "codex-official"
  ) {
    return "codex-openai";
  }
  if (
    s === "claude-code" ||
    s === "claude_code" ||
    s === "claude" ||
    s === "anthropic-compat" ||
    s === "anthropic_compat" ||
    getClaudeProviderAliases().has(s)
  ) {
    return "claude-code";
  }
  if (
    s === "codex" ||
    s === "token-plan" ||
    s === "token_plan" ||
    s === "alibaba" ||
    s === "openai-compat" ||
    s === "openai_compat" ||
    getOpenAiCompatProviderAliases().has(s)
  ) {
    return "codex";
  }
  return undefined;
}

const PERMISSION_RANK: Record<PermissionMode, number> = {
  plan: 0,
  default: 1,
  acceptEdits: 2,
  auto: 2,
  dontAsk: 2,
  bypassPermissions: 3,
};

function capPermissionMode(
  ceiling: PermissionMode,
  requested?: PermissionMode,
): PermissionMode {
  const ceilingRank = PERMISSION_RANK[ceiling] ?? 1;
  if (ceilingRank === 0) return "plan";
  const desired: PermissionMode =
    requested ?? (ceilingRank >= 2 ? "acceptEdits" : ceiling);
  return (PERMISSION_RANK[desired] ?? 1) > ceilingRank ? ceiling : desired;
}

function clipText(
  raw: string | undefined,
  maxLen = 200,
  redactContext?: RedactContext,
): string | undefined {
  if (!raw) return undefined;
  const cleaned = redactString(raw, redactContext).replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export class SubagentManager {
  private readonly repo: StudioRepository;
  private readonly sessionHost: SubagentSessionHost;
  private readonly wakeupDispatcher: WakeupDispatcher;
  private readonly registry: AdapterRegistry;
  private readonly agyManager?: AgyAcpRuntimeManager;
  private readonly codexOpenAiService?: CodexOpenAiService;
  private readonly claudeCodeService?: ClaudeCodeService;
  private readonly openAiCompatService?: OpenAiCompatService;
  private readonly museService?: MuseService;
  private readonly taskManager?: BackgroundTaskManager;
  private readonly scheduleManager?: ScheduleManager;
  private readonly modelCatalog: ModelCatalogService;
  private readonly config: Pick<
    StudioRuntimeConfig,
    "enabledModels" | "defaultAdapter" | "defaultModel" | "defaultThinkingLevel"
  > & {
    enabledModelsByProvider?: StudioRuntimeConfig["enabledModelsByProvider"];
    defaultThinkingByProvider?: StudioRuntimeConfig["defaultThinkingByProvider"];
    providerOrder?: StudioRuntimeConfig["providerOrder"];
    pinnedModelsByProvider?: StudioRuntimeConfig["pinnedModelsByProvider"];
  };
  private readonly redactContext?: RedactContext;
  private readonly bus?: LoggerBus;

  private readonly suppressedWakeups = new Set<string>();
  private readonly turnFinishWaiters = new Map<string, Set<() => void>>();
  private readonly inFlightSpawnsByParent = new Map<string, number>();

  constructor(opts: {
    repo: StudioRepository;
    sessionHost: SubagentSessionHost;
    wakeupDispatcher: WakeupDispatcher;
    registry: AdapterRegistry;
    agyManager?: AgyAcpRuntimeManager;
    codexOpenAiService?: CodexOpenAiService;
    claudeCodeService?: ClaudeCodeService;
    openAiCompatService?: OpenAiCompatService;
    museService?: MuseService;
    taskManager?: BackgroundTaskManager;
    scheduleManager?: ScheduleManager;
    modelCatalog: ModelCatalogService;
    config: Pick<
      StudioRuntimeConfig,
      "enabledModels" | "defaultAdapter" | "defaultModel" | "defaultThinkingLevel"
    > & {
      enabledModelsByProvider?: StudioRuntimeConfig["enabledModelsByProvider"];
      defaultThinkingByProvider?: StudioRuntimeConfig["defaultThinkingByProvider"];
      providerOrder?: StudioRuntimeConfig["providerOrder"];
      pinnedModelsByProvider?: StudioRuntimeConfig["pinnedModelsByProvider"];
    };
    redactContext?: RedactContext;
    bus?: LoggerBus;
  }) {
    this.repo = opts.repo;
    this.sessionHost = opts.sessionHost;
    this.wakeupDispatcher = opts.wakeupDispatcher;
    this.registry = opts.registry;
    this.agyManager = opts.agyManager;
    this.codexOpenAiService = opts.codexOpenAiService;
    this.claudeCodeService = opts.claudeCodeService;
    this.openAiCompatService = opts.openAiCompatService;
    this.museService = opts.museService;
    this.taskManager = opts.taskManager;
    this.scheduleManager = opts.scheduleManager;
    this.modelCatalog = opts.modelCatalog;
    this.config = opts.config;
    this.redactContext = opts.redactContext;
    this.bus = opts.bus;
  }

  private mapRowToSummary(row: SubagentSessionRow): SubagentSummary {
    const live = this.sessionHost.getSessionWithLiveState(row.id, { turnLimit: 1 });
    const latestTurn = live?.turns[live.turns.length - 1];
    const activeStatus = live?.activeStatus ?? row.activeTurnStatus;

    let status: SubagentStatus;
    if (row.subagentClosed) {
      status = "closed";
    } else if (activeStatus === "queued") {
      status = "queued";
    } else if (activeStatus === "running") {
      status = "running";
    } else if (latestTurn?.status === "completed" || row.lastTurnStatus === "completed") {
      status = "completed";
    } else if (latestTurn?.status === "aborted" || row.lastTurnStatus === "aborted") {
      status = "aborted";
    } else if (latestTurn?.status === "error" || row.lastTurnStatus === "error") {
      status = "error";
    } else {
      status = "idle";
    }

    return {
      id: row.id,
      parentSessionId: row.parentSessionId ?? "",
      ...(row.parentTurnId ? { parentTurnId: row.parentTurnId } : {}),
      role: row.subagentRole || "subagent",
      title: redactString(row.title, this.redactContext),
      adapterId: row.adapterId,
      ...(row.accountId ? { accountId: row.accountId } : {}),
      model: row.model,
      ...(row.thinkingLevel ? { thinkingLevel: row.thinkingLevel } : {}),
      permissionMode: row.permissionMode,
      status,
      closed: Boolean(row.subagentClosed),
      turnCount: row.turnCount,
      ...(live?.activeTurnId ?? row.activeTurnId
        ? { activeTurnId: live?.activeTurnId ?? row.activeTurnId }
        : {}),
      ...(clipText(latestTurn?.text ?? row.lastTurnPreview, 240, this.redactContext)
        ? { lastTurnPreview: clipText(latestTurn?.text ?? row.lastTurnPreview, 240, this.redactContext) }
        : {}),
      ...(clipText(latestTurn?.error ?? row.lastTurnError, 240, this.redactContext)
        ? { lastTurnError: clipText(latestTurn?.error ?? row.lastTurnError, 240, this.redactContext) }
        : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      lastMessageAt: row.lastMessageAt,
    };
  }

  private buildSummaryForSessionId(subId: string): SubagentSummary | null {
    const session = this.repo.getSession(subId);
    if (!session || session.sessionType !== "sub" || !session.parentSessionId) return null;
    const rows = this.repo.listSubagents(session.parentSessionId);
    const match = rows.find((r) => r.id === subId);
    return match ? this.mapRowToSummary(match) : null;
  }

  private broadcastSubagentUpdated(parentSessionId: string, subId: string): void {
    const summary = this.buildSummaryForSessionId(subId);
    if (!summary) return;
    this.sessionHost.broadcast({
      type: "subagent_updated",
      parentSessionId,
      subagent: summary,
    });
  }

  onSubagentStateChanged(subSession: SessionSummary): void {
    if (subSession.sessionType !== "sub" || !subSession.parentSessionId) return;
    this.broadcastSubagentUpdated(subSession.parentSessionId, subSession.id);
  }

  getCachedProviderHintLine(): string {
    const parts: string[] = [];

    const agySnap = this.agyManager?.getCachedHubModelsSnapshot();
    const agyDef =
      agySnap?.accounts.find((a) => a.isDefault && a.authenticated) ??
      agySnap?.accounts.find((a) => a.authenticated);
    if (agyDef?.authenticated) {
      parts.push(
        `agy-acp (default: ${agyDef.defaultModel ?? agyDef.models[0]?.id ?? "unknown"}, ${agyDef.models.length} cached)`,
      );
    }

    const codexSnap = this.codexOpenAiService?.getCachedModelsSnapshot();
    const codexDef =
      codexSnap?.accounts.find((a) => a.isDefault && a.authenticated) ??
      codexSnap?.accounts.find((a) => a.authenticated);
    if (codexDef?.authenticated) {
      parts.push(
        `codex-openai (default: ${codexDef.defaultModel ?? codexDef.models[0]?.id ?? "gpt-5.4"}, ${codexDef.models.length} cached)`,
      );
    }

    if (this.claudeCodeService?.isConfigured()) {
      const models = this.claudeCodeService.getModels();
      parts.push(
        `claude-code (Anthropic Compat, default: ${this.claudeCodeService.getDefaultModel()}, ${models.length} configured)`,
      );
    }

    if (this.openAiCompatService) {
      if (this.openAiCompatService.isConfigured()) {
        const models = this.openAiCompatService.getModels();
        parts.push(
          `codex (OpenAI Compat, default: ${this.openAiCompatService.getDefaultModel()}, ${models.length} configured)`,
        );
      }
    } else {
      const apiKey = this.sessionHost.getRuntimeDefaultsSafe()?.apiKey ?? "";
      if (apiKey?.trim()) {
        const defCodex =
          this.config.defaultAdapter === "codex" ? this.config.defaultModel : "qwen4-max-preview";
        parts.push(`codex (OpenAI Compat, default: ${defCodex})`);
      }
    }

    if (this.museService?.isConfigured()) {
      parts.push("muse (Muse Web, project read-only, 1 concurrent)");
    }

    return parts.length > 0
      ? `Available providers: ${parts.join("; ")}. Call list_subagent_models for exact live model IDs & thinkingLevels.`
      : "Call list_subagent_models first to inspect configured providers and valid model IDs.";
  }

  async listValidModels(opts?: {
    provider?: string;
    refresh?: boolean;
    parentSessionId?: string;
    excludeMuse?: boolean;
  }): Promise<SubagentProviderCatalog[]> {
    const filterProvider = opts?.provider ? normalizeProviderAlias(opts.provider) : undefined;
    if (opts?.provider && !filterProvider) {
      throw new Error(
        `Unknown provider "${opts.provider}". Valid providers: agy-acp, codex-openai, claude-code, codex, muse.`,
      );
    }

    const applyEnabledFilter = (
      models: SubagentModelOption[],
      enabledIds?: string[] | null,
    ): SubagentModelOption[] => {
      if (!enabledIds || enabledIds.length === 0) return models;
      const byId = new Map(models.map((m) => [m.id, m]));
      const ordered: SubagentModelOption[] = [];
      const seen = new Set<string>();
      for (const id of enabledIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const match = byId.get(id);
        if (match) ordered.push(match);
      }
      return ordered.length > 0 ? ordered : models;
    };

    const out: SubagentProviderCatalog[] = [];

    if (!filterProvider || filterProvider === "agy-acp") {
      const agyCat = this.agyManager
        ? await this.agyManager.getHubModelCatalog({ refresh: opts?.refresh })
        : { defaultAccountId: undefined, accounts: [] };
      const accounts = agyCat.accounts;
      const defaultAcct =
        accounts.find((a) => a.isDefault && a.authenticated) ??
        accounts.find((a) => a.authenticated);
      const mergedModels = new Map<string, SubagentModelOption>();
      const agyAccountModelsById = new Map<string, SubagentModelOption[]>();
      const orderedAccts = defaultAcct
        ? [defaultAcct, ...accounts.filter((a) => a.id !== defaultAcct.id)]
        : accounts;
      for (const acct of orderedAccts) {
        if (!acct.authenticated) continue;
        const acctEfforts = (acct.thinkingLevels ?? []).map((t) => t.value);
        const acctModelOpts: SubagentModelOption[] = [];
        for (const m of acct.models) {
          const mEfforts =
            m.thinkingLevels && m.thinkingLevels.length > 0
              ? m.thinkingLevels.map((t) => t.value)
              : acctEfforts;
          const resolvedDefault = pickDefaultThinkingLevel(
            lookupProviderDefaultThinking(this.config.defaultThinkingByProvider, "agy-acp", m.id),
            mEfforts,
            m.defaultThinkingLevel ?? acct.defaultThinkingLevel,
          );
          const opt: SubagentModelOption = {
            id: m.id,
            label: m.label,
            thinkingLevels: mEfforts,
            ...(resolvedDefault ? { defaultThinkingLevel: resolvedDefault } : {}),
            ...(m.description ? { description: m.description } : {}),
          };
          acctModelOpts.push(opt);
          if (!mergedModels.has(m.id)) {
            mergedModels.set(m.id, opt);
          }
        }
        agyAccountModelsById.set(acct.id, acctModelOpts);
      }
      const agyPin = this.config.pinnedModelsByProvider?.["agy-acp"] ?? null;
      const agyFiltered = promotePinnedSubagentModels(
        applyEnabledFilter(
          [...mergedModels.values()],
          this.config.enabledModelsByProvider?.["agy-acp"],
        ),
        agyPin?.model,
      );
      const validAgyPin =
        agyPin && agyFiltered.some((m) => m.id === agyPin.model)
          ? {
              model: agyPin.model,
              ...(agyPin.accountId &&
              accounts.some(
                (a) =>
                  a.authenticated &&
                  a.id === agyPin.accountId &&
                  (agyAccountModelsById.get(a.id) ?? agyFiltered).some(
                    (m) => m.id === agyPin.model,
                  ),
              )
                ? { accountId: agyPin.accountId }
                : {}),
            }
          : null;
      const rawAgyDefault = defaultAcct?.defaultModel ?? defaultAcct?.models[0]?.id;
      const agyDefault =
        rawAgyDefault && agyFiltered.some((m) => m.id === rawAgyDefault)
          ? rawAgyDefault
          : (agyFiltered[0]?.id ?? rawAgyDefault);
      const nowMs = Date.now();
      const agyMappedAccounts: SubagentAccountCatalogItem[] = accounts.map((a) => {
        const cooldownUntil = this.agyManager?.getHubAccountQuotaCooldownUntil?.(a.id);
        const acctModels = agyAccountModelsById.get(a.id);
        const promotedAcctModels = acctModels
          ? promotePinnedSubagentModels(acctModels, validAgyPin?.model)
          : undefined;
        const hint = summarizeAgyAccountQuota(
          a.quota ?? null,
          cooldownUntil,
          validAgyPin?.model ?? agyDefault,
          nowMs,
        );
        return {
          id: a.id,
          ...(a.label ? { label: a.label } : {}),
          ...(a.email ? { email: a.email } : {}),
          isDefault: a.isDefault,
          authenticated: a.authenticated,
          ...(a.defaultModel ? { defaultModel: a.defaultModel } : {}),
          ...(promotedAcctModels && promotedAcctModels.length > 0 ? { models: promotedAcctModels } : {}),
          quota: a.quota ?? null,
          ...(cooldownUntil ? { quotaExhaustedUntil: cooldownUntil } : {}),
          ...hint,
        };
      });
      const agyQuotaStatus = aggregateProviderQuotaStatus(agyMappedAccounts);
      out.push({
        adapterId: "agy-acp",
        label: "Antigravity ACP",
        available: accounts.some((a) => a.authenticated),
        defaultModel: agyDefault,
        ...(validAgyPin ? { pinnedModel: validAgyPin } : {}),
        ...(agyQuotaStatus ? { quotaStatus: agyQuotaStatus } : {}),
        accounts: agyMappedAccounts,
        models: agyFiltered,
      });
    }

    if (!filterProvider || filterProvider === "codex-openai") {
      const codexCat = this.codexOpenAiService
        ? await this.codexOpenAiService.getModelCatalog({ refresh: opts?.refresh })
        : { defaultAccountId: undefined, accounts: [] };
      const accounts = codexCat.accounts;
      const defaultAcct =
        accounts.find((a) => a.isDefault && a.authenticated) ??
        accounts.find((a) => a.authenticated);
      const mergedModels = new Map<string, SubagentModelOption>();
      const orderedAccts = defaultAcct
        ? [defaultAcct, ...accounts.filter((a) => a.id !== defaultAcct.id)]
        : accounts;
      for (const acct of orderedAccts) {
        if (!acct.authenticated) continue;
        for (const m of acct.models) {
          if (mergedModels.has(m.id)) continue;
          const mLevels = (m.thinkingLevels ?? []).map((t) => t.value);
          const resolvedDefault = pickDefaultThinkingLevel(
            lookupProviderDefaultThinking(
              this.config.defaultThinkingByProvider,
              "codex-openai",
              m.id,
            ),
            mLevels,
            m.defaultThinkingLevel,
          );
          mergedModels.set(m.id, {
            id: m.id,
            label: m.label,
            thinkingLevels: mLevels,
            ...(resolvedDefault ? { defaultThinkingLevel: resolvedDefault } : {}),
            ...(m.description ? { description: m.description } : {}),
          });
        }
      }
      const codexPin = this.config.pinnedModelsByProvider?.["codex-openai"] ?? null;
      const codexOpenAiFiltered = promotePinnedSubagentModels(
        applyEnabledFilter(
          [...mergedModels.values()],
          this.config.enabledModelsByProvider?.["codex-openai"],
        ),
        codexPin?.model,
      );
      const validCodexPin =
        codexPin && codexOpenAiFiltered.some((m) => m.id === codexPin.model)
          ? {
              model: codexPin.model,
              ...(codexPin.accountId &&
              accounts.some((a) => a.authenticated && a.id === codexPin.accountId)
                ? { accountId: codexPin.accountId }
                : {}),
            }
          : null;
      const rawCodexDefault = defaultAcct?.defaultModel ?? defaultAcct?.models[0]?.id;
      const codexOpenAiDefault =
        rawCodexDefault && codexOpenAiFiltered.some((m) => m.id === rawCodexDefault)
          ? rawCodexDefault
          : (codexOpenAiFiltered[0]?.id ?? rawCodexDefault);
      const codexMappedAccounts: SubagentAccountCatalogItem[] = accounts.map((a) => ({
        id: a.id,
        ...(a.label ? { label: a.label } : {}),
        ...(a.account?.email ? { email: a.account.email } : {}),
        isDefault: a.isDefault,
        authenticated: a.authenticated,
        ...(a.defaultModel ? { defaultModel: a.defaultModel } : {}),
        ...summarizeCodexOpenAiAccountQuota(a.quota ?? null),
      }));
      const codexQuotaStatus = aggregateProviderQuotaStatus(codexMappedAccounts);
      out.push({
        adapterId: "codex-openai",
        label: "Codex (ChatGPT / OpenAI)",
        available: accounts.some((a) => a.authenticated),
        defaultModel: codexOpenAiDefault,
        ...(validCodexPin ? { pinnedModel: validCodexPin } : {}),
        ...(codexQuotaStatus ? { quotaStatus: codexQuotaStatus } : {}),
        accounts: codexMappedAccounts,
        models: codexOpenAiFiltered,
      });
    }

    if (!filterProvider || filterProvider === "claude-code") {
      const profiles = this.claudeCodeService?.getProfiles() ?? [];
      const configured = Boolean(this.claudeCodeService?.isConfigured());
      const defaultProf =
        profiles.find((p) => p.isDefault && p.configured) ??
        profiles.find((p) => p.configured) ??
        profiles[0];
      const orderedProfs = defaultProf
        ? [defaultProf, ...profiles.filter((p) => p.id !== defaultProf.id)]
        : profiles;
      const claudePin = this.config.pinnedModelsByProvider?.["claude-code"] ?? null;
      const mergedModels = new Map<string, SubagentModelOption>();
      const mappedAccounts: NonNullable<SubagentProviderCatalog["accounts"]> = [];
      let validClaudePin: { model: string; accountId?: string } | null = null;

      for (const prof of orderedProfs) {
        const mappedProfModels: SubagentModelOption[] = prof.models.map((m) => {
          const spec = toEffectiveEffortSpecFromModel(m, {
            engine: "claude-code",
            providerId: prof.providerId,
          });
          const levels = spec.supported ? [...spec.levels] : [];
          const resolvedDefault = spec.supported ? spec.defaultLevel : undefined;
          return {
            id: m.id,
            label: m.label,
            thinkingLevels: levels,
            ...(resolvedDefault ? { defaultThinkingLevel: resolvedDefault } : {}),
            ...(m.description ? { description: m.description } : {}),
          };
        });
        const fallbackGlobalEnabled =
          prof.enabledModels === undefined && prof.id === "default"
            ? this.config.enabledModelsByProvider?.["claude-code"]
            : prof.enabledModels;
        const profPinMatches = Boolean(
          claudePin && (!claudePin.accountId || claudePin.accountId === prof.id),
        );
        const profFiltered = promotePinnedSubagentModels(
          applyEnabledFilter(mappedProfModels, fallbackGlobalEnabled),
          profPinMatches ? claudePin?.model : undefined,
        );
        if (prof.configured) {
          for (const m of profFiltered) {
            if (!mergedModels.has(m.id)) mergedModels.set(m.id, m);
          }
          if (
            claudePin &&
            claudePin.accountId === prof.id &&
            profFiltered.some((m) => m.id === claudePin.model)
          ) {
            validClaudePin = { model: claudePin.model, accountId: prof.id };
          }
        }
        mappedAccounts.push({
          id: prof.id,
          label: prof.label,
          providerId: prof.providerId,
          isDefault: prof.isDefault,
          authenticated: prof.configured,
          defaultModel: prof.defaultModel,
          models: profFiltered,
          ...summarizeCompatProfileQuota(prof.quota ?? null),
        });
      }

      if (!validClaudePin && claudePin && !claudePin.accountId && mergedModels.has(claudePin.model)) {
        validClaudePin = { model: claudePin.model };
      }
      const claudeFiltered = promotePinnedSubagentModels(
        [...mergedModels.values()],
        validClaudePin?.model,
      );
      const rawClaudeDefault =
        this.claudeCodeService?.getDefaultModel(defaultProf?.id) ??
        defaultProf?.models[0]?.id;
      const claudeDefault =
        rawClaudeDefault && claudeFiltered.some((m) => m.id === rawClaudeDefault)
          ? rawClaudeDefault
          : (claudeFiltered[0]?.id ?? rawClaudeDefault);
      const claudeQuotaStatus = aggregateProviderQuotaStatus(mappedAccounts);
      out.push({
        adapterId: "claude-code",
        label: "Anthropic Compat",
        available: configured,
        defaultModel: claudeDefault,
        ...(validClaudePin ? { pinnedModel: validClaudePin } : {}),
        ...(claudeQuotaStatus ? { quotaStatus: claudeQuotaStatus } : {}),
        ...(mappedAccounts.length > 0 ? { accounts: mappedAccounts } : {}),
        models: claudeFiltered,
      });
    }

    if (!filterProvider || filterProvider === "codex") {
      const codexCompatPin = this.config.pinnedModelsByProvider?.codex ?? null;
      if (this.openAiCompatService) {
        const profiles = this.openAiCompatService.getProfiles();
        const configured = this.openAiCompatService.isConfigured();
        const defaultProf =
          profiles.find((p) => p.isDefault && p.configured) ??
          profiles.find((p) => p.configured) ??
          profiles[0];
        const orderedProfs = defaultProf
          ? [defaultProf, ...profiles.filter((p) => p.id !== defaultProf.id)]
          : profiles;
        const mergedModels = new Map<string, SubagentModelOption>();
        const mappedAccounts: NonNullable<SubagentProviderCatalog["accounts"]> = [];
        const globalCodexEnabled =
          this.config.enabledModelsByProvider?.codex !== undefined
            ? this.config.enabledModelsByProvider.codex
            : this.config.enabledModels;
        let validCodexCompatPin: { model: string; accountId?: string } | null = null;

        for (const prof of orderedProfs) {
          const mappedProfModels: SubagentModelOption[] = prof.models.map((m) => {
            const spec = toEffectiveEffortSpecFromModel(m, {
              engine: "codex",
              providerId: prof.providerId,
            });
            const levels = spec.supported ? [...spec.levels] : [];
            const resolvedDefault = spec.supported ? spec.defaultLevel : undefined;
            return {
              id: m.id,
              label: m.label,
              thinkingLevels: levels,
              ...(resolvedDefault ? { defaultThinkingLevel: resolvedDefault } : {}),
              ...(m.description ? { description: m.description } : {}),
            };
          });
          const fallbackGlobalEnabled =
            prof.enabledModels === undefined && prof.id === "default"
              ? globalCodexEnabled
              : prof.enabledModels;
          const profPinMatches = Boolean(
            codexCompatPin && (!codexCompatPin.accountId || codexCompatPin.accountId === prof.id),
          );
          const profFiltered = promotePinnedSubagentModels(
            applyEnabledFilter(mappedProfModels, fallbackGlobalEnabled),
            profPinMatches ? codexCompatPin?.model : undefined,
          );
          if (prof.configured) {
            for (const m of profFiltered) {
              if (!mergedModels.has(m.id)) mergedModels.set(m.id, m);
            }
            if (
              codexCompatPin &&
              codexCompatPin.accountId === prof.id &&
              profFiltered.some((m) => m.id === codexCompatPin.model)
            ) {
              validCodexCompatPin = { model: codexCompatPin.model, accountId: prof.id };
            }
          }
          mappedAccounts.push({
            id: prof.id,
            label: prof.label,
            providerId: prof.providerId,
            isDefault: prof.isDefault,
            authenticated: prof.configured,
            defaultModel: prof.defaultModel,
            models: profFiltered,
            ...summarizeCompatProfileQuota(prof.quota ?? null),
          });
        }

        if (
          !validCodexCompatPin &&
          codexCompatPin &&
          !codexCompatPin.accountId &&
          mergedModels.has(codexCompatPin.model)
        ) {
          validCodexCompatPin = { model: codexCompatPin.model };
        }
        const codexFiltered = promotePinnedSubagentModels(
          [...mergedModels.values()],
          validCodexCompatPin?.model,
        );
        const rawCodexDefault =
          this.config.defaultAdapter === "codex" &&
          (!defaultProf || defaultProf.models.some((m) => m.id === this.config.defaultModel))
            ? this.config.defaultModel
            : (this.openAiCompatService.getDefaultModel(defaultProf?.id) ??
              defaultProf?.models[0]?.id);
        const codexDefault =
          rawCodexDefault && codexFiltered.some((m) => m.id === rawCodexDefault)
            ? rawCodexDefault
            : (codexFiltered[0]?.id ?? rawCodexDefault);
        const codexCompatQuotaStatus = aggregateProviderQuotaStatus(mappedAccounts);
        out.push({
          adapterId: "codex",
          label: "OpenAI Compat",
          available: configured,
          defaultModel: codexDefault,
          ...(validCodexCompatPin ? { pinnedModel: validCodexCompatPin } : {}),
          ...(codexCompatQuotaStatus ? { quotaStatus: codexCompatQuotaStatus } : {}),
          ...(mappedAccounts.length > 0 ? { accounts: mappedAccounts } : {}),
          models: codexFiltered,
        });
      } else {
        const apiKey =
          this.sessionHost.getRuntimeDefaultsSafe()?.apiKey ?? "";
        const hasKey = Boolean(apiKey.trim());
        const catalog = hasKey
          ? await this.modelCatalog.getModels(apiKey, { force: Boolean(opts?.refresh) })
          : {
              models: TOKEN_PLAN_MODELS.map((m) => ({ ...m })),
            };
        const codexEnabledIds =
          this.config.enabledModelsByProvider?.codex !== undefined
            ? this.config.enabledModelsByProvider.codex
            : this.config.enabledModels;
        const mappedCodex: SubagentModelOption[] = catalog.models.map((m) => {
          const spec = resolveEffortSpec({
            modelId: m.id,
            engine: "codex",
            providerId: "alibaba",
          });
          const levels = spec.supported ? [...spec.levels] : [];
          const resolvedDefault = pickDefaultThinkingLevel(
            lookupProviderDefaultThinking(this.config.defaultThinkingByProvider, "codex", m.id),
            levels,
            spec.supported ? spec.defaultLevel : undefined,
          );
          return {
            id: m.id,
            label: m.label,
            thinkingLevels: levels,
            ...(resolvedDefault ? { defaultThinkingLevel: resolvedDefault } : {}),
            ...(m.notes ? { description: m.notes } : {}),
          };
        });
        const filtered = promotePinnedSubagentModels(
          applyEnabledFilter(mappedCodex, codexEnabledIds),
          codexCompatPin?.model,
        );
        const validLegacyCodexPin =
          codexCompatPin && filtered.some((m) => m.id === codexCompatPin.model)
            ? { model: codexCompatPin.model }
            : null;
        const enabledSet =
          codexEnabledIds && codexEnabledIds.length > 0 ? new Set(codexEnabledIds) : null;
        const defaultCodex =
          this.config.defaultAdapter === "codex" &&
          (!enabledSet || enabledSet.has(this.config.defaultModel))
            ? this.config.defaultModel
            : filtered.find((m) => m.id === "qwen4-max-preview")?.id ?? filtered[0]?.id;
        out.push({
          adapterId: "codex",
          label: "OpenAI Compat",
          available: hasKey,
          defaultModel: defaultCodex,
          ...(validLegacyCodexPin ? { pinnedModel: validLegacyCodexPin } : {}),
          models: filtered,
        });
      }
    }

    if (!opts?.excludeMuse && (!filterProvider || filterProvider === "muse") && (this.museService || filterProvider === "muse")) {
      const parentForMuse = opts?.parentSessionId ? this.repo.getSession(opts.parentSessionId) : null;
      const parentProject = parentForMuse?.projectId ? this.repo.getProject(parentForMuse.projectId) : null;
      const parentHasProject = !opts?.parentSessionId
        ? true
        : Boolean(parentProject && parentProject.nodeId === parentForMuse?.nodeId && parentProject.path.trim());
      const museAccounts = this.museService?.listAccountSummaries().map((acc) => ({
        id: acc.id,
        label: acc.label,
        isDefault: acc.isDefault,
        authenticated: acc.authConfigured,
      })) ?? [];
      out.push({
        adapterId: "muse",
        label: "Muse",
        available: Boolean(this.museService?.isConfigured()) && parentHasProject,
        defaultModel: "Muse Web",
        ...(museAccounts.length > 0 ? { accounts: museAccounts } : {}),
        models: [
          {
            id: "Muse Web",
            label: "Muse Web",
            thinkingLevels: [],
            description: parentHasProject
              ? "Meta Muse Web via Noise-XX WS + Remote MCP (project read-only, 1 concurrent per account)"
              : "Requires a project session (unavailable in standalone conversations)",
          },
        ],
      });
    }

    const order = normalizeProviderOrder(this.config.providerOrder);
    const rank = new Map<string, number>();
    order.forEach((id, idx) => rank.set(id, idx));
    out.sort((a, b) => (rank.get(a.adapterId) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.adapterId) ?? Number.MAX_SAFE_INTEGER));

    return out;
  }

  private async resolveModelSpec(
    parentSession: SessionSummary,
    req: {
      adapterId?: string;
      model?: string;
      thinkingLevel?: string;
      accountId?: string;
    },
  ): Promise<{
    adapterId: AdapterId;
    model: string;
    thinkingLevel: string | null;
    accountId: string | null;
  }> {
    const rawAlias = req.adapterId?.trim().toLowerCase() || undefined;
    const claudeAliasProviderId = rawAlias ? getClaudeProviderAliases().get(rawAlias) : undefined;
    const openAiAliasProviderId = rawAlias
      ? getOpenAiCompatProviderAliases().get(rawAlias)
      : undefined;
    let requestedAdapter: "agy-acp" | "codex-openai" | "claude-code" | "codex" | "muse" | undefined;
    if (req.adapterId?.trim()) {
      requestedAdapter = normalizeProviderAlias(req.adapterId);
      if (!requestedAdapter) {
        throw new Error(
          `Unsupported adapterId "${req.adapterId}". Valid providers: agy-acp, codex-openai, claude-code, codex, muse.`,
        );
      }
    }

    const requestedModel = req.model?.trim() || undefined;
    const requestedThinking = req.thinkingLevel?.trim() || undefined;
    const requestedAccount = req.accountId?.trim() || undefined;

    if (
      !requestedAdapter &&
      !requestedModel &&
      (!requestedAccount || requestedAccount === parentSession.accountId) &&
      parentSession.adapterId !== "muse"
    ) {
      const resolvedAccount = requestedAccount ?? parentSession.accountId ?? null;
      const supportsParentThinking =
        parentSession.adapterId === "agy-acp" ||
        parentSession.adapterId === "codex-openai" ||
        parentSession.adapterId === "claude-code" ||
        parentSession.adapterId === "codex";
      let inheritedThinking: string | null = null;
      if (supportsParentThinking) {
        const compatEffort = resolveCompatModelEffort({
          adapterId: parentSession.adapterId,
          modelId: parentSession.model,
          accountId: resolvedAccount,
          claudeCodeService: this.claudeCodeService,
          openAiCompatService: this.openAiCompatService,
        });
        if (compatEffort) {
          if (requestedThinking) {
            if (!compatEffort.spec.supported) {
              throw new Error(
                `Model "${parentSession.model}" does not support reasoning effort (thinkingLevel).`,
              );
            }
            const matched = compatEffort.spec.levels.find(
              (lvl) => lvl.toLowerCase() === requestedThinking.toLowerCase(),
            );
            if (!matched) {
              throw new Error(
                `Invalid thinkingLevel "${requestedThinking}" for model "${parentSession.model}". Valid thinkingLevels: [${compatEffort.spec.levels.join(", ")}]`,
              );
            }
            inheritedThinking = matched;
          } else {
            inheritedThinking =
              coerceThinkingLevelForSpec(parentSession.thinkingLevel, compatEffort.spec, {
                modelId: parentSession.model,
                engine: compatEffort.engine,
                providerId: compatEffort.providerId,
              }) ?? null;
          }
        } else {
          inheritedThinking = requestedThinking ?? parentSession.thinkingLevel ?? null;
        }
      }
      return {
        adapterId: parentSession.adapterId,
        model: parentSession.model,
        thinkingLevel: inheritedThinking,
        accountId: resolvedAccount,
      };
    }

    if (
      !requestedAdapter &&
      !requestedModel &&
      (!requestedAccount || requestedAccount === parentSession.accountId) &&
      parentSession.adapterId === "muse"
    ) {
      const execCatalogs = await this.listValidModels({
        refresh: false,
        parentSessionId: parentSession.id,
        excludeMuse: true,
      });
      const available = execCatalogs.filter((c) => c.available && c.models.length > 0);
      if (available.length === 0) {
        throw new Error(
          "No execution provider is configured for Muse Planner to spawn a subagent. Configure codex, codex-openai, claude-code, or agy-acp first.",
        );
      }
      const preferred = normalizeProviderAlias(this.config.defaultAdapter);
      const pinnedAvailable = available.filter((c) => Boolean(c.pinnedModel));
      const picked =
        (preferred && preferred !== "muse"
          ? pinnedAvailable.find((c) => c.adapterId === preferred)
          : undefined) ??
        pinnedAvailable[0] ??
        (preferred && preferred !== "muse"
          ? available.find((c) => c.adapterId === preferred)
          : undefined) ??
        available[0]!;
      const pickedPin = picked.pinnedModel ?? null;
      const pickedAccount = (() => {
        const authAccounts = (picked.accounts ?? []).filter((a) => a.authenticated);
        if (authAccounts.length === 0) return undefined;
        if (pickedPin?.accountId) {
          const exact = authAccounts.find((a) => a.id === pickedPin.accountId);
          if (exact) return exact;
        }
        if (pickedPin) {
          const withPin = authAccounts.filter((a) =>
            (a.models ?? picked.models).some((m) => m.id === pickedPin.model),
          );
          if (withPin.length > 0) {
            return withPin.find((a) => a.isDefault) ?? withPin[0];
          }
        }
        return authAccounts.find((a) => a.isDefault) ?? authAccounts[0];
      })();
      const acctModels = pickedAccount?.models ?? picked.models;
      const defModelId =
        pickedAccount?.defaultModel ??
        (picked.adapterId === preferred && this.config.defaultModel
          ? this.config.defaultModel
          : undefined) ??
        picked.defaultModel ??
        acctModels[0]?.id;
      const pickedModel =
        (pickedPin
          ? acctModels.find((m) => m.id === pickedPin.model) ??
            picked.models.find((m) => m.id === pickedPin.model)
          : undefined) ??
        acctModels.find((m) => m.id === defModelId) ??
        acctModels[0] ??
        (defModelId ? { id: defModelId, label: defModelId, thinkingLevels: [] } : undefined);
      if (!pickedModel) {
        throw new Error(`Provider "${picked.adapterId}" has no models available.`);
      }
      const matchedThinking =
        requestedThinking && pickedModel.thinkingLevels.length > 0
          ? pickedModel.thinkingLevels.find(
              (lvl) => lvl.toLowerCase() === requestedThinking.toLowerCase(),
            )
          : undefined;
      const pickedThinking =
        matchedThinking ??
        pickDefaultThinkingLevel(
          undefined,
          pickedModel.thinkingLevels,
          pickedModel.defaultThinkingLevel,
        ) ??
        null;
      return {
        adapterId: picked.adapterId,
        model: pickedModel.id,
        thinkingLevel: pickedThinking,
        accountId: pickedAccount?.id ?? null,
      };
    }

    const effectiveLookupProvider = requestedAdapter ?? (!requestedModel && requestedAccount ? normalizeProviderAlias(parentSession.adapterId) : undefined);
    let catalogs = await this.listValidModels({
      provider: effectiveLookupProvider,
      refresh: false,
      parentSessionId: parentSession.id,
    });
    if (requestedModel) {
      const needle = requestedModel.toLowerCase();
      const hasCachedHit = catalogs.some((c) =>
        c.models.some((m) => m.id.toLowerCase() === needle),
      );
      if (!hasCachedHit) {
        catalogs = await this.listValidModels({
          provider: effectiveLookupProvider,
          refresh: true,
          parentSessionId: parentSession.id,
        });
      }
    }

    const formatCatalogHint = (list: SubagentProviderCatalog[]) =>
      list
        .filter((c) => c.available && c.models.length > 0)
        .map((c) => `${c.adapterId}: [${c.models.map((m) => m.id).join(", ")}]`)
        .join(" | ") || "(no authenticated providers/models available)";

    let chosenProvider: SubagentProviderCatalog | undefined;
    let chosenModel: SubagentModelOption | undefined;
    let resolvedAccount: string | null = requestedAccount ?? null;

    const findMatchingProfileAccount = (
      targetAdapterId: "claude-code" | "codex",
      aliasProviderId?: string,
    ) => {
      const cat = catalogs.find((c) => c.adapterId === targetAdapterId);
      if (!cat) return undefined;
      const accounts = cat.accounts ?? [];
      if (accounts.length === 0) return undefined;
      const profileKindLabel =
        targetAdapterId === "claude-code" ? "Anthropic Compat" : "OpenAI Compat";

      if (requestedAccount) {
        const match = accounts.find((a) => a.id === requestedAccount);
        if (!match || !match.authenticated) {
          throw new Error(
            `${profileKindLabel} profile "${requestedAccount}" is not found or not configured.`,
          );
        }
        if (aliasProviderId && match.providerId !== aliasProviderId) {
          throw new Error(
            `${profileKindLabel} profile "${requestedAccount}" (${match.providerId}) conflicts with requested provider alias "${rawAlias}".`,
          );
        }
        return match;
      }

      const pool = aliasProviderId
        ? accounts.filter((a) => a.authenticated && a.providerId === aliasProviderId)
        : accounts.filter((a) => a.authenticated);

      if (aliasProviderId && pool.length === 0) {
        throw new Error(
          `No configured ${profileKindLabel} profile matches provider "${rawAlias}".`,
        );
      }
      if (requestedModel) {
        const needle = requestedModel.toLowerCase();
        const withModel = pool.filter((a) =>
          (a.models ?? cat.models).some((m) => m.id.toLowerCase() === needle),
        );
        if (withModel.length > 0) {
          return (
            (parentSession.adapterId === targetAdapterId && parentSession.accountId
              ? withModel.find((a) => a.id === parentSession.accountId)
              : undefined) ??
            withModel.find((a) => a.isDefault) ??
            withModel[0]
          );
        }
      }
      return (
        (parentSession.adapterId === targetAdapterId && parentSession.accountId
          ? pool.find((a) => a.id === parentSession.accountId)
          : undefined) ??
        pool.find((a) => a.isDefault) ??
        pool[0]
      );
    };

    if (!requestedModel && (requestedAdapter || requestedAccount)) {
      const targetAdapter = effectiveLookupProvider ?? normalizeProviderAlias(parentSession.adapterId);
      chosenProvider = catalogs.find((c) => c.adapterId === targetAdapter);
      if (!chosenProvider || !chosenProvider.available) {
        throw new Error(
          `Provider "${targetAdapter}" is not configured or authenticated. Available: ${formatCatalogHint(catalogs)}`,
        );
      }
      const providerPin = chosenProvider.pinnedModel ?? null;
      if (chosenProvider.adapterId === "claude-code" || chosenProvider.adapterId === "codex") {
        const aliasPid =
          chosenProvider.adapterId === "claude-code"
            ? claudeAliasProviderId
            : openAiAliasProviderId;
        const pinnedAcc =
          !requestedAccount && providerPin?.accountId
            ? (chosenProvider.accounts ?? []).find(
                (a) =>
                  a.authenticated &&
                  a.id === providerPin.accountId &&
                  (!aliasPid || a.providerId === aliasPid),
              )
            : undefined;
        const acc = pinnedAcc ?? findMatchingProfileAccount(chosenProvider.adapterId, aliasPid);
        if (acc) {
          resolvedAccount = acc.id;
          const accModels = acc.models ?? chosenProvider.models;
          const accPinModel =
            providerPin && (!providerPin.accountId || providerPin.accountId === acc.id)
              ? accModels.find((m) => m.id === providerPin.model)
              : undefined;
          const defId = acc.defaultModel ?? accModels[0]?.id ?? chosenProvider.defaultModel;
          chosenModel =
            accPinModel ??
            accModels.find((m) => m.id === defId) ??
            accModels[0] ??
            (defId ? { id: defId, label: defId, thinkingLevels: [] } : undefined);
        }
      }
      if (!chosenModel) {
        const pinModel = providerPin
          ? chosenProvider.models.find((m) => m.id === providerPin.model)
          : undefined;
        if (
          pinModel &&
          !resolvedAccount &&
          providerPin?.accountId &&
          chosenProvider.accounts?.some((a) => a.authenticated && a.id === providerPin.accountId)
        ) {
          resolvedAccount = providerPin.accountId;
        }
        const defId = chosenProvider.defaultModel ?? chosenProvider.models[0]?.id;
        if (!pinModel && !defId) {
          throw new Error(`Provider "${chosenProvider.adapterId}" has no models available.`);
        }
        chosenModel =
          pinModel ??
          chosenProvider.models.find((m) => m.id === defId) ?? {
            id: defId!,
            label: defId!,
            thinkingLevels: [],
          };
      }
    } else if (requestedModel) {
      const needle = requestedModel.toLowerCase();
      const matches: Array<{
        provider: SubagentProviderCatalog;
        model: SubagentModelOption;
        accountId?: string;
      }> = [];
      for (const p of catalogs) {
        if (!p.available) continue;
        if (p.adapterId === "claude-code" || (p.adapterId === "codex" && p.accounts && p.accounts.length > 0)) {
          const hasRequestedAccount = Boolean(
            requestedAccount && p.accounts?.some((a) => a.id === requestedAccount),
          );
          if (requestedAccount && !hasRequestedAccount && requestedAdapter !== p.adapterId) {
            continue;
          }
          const aliasPid =
            p.adapterId === "claude-code" ? claudeAliasProviderId : openAiAliasProviderId;
          const acc = findMatchingProfileAccount(p.adapterId, aliasPid);
          if (acc) {
            const m = (acc.models ?? p.models).find((x) => x.id.toLowerCase() === needle);
            if (m) matches.push({ provider: p, model: m, accountId: acc.id });
          }
          continue;
        }
        if (p.adapterId === "agy-acp" && p.accounts && p.accounts.length > 0) {
          if (requestedAccount) {
            const explicitAcct = p.accounts.find((a) => a.id === requestedAccount && a.authenticated);
            if (explicitAcct) {
              const explicitModels =
                explicitAcct.models && explicitAcct.models.length > 0 ? explicitAcct.models : p.models;
              const m = explicitModels.find((x) => x.id.toLowerCase() === needle);
              if (m) matches.push({ provider: p, model: m, accountId: explicitAcct.id });
            }
            continue;
          }
          const matchedModel = p.models.find((x) => x.id.toLowerCase() === needle);
          if (matchedModel) {
            const picked = chooseBestAgyAccount(p.accounts, {
              requestedModel: matchedModel.id,
              parentAccountId:
                parentSession.adapterId === "agy-acp" ? parentSession.accountId : null,
            });
            const pickedModel =
              picked?.models?.find((x) => x.id.toLowerCase() === needle) ?? matchedModel;
            matches.push({
              provider: p,
              model: pickedModel,
              ...(picked ? { accountId: picked.id } : {}),
            });
          }
          continue;
        }
        const normalizedNeedle =
          p.adapterId === "muse" &&
          (needle === "muse" || needle === "muse-web" || needle === "muse_web")
            ? "muse web"
            : needle;
        const m = p.models.find((x) => x.id.toLowerCase() === normalizedNeedle);
        if (m) matches.push({ provider: p, model: m });
      }

      if (matches.length === 0) {
        throw new Error(
          `Invalid model "${requestedModel}"${requestedAdapter ? ` for provider ${requestedAdapter}` : ""}${requestedAccount ? ` (profile ${requestedAccount})` : ""}. Valid models: ${formatCatalogHint(catalogs)}`,
        );
      }
      if (matches.length === 1) {
        chosenProvider = matches[0]!.provider;
        chosenModel = matches[0]!.model;
        if (matches[0]!.accountId) resolvedAccount = matches[0]!.accountId;
      } else {
        const sameAsParent = matches.find((m) => m.provider.adapterId === parentSession.adapterId);
        if (!sameAsParent) {
          throw new Error(
            `Model "${requestedModel}" exists in multiple providers (${matches.map((m) => m.provider.adapterId).join(", ")}). Please specify adapterId.`,
          );
        }
        chosenProvider = sameAsParent.provider;
        chosenModel = sameAsParent.model;
        if (sameAsParent.accountId) resolvedAccount = sameAsParent.accountId;
      }
    }

    if (!chosenProvider || !chosenModel) {
      throw new Error("Could not resolve target provider and model.");
    }

    if (chosenProvider.adapterId === "muse" && this.museService) {
      resolvedAccount = this.museService.resolveAccountIdStrict(resolvedAccount ?? undefined);
    } else if (!resolvedAccount) {
      if (chosenProvider.adapterId === "agy-acp" && chosenProvider.accounts?.length) {
        resolvedAccount =
          chooseBestAgyAccount(chosenProvider.accounts, {
            requestedModel: chosenModel.id,
            parentAccountId:
              parentSession.adapterId === "agy-acp" ? parentSession.accountId : null,
          })?.id ?? null;
      } else if (chosenProvider.adapterId === parentSession.adapterId && parentSession.accountId) {
        resolvedAccount = parentSession.accountId;
      } else {
        resolvedAccount =
          chosenProvider.accounts?.find((a) => a.isDefault && a.authenticated)?.id ??
          chosenProvider.accounts?.find((a) => a.authenticated)?.id ??
          null;
      }
    }

    const supportsThinking =
      chosenProvider.adapterId === "agy-acp" ||
      chosenProvider.adapterId === "codex-openai" ||
      chosenProvider.adapterId === "claude-code" ||
      chosenProvider.adapterId === "codex";
    const strictProfileReasoning =
      chosenProvider.adapterId === "claude-code" ||
      (chosenProvider.adapterId === "codex" && Boolean(this.openAiCompatService));
    let resolvedThinking: string | null = null;
    if (supportsThinking && requestedThinking) {
      if (chosenModel.thinkingLevels.length > 0) {
        const matchedEffort = chosenModel.thinkingLevels.find(
          (lvl) => lvl.toLowerCase() === requestedThinking.toLowerCase(),
        );
        if (!matchedEffort) {
          throw new Error(
            `Invalid thinkingLevel "${requestedThinking}" for model "${chosenModel.id}". Valid thinkingLevels: [${chosenModel.thinkingLevels.join(", ")}]`,
          );
        }
        resolvedThinking = matchedEffort;
      } else if (strictProfileReasoning) {
        throw new Error(
          `Model "${chosenModel.id}" does not support reasoning effort (thinkingLevel).`,
        );
      } else {
        resolvedThinking = requestedThinking;
      }
    } else if (
      supportsThinking &&
      (!strictProfileReasoning || chosenModel.thinkingLevels.length > 0) &&
      chosenProvider.adapterId === parentSession.adapterId &&
      chosenModel.id === parentSession.model &&
      resolvedAccount === (parentSession.accountId ?? resolvedAccount)
    ) {
      const rawInherited = parentSession.thinkingLevel ?? null;
      if (rawInherited && chosenModel.thinkingLevels.length > 0) {
        const matched = chosenModel.thinkingLevels.find(
          (lvl) => lvl.toLowerCase() === rawInherited.toLowerCase(),
        );
        if (matched) {
          resolvedThinking = matched;
        } else if (
          chosenProvider.adapterId === "claude-code" ||
          chosenProvider.adapterId === "codex"
        ) {
          const compatEffort = resolveCompatModelEffort({
            adapterId: chosenProvider.adapterId,
            modelId: chosenModel.id,
            accountId: resolvedAccount,
            claudeCodeService: this.claudeCodeService,
            openAiCompatService: this.openAiCompatService,
          });
          resolvedThinking = compatEffort
            ? (coerceThinkingLevelForSpec(rawInherited, compatEffort.spec, {
                modelId: chosenModel.id,
                engine: compatEffort.engine,
                providerId: compatEffort.providerId,
              }) ?? null)
            : null;
        } else {
          resolvedThinking = null;
        }
      } else {
        resolvedThinking = rawInherited;
      }
    }

    if (
      resolvedThinking == null &&
      supportsThinking &&
      (!strictProfileReasoning || chosenModel.thinkingLevels.length > 0)
    ) {
      const allowsGlobalDefaultMap =
        chosenProvider.adapterId === "agy-acp" ||
        chosenProvider.adapterId === "codex-openai" ||
        (chosenProvider.adapterId === "claude-code" && !this.claudeCodeService) ||
        (chosenProvider.adapterId === "codex" && !this.openAiCompatService);
      const configured = allowsGlobalDefaultMap
        ? lookupProviderDefaultThinking(
            this.config.defaultThinkingByProvider,
            chosenProvider.adapterId,
            chosenModel.id,
          )
        : undefined;
      const resolvedDefault = pickDefaultThinkingLevel(
        configured,
        chosenModel.thinkingLevels,
        chosenModel.defaultThinkingLevel,
      );
      if (resolvedDefault) {
        resolvedThinking = resolvedDefault;
      } else if (!strictProfileReasoning && chosenModel.thinkingLevels.length === 0) {
        const trimmed = configured?.trim().toLowerCase();
        if (trimmed) resolvedThinking = trimmed;
      }
    }

    return {
      adapterId: chosenProvider.adapterId,
      model: chosenModel.id,
      thinkingLevel: resolvedThinking,
      accountId: resolvedAccount,
    };
  }

  async spawnSubagent(
    ctx: {
      sessionId: string;
      turnId: string;
      permissionMode: PermissionMode;
      allowElevatedFromMusePlanner?: boolean;
    },
    args: {
      role: string;
      prompt: string;
      title?: string;
      adapterId?: string;
      model?: string;
      thinkingLevel?: string;
      accountId?: string;
      permissionMode?: PermissionMode;
    },
  ): Promise<{
    subagentId: string;
    status: SubagentStatus;
    role: string;
    title: string;
    adapterId: AdapterId;
    model: string;
    thinkingLevel: string | null;
    accountId: string | null;
    permissionMode: PermissionMode;
  }> {
    const parent = this.repo.getSession(ctx.sessionId);
    if (!parent) {
      throw new Error(`Parent session not found: ${ctx.sessionId}`);
    }
    if (this.sessionHost.isSessionDeleting?.(parent.id)) {
      throw new Error(`Parent session ${parent.id} is being deleted.`);
    }
    const depth = this.repo.getSessionSubagentDepth(parent.id);
    if (parent.sessionType === "sub" || depth >= MAX_SUBAGENT_DEPTH) {
      throw new Error(
        `Subagents cannot spawn nested subagents (max depth=${MAX_SUBAGENT_DEPTH}). Use message_parent to ask the parent agent instead.`,
      );
    }

    const existingSubs = this.repo.listSubagents(parent.id);
    const activeCount = existingSubs.filter(
      (s) => !s.subagentClosed && (this.sessionHost.isSessionActive(s.id) || s.activeTurnStatus),
    ).length;
    const inFlight = this.inFlightSpawnsByParent.get(parent.id) ?? 0;
    if (activeCount + inFlight >= MAX_ACTIVE_SUBAGENTS_PER_PARENT) {
      throw new Error(
        `Active subagent limit (${MAX_ACTIVE_SUBAGENTS_PER_PARENT}) reached for this conversation. Wait for or stop/close an existing subagent first.`,
      );
    }

    this.inFlightSpawnsByParent.set(parent.id, inFlight + 1);
    try {
      const resolvedSpec = await this.resolveModelSpec(parent, {
        adapterId: args.adapterId,
        model: args.model,
        thinkingLevel: args.thinkingLevel,
        accountId: args.accountId,
      });

      if (this.sessionHost.isSessionDeleting?.(parent.id)) {
        throw new Error(`Parent session ${parent.id} is being deleted.`);
      }
      const latestActiveCount = this.repo
        .listSubagents(parent.id)
        .filter(
          (s) => !s.subagentClosed && (this.sessionHost.isSessionActive(s.id) || s.activeTurnStatus),
        ).length;
      if (latestActiveCount >= MAX_ACTIVE_SUBAGENTS_PER_PARENT) {
        throw new Error(
          `Active subagent limit (${MAX_ACTIVE_SUBAGENTS_PER_PARENT}) reached for this conversation. Wait for or stop/close an existing subagent first.`,
        );
      }

      const role = args.role.trim().slice(0, 60) || "subagent";
      const promptPreview = args.prompt.replace(/\s+/g, " ").trim().slice(0, 60);
      const title = (args.title?.trim() || `${role}: ${promptPreview}`).slice(0, 120);

      const callerSnapshot = this.sessionHost.getActiveTurnSnapshot?.(parent.id);
      const callerAdapterId = callerSnapshot?.adapterId ?? parent.adapterId;
      const isMuseCaller = callerAdapterId === "muse";
      const parentCap =
        PERMISSION_RANK[ctx.permissionMode] < PERMISSION_RANK[parent.permissionMode]
          ? ctx.permissionMode
          : parent.permissionMode;
      const ceilingPermissionMode = isMuseCaller
        ? capPermissionMode("acceptEdits", parentCap)
        : parentCap;
      if (
        isMuseCaller &&
        ceilingPermissionMode === "plan" &&
        args.permissionMode &&
        args.permissionMode !== "plan"
      ) {
        throw new Error(
          "Muse plan mode (read-only) cannot spawn subagents with write permissions. Switch session to Sandbox/Accept Edits or spawn a read-only (plan) subagent.",
        );
      }
      const requestedPermissionMode = capPermissionMode(ceilingPermissionMode, args.permissionMode);

      if (callerAdapterId === "muse" && resolvedSpec.adapterId === "muse") {
        throw new Error(
          "Muse Planner không thể spawn subagent Muse khác (tránh deadlock). Hãy chọn codex, codex-openai, claude-code hoặc agy-acp.",
        );
      }

      if (resolvedSpec.adapterId === "muse") {
        const project = parent.projectId ? this.repo.getProject(parent.projectId) : null;
        if (!project || project.nodeId !== parent.nodeId || !project.path.trim()) {
          throw new Error("Muse subagent chỉ hỗ trợ trong phiên thuộc Project có thư mục riêng.");
        }
        if (!this.museService?.isConfigured(resolvedSpec.accountId ?? undefined)) {
          throw new Error(
            resolvedSpec.accountId
              ? `Muse account "${resolvedSpec.accountId}" chưa được cấu hình cookie. Cấu hình trong Settings → Providers → Muse trước.`
              : "Muse chưa được cấu hình cookie. Cấu hình trong Settings → Providers → Muse trước.",
          );
        }
      }
      const permissionMode: PermissionMode =
        resolvedSpec.adapterId === "muse" ? "plan" : requestedPermissionMode;

      const subId = crypto.randomUUID();
      const workDir = ensureScratchDir(subId);

      this.repo.createSession({
        id: subId,
        kind: parent.kind,
        projectId: parent.projectId,
        workDir,
        isScratch: true,
        nodeId: parent.nodeId ?? null,
        title,
        adapterId: resolvedSpec.adapterId,
        accountId: resolvedSpec.accountId,
        model: resolvedSpec.model,
        thinkingLevel: resolvedSpec.thinkingLevel,
        permissionMode,
        sessionType: "sub",
        parentSessionId: parent.id,
        parentTurnId: ctx.turnId,
        subagentRole: role,
        subagentClosed: false,
      });

      const defaults = this.sessionHost.getRuntimeDefaultsSafe();
      if (
        resolvedSpec.adapterId === "claude-code" &&
        !this.claudeCodeService?.isConfigured(resolvedSpec.accountId ?? undefined)
      ) {
        this.repo.deleteSession(subId);
        throw new Error(
          "Anthropic Compat is not configured (missing Base URL or Auth Token). Configure it in Settings → Providers first.",
        );
      }
      if (resolvedSpec.adapterId === "codex" && this.openAiCompatService) {
        if (!this.openAiCompatService.isConfigured(resolvedSpec.accountId ?? undefined)) {
          this.repo.deleteSession(subId);
          throw new Error(
            "OpenAI Compat is not configured (missing Base URL or API Key). Configure it in Settings → Providers first.",
          );
        }
      } else if (
        resolvedSpec.adapterId !== "agy-acp" &&
        resolvedSpec.adapterId !== "codex-openai" &&
        resolvedSpec.adapterId !== "claude-code" &&
        resolvedSpec.adapterId !== "muse" &&
        !defaults?.apiKey
      ) {
        this.repo.deleteSession(subId);
        throw new Error(
          "Missing Alibaba Token Plan API Key for Codex Token Plan subagent. Configure it in Settings or choose another provider.",
        );
      }

      this.bus?.info(
        "agent",
        "subagent.spawn",
        `Spawned subagent ${subId} (role=${role}, ${resolvedSpec.adapterId}/${resolvedSpec.model})`,
        {
          sessionId: parent.id,
          turnId: ctx.turnId,
          data: { subagentId: subId, role, ...resolvedSpec, permissionMode },
        },
      );

      const parentTurn = isMuseCaller ? this.repo.getTurnById(parent.id, ctx.turnId) : null;
      const recentUserTurns = isMuseCaller
        ? this.repo.getRecentUserTurns(parent.id, { limit: 5, upToSeq: parentTurn?.seq })
        : [];
      const effectivePrompt = isMuseCaller
        ? wrapMuseDelegatedPrompt({
            trustedUserTurns: recentUserTurns.map((t) => ({ seq: t.seq, prompt: t.prompt })),
            delegatedPrompt: args.prompt,
            kind: "spawn",
          })
        : args.prompt;

      void this.sessionHost
        .runTurn({
          sessionId: subId,
          prompt: effectivePrompt,
          trigger: "subagent",
          adapterId: resolvedSpec.adapterId,
          accountId: resolvedSpec.accountId,
          model: resolvedSpec.model,
          thinkingLevel: resolvedSpec.thinkingLevel,
          permissionMode,
          apiKey: defaults?.apiKey ?? "",
          globalSystemPrompt: defaults?.globalSystemPrompt,
        })
        .catch((err) => {
          this.bus?.error(
            "agent",
            "subagent.turn_error",
            `Subagent ${subId} launch failed: ${err instanceof Error ? err.message : String(err)}`,
            { sessionId: parent.id, data: { subagentId: subId } },
          );
        });

      this.broadcastSubagentUpdated(parent.id, subId);
      const createdSummary = this.buildSummaryForSessionId(subId);

      return {
        subagentId: subId,
        status: createdSummary?.status ?? "running",
        role,
        title,
        adapterId: resolvedSpec.adapterId,
        model: resolvedSpec.model,
        thinkingLevel: resolvedSpec.thinkingLevel,
        accountId: resolvedSpec.accountId,
        permissionMode,
      };
    } finally {
      const remaining = (this.inFlightSpawnsByParent.get(parent.id) ?? 1) - 1;
      if (remaining <= 0) {
        this.inFlightSpawnsByParent.delete(parent.id);
      } else {
        this.inFlightSpawnsByParent.set(parent.id, remaining);
      }
    }
  }

  private assertOwnedSubagent(parentSessionId: string, subagentId: string): SessionSummary {
    const sub = this.repo.getSession(subagentId.trim());
    if (!sub || sub.sessionType !== "sub" || sub.parentSessionId !== parentSessionId) {
      throw new Error(`Subagent "${subagentId}" not found under this parent session.`);
    }
    return sub;
  }

  async sendToSubagent(
    ctx: {
      sessionId: string;
      turnId?: string;
      permissionMode: PermissionMode;
      allowElevatedFromMusePlanner?: boolean;
    },
    args: {
      subagentId: string;
      message: string;
      mode?: "queue" | "graceful" | "force";
      trigger?: TurnTrigger;
    },
  ): Promise<{
    ok: boolean;
    subagentId: string;
    delivery: "started" | "queued" | "draining" | "aborting";
    waitingTools?: string[];
  }> {
    const sub = this.assertOwnedSubagent(ctx.sessionId, args.subagentId);
    if (sub.subagentClosed) {
      throw new Error(`Subagent ${sub.id} is closed and cannot accept new messages.`);
    }

    const trigger: TurnTrigger = args.trigger ?? "subagent";
    const defaults = this.sessionHost.getRuntimeDefaultsSafe();
    const isActive = this.sessionHost.isSessionActive(sub.id);
    if (!isActive && sub.turnCount > 0) {
      this.wakeupDispatcher.consumeSubagentNotifications(ctx.sessionId, sub.id, {
        upToTurnSeq: sub.turnCount,
        includeMessages: true,
      });
    } else if (isActive) {
      this.wakeupDispatcher.consumeSubagentNotifications(ctx.sessionId, sub.id, {
        ...(sub.turnCount > 1 ? { upToTurnSeq: sub.turnCount - 1 } : {}),
        includeMessages: true,
        pruneAllMessages: true,
      });
    }
    const parent = this.repo.getSession(ctx.sessionId);
    const callerSnapshot = this.sessionHost.getActiveTurnSnapshot?.(ctx.sessionId);
    const callerAdapterId = callerSnapshot?.adapterId ?? parent?.adapterId;
    const isMuseCaller = callerAdapterId === "muse" && parent?.sessionType !== "sub";
    const parentEffectiveCap = parent
      ? PERMISSION_RANK[ctx.permissionMode] < PERMISSION_RANK[parent.permissionMode]
        ? ctx.permissionMode
        : parent.permissionMode
      : ctx.permissionMode;
    const callerCap = isMuseCaller
      ? capPermissionMode("acceptEdits", parentEffectiveCap)
      : ctx.permissionMode;
    const effectivePermissionMode: PermissionMode =
      sub.adapterId === "muse"
        ? "plan"
        : PERMISSION_RANK[callerCap] < PERMISSION_RANK[sub.permissionMode]
          ? callerCap
          : sub.permissionMode;

    if (sub.adapterId === "muse") {
      const project = sub.projectId ? this.repo.getProject(sub.projectId) : null;
      if (!project || project.nodeId !== sub.nodeId || !project.path.trim()) {
        throw new Error("Muse subagent chỉ hỗ trợ trong phiên thuộc Project có thư mục riêng.");
      }
      if (!this.museService?.isConfigured(sub.accountId ?? undefined)) {
        throw new Error(
          sub.accountId
            ? `Muse account "${sub.accountId}" chưa được cấu hình cookie. Cấu hình trong Settings → Providers → Muse trước.`
            : "Muse chưa được cấu hình cookie. Cấu hình trong Settings → Providers → Muse trước.",
        );
      }
    }
    if (
      sub.adapterId === "claude-code" &&
      !this.claudeCodeService?.isConfigured(sub.accountId ?? undefined)
    ) {
      throw new Error(
        "Anthropic Compat is not configured (missing Base URL or Auth Token). Configure it in Settings → Providers first.",
      );
    }
    if (sub.adapterId === "codex" && this.openAiCompatService) {
      if (!this.openAiCompatService.isConfigured(sub.accountId ?? undefined)) {
        throw new Error(
          "OpenAI Compat is not configured (missing Base URL or API Key). Configure it in Settings → Providers first.",
        );
      }
    } else if (
      sub.adapterId !== "agy-acp" &&
      sub.adapterId !== "codex-openai" &&
      sub.adapterId !== "claude-code" &&
      sub.adapterId !== "muse" &&
      !defaults?.apiKey
    ) {
      throw new Error(
        "Missing Alibaba Token Plan API Key for Codex Token Plan subagent. Configure it in Settings first.",
      );
    }

    const parentTurn =
      isMuseCaller && ctx.turnId ? this.repo.getTurnById(ctx.sessionId, ctx.turnId) : null;
    const recentUserTurns = isMuseCaller
      ? this.repo.getRecentUserTurns(ctx.sessionId, { limit: 5, upToSeq: parentTurn?.seq })
      : [];
    const effectiveMessage = isMuseCaller
      ? wrapMuseDelegatedPrompt({
          trustedUserTurns: recentUserTurns.map((t) => ({ seq: t.seq, prompt: t.prompt })),
          delegatedPrompt: args.message,
          kind: "followup",
        })
      : args.message;

    if (!isActive) {
      void this.sessionHost
        .runTurn({
          sessionId: sub.id,
          prompt: effectiveMessage,
          trigger,
          adapterId: sub.adapterId,
          accountId: sub.accountId ?? null,
          model: sub.model,
          thinkingLevel: sub.thinkingLevel ?? null,
          permissionMode: effectivePermissionMode,
          apiKey: defaults?.apiKey ?? "",
          globalSystemPrompt: defaults?.globalSystemPrompt,
        })
        .catch((err) => {
          this.bus?.error(
            "agent",
            "subagent.send_turn_error",
            `Failed to start subagent ${sub.id} turn: ${err instanceof Error ? err.message : String(err)}`,
            { sessionId: ctx.sessionId, data: { subagentId: sub.id } },
          );
        });
      this.broadcastSubagentUpdated(ctx.sessionId, sub.id);
      return { ok: true, subagentId: sub.id, delivery: "started" };
    }

    const item = this.sessionHost.enqueueMessage({
      sessionId: sub.id,
      prompt: effectiveMessage,
      adapterId: sub.adapterId,
      accountId: sub.accountId ?? null,
      model: sub.model,
      thinkingLevel: sub.thinkingLevel ?? null,
      permissionMode: effectivePermissionMode,
      trigger,
    });

    const mode = args.mode ?? "queue";
    if (mode === "graceful" || mode === "force") {
      const res = await this.sessionHost.sendQueuedNow(sub.id, item.id, {
        force: mode === "force",
      });
      return {
        ok: true,
        subagentId: sub.id,
        delivery: res.state === "sent" ? "started" : res.state,
        waitingTools: res.waitingTools,
      };
    }

    return { ok: true, subagentId: sub.id, delivery: "queued" };
  }

  listSubagents(parentSessionId: string, opts?: { includeClosed?: boolean }): SubagentSummary[] {
    const list = this.repo.listSubagents(parentSessionId).map((row) => this.mapRowToSummary(row));
    if (opts?.includeClosed === false) {
      return list.filter((s) => !s.closed && s.status !== "closed");
    }
    return list;
  }

  readSubagent(
    ctx: { sessionId: string },
    args: {
      subagentId: string;
      turnSeq?: number;
      includeTools?: boolean;
      includePrompt?: boolean;
      maxChars?: number;
      offset?: number;
    },
  ) {
    const sub = this.assertOwnedSubagent(ctx.sessionId, args.subagentId);
    const detail = this.sessionHost.getSessionWithLiveState(sub.id);
    if (!detail) {
      throw new Error(`Subagent detail not found: ${sub.id}`);
    }
    const targetTurn =
      args.turnSeq !== undefined
        ? detail.turns.find((t) => t.seq === args.turnSeq)
        : detail.turns[detail.turns.length - 1];

    const summary = this.buildSummaryForSessionId(sub.id);
    if (!targetTurn) {
      return {
        subagent: summary,
        turnsCount: 0,
        turn: null,
      };
    }

    if (
      targetTurn.status === "completed" ||
      targetTurn.status === "aborted" ||
      targetTurn.status === "error"
    ) {
      this.wakeupDispatcher.consumeSubagentNotifications(ctx.sessionId, sub.id, {
        upToTurnSeq: targetTurn.seq,
        includeMessages: true,
      });
    }

    const maxChars = args.maxChars ?? 16_000;
    const offset = args.offset ?? 0;
    const redactedPrompt = redactString(targetTurn.prompt, this.redactContext);
    const promptPreview = clipText(targetTurn.prompt, 240, this.redactContext) ?? "";
    const redactedText = redactString(targetTurn.text, this.redactContext);
    const slice = redactedText.slice(offset, offset + maxChars);
    const truncated = offset + slice.length < redactedText.length;
    const includeTools = args.includeTools ?? true;
    const includePrompt = args.includePrompt === true;

    return {
      subagent: summary,
      turnsCount: detail.turns.length,
      turn: {
        seq: targetTurn.seq,
        turnId: targetTurn.id,
        status: targetTurn.status,
        adapterId: targetTurn.adapterId,
        model: targetTurn.model,
        thinkingLevel: targetTurn.thinkingLevel ?? null,
        startedAt: targetTurn.startedAt,
        durationMs: targetTurn.durationMs ?? null,
        text: slice,
        textTotalChars: redactedText.length,
        truncated,
        nextOffset: truncated ? offset + slice.length : null,
        error: targetTurn.error ? redactString(targetTurn.error, this.redactContext) : null,
        promptPreview,
        promptTotalChars: redactedPrompt.length,
        ...(includePrompt ? { prompt: redactedPrompt } : {}),
        ...(includeTools
          ? {
              toolCount: targetTurn.tools.length,
              tools: targetTurn.tools.slice(0, 40).map((tl) => {
                const rawIn = redactString(
                  typeof tl.input === "string" ? tl.input : JSON.stringify(tl.input ?? {}),
                  this.redactContext,
                );
                const rawOut = tl.output ? redactString(tl.output, this.redactContext) : "";
                return {
                  name: tl.name,
                  isError: Boolean(tl.isError),
                  input: rawIn.length > 400 ? `${rawIn.slice(0, 400)}…` : rawIn,
                  ...(rawOut ? { output: rawOut.length > 600 ? `${rawOut.slice(0, 600)}…` : rawOut } : {}),
                };
              }),
            }
          : {}),
      },
    };
  }

  async stopSubagent(
    ctx: { sessionId: string },
    subagentId: string,
  ): Promise<{ ok: boolean; subagent: SubagentSummary | null }> {
    const sub = this.assertOwnedSubagent(ctx.sessionId, subagentId);
    this.sessionHost.pauseQueue?.(sub.id);
    if (this.sessionHost.isSessionActive(sub.id)) {
      this.suppressedWakeups.add(sub.id);
      await this.sessionHost.abortAndWait(sub.id, 3000);
    }
    this.wakeupDispatcher.consumeSubagentNotifications(ctx.sessionId, sub.id, {
      pruneAllMessages: true,
    });
    this.broadcastSubagentUpdated(ctx.sessionId, sub.id);
    return { ok: true, subagent: this.buildSummaryForSessionId(sub.id) };
  }

  async closeSubagent(
    ctx: { sessionId: string },
    subagentId: string,
  ): Promise<{ ok: boolean; subagent: SubagentSummary | null }> {
    const sub = this.assertOwnedSubagent(ctx.sessionId, subagentId);
    this.sessionHost.pauseQueue?.(sub.id);
    this.sessionHost.clearQueue?.(sub.id);
    if (this.sessionHost.isSessionActive(sub.id)) {
      this.suppressedWakeups.add(sub.id);
      await this.sessionHost.abortAndWait(sub.id, 3000);
    }
    await this.taskManager?.killSessionTasks(sub.id);
    this.scheduleManager?.cancelSessionJobs(sub.id);
    this.wakeupDispatcher.consumeSubagentNotifications(ctx.sessionId, sub.id);
    this.wakeupDispatcher.clearSession(sub.id);
    await this.agyManager?.closeSession(sub.id).catch(() => {});
    this.agyManager?.forgetSession(sub.id);
    this.repo.updateSession(sub.id, { subagentClosed: true });
    this.broadcastSubagentUpdated(ctx.sessionId, sub.id);
    return { ok: true, subagent: this.buildSummaryForSessionId(sub.id) };
  }

  messageParent(
    ctx: { sessionId: string },
    message: string,
    kind: "info" | "blocked" = "info",
  ): {
    ok: boolean;
    parentSessionId: string;
    kind: "info" | "blocked";
    delivered: "wakeup_queued" | "buffered_for_next_update";
  } {
    const sub = this.repo.getSession(ctx.sessionId);
    if (!sub || sub.sessionType !== "sub" || !sub.parentSessionId) {
      throw new Error("message_parent can only be called from inside a subagent ('sub') session.");
    }
    const parent = this.repo.getSession(sub.parentSessionId);
    if (!parent) {
      throw new Error(`Parent session ${sub.parentSessionId} no longer exists.`);
    }
    const live = this.sessionHost.getSessionWithLiveState(sub.id, { turnLimit: 1 });
    const activeSeq = live?.turns[live.turns.length - 1]?.seq ?? sub.turnCount;
    this.wakeupDispatcher.enqueueSubagentMessage({
      parentSessionId: parent.id,
      subagentId: sub.id,
      role: sub.subagentRole || "subagent",
      title: redactString(sub.title, this.redactContext),
      message: redactString(message, this.redactContext),
      messageKind: kind,
      ...(activeSeq > 0 ? { turnSeq: activeSeq } : {}),
    });
    return {
      ok: true,
      parentSessionId: parent.id,
      kind,
      delivered: kind === "blocked" ? "wakeup_queued" : "buffered_for_next_update",
    };
  }

  async waitSubagents(
    ctx: { sessionId: string },
    args: { subagentIds?: string[]; timeoutSeconds?: number },
    signal?: AbortSignal,
  ): Promise<{
    status: "completed" | "timeout" | "aborted" | "would_deadlock";
    reason?: string;
    subagents: SubagentSummary[];
  }> {
    const parent = this.repo.getSession(ctx.sessionId);
    if (!parent) throw new Error(`Parent session not found: ${ctx.sessionId}`);

    const allRows = this.repo.listSubagents(parent.id);
    const targetIds =
      args.subagentIds && args.subagentIds.length > 0
        ? args.subagentIds.map((id) => this.assertOwnedSubagent(parent.id, id).id)
        : allRows
            .filter((r) => !r.subagentClosed && (this.sessionHost.isSessionActive(r.id) || r.activeTurnStatus))
            .map((r) => r.id);

    if (targetIds.length === 0) {
      return { status: "completed", subagents: this.listSubagents(parent.id) };
    }

    const snapshots = targetIds
      .map((id) => this.buildSummaryForSessionId(id))
      .filter((s): s is SubagentSummary => Boolean(s));

    // Deadlock guard: if any target subagent is queued waiting for a concurrency slot,
    // or shares a max=1 concurrency pool with the caller, blocking this turn would deadlock.
    const parentSnapshot = this.sessionHost.getActiveTurnSnapshot?.(parent.id);
    const parentAdapterId = parentSnapshot?.adapterId ?? parent.adapterId;
    const parentAccountId =
      parentSnapshot?.accountId ?? parent.accountId ?? this.museService?.getDefaultAccountId() ?? "default";
    const parentBucket =
      parentAdapterId === "muse"
        ? `muse:${parentAccountId}`
        : resolveConcurrencyProviderBucket(parentAdapterId);
    for (const sub of snapshots) {
      if (sub.status !== "queued" && sub.status !== "running") continue;
      const subMuseAccountId =
        sub.adapterId === "muse"
          ? (sub.accountId ?? this.museService?.getDefaultAccountId() ?? "default")
          : undefined;
      const subBucket =
        sub.adapterId === "muse"
          ? `muse:${subMuseAccountId}`
          : resolveConcurrencyProviderBucket(sub.adapterId);
      const stats =
        sub.adapterId === "muse"
          ? (this.museService?.slotStats(subMuseAccountId) ?? { active: 0, queued: 0, max: 1 })
          : this.registry.concurrency.statsFor(sub.adapterId);
      const isQueuedBlocked = sub.status === "queued" && subBucket === parentBucket;
      const isSingleSlotSamePool =
        subBucket === parentBucket && stats.max <= 1;
      if (isQueuedBlocked || isSingleSlotSamePool) {
        return {
          status: "would_deadlock",
          reason: `Cannot wait synchronously because subagent ${sub.id} (${sub.adapterId}, status=${sub.status}) shares provider concurrency bucket "${subBucket}" (active=${stats.active}, max=${stats.max}) with the calling parent turn. End your turn now — the Hub will automatically wake you when the subagent completes.`,
          subagents: snapshots,
        };
      }
    }

    const isPending = (id: string): boolean => {
      const s = this.buildSummaryForSessionId(id);
      return Boolean(s && (s.status === "running" || s.status === "queued"));
    };

    if (!targetIds.some(isPending)) {
      return {
        status: "completed",
        subagents: targetIds
          .map((id) => this.buildSummaryForSessionId(id))
          .filter((s): s is SubagentSummary => Boolean(s)),
      };
    }

    const timeoutMs = Math.min(Math.max((args.timeoutSeconds ?? 30) * 1000, 1000), 120_000);

    const outcome = await new Promise<"completed" | "timeout" | "aborted">((resolve) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        for (const id of targetIds) {
          const set = this.turnFinishWaiters.get(id);
          if (set) {
            set.delete(checkDone);
            if (set.size === 0) this.turnFinishWaiters.delete(id);
          }
        }
      };
      const finish = (res: "completed" | "timeout" | "aborted") => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };
      const checkDone = () => {
        if (!targetIds.some(isPending)) {
          finish("completed");
        }
      };
      const onAbort = () => finish("aborted");

      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });

      for (const id of targetIds) {
        const set = this.turnFinishWaiters.get(id) ?? new Set<() => void>();
        set.add(checkDone);
        this.turnFinishWaiters.set(id, set);
      }
      checkDone();
    });

    return {
      status: outcome,
      subagents: targetIds
        .map((id) => this.buildSummaryForSessionId(id))
        .filter((s): s is SubagentSummary => Boolean(s)),
    };
  }

  onSubagentTurnFinished(
    subSession: SessionSummary,
    result: {
      seq: number;
      adapterId: AdapterId;
      model: string;
      status: TurnStatus;
      text: string;
      error?: string;
      durationMs: number;
    },
  ): void {
    if (subSession.sessionType !== "sub" || !subSession.parentSessionId) return;

    const waiters = this.turnFinishWaiters.get(subSession.id);
    if (waiters) {
      for (const fn of [...waiters]) {
        try {
          fn();
        } catch {
          // ignore waiter error
        }
      }
    }

    this.broadcastSubagentUpdated(subSession.parentSessionId, subSession.id);

    if (this.suppressedWakeups.delete(subSession.id)) {
      return;
    }

    const freshSub = this.repo.getSession(subSession.id);
    if (freshSub?.subagentClosed) {
      return;
    }

    const notifyStatus: "completed" | "aborted" | "error" =
      result.status === "completed"
        ? "completed"
        : result.status === "aborted"
          ? "aborted"
          : "error";

    this.wakeupDispatcher.enqueueSubagentFinished({
      parentSessionId: subSession.parentSessionId,
      subagentId: subSession.id,
      role: subSession.subagentRole || "subagent",
      title: redactString(subSession.title, this.redactContext),
      adapterId: result.adapterId,
      model: result.model,
      turnSeq: result.seq,
      status: notifyStatus,
      text: redactString(result.text, this.redactContext),
      error: result.error ? redactString(result.error, this.redactContext) : undefined,
      durationMs: result.durationMs,
    });
  }

  async abortChildrenOfParent(parentSessionId: string): Promise<void> {
    const children = this.repo.listSubagents(parentSessionId);
    for (const child of children) {
      this.suppressedWakeups.add(child.id);
    }
    await Promise.all(
      children.map(async (child) => {
        if (this.sessionHost.isSessionActive(child.id)) {
          await this.sessionHost.abortAndWait(child.id, 3000);
        }
        await this.agyManager?.closeSession(child.id).catch(() => {});
        this.agyManager?.forgetSession(child.id);
        this.wakeupDispatcher.clearSession(child.id);
      }),
    );
  }
}
