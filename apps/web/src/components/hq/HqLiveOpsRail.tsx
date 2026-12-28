import type {
  HqApprovalItem,
  HqProjectLock,
  HqReplyRef,
  HqTaskRecord,
} from "@studio/protocol";
import {
  Check,
  CornerUpLeft,
  Eye,
  Loader2,
  Lock,
  ShieldAlert,
  X,
} from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/Button";
import type { HqPeekTarget } from "./HqTaskCard";

function statusDotClass(status: HqTaskRecord["status"]): string {
  switch (status) {
    case "completed":
      return "bg-emerald-400";
    case "failed":
      return "bg-rose-500";
    case "cancelled":
      return "bg-zinc-600";
    case "awaiting_approval":
    case "ready_to_deploy":
      return "bg-amber-400";
    default:
      return "bg-coastal-500 animate-pulse";
  }
}

function statusShortLabel(status: HqTaskRecord["status"]): string {
  switch (status) {
    case "queued":
      return "Chờ";
    case "routing":
      return "Điều phối";
    case "running":
      return "Chạy";
    case "reviewing":
      return "Review";
    case "awaiting_approval":
      return "Chờ duyệt";
    case "ready_to_deploy":
      return "Chờ deploy";
    case "deploying":
      return "Deploy";
    case "completed":
      return "Xong";
    case "failed":
      return "Lỗi";
    case "cancelled":
      return "Huỷ";
  }
}

