import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import {
  closeStudioDatabase,
  openStudioDatabase,
  recoverOrphanedBackgroundTasks,
} from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { nextCronTimestamp, parseCronExpression } from "../../dist/tasks/cron.js";
import { TaskMcpServer } from "../../dist/tasks/mcp-server.js";
import { ScheduleManager } from "../../dist/tasks/schedule-manager.js";
import { BackgroundTaskManager, validateSafeWakePattern } from "../../dist/tasks/task-manager.js";
import { WakeupDispatcher } from "../../dist/tasks/wakeup-dispatcher.js";
import { AgentSessionManager } from "../../dist/agent/sessions.js";
import { registerTaskRoutes } from "../../dist/routes/tasks.js";
import { ConcurrencySemaphore } from "@studio/adapters";

function createTestEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-tasks-test-"));
  const dbPath = path.join(root, "studio.db");
  const tasksRoot = path.join(root, "tasks");
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const db = openStudioDatabase(dbPath);
  const repo = new StudioRepository(db);
  const sess = repo.createSession({
    kind: "conversation",
    projectId: null,
    workDir,
    isScratch: false,
    title: "Test Session",
    adapterId: "codex",
    model: "qwen4-max-preview",
    permissionMode: "acceptEdits",
  });
  return {
    root,
    workDir,
    tasksRoot,
    db,
    repo,
    session: sess,
    cleanup() {
      closeStudioDatabase(db);
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function waitUntil(fn, timeoutMs = 8000, intervalMs = 40) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        const res = fn();
        if (res) {
          resolve(res);
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

test("cron parser validates syntax and computes next timestamps accurately", () => {
  assert.throws(() => parseCronExpression("* * *"), /exactly 5 fields/);
  assert.throws(() => parseCronExpression("61 * * * *"), /out of bounds/);
  assert.throws(() => parseCronExpression("*/0 * * * *"), /Step must be > 0/);
  assert.throws(() => nextCronTimestamp("0 0 31 2 *"), /never matches/);

  // Exact match: 2026-11-22 10:03:20 -> next */5 is 10:05:00
  const base = new Date(2026, 10, 22, 10, 3, 20, 0).getTime();
  const next5 = nextCronTimestamp("*/5 * * * *", base);
  const d5 = new Date(next5);
  assert.equal(d5.getHours(), 10);
  assert.equal(d5.getMinutes(), 5);
  assert.equal(d5.getSeconds(), 0);

  // Sunday 7 == 0
  const mon = new Date(2026, 10, 23, 8, 0, 0, 0).getTime(); // Monday
  const nextSun = nextCronTimestamp("0 9 * * 7", mon);
  assert.equal(new Date(nextSun).getDay(), 0);
  assert.equal(new Date(nextSun).getHours(), 9);

  // Leap year Feb 29 (from 2026 -> 2028-02-29)
  const nextLeap = nextCronTimestamp("0 0 29 2 *", base);
  const dl = new Date(nextLeap);
  assert.equal(dl.getFullYear(), 2028);
  assert.equal(dl.getMonth(), 1);
  assert.equal(dl.getDate(), 29);
});

test("BackgroundTaskManager: sync completion, async backgrounding, 0600 logs, incremental offset, and redaction", async () => {
  const env = createTestEnv();
  const finishedEvents = [];
  const taskUpdates = [];
  const tm = new BackgroundTaskManager({
    repo: env.repo,
    tasksRoot: env.tasksRoot,
    allowLocalExecution: true,
    redactContext: {
      getExactSecrets: () => [{ value: "super-secret-token-xyz", mask: "[MASKED]" }],
    },
    callbacks: {
      onTaskUpdated: (t) => taskUpdates.push(t),
      onTaskFinished: (t, tail) => finishedEvents.push({ t, tail }),
    },
  });

  try {
    // 1. Sync fast command -> no wakeup
    const fast = await tm.startCommand({
      sessionId: env.session.id,
      command: "echo fast-ok && echo key=sk-sp-1234567890abcdef && echo tok=super-secret-token-xyz",
      cwd: env.workDir,
      summary: "Fast echo",
      waitMsBeforeAsync: 3000,
    });
    assert.equal(fast.backgrounded, false);
    assert.equal(fast.status, "completed");
    assert.equal(fast.task.exitCode, 0);
    assert.match(fast.output, /fast-ok/);
    assert.ok(!fast.output.includes("1234567890abcdef"), "API key should be redacted");
    assert.ok(!fast.output.includes("super-secret-token-xyz"), "Exact secret should be redacted");
    assert.equal(finishedEvents.length, 0);

    // Log file exists with 0600 permissions
    const rec = env.repo.getBackgroundTask(fast.task.id);
    assert.ok(rec);
    const mode = fs.statSync(rec.logPath).mode & 0o777;
    assert.equal(mode, 0o600);

    // 2. Async command -> backgrounds after 500ms, wakes up on exit
    const asyncRes = await tm.startCommand({
      sessionId: env.session.id,
      command: "echo part1; sleep 0.9; echo part2",
      cwd: env.workDir,
      summary: "Async sleep echo",
      waitMsBeforeAsync: 500,
    });
    assert.equal(asyncRes.backgrounded, true);
    assert.equal(asyncRes.status, "running");

    // Repository session list reflects runningTaskCount = 1
    const sessSnap = env.repo.getSession(env.session.id);
    assert.equal(sessSnap?.runningTaskCount, 1);

    await waitUntil(() => finishedEvents.length === 1, 5000);
    assert.equal(finishedEvents[0].t.id, asyncRes.task.id);
    assert.equal(finishedEvents[0].t.status, "completed");
    assert.match(finishedEvents[0].tail, /part1/);
    assert.match(finishedEvents[0].tail, /part2/);

    // Incremental offset read
    const read1 = tm.readTaskLog(asyncRes.task.id, { fromOffset: 0, tailBytes: 6 });
    const read2 = tm.readTaskLog(asyncRes.task.id, { fromOffset: read1.nextOffset, tailBytes: 256 });
    assert.equal(read1.output + read2.output, "part1\npart2\n");
  } finally {
    await tm.shutdownAll(1000);
    env.cleanup();
  }
});

test("BackgroundTaskManager PTY runner: sendInput, trailing output drain, and exact non-zero exit code 42", async () => {
  const env = createTestEnv();
  const finished = [];
  const tm = new BackgroundTaskManager({
    repo: env.repo,
    tasksRoot: env.tasksRoot,
    allowLocalExecution: true,
    callbacks: {
      onTaskFinished: (t, tail) => finished.push({ t, tail }),
    },
  });

  try {
    const startRes = await tm.startCommand({
      sessionId: env.session.id,
      command:
        'python3 -c \'import sys; print("ENTER_PIN:", flush=True); x = sys.stdin.readline().strip(); print("GOT:" + x + ":END", flush=True); sys.exit(42)\'',
      cwd: env.workDir,
      summary: "PTY interactive test",
      tty: true,
      waitMsBeforeAsync: 500,
    });
    assert.equal(startRes.backgrounded, true);

    await waitUntil(() => {
      const r = tm.readTaskLog(startRes.task.id);
      return r.output.includes("ENTER_PIN:") ? r : null;
    }, 5000);

    tm.sendInput(startRes.task.id, "9876\n", env.session.id);

    await waitUntil(() => finished.length === 1, 5000);
    assert.equal(finished[0].t.status, "failed");
    assert.equal(finished[0].t.exitCode, 42);
    assert.match(finished[0].tail, /GOT:9876:END/);
  } finally {
    await tm.shutdownAll(1000);
    env.cleanup();
  }
});

test("BackgroundTaskManager: wakeOnPattern, isDaemon crash vs normal exit, and killTask process group", async () => {
  const env = createTestEnv();
  const finished = [];
  const patterns = [];
  const tm = new BackgroundTaskManager({
    repo: env.repo,
    tasksRoot: env.tasksRoot,
    allowLocalExecution: true,
    callbacks: {
      onTaskFinished: (t, tail) => finished.push({ t, tail }),
      onPatternMatched: (t, snippet) => patterns.push({ t, snippet }),
    },
  });

  try {
    // 1. Daemon with wakeOnPattern + intentional kill (no exit wakeup!)
    const daemon = await tm.startCommand({
      sessionId: env.session.id,
      command: "sleep 0.8; echo READY_ON_PORT_4310; sleep 20",
      cwd: env.workDir,
      summary: "Daemon pattern test",
      isDaemon: true,
      waitMsBeforeAsync: 500,
      wakeOnPattern: "READY_ON_PORT_\\d+",
    });
    assert.equal(daemon.backgrounded, true);

    await waitUntil(() => patterns.length === 1, 5000);
    assert.equal(patterns[0].t.id, daemon.task.id);
    assert.equal(patterns[0].t.patternMatched, true);
    assert.match(patterns[0].snippet, /READY_ON_PORT_4310/);

    const killed = await tm.killTask(daemon.task.id, env.session.id);
    assert.equal(killed.status, "killed");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(finished.length, 0, "Intentional kill must not trigger exit wakeup");

    // 2. Daemon normal exit 0 -> NO wakeup
    const daemonClean = await tm.startCommand({
      sessionId: env.session.id,
      command: "sleep 0.7; echo clean-bye",
      cwd: env.workDir,
      summary: "Daemon clean exit",
      isDaemon: true,
      waitMsBeforeAsync: 500,
    });
    assert.equal(daemonClean.backgrounded, true);
    await waitUntil(() => tm.getTask(daemonClean.task.id)?.status === "completed", 5000);
    assert.equal(finished.length, 0, "Daemon normal exit 0 must not trigger wakeup");

    // 3. Daemon crash exit 7 -> DOES trigger wakeup
    const daemonCrash = await tm.startCommand({
      sessionId: env.session.id,
      command: "sleep 0.7; echo boom >&2; exit 7",
      cwd: env.workDir,
      summary: "Daemon crash",
      isDaemon: true,
      waitMsBeforeAsync: 500,
    });
    assert.equal(daemonCrash.backgrounded, true);
    await waitUntil(() => finished.length === 1, 5000);
    assert.equal(finished[0].t.id, daemonCrash.task.id);
    assert.equal(finished[0].t.exitCode, 7);
    assert.match(finished[0].tail, /boom/);
  } finally {
    await tm.shutdownAll(1000);
    env.cleanup();
  }
});

test("DB recoverOrphanedBackgroundTasks marks stale running tasks orphaned", () => {
  const env = createTestEnv();
  try {
    env.repo.insertBackgroundTask({
      id: "task_orphan1",
      sessionId: env.session.id,
      kind: "command",
      summary: "Stale task",
      command: "sleep 99",
      cwd: env.workDir,
      tty: false,
      pid: 999999,
      status: "running",
      wakeOnExit: true,
      logPath: path.join(env.tasksRoot, "fake.log"),
      startedAt: Date.now() - 10_000,
    });
    const count = recoverOrphanedBackgroundTasks(env.db);
    assert.equal(count, 1);
    const updated = env.repo.getBackgroundTask("task_orphan1");
    assert.equal(updated?.status, "orphaned");
    assert.ok(updated?.finishedAt);
  } finally {
    env.cleanup();
  }
});

test("ScheduleManager + WakeupDispatcher: coalescing, cancelOn atomic cancel, loop guard, queuePaused, user-turn merge, and restoreOnBoot", async () => {
  const env = createTestEnv();
  let busy = false;
  let paused = false;
  let hasQueue = false;
  const wakeupTurns = [];
  const broadcasts = [];

  const sm = new ScheduleManager({
    repo: env.repo,
    callbacks: {
      onJobFired: (job) => wd.enqueueScheduleFired(job),
    },
  });

  const wd = new WakeupDispatcher({
    repo: env.repo,
    scheduleManager: sm,
    coalesceMs: 120,
    maxAutoWakeups: 3,
    host: {
      isSessionBusy: () => busy,
      isQueuePaused: () => paused,
      clearQueuePaused: () => {
        paused = false;
      },
      hasQueuedMessages: () => hasQueue,
      getRuntimeDefaultsSafe: () => ({ apiKey: "sk-sp-test-key" }),
      runWakeupTurn: async (p) => {
        wakeupTurns.push(p);
        wd.onTurnFinished(p.sessionId);
      },
      broadcast: (ev) => broadcasts.push(ev),
    },
  });

  try {
    // 1. Atomic cancelOn: create two timers ('any' and 'task_abc'), finish task_abc -> both cancelled!
    const t1 = sm.createSchedule({
      sessionId: env.session.id,
      durationSeconds: 10,
      prompt: "Should be cancelled by any",
      cancelOn: "any",
    });
    const t2 = sm.createSchedule({
      sessionId: env.session.id,
      durationSeconds: 10,
      prompt: "Should be cancelled by task_abc",
      cancelOn: "task_abc",
    });
    const t3 = sm.createSchedule({
      sessionId: env.session.id,
      durationSeconds: 10,
      prompt: "Should stay active",
      cancelOn: "task_other",
    });

    // 2. Coalesce 3 concurrent task finishes into 1 wakeup turn
    const mkTask = (id) => ({
      id,
      sessionId: env.session.id,
      kind: "command",
      summary: `Job ${id}`,
      command: "echo ok",
      cwd: env.workDir,
      tty: false,
      status: "completed",
      exitCode: 0,
      wakeOnExit: true,
      patternMatched: false,
      logBytes: 3,
      startedAt: Date.now() - 1000,
      finishedAt: Date.now(),
    });
    wd.enqueueTaskFinished(mkTask("task_abc"), "out1");
    wd.enqueueTaskFinished(mkTask("task_def"), "out2");
    wd.enqueueTaskFinished(mkTask("task_ghi"), "out3");

    assert.equal(sm.listJobs(env.session.id).find((j) => j.id === t1.id)?.status, "cancelled");
    assert.equal(sm.listJobs(env.session.id).find((j) => j.id === t2.id)?.status, "cancelled");
    assert.equal(sm.listJobs(env.session.id).find((j) => j.id === t3.id)?.status, "active");
    sm.cancelJob(t3.id, env.session.id);

    await waitUntil(() => wakeupTurns.length === 1, 3000);
    assert.equal(wakeupTurns[0].trigger, "wakeup");
    assert.match(wakeupTurns[0].prompt, /task_abc/);
    assert.match(wakeupTurns[0].prompt, /task_def/);
    assert.match(wakeupTurns[0].prompt, /task_ghi/);

    // 3. queuePaused holds pending event & emits wakeup_paused, resumeSession flushes
    paused = true;
    wd.enqueueTaskFinished(mkTask("task_paused"), "paused-out");
    await waitUntil(() => broadcasts.some((b) => b.type === "wakeup_paused"), 3000);
    assert.equal(wakeupTurns.length, 1);
    wd.resumeSession(env.session.id);
    await waitUntil(() => wakeupTurns.length === 2, 3000);
    assert.match(wakeupTurns[1].prompt, /task_paused/);

    // 4. Loop guard (maxAutoWakeups = 3): turns #1 (just ran), #2, #3 succeed; #4 pauses!
    wd.enqueueTaskFinished(mkTask("task_lg2"), "lg2");
    await waitUntil(() => wakeupTurns.length === 3, 3000);
    wd.enqueueTaskFinished(mkTask("task_lg3"), "lg3");
    await waitUntil(() => wakeupTurns.length === 4, 3000);

    broadcasts.length = 0;
    wd.enqueueTaskFinished(mkTask("task_lg4"), "lg4");
    await waitUntil(() => broadcasts.some((b) => b.type === "wakeup_paused"), 3000);
    assert.equal(wakeupTurns.length, 4, "Loop guard must block 4th consecutive auto-wakeup");

    // 5. notifyUserTurn resets guard AND returns pending item merged for user turn
    const merged = wd.notifyUserTurn(env.session.id);
    assert.ok(merged);
    assert.match(merged, /task_lg4/);
    assert.equal(wd.getPausedState(env.session.id), null);

    // 6. restoreOnBoot: future timer, recent misfire (<5min), stale misfire (>5min)
    const now = Date.now();
    env.repo.insertScheduledJob({
      id: "sched_future",
      sessionId: env.session.id,
      kind: "timer",
      prompt: "future",
      fireAt: now + 60_000,
      createdAt: now,
    });
    env.repo.insertScheduledJob({
      id: "sched_misfire",
      sessionId: env.session.id,
      kind: "timer",
      prompt: "misfire",
      fireAt: now - 30_000,
      createdAt: now - 60_000,
    });
    env.repo.insertScheduledJob({
      id: "sched_stale",
      sessionId: env.session.id,
      kind: "timer",
      prompt: "stale",
      fireAt: now - 10 * 60_000,
      createdAt: now - 12 * 60_000,
    });
    const restored = sm.restoreOnBoot();
    assert.equal(restored.armed, 1);
    assert.equal(restored.misfired, 1);
    assert.equal(restored.cancelled, 1);
    assert.equal(env.repo.getScheduledJob("sched_stale")?.status, "cancelled");
  } finally {
    wd.disposeAll();
    sm.shutdownAll();
    env.cleanup();
  }
});

test("TaskMcpServer + REAL codex-cli 0.164.0 end-to-end round-trip and security boundaries", async (t) => {
  const env = createTestEnv();
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-e2e-"));
  const tm = new BackgroundTaskManager({
    repo: env.repo,
    tasksRoot: env.tasksRoot,
    allowLocalExecution: true,
  });
  const sm = new ScheduleManager({ repo: env.repo });

  let port = 0;
  const mcpServer = new TaskMcpServer({
    portProvider: () => port,
    taskManager: tm,
    scheduleManager: sm,
  });

  const app = new Hono();
  app.all("/internal/mcp", (c) => mcpServer.handleRequest(c));
  const httpServer = http.createServer(getRequestListener(app.fetch));

  let llmCallCount = 0;
  const llmServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      llmCallCount += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const sendEv = (type, obj) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...obj })}\n\n`);
      const respId = `resp_${llmCallCount}`;
      sendEv("response.created", { response: { id: respId, status: "in_progress", output: [] } });

      if (llmCallCount === 1) {
        const mcpNs = (body.tools || []).find((t) => String(t.name).includes("studio_tasks"));
        const callItem = mcpNs?.type === "namespace"
          ? {
              id: "fc_1",
              type: "function_call",
              call_id: "call_e2e_1",
              namespace: mcpNs.name,
              name: "run_background_command",
              arguments: JSON.stringify({
                command: "echo CODEX_MCP_E2E_OK > e2e.txt && cat e2e.txt",
                summary: "Write marker file",
                waitMsBeforeAsync: 3000,
              }),
              status: "completed",
            }
          : {
              id: "fc_1",
              type: "function_call",
              call_id: "call_e2e_1",
              name: "mcp__studio_tasks__run_background_command",
              arguments: JSON.stringify({
                command: "echo CODEX_MCP_E2E_OK > e2e.txt && cat e2e.txt",
                summary: "Write marker file",
                waitMsBeforeAsync: 3000,
              }),
              status: "completed",
            };
        sendEv("response.output_item.done", { output_index: 0, item: callItem });
        sendEv("response.completed", {
          response: { id: respId, status: "completed", output: [callItem], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } },
        });
      } else {
        const msgItem = {
          id: "msg_2",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "E2E_VERIFIED" }],
        };
        sendEv("response.output_item.done", { output_index: 0, item: msgItem });
        sendEv("response.completed", {
          response: { id: respId, status: "completed", output: [msgItem], usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 } },
        });
      }
      res.end();
    });
  });

  try {
    await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
    await new Promise((r) => llmServer.listen(0, "127.0.0.1", r));
    port = httpServer.address().port;
    const llmPort = llmServer.address().port;

    // Security tests via direct HTTP fetch:
    // A) Bad Host -> 403, Bad Token -> 401
    const badAuth = await fetch(`http://127.0.0.1:${port}/internal/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(badAuth.status, 401);

    // B) Plan mode blocks mutating tools
    const planCfg = mcpServer.registerTurnToken({
      sessionId: env.session.id,
      turnId: "turn-plan",
      workDir: env.workDir,
      permissionMode: "plan",
    });
    const planListRes = await fetch(planCfg.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${planCfg.bearerToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const planListJson = await planListRes.json();
    assert.deepEqual(
      planListJson.result.tools.map((t) => t.name),
      ["manage_task"],
    );

    const planExecRes = await fetch(planCfg.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${planCfg.bearerToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "run_background_command", arguments: { command: "echo nope" } },
      }),
    });
    const planExecJson = await planExecRes.json();
    assert.equal(planExecJson.result.isError, true);
    assert.match(planExecJson.result.content[0].text, /Permission denied/);

    // C) Out-of-workspace cwd rejected in acceptEdits / workspace-write mode
    const wsCfg = mcpServer.registerTurnToken({
      sessionId: env.session.id,
      turnId: "turn-ws",
      workDir: env.workDir,
      permissionMode: "acceptEdits",
    });
    const escapeRes = await fetch(wsCfg.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${wsCfg.bearerToken}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "run_background_command", arguments: { command: "pwd", cwd: "/tmp" } },
      }),
    });
    const escapeJson = await escapeRes.json();
    assert.equal(escapeJson.result.isError, true);
    assert.match(escapeJson.result.content[0].text, /escapes session workspace root/);

    // D) Real codex-cli 0.164.0 invocation under workspace-write!
    const codexProbe = spawnSync("codex", ["--version"], { stdio: "ignore" });
    if (codexProbe.error || codexProbe.status !== 0) {
      if (process.env.CI_REQUIRE_CODEX === "1") {
        assert.fail("codex CLI binary is required when CI_REQUIRE_CODEX=1");
      }
      t.diagnostic("codex CLI not installed; skipped real codex spawn sub-step (MCP HTTP & security checks passed)");
      return;
    }

    fs.writeFileSync(
      path.join(codexHome, "config.toml"),
      [
        `model_provider = "Mock"`,
        `model = "mock-model"`,
        `[model_providers.Mock]`,
        `name = "Mock"`,
        `base_url = "http://127.0.0.1:${llmPort}"`,
        `env_key = "MOCK_KEY"`,
        `wire_api = "responses"`,
      ].join("\n"),
    );

    const args = [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "-C",
      env.workDir,
      "-s",
      "workspace-write",
      "-c",
      'sandbox_mode="workspace-write"',
      "-c",
      'approval_policy="never"',
      "-c",
      `mcp_servers.studio_tasks={url="${wsCfg.url}",bearer_token_env_var="${wsCfg.envVarName}",tools={run_background_command={approval_mode="approve"},manage_task={approval_mode="approve"},schedule={approval_mode="approve"}}}`,
      "run e2e command",
    ];

    const stdoutLines = [];
    const code = await new Promise((resolve) => {
      const child = spawn("codex", args, {
        cwd: env.workDir,
        env: {
          ...process.env,
          CODEX_HOME: codexHome,
          MOCK_KEY: "dummy",
          [wsCfg.envVarName]: wsCfg.bearerToken,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve(-99);
      }, 20000);
      child.stdout.on("data", (d) => stdoutLines.push(d.toString()));
      child.on("close", (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });

    assert.equal(code, 0);
    const outText = stdoutLines.join("");
    assert.match(outText, /"type":"mcp_tool_call"/);
    assert.match(outText, /"status":"completed"/);
    assert.match(outText, /E2E_VERIFIED/);
    assert.equal(fs.readFileSync(path.join(env.workDir, "e2e.txt"), "utf8").trim(), "CODEX_MCP_E2E_OK");
  } finally {
    mcpServer.disposeAll();
    sm.shutdownAll();
    await tm.shutdownAll(1000);
    httpServer.close();
    llmServer.close();
    fs.rmSync(codexHome, { recursive: true, force: true });
    env.cleanup();
  }
});

