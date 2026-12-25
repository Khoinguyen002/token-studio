import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { ConcurrencySemaphore } from "@studio/adapters";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { AgentSessionManager } from "../../dist/agent/sessions.js";
import { LogStore } from "../../dist/logging/store.js";
import { registerSessionRoutes } from "../../dist/routes/sessions.js";
import { TaskMcpServer } from "../../dist/tasks/mcp-server.js";
import { ensureScratchDir } from "../../dist/workspace/security.js";

function createFakeAdapter(id, calls, handler) {
  return {
    id,
    displayName: `Fake ${id}`,
    supportsResume: true,
    isAvailable: async () => ({
      id,
      displayName: `Fake ${id}`,
      available: true,
      supportsResume: true,
    }),
    runTurn: async (opts, emit) => {
      calls.push({
        adapterId: id,
        prompt: opts.prompt,
        externalSessionId: opts.externalSessionId,
        accountId: opts.accountId,
        model: opts.model,
        thinkingLevel: opts.thinkingLevel,
        permissionMode: opts.permissionMode,
      });
      return handler(opts, emit);
    },
  };
}

function createTestHarness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-provider-switch-"));
  const dbPath = path.join(root, "studio.db");
  const db = openStudioDatabase(dbPath);
  const repo = new StudioRepository(db);
  const calls = [];
  const nextBehavior = {
    codex: async (opts, emit) => {
      const extId = opts.externalSessionId ?? `codex-ext-${calls.length}`;
      opts.onExternalSessionId?.(extId);
      emit({
        type: "text_delta",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        delta: `codex reply to: ${opts.prompt.slice(-40)}`,
      });
      return { externalSessionId: extId };
    },
    "codex-openai": async (opts, emit) => {
      const extId = opts.externalSessionId ?? `openai-ext-${opts.accountId ?? "default"}-${calls.length}`;
      opts.onExternalSessionId?.(extId);
      emit({
        type: "text_delta",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        delta: `openai(${opts.accountId ?? "default"}) reply`,
      });
      return { externalSessionId: extId };
    },
  };

  const adapters = new Map([
    ["codex", createFakeAdapter("codex", calls, (opts, emit) => nextBehavior.codex(opts, emit))],
    [
      "codex-openai",
      createFakeAdapter("codex-openai", calls, (opts, emit) => nextBehavior["codex-openai"](opts, emit)),
    ],
  ]);

  const registry = {
    semaphore: new ConcurrencySemaphore(4),
    get: (id) => {
      const a = adapters.get(id);
      if (!a) throw new Error(`Unknown adapter: ${id}`);
      return a;
    },
    listIds: () => Array.from(adapters.keys()),
  };

  const agyClosed = [];
  const agyForgotten = [];
  const agyCalls = [];
  const fakeAgyManager = {
    isHubMode: () => true,
    setCallbacks: () => {},
    resolveHubAccountId: (id) => id ?? "agy-acc-1",
    closeSession: async (sid) => {
      agyClosed.push(sid);
    },
    forgetSession: (sid) => {
      agyForgotten.push(sid);
    },
    shutdownAll: async () => {},
    runTurn: async (opts) => {
      agyCalls.push({
        prompt: opts.prompt,
        externalSessionId: opts.externalSessionId,
        accountId: opts.accountId,
        model: opts.model,
      });
      const extId = opts.externalSessionId ?? `agy-ext-${agyCalls.length}`;
      opts.onExternalSessionId?.(extId);
      opts.emit({
        type: "text_delta",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        delta: "agy reply",
      });
      return { externalSessionId: extId };
    },
  };

  const fakeCodexOpenAiService = {
    resolveAccountId: (id) => id ?? "codex-acc-1",
    resolveAccountHome: (id) => ({ codexHome: path.join(root, "codex-homes", id ?? "codex-acc-1") }),
  };

  const sessionManager = new AgentSessionManager(registry, repo);
  sessionManager.setTaskServices({
    agyManager: fakeAgyManager,
    codexOpenAiService: fakeCodexOpenAiService,
  });

  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const session = repo.createSession({
    kind: "conversation",
    projectId: null,
    workDir,
    isScratch: true,
    nodeId: "test-node",
    title: "Switch Test",
    adapterId: "codex",
    model: "glm-5.3",
    permissionMode: "acceptEdits",
  });

  return {
    root,
    dbPath,
    db,
    repo,
    calls,
    agyCalls,
    agyClosed,
    agyForgotten,
    nextBehavior,
    sessionManager,
    session,
    async cleanup() {
      await sessionManager.abortAllAndShutdown();
      closeStudioDatabase(db);
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("DB migration v20 preserves external session owner columns and upgrades idempotently", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-v19-mig-"));
  const dbPath = path.join(root, "studio.db");
  try {
    const db = openStudioDatabase(dbPath);
    const v = db.prepare("PRAGMA user_version").get();
    assert.equal(Number(v.user_version), 22);
    const cols = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((c) => c.name));
    assert.ok(cols.has("external_session_adapter_id"));
    assert.ok(cols.has("external_session_account_id"));
    closeStudioDatabase(db);

    // Simulate an older v18 DB with a pre-existing external_session_id and NULL owner columns
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      INSERT INTO sessions (
        id, kind, project_id, work_dir, is_scratch, node_id, title,
        adapter_id, account_id, model, permission_mode, external_session_id,
        external_session_adapter_id, external_session_account_id,
        pinned, archived, created_at, updated_at, last_message_at
      ) VALUES (
        'legacy-v18', 'conversation', NULL, '/tmp', 1, 'node-1', 'Legacy',
        'agy-acp', 'agy-legacy-acc', 'gemini-4-neon', 'default', 'agy-legacy-ext',
        NULL, NULL,
        0, 0, 1000, 1000, 1000
      );
      PRAGMA user_version = 18;
    `);
    raw.close();

    const db2 = openStudioDatabase(dbPath);
    const v2 = db2.prepare("PRAGMA user_version").get();
    assert.equal(Number(v2.user_version), 22);
    const repo2 = new StudioRepository(db2);
    const migrated = repo2.getSession("legacy-v18");
    assert.equal(migrated?.externalSessionId, "agy-legacy-ext");
    assert.equal(migrated?.externalSessionAdapterId, "agy-acp");
    assert.equal(migrated?.externalSessionAccountId, "agy-legacy-acc");
    closeStudioDatabase(db2);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("lazy handover preserves native thread when toggling A -> B -> A before sending", async () => {
  const env = createTestHarness();
  try {
    // Turn 1 on Token Plan (codex)
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Turn 1 on codex",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "sk-test",
    });
    const after1 = env.repo.getSession(env.session.id);
    assert.equal(after1.externalSessionId, "codex-ext-1");
    assert.equal(after1.externalSessionAdapterId, "codex");

    // User clicks codex-openai then clicks back to codex BEFORE sending
    env.repo.updateSession(env.session.id, {
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "gpt-5.4",
    });
    env.repo.updateSession(env.session.id, {
      adapterId: "codex",
      accountId: null,
      model: "glm-5.3",
    });

    const beforeTurn2 = env.repo.getSession(env.session.id);
    assert.equal(beforeTurn2.externalSessionId, "codex-ext-1");
    assert.equal(beforeTurn2.externalSessionAdapterId, "codex");

    // Turn 2 on codex should resume natively without handover
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Turn 2 still codex",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "sk-test",
    });
    assert.equal(env.calls.length, 2);
    assert.equal(env.calls[1].externalSessionId, "codex-ext-1");
    assert.ok(!env.calls[1].prompt.includes("[CONVERSATION CONTEXT HANDOVER"));
  } finally {
    await env.cleanup();
  }
});

test("cross-provider switch hands over transcript, supports codex-openai cross-account switch, closes AGY, and preserves handover on failed retry", async () => {
  const env = createTestHarness();
  try {
    // Turn 1 on codex
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Remember secret token ALPHA-42",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "sk-test",
    });

    // Turn 2 switches to codex-openai (acct-1)
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Now continue on OpenAI",
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "gpt-5.4",
      thinkingLevel: "medium",
      permissionMode: "acceptEdits",
      apiKey: "",
    });
    assert.equal(env.calls[1].adapterId, "codex-openai");
    assert.equal(env.calls[1].externalSessionId, undefined);
    assert.ok(env.calls[1].prompt.includes("[CONVERSATION CONTEXT HANDOVER AFTER PROVIDER SWITCH]"));
    assert.ok(env.calls[1].prompt.includes("ALPHA-42"));

    const after2 = env.repo.getSession(env.session.id);
    assert.equal(after2.externalSessionAdapterId, "codex-openai");
    assert.equal(after2.externalSessionAccountId, "codex-acc-1");
    assert.equal(after2.hasCompactedSummary, false);

    // Turn 3 switches codex-openai account from codex-acc-1 -> codex-acc-2 (proactive handover)
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Continue on second OpenAI account",
      adapterId: "codex-openai",
      accountId: "codex-acc-2",
      model: "gpt-5.4",
      thinkingLevel: "medium",
      permissionMode: "acceptEdits",
      apiKey: "",
    });
    assert.equal(env.calls[2].adapterId, "codex-openai");
    assert.equal(env.calls[2].accountId, "codex-acc-2");
    assert.equal(env.calls[2].externalSessionId, undefined);
    assert.ok(env.calls[2].prompt.includes("[CONVERSATION CONTEXT HANDOVER AFTER PROVIDER SWITCH]"));
    assert.ok(env.calls[2].prompt.includes("Now continue on OpenAI"));

    // Turn 4 switches to agy-acp
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Switch to Antigravity",
      adapterId: "agy-acp",
      accountId: "agy-acc-1",
      model: "gemini-4-neon",
      thinkingLevel: "high",
      permissionMode: "default",
      apiKey: "",
    });
    assert.equal(env.agyCalls.length, 1);
    assert.equal(env.agyCalls[0].externalSessionId, undefined);
    assert.ok(env.agyCalls[0].prompt.includes("[CONVERSATION CONTEXT HANDOVER AFTER PROVIDER SWITCH]"));
    assert.ok(env.agyCalls[0].prompt.includes("Continue on second OpenAI account"));

    // Turn 5 switches away from agy-acp back to codex, but FAILS before completion
    env.nextBehavior.codex = async () => {
      throw new Error("Simulated provider error");
    };
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Back to codex (will fail)",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "sk-test",
    });
    // Old AGY runtime must have been closed & forgotten
    assert.deepEqual(env.agyClosed, [env.session.id]);
    assert.deepEqual(env.agyForgotten, [env.session.id]);

    // Pending switch handover must still be preserved after error!
    const afterFailed = env.repo.getSession(env.session.id);
    assert.equal(afterFailed.hasCompactedSummary, true);
    assert.equal(afterFailed.handoverKind, "switch");

    // Turn 6 retries on codex -> succeeds and still receives handover context
    env.nextBehavior.codex = async (opts, emit) => {
      const extId = "codex-ext-recovered";
      opts.onExternalSessionId?.(extId);
      emit({
        type: "text_delta",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        delta: "recovered reply",
      });
      return { externalSessionId: extId };
    };
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Retry on codex",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "sk-test",
    });
    const lastCall = env.calls[env.calls.length - 1];
    assert.equal(lastCall.externalSessionId, undefined);
    assert.ok(lastCall.prompt.includes("[CONVERSATION CONTEXT HANDOVER AFTER PROVIDER SWITCH]"));
    assert.ok(lastCall.prompt.includes("Switch to Antigravity"));

    const afterRecovered = env.repo.getSession(env.session.id);
    assert.equal(afterRecovered.externalSessionId, "codex-ext-recovered");
    assert.equal(afterRecovered.externalSessionAdapterId, "codex");
    assert.equal(afterRecovered.hasCompactedSummary, false);
  } finally {
    await env.cleanup();
  }
});

test("PATCH /api/sessions/:id allows cross-provider/account switch while a turn is active (applies to next turn) and rejects with 409 during compaction", async () => {
  const env = createTestHarness();
  try {
    // Seed a completed turn on agy-acp with permissionMode=default and thinkingLevel=high
    const scratchDir = ensureScratchDir(env.session.id);
    env.repo.updateSession(env.session.id, {
      workDir: scratchDir,
      adapterId: "agy-acp",
      accountId: "agy-acc-1",
      model: "gemini-4-neon",
      thinkingLevel: "high",
      permissionMode: "default",
      externalSessionId: "agy-ext-seed",
      externalSessionAdapterId: "agy-acp",
      externalSessionAccountId: "agy-acc-1",
    });
    env.repo.createTurn({
      id: "t-seed",
      sessionId: env.session.id,
      prompt: "hi",
      adapterId: "agy-acp",
      accountId: "agy-acc-1",
      model: "gemini-4-neon",
      thinkingLevel: "high",
      permissionMode: "default",
      status: "completed",
      startedAt: Date.now(),
    });

    let active = false;
    let compacting = false;
    const app = new Hono();
    registerSessionRoutes(app, {
      config: {
        defaultAdapter: "codex",
        defaultModel: "glm-5.3",
      },
      repo: env.repo,
      sfClient: { getNode: async () => ({ id: "test-node", name: "test-node" }) },
      sessionManager: {
        isSessionActive: () => active,
        isSessionCompacting: () => compacting,
        enrichSessionSummary: (s) => s,
        broadcastEvent: () => {},
      },
      logStore: { getSessionContextStats: () => null },
      modelCatalog: { list: () => [] },
    });

    // While a turn is active -> 200; prefs switch immediately for the NEXT turn,
    // active turn keeps its own snapshot. permissionMode/thinkingLevel normalized,
    // lazy handover leaves externalSessionId owned by agy-acp until a turn runs.
    active = true;
    const resActive = await app.request(`/api/sessions/${env.session.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ adapterId: "codex", model: "glm-5.3" }),
    });
    assert.equal(resActive.status, 200);
    const activeBody = await resActive.json();
    assert.equal(activeBody.session.adapterId, "codex");
    assert.equal(activeBody.session.model, "glm-5.3");
    assert.equal(activeBody.session.permissionMode, "acceptEdits");
    assert.equal(activeBody.session.thinkingLevel, undefined);
    assert.equal(activeBody.session.accountId, undefined);
    assert.equal(activeBody.session.externalSessionId, "agy-ext-seed");
    assert.equal(activeBody.session.externalSessionAdapterId, "agy-acp");

    // While idle -> 200, same normalization & lazy handover behavior
    active = false;
    const res200 = await app.request(`/api/sessions/${env.session.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ adapterId: "codex-openai", model: "gpt-5.4" }),
    });
    assert.equal(res200.status, 200);
    const body = await res200.json();
    assert.equal(body.session.adapterId, "codex-openai");
    assert.equal(body.session.model, "gpt-5.4");
    assert.equal(body.session.permissionMode, "acceptEdits");
    assert.equal(body.session.thinkingLevel, undefined);
    assert.equal(body.session.accountId, undefined);
    // Lazy handover: externalSessionId still owned by agy-acp until a turn actually runs
    assert.equal(body.session.externalSessionId, "agy-ext-seed");
    assert.equal(body.session.externalSessionAdapterId, "agy-acp");

    // Codex account switch while active -> 200 (applies to next turn)
    active = true;
    const resAccActive = await app.request(`/api/sessions/${env.session.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: "codex-acc-2" }),
    });
    assert.equal(resAccActive.status, 200);
    const accBody = await resAccActive.json();
    assert.equal(accBody.session.accountId, "codex-acc-2");

    // While compacting -> 409
    active = false;
    compacting = true;
    const resCompact409 = await app.request(`/api/sessions/${env.session.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ adapterId: "codex", model: "glm-5.3" }),
    });
    assert.equal(resCompact409.status, 409);
  } finally {
    await env.cleanup();
  }
});

test("post-switch error AFTER onExternalSessionId clears stale handover on next completed turn; chained errors do not nest wrappers", async () => {
  const env = createTestHarness();
  try {
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Origin turn on codex",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "sk-test",
    });

    // Switch to codex-openai: emits onExternalSessionId + partial text progress, then throws mid-turn
    env.nextBehavior["codex-openai"] = async (opts, emit) => {
      opts.onExternalSessionId?.("openai-partial-1");
      emit({
        type: "text_delta",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        delta: "partial progress before crash",
      });
      throw new Error("Mid-turn crash after thread.started");
    };
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "First attempt on openai",
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
      apiKey: "",
    });
    const afterCrash = env.repo.getSession(env.session.id);
    assert.equal(afterCrash.externalSessionId, "openai-partial-1");
    assert.equal(afterCrash.hasCompactedSummary, true);

    // Next turn resumes openai-partial-1 and succeeds -> stale handover MUST be cleared
    env.nextBehavior["codex-openai"] = async (opts, emit) => {
      emit({
        type: "text_delta",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        delta: "recovered on openai",
      });
      return { externalSessionId: opts.externalSessionId ?? "openai-partial-1" };
    };
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Continue on openai",
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
      apiKey: "",
    });
    const afterRecover = env.repo.getSession(env.session.id);
    assert.equal(afterRecover.hasCompactedSummary, false);
    assert.equal(afterRecover.handoverKind, undefined);

    // Chained failed switches: codex-openai -> codex (error before extId) -> agy-acp
    env.nextBehavior.codex = async () => {
      throw new Error("Codex unavailable");
    };
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Fail on codex",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "sk-test",
    });
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Fallback to Antigravity",
      adapterId: "agy-acp",
      accountId: "agy-acc-1",
      model: "gemini-4-neon",
      permissionMode: "default",
      apiKey: "",
    });
    assert.equal(env.agyCalls.length, 1);
    assert.ok(!env.agyCalls[0].prompt.includes("[PREVIOUS COMPACTED SUMMARY]"));
    assert.ok(!env.agyCalls[0].prompt.includes("Codex unavailable"));
    assert.ok(env.agyCalls[0].prompt.includes("Origin turn on codex"));
  } finally {
    await env.cleanup();
  }
});

test("leaving agy-acp registers activeTurns synchronously before awaiting closeSession (no race)", async () => {
  const env = createTestHarness();
  try {
    // Turn 1 on agy-acp
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Start on AGY",
      adapterId: "agy-acp",
      accountId: "agy-acc-1",
      model: "gemini-4-neon",
      permissionMode: "default",
      apiKey: "",
    });

    // Make closeSession slow (60ms) to expose any pre-activeTurns async race
    let releaseClose;
    const closeStarted = new Promise((resolve) => {
      env.sessionManager.setTaskServices({
        agyManager: {
          isHubMode: () => true,
          setCallbacks: () => {},
          resolveHubAccountId: (id) => id ?? "agy-acc-1",
          getRuntimeState: () => ({ connected: true }),
          closeSession: async () => {
            resolve(true);
            await new Promise((r) => {
              releaseClose = r;
            });
          },
          forgetSession: (sid) => {
            env.agyForgotten.push(sid);
          },
          shutdownAll: async () => {},
          runTurn: async () => ({ externalSessionId: "unused" }),
        },
        codexOpenAiService: {
          resolveAccountId: (id) => id ?? "codex-acc-1",
          resolveAccountHome: (id) => ({ codexHome: path.join(env.root, "codex-homes", id ?? "codex-acc-1") }),
        },
      });
    });

    const events = [];
    const unsub = env.sessionManager.subscribe((ev) => events.push(ev));
    const firstTurnPromise = env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Switch to codex",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "sk-test",
    });

    await closeStarted;
    assert.equal(env.sessionManager.isSessionActive(env.session.id), true);

    // Concurrent second runTurn MUST be rejected with SESSION_BUSY
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Racing turn",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "sk-test",
    });
    assert.equal(
      events.some((e) => e.type === "error" && e.code === "SESSION_BUSY"),
      true,
    );

    releaseClose();
    await firstTurnPromise;
    unsub();
    assert.deepEqual(env.agyForgotten, [env.session.id]);
    assert.equal(env.repo.getSessionWithTurns(env.session.id).turns.length, 2);
  } finally {
    await env.cleanup();
  }
});

test("zero-progress crash after onExternalSessionId drops unconfirmed thread ID so retry re-injects handover", async () => {
  const env = createTestHarness();
  try {
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Keep secret ZERO-PROG-99",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "sk-test",
    });

    // Post-switch turn emits onExternalSessionId at thread init, then crashes with ZERO output/tools
    env.nextBehavior["codex-openai"] = async (opts) => {
      opts.onExternalSessionId?.("openai-empty-thread");
      throw new Error("Transport died before prompt accepted");
    };
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "First switch attempt",
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
      apiKey: "",
    });
    const afterZeroCrash = env.repo.getSession(env.session.id);
    assert.equal(afterZeroCrash.externalSessionId, undefined);
    assert.equal(afterZeroCrash.hasCompactedSummary, true);

    // Retry on codex-openai must start fresh and re-inject handover containing ZERO-PROG-99
    env.nextBehavior["codex-openai"] = async (opts, emit) => {
      opts.onExternalSessionId?.("openai-real-thread");
      emit({
        type: "text_delta",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        delta: "got it",
      });
      return { externalSessionId: "openai-real-thread" };
    };
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Retry switch",
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
      apiKey: "",
    });
    const retryCall = env.calls[env.calls.length - 1];
    assert.equal(retryCall.externalSessionId, undefined);
    assert.ok(retryCall.prompt.includes("[CONVERSATION CONTEXT HANDOVER AFTER PROVIDER SWITCH]"));
    assert.ok(retryCall.prompt.includes("ZERO-PROG-99"));
  } finally {
    await env.cleanup();
  }
});

test("handover preserves head+tail conclusions, attachments, important tool outputs, provider labels, and blocks title overwrite on switch", async () => {
  const env = createTestHarness();
  try {
    // Seed 4 prior turns so turn #1 is outside the 3-recent window
    const longHead = "PLAN_HEAD_MARKER " + "x".repeat(4000);
    const longTail = "y".repeat(2000) + " FINAL_CONCLUSION_MARKER";
    env.repo.updateSession(env.session.id, { title: "ISB Interview Prep" });
    const t1 = env.repo.createTurn({
      id: "t1",
      sessionId: env.session.id,
      prompt: "Analyze screenshot and plan",
      attachedContext: [
        { path: "/tmp/devtools.png", name: "devtools.png", mimeType: "image/png", kind: "upload" },
      ],
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
      status: "completed",
      startedAt: Date.now() - 4000,
    });
    const manyTools = Array.from({ length: 30 }, (_, idx) => ({
      id: `tc-${idx}`,
      name: idx === 28 ? "node_edit" : idx === 29 ? "node_exec" : "node_read",
      input: idx === 28 ? { path: "src/app.ts" } : idx === 29 ? { command: "pnpm test" } : { path: `f${idx}.ts` },
      output: idx === 29 ? "FAIL: expected 2 got 1" : "ok",
      isError: idx === 29,
    }));
    env.repo.finishTurn(t1.id, {
      thinking: "",
      text: `${longHead}\n${longTail}`,
      tools: manyTools,
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: Date.now() - 3500,
      durationMs: 500,
    });
    for (let i = 2; i <= 4; i += 1) {
      const ti = env.repo.createTurn({
        id: `t${i}`,
        sessionId: env.session.id,
        prompt: `Follow-up ${i}`,
        adapterId: "codex-openai",
        accountId: "codex-acc-1",
        model: "gpt-5.4",
        permissionMode: "acceptEdits",
        status: "completed",
        startedAt: Date.now() - (4 - i) * 500,
      });
      env.repo.finishTurn(ti.id, {
        thinking: "",
        text: `Reply ${i}`,
        tools: [],
        blocks: [],
        permissions: [],
        status: "completed",
        finishedAt: Date.now() - (4 - i) * 400,
        durationMs: 100,
      });
    }
    env.repo.updateSession(env.session.id, {
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      externalSessionId: "openai-seed-4",
      externalSessionAdapterId: "codex-openai",
      externalSessionAccountId: "codex-acc-1",
    });

    // Switch to codex -> triggers smart handover AND tries to overwrite title via onSessionTitle
    env.nextBehavior.codex = async (opts, emit) => {
      opts.onExternalSessionId?.("codex-new-5");
      opts.onSessionTitle?.("Bogus Post-Switch Title");
      emit({
        type: "text_delta",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        delta: "switched ok",
      });
      return { externalSessionId: "codex-new-5" };
    };
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Continue on codex",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "sk-test",
    });

    const handoverPrompt = env.calls[0].prompt;
    assert.ok(handoverPrompt.includes("codex-openai / gpt-5.4"));
    assert.ok(handoverPrompt.includes("PLAN_HEAD_MARKER"));
    assert.ok(handoverPrompt.includes("FINAL_CONCLUSION_MARKER"));
    assert.ok(handoverPrompt.includes("ATTACHMENTS: devtools.png (image/png)"));
    assert.ok(handoverPrompt.includes("node_edit"));
    assert.ok(handoverPrompt.includes("FAIL: expected 2 got 1"));

    // Existing real title must NOT be overwritten after switching providers!
    assert.equal(env.repo.getSession(env.session.id).title, "ISB Interview Prep");
  } finally {
    await env.cleanup();
  }
});

test("TaskMcpServer conversation_search and conversation_read_turn retrieve prior turns scoped to current session", async () => {
  const env = createTestHarness();
  try {
    // Create another session to verify strict session isolation
    const otherSession = env.repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: env.session.workDir,
      isScratch: true,
      nodeId: "test-node",
      title: "Other Secret Session",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
    });
    const otherTurn = env.repo.createTurn({
      id: "other-t1",
      sessionId: otherSession.id,
      prompt: "OTHER_SESSION_SECRET_TOKEN",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      status: "completed",
      startedAt: Date.now() - 2000,
    });
    env.repo.finishTurn(otherTurn.id, {
      thinking: "",
      text: "Secret reply in other session",
      tools: [],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: Date.now() - 1500,
      durationMs: 100,
    });

    const t1 = env.repo.createTurn({
      id: "hist-t1",
      sessionId: env.session.id,
      prompt: "Design hybrid handoff plan",
      attachedContext: [{ path: "/tmp/arch.md", name: "arch.md", mimeType: "text/markdown", kind: "upload" }],
      adapterId: "codex-openai",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
      status: "completed",
      startedAt: Date.now() - 1000,
    });
    env.repo.finishTurn(t1.id, {
      thinking: "",
      text: "Phase 1: head+tail truncation. Phase 2: UNIQUE_HYBRID_PLAN_KEYWORD.",
      tools: [{ id: "tc1", name: "node_read", input: { path: "README.md" }, output: "readme text" }],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: Date.now() - 500,
      durationMs: 500,
    });
    const activeTurn = env.repo.createTurn({
      id: "hist-t2-active",
      sessionId: env.session.id,
      prompt: "Current turn prompt CURRENT_TURN_ONLY",
      adapterId: "agy-acp",
      model: "gemini-4-neon",
      permissionMode: "default",
      status: "running",
      startedAt: Date.now(),
    });

    const mcp = new TaskMcpServer({
      portProvider: () => 4310,
      taskManager: { listTasks: () => [] },
      scheduleManager: { listJobs: () => [] },
      repo: env.repo,
    });
    const cfg = mcp.registerTurnToken({
      sessionId: env.session.id,
      turnId: activeTurn.id,
      workDir: env.session.workDir,
      permissionMode: "plan",
    });

    const app = new Hono();
    app.all("/internal/mcp", (c) => mcp.handleRequest(c));
    const rpc = async (method, params) => {
      const res = await app.request("/internal/mcp", {
        method: "POST",
        headers: {
          host: "127.0.0.1:4310",
          authorization: `Bearer ${cfg.bearerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return res.json();
    };

    // tools/list advertises both history tools
    const listRes = await rpc("tools/list", {});
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("conversation_search"));
    assert.ok(toolNames.includes("conversation_read_turn"));

    // conversation_search finds Turn #1, never leaks other session or active turn
    const searchOk = await rpc("tools/call", {
      name: "conversation_search",
      arguments: { query: "UNIQUE_HYBRID_PLAN_KEYWORD" },
    });
    const parsedSearch = JSON.parse(searchOk.result.content[0].text);
    assert.equal(parsedSearch.matchCount, 1);
    assert.equal(parsedSearch.matches[0].seq, 1);
    assert.deepEqual(parsedSearch.matches[0].matchedIn, ["response"]);

    const searchOther = await rpc("tools/call", {
      name: "conversation_search",
      arguments: { query: "OTHER_SESSION_SECRET_TOKEN" },
    });
    assert.equal(JSON.parse(searchOther.result.content[0].text).matchCount, 0);

    const searchActive = await rpc("tools/call", {
      name: "conversation_search",
      arguments: { query: "CURRENT_TURN_ONLY" },
    });
    assert.equal(JSON.parse(searchActive.result.content[0].text).matchCount, 0);

    // conversation_read_turn reads Turn #1 (works even in plan mode) and rejects Turn #2 (active)
    const readRes = await rpc("tools/call", {
      name: "conversation_read_turn",
      arguments: { seq: 1 },
    });
    const parsedRead = JSON.parse(readRes.result.content[0].text);
    assert.equal(parsedRead.seq, 1);
    assert.equal(parsedRead.adapterId, "codex-openai");
    assert.equal(parsedRead.attachments[0].name, "arch.md");
    assert.ok(parsedRead.text.includes("UNIQUE_HYBRID_PLAN_KEYWORD"));
    assert.equal(parsedRead.toolCount, 1);

    const readActive = await rpc("tools/call", {
      name: "conversation_read_turn",
      arguments: { seq: 2 },
    });
    assert.equal(readActive.result.isError, true);

    mcp.disposeAll();
  } finally {
    await env.cleanup();
  }
});

