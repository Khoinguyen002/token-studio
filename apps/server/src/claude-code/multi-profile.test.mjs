import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { getRequestListener } from "@hono/node-server";
import { ClaudeCodeAdapter, ProviderConcurrencyPool } from "@studio/adapters";
import { Hono } from "hono";
import { AgentSessionManager } from "../../dist/agent/sessions.js";
import { ClaudeCodeService } from "../../dist/claude-code/service.js";
import { initRuntimeConfig, invalidateStoredConfigCache, loadStoredConfig } from "../../dist/config.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { LoggerBus } from "../../dist/logging/bus.js";
import { LlmProxyManager } from "../../dist/logging/llm-proxy.js";
import { LogStore } from "../../dist/logging/store.js";
import { ModelCatalogService } from "../../dist/models/catalog.js";
import { registerClaudeCodeRoutes } from "../../dist/routes/claude-code.js";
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

test("Legacy migration seeds default profile once, never saves env secrets, and does not resurrect empty profiles", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-claude-mig-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  const prevEnvToken = process.env.STUDIO_CLAUDE_AUTH_TOKEN;
  const prevEnvBase = process.env.STUDIO_CLAUDE_BASE_URL;

  try {
    process.env.STUDIO_CONFIG_DIR = tmpRoot;
    delete process.env.STUDIO_CLAUDE_BASE_URL;
    process.env.STUDIO_CLAUDE_AUTH_TOKEN = "sk-env-secret-should-not-persist";
    invalidateStoredConfigCache();

    // Legacy config has baseUrl only on disk + token via env + enabledModelsByProvider["claude-code"]
    fs.writeFileSync(
      path.join(tmpRoot, "config.json"),
      JSON.stringify(
        {
          enabledModelsByProvider: {
            "claude-code": ["claude-opus-4-6"],
          },
          claudeCode: {
            baseUrl: "https://api.stali.vn",
            defaultModel: "claude-opus-4-6",
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const cfg1 = initRuntimeConfig();
    assert.equal(cfg1.claudeCode.hasExplicitProfiles, false);
    assert.equal(cfg1.claudeCode.profiles?.length, 1);
    assert.equal(cfg1.claudeCode.profiles?.[0]?.id, "default");
    assert.equal(cfg1.claudeCode.profiles?.[0]?.providerId, "stali");
    assert.deepEqual(cfg1.claudeCode.profiles?.[0]?.enabledModels, ["claude-opus-4-6"]);
    assert.equal(cfg1.claudeCode.authToken, "sk-env-secret-should-not-persist");
    assert.equal(cfg1.claudeCode.authTokenSource, "env");

    const fakeBin = path.join(tmpRoot, "claude");
    fs.writeFileSync(fakeBin, "#!/usr/bin/env sh\nexit 0\n", { mode: 0o755 });
    const svc = new ClaudeCodeService({
      config: cfg1,
      claudeHomeDir: path.join(tmpRoot, "claude-home"),
      profilesRoot: path.join(tmpRoot, "claude-profiles"),
      binaryPathOverride: fakeBin,
    });

    // Save mutation on default profile must NOT leak env secret onto disk config.json
    await svc.updateProfile("default", { label: "My Stali" });
    const rawDisk = JSON.parse(fs.readFileSync(path.join(tmpRoot, "config.json"), "utf8"));
    assert.equal(rawDisk.claudeCode.profiles[0].authToken, "");
    assert.equal(JSON.stringify(rawDisk).includes("sk-env-secret-should-not-persist"), false);

    // Delete the sole profile -> explicit profiles: [] persisted; reload must NOT resurrect from env!
    await svc.deleteProfile("default");
    const diskAfterDelete = loadStoredConfig();
    assert.deepEqual(diskAfterDelete.claudeCode?.profiles, []);

    invalidateStoredConfigCache();
    const cfgReloaded = initRuntimeConfig();
    assert.equal(cfgReloaded.claudeCode.hasExplicitProfiles, true);
    assert.equal(cfgReloaded.claudeCode.profiles?.length, 0);
  } finally {
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    if (prevEnvToken === undefined) delete process.env.STUDIO_CLAUDE_AUTH_TOKEN;
    else process.env.STUDIO_CLAUDE_AUTH_TOKEN = prevEnvToken;
    if (prevEnvBase === undefined) delete process.env.STUDIO_CLAUDE_BASE_URL;
    else process.env.STUDIO_CLAUDE_BASE_URL = prevEnvBase;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Multi-profile CRUD, routes, isolated config dirs, origin-change guard, 409 lock, and session invalidation", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-claude-crud-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = tmpRoot;
  invalidateStoredConfigCache();

  // Mock upstream serving both OpenRouter & Stali-like endpoints
  const upstreamServer = http.createServer((req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (urlPath === "/v1/models") {
      const isOpenRouter = Boolean(req.headers["http-referer"]);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: isOpenRouter
            ? [
                {
                  id: "anthropic/claude-sonnet-4",
                  name: "OR Claude Sonnet 4",
                  context_length: 200_000,
                  architecture: { output_modalities: ["text"] },
                  pricing: { prompt: "0.000003", completion: "0.000015" },
                },
                {
                  id: "deepseek/deepseek-r1",
                  name: "DeepSeek R1",
                  context_length: 163_840,
                  architecture: { output_modalities: ["text"] },
                  pricing: { prompt: "0.00000055", completion: "0.00000219" },
                },
              ]
            : [{ id: "claude-sonnet-4-6", name: "Stali Sonnet 4.6", context_length: 200_000 }],
        }),
      );
      return;
    }
    if (urlPath === "/v1/key") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { label: "OR Key", limit: 25, usage: 5 } }));
      return;
    }
    if (urlPath === "/v1/credits") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: { total_credits: 100, total_usage: 10 } }));
      return;
    }
    if (urlPath === "/v1/dashboard/billing/subscription") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ hard_limit_usd: 40 }));
      return;
    }
    if (urlPath === "/v1/dashboard/billing/usage") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ total_usage: 1000 })); // $10
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  const orPort = upstreamServer.address().port;

  // Separate server origin so origin-change guard sees a genuine origin difference
  const upstream2 = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
  });
  await new Promise((resolve) => upstream2.listen(0, "127.0.0.1", resolve));
  const staliPort = upstream2.address().port;

  const fakeBin = path.join(tmpRoot, "claude");
  fs.writeFileSync(fakeBin, "#!/usr/bin/env sh\nexit 0\n", { mode: 0o755 });

  let lockedProfileId = null;
  const invalidated = [];

  try {
    const config = initRuntimeConfig();
    const svc = new ClaudeCodeService({
      config,
      claudeHomeDir: path.join(tmpRoot, "claude-home"),
      profilesRoot: path.join(tmpRoot, "claude-profiles"),
      cacheFilePath: path.join(tmpRoot, "claude-code-cache.json"),
      binaryPathOverride: fakeBin,
    });
    svc.setLifecycleHooks({
      hasActiveTurnForProfile: (id) => id === lockedProfileId,
      onInvalidateProfileSessions: (id) => {
        invalidated.push(id);
        return 1;
      },
    });

    const app = new Hono();
    registerClaudeCodeRoutes(app, { claudeCodeService: svc });

    // Create OpenRouter profile (POST 201)
    const createOrRes = await app.request("/api/claude-code/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "openrouter",
        label: "OpenRouter",
        providerId: "openrouter",
        baseUrl: `http://127.0.0.1:${orPort}`,
        authToken: "sk-or-v1-test-token-1234",
        models: [{ id: "anthropic/claude-sonnet-4", label: "OR Sonnet 4", supportsEffort: true }],
        defaultModel: "anthropic/claude-sonnet-4",
      }),
    });
    assert.equal(createOrRes.status, 201);
    const orJson = await createOrRes.json();
    assert.equal(orJson.status.defaultProfileId, "openrouter");
    assert.equal(orJson.status.profiles.length, 1);

    // Create Stali profile (POST 201) on distinct origin
    const createStaliRes = await app.request("/api/claude-code/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "stali",
        label: "Stali",
        providerId: "stali",
        baseUrl: `http://127.0.0.1:${staliPort}`,
        authToken: "sk-stali-test-token-5678",
      }),
    });
    assert.equal(createStaliRes.status, 201);

    // Reject path traversal / reserved 'default' create IDs
    const badIdRes = await app.request("/api/claude-code/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "../evil",
        label: "Evil",
        baseUrl: `http://127.0.0.1:${staliPort}`,
        authToken: "sk-bad",
      }),
    });
    assert.equal(badIdRes.status, 400);

    // Config directories are isolated per profile
    const defaultDir = svc.resolveProfileConfigDir("default");
    const orDir = svc.resolveProfileConfigDir("openrouter");
    const staliDir = svc.resolveProfileConfigDir("stali");
    assert.notEqual(orDir, staliDir);
    assert.notEqual(orDir, defaultDir);
    assert.ok(fs.existsSync(orDir));
    assert.ok(fs.existsSync(staliDir));

    // Fetch quota for all & specific profile
    const quotaAllRes = await app.request("/api/claude-code/quota?refresh=1&all=1");
    assert.equal(quotaAllRes.status, 200);
    const quotaAllJson = await quotaAllRes.json();
    assert.equal(Object.keys(quotaAllJson.quotas).length, 2);
    const orQuota = quotaAllJson.quotas.openrouter;
    assert.equal(orQuota?.available, true);
    assert.equal(orQuota?.source, "openrouter-key");
    assert.equal(orQuota?.remainingUsd, 20);

    // Creating OpenRouter without explicit models seeds adapter's getStarterModels()
    const starterCreateRes = await app.request("/api/claude-code/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "or-starter",
        label: "OR Starter",
        providerId: "openrouter",
        baseUrl: `http://127.0.0.1:${orPort}`,
        authToken: "sk-or-starter-token-1234",
      }),
    });
    assert.equal(starterCreateRes.status, 201);
    const starterCreateJson = await starterCreateRes.json();
    const orStarterProf = starterCreateJson.status.profiles.find((p) => p.id === "or-starter");
    assert.deepEqual(
      orStarterProf?.models.map((m) => m.id),
      ["anthropic/claude-sonnet-4", "anthropic/claude-opus-4", "anthropic/claude-haiku-4.5"],
    );
    assert.equal(
      (await app.request("/api/claude-code/profiles/or-starter", { method: "DELETE" })).status,
      200,
    );

    // Unified sync-models persists fetched catalog, preserves supportsEffort:false & enabledModels
    const prepSyncRes = await app.request("/api/claude-code/profiles/openrouter", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: [
          {
            id: "anthropic/claude-sonnet-4",
            label: "OR Sonnet 4",
            supportsEffort: false,
            thinkingLevels: [],
          },
        ],
        enabledModels: ["anthropic/claude-sonnet-4", "deepseek/deepseek-r1"],
      }),
    });
    assert.equal(prepSyncRes.status, 200);

    const syncOrRes = await app.request("/api/claude-code/profiles/openrouter/sync-models", {
      method: "POST",
    });
    assert.equal(syncOrRes.status, 200);
    const syncOrJson = await syncOrRes.json();
    assert.equal(syncOrJson.fetchedCount, 2);
    assert.equal(syncOrJson.addedCount, 1);
    assert.equal(syncOrJson.pricingSource, "api");
    const syncedOrProf = syncOrJson.status.profiles.find((p) => p.id === "openrouter");
    assert.deepEqual(syncedOrProf?.enabledModels, [
      "anthropic/claude-sonnet-4",
      "deepseek/deepseek-r1",
    ]);
    const syncedSonnet = syncedOrProf?.models.find((m) => m.id === "anthropic/claude-sonnet-4");
    assert.equal(syncedSonnet?.supportsEffort, false);
    assert.equal(syncedSonnet?.pricing?.inputPerMillion, 3);

    // Verify persistence across status reload
    const reloadedStatus = await svc.getStatus({ profileId: "openrouter" });
    assert.equal(
      reloadedStatus.profiles.find((p) => p.id === "openrouter")?.models.length,
      2,
    );

    // sync-models rejects unknown profile (404) and provider with modelsApi:false (400)
    assert.equal(
      (await app.request("/api/claude-code/profiles/missing-id/sync-models", { method: "POST" }))
        .status,
      404,
    );
    const createAnthRes = await app.request("/api/claude-code/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "anthropic-official",
        label: "Anthropic Official",
        providerId: "anthropic",
        baseUrl: "https://api.anthropic.com",
        authToken: "sk-ant-test-1234",
      }),
    });
    assert.equal(createAnthRes.status, 201);
    assert.equal(
      (
        await app.request("/api/claude-code/profiles/anthropic-official/sync-models", {
          method: "POST",
        })
      ).status,
      400,
    );
    assert.equal(
      (await app.request("/api/claude-code/profiles/anthropic-official", { method: "DELETE" }))
        .status,
      200,
    );

    // Set default profile
    const setDefRes = await app.request("/api/claude-code/profiles/default", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId: "stali" }),
    });
    assert.equal(setDefRes.status, 200);
    const setDefJson = await setDefRes.json();
    assert.equal(setDefJson.status.defaultProfileId, "stali");

    // Origin change without new token fails with 400 on both /profiles/:id and /config
    const badOriginRes = await app.request("/api/claude-code/profiles/openrouter", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ baseUrl: "https://api.anthropic.com" }),
    });
    assert.equal(badOriginRes.status, 400);
    const badConfigOriginRes = await app.request("/api/claude-code/config", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profileId: "openrouter", baseUrl: "https://api.anthropic.com" }),
    });
    assert.equal(badConfigOriginRes.status, 400);

    // Active turn returns 409 on credential change and delete
    lockedProfileId = "stali";
    const lockPutRes = await app.request("/api/claude-code/profiles/stali", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ authToken: "sk-stali-rotated" }),
    });
    assert.equal(lockPutRes.status, 409);
    const lockDelRes = await app.request("/api/claude-code/profiles/stali", {
      method: "DELETE",
    });
    assert.equal(lockDelRes.status, 409);
    lockedProfileId = null;

    assert.deepEqual(invalidated, ["or-starter", "anthropic-official"]);
    invalidated.length = 0;

    // Origin change WITH new token to an unknown host resets providerId to "custom" and invalidates sessions!
    const validOriginSwitch = await app.request("/api/claude-code/profiles/stali", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        baseUrl: `http://localhost:${orPort}`, // new origin, custom/non-domain host
        authToken: "sk-custom-new-1234",
      }),
    });
    assert.equal(validOriginSwitch.status, 200);
    const switchedJson = await validOriginSwitch.json();
    const updatedStali = switchedJson.status.profiles.find((p) => p.id === "stali");
    assert.equal(updatedStali?.providerId, "custom");
    assert.deepEqual(invalidated, ["stali"]);

    // Delete Stali cleanly now that idle
    const delRes = await app.request("/api/claude-code/profiles/stali", { method: "DELETE" });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.status.profiles.length, 1);
  } finally {
    await new Promise((r) => upstreamServer.close(r));
    await new Promise((r) => upstream2.close(r));
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("LlmProxyManager forwards extraHeaders & ClaudeCodeAdapter strips STUDIO_* env secrets and honors webSearch", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-claude-proxy-env-"));
  const store = new LogStore({ logsDir: tmp });
  const bus = new LoggerBus(store);
  const captured = [];

  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      captured.push({ headers: req.headers });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", model: "anthropic/claude-sonnet-4", usage: { input_tokens: 10 } } })}\n\n` +
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } })}\n\n` +
          `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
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

  const capturedLog = path.join(tmp, "cli-captured.json");
  const fakeClaude = path.join(tmp, "claude");
  fs.writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const outPath = ${JSON.stringify(capturedLog)};
