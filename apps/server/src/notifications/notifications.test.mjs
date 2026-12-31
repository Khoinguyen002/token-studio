import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { isFcmUnregisteredResponse } from "../../dist/notifications/fcm.js";
import { NotificationService, extractClientIp } from "../../dist/notifications/service.js";

function make(nodesList = [], turns = [{ text: "**Xong** r\u1ed3i nh\u00e9." }]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notif-"));
  const db = new DatabaseSync(":memory:");
  const warns = [];
  const infos = [];
  let currentNodes = nodesList;
  const svc = new NotificationService(db, {
    configDir: dir,
    repo: {
      getSession: () => ({ title: "T" }),
      getSessionWithTurns: () => ({ turns }),
    },
    sfClient: { listNodes: async () => ({ nodes: currentNodes }) },
    loggerBus: {
      warn: (...a) => warns.push(a),
      info: (...a) => infos.push(a),
    },
    hasQueuedMessages: () => false,
  });
  const sent = [];
  const origNotify = svc.notify.bind(svc);
  svc.notify = async (p) => (sent.push(p), { sent: 0 });
  return {
    svc,
    origNotify,
    sent,
    warns,
    infos,
    setNodes: (n) => {
      currentNodes = n;
    },
  };
}

test("extractClientIp prefers cf-connecting-ip", () => {
  const h = { "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9" };
  assert.equal(extractClientIp((n) => h[n]), "1.2.3.4");
});

test("recordAccess logs IPs without sending push alerts and verifyIp is absent", () => {
  const { svc, sent, infos } = make();
  assert.equal(typeof svc.verifyIp, "undefined");

  svc.recordAccess("a@x.com", "1.1.1.1", "ua1", "VN");
  svc.recordAccess("a@x.com", "1.1.1.1", "ua1", "VN");
  svc.recordAccess("a@x.com", "2.2.2.2", "ua2", "US");

  assert.equal(sent.length, 0);
  assert.equal(infos.length, 2);
  const rows = svc.listAccessIps();
  assert.equal(rows.length, 2);
  const us = rows.find((r) => r.ip === "2.2.2.2");
  assert.equal(us.country, "US");
  assert.equal(us.userAgent, "ua2");
  assert.equal(us.hits, 1);
  assert.equal("verified" in us, false);
});

test("turn_done notifies, aborted does not", () => {
  const { svc, sent } = make();
  svc.handleStudioEvent({ type: "turn_done", sessionId: "s", turnId: "t", status: "completed", durationMs: 1 });
  svc.handleStudioEvent({ type: "turn_done", sessionId: "s", turnId: "t", status: "aborted", durationMs: 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "/");
  // Title = session topic only (no "Agent đã trả lời xong" prefix), body = reply preview,
  // markdown stripped: notification stays short instead of repeating the status.
  assert.equal(sent[0].title, "T");
  assert.equal(sent[0].body, "Xong rồi nhé.");
});

test("device upsert/prefs/remove", () => {
  const { svc } = make();
  svc.upsertDevice({ kind: "fcm", endpoint: "tok".repeat(10) });
  assert.equal(svc.listDevices().length, 1);
  assert.ok(svc.updatePrefs("tok".repeat(10), { node: false }));
  assert.equal(svc.listDevices()[0].prefs.node, false);
  svc.removeDeviceByEndpoint("tok".repeat(10));
  assert.equal(svc.listDevices().length, 0);
});

test("focus suppression skips turn/node notifications when client is focused unless forced", async () => {
  const { svc, origNotify } = make();
  svc.setPresence("c1", true);
  const skipped = await origNotify({
    kind: "turn",
    title: "T",
    body: "B",
    url: "/",
    tag: "t1",
  });
  assert.deepEqual(skipped, { sent: 0, skipped: "focused" });

  const forced = await origNotify({
    kind: "test",
    title: "T",
    body: "B",
    url: "/",
    tag: "t2",
    force: true,
  });
  assert.equal(forced.skipped, undefined);

  svc.setPresence("c1", false);
  const afterBlur = await origNotify({
    kind: "node",
    title: "N",
    body: "B",
    url: "/",
    tag: "n1",
  });
  assert.equal(afterBlur.skipped, undefined);
});

test("node watcher debounces flapping and notifies after two consecutive flips", async () => {
  const { svc, sent, setNodes } = make([{ id: "n1", name: "PC", online: true }]);
  await svc.pollNodesOnce(); // seed
  assert.equal(sent.length, 0);

  // Flip offline once: pending, no notification
  setNodes([{ id: "n1", name: "PC", online: false }]);
  await svc.pollNodesOnce();
  assert.equal(sent.length, 0);

  // Flaps back online: resets pending, no notification
  setNodes([{ id: "n1", name: "PC", online: true }]);
  await svc.pollNodesOnce();
  assert.equal(sent.length, 0);

  // Two consecutive offline polls -> fires notification once
  setNodes([{ id: "n1", name: "PC", online: false }]);
  await svc.pollNodesOnce();
  assert.equal(sent.length, 0);
  await svc.pollNodesOnce();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "node");
  assert.match(sent[0].title, /Node offline/);
});

