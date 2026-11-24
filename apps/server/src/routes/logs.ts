import type { Hono } from "hono";
import type { ServerDeps } from "./deps.js";

const CLIENT_LOG_WINDOW_MS = 60_000;
const CLIENT_LOG_MAX_PER_WINDOW = 60;

export function registerLogRoutes(app: Hono, deps: ServerDeps): void {
  const { repo, logStore, loggerBus, sessionManager } = deps;
  const clientLogTimestamps: number[] = [];

  app.get("/api/logs/stats", (c) => {
    return c.json({ stats: logStore.getStats() });
  });

  app.get("/api/logs/events", (c) => {
    const limitRaw = Number(c.req.query("limit") ?? 100);
    const beforeRaw = c.req.query("beforeId") ? Number(c.req.query("beforeId")) : undefined;
    const entries = logStore.listSystemLogs({
      subsystem: c.req.query("subsystem") || undefined,
      level: c.req.query("level") || undefined,
      traceId: c.req.query("traceId") || undefined,
      sessionId: c.req.query("sessionId") || undefined,
      turnId: c.req.query("turnId") || undefined,
      llmRequestId: c.req.query("llmRequestId") || undefined,
      toolCallId: c.req.query("toolCallId") || undefined,
      q: c.req.query("q") || undefined,
      beforeId: beforeRaw && Number.isFinite(beforeRaw) ? beforeRaw : undefined,
      limit: Number.isFinite(limitRaw) ? limitRaw : 100,
    });
    return c.json({ entries });
  });

  app.get("/api/logs/llm", (c) => {
    const limitRaw = Number(c.req.query("limit") ?? 100);
    const requests = logStore.listLlmRequests({
      sessionId: c.req.query("sessionId") || undefined,
      turnId: c.req.query("turnId") || undefined,
      status: c.req.query("status") || undefined,
      model: c.req.query("model") || undefined,
      limit: Number.isFinite(limitRaw) ? limitRaw : 100,
    });
    return c.json({ requests });
  });

  app.get("/api/logs/llm/:id", async (c) => {
    const detail = await logStore.getLlmRequestDetail(c.req.param("id"));
    if (!detail) {
      return c.json({ error: "LLM request log not found" }, 404);
    }
    return c.json({ request: detail });
  });

  app.get("/api/logs/trace/:turnId", async (c) => {
    const trace = await logStore.getTurnTrace(c.req.param("turnId"));
    return c.json({ trace });
  });

  app.get("/api/logs/turn-counts", (c) => {
    const sessionId = c.req.query("sessionId");
    if (!sessionId) return c.json({ counts: {} });
    const detail = repo.getSessionWithTurns(sessionId);
    if (!detail) return c.json({ counts: {} });
    const counts = logStore.getLlmCountsByTurnIds(detail.turns.map((t) => t.id));
    return c.json({ counts });
  });

  app.get("/api/logs/export/:sessionId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const detail = sessionManager.getSessionWithLiveState(sessionId);
    if (!detail) {
      return c.json({ error: "Session not found" }, 404);
    }
    const jsonl = await logStore.exportSessionJsonl(detail);
    const safeName = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
    return new Response(jsonl, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Content-Disposition": `attachment; filename="token-studio-${safeName}.jsonl"`,
      },
    });
  });

  app.post("/api/logs/client", async (c) => {
    const now = Date.now();
    while (clientLogTimestamps.length > 0 && now - clientLogTimestamps[0]! > CLIENT_LOG_WINDOW_MS) {
      clientLogTimestamps.shift();
    }
    if (clientLogTimestamps.length >= CLIENT_LOG_MAX_PER_WINDOW) {
      return c.json({ ok: false, dropped: "rate_limited" }, 429);
    }

    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const rawLevel = typeof body.level === "string" ? body.level : "error";
    const level =
      rawLevel === "debug" || rawLevel === "info" || rawLevel === "warn" || rawLevel === "error"
        ? rawLevel
        : "error";
    const event =
      typeof body.event === "string" && body.event.trim()
        ? body.event.trim().slice(0, 80)
        : "ui.error";
    const summary =
      typeof body.summary === "string" && body.summary.trim()
        ? body.summary.trim().slice(0, 400)
        : "Client UI error";
    const sessionId =
      typeof body.sessionId === "string" && body.sessionId.trim()
        ? body.sessionId.trim().slice(0, 128)
        : undefined;
    const turnId =
      typeof body.turnId === "string" && body.turnId.trim()
        ? body.turnId.trim().slice(0, 128)
        : undefined;
    const data =
      body.data && typeof body.data === "object" && !Array.isArray(body.data)
        ? (body.data as Record<string, unknown>)
        : undefined;

    clientLogTimestamps.push(now);
    loggerBus.log({
      level,
      subsystem: "ui",
      event,
      traceId: turnId ? `trace-${turnId}` : undefined,
      sessionId,
      turnId,
      summary,
      data,
    });
    return c.json({ ok: true });
  });

  app.post("/api/logs/prune", async (c) => {
    const result = await logStore.prune();
    return c.json({ ok: true, ...result });
  });

  app.delete("/api/logs", (c) => {
    logStore.clearAllLogs();
    return c.json({ ok: true });
  });
}
