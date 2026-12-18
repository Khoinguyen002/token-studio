export type ReasoningEffortLevel =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export type EffortEngine = "claude-code" | "codex";

export type EffortOverride = "enabled" | "disabled";

export interface EffortOption {
  value: ReasoningEffortLevel;
  name: string;
  description?: string;
}

export type EffectiveEffortSpec =
  | {
      supported: false;
      levels: readonly [];
      defaultLevel?: never;
    }
  | {
      supported: true;
      levels: readonly ReasoningEffortLevel[];
      defaultLevel: ReasoningEffortLevel;
    };

export interface EffortResolutionContext {
  modelId: string;
  engine: EffortEngine;
  providerId?: string;
  gatewaySupportsEffort?: boolean;
  explicitLevels?: readonly string[];
  preferredDefault?: string;
  effortOverride?: EffortOverride;
}

export interface EffortNormalizationContext {
  modelId?: string;
  engine?: EffortEngine;
  providerId?: string;
}

export const EFFORT_LEVEL_ORDER: readonly ReasoningEffortLevel[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const EFFORT_RANK: Record<ReasoningEffortLevel, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  max: 6,
};

export const EFFORT_LEVEL_META: Record<
  ReasoningEffortLevel,
  { name: string; description: string }
> = {
  none: { name: "None", description: "Disable extended reasoning" },
  minimal: { name: "Minimal", description: "Minimal reasoning overhead" },
  low: { name: "Low", description: "Fast responses with lighter reasoning" },
  medium: { name: "Medium", description: "Balanced speed and reasoning depth" },
  high: { name: "High", description: "Deep reasoning for complex coding & architecture" },
  xhigh: { name: "Extra High", description: "Extended reasoning depth" },
  max: { name: "Max", description: "Maximum reasoning effort budget" },
};

export const CLI_ALLOWED_EFFORTS: Record<EffortEngine, readonly ReasoningEffortLevel[]> = {
  "claude-code": ["low", "medium", "high", "xhigh", "max"],
  codex: ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
};

interface ProviderEffortPolicy {
  fallbackLevels: readonly ReasoningEffortLevel[];
  defaultLevel: ReasoningEffortLevel;
  conservativeNonClaude: boolean;
}

const PROVIDER_EFFORT_POLICIES: Record<
  EffortEngine,
  Record<string, ProviderEffortPolicy>
> = {
  "claude-code": {
    alibaba: {
      fallbackLevels: ["low", "medium", "high"],
      defaultLevel: "medium",
      conservativeNonClaude: false,
    },
    anthropic: {
      fallbackLevels: ["low", "medium", "high", "max"],
      defaultLevel: "medium",
      conservativeNonClaude: false,
    },
    openrouter: {
      fallbackLevels: ["low", "medium", "high", "max"],
      defaultLevel: "medium",
      conservativeNonClaude: true,
    },
    stali: {
      fallbackLevels: ["low", "medium", "high", "max"],
      defaultLevel: "medium",
      conservativeNonClaude: false,
    },
    gamikey: {
      fallbackLevels: ["low", "medium", "high", "max"],
      defaultLevel: "medium",
      conservativeNonClaude: false,
    },
    custom: {
      fallbackLevels: ["low", "medium", "high", "max"],
      defaultLevel: "medium",
      conservativeNonClaude: false,
    },
  },
  codex: {
    alibaba: {
      fallbackLevels: ["low", "medium", "high"],
      defaultLevel: "medium",
      conservativeNonClaude: false,
    },
    openrouter: {
      fallbackLevels: ["low", "medium", "high"],
      defaultLevel: "medium",
      conservativeNonClaude: false,
    },
    openai: {
      fallbackLevels: ["low", "medium", "high"],
      defaultLevel: "medium",
      conservativeNonClaude: false,
    },
    stali: {
      fallbackLevels: ["low", "medium", "high"],
      defaultLevel: "medium",
      conservativeNonClaude: false,
    },
    gamikey: {
      fallbackLevels: ["low", "medium", "high"],
      defaultLevel: "medium",
      conservativeNonClaude: false,
    },
    custom: {
      fallbackLevels: ["low", "medium", "high"],
      defaultLevel: "medium",
      conservativeNonClaude: false,
    },
  },
};