test("ScheduleManager: rejects impossible calendar cron and fires real one-shot timer", async () => {
  const env = createTestEnv();
  const fired = [];
  const sm = new ScheduleManager({
    repo: env.repo,
    callbacks: { onJobFired: (j) => fired.push(j) },
  });
  try {
    assert.throws(
      () =>
        sm.createSchedule({
          sessionId: env.session.id,
          cronExpression: "0 0 31 2 *",
          prompt: "impossible",
        }),
      /never matches/,
    );
    const job = sm.createSchedule({
      sessionId: env.session.id,
      durationSeconds: 5,
      prompt: "Timer ping!",
    });
    assert.equal(env.repo.getSession(env.session.id)?.activeScheduleCount, 1);
    await waitUntil(() => fired.length === 1, 7500, 100);
    assert.equal(fired[0].id, job.id);
    assert.equal(env.repo.getScheduledJob(job.id)?.status, "fired");
    assert.equal(env.repo.getSession(env.session.id)?.activeScheduleCount, 0);
  } finally {
    sm.shutdownAll();
    env.cleanup();
  }
});

test("AgentSessionManager integration: taskMcp token injection, static prompt, wakeup merge, and deleteSessionSafe cleanup", async () => {
  const env = createTestEnv();
  env.repo.updateSession(env.session.id, { nodeId: "test-node-1" });
  const capturedInputs = [];
  const semaphore = new ConcurrencySemaphore(2);
  const fakeRegistry = {
    semaphore,
    get: () => ({
      id: "codex",
      label: "Fake Codex",
      description: "Fake",
      protocol: "fake",
      supportsResume: true,
      checkAvailability: async () => ({ available: true }),
      runTurn: async (input, emit) => {
        capturedInputs.push(input);
        emit({
          type: "text_delta",
          sessionId: input.sessionId,
          turnId: input.turnId,
          delta: "ack",
        });
        return { externalSessionId: "ext-fake-1", aborted: false };
      },
    }),
  };

  const sm = new ScheduleManager({ repo: env.repo });
  const tm = new BackgroundTaskManager({
    repo: env.repo,
    tasksRoot: env.tasksRoot,
    allowLocalExecution: true,
  });
  const mcpServer = new TaskMcpServer({ portProvider: () => 4310, taskManager: tm, scheduleManager: sm });
  const sessionManager = new AgentSessionManager(
    fakeRegistry,
    env.repo,
    undefined,
    undefined,
    () => ({ apiKey: "sk-sp-fake-key", globalSystemPrompt: "Base prompt" }),
  );
  const wd = new WakeupDispatcher({
    repo: env.repo,
    scheduleManager: sm,
    coalesceMs: 100,
    host: {
      isSessionBusy: (sid) => sessionManager.isSessionActive(sid),
      isQueuePaused: (sid) => sessionManager.isQueuePaused(sid),
      clearQueuePaused: (sid) => sessionManager.clearQueuePaused(sid),
      hasQueuedMessages: (sid) => sessionManager.hasQueuedMessages(sid),
      getRuntimeDefaultsSafe: () => sessionManager.getRuntimeDefaultsSafe(),
      runWakeupTurn: (p) => sessionManager.runTurn(p),
      broadcast: (ev) => sessionManager.broadcastEvent(ev),
    },
  });
  sessionManager.setTaskServices({
    taskManager: tm,
    scheduleManager: sm,
    wakeupDispatcher: wd,
    mcpServer,
  });

  try {
    // Seed a pending notification before user turn (e.g. paused state)
    wd.enqueueTaskFinished(
      {
        id: "task_pre1",
        sessionId: env.session.id,
        kind: "command",
        summary: "Pre-existing task",
        command: "echo done",
        cwd: env.workDir,
        tty: false,
        status: "completed",
        exitCode: 0,
        wakeOnExit: true,
        patternMatched: false,
        logBytes: 4,
        startedAt: Date.now() - 500,
        finishedAt: Date.now(),
      },
      "done",
    );

    await sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "User message here",
      adapterId: "codex",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
      apiKey: "sk-sp-fake-key",
      globalSystemPrompt: "Base prompt",
    });

    assert.equal(capturedInputs.length, 1);
    assert.ok(capturedInputs[0].taskMcp?.bearerToken.startsWith("ts-mcp-"));
    assert.match(capturedInputs[0].systemPrompt, /BACKGROUND TASKS & SCHEDULING/);
    // Adapter sees absorbed wakeup + user prompt, while DB turn keeps clean user prompt!
    assert.match(capturedInputs[0].prompt, /task_pre1/);
    assert.match(capturedInputs[0].prompt, /User message here/);
    const detail = env.repo.getSessionWithTurns(env.session.id);
    assert.equal(detail.turns[0].prompt, "User message here");
    assert.equal(detail.turns[0].trigger, "user");

    // Start a long task & active schedule, then verify deleteSessionSafe kills & cancels both
    const bg = await tm.startCommand({
      sessionId: env.session.id,
      command: "sleep 30",
      cwd: env.workDir,
      summary: "Sleeper",
      waitMsBeforeAsync: 500,
    });
    const sched = sm.createSchedule({
      sessionId: env.session.id,
      durationSeconds: 30,
      prompt: "later",
    });
    assert.equal(bg.status, "running");
    assert.equal(sched.status, "active");

    const deleted = await sessionManager.deleteSessionSafe(env.session.id);
    assert.equal(deleted, true);
    assert.equal(env.repo.countRunningTasks(env.session.id), 0);
    assert.equal(env.repo.listActiveScheduledJobs().filter((j) => j.sessionId === env.session.id).length, 0);
  } finally {
    mcpServer.disposeAll();
    wd.disposeAll();
    sm.shutdownAll();
    await tm.shutdownAll(1000);
    env.cleanup();
  }
});

