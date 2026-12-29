import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AdapterRegistry } from "@studio/adapters";
import { Hono } from "hono";
import { AgentSessionManager } from "../../dist/agent/sessions.js";
import { compactTurnToolsForList } from "../../dist/db/compact-tools.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { registerSessionRoutes } from "../../dist/routes/sessions.js";

test("compactTurnToolsForList compacts large completed tool traces, keeps metadata/diffStats, and skips running/queued turns", () => {
  const bigOld = Array.from({ length: 40 }, (_, i) => `old line ${i} — sample content padding`).join("\n");
  const bigNew = Array.from({ length: 45 }, (_, i) => `new line ${i} — sample content padding`).join("\n");
  const bigOutput = JSON.stringify({
    ok: true,
    content: "x".repeat(2_000),
  });
  const baseTurn = {
    id: "turn-1",
    sessionId: "sess-1",
    seq: 1,
    trigger: "user",
    prompt: "edit file",
    adapterId: "codex-openai",
    model: "gpt-6.3-astra",
    permissionMode: "acceptEdits",
    thinking: "",
    text: "done",
    permissions: [],
    status: "completed",
    startedAt: 1,
    finishedAt: 2,
    tools: [
      {
        id: "tool-small",
        name: "studio_node:node_read",
        input: { path: "README.md", startLine: 1, endLine: 20 },
        output: "short output",
        isError: false,
      },
      {
        id: "tool-big-edit",
        name: "studio_node:node_edit",
        input: {
          path: "apps/web/src/App.tsx",
          oldString: bigOld,
          newString: bigNew,
        },
        output: bigOutput,
        isError: false,
      },
      {
        id: "tool-big-batch",
        name: "studio_node:node_edit_batch",
        input: {
          path: "apps/web/src/Other.tsx",
          edits: [
            { oldString: "a\nb", newString: "a\nc\nd" },
            { oldString: "e".repeat(1_500), newString: "f".repeat(1_500) },
          ],
        },
        output: JSON.stringify({ diff: { added: 3, removed: 2 }, body: "z".repeat(1_500) }),
        isError: false,
      },
    ],
  };

  const compacted = compactTurnToolsForList(baseTurn);
  // Small tool untouched
  assert.deepEqual(compacted.tools[0], baseTurn.tools[0]);
  // Big edit tool compacted with preserved path + diffStats
  const bigEdit = compacted.tools[1];
  assert.equal(bigEdit.detailsTruncated, true);
  assert.equal(bigEdit.input.path, "apps/web/src/App.tsx");
  assert.ok(bigEdit.input.oldString.length < 320);
  assert.ok(bigEdit.output.includes("expand to load full output"));
  assert.deepEqual(bigEdit.diffStats, { added: 45, removed: 40 });
  // Big edits[] replaced by summary; diffStats extracted from output before truncation
  const bigBatch = compacted.tools[2];
  assert.equal(bigBatch.detailsTruncated, true);
  assert.equal(bigBatch.input.edits, "[2 edits — expand to load]");
  assert.deepEqual(bigBatch.diffStats, { added: 3, removed: 2 });

  // Running and queued turns are never compacted
  for (const activeStatus of ["running", "queued"]) {
    const activeTurn = { ...baseTurn, status: activeStatus };
    assert.equal(compactTurnToolsForList(activeTurn), activeTurn);
  }
});

