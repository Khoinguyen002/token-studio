import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { getRequestListener } from "@hono/node-server";
import { CodexAdapter } from "@studio/adapters";
import {
  getCodexReasoningConfig,
  getModelContextWindow,
  isGlmStrictReasoningEffortModel,
  normalizeReasoningEffortForModel,
  TOKEN_PLAN_MODELS,
} from "@studio/protocol";
import { resolveEffortSpec as resolveCanonicalEffortSpec } from "@studio/protocol";
import { Hono } from "hono";
import { LoggerBus } from "../../dist/logging/bus.js";
import {
  createAccumulator,
  finalizeToolCalls,
  hasAnthropicEffort,
  hasOpenAiReasoningEffort,
  isAnthropicEffortBadRequest,
  isOfficialAnthropicHost,
  isReasoningEffortBadRequest,
  LlmProxyManager,
  normalizeAnthropicEffortRequest,
  normalizeOpenAiReasoningRequest,
  parseSseDataEvent,
  stripAnthropicEffortRequest,
  stripOpenAiReasoningEffortOnly,
  stripOpenAiReasoningRequest,
} from "../../dist/logging/llm-proxy.js";
import { LogStore } from "../../dist/logging/store.js";

test("parseSseDataEvent + finalizeToolCalls does not double-count Responses API function_call events", () => {
  const acc = createAccumulator();

  // Simulate single tool call where item.id ("fc_1") differs from item.call_id ("call_1")
  parseSseDataEvent("openai", {
    type: "response.output_item.added",
    output_index: 0,
    item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "mcp__studio_node__node_read" },
  }, acc);
  parseSseDataEvent("openai", {
    type: "response.function_call_arguments.delta",
    item_id: "fc_1",
    output_index: 0,
    delta: '{"path":',
  }, acc);
  parseSseDataEvent("openai", {
    type: "response.function_call_arguments.delta",
    item_id: "fc_1",
    output_index: 0,
    delta: '"src/index.ts"}',
  }, acc);
  parseSseDataEvent("openai", {
    type: "response.output_item.done",
    output_index: 0,
    item: {
      id: "fc_1",
      type: "function_call",
      call_id: "call_1",
      name: "mcp__studio_node__node_read",
      arguments: '{"path":"src/index.ts"}',
    },
  }, acc);

  const single = finalizeToolCalls(acc);
  assert.equal(single.length, 1);
  assert.equal(single[0].id, "call_1");
  assert.equal(single[0].name, "mcp__studio_node__node_read");
  assert.deepEqual(single[0].arguments, { path: "src/index.ts" });

  // Simulate 3 parallel tool calls in one step -> count must be exact 3 (not 6)
  const acc3 = createAccumulator();
  for (let i = 0; i < 3; i++) {
    parseSseDataEvent("openai", {
      type: "response.output_item.added",
      output_index: i,
      item: { id: `fc_${i}`, type: "function_call", call_id: `call_${i}`, name: "node_read" },
    }, acc3);
    parseSseDataEvent("openai", {
      type: "response.function_call_arguments.delta",
      item_id: `fc_${i}`,
      output_index: i,
      delta: `{"path":"f${i}.ts"}`,
    }, acc3);
    parseSseDataEvent("openai", {
      type: "response.output_item.done",
      output_index: i,
      item: { id: `fc_${i}`, type: "function_call", call_id: `call_${i}`, name: "node_read", arguments: `{"path":"f${i}.ts"}` },
    }, acc3);
  }
  const parallel = finalizeToolCalls(acc3);
  assert.equal(parallel.length, 3);
  assert.deepEqual(parallel.map((x) => x.id), ["call_0", "call_1", "call_2"]);
});