test("validateSafeWakePattern allows normal patterns and rejects ReDoS constructs", () => {
  const ok1 = validateSafeWakePattern("Server listening on :(\\d+)");
  assert.ok(ok1.test("Server listening on :4310"));
  const ok2 = validateSafeWakePattern("(ready|started|compiled)");
  assert.ok(ok2.test("Vite ready in 120ms"));
  const ok3 = validateSafeWakePattern("^ERROR:\\s+[A-Z0-9_]+$");
  assert.ok(ok3.test("ERROR: ECONNREFUSED"));

  for (const dangerous of [
    "(a+)+$",
    "(\\w*)*",
    "(a|aa)+",
    "^((a|aa))+$",
    "((a|aa))+$",
    "([a-z]+){1,}",
    "(\\w+)\\1",
  ]) {
    assert.throws(
      () => validateSafeWakePattern(dangerous),
      (err) => err && err.code === "INVALID_PATTERN",
      `Expected ${dangerous} to be rejected`,
    );
  }
});

test("BackgroundTaskManager rejects local host execution by default (Pure Hub boundary)", async () => {
  const env = createTestEnv();
  const tm = new BackgroundTaskManager({ repo: env.repo, tasksRoot: env.tasksRoot });
  try {
    await assert.rejects(
      () =>
        tm.startCommand({
          sessionId: env.session.id,
          command: "echo should-not-run",
          cwd: env.workDir,
          summary: "Blocked local task",
        }),
      (err) => err && err.code === "LOCAL_EXECUTION_DISABLED",
    );
  } finally {
    await tm.shutdownAll(1000);
    env.cleanup();
  }
});


