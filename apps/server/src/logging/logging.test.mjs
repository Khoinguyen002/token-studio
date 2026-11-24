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
