import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AdapterRegistry,
  assertEgressProxyReady,
  buildCodexOpenAiEnv,
  buildCodexOpenAiTurnArgs,
  buildEgressProxyEnv,
  CodexAppServerClient,
  CodexOpenAiAdapter,
  ensureCodexOpenAiHomeConfig,
  parseEgressProxyUrl,
  probeEgressProxy,
  redactProxyUrl,
  resolveCodexOpenAiReasoningSummary,
} from "@studio/adapters";
import { Hono } from "hono";
import { AgentSessionManager, SessionCompactionError } from "../../dist/agent/sessions.js";
import { CodexOpenAiService } from "../../dist/codex-openai/service.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { registerSessionRoutes } from "../../dist/routes/sessions.js";

function createMockAppServerHarness(handler) {
  const spawns = [];

  const spawner = (opts) => {
    const stdoutListeners = new Set();
    const stderrListeners = new Set();
    const closeListeners = new Set();
    const errorListeners = new Set();
    const received = [];
    let closed = false;

    const sendRawLine = (obj) => {
      if (closed) return;
      const line = JSON.stringify(obj);
      for (const cb of stdoutListeners) cb(line);
    };

    const procHandle = {
      opts,
      received,
      sendResponse(id, result) {
        sendRawLine({ id, result });
      },
      sendError(id, code, message, data) {
        sendRawLine({ id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
      },
      sendNotification(method, params) {
        sendRawLine(params !== undefined ? { method, params } : { method });
      },
      sendRequest(id, method, params) {
        sendRawLine({ id, method, params });
      },
      emitStderr(chunk) {
        if (closed) return;
        for (const cb of stderrListeners) cb(chunk);
      },
      terminate(code = 0) {
        if (closed) return;
        closed = true;
        for (const cb of closeListeners) cb(code);
      },
      get closed() {
        return closed;
      },
    };

    spawns.push(procHandle);

    return {
      writeLine(line) {
        if (closed) return;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        received.push(parsed);
        queueMicrotask(() => {
          handler(parsed, procHandle, spawns.length - 1);
        });
      },
      close() {
        procHandle.terminate(0);
      },
      onStdoutLine(cb) {
        stdoutListeners.add(cb);
      },
      onStderr(cb) {
        stderrListeners.add(cb);
      },
      onClose(cb) {
        closeListeners.add(cb);
      },
      onError(cb) {
        errorListeners.add(cb);
      },
    };
  };

  return { spawner, spawns };
}

test("CodexAppServerClient: handshake omits jsonrpc/params, retries -32001 overload, replies to server requests, and surfaces stderr on exit", async () => {
  let modelListAttempts = 0;
  let capturedServerReply = null;
  const serverRequestWaiter = {};
  const serverRequestReplied = new Promise((resolve) => {
    serverRequestWaiter.resolve = resolve;
  });

  const { spawner, spawns } = createMockAppServerHarness((msg, srv) => {
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, { userAgent: "codex-cli/0.118.0" });
    } else if (msg.method === "model/list") {
      modelListAttempts += 1;
      if (modelListAttempts <= 2) {
        srv.sendError(msg.id, -32001, "Server overloaded, retry");
      } else {
        srv.sendResponse(msg.id, { data: [{ id: "gpt-5.4" }], nextCursor: null });
      }
    } else if (msg.id === 99 && !msg.method) {
      capturedServerReply = msg;
      serverRequestWaiter.resolve();
    }
  });

  const client = new CodexAppServerClient({
    binaryPath: "codex",
    args: ["app-server", "--listen", "stdio://"],
    cwd: os.tmpdir(),
    env: process.env,
    spawner,
    onServerRequest: (method, params) => {
      assert.equal(method, "item/commandExecution/requestApproval");
      assert.equal(params.command, "rm -rf /");
      return { decision: "decline" };
    },
  });

  try {
    await client.initialize();
    const spawn = spawns[0];
    assert.ok(spawn);

    const initMsg = spawn.received.find((m) => m.method === "initialize");
    const initializedMsg = spawn.received.find((m) => m.method === "initialized");
    assert.ok(initMsg);
    assert.equal("jsonrpc" in initMsg, false);
    assert.ok(initializedMsg);
    assert.equal("jsonrpc" in initializedMsg, false);
    assert.equal("params" in initializedMsg, false);

    // -32001 overload retry
    const res = await client.request("model/list", { includeHidden: false });
    assert.equal(modelListAttempts, 3);
    assert.deepEqual(res.data, [{ id: "gpt-5.4" }]);

    // Server request -> client JSON-RPC reply
    spawn.sendRequest(99, "item/commandExecution/requestApproval", { command: "rm -rf /" });
    await serverRequestReplied;
    assert.deepEqual(capturedServerReply, { id: 99, result: { decision: "decline" } });

    // Unexpected crash with stderr rejects pending request cleanly (strips benign stdin banner)
    const pendingReq = client.request("account/read", { refreshToken: false });
    spawn.emitStderr("Reading additional input from stdin...\nfatal: auth database corrupted\n");
    spawn.terminate(1);

    await assert.rejects(pendingReq, /fatal: auth database corrupted/);
  } finally {
    client.close();
  }
});

