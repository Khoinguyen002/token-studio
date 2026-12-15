import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hono } from "hono";
import {
  decryptBytesPayload,
  decryptBytesWithKeyIv,
  decryptMqttInfo,
  deriveKey,
  encryptBytesWithKeyIv,
  hunonicSign,
  isGlobalPublicIpv4,
  signedQuery,
} from "../../dist/hunonic/crypto.js";
import {
  decodeMqttPackets,
  encodeConnect,
  encodePuback,
  encodePublish,
  encodeSubscribe,
} from "../../dist/hunonic/mqtt-ws.js";
import { HunonicService } from "../../dist/hunonic/service.js";
import { registerHunonicRoutes } from "../../dist/routes/hunonic.js";

test("hunonicSign and signedQuery match Python APK reference vectors", () => {
  assert.equal(
    hunonicSign({ token_id: "tok123", home_id: "", app_role: "1" }),
    "fd2e6767dfd5753d3f72b86a9c7a5997",
  );
  assert.equal(
    hunonicSign({ token_id: "tok123", home_id: "0", app_role: "1" }),
    "fd2e6767dfd5753d3f72b86a9c7a5997",
  );
  assert.equal(
    hunonicSign({ token_id: "tok123", home_id: " ", app_role: "1" }),
    "cd30684a242524fb6595632c8b86b385",
  );
  assert.equal(
    hunonicSign({ app_role: "1" }),
    "7679aa18d78df1b0689bec69eda5b04f",
  );
  assert.equal(
    hunonicSign({
      password: "abc",
      app_name: "hunonic",
      lang: "vi",
      is_pro_app: "0",
      phone: "0708529054",
      app_role: "1",
    }),
    "0870da3ac366a4d440326f584f9adef5",
  );

  const sq = signedQuery({ token_id: "tok123", home_id: "", app_role: "1", signature: "stale" });
  assert.deepEqual(Object.keys(sq), ["token_id", "home_id", "app_role", "signature"]);
  assert.equal(sq.signature, "fd2e6767dfd5753d3f72b86a9c7a5997");
});

test("AES key derivation, raw payload round-trip, and unpadded getInfoMqtt decryption", () => {
  const rootId = "HUN176656464558sdoor8N1";
  const { key, iv } = deriveKey(rootId);
  assert.equal(key.toString("hex"), "ecd20e534abe112ab81b1e7e3bbb1d2d");
  assert.equal(iv.toString("hex"), "30303030303030303030303030303030");

  const keyB64 = Buffer.from("0123456789abcdef").toString("base64");
  const ivB64 = Buffer.from("fedcba9876543210").toString("base64");
  const plain = JSON.stringify({ sdr: 1, u: 776845, src: 1 });
  const rawCipher = encryptBytesWithKeyIv(plain, keyB64, ivB64);
  assert.equal(rawCipher.length, 32);
  assert.equal(decryptBytesWithKeyIv(rawCipher, keyB64, ivB64), plain);

  const c2 = crypto.createCipheriv("aes-128-cbc", key, iv);
  const encRoot = Buffer.concat([c2.update('{"sdr":9,"pcn":45}', "utf8"), c2.final()]);
  assert.equal(decryptBytesPayload(encRoot, rootId), '{"sdr":9,"pcn":45}');

  // Synthesize getInfoMqtt.php format:
  // Block 0 (16 bytes junk plaintext) + blocks 1..N (JSON broker entries), unpadded/raw CBC where iv = enc[12:28]
  assert.equal(isGlobalPublicIpv4("103.109.43.24"), true);
  assert.equal(isGlobalPublicIpv4("192.168.1.211"), false);
  assert.equal(isGlobalPublicIpv4("127.0.0.1"), false);

  const fakeIv = Buffer.from("ABCDEFGHIJKLMNOP", "ascii");
  const brokerText =
    '{"server":"103.109.43.24","port":"1883","user":"u1","pass":"p1"},' +
    '{"server":"192.168.1.50","port":"1883","user":"lan","pass":"bad"}';
  const paddedLen = Math.ceil(brokerText.length / 16) * 16;
  const ptRest = Buffer.from(brokerText.padEnd(paddedLen, " "), "latin1");
  // Encrypt ptRest starting from a known block1 (with enc[12:28] == fakeIv)
  // Block 0 ciphertext is chosen so bytes 12..15 match fakeIv[0..3], and block 1 starts with fakeIv[4..15]
  // Wait: in getInfoMqtt, iv = enc[12:28] is passed to AES-CBC decrypt of ALL blocks [0..N],
  // meaning block 0 decrypts to garbage and block 1..N decrypt using prev ciphertext block [i-1] as IV!
  const fakeBlock0 = Buffer.concat([Buffer.alloc(12, 0x11), Buffer.alloc(4, 0x22)]);
  const cbcEnc = crypto.createCipheriv("aes-128-cbc", key, fakeBlock0);
  cbcEnc.setAutoPadding(false);
  const cipherRest = Buffer.concat([cbcEnc.update(ptRest), cbcEnc.final()]);
  const fullEnc = Buffer.concat([fakeBlock0, cipherRest]);
  const parsedBrokers = decryptMqttInfo(fullEnc.toString("base64"), rootId);
  assert.deepEqual(parsedBrokers, [
    { host: "103.109.43.24", tcpPort: 1883, user: "u1", pass: "p1" },
  ]);
});

