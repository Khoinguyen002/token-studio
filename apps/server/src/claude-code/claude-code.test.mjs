import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getRequestListener } from "@hono/node-server";
import { AdapterRegistry, ClaudeCodeAdapter, normalizeClaudeToolName } from "@studio/adapters";
import {
  DEFAULT_CLAUDE_CODE_MODELS,
  DEFAULT_PROVIDER_CONCURRENCY_LIMITS,
  getModelContextWindow,
  normalizeClaudeBaseUrl,
  resolveClaudeAuthHeaderMode,
} from "@studio/protocol";
import { Hono } from "hono";
import {
  ClaudeCodeService,
  parseContextLabel,
  parseGamikeyPricingHtml,
  parseModelsPayload,
  parseVietnameseDecimal,
} from "../../dist/claude-code/service.js";
import { invalidateStoredConfigCache } from "../../dist/config.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { LoggerBus } from "../../dist/logging/bus.js";
import { LlmProxyManager, normalizeAnthropicGatewayRequest } from "../../dist/logging/llm-proxy.js";
import { maskSecretValue, redactString } from "../../dist/logging/redact.js";
import { LogStore } from "../../dist/logging/store.js";
import { registerClaudeCodeRoutes } from "../../dist/routes/claude-code.js";
import { SubagentManager } from "../../dist/subagents/manager.js";

test("normalizeClaudeBaseUrl, resolveClaudeAuthHeaderMode, and getModelContextWindow handle gateways & variants", () => {
  assert.equal(normalizeClaudeBaseUrl("  https://ai.gamikey.com/v1/  "), "https://ai.gamikey.com");
  assert.equal(normalizeClaudeBaseUrl("https://ai.gamikey.com/V1"), "https://ai.gamikey.com");
  assert.equal(normalizeClaudeBaseUrl("https://api.anthropic.com/"), "https://api.anthropic.com");
  assert.equal(normalizeClaudeBaseUrl("https://gw.example.com/proxy"), "https://gw.example.com/proxy");

  assert.equal(resolveClaudeAuthHeaderMode("https://api.anthropic.com", "auto"), "x-api-key");
  assert.equal(resolveClaudeAuthHeaderMode("https://ai.gamikey.com", "auto"), "bearer");
  assert.equal(resolveClaudeAuthHeaderMode("https://api.anthropic.com", "auth-token"), "bearer");
  assert.equal(resolveClaudeAuthHeaderMode("https://ai.gamikey.com", "api-key"), "x-api-key");

  assert.equal(getModelContextWindow("claude-sonnet-4-6"), 200_000);
  assert.equal(getModelContextWindow("claude-opus-4-6[1m]"), 1_000_000);
  assert.equal(getModelContextWindow("claude-sonnet-4-6-1m"), 1_000_000);
  assert.equal(normalizeClaudeToolName("mcp__studio_node__node_read"), "studio_node:node_read");
  assert.equal(normalizeClaudeToolName("mcp__my_ext__query"), "my_ext:query");
  assert.equal(normalizeClaudeToolName("Bash"), "Bash");
});

