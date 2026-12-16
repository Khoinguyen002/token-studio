import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { ProviderConcurrencyPool } from "@studio/adapters";
import { AgentSessionManager } from "../../dist/agent/sessions.js";
import { TurnToolGate } from "../../dist/agent/turn-tool-gate.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { BackgroundTaskManager } from "../../dist/tasks/task-manager.js";
import { ScheduleManager } from "../../dist/tasks/schedule-manager.js";
import { TaskMcpServer } from "../../dist/tasks/mcp-server.js";
import { WakeupDispatcher } from "../../dist/tasks/wakeup-dispatcher.js";

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function waitUntil(fn, timeoutMs = 8000, intervalMs = 20) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        const v = fn();
        if (v) {
          resolve(v);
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

test("TurnToolGate blocks new MCP tools while draining, waits for in-flight adapter + MCP tools, supports cancel, and honors timeout fallback", async () => {
  // 1) Immediate idle drain -> settles after short grace delay
  const gate1 = new TurnToolGate();
  let drained1 = 0;
  const r1 = gate1.requestGracefulDrain({
    settleMs: 30,
    timeoutMs: 2000,
    onReadyToAbort: () => {
      drained1 += 1;
    },
    onForceTimeout: () => {
      drained1 += 1;
    },
  });
  assert.equal(r1.draining, false);
  assert.deepEqual(r1.waitingTools, []);
  assert.equal(drained1, 1);
  const denied = gate1.beginMcpTool("node_write");
  assert.equal(denied.allowed, false);

  // 2) Cancel drain before completion re-allows tools
  const gate2 = new TurnToolGate();
  const h2 = gate2.beginMcpTool("node_edit");
  assert.equal(h2.allowed, true);
  let drained2 = 0;
  gate2.requestGracefulDrain({
    settleMs: 30,
    timeoutMs: 2000,
    onReadyToAbort: () => {
      drained2 += 1;
    },
    onForceTimeout: () => {
      drained2 += 1;
    },
  });
  assert.equal(gate2.beginMcpTool("node_read").allowed, false);
  gate2.cancelDrain();
  assert.equal(gate2.isDraining(), false);
  const afterCancel = gate2.beginMcpTool("node_read");
  assert.equal(afterCancel.allowed, true);
  h2.release();
  afterCancel.release();
  await delay(60);
  assert.equal(drained2, 0);

  // 3) Wait for BOTH in-flight MCP tool and open adapter tool_call before firing onDrainReady
  const gate3 = new TurnToolGate();
  const mcpHandle = gate3.beginMcpTool("studio_node:node_write");
  assert.equal(mcpHandle.allowed, true);
  gate3.onAdapterToolCall("tc-1", "Bash");
  let drained3 = 0;
  const r3 = gate3.requestGracefulDrain({
    settleMs: 25,
    timeoutMs: 3000,
    onReadyToAbort: () => {
      drained3 += 1;
    },
    onForceTimeout: () => {
      drained3 += 1;
    },
  });
  assert.deepEqual(r3.waitingTools.sort(), ["Bash", "studio_node:node_write"]);
  mcpHandle.release();
  await delay(45);
  assert.equal(drained3, 0, "must still wait while adapter tool is in flight");
  gate3.onAdapterToolResult("tc-1");
  await waitUntil(() => drained3 === 1);

  // 4) Hard timeout fallback triggers even if tool never finishes
  const gate4 = new TurnToolGate();
  gate4.beginMcpTool("hung_tool");
  let drained4 = 0;
  gate4.requestGracefulDrain({
    settleMs: 10,
    timeoutMs: 500,
    onReadyToAbort: () => {
      drained4 += 1;
    },
    onForceTimeout: () => {
      drained4 += 1;
    },
  });
  await waitUntil(() => drained4 === 1);
  gate4.dispose();
});

test("AgentSessionManager.sendQueuedNow drains in-flight tool gracefully before running queued turn, supports force cut and drain cancel", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sendnow-"));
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
    title: "Graceful SendNow Test",
    adapterId: "codex",
    model: "gpt-5",
    permissionMode: "acceptEdits",
  });

  let finishTool1;
  let releaseTurn5;
  let turn1ToolCompleted = false;
  let turn1AbortedInsidePostToolCheck = false;
  const events = [];
  let turnIdx = 0;
  let mcpAppRef;
  let taskMcpRef;

  const adapter = {
    id: "codex",
    displayName: "Fake Codex",
    supportsResume: true,
    isAvailable: async () => ({ id: "codex", displayName: "Fake Codex", available: true, supportsResume: true }),
    runTurn: async (opts, emit, signal) => {
      turnIdx += 1;
      const myIdx = turnIdx;
      emit({ type: "turn_status", sessionId: opts.sessionId, turnId: opts.turnId, status: "running" });

      if (myIdx === 1) {
        // Turn 1 starts a tool via TaskMcpServer or simulated adapter tool + HTTP MCP gate check
        emit({
          type: "tool_call",
          sessionId: opts.sessionId,
          turnId: opts.turnId,
          toolCallId: "t1-call",
          toolName: "studio_node:node_write",
          input: { path: "a.txt" },
        });
        // Call TaskMcpServer initialize -> verify tool call allowed, wait on external latch inside gate?
        // Simulate in-flight tool holding TurnToolGate via adapter tool_call while checking taskMcp gating after drain starts.
        await new Promise((resolve) => {
          finishTool1 = resolve;
        });
        turn1AbortedInsidePostToolCheck = signal.aborted;
        turn1ToolCompleted = true;
        emit({
          type: "tool_result",
          sessionId: opts.sessionId,
          turnId: opts.turnId,
          toolCallId: "t1-call",
          toolName: "studio_node:node_write",
          output: "wrote a.txt",
          isError: false,
        });

        // Probe taskMcpServer while draining: new tool call must be blocked!
        const res = await mcpAppRef.request("http://127.0.0.1:4100/internal/mcp", {
          method: "POST",
          headers: {
            host: "127.0.0.1:4100",
            "content-type": "application/json",
            authorization: `Bearer ${opts.taskMcp.bearerToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 99,
            method: "tools/call",
            params: { name: "conversation_search", arguments: { query: "test" } },
          }),
        });
        const rpc = await res.json();
        assert.equal(rpc.result?.isError, true);

        // Now wait until graceful drain aborts turn 1 (after settle ~150ms)
        await new Promise((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", resolve, { once: true });
        });
        return { aborted: true };
      }

      if (myIdx === 2) {
        emit({ type: "text_delta", sessionId: opts.sessionId, turnId: opts.turnId, delta: `Ran: ${opts.prompt}` });
        return { aborted: false };
      }

      if (myIdx === 3) {
        emit({
          type: "tool_call",
          sessionId: opts.sessionId,
          turnId: opts.turnId,
          toolCallId: "t3-call",
          toolName: "slow_tool",
          input: {},
        });
        await new Promise((resolve) => {
          if (signal.aborted) return resolve();
          signal.addEventListener("abort", resolve, { once: true });
        });
        return { aborted: true };
      }

      if (myIdx === 4) {
        emit({ type: "text_delta", sessionId: opts.sessionId, turnId: opts.turnId, delta: `Forced: ${opts.prompt}` });
        return { aborted: false };
      }

      // Turn 5: started, drained briefly, then queued msg removed -> turn 5 must finish normally
      emit({
        type: "tool_call",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        toolCallId: "t5-call",
        toolName: "cancel_drain_tool",
        input: {},
      });
      await new Promise((resolve) => {
        releaseTurn5 = resolve;
      });
      assert.equal(signal.aborted, false, "turn 5 must NOT abort after queued message removed");
      emit({
        type: "tool_result",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        toolCallId: "t5-call",
        toolName: "cancel_drain_tool",
        output: "done",
        isError: false,
      });
      emit({ type: "text_delta", sessionId: opts.sessionId, turnId: opts.turnId, delta: "Turn 5 clean finish" });
      return { aborted: false };
    },
  };

  const concurrency = new ProviderConcurrencyPool({ codex: 2, "codex-openai": 2, "agy-acp": 2 });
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

  const taskManager = new BackgroundTaskManager({
    repo,
    redactContext: { getExactSecrets: () => [] },
    callbacks: { onTaskUpdated: () => {}, onTaskFinished: () => {}, onPatternMatched: () => {} },
  });
  const scheduleManager = new ScheduleManager({
    repo,
    callbacks: { onScheduleUpdated: () => {}, onJobFired: () => {} },
  });
  const wakeupDispatcher = new WakeupDispatcher({
    repo,
    scheduleManager,
    host: {
      isSessionBusy: (id) => sessionManager.isSessionActive(id),
      isQueuePaused: (id) => sessionManager.isQueuePaused(id),
      clearQueuePaused: (id) => sessionManager.clearQueuePaused(id),
      hasQueuedMessages: (id) => sessionManager.hasQueuedMessages(id),
      getRuntimeDefaultsSafe: () => ({ apiKey: "test-key" }),
      runWakeupTurn: (p) => sessionManager.runTurn(p),
      broadcast: (ev) => sessionManager.broadcastEvent(ev),
    },
  });
  taskMcpRef = new TaskMcpServer({
    portProvider: () => 4100,
    taskManager,
    scheduleManager,
    repo,
  });
  mcpAppRef = new Hono();
  mcpAppRef.all("/internal/mcp", (c) => taskMcpRef.handleRequest(c));

  sessionManager.setTaskServices({
    taskManager,
    scheduleManager,
    wakeupDispatcher,
    mcpServer: taskMcpRef,
  });

  const keepAlive = setInterval(() => {}, 50);
  try {
    // Part A: Graceful drain waits for in-flight tool before aborting turn 1 & running queued1
    const turn1Promise = sessionManager.runTurn({
      sessionId: session.id,
      prompt: "Long turn 1",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
      apiKey: "test-key",
    });

    await waitUntil(() => typeof finishTool1 === "function");
    const q1 = sessionManager.enqueueMessage({
      sessionId: session.id,
      prompt: "Follow-up 1",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
    });

    const drainRes = await sessionManager.sendQueuedNow(session.id, q1.id);
    assert.equal(drainRes.ok, true);
    assert.equal(drainRes.state, "draining");
    assert.equal(drainRes.abortedActive, false);
    assert.ok(drainRes.waitingTools.includes("studio_node:node_write"));
    assert.ok(events.some((e) => e.type === "send_now_updated" && e.phase === "draining"));

    // Release tool -> Turn 1 completes tool without aborting mid-tool, then Turn 2 starts & completes
    finishTool1();
    finishTool1 = undefined;
    await turn1Promise;

    assert.equal(turn1ToolCompleted, true);
    assert.equal(turn1AbortedInsidePostToolCheck, false, "turn 1 was not aborted before tool finished");

    await waitUntil(() => {
      const detail = repo.getSessionWithTurns(session.id);
      return detail?.turns.some((t) => t.seq === 2 && t.status === "completed");
    });

    const afterQ1 = repo.getSessionWithTurns(session.id);
    assert.equal(afterQ1?.turns[0]?.status, "aborted");
    assert.equal(afterQ1?.turns[0]?.tools[0]?.output, "wrote a.txt");
    assert.equal(afterQ1?.turns[1]?.prompt, "Follow-up 1");
    assert.equal(afterQ1?.turns[1]?.text, "Ran: Follow-up 1");

    // Part B: force:true cuts immediately while draining
    const turn3Promise = sessionManager.runTurn({
      sessionId: session.id,
      prompt: "Slow turn 3",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
      apiKey: "test-key",
    });
    await waitUntil(() => events.some((e) => e.type === "tool_call" && e.toolCallId === "t3-call"));
    const q2 = sessionManager.enqueueMessage({
      sessionId: session.id,
      prompt: "Urgent force",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
    });
    const resDrain3 = await sessionManager.sendQueuedNow(session.id, q2.id);
    assert.equal(resDrain3.state, "draining");

    const resForce = await sessionManager.sendQueuedNow(session.id, q2.id, { force: true });
    assert.equal(resForce.state, "aborting");
    assert.equal(resForce.abortedActive, true);
    await turn3Promise;

    await waitUntil(() => {
      const detail = repo.getSessionWithTurns(session.id);
      return detail?.turns.some((t) => t.prompt === "Urgent force" && t.status === "completed");
    });

    // Part C: Removing queued message while draining cancels drain cleanly
    releaseTurn5 = undefined;
    const turn5Promise = sessionManager.runTurn({
      sessionId: session.id,
      prompt: "Turn 5",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
      apiKey: "test-key",
    });
    await waitUntil(() => typeof releaseTurn5 === "function");
    const q3 = sessionManager.enqueueMessage({
      sessionId: session.id,
      prompt: "Removed later",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
    });
    await sessionManager.sendQueuedNow(session.id, q3.id);
    const removed = sessionManager.removeQueuedMessage(session.id, q3.id);
    assert.equal(removed, true);
    releaseTurn5();
    releaseTurn5 = undefined;
    await turn5Promise;

    const finalDetail = repo.getSessionWithTurns(session.id);
    const turn5 = finalDetail?.turns.find((t) => t.prompt === "Turn 5");
    assert.equal(turn5?.status, "completed");
    assert.equal(turn5?.text, "Turn 5 clean finish");
  } finally {
    clearInterval(keepAlive);
    await sessionManager.abortAllAndShutdown();
    taskMcpRef.disposeAll();
    wakeupDispatcher.disposeAll();
    scheduleManager.shutdownAll();
    await taskManager.shutdownAll(500);
    closeStudioDatabase(db);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("TurnToolGate separates onReadyToAbort vs onForceTimeout and triggers onNextModelStepActivity", async () => {
  // 1) Normal drain completes in-flight tool -> calls onReadyToAbort, NOT onForceTimeout
  const gateNormal = new TurnToolGate();
  let readyCalls = 0;
  let forceTimeoutCalls = 0;
  gateNormal.onAdapterToolCall("tc-norm", "studio_node:node_write");
  gateNormal.requestGracefulDrain({
    timeoutMs: 800,
    settleMs: 30,
    onReadyToAbort: () => {
      readyCalls += 1;
    },
    onForceTimeout: () => {
      forceTimeoutCalls += 1;
    },
  });
  gateNormal.onAdapterToolResult("tc-norm");
  await waitUntil(() => readyCalls === 1);
  assert.equal(forceTimeoutCalls, 0);
  gateNormal.dispose();

  // 2) Hung tool past timeoutMs -> calls onForceTimeout, NOT onReadyToAbort
  const gateHung = new TurnToolGate();
  let hungReady = 0;
  let hungForce = 0;
  gateHung.onAdapterToolCall("tc-hung", "slow_hung_tool");
  gateHung.requestGracefulDrain({
    timeoutMs: 500,
    settleMs: 30,
    onReadyToAbort: () => {
      hungReady += 1;
    },
    onForceTimeout: () => {
      hungForce += 1;
    },
  });
  await waitUntil(() => hungForce === 1, 2500);
  assert.equal(hungReady, 0);
  gateHung.dispose();

  // 3) onNextModelStepActivity triggers immediate onReadyToAbort when no tool is in flight
  const gateStep = new TurnToolGate();
  let stepReady = 0;
  let stepForce = 0;
  gateStep.onAdapterToolCall("tc-s1", "node_read");
  gateStep.requestGracefulDrain({
    timeoutMs: 2000,
    settleMs: 5000,
    onReadyToAbort: () => {
      stepReady += 1;
    },
    onForceTimeout: () => {
      stepForce += 1;
    },
  });
  // While tool still running, model step activity does not abort prematurely
  gateStep.onNextModelStepActivity();
  assert.equal(stepReady, 0);
  gateStep.onAdapterToolResult("tc-s1");
  gateStep.onNextModelStepActivity();
  assert.equal(stepReady, 1);
  assert.equal(stepForce, 0);
  gateStep.dispose();
});

test("AgentSessionManager.abortTurn during drain cancels drain, pauses queue, and getSessionWithLiveState exposes pendingSendNow", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-sendnow-abort-"));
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
    title: "Abort During Drain Test",
    adapterId: "codex",
    model: "gpt-5",
    permissionMode: "acceptEdits",
  });

  let finishTool;
  let ranSecond = false;
  const events = [];
  let turnNum = 0;
  const adapter = {
    id: "codex",
    displayName: "Fake Codex",
    supportsResume: true,
    isAvailable: async () => ({ id: "codex", displayName: "Fake Codex", available: true, supportsResume: true }),
    runTurn: async (opts, emit, signal) => {
      turnNum += 1;
      if (turnNum === 2) {
        ranSecond = true;
        return { aborted: false };
      }
      emit({ type: "turn_status", sessionId: opts.sessionId, turnId: opts.turnId, status: "running" });
      emit({
        type: "tool_call",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        toolCallId: "tc-abort-1",
        toolName: "studio_node:node_write",
        input: { path: "b.txt" },
      });
      await new Promise((resolve) => {
        finishTool = resolve;
        signal.addEventListener("abort", resolve, { once: true });
      });
      return { aborted: signal.aborted };
    },
  };

  const concurrency = new ProviderConcurrencyPool({ codex: 2, "codex-openai": 2, "agy-acp": 2 });
  const registry = {
    concurrency,
    semaphore: concurrency.semaphoreFor("codex"),
    get: (id) => (id === "codex" ? adapter : undefined),
    listIds: () => ["codex"],
    listStatuses: async () => [await adapter.isAvailable()],
  };
  const sessionManager = new AgentSessionManager(registry, repo, undefined, undefined, () => ({
    apiKey: "test-key",
  }));
  sessionManager.subscribe((e) => events.push(e));

  const taskManager = new BackgroundTaskManager({
    repo,
    redactContext: { getExactSecrets: () => [] },
    callbacks: { onTaskUpdated: () => {}, onTaskFinished: () => {}, onPatternMatched: () => {} },
  });
  const scheduleManager = new ScheduleManager({
    repo,
    callbacks: { onScheduleUpdated: () => {}, onJobFired: () => {} },
  });
  const wakeupDispatcher = new WakeupDispatcher({
    repo,
    scheduleManager,
    host: {
      isSessionBusy: (id) => sessionManager.isSessionActive(id),
      isQueuePaused: (id) => sessionManager.isQueuePaused(id),
      clearQueuePaused: (id) => sessionManager.clearQueuePaused(id),
      hasQueuedMessages: (id) => sessionManager.hasQueuedMessages(id),
      getRuntimeDefaultsSafe: () => ({ apiKey: "test-key" }),
      runWakeupTurn: (p) => sessionManager.runTurn(p),
      broadcast: (ev) => sessionManager.broadcastEvent(ev),
    },
  });
  const taskMcpServer = new TaskMcpServer({
    portProvider: () => 4100,
    taskManager,
    scheduleManager,
    repo,
  });
  sessionManager.setTaskServices({ taskManager, scheduleManager, wakeupDispatcher, mcpServer: taskMcpServer });

  try {
    const turnPromise = sessionManager.runTurn({
      sessionId: session.id,
      prompt: "Active turn",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
      apiKey: "test-key",
    });
    await waitUntil(() => typeof finishTool === "function");

    const queued = sessionManager.enqueueMessage({
      sessionId: session.id,
      prompt: "Queued stay paused",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
    });
    const drainRes = await sessionManager.sendQueuedNow(session.id, queued.id);
    assert.equal(drainRes.state, "draining");

    // Live session hydration exposes pendingSendNow state & waitingTools
    const live = sessionManager.getSessionWithLiveState(session.id);
    assert.equal(live?.pendingSendNow?.messageId, queued.id);
    assert.equal(live?.pendingSendNow?.phase, "draining");
    assert.deepEqual(live?.pendingSendNow?.waitingTools, ["studio_node:node_write"]);

    // Manual abortTurn during drain clears pendingSendNow, broadcasts phase:null, and pauses queue
    assert.equal(sessionManager.abortTurn(session.id), true);
    await turnPromise;
    await delay(100);

    assert.equal(sessionManager.isQueuePaused(session.id), true);
    assert.equal(ranSecond, false);
    assert.equal(repo.listQueuedMessages(session.id).length, 1);
    assert.ok(events.some((e) => e.type === "send_now_updated" && e.phase === null && e.messageId === null));
    assert.equal(sessionManager.getSessionWithLiveState(session.id)?.pendingSendNow, undefined);
  } finally {
    await sessionManager.abortAllAndShutdown();
    taskMcpServer.disposeAll();
    wakeupDispatcher.disposeAll();
    scheduleManager.shutdownAll();
    await taskManager.shutdownAll(500);
    closeStudioDatabase(db);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
