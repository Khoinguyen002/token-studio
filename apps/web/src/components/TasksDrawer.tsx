import type {
  BackgroundTaskSummary,
  ScheduledJobSummary,
  WakeupPausedState,
} from "@studio/protocol";
import {
  Activity,
  AlertTriangle,
  ChevronLeft,
  Clock,
  CornerDownLeft,
  Play,
  RefreshCw,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../lib/api";
import { cn } from "../lib/cn";
import { ModalShell } from "./ModalShell";
import type { NotifyFn } from "./ToastViewport";
import { InlineConfirm } from "./ui/InlineConfirm";
import { Button } from "./ui/Button";

interface TasksDrawerProps {
  open: boolean;
  sessionId: string | null;
  tasks: BackgroundTaskSummary[];
  schedules: ScheduledJobSummary[];
  wakeupPaused: WakeupPausedState | null;
  /** Task to open directly (e.g. picked from the chat header menu). */
  initialTaskId?: string | null;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onKillTask: (taskId: string) => Promise<void>;
  onSendInput: (taskId: string, input: string) => Promise<void>;
  onCancelSchedule: (jobId: string) => Promise<void>;
  onResumeWakeups: () => Promise<void>;
  onToast: NotifyFn;
}

const MAX_BROWSER_LOG_CHARS = 128_000;

function formatDurationMs(startedAt: number, finishedAt?: number | null): string {
  const end = finishedAt ?? Date.now();
  const sec = Math.max(0, Math.round((end - startedAt) / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return `${min}m ${rem}s`;
  const hr = Math.floor(min / 60);
  return `${hr}h ${min % 60}m`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function taskStatusMeta(status: BackgroundTaskSummary["status"]): { cls: string } {
  switch (status) {
    case "running":
      return { cls: "bg-emerald-400 text-zinc-950" };
    case "completed":
      return { cls: "bg-zinc-700 text-zinc-100" };
    case "failed":
      return { cls: "bg-rose-500 text-white" };
    case "killed":
    case "orphaned":
      return { cls: "bg-amber-400 text-zinc-950" };
  }
}

function scheduleStatusMeta(status: ScheduledJobSummary["status"]): { cls: string } {
  switch (status) {
    case "active":
      return { cls: "bg-emerald-400 text-zinc-950" };
    case "fired":
    case "completed":
      return { cls: "bg-zinc-700 text-zinc-100" };
    case "cancelled":
      return { cls: "bg-amber-400 text-zinc-950" };
  }
}

export function TasksDrawer({
  open,
  sessionId,
  tasks,
  schedules,
  wakeupPaused,
  initialTaskId = null,
  onClose,
  onRefresh,
  onKillTask,
  onSendInput,
  onCancelSchedule,
  onResumeWakeups,
  onToast,
}: TasksDrawerProps) {
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [logText, setLogText] = useState("");
  const [logLoading, setLogLoading] = useState(false);
  const [stdinValue, setStdinValue] = useState("");
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [pending, setPending] = useState<{
    action: "kill" | "cancel";
    id: string;
    trigger: HTMLButtonElement;
  } | null>(null);
  useEffect(() => setPending(null), [open, sessionId, selectedTaskId]);
  const canConfirm = pending && (pending.action === "kill"
    ? tasks.some((task) => task.id === pending.id && task.status === "running")
    : schedules.some((job) => job.id === pending.id && job.status === "active"));
  const nextOffsetRef = useRef<number>(0);
  const logPreRef = useRef<HTMLPreElement | null>(null);
  const stickBottomRef = useRef(true);
  const loadedTaskIdRef = useRef<string | null>(null);
  const fetchingLogRef = useRef(false);
  const prevStatusRef = useRef<{ id: string; status: BackgroundTaskSummary["status"] } | null>(null);

  const selectedTask = useMemo(
    () => tasks.find((t) => t.id === selectedTaskId) ?? null,
    [tasks, selectedTaskId],
  );

  const logReqSeqRef = useRef(0);
  const selectedTaskIdRef = useRef<string | null>(null);
  const appliedInitialRef = useRef<string | null>(null);

  const loadInitialLog = useCallback(
    async (taskId: string) => {
      const seq = ++logReqSeqRef.current;
      loadedTaskIdRef.current = null;
      setLogLoading(true);
      try {
        const res = await api.readTaskLog(taskId, { tailBytes: 16384 });
        if (logReqSeqRef.current !== seq) return;
        loadedTaskIdRef.current = taskId;
        setLogText(res.output);
        nextOffsetRef.current = res.nextOffset;
        stickBottomRef.current = true;
      } catch (err) {
        if (logReqSeqRef.current === seq) {
          onToast(err instanceof Error ? err.message : "Failed to load task log", "error");
        }
      } finally {
        if (logReqSeqRef.current === seq) setLogLoading(false);
      }
    },
    [onToast],
  );

  const selectTask = useCallback(
    (taskId: string | null) => {
      selectedTaskIdRef.current = taskId;
      setSelectedTaskId(taskId);
      if (!taskId) {
        logReqSeqRef.current += 1;
        loadedTaskIdRef.current = null;
        setLogText("");
        setLogLoading(false);
        nextOffsetRef.current = 0;
        return;
      }
      void loadInitialLog(taskId);
    },
    [loadInitialLog],
  );

  // Sync initial selection / cleanup when drawer opens, closes, or session changes
  useEffect(() => {
    if (!open) {
      appliedInitialRef.current = null;
      if (selectedTaskIdRef.current !== null || loadedTaskIdRef.current !== null) {
        selectTask(null);
      }
      return;
    }
    if (
      initialTaskId &&
      appliedInitialRef.current !== initialTaskId &&
      tasks.some((t) => t.id === initialTaskId)
    ) {
      appliedInitialRef.current = initialTaskId;
      selectTask(initialTaskId);
      return;
    }
    const cur = selectedTaskIdRef.current;
    if (cur && tasks.some((t) => t.id === cur)) {
      if (loadedTaskIdRef.current !== cur) void loadInitialLog(cur);
      return;
    }
    // Mobile uses a two-page flow (list -> log); don't auto-jump into a log.
    if (typeof window !== "undefined" && !window.matchMedia("(min-width: 768px)").matches) {
      if (cur !== null) selectTask(null);
      return;
    }
    const first = tasks.find((t) => t.status === "running") ?? tasks[0] ?? null;
    selectTask(first?.id ?? null);
  }, [open, sessionId, initialTaskId, tasks, selectTask, loadInitialLog]);

  const fetchIncrementalLog = useCallback(
    async (taskId: string) => {
      if (fetchingLogRef.current) return;
      if (loadedTaskIdRef.current !== taskId) {
        await loadInitialLog(taskId);
        return;
      }
      fetchingLogRef.current = true;
      try {
        const res = await api.readTaskLog(taskId, {
          fromOffset: nextOffsetRef.current,
          tailBytes: 16384,
        });
        if (loadedTaskIdRef.current !== taskId) return;
        if (res.output) {
          setLogText((prev) => {
            const combined = prev + res.output;
            return combined.length > MAX_BROWSER_LOG_CHARS
              ? combined.slice(-MAX_BROWSER_LOG_CHARS)
              : combined;
          });
        }
        nextOffsetRef.current = res.nextOffset;
      } catch {
        // ignore transient poll error
      } finally {
        fetchingLogRef.current = false;
      }
    },
    [loadInitialLog],
  );

  // Incremental poll while running + final catch-up when transitioning out of running
  useEffect(() => {
    if (!open || !selectedTaskId || !selectedTask) {
      prevStatusRef.current = null;
      return;
    }
    const prev = prevStatusRef.current;
    prevStatusRef.current = { id: selectedTaskId, status: selectedTask.status };

    if (selectedTask.status === "running") {
      const id = selectedTaskId;
      const timer = window.setInterval(() => {
        void fetchIncrementalLog(id);
      }, 1500);
      return () => window.clearInterval(timer);
    }

    if (prev && prev.id === selectedTaskId && prev.status === "running") {
      void fetchIncrementalLog(selectedTaskId);
    }
  }, [open, selectedTaskId, selectedTask?.status, fetchIncrementalLog]);

  // Auto-scroll log output when sticking to bottom
  useEffect(() => {
    const el = logPreRef.current;
    if (!el || !stickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [logText]);

  const runningCount = useMemo(
    () => tasks.filter((t) => t.status === "running").length,
    [tasks],
  );
  const activeSchedCount = useMemo(
    () => schedules.filter((j) => j.status === "active").length,
    [schedules],
  );

  const handleSend = async (raw: string, clearBox: boolean) => {
    if (!selectedTask || !raw) return;
    setBusyActionId(`input:${selectedTask.id}`);
    try {
      await onSendInput(selectedTask.id, raw);
      if (clearBox) setStdinValue("");
      const targetId = selectedTask.id;
      window.setTimeout(() => {
        void fetchIncrementalLog(targetId);
      }, 250);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to send input", "error");
    } finally {
      setBusyActionId(null);
    }
  };

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="Background Tasks and Schedules"
      mobileSize="full"
      panelClassName="bg-agy-surface border border-white/[0.1] shadow-[0_24px_80px_rgba(0,0,0,0.6)] sm:max-w-4xl sm:h-[84vh] sm:max-h-[780px] flex flex-col overflow-hidden"
    >
      {/* Header */}
      <div className="shrink-0 px-4 py-3 border-b border-white/[0.08] flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <Activity aria-hidden="true" className="w-4 h-4 text-amber-400 shrink-0" />
          <h2 className="text-sm font-semibold text-zinc-100 truncate">
            Background Tasks &amp; Schedules
          </h2>
          <span className="px-2 py-0.5 rounded-full bg-zinc-700 text-zinc-100 text-[11px] font-mono font-medium tabular-nums whitespace-nowrap shrink-0">
            {runningCount} running · {activeSchedCount} scheduled
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              void onRefresh();
              if (selectedTaskId) void loadInitialLog(selectedTaskId);
            }}
            title="Refresh"
            aria-label="Refresh"
            className="gap-1.5 text-xs text-zinc-300"
          >
            <RefreshCw aria-hidden="true" className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">Refresh</span>
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onClose}
            aria-label="Close"
            className="text-zinc-400 hover:text-zinc-100"
          >
            <X aria-hidden="true" className="w-4 h-4" />
          </Button>
        </div>
      </div>

      {/* Paused wakeup warning banner */}
      {wakeupPaused && (
        <div className="shrink-0 px-4 py-2.5 bg-amber-500/10 border-b border-amber-400/25 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-xs text-amber-200 min-w-0">
            <AlertTriangle aria-hidden="true" className="w-4 h-4 text-amber-400 shrink-0" />
            <span className="truncate">
              {wakeupPaused.reason} ({wakeupPaused.pendingCount} pending event
              {wakeupPaused.pendingCount === 1 ? "" : "s"})
            </span>
          </div>
          <Button
            variant="bare"
            size="sm"
            onClick={() => {
              setBusyActionId("resume-wakeup");
              void onResumeWakeups()
                .catch((err) =>
                  onToast(err instanceof Error ? err.message : "Failed to resume", "error"),
                )
                .finally(() => setBusyActionId(null));
            }}
            disabled={busyActionId === "resume-wakeup"}
            className="gap-1.5 px-2.5 py-1 rounded-lg bg-amber-400/20 hover:bg-amber-400/30 border border-amber-400/40 text-amber-100 text-xs font-medium"
          >
            <Play aria-hidden="true" className="w-3 h-3" />
            Resume auto-wakeup
          </Button>
        </div>
      )}

      {pending && canConfirm && (
        <InlineConfirm
          key={`${pending.action}:${pending.id}`}
          className="mx-3 my-2 shrink-0"
          danger
          message={pending.action === "kill" ? `Kill task ${pending.id}?` : `Cancel schedule ${pending.id}?`}
          confirmLabel={pending.action === "kill" ? "Kill task" : "Cancel schedule"}
          onCancel={() => {
            setPending(null);
            pending.trigger.focus();
          }}
          onConfirm={async () => {
            const { action, id } = pending;
            setPending(null);
            setBusyActionId(`${action}:${id}`);
            try {
              if (action === "kill") await onKillTask(id);
              else await onCancelSchedule(id);
            } catch (err) {
              onToast(err instanceof Error ? err.message : `Failed to ${action} ${id}`, "error");
            } finally {
              setBusyActionId(null);
            }
          }}
        />
      )}

      {/* Body: Left lists + Right live log */}
      <div className="flex-1 min-h-0 flex flex-col md:flex-row">
        {/* Lists column */}
        <div
          className={cn(
            "shrink-0 border-b md:border-b-0 md:border-r border-white/[0.08] overflow-y-auto overscroll-contain p-3 space-y-4 md:w-[44%] md:flex-none",
            selectedTask ? "hidden md:block" : "flex-1 min-h-0 block",
          )}
        >
          {/* Tasks Section */}
          <section className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider tabular-nums text-zinc-400">
                Tasks ({tasks.length})
              </h3>
            </div>
            {tasks.length === 0 ? (
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-4 text-center text-xs text-zinc-500">
                No background tasks in this session yet.
              </div>
            ) : (
              <ul className="space-y-1.5">
                {tasks.map((t) => {
                  const isSelected = t.id === selectedTaskId;
                  return (
                    <li
                      key={t.id}
                      className={cn(
                        "rounded-xl border p-2.5 transition-colors space-y-1.5",
                        isSelected
                          ? "bg-white/[0.07] border-amber-400/40"
                          : "bg-agy-canvas/70 border-white/[0.07] hover:bg-white/[0.04]",
                      )}
                    >
                      <div className="flex items-start gap-2">
                        <button
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() => selectTask(t.id)}
                          className="flex-1 min-w-0 text-left space-y-1 cursor-pointer"
                        >
                          <span className="flex items-center gap-1.5 min-w-0">
                            <span
                              className={cn(
                                "inline-flex items-center gap-1.5 text-[10px] font-mono font-medium px-1.5 py-px rounded-full uppercase",
                                taskStatusMeta(t.status).cls,
                              )}
                            >
                              <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
                              {t.status}
                            </span>
                            <span className="px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono font-medium">
                              {t.tty ? "PTY" : t.kind === "daemon" ? "Daemon" : "Cmd"}
                            </span>
                            <span className="text-[11px] font-mono text-zinc-500 truncate">
                              {t.id}
                            </span>
                          </span>
                          <span className="block text-xs font-medium text-zinc-100 truncate">
                            {t.summary}
                          </span>
                          <span className="block text-[11px] font-mono text-zinc-400 truncate">
                            $ {t.command}
                          </span>
                          <span className="flex flex-wrap items-center gap-2 text-[10.5px] font-mono tabular-nums text-zinc-500">
                            {t.pid ? <span>PID {t.pid}</span> : null}
                            {t.exitCode !== undefined && t.exitCode !== null ? (
                              <span>exit {t.exitCode}</span>
                            ) : null}
                            <span>{formatDurationMs(t.startedAt, t.finishedAt)}</span>
                            <span>{formatBytes(t.logBytes)}</span>
                            {t.patternMatched ? (
                              <span className="text-emerald-300">pattern matched</span>
                            ) : null}
                          </span>
                        </button>
                        {t.status === "running" && (
                          <Button
                            variant="bare"
                            size="auto"
                            disabled={busyActionId === `kill:${t.id}`}
                            aria-label={`Kill task ${t.summary} (${t.id})`}
                            onClick={(e) => setPending({ action: "kill", id: t.id, trigger: e.currentTarget })}
                            className="shrink-0 px-2 py-0.5 rounded-md bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/30 text-rose-200 text-[11px] gap-1"
                            title="Kill task"
                          >
                            <Square aria-hidden="true" className="w-2.5 h-2.5" />
                            Kill
                          </Button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {/* Schedules Section */}
          <section className="space-y-2">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider tabular-nums text-zinc-400">
                Schedules ({schedules.length})
              </h3>
            </div>
            {schedules.length === 0 ? (
              <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-3 text-center text-xs text-zinc-500">
                No timers or cron jobs in this session.
              </div>
            ) : (
              <ul className="space-y-1.5">
                {schedules.map((j) => (
                  <li
                    key={j.id}
                    className="rounded-xl border border-white/[0.07] bg-agy-canvas/70 p-2.5 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={cn(
                            "inline-flex items-center gap-1.5 text-[10px] font-mono font-medium px-1.5 py-px rounded-full uppercase",
                            scheduleStatusMeta(j.status).cls,
                          )}
                        >
                          <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
                          {j.status}
                        </span>
                        <span className="inline-flex items-center gap-1 px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono font-medium">
                          <Clock aria-hidden="true" className="w-2.5 h-2.5" />
                          {j.kind}
                        </span>
                        <span className="text-[11px] font-mono text-zinc-500 truncate">
                          {j.id}
                        </span>
                      </div>
                      {j.status === "active" && (
                        <Button
                          variant="bare"
                          size="auto"
                          disabled={busyActionId === `cancel:${j.id}`}
                          aria-label={`Cancel schedule ${j.id}`}
                          onClick={(e) => setPending({ action: "cancel", id: j.id, trigger: e.currentTarget })}
                          className="px-2 py-0.5 rounded-md bg-white/[0.06] hover:bg-rose-500/20 border border-white/[0.08] hover:border-rose-400/30 text-zinc-300 hover:text-rose-200 text-[11px] gap-1"
                          title="Cancel schedule"
                        >
                          <Trash2 aria-hidden="true" className="w-2.5 h-2.5" />
                          Cancel
                        </Button>
                      )}
                    </div>
                    <div className="text-xs text-zinc-200 line-clamp-2">{j.prompt}</div>
                    <div className="flex flex-wrap items-center gap-2 text-[10.5px] font-mono tabular-nums text-zinc-500">
                      {j.cronExpr ? <span>cron: {j.cronExpr}</span> : null}
                      {j.fireAt ? (
                        <span>next: {new Date(j.fireAt).toLocaleTimeString()}</span>
                      ) : null}
                      <span>
                        fired {j.firedCount}
                        {j.maxIterations ? `/${j.maxIterations}` : "x"}
                      </span>
                      {j.kind === "timer" && j.cancelOn !== "never" ? (
                        <span>cancelOn: {j.cancelOn}</span>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>

        {/* Log Viewer + Interactive Input Column */}
        <div
          className={cn(
            "flex-1 min-w-0 min-h-0 flex-col bg-agy-canvas",
            selectedTask ? "flex" : "hidden md:flex",
          )}
        >
          {!selectedTask ? (
            <div className="flex-1 flex flex-col items-center justify-center text-zinc-500 text-xs gap-2 p-6">
              <Terminal aria-hidden="true" className="w-6 h-6 text-zinc-500" />
              <span>Select a task to inspect its live output and send stdin.</span>
            </div>
          ) : (
            <>
              <div className="shrink-0 px-3.5 py-2 border-b border-white/[0.07] flex items-center justify-between gap-2 bg-agy-surface/40">
                <div className="flex items-center gap-2 min-w-0">
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => selectTask(null)}
                    aria-label="Back to task list"
                    className="md:hidden text-zinc-400 hover:text-zinc-100 shrink-0 -ml-1"
                  >
                    <ChevronLeft aria-hidden="true" className="w-4 h-4" />
                  </Button>
                  <div className="min-w-0">
                    <div className="text-xs font-medium text-zinc-100 truncate">
                      {selectedTask.summary}
                    </div>
                    <div className="text-[11px] font-mono text-zinc-500 truncate">
                      {selectedTask.cwd}
                    </div>
                  </div>
                </div>
                <span className="text-[11px] font-mono tabular-nums text-zinc-400 shrink-0">
                  {formatBytes(selectedTask.logBytes)}
                </span>
              </div>

              <pre
                ref={logPreRef}
                tabIndex={0}
                role="region"
                aria-label={`Output ${selectedTask.summary} (${selectedTask.id})`}
                onScroll={(e) => {
                  const el = e.currentTarget;
                  stickBottomRef.current =
                    el.scrollHeight - el.scrollTop - el.clientHeight < 48;
                }}
                className="flex-1 min-h-0 overflow-auto overscroll-contain p-3.5 text-[12px] leading-relaxed font-mono text-zinc-200 whitespace-pre-wrap break-words"
              >
                {logLoading && !logText
                  ? "Loading output…"
                  : logText || "(no output yet)"}
              </pre>

              {selectedTask.status === "running" && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!stdinValue) return;
                    void handleSend(`${stdinValue}\n`, true);
                  }}
                  className="shrink-0 p-2.5 border-t border-white/[0.08] bg-agy-surface/60 flex items-center gap-2"
                >
                  <input
                    aria-label={`Stdin ${selectedTask.summary}`}
                    spellCheck={false}
                    autoComplete="off"
                    value={stdinValue}
                    onChange={(e) => setStdinValue(e.target.value)}
                    placeholder="Send stdin to running task (Enter adds newline)…"
                    className="flex-1 min-w-0 rounded-lg bg-agy-canvas border border-white/[0.1] px-2.5 py-1.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={!stdinValue || busyActionId === `input:${selectedTask.id}`}
                    className="gap-1 text-xs shrink-0"
                  >
                    <CornerDownLeft aria-hidden="true" className="w-3 h-3" />
                    Send
                  </Button>
                  <Button
                    type="button"
                    variant="bare"
                    size="sm"
                    disabled={busyActionId === `input:${selectedTask.id}`}
                    onClick={() => void handleSend("\x03", false)}
                    title="Send Ctrl-C (SIGINT)"
                    aria-label={`Send Ctrl-C (SIGINT) to ${selectedTask.summary} (${selectedTask.id})`}
                    className="px-2.5 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/30 text-rose-200 text-xs font-mono shrink-0"
                  >
                    Ctrl-C
                  </Button>
                </form>
              )}
            </>
          )}
        </div>
      </div>
    </ModalShell>
  );
}
