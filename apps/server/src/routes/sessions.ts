import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  CreateSessionSchema,
  CreateSessionTodoBodySchema,
  EnqueueMessageSchema,
  ReplaceSessionTodosBodySchema,
  RevertSessionSchema,
  StartTurnSchema,
  UpdateSessionSchema,
  UpdateSessionTodoBodySchema,
  type AdapterId,
  type AttachedContext,
  type ProjectRecord,
} from "@studio/protocol";
import type { Hono } from "hono";
import {
  coerceThinkingLevelForSpec,
  lookupProviderDefaultThinking,
  resolveCompatModelEffort,
} from "../agent/effort.js";
import {
  SessionCompactionError,
  SessionQueueError,
  SessionRevertError,
  SessionRunError,
} from "../agent/sessions.js";
import { compactTurnToolsForList } from "../db/compact-tools.js";
import { assertSafeNodeId } from "../nodes/paths.js";
import { PathSecurityError, parseByteRange } from "../workspace/fs.js";
import {
  MAX_INLINE_TEXT_CHARS,
  buildAttachmentDisposition,
  ensureAttachmentsDir,
  ensureScratchDir,
  getAttachmentsDirIfExists,
  inferAttachmentMime,
  isLikelyTextAttachment,
  resolveAttachmentPath,
  shouldForceDownloadAttachment,
} from "../workspace/security.js";
import { nodeRouteError, type ServerDeps } from "./deps.js";

const MAX_UPLOAD_FILES = 8;
const MAX_UPLOAD_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per file

