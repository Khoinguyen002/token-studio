import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import {
  CameraGatewayService,
  isValidCameraId,
  isValidPtzToken,
  validateLoopbackGatewayUrl,
} from "../../dist/cameras/service.js";
import { registerCameraRoutes } from "../../dist/routes/cameras.js";

test("isValidCameraId and isValidPtzToken accept safe keys and reject unsafe inputs", () => {
  assert.equal(isValidCameraId("hanet_door"), true);
  assert.equal(isValidCameraId("tapo_door"), true);
  assert.equal(isValidCameraId("cam-01_main"), true);
  assert.equal(isValidCameraId("a".repeat(64)), true);

  assert.equal(isValidCameraId(""), false);
  assert.equal(isValidCameraId("../etc"), false);
  assert.equal(isValidCameraId("hanet_door?foo=bar"), false);
  assert.equal(isValidCameraId("a".repeat(65)), false);
  assert.equal(isValidCameraId("cam/sub"), false);

  assert.equal(isValidPtzToken("1"), true);
  assert.equal(isValidPtzToken("preset_01-home"), true);
  assert.equal(isValidPtzToken("a".repeat(32)), true);
  assert.equal(isValidPtzToken(""), false);
  assert.equal(isValidPtzToken("a".repeat(33)), false);
  assert.equal(isValidPtzToken("../bad"), false);
  assert.equal(isValidPtzToken("<xml>"), false);
});

test("validateLoopbackGatewayUrl enforces loopback-only HTTP(S) endpoints", () => {
  assert.equal(validateLoopbackGatewayUrl("http://127.0.0.1:1984/"), "http://127.0.0.1:1984");
  assert.equal(validateLoopbackGatewayUrl("http://localhost:1984"), "http://localhost:1984");
  assert.equal(validateLoopbackGatewayUrl("https://[::1]:1984"), "https://[::1]:1984");

  assert.throws(() => validateLoopbackGatewayUrl("http://192.168.1.96:554"));
  assert.throws(() => validateLoopbackGatewayUrl("http://example.com:1984"));
  assert.throws(() => validateLoopbackGatewayUrl("ws://127.0.0.1:1984"));
  assert.throws(() => validateLoopbackGatewayUrl("http://user:pass@127.0.0.1:1984"));
});

