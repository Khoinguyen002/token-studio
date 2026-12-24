import antigravityLogo from "@lobehub/icons-static-svg/icons/antigravity-color.svg";
import claudeLogo from "@lobehub/icons-static-svg/icons/claude-color.svg";
import museLogo from "@lobehub/icons-static-svg/icons/muse-color.svg";
import chatGptLogo from "@lobehub/icons-static-svg/icons/openai.svg";
import { ChevronDown, Loader2, RefreshCw } from "lucide-react";
import { cn } from "../lib/cn";
import {
  findUnifiedModel,
  providerDisplayName,
  resolveThinkingForUnifiedModel,
  type ComposerAdapterId,
  type DefaultModelSelection,
  type DisplayAdapterId,
  type ProviderModelsCatalog,
} from "../lib/defaultModel";

const COMPOSITE_SEP = "::";

function encodeOptionValue(adapterId: ComposerAdapterId, modelId: string): string {
  return `${adapterId}${COMPOSITE_SEP}${modelId}`;
}

function decodeOptionValue(raw: string): { adapterId: ComposerAdapterId; modelId: string } {
  const idx = raw.indexOf(COMPOSITE_SEP);
  if (idx === -1) return { adapterId: "codex", modelId: raw };
  const head = raw.slice(0, idx);
  const modelId = raw.slice(idx + COMPOSITE_SEP.length);
  const adapterId: ComposerAdapterId =
    head === "codex-openai" || head === "agy-acp" || head === "claude-code" ? head : "codex";
  return { adapterId, modelId };
}

export function DefaultProviderLogo({
  adapterId,
  className = "size-3.5 shrink-0",
}: {
  adapterId: DisplayAdapterId;
  className?: string;
}) {
  if (adapterId === "muse") {
    return <img src={museLogo} alt="" className={className} />;
  }
  if (adapterId === "codex-openai" || adapterId === "codex") {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-block bg-current",
          adapterId === "codex" ? "text-emerald-300" : "text-zinc-200",
          className,
        )}
        style={{
          mask: `url("${chatGptLogo}") center / contain no-repeat`,
          WebkitMask: `url("${chatGptLogo}") center / contain no-repeat`,
        }}
      />
    );
  }
  const src = adapterId === "agy-acp" ? antigravityLogo : claudeLogo;
  return <img src={src} alt="" className={className} />;
}

interface DefaultModelPickerProps {
  value: DefaultModelSelection;
  catalog: ProviderModelsCatalog;
  onChange: (next: DefaultModelSelection) => void;
  /** Surface style: "global" uses agy-surface + rounded-xl; "card" uses agy-canvas + rounded-lg. */
  variant?: "global" | "card";
  loadingProviders?: boolean;
  onRefreshProviders?: () => void;
  ariaLabelPrefix?: string;
}

