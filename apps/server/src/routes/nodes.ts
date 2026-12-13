import fs from "node:fs";
import {
  CreateWakeRelayBodySchema,
  NodeExecBodySchema,
  NodePathBodySchema,
  NodePowerBodySchema,
  NodeUnlockKeyringBodySchema,
  NodeWolBodySchema,
  NodeWriteBodySchema,
  RenameNodeBodySchema,
  type FleetHubInfo,
  type RemoteDirEntry,
} from "@studio/protocol";
import type { Hono } from "hono";
import { resolveSafeHubBrainArtifactPath } from "../agy/hub-env.js";
import {
  assertSafeNodeId,
  isLikelyBinaryBuffer,
  nodePathError,
  normalizeNodePath,
} from "../nodes/paths.js";
import { inferLanguage, parseByteRange, sha256 } from "../workspace/fs.js";
import {
  buildAttachmentDisposition,
  inferAttachmentMime,
  shouldForceDownloadAttachment,
} from "../workspace/security.js";
import {
  NODE_FS_TIMEOUT_MS,
  WEB_NODE_EXEC_TIMEOUT_MS,
  nodeRouteError,
  type ServerDeps,
} from "./deps.js";

export function registerNodeRoutes(app: Hono, deps: ServerDeps): void {
  const { repo, sfClient, sessionManager } = deps;

  app.get("/api/nodes", async (c) => {
    const hub = await sfClient.getHubInfo();
    if (!hub.configured || !hub.reachable) {
      return c.json({ nodes: [], hub });
    }
    try {
      const { nodes } = await sfClient.listNodes();
      return c.json({ nodes, hub });
    } catch (err) {
      const failedHub: FleetHubInfo = {
        ...hub,
        reachable: false,
        error: err instanceof Error ? err.message : String(err),
      };
      return c.json({ nodes: [], hub: failedHub });
    }
  });

  app.post("/api/nodes/join-token", async (c) => {
    try {
      const connect = await sfClient.createJoinToken();
      return c.json({ connect });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.patch("/api/nodes/:id", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const body = RenameNodeBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    try {
      const node = await sfClient.renameNode(id, body.data.name);
      return c.json({ node });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.delete("/api/nodes/:id", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    try {
      await sfClient.deleteNode(id);
    } catch (err) {
      return nodeRouteError(c, err);
    }

    // Clean up all Token Studio sessions and projects bound to this remote node.
    const projectIds = repo
      .listProjects()
      .filter((proj) => proj.nodeId === id)
      .map((proj) => proj.id);
    const projectSessionIds = projectIds.flatMap((pid) => repo.listProjectSessionIds(pid));
    const directNodeSessionIds = repo.listNodeSessionIds(id);
    const allSessionIds = [...new Set([...projectSessionIds, ...directNodeSessionIds])];
    await Promise.all(allSessionIds.map((sid) => sessionManager.deleteSessionSafe(sid)));
    for (const pid of projectIds) {
      repo.deleteProject(pid, { deleteSessions: true });
    }
    return c.json({ ok: true });
  });

  app.post("/api/nodes/:id/power", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const body = NodePowerBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    try {
      const result = await sfClient.powerNode(id, body.data);
      return c.json(result);
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.patch("/api/nodes/:id/wol", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const body = NodeWolBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    try {
      const node = await sfClient.updateNodeWol(id, body.data.wol);
      return c.json({ node });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.post("/api/nodes/:id/unlock-keyring", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const body = NodeUnlockKeyringBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    try {
      const result = await sfClient.unlockKeyring(id, body.data.password);
      return c.json(result);
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.post("/api/nodes/:id/update", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    try {
      const result = await sfClient.updateNode(id);
      return c.json(result);
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.get("/api/wake-relays", async (c) => {
    try {
      const wakeRelays = await sfClient.listWakeRelays();
      return c.json({ wakeRelays });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.post("/api/wake-relays", async (c) => {
    const body = CreateWakeRelayBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    try {
      const created = await sfClient.createWakeRelay(body.data.name);
      return c.json(created, 201);
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.post("/api/wake-relays/:id/rotate", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid wake relay id" }, 400);
    try {
      const rotated = await sfClient.rotateWakeRelay(id);
      return c.json(rotated);
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.delete("/api/wake-relays/:id", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid wake relay id" }, 400);
    try {
      await sfClient.deleteWakeRelay(id);
      return c.json({ ok: true });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.post("/api/nodes/:id/list", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const body = NodePathBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    const pathError = nodePathError(body.data.path, true);
    if (pathError) return c.json({ error: pathError }, 400);
    const normPath = normalizeNodePath(body.data.path);
    try {
      const res = await sfClient.fsRequest(
        id,
        { op: "list", path: normPath },
        NODE_FS_TIMEOUT_MS,
      );
      if (!res.ok) return c.json({ error: res.error || "list failed" }, 400);
      const entries: RemoteDirEntry[] = (res.entries ?? []).map((e) => ({
        name: e.name,
        path: normPath ? `${normPath}/${e.name}` : e.name,
        type: e.type,
        size: Number(e.size) || 0,
        mtimeMs: Number(e.mtime_ms) || 0,
      }));
      entries.sort((a, b) =>
        a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1,
      );
      return c.json({ path: normPath, entries });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.post("/api/nodes/:id/read", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const body = NodePathBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    const pathError = nodePathError(body.data.path, false);
    if (pathError) return c.json({ error: pathError }, 400);
    const normPath = normalizeNodePath(body.data.path);
    try {
      const res = await sfClient.fsRequest(
        id,
        { op: "read", path: normPath },
        NODE_FS_TIMEOUT_MS,
      );
      if (!res.ok) return c.json({ error: res.error || "read failed" }, 400);
      const buf = Buffer.from(res.content_b64 ?? "", "base64");
      if (isLikelyBinaryBuffer(buf)) {
        return c.json({ error: `Refusing to read binary file: ${normPath}` }, 400);
      }
      return c.json({
        path: normPath,
        content: buf.toString("utf8"),
        hash: sha256(buf),
        size: buf.length,
        mtimeMs: res.mtime_ms ?? 0,
        language: inferLanguage(normPath),
      });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.post("/api/nodes/:id/write", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const body = NodeWriteBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    const pathError = nodePathError(body.data.path, false);
    if (pathError) return c.json({ error: pathError }, 400);
    const normPath = normalizeNodePath(body.data.path);
    const bytes = Buffer.from(body.data.content, "utf8");
    try {
      const res = await sfClient.fsRequest(
        id,
        { op: "write", path: normPath, content_b64: bytes.toString("base64") },
        NODE_FS_TIMEOUT_MS,
      );
      if (!res.ok) return c.json({ error: res.error || "write failed" }, 400);
      return c.json({
        ok: true,
        hash: sha256(bytes),
        size: bytes.length,
        mtimeMs: res.mtime_ms ?? Date.now(),
      });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.post("/api/nodes/:id/mkdir", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const body = NodePathBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    const pathError = nodePathError(body.data.path, false);
    if (pathError) return c.json({ error: pathError }, 400);
    const normPath = normalizeNodePath(body.data.path);
    try {
      const res = await sfClient.fsRequest(
        id,
        { op: "mkdir", path: normPath },
        NODE_FS_TIMEOUT_MS,
      );
      if (!res.ok) return c.json({ error: res.error || "mkdir failed" }, 400);
      return c.json({ ok: true });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.post("/api/nodes/:id/delete", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const body = NodePathBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    const pathError = nodePathError(body.data.path, false);
    if (pathError) return c.json({ error: pathError }, 400);
    const normPath = normalizeNodePath(body.data.path);
    try {
      const res = await sfClient.fsRequest(
        id,
        { op: "delete", path: normPath },
        NODE_FS_TIMEOUT_MS,
      );
      if (!res.ok) return c.json({ error: res.error || "delete failed" }, 400);
      return c.json({ ok: true });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.post("/api/nodes/:id/exec", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const body = NodeExecBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);
    const cwdError = nodePathError(body.data.cwd ?? "", true);
    if (cwdError) return c.json({ error: cwdError }, 400);
    const normCwd = normalizeNodePath(body.data.cwd ?? "");
    try {
      const res = await sfClient.exec(
        id,
        body.data.command,
        normCwd,
        WEB_NODE_EXEC_TIMEOUT_MS,
        c.req.raw.signal,
      );
      return c.json({ exitCode: res.exitCode, output: res.output });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  // ---- Antigravity ACP (Node-side Strict Thin Client) ----

  app.get("/api/nodes/:id/agy/status", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const accountId = c.req.query("accountId")?.trim() || undefined;
    try {
      const status = await deps.agyManager.probeNode(id, force, accountId);
      return c.json({ status });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.get("/api/nodes/:id/agy/quota", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const accountId = c.req.query("accountId")?.trim() || undefined;
    try {
      const quota = await deps.agyManager.getNodeQuota(id, force, accountId);
      return c.json({ quota });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.get("/api/nodes/:id/agy/sessions", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const projectPath = c.req.query("projectPath") ?? "";
    const pathErr = nodePathError(projectPath, true);
    if (pathErr) return c.json({ error: pathErr }, 400);
    try {
      const sessions = await deps.agyManager.listRemoteSessions(id, normalizeNodePath(projectPath));
      return c.json({ sessions });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  async function resolveNodeArtifactPath(
    nodeId: string,
    rawPath: string,
  ): Promise<{ ok: true; normPath: string } | { ok: false; status: 400 | 403; error: string }> {
    let nodeRelPath = rawPath.replace(/\\/g, "/");
    const isTmpPath =
      nodeRelPath.startsWith("/tmp/") || nodeRelPath.startsWith("/private/tmp/");
    const isAbsolute = nodeRelPath.startsWith("/") || /^[A-Za-z]:\//.test(nodeRelPath);

    if (isAbsolute) {
      const node = await sfClient.getNode(nodeId).catch(() => null);
      const platform = node?.platform ?? node?.os ?? null;
      const isWindows = /^win/i.test((platform ?? "").trim());
      if (!isWindows && isTmpPath) {
        const tmpErr = nodePathError(nodeRelPath, false, { allowTmp: true });
        if (tmpErr) return { ok: false, status: 400, error: tmpErr };
        return { ok: true, normPath: normalizeNodePath(nodeRelPath) };
      }

      const absRoot = (await deps.agyManager.resolveNodeAbsCwd(nodeId, "", platform))
        .replace(/\\/g, "/")
        .replace(/\/+$/, "");
      const lowerPath = nodeRelPath.toLowerCase();
      const lowerRoot = absRoot.toLowerCase();
      if (lowerPath.startsWith(`${lowerRoot}/`)) {
        nodeRelPath = nodeRelPath.slice(absRoot.length + 1);
      } else if (!/^[A-Za-z]:\//.test(nodeRelPath)) {
        return {
          ok: false,
          status: 403,
          error: `Artifact path is outside this node's fs_root (${absRoot}).`,
        };
      }
    }

    const pathErr = nodePathError(nodeRelPath, false);
    if (pathErr) return { ok: false, status: 400, error: pathErr };
    return { ok: true, normPath: normalizeNodePath(nodeRelPath) };
  }

  app.get("/api/nodes/:id/agy/artifact", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const rawPath = (c.req.query("path") ?? "").trim();
    if (!rawPath) return c.json({ error: "path query parameter is required" }, 400);

    try {
      let buf: Buffer;
      let normPath: string;
      const hubBrainPath = deps.agyManager.isHubMode()
        ? resolveSafeHubBrainArtifactPath(deps.agyManager.getHubHome(), rawPath)
        : null;
      if (hubBrainPath && fs.existsSync(hubBrainPath)) {
        buf = fs.readFileSync(hubBrainPath);
        normPath = hubBrainPath.replace(/\\/g, "/");
      } else {
        const resolved = await resolveNodeArtifactPath(id, rawPath);
        if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
        normPath = resolved.normPath;

        const res = await sfClient.fsRequest(
          id,
          { op: "read", path: normPath },
          NODE_FS_TIMEOUT_MS,
          c.req.raw.signal,
        );
        if (!res.ok) return c.json({ error: res.error || "Failed to read artifact" }, 404);
        buf = Buffer.from(res.content_b64 ?? "", "base64");
      }
      if (buf.length > 5 * 1024 * 1024) {
        return c.json({ error: "Artifact exceeds 5 MB preview limit." }, 413);
      }

      const ext = normPath.split(".").pop()?.toLowerCase() ?? "";
      const imageMimes: Record<string, string> = {
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        webp: "image/webp",
        gif: "image/gif",
        svg: "image/svg+xml",
      };
      if (ext in imageMimes) {
        return c.json({
          path: rawPath,
          kind: "image",
          mimeType: imageMimes[ext],
          dataUrl: `data:${imageMimes[ext]};base64,${buf.toString("base64")}`,
          size: buf.length,
        });
      }

      if (isLikelyBinaryBuffer(buf)) {
        return c.json({ error: "Binary artifact cannot be previewed as text." }, 415);
      }

      return c.json({
        path: rawPath,
        kind: ext === "html" || ext === "htm" ? "html" : ext === "md" || ext === "markdown" ? "markdown" : "text",
        language: inferLanguage(normPath),
        content: buf.toString("utf8"),
        hash: sha256(buf),
        size: buf.length,
      });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.get("/api/nodes/:id/agy/artifact/raw", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const rawPath = (c.req.query("path") ?? "").trim();
    if (!rawPath) return c.json({ error: "path query parameter is required" }, 400);

    try {
      let buf: Buffer;
      let normPath: string;
      const hubBrainPath = deps.agyManager.isHubMode()
        ? resolveSafeHubBrainArtifactPath(deps.agyManager.getHubHome(), rawPath)
        : null;
      if (hubBrainPath && fs.existsSync(hubBrainPath)) {
        buf = fs.readFileSync(hubBrainPath);
        normPath = hubBrainPath.replace(/\\/g, "/");
      } else {
        const resolved = await resolveNodeArtifactPath(id, rawPath);
        if (!resolved.ok) return c.json({ error: resolved.error }, resolved.status);
        normPath = resolved.normPath;

        const res = await sfClient.fsRequest(
          id,
          { op: "read", path: normPath, allow_binary: true },
          NODE_FS_TIMEOUT_MS,
          c.req.raw.signal,
        );
        if (!res.ok) return c.json({ error: res.error || "Failed to read artifact" }, 404);
        buf = Buffer.from(res.content_b64 ?? "", "base64");
      }
      const total = buf.length;
      const fileName = normPath.split("/").pop() || "file";
      const asciiFallback =
        fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
      const mime = inferAttachmentMime(fileName);
      const forceDownload = shouldForceDownloadAttachment(fileName);
      const downloadParam = c.req.query("download");
      const wantsDownload = forceDownload || downloadParam === "1" || downloadParam === "true";

      const headers: Record<string, string> = {
        "Content-Type": mime,
        "Content-Disposition": wantsDownload
          ? buildAttachmentDisposition(fileName)
          : `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
        "X-Content-Type-Options": "nosniff",
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=300",
      };
      if (forceDownload) {
        headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
      } else if (mime === "image/svg+xml") {
        headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
      }

      const range = parseByteRange(c.req.header("range"), total);
      if (range) {
        headers["Content-Range"] = `bytes ${range.start}-${range.end}/${total}`;
        headers["Content-Length"] = String(range.end - range.start + 1);
        return new Response(buf.subarray(range.start, range.end + 1), {
          status: 206,
          headers,
        });
      }
      headers["Content-Length"] = String(total);
      return new Response(buf, { headers });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });
}
