import type { SessionTodoItem, TodoStatus } from "@studio/protocol";

const DISPLAY_STATUS_RANK: Record<TodoStatus, number> = {
  in_progress: 0,
  pending: 1,
  blocked: 2,
  done: 3,
  cancelled: 4,
};

/**
 * Sort todos for the expanded checklist view: doing (`in_progress`) first,
 * then queued (`pending`), then `blocked`, then `done`, then `cancelled`,
 * preserving original order within each status group.
 */
export function sortTodosForDisplay(
  todos: readonly SessionTodoItem[],
): SessionTodoItem[] {
  return todos
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const rankDiff =
        (DISPLAY_STATUS_RANK[a.item.status] ?? 99) -
        (DISPLAY_STATUS_RANK[b.item.status] ?? 99);
      return rankDiff !== 0 ? rankDiff : a.idx - b.idx;
    })
    .map((entry) => entry.item);
}
