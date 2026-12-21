import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { getRequestListener } from "@hono/node-server";
import { CodexAdapter, ProviderConcurrencyPool } from "@studio/adapters";
import { Hono } from "hono";
import { AgentSessionManager, SessionCompactionError } from "../../dist/agent/sessions.js";
import { requestSessionTitle } from "../../dist/agent/title.js";
import {
  initRuntimeConfig,
  invalidateStoredConfigCache,
  loadStoredConfig,
  refreshRuntimeSecretsFromEnv,
} from "../../dist/config.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { LoggerBus } from "../../dist/logging/bus.js";
import { LlmProxyManager } from "../../dist/logging/llm-proxy.js";
import { LogStore } from "../../dist/logging/store.js";
import { ModelCatalogService } from "../../dist/models/catalog.js";
import { OpenAiCompatService } from "../../dist/openai-compat/service.js";
import { registerOpenAiCompatRoutes } from "../../dist/routes/openai-compat.js";
import { registerSessionRoutes } from "../../dist/routes/sessions.js";
import { SubagentManager } from "../../dist/subagents/manager.js";
import { SubagentMcpServer } from "../../dist/subagents/mcp-server.js";
import { ScheduleManager } from "../../dist/tasks/schedule-manager.js";
import { BackgroundTaskManager } from "../../dist/tasks/task-manager.js";
import { TaskMcpServer } from "../../dist/tasks/mcp-server.js";
import { WakeupDispatcher } from "../../dist/tasks/wakeup-dispatcher.js";
import { ensureScratchDir, safeRemoveScratchDir } from "../../dist/workspace/security.js";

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

