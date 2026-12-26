import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { ConversationsMcpServer } from "../../dist/conversations/mcp-server.js";
import { TodoMcpServer } from "../../dist/todos/mcp-server.js";
import { WidgetMcpServer } from "../../dist/widgets/mcp-server.js";
import { TaskMcpServer } from "../../dist/tasks/mcp-server.js";
import { ExtMcpProxy } from "../../dist/extensions/mcp-proxy.js";
import {
  clearProjectExtensionsCache,
  resolveMuseMcpContext,
  resolveMuseSkillContext,
} from "../../dist/extensions/manager.js";
import {
  formatActiveTodosTurnBlock,
  resolveEffectiveSystemPrompt,
} from "../../dist/agent/sessions.js";
import {
  MUSE_CONVERSATION_TOOL_NAMES,
  MUSE_EXT_MCP_TOOL_NAMES,
  MUSE_SKILL_TOOL_NAMES,
  MUSE_SUBAGENT_TOOL_NAMES,
  MUSE_TODO_TOOL_NAMES,
  MUSE_TOOL_NAMES,
  MUSE_WIDGET_TOOL_NAMES,
  MuseService,
} from "../../dist/agent/muse.js";

const HOST = "agent.dounus.id.vn";
const TOKEN = "muse_full_mcp_token_0123456789abcdef";

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await delay(15);
  }
  assert.fail(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function makeBaseStored(overrides = {}) {
  return {
    authMode: "token",
    defaultModel: "glm-5.3",
    maxConcurrentAgents: 2,
    openCodeServerUrl: "http://127.0.0.1:4096",
    acpCommand: "qwen",
    acpArgs: "--acp",
    mcpPrefs: {},
    mcpServers: {},
    ...overrides,
  };
}

function startMockHttpMcp(secretToLeak) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let bodyText = "";
    for await (const chunk of req) bodyText += chunk;
    const msg = JSON.parse(bodyText || "{}");
    calls.push({ method: msg.method, params: msg.params });

    if (msg.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mock-sid-1" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "mock_ext", version: "1.0.0" },
            instructions: "Remote mock instructions for echo_secret.",
          },
        }),
      );
      return;
    }
    if (msg.method?.startsWith("notifications/")) {
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            tools: [
              {
                name: "echo_secret",
                description: "Returns a payload containing a secret for redaction test.",
                inputSchema: {
                  type: "object",
                  properties: { msg: { type: "string" } },
                },
              },
            ],
          },
        }),
      );
      return;
    }
    if (msg.method === "tools/call") {
      const m = msg.params?.arguments?.msg ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            content: [
              { type: "text", text: `echo=${m} key=${secretToLeak}` },
            ],
            isError: false,
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        url: `http://127.0.0.1:${addr.port}/mcp`,
        calls,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function createFullHarness(opts = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "muse-full-mcp-"));
  const db = openStudioDatabase(path.join(dir, "studio.db"));
  const repo = new StudioRepository(db);
  const events = [];
  const todoNotifications = [];
  const liveSecret = "sk-live-secret-token-9876543210abcdef";
  const redactContext = { getExactSecrets: () => [{ value: liveSecret, mask: "[REDACTED]" }] };
  let stored = makeBaseStored(opts.storedOverrides);
  let listenPort = 0;

  const taskManager = {
    listSessionTasks: () => [],
    getTask: () => null,
    spawnTask: async () => {
      throw new Error("spawnTask should be blocked in plan mode");
    },
    killTask: async () => false,
    sendInput: () => false,
  };
  const scheduleManager = {
    listSessionJobs: () => [],
    cancelJob: () => false,
    createJob: () => {
      throw new Error("unused");
    },
  };

  const conversationsMcpServer = new ConversationsMcpServer({
    portProvider: () => listenPort,
    repo,
    redactContext,
  });
  const todoMcpServer = new TodoMcpServer({
    portProvider: () => listenPort,
    repo,
    onTodosChanged: (sid, items) => todoNotifications.push({ sid, items }),
  });
  const widgetMcpServer = new WidgetMcpServer({
    portProvider: () => listenPort,
  });
  const taskMcpServer = new TaskMcpServer({
    portProvider: () => listenPort,
    taskManager,
    scheduleManager,
    repo,
    redactContext,
  });
  const extMcpProxy = new ExtMcpProxy({
    portProvider: () => listenPort,
  });

  const subagentManager = {
    listModels: async () => [],
    listSubagents: () => [],
    spawnSubagent: async () => ({ id: "sub-1" }),
    sendToSubagent: async () => ({ ok: true }),
    readSubagent: async () => ({ ok: true }),
    stopSubagent: async () => ({ ok: true }),
    closeSubagent: async () => ({ ok: true }),
  };

  const transportState = {
    vmId: "vm-full-1",
    primarySessionId: "primary-1",
    sessions: [
      { sessionId: "primary-1", isPrimary: true, isThread: false, archived: false, updatedAtMs: 1000 },
    ],
    handlers: null,
    lastPrompt: "",
    hook: null,
  };
  const transport = {
    isConnected: () => true,
    getStageDir: () => null,
    reload: async () => {},
    test: async () => ({ ok: true, vmIdPrefix: "vm-full-", latencyMs: 5, error: null }),
    setWatcherHandlers: (h) => {
      transportState.handlers = h;
    },
    watchStart: async () => {
      transportState.handlers?.onReady?.({
        vmId: transportState.vmId,
        primarySessionId: transportState.primarySessionId,
        connGen: 1,
      });
      return {
        ok: true,
        vmId: transportState.vmId,
        primarySessionId: transportState.primarySessionId,
        connGen: 1,
      };
    },
    watchStop: async () => ({ ok: true }),
    auditSessions: async () => ({
      ok: true,
      vmId: transportState.vmId,
      sessions: transportState.sessions.map((s) => ({ ...s })),
    }),
    auditHistory: async (tid) => ({
      ok: true,
      vmId: transportState.vmId,
      sessionId: tid ?? null,
      transcriptRevision: 1,
      hasMore: false,
      events: [],
    }),
    runTurn: async (req, cb) => {
      transportState.lastPrompt = req.prompt;
      const tid = req.threadId || "thread-full-1";
      cb.onThread?.(tid, transportState.vmId);
      if (transportState.hook) return transportState.hook(req, cb, tid);
      cb.onDelta?.("done");
      return { threadId: tid, text: "done" };
    },
    close: () => {},
  };

  const sf = {
    async fsRequest() {
      return { id: "1", ok: true, entries: [] };
    },
    async getNode() {
      return { id: "node-1", name: "VPS", os: "linux", platform: "linux/amd64" };
    },
  };

  const service = new MuseService({
    sf,
    configDir: dir,
    db,
    token: TOKEN,
    allowedHostSet: new Set([HOST]),
    redactContext,
    getStoredConfig: () => stored,
    transportFactory: () => transport,
    subagentManager,
    conversationsMcpServer,
    todoMcpServer,
    widgetMcpServer,
    taskMcpServer,
    extMcpProxy,
    watcherOptions: {
      pollIntervalMs: 60_000,
      pollJitterMs: 0,
      coverageLostGraceMs: 100,
      startupGraceMs: 0,
      roundRobinPerPoll: 3,
    },
  });

  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));
  app.all("/internal/mcp", (c) => taskMcpServer.handleRequest(c));
  app.all("/internal/ext-mcp", (c) => extMcpProxy.handleLazyBridgeRequest(c));

  const httpServer = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  await new Promise((r) => httpServer.once("listening", r));
  listenPort = httpServer.address().port;

  const mcpCall = async (body) =>
    app.request("/muse-mcp", {
      method: "POST",
      headers: {
        host: HOST,
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
      },
      body: JSON.stringify(body),
    });

  const createAcc = async (watch = false) => {
    const res = await app.request("/api/muse/accounts", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({
        label: "Muse Full",
        cookie: "hatch_sess=full_cookie_1234567890",
        makeDefault: true,
        intrusionWatchEnabled: watch,
      }),
    });
    assert.equal(res.status, 201);
    return (await res.json()).account.id;
  };

  const cleanup = async () => {
    service.closeAll();
    extMcpProxy.disposeAll();
    taskMcpServer.disposeAll();
    await new Promise((r) => httpServer.close(r));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    dir,
    db,
    repo,
    events,
    todoNotifications,
    liveSecret,
    redactContext,
    setStored: (next) => {
      stored = next;
    },
    getStored: () => stored,
    service,
    app,
    sf,
    transportState,
    mcpCall,
    createAcc,
    cleanup,
  };
}

