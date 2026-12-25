import {
  sanitizeOpenRouterProviderRouting,
  type OpenRouterEndpointInfo,
  type OpenRouterEndpointsResult,
  type OpenRouterProviderRouting,
} from "@studio/protocol";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Loader2,
  Pin,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ModalShell } from "./ModalShell";
import { cn } from "../lib/cn";
import { Button } from "./ui/Button";

export interface OpenRouterProviderPinModalProps {
  open: boolean;
  modelId: string;
  modelLabel?: string;
  initialRouting?: OpenRouterProviderRouting | null;
  fetchEndpoints: (refresh?: boolean) => Promise<OpenRouterEndpointsResult>;
  onSave: (nextRouting: OpenRouterProviderRouting | null) => Promise<void> | void;
  onClose: () => void;
}

type EndpointSortKey = "cache" | "input" | "output";

function formatUsdPerM(val?: number | null): string {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  if (val === 0) return "$0";
  if (val < 0.01) return `$${Number(val.toFixed(4))}`;
  if (val < 1) return `$${Number(val.toFixed(3))}`;
  return `$${Number(val.toFixed(2))}`;
}

function formatCompactTokens(val?: number | null): string | null {
  if (val === null || val === undefined || !Number.isFinite(val) || val <= 0) return null;
  if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(val % 1_000_000 === 0 ? 0 : 1)}M`;
  if (val >= 1_000) return `${Math.round(val / 1_000)}K`;
  return String(val);
}

export function OpenRouterProviderPinModal({
  open,
  modelId,
  modelLabel,
  initialRouting,
  fetchEndpoints,
  onSave,
  onClose,
}: OpenRouterProviderPinModalProps) {
  const [pinnedTags, setPinnedTags] = useState<string[]>([]);
  const [strictPin, setStrictPin] = useState(true);
  const [manualTag, setManualTag] = useState("");
  const [filter, setFilter] = useState("");
  const [sortBy, setSortBy] = useState<EndpointSortKey>("cache");
  const [endpoints, setEndpoints] = useState<OpenRouterEndpointInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fetchEndpointsRef = useRef(fetchEndpoints);
  fetchEndpointsRef.current = fetchEndpoints;

  const loadEndpoints = useCallback(async (refresh = false) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchEndpointsRef.current(refresh);
      if (res.ok) {
        setEndpoints(res.endpoints);
      } else {
        setError(res.error || "Không lấy được danh sách endpoint từ OpenRouter.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Không lấy được danh sách endpoint.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const sanitized = sanitizeOpenRouterProviderRouting(initialRouting);
    const initialList = sanitized?.order ?? sanitized?.only ?? [];
    setPinnedTags(initialList);
    setStrictPin(
      sanitized?.allowFallbacks !== undefined
        ? !sanitized.allowFallbacks
        : Boolean(sanitized?.only && sanitized.only.length > 0) || initialList.length === 0,
    );
    setManualTag("");
    setFilter("");
    setSortBy("cache");
    setEndpoints([]);
    setError(null);
    void loadEndpoints(false);
  }, [open, modelId, initialRouting, loadEndpoints]);

  const pinnedLowerSet = useMemo(
    () => new Set(pinnedTags.map((t) => t.toLowerCase())),
    [pinnedTags],
  );

  const visibleEndpoints = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const filtered = q
      ? endpoints.filter(
          (ep) =>
            ep.tag.toLowerCase().includes(q) ||
            ep.providerName.toLowerCase().includes(q) ||
            (ep.quantization ?? "").toLowerCase().includes(q) ||
            (ep.serviceTier ?? "").toLowerCase().includes(q),
        )
      : endpoints;

    return [...filtered].sort((a, b) => {
      if (sortBy === "cache") {
        const ac = a.cacheReadPerMillion ?? a.inputPerMillion ?? Number.POSITIVE_INFINITY;
        const bc = b.cacheReadPerMillion ?? b.inputPerMillion ?? Number.POSITIVE_INFINITY;
        if (ac !== bc) return ac - bc;
        const ao = a.outputPerMillion ?? Number.POSITIVE_INFINITY;
        const bo = b.outputPerMillion ?? Number.POSITIVE_INFINITY;
        if (ao !== bo) return ao - bo;
      } else if (sortBy === "input") {
        const ai = a.inputPerMillion ?? Number.POSITIVE_INFINITY;
        const bi = b.inputPerMillion ?? Number.POSITIVE_INFINITY;
        if (ai !== bi) return ai - bi;
      } else {
        const ao = a.outputPerMillion ?? Number.POSITIVE_INFINITY;
        const bo = b.outputPerMillion ?? Number.POSITIVE_INFINITY;
        if (ao !== bo) return ao - bo;
      }
      return a.tag.localeCompare(b.tag);
    });
  }, [endpoints, filter, sortBy]);

  const toggleTag = (tag: string) => {
    const lower = tag.toLowerCase();
    setPinnedTags((prev) => {
      if (prev.some((t) => t.toLowerCase() === lower)) {
        return prev.filter((t) => t.toLowerCase() !== lower);
      }
      if (prev.length >= 20) return prev;
      return [...prev, tag];
    });
  };

  const moveTag = (idx: number, delta: -1 | 1) => {
    setPinnedTags((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item!);
      return copy;
    });
  };

  const handleAddManual = () => {
    const trimmed = manualTag.trim();
    if (!trimmed) return;
    if (!pinnedLowerSet.has(trimmed.toLowerCase()) && pinnedTags.length < 20) {
      setPinnedTags((prev) => [...prev, trimmed]);
    }
    setManualTag("");
  };

  const commitRouting = async (next: OpenRouterProviderRouting | null) => {
    setSaving(true);
    try {
      await onSave(next);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const handleSaveClick = () => {
    if (pinnedTags.length === 0) {
      void commitRouting(null);
      return;
    }
    const routing: OpenRouterProviderRouting = strictPin
      ? { order: pinnedTags, only: pinnedTags, allowFallbacks: false }
      : { order: pinnedTags, allowFallbacks: true };
    void commitRouting(routing);
  };

  return (
    <ModalShell
      open={open}
      onClose={() => { if (!saving) onClose(); }}
      ariaLabel="Pin Provider OpenRouter"
      panelClassName="sm:max-w-2xl sm:max-h-[88vh] bg-agy-canvas border border-white/[0.08] shadow-[0_24px_64px_rgba(0,0,0,0.65)] flex flex-col overflow-hidden"
    >
        {/* Header */}
        <div className="px-4 py-3 border-b border-white/[0.06] bg-agy-sidebar flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Pin aria-hidden="true" className="w-4 h-4 text-agy-accent shrink-0" />
              <h3 className="text-sm font-semibold text-zinc-100 truncate">
                Pin Provider OpenRouter
              </h3>
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 flex-wrap text-[11px] text-zinc-400">
              {modelLabel && modelLabel !== modelId && (
                <span className="truncate">{modelLabel}</span>
              )}
              <code className="px-1.5 py-px rounded bg-agy-code text-zinc-200 font-mono text-[10.5px]">
                {modelId}
              </code>
            </div>
          </div>
          <Button
            size="icon-2xs"
            variant="ghost"
            disabled={saving}
            onClick={onClose}
            aria-label="Đóng"
          >
            <X aria-hidden="true" className="w-4 h-4" />
          </Button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto overscroll-contain p-4 space-y-3.5">
          {/* Active pinned queue */}
          <div className="rounded-xl bg-agy-surface border border-white/[0.08] p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="tabular-nums text-[11px] font-semibold text-zinc-200">
                Thứ tự ưu tiên đã pin ({pinnedTags.length})
              </span>
              {pinnedTags.length > 0 && (
                <button
                  type="button"
                  onClick={() => setPinnedTags([])}
                  className="text-[11px] text-rose-300 hover:text-rose-200 underline underline-offset-2"
                >
                  Xoá hết
                </button>
              )}
            </div>

            {pinnedTags.length === 0 ? (
              <div className="text-[11px] text-zinc-500">
                Chưa pin provider nào — OpenRouter sẽ tự động route (có thể nhảy sang endpoint đắt và mất cache). Chọn 1 hoặc nhiều provider bên dưới theo thứ tự ưu tiên.
              </div>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {pinnedTags.map((tag, idx) => (
                  <div
                    key={tag}
                    className="inline-flex items-center gap-1 pl-2 pr-1 py-1 rounded-full bg-agy-elevated border border-agy-accent/35 text-[11px] font-mono text-zinc-100"
                  >
                    <span className="text-[10px] text-agy-accent font-semibold">#{idx + 1}</span>
                    <span>{tag}</span>
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => moveTag(idx, -1)}
                      aria-label={`Đưa ${tag} lên`}
                      className="p-0.5 rounded-full text-zinc-400 hover:text-zinc-100 disabled:opacity-30"
                    >
                      <ArrowUp aria-hidden="true" className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      disabled={idx === pinnedTags.length - 1}
                      onClick={() => moveTag(idx, 1)}
                      aria-label={`Đưa ${tag} xuống`}
                      className="p-0.5 rounded-full text-zinc-400 hover:text-zinc-100 disabled:opacity-30"
                    >
                      <ArrowDown aria-hidden="true" className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleTag(tag)}
                      aria-label={`Bỏ pin ${tag}`}
                      className="p-0.5 rounded-full text-zinc-400 hover:text-rose-300"
                    >
                      <X aria-hidden="true" className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <label className="flex items-start gap-2 pt-1 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={strictPin}
                onChange={(e) => setStrictPin(e.target.checked)}
                className="mt-0.5 rounded border-white/20 bg-agy-code text-agy-accent focus:ring-agy-accent/40"
              />
              <span className="text-[11px] text-zinc-300 leading-snug">
                <strong className="text-zinc-100">Chặn fallback ngoài danh sách</strong>{" "}
                <span className="text-zinc-400">
                  (gửi <code className="font-mono text-zinc-300">only + allow_fallbacks: false</code> — khuyên dùng để tránh nhảy sang provider đắt).
                </span>
              </span>
            </label>

            {/* Manual tag input */}
            <div className="flex items-center gap-1.5 pt-0.5">
              <input
                aria-label="Tag provider thủ công"
                spellCheck={false}
                autoComplete="off"
                type="text"
                value={manualTag}
                onChange={(e) => setManualTag(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleAddManual();
                  }
                }}
                placeholder="Thêm tag thủ công (vd: fireworks/spot/flex, cloudflare)…"
                className="flex-1 rounded-lg bg-agy-code border border-white/[0.08] px-2.5 py-1.5 text-[11px] font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50"
              />
              <Button
                size="sm"
                variant="secondary"
                disabled={!manualTag.trim() || pinnedTags.length >= 20}
                onClick={handleAddManual}
                className="gap-1 shrink-0"
              >
                <Plus aria-hidden="true" className="w-3.5 h-3.5" />
                <span>Thêm</span>
              </Button>
            </div>
          </div>

          {/* Live endpoints list */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="tabular-nums text-[11px] font-semibold text-zinc-300">
                  Endpoint live từ OpenRouter ({endpoints.length})
                </span>
                <div className="inline-flex items-center rounded-full bg-agy-surface border border-white/[0.08] p-0.5">
                  {(
                    [
                      ["cache", "Cache rẻ"],
                      ["input", "Input rẻ"],
                      ["output", "Output rẻ"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      aria-pressed={sortBy === key}
                      onClick={() => setSortBy(key)}
                      className={cn(
                        "px-2 py-0.5 rounded-full text-[10px] font-medium transition-colors duration-150",
                        sortBy === key
                          ? "bg-agy-elevated text-agy-accent"
                          : "text-zinc-400 hover:text-zinc-200",
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <Button
                size="sm"
                variant="ghost"
                disabled={loading}
                onClick={() => void loadEndpoints(true)}
                className="gap-1.5 text-[11px]"
              >
                <RefreshCw aria-hidden="true" className={cn("w-3 h-3", loading && "animate-spin")} />
                <span>Làm mới</span>
              </Button>
            </div>

            <div className="relative flex items-center">
              <Search aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 absolute left-2.5 pointer-events-none" />
              <input
                aria-label="Lọc endpoint"
                spellCheck={false}
                autoComplete="off"
                type="text"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Lọc theo tag, tên provider, quant (fp4/fp8)…"
                className="w-full rounded-lg bg-agy-code border border-white/[0.08] pl-8 pr-3 py-1.5 text-[11px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50"
              />
            </div>

            {error && (
              <div className="rounded-lg bg-rose-500/10 border border-rose-400/25 px-3 py-2 text-[11px] text-rose-200">
                {error}
              </div>
            )}

            <div className="rounded-xl bg-agy-code/70 border border-white/[0.07] divide-y divide-white/[0.06] max-h-72 overflow-y-auto overscroll-contain">
              {loading && endpoints.length === 0 ? (
                <div className="px-4 py-8 flex items-center justify-center gap-2 text-xs text-zinc-400">
                  <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin text-agy-accent" />
                  <span>Đang tải danh sách endpoint live từ OpenRouter…</span>
                </div>
              ) : visibleEndpoints.length === 0 ? (
                <div className="px-4 py-6 text-center text-[11px] text-zinc-500">
                  {endpoints.length === 0
                    ? "Không tìm thấy endpoint live. Bạn vẫn có thể nhập tag thủ công ở trên."
                    : "Không có endpoint khớp bộ lọc."}
                </div>
              ) : (
                visibleEndpoints.map((ep) => {
                  const isPinned = pinnedLowerSet.has(ep.tag.toLowerCase());
                  const pinIndex = isPinned
                    ? pinnedTags.findIndex((t) => t.toLowerCase() === ep.tag.toLowerCase())
                    : -1;
                  const maxOut = formatCompactTokens(ep.maxCompletionTokens);
                  const up =
                    typeof ep.uptimeLast1d === "number"
                      ? ep.uptimeLast1d
                      : typeof ep.uptimeLast30m === "number"
                        ? ep.uptimeLast30m
                        : null;
                  return (
                    <button
                      key={ep.tag}
                      type="button"
                      onClick={() => toggleTag(ep.tag)}
                      className={cn(
                        "w-full px-3 py-2 flex items-center justify-between gap-2 text-left transition-colors",
                        isPinned
                          ? "bg-agy-secondary-surface/65 hover:bg-agy-secondary-surface"
                          : "hover:bg-white/[0.03]",
                      )}
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="font-mono text-[11.5px] font-medium text-zinc-100">
                            {ep.tag}
                          </span>
                          <span className="text-[10.5px] text-zinc-400 truncate">
                            {ep.providerName}
                          </span>
                          {ep.quantization && (
                            <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 font-mono text-[10px] font-medium">
                              {ep.quantization}
                            </span>
                          )}
                          {ep.serviceTier && (
                            <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 font-mono text-[10px] font-medium">
                              {ep.serviceTier}
                            </span>
                          )}
                        </div>
                        <div className="tabular-nums flex items-center gap-2 flex-wrap font-mono text-[10.5px] text-zinc-400">
                          <span>
                            in <strong className="text-zinc-200">{formatUsdPerM(ep.inputPerMillion)}</strong>
                          </span>
                          <span>
                            cache{" "}
                            <strong
                              className={cn(
                                ep.cacheReadPerMillion === 0
                                  ? "text-emerald-300"
                                  : "text-coastal-300",
                              )}
                            >
                              {formatUsdPerM(ep.cacheReadPerMillion)}
                            </strong>
                          </span>
                          <span>
                            out <strong className="text-zinc-200">{formatUsdPerM(ep.outputPerMillion)}</strong>
                          </span>
                          {maxOut && <span>maxOut {maxOut}</span>}
                          {up !== null && <span>up {up.toFixed(1)}%</span>}
                        </div>
                      </div>

                      <div className="shrink-0">
                        {isPinned ? (
                          <span className="tabular-nums inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-coastal-500 text-white text-[10px] font-semibold">
                            <Check aria-hidden="true" className="w-3 h-3" />
                            <span>#{pinIndex + 1}</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-zinc-700 text-zinc-100 font-medium text-[10px]">
                            <Pin aria-hidden="true" className="w-2.5 h-2.5" />
                            <span>Pin</span>
                          </span>
                        )}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-4 py-3 border-t border-white/[0.06] bg-agy-sidebar flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 text-[10.5px] text-zinc-400">
            <ShieldCheck aria-hidden="true" className="w-3.5 h-3.5 text-agy-secondary shrink-0" />
            <span>Áp dụng trực tiếp qua proxy khi gọi model này.</span>
          </div>
          <div className="flex items-center gap-1.5">
            {initialRouting && (
              <Button
                size="sm"
                variant="danger"
                disabled={saving}
                onClick={() => void commitRouting(null)}
              >
                Xoá pin (Auto)
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={saving} onClick={onClose}>
              Huỷ
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={saving}
              onClick={handleSaveClick}
              className="gap-1.5"
            >
              {saving && <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />}
              <span>Lưu pin</span>
            </Button>
          </div>
        </div>
    </ModalShell>
  );
}