test("TaskMcpServer aligns and clamps waitMsBeforeAsync between 500 and 15000", async () => {
  const env = createTestEnv();
  const tm = new BackgroundTaskManager({ repo: env.repo, tasksRoot: env.tasksRoot, allowLocalExecution: true });
  const sm = new ScheduleManager({ repo: env.repo });
  let port = 0;
  const mcpServer = new TaskMcpServer({
    portProvider: () => port,
    taskManager: tm,
    scheduleManager: sm,
  });
  const app = new Hono();
  app.all("/internal/mcp", (c) => mcpServer.handleRequest(c));
  const srv = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  port = srv.address().port;

  try {
    const cfg = mcpServer.registerTurnToken({
      sessionId: env.session.id,
      turnId: "t-clamp",
      workDir: env.workDir,
      permissionMode: "acceptEdits",
    });
    const call = async (method, params = {}) => {
      const res = await fetch(cfg.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${cfg.bearerToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };

    const listed = await call("tools/list");
    const runTool = listed.tools.find((t) => t.name === "run_background_command");
    assert.equal(runTool.inputSchema.properties.waitMsBeforeAsync.minimum, 500);
    assert.equal(runTool.inputSchema.properties.waitMsBeforeAsync.maximum, 15000);

    // 20000 and 60000 would both have exceeded the old schema/max cap; clamping allows them cleanly
    const rHigh = await call("tools/call", {
      name: "run_background_command",
      arguments: { command: "echo CLAMP_HIGH_OK", waitMsBeforeAsync: 60000 },
    });
    assert.equal(rHigh.isError, false);
    const highData = JSON.parse(rHigh.content[0].text);
    assert.match(highData.output, /CLAMP_HIGH_OK/);

    const rLow = await call("tools/call", {
      name: "run_background_command",
      arguments: { command: "sleep 1.0; echo CLAMP_LOW_OK", waitMsBeforeAsync: 50 },
    });
    assert.equal(rLow.isError, false);
    const lowData = JSON.parse(rLow.content[0].text);
    assert.equal(lowData.backgrounded, true);
  } finally {
    mcpServer.disposeAll();
    sm.shutdownAll();
    await tm.shutdownAll(1000);
    srv.closeAllConnections?.();
    await new Promise((resolve) => srv.close(() => resolve()));
    env.cleanup();
  }
});

async function createTaskWakeupHarness({ coalesceMs = 80, sfClient = undefined } = {}) {
  const env = createTestEnv();
  const state = {
    busy: false,
    paused: false,
    hasQueue: false,
    clearQueuePausedCalls: 0,
    wakeupTurns: [],
    broadcasts: [],
    patternMatchedEvents: [],
    finishedEvents: [],
  };

  const sm = new ScheduleManager({
    repo: env.repo,
    callbacks: {
      onJobFired: (job) => wd.enqueueScheduleFired(job),
    },
  });

  let wd;
  const tm = new BackgroundTaskManager({
    repo: env.repo,
    tasksRoot: env.tasksRoot,
    allowLocalExecution: true,
    sfClient,
    callbacks: {
      onTaskFinished: (task, tail) => {
        state.finishedEvents.push({ task, tail });
        wd.enqueueTaskFinished(task, tail);
      },
      onPatternMatched: (task, snippet, tail) => {
        state.patternMatchedEvents.push({ task, snippet, tail });
        wd.enqueueTaskPatternMatched(task, snippet, tail);
      },
    },
  });

  wd = new WakeupDispatcher({
    repo: env.repo,
    scheduleManager: sm,
    coalesceMs,
    maxAutoWakeups: 5,
    host: {
      isSessionBusy: () => state.busy,
      isQueuePaused: () => state.paused,
      clearQueuePaused: () => {
        state.clearQueuePausedCalls += 1;
        state.paused = false;
      },
      hasQueuedMessages: () => state.hasQueue,
      getRuntimeDefaultsSafe: () => ({ apiKey: "sk-sp-test-key" }),
      runWakeupTurn: async (p) => {
        state.wakeupTurns.push(p);
        wd.onTurnFinished(p.sessionId);
      },
      broadcast: (ev) => state.broadcasts.push(ev),
    },
  });

  const mcpServer = new TaskMcpServer({
    portProvider: () => port,
    taskManager: tm,
    scheduleManager: sm,
    wakeupDispatcher: wd,
  });

  const app = new Hono();
  app.all("/internal/mcp", (c) => mcpServer.handleRequest(c));
  registerTaskRoutes(app, /** @type {any} */ ({
    repo: env.repo,
    taskManager: tm,
    scheduleManager: sm,
    wakeupDispatcher: wd,
  }));

  const srv = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;

  const tok = mcpServer.registerTurnToken({
    sessionId: env.session.id,
    turnId: "t-harness-1",
    workDir: env.workDir,
    permissionMode: "acceptEdits",
  });

  const callMcp = async (name, args, bearer = tok.bearerToken) => {
    const res = await fetch(`http://127.0.0.1:${port}/internal/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    assert.equal(res.status, 200);
    const rpc = await res.json();
    const text = rpc.result?.content?.[0]?.text ?? "";
    return {
      isError: Boolean(rpc.result?.isError),
      text,
      data: rpc.result?.isError ? null : JSON.parse(text),
    };
  };

  return {
    env,
    sm,
    tm,
    wd,
    mcpServer,
    port,
    tok,
    state,
    callMcp,
    async cleanup() {
      mcpServer.disposeAll();
      wd.disposeAll();
      sm.shutdownAll();
      await tm.shutdownAll(1000);
      srv.closeAllConnections?.();
      await new Promise((resolve) => srv.close(() => resolve()));
      env.cleanup();
    },
  };
}

test("Terminal status suppresses late failure events, including retries after a failed flush", async () => {
  const h = await createTaskWakeupHarness();
  try {
    h.state.busy = true;
    const sid = h.env.session.id;
    const started = await h.callMcp("run_background_command", {
      command: "sleep 0.9; echo FAILURE; exit 1",
      waitMsBeforeAsync: 500,
    });
    const taskId = started.data.taskId;
    const readStatus = () => h.callMcp("manage_task", { action: "status", taskId });
    assert.equal((await readStatus()).data.task.status, "running");
    await waitUntil(() => h.tm.getTask(taskId)?.status === "failed");
    await h.callMcp("manage_task", { action: "list" });
    assert.equal(h.wd.pendingBySession.get(sid)?.length, 1);

    h.state.busy = false;
    h.wd.host.runWakeupTurn = async () => {
      assert.equal((await readStatus()).data.task.status, "failed");
      throw new Error("simulate rejected wakeup");
    };
    await h.wd.flushSession(sid);
    assert.equal(h.wd.pendingBySession.get(sid)?.length ?? 0, 0);
    assert.equal(h.wd.deliveryPausedSessions.has(sid), false);
    h.wd.enqueueTaskFinished(h.state.finishedEvents[0].task, "late duplicate");
    assert.equal(h.wd.pendingBySession.get(sid)?.length ?? 0, 0);
    assert.equal(h.wd.notifyUserTurn(sid), null);
  } finally {
    await h.cleanup();
  }
});

test("Background task wakeup dedup: MCP EOF status consumes stale finish wakeup vs positive control", async () => {
  const h = await createTaskWakeupHarness();
  try {
    // 1. Regression incident: task finishes while turn is busy, agent reads EOF status in same turn -> NO wakeup turn
    h.state.busy = true;
    const started = await h.callMcp("run_background_command", {
      command: "sleep 0.7; echo DONE_TASK_WAKEUP",
      summary: "Borderline command",
      waitMsBeforeAsync: 500,
    });
    assert.equal(started.isError, false);
    assert.equal(started.data.backgrounded, true);
    const taskId = started.data.taskId;

    await waitUntil(() => h.tm.getTask(taskId)?.status === "completed");
    const statusRes = await h.callMcp("manage_task", {
      action: "status",
      taskId,
      fromOffset: 0,
    });
    assert.equal(statusRes.isError, false);
    assert.equal(statusRes.data.task.status, "completed");
    assert.equal(statusRes.data.nextOffset, statusRes.data.logBytes);

    h.state.busy = false;
    h.wd.onTurnFinished(h.env.session.id);
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(h.state.wakeupTurns.length, 0);
    assert.equal(h.wd.notifyUserTurn(h.env.session.id), null);

    // 2. Positive control: without reading status, finishing wakes the session once
    h.state.busy = true;
    const control = await h.callMcp("run_background_command", {
      command: "sleep 0.7; echo POS_CTRL_OK",
      summary: "Uninspected command",
      waitMsBeforeAsync: 500,
    });
    assert.equal(control.data.backgrounded, true);
    const ctrlId = control.data.taskId;

    await waitUntil(() => h.tm.getTask(ctrlId)?.status === "completed");
    h.state.busy = false;
    h.wd.onTurnFinished(h.env.session.id);
    await waitUntil(() => h.state.wakeupTurns.length === 1);
    assert.match(h.state.wakeupTurns[0].prompt, new RegExp(ctrlId));
  } finally {
    await h.cleanup();
  }
});

test("Background task wakeup dedup: partial read keeps notification while EOF incremental and default tail consume", async () => {
  const h = await createTaskWakeupHarness();
  const payloadCmd = `sleep 0.7; ${JSON.stringify(process.execPath)} -e 'process.stdout.write("A".repeat(12000))'`;
  try {
    // 1. Partial incremental read (nextOffset < logBytes) keeps wakeup pending
    h.state.busy = true;
    const rPartial = await h.callMcp("run_background_command", {
      command: payloadCmd,
      summary: "Large partial task",
      waitMsBeforeAsync: 500,
    });
    const idPartial = rPartial.data.taskId;
    await waitUntil(() => h.tm.getTask(idPartial)?.status === "completed");

    const chunk1 = await h.callMcp("manage_task", {
      action: "status",
      taskId: idPartial,
      fromOffset: 0,
      tailBytes: 1024,
    });
    assert.equal(chunk1.data.nextOffset, 1024);
    assert.ok(chunk1.data.nextOffset < chunk1.data.logBytes);

    h.state.busy = false;
    h.wd.onTurnFinished(h.env.session.id);
    await waitUntil(() => h.state.wakeupTurns.length === 1);
    assert.match(h.state.wakeupTurns[0].prompt, new RegExp(idPartial));

    // 2. Multi-chunk incremental read consumes only once EOF is reached
    h.state.busy = true;
    const rIncr = await h.callMcp("run_background_command", {
      command: payloadCmd,
      summary: "Large incremental task",
      waitMsBeforeAsync: 500,
    });
    const idIncr = rIncr.data.taskId;
    await waitUntil(() => h.tm.getTask(idIncr)?.status === "completed");

    const part1 = await h.callMcp("manage_task", {
      action: "status",
      taskId: idIncr,
      fromOffset: 0,
      tailBytes: 6000,
    });
    assert.ok(part1.data.nextOffset < part1.data.logBytes);

    const part2 = await h.callMcp("manage_task", {
      action: "status",
      taskId: idIncr,
      fromOffset: part1.data.nextOffset,
      tailBytes: 8000,
    });
    assert.equal(part2.data.nextOffset, part2.data.logBytes);
    assert.equal(h.wd.notifyUserTurn(h.env.session.id), null);

    // 3. Default tail read (>8 KiB log with omitted fromOffset) reads to EOF and consumes
    const rTail = await h.callMcp("run_background_command", {
      command: payloadCmd,
      summary: "Large default tail task",
      waitMsBeforeAsync: 500,
    });
    const idTail = rTail.data.taskId;
    await waitUntil(() => h.tm.getTask(idTail)?.status === "completed");

    const tailRes = await h.callMcp("manage_task", {
      action: "status",
      taskId: idTail,
    });
    assert.equal(tailRes.data.nextOffset, tailRes.data.logBytes);
    assert.equal(h.wd.notifyUserTurn(h.env.session.id), null);
  } finally {
    await h.cleanup();
  }
});

test("WakeupDispatcher.consumeTaskNotifications isolates sessions/items, syncs paused count, preserves manual Stop, and keeps timer rules", async () => {
  const env = createTestEnv();
  const sess2 = env.repo.createSession({
    kind: "conversation",
    projectId: null,
    workDir: env.workDir,
    isScratch: false,
    title: "Session 2",
    adapterId: "codex",
    model: "qwen4-max-preview",
    permissionMode: "acceptEdits",
  });
  let paused = true;
  let clearQueuePausedCalls = 0;
  const wakeupTurns = [];
  const broadcasts = [];

  const sm = new ScheduleManager({ repo: env.repo });
  const wd = new WakeupDispatcher({
    repo: env.repo,
    scheduleManager: sm,
    coalesceMs: 50,
    host: {
      isSessionBusy: () => false,
      isQueuePaused: () => paused,
      clearQueuePaused: () => {
        clearQueuePausedCalls += 1;
        paused = false;
      },
      hasQueuedMessages: () => false,
      getRuntimeDefaultsSafe: () => ({ apiKey: "sk-sp-test-key" }),
      runWakeupTurn: async (p) => {
        wakeupTurns.push(p);
        wd.onTurnFinished(p.sessionId);
      },
      broadcast: (ev) => broadcasts.push(ev),
    },
  });

  const makeTaskSummary = (sessionId, id) => ({
    id,
    sessionId,
    kind: "command",
    summary: id,
    command: `echo ${id}`,
    cwd: env.workDir,
    tty: false,
    status: "completed",
    exitCode: 0,
    wakeOnExit: true,
    patternMatched: false,
    logBytes: 10,
    startedAt: Date.now() - 100,
    finishedAt: Date.now(),
  });

  try {
    const sid = env.session.id;
    const sid2 = sess2.id;

    // 1. Timer cancelOn fires during enqueueTaskFinished; timers created AFTER completion stay active
    const tAny = sm.createSchedule({ sessionId: sid, durationSeconds: 20, prompt: "any", cancelOn: "any" });
    const tMatch = sm.createSchedule({ sessionId: sid, durationSeconds: 20, prompt: "match", cancelOn: "task_A" });

    wd.enqueueTaskPatternMatched(makeTaskSummary(sid, "task_A"), "READY", "READY");
    wd.enqueueTaskFinished(makeTaskSummary(sid, "task_A"), "done A");
    const tAfter = sm.createSchedule({ sessionId: sid, durationSeconds: 20, prompt: "after", cancelOn: "task_other" });

    assert.equal(env.repo.getScheduledJob(tAny.id).status, "cancelled");
    assert.equal(env.repo.getScheduledJob(tMatch.id).status, "cancelled");
    assert.equal(env.repo.getScheduledJob(tAfter.id).status, "active");

    wd.enqueueTaskFinished(makeTaskSummary(sid, "task_B"), "done B");
    wd.enqueueScheduleFired({
      id: "sched_keep",
      sessionId: sid,
      kind: "timer",
      status: "active",
      prompt: "keep schedule",
      firedCount: 1,
      isDaemon: false,
      createdAt: Date.now(),
    });
    env.repo.createSession({
      id: "sub_keep",
      kind: "conversation",
      projectId: null,
      workDir: env.workDir,
      isScratch: false,
      title: "Sub",
      adapterId: "codex",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
      sessionType: "sub",
      parentSessionId: sid,
      subagentRole: "Reviewer",
    });
    wd.enqueueSubagentFinished({
      parentSessionId: sid,
      subagentId: "sub_keep",
      role: "Reviewer",
      title: "Sub",
      adapterId: "codex",
      model: "qwen4-max-preview",
      turnSeq: 1,
      status: "completed",
      text: "done sub",
      durationMs: 500,
    });

    await waitUntil(() => wd.getPausedState(sid)?.pendingCount === 5);

    // Wrong session or wrong task ID must not alter anything
    assert.equal(wd.consumeTaskNotifications(sid2, "task_A"), 0);
    assert.equal(wd.consumeTaskNotifications(sid, "task_missing"), 0);
    assert.equal(wd.getPausedState(sid)?.pendingCount, 5);

    // Consume only task_A pattern
    assert.equal(wd.consumeTaskNotifications(sid, "task_A", { finished: false, pattern: true }), 1);
    assert.equal(wd.getPausedState(sid)?.pendingCount, 4);
    assert.equal(broadcasts[broadcasts.length - 1].pendingCount, 4);

    // Consume task_A finished; task_B, sched_keep, sub_keep remain intact
    assert.equal(wd.consumeTaskNotifications(sid, "task_A"), 1);
    assert.equal(wd.getPausedState(sid)?.pendingCount, 3);
    assert.equal(env.repo.getScheduledJob(tAfter.id).status, "active");

    // Verify subagent consume decrements too and remaining task_B + sched_keep survive
    assert.equal(wd.consumeSubagentNotifications(sid, "sub_keep", { upToTurnSeq: 1 }), 1);
    assert.equal(wd.getPausedState(sid)?.pendingCount, 2);
    const merged = wd.notifyUserTurn(sid);
    assert.ok(merged);
    assert.match(merged, /task_B/);
    assert.match(merged, /sched_keep/);
    assert.doesNotMatch(merged, /task_A/);
    assert.doesNotMatch(merged, /sub_keep/);

    // 2. Paused session pruned 2 -> 1 -> 0 emits wakeup_paused updates, clears paused state, and preserves manual Stop
    wd.enqueueTaskFinished(makeTaskSummary(sid2, "task_C"), "done C");
    wd.enqueueTaskFinished(makeTaskSummary(sid2, "task_D"), "done D");
    await waitUntil(() => wd.getPausedState(sid2)?.pendingCount === 2);

    assert.equal(wd.consumeTaskNotifications(sid2, "task_C"), 1);
    assert.equal(wd.getPausedState(sid2)?.pendingCount, 1);
    assert.equal(broadcasts[broadcasts.length - 1].sessionId, sid2);
    assert.equal(broadcasts[broadcasts.length - 1].pendingCount, 1);

    assert.equal(wd.consumeTaskNotifications(sid2, "task_D"), 1);
    assert.equal(wd.getPausedState(sid2), null);
    assert.deepEqual(broadcasts[broadcasts.length - 1], {
      type: "wakeup_paused",
      sessionId: sid2,
      reason: "",
      pendingCount: 0,
    });
    assert.equal(clearQueuePausedCalls, 0);

    // Flush timer must have been cleared (unpausing does not flush empty queue)
    paused = false;
    await new Promise((resolve) => setTimeout(resolve, 140));
    assert.equal(wakeupTurns.length, 0);
  } finally {
    wd.disposeAll();
    sm.shutdownAll();
    env.cleanup();
  }
});

test("Late pattern after kill guard, MCP/HTTP kill consume, and negative paths preserve pending wakeups", async () => {
  let capturedStreamCbs = null;
  const fakeSfClient = {
    async openExecStream(_nodeId, opts) {
      capturedStreamCbs = opts;
      return {
        closed: false,
        writeStdin() {},
        closeStdin() {},
        cancel() {
          // Deliberately stay open briefly to simulate late output arriving after killTask() sets killedIntentionally
        },
      };
    },
  };

  const h = await createTaskWakeupHarness({ sfClient: fakeSfClient });
  try {
    const sid = h.env.session.id;

    // 1. Late pattern emission after killTask() must NOT trigger onPatternMatched
    const remote = await h.tm.startCommand({
      sessionId: sid,
      nodeId: "n-1",
      command: "serve",
      cwd: "",
      summary: "Remote daemon",
      waitMsBeforeAsync: 500,
      wakeOnPattern: "READY",
    });
    assert.equal(remote.backgrounded, true);

    const killPromise = h.tm.killTask(remote.task.id, sid);
    capturedStreamCbs.onStdout(Buffer.from("READY\n"));
    capturedStreamCbs.onExit(137);
    await killPromise;

    assert.equal(h.state.patternMatchedEvents.length, 0);
    assert.equal(h.state.finishedEvents.length, 0);
    assert.equal(h.wd.notifyUserTurn(sid), null);

    // 2. MCP kill consumes pending task_pattern notification
    h.state.busy = true;
    const mcpPatternTask = await h.callMcp("run_background_command", {
      command: "sleep 0.7; echo MCP_READY; sleep 30",
      summary: "MCP daemon",
      waitMsBeforeAsync: 500,
      wakeOnPattern: "MCP_READY",
    });
    const mcpId = mcpPatternTask.data.taskId;
    await waitUntil(() => h.tm.getTask(mcpId)?.patternMatched === true);

    const mcpKill = await h.callMcp("manage_task", { action: "kill", taskId: mcpId });
    assert.equal(mcpKill.isError, false);
    assert.equal(h.wd.notifyUserTurn(sid), null);

    // 3. HTTP POST /api/tasks/:taskId/kill consumes pending task_pattern notification
    const httpPatternTask = await h.callMcp("run_background_command", {
      command: "sleep 0.7; echo HTTP_READY; sleep 30",
      summary: "HTTP daemon",
      waitMsBeforeAsync: 500,
      wakeOnPattern: "HTTP_READY",
    });
    const httpId = httpPatternTask.data.taskId;
    await waitUntil(() => h.tm.getTask(httpId)?.patternMatched === true);

    const httpKillRes = await fetch(`http://127.0.0.1:${h.port}/api/tasks/${httpId}/kill`, {
      method: "POST",
    });
    assert.equal(httpKillRes.status, 200);
    assert.equal(h.wd.notifyUserTurn(sid), null);

    // 4. Negative paths must NOT consume: list, HTTP log poll, permission-denied kill (plan), send_input
    const planTok = h.mcpServer.registerTurnToken({
      sessionId: sid,
      turnId: "t-plan",
      workDir: h.env.workDir,
      permissionMode: "plan",
    });

    const negFinish = await h.callMcp("run_background_command", {
      command: "sleep 0.7; echo NEG_DONE",
      summary: "Neg finished",
      waitMsBeforeAsync: 500,
    });
    const negFinishId = negFinish.data.taskId;
    await waitUntil(() => h.tm.getTask(negFinishId)?.status === "completed");

    const listRes = await h.callMcp("manage_task", { action: "list" });
    assert.equal(listRes.isError, false);

    const httpLogRes = await fetch(`http://127.0.0.1:${h.port}/api/tasks/${negFinishId}/log`);
    assert.equal(httpLogRes.status, 200);

    const planKillRes = await h.callMcp("manage_task", { action: "kill", taskId: negFinishId }, planTok.bearerToken);
    assert.equal(planKillRes.isError, true);
    assert.match(planKillRes.text, /Permission denied/);

    const negPattern = await h.callMcp("run_background_command", {
      command: "sleep 0.7; echo INPUT_READY; sleep 30",
      summary: "Neg input pattern",
      waitMsBeforeAsync: 500,
      wakeOnPattern: "INPUT_READY",
    });
    const negPatternId = negPattern.data.taskId;
    await waitUntil(() => h.tm.getTask(negPatternId)?.patternMatched === true);

    const sendRes = await h.callMcp("manage_task", {
      action: "send_input",
      taskId: negPatternId,
      input: "ping\n",
    });
    assert.equal(sendRes.isError, false);

    // Both pending notifications must still be intact before merging via notifyUserTurn
    const remainingWakeup = h.wd.notifyUserTurn(sid);
    assert.ok(remainingWakeup);
    assert.match(remainingWakeup, new RegExp(negFinishId));
    assert.match(remainingWakeup, new RegExp(negPatternId));
  } finally {
    await h.cleanup();
  }
});

