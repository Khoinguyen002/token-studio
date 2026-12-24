import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionTodoItem, TodoStatus } from "@studio/protocol";
import {
  AlertTriangle,
  Ban,
  Check,
  ChevronDown,
  ChevronUp,
  Circle,
  ListChecks,
  Loader2,
  Plus,
  Trash2,
  X,
} from "lucide-react";

const STATUS_CYCLE: readonly TodoStatus[] = [
  "pending",
  "in_progress",
  "done",
  "blocked",
  "cancelled",
];

function nextStatus(cur: TodoStatus): TodoStatus {
  const idx = STATUS_CYCLE.indexOf(cur);
  return STATUS_CYCLE[(idx + 1) % STATUS_CYCLE.length] ?? "pending";
}

function statusMeta(status: TodoStatus): { label: string; badgeClass: string } {
  switch (status) {
    case "done":
      return { label: "done", badgeClass: "bg-emerald-400 text-zinc-950" };
    case "in_progress":
      return { label: "doing", badgeClass: "bg-amber-400 text-zinc-950" };
    case "blocked":
      return { label: "blocked", badgeClass: "bg-amber-500 text-zinc-950" };
    case "cancelled":
      return { label: "cancelled", badgeClass: "bg-zinc-700 text-zinc-200" };
    default:
      return { label: "pending", badgeClass: "bg-zinc-700 text-zinc-100" };
  }
}

export interface SessionTodoBarProps {
  todos: SessionTodoItem[];
  forceVisible?: boolean;
  onCloseEmpty?: () => void;
  onAddTodo: (content: string) => Promise<void>;
  onUpdateTodo: (
    todoId: string,
    patch: { content?: string; status?: TodoStatus; note?: string | null },
  ) => Promise<void>;
  onDeleteTodo: (todoId: string) => Promise<void>;
  onClearTodos: (scope: "completed" | "all") => Promise<void>;
}