test("MQTT 3.1.1 packet encoders and streaming decoder handle fragmentation and coalescing", () => {
  const conn = encodeConnect({
    clientId: "kstudio-test",
    username: "bestbug",
    password: "secret",
    keepAliveSec: 60,
  });
  assert.equal(conn[0], 0x10);

  const sub = encodeSubscribe(7, [{ topic: "u/1/door/ok", qos: 1 }]);
  assert.equal(sub[0], 0x82);

  const longPayload = Buffer.alloc(200, 0xab);
  const pub = encodePublish({
    topic: "u/1/door/ok",
    payload: longPayload,
    qos: 1,
    packetId: 42,
  });
  const puback = encodePuback(42);

  // Coalesce CONNACK + PUB + PUBACK and split mid-packet
  const connack = Buffer.from([0x20, 0x02, 0x00, 0x00]);
  const stream = Buffer.concat([connack, pub, puback]);
  const part1 = stream.subarray(0, 15);
  const part2 = stream.subarray(15);

  const d1 = decodeMqttPackets(part1);
  assert.equal(d1.packets.length, 1);
  assert.equal(d1.packets[0]?.type, "connack");

  const d2 = decodeMqttPackets(Buffer.concat([d1.remainder, part2]));
  assert.equal(d2.remainder.length, 0);
  assert.equal(d2.packets.length, 2);
  assert.equal(d2.packets[0]?.type, "publish");
  if (d2.packets[0]?.type === "publish") {
    assert.equal(d2.packets[0].topic, "u/1/door/ok");
    assert.equal(d2.packets[0].packetId, 42);
    assert.equal(d2.packets[0].payload.equals(longPayload), true);
  }
  assert.deepEqual(d2.packets[1], { type: "puback", packetId: 42 });
});

