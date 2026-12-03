import {
  CreatePathBodySchema,
  SaveFileBodySchema,
  type FileNode,
} from "@studio/protocol";
import type { Context, Hono } from "hono";
import { getNodeGitFileOriginal, getNodeGitLog, getNodeGitStatus } from "../nodes/git.js";
import { isLikelyBinaryBuffer, resolveNodeScopedPath } from "../nodes/paths.js";
import type { SfFsEntry } from "../nodes/sf-client.js";
import {
  PathSecurityError,
  inferLanguage,
  inferMediaMime,
  parseByteRange,
  sha256,
} from "../workspace/fs.js";
import {
  buildAttachmentDisposition,
  shouldForceDownloadAttachment,
} from "../workspace/security.js";
import { NODE_FS_TIMEOUT_MS, nodeRouteError, type ServerDeps } from "./deps.js";

interface NodeWorkspaceScope {
  nodeId: string;
  basePath: string;
}

function buildNodeTreeFromEntries(rawEntries: SfFsEntry[]): FileNode[] {
  const byPath = new Map<string, FileNode>();
  for (const e of rawEntries) {
    const rel = (e.path || "").replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rel || byPath.has(rel)) continue;
    const type = e.type === "directory" ? "directory" : "file";
    const fn: FileNode = {
      name: e.name || rel.split("/").pop() || rel,
      path: rel,
      type,
      size: Number(e.size) || 0,
    };
    if (type === "directory") fn.children = [];
    byPath.set(rel, fn);
  }
  const roots: FileNode[] = [];
  for (const [rel, fn] of byPath) {
    const i = rel.lastIndexOf("/");
    const parent = i > 0 ? byPath.get(rel.slice(0, i)) : undefined;
    if (parent?.children) parent.children.push(fn);
    else roots.push(fn);
  }
  const sortRec = (ns: FileNode[]) => {
    ns.sort((a, b) =>
      a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1,
    );
    for (const n of ns) if (n.children) sortRec(n.children);
  };
  sortRec(roots);
  return roots;
}