export function SessionTodoBar({
  todos,
  forceVisible = false,
  onCloseEmpty,
  onAddTodo,
  onUpdateTodo,
  onDeleteTodo,
  onClearTodos,
}: SessionTodoBarProps) {
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (forceVisible && todos.length === 0) {
      setExpanded(true);
      const t = window.setTimeout(() => inputRef.current?.focus(), 30);
      return () => window.clearTimeout(t);
    }
  }, [forceVisible, todos.length]);

  const stats = useMemo(() => {
    let done = 0;
    let completedOrCancelled = 0;
    let open = 0;
    let activeItem: SessionTodoItem | undefined;
    for (const it of todos) {
      if (it.status === "done") {
        done += 1;
        completedOrCancelled += 1;
      } else if (it.status === "cancelled") {
        completedOrCancelled += 1;
      } else {
        open += 1;
        if (it.status === "in_progress" && !activeItem) {
          activeItem = it;
        }
      }
    }
    if (!activeItem) {
      activeItem =
        todos.find((it) => it.status === "blocked") ??
        todos.find((it) => it.status === "pending");
    }
    return {
      total: todos.length,
      done,
      open,
      completedOrCancelled,
      activeItem,
    };
  }, [todos]);

  if (todos.length === 0 && !forceVisible) return null;

  const progressBadgeClass =
    stats.total === 0
      ? "bg-zinc-700 text-zinc-100"
      : stats.open === 0
        ? "bg-emerald-400 text-zinc-950"
        : "bg-amber-400 text-zinc-950";

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const content = draft.trim();
    if (!content || submitting) return;
    setSubmitting(true);
    try {
      await onAddTodo(content);
      setDraft("");
    } finally {
      setSubmitting(false);
    }
  };

  const handleUpdate = async (
    todoId: string,
    patch: { content?: string; status?: TodoStatus; note?: string | null },
  ) => {
    setBusyId(todoId);
    try {
      await onUpdateTodo(todoId, patch);
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (todoId: string) => {
    setBusyId(todoId);
    try {
      await onDeleteTodo(todoId);
    } finally {
      setBusyId(null);
    }
  };

  const handleClear = async (scope: "completed" | "all") => {
    if (clearing) return;
    setClearing(true);
    try {
      await onClearTodos(scope);
      if (scope === "all" && onCloseEmpty) {
        onCloseEmpty();
      }
    } finally {
      setClearing(false);
    }
  };

  return (
    <div className="mx-auto w-full max-w-4xl px-2 sm:px-4 pb-1.5">
      <div className="rounded-xl bg-agy-surface border border-white/[0.08] overflow-hidden shadow-sm">
        {/* Header / Collapsed bar */}
        <div className="flex items-center gap-2 px-3 py-1.5 min-h-[34px]">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="flex flex-1 min-w-0 items-center gap-2 text-left hover:opacity-90 transition-opacity"
            aria-expanded={expanded}
          >
            <ListChecks className="w-3.5 h-3.5 text-amber-300 shrink-0" />
            <span className="text-[11.5px] font-semibold text-zinc-100 shrink-0">
              Todo Checklist
            </span>
            <span
              className={`px-1.5 py-px rounded-full text-[10px] font-mono font-semibold shrink-0 ${progressBadgeClass}`}
            >
              {stats.done}/{stats.total}
            </span>
            {!expanded && stats.activeItem && (
              <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-400">
                {stats.activeItem.status === "in_progress" ? "Đang làm: " : ""}
                {stats.activeItem.content}
              </span>
            )}
            {!expanded && stats.total > 0 && stats.open === 0 && (
              <span className="min-w-0 flex-1 truncate text-[11px] text-emerald-300">
                Đã hoàn tất toàn bộ
              </span>
            )}
            {!expanded && stats.total === 0 && (
              <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-500">
                Chưa có mục nào — mở để thêm trước khi gửi
              </span>
            )}
          </button>
          <div className="flex items-center gap-1 shrink-0">
            {todos.length === 0 && onCloseEmpty && (
              <button
                type="button"
                onClick={onCloseEmpty}
                className="p-1 rounded-md text-zinc-500 hover:text-zinc-200 hover:bg-white/[0.06] transition-colors"
                title="Ẩn thanh checklist"
                aria-label="Ẩn thanh checklist"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors"
              aria-label={expanded ? "Thu gọn checklist" : "Mở rộng checklist"}
              title={expanded ? "Thu gọn" : "Mở rộng"}
            >
              {expanded ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronUp className="w-3.5 h-3.5" />
              )}
            </button>
          </div>
        </div>

        {/* Expanded list */}
        {expanded && (
          <div className="border-t border-white/[0.06] bg-agy-sidebar">
            {todos.length > 0 && (
              <ul className="max-h-56 overflow-y-auto divide-y divide-white/[0.05]">
                {todos.map((item) => {
                  const busy = busyId === item.id;
                  const meta = statusMeta(item.status);
                  const isDone = item.status === "done";
                  const isCancelled = item.status === "cancelled";
                  return (
                    <li
                      key={item.id}
                      className="group flex items-start gap-2 px-3 py-2 hover:bg-white/[0.03] transition-colors"
                    >
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void handleUpdate(item.id, { status: isDone ? "pending" : "done" })
                        }
                        className="mt-0.5 p-0.5 rounded text-zinc-400 hover:text-zinc-100 disabled:opacity-40 shrink-0"
                        title={isDone ? "Đánh dấu chưa xong" : "Đánh dấu hoàn thành"}
                        aria-label={isDone ? "Đánh dấu chưa xong" : "Đánh dấu hoàn thành"}
                      >
                        {busy ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-300" />
                        ) : isDone ? (
                          <span className="flex h-3.5 w-3.5 items-center justify-center rounded-sm bg-emerald-400 text-zinc-950">
                            <Check className="w-2.5 h-2.5 stroke-[3]" />
                          </span>
                        ) : item.status === "blocked" ? (
                          <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                        ) : isCancelled ? (
                          <Ban className="w-3.5 h-3.5 text-zinc-500" />
                        ) : item.status === "in_progress" ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-300" />
                        ) : (
                          <Circle className="w-3.5 h-3.5 text-zinc-500" />
                        )}
                      </button>

                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-start gap-2">
                          <span
                            className={`text-[12px] leading-snug break-words ${
                              isDone || isCancelled
                                ? "line-through text-zinc-500"
                                : "text-zinc-100"
                            }`}
                          >
                            {item.content}
                          </span>
                        </div>
                        {item.note && (
                          <p className="text-[11px] text-zinc-400 leading-snug break-words">
                            {item.note}
                          </p>
                        )}
                      </div>

                      <div className="flex items-center gap-1 shrink-0 pt-0.5">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            void handleUpdate(item.id, { status: nextStatus(item.status) })
                          }
                          title="Bấm để đổi trạng thái"
                          className={`px-1.5 py-px rounded-full text-[10px] font-mono font-medium transition-opacity hover:opacity-85 disabled:opacity-40 ${meta.badgeClass}`}
                        >
                          {meta.label}
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDelete(item.id)}
                          title="Xóa mục"
                          aria-label="Xóa mục"
                          className="p-1 rounded-md text-zinc-500 hover:text-rose-400 hover:bg-white/[0.06] sm:opacity-0 sm:group-hover:opacity-100 focus:opacity-100 transition-all disabled:opacity-30"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {/* Footer: quick-add + cleanup */}
            <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-t border-white/[0.06] bg-agy-canvas/40">
              <form onSubmit={(e) => void handleAdd(e)} className="flex flex-1 min-w-[160px] items-center gap-1.5">
                <input
                  ref={inputRef}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder="+ Thêm mục checklist..."
                  maxLength={500}
                  disabled={submitting}
                  className="flex-1 min-w-0 bg-agy-surface border border-white/[0.08] rounded-full px-3 py-1 text-base sm:text-[11.5px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-1 focus:ring-agy-accent/40 focus:border-amber-200/40"
                />
                <button
                  type="submit"
                  disabled={submitting || !draft.trim()}
                  className="px-2.5 py-1 rounded-full bg-agy-accent text-zinc-950 text-[11px] font-semibold flex items-center gap-1 hover:opacity-90 disabled:opacity-40 transition-opacity shrink-0"
                >
                  {submitting ? (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  ) : (
                    <Plus className="w-3 h-3" />
                  )}
                  <span>Thêm</span>
                </button>
              </form>

              {(stats.completedOrCancelled > 0 || stats.total > 0) && (
                <div className="flex items-center gap-1 shrink-0">
                  {stats.completedOrCancelled > 0 && (
                    <button
                      type="button"
                      disabled={clearing}
                      onClick={() => void handleClear("completed")}
                      className="px-2 py-1 rounded-full text-[10.5px] text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors disabled:opacity-40"
                    >
                      Xóa đã xong
                    </button>
                  )}
                  {stats.total > 0 && (
                    <button
                      type="button"
                      disabled={clearing}
                      onClick={() => void handleClear("all")}
                      className="px-2 py-1 rounded-full text-[10.5px] text-rose-400 hover:text-rose-300 hover:bg-white/[0.06] transition-colors disabled:opacity-40"
                    >
                      Xóa hết
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
