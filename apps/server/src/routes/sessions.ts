import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  CreateSessionSchema,
  EnqueueMessageSchema,
  RevertSessionSchema,
  UpdateSessionSchema,
  type AttachedContext,
} from "@studio/protocol";
import type { Hono } from "hono";
import {
  SessionCompactionError,
  SessionQueueError,
  SessionRevertError,
} from "../agent/sessions.js";
import { assertSafeNodeId } from "../nodes/paths.js";
import { PathSecurityError, parseByteRange } from "../workspace/fs.js";
import {
  buildAttachmentDisposition,
  ensureAttachmentsDir,
  ensureScratchDir,
  getAttachmentsDirIfExists,
  inferAttachmentMime,
  resolveAttachmentPath,
  shouldForceDownloadAttachment,
} from "../workspace/security.js";
import { nodeRouteError, type ServerDeps } from "./deps.js";

const MAX_UPLOAD_FILES = 8;
const MAX_UPLOAD_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per file
const MAX_INLINE_TEXT_BYTES = 128 * 1024; // inline UTF-8 text up to 128 KB
const MAX_INLINE_TEXT_CHARS = 60_000;

const TEXT_ATTACHMENT_EXTS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".jsonl",
  ".csv",
  ".tsv",
  ".log",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".zsh",
  ".bash",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sql",
  ".graphql",
  ".env",
]);

function isLikelyTextAttachment(fileName: string, mimeType: string, buf: Buffer): boolean {
  if (buf.byteLength > MAX_INLINE_TEXT_BYTES) return false;
  const ext = path.extname(fileName).toLowerCase();
  const mimeLower = mimeType.toLowerCase();
  const hint =
    mimeLower.startsWith("text/") ||
    mimeLower === "application/json" ||
    mimeLower === "application/xml" ||
    mimeLower === "application/javascript" ||
    TEXT_ATTACHMENT_EXTS.has(ext);
  if (!hint) return false;
  const sampleLen = Math.min(buf.byteLength, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return false;
  }
  return true;
}