interface ModelEffortRule {
  id: string;
  match: (modelId: string, engine?: EffortEngine, providerId?: string) => boolean;
  levels: (engine: EffortEngine, providerId?: string) => readonly ReasoningEffortLevel[];
  defaultLevel: (engine: EffortEngine, providerId?: string) => ReasoningEffortLevel;
  aliases?: Partial<Record<ReasoningEffortLevel, ReasoningEffortLevel>>;
}

export function isReasoningEffortLevel(value: string): value is ReasoningEffortLevel {
  return (EFFORT_LEVEL_ORDER as readonly string[]).includes(value);
}

export function isOpenRouterOfficialClaudeId(modelId: string): boolean {
  return /^(?:anthropic\/)?claude-/i.test(modelId.trim());
}

/**
 * Matches Zhipu GLM 5.3+ / 6+ models (including glm-10+) with optional vendor prefix.
 */
export function isGlmStrictModelId(modelId: string): boolean {
  return /(?:^|\/)glm-(?:5\.(?:[3-9]|\d{2,})|[6-9]|\d{2,})(?:$|\b|[-._])/i.test(
    modelId.trim(),
  );
}

/**
 * Hard-disabled product policy for platform routers whose underlying model changes dynamically.
 */
export function isHardDisabledEffortModel(modelId: string, providerId?: string): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  return /^auto$/i.test(trimmed) && (providerId === "alibaba" || providerId === undefined);
}

const ALIBABA_MODEL_RULES: readonly ModelEffortRule[] = [
  // Exact version rules take precedence over family wildcards
  {
    id: "alibaba-deepseek-v4-pro-0813",
    match: (id) => id.trim().toLowerCase() === "deepseek-v4-pro-0813",
    levels: () => ["low", "high", "max"],
    defaultLevel: () => "high",
    aliases: { minimal: "low", medium: "high", xhigh: "high" },
  },
  {
    id: "alibaba-deepseek-v4-flash-0731",
    match: (id) => id.trim().toLowerCase() === "deepseek-v4-flash-0731",
    levels: () => ["low", "high", "max"],
    defaultLevel: () => "high",
    aliases: { minimal: "low", medium: "high", xhigh: "high" },
  },
  // Model-family rules
  {
    id: "alibaba-deepseek-v4.1-flash",
    match: (id) => /^deepseek-v4\.1-flash(?:$|\b|[-._])/i.test(id.trim()),
    levels: () => ["low", "high", "max"],
    defaultLevel: () => "high",
    aliases: { minimal: "low", medium: "high", xhigh: "high" },
  },
  {
    id: "alibaba-deepseek-v4-pro",
    match: (id) => /^deepseek-v4-pro(?:$|\b|[-._])/i.test(id.trim()),
    levels: () => ["high", "max"],
    defaultLevel: () => "high",
    aliases: { minimal: "high", low: "high", medium: "high", xhigh: "max" },
  },
  {
    id: "alibaba-qwen4-max",
    match: (id) => /^qwen4-max(?:$|\b|[-._])/i.test(id.trim()),
    levels: () => ["low", "high", "xhigh"],
    defaultLevel: () => "high",
    aliases: { minimal: "low", medium: "high", max: "xhigh" },
  },
  {
    id: "alibaba-qwen3.8",
    match: (id) => /^qwen3\.8-(?:flash|max)(?:$|\b|[-._])/i.test(id.trim()),
    levels: () => ["low", "medium", "xhigh"],
    // Studio defaults to medium for cost control; Alibaba upstream maps high -> xhigh.
    defaultLevel: () => "medium",
    aliases: { minimal: "low", high: "xhigh", max: "xhigh" },
  },
  {
    id: "alibaba-glm-5.2",
    match: (id) => /^glm-5\.2(?:$|\b|[-._])/i.test(id.trim()),
    levels: () => ["high", "max"],
    defaultLevel: () => "high",
    aliases: { minimal: "high", low: "high", medium: "high", xhigh: "max" },
  },
  {
    id: "alibaba-glm-5.3+",
    match: (id) => isGlmStrictModelId(id),
    levels: () => ["low", "high", "max"],
    defaultLevel: () => "high",
    aliases: { minimal: "low", medium: "high", xhigh: "max" },
  },
];