test("Legacy TOKEN_PLAN_API_KEY in env or config.json does not seed any OpenAI Compat profile automatically", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-oai-mig-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  const prevTokenPlanKey = process.env.TOKEN_PLAN_API_KEY;
  const prevAlibabaKey = process.env.ALIBABA_TOKEN_PLAN_API_KEY;

  try {
    process.env.STUDIO_CONFIG_DIR = tmpRoot;
    process.env.ALIBABA_TOKEN_PLAN_API_KEY = "sk-sp-alibaba-env-ignored";
    process.env.TOKEN_PLAN_API_KEY = "sk-sp-env-secret-no-persist";
    invalidateStoredConfigCache();

    fs.writeFileSync(
      path.join(tmpRoot, "config.json"),
      JSON.stringify(
        {
          tokenPlanApiKey: "sk-sp-legacy-stored-ignored",
          enabledModelsByProvider: {
            codex: ["deepseek-v4.1-flash"],
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const cfg1 = initRuntimeConfig();
    assert.equal("tokenPlanApiKey" in cfg1, false);
    assert.equal("apiKeySource" in cfg1, false);
    assert.equal(cfg1.openAiCompat.hasExplicitProfiles, false);
    assert.equal(cfg1.openAiCompat.profiles?.length, 0);
    assert.equal(cfg1.openAiCompat.apiKey, "");
    assert.equal(cfg1.openAiCompat.apiKeySource, "none");

    const svc = new OpenAiCompatService({
      config: cfg1,
      codexHomeDir: path.join(tmpRoot, "codex-home"),
      profilesRoot: path.join(tmpRoot, "codex-profiles"),
      cacheFilePath: path.join(tmpRoot, "openai-compat-cache.json"),
    });
    assert.equal(svc.isConfigured(), false);
    assert.equal(svc.getProfiles().length, 0);

    refreshRuntimeSecretsFromEnv(cfg1);
    assert.equal("tokenPlanApiKey" in cfg1, false);
    assert.equal(cfg1.openAiCompat.profiles?.length, 0);
  } finally {
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    if (prevTokenPlanKey === undefined) delete process.env.TOKEN_PLAN_API_KEY;
    else process.env.TOKEN_PLAN_API_KEY = prevTokenPlanKey;
    if (prevAlibabaKey === undefined) delete process.env.ALIBABA_TOKEN_PLAN_API_KEY;
    else process.env.ALIBABA_TOKEN_PLAN_API_KEY = prevAlibabaKey;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("OpenAI Compat CRUD, routes, isolated CODEX_HOME, sync-models, origin-change guard, 409 lock, and session invalidation", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-oai-crud-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = tmpRoot;
  invalidateStoredConfigCache();

  const upstreamOr = http.createServer((req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (urlPath === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "openai/gpt-5.4",
              name: "OR GPT-5.4",
              context_length: 400_000,
              architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
              supported_parameters: ["reasoning", "tools"],
              pricing: { prompt: "0.0000025", completion: "0.00001" },
            },
            {
              id: "meta-llama/llama-3.3-70b-instruct",
              name: "Llama 3.3 70B",
              context_length: 131_072,
              architecture: { output_modalities: ["text"] },
              supported_parameters: ["tools"],
              pricing: { prompt: "0.0000001", completion: "0.0000003" },
            },
          ],
        }),
      );
      return;
    }
    if (urlPath === "/v1/key") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { label: "OR Key", limit: 25, limit_remaining: 20, usage: 5 } }));
      return;
    }
    if (urlPath === "/v1/credits") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { total_credits: 100, total_usage: 10 } }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => upstreamOr.listen(0, "127.0.0.1", resolve));
  const orPort = upstreamOr.address().port;

  const upstreamAli = http.createServer((req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (urlPath === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen4-max-preview" }, { id: "deepseek-v4.1-flash" }] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => upstreamAli.listen(0, "127.0.0.1", resolve));
  const aliPort = upstreamAli.address().port;

  let lockedProfileId = null;
  const invalidated = [];

  try {
    const config = initRuntimeConfig();
    const svc = new OpenAiCompatService({
      config,
      codexHomeDir: path.join(tmpRoot, "codex-home"),
      profilesRoot: path.join(tmpRoot, "codex-profiles"),
      cacheFilePath: path.join(tmpRoot, "openai-compat-cache.json"),
    });
    svc.setLifecycleHooks({
      hasActiveTurnForProfile: (id) => id === lockedProfileId,
      onInvalidateProfileSessions: (id) => {
        invalidated.push(id);
        return 1;
      },
    });

    const app = new Hono();
    registerOpenAiCompatRoutes(app, { openAiCompatService: svc });

    // Create OpenRouter profile (POST 201)
    const createOrRes = await app.request("/api/openai-compat/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "openrouter",
        label: "OpenRouter",
        providerId: "openrouter",
        baseUrl: `http://127.0.0.1:${orPort}/v1`,
        apiKey: "sk-or-v1-test-token-1234",
        models: [{ id: "openai/gpt-5.4", label: "GPT-5.4", supportsReasoningEffort: true }],
        defaultModel: "openai/gpt-5.4",
      }),
    });
    assert.equal(createOrRes.status, 201);
    const orJson = await createOrRes.json();
    assert.equal(orJson.status.defaultProfileId, "openrouter");
    assert.equal(orJson.status.profiles.length, 1);
    assert.equal("tokenPlanApiKey" in config, false);

    // Create Alibaba profile (POST 201) on distinct origin
    const createAliRes = await app.request("/api/openai-compat/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "alibaba-2",
        label: "Alibaba Backup",
        providerId: "alibaba",
        baseUrl: `http://127.0.0.1:${aliPort}/v1`,
        apiKey: "sk-sp-backup-5678",
      }),
    });
    assert.equal(createAliRes.status, 201);

    // Reject path traversal & reserved 'default' create IDs
    for (const badId of ["../evil", "default"]) {
      const badRes = await app.request("/api/openai-compat/profiles", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: badId,
          label: "Bad",
          baseUrl: `http://127.0.0.1:${aliPort}/v1`,
          apiKey: "sk-bad",
        }),
      });
      assert.equal(badRes.status, 400);
    }

    // Isolated CODEX_HOME directories
    const defaultDir = svc.resolveProfileConfigDir("default");
    const orDir = svc.resolveProfileConfigDir("openrouter");
    const aliDir = svc.resolveProfileConfigDir("alibaba-2");
    assert.notEqual(orDir, aliDir);
    assert.notEqual(orDir, defaultDir);
    assert.ok(fs.existsSync(orDir));
    assert.ok(fs.existsSync(aliDir));

    // Sync models from OpenRouter upstream
    const syncRes = await app.request("/api/openai-compat/profiles/openrouter/sync-models", {
      method: "POST",
    });
    assert.equal(syncRes.status, 200);
    const syncJson = await syncRes.json();
    assert.equal(syncJson.fetchedCount, 2);
    const syncedOr = syncJson.status.profiles.find((p) => p.id === "openrouter");
    assert.equal(
      syncedOr?.models.find((m) => m.id === "meta-llama/llama-3.3-70b-instruct")
        ?.supportsReasoningEffort,
      false,
    );

    // Fetch quotas for all profiles
    const quotaAllRes = await app.request("/api/openai-compat/quota?refresh=1&all=1");
    assert.equal(quotaAllRes.status, 200);
    const quotaAllJson = await quotaAllRes.json();
    assert.equal(Object.keys(quotaAllJson.quotas).length, 2);
    assert.equal(quotaAllJson.quotas.openrouter?.available, true);
    assert.equal(quotaAllJson.quotas.openrouter?.remainingUsd, 20);
    assert.equal(quotaAllJson.quotas["alibaba-2"]?.unsupported, true);

    // Set default profile
    const setDefRes = await app.request("/api/openai-compat/profiles/default", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId: "alibaba-2" }),
    });
    assert.equal(setDefRes.status, 200);
    assert.equal((await setDefRes.json()).status.defaultProfileId, "alibaba-2");

    // Origin change without new apiKey must return 400
    const badOriginRes = await app.request("/api/openai-compat/profiles/openrouter", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: "https://api.openai.com/v1" }),
    });
    assert.equal(badOriginRes.status, 400);

    // Clearing baseUrl on PUT/PATCH cannot bypass origin-change guard
    const emptyBaseRes = await app.request("/api/openai-compat/profiles/openrouter", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: "" }),
    });
    assert.equal(emptyBaseRes.status, 400);

    // Active turn returns 409 on credential update & delete
    lockedProfileId = "alibaba-2";
    const lockPutRes = await app.request("/api/openai-compat/profiles/alibaba-2", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiKey: "sk-sp-rotated" }),
    });
    assert.equal(lockPutRes.status, 409);
    const lockDelRes = await app.request("/api/openai-compat/profiles/alibaba-2", {
      method: "DELETE",
    });
    assert.equal(lockDelRes.status, 409);
    lockedProfileId = null;

    // Origin change WITH new apiKey to unknown host resets providerId -> "custom" & invalidates sessions
    const validOriginSwitch = await app.request("/api/openai-compat/profiles/alibaba-2", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: `http://localhost:${orPort}/v1`,
        apiKey: "sk-custom-new-1234",
      }),
    });
    assert.equal(validOriginSwitch.status, 200);
    const updatedAli = (await validOriginSwitch.json()).status.profiles.find(
      (p) => p.id === "alibaba-2",
    );
    assert.equal(updatedAli?.providerId, "custom");
    assert.deepEqual(invalidated, ["alibaba-2"]);

    // Delete cleanly when idle
    const delRes = await app.request("/api/openai-compat/profiles/alibaba-2", {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);
    assert.equal((await delRes.json()).status.profiles.length, 1);
    assert.equal("tokenPlanApiKey" in config, false);
  } finally {
    await new Promise((r) => upstreamOr.close(r));
    await new Promise((r) => upstreamAli.close(r));
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("LlmProxyManager forwards OpenAI compat headers & CodexAdapter strips secrets, writes CODEX_HOME, and skips pre-aborted runs", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-oai-proxy-codex-"));
  const store = new LogStore({ logsDir: tmp });
  const bus = new LoggerBus(store);
  const captured = [];

  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      captured.push({ url: req.url, headers: req.headers, body: raw });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "resp_1",
          object: "response",
          output: [],
          usage: { input_tokens: 12, output_tokens: 4 },
        }),
      );
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  let proxyManager;
  const app = new Hono();
  app.all("/llm-proxy/*", (c) => proxyManager.handleProxyRequest(c));
  const proxyServer = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const proxyPort = proxyServer.address().port;

  proxyManager = new LlmProxyManager({
    port: proxyPort,
    store,
    bus,
    redactContext: { getExactSecrets: () => [] },
  });

  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const capturedLog = path.join(tmp, "codex-cli-runs.json");
  const fakeCodex = path.join(binDir, "codex");
  fs.writeFileSync(
    fakeCodex,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("codex 0.1.0-test");
  process.exit(0);
}
const outPath = ${JSON.stringify(capturedLog)};
const existing = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, "utf8")) : [];
existing.push({
  args,
  codexHome: process.env.CODEX_HOME,
  tokenStudioCodexKey: process.env.TOKEN_STUDIO_CODEX_KEY,
  hasStudioSecret: Object.prototype.hasOwnProperty.call(process.env, "STUDIO_TEST_SECRET"),
  hasTokenPlanKey: Object.prototype.hasOwnProperty.call(process.env, "TOKEN_PLAN_API_KEY"),
  hasOpenAiKey: Object.prototype.hasOwnProperty.call(process.env, "OPENAI_API_KEY"),
});
fs.writeFileSync(outPath, JSON.stringify(existing));
console.log(JSON.stringify({ type: "thread.started", thread_id: "codex-th-1" }));
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } }));
`,
    { mode: 0o755 },
  );

  const prevPath = process.env.PATH;
  const prevStudioSecret = process.env.STUDIO_TEST_SECRET;
  const prevTokenPlanKey = process.env.TOKEN_PLAN_API_KEY;
  const prevOpenAiKey = process.env.OPENAI_API_KEY;

  try {
    // 1. Proxy routes /llm-proxy/openai/v1/* to dynamic upstreamBaseUrl and injects extraHeaders
    const ac = new AbortController();
    const cfg = proxyManager.issueTurnProxyConfig({
      sessionId: "s-oai-1",
      turnId: "t-oai-1",
      traceId: "tr-oai-1",
      adapterId: "codex",
      realApiKey: "sk-or-test-key",
      providerId: "openrouter",
      profileId: "openrouter-prof",
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      extraHeaders: {
        "http-referer": "https://token-studio.local",
        "x-title": "K Studio",
      },
      nightDiscountEnabled: false,
      turnAbortSignal: ac.signal,
    });
    const res = await fetch(`${cfg.openaiBaseUrl}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg.ephemeralToken}`,
      },
      body: JSON.stringify({ model: "openai/gpt-5.4", stream: false, input: "hi" }),
    });
    assert.equal(res.status, 200);
    await res.text();
    proxyManager.releaseTurnProxyConfig(cfg.ephemeralToken);
    assert.equal(captured[0].url, "/v1/responses");
    assert.equal(captured[0].headers["http-referer"], "https://token-studio.local");
    assert.equal(captured[0].headers["x-title"], "K Studio");
    assert.equal(captured[0].headers.authorization, "Bearer sk-or-test-key");
    const oaiLogs = store.listLlmRequests({ turnId: "t-oai-1", limit: 5 });
    assert.equal(oaiLogs.length, 1);
    assert.equal(oaiLogs[0].providerId, "openrouter");
    assert.equal(oaiLogs[0].profileId, "openrouter-prof");
    assert.equal(oaiLogs[0].upstreamOrigin, `http://127.0.0.1:${upstreamPort}`);
    assert.equal(oaiLogs[0].authHeaderMode, undefined);

    // 2. CodexAdapter isolates CODEX_HOME, strips Hub/provider env secrets, and writes config.toml
    process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`;
    process.env.STUDIO_TEST_SECRET = "hub-secret-must-strip";
    process.env.TOKEN_PLAN_API_KEY = "env-sp-must-strip";
    process.env.OPENAI_API_KEY = "env-oai-must-strip";

    const profileCodexHome = path.join(tmp, "profile-or-home");
    const workDir = path.join(tmp, "work");
    fs.mkdirSync(workDir, { recursive: true });
    const adapter = new CodexAdapter();

    await adapter.runTurn(
      {
        sessionId: "s-oai-1",
        turnId: "t-codex-1",
        prompt: "hi codex",
        workspaceRoot: workDir,
        model: "openai/gpt-5.4",
        apiKey: "should-not-override-proxy",
        permissionMode: "acceptEdits",
        openaiCompatConfig: {
          profileId: "openrouter",
          baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
          apiKey: "real-secret",
          configDir: profileCodexHome,
          webSearch: false,
          models: [
            {
              id: "openai/gpt-5.4",
              label: "GPT-5.4",
              supportsReasoningEffort: true,
              thinkingLevels: [{ value: "medium", name: "Medium" }],
              defaultThinkingLevel: "medium",
            },
          ],
        },
        proxyConfig: cfg,
      },
      () => {},
      new AbortController().signal,
    );

    const cliRuns = JSON.parse(fs.readFileSync(capturedLog, "utf8"));
    assert.equal(cliRuns.length, 1);
    assert.equal(cliRuns[0].codexHome, profileCodexHome);
    assert.equal(cliRuns[0].tokenStudioCodexKey, cfg.ephemeralToken);
    assert.equal(cliRuns[0].hasStudioSecret, false);
    assert.equal(cliRuns[0].hasTokenPlanKey, false);
    assert.equal(cliRuns[0].hasOpenAiKey, false);

    const toml = fs.readFileSync(path.join(profileCodexHome, "config.toml"), "utf8");
    assert.ok(toml.includes('web_search = "disabled"'));
    assert.ok(toml.includes('env_key = "TOKEN_STUDIO_CODEX_KEY"'));

    // 3. Pre-aborted signal returns immediately without spawning fake codex or creating CODEX_HOME
    const preAbortConfigDir = path.join(tmp, "pre-abort-codex-home");
    const preAc = new AbortController();
    preAc.abort();
    const abortRes = await adapter.runTurn(
      {
        sessionId: "s-oai-abort",
        turnId: "t-codex-abort",
        prompt: "never run",
        workspaceRoot: workDir,
        model: "openai/gpt-5.4",
        apiKey: "real-secret",
        permissionMode: "acceptEdits",
        openaiCompatConfig: {
          profileId: "openrouter",
          baseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
          apiKey: "real-secret",
          configDir: preAbortConfigDir,
        },
      },
      () => {},
      preAc.signal,
    );
    assert.equal(abortRes.aborted, true);
    assert.equal(fs.existsSync(preAbortConfigDir), false);
    assert.equal(JSON.parse(fs.readFileSync(capturedLog, "utf8")).length, 1);
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevStudioSecret === undefined) delete process.env.STUDIO_TEST_SECRET;
    else process.env.STUDIO_TEST_SECRET = prevStudioSecret;
    if (prevTokenPlanKey === undefined) delete process.env.TOKEN_PLAN_API_KEY;
    else process.env.TOKEN_PLAN_API_KEY = prevTokenPlanKey;
    if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAiKey;
    await new Promise((r) => proxyServer.close(r));
    await new Promise((r) => upstream.close(r));
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DB v22 migration, legacy Codex handover ('default'), mid-turn PATCH switch + queue follows session prefs, post-abort suppression, and subagent resolution", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-oai-integ-"));
  const dbPath = path.join(root, "studio.db");
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = root;
  invalidateStoredConfigCache();

  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const legacyScratchDir = ensureScratchDir("legacy-codex");
  const createdSubIds = [];

  // 1. Seed a v21 DB row with legacy codex external_session_id and NULL external_session_account_id
  let db = openStudioDatabase(dbPath);
  db.exec(`
    INSERT INTO sessions (
      id, kind, project_id, work_dir, is_scratch, node_id, title,
      adapter_id, account_id, model, thinking_level, permission_mode,
      external_session_id, external_session_adapter_id, external_session_account_id,
      pinned, archived, created_at, updated_at, last_message_at
    ) VALUES (
      'legacy-codex', 'conversation', NULL, '${legacyScratchDir.replace(/'/g, "''")}', 1, 'node-1', 'Legacy Codex',
      'codex', NULL, 'qwen4-max-preview', 'medium', 'acceptEdits',
      'codex-ext-legacy', 'codex', NULL,
      0, 0, 1000, 1000, 1000
    );
    PRAGMA user_version = 21;
  `);
  closeStudioDatabase(db);

  db = openStudioDatabase(dbPath);
  assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 22);
  const repo = new StudioRepository(db);
  const migrated = repo.getSession("legacy-codex");
  assert.equal(migrated?.externalSessionAccountId, "default");

  const config = initRuntimeConfig();
  const openAiCompatService = new OpenAiCompatService({
    config,
    codexHomeDir: path.join(root, "codex-home"),
    profilesRoot: path.join(root, "codex-profiles"),
    cacheFilePath: path.join(root, "openai-compat-cache.json"),
  });
  await openAiCompatService.createProfile({
    id: "openrouter",
    label: "OpenRouter",
    providerId: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-test-1234",
    models: [
      {
        id: "openai/gpt-5.4",
        label: "GPT-5.4",
        supportsReasoningEffort: true,
        thinkingLevels: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
        ],
        defaultThinkingLevel: "high",
      },
      {
        id: "meta-llama/llama-3.3-70b-instruct",
        label: "Llama 3.3 70B",
        supportsReasoningEffort: false,
        thinkingLevels: [],
      },
    ],
    defaultModel: "openai/gpt-5.4",
  });
  await openAiCompatService.createProfile({
    id: "alibaba",
    label: "Alibaba",
    providerId: "alibaba",
    baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
    apiKey: "sk-sp-test-5678",
    makeDefault: true,
  });

  repo.createTurn({
    id: "t-codex-prior",
    sessionId: "legacy-codex",
    trigger: "user",
    prompt: "Original codex request",
    adapterId: "codex",
    model: "qwen4-max-preview",
    permissionMode: "acceptEdits",
    status: "running",
    startedAt: 1000,
  });
  repo.finishTurn("t-codex-prior", {
    thinking: "",
    text: "Step 1 done on Alibaba",
    tools: [],
    blocks: [],
    permissions: [],
    status: "completed",
    finishedAt: 1100,
    durationMs: 100,
  });

  const adapterCalls = [];
  let releaseFirstTurn;
  let firstTurnStarted = false;
  let abortTurnStarted = false;
  let emitAfterAbort = null;

  const fakeCodexAdapter = {
    id: "codex",
    displayName: "OpenAI Compat",
    supportsResume: true,
    isAvailable: async () => ({
      id: "codex",
      displayName: "OpenAI Compat",
      available: true,
      supportsResume: true,
    }),
    runTurn: async (opts, emit, signal) => {
      adapterCalls.push({
        sessionId: opts.sessionId,
        prompt: opts.prompt,
        model: opts.model,
        thinkingLevel: opts.thinkingLevel,
        externalSessionId: opts.externalSessionId,
        openaiCompatProfileId: opts.openaiCompatConfig?.profileId,
      });
      if (opts.prompt === "hold-active") {
        firstTurnStarted = true;
        await new Promise((resolve) => {
          releaseFirstTurn = resolve;
        });
      }
      if (opts.prompt === "hold-abort") {
        abortTurnStarted = true;
        emitAfterAbort = emit;
        await new Promise((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", resolve, { once: true });
        });
        // Late chunk emitted after signal aborted must be dropped by AgentSessionManager.adapterEmit
        emit({
          type: "text_delta",
          sessionId: opts.sessionId,
          turnId: opts.turnId,
          delta: "LATE_AFTER_ABORT",
        });
        return { externalSessionId: opts.externalSessionId, aborted: true };
      }
      const extId = opts.externalSessionId ?? `codex-ext-${adapterCalls.length}`;
      opts.onExternalSessionId?.(extId);
      emit({ type: "text_delta", sessionId: opts.sessionId, turnId: opts.turnId, delta: "ok" });
      return { externalSessionId: extId };
    },
  };

  const concurrency = new ProviderConcurrencyPool({ codex: 4 });
  const registry = {
    concurrency,
    semaphore: concurrency.semaphoreFor("codex"),
    get: (id) => {
      if (id === "codex") return fakeCodexAdapter;
      throw new Error(`Unknown adapter: ${id}`);
    },
    listIds: () => ["codex"],
    listStatuses: async () => [await fakeCodexAdapter.isAvailable()],
  };

  const sessionManager = new AgentSessionManager(registry, repo);
  const taskManager = new BackgroundTaskManager({ repo, registry, broadcast: () => {} });
  const scheduleManager = new ScheduleManager({ repo });
  const wakeupDispatcher = new WakeupDispatcher({ repo });
  const taskMcpServer = new TaskMcpServer({
    portProvider: () => 4100,
    taskManager,
    scheduleManager,
    repo,
  });
  const modelCatalog = new ModelCatalogService();
  const subagentManager = new SubagentManager({
    repo,
    sessionHost: {
      isSessionActive: (id) => sessionManager.isSessionActive(id),
      isSessionDeleting: (id) => sessionManager.isSessionDeleting(id),
      getSessionWithLiveState: (id, opts) => sessionManager.getSessionWithLiveState(id, opts),
      runTurn: (p, opts) => sessionManager.runTurn(p, opts),
      abortTurn: (id) => sessionManager.abortTurn(id),
      abortAndWait: (id, ms) => sessionManager.abortAndWait(id, ms),
      pauseQueue: (id) => sessionManager.pauseQueue(id),
      clearQueue: (id) => sessionManager.clearQueue(id),
      enqueueMessage: (p) => sessionManager.enqueueMessage(p),
      sendQueuedNow: (id, msgId, opts) => sessionManager.sendQueuedNow(id, msgId, opts),
      getRuntimeDefaultsSafe: () => sessionManager.getRuntimeDefaultsSafe(),
      broadcast: (ev) => sessionManager.broadcastEvent(ev),
    },
    wakeupDispatcher,
    registry,
    openAiCompatService,
    taskManager,
    scheduleManager,
    modelCatalog,
    config,
  });
  const subagentMcpServer = new SubagentMcpServer({
    portProvider: () => 4100,
    manager: subagentManager,
  });
  sessionManager.setTaskServices({
    taskManager,
    scheduleManager,
    wakeupDispatcher,
    mcpServer: taskMcpServer,
    subagentMcpServer,
    subagentManager,
    openAiCompatService,
  });
  openAiCompatService.setLifecycleHooks({
    hasActiveTurnForProfile: (id) => sessionManager.hasActiveTurnForOpenAiCompatProfile(id),
    onInvalidateProfileSessions: (id) => repo.invalidateExternalSessionsForAccount("codex", id),
  });

  const errors = [];
  const abortSessionDeltas = [];
  sessionManager.subscribe((ev) => {
    if (ev.type === "error") errors.push(ev);
    if (ev.type === "text_delta" && ev.sessionId === "abort-suppress-sess") {
      abortSessionDeltas.push(ev.delta);
    }
  });

  const app = new Hono();
  app.all("/internal/subagent-mcp", (c) => subagentMcpServer.handleRequest(c));
  registerSessionRoutes(app, {
    repo,
    sfClient: { isConfigured: () => false, getNode: async () => null },
    registry,
    modelCatalog,
    sessionManager,
    scheduleManager,
    taskManager,
    wakeupDispatcher,
    taskMcpServer,
    subagentManager,
    subagentMcpServer,
    config,
    openAiCompatService,
    allowedHostSet: new Set(["127.0.0.1"]),
  });

  try {
    // 2. PATCH legacy-codex -> openrouter before turn; must trigger cross-profile handover
    const patchRes = await app.request("/api/sessions/legacy-codex", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: "openrouter", model: "openai/gpt-5.4" }),
    });
    assert.equal(patchRes.status, 200);

    await sessionManager.runTurn(
      {
        sessionId: "legacy-codex",
        prompt: "Next step on OpenRouter",
        adapterId: "codex",
        accountId: "openrouter",
        model: "openai/gpt-5.4",
        permissionMode: "acceptEdits",
      },
      { awaitCompletion: true },
    );
    assert.equal(adapterCalls[0].externalSessionId, undefined);
    assert.equal(adapterCalls[0].openaiCompatProfileId, "openrouter");
    assert.ok(adapterCalls[0].prompt.includes("Original codex request"));

    // 3. Queue follows current session prefs; mid-turn PATCH switch applies to the next (queued) turn
    const activeSess = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir,
      isScratch: true,
      nodeId: "node-1",
      title: "Codex Queue Test",
      adapterId: "codex",
      accountId: "alibaba",
      model: "qwen4-max-preview",
      thinkingLevel: "high",
      permissionMode: "acceptEdits",
    });

    const activeTurnPromise = sessionManager.runTurn(
      {
        sessionId: activeSess.id,
        prompt: "hold-active",
        adapterId: "codex",
        accountId: "alibaba",
        model: "qwen4-max-preview",
        thinkingLevel: "high",
        permissionMode: "acceptEdits",
      },
      { awaitCompletion: true },
    );
    await waitUntil(() => firstTurnStarted);

    sessionManager.enqueueMessage({
      sessionId: activeSess.id,
      prompt: "queued-for-alibaba",
      adapterId: "codex",
      accountId: "alibaba",
      model: "qwen4-max-preview",
      thinkingLevel: "high",
      permissionMode: "acceptEdits",
    });

    // PATCH switching OpenAI Compat profile while active succeeds (applies to the next turn;
    // the in-flight turn keeps its own Alibaba + high snapshot)
    const patchActive = await app.request(`/api/sessions/${activeSess.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: "openrouter" }),
    });
    assert.equal(patchActive.status, 200);
    const patchActiveBody = await patchActive.json();
    assert.equal(patchActiveBody.session.accountId, "openrouter");
    assert.equal(patchActiveBody.session.thinkingLevel, undefined);

    releaseFirstTurn();
    await activeTurnPromise;
    await waitUntil(() => adapterCalls.some((c) => c.prompt.includes("queued-for-alibaba")));
    await waitUntil(() => !sessionManager.isSessionActive(activeSess.id));
    const activeCall = adapterCalls.find((c) => c.prompt === "hold-active");
    assert.equal(activeCall?.openaiCompatProfileId, "alibaba");
    assert.equal(activeCall?.thinkingLevel, "high");
    const queuedCall = adapterCalls.find((c) => c.prompt.includes("queued-for-alibaba"));
    assert.equal(queuedCall?.openaiCompatProfileId, "openrouter");
    assert.equal(queuedCall?.thinkingLevel, undefined);

    // Non-user triggers keep their snapshot: missing profile enqueue fails explicitly
    // with OPENAI_COMPAT_PROFILE_NOT_FOUND
    sessionManager.enqueueMessage({
      sessionId: activeSess.id,
      prompt: "missing-profile-msg",
      adapterId: "codex",
      accountId: "deleted-profile",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
      trigger: "subagent",
    });
    await waitUntil(() => errors.some((e) => e.code === "OPENAI_COMPAT_PROFILE_NOT_FOUND"));

    // 4. Post-abort adapterEmit suppresses late text_delta
    repo.createSession({
      id: "abort-suppress-sess",
      kind: "conversation",
      projectId: null,
      workDir,
      isScratch: true,
      nodeId: "node-1",
      title: "Abort Suppress",
      adapterId: "codex",
      accountId: "alibaba",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
    });
    const abortPromise = sessionManager.runTurn(
      {
        sessionId: "abort-suppress-sess",
        prompt: "hold-abort",
        adapterId: "codex",
        accountId: "alibaba",
        model: "qwen4-max-preview",
        permissionMode: "acceptEdits",
      },
      { awaitCompletion: true },
    );
    await waitUntil(() => abortTurnStarted && emitAfterAbort !== null);
    assert.equal(sessionManager.abortTurn("abort-suppress-sess"), true);
    await abortPromise;
    assert.deepEqual(abortSessionDeltas, []);

    // 5. Subagent multi-profile resolution, aliases, and supportsReasoningEffort enforcement
    const catalogs = await subagentManager.listValidModels({ provider: "codex" });
    const codexCat = catalogs.find((c) => c.adapterId === "codex");
    assert.ok(codexCat);
    assert.equal(codexCat.label, "OpenAI Compat");
    assert.equal(codexCat.accounts?.length, 2);

    const sub1 = await subagentManager.spawnSubagent(
      { sessionId: activeSess.id, turnId: "t-parent", permissionMode: "acceptEdits" },
      {
        role: "Alias Worker",
        prompt: "Inspect OpenRouter profile",
        adapterId: "openrouter-openai",
        model: "openai/gpt-5.4",
        thinkingLevel: "high",
      },
    );
    createdSubIds.push(sub1.subagentId);
    const sub1Sess = repo.getSession(sub1.subagentId);
    assert.equal(sub1Sess?.adapterId, "codex");
    assert.equal(sub1Sess?.accountId, "openrouter");
    assert.equal(sub1Sess?.thinkingLevel, "high");

    await assert.rejects(
      subagentManager.spawnSubagent(
        { sessionId: activeSess.id, turnId: "t-parent", permissionMode: "acceptEdits" },
        {
          role: "NonReasoning Reject",
          prompt: "Should reject effort on Llama",
          adapterId: "codex",
          accountId: "openrouter",
          model: "meta-llama/llama-3.3-70b-instruct",
          thinkingLevel: "high",
        },
      ),
      /does not support reasoning effort/,
    );

    await assert.rejects(
      subagentManager.spawnSubagent(
        { sessionId: activeSess.id, turnId: "t-parent", permissionMode: "acceptEdits" },
        {
          role: "Alias Conflict Reject",
          prompt: "Should reject conflicting alias and explicit profile",
          adapterId: "openai-api",
          accountId: "openrouter",
          model: "meta-llama/llama-3.3-70b-instruct",
        },
      ),
      /conflicts with requested provider alias/,
    );

    const sub2 = await subagentManager.spawnSubagent(
      { sessionId: activeSess.id, turnId: "t-parent", permissionMode: "acceptEdits" },
      {
        role: "Llama Without Effort",
        prompt: "Run Llama without effort",
        adapterId: "codex",
        accountId: "openrouter",
        model: "meta-llama/llama-3.3-70b-instruct",
      },
    );
    createdSubIds.push(sub2.subagentId);
    const sub2Sess = repo.getSession(sub2.subagentId);
    assert.equal(sub2Sess?.adapterId, "codex");
    assert.equal(sub2Sess?.accountId, "openrouter");
    assert.equal(sub2Sess?.thinkingLevel, undefined);
  } finally {
    await Promise.allSettled(createdSubIds.map((id) => sessionManager.abortAndWait(id, 2000)));
    wakeupDispatcher.disposeAll();
    await sessionManager.abortAllAndShutdown(2000);
    for (const id of createdSubIds) safeRemoveScratchDir(id);
    safeRemoveScratchDir("legacy-codex");
    safeRemoveScratchDir("abort-suppress-sess");
    closeStudioDatabase(db);
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Security regressions: no key mirror leak on boot, empty-baseUrl stored-key guard, strict profile compaction, and no-redirect on title/compaction", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-oai-sec-"));
  const dbPath = path.join(root, "studio.db");
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });

  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  const prevTokenPlanKey = process.env.TOKEN_PLAN_API_KEY;
  const prevAlibabaKey = process.env.ALIBABA_TOKEN_PLAN_API_KEY;
  process.env.STUDIO_CONFIG_DIR = root;
  process.env.TOKEN_PLAN_API_KEY = "sk-sp-legacy-ignored";
  delete process.env.ALIBABA_TOKEN_PLAN_API_KEY;
  invalidateStoredConfigCache();

  const primaryHits = [];
  const targetHits = [];

  const targetSrv = http.createServer((req, res) => {
    targetHits.push({ url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "redirected" } }] }));
  });
  await new Promise((resolve) => targetSrv.listen(0, "127.0.0.1", resolve));
  const targetPort = targetSrv.address().port;

  const redirectSrv = http.createServer((_req, res) => {
    res.writeHead(307, { location: `http://127.0.0.1:${targetPort}/v1/chat/completions` });
    res.end();
  });
  await new Promise((resolve) => redirectSrv.listen(0, "127.0.0.1", resolve));
  const redirectPort = redirectSrv.address().port;

  const primarySrv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      primaryHits.push({
        url: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(raw),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "1. Mục tiêu\nOK" } }] }));
    });
  });
  await new Promise((resolve) => primarySrv.listen(0, "127.0.0.1", resolve));
  const primaryPort = primarySrv.address().port;

  let db;
  let sessionManager;

  try {
    // 1. Boot with ONLY an OpenRouter profile (with legacy env key set) -> ignores env key & keeps only OpenRouter profile
    fs.writeFileSync(
      path.join(root, "config.json"),
      JSON.stringify(
        {
          openAiCompat: {
            defaultProfileId: "custom-or",
            profiles: [
              {
                id: "custom-or",
                label: "Custom OR",
                providerId: "openrouter",
                baseUrl: `http://127.0.0.1:${primaryPort}/v1`,
                apiKey: "sk-custom-compact-secret",
                defaultModel: "openai/gpt-5.4",
                models: [{ id: "openai/gpt-5.4", label: "GPT-5.4" }],
              },
            ],
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const config = initRuntimeConfig();
    const openAiCompatService = new OpenAiCompatService({
      config,
      codexHomeDir: path.join(root, "codex-home"),
      profilesRoot: path.join(root, "codex-profiles"),
      cacheFilePath: path.join(root, "openai-compat-cache.json"),
    });
    assert.equal("tokenPlanApiKey" in config, false);
    assert.deepEqual(
      openAiCompatService.getProfiles().map((p) => p.id),
      ["custom-or"],
    );

    // 2. Stored profile with empty baseUrl + stored key cannot set a new origin without a new key
    config.openAiCompat.profiles.push({
      id: "orphan",
      label: "Orphan",
      providerId: "custom",
      baseUrl: "",
      apiKey: "sk-orphan-secret",
      defaultModel: "gpt-5.4",
      models: [{ id: "gpt-5.4", label: "GPT-5.4" }],
    });
    await assert.rejects(
      openAiCompatService.updateProfile("orphan", { baseUrl: "https://api.openai.com/v1" }),
      /API Key mới/,
    );

    await openAiCompatService.createProfile({
      id: "redir-prof",
      label: "Redirect Probe",
      providerId: "custom",
      baseUrl: `http://127.0.0.1:${redirectPort}/v1`,
      apiKey: "sk-redir-secret",
      models: [{ id: "openai/gpt-5.4", label: "GPT-5.4" }],
      defaultModel: "openai/gpt-5.4",
    });

    // 3. Compaction must stay locked to profile credentials & catalog, never fall back to Alibaba, and reject 307 redirects
    db = openStudioDatabase(dbPath);
    const repo = new StudioRepository(db);
    const registry = {
      concurrency: new ProviderConcurrencyPool({ codex: 4 }),
      get() {
        throw new Error("Unused");
      },
      listIds: () => ["codex"],
      listStatuses: async () => [],
    };
    sessionManager = new AgentSessionManager(registry, repo);
    sessionManager.setTaskServices({ openAiCompatService });

    const seedTurn = (sessionId, accountId) => {
      repo.createSession({
        id: sessionId,
        kind: "conversation",
        projectId: null,
        workDir,
        isScratch: true,
        nodeId: "node-1",
        title: `Title ${sessionId}`,
        adapterId: "codex",
        accountId,
        model: "openai/gpt-5.4",
        permissionMode: "acceptEdits",
      });
      const now = Date.now();
      const t = repo.createTurn({
        id: `turn-${sessionId}`,
        sessionId,
        prompt: "Inspect repo",
        adapterId: "codex",
        accountId,
        model: "openai/gpt-5.4",
        permissionMode: "acceptEdits",
        status: "running",
        startedAt: now,
      });
      repo.finishTurn(t.id, {
        thinking: "",
        text: "Done",
        tools: [],
        blocks: [],
        permissions: [],
        status: "completed",
        finishedAt: now + 10,
        durationMs: 10,
      });
    };

    seedTurn("compact-ok", "custom-or");
    seedTurn("compact-missing", "deleted-profile");
    seedTurn("compact-redir", "redir-prof");

    await sessionManager.compactSession({
      sessionId: "compact-ok",
      apiKey: "sk-sp-legacy-alibaba",
      availableModels: ["qwen3.8-flash", "qwen-turbo"],
    });
    assert.equal(primaryHits.length, 1);
    assert.equal(primaryHits[0].auth, "Bearer sk-custom-compact-secret");
    assert.equal(primaryHits[0].body.model, "openai/gpt-5.4");

    await assert.rejects(
      sessionManager.compactSession({
        sessionId: "compact-missing",
        apiKey: "sk-sp-legacy-alibaba",
      }),
      (err) => err instanceof SessionCompactionError && err.status === 400,
    );

    await assert.rejects(
      sessionManager.compactSession({
        sessionId: "compact-redir",
        apiKey: "",
      }),
      (err) => err instanceof SessionCompactionError && err.status === 502,
    );
    assert.equal(targetHits.length, 0);

    // 4. Auto-title requestSessionTitle must NOT follow 307 redirects
    await assert.rejects(
      requestSessionTitle({
        baseUrl: `http://127.0.0.1:${redirectPort}/v1`,
        apiKey: "sk-title-secret",
        model: "gpt-4o-mini",
        prompt: "Explain OpenAI Compat architecture",
      }),
    );
    assert.equal(targetHits.length, 0);
  } finally {
    await sessionManager?.abortAllAndShutdown(2000);
    if (db) closeStudioDatabase(db);
    await Promise.all([
      new Promise((r) => primarySrv.close(r)),
      new Promise((r) => redirectSrv.close(r)),
      new Promise((r) => targetSrv.close(r)),
    ]);
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    if (prevTokenPlanKey === undefined) delete process.env.TOKEN_PLAN_API_KEY;
    else process.env.TOKEN_PLAN_API_KEY = prevTokenPlanKey;
    if (prevAlibabaKey === undefined) delete process.env.ALIBABA_TOKEN_PLAN_API_KEY;
    else process.env.ALIBABA_TOKEN_PLAN_API_KEY = prevAlibabaKey;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("OpenAI Compat effortOverride persistence (PUT -> GET -> restart -> sync-models -> null reset) and origin switch", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-oai-effort-persist-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = tmpRoot;
  invalidateStoredConfigCache();

  const upstreamOr = http.createServer((req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (urlPath === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "openai/gpt-5.4",
              name: "OR GPT-5.4",
              context_length: 400_000,
              supported_parameters: ["reasoning", "tools"],
            },
            {
              id: "meta-llama/llama-3.3-70b-instruct",
              name: "Llama 3.3 70B",
              context_length: 131_072,
              supported_parameters: ["tools"],
            },
            {
              id: "openai/gpt-5-mini",
              name: "OR GPT-5 Mini",
              context_length: 200_000,
              supported_parameters: ["reasoning"],
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => upstreamOr.listen(0, "127.0.0.1", r));
  const orPort = upstreamOr.address().port;

  const upstreamStali = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "glm-5.4" }] }));
  });
  await new Promise((r) => upstreamStali.listen(0, "127.0.0.1", r));
  const staliPort = upstreamStali.address().port;

  const buildApp = () => {
    invalidateStoredConfigCache();
    const config = initRuntimeConfig();
    const svc = new OpenAiCompatService({
      config,
      codexHomeDir: path.join(tmpRoot, "codex-home"),
      profilesRoot: path.join(tmpRoot, "codex-profiles"),
      cacheFilePath: path.join(tmpRoot, "openai-compat-cache.json"),
    });
    const app = new Hono();
    registerOpenAiCompatRoutes(app, { openAiCompatService: svc });
    return { app, svc };
  };

  try {
    let { app } = buildApp();

    // 1. Create profile saving supportsReasoningEffort: false on openai/gpt-5-mini (must NOT mint effortOverride!)
    const createRes = await app.request("/api/openai-compat/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "or-effort",
        label: "OpenRouter Effort",
        providerId: "openrouter",
        baseUrl: `http://127.0.0.1:${orPort}/v1`,
        apiKey: "sk-or-effort-test",
        models: [
          { id: "meta-llama/llama-3.3-70b-instruct", label: "Llama 3.3 70B", supportsReasoningEffort: false },
          { id: "openai/gpt-5.4", label: "GPT-5.4", supportsReasoningEffort: true },
          { id: "openai/gpt-5-mini", label: "GPT-5 Mini", supportsReasoningEffort: false },
        ],
        defaultModel: "openai/gpt-5.4",
      }),
    });
    assert.equal(createRes.status, 201);
    const createdProf = (await createRes.json()).status.profiles.find((p) => p.id === "or-effort");
    assert.equal(createdProf.models.find((m) => m.id === "openai/gpt-5-mini")?.supportsReasoningEffort, false);
    assert.equal(createdProf.models.find((m) => m.id === "openai/gpt-5-mini")?.effortOverride, undefined);

    // 1b. Gateway capability flip true -> false saved via PUT without effortOverride must NOT mint override
    const flipRes = await app.request("/api/openai-compat/profiles/or-effort", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: [
          { id: "meta-llama/llama-3.3-70b-instruct", label: "Llama 3.3 70B", supportsReasoningEffort: false },
          { id: "openai/gpt-5.4", label: "GPT-5.4", supportsReasoningEffort: false },
          { id: "openai/gpt-5-mini", label: "GPT-5 Mini", supportsReasoningEffort: false },
        ],
      }),
    });
    assert.equal(flipRes.status, 200);
    const flippedGpt = (await flipRes.json()).status.profiles
      .find((p) => p.id === "or-effort")
      .models.find((m) => m.id === "openai/gpt-5.4");
    assert.equal(flippedGpt.supportsReasoningEffort, false);
    assert.equal(flippedGpt.effortOverride, undefined);

    // 2. PUT explicit effortOverride: "enabled" / "disabled"
    const putRes = await app.request("/api/openai-compat/profiles/or-effort", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: [
          {
            id: "meta-llama/llama-3.3-70b-instruct",
            label: "Llama 3.3 70B",
            supportsReasoningEffort: true,
            effortOverride: "enabled",
          },
          {
            id: "openai/gpt-5.4",
            label: "GPT-5.4",
            supportsReasoningEffort: false,
            effortOverride: "disabled",
          },
          {
            id: "openai/gpt-5-mini",
            label: "GPT-5 Mini",
            supportsReasoningEffort: false,
          },
        ],
      }),
    });
    assert.equal(putRes.status, 200);

    // GET -> Restart #1 -> GET -> sync-models -> GET -> Restart #2
    const get1 = await (await app.request("/api/openai-compat/status")).json();
    const prof1 = get1.status.profiles.find((p) => p.id === "or-effort");
    assert.equal(prof1.models.find((m) => m.id === "meta-llama/llama-3.3-70b-instruct")?.effortOverride, "enabled");
    assert.equal(prof1.models.find((m) => m.id === "openai/gpt-5.4")?.effortOverride, "disabled");

    ({ app } = buildApp());
    const getR1 = await (await app.request("/api/openai-compat/status")).json();
    const profR1 = getR1.status.profiles.find((p) => p.id === "or-effort");
    assert.equal(profR1.models.find((m) => m.id === "meta-llama/llama-3.3-70b-instruct")?.effortOverride, "enabled");
    assert.equal(profR1.models.find((m) => m.id === "openai/gpt-5.4")?.effortOverride, "disabled");

    const syncRes = await app.request("/api/openai-compat/profiles/or-effort/sync-models", {
      method: "POST",
    });
    assert.equal(syncRes.status, 200);
    const getSync = await (await app.request("/api/openai-compat/status")).json();
    const profSync = getSync.status.profiles.find((p) => p.id === "or-effort");
    assert.equal(profSync.models.find((m) => m.id === "meta-llama/llama-3.3-70b-instruct")?.supportsReasoningEffort, true);
    assert.equal(profSync.models.find((m) => m.id === "meta-llama/llama-3.3-70b-instruct")?.effortOverride, "enabled");
    assert.equal(profSync.models.find((m) => m.id === "openai/gpt-5.4")?.supportsReasoningEffort, false);
    assert.equal(profSync.models.find((m) => m.id === "openai/gpt-5.4")?.effortOverride, "disabled");
    assert.equal(profSync.models.find((m) => m.id === "openai/gpt-5-mini")?.supportsReasoningEffort, false);
    assert.equal(profSync.models.find((m) => m.id === "openai/gpt-5-mini")?.effortOverride, undefined);

    ({ app } = buildApp());
    const getR2 = await (await app.request("/api/openai-compat/status")).json();
    const profR2 = getR2.status.profiles.find((p) => p.id === "or-effort");
    assert.equal(profR2.models.find((m) => m.id === "meta-llama/llama-3.3-70b-instruct")?.effortOverride, "enabled");
    assert.equal(profR2.models.find((m) => m.id === "openai/gpt-5.4")?.effortOverride, "disabled");

    // 3. Reset with effortOverride: null -> persists across restart
    const resetRes = await app.request("/api/openai-compat/profiles/or-effort", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: [
          {
            id: "meta-llama/llama-3.3-70b-instruct",
            label: "Llama 3.3 70B",
            supportsReasoningEffort: false,
            effortOverride: null,
          },
          { id: "openai/gpt-5.4", label: "GPT-5.4", effortOverride: null },
          { id: "openai/gpt-5-mini", label: "GPT-5 Mini", effortOverride: null },
        ],
      }),
    });
    assert.equal(resetRes.status, 200);
    ({ app } = buildApp());
    const getReset = await (await app.request("/api/openai-compat/status")).json();
    const profReset = getReset.status.profiles.find((p) => p.id === "or-effort");
    // effortOverride: null resets override and falls back to OpenRouter codex policy until gateway sync
    assert.equal(profReset.models.find((m) => m.id === "meta-llama/llama-3.3-70b-instruct")?.supportsReasoningEffort, true);
    assert.equal(profReset.models.find((m) => m.id === "meta-llama/llama-3.3-70b-instruct")?.effortOverride, undefined);
    assert.equal(profReset.models.find((m) => m.id === "openai/gpt-5.4")?.supportsReasoningEffort, true);
    assert.equal(profReset.models.find((m) => m.id === "openai/gpt-5.4")?.effortOverride, undefined);
    assert.equal(profReset.models.find((m) => m.id === "openai/gpt-5-mini")?.supportsReasoningEffort, true);

    // Subsequent sync-models re-applies gateway capability once override has been cleared
    const resyncAfterReset = await app.request("/api/openai-compat/profiles/or-effort/sync-models", {
      method: "POST",
    });
    assert.equal(resyncAfterReset.status, 200);
    const profResynced = (await resyncAfterReset.json()).status.profiles.find((p) => p.id === "or-effort");
    assert.equal(profResynced.models.find((m) => m.id === "meta-llama/llama-3.3-70b-instruct")?.supportsReasoningEffort, false);
    assert.equal(profResynced.models.find((m) => m.id === "meta-llama/llama-3.3-70b-instruct")?.effortOverride, undefined);

    // 4. Origin/provider change (alibaba -> stali without passing models) recomputes glm-5.4 to ["low", "high"]
    const createAliRes = await app.request("/api/openai-compat/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ali-switch",
        label: "Alibaba Switch",
        providerId: "alibaba",
        baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
        apiKey: "sk-sp-switch",
        models: [
          { id: "glm-5.4", label: "GLM 5.4" },
          { id: "auto", label: "Auto" },
        ],
        defaultModel: "glm-5.4",
      }),
    });
    assert.equal(createAliRes.status, 201);
    const aliBefore = (await createAliRes.json()).status.profiles.find((p) => p.id === "ali-switch");
    assert.deepEqual(
      aliBefore.models.find((m) => m.id === "glm-5.4")?.thinkingLevels.map((l) => l.value),
      ["low", "high", "max"],
    );
    assert.equal(aliBefore.models.find((m) => m.id === "auto")?.supportsReasoningEffort, false);

    const switchRes = await app.request("/api/openai-compat/profiles/ali-switch", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerId: "stali",
        baseUrl: `http://127.0.0.1:${staliPort}/v1`,
        apiKey: "sk-stali-switch",
      }),
    });
    assert.equal(switchRes.status, 200);
    const aliAfter = (await switchRes.json()).status.profiles.find((p) => p.id === "ali-switch");
    assert.deepEqual(
      aliAfter.models.find((m) => m.id === "glm-5.4")?.thinkingLevels.map((l) => l.value),
      ["low", "high"],
    );
  } finally {
    await new Promise((r) => upstreamOr.close(r));
    await new Promise((r) => upstreamStali.close(r));
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Alibaba OpenAI Compat runtime-only backfill and SubagentManager fast-path effort coercion/rejection", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-oai-backfill-sub-"));
  const workDir = fs.mkdtempSync(path.join(root, "work-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = root;
  invalidateStoredConfigCache();

  const configPath = path.join(root, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        openAiCompat: {
          defaultProfileId: "alibaba",
          profiles: [
            {
              id: "alibaba",
              label: "Alibaba Token Plan",
              providerId: "alibaba",
              baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
              apiKey: "sk-sp-backfill-test",
              defaultModel: "qwen4-max",
              models: [
                {
                  id: "auto",
                  label: "Auto",
                  supportsReasoningEffort: true,
                  effortOverride: "enabled",
                  thinkingLevels: [{ value: "high", name: "High" }],
                },
                {
                  id: "qwen4-max",
                  label: "Qwen4 Max",
                  supportsReasoningEffort: true,
                  thinkingLevels: [
                    { value: "low", name: "Low" },
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                  ],
                  defaultThinkingLevel: "medium",
                },
                {
                  id: "qwen3.8-flash",
                  label: "Qwen3.8 Flash",
                  supportsReasoningEffort: false,
                  thinkingLevels: [],
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  const diskBefore = fs.readFileSync(configPath, "utf8");

  let db;
  let sessionManager;
  let bgTasks;
  let wakeupDispatcher;
  const createdSubIds = [];
  try {
    const config = initRuntimeConfig();
    const openAiCompatService = new OpenAiCompatService({
      config,
      codexHomeDir: path.join(root, "codex-home"),
      profilesRoot: path.join(root, "codex-profiles"),
      cacheFilePath: path.join(root, "openai-compat-cache.json"),
    });

    // Startup backfill must be runtime-only (no disk mutation)
    assert.equal(fs.readFileSync(configPath, "utf8"), diskBefore);
    const aliModels = openAiCompatService.getModels("alibaba");
    const autoModel = aliModels.find((m) => m.id === "auto");
    assert.equal(autoModel?.supportsReasoningEffort, false);
    assert.deepEqual(autoModel?.thinkingLevels, []);
    assert.equal(autoModel?.effortOverride, undefined);

    const qwen4 = aliModels.find((m) => m.id === "qwen4-max");
    assert.equal(qwen4?.supportsReasoningEffort, true);
    assert.deepEqual(
      qwen4?.thinkingLevels.map((l) => l.value),
      ["low", "high", "xhigh"],
    );
    assert.equal(qwen4?.defaultThinkingLevel, "high");

    const userDisabled = aliModels.find((m) => m.id === "qwen3.8-flash");
    assert.equal(userDisabled?.supportsReasoningEffort, false);

    // SubagentManager fast-path checks
    db = openStudioDatabase(path.join(root, "studio.db"));
    const repo = new StudioRepository(db);
    const adapterCalls = [];
    const fakeCodexAdapter = {
      id: "codex",
      displayName: "OpenAI Compat",
      supportsResume: true,
      isAvailable: async () => ({
        id: "codex",
        displayName: "OpenAI Compat",
        available: true,
        supportsResume: true,
      }),
      runTurn: async (opts, emit) => {
        adapterCalls.push({
          sessionId: opts.sessionId,
          prompt: opts.prompt,
          model: opts.model,
          thinkingLevel: opts.thinkingLevel,
        });
        emit({ type: "text_delta", sessionId: opts.sessionId, turnId: opts.turnId, delta: "ok" });
        return { externalSessionId: `ext-${adapterCalls.length}` };
      },
    };
    const concurrency = new ProviderConcurrencyPool({ codex: 4 });
    const registry = {
      concurrency,
      semaphore: concurrency.semaphoreFor("codex"),
      get: (id) => {
        if (id === "codex") return fakeCodexAdapter;
        throw new Error(`Unknown adapter: ${id}`);
      },
      listIds: () => ["codex"],
      listStatuses: async () => [await fakeCodexAdapter.isAvailable()],
    };
    sessionManager = new AgentSessionManager(registry, repo);
    bgTasks = new BackgroundTaskManager({ repo, registry, broadcast: () => {} });
    const scheduleManager = new ScheduleManager({ repo });
    wakeupDispatcher = new WakeupDispatcher({ repo });
    const taskMcpServer = new TaskMcpServer({
      portProvider: () => 4100,
      taskManager: bgTasks,
      scheduleManager,
      repo,
    });
    const modelCatalog = new ModelCatalogService();
    const subagentManager = new SubagentManager({
      repo,
      sessionHost: {
        isSessionActive: (id) => sessionManager.isSessionActive(id),
        isSessionDeleting: (id) => sessionManager.isSessionDeleting(id),
        getSessionWithLiveState: (id, opts) => sessionManager.getSessionWithLiveState(id, opts),
        runTurn: (p, opts) => sessionManager.runTurn(p, opts),
        abortTurn: (id) => sessionManager.abortTurn(id),
        abortAndWait: (id, ms) => sessionManager.abortAndWait(id, ms),
        pauseQueue: (id) => sessionManager.pauseQueue(id),
        clearQueue: (id) => sessionManager.clearQueue(id),
        enqueueMessage: (p) => sessionManager.enqueueMessage(p),
        sendQueuedNow: (id, msgId, opts) => sessionManager.sendQueuedNow(id, msgId, opts),
        getRuntimeDefaultsSafe: () => sessionManager.getRuntimeDefaultsSafe(),
        broadcast: (ev) => sessionManager.broadcastEvent(ev),
      },
      wakeupDispatcher,
      registry,
      openAiCompatService,
      taskManager: bgTasks,
      scheduleManager,
      modelCatalog,
      config,
    });
    const subagentMcpServer = new SubagentMcpServer({
      portProvider: () => 4100,
      manager: subagentManager,
    });
    sessionManager.setTaskServices({
      taskManager: bgTasks,
      scheduleManager,
      wakeupDispatcher,
      mcpServer: taskMcpServer,
      subagentMcpServer,
      subagentManager,
      openAiCompatService,
    });

    const autoParent = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir,
      isScratch: true,
      nodeId: "node-1",
      title: "Auto Parent",
      adapterId: "codex",
      accountId: "alibaba",
      model: "auto",
      thinkingLevel: "high",
      permissionMode: "acceptEdits",
    });
    await assert.rejects(
      () =>
        subagentManager.spawnSubagent(
          { sessionId: autoParent.id, turnId: "t-auto", permissionMode: "acceptEdits" },
          { role: "Auto Explicit", prompt: "go", thinkingLevel: "high" },
        ),
      /does not support reasoning effort/i,
    );
    const s1 = await subagentManager.spawnSubagent(
      { sessionId: autoParent.id, turnId: "t-auto", permissionMode: "acceptEdits" },
      { role: "Auto Inherit", prompt: "auto-inherit-prompt" },
    );
    createdSubIds.push(s1.subagentId);
    assert.equal(s1.thinkingLevel, null);
    await waitUntil(() => adapterCalls.some((c) => c.prompt.includes("auto-inherit-prompt")));
    await waitUntil(() => !sessionManager.isSessionActive(s1.subagentId));
    assert.equal(adapterCalls.find((c) => c.prompt.includes("auto-inherit-prompt"))?.thinkingLevel, undefined);

    const qwenParent = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir,
      isScratch: true,
      nodeId: "node-1",
      title: "Qwen4 Parent",
      adapterId: "codex",
      accountId: "alibaba",
      model: "qwen4-max",
      thinkingLevel: "medium",
      permissionMode: "acceptEdits",
    });
    await assert.rejects(
      () =>
        subagentManager.spawnSubagent(
          { sessionId: qwenParent.id, turnId: "t-qwen", permissionMode: "acceptEdits" },
          { role: "Qwen4 Invalid", prompt: "go", thinkingLevel: "medium" },
        ),
      /Invalid thinkingLevel/i,
    );
    const s2 = await subagentManager.spawnSubagent(
      { sessionId: qwenParent.id, turnId: "t-qwen", permissionMode: "acceptEdits" },
      { role: "Qwen4 Coerce", prompt: "qwen4-coerce-prompt" },
    );
    createdSubIds.push(s2.subagentId);
    assert.equal(s2.thinkingLevel, "high");
    await waitUntil(() => adapterCalls.some((c) => c.prompt.includes("qwen4-coerce-prompt")));
    await waitUntil(() => !sessionManager.isSessionActive(s2.subagentId));
    assert.equal(adapterCalls.find((c) => c.prompt.includes("qwen4-coerce-prompt"))?.thinkingLevel, "high");

    await waitUntil(
      () =>
        !sessionManager.isSessionActive(autoParent.id) &&
        !sessionManager.isSessionActive(qwenParent.id),
    );
    await sessionManager.abortAllAndShutdown(2000);
    bgTasks?.shutdownAll();
    for (const id of createdSubIds) safeRemoveScratchDir(id);
  } finally {
    await Promise.allSettled(createdSubIds.map((id) => sessionManager?.abortAndWait(id, 2000)));
    wakeupDispatcher?.disposeAll();
    await sessionManager?.abortAllAndShutdown(2000);
    bgTasks?.shutdownAll();
    for (const id of createdSubIds) safeRemoveScratchDir(id);
    if (db) closeStudioDatabase(db);
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
