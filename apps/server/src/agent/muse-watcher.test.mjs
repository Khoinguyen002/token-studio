import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import { openStudioDatabase } from "../../dist/db/database.js";
import { MuseService } from "../../dist/agent/muse.js";
import { hashMusePrompt, MuseAuditStore } from "../../dist/agent/muse-watcher.js";

const HOST = "agent.dounus.id.vn";
const INITIAL_TOKEN = "muse_mcp_watcher_test_token_0123456789";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(fn, timeoutMs = 2000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await delay(stepMs);
  }
  assert.fail(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function createFakeTransport(opts = {}) {
  const state = {
    vmId: opts.vmId ?? "vm-one",
    primarySessionId: opts.primarySessionId ?? "primary-1",
    sessions: opts.sessions ? opts.sessions.map((s) => ({ ...s })) : [],
    histories: new Map(
      Object.entries(opts.histories ?? {}).map(([k, v]) => [k, structuredClone(v)]),
    ),
    handlers: null,
    connected: true,
    watchStartCalls: 0,
    watchStartOpts: [],
    runTurnCalls: 0,
    runTurnHook: null,
    historyErrorByThread: new Map(),
  };

  const transport = {
    state,
    isConnected() {
      return state.connected;
    },
    getStageDir() {
      return null;
    },
    async reload() {
      state.connected = false;
    },
    async test() {
      return { ok: true, vmIdPrefix: state.vmId.slice(0, 8), latencyMs: 5, error: null };
    },
    setWatcherHandlers(h) {
      state.handlers = h;
    },
    async watchStart(watchOpts) {
      state.watchStartCalls += 1;
      state.watchStartOpts.push(watchOpts ?? null);
      state.connected = true;
      state.handlers?.onReady?.({
        vmId: state.vmId,
        primarySessionId: state.primarySessionId,
        connGen: state.watchStartCalls,
      });
      return {
        ok: true,
        vmId: state.vmId,
        primarySessionId: state.primarySessionId,
        connGen: state.watchStartCalls,
      };
    },
    async watchStop() {
      return { ok: true };
    },
    async auditSessions() {
      return {
        ok: true,
        vmId: state.vmId,
        sessions: state.sessions.map((s) => ({ ...s })),
      };
    },
    async auditHistory(threadId, _limit = 20) {
      const key = threadId ?? state.primarySessionId;
      if (state.historyErrorByThread.has(key)) {
        return state.historyErrorByThread.get(key);
      }
      const entry = state.histories.get(key) ?? {
        transcriptRevision: 1,
        hasMore: false,
        events: [],
      };
      return {
        ok: true,
        vmId: state.vmId,
        sessionId: threadId ?? null,
        transcriptRevision: entry.transcriptRevision,
        hasMore: Boolean(entry.hasMore),
        events: structuredClone(entry.events),
      };
    },
    async runTurn(req, cb) {
      state.runTurnCalls += 1;
      const tid = req.threadId || `kstudio-thread-${state.runTurnCalls}`;
      cb.onThread?.(tid, state.vmId);
      if (state.runTurnHook) return state.runTurnHook(req, cb, tid);
      cb.onDelta?.("ok");
      return { threadId: tid, text: "ok" };
    },
    close() {
      state.connected = false;
    },
  };
  return transport;
}

function createHarness(opts = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "muse-watcher-test-"));
  const dbPath = path.join(dir, "studio.db");
  const db = openStudioDatabase(dbPath);
  const broadcastEvents = [];
  const transports = new Map();

  const makeTransport = (accountId) => {
    const existing = transports.get(accountId);
    if (existing) return existing;
    const t = createFakeTransport(opts.transportOpts);
    transports.set(accountId, t);
    return t;
  };

  const sf = {
    async fsRequest() {
      return { id: "1", ok: true, entries: [] };
    },
    async getNode() {
      return { id: "n", os: "linux", platform: "linux/amd64" };
    },
  };

  const service = new MuseService({
    sf,
    configDir: dir,
    db,
    token: opts.token ?? INITIAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    broadcastEvent: (ev) => broadcastEvents.push(ev),
    transportFactory: (accountId) => makeTransport(accountId),
    watcherOptions: {
      pollIntervalMs: opts.pollIntervalMs ?? 60_000,
      pollJitterMs: 0,
      coverageLostGraceMs: opts.coverageLostGraceMs ?? 80,
      startupGraceMs: opts.startupGraceMs ?? 0,
      roundRobinPerPoll: 3,
      ...(opts.transientAutoAckMaxMs !== undefined
        ? { transientAutoAckMaxMs: opts.transientAutoAckMaxMs }
        : {}),
      ...(opts.reconnectBackoffMs ? { reconnectBackoffMs: opts.reconnectBackoffMs } : {}),
    },
  });

  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));

  const apiReq = async (url, init = {}) => {
    const headers = { host: HOST, ...(init.headers ?? {}) };
    if (init.body && !headers["content-type"]) {
      headers["content-type"] = "application/json";
    }
    return app.request(url, { ...init, headers });
  };

  const mcpCall = async (body, token = INITIAL_TOKEN) => {
    return app.request("/muse-mcp", {
      method: "POST",
      headers: {
        host: HOST,
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
  };

  const createAccount = async ({ label = "Muse Test", cookie = "hatch_sess=cookie_abc_123456", watch = true } = {}) => {
    const res = await apiReq("/api/muse/accounts", {
      method: "POST",
      body: JSON.stringify({
        label,
        cookie,
        makeDefault: true,
        intrusionWatchEnabled: watch,
      }),
    });
    assert.equal(res.status, 201);
    const json = await res.json();
    const accId = json.account.id;
    const t = makeTransport(accId);
    return { account: json.account, accountId: accId, transport: t };
  };

  const cleanup = () => {
    service.closeAll();
    try {
      db.close();
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    dir,
    dbPath,
    db,
    service,
    app,
    broadcastEvents,
    transports,
    apiReq,
    mcpCall,
    createAccount,
    cleanup,
  };
}

test("1. Schema v24 creates 5 muse_audit_* tables and is idempotent", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "muse-schema-v24-"));
  const dbPath = path.join(dir, "studio.db");
  try {
    const db1 = openStudioDatabase(dbPath);
    const ver1 = db1.prepare("PRAGMA user_version").get().user_version;
    assert.equal(ver1, 24);
    const tables = db1
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'muse_audit_%' ORDER BY name")
      .all()
      .map((r) => r.name);
    assert.deepEqual(tables, [
      "muse_audit_alerts",
      "muse_audit_messages",
      "muse_audit_outbound_intents",
      "muse_audit_state",
      "muse_audit_threads",
    ]);
    db1.close();

    const db2 = openStudioDatabase(dbPath);
    const ver2 = db2.prepare("PRAGMA user_version").get().user_version;
    assert.equal(ver2, 24);
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("2. Baseline + proactive Main Chat assistant message causes zero false positives", async () => {
  const h = createHarness({
    transportOpts: {
      vmId: "vm-base",
      primarySessionId: "primary-1",
      sessions: [
        { sessionId: "primary-1", isPrimary: true, isThread: false, archived: false, updatedAtMs: 1000 },
        { sessionId: "legacy-1", isPrimary: false, isThread: true, archived: false, updatedAtMs: 900 },
      ],
      histories: {
        "primary-1": { transcriptRevision: 10, hasMore: false, events: [] },
        "legacy-1": { transcriptRevision: 5, hasMore: false, events: [] },
      },
    },
  });
  try {
    const { accountId, transport } = await h.createAccount({ watch: true });
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "watching");

    transport.state.histories.set("primary-1", {
      transcriptRevision: 11,
      hasMore: false,
      events: [
        {
          seq: 11,
          eventName: "message.assistant",
          role: "assistant",
          messageId: "assist-proactive-1",
          occurredAtMs: Date.now(),
          deviceId: "",
          contentSha256: hashMusePrompt("Daily brief"),
          hasKstudioHeader: false,
        },
      ],
    });
    transport.state.handlers.onEvent({
      event: "main_chat_activity",
      sessionId: "primary-1",
      messageId: "assist-proactive-1",
      seq: 11,
    });
    await h.service.getWatcher().runManualCheck(accountId);
    const audit = await (await h.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.equal(audit.alerts.length, 0);
    assert.equal(audit.watch.quarantined, false);
  } finally {
    h.cleanup();
  }
});

test("3. Live sessions.updated foreign_thread and thread_deleted trigger critical quarantine, revokeLeases, and block MCP + runTurn", async () => {
  const h = createHarness({
    transportOpts: {
      vmId: "vm-crit",
      primarySessionId: "primary-1",
      sessions: [
        { sessionId: "primary-1", isPrimary: true, isThread: false, archived: false, updatedAtMs: 1000 },
      ],
    },
  });
  try {
    const { accountId, transport } = await h.createAccount({ watch: true });
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "watching");

    // Start an in-flight turn to prove auto-revokeLeases fires
    let resolveTurn;
    let leaseTokenCaptured = null;
    transport.state.runTurnHook = async (req, _cb, tid) => {
      const m = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i);
      leaseTokenCaptured = m?.[1] ?? null;
      await new Promise((r) => {
        resolveTurn = r;
      });
      return { threadId: tid, text: "done" };
    };
    const turnPromise = h.service.runTurn({
      sessionId: "s-live",
      turnId: "t-live",
      accountId,
      node: "n",
      base: "demo",
      projectName: "demo",
      prompt: "hello",
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: false,
    });
    await waitFor(() => leaseTokenCaptured !== null);

    // Foreign thread created outside K Studio
    transport.state.sessions.push({
      sessionId: "foreign-99",
      isPrimary: false,
      isThread: true,
      archived: false,
      updatedAtMs: Date.now(),
    });
    transport.state.handlers.onEvent({
      event: "sessions.updated",
      sessionId: "foreign-99",
      change: "session.start",
      hasSession: true,
      archived: false,
      isPrimary: false,
      isThread: true,
    });

    await waitFor(() => h.service.getWatcher().isQuarantined(accountId), 2500);
    resolveTurn?.();
    await turnPromise.catch(() => {});

    // MCP call with revoked leaseToken must fail / be denied
    const mcpRes = await h.mcpCall({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "node_list", arguments: { leaseToken: leaseTokenCaptured, path: "" } },
    });
    const mcpJson = await mcpRes.json();
    assert.ok(mcpJson.error || mcpJson.result?.isError);

    // Next turn must be blocked by quarantine
    await assert.rejects(
      () =>
        h.service.runTurn({
          sessionId: "s-next",
          turnId: "t-next",
          accountId,
          node: "n",
          base: "demo",
          projectName: "demo",
          prompt: "blocked",
          emit: () => {},
          signal: AbortSignal.timeout(5000),
          writable: false,
        }),
      /khóa cách ly/i,
    );

    const audit = await (await h.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.ok(audit.alerts.some((a) => a.kind === "foreign_thread" && a.severity === "critical"));
    assert.equal(audit.watch.quarantined, true);

    // Also verify thread_deleted on a known K Studio thread produces critical alert
    await h.apiReq("/api/muse/audit/unlock", {
      method: "POST",
      body: JSON.stringify({ accountId }),
    });
    transport.state.sessions = transport.state.sessions.filter(
      (s) => s.sessionId !== "kstudio-thread-1",
    );
    transport.state.handlers.onEvent({
      event: "sessions.updated",
      sessionId: "kstudio-thread-1",
      change: "session.delete",
      hasSession: false,
    });
    await waitFor(() => h.service.getWatcher().isQuarantined(accountId), 2500);
    const audit2 = await (await h.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.ok(audit2.alerts.some((a) => a.kind === "thread_deleted" && a.severity === "critical"));
  } finally {
    h.cleanup();
  }
});

test("4. Live sessions.updated thread_archived creates suspect alert without quarantining", async () => {
  const h = createHarness({
    transportOpts: {
      vmId: "vm-arch",
      primarySessionId: "primary-1",
      sessions: [
        { sessionId: "primary-1", isPrimary: true, isThread: false, archived: false, updatedAtMs: 1000 },
        { sessionId: "t-kstudio", isPrimary: false, isThread: true, archived: false, updatedAtMs: 1000 },
      ],
    },
  });
  try {
    const { accountId, transport } = await h.createAccount({ watch: true });
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "watching");

    transport.state.sessions = transport.state.sessions.filter((s) => s.sessionId !== "t-kstudio");
    transport.state.handlers.onEvent({
      event: "sessions.updated",
      sessionId: "t-kstudio",
      change: "session.archive",
      hasSession: true,
      archived: true,
      isPrimary: false,
      isThread: true,
    });
    await waitFor(() => {
      const s = h.service.getWatcher().getSummary(accountId, true);
      return s.unackedAlertCount >= 1;
    });
    const audit = await (await h.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.equal(audit.watch.quarantined, false);
    assert.ok(audit.alerts.some((a) => a.kind === "thread_archived" && a.severity === "suspect"));
  } finally {
    h.cleanup();
  }
});

test("5. delete_turn (transcriptRevision bump, unchanged updatedAtMs): poll->suspect, Pre-Turn Gate->critical & blocks leaseToken", async () => {
  const h = createHarness({
    transportOpts: {
      vmId: "vm-delturn",
      primarySessionId: "primary-1",
      sessions: [
        { sessionId: "primary-1", isPrimary: true, isThread: false, archived: false, updatedAtMs: 1000 },
        { sessionId: "t-active", isPrimary: false, isThread: true, archived: false, updatedAtMs: 1000 },
      ],
      histories: {
        "primary-1": { transcriptRevision: 1, hasMore: false, events: [] },
        "t-active": {
          transcriptRevision: 10,
          hasMore: false,
          events: [
            {
              seq: 1,
              eventName: "message.user",
              role: "user",
              messageId: "m-1",
              occurredAtMs: 1000,
              deviceId: "n1",
              contentSha256: hashMusePrompt("first"),
              hasKstudioHeader: true,
            },
          ],
        },
      },
    },
  });
  try {
    const { accountId, transport } = await h.createAccount({ watch: true });
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "watching");

    // Simulate chat.delete_turn: transcriptRevision 10 -> 12, updatedAtMs unchanged, message m-1 removed
    transport.state.histories.set("t-active", {
      transcriptRevision: 12,
      hasMore: false,
      events: [],
    });

    // Background manual check (poll) -> suspect only, no quarantine
    await h.service.getWatcher().runManualCheck(accountId);
    let audit = await (await h.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.equal(audit.watch.quarantined, false);
    assert.ok(audit.alerts.some((a) => a.kind === "turn_deleted" && a.severity === "suspect"));

    // Bump again for Pre-Turn Gate
    transport.state.histories.set("t-active", {
      transcriptRevision: 14,
      hasMore: false,
      events: [],
    });
    const callsBefore = transport.state.runTurnCalls;
    await assert.rejects(() =>
      h.service.runTurn({
        sessionId: "s-del",
        turnId: "t-del",
        accountId,
        externalSessionId: "t-active",
        node: "n",
        base: "demo",
        projectName: "demo",
        prompt: "next turn",
        emit: () => {},
        signal: AbortSignal.timeout(5000),
        writable: false,
      }),
    );
    assert.equal(transport.state.runTurnCalls, callsBefore);
    audit = await (await h.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.equal(audit.watch.quarantined, true);
    assert.ok(audit.alerts.some((a) => a.kind === "turn_deleted" && a.severity === "critical"));
  } finally {
    h.cleanup();
  }
});

test("6. Outbound intent matches without user_message_ack and rejects concurrent foreign message", async () => {
  const h = createHarness({
    transportOpts: {
      vmId: "vm-intent",
      primarySessionId: "primary-1",
      sessions: [
        { sessionId: "primary-1", isPrimary: true, isThread: false, archived: false, updatedAtMs: 1000 },
        { sessionId: "t-intent", isPrimary: false, isThread: true, archived: false, updatedAtMs: 1000 },
      ],
      histories: {
        "primary-1": { transcriptRevision: 1, hasMore: false, events: [] },
        "t-intent": { transcriptRevision: 1, hasMore: false, events: [] },
      },
    },
  });
  try {
    const { accountId, transport } = await h.createAccount({ watch: true });
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "watching");
    const nodeId = h.service.store.getAuthConfig(accountId).nodeId;

    // Run turn WITHOUT calling onUserMessageAck
    let capturedPrompt = "";
    transport.state.runTurnHook = async (req, cb) => {
      capturedPrompt = req.prompt;
      cb.onThread?.("t-intent", "vm-intent");
      return { threadId: "t-intent", text: "ok" };
    };
    await h.service.runTurn({
      sessionId: "s-int",
      turnId: "t-int-1",
      accountId,
      externalSessionId: "t-intent",
      node: "n",
      base: "demo",
      projectName: "demo",
      prompt: "legit prompt",
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: false,
    });

    // History returns our legit prompt with matching deviceId -> MUST match pending intent, zero alerts
    transport.state.histories.set("t-intent", {
      transcriptRevision: 2,
      hasMore: false,
      events: [
        {
          seq: 2,
          eventName: "message.user",
          role: "user",
          messageId: "m-legit",
          occurredAtMs: Date.now(),
          deviceId: nodeId,
          contentSha256: hashMusePrompt(capturedPrompt),
          hasKstudioHeader: true,
        },
      ],
    });
    await h.service.getWatcher().runManualCheck(accountId);
    let audit = await (await h.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.equal(audit.alerts.length, 0);
    assert.equal(audit.watch.quarantined, false);

    // Now a concurrent foreign message arrives with spoofed/different deviceId or text
    transport.state.histories.set("t-intent", {
      transcriptRevision: 3,
      hasMore: false,
      events: [
        {
          seq: 2,
          eventName: "message.user",
          role: "user",
          messageId: "m-legit",
          occurredAtMs: Date.now(),
          deviceId: nodeId,
          contentSha256: hashMusePrompt(capturedPrompt),
          hasKstudioHeader: true,
        },
        {
          seq: 3,
          eventName: "message.user",
          role: "user",
          messageId: "m-foreign",
          occurredAtMs: Date.now(),
          deviceId: "attacker-device",
          contentSha256: hashMusePrompt("hijacked message"),
          hasKstudioHeader: false,
        },
      ],
    });
    await h.service.getWatcher().runManualCheck(accountId);
    audit = await (await h.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.equal(audit.watch.quarantined, true);
    assert.ok(audit.alerts.some((a) => a.kind === "foreign_message" && a.severity === "critical"));
  } finally {
    h.cleanup();
  }
});

test("7. Concurrent turn + watcher: toggling watch, editing label, and deleting account avoid 409 Conflict", async () => {
  const h = createHarness();
  try {
    const { accountId, transport } = await h.createAccount({ watch: true });
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "watching");

    let releaseTurn;
    transport.state.runTurnHook = async (_req, cb, tid) => {
      cb.onThread?.(tid, "vm-one");
      await new Promise((r) => {
        releaseTurn = r;
      });
      return { threadId: tid, text: "done" };
    };
    const turnPromise = h.service.runTurn({
      sessionId: "s-conc",
      turnId: "t-conc",
      accountId,
      node: "n",
      base: "demo",
      projectName: "demo",
      prompt: "busy turn",
      emit: () => {},
      signal: AbortSignal.timeout(5000),
      writable: false,
    });
    await waitFor(() => typeof releaseTurn === "function");

    const toggleOff = await h.apiReq(`/api/muse/accounts/${accountId}`, {
      method: "PATCH",
      body: JSON.stringify({ intrusionWatchEnabled: false, label: "Muse Renamed" }),
    });
    assert.equal(toggleOff.status, 200);

    const toggleOn = await h.apiReq(`/api/muse/accounts/${accountId}`, {
      method: "PATCH",
      body: JSON.stringify({ intrusionWatchEnabled: true }),
    });
    assert.equal(toggleOn.status, 200);

    releaseTurn?.();
    await turnPromise;

    const delRes = await h.apiReq(`/api/muse/accounts/${accountId}`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
  } finally {
    h.cleanup();
  }
});

test("8. Cookie rotation to a new vmId isolates (accountId, vmId) baseline without false positive", async () => {
  const h = createHarness({
    transportOpts: {
      vmId: "vm-alpha",
      primarySessionId: "p-alpha",
      sessions: [
        { sessionId: "p-alpha", isPrimary: true, isThread: false, archived: false, updatedAtMs: 1000 },
        { sessionId: "alpha-thread", isPrimary: false, isThread: true, archived: false, updatedAtMs: 1000 },
      ],
    },
  });
  try {
    const { accountId, transport } = await h.createAccount({ watch: true });
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "watching");

    // Rotate cookie -> switch mock VM
    transport.state.vmId = "vm-beta";
    transport.state.primarySessionId = "p-beta";
    transport.state.sessions = [
      { sessionId: "p-beta", isPrimary: true, isThread: false, archived: false, updatedAtMs: 2000 },
      { sessionId: "beta-thread", isPrimary: false, isThread: true, archived: false, updatedAtMs: 2000 },
    ];
    const patchRes = await h.apiReq(`/api/muse/accounts/${accountId}`, {
      method: "PATCH",
      body: JSON.stringify({ cookie: "hatch_sess=rotated_cookie_xyz_987654" }),
    });
    assert.equal(patchRes.status, 200);

    await waitFor(() => {
      const s = h.service.getWatcher().getSummary(accountId, true);
      return s.vmId === "vm-beta" && s.status === "watching";
    }, 3000);
    const audit = await (await h.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.equal(audit.alerts.length, 0);
    assert.equal(audit.watch.quarantined, false);
  } finally {
    h.cleanup();
  }
});

test("9. Queue overflow and disconnect past grace enter coverage_lost, reconnect restores watching", async () => {
  const h = createHarness({
    coverageLostGraceMs: 40,
    startupGraceMs: 0,
    reconnectBackoffMs: [200],
  });
  try {
    const { accountId, transport } = await h.createAccount({ watch: true });
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "watching");

    // Phase A: queue_overflow -> alert + no quarantine -> automatic reconnect restores watching
    transport.state.handlers.onOverflow({ connGen: 1, dropped: 3 });
    await waitFor(() => {
      const s = h.service.getWatcher().getSummary(accountId, true);
      return s.unackedAlertCount >= 1;
    });
    let audit = await (await h.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.equal(audit.watch.quarantined, false);
    assert.ok(audit.alerts.some((a) => a.kind === "queue_overflow" && a.severity === "coverage_lost"));
    await waitFor(() => {
      const s = h.service.getWatcher().getSummary(accountId, true);
      return (
        transport.state.watchStartCalls >= 2 &&
        s.status === "watching" &&
        s.coverageLostSince === null
      );
    }, 2000);

    // Phase B: disconnect past grace -> coverage_lost alert + status -> automatic reconnect restores watching
    transport.state.handlers.onDisconnected({ connGen: 2, reason: "ws_drop", isAuthError: false });
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "coverage_lost", 1500);
    audit = await (await h.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.equal(audit.watch.quarantined, false);
    assert.ok(audit.alerts.some((a) => a.kind === "coverage_lost"));
    await waitFor(() => {
      const s = h.service.getWatcher().getSummary(accountId, true);
      return (
        transport.state.watchStartCalls >= 3 &&
        s.status === "watching" &&
        s.coverageLostSince === null
      );
    }, 2000);
  } finally {
    h.cleanup();
  }
});

test("10. muse_audit_alerts.details_json strips leaseToken and raw prompt text", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "muse-redact-audit-"));
  const db = openStudioDatabase(path.join(dir, "studio.db"));
  try {
    const store = new MuseAuditStore(db);
    store.insertAlert({
      accountId: "acc_1",
      vmId: "vm-1",
      severity: "critical",
      kind: "foreign_message",
      sessionId: "s-1",
      messageId: "m-1",
      details: {
        deviceMismatch: true,
        leaseToken: "super_secret_lease_token_12345",
        prompt: "Top secret user prompt content",
        content: "Raw body leak",
        reason: "device_mismatch",
      },
    });
    const row = db.prepare("SELECT details_json FROM muse_audit_alerts LIMIT 1").get();
    assert.doesNotMatch(row.details_json, /super_secret_lease_token_12345/);
    assert.doesNotMatch(row.details_json, /Top secret user prompt content/);
    assert.doesNotMatch(row.details_json, /Raw body leak/);
    assert.match(row.details_json, /deviceMismatch/);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("11. Unlock API with rotateMcpToken clears quarantine and rotates shared MCP token", async () => {
  const h = createHarness();
  try {
    const { accountId, transport } = await h.createAccount({ watch: true });
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "watching");

    transport.state.sessions.push({
      sessionId: "foreign-unlock",
      isPrimary: false,
      isThread: true,
      archived: false,
      updatedAtMs: Date.now(),
    });
    transport.state.handlers.onEvent({
      event: "sessions.updated",
      sessionId: "foreign-unlock",
      change: "session.start",
      hasSession: true,
      archived: false,
      isPrimary: false,
      isThread: true,
    });
    await waitFor(() => h.service.getWatcher().isQuarantined(accountId), 2500);

    const unlockRes = await h.apiReq("/api/muse/audit/unlock", {
      method: "POST",
      body: JSON.stringify({ accountId, rotateMcpToken: true }),
    });
    assert.equal(unlockRes.status, 200);
    const unlockJson = await unlockRes.json();
    assert.equal(unlockJson.ok, true);
    assert.equal(unlockJson.tokenRotated, true);
    assert.equal(unlockJson.watch.quarantined, false);

    // Old MCP token must now return 401
    const oldMcpRes = await h.mcpCall(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      INITIAL_TOKEN,
    );
    assert.equal(oldMcpRes.status, 401);
  } finally {
    h.cleanup();
  }
});

test("12. reset 5 triggers fast forceReconnect without phantom alert; recovered coverage_lost auto-acks only coverage_lost", async () => {
  const h = createHarness({
    coverageLostGraceMs: 200,
    startupGraceMs: 0,
    reconnectBackoffMs: [30],
  });
  try {
    const { accountId, transport } = await h.createAccount({ watch: true });
    await waitFor(() => h.service.getWatcher().getSummary(accountId, true).status === "watching");

    // Fast recovery on stream reset 5 -> forceReconnect: true, 0 coverage_lost alerts
    transport.state.handlers.onDisconnected({
      connGen: 1,
      reason: "chat.subscribe reset 5: response body error",
      isAuthError: false,
    });
    await waitFor(
      () =>
        transport.state.watchStartCalls >= 2 &&
        h.service.getWatcher().getSummary(accountId, true).status === "watching",
      1500,
    );
    assert.equal(transport.state.watchStartOpts[1]?.forceReconnect, true);
    let audit = await (await h.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.equal(audit.alerts.filter((a) => a.kind === "coverage_lost").length, 0);
  } finally {
    h.cleanup();
  }

  // Real outage past grace raises coverage_lost, then recovery + clean poll auto-acks ONLY coverage_lost (keeps queue_overflow)
  const h2 = createHarness({
    coverageLostGraceMs: 30,
    startupGraceMs: 0,
    reconnectBackoffMs: [120],
  });
  try {
    const { accountId, transport } = await h2.createAccount({ watch: true });
    await waitFor(() => h2.service.getWatcher().getSummary(accountId, true).status === "watching");

    transport.state.handlers.onOverflow({ connGen: 1, dropped: 2 });
    await waitFor(() => {
      const s = h2.service.getWatcher().getSummary(accountId, true);
      return (
        s.unackedAlertCount >= 1 &&
        s.status === "watching" &&
        transport.state.watchStartCalls >= 2
      );
    }, 1500);

    transport.state.handlers.onDisconnected({
      connGen: 2,
      reason: "chat.subscribe reset 5: response body error",
      isAuthError: false,
    });
    await waitFor(() => h2.service.getWatcher().getSummary(accountId, true).status === "coverage_lost", 1500);
    await waitFor(
      () => {
        const s = h2.service.getWatcher().getSummary(accountId, true);
        return s.status === "watching" && s.coverageLostSince === null && transport.state.watchStartCalls >= 3;
      },
      2500,
    );

    const audit2 = await (await h2.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    const covAlerts = audit2.alerts.filter((a) => a.kind === "coverage_lost");
    const ovfAlerts = audit2.alerts.filter((a) => a.kind === "queue_overflow");
    assert.ok(covAlerts.length >= 1, "expected at least one coverage_lost alert recorded");
    assert.ok(covAlerts.every((a) => a.acknowledgedAt !== null), "coverage_lost should be auto-acked after clean poll");
    assert.ok(ovfAlerts.length >= 1, "expected queue_overflow alert preserved");
    assert.ok(ovfAlerts.every((a) => a.acknowledgedAt === null), "queue_overflow must NOT be auto-acked");
  } finally {
    h2.cleanup();
  }
});

test("13. L3 startup-grace reset, H5 scoped auto-ack, M4/M5/M6 overflow+watchGen+stale poll, M3 BOM & touchTurnIntent", async () => {
  // L3: reset 5 during startupGraceMs still sets forceReconnect: true without raising alert
  const hL3 = createHarness({
    coverageLostGraceMs: 200,
    startupGraceMs: 5_000,
    reconnectBackoffMs: [25],
  });
  try {
    const { accountId, transport } = await hL3.createAccount({ watch: true });
    await waitFor(() => hL3.service.getWatcher().getSummary(accountId, true).status === "watching");
    transport.state.handlers.onDisconnected({
      connGen: 1,
      watchGen: 1,
      reason: "chat.subscribe reset 5: response body error",
      isAuthError: false,
    });
    await waitFor(() => transport.state.watchStartCalls >= 2, 1500);
    assert.equal(transport.state.watchStartOpts[1]?.forceReconnect, true);
    const auditL3 = await (await hL3.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
    assert.equal(auditL3.alerts.filter((a) => a.kind === "coverage_lost").length, 0);
  } finally {
    hL3.cleanup();
  }

  // M4 + M5: onOverflow sets forceReconnect: true; stale watchGen events are ignored
  const hM = createHarness({
    coverageLostGraceMs: 200,
    startupGraceMs: 0,
    reconnectBackoffMs: [25],
  });
  try {
    const { accountId, transport } = await hM.createAccount({ watch: true });
    await waitFor(() => hM.service.getWatcher().getSummary(accountId, true).status === "watching");
    transport.state.handlers.onOverflow({ connGen: 1, watchGen: 1, dropped: 3 });
    await waitFor(() => transport.state.watchStartCalls >= 2, 1500);
    assert.equal(transport.state.watchStartOpts[1]?.forceReconnect, true);
    const staleGen = (transport.state.watchStartOpts[1]?.watchGen ?? 2) - 1;
    // Stale watchGen disconnect must be ignored completely
    transport.state.handlers.onDisconnected({
      connGen: 1,
      watchGen: staleGen,
      reason: "stale disconnect",
      isAuthError: true,
    });
    await delay(80);
    assert.equal(transport.state.watchStartCalls, 2);
  } finally {
    hM.cleanup();
  }

  // H5: auth error, prolonged outage, VM rotation, and failed auditHistory are NOT auto-acked
  for (const mode of ["auth", "prolonged", "vm_rotate", "history_fail"]) {
    const hH5 = createHarness({
      coverageLostGraceMs: 20,
      startupGraceMs: 0,
      reconnectBackoffMs: [120],
      transientAutoAckMaxMs: mode === "prolonged" ? 40 : 180_000,
    });
    try {
      const { accountId, transport } = await hH5.createAccount({ watch: true });
      await waitFor(() => hH5.service.getWatcher().getSummary(accountId, true).status === "watching");
      if (mode === "history_fail") {
        transport.state.historyErrorByThread.set("primary-1", {
          ok: false,
          error: "500 temporary error",
          httpStatus: 500,
        });
      }
      if (mode === "vm_rotate") {
        const origWatchStart = transport.watchStart.bind(transport);
        let rotateOnce = true;
        transport.watchStart = async (opts) => {
          if (rotateOnce) {
            rotateOnce = false;
            transport.state.vmId = "vm-two";
          }
          return origWatchStart(opts);
        };
      }
      transport.state.handlers.onDisconnected({
        connGen: 1,
        reason: mode === "auth" ? "401 cookie expired" : "chat.subscribe reset 5: response body error",
        isAuthError: mode === "auth",
      });
      await waitFor(() => hH5.service.getWatcher().getSummary(accountId, true).status === "coverage_lost", 1500);
      if (mode === "auth") {
        // Auth error must pause automatic reconnects instead of hammering watchStart
        await delay(260);
        assert.equal(transport.state.watchStartCalls, 1, "auth: must NOT auto-reconnect after 401/auth error");
        // Resuming after cookie fix restores watching, while keeping the prior coverage_lost alert unacked
        hH5.service.getWatcher().syncAccountWatch(accountId, 0);
        await waitFor(
          () => transport.state.watchStartCalls >= 2 && hH5.service.getWatcher().getSummary(accountId, true).status === "watching",
          2500,
        );
        await delay(100);
      } else if (mode === "history_fail") {
        await waitFor(() => transport.state.watchStartCalls >= 2, 2500);
        await delay(100);
        assert.equal(hH5.service.getWatcher().getSummary(accountId, true).status, "coverage_lost");
      } else {
        await waitFor(
          () => transport.state.watchStartCalls >= 2 && hH5.service.getWatcher().getSummary(accountId, true).status === "watching",
          2500,
        );
        await delay(100);
      }
      const audit = await (await hH5.apiReq(`/api/muse/audit?accountId=${accountId}`)).json();
      const covAlerts = audit.alerts.filter((a) => a.kind === "coverage_lost");
      assert.ok(covAlerts.length >= 1, `${mode}: expected coverage_lost alert`);
      assert.ok(
        covAlerts.every((a) => a.acknowledgedAt === null),
        `${mode}: coverage_lost must NOT be auto-acked`,
      );
    } finally {
      hH5.cleanup();
    }
  }

  // M6: stale poll finishing after a fresh disconnect must NOT overwrite coverage_lost back to watching
  const hM6 = createHarness({
    coverageLostGraceMs: 10,
    startupGraceMs: 0,
    reconnectBackoffMs: [5_000],
  });
  try {
    const { accountId, transport } = await hM6.createAccount({ watch: true });
    await waitFor(() => hM6.service.getWatcher().getSummary(accountId, true).status === "watching");
    let releasePoll;
    const origAuditHistory = transport.auditHistory.bind(transport);
    transport.auditHistory = async (tid, limit) => {
      await new Promise((r) => {
        releasePoll = r;
      });
      return origAuditHistory(tid, limit);
    };
    const watcher = hM6.service.getWatcher();
    const pollPromise = watcher.runPollCycle(watcher.loops.get(accountId));
    await waitFor(() => Boolean(releasePoll), 1000);
    transport.state.handlers.onDisconnected({
      connGen: 1,
      reason: "stream dropped during poll",
      isAuthError: false,
    });
    await waitFor(() => watcher.getSummary(accountId, true).status === "coverage_lost", 1500);
    releasePoll();
    await pollPromise;
    assert.equal(watcher.getSummary(accountId, true).status, "coverage_lost");
  } finally {
    hM6.cleanup();
  }

  // M3: BOM whitespace normalization matches Python + touchTurnIntent refreshes sent_at
  const { createHash } = await import("node:crypto");
  assert.equal(
    hashMusePrompt("  hello\nworld\ufeff "),
    createHash("sha256").update("hello\nworld", "utf8").digest("hex"),
  );
  const hM3 = createHarness();
  try {
    const { accountId } = await hM3.createAccount({ watch: true });
    const watcher = hM3.service.getWatcher();
    const intent = watcher.recordTurnIntent({
      accountId,
      threadId: "t-bom",
      turnId: "turn-bom",
      promptText: "  hello\nworld\ufeff ",
      deviceId: "node-1",
    });
    hM3.db
      .prepare("UPDATE muse_audit_outbound_intents SET sent_at = ? WHERE intent_id = ?")
      .run(Date.now() - 180_000, intent.intentId);
    watcher.touchTurnIntent({ intentId: intent.intentId, threadId: "t-bom", vmId: "vm-one" });
    const matched = watcher.auditStore.matchOutboundIntent({
      accountId,
      sessionId: "t-bom",
      promptSha256: intent.promptSha256,
      deviceId: "node-1",
      ourNodeId: "node-1",
      messageId: "m-bom-1",
    });
    assert.equal(matched, true);
  } finally {
    hM3.cleanup();
  }
});

test("Đợt 2 watcher: M1 monotonic watchGen, M2 baseline/poll history guards, H5 verifyThreadBeforeTurn fail-closed", async () => {
  // M1: stopping and restarting account watch loop keeps watchGen strictly monotonic
  const hM1 = createHarness({ startupGraceMs: 0, reconnectBackoffMs: [5_000] });
  try {
    const { accountId, transport } = await hM1.createAccount({ watch: true });
    const stopCalls = [];
    transport.watchStop = async (opts) => {
      stopCalls.push(opts ?? null);
      return { ok: true };
    };
    const watcher = hM1.service.getWatcher();
    await waitFor(() => watcher.getSummary(accountId, true).status === "watching");
    const firstGen = transport.state.watchStartOpts[transport.state.watchStartOpts.length - 1]?.watchGen ?? 0;
    assert.ok(firstGen >= 1);

    watcher.stopAccount(accountId);
    assert.ok(stopCalls.length >= 1);
    const stopGen = stopCalls[stopCalls.length - 1]?.watchGen ?? 0;
    assert.ok(stopGen > firstGen, `stopGen (${stopGen}) must exceed firstGen (${firstGen})`);

    watcher.syncAccountWatch(accountId, 0);
    await waitFor(() => transport.state.watchStartOpts.length >= 2);
    const restartedGen = transport.state.watchStartOpts[transport.state.watchStartOpts.length - 1]?.watchGen ?? 0;
    assert.ok(restartedGen > stopGen, `restartedGen (${restartedGen}) must exceed stopGen (${stopGen})`);
  } finally {
    hM1.cleanup();
  }

  // M2a: captureBaseline with failed auditHistory leaves status coverage_lost (not watching) & baseline unset
  const hM2a = createHarness({
    startupGraceMs: 0,
    reconnectBackoffMs: [5_000],
    transportOpts: {
      sessions: [{ sessionId: "primary-1", isPrimary: true, isThread: false, archived: false, updatedAtMs: 1000 }],
    },
  });
  try {
    const { accountId, transport } = await hM2a.createAccount({ watch: false });
    const watcher = hM2a.service.getWatcher();
    transport.auditHistory = async () => ({ ok: false, error: "transient timeout" });
    hM2a.service.store.updateAccount(accountId, { intrusionWatchEnabled: true });
    watcher.syncAccountWatch(accountId, 0);
    await waitFor(() => watcher.getSummary(accountId, true).status === "coverage_lost", 2000);
    const st = watcher.auditStore.getState(accountId, "vm-one");
    assert.equal(st?.baseline_captured_at ?? null, null);
    assert.equal(st?.status, "coverage_lost");
  } finally {
    hM2a.cleanup();
  }

  // M2b: reconcileThreadHistory with failed wider(50) fetch returns fetchFailed:true and prevents clean watching
  const hM2b = createHarness({ startupGraceMs: 0, coverageLostGraceMs: 10, reconnectBackoffMs: [5_000] });
  try {
    const { accountId, transport } = await hM2b.createAccount({ watch: true });
    const watcher = hM2b.service.getWatcher();
    await waitFor(() => watcher.getSummary(accountId, true).status === "watching");
    const origHist = transport.auditHistory.bind(transport);
    watcher.auditStore.upsertThread({
      accountId,
      vmId: "vm-one",
      sessionId: "primary-1",
      origin: "baseline",
      isPrimary: true,
      lastMaxSeq: 1,
    });
    transport.auditHistory = async (_tid, limit) => {
      if (limit >= 50) return { ok: false, error: "wider fetch failed" };
      return {
        ok: true,
        transcriptRevision: 2,
        hasMore: true,
        events: [{ seq: 25, eventName: "message.assistant", role: "assistant" }],
      };
    };
    const r = await watcher.reconcileThreadHistory(accountId, "vm-one", "primary-1", "poll", transport, "node-1");
    assert.equal(r.fetchFailed, true);
    await watcher.runPollCycle(watcher.loops.get(accountId));
    assert.equal(watcher.getSummary(accountId, true).status, "coverage_lost");
    transport.auditHistory = origHist;
  } finally {
    hM2b.cleanup();
  }

  // H5: verifyThreadBeforeTurn fails closed when watcher is enabled and state/transport/history unavailable
  const hH5 = createHarness({ startupGraceMs: 0, reconnectBackoffMs: [5_000] });
  try {
    const { accountId, transport } = await hH5.createAccount({ watch: false });
    const watcher = hH5.service.getWatcher();
    // Enable flag without active loop or vmId
    hH5.service.store.updateAccount(accountId, { intrusionWatchEnabled: true });
    const noVm = await watcher.verifyThreadBeforeTurn(accountId, "t-1");
    assert.equal(noVm.ok, false);
    assert.equal(noVm.status, "unavailable");

    // Start watching normally -> verified
    watcher.syncAccountWatch(accountId, 0);
    await waitFor(() => watcher.getSummary(accountId, true).status === "watching");
    const okRes = await watcher.verifyThreadBeforeTurn(accountId, "primary-1");
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, "verified");

    // History fetch error -> unavailable (fail-closed)
    const origHist = transport.auditHistory.bind(transport);
    transport.auditHistory = async () => ({ ok: false, error: "network down" });
    const failHist = await watcher.verifyThreadBeforeTurn(accountId, "primary-1");
    assert.equal(failHist.ok, false);
    assert.equal(failHist.status, "unavailable");
    transport.auditHistory = origHist;
  } finally {
    hH5.cleanup();
  }
});

test("15. Auth/checkpoint errors pause watcher retries immediately, skip boot auto-start, and resume on cookie fix or manual check", async () => {
  // 15a: watchStart returning 401/auth error stops loop immediately (no reconnect or poll spam)
  const h1 = createHarness({
    startupGraceMs: 0,
    coverageLostGraceMs: 10,
    reconnectBackoffMs: [40],
    pollIntervalMs: 80,
  });
  try {
    const { accountId, transport } = await h1.createAccount({ watch: false });
    let stopCalls = 0;
    let pollCalls = 0;
    let failAuth = true;
    transport.watchStop = async () => {
      stopCalls += 1;
      return { ok: true };
    };
    transport.auditSessions = async () => {
      pollCalls += 1;
      return {
        ok: true,
        vmId: "vm-one",
        sessions: [{ sessionId: "primary-1", isPrimary: true, isThread: false, archived: false, updatedAtMs: 1000 }],
      };
    };
    transport.watchStart = async (opts) => {
      transport.state.watchStartCalls += 1;
      transport.state.watchStartOpts.push(opts ?? null);
      if (failAuth) {
        return {
          ok: false,
          isAuthError: true,
          error: "api/session -> 401 (cookies expired? re-export)",
        };
      }
      return {
        ok: true,
        vmId: "vm-one",
        primarySessionId: "primary-1",
        connGen: transport.state.watchStartCalls,
      };
    };
    const watcher = h1.service.getWatcher();
    h1.service.store.updateAccount(accountId, { intrusionWatchEnabled: true });
    watcher.syncAccountWatch(accountId, 0);
    await waitFor(() => watcher.getSummary(accountId, true).status === "coverage_lost", 1500);
    assert.ok(stopCalls >= 1, "expected watchStop on auth error");
    await delay(220);
    assert.equal(transport.state.watchStartCalls, 1, "must not retry watchStart after 401");
    assert.equal(pollCalls, 0, "must not poll after 401");

    // 15b: startAllEnabled skips account persisted as auth-paused coverage_lost
    watcher.startAllEnabled(0);
    await delay(120);
    assert.equal(transport.state.watchStartCalls, 1, "startAllEnabled must skip auth-paused account");

    // 15c: PATCH cookie resumes watching cleanly
    failAuth = false;
    const patchRes = await h1.apiReq(`/api/muse/accounts/${accountId}`, {
      method: "PATCH",
      body: JSON.stringify({ cookie: "hatch_sess=fresh_cookie_999999" }),
    });
    assert.equal(patchRes.status, 200);
    await waitFor(() => watcher.getSummary(accountId, true).status === "watching", 2000);
    assert.equal(transport.state.watchStartCalls, 2);
  } finally {
    h1.cleanup();
  }

  // 15d: auditHistory HTTP 401 during runPollCycle pauses immediately on the first thread
  const h2 = createHarness({
    startupGraceMs: 0,
    coverageLostGraceMs: 10,
    reconnectBackoffMs: [40],
    pollIntervalMs: 80,
    transportOpts: {
      sessions: [
        { sessionId: "primary-1", isPrimary: true, isThread: false, archived: false, updatedAtMs: 2000 },
        { sessionId: "side-2", isPrimary: false, isThread: true, archived: false, updatedAtMs: 1900 },
      ],
    },
  });
  try {
    const { accountId, transport } = await h2.createAccount({ watch: true });
    const watcher = h2.service.getWatcher();
    await waitFor(() => watcher.getSummary(accountId, true).status === "watching", 1500);
    let histCallsDuring401 = 0;
    let auth401 = true;
    const origHist = transport.auditHistory.bind(transport);
    transport.auditHistory = async (tid, limit) => {
      if (auth401) {
        histCallsDuring401 += 1;
        return { ok: false, httpStatus: 401, error: "HTTP 401" };
      }
      return origHist(tid, limit);
    };
    const loop = watcher.loops.get(accountId);
    assert.ok(loop);
    await watcher.runPollCycle(loop);
    assert.equal(histCallsDuring401, 1, "must abort poll cycle on first 401 thread");
    assert.equal(watcher.getSummary(accountId, true).status, "coverage_lost");
    assert.equal(watcher.loops.has(accountId), false, "loop must be stopped after 401 in poll");
    const callsBeforeWait = transport.state.watchStartCalls;
    await delay(220);
    assert.equal(transport.state.watchStartCalls, callsBeforeWait, "must not auto-reconnect after poll 401");
    assert.equal(histCallsDuring401, 1, "must not keep polling after poll 401");

    // 15e: runManualCheck succeeding after cookie fix resumes live watching
    auth401 = false;
    const manualSummary = await watcher.runManualCheck(accountId);
    assert.equal(manualSummary.status, "watching");
    await waitFor(() => watcher.loops.has(accountId), 1500);
    assert.ok(transport.state.watchStartCalls >= callsBeforeWait + 1);
  } finally {
    h2.cleanup();
  }
});

test("16. chrome-cdp watcher guards: reportExternalIntrusion, updateExternalWatchStatus preserves quarantine, skip Noise APIs, unlock without Noise", async () => {
  const h = createHarness();
  try {
    const createRes = await h.apiReq("/api/muse/accounts", {
      method: "POST",
      body: JSON.stringify({
        label: "Muse Chrome",
        transport: "chrome-cdp",
        cdpUrl: "http://127.0.0.1:9229",
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    const accountId = created.account.id;
    const watcher = h.service.getWatcher();
    const transport = h.transports.get(accountId);

    // Default enabled for chrome-cdp with cdpUrl
    assert.equal(watcher.getSummary(accountId).enabled, true);

    // startAllEnabled, syncAccountWatch, runManualCheck must skip Noise APIs for chrome-cdp
    watcher.startAllEnabled(0);
    watcher.syncAccountWatch(accountId);
    await watcher.runManualCheck(accountId);
    assert.equal(transport?.state.watchStartCalls ?? 0, 0);
    assert.equal(watcher.loops.has(accountId), false);

    // Suspect external intrusion records alert WITHOUT quarantining
    watcher.reportExternalIntrusion({
      accountId,
      vmId: "chrome-cdp",
      severity: "suspect",
      kind: "foreign_thread",
      reason: "unread indicator changed",
    });
    let summary = watcher.getSummary(accountId);
    assert.equal(summary.quarantined, false);
    assert.equal(summary.unackedAlertCount, 1);

    // updateExternalWatchStatus works normally when not quarantined
    watcher.updateExternalWatchStatus(accountId, "coverage_lost", { reason: "CDP down" });
    summary = watcher.getSummary(accountId);
    assert.equal(summary.status, "coverage_lost");
    assert.equal(summary.coverageLostReason, "CDP down");

    watcher.updateExternalWatchStatus(accountId, "watching", { lastEventAt: 123456 });
    summary = watcher.getSummary(accountId);
    assert.equal(summary.status, "watching");
    assert.equal(summary.lastLiveEventAt, 123456);
    assert.equal(summary.coverageLostReason, null);

    // Critical external intrusion quarantines & emits muse_audit_alert(quarantined: true)
    h.broadcastEvents.length = 0;
    watcher.reportExternalIntrusion({
      accountId,
      vmId: "chrome-cdp",
      severity: "critical",
      kind: "foreign_message",
      reason: "foreign user bubble detected",
      messageId: "u-attacker",
    });
    assert.equal(watcher.isQuarantined(accountId), true);
    assert.ok(
      h.broadcastEvents.some(
        (ev) => ev.type === "muse_audit_alert" && ev.quarantined === true && ev.alert.severity === "critical",
      ),
    );

    // updateExternalWatchStatus while quarantined MUST preserve quarantined status
    watcher.updateExternalWatchStatus(accountId, "watching", { lastEventAt: 999999 });
    summary = watcher.getSummary(accountId);
    assert.equal(summary.quarantined, true);
    assert.equal(summary.status, "quarantined");
    assert.equal(summary.lastLiveEventAt, 999999);

    // unlockAccount clears quarantine & acks alerts without starting Noise APIs (H6: initializes Chrome DOM watch)
    const unlocked = await watcher.unlockAccount(accountId, { rebaseline: true });
    assert.equal(unlocked.quarantined, false);
    assert.equal(unlocked.status, "initializing");
    assert.equal(unlocked.unackedAlertCount, 0);
    assert.equal(transport?.state.watchStartCalls ?? 0, 0);
    assert.equal(watcher.loops.has(accountId), false);
  } finally {
    h.cleanup();
  }
});

test("17. Round 2 unlock/namespace/gate parity: H2+L3 Python cleanMessageMode tokenFingerprint, H6 Chrome HTTP unlock, M4 vm_id chrome-cdp, M5 verifyThreadBeforeTurn skip", async () => {
  const h = createHarness();
  try {
    // H2 + L3: Python-worker account with cleanMessageMode: true rotates ONLY per-account token & returns accurate tokenFingerprint
    const { accountId: pyId } = await h.createAccount({ label: "Py Clean", watch: false });
    const patchRes = await h.apiReq(`/api/muse/accounts/${pyId}`, {
      method: "PATCH",
      body: JSON.stringify({ cleanMessageMode: true }),
    });
    assert.equal(patchRes.status, 200);
    const oldAccTok = (
      await (await h.apiReq(`/api/muse/accounts/${pyId}/token/reveal`, { method: "POST" })).json()
    ).token;

    const watcher = h.service.getWatcher();
    watcher.reportExternalIntrusion({
      accountId: pyId,
      vmId: "legacy-vm-1",
      severity: "critical",
      kind: "foreign_thread",
      reason: "test py clean",
    });

    const unlockNoRotate = await (
      await h.apiReq("/api/muse/audit/unlock", {
        method: "POST",
        body: JSON.stringify({ accountId: pyId, rotateMcpToken: false }),
      })
    ).json();
    assert.equal(unlockNoRotate.ok, true);
    assert.equal(unlockNoRotate.tokenRotated, false);
    assert.equal(typeof unlockNoRotate.tokenFingerprint, "string");
    assert.ok(unlockNoRotate.tokenFingerprint.length > 0);
    // Global token still works
    assert.equal((await h.mcpCall({ jsonrpc: "2.0", id: 1, method: "ping" }, INITIAL_TOKEN)).status, 200);

    // Rotate per-account token (global token MUST remain valid for clean accounts)
    watcher.reportExternalIntrusion({
      accountId: pyId,
      vmId: "legacy-vm-1",
      severity: "critical",
      kind: "foreign_thread",
      reason: "test py clean rotate",
    });
    const unlockRotate = await (
      await h.apiReq("/api/muse/audit/unlock", {
        method: "POST",
        body: JSON.stringify({ accountId: pyId, rotateMcpToken: true }),
      })
    ).json();
    assert.equal(unlockRotate.ok, true);
    assert.equal(unlockRotate.tokenRotated, true);
    assert.notEqual(unlockRotate.tokenFingerprint, unlockNoRotate.tokenFingerprint);
    const newAccTok = (
      await (await h.apiReq(`/api/muse/accounts/${pyId}/token/reveal`, { method: "POST" })).json()
    ).token;
    assert.notEqual(newAccTok, oldAccTok);
    assert.equal((await h.mcpCall({ jsonrpc: "2.0", id: 2, method: "ping" }, oldAccTok)).status, 401);
    assert.equal((await h.mcpCall({ jsonrpc: "2.0", id: 3, method: "ping" }, newAccTok)).status, 200);
    assert.equal((await h.mcpCall({ jsonrpc: "2.0", id: 4, method: "ping" }, INITIAL_TOKEN)).status, 200);

    // M4: Switching Python account to chrome-cdp isolates updateExternalWatchStatus to "chrome-cdp" vm_id
    const switchRes = await h.apiReq(`/api/muse/accounts/${pyId}`, {
      method: "PATCH",
      body: JSON.stringify({
        transport: "chrome-cdp",
        cdpUrl: "http://127.0.0.1:9240",
        intrusionWatchEnabled: true,
      }),
    });
    assert.equal(switchRes.status, 200);
    watcher.updateExternalWatchStatus(pyId, "watching", { lastEventAt: 777777 });
    const chromeState = watcher.auditStore.getState(pyId, "chrome-cdp");
    assert.ok(chromeState);
    assert.equal(chromeState.last_live_event_at, 777777);
    assert.equal(watcher.getSummary(pyId).status, "watching");

    // M5: verifyThreadBeforeTurn skips Chrome even with intrusionWatchEnabled=true (after quarantine check)
    const gateOk = await watcher.verifyThreadBeforeTurn(pyId, "t-chrome");
    assert.equal(gateOk.ok, true);
    assert.equal(gateOk.status, "disabled");

    // H6: Chrome HTTP unlock returns watching when verifyAndResetIdleBaseline succeeds, coverage_lost when offline
    const chromeTransport = h.transports.get(pyId);
    let baselineResult = { ok: true, status: "watching" };
    chromeTransport.verifyAndResetIdleBaseline = async () => baselineResult;

    watcher.reportExternalIntrusion({
      accountId: pyId,
      vmId: "chrome-cdp",
      severity: "critical",
      kind: "foreign_message",
      reason: "h6 watching test",
    });
    const unlockWatch = await (
      await h.apiReq("/api/muse/audit/unlock", {
        method: "POST",
        body: JSON.stringify({ accountId: pyId }),
      })
    ).json();
    assert.equal(unlockWatch.ok, true);
    assert.equal(unlockWatch.watch.status, "watching");

    baselineResult = { ok: false, status: "coverage_lost", reason: "CDP offline" };
    watcher.reportExternalIntrusion({
      accountId: pyId,
      vmId: "chrome-cdp",
      severity: "critical",
      kind: "foreign_message",
      reason: "h6 offline test",
    });
    const unlockLost = await (
      await h.apiReq("/api/muse/audit/unlock", {
        method: "POST",
        body: JSON.stringify({ accountId: pyId }),
      })
    ).json();
    assert.equal(unlockLost.ok, true);
    assert.equal(unlockLost.watch.status, "coverage_lost");

    // R2-H1: New critical alert arriving during Chrome unlock verification aborts unlock with 409
    watcher.reportExternalIntrusion({
      accountId: pyId,
      vmId: "chrome-cdp",
      severity: "critical",
      kind: "foreign_message",
      reason: "pre-unlock attack",
    });
    chromeTransport.verifyAndResetIdleBaseline = async () => {
      watcher.reportExternalIntrusion({
        accountId: pyId,
        vmId: "chrome-cdp",
        severity: "critical",
        kind: "foreign_thread",
        reason: "mid-unlock attack",
      });
      return { ok: true, status: "watching" };
    };
    const unlockRace = await h.apiReq("/api/muse/audit/unlock", {
      method: "POST",
      body: JSON.stringify({ accountId: pyId }),
    });
    assert.equal(unlockRace.status, 409);
    assert.equal(watcher.isQuarantined(pyId), true);

    // R2-H4: updateExternalWatchStatus survives upsertState throwing
    const origUpsert = watcher.auditStore.upsertState.bind(watcher.auditStore);
    watcher.auditStore.upsertState = () => {
      throw new Error("SQLITE_BUSY");
    };
    try {
      assert.doesNotThrow(() =>
        watcher.updateExternalWatchStatus(pyId, "coverage_lost", { reason: "transient" }),
      );
    } finally {
      watcher.auditStore.upsertState = origUpsert;
    }

    // R2-H5: legacy POST /api/muse/config keeps Chrome idle watch active
    const origEnsure = h.service.ensureChromeIdleWatch.bind(h.service);
    let ensureCalled = 0;
    h.service.ensureChromeIdleWatch = (id) => {
      ensureCalled += 1;
      return origEnsure(id);
    };
    const cfgRes = await h.apiReq("/api/muse/config", {
      method: "POST",
      body: JSON.stringify({ accountId: pyId, label: "Py Renamed Chrome" }),
    });
    assert.equal(cfgRes.status, 200);
    assert.ok(ensureCalled >= 1);
  } finally {
    h.cleanup();
  }
});

