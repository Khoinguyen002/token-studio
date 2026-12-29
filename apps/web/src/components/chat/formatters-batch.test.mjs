import { test } from "node:test";
import assert from "node:assert/strict";
import { buildTurnTimelineSegments } from "./formatters.ts";

let seq = 0;
function tool(name, startedAt, finishedAt) {
  seq += 1;
  return { id: `t${seq}`, name, input: {}, startedAt, finishedAt };
}
function turnWith(tools, adapterId = "muse") {
  return {
    id: "turn1",
    adapterId,
    tools,
    blocks: tools.map((t) => ({ type: "tool", toolCallId: t.id, startedAt: t.startedAt })),
  };
}
function batchSizes(turn) {
  return buildTurnTimelineSegments(turn)
    .filter((s) => s.kind === "activity")
    .map((s) => s.tools.length);
}

test("cap: 20 inspect tools split into batches of at most 8", () => {
  const tools = Array.from({ length: 20 }, (_, i) => tool("node_read", i * 1000, i * 1000 + 500));
  assert.deepEqual(batchSizes(turnWith(tools)), [8, 8, 4]);
});

test("gap: silent gap over 10s starts a new batch", () => {
  const tools = [
    tool("node_read", 0, 500),
    tool("node_grep", 1000, 1500),
    tool("node_read", 20_000, 20_500),
    tool("node_read", 21_000, 21_500),
  ];
  assert.deepEqual(batchSizes(turnWith(tools)), [2, 2]);
});

test("phase: inspect -> edit splits once batch has 3 tools", () => {
  const tools = [
    tool("node_read", 0, 500),
    tool("node_grep", 1000, 1500),
    tool("node_read", 2000, 2500),
    tool("node_edit", 3000, 3500),
    tool("node_edit", 4000, 4500),
  ];
  assert.deepEqual(batchSizes(turnWith(tools)), [3, 2]);
});

test("phase: early edit does not fragment a small batch", () => {
  const tools = [tool("node_read", 0, 500), tool("node_edit", 1000, 1500)];
  assert.deepEqual(batchSizes(turnWith(tools)), [2]);
});

test("parallel tools never split on gap", () => {
  const tools = [
    tool("node_read", 0, 30_000),
    tool("node_grep", 1000, 1500),
    tool("node_read", 2000, 2500),
  ];
  assert.deepEqual(batchSizes(turnWith(tools)), [3]);
});

test("thinking block still opens its own batch (codex keeps tools out)", () => {
  const tools = [tool("node_read", 5000, 5500)];
  const turn = turnWith(tools, "codex-openai");
  turn.blocks = [
    { type: "thinking", id: "th1", text: "reasoning", startedAt: 0, finishedAt: 4000 },
    ...turn.blocks,
  ];
  const segs = buildTurnTimelineSegments(turn).filter((s) => s.kind === "activity");
  assert.equal(segs.length, 2);
  assert.equal(segs[0].tools.length, 0);
  assert.equal(segs[1].tools.length, 1);
});