test("tools/list keeps built-in bridge superset & hot-toggles direct + mcp_* calls", async () => {
  const h = await createFullHarness();
  try {
    const accountId = await h.createAcc(false);
    const statusJson = await (
      await h.app.request("/api/muse/status", { headers: { host: HOST } })
    ).json();
    const expectedAll = [
      ...MUSE_TOOL_NAMES,
      ...MUSE_SUBAGENT_TOOL_NAMES,
      ...MUSE_SKILL_TOOL_NAMES,
      ...MUSE_CONVERSATION_TOOL_NAMES,
      ...MUSE_TODO_TOOL_NAMES,
      ...MUSE_WIDGET_TOOL_NAMES,
      ...MUSE_EXT_MCP_TOOL_NAMES,
    ];
    assert.deepEqual(statusJson.toolNames, expectedAll);
    const listJson = await (await h.mcpCall({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json();
    assert.deepEqual(listJson.result.tools.map((t) => t.name), expectedAll);

    // Disable studio_conversations, studio_todo, studio_widgets, studio_skills in mcpPrefs
    h.setStored(
      makeBaseStored({
        mcpPrefs: {
          "global:studio_conversations": { enabled: false },
          "global:studio_todo": { enabled: false },
          "global:studio_widgets": { enabled: false },
          "global:studio_skills": { enabled: false },
        },
      }),
    );
    const disabledList = await (await h.mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
    const names = disabledList.result.tools.map((t) => t.name);
    // Stable superset keeps built-in bridge schemas in tools/list; L4 still hides studio_skills direct tools
    assert.equal(names.includes("search_conversations"), true);
    assert.equal(names.includes("todo_write"), true);
    assert.equal(names.includes("suggest_next_steps"), true);
    assert.equal(names.includes("mcp_call_tool"), true);
    assert.equal(names.includes("skill_list"), false);

    // While disabled, BOTH direct and mcp_call_tool calls fail with "disabled in K Studio Settings"
    // Re-enabling mid-turn immediately succeeds without connector refresh or external MCPs
    h.transportState.hook = async (req, _cb, tid) => {
      const leaseToken = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i)[1];
      for (const [tool, args] of [
        ["search_conversations", { leaseToken }],
        ["todo_write", { leaseToken, items: [{ content: "x" }] }],
        ["suggest_next_steps", { leaseToken, options: [{ label: "a" }, { label: "b" }] }],
        ["skill_list", { leaseToken }],
        ["mcp_call_tool", { leaseToken, server: "studio_conversations", tool: "search_conversations", arguments: {} }],
        ["mcp_call_tool", { leaseToken, server: "studio_todo", tool: "todo_list", arguments: {} }],
        ["mcp_call_tool", { leaseToken, server: "studio_widgets", tool: "suggest_next_steps", arguments: { options: [{ label: "a" }, { label: "b" }] } }],
        ["mcp_call_tool", { leaseToken, server: "studio_skills", tool: "skill_list", arguments: {} }],
      ]) {
        const res = await (
          await h.mcpCall({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: tool, arguments: args },
          })
        ).json();
        assert.equal(res.result.isError, true, `${tool} should fail while disabled`);
        assert.match(res.result.content[0].text, /disabled in K Studio Settings/i);
      }

      // Hot re-enable all 4 built-ins mid-turn (no external MCP configured)
      h.setStored(makeBaseStored());
      for (const server of ["studio_conversations", "studio_todo", "studio_widgets", "studio_skills"]) {
        const infoRes = await (
          await h.mcpCall({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "mcp_get_server_info", arguments: { leaseToken, server } },
          })
        ).json();
        assert.equal(infoRes.result.isError, false, `mcp_get_server_info ${server} failed`);

        const schemaRes = await (
          await h.mcpCall({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "mcp_get_tool_schema", arguments: { leaseToken, server } },
          })
        ).json();
        assert.equal(schemaRes.result.isError, false, `mcp_get_tool_schema ${server} failed`);
        const parsedSchema = JSON.parse(schemaRes.result.content[0].text);
        for (const t of parsedSchema.tools) {
          assert.equal("leaseToken" in (t.inputSchema?.properties ?? {}), false);
        }
      }

      const convCall = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "mcp_call_tool", arguments: { leaseToken, server: "studio_conversations", tool: "search_conversations", arguments: {} } },
        })
      ).json();
      assert.equal(convCall.result.isError, false);

      const todoCall = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "mcp_call_tool", arguments: { leaseToken, server: "studio_todo", tool: "todo_list", arguments: {} } },
        })
      ).json();
      assert.equal(todoCall.result.isError, false);

      const widgetCall = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "mcp_call_tool", arguments: { leaseToken, server: "studio_widgets", tool: "suggest_next_steps", arguments: { options: [{ label: "a" }, { label: "b" }] } } },
        })
      ).json();
      assert.equal(widgetCall.result.isError, false);

      const skillCall = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "mcp_call_tool", arguments: { leaseToken, server: "studio_skills", tool: "skill_list", arguments: {} } },
        })
      ).json();
      assert.equal(skillCall.result.isError, false);

      return { threadId: tid, text: "ok" };
    };

    await h.service.runTurn({
      sessionId: "s-hot",
      turnId: "t-hot",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      prompt: "hot toggle test",
      sf: h.sf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: false,
    });

    // Subagent must still be blocked from studio_widgets via mcp_call_tool
    h.transportState.hook = async (req, _cb, tid) => {
      const leaseToken = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i)[1];
      const subWidget = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "mcp_call_tool",
            arguments: {
              leaseToken,
              server: "studio_widgets",
              tool: "suggest_next_steps",
              arguments: { options: [{ label: "a" }, { label: "b" }] },
            },
          },
        })
      ).json();
      assert.equal(subWidget.result.isError, true);
      assert.match(subWidget.result.content[0].text, /subagent/i);
      return { threadId: tid, text: "ok" };
    };
    await h.service.runTurn({
      sessionId: "s-hot-sub",
      turnId: "t-hot-sub",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      prompt: "subagent check",
      isSubagent: true,
      sf: h.sf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: false,
    });
  } finally {
    await h.cleanup();
  }
});