test("isFcmUnregisteredResponse only flags invalid/unregistered tokens, not generic INVALID_ARGUMENT", () => {
  assert.equal(
    isFcmUnregisteredResponse(
      404,
      JSON.stringify({
        error: {
          code: 404,
          status: "NOT_FOUND",
          details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" }],
        },
      }),
    ),
    true,
  );
  assert.equal(
    isFcmUnregisteredResponse(
      400,
      JSON.stringify({
        error: {
          code: 400,
          message: "The registration token is not a valid FCM registration token",
          status: "INVALID_ARGUMENT",
        },
      }),
    ),
    true,
  );
  assert.equal(
    isFcmUnregisteredResponse(
      400,
      JSON.stringify({
        error: {
          code: 400,
          message: "Invalid data payload value",
          status: "INVALID_ARGUMENT",
          details: [{ errorCode: "INVALID_ARGUMENT" }],
        },
      }),
    ),
    false,
  );
});

test("turn_updated notifies with preview & per-turn tag, coalesces, and skips sub/queued/active", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notif-upd-"));
  const db = new DatabaseSync(":memory:");
  let sessionType = "main";
  let queued = false;
  let active = false;
  const sent = [];
  const svc = new NotificationService(db, {
    configDir: dir,
    repo: {
      getSession: () => ({ title: "Late Title", sessionType, nodeId: "n1" }),
      getSessionWithTurns: () => ({ turns: [] }),
    },
    sfClient: { listNodes: async () => ({ nodes: [] }) },
    loggerBus: { warn: () => {}, info: () => {} },
    hasQueuedMessages: () => queued,
    hasActiveTurn: () => active,
    turnUpdateCooldownMs: 15_000,
  });
  svc.notify = async (p) => (sent.push(p), { sent: 0 });

  const ev = {
    type: "turn_updated",
    sessionId: "s1",
    turnId: "t1",
    revision: 1,
    text: "**Bubble 3** xong rồi!",
    blocks: [],
    updatedAt: Date.now(),
  };
  svc.handleStudioEvent(ev);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, "Late Title");
  assert.equal(sent[0].body, "Bubble 3 xong rồi!");
  assert.equal(sent[0].tag, "turn-s1-t1");
  assert.equal(sent[0].url, "/node/n1?session=s1");

  // Coalesced within cooldown for same turnId
  svc.handleStudioEvent({ ...ev, revision: 2, text: "Update 2" });
  assert.equal(sent.length, 1);

  // Different turnId passes unless sub/queued/active
  sessionType = "sub";
  svc.handleStudioEvent({ ...ev, turnId: "t-sub" });
  sessionType = "main";
  queued = true;
  svc.handleStudioEvent({ ...ev, turnId: "t-q" });
  queued = false;
  active = true;
  svc.handleStudioEvent({ ...ev, turnId: "t-act" });
  assert.equal(sent.length, 1);
  active = false;
  svc.handleStudioEvent({ ...ev, turnId: "t2", text: "Bubble mới" });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].tag, "turn-s1-t2");
});

test("status approval_needed pushes force=true with per-approval dedup, ignores info status", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notif-appr-"));
  const db = new DatabaseSync(":memory:");
  const sent = [];
  const svc = new NotificationService(db, {
    configDir: dir,
    repo: {
      getSession: () => ({ title: "Đánh giá làm tiếp", sessionType: "main", nodeId: "vps-1" }),
      getSessionWithTurns: () => ({ turns: [] }),
    },
    sfClient: { listNodes: async () => ({ nodes: [] }) },
    loggerBus: { warn: () => {}, info: () => {} },
    hasQueuedMessages: () => false,
    approvalPushCooldownMs: 60_000,
  });
  svc.notify = async (p) => (sent.push(p), { sent: 0 });

  // Regular info status (with or without explicit kind) does NOT push
  svc.handleStudioEvent({
    type: "status",
    sessionId: "s-m",
    turnId: "t-m",
    message: "Đang gọi công cụ K Studio...",
  });
  svc.handleStudioEvent({
    type: "status",
    sessionId: "s-m",
    turnId: "t-m",
    kind: "info",
    message: "Muse đang chạy tác vụ nền...",
  });
  assert.equal(sent.length, 0);

  // First approval_needed pushes with force=true, title, body, url, tag
  const apprEv = {
    type: "status",
    sessionId: "s-m",
    turnId: "t-m",
    kind: "approval_needed",
    approvalKey: "in-abcd1234",
    message: "Muse đang chờ duyệt trên Chrome (VNC): Allow Muse to share information with realx.pro.vn? [Allow once / Deny]",
  };
  svc.handleStudioEvent(apprEv);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "turn");
  assert.equal(sent[0].force, true);
  assert.equal(sent[0].title, "Muse cần duyệt · Đánh giá làm tiếp");
  assert.match(sent[0].body, /Allow Muse to share information with realx\.pro\.vn\?/);
  assert.equal(sent[0].url, "/node/vps-1?session=s-m");
  assert.equal(sent[0].tag, "muse-approval-s-m-in-abcd1234");

  // Same (turnId, approvalKey) within cooldown is coalesced
  svc.handleStudioEvent({ ...apprEv });
  assert.equal(sent.length, 1);

  // Different approvalKey on same turn fires immediately
  svc.handleStudioEvent({
    ...apprEv,
    approvalKey: "in-efgh5678",
    message: "Muse đang chờ duyệt trên Chrome (VNC): Confirm deploy [Allow once / Deny]",
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].tag, "muse-approval-s-m-in-efgh5678");
});