test("WakeupDispatcher allows claude-code and configured OpenAI Compat codex auto-wakeup without global Alibaba apiKey", async () => {
  const { repo, root, cleanup } = createTestEnv();
  const sm = new ScheduleManager({ repo });
  const fired = [];
  const wd = new WakeupDispatcher({
    repo,
    scheduleManager: sm,
    coalesceMs: 20,
    host: {
      isSessionBusy: () => false,
      isQueuePaused: () => false,
      clearQueuePaused: () => {},
      hasQueuedMessages: () => false,
      getRuntimeDefaultsSafe: () => ({ apiKey: "" }),
      requiresGlobalApiKey: (adapterId, accountId) =>
        adapterId !== "codex-openai" &&
        adapterId !== "agy-acp" &&
        adapterId !== "claude-code" &&
        !(adapterId === "codex" && accountId === "oai-compat-1"),
      runWakeupTurn: async (p) => {
        fired.push(p);
      },
      broadcast: () => {},
    },
  });
  try {
    const claudeParent = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: root,
      isScratch: true,
      nodeId: "node-1",
      title: "Claude Parent",
      adapterId: "claude-code",
      accountId: "alibaba",
      model: "deepseek-v4.1-flash-1214",
      permissionMode: "acceptEdits",
    });
    const oaiCompatParent = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: root,
      isScratch: true,
      nodeId: "node-1",
      title: "OpenAI Compat Parent",
      adapterId: "codex",
      accountId: "oai-compat-1",
      model: "gpt-4.1",
      permissionMode: "acceptEdits",
    });
    const legacyCodexParent = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: root,
      isScratch: true,
      nodeId: "node-1",
      title: "Legacy Codex Parent",
      adapterId: "codex",
      model: "qwen3-coder-plus",
      permissionMode: "acceptEdits",
    });

    const mkSub = (parentSessionId, title) =>
      repo.createSession({
        kind: "conversation",
        projectId: null,
        workDir: root,
        isScratch: true,
        nodeId: "node-1",
        title,
        adapterId: "agy-acp",
        model: "gemini-helium",
        permissionMode: "plan",
        sessionType: "sub",
        parentSessionId,
      });

    const subC = mkSub(claudeParent.id, "Sub C");
    const subO = mkSub(oaiCompatParent.id, "Sub O");
    const subL = mkSub(legacyCodexParent.id, "Sub L");

    const mkSubFinished = (parentSessionId, subagentId) => ({
      parentSessionId,
      subagentId,
      role: "Reviewer",
      title: "Review",
      adapterId: "agy-acp",
      model: "gemini-helium",
      turnSeq: 1,
      status: "completed",
      text: "done",
      durationMs: 100,
    });

    wd.enqueueSubagentFinished(mkSubFinished(claudeParent.id, subC.id));
    wd.enqueueSubagentFinished(mkSubFinished(oaiCompatParent.id, subO.id));
    wd.enqueueSubagentFinished(mkSubFinished(legacyCodexParent.id, subL.id));
    await waitUntil(() => fired.length === 2, 2000);
    assert.deepEqual(
      fired.map((f) => f.sessionId).sort(),
      [claudeParent.id, oaiCompatParent.id].sort(),
    );
    assert.ok(wd.getPausedState(legacyCodexParent.id));
  } finally {
    wd.disposeAll();
    sm.shutdownAll();
    cleanup();
  }
});

