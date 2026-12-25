import antigravityLogo from "@lobehub/icons-static-svg/icons/antigravity-color.svg";
import claudeLogo from "@lobehub/icons-static-svg/icons/claude-color.svg";
import museLogo from "@lobehub/icons-static-svg/icons/muse-color.svg";
import chatGptLogo from "@lobehub/icons-static-svg/icons/openai.svg";
import { Check, ChevronDown, Loader2, RefreshCw } from "lucide-react";
import { Fragment, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePinnedModels } from "../hooks/usePinnedModels";
import { useProviderOrder } from "../hooks/useProviderOrder";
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
import { promotePinnedModel } from "../lib/pinnedModels";
import { sortItemsByProviderOrder } from "../lib/providerOrder";
import { Button } from "./ui/Button";
import { TabRail } from "./ui/TabRail";

export function DefaultProviderLogo({
  adapterId,
  className = "size-3.5 shrink-0",
}: {
  adapterId: DisplayAdapterId;
  className?: string;
}) {
  if (adapterId === "muse") {
    return <img width={16} height={16} aria-hidden="true" src={museLogo} alt="" className={className} />;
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
  return <img width={16} height={16} aria-hidden="true" src={src} alt="" className={className} />;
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
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const menuId = useId();
  const selectedMeta = findUnifiedModel(catalog, value.adapterId, value.model);
  const label = selectedMeta
    ? selectedMeta.label + (selectedMeta.suffix ? " (" + selectedMeta.suffix + ")" : "")
    : providerDisplayName(value.adapterId) + " · " + value.model;
  const thinkingLevels = selectedMeta?.thinkingLevels ?? [];
  const supportsThinking =
    value.adapterId !== "muse" &&
    (selectedMeta ? thinkingLevels.length > 0 : Boolean(value.thinkingLevel));
  const resolvedThinking = supportsThinking
    ? (selectedMeta
        ? resolveThinkingForUnifiedModel(selectedMeta, value.thinkingLevel)
        : value.thinkingLevel) ?? ""
    : "";

  const selectShellClass =
    variant === "global"
      ? "bg-agy-surface border border-white/[0.09] rounded-xl text-xs text-zinc-100 focus-within:border-amber-400/50"
      : "bg-agy-canvas border border-white/[0.09] rounded-lg text-xs text-zinc-100 focus-within:border-amber-400/50";

  const selectPaddingClass =
    variant === "global" ? "py-2.5 sm:py-2 pl-9 pr-8" : "py-2 sm:py-1.5 pl-8 pr-8";

  const logoLeftClass = variant === "global" ? "left-3" : "left-2.5";

  const thinkingSelectClass =
    variant === "global"
      ? "w-full appearance-none bg-agy-surface border border-white/[0.09] rounded-xl pl-3 pr-8 py-2.5 sm:py-2 text-xs text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
      : "w-full appearance-none bg-agy-canvas border border-white/[0.09] rounded-lg pl-2.5 pr-8 py-2 sm:py-1.5 text-xs text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50";

  const handleModelChange = (adapterId: ComposerAdapterId, modelId: string) => {
    close();
    trigger.current?.focus({ preventScroll: true });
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
        <div className={cn("relative flex-1 min-w-0 transition-colors focus-within:ring-2 focus-within:ring-agy-accent/40", selectShellClass)}>
          <span
            className={cn(
              "pointer-events-none absolute top-1/2 -translate-y-1/2 flex items-center",
              logoLeftClass,
            )}
          >
            <DefaultProviderLogo adapterId={value.adapterId} className="size-4 shrink-0" />
          </span>
          <button
            ref={trigger}
            type="button"
            aria-label={`${ariaLabelPrefix} model: ${label}`}
            aria-haspopup="dialog"
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            onClick={() => setOpen(!open)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setOpen(true);
              }
            }}
            className={cn("block w-full truncate text-left text-zinc-100 focus:outline-none", selectPaddingClass)}
          >
            {label}
          </button>
          {open && trigger.current && (
            <ModelMenu id={menuId} trigger={trigger.current} value={value} catalog={catalog}
              loadingProviders={loadingProviders} onClose={close} onSelect={handleModelChange} />
          )}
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
            <RefreshCw aria-hidden="true" className={cn("w-3.5 h-3.5", loadingProviders && "animate-spin")} />
          </button>
        )}
      </div>

      {supportsThinking && (
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-zinc-400">
              {value.adapterId === "agy-acp"
                ? "Thinking Level"
                : value.adapterId === "claude-code"
                  ? "Effort"
                  : "Reasoning Effort"}
            </span>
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
          <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin shrink-0" />
          <span>Đang tải danh sách model từ Codex & Antigravity…</span>
        </div>
      )}
    </div>
  );
}

const PAGE_SIZE = 50;
type ProviderFilter = "all" | ComposerAdapterId;

