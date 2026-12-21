import assert from "node:assert/strict";
import test from "node:test";
import { resolveLiveEnterTurnIds } from "./turn-enter.ts";

const DRAFT = "__draft__";
const state = (sessionId, turnIds) => ({ sessionId, turnIds });

test("initial load / session switch never animates existing history", () => {
  assert.deepEqual(
    resolveLiveEnterTurnIds(state(null, []), state("s1", ["t1", "t2", "t3"]), DRAFT),
    [],
  );
  assert.deepEqual(
    resolveLiveEnterTurnIds(state("s1", ["t1", "t2"]), state("s2", ["x1", "x2"]), DRAFT),
    [],
  );
});

test("appending a new live turn animates only the newly added turns", () => {
  assert.deepEqual(
    resolveLiveEnterTurnIds(state("s1", ["t1", "t2"]), state("s1", ["t1", "t2", "t3"]), DRAFT),
    ["t3"],
  );
  assert.deepEqual(
    resolveLiveEnterTurnIds(
      state("s1", ["t1"]),
      state("s1", ["t1", "t2", "t3"]),
      DRAFT,
    ),
    ["t2", "t3"],
  );
});

test("loading older turns (prepend) does not animate", () => {
  assert.deepEqual(
    resolveLiveEnterTurnIds(
      state("s1", ["t5", "t6"]),
      state("s1", ["t1", "t2", "t3", "t4", "t5", "t6"]),
      DRAFT,
    ),
    [],
  );
});

test("optimistic turn id reconciled to server id in place does not re-animate", () => {
  assert.deepEqual(
    resolveLiveEnterTurnIds(state("s1", ["opt-1"]), state("s1", ["turn_1"]), DRAFT),
    [],
  );
});

test("turn removal / revert does not animate", () => {
  assert.deepEqual(
    resolveLiveEnterTurnIds(state("s1", ["t1", "t2", "t3"]), state("s1", ["t1"]), DRAFT),
    [],
  );
});

test("first optimistic turn of a draft conversation animates", () => {
  assert.deepEqual(
    resolveLiveEnterTurnIds(state(DRAFT, []), state("s-new", ["opt-abc"]), DRAFT),
    ["opt-abc"],
  );
  // Opening an existing session with a single real turn from draft does not.
  assert.deepEqual(
    resolveLiveEnterTurnIds(state(DRAFT, []), state("s-old", ["turn_9"]), DRAFT),
    [],
  );
});
