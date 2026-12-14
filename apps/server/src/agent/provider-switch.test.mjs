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
import { registerSessionRoutes } from "../../dist/routes/sessions.js";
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
    cleanup() {
      closeStudioDatabase(db);
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

test("DB migration v19 adds external session owner columns idempotently", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-v19-mig-"));
  const dbPath = path.join(root, "studio.db");
  try {
    const db = openStudioDatabase(dbPath);
    const v = db.prepare("PRAGMA user_version").get();
    assert.equal(Number(v.user_version), 19);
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
    assert.equal(Number(v2.user_version), 19);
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
    env.cleanup();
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
    env.cleanup();
  }
});

test("PATCH /api/sessions/:id allows cross-provider switch when idle and rejects with 409 while active", async () => {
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
        enrichSessionSummary: (s) => s,
        broadcastEvent: () => {},
      },
      logStore: { getSessionContextStats: () => null },
      modelCatalog: { list: () => [] },
    });

    // While active -> 409
    active = true;
    const res409 = await app.request(`/api/sessions/${env.session.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ adapterId: "codex", model: "glm-5.3" }),
    });
    assert.equal(res409.status, 409);

    // While idle -> 200, normalizes permissionMode & thinkingLevel, preserves externalSessionId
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

    // Codex account switch while active -> 409
    active = true;
    const resAcc409 = await app.request(`/api/sessions/${env.session.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: "codex-acc-2" }),
    });
    assert.equal(resAcc409.status, 409);
  } finally {
    env.cleanup();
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

    // Switch to codex-openai: emits onExternalSessionId, then throws mid-turn
    env.nextBehavior["codex-openai"] = async (opts) => {
      opts.onExternalSessionId?.("openai-partial-1");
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
    env.cleanup();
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
    env.cleanup();
  }
});
