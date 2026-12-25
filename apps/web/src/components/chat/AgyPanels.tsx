import type {
  AgyNativeArtifact,
  AgyPendingElicitation,
  AgySessionRuntimeState,
  StoredPermissionEvent,
} from "@studio/protocol";
import {
  Bot,
  ChevronDown,
  Clock,
  ExternalLink,
  FileCode2,
  FileText,
  HelpCircle,
  Image as ImageIcon,
  Loader2,
  ShieldAlert,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { useEffect, useId, useState } from "react";
import { api } from "../../lib/api";
import { cn } from "../../lib/cn";
import { MarkdownView } from "../MarkdownView";
import { ModalShell } from "../ModalShell";
import { Button } from "../ui/Button";
import { MenuCollapse } from "../ui/MenuCollapse";

function formatPermissionDisplay(permission: StoredPermissionEvent): {
  toolLabel: string;
  detail: string;
} {
  if (permission.summary) {
    try {
      const parsed = JSON.parse(permission.summary) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const summaryTitle =
          typeof rec.toolSummary === "string" && rec.toolSummary.trim()
            ? rec.toolSummary.trim()
            : typeof rec.summary === "string" && rec.summary.trim()
              ? rec.summary.trim()
              : null;
        const cmd =
          typeof rec.CommandLine === "string"
            ? rec.CommandLine
            : typeof rec.command === "string"
              ? rec.command
              : typeof rec.cmd === "string"
                ? rec.cmd
                : null;
        if (cmd) {
          return { toolLabel: summaryTitle || permission.toolName, detail: cmd };
        }
        const pathVal =
          typeof rec.Path === "string"
            ? rec.Path
            : typeof rec.TargetFile === "string"
              ? rec.TargetFile
              : typeof rec.file_path === "string"
                ? rec.file_path
                : typeof rec.path === "string"
                  ? rec.path
                  : null;
        if (pathVal) {
          return { toolLabel: summaryTitle || permission.toolName, detail: pathVal };
        }
      }
    } catch {
      // summary is plain text (command/path)
    }
  }
  return { toolLabel: permission.toolName, detail: permission.summary };
}