export function HqLiveOpsRail({
  pendingApprovals,
  activeTasks,
  recentTasks,
  locks,
  projectNameById,
  onDecideApproval,
  onCancelTask,
  onPeek,
  onReplyCard,
  onReleaseLock,
}: {
  pendingApprovals: HqApprovalItem[];
  activeTasks: HqTaskRecord[];
  recentTasks: HqTaskRecord[];
  locks: HqProjectLock[];
  projectNameById: Map<string, string>;
  onDecideApproval: (approvalId: string, decision: "approve" | "reject") => Promise<void>;
  onCancelTask: (taskId: string) => Promise<void>;
  onPeek: (target: HqPeekTarget) => void;
  onReplyCard: (ref: HqReplyRef) => void;
  onReleaseLock?: (projectId: string) => Promise<void>;
}) {
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const [busyCancelId, setBusyCancelId] = useState<string | null>(null);
  const [busyUnlockId, setBusyUnlockId] = useState<string | null>(null);

  const handleDecide = async (id: string, decision: "approve" | "reject") => {
    setBusyApprovalId(id);
    try {
      await onDecideApproval(id, decision);
    } finally {
      setBusyApprovalId(null);
    }
  };

  const handleCancel = async (taskId: string) => {
    setBusyCancelId(taskId);
    try {
      await onCancelTask(taskId);
    } finally {
      setBusyCancelId(null);
    }
  };

  const handleUnlock = async (projectId: string) => {
    if (!onReleaseLock) return;
    setBusyUnlockId(projectId);
    try {
      await onReleaseLock(projectId);
    } finally {
      setBusyUnlockId(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto px-3 py-3 space-y-5 text-xs">
      {/* Pending Approvals */}
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2 px-1">
          <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
            <ShieldAlert aria-hidden="true" className="w-3.5 h-3.5 text-amber-400" />
            <span>Chờ duyệt</span>
          </h3>
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-mono tabular-nums font-semibold ${
              pendingApprovals.length > 0
                ? "bg-amber-400 text-zinc-950"
                : "bg-zinc-700 text-zinc-100"
            }`}
          >
            {pendingApprovals.length}
          </span>
        </div>

        {pendingApprovals.length === 0 ? (
          <p className="px-1 text-[11px] text-zinc-500">Không có yêu cầu chờ duyệt.</p>
        ) : (
          <div className="space-y-2">
            {pendingApprovals.map((item) => {
              const busy = busyApprovalId === item.id;
              const projName = item.projectName ?? (item.projectId ? projectNameById.get(item.projectId) : undefined);
              return (
                <article
                  key={item.id}
                  className="rounded-2xl border border-white/[0.08] bg-agy-surface p-2.5 space-y-2"
                >
                  <div className="flex items-center justify-between gap-1.5 flex-wrap">
                    {projName && (
                      <span className="rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-semibold text-zinc-100">
                        {projName}
                      </span>
                    )}
                    <span
                      className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                        item.payload.requiresRestart
                          ? "bg-amber-400 text-zinc-950"
                          : "bg-emerald-400 text-zinc-950"
                      }`}
                    >
                      {item.payload.requiresRestart ? "Restart" : "Web-only"}
                    </span>
                  </div>
                  <p className="text-[12px] font-medium text-zinc-100 leading-snug break-words">
                    {item.summary}
                  </p>
                  {item.payload.commitMessage && (
                    <p className="text-[10.5px] font-mono text-zinc-400 truncate">
                      {item.payload.commitMessage}
                    </p>
                  )}
                  <div className="flex items-center gap-1.5 pt-0.5">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busy}
                      onClick={() => void handleDecide(item.id, "approve")}
                      className="flex-1 justify-center gap-1 font-semibold h-7 text-[11px] px-2.5"
                    >
                      {busy ? (
                        <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                      ) : (
                        <Check aria-hidden="true" className="w-3 h-3" />
                      )}
                      <span>Duyệt</span>
                    </Button>
                    <Button
                      size="sm"
                      variant="subtle"
                      disabled={busy}
                      onClick={() => void handleDecide(item.id, "reject")}
                      className="h-7 text-[11px] px-2.5"
                    >
                      Từ chối
                    </Button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Active Tasks */}
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2 px-1">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
            Đang chạy
          </h3>
          <span className="rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-mono tabular-nums font-medium text-zinc-100">
            {activeTasks.length}
          </span>
        </div>

        {activeTasks.length === 0 ? (
          <p className="px-1 text-[11px] text-zinc-500">Không có tác vụ đang chạy.</p>
        ) : (
          <div className="space-y-1.5">
            {activeTasks.map((task) => {
              const projName = task.projectName ?? (task.projectId ? projectNameById.get(task.projectId) : undefined);
              const canPeek = Boolean(task.workerSessionId && task.workerTurnId);
              const canCancel = task.status !== "completed" && task.status !== "failed" && task.status !== "cancelled";
              return (
                <div
                  key={task.id}
                  className="rounded-2xl border border-white/[0.06] bg-agy-surface px-2.5 py-2 space-y-1"
                >
                  <div className="flex items-center justify-between gap-1.5 min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDotClass(task.status)}`} />
                      <span className="truncate font-semibold text-zinc-200 text-[11px]">
                        {projName ?? "Hub"}
                      </span>
                    </div>
                    <span className="text-[10px] text-agy-secondary shrink-0">
                      {statusShortLabel(task.status)}
                    </span>
                  </div>
                  <p className="text-[11.5px] text-zinc-300 line-clamp-2 break-words">
                    {task.headline || task.rolePath}
                  </p>
                  <div className="flex items-center justify-between gap-1 pt-0.5">
                    <span className="text-[10px] text-zinc-500 truncate">{task.rolePath}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      {canPeek && (
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          title="Xem kết quả"
                          aria-label="Xem kết quả"
                          onClick={() =>
                            onPeek({
                              sessionId: task.workerSessionId!,
                              turnId: task.workerTurnId!,
                              title: task.headline,
                              projectName: projName,
                              rolePath: task.rolePath,
                              taskId: task.id,
                              needsDeploy: task.needsDeploy,
                            })
                          }
                        >
                          <Eye aria-hidden="true" className="w-3 h-3" />
                        </Button>
                      )}
                      {canCancel && (
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          title="Huỷ tác vụ"
                          aria-label="Huỷ tác vụ"
                          disabled={busyCancelId === task.id}
                          onClick={() => void handleCancel(task.id)}
                        >
                          {busyCancelId === task.id ? (
                            <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
                          ) : (
                            <X aria-hidden="true" className="w-3 h-3" />
                          )}
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Active Write Locks */}
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2 px-1">
          <h3 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
            <Lock aria-hidden="true" className="w-3 h-3 text-agy-accent" />
            <span>Khoá ghi (@devops / Coder)</span>
          </h3>
          <span className="rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-mono tabular-nums font-medium text-zinc-100">
            {locks.length}
          </span>
        </div>
        {locks.length === 0 ? (
          <p className="px-1 text-[11px] text-zinc-500">Tất cả project đang rảnh.</p>
        ) : (
          <div className="space-y-1.5">
            {locks.map((lock) => (
              <div
                key={lock.projectId}
                className="flex items-center justify-between gap-2 rounded-2xl border border-white/[0.06] bg-agy-surface px-2.5 py-2"
              >
                <div className="min-w-0">
                  <p className="text-[11.5px] font-medium text-zinc-100 truncate">
                    {projectNameById.get(lock.projectId) ?? lock.projectId}
                  </p>
                  <p className="text-[10px] text-zinc-400 truncate">
                    {lock.ownerRole} · {lock.reason}
                  </p>
                </div>
                {onReleaseLock && (
                  <Button
                    size="sm"
                    variant="subtle"
                    disabled={busyUnlockId === lock.projectId}
                    onClick={() => void handleUnlock(lock.projectId)}
                    className="h-6 px-2 text-[10px] shrink-0"
                  >
                    Gỡ
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Recent Tasks */}
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-2 px-1">
          <h3 className="text-[11px] font-semibold uppercase tracking-wide text-zinc-400">
            Gần đây
          </h3>
          <span className="rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-mono tabular-nums font-medium text-zinc-100">
            {recentTasks.length}
          </span>
        </div>
        {recentTasks.length === 0 ? (
          <p className="px-1 text-[11px] text-zinc-500">Chưa có tác vụ hoàn thành.</p>
        ) : (
          <div className="space-y-1">
            {recentTasks.slice(0, 8).map((task) => {
              const projName = task.projectName ?? (task.projectId ? projectNameById.get(task.projectId) : undefined);
              const canPeek = Boolean(task.workerSessionId && task.workerTurnId);
              return (
                <div
                  key={task.id}
                  className="group flex items-start justify-between gap-2 rounded-xl px-2 py-1.5 hover:bg-white/[0.04] transition-colors"
                >
                  <button
                    type="button"
                    disabled={!canPeek}
                    onClick={() => {
                      if (!canPeek) return;
                      onPeek({
                        sessionId: task.workerSessionId!,
                        turnId: task.workerTurnId!,
                        title: task.headline,
                        projectName: projName,
                        rolePath: task.rolePath,
                        taskId: task.id,
                        needsDeploy: task.needsDeploy,
                      });
                    }}
                    className={`min-w-0 flex-1 text-left space-y-0.5 ${canPeek ? "cursor-pointer" : "cursor-default"}`}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${statusDotClass(task.status)}`} />
                      <span className="text-[10.5px] font-semibold text-zinc-300 truncate">
                        {projName ?? "Hub"}
                      </span>
                      {task.commitSha && (
                        <span className="text-[10px] font-mono tabular-nums text-zinc-500 shrink-0">
                          {task.commitSha.slice(0, 7)}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-zinc-400 truncate">{task.headline}</p>
                  </button>
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    title="Lệnh tiếp"
                    aria-label="Lệnh tiếp"
                    onClick={() =>
                      onReplyCard({
                        taskId: task.id,
                        projectId: task.projectId,
                        sessionId: task.workerSessionId,
                        turnId: task.workerTurnId,
                        label: [projName, task.headline].filter(Boolean).join(" · ").slice(0, 120),
                      })
                    }
                    className="opacity-70 group-hover:opacity-100 shrink-0"
                  >
                    <CornerUpLeft aria-hidden="true" className="w-3 h-3" />
                  </Button>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
