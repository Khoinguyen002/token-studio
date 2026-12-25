import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { SessionTodoItem, TodoStatus } from "@studio/protocol";
import { sortTodosForDisplay } from "./session-todos";
import { Button } from "../ui/Button";
import {
  AlertTriangle,
  Ban,
  Check,
  ChevronDown,
  ChevronUp,
  Circle,
  ListChecks,
  Loader2,
  Trash2,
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
  onUpdateTodo: (
    todoId: string,
    patch: { content?: string; status?: TodoStatus; note?: string | null },
  ) => Promise<void>;
  onDeleteTodo: (todoId: string) => Promise<void>;
  onClearTodos: (scope: "completed" | "all") => Promise<void>;
}

export function SessionTodoBar({
  todos,
  onUpdateTodo,
  onDeleteTodo,
  onClearTodos,
}: SessionTodoBarProps) {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  const [confirmClear, setConfirmClear] = useState(false);
  const clearTrigger = useRef<HTMLButtonElement>(null);
  const cancelClear = () => {
    setConfirmClear(false);
    requestAnimationFrame(() => clearTrigger.current?.focus());
  };
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);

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

  const orderedTodos = useMemo(() => sortTodosForDisplay(todos), [todos]);

  useEffect(() => {
    if (stats.open === 0) setConfirmClear(false);
  }, [stats.open]);

  if (stats.open === 0) return null;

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
            onClick={() => {
              setConfirmClear(false);
              setExpanded((v) => !v);
            }}
            className="flex flex-1 min-w-0 items-center gap-2 text-left hover:opacity-90 transition-opacity"
            aria-expanded={expanded}
            aria-controls={panelId}
          >
            <ListChecks aria-hidden="true" className="w-3.5 h-3.5 text-amber-300 shrink-0" />
            <span className="text-[11.5px] font-semibold text-zinc-100 shrink-0">
              Todo Checklist
            </span>
            <span className="px-1.5 py-px rounded-full text-[10px] font-mono tabular-nums font-semibold shrink-0 bg-amber-400 text-zinc-950">
              {stats.done}/{stats.total}
            </span>
            {!expanded && stats.activeItem && (
              <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-400">
                {stats.activeItem.status === "in_progress" ? "Đang làm: " : ""}
                {stats.activeItem.content}
              </span>
            )}
            <span className="ml-auto shrink-0 p-1 text-zinc-400">
              {expanded ? (
                <ChevronDown aria-hidden="true" className="w-3.5 h-3.5" />
              ) : (
                <ChevronUp aria-hidden="true" className="w-3.5 h-3.5" />
              )}
            </span>
          </button>
        </div>

        {/* Expanded list */}
        {expanded && (
          <div id={panelId} className="border-t border-white/[0.06] bg-agy-sidebar">
            <ul className="max-h-56 overflow-y-auto overscroll-contain divide-y divide-white/[0.05]">
              {orderedTodos.map((item) => {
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
                      aria-pressed={isDone}
                      aria-label={`Đánh dấu hoàn thành “${item.content}”`}
                    >
                      {busy ? (
                        <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin text-amber-300" />
                      ) : isDone ? (
                        <span className="flex h-3.5 w-3.5 items-center justify-center rounded-sm bg-emerald-400 text-zinc-950">
                          <Check aria-hidden="true" className="w-2.5 h-2.5 stroke-[3]" />
                        </span>
                      ) : item.status === "blocked" ? (
                        <AlertTriangle aria-hidden="true" className="w-3.5 h-3.5 text-amber-400" />
                      ) : isCancelled ? (
                        <Ban aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500" />
                      ) : item.status === "in_progress" ? (
                        <Circle aria-hidden="true" className="w-3.5 h-3.5 fill-amber-300 text-amber-300" />
                      ) : (
                        <Circle aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500" />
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
                        aria-label={`Đổi trạng thái “${item.content}” (hiện: ${meta.label})`}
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
                        className="p-1 rounded-md text-zinc-500 hover:text-rose-400 hover:bg-white/[0.06] sm:opacity-0 sm:group-hover:opacity-100 focus-visible:opacity-100 group-focus-within:opacity-100 transition-[opacity,color,background-color] disabled:opacity-30"
                      >
                        <Trash2 aria-hidden="true" className="w-3 h-3" />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>

            {/* Footer: cleanup actions only */}
            <div className="flex items-center justify-end gap-1 px-3 py-1.5 border-t border-white/[0.06] bg-agy-canvas/40">
              {!confirmClear && stats.completedOrCancelled > 0 && (
                <button
                  type="button"
                  disabled={clearing}
                  onClick={() => void handleClear("completed")}
                  className="px-2 py-1 rounded-full text-[10.5px] text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors disabled:opacity-40"
                >
                  Xóa đã xong
                </button>
              )}
              <button
                ref={clearTrigger}
                hidden={confirmClear}
                type="button"
                disabled={clearing}
                onClick={() => setConfirmClear(true)}
                className="px-2 py-1 rounded-full text-[10.5px] text-rose-400 hover:text-rose-300 hover:bg-white/[0.06] transition-colors disabled:opacity-40"
              >
                Xóa hết
              </button>
              {confirmClear && (
                <div
                  className="flex items-center gap-2 text-xs text-zinc-200"
                  onKeyDown={(event) => {
                    if (event.key !== "Escape") return;
                    event.preventDefault();
                    event.stopPropagation();
                    cancelClear();
                  }}
                >
                  Xóa tất cả mục?
                  <Button variant="danger" size="sm" onClick={() => {
                    setConfirmClear(false);
                    void handleClear("all");
                  }}>
                    Xóa hết
                  </Button>
                  <Button autoFocus variant="secondary" size="sm" onClick={cancelClear}>Huỷ</Button>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
