import type {
  AgyNativeArtifact,
  AgyPendingElicitation,
  AgySessionRuntimeState,
  StoredPermissionEvent,
} from "@studio/protocol";
import {
  Bot,
  ChevronDown,
  ChevronRight,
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
import { useEffect, useState } from "react";
import { api } from "../../lib/api";
import { cn } from "../../lib/cn";
import { MarkdownView } from "../MarkdownView";
import { ModalShell } from "../ModalShell";
import { Button } from "../ui/Button";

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
      <span className="inline-flex items-center gap-1.5 text-[11px] font-mono px-2.5 py-1 rounded-lg border bg-rose-500/10 border-rose-400/25 text-rose-300">
        <X className="w-3 h-3" />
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
        <ShieldAlert className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-zinc-100">
            Antigravity yêu cầu quyền thực thi:{" "}
            <span className="font-mono text-amber-200">{toolLabel}</span>
          </div>
          {detail && (
            <pre className="mt-1.5 text-[11px] font-mono text-zinc-300 bg-agy-code border border-white/[0.06] rounded-lg px-2.5 py-2 overflow-x-auto max-h-32 whitespace-pre-wrap break-all">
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
        <HelpCircle className="w-4 h-4 text-coastal-300 shrink-0 mt-0.5" />
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium text-zinc-100">{elicitation.message}</div>
          {elicitation.mode === "url" && elicitation.url && (
            <a
              href={elicitation.url}
              target="_blank"
              rel="noreferrer"
              className="mt-1.5 inline-flex items-center gap-1 text-xs text-coastal-300 hover:text-coastal-200 underline"
            >
              <ExternalLink className="w-3 h-3" />
              {elicitation.url}
            </a>
          )}
        </div>
      </div>

      {fields.length > 0 && (
        <div className="space-y-2.5 pl-6">
          {fields.map((f) => (
            <div key={f.name} className="space-y-1">
              <label className="block text-[11.5px] font-medium text-zinc-300">
                {f.title || f.name}
                {f.required && <span className="text-amber-300 ml-0.5">*</span>}
              </label>
              {f.description && (
                <p className="text-[11px] text-zinc-500">{f.description}</p>
              )}
              {f.type === "boolean" ? (
                <label className="inline-flex items-center gap-2 text-xs text-zinc-200 cursor-pointer">
                  <input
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
                <select
                  value={String(values[f.name] ?? "")}
                  onChange={(e) =>
                    setValues((prev) => ({ ...prev, [f.name]: e.target.value }))
                  }
                  className="w-full rounded-lg bg-agy-canvas border border-white/[0.10] px-2.5 py-1.5 text-xs text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
                >
                  {f.enumValues.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  type={f.type === "number" ? "number" : "text"}
                  value={String(values[f.name] ?? "")}
                  onChange={(e) =>
                    setValues((prev) => ({ ...prev, [f.name]: e.target.value }))
                  }
                  className="w-full rounded-lg bg-agy-canvas border border-white/[0.10] px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus:outline-none focus:ring-2 focus:ring-agy-accent/40"
                />
              )}
            </div>
          ))}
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
  onClose,
}: {
  nodeId: string;
  artifact: AgyNativeArtifact | null;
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
                <ImageIcon className="w-4 h-4 text-amber-300 shrink-0" />
              ) : artifact.kind === "html" ? (
                <FileCode2 className="w-4 h-4 text-coastal-300 shrink-0" />
              ) : (
                <FileText className="w-4 h-4 text-amber-300 shrink-0" />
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
                <X className="w-4 h-4" />
              </Button>
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-4">
            {loading ? (
              <div className="flex items-center justify-center py-12 gap-2 text-xs text-zinc-400">
                <Loader2 className="w-4 h-4 animate-spin text-agy-accent" />
                <span>Đang tải artifact từ node...</span>
              </div>
            ) : error ? (
              <div className="rounded-lg bg-rose-500/10 border border-rose-400/25 p-3 text-xs text-rose-200">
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
                <MarkdownView content={data.content} />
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

export function AgyRuntimeStrip({
  runtime,
  nodeId,
  onRespondElicitation,
}: {
  runtime: AgySessionRuntimeState | null | undefined;
  nodeId: string | null | undefined;
  onRespondElicitation?: (
    requestId: string,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
  ) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [previewArtifact, setPreviewArtifact] = useState<AgyNativeArtifact | null>(null);

  if (!runtime) return null;

  const runningTasks = runtime.tasks.filter((t) => t.status === "running");
  const runningSubagents = runtime.subagents.filter((s) => s.status === "running");
  const pendingElicitations = runtime.pendingElicitations.filter((e) => e.status === "pending");
  const hasActivity =
    runtime.tasks.length > 0 ||
    runtime.subagents.length > 0 ||
    runtime.artifacts.length > 0 ||
    runtime.autonomousWakeupActive;

  if (!hasActivity && pendingElicitations.length === 0) return null;

  return (
    <div className="max-w-3xl mx-auto w-full px-2.5 sm:px-4 pb-2 space-y-2">
      {pendingElicitations.map((el) =>
        onRespondElicitation ? (
          <AgyElicitationCard
            key={el.requestId}
            elicitation={el}
            onRespond={onRespondElicitation}
          />
        ) : null,
      )}

      {hasActivity && (
        <div className="rounded-xl bg-agy-surface/90 border border-white/[0.08] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="flex items-center gap-2 text-[11.5px] text-zinc-300 hover:text-zinc-100 transition-colors"
            >
              {expanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-zinc-500" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />
              )}
              <Sparkles className="w-3.5 h-3.5 text-agy-accent" />
              <span className="font-medium text-zinc-200">Antigravity Native</span>

              {runtime.autonomousWakeupActive && (
                <span className="inline-flex items-center gap-1 px-1.5 py-px rounded-full bg-coastal-900 border border-agy-secondary/35 text-[10.5px] text-coastal-300">
                  <Loader2 className="w-2.5 h-2.5 animate-spin" />
                  Wakeup
                </span>
              )}

              {runtime.tasks.length > 0 && (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 px-1.5 py-px rounded-full text-[10.5px] font-mono border",
                    runningTasks.length > 0
                      ? "bg-emerald-500/10 border-emerald-400/25 text-emerald-300"
                      : "bg-white/[0.04] border-white/[0.08] text-zinc-400",
                  )}
                >
                  <Terminal className="w-2.5 h-2.5" />
                  {runningTasks.length > 0
                    ? `${runningTasks.length} bg`
                    : `${runtime.tasks.length} task`}
                </span>
              )}

              {runtime.subagents.length > 0 && (
                <span
                  className={cn(
                    "inline-flex items-center gap-1 px-1.5 py-px rounded-full text-[10.5px] font-mono border",
                    runningSubagents.length > 0
                      ? "bg-coastal-900 border-agy-secondary/35 text-coastal-200"
                      : "bg-white/[0.04] border-white/[0.08] text-zinc-400",
                  )}
                >
                  <Bot className="w-2.5 h-2.5" />
                  {runningSubagents.length > 0
                    ? `${runningSubagents.length} subagent`
                    : `${runtime.subagents.length} subagent`}
                </span>
              )}
            </button>

            {runtime.artifacts.length > 0 && (
              <div className="flex flex-wrap items-center gap-1">
                {runtime.artifacts.slice(0, 4).map((art) => (
                  <button
                    key={art.id}
                    type="button"
                    onClick={() => setPreviewArtifact(art)}
                    title={`Xem artifact: ${art.path}`}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] bg-white/[0.05] hover:bg-white/[0.10] border border-white/[0.08] text-amber-200/90 transition-colors"
                  >
                    {art.kind === "image" ? (
                      <ImageIcon className="w-3 h-3 shrink-0" />
                    ) : (
                      <FileText className="w-3 h-3 shrink-0" />
                    )}
                    <span className="truncate max-w-[140px]">{art.name}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {expanded && (
            <div className="px-3 pb-2.5 pt-1.5 border-t border-white/[0.06] space-y-2 text-[11.5px]">
              {runtime.tasks.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] uppercase tracking-wider text-zinc-500">
                    Background Tasks & Timers
                  </div>
                  {runtime.tasks.map((t) => (
                    <div
                      key={t.id}
                      className="flex items-center justify-between gap-2 px-2 py-1 rounded-lg bg-agy-code border border-white/[0.05]"
                    >
                      <div className="min-w-0 flex items-center gap-1.5">
                        {t.kind === "timer" ? (
                          <Clock className="w-3 h-3 text-amber-300 shrink-0" />
                        ) : (
                          <Terminal className="w-3 h-3 text-zinc-400 shrink-0" />
                        )}
                        <span className="truncate font-mono text-zinc-200">{t.title}</span>
                      </div>
                      <span
                        className={cn(
                          "text-[10px] font-mono shrink-0",
                          t.status === "running"
                            ? "text-emerald-300"
                            : t.status === "failed"
                              ? "text-rose-300"
                              : "text-zinc-500",
                        )}
                      >
                        {t.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {runtime.subagents.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] uppercase tracking-wider text-zinc-500">
                    Subagents
                  </div>
                  {runtime.subagents.map((s) => (
                    <div
                      key={s.id}
                      className="flex items-center justify-between gap-2 px-2 py-1 rounded-lg bg-agy-code border border-white/[0.05]"
                    >
                      <div className="min-w-0 flex items-center gap-1.5">
                        <Bot className="w-3 h-3 text-coastal-300 shrink-0" />
                        <span className="font-medium text-zinc-200 truncate">{s.role}</span>
                        {s.model && (
                          <span className="text-[10px] font-mono text-zinc-500 shrink-0">
                            {s.model}
                          </span>
                        )}
                      </div>
                      <span
                        className={cn(
                          "text-[10px] font-mono shrink-0",
                          s.status === "running"
                            ? "text-emerald-300"
                            : s.status === "failed"
                              ? "text-rose-300"
                              : "text-zinc-500",
                        )}
                      >
                        {s.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {runtime.artifacts.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[10.5px] uppercase tracking-wider text-zinc-500">
                    Artifacts ({runtime.artifacts.length})
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {runtime.artifacts.map((art) => (
                      <Button
                        key={art.id}
                        size="auto"
                        variant="subtle"
                        onClick={() => setPreviewArtifact(art)}
                        className="px-2.5 py-1 text-[11px] gap-1.5"
                      >
                        {art.kind === "image" ? (
                          <ImageIcon className="w-3 h-3 text-amber-300" />
                        ) : (
                          <FileText className="w-3 h-3 text-amber-300" />
                        )}
                        <span>{art.name}</span>
                      </Button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {nodeId && (
        <AgyArtifactModal
          nodeId={nodeId}
          artifact={previewArtifact}
          onClose={() => setPreviewArtifact(null)}
        />
      )}
    </div>
  );
}
