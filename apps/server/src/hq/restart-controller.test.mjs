import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ProviderConcurrencyPool } from "@studio/adapters";
import { AgentSessionManager } from "../../dist/agent/sessions.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { GracefulRestartController } from "../../dist/hq/restart-controller.js";

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function waitUntil(fn, timeoutMs = 4000, intervalMs = 15) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        if (fn()) return resolve();
      } catch (err) {
        return reject(err);
      }
      if (Date.now() - start >= timeoutMs) {
        return reject(new Error("waitUntil timeout"));
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

test("GracefulRestartController waits for activeTurns=0, resets settle on new turn, merges idempotent schedule, handles timeout & fail-open error", async () => {
  // 1. Waits 2 -> 1 -> 0, resets settle if turn restarts during settle window
  let active = 2;
  const drainFlags = [];
  const executed = [];
  const ctrl = new GracefulRestartController({
    getActiveTurnCount: () => active,
    setDrainingForRestart: (d) => drainFlags.push(d),
    executeRestart: async (req) => {
      executed.push(req);
    },
    settleDelayMs: 60,
    defaultMaxWaitMs: 5_000,
  });

  try {
    const s1 = ctrl.scheduleRestart({
      pendingRestartId: "pr-1",
      sha: "1111111",
      scope: "server_restart",
      reason: "first",
    });
    assert.equal(s1.state, "draining");
    assert.equal(s1.activeTurnsCount, 2);
    assert.deepEqual(drainFlags, [true]);

    // Idempotent second call updates non-empty metadata without resetting drain flag
    const s2 = ctrl.scheduleRestart({
      pendingRestartId: "pr-2",
      sha: "2222222",
      reason: "second",
    });
    assert.equal(s2.state, "draining");
    assert.equal(s2.pendingRestartId, "pr-2");
    assert.equal(s2.sha, "2222222");
    assert.deepEqual(drainFlags, [true]);

    active = 1;
    ctrl.onActiveTurnsChanged(1);
    await delay(90);
    assert.equal(executed.length, 0);

    // Hit 0, then briefly bounce back to 1 before settle expires
    active = 0;
    ctrl.onActiveTurnsChanged(0);
    await delay(25);
    active = 1;
    ctrl.onActiveTurnsChanged(1);
    await delay(70);
    assert.equal(executed.length, 0);

    // Hit 0 cleanly -> executes after settleDelayMs
    active = 0;
    ctrl.onActiveTurnsChanged(0);
    await waitUntil(() => executed.length === 1, 1000);
    assert.equal(executed[0].pendingRestartId, "pr-2");
    assert.equal(executed[0].sha, "2222222");
    assert.equal(ctrl.getStatus().state, "restarting");

    // Idempotent while already restarting
    assert.equal(ctrl.scheduleRestart({ sha: "3333333" }).state, "restarting");
  } finally {
    ctrl.dispose();
  }

  // 2. maxWaitMs timeout cancels drain without executing restart while turns are still active
  let timeoutActive = 1;
  const timeoutDrainFlags = [];
  let timeoutExecuted = 0;
  const ctrlTimeout = new GracefulRestartController({
    getActiveTurnCount: () => timeoutActive,
    setDrainingForRestart: (d) => timeoutDrainFlags.push(d),
    executeRestart: async () => {
      timeoutExecuted += 1;
    },
    settleDelayMs: 20,
    defaultMaxWaitMs: 60,
  });
  try {
    ctrlTimeout.scheduleRestart({ sha: "aaaaaaa", maxWaitMs: 60 });
    await waitUntil(() => ctrlTimeout.getStatus().state === "idle", 1000);
    assert.equal(timeoutExecuted, 0);
    assert.deepEqual(timeoutDrainFlags, [true, false]);
  } finally {
    ctrlTimeout.dispose();
  }

  // 3. executeRestart failure fails-open to idle and clears draining flag
  const failDrainFlags = [];
  const ctrlFail = new GracefulRestartController({
    getActiveTurnCount: () => 0,
    setDrainingForRestart: (d) => failDrainFlags.push(d),
    executeRestart: async () => {
      throw new Error("systemctl boom");
    },
    settleDelayMs: 15,
    defaultMaxWaitMs: 5_000,
  });
  try {
    ctrlFail.scheduleRestart({ sha: "bbbbbbb" });
    await waitUntil(
      () => ctrlFail.getStatus().state === "idle" && failDrainFlags.length === 2,
      1000,
    );
    assert.deepEqual(failDrainFlags, [true, false]);
    assert.equal(ctrlFail.isDrainingOrRestarting(), false);
  } finally {
    ctrlFail.dispose();
  }
});

test("AgentSessionManager + GracefulRestartController hold queued messages, reject new turns with SERVER_RESTARTING, and execute restart cleanly after active turn finishes", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-graceful-restart-"));
  const db = openStudioDatabase(path.join(root, "studio.db"));
  const repo = new StudioRepository(db);
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });

  const session = repo.createSession({
    kind: "conversation",
    projectId: null,
    workDir,
    isScratch: false,
    nodeId: "node-1",
    title: "Restart Drain Test",
    adapterId: "codex",
    model: "gpt-5",
    permissionMode: "acceptEdits",
  });

  let releaseTurn1;
  let turn1Started;
  const turn1StartedProm = new Promise((resolve) => {
    turn1Started = resolve;
  });
  let startedCount = 0;
  const events = [];
  const restartCalls = [];

  const adapter = {
    id: "codex",
    displayName: "Fake Codex",
    supportsResume: true,
    isAvailable: async () => ({ id: "codex", displayName: "Fake Codex", available: true, supportsResume: true }),
    runTurn: async (opts, emit) => {
      startedCount += 1;
      emit({ type: "turn_status", sessionId: opts.sessionId, turnId: opts.turnId, status: "running" });
      if (startedCount === 1) {
        turn1Started();
        await new Promise((resolve) => {
          releaseTurn1 = resolve;
        });
        emit({ type: "text_delta", sessionId: opts.sessionId, turnId: opts.turnId, delta: "Done cleanly" });
      }
      return { aborted: false };
    },
  };

  const concurrency = new ProviderConcurrencyPool({ codex: 2 });
  const registry = {
    concurrency,
    semaphore: concurrency.semaphoreFor("codex"),
    get: (id) => (id === "codex" ? adapter : undefined),
    listIds: () => ["codex"],
  };

  const sessionManager = new AgentSessionManager(registry, repo, undefined, undefined, () => ({
    apiKey: "test-key",
  }));
  sessionManager.subscribe((ev) => events.push(ev));

  const restartController = new GracefulRestartController({
    getActiveTurnCount: () => sessionManager.getTotalActiveTurnCount(),
    setDrainingForRestart: (draining) => sessionManager.setDrainingForRestart(draining),
    executeRestart: async (req) => {
      restartCalls.push(req);
    },
    settleDelayMs: 40,
    defaultMaxWaitMs: 5_000,
  });
  sessionManager.setOnActiveTurnCountChange((count) => restartController.onActiveTurnsChanged(count));

  try {
    // Start active turn #1
    const started = await sessionManager.startTurnHttp({
      sessionId: session.id,
      prompt: "first turn",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
      apiKey: "test-key",
    });
    assert.equal(started.ok, true);
    await turn1StartedProm;

    // Enter graceful drain while turn #1 is active
    const drainStatus = restartController.scheduleRestart({
      pendingRestartId: "pr-live-1",
      sha: "518a7f7",
      scope: "server_restart",
      requestedBySessionId: session.id,
      reason: "test drain",
    });
    assert.equal(drainStatus.state, "draining");
    assert.equal(sessionManager.isDrainingForRestart(), true);

    // New turn during drain rejects with SERVER_RESTARTING (503)
    await assert.rejects(
      () =>
        sessionManager.startTurnHttp({
          sessionId: session.id,
          prompt: "blocked during drain",
          adapterId: "codex",
          model: "gpt-5",
          permissionMode: "acceptEdits",
          apiKey: "test-key",
        }),
      (err) => err?.code === "SERVER_RESTARTING" && err?.status === 503,
    );

    // Enqueued message stays queued without launching
    sessionManager.enqueueMessage({
      sessionId: session.id,
      prompt: "queued while draining",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
    });
    assert.equal(repo.listQueuedMessages(session.id).length, 1);
    assert.equal(restartCalls.length, 0);

    // Finish turn #1 -> turn_done emitted -> activeTurns hits 0 -> restart executes cleanly
    releaseTurn1();
    await waitUntil(() => restartCalls.length === 1, 2000);

    assert.equal(startedCount, 1);
    assert.equal(repo.listQueuedMessages(session.id).length, 1);
    assert.ok(events.some((e) => e.type === "turn_done" && e.sessionId === session.id && e.status === "completed"));
    assert.equal(restartCalls[0].pendingRestartId, "pr-live-1");
    assert.equal(restartCalls[0].sha, "518a7f7");
  } finally {
    restartController.dispose();
    await sessionManager.abortAllAndShutdown(1000);
    closeStudioDatabase(db);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
