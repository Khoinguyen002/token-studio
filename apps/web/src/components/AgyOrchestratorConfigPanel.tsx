import type {
  AcpConfigSelectOption,
  AgyNodeModelOption,
  AgyOrchestratorConfig,
  AgyOrchestratorUpdateBody,
} from "@studio/protocol";
import { ChevronDown, GitBranch, Loader2, RotateCcw } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "../lib/cn";

export type OrchestratorRole = "planner" | "executor";

const PLANNER_CANONICAL_IDS = [
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-4-argon",
  "claude-opus-5-5",
] as const;
const EXECUTOR_CANONICAL_IDS = ["gemini-4-hydrogen", "gemini-4-neon", "claude-sonnet-5-5"] as const;

const EFFORT_LABELS: Record<string, string> = {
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

function pickDefaultEffortForModel(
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

export interface AgyOrchestratorConfigPanelProps {
  config?: AgyOrchestratorConfig | null;
  models: AgyNodeModelOption[];
  variant: "settings" | "compact";
  busy?: boolean;
  disabled?: boolean;
  onUpdate: (patch: AgyOrchestratorUpdateBody) => void | Promise<void>;
}

export function AgyOrchestratorConfigPanel({
  config,
  models,
  variant,
  busy = false,
  disabled = false,
  onUpdate,
}: AgyOrchestratorConfigPanelProps) {
  const [draft, setDraft] = useState<AgyOrchestratorConfig>({
    planner: config?.planner ?? "",
    executor: config?.executor ?? "",
  });
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (savingRef.current) return;
    setDraft({
      planner: config?.planner ?? "",
      executor: config?.executor ?? "",
    });
  }, [config?.planner, config?.executor]);

  useEffect(() => {
    if (variant === "compact") {
      panelRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [variant]);

  const plannerModels = useMemo(() => getOrchestratorRoleModels(models, "planner"), [models]);
  const executorModels = useMemo(() => getOrchestratorRoleModels(models, "executor"), [models]);

  const plannerParsed = useMemo(
    () => parseOrchestratorRoleValue(draft.planner, models),
    [draft.planner, models],
  );
  const executorParsed = useMemo(
    () => parseOrchestratorRoleValue(draft.executor, models),
    [draft.executor, models],
  );

  const isCustomized = Boolean(draft.planner.trim() || draft.executor.trim());
  const isLocked = disabled || busy || saving;

  const commitPatch = async (patch: AgyOrchestratorUpdateBody) => {
    if (savingRef.current) return;
    const prev = draft;
    const next: AgyOrchestratorConfig = {
      planner: patch.planner !== undefined ? patch.planner : prev.planner,
      executor: patch.executor !== undefined ? patch.executor : prev.executor,
    };
    if (next.planner === prev.planner && next.executor === prev.executor) return;
    setDraft(next);
    savingRef.current = true;
    setSaving(true);
    try {
      await onUpdate(patch);
    } catch {
      setDraft(prev);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const renderRoleRow = (
    role: OrchestratorRole,
    title: string,
    hint: string,
    roleModels: AgyNodeModelOption[],
    parsed: ParsedOrchestratorRole,
  ) => {
    const selectedModel = parsed.modelId
      ? (models.find((m) => m.id === parsed.modelId) ?? null)
      : null;
    const modelNotInRoleList =
      Boolean(parsed.modelId) && !roleModels.some((m) => m.id === parsed.modelId);
    const baseLevels = selectedModel?.thinkingLevels ?? [];
    // Preserve an explicitly saved effort (e.g. `max`) even if ACP only advertises a subset.
    const extraEffortOption: AcpConfigSelectOption | null =
      parsed.effort && !baseLevels.some((l) => l.value === parsed.effort)
        ? { value: parsed.effort, name: EFFORT_LABELS[parsed.effort] ?? parsed.effort }
        : null;
    const levels = extraEffortOption ? [...baseLevels, extraEffortOption] : baseLevels;
    const activeEffort =
      levels.length > 0
        ? pickDefaultEffortForModel(levels, parsed.effort, selectedModel?.defaultThinkingLevel)
        : parsed.effort;
    const selectModelValue = parsed.customRaw ? `__custom__:${parsed.customRaw}` : parsed.modelId;

    const handleModelChange = (nextVal: string) => {
      if (nextVal.startsWith("__custom__:")) return;
      if (!nextVal) {
        void commitPatch({ [role]: "" });
        return;
      }
      const nextRaw = buildOrchestratorRoleValue(nextVal, parsed.effort, models);
      void commitPatch({ [role]: nextRaw });
    };

    const handleEffortChange = (nextEffort: string) => {
      if (!parsed.modelId) return;
      const nextRaw = buildOrchestratorRoleValue(parsed.modelId, nextEffort, models);
      void commitPatch({ [role]: nextRaw });
    };

    if (variant === "compact") {
      return (
        <div
          key={role}
          className="flex items-center justify-between gap-1.5"
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
        >
          <span className="text-[11px] font-medium text-zinc-400 w-[58px] shrink-0">
            {title}
          </span>
          <div className="flex items-center gap-1 min-w-0 flex-1 justify-end">
            <div className="relative min-w-0 flex-1 max-w-[165px]">
              <select
                aria-label={`Orchestrator ${title} model`}
                disabled={isLocked}
                value={selectModelValue}
                onChange={(e) => handleModelChange(e.target.value)}
                className="w-full appearance-none rounded-lg border border-white/[0.09] bg-agy-surface/90 pl-2 pr-5 h-[26px] text-[11px] font-medium text-zinc-200 truncate cursor-pointer hover:border-white/[0.16] focus:outline-none focus:border-agy-accent/50 [color-scheme:dark] disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <option value="" className="bg-agy-surface text-zinc-300">
                  Mặc định
                </option>
                {parsed.customRaw && (
                  <option
                    value={`__custom__:${parsed.customRaw}`}
                    className="bg-agy-surface text-zinc-200"
                  >
                    {parsed.customRaw}
                  </option>
                )}
                {modelNotInRoleList && (
                  <option value={parsed.modelId} className="bg-agy-surface text-zinc-100">
                    {selectedModel?.label ?? parsed.modelId}
                  </option>
                )}
                {roleModels.map((m) => (
                  <option key={m.id} value={m.id} className="bg-agy-surface text-zinc-100">
                    {m.label}
                  </option>
                ))}
              </select>
              <ChevronDown className="w-3 h-3 pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-zinc-400" />
            </div>

            {parsed.modelId && levels.length > 0 ? (
              <div className="relative shrink-0">
                <select
                  aria-label={`Orchestrator ${title} effort`}
                  disabled={isLocked}
                  value={activeEffort}
                  onChange={(e) => handleEffortChange(e.target.value)}
                  className="appearance-none rounded-lg border border-white/[0.09] bg-white/[0.05] pl-2 pr-5 h-[26px] text-[11px] font-medium text-coastal-300 cursor-pointer hover:bg-white/[0.09] hover:border-white/[0.16] focus:outline-none focus:border-agy-accent/50 [color-scheme:dark] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  {levels.map((lvl) => (
                    <option
                      key={lvl.value}
                      value={lvl.value}
                      className="bg-agy-surface text-zinc-100"
                    >
                      {lvl.name}
                    </option>
                  ))}
                </select>
                <ChevronDown className="w-3 h-3 pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-coastal-300/80" />
              </div>
            ) : (
              <span className="text-[10px] text-zinc-500 px-1.5 shrink-0 min-w-[44px] text-right">
                Auto
              </span>
            )}
          </div>
        </div>
      );
    }

    return (
      <div
        key={role}
        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-agy-code/60 border border-white/[0.06]"
      >
        <div className="min-w-0">
          <div className="text-xs font-medium text-zinc-100">{title}</div>
          <div className="text-[11px] text-zinc-500 leading-snug">{hint}</div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 flex-wrap sm:flex-nowrap">
          <div className="relative min-w-[168px] flex-1 sm:flex-initial">
            <select
              aria-label={`Orchestrator ${title} model`}
              disabled={isLocked}
              value={selectModelValue}
              onChange={(e) => handleModelChange(e.target.value)}
              className="w-full appearance-none rounded-lg border border-white/[0.09] bg-agy-surface pl-2.5 pr-6 h-8 text-xs font-medium text-zinc-100 cursor-pointer hover:border-white/[0.16] focus:outline-none focus:border-amber-400/50 [color-scheme:dark] disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <option value="" className="bg-agy-surface text-zinc-300">
                Mặc định (theo gói)
              </option>
              {parsed.customRaw && (
                <option
                  value={`__custom__:${parsed.customRaw}`}
                  className="bg-agy-surface text-zinc-200"
                >
                  {parsed.customRaw}
                </option>
              )}
              {modelNotInRoleList && (
                <option value={parsed.modelId} className="bg-agy-surface text-zinc-100">
                  {selectedModel?.label ?? parsed.modelId}
                </option>
              )}
              {roleModels.map((m) => (
                <option key={m.id} value={m.id} className="bg-agy-surface text-zinc-100">
                  {m.label}
                </option>
              ))}
            </select>
            <ChevronDown className="w-3.5 h-3.5 pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400" />
          </div>

          {parsed.modelId && levels.length > 0 ? (
            <div className="inline-flex items-center rounded-lg border border-white/[0.08] bg-agy-surface/90 p-0.5 shrink-0">
              {levels.map((lvl) => {
                const active = activeEffort === lvl.value;
                return (
                  <button
                    key={lvl.value}
                    type="button"
                    disabled={isLocked}
                    onClick={() => handleEffortChange(lvl.value)}
                    className={cn(
                      "px-2 h-7 rounded-md text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed",
                      active
                        ? "bg-white/[0.11] text-coastal-200"
                        : "text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.04]",
                    )}
                  >
                    {lvl.name}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="px-2.5 h-8 inline-flex items-center rounded-lg border border-white/[0.06] bg-white/[0.02] text-[11px] text-zinc-500 shrink-0">
              Effort mặc định
            </div>
          )}
        </div>
      </div>
    );
  };

  if (variant === "compact") {
    return (
      <div
        ref={panelRef}
        className="mx-1.5 my-1 px-2.5 py-2 rounded-xl bg-agy-code/75 border border-white/[0.08] space-y-1.5"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-agy-accent">
            <GitBranch className="w-3 h-3 shrink-0" />
            <span>Orchestrator Config</span>
            {(saving || busy) && <Loader2 className="w-3 h-3 animate-spin text-zinc-400" />}
          </span>
          {isCustomized && (
            <button
              type="button"
              disabled={isLocked}
              onClick={() => void commitPatch({ planner: "", executor: "" })}
              title="Đặt lại Planner & Executor về mặc định"
              className="inline-flex items-center gap-1 text-[10px] text-zinc-400 hover:text-zinc-100 cursor-pointer disabled:opacity-50"
            >
              <RotateCcw className="w-2.5 h-2.5" />
              <span>Mặc định</span>
            </button>
          )}
        </div>
        {renderRoleRow(
          "planner",
          "Planner",
          "Lập kế hoạch & review",
          plannerModels,
          plannerParsed,
        )}
        {renderRoleRow(
          "executor",
          "Executor",
          "Tìm kiếm, sửa code, test",
          executorModels,
          executorParsed,
        )}
      </div>
    );
  }

  return (
    <div className="border-t border-white/[0.06] px-3.5 py-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <GitBranch className="w-3.5 h-3.5 text-agy-accent shrink-0" />
            <span className="text-xs font-semibold text-zinc-100">
              Orchestrator (Planner &amp; Executor)
            </span>
            {(saving || busy) && <Loader2 className="w-3 h-3 animate-spin text-zinc-400" />}
          </div>
          <p className="text-[11px] text-zinc-500 mt-0.5">
            Áp dụng chung toàn Hub — tự động đồng bộ vào <code className="font-mono text-zinc-400">settings.json</code> của mọi tài khoản Antigravity.
          </p>
        </div>

        {isCustomized && (
          <button
            type="button"
            disabled={isLocked}
            onClick={() => void commitPatch({ planner: "", executor: "" })}
            className="inline-flex items-center gap-1 px-2.5 h-7 rounded-lg border border-white/[0.08] bg-white/[0.03] text-[11px] font-medium text-zinc-300 hover:bg-white/[0.07] hover:text-zinc-100 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Đặt lại mặc định</span>
          </button>
        )}
      </div>

      <div className="space-y-2">
        {renderRoleRow(
          "planner",
          "Planner",
          "Phân tích codebase, lập kế hoạch và review tiến độ",
          plannerModels,
          plannerParsed,
        )}
        {renderRoleRow(
          "executor",
          "Executor",
          "Tìm kiếm, sửa file, chạy build và test",
          executorModels,
          executorParsed,
        )}
      </div>
    </div>
  );
}