export function registerSessionRoutes(app: Hono, deps: ServerDeps): void {
  const { config, repo, sfClient, sessionManager, logStore, modelCatalog } = deps;

  app.get("/api/sessions", (c) => {
    const viewParam = c.req.query("view");
    const view =
      viewParam === "recent" || viewParam === "conversations" || viewParam === "project"
        ? viewParam
        : "all";
    const projectId = c.req.query("projectId") || undefined;
    const search = c.req.query("q") || undefined;
    const includeArchived = c.req.query("includeArchived") === "true";
    const limitRaw = Number(c.req.query("limit") ?? 200);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 200;

    const sessions = repo
      .listSessions({ view, projectId, search, includeArchived, limit })
      .map((s) => sessionManager.enrichSessionSummary(s));

    return c.json({ sessions });
  });

  app.post("/api/sessions", async (c) => {
    const parsed = CreateSessionSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    const d = parsed.data;
    const id = crypto.randomUUID();
    if (d.nodeId) {
      if (!assertSafeNodeId(d.nodeId)) return c.json({ error: "Invalid nodeId" }, 400);
      try {
        const node = await sfClient.getNode(d.nodeId);
        if (!node) return c.json({ error: `Node not found: ${d.nodeId}` }, 404);
      } catch (err) {
        return nodeRouteError(c, err);
      }
    }

    try {
      if (d.kind === "project") {
        if (!d.projectId) {
          return c.json({ error: "projectId is required when kind is 'project'." }, 400);
        }
        const project = repo.getProject(d.projectId);
        if (!project) {
          return c.json({ error: `Project not found: ${d.projectId}` }, 404);
        }
        if (!project.nodeId) {
          return c.json(
            {
              error:
                "Local host projects are disabled (Pure Hub mode). Migrate project to a remote node.",
            },
            410,
          );
        }
        if (d.nodeId !== undefined && d.nodeId !== project.nodeId) {
          return c.json({ error: "nodeId does not match the project's node." }, 400);
        }

        const session = repo.createSession({
          id,
          kind: "project",
          projectId: project.id,
          workDir: ensureScratchDir(id),
          isScratch: true,
          nodeId: project.nodeId,
          title: d.title ?? "New Project Chat",
          adapterId: d.adapterId,
          model:
            d.model ??
            project.defaultModel ??
            (project.nodeId ? config.nodeOverrides[project.nodeId]?.defaultModel : undefined) ??
            config.defaultModel,
          thinkingLevel: d.thinkingLevel ?? null,
          permissionMode: d.permissionMode,
          externalSessionId: d.externalSessionId ?? null,
        });
        return c.json({ session }, 201);
      }

      // Conversation (chat outside project) — Pure Hub requires a remote node
      if (d.workDir) {
        return c.json(
          { error: "Binding sessions to local host directories is disabled (Pure Hub mode)." },
          410,
        );
      }
      if (!d.nodeId) {
        return c.json({ error: "nodeId is required (Pure Hub mode)." }, 400);
      }

      const session = repo.createSession({
        id,
        kind: "conversation",
        projectId: null,
        workDir: ensureScratchDir(id),
        isScratch: true,
        nodeId: d.nodeId,
        title: d.title ?? "New Conversation",
        adapterId: d.adapterId,
        model: d.model ?? config.nodeOverrides[d.nodeId]?.defaultModel ?? config.defaultModel,
        thinkingLevel: d.thinkingLevel ?? null,
        permissionMode: d.permissionMode,
        externalSessionId: d.externalSessionId ?? null,
      });
      return c.json({ session }, 201);
    } catch (err) {
      if (err instanceof PathSecurityError) {
        return c.json({ error: err.message }, 403);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get("/api/sessions/:id", (c) => {
    const turnLimitRaw = c.req.query("turnLimit");
    const turnLimitNum = turnLimitRaw ? Number(turnLimitRaw) : undefined;
    const turnLimit =
      turnLimitNum !== undefined && Number.isFinite(turnLimitNum) && turnLimitNum > 0
        ? Math.min(Math.max(Math.floor(turnLimitNum), 1), 200)
        : undefined;
    const sessionId = c.req.param("id");
    const detail = sessionManager.getSessionWithLiveState(sessionId, { turnLimit });
    if (!detail) {
      return c.json({ error: "Session not found" }, 404);
    }
    const agyRuntime = sessionManager.getAgyRuntimeState(sessionId);
    return c.json({ session: detail, agyRuntime });
  });

  app.get("/api/sessions/:id/turns", (c) => {
    const sessionId = c.req.param("id");
    const session = repo.getSession(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    const beforeSeqRaw = Number(c.req.query("beforeSeq"));
    if (!Number.isFinite(beforeSeqRaw)) {
      return c.json({ error: "beforeSeq query parameter is required" }, 400);
    }
    const limitRaw = c.req.query("limit");
    const limitNum = limitRaw ? Number(limitRaw) : 15;
    const limit = Number.isFinite(limitNum) && limitNum > 0 ? limitNum : 15;
    const page = repo.listTurnsBefore(sessionId, beforeSeqRaw, limit);
    return c.json(page);
  });

  app.patch("/api/sessions/:id", async (c) => {
    const sessionId = c.req.param("id");
    const parsed = UpdateSessionSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }

    const current = repo.getSession(sessionId);
    if (!current) {
      return c.json({ error: "Session not found" }, 404);
    }

    const d = parsed.data;
    if (d.workDir !== undefined) {
      return c.json(
        { error: "Binding sessions to local host directories is disabled (Pure Hub mode)." },
        410,
      );
    }
    if (d.nodeId === null) {
      return c.json({ error: "nodeId cannot be cleared in Pure Hub mode." }, 400);
    }
    if (d.nodeId) {
      if (!assertSafeNodeId(d.nodeId)) return c.json({ error: "Invalid nodeId" }, 400);
      try {
        const node = await sfClient.getNode(d.nodeId);
        if (!node) return c.json({ error: `Node not found: ${d.nodeId}` }, 404);
      } catch (err) {
        return nodeRouteError(c, err);
      }
    }
    if (d.nodeId !== undefined && sessionManager.isSessionActive(sessionId)) {
      return c.json({ error: "Cannot change the remote node while a turn is running." }, 409);
    }
    const changingWorkScope = d.projectId !== undefined;

    if (changingWorkScope) {
      if (sessionManager.isSessionActive(sessionId)) {
        return c.json(
          { error: "Cannot change session folder or project while a turn is running." },
          409,
        );
      }
      if (current.turnCount > 0) {
        return c.json(
          {
            error:
              "Working directory is locked after the first message to keep conversation history consistent. Start a new chat for a different folder.",
          },
          409,
        );
      }
    }

    try {
      let nextKind = current.kind;
      let nextProjectId = current.projectId;
      let nextNodeId = current.nodeId ?? null;

      if (d.projectId !== undefined) {
        if (d.projectId === null) {
          nextKind = "conversation";
          nextProjectId = null;
        } else {
          const project = repo.getProject(d.projectId);
          if (!project) {
            return c.json({ error: `Project not found: ${d.projectId}` }, 404);
          }
          if (!project.nodeId) {
            return c.json(
              {
                error:
                  "Local host projects are disabled (Pure Hub mode). Migrate project to a remote node.",
              },
              410,
            );
          }
          nextKind = "project";
          nextProjectId = project.id;
          nextNodeId = project.nodeId;
        }
      }
      // Explicit nodeId wins; switching to "Conversation" keeps the current node
      // so a remote chat stays on its machine.
      if (d.nodeId !== undefined) nextNodeId = d.nodeId;

      if (!nextNodeId) {
        return c.json({ error: "Sessions require a nodeId (Pure Hub mode)." }, 400);
      }

      if (nextKind === "project" && nextProjectId) {
        const proj = repo.getProject(nextProjectId);
        if (d.nodeId !== undefined && proj && nextNodeId !== (proj.nodeId ?? null)) {
          return c.json({ error: "nodeId does not match the project's node." }, 400);
        }
      }
      if (
        d.adapterId !== undefined &&
        current.turnCount > 0 &&
        (current.adapterId === "agy-acp") !== (d.adapterId === "agy-acp")
      ) {
        return c.json(
          {
            error:
              "Cannot switch between Antigravity ACP and Codex in an existing conversation. Start a new session instead.",
          },
          400,
        );
      }

      const nextWorkDir = ensureScratchDir(current.id);
      const nextIsScratch = true;
      const shouldLockTitle =
        d.title !== undefined && d.title.trim().length > 0 && d.title.trim() !== current.title;

      const updated = repo.updateSession(sessionId, {
        title: d.title,
        ...(shouldLockTitle ? { titleLocked: true } : {}),
        pinned: d.pinned,
        archived: d.archived,
        adapterId: d.adapterId,
        model: d.model,
        thinkingLevel: d.thinkingLevel,
        permissionMode: d.permissionMode,
        kind: nextKind,
        projectId: nextProjectId,
        workDir: nextWorkDir,
        isScratch: nextIsScratch,
        nodeId: nextNodeId,
      });

      if (updated && shouldLockTitle) {
        sessionManager.broadcastEvent({
          type: "session_updated",
          sessionId: updated.id,
          title: updated.title,
          updatedAt: updated.updatedAt,
          lastMessageAt: updated.lastMessageAt,
        });
      }

      return c.json({
        session: updated ? sessionManager.enrichSessionSummary(updated) : null,
      });
    } catch (err) {
      if (err instanceof PathSecurityError) {
        return c.json({ error: err.message }, 403);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete("/api/sessions/:id", async (c) => {
    const deleted = await sessionManager.deleteSessionSafe(c.req.param("id"));
    if (!deleted) {
      return c.json({ error: "Session not found" }, 404);
    }
    return c.json({ ok: true });
  });

  app.post("/api/sessions/:id/abort", (c) => {
    const ok = sessionManager.abortTurn(c.req.param("id"));
    return c.json({ ok });
  });

  // ---- Per-session message queue ----

  app.get("/api/sessions/:id/queue", (c) => {
    const sessionId = c.req.param("id");
    if (!repo.getSession(sessionId)) {
      return c.json({ error: "Session not found" }, 404);
    }
    return c.json({ items: repo.listQueuedMessages(sessionId) });
  });

  app.post("/api/sessions/:id/queue", async (c) => {
    const sessionId = c.req.param("id");
    const body = await c.req.json().catch(() => null);
    const parsed = EnqueueMessageSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid queue payload", issues: parsed.error.issues.slice(0, 5) },
        400,
      );
    }
    try {
      const item = sessionManager.enqueueMessage({ sessionId, ...parsed.data });
      return c.json({ item, items: repo.listQueuedMessages(sessionId) });
    } catch (err) {
      if (err instanceof SessionQueueError) {
        return c.json({ error: err.message }, err.status as 400 | 404 | 409);
      }
      throw err;
    }
  });

  app.delete("/api/sessions/:id/queue/:messageId", (c) => {
    const ok = sessionManager.removeQueuedMessage(c.req.param("id"), c.req.param("messageId"));
    if (!ok) {
      return c.json({ error: "Queued message not found" }, 404);
    }
    return c.json({ items: repo.listQueuedMessages(c.req.param("id")) });
  });

  app.post("/api/sessions/:id/queue/:messageId/send-now", async (c) => {
    try {
      const result = await sessionManager.sendQueuedNow(
        c.req.param("id"),
        c.req.param("messageId"),
      );
      return c.json(result);
    } catch (err) {
      if (err instanceof SessionQueueError) {
        return c.json({ error: err.message }, err.status as 400 | 404 | 409);
      }
      throw err;
    }
  });

  // ---- Revert, Context Stats, Compaction & Attachments ----

  app.post("/api/sessions/:id/revert", async (c) => {
    const sessionId = c.req.param("id");
    const body = await c.req.json().catch(() => null);
    const parsed = RevertSessionSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid revert payload", issues: parsed.error.issues.slice(0, 5) },
        400,
      );
    }
    try {
      const result = await sessionManager.revertToTurn(sessionId, parsed.data.turnId);
      return c.json(result);
    } catch (err) {
      if (err instanceof SessionRevertError) {
        return c.json({ error: err.message }, err.status as 400 | 404 | 409);
      }
      throw err;
    }
  });

  app.get("/api/sessions/:id/context-stats", (c) => {
    const sessionId = c.req.param("id");
    const session = repo.getSession(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    return c.json({ stats: logStore.getSessionContextStats(sessionId) });
  });

  app.post("/api/sessions/:id/compact", async (c) => {
    const sessionId = c.req.param("id");
    if (!config.tokenPlanApiKey) {
      return c.json(
        { error: "Missing Alibaba Token Plan API Key. Configure it in Settings first." },
        400,
      );
    }

    let preferredModel: string | undefined;
    try {
      const raw = (await c.req.json()) as { model?: unknown };
      if (typeof raw?.model === "string" && raw.model.trim()) {
        preferredModel = raw.model.trim();
      }
    } catch {
      // empty JSON body is fine
    }

    let availableModels: string[] | undefined;
    try {
      const catalog = await modelCatalog.getModels(config.tokenPlanApiKey);
      availableModels = catalog.models.map((m) => m.id);
    } catch {
      // fallback to default flash selection
    }

    try {
      const result = await sessionManager.compactSession({
        sessionId,
        apiKey: config.tokenPlanApiKey,
        preferredModel,
        availableModels,
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof SessionCompactionError) {
        return c.json({ error: err.message }, err.status as 400 | 404 | 409 | 502 | 503);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  });

  app.post("/api/sessions/:id/attachments", async (c) => {
    const sessionId = c.req.param("id");
    const session = repo.getSession(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }

    try {
      const form = await c.req.formData();
      const rawEntries = form.getAll("files");
      const files: File[] = [];
      for (const entry of rawEntries) {
        if (entry instanceof File) {
          files.push(entry);
        }
      }
      if (files.length === 0) {
        return c.json({ error: "No files provided in multipart field 'files'." }, 400);
      }
      if (files.length > MAX_UPLOAD_FILES) {
        return c.json({ error: `Maximum ${MAX_UPLOAD_FILES} files per message.` }, 400);
      }

      const dir = ensureAttachmentsDir(sessionId);
      const attachments: AttachedContext[] = [];

      for (const file of files) {
        if (file.size > MAX_UPLOAD_FILE_BYTES) {
          return c.json({ error: `File "${file.name}" exceeds 10 MB limit.` }, 400);
        }

        const originalName = (file.name || "attachment").trim() || "attachment";
        const safeBase = originalName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "file";
        const storedName = `${crypto.randomBytes(4).toString("hex")}-${safeBase}`;
        const diskPath = path.join(dir, storedName);

        const arrayBuf = await file.arrayBuffer();
        const buf = Buffer.from(arrayBuf);
        fs.writeFileSync(diskPath, buf, { mode: 0o600 });

        const mimeType = inferAttachmentMime(originalName, file.type);
        const selection = isLikelyTextAttachment(originalName, mimeType, buf)
          ? buf.toString("utf8").slice(0, MAX_INLINE_TEXT_CHARS)
          : undefined;

        attachments.push({
          path: diskPath,
          name: originalName,
          mimeType,
          size: buf.byteLength,
          kind: "upload",
          previewUrl: `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(storedName)}`,
          selection,
        });
      }

      return c.json({ attachments }, 201);
    } catch (err) {
      if (err instanceof PathSecurityError) {
        return c.json({ error: err.message }, 403);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get("/api/sessions/:id/attachments", (c) => {
    const sessionId = c.req.param("id");
    const session = repo.getSession(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    try {
      const dir = getAttachmentsDirIfExists(sessionId);
      if (!dir) {
        return c.json({ attachments: [] });
      }
      const items = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => {
          const storedName = e.name;
          // Stored names are `<hash>-<original>` (see upload route).
          const original = storedName.replace(/^[0-9a-f]{8}-/, "");
          const st = fs.statSync(path.join(dir, storedName));
          return {
            name: original,
            storedName,
            size: st.size,
            mtimeMs: st.mtimeMs,
            mimeType: inferAttachmentMime(original),
            previewUrl: `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(storedName)}`,
          };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      return c.json({ attachments: items });
    } catch (err) {
      if (err instanceof PathSecurityError) {
        return c.json({ error: err.message }, 404);
      }
      return c.json({ error: "Failed to list attachments" }, 400);
    }
  });

  app.get("/api/sessions/:id/attachments/:file", (c) => {
    const sessionId = c.req.param("id");
    const fileName = c.req.param("file");
    try {
      const filePath = resolveAttachmentPath(sessionId, fileName);
      const mime = inferAttachmentMime(fileName);
      const total = fs.statSync(filePath).size;
      const forceDownload = shouldForceDownloadAttachment(fileName);
      const downloadParam = c.req.query("download");
      const wantsDownload = forceDownload || downloadParam === "1" || downloadParam === "true";
      const headers: Record<string, string> = {
        "Content-Type": mime,
        "X-Content-Type-Options": "nosniff",
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, max-age=3600",
      };
      if (wantsDownload) {
        headers["Content-Disposition"] = buildAttachmentDisposition(fileName);
      }
      if (forceDownload) {
        // Active documents (HTML/JS/XML) are forced to download and sandboxed against same-origin XSS.
        headers["Content-Security-Policy"] = "default-src 'none'; sandbox";
      } else if (mime === "image/svg+xml") {
        // Isolate scripts inside inline-viewed SVG attachments from the main app origin.
        headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
      }
      const range = parseByteRange(c.req.header("range"), total);
      if (range) {
        const len = range.end - range.start + 1;
        const slice = Buffer.allocUnsafe(len);
        const fd = fs.openSync(filePath, "r");
        try {
          const bytesRead = fs.readSync(fd, slice, 0, len, range.start);
          const actualEnd = bytesRead > 0 ? range.start + bytesRead - 1 : range.start;
          headers["Content-Range"] = `bytes ${range.start}-${actualEnd}/${total}`;
          headers["Content-Length"] = String(bytesRead);
          return new Response(bytesRead === len ? slice : slice.subarray(0, bytesRead), {
            status: 206,
            headers,
          });
        } finally {
          fs.closeSync(fd);
        }
      }
      const buf = fs.readFileSync(filePath);
      headers["Content-Length"] = String(buf.length);
      return new Response(buf, { headers });
    } catch (err) {
      if (err instanceof PathSecurityError) {
        return c.json({ error: err.message }, 404);
      }
      return c.json({ error: "Failed to read attachment" }, 400);
    }
  });
}
