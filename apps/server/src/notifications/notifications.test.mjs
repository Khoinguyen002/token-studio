import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { NotificationService, extractClientIp } from "../../dist/notifications/service.js";

function make() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "notif-"));
  const db = new DatabaseSync(":memory:");
  const warns = [];
  const svc = new NotificationService(db, {
    configDir: dir,
    repo: { getSession: () => ({ title: "T" }) },
    sfClient: { listNodes: async () => ({ nodes: [] }) },
    loggerBus: { warn: (...a) => warns.push(a) },
    hasQueuedMessages: () => false,
  });
  const sent = [];
  svc.notify = async (p) => (sent.push(p), { sent: 0 });
  return { svc, sent, warns };
}

test("extractClientIp prefers cf-connecting-ip", () => {
  const h = { "cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9" };
  assert.equal(extractClientIp((n) => h[n]), "1.2.3.4");
});

test("first IP is baseline, new IP alerts, repeat is silent", () => {
  const { svc, sent } = make();
  svc.recordAccess("a@x.com", "1.1.1.1", "ua", "VN");
  assert.equal(sent.length, 0);
  svc.recordAccess("a@x.com", "1.1.1.1", "ua", "VN");
  assert.equal(sent.length, 0);
  svc.recordAccess("a@x.com", "2.2.2.2", "ua", "US");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "ip");
  assert.equal(sent[0].force, true);
  assert.equal(svc.listAccessIps().length, 2);
});

test("turn_done notifies, aborted does not", () => {
  const { svc, sent } = make();
  svc.handleStudioEvent({ type: "turn_done", sessionId: "s", turnId: "t", status: "completed", durationMs: 1 });
  svc.handleStudioEvent({ type: "turn_done", sessionId: "s", turnId: "t", status: "aborted", durationMs: 1 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, "/");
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

test("unverified IP re-alerts after cooldown, verify silences it", () => {
  const { svc, sent } = make();
  svc.recordAccess("a@x.com", "1.1.1.1", "ua", "VN");
  svc.recordAccess("a@x.com", "2.2.2.2", "ua", "US");
  assert.equal(sent.length, 1);
  assert.equal(svc.listAccessIps().find((r) => r.ip === "1.1.1.1").verified, true);
  assert.equal(svc.listAccessIps().find((r) => r.ip === "2.2.2.2").verified, false);
  const realNow = Date.now;
  Date.now = () => realNow() + 7 * 3600_000;
  svc.recordAccess("a@x.com", "2.2.2.2", "ua", "US");
  assert.equal(sent.length, 2);
  assert.ok(svc.verifyIp("a@x.com", "2.2.2.2"));
  Date.now = () => realNow() + 20 * 3600_000;
  svc.recordAccess("a@x.com", "2.2.2.2", "ua", "US");
  Date.now = realNow;
  assert.equal(sent.length, 2);
});
