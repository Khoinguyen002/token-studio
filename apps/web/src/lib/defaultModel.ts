import {
  resolveEffortSpec,
  toEffectiveEffortSpecFromModel,
  toEffortOptions,
  DEFAULT_PROVIDER_ORDER,
  type AdapterId,
  type ProviderOrderId,
  type AgyNodeModelOption,
  type AgyNodeStatus,
  type ClaudeCodeModelOption,
  type ClaudeCodeProfileSummary,
  type ClaudeCodeStatus,
  type CodexOpenAiModelOption,
  type CodexOpenAiStatus,
  type OpenAiCompatModelOption,
  type OpenAiCompatProfileSummary,
  type OpenAiCompatStatus,
  type PermissionMode,
  type ResolvedProviderDefaultThinkingByProvider,
  type TokenPlanModel,
} from "@studio/protocol";

export type ComposerAdapterId = ProviderOrderId;
export type DisplayAdapterId = ComposerAdapterId;

const MUSE_MODEL = "Muse Web";

export interface DefaultModelSelection {
  adapterId: ComposerAdapterId;
  model: string;
  thinkingLevel: string | null;
}

export interface DefaultModelLayerLike {
  providerOrder?: ProviderOrderId[];
  pinnedModelsByProvider?: Partial<Record<ProviderOrderId, {model: string} | null>>;
  defaultAdapter?: AdapterId | null;
  defaultModel?: string | null;
  defaultThinkingLevel?: string | null;
}

export interface ProviderThinkingOption {
  value: string;
  name: string;
  description?: string;
}

export interface UnifiedModelOption {
  adapterId: ComposerAdapterId;
  id: string;
  label: string;
  suffix?: string;
  thinkingLevels: ProviderThinkingOption[];
  defaultThinkingLevel?: string;
}

export interface ProviderModelsCatalog {
  muse: UnifiedModelOption[];
  codexOpenAi: UnifiedModelOption[];
  agy: UnifiedModelOption[];
  claudeCode: UnifiedModelOption[];
  tokenPlan: UnifiedModelOption[];
}

export function normalizeDefaultAdapter(id?: AdapterId | string | null): ComposerAdapterId {
  return DEFAULT_PROVIDER_ORDER.find((provider) => provider === id) ?? "codex";
}

export const normalizeDisplayAdapter = normalizeDefaultAdapter;

export function providerDisplayName(adapterId: DisplayAdapterId): string {
  if (adapterId === "muse") return "Muse";
  if (adapterId === "codex-openai") return "Codex";
  if (adapterId === "agy-acp") return "Antigravity";
  if (adapterId === "claude-code") return "Anthropic Compat";
  return "OpenAI Compat";
}

export function normalizePermissionModeForAdapter(
  adapterId: ComposerAdapterId,
  mode?: PermissionMode,
): PermissionMode {
  if (!mode || mode === "dontAsk") return "acceptEdits";
  if (adapterId === "muse") return mode === "plan" ? "plan" : "acceptEdits";
  if (adapterId !== "agy-acp" && (mode === "default" || mode === "auto")) {
    return "acceptEdits";
  }
  return mode;
}

export function applyEnabledModelOrder<T extends { id: string }>(
  allModels: T[],
  enabledIds?: string[] | null,
  order?: readonly string[],
): T[] {
  if (!enabledIds) {
    if (!order?.length) return allModels;
    const rank = new Map(order.map((id, idx) => [id, idx]));
    return [...allModels].sort((a, b) =>
      (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size));
  }
  const byId = new Map(allModels.map((m) => [m.id, m]));
  const ordered: T[] = [];
  const seen = new Set<string>();
  for (const id of enabledIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const match = byId.get(id);
    if (match) ordered.push(match);
  }
  return ordered;
}

export function resolveClaudeProfile(
  status?: ClaudeCodeStatus | null,
  profileId?: string | null,
): ClaudeCodeProfileSummary | null {
  if (!status) return null;
  const profiles = status.profiles ?? [];
  if (profiles.length === 0) return null;
  const targetId = profileId ?? status.defaultProfileId ?? status.profileId;
  return (
    profiles.find((p) => p.id === targetId) ??
    profiles.find((p) => p.isDefault) ??
    profiles[0] ??
    null
  );
}

export function resolveClaudeProfileModels(
  status?: ClaudeCodeStatus | null,
  profileId?: string | null,
): ClaudeCodeModelOption[] {
  if (!status) return [];
  const profile = resolveClaudeProfile(status, profileId);
  if (profile) return profile.models ?? [];
  return status.models ?? [];
}

