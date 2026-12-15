import type { Hono } from "hono";
import type { ServerDeps } from "./deps.js";

export function registerCameraRoutes(app: Hono, deps: ServerDeps): void {
  app.get("/api/cameras", async (c) => {
    const status = await deps.cameraService.getStatus();
    return c.json(status);
  });
}
