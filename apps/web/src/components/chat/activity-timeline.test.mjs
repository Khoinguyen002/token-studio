import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTurnTimelineSegments,
  describeLiveActivityRunHeader,
  groupTurnTimelineSegments,
  summarizeActivityRun,
} from "./formatters.ts";

function makeTurn(overrides = {}) {
  return {
    id: "turn-1",
    sessionId: "sess-1",
    seq: 1,
    prompt: "Check layout jank",
    adapterId: "codex",
    model: "gpt-5",
    permissionMode: "acceptEdits",
    thinking: "",
    text: "",
    tools: [],
    blocks: [],
    permissions: [],
    status: "running",
    startedAt: 1000,
    ...overrides,
  };
}

test("groupTurnTimelineSegments merges consecutive thinking/tool batches with stable anchored id", () => {
  const tool1 = {
    id: "tool-1",
    name: "read_file",
    input: { path: "/repo/apps/web/src/components/ChatCanvas.tsx" },
    output: "ok",
    startedAt: 1100,
    finishedAt: 1200,
  };
  const turnStep1 = makeTurn({
    tools: [tool1],
    blocks: [
      { id: "th-1", type: "thinking", text: "Let me read ChatCanvas", startedAt: 1000, finishedAt: 1100 },
      { id: "tool:tool-1", type: "tool", toolCallId: "tool-1", startedAt: 1100 },
    ],
  });

  const grouped1 = groupTurnTimelineSegments(buildTurnTimelineSegments(turnStep1));
  assert.equal(grouped1.length, 1);
  assert.equal(grouped1[0]?.kind, "activity_run");
  const initialId = grouped1[0].id;
  assert.equal(initialId, "batch:th-1");
  assert.equal(grouped1[0].batches.length, 1);
  assert.equal(grouped1[0].tools.length, 1);
  assert.equal(grouped1[0].hasThinking, true);

  // Append a second thinking -> tool cycle before any assistant text arrives
  const tool2 = {
    id: "tool-2",
    name: "edit_file",
    input: { path: "/repo/apps/web/src/components/chat/TurnItem.tsx", old_string: "a", new_string: "b" },
    startedAt: 1300,
  };
  const turnStep2 = makeTurn({
    tools: [tool1, tool2],
    blocks: [
      ...turnStep1.blocks,
      { id: "th-2", type: "thinking", text: "Now editing TurnItem", startedAt: 1250 },
      { id: "tool:tool-2", type: "tool", toolCallId: "tool-2", startedAt: 1300 },
    ],
  });

  const grouped2 = groupTurnTimelineSegments(buildTurnTimelineSegments(turnStep2));
  assert.equal(grouped2.length, 1);
  assert.equal(grouped2[0]?.kind, "activity_run");
  assert.equal(grouped2[0].id, initialId);
  assert.equal(grouped2[0].batches.length, 2);
  assert.deepEqual(
    grouped2[0].tools.map((t) => t.id),
    ["tool-1", "tool-2"],
  );
  assert.equal(grouped2[0].startedAt, 1000);
  assert.equal(grouped2[0].finishedAt, 1200);
});

test("groupTurnTimelineSegments splits contiguous activity runs on text boundaries", () => {
  const t1 = { id: "t1", name: "read_file", input: { path: "/repo/a.ts" }, output: "ok", startedAt: 10, finishedAt: 20 };
  const t2 = { id: "t2", name: "read_file", input: { path: "/repo/b.ts" }, output: "ok", startedAt: 40, finishedAt: 50 };
  const turn = makeTurn({
    status: "done",
    tools: [t1, t2],
    blocks: [
      { id: "th-1", type: "thinking", text: "First phase", startedAt: 5, finishedAt: 10 },
      { id: "tool:t1", type: "tool", toolCallId: "t1", startedAt: 10 },
      { id: "txt-1", type: "text", text: "Interim finding", startedAt: 25, finishedAt: 30 },
      { id: "th-2", type: "thinking", text: "Second phase", startedAt: 35, finishedAt: 40 },
      { id: "tool:t2", type: "tool", toolCallId: "t2", startedAt: 40 },
      { id: "txt-2", type: "text", text: "Final answer", startedAt: 55, finishedAt: 60 },
    ],
  });

  const grouped = groupTurnTimelineSegments(buildTurnTimelineSegments(turn));
  assert.deepEqual(
    grouped.map((g) => g.kind),
    ["activity_run", "text", "activity_run", "text"],
  );
  assert.equal(grouped[0].kind === "activity_run" && grouped[0].id, "batch:th-1");
  assert.equal(grouped[1].kind === "text" && grouped[1].text, "Interim finding");
  assert.equal(grouped[2].kind === "activity_run" && grouped[2].id, "batch:th-2");
  assert.equal(grouped[3].kind === "text" && grouped[3].text, "Final answer");
});

test("groupTurnTimelineSegments preserves standalone single tool without thinking", () => {
  const t1 = {
    id: "solo-1",
    name: "run_command",
    input: { command: "pnpm typecheck" },
    output: "ok",
    startedAt: 100,
    finishedAt: 200,
  };
  const turn = makeTurn({
    status: "done",
    tools: [t1],
    blocks: [{ id: "tool:solo-1", type: "tool", toolCallId: "solo-1", startedAt: 100 }],
  });

  const grouped = groupTurnTimelineSegments(buildTurnTimelineSegments(turn));
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0]?.kind, "activity_run");
  assert.equal(grouped[0].hasThinking, false);
  assert.equal(grouped[0].tools.length, 1);
  assert.equal(grouped[0].tools[0]?.id, "solo-1");
});