export function resolveOpenAiCompatProfile(
  status?: OpenAiCompatStatus | null,
  profileId?: string | null,
): OpenAiCompatProfileSummary | null {
  if (!status) return null;
  const profiles = status.profiles ?? [];
  if (profiles.length === 0) return null;
  const targetId = profileId ?? status.defaultProfileId ?? status.profileId;
  return (
    profiles.find((p) => p.id === targetId) ??
    profiles.find((p) => p.isDefault) ??
    profiles[0] ??
    null
  );
}

export function resolveOpenAiCompatProfileModels(
  status?: OpenAiCompatStatus | null,
  profileId?: string | null,
): OpenAiCompatModelOption[] {
  if (!status) return [];
  const profile = resolveOpenAiCompatProfile(status, profileId);
  if (profile) return profile.models ?? [];
  return status.models ?? [];
}

export function collectOpenAiCompatModels(
  status?: OpenAiCompatStatus | null,
): OpenAiCompatModelOption[] {
  if (!status) return [];
  const byId = new Map<string, OpenAiCompatModelOption>();
  const profiles = status.profiles ?? [];
  const defaultProfile =
    profiles.find((p) => p.id === (status.defaultProfileId ?? status.profileId)) ??
    profiles.find((p) => p.isDefault) ??
    profiles[0];
  const lists = [
    defaultProfile?.models ?? [],
    status.models ?? [],
    ...profiles.map((p) => p.models ?? []),
  ];
  for (const list of lists) {
    for (const m of list) {
      if (!byId.has(m.id)) byId.set(m.id, m);
    }
  }
  return [...byId.values()];
}

export function collectClaudeCodeModels(
  status?: ClaudeCodeStatus | null,
): ClaudeCodeModelOption[] {
  if (!status) return [];
  const byId = new Map<string, ClaudeCodeModelOption>();
  const profiles = status.profiles ?? [];
  const defaultProfile =
    profiles.find((p) => p.id === (status.defaultProfileId ?? status.profileId)) ??
    profiles.find((p) => p.isDefault) ??
    profiles[0];
  const lists = [
    defaultProfile?.models ?? [],
    status.models ?? [],
    ...profiles.map((p) => p.models ?? []),
  ];
  for (const list of lists) {
    for (const m of list) {
      if (!byId.has(m.id)) byId.set(m.id, m);
    }
  }
  return [...byId.values()];
}

export function collectCodexOpenAiModels(
  status?: CodexOpenAiStatus | null,
): CodexOpenAiModelOption[] {
  if (!status) return [];
  const byId = new Map<string, CodexOpenAiModelOption>();
  const accounts = status.accounts ?? [];
  const defaultAcc =
    accounts.find((a) => a.id === (status.defaultAccountId ?? status.accountId)) ??
    accounts.find((a) => a.isDefault) ??
    accounts[0];
  const lists = [
    defaultAcc?.models ?? [],
    status.models ?? [],
    ...accounts.map((a) => a.models ?? []),
  ];
  for (const list of lists) {
    for (const m of list) {
      if (!byId.has(m.id)) byId.set(m.id, m);
    }
  }
  return [...byId.values()];
}

export function collectAgyModels(status?: AgyNodeStatus | null): AgyNodeModelOption[] {
  if (!status) return [];
  const byId = new Map<string, AgyNodeModelOption>();
  const accounts = status.accounts ?? [];
  const defaultAcc =
    accounts.find((a) => a.id === (status.defaultAccountId ?? status.accountId)) ??
    accounts.find((a) => a.isDefault) ??
    accounts[0];
  const fallbackLevels = defaultAcc?.thinkingLevels?.length
    ? defaultAcc.thinkingLevels
    : (status.thinkingLevels ?? []);
  const fallbackDefaultThinking =
    defaultAcc?.defaultThinkingLevel ?? status.defaultThinkingLevel;
  const lists = [
    defaultAcc?.models ?? [],
    status.models ?? [],
    ...accounts.map((a) => a.models ?? []),
  ];
  for (const list of lists) {
    for (const m of list) {
      if (!byId.has(m.id)) {
        byId.set(m.id, {
          ...m,
          thinkingLevels: Array.isArray(m.thinkingLevels) ? m.thinkingLevels : fallbackLevels,
          defaultThinkingLevel: m.defaultThinkingLevel ?? fallbackDefaultThinking,
        });
      }
    }
  }
  return [...byId.values()];
}

