import assert from "node:assert/strict";
import test from "node:test";
import {
  createUndoHistory,
  extractUserPromptHistory,
  isCaretOnFirstLine,
  isCaretOnLastLine,
  pushUndoSnapshot,
  redoHistory,
  stepPromptHistory,
  TYPE_COALESCE_MS,
  undoHistory,
} from "./input-history.ts";

test("typing coalesces within window and word, preserves baseline, and splits on pause or word boundary", () => {
  let state = createUndoHistory("");

  // Initial typing creates step 1 and never overwrites baseline at index 0
  state = pushUndoSnapshot(state, "h", 1, "type", 1000);
  state = pushUndoSnapshot(state, "he", 2, "type", 1100);
  state = pushUndoSnapshot(state, "hel", 3, "type", 1200);
  state = pushUndoSnapshot(state, "hello", 4, "type", 1300); // length +2 is not single char -> wait let's test single-char "hell" then "hello"
  assert.equal(state.stack.length, 3); // "", "hel", "hello"

  // Reset and test clean word-by-word typing
  state = createUndoHistory("");
  state = pushUndoSnapshot(state, "h", 1, "type", 1000);
  state = pushUndoSnapshot(state, "hi", 2, "type", 1100);
  state = pushUndoSnapshot(state, "hi ", 3, "type", 1200);
  assert.equal(state.stack.length, 2);
  assert.equal(state.stack[0]?.value, "");
  assert.equal(state.stack[1]?.value, "hi ");

  // Typing 't' after whitespace starts a new word -> separate undo step
  state = pushUndoSnapshot(state, "hi t", 4, "type", 1300);
  state = pushUndoSnapshot(state, "hi th", 5, "type", 1350);
  assert.equal(state.stack.length, 3);
  assert.equal(state.stack[2]?.value, "hi th");

  // Typing after pause > TYPE_COALESCE_MS -> separate undo step
  state = pushUndoSnapshot(state, "hi the", 6, "type", 1350 + TYPE_COALESCE_MS + 50);
  assert.equal(state.stack.length, 4);

  const u1 = undoHistory(state);
  assert.ok(u1);
  assert.equal(u1.snapshot.value, "hi th");
  const u2 = undoHistory(u1.state);
  assert.ok(u2);
  assert.equal(u2.snapshot.value, "hi ");
  const u3 = undoHistory(u2.state);
  assert.ok(u3);
  assert.equal(u3.snapshot.value, "");
  assert.equal(undoHistory(u3.state), null);
});

test("paste creates discrete undo and redo steps across typing and empty input", () => {
  let state = createUndoHistory("");
  state = pushUndoSnapshot(state, "a", 1, "type", 1000);
  state = pushUndoSnapshot(state, "ab", 2, "type", 1050);
  state = pushUndoSnapshot(state, "abc", 3, "type", 1100);
  state = pushUndoSnapshot(state, "abcdef", 6, "paste", 1150);

  assert.equal(state.stack.length, 3);

  const u1 = undoHistory(state);
  assert.ok(u1);
  assert.equal(u1.snapshot.value, "abc");
  assert.equal(u1.snapshot.caret, 3);

  const u2 = undoHistory(u1.state);
  assert.ok(u2);
  assert.equal(u2.snapshot.value, "");
  assert.equal(u2.snapshot.caret, 0);

  const r1 = redoHistory(u2.state);
  assert.ok(r1);
  assert.equal(r1.snapshot.value, "abc");

  const r2 = redoHistory(r1.state);
  assert.ok(r2);
  assert.equal(r2.snapshot.value, "abcdef");
  assert.equal(r2.snapshot.caret, 6);
  assert.equal(redoHistory(r2.state), null);

  // Paste directly into empty input -> undo restores empty
  let emptyPaste = createUndoHistory("");
  emptyPaste = pushUndoSnapshot(emptyPaste, "pasted text", 11, "paste", 2000);
  const undoneEmpty = undoHistory(emptyPaste);
  assert.ok(undoneEmpty);
  assert.equal(undoneEmpty.snapshot.value, "");
  assert.equal(undoneEmpty.snapshot.caret, 0);
});

