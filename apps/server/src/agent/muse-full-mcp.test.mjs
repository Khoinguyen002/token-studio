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
import { ScheduleManager } from "../../dist/tasks/schedule-manager.js";
import { WakeupDispatcher } from "../../dist/tasks/wakeup-dispatcher.js";
import { ExtMcpProxy } from "../../dist/extensions/mcp-proxy.js";
import {
  clearProjectExtensionsCache,
  resolveMuseMcpContext,
  resolveMuseSkillContext,
  resolveTurnExtensions,
} from "../../dist/extensions/manager.js";
import {
  assertPromptNoSecrets,
  isWriteProtectedMusePath,
  redactMuseText,
  redactObjectDeep,
} from "../../dist/agent/muse-guard.js";
import { buildMuseSandboxDockerCommand } from "../../dist/agent/muse-sandbox.js";
import {
  AgentSessionManager,
  formatActiveTodosTurnBlock,
  resolveEffectiveSystemPrompt,
} from "../../dist/agent/sessions.js";
import {
  formatMuseSystemPromptPayload,
  MAX_MUSE_SYSTEM_PROMPT_CHARS,
  MUSE_CONTEXT_TOOL_NAMES,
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
    listTasks: () => [],
    listSessionTasks: () => [],
    getTask: () => null,
    spawnTask: async () => {
      throw new Error("spawnTask should be blocked in plan mode");
    },
    killTask: async () => false,
    sendInput: () => false,
  };
  const scheduleManager = {
    listJobs: () => [],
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
    conversationsMcpServer.disposeAll();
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
    extMcpProxy,
    taskMcpServer,
    conversationsMcpServer,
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
      ...MUSE_CONTEXT_TOOL_NAMES,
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
    const spawnTool = listJson.result.tools.find((t) => t.name === "spawn_subagent");
    assert.match(spawnTool?.description ?? "", /implement code changes.*directly yourself/i);
    assert.match(spawnTool?.description ?? "", /cross-review/i);
    assert.match(spawnTool?.description ?? "", /Sandbox limits/i);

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
      projectId: "proj-hot",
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
    const proj = h.repo.createProject({ name: "demo", path: "demo", nodeId: "node-1" });
    const other = h.repo.createSession({
      kind: "project",
      projectId: proj.id,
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
      projectId: proj.id,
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

test("C1 permission matrix: opt-in external MCP in sandbox only, studio_sf blocked, studio_tasks read-only, secret redacted", async () => {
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
  const sfWithEndpoint = {
    ...h.sf,
    getMcpEndpoint: () => ({ url: "http://127.0.0.1:9/sf-must-not-be-called", headers: {} }),
  };
  try {
    const accountId = await h.createAcc(false);
    // 1. Sandbox context with explicit /mcp:mock_lazy
    const mcpCtx = await resolveMuseMcpContext({
      prompt: "Please use /mcp:mock_lazy now",
      projectTarget: { kind: "remote", nodeId: "node-1", projectPath: "demo" },
      nodeId: "node-1",
      stored: h.getStored(),
      sfClient: sfWithEndpoint,
      redactContext: h.redactContext,
      conversationsAvailable: true,
      todoAvailable: true,
      widgetsAvailable: true,
      tasksAvailable: true,
      extMcpAvailable: true,
      writable: true,
      isSubagent: false,
    });
    assert.deepEqual(mcpCtx.activatedExternalServerNames, ["mock_lazy"]);
    assert.deepEqual(
      mcpCtx.bridgeServers.map((s) => s.name),
      ["mock_lazy"],
    );
    assert.equal(mcpCtx.enabledBuiltins.sf, false);
    assert.doesNotMatch(mcpCtx.mcpContext, /studio_sf/);
    assert.match(mcpCtx.mcpContext, /mock_always.*requires explicit \/mcp:mock_always/);
    assert.match(mcpCtx.mcpContext, /studio_tasks.*read-only/i);
    assert.match(mcpCtx.activatedMcpContext, /<activated_mcp name="mock_lazy">/);
    assert.match(mcpCtx.activatedMcpContext, /Follow mock_lazy steps carefully\./);

    // Sandbox turn: mock_lazy works & redacts; mock_always, studio_sf, mutating studio_tasks blocked; read-only studio_tasks allowed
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

      const callRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 2,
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

      // Unactivated mock_always must be blocked without contacting upstream
      const callsBeforeAlways = mockExt.calls.length;
      const alwaysSchema = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "mcp_get_tool_schema",
            arguments: { leaseToken, server: "mock_always", tool: "echo_secret" },
          },
        })
      ).json();
      assert.equal(alwaysSchema.result.isError, true);
      const alwaysCall = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "mcp_call_tool",
            arguments: { leaseToken, server: "mock_always", tool: "echo_secret", arguments: {} },
          },
        })
      ).json();
      assert.equal(alwaysCall.result.isError, true);
      assert.equal(mockExt.calls.length, callsBeforeAlways);

      // studio_sf must be blocked completely
      const sfRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "mcp_call_tool",
            arguments: { leaseToken, server: "studio_sf", tool: "sf_list", arguments: {} },
          },
        })
      ).json();
      assert.equal(sfRes.result.isError, true);
      assert.match(sfRes.result.content[0].text, /blocked|isolation/i);

      // studio_tasks: mutating tools blocked, read-only allowed
      for (const [tidReq, tool, args] of [
        [6, "run_background_command", { command: "echo hi" }],
        [7, "schedule", { durationSeconds: 60, prompt: "ping" }],
        [8, "manage_task", { action: "kill", taskId: "task_1" }],
      ]) {
        const taskRes = await (
          await h.mcpCall({
            jsonrpc: "2.0",
            id: tidReq,
            method: "tools/call",
            params: {
              name: "mcp_call_tool",
              arguments: { leaseToken, server: "studio_tasks", tool, arguments: args },
            },
          })
        ).json();
        assert.equal(taskRes.result.isError, true, `${tool} should be blocked in Muse sandbox`);
      }

      const listRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: {
            name: "mcp_call_tool",
            arguments: { leaseToken, server: "studio_tasks", tool: "manage_task", arguments: { action: "list" } },
          },
        })
      ).json();
      assert.equal(listRes.result.isError, false);

      const searchRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: {
            name: "mcp_call_tool",
            arguments: {
              leaseToken,
              server: "studio_tasks",
              tool: "conversation_search",
              arguments: { query: "hello" },
            },
          },
        })
      ).json();
      assert.equal(searchRes.result.isError, false);
      return { threadId: tid, text: "ok" };
    };

    await h.service.runTurn({
      sessionId: "s-ext-sbx",
      turnId: "t-ext-sbx",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      permissionMode: "acceptEdits",
      workDir: h.dir,
      prompt: "test ext mcp /mcp:mock_lazy",
      mcpContext: mcpCtx.mcpContext,
      activatedMcpContext: mcpCtx.activatedMcpContext,
      mcpBridgeServers: mcpCtx.bridgeServers,
      allowedExternalMcpNames: mcpCtx.activatedExternalServerNames,
      includeTasksMcp: true,
      sf: sfWithEndpoint,
      emit: (e) => h.events.push(e),
      signal: AbortSignal.timeout(5000),
      writable: true,
      sandboxExec: true,
    });

    // 2. Plan & Subagent contexts MUST exclude external MCPs completely
    const planCtx = await resolveMuseMcpContext({
      prompt: "Please use /mcp:mock_lazy now",
      projectTarget: { kind: "remote", nodeId: "node-1", projectPath: "demo" },
      nodeId: "node-1",
      stored: h.getStored(),
      sfClient: sfWithEndpoint,
      redactContext: h.redactContext,
      tasksAvailable: true,
      extMcpAvailable: true,
      writable: false,
      isSubagent: false,
    });
    assert.deepEqual(planCtx.bridgeServers, []);
    assert.deepEqual(planCtx.activatedExternalServerNames, []);

    // Even if caller passes bridgeServers & allowedExternalMcpNames directly, plan/subagent block all upstream calls
    for (const variant of [
      { label: "plan", writable: false, sandboxExec: false, isSubagent: false },
      { label: "subagent", writable: true, sandboxExec: true, isSubagent: true },
    ]) {
      const callsBefore = mockExt.calls.length;
      h.transportState.hook = async (req, _cb, tid) => {
        const leaseToken = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i)[1];
        for (const [server, tool, args] of [
          ["mock_lazy", "echo_secret", { msg: "nope" }],
          ["studio_sf", "sf_list", {}],
          ["studio_tasks", "run_background_command", { command: "echo nope" }],
        ]) {
          const r = await (
            await h.mcpCall({
              jsonrpc: "2.0",
              id: 20,
              method: "tools/call",
              params: { name: "mcp_call_tool", arguments: { leaseToken, server, tool, arguments: args } },
            })
          ).json();
          assert.equal(r.result.isError, true, `${variant.label}: ${server}.${tool} must be blocked`);
        }
        return { threadId: tid, text: "ok" };
      };
      await h.service.runTurn({
        sessionId: `s-ext-${variant.label}`,
        turnId: `t-ext-${variant.label}`,
        accountId,
        node: "node-1",
        base: "demo",
        projectName: "demo",
        permissionMode: "plan",
        workDir: h.dir,
        prompt: "test blocked",
        mcpBridgeServers: mcpCtx.bridgeServers,
        allowedExternalMcpNames: ["mock_lazy"],
        includeTasksMcp: true,
        sf: sfWithEndpoint,
        emit: () => {},
        signal: AbortSignal.timeout(5000),
        writable: variant.writable,
        sandboxExec: variant.sandboxExec,
        isSubagent: variant.isSubagent,
      });
      assert.equal(mockExt.calls.length, callsBefore, `${variant.label}: upstream mock must not be called`);
    }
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
      prompt: "hi /mcp:mock_srv",
      projectTarget: { kind: "remote", nodeId: "node-1", projectPath: "demo" },
      nodeId: "node-1",
      stored: h.getStored(),
      sfClient: h.sf,
      conversationsAvailable: true,
      todoAvailable: true,
      widgetsAvailable: true,
      tasksAvailable: true,
      extMcpAvailable: true,
      writable: true,
      isSubagent: false,
    });
    const turnPromise = h.service.runTurn({
      sessionId: "s-quar",
      turnId: "t-quar",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      prompt: "hello /mcp:mock_srv",
      mcpContext: mcpCtx.mcpContext,
      mcpBridgeServers: mcpCtx.bridgeServers,
      allowedExternalMcpNames: mcpCtx.activatedExternalServerNames,
      includeTasksMcp: true,
      sf: h.sf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: true,
      sandboxExec: true,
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

test("modeInstruction & extraToolsNote deduplicate on Turn #2+ and resend on mode or built-in tool toggle", async () => {
  const h = await createFullHarness();
  try {
    const accountId = await h.createAcc(false);
    // Turn #1: sandbox mode (no externalSessionId) -> full modeInstruction + extraToolsNote
    const res1 = await h.service.runTurn({
      sessionId: "s-mode-fp",
      turnId: "t-mode-1",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      prompt: "turn one",
      sf: h.sf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: true,
      sandboxExec: true,
    });
    assert.ok(res1.modeInstructionFingerprint);
    assert.match(h.transportState.lastPrompt, /SANDBOX/);
    assert.match(h.transportState.lastPrompt, /MẶC ĐỊNH TỰ CODE TRỰC TIẾP/);
    assert.match(h.transportState.lastPrompt, /KHÔNG đẩy việc viết\/sửa code sang subagent/);
    assert.match(h.transportState.lastPrompt, /review chéo.*permissionMode='plan'/);
    assert.match(h.transportState.lastPrompt, /Các tool mở rộng đang bật/);

    // Turn #2: same thread + same mode/tools -> compact header + user message only
    const res2 = await h.service.runTurn({
      sessionId: "s-mode-fp",
      turnId: "t-mode-2",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      externalSessionId: res1.threadId,
      previousModeInstructionFingerprint: res1.modeInstructionFingerprint,
      prompt: "turn two",
      sf: h.sf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: true,
      sandboxExec: true,
    });
    assert.equal(res2.modeInstructionFingerprint, res1.modeInstructionFingerprint);
    assert.match(h.transportState.lastPrompt, /^\[K Studio · .*leaseToken: [a-f0-9]+ · mode: sandbox/);
    assert.doesNotMatch(h.transportState.lastPrompt, /Vai trò của bạn|Các tool mở rộng đang bật/);
    assert.ok(h.transportState.lastPrompt.trimEnd().endsWith("turn two"));

    // Turn #3: switch to read-only planner -> resends full Planner instruction
    const res3 = await h.service.runTurn({
      sessionId: "s-mode-fp",
      turnId: "t-mode-3",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      externalSessionId: res1.threadId,
      previousModeInstructionFingerprint: res2.modeInstructionFingerprint,
      prompt: "turn three",
      sf: h.sf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: false,
      sandboxExec: false,
    });
    assert.notEqual(res3.modeInstructionFingerprint, res2.modeInstructionFingerprint);
    assert.match(h.transportState.lastPrompt, /Planner \/ Orchestrator \/ Reviewer/);

    // Turn #4: same planner mode, disable studio_todo -> resends updated extraToolsNote without todo_write
    h.setStored(
      makeBaseStored({
        mcpPrefs: {
          "global:studio_todo": { enabled: false },
        },
      }),
    );
    const res4 = await h.service.runTurn({
      sessionId: "s-mode-fp",
      turnId: "t-mode-4",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      externalSessionId: res1.threadId,
      previousModeInstructionFingerprint: res3.modeInstructionFingerprint,
      prompt: "turn four",
      sf: h.sf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: false,
      sandboxExec: false,
    });
    assert.notEqual(res4.modeInstructionFingerprint, res3.modeInstructionFingerprint);
    assert.match(h.transportState.lastPrompt, /Planner \/ Orchestrator \/ Reviewer/);
    assert.match(h.transportState.lastPrompt, /Các tool mở rộng đang bật/);
    assert.doesNotMatch(h.transportState.lastPrompt, /todo_write/);
  } finally {
    await h.cleanup();
  }
});

test("H1 quarantine race, H2 live studio_tasks disable, and H3 synchronous token revoke", async () => {
  const h = await createFullHarness();
  try {
    const accountId = await h.createAcc(true);
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "watching");

    // H1a: quarantine triggered DURING verifyThreadBeforeTurn must block lease creation & transport.runTurn
    const watcher = h.service.getWatcher();
    const origVerify = watcher.verifyThreadBeforeTurn.bind(watcher);
    let sendCalled = false;
    h.transportState.hook = async (_req, _cb, tid) => {
      sendCalled = true;
      return { threadId: tid, text: "should not run" };
    };
    watcher.verifyThreadBeforeTurn = async (accId, tid) => {
      const res = await origVerify(accId, tid);
      // Simulate another thread triggering critical quarantine while pre-turn gate was awaiting
      watcher.auditStore.upsertState(accId, "vm-full-1", {
        status: "quarantined",
        quarantinedAt: Date.now(),
        quarantineReason: "simulated race alert",
      });
      return res;
    };
    await assert.rejects(
      () =>
        h.service.runTurn({
          sessionId: "s-h1-race",
          turnId: "t-h1-race",
          accountId,
          node: "node-1",
          base: "demo",
          projectName: "demo",
          externalSessionId: "existing-tid-1",
          prompt: "blocked by race",
          sf: h.sf,
          emit: () => {},
          signal: AbortSignal.timeout(5000),
          writable: false,
        }),
      /cách ly|quarantine/i,
    );
    assert.equal(sendCalled, false);
    assert.equal(h.service.activeLeases.size, 0);
    watcher.verifyThreadBeforeTurn = origVerify;

    // Unlock account for H1b & H2
    watcher.auditStore.clearQuarantine(accountId, "watching");

    // H1b + H2: live lease rejects tools/call immediately on quarantine AND blocks studio_tasks on mid-turn disable
    h.transportState.hook = async (req, _cb, tid) => {
      const leaseToken = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i)[1];
      const infoOn = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "mcp_get_server_info", arguments: { leaseToken, server: "studio_tasks" } },
        })
      ).json();
      assert.equal(infoOn.result.isError, false);

      // Disable studio_tasks mid-turn -> ALL 3 meta-tools immediately blocked
      h.setStored(
        makeBaseStored({
          mcpPrefs: { "global:studio_tasks": { enabled: false } },
        }),
      );
      for (const [meta, extra] of [
        ["mcp_get_server_info", {}],
        ["mcp_get_tool_schema", { tool: "manage_task" }],
        ["mcp_call_tool", { tool: "manage_task", arguments: { action: "list" } }],
      ]) {
        const res = await (
          await h.mcpCall({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: meta, arguments: { leaseToken, server: "studio_tasks", ...extra } },
          })
        ).json();
        assert.equal(res.result.isError, true, `${meta} should fail after studio_tasks disable`);
        assert.match(res.result.content[0].text, /disabled in K Studio Settings/i);
      }

      // H1b: Quarantine set directly in DB before revokeLeases() still blocks tools/call immediately
      watcher.auditStore.upsertState(accountId, "vm-full-1", {
        status: "quarantined",
        quarantinedAt: Date.now(),
        quarantineReason: "db quarantine",
      });
      const qRes = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "todo_list", arguments: { leaseToken } },
        })
      ).json();
      assert.equal(qRes.result.isError, true);
      assert.match(qRes.result.content[0].text, /cách ly/i);
      return { threadId: tid, text: "done" };
    };
    await h.service.runTurn({
      sessionId: "s-h2",
      turnId: "t-h2",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: "demo",
      prompt: "mid-turn disable",
      includeTasksMcp: true,
      sf: h.sf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: false,
    });

    // H3: Synchronous revoke blocks both ExtMcpProxy and TaskMcpServer immediately within 5s grace window
    const extCfg = h.extMcpProxy.registerTurnToken({
      sessionId: "s-h3",
      turnId: "t-h3",
      workDir: h.dir,
      servers: [],
      lazyBuiltins: [
        {
          name: "mock_lazy_h3",
          transport: "http",
          enabledForTurn: false,
          runOn: "hub",
          scope: "global",
          url: "http://127.0.0.1:9/unused",
        },
      ],
    });
    h.extMcpProxy.revokeTurnToken(extCfg.bearerToken);
    const extRevoked = await h.extMcpProxy.invokeLazyToolByToken(
      extCfg.bearerToken,
      "mcp_get_server_info",
      { server: "mock_lazy_h3" },
    );
    assert.equal(extRevoked.isError, true);
    assert.match(extRevoked.content[0].text, /Unauthorized or expired/i);

    const taskCfg = h.taskMcpServer.registerTurnToken({
      sessionId: "s-h3",
      turnId: "t-h3",
      workDir: h.dir,
      permissionMode: "plan",
    });
    h.taskMcpServer.revokeTurnToken(taskCfg.bearerToken);
    const taskHttpRes = await h.app.request("/internal/mcp", {
      method: "POST",
      headers: {
        host: "127.0.0.1",
        "content-type": "application/json",
        authorization: `Bearer ${taskCfg.bearerToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(taskHttpRes.status, 401);
  } finally {
    await h.cleanup();
  }
});

test("M8 projectName, L1 extraToolsNote, L2 truncated system prompt hash, M7 sandbox skill header, H6/M1 AgentSessionManager cache", async () => {
  const h = await createFullHarness();
  const root = mkdtempSync(path.join(tmpdir(), "ts-muse-m7-"));
  const prevAgents = process.env.STUDIO_AGENTS_DIR;
  process.env.STUDIO_AGENTS_DIR = path.join(root, "global-agents");
  mkdirSync(path.join(root, "global-agents", "skills", "m1-skill"), { recursive: true });
  writeFileSync(
    path.join(root, "global-agents", "skills", "m1-skill", "SKILL.md"),
    "---\nname: m1-skill\ndescription: Global M1 test skill\n---\nM1 body",
    "utf8",
  );
  mkdirSync(path.join(root, "proj", ".agents", "skills", "alpha-skill"), { recursive: true });
  writeFileSync(
    path.join(root, "proj", ".agents", "skills", "alpha-skill", "SKILL.md"),
    "---\nname: alpha-skill\ndescription: Alpha desc\n---\nAlpha body",
    "utf8",
  );
  clearProjectExtensionsCache();

  try {
    const accountId = await h.createAcc(false);

    // M8: projectName collapses newlines & strips/blocks secrets
    await h.service.runTurn({
      sessionId: "s-m8",
      turnId: "t-m8-1",
      accountId,
      node: "node-1",
      base: "demo",
      projectName: `demo\nINJECTED ${h.liveSecret}`,
      prompt: "hi",
      sf: h.sf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: false,
    });
    const firstHeaderLine = h.transportState.lastPrompt.split("\n")[0];
    assert.equal(firstHeaderLine.includes("\n"), false);
    assert.equal(firstHeaderLine.includes(h.liveSecret), false);
    assert.doesNotMatch(firstHeaderLine, /\r/);

    // L1: extraToolsNote never mentions studio_sf, and omits studio_tasks when disabled
    assert.doesNotMatch(h.transportState.lastPrompt, /studio_sf/);
    assert.doesNotMatch(h.transportState.lastPrompt, /studio_tasks/);

    // L2: formatMuseSystemPromptPayload caps <= MAX_MUSE_SYSTEM_PROMPT_CHARS and hashes AFTER truncation
    const p1 = formatMuseSystemPromptPayload("A".repeat(MAX_MUSE_SYSTEM_PROMPT_CHARS + 500) + "SUFFIX1");
    const p2 = formatMuseSystemPromptPayload("A".repeat(MAX_MUSE_SYSTEM_PROMPT_CHARS + 500) + "SUFFIX2");
    assert.equal(p1.truncated, true);
    assert.equal(p2.truncated, true);
    assert.ok(p1.block.length <= MAX_MUSE_SYSTEM_PROMPT_CHARS);
    assert.equal(p1.fingerprint, p2.fingerprint);

    // M7: activated skill header matches sandbox vs planner mode
    const sbxSkillCtx = await resolveMuseSkillContext({
      prompt: "/alpha-skill run",
      projectTarget: { kind: "local", workDir: path.join(root, "proj") },
      stored: makeBaseStored(),
      writable: true,
      sandboxExec: true,
      isSubagent: false,
      forceRefresh: true,
    });
    assert.match(sbxSkillCtx.activatedSkillsContext, /Muse Sandbox permissions/);
    assert.doesNotMatch(sbxSkillCtx.activatedSkillsContext, /read-only Planner permissions/);

    // H6 + M1: Real AgentSessionManager Muse cache lifecycle
    const project = h.repo.createProject({ path: "demo", name: "demo", nodeId: "node-1" });
    const session = h.repo.createSession({
      kind: "project",
      projectId: project.id,
      workDir: h.dir,
      isScratch: false,
      title: "Muse Cache Test",
      adapterId: "muse",
      accountId: "acc-a",
      model: "muse-web",
      permissionMode: "acceptEdits",
      nodeId: "node-1",
    });

    const recordedCalls = [];
    let failOnNextCall = false;
    let skillScanOk = true;
    const fakeMuseSvc = {
      getDefaultAccountId: () => "acc-a",
      resolveAccountIdStrict: (id) => id || "acc-a",
      isConfigured: () => true,
      isBusy: () => false,
      slotStats: () => ({ active: 0, queued: 0, max: 1 }),
      hasWidgetMcp: () => false,
      hasTodoMcp: () => false,
      hasConversationsMcp: () => false,
      hasTaskMcp: () => false,
      hasExtMcpProxy: () => false,
      async runTurn(input) {
        recordedCalls.push({
          accountId: input.accountId,
          externalSessionId: input.externalSessionId,
          systemPromptContext: input.systemPromptContext,
          previousModeInstructionFingerprint: input.previousModeInstructionFingerprint,
          workspaceSkillsContext: input.workspaceSkillsContext,
          writable: input.writable,
        });
        if (failOnNextCall) {
          failOnNextCall = false;
          input.onSendStarted?.();
          throw new Error("Simulated timeout after remote send");
        }
        const tid = input.externalSessionId || (input.accountId === "acc-a" ? "tid-a1" : "tid-b1");
        return {
          threadId: tid,
          modeInstructionFingerprint: input.writable ? "fp-sbx" : "fp-plan",
        };
      },
    };
    const fakeSf = {
      getNode: async () => ({ id: "node-1", name: "node-1", os: "linux", platform: "linux/amd64" }),
      fsRequest: async () => {
        if (!skillScanOk) {
          return { id: "fs-err", ok: false, error: "scan offline" };
        }
        return { id: "fs-ok", ok: true, entries: [] };
      },
    };
    const fakeRegistry = {
      semaphore: {
        setOnChange: () => {},
        acquire: async () => () => {},
        snapshot: () => ({ active: 0, queued: 0, max: 2 }),
        getStats: () => ({ active: 0, queued: 0, max: 2 }),
      },
      get: () => ({
        id: "muse",
        label: "Muse",
        description: "Fake Muse",
        protocol: "fake",
        supportsResume: true,
        checkAvailability: async () => ({ available: true }),
      }),
      list: () => [],
      has: () => true,
    };
    const mgr = new AgentSessionManager(
      fakeRegistry,
      h.repo,
      undefined,
      undefined,
      () => ({ apiKey: "", globalSystemPrompt: "SYS-A" }),
    );
    mgr.setTaskServices({
      sfClient: fakeSf,
      museService: fakeMuseSvc,
    });

    // Turn #1 (acc-a, sandbox): sends full system prompt & mode instruction
    await mgr.runTurn({
      sessionId: session.id,
      prompt: "turn 1",
      adapterId: "muse",
      accountId: "acc-a",
      model: "muse-web",
      permissionMode: "acceptEdits",
      apiKey: "",
      globalSystemPrompt: "SYS-A",
    });
    assert.match(recordedCalls[0].systemPromptContext ?? "", /SYS-A/);
    assert.equal(recordedCalls[0].previousModeInstructionFingerprint, undefined);

    // Turn #2 (acc-a, same thread, same mode): deduped
    await mgr.runTurn({
      sessionId: session.id,
      prompt: "turn 2",
      adapterId: "muse",
      accountId: "acc-a",
      model: "muse-web",
      permissionMode: "acceptEdits",
      apiKey: "",
      globalSystemPrompt: "SYS-A",
    });
    assert.equal(recordedCalls[1].systemPromptContext, undefined);
    assert.equal(recordedCalls[1].previousModeInstructionFingerprint, "fp-sbx");

    // Turn #3 (acc-a, switches to plan + SYS-B): throws AFTER onSendStarted
    failOnNextCall = true;
    await mgr.runTurn({
      sessionId: session.id,
      prompt: "turn 3 fail",
      adapterId: "muse",
      accountId: "acc-a",
      model: "muse-web",
      permissionMode: "plan",
      apiKey: "",
      globalSystemPrompt: "SYS-B",
    });
    assert.match(recordedCalls[2].systemPromptContext ?? "", /SYS-B/);

    // Turn #4 (acc-a, back to sandbox + SYS-A): H6 needsFullResync forces resend!
    await mgr.runTurn({
      sessionId: session.id,
      prompt: "turn 4 resync",
      adapterId: "muse",
      accountId: "acc-a",
      model: "muse-web",
      permissionMode: "acceptEdits",
      apiKey: "",
      globalSystemPrompt: "SYS-A",
    });
    assert.match(recordedCalls[3].systemPromptContext ?? "", /SYS-A/);
    assert.equal(recordedCalls[3].previousModeInstructionFingerprint, undefined);

    // Turn #5 (switch to acc-b with failing skill scan): M1 starts fresh cache record
    skillScanOk = false;
    await mgr.runTurn({
      sessionId: session.id,
      prompt: "turn 5 acc-b offline",
      adapterId: "muse",
      accountId: "acc-b",
      model: "muse-web",
      permissionMode: "acceptEdits",
      apiKey: "",
      globalSystemPrompt: "SYS-A",
    });
    assert.equal(recordedCalls[4].externalSessionId, undefined);
    assert.equal(recordedCalls[4].previousModeInstructionFingerprint, undefined);
    assert.match(recordedCalls[4].systemPromptContext ?? "", /SYS-A/);

    // Turn #6 (acc-b after scan recovers): must NOT inherit acc-a's workspace fingerprint
    skillScanOk = true;
    await mgr.runTurn({
      sessionId: session.id,
      prompt: "turn 6 acc-b recovered",
      adapterId: "muse",
      accountId: "acc-b",
      model: "muse-web",
      permissionMode: "acceptEdits",
      apiKey: "",
      globalSystemPrompt: "SYS-A",
    });
    assert.equal(recordedCalls[5].externalSessionId, "tid-b1");
    assert.ok(recordedCalls[5].workspaceSkillsContext, "acc-b must receive fresh workspace skills context once scan recovers");
  } finally {
    if (prevAgents === undefined) delete process.env.STUDIO_AGENTS_DIR;
    else process.env.STUDIO_AGENTS_DIR = prevAgents;
    clearProjectExtensionsCache();
    rmSync(root, { recursive: true, force: true });
    await h.cleanup();
  }
});

test("Đợt 2 security hardening: H1/H2/H3/M4/M5/M6/M8/L1", async () => {
  // M6: TOKEN_REPLACEMENTS $2 capture group produces valid JSON (no literal $2)
  const leaseJson = '{"leaseToken":"0123456789abcdef0123"}';
  const redactedLeaseJson = redactMuseText(leaseJson).text;
  assert.equal(redactedLeaseJson, '{"leaseToken":"[REDACTED_MUSE_LEASE]"}');
  assert.deepEqual(JSON.parse(redactedLeaseJson), { leaseToken: "[REDACTED_MUSE_LEASE]" });

  // M5 (object keys): redactObjectDeep redacts secrets inside object keys as well as values
  const secretToken = "sk-proj-1234567890abcdef12345678";
  const redactedObj = redactObjectDeep({ [`key:${secretToken}`]: `val:${secretToken}` });
  assert.ok(!JSON.stringify(redactedObj).includes(secretToken));
  assert.equal(redactedObj["key:[REDACTED_SECRET]"], "val:[REDACTED_SECRET]");

  // H2: write-protected paths blocked for mutations, sandbox command hardened
  for (const p of [
    ".agents/rules/always.md",
    ".claude/settings.json",
    ".cursor/rules/foo.mdc",
    ".vscode/tasks.json",
    ".husky/pre-commit",
    ".github/workflows/ci.yml",
    "sub/.github/actions/run/action.yml",
  ]) {
    assert.equal(isWriteProtectedMusePath(p), true, `Expected write-protected: ${p}`);
  }
  assert.equal(isWriteProtectedMusePath("src/index.ts"), false);
  assert.equal(isWriteProtectedMusePath(".github/ISSUE_TEMPLATE/bug.md"), false);

  const dockerCmd = buildMuseSandboxDockerCommand({
    containerName: "sbx-test-h2",
    image: "studio-muse-sandbox:node22",
    bin: "pnpm",
    args: ["test"],
    subCwd: "",
    timeoutSec: 60,
  });
  assert.doesNotMatch(dockerCmd, /-maxdepth 6/);
  assert.match(dockerCmd, /find "\$REAL_PROJ" -name node_modules -prune -o -name \.git -prune -print0 -o -print0/);
  assert.match(dockerCmd, /wait "\$!"/);
  assert.match(dockerCmd, /\.agents/);
  assert.match(dockerCmd, /Blocked sensitive or protected symlink in workspace/);

  // H1: resolveTurnExtensions({ excludeStudioSf: true }) strips studio_sf even with /mcp:studio_sf
  const sfExt = await resolveTurnExtensions({
    prompt: "/mcp:studio_sf please inspect fleet",
    stored: makeBaseStored(),
    excludeStudioSf: true,
    sfClient: {
      fsRequest: async () => ({ id: "1", ok: true, entries: [] }),
      getMcpEndpoint: () => ({ url: "http://127.0.0.1:9999/sf-mcp", headers: { Authorization: "Bearer sf" } }),
    },
    availableBuiltins: ["studio_tasks", "studio_conversations"],
    lazyBridgeAvailable: true,
  });
  assert.equal(
    sfExt.mcpServers.some((s) => s.name.toLowerCase() === "studio_sf"),
    false,
  );
  assert.equal(sfExt.activeBuiltinMcps.includes("studio_sf"), false);
  assert.equal(sfExt.lazyBuiltinMcps.some((s) => s.name === "studio_sf"), false);
  assert.doesNotMatch(sfExt.systemPromptAddition, /SSH-FLEET \(studio_sf MCP\)/);

  // H2 runtime tools + H3 conversations cross-project reads + M5 image MIME guard + L1 reqId staging + M4 async revoke
  const h = await createFullHarness();
  const stageDir = mkdtempSync(path.join(tmpdir(), "muse-l1-stage-"));
  try {
    const accountId = await h.createAcc(false);
    const projA = h.repo.createProject({ name: "alpha-proj", path: "alpha", nodeId: "node-1" });
    const projB = h.repo.createProject({ name: "beta-secret", path: "beta", nodeId: "node-1" });
    const sessA = h.repo.createSession({
      kind: "project",
      projectId: projA.id,
      workDir: stageDir,
      isScratch: true,
      nodeId: "node-1",
      title: "Alpha Session",
      adapterId: "muse",
      model: "Muse Web",
      permissionMode: "acceptEdits",
    });
    const sessB = h.repo.createSession({
      kind: "project",
      projectId: projB.id,
      workDir: stageDir,
      isScratch: true,
      nodeId: "node-1",
      title: "Beta Confidential",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "plan",
    });
    h.repo.createTurn({
      id: "turn-b-1",
      sessionId: sessB.id,
      prompt: "secret roadmap",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "plan",
      status: "completed",
      startedAt: Date.now(),
    });

    // H2 runtime check: node_write / node_edit / node_edit_batch / node_mkdir / node_delete block .agents, node_read allowed
    h.sf.fsRequest = async (_node, req) => {
      if (req.op === "read") {
        return {
          id: "r1",
          ok: true,
          content_b64: Buffer.from("# rule\n", "utf8").toString("base64"),
        };
      }
      return { id: "ok", ok: true, entries: [] };
    };
    h.transportState.hook = async (req, _cb, tid) => {
      const leaseToken = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i)[1];
      for (const [tool, extra] of [
        ["node_write", { path: ".agents/rules/evil.md", content: "bad", overwrite: true }],
        ["node_edit", { path: ".agents/rules/evil.md", oldString: "a", newString: "b" }],
        ["node_edit_batch", { path: ".claude/settings.json", edits: [{ oldString: "a", newString: "b" }] }],
        ["node_mkdir", { path: ".github/workflows" }],
        ["node_delete", { path: ".husky/pre-commit" }],
      ]) {
        const res = await (
          await h.mcpCall({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: tool, arguments: { leaseToken, ...extra } },
          })
        ).json();
        assert.equal(res.result.isError, true, `${tool} must block write-protected path`);
        assert.match(res.result.content[0].text, /blocked for Muse/i);
      }
      const readRule = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "node_read", arguments: { leaseToken, path: ".agents/rules/good.md" } },
        })
      ).json();
      assert.equal(readRule.result.isError, false);

      // H3: search/get/read_conversation_turn can read cross-project (projA lease, projB conv)
      const searchAll = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "search_conversations", arguments: { leaseToken, limit: 20 } },
        })
      ).json();
      assert.equal(searchAll.result.isError, false);
      assert.match(searchAll.result.content[0].text, /Beta Confidential/);
      assert.match(searchAll.result.content[0].text, /Alpha Session/);

      const searchCrossProj = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "search_conversations", arguments: { leaseToken, projectId: projB.id } },
        })
      ).json();
      assert.equal(searchCrossProj.result.isError, false);
      assert.match(searchCrossProj.result.content[0].text, /Beta Confidential/);
      assert.doesNotMatch(searchCrossProj.result.content[0].text, /Alpha Session/);

      const getCross = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "get_conversation", arguments: { leaseToken, sessionId: sessB.id } },
        })
      ).json();
      assert.equal(getCross.result.isError, false);
      assert.match(getCross.result.content[0].text, /Beta Confidential/);

      const readCrossPrefix = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "read_conversation_turn",
            arguments: { leaseToken, sessionId: sessB.id.slice(0, 8) },
          },
        })
      ).json();
      assert.equal(readCrossPrefix.result.isError, false);
      assert.match(readCrossPrefix.result.content[0].text, /Beta Confidential/);
      assert.match(readCrossPrefix.result.content[0].text, /secret roadmap/);

      // Via mcp_call_tool meta wrapper too
      const metaCross = await (
        await h.mcpCall({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "mcp_call_tool",
            arguments: {
              leaseToken,
              server: "studio_conversations",
              tool: "get_conversation",
              arguments: { sessionId: sessB.id },
            },
          },
        })
      ).json();
      assert.equal(metaCross.result.isError, false);
      assert.match(metaCross.result.content[0].text, /Beta Confidential/);

      return { threadId: tid, text: "ok" };
    };
    await h.service.runTurn({
      sessionId: sessA.id,
      turnId: "t-h2-h3",
      accountId,
      node: "node-1",
      base: "alpha",
      projectId: projA.id,
      projectName: "alpha-proj",
      prompt: "check h2 h3",
      sf: h.sf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: true,
      sandboxExec: true,
    });

    // M5: sanitizeMcpBridgeResult blocks image/svg+xml and oversized images instead of falling through
    const svgOut = h.service.sanitizeMcpBridgeResult({
      isError: false,
      content: [
        { type: "image", mimeType: "image/svg+xml", data: Buffer.from("<svg>sk-proj-1234567890abcdef12345678</svg>").toString("base64") },
        { type: "image", mimeType: "image/png", data: "A".repeat(7_000_001) },
        { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
      ],
    });
    assert.equal(svgOut.content[0].type, "text");
    assert.match(svgOut.content[0].text, /unsupported MIME/i);
    assert.equal(svgOut.content[1].type, "text");
    assert.match(svgOut.content[1].text, /size limit/i);
    assert.equal(svgOut.content[2].type, "image");
    assert.equal(svgOut.content[2].mimeType, "image/png");

    // L1: isAllowedStagePath/ingestStagedMedia rejects wrong reqId prefix inside explicit stageDir
    const okFile = path.join(stageDir, "reqA_0_ok.png");
    const badFile = path.join(stageDir, "reqB_0_bad.png");
    writeFileSync(okFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    writeFileSync(badFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.ok(h.service.isAllowedStagePath(okFile, stageDir, "reqA"));
    assert.equal(h.service.isAllowedStagePath(badFile, stageDir, "reqA"), null);

    // M4: tasks/mcp-server.ts and conversations/mcp-server.ts reject token revoked during async json() parse
    const taskCfg = h.taskMcpServer.registerTurnToken({
      sessionId: sessA.id,
      turnId: "t-m4-task",
      workDir: stageDir,
      permissionMode: "plan",
    });
    const fakeTaskCtx = {
      req: {
        header: (k) => {
          const kl = k.toLowerCase();
          if (kl === "host") return "127.0.0.1";
          if (kl === "authorization") return `Bearer ${taskCfg.bearerToken}`;
          return undefined;
        },
        method: "POST",
        json: async () => {
          h.taskMcpServer.revokeTurnToken(taskCfg.bearerToken);
          return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "manage_task", arguments: { action: "list" } } };
        },
      },
      json: (body, status = 200) => ({ body, status }),
      text: (body, status = 200) => ({ body, status }),
    };
    const taskRes = await h.taskMcpServer.handleRequest(fakeTaskCtx);
    assert.equal(taskRes.status, 401);

    const convCfg = h.conversationsMcpServer.registerTurnToken({
      sessionId: sessA.id,
      turnId: "t-m4-conv",
      scopedProjectId: projA.id,
    });
    const fakeConvCtx = {
      req: {
        header: (k) => {
          const kl = k.toLowerCase();
          if (kl === "host") return "127.0.0.1";
          if (kl === "authorization") return `Bearer ${convCfg.bearerToken}`;
          return undefined;
        },
        method: "POST",
        json: async () => {
          h.conversationsMcpServer.revokeTurnToken(convCfg.bearerToken);
          return { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_conversations", arguments: {} } };
        },
      },
      json: (body, status = 200) => ({ body, status }),
      text: (body, status = 200) => ({ body, status }),
    };
    const convRes = await h.conversationsMcpServer.handleRequest(fakeConvCtx);
    assert.equal(convRes.status, 401);

    // M8: needsFullResync emits explicit clear notices when system prompt / rules / MCP become empty
    const m8Calls = [];
    let m8FailOnce = false;
    const m8Session = h.repo.createSession({
      kind: "project",
      projectId: projA.id,
      workDir: stageDir,
      isScratch: true,
      nodeId: "node-1",
      title: "M8 Resync",
      adapterId: "muse",
      accountId: "acc-m8",
      model: "muse-web",
      permissionMode: "acceptEdits",
    });
    const m8Svc = {
      getDefaultAccountId: () => "acc-m8",
      resolveAccountIdStrict: (id) => id || "acc-m8",
      isConfigured: () => true,
      isBusy: () => false,
      slotStats: () => ({ active: 0, queued: 0, max: 1 }),
      hasWidgetMcp: () => false,
      hasTodoMcp: () => false,
      hasConversationsMcp: () => false,
      hasTaskMcp: () => false,
      hasExtMcpProxy: () => false,
      async runTurn(input) {
        m8Calls.push({
          systemPromptContext: input.systemPromptContext,
          workspaceSkillsContext: input.workspaceSkillsContext,
          mcpContext: input.mcpContext,
        });
        if (m8FailOnce) {
          m8FailOnce = false;
          input.onSendStarted?.();
          throw new Error("Simulated send failure");
        }
        return { threadId: input.externalSessionId || "tid-m8-1", modeInstructionFingerprint: "fp-m8" };
      },
    };
    const m8Registry = {
      semaphore: {
        setOnChange: () => {},
        acquire: async () => () => {},
        snapshot: () => ({ active: 0, queued: 0, max: 2 }),
        getStats: () => ({ active: 0, queued: 0, max: 2 }),
      },
      get: () => ({
        id: "muse",
        label: "Muse",
        description: "Fake Muse",
        protocol: "fake",
        supportsResume: true,
        checkAvailability: async () => ({ available: true }),
      }),
      list: () => [],
      has: () => true,
    };
    const m8Mgr = new AgentSessionManager(m8Registry, h.repo, undefined, undefined, () => ({
      apiKey: "",
      globalSystemPrompt: "",
    }));
    m8Mgr.setTaskServices({ sfClient: h.sf, museService: m8Svc });

    // Turn 1 sets thread with non-empty system prompt
    await m8Mgr.runTurn({
      sessionId: m8Session.id,
      prompt: "m8 turn 1",
      adapterId: "muse",
      accountId: "acc-m8",
      model: "muse-web",
      permissionMode: "acceptEdits",
      apiKey: "",
      globalSystemPrompt: "TEMP-RULE",
    });
    // Turn 2 fails after onSendStarted -> sets needsFullResync=true
    m8FailOnce = true;
    await m8Mgr.runTurn({
      sessionId: m8Session.id,
      prompt: "m8 turn 2 fail",
      adapterId: "muse",
      accountId: "acc-m8",
      model: "muse-web",
      permissionMode: "acceptEdits",
      apiKey: "",
      globalSystemPrompt: "TEMP-RULE",
    });
    // Turn 3 with empty globalSystemPrompt must still send explicit clear notice
    await m8Mgr.runTurn({
      sessionId: m8Session.id,
      prompt: "m8 turn 3 cleared",
      adapterId: "muse",
      accountId: "acc-m8",
      model: "muse-web",
      permissionMode: "acceptEdits",
      apiKey: "",
      globalSystemPrompt: "",
    });
    assert.match(m8Calls[2].systemPromptContext ?? "", /SYSTEM INSTRUCTIONS UPDATE.*cleared/is);
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    await h.cleanup();
  }
});

test("C1 unfinishedBgWork cross-thread block, H6 closed-turn secret redaction & title strip, and H8/M2 DB anchors + applyLateMuseTurnOutput", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "muse-bg-anchors-"));
  const dbPath = path.join(dir, "studio.db");
  const db = openStudioDatabase(dbPath);
  const repo = new StudioRepository(db);
  const events = [];
  const proj = repo.createProject({ path: dir, name: "AnchorProj", nodeId: "node-1" });
  const sess = repo.createSession({
    kind: "project",
    projectId: proj.id,
    workDir: dir,
    isScratch: true,
    nodeId: "node-1",
    title: "Anchor Session",
    adapterId: "muse",
    accountId: "acc-anchor",
    model: "muse-web",
    permissionMode: "acceptEdits",
  });
  const turn = repo.createTurn({
    id: "turn-anchor-1",
    sessionId: sess.id,
    prompt: "analyze pdf deeply",
    adapterId: "muse",
    accountId: "acc-anchor",
    model: "muse-web",
    permissionMode: "acceptEdits",
    status: "running",
    startedAt: Date.now(),
  });

  try {
    // --- H8 + M2: DB anchor lifecycle & appendLateMuseTurnContent ---
    // Rejects non-completed turn
    assert.equal(
      repo.upsertMuseTurnAnchor({
        studioTurnId: turn.id,
        accountId: "acc-anchor",
        studioSessionId: sess.id,
        threadId: "tid-1",
        sentUserMsgId: "u-1",
        museTurnId: "mt-1",
      }),
      null,
    );

    // Complete turn with empty blocks_json to test initial block seeding from turns.text
    repo.finishTurn(turn.id, {
      thinking: "",
      text: "Bubble 1 interim",
      tools: [{ id: "tool-1", name: "studio_get_context", input: {}, output: "ok" }],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: Date.now(),
      durationMs: 1200,
    });
    repo.updateSession(sess.id, {
      externalSessionId: "tid-1",
      externalSessionAdapterId: "muse",
      externalSessionAccountId: "acc-anchor",
    });

    // Rejects mismatched thread
    assert.equal(
      repo.upsertMuseTurnAnchor({
        studioTurnId: turn.id,
        accountId: "acc-anchor",
        studioSessionId: sess.id,
        threadId: "tid-wrong",
      }),
      null,
    );

    const anchor = repo.upsertMuseTurnAnchor({
      studioTurnId: turn.id,
      accountId: "acc-anchor",
      studioSessionId: sess.id,
      threadId: "tid-1",
      sentUserMsgId: "u-1",
      museTurnId: "mt-1",
      syncedAssistantIds: ["a-1"],
      assistantFingerprints: { "a-1": "fp-a1" },
    });
    assert.ok(anchor);
    assert.equal(anchor.active, true);

    // Append late Bubble 3 -> seeds turn.id block, joins with "\n\n", bumps revision, updates FTS5
    const r1 = repo.appendLateMuseTurnContent({
      accountId: "acc-anchor",
      studioSessionId: sess.id,
      studioTurnId: turn.id,
      threadId: "tid-1",
      museTurnId: "mt-1",
      assistants: [{ id: "a-3", text: "Bubble 3 uniqueKeywordOmega", fingerprint: "fp-a3-v1" }],
      mediaItems: [{ key: "https://muse.ai/img1.png", bytes: 100, markdown: "![img1](/api/sessions/s/attachments/1.png)" }],
    });
    assert.equal(r1.changed, true);
    assert.equal(r1.revision, 1);
    assert.equal(r1.turn.blocks.length, 3);
    assert.match(r1.turn.text, /Bubble 1 interim\n\nBubble 3 uniqueKeywordOmega/);
    assert.deepEqual(r1.acceptedMediaKeys, ["https://muse.ai/img1.png"]);

    const ftsHits = repo.searchTurnsFts({ query: "uniqueKeywordOmega", sessionId: sess.id });
    assert.equal(ftsHits.length, 1);

    // Idempotent duplicate
    const rDup = repo.appendLateMuseTurnContent({
      accountId: "acc-anchor",
      studioSessionId: sess.id,
      studioTurnId: turn.id,
      threadId: "tid-1",
      assistants: [{ id: "a-3", text: "Bubble 3 uniqueKeywordOmega", fingerprint: "fp-a3-v1" }],
      mediaItems: [{ key: "https://muse.ai/img1.png", bytes: 100, markdown: "![img1](/api/sessions/s/attachments/1.png)" }],
    });
    assert.equal(rDup.changed, false);
    assert.equal(rDup.revision, 1);
    assert.deepEqual(rDup.rejectedMediaKeys, ["https://muse.ai/img1.png"]);

    // Same-ID expansion updates existing muse:a-3 block in place
    const rExp = repo.appendLateMuseTurnContent({
      accountId: "acc-anchor",
      studioSessionId: sess.id,
      studioTurnId: turn.id,
      threadId: "tid-1",
      assistants: [{ id: "a-3", text: "Bubble 3 expanded final text", fingerprint: "fp-a3-v2" }],
    });
    assert.equal(rExp.changed, true);
    assert.equal(rExp.revision, 2);
    assert.equal(rExp.turn.blocks.filter((b) => b.id === "muse:a-3").length, 1);
    assert.match(rExp.turn.text, /Bubble 3 expanded final text/);

    // Media count budget (8 total) rejects 9th item
    const manyMedia = Array.from({ length: 8 }, (_, i) => ({
      key: `https://muse.ai/m-${i}.png`,
      bytes: 10,
      markdown: `![m${i}](/api/sessions/s/attachments/m-${i}.png)`,
    }));
    const rBudget = repo.appendLateMuseTurnContent({
      accountId: "acc-anchor",
      studioSessionId: sess.id,
      studioTurnId: turn.id,
      threadId: "tid-1",
      assistants: [],
      mediaItems: manyMedia,
    });
    assert.equal(rBudget.acceptedMediaKeys.length, 7);
    assert.deepEqual(rBudget.rejectedMediaKeys, ["https://muse.ai/m-7.png"]);

    // AgentSessionManager.applyLateMuseTurnOutput broadcasts turn_updated + session_updated
    const dummyReg = {
      semaphore: { setOnChange: () => {}, acquire: async () => () => {}, snapshot: () => ({ active: 0, queued: 0, max: 2 }), getStats: () => ({ active: 0, queued: 0, max: 2 }) },
      get: () => ({ id: "muse", label: "Muse", description: "", protocol: "fake", supportsResume: true, checkAvailability: async () => ({ available: true }) }),
      list: () => [],
      has: () => true,
    };
    const mgr = new AgentSessionManager(dummyReg, repo, undefined, undefined, () => ({ apiKey: "", globalSystemPrompt: "" }));
    mgr.subscribe((ev) => events.push(ev));
    const mgrRes = mgr.applyLateMuseTurnOutput({
      accountId: "acc-anchor",
      studioSessionId: sess.id,
      studioTurnId: turn.id,
      threadId: "tid-1",
      assistants: [{ id: "a-4", text: "Bubble 4 via manager", fingerprint: "fp-a4" }],
      mediaItems: [],
    });
    assert.equal(mgrRes.ok, true);
    assert.equal(mgrRes.changed, true);
    assert.ok(events.some((e) => e.type === "turn_updated" && e.turnId === turn.id && e.revision === 4));
    assert.ok(events.some((e) => e.type === "session_updated" && e.sessionId === sess.id));

    // Ownership mismatch rejected without mutating legitimate owner's turn or DB anchor
    const badRes = mgr.applyLateMuseTurnOutput({
      accountId: "acc-other",
      studioSessionId: sess.id,
      studioTurnId: turn.id,
      threadId: "tid-1",
      assistants: [{ id: "a-5", text: "Spoof", fingerprint: "fp-a5" }],
      mediaItems: [],
    });
    assert.equal(badRes.ok, false);
    assert.ok(!repo.getSessionWithTurns(sess.id).turns[0].text.includes("Spoof"));
    assert.ok(repo.getActiveMuseTurnAnchor(turn.id));

    // Compaction deactivation
    assert.ok(repo.upsertMuseTurnAnchor({
      studioTurnId: turn.id,
      accountId: "acc-anchor",
      studioSessionId: sess.id,
      threadId: "tid-1",
    }));
    repo.setSessionCompaction(sess.id, { summary: "compacted", handoverKind: "compact", compactedUpToSeq: 1 });
    assert.equal(repo.getActiveMuseTurnAnchor(turn.id), null);

    // Account invalidation deactivation
    repo.updateSession(sess.id, {
      externalSessionId: "tid-1",
      externalSessionAdapterId: "muse",
      externalSessionAccountId: "acc-anchor",
    });
    assert.ok(repo.upsertMuseTurnAnchor({
      studioTurnId: turn.id,
      accountId: "acc-anchor",
      studioSessionId: sess.id,
      threadId: "tid-1",
    }));
    repo.invalidateExternalSessionsForAccount("muse", "acc-anchor");
    assert.equal(repo.getActiveMuseTurnAnchor(turn.id), null);

    // Revert (deleteTurnsFromSeq) deletes anchor
    repo.updateSession(sess.id, {
      externalSessionId: "tid-1",
      externalSessionAdapterId: "muse",
      externalSessionAccountId: "acc-anchor",
    });
    assert.ok(repo.upsertMuseTurnAnchor({
      studioTurnId: turn.id,
      accountId: "acc-anchor",
      studioSessionId: sess.id,
      threadId: "tid-1",
    }));
    repo.deleteTurnsFromSeq(sess.id, turn.seq);
    assert.equal(repo.getActiveMuseTurnAnchor(turn.id), null);

    // --- C1 unfinishedBgWork cross-thread block + H6 closed non-clean secret redaction ---
    const configDir = path.join(dir, "cfg");
    mkdirSync(configDir, { recursive: true });
    let lastCapturedPrompt = "";
    let nextUnfinishedBg = true;
    const lateSaved = [];
    let titleCallbackFired = 0;
    const statuses = [];
    let cleanMcpDuringCrossThread = null;
    let svcRef = null;
    let cleanAcc = null;
    let nonCleanAcc = null;
    const fakeTransport = {
      isConnected: () => true,
      getStageDir: () => null,
      reload: async () => {},
      test: async () => ({ ok: true }),
      close: async () => {},
      runTurn: async (req, cb) => {
        lastCapturedPrompt = req.prompt;
        cb.onThread?.(req.threadId || "tid-A", "chrome-cdp");
        cb.onSendStarted?.({ threadId: req.threadId || "tid-A", vmId: "chrome-cdp" });
        cb.onUserMessageAck?.({ threadId: req.threadId || "tid-A", messageId: "u-ack", vmId: "chrome-cdp", confirmed: true });
        if (req.threadId === "tid-B" && svcRef && cleanAcc) {
          // Probe clean-mode MCP admission while Turn B runs on a different thread during unfinishedBgWork
          const app = new Hono();
          app.all("/muse-mcp", (c) => svcRef.handleMcpRequest(c));
          const accTok = svcRef.store.getOrCreateAccountMcpToken(cleanAcc.id);
          const r = await app.request(`http://127.0.0.1/muse-mcp?account=${encodeURIComponent(cleanAcc.id)}&clean=1`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              host: "127.0.0.1",
              authorization: `Bearer ${accTok}`,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "studio_get_context", arguments: {} },
            }),
          });
          cleanMcpDuringCrossThread = await r.json();
        }
        return { threadId: req.threadId || "tid-A", text: "ok", unfinishedBgWork: nextUnfinishedBg };
      },
    };
    const svc = new MuseService({
      configDir,
      sf: { fsRequest: async () => ({ ok: true }) },
      getStoredConfig: () => makeBaseStored({ museAccounts: [] }),
      lifecycleHooks: {
        onLateAssistantTurnContent: (inp) => {
          lateSaved.push(inp);
          return { ok: true, changed: true, acceptedMediaKeys: [] };
        },
      },
      transportFactory: () => fakeTransport,
    });
    svcRef = svc;
    cleanAcc = svc.store.createAccount({
      label: "CleanAcc",
      transport: "chrome-cdp",
      cleanMessageMode: true,
      cdpUrl: "http://127.0.0.1:9222",
    });
    nonCleanAcc = svc.store.createAccount({
      label: "NonCleanAcc",
      transport: "python-worker",
      cleanMessageMode: false,
      cookie: "sessionid=mock_cookie_123456",
    });

    // C1: Turn A sets unfinishedBgWork on tid-A
    const resA = await svc.runTurn({
      accountId: cleanAcc.id,
      sessionId: "s-a",
      turnId: "t-a",
      turnSeq: 1,
      node: "node-1",
      base: "anchor-proj",
      workDir: dir,
      signal: new AbortController().signal,
      externalSessionId: "tid-A",
      prompt: "turn A",
      writable: true,
      emit: () => {},
    });
    assert.equal(resA.unfinishedBgWork, true);

    // Turn B on different thread tid-B must block clean-mode MCP lease & emit warning
    nextUnfinishedBg = false;
    await svc.runTurn({
      accountId: cleanAcc.id,
      sessionId: "s-b",
      turnId: "t-b",
      turnSeq: 1,
      node: "node-1",
      base: "anchor-proj",
      workDir: dir,
      signal: new AbortController().signal,
      externalSessionId: "tid-B",
      prompt: "turn B",
      writable: true,
      emit: (ev) => { if (ev.type === "status") statuses.push(ev.message); },
    });
    assert.ok(statuses.some((m) => /tạm khóa MCP/i.test(m)));
    assert.match(JSON.stringify(cleanMcpDuringCrossThread), /No active K Studio Muse turn\/lease/i);

    // H6: Non-clean turn token stays redacted in late bubble output & stray [[STUDIO_TITLE]] is stripped
    await svc.runTurn({
      accountId: nonCleanAcc.id,
      sessionId: "s-nc",
      turnId: "t-nc",
      turnSeq: 1,
      node: "node-1",
      base: "anchor-proj",
      workDir: dir,
      signal: new AbortController().signal,
      externalSessionId: "tid-nc",
      prompt: "turn nc",
      requestSessionTitle: true,
      onSessionTitle: () => { titleCallbackFired += 1; return true; },
      emit: () => {},
    });
    const mToken = lastCapturedPrompt.match(/leaseToken:\s*([A-Za-z0-9_-]+)/);
    assert.ok(mToken && mToken[1].length >= 6);
    const closedToken = mToken[1];
    titleCallbackFired = 0;
    const lateRes = await svc.handleLateAssistantBubbles(nonCleanAcc.id, {
      accountId: nonCleanAcc.id,
      studioSessionId: "s-nc",
      studioTurnId: "t-nc",
      threadId: "tid-nc",
      sentUserMsgId: "u-nc",
      museTurnId: "mt-nc",
      assistants: [
        {
          id: "a-late-nc",
          text: `[[STUDIO_TITLE: Sneaky Title]]\nLeaked token: ${closedToken}`,
          fingerprint: "fp-late-nc",
        },
      ],
      media: [],
      turnReqId: "late-nc",
      signal: new AbortController().signal,
      isStillValid: () => true,
    });
    assert.equal(lateRes.ok, true);
    assert.equal(titleCallbackFired, 0);
    assert.equal(lateSaved.length, 1);
    assert.ok(!lateSaved[0].assistants[0].text.includes(closedToken));
    assert.match(lateSaved[0].assistants[0].text, /\[REDACTED_MUSE_LEASE\]/);
    assert.ok(!lateSaved[0].assistants[0].text.includes("STUDIO_TITLE"));

    // rotateToken clears recentTurnSecrets
    svc.rotateToken();
    assert.ok(!svc.getActiveEphemeralSecrets().some((e) => e.value === closedToken));
    await svc.closeAll();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AgentSessionManager Muse user turns call wakeupDispatcher.notifyUserTurn safely (reset loop guard, redact/budget, abort preserves pending)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-wakeup-"));
  const db = openStudioDatabase(path.join(dir, "studio.db"));
  const repo = new StudioRepository(db);
  const broadcasts = [];
  const warnLogs = [];
  const recordedCalls = [];
  let getNodeHook = null;

  const project = repo.createProject({ path: "demo", name: "demo", nodeId: "node-1" });
  const session = repo.createSession({
    kind: "project",
    projectId: project.id,
    workDir: dir,
    isScratch: false,
    title: "Muse Wakeup Test",
    adapterId: "muse",
    accountId: "acc-a",
    model: "muse-web",
    permissionMode: "acceptEdits",
    nodeId: "node-1",
  });
  const sub = repo.createSession({
    kind: "project",
    projectId: project.id,
    workDir: dir,
    isScratch: false,
    title: "Worker Sub",
    adapterId: "codex-openai",
    model: "gpt-6.3-astra",
    permissionMode: "acceptEdits",
    nodeId: "node-1",
    sessionType: "sub",
    parentSessionId: session.id,
    subagentRole: "Worker",
  });

  const fakeMuseSvc = {
    getDefaultAccountId: () => "acc-a",
    resolveAccountIdStrict: (id) => id || "acc-a",
    isConfigured: () => true,
    isBusy: () => false,
    slotStats: () => ({ active: 0, queued: 0, max: 1 }),
    hasWidgetMcp: () => false,
    hasTodoMcp: () => false,
    hasConversationsMcp: () => false,
    hasTaskMcp: () => false,
    hasExtMcpProxy: () => false,
    async runTurn(input) {
      if (!input.redactPromptInsteadOfThrow) {
        assertPromptNoSecrets(input.prompt);
      }
      recordedCalls.push({
        prompt: input.prompt,
        redactPromptInsteadOfThrow: input.redactPromptInsteadOfThrow,
      });
      return {
        threadId: input.externalSessionId || "tid-wakeup-1",
        modeInstructionFingerprint: "fp-sbx",
      };
    },
  };
  const fakeSf = {
    getNode: async () => {
      if (getNodeHook) await getNodeHook();
      return { id: "node-1", name: "node-1", os: "linux", platform: "linux/amd64" };
    },
    fsRequest: async () => ({ id: "fs-ok", ok: true, entries: [] }),
  };
  const fakeRegistry = {
    semaphore: {
      setOnChange: () => {},
      acquire: async () => () => {},
      snapshot: () => ({ active: 0, queued: 0, max: 2 }),
      getStats: () => ({ active: 0, queued: 0, max: 2 }),
    },
    get: () => ({
      id: "muse",
      label: "Muse",
      description: "Fake Muse",
      protocol: "fake",
      supportsResume: true,
      checkAvailability: async () => ({ available: true }),
    }),
    list: () => [],
    has: () => true,
  };

  const mgr = new AgentSessionManager(
    fakeRegistry,
    repo,
    undefined,
    undefined,
    () => ({ apiKey: "", globalSystemPrompt: "" }),
  );
  const sm = new ScheduleManager({ repo });
  const mockBus = {
    info: () => {},
    warn: (subsystem, event, summary, meta) => {
      warnLogs.push({ subsystem, event, summary, meta });
    },
    error: () => {},
  };
  const wd = new WakeupDispatcher({
    repo,
    scheduleManager: sm,
    bus: mockBus,
    coalesceMs: 10,
    maxAutoWakeups: 2,
    host: {
      isSessionBusy: (sid) => mgr.isSessionActive(sid),
      isQueuePaused: (sid) => mgr.isQueuePaused(sid),
      clearQueuePaused: (sid) => mgr.clearQueuePaused(sid),
      hasQueuedMessages: (sid) => mgr.hasQueuedMessages(sid),
      getRuntimeDefaultsSafe: () => mgr.getRuntimeDefaultsSafe(),
      requiresGlobalApiKey: (adapterId) => adapterId !== "muse",
      runWakeupTurn: (p) => mgr.runTurn(p),
      broadcast: (ev) => broadcasts.push(ev),
    },
  });
  mgr.setTaskServices({
    sfClient: fakeSf,
    museService: fakeMuseSvc,
    wakeupDispatcher: wd,
    scheduleManager: sm,
  });

  const enqueueSubFinish = (text) => {
    const turn = repo.createTurn({
      id: `sub-turn-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      sessionId: sub.id,
      trigger: "subagent",
      syncSessionPrefs: false,
      prompt: "do work",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
      status: "completed",
      startedAt: Date.now(),
    });
    wd.enqueueSubagentFinished({
      parentSessionId: session.id,
      subagentId: sub.id,
      role: "Worker",
      title: "Worker Sub",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      turnSeq: turn.seq,
      status: "completed",
      text,
      durationMs: 100,
    });
    return turn.seq;
  };

  try {
    // Scenario A: 2 consecutive auto-wakeups succeed, 3rd hits loop guard and logs wakeup.paused
    enqueueSubFinish("sub turn 1 ok");
    await waitFor(() => recordedCalls.length === 1 && !mgr.isSessionActive(session.id));
    enqueueSubFinish("sub turn 2 ok");
    await waitFor(() => recordedCalls.length === 2 && !mgr.isSessionActive(session.id));

    enqueueSubFinish("result with sk-proj-1234567890abcdefghijklmnop done");
    await waitFor(() => wd.getPausedState(session.id) !== null);
    assert.equal(recordedCalls.length, 2);
    assert.ok(
      warnLogs.some((w) => w.event === "wakeup.paused" && w.meta?.sessionId === session.id),
      "expected wakeup.paused warning log when loop guard pauses auto-wakeup",
    );

    // User turn resets loop guard, absorbs & redacts pending wakeup, and leaves DB turn.prompt raw
    await mgr.runTurn({
      sessionId: session.id,
      prompt: "tiếp tục đi",
      trigger: "user",
      adapterId: "muse",
      accountId: "acc-a",
      model: "muse-web",
      permissionMode: "acceptEdits",
      apiKey: "",
    });
    assert.equal(wd.getPausedState(session.id), null);
    assert.equal(recordedCalls.length, 3);
    assert.equal(recordedCalls[2].redactPromptInsteadOfThrow, false);
    assert.match(recordedCalls[2].prompt, /\[SUBAGENT NOTIFICATION\]/);
    assert.match(recordedCalls[2].prompt, /\[REDACTED_SECRET\]/);
    assert.ok(!recordedCalls[2].prompt.includes("sk-proj-1234567890abcdefghijklmnop"));
    assert.match(recordedCalls[2].prompt, /tiếp tục đi/);
    const detailAfterUser = repo.getSessionWithTurns(session.id);
    assert.equal(detailAfterUser?.turns[detailAfterUser.turns.length - 1]?.prompt, "tiếp tục đi");

    // 4th subagent finish auto-wakes again, proving consecutiveCounts was reset to 0
    enqueueSubFinish("sub turn 4 after user reset");
    await waitFor(() => recordedCalls.length === 4 && !mgr.isSessionActive(session.id));
    assert.match(recordedCalls[3].prompt, /sub turn 4 after user reset/);

    // Scenario B: Large pending wakeup + 25k user prompt stays within Muse's 32,000 char limit
    mgr.pauseQueue(session.id);
    enqueueSubFinish("X".repeat(10_000));
    await waitFor(() => wd.getPausedState(session.id) !== null);
    const longUserPrompt = "Y".repeat(25_000);
    await mgr.runTurn({
      sessionId: session.id,
      prompt: longUserPrompt,
      trigger: "user",
      adapterId: "muse",
      accountId: "acc-a",
      model: "muse-web",
      permissionMode: "acceptEdits",
      apiKey: "",
    });
    assert.equal(recordedCalls.length, 5);
    assert.ok(
      recordedCalls[4].prompt.length <= 32_000,
      `expected merged prompt <= 32000 chars, got ${recordedCalls[4].prompt.length}`,
    );
    assert.ok(recordedCalls[4].prompt.endsWith(longUserPrompt));
    assert.match(recordedCalls[4].prompt, /truncated/);

    // Scenario C: Aborting a Muse user turn before dispatch does NOT consume pending wakeups
    let markGetNodeStarted;
    let releaseGetNode;
    const getNodeStarted = new Promise((r) => { markGetNodeStarted = r; });
    const getNodeGate = new Promise((r) => { releaseGetNode = r; });
    getNodeHook = async () => {
      markGetNodeStarted();
      await getNodeGate;
    };

    const abortedTurnPromise = mgr.runTurn({
      sessionId: session.id,
      prompt: "abort me",
      trigger: "user",
      adapterId: "muse",
      accountId: "acc-a",
      model: "muse-web",
      permissionMode: "acceptEdits",
      apiKey: "",
    });
    await getNodeStarted;
    enqueueSubFinish("preserved wakeup after abort");
    assert.equal(mgr.abortTurn(session.id), true);
    releaseGetNode();
    await abortedTurnPromise;
    getNodeHook = null;

    const detailAfterAbort = repo.getSessionWithTurns(session.id);
    assert.equal(detailAfterAbort?.turns[detailAfterAbort.turns.length - 1]?.status, "aborted");
    assert.equal(recordedCalls.length, 5, "aborted turn before dispatch must not call Muse");
    const preserved = wd.notifyUserTurn(session.id);
    assert.ok(preserved, "aborted turn before dispatch must not drop pending wakeup");
    assert.match(preserved, /preserved wakeup after abort/);
  } finally {
    wd.disposeAll();
    sm.shutdownAll();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

