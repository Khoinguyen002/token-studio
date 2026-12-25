import type {
  LlmRequestDetail,
  LlmRequestSummary,
  LogsStatsResponse,
  LogLevel,
  LogSubsystem,
  SystemLogEntry,
  TurnTraceResponse,
  TurnVpnProbe,
} from "@studio/protocol";
import {
  Activity,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  ScrollText,
  Trash2,
  Shield,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { api, buildWsUrl } from "../lib/api";
import { InlineConfirm, handleTabListKeyDown } from "./ui/InlineConfirm";
import { ModalShell } from "./ModalShell";
import type { NotifyFn } from "./ToastViewport";
import { Button } from "./ui/Button";
import { SlidingTabList } from "./ui/SlidingTabIndicator";
import { TabRail } from "./ui/TabRail";

export interface LogInspectorTarget {
  tab?: "llm" | "events" | "trace";
  turnId?: string;
}

interface LogInspectorModalProps {
  open: boolean;
  activeSessionId: string | null;
  target: LogInspectorTarget | null;
  onClose: () => void;
  onToast: NotifyFn;
  /** Render inline (e.g. inside a Settings tab) without the modal shell & title bar. */
  embedded?: boolean;
}

type DetailSubTab = "summary" | "input" | "output" | "raw";
type CorrelationFilter = {
  kind: "trace" | "turn" | "llm" | "tool" | "session";
  value: string;
};

const CORRELATION_PALETTE = [
  "bg-blue-500/15 text-blue-300 border-blue-400/30",
  "bg-emerald-500/15 text-emerald-300 border-emerald-400/30",
  "bg-amber-500/15 text-amber-300 border-amber-400/30",
  "bg-coastal-500/15 text-coastal-300 border-coastal-400/30",
  "bg-rose-500/15 text-rose-300 border-rose-400/30",
  "bg-indigo-500/15 text-indigo-300 border-indigo-400/30",
];

function correlationColor(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return CORRELATION_PALETTE[hash % CORRELATION_PALETTE.length]!;
}

function shortCorrelationId(raw: string): string {
  const cleaned = raw.replace(/^trace-/, "");
  return cleaned.length > 10 ? cleaned.slice(0, 8) : cleaned;
}

const SUBSYSTEMS: LogSubsystem[] = [
  "llm",
  "agent",
  "tool",
  "adapter",
  "ui",
  "ws",
  "http",
  "fs",
  "terminal",
  "system",
];

const LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function buildRedactedCurl(req: LlmRequestDetail): string {
  const baseUrl =
    req.provider === "anthropic"
      ? "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic"
      : "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
  const url = `${baseUrl}/${req.endpoint.replace(/^\/+/, "")}`;
  const body: Record<string, unknown> = {
    model: req.requestedModel ?? req.actualModel ?? "auto",
    ...(req.params ?? {}),
  };
  if (req.systemPrompt !== undefined) body.system = req.systemPrompt;
  if (req.tools !== undefined) body.tools = req.tools;
  if (req.messages !== undefined) body.messages = req.messages;

  return [
    `curl -X POST "${url}" \\`,
    `  -H "Content-Type: application/json" \\`,
    `  -H "Authorization: Bearer $API_KEY" \\`,
    `  -d '${JSON.stringify(body, null, 2).replace(/'/g, "'\\''")}'`,
  ].join("\n");
}

function extractReadableContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value.map((item) => {
      if (typeof item === "string") return item;
      if (item && typeof item === "object") {
        const obj = item as Record<string, unknown>;
        if (typeof obj.text === "string") return obj.text;
        if (typeof obj.thinking === "string") return `[thinking]\n${obj.thinking}`;
        if (obj.type === "tool_use") {
          return `[tool_use: ${String(obj.name ?? "tool")}]\n${JSON.stringify(obj.input ?? {}, null, 2)}`;
        }
        if (obj.type === "tool_result") {
          return `[tool_result: ${String(obj.tool_use_id ?? "")}]\n${extractReadableContent(obj.content)}`;
        }
      }
      return JSON.stringify(item, null, 2);
    });
    return parts.filter(Boolean).join("\n\n");
  }
  if (value && typeof value === "object") {
    return JSON.stringify(value, null, 2);
  }
  return value == null ? "" : String(value);
}

function describeMessageItem(raw: unknown): {
  badge: string;
  badgeCls: string;
  isSystemLike: boolean;
  readable: string;
} {
  if (!raw || typeof raw !== "object") {
    return {
      badge: "item",
      badgeCls: "bg-zinc-700 text-zinc-100",
      isSystemLike: false,
      readable: String(raw ?? ""),
    };
  }
  const obj = raw as Record<string, unknown>;
  const role = typeof obj.role === "string" ? obj.role : undefined;
  const type = typeof obj.type === "string" ? obj.type : undefined;

  if (type === "function_call" || type === "custom_tool_call") {
    return {
      badge: `call: ${String(obj.name ?? "tool")}`,
      badgeCls: "bg-coastal-500 text-white",
      isSystemLike: false,
      readable:
        typeof obj.arguments === "string"
          ? obj.arguments
          : typeof obj.input === "string"
            ? obj.input
            : JSON.stringify(obj.arguments ?? obj.input ?? {}, null, 2),
    };
  }
  if (type === "function_call_output" || type === "custom_tool_call_output") {
    return {
      badge: `tool_output (${String(obj.call_id ?? "").slice(0, 12)})`,
      badgeCls: "bg-emerald-400 text-zinc-950",
      isSystemLike: false,
      readable: extractReadableContent(obj.output),
    };
  }
  if (role === "developer" || role === "system") {
    return {
      badge: role,
      badgeCls: "bg-amber-400 text-zinc-950",
      isSystemLike: true,
      readable: extractReadableContent(obj.content),
    };
  }
  if (role === "user") {
    return {
      badge: "user",
      badgeCls: "bg-amber-400 text-zinc-950",
      isSystemLike: false,
      readable: extractReadableContent(obj.content),
    };
  }
  if (role === "assistant") {
    return {
      badge: "assistant",
      badgeCls: "bg-coastal-500 text-white",
      isSystemLike: false,
      readable: extractReadableContent(obj.content),
    };
  }
  if (role === "tool") {
    return {
      badge: `tool (${String(obj.tool_call_id ?? "").slice(0, 12)})`,
      badgeCls: "bg-emerald-400 text-zinc-950",
      isSystemLike: false,
      readable: extractReadableContent(obj.content),
    };
  }
  return {
    badge: type ?? role ?? "item",
    badgeCls: "bg-zinc-700 text-zinc-100",
    isSystemLike: false,
    readable: JSON.stringify(obj, null, 2),
  };
}