test("ClaudeCodeService persists 0600 config, masks tokens, tests gateways, fetches models, and routes HTTP APIs", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-claude-svc-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = tmpRoot;
  invalidateStoredConfigCache();

  // Mock binary so checkAvailability / getStatus does not depend on host PATH in unit assertion
  const fakeBin = path.join(tmpRoot, "claude");
  fs.writeFileSync(
    fakeBin,
    "#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log('2.1.351 (Claude Code)'); process.exit(0); }\n",
    { mode: 0o755 },
  );

  const requests = [];
  let failModelsWith404 = false;
  const mockServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      requests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        xApiKey: req.headers["x-api-key"],
        body: body ? JSON.parse(body) : null,
      });
      if (req.url === "/v1/models") {
        if (failModelsWith404) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "models endpoint disabled" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { id: "claude-sonnet-4-6", display_name: "Claude Sonnet 4.6" },
              { id: "claude-custom-5", display_name: "Claude Custom 5" },
            ],
          }),
        );
        return;
      }
      if (req.url === "/v1/messages") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            content: [{ type: "text", text: "Debug Gamikey Proxy" }],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const mockPort = mockServer.address().port;

  const runtimeConfig = {
    claudeCode: {
      baseUrl: "",
      baseUrlSource: "none",
      authToken: "",
      authTokenSource: "none",
      authMode: "auto",
      defaultModel: "claude-sonnet-4-6",
      models: DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m })),
    },
  };

  const svc = new ClaudeCodeService({
    config: runtimeConfig,
    claudeHomeDir: path.join(tmpRoot, "claude-home"),
    binaryPathOverride: fakeBin,
  });

  const app = new Hono();
  registerClaudeCodeRoutes(app, { claudeCodeService: svc });

  try {
    const initRes = await app.request("/api/claude-code/status");
    assert.equal(initRes.status, 200);
    const initJson = await initRes.json();
    assert.equal(initJson.status.installed, true);
    assert.equal(initJson.status.version, "2.1.351 (Claude Code)");
    assert.equal(initJson.status.configured, false);
    assert.equal(initJson.status.authTokenMasked, null);

    // Save config with trailing /v1 -> normalized & token never echoed in raw form
    const realToken = "sk-gamikey-super-secret-987654";
    const putRes = await app.request("/api/claude-code/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${mockPort}/v1/`,
        authToken: realToken,
        authMode: "auto",
        defaultModel: "claude-custom-5",
        models: [
          {
            id: "claude-custom-5",
            label: "Claude Custom 5",
            contextWindow: 1_000_000,
            supportsEffort: true,
          },
        ],
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = await putRes.json();
    assert.equal(putJson.status.baseUrl, `http://127.0.0.1:${mockPort}`);
    assert.equal(putJson.status.configured, true);
    assert.equal(putJson.status.authTokenConfigured, true);
    assert.equal(putJson.status.defaultModel, "claude-custom-5");
    assert.equal(putJson.status.models[0].contextWindow, 1_000_000);
    assert.ok(putJson.status.models[0].thinkingLevels.length > 0);
    assert.ok(!JSON.stringify(putJson).includes(realToken));
    const stat = fs.statSync(path.join(tmpRoot, "config.json"));
    assert.equal(stat.mode & 0o777, 0o600);

    // Update other field without resending authToken -> keeps saved token
    await app.request("/api/claude-code/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ authMode: "auth-token" }),
    });
    assert.equal(runtimeConfig.claudeCode.authToken, realToken);

    // Test connection (/v1/models 200)
    const testRes = await app.request("/api/claude-code/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(testRes.status, 200);
    const testJson = await testRes.json();
    assert.equal(testJson.ok, true);
    assert.equal(testJson.discoveredModelsCount, 2);
    assert.equal(requests[0].auth, `Bearer ${realToken}`);

    // Fallback when /v1/models returns 404 -> probes POST /v1/messages
    failModelsWith404 = true;
    const fallbackRes = await app.request("/api/claude-code/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ authMode: "api-key" }),
    });
    assert.equal(fallbackRes.status, 200);
    const fallbackJson = await fallbackRes.json();
    assert.equal(fallbackJson.ok, true);
    assert.equal(fallbackJson.resolvedAuthHeader, "x-api-key");
    const msgReq = requests.find((r) => r.method === "POST" && r.url === "/v1/messages");
    assert.equal(msgReq.xApiKey, realToken);
    assert.equal(msgReq.body.model, "claude-custom-5");

    // Fetch models endpoint
    failModelsWith404 = false;
    const fetchRes = await app.request("/api/claude-code/models/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(fetchRes.status, 200);
    const fetchJson = await fetchRes.json();
    assert.equal(fetchJson.ok, true);
    assert.equal(fetchJson.models.length, 2);

    // Auto-title via Claude Messages API
    const titleOut = await svc.generateSessionTitle({
      prompt: "Help me debug Gamikey API proxy",
      sessionModel: "claude-custom-5",
    });
    assert.equal(titleOut.title, "Debug Gamikey Proxy");

    // Secret redaction check
    const redactCtx = {
      getExactSecrets: () => [{ value: realToken, mask: maskSecretValue(realToken) }],
    };
    const scrubbed = redactString(`Header was Bearer ${realToken}`, redactCtx);
    assert.ok(!scrubbed.includes(realToken));

    // Clear token
    const clrRes = await app.request("/api/claude-code/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clearAuthToken: true }),
    });
    const clrJson = await clrRes.json();
    assert.equal(clrJson.status.configured, false);
    assert.equal(clrJson.status.authTokenConfigured, false);
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("LlmProxyManager routes dynamic claude-code upstreamBaseUrl & authHeaderMode cleanly and records Anthropic SSE usage", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-claude-proxy-"));
  const store = new LogStore({ logsDir: tmp });
  const bus = new LoggerBus(store);
  const captured = [];

  const upstream = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      captured.push({
        url: req.url,
        authorization: req.headers.authorization,
        xApiKey: req.headers["x-api-key"],
        body: raw ? JSON.parse(raw) : null,
      });
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_1",
            model: "claude-sonnet-4-6",
            usage: { input_tokens: 120, cache_read_input_tokens: 800, cache_creation_input_tokens: 50 },
          },
        })}\n\n`,
      );
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Pong" },
        })}\n\n`,
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 12 },
        })}\n\n`,
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
      res.end();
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
    redactContext: {
      getExactSecrets: () => [
        { value: "sk-gamikey-secret-abc", mask: "sk-gam…abc" },
        { value: "sk-ant-secret-xyz", mask: "sk-ant…xyz" },
      ],
    },
  });

  try {
    // Case 1: Custom Base URL with trailing /v1 + bearer mode (Gamikey) -> no duplicate /v1/v1!
    const ac1 = new AbortController();
    const cfg1 = proxyManager.issueTurnProxyConfig({
      sessionId: "sess-c1",
      turnId: "turn-c1",
      traceId: "trace-c1",
      adapterId: "claude-code",
      realApiKey: "sk-gamikey-secret-abc",
      providerId: "gamikey",
      profileId: "gamikey-prof",
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      authHeaderMode: "bearer",
      turnAbortSignal: ac1.signal,
    });

    const res1 = await fetch(`${cfg1.anthropicBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg1.ephemeralToken}`,
      },
      body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res1.status, 200);
    await res1.text();
    proxyManager.releaseTurnProxyConfig(cfg1.ephemeralToken);

    assert.equal(captured[0].url, "/v1/messages");
    assert.equal(captured[0].authorization, "Bearer sk-gamikey-secret-abc");
    assert.equal(captured[0].xApiKey, undefined);

    const logs = store.listLlmRequests({ turnId: "turn-c1", limit: 5 });
    assert.equal(logs.length, 1);
    assert.equal(logs[0].adapterId, "claude-code");
    assert.equal(logs[0].providerId, "gamikey");
    assert.equal(logs[0].profileId, "gamikey-prof");
    assert.equal(logs[0].upstreamOrigin, `http://127.0.0.1:${upstreamPort}`);
    assert.equal(logs[0].authHeaderMode, "bearer");
    assert.equal(logs[0].nightDiscountActive, false);
    assert.equal(logs[0].usage?.inputTokens, 970); // 120 + 800 + 50
    assert.equal(logs[0].usage?.cachedTokens, 800);
    assert.equal(logs[0].usage?.cacheWriteTokens, 50);
    assert.equal(logs[0].usage?.outputTokens, 12);

    // Case 2: Official Anthropic x-api-key mode
    const ac2 = new AbortController();
    const cfg2 = proxyManager.issueTurnProxyConfig({
      sessionId: "sess-c2",
      turnId: "turn-c2",
      traceId: "trace-c2",
      adapterId: "claude-code",
      realApiKey: "sk-ant-secret-xyz",
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      authHeaderMode: "x-api-key",
      turnAbortSignal: ac2.signal,
    });

    const res2 = await fetch(`${cfg2.anthropicBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": cfg2.ephemeralToken,
      },
      body: JSON.stringify({ model: "claude-opus-4-6", stream: true, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res2.status, 200);
    await res2.text();
    proxyManager.releaseTurnProxyConfig(cfg2.ephemeralToken);

    assert.equal(captured[1].url, "/v1/messages");
    assert.equal(captured[1].xApiKey, "sk-ant-secret-xyz");
    assert.equal(captured[1].authorization, undefined);

    // Case 3: Non-official Anthropic gateway folds mid-conversation role="system" into user <system-reminder>
    const ac3 = new AbortController();
    const cfg3 = proxyManager.issueTurnProxyConfig({
      sessionId: "sess-c3",
      turnId: "turn-c3",
      traceId: "trace-c3",
      adapterId: "claude-code",
      realApiKey: "sk-gamikey-secret-abc",
      upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
      authHeaderMode: "bearer",
      turnAbortSignal: ac3.signal,
    });

    const res3 = await fetch(`${cfg3.anthropicBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg3.ephemeralToken}`,
      },
      body: JSON.stringify({
        model: "claude-haiku-5-5",
        stream: true,
        messages: [
          { role: "user", content: "Hi" },
          {
            role: "system",
            content: [{ type: "text", text: "# Env", cache_control: { type: "ephemeral" } }],
            output_config: { effort: "high" },
          },
        ],
      }),
    });
    assert.equal(res3.status, 200);
    await res3.text();
    proxyManager.releaseTurnProxyConfig(cfg3.ephemeralToken);

    assert.equal(captured[2].body.messages.length, 1);
    assert.equal(captured[2].body.messages[0].role, "user");
    assert.equal(captured[2].body.messages[0].output_config, undefined);
    assert.deepEqual(captured[2].body.messages[0].content, [
      { type: "text", text: "Hi" },
      { type: "text", text: "<system-reminder>\n# Env\n</system-reminder>", cache_control: { type: "ephemeral" } },
    ]);
  } finally {
    proxyManager.disposeAll();
    await new Promise((resolve) => proxyServer.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("normalizeAnthropicGatewayRequest folds mid-conversation system messages while keeping cache prefixes byte-identical", () => {
  // 1) No-op when messages contain no role="system"
  const cleanPayload = {
    model: "claude-haiku-5-5",
    messages: [
      { role: "user", content: "Hello" },
      { role: "assistant", content: [{ type: "text", text: "Hi" }] },
    ],
  };
  const noop = normalizeAnthropicGatewayRequest(cleanPayload);
  assert.equal(noop.mutated, false);
  assert.equal(noop.body, cleanPayload);

  // 2) Step 1 vs Step 2 prefix invariance (trailing <total_tokens> + # Env)
  const step1 = normalizeAnthropicGatewayRequest({
    model: "claude-haiku-5-5",
    messages: [
      { role: "user", content: "Hi" },
      {
        role: "system",
        content: [{ type: "text", text: "# Env", cache_control: { type: "ephemeral" } }],
        output_config: { effort: "high" },
      },
    ],
  });
  const step2 = normalizeAnthropicGatewayRequest({
    model: "claude-haiku-5-5",
    messages: [
      { role: "user", content: "Hi" },
      { role: "system", content: "# Env", output_config: { effort: "high" } },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "n", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      {
        role: "system",
        content: [
          {
            type: "text",
            text: "<total_tokens>15000000 tokens left</total_tokens>",
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ],
  });

  assert.equal(step1.mutated, true);
  assert.equal(step2.mutated, true);
  assert.equal(
    step1.body.messages.some((m) => m.role === "system"),
    false,
  );
  assert.equal(
    step2.body.messages.some((m) => m.role === "system"),
    false,
  );
  assert.equal(step1.body.messages[0].output_config, undefined);

  const stripCacheControl = (msg) => ({
    ...msg,
    content: msg.content.map(({ cache_control: _cc, ...rest }) => rest),
  });
  assert.deepEqual(stripCacheControl(step1.body.messages[0]), stripCacheControl(step2.body.messages[0]));
  assert.deepEqual(step2.body.messages[2].content, [
    { type: "tool_result", tool_use_id: "t1", content: "ok" },
    {
      type: "text",
      text: "<system-reminder>\n<total_tokens>15000000 tokens left</total_tokens>\n</system-reminder>",
      cache_control: { type: "ephemeral" },
    },
  ]);

  // 3) Standalone role="system" at index 0 merges before following user message with tool_result first
  const leadingSys = normalizeAnthropicGatewayRequest({
    model: "claude-haiku-5-5",
    messages: [
      { role: "system", content: "Notice A" },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "done" }] },
    ],
  });
  assert.equal(leadingSys.mutated, true);
  assert.equal(leadingSys.body.messages.length, 1);
  assert.equal(leadingSys.body.messages[0].role, "user");
  assert.deepEqual(leadingSys.body.messages[0].content, [
    { type: "tool_result", tool_use_id: "t2", content: "done" },
    { type: "text", text: "<system-reminder>\nNotice A\n</system-reminder>" },
  ]);
});

test("ClaudeCodeAdapter enforces Pure Hub flags, isolated config dir, MCP cleanup, and parses stream-json events", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-claude-adapter-"));
  const workDir = path.join(tmp, "work");
  const claudeHome = path.join(tmp, "claude-home");
  fs.mkdirSync(workDir, { recursive: true });

  const capturedLog = path.join(tmp, "captured.json");
  const fakeClaude = path.join(tmp, "claude");
  fs.writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const mcpArg = args.find((a) => a.startsWith("--mcp-config="));
const mcpPath = mcpArg ? mcpArg.slice("--mcp-config=".length) : null;
const mcpJson = mcpPath ? JSON.parse(fs.readFileSync(mcpPath, "utf8")) : null;
const mcpMode = mcpPath ? (fs.statSync(mcpPath).mode & 0o777) : null;
fs.writeFileSync(${JSON.stringify(capturedLog)}, JSON.stringify({
  args,
  mcpPath,
  mcpMode,
  mcpJson,
  env: {
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
    ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
    CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN || null,
    NO_PROXY: process.env.NO_PROXY,
  }
}));
const lines = [
  { type: "system", subtype: "init", session_id: "claude-ext-99" },
  { type: "stream_event", session_id: "claude-ext-99", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Step 1" } } },
  { type: "assistant", session_id: "claude-ext-99", message: { usage: { input_tokens: 400, cache_read_input_tokens: 200, cache_creation_input_tokens: 100 }, content: [{ type: "thinking", thinking: "Step 1" }, { type: "tool_use", id: "toolu_1", name: "mcp__studio_node__node_read", input: { path: "README.md" } }] } },
  { type: "user", session_id: "claude-ext-99", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "hello readme", is_error: false }] } },
  { type: "stream_event", session_id: "claude-ext-99", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Done." } } },
  { type: "assistant", session_id: "claude-ext-99", message: { usage: { input_tokens: 550, cache_read_input_tokens: 250, cache_creation_input_tokens: 0 }, content: [{ type: "text", text: "Done." }] } },
  { type: "result", subtype: "success", session_id: "claude-ext-99", is_error: false, usage: { input_tokens: 950, output_tokens: 40, cache_read_input_tokens: 450, cache_creation_input_tokens: 100 }, modelUsage: { "claude-sonnet-4-6": { contextWindow: 200000 } } },
];
for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");
`,
    { mode: 0o755 },
  );

  try {
    const adapter = new ClaudeCodeAdapter({
      binaryPathOverride: fakeClaude,
      getConfigDir: () => claudeHome,
    });
    const events = [];
    let observedExtId;
    const prevOAuth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "should-not-leak";

    try {
      const result = await adapter.runTurn(
        {
          sessionId: "sess-1",
          turnId: "turn-1",
          prompt: "-inspect README",
          workspaceRoot: workDir,
          model: "claude-sonnet-4-6",
          thinkingLevel: "high",
          apiKey: "",
          permissionMode: "plan",
          systemPrompt: "Custom prompt",
          proxyConfig: {
            anthropicBaseUrl: "http://127.0.0.1:4310/llm-proxy/anthropic",
            openaiBaseUrl: "http://127.0.0.1:4310/llm-proxy/openai/v1",
            ephemeralToken: "sk-studio-proxy-123",
          },
          nodeMcp: {
            url: "http://127.0.0.1:4310/internal/node-mcp",
            bearerToken: "node-tok",
            envVarName: "STUDIO_NODE_MCP_TOKEN",
            nodeName: "VPS",
          },
          taskMcp: {
            url: "http://127.0.0.1:4310/internal/mcp",
            bearerToken: "task-tok",
            envVarName: "STUDIO_TASK_MCP_TOKEN",
          },
          conversationsMcp: {
            url: "http://127.0.0.1:4310/internal/conversations-mcp",
            bearerToken: "conv-tok",
            envVarName: "STUDIO_CONV_MCP_TOKEN",
          },
          subagentMcp: {
            url: "http://127.0.0.1:4310/internal/subagent-mcp",
            bearerToken: "sub-tok",
            envVarName: "STUDIO_SUBAGENT_MCP_TOKEN",
          },
          onExternalSessionId: (id) => {
            observedExtId = id;
          },
        },
        (ev) => events.push(ev),
        new AbortController().signal,
      );

      assert.equal(result.aborted, false);
      assert.equal(result.externalSessionId, "claude-ext-99");
      assert.equal(observedExtId, "claude-ext-99");
    } finally {
      if (prevOAuth === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prevOAuth;
    }

    const cap = JSON.parse(fs.readFileSync(capturedLog, "utf8"));
    // Pure Hub flags & env checks
    assert.ok(cap.args.includes("--tools"));
    assert.equal(cap.args[cap.args.indexOf("--tools") + 1], "WebSearch,WebFetch");
    assert.ok(cap.args.includes("--strict-mcp-config"));
    assert.ok(cap.args.includes("--effort"));
    assert.equal(cap.args[cap.args.indexOf("--effort") + 1], "high");
    assert.equal(cap.args[cap.args.indexOf("--permission-mode") + 1], "bypassPermissions");
    assert.equal(cap.args[cap.args.indexOf("--") + 1], "-inspect README");
    assert.equal(cap.mcpMode, 0o600);
    assert.ok(cap.mcpJson.mcpServers.studio_node);
    assert.ok(cap.mcpJson.mcpServers.studio_tasks);
    assert.ok(cap.mcpJson.mcpServers.studio_conversations);
    assert.ok(cap.mcpJson.mcpServers.studio_subagent);
    // Temp MCP file must be deleted after turn finishes
    assert.equal(fs.existsSync(cap.mcpPath), false);
    assert.equal(cap.env.CLAUDE_CONFIG_DIR, claudeHome);
    assert.equal(cap.env.CLAUDE_CODE_OAUTH_TOKEN, null);
    assert.equal(cap.env.ANTHROPIC_AUTH_TOKEN, "sk-studio-proxy-123");

    // Stream event assertions (no duplicate streamed thinking/text!)
    const thinking = events.filter((e) => e.type === "thinking_delta");
    const texts = events.filter((e) => e.type === "text_delta");
    const toolCall = events.find((e) => e.type === "tool_call");
    const toolResult = events.find((e) => e.type === "tool_result");
    const usage = events.find((e) => e.type === "usage");

    assert.equal(thinking.length, 1);
    assert.equal(texts.length, 1);
    assert.equal(toolCall.toolName, "studio_node:node_read");
    assert.equal(toolResult.toolName, "studio_node:node_read");
    assert.equal(toolResult.output, "hello readme");
    assert.equal(usage.usage.inputTokens, 1500); // 950 + 450 + 100
    assert.equal(usage.usage.outputTokens, 40);
    assert.equal(usage.usage.cachedTokens, 450);
    assert.equal(usage.usage.cacheWriteTokens, 100);
    assert.equal(usage.usage.contextUsedTokens, 800); // last step: 550 + 250 + 0
    assert.equal(usage.usage.contextWindowTokens, 200_000);
    assert.equal(usage.usage.totalCostNote, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodeAdapter falls back to stream_event message_delta usage for contextUsedTokens when message_start is zero", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-claude-delta-ctx-"));
  const workDir = path.join(tmp, "work");
  const claudeHome = path.join(tmp, "claude-home");
  fs.mkdirSync(workDir, { recursive: true });

  const fakeClaude = path.join(tmp, "claude");
  fs.writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const lines = [
  { type: "system", subtype: "init", session_id: "claude-delta-1" },
  { type: "assistant", session_id: "claude-delta-1", message: { usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [{ type: "tool_use", id: "toolu_step1", name: "WebSearch", input: { query: "test" } }] } },
  { type: "stream_event", session_id: "claude-delta-1", event: { type: "message_delta", usage: { input_tokens: 5000, cache_read_input_tokens: 0, output_tokens: 50 } } },
  { type: "user", session_id: "claude-delta-1", message: { content: [{ type: "tool_result", tool_use_id: "toolu_step1", content: "ok", is_error: false }] } },
  { type: "assistant", session_id: "claude-delta-1", message: { usage: { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, content: [{ type: "text", text: "Done." }] } },
  { type: "stream_event", session_id: "claude-delta-1", event: { type: "message_delta", usage: { input_tokens: 4000, cache_read_input_tokens: 2500, cache_creation_input_tokens: 500, output_tokens: 80 } } },
  { type: "result", subtype: "success", session_id: "claude-delta-1", is_error: false, usage: { input_tokens: 9000, output_tokens: 130, cache_read_input_tokens: 2500, cache_creation_input_tokens: 500 }, modelUsage: { "claude-sonnet-5-5": { contextWindow: 1000000 } } },
];
for (const l of lines) process.stdout.write(JSON.stringify(l) + "\\n");
`,
    { mode: 0o755 },
  );

  try {
    const adapter = new ClaudeCodeAdapter({
      binaryPathOverride: fakeClaude,
      getConfigDir: () => claudeHome,
    });
    const events = [];
    await adapter.runTurn(
      {
        sessionId: "sess-delta",
        turnId: "turn-delta",
        prompt: "hi",
        workspaceRoot: workDir,
        model: "claude-sonnet-5-5",
        apiKey: "",
        permissionMode: "plan",
        proxyConfig: {
          anthropicBaseUrl: "http://127.0.0.1:4310/llm-proxy/anthropic",
          openaiBaseUrl: "http://127.0.0.1:4310/llm-proxy/openai/v1",
          ephemeralToken: "sk-studio-proxy-123",
        },
      },
      (ev) => events.push(ev),
      new AbortController().signal,
    );

    const usage = events.find((e) => e.type === "usage");
    assert.ok(usage);
    assert.equal(usage.usage.contextUsedTokens, 7000); // last step only: 4000 + 2500 + 500 (not 12000 sum)
    assert.equal(usage.usage.contextWindowTokens, 1_000_000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("SubagentManager lists and resolves claude-code provider and aliases", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-claude-sub-"));
  const db = openStudioDatabase(path.join(tmp, "studio.db"));
  const repo = new StudioRepository(db);
  const registry = new AdapterRegistry({
    maxConcurrentAgents: 2,
    providerConcurrencyLimits: DEFAULT_PROVIDER_CONCURRENCY_LIMITS,
    opencode: { getServerUrl: () => "http://127.0.0.1:4096" },
    acp: { getCommand: () => ({ command: "qwen", args: ["--acp"] }) },
  });
  const bus = new LoggerBus(new LogStore({ logsDir: path.join(tmp, "logs") }));
  const claudeCodeService = new ClaudeCodeService({
    config: {
      claudeCode: {
        baseUrl: "https://ai.gamikey.com",
        baseUrlSource: "config",
        authToken: "sk-gamikey-subagent-test",
        authTokenSource: "config",
        authMode: "auto",
        defaultModel: "claude-sonnet-4-6",
        models: DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m })),
      },
    },
    claudeHomeDir: path.join(tmp, "claude-home"),
  });

  const subMgr = new SubagentManager({
    repo,
    sessionHost: {
      isSessionActive: () => false,
      getSessionWithLiveState: () => null,
      runTurn: async () => {},
      abortTurn: () => false,
      abortAndWait: async () => {},
      enqueueMessage: () => {
        throw new Error("unused");
      },
      sendQueuedNow: async () => ({ ok: true, state: "sent", abortedActive: false, waitingTools: [] }),
      getRuntimeDefaultsSafe: () => ({ apiKey: "" }),
      broadcast: () => {},
    },
    wakeupDispatcher: { markSuppress: () => {} },
    registry,
    claudeCodeService,
    modelCatalog: { getModels: async () => ({ models: [] }) },
    config: {
      tokenPlanApiKey: "",
      enabledModels: null,
      defaultAdapter: "claude-code",
      defaultModel: "claude-sonnet-4-6",
      defaultThinkingLevel: "medium",
    },
    bus,
  });

  try {
    const hint = subMgr.getCachedProviderHintLine();
    assert.match(hint, /claude-code \(Anthropic Compat, default: claude-sonnet-4-6/);

    const list = await subMgr.listValidModels({ provider: "gamikey" });
    assert.equal(list.length, 1);
    assert.equal(list[0].adapterId, "claude-code");
    assert.equal(list[0].available, true);
    assert.equal(list[0].defaultModel, "claude-sonnet-4-6");
    assert.ok(list[0].models.some((m) => m.id === "claude-opus-4-6" && m.thinkingLevels.includes("max")));
  } finally {
    closeStudioDatabase(db);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ClaudeCodeAdapter cleans up 0600 temp MCP config on abort and kills process", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-claude-abort-"));
  const workDir = path.join(tmp, "work");
  const claudeHome = path.join(tmp, "claude-home");
  fs.mkdirSync(workDir, { recursive: true });
  const mcpPathFile = path.join(tmp, "mcp-path.txt");

  const fakeClaude = path.join(tmp, "claude");
  fs.writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const fs = require("node:fs");
const mcpArg = process.argv.find((a) => a.startsWith("--mcp-config="));
fs.writeFileSync(${JSON.stringify(mcpPathFile)}, mcpArg ? mcpArg.slice("--mcp-config=".length) : "");
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-abort-1" }) + "\\n");
setInterval(() => {}, 1000);
`,
    { mode: 0o755 },
  );

  try {
    const adapter = new ClaudeCodeAdapter({
      binaryPathOverride: fakeClaude,
      getConfigDir: () => claudeHome,
    });
    const ac = new AbortController();
    const timer = setInterval(() => {
      if (fs.existsSync(mcpPathFile) && fs.readFileSync(mcpPathFile, "utf8").trim()) {
        clearInterval(timer);
        ac.abort();
      }
    }, 30);

    const res = await adapter.runTurn(
      {
        sessionId: "sess-abort",
        turnId: "turn-abort",
        prompt: "sleep forever",
        workspaceRoot: workDir,
        model: "claude-sonnet-4-6",
        apiKey: "",
        permissionMode: "acceptEdits",
        claudeCodeConfig: {
          baseUrl: "https://ai.gamikey.com",
          authToken: "sk-test",
          authHeaderMode: "bearer",
          configDir: claudeHome,
        },
        nodeMcp: {
          url: "http://127.0.0.1:4310/internal/node-mcp",
          bearerToken: "tok",
          envVarName: "STUDIO_NODE_MCP_TOKEN",
          nodeName: "VPS",
        },
      },
      () => {},
      ac.signal,
    );
    clearInterval(timer);
    assert.equal(res.aborted, true);
    const createdMcpPath = fs.readFileSync(mcpPathFile, "utf8").trim();
    assert.ok(createdMcpPath);
    assert.equal(fs.existsSync(createdMcpPath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseVietnameseDecimal, parseContextLabel, parseGamikeyPricingHtml, and parseModelsPayload parse pricing & metadata", () => {
  assert.equal(parseVietnameseDecimal("5,00"), 5);
  assert.equal(parseVietnameseDecimal("0,10"), 0.1);
  assert.equal(parseVietnameseDecimal("0.075"), 0.075);
  assert.equal(parseVietnameseDecimal("—"), undefined);
  assert.equal(parseVietnameseDecimal("-"), undefined);

  assert.equal(parseContextLabel("1M"), 1_000_000);
  assert.equal(parseContextLabel("1,05M"), 1_050_000);
  assert.equal(parseContextLabel("200K"), 200_000);
  assert.equal(parseContextLabel("—"), undefined);

  const sampleHtml = `
    <div class="rt-row">
      <span class="rt-m"><img src="/a.svg" alt=""/><span><b>Claude Opus 4.6</b><span class="mono">claude-opus-4-6</span></span></span>
      <span class="r mono rt-ctx" data-l="Ngữ cảnh">1M</span>
      <span class="rt-grp"><span class="r mono rt-p" data-l="Vào">5,00</span><span class="r mono rt-p" data-l="Ra">25,00</span><span class="r mono rt-p" data-l="Đọc cache">0,50</span><span class="r mono rt-p" data-l="Ghi cache">—</span></span>
      <button type="button" class="rt-tg"></button>
    </div>
    <div class="rt-row">
      <span class="rt-m"><span><b>GPT-6 Luna</b><span class="mono">gpt-6-luna</span></span></span>
      <span class="r mono rt-ctx" data-l="Ngữ cảnh">1,05M</span>
      <span class="rt-grp"><span class="r mono rt-p" data-l="Vào">0,10</span><span class="r mono rt-p" data-l="Ra">0,50</span><span class="r mono rt-p" data-l="Đọc cache">0,01</span><span class="r mono rt-p" data-l="Ghi cache">0,02</span></span>
      <button type="button" class="rt-tg"></button>
    </div>
    <div class="rt-row">
      <span class="rt-m"><span><b>No Price Row</b><span class="mono">free-model</span></span></span>
      <span class="r mono rt-ctx" data-l="Ngữ cảnh">200K</span>
      <span class="rt-grp"><span class="r mono rt-p" data-l="Vào">—</span><span class="r mono rt-p" data-l="Ra">—</span><span class="r mono rt-p" data-l="Đọc cache">—</span><span class="r mono rt-p" data-l="Ghi cache">—</span></span>
      <button type="button" class="rt-tg"></button>
    </div>
  `;
  const priceMap = parseGamikeyPricingHtml(sampleHtml);
  assert.equal(priceMap.size, 2);
  const opus = priceMap.get("claude-opus-4-6");
  assert.equal(opus?.contextWindow, 1_000_000);
  assert.deepEqual(opus?.pricing, {
    inputPerMillion: 5,
    outputPerMillion: 25,
    cacheReadPerMillion: 0.5,
    currency: "USD",
    source: "web",
    sourceLabel: "Gamikey",
    providerId: "gamikey",
  });
  const luna = priceMap.get("gpt-6-luna");
  assert.equal(luna?.contextWindow, 1_050_000);
  assert.equal(luna?.pricing.cacheWritePerMillion, 0.02);

  const parsedModels = parseModelsPayload({
    data: [
      {
        id: "gpt-6-luna",
        name: "GPT-6 Luna",
        context_length: 1_048_576,
        reasoning_efforts: ["low", "medium", "high", "xhigh"],
      },
      {
        id: "claude-opus-5-thinking",
        name: "Claude Opus 5 Thinking",
        context_length: 0, // zero should fall back cleanly
        pricing: {
          prompt: "0.000003",
          completion: "0.000015",
          input_cache_read: "0.0000003",
        },
      },
    ],
  });
  assert.equal(parsedModels.length, 2);
  assert.equal(parsedModels[0].contextWindow, 1_048_576);
  assert.deepEqual(
    parsedModels[0].thinkingLevels?.map((l) => l.value),
    ["low", "medium", "high", "xhigh"],
  );
  assert.equal(parsedModels[1].contextWindow, 200_000);
  assert.deepEqual(parsedModels[1].pricing, {
    inputPerMillion: 3,
    outputPerMillion: 15,
    cacheReadPerMillion: 0.3,
    currency: "USD",
    source: "api",
  });
});

test("ClaudeCodeService enriches pricing + context via pricingPageUrlOverride and probes balance & billing fallbacks", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-claude-pricing-quota-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = tmpRoot;
  invalidateStoredConfigCache();

  const fakeBin = path.join(tmpRoot, "claude");
  fs.writeFileSync(
    fakeBin,
    "#!/usr/bin/env node\nif (process.argv.includes('--version')) { console.log('2.1.351 (Claude Code)'); process.exit(0); }\n",
    { mode: 0o755 },
  );

  let mode = "gamikey-balance";
  let balanceHits = 0;
  let usageHits = 0;
  const mockServer = http.createServer((req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    if (urlPath === "/bang-gia") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`
        <div class="rt-row">
          <span class="rt-m"><span><b>Claude Sonnet 5.5</b><span class="mono">claude-sonnet-5-5</span></span></span>
          <span class="r mono rt-ctx" data-l="Ngữ cảnh">1M</span>
          <span class="rt-grp"><span class="r mono rt-p" data-l="Vào">2,00</span><span class="r mono rt-p" data-l="Ra">10,00</span><span class="r mono rt-p" data-l="Đọc cache">0,10</span><span class="r mono rt-p" data-l="Ghi cache">—</span></span>
          <button type="button"></button>
        </div>
      `);
      return;
    }
    if (urlPath === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          data: [
            { id: "Claude-Sonnet-5-5", name: "Claude Sonnet 5.5", context_length: 0 },
            {
              id: "gpt-6.2-sol",
              name: "GPT-6.2 Sol",
              context_length: 1_050_000,
              reasoning_efforts: ["low", "high", "max"],
              pricing: { inputPerMillion: 2, outputPerMillion: 10 },
            },
          ],
        }),
      );
      return;
    }
    if (urlPath === "/v1/gamikey/balance") {
      balanceHits += 1;
      if (mode === "gamikey-balance") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "gamikey.balance",
            limit_usd: 25,
            spent_usd: 7.5,
            remaining_usd: 17.5,
            expires_at: "2027-01-01T00:00:00.000Z",
            status: "active",
            updated_at: "2026-12-17T00:00:00.000Z",
          }),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Not found" } }));
      return;
    }
    if (urlPath === "/v1/dashboard/billing/subscription") {
      if (mode === "billing-fallback") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            object: "billing_subscription",
            hard_limit_usd: 50,
            access_until: 1798761600,
          }),
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Not found" } }));
      return;
    }
    if (urlPath === "/v1/dashboard/billing/usage") {
      usageHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          object: "list",
          total_usage: 1234.5, // cents -> $12.345
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const mockPort = mockServer.address().port;

  const runtimeConfig = {
    claudeCode: {
      baseUrl: `http://127.0.0.1:${mockPort}`,
      baseUrlSource: "config",
      authToken: "sk-gamikey-quota-test-123456",
      authTokenSource: "config",
      authMode: "auth-token",
      defaultModel: "claude-sonnet-4-6",
      models: DEFAULT_CLAUDE_CODE_MODELS.map((m) => ({ ...m })),
    },
  };

  const svc = new ClaudeCodeService({
    config: runtimeConfig,
    claudeHomeDir: path.join(tmpRoot, "claude-home"),
    binaryPathOverride: fakeBin,
    pricingPageUrlOverride: `http://127.0.0.1:${mockPort}/bang-gia`,
  });

  const app = new Hono();
  registerClaudeCodeRoutes(app, { claudeCodeService: svc });

  try {
    // 1. fetchModels merges API pricing + Gamikey HTML fallback (case-insensitive) + persists via PUT
    const fetched = await svc.fetchModels();
    assert.equal(fetched.ok, true);
    assert.equal(fetched.pricingSource, "mixed");
    assert.equal(fetched.pricedModelsCount, 2);
    const sonnet = fetched.models.find((m) => m.id === "Claude-Sonnet-5-5");
    assert.equal(sonnet?.contextWindow, 1_000_000);
    assert.deepEqual(sonnet?.pricing, {
      inputPerMillion: 2,
      outputPerMillion: 10,
      cacheReadPerMillion: 0.1,
      currency: "USD",
      source: "web",
      sourceLabel: "Gamikey",
      providerId: "gamikey",
    });
    const gpt = fetched.models.find((m) => m.id === "gpt-6.2-sol");
    assert.equal(gpt?.contextWindow, 1_050_000);
    assert.deepEqual(
      gpt?.thinkingLevels?.map((l) => l.value),
      ["low", "high", "max"],
    );
    assert.equal(gpt?.pricing?.source, "api");

    const putRes = await app.request("/api/claude-code/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        baseUrl: `http://127.0.0.1:${mockPort}`,
        authToken: "sk-gamikey-quota-test-123456",
        authMode: "auth-token",
        models: fetched.models,
        defaultModel: "Claude-Sonnet-5-5",
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = await putRes.json();
    assert.equal(putJson.status.models[0].pricing.inputPerMillion, 2);

    // 1b. getStatus() auto-enriches pre-existing saved Gamikey models that lacked pricing & 1M context
    await app.request("/api/claude-code/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        models: [
          {
            id: "claude-sonnet-5-5",
            label: "Claude Sonnet 5.5",
            contextWindow: 200_000,
            supportsEffort: true,
          },
        ],
        defaultModel: "claude-sonnet-5-5",
      }),
    });
    const enrichedStatusJson = await (await app.request("/api/claude-code/status")).json();
    assert.equal(enrichedStatusJson.status.models[0].contextWindow, 1_000_000);
    assert.deepEqual(enrichedStatusJson.status.models[0].pricing, {
      inputPerMillion: 2,
      outputPerMillion: 10,
      cacheReadPerMillion: 0.1,
      currency: "USD",
      source: "web",
      sourceLabel: "Gamikey",
      providerId: "gamikey",
    });

    // 2. GET /api/claude-code/quota -> Gamikey balance primary path + 60s cache + status attachment
    const q1Res = await app.request("/api/claude-code/quota");
    assert.equal(q1Res.status, 200);
    const q1Json = await q1Res.json();
    assert.equal(q1Json.quota.available, true);
    assert.equal(q1Json.quota.source, "gamikey-balance");
    assert.equal(q1Json.quota.limitUsd, 25);
    assert.equal(q1Json.quota.spentUsd, 7.5);
    assert.equal(q1Json.quota.remainingUsd, 17.5);
    assert.equal(q1Json.quota.remainingPercent, 70);
    assert.equal(q1Json.quota.status, "active");

    // Second call hits 60s cache (balanceHits stays 1)
    await app.request("/api/claude-code/quota");
    assert.equal(balanceHits, 1);

    const statusJson = await (await app.request("/api/claude-code/status")).json();
    assert.equal(statusJson.status.quota.remainingUsd, 17.5);

    // 3. Billing subscription + usage fallback (?refresh=1 forces re-probe)
    mode = "billing-fallback";
    const q2Json = await (await app.request("/api/claude-code/quota?refresh=1")).json();
    assert.equal(q2Json.quota.available, true);
    assert.equal(q2Json.quota.source, "billing-subscription");
    assert.equal(q2Json.quota.limitUsd, 50);
    assert.equal(q2Json.quota.spentUsd, 12.345);
    assert.equal(q2Json.quota.remainingUsd, 37.655);
    assert.equal(usageHits, 1);

    // 4. Unsupported gateway (both return 404)
    mode = "unsupported";
    const q3Json = await (await app.request("/api/claude-code/quota?refresh=1")).json();
    assert.equal(q3Json.quota.available, false);
    assert.equal(q3Json.quota.unsupported, true);

    // 5. Official Anthropic enforces origin-change guard (400 without fresh token), strips foreign pricing, and skips probing cleanly
    await assert.rejects(
      () => svc.updateConfig({ baseUrl: "https://api.anthropic.com", authMode: "auto" }),
      (err) => err?.status === 400,
    );
    const switched = await svc.updateConfig({
      baseUrl: "https://api.anthropic.com",
      authToken: "sk-ant-switch-test-123456",
      authMode: "auto",
    });
    assert.equal(switched.models.find((m) => m.id === "claude-sonnet-5-5")?.pricing, undefined);
    const hitsBeforeAnthropic = balanceHits;
    const q4Json = await (await app.request("/api/claude-code/quota?refresh=1")).json();
    assert.equal(q4Json.quota.available, false);
    assert.equal(q4Json.quota.unsupported, true);
    assert.equal(balanceHits, hitsBeforeAnthropic);
  } finally {
    await new Promise((resolve) => mockServer.close(resolve));
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
