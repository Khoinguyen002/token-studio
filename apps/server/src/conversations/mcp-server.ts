import crypto from "node:crypto";
import path from "node:path";
import {
  AdapterIdSchema,
  type ConversationsMcpConfig,
  type SessionDetail,
  type SessionSummary,
  type StoredTurn,
} from "@studio/protocol";
import type { Context } from "hono";
import { z } from "zod";
import type { TurnToolGate } from "../agent/turn-tool-gate.js";
import type { StudioRepository } from "../db/repository.js";
import { redactString, type RedactContext } from "../logging/redact.js";
import type { LogStore } from "../logging/store.js";

const MCP_TOKEN_GRACE_MS = 5_000;
const MCP_TOKEN_ENV_VAR = "STUDIO_CONV_MCP_TOKEN";
const SELF_HISTORY_TOOL_RE =
  /(?:^|:)(?:conversation_(?:search|read_turn)|search_conversations|get_conversation|read_conversation_turn)$/i;

export interface ConversationsMcpTurnContext {
  token: string;
  sessionId: string;
  turnId: string;
  scopedProjectId?: string;
  turnGate?: TurnToolGate;
  graceTimer?: NodeJS.Timeout;
  revoked?: boolean;
}

const SearchConversationsArgsSchema = z.object({
  query: z.string().trim().max(200).optional(),
  sessionId: z.string().trim().min(4).max(120).optional(),
  projectId: z.string().trim().min(1).max(120).optional(),
  projectName: z.string().trim().min(1).max(120).optional(),
  nodeId: z.string().trim().min(1).max(120).optional(),
  adapterId: AdapterIdSchema.optional(),
  includeSubagents: z.boolean().optional(),
  includeArchived: z.boolean().optional(),
  limit: z.number().int().min(1).max(30).optional(),
  offset: z.number().int().min(0).max(1000).optional(),
});

const GetConversationArgsSchema = z.object({
  sessionId: z.string().trim().min(4).max(120),
  turnLimit: z.number().int().min(1).max(100).optional(),
  turnOffset: z.number().int().min(0).max(10_000).optional(),
  order: z.enum(["asc", "desc"]).optional(),
});

const ReadConversationTurnArgsSchema = z.object({
  sessionId: z.string().trim().min(4).max(120),
  seq: z.number().int().min(1).optional(),
  turnId: z.string().trim().min(1).max(120).optional(),
  includeTools: z.boolean().optional(),
  includeThinking: z.boolean().optional(),
  includeLlmTrace: z.boolean().optional(),
  maxChars: z
    .number()
    .int()
    .transform((n) => Math.min(40_000, Math.max(500, n)))
    .optional(),
  offset: z.number().int().min(0).optional(),
  toolOffset: z.number().int().min(0).optional(),
  toolLimit: z.number().int().min(1).max(60).optional(),
  toolOutputMaxChars: z
    .number()
    .int()
    .transform((n) => Math.min(4000, Math.max(200, n)))
    .optional(),
});

function jsonRpcResult(id: string | number | null, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: string | number | null, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function mcpToolOk(payload: unknown) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    isError: false,
  };
}