test("AGY account switch fallback zero-progress crash drops unconfirmed thread ID so retry keeps handover", async () => {
  const env = createTestHarness();
  try {
    // Turn 1 on AGY acc-1
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Important AGY secret AGY-FALLBACK-77",
      adapterId: "agy-acp",
      accountId: "agy-acc-1",
      model: "gemini-4-neon",
      permissionMode: "default",
      apiKey: "",
    });

    // Switch to agy-acc-2: resume throws -> fallback starts fresh thread, emits onExternalSessionId, then crashes with ZERO progress!
    let agyAttempt = 0;
    const captured = [];
    env.sessionManager.setTaskServices({
      agyManager: {
        isHubMode: () => true,
        setCallbacks: () => {},
        resolveHubAccountId: (id) => id ?? "agy-acc-2",
        closeSession: async () => {},
        forgetSession: () => {},
        shutdownAll: async () => {},
        runTurn: async (opts) => {
          agyAttempt += 1;
          captured.push({ externalSessionId: opts.externalSessionId, prompt: opts.prompt });
          if (agyAttempt === 1) {
            throw new Error("Could not resume native Antigravity session (agy-ext-1)");
          }
          if (agyAttempt === 2) {
            opts.onExternalSessionId?.("agy-unconfirmed-fallback");
            throw new Error("Fallback transport died before any output");
          }
          opts.onExternalSessionId?.("agy-confirmed-retry");
          opts.emit({
            type: "text_delta",
            sessionId: opts.sessionId,
            turnId: opts.turnId,
            delta: "recovered AGY reply",
          });
          return { externalSessionId: "agy-confirmed-retry" };
        },
      },
    });

    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Switch to AGY acc-2",
      adapterId: "agy-acp",
      accountId: "agy-acc-2",
      model: "gemini-4-neon",
      permissionMode: "default",
      apiKey: "",
    });
    const afterFallbackCrash = env.repo.getSession(env.session.id);
    assert.equal(afterFallbackCrash.externalSessionId, undefined);
    assert.equal(afterFallbackCrash.hasCompactedSummary, true);

    // Retry on agy-acc-2 must start fresh (externalSessionId === undefined) and re-inject AGY-FALLBACK-77
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Retry on AGY acc-2",
      adapterId: "agy-acp",
      accountId: "agy-acc-2",
      model: "gemini-4-neon",
      permissionMode: "default",
      apiKey: "",
    });
    assert.equal(captured.length, 3);
    assert.equal(captured[2].externalSessionId, undefined);
    assert.ok(captured[2].prompt.includes("AGY-FALLBACK-77"));
    assert.equal(env.repo.getSession(env.session.id).externalSessionId, "agy-confirmed-retry");
  } finally {
    await env.cleanup();
  }
});