const GENERIC_MODEL_RULES: readonly ModelEffortRule[] = [
  {
    id: "generic-glm-5.3+",
    match: (id) => isGlmStrictModelId(id),
    levels: (engine) => (engine === "claude-code" ? ["low", "high", "max"] : ["low", "high"]),
    defaultLevel: () => "high",
    aliases: { minimal: "low", medium: "high", xhigh: "max" },
  },
  {
    id: "claude-haiku",
    match: (id, engine) => engine === "claude-code" && /haiku/i.test(id),
    levels: () => ["low", "medium", "high"],
    defaultLevel: () => "medium",
  },
  {
    id: "claude-opus",
    match: (id, engine) => engine === "claude-code" && /opus/i.test(id),
    levels: () => ["low", "medium", "high", "max"],
    defaultLevel: () => "high",
  },
  {
    id: "claude-sonnet-or-official",
    match: (id, engine) =>
      engine === "claude-code" && (/sonnet/i.test(id) || isOpenRouterOfficialClaudeId(id)),
    levels: () => ["low", "medium", "high", "max"],
    defaultLevel: () => "medium",
  },
];

function getProviderPolicy(engine: EffortEngine, providerId?: string): ProviderEffortPolicy {
  const byProvider = PROVIDER_EFFORT_POLICIES[engine];
  if (providerId && byProvider[providerId]) {
    return byProvider[providerId]!;
  }
  return byProvider.custom!;
}

function findModelRule(
  modelId: string | undefined,
  engine: EffortEngine | undefined,
  providerId: string | undefined,
): ModelEffortRule | undefined {
  if (!modelId?.trim()) return undefined;
  if (providerId === "alibaba") {
    const aliMatch = ALIBABA_MODEL_RULES.find((r) => r.match(modelId, engine, providerId));
    if (aliMatch) return aliMatch;
  }
  return GENERIC_MODEL_RULES.find((r) => r.match(modelId, engine, providerId));
}