test("new edit after undo clears redo tail", () => {
  let state = createUndoHistory("");
  state = pushUndoSnapshot(state, "first", 5, "paste", 100);
  state = pushUndoSnapshot(state, "first second", 12, "paste", 200);

  const undone = undoHistory(state);
  assert.ok(undone);
  assert.equal(undone.snapshot.value, "first");

  const branched = pushUndoSnapshot(undone.state, "first alt", 9, "paste", 300);
  assert.equal(redoHistory(branched), null);
  assert.equal(branched.stack.length, 3);
  assert.equal(branched.stack[2]?.value, "first alt");
});

test("extractUserPromptHistory filters system/empty turns and collapses consecutive duplicates", () => {
  const history = extractUserPromptHistory([
    { prompt: "first prompt", trigger: "user" },
    { prompt: "system wakeup", trigger: "wakeup" },
    { prompt: "scheduled job", trigger: "schedule" },
    { prompt: "   " },
    { prompt: "first prompt" }, // now consecutive after filtering wakeup/schedule/blank
    { prompt: "second prompt" },
    { prompt: "first prompt" }, // non-consecutive repeat is kept
  ]);

  assert.deepEqual(history, ["first prompt", "second prompt", "first prompt"]);
});

test("stepPromptHistory recalls latest on empty ArrowUp, cycles, restores on ArrowDown, and respects drafts/multiline", () => {
  const history = ["older prompt", "line1\nline2"];

  // ArrowUp on non-empty user draft does not overwrite draft
  assert.equal(
    stepPromptHistory({
      direction: "up",
      history,
      cursor: null,
      stash: "",
      draft: "typing something",
      caret: 16,
    }),
    null,
  );

  // ArrowUp on empty draft fills latest prompt
  const s1 = stepPromptHistory({
    direction: "up",
    history,
    cursor: null,
    stash: "",
    draft: "",
    caret: 0,
  });
  assert.deepEqual(s1, {
    handled: true,
    nextCursor: 1,
    nextStash: "",
    nextDraft: "line1\nline2",
  });

  // In multiline recalled prompt, ArrowUp on line 2 lets browser move caret up to line 1
  assert.equal(
    stepPromptHistory({
      direction: "up",
      history,
      cursor: s1.nextCursor,
      stash: s1.nextStash,
      draft: s1.nextDraft,
      caret: s1.nextDraft.length,
    }),
    null,
  );

  // ArrowUp when caret is on first line cycles to older prompt
  const s2 = stepPromptHistory({
    direction: "up",
    history,
    cursor: s1.nextCursor,
    stash: s1.nextStash,
    draft: s1.nextDraft,
    caret: 2,
  });
  assert.deepEqual(s2, {
    handled: true,
    nextCursor: 0,
    nextStash: "",
    nextDraft: "older prompt",
  });

  // ArrowUp at oldest clamps at index 0
  const s3 = stepPromptHistory({
    direction: "up",
    history,
    cursor: s2.nextCursor,
    stash: s2.nextStash,
    draft: s2.nextDraft,
    caret: 0,
  });
  assert.deepEqual(s3, {
    handled: true,
    nextCursor: 0,
    nextStash: "",
    nextDraft: "older prompt",
  });

  // ArrowDown cycles forward back to multiline prompt
  const s4 = stepPromptHistory({
    direction: "down",
    history,
    cursor: s3.nextCursor,
    stash: s3.nextStash,
    draft: s3.nextDraft,
    caret: 5,
  });
  assert.deepEqual(s4, {
    handled: true,
    nextCursor: 1,
    nextStash: "",
    nextDraft: "line1\nline2",
  });

  // ArrowDown on line 1 of multiline prompt moves caret down naturally instead of leaving history
  assert.equal(
    stepPromptHistory({
      direction: "down",
      history,
      cursor: s4.nextCursor,
      stash: s4.nextStash,
      draft: s4.nextDraft,
      caret: 2,
    }),
    null,
  );

  // ArrowDown on last line of latest prompt exits history back to empty stash
  const s5 = stepPromptHistory({
    direction: "down",
    history,
    cursor: s4.nextCursor,
    stash: s4.nextStash,
    draft: s4.nextDraft,
    caret: s4.nextDraft.length,
  });
  assert.deepEqual(s5, {
    handled: true,
    nextCursor: null,
    nextStash: "",
    nextDraft: "",
  });

  assert.equal(isCaretOnFirstLine("a\nb", 1), true);
  assert.equal(isCaretOnFirstLine("a\nb", 2), false);
  assert.equal(isCaretOnLastLine("a\nb", 1), false);
  assert.equal(isCaretOnLastLine("a\nb", 2), true);
});