function ModelMenu({
  value, catalog, loadingProviders, trigger, id, onClose, onSelect,
}: Pick<DefaultModelPickerProps, "value" | "catalog" | "loadingProviders"> & {
  trigger: HTMLButtonElement;
  id: string;
  onClose: () => void;
  onSelect: (adapter: ComposerAdapterId, model: string) => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [provider, setProvider] = useState<ProviderFilter>(value.adapterId);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [cursor, setCursor] = useState<number | null>(null);
  const providerOrder = useProviderOrder();
  const { pinnedModels } = usePinnedModels();
  const { tabs, active, results, pinned, loading } = useMemo(() => {
    const groups = sortItemsByProviderOrder(
      [
        {
          adapterId: "muse" as const,
          label: "Muse",
          items: catalog.muse,
        },
        {
          adapterId: "codex-openai" as const,
          label: "Codex (ChatGPT)",
          items: promotePinnedModel(catalog.codexOpenAi, pinnedModels["codex-openai"]),
        },
        {
          adapterId: "agy-acp" as const,
          label: "Antigravity",
          items: promotePinnedModel(catalog.agy, pinnedModels["agy-acp"]),
        },
        {
          adapterId: "claude-code" as const,
          label: "Anthropic Compat",
          items: promotePinnedModel(catalog.claudeCode, pinnedModels["claude-code"]),
        },
        {
          adapterId: "codex" as const,
          label: "OpenAI Compat",
          items: promotePinnedModel(catalog.tokenPlan, pinnedModels.codex),
        },
      ],
      providerOrder,
      (g) => g.adapterId,
    ).filter((group) => loadingProviders || group.items.length);
    const active = groups.some((g) => g.adapterId === provider) ? provider : "all";
    const tabs = [
      { adapterId: "all" as const, label: "Tất cả", count: groups.reduce((n, g) => n + g.items.length, 0) },
      ...groups.map(({ adapterId, label, items }) => ({ adapterId, label, count: items.length })),
    ];
    const term = query.trim().toLowerCase();
    const scope = groups.filter((g) => active === "all" || g.adapterId === active);
    const rows = scope.flatMap((g) => g.items
      .filter((m) => !term || [m.label, m.id, m.suffix, g.label].some((s) => s?.toLowerCase().includes(term)))
      .map((m) => ({
        ...m,
        pinned: g.adapterId !== "muse" && pinnedModels[g.adapterId]?.model === m.id,
        selected: g.adapterId === value.adapterId && m.id === value.model,
      })));
    // Keep pins first and make a saved selection beyond the first page reachable on open.
    const pinned = rows.filter((m) => m.pinned);
    const rest = rows.filter((m) => !m.pinned);
    const selected = rest.findIndex((m) => m.selected);
    if (selected >= 0 && selected + pinned.length >= PAGE_SIZE) {
      rest.unshift(...rest.splice(selected, 1));
    }
    const results = [...pinned, ...rest];
    return { tabs, active, results, pinned, loading: loadingProviders && scope.some((g) => !g.items.length) };
  }, [catalog, loadingProviders, pinnedModels, providerOrder, provider, query, value.adapterId, value.model]);
  const visible = results.slice(0, limit);
  const index = Math.min(cursor ?? Math.max(0, visible.findIndex((m) => m.selected)), visible.length - 1);
  const listId = id + "-list";
  const optionId = (i: number) => listId + "-" + i;

  useLayoutEffect(() => {
    const menu = panel.current!;
    const viewport = window.visualViewport;
    function position() {
      const rect = trigger.getBoundingClientRect();
      const height = viewport?.height ?? window.innerHeight;
      const top = viewport?.offsetTop ?? 0;
      const width = Math.min(Math.max(680, rect.width), window.innerWidth - 16);
      const below = top + height - rect.bottom - 14;
      const above = rect.top - top - 14;
      const flip = below < 340 && above > below;
      const maxHeight = Math.min(420, height - 16, Math.max(200, flip ? above : below));
      menu.style.width = width + "px";
      menu.style.maxHeight = maxHeight + "px";
      menu.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) + "px";
      const y = flip ? rect.top - 6 - menu.offsetHeight : rect.bottom + 6;
      menu.style.top = Math.max(top + 8, Math.min(y, top + height - menu.offsetHeight - 8)) + "px";
    }
    function outside(event: PointerEvent) {
      const target = event.target as Node;
      if (!menu.contains(target) && !trigger.contains(target)) onClose();
    }
    position();
    input.current?.focus({ preventScroll: true });
    const observer = new ResizeObserver(position);
    observer.observe(menu);
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", position, true);
    window.addEventListener("resize", position);
    viewport?.addEventListener("resize", position);
    viewport?.addEventListener("scroll", position);
    return () => {
      observer.disconnect();
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", position, true);
      window.removeEventListener("resize", position);
      viewport?.removeEventListener("resize", position);
      viewport?.removeEventListener("scroll", position);
    };
  }, [trigger, onClose]);

  useLayoutEffect(() => {
    const list = document.getElementById(listId);
    if (index <= 0 && list?.parentElement) list.parentElement.scrollTop = 0;
    else document.getElementById(listId + "-" + index)?.scrollIntoView({ block: "nearest" });
  }, [listId, index, active, query]);

  function filter(next: ProviderFilter, search: string) {
    setProvider(next);
    setQuery(search);
    setLimit(PAGE_SIZE);
    setCursor(0);
    input.current?.focus();
  }

  return createPortal(
    <div
      ref={panel}
      id={id}
      role="dialog"
      aria-label="Chọn model"
      className="fixed z-[200] flex flex-col overflow-hidden rounded-xl border border-white/[0.10] bg-agy-elevated text-xs text-zinc-100 shadow-xl"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Escape" || e.key === "Tab") {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
          }
          trigger.focus({ preventScroll: true });
          onClose();
        } else if (e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
          e.preventDefault();
          const i = tabs.findIndex((t) => t.adapterId === active);
          filter(tabs[(i + (e.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length]!.adapterId, query);
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const next = Math.max(0, Math.min(results.length - 1, index + (e.key === "ArrowDown" ? 1 : -1)));
          if (next >= limit) setLimit(limit + PAGE_SIZE);
          setCursor(next);
        } else if (e.key === "Enter" && e.target === input.current) {
          e.preventDefault();
          const row = visible[index];
          if (row) onSelect(row.adapterId, row.id);
          else if (query.trim() && active !== "all") filter("all", query);
        }
      }}
    >
      <input
        ref={input}
        role="combobox"
        aria-label="Tìm model"
        aria-expanded="true"
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={index >= 0 ? optionId(index) : undefined}
        aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
        placeholder="Tìm model hoặc provider…"
        value={query}
        onChange={(e) => filter(active, e.target.value)}
        className="m-2 min-h-9 shrink-0 rounded-lg bg-agy-canvas px-3 text-base placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 sm:text-xs"
      />
      <div className="mx-2 mb-1 min-w-0 shrink-0 overflow-hidden rounded-full border border-white/[0.06] bg-agy-sidebar">
        <TabRail role="tablist" ariaLabel="Lọc model theo provider" centerKey={active}
          fadeFrom="from-agy-sidebar" className="gap-0.5 p-1 sm:gap-1">
          {tabs.map((tab) => (
            <Button key={tab.adapterId} role="tab" size="auto" variant="bare" tabIndex={-1}
              aria-selected={active === tab.adapterId}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => filter(tab.adapterId, query)}
              className={cn("min-h-9 shrink-0 gap-1.5 px-2.5 py-1.5 text-xs sm:min-h-0 sm:px-2",
                active === tab.adapterId
                  ? "text-zinc-100"
                  : "text-zinc-400 hover:bg-white/[0.03] hover:text-zinc-200")}>
              {tab.adapterId !== "all" && <DefaultProviderLogo adapterId={tab.adapterId} />}
              {tab.label}
              <span className="rounded-full bg-zinc-700 px-1.5 py-px font-mono text-[10px] font-medium tabular-nums text-zinc-100">{tab.count}</span>
            </Button>
          ))}
        </TabRail>
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain p-1">
        <div role="listbox" id={listId} aria-label="Models">
          {visible.map((row, i) => (
            <Fragment key={row.adapterId + ":" + row.id}>
              {i === 0 && row.pinned && <div className="px-3 py-1 text-zinc-400">Đã ghim</div>}
              <div role="option" id={optionId(i)} aria-selected={row.selected}
                title={providerDisplayName(row.adapterId) + " · " + row.id}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelect(row.adapterId, row.id)}
                className={cn("flex min-h-9 cursor-pointer items-center gap-2 rounded-lg px-3 hover:bg-white/[0.08]",
                  i === index && "bg-white/[0.08]", pinned.length > 0 && i === pinned.length && "mt-1 border-t border-white/[0.08]")}>
                {active === "all" && <DefaultProviderLogo adapterId={row.adapterId} />}
                <span className="truncate">{row.label}</span>
                {row.suffix && <span className="truncate text-zinc-400">{row.suffix}</span>}
                {row.selected && <Check aria-hidden className="ml-auto size-4 shrink-0 text-agy-accent" />}
              </div>
            </Fragment>
          ))}
        </div>
        {loading ? (
          <div role="status" aria-label="Đang tải model" className="space-y-3 p-3 motion-safe:animate-pulse">
            {[1, 2, 3].map((n) => <div key={n} className="h-4 w-2/3 rounded bg-white/[0.08]" />)}
          </div>
        ) : !results.length && (
          <div role="status" className="p-3 text-center text-zinc-400">
            Không tìm thấy model
            {active !== "all" && <Button size="sm" onClick={() => filter("all", query)}>Tìm trong tất cả</Button>}
          </div>
        )}
        {results.length > limit && (
          <Button fullWidth size="sm" onClick={() => {
            setLimit(limit + PAGE_SIZE);
            input.current?.focus();
          }}>Hiện thêm</Button>
        )}
      </div>
    </div>,
    document.body,
  );
}
