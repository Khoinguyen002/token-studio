export type EditSource =
  | "type"
  | "paste"
  | "newline"
  | "chip"
  | "history"
  | "external"
  | "undo"
  | "redo";

export interface UndoSnapshot {
  value: string;
  caret: number;
  source: EditSource;
  timestamp: number;
}

export interface UndoHistoryState {
  stack: UndoSnapshot[];
  index: number;
}

export const MAX_UNDO_HISTORY = 100;
export const TYPE_COALESCE_MS = 650;

/**
 * Create an undo/redo history initialized with a single baseline snapshot.
 */
export function createUndoHistory(value = "", caret = value.length): UndoHistoryState {
  return {
    stack: [{ value, caret, source: "external", timestamp: 0 }],
    index: 0,
  };
}

/**
 * Push a new edit snapshot onto the undo stack, coalescing rapid single-char typing
 * within the same word while keeping discrete steps for paste, chips, newlines, and pauses.
 */
export function pushUndoSnapshot(
  state: UndoHistoryState,
  nextValue: string,
  nextCaret: number,
  source: EditSource,
  now = Date.now(),
): UndoHistoryState {
  const curr = state.stack[state.index];
  if (!curr) {
    return createUndoHistory(nextValue, nextCaret);
  }

  if (nextValue === curr.value) {
    if (nextCaret === curr.caret) return state;
    const nextStack = state.stack.slice();
    nextStack[state.index] = { ...curr, caret: nextCaret };
    return { stack: nextStack, index: state.index };
  }

  const base = state.stack.slice(0, state.index + 1);

  if (
    source === "type" &&
    curr.source === "type" &&
    state.index > 0 &&
    now - curr.timestamp <= TYPE_COALESCE_MS
  ) {
    const prev = base[state.index - 1]!;
    const prevDelta = curr.value.length - prev.value.length;
    const currDelta = nextValue.length - curr.value.length;

    const isSequentialInsert =
      prevDelta > 0 &&
      currDelta === 1 &&
      nextCaret === curr.caret + 1 &&
      nextValue.slice(0, curr.caret) === curr.value.slice(0, curr.caret) &&
      nextValue.slice(nextCaret) === curr.value.slice(curr.caret);

    let shouldCoalesce = false;
    if (isSequentialInsert) {
      const insertedChar = nextValue.slice(curr.caret, nextCaret);
      const charBefore = curr.caret > 0 ? (curr.value[curr.caret - 1] ?? "") : "";
      const startsNewWord = charBefore !== "" && /\s/.test(charBefore) && /\S/.test(insertedChar);
      if (insertedChar !== "\n" && !startsNewWord) {
        shouldCoalesce = true;
      }
    } else if (
      prevDelta < 0 &&
      currDelta === -1 &&
      (nextCaret === curr.caret - 1 || nextCaret === curr.caret)
    ) {
      shouldCoalesce = true;
    }

    if (shouldCoalesce) {
      base[state.index] = {
        value: nextValue,
        caret: nextCaret,
        source: "type",
        timestamp: now,
      };
      return { stack: base, index: state.index };
    }
  }

  const nextStack = [
    ...base,
    {
      value: nextValue,
      caret: nextCaret,
      source,
      timestamp: now,
    },
  ];
  if (nextStack.length > MAX_UNDO_HISTORY) {
    nextStack.splice(0, nextStack.length - MAX_UNDO_HISTORY);
  }
  return {
    stack: nextStack,
    index: nextStack.length - 1,
  };
}

/**
 * Step backward one snapshot in the undo history, or return null at the bottom of the stack.
 */
export function undoHistory(
  state: UndoHistoryState,
): { state: UndoHistoryState; snapshot: UndoSnapshot } | null {
  if (state.index <= 0) return null;
  const nextIndex = state.index - 1;
  const snapshot = state.stack[nextIndex];
  if (!snapshot) return null;
  return {
    state: { stack: state.stack, index: nextIndex },
    snapshot,
  };
}

/**
 * Step forward one snapshot in the redo history, or return null at the top of the stack.
 */
export function redoHistory(
  state: UndoHistoryState,
): { state: UndoHistoryState; snapshot: UndoSnapshot } | null {
  if (state.index >= state.stack.length - 1) return null;
  const nextIndex = state.index + 1;
  const snapshot = state.stack[nextIndex];
  if (!snapshot) return null;
  return {
    state: { stack: state.stack, index: nextIndex },
    snapshot,
  };
}

/**
 * Extract ordered non-empty user prompts (oldest to newest), deduplicating consecutive repeats.
 */
export function extractUserPromptHistory(
  turns: Array<{ prompt: string; trigger?: string }>,
): string[] {
  const list: string[] = [];
  for (const t of turns) {
    if (t.trigger && t.trigger !== "user") continue;
    if (t.prompt.trim().length === 0) continue;
    if (list[list.length - 1] === t.prompt) continue;
    list.push(t.prompt);
  }
  return list;
}

/**
 * Return true when the caret sits on the first line of the value.
 */
export function isCaretOnFirstLine(value: string, caret: number): boolean {
  const clamped = Math.max(0, Math.min(caret, value.length));
  return !value.slice(0, clamped).includes("\n");
}

/**
 * Return true when the caret sits on the last line of the value.
 */
export function isCaretOnLastLine(value: string, caret: number): boolean {
  const clamped = Math.max(0, Math.min(caret, value.length));
  return !value.slice(clamped).includes("\n");
}

/**
 * Compute the next prompt-history navigation state for ArrowUp / ArrowDown in the composer.
 */
export function stepPromptHistory(params: {
  direction: "up" | "down";
  history: string[];
  cursor: number | null;
  stash: string;
  draft: string;
  caret: number;
}): { handled: boolean; nextCursor: number | null; nextStash: string; nextDraft: string } | null {
  const { direction, history, cursor, stash, draft, caret } = params;
  if (history.length === 0) return null;

  if (direction === "up") {
    if (cursor === null) {
      if (draft.length > 0) return null;
      return {
        handled: true,
        nextCursor: history.length - 1,
        nextStash: draft,
        nextDraft: history[history.length - 1]!,
      };
    }

    if (!isCaretOnFirstLine(draft, caret)) return null;

    if (cursor > 0) {
      return {
        handled: true,
        nextCursor: cursor - 1,
        nextStash: stash,
        nextDraft: history[cursor - 1]!,
      };
    }

    return {
      handled: true,
      nextCursor: 0,
      nextStash: stash,
      nextDraft: draft,
    };
  }

  if (cursor === null) return null;
  if (!isCaretOnLastLine(draft, caret)) return null;

  if (cursor < history.length - 1) {
    return {
      handled: true,
      nextCursor: cursor + 1,
      nextStash: stash,
      nextDraft: history[cursor + 1]!,
    };
  }

  return {
    handled: true,
    nextCursor: null,
    nextStash: "",
    nextDraft: stash,
  };
}
