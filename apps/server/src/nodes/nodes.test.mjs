import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { WebSocketServer } from "ws";
import { ConcurrencySemaphore } from "@studio/adapters";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { AgentSessionManager } from "../../dist/agent/sessions.js";
import { redactString } from "../../dist/logging/redact.js";
import {
  NodeAbortedError,
  NodeHub,
  TunnelRateLimiter,
  nodePathError,
  resolveNodeScopedPath,
} from "../../dist/nodes/hub.js";
import { NodeMcpServer } from "../../dist/nodes/mcp-server.js";
import { NodeStore, hashNodeToken } from "../../dist/nodes/store.js";
import { TaskMcpServer } from "../../dist/tasks/mcp-server.js";
import { ScheduleManager } from "../../dist/tasks/schedule-manager.js";
import { BackgroundTaskManager } from "../../dist/tasks/task-manager.js";
import { WakeupDispatcher } from "../../dist/tasks/wakeup-dispatcher.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../../..");

function waitUntil(fn, timeoutMs = 6000, intervalMs = 25) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      try {
        const res = fn();
        if (res) {
          resolve(res);
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

test("DB migration v12 -> v13 hashes legacy node tokens and clears plaintext connect tokens", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-nodes-mig-"));
  try {
    const dbPath = path.join(tmp, "mig.db");
    const db12 = new DatabaseSync(dbPath);
    db12.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL,
        node_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        default_model TEXT,
        system_prompt TEXT,
        append_to_global INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        project_id TEXT,
        work_dir TEXT NOT NULL,
        is_scratch INTEGER NOT NULL DEFAULT 0,
        node_id TEXT,
        title TEXT NOT NULL,
        adapter_id TEXT NOT NULL,
        model TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        external_session_id TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        last_message_at INTEGER NOT NULL
      );
      CREATE TABLE turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        prompt TEXT NOT NULL,
        attached_context_json TEXT,
        adapter_id TEXT NOT NULL,
        model TEXT NOT NULL,
        permission_mode TEXT NOT NULL,
        thinking TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL DEFAULT '',
        tools_json TEXT NOT NULL DEFAULT '[]',
        blocks_json TEXT NOT NULL DEFAULT '[]',
        permissions_json TEXT NOT NULL DEFAULT '[]',
        usage_json TEXT,
        error TEXT,
        status TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        duration_ms INTEGER
      );
      CREATE TABLE remote_nodes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        connect_token TEXT,
        connect_token_expires_at INTEGER,
        hostname TEXT,
        platform TEXT,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER
      );
      INSERT INTO remote_nodes (id, name, token, connect_token, connect_token_expires_at, created_at)
      VALUES ('n1', 'Legacy', 'knode_legacysecret1234567890', 'knode_legacyct1234567890', 9999999999999, 1000);
      INSERT INTO projects (id, name, path, node_id, created_at, updated_at)
      VALUES
        ('p-local', 'LocalProj', '/tmp/local-proj', NULL, 1000, 1000),
        ('p-remote', 'RemoteProj', 'apps/remote', 'n1', 1000, 1000);
      INSERT INTO sessions (id, kind, project_id, work_dir, is_scratch, node_id, title, adapter_id, model, permission_mode, created_at, updated_at, last_message_at)
      VALUES
        ('s-stuck', 'project', 'p-local', '/tmp/stale-scratch', 1, NULL, 'Stuck', 'codex', 'm', 'acceptEdits', 1000, 1000, 1000),
        ('s-remote', 'project', 'p-remote', '/tmp/remote-scratch', 1, 'n1', 'Remote', 'codex', 'm', 'acceptEdits', 1000, 1000, 1000);
      PRAGMA user_version = 12;
    `);
    db12.close();

    const db13 = openStudioDatabase(dbPath);
    try {
      const ver = db13.prepare("PRAGMA user_version").get();
      assert.equal(ver.user_version, 13);
      const row = db13.prepare("SELECT token, connect_token FROM remote_nodes WHERE id = 'n1'").get();
      assert.equal(row.token, hashNodeToken("knode_legacysecret1234567890"));
      assert.equal(row.connect_token, null);
      const store = new NodeStore(db13);
      assert.equal(store.getByToken("knode_legacysecret1234567890")?.id, "n1");
      const stuck = db13.prepare("SELECT work_dir, is_scratch FROM sessions WHERE id = 's-stuck'").get();
      assert.equal(stuck.work_dir, "/tmp/local-proj");
      assert.equal(stuck.is_scratch, 0);
      const rem = db13.prepare("SELECT work_dir, is_scratch FROM sessions WHERE id = 's-remote'").get();
      assert.equal(rem.work_dir, "/tmp/remote-scratch");
      assert.equal(rem.is_scratch, 1);
    } finally {
      closeStudioDatabase(db13);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("NodeStore hashes connect tokens, rotates credentials on bootstrap, and revokes without deleting node", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-nodes-store-"));
  const db = openStudioDatabase(path.join(tmp, "studio.db"));
  try {
    const store = new NodeStore(db);
    const created = store.create("MacBook");
    const issued1 = store.issueConnectToken(created.id);
    assert.ok(issued1 && issued1.token.startsWith("knc_"));

    const rawRow = db.prepare("SELECT connect_token FROM remote_nodes WHERE id = ?").get(created.id);
    assert.notEqual(rawRow.connect_token, issued1.token);
    assert.equal(rawRow.connect_token, hashNodeToken(issued1.token));

    const c1 = store.consumeConnectToken(issued1.token);
    assert.ok(c1 && c1.token.startsWith("knode_"));
    assert.equal(store.consumeConnectToken(issued1.token), null);
    assert.equal(store.getByToken(c1.token)?.id, created.id);

    const issued2 = store.issueConnectToken(created.id);
    const c2 = store.consumeConnectToken(issued2.token);
    assert.ok(c2 && c2.token !== c1.token);
    assert.equal(store.getByToken(c1.token), null);
    assert.equal(store.getByToken(c2.token)?.id, created.id);

    assert.equal(store.revokeToken(created.id), true);
    assert.equal(store.getByToken(c2.token), null);
    assert.equal(store.getById(created.id)?.id, created.id);
  } finally {
    closeStudioDatabase(db);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("nodePathError and resolveNodeScopedPath enforce path jail and project scoping", () => {
  assert.ok(nodePathError(".", false));
  assert.ok(nodePathError("./", false));
  assert.ok(nodePathError("./.", false));
  assert.ok(nodePathError("..", true));
  assert.ok(nodePathError("a/../b", false));
  assert.ok(nodePathError("a\0b", false));
  assert.ok(nodePathError("/etc/passwd", false));
  assert.ok(nodePathError("C:\\Windows", false));
  assert.equal(nodePathError(".", true), null);

  assert.deepEqual(resolveNodeScopedPath("apps/web", "src/App.tsx", false), {
    ok: true,
    nodePath: "apps/web/src/App.tsx",
    displayPath: "src/App.tsx",
  });
  assert.deepEqual(resolveNodeScopedPath("apps/web", "", true), {
    ok: true,
    nodePath: "apps/web",
    displayPath: "",
  });
  assert.equal(resolveNodeScopedPath("apps/web", ".", false).ok, false);
});

test("NodeHub handles AbortSignal, 409 superseded, inflight online window, cancel dispatch, and dropAll", async () => {
  const hub = new NodeHub();

  // AbortSignal on poll
  const ac = new AbortController();
  const pAbort = hub.poll("n1", ac.signal);
  ac.abort();
  assert.deepEqual(await pAbort, { cmd: null });

  // Overlapping poll supersedes prior waiter
  const pFirst = hub.poll("n1");
  const pSecond = hub.poll("n1");
  assert.deepEqual(await pFirst, { cmd: null, superseded: true });
  hub.dropAll();
  assert.deepEqual(await pSecond, { cmd: null });

  // Inflight command stays online past 40s and abort dispatches cancel
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  try {
    const waitPoll = hub.poll("n2");
    const cmdAc = new AbortController();
    const cmdP = hub.enqueue(
      "n2",
      null,
      { op: "exec", path: "", cwd: "", body: Buffer.from("sleep 30") },
      120_000,
      cmdAc.signal,
    );
    const polled = await waitPoll;
    assert.ok(polled.cmd);
    fakeNow += 55_000;
    assert.equal(hub.isOnline("n2", null), true);

    cmdAc.abort();
    await assert.rejects(cmdP, (err) => err instanceof NodeAbortedError);

    const cancelPoll = await hub.poll("n2");
    assert.equal(cancelPoll.cmd?.op, "cancel");
    assert.equal(cancelPoll.cmd?.path, polled.cmd.id);
    assert.equal(hub.isOnline("n2", null), true);
  } finally {
    Date.now = realNow;
    hub.dropAll();
  }
});

test("NodeMcpServer enforces projectPath scoping and aborts in-flight exec immediately on turn abort", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-nodes-mcp-"));
  const db = openStudioDatabase(path.join(tmp, "studio.db"));
  const hub = new NodeHub();
  const store = new NodeStore(db);
  const mcp = new NodeMcpServer({ portProvider: () => 4310, store, hub });

  try {
    const node = store.create("Laptop");
    const turnAc = new AbortController();
    const cfg = mcp.registerTurnToken({
      sessionId: "s1",
      turnId: "t1",
      nodeId: node.id,
      nodeName: node.name,
      projectPath: "apps/web",
      permissionMode: "acceptEdits",
      abortSignal: turnAc.signal,
    });
    assert.equal(cfg.projectPath, "apps/web");

    const mkCtx = (method, params) => ({
      req: {
        header: (k) => {
          const l = k.toLowerCase();
          if (l === "host") return "127.0.0.1:4310";
          if (l === "authorization") return `Bearer ${cfg.bearerToken}`;
          return undefined;
        },
        method: "POST",
        raw: { signal: new AbortController().signal },
        json: async () => ({ jsonrpc: "2.0", id: 1, method, params }),
      },
      json: (obj, status = 200) => new Response(JSON.stringify(obj), { status }),
      text: (txt, status = 200) => new Response(txt, { status }),
    });

    // 1. Scoped list
    const poll1 = hub.poll(node.id);
    const listReq = mcp.handleRequest(mkCtx("tools/call", { name: "node_list", arguments: { path: "" } }));
    const polled1 = await poll1;
    assert.equal(polled1.cmd?.op, "list");
    assert.equal(polled1.cmd?.path, "apps/web");
    hub.complete(node.id, polled1.cmd.id, {
      ok: true,
      exitCode: null,
      mtimeMs: null,
      body: Buffer.from("f\t12\t1700\tApp.tsx\n"),
    });
    const listJson = await (await listReq).json();
    const listPayload = JSON.parse(listJson.result.content[0].text);
    assert.equal(listPayload.path, "");
    assert.equal(listPayload.entries[0].path, "App.tsx");

    // 2. Scoped exec + abortTurn cancellation
    const poll2 = hub.poll(node.id);
    const execReq = mcp.handleRequest(mkCtx("tools/call", { name: "node_exec", arguments: { command: "sleep 30", cwd: "src" } }));
    const polled2 = await poll2;
    assert.equal(polled2.cmd?.op, "exec");
    assert.equal(polled2.cmd?.cwd, "apps/web/src");

    turnAc.abort();
    const execJson = await (await execReq).json();
    assert.equal(execJson.result.isError, true);
    assert.match(execJson.result.content[0].text, /Turn aborted/);

    const cancelPoll = await hub.poll(node.id);
    assert.equal(cancelPoll.cmd?.op, "cancel");
    assert.equal(cancelPoll.cmd?.path, polled2.cmd.id);

    // Aborted token is revoked immediately without 5s grace
    mcp.revokeTurnToken(cfg.bearerToken);
    const unauthRes = await mcp.handleRequest(mkCtx("tools/list", {}));
    assert.equal(unauthRes.status, 401);
  } finally {
    mcp.disposeAll();
    hub.dropAll();
    closeStudioDatabase(db);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AgentSessionManager disables studio_tasks on remote node sessions and rejects non-codex adapters", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-nodes-sess-"));
  const db = openStudioDatabase(path.join(tmp, "studio.db"));
  const repo = new StudioRepository(db);
  const store = new NodeStore(db);
  const hub = new NodeHub();
  const sm = new ScheduleManager({ repo });
  const tm = new BackgroundTaskManager({ repo, tasksRoot: path.join(tmp, "tasks") });
  const taskMcpServer = new TaskMcpServer({ portProvider: () => 4310, taskManager: tm, scheduleManager: sm });
  const nodeMcpServer = new NodeMcpServer({ portProvider: () => 4310, store, hub });

  const capturedInputs = [];
  const emittedEvents = [];
  const semaphore = new ConcurrencySemaphore(2);
  const fakeRegistry = {
    semaphore,
    get: () => ({
      id: "codex",
      label: "Fake Codex",
      description: "Fake",
      protocol: "fake",
      supportsResume: true,
      checkAvailability: async () => ({ available: true }),
      runTurn: async (input) => {
        capturedInputs.push(input);
        return { externalSessionId: "ext-node-1", aborted: false };
      },
    }),
  };

  const sessionManager = new AgentSessionManager(
    fakeRegistry,
    repo,
    undefined,
    undefined,
    () => ({ apiKey: "sk-sp-fake", globalSystemPrompt: "Base" }),
  );
  const wd = new WakeupDispatcher({
    repo,
    scheduleManager: sm,
    coalesceMs: 100,
    host: {
      isSessionBusy: (sid) => sessionManager.isSessionActive(sid),
      isQueuePaused: (sid) => sessionManager.isQueuePaused(sid),
      clearQueuePaused: (sid) => sessionManager.clearQueuePaused(sid),
      hasQueuedMessages: (sid) => sessionManager.hasQueuedMessages(sid),
      getRuntimeDefaultsSafe: () => sessionManager.getRuntimeDefaultsSafe(),
      runWakeupTurn: (p) => sessionManager.runTurn(p),
      broadcast: (ev) => sessionManager.broadcastEvent(ev),
    },
  });
  sessionManager.setTaskServices({
    taskManager: tm,
    scheduleManager: sm,
    wakeupDispatcher: wd,
    mcpServer: taskMcpServer,
    nodeMcpServer,
    nodeHub: hub,
    nodeStore: store,
  });
  const unsub = sessionManager.subscribe((ev) => emittedEvents.push(ev));

  try {
    const node = store.create("HomeMac");
    const project = repo.createProject({ path: "apps/demo", name: "Demo", nodeId: node.id });
    const session = repo.createSession({
      kind: "project",
      projectId: project.id,
      workDir: path.join(tmp, "scratch"),
      isScratch: true,
      nodeId: node.id,
      title: "Node Chat",
      adapterId: "codex",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
    });

    // Non-codex adapter is rejected immediately
    await sessionManager.runTurn({
      sessionId: session.id,
      prompt: "hello",
      adapterId: "claude-code",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
      apiKey: "sk-sp-fake",
    });
    assert.ok(emittedEvents.some((e) => e.type === "error" && e.code === "NODE_ADAPTER_UNSUPPORTED"));
    assert.equal(capturedInputs.length, 0);

    // Codex adapter receives nodeMcp (scoped to apps/demo) and NO taskMcp
    await sessionManager.runTurn({
      sessionId: session.id,
      prompt: "list files",
      adapterId: "codex",
      model: "qwen4-max-preview",
      permissionMode: "acceptEdits",
      apiKey: "sk-sp-fake",
    });
    assert.equal(capturedInputs.length, 1);
    assert.equal(capturedInputs[0].taskMcp, undefined);
    assert.ok(capturedInputs[0].nodeMcp?.bearerToken.startsWith("node-mcp-"));
    assert.equal(capturedInputs[0].nodeMcp?.projectPath, "apps/demo");
    assert.doesNotMatch(capturedInputs[0].systemPrompt, /BACKGROUND TASKS & SCHEDULING/);
    assert.match(capturedInputs[0].systemPrompt, /project directory "apps\/demo" on the node/);
  } finally {
    unsub();
    try {
      const s = repo.listSessions({ view: "all", limit: 10 })[0];
      if (s) await sessionManager.deleteSessionSafe(s.id);
    } catch {}
    await sessionManager.abortAllAndShutdown(500);
    nodeMcpServer.disposeAll();
    taskMcpServer.disposeAll();
    wd.disposeAll();
    sm.shutdownAll();
    await tm.shutdownAll(500);
    hub.dropAll();
    closeStudioDatabase(db);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TunnelRateLimiter and redactString protect node tokens", () => {
  const rl = new TunnelRateLimiter({ windowMs: 60_000, maxHits: 3 });
  assert.equal(rl.check("1.2.3.4").allowed, true);
  assert.equal(rl.check("1.2.3.4").allowed, true);
  assert.equal(rl.check("1.2.3.4").allowed, true);
  assert.equal(rl.check("1.2.3.4").allowed, false);
  assert.equal(rl.isBlocked("1.2.3.4").blocked, true);

  const masked = redactString("a=knode_0123456789abcdef1234 b=knc_fedcba9876543210abcd");
  assert.equal(masked, "a=knode_…1234 b=knc_…abcd");
});

test("NodeHub WebSocket transport attaches, flushes queue, supersedes with 4009, and closes with 4001 on drop", async () => {
  const hub = new NodeHub();
  const nodeId = "n-ws-unit";

  const queuedP = hub.enqueue(nodeId, Date.now(), { op: "list", path: "src", cwd: "", body: null }, 5000);

  const sent1 = [];
  const closed1 = [];
  const sock1 = {
    send: (cmd) => { sent1.push(cmd); return true; },
    close: (code, reason) => { closed1.push({ code, reason }); },
  };
  hub.attachSocket(nodeId, sock1);
  assert.equal(sent1.length, 1);
  assert.equal(sent1[0].op, "list");
  assert.equal(sent1[0].path, "src");

  assert.equal(
    hub.complete(nodeId, sent1[0].id, {
      ok: true,
      exitCode: null,
      mtimeMs: null,
      body: Buffer.from("d\t0\tapp\n", "utf8"),
    }),
    true,
  );
  const queuedRes = await queuedP;
  assert.equal(queuedRes.body.toString("utf8"), "d\t0\tapp\n");

  const closed2 = [];
  const sock2 = {
    send: () => true,
    close: (code, reason) => { closed2.push({ code, reason }); },
  };
  hub.attachSocket(nodeId, sock2);
  assert.equal(closed1.length, 1);
  assert.equal(closed1[0].code, 4009);

  // Stale detach of sock1 must leave sock2 attached.
  hub.detachSocket(nodeId, sock1);

  // Opening a long-poll while sock2 is attached closes sock2 with 4009.
  const pollP = hub.poll(nodeId);
  assert.equal(closed2.length, 1);
  assert.equal(closed2[0].code, 4009);

  // Attaching sock3 supersedes the waiting poll() cleanly.
  const closed3 = [];
  const sock3 = {
    send: () => true,
    close: (code, reason) => { closed3.push({ code, reason }); },
  };
  hub.attachSocket(nodeId, sock3);
  const pollOutcome = await pollP;
  assert.deepEqual(pollOutcome, { cmd: null, superseded: true });

  // drop() closes active socket with 4001.
  hub.drop(nodeId);
  assert.equal(closed3.length, 1);
  assert.equal(closed3[0].code, 4001);
});

test("NodeMcpServer rich tools: node_tree, node_glob, node_grep, node_read slicing/binary guard, node_edit expectedHash/CRLF/plan mode", async () => {
  const hub = new NodeHub();
  const mockStore = {
    getById: (id) => (id === "n-rich" ? { id: "n-rich", name: "mac-node", lastSeenAt: Date.now() } : null),
  };
  const mcp = new NodeMcpServer({ portProvider: () => 4310, store: mockStore, hub });

  const files = new Map([
    ["proj/lines.txt", Buffer.from("l1\nl2\nl3\nl4", "utf8")],
    ["proj/bin.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])],
    ["proj/crlf.txt", Buffer.from("alpha\r\nbeta\r\ngamma\r\n", "utf8")],
    ["proj/multi.txt", Buffer.from("foo\r\nfoo\r\nbar\r\n", "utf8")],
  ]);
  const dispatched = [];
  const sock = {
    send: (cmd) => {
      dispatched.push({
        op: cmd.op,
        path: cmd.path,
        cwd: cmd.cwd,
        body: cmd.body ? cmd.body.toString("utf8") : "",
      });
      queueMicrotask(() => {
        if (cmd.op === "tree") {
          hub.complete("n-rich", cmd.id, {
            ok: true,
            exitCode: null,
            mtimeMs: null,
            body: Buffer.from("d\t0\tsrc\nf\t10\tsrc/a.ts\nf\t20\tsrc/b.ts\n", "utf8"),
          });
        } else if (cmd.op === "glob") {
          hub.complete("n-rich", cmd.id, {
            ok: true,
            exitCode: null,
            mtimeMs: null,
            body: Buffer.from("src/a.ts\nsrc/b.ts\n", "utf8"),
          });
        } else if (cmd.op === "grep") {
          hub.complete("n-rich", cmd.id, {
            ok: true,
            exitCode: null,
            mtimeMs: null,
            body: Buffer.from("src/a.ts:3:const x = 'hello';\n7:single-file line\n", "utf8"),
          });
        } else if (cmd.op === "read") {
          const buf = files.get(cmd.path);
          if (!buf) {
            hub.complete("n-rich", cmd.id, { ok: false, exitCode: 1, mtimeMs: null, body: Buffer.from("ENOENT") });
          } else {
            hub.complete("n-rich", cmd.id, { ok: true, exitCode: null, mtimeMs: 1700000000000, body: buf });
          }
        } else if (cmd.op === "write") {
          files.set(cmd.path, cmd.body ?? Buffer.alloc(0));
          hub.complete("n-rich", cmd.id, { ok: true, exitCode: null, mtimeMs: 1700000001000, body: Buffer.alloc(0) });
        } else {
          hub.complete("n-rich", cmd.id, { ok: true, exitCode: 0, mtimeMs: null, body: Buffer.alloc(0) });
        }
      });
      return true;
    },
    close: () => {},
  };
  hub.attachSocket("n-rich", sock);

  const callRpc = async (token, method, params = {}) => {
    const reqBody = { jsonrpc: "2.0", id: 1, method, params };
    let out = null;
    const ctx = {
      req: {
        header: (name) => {
          const k = name.toLowerCase();
          if (k === "host") return "127.0.0.1:4310";
          if (k === "authorization") return `Bearer ${token}`;
          return undefined;
        },
        method: "POST",
        json: async () => reqBody,
        raw: {},
      },
      json: (data, status = 200) => {
        out = data;
        return new Response(JSON.stringify(data), { status });
      },
      text: (text, status = 200) => new Response(text, { status }),
    };
    await mcp.handleRequest(ctx);
    return out;
  };
  const parseToolJson = (rpcRes) => JSON.parse(rpcRes.result.content[0].text);

  try {
    const planCfg = mcp.registerTurnToken({
      sessionId: "s-rich",
      turnId: "t-plan",
      nodeId: "n-rich",
      nodeName: "mac-node",
      projectPath: "proj",
      permissionMode: "plan",
    });
    const editCfg = mcp.registerTurnToken({
      sessionId: "s-rich",
      turnId: "t-edit",
      nodeId: "n-rich",
      nodeName: "mac-node",
      projectPath: "proj",
      permissionMode: "acceptEdits",
    });

    const planTools = (await callRpc(planCfg.bearerToken, "tools/list")).result.tools.map((t) => t.name);
    assert.deepEqual(planTools, ["node_list", "node_tree", "node_glob", "node_grep", "node_read"]);

    const editTools = (await callRpc(editCfg.bearerToken, "tools/list")).result.tools.map((t) => t.name);
    assert.deepEqual(editTools, [
      "node_list",
      "node_tree",
      "node_glob",
      "node_grep",
      "node_read",
      "node_edit",
      "node_write",
      "node_mkdir",
      "node_delete",
      "node_exec",
    ]);

    // node_tree with maxEntries truncation
    const treeRes = parseToolJson(
      await callRpc(planCfg.bearerToken, "tools/call", { name: "node_tree", arguments: { maxEntries: 2 } }),
    );
    assert.equal(treeRes.path, "");
    assert.equal(treeRes.count, 2);
    assert.equal(treeRes.truncated, true);
    assert.deepEqual(treeRes.entries, [
      { path: "src", type: "directory", size: 0 },
      { path: "src/a.ts", type: "file", size: 10 },
    ]);

    // node_glob
    const globRes = parseToolJson(
      await callRpc(planCfg.bearerToken, "tools/call", { name: "node_glob", arguments: { pattern: "**/*.ts" } }),
    );
    assert.deepEqual(dispatched.at(-1), { op: "glob", path: "proj", cwd: "", body: "**/*.ts" });
    assert.deepEqual(globRes.matches, ["src/a.ts", "src/b.ts"]);

    // node_grep
    const grepRes = parseToolJson(
      await callRpc(planCfg.bearerToken, "tools/call", {
        name: "node_grep",
        arguments: { pattern: "hello", glob: "*.ts", caseSensitive: true, regex: true, maxResults: 5 },
      }),
    );
    assert.deepEqual(dispatched.at(-1), { op: "grep", path: "proj", cwd: "1:1:5:*.ts", body: "hello" });
    assert.equal(grepRes.count, 2);
    assert.deepEqual(grepRes.matches, [
      { path: "src/a.ts", line: 3, text: "const x = 'hello';" },
      { path: "", line: 7, text: "single-file line" },
    ]);

    // node_read full, sliced, invalid range, binary guard
    const readFull = parseToolJson(
      await callRpc(planCfg.bearerToken, "tools/call", { name: "node_read", arguments: { path: "lines.txt" } }),
    );
    assert.equal(readFull.totalLines, 4);
    assert.equal(readFull.content, "l1\nl2\nl3\nl4");
    const expectedLinesHash = crypto.createHash("sha256").update(files.get("proj/lines.txt")).digest("hex");
    assert.equal(readFull.hash, expectedLinesHash);

    const readSlice = parseToolJson(
      await callRpc(planCfg.bearerToken, "tools/call", {
        name: "node_read",
        arguments: { path: "lines.txt", startLine: 2, endLine: 3 },
      }),
    );
    assert.equal(readSlice.startLine, 2);
    assert.equal(readSlice.endLine, 3);
    assert.equal(readSlice.totalLines, 4);
    assert.equal(readSlice.content, "l2\nl3");

    const badRange = (
      await callRpc(planCfg.bearerToken, "tools/call", {
        name: "node_read",
        arguments: { path: "lines.txt", startLine: 3, endLine: 2 },
      })
    ).result;
    assert.equal(badRange.isError, true);
    assert.match(badRange.content[0].text, /endLine must be >= startLine/);

    const binErr = (
      await callRpc(planCfg.bearerToken, "tools/call", { name: "node_read", arguments: { path: "bin.png" } })
    ).result;
    assert.equal(binErr.isError, true);
    assert.match(binErr.content[0].text, /Refusing to read binary file/);

    // node_edit: blocked in plan mode
    const planEditErr = (
      await callRpc(planCfg.bearerToken, "tools/call", {
        name: "node_edit",
        arguments: { path: "crlf.txt", oldString: "alpha", newString: "ALPHA" },
      })
    ).result;
    assert.equal(planEditErr.isError, true);
    assert.match(planEditErr.content[0].text, /plan mode: edits are disabled/);

    // node_edit: expectedHash conflict
    const crlfHash = crypto.createHash("sha256").update(files.get("proj/crlf.txt")).digest("hex");
    const conflictErr = (
      await callRpc(editCfg.bearerToken, "tools/call", {
        name: "node_edit",
        arguments: { path: "crlf.txt", oldString: "alpha", newString: "ALPHA", expectedHash: "deadbeef" },
      })
    ).result;
    assert.equal(conflictErr.isError, true);
    assert.match(conflictErr.content[0].text, /Conflict: /);

    // node_edit: CRLF preservation when oldString/newString use LF
    const crlfOk = parseToolJson(
      await callRpc(editCfg.bearerToken, "tools/call", {
        name: "node_edit",
        arguments: { path: "crlf.txt", oldString: "alpha\nbeta", newString: "one\ntwo", expectedHash: crlfHash },
      }),
    );
    assert.equal(crlfOk.ok, true);
    assert.equal(crlfOk.replacements, 1);
    assert.equal(files.get("proj/crlf.txt").toString("utf8"), "one\r\ntwo\r\ngamma\r\n");

    // node_edit: ambiguous match requires replaceAll
    const ambigErr = (
      await callRpc(editCfg.bearerToken, "tools/call", {
        name: "node_edit",
        arguments: { path: "multi.txt", oldString: "foo", newString: "baz" },
      })
    ).result;
    assert.equal(ambigErr.isError, true);
    assert.match(ambigErr.content[0].text, /matched 2 places/);

    const replaceAllOk = parseToolJson(
      await callRpc(editCfg.bearerToken, "tools/call", {
        name: "node_edit",
        arguments: { path: "multi.txt", oldString: "foo", newString: "baz", replaceAll: true },
      }),
    );
    assert.equal(replaceAllOk.replacements, 2);
    assert.equal(files.get("proj/multi.txt").toString("utf8"), "baz\r\nbaz\r\nbar\r\n");
  } finally {
    mcp.disposeAll();
    hub.drop("n-rich");
  }
});

test("k-node.sh end-to-end: bootstrap, symlink jail, atomic write, batched tree, 503 retry, streaming 1MB cap, async cancel, timeout, 409 backoff", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-nodes-sh-"));
  const scriptPath = path.join(REPO_ROOT, "apps/server/assets/k-node.sh");

  // 1. Missing --root value exits 2 immediately
  const missingArgRc = await new Promise((resolve) => {
    const p = spawn("bash", [scriptPath, "--url", "http://127.0.0.1:1", "--root"]);
    p.on("exit", (code) => resolve(code));
  });
  assert.equal(missingArgRc, 2);

  const fakeHome = path.join(tmp, "fake-home");
  const nodeRoot = path.join(tmp, "node-root");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(path.join(nodeRoot, "apps"), { recursive: true });
  fs.mkdirSync(path.join(nodeRoot, "empty_sub"), { recursive: true });
  fs.mkdirSync(path.join(nodeRoot, "node_modules/pkg"), { recursive: true });
  fs.writeFileSync(path.join(nodeRoot, "hello.txt"), "hello world\n");
  fs.writeFileSync(path.join(nodeRoot, "apps/item.ts"), "export const x = 1;\n");
  fs.writeFileSync(path.join(nodeRoot, "node_modules/pkg/ignore.js"), "ignored");
  fs.writeFileSync(
    path.join(nodeRoot, "bin.dat"),
    Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from("export const x = 1;\n")]),
  );
  fs.symlinkSync("/etc/hosts", path.join(nodeRoot, "esc-file"));
  fs.symlinkSync("/etc", path.join(nodeRoot, "esc-dir"));

  const connectTok = "knc_" + crypto.randomBytes(12).toString("hex");
  const longTok = "knode_" + crypto.randomBytes(12).toString("hex");
  let pollWaiter = null;
  const inflight = new Map();
  let failOnceResultForId = null;
  let force409Count = 0;
  let pollHitsAfter409 = 0;
  let counting409 = false;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyBuf = Buffer.concat(chunks);
    const auth = req.headers.authorization || "";

    if (req.method === "POST" && req.url === "/tunnel/bootstrap") {
      if (auth !== `Bearer ${connectTok}`) {
        res.writeHead(401).end("bad connect token");
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ nodeId: "node-test", token: longTok }));
      return;
    }

    if (req.method === "GET" && req.url === "/tunnel/poll") {
      if (auth !== `Bearer ${longTok}`) {
        res.writeHead(401).end("bad long token");
        return;
      }
      if (counting409) pollHitsAfter409++;
      if (force409Count > 0) {
        force409Count--;
        res.writeHead(409, { "Content-Type": "application/json" }).end("{}");
        return;
      }
      const timer = setTimeout(() => {
        if (pollWaiter) {
          const w = pollWaiter;
          pollWaiter = null;
          w(null);
        }
      }, 10_000);
      const sendCmd = (cmd) => {
        clearTimeout(timer);
        if (!cmd) {
          res.writeHead(204).end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "X-K-Id": cmd.id,
          "X-K-Op": cmd.op,
          "X-K-Path": Buffer.from(cmd.path, "utf8").toString("base64"),
          "X-K-Cwd": Buffer.from(cmd.cwd, "utf8").toString("base64"),
          ...(cmd.timeoutSec ? { "X-K-Timeout": String(cmd.timeoutSec) } : {}),
        });
        res.end(cmd.body || Buffer.alloc(0));
      };
      pollWaiter = sendCmd;
      req.on("close", () => {
        clearTimeout(timer);
        if (pollWaiter === sendCmd) pollWaiter = null;
      });
      return;
    }

    if (req.method === "POST" && req.url === "/tunnel/result") {
      if (auth !== `Bearer ${longTok}`) {
        res.writeHead(401).end("unauthorized");
        return;
      }
      const id = String(req.headers["x-k-id"] || "");
      if (failOnceResultForId === id) {
        failOnceResultForId = null;
        res.writeHead(503).end("transient");
        return;
      }
      const resolveCmd = inflight.get(id);
      if (resolveCmd) {
        inflight.delete(id);
        resolveCmd({
          status: String(req.headers["x-k-status"] || "ok"),
          exit: req.headers["x-k-exit"] ? Number(req.headers["x-k-exit"]) : null,
          body: bodyBuf.toString("utf8"),
        });
      }
      res.writeHead(200, { "Content-Type": "application/json" }).end('{"ok":true}');
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const dispatchCmd = async (cmd, { waitResult = true } = {}) => {
    const id = cmd.id || `cmd-${crypto.randomUUID().slice(0, 8)}`;
    await waitUntil(() => pollWaiter !== null, 5000, 20);
    const p = waitResult ? new Promise((resolve) => inflight.set(id, resolve)) : null;
    const w = pollWaiter;
    pollWaiter = null;
    w({ id, ...cmd });
    return { id, promise: p };
  };

  const tStart = Date.now();
  const clientProc = spawn(
    "bash",
    [scriptPath, "--url", baseUrl, "--token", connectTok, "--root", nodeRoot, "--transport", "poll"],
    { env: { ...process.env, HOME: fakeHome }, stdio: ["ignore", "pipe", "pipe"] },
  );

  let clientOut = "";
  clientProc.stdout.on("data", (d) => { clientOut += d.toString(); });
  clientProc.stderr.on("data", (d) => { clientOut += d.toString(); });

  try {
    await waitUntil(() => pollWaiter !== null, 3000, 20);
    const bootstrapMs = Date.now() - tStart;
    assert.ok(bootstrapMs < 3000, `bootstrap took ${bootstrapMs}ms`);
    assert.deepEqual(
      fs.readFileSync(path.join(fakeHome, ".k-node/credential"), "utf8").trim().split("\n"),
      [baseUrl, longTok],
    );

    // Symlink jail & delete '.' checks
    const rEsc1 = await (await dispatchCmd({ op: "read", path: "esc-file", cwd: "" })).promise;
    assert.equal(rEsc1.status, "error");
    assert.match(rEsc1.body, /path rejected/i);

    const rEsc2 = await (await dispatchCmd({ op: "write", path: "esc-dir/pwned", cwd: "", body: Buffer.from("x") })).promise;
    assert.equal(rEsc2.status, "error");
    assert.match(rEsc2.body, /path rejected/i);

    const rEsc3 = await (await dispatchCmd({ op: "delete", path: "esc-file", cwd: "" })).promise;
    assert.equal(rEsc3.status, "error");
    assert.match(rEsc3.body, /path rejected/i);

    const rDelDot = await (await dispatchCmd({ op: "delete", path: ".", cwd: "" })).promise;
    assert.equal(rDelDot.status, "error");
    assert.match(rDelDot.body, /path rejected/i);

    // Atomic write + read roundtrip + transient 503 retry on post_result
    const writeId = "cmd-write-retry";
    failOnceResultForId = writeId;
    const wRes = await (await dispatchCmd({ id: writeId, op: "write", path: "sub/atomic.txt", cwd: "", body: Buffer.from("atomic-ok\n") })).promise;
    assert.equal(wRes.status, "ok");
    const rRes = await (await dispatchCmd({ op: "read", path: "sub/atomic.txt", cwd: "" })).promise;
    assert.equal(rRes.body, "atomic-ok\n");

    // Batched tree (populated + empty)
    const treePop = await (await dispatchCmd({ op: "tree", path: "", cwd: "" })).promise;
    assert.equal(treePop.status, "ok");
    assert.match(treePop.body, /f\t20\tapps\/item\.ts/);
    assert.doesNotMatch(treePop.body, /ignore\.js/);
    const treeEmpty = await (await dispatchCmd({ op: "tree", path: "empty_sub", cwd: "" })).promise;
    assert.equal(treeEmpty.status, "ok");
    assert.equal(treeEmpty.body.trim(), "");

    // glob (**/*.ts and *.txt, skipping node_modules)
    const globTs = await (await dispatchCmd({ op: "glob", path: "", cwd: "", body: Buffer.from("**/*.ts") })).promise;
    assert.equal(globTs.status, "ok");
    assert.match(globTs.body, /apps\/item\.ts/);
    assert.doesNotMatch(globTs.body, /ignore\.js/);
    assert.doesNotMatch(globTs.body, /hello\.txt/);
    const globTxt = await (await dispatchCmd({ op: "glob", path: "", cwd: "", body: Buffer.from("*.txt") })).promise;
    assert.equal(globTxt.status, "ok");
    assert.match(globTxt.body, /hello\.txt/);

    // grep (literal + regex with glob filter, skipping binary & node_modules)
    const grepLit = await (
      await dispatchCmd({ op: "grep", path: "", cwd: "0:0:100:", body: Buffer.from("export const x") })
    ).promise;
    assert.equal(grepLit.status, "ok");
    assert.match(grepLit.body, /apps\/item\.ts:1:export const x = 1;/);
    assert.doesNotMatch(grepLit.body, /bin\.dat/);
    assert.doesNotMatch(grepLit.body, /ignore\.js/);

    const grepRx = await (
      await dispatchCmd({ op: "grep", path: "", cwd: "1:1:10:*.ts", body: Buffer.from("x\\s*=\\s*1") })
    ).promise;
    assert.equal(grepRx.status, "ok");
    assert.match(grepRx.body, /apps\/item\.ts:1:export const x = 1;/);
    assert.doesNotMatch(grepRx.body, /bin\.dat/);

    // Streaming 1MB stdout/stderr cap (2MB produced -> truncated cleanly with exit 0)
    const spamRes = await (await dispatchCmd({
      op: "exec",
      path: "",
      cwd: "",
      body: Buffer.from("dd if=/dev/zero bs=65536 count=32 2>/dev/null | tr '\\0' 'A'"),
      timeoutSec: 10,
    })).promise;
    assert.equal(spamRes.status, "ok");
    assert.equal(spamRes.exit, 0);
    assert.ok(Buffer.byteLength(spamRes.body, "utf8") <= 1048640);
    assert.match(spamRes.body, /output truncated at 1MB/);

    // Async exec (sleep 30) + non-blocking list + cancel op
    const execStart = Date.now();
    const { id: cancelTargetId, promise: cancelExecPromise } = await dispatchCmd({
      op: "exec",
      path: "",
      cwd: "",
      body: Buffer.from("echo running; sleep 30"),
      timeoutSec: 30,
    });
    const listRes = await (await dispatchCmd({ op: "list", path: "", cwd: "" })).promise;
    assert.equal(listRes.status, "ok");
    assert.match(listRes.body, /hello\.txt/);

    await dispatchCmd({ op: "cancel", path: cancelTargetId, cwd: "" }, { waitResult: false });
    const cancelledRes = await cancelExecPromise;
    const cancelElapsed = Date.now() - execStart;
    assert.equal(cancelledRes.exit, 130);
    assert.match(cancelledRes.body, /command cancelled/);
    assert.ok(cancelElapsed < 5000, `cancel should abort sleep 30 quickly (took ${cancelElapsed}ms)`);

    // Async exec timeout (X-K-Timeout: 5 -> exit 124)
    const toRes = await (await dispatchCmd({
      op: "exec",
      path: "",
      cwd: "",
      body: Buffer.from("echo wait; sleep 30"),
      timeoutSec: 5,
    })).promise;
    assert.equal(toRes.exit, 124);
    assert.match(toRes.body, /timed out after 5s/);

    // 409 backoff
    force409Count = 1;
    counting409 = true;
    await waitUntil(() => pollWaiter !== null, 3000, 20);
    const w = pollWaiter;
    pollWaiter = null;
    w(null);
    await new Promise((r) => setTimeout(r, 1200));
    assert.ok(pollHitsAfter409 <= 2, `expected 409 backoff, got ${pollHitsAfter409} polls`);
  } finally {
    clientProc.kill("SIGTERM");
    await new Promise((resolve) => {
      const t = setTimeout(() => { clientProc.kill("SIGKILL"); resolve(); }, 1500);
      clientProc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    server.closeAllConnections?.();
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("k-node.sh over /tunnel/ws multiplexed WebSocket: rpc ops, async exec+list+cancel, 4009 backoff, and auto-fallback to /tunnel/poll", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ts-nodes-ws-"));
  const scriptPath = path.join(REPO_ROOT, "apps/server/assets/k-node.sh");
  const nodeRoot = path.join(tmp, "root");
  const fakeHome1 = path.join(tmp, "home1");
  const fakeHome2 = path.join(tmp, "home2");
  fs.mkdirSync(path.join(nodeRoot, "apps"), { recursive: true });
  fs.mkdirSync(path.join(nodeRoot, "node_modules/pkg"), { recursive: true });
  fs.mkdirSync(fakeHome1, { recursive: true });
  fs.mkdirSync(fakeHome2, { recursive: true });
  fs.writeFileSync(path.join(nodeRoot, "hello.txt"), "hello world\n");
  fs.writeFileSync(path.join(nodeRoot, "apps/item.ts"), "export const x = 1;\n");
  fs.writeFileSync(path.join(nodeRoot, "node_modules/pkg/ignore.js"), "ignored");
  fs.writeFileSync(
    path.join(nodeRoot, "bin.dat"),
    Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from("export const x = 1;\n")]),
  );

  const waitUntil = async (pred, timeoutMs = 6000, intervalMs = 25) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
  };
  const stopChild = async (proc) => {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    try { proc.kill("SIGTERM"); } catch {}
    await new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        resolve();
        return;
      }
      const t = setTimeout(() => {
        try {
          if (proc.pid) process.kill(-proc.pid, "SIGKILL");
        } catch {
          try { proc.kill("SIGKILL"); } catch {}
        }
        resolve();
      }, 2500);
      proc.once("exit", () => { clearTimeout(t); resolve(); });
    });
    proc.stdout?.destroy();
    proc.stderr?.destroy();
  };
  const readReqBuf = (req) =>
    new Promise((resolve) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks)));
    });

  // Part A: multiplexed WebSocket /tunnel/ws with zero /tunnel/poll hits
  const connectTok1 = "knc_" + crypto.randomBytes(12).toString("hex");
  const permanentTok1 = "knode_" + crypto.randomBytes(12).toString("hex");
  let pollHits = 0;
  let wsConns = 0;
  let activeWs = null;
  const pendingWs = new Map();

  const server1 = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/tunnel/bootstrap") {
      assert.equal(req.headers.authorization, `Bearer ${connectTok1}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, nodeId: "n-ws-e2e", token: permanentTok1 }));
      return;
    }
    if (url.pathname === "/tunnel/poll" || url.pathname === "/tunnel/result") {
      pollHits++;
      res.writeHead(500).end();
      return;
    }
    res.writeHead(404).end();
  });
  const wss1 = new WebSocketServer({ noServer: true });
  server1.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/tunnel/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    if (req.headers.authorization !== `Bearer ${permanentTok1}`) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    assert.ok(typeof req.headers["x-k-host"] === "string" && req.headers["x-k-host"].length > 0);
    assert.ok(typeof req.headers["x-k-platform"] === "string" && req.headers["x-k-platform"].length > 0);
    wss1.handleUpgrade(req, socket, head, (ws) => {
      wsConns++;
      activeWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === "ping") {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "pong" }));
          return;
        }
        if (msg.type === "result" && typeof msg.id === "string") {
          const entry = pendingWs.get(msg.id);
          if (entry) {
            pendingWs.delete(msg.id);
            const body = typeof msg.body === "string" && msg.body.length > 0
              ? Buffer.from(msg.body, "base64").toString("utf8")
              : "";
            entry.resolve({
              ok: msg.ok !== false,
              exitCode: typeof msg.exitCode === "number" ? msg.exitCode : null,
              mtimeMs: typeof msg.mtimeMs === "number" ? msg.mtimeMs : null,
              body,
            });
          }
        }
      });
      ws.on("close", () => {
        if (activeWs === ws) activeWs = null;
      });
    });
  });
  await new Promise((resolve) => server1.listen(0, "127.0.0.1", resolve));
  const addr1 = server1.address();
  const baseUrl1 = `http://127.0.0.1:${addr1.port}`;

  let clientProc1 = null;
  let clientProc2 = null;
  let server2 = null;
  const pendingHttp2 = new Map();
  try {
    clientProc1 = spawn(
      "bash",
      [scriptPath, "--url", baseUrl1, "--token", connectTok1, "--root", nodeRoot, "--transport", "auto"],
      { detached: true, env: { ...process.env, HOME: fakeHome1 }, stdio: ["ignore", "pipe", "pipe"] },
    );
    await waitUntil(() => activeWs && activeWs.readyState === activeWs.OPEN, 6000, 25);

    const dispatchWs = async (cmd) => {
      await waitUntil(() => activeWs && activeWs.readyState === activeWs.OPEN, 3000, 20);
      const id = crypto.randomUUID();
      const promise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingWs.delete(id);
          reject(new Error(`WS cmd ${cmd.op} timed out`));
        }, 12000);
        pendingWs.set(id, {
          timer,
          resolve: (res) => { clearTimeout(timer); resolve(res); },
        });
      });
      activeWs.send(JSON.stringify({
        type: "cmd",
        id,
        op: cmd.op,
        path: cmd.path ?? "",
        cwd: cmd.cwd ?? "",
        body: cmd.body ? cmd.body.toString("base64") : "",
        timeoutSec: cmd.timeoutSec ?? 15,
      }));
      return { id, promise };
    };

    const treeRes = await (await dispatchWs({ op: "tree" })).promise;
    assert.equal(treeRes.ok, true);
    assert.match(treeRes.body, /f\t20\tapps\/item\.ts/);
    assert.doesNotMatch(treeRes.body, /ignore\.js/);

    const globRes = await (await dispatchWs({ op: "glob", body: Buffer.from("**/*.ts") })).promise;
    assert.equal(globRes.ok, true);
    assert.match(globRes.body, /apps\/item\.ts/);
    assert.doesNotMatch(globRes.body, /ignore\.js/);

    const grepRes = await (
      await dispatchWs({ op: "grep", cwd: "0:0:100:", body: Buffer.from("export const") })
    ).promise;
    assert.equal(grepRes.ok, true);
    assert.match(grepRes.body, /apps\/item\.ts:1:export const x = 1;/);
    assert.doesNotMatch(grepRes.body, /bin\.dat/);

    const writeRes = await (
      await dispatchWs({ op: "write", path: "ws-file.txt", body: Buffer.from("hello ws\n") })
    ).promise;
    assert.equal(writeRes.ok, true);
    const readRes = await (await dispatchWs({ op: "read", path: "ws-file.txt" })).promise;
    assert.equal(readRes.ok, true);
    assert.equal(readRes.body, "hello ws\n");
    assert.ok(typeof readRes.mtimeMs === "number" && readRes.mtimeMs > 0);

    // Multiplexing: concurrent list completes immediately while long exec is running, then cancel aborts exec
    const execHandle = await dispatchWs({
      op: "exec",
      body: Buffer.from("printf 'ws_begin\\n'; sleep 8; echo ws_end"),
      timeoutSec: 15,
    });
    await new Promise((r) => setTimeout(r, 250));
    const listDuringExec = await (await dispatchWs({ op: "list" })).promise;
    assert.equal(listDuringExec.ok, true);
    assert.match(listDuringExec.body, /f\t9\t\d+\tws-file\.txt/);

    activeWs.send(JSON.stringify({
      type: "cmd",
      id: crypto.randomUUID(),
      op: "cancel",
      path: execHandle.id,
      cwd: "",
      body: "",
      timeoutSec: 5,
    }));
    const execDone = await execHandle.promise;
    assert.notEqual(execDone.exitCode, 0);
    assert.doesNotMatch(execDone.body, /ws_end/);
    assert.equal(pollHits, 0);

    // 4009 superseded backoff over WS
    const connsBefore4009 = wsConns;
    activeWs.close(4009, "Superseded");
    await new Promise((r) => setTimeout(r, 1200));
    assert.ok(
      wsConns - connsBefore4009 <= 2,
      `expected 4009 WS backoff, got ${wsConns - connsBefore4009} reconnects`,
    );

    await stopChild(clientProc1);
    clientProc1 = null;

    // Part B: --transport auto falls back to /tunnel/poll when /tunnel/ws returns 404
    const connectTok2 = "knc_" + crypto.randomBytes(12).toString("hex");
    const permanentTok2 = "knode_" + crypto.randomBytes(12).toString("hex");
    let ws404Hits = 0;
    let pollWaiter2 = null;

    server2 = http.createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "POST" && url.pathname === "/tunnel/bootstrap") {
        assert.equal(req.headers.authorization, `Bearer ${connectTok2}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, nodeId: "n-ws-fallback", token: permanentTok2 }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/tunnel/poll") {
        assert.equal(req.headers.authorization, `Bearer ${permanentTok2}`);
        const cmd = await new Promise((resolve) => {
          pollWaiter2 = resolve;
          req.on("close", () => {
            if (pollWaiter2 === resolve) {
              pollWaiter2 = null;
              resolve(null);
            }
          });
        });
        if (res.writableEnded) return;
        if (!cmd) {
          res.writeHead(204).end();
        } else {
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "x-k-id": cmd.id,
            "x-k-op": cmd.op,
            "x-k-timeout": "10",
            "x-k-path": Buffer.from(cmd.path ?? "").toString("base64"),
            "x-k-cwd": Buffer.from(cmd.cwd ?? "").toString("base64"),
          });
          res.end(cmd.body ?? Buffer.alloc(0));
        }
        return;
      }
      if (req.method === "POST" && url.pathname === "/tunnel/result") {
        assert.equal(req.headers.authorization, `Bearer ${permanentTok2}`);
        const id = req.headers["x-k-id"];
        const buf = await readReqBuf(req);
        const entry = pendingHttp2.get(id);
        if (entry) {
          pendingHttp2.delete(id);
          entry.resolve({
            status: req.headers["x-k-status"],
            body: buf.toString("utf8"),
          });
        }
        res.writeHead(204).end();
        return;
      }
      res.writeHead(404).end();
    });
    server2.on("upgrade", (_req, socket) => {
      ws404Hits++;
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
    });
    await new Promise((resolve) => server2.listen(0, "127.0.0.1", resolve));
    const addr2 = server2.address();
    const baseUrl2 = `http://127.0.0.1:${addr2.port}`;

    clientProc2 = spawn(
      "bash",
      [scriptPath, "--url", baseUrl2, "--token", connectTok2, "--root", nodeRoot, "--transport", "auto"],
      { detached: true, env: { ...process.env, HOME: fakeHome2 }, stdio: ["ignore", "pipe", "pipe"] },
    );
    await waitUntil(() => pollWaiter2 !== null && ws404Hits >= 1, 6000, 25);

    const listId = crypto.randomUUID();
    const listPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingHttp2.delete(listId);
        reject(new Error("fallback list timed out"));
      }, 5000);
      pendingHttp2.set(listId, {
        timer,
        resolve: (r) => { clearTimeout(timer); resolve(r); },
      });
    });
    const sendPoll = pollWaiter2;
    pollWaiter2 = null;
    sendPoll({ id: listId, op: "list", path: "", cwd: "" });
    const fallbackList = await listPromise;
    assert.equal(fallbackList.status, "ok");
    assert.match(fallbackList.body, /hello\.txt/);
  } finally {
    for (const entry of pendingWs.values()) clearTimeout(entry.timer);
    pendingWs.clear();
    for (const entry of pendingHttp2.values()) clearTimeout(entry.timer);
    pendingHttp2.clear();
    await stopChild(clientProc1);
    await stopChild(clientProc2);
    for (const ws of wss1.clients) ws.terminate();
    wss1.close();
    server1.closeAllConnections?.();
    server1.close();
    if (server2) {
      server2.closeAllConnections?.();
      server2.close();
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("k-node.ps1 has no UTF-8 BOM and stays pure ASCII for PowerShell 5.1 irm | iex", () => {
  const scriptPath = path.join(REPO_ROOT, "apps/server/assets/k-node.ps1");
  const bytes = fs.readFileSync(scriptPath);
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  assert.equal(hasBom, false, "k-node.ps1 must not start with a UTF-8 BOM");
  const text = bytes.toString("utf8");
  assert.ok(text.startsWith("# K Studio - "), "k-node.ps1 must start with '# K Studio - '");
  const nonAscii = bytes.filter((b) => b > 0x7f);
  assert.equal(nonAscii.length, 0, "k-node.ps1 must contain only ASCII bytes");
});