function createMockHunonicEnv(opts = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hunonic-svc-test-"));
  const keyB64 = Buffer.from("1111222233334444").toString("base64");
  const ivB64 = Buffer.from("5555666677778888").toString("base64");
  const topicSub = "u/779109/HUN176656464558sdoor8N1/1769941605";
  const topicPub = `${topicSub}/ok`;

  let kickApi = false;
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes("user/login")) {
      return new Response(
        JSON.stringify({
          status: true,
          data: { token_id: "secret-tok-1234567890", id: "776845", name: "Khoi Sub" },
        }),
        { status: 200 },
      );
    }
    if (u.includes("home/list")) {
      if (kickApi) {
        return new Response(
          JSON.stringify({ status: false, error_code: 40, message: "Kicked on other phone" }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          status: true,
          data: [{ id: "817980", name: "Nha cua Khoi", user_id: "776845", user_name: "Khoi Sub", phone: "0708529054" }],
        }),
        { status: 200 },
      );
    }
    if (u.includes("device/listDeviceByHome")) {
      if (kickApi) {
        return new Response(
          JSON.stringify({ status: false, error_code: 40, message: "Kicked on other phone" }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          status: true,
          data: [
            {
              id: "817980",
              name: "Nha cua Khoi",
              rooms: [
                {
                  id: "1133438",
                  name: "Khach",
                  devices: [
                    {
                      id: "3153091",
                      root_id: "HUN176656464558sdoor8N1",
                      root_type: "sdoor8",
                      name: "Cua cuon",
                      version: "251030",
                      topicsub: topicSub,
                      topicpub: topicPub,
                      key: keyB64,
                      iv: ivB64,
                      block_control: "0",
                      data_extra: { openPcn1: { "776845_pcn_open": { num: 40, isEnable: true } } },
                    },
                  ],
                },
              ],
            },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ data: "" }), { status: 200 });
  };

  const fakeBrokers = new Map();
  const publishedCalls = [];
  const failingHosts = new Set();
  const svc = new HunonicService({
    configDir: tmpDir,
    fetchImpl: fakeFetch,
    onDoorOpened: opts.onDoorOpened,
    createMqttClient: (clientOpts) => {
      const client = {
        opts: clientOpts,
        connected: false,
        disposed: false,
        start() {
          this.connected = true;
          clientOpts.onStatusChange({
            host: clientOpts.host,
            port: clientOpts.port,
            connected: true,
            subscribed: true,
            lastMessageAt: null,
            lastError: null,
          });
        },
        dispose() {
          this.disposed = true;
          this.connected = false;
        },
        isConnected() {
          return this.connected && !this.disposed;
        },
        getState() {
          return {
            host: clientOpts.host,
            port: clientOpts.port,
            connected: this.connected,
            subscribed: this.connected,
            lastMessageAt: null,
            lastError: null,
          };
        },
        setTopics() {},
        async publish(topic, payload) {
          if (failingHosts.has(clientOpts.host)) {
            return false;
          }
          publishedCalls.push({ host: clientOpts.host, topic, payload });
          return true;
        },
        injectMessage(topic, plainJson, retain = false) {
          const buf = encryptBytesWithKeyIv(plainJson, keyB64, ivB64);
          clientOpts.onMessage(clientOpts.host, topic, buf, retain);
        },
      };
      fakeBrokers.set(clientOpts.host, client);
      return client;
    },
  });

  return {
    tmpDir,
    keyB64,
    ivB64,
    topicSub,
    topicPub,
    fakeBrokers,
    publishedCalls,
    failingHosts,
    setKickApi: (v) => {
      kickApi = v;
    },
    svc,
  };
}