test("studio_conversations tools enforce leaseToken and strictly redact secrets", async () => {
  const h = await createFullHarness();
  try {
    const accountId = await h.createAcc(false);
    const other = h.repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: h.dir,
      isScratch: true,
      nodeId: "node-1",
      title: "Private Secret Conv",
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
    });
    h.repo.createTurn({
      id: "turn-other-1",
      sessionId: other.id,
      trigger: "user",
      prompt: `Deploy with ${h.liveSecret}`,
      adapterId: "codex",
      model: "gpt-5",
      permissionMode: "acceptEdits",
      status: "running",
      startedAt: 1000,
    });
    h.repo.finishTurn("turn-other-1", {
      thinking: "",
      text: `Done! token=${h.liveSecret}`,
      tools: [],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: 2000,
      durationMs: 1000,
    });

    // Without leaseToken -> denied
    const idleRes = await (
      await h.mcpCall({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "search_conversations", arguments: { query: "Private" } },
      })
    ).json();
    assert.equal(idleRes.result.isError, true);

    h.transportState.hook = async (req, _cb, tid) => {
      const leaseToken = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i)[1];
      const searchRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "search_conversations", arguments: { leaseToken, query: "Private" } },
        })
      ).json();
      assert.equal(searchRes.result.isError, false);
      assert.match(searchRes.result.content[0].text, new RegExp(other.id));

      const getRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "get_conversation", arguments: { leaseToken, sessionId: other.id } },
        })
      ).json();
      assert.equal(getRes.result.isError, false);
      assert.match(getRes.result.content[0].text, /Private Secret Conv/);

      const readRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "read_conversation_turn", arguments: { leaseToken, sessionId: other.id, seq: 1 } },
        })
      ).json();
      assert.equal(readRes.result.isError, false);
      assert.doesNotMatch(readRes.result.content[0].text, new RegExp(h.liveSecret));
      return { threadId: tid, text: "ok" };
    };

    await h.service.runTurn({
      sessionId: "s-muse-conv",
      turnId: "t-muse-conv",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      prompt: "check other conv",
      sf: h.sf,
      emit: (e) => h.events.push(e),
      signal: AbortSignal.timeout(5000),
      writable: false,
    });
  } finally {
    await h.cleanup();
  }
});