test("cron: handles the 2096->2104 leap-day century gap and skips DST spring-forward gaps", (t) => {
  const afterLeap = new Date(2096, 1, 29, 0, 1, 0, 0).getTime();
  const next = nextCronTimestamp("0 0 29 2 *", afterLeap);
  const d = new Date(next);
  assert.equal(d.getFullYear(), 2104);
  assert.equal(d.getMonth(), 1);
  assert.equal(d.getDate(), 29);
  assert.equal(d.getHours(), 0);
  assert.equal(d.getMinutes(), 0);

  const cronPath = path.resolve("apps/server/dist/tasks/cron.js");
  const script = [
    'import { pathToFileURL } from "node:url";',
    `const { nextCronTimestamp } = await import(pathToFileURL(${JSON.stringify(cronPath)}).href);`,
    "const from = new Date(2026, 2, 7, 12, 0, 0).getTime();",
    'const ts = nextCronTimestamp("30 2 * * *", from);',
    "const d = new Date(ts);",
    "console.log(JSON.stringify({ year: d.getFullYear(), month: d.getMonth(), day: d.getDate(), hour: d.getHours(), minute: d.getMinutes() }));",
  ].join("\n");
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    env: { ...process.env, TZ: "America/New_York" },
    encoding: "utf8",
  });
  if (res.status !== 0) {
    t.skip(`TZ-based DST check unavailable: ${res.stderr || String(res.error)}`);
    return;
  }
  const parsed = JSON.parse(res.stdout.trim().split("\n").pop());
  assert.deepEqual(parsed, { year: 2026, month: 2, day: 9, hour: 2, minute: 30 });
});

test("ScheduleManager: null update does not recurse, maxIterations is validated, and next cron tick is not skipped", () => {
  const env = createTestEnv();
  try {
    const sm = new ScheduleManager({ repo: env.repo });
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      assert.throws(
        () =>
          sm.createSchedule({
            sessionId: env.session.id,
            cronExpression: "* * * * *",
            prompt: "bad maxIterations",
            maxIterations: bad,
          }),
        (err) => err && err.code === "INVALID_ARGUMENT",
        `maxIterations=${String(bad)} should be rejected`,
      );
    }
    const valid = sm.createSchedule({
      sessionId: env.session.id,
      cronExpression: "0 0 * * *",
      prompt: "valid maxIterations",
      maxIterations: 2,
    });
    assert.equal(valid.maxIterations, 2);
    sm.cancelJob(valid.id);

    // updateScheduledJob returning null must return without falling back to the stale
    // active job (whose fireAt is in the past) and recursively calling armJob/handleFire.
    const staleFireAt = Date.now() - 5000;
    env.repo.insertScheduledJob({
      id: "sched_null_update",
      sessionId: env.session.id,
      kind: "cron",
      prompt: "null update",
      cronExpr: "* * * * *",
      fireAt: staleFireAt,
      createdAt: staleFireAt - 1000,
    });
    let updateCalls = 0;
    const fakeRepo = Object.create(env.repo);
    fakeRepo.updateScheduledJob = () => {
      updateCalls += 1;
      return null;
    };
    const smNull = new ScheduleManager({ repo: fakeRepo });
    smNull.handleFire("sched_null_update");
    assert.equal(updateCalls, 1);
    smNull.shutdownAll();

    // Firing at 12:00:59.5 must schedule 12:01, not skip to 12:02.
    const boundary = new Date(2026, 5, 1, 12, 0, 0, 0).getTime();
    env.repo.insertScheduledJob({
      id: "sched_no_skip",
      sessionId: env.session.id,
      kind: "cron",
      prompt: "no skip",
      cronExpr: "* * * * *",
      fireAt: boundary,
      createdAt: boundary - 60_000,
    });
    const realNow = Date.now;
    Date.now = () => boundary + 59_500;
    try {
      sm.handleFire("sched_no_skip");
    } finally {
      Date.now = realNow;
    }
    const updated = env.repo.getScheduledJob("sched_no_skip");
    assert.equal(updated?.fireAt, new Date(2026, 5, 1, 12, 1, 0, 0).getTime());
    sm.shutdownAll();
  } finally {
    env.cleanup();
  }
});

test("ScheduleManager: restoreOnBoot persists rescheduled misfire fireAt and emits onJobCancelled", () => {
  const env = createTestEnv();
  const updatedJobs = [];
  const cancelledJobs = [];
  const sm = new ScheduleManager({
    repo: env.repo,
    callbacks: {
      onScheduleUpdated: (j) => updatedJobs.push(j),
      onJobCancelled: (j) => cancelledJobs.push(j),
    },
  });
  try {
    const before = Date.now();
    env.repo.insertScheduledJob({
      id: "sched_boot_misfire",
      sessionId: env.session.id,
      kind: "timer",
      prompt: "misfire",
      fireAt: before - 30_000,
      createdAt: before - 60_000,
    });
    const restored = sm.restoreOnBoot();
    assert.equal(restored.misfired, 1);
    const persisted = env.repo.getScheduledJob("sched_boot_misfire");
    assert.ok(persisted.fireAt > before && persisted.fireAt <= Date.now() + 2000);
    assert.ok(
      updatedJobs.some((j) => j.id === "sched_boot_misfire" && j.fireAt === persisted.fireAt),
      "restoreOnBoot must emit updated job after persisting fireAt",
    );

    const t1 = sm.createSchedule({ sessionId: env.session.id, durationSeconds: 30, prompt: "cancel me" });
    sm.cancelJob(t1.id, env.session.id);
    assert.ok(cancelledJobs.some((j) => j.id === t1.id && j.status === "cancelled"));

    const t2 = sm.createSchedule({
      sessionId: env.session.id,
      durationSeconds: 30,
      prompt: "match me",
      cancelOn: "task_x",
    });
    assert.equal(sm.cancelMatchingTimers(env.session.id, "task_x"), 1);
    assert.ok(cancelledJobs.some((j) => j.id === t2.id && j.status === "cancelled"));
  } finally {
    sm.shutdownAll();
    env.cleanup();
  }
});

test("BackgroundTaskManager: remote starts reserve quota and killSessionTasks cancels in-flight streams", async () => {
  const env = createTestEnv();
  const pending = [];
  const fakeSfClient = {
    openExecStream(_nodeId, opts) {
      return new Promise((resolve) => {
        pending.push({ opts, resolve });
      });
    },
  };
  const tm = new BackgroundTaskManager({
    repo: env.repo,
    tasksRoot: env.tasksRoot,
    sfClient: fakeSfClient,
    allowLocalExecution: false,
  });
  try {
    const sid = env.session.id;
    const starts = [];
    for (let i = 0; i < 5; i++) {
      starts.push(
        tm.startCommand({
          sessionId: sid,
          nodeId: "node-1",
          command: `serve-${i}`,
          cwd: "",
          summary: `Remote ${i}`,
          waitMsBeforeAsync: 500,
        }),
      );
    }
    await waitUntil(() => pending.length === 5, 2000);
    await assert.rejects(
      () =>
        tm.startCommand({
          sessionId: sid,
          nodeId: "node-1",
          command: "serve-overflow",
          cwd: "",
          summary: "Remote overflow",
          waitMsBeforeAsync: 500,
        }),
      (err) => err && err.code === "TASK_QUOTA_EXCEEDED",
    );

    await tm.killSessionTasks(sid);
    let cancelledStreams = 0;
    for (const { resolve } of pending) {
      resolve({
        closed: false,
        writeStdin() {},
        closeStdin() {},
        cancel() {
          cancelledStreams += 1;
        },
      });
    }
    const settled = await Promise.allSettled(starts);
    assert.equal(settled.length, 5);
    for (const r of settled) {
      assert.equal(r.status, "rejected");
      assert.equal(r.reason.code, "START_CANCELLED");
    }
    assert.equal(cancelledStreams, 5, "killSessionTasks must cancel streams that open after cancellation");
    assert.equal(tm.pendingStarts.size, 0);
    assert.equal(tm.running.size, 0);
    const sessionDir = path.join(env.tasksRoot, sid.replace(/[^a-zA-Z0-9_-]/g, ""));
    const leftoverLogs = fs.existsSync(sessionDir)
      ? fs.readdirSync(sessionDir).filter((f) => f.endsWith(".log"))
      : [];
    assert.deepEqual(leftoverLogs, []);

    // Global quota counts pending reservations across sessions too.
    const pendingGlobal = [];
    const tmGlobal = new BackgroundTaskManager({
      repo: env.repo,
      tasksRoot: env.tasksRoot,
      sfClient: {
        openExecStream(_nodeId, opts) {
          return new Promise((resolve) => pendingGlobal.push({ opts, resolve }));
        },
      },
      allowLocalExecution: false,
    });
    const makeSession = (title) =>
      env.repo.createSession({
        kind: "conversation",
        projectId: null,
        workDir: env.workDir,
        isScratch: false,
        title,
        adapterId: "codex",
        model: "qwen4-max-preview",
        permissionMode: "acceptEdits",
      });
    const globalSessions = [env.session, makeSession("G1"), makeSession("G2"), makeSession("G3")];
    const globalStarts = [];
    for (const s of globalSessions) {
      for (let i = 0; i < 5; i++) {
        globalStarts.push(
          tmGlobal.startCommand({
            sessionId: s.id,
            nodeId: "node-1",
            command: "serve",
            cwd: "",
            summary: `Global ${i}`,
            waitMsBeforeAsync: 500,
          }),
        );
      }
    }
    await waitUntil(() => pendingGlobal.length === 20, 2000);
    const overflowSession = makeSession("G-overflow");
    await assert.rejects(
      () =>
        tmGlobal.startCommand({
          sessionId: overflowSession.id,
          nodeId: "node-1",
          command: "serve",
          cwd: "",
          summary: "Global overflow",
          waitMsBeforeAsync: 500,
        }),
      (err) => err && err.code === "GLOBAL_TASK_QUOTA_EXCEEDED",
    );
    await tmGlobal.shutdownAll(50);
    for (const { resolve } of pendingGlobal) {
      resolve({ closed: false, writeStdin() {}, closeStdin() {}, cancel() {} });
    }
    const globalSettled = await Promise.allSettled(globalStarts);
    assert.ok(globalSettled.every((r) => r.status === "rejected"));
  } finally {
    await tm.shutdownAll(500);
    env.cleanup();
  }
});