export function DefaultModelPicker({
  value,
  catalog,
  onChange,
  variant = "global",
  loadingProviders = false,
  onRefreshProviders,
  ariaLabelPrefix = "Default",
}: DefaultModelPickerProps) {
  const selectedMeta = findUnifiedModel(catalog, value.adapterId, value.model);
  const compositeValue = encodeOptionValue(value.adapterId, value.model);
  const thinkingLevels = selectedMeta?.thinkingLevels ?? [];
  const supportsThinking =
    (value.adapterId === "agy-acp" ||
      value.adapterId === "codex-openai" ||
      value.adapterId === "claude-code" ||
      value.adapterId === "codex") &&
    (selectedMeta ? thinkingLevels.length > 0 : Boolean(value.thinkingLevel));
  const resolvedThinking = supportsThinking
    ? (selectedMeta
        ? resolveThinkingForUnifiedModel(selectedMeta, value.thinkingLevel)
        : value.thinkingLevel) ?? ""
    : "";

  const selectShellClass =
    variant === "global"
      ? "bg-agy-surface border border-white/[0.09] rounded-xl text-base sm:text-xs text-zinc-100 focus-within:border-amber-400/50"
      : "bg-agy-canvas border border-white/[0.09] rounded-lg text-base sm:text-xs text-zinc-100 focus-within:border-amber-400/50";

  const selectPaddingClass =
    variant === "global" ? "py-2.5 sm:py-2 pl-9 pr-8" : "py-2 sm:py-1.5 pl-8 pr-8";

  const logoLeftClass = variant === "global" ? "left-3" : "left-2.5";

  const thinkingSelectClass =
    variant === "global"
      ? "w-full appearance-none bg-agy-surface border border-white/[0.09] rounded-xl pl-3 pr-8 py-2.5 sm:py-2 text-base sm:text-xs text-zinc-100 focus:outline-none focus:border-amber-400/50"
      : "w-full appearance-none bg-agy-canvas border border-white/[0.09] rounded-lg pl-2.5 pr-8 py-2 sm:py-1.5 text-base sm:text-xs text-zinc-100 focus:outline-none focus:border-amber-400/50";

  const handleModelChange = (raw: string) => {
    const { adapterId, modelId } = decodeOptionValue(raw);
    const meta = findUnifiedModel(catalog, adapterId, modelId);
    const nextThinking = resolveThinkingForUnifiedModel(
      meta,
      adapterId === value.adapterId && modelId === value.model ? value.thinkingLevel : null,
    );
    onChange({
      adapterId,
      model: modelId,
      thinkingLevel: nextThinking,
    });
  };

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1.5">
        <div className={cn("relative flex-1 min-w-0 transition-colors", selectShellClass)}>
          <span
            className={cn(
              "pointer-events-none absolute top-1/2 -translate-y-1/2 flex items-center",
              logoLeftClass,
            )}
          >
            <DefaultProviderLogo adapterId={value.adapterId} className="size-4 shrink-0" />
          </span>
          <select
            aria-label={`${ariaLabelPrefix} model`}
            value={compositeValue}
            onChange={(e) => handleModelChange(e.target.value)}
            className={cn(
              "appearance-none w-full truncate bg-transparent text-zinc-100 focus:outline-none [color-scheme:dark]",
              selectPaddingClass,
            )}
          >
            {!selectedMeta && value.model && (
              <option value={compositeValue} className="bg-agy-surface">
                {providerDisplayName(value.adapterId)} · {value.model}
              </option>
            )}

            {catalog.codexOpenAi.length > 0 && (
              <optgroup label="Codex (ChatGPT)" className="bg-agy-surface text-zinc-300">
                {catalog.codexOpenAi.map((m) => (
                  <option
                    key={encodeOptionValue("codex-openai", m.id)}
                    value={encodeOptionValue("codex-openai", m.id)}
                    className="bg-agy-surface text-zinc-100"
                  >
                    {m.label}
                  </option>
                ))}
              </optgroup>
            )}

            {catalog.agy.length > 0 && (
              <optgroup label="Antigravity" className="bg-agy-surface text-zinc-300">
                {catalog.agy.map((m) => (
                  <option
                    key={encodeOptionValue("agy-acp", m.id)}
                    value={encodeOptionValue("agy-acp", m.id)}
                    className="bg-agy-surface text-zinc-100"
                  >
                    {m.label}
                  </option>
                ))}
              </optgroup>
            )}

            {catalog.claudeCode.length > 0 && (
              <optgroup label="Anthropic Compat" className="bg-agy-surface text-zinc-300">
                {catalog.claudeCode.map((m) => (
                  <option
                    key={encodeOptionValue("claude-code", m.id)}
                    value={encodeOptionValue("claude-code", m.id)}
                    className="bg-agy-surface text-zinc-100"
                  >
                    {m.label}
                  </option>
                ))}
              </optgroup>
            )}

            {catalog.tokenPlan.length > 0 && (
              <optgroup label="OpenAI Compat" className="bg-agy-surface text-zinc-300">
                {catalog.tokenPlan.map((m) => (
                  <option
                    key={encodeOptionValue("codex", m.id)}
                    value={encodeOptionValue("codex", m.id)}
                    className="bg-agy-surface text-zinc-100"
                  >
                    {m.label}
                    {m.suffix ? ` (${m.suffix})` : ""}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <ChevronDown
            aria-hidden="true"
            className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 size-3.5 text-zinc-400"
          />
        </div>

        {onRefreshProviders && (
          <button
            type="button"
            onClick={onRefreshProviders}
            disabled={loadingProviders}
            title="Đồng bộ danh sách model từ tất cả providers"
            aria-label="Sync models from all providers"
            className="shrink-0 h-9 w-9 sm:h-8 sm:w-8 rounded-xl bg-agy-surface border border-white/[0.09] text-zinc-400 hover:text-zinc-100 hover:border-white/[0.14] flex items-center justify-center transition-colors disabled:opacity-50"
          >
            <RefreshCw className={cn("w-3.5 h-3.5", loadingProviders && "animate-spin")} />
          </button>
        )}
      </div>

      {supportsThinking && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label className="text-[11px] font-medium text-zinc-400">
              {value.adapterId === "agy-acp"
                ? "Thinking Level"
                : value.adapterId === "claude-code"
                  ? "Effort"
                  : "Reasoning Effort"}
            </label>
            {selectedMeta?.defaultThinkingLevel && (
              <span className="text-[10px] font-mono text-zinc-500">
                default:{" "}
                {thinkingLevels.find((l) => l.value === selectedMeta.defaultThinkingLevel)?.name ??
                  selectedMeta.defaultThinkingLevel}
              </span>
            )}
          </div>
          <div className="relative">
            <select
              aria-label={`${ariaLabelPrefix} ${value.adapterId === "agy-acp" ? "thinking level" : value.adapterId === "claude-code" ? "effort" : "reasoning effort"}`}
              value={resolvedThinking}
              onChange={(e) =>
                onChange({
                  ...value,
                  thinkingLevel: e.target.value || null,
                })
              }
              className={cn(thinkingSelectClass, "truncate [color-scheme:dark]")}
            >
              {resolvedThinking && !thinkingLevels.some((l) => l.value === resolvedThinking) && (
                <option value={resolvedThinking} className="bg-agy-surface">
                  {resolvedThinking}
                </option>
              )}
              {thinkingLevels.map((lvl) => (
                <option
                  key={lvl.value}
                  value={lvl.value}
                  title={lvl.description}
                  className="bg-agy-surface"
                >
                  {lvl.name}
                  {lvl.value === selectedMeta?.defaultThinkingLevel ? " (default)" : ""}
                </option>
              ))}
            </select>
            <ChevronDown
              aria-hidden="true"
              className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 size-3.5 text-zinc-400"
            />
          </div>
        </div>
      )}

      {loadingProviders && catalog.codexOpenAi.length === 0 && catalog.agy.length === 0 && (
        <div className="flex items-center gap-1.5 text-[11px] text-zinc-500">
          <Loader2 className="w-3 h-3 animate-spin shrink-0" />
          <span>Đang tải danh sách model từ Codex & Antigravity...</span>
        </div>
      )}
    </div>
  );
}