test("session routes support nodeId filter, compactTools=1, includeMeta=1, and lazy tool detail endpoint", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-sessions-perf-"));
  const db = openStudioDatabase(path.join(tmpRoot, "studio.db"));
  const repo = new StudioRepository(db);
  const registry = new AdapterRegistry({
    maxConcurrentAgents: 2,
    opencode: { serverUrl: "" },
    acp: { command: "" },
  });
  const sessionManager = new AgentSessionManager(registry, repo);

  const app = new Hono();
  const fakeTask = { id: "task-1", sessionId: "s-a", status: "running" };
  const fakeSchedule = { id: "sched-1", sessionId: "s-a" };
  const fakePaused = { paused: true, pendingCount: 2, reason: "paused" };
  const fakeSub = { id: "sub-1", title: "Worker", status: "completed" };

  registerSessionRoutes(app, {
    config: { tokenPlanApiKey: "" },
    repo,
    sfClient: {
      getNode: async (id) => ({ id, name: id }),
      fsRequest: async () => ({ ok: true, entries: [] }),
    },
    sessionManager,
    logStore: { getSessionContextStats: () => null, deleteSessionLogs: () => {} },
    modelCatalog: { getModels: async () => ({ models: [] }) },
    taskManager: { listTasks: (sid) => (sid === "s-a" ? [fakeTask] : []) },
    scheduleManager: { listJobs: (sid) => (sid === "s-a" ? [fakeSchedule] : []) },
    wakeupDispatcher: { getPausedState: (sid) => (sid === "s-a" ? fakePaused : null) },
    subagentManager: { listSubagents: (sid) => (sid === "s-a" ? [fakeSub] : []) },
  });

  try {
    repo.createSession({
      id: "s-a",
      kind: "conversation",
      nodeId: "node-a",
      workDir: "/tmp/a",
      isScratch: true,
      title: "Session A",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
    });
    repo.createSession({
      id: "s-b",
      kind: "conversation",
      nodeId: "node-b",
      workDir: "/tmp/b",
      isScratch: true,
      title: "Session B",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
    });

    const largeText = "A".repeat(2_400);
    const t1 = repo.createTurn({
      id: "t-1",
      sessionId: "s-a",
      trigger: "user",
      prompt: "first",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
      status: "running",
      startedAt: 10,
    });
    repo.finishTurn(t1.id, {
      thinking: "",
      text: "done 1",
      tools: [
        {
          id: "tool-1",
          name: "studio_node:node_write",
          input: { path: "big.txt", content: largeText },
          output: `OUTPUT:${largeText}`,
          isError: false,
        },
      ],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: 20,
      durationMs: 10,
    });
    const t2 = repo.createTurn({
      id: "t-2",
      sessionId: "s-a",
      trigger: "user",
      prompt: "second",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
      status: "running",
      startedAt: 30,
    });
    repo.finishTurn(t2.id, {
      thinking: "",
      text: "done 2",
      tools: [],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: 40,
      durationMs: 10,
    });

    // 1. nodeId SQL filter on GET /api/sessions
    const listA = await (await app.request("/api/sessions?view=all&nodeId=node-a")).json();
    assert.deepEqual(listA.sessions.map((s) => s.id), ["s-a"]);

    // 2. compactTools=1 & includeMeta=1 on GET /api/sessions/:id
    const detailRes = await (
      await app.request("/api/sessions/s-a?turnLimit=1&compactTools=1&includeMeta=1")
    ).json();
    assert.equal(detailRes.session.turns.length, 1);
    assert.deepEqual(detailRes.queue, []);
    assert.deepEqual(detailRes.todos, []);
    assert.deepEqual(detailRes.tasks, [fakeTask]);
    assert.deepEqual(detailRes.schedules, [fakeSchedule]);
    assert.deepEqual(detailRes.wakeupPaused, fakePaused);
    assert.deepEqual(detailRes.subagents, [fakeSub]);

    // 3. compactTools=1 on GET /api/sessions/:id/turns
    const olderRes = await (
      await app.request("/api/sessions/s-a/turns?beforeSeq=2&limit=5&compactTools=1")
    ).json();
    assert.equal(olderRes.turns.length, 1);
    const compactedTool = olderRes.turns[0].tools[0];
    assert.equal(compactedTool.detailsTruncated, true);
    assert.equal(compactedTool.input.path, "big.txt");
    assert.ok(compactedTool.input.content.length < 350);
    assert.ok(compactedTool.output.includes("expand to load full output"));
    assert.deepEqual(compactedTool.diffStats, { added: 1, removed: 0 });

    // 4. Lazy full tool detail endpoint returns full untruncated input & output
    const fullToolRes = await app.request("/api/sessions/s-a/turns/t-1/tools/tool-1");
    assert.equal(fullToolRes.status, 200);
    const fullTool = (await fullToolRes.json()).tool;
    assert.equal(fullTool.input.content, largeText);
    assert.equal(fullTool.output, `OUTPUT:${largeText}`);
    assert.equal(fullTool.detailsTruncated, undefined);

    const missingToolRes = await app.request("/api/sessions/s-a/turns/t-1/tools/nope");
    assert.equal(missingToolRes.status, 404);
  } finally {
    await sessionManager.abortAllAndShutdown();
    closeStudioDatabase(db);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