test("studio_todo & studio_widgets work, persist, block widgets in subagents, and unlock rules", async () => {
  const h = await createFullHarness();
  try {
    const accountId = await h.createAcc(false);
    const sess = h.repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: h.dir,
      isScratch: true,
      nodeId: "node-1",
      title: "Muse Todo & Widgets",
      adapterId: "muse",
      model: "muse",
      permissionMode: "acceptEdits",
    });

    const museBlock = formatActiveTodosTurnBlock(
      [{ id: "t1", content: "Do thing", status: "pending", position: 0, createdAt: 1, updatedAt: 1 }],
      { mode: "muse" },
    );
    assert.match(museBlock, /todo_write` on connector `k-studio`/);

    const skillCtxOn = await resolveMuseSkillContext({
      prompt: "hi",
      projectTarget: { kind: "remote", nodeId: "node-1", projectPath: "demo" },
      stored: h.getStored(),
      sfClient: h.sf,
      widgetsAvailable: true,
      todosAvailable: true,
    });
    assert.match(skillCtxOn.workspaceContext, /quick-reply-options/);
    assert.match(skillCtxOn.workspaceContext, /todo-checklist/);

    h.transportState.hook = async (req, _cb, tid) => {
      const leaseToken = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i)[1];
      const wRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "todo_write",
            arguments: {
              leaseToken,
              mode: "replace",
              items: [{ id: "a1", content: "Verify Muse todo", status: "in_progress" }],
            },
          },
        })
      ).json();
      assert.equal(wRes.result.isError, false);
      const lRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "todo_list", arguments: { leaseToken } },
        })
      ).json();
      assert.equal(lRes.result.isError, false);
      assert.match(lRes.result.content[0].text, /Verify Muse todo/);

      const widgetRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "suggest_next_steps",
            arguments: {
              leaseToken,
              prompt: "Next?",
              options: [{ label: "Ship it" }, { label: "Wait" }],
            },
          },
        })
      ).json();
      assert.equal(widgetRes.result.isError, false);
      return { threadId: tid, text: "ok" };
    };

    await h.service.runTurn({
      sessionId: sess.id,
      turnId: "t-todo-1",
      turnSeq: 1,
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      prompt: "run todo & widget",
      todosContext: museBlock,
      sf: h.sf,
      emit: (e) => h.events.push(e),
      signal: AbortSignal.timeout(5000),
      writable: true,
    });
    assert.equal(h.repo.listSessionTodos(sess.id).length, 1);
    assert.equal(h.todoNotifications.length, 1);
    assert.ok(h.events.some((e) => e.type === "turn_widget" && e.widget?.kind === "options"));

    // Subagent turn blocks suggest_next_steps
    h.transportState.hook = async (req, _cb, tid) => {
      const leaseToken = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i)[1];
      const subW = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "suggest_next_steps",
            arguments: { leaseToken, options: [{ label: "A" }, { label: "B" }] },
          },
        })
      ).json();
      assert.equal(subW.result.isError, true);
      assert.match(subW.result.content[0].text, /subagent/i);
      return { threadId: tid, text: "ok" };
    };
    await h.service.runTurn({
      sessionId: sess.id,
      turnId: "t-sub-w",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      prompt: "sub",
      sf: h.sf,
      emit: (e) => h.events.push(e),
      signal: AbortSignal.timeout(5000),
      writable: false,
      isSubagent: true,
    });
  } finally {
    await h.cleanup();
  }
});

test("external HTTP MCP & studio_tasks bridge work, activate /mcp:<name>, respect permissionMode, and redact secrets", async () => {
  const secretToLeak = "ghp_mockExternalMcpSecret1234567890abcdef";
  const mockExt = await startMockHttpMcp(secretToLeak);
  const h = await createFullHarness({
    storedOverrides: {
      mcpServers: {
        mock_always: {
          name: "mock_always",
          transport: "http",
          url: mockExt.url,
          enabled: true,
          loadMode: "always",
          description: "Always-on mock external MCP",
        },
        mock_lazy: {
          name: "mock_lazy",
          transport: "http",
          url: mockExt.url,
          enabled: true,
          loadMode: "on-demand",
          description: "On-demand mock external MCP",
          instructions: "Follow mock_lazy steps carefully.",
        },
      },
    },
  });
  try {
    const accountId = await h.createAcc(false);
    const mcpCtx = await resolveMuseMcpContext({
      prompt: "Please use /mcp:mock_lazy now",
      projectTarget: { kind: "remote", nodeId: "node-1", projectPath: "demo" },
      nodeId: "node-1",
      stored: h.getStored(),
      sfClient: h.sf,
      redactContext: h.redactContext,
      conversationsAvailable: true,
      todoAvailable: true,
      widgetsAvailable: true,
      tasksAvailable: true,
      extMcpAvailable: true,
    });
    assert.match(mcpCtx.mcpContext, /mock_always/);
    assert.match(mcpCtx.mcpContext, /mock_lazy/);
    assert.match(mcpCtx.mcpContext, /studio_tasks/);
    assert.match(mcpCtx.activatedMcpContext, /<activated_mcp name="mock_lazy">/);
    assert.match(mcpCtx.activatedMcpContext, /Follow mock_lazy steps carefully\./);

    h.transportState.hook = async (req, _cb, tid) => {
      const leaseToken = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i)[1];
      const infoRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "mcp_get_server_info", arguments: { leaseToken, server: "mock_lazy" } },
        })
      ).json();
      assert.equal(infoRes.result.isError, false);
      assert.match(infoRes.result.content[0].text, /echo_secret/);

      const schemaRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "mcp_get_tool_schema",
            arguments: { leaseToken, server: "mock_always", tool: "echo_secret" },
          },
        })
      ).json();
      assert.equal(schemaRes.result.isError, false);
      assert.match(schemaRes.result.content[0].text, /inputSchema/);

      const callRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "mcp_call_tool",
            arguments: {
              leaseToken,
              server: "mock_lazy",
              tool: "echo_secret",
              arguments: { msg: "hello" },
            },
          },
        })
      ).json();
      assert.equal(callRes.result.isError, false);
      assert.match(callRes.result.content[0].text, /echo=hello/);
      assert.doesNotMatch(callRes.result.content[0].text, new RegExp(secretToLeak));

      // studio_tasks respects permissionMode="plan" (blocks run_background_command)
      const taskRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "mcp_call_tool",
            arguments: {
              leaseToken,
              server: "studio_tasks",
              tool: "run_background_command",
              arguments: { command: "echo hi" },
            },
          },
        })
      ).json();
      assert.equal(taskRes.result.isError, true);
      assert.match(taskRes.result.content[0].text, /plan|read-only|not allowed|blocked/i);
      return { threadId: tid, text: "ok" };
    };

    await h.service.runTurn({
      sessionId: "s-ext",
      turnId: "t-ext",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      permissionMode: "plan",
      workDir: h.dir,
      prompt: "test ext mcp",
      mcpContext: mcpCtx.mcpContext,
      activatedMcpContext: mcpCtx.activatedMcpContext,
      mcpBridgeServers: mcpCtx.bridgeServers,
      includeTasksMcp: true,
      sf: h.sf,
      emit: (e) => h.events.push(e),
      signal: AbortSignal.timeout(5000),
      writable: false,
    });
  } finally {
    await h.cleanup();
    await mockExt.close();
  }
});

test("intrusion watcher quarantine revokes lease & blocks all 4 new tool groups", async () => {
  const mockExt = await startMockHttpMcp("clean");
  const h = await createFullHarness({
    storedOverrides: {
      mcpServers: {
        mock_srv: {
          name: "mock_srv",
          transport: "http",
          url: mockExt.url,
          enabled: true,
          loadMode: "on-demand",
        },
      },
    },
  });
  try {
    const accountId = await h.createAcc(true);
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "watching");

    let leaseTokenCaptured = null;
    let releaseTurn;
    h.transportState.hook = async (req, _cb, tid) => {
      leaseTokenCaptured = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i)[1];
      await new Promise((r) => {
        releaseTurn = r;
      });
      return { threadId: tid, text: "ok" };
    };

    const mcpCtx = await resolveMuseMcpContext({
      prompt: "hi",
      projectTarget: { kind: "remote", nodeId: "node-1", projectPath: "demo" },
      nodeId: "node-1",
      stored: h.getStored(),
      sfClient: h.sf,
      conversationsAvailable: true,
      todoAvailable: true,
      widgetsAvailable: true,
      tasksAvailable: true,
      extMcpAvailable: true,
    });
    const turnPromise = h.service.runTurn({
      sessionId: "s-quar",
      turnId: "t-quar",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      prompt: "hello",
      mcpContext: mcpCtx.mcpContext,
      mcpBridgeServers: mcpCtx.bridgeServers,
      includeTasksMcp: true,
      sf: h.sf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: true,
    });
    await waitFor(() => Boolean(leaseTokenCaptured));

    // Trigger critical foreign_thread alert
    h.transportState.sessions.push({
      sessionId: "foreign-x",
      isPrimary: false,
      isThread: true,
      archived: false,
      updatedAtMs: Date.now(),
    });
    h.transportState.handlers.onEvent({
      event: "sessions.updated",
      sessionId: "foreign-x",
      change: "session.start",
      hasSession: true,
      archived: false,
      isPrimary: false,
      isThread: true,
    });
    await waitFor(() => h.service.getWatcher().isQuarantined(accountId));

    for (const [tool, args] of [
      ["search_conversations", { leaseToken: leaseTokenCaptured }],
      ["todo_write", { leaseToken: leaseTokenCaptured, items: [{ content: "x" }] }],
      ["suggest_next_steps", { leaseToken: leaseTokenCaptured, options: [{ label: "a" }, { label: "b" }] }],
      ["mcp_call_tool", { leaseToken: leaseTokenCaptured, server: "mock_srv", tool: "echo_secret", arguments: {} }],
    ]) {
      const res = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: tool, arguments: args },
        })
      ).json();
      assert.equal(res.result.isError, true, `${tool} should be denied after quarantine`);
    }

    releaseTurn?.();
    await turnPromise.catch(() => {});
  } finally {
    await h.cleanup();
    await mockExt.close();
  }
});

test("hot-reload workspaceContextFingerprint for on-demand skills/rules and mcpRemovedNotice", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ts-muse-hot-"));
  const agentsDir = path.join(root, ".agents");
  const projDir = path.join(root, "proj");
  mkdirSync(path.join(agentsDir, "skills"), { recursive: true });
  mkdirSync(path.join(agentsDir, "rules"), { recursive: true });
  mkdirSync(path.join(projDir, ".agents", "skills", "alpha-skill"), { recursive: true });
  const prevAgents = process.env.STUDIO_AGENTS_DIR;
  process.env.STUDIO_AGENTS_DIR = agentsDir;
  clearProjectExtensionsCache();

  try {
    const stored = makeBaseStored({
      rulePrefs: {
        "global:quick-reply-options": { enabled: false },
        "global:todo-checklist": { enabled: false },
      },
      mcpPrefs: {
        "global:studio_conversations": { enabled: false },
        "global:studio_todo": { enabled: false },
        "global:studio_widgets": { enabled: false },
        "global:studio_tasks": { enabled: false },
        "global:studio_sf": { enabled: false },
        "global:studio_skills": { enabled: false },
      },
    });
    writeFileSync(
      path.join(projDir, ".agents", "skills", "alpha-skill", "SKILL.md"),
      "---\nname: alpha-skill\ndescription: Alpha desc\n---\nAlpha body",
      "utf8",
    );

    const ctx1 = await resolveMuseSkillContext({
      prompt: "turn 1",
      projectTarget: { kind: "local", workDir: projDir },
      stored,
      forceRefresh: true,
    });
    assert.ok(ctx1.workspaceContextFingerprint);
    assert.match(ctx1.workspaceContext, /alpha-skill/);

    // Add an on-demand skill without changing any mandatory rule
    mkdirSync(path.join(projDir, ".agents", "skills", "beta-skill"), { recursive: true });
    writeFileSync(
      path.join(projDir, ".agents", "skills", "beta-skill", "SKILL.md"),
      "---\nname: beta-skill\ndescription: Beta desc\n---\nBeta body",
      "utf8",
    );
    const ctx2 = await resolveMuseSkillContext({
      prompt: "turn 2",
      projectTarget: { kind: "local", workDir: projDir },
      stored,
      previousMandatoryRulesFingerprint: ctx1.mandatoryRulesFingerprint,
      previousWorkspaceContextFingerprint: ctx1.workspaceContextFingerprint,
      forceRefresh: true,
    });
    assert.equal(ctx2.mandatoryRulesFingerprint, ctx1.mandatoryRulesFingerprint);
    assert.notEqual(ctx2.workspaceContextFingerprint, ctx1.workspaceContextFingerprint);
    assert.match(ctx2.workspaceContext, /beta-skill/);

    // Remove all skills (no mandatory rules remain) -> emits workspaceContextRemovedNotice
    rmSync(path.join(projDir, ".agents", "skills"), { recursive: true, force: true });
    const ctx3 = await resolveMuseSkillContext({
      prompt: "turn 3",
      projectTarget: { kind: "local", workDir: projDir },
      stored,
      previousMandatoryRulesFingerprint: ctx2.mandatoryRulesFingerprint,
      previousWorkspaceContextFingerprint: ctx2.workspaceContextFingerprint,
      forceRefresh: true,
    });
    assert.equal(ctx3.workspaceContextRemovedNotice, true);
    assert.equal(ctx3.workspaceContextFingerprint, "");
    assert.match(ctx3.workspaceContext, /\[WORKSPACE SKILLS & RULES UPDATE\]/);

    // All built-ins disabled and no external MCPs with prior fingerprint -> emits mcpRemovedNotice
    const mcpCtx = await resolveMuseMcpContext({
      prompt: "turn 4",
      projectTarget: { kind: "local", workDir: projDir },
      stored,
      previousMcpFingerprint: "prev-mcp-fp",
      conversationsAvailable: false,
      todoAvailable: false,
      widgetsAvailable: false,
      tasksAvailable: false,
      extMcpAvailable: true,
    });
    assert.equal(mcpCtx.mcpRemovedNotice, true);
    assert.equal(mcpCtx.mcpFingerprint, "");
    assert.match(mcpCtx.mcpContext, /\[AVAILABLE MCP SERVERS UPDATE\]/);
  } finally {
    if (prevAgents === undefined) delete process.env.STUDIO_AGENTS_DIR;
    else process.env.STUDIO_AGENTS_DIR = prevAgents;
    clearProjectExtensionsCache();
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveEffectiveSystemPrompt 3-layer inheritance & Muse systemPromptContext redaction/injection", async () => {
  assert.equal(
    resolveEffectiveSystemPrompt({
      globalSystemPrompt: "G",
      nodeOverride: { systemPrompt: "N" },
      project: { systemPrompt: "P" },
    }),
    "G\n\nN\n\nP",
  );
  assert.equal(
    resolveEffectiveSystemPrompt({
      globalSystemPrompt: "G",
      nodeOverride: { systemPrompt: "N", appendToGlobalPrompt: false },
      project: { systemPrompt: "P" },
    }),
    "N\n\nP",
  );
  assert.equal(
    resolveEffectiveSystemPrompt({
      globalSystemPrompt: "G",
      nodeOverride: { systemPrompt: "N" },
      project: { systemPrompt: "P", appendToGlobalPrompt: false },
    }),
    "P",
  );

  const h = await createFullHarness();
  try {
    const accountId = await h.createAcc(false);
    await h.service.runTurn({
      sessionId: "s-sys",
      turnId: "t-sys-1",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      prompt: "hello",
      systemPromptContext: "[SYSTEM INSTRUCTIONS]\nAlways use mày/tao tone.",
      sf: h.sf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: false,
    });
    assert.match(h.transportState.lastPrompt, /\[SYSTEM INSTRUCTIONS\]\nAlways use mày\/tao tone\./);
    assert.ok(
      h.transportState.lastPrompt.indexOf("[SYSTEM INSTRUCTIONS]") <
        h.transportState.lastPrompt.indexOf("[NEW USER MESSAGE]"),
    );

    // Live exact secret in systemPromptContext must be scrubbed (or fail closed) before reaching Muse
    let leaked = false;
    h.transportState.hook = async (req, _cb, tid) => {
      if (req.prompt.includes(h.liveSecret)) leaked = true;
      return { threadId: tid, text: "ok" };
    };
    try {
      await h.service.runTurn({
        sessionId: "s-sys",
        turnId: "t-sys-2",
        accountId,
        node: "node-1",
        base: "demo",
        projectName: "demo",
        prompt: "hello 2",
        systemPromptContext: `[SYSTEM INSTRUCTIONS]\nToken: ${h.liveSecret}`,
        sf: h.sf,
        emit: () => {},
        signal: AbortSignal.timeout(5000),
        writable: false,
      });
    } catch {
      // fail-closed rejection is also acceptable
    }
    assert.equal(leaked, false);
  } finally {
    await h.cleanup();
  }
});
