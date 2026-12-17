import type { Hono } from "hono";
import { BackgroundTaskError } from "../tasks/task-manager.js";
import type { ServerDeps } from "./deps.js";

export function registerTaskRoutes(app: Hono, deps: ServerDeps): void {
  const { repo, taskManager, scheduleManager, wakeupDispatcher } = deps;

  app.get("/api/sessions/:id/tasks", (c) => {
    const sessionId = c.req.param("id");
    if (!repo.getSession(sessionId)) {
      return c.json({ error: "Session not found" }, 404);
    }
    return c.json({
      tasks: taskManager.listTasks(sessionId),
      schedules: scheduleManager.listJobs(sessionId),
      wakeupPaused: wakeupDispatcher.getPausedState(sessionId),
    });
  });

  app.get("/api/tasks/:taskId/log", (c) => {
    const taskId = c.req.param("taskId");
    const fromOffsetRaw = c.req.query("fromOffset");
    const tailBytesRaw = c.req.query("tailBytes");
    const fromOffset =
      fromOffsetRaw !== undefined && /^\d+$/.test(fromOffsetRaw)
        ? Number(fromOffsetRaw)
        : undefined;
    const tailBytes =
      tailBytesRaw !== undefined && /^\d+$/.test(tailBytesRaw) ? Number(tailBytesRaw) : undefined;
    try {
      return c.json(taskManager.readTaskLog(taskId, { fromOffset, tailBytes }));
    } catch (err) {
      if (err instanceof BackgroundTaskError && err.code === "TASK_NOT_FOUND") {
        return c.json({ error: err.message }, 404);
      }
      throw err;
    }
  });

  app.post("/api/tasks/:taskId/input", async (c) => {
    const taskId = c.req.param("taskId");
    const body = await c.req.json().catch(() => null);
    const input = typeof body?.input === "string" ? body.input : null;
    if (!input || input.length > 16384) {
      return c.json({ error: "Invalid input payload (must be 1..16384 chars)" }, 400);
    }
    try {
      return c.json(taskManager.sendInput(taskId, input));
    } catch (err) {
      if (err instanceof BackgroundTaskError) {
        const status = err.code === "TASK_NOT_FOUND" ? 404 : 409;
        return c.json({ error: err.message }, status);
      }
      throw err;
    }
  });

  app.post("/api/tasks/:taskId/kill", async (c) => {
    const taskId = c.req.param("taskId");
    try {
      const task = await taskManager.killTask(taskId);
      wakeupDispatcher.consumeTaskNotifications(task.sessionId, task.id);
      return c.json({ ok: true, task });
    } catch (err) {
      if (err instanceof BackgroundTaskError && err.code === "TASK_NOT_FOUND") {
        return c.json({ error: err.message }, 404);
      }
      throw err;
    }
  });

  app.delete("/api/schedules/:jobId", (c) => {
    const job = scheduleManager.cancelJob(c.req.param("jobId"));
    if (!job) {
      return c.json({ error: "Scheduled job not found" }, 404);
    }
    return c.json({ ok: true, schedule: job });
  });

  app.post("/api/sessions/:id/wakeup/resume", (c) => {
    const sessionId = c.req.param("id");
    if (!repo.getSession(sessionId)) {
      return c.json({ error: "Session not found" }, 404);
    }
    wakeupDispatcher.resumeSession(sessionId);
    return c.json({ ok: true });
  });
}
