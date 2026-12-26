import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hono } from "hono";
import {
  buildClaudeMcpServersConfig,
  buildCodexOpenAiTurnArgs,
} from "@studio/adapters";
import { formatActiveTodosTurnBlock } from "../../dist/agent/sessions.js";
import { buildAgyMcpServers } from "../../dist/agy/hub-env.js";
import { openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import {
  clearProjectExtensionsCache,
  deleteGlobalRule,
  discoverExtensions,
  readGlobalRuleDetail,
  resolveTurnExtensions,
  upsertGlobalRule,
} from "../../dist/extensions/manager.js";
import { TodoMcpServer } from "../../dist/todos/mcp-server.js";

function withTempHome(fn) {
  const prev = process.env.STUDIO_AGENTS_DIR;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-todo-ext-"));
  process.env.STUDIO_AGENTS_DIR = path.join(tmpRoot, ".agents");
  clearProjectExtensionsCache();
  return Promise.resolve()
    .then(() => fn(tmpRoot))
    .finally(() => {
      if (prev === undefined) delete process.env.STUDIO_AGENTS_DIR;
      else process.env.STUDIO_AGENTS_DIR = prev;
      clearProjectExtensionsCache();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });
}

function makeBaseConfig(overrides = {}) {
  return {
    authMode: "token",
    defaultModel: "glm-5.3",
    maxConcurrentAgents: 2,
    openCodeServerUrl: "http://127.0.0.1:4096",
    acpCommand: "qwen",
    acpArgs: "--acp",
    ...overrides,
  };
}

async function callTodoMcp(app, { host = "127.0.0.1:4310", token, method, params, id = 1 }) {
  const headers = { "Content-Type": "application/json", host };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await app.request(`http://${host}/internal/todo-mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

test("DB schema v23 persists session todos, enforces CRUD/limits, and cascades on session delete", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-todo-db-"));
  try {
    const db = openStudioDatabase(path.join(root, "studio.db"));
    const ver = db.prepare("PRAGMA user_version").get();
    assert.ok(Number(ver.user_version) >= 23);

    const repo = new StudioRepository(db);
    const s = repo.createSession({
      id: "sess-todo-1",
      kind: "conversation",
      workDir: root,
      isScratch: true,
      title: "Todo test",
      adapterId: "codex-openai",
      model: "gpt-5.4",
      permissionMode: "acceptEdits",
    });

    // Replace initial list
    const replaced = repo.replaceSessionTodos(s.id, [
      { content: "Task A", status: "pending", sourceTurnSeq: 1 },
      { id: "custom-b", content: "Task B", status: "in_progress", note: "working", sourceTurnSeq: 1 },
    ]);
    assert.equal(replaced.length, 2);
    assert.equal(replaced[0].id, "t1");
    assert.equal(replaced[0].position, 0);
    assert.equal(replaced[1].id, "custom-b");
    assert.equal(replaced[1].note, "working");

    const origCreatedAt = replaced[0].createdAt;
    // Merge: update t1, append new, preserve custom-b
    const merged = repo.mergeSessionTodos(
      s.id,
      [
        { id: "t1", status: "done" },
        { content: "Task C", status: "blocked", note: "waiting on API", sourceTurnSeq: 2 },
      ],
      [],
    );
    assert.equal(merged.length, 3);
    assert.equal(merged[0].id, "t1");
    assert.equal(merged[0].content, "Task A");
    assert.equal(merged[0].status, "done");
    assert.equal(merged[0].createdAt, origCreatedAt);
    assert.equal(merged[2].id, "t2");
    assert.equal(merged[2].sourceTurnSeq, 2);

    // Replace preserves createdAt & sourceTurnSeq for existing id
    const reordered = repo.replaceSessionTodos(s.id, [
      { id: "t2", content: "Task C updated", status: "pending" },
      { id: "t1", content: "Task A", status: "done" },
    ]);
    assert.equal(reordered[0].id, "t2");
    assert.equal(reordered[0].position, 0);
    assert.equal(reordered[0].sourceTurnSeq, 2);
    assert.equal(reordered[1].id, "t1");
    assert.equal(reordered[1].createdAt, origCreatedAt);

    // Add / Update (reorder) / Delete / Clear
    const added = repo.addSessionTodo(s.id, { content: "Task D", status: "cancelled" });
    assert.equal(added.items.length, 3);
    const updated = repo.updateSessionTodo(s.id, added.item.id, { position: 0, note: "dropped" });
    assert.equal(updated.items[0].id, added.item.id);
    assert.equal(updated.items[0].note, "dropped");

    const clearedCompleted = repo.clearSessionTodos(s.id, "completed");
    assert.equal(clearedCompleted.removed, 2);
    assert.deepEqual(clearedCompleted.items.map((it) => it.id), ["t2"]);

    const del = repo.deleteSessionTodo(s.id, "t2");
    assert.equal(del.deleted, true);
    assert.equal(del.items.length, 0);

    // 100-item cap
    const hundred = Array.from({ length: 100 }, (_, i) => ({ content: `Item ${i + 1}` }));
    assert.equal(repo.replaceSessionTodos(s.id, hundred).length, 100);
    assert.throws(() => repo.addSessionTodo(s.id, { content: "Overflow" }), /100/);

    // Cascade delete with session
    repo.deleteSession(s.id);
    const remaining = db
      .prepare("SELECT COUNT(*) AS n FROM session_todos WHERE session_id = ?")
      .get(s.id);
    assert.equal(remaining.n, 0);
    db.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("TodoMcpServer handles JSON-RPC, all modes, validation, plan mode, callbacks, and security guards", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-todo-mcp-"));
  try {
    const db = openStudioDatabase(path.join(root, "studio.db"));
    const repo = new StudioRepository(db);
    const s = repo.createSession({
      id: "sess-todo-mcp",
      kind: "conversation",
      workDir: root,
      isScratch: true,
      title: "Todo MCP",
      adapterId: "claude-code",
      model: "claude-sonnet-4-6",
      permissionMode: "plan",
    });

    const broadcasts = [];
    const srv = new TodoMcpServer({
      portProvider: () => 4310,
      repo,
      onTodosChanged: (sessionId, items) => broadcasts.push({ sessionId, count: items.length }),
    });
    const app = new Hono();
    app.all("/internal/todo-mcp", (c) => srv.handleRequest(c));

    const cfg = srv.registerTurnToken({ sessionId: s.id, turnId: "turn-1", turnSeq: 3 });
    assert.equal(cfg.url, "http://127.0.0.1:4310/internal/todo-mcp");
    assert.equal(srv.getActiveEphemeralSecrets().length, 1);

    // Host & auth guards
    const badHost = await callTodoMcp(app, {
      host: "evil.example.com",
      token: cfg.bearerToken,
      method: "ping",
    });
    assert.equal(badHost.status, 403);
    const badAuth = await callTodoMcp(app, { token: "wrong", method: "ping" });
    assert.equal(badAuth.status, 401);

    // initialize & tools/list
    const init = await callTodoMcp(app, {
      token: cfg.bearerToken,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, "studio_todo");

    const list = await callTodoMcp(app, { token: cfg.bearerToken, method: "tools/list" });
    assert.deepEqual(
      list.json.result.tools.map((t) => t.name),
      ["todo_list", "todo_write"],
    );

    // replace mode
    const rep = await callTodoMcp(app, {
      token: cfg.bearerToken,
      method: "tools/call",
      params: {
        name: "todo_write",
        arguments: {
          mode: "replace",
          items: [
            { content: "Inspect diff", status: "in_progress" },
            { content: "Write report", status: "pending" },
          ],
        },
      },
    });
    assert.equal(rep.json.result.isError, false);
    const repPayload = JSON.parse(rep.json.result.content[0].text);
    assert.equal(repPayload.summary.open, 2);
    assert.equal(repPayload.items[0].sourceTurnSeq, 3);

    // merge mode (update + append + remove)
    const merge = await callTodoMcp(app, {
      token: cfg.bearerToken,
      method: "tools/call",
      params: {
        name: "todo_write",
        arguments: {
          mode: "merge",
          items: [
            { id: "t1", status: "done" },
            { content: "Verify tests", status: "pending" },
          ],
        },
      },
    });
    const mergePayload = JSON.parse(merge.json.result.content[0].text);
    assert.equal(mergePayload.summary.done, 1);
    assert.equal(mergePayload.summary.open, 2);

    // todo_list exclude completed
    const openOnly = await callTodoMcp(app, {
      token: cfg.bearerToken,
      method: "tools/call",
      params: { name: "todo_list", arguments: { includeCompleted: false } },
    });
    const openPayload = JSON.parse(openOnly.json.result.content[0].text);
    assert.equal(openPayload.items.length, 2);

    // validation error when replace lacks items
    const badReplace = await callTodoMcp(app, {
      token: cfg.bearerToken,
      method: "tools/call",
      params: { name: "todo_write", arguments: { mode: "replace" } },
    });
    assert.equal(badReplace.json.result.isError, true);

    // clear_completed & clear_all
    const clearDone = await callTodoMcp(app, {
      token: cfg.bearerToken,
      method: "tools/call",
      params: { name: "todo_write", arguments: { mode: "clear_completed" } },
    });
    assert.equal(JSON.parse(clearDone.json.result.content[0].text).items.length, 2);

    const clearAll = await callTodoMcp(app, {
      token: cfg.bearerToken,
      method: "tools/call",
      params: { name: "todo_write", arguments: { mode: "clear_all" } },
    });
    assert.equal(JSON.parse(clearAll.json.result.content[0].text).items.length, 0);

    assert.equal(broadcasts.length, 4);
    srv.disposeAll();
    db.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("built-in todo-checklist rule is read-only, non-shadowable, overridable via rulePrefs, and /todo activates studio_todo", async () => {
  await withTempHome(async (tmpHome) => {
    const rulesDir = path.join(tmpHome, ".agents", "rules");
    fs.mkdirSync(rulesDir, { recursive: true });
    // Attempt to shadow built-in rule via file on disk
    fs.writeFileSync(
      path.join(rulesDir, "todo-checklist.md"),
      "---\nname: todo-checklist\ndescription: shadowed\ntrigger: on_demand\n---\nSHADOWED",
      "utf8",
    );

    const disc = await discoverExtensions(undefined, makeBaseConfig());
    const todoRule = disc.rules.find((r) => r.name === "todo-checklist");
    assert.ok(todoRule);
    assert.equal(todoRule.source, "builtin");
    assert.equal(todoRule.builtin, true);
    assert.equal(todoRule.editable, false);
    assert.equal(todoRule.loadMode, "always");

    const detail = readGlobalRuleDetail("todo-checklist", makeBaseConfig());
    assert.ok(detail);
    assert.equal(detail.builtin, true);
    assert.equal(detail.editable, false);
    assert.match(detail.content, /studio_todo:todo_write/);

    assert.throws(
      () => upsertGlobalRule({ name: "todo-checklist", description: "x", content: "y" }),
      /read-only/i,
    );
    assert.throws(() => deleteGlobalRule("todo-checklist"), /read-only/i);

    // Default mandatory rule injection
    const resolvedDefault = await resolveTurnExtensions({
      prompt: "hello",
      stored: makeBaseConfig(),
      availableBuiltins: ["studio_todo"],
    });
    assert.deepEqual(resolvedDefault.mandatoryRules, ["todo-checklist"]);
    assert.equal(resolvedDefault.activeBuiltinMcps.includes("studio_todo"), true);

    // Override to on-demand & disable
    const resolvedOnDemand = await resolveTurnExtensions({
      prompt: "hello",
      stored: makeBaseConfig({
        rulePrefs: { "global:todo-checklist": { enabled: true, loadMode: "on-demand" } },
      }),
      availableBuiltins: ["studio_todo"],
    });
    assert.deepEqual(resolvedOnDemand.mandatoryRules, []);
    assert.deepEqual(resolvedOnDemand.indexedRules, ["todo-checklist"]);
    assert.match(resolvedOnDemand.systemPromptAddition, /- todo-checklist \(built-in\)/);

    const resolvedDisabled = await resolveTurnExtensions({
      prompt: "hello",
      stored: makeBaseConfig({
        rulePrefs: { "global:todo-checklist": { enabled: false, loadMode: "always" } },
      }),
      availableBuiltins: ["studio_todo"],
    });
    assert.deepEqual(resolvedDisabled.mandatoryRules, []);
    assert.deepEqual(resolvedDisabled.indexedRules, []);

    // /todo alias activates studio_todo eagerly even when configured on-demand
    const resolvedLazy = await resolveTurnExtensions({
      prompt: "plain prompt",
      stored: makeBaseConfig({
        mcpPrefs: { "global:studio_todo": { loadMode: "on-demand" } },
      }),
      availableBuiltins: ["studio_todo"],
      lazyBridgeAvailable: true,
    });
    assert.equal(resolvedLazy.lazyBuiltinMcps.some((b) => b.name === "studio_todo"), true);
    assert.equal(resolvedLazy.activeBuiltinMcps.includes("studio_todo"), false);

    const resolvedInvoked = await resolveTurnExtensions({
      prompt: "/todo track these 3 tasks",
      stored: makeBaseConfig({
        mcpPrefs: { "global:studio_todo": { loadMode: "on-demand" } },
      }),
      availableBuiltins: ["studio_todo"],
      lazyBridgeAvailable: true,
    });
    assert.equal(resolvedInvoked.activeBuiltinMcps.includes("studio_todo"), true);
    assert.match(resolvedInvoked.turnPromptPrefix, /Persistent Session Todo Checklist/);
  });
});

test("formatActiveTodosTurnBlock omits empty/completed lists and formats open items per mode", () => {
  assert.equal(formatActiveTodosTurnBlock([]), "");
  assert.equal(
    formatActiveTodosTurnBlock([
      { id: "t1", content: "Done item", status: "done", position: 0, createdAt: 1, updatedAt: 1 },
      { id: "t2", content: "Cancelled item", status: "cancelled", position: 1, createdAt: 1, updatedAt: 1 },
    ]),
    "",
  );

  const items = [
    { id: "t1", content: "Read code", status: "done", position: 0, createdAt: 1, updatedAt: 1 },
    { id: "t2", content: "Patch API", status: "in_progress", position: 1, createdAt: 1, updatedAt: 2 },
    { id: "t3", content: "Add tests", status: "pending", note: "wait for schema", position: 2, createdAt: 1, updatedAt: 3 },
  ];
  const eager = formatActiveTodosTurnBlock(items, { mode: "eager" });
  assert.match(eager, /\[ACTIVE TODO CHECKLIST \(1\/3 done, 2 open\)\]/);
  assert.match(eager, /- \[x\] t1: Read code \(done\)/);
  assert.match(eager, /- \[~\] t2: Patch API \(in_progress\)/);
  assert.match(eager, /- \[ \] t3: Add tests \(pending\) — wait for schema/);
  assert.match(eager, /studio_todo:todo_write/);

  const lazy = formatActiveTodosTurnBlock(items, { mode: "lazy" });
  assert.match(lazy, /studio_mcp:mcp_call_tool/);

  const readonly = formatActiveTodosTurnBlock(items, { mode: "readonly" });
  assert.match(readonly, /unavailable\/disabled/);
});

test("adapters wire todoMcp cleanly into Claude, Codex OpenAI, and AGY configs", () => {
  const todoMcp = {
    url: "http://127.0.0.1:4310/internal/todo-mcp",
    bearerToken: "ts-todo-secret",
    envVarName: "STUDIO_TODO_MCP_TOKEN",
  };
  const claudeServers = buildClaudeMcpServersConfig({
    sessionId: "s1",
    turnId: "t1",
    prompt: "hi",
    workspaceRoot: "/tmp",
    model: "claude-sonnet-4-6",
    apiKey: "",
    permissionMode: "plan",
    todoMcp,
  });
  assert.deepEqual(claudeServers.studio_todo, {
    type: "http",
    url: todoMcp.url,
    headers: { Authorization: `Bearer ${todoMcp.bearerToken}` },
  });

  const codexArgs = buildCodexOpenAiTurnArgs(
    {
      sessionId: "s1",
      turnId: "t1",
      prompt: "hi",
      workspaceRoot: "/tmp",
      model: "gpt-5.4",
      apiKey: "",
      permissionMode: "plan",
      todoMcp,
    },
    "read-only",
  );
  assert.ok(
    codexArgs.some(
      (a) =>
        a.startsWith("mcp_servers.studio_todo=") &&
        a.includes("todo_list") &&
        a.includes("todo_write"),
    ),
  );

  const agyServers = buildAgyMcpServers({ todoMcp });
  assert.equal(agyServers.length, 1);
  assert.equal(agyServers[0].name, "studio_todo");
  assert.equal(agyServers[0].url, todoMcp.url);
});
