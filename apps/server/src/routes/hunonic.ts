import {
  HunonicDoorCommandBodySchema,
  HunonicLoginBodySchema,
} from "@studio/protocol";
import type { Hono } from "hono";
import { requestEmail } from "../notifications/service.js";
import type { ServerDeps } from "./deps.js";

export function registerHunonicRoutes(app: Hono, deps: ServerDeps): void {
  const { hunonicService } = deps;

  app.get("/api/hunonic/status", (c) => {
    return c.json({ snapshot: hunonicService.getSnapshot() });
  });

  app.post("/api/hunonic/login", async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = HunonicLoginBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid login payload" }, 400);
    }
    try {
      const actor = requestEmail.get(c.req.raw) ?? undefined;
      const snapshot = await hunonicService.login(parsed.data, actor);
      return c.json({ snapshot });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/hunonic/logout", async (c) => {
    const actor = requestEmail.get(c.req.raw) ?? undefined;
    const snapshot = await hunonicService.logout(actor);
    return c.json({ snapshot });
  });

  app.post("/api/hunonic/refresh", async (c) => {
    try {
      const actor = requestEmail.get(c.req.raw) ?? undefined;
      const snapshot = await hunonicService.refresh(actor);
      return c.json({ snapshot });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/hunonic/doors/:deviceId/command", async (c) => {
    const deviceId = c.req.param("deviceId")?.trim() ?? "";
    if (!deviceId) {
      return c.json({ error: "Missing deviceId" }, 400);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = HunonicDoorCommandBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json({ error: parsed.error.issues[0]?.message ?? "Invalid command payload" }, 400);
    }
    try {
      const actor = requestEmail.get(c.req.raw) ?? undefined;
      const result = await hunonicService.sendDoorCommand(deviceId, parsed.data, actor);
      return c.json({ ok: true, ...result });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/hunonic/doors/:deviceId/cancel-timer", (c) => {
    const deviceId = c.req.param("deviceId")?.trim() ?? "";
    if (!deviceId) {
      return c.json({ error: "Missing deviceId" }, 400);
    }
    try {
      const actor = requestEmail.get(c.req.raw) ?? undefined;
      const snapshot = hunonicService.cancelTimedStop(deviceId, actor);
      return c.json({ snapshot });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });
}
