import assert from "node:assert/strict";
import test from "node:test";
import { sortTodosForDisplay } from "./session-todos.ts";

function item(id, status, position = 0) {
  return {
    id,
    content: id,
    status,
    position,
    createdAt: 1,
    updatedAt: 1,
  };
}

test("sortTodosForDisplay prioritizes doing and pending before blocked, done, and cancelled", () => {
  const input = [
    item("done-1", "done", 0),
    item("cancelled-1", "cancelled", 1),
    item("pending-1", "pending", 2),
    item("blocked-1", "blocked", 3),
    item("doing-1", "in_progress", 4),
    item("done-2", "done", 5),
    item("pending-2", "pending", 6),
    item("doing-2", "in_progress", 7),
    item("blocked-2", "blocked", 8),
    item("cancelled-2", "cancelled", 9),
  ];
  const snapshot = input.map((it) => it.id);

  const sorted = sortTodosForDisplay(input);

  assert.deepEqual(
    sorted.map((it) => it.id),
    [
      "doing-1",
      "doing-2",
      "pending-1",
      "pending-2",
      "blocked-1",
      "blocked-2",
      "done-1",
      "done-2",
      "cancelled-1",
      "cancelled-2",
    ],
  );
  // Original array must not be mutated
  assert.deepEqual(
    input.map((it) => it.id),
    snapshot,
  );
});