test("BackgroundTaskManager: insertBackgroundTask failure cleans up log file and kills child process", async () => {
  const env = createTestEnv();
  const pidFile = path.join(env.workDir, "child.pid");
  const fakeRepo = Object.create(env.repo);
  fakeRepo.insertBackgroundTask = () => {
    const deadline = Date.now() + 400;
    while (Date.now() < deadline) {
      // Let the spawned shell start and write its pid before failing the insert.
    }
    throw new Error("simulated db failure");
  };
  const tm = new BackgroundTaskManager({
    repo: fakeRepo,
    tasksRoot: env.tasksRoot,
    allowLocalExecution: true,
  });
  try {
    await assert.rejects(
      () =>
        tm.startCommand({
          sessionId: env.session.id,
          command: `echo $$ > ${JSON.stringify(pidFile)}; sleep 30`,
          cwd: env.workDir,
          summary: "DB insert failure",
          waitMsBeforeAsync: 500,
        }),
      /simulated db failure/,
    );
    assert.ok(fs.existsSync(pidFile), "child should have started before insert failed");
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
    await waitUntil(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 3000, 50);
    assert.equal(tm.listTasks(env.session.id).length, 0);
    const sessionDir = path.join(env.tasksRoot, env.session.id.replace(/[^a-zA-Z0-9_-]/g, ""));
    const leftoverLogs = fs.existsSync(sessionDir)
      ? fs.readdirSync(sessionDir).filter((f) => f.endsWith(".log"))
      : [];
    assert.deepEqual(leftoverLogs, [], "failed insert must remove the log file");
  } finally {
    await tm.shutdownAll(500);
    env.cleanup();
  }
});

test("BackgroundTaskManager: wakeOnPattern matches a complete line before >16KB chunk truncation", async () => {
  const env = createTestEnv();
  const scriptPath = path.join(env.workDir, "big_chunk.js");
  fs.writeFileSync(
    scriptPath,
    'setTimeout(() => { process.stdout.write("MATCH_AT_HEAD\\n" + "x".repeat(200000) + "\\n"); }, 700); setTimeout(() => {}, 4000);\n',
  );
  const patternEvents = [];
  const tm = new BackgroundTaskManager({
    repo: env.repo,
    tasksRoot: env.tasksRoot,
    allowLocalExecution: true,
    callbacks: {
      onPatternMatched: (t, snippet) => patternEvents.push({ t, snippet }),
    },
  });
  try {
    const res = await tm.startCommand({
      sessionId: env.session.id,
      command: `node ${JSON.stringify(scriptPath)}`,
      cwd: env.workDir,
      summary: "Big chunk pattern",
      waitMsBeforeAsync: 500,
      wakeOnPattern: "MATCH_AT_HEAD",
    });
    assert.equal(res.backgrounded, true);
    await waitUntil(() => patternEvents.length === 1, 4000);
    assert.equal(patternEvents[0].t.id, res.task.id);
    assert.match(patternEvents[0].snippet, /MATCH_AT_HEAD/);
    await tm.killTask(res.task.id, env.session.id);
  } finally {
    await tm.shutdownAll(500);
    env.cleanup();
  }
});

test("BackgroundTaskManager: onTaskTerminal fires once per exit and cancels cancelOn timers even without wakeOnExit", async () => {
  const env = createTestEnv();
  const terminals = [];
  const finishes = [];
  const sm = new ScheduleManager({ repo: env.repo });
  const tm = new BackgroundTaskManager({
    repo: env.repo,
    tasksRoot: env.tasksRoot,
    allowLocalExecution: true,
    callbacks: {
      onTaskTerminal: (task) => {
        terminals.push(task);
        sm.cancelMatchingTimers(task.sessionId, task.id);
      },
      onTaskFinished: (task) => finishes.push(task),
    },
  });
  try {
    const noWake = await tm.startCommand({
      sessionId: env.session.id,
      command: "sleep 1.0",
      cwd: env.workDir,
      summary: "No-wake background task",
      waitMsBeforeAsync: 500,
      wakeOnExit: false,
    });
    assert.equal(noWake.backgrounded, true);
    const timer = sm.createSchedule({
      sessionId: env.session.id,
      durationSeconds: 30,
      prompt: "cancel on terminal",
      cancelOn: noWake.task.id,
    });
    await waitUntil(() => terminals.some((t) => t.id === noWake.task.id), 4000);
    assert.equal(env.repo.getScheduledJob(timer.id).status, "cancelled");
    assert.equal(finishes.length, 0);

    const killed = await tm.startCommand({
      sessionId: env.session.id,
      command: "sleep 30",
      cwd: env.workDir,
      summary: "Killed task",
      waitMsBeforeAsync: 500,
    });
    await tm.killTask(killed.task.id, env.session.id);
    await waitUntil(
      () => terminals.some((t) => t.id === killed.task.id && t.status === "killed"),
      3000,
    );

    const daemonClean = await tm.startCommand({
      sessionId: env.session.id,
      command: "sleep 0.7",
      cwd: env.workDir,
      summary: "Daemon clean exit",
      isDaemon: true,
      waitMsBeforeAsync: 500,
    });
    await waitUntil(
      () => terminals.some((t) => t.id === daemonClean.task.id && t.status === "completed"),
      4000,
    );
    for (const id of [noWake.task.id, killed.task.id, daemonClean.task.id]) {
      assert.equal(terminals.filter((t) => t.id === id).length, 1, `terminal event once for ${id}`);
    }
  } finally {
    await tm.shutdownAll(500);
    sm.shutdownAll();
    env.cleanup();
  }
});

test("WakeupDispatcher: failed delivery rolls back batch/budget and deliveryPaused blocks flushes until reset", async () => {
  const env = createTestEnv();
  const sm = new ScheduleManager({ repo: env.repo });
  let failNext = false;
  let runCalls = 0;
  const prompts = [];
  const wd = new WakeupDispatcher({
    repo: env.repo,
    scheduleManager: sm,
    coalesceMs: 20,
    maxAutoWakeups: 10,
    host: {
      isSessionBusy: () => false,
      isQueuePaused: () => false,
      clearQueuePaused: () => {},
      hasQueuedMessages: () => false,
      getRuntimeDefaultsSafe: () => ({ apiKey: "sk-sp-test-key" }),
      runWakeupTurn: async (p) => {
        runCalls += 1;
        prompts.push(p.prompt);
        if (failNext) {
          failNext = false;
          throw new Error("delivery failed");
        }
        wd.onTurnFinished(p.sessionId);
      },
      broadcast: () => {},
    },
  });
  const mkTask = (id) => ({
    id,
    sessionId: env.session.id,
    kind: "command",
    summary: `Task ${id}`,
    command: "echo ok",
    cwd: env.workDir,
    tty: false,
    status: "completed",
    exitCode: 0,
    wakeOnExit: true,
    patternMatched: false,
    logBytes: 2,
    startedAt: Date.now() - 100,
    finishedAt: Date.now(),
  });
  try {
    const sid = env.session.id;

    wd.enqueueTaskFinished(mkTask("task_ok_0"), "ok");
    await waitUntil(() => runCalls === 1, 3000);
    assert.equal(wd.consecutiveCounts.get(sid), 1);

    failNext = true;
    wd.enqueueTaskFinished(mkTask("task_fail_1"), "first");
    await waitUntil(
      () => wd.getPausedState(sid)?.reason === "Auto-wakeup paused: delivery failed.",
      3000,
    );
    assert.equal(runCalls, 2);
    assert.equal(wd.getPausedState(sid)?.pendingCount, 1);
    assert.equal(wd.consecutiveCounts.get(sid), 1, "failed wakeup must roll back budget consumption");
    assert.ok(
      wd.pendingBySession.get(sid)?.some((it) => it.kind === "task_finished" && it.task.id === "task_fail_1"),
    );

    wd.enqueueTaskFinished(mkTask("task_fail_2"), "second");
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(runCalls, 2, "deliveryPaused must block automatic flush");

    wd.resumeSession(sid);
    await waitUntil(() => runCalls === 3, 3000);
    assert.equal(wd.getPausedState(sid), null);
    assert.match(prompts[2], /task_fail_1/);
    assert.match(prompts[2], /task_fail_2/);
    assert.ok(prompts[2].indexOf("task_fail_1") < prompts[2].indexOf("task_fail_2"));

    // notifyUserTurn resets deliveryPaused as well
    failNext = true;
    wd.enqueueTaskFinished(mkTask("task_fail_3"), "third");
    await waitUntil(
      () => wd.getPausedState(sid)?.reason === "Auto-wakeup paused: delivery failed.",
      3000,
    );
    const merged = wd.notifyUserTurn(sid);
    assert.ok(merged);
    assert.match(merged, /task_fail_3/);
    assert.equal(wd.getPausedState(sid), null);
    assert.equal(wd.deliveryPausedSessions.has(sid), false);
    wd.enqueueTaskFinished(mkTask("task_after_user"), "after");
    await waitUntil(() => runCalls === 5, 3000);

    // clearSession resets deliveryPaused as well
    failNext = true;
    wd.enqueueTaskFinished(mkTask("task_fail_4"), "fourth");
    await waitUntil(
      () => wd.getPausedState(sid)?.reason === "Auto-wakeup paused: delivery failed.",
      3000,
    );
    wd.clearSession(sid);
    assert.equal(wd.deliveryPausedSessions.has(sid), false);
    wd.enqueueTaskFinished(mkTask("task_after_clear"), "after-clear");
    await waitUntil(() => runCalls === 7, 3000);
  } finally {
    wd.disposeAll();
    sm.shutdownAll();
    env.cleanup();
  }
});

test("WakeupDispatcher: per-session in-flight guard prevents overlap and re-schedules items arriving mid-flush", async () => {
  const env = createTestEnv();
  const sm = new ScheduleManager({ repo: env.repo });
  let runCalls = 0;
  const prompts = [];
  let releaseFirst;
  const hold = new Promise((resolve) => (releaseFirst = resolve));
  const wd = new WakeupDispatcher({
    repo: env.repo,
    scheduleManager: sm,
    coalesceMs: 20,
    host: {
      isSessionBusy: () => false,
      isQueuePaused: () => false,
      clearQueuePaused: () => {},
      hasQueuedMessages: () => false,
      getRuntimeDefaultsSafe: () => ({ apiKey: "sk-sp-test-key" }),
      runWakeupTurn: async (p) => {
        runCalls += 1;
        prompts.push(p.prompt);
        if (runCalls === 1) {
          await hold;
        }
        wd.onTurnFinished(p.sessionId);
      },
      broadcast: () => {},
    },
  });
  const mkTask = (id) => ({
    id,
    sessionId: env.session.id,
    kind: "command",
    summary: id,
    command: "echo ok",
    cwd: env.workDir,
    tty: false,
    status: "completed",
    exitCode: 0,
    wakeOnExit: true,
    patternMatched: false,
    logBytes: 2,
    startedAt: Date.now() - 100,
    finishedAt: Date.now(),
  });
  try {
    const sid = env.session.id;
    wd.enqueueTaskFinished(mkTask("task_first"), "1");
    await waitUntil(() => runCalls === 1, 3000);
    assert.equal(await wd.flushSession(sid), false, "concurrent flush for same session must be skipped");

    wd.enqueueTaskFinished(mkTask("task_second"), "2");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(runCalls, 1, "scheduled flush firing mid-flight must be ignored");

    releaseFirst();
    await waitUntil(() => runCalls === 2, 3000);
    assert.match(prompts[1], /task_second/);
    assert.doesNotMatch(prompts[1], /task_first/);
  } finally {
    wd.disposeAll();
    sm.shutdownAll();
    env.cleanup();
  }
});

