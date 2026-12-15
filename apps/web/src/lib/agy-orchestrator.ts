import type {
  AcpConfigSelectOption,
  AgyNodeModelOption,
  AgyOrchestratorConfig,
} from "@studio/protocol";

export type OrchestratorRole = "planner" | "executor";

export const PLANNER_CANONICAL_IDS = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-argon",
  "claude-opus-5-5",
] as const;

export const EXECUTOR_CANONICAL_IDS = [
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "claude-sonnet-5-5",
] as const;

export const EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/i;

export function isAgyOrchestratorModel(modelId?: string | null): boolean {
  return Boolean(modelId && /orchestrator/i.test(modelId));
}

export function getOrchestratorRoleModels(
  models: AgyNodeModelOption[],
  role: OrchestratorRole,
): AgyNodeModelOption[] {
  const nonOrchestrator = models.filter((m) => !isAgyOrchestratorModel(m.id));
  const canonical = role === "planner" ? PLANNER_CANONICAL_IDS : EXECUTOR_CANONICAL_IDS;
  const byId = new Map(nonOrchestrator.map((m) => [m.id.toLowerCase(), m]));

  const picked: AgyNodeModelOption[] = [];
  for (const id of canonical) {
    const found = byId.get(id);
    if (found) picked.push(found);
  }
  return picked.length > 0 ? picked : nonOrchestrator;
}

export interface ParsedOrchestratorRole {
  modelId: string;
  effort: string;
  customRaw: string;
}

export function parseOrchestratorRoleValue(
  raw: string | undefined | null,
  models: AgyNodeModelOption[],
): ParsedOrchestratorRole {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return { modelId: "", effort: "", customRaw: "" };

  const nonOrchestrator = models.filter((m) => !isAgyOrchestratorModel(m.id));
  const direct = nonOrchestrator.find((m) => m.id.toLowerCase() === trimmed.toLowerCase());
  if (direct) {
    return { modelId: direct.id, effort: "", customRaw: "" };
  }

  const suffixMatch = EFFORT_SUFFIX_RE.exec(trimmed);
  if (suffixMatch) {
    const base = suffixMatch[1]!;
    const eff = suffixMatch[2]!.toLowerCase();
    const matchedModel = nonOrchestrator.find((m) => m.id.toLowerCase() === base.toLowerCase());
    if (matchedModel) {
      return { modelId: matchedModel.id, effort: eff, customRaw: "" };
    }
    if (nonOrchestrator.length === 0) {
      return { modelId: base, effort: eff, customRaw: "" };
    }
  }

  return { modelId: "", effort: "", customRaw: trimmed };
}

export function pickDefaultEffortForModel(
  levels: AcpConfigSelectOption[],
  preferred?: string,
  modelDefault?: string,
): string {
  if (levels.length === 0) return "";
  if (preferred && levels.some((l) => l.value === preferred)) return preferred;
  if (levels.some((l) => l.value === "high")) return "high";
  if (modelDefault && levels.some((l) => l.value === modelDefault)) return modelDefault;
  return levels[levels.length - 1]?.value ?? levels[0]!.value;
}

export function buildOrchestratorRoleValue(
  modelId: string,
  effort: string,
  models: AgyNodeModelOption[],
): string {
  const cleanId = modelId.trim();
  if (!cleanId) return "";
  const matched = models.find((m) => m.id === cleanId);
  const levels = matched?.thinkingLevels ?? [];
  if (levels.length > 0) {
    const resolvedEffort = pickDefaultEffortForModel(levels, effort, matched?.defaultThinkingLevel);
    return resolvedEffort ? `${cleanId}-${resolvedEffort}` : cleanId;
  }
  const cleanEff = effort.trim().toLowerCase();
  return cleanEff ? `${cleanId}-${cleanEff}` : cleanId;
}