function sanitizeLevelsForEngine(
  rawLevels: readonly string[],
  engine: EffortEngine,
): ReasoningEffortLevel[] {
  const allowed = new Set<string>(CLI_ALLOWED_EFFORTS[engine]);
  const seen = new Set<ReasoningEffortLevel>();
  const out: ReasoningEffortLevel[] = [];
  for (const raw of rawLevels) {
    const normalized = raw.trim().toLowerCase();
    if (!isReasoningEffortLevel(normalized) || !allowed.has(normalized) || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function pickValidDefault(
  levels: readonly ReasoningEffortLevel[],
  preferred?: string,
  ruleDefault?: ReasoningEffortLevel,
  policyDefault?: ReasoningEffortLevel,
): ReasoningEffortLevel {
  const candidates = [preferred?.trim().toLowerCase(), ruleDefault, policyDefault, "medium", "high"];
  for (const cand of candidates) {
    if (cand && (levels as readonly string[]).includes(cand)) {
      return cand as ReasoningEffortLevel;
    }
  }
  return levels[0]!;
}

export function toEffortOptions(levels: readonly ReasoningEffortLevel[]): EffortOption[] {
  return levels.map((value) => ({
    value,
    name: EFFORT_LEVEL_META[value].name,
    description: EFFORT_LEVEL_META[value].description,
  }));
}

export function pickLightestEffort(spec: EffectiveEffortSpec): ReasoningEffortLevel | undefined {
  if (!spec.supported || spec.levels.length === 0) return undefined;
  const order: readonly ReasoningEffortLevel[] = [
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ];
  for (const level of order) {
    if (spec.levels.includes(level)) return level;
  }
  return spec.levels.includes("none") ? undefined : spec.levels[0];
}

export function resolveEffortSpec(ctx: EffortResolutionContext): EffectiveEffortSpec {
  const { modelId, engine, providerId, effortOverride } = ctx;

  // Tier 1: Hard-disabled product policy (e.g. Alibaba platform router `auto`)
  if (isHardDisabledEffortModel(modelId, providerId)) {
    return { supported: false, levels: [] };
  }

  // Tier 2: Explicit user disable
  if (effortOverride === "disabled") {
    return { supported: false, levels: [] };
  }

  const policy = getProviderPolicy(engine, providerId);
  const rule = findModelRule(modelId, engine, providerId);
  const ruleDefault = rule?.defaultLevel(engine, providerId);

  // Tier 3: Explicit gateway levels (sanitized against CLI transport constraints)
  if (ctx.explicitLevels !== undefined) {
    const sanitized = sanitizeLevelsForEngine(ctx.explicitLevels, engine);
    if (sanitized.length > 0) {
      return {
        supported: true,
        levels: sanitized,
        defaultLevel: pickValidDefault(
          sanitized,
          ctx.preferredDefault,
          ruleDefault,
          policy.defaultLevel,
        ),
      };
    }
    if (effortOverride !== "enabled") {
      return { supported: false, levels: [] };
    }
  }

  // Tier 4: Explicit gateway disable (can be overridden by explicit user enable)
  if (ctx.gatewaySupportsEffort === false && effortOverride !== "enabled") {
    return { supported: false, levels: [] };
  }

  // Tier 5: Conservative gateway policy (e.g. OpenRouter non-Claude on Anthropic Compat)
  if (
    policy.conservativeNonClaude &&
    !isOpenRouterOfficialClaudeId(modelId) &&
    effortOverride !== "enabled"
  ) {
    return { supported: false, levels: [] };
  }

  // Tier 6: Exact model rule -> Model-family rule -> Provider fallback, clipped by CLI constraints
  const rawRuleLevels = rule ? rule.levels(engine, providerId) : policy.fallbackLevels;
  const levels = sanitizeLevelsForEngine(rawRuleLevels, engine);
  if (levels.length === 0) {
    return { supported: false, levels: [] };
  }

  return {
    supported: true,
    levels,
    defaultLevel: pickValidDefault(levels, ctx.preferredDefault, ruleDefault, policy.defaultLevel),
  };
}

export function normalizeEffort(
  requested: string,
  spec: EffectiveEffortSpec,
  ctx?: EffortNormalizationContext,
): ReasoningEffortLevel | undefined {
  if (!spec.supported || spec.levels.length === 0) return undefined;
  const raw = requested.trim().toLowerCase();
  if (!raw) return undefined;

  // Already a valid member of the model's effective spec (guarantees idempotency)
  if ((spec.levels as readonly string[]).includes(raw)) {
    return raw as ReasoningEffortLevel;
  }

  // Never silently downgrade an explicit request to disable thinking ("none") into "low".
  if (raw === "none") {
    return undefined;
  }

  if (!isReasoningEffortLevel(raw)) {
    return undefined;
  }

  const rule = findModelRule(ctx?.modelId, ctx?.engine, ctx?.providerId);
  const aliased = rule?.aliases?.[raw];
  if (aliased && spec.levels.includes(aliased)) {
    return aliased;
  }

  // Closest-rank match inside effective levels (prefer higher rank on tie, never auto-pick "none")
  const nonNoneLevels = spec.levels.filter((lvl) => lvl !== "none");
  const candidates = nonNoneLevels.length > 0 ? nonNoneLevels : spec.levels;
  const targetRank = EFFORT_RANK[raw];
  let best = candidates[0]!;
  let bestDist = Math.abs(EFFORT_RANK[best] - targetRank);
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    const dist = Math.abs(EFFORT_RANK[candidate] - targetRank);
    if (dist < bestDist || (dist === bestDist && EFFORT_RANK[candidate] > EFFORT_RANK[best])) {
      best = candidate;
      bestDist = dist;
    }
  }
  return best;
}

export function toEffectiveEffortSpecFromModel(
  model: {
    id: string;
    supportsEffort?: boolean;
    supportsReasoningEffort?: boolean;
    thinkingLevels?: ReadonlyArray<{ value: string }>;
    defaultThinkingLevel?: string;
    effortOverride?: EffortOverride;
  },
  ctx: { engine: EffortEngine; providerId?: string },
): EffectiveEffortSpec {
  if (isHardDisabledEffortModel(model.id, ctx.providerId)) {
    return { supported: false, levels: [] };
  }
  if (model.effortOverride === "disabled") {
    return { supported: false, levels: [] };
  }
  const modelFlag =
    ctx.engine === "claude-code" ? model.supportsEffort : model.supportsReasoningEffort;
  if (modelFlag === false && model.effortOverride !== "enabled") {
    return { supported: false, levels: [] };
  }

  const policy = getProviderPolicy(ctx.engine, ctx.providerId);
  const rule = findModelRule(model.id, ctx.engine, ctx.providerId);
  const ruleDefault = rule?.defaultLevel(ctx.engine, ctx.providerId);

  if (Array.isArray(model.thinkingLevels) && model.thinkingLevels.length > 0) {
    const sanitized = sanitizeLevelsForEngine(
      model.thinkingLevels.map((l) => l.value),
      ctx.engine,
    );
    if (sanitized.length > 0) {
      return {
        supported: true,
        levels: sanitized,
        defaultLevel: pickValidDefault(
          sanitized,
          model.defaultThinkingLevel,
          ruleDefault,
          policy.defaultLevel,
        ),
      };
    }
  }

  return resolveEffortSpec({
    modelId: model.id,
    engine: ctx.engine,
    providerId: ctx.providerId,
    effortOverride: model.effortOverride,
    preferredDefault: model.defaultThinkingLevel,
  });
}

export function mergeSyncedModelEffort(params: {
  engine: EffortEngine;
  providerId?: string;
  existing: {
    supportsEffort?: boolean;
    supportsReasoningEffort?: boolean;
    thinkingLevels?: ReadonlyArray<{ value: string }>;
    defaultThinkingLevel?: string;
    effortOverride?: EffortOverride;
  };
  fetched: {
    id: string;
    supportsEffort?: boolean;
    supportsReasoningEffort?: boolean;
    thinkingLevels?: ReadonlyArray<{ value: string; name: string; description?: string }>;
    defaultThinkingLevel?: string;
  };
  preserveLegacyDisable?: boolean;
}): {
  supported: boolean;
  thinkingLevels: Array<{ value: string; name: string; description?: string }>;
  defaultThinkingLevel?: string;
  effortOverride?: EffortOverride;
} {
  const { engine, providerId, existing, fetched } = params;
  const fetchedSupported =
    engine === "claude-code"
      ? fetched.supportsEffort !== false
      : fetched.supportsReasoningEffort !== false;
  const existingDisabled =
    (engine === "claude-code" ? existing.supportsEffort : existing.supportsReasoningEffort) ===
    false;

  if (isHardDisabledEffortModel(fetched.id, providerId)) {
    return {
      supported: false,
      thinkingLevels: [],
    };
  }

  if (existing.effortOverride === "disabled") {
    return {
      supported: false,
      thinkingLevels: [],
      effortOverride: "disabled",
    };
  }

  if (existing.effortOverride === "enabled") {
    const spec = resolveEffortSpec({
      modelId: fetched.id,
      engine,
      providerId,
      explicitLevels:
        fetched.thinkingLevels && fetched.thinkingLevels.length > 0
          ? fetched.thinkingLevels.map((l) => l.value)
          : undefined,
      preferredDefault: existing.defaultThinkingLevel ?? fetched.defaultThinkingLevel,
      effortOverride: "enabled",
    });
    return {
      supported: spec.supported,
      thinkingLevels: spec.supported ? toEffortOptions(spec.levels) : [],
      ...(spec.supported ? { defaultThinkingLevel: spec.defaultLevel } : {}),
      effortOverride: "enabled",
    };
  }

  if (params.preserveLegacyDisable && existingDisabled && fetchedSupported) {
    return {
      supported: false,
      thinkingLevels: [],
    };
  }

  const fetchedLevels = (fetched.thinkingLevels ?? []).map((l) => ({ ...l }));
  const preservedDefault =
    existing.defaultThinkingLevel &&
    fetchedLevels.some((l) => l.value === existing.defaultThinkingLevel)
      ? existing.defaultThinkingLevel
      : fetched.defaultThinkingLevel;

  return {
    supported: fetchedSupported,
    thinkingLevels: fetchedSupported ? fetchedLevels : [],
    ...(fetchedSupported && preservedDefault ? { defaultThinkingLevel: preservedDefault } : {}),
  };
}
