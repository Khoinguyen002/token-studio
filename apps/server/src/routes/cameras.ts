import type { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";
import { CameraGatewayError, isValidCameraId } from "../cameras/service.js";
import type { ServerDeps } from "./deps.js";

const PtzTokenSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/, "Preset token không hợp lệ");

const PtzMoveBodySchema = z.union([
  z
    .object({
      direction: z.enum(["left", "right", "up", "down"]),
      step: z.number().finite().min(0.03).max(0.25).optional(),
    })
    .strict(),
  z
    .object({
      action: z.enum(["stop", "center"]),
    })
    .strict(),
]);

const PtzPresetGotoBodySchema = z
  .object({
    token: PtzTokenSchema,
  })
  .strict();

const PtzPresetSaveBodySchema = z
  .object({
    name: z.string().trim().min(1, "Tên góc lưu không được trống").max(24, "Tên góc lưu tối đa 24 ký tự"),
    token: PtzTokenSchema.optional(),
  })
  .strict();

const PtzPresetDeleteBodySchema = z
  .object({
    token: PtzTokenSchema,
  })
  .strict();

function handlePtzError(err: unknown): { status: ContentfulStatusCode; message: string } {
  if (err instanceof CameraGatewayError) {
    return {
      status: err.status as ContentfulStatusCode,
      message: err.message,
    };
  }
  return {
    status: 502,
    message: "Không kết nối được camera gateway (tvbox)",
  };
}

export function registerCameraRoutes(app: Hono, deps: ServerDeps): void {
  app.get("/api/cameras", async (c) => {
    const status = await deps.cameraService.getStatus();
    return c.json(status);
  });

  app.get("/api/cameras/:cameraId/ptz", async (c) => {
    const cameraId = c.req.param("cameraId")?.trim() ?? "";
    if (!isValidCameraId(cameraId)) {
      return c.json({ error: "Invalid camera id" }, 400);
    }
    try {
      const status = await deps.cameraService.getPtzStatus(cameraId);
      return c.json(status);
    } catch (err) {
      const { status, message } = handlePtzError(err);
      return c.json({ error: message }, status);
    }
  });

  app.post("/api/cameras/:cameraId/ptz/move", async (c) => {
    const cameraId = c.req.param("cameraId")?.trim() ?? "";
    if (!isValidCameraId(cameraId)) {
      return c.json({ error: "Invalid camera id" }, 400);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = PtzMoveBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid PTZ move payload" }, 400);
    }
    try {
      const result = await deps.cameraService.movePtz(cameraId, parsed.data);
      return c.json(result);
    } catch (err) {
      const { status, message } = handlePtzError(err);
      return c.json({ error: message }, status);
    }
  });

  app.post("/api/cameras/:cameraId/ptz/presets/goto", async (c) => {
    const cameraId = c.req.param("cameraId")?.trim() ?? "";
    if (!isValidCameraId(cameraId)) {
      return c.json({ error: "Invalid camera id" }, 400);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = PtzPresetGotoBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid preset payload" }, 400);
    }
    try {
      const result = await deps.cameraService.gotoPtzPreset(cameraId, parsed.data.token);
      return c.json(result);
    } catch (err) {
      const { status, message } = handlePtzError(err);
      return c.json({ error: message }, status);
    }
  });

  app.post("/api/cameras/:cameraId/ptz/presets/save", async (c) => {
    const cameraId = c.req.param("cameraId")?.trim() ?? "";
    if (!isValidCameraId(cameraId)) {
      return c.json({ error: "Invalid camera id" }, 400);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = PtzPresetSaveBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid preset payload" }, 400);
    }
    try {
      const result = await deps.cameraService.savePtzPreset(
        cameraId,
        parsed.data.name,
        parsed.data.token,
      );
      return c.json(result);
    } catch (err) {
      const { status, message } = handlePtzError(err);
      return c.json({ error: message }, status);
    }
  });

  app.post("/api/cameras/:cameraId/ptz/presets/delete", async (c) => {
    const cameraId = c.req.param("cameraId")?.trim() ?? "";
    if (!isValidCameraId(cameraId)) {
      return c.json({ error: "Invalid camera id" }, 400);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = PtzPresetDeleteBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid preset payload" }, 400);
    }
    try {
      const result = await deps.cameraService.deletePtzPreset(cameraId, parsed.data.token);
      return c.json(result);
    } catch (err) {
      const { status, message } = handlePtzError(err);
      return c.json({ error: message }, status);
    }
  });
}