export function registerWorkspaceRoutes(app: Hono, deps: ServerDeps): void {
  const { repo, sfClient } = deps;

  function requireNodeScope(
    c: Context,
  ): { ok: true; scope: NodeWorkspaceScope } | { ok: false; res: Response } {
    const sessionId = c.req.query("sessionId")?.trim();
    if (sessionId) {
      const session = repo.getSession(sessionId);
      if (!session) {
        return { ok: false, res: c.json({ error: `Session not found: ${sessionId}` }, 404) };
      }
      if (!session.nodeId) {
        return {
          ok: false,
          res: c.json(
            { error: "Local host workspace access is disabled (Pure Hub mode)." },
            410,
          ),
        };
      }
      const project = session.projectId ? repo.getProject(session.projectId) : null;
      const basePath = project && project.nodeId === session.nodeId ? project.path : "";
      return { ok: true, scope: { nodeId: session.nodeId, basePath } };
    }
    const projectId = c.req.query("projectId")?.trim();
    if (projectId) {
      const project = repo.getProject(projectId);
      if (!project) {
        return { ok: false, res: c.json({ error: `Project not found: ${projectId}` }, 404) };
      }
      if (!project.nodeId) {
        return {
          ok: false,
          res: c.json(
            { error: "Local host workspace access is disabled (Pure Hub mode)." },
            410,
          ),
        };
      }
      return { ok: true, scope: { nodeId: project.nodeId, basePath: project.path } };
    }
    return {
      ok: false,
      res: c.json({ error: "Missing required ?sessionId= or ?projectId= parameter." }, 400),
    };
  }

  async function nodeWorkspaceTree(c: Context, scope: NodeWorkspaceScope): Promise<Response> {
    try {
      const depthRaw = Number(c.req.query("depth") ?? 4);
      const depth = Number.isFinite(depthRaw)
        ? Math.min(8, Math.max(1, Math.round(depthRaw)))
        : 4;
      const deep = depth > 4;
      const [res, nodeInfo] = await Promise.all([
        sfClient.fsRequest(
          scope.nodeId,
          {
            op: "tree",
            path: scope.basePath,
            max_depth: depth,
            max_results: deep ? 12000 : 2000,
          },
          NODE_FS_TIMEOUT_MS,
        ),
        sfClient.getNode(scope.nodeId).catch(() => null),
      ]);
      if (!res.ok) {
        return c.json({ error: res.error || "tree failed" }, 400);
      }
      const entries = deep
        ? (res.entries ?? []).filter((e) => !/(^|\/)(node_modules|\.git)(\/|$)/.test(e.path))
        : (res.entries ?? []);
      const tree = buildNodeTreeFromEntries(entries);
      const nodeLabel = nodeInfo?.name ?? scope.nodeId;
      const workspaceRoot = scope.basePath
        ? `node:${nodeLabel}/${scope.basePath}`
        : `node:${nodeLabel}`;
      return c.json({ workspaceRoot, tree });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  }

  app.get("/api/workspace/tree", async (c) => {
    const scopeRes = requireNodeScope(c);
    if (!scopeRes.ok) return scopeRes.res;
    return nodeWorkspaceTree(c, scopeRes.scope);
  });

  app.get("/api/workspace/file", async (c) => {
    const relPath = c.req.query("path");
    if (!relPath) return c.json({ error: "Missing ?path=" }, 400);
    const scopeRes = requireNodeScope(c);
    if (!scopeRes.ok) return scopeRes.res;
    const nodeScope = scopeRes.scope;
    const scoped = resolveNodeScopedPath(nodeScope.basePath, relPath, false);
    if (!scoped.ok) return c.json({ error: scoped.error }, 400);
    try {
      const r = await sfClient.fsRequest(
        nodeScope.nodeId,
        { op: "read", path: scoped.nodePath },
        NODE_FS_TIMEOUT_MS,
      );
      if (!r.ok) return c.json({ error: r.error || "read failed" }, 400);
      const buf = Buffer.from(r.content_b64 ?? "", "base64");
      if (isLikelyBinaryBuffer(buf)) {
        return c.json({ error: `Refusing to read binary file: ${scoped.displayPath}` }, 400);
      }
      return c.json({
        path: scoped.displayPath,
        content: buf.toString("utf8"),
        hash: sha256(buf),
        size: buf.length,
        mtimeMs: r.mtime_ms ?? 0,
        language: inferLanguage(scoped.displayPath),
      });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  // Raw byte stream for inline media preview (images/video/audio/PDF) of a
  // node workspace file. Monaco can't render binary, so the UI previews media
  // through this endpoint instead of /api/workspace/file.
  app.get("/api/workspace/raw", async (c) => {
    const relPath = c.req.query("path");
    if (!relPath) return c.json({ error: "Missing ?path=" }, 400);
    const scopeRes = requireNodeScope(c);
    if (!scopeRes.ok) return scopeRes.res;
    const nodeScope = scopeRes.scope;
    const scoped = resolveNodeScopedPath(nodeScope.basePath, relPath, false);
    if (!scoped.ok) return c.json({ error: scoped.error }, 400);
    try {
      const r = await sfClient.fsRequest(
        nodeScope.nodeId,
        { op: "read", path: scoped.nodePath, allow_binary: true },
        NODE_FS_TIMEOUT_MS,
      );
      if (!r.ok) return c.json({ error: r.error || "read failed" }, 400);
      const buf = Buffer.from(r.content_b64 ?? "", "base64");
      const total = buf.length;
      const fileName = scoped.displayPath.split("/").pop() || "file";
      const asciiFallback = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_") || "file";
      const mime = inferMediaMime(scoped.displayPath);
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
        // Isolate scripts inside inline-viewed SVG workspace files from the main app origin.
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

  app.put("/api/workspace/file", async (c) => {
    const body = SaveFileBodySchema.safeParse(await c.req.json());
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);

    const scopeRes = requireNodeScope(c);
    if (!scopeRes.ok) return scopeRes.res;
    const nodeScope = scopeRes.scope;
    const scoped = resolveNodeScopedPath(nodeScope.basePath, body.data.path, false);
    if (!scoped.ok) return c.json({ error: scoped.error }, 400);
    try {
      if (body.data.expectedHash && !body.data.force) {
        const cur = await sfClient.fsRequest(
          nodeScope.nodeId,
          { op: "read", path: scoped.nodePath },
          NODE_FS_TIMEOUT_MS,
        );
        const curBuf = cur.ok ? Buffer.from(cur.content_b64 ?? "", "base64") : null;
        const currentHash = curBuf ? sha256(curBuf) : "";
        if (currentHash && currentHash !== body.data.expectedHash) {
          return c.json(
            {
              error: "File changed on the node since it was opened.",
              code: "CONFLICT",
              currentHash,
            },
            409,
          );
        }
      }
      const bytes = Buffer.from(body.data.content, "utf8");
      const r = await sfClient.fsRequest(
        nodeScope.nodeId,
        { op: "write", path: scoped.nodePath, content_b64: bytes.toString("base64") },
        NODE_FS_TIMEOUT_MS,
      );
      if (!r.ok) return c.json({ error: r.error || "write failed" }, 400);
      return c.json({
        ok: true,
        hash: sha256(bytes),
        size: bytes.length,
        mtimeMs: r.mtime_ms ?? Date.now(),
      });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.post("/api/workspace/path", async (c) => {
    const body = CreatePathBodySchema.safeParse(await c.req.json());
    if (!body.success) return c.json({ error: body.error.flatten() }, 400);

    const scopeRes = requireNodeScope(c);
    if (!scopeRes.ok) return scopeRes.res;
    const nodeScope = scopeRes.scope;
    const scoped = resolveNodeScopedPath(nodeScope.basePath, body.data.path, false);
    if (!scoped.ok) return c.json({ error: scoped.error }, 400);
    try {
      const r =
        body.data.type === "directory"
          ? await sfClient.fsRequest(
              nodeScope.nodeId,
              { op: "mkdir", path: scoped.nodePath },
              NODE_FS_TIMEOUT_MS,
            )
          : await sfClient.fsRequest(
              nodeScope.nodeId,
              {
                op: "write",
                path: scoped.nodePath,
                content_b64: Buffer.from(body.data.content ?? "", "utf8").toString("base64"),
              },
              NODE_FS_TIMEOUT_MS,
            );
      if (!r.ok) return c.json({ error: r.error || "create failed" }, 400);
      return c.json({ ok: true, path: scoped.displayPath });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.delete("/api/workspace/path", async (c) => {
    const relPath = c.req.query("path");
    if (!relPath) return c.json({ error: "Missing ?path=" }, 400);
    const scopeRes = requireNodeScope(c);
    if (!scopeRes.ok) return scopeRes.res;
    const nodeScope = scopeRes.scope;
    const scoped = resolveNodeScopedPath(nodeScope.basePath, relPath, false);
    if (!scoped.ok) return c.json({ error: scoped.error }, 400);
    try {
      const r = await sfClient.fsRequest(
        nodeScope.nodeId,
        { op: "delete", path: scoped.nodePath },
        NODE_FS_TIMEOUT_MS,
      );
      if (!r.ok) return c.json({ error: r.error || "delete failed" }, 400);
      return c.json({ ok: true });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.get("/api/workspace/git-status", async (c) => {
    const scopeRes = requireNodeScope(c);
    if (!scopeRes.ok) return scopeRes.res;
    const { nodeId, basePath } = scopeRes.scope;
    try {
      const status = await getNodeGitStatus(sfClient, nodeId, basePath);
      return c.json(status);
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.get("/api/workspace/git-log", async (c) => {
    const scopeRes = requireNodeScope(c);
    if (!scopeRes.ok) return scopeRes.res;
    const { nodeId, basePath } = scopeRes.scope;
    const limitRaw = Number(c.req.query("limit") ?? 60);
    const limit = Number.isFinite(limitRaw)
      ? Math.min(200, Math.max(1, Math.floor(limitRaw)))
      : 60;
    try {
      const result = await getNodeGitLog(sfClient, nodeId, basePath, limit);
      return c.json(result);
    } catch (err) {
      return nodeRouteError(c, err);
    }
  });

  app.get("/api/workspace/git-diff", async (c) => {
    const relPath = c.req.query("path");
    if (!relPath) return c.json({ error: "Missing ?path=" }, 400);
    const scopeRes = requireNodeScope(c);
    if (!scopeRes.ok) return scopeRes.res;
    const { nodeId, basePath } = scopeRes.scope;
    try {
      const result = await getNodeGitFileOriginal(sfClient, nodeId, basePath, relPath);
      return c.json(result);
    } catch (err) {
      if (err instanceof PathSecurityError) return c.json({ error: err.message }, 403);
      return nodeRouteError(c, err);
    }
  });
}