export function buildProviderModelsCatalog(params: {
  tokenPlanModels: TokenPlanModel[];
  codexOpenAiStatus?: CodexOpenAiStatus | null;
  agyStatus?: AgyNodeStatus | null;
  claudeCodeStatus?: ClaudeCodeStatus | null;
  openAiCompatStatus?: OpenAiCompatStatus | null;
  defaultThinkingByProvider?: ResolvedProviderDefaultThinkingByProvider | null;
}): ProviderModelsCatalog {
  const defaultThinkingMap = params.defaultThinkingByProvider;
  const pickConfiguredThinking = (
    adapterId: keyof ResolvedProviderDefaultThinkingByProvider,
    modelId: string,
    levels: readonly string[] | undefined,
    fallback?: string,
    allowOverride = true,
  ): string | undefined => {
    if (!allowOverride) return fallback;
    const override = defaultThinkingMap?.[adapterId]?.[modelId]?.trim().toLowerCase();
    if (!override || !levels) return fallback;
    const matched = levels.find((value) => value.toLowerCase() === override);
    return matched ?? fallback;
  };
  const codexOpenAi: UnifiedModelOption[] = collectCodexOpenAiModels(
    params.codexOpenAiStatus,
  ).map((m) => {
    const levels = m.thinkingLevels ?? [];
    return {
      adapterId: "codex-openai",
      id: m.id,
      label: m.label,
      thinkingLevels: levels,
      defaultThinkingLevel: pickConfiguredThinking(
        "codex-openai",
        m.id,
        levels.map((l) => l.value),
        m.defaultThinkingLevel,
      ),
    };
  });

  const agy: UnifiedModelOption[] = collectAgyModels(params.agyStatus).map((m) => {
    const levels = m.thinkingLevels ?? [];
    return {
      adapterId: "agy-acp",
      id: m.id,
      label: m.label,
      thinkingLevels: levels,
      defaultThinkingLevel: pickConfiguredThinking(
        "agy-acp",
        m.id,
        levels.map((l) => l.value),
        m.defaultThinkingLevel,
      ),
    };
  });

  const claudeProfiles = params.claudeCodeStatus?.profiles ?? [];
  const defaultClaudeProfile =
    claudeProfiles.find(
      (p) => p.id === (params.claudeCodeStatus?.defaultProfileId ?? params.claudeCodeStatus?.profileId),
    ) ??
    claudeProfiles.find((p) => p.isDefault) ??
    claudeProfiles[0];
  const claudeCode: UnifiedModelOption[] = collectClaudeCodeModels(
    params.claudeCodeStatus,
  ).map((m) => {
    const owner = defaultClaudeProfile?.models?.some((x) => x.id === m.id)
      ? defaultClaudeProfile
      : claudeProfiles.find((p) => p.models?.some((x) => x.id === m.id));
    const spec = toEffectiveEffortSpecFromModel(m, {
      engine: "claude-code",
      providerId: owner?.providerId ?? params.claudeCodeStatus?.providerId,
    });
    const defaultThinkingLevel = pickConfiguredThinking(
      "claude-code",
      m.id,
      spec.supported ? spec.levels : [],
      spec.supported ? spec.defaultLevel : undefined,
      claudeProfiles.length === 0,
    );
    return {
      adapterId: "claude-code",
      id: m.id,
      label: m.label,
      thinkingLevels: spec.supported ? toEffortOptions(spec.levels) : [],
      ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
    };
  });

  const compatProfiles = params.openAiCompatStatus?.profiles ?? [];
  const defaultCompatProfile =
    compatProfiles.find(
      (p) => p.id === (params.openAiCompatStatus?.defaultProfileId ?? params.openAiCompatStatus?.profileId),
    ) ??
    compatProfiles.find((p) => p.isDefault) ??
    compatProfiles[0];
  const compatModels = collectOpenAiCompatModels(params.openAiCompatStatus);
  const tokenPlan: UnifiedModelOption[] =
    compatModels.length > 0
      ? compatModels.map((m) => {
          const owner = defaultCompatProfile?.models?.some((x) => x.id === m.id)
            ? defaultCompatProfile
            : compatProfiles.find((p) => p.models?.some((x) => x.id === m.id));
          const spec = toEffectiveEffortSpecFromModel(m, {
            engine: "codex",
            providerId: owner?.providerId ?? params.openAiCompatStatus?.providerId,
          });
          const defaultThinkingLevel = pickConfiguredThinking(
            "codex",
            m.id,
            spec.supported ? spec.levels : [],
            spec.supported ? spec.defaultLevel : undefined,
            compatProfiles.length === 0,
          );
          return {
            adapterId: "codex",
            id: m.id,
            label: m.label,
            suffix: m.tier,
            thinkingLevels: spec.supported ? toEffortOptions(spec.levels) : [],
            ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
          };
        })
      : params.tokenPlanModels.map((m) => {
          const spec = resolveEffortSpec({
            modelId: m.id,
            engine: "codex",
            providerId: "alibaba",
          });
          const defaultThinkingLevel = pickConfiguredThinking(
            "codex",
            m.id,
            spec.supported ? spec.levels : [],
            spec.supported ? spec.defaultLevel : undefined,
          );
          return {
            adapterId: "codex",
            id: m.id,
            label: m.label,
            suffix: m.tier,
            thinkingLevels: spec.supported ? toEffortOptions(spec.levels) : [],
            ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
          };
        });

  return {
    muse: [{ adapterId: "muse", id: MUSE_MODEL, label: MUSE_MODEL, thinkingLevels: [] }],
    codexOpenAi, agy, claudeCode, tokenPlan,
  };
}

