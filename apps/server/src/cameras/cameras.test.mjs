import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import {
  CameraGatewayService,
  isValidCameraId,
  validateLoopbackGatewayUrl,
} from "../../dist/cameras/service.js";
import { registerCameraRoutes } from "../../dist/routes/cameras.js";

test("isValidCameraId accepts safe stream keys and rejects unsafe inputs", () => {
  assert.equal(isValidCameraId("hanet_door"), true);
  assert.equal(isValidCameraId("cam-01_main"), true);
  assert.equal(isValidCameraId("a".repeat(64)), true);

  assert.equal(isValidCameraId(""), false);
  assert.equal(isValidCameraId("../etc"), false);
  assert.equal(isValidCameraId("hanet_door?foo=bar"), false);
  assert.equal(isValidCameraId("a".repeat(65)), false);
  assert.equal(isValidCameraId("cam/sub"), false);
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
    fetchImpl: async () =>
      new Response(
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
      ),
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
  });

  const serialized = JSON.stringify(status);
  assert.equal(serialized.includes("rtsp"), false);
  assert.equal(serialized.includes("khoi"), false);
  assert.equal(serialized.includes("123"), false);
  assert.equal(serialized.includes("192.168.1.96"), false);

  assert.equal(svc.getStreamWsUrl("hanet_door"), "ws://127.0.0.1:1984/api/ws?src=hanet_door");
  assert.throws(() => svc.getStreamWsUrl("../bad"));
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
