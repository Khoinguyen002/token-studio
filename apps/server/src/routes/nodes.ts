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
import {
  assertSafeNodeId,
  isLikelyBinaryBuffer,
  nodePathError,
  normalizeNodePath,
} from "../nodes/paths.js";
import { inferLanguage, sha256 } from "../workspace/fs.js";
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
    try {
      const status = await deps.agyManager.probeNode(id, force);
      return c.json({ status });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.get("/api/nodes/:id/agy/quota", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    try {
      const quota = await deps.agyManager.getNodeQuota(id, force);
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

  app.get("/api/nodes/:id/agy/artifact", async (c) => {
    const id = c.req.param("id") ?? "";
    if (!assertSafeNodeId(id)) return c.json({ error: "Invalid nodeId" }, 400);
    const rawPath = (c.req.query("path") ?? "").trim();
    if (!rawPath) return c.json({ error: "path query parameter is required" }, 400);

    try {
      // Convert absolute node path into a path relative to the node's fs_root when possible
      let nodeRelPath = rawPath.replace(/\\/g, "/");
      if (nodeRelPath.startsWith("/") || /^[A-Za-z]:\//.test(nodeRelPath)) {
        const node = await sfClient.getNode(id).catch(() => null);
        const absRoot = (
          await deps.agyManager.resolveNodeAbsCwd(id, "", node?.platform ?? node?.os ?? null)
        )
          .replace(/\\/g, "/")
          .replace(/\/+$/, "");
        const lowerPath = nodeRelPath.toLowerCase();
        const lowerRoot = absRoot.toLowerCase();
        if (lowerPath.startsWith(`${lowerRoot}/`)) {
          nodeRelPath = nodeRelPath.slice(absRoot.length + 1);
        } else if (!/^[A-Za-z]:\//.test(nodeRelPath)) {
          return c.json(
            {
              error: `Artifact path is outside this node's fs_root (${absRoot}).`,
            },
            403,
          );
        }
      }

      const pathErr = nodePathError(nodeRelPath, false);
      if (pathErr) return c.json({ error: pathErr }, 400);
      const normPath = normalizeNodePath(nodeRelPath);

      const res = await sfClient.fsRequest(
        id,
        { op: "read", path: normPath },
        NODE_FS_TIMEOUT_MS,
        c.req.raw.signal,
      );
      if (!res.ok) return c.json({ error: res.error || "Failed to read artifact" }, 404);
      const buf = Buffer.from(res.content_b64 ?? "", "base64");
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
}