test("describeLiveActivityRunHeader reflects active thinking, single/multi pending tools, and settled tools", () => {
  const workDir = "/repo";

  // 1. Active thinking in latest batch -> "Thinking"
  const thinkingRun = {
    kind: "activity_run",
    id: "batch:th-1",
    hasThinking: true,
    tools: [
      { id: "t1", name: "read_file", input: { path: "/repo/a.ts" }, output: "ok" },
    ],
    batches: [
      {
        kind: "activity",
        id: "batch:th-1",
        thinking: { id: "th-1", text: "step 1" },
        tools: [{ id: "t1", name: "read_file", input: { path: "/repo/a.ts" }, output: "ok" }],
      },
      {
        kind: "activity",
        id: "batch:th-2",
        thinking: { id: "th-2", text: "thinking again..." },
        tools: [],
      },
    ],
  };
  assert.equal(describeLiveActivityRunHeader(thinkingRun, workDir), "Thinking");

  // 2. Single running tool -> single tool description
  const singlePendingTool = {
    id: "t2",
    name: "read_file",
    input: { path: "/repo/apps/web/src/components/ChatCanvas.tsx" },
  };
  const singleToolRun = {
    kind: "activity_run",
    id: "batch:th-1",
    hasThinking: true,
    tools: [
      { id: "t1", name: "read_file", input: { path: "/repo/a.ts" }, output: "ok" },
      singlePendingTool,
    ],
    batches: [
      {
        kind: "activity",
        id: "batch:th-1",
        thinking: { id: "th-1", text: "step 1" },
        tools: [
          { id: "t1", name: "read_file", input: { path: "/repo/a.ts" }, output: "ok" },
          singlePendingTool,
        ],
      },
    ],
  };
  assert.equal(describeLiveActivityRunHeader(singleToolRun, workDir), "Reading ChatCanvas.tsx");

  // 3. Multiple parallel pending tools -> summarized multi-tool label
  const multiPendingTools = [
    { id: "p1", name: "read_file", input: { path: "/repo/a.ts" } },
    { id: "p2", name: "read_file", input: { path: "/repo/b.ts" } },
  ];
  const multiPendingRun = {
    kind: "activity_run",
    id: "batch:th-1",
    hasThinking: true,
    tools: multiPendingTools,
    batches: [
      {
        kind: "activity",
        id: "batch:th-1",
        thinking: { id: "th-1", text: "reading files" },
        tools: multiPendingTools,
      },
    ],
  };
  assert.equal(describeLiveActivityRunHeader(multiPendingRun, workDir), "Inspecting a.ts and b.ts");

  // 4. All tools finished, waiting for next model block -> summarized activity run
  const settledRun = {
    kind: "activity_run",
    id: "batch:th-1",
    hasThinking: true,
    tools: [
      { id: "s1", name: "read_file", input: { path: "/repo/a.ts" }, output: "ok" },
      { id: "s2", name: "edit_file", input: { path: "/repo/b.ts", old_string: "x", new_string: "y" }, output: "ok" },
    ],
    batches: [
      {
        kind: "activity",
        id: "batch:th-1",
        thinking: { id: "th-1", text: "done" },
        tools: [
          { id: "s1", name: "read_file", input: { path: "/repo/a.ts" }, output: "ok" },
          { id: "s2", name: "edit_file", input: { path: "/repo/b.ts", old_string: "x", new_string: "y" }, output: "ok" },
        ],
      },
    ],
  };
  assert.equal(describeLiveActivityRunHeader(settledRun, workDir), "Inspecting a.ts and Editing b.ts");
});

test("summarizeActivityRun preserves schedule metadata and summarizes merged read/edit/command batches", () => {
  const workDir = "/repo";

  const schedRun = {
    kind: "activity_run",
    id: "batch:th-1",
    hasThinking: true,
    tools: [
      {
        id: "sched-1",
        name: "mcp__studio_tasks__schedule",
        input: { durationSeconds: 30, prompt: "Ping build health" },
        output: JSON.stringify({ schedule: { id: "s1", status: "active" } }),
      },
    ],
    batches: [
      {
        kind: "activity",
        id: "batch:th-1",
        thinking: { id: "th-1", text: "schedule check" },
        tools: [
          {
            id: "sched-1",
            name: "mcp__studio_tasks__schedule",
            input: { durationSeconds: 30, prompt: "Ping build health" },
            output: JSON.stringify({ schedule: { id: "s1", status: "active" } }),
          },
        ],
      },
    ],
  };
  assert.equal(summarizeActivityRun(schedRun, workDir, false), "Scheduled timer · in 30s · Ping build health");

  const mergedRun = {
    kind: "activity_run",
    id: "batch:th-1",
    hasThinking: true,
    tools: [
      { id: "r1", name: "read_file", input: { path: "/repo/src/a.ts" }, output: "ok" },
      { id: "e1", name: "edit_file", input: { path: "/repo/src/b.ts", old_string: "1", new_string: "2" }, output: "ok" },
      { id: "c1", name: "run_command", input: { command: "pnpm typecheck" }, output: "ok" },
    ],
    batches: [
      {
        kind: "activity",
        id: "batch:th-1",
        thinking: { id: "th-1", text: "first" },
        tools: [{ id: "r1", name: "read_file", input: { path: "/repo/src/a.ts" }, output: "ok" }],
      },
      {
        kind: "activity",
        id: "batch:th-2",
        thinking: { id: "th-2", text: "second" },
        tools: [
          { id: "e1", name: "edit_file", input: { path: "/repo/src/b.ts", old_string: "1", new_string: "2" }, output: "ok" },
          { id: "c1", name: "run_command", input: { command: "pnpm typecheck" }, output: "ok" },
        ],
      },
    ],
  };
  assert.equal(
    summarizeActivityRun(mergedRun, workDir, false),
    "Inspected a.ts and Edited b.ts and ran pnpm typecheck",
  );
});
