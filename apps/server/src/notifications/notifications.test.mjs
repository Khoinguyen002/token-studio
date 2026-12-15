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

test("handleHunonicDoorOpened emits forced door alert and respects device door pref", async () => {
  const { svc, origNotify, sent } = make();

  svc.handleHunonicDoorOpened({
    deviceId: "door-1",
    deviceName: "Cửa cuốn",
    trigger: "open",
    position: 0,
    targetPercent: null,
    source: "kstudio",
    actor: "khoi@example.com",
    ts: 1000,
  });

  svc.handleHunonicDoorOpened({
    deviceId: "door-1",
    deviceName: "Cửa cuốn",
    trigger: "telemetry",
    position: 15,
    targetPercent: null,
    source: "external",
    actor: null,
    ts: 2000,
  });

  assert.equal(sent.length, 2);
  assert.equal(sent[0].kind, "door");
  assert.equal(sent[0].url, "/smart-home");
  assert.equal(sent[0].tag, "hunonic-door-door-1");
  assert.equal(sent[0].force, true);
  assert.equal(sent[0].title, "Cửa cuốn đang mở");
  assert.match(sent[0].body, /Mở từ K Studio \(khoi@example\.com\)/);

  assert.equal(sent[1].kind, "door");
  assert.equal(sent[1].force, true);
  assert.match(sent[1].body, /bên ngoài/);
  assert.match(sent[1].body, /15%/);

  const ep = "door-fcm-token-".repeat(3);
  svc.upsertDevice({ kind: "fcm", endpoint: ep });
  assert.equal(svc.listDevices()[0].prefs.door, true);

  // Even when a client is focused, force:true bypasses focus suppression, while prefs.door=false filters delivery
  assert.ok(svc.updatePrefs(ep, { door: false }));
  assert.equal(svc.listDevices()[0].prefs.door, false);
  svc.setPresence("c1", true);
  const res = await origNotify(sent[0]);
  assert.deepEqual(res, { sent: 0 });
});