function mcpToolErr(message: string) {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

function clipPreview(raw: string, maxLen: number, redactContext?: RedactContext): string {
  const normalized = redactString(raw, redactContext).replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1)}…` : normalized;
}

function extractMatchSnippet(text: string, query: string, radius = 140): string {
  const lower = text.toLowerCase();
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  let idx = lower.indexOf(query.trim().toLowerCase());
  let matchLen = query.trim().length;
  if (idx < 0) {
    for (const tok of tokens) {
      const i = lower.indexOf(tok);
      if (i >= 0) {
        idx = i;
        matchLen = tok.length;
        break;
      }
    }
  }
  if (idx < 0) {
    return clipPreview(text, radius * 2);
  }
  const start = Math.max(0, idx - radius);
  const end = Math.min(text.length, idx + matchLen + radius);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  return `${prefix}${text.slice(start, end).replace(/\s+/g, " ").trim()}${suffix}`;
}

export class ConversationsMcpServer {
  private readonly portProvider: () => number;
  private readonly repo: StudioRepository;
  private readonly logStore?: LogStore;
  private readonly redactContext?: RedactContext;
  private readonly getLiveSession?: (sessionId: string) => SessionDetail | null;
  private readonly getActiveStatus?: (sessionId: string) => "queued" | "running" | undefined;
  private readonly tokens = new Map<string, ConversationsMcpTurnContext>();

  constructor(opts: {
    portProvider: () => number;
    repo: StudioRepository;
    logStore?: LogStore;
    redactContext?: RedactContext;
    getLiveSession?: (sessionId: string) => SessionDetail | null;
    getActiveStatus?: (sessionId: string) => "queued" | "running" | undefined;
  }) {
    this.portProvider = opts.portProvider;
    this.repo = opts.repo;
    this.logStore = opts.logStore;
    this.redactContext = opts.redactContext;
    this.getLiveSession = opts.getLiveSession;
    this.getActiveStatus = opts.getActiveStatus;
  }

  registerTurnToken(params: {
    sessionId: string;
    turnId: string;
    scopedProjectId?: string;
    turnGate?: TurnToolGate;
  }): ConversationsMcpConfig {
    const token = `ts-conv-${crypto.randomBytes(24).toString("hex")}`;
    this.tokens.set(token, {
      token,
      sessionId: params.sessionId,
      turnId: params.turnId,
      scopedProjectId: params.scopedProjectId,
      turnGate: params.turnGate,
    });
    return {
      url: `http://127.0.0.1:${this.portProvider()}/internal/conversations-mcp`,
      bearerToken: token,
      envVarName: MCP_TOKEN_ENV_VAR,
    };
  }

  revokeTurnToken(token: string): void {
    const entry = this.tokens.get(token);
    if (!entry) return;
    entry.revoked = true;
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    entry.graceTimer = setTimeout(() => {
      this.tokens.delete(token);
    }, MCP_TOKEN_GRACE_MS);
    entry.graceTimer.unref?.();
  }

  getActiveEphemeralSecrets(): Array<{ value: string; mask: string }> {
    return [...this.tokens.values()].map((e) => ({
      value: e.token,
      mask: `ts-conv-…${e.token.slice(-4)}`,
    }));
  }

  disposeAll(): void {
    for (const entry of this.tokens.values()) {
      if (entry.graceTimer) clearTimeout(entry.graceTimer);
    }
    this.tokens.clear();
  }

  private resolveSessionByIdOrPrefix(
    rawSessionId: string,
    scopedProjectId?: string,
  ): { ok: true; session: SessionSummary } | { ok: false; error: string } {
    const trimmed = rawSessionId.trim();
    const exact = this.repo.getSession(trimmed);
    if (exact) {
      if (scopedProjectId && exact.projectId !== scopedProjectId) {
        return {
          ok: false,
          error:
            "Access denied: conversation belongs to a different project (restricted to current project).",
        };
      }
      return { ok: true, session: exact };
    }

    if (trimmed.length < 6) {
      return {
        ok: false,
        error: `Session "${trimmed}" not found (use full UUID or at least 6 characters for prefix lookup).`,
      };
    }

    const rawCandidates = this.repo.findSessionsByIdPrefix(trimmed, {
      includeSubagents: true,
      includeArchived: true,
      limit: scopedProjectId ? 25 : 6,
    });
    const candidates = rawCandidates
      .filter((s) => !scopedProjectId || s.projectId === scopedProjectId)
      .slice(0, 6);
    if (candidates.length === 0) {
      return { ok: false, error: `Conversation not found for sessionId "${trimmed}".` };
    }
    if (candidates.length === 1) {
      return { ok: true, session: candidates[0]! };
    }
    const list = candidates
      .map((s) => `${s.id} ("${redactString(s.title, this.redactContext)}")`)
      .join(", ");
    return {
      ok: false,
      error: `Ambiguous sessionId prefix "${trimmed}" matched multiple conversations: ${list}`,
    };
  }

  private getToolDefinitions() {
    const ro = {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    };
    return [
      {
        name: "search_conversations",
        description:
          "Search or list K Studio conversations across the Hub by keyword (FTS5 full-text across prompts, responses, errors, tool calls, and titles) or filter by sessionId/projectId/projectName/nodeId/adapterId. Replaces ad-hoc SQLite scripts when inspecting or reviewing conversations.",
        annotations: ro,
        inputSchema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Optional search keyword/phrase. If omitted, lists recent matching conversations.",
            },
            sessionId: {
              type: "string",
              description: "Optional K Studio session UUID or unambiguous >=6-char prefix.",
            },
            projectId: { type: "string", description: "Filter by K Studio project ID." },
            projectName: { type: "string", description: "Filter by project name substring." },
            nodeId: { type: "string", description: "Filter by remote node ID." },
            adapterId: {
              type: "string",
              enum: ["claude-code", "codex", "codex-openai", "opencode", "acp", "agy-acp", "muse"],
              description: "Filter by engine adapter ID.",
            },
            includeSubagents: {
              type: "boolean",
              description: "Include subagent ('sub') sessions (default false).",
            },
            includeArchived: {
              type: "boolean",
              description: "Include archived conversations (default false).",
            },
            limit: {
              type: "integer",
              minimum: 1,
              maximum: 30,
              description: "Max results to return (default 10, max 30).",
            },
            offset: {
              type: "integer",
              minimum: 0,
              description: "Result offset for pagination (default 0).",
            },
          },
        },
      },
      {
        name: "get_conversation",
        description:
          "Inspect a K Studio conversation by sessionId (full UUID or >=6-char prefix): returns metadata, child subagents, and a paginated index of turns with status, model, tool counts, and previews.",
        annotations: ro,
        inputSchema: {
          type: "object",
          properties: {
            sessionId: {
              type: "string",
              description: "K Studio session UUID or unambiguous >=6-char prefix.",
            },
            turnLimit: {
              type: "integer",
              minimum: 1,
              maximum: 100,
              description: "Max turn summaries to return (default 30).",
            },
            turnOffset: {
              type: "integer",
              minimum: 0,
              description: "0-based offset into the session's turns (default 0).",
            },
            order: {
              type: "string",
              enum: ["asc", "desc"],
              description: "Turn order: 'asc' (oldest first, default) or 'desc' (newest first).",
            },
          },
          required: ["sessionId"],
        },
      },
      {
        name: "read_conversation_turn",
        description:
          "Read the full redacted prompt, attachment metadata, assistant response, optional thinking, tool calls/outputs, and optional LLM trace for a specific turn in any K Studio conversation.",
        annotations: ro,
        inputSchema: {
          type: "object",
          properties: {
            sessionId: {
              type: "string",
              description: "K Studio session UUID or unambiguous >=6-char prefix.",
            },
            seq: {
              type: "integer",
              minimum: 1,
              description: "1-based turn sequence number. If both seq and turnId are omitted, reads the latest turn.",
            },
            turnId: {
              type: "string",
              description: "Specific turn UUID (alternative to seq).",
            },
            includeTools: {
              type: "boolean",
              description: "Include tool calls and output snippets (default true).",
            },
            includeThinking: {
              type: "boolean",
              description: "Include model thinking/reasoning text (default false).",
            },
            includeLlmTrace: {
              type: "boolean",
              description: "Include compact LLM request & warning/error log summary from LogStore (default false).",
            },
            maxChars: {
              type: "integer",
              minimum: 500,
              maximum: 40_000,
              description: "Max characters of assistant response text per call (default 16000).",
            },
            offset: {
              type: "integer",
              minimum: 0,
              description: "Character offset into assistant response text for pagination (default 0).",
            },
            toolOffset: {
              type: "integer",
              minimum: 0,
              description: "0-based offset into turn's tool list (default 0).",
            },
            toolLimit: {
              type: "integer",
              minimum: 1,
              maximum: 60,
              description: "Max tools per call (default 30, max 60).",
            },
            toolOutputMaxChars: {
              type: "integer",
              minimum: 200,
              maximum: 4000,
              description: "Max characters per tool output snippet (default 600).",
            },
          },
          required: ["sessionId"],
        },
      },
    ];
  }

  private async handleToolCall(
    ctx: ConversationsMcpTurnContext,
    toolName: string,
    rawArgs: unknown,
  ): Promise<ReturnType<typeof mcpToolOk>> {
    if (toolName === "search_conversations") {
      const parsed = SearchConversationsArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      }
      const d = parsed.data;
      const limit = d.limit ?? 10;
      const offset = d.offset ?? 0;

      let targetSessionId: string | undefined;
      if (d.sessionId) {
        const resolved = this.resolveSessionByIdOrPrefix(d.sessionId, ctx.scopedProjectId);
        if (!resolved.ok) return mcpToolErr(resolved.error);
        targetSessionId = resolved.session.id;
      }

      if (ctx.scopedProjectId && d.projectId && d.projectId !== ctx.scopedProjectId) {
        return mcpToolErr(
          "Access denied: searching conversations outside the current project is blocked.",
        );
      }
      const resolvedProjectId = ctx.scopedProjectId ?? d.projectId;
      let resolvedProjectIds: string[] | undefined;
      if (ctx.scopedProjectId && d.projectName) {
        const curProj = this.repo.getProject(ctx.scopedProjectId);
        if (!curProj || !curProj.name.toLowerCase().includes(d.projectName.toLowerCase())) {
          return mcpToolOk({
            mode: d.query?.trim() ? "search" : "list",
            query: d.query ?? null,
            matchCount: 0,
            matches: [],
            note: `Current project does not match projectName filter "${d.projectName}".`,
          });
        }
      } else if (!resolvedProjectId && d.projectName) {
        const needle = d.projectName.toLowerCase();
        const projects = this.repo.listProjects();
        const matchingProjects = projects.filter((p) => p.name.toLowerCase().includes(needle));
        if (matchingProjects.length === 0) {
          return mcpToolOk({
            mode: d.query?.trim() ? "search" : "list",
            query: d.query ?? null,
            matchCount: 0,
            matches: [],
            note: `No project matched name "${d.projectName}".`,
          });
        }
        resolvedProjectIds = matchingProjects.map((p) => p.id);
      }

      const query = d.query?.trim() ?? "";
      if (!query) {
        const sessions = targetSessionId
          ? (() => {
              const s = this.repo.getSession(targetSessionId);
              if (!s) return [];
              if (ctx.scopedProjectId && s.projectId !== ctx.scopedProjectId) {
                return [];
              }
              if (resolvedProjectIds && (!s.projectId || !resolvedProjectIds.includes(s.projectId))) {
                return [];
              }
              return [s];
            })()
          : this.repo.listSessions({
              view: "recent",
              projectId: resolvedProjectId,
              projectIds: resolvedProjectIds,
              nodeId: d.nodeId,
              adapterId: d.adapterId,
              includeSubagents: d.includeSubagents ?? false,
              includeArchived: d.includeArchived ?? false,
              limit,
              offset,
            });
        return mcpToolOk({
          mode: "list",
          count: sessions.length,
          offset,
          conversations: sessions.map((s) => ({
            sessionId: s.id,
            title: redactString(s.title, this.redactContext),
            kind: s.kind,
            sessionType: s.sessionType ?? "main",
            ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
            ...(s.subagentRole ? { subagentRole: s.subagentRole } : {}),
            projectId: s.projectId,
            projectName: s.projectName ?? null,
            nodeId: s.nodeId ?? null,
            adapterId: s.adapterId,
            model: s.model,
            turnCount: s.turnCount,
            subagentCount: s.subagentCount ?? 0,
            activeStatus: this.getActiveStatus?.(s.id) ?? null,
            archived: s.archived,
            lastMessageAt: s.lastMessageAt,
          })),
        });
      }

      const turnHits = this.repo.searchTurnsFts({
        query,
        sessionId: targetSessionId,
        excludeTurnId: ctx.turnId,
        projectId: resolvedProjectId,
        projectIds: resolvedProjectIds,
        nodeId: d.nodeId,
        adapterId: d.adapterId,
        includeSubagents: d.includeSubagents ?? false,
        includeArchived: d.includeArchived ?? false,
        limit,
        offset,
      });

      const queryLower = query.toLowerCase();
      const formattedHits = turnHits.map((hit) => {
        const matchedIn: string[] = [];
        let snippet = "";
        const redactedPrompt = redactString(hit.prompt, this.redactContext);
        const redactedText = redactString(hit.text, this.redactContext);
        const redactedError = hit.error ? redactString(hit.error, this.redactContext) : "";
        const tokens = queryLower.split(/\s+/).filter(Boolean);
        const containsQuery = (s: string) => {
          const sl = s.toLowerCase();
          return sl.includes(queryLower) || tokens.every((tok) => sl.includes(tok));
        };
        if (containsQuery(redactedPrompt)) {
          matchedIn.push("prompt");
          snippet = extractMatchSnippet(redactedPrompt, query);
        }
        if (containsQuery(redactedText)) {
          matchedIn.push("response");
          if (!snippet) snippet = extractMatchSnippet(redactedText, query);
        }
        if (redactedError && containsQuery(redactedError)) {
          matchedIn.push("error");
          if (!snippet) snippet = extractMatchSnippet(redactedError, query);
        }
        for (const tl of hit.tools) {
          if (SELF_HISTORY_TOOL_RE.test(tl.name)) continue;
          const inputText = redactString(
            typeof tl.input === "string" ? tl.input : JSON.stringify(tl.input ?? {}),
            this.redactContext,
          );
          const outputText = tl.output ? redactString(tl.output, this.redactContext) : "";
          const hay = `${tl.name} ${inputText} ${outputText}`;
          if (containsQuery(hay)) {
            matchedIn.push("tools");
            if (!snippet) snippet = extractMatchSnippet(hay, query);
            break;
          }
        }
        if (matchedIn.length === 0) {
          matchedIn.push("fts");
          snippet = clipPreview(redactedText || redactedPrompt, 240, this.redactContext);
        }
        return {
          sessionId: hit.sessionId,
          sessionTitle: redactString(hit.sessionTitle, this.redactContext),
          sessionType: hit.sessionType,
          ...(hit.parentSessionId ? { parentSessionId: hit.parentSessionId } : {}),
          ...(hit.subagentRole ? { subagentRole: hit.subagentRole } : {}),
          projectId: hit.projectId,
          projectName: hit.projectName ?? null,
          nodeId: hit.nodeId,
          seq: hit.seq,
          turnId: hit.turnId,
          trigger: hit.trigger,
          adapterId: hit.adapterId,
          model: hit.model,
          status: hit.status,
          startedAt: hit.startedAt,
          matchedIn,
          snippet,
        };
      });

      const metaMatches =
        offset === 0 && !targetSessionId
          ? this.repo
              .searchConversationsByMetadata({
                query,
                projectId: resolvedProjectId,
                projectIds: resolvedProjectIds,
                nodeId: d.nodeId,
                adapterId: d.adapterId,
                includeSubagents: d.includeSubagents ?? false,
                includeArchived: d.includeArchived ?? false,
                limit: 8,
              })
              .map((s) => ({
                sessionId: s.id,
                title: redactString(s.title, this.redactContext),
                sessionType: s.sessionType ?? "main",
                projectName: s.projectName ?? null,
                nodeId: s.nodeId ?? null,
                adapterId: s.adapterId,
                model: s.model,
                turnCount: s.turnCount,
                lastMessageAt: s.lastMessageAt,
              }))
          : [];

      return mcpToolOk({
        mode: "search",
        query,
        offset,
        matchCount: formattedHits.length,
        matches: formattedHits,
        ...(metaMatches.length > 0 ? { titleOrIdMatches: metaMatches } : {}),
      });
    }

    if (toolName === "get_conversation") {
      const parsed = GetConversationArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      }
      const resolved = this.resolveSessionByIdOrPrefix(parsed.data.sessionId, ctx.scopedProjectId);
      if (!resolved.ok) return mcpToolErr(resolved.error);

      const liveDetail = this.getLiveSession?.(resolved.session.id) ?? null;
      const detail = liveDetail ?? this.repo.getSessionWithTurns(resolved.session.id);
      if (!detail) return mcpToolErr(`Conversation not found: ${resolved.session.id}`);
      if (ctx.scopedProjectId && detail.projectId !== ctx.scopedProjectId) {
        return mcpToolErr("Access denied: conversation belongs to a different project.");
      }

      const visibleTurns = detail.turns.filter((t) => t.id !== ctx.turnId);
      const ordered = parsed.data.order === "desc" ? [...visibleTurns].reverse() : visibleTurns;
      const turnOffset = parsed.data.turnOffset ?? 0;
      const turnLimit = parsed.data.turnLimit ?? 30;
      const page = ordered.slice(turnOffset, turnOffset + turnLimit);
      const subagents = this.repo.listSubagents(detail.id).map((sub) => ({
        subagentId: sub.id,
        role: sub.subagentRole ?? null,
        title: redactString(sub.title, this.redactContext),
        adapterId: sub.adapterId,
        model: sub.model,
        status: sub.subagentClosed ? "closed" : (this.getActiveStatus?.(sub.id) ?? sub.lastTurnStatus ?? "idle"),
        turnCount: sub.turnCount,
        lastMessageAt: sub.lastMessageAt,
      }));

      return mcpToolOk({
        sessionId: detail.id,
        title: redactString(detail.title, this.redactContext),
        kind: detail.kind,
        sessionType: detail.sessionType ?? "main",
        parentSessionId: detail.parentSessionId ?? null,
        subagentRole: detail.subagentRole ?? null,
        subagentClosed: Boolean(detail.subagentClosed),
        projectId: detail.projectId,
        projectName: detail.projectName ?? null,
        nodeId: detail.nodeId ?? null,
        adapterId: detail.adapterId,
        accountId: detail.accountId ?? null,
        model: detail.model,
        thinkingLevel: detail.thinkingLevel ?? null,
        permissionMode: detail.permissionMode,
        activeStatus: detail.subagentClosed ? null : (this.getActiveStatus?.(detail.id) ?? detail.activeStatus ?? null),
        archived: detail.archived,
        pinned: detail.pinned,
        createdAt: detail.createdAt,
        lastMessageAt: detail.lastMessageAt,
        hasCompactedSummary: Boolean(detail.hasCompactedSummary),
        compactedAt: detail.compactedAt ?? null,
        compactedUpToSeq: detail.compactedUpToSeq ?? null,
        handoverKind: detail.handoverKind ?? null,
        ...(detail.compactedSummary
          ? { compactedSummaryPreview: clipPreview(detail.compactedSummary, 800, this.redactContext) }
          : {}),
        subagents,
        totalTurns: visibleTurns.length,
        turnOffset,
        nextTurnOffset:
          turnOffset + page.length < visibleTurns.length ? turnOffset + page.length : null,
        turns: page.map((t) => ({
          seq: t.seq,
          turnId: t.id,
          trigger: t.trigger ?? "user",
          status: t.status,
          adapterId: t.adapterId,
          model: t.model,
          thinkingLevel: t.thinkingLevel ?? null,
          startedAt: t.startedAt,
          durationMs: t.durationMs ?? null,
          promptPreview: clipPreview(t.prompt, 240, this.redactContext),
          textPreview: clipPreview(t.text, 300, this.redactContext),
          toolCount: t.tools.length,
          toolNames: t.tools.slice(0, 15).map((tl) => tl.name),
          error: t.error ? clipPreview(t.error, 240, this.redactContext) : null,
        })),
      });
    }

    if (toolName === "read_conversation_turn") {
      const parsed = ReadConversationTurnArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return mcpToolErr(`Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`);
      }
      const d = parsed.data;
      const resolved = this.resolveSessionByIdOrPrefix(d.sessionId, ctx.scopedProjectId);
      if (!resolved.ok) return mcpToolErr(resolved.error);

      const liveDetail = this.getLiveSession?.(resolved.session.id) ?? null;
      const detail = liveDetail ?? this.repo.getSessionWithTurns(resolved.session.id);
      if (!detail) return mcpToolErr(`Conversation not found: ${resolved.session.id}`);
      if (ctx.scopedProjectId && detail.projectId !== ctx.scopedProjectId) {
        return mcpToolErr("Access denied: conversation belongs to a different project.");
      }

      const visibleTurns = detail.turns.filter((t) => t.id !== ctx.turnId);
      let turn: StoredTurn | undefined;
      if (d.turnId) {
        turn = visibleTurns.find((t) => t.id === d.turnId);
      } else if (d.seq !== undefined) {
        turn = visibleTurns.find((t) => t.seq === d.seq);
      } else {
        turn = visibleTurns[visibleTurns.length - 1];
      }

      if (!turn) {
        return mcpToolErr(
          `Turn not found in conversation ${detail.id} (available turns: ${visibleTurns.length}).`,
        );
      }

      const maxChars = d.maxChars ?? 16_000;
      const offset = d.offset ?? 0;
      const redactedText = redactString(turn.text, this.redactContext);
      const slice = redactedText.slice(offset, offset + maxChars);
      const truncated = offset + slice.length < redactedText.length;

      const includeTools = d.includeTools ?? true;
      const toolOffset = d.toolOffset ?? 0;
      const toolLimit = d.toolLimit ?? 30;
      const toolOutputMaxChars = d.toolOutputMaxChars ?? 600;
      const toolSlice = includeTools ? turn.tools.slice(toolOffset, toolOffset + toolLimit) : [];
      const nextToolOffset =
        includeTools && toolOffset + toolSlice.length < turn.tools.length
          ? toolOffset + toolSlice.length
          : null;

      let llmTraceSummary: Record<string, unknown> | undefined;
      if (d.includeLlmTrace && this.logStore) {
        const trace = await this.logStore.getTurnTrace(turn.id);
        llmTraceSummary = {
          llmRequestCount: trace.llmRequests.length,
          llmRequests: trace.llmRequests.slice(0, 25).map((r) => ({
            id: r.id,
            stepIndex: r.stepIndex,
            provider: r.provider,
            requestedModel: r.requestedModel ?? null,
            actualModel: r.actualModel ?? null,
            status: r.status,
            durationMs: r.durationMs ?? null,
            toolCallCount: r.toolCallCount,
            usage: r.usage,
            error: r.error ? redactString(r.error, this.redactContext) : null,
          })),
          systemWarningsAndErrors: trace.systemLogs
            .filter((l) => l.level === "warn" || l.level === "error")
            .slice(0, 20)
            .map((l) => ({
              ts: l.ts,
              level: l.level,
              event: l.event,
              summary: redactString(l.summary, this.redactContext),
            })),
        };
      }

      return mcpToolOk({
        sessionId: detail.id,
        sessionTitle: redactString(detail.title, this.redactContext),
        totalTurns: visibleTurns.length,
        seq: turn.seq,
        turnId: turn.id,
        trigger: turn.trigger ?? "user",
        adapterId: turn.adapterId,
        model: turn.model,
        thinkingLevel: turn.thinkingLevel ?? null,
        permissionMode: turn.permissionMode,
        status: turn.status,
        startedAt: turn.startedAt,
        durationMs: turn.durationMs ?? null,
        prompt: redactString(turn.prompt, this.redactContext),
        attachments: (turn.attachedContext ?? []).map((a) => ({
          name: a.name ?? path.basename(a.path),
          mimeType: a.mimeType ?? null,
          size: a.size ?? null,
        })),
        text: slice,
        textTotalChars: redactedText.length,
        truncated,
        nextOffset: truncated ? offset + slice.length : null,
        ...(d.includeThinking
          ? (() => {
              const redactedThinking = redactString(turn.thinking, this.redactContext);
              return {
                thinking: redactedThinking.slice(0, 12_000),
                thinkingTotalChars: redactedThinking.length,
              };
            })()
          : {}),
        error: turn.error ? redactString(turn.error, this.redactContext) : null,
        usage: turn.usage ?? null,
        ...(includeTools
          ? {
              toolCount: turn.tools.length,
              toolOffset,
              nextToolOffset,
              tools: toolSlice.map((tl, idx) => {
                const rawIn = redactString(
                  typeof tl.input === "string" ? tl.input : JSON.stringify(tl.input ?? {}),
                  this.redactContext,
                );
                const rawOut = tl.output ? redactString(tl.output, this.redactContext) : "";
                return {
                  index: toolOffset + idx,
                  name: tl.name,
                  isError: Boolean(tl.isError),
                  input: rawIn.length > 500 ? `${rawIn.slice(0, 500)}…` : rawIn,
                  ...(rawOut
                    ? {
                        output:
                          rawOut.length > toolOutputMaxChars
                            ? `${rawOut.slice(0, toolOutputMaxChars)}…`
                            : rawOut,
                      }
                    : {}),
                };
              }),
            }
          : {}),
        ...(llmTraceSummary ? { llmTrace: llmTraceSummary } : {}),
      });
    }

    return mcpToolErr(`Unknown tool: ${toolName}`);
  }

  async invokeTool(
    ctx: { sessionId: string; turnId: string; scopedProjectId?: string },
    toolName: string,
    rawArgs: unknown,
  ): Promise<ReturnType<typeof mcpToolOk>> {
    return this.handleToolCall(
      {
        token: "",
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        scopedProjectId: ctx.scopedProjectId,
      },
      toolName,
      rawArgs,
    );
  }

  async handleRequest(c: Context): Promise<Response> {
    const hostHeader = c.req.header("host") ?? "";
    const hostName = hostHeader.split(":")[0]?.toLowerCase() ?? "";
    if (hostName !== "127.0.0.1" && hostName !== "localhost") {
      return c.json({ error: "Forbidden host" }, 403);
    }

    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const ctx = token ? this.tokens.get(token) : undefined;
    if (!ctx || ctx.revoked) {
      return c.json({ error: "Unauthorized MCP token" }, 401);
    }

    const method = c.req.method.toUpperCase();
    if (method === "GET") return c.text("Method Not Allowed", 405);
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method !== "POST") return c.text("Method Not Allowed", 405);

    let body: {
      jsonrpc?: string;
      id?: string | number | null;
      method?: string;
      params?: Record<string, unknown>;
    };
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      return c.json(jsonRpcError(null, -32700, "Parse error"), 400);
    }
    if (ctx.revoked || !this.tokens.has(token)) {
      return c.json({ error: "Unauthorized MCP token" }, 401);
    }

    const rpcMethod = body.method ?? "";
    const id = body.id ?? null;

    if (rpcMethod.startsWith("notifications/")) {
      return new Response(null, { status: 202 });
    }

    if (rpcMethod === "initialize") {
      const protoVer =
        typeof body.params?.protocolVersion === "string"
          ? body.params.protocolVersion
          : "2025-06-18";
      return c.json(
        jsonRpcResult(id, {
          protocolVersion: protoVer,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "studio_conversations", version: "1.0.0" },
        }),
        200,
        { "mcp-session-id": ctx.turnId },
      );
    }

    if (rpcMethod === "ping") {
      return c.json(jsonRpcResult(id, {}));
    }

    if (rpcMethod === "tools/list") {
      return c.json(jsonRpcResult(id, { tools: this.getToolDefinitions() }));
    }

    if (rpcMethod === "tools/call") {
      const toolName = typeof body.params?.name === "string" ? body.params.name : "";
      const args = body.params?.arguments;
      const gate = ctx.turnGate?.beginMcpTool(toolName);
      if (gate && !gate.allowed) {
        return c.json(
          jsonRpcResult(
            id,
            mcpToolErr(
              "Turn is finishing to deliver an incoming user message; stop invoking new tools.",
            ),
          ),
        );
      }
      try {
        if (ctx.revoked || !this.tokens.has(token)) {
          return c.json({ error: "Unauthorized MCP token" }, 401);
        }
        const result = await this.handleToolCall(ctx, toolName, args);
        return c.json(jsonRpcResult(id, result));
      } finally {
        gate?.release();
      }
    }

    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }
}