test("HunonicService login, command encoding, timed auto-stop cancellation, dedup, and redaction", async () => {
  const {
    tmpDir,
    keyB64,
    ivB64,
    topicSub,
    topicPub,
    fakeBrokers,
    publishedCalls,
    failingHosts,
    setKickApi,
    svc,
  } = createMockHunonicEnv();

  try {
    const snap = await svc.login({ mode: "password", phone: "0708529054", password: "pw" }, "tester");
    assert.equal(snap.configured, true);
    assert.equal(snap.connected, true);
    assert.equal(snap.doors.length, 1);
    assert.equal(snap.doors[0]?.online, true);
    assert.equal(snap.doors[0]?.presetPercent, 40);
    assert.equal(snap.account?.phoneMasked, "070***9054");

    // Snapshot never leaks key/iv/token/topicsub
    const snapJson = JSON.stringify(snap);
    assert.equal(snapJson.includes(keyB64), false);
    assert.equal(snapJson.includes(ivB64), false);
    assert.equal(snapJson.includes("secret-tok-1234567890"), false);
    assert.equal(snapJson.includes(topicSub), false);

    // Secrets are exposed strictly via redaction hook
    const secrets = svc.getSecretsForRedaction();
    assert.equal(secrets.includes("secret-tok-1234567890"), true);
    assert.equal(secrets.includes(keyB64), true);
    assert.equal(secrets.includes(ivB64), true);

    // Percent command uses APK v4.0.33 sdr=20 and publishes to primary broker only
    const pctRes = await svc.sendDoorCommand("3153091", { action: "percent", percent: 40 }, "tester");
    assert.equal(pctRes.publishedBrokers, 1);
    assert.equal(publishedCalls.length, 1);
    assert.equal(publishedCalls[0]?.host, "103.109.43.24");
    assert.equal(publishedCalls[0]?.topic, topicSub);
    assert.equal(
      decryptBytesWithKeyIv(publishedCalls[0].payload, keyB64, ivB64),
      '{"sdr":20,"u":776845,"pcn":40}',
    );

    // open_timed sets activeTimedStopAt; if primary fails, failover publishes once to backup
    const timedRes = await svc.sendDoorCommand(
      "3153091",
      { action: "open_timed", durationSec: 15 },
      "tester",
    );
    assert.ok(timedRes.snapshot.doors[0]?.activeTimedStopAt);
    failingHosts.add("103.109.43.24");
    const stopRes = await svc.sendDoorCommand("3153091", { action: "stop" }, "tester");
    assert.equal(stopRes.publishedBrokers, 1);
    assert.equal(stopRes.snapshot.doors[0]?.activeTimedStopAt, null);
    assert.equal(publishedCalls.at(-1)?.host, "123.30.48.196");
    failingHosts.clear();

    // Dual-broker telemetry deduplication within 600ms + ACK coalescing within 3.5s
    const [b1, b2] = Array.from(fakeBrokers.values());
    assert.ok(b1 && b2);
    b1.injectMessage(topicPub, '{"sdr":9,"u":0,"stt":1,"pcn":100,"pcnslot":101}');
    b2.injectMessage(topicPub, '{"sdr":9,"u":0,"stt":1,"pcn":100,"pcnslot":101}');
    const afterTel = svc.getSnapshot();
    assert.equal(afterTel.doors[0]?.position, 100);
    assert.equal(afterTel.doors[0]?.motion, "stopped");
    const fullOpenEvents = afterTel.history.filter((h) => h.summary.includes("100%"));
    assert.equal(fullOpenEvents.length, 1);

    // Slightly different sdr=2 ACKs within 3.5s still coalesce to 1 history row
    b1.injectMessage(topicPub, '{"sdr":2,"u":776845,"src":1,"o":0}');
    b1.injectMessage(topicPub, '{"sdr":2,"u":776845,"src":1,"o":1}');
    const closeAckEvents = svc
      .getSnapshot()
      .history.filter((h) => h.summary === "Thiết bị xác nhận: Đang đóng cửa");
    assert.equal(closeAckEvents.length, 1);

    // Retained message ignored
    b1.injectMessage(topicPub, '{"sdr":9,"u":0,"stt":2,"pcn":0}', true);
    assert.equal(svc.getSnapshot().doors[0]?.position, 100);

    // Error 40 keeps cached door + connected MQTT
    setKickApi(true);
    const kickedSnap = await svc.refresh("tester");
    assert.equal(kickedSnap.apiStatus, "session_kicked");
    assert.equal(kickedSnap.connected, true);
    assert.equal(kickedSnap.doors.length, 1);

    // Disconnecting all brokers drops connected & door.online to false even after prior telemetry
    b1.opts.onStatusChange({ ...b1.getState(), connected: false, subscribed: false });
    b2.opts.onStatusChange({ ...b2.getState(), connected: false, subscribed: false });
    const disconnectedSnap = svc.getSnapshot();
    assert.equal(disconnectedSnap.connected, false);
    assert.equal(disconnectedSnap.doors[0]?.online, false);

    // Logout clears state & file
    const loggedOut = await svc.logout("tester");
    assert.equal(loggedOut.configured, false);
    assert.equal(loggedOut.doors.length, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, "hunonic-session.json")), false);
  } finally {
    svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("HunonicService onDoorOpened fires once per cycle, distinguishes kstudio vs external, ignores query/closing/retain, and resets at 0%", async () => {
  const kEvents = [];
  const kEnv = createMockHunonicEnv({ onDoorOpened: (ev) => kEvents.push(ev) });
  const extEvents = [];
  const extEnv = createMockHunonicEnv({ onDoorOpened: (ev) => extEvents.push(ev) });

  try {
    // 1) K Studio open -> notifies once despite subsequent progress/100% ticks
    await kEnv.svc.login({ mode: "password", phone: "0708529054", password: "pw" }, "tester");
    const kb1 = Array.from(kEnv.fakeBrokers.values())[0];
    assert.ok(kb1);

    await kEnv.svc.sendDoorCommand("3153091", { action: "open" }, "nguyenvkhoi@example.com");
    kb1.injectMessage(kEnv.topicPub, '{"sdr":1,"u":776845,"src":1}');
    kb1.injectMessage(kEnv.topicPub, '{"sdr":9,"u":0,"stt":1,"pcn":15}');
    kb1.injectMessage(kEnv.topicPub, '{"sdr":9,"u":0,"stt":1,"pcn":100}');
    assert.equal(kEvents.length, 1);
    assert.equal(kEvents[0].source, "kstudio");
    assert.equal(kEvents[0].actor, "nguyenvkhoi@example.com");
    assert.equal(kEvents[0].trigger, "open");
    assert.equal(kEvents[0].deviceId, "3153091");

    // 2) Manual query while open -> ignored
    await kEnv.svc.sendDoorCommand("3153091", { action: "query" }, "nguyenvkhoi@example.com");
    kb1.injectMessage(kEnv.topicPub, '{"sdr":9,"u":0,"stt":1,"pcn":100}');
    assert.equal(kEvents.length, 1);

    // 3) Closing percent + reaching 0% -> ignored, and resets cycle
    await kEnv.svc.sendDoorCommand("3153091", { action: "percent", percent: 20 }, "nguyenvkhoi@example.com");
    kb1.injectMessage(kEnv.topicPub, '{"sdr":20,"u":776845,"pcn":20}');
    kb1.injectMessage(kEnv.topicPub, '{"sdr":9,"u":0,"stt":2,"pcn":0}');
    assert.equal(kEvents.length, 1);
    assert.equal(kEnv.svc.getSnapshot().doors[0]?.position, 0);

    // 4) Retained message after 0% -> ignored
    kb1.injectMessage(kEnv.topicPub, '{"sdr":1,"u":776845,"src":1}', true);
    assert.equal(kEvents.length, 1);

    // 5) Opening percent from 0% after reset -> fires once with trigger="percent"
    await kEnv.svc.sendDoorCommand("3153091", { action: "percent", percent: 40 }, "khoi@example.com");
    kb1.injectMessage(kEnv.topicPub, '{"sdr":20,"u":776845,"pcn":40}');
    kb1.injectMessage(kEnv.topicPub, '{"sdr":9,"u":0,"stt":1,"pcn":25}');
    assert.equal(kEvents.length, 2);
    assert.equal(kEvents[1].source, "kstudio");
    assert.equal(kEvents[1].actor, "khoi@example.com");
    assert.equal(kEvents[1].trigger, "percent");
    assert.equal(kEvents[1].targetPercent, 40);

    // 6) External opening telemetry (no recent K Studio open command) -> external + suppressed repeat
    await extEnv.svc.login({ mode: "password", phone: "0708529054", password: "pw" }, "tester");
    const eb1 = Array.from(extEnv.fakeBrokers.values())[0];
    assert.ok(eb1);
    eb1.injectMessage(extEnv.topicPub, '{"sdr":9,"u":0,"stt":0,"pcn":0}');
    assert.equal(extEvents.length, 0);

    eb1.injectMessage(extEnv.topicPub, '{"sdr":9,"u":0,"stt":1,"pcn":12}');
    eb1.injectMessage(extEnv.topicPub, '{"sdr":9,"u":0,"stt":1,"pcn":35}');
    assert.equal(extEvents.length, 1);
    assert.equal(extEvents[0].source, "external");
    assert.equal(extEvents[0].actor, null);
    assert.equal(extEvents[0].trigger, "telemetry");
    assert.equal(extEvents[0].position, 12);

    // Reset at 0% then retained message ignored
    eb1.injectMessage(extEnv.topicPub, '{"sdr":9,"u":0,"stt":2,"pcn":0}');
    eb1.injectMessage(extEnv.topicPub, '{"sdr":1,"u":0,"src":1}', true);
    assert.equal(extEvents.length, 1);
  } finally {
    kEnv.svc.dispose();
    extEnv.svc.dispose();
    fs.rmSync(kEnv.tmpDir, { recursive: true, force: true });
    fs.rmSync(extEnv.tmpDir, { recursive: true, force: true });
  }
});

test("registerHunonicRoutes validates payloads and delegates to HunonicService", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hunonic-route-test-"));
  const svc = new HunonicService({ configDir: tmpDir });
  const app = new Hono();
  registerHunonicRoutes(app, { hunonicService: svc });

  try {
    const statusRes = await app.request("/api/hunonic/status");
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.snapshot.configured, false);
    assert.equal(statusBody.snapshot.apiStatus, "unconfigured");

    const badLogin = await app.request("/api/hunonic/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "token", tokenId: "short" }),
    });
    assert.equal(badLogin.status, 400);

    const badPercent = await app.request("/api/hunonic/doors/3153091/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "percent" }),
    });
    assert.equal(badPercent.status, 400);
  } finally {
    svc.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