export function findUnifiedModel(
  catalog: ProviderModelsCatalog,
  adapterId: ComposerAdapterId,
  modelId: string,
): UnifiedModelOption | undefined {
  const models: Record<ComposerAdapterId, UnifiedModelOption[]> = {
    muse: catalog.muse,
    "codex-openai": catalog.codexOpenAi,
    "agy-acp": catalog.agy,
    "claude-code": catalog.claudeCode,
    codex: catalog.tokenPlan,
  };
  return models[adapterId].find((m) => m.id === modelId);
}

export function resolveThinkingForUnifiedModel(
  modelMeta: UnifiedModelOption | undefined,
  preferred?: string | null,
): string | null {
  if (!modelMeta) {
    return preferred?.trim() || null;
  }
  const levels = modelMeta.thinkingLevels;
  if (!levels || levels.length === 0) return null;
  if (preferred && levels.some((l) => l.value === preferred)) {
    return preferred;
  }
  if (
    modelMeta.defaultThinkingLevel &&
    levels.some((l) => l.value === modelMeta.defaultThinkingLevel)
  ) {
    return modelMeta.defaultThinkingLevel;
  }
  const fallbackValue =
    modelMeta.adapterId === "agy-acp"
      ? levels.find((l) => l.value === "high")?.value
      : levels.find((l) => l.value === "medium")?.value;
  return fallbackValue ?? levels[0]?.value ?? null;
}

export function resolveEffectiveDefaultSelection(params: {
  global?: DefaultModelLayerLike | null;
  nodeOverride?: DefaultModelLayerLike | null;
  project?: DefaultModelLayerLike | null;
  fallbackModel?: string;
  catalog?: ProviderModelsCatalog;
}): DefaultModelSelection & { source: "project" | "node" | "global" } {
  let source: "project" | "node" | "global" = "global";
  let rawAdapter: AdapterId | null | undefined;
  let rawModel: string | null | undefined;
  let rawThinking: string | null | undefined;

  if (params.project?.defaultModel) {
    source = "project";
    rawAdapter = params.project.defaultAdapter;
    rawModel = params.project.defaultModel;
    rawThinking = params.project.defaultThinkingLevel;
  } else if (params.nodeOverride?.defaultModel) {
    source = "node";
    rawAdapter = params.nodeOverride.defaultAdapter;
    rawModel = params.nodeOverride.defaultModel;
    rawThinking = params.nodeOverride.defaultThinkingLevel;
  } else {
    source = "global";
    const head = params.global?.providerOrder?.[0];
    rawAdapter = head ?? params.global?.defaultAdapter;
    rawModel = (head && params.global?.pinnedModelsByProvider?.[head]?.model) || params.global?.defaultModel;
    rawThinking = params.global?.defaultThinkingLevel;
  }

  const adapterId = normalizeDefaultAdapter(rawAdapter);
  if (adapterId === "muse") {
    return { adapterId, model: MUSE_MODEL, thinkingLevel: null, source };
  }
  const model = rawModel?.trim() || params.fallbackModel || (adapterId === "codex" ? "glm-5.3" : "");
  const meta = params.catalog ? findUnifiedModel(params.catalog, adapterId, model) : undefined;
  const thinkingLevel = resolveThinkingForUnifiedModel(meta, rawThinking);

  return { adapterId, model, thinkingLevel, source };
}

export function formatDefaultModelSummary(
  selection: DefaultModelSelection,
  catalog: ProviderModelsCatalog,
): {
  providerLabel: string;
  modelLabel: string;
  thinkingLabel: string | null;
  fullText: string;
} {
  const providerLabel = providerDisplayName(selection.adapterId);
  const meta = findUnifiedModel(catalog, selection.adapterId, selection.model);
  const modelLabel = meta?.label ?? selection.model;
  let thinkingLabel: string | null = null;
  const effThinking = meta
    ? resolveThinkingForUnifiedModel(meta, selection.thinkingLevel)
    : selection.thinkingLevel;
  if (effThinking) {
    thinkingLabel =
      meta?.thinkingLevels.find((l) => l.value === effThinking)?.name ?? effThinking;
  }
  const parts = [providerLabel, modelLabel, ...(thinkingLabel ? [thinkingLabel] : [])];
  return {
    providerLabel,
    modelLabel,
    thinkingLabel,
    fullText: parts.join(" · "),
  };
}