test("CodexOpenAiAdapter: config/env/args isolation, streaming, redaction, per-turn token accounting, resume, rate limits, and abort interrupt", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-openai-adapter-"));
  const codexHome = path.join(tmpRoot, "codex-openai-home");
  const workDir = path.join(tmpRoot, "workspace");
  fs.mkdirSync(workDir, { recursive: true });
  const imgPath = path.join(tmpRoot, "shot.png");
  fs.writeFileSync(imgPath, Buffer.from([137, 80, 78, 71]));

  try {
    // 1. Config & env & args helpers
    const firstHome = ensureCodexOpenAiHomeConfig(codexHome);
    assert.equal(firstHome, codexHome);
    const cfgPath = path.join(codexHome, "config.toml");
    const initialCfg = fs.readFileSync(cfgPath, "utf8");
    assert.match(initialCfg, /cli_auth_credentials_store\s*=\s*"file"/);

    // Custom config edits must NOT be clobbered on subsequent ensures
    fs.writeFileSync(cfgPath, `${initialCfg}\nmodel = "gpt-5.4"\n`, "utf8");
    ensureCodexOpenAiHomeConfig(codexHome);
    assert.match(fs.readFileSync(cfgPath, "utf8"), /model = "gpt-5\.4"/);

    const prevEnv = {
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
      TOKEN_STUDIO_CODEX_KEY: process.env.TOKEN_STUDIO_CODEX_KEY,
    };
    process.env.OPENAI_API_KEY = "sk-alibaba-leak";
    process.env.OPENAI_BASE_URL = "https://coding-intl.dashscope.aliyuncs.com/v1";
    process.env.TOKEN_STUDIO_CODEX_KEY = "sk-sp-leak";
    try {
      const sanitizedEnv = buildCodexOpenAiEnv(codexHome, { CUSTOM_TOK: "ok" });
      assert.equal(sanitizedEnv.CODEX_HOME, codexHome);
      assert.equal(sanitizedEnv.OPENAI_API_KEY, undefined);
      assert.equal(sanitizedEnv.OPENAI_BASE_URL, undefined);
      assert.equal(sanitizedEnv.TOKEN_STUDIO_CODEX_KEY, undefined);
      assert.equal(sanitizedEnv.CUSTOM_TOK, "ok");
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const args = buildCodexOpenAiTurnArgs(
      {
        sessionId: "s-args",
        turnId: "t-args",
        prompt: "hi",
        workspaceRoot: workDir,
        model: "gpt-5.4",
        permissionMode: "acceptEdits",
        taskMcp: {
          url: "http://127.0.0.1:4310/internal/mcp",
          bearerToken: "t1",
          envVarName: "STUDIO_TASK_MCP_TOKEN",
        },
        nodeMcp: {
          url: "http://127.0.0.1:4310/internal/node-mcp",
          bearerToken: "n1",
          envVarName: "STUDIO_NODE_MCP_TOKEN",
        },
      },
      "read-only",
    );
    const appServerIdx = args.indexOf("app-server");
    assert.ok(appServerIdx > 0);
    assert.deepEqual(args.slice(appServerIdx), ["app-server", "--listen", "stdio://"]);
    assert.ok(args.includes("features.shell_tool=false"));
    assert.ok(args.includes("features.view_image=false"));
    assert.ok(args.some((a) => a.startsWith("mcp_servers.studio_node=")));
    assert.ok(args.some((a) => a.startsWith("mcp_servers.studio_tasks=")));

    // 2. Adapter runTurn flows (Turn #1 thread/start + Turn #2 thread/resume + Turn #3 abort)
    const rateLimitUpdates = [];
    const approvalReplies = [];
    const { spawner, spawns } = createMockAppServerHarness((msg, srv, idx) => {
      if (msg.method === "initialize") {
        srv.sendResponse(msg.id, {});
      } else if (msg.method === "thread/start") {
        srv.sendResponse(msg.id, { thread: { id: "thr-turn-1" } });
      } else if (msg.method === "thread/resume") {
        srv.sendResponse(msg.id, { thread: { id: msg.params.threadId } });
      } else if (msg.method === "turn/start") {
        const turnId = `codex-turn-${idx + 1}`;
        srv.sendResponse(msg.id, { turn: { id: turnId } });

        if (idx === 0) {
          srv.sendNotification("account/rateLimits/updated", {
            rateLimits: {
              limitId: "codex",
              planType: "plus",
              primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1735689600 },
              secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1736208000 },
            },
          });

          srv.sendNotification("item/started", {
            threadId: "thr-turn-1",
            item: { type: "reasoning", id: "rsn-1" },
          });
          srv.sendNotification("item/reasoning/summaryTextDelta", {
            threadId: "thr-turn-1",
            itemId: "rsn-1",
            delta: "Step 1 analyze",
          });
          srv.sendNotification("item/reasoning/summaryPartAdded", {
            threadId: "thr-turn-1",
            itemId: "rsn-1",
            summaryIndex: 1,
          });
          srv.sendNotification("item/reasoning/summaryTextDelta", {
            threadId: "thr-turn-1",
            itemId: "rsn-1",
            delta: "Step 2 reply",
          });
          srv.sendNotification("item/completed", {
            threadId: "thr-turn-1",
            item: { type: "reasoning", id: "rsn-1", summary: [{ text: "MUST NOT DUPLICATE" }] },
          });

          srv.sendNotification("item/started", {
            threadId: "thr-turn-1",
            item: {
              type: "mcpToolCall",
              id: "mcp-1",
              server: "studio_node",
              tool: "node_read_image",
              arguments: { path: "shot.png" },
            },
          });
          srv.sendNotification("item/completed", {
            threadId: "thr-turn-1",
            item: {
              type: "mcpToolCall",
              id: "mcp-1",
              server: "studio_node",
              tool: "node_read_image",
              status: "completed",
              result: {
                content: [
                  { type: "text", text: "ok" },
                  { type: "image", mimeType: "image/png", data: "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=" },
                ],
              },
            },
          });

          srv.sendNotification("item/completed", {
            threadId: "thr-turn-1",
            item: {
              type: "webSearch",
              id: "ws-1",
              query: "openai codex app-server",
            },
          });
          srv.sendNotification("item/completed", {
            threadId: "thr-turn-1",
            item: {
              type: "collabAgentToolCall",
              id: "col-1",
              tool: "spawn_agent",
              status: "completed",
              agentsStates: { "sub-123456": { status: "completed", message: "done sub" } },
            },
          });
          srv.sendNotification("item/completed", {
            threadId: "thr-turn-1",
            item: { type: "contextCompaction", id: "cmp-1" },
          });

          srv.sendNotification("item/agentMessage/delta", {
            threadId: "thr-turn-1",
            itemId: "msg-1",
            delta: "Hello ",
          });
          srv.sendNotification("item/agentMessage/delta", {
            threadId: "thr-turn-1",
            itemId: "msg-1",
            delta: "World",
          });
          srv.sendNotification("item/completed", {
            threadId: "thr-turn-1",
            item: { type: "agentMessage", id: "msg-1", text: "Hello World" },
          });

          srv.sendNotification("thread/tokenUsage/updated", {
            threadId: "thr-turn-1",
            tokenUsage: {
              total: { totalTokens: 1200, inputTokens: 1000, outputTokens: 200, cachedInputTokens: 400 },
              last: { totalTokens: 1200, inputTokens: 1000, outputTokens: 200, cachedInputTokens: 400 },
              modelContextWindow: 272000,
            },
          });

          srv.sendNotification("turn/completed", {
            threadId: "thr-turn-1",
            turn: { id: turnId, status: "completed" },
          });
        } else if (idx === 1) {
          // Verify nodeMcp forces deny on local commandExecution approval
          srv.sendRequest(777, "item/commandExecution/requestApproval", {
            command: "whoami",
          });
          // Simulate huge lifetime total (50_000) vs small per-turn last (300)
          srv.sendNotification("thread/tokenUsage/updated", {
            threadId: "thr-turn-1",
            tokenUsage: {
              total: { totalTokens: 50000, inputTokens: 48000, outputTokens: 2000, cachedInputTokens: 20000 },
              last: { totalTokens: 300, inputTokens: 250, outputTokens: 50, cachedInputTokens: 100 },
              modelContextWindow: 272000,
            },
          });
          srv.sendNotification("item/completed", {
            threadId: "thr-turn-1",
            item: { type: "agentMessage", id: "msg-2", text: "Resumed ok" },
          });
          srv.sendNotification("turn/completed", {
            threadId: "thr-turn-1",
            turn: { id: turnId, status: "completed" },
          });
        } else if (idx === 2) {
          // Wait one tick so client finishes awaiting turn/start and records codexTurnId
          setTimeout(() => {
            srv.sendNotification("item/agentMessage/delta", {
              threadId: "thr-turn-1",
              itemId: "msg-3",
              delta: "Partial...",
            });
          }, 5);
        }
      } else if (msg.id === 777 && !msg.method) {
        approvalReplies.push(msg.result);
      } else if (msg.method === "turn/interrupt") {
        srv.sendResponse(msg.id, {});
        srv.sendNotification("turn/completed", {
          threadId: msg.params.threadId,
          turn: { id: msg.params.turnId, status: "interrupted" },
        });
      }
    });

    const adapter = new CodexOpenAiAdapter({
      spawner,
      explicitCodexHome: codexHome,
      onRateLimitsUpdated: (snap) => rateLimitUpdates.push(snap),
      getModelSupportsVision: () => true,
    });

    // Turn #1
    const t1Events = [];
    const t1Res = await adapter.runTurn(
      {
        sessionId: "sess-1",
        turnId: "t1",
        prompt: "Inspect screenshot",
        workspaceRoot: workDir,
        model: "gpt-5.4",
        thinkingLevel: "high",
        permissionMode: "acceptEdits",
        systemPrompt: "Follow instructions",
        attachedContext: [
          {
            kind: "upload",
            id: "att-1",
            name: "shot.png",
            path: imgPath,
            size: 4,
            mimeType: "image/png",
          },
        ],
        nodeMcp: {
          url: "http://127.0.0.1:4310/internal/node-mcp",
          bearerToken: "tok",
          envVarName: "STUDIO_NODE_MCP_TOKEN",
        },
      },
      (ev) => t1Events.push(ev),
      new AbortController().signal,
    );

    assert.equal(t1Res.externalSessionId, "thr-turn-1");
    assert.equal(t1Res.aborted, false);
    assert.equal(rateLimitUpdates.length, 1);

    const turnStart1 = spawns[0].received.find((m) => m.method === "turn/start");
    assert.equal(turnStart1.params.effort, "high");
    assert.equal(turnStart1.params.summary, "detailed");
    assert.equal(turnStart1.params.input[0].type, "localImage");
    assert.equal(turnStart1.params.input[0].path, imgPath);

    const combinedText = t1Events
      .filter((e) => e.type === "text_delta")
      .map((e) => e.delta)
      .join("");
    assert.equal(combinedText, "Hello World");

    assert.deepEqual(
      t1Events.filter(e => e.type === "thinking_status").map(e => [e.blockId, e.phase]),
      [["rsn-1", "started"], ["rsn-1", "completed"]],
    );
    assert.equal(t1Res.diagnostics.reasoning.empty, 0);
    assert.equal(t1Res.diagnostics.reasoning.summaryParts, 1);
    assert.equal(t1Res.diagnostics.reasoning.streamedChars, "Step 1 analyzeStep 2 reply".length);
    const combinedThinking = t1Events
      .filter((e) => e.type === "thinking_delta")
      .map((e) => e.delta)
      .join("");
    assert.equal(combinedThinking, "Step 1 analyze\n\nStep 2 reply");

    const mcpResEv = t1Events.find(
      (e) => e.type === "tool_result" && e.toolName === "studio_node:node_read_image",
    );
    assert.ok(mcpResEv);
    assert.match(mcpResEv.output, /\[image omitted: \d+ bytes\]/);
    assert.doesNotMatch(mcpResEv.output, /QUJDREVGR0h/);

    assert.ok(t1Events.some((e) => e.type === "tool_result" && e.toolName === "WebSearch"));
    assert.ok(
      t1Events.some((e) => e.type === "tool_result" && e.toolName === "Subagent:spawn_agent"),
    );
    assert.ok(
      t1Events.some(
        (e) => e.type === "status" && /compacted conversation context/i.test(e.message),
      ),
    );

    const t1Usage = t1Events.find((e) => e.type === "usage");
    assert.equal(t1Usage.usage.inputTokens, 1000);
    assert.equal(t1Usage.usage.outputTokens, 200);
    assert.equal(t1Usage.usage.cachedTokens, 400);
    assert.equal(t1Usage.usage.contextUsedTokens, 1200);
    assert.equal(t1Usage.usage.contextWindowTokens, 272000);

    // Turn #2 (resume)
    const t2Events = [];
    const t2Res = await adapter.runTurn(
      {
        sessionId: "sess-1",
        turnId: "t2",
        prompt: "Follow up",
        workspaceRoot: workDir,
        model: "gpt-5.4",
        externalSessionId: "thr-turn-1",
        permissionMode: "acceptEdits",
        nodeMcp: {
          url: "http://127.0.0.1:4310/internal/node-mcp",
          bearerToken: "tok",
          envVarName: "STUDIO_NODE_MCP_TOKEN",
        },
      },
      (ev) => t2Events.push(ev),
      new AbortController().signal,
    );
    assert.equal(t2Res.externalSessionId, "thr-turn-1");
    assert.ok(spawns[1].received.some((m) => m.method === "thread/resume" && m.params.excludeTurns === true));
    const turnStart2 = spawns[1].received.find((m) => m.method === "turn/start");
    assert.equal(turnStart2.params.summary, "detailed");
    assert.deepEqual(approvalReplies, [{ decision: "decline" }]);

    const t2Usage = t2Events.find((e) => e.type === "usage");
    // Must reflect last (250/50), NOT lifetime cumulative total (48000/2000)
    assert.equal(t2Usage.usage.inputTokens, 250);
    assert.equal(t2Usage.usage.outputTokens, 50);
    assert.equal(t2Usage.usage.cachedTokens, 100);
    assert.equal(t2Usage.usage.contextUsedTokens, 300);

    // Turn #3 (abort mid-turn sends turn/interrupt)
    const ac = new AbortController();
    const t3Events = [];
    const t3Promise = adapter.runTurn(
      {
        sessionId: "sess-1",
        turnId: "t3",
        prompt: "Long task",
        workspaceRoot: workDir,
        model: "gpt-5.4",
        externalSessionId: "thr-turn-1",
        permissionMode: "acceptEdits",
      },
      (ev) => {
        t3Events.push(ev);
        if (ev.type === "text_delta") {
          ac.abort();
        }
      },
      ac.signal,
    );
    const t3Res = await t3Promise;
    assert.equal(t3Res.aborted, true);
    const interruptReq = spawns[2].received.find((m) => m.method === "turn/interrupt");
    assert.ok(interruptReq);
    assert.equal(interruptReq.params.threadId, "thr-turn-1");
    assert.equal(interruptReq.params.turnId, "codex-turn-3");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CodexOpenAiService: status/pagination, rate-limit normalization, live quota merge, device code login/cancel, and logout", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-openai-svc-"));
  const codexHome = path.join(tmpRoot, "codex-openai-home");
  const cachePath = path.join(tmpRoot, "codex-openai-cache.json");

  let authAccount = null;
  let activeLoginProc = null;

  const { spawner, spawns } = createMockAppServerHarness((msg, srv) => {
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, {});
    } else if (msg.method === "account/read") {
      srv.sendResponse(msg.id, { account: authAccount, requiresOpenaiAuth: true });
    } else if (msg.method === "model/list") {
      if (!msg.params.cursor) {
        srv.sendResponse(msg.id, {
          data: [
            {
              id: "gpt-5.4",
              displayName: "GPT-5.4",
              isDefault: true,
              inputModalities: ["text", "image"],
              supportedReasoningEfforts: [
                { reasoningEffort: "low", description: "Fast" },
                { reasoningEffort: "high", description: "Deep" },
              ],
              defaultReasoningEffort: "high",
            },
            { id: "internal-hidden", hidden: true },
          ],
          nextCursor: "page-2",
        });
      } else {
        srv.sendResponse(msg.id, {
          data: [
            {
              id: "gpt-5.3-codex-spark",
              displayName: "Codex Spark",
              inputModalities: ["text"],
              supportedReasoningEfforts: [],
            },
          ],
          nextCursor: null,
        });
      }
    } else if (msg.method === "account/rateLimits/read") {
      // Deliberately swap slots (Weekly in primary, 5h in secondary) to verify windowDurationMins routing
      srv.sendResponse(msg.id, {
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            limitName: "Codex",
            planType: "plus",
            primary: { usedPercent: 15, windowDurationMins: 10080, resetsAt: 1736208000 },
            secondary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1735689600 },
          },
        },
      });
    } else if (msg.method === "account/login/start") {
      activeLoginProc = srv;
      if (msg.params.type === "chatgptDeviceCode") {
        srv.sendResponse(msg.id, {
          type: "chatgptDeviceCode",
          loginId: "dev-login-1",
          verificationUrl: "https://auth.openai.com/codex/device",
          userCode: "ABCD-1234",
        });
      }
    } else if (msg.method === "account/login/cancel") {
      srv.sendResponse(msg.id, { status: "canceled" });
    } else if (msg.method === "account/login/cancel") {
      srv.sendResponse(msg.id, { status: "canceled" });
    } else if (msg.method === "account/logout") {
      authAccount = null;
      srv.sendResponse(msg.id, {});
    }
  });

  const service = new CodexOpenAiService({
    cacheFilePath: cachePath,
    codexHome,
    spawner,
    binaryPathOverride: "/usr/local/bin/codex",
  });

  try {
    // Unauthenticated
    const unauth = await service.getStatus({ force: true });
    assert.equal(unauth.installed, true);
    assert.equal(unauth.authenticated, false);
    assert.deepEqual(unauth.models, []);

    // Start Device Code login -> pending -> complete notification
    const started = await service.startLogin({ mode: "chatgptDeviceCode" });
    assert.equal(started.login.status, "pending");
    assert.equal(started.login.userCode, "ABCD-1234");
    assert.equal(started.login.verificationUrl, "https://auth.openai.com/codex/device");

    authAccount = { type: "chatgpt", email: "plus@example.com", planType: "plus" };
    activeLoginProc.sendNotification("account/login/completed", {
      loginId: "dev-login-1",
      success: true,
    });
    // Wait for microtask notification + background refresh
    await new Promise((r) => setTimeout(r, 40));

    const authed = await service.getStatus({ force: true });
    assert.equal(authed.authenticated, true);
    assert.equal(authed.account?.email, "plus@example.com");
    assert.equal(authed.account?.planType, "plus");
    assert.equal(authed.login.status, "succeeded");
    assert.equal(authed.defaultModel, "gpt-5.4");
    assert.equal(authed.models.length, 2);
    assert.equal(service.getModelSupportsVision("gpt-5.4"), true);
    assert.equal(service.getModelSupportsVision("gpt-5.3-codex-spark"), false);

    // Rate limit normalization checks
    const windows = authed.quota?.buckets[0]?.windows ?? [];
    assert.equal(windows[0].label, "Weekly");
    assert.equal(windows[0].remainingPercent, 85);
    assert.equal(windows[0].resetsAt, 1736208000 * 1000);
    assert.equal(windows[1].label, "5h");
    assert.equal(windows[1].remainingPercent, 75);
    assert.equal(windows[1].resetsAt, 1735689600 * 1000);

    // Disk cache written
    assert.equal(fs.existsSync(cachePath), true);

    // Live rate limit merge updates matching 5h window while preserving Weekly window
    service.applyLiveRateLimits({
      limitId: "codex",
      planType: "plus",
      primary: { usedPercent: 60, windowDurationMins: 300, resetsAt: 1735699999 },
    });
    const afterMerge = await service.getStatus({ force: false });
    const mergedWindows = afterMerge.quota?.buckets[0]?.windows ?? [];
    assert.equal(mergedWindows.length, 2);
    assert.equal(mergedWindows.find((w) => w.label === "Weekly")?.remainingPercent, 85);
    assert.equal(mergedWindows.find((w) => w.label === "5h")?.remainingPercent, 40);

    // Unauthenticated probe clears disk cache and stale defaultModel
    authAccount = null;
    const afterExpired = await service.getStatus({ force: true });
    assert.equal(afterExpired.authenticated, false);
    assert.equal(service.getCachedDefaultModel(), undefined);
    assert.equal(fs.existsSync(cachePath), false);
    authAccount = { type: "chatgpt", email: "plus@example.com", planType: "plus" };
    await service.getStatus({ force: true });
    assert.equal(service.getCachedDefaultModel(), "gpt-5.4");
    assert.equal(fs.existsSync(cachePath), true);

    // Cancel login flow
    const pending2 = await service.startLogin({ mode: "chatgptDeviceCode" });
    assert.equal(pending2.login.status, "pending");
    const cancelled = await service.cancelLogin();
    assert.equal(cancelled.status, "cancelled");

    // Logout omits `params` and removes disk cache
    const afterLogout = await service.logout();
    assert.equal(afterLogout.authenticated, false);
    assert.equal(fs.existsSync(cachePath), false);
    const logoutMsg = spawns
      .flatMap((s) => s.received)
      .find((m) => m.method === "account/logout");
    assert.ok(logoutMsg);
    assert.equal("params" in logoutMsg, false);
  } finally {
    service.disposeAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("AgentSessionManager: codex-openai works without Alibaba API key, persists thinkingLevel & threadId, enforces 3-way engine lock, and blocks Hub compaction", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-openai-mgr-"));
  const dbPath = path.join(tmpRoot, "studio.db");
  const codexHome = path.join(tmpRoot, "codex-openai-home");
  const workDir = path.join(tmpRoot, "project-dir");
  fs.mkdirSync(workDir, { recursive: true });

  const db = openStudioDatabase(dbPath);
  const repo = new StudioRepository(db);

  const { spawner } = createMockAppServerHarness((msg, srv) => {
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, {});
    } else if (msg.method === "thread/start") {
      srv.sendResponse(msg.id, { thread: { id: "thr-mgr-1" } });
    } else if (msg.method === "thread/resume") {
      srv.sendResponse(msg.id, { thread: { id: msg.params.threadId } });
    } else if (msg.method === "turn/start") {
      srv.sendResponse(msg.id, { turn: { id: "t-mgr-1" } });
      srv.sendNotification("account/rateLimits/updated", {
        rateLimits: {
          limitId: "codex",
          planType: "plus",
          primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1735700000 },
        },
      });
      srv.sendNotification("thread/name/updated", {
        threadId: "thr-mgr-1",
        threadName: "Codex Native Title",
      });
      for (const [id, summary] of [["empty", []], ["full", ["Visible summary"]]]) {
        for (const phase of ["started", "completed"]) {
          srv.sendNotification("item/" + phase, {
            threadId: "thr-mgr-1",
            item: { type: "reasoning", id, summary: phase === "completed" ? summary : [] },
          });
        }
      }
      srv.sendNotification("item/agentMessage/delta", {
        threadId: "thr-mgr-1",
        itemId: "m1",
        delta: "Codex Plus ready.",
      });
      srv.sendNotification("turn/completed", {
        threadId: "thr-mgr-1",
        turn: { id: "t-mgr-1", status: "completed" },
      });
    }
  });

  const service = new CodexOpenAiService({
    cacheFilePath: path.join(tmpRoot, "cache.json"),
    codexHome,
    spawner,
    binaryPathOverride: "/usr/local/bin/codex",
  });

  const registry = new AdapterRegistry({
    maxConcurrentAgents: 4,
    opencode: { serverUrl: "" },
    acp: { command: "" },
    codexOpenAi: {
      spawner,
      explicitCodexHome: codexHome,
      onRateLimitsUpdated: (snap) => service.applyLiveRateLimits(snap),
    },
  });

  const manager = new AgentSessionManager(
    registry,
    repo,
    undefined,
    undefined,
    () => ({
      apiKey: "",
      globalSystemPrompt: "System prompt",
    }),
  );
  manager.setTaskServices({ codexOpenAiService: service });

  try {
    const session = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir,
      isScratch: false,
      title: "Codex Plus Chat",
      nodeId: "node-pc",
      adapterId: "codex-openai",
      model: "gpt-5.4",
      thinkingLevel: "xhigh",
      permissionMode: "acceptEdits",
    });

    const events = [];
    const unsub = manager.subscribe((ev) => {
      if ("sessionId" in ev && ev.sessionId === session.id) events.push(ev);
    });

    await manager.runTurn({
      sessionId: session.id,
      prompt: "Say hi",
      adapterId: "codex-openai",
      model: "gpt-5.4",
      thinkingLevel: "xhigh",
      permissionMode: "acceptEdits",
      apiKey: "",
    });
    unsub();

    const detail = repo.getSessionWithTurns(session.id);
    assert.ok(detail);
    assert.equal(detail.turns.length, 1);
    assert.equal(detail.turns[0].status, "completed");
    assert.equal(detail.turns[0].adapterId, "codex-openai");
    assert.equal(detail.turns[0].thinkingLevel, "xhigh");
    assert.equal(detail.turns[0].text, "Codex Plus ready.");
    assert.equal(detail.turns[0].thinking, "Visible summary");
    const thoughts = detail.turns[0].blocks.filter(b => b.type === "thinking");
    assert.deepEqual(thoughts.map(b => [b.id, b.text]), [["empty", ""], ["full", "Visible summary"]]);
    assert.ok(thoughts.every(b => b.startedAt > 0 && b.finishedAt >= b.startedAt));
    assert.equal(detail.title, "Codex Native Title");
    assert.equal(detail.externalSessionId, "thr-mgr-1");
    assert.equal(
      events.some((e) => e.type === "turn_done" && e.status === "completed"),
      true,
    );

    // Live rate limit update reached CodexOpenAiService quota cache
    const quota = await service.getQuota({ force: false });
    assert.equal(quota.available, true);
    assert.equal(quota.buckets[0]?.windows[0]?.remainingPercent, 70);

    // Compaction guard: blocked with 400 SessionCompactionError on codex-openai
    await assert.rejects(
      () => manager.compactSession({ sessionId: session.id, apiKey: "" }),
      (err) => err instanceof SessionCompactionError && err.status === 400,
    );

    // Cross-provider switch is now allowed and stages a lazy transcript handover
    // (without attempting to resume codex-openai's native thread on codex).
    const switchEvents = [];
    const unsubSwitch = manager.subscribe((ev) => switchEvents.push(ev));
    await manager.runTurn({
      sessionId: session.id,
      prompt: "Switch to Token Plan",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "dummy-key",
    });
    unsubSwitch();

    assert.equal(
      switchEvents.some((e) => e.type === "error" && e.code === "ENGINE_SWITCH_BLOCKED"),
      false,
    );
    assert.equal(repo.getSessionWithTurns(session.id)?.turns.length, 2);
    assert.equal(repo.getSession(session.id)?.adapterId, "codex");
  } finally {
    service.disposeAll();
    await manager.abortAllAndShutdown();
    closeStudioDatabase(db);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CodexOpenAiService: concurrent startLogin does not kill newer login, and stale in-flight probe does not overwrite logout", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-openai-race-"));
  const codexHome = path.join(tmpRoot, "codex-openai-home");
  const cachePath = path.join(tmpRoot, "codex-openai-cache.json");

  let authAccount = { type: "chatgpt", email: "race@example.com", planType: "plus" };
  let holdFirstInit = true;
  let releaseStaleProbe = null;
  let probeCallCount = 0;

  const { spawner } = createMockAppServerHarness((msg, srv) => {
    if (msg.method === "initialize") {
      if (holdFirstInit) {
        holdFirstInit = false;
        // Keep first login init pending so the second concurrent startLogin supersedes it
        return;
      }
      srv.sendResponse(msg.id, {});
    } else if (msg.method === "account/login/start") {
      srv.sendResponse(msg.id, {
        type: "chatgptDeviceCode",
        loginId: "login-winner",
        verificationUrl: "https://auth.openai.com/codex/device",
        userCode: "WIN-9999",
      });
    } else if (msg.method === "account/read") {
      probeCallCount += 1;
      if (probeCallCount === 1) {
        // Delay first authenticated probe so logout() can race ahead of it
        const snapAccount = authAccount;
        releaseStaleProbe = () => {
          srv.sendResponse(msg.id, { account: snapAccount, requiresOpenaiAuth: true });
        };
      } else {
        srv.sendResponse(msg.id, { account: authAccount, requiresOpenaiAuth: true });
      }
    } else if (msg.method === "model/list") {
      srv.sendResponse(msg.id, { data: [{ id: "gpt-5.4", isDefault: true }], nextCursor: null });
    } else if (msg.method === "account/rateLimits/read") {
      srv.sendResponse(msg.id, {
        rateLimitsByLimitId: {
          codex: {
            limitId: "codex",
            planType: "plus",
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1735700000 },
          },
        },
      });
    } else if (msg.method === "account/login/cancel") {
      srv.sendResponse(msg.id, { status: "canceled" });
    } else if (msg.method === "account/logout") {
      authAccount = null;
      srv.sendResponse(msg.id, {});
    }
  });

  const service = new CodexOpenAiService({
    cacheFilePath: cachePath,
    codexHome,
    spawner,
    binaryPathOverride: "/usr/local/bin/codex",
  });

  try {
    // 1. Overlapping startLogin: first fails when superseded, second remains pending & intact
    const firstPromise = service.startLogin({ mode: "chatgptDeviceCode" });
    const firstRejection = assert.rejects(firstPromise);
    await new Promise((r) => setTimeout(r, 15));
    const secondPromise = service.startLogin({ mode: "chatgptDeviceCode" });

    await firstRejection;
    const secondRes = await secondPromise;
    assert.equal(secondRes.login.status, "pending");
    assert.equal(secondRes.login.loginId, "login-winner");
    assert.equal(secondRes.login.userCode, "WIN-9999");

    // Cancel login before testing logout race
    await service.cancelLogin();

    // 2. Stale in-flight probe finishing after logout must NOT re-populate cache/disk
    const staleProbePromise = service.getStatus({ force: true });
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(releaseStaleProbe);

    const logoutStatus = await service.logout();
    assert.equal(logoutStatus.authenticated, false);
    assert.equal(fs.existsSync(cachePath), false);

    releaseStaleProbe();
    await staleProbePromise;

    const cachedAfterRace = await service.getStatus({ force: false });
    assert.equal(cachedAfterRace.authenticated, false);
    assert.equal(fs.existsSync(cachePath), false);
    assert.equal(service.getCachedDefaultModel(), undefined);
  } finally {
    service.disposeAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CodexOpenAiAdapter: apiKey cost note and clean abort during handshake", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-openai-edge-"));
  const codexHome = path.join(tmpRoot, "codex-openai-home");
  const workDir = path.join(tmpRoot, "workspace");
  fs.mkdirSync(workDir, { recursive: true });

  let callNum = 0;
  const { spawner } = createMockAppServerHarness((msg, srv) => {
    if (msg.method === "initialize") {
      callNum += 1;
      if (callNum === 2) {
        // Hang initialize on second run to test abort during handshake
        return;
      }
      srv.sendResponse(msg.id, {});
    } else if (msg.method === "thread/start") {
      srv.sendResponse(msg.id, { thread: { id: "thr-apikey" } });
    } else if (msg.method === "turn/start") {
      srv.sendResponse(msg.id, { turn: { id: "t-apikey" } });
      srv.sendNotification("thread/tokenUsage/updated", {
        threadId: "thr-apikey",
        tokenUsage: {
          total: { totalTokens: 100, inputTokens: 80, outputTokens: 20, cachedInputTokens: 0 },
          last: { totalTokens: 100, inputTokens: 80, outputTokens: 20, cachedInputTokens: 0 },
        },
      });
      srv.sendNotification("turn/completed", {
        threadId: "thr-apikey",
        turn: { id: "t-apikey", status: "completed" },
      });
    }
  });

  const adapter = new CodexOpenAiAdapter({
    spawner,
    explicitCodexHome: codexHome,
    getAccountType: () => "apiKey",
  });

  try {
    // 1. API Key account type uses API billing note
    const events = [];
    await adapter.runTurn(
      {
        sessionId: "s-key",
        turnId: "t-key",
        prompt: "hi",
        workspaceRoot: workDir,
        model: "gpt-5.4",
        permissionMode: "acceptEdits",
        apiKey: "",
      },
      (ev) => events.push(ev),
      new AbortController().signal,
    );
    const usageEv = events.find((e) => e.type === "usage");
    assert.ok(usageEv);
    assert.match(usageEv.usage.totalCostNote, /OpenAI API Key/i);

    // 2. Abort during initialize returns { aborted: true } instead of rejecting
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 15);
    const abortRes = await adapter.runTurn(
      {
        sessionId: "s-abort",
        turnId: "t-abort",
        prompt: "hi",
        workspaceRoot: workDir,
        model: "gpt-5.4",
        permissionMode: "acceptEdits",
        apiKey: "",
      },
      () => {},
      ac.signal,
    );
    assert.equal(abortRes.aborted, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Session routes: codex-openai defaults to gpt-5.4 when cache is empty and /compact returns native compaction error without Alibaba API key", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-openai-routes-"));
  const dbPath = path.join(tmpRoot, "studio.db");
  const db = openStudioDatabase(dbPath);
  const repo = new StudioRepository(db);
  const service = new CodexOpenAiService({ codexHome: path.join(tmpRoot, "home") });
  const registry = new AdapterRegistry({
    maxConcurrentAgents: 2,
    opencode: { serverUrl: "" },
    acp: { command: "" },
  });
  const sessionManager = new AgentSessionManager(registry, repo);

  const app = new Hono();
  registerSessionRoutes(app, {
    config: {
      tokenPlanApiKey: "",
      defaultModel: "glm-5.3",
      nodeOverrides: {},
    },
    repo,
    sfClient: {
      getNode: async (id) => ({ id, name: "Node PC" }),
    },
    codexOpenAiService: service,
    sessionManager,
    logStore: { getSessionContextStats: () => null },
    modelCatalog: { getModels: async () => ({ models: [] }) },
  });

  try {
    const createRes = await app.request("/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "conversation",
        nodeId: "node-pc",
        adapterId: "codex-openai",
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.session.model, "gpt-5.4");

    const compactRes = await app.request(`/api/sessions/${created.session.id}/compact`, {
      method: "POST",
    });
    assert.equal(compactRes.status, 400);
    const compactBody = await compactRes.json();
    assert.match(compactBody.error, /Codex Official/i);
    assert.doesNotMatch(compactBody.error, /Alibaba Token Plan API Key/i);
  } finally {
    service.disposeAll();
    await sessionManager.abortAllAndShutdown();
    closeStudioDatabase(db);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Egress Proxy (VPN Gate): socks5->socks5h upgrade, NO_PROXY loopback preservation, redaction, fail-closed, and live HTTP CONNECT / SOCKS5h probe", async () => {
  // 1. Normalization, redaction & env injection
  const parsed = parseEgressProxyUrl("socks5://alice:supersecret@100.64.0.2:10808");
  assert.equal(parsed.protocol, "socks5h:");
  assert.equal(parsed.url, "socks5h://alice:supersecret@100.64.0.2:10808");
  assert.equal(redactProxyUrl(parsed.url), "socks5h://alice:****@100.64.0.2:10808");

  const env = buildEgressProxyEnv("socks5://100.64.0.2:10808");
  assert.equal(env.HTTPS_PROXY, "socks5h://100.64.0.2:10808");
  assert.equal(env.ALL_PROXY, "socks5h://100.64.0.2:10808");
  assert.equal(env.NO_PROXY, "127.0.0.1,localhost,::1");
  assert.equal(env.no_proxy, "127.0.0.1,localhost,::1");

  // 2. Fail-closed when required but unconfigured
  await assert.rejects(
    () => assertEgressProxyReady({ proxyUrl: "", required: true }),
    /fail-closed/i,
  );

  // 3. Fail-closed when configured proxy port is unreachable (closed ephemeral port)
  const closedPort = await new Promise((resolve, reject) => {
    const tmp = net.createServer();
    tmp.listen(0, "127.0.0.1", () => {
      const addr = tmp.address();
      tmp.close(() => resolve(addr.port));
    });
    tmp.on("error", reject);
  });
  await assert.rejects(
    () =>
      assertEgressProxyReady({
        proxyUrl: `http://127.0.0.1:${closedPort}`,
        required: true,
        timeoutMs: 800,
      }),
    /từ chối fallback ra IP VPS/i,
  );

  // 4. Local mock HTTP CONNECT proxy -> probeEgressProxy parses trace response
  const httpProxy = net.createServer((clientSock) => {
    clientSock.once("data", (buf) => {
      const reqText = buf.toString("latin1");
      assert.match(reqText, /^CONNECT example\.test:80 HTTP\/1\.1/);
      assert.match(reqText, /Proxy-Authorization: Basic /);
      clientSock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      clientSock.once("data", () => {
        clientSock.end(
          "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nip=203.0.113.42\nloc=VN\ncolo=SGN\n",
        );
      });
    });
  });
  const httpProxyPort = await new Promise((resolve) => {
    httpProxy.listen(0, "127.0.0.1", () => resolve(httpProxy.address().port));
  });

  // 5. Local mock SOCKS5h proxy (IPv4 ATYP=0x01) -> probeEgressProxy parses trace response
  const socksProxy = net.createServer((clientSock) => {
    let stage = 0;
    clientSock.on("data", (buf) => {
      if (stage === 0) {
        stage = 1;
        assert.equal(buf[0], 0x05);
        clientSock.write(Buffer.from([0x05, 0x00]));
      } else if (stage === 1) {
        stage = 2;
        assert.equal(buf[0], 0x05);
        assert.equal(buf[1], 0x01);
        assert.equal(buf[3], 0x03); // remote domain resolution
        clientSock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]));
      } else {
        clientSock.end(
          "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nip=198.51.100.77\nloc=VN\ncolo=HAN\n",
        );
      }
    });
  });
  const socksProxyPort = await new Promise((resolve) => {
    socksProxy.listen(0, "127.0.0.1", () => resolve(socksProxy.address().port));
  });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-proxy-"));
  const codexHome = path.join(tmpRoot, "home");
  const workDir = path.join(tmpRoot, "work");
  fs.mkdirSync(workDir, { recursive: true });

  try {
    const httpProbe = await probeEgressProxy(`http://user:pass@127.0.0.1:${httpProxyPort}`, {
      targetHost: "example.test",
      targetPort: 80,
      targetPath: "/cdn-cgi/trace",
      useTls: false,
      timeoutMs: 3000,
    });
    assert.equal(httpProbe.ok, true);
    assert.equal(httpProbe.egressIp, "203.0.113.42");
    assert.equal(httpProbe.country, "VN");
    assert.equal(httpProbe.colo, "SGN");
    assert.equal(httpProbe.maskedUrl, `http://user:****@127.0.0.1:${httpProxyPort}`);

    const socksProbe = await probeEgressProxy(`socks5://127.0.0.1:${socksProxyPort}`, {
      targetHost: "example.test",
      targetPort: 80,
      targetPath: "/cdn-cgi/trace",
      useTls: false,
      timeoutMs: 3000,
    });
    assert.equal(socksProbe.ok, true);
    assert.equal(socksProbe.egressIp, "198.51.100.77");
    assert.equal(socksProbe.colo, "HAN");

    // 6. CodexOpenAiAdapter injects proxy env & refuses to start when proxy is dead
    const { spawner, spawns } = createMockAppServerHarness((msg, srv) => {
      if (msg.method === "initialize") srv.sendResponse(msg.id, {});
      else if (msg.method === "thread/start") srv.sendResponse(msg.id, { thread: { id: "thr-p" } });
      else if (msg.method === "turn/start") {
        srv.sendResponse(msg.id, { turn: { id: "t-p" } });
        srv.sendNotification("turn/completed", {
          threadId: "thr-p",
          turn: { id: "t-p", status: "completed" },
        });
      }
    });

    const adapterOk = new CodexOpenAiAdapter({
      spawner,
      explicitCodexHome: codexHome,
      getEgressProxy: () => ({ url: `socks5://127.0.0.1:${socksProxyPort}`, required: true }),
    });
    await adapterOk.runTurn(
      {
        sessionId: "s-proxy",
        turnId: "t-proxy",
        prompt: "hi",
        workspaceRoot: workDir,
        model: "gpt-5.4",
        permissionMode: "acceptEdits",
        apiKey: "",
      },
      () => {},
      new AbortController().signal,
    );
    assert.equal(spawns[0].opts.env.HTTPS_PROXY, `socks5h://127.0.0.1:${socksProxyPort}`);
    assert.equal(spawns[0].opts.env.NO_PROXY, "127.0.0.1,localhost,::1");

    const adapterBlocked = new CodexOpenAiAdapter({
      spawner,
      explicitCodexHome: codexHome,
      getEgressProxy: () => ({ url: `http://127.0.0.1:${closedPort}`, required: true }),
    });
    await assert.rejects(
      () =>
        adapterBlocked.runTurn(
          {
            sessionId: "s-proxy-fail",
            turnId: "t-proxy-fail",
            prompt: "hi",
            workspaceRoot: workDir,
            model: "gpt-5.4",
            permissionMode: "acceptEdits",
            apiKey: "",
          },
          () => {},
          new AbortController().signal,
        ),
      /từ chối fallback ra IP VPS/i,
    );
  } finally {
    httpProxy.close();
    socksProxy.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CodexOpenAiService multi-account: isolated auth & quotas per profile, shared sessions symlink, default switch, and per-account logout", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-multi-acc-"));
  const baseCodexHome = path.join(tmpRoot, "codex-openai-home");
  const cachePath = path.join(tmpRoot, "codex-openai-cache.json");

  // Seed legacy auth + shared session file in baseCodexHome
  fs.mkdirSync(path.join(baseCodexHome, "sessions", "2026"), { recursive: true });
  fs.writeFileSync(path.join(baseCodexHome, "auth.json"), JSON.stringify({ access_token: "tok-1" }));
  const sharedThreadFile = path.join(baseCodexHome, "sessions", "2026", "thr-shared.jsonl");
  fs.writeFileSync(sharedThreadFile, "{\"type\":\"turn\"}\n");

  const { spawner } = createMockAppServerHarness((msg, srv) => {
    const isSecond = !srv.opts.cwd.endsWith("codex-openai-home");
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, {});
    } else if (msg.method === "account/login/start") {
      fs.writeFileSync(path.join(srv.opts.cwd, "auth.json"), JSON.stringify({ access_token: "tok-2" }));
      srv.sendResponse(msg.id, {});
    } else if (msg.method === "account/read") {
      srv.sendResponse(msg.id, {
        account: {
          type: "chatgpt",
          email: isSecond ? "pro@example.com" : "plus@example.com",
          planType: isSecond ? "pro" : "plus",
        },
        requiresOpenaiAuth: true,
      });
    } else if (msg.method === "model/list") {
      srv.sendResponse(msg.id, {
        data: [
          {
            id: isSecond ? "gpt-6.3-astra" : "gpt-6.2-sol",
            displayName: isSecond ? "GPT-6.3-Astra" : "GPT-6.2-Sol",
            isDefault: true,
          },
        ],
      });
    } else if (msg.method === "account/rateLimits/read") {
      srv.sendResponse(msg.id, {
        rateLimits: {
          planType: isSecond ? "pro" : "plus",
          primary: { usedPercent: isSecond ? 10 : 80, windowDurationMins: 300 },
        },
      });
    } else if (msg.method === "account/logout") {
      srv.sendResponse(msg.id, {});
    }
  });

  const service = new CodexOpenAiService({
    cacheFilePath: cachePath,
    codexHome: baseCodexHome,
    spawner,
  });

  try {
    // 1. Default account auto-migrated from baseCodexHome
    const st1 = await service.getStatus({ force: true });
    assert.equal(st1.authenticated, true);
    assert.equal(st1.accountId, "default");
    assert.equal(st1.account?.email, "plus@example.com");
    assert.equal(st1.accounts?.length, 1);

    // 2. Add a second account without overwriting default
    const addRes = await service.startLogin({
      mode: "apiKey",
      apiKey: "sk-test-second",
      addNew: true,
      label: "Pro Acc",
    });
    const secondId = addRes.login.accountId;
    assert.ok(secondId && secondId !== "default");

    const stAll = await service.getStatus({ force: true });
    assert.equal(stAll.accounts?.length, 2);
    const acc1 = stAll.accounts?.find((a) => a.id === "default");
    const acc2 = stAll.accounts?.find((a) => a.id === secondId);
    assert.equal(acc1?.account?.email, "plus@example.com");
    assert.equal(acc2?.account?.email, "pro@example.com");
    assert.equal(acc1?.quota?.buckets[0]?.windows[0]?.remainingPercent, 20);
    assert.equal(acc2?.quota?.buckets[0]?.windows[0]?.remainingPercent, 90);

    // 3. Second profile shares `sessions/` via symlink so same conversation resumes cleanly
    const { codexHome: secondHome } = service.resolveAccountHome(secondId);
    assert.equal(fs.lstatSync(path.join(secondHome, "sessions")).isSymbolicLink(), true);
    assert.equal(
      fs.readFileSync(path.join(secondHome, "sessions", "2026", "thr-shared.jsonl"), "utf8"),
      "{\"type\":\"turn\"}\n",
    );

    // 4. Switch default and logout second account without harming default or shared sessions
    await service.setDefaultAccount(secondId);
    assert.equal(service.getDefaultAccountId(), secondId);
    const afterLogout = await service.logout(secondId);
    assert.equal(afterLogout.accounts?.length, 1);
    assert.equal(service.getDefaultAccountId(), "default");
    assert.equal(fs.existsSync(sharedThreadFile), true);
  } finally {
    service.disposeAll();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CodexOpenAiService.generateSessionTitle: isolated ephemeral turn, picks lightweight model & effort, honors egress proxy, rejects non-label without retry", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-title-"));
  const codexHome = path.join(tmpRoot, "codex-openai-home");
  const workDir = path.join(tmpRoot, "scratch");
  fs.mkdirSync(workDir, { recursive: true });

  // Local listener to satisfy fail-closed proxy TCP reachability check
  const proxySrv = net.createServer((sock) => sock.destroy());
  await new Promise((resolve) => proxySrv.listen(0, "127.0.0.1", resolve));
  const proxyPort = proxySrv.address().port;

  let nextTitleReply = '"Popup chọn model."';
  let approvalDecision = null;
  let titleTurnCount = 0;

  const { spawner, spawns } = createMockAppServerHarness((msg, srv) => {
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, { userAgent: "codex-cli/0.174.0" });
    } else if (msg.method === "account/read") {
      srv.sendResponse(msg.id, {
        account: { type: "chatgpt", email: "user@example.com", planType: "plus" },
        requiresOpenaiAuth: true,
      });
    } else if (msg.method === "model/list") {
      srv.sendResponse(msg.id, {
        data: [
          {
            id: "gpt-6.3-astra",
            displayName: "GPT-6.3-Astra",
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
          },
          {
            id: "gpt-5.4-mini",
            displayName: "GPT-5.4 Mini",
            supportedReasoningEfforts: [{ reasoningEffort: "minimal" }, { reasoningEffort: "low" }],
          },
        ],
      });
    } else if (msg.method === "account/rateLimits/read") {
      srv.sendResponse(msg.id, { rateLimits: { planType: "plus" } });
    } else if (msg.method === "thread/start") {
      srv.sendResponse(msg.id, { thread: { id: `thr-title-${titleTurnCount + 1}` } });
    } else if (msg.method === "turn/start") {
      titleTurnCount += 1;
      const tid = `turn-title-${titleTurnCount}`;
      srv.sendResponse(msg.id, { turn: { id: tid } });
      // Verify server-initiated local approval requests are strictly declined
      srv.sendRequest(901, "item/commandExecution/requestApproval", { command: "rm -rf /" });
      srv.sendNotification("item/agentMessage/delta", { delta: nextTitleReply });
      srv.sendNotification("item/completed", {
        item: { id: "msg_1", type: "agentMessage", text: nextTitleReply },
      });
      srv.sendNotification("turn/completed", { turn: { id: tid, status: "completed" } });
    } else if (msg.id === 901 && msg.result) {
      approvalDecision = msg.result.decision;
    }
  });

  const service = new CodexOpenAiService({
    codexHome,
    spawner,
    getEgressProxy: () => ({ url: `socks5h://127.0.0.1:${proxyPort}`, required: true }),
  });

  try {
    // Warm model cache so pickTitleModelAndEffort discovers gpt-5.4-mini + minimal effort
    await service.getStatus({ force: true });
    const beforeSpawns = spawns.length;

    const res = await service.generateSessionTitle({
      prompt: "cái popup model selection nó hiện loạn quá, m có cách nào tối ưu ko",
      fallbackModel: "gpt-6.3-astra",
      workDir,
    });

    assert.equal(res.title, "Popup chọn model");
    assert.equal(res.model, "gpt-5.4-mini");
    assert.equal(approvalDecision, "decline");
    assert.equal(spawns.length, beforeSpawns + 1);

    const titleSpawn = spawns[spawns.length - 1];
    assert.ok(titleSpawn.opts.args.includes('web_search="disabled"'));
    assert.ok(titleSpawn.opts.args.includes("features.shell_tool=false"));
    assert.ok(titleSpawn.opts.args.includes("features.view_image=false"));
    assert.ok(titleSpawn.opts.args.includes("mcp_servers={}"));
    assert.equal(titleSpawn.opts.env.HTTPS_PROXY, `socks5h://127.0.0.1:${proxyPort}`);
    assert.equal(titleSpawn.opts.cwd, workDir);

    const threadStart = titleSpawn.received.find((m) => m.method === "thread/start");
    assert.equal(threadStart?.params?.ephemeral, true);
    assert.equal(threadStart?.params?.sandbox, "read-only");
    assert.equal(threadStart?.params?.model, "gpt-5.4-mini");
    const turnStart = titleSpawn.received.find((m) => m.method === "turn/start");
    assert.equal(turnStart?.params?.effort, "minimal");

    nextTitleReply = "Tối ưu popup chọn model";
    await assert.rejects(
      () => service.generateSessionTitle({ prompt: "popup", workDir }),
      /exceeds 4 words/,
    );

    // Non-label verbose reply must be rejected cleanly with ZERO retries
    nextTitleReply =
      "I cannot help with that request because you should probably redesign the entire frontend architecture first and check every single CSS variable.";
    const beforeRejectCount = titleTurnCount;
    await assert.rejects(
      () =>
        service.generateSessionTitle({
          prompt: "cái popup model selection bị lỗi",
          fallbackModel: "gpt-6.3-astra",
          workDir,
        }),
      /not a label/i,
    );
    assert.equal(titleTurnCount, beforeRejectCount + 1);
  } finally {
    service.disposeAll();
    proxySrv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("AgentSessionManager: generates Codex-native brief title during Turn #1 and preserves native and locked titles", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-mgr-title-"));
  const dbPath = path.join(tmpRoot, "studio.db");
  const codexHome = path.join(tmpRoot, "codex-openai-home");
  const workDir = path.join(tmpRoot, "conv-1");
  fs.mkdirSync(workDir, { recursive: true });

  const db = openStudioDatabase(dbPath);
  const repo = new StudioRepository(db);

  const eventOrder = [];
  let emitNativeTitleOnTurn1 = false;
  let titleSpawnCount = 0;

  const { spawner } = createMockAppServerHarness((msg, srv) => {
    const isTitleSpawn = srv.opts.args.includes('web_search="disabled"');
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, { userAgent: "codex-cli/0.174.0" });
    } else if (msg.method === "thread/start") {
      if (isTitleSpawn) {
        titleSpawnCount += 1;
        eventOrder.push("title_thread_start");
        srv.sendResponse(msg.id, { thread: { id: `thr-title-${titleSpawnCount}` } });
      } else {
        eventOrder.push("main_thread_start");
        srv.sendResponse(msg.id, { thread: { id: `thr-main-${Date.now()}` } });
      }
    } else if (msg.method === "turn/start") {
      const tid = isTitleSpawn ? "turn-title" : "turn-main";
      srv.sendResponse(msg.id, { turn: { id: tid } });
      if (isTitleSpawn) {
        srv.sendNotification("item/agentMessage/delta", { delta: "Popup chọn model" });
        srv.sendNotification("turn/completed", { turn: { id: tid, status: "completed" } });
        eventOrder.push("title_turn_completed");
      } else {
        if (emitNativeTitleOnTurn1) {
          srv.sendNotification("thread/name/updated", { threadName: "Native Codex Title" });
        }
        srv.sendNotification("item/agentMessage/delta", { delta: "Đã xem xong." });
        srv.sendNotification("turn/completed", { turn: { id: tid, status: "completed" } });
        eventOrder.push("main_turn_completed");
      }
    }
  });

  const codexService = new CodexOpenAiService({ codexHome, spawner });
  const registry = new AdapterRegistry({
    maxConcurrentAgents: 4,
    opencode: { getServerUrl: () => "http://127.0.0.1:4096" },
    acp: { getCommand: () => ({ command: "echo", args: [] }) },
    codexOpenAi: { spawner, explicitCodexHome: codexHome },
  });
  const manager = new AgentSessionManager(registry, repo);
  manager.setTaskServices({
    taskManager: undefined,
    scheduleManager: undefined,
    wakeupDispatcher: undefined,
    mcpServer: undefined,
    codexOpenAiService: codexService,
  });

  const titleUpdates = [];
  const unsub = manager.subscribe((ev) => {
    if (ev.type === "session_updated" && ev.title) {
      titleUpdates.push({ sessionId: ev.sessionId, title: ev.title });
    }
  });

  try {
    // 1. Generate a title concurrently with the first turn.
    const sess1 = repo.createSession({
      kind: "conversation",
      workDir,
      isScratch: true,
      nodeId: "node-pc",
      title: "New Chat",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
    });

    await manager.runTurn({
      sessionId: sess1.id,
      prompt: "cái popup model selection nó hiện loạn quá, m có cách nào tối ưu ko",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
      apiKey: "",
    });

    // Wait briefly for the independent title request.
    for (let i = 0; i < 40; i += 1) {
      if (repo.getSession(sess1.id)?.title === "Popup chọn model") break;
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(repo.getSession(sess1.id)?.title, "Popup chọn model");
    assert.equal(titleSpawnCount, 1);
    assert.ok(
      eventOrder.includes("main_turn_completed") && eventOrder.indexOf("title_thread_start") < eventOrder.indexOf("main_turn_completed"),
      `Expected title generation to start before Turn #1 completed, got: ${eventOrder.join(" -> ")}`,
    );
    assert.ok(
      titleUpdates.some((u) => u.sessionId === sess1.id && u.title === "Popup chọn model"),
    );

    // 2. A native title arriving during the request must win.
    emitNativeTitleOnTurn1 = true;
    const sess2 = repo.createSession({
      kind: "conversation",
      workDir,
      isScratch: true,
      nodeId: "node-pc",
      title: "New Chat",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
    });

    await manager.runTurn({
      sessionId: sess2.id,
      prompt: "test native title bypass",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
      apiKey: "",
    });
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(repo.getSession(sess2.id)?.title, "Native Codex Title");
    assert.equal(titleSpawnCount, 2);

    // 3. A manually renamed session must not trigger title generation
    emitNativeTitleOnTurn1 = false;
    const sess3 = repo.createSession({
      kind: "conversation",
      workDir,
      isScratch: true,
      nodeId: "node-pc",
      title: "Custom Locked Name",
      titleLocked: true,
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
    });

    await manager.runTurn({
      sessionId: sess3.id,
      prompt: "should never overwrite custom locked title",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
      apiKey: "",
    });
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(repo.getSession(sess3.id)?.title, "Custom Locked Name");
    assert.equal(titleSpawnCount, 2);
  } finally {
    unsub();
    codexService.disposeAll();
    closeStudioDatabase(db);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("resolveCodexOpenAiReasoningSummary & turn/start respect thinkingLevel none", async () => {
  assert.equal(resolveCodexOpenAiReasoningSummary(undefined), "detailed");
  assert.equal(resolveCodexOpenAiReasoningSummary(""), "detailed");
  assert.equal(resolveCodexOpenAiReasoningSummary("high"), "detailed");
  assert.equal(resolveCodexOpenAiReasoningSummary("none"), "none");
  assert.equal(resolveCodexOpenAiReasoningSummary(" NONE "), "none");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-openai-summary-"));
  const codexHome = path.join(tmpRoot, "codex-openai-home");
  const workDir = path.join(tmpRoot, "work");
  fs.mkdirSync(workDir, { recursive: true });

  try {
    const { spawner, spawns } = createMockAppServerHarness((msg, srv) => {
      if (msg.method === "initialize") {
        srv.sendResponse(msg.id, {});
      } else if (msg.method === "thread/start") {
        srv.sendResponse(msg.id, { thread: { id: "thr-none" } });
      } else if (msg.method === "turn/start") {
        srv.sendResponse(msg.id, { turn: { id: "t-none" } });
        srv.sendNotification("turn/completed", {
          threadId: "thr-none",
          turn: { id: "t-none", status: "completed" },
        });
      }
    });

    const adapter = new CodexOpenAiAdapter({
      spawner,
      explicitCodexHome: codexHome,
    });
    const res = await adapter.runTurn(
      {
        sessionId: "sess-none",
        turnId: "t-none",
        prompt: "hi",
        workspaceRoot: workDir,
        model: "gpt-6.3-astra",
        thinkingLevel: "none",
        permissionMode: "acceptEdits",
      },
      () => {},
      new AbortController().signal,
    );
    assert.equal(res.aborted, false);

    const turnStart = spawns[0].received.find((m) => m.method === "turn/start");
    assert.equal(turnStart.params.effort, "none");
    assert.equal(turnStart.params.summary, "none");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("CodexOpenAiAdapter handles imageGeneration (savedPath, base64 result, failure, untrusted path)", async () => {
  const SAMPLE_PNG_B64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  const pngBuf = Buffer.from(SAMPLE_PNG_B64, "base64");

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-openai-imagegen-"));
  const codexHome = path.join(tmpRoot, "codex-openai-home");
  const workDir = path.join(tmpRoot, "work");
  const attachmentsDir = path.join(tmpRoot, "attachments");
  const genDir = path.join(codexHome, "generated_images", "thr-img");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });
  fs.mkdirSync(genDir, { recursive: true });

  const savedPngPath = path.join(genDir, "exec-img-1.png");
  fs.writeFileSync(savedPngPath, pngBuf);

  let scenario = 0;
  try {
    const { spawner } = createMockAppServerHarness((msg, srv) => {
      if (msg.method === "initialize") {
        srv.sendResponse(msg.id, {});
      } else if (msg.method === "thread/start") {
        srv.sendResponse(msg.id, { thread: { id: "thr-img" } });
      } else if (msg.method === "turn/start") {
        scenario += 1;
        const tid = `turn-img-${scenario}`;
        srv.sendResponse(msg.id, { turn: { id: tid } });

        if (scenario === 1) {
          srv.sendNotification("item/started", {
            threadId: "thr-img",
            turnId: tid,
            item: { type: "imageGeneration", id: "exec-img-1", status: "inProgress" },
          });
          srv.sendNotification("item/completed", {
            threadId: "thr-img",
            turnId: tid,
            item: {
              type: "imageGeneration",
              id: "exec-img-1",
              status: "completed",
              revisedPrompt: "Warm Japandi kitchen corner",
              savedPath: savedPngPath,
              result: SAMPLE_PNG_B64,
            },
          });
        } else if (scenario === 2) {
          srv.sendNotification("item/completed", {
            threadId: "thr-img",
            turnId: tid,
            item: {
              type: "imageGeneration",
              id: "exec-img-2",
              status: "completed",
              result: `data:image/png;base64,${SAMPLE_PNG_B64}`,
            },
          });
        } else if (scenario === 3) {
          srv.sendNotification("item/started", {
            threadId: "thr-img",
            turnId: tid,
            item: { type: "imageGeneration", id: "exec-img-3", status: "inProgress" },
          });
          srv.sendNotification("item/completed", {
            threadId: "thr-img",
            turnId: tid,
            item: {
              type: "imageGeneration",
              id: "exec-img-3",
              status: "failed",
              failure: { type: "usageLimitExceeded", limitId: "imagegen" },
            },
          });
        } else if (scenario === 4) {
          srv.sendNotification("item/completed", {
            threadId: "thr-img",
            turnId: tid,
            item: {
              type: "imageGeneration",
              id: "exec-img-4",
              status: "completed",
              savedPath: "/etc/hosts",
            },
          });
        }

        srv.sendNotification("turn/completed", {
          threadId: "thr-img",
          turn: { id: tid, status: "completed" },
        });
      }
    });

    const adapter = new CodexOpenAiAdapter({
      spawner,
      explicitCodexHome: codexHome,
      getSessionAttachmentsDir: () => attachmentsDir,
    });

    // 1. savedPath inside codexHome -> copied to attachmentsDir, markdown image emitted, no base64 leak
    const ev1 = [];
    const res1 = await adapter.runTurn(
      {
        sessionId: "sess-img-1",
        turnId: "t-img-1",
        prompt: "decor",
        workspaceRoot: workDir,
        model: "gpt-6.3-astra",
        permissionMode: "acceptEdits",
      },
      (ev) => ev1.push(ev),
      new AbortController().signal,
    );
    assert.equal(res1.diagnostics?.unknownEvents?.includes("item/completed:imageGeneration") ?? false, false);
    const tc1 = ev1.find((e) => e.type === "tool_call" && e.toolName === "ImageGeneration");
    assert.ok(tc1);
    const tr1 = ev1.find((e) => e.type === "tool_result" && e.toolName === "ImageGeneration");
    assert.ok(tr1);
    assert.equal(tr1.isError, false);
    assert.equal(tr1.output.includes(SAMPLE_PNG_B64), false);
    const tr1Parsed = JSON.parse(tr1.output);
    assert.match(tr1Parsed.url, /^\/api\/sessions\/sess-img-1\/attachments\/[0-9a-f]{8}-exec-img-1\.png$/);
    assert.equal(tr1Parsed.revisedPrompt, "Warm Japandi kitchen corner");
    const td1 = ev1.find((e) => e.type === "text_delta");
    assert.ok(td1);
    assert.equal(td1.delta, `![Generated image](${tr1Parsed.url})`);
    const storedName1 = decodeURIComponent(tr1Parsed.url.split("/").pop());
    assert.deepEqual(fs.readFileSync(path.join(attachmentsDir, storedName1)), pngBuf);

    // 2. Inline base64 result only (no savedPath) -> decoded and persisted
    const ev2 = [];
    await adapter.runTurn(
      {
        sessionId: "sess-img-2",
        turnId: "t-img-2",
        prompt: "decor 2",
        workspaceRoot: workDir,
        model: "gpt-6.3-astra",
        permissionMode: "acceptEdits",
      },
      (ev) => ev2.push(ev),
      new AbortController().signal,
    );
    const tr2 = ev2.find((e) => e.type === "tool_result" && e.toolName === "ImageGeneration");
    assert.ok(tr2);
    assert.equal(tr2.isError, false);
    const tr2Parsed = JSON.parse(tr2.output);
    assert.match(tr2Parsed.url, /^\/api\/sessions\/sess-img-2\/attachments\/[0-9a-f]{8}-exec-img-2\.png$/);
    const td2 = ev2.find((e) => e.type === "text_delta");
    assert.equal(td2?.delta, `![Generated image](${tr2Parsed.url})`);
    const storedName2 = decodeURIComponent(tr2Parsed.url.split("/").pop());
    assert.deepEqual(fs.readFileSync(path.join(attachmentsDir, storedName2)), pngBuf);

    // 3. Failure -> isError true and no inline text_delta image
    const ev3 = [];
    await adapter.runTurn(
      {
        sessionId: "sess-img-3",
        turnId: "t-img-3",
        prompt: "decor 3",
        workspaceRoot: workDir,
        model: "gpt-6.3-astra",
        permissionMode: "acceptEdits",
      },
      (ev) => ev3.push(ev),
      new AbortController().signal,
    );
    const tr3 = ev3.find((e) => e.type === "tool_result" && e.toolName === "ImageGeneration");
    assert.ok(tr3);
    assert.equal(tr3.isError, true);
    assert.match(tr3.output, /usageLimitExceeded/);
    assert.equal(ev3.filter((e) => e.type === "text_delta").length, 0);

    // 4. Untrusted savedPath outside allowed roots -> never copied, no inline text_delta
    const filesBefore4 = fs.readdirSync(attachmentsDir);
    const ev4 = [];
    await adapter.runTurn(
      {
        sessionId: "sess-img-4",
        turnId: "t-img-4",
        prompt: "decor 4",
        workspaceRoot: workDir,
        model: "gpt-6.3-astra",
        permissionMode: "acceptEdits",
      },
      (ev) => ev4.push(ev),
      new AbortController().signal,
    );
    assert.deepEqual(fs.readdirSync(attachmentsDir), filesBefore4);
    const tr4 = ev4.find((e) => e.type === "tool_result" && e.toolName === "ImageGeneration");
    assert.ok(tr4);
    assert.equal(tr4.isError, false);
    assert.match(tr4.output, /could not be persisted/);
    assert.equal(ev4.filter((e) => e.type === "text_delta").length, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