function InputInspectorSection({ detail }: { detail: LlmRequestDetail }) {
  const [rawMode, setRawMode] = useState(false);
  const [expandedTools, setExpandedTools] = useState<Record<number, boolean>>({});
  const [toolsListOpen, setToolsListOpen] = useState(true);

  const allMessages = detail.messages ?? [];
  const described = allMessages.map((m) => ({ raw: m, ...describeMessageItem(m) }));
  const systemMessages = described.filter((m) => m.isSystemLike);
  const chatMessages = described.filter((m) => !m.isSystemLike);

  const topSystemText =
    detail.systemPrompt !== undefined && detail.systemPrompt !== null
      ? extractReadableContent(detail.systemPrompt)
      : "";

  const tools = detail.tools ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-[11px] text-zinc-400">
          System/Developer ({(topSystemText ? 1 : 0) + systemMessages.length}) • Tools ({tools.length}) • Chat History ({chatMessages.length})
        </div>
        <Button size="sm" variant="secondary" onClick={() => setRawMode((v) => !v)}>
          {rawMode ? "Switch to Readable View" : "Switch to Raw JSON"}
        </Button>
      </div>

      {/* 1. System & Developer Prompts */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-semibold text-amber-300">
          System / Developer Prompt
        </div>
        {!topSystemText && systemMessages.length === 0 ? (
          <div className="p-2.5 rounded-lg bg-agy-surface/65 border border-white/[0.08] text-[11px] text-zinc-500">
            Không có trường `system` / `instructions` hay message `developer` trong request này.
          </div>
        ) : (
          <div className="space-y-2">
            {topSystemText && (
              <div className="rounded-lg bg-agy-surface border border-amber-500/25 overflow-hidden">
                <div className="px-3 py-1 bg-amber-500/10 border-b border-amber-500/20 text-[10px] font-mono text-amber-300">
                  system / instructions ({topSystemText.length.toLocaleString()} chars)
                </div>
                <pre className="p-3 font-mono text-[11px] text-zinc-200 whitespace-pre-wrap break-words max-h-72 overflow-y-auto overscroll-contain">
                  {rawMode ? JSON.stringify(detail.systemPrompt, null, 2) : topSystemText}
                </pre>
              </div>
            )}
            {systemMessages.map((m, idx) => (
              <div key={idx} className="rounded-lg bg-agy-surface border border-amber-500/25 overflow-hidden">
                <div className="px-3 py-1 bg-amber-500/10 border-b border-amber-500/20 text-[10px] font-mono text-amber-300">
                  {m.badge} ({m.readable.length.toLocaleString()} chars)
                </div>
                <pre className="p-3 font-mono text-[11px] text-zinc-200 whitespace-pre-wrap break-words max-h-72 overflow-y-auto overscroll-contain">
                  {rawMode ? JSON.stringify(m.raw, null, 2) : m.readable}
                </pre>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. Tools Loaded */}
      <div className="space-y-1.5">
        <Button
          variant="bare"
          size="sm"
          onClick={() => setToolsListOpen((v) => !v)}
          className="gap-1.5 font-semibold text-coastal-300 hover:text-coastal-200"
        >
          {toolsListOpen ? <ChevronDown aria-hidden="true" className="w-3.5 h-3.5" /> : <ChevronRight aria-hidden="true" className="w-3.5 h-3.5" />}
          <span>Tools Loaded ({tools.length})</span>
        </Button>

        {toolsListOpen &&
          (tools.length === 0 ? (
            <div className="p-2.5 rounded-lg bg-agy-surface/65 border border-white/[0.08] text-[11px] text-zinc-500">
              Không có tool schema nào được gửi lên model.
            </div>
          ) : rawMode ? (
            <pre className="p-3 rounded-lg bg-agy-surface border border-white/[0.08] font-mono text-[11px] text-zinc-400 whitespace-pre-wrap break-words max-h-72 overflow-y-auto overscroll-contain">
              {JSON.stringify(tools, null, 2)}
            </pre>
          ) : (
            <div className="space-y-1">
              {tools.map((rawTool, idx) => {
                const t = (rawTool && typeof rawTool === "object" ? rawTool : {}) as Record<string, unknown>;
                const fn = (t.function && typeof t.function === "object" ? t.function : null) as Record<string, unknown> | null;
                const name = String(t.name ?? fn?.name ?? t.type ?? `tool_${idx}`);
                const typeLabel = String(t.type ?? "function");
                const desc = String(t.description ?? fn?.description ?? "");
                const open = Boolean(expandedTools[idx]);

                return (
                  <div key={idx} className="rounded-lg border border-white/[0.08] bg-agy-surface/75 overflow-hidden">
                    <button type="button"
                      aria-expanded={open}
                      onClick={() => setExpandedTools((p) => ({ ...p, [idx]: !open }))}
                      className="w-full text-left px-2.5 py-1.5 flex items-center justify-between gap-2 cursor-pointer hover:bg-white/[0.05]"
                    >
                      <span className="flex items-center gap-1.5 min-w-0 font-mono text-[11px]">
                        {open ? (
                          <ChevronDown aria-hidden="true" className="w-3 h-3 text-zinc-500 shrink-0" />
                        ) : (
                          <ChevronRight aria-hidden="true" className="w-3 h-3 text-zinc-500 shrink-0" />
                        )}
                        <span className="text-coastal-300 font-medium">{name}</span>
                        <span className="px-1 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px]">
                          {typeLabel}
                        </span>
                        {desc && (
                          <span className="text-zinc-500 truncate font-sans text-[11px]">
                            — {desc.split("\n")[0]}
                          </span>
                        )}
                      </span>
                    </button>
                    {open && (
                      <pre className="px-3 py-2 border-t border-white/[0.06] bg-agy-code font-mono text-[11px] text-zinc-300 whitespace-pre-wrap break-words max-h-60 overflow-y-auto overscroll-contain">
                        {JSON.stringify(rawTool, null, 2)}
                      </pre>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
      </div>

      {/* 3. Chat History / Messages */}
      <div className="space-y-1.5">
        <div className="text-[11px] font-semibold text-zinc-200">
          Chat History & Tool Turns ({chatMessages.length})
        </div>
        {chatMessages.length === 0 ? (
          <div className="p-2.5 rounded-lg bg-agy-surface/65 border border-white/[0.08] text-[11px] text-zinc-500">
            No user/assistant messages.
          </div>
        ) : (
          <div className="space-y-2">
            {chatMessages.map((m, idx) => (
              <div key={idx} className="rounded-lg border border-white/[0.08] bg-agy-surface/80 overflow-hidden">
                <div className="px-3 py-1 border-b border-white/[0.06] flex items-center justify-between bg-agy-surface">
                  <span className={`text-[10px] font-mono font-medium px-1.5 py-px rounded-full ${m.badgeCls}`}>
                    #{idx + 1} {m.badge}
                  </span>
                  <span className="text-[10px] font-mono text-zinc-500">
                    {m.readable.length.toLocaleString()} chars
                  </span>
                </div>
                <pre className="p-3 font-mono text-[11px] text-zinc-200 whitespace-pre-wrap break-words max-h-80 overflow-y-auto overscroll-contain">
                  {rawMode ? JSON.stringify(m.raw, null, 2) : m.readable}
                </pre>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

const compactNumber = new Intl.NumberFormat("en", { notation: "compact", maximumSignificantDigits: 3 });
const compact = (n?: number) => compactNumber.format(n ?? 0);
const seconds = (ms?: number) => ms == null ? "…" : (ms / 1000).toFixed(ms < 1000 ? 2 : 1) + "s";
const cacheColor = (pct: number) => pct >= 70 ? "bg-emerald-400" : pct >= 30 ? "bg-amber-400" : "bg-rose-400";

function cacheMetrics({ usage, status }: LlmRequestSummary) {
  const input = usage.inputTokens ?? 0;
  const cached = usage.cachedTokens ?? 0;
  // Match EFFECTIVE_INPUT_SQL for providers counting cache reads separately.
  const total = cached > input ? input + cached + (usage.cacheWriteTokens ?? 0) : input;
  const rate = total ? cached / total : 0;
  const cold = status === "completed" && total >= 20_000 && rate < 0.3;
  return { total, rate, cold };
}

function requestMetrics(request: LlmRequestSummary) {
  const { total, rate, cold } = cacheMetrics(request);
  const { usage } = request;
  return {
    cold,
    pct: rate * 100,
    cache: total ? Math.round(rate * 100) + "%" : "—",
    tokens: compact(total) + " in → " + compact(usage.outputTokens) + " out",
  };
}

const requestFilters = [
  ["all", "Tất cả"],
  ["error", "Lỗi"],
  ["cold", "Cold miss"],
  ["aborted", "Aborted"],
] as const;
type RequestFilter = typeof requestFilters[number][0];

function filterRequests(list: LlmRequestSummary[], filter: RequestFilter) {
  if (filter === "all") return list;
  return list.filter((r) => filter === "cold" ? cacheMetrics(r).cold : r.status === filter);
}

function RequestRow({ request: r, selected, onSelect }: {
  request: LlmRequestSummary;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  const metrics = requestMetrics(r);
  const model = r.actualModel || r.requestedModel || "Model chưa rõ";
  const status = [r.httpStatus, r.status].filter(Boolean).join(" ");
  return (
    <button type="button" aria-current={selected} onClick={() => onSelect(r.id)}
      className={`block w-full text-left tabular-nums px-3 py-2.5 space-y-1 transition-colors ${
        selected ? "bg-amber-500/15" : "hover:bg-agy-surface/80"
      }`}>
      <span className="flex items-center gap-2 text-xs">
        <span className="min-w-0 flex-1 truncate font-medium text-zinc-100" title={model}>
          <span className="text-zinc-400">#{r.stepIndex}</span> {model.split("/").pop() || model}
        </span>
        <VpnInfo vpn={r.vpn} compact />
        {metrics.cold || r.status === "error" ? (
          <span className="shrink-0 rounded-full bg-rose-400 px-1.5 py-px text-[10px] font-medium text-zinc-950" title={status}>
            {metrics.cold ? "Cold miss" : "Lỗi " + (r.httpStatus ?? "")}
          </span>
        ) : r.status === "aborted" ? (
          <span className="text-[11px] text-zinc-400" title={status}>Aborted</span>
        ) : (
          <span title={status} className={`size-1.5 shrink-0 rounded-full ${r.status === "completed" ? "bg-emerald-400" : "bg-amber-400"}`}>
            <span className="sr-only">{status}</span>
          </span>
        )}
        <span className="text-zinc-300">{seconds(r.durationMs)}</span>
      </span>
      <span className="flex items-center gap-2 text-[11px] text-zinc-400">
        <span aria-hidden className="h-1 w-10 shrink-0 overflow-hidden rounded-full bg-white/[0.10]">
          <span className={`block h-full ${cacheColor(metrics.pct)}`} style={{ width: metrics.pct + "%" }} />
        </span>
        <span className="truncate">{metrics.tokens} · cache {metrics.cache}</span>
      </span>
    </button>
  );
}

function RequestSummary({ detail, onToast }: { detail: LlmRequestDetail; onToast: NotifyFn }) {
  const metrics = requestMetrics(detail);
  const models = [...new Set([detail.requestedModel, detail.actualModel].filter(Boolean))];
  async function copyId(id: string) {
    try {
      await navigator.clipboard.writeText(id);
      onToast("Đã copy ID.", "success");
    } catch {
      onToast("Không copy được ID.", "error");
    }
  }
  return (
    <>
      <div className="break-words font-medium text-zinc-100">{models.join(" → ") || "Model chưa rõ"}</div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-zinc-300">
        <span>{seconds(detail.durationMs)}</span>
        <span className="inline-flex items-center gap-1.5">
          <span className={`size-1.5 rounded-full ${metrics.cache === "—" ? "bg-zinc-500" : cacheColor(metrics.pct)}`} />
          Cache {metrics.cache}
        </span>
        <span>{metrics.tokens}</span>
        <span>{detail.toolCallCount} tool calls</span>
        {detail.stopReason && <span className="break-all">Stop · {detail.stopReason}</span>}
      </div>
      {detail.error && <div className="break-words border-l-2 border-rose-400 pl-3 text-rose-300">{detail.error}</div>}
      <details className="border-y border-white/[0.06] py-2">
        <summary className="cursor-pointer py-1 font-medium text-zinc-300">Chi tiết kỹ thuật</summary>
        <div className="mt-2 space-y-1 break-all font-mono text-[11px] text-zinc-400">
          {([["Request ID", detail.id], ["Upstream Request ID", detail.upstreamRequestId], ["Turn ID", detail.turnId]] as const)
            .map(([label, id]) => (
              <div key={label}>
                {label} · {id ? (
                  <button type="button" className="min-h-8 text-left text-zinc-200 hover:text-amber-200"
                    title={`Copy ${label}`} onClick={() => void copyId(id)}>
                    {id} <Copy aria-hidden className="inline size-3" />
                  </button>
                ) : "—"}
              </div>
            ))}
          <div>Endpoint · {detail.provider} {detail.endpoint}</div>
          <div>Source · {detail.source} · {detail.status} {detail.httpStatus}</div>
          <div>TTFT · {seconds(detail.ttftMs)} · Cached tokens · {compact(detail.usage.cachedTokens)}</div>
          {(detail.providerId || detail.profileId) && (
            <div>Gateway · {detail.providerId ?? "—"}{detail.profileId && ` · profile ${detail.profileId}`}</div>
          )}
          {detail.upstreamOrigin && (
            <div>Upstream · {detail.upstreamOrigin}{detail.authHeaderMode && ` (${detail.authHeaderMode})`}</div>
          )}
          <VpnInfo vpn={detail.vpn} />
        </div>
      </details>
    </>
  );
}

function VpnInfo({ vpn, compact = false }: { vpn?: TurnVpnProbe; compact?: boolean }) {
  if (!vpn) return null;
  const ok = vpn.status === "Connected";
  if (compact) {
    const title = ["VPN", vpn.status, vpn.node, vpn.egressIp, vpn.protocol,
      vpn.latencyMs != null && seconds(vpn.latencyMs)].filter(Boolean).join(" · ");
    return (
      <span title={title} role="img" aria-label={title}>
        <Shield aria-hidden className={`size-3 ${ok ? "text-zinc-400" : "text-amber-300"}`} />
      </span>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-mono break-all rounded-lg border border-white/10 bg-agy-surface/60 p-3"
      title="IP và thời gian đo qua cùng VPN Gate của turn, không phải IP do provider xác nhận">
      <span className={ok ? "text-emerald-400" : "text-amber-300"}>VPN · {vpn.status}</span>
      <span className="text-zinc-200" title={vpn.nodeId}>{vpn.node}</span>
      {vpn.egressIp && <span className="text-zinc-100 select-text">{vpn.egressIp}</span>}
      {vpn.protocol && (
        <span className="text-zinc-400">{vpn.protocol} ({vpn.protocolSource === "observed" ? "kết nối đầu tiên" : "probe"})</span>
      )}
      {vpn.latencyMs != null && <span className="text-zinc-400">{seconds(vpn.latencyMs)}</span>}
      <span className="w-full text-zinc-400">
        {ok ? "IP và độ trễ đo qua gate của turn" : vpn.status === "Blocked"
          ? "Cấu hình gate bị chặn" : "Không xác minh được IP đầu ra"}
        {vpn.nodeId && ` · ${vpn.nodeId}`}
      </span>
    </span>
  );
}

function StatusBadge({ status, httpStatus }: { status: string; httpStatus?: number }) {
  const cls =
    status === "completed"
      ? "bg-emerald-400 text-zinc-950"
      : status === "error"
        ? "bg-rose-500 text-white"
        : "bg-amber-400 text-zinc-950";
  return (
    <span
      className={`inline-flex items-center gap-1.5 text-[10px] font-mono font-medium px-1.5 py-0.5 rounded-full ${cls}`}
    >
      <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
      {httpStatus ? `${httpStatus} ` : ""}
      {status}
    </span>
  );
}

export function LogInspectorModal({
  open,
  activeSessionId,
  target,
  onClose,
  onToast,
  embedded = false,
}: LogInspectorModalProps) {
  const [tab, setTab] = useState<"llm" | "events" | "trace">("llm");
  const logsId = useId();
  const detailId = useId();
  const clearTrigger = useRef<HTMLButtonElement>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearingLogs, setClearingLogs] = useState(false);
  useEffect(() => setConfirmClear(false), [open, tab]);
  const [scopeCurrentSession, setScopeCurrentSession] = useState(false);
  const [stats, setStats] = useState<LogsStatsResponse | null>(null);

  // LLM tab state
  const [llmList, setLlmList] = useState<LlmRequestSummary[]>([]);
  const [requestFilter, setRequestFilter] = useState<RequestFilter>("all");
  const requestFilterRef = useRef<RequestFilter>("all");
  const filteredRequests = filterRequests(llmList, requestFilter);
  const [selectedLlmId, setSelectedLlmId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<LlmRequestDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailSubTab, setDetailSubTab] = useState<DetailSubTab>("summary");
  const [copiedCurl, setCopiedCurl] = useState(false);

  // Events tab state
  const [events, setEvents] = useState<SystemLogEntry[]>([]);
  const [filterSub, setFilterSub] = useState("");
  const [filterLvl, setFilterLvl] = useState("");
  const [searchQ, setSearchQ] = useState("");
  const [corrFilter, setCorrFilter] = useState<CorrelationFilter | null>(null);
  const [liveTail, setLiveTail] = useState(true);
  const [droppedCount, setDroppedCount] = useState(0);

  // Trace tab state
  const [traceTurnId, setTraceTurnId] = useState<string | null>(null);
  const [traceData, setTraceData] = useState<TurnTraceResponse | null>(null);
  const [loadingTrace, setLoadingTrace] = useState(false);

  const selectedLlmIdRef = useRef<string | null>(null);
  const llmReqSeqRef = useRef(0);
  const traceReqSeqRef = useRef(0);

  const selectLlm = useCallback((id: string | null) => {
    selectedLlmIdRef.current = id;
    setSelectedLlmId(id);
    const seq = ++llmReqSeqRef.current;
    if (!id) {
      setSelectedDetail(null);
      setLoadingDetail(false);
      return;
    }
    setLoadingDetail(true);
    void api
      .getLlmRequestDetail(id)
      .then((res) => {
        if (llmReqSeqRef.current === seq) setSelectedDetail(res.request);
      })
      .catch(() => {
        if (llmReqSeqRef.current === seq) setSelectedDetail(null);
      })
      .finally(() => {
        if (llmReqSeqRef.current === seq) setLoadingDetail(false);
      });
  }, []);

  const reconcileSelection = useCallback((list: LlmRequestSummary[], filter: RequestFilter) => {
    const prev = selectedLlmIdRef.current;
    const matches = filterRequests(list, filter);
    if (prev && matches.some((r) => r.id === prev)) return;
    // On narrow screens opening a detail hides the filters and list.
    const next = window.matchMedia("(min-width: 768px)").matches ? matches[0]?.id ?? null : null;
    if (next !== prev) selectLlm(next);
  }, [selectLlm]);

  function changeFilter(filter: RequestFilter) {
    requestFilterRef.current = filter;
    setRequestFilter(filter);
    reconcileSelection(llmList, filter);
  }

  function inspectRequest(id: string) {
    requestFilterRef.current = "all";
    setRequestFilter("all");
    selectLlm(id);
    setTab("llm");
  }

  const selectTurnTrace = useCallback(
    (turnId: string, nextTab: "llm" | "events" | "trace" = "trace") => {
      setTraceTurnId(turnId);
      setTab(nextTab);
      const seq = ++traceReqSeqRef.current;
      setLoadingTrace(true);
      void api
        .getTurnTrace(turnId)
        .then((res) => {
          if (traceReqSeqRef.current === seq) setTraceData(res.trace);
        })
        .catch((err) => {
          if (traceReqSeqRef.current === seq) {
            onToast(err instanceof Error ? err.message : "Failed to load turn trace");
          }
        })
        .finally(() => {
          if (traceReqSeqRef.current === seq) setLoadingTrace(false);
        });
    },
    [onToast],
  );

  useEffect(() => {
    if (!open) return;
    if (target?.turnId) {
      selectTurnTrace(target.turnId, target.tab ?? "trace");
    } else if (target?.tab) {
      setTab(target.tab);
    }
  }, [open, target, selectTurnTrace]);

  const loadStatsAndLists = useCallback(async () => {
    const sid =
      corrFilter?.kind === "session"
        ? corrFilter.value
        : scopeCurrentSession && activeSessionId
          ? activeSessionId
          : undefined;
    const [statsRes, llmRes, evRes] = await Promise.all([
      api.logsStats(),
      api.listLlmRequests({ sessionId: scopeCurrentSession && activeSessionId ? activeSessionId : undefined, limit: 150 }),
      api.listLogEvents({
        sessionId: sid,
        traceId: corrFilter?.kind === "trace" ? corrFilter.value : undefined,
        turnId: corrFilter?.kind === "turn" ? corrFilter.value : undefined,
        llmRequestId: corrFilter?.kind === "llm" ? corrFilter.value : undefined,
        toolCallId: corrFilter?.kind === "tool" ? corrFilter.value : undefined,
        subsystem: filterSub || undefined,
        level: filterLvl || undefined,
        q: searchQ.trim() || undefined,
        limit: 150,
      }),
    ]);
    setStats(statsRes.stats);
    setLlmList(llmRes.requests);
    setEvents(evRes.entries);
    reconcileSelection(llmRes.requests, requestFilterRef.current);
  }, [scopeCurrentSession, activeSessionId, filterSub, filterLvl, searchQ, corrFilter, reconcileSelection]);

  useEffect(() => {
    if (!open) return;
    void loadStatsAndLists().catch((err) => {
      onToast(err instanceof Error ? err.message : "Failed to load logs");
    });
  }, [open, loadStatsAndLists, onToast]);

  // Live tail over /ws/logs
  useEffect(() => {
    if (!open || !liveTail) return;
    const ws = new WebSocket(buildWsUrl("/ws/logs"));
    ws.onmessage = (raw) => {
      try {
        const msg = JSON.parse(String(raw.data)) as
          | { type: "log_entry"; entry: SystemLogEntry }
          | { type: "logs_dropped"; count: number };
        if (msg.type === "logs_dropped") {
          setDroppedCount((c) => c + msg.count);
          return;
        }
        if (msg.type === "log_entry") {
          const e = msg.entry;
          if (scopeCurrentSession && activeSessionId && e.sessionId && e.sessionId !== activeSessionId) {
            return;
          }
          if (e.event === "vpn.egress" && e.turnId && e.data) {
            const vpn = e.data as unknown as TurnVpnProbe;
            setLlmList(prev => prev.map(r => r.turnId === e.turnId ? { ...r, vpn } : r));
            setSelectedDetail(prev => prev && prev.turnId === e.turnId ? { ...prev, vpn } : prev);
            setTraceData(prev => prev && prev.turnId === e.turnId && !prev.systemLogs.some(log => log.id === e.id)
              ? { ...prev, systemLogs: [...prev.systemLogs, e] } : prev);
          }
          if (corrFilter) {
            if (corrFilter.kind === "trace" && e.traceId !== corrFilter.value) return;
            if (corrFilter.kind === "turn" && e.turnId !== corrFilter.value) return;
            if (corrFilter.kind === "llm" && e.llmRequestId !== corrFilter.value) return;
            if (corrFilter.kind === "tool" && e.toolCallId !== corrFilter.value) return;
            if (corrFilter.kind === "session" && e.sessionId !== corrFilter.value) return;
          }
          if (filterSub && e.subsystem !== filterSub) return;
          if (filterLvl && e.level !== filterLvl) return;
          setEvents((prev) => [e, ...prev].slice(0, 300));
          if (e.subsystem === "llm" && (e.event === "llm.request.done" || e.event === "llm.request.error")) {
            void loadStatsAndLists();
          }
        }
      } catch {
        // ignore
      }
    };
    return () => ws.close();
  }, [open, liveTail, scopeCurrentSession, activeSessionId, filterSub, filterLvl, corrFilter, loadStatsAndLists]);

  const handleCopyCurl = () => {
    if (!selectedDetail) return;
    void navigator.clipboard.writeText(buildRedactedCurl(selectedDetail)).then(() => {
      setCopiedCurl(true);
      onToast("Đã copy redacted cURL.", "success");
      setTimeout(() => setCopiedCurl(false), 1500);
    });
  };

  const clearAllLogs = async () => {
    if (clearingLogs) return;
    setClearingLogs(true);
    setConfirmClear(false);
    clearTrigger.current?.focus();
    try {
      await api.clearLogs();
      selectLlm(null);
      setTraceTurnId(null);
      setTraceData(null);
      setTab((current) => current === "trace" ? "llm" : current);
      void loadStatsAndLists();
      onToast("Đã xóa toàn bộ logs.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to clear logs", "error");
    } finally {
      setClearingLogs(false);
    }
  };

  const content = (
    <>
        {/* Header */}
        <div
          className={
            embedded
              ? "px-3 sm:px-4 py-2 border-b border-white/[0.08] shrink-0"
              : "px-3 sm:px-4 py-2.5 sm:py-0 sm:min-h-12 border-b border-white/[0.08] flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2 sm:gap-3 shrink-0"
          }
        >
          {!embedded && (
          <div className="flex items-center justify-between gap-2 min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100 min-w-0">
              <ScrollText aria-hidden="true" className="w-4 h-4 text-amber-400 shrink-0" />
              <span className="truncate">Observability & LLM Wire Inspector</span>
            </div>
            <Button
              size="icon-md"
              onClick={onClose}
              aria-label="Close logs inspector"
              className="shrink-0 lg:hidden"
            >
              <X aria-hidden="true" className="w-5 h-5 sm:w-4 sm:h-4" />
            </Button>
          </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 sm:gap-3 flex-1 min-w-0 overflow-x-auto overscroll-contain scrollbar-none">
            <SlidingTabList
              role="tablist"
              onKeyDown={handleTabListKeyDown}
              aria-label="Log inspector views"
              activeKey={tab}
              indicatorClassName={
                tab === "trace"
                  ? "rounded-full bg-amber-500/20 transition-colors duration-200"
                  : "rounded-full bg-agy-elevated transition-colors duration-200"
              }
              className="flex items-center gap-1 bg-agy-surface p-0.5 rounded-full border border-white/[0.08] shrink-0"
            >
              <Button
                variant="bare"
                size="auto"
                role="tab"
                id={`${logsId}-tab-llm`}
                aria-controls={`${logsId}-panel-llm`}
                tabIndex={tab === "llm" ? 0 : -1}
                aria-selected={tab === "llm"}
                onClick={() => setTab("llm")}
                className={`min-h-9 sm:min-h-0 px-2.5 py-1.5 sm:py-1 text-xs ${
                  tab === "llm" ? "text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                LLM Requests ({llmList.length})
              </Button>
              <Button
                variant="bare"
                size="auto"
                role="tab"
                id={`${logsId}-tab-events`}
                aria-controls={`${logsId}-panel-events`}
                tabIndex={tab === "events" ? 0 : -1}
                aria-selected={tab === "events"}
                onClick={() => setTab("events")}
                className={`min-h-9 sm:min-h-0 px-2.5 py-1.5 sm:py-1 text-xs ${
                  tab === "events" ? "text-zinc-100" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                System Events
              </Button>
              {traceTurnId && (
                <Button
                  variant="bare"
                  size="auto"
                  role="tab"
                  id={`${logsId}-tab-trace`}
                  aria-controls={`${logsId}-panel-trace`}
                  tabIndex={tab === "trace" ? 0 : -1}
                  aria-selected={tab === "trace"}
                  onClick={() => setTab("trace")}
                  className={`min-h-9 sm:min-h-0 px-2.5 py-1.5 sm:py-1 text-xs ${
                    tab === "trace" ? "text-amber-200" : "text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  Turn Trace
                </Button>
              )}
            </SlidingTabList>

            <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
              {stats && (
                <div className="tabular-nums hidden xl:flex items-center gap-3 text-[11px] text-zinc-400">
                  {stats.cacheHitRate !== null && (
                    <span
                      title={`Tổng cache: ${stats.totalCachedTokens.toLocaleString()} / ${stats.totalInputTokens.toLocaleString()} • Hôm nay: ${stats.todayCacheHitRate !== null ? `${stats.todayCacheHitRate}% (${stats.todayCachedTokens.toLocaleString()} / ${stats.todayInputTokens.toLocaleString()})` : "n/a"}`}
                      className="inline-flex items-center gap-1.5"
                    >
                      <span className={`size-1.5 rounded-full ${cacheColor(stats.cacheHitRate)}`} />
                      Cache {stats.cacheHitRate}%
                      {stats.todayCacheHitRate !== null ? ` (24h ${stats.todayCacheHitRate}%)` : ""}
                    </span>
                  )}
                  {stats.coldMissCount > 0 && (
                    <span
                      title="Số request hoàn tất có >= 20k input tokens nhưng cache hit < 30%"
                      className="inline-flex items-center gap-1.5"
                    >
                      <span className="size-1.5 rounded-full bg-rose-400" />
                      {stats.coldMissCount} cold miss{stats.coldMissCount > 1 ? "es" : ""}
                    </span>
                  )}
                </div>
              )}

              {activeSessionId && (
                <label className="min-h-9 sm:min-h-0 px-1.5 sm:px-0 flex items-center gap-1.5 text-xs text-zinc-400 cursor-pointer select-none whitespace-nowrap">
                  <input
                    type="checkbox"
                    checked={scopeCurrentSession}
                    onChange={(e) => setScopeCurrentSession(e.target.checked)}
                    className="accent-amber-400 w-4 h-4 sm:w-3.5 sm:h-3.5"
                  />
                  <span>Current session</span>
                </label>
              )}

              {activeSessionId && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void api
                      .exportSessionJsonl(activeSessionId)
                      .then(() => onToast("Đã xuất file JSONL.", "success"))
                      .catch((err) =>
                        onToast(err instanceof Error ? err.message : "Export failed", "error"),
                      );
                  }}
                  title="Export active session as AGY-style JSONL"
                  aria-label="Export active session as JSONL"
                >
                  <Download aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                  <span className="hidden sm:inline">JSONL</span>
                </Button>
              )}

              <Button
                size="icon-sm"
                variant="secondary"
                onClick={() => void loadStatsAndLists()}
                title={stats ? `Refresh logs · ${stats.llmRequestsCount} reqs • ${stats.blobsCount} blobs (${formatBytes(stats.totalBlobBytes)})` : "Refresh logs"}
                aria-label="Refresh logs"
              >
                <RefreshCw aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              </Button>

              <Button
                variant="bare"
                size="icon-sm"
                ref={clearTrigger}
                aria-disabled={clearingLogs}
                onClick={() => { if (!clearingLogs) setConfirmClear(true); }}
                title="Clear all logs"
                aria-label="Clear all logs"
                className="bg-agy-surface border border-white/[0.08] text-zinc-400 hover:bg-rose-500/20 hover:text-rose-300"
              >
                <Trash2 aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              </Button>

              {!embedded && (
                <Button
                  size="icon-sm"
                  onClick={onClose}
                  aria-label="Close logs inspector"
                  className="hidden shrink-0 lg:inline-flex"
                >
                  <X aria-hidden="true" className="w-4 h-4" />
                </Button>
              )}
            </div>
          </div>
        </div>
        {confirmClear && (
          <InlineConfirm
            className="mx-3 my-2 shrink-0"
            danger
            message="Xoá toàn bộ logs của tất cả phiên?"
            confirmLabel="Xoá logs"
            onConfirm={() => void clearAllLogs()}
            onCancel={() => {
              setConfirmClear(false);
              clearTrigger.current?.focus();
            }}
          />
        )}

        {/* TAB 1: LLM Requests Inspector */}
        {tab === "llm" && (
          <div role="tabpanel" id={`${logsId}-panel-${tab}`} aria-labelledby={`${logsId}-tab-${tab}`} className="flex-1 min-h-0 flex overflow-hidden">
            {/* Left list */}
            <div className={`w-full md:w-80 shrink-0 border-r border-white/[0.08] overflow-y-auto overscroll-contain divide-y divide-white/[0.06] ${selectedLlmId ? "hidden md:block" : "block"}`}>
              <div className="sticky top-0 z-10 bg-agy-sidebar p-1.5">
                <div onKeyDown={handleTabListKeyDown}
                  className="min-w-0 overflow-hidden rounded-full border border-white/[0.06] bg-agy-sidebar">
                  <TabRail role="tablist" ariaLabel="Lọc request" centerKey={requestFilter}
                    fadeFrom="from-agy-sidebar" className="gap-0.5 p-1">
                    {requestFilters.map(([key, label]) => (
                      <Button key={key} role="tab" variant="bare" size="auto"
                        tabIndex={requestFilter === key ? 0 : -1}
                        aria-selected={requestFilter === key}
                        onClick={() => changeFilter(key)}
                        className={`min-h-9 shrink-0 gap-1 px-2 py-1.5 text-[11px] sm:min-h-0 ${
                          requestFilter === key
                            ? "text-zinc-100"
                            : "text-zinc-400 hover:bg-white/[0.03] hover:text-zinc-200"
                        }`}>
                        {label}
                        <span className="rounded-full bg-zinc-700 px-1.5 py-px font-mono text-[10px] font-medium tabular-nums text-zinc-100">
                          {filterRequests(llmList, key).length}
                        </span>
                      </Button>
                    ))}
                  </TabRail>
                </div>
              </div>
              {llmList.length === 0 ? (
                <div className="p-6 text-center text-xs text-zinc-500 space-y-2.5">
                  <div>
                    {scopeCurrentSession && stats && stats.llmRequestsCount > 0
                      ? `Phiên hiện tại chưa có request nào (có ${stats.llmRequestsCount} request ở các phiên khác).`
                      : "Chưa có LLM wire request nào. Gửi 1 prompt để bắt toàn bộ HTTP request/response tới gateway."}
                  </div>
                  {scopeCurrentSession && stats && stats.llmRequestsCount > 0 && (
                    <Button
                      variant="bare"
                      size="sm"
                      onClick={() => setScopeCurrentSession(false)}
                      className="bg-amber-500/15 border border-amber-400/30 text-amber-200 hover:bg-amber-500/25"
                    >
                      Hiện tất cả phiên ({stats.llmRequestsCount})
                    </Button>
                  )}
                </div>
              ) : !filteredRequests.length ? (
                <p role="status" className="p-6 text-center text-xs text-zinc-400">Không có request khớp bộ lọc.</p>
              ) : (
                filteredRequests.map((r) => (
                  <RequestRow key={r.id} request={r} selected={r.id === selectedLlmId} onSelect={selectLlm} />
                ))
              )}
            </div>

            {/* Right detail */}
            <div className={`flex-1 min-w-0 flex flex-col overflow-hidden ${selectedLlmId ? "flex" : "hidden md:flex"}`}>
              {!selectedLlmId ? (
                <div className="flex-1 flex items-center justify-center text-xs text-zinc-500">
                  Chọn một LLM request bên trái để xem chi tiết.
                </div>
              ) : loadingDetail ? (
                <div className="flex-1 flex items-center justify-center gap-2 text-xs text-zinc-400">
                  <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin text-amber-400" />
                  <span>Loading compressed blobs…</span>
                </div>
              ) : !selectedDetail ? (
                <div className="flex-1 flex items-center justify-center text-xs text-zinc-500">
                  <Button size="sm" className="md:hidden" onClick={() => selectLlm(null)}>← Back</Button>
                  Không tải được chi tiết request.
                </div>
              ) : (
                <>
                  <div className="px-3 sm:px-4 py-2 border-b border-white/[0.08] flex flex-wrap items-center justify-between gap-2 bg-agy-sidebar/70 shrink-0">
                    <div className="flex items-center gap-1.5 overflow-x-auto overscroll-contain scrollbar-none">
                      <Button
                        variant="bare"
                        size="sm"
                        onClick={() => selectLlm(null)}
                        className="md:hidden bg-white/[0.07] text-zinc-300 hover:text-white shrink-0"
                      >
                        ← Back
                      </Button>
                      <SlidingTabList
                        role="tablist"
                        onKeyDown={handleTabListKeyDown}
                        aria-label="Request detail views"
                        activeKey={detailSubTab}
                        indicatorClassName="rounded-full bg-agy-elevated"
                        className="inline-flex items-center gap-1.5 shrink-0"
                      >
                        {(["summary", "input", "output", "raw"] as DetailSubTab[]).map((st) => {
                          const toolsN = selectedDetail.tools?.length ?? 0;
                          const msgsN = selectedDetail.messages?.length ?? 0;
                          const outCallsN = selectedDetail.response?.toolCalls?.length ?? 0;
                          const label =
                            st === "input"
                              ? `Input (${toolsN} tools · ${msgsN} msgs)`
                              : st === "output"
                                ? `Output${outCallsN > 0 ? ` (${outCallsN} calls)` : ""}`
                                : st === "raw"
                                  ? "Raw JSON"
                                  : "Summary";
                          return (
                            <Button
                              key={st}
                              variant="bare"
                              size="auto"
                              role="tab"
                              id={`${detailId}-tab-${st}`}
                              aria-controls={`${detailId}-panel-${st}`}
                              tabIndex={detailSubTab === st ? 0 : -1}
                              aria-selected={detailSubTab === st}
                              onClick={() => setDetailSubTab(st)}
                              className={`min-h-9 sm:min-h-0 px-2.5 py-1.5 sm:py-1 text-xs shrink-0 ${
                                detailSubTab === st
                                  ? "text-zinc-100"
                                  : "text-zinc-400 hover:text-zinc-200"
                              }`}
                            >
                              {label}
                            </Button>
                          );
                        })}
                      </SlidingTabList>
                    </div>
                    <Button size="sm" variant="secondary" onClick={handleCopyCurl} className="gap-1">
                      {copiedCurl ? (
                        <>
                          <Check aria-hidden="true" className="w-3 h-3 text-emerald-400" />
                          <span className="text-emerald-400">Copied cURL</span>
                        </>
                      ) : (
                        <>
                          <Copy aria-hidden="true" className="w-3 h-3" />
                          <span>Copy redacted cURL</span>
                        </>
                      )}
                    </Button>
                  </div>

                  <div role="tabpanel" id={`${detailId}-panel-${detailSubTab}`} aria-labelledby={`${detailId}-tab-${detailSubTab}`} className="tabular-nums flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 space-y-4 text-xs">
                    {detailSubTab === "summary" && (
                      <div className="space-y-3">
                        <RequestSummary key={selectedDetail.id} onToast={onToast} detail={{
                          ...selectedDetail,
                          vpn: selectedDetail.vpn ?? llmList.find((r) => r.id === selectedDetail.id)?.vpn,
                        }} />
                        {selectedDetail.params && Object.keys(selectedDetail.params).length > 0 && (
                          <div>
                            <div className="text-[11px] font-semibold text-zinc-400 mb-1">
                              All Request Parameters
                            </div>
                            <pre className="p-3 rounded-lg bg-agy-surface border border-white/[0.08] font-mono text-[11px] text-zinc-300 overflow-x-auto overscroll-contain">
                              {JSON.stringify(selectedDetail.params, null, 2)}
                            </pre>
                          </div>
                        )}

                        {selectedDetail.requestHeaders &&
                          Object.keys(selectedDetail.requestHeaders).length > 0 && (
                            <div>
                              <div className="text-[11px] font-semibold text-zinc-400 mb-1">
                                Request Headers (Redacted)
                              </div>
                              <pre className="p-3 rounded-lg bg-agy-surface border border-white/[0.08] font-mono text-[11px] text-zinc-400 overflow-x-auto overscroll-contain">
                                {JSON.stringify(selectedDetail.requestHeaders, null, 2)}
                              </pre>
                            </div>
                          )}
                      </div>
                    )}

                    {detailSubTab === "input" && (
                      <InputInspectorSection detail={selectedDetail} />
                    )}

                    {detailSubTab === "output" && (
                      <div className="space-y-4">
                        {selectedDetail.response?.thinking && (
                          <div>
                            <div className="text-[11px] font-semibold text-amber-300 mb-1">Thinking</div>
                            <pre className="p-3 rounded-lg bg-agy-surface border border-white/[0.08] font-mono text-[11px] text-zinc-300 whitespace-pre-wrap break-words max-h-72 overflow-y-auto overscroll-contain">
                              {selectedDetail.response.thinking}
                            </pre>
                          </div>
                        )}

                        {selectedDetail.response?.text && (
                          <div>
                            <div className="text-[11px] font-semibold text-zinc-200 mb-1">Text Output</div>
                            <pre className="p-3 rounded-lg bg-agy-surface border border-white/[0.08] font-mono text-[11px] text-zinc-200 whitespace-pre-wrap break-words max-h-96 overflow-y-auto overscroll-contain">
                              {selectedDetail.response.text}
                            </pre>
                          </div>
                        )}

                        {selectedDetail.response?.toolCalls && selectedDetail.response.toolCalls.length > 0 && (
                          <div>
                            <div className="text-[11px] font-semibold text-coastal-300 mb-1">
                              Tool Calls ({selectedDetail.response.toolCalls.length})
                            </div>
                            <pre className="p-3 rounded-lg bg-agy-surface border border-white/[0.08] font-mono text-[11px] text-zinc-300 whitespace-pre-wrap break-words">
                              {JSON.stringify(selectedDetail.response.toolCalls, null, 2)}
                            </pre>
                          </div>
                        )}

                        {selectedDetail.response?.rawErrorBody && (
                          <div>
                            <div className="text-[11px] font-semibold text-rose-300 mb-1">Raw Error Body</div>
                            <pre className="p-3 rounded-lg bg-rose-950/30 border border-rose-500/30 font-mono text-[11px] text-rose-200 whitespace-pre-wrap break-words">
                              {selectedDetail.response.rawErrorBody}
                            </pre>
                          </div>
                        )}
                      </div>
                    )}

                    {detailSubTab === "raw" && (
                      <pre className="p-3 rounded-lg bg-agy-surface border border-white/[0.08] font-mono text-[11px] text-zinc-300 whitespace-pre-wrap break-words">
                        {JSON.stringify(selectedDetail, null, 2)}
                      </pre>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}

        {/* TAB 2: System Events Stream */}
        {tab === "events" && (
          <div role="tabpanel" id={`${logsId}-panel-${tab}`} aria-labelledby={`${logsId}-tab-${tab}`} className="flex-1 min-h-0 flex flex-col overflow-hidden">
            <div className="px-3 sm:px-4 py-2 border-b border-white/[0.08] flex flex-wrap items-center gap-2 bg-agy-sidebar/70 shrink-0">
              <div className="relative">
                <select
                  aria-label="Filter subsystem"
                  value={filterSub}
                  onChange={(e) => setFilterSub(e.target.value)}
                  className="min-h-9 sm:min-h-0 appearance-none bg-agy-code border border-white/[0.08] rounded-lg pl-2.5 pr-7 py-1.5 sm:py-1 text-xs text-zinc-200 cursor-pointer focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 [color-scheme:dark]"
                >
                  <option value="">All subsystems</option>
                  {SUBSYSTEMS.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
                <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-500" />
              </div>

              <div className="relative">
                <select
                  aria-label="Filter log level"
                  value={filterLvl}
                  onChange={(e) => setFilterLvl(e.target.value)}
                  className="min-h-9 sm:min-h-0 appearance-none bg-agy-code border border-white/[0.08] rounded-lg pl-2.5 pr-7 py-1.5 sm:py-1 text-xs text-zinc-200 cursor-pointer focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 [color-scheme:dark]"
                >
                  <option value="">All levels</option>
                  {LEVELS.map((l) => (
                    <option key={l} value={l}>
                      {l}
                    </option>
                  ))}
                </select>
                <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-500" />
              </div>

              <input
                aria-label="Search events"
                spellCheck={false}
                autoComplete="off"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                placeholder="Filter event, summary, or trace/turn/llm/session ID…"
                className="min-h-9 sm:min-h-0 flex-1 min-w-48 bg-agy-code border border-white/[0.08] rounded-lg px-2.5 py-1.5 sm:py-1 text-xs text-zinc-200 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
              />

              {corrFilter && (
                <span
                  className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] font-mono ${correlationColor(corrFilter.value)}`}
                >
                  <span>
                    {corrFilter.kind}:{shortCorrelationId(corrFilter.value)}
                  </span>
                  <Button
                    variant="bare"
                    size="icon-xs"
                    onClick={() => setCorrFilter(null)}
                    title="Clear correlation filter"
                    aria-label="Clear correlation filter"
                    className="hover:text-white"
                  >
                    <X aria-hidden="true" className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                  </Button>
                </span>
              )}

              <Button
                variant="bare"
                size="sm"
                onClick={() => setLiveTail((v) => !v)}
                className={`gap-1 border transition-colors ${
                  liveTail
                    ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-300"
                    : "border-white/[0.08] bg-agy-surface text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {liveTail ? <Pause aria-hidden="true" className="w-3 h-3" /> : <Play aria-hidden="true" className="w-3 h-3" />}
                <span>{liveTail ? "Live" : "Paused"}</span>
              </Button>

              {droppedCount > 0 && (
                <span className="text-[11px] font-mono text-amber-300">
                  dropped: {droppedCount}
                </span>
              )}
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain divide-y divide-white/[0.05] font-mono text-xs">
              {events.length === 0 ? (
                <div className="p-8 text-center text-zinc-500">No log events match current filters.</div>
              ) : (
                events.map((ev) => {
                  const lvlCls =
                    ev.level === "error"
                      ? "text-rose-400"
                      : ev.level === "warn"
                        ? "text-amber-300"
                        : ev.level === "debug"
                          ? "text-zinc-500"
                          : "text-coastal-300";
                  const primaryGroupId = ev.traceId ?? ev.turnId;
                  const primaryGroupKind: "trace" | "turn" = ev.traceId ? "trace" : "turn";
                  const isHighlighted =
                    corrFilter !== null &&
                    ((corrFilter.kind === "trace" && ev.traceId === corrFilter.value) ||
                      (corrFilter.kind === "turn" && ev.turnId === corrFilter.value) ||
                      (corrFilter.kind === "llm" && ev.llmRequestId === corrFilter.value) ||
                      (corrFilter.kind === "tool" && ev.toolCallId === corrFilter.value) ||
                      (corrFilter.kind === "session" && ev.sessionId === corrFilter.value));

                  return (
                    <div
                      key={ev.id}
                      className={`px-3 sm:px-4 py-2 hover:bg-agy-surface/65 flex flex-col gap-1 transition-colors ${
                        isHighlighted ? "bg-amber-500/[0.07]" : ""
                      }`}
                    >
                      <div className="flex flex-wrap sm:flex-nowrap items-start gap-x-2 gap-y-1">
                        <span className="text-[10.5px] text-zinc-500 shrink-0 w-16 tabular-nums">
                          {new Date(ev.ts).toLocaleTimeString()}
                        </span>
                        <span className={`text-[10px] uppercase w-11 shrink-0 ${lvlCls}`}>
                          {ev.level}
                        </span>
                        <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono shrink-0">
                          {ev.subsystem}
                        </span>
                        <span className="text-[11px] text-amber-300/90 shrink-0">{ev.event}</span>
                        <span className="text-[11.5px] text-zinc-200 flex-1 min-w-[200px] sm:min-w-0 break-words">
                          {ev.summary}
                        </span>
                        {ev.durationMs != null && (
                          <span className="text-[10px] text-zinc-500 shrink-0 tabular-nums">
                            {ev.durationMs}ms
                          </span>
                        )}
                      </div>

                      {(primaryGroupId || ev.llmRequestId || ev.toolCallId || ev.sessionId) && (
                        <div className="pl-0 sm:pl-[124px] flex flex-wrap items-center gap-1.5">
                          {primaryGroupId && (
                            <Button
                              variant="bare"
                              size="auto"
                              onClick={() =>
                                setCorrFilter((curr) =>
                                  curr?.kind === primaryGroupKind && curr.value === primaryGroupId
                                    ? null
                                    : { kind: primaryGroupKind, value: primaryGroupId },
                                )
                              }
                              title={`Filter all events with ${primaryGroupKind} ID: ${primaryGroupId}`}
                              className={`min-h-8 sm:min-h-0 px-2 py-1 sm:px-1.5 sm:py-px text-[10px] border hover:opacity-90 ${correlationColor(primaryGroupId)}`}
                            >
                              {primaryGroupKind}:{shortCorrelationId(primaryGroupId)}
                            </Button>
                          )}

                          {ev.llmRequestId && (
                            <Button
                              variant="bare"
                              size="auto"
                              onClick={() =>
                                setCorrFilter((curr) =>
                                  curr?.kind === "llm" && curr.value === ev.llmRequestId
                                    ? null
                                    : { kind: "llm", value: ev.llmRequestId! },
                                )
                              }
                              title={`Filter events for LLM Request: ${ev.llmRequestId}`}
                              className="min-h-8 sm:min-h-0 px-2 py-1 sm:px-1.5 sm:py-px text-[10px] border bg-agy-surface border-white/[0.1] text-zinc-300 hover:text-white hover:border-amber-400/40"
                            >
                              llm:{shortCorrelationId(ev.llmRequestId)}
                            </Button>
                          )}

                          {ev.toolCallId && (
                            <Button
                              variant="bare"
                              size="auto"
                              onClick={() =>
                                setCorrFilter((curr) =>
                                  curr?.kind === "tool" && curr.value === ev.toolCallId
                                    ? null
                                    : { kind: "tool", value: ev.toolCallId! },
                                )
                              }
                              title={`Filter events for Tool Call: ${ev.toolCallId}`}
                              className="min-h-8 sm:min-h-0 px-2 py-1 sm:px-1.5 sm:py-px text-[10px] border bg-agy-surface border-white/[0.1] text-amber-300/90 hover:border-amber-400/40"
                            >
                              tool:{shortCorrelationId(ev.toolCallId)}
                            </Button>
                          )}

                          {ev.sessionId && !scopeCurrentSession && (
                            <Button
                              variant="bare"
                              size="auto"
                              onClick={() =>
                                setCorrFilter((curr) =>
                                  curr?.kind === "session" && curr.value === ev.sessionId
                                    ? null
                                    : { kind: "session", value: ev.sessionId! },
                                )
                              }
                              title={`Filter events for Session: ${ev.sessionId}`}
                              className="min-h-8 sm:min-h-0 px-2 py-1 sm:px-1.5 sm:py-px text-[10px] border bg-agy-code border-white/[0.07] text-zinc-400 hover:text-zinc-200 hover:border-white/[0.18]"
                            >
                              sess:{shortCorrelationId(ev.sessionId)}
                            </Button>
                          )}

                          {ev.llmRequestId && (
                            <Button
                              variant="bare"
                              size="auto"
                              onClick={() => {
                                inspectRequest(ev.llmRequestId!);
                              }}
                              className="min-h-8 sm:min-h-0 px-1.5 py-1 sm:p-0 text-[10px] text-amber-400 hover:underline ml-1"
                            >
                              inspect LLM →
                            </Button>
                          )}

                          {ev.turnId && (
                            <Button
                              variant="bare"
                              size="auto"
                              onClick={() => selectTurnTrace(ev.turnId!)}
                              className="min-h-8 sm:min-h-0 px-1.5 py-1 sm:p-0 text-[10px] text-zinc-400 hover:text-amber-300 hover:underline ml-1"
                            >
                              turn trace →
                            </Button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* TAB 3: Turn Trace */}
        {tab === "trace" && (
          <div role="tabpanel" id={`${logsId}-panel-${tab}`} aria-labelledby={`${logsId}-tab-${tab}`} className="tabular-nums flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 space-y-5">
            {loadingTrace ? (
              <div className="py-12 flex items-center justify-center gap-2 text-xs text-zinc-400">
                <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin text-amber-400" />
                <span>Loading unified turn trace…</span>
              </div>
            ) : !traceData ? (
              <div className="py-12 text-center text-xs text-zinc-500">No trace data found.</div>
            ) : (
              <>
                <VpnInfo vpn={traceData.llmRequests.find(r => r.vpn)?.vpn ??
                  (traceData.systemLogs.find(log => log.event === "vpn.egress")?.data as unknown as TurnVpnProbe | undefined)} />
                <div className="space-y-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
                    <Activity aria-hidden="true" className="w-4 h-4 text-amber-400" />
                    <span>LLM Wire Requests ({traceData.llmRequests.length})</span>
                  </div>
                  {traceData.llmRequests.length === 0 ? (
                    <p className="text-xs text-zinc-500">No LLM requests recorded for this turn.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {traceData.llmRequests.map((r) => (
                        <button type="button"
                          key={r.id}
                          onClick={() => {
                            inspectRequest(r.id);
                          }}
                          className="w-full text-left tabular-nums p-2.5 rounded-lg bg-agy-surface/80 hover:bg-white/[0.05] border border-white/[0.08] cursor-pointer flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 sm:gap-3 text-xs font-mono"
                        >
                          <span className="min-w-0">
                            <span className="text-amber-300">Step #{r.stepIndex}</span>{" "}
                            <span className="text-zinc-100">{r.actualModel ?? r.requestedModel ?? r.endpoint}</span>{" "}
                            <span className="text-zinc-500">({r.provider} {r.endpoint})</span>
                          </span>
                          <span className="flex flex-wrap items-center gap-x-3 gap-y-1 shrink-0 text-[11px] text-zinc-400">
                            <span>
                              {requestMetrics(r).tokens} · cache {requestMetrics(r).cache}
                            </span>
                            {r.ttftMs != null && <span>ttft {seconds(r.ttftMs)}</span>}
                            {r.durationMs != null && <span>{seconds(r.durationMs)}</span>}
                            <StatusBadge status={r.status} httpStatus={r.httpStatus} />
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
                    <Wrench aria-hidden="true" className="w-4 h-4 text-coastal-400" />
                    <span>Tool Executions ({traceData.toolExecutions.length})</span>
                  </div>
                  {traceData.toolExecutions.length === 0 ? (
                    <p className="text-xs text-zinc-500">No tool executions in this turn.</p>
                  ) : (
                    <div className="space-y-2">
                      {traceData.toolExecutions.map((t) => (
                        <div
                          key={t.id}
                          className="p-3 rounded-lg bg-agy-surface/75 border border-white/[0.08] space-y-1.5 text-xs font-mono"
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-coastal-300 font-medium">{t.toolName}</span>
                            <span className="text-[11px] text-zinc-500">
                              {t.durationMs != null ? `${t.durationMs}ms` : ""} {t.isError ? "• ERROR" : ""}
                            </span>
                          </div>
                          <pre className="p-2 rounded bg-agy-code text-[11px] text-zinc-400 whitespace-pre-wrap break-words max-h-40 overflow-y-auto overscroll-contain">
                            {JSON.stringify(t.fullInput ?? t.inputPreview ?? {}, null, 2)}
                          </pre>
                          {(t.fullOutput !== undefined || t.outputPreview) && (
                            <pre className="p-2 rounded bg-agy-code text-[11px] text-zinc-300 whitespace-pre-wrap break-words max-h-56 overflow-y-auto overscroll-contain">
                              {typeof (t.fullOutput ?? t.outputPreview) === "string"
                                ? String(t.fullOutput ?? t.outputPreview)
                                : JSON.stringify(t.fullOutput ?? t.outputPreview, null, 2)}
                            </pre>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-zinc-200">
                    Turn Events ({traceData.systemLogs.length})
                  </div>
                  <div className="rounded-lg border border-white/[0.08] divide-y divide-white/[0.06] font-mono text-[11px]">
                    {traceData.systemLogs.map((ev) => (
                      <div key={ev.id} className="px-3 py-1.5 flex flex-wrap sm:flex-nowrap items-center gap-x-2 gap-y-0.5">
                        <span className="text-zinc-500 shrink-0">
                          {new Date(ev.ts).toLocaleTimeString()}
                        </span>
                        <span className="text-amber-300 shrink-0">{ev.event}</span>
                        <span className="text-zinc-300 min-w-0 break-words sm:truncate">{ev.summary}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>
        )}
    </>
  );

  if (embedded) {
    return <div className="flex flex-col flex-1 min-h-0 overflow-hidden">{content}</div>;
  }

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="Observability & LLM Wire Inspector"
      mobileSize="full"
      panelClassName="sm:max-w-6xl sm:h-[86vh] bg-agy-canvas border border-white/[0.09] shadow-[0_24px_64px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
    >
      {content}
    </ModalShell>
  );
}