test("VPN data is scoped to its turn and appears in list, detail and trace", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vpn-log-test-"));
  const store = new LogStore({ logsDir: tmp, redactContext: { getExactSecrets: () => [] } });
  try {
    for (const id of ["one", "two"]) {
      store.createLlmRequest({ id, sessionId: "session", turnId: id, traceId: id, stepIndex: 1,
        adapterId: "codex-openai", source: "wire_proxy", provider: "openai", endpoint: "/responses",
        startedAt: Date.now() });
    }
    const vpn = { node: "Windows", nodeId: "desktop", status: "Connected", protocol: "HTTP CONNECT",
      protocolSource: "observed", egressIp: "203.0.113.42", latencyMs: 321 };
    store.insertSystemLog({ subsystem: "agent", event: "vpn.egress", level: "info",
      sessionId: "session", turnId: "one", summary: "VPN probe", data: vpn });
    assert.deepEqual(store.listLlmRequests({ turnId: "one" })[0].vpn, vpn);
    assert.equal(store.listLlmRequests({ turnId: "two" })[0].vpn, undefined);
    assert.deepEqual((await store.getLlmRequestDetail("one")).vpn, vpn);
    assert.deepEqual((await store.getTurnTrace("one")).llmRequests[0].vpn, vpn);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("LogStore.recordToolCall links tool_executions.llm_request_id to latest turn llm_request", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-logstore-test-"));
  const store = new LogStore({ logsDir: tmp, redactContext: { getExactSecrets: () => [] } });
  try {
    store.createLlmRequest({
      id: "req-step-1",
      traceId: "tr-1",
      sessionId: "sess-1",
      turnId: "turn-1",
      stepIndex: 1,
      adapterId: "codex",
      source: "wire_proxy",
      provider: "openai",
      endpoint: "/responses",
      startedAt: 1000,
    });

    store.recordToolCall({
      sessionId: "sess-1",
      turnId: "turn-1",
      toolCallId: "item_0",
      toolName: "studio_node:node_read",
      input: { path: "a.ts" },
      startedAt: 1010,
    });

    store.createLlmRequest({
      id: "req-step-2",
      traceId: "tr-1",
      sessionId: "sess-1",
      turnId: "turn-1",
      stepIndex: 2,
      adapterId: "codex",
      source: "wire_proxy",
      provider: "openai",
      endpoint: "/responses",
      startedAt: 1100,
    });

    store.recordToolCall({
      sessionId: "sess-1",
      turnId: "turn-1",
      toolCallId: "item_1",
      toolName: "studio_node:node_edit",
      input: { path: "a.ts" },
      startedAt: 1110,
    });

    const trace = await store.getTurnTrace("turn-1");
    const byId = new Map(trace.toolExecutions.map((r) => [r.toolCallId, r]));
    assert.equal(byId.get("item_0")?.llmRequestId, "req-step-1");
    assert.equal(byId.get("item_1")?.llmRequestId, "req-step-2");
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseSseDataEvent merges Anthropic message_delta usage for Stali-style streams without clobbering message_start", () => {
  // 1. Stali-style stream: message_start has zeros, actual totals arrive in message_delta
  const staliAcc = createAccumulator();
  parseSseDataEvent(
    "anthropic",
    {
      type: "message_start",
      message: {
        model: "claude-sonnet-5-5",
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    },
    staliAcc,
  );
  parseSseDataEvent(
    "anthropic",
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: {
        input_tokens: 60_000,
        cache_read_input_tokens: 25_000,
        cache_creation_input_tokens: 0,
        output_tokens: 178,
      },
    },
    staliAcc,
  );
  assert.equal(staliAcc.usage.inputTokens, 85_000);
  assert.equal(staliAcc.usage.cachedTokens, 25_000);
  assert.equal(staliAcc.usage.cacheWriteTokens, 0);
  assert.equal(staliAcc.usage.outputTokens, 178);

  // 2. Standard Anthropic stream: message_start has totals, message_delta omits cache/input fields
  const anthropicAcc = createAccumulator();
  parseSseDataEvent(
    "anthropic",
    {
      type: "message_start",
      message: {
        model: "claude-sonnet-4",
        usage: {
          input_tokens: 1000,
          cache_read_input_tokens: 8500,
          cache_creation_input_tokens: 500,
          output_tokens: 1,
        },
      },
    },
    anthropicAcc,
  );
  parseSseDataEvent(
    "anthropic",
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 120 },
    },
    anthropicAcc,
  );
  assert.equal(anthropicAcc.usage.inputTokens, 10_000);
  assert.equal(anthropicAcc.usage.cachedTokens, 8500);
  assert.equal(anthropicAcc.usage.cacheWriteTokens, 500);
  assert.equal(anthropicAcc.usage.outputTokens, 120);

  // 3. Zero-placeholder guard: message_delta emits placeholder input_tokens: 0
  const zeroGuardAcc = createAccumulator();
  parseSseDataEvent(
    "anthropic",
    {
      type: "message_start",
      message: {
        model: "claude-sonnet-4",
        usage: {
          input_tokens: 1000,
          cache_read_input_tokens: 8500,
          cache_creation_input_tokens: 500,
        },
      },
    },
    zeroGuardAcc,
  );
  parseSseDataEvent(
    "anthropic",
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { input_tokens: 0, output_tokens: 90 },
    },
    zeroGuardAcc,
  );
  assert.equal(zeroGuardAcc.usage.inputTokens, 10_000);
  assert.equal(zeroGuardAcc.usage.cachedTokens, 8500);
  assert.equal(zeroGuardAcc.usage.cacheWriteTokens, 500);
  assert.equal(zeroGuardAcc.usage.outputTokens, 90);
});