export function AgyPermissionCard({
  permission,
  onRespond,
}: {
  permission: StoredPermissionEvent;
  onRespond?: (requestId: string, optionId: string, allow: boolean) => void;
}) {
  const [submitting, setSubmitting] = useState(false);

  if (permission.decision === "allowed" || permission.decision === "auto_allowed") {
    return null;
  }

  if (permission.decision !== "pending") {
    return (
      <span className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-1 rounded-full bg-rose-500 font-medium text-white">
        <X aria-hidden="true" className="w-3 h-3" />
        <span className="truncate max-w-[260px]">{permission.toolName}</span>
        <span className="opacity-75">· {permission.decision}</span>
      </span>
    );
  }

  const options =
    permission.options && permission.options.length > 0
      ? permission.options
      : [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ];
  const { toolLabel, detail } = formatPermissionDisplay(permission);

  return (
    <div className="w-full rounded-xl bg-agy-surface border border-amber-400/30 p-3 space-y-2.5 shadow-sm">
      <div className="flex items-start gap-2">
        <ShieldAlert aria-hidden="true" className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-zinc-100">
            Antigravity yêu cầu quyền thực thi:{" "}
            <span className="font-mono text-amber-200">{toolLabel}</span>
          </div>
          {detail && (
            <pre className="mt-1.5 text-[11px] font-mono text-zinc-300 bg-agy-code border border-white/[0.06] rounded-lg px-2.5 py-2 overflow-x-auto overscroll-contain max-h-32 whitespace-pre-wrap break-all">
              {detail}
            </pre>
          )}
        </div>
      </div>

      {onRespond && (
        <div className="flex flex-wrap items-center gap-1.5 pl-6">
          {options.map((opt) => {
            const isReject = /reject|deny|cancel/i.test(opt.kind) || /reject|deny/i.test(opt.optionId);
            const isAlways = /always/i.test(opt.kind);
            return (
              <Button
                key={opt.optionId}
                size="sm"
                variant={isReject ? "danger" : isAlways ? "coastal" : "primary"}
                disabled={submitting}
                onClick={() => {
                  setSubmitting(true);
                  onRespond(permission.requestId, opt.optionId, !isReject);
                }}
              >
                {opt.name}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function AgyElicitationCard({
  elicitation,
  onRespond,
}: {
  elicitation: AgyPendingElicitation;
  onRespond: (
    requestId: string,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
  ) => void;
}) {
  const formId = useId();
  const fields = elicitation.fields ?? [];
  const [values, setValues] = useState<Record<string, string | number | boolean>>(() => {
    const init: Record<string, string | number | boolean> = {};
    for (const f of fields) {
      if (f.defaultValue !== undefined) {
        init[f.name] = f.defaultValue;
      } else if (f.type === "boolean") {
        init[f.name] = false;
      } else if (f.type === "enum" && f.enumValues?.[0]) {
        init[f.name] = f.enumValues[0];
      } else {
        init[f.name] = "";
      }
    }
    return init;
  });
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = () => {
    setSubmitting(true);
    const payload: Record<string, unknown> = {};
    for (const f of fields) {
      const v = values[f.name];
      if (f.type === "number") {
        const n = Number(v);
        payload[f.name] = Number.isFinite(n) ? n : 0;
      } else if (f.type === "boolean") {
        payload[f.name] = Boolean(v);
      } else {
        payload[f.name] = String(v ?? "");
      }
    }
    onRespond(elicitation.requestId, "accept", payload);
  };

  return (
    <div className="rounded-xl bg-agy-surface border border-agy-secondary/35 p-3.5 space-y-3 shadow-sm">
      <div className="flex items-start gap-2">
        <HelpCircle aria-hidden="true" className="w-4 h-4 text-coastal-300 shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-zinc-100">{elicitation.message}</div>
          {elicitation.mode === "url" && elicitation.url && (
            <a
              href={elicitation.url}
              target="_blank"
              rel="noreferrer"
              aria-label={`${elicitation.url} (mở trong thẻ mới)`}
              className="mt-1.5 inline-flex break-all items-center gap-1 text-xs text-coastal-300 hover:text-coastal-200 underline"
            >
              <ExternalLink aria-hidden="true" className="w-3 h-3" />
              {elicitation.url}
            </a>
          )}
        </div>
      </div>

      {fields.length > 0 && (
        <div className="space-y-2.5 pl-6">
          {fields.map((f, index) => {
            const id = `${formId}-field-${index}`;
            const fieldProps = {
              id,
              "aria-required": Boolean(f.required),
              "aria-describedby": f.description ? `${id}-description` : undefined,
            };
            const title = (
              <>
                {f.title || f.name}
                {f.required && <span className="text-amber-300 ml-0.5">*</span>}
              </>
            );
            return (
              <div key={f.name} className="space-y-1">
                {f.type === "boolean" ? (
                  <span id={`${id}-label`} className="block text-[11.5px] font-medium text-zinc-300">{title}</span>
                ) : (
                  <label htmlFor={id} className="block text-[11.5px] font-medium text-zinc-300">{title}</label>
                )}
                {f.description && (
                  <p id={`${id}-description`} className="text-[11px] text-zinc-500">{f.description}</p>
                )}
                {f.type === "boolean" ? (
                  <label className="inline-flex items-center gap-2 text-xs text-zinc-200 cursor-pointer">
                    <input
                      aria-labelledby={`${id}-label`}
                      {...fieldProps}
                      type="checkbox"
                      checked={Boolean(values[f.name])}
                      onChange={(e) =>
                        setValues((prev) => ({ ...prev, [f.name]: e.target.checked }))
                      }
                      className="rounded border-white/20 bg-agy-canvas accent-agy-accent"
                    />
                    <span>Bật</span>
                  </label>
                ) : f.type === "enum" && f.enumValues ? (
                  <div className="relative">
                    <select
                      {...fieldProps}
                      value={String(values[f.name] ?? "")}
                      onChange={(e) =>
                        setValues((prev) => ({ ...prev, [f.name]: e.target.value }))
                      }
                      className="w-full appearance-none rounded-lg bg-agy-canvas border border-white/[0.10] pl-2.5 pr-8 py-1.5 text-xs text-zinc-100 cursor-pointer focus:outline-none focus:ring-2 focus:ring-agy-accent/40 [color-scheme:dark]"
                    >
                      {f.enumValues.map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                    <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
                  </div>
                ) : (
                  <input
                    {...fieldProps}
                    type={f.type === "number" ? "number" : "text"}
                    value={String(values[f.name] ?? "")}
                    onChange={(e) =>
                      setValues((prev) => ({ ...prev, [f.name]: e.target.value }))
                    }
                    className="w-full rounded-lg bg-agy-canvas border border-white/[0.10] px-2.5 py-1.5 text-xs text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
                  />
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="flex items-center gap-2 pl-6">
        <Button size="sm" variant="primary" disabled={submitting} onClick={handleSubmit}>
          Xác nhận
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={submitting}
          onClick={() => {
            setSubmitting(true);
            onRespond(elicitation.requestId, "decline");
          }}
        >
          Từ chối
        </Button>
      </div>
    </div>
  );
}

export function AgyArtifactModal({
  nodeId,
  artifact,
  onOpenFile,
  onClose,
}: {
  nodeId: string;
  artifact: AgyNativeArtifact | null;
  onOpenFile?: (ref: string) => void;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<
    | { kind: "image"; dataUrl: string; size: number }
    | { kind: "markdown" | "html" | "text"; content: string; language: string; size: number }
    | null
  >(null);
  const [showRawHtml, setShowRawHtml] = useState(false);

  useEffect(() => {
    if (!artifact) {
      setData(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);
    setShowRawHtml(false);
    void api
      .readNodeAgyArtifact(nodeId, artifact.path)
      .then((res) => {
        if (cancelled) return;
        if (res.kind === "image") {
          setData({ kind: "image", dataUrl: res.dataUrl, size: res.size });
        } else {
          setData({
            kind: res.kind,
            content: res.content,
            language: res.language,
            size: res.size,
          });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Không thể đọc artifact trên node.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [nodeId, artifact]);

  return (
    <ModalShell
      open={Boolean(artifact)}
      onClose={onClose}
      ariaLabel={artifact ? `Artifact: ${artifact.name}` : "Artifact preview"}
      panelClassName="sm:max-w-3xl max-h-[85vh] bg-agy-canvas border border-white/[0.10] shadow-[0_24px_64px_rgba(0,0,0,0.65)] flex flex-col overflow-hidden"
    >
      {artifact && (
        <>
          <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-white/[0.06] bg-agy-sidebar">
            <div className="min-w-0 flex items-center gap-2">
              {artifact.kind === "image" ? (
                <ImageIcon aria-hidden="true" className="w-4 h-4 text-amber-300 shrink-0" />
              ) : artifact.kind === "html" ? (
                <FileCode2 aria-hidden="true" className="w-4 h-4 text-coastal-300 shrink-0" />
              ) : (
                <FileText aria-hidden="true" className="w-4 h-4 text-amber-300 shrink-0" />
              )}
              <div className="min-w-0">
                <div className="text-sm font-medium text-zinc-100 truncate">{artifact.name}</div>
                <div className="text-[10.5px] font-mono text-zinc-500 truncate">
                  {artifact.path}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {data?.kind === "html" && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setShowRawHtml((v) => !v)}
                >
                  {showRawHtml ? "Preview" : "Source"}
                </Button>
              )}
              <Button size="icon-sm" variant="ghost" onClick={onClose} aria-label="Close artifact">
                <X aria-hidden="true" className="w-4 h-4" />
              </Button>
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain p-4">
            {loading ? (
              <div role="status" className="flex items-center justify-center py-12 gap-2 text-xs text-zinc-400">
                <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin text-agy-accent" />
                <span>Đang tải artifact từ node…</span>
              </div>
            ) : error ? (
              <div role="alert" className="rounded-lg bg-rose-500/10 border border-rose-400/25 p-3 text-xs text-rose-200">
                {error}
              </div>
            ) : data?.kind === "image" ? (
              <div className="flex items-center justify-center">
                <img
                  src={data.dataUrl}
                  alt={artifact.name}
                  className="max-w-full max-h-[68vh] rounded-lg border border-white/[0.08]"
                />
              </div>
            ) : data?.kind === "markdown" ? (
              <div className="text-sm text-zinc-200">
                <MarkdownView content={data.content} onOpenFile={onOpenFile} />
              </div>
            ) : data?.kind === "html" && !showRawHtml ? (
              <iframe
                title={artifact.name}
                srcDoc={data.content}
                sandbox="allow-scripts"
                className="w-full h-[65vh] rounded-lg border border-white/[0.08] bg-white"
              />
            ) : data ? (
              <pre className="text-xs font-mono text-zinc-200 bg-agy-code border border-white/[0.06] rounded-lg p-3 overflow-x-auto whitespace-pre-wrap">
                {data.content}
              </pre>
            ) : null}
          </div>
        </>
      )}
    </ModalShell>
  );
}

function nativeStatusTone(status: "running" | "completed" | "failed" | "cancelled"): {
  dotCls: string;
  textCls: string;
} {
  if (status === "running") {
    return { dotCls: "bg-emerald-400 animate-pulse", textCls: "text-emerald-300" };
  }
  if (status === "failed") {
    return { dotCls: "bg-rose-400", textCls: "text-rose-300" };
  }
  return { dotCls: "bg-zinc-500", textCls: "text-zinc-500" };
}

/** Pending Antigravity elicitation cards shown inline above the composer. */
export function AgyElicitationStrip({
  runtime,
  onRespondElicitation,
}: {
  runtime: AgySessionRuntimeState | null | undefined;
  onRespondElicitation?: (
    requestId: string,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
  ) => void;
}) {
  if (!runtime || !onRespondElicitation) return null;
  const pendingElicitations = runtime.pendingElicitations.filter((e) => e.status === "pending");
  if (pendingElicitations.length === 0) return null;

  return (
    <div className="max-w-3xl mx-auto w-full px-2.5 sm:px-4 pb-2 space-y-2">
      {pendingElicitations.map((el) => (
        <AgyElicitationCard
          key={el.requestId}
          elicitation={el}
          onRespond={onRespondElicitation}
        />
      ))}
    </div>
  );
}

/** Collapsible Antigravity Native runtime section inside the header 3-dot menu. */
export function AgyNativeMenuSection({
  runtime,
  open,
  onToggle,
  onSelectArtifact,
}: {
  runtime: AgySessionRuntimeState | null | undefined;
  open: boolean;
  onToggle: () => void;
  onSelectArtifact: (artifact: AgyNativeArtifact) => void;
}) {
  const tasks = runtime?.tasks ?? [];
  const subagents = runtime?.subagents ?? [];
  const artifacts = runtime?.artifacts ?? [];
  const wakeupActive = Boolean(runtime?.autonomousWakeupActive);
  const runningTasks = tasks.filter((t) => t.status === "running");
  const runningSubagents = subagents.filter((s) => s.status === "running");
  const totalCount = tasks.length + subagents.length + artifacts.length;
  const hasAny = totalCount > 0 || wakeupActive;

  return (
    <div className="mt-1 pt-1 border-t border-white/[0.07]">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-left text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100 transition-colors"
      >
        <ChevronDown aria-hidden="true"
          className={cn(
            "w-3 h-3 text-zinc-500 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
            !open && "-rotate-90",
          )}
        />
        <Sparkles aria-hidden="true"
          className={cn(
            "w-3.5 h-3.5 shrink-0",
            hasAny ? "text-agy-accent" : "text-zinc-500",
          )}
        />
        <span
          className={cn(
            "flex-1 min-w-0 truncate text-xs font-medium",
            !hasAny && "text-zinc-500",
          )}
        >
          Antigravity Native
        </span>
        {wakeupActive && (
          <span
            title="Autonomous wakeup active"
            className="inline-flex items-center gap-1 px-1.5 py-px rounded-full bg-coastal-500 text-white text-[10px] font-medium shrink-0"
          >
            <Loader2 aria-hidden="true" className="w-2.5 h-2.5 animate-spin" />
            Wakeup
          </span>
        )}
        {runningTasks.length > 0 && (
          <span
            title={`${runningTasks.length} background task running`}
            className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0"
          >
            <span className="sr-only">{runningTasks.length} tác vụ nền đang chạy</span>
          </span>
        )}
        {runningSubagents.length > 0 && (
          <span
            title={`${runningSubagents.length} subagent running`}
            className="w-1.5 h-1.5 rounded-full bg-coastal-400 animate-pulse shrink-0"
          >
            <span className="sr-only">{runningSubagents.length} tác nhân phụ đang chạy</span>
          </span>
        )}
        <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono tabular-nums shrink-0">
          {totalCount}
        </span>
      </button>

      <MenuCollapse open={open}>
        {!hasAny ? (
          <div className="px-2.5 pb-1.5 text-[11px] text-zinc-500">
            Chưa có hoạt động nào
          </div>
        ) : (
          <div className="max-h-60 overflow-y-auto overscroll-contain space-y-2 pb-1">
            {wakeupActive && (
              <div className="mx-1.5 flex items-center gap-2 rounded-lg bg-coastal-900/60 border border-agy-secondary/30 px-2.5 py-1.5 text-[11px] text-coastal-200">
                <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin text-coastal-300 shrink-0" />
                <span>Autonomous wakeup đang hoạt động</span>
              </div>
            )}

            {tasks.length > 0 && (
              <div className="space-y-0.5">
                <div className="px-2.5 pt-0.5 text-[10px] uppercase tracking-wider text-zinc-400 tabular-nums">
                  Background Tasks &amp; Timers ({tasks.length})
                </div>
                {tasks.map((t) => {
                  const tone = nativeStatusTone(t.status);
                  return (
                    <div
                      key={t.id}
                      title={t.command || t.title}
                      className="flex items-start gap-2 rounded-lg px-2.5 py-1 text-zinc-400"
                    >
                      <span
                        className={cn("w-1.5 h-1.5 rounded-full shrink-0 mt-[5px]", tone.dotCls)}
                      />
                      <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                        <span className="flex items-center gap-1.5 min-w-0">
                          {t.kind === "timer" ? (
                            <Clock aria-hidden="true" className="w-3 h-3 text-amber-300 shrink-0" />
                          ) : (
                            <Terminal aria-hidden="true" className="w-3 h-3 text-zinc-400 shrink-0" />
                          )}
                          <span
                            className={cn(
                              "truncate text-[11.5px] font-mono leading-tight",
                              t.status === "running"
                                ? "agy-shimmer-text font-medium"
                                : "text-zinc-200",
                            )}
                          >
                            {t.title}
                          </span>
                        </span>
                        <span className="text-[10px] font-mono leading-tight text-zinc-500">
                          <span className={tone.textCls}>{t.status}</span>
                          {t.kind !== "command" ? ` · ${t.kind}` : ""}
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            {subagents.length > 0 && (
              <div className="space-y-0.5">
                <div className="px-2.5 pt-0.5 text-[10px] uppercase tracking-wider text-zinc-400 tabular-nums">
                  Subagents ({subagents.length})
                </div>
                {subagents.map((s) => {
                  const tone = nativeStatusTone(s.status);
                  return (
                    <div
                      key={s.id}
                      title={s.summary || s.promptPreview || s.role}
                      className="flex items-start gap-2 rounded-lg px-2.5 py-1 text-zinc-400"
                    >
                      <span
                        className={cn("w-1.5 h-1.5 rounded-full shrink-0 mt-[5px]", tone.dotCls)}
                      />
                      <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                        <span className="flex items-center gap-1.5 min-w-0">
                          <Bot aria-hidden="true" className="w-3 h-3 text-coastal-300 shrink-0" />
                          <span
                            className={cn(
                              "truncate text-[11.5px] leading-tight font-medium",
                              s.status === "running" ? "agy-shimmer-text" : "text-zinc-200",
                            )}
                          >
                            {s.role}
                          </span>
                        </span>
                        <span className="text-[10px] font-mono leading-tight text-zinc-500 truncate">
                          <span className={tone.textCls}>{s.status}</span>
                          {s.model ? ` · ${s.model}` : ""}
                        </span>
                      </span>
                    </div>
                  );
                })}
              </div>
            )}

            {artifacts.length > 0 && (
              <div className="space-y-0.5">
                <div className="px-2.5 pt-0.5 text-[10px] uppercase tracking-wider text-zinc-400 tabular-nums">
                  Artifacts ({artifacts.length})
                </div>
                {artifacts.map((art) => (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => onSelectArtifact(art)}
                    title={`Xem artifact: ${art.path}`}
                    className="w-full flex items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-white/[0.05] transition-colors"
                  >
                    <span className="w-6 h-6 rounded-md bg-white/[0.04] border border-white/[0.08] flex items-center justify-center shrink-0">
                      {art.kind === "image" ? (
                        <ImageIcon aria-hidden="true" className="w-3.5 h-3.5 text-amber-300" />
                      ) : art.kind === "html" ? (
                        <FileCode2 aria-hidden="true" className="w-3.5 h-3.5 text-coastal-300" />
                      ) : (
                        <FileText aria-hidden="true" className="w-3.5 h-3.5 text-amber-300" />
                      )}
                    </span>
                    <span className="flex-1 min-w-0 flex flex-col gap-0.5">
                      <span className="truncate text-[11.5px] leading-tight text-amber-200/90">
                        {art.name}
                      </span>
                      <span className="truncate text-[10px] font-mono leading-tight text-zinc-500">
                        {art.kind}
                      </span>
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </MenuCollapse>
    </div>
  );
}
