import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AdapterRegistry, ProviderConcurrencyPool } from "@studio/adapters";
import { Hono } from "hono";
import { AgentSessionManager } from "../../dist/agent/sessions.js";
import { invalidateStoredConfigCache, reconcileOrder } from "../../dist/config.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { registerMetaRoutes } from "../../dist/routes/meta.js";

test("legacy defaults precede pins once, then order and model availability win", () => {
  const models = ["old", "pin", "main", "other"].map(id => ({ id, label: id }));
  const config = {
    providerOrder: ["muse", "codex-openai", "codex"],
    openAiCompat: {
      defaultProfileId: "primary",
      profiles: ["third", "secondary", "primary"].map(id => ({
        id, label: id, models: models.slice(), enabledModels: models.map(m => m.id),
        baseUrl: "https://example.com", apiKey: "",
      })),
    },
  };
  const legacy = {
    defaultAdapter: "codex", defaultModel: "main",
    pinnedModelsByProvider: { codex: { accountId: "secondary", model: "pin" } },
  };
  reconcileOrder(config, legacy, true);
  reconcileOrder(config, legacy, true);
  assert.deepEqual(config.providerOrder.slice(0, 3), ["codex", "muse", "codex-openai"]);
  assert.deepEqual(config.accountOrderByProvider.codex, ["primary", "secondary", "third"]);
  const primary = config.openAiCompat.profiles[2];
  assert.deepEqual(primary.enabledModels, ["main", "pin", "old", "other"]);
  assert.equal(config.defaultModel, "main");
  primary.enabledModels = ["pin", "old", "other"];
  reconcileOrder(config);
  assert.equal(config.defaultModel, "pin");
  primary.models = primary.models.filter(m => m.id !== "pin");
  reconcileOrder(config);
  assert.equal(config.defaultModel, "old");
  config.accountOrderByProvider.codex = ["third", "primary", "secondary"];
  config.openAiCompat.profiles[0].enabledModels = ["other", "old"];
  reconcileOrder(config);
  assert.deepEqual(config.pinnedModelsByProvider.codex, { model: "other", accountId: "third" });
  assert.equal(config.openAiCompat.defaultProfileId, "third");
  config.providerOrder = ["muse", "codex"];
  reconcileOrder(config);
  assert.equal(config.defaultAdapter, "muse");
  assert.equal(config.defaultModel, "Muse Web");
});

test("ProviderConcurrencyPool isolates providers, drains on setLimits, and handles abort cleanly", async () => {
  const pool = new ProviderConcurrencyPool({
    codex: 1,
    "codex-openai": 2,
    "agy-acp": 2,
    "claude-code": 3,
  });

  const snapshots = [];
  pool.setOnChange((stats) => snapshots.push(stats));

  // Saturate codex (1/1)
  const relCodex1 = await pool.acquire("codex");
  assert.equal(pool.statsFor("codex").active, 1);

  // Queue a 2nd codex request
  let codex2Acquired = false;
  const codex2Promise = pool.acquire("codex").then((rel) => {
    codex2Acquired = true;
    return rel;
  });
  assert.equal(pool.statsFor("codex").queued, 1);

  // codex-openai, agy-acp, and claude-code acquire immediately without being blocked by codex
  const relOpenAi1 = await pool.acquire("codex-openai");
  const relOpenAi2 = await pool.acquire("codex-openai");
  const relAgy1 = await pool.acquire("agy-acp");
  const relClaude1 = await pool.acquire("claude-code");
  assert.equal(codex2Acquired, false);

  const mid = pool.stats();
  assert.equal(mid.active, 5);
  assert.equal(mid.queued, 1);
  assert.equal(mid.max, 8);
  assert.deepEqual(mid.byProvider.codex, { active: 1, queued: 1, max: 1 });
  assert.deepEqual(mid.byProvider["codex-openai"], { active: 2, queued: 0, max: 2 });
  assert.deepEqual(mid.byProvider["agy-acp"], { active: 1, queued: 0, max: 2 });
  assert.deepEqual(mid.byProvider["claude-code"], { active: 1, queued: 0, max: 3 });

  // Aborting a queued waiter on codex-openai does not affect active slots
  const ac = new AbortController();
  const abortedPromise = pool.acquire("codex-openai", ac.signal);
  assert.equal(pool.statsFor("codex-openai").queued, 1);
  ac.abort();
  await assert.rejects(abortedPromise, /Aborted while waiting/);
  assert.equal(pool.statsFor("codex-openai").queued, 0);

  // Raising codex limit via setLimits drains the queued waiter and emits once
  const beforeCount = snapshots.length;
  pool.setLimits({ codex: 2, "agy-acp": 3, "claude-code": 4 });
  assert.equal(snapshots.length, beforeCount + 1);
  const relCodex2 = await codex2Promise;
  assert.equal(codex2Acquired, true);
  assert.equal(pool.statsFor("codex").active, 2);
  assert.equal(pool.statsFor("agy-acp").max, 3);
  assert.equal(pool.statsFor("claude-code").max, 4);

  relCodex1();
  relCodex2();
  relOpenAi1();
  relOpenAi2();
  relAgy1();
  relClaude1();
  assert.equal(pool.stats().active, 0);
  assert.equal(pool.stats().queued, 0);
});

