// node --experimental-strip-types --test apps/web/src/lib/sendTrace.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { createSendTracer } from "./sendTrace.ts";

test("slow upload, server ack and duplicate events", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const logs = [];
  const tracer = createSendTracer((log) => logs.push(log));
  const send = tracer.start("__draft__", [{ size: 123, name: "private.png" }]);
  send.stage("session_start");
  now = 100;
  send.created("session");
  send.stage("upload_start");
  now = 3000;
  t.mock.timers.tick(3000);
  assert.equal(logs[0].data.stage, "upload_start");
  now = 15000;
  t.mock.timers.tick(12000);
  send.stage("upload_done");
  send.sent();
  tracer.ack("unrelated", "other");
  now += 80;
  tracer.ack(send.traceId, "turn");
  tracer.ack(send.traceId, "turn");
  t.mock.timers.tick(120000);
  assert.deepEqual(logs.map(l => l.event), ["send.slow", "send.stuck", "send.ack"]);
  const ack = logs[2];
  assert.equal(ack.sessionId, "session");
  assert.equal(ack.turnId, "turn");
  assert.equal(ack.data.uploadMs, 14900);
  assert.equal(ack.data.wsAckMs, 80);
  assert.equal(ack.data.totalMs, 15080);
  assert.equal(ack.data.fileBytes, 123);
  assert.ok(!JSON.stringify(logs).includes("private.png"));
});

test("queue, failure and missing acknowledgement are distinct", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const logs = [];
  const tracer = createSendTracer((log) => logs.push(log));
  const queued = tracer.start("s", []);
  queued.stage("queue_start");
  queued.finish("queued");
  tracer.start("s", []).finish("failed");
  const lost = tracer.start("s", []);
  lost.sent();
  t.mock.timers.tick(120000);
  tracer.ack(lost.traceId, "late");
  assert.deepEqual(logs.map(l => l.event), [
    "send.queued", "send.failed", "send.slow", "send.stuck", "send.unconfirmed",
  ]);
});
