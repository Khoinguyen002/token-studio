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
}
