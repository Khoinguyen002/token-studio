import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { ConversationsMcpServer } from "../../dist/conversations/mcp-server.js";
import {
  closeStudioDatabase,
  openStudioDatabase,
  recoverInterruptedTurns,
} from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { LogStore } from "../../dist/logging/store.js";
import { TaskMcpServer } from "../../dist/tasks/mcp-server.js";
import { ScheduleManager } from "../../dist/tasks/schedule-manager.js";
import { BackgroundTaskManager } from "../../dist/tasks/task-manager.js";

async function callMcp(app, token, method, params, host = "127.0.0.1:4100") {
  const res = await app.request(`http://${host}/internal/conversations-mcp`, {
    method: "POST",
    headers: {
      host,
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

test("DB schema v20 indexes turns in turns_fts and removes them on cascade delete", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-conv-fts-"));
  const db = openStudioDatabase(path.join(root, "studio.db"));
  const repo = new StudioRepository(db);
  try {
    const version = db.prepare("PRAGMA user_version").get();
    assert.equal(Number(version.user_version), 22);

    const parent = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: root,
      isScratch: true,
      nodeId: "node-1",
      title: "Kubernetes Rollout Investigation",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
    });
    repo.createTurn({
      id: "turn-main-1",
      sessionId: parent.id,
      trigger: "user",
      prompt: "Check IngressController timeout in staging",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
      status: "running",
      startedAt: 1000,
    });
    repo.finishTurn("turn-main-1", {
      thinking: "",
      text: "Found upstream keepalive_timeout mismatch on envoy gateway.",
      tools: [{ id: "tc1", name: "studio_node:node_read", input: { path: "k8s/ingress.yaml" }, output: "ok" }],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: 2000,
      durationMs: 1000,
    });

    const child = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: root,
      isScratch: true,
      nodeId: "node-1",
      title: "Envoy Subagent",
      adapterId: "codex-openai",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
      sessionType: "sub",
      parentSessionId: parent.id,
      parentTurnId: "turn-main-1",
      subagentRole: "Config Reviewer",
    });
    repo.createTurn({
      id: "turn-sub-1",
      sessionId: child.id,
      trigger: "subagent",
      prompt: "Verify keepalive header on envoy",
      adapterId: "codex-openai",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
      status: "running",
      startedAt: 1500,
    });
    repo.finishTurn("turn-sub-1", {
      thinking: "",
      text: "Confirmed keepalive header set to 65s.",
      tools: [],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: 1800,
      durationMs: 300,
    });

    // Main list hides subagent, while FTS search respects includeSubagents flag
    assert.deepEqual(
      repo.listSessions().map((s) => s.id),
      [parent.id],
    );
    const hitsMainOnly = repo.searchTurnsFts({ query: "keepalive", includeSubagents: false });
    assert.equal(hitsMainOnly.length, 1);
    assert.equal(hitsMainOnly[0]?.sessionId, parent.id);

    const hitsAll = repo.searchTurnsFts({ query: "keepalive", includeSubagents: true });
    assert.equal(hitsAll.length, 2);

    // Deleting parent cascades child session AND removes FTS entries for both!
    repo.deleteSession(parent.id);
    const afterDel = repo.searchTurnsFts({ query: "keepalive", includeSubagents: true });
    assert.equal(afterDel.length, 0);
  } finally {
    closeStudioDatabase(db);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("ConversationsMcpServer searches, resolves ID prefixes, paginates turns/tools, loads LLM trace, redacts secrets, and enforces security", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-conv-mcp-"));
  const db = openStudioDatabase(path.join(root, "studio.db"));
  const repo = new StudioRepository(db);
  const logStore = new LogStore({ logsDir: path.join(root, "logs") });

  const convServer = new ConversationsMcpServer({
    portProvider: () => 4100,
    repo,
    logStore,
  });
  const app = new Hono();
  app.all("/internal/conversations-mcp", (c) => convServer.handleRequest(c));

  try {
    const project = repo.createProject({ name: "PaymentGateway", path: "apps/pay", nodeId: "node-prod" });
    const s1 = repo.createSession({
      kind: "project",
      projectId: project.id,
      workDir: root,
      isScratch: true,
      nodeId: "node-prod",
      title: "Fix Stripe Webhook Signature",
      adapterId: "codex-openai",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
    });
    repo.createTurn({
      id: "t-pay-1",
      sessionId: s1.id,
      trigger: "user",
      prompt: "Audit HMAC webhook secret Authorization: Bearer sk-secret-token-999999",
      adapterId: "codex-openai",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
      status: "running",
      startedAt: 1000,
    });
    const longBody = `${"Stripe signature check passes with raw body buffer.\n".repeat(40)}TAIL_MARKER_END`;
    repo.finishTurn("t-pay-1", {
      thinking: "Check express.raw middleware ordering.",
      text: longBody,
      tools: Array.from({ length: 5 }, (_, i) => ({
        id: `tool-${i}`,
        name: `studio_node:node_read_${i}`,
        input: { path: `src/file_${i}.ts` },
        output: `content_${i}: sk-secret-token-999999`,
        isError: false,
      })),
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: 2500,
      durationMs: 1500,
    });

    logStore.createLlmRequest({
      id: "req-1",
      traceId: "tr-1",
      sessionId: s1.id,
      turnId: "t-pay-1",
      stepIndex: 1,
      adapterId: "codex-openai",
      source: "adapter_events",
      provider: "openai",
      endpoint: "https://chatgpt.com/backend-api/codex",
      requestedModel: "gpt-5.4",
      streaming: true,
      startedAt: 1000,
      nightDiscountActive: false,
      messages: [],
    });
    logStore.finishLlmRequest("req-1", {
      status: "completed",
      finishedAt: 2400,
      durationMs: 1400,
      usage: { inputTokens: 120, outputTokens: 80 },
      toolCallCount: 5,
    });

    const callerCfg = convServer.registerTurnToken({
      sessionId: "caller-session",
      turnId: "caller-turn",
    });

    // Security: bad host -> 403, missing token -> 401
    const badHost = await callMcp(app, callerCfg.bearerToken, "tools/list", {}, "evil.com");
    assert.equal(badHost.status, 403);
    const badAuth = await callMcp(app, "wrong-token", "tools/list", {});
    assert.equal(badAuth.status, 401);

    // Search via FTS5 + projectName filter
    const searchRes = await callMcp(app, callerCfg.bearerToken, "tools/call", {
      name: "search_conversations",
      arguments: { query: "Stripe webhook", projectName: "Payment" },
    });
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.body.result.isError, false);
    const searchPayload = JSON.parse(searchRes.body.result.content[0].text);
    assert.equal(searchPayload.matchCount, 1);
    assert.equal(searchPayload.matches[0].sessionId, s1.id);
    assert.ok(!searchRes.body.result.content[0].text.includes("sk-secret-token-999999"));

    // Lookup by >=6-char UUID prefix
    const prefix = s1.id.slice(0, 8);
    const getRes = await callMcp(app, callerCfg.bearerToken, "tools/call", {
      name: "get_conversation",
      arguments: { sessionId: prefix },
    });
    const convPayload = JSON.parse(getRes.body.result.content[0].text);
    assert.equal(convPayload.sessionId, s1.id);
    assert.equal(convPayload.turns.length, 1);

    // Read turn with text pagination, tool pagination, thinking, LLM trace, and secret redaction
    const readPage1 = await callMcp(app, callerCfg.bearerToken, "tools/call", {
      name: "read_conversation_turn",
      arguments: {
        sessionId: prefix,
        seq: 1,
        maxChars: 500,
        offset: 0,
        toolLimit: 2,
        toolOffset: 1,
        includeThinking: true,
        includeLlmTrace: true,
      },
    });
    const turn1 = JSON.parse(readPage1.body.result.content[0].text);
    assert.equal(turn1.truncated, true);
    assert.equal(turn1.nextOffset, 500);
    assert.equal(turn1.tools.length, 2);
    assert.equal(turn1.tools[0].name, "studio_node:node_read_1");
    assert.equal(turn1.nextToolOffset, 3);
    assert.match(turn1.thinking, /express\.raw/);
    assert.equal(turn1.llmTrace.llmRequestCount, 1);
    assert.ok(!JSON.stringify(turn1).includes("sk-secret-token-999999"));

    const readPage2 = await callMcp(app, callerCfg.bearerToken, "tools/call", {
      name: "read_conversation_turn",
      arguments: { sessionId: s1.id, seq: 1, maxChars: 2000, offset: turn1.nextOffset, includeTools: false },
    });
    const turn2 = JSON.parse(readPage2.body.result.content[0].text);
    assert.ok(turn2.text.includes("TAIL_MARKER_END"));

    // Out-of-range maxChars / toolOutputMaxChars should clamp instead of failing validation
    const clampedRes = await callMcp(app, callerCfg.bearerToken, "tools/call", {
      name: "read_conversation_turn",
      arguments: { sessionId: s1.id, seq: 1, maxChars: 100, toolOutputMaxChars: 20_000, toolLimit: 1 },
    });
    assert.equal(clampedRes.body.result.isError, false);
    const clampedTurn = JSON.parse(clampedRes.body.result.content[0].text);
    assert.equal(clampedTurn.nextOffset, 500);
    assert.equal(clampedTurn.tools.length, 1);

    convServer.revokeTurnToken(callerCfg.bearerToken);
  } finally {
    convServer.disposeAll();
    await logStore.close();
    closeStudioDatabase(db);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("DB v19 -> v20 migration backfills turns_fts and recoverInterruptedTurns syncs recovered turns", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-conv-migrate-"));
  const dbPath = path.join(root, "studio.db");
  let db = openStudioDatabase(dbPath);
  try {
    const repo1 = new StudioRepository(db);
    const sess = repo1.createSession({
      kind: "conversation",
      projectId: null,
      workDir: root,
      isScratch: true,
      nodeId: "node-1",
      title: "Migration Test Session",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
    });
    repo1.createTurn({
      id: "t-mig-1",
      sessionId: sess.id,
      trigger: "user",
      prompt: "Investigate legacy_backfill_marker before migration",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
      status: "running",
      startedAt: 1000,
    });
    repo1.finishTurn("t-mig-1", {
      thinking: "",
      text: "Found legacy_backfill_response in old schema.",
      tools: [],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: 2000,
      durationMs: 1000,
    });
    repo1.createTurn({
      id: "t-mig-int",
      sessionId: sess.id,
      trigger: "user",
      prompt: "Long task interrupted by restart",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
      status: "running",
      startedAt: 2100,
    });

    // Roll back to v19 without turns_fts
    db.exec("DROP TABLE turns_fts; PRAGMA user_version = 19;");
    closeStudioDatabase(db);

    // Re-open -> migrates v19 -> v20 and backfills turns_fts
    db = openStudioDatabase(dbPath);
    const ver = db.prepare("PRAGMA user_version").get();
    assert.equal(Number(ver.user_version), 22);
    const repo2 = new StudioRepository(db);
    const backfillHits = repo2.searchTurnsFts({ query: "legacy_backfill_response" });
    assert.equal(backfillHits.length, 1);
    assert.equal(backfillHits[0]?.turnId, "t-mig-1");

    const recoveredCount = recoverInterruptedTurns(db);
    assert.equal(recoveredCount, 1);
    const recoveredHits = repo2.searchTurnsFts({ query: "Interrupted by server restart" });
    assert.equal(recoveredHits.length, 1);
    assert.equal(recoveredHits[0]?.turnId, "t-mig-int");
    assert.equal(recoveredHits[0]?.status, "error");
  } finally {
    closeStudioDatabase(db);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("RedactContext + internal MCP tokens, multi-project projectName, subagentClosed status, and LIKE fallback exclusion", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-conv-redact-"));
  const db = openStudioDatabase(path.join(root, "studio.db"));
  const repo = new StudioRepository(db);
  const scheduleManager = new ScheduleManager({
    repo,
    callbacks: { onScheduleUpdated: () => {}, onJobFired: () => {} },
  });
  const taskManager = new BackgroundTaskManager({
    repo,
    redactContext: { getExactSecrets: () => [] },
    callbacks: { onTaskUpdated: () => {}, onTaskFinished: () => {}, onPatternMatched: () => {} },
  });

  const dynamicSecret = "DYNAMIC_HUB_SECRET_VALUE_987654";
  const convTokenSample = "ts-conv-0123456789abcdef0123456789abcdef";
  const subTokenSample = "ts-sub-fedcba9876543210fedcba9876543210";
  const taskTokenSample = "ts-mcp-11223344556677889900aabbccddeeff";
  const redactContext = {
    getExactSecrets: () => [{ value: dynamicSecret, mask: "[DYN_SECRET]" }],
  };

  const convServer = new ConversationsMcpServer({
    portProvider: () => 4100,
    repo,
    redactContext,
    getActiveStatus: () => "running",
  });
  const taskMcpServer = new TaskMcpServer({
    portProvider: () => 4100,
    taskManager,
    scheduleManager,
    repo,
    redactContext,
  });
  const app = new Hono();
  app.all("/internal/conversations-mcp", (c) => convServer.handleRequest(c));
  app.all("/internal/mcp", (c) => taskMcpServer.handleRequest(c));

  try {
    const p1 = repo.createProject({ name: "Core-API-Alpha", path: "apps/api-a", nodeId: "node-1" });
    const p2 = repo.createProject({ name: "Core-API-Beta", path: "apps/api-b", nodeId: "node-1" });
    const s1 = repo.createSession({
      kind: "project",
      projectId: p1.id,
      workDir: root,
      isScratch: true,
      nodeId: "node-1",
      title: `Session A ${dynamicSecret}`,
      adapterId: "codex-openai",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
    });
    const s2 = repo.createSession({
      kind: "project",
      projectId: p2.id,
      workDir: root,
      isScratch: true,
      nodeId: "node-1",
      title: "Session B",
      adapterId: "codex-openai",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
    });
    const closedSub = repo.createSession({
      kind: "project",
      projectId: p1.id,
      workDir: root,
      isScratch: true,
      nodeId: "node-1",
      title: "Closed Child",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
      sessionType: "sub",
      parentSessionId: s1.id,
      subagentRole: "Reviewer",
      subagentClosed: true,
    });
    assert.ok(closedSub.id);

    for (const [idx, sess] of [s1, s2].entries()) {
      repo.createTurn({
        id: `t-multi-${idx}`,
        sessionId: sess.id,
        trigger: "user",
        prompt: `Deploy CoreApiService token=${dynamicSecret} ${convTokenSample}`,
        adapterId: "codex-openai",
        model: "gpt-5.4",
        permissionMode: "acceptEdits",
        status: "running",
        startedAt: 1000 + idx,
      });
      repo.finishTurn(`t-multi-${idx}`, {
        thinking: `Thinking ${dynamicSecret} ${subTokenSample}`,
        text: `CoreApiService deployed ok ${taskTokenSample}`,
        tools: [],
        blocks: [],
        permissions: [],
        status: "completed",
        finishedAt: 1500 + idx,
        durationMs: 500,
      });
    }

    const convCfg = convServer.registerTurnToken({ sessionId: "caller", turnId: "caller-turn" });
    const taskCfg = taskMcpServer.registerTurnToken({ sessionId: s1.id, turnId: "caller-turn" });

    // Multi-project projectName matches BOTH projects
    const searchRes = await callMcp(app, convCfg.bearerToken, "tools/call", {
      name: "search_conversations",
      arguments: { query: "CoreApiService", projectName: "Core-API" },
    });
    const searchJson = JSON.parse(searchRes.body.result.content[0].text);
    assert.equal(searchJson.matchCount, 2);
    const matchedIds = searchJson.matches.map((m) => m.sessionId).sort();
    assert.deepEqual(matchedIds, [s1.id, s2.id].sort());

    // read_conversation_turn redacts dynamic + internal tokens, and thinkingTotalChars uses redacted length
    const readRes = await callMcp(app, convCfg.bearerToken, "tools/call", {
      name: "read_conversation_turn",
      arguments: { sessionId: s1.id, seq: 1, includeThinking: true },
    });
    const turnJson = JSON.parse(readRes.body.result.content[0].text);
    const serialized = JSON.stringify(turnJson);
    assert.ok(!serialized.includes(dynamicSecret));
    assert.ok(!serialized.includes(convTokenSample));
    assert.ok(!serialized.includes(subTokenSample));
    assert.ok(!serialized.includes(taskTokenSample));
    assert.ok(serialized.includes("[DYN_SECRET]"));
    assert.equal(turnJson.thinkingTotalChars, turnJson.thinking.length);

    // get_conversation prioritizes subagentClosed over getActiveStatus
    const convGetRes = await callMcp(app, convCfg.bearerToken, "tools/call", {
      name: "get_conversation",
      arguments: { sessionId: s1.id },
    });
    const convGetJson = JSON.parse(convGetRes.body.result.content[0].text);
    assert.equal(convGetJson.subagents[0]?.status, "closed");

    // TaskMcpServer conversation_search & conversation_read_turn redact dynamic secrets & MCP tokens
    const taskHttpRes = await app.request("http://127.0.0.1:4100/internal/mcp", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4100",
        "content-type": "application/json",
        authorization: `Bearer ${taskCfg.bearerToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "conversation_search", arguments: { sessionId: s1.id, query: "CoreApiService" } },
      }),
    });
    const taskJson = await taskHttpRes.json();
    const taskText = taskJson.result.content[0].text;
    assert.ok(!taskText.includes(dynamicSecret));
    assert.ok(!taskText.includes(taskTokenSample));

    // LIKE fallback excludes turns whose ONLY match is inside a self-history tool
    repo.createTurn({
      id: "t-self-tool",
      sessionId: s1.id,
      trigger: "user",
      prompt: "Unrelated prompt",
      adapterId: "codex-openai",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
      status: "running",
      startedAt: 2000,
    });
    repo.finishTurn("t-self-tool", {
      thinking: "",
      text: "Done searching.",
      tools: [
        {
          id: "st1",
          name: "studio_conversations:search_conversations",
          input: { query: "FallbackNeedleOnly" },
          output: "[]",
          isError: false,
        },
      ],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: 2100,
      durationMs: 100,
    });
    repo.createTurn({
      id: "t-real-tool",
      sessionId: s1.id,
      trigger: "user",
      prompt: "Check real tool",
      adapterId: "codex-openai",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
      status: "running",
      startedAt: 2200,
    });
    repo.finishTurn("t-real-tool", {
      thinking: "",
      text: "Checked.",
      tools: [
        {
          id: "rt1",
          name: "studio_node:node_read",
          input: { path: "foo.ts" },
          output: "FallbackNeedleOnly here",
          isError: false,
        },
      ],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: 2300,
      durationMs: 100,
    });

    // Force LIKE fallback by dropping turns_fts in this throwaway DB
    db.exec("DROP TABLE turns_fts;");
    const fallbackHits = repo.searchTurnsFts({ query: "FallbackNeedleOnly" });
    assert.deepEqual(
      fallbackHits.map((h) => h.turnId),
      ["t-real-tool"],
    );
  } finally {
    convServer.disposeAll();
    taskMcpServer.disposeAll();
    scheduleManager.shutdownAll();
    await taskManager.shutdownAll(500);
    closeStudioDatabase(db);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