export function registerSessionRoutes(app: Hono, deps: ServerDeps): void {
  const { config, repo, sfClient, sessionManager, logStore } = deps;

  app.get("/api/sessions", (c) => {
    const viewParam = c.req.query("view");
    const view =
      viewParam === "recent" || viewParam === "conversations" || viewParam === "project"
        ? viewParam
        : "all";
    const projectId = c.req.query("projectId") || undefined;
    const nodeId = c.req.query("nodeId") || undefined;
    const search = c.req.query("q") || undefined;
    const includeArchived = c.req.query("includeArchived") === "true";
    const limitRaw = Number(c.req.query("limit") ?? 200);
    const limit = Number.isFinite(limitRaw) ? limitRaw : 200;

    const sessions = repo
      .listSessions({ view, projectId, nodeId, search, includeArchived, limit })
      .map((s) => sessionManager.enrichSessionSummary(s));

    return c.json({ sessions });
  });

  const adapterFamilyOf = (id: string) =>
    id === "muse" ? "muse" : id === "agy-acp"
      ? "agy-acp"
      : id === "codex-openai"
        ? "codex-openai"
        : id === "claude-code"
          ? "claude-code"
          : "token-plan";

  const allowsGlobalDefaultThinkingMap = (adapterId: AdapterId): boolean => {
    if (adapterId === "agy-acp" || adapterId === "codex-openai") return true;
    if (adapterId === "claude-code") {
      return !deps.claudeCodeService || deps.claudeCodeService.getProfiles().length === 0;
    }
    if (adapterId === "codex") {
      return !deps.openAiCompatService || deps.openAiCompatService.getProfiles().length === 0;
    }
    return false;
  };

  const resolveNewSessionDefaults = (opts: {
    project?: ProjectRecord | null;
    nodeId?: string | null;
    adapterId?: AdapterId;
    accountId?: string;
    model?: string;
    thinkingLevel?: string;
  }): {
    adapterId: AdapterId;
    accountId: string | null;
    model: string;
    thinkingLevel: string | null;
  } => {
    config.refreshOrder?.();
    const nodeOv = opts.nodeId ? config.nodeOverrides?.[opts.nodeId] : undefined;
    const configured: {
      adapterId: AdapterId;
      model: string;
      thinkingLevel: string | null;
    } = opts.project?.defaultModel
      ? {
          adapterId: opts.project.defaultAdapter ?? "codex",
          model: opts.project.defaultModel,
          thinkingLevel: opts.project.defaultThinkingLevel ?? null,
        }
      : nodeOv?.defaultModel
        ? {
            adapterId: nodeOv.defaultAdapter ?? "codex",
            model: nodeOv.defaultModel,
            thinkingLevel: nodeOv.defaultThinkingLevel ?? null,
          }
        : {
            adapterId: config.defaultAdapter ?? "codex",
            model: config.defaultModel,
            thinkingLevel: config.defaultThinkingLevel ?? null,
          };

    const adapterId: AdapterId = opts.adapterId ?? configured.adapterId;
    const accountId =
      opts.accountId ??
      (adapterId === "codex-openai"
        ? deps.codexOpenAiService?.getDefaultAccountId()
        : adapterId === "agy-acp"
          ? deps.agyManager?.getDefaultHubAccountId()
          : adapterId === "claude-code"
            ? deps.claudeCodeService?.getDefaultProfileId()
            : adapterId === "codex"
              ? deps.openAiCompatService?.getDefaultProfileId()
              : adapterId === "muse"
                ? deps.museService?.getDefaultAccountId()
                : undefined) ??
      null;

    if (
      adapterId === "muse" &&
      opts.accountId &&
      deps.museService &&
      !deps.museService.hasAccount(opts.accountId)
    ) {
      throw new Error(`MUSE_ACCOUNT_NOT_FOUND: Muse account "${opts.accountId}" does not exist.`);
    }
    if (
      adapterId === "claude-code" &&
      opts.accountId &&
      deps.claudeCodeService &&
      !deps.claudeCodeService.hasProfile(opts.accountId)
    ) {
      throw new Error(`Anthropic Compat profile "${opts.accountId}" does not exist.`);
    }
    if (
      adapterId === "codex" &&
      opts.accountId &&
      deps.openAiCompatService &&
      !deps.openAiCompatService.hasProfile(opts.accountId)
    ) {
      throw new Error(`OpenAI Compat profile "${opts.accountId}" does not exist.`);
    }

    const sameFamily = adapterFamilyOf(adapterId) === adapterFamilyOf(configured.adapterId);
    const supportsThinking =
      adapterId === "agy-acp" ||
      adapterId === "codex-openai" ||
      adapterId === "claude-code" ||
      adapterId === "codex";

    const claudeProfileModels =
      adapterId === "claude-code"
        ? (deps.claudeCodeService?.getModels(accountId ?? undefined) ?? [])
        : [];
    const canReuseConfiguredClaudeModel =
      sameFamily &&
      (accountId === deps.claudeCodeService?.getDefaultProfileId() ||
        claudeProfileModels.some((m) => m.id === configured.model));

    const openAiCompatProfileModels =
      adapterId === "codex" && deps.openAiCompatService
        ? deps.openAiCompatService.getModels(accountId ?? undefined)
        : [];
    const canReuseConfiguredOpenAiCompatModel =
      sameFamily &&
      (accountId === deps.openAiCompatService?.getDefaultProfileId() ||
        openAiCompatProfileModels.some((m) => m.id === configured.model));

    let model: string;
    if (opts.model) {
      model = opts.model;
    } else if (adapterId === "claude-code") {
      model = canReuseConfiguredClaudeModel
        ? configured.model
        : (deps.claudeCodeService?.getDefaultModel(accountId ?? undefined) ?? "claude-sonnet-4-6");
    } else if (adapterId === "codex" && deps.openAiCompatService) {
      model = canReuseConfiguredOpenAiCompatModel
        ? configured.model
        : deps.openAiCompatService.getDefaultModel(accountId ?? undefined);
    } else if (sameFamily && configured.model) {
      model = configured.model;
    } else if (adapterId === "muse") {
      model = "Muse Web";
    } else if ((adapterId === "codex-openai" || adapterId === "agy-acp") &&
      config.pinnedModelsByProvider?.[adapterId]) {
      model = config.pinnedModelsByProvider[adapterId]!.model;
    } else if (adapterId === "codex-openai") {
      model = deps.codexOpenAiService?.getCachedDefaultModel(accountId ?? undefined) ?? "gpt-5.4";
    } else if (adapterId === "agy-acp") {
      model =
        deps.agyManager?.getCachedDefaultModel(opts.nodeId, accountId) ??
        "gemini-2.5-pro";
    } else {
      model =
        !config.defaultAdapter || adapterFamilyOf(config.defaultAdapter) === "token-plan"
          ? config.defaultModel
          : "glm-5.3";
    }

    if (!model || (!opts.model && !opts.project?.defaultModel && !nodeOv?.defaultModel &&
      (adapterId === "codex-openai" || adapterId === "agy-acp") &&
      config.enabledModelsByProvider?.[adapterId] && !config.pinnedModelsByProvider?.[adapterId])) {
      throw new Error("Không có model đang bật cho provider này.");
    }
    const compatEffort = resolveCompatModelEffort({
      adapterId,
      modelId: model,
      accountId,
      claudeCodeService: deps.claudeCodeService,
      openAiCompatService: deps.openAiCompatService,
    });
    const candidateThinking =
      opts.thinkingLevel ??
      (sameFamily && model === configured.model ? configured.thinkingLevel : null);
    let thinkingLevel = !supportsThinking
      ? null
      : compatEffort
        ? (coerceThinkingLevelForSpec(candidateThinking, compatEffort.spec, {
            modelId: model,
            engine: compatEffort.engine,
            providerId: compatEffort.providerId,
          }) ?? null)
        : candidateThinking;
    if (thinkingLevel == null && supportsThinking && allowsGlobalDefaultThinkingMap(adapterId)) {
      const configuredDefault = lookupProviderDefaultThinking(
        config.defaultThinkingByProvider,
        adapterId,
        model,
      );
      if (configuredDefault) {
        thinkingLevel = compatEffort
          ? (coerceThinkingLevelForSpec(configuredDefault, compatEffort.spec, {
              modelId: model,
              engine: compatEffort.engine,
              providerId: compatEffort.providerId,
            }) ?? null)
          : configuredDefault;
      }
    }

    return { adapterId, accountId, model, thinkingLevel };
  };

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

        const resolved = resolveNewSessionDefaults({
          project,
          nodeId: project.nodeId,
          adapterId: d.adapterId,
          accountId: d.accountId,
          model: d.model,
          thinkingLevel: d.thinkingLevel,
        });
        const session = repo.createSession({
          id,
          kind: "project",
          projectId: project.id,
          workDir: ensureScratchDir(id),
          isScratch: true,
          nodeId: project.nodeId,
          title: d.title ?? "New Project Chat",
          adapterId: resolved.adapterId,
          accountId: resolved.accountId,
          model: resolved.model,
          thinkingLevel: resolved.thinkingLevel,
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

      const resolved = resolveNewSessionDefaults({
        nodeId: d.nodeId,
        adapterId: d.adapterId,
        accountId: d.accountId,
        model: d.model,
        thinkingLevel: d.thinkingLevel,
      });
      const session = repo.createSession({
        id,
        kind: "conversation",
        projectId: null,
        workDir: ensureScratchDir(id),
        isScratch: true,
        nodeId: d.nodeId,
        title: d.title ?? "New Conversation",
        adapterId: resolved.adapterId,
        accountId: resolved.accountId,
        model: resolved.model,
        thinkingLevel: resolved.thinkingLevel,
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
    const compactTools =
      c.req.query("compactTools") === "1" || c.req.query("compactTools") === "true";
    const includeMeta =
      c.req.query("includeMeta") === "1" || c.req.query("includeMeta") === "true";
    const sessionId = c.req.param("id");
    const detail = sessionManager.getSessionWithLiveState(sessionId, { turnLimit });
    if (!detail) {
      return c.json({ error: "Session not found" }, 404);
    }
    const responseSession = compactTools
      ? { ...detail, turns: detail.turns.map(compactTurnToolsForList) }
      : detail;
    const agyRuntime = sessionManager.getAgyRuntimeState(sessionId);
    if (!includeMeta) {
      return c.json({ session: responseSession, agyRuntime });
    }
    return c.json({
      session: responseSession,
      agyRuntime,
      queue: repo.listQueuedMessages(sessionId),
      todos: repo.listSessionTodos(sessionId),
      tasks: deps.taskManager.listTasks(sessionId),
      schedules: deps.scheduleManager.listJobs(sessionId),
      wakeupPaused: deps.wakeupDispatcher.getPausedState(sessionId),
      subagents: detail.sessionType !== "sub" ? deps.subagentManager.listSubagents(sessionId) : [],
    });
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
    const compactTools =
      c.req.query("compactTools") === "1" || c.req.query("compactTools") === "true";
    const page = repo.listTurnsBefore(sessionId, beforeSeqRaw, limit);
    return c.json(
      compactTools ? { ...page, turns: page.turns.map(compactTurnToolsForList) } : page,
    );
  });

  app.get("/api/sessions/:id/turns/:turnId/tools/:toolId", (c) => {
    const sessionId = c.req.param("id");
    const turnId = c.req.param("turnId");
    const toolId = c.req.param("toolId");
    const turn = repo.getTurnById(sessionId, turnId);
    if (!turn) {
      return c.json({ error: "Turn not found" }, 404);
    }
    const tool = turn.tools.find((t) => t.id === toolId);
    if (!tool) {
      return c.json({ error: "Tool trace not found" }, 404);
    }
    return c.json({ tool });
  });

  app.get("/api/sessions/:id/subagents", (c) => {
    const sessionId = c.req.param("id");
    const session = repo.getSession(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    return c.json({ subagents: deps.subagentManager.listSubagents(sessionId) });
  });

  app.get("/api/sessions/:id/todos", (c) => {
    const sessionId = c.req.param("id");
    const session = repo.getSession(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    return c.json({ items: repo.listSessionTodos(sessionId) });
  });

  app.put("/api/sessions/:id/todos", async (c) => {
    const sessionId = c.req.param("id");
    const session = repo.getSession(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = ReplaceSessionTodosBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues.map((i) => i.message).join("; ") || "Invalid todo payload" },
        400,
      );
    }
    try {
      const items = repo.replaceSessionTodos(sessionId, parsed.data.items);
      sessionManager.broadcastEvent({ type: "session_todos_updated", sessionId, items });
      return c.json({ items });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/sessions/:id/todos", async (c) => {
    const sessionId = c.req.param("id");
    const session = repo.getSession(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = CreateSessionTodoBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues.map((i) => i.message).join("; ") || "Invalid todo item" },
        400,
      );
    }
    try {
      const { item, items } = repo.addSessionTodo(sessionId, parsed.data);
      sessionManager.broadcastEvent({ type: "session_todos_updated", sessionId, items });
      return c.json({ item, items });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.patch("/api/sessions/:id/todos/:todoId", async (c) => {
    const sessionId = c.req.param("id");
    const todoId = decodeURIComponent(c.req.param("todoId")).trim();
    const session = repo.getSession(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    const body = await c.req.json().catch(() => null);
    const parsed = UpdateSessionTodoBodySchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues.map((i) => i.message).join("; ") || "Invalid todo update" },
        400,
      );
    }
    try {
      const { item, items } = repo.updateSessionTodo(sessionId, todoId, parsed.data);
      if (!item) {
        return c.json({ error: "Todo item not found" }, 404);
      }
      sessionManager.broadcastEvent({ type: "session_todos_updated", sessionId, items });
      return c.json({ item, items });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.delete("/api/sessions/:id/todos/:todoId", (c) => {
    const sessionId = c.req.param("id");
    const todoId = decodeURIComponent(c.req.param("todoId")).trim();
    const session = repo.getSession(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    const { deleted, items } = repo.deleteSessionTodo(sessionId, todoId);
    if (deleted) {
      sessionManager.broadcastEvent({ type: "session_todos_updated", sessionId, items });
    }
    return c.json({ ok: true, deleted, items });
  });

  app.delete("/api/sessions/:id/todos", (c) => {
    const sessionId = c.req.param("id");
    const session = repo.getSession(sessionId);
    if (!session) {
      return c.json({ error: "Session not found" }, 404);
    }
    const scopeParam = c.req.query("scope");
    const scope: "all" | "completed" = scopeParam === "completed" ? "completed" : "all";
    const { removed, items } = repo.clearSessionTodos(sessionId, scope);
    if (removed > 0) {
      sessionManager.broadcastEvent({ type: "session_todos_updated", sessionId, items });
    }
    return c.json({ removed, items });
  });

  app.post("/api/sessions/:id/subagents/:subId/send", async (c) => {
    const sessionId = c.req.param("id");
    const subId = c.req.param("subId");
    const parent = repo.getSession(sessionId);
    if (!parent) {
      return c.json({ error: "Session not found" }, 404);
    }
    const body = (await c.req.json().catch(() => null)) as {
      message?: unknown;
      mode?: unknown;
    } | null;
    const message = typeof body?.message === "string" ? body.message.trim() : "";
    if (!message) {
      return c.json({ error: "message is required" }, 400);
    }
    const mode =
      body?.mode === "queue" || body?.mode === "graceful" || body?.mode === "force"
        ? body.mode
        : undefined;
    try {
      const result = await deps.subagentManager.sendToSubagent(
        { sessionId: parent.id, permissionMode: parent.permissionMode },
        { subagentId: subId, message, mode, trigger: "user" },
      );
      return c.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /not found/i.test(msg) ? 404 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.post("/api/sessions/:id/subagents/:subId/stop", async (c) => {
    const sessionId = c.req.param("id");
    const subId = c.req.param("subId");
    const parent = repo.getSession(sessionId);
    if (!parent) {
      return c.json({ error: "Session not found" }, 404);
    }
    try {
      const result = await deps.subagentManager.stopSubagent(
        { sessionId: parent.id },
        subId,
      );
      return c.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /not found/i.test(msg) ? 404 : 400;
      return c.json({ error: msg }, status);
    }
  });

  app.post("/api/sessions/:id/subagents/:subId/close", async (c) => {
    const sessionId = c.req.param("id");
    const subId = c.req.param("subId");
    const parent = repo.getSession(sessionId);
    if (!parent) {
      return c.json({ error: "Session not found" }, 404);
    }
    try {
      const result = await deps.subagentManager.closeSubagent(
        { sessionId: parent.id },
        subId,
      );
      return c.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /not found/i.test(msg) ? 404 : 400;
      return c.json({ error: msg }, status);
    }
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
      const familyOf = (id: string) =>
        id === "muse" ? "muse" : id === "agy-acp"
          ? "agy-acp"
          : id === "codex-openai"
            ? "codex-openai"
            : id === "claude-code"
              ? "claude-code"
              : "token-plan";
      const nextAdapterId = d.adapterId ?? current.adapterId;
      if (
        nextAdapterId === "muse" &&
        d.accountId !== undefined &&
        d.accountId !== null &&
        deps.museService &&
        !deps.museService.hasAccount(d.accountId)
      ) {
        return c.json({ error: `MUSE_ACCOUNT_NOT_FOUND: Muse account "${d.accountId}" does not exist.` }, 400);
      }
      if (
        nextAdapterId === "claude-code" &&
        d.accountId !== undefined &&
        d.accountId !== null &&
        deps.claudeCodeService &&
        !deps.claudeCodeService.hasProfile(d.accountId)
      ) {
        return c.json({ error: `Anthropic Compat profile "${d.accountId}" does not exist.` }, 400);
      }
      if (
        nextAdapterId === "codex" &&
        d.accountId !== undefined &&
        d.accountId !== null &&
        deps.openAiCompatService &&
        !deps.openAiCompatService.hasProfile(d.accountId)
      ) {
        return c.json({ error: `OpenAI Compat profile "${d.accountId}" does not exist.` }, 400);
      }
      const switchingFamily =
        d.adapterId !== undefined && familyOf(current.adapterId) !== familyOf(d.adapterId);
      const switchingCodexAccount =
        !switchingFamily &&
        nextAdapterId === "codex-openai" &&
        d.accountId !== undefined &&
        (d.accountId ?? undefined) !== current.accountId;
      const switchingClaudeAccount =
        !switchingFamily &&
        nextAdapterId === "claude-code" &&
        d.accountId !== undefined &&
        (d.accountId ?? undefined) !== current.accountId;
      const switchingOpenAiCompatAccount =
        !switchingFamily &&
        nextAdapterId === "codex" &&
        d.accountId !== undefined &&
        (d.accountId ?? undefined) !== current.accountId;
      const switchingMuseAccount =
        !switchingFamily &&
        nextAdapterId === "muse" &&
        d.accountId !== undefined &&
        (d.accountId ?? undefined) !== current.accountId;
      // Provider/account switches are allowed while a turn is running: the active
      // turn keeps its own adapter/model snapshot (stored on the turn row), so the
      // new selection only applies to the next turn. Only block during compaction.
      if (
        (switchingFamily ||
          switchingCodexAccount ||
          switchingClaudeAccount ||
          switchingOpenAiCompatAccount ||
          switchingMuseAccount) &&
        sessionManager.isSessionCompacting?.(sessionId)
      ) {
        return c.json(
          {
            error: switchingCodexAccount
              ? "Cannot switch Codex account while compaction is running."
              : switchingClaudeAccount
                ? "Cannot switch Anthropic Compat profile while compaction is running."
                : switchingOpenAiCompatAccount
                  ? "Cannot switch OpenAI Compat profile while compaction is running."
                  : switchingMuseAccount
                    ? "Cannot switch Muse account while compaction is running."
                    : "Cannot switch AI provider while compaction is running.",
          },
          409,
        );
      }

      const effectivePerm = d.permissionMode ?? current.permissionMode;
      const normalizedPermissionMode =
        switchingFamily &&
        nextAdapterId !== "agy-acp" &&
        (effectivePerm === "default" || effectivePerm === "auto" || effectivePerm === "dontAsk")
          ? "acceptEdits"
          : d.permissionMode;
      const nextTargetModelId = d.model ?? current.model;
      const nextTargetAccountId =
        d.accountId !== undefined ? (d.accountId ?? undefined) : current.accountId;
      const nextCompatEffort = resolveCompatModelEffort({
        adapterId: nextAdapterId,
        modelId: nextTargetModelId,
        accountId: nextTargetAccountId,
        claudeCodeService: deps.claudeCodeService,
        openAiCompatService: deps.openAiCompatService,
      });
      const clearEffortForModel = Boolean(nextCompatEffort && !nextCompatEffort.spec.supported);
      let normalizedThinkingLevel: string | null | undefined;
      if (d.thinkingLevel !== undefined) {
        normalizedThinkingLevel = clearEffortForModel
          ? null
          : nextCompatEffort && d.thinkingLevel !== null
            ? (coerceThinkingLevelForSpec(d.thinkingLevel, nextCompatEffort.spec, {
                modelId: nextTargetModelId,
                engine: nextCompatEffort.engine,
                providerId: nextCompatEffort.providerId,
              }) ?? null)
            : d.thinkingLevel;
      } else if (
        switchingFamily ||
        switchingClaudeAccount ||
        switchingOpenAiCompatAccount ||
        clearEffortForModel
      ) {
        normalizedThinkingLevel = null;
      } else if (
        d.model !== undefined &&
        d.model !== current.model &&
        nextCompatEffort &&
        current.thinkingLevel
      ) {
        const coerced =
          coerceThinkingLevelForSpec(current.thinkingLevel, nextCompatEffort.spec, {
            modelId: nextTargetModelId,
            engine: nextCompatEffort.engine,
            providerId: nextCompatEffort.providerId,
          }) ?? null;
        if (coerced !== current.thinkingLevel) {
          normalizedThinkingLevel = coerced;
        }
      }

      const effectiveNextThinking =
        normalizedThinkingLevel === undefined ? current.thinkingLevel : normalizedThinkingLevel;
      if (
        d.thinkingLevel === undefined &&
        effectiveNextThinking == null &&
        !clearEffortForModel &&
        allowsGlobalDefaultThinkingMap(nextAdapterId) &&
        (switchingFamily ||
          switchingClaudeAccount ||
          switchingOpenAiCompatAccount ||
          (d.model !== undefined && d.model !== current.model))
      ) {
        const configuredDefault = lookupProviderDefaultThinking(
          config.defaultThinkingByProvider,
          nextAdapterId,
          nextTargetModelId,
        );
        if (configuredDefault) {
          const resolved = nextCompatEffort
            ? coerceThinkingLevelForSpec(configuredDefault, nextCompatEffort.spec, {
                modelId: nextTargetModelId,
                engine: nextCompatEffort.engine,
                providerId: nextCompatEffort.providerId,
              })
            : configuredDefault;
          if (resolved) normalizedThinkingLevel = resolved;
        }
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
        accountId: d.accountId,
        model: d.model,
        thinkingLevel: normalizedThinkingLevel,
        permissionMode: normalizedPermissionMode,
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

  app.post("/api/sessions/:id/turns", async (c) => {
    const sessionId = c.req.param("id");
    const body = await c.req.json().catch(() => null);
    const parsed = StartTurnSchema.safeParse(body);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid turn payload", issues: parsed.error.issues.slice(0, 5) },
        400,
      );
    }
    try {
      const result = await sessionManager.startTurnHttp({
        sessionId,
        clientTurnId: parsed.data.clientTurnId,
        prompt: parsed.data.prompt,
        adapterId: parsed.data.adapterId,
        accountId: parsed.data.accountId,
        model: parsed.data.model,
        thinkingLevel: parsed.data.thinkingLevel,
        permissionMode: parsed.data.permissionMode,
        apiKey: "",
        globalSystemPrompt: config.systemPrompt,
        attachedContext: parsed.data.attachedContext,
      });
      return c.json(result, result.deduplicated ? 200 : 202);
    } catch (err) {
      if (err instanceof SessionRunError) {
        return c.json(
          { error: err.message, code: err.code },
          err.status as 400 | 403 | 404 | 409 | 503,
        );
      }
      throw err;
    }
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
    const body = (await c.req.json().catch(() => ({}))) as { force?: unknown };
    try {
      const result = await sessionManager.sendQueuedNow(
        c.req.param("id"),
        c.req.param("messageId"),
        { force: body?.force === true },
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
    return c.json({
      stats: logStore.getSessionContextStats(sessionId, session.adapterId, session.compactedAt),
    });
  });

  app.post("/api/sessions/:id/compact", async (c) => {
    const sessionId = c.req.param("id");

    let preferredModel: string | undefined;
    try {
      const raw = (await c.req.json()) as { model?: unknown };
      if (typeof raw?.model === "string" && raw.model.trim()) {
        preferredModel = raw.model.trim();
      }
    } catch {
      // empty JSON body is fine
    }

    try {
      const result = await sessionManager.compactSession({
        sessionId,
        apiKey: "",
        preferredModel,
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
