import { CreateProjectSchema, UpdateProjectSchema } from "@studio/protocol";
import type { Hono } from "hono";
import { assertSafeNodeId, NodeOfflineError, NodeTimeoutError } from "../nodes/paths.js";
import { PathSecurityError } from "../workspace/fs.js";
import { assertSafeNodeRelPath, nodeRouteError, type ServerDeps } from "./deps.js";

export function registerProjectRoutes(app: Hono, deps: ServerDeps): void {
  const { repo, sfClient, sessionManager, logStore } = deps;

  // Local Host Directory Browser Disabled (Pure Hub Mode)
  app.get("/api/fs/browse", (c) => {
    return c.json(
      {
        error:
          "Local host filesystem browsing is disabled (Pure Hub mode). Browse files through a connected remote node.",
      },
      410,
    );
  });

  app.get("/api/projects", (c) => {
    const activeCounts = sessionManager.getActiveCountsByProjectId();
    const projects = repo.listProjects(activeCounts);
    return c.json({ projects });
  });

  app.post("/api/projects", async (c) => {
    const parsed = CreateProjectSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    try {
      const d = parsed.data;
      if (!d.nodeId) {
        return c.json({ error: "nodeId is required (Pure Hub mode)." }, 400);
      }
      if (!assertSafeNodeId(d.nodeId)) return c.json({ error: "Invalid nodeId" }, 400);
      let node;
      try {
        node = await sfClient.getNode(d.nodeId);
      } catch (err) {
        return nodeRouteError(c, err);
      }
      if (!node) return c.json({ error: `Node not found: ${d.nodeId}` }, 404);
      const rel = assertSafeNodeRelPath(d.path);
      // Verify the folder exists on the node before registering the project.
      try {
        const res = await sfClient.fsRequest(node.id, { op: "list", path: rel }, 15_000);
        if (!res.ok) {
          return c.json({ error: res.error || `Not a directory on node: ${rel || "/"}` }, 400);
        }
      } catch (err) {
        if (err instanceof NodeOfflineError) {
          return c.json(
            { error: "Node đang offline — bật sf agent hoặc wake máy trước khi thêm project." },
            409,
          );
        }
        if (err instanceof NodeTimeoutError) {
          return c.json({ error: "Node không phản hồi (timeout)." }, 504);
        }
        return nodeRouteError(c, err);
      }
      const project = repo.createProject({ path: rel, name: d.name, nodeId: d.nodeId });
      return c.json({ project }, 201);
    } catch (err) {
      if (err instanceof PathSecurityError) {
        return c.json({ error: err.message }, 403);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.patch("/api/projects/:id", async (c) => {
    const parsed = UpdateProjectSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    const project = repo.updateProject(c.req.param("id"), parsed.data);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }
    return c.json({ project });
  });

  app.delete("/api/projects/:id", async (c) => {
    const projectId = c.req.param("id");
    const deleteSessions = c.req.query("deleteSessions") === "true";

    const deletedSessionIds = deleteSessions ? repo.listProjectSessionIds(projectId) : [];
    if (deleteSessions && deletedSessionIds.length > 0) {
      await Promise.all(deletedSessionIds.map((sid) => sessionManager.abortAndWait(sid, 3000)));
    }

    const deleted = repo.deleteProject(projectId, { deleteSessions });
    if (!deleted) {
      return c.json({ error: "Project not found" }, 404);
    }
    for (const sid of deletedSessionIds) {
      logStore.deleteSessionLogs(sid);
    }
    return c.json({ ok: true });
  });
}