test("parseSseDataEvent normalizes Anthropic usage and LogStore computes bounded cache hit & context window stats", () => {
  const anthropicAcc = createAccumulator();
  parseSseDataEvent("anthropic", {
    type: "message_start",
    message: {
      model: "claude-sonnet-4",
      usage: {
        input_tokens: 1000,
        cache_read_input_tokens: 8500,
        cache_creation_input_tokens: 500,
        output_tokens: 20,
      },
    },
  }, anthropicAcc);
  assert.equal(anthropicAcc.usage.inputTokens, 10_000);
  assert.equal(anthropicAcc.usage.cachedTokens, 8500);
  assert.equal(anthropicAcc.usage.cacheWriteTokens, 500);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-logstats-test-"));
  const store = new LogStore({ logsDir: tmp, redactContext: { getExactSecrets: () => [] } });
  try {
    const now = Date.now();
    // Legacy agy-acp multi-step turn with disjoint input_tokens (< cached_tokens) and no contextUsedTokens
    store.createLlmRequest({
      id: "agy-legacy",
      traceId: "tr-legacy",
      sessionId: "sess-legacy",
      turnId: "turn-legacy",
      stepIndex: 1,
      adapterId: "agy-acp",
      source: "adapter_events",
      provider: "unknown",
      endpoint: "adapter://agy-acp",
      startedAt: now - 5000,
    });
    store.finishLlmRequest("agy-legacy", {
      status: "completed",
      finishedAt: now - 4000,
      durationMs: 1000,
      toolCallCount: 123,
      usage: {
        inputTokens: 1_535_588,
        outputTokens: 159_639,
        cachedTokens: 16_503_705,
      },
    });

    const legacyStats = store.getSessionContextStats("sess-legacy");
    assert.equal(legacyStats.lastContextUsedTokens, null);
    assert.equal(legacyStats.contextWindowTokens, null);
    assert.equal(legacyStats.cacheHitRate, 91.5);
    assert.equal(legacyStats.coldMissCount, 0);

    // New agy-acp turn with normalized inputTokens + contextUsedTokens/contextWindowTokens from usage_update
    store.createLlmRequest({
      id: "agy-new",
      traceId: "tr-new",
      sessionId: "sess-new",
      turnId: "turn-new",
      stepIndex: 1,
      adapterId: "agy-acp",
      source: "adapter_events",
      provider: "unknown",
      endpoint: "adapter://agy-acp",
      startedAt: now - 2000,
    });
    store.finishLlmRequest("agy-new", {
      status: "completed",
      finishedAt: now - 1000,
      durationMs: 1000,
      toolCallCount: 40,
      usage: {
        inputTokens: 18_039_293,
        outputTokens: 159_639,
        cachedTokens: 16_503_705,
        contextUsedTokens: 145_000,
        contextWindowTokens: 1_048_576,
      },
    });

    const newStats = store.getSessionContextStats("sess-new");
    assert.equal(newStats.lastContextUsedTokens, 145_000);
    assert.equal(newStats.contextWindowTokens, 1_048_576);
    assert.equal(newStats.cacheHitRate, 91.5);

    const globalStats = store.getStats();
    assert.equal(globalStats.cacheHitRate, 91.5);
    assert.equal(globalStats.todayCacheHitRate, 91.5);
    assert.equal(globalStats.coldMissCount, 0);
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("protocol GLM 5.3+/5.4 catalog, context window, and reasoning_effort helpers", () => {
  const glm54 = TOKEN_PLAN_MODELS.find((m) => m.id === "glm-5.4");
  assert.ok(glm54, "glm-5.4 must be present in TOKEN_PLAN_MODELS");
  assert.equal(glm54.contextWindow, 1_000_000);
  assert.ok(glm54.capabilities.includes("vision"));

  assert.equal(getModelContextWindow("glm-5.4"), 1_000_000);
  assert.equal(getModelContextWindow("glm-5.3"), 1_000_000);
  assert.equal(getModelContextWindow("glm-5.5"), 1_000_000);
  assert.equal(getModelContextWindow("glm-5.2"), 262_144);

  for (const strictId of ["glm-5.3", "glm-5.4", "glm-5.3-flash", "ZHIPU/GLM-5.4", "glm-5.10", "glm-6"]) {
    assert.equal(isGlmStrictReasoningEffortModel(strictId), true, `expected strict for ${strictId}`);
  }
  for (const normalId of ["glm-5.2", "glm-5", "qwen4-max", "deepseek-v4-pro"]) {
    assert.equal(isGlmStrictReasoningEffortModel(normalId), false, `expected non-strict for ${normalId}`);
  }

  const glmCfg = getCodexReasoningConfig("glm-5.4");
  assert.equal(glmCfg.defaultLevel, "high");
  assert.deepEqual(glmCfg.supportedLevels.map((l) => l.effort), ["low", "high"]);

  const qwenCfg = getCodexReasoningConfig("qwen4-max");
  assert.equal(qwenCfg.defaultLevel, "medium");
  assert.deepEqual(qwenCfg.supportedLevels.map((l) => l.effort), ["low", "medium", "high"]);

  assert.equal(normalizeReasoningEffortForModel("glm-5.4", "medium"), "high");
  assert.equal(normalizeReasoningEffortForModel("glm-5.4", "minimal"), "low");
  assert.equal(normalizeReasoningEffortForModel("glm-5.4", "none"), "low");
  assert.equal(normalizeReasoningEffortForModel("glm-5.4", "xhigh"), "max");
  assert.equal(normalizeReasoningEffortForModel("glm-5.4", "low"), "low");
  assert.equal(normalizeReasoningEffortForModel("glm-5.4", "high"), "high");
  assert.equal(normalizeReasoningEffortForModel("glm-5.4", "max"), "max");
  assert.equal(normalizeReasoningEffortForModel("qwen4-max", "medium"), "medium");
  assert.equal(normalizeReasoningEffortForModel("qwen4-max", "none"), "none");
});

test("llm-proxy pure reasoning helpers normalize, strip, and match 400 errors", () => {
  const normResp = normalizeOpenAiReasoningRequest({
    model: "glm-5.4",
    reasoning: { effort: "medium", summary: "auto" },
  });
  assert.equal(normResp.mutated, true);
  assert.deepEqual(normResp.body.reasoning, { effort: "high", summary: "auto" });

  const normChat = normalizeOpenAiReasoningRequest({
    model: "glm-5.4",
    reasoning_effort: "medium",
  });
  assert.equal(normChat.mutated, true);
  assert.equal(normChat.body.reasoning_effort, "high");

  const normQwen = normalizeOpenAiReasoningRequest({
    model: "qwen4-max",
    reasoning: { effort: "medium" },
  });
  assert.equal(normQwen.mutated, false);

  const orig = {
    model: "custom-model",
    stream: true,
    reasoning: { effort: "medium" },
    reasoning_effort: "medium",
  };
  const stripped = stripOpenAiReasoningRequest(orig);
  assert.equal(stripped.stripped, true);
  assert.equal("reasoning" in stripped.body, false);
  assert.equal("reasoning_effort" in stripped.body, false);
  assert.equal(stripped.body.stream, true);
  assert.equal("reasoning" in orig, true);

  assert.equal(hasOpenAiReasoningEffort({ reasoning: { effort: "medium" } }), true);
  assert.equal(hasOpenAiReasoningEffort({ reasoning_effort: "low" }), true);
  assert.equal(hasOpenAiReasoningEffort({ reasoning: { summary: "auto" } }), false);

  assert.equal(
    isReasoningEffortBadRequest(
      400,
      '{"error":{"message":"<400> InternalError.Algo.InvalidParameter: Invalid value for parameter reasoning_effort."}}',
    ),
    true,
  );
  assert.equal(isReasoningEffortBadRequest(400, '{"error":{"message":"Invalid API key"}}'), false);
  assert.equal(isReasoningEffortBadRequest(500, "Invalid value for parameter reasoning_effort"), false);
});

async function startProxyHarness(onUpstreamRequest) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-proxy-test-"));
  const store = new LogStore({ logsDir: tmp, redactContext: { getExactSecrets: () => ["sk-real-secret"] } });
  const bus = new LoggerBus(store);
  const upstreamRequests = [];

  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw ? JSON.parse(raw) : null;
      const entry = { method: req.method, url: req.url, body: parsed };
      upstreamRequests.push(entry);
      onUpstreamRequest(entry, res, upstreamRequests.length);
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstream.address().port;

  let proxyServer;
  let proxyManager;
  const app = new Hono();
  app.all("/llm-proxy/*", (c) => proxyManager.handleProxyRequest(c));
  proxyServer = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const proxyPort = proxyServer.address().port;

  proxyManager = new LlmProxyManager({
    port: proxyPort,
    store,
    bus,
    redactContext: { getExactSecrets: () => ["sk-real-secret"] },
    anthropicUpstreamBase: `http://127.0.0.1:${upstreamPort}/apps/anthropic`,
    openaiUpstreamBase: `http://127.0.0.1:${upstreamPort}/v1`,
  });

  return {
    store,
    proxyManager,
    upstreamRequests,
    async cleanup() {
      proxyManager.disposeAll();
      await new Promise((resolve) => proxyServer.close(resolve));
      await new Promise((resolve) => upstream.close(resolve));
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function writeMinimalResponsesSse(res, model, text) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const sendEv = (type, payload) => {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`);
  };
  const msgItem = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text }],
  };
  sendEv("response.created", {
    response: { id: "resp_1", model, status: "in_progress", output: [] },
  });
  sendEv("response.output_item.added", {
    output_index: 0,
    item: { id: "msg_1", type: "message", role: "assistant", content: [] },
  });
  sendEv("response.output_text.delta", {
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    delta: text,
  });
  sendEv("response.output_item.done", {
    output_index: 0,
    item: msgItem,
  });
  sendEv("response.completed", {
    response: {
      id: "resp_1",
      model,
      status: "completed",
      output: [msgItem],
      usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
    },
  });
  res.end();
}

test("LlmProxyManager normalizes glm-5.4 reasoning effort and retries once on reasoning_effort 400", async () => {
  let scenario = "responses-glm";
  const harness = await startProxyHarness((_req, res, count) => {
    if (scenario === "responses-glm") {
      writeMinimalResponsesSse(res, "glm-5.4", "normalized-ok");
      return;
    }
    if (scenario === "chat-glm") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chat_1",
        model: "glm-5.4",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "chat-ok" } }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }));
      return;
    }
    if (scenario === "retry-on-400") {
      if (count === 1) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: { message: "<400> InternalError.Algo.InvalidParameter: Invalid value for parameter reasoning_effort." },
        }));
      } else {
        writeMinimalResponsesSse(res, "custom-strict-model", "fallback-ok");
      }
      return;
    }
    if (scenario === "other-400") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
    }
  });

  try {
    // 1. Responses API glm-5.4: medium -> high before upstream
    const ac1 = new AbortController();
    const cfg1 = harness.proxyManager.issueTurnProxyConfig({
      sessionId: "s-1",
      turnId: "t-1",
      traceId: "tr-1",
      adapterId: "codex",
      realApiKey: "sk-real-secret",
      turnAbortSignal: ac1.signal,
    });
    const res1 = await fetch(`${cfg1.openaiBaseUrl}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg1.ephemeralToken}`,
      },
      body: JSON.stringify({
        model: "glm-5.4",
        stream: true,
        reasoning: { effort: "medium", summary: "auto" },
        input: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.text();
    assert.ok(body1.includes("normalized-ok"));
    assert.equal(harness.upstreamRequests.length, 1);
    assert.deepEqual(harness.upstreamRequests[0].body.reasoning, { effort: "high", summary: "auto" });

    // 2. Chat Completions glm-5.4: reasoning_effort medium -> high
    scenario = "chat-glm";
    harness.upstreamRequests.length = 0;
    const res2 = await fetch(`${cfg1.openaiBaseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg1.ephemeralToken}`,
      },
      body: JSON.stringify({
        model: "glm-5.4",
        stream: false,
        reasoning_effort: "medium",
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res2.status, 200);
    const json2 = await res2.json();
    assert.equal(json2.choices[0].message.content, "chat-ok");
    assert.equal(harness.upstreamRequests.length, 1);
    assert.equal(harness.upstreamRequests[0].body.reasoning_effort, "high");

    // 3. Unlisted model gets reasoning_effort 400 -> proxy strips reasoning & retries once
    scenario = "retry-on-400";
    harness.upstreamRequests.length = 0;
    const res3 = await fetch(`${cfg1.openaiBaseUrl}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg1.ephemeralToken}`,
      },
      body: JSON.stringify({
        model: "custom-strict-model",
        stream: true,
        reasoning: { effort: "medium", summary: "auto" },
        input: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res3.status, 200);
    const body3 = await res3.text();
    assert.ok(body3.includes("fallback-ok"));
    assert.equal(harness.upstreamRequests.length, 2);
    assert.deepEqual(harness.upstreamRequests[0].body.reasoning, { effort: "medium", summary: "auto" });
    assert.equal("reasoning" in harness.upstreamRequests[1].body, false);
    assert.equal("reasoning_effort" in harness.upstreamRequests[1].body, false);

    const sysLogs = harness.store.listSystemLogs({ limit: 20 }).filter((l) => l.event === "llm.request.retry_without_reasoning");
    assert.equal(sysLogs.length, 1);

    // 4. Unrelated 400 -> no retry, forwards exact 400 body
    scenario = "other-400";
    harness.upstreamRequests.length = 0;
    const res4 = await fetch(`${cfg1.openaiBaseUrl}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cfg1.ephemeralToken}`,
      },
      body: JSON.stringify({
        model: "custom-strict-model",
        stream: true,
        reasoning: { effort: "medium", summary: "auto" },
        input: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(res4.status, 400);
    const body4 = await res4.text();
    assert.ok(body4.includes("Invalid API key"));
    assert.equal(harness.upstreamRequests.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("CodexAdapter.runTurn sends reasoning.effort=high for glm-5.4 and suppresses benign stdin stderr on turn.failed", async (t) => {
  const codexProbe = spawnSync("codex", ["--version"], { stdio: "ignore" });
  if (codexProbe.error || codexProbe.status !== 0) {
    if (process.env.CI_REQUIRE_CODEX === "1") {
      assert.fail("codex CLI binary is required when CI_REQUIRE_CODEX=1");
    }
    t.diagnostic("codex CLI not installed; skipping CodexAdapter glm-5.4 integration test");
    return;
  }

  let failWith400 = false;
  const capturedBodies = [];
  const directServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      capturedBodies.push(body);
      if (failWith400) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({
          error: { message: "<400> InternalError.Algo.InvalidParameter: Invalid value for parameter reasoning_effort." },
        }));
      } else {
        writeMinimalResponsesSse(res, "glm-5.4", "direct-ok");
      }
    });
  });
  await new Promise((resolve) => directServer.listen(0, "127.0.0.1", resolve));
  const directPort = directServer.address().port;

  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-glm-cfg-"));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-glm-work-"));
  const prevStudioConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = cfgDir;

  try {
    const adapter = new CodexAdapter();

    // 1. Direct to mock upstream (no proxy normalization) to prove CodexAdapter itself emits effort="high"
    const events1 = [];
    const res1 = await adapter.runTurn(
      {
        sessionId: "sess-glm-1",
        turnId: "turn-glm-1",
        prompt: "Reply ok",
        workspaceRoot: workDir,
        model: "glm-5.4",
        apiKey: "sk-real-secret",
        permissionMode: "plan",
        proxyConfig: {
          anthropicBaseUrl: `http://127.0.0.1:${directPort}/anthropic`,
          openaiBaseUrl: `http://127.0.0.1:${directPort}/v1`,
          ephemeralToken: "sk-test-token",
        },
      },
      (ev) => events1.push(ev),
      new AbortController().signal,
    );
    assert.equal(res1.aborted, false);
    assert.equal(capturedBodies.length, 1);
    assert.equal(capturedBodies[0].model, "glm-5.4");
    assert.equal(capturedBodies[0].reasoning?.effort, "high");
    assert.equal(events1.some((e) => e.type === "error"), false);

    // 2. When upstream returns 400 reasoning_effort error, CodexAdapter emits CODEX_TURN_ERROR
    // and resolves cleanly without rejecting with "Reading additional input from stdin..."
    failWith400 = true;
    const events2 = [];
    const res2 = await adapter.runTurn(
      {
        sessionId: "sess-glm-2",
        turnId: "turn-glm-2",
        prompt: "Reply ok",
        workspaceRoot: workDir,
        model: "glm-5.4",
        apiKey: "sk-real-secret",
        permissionMode: "plan",
        proxyConfig: {
          anthropicBaseUrl: `http://127.0.0.1:${directPort}/anthropic`,
          openaiBaseUrl: `http://127.0.0.1:${directPort}/v1`,
          ephemeralToken: "sk-test-token",
        },
      },
      (ev) => events2.push(ev),
      new AbortController().signal,
    );
    assert.equal(res2.aborted, false);
    assert.ok(capturedBodies.length >= 2);
    assert.ok(capturedBodies.every((b) => b.reasoning?.effort === "high"));
    const errEvents = events2.filter((e) => e.type === "error");
    assert.ok(errEvents.length >= 1);
    assert.ok(errEvents.every((e) => e.code === "CODEX_TURN_ERROR"));
    assert.ok(errEvents.some((e) => /reasoning_effort/.test(e.message)));
    assert.ok(errEvents.every((e) => !/Reading additional input from stdin/i.test(e.message)));
  } finally {
    if (prevStudioConfigDir === undefined) {
      delete process.env.STUDIO_CONFIG_DIR;
    } else {
      process.env.STUDIO_CONFIG_DIR = prevStudioConfigDir;
    }
    fs.rmSync(cfgDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
    await new Promise((resolve) => directServer.close(resolve));
  }
});

