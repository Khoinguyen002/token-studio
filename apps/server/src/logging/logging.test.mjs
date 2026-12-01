import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createAccumulator, finalizeToolCalls, parseSseDataEvent } from "../../dist/logging/llm-proxy.js";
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