test("WakeupDispatcher: maxCoalesceMs bounds debounce under continuous events", async () => {
  const env = createTestEnv();
  const sm = new ScheduleManager({ repo: env.repo });
  let firstRunAt = null;
  let runCalls = 0;
  const wd = new WakeupDispatcher({
    repo: env.repo,
    scheduleManager: sm,
    coalesceMs: 200,
    maxCoalesceMs: 500,
    host: {
      isSessionBusy: () => false,
      isQueuePaused: () => false,
      clearQueuePaused: () => {},
      hasQueuedMessages: () => false,
      getRuntimeDefaultsSafe: () => ({ apiKey: "sk-sp-test-key" }),
      runWakeupTurn: async (p) => {
        runCalls += 1;
        if (firstRunAt === null) firstRunAt = Date.now();
        wd.onTurnFinished(p.sessionId);
      },
      broadcast: () => {},
    },
  });
  const mkTask = (id) => ({
    id,
    sessionId: env.session.id,
    kind: "command",
    summary: id,
    command: "echo ok",
    cwd: env.workDir,
    tty: false,
    status: "completed",
    exitCode: 0,
    wakeOnExit: true,
    patternMatched: false,
    logBytes: 2,
    startedAt: Date.now() - 100,
    finishedAt: Date.now(),
  });
  try {
    const start = Date.now();
    for (let i = 0; i < 8; i++) {
      wd.enqueueTaskFinished(mkTask(`task_stream_${i}`), "x");
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    assert.ok(firstRunAt !== null, "a flush must have occurred during the event stream");
    const elapsed = firstRunAt - start;
    assert.ok(elapsed < 900, `first flush must happen by maxCoalesceMs (~500ms), got ${elapsed}ms`);
    await waitUntil(() => runCalls >= 2, 3000);
  } finally {
    wd.disposeAll();
    sm.shutdownAll();
    env.cleanup();
  }
});

test("WakeupDispatcher: prunePendingForJob and notifyTaskTerminal clean cancelled jobs and cancelOn timers", () => {
  const env = createTestEnv();
  let wd;
  const sm = new ScheduleManager({
    repo: env.repo,
    callbacks: {
      onJobCancelled: (job) => wd.prunePendingForJob(job.sessionId, job.id),
    },
  });
  wd = new WakeupDispatcher({
    repo: env.repo,
    scheduleManager: sm,
    coalesceMs: 10_000,
    host: {
      isSessionBusy: () => true,
      isQueuePaused: () => false,
      clearQueuePaused: () => {},
      hasQueuedMessages: () => false,
      getRuntimeDefaultsSafe: () => ({ apiKey: "sk-sp-test-key" }),
      runWakeupTurn: async () => {},
      broadcast: () => {},
    },
  });
  try {
    const sid = env.session.id;
    const t1 = sm.createSchedule({ sessionId: sid, durationSeconds: 30, prompt: "t1" });
    const t2 = sm.createSchedule({ sessionId: sid, durationSeconds: 30, prompt: "t2" });
    wd.enqueueScheduleFired(t1);
    wd.enqueueScheduleFired(t2);
    assert.equal(wd.prunePendingForJob(sid, t1.id), 1);
    const remaining = wd.notifyUserTurn(sid);
    assert.ok(remaining);
    assert.match(remaining, new RegExp(t2.id));
    assert.doesNotMatch(remaining, new RegExp(t1.id));

    const t3 = sm.createSchedule({ sessionId: sid, durationSeconds: 30, prompt: "t3" });
    wd.enqueueScheduleFired(t3);
    sm.cancelJob(t3.id, sid);
    assert.equal(wd.notifyUserTurn(sid), null, "onJobCancelled must prune pending schedule wakeups");

    const t4 = sm.createSchedule({
      sessionId: sid,
      durationSeconds: 30,
      prompt: "t4",
      cancelOn: "task_term",
    });
    const t5 = sm.createSchedule({
      sessionId: sid,
      durationSeconds: 30,
      prompt: "t5",
      cancelOn: "task_other",
    });
    wd.notifyTaskTerminal({
      id: "task_term",
      sessionId: sid,
      kind: "command",
      summary: "terminal",
      command: "echo",
      cwd: env.workDir,
      tty: false,
      status: "killed",
      wakeOnExit: false,
      patternMatched: false,
      logBytes: 0,
      startedAt: Date.now() - 100,
      finishedAt: Date.now(),
    });
    assert.equal(env.repo.getScheduledJob(t4.id).status, "cancelled");
    assert.equal(env.repo.getScheduledJob(t5.id).status, "active");
  } finally {
    wd.disposeAll();
    sm.shutdownAll();
    env.cleanup();
  }
});

test("WakeupDispatcher.setPaused logs deduped wakeup.paused warning via bus", async () => {
  const env = createTestEnv();
  const broadcasts = [];
  const warnLogs = [];
  const wakeupTurns = [];
  const sm = new ScheduleManager({ repo: env.repo });
  const mockBus = {
    info: () => {},
    warn: (subsystem, event, summary, meta) => {
      warnLogs.push({ subsystem, event, summary, meta });
    },
    error: () => {},
  };
  const wd = new WakeupDispatcher({
    repo: env.repo,
    scheduleManager: sm,
    bus: mockBus,
    coalesceMs: 10,
    maxAutoWakeups: 1,
    host: {
      isSessionBusy: () => false,
      isQueuePaused: () => false,
      clearQueuePaused: () => {},
      hasQueuedMessages: () => false,
      getRuntimeDefaultsSafe: () => ({ apiKey: "sk-sp-test-key" }),
      runWakeupTurn: async (p) => {
        wakeupTurns.push(p);
      },
      broadcast: (ev) => broadcasts.push(ev),
    },
  });

  const sid = env.session.id;
  const mkTask = (id) => ({
    id,
    sessionId: sid,
    kind: "command",
    summary: `Task ${id}`,
    command: "echo ok",
    cwd: env.workDir,
    tty: false,
    status: "completed",
    exitCode: 0,
    wakeOnExit: true,
    patternMatched: false,
    logBytes: 2,
    startedAt: Date.now() - 100,
    finishedAt: Date.now(),
  });

  try {
    wd.enqueueTaskFinished(mkTask("task_wp_1"), "ok-1");
    await waitUntil(() => wakeupTurns.length === 1, 3000);
    assert.equal(warnLogs.length, 0);

    wd.enqueueTaskFinished(mkTask("task_wp_2"), "ok-2");
    await waitUntil(
      () => broadcasts.some((b) => b.type === "wakeup_paused" && b.pendingCount === 1),
      3000,
    );
    assert.equal(wakeupTurns.length, 1);
    assert.equal(warnLogs.length, 1);
    assert.equal(warnLogs[0].subsystem, "agent");
    assert.equal(warnLogs[0].event, "wakeup.paused");
    assert.equal(warnLogs[0].meta?.sessionId, sid);
    assert.equal(warnLogs[0].meta?.data?.pendingCount, 1);
    assert.equal(warnLogs[0].meta?.data?.consecutive, 1);
    assert.equal(warnLogs[0].meta?.data?.maxAutoWakeups, 1);
    assert.match(warnLogs[0].summary, /Auto-wakeup paused.*pending=1/);

    // Flushing again with identical paused state must not emit a duplicate warning log.
    const flushedAgain = await wd.flushSession(sid);
    assert.equal(flushedAgain, false);
    assert.equal(warnLogs.length, 1);

    // Increasing pendingCount updates paused state and emits a fresh warning log.
    wd.enqueueTaskFinished(mkTask("task_wp_3"), "ok-3");
    await waitUntil(() => wd.getPausedState(sid)?.pendingCount === 2, 3000);
    assert.equal(warnLogs.length, 2);
    assert.equal(warnLogs[1].event, "wakeup.paused");
    assert.equal(warnLogs[1].meta?.data?.pendingCount, 2);
  } finally {
    wd.disposeAll();
    sm.shutdownAll();
    env.cleanup();
  }
});

test("WakeupDispatcher: flags stale same-turn exitCode=0 cleanup wakeups on subagents and preserves fresh/non-zero ones", async () => {
  const env = createTestEnv();
  const sm = new ScheduleManager({ repo: env.repo });
  const sub = env.repo.createSession({
    kind: "conversation",
    projectId: null,
    workDir: env.workDir,
    isScratch: false,
    title: "Worker Sub",
    adapterId: "codex-openai",
    model: "gpt-6.3-astra",
    permissionMode: "acceptEdits",
    sessionType: "sub",
    parentSessionId: env.session.id,
    subagentRole: "Worker",
  });
  const t0 = Date.now() - 5000;
  const turn = env.repo.createTurn({
    id: "sub-turn-stale-1",
    sessionId: sub.id,
    prompt: "verify ui",
    adapterId: "codex-openai",
    model: "gpt-6.3-astra",
    permissionMode: "acceptEdits",
    trigger: "subagent",
    status: "running",
    startedAt: t0,
  });
  const finishedTurnAt = t0 + 2000;
  env.repo.finishTurn(turn.id, { thinking: "", text: "done", tools: [], blocks: [], permissions: [], status: "completed", finishedAt: finishedTurnAt, durationMs: 2000 });

  const calls = [];
  const wd = new WakeupDispatcher({
    repo: env.repo,
    scheduleManager: sm,
    coalesceMs: 10,
    host: {
      isSessionBusy: () => false,
      isQueuePaused: () => false,
      clearQueuePaused: () => {},
      hasQueuedMessages: () => false,
      getRuntimeDefaultsSafe: () => ({ apiKey: "" }),
      runWakeupTurn: async (p) => { calls.push(p); },
      broadcast: () => {},
    },
  });

  try {
    // Same-turn task completed before turn ended with exitCode=0 -> stale cleanup
    wd.enqueueTaskFinished({
      id: "task_stale_1",
      sessionId: sub.id,
      originTurnId: turn.id,
      kind: "command",
      summary: "preview",
      command: "node mock.cjs",
      cwd: env.workDir,
      tty: false,
      status: "completed",
      exitCode: 0,
      wakeOnExit: true,
      patternMatched: false,
      logBytes: 0,
      startedAt: t0 + 100,
      finishedAt: finishedTurnAt - 50,
    }, "");
    await waitUntil(() => calls.length === 1, 3000);
    assert.equal(calls[0].isStaleCleanupWakeup, true);

    // Task finished AFTER turn ended -> NOT stale
    wd.enqueueTaskFinished({
      id: "task_fresh_2",
      sessionId: sub.id,
      originTurnId: turn.id,
      kind: "command",
      summary: "build",
      command: "pnpm build",
      cwd: env.workDir,
      tty: false,
      status: "completed",
      exitCode: 0,
      wakeOnExit: true,
      patternMatched: false,
      logBytes: 10,
      startedAt: t0 + 100,
      finishedAt: finishedTurnAt + 500,
    }, "ok");
    await waitUntil(() => calls.length === 2, 3000);
    assert.ok(!calls[1].isStaleCleanupWakeup);

    // Non-zero exitCode -> NOT stale
    wd.enqueueTaskFinished({
      id: "task_fail_3",
      sessionId: sub.id,
      originTurnId: turn.id,
      kind: "command",
      summary: "preview crash",
      command: "node mock.cjs",
      cwd: env.workDir,
      tty: false,
      status: "failed",
      exitCode: 1,
      wakeOnExit: true,
      patternMatched: false,
      logBytes: 10,
      startedAt: t0 + 100,
      finishedAt: finishedTurnAt - 50,
    }, "boom");
    await waitUntil(() => calls.length === 3, 3000);
    assert.ok(!calls[2].isStaleCleanupWakeup);
  } finally {
    wd.disposeAll();
    sm.shutdownAll();
    env.cleanup();
  }
});