export function resolveOrchestratorAcpModel(
  models: AgyNodeModelOption[],
  config?: AgyOrchestratorConfig | null,
  _currentModelId?: string | null,
): AgyNodeModelOption | null {
  const orchModels = models.filter((m) => isAgyOrchestratorModel(m.id));
  if (orchModels.length === 0) return null;

  const findById = (id: string) =>
    orchModels.find((m) => m.id.toLowerCase() === id.toLowerCase());

  const parsedPlanner = parseOrchestratorRoleValue(config?.planner, models);
  const plannerId = (
    parsedPlanner.modelId || parsedPlanner.customRaw.replace(EFFORT_SUFFIX_RE, "$1")
  ).toLowerCase();
  if (plannerId === "gemini-4-carbon") {
    return (
      findById("gemini-pro-orchestrator") ??
      findById("gemini-pro-orchestrator-neon") ??
      orchModels[0]!
    );
  }
  if (plannerId === "gemini-4-argon") {
    return findById("gemini-pro-orchestrator-argon") ?? orchModels[0]!;
  }
  return (
    findById("gemini-pro-orchestrator-neon") ??
    findById("gemini-pro-orchestrator") ??
    orchModels[0]!
  );
}

export type AgyPickerModelEntry =
  | { kind: "model"; model: AgyNodeModelOption; label: string }
  | { kind: "orchestrator"; model: AgyNodeModelOption; label: string };

export function collapseAgyModelsForPicker(
  models: AgyNodeModelOption[],
  config?: AgyOrchestratorConfig | null,
  currentModelId?: string | null,
): AgyPickerModelEntry[] {
  const out: AgyPickerModelEntry[] = [];
  let emittedOrchestrator = false;

  for (const m of models) {
    if (!isAgyOrchestratorModel(m.id)) {
      out.push({ kind: "model", model: m, label: m.label });
      continue;
    }
    if (emittedOrchestrator) continue;
    emittedOrchestrator = true;
    const resolved = resolveOrchestratorAcpModel(models, config, currentModelId) ?? m;
    out.push({ kind: "orchestrator", model: resolved, label: "Orchestrator" });
  }

  return out;
}

export function shortAgyModelDisplayName(label: string): string {
  return label
    .trim()
    .replace(/^Gemini\s+4\s+/i, "")
    .replace(/^Claude\s+/i, "");
}

export function formatOrchestratorButtonLabel(
  config: AgyOrchestratorConfig | null | undefined,
  models: AgyNodeModelOption[],
  fallbackLabel?: string,
): string {
  const parsed = parseOrchestratorRoleValue(config?.planner, models);
  if (parsed.modelId) {
    const matched = models.find((m) => m.id === parsed.modelId);
    const short = shortAgyModelDisplayName(matched?.label ?? parsed.modelId);
    return `Orchestrator (${short})`;
  }
  if (parsed.customRaw) {
    return `Orchestrator (${parsed.customRaw})`;
  }
  return fallbackLabel || "Orchestrator";
}

function formatCompactRolePart(
  raw: string | undefined | null,
  models: AgyNodeModelOption[],
): string {
  const parsed = parseOrchestratorRoleValue(raw, models);
  if (!parsed.modelId) {
    return parsed.customRaw || "Mặc định";
  }
  const matched = models.find((m) => m.id === parsed.modelId);
  const shortName = shortAgyModelDisplayName(matched?.label ?? parsed.modelId);
  if (!parsed.effort) return shortName;
  const effName =
    matched?.thinkingLevels?.find((l) => l.value === parsed.effort)?.name ??
    EFFORT_LABELS[parsed.effort] ??
    parsed.effort;
  return `${shortName} ${effName}`;
}

export function formatOrchestratorCompactSummary(
  config: AgyOrchestratorConfig | null | undefined,
  models: AgyNodeModelOption[],
): string | null {
  const hasPlanner = Boolean(config?.planner?.trim());
  const hasExecutor = Boolean(config?.executor?.trim());
  if (!hasPlanner && !hasExecutor) return null;
  const plannerText = formatCompactRolePart(config?.planner, models);
  const executorText = formatCompactRolePart(config?.executor, models);
  return `${plannerText} → ${executorText}`;
}