test("CameraGatewayService.getStatus strips RTSP URLs/credentials and builds safe WS URL", async () => {
  const svc = new CameraGatewayService({
    gatewayUrl: "http://127.0.0.1:1984",
    fetchImpl: async (url) => {
      if (String(url).endsWith("/api/ptz/cameras")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        JSON.stringify({
          hanet_door: {
            producers: [
              {
                url: "rtsp://192.168.1.96:554/user:khoi;pwd:123",
                medias: [
                  "video, recvonly, H265",
                  "audio, recvonly, MPEG4-GENERIC/44100/2 AAC",
                ],
              },
            ],
            consumers: [{ id: 1 }, { id: 2 }],
          },
          "../bad": {
            producers: [{ url: "rtsp://192.168.1.96:554/secret" }],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  const status = await svc.getStatus();
  assert.equal(status.available, true);
  assert.equal(status.gatewayError, null);
  assert.equal(status.cameras.length, 1);
  assert.deepEqual(status.cameras[0], {
    id: "hanet_door",
    name: "Camera Cửa cuốn (Hanet)",
    online: true,
    activeViewers: 2,
    codecs: ["H265", "AAC"],
    ptz: false,
  });

  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes("rtsp"), false);
  assert.equal(serialized.includes("khoi"), false);
  assert.equal(serialized.includes("123"), false);
  assert.equal(serialized.includes("192.168.1.96"), false);

  assert.equal(svc.getStreamWsUrl("hanet_door"), "ws://127.0.0.1:1984/api/ws?src=hanet_door");
  assert.throws(() => svc.getStreamWsUrl("../bad"));
});

test("CameraGatewayService populates Tapo C222 label, ptz flag, and supports STUDIO_CAMERA_LABELS", async () => {
  const prev = process.env.STUDIO_CAMERA_LABELS;
  process.env.STUDIO_CAMERA_LABELS = JSON.stringify({
    custom_cam: "Phòng khách",
    "../evil": "Bad",
  });
  try {
    const svc = new CameraGatewayService({
      fetchImpl: async (url) => {
        if (String(url).endsWith("/api/ptz/cameras")) {
          return new Response(
            JSON.stringify({ tapo_door: { supported: true, maxPresets: 8 } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            tapo_door: {
              producers: [
                {
                  url: "rtsp://secret_user:secret_pass@192.168.101.60:554/stream1",
                  medias: ["video, recvonly, H265", "audio, recvonly, PCMA/8000"],
                },
              ],
              consumers: [],
            },
            custom_cam: {
              producers: [{ medias: ["video, recvonly, H264"] }],
              consumers: [],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    const status = await svc.getStatus();
    assert.deepEqual(status.cameras, [
      {
        id: "tapo_door",
        name: "Camera Cửa cuốn (Tapo C222)",
        online: true,
        activeViewers: 0,
        codecs: ["H265", "PCMA"],
        ptz: true,
      },
      {
        id: "custom_cam",
        name: "Phòng khách",
        online: true,
        activeViewers: 0,
        codecs: ["H264"],
        ptz: false,
      },
    ]);
    assert.equal(JSON.stringify(status).includes("secret_pass"), false);
  } finally {
    if (prev === undefined) delete process.env.STUDIO_CAMERA_LABELS;
    else process.env.STUDIO_CAMERA_LABELS = prev;
  }
});

test("CameraGatewayService.getStatus handles gateway offline errors and route delegates cleanly", async () => {
  const svc = new CameraGatewayService({
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });

  const offlineStatus = await svc.getStatus();
  assert.deepEqual(offlineStatus, {
    available: false,
    gatewayError: "Không kết nối được camera gateway (tvbox)",
    cameras: [],
  });

  const app = new Hono();
  registerCameraRoutes(app, { cameraService: svc });
  const res = await app.request("/api/cameras");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, offlineStatus);
});

test("PTZ routes validate payloads, forward commands, and propagate cooldown 429", async () => {
  const calls = [];
  let moveStatus = 200;
  const svc = new CameraGatewayService({
    gatewayUrl: "http://127.0.0.1:1984",
    fetchImpl: async (url, init) => {
      const u = String(url);
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method: init?.method ?? "GET", url: u, body: parsedBody });

      if (u.endsWith("/api/ptz/tapo_door/status")) {
        return new Response(
          JSON.stringify({
            supported: true,
            position: { x: 0.25, y: -0.1 },
            presets: [{ token: "1", name: "Cửa chính" }],
            maxPresets: 8,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.endsWith("/api/ptz/tapo_door/move")) {
        if (moveStatus === 429) {
          return new Response(
            JSON.stringify({ error: "Thao tác xoay quá nhanh, chờ chút..." }),
            { status: 429, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ ok: true, position: { x: 0.35, y: -0.1 } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.endsWith("/api/ptz/tapo_door/preset/goto")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.endsWith("/api/ptz/tapo_door/preset/save")) {
        return new Response(
          JSON.stringify({
            ok: true,
            presets: [
              { token: "1", name: "Cửa chính" },
              { token: "2", name: "Bàn làm việc" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.endsWith("/api/ptz/tapo_door/preset/delete")) {
        return new Response(
          JSON.stringify({
            ok: true,
            presets: [{ token: "1", name: "Cửa chính" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    },
  });

  const app = new Hono();
  registerCameraRoutes(app, { cameraService: svc });

  // Invalid cameraId
  assert.equal((await app.request("/api/cameras/bad!id/ptz")).status, 400);

  // Get PTZ status
  const statusRes = await app.request("/api/cameras/tapo_door/ptz");
  assert.equal(statusRes.status, 200);
  assert.deepEqual(await statusRes.json(), {
    supported: true,
    position: { x: 0.25, y: -0.1 },
    presets: [{ token: "1", name: "Cửa chính" }],
    maxPresets: 8,
  });

  // Invalid move payloads
  const badDir = await app.request("/api/cameras/tapo_door/ptz/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ direction: "diagonal" }),
  });
  assert.equal(badDir.status, 400);

  const badStep = await app.request("/api/cameras/tapo_door/ptz/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ direction: "left", step: 0.9 }),
  });
  assert.equal(badStep.status, 400);

  // Valid moves
  const moveRes = await app.request("/api/cameras/tapo_door/ptz/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ direction: "right", step: 0.12 }),
  });
  assert.equal(moveRes.status, 200);
  assert.deepEqual(await moveRes.json(), { ok: true, position: { x: 0.35, y: -0.1 } });

  const stopRes = await app.request("/api/cameras/tapo_door/ptz/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "stop" }),
  });
  assert.equal(stopRes.status, 200);

  const centerRes = await app.request("/api/cameras/tapo_door/ptz/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "center" }),
  });
  assert.equal(centerRes.status, 200);

  // Propagate 429 cooldown
  moveStatus = 429;
  const cdRes = await app.request("/api/cameras/tapo_door/ptz/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ direction: "up" }),
  });
  assert.equal(cdRes.status, 429);
  moveStatus = 200;

  // Preset validation & actions
  const badGoto = await app.request("/api/cameras/tapo_door/ptz/presets/goto", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "../x" }),
  });
  assert.equal(badGoto.status, 400);

  const badSave = await app.request("/api/cameras/tapo_door/ptz/presets/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "   " }),
  });
  assert.equal(badSave.status, 400);

  const badSaveLong = await app.request("/api/cameras/tapo_door/ptz/presets/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "x".repeat(25) }),
  });
  assert.equal(badSaveLong.status, 400);

  const gotoRes = await app.request("/api/cameras/tapo_door/ptz/presets/goto", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "1" }),
  });
  assert.equal(gotoRes.status, 200);

  const saveRes = await app.request("/api/cameras/tapo_door/ptz/presets/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "  Bàn làm việc  " }),
  });
  assert.equal(saveRes.status, 200);
  assert.equal((await saveRes.json()).presets.length, 2);

  const delRes = await app.request("/api/cameras/tapo_door/ptz/presets/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token: "2" }),
  });
  assert.equal(delRes.status, 200);
  assert.equal((await delRes.json()).presets.length, 1);

  assert.equal(calls.length, 8);
});

test("PTZ routes reject mixed/extra fields and out-of-range steps, and propagate 400/503", async () => {
  const forwarded = [];
  let forcedStatus = 200;
  let forcedBody = { ok: true, position: null };
  const svc = new CameraGatewayService({
    gatewayUrl: "http://127.0.0.1:1984",
    fetchImpl: async (url, init) => {
      forwarded.push({ url: String(url), init });
      return new Response(JSON.stringify(forcedBody), {
        status: forcedStatus,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const app = new Hono();
  registerCameraRoutes(app, { cameraService: svc });

  const mixed = await app.request("/api/cameras/tapo_door/ptz/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ direction: "left", action: "stop" }),
  });
  assert.equal(mixed.status, 400);

  const extraStop = await app.request("/api/cameras/tapo_door/ptz/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "stop", extra: true }),
  });
  assert.equal(extraStop.status, 400);

  const extraSave = await app.request("/api/cameras/tapo_door/ptz/presets/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Test", extra: 1 }),
  });
  assert.equal(extraSave.status, 400);

  const stepLow = await app.request("/api/cameras/tapo_door/ptz/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ direction: "up", step: 0.01 }),
  });
  assert.equal(stepLow.status, 400);

  const stepHigh = await app.request("/api/cameras/tapo_door/ptz/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ direction: "down", step: 0.9 }),
  });
  assert.equal(stepHigh.status, 400);

  assert.equal(forwarded.length, 0);

  forcedStatus = 503;
  forcedBody = { error: "Camera đang tạm ngưng xác thực (30s) để tránh bị khóa." };
  const breakerRes = await app.request("/api/cameras/tapo_door/ptz/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ direction: "left", step: 0.1 }),
  });
  assert.equal(breakerRes.status, 503);
  assert.deepEqual(await breakerRes.json(), forcedBody);
  assert.equal(forwarded[0].init?.redirect, "error");

  forcedStatus = 400;
  forcedBody = { error: "Backend Tapo không hỗ trợ ghi đè góc lưu sẵn; hãy xóa góc cũ rồi lưu góc mới." };
  const overwriteRes = await app.request("/api/cameras/tapo_door/ptz/presets/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Cửa", token: "1" }),
  });
  assert.equal(overwriteRes.status, 400);
  assert.deepEqual(await overwriteRes.json(), forcedBody);
});
