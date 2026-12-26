import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { reconcileOrder } from "../../dist/config.js";
import { AdapterRegistry } from "@studio/adapters";
import { Hono } from "hono";
import { AgentSessionManager } from "../../dist/agent/sessions.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { registerProjectRoutes } from "../../dist/routes/projects.js";
import { registerSessionRoutes } from "../../dist/routes/sessions.js";

test("Project default_adapter & default_thinking_level persist in DB v18 and resolve Project > Node > Global in POST /api/sessions", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-default-model-test-"));
  const dbPath = path.join(tmpRoot, "studio.db");
  const db = openStudioDatabase(dbPath);
  const versionRow = db.prepare("PRAGMA user_version").get();
  assert.equal(Number(versionRow.user_version), 24);

  const repo = new StudioRepository(db);
  const registry = new AdapterRegistry({
    maxConcurrentAgents: 2,
    opencode: { serverUrl: "" },
    acp: { command: "" },
  });
  const sessionManager = new AgentSessionManager(registry, repo);

  const config = {
    tokenPlanApiKey: "",
    providerOrder: ["agy-acp", "muse"],
    enabledModelsByProvider: { "agy-acp": ["gemini-4-neon"] },
    defaultThinkingLevel: "xhigh",
    nodeOverrides: {
      "node-win": {
        defaultAdapter: "codex-openai",
        defaultModel: "gpt-5.4",
        defaultThinkingLevel: "high",
      },
    },
  };
  reconcileOrder(config);

  const app = new Hono();
  const deps = {
    config,
    repo,
    sfClient: {
      getNode: async (id) => ({ id, name: id }),
      fsRequest: async () => ({ ok: true, entries: [] }),
    },
    agyManager: {
      getDefaultHubAccountId: () => "agy-default",
      getCachedDefaultModel: () => "gemini-4-neon",
    },
    codexOpenAiService: {
      getDefaultAccountId: () => "codex-default",
      getCachedDefaultModel: () => "gpt-5.4",
    },
    sessionManager,
    logStore: {
      getSessionContextStats: () => null,
      deleteSessionLogs: () => {},
    },
    modelCatalog: { getModels: async () => ({ models: [] }) },
  };
  registerProjectRoutes(app, deps);
  registerSessionRoutes(app, deps);

  try {
    // 1. Conversation on node without override inherits Global (agy-acp + gemini-4-neon + xhigh)
    const convGlobalRes = await app.request("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "conversation", nodeId: "node-linux" }),
    });
    assert.equal(convGlobalRes.status, 201);
    const convGlobal = (await convGlobalRes.json()).session;
    assert.equal(convGlobal.adapterId, "agy-acp");
    assert.equal(convGlobal.accountId, "agy-default");
    assert.equal(convGlobal.model, "gemini-4-neon");
    assert.equal(convGlobal.thinkingLevel, "xhigh");

    // 2. Conversation on node with override uses Node override (codex-openai + gpt-5.4 + high)
    const convNodeRes = await app.request("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "conversation", nodeId: "node-win" }),
    });
    assert.equal(convNodeRes.status, 201);
    const convNode = (await convNodeRes.json()).session;
    assert.equal(convNode.adapterId, "codex-openai");
    assert.equal(convNode.accountId, "codex-default");
    assert.equal(convNode.model, "gpt-5.4");
    assert.equal(convNode.thinkingLevel, "high");

    // 3. Project with custom override wins over Node & Global, and clears cleanly on Inherit
    const proj = repo.createProject({ path: "repo/app", name: "App", nodeId: "node-win" });
    const patchRes = await app.request(`/api/projects/${proj.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        defaultAdapter: "codex",
        defaultModel: "deepseek-v4.1-flash",
        defaultThinkingLevel: null,
      }),
    });
    assert.equal(patchRes.status, 200);
    const patchedProj = (await patchRes.json()).project;
    assert.equal(patchedProj.defaultAdapter, "codex");
    assert.equal(patchedProj.defaultModel, "deepseek-v4.1-flash");
    assert.equal(patchedProj.defaultThinkingLevel, null);

    const projSessRes = await app.request("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "project", projectId: proj.id }),
    });
    assert.equal(projSessRes.status, 201);
    const projSess = (await projSessRes.json()).session;
    assert.equal(projSess.adapterId, "codex");
    assert.equal(projSess.model, "deepseek-v4.1-flash");
    assert.equal(projSess.thinkingLevel, undefined);

    // 4. Clearing project defaultModel also clears defaultAdapter & defaultThinkingLevel
    const clearRes = await app.request(`/api/projects/${proj.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ defaultModel: null }),
    });
    assert.equal(clearRes.status, 200);
    const clearedProj = (await clearRes.json()).project;
    assert.equal(clearedProj.defaultAdapter, null);
    assert.equal(clearedProj.defaultModel, null);
    assert.equal(clearedProj.defaultThinkingLevel, null);

    // 5. Explicit adapterId differing from Global never mixes Token Plan model into agy-acp or vice versa
    const explicitTokenPlanRes = await app.request("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "conversation", nodeId: "node-linux", adapterId: "codex" }),
    });
    assert.equal(explicitTokenPlanRes.status, 201);
    const explicitTokenPlan = (await explicitTokenPlanRes.json()).session;
    assert.equal(explicitTokenPlan.adapterId, "codex");
    assert.equal(explicitTokenPlan.model, "glm-5.3");
    assert.equal(explicitTokenPlan.thinkingLevel, undefined);
  } finally {
    await sessionManager.abortAllAndShutdown();
    closeStudioDatabase(db);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("POST/PATCH /api/sessions resolves default Muse accountId and rejects missing explicit Muse accountId with 400", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-muse-default-"));
  const db = openStudioDatabase(path.join(tmpRoot, "studio.db"));
  const repo = new StudioRepository(db);
  const registry = new AdapterRegistry({
    maxConcurrentAgents: 2,
    opencode: { serverUrl: "" },
    acp: { command: "" },
  });
  const sessionManager = new AgentSessionManager(registry, repo);
  const app = new Hono();
  const deps = {
    config: { tokenPlanApiKey: "", defaultAdapter: "muse", defaultModel: "Muse Web" },
    repo,
    sfClient: { getNode: async (id) => ({ id, name: id }), fsRequest: async () => ({ ok: true, entries: [] }) },
    museService: {
      getDefaultAccountId: () => "acc_muse_1",
      hasAccount: (id) => id === "acc_muse_1" || id === "acc_muse_2",
    },
    sessionManager,
    logStore: { getSessionContextStats: () => null, deleteSessionLogs: () => {} },
    modelCatalog: { getModels: async () => ({ models: [] }) },
  };
  registerProjectRoutes(app, deps);
  registerSessionRoutes(app, deps);

  try {
    const okRes = await app.request("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "conversation", nodeId: "node-1", adapterId: "muse" }),
    });
    assert.equal(okRes.status, 201);
    const created = (await okRes.json()).session;
    assert.equal(created.adapterId, "muse");
    assert.equal(created.accountId, "acc_muse_1");

    const badPost = await app.request("/api/sessions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "conversation",
        nodeId: "node-1",
        adapterId: "muse",
        accountId: "acc_missing",
      }),
    });
    assert.equal(badPost.status, 400);
    assert.match((await badPost.json()).error, /MUSE_ACCOUNT_NOT_FOUND/);

    const badPatch = await app.request(`/api/sessions/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: "acc_missing" }),
    });
    assert.equal(badPatch.status, 400);
    assert.match((await badPatch.json()).error, /MUSE_ACCOUNT_NOT_FOUND/);

    const okPatch = await app.request(`/api/sessions/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: "acc_muse_2" }),
    });
    assert.equal(okPatch.status, 200);
    assert.equal((await okPatch.json()).session.accountId, "acc_muse_2");
  } finally {
    await sessionManager.abortAllAndShutdown();
    closeStudioDatabase(db);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