test("LogStore migrates legacy llm_requests schema with compatible-platform columns and round-trips metadata", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-logstore-migrate-"));
  const redactContext = { getExactSecrets: () => [] };
  try {
    const first = new LogStore({ logsDir: tmp, redactContext });
    first.close();

    // Simulate an existing logs.db created before provider metadata columns existed.
    const raw = new DatabaseSync(path.join(tmp, "logs.db"));
    raw.exec(`
      ALTER TABLE llm_requests DROP COLUMN provider_id;
      ALTER TABLE llm_requests DROP COLUMN profile_id;
      ALTER TABLE llm_requests DROP COLUMN upstream_origin;
      ALTER TABLE llm_requests DROP COLUMN auth_header_mode;
    `);
    raw.close();

    // Re-open twice to prove the ALTER guards are idempotent.
    const migrated = new LogStore({ logsDir: tmp, redactContext });
    migrated.close();
    const store = new LogStore({ logsDir: tmp, redactContext });
    try {
      store.createLlmRequest({
        id: "req-compat",
        traceId: "tr-compat",
        sessionId: "sess-compat",
        turnId: "turn-compat",
        stepIndex: 1,
        adapterId: "claude-code",
        source: "wire_proxy",
        provider: "anthropic",
        providerId: "alibaba",
        profileId: "alibaba-2",
        upstreamOrigin: "https://token-plan.ap-southeast-1.maas.aliyuncs.com",
        authHeaderMode: "bearer",
        endpoint: "/v1/messages",
        requestedModel: "qwen4-max-preview",
        streaming: true,
        startedAt: Date.now(),
        nightDiscountActive: true,
      });
      store.finishLlmRequest("req-compat", {
        status: "completed",
        finishedAt: Date.now(),
        durationMs: 1,
      });
      const detail = await store.getLlmRequestDetail("req-compat");
      assert.equal(detail?.providerId, "alibaba");
      assert.equal(detail?.profileId, "alibaba-2");
      assert.equal(detail?.upstreamOrigin, "https://token-plan.ap-southeast-1.maas.aliyuncs.com");
      assert.equal(detail?.authHeaderMode, "bearer");
      assert.equal(detail?.nightDiscountActive, true);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Effort request normalizers, strips, and error matchers preserve non-effort parameters", () => {
  // 1. stripOpenAiReasoningEffortOnly keeps reasoning.summary while removing effort
  const aliAutoSpec = resolveCanonicalEffortSpec({
    modelId: "auto",
    engine: "codex",
    providerId: "alibaba",
  });
  const oaiDisabled = normalizeOpenAiReasoningRequest(
    {
      model: "auto",
      reasoning: { effort: "high", summary: "auto" },
      reasoning_effort: "high",
      input: "hi",
    },
    { providerId: "alibaba", effortSpec: aliAutoSpec },
  );
  assert.equal(oaiDisabled.mutated, true);
  assert.deepEqual(oaiDisabled.body.reasoning, { summary: "auto" });
  assert.equal("reasoning_effort" in oaiDisabled.body, false);

  const summaryOnly = stripOpenAiReasoningEffortOnly({
    model: "auto",
    reasoning: { effort: "medium", summary: "concise" },
  });
  assert.equal(summaryOnly.stripped, true);
  assert.deepEqual(summaryOnly.body.reasoning, { summary: "concise" });

  // 2. Alibaba Qwen3.8 Flash on Anthropic maps high -> xhigh and preserves format + thinking
  const aliQwen38 = resolveCanonicalEffortSpec({
    modelId: "qwen3.8-flash",
    engine: "claude-code",
    providerId: "alibaba",
  });
  const antQwen38 = normalizeAnthropicEffortRequest(
    {
      model: "qwen3.8-flash",
      thinking: { type: "adaptive", display: "updates" },
      output_config: { effort: "high", format: { type: "json_schema" } },
      messages: [{ role: "user", content: "hi" }],
    },
    { providerId: "alibaba", effortSpec: aliQwen38 },
  );
  assert.equal(antQwen38.mutated, true);
  assert.deepEqual(antQwen38.body.output_config, {
    effort: "xhigh",
    format: { type: "json_schema" },
  });
  assert.deepEqual(antQwen38.body.thinking, { type: "adaptive", display: "updates" });

  // 3. stripAnthropicEffortRequest keeps output_config.format and NEVER deletes thinking
  const antAutoSpec = resolveCanonicalEffortSpec({
    modelId: "auto",
    engine: "claude-code",
    providerId: "alibaba",
  });
  const antStripped = normalizeAnthropicEffortRequest(
    {
      model: "auto",
      thinking: { type: "adaptive" },
      output_config: { effort: "high", format: { type: "json_schema" } },
      messages: [{ role: "user", content: "hi" }],
    },
    { providerId: "alibaba", effortSpec: antAutoSpec },
  );
  assert.equal(antStripped.mutated, true);
  assert.deepEqual(antStripped.body.output_config, { format: { type: "json_schema" } });
  assert.deepEqual(antStripped.body.thinking, { type: "adaptive" });
  assert.equal(hasAnthropicEffort(antStripped.body), false);

  const effortOnlyRemoved = stripAnthropicEffortRequest({
    model: "auto",
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  });
  assert.equal(effortOnlyRemoved.stripped, true);
  assert.equal("output_config" in effortOnlyRemoved.body, false);
  assert.deepEqual(effortOnlyRemoved.body.thinking, { type: "adaptive" });

  // 4. isAnthropicEffortBadRequest precision checks + official Anthropic host detection
  assert.equal(
    isAnthropicEffortBadRequest(400, JSON.stringify({ error: { param: "output_config.effort", message: "unsupported effort" } })),
    true,
  );
  assert.equal(
    isAnthropicEffortBadRequest(400, "Model qwen-test does not support output_config.effort"),
    true,
  );
  assert.equal(
    isAnthropicEffortBadRequest(400, "output_config.effort: Extra inputs are not permitted"),
    true,
  );
  assert.equal(
    isAnthropicEffortBadRequest(400, "output_config.effort: Input should be 'low', 'medium' or 'high'"),
    true,
  );
  assert.equal(
    isAnthropicEffortBadRequest(400, JSON.stringify({ error: { param: "output_config.format.schema", message: "invalid output_config.effort hint" } })),
    false,
  );
  assert.equal(
    isAnthropicEffortBadRequest(400, JSON.stringify({ error: { param: "max_tokens", message: "invalid output_config.effort hint" } })),
    false,
  );
  assert.equal(
    isAnthropicEffortBadRequest(400, "Additional effort is required to parse your JSON"),
    false,
  );
  assert.equal(
    isAnthropicEffortBadRequest(400, "thinking.budget_tokens must be >= 1024"),
    false,
  );
  assert.equal(isOfficialAnthropicHost("api.anthropic.com"), true);
  assert.equal(isOfficialAnthropicHost(" API.ANTHROPIC.COM "), true);
  assert.equal(isOfficialAnthropicHost("coding-intl.dashscope.aliyuncs.com"), false);
  assert.equal(isOfficialAnthropicHost("127.0.0.1"), false);
});

test("LlmProxyManager Anthropic effort: strips disabled model, normalizes Qwen3.8, and retries once on effort 400", async () => {
  let scenario = "ok-json";
  const harness = await startProxyHarness((_req, res, count) => {
    if (scenario === "retry-effort-400" && count === 1) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            param: "output_config.effort",
            message: "Unsupported value for output_config.effort",
          },
        }),
      );
      return;
    }
    if (scenario === "format-400") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: {
            type: "invalid_request_error",
            param: "output_config.format.schema",
            message: "Invalid JSON schema in output_config.format",
          },
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "qwen3.8-flash",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "anthropic-ok" }],
        usage: { input_tokens: 12, output_tokens: 4 },
      }),
    );
  });

  try {
    // 1. Disabled model ("auto") on Alibaba strips output_config.effort proactively while preserving format & thinking
    const ac1 = new AbortController();
    const autoSpec = resolveCanonicalEffortSpec({
      modelId: "auto",
      engine: "claude-code",
      providerId: "alibaba",
    });
    const cfgAuto = harness.proxyManager.issueTurnProxyConfig({
      sessionId: "s-ant-1",
      turnId: "t-ant-1",
      traceId: "tr-ant-1",
      adapterId: "claude-code",
      providerId: "alibaba",
      realApiKey: "sk-real-secret",
      selectedModelId: "auto",
      selectedModelEffortSpec: autoSpec,
      turnAbortSignal: ac1.signal,
    });
    const resAuto = await fetch(`${cfgAuto.anthropicBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": cfgAuto.ephemeralToken,
      },
      body: JSON.stringify({
        model: "auto",
        max_tokens: 128,
        thinking: { type: "adaptive", display: "updates" },
        output_config: { effort: "high", format: { type: "json_schema" } },
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(resAuto.status, 200);
    assert.equal(harness.upstreamRequests.length, 1);
    assert.deepEqual(harness.upstreamRequests[0].body.output_config, { format: { type: "json_schema" } });
    assert.deepEqual(harness.upstreamRequests[0].body.thinking, { type: "adaptive", display: "updates" });

    // 2. Qwen3.8 Flash on Alibaba normalizes high -> xhigh before upstream
    harness.upstreamRequests.length = 0;
    const ac2 = new AbortController();
    const q38Spec = resolveCanonicalEffortSpec({
      modelId: "qwen3.8-flash",
      engine: "claude-code",
      providerId: "alibaba",
    });
    const cfgQ38 = harness.proxyManager.issueTurnProxyConfig({
      sessionId: "s-ant-2",
      turnId: "t-ant-2",
      traceId: "tr-ant-2",
      adapterId: "claude-code",
      providerId: "alibaba",
      realApiKey: "sk-real-secret",
      selectedModelId: "qwen3.8-flash",
      selectedModelEffortSpec: q38Spec,
      turnAbortSignal: ac2.signal,
    });
    const resQ38 = await fetch(`${cfgQ38.anthropicBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": cfgQ38.ephemeralToken,
      },
      body: JSON.stringify({
        model: "qwen3.8-flash",
        max_tokens: 128,
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(resQ38.status, 200);
    assert.equal(harness.upstreamRequests.length, 1);
    assert.deepEqual(harness.upstreamRequests[0].body.output_config, { effort: "xhigh" });

    // 3. Upstream 400 on output_config.effort retries once without effort while keeping format & thinking
    scenario = "retry-effort-400";
    harness.upstreamRequests.length = 0;
    const ac3 = new AbortController();
    const cfgRetry = harness.proxyManager.issueTurnProxyConfig({
      sessionId: "s-ant-3",
      turnId: "t-ant-3",
      traceId: "tr-ant-3",
      adapterId: "claude-code",
      providerId: "custom",
      realApiKey: "sk-real-secret",
      selectedModelId: "custom-model",
      turnAbortSignal: ac3.signal,
    });
    const resRetry = await fetch(`${cfgRetry.anthropicBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": cfgRetry.ephemeralToken,
      },
      body: JSON.stringify({
        model: "custom-model",
        max_tokens: 128,
        thinking: { type: "adaptive" },
        output_config: { effort: "high", format: { type: "json_schema" } },
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(resRetry.status, 200);
    const jsonRetry = await resRetry.json();
    assert.equal(jsonRetry.content[0].text, "anthropic-ok");
    assert.equal(harness.upstreamRequests.length, 2);
    assert.deepEqual(harness.upstreamRequests[0].body.output_config, {
      effort: "high",
      format: { type: "json_schema" },
    });
    assert.deepEqual(harness.upstreamRequests[1].body.output_config, {
      format: { type: "json_schema" },
    });
    assert.deepEqual(harness.upstreamRequests[1].body.thinking, { type: "adaptive" });
    const antRetryLogs = harness.store
      .listSystemLogs({ limit: 20 })
      .filter((l) => l.event === "llm.request.retry_without_reasoning");
    assert.equal(antRetryLogs.length, 1);

    // 4. Upstream 400 on output_config.format must NOT retry
    scenario = "format-400";
    harness.upstreamRequests.length = 0;
    const resFormat400 = await fetch(`${cfgRetry.anthropicBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": cfgRetry.ephemeralToken,
      },
      body: JSON.stringify({
        model: "custom-model",
        max_tokens: 128,
        output_config: { effort: "high", format: { type: "json_schema" } },
        messages: [{ role: "user", content: "hi" }],
      }),
    });
    assert.equal(resFormat400.status, 400);
    assert.equal(harness.upstreamRequests.length, 1);
  } finally {
    await harness.cleanup();
  }
});
