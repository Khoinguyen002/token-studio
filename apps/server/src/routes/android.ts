import fs from "node:fs";
import { Readable } from "node:stream";
import type { Hono } from "hono";
import type { ServerDeps } from "./deps.js";

export function registerAndroidRoutes(app: Hono, deps: ServerDeps): void {
  app.get("/api/android/latest", async (c) => {
    try {
      const refresh = c.req.query("refresh") === "1";
      const info = await deps.androidReleases.getLatest(refresh);
      return c.json(info);
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Không kiểm tra được bản APK mới nhất" },
        502,
      );
    }
  });

  app.get("/api/android/download", async (c) => {
    try {
      const file = await deps.androidReleases.getApkFile();
      if (!file) {
        return c.json({ error: "Chưa có file APK nào để tải" }, 404);
      }
      const safeName = file.fileName.replace(/[^A-Za-z0-9._-]/g, "_");
      const stream = Readable.toWeb(fs.createReadStream(file.filePath)) as ConstructorParameters<typeof Response>[0];
      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Disposition": `attachment; filename="${safeName}"`,
          "Content-Length": String(file.sizeBytes),
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : "Không tải được file APK từ GitHub Release" },
        502,
      );
    }
  });
}
