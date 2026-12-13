import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AdapterRegistry,
  buildCodexOpenAiEnv,
  buildCodexOpenAiTurnArgs,
  CodexAppServerClient,
  CodexOpenAiAdapter,
  ensureCodexOpenAiHomeConfig,
} from "@studio/adapters";
import { AgentSessionManager, SessionCompactionError } from "../../dist/agent/sessions.js";
import { CodexOpenAiService } from "../../dist/codex-openai/service.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";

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
    assert.equal(turnStart1.params.input[0].type, "localImage");
    assert.equal(turnStart1.params.input[0].path, imgPath);

    const combinedText = t1Events
      .filter((e) => e.type === "text_delta")
      .map((e) => e.delta)
      .join("");
    assert.equal(combinedText, "Hello World");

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

    // Live rate limit merge updates cached quota
    service.applyLiveRateLimits({
      limitId: "codex",
      planType: "plus",
      primary: { usedPercent: 60, windowDurationMins: 300, resetsAt: 1735699999 },
    });
    const afterMerge = await service.getStatus({ force: false });
    assert.equal(afterMerge.quota?.buckets[0]?.windows[0]?.label, "5h");
    assert.equal(afterMerge.quota?.buckets[0]?.windows[0]?.remainingPercent, 40);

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
    assert.equal(detail.externalSessionId, "thr-mgr-1");
    assert.equal(
      events.some((e) => e.type === "turn_done" && e.status === "completed"),
      true,
    );

    // Live rate limit update reached CodexOpenAiService quota cache
    const quota = await service.getQuota({ force: false });
    assert.equal(quota.available, true);
    assert.equal(quota.buckets[0]?.windows[0]?.remainingPercent, 70);

    // Engine lock: cannot switch codex-openai -> codex or agy-acp after Turn #1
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
    await manager.runTurn({
      sessionId: session.id,
      prompt: "Switch to Agy",
      adapterId: "agy-acp",
      model: "gemini-3.1-pro",
      permissionMode: "default",
      apiKey: "",
    });
    unsubSwitch();

    assert.equal(
      switchEvents.filter((e) => e.type === "error" && /engine|codex-openai/i.test(e.message))
        .length,
      2,
    );
    assert.equal(repo.getSessionWithTurns(session.id)?.turns.length, 1);

    // Compaction guard: blocked with 400 SessionCompactionError even without Alibaba API key
    await assert.rejects(
      () => manager.compactSession({ sessionId: session.id, apiKey: "" }),
      (err) => err instanceof SessionCompactionError && err.status === 400,
    );
  } finally {
    service.disposeAll();
    await manager.abortAllAndShutdown();
    closeStudioDatabase(db);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