const existing = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, "utf8")) : [];
existing.push({
  args,
  hasStudioAuthToken: Object.prototype.hasOwnProperty.call(process.env, "STUDIO_CLAUDE_AUTH_TOKEN"),
  hasStudioOther: Object.prototype.hasOwnProperty.call(process.env, "STUDIO_TEST_SECRET"),
});
fs.writeFileSync(outPath, JSON.stringify(existing));
console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "c1", is_error: false, usage: { input_tokens: 10, output_tokens: 2 } }));
`,
    { mode: 0o755 },
  );

  const prevHubSecret = process.env.STUDIO_CLAUDE_AUTH_TOKEN;
  const prevTestSecret = process.env.STUDIO_TEST_SECRET;

  try {
    // 1. Proxy forwards OpenRouter extraHeaders
    const ac = new AbortController();
    const cfg = proxyManager.issueTurnProxyConfig({
      sessionId: "s1",
      turnId: "t1",
      traceId: "tr1",
      adapterId: "claude-code",
      realApiKey: "sk-or-test-key",
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      authHeaderMode: "bearer",
      extraHeaders: {
        "http-referer": "https://token-studio.local",
        "x-title": "K Studio",
      },
      turnAbortSignal: ac.signal,
    });
    const res = await fetch(`${cfg.anthropicBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg.ephemeralToken}`,
      },
      body: JSON.stringify({ model: "anthropic/claude-sonnet-4", stream: true, messages: [] }),
    });
    assert.equal(res.status, 200);
    await res.text();
    proxyManager.releaseTurnProxyConfig(cfg.ephemeralToken);
    assert.equal(captured[0].headers["http-referer"], "https://token-studio.local");
    assert.equal(captured[0].headers["x-title"], "K Studio");

    // 2. CLI child env strips STUDIO_* and respects webSearch flag
    process.env.STUDIO_CLAUDE_AUTH_TOKEN = "hub-claude-secret";
    process.env.STUDIO_TEST_SECRET = "hub-other-secret";

    const workDir = path.join(tmp, "work");
    fs.mkdirSync(workDir, { recursive: true });
    const adapter = new ClaudeCodeAdapter({
      binaryPathOverride: fakeClaude,
      getConfigDir: () => path.join(tmp, "home"),
    });

    await adapter.runTurn(
      {
        sessionId: "s1",
        turnId: "t-no-ws",
        prompt: "hi",
        workspaceRoot: workDir,
        model: "anthropic/claude-sonnet-4",
        apiKey: "",
        permissionMode: "acceptEdits",
        claudeCodeConfig: { baseUrl: "https://openrouter.ai/api", authMode: "auth-token", webSearch: false },
        proxyConfig: cfg,
        nodeMcp: {
          url: "http://127.0.0.1:4310/internal/node-mcp",
          bearerToken: "node-tok",
          envVarName: "STUDIO_NODE_MCP_TOKEN",
          nodeName: "VPS",
        },
      },
      () => {},
      new AbortController().signal,
    );
    await adapter.runTurn(
      {
        sessionId: "s2",
        turnId: "t-with-ws",
        prompt: "hi",
        workspaceRoot: workDir,
        model: "claude-sonnet-4-6",
        apiKey: "",
        permissionMode: "acceptEdits",
        claudeCodeConfig: { baseUrl: "https://api.stali.vn", authMode: "auth-token", webSearch: true },
        proxyConfig: cfg,
        nodeMcp: {
          url: "http://127.0.0.1:4310/internal/node-mcp",
          bearerToken: "node-tok",
          envVarName: "STUDIO_NODE_MCP_TOKEN",
          nodeName: "VPS",
        },
      },
      () => {},
      new AbortController().signal,
    );

    const cliRuns = JSON.parse(fs.readFileSync(capturedLog, "utf8"));
    assert.equal(cliRuns.length, 2);
    assert.equal(cliRuns[0].hasStudioAuthToken, false);
    assert.equal(cliRuns[0].hasStudioOther, false);
    const toolsIdx0 = cliRuns[0].args.indexOf("--tools");
    assert.equal(cliRuns[0].args[toolsIdx0 + 1], "WebFetch");
    const toolsIdx1 = cliRuns[1].args.indexOf("--tools");
    assert.equal(cliRuns[1].args[toolsIdx1 + 1], "WebSearch,WebFetch");
  } finally {
    if (prevHubSecret === undefined) delete process.env.STUDIO_CLAUDE_AUTH_TOKEN;
    else process.env.STUDIO_CLAUDE_AUTH_TOKEN = prevHubSecret;
    if (prevTestSecret === undefined) delete process.env.STUDIO_TEST_SECRET;
    else process.env.STUDIO_TEST_SECRET = prevTestSecret;
    await new Promise((r) => proxyServer.close(r));
    await new Promise((r) => upstream.close(r));
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("DB v21 migration, legacy Claude handover ('default'), mid-turn PATCH switch + queue follows session prefs, and subagent multi-profile resolution", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-claude-e2e-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = root;
  invalidateStoredConfigCache();

  const dbPath = path.join(root, "studio.db");
  const fakeBin = path.join(root, "claude");
  fs.writeFileSync(fakeBin, "#!/usr/bin/env sh\nexit 0\n", { mode: 0o755 });

  // 1. Seed a v20 DB with legacy Claude session (external_session_account_id = NULL) and migrate to v21
  let db = openStudioDatabase(dbPath);
  const workDir = path.join(root, "work");
  fs.mkdirSync(workDir, { recursive: true });
  const legacyScratchDir = ensureScratchDir("legacy-claude");
  db.exec("PRAGMA user_version = 20;");
  db.prepare(`
    INSERT INTO sessions (
      id, kind, project_id, work_dir, is_scratch, node_id, title,
      adapter_id, account_id, model, thinking_level, permission_mode,
      external_session_id, external_session_adapter_id, external_session_account_id,
      pinned, archived, created_at, updated_at, last_message_at
    ) VALUES (?, 'conversation', NULL, ?, 1, 'node-1', 'Legacy Claude', 'claude-code', NULL, 'claude-sonnet-4-6', 'medium', 'acceptEdits', 'claude-ext-legacy', 'claude-code', NULL, 0, 0, 1000, 1000, 1000)
  `).run("legacy-claude", legacyScratchDir);
  closeStudioDatabase(db);

  db = openStudioDatabase(dbPath);
  assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 22);
  const qCols = new Set(db.prepare("PRAGMA table_info(queued_messages)").all().map((c) => c.name));
  assert.ok(qCols.has("account_id"));
  assert.ok(qCols.has("thinking_level"));

  const repo = new StudioRepository(db);
  const migratedSession = repo.getSession("legacy-claude");
  assert.equal(migratedSession?.externalSessionAccountId, "default");

  // Configure runtime with Stali ('default') + OpenRouter ('openrouter')
  const config = initRuntimeConfig();
  const claudeCodeService = new ClaudeCodeService({
    config,
    claudeHomeDir: path.join(root, "claude-home"),
    profilesRoot: path.join(root, "claude-profiles"),
    binaryPathOverride: fakeBin,
  });
  await claudeCodeService.createProfile({
    id: "openrouter",
    label: "OpenRouter",
    providerId: "openrouter",
    baseUrl: "https://openrouter.ai/api",
    authToken: "sk-or-test-1234",
    models: [
      { id: "anthropic/claude-sonnet-4", label: "OR Sonnet 4", supportsEffort: true },
      { id: "deepseek/deepseek-r1", label: "DeepSeek R1", supportsEffort: false, thinkingLevels: [] },
    ],
    defaultModel: "anthropic/claude-sonnet-4",
  });
  await claudeCodeService.createProfile({
    id: "stali",
    label: "Stali",
    providerId: "stali",
    baseUrl: "https://api.stali.vn",
    authToken: "sk-stali-test-5678",
    setAsDefault: true,
  });

  // Record prior turn on legacy-claude so handover context builder can detect previous activity
  repo.createTurn({
    id: "t-prior",
    sessionId: "legacy-claude",
    trigger: "user",
    prompt: "Original request",
    adapterId: "claude-code",
    model: "claude-sonnet-4-6",
    permissionMode: "acceptEdits",
    status: "running",
    startedAt: 1000,
  });
  repo.finishTurn("t-prior", {
    thinking: "",
    text: "Completed step 1",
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
  const fakeClaudeAdapter = {
    id: "claude-code",
    displayName: "Claude Code",
    supportsResume: true,
    isAvailable: async () => ({ id: "claude-code", displayName: "Claude Code", available: true, supportsResume: true }),
    runTurn: async (opts, emit) => {
      adapterCalls.push({
        sessionId: opts.sessionId,
        prompt: opts.prompt,
        model: opts.model,
        thinkingLevel: opts.thinkingLevel,
        externalSessionId: opts.externalSessionId,
        claudeProfileId: opts.claudeCodeConfig?.profileId,
      });
      if (opts.prompt === "hold-active") {
        firstTurnStarted = true;
        await new Promise((resolve) => {
          releaseFirstTurn = resolve;
        });
      }
      const extId = opts.externalSessionId ?? `claude-ext-${adapterCalls.length}`;
      opts.onExternalSessionId?.(extId);
      emit({ type: "text_delta", sessionId: opts.sessionId, turnId: opts.turnId, delta: "ok" });
      return { externalSessionId: extId };
    },
  };

  const concurrency = new ProviderConcurrencyPool({ "claude-code": 4, codex: 2 });
  const registry = {
    concurrency,
    semaphore: concurrency.semaphoreFor("claude-code"),
    get: (id) => {
      if (id === "claude-code") return fakeClaudeAdapter;
      throw new Error(`Unknown adapter: ${id}`);
    },
    listIds: () => ["claude-code"],
    listStatuses: async () => [await fakeClaudeAdapter.isAvailable()],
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
    claudeCodeService,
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
    claudeCodeService,
  });
  claudeCodeService.setLifecycleHooks({
    hasActiveTurnForProfile: (id) => sessionManager.hasActiveTurnForClaudeProfile(id),
    onInvalidateProfileSessions: (id) => repo.invalidateExternalSessionsForAccount("claude-code", id),
  });

  const errors = [];
  sessionManager.subscribe((ev) => {
    if (ev.type === "error") errors.push(ev);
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
    claudeCodeService,
    allowedHostSet: new Set(["127.0.0.1"]),
  });

  try {
    // 2. PATCH legacy-claude -> openrouter before turning; must NOT defeat handover!
    const patchRes = await app.request("/api/sessions/legacy-claude", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: "openrouter", model: "anthropic/claude-sonnet-4" }),
    });
    assert.equal(patchRes.status, 200);

    await sessionManager.runTurn(
      {
        sessionId: "legacy-claude",
        prompt: "Next question",
        adapterId: "claude-code",
        accountId: "openrouter",
        model: "anthropic/claude-sonnet-4",
        permissionMode: "acceptEdits",
      },
      { awaitCompletion: true },
    );
    assert.equal(adapterCalls[0].externalSessionId, undefined); // fresh thread, NEVER claude-ext-legacy
    assert.equal(adapterCalls[0].claudeProfileId, "openrouter");
    assert.ok(adapterCalls[0].prompt.includes("Original request"));

    // Verify invalidation watermark survives metadata-only repo.updateSession()
    const invalidatedCount = repo.invalidateExternalSessionsForAccount("claude-code", "openrouter");
    assert.ok(invalidatedCount >= 1);
    const afterUpdate = repo.updateSession("legacy-claude", { model: "anthropic/claude-opus-4" });
    assert.equal(afterUpdate?.externalSessionId, undefined);
    assert.equal(afterUpdate?.externalSessionAccountId, "__invalidated__:openrouter");

    // 3. Queue follows current session prefs; mid-turn PATCH switch applies to the next (queued) turn
    const activeSess = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir,
      isScratch: true,
      nodeId: "node-1",
      title: "Queue Test",
      adapterId: "claude-code",
      accountId: "stali",
      model: "claude-sonnet-4-6",
      thinkingLevel: "high",
      permissionMode: "acceptEdits",
    });

    const activeTurnPromise = sessionManager.runTurn(
      {
        sessionId: activeSess.id,
        prompt: "hold-active",
        adapterId: "claude-code",
        accountId: "stali",
        model: "claude-sonnet-4-6",
        thinkingLevel: "high",
        permissionMode: "acceptEdits",
      },
      { awaitCompletion: true },
    );
    await waitUntil(() => firstTurnStarted);

    // Enqueue while session is on Stali + high
    sessionManager.enqueueMessage({
      sessionId: activeSess.id,
      prompt: "queued-for-stali",
      adapterId: "claude-code",
      accountId: "stali",
      model: "claude-sonnet-4-6",
      thinkingLevel: "high",
      permissionMode: "acceptEdits",
    });

    // PATCH switching Claude account while active succeeds (applies to the next turn;
    // the in-flight turn keeps its own Stali + high snapshot)
    const patchActive = await app.request(`/api/sessions/${activeSess.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: "openrouter" }),
    });
    assert.equal(patchActive.status, 200);
    const patchActiveBody = await patchActive.json();
    assert.equal(patchActiveBody.session.accountId, "openrouter");
    assert.equal(patchActiveBody.session.thinkingLevel, undefined);

    // Release active turn -> active turn ran Stali + high, queued turn uses the NEW selection (OpenRouter)
    releaseFirstTurn();
    await activeTurnPromise;
    await waitUntil(() => adapterCalls.some((c) => c.prompt.includes("queued-for-stali")));
    await waitUntil(() => !sessionManager.isSessionActive(activeSess.id));
    const activeCall = adapterCalls.find((c) => c.prompt === "hold-active");
    assert.equal(activeCall?.claudeProfileId, "stali");
    assert.equal(activeCall?.thinkingLevel, "high");
    const queuedCall = adapterCalls.find((c) => c.prompt.includes("queued-for-stali"));
    assert.equal(queuedCall?.claudeProfileId, "openrouter");
    assert.equal(queuedCall?.thinkingLevel, undefined);

    // Non-user triggers keep their snapshot: enqueue referencing a deleted/missing profile
    // fails explicitly instead of silently falling back
    sessionManager.enqueueMessage({
      sessionId: activeSess.id,
      prompt: "missing-profile-msg",
      adapterId: "claude-code",
      accountId: "deleted-profile",
      model: "claude-sonnet-4-6",
      permissionMode: "acceptEdits",
      trigger: "subagent",
    });
    await waitUntil(() => errors.some((e) => e.code === "CLAUDE_CODE_PROFILE_NOT_FOUND"));

    // Send now validates the session's CURRENT selection, not a stale queue snapshot:
    // a user message queued with a deleted-profile snapshot still sends with the current profile.
    sessionManager.pauseQueue(activeSess.id);
    const staleSnapshotMsg = sessionManager.enqueueMessage({
      sessionId: activeSess.id,
      prompt: "stale-snapshot-send-now",
      adapterId: "claude-code",
      accountId: "deleted-profile",
      model: "claude-sonnet-4-6",
      permissionMode: "acceptEdits",
    });
    const staleSendRes = await sessionManager.sendQueuedNow(activeSess.id, staleSnapshotMsg.id);
    assert.equal(staleSendRes.state, "sent");
    await waitUntil(() => adapterCalls.some((c) => c.prompt.includes("stale-snapshot-send-now")));
    await waitUntil(() => !sessionManager.isSessionActive(activeSess.id));
    const staleSendCall = adapterCalls.find((c) => c.prompt.includes("stale-snapshot-send-now"));
    assert.equal(staleSendCall?.claudeProfileId, "openrouter");

    // 4. Subagent catalog + alias + conflict check + supportsEffort: false clear
    const mcpTokenCfg = subagentMcpServer.registerTurnToken({
      sessionId: activeSess.id,
      turnId: "t-parent",
      sessionType: "main",
      permissionMode: "acceptEdits",
    });
    const mcpRes = await app.request("http://127.0.0.1:4100/internal/subagent-mcp", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4100",
        "content-type": "application/json",
        authorization: `Bearer ${mcpTokenCfg.bearerToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_subagent_models", arguments: { provider: "openrouter" } },
      }),
    });
    assert.equal(mcpRes.status, 200);
    const mcpJson = await mcpRes.json();
    const listText = mcpJson.result.content[0].text;
    assert.ok(listText.includes("claude-code"));
    assert.ok(listText.includes("openrouter"));

    const subagentCtx = { sessionId: activeSess.id, turnId: "t-parent", permissionMode: "acceptEdits" };

    // Conflict between adapter alias ("openrouter") and explicit accountId ("stali") must reject
    await assert.rejects(
      () =>
        subagentManager.spawnSubagent(subagentCtx, {
          role: "Conflict Test",
          prompt: "test",
          adapterId: "openrouter",
          accountId: "stali",
        }),
      /conflict|profile|alias|match/i,
    );

    // supportsEffort: false model rejects explicit thinkingLevel and does not inherit parent's thinkingLevel
    await assert.rejects(
      () =>
        subagentManager.spawnSubagent(subagentCtx, {
          role: "OR DeepSeek Invalid",
          prompt: "run ds",
          adapterId: "openrouter",
          model: "deepseek/deepseek-r1",
          thinkingLevel: "high",
        }),
      /does not support reasoning effort/i,
    );
    await subagentManager.spawnSubagent(subagentCtx, {
      role: "OR DeepSeek",
      prompt: "run ds",
      adapterId: "openrouter",
      model: "deepseek/deepseek-r1",
    });
    await waitUntil(() => adapterCalls.some((c) => c.model === "deepseek/deepseek-r1"));
    const dsCall = adapterCalls.find((c) => c.model === "deepseek/deepseek-r1");
    assert.equal(dsCall?.claudeProfileId, "openrouter");
    assert.equal(dsCall?.thinkingLevel, undefined);
  } finally {
    await sessionManager.abortAllAndShutdown();
    taskManager.shutdownAll();
    closeStudioDatabase(db);
    safeRemoveScratchDir("legacy-claude");
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("Claude effortOverride persistence lifecycle (PUT -> GET -> restart -> sync-models), null reset, legacy preserve, and origin switch", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-claude-effort-persist-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = tmpRoot;
  invalidateStoredConfigCache();

  const upstream1 = http.createServer((req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (urlPath === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            {
              id: "anthropic/claude-sonnet-4",
              name: "OR Claude Sonnet 4",
              context_length: 200_000,
              supported_parameters: ["reasoning"],
            },
            {
              id: "deepseek/deepseek-r1",
              name: "DeepSeek R1",
              context_length: 163_840,
            },
            {
              id: "claude-opus-4-6",
              name: "Opus 4.6",
              context_length: 200_000,
              supported_parameters: ["reasoning"],
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: {} }));
  });
  await new Promise((r) => upstream1.listen(0, "127.0.0.1", r));
  const port1 = upstream1.address().port;

  const upstream2 = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "glm-5.4" }] }));
  });
  await new Promise((r) => upstream2.listen(0, "127.0.0.1", r));
  const port2 = upstream2.address().port;

  const fakeBin = path.join(tmpRoot, "claude");
  fs.writeFileSync(fakeBin, "#!/usr/bin/env sh\nexit 0\n", { mode: 0o755 });

  const buildApp = () => {
    invalidateStoredConfigCache();
    const config = initRuntimeConfig();
    const svc = new ClaudeCodeService({
      config,
      claudeHomeDir: path.join(tmpRoot, "claude-home"),
      profilesRoot: path.join(tmpRoot, "claude-profiles"),
      cacheFilePath: path.join(tmpRoot, "claude-code-cache.json"),
      binaryPathOverride: fakeBin,
    });
    const app = new Hono();
    registerClaudeCodeRoutes(app, { claudeCodeService: svc });
    return { app, svc };
  };

  try {
    let { app } = buildApp();

    // 1. Create OpenRouter profile with newly-saved supportsEffort: false on Opus (must NOT mint effortOverride!)
    const createRes = await app.request("/api/claude-code/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "or-effort",
        label: "OpenRouter Effort",
        providerId: "openrouter",
        baseUrl: `http://127.0.0.1:${port1}`,
        authToken: "sk-or-effort-test",
        models: [
          { id: "deepseek/deepseek-r1", label: "DeepSeek R1", supportsEffort: false },
          { id: "anthropic/claude-sonnet-4", label: "Sonnet 4", supportsEffort: true },
          { id: "claude-opus-4-6", label: "Opus 4.6", supportsEffort: false },
        ],
        defaultModel: "anthropic/claude-sonnet-4",
      }),
    });
    assert.equal(createRes.status, 201);
    const createdProf = (await createRes.json()).status.profiles.find((p) => p.id === "or-effort");
    const createdOpus = createdProf.models.find((m) => m.id === "claude-opus-4-6");
    assert.equal(createdOpus.supportsEffort, false);
    assert.equal(createdOpus.effortOverride, undefined);

    // 1b. Gateway capability flip true -> false saved via PUT without effortOverride must NOT mint override
    const flipRes = await app.request("/api/claude-code/profiles/or-effort", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: [
          { id: "deepseek/deepseek-r1", label: "DeepSeek R1", supportsEffort: false },
          { id: "anthropic/claude-sonnet-4", label: "Sonnet 4", supportsEffort: false },
          { id: "claude-opus-4-6", label: "Opus 4.6", supportsEffort: false },
        ],
      }),
    });
    assert.equal(flipRes.status, 200);
    const flippedSonnet = (await flipRes.json()).status.profiles
      .find((p) => p.id === "or-effort")
      .models.find((m) => m.id === "anthropic/claude-sonnet-4");
    assert.equal(flippedSonnet.supportsEffort, false);
    assert.equal(flippedSonnet.effortOverride, undefined);

    // 2. PUT explicit effortOverride: "enabled" / "disabled", keep Opus legacy disabled without override
    const putRes = await app.request("/api/claude-code/profiles/or-effort", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: [
          { id: "deepseek/deepseek-r1", label: "DeepSeek R1", supportsEffort: true, effortOverride: "enabled" },
          { id: "anthropic/claude-sonnet-4", label: "Sonnet 4", supportsEffort: false, effortOverride: "disabled" },
          { id: "claude-opus-4-6", label: "Opus 4.6", supportsEffort: false },
        ],
      }),
    });
    assert.equal(putRes.status, 200);

    // GET before restart
    const get1 = await (await app.request("/api/claude-code/status")).json();
    const prof1 = get1.status.profiles.find((p) => p.id === "or-effort");
    assert.equal(prof1.models.find((m) => m.id === "deepseek/deepseek-r1")?.effortOverride, "enabled");
    assert.equal(prof1.models.find((m) => m.id === "deepseek/deepseek-r1")?.supportsEffort, true);
    assert.equal(prof1.models.find((m) => m.id === "anthropic/claude-sonnet-4")?.effortOverride, "disabled");
    assert.equal(prof1.models.find((m) => m.id === "anthropic/claude-sonnet-4")?.supportsEffort, false);
    assert.equal(prof1.models.find((m) => m.id === "claude-opus-4-6")?.effortOverride, undefined);

    // Restart #1 -> GET
    ({ app } = buildApp());
    const getRestart1 = await (await app.request("/api/claude-code/status")).json();
    const profR1 = getRestart1.status.profiles.find((p) => p.id === "or-effort");
    assert.equal(profR1.models.find((m) => m.id === "deepseek/deepseek-r1")?.effortOverride, "enabled");
    assert.equal(profR1.models.find((m) => m.id === "anthropic/claude-sonnet-4")?.effortOverride, "disabled");

    // sync-models -> GET -> Restart #2
    const syncRes = await app.request("/api/claude-code/profiles/or-effort/sync-models", {
      method: "POST",
    });
    assert.equal(syncRes.status, 200);
    const getAfterSync = await (await app.request("/api/claude-code/status")).json();
    const profSync = getAfterSync.status.profiles.find((p) => p.id === "or-effort");
    assert.equal(profSync.models.find((m) => m.id === "deepseek/deepseek-r1")?.supportsEffort, true);
    assert.equal(profSync.models.find((m) => m.id === "deepseek/deepseek-r1")?.effortOverride, "enabled");
    assert.equal(profSync.models.find((m) => m.id === "anthropic/claude-sonnet-4")?.supportsEffort, false);
    assert.equal(profSync.models.find((m) => m.id === "anthropic/claude-sonnet-4")?.effortOverride, "disabled");
    // Legacy non-Alibaba supportsEffort: false (no effortOverride) stays disabled across sync-models
    assert.equal(profSync.models.find((m) => m.id === "claude-opus-4-6")?.supportsEffort, false);
    assert.equal(profSync.models.find((m) => m.id === "claude-opus-4-6")?.effortOverride, undefined);

    ({ app } = buildApp());
    const getRestart2 = await (await app.request("/api/claude-code/status")).json();
    const profR2 = getRestart2.status.profiles.find((p) => p.id === "or-effort");
    assert.equal(profR2.models.find((m) => m.id === "deepseek/deepseek-r1")?.effortOverride, "enabled");
    assert.equal(profR2.models.find((m) => m.id === "anthropic/claude-sonnet-4")?.effortOverride, "disabled");

    // 3. Reset via effortOverride: null -> persists across restart
    const resetRes = await app.request("/api/claude-code/profiles/or-effort", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        models: [
          { id: "deepseek/deepseek-r1", label: "DeepSeek R1", effortOverride: null },
          { id: "anthropic/claude-sonnet-4", label: "Sonnet 4", effortOverride: null },
          { id: "claude-opus-4-6", label: "Opus 4.6", effortOverride: null },
        ],
      }),
    });
    assert.equal(resetRes.status, 200);
    ({ app } = buildApp());
    const getReset = await (await app.request("/api/claude-code/status")).json();
    const profReset = getReset.status.profiles.find((p) => p.id === "or-effort");
    assert.equal(profReset.models.find((m) => m.id === "deepseek/deepseek-r1")?.supportsEffort, false);
    assert.equal(profReset.models.find((m) => m.id === "deepseek/deepseek-r1")?.effortOverride, undefined);
    assert.equal(profReset.models.find((m) => m.id === "anthropic/claude-sonnet-4")?.supportsEffort, true);
    assert.equal(profReset.models.find((m) => m.id === "anthropic/claude-sonnet-4")?.effortOverride, undefined);
    assert.equal(profReset.models.find((m) => m.id === "claude-opus-4-6")?.supportsEffort, true);

    // 4. Origin switch without passing models recomputes effort cleanly for new provider
    const createSwitchRes = await app.request("/api/claude-code/profiles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "ali-switch",
        label: "Alibaba Switch",
        providerId: "alibaba",
        baseUrl: "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic",
        authToken: "sk-sp-switch",
        models: [
          { id: "auto", label: "Auto" },
          { id: "qwen3.8-flash", label: "Qwen3.8 Flash" },
        ],
      }),
    });
    assert.equal(createSwitchRes.status, 201);
    const aliBefore = (await createSwitchRes.json()).status.profiles.find((p) => p.id === "ali-switch");
    assert.equal(aliBefore.models.find((m) => m.id === "auto")?.supportsEffort, false);
    assert.deepEqual(
      aliBefore.models.find((m) => m.id === "qwen3.8-flash")?.thinkingLevels.map((l) => l.value),
      ["low", "medium", "xhigh"],
    );

    const switchOriginRes = await app.request("/api/claude-code/profiles/ali-switch", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providerId: "stali",
        baseUrl: `http://127.0.0.1:${port2}`,
        authToken: "sk-stali-switch",
      }),
    });
    assert.equal(switchOriginRes.status, 200);
    const aliAfter = (await switchOriginRes.json()).status.profiles.find((p) => p.id === "ali-switch");
    assert.equal(aliAfter.models.find((m) => m.id === "auto")?.supportsEffort, true);
    assert.deepEqual(
      aliAfter.models.find((m) => m.id === "qwen3.8-flash")?.thinkingLevels.map((l) => l.value),
      ["low", "medium", "high", "max"],
    );
  } finally {
    await new Promise((r) => upstream1.close(r));
    await new Promise((r) => upstream2.close(r));
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Legacy Alibaba Claude startup backfill upgrades effort metadata in memory while preserving env authToken fallback", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-claude-legacy-ali-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  const prevEnvToken = process.env.STUDIO_CLAUDE_AUTH_TOKEN;
  const prevEnvBase = process.env.STUDIO_CLAUDE_BASE_URL;
  process.env.STUDIO_CONFIG_DIR = tmpRoot;
  process.env.STUDIO_CLAUDE_AUTH_TOKEN = "sk-sp-legacy-env-token";
  delete process.env.STUDIO_CLAUDE_BASE_URL;
  invalidateStoredConfigCache();

  const fakeBin = path.join(tmpRoot, "claude");
  fs.writeFileSync(fakeBin, "#!/usr/bin/env sh\nexit 0\n", { mode: 0o755 });
  const configPath = path.join(tmpRoot, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify(
      {
        claudeCode: {
          baseUrl: "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic",
          authToken: "",
          defaultModel: "qwen3.8-flash",
          models: [
            {
              id: "auto",
              label: "Auto",
              supportsEffort: true,
              effortOverride: "enabled",
              thinkingLevels: [{ value: "high", name: "High" }],
            },
            { id: "qwen3.8-flash", label: "Qwen3.8 Flash", supportsEffort: false, thinkingLevels: [] },
            { id: "glm-5.4", label: "GLM 5.4", supportsEffort: false, thinkingLevels: [] },
          ],
        },
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );
  const diskBefore = fs.readFileSync(configPath, "utf8");

  try {
    const cfg = initRuntimeConfig();
    assert.equal(cfg.claudeCode.hasExplicitProfiles, false);

    const svc = new ClaudeCodeService({
      config: cfg,
      claudeHomeDir: path.join(tmpRoot, "claude-home"),
      profilesRoot: path.join(tmpRoot, "claude-profiles"),
      binaryPathOverride: fakeBin,
    });

    // Must NOT persist on startup or break hasExplicitProfiles / env auth fallback
    assert.equal(cfg.claudeCode.hasExplicitProfiles, false);
    assert.equal(cfg.claudeCode.authTokenSource, "env");
    assert.equal(fs.readFileSync(configPath, "utf8"), diskBefore);
    const creds = svc.getTurnCredentials("default");
    assert.equal(creds.providerId, "alibaba");
    assert.equal(creds.authToken, "sk-sp-legacy-env-token");

    const models = svc.getModels("default");
    const auto = models.find((m) => m.id === "auto");
    assert.equal(auto?.supportsEffort, false);
    assert.deepEqual(auto?.thinkingLevels, []);
    assert.equal(auto?.effortOverride, undefined);

    const q38 = models.find((m) => m.id === "qwen3.8-flash");
    assert.equal(q38?.supportsEffort, true);
    assert.deepEqual(
      q38?.thinkingLevels.map((l) => l.value),
      ["low", "medium", "xhigh"],
    );
    assert.equal(q38?.defaultThinkingLevel, "medium");

    const glm54 = models.find((m) => m.id === "glm-5.4");
    assert.equal(glm54?.supportsEffort, true);
    assert.deepEqual(
      glm54?.thinkingLevels.map((l) => l.value),
      ["low", "high", "max"],
    );
    assert.equal(glm54?.defaultThinkingLevel, "high");
  } finally {
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    if (prevEnvToken === undefined) delete process.env.STUDIO_CLAUDE_AUTH_TOKEN;
    else process.env.STUDIO_CLAUDE_AUTH_TOKEN = prevEnvToken;
    if (prevEnvBase === undefined) delete process.env.STUDIO_CLAUDE_BASE_URL;
    else process.env.STUDIO_CLAUDE_BASE_URL = prevEnvBase;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