test("redaction before truncation, tool pagination >60 tools, history-tool exclusion, and thread-scoped context stats", async () => {
  const env = createTestHarness();
  try {
    const fakeSecret = "sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
    const t1 = env.repo.createTurn({
      id: "big-t1",
      sessionId: env.session.id,
      prompt: `Check key ${fakeSecret}`,
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
      status: "completed",
      startedAt: 1000,
    });
    const tools116 = Array.from({ length: 116 }, (_, idx) => ({
      id: `tl-${idx}`,
      name:
        idx === 10
          ? "studio_tasks:conversation_search"
          : idx === 115
            ? "node_exec"
            : "node_read",
      input:
        idx === 10
          ? { query: "ECHO_LOOP_MARKER" }
          : idx === 115
            ? { command: "pnpm test" }
            : { path: `file-${idx}.ts` },
      output:
        idx === 10
          ? "MATCHED ECHO_LOOP_MARKER IN OLD LOOKUP"
          : idx === 115
            ? `FINAL_VERIFY_TOOL_115 token=${fakeSecret}`
            : "ok",
    }));
    env.repo.finishTurn(t1.id, {
      thinking: "",
      text: `Done checking ${fakeSecret}`,
      tools: tools116,
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: 2000,
      durationMs: 1000,
    });
    env.repo.updateSession(env.session.id, {
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      externalSessionId: "openai-big-1",
      externalSessionAdapterId: "codex-openai",
      externalSessionAccountId: "codex-acc-1",
    });

    // Switch to codex -> handover MUST redact secret and exclude conversation_search trace
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "Continue after big turn",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "sk-test",
    });
    const handover = env.calls[0].prompt;
    assert.ok(!handover.includes(fakeSecret));
    assert.ok(!handover.includes("ECHO_LOOP_MARKER"));
    assert.ok(handover.includes("FINAL_VERIFY_TOOL_115"));

    // History MCP: paginate tools past index 60 to reach tool #115, redact secret, and skip history tool traces in search
    const mcp = new TaskMcpServer({
      portProvider: () => 4310,
      taskManager: { listTasks: () => [] },
      scheduleManager: { listJobs: () => [] },
      repo: env.repo,
    });
    const cfg = mcp.registerTurnToken({
      sessionId: env.session.id,
      turnId: "synthetic-active",
      workDir: env.session.workDir,
      permissionMode: "acceptEdits",
    });
    const app = new Hono();
    app.all("/internal/mcp", (c) => mcp.handleRequest(c));
    const rpc = async (method, params) => {
      const res = await app.request("/internal/mcp", {
        method: "POST",
        headers: {
          host: "127.0.0.1:4310",
          authorization: `Bearer ${cfg.bearerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return res.json();
    };

    // Search must NOT match ECHO_LOOP_MARKER inside conversation_search tool trace
    const echoSearch = await rpc("tools/call", {
      name: "conversation_search",
      arguments: { query: "ECHO_LOOP_MARKER" },
    });
    assert.equal(JSON.parse(echoSearch.result.content[0].text).matchCount, 0);

    // Read turn #1 with toolOffset=90, toolLimit=30 reaches tool index 115 and redacts secret
    const page2 = await rpc("tools/call", {
      name: "conversation_read_turn",
      arguments: { seq: 1, toolOffset: 90, toolLimit: 30 },
    });
    const parsedPage2 = JSON.parse(page2.result.content[0].text);
    assert.equal(parsedPage2.toolCount, 116);
    assert.equal(parsedPage2.toolOffset, 90);
    assert.equal(parsedPage2.nextToolOffset, null);
    assert.equal(parsedPage2.tools.length, 26);
    const lastTool = parsedPage2.tools[parsedPage2.tools.length - 1];
    assert.equal(lastTool.index, 115);
    assert.ok(lastTool.output.includes("FINAL_VERIFY_TOOL_115"));
    assert.ok(!lastTool.output.includes(fakeSecret));
    mcp.disposeAll();

    // Context stats scoping across A -> B -> A using adapterId + sinceTs
    const logDir = path.join(env.root, "logs");
    const logStore = new LogStore({ logsDir: logDir, redactContext: { getExactSecrets: () => [] } });
    try {
      // Thread A (codex) at t=1000: 90% cache hit
      logStore.createLlmRequest({
        id: "req-a",
        traceId: "tr-a",
        sessionId: env.session.id,
        turnId: "t-a",
        stepIndex: 1,
        adapterId: "codex",
        source: "wire_proxy",
        provider: "openai",
        endpoint: "http://mock",
        requestedModel: "glm-5.3",
        streaming: true,
        startedAt: 1000,
        nightDiscountActive: false,
      });
      logStore.finishLlmRequest("req-a", {
        status: "completed",
        finishedAt: 1100,
        durationMs: 100,
        usage: { inputTokens: 10_000, cachedTokens: 9_000, outputTokens: 100 },
      });

      // Thread C (codex after switch at t=5000): 0% cache hit
      logStore.createLlmRequest({
        id: "req-c",
        traceId: "tr-c",
        sessionId: env.session.id,
        turnId: "t-c",
        stepIndex: 1,
        adapterId: "codex",
        source: "wire_proxy",
        provider: "openai",
        endpoint: "http://mock",
        requestedModel: "glm-5.3",
        streaming: true,
        startedAt: 5500,
        nightDiscountActive: false,
      });
      logStore.finishLlmRequest("req-c", {
        status: "completed",
        finishedAt: 5600,
        durationMs: 100,
        usage: { inputTokens: 10_000, cachedTokens: 0, outputTokens: 100 },
      });

      const scopedStats = logStore.getSessionContextStats(env.session.id, "codex", 5000);
      assert.equal(scopedStats.requestCount, 1);
      assert.equal(scopedStats.cacheHitRate, 0);
    } finally {
      logStore.close();
    }
  } finally {
    await env.cleanup();
  }
});

test("user-queued messages follow the session's current selection (auto-drain + Send now); non-user turns never overwrite session prefs", async () => {
  const env = createTestHarness();
  const waitFor = async (fn, label) => {
    for (let i = 0; i < 300; i += 1) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };
  try {
    env.repo.updateSession(env.session.id, {
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
    });

    // Hold an active turn so the next message has to queue.
    let markStarted;
    let releaseActive;
    const started = new Promise((r) => {
      markStarted = r;
    });
    env.nextBehavior["codex-openai"] = async (opts, emit) => {
      const extId = opts.externalSessionId ?? `openai-ext-${env.calls.length}`;
      opts.onExternalSessionId?.(extId);
      if (opts.prompt === "hold-active") {
        markStarted();
        await new Promise((r) => {
          releaseActive = r;
        });
      }
      emit({
        type: "text_delta",
        sessionId: opts.sessionId,
        turnId: opts.turnId,
        delta: `openai(${opts.accountId ?? "default"}) reply`,
      });
      return { externalSessionId: extId };
    };

    const activePromise = env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "hold-active",
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
    });
    await started;

    // Queue a user message while the active turn is still on codex-acc-1 / gpt-5.4.
    env.sessionManager.enqueueMessage({
      sessionId: env.session.id,
      prompt: "queued-follows-selection",
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
    });

    // User switches account/model while the turn is running (PATCH-equivalent).
    env.repo.updateSession(env.session.id, {
      adapterId: "codex-openai",
      accountId: "codex-acc-2",
      model: "gpt-5.4-mini",
    });

    releaseActive();
    await activePromise;
    await waitFor(
      () => env.calls.some((c) => c.prompt.includes("queued-follows-selection")),
      "queued turn",
    );
    const queuedCall = env.calls.find((c) => c.prompt.includes("queued-follows-selection"));
    assert.equal(queuedCall?.adapterId, "codex-openai");
    assert.equal(queuedCall?.accountId, "codex-acc-2");
    assert.equal(queuedCall?.model, "gpt-5.4-mini");
    await waitFor(() => !env.sessionManager.isSessionActive(env.session.id), "idle");
    // The queued turn ran on the NEW selection, so session prefs must still be the new one.
    const afterDrain = env.repo.getSession(env.session.id);
    assert.equal(afterDrain.accountId, "codex-acc-2");
    assert.equal(afterDrain.model, "gpt-5.4-mini");

    // Send now while idle must also follow the session's CURRENT selection, not the
    // stale snapshot captured when the message was queued.
    env.sessionManager.pauseQueue(env.session.id);
    const staleQueued = env.sessionManager.enqueueMessage({
      sessionId: env.session.id,
      prompt: "send-now-idle-follows-selection",
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "stale-model",
      permissionMode: "acceptEdits",
    });
    env.repo.updateSession(env.session.id, {
      adapterId: "codex-openai",
      accountId: "codex-acc-2",
      model: "fresh-model",
    });
    const sendRes = await env.sessionManager.sendQueuedNow(env.session.id, staleQueued.id);
    assert.equal(sendRes.state, "sent");
    await waitFor(
      () => env.calls.some((c) => c.prompt.includes("send-now-idle-follows-selection")),
      "send now turn",
    );
    const sendNowCall = env.calls.find((c) => c.prompt.includes("send-now-idle-follows-selection"));
    assert.equal(sendNowCall?.accountId, "codex-acc-2");
    assert.equal(sendNowCall?.model, "fresh-model");
    await waitFor(() => !env.sessionManager.isSessionActive(env.session.id), "idle after send now");

    // Non-user turns (subagent/wakeup/schedule) run on their own snapshot and must NOT
    // overwrite the user's current picker selection on the session.
    await env.sessionManager.runTurn({
      sessionId: env.session.id,
      prompt: "subagent-snapshot-turn",
      adapterId: "codex-openai",
      accountId: "codex-acc-1",
      model: "snapshot-model",
      permissionMode: "acceptEdits",
      trigger: "subagent",
    });
    const afterNonUser = env.repo.getSession(env.session.id);
    assert.equal(afterNonUser.accountId, "codex-acc-2");
    assert.equal(afterNonUser.model, "fresh-model");
    const nonUserCall = env.calls.find((c) => c.prompt.includes("subagent-snapshot-turn"));
    assert.equal(nonUserCall?.accountId, "codex-acc-1");
    assert.equal(nonUserCall?.model, "snapshot-model");
  } finally {
    await env.cleanup();
  }
});

test("multi-account Muse: A -> B handover redacts secrets before truncate, explicit missing ID returns MUSE_ACCOUNT_NOT_FOUND, THREAD_NOT_FOUND retries once", async () => {
  const { MuseService, MuseThreadNotFoundError } = await import("../../dist/agent/muse.js");
  const env = createTestHarness();
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-muse-switch-"));
  const secretVal = "sk-muse-switch-secret-9876543210abcdef";
  const museCalls = [];
  let failThreadOnce = false;

  const museService = new MuseService({
    configDir: cfgDir,
    redactContext: {
      getExactSecrets: () => [{ label: "MUSE_SECRET", value: secretVal }],
      getCustomPatterns: () => [],
    },
    transportFactory: (accountId) => ({
      isConnected: () => true,
      async reload() {},
      async test() { return { ok: true, vmIdPrefix: "aa", latencyMs: 1, error: null }; },
      async runTurn(req) {
        museCalls.push({
          accountId,
          prompt: req.prompt,
          externalSessionId: req.threadId,
        });
        if (failThreadOnce && req.threadId) {
          failThreadOnce = false;
          throw new MuseThreadNotFoundError("gone");
        }
        return { threadId: `thread-${accountId}-${museCalls.length}`, text: "ok" };
      },
      close() {},
    }),
  });

  const accA = museService.getDefaultAccountId() ?? (() => {
    throw new Error("expected default helper unused");
  });
  void accA;
  // Create two accounts via HTTP API
  const hApp = new Hono();
  museService.registerApiRoutes(hApp);
  const rA = await hApp.request("/api/muse/accounts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label: "A", cookie: "hatch_sess=muse_acc_A_cookie_1111111111" }),
  });
  const idA = (await rA.json()).account.id;
  const rB = await hApp.request("/api/muse/accounts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ label: "B", cookie: "hatch_sess=muse_acc_B_cookie_2222222222" }),
  });
  const idB = (await rB.json()).account.id;

  const project = env.repo.createProject({ path: "demo", name: "Demo", nodeId: "test-node" });
  const museSession = env.repo.createSession({
    kind: "project",
    projectId: project.id,
    workDir: path.join(env.root, "work"),
    isScratch: true,
    nodeId: "test-node",
    title: "Muse Switch",
    adapterId: "muse",
    accountId: idA,
    model: "Muse Web",
    permissionMode: "plan",
  });
  env.sessionManager.setTaskServices({
    museService,
    sfClient: { async fsRequest() { return { id: "1", ok: true }; } },
  });
  // Recreate with redactContext wired into SessionObservability
  const sm = new AgentSessionManager(
    {
      semaphore: new ConcurrencySemaphore(4),
      get: () => { throw new Error("unused"); },
      listIds: () => [],
    },
    env.repo,
    {
      store: { listLlmRequests: () => [], getLatestLlmRequestId: () => undefined },
      bus: { log: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      proxy: {},
      redactContext: {
        getExactSecrets: () => [{ label: "MUSE_SECRET", value: secretVal }],
        getCustomPatterns: () => [],
      },
    },
  );
  sm.setTaskServices({
    museService,
    sfClient: { async fsRequest() { return { id: "1", ok: true }; } },
  });

  const agentsDir = path.join(env.root, ".agents");
  fs.mkdirSync(path.join(agentsDir, "skills", "test-fixture-skill"), { recursive: true });
  fs.mkdirSync(path.join(agentsDir, "rules"), { recursive: true });
  fs.writeFileSync(
    path.join(agentsDir, "skills", "test-fixture-skill", "SKILL.md"),
    "---\nname: test-fixture-skill\ndescription: Independent fixture skill\n---\nFixture skill instructions.",
    "utf8",
  );
  const mandatoryRulePath = path.join(agentsDir, "rules", "temp-mandatory.md");
  fs.writeFileSync(
    mandatoryRulePath,
    "---\ntrigger: always_on\ndescription: Temp mandatory rule\n---\nFollow temp mandatory invariant.",
    "utf8",
  );
  const prevAgentsDir = process.env.STUDIO_AGENTS_DIR;
  process.env.STUDIO_AGENTS_DIR = agentsDir;

  try {
    // 1. First turn on acc A succeeds, then simulate a prior tool trace containing the secret
    await sm.runTurn({
      sessionId: museSession.id,
      prompt: "first turn on A",
      adapterId: "muse",
      accountId: idA,
      model: "Muse Web",
      permissionMode: "plan",
    });
    assert.equal(env.repo.getSession(museSession.id).externalSessionAccountId, idA);
    // Inject a stored turn containing a secret inside text & attachment name (exceeding cap to verify redact-before-truncate)
    env.repo.createTurn({
      id: "t-secret-prior",
      sessionId: museSession.id,
      trigger: "user",
      syncSessionPrefs: false,
      prompt: "read logs",
      attachedContext: [{ path: `/tmp/${secretVal}.txt`, name: `${secretVal}.txt`, mimeType: "text/plain", kind: "upload" }],
      adapterId: "muse",
      accountId: idA,
      model: "Muse Web",
      permissionMode: "plan",
      status: "completed",
      startedAt: Date.now(),
    });
    env.repo.finishTurn("t-secret-prior", {
      thinking: "",
      text: `x`.repeat(100) + secretVal + `y`.repeat(100),
      tools: [{ name: "node_read", input: { path: "app.log" }, output: secretVal, isError: false }],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: Date.now(),
      durationMs: 10,
    });

    // 2. Switch to acc B -> proactive sanitized handover without secret
    await sm.runTurn({
      sessionId: museSession.id,
      prompt: "second turn on B",
      adapterId: "muse",
      accountId: idB,
      model: "Muse Web",
      permissionMode: "plan",
    });
    assert.equal(museCalls.length, 2);
    assert.equal(museCalls[1].externalSessionId ?? null, null);
    assert.match(museCalls[1].prompt, /CONVERSATION CONTEXT HANDOVER/i);
    assert.doesNotMatch(museCalls[1].prompt, new RegExp(secretVal));
    assert.equal(env.repo.getSession(museSession.id).externalSessionAccountId, idB);

    // 3. Explicit missing account ID fails with MUSE_ACCOUNT_NOT_FOUND
    const errs = [];
    sm.subscribe((ev) => {
      if (ev.type === "turn_error" || ev.type === "turn_done" || ev.type === "error") errs.push(ev);
    });
    await sm.runTurn({
      sessionId: museSession.id,
      prompt: "should fail",
      adapterId: "muse",
      accountId: "acc_deleted_missing",
      model: "Muse Web",
      permissionMode: "plan",
    });
    assert.ok(errs.some((e) => JSON.stringify(e).includes("MUSE_ACCOUNT_NOT_FOUND")));
    assert.equal(museCalls.length, 2);

    // 4. THREAD_NOT_FOUND triggers single handover retry on fresh thread (and re-includes workspace skills context)
    failThreadOnce = true;
    await sm.runTurn({
      sessionId: museSession.id,
      prompt: "resume after vanished thread /test-fixture-skill",
      adapterId: "muse",
      accountId: idB,
      model: "Muse Web",
      permissionMode: "plan",
    });
    assert.equal(museCalls.length, 4);
    assert.ok(museCalls[2].externalSessionId);
    assert.match(museCalls[2].prompt, /\[ACTIVATED SKILLS/i);
    assert.equal(museCalls[3].externalSessionId ?? null, null);
    assert.match(museCalls[3].prompt, /EXPIRED THREAD/i);
    assert.match(museCalls[3].prompt, /\[WORKSPACE SKILLS & RULES\]/i);
    assert.match(museCalls[3].prompt, /\[ACTIVATED SKILLS/i);

    // 5. M7: Removing all mandatory rules notifies existing Muse thread to drop old rules
    fs.rmSync(mandatoryRulePath, { force: true });
    await sm.runTurn({
      sessionId: museSession.id,
      prompt: "rules removed check",
      adapterId: "muse",
      accountId: idB,
      model: "Muse Web",
      permissionMode: "plan",
    });
    assert.equal(museCalls.length, 5);
    assert.match(museCalls[4].prompt, /\[MANDATORY RULES UPDATE\]/);

    // 6. Round-5: Turn 1 sends mandatory rule A from a capped scan (>50 rules);
    // Turn 2 scans cleanly after deleting all rules -> must emit [MANDATORY RULES UPDATE];
    // Turn 3 stays empty -> must NOT repeat [MANDATORY RULES UPDATE].
    const museSession2 = env.repo.createSession({
      kind: "project",
      projectId: project.id,
      workDir: path.join(env.root, "work"),
      isScratch: true,
      nodeId: "test-node",
      title: "Muse Partial Rules",
      adapterId: "muse",
      accountId: idB,
      model: "Muse Web",
      permissionMode: "plan",
    });
    const partialRulePath = path.join(agentsDir, "rules", "00-partial-rule.md");
    fs.writeFileSync(
      partialRulePath,
      "---\ntrigger: always_on\ndescription: Partial A\n---\nPARTIAL_MANDATORY_RULE_A",
      "utf8",
    );
    const extraRulePaths = [];
    for (let i = 0; i < 55; i += 1) {
      const p = path.join(agentsDir, "rules", `zz-extra-${String(i).padStart(2, "0")}.md`);
      fs.writeFileSync(p, `---\ndescription: Extra ${i}\n---\nExtra rule ${i}`, "utf8");
      extraRulePaths.push(p);
    }
    await sm.runTurn({
      sessionId: museSession2.id,
      prompt: "turn A partial capped rules",
      adapterId: "muse",
      accountId: idB,
      model: "Muse Web",
      permissionMode: "plan",
    });
    assert.equal(museCalls.length, 6);
    assert.match(museCalls[5].prompt, /PARTIAL_MANDATORY_RULE_A/);

    fs.rmSync(partialRulePath, { force: true });
    for (const p of extraRulePaths) fs.rmSync(p, { force: true });
    await sm.runTurn({
      sessionId: museSession2.id,
      prompt: "turn B complete scan after removing all rules",
      adapterId: "muse",
      accountId: idB,
      model: "Muse Web",
      permissionMode: "plan",
    });
    assert.equal(museCalls.length, 7);
    assert.ok(museCalls[6].externalSessionId);
    assert.match(museCalls[6].prompt, /\[MANDATORY RULES UPDATE\]/);

    await sm.runTurn({
      sessionId: museSession2.id,
      prompt: "turn C complete scan still empty",
      adapterId: "muse",
      accountId: idB,
      model: "Muse Web",
      permissionMode: "plan",
    });
    assert.equal(museCalls.length, 8);
    assert.equal(museCalls[7].externalSessionId, `thread-${idB}-7`);
    assert.doesNotMatch(museCalls[7].prompt, /\[MANDATORY RULES UPDATE\]/);
  } finally {
    if (prevAgentsDir === undefined) delete process.env.STUDIO_AGENTS_DIR;
    else process.env.STUDIO_AGENTS_DIR = prevAgentsDir;
    await sm.abortAllAndShutdown();
    await museService.closeAll();
    fs.rmSync(cfgDir, { recursive: true, force: true });
    await env.cleanup();
  }
});