test("PUT /api/settings updates per-provider concurrency limits and GET /api/health reports byProvider", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-concurrency-meta-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = tmpRoot;
  invalidateStoredConfigCache();
  const db = openStudioDatabase(path.join(tmpRoot, "studio.db"));
  const repo = new StudioRepository(db);
  const registry = new AdapterRegistry({
    maxConcurrentAgents: 2,
    providerConcurrencyLimits: { codex: 2, "codex-openai": 4, "agy-acp": 4, "claude-code": 4 },
    opencode: { getServerUrl: () => "http://127.0.0.1:4096" },
    acp: { getCommand: () => ({ command: "qwen", args: ["--acp"] }) },
  });
  const sessionManager = new AgentSessionManager(registry, repo);

  const config = {
    tokenPlanApiKey: "",
    apiKeySource: "none",
    authMode: "token",
    defaultAdapter: "codex",
    defaultModel: "glm-5.3",
    defaultThinkingLevel: null,
    systemPrompt: "",
    maxConcurrentAgents: 2,
    providerConcurrencyLimits: { codex: 2, "codex-openai": 4, "agy-acp": 4, "claude-code": 4 },
    openCodeServerUrl: "http://127.0.0.1:4096",
    acpCommand: "qwen",
    acpArgs: "--acp",
    enabledModels: null,
    enabledModelsByProvider: {
      codex: null,
      "codex-openai": null,
      "agy-acp": null,
      "claude-code": null,
    },
    providerOrder: ["muse", "codex-openai", "agy-acp", "claude-code", "codex"],
    nodeOverrides: {},
    inlineCodeColor: "amber",
    inlineCodeCustomColor: "#cabca5",
    egressProxyUrl: "",
    egressProxySource: "none",
    egressProxyRequired: false,
  };

  const app = new Hono();
  registerMetaRoutes(app, {
    config,
    repo,
    registry,
    modelCatalog: { getModels: async () => ({ models: [] }) },
    sessionManager,
    sfClient: { listNodes: async () => [] },
  });

  try {
    const putRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providerConcurrencyLimits: {
          codex: 1,
          "codex-openai": 3,
          "agy-acp": 5,
          "claude-code": 6,
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = await putRes.json();
    assert.deepEqual(putJson.providerConcurrencyLimits, {
      codex: 1,
      "codex-openai": 3,
      "agy-acp": 5,
      "claude-code": 6,
    });
    assert.equal(putJson.maxConcurrentAgents, 1);

    const healthRes = await app.request("/api/health");
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.concurrency.max, 15);
    assert.deepEqual(healthJson.concurrency.byProvider, {
      codex: { active: 0, queued: 0, max: 1 },
      "codex-openai": { active: 0, queued: 0, max: 3 },
      "agy-acp": { active: 0, queued: 0, max: 5 },
      "claude-code": { active: 0, queued: 0, max: 6 },
    });

    // Per-provider enabledModelsByProvider persistence, validation, and legacy codex sync
    const emptyErrRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabledModelsByProvider: { "claude-code": [] },
      }),
    });
    assert.equal(emptyErrRes.status, 400);

    const saveModelsRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabledModelsByProvider: {
          "claude-code": ["claude-sonnet-5-5", "claude-opus-4-6", "claude-sonnet-5-5"],
          "agy-acp": ["gemini-4-neon"],
          "codex-openai": ["gpt-5.4"],
          codex: ["glm-5.3"],
        },
      }),
    });
    assert.equal(saveModelsRes.status, 200);
    const saveModelsJson = await saveModelsRes.json();
    assert.deepEqual(saveModelsJson.enabledModelsByProvider, {
      codex: ["glm-5.3"],
      "codex-openai": ["gpt-5.4"],
      "agy-acp": ["gemini-4-neon"],
      "claude-code": ["claude-sonnet-5-5", "claude-opus-4-6"],
    });
    assert.deepEqual(saveModelsJson.enabledModels, ["glm-5.3"]);

    const getSettingsJson = await (await app.request("/api/settings")).json();
    assert.deepEqual(getSettingsJson.enabledModelsByProvider, saveModelsJson.enabledModelsByProvider);
    const getModelsJson = await (await app.request("/api/models")).json();
    assert.deepEqual(getModelsJson.enabledModelsByProvider, saveModelsJson.enabledModelsByProvider);

    // Reset one provider to null and verify legacy enabledModels stays synced
    const resetRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabledModelsByProvider: { "claude-code": null, codex: null },
      }),
    });
    assert.equal(resetRes.status, 200);
    const resetJson = await resetRes.json();
    assert.equal(resetJson.enabledModelsByProvider["claude-code"], null);
    assert.equal(resetJson.enabledModelsByProvider.codex, null);
    assert.equal(resetJson.enabledModels, null);
    assert.deepEqual(resetJson.enabledModelsByProvider["agy-acp"], ["gemini-4-neon"]);

    // Provider display order persistence, normalization (unknown/dup/missing), and reset
    const saveOrderRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        providerOrder: ["unknown-id", "claude-code", "muse", "claude-code"],
      }),
    });
    assert.equal(saveOrderRes.status, 200);
    const saveOrderJson = await saveOrderRes.json();
    assert.deepEqual(saveOrderJson.providerOrder, [
      "claude-code",
      "muse",
      "codex-openai",
      "agy-acp",
      "codex",
    ]);
    const settingsAfterOrder = await (await app.request("/api/settings")).json();
    assert.deepEqual(settingsAfterOrder.providerOrder, saveOrderJson.providerOrder);
    const healthAfterOrder = await (await app.request("/api/health")).json();
    assert.deepEqual(healthAfterOrder.providerOrder, saveOrderJson.providerOrder);
    const modelsAfterOrder = await (await app.request("/api/models")).json();
    assert.deepEqual(modelsAfterOrder.providerOrder, saveOrderJson.providerOrder);

    const resetOrderRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ providerOrder: null }),
    });
    assert.equal(resetOrderRes.status, 200);
    const resetOrderJson = await resetOrderRes.json();
    assert.deepEqual(resetOrderJson.providerOrder, [
      "muse",
      "codex-openai",
      "agy-acp",
      "claude-code",
      "codex",
    ]);

    // Per-provider accountOrderByProvider persistence, dedup/trim, partial update, per-provider & global reset
    const saveAccOrderRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accountOrderByProvider: {
          "agy-acp": [" acc-2 ", "acc-1", "acc-2", ""],
          muse: ["m-b", "m-a"],
        },
      }),
    });
    assert.equal(saveAccOrderRes.status, 200);
    const saveAccOrderJson = await saveAccOrderRes.json();
    assert.deepEqual(saveAccOrderJson.accountOrderByProvider, {
      muse: ["m-b", "m-a"],
      "codex-openai": [],
      "agy-acp": ["acc-2", "acc-1"],
      "claude-code": [],
      codex: [],
    });
    const settingsAfterAccOrder = await (await app.request("/api/settings")).json();
    assert.deepEqual(
      settingsAfterAccOrder.accountOrderByProvider,
      saveAccOrderJson.accountOrderByProvider,
    );
    const healthAfterAccOrder = await (await app.request("/api/health")).json();
    assert.deepEqual(
      healthAfterAccOrder.accountOrderByProvider,
      saveAccOrderJson.accountOrderByProvider,
    );
    const modelsAfterAccOrder = await (await app.request("/api/models")).json();
    assert.deepEqual(
      modelsAfterAccOrder.accountOrderByProvider,
      saveAccOrderJson.accountOrderByProvider,
    );

    const partialAccOrderRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accountOrderByProvider: { "claude-code": ["p2", "p1"] },
      }),
    });
    assert.equal(partialAccOrderRes.status, 200);
    const partialAccOrderJson = await partialAccOrderRes.json();
    assert.deepEqual(partialAccOrderJson.accountOrderByProvider, {
      muse: ["m-b", "m-a"],
      "codex-openai": [],
      "agy-acp": ["acc-2", "acc-1"],
      "claude-code": ["p2", "p1"],
      codex: [],
    });

    const resetMuseAccOrderRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accountOrderByProvider: { muse: null },
      }),
    });
    assert.equal(resetMuseAccOrderRes.status, 200);
    const resetMuseAccOrderJson = await resetMuseAccOrderRes.json();
    assert.deepEqual(resetMuseAccOrderJson.accountOrderByProvider, {
      muse: [],
      "codex-openai": [],
      "agy-acp": ["acc-2", "acc-1"],
      "claude-code": ["p2", "p1"],
      codex: [],
    });

    const resetAllAccOrderRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accountOrderByProvider: null }),
    });
    assert.equal(resetAllAccOrderRes.status, 200);
    const resetAllAccOrderJson = await resetAllAccOrderRes.json();
    assert.deepEqual(resetAllAccOrderJson.accountOrderByProvider, {
      muse: [],
      "codex-openai": [],
      "agy-acp": [],
      "claude-code": [],
      codex: [],
    });

    // Legacy pin requests move entries to the head.
    const savePinRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pinnedModelsByProvider: {
          codex: { model: " glm-5.3 ", accountId: " openrouter " },
          "agy-acp": { model: "gemini-4-neon" },
        },
      }),
    });
    assert.equal(savePinRes.status, 200);
    const savePinJson = await savePinRes.json();
    assert.deepEqual(savePinJson.pinnedModelsByProvider, {
      codex: { model: "glm-5.3", accountId: "openrouter" },
      "codex-openai": { model: "gpt-5.4" },
      "agy-acp": { model: "gemini-4-neon" },
      "claude-code": null,
    });

    // Partial update replaces only codex-openai & codex without wiping agy-acp
    const partialPinRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pinnedModelsByProvider: {
          "codex-openai": { model: "gpt-5.4" },
          codex: { model: "qwen4-max-preview", accountId: "alibaba" },
        },
      }),
    });
    assert.equal(partialPinRes.status, 200);
    const partialPinJson = await partialPinRes.json();
    assert.deepEqual(partialPinJson.pinnedModelsByProvider, {
      codex: { model: "qwen4-max-preview", accountId: "alibaba" },
      "codex-openai": { model: "gpt-5.4" },
      "agy-acp": { model: "gemini-4-neon" },
      "claude-code": null,
    });

    const settingsAfterPin = await (await app.request("/api/settings")).json();
    assert.deepEqual(settingsAfterPin.pinnedModelsByProvider, partialPinJson.pinnedModelsByProvider);
    const healthAfterPin = await (await app.request("/api/health")).json();
    assert.deepEqual(healthAfterPin.pinnedModelsByProvider, partialPinJson.pinnedModelsByProvider);
    const modelsAfterPin = await (await app.request("/api/models")).json();
    assert.deepEqual(modelsAfterPin.pinnedModelsByProvider, partialPinJson.pinnedModelsByProvider);

    // A legacy unpin does not clear the first enabled model.
    const unpinRes = await app.request("/api/settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pinnedModelsByProvider: { "agy-acp": null },
      }),
    });
    assert.equal(unpinRes.status, 200);
    const unpinJson = await unpinRes.json();
    assert.deepEqual(unpinJson.pinnedModelsByProvider["agy-acp"], {model:"gemini-4-neon"});
    assert.deepEqual(unpinJson.pinnedModelsByProvider["codex-openai"], { model: "gpt-5.4" });

    const update = async (payload) => {
      const response = await app.request("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const ordered = await update({
      providerOrder: ["codex-openai", "muse"],
      enabledModelsByProvider: { "codex-openai": null },
      accountOrderByProvider: { "codex-openai": ["b", "a"] },
      modelOrderByProvider: { "codex-openai": ["second", "first"] },
    });
    assert.equal(ordered.defaultAdapter, "codex-openai");
    assert.equal(ordered.defaultModel, "second");
    assert.equal(ordered.enabledModelsByProvider["codex-openai"], null);
    assert.deepEqual(ordered.pinnedModelsByProvider["codex-openai"], {
      model: "second", accountId: "b",
    });
    const changed = await update({
      accountOrderByProvider: { "codex-openai": ["a", "b"] },
      enabledModelsByProvider: { "codex-openai": ["first"] },
    });
    assert.equal(changed.defaultModel, "first");
    assert.equal(changed.pinnedModelsByProvider["codex-openai"].accountId, "a");
    const reset = await update({ providerOrder: null });
    assert.equal(reset.defaultAdapter, "muse");
    assert.equal(reset.defaultModel, "Muse Web");
  } finally {
    closeStudioDatabase(db);
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Queued Muse turn emits Muse provider label and 1-slot concurrency limit (not OpenAI Compat)", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-muse-queue-toast-"));
  const db = openStudioDatabase(path.join(tmpRoot, "studio.db"));
  const repo = new StudioRepository(db);
  const registry = new AdapterRegistry({
    maxConcurrentAgents: 3,
    providerConcurrencyLimits: { codex: 3, "codex-openai": 3, "agy-acp": 3, "claude-code": 3 },
    opencode: { getServerUrl: () => "http://127.0.0.1:4096" },
    acp: { getCommand: () => ({ command: "qwen", args: ["--acp"] }) },
  });
  const sessionManager = new AgentSessionManager(registry, repo);
  const mockMuse = {
    resolveAccountIdStrict: (id) => id || "default",
    isConfigured: () => true,
    isBusy: () => true,
    slotStats: () => ({ active: 1, queued: 0, max: 1 }),
    runTurn: async (input) => {
      input.onSlotAcquired?.();
      input.emit({ type: "text_delta", delta: "ok" });
      return { threadId: "t-muse-q" };
    },
  };
  sessionManager.setTaskServices({
    sfClient: {
      fsRequest: async () => ({ id: "1", ok: false, error: "not found" }),
      getNode: async () => null,
    },
    museService: mockMuse,
  });

  try {
    const project = repo.createProject({ name: "demo", path: "demo", nodeId: "node-1" });
    const session = repo.createSession({
      kind: "project",
      projectId: project.id,
      workDir: tmpRoot,
      isScratch: true,
      nodeId: "node-1",
      title: "Muse Queue Toast Test",
      adapterId: "muse",
      accountId: "default",
      model: "Muse Web",
      permissionMode: "plan",
    });

    const events = [];
    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const unsubscribe = sessionManager.subscribe((event) => {
      events.push(event);
      if (event.type === "turn_done" && event.sessionId === session.id) {
        resolveDone();
      }
    });
    try {
      await sessionManager.runTurn({
        sessionId: session.id,
        prompt: "hello",
        adapterId: "muse",
        accountId: "default",
        model: "Muse Web",
        permissionMode: "plan",
        apiKey: "",
      });
      await Promise.race([
        donePromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Timed out waiting for turn_done")), 2000),
        ),
      ]);
    } finally {
      unsubscribe();
    }

    const statusEvent = events.find((e) => e.type === "status" && e.sessionId === session.id);
    assert.ok(statusEvent, "expected a queued status event");
    assert.equal(statusEvent.message, "Queued (Muse concurrency limit 1 reached)...");
    assert.doesNotMatch(statusEvent.message, /OpenAI Compat/);
  } finally {
    closeStudioDatabase(db);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Muse Turn #1 updates auto-title via inline onSessionTitle, preserves manual rename, and allows rename on Turn #2", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-muse-title-"));
  const db = openStudioDatabase(path.join(tmpRoot, "studio.db"));
  const repo = new StudioRepository(db);
  const registry = new AdapterRegistry({
    maxConcurrentAgents: 3,
    providerConcurrencyLimits: { codex: 3, "codex-openai": 3, "agy-acp": 3, "claude-code": 3 },
    opencode: { getServerUrl: () => "http://127.0.0.1:4096" },
    acp: { getCommand: () => ({ command: "qwen", args: ["--acp"] }) },
  });
  const sessionManager = new AgentSessionManager(registry, repo);
  const seenInputs = [];
  let onRunTurnHook = null;
  const mockMuse = {
    getDefaultAccountId: () => "default",
    hasWidgetMcp: () => false,
    hasTodoMcp: () => false,
    hasConversationsMcp: () => false,
    hasTaskMcp: () => false,
    hasExtMcpProxy: () => false,
    resolveAccountIdStrict: (id) => id || "default",
    isConfigured: () => true,
    isBusy: () => false,
    slotStats: () => ({ active: 0, queued: 0, max: 1 }),
    runTurn: async (input) => {
      seenInputs.push({
        sessionId: input.sessionId,
        requestSessionTitle: input.requestSessionTitle,
        hasCallback: typeof input.onSessionTitle === "function",
      });
      input.onSlotAcquired?.();
      if (onRunTurnHook) await onRunTurnHook(input);
      input.emit({ type: "text_delta", delta: "ok" });
      return { threadId: `t-muse-${input.sessionId}` };
    },
  };
  sessionManager.setTaskServices({
    sfClient: {
      fsRequest: async () => ({ id: "1", ok: false, error: "not found" }),
      getNode: async () => null,
    },
    museService: mockMuse,
  });

  const runAndWait = async (sessionId, prompt) => {
    const events = [];
    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const unsubscribe = sessionManager.subscribe((event) => {
      events.push(event);
      if (event.type === "turn_done" && event.sessionId === sessionId) {
        resolveDone();
      }
    });
    try {
      await sessionManager.runTurn({
        sessionId,
        prompt,
        adapterId: "muse",
        accountId: "default",
        model: "Muse Web",
        permissionMode: "plan",
        apiKey: "",
      });
      await Promise.race([
        donePromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Timed out waiting for turn_done")), 2000),
        ),
      ]);
    } finally {
      unsubscribe();
    }
    return events;
  };

  try {
    const project = repo.createProject({ name: "demo", path: "demo", nodeId: "node-1" });
    const session = repo.createSession({
      kind: "project",
      projectId: project.id,
      workDir: tmpRoot,
      isScratch: true,
      nodeId: "node-1",
      title: "New Chat",
      adapterId: "muse",
      accountId: "default",
      model: "Muse Web",
      permissionMode: "plan",
    });

    // Turn #1 sets auto-title from inline callback and broadcasts session_updated
    onRunTurnHook = (input) => {
      input.onSessionTitle?.("Audit giao diện app VPN");
    };
    const events1 = await runAndWait(session.id, "dùng các skill UI để audit giao diện app VPN");
    assert.equal(seenInputs[0].requestSessionTitle, true);
    assert.equal(seenInputs[0].hasCallback, true);
    assert.equal(repo.getSession(session.id).title, "Audit giao diện app VPN");
    assert.ok(
      events1.some(
        (e) =>
          e.type === "session_updated" &&
          e.sessionId === session.id &&
          e.title === "Audit giao diện app VPN",
      ),
    );

    // Turn #2: no inline title request, but studio_set_title can still rename
    onRunTurnHook = (input) => {
      assert.equal(input.onSessionTitle?.("Audit VPN và tinh chỉnh composer"), true);
    };
    await runAndWait(session.id, "làm tiếp đi");
    assert.equal(seenInputs[1].requestSessionTitle, false);
    assert.equal(seenInputs[1].hasCallback, true);
    assert.equal(repo.getSession(session.id).title, "Audit VPN và tinh chỉnh composer");

    // Second session: manual rename & lock mid-turn wins over inline title callback
    const session2 = repo.createSession({
      kind: "project",
      projectId: project.id,
      workDir: tmpRoot,
      isScratch: true,
      nodeId: "node-1",
      title: "New Chat",
      adapterId: "muse",
      accountId: "default",
      model: "Muse Web",
      permissionMode: "plan",
    });
    onRunTurnHook = (input) => {
      repo.updateSession(session2.id, { title: "Custom Name", titleLocked: true });
      input.onSessionTitle?.("Should Not Overwrite");
    };
    await runAndWait(session2.id, "audit app thứ hai");
    assert.equal(seenInputs[2].requestSessionTitle, true);
    assert.equal(repo.getSession(session2.id).title, "Custom Name");
  } finally {
    closeStudioDatabase(db);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Muse auto-title still fires on Turn #2 retry after Turn #1 failed, but protects titled/locked sessions", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-muse-title-retry-"));
  const db = openStudioDatabase(path.join(tmpRoot, "studio.db"));
  const repo = new StudioRepository(db);
  const registry = new AdapterRegistry({
    maxConcurrentAgents: 3,
    providerConcurrencyLimits: { codex: 3, "codex-openai": 3, "agy-acp": 3, "claude-code": 3 },
    opencode: { getServerUrl: () => "http://127.0.0.1:4096" },
    acp: { getCommand: () => ({ command: "qwen", args: ["--acp"] }) },
  });
  const sessionManager = new AgentSessionManager(registry, repo);
  const seenInputs = [];
  let onRunTurnHook = null;
  const mockMuse = {
    getDefaultAccountId: () => "default",
    hasWidgetMcp: () => false,
    hasTodoMcp: () => false,
    hasConversationsMcp: () => false,
    hasTaskMcp: () => false,
    hasExtMcpProxy: () => false,
    resolveAccountIdStrict: (id) => id || "default",
    isConfigured: () => true,
    isBusy: () => false,
    slotStats: () => ({ active: 0, queued: 0, max: 1 }),
    runTurn: async (input) => {
      seenInputs.push({
        sessionId: input.sessionId,
        requestSessionTitle: input.requestSessionTitle,
        hasCallback: typeof input.onSessionTitle === "function",
      });
      input.onSlotAcquired?.();
      if (onRunTurnHook) await onRunTurnHook(input);
      input.emit({ type: "text_delta", delta: "ok" });
      return { threadId: `t-muse-${input.sessionId}` };
    },
  };
  sessionManager.setTaskServices({
    sfClient: {
      fsRequest: async () => ({ id: "1", ok: false, error: "not found" }),
      getNode: async () => null,
    },
    museService: mockMuse,
  });

  const runAndWait = async (sessionId, prompt) => {
    const events = [];
    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const unsubscribe = sessionManager.subscribe((event) => {
      events.push(event);
      if ((event.type === "turn_done" || event.type === "turn_error") && event.sessionId === sessionId) {
        resolveDone();
      }
    });
    try {
      await sessionManager.runTurn({
        sessionId,
        prompt,
        adapterId: "muse",
        accountId: "default",
        model: "Muse Web",
        permissionMode: "plan",
        apiKey: "",
      });
      await Promise.race([
        donePromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Timed out waiting for turn completion")), 2000),
        ),
      ]);
    } finally {
      unsubscribe();
    }
    return events;
  };

  try {
    const project = repo.createProject({ name: "demo", path: "demo", nodeId: "node-1" });
    const makeSession = () =>
      repo.createSession({
        kind: "project",
        projectId: project.id,
        workDir: tmpRoot,
        isScratch: true,
        nodeId: "node-1",
        title: "New Chat",
        adapterId: "muse",
        accountId: "default",
        model: "Muse Web",
        permissionMode: "plan",
      });

    // Case 1: Turn #1 fails (leaves truncated prompt placeholder), Turn #2 retries same prompt -> sets title, Turn #3 skips
    const s1 = makeSession();
    const longPrompt =
      "rà soát lại 1 số chỗ kiểu còn hơi rườm ra về câu chữ trong prj này, thông tin thừa, m xem tinh gọn lại";
    onRunTurnHook = () => {
      throw new Error("Delivery not confirmed");
    };
    await runAndWait(s1.id, longPrompt);
    assert.equal(repo.getSession(s1.id).title, `${longPrompt.slice(0, 60)}…`);

    onRunTurnHook = (input) => {
      assert.equal(input.onSessionTitle?.("Tinh gọn câu chữ project"), true);
    };
    const evRetry = await runAndWait(s1.id, longPrompt);
    const s1RetryIdx = seenInputs.length - 1;
    assert.equal(seenInputs[s1RetryIdx].requestSessionTitle, true);
    assert.equal(seenInputs[s1RetryIdx].hasCallback, true);
    assert.equal(repo.getSession(s1.id).title, "Tinh gọn câu chữ project");
    assert.ok(
      evRetry.some(
        (e) =>
          e.type === "session_updated" &&
          e.sessionId === s1.id &&
          e.title === "Tinh gọn câu chữ project",
      ),
    );

    onRunTurnHook = null;
    await runAndWait(s1.id, "làm tiếp đi");
    assert.equal(seenInputs[seenInputs.length - 1].requestSessionTitle, false);
    assert.equal(seenInputs[seenInputs.length - 1].hasCallback, true);

    // Case 2: Turn #1 fails, Turn #2 retries with slightly edited prompt -> prior placeholder still replaced
    const s2 = makeSession();
    onRunTurnHook = () => {
      throw new Error("Delivery not confirmed");
    };
    await runAndWait(s2.id, "viết test cho transport muse bị lỗi kết nối");
    onRunTurnHook = (input) => {
      assert.equal(input.onSessionTitle?.("Viết test transport Muse"), true);
    };
    await runAndWait(s2.id, "viết test cho muse-chrome-transport.ts");
    assert.equal(seenInputs[seenInputs.length - 1].requestSessionTitle, true);
    assert.equal(seenInputs[seenInputs.length - 1].hasCallback, true);
    assert.equal(repo.getSession(s2.id).title, "Viết test transport Muse");

    // Case 3: Turn #1 already set a real title before throwing -> no auto-title request on Turn #2, explicit rename still allowed
    const s3 = makeSession();
    onRunTurnHook = (input) => {
      assert.equal(input.onSessionTitle?.("Title đã đặt trước khi lỗi"), true);
      throw new Error("Stream dropped late");
    };
    await runAndWait(s3.id, "kiểm tra lỗi stream muộn");
    assert.equal(repo.getSession(s3.id).title, "Title đã đặt trước khi lỗi");

    onRunTurnHook = (input) => {
      assert.equal(input.onSessionTitle?.("Đổi tên chủ động"), true);
    };
    await runAndWait(s3.id, "kiểm tra lỗi stream muộn");
    assert.equal(seenInputs[seenInputs.length - 1].requestSessionTitle, false);
    assert.equal(seenInputs[seenInputs.length - 1].hasCallback, true);
    assert.equal(repo.getSession(s3.id).title, "Đổi tên chủ động");

    // Case 4: User manually renamed & locked after Turn #1 error -> Turn #2 must NOT overwrite
    const s4 = makeSession();
    onRunTurnHook = () => {
      throw new Error("Delivery not confirmed");
    };
    await runAndWait(s4.id, "prompt ban đầu");
    repo.updateSession(s4.id, { title: "Tên tao đặt tay", titleLocked: true });
    onRunTurnHook = (input) => {
      assert.equal(input.onSessionTitle?.("Không được đè tên khóa"), false);
    };
    await runAndWait(s4.id, "prompt ban đầu");
    assert.equal(seenInputs[seenInputs.length - 1].requestSessionTitle, false);
    assert.equal(seenInputs[seenInputs.length - 1].hasCallback, true);
    assert.equal(repo.getSession(s4.id).title, "Tên tao đặt tay");
  } finally {
    closeStudioDatabase(db);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
