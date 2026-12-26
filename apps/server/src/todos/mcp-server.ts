import crypto from "node:crypto";
import {
  TodoStatusSchema,
  TodoWriteModeSchema,
  type SessionTodoItem,
  type TodoMcpConfig,
} from "@studio/protocol";
import type { Context } from "hono";
import { z } from "zod";
import type { TurnToolGate } from "../agent/turn-tool-gate.js";
import type { StudioRepository } from "../db/repository.js";

const MCP_TOKEN_GRACE_MS = 5_000;
const MCP_TOKEN_ENV_VAR = "STUDIO_TODO_MCP_TOKEN";

export interface TodoMcpTurnContext {
  token: string;
  sessionId: string;
  turnId: string;
  turnSeq?: number;
  turnGate?: TurnToolGate;
  graceTimer?: NodeJS.Timeout;
}

const TodoListArgsSchema = z.object({
  includeCompleted: z.boolean().optional(),
});

const TodoWriteItemSchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  content: z.string().trim().min(1).max(500).optional(),
  status: TodoStatusSchema.optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

const TodoWriteArgsSchema = z.object({
  mode: TodoWriteModeSchema.optional().default("merge"),
  items: z.array(TodoWriteItemSchema).max(100).optional(),
  removeIds: z.array(z.string().trim().min(1).max(64)).max(100).optional(),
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

function summarizeTodos(items: SessionTodoItem[]) {
  let pending = 0;
  let in_progress = 0;
  let done = 0;
  let blocked = 0;
  let cancelled = 0;
  for (const item of items) {
    if (item.status === "pending") pending += 1;
    else if (item.status === "in_progress") in_progress += 1;
    else if (item.status === "done") done += 1;
    else if (item.status === "blocked") blocked += 1;
    else if (item.status === "cancelled") cancelled += 1;
  }
  return {
    total: items.length,
    pending,
    in_progress,
    done,
    blocked,
    cancelled,
    open: pending + in_progress + blocked,
  };
}

export class TodoMcpServer {
  private readonly portProvider: () => number;
  private readonly repo: StudioRepository;
  private readonly onTodosChanged?: (sessionId: string, items: SessionTodoItem[]) => void;
  private readonly tokens = new Map<string, TodoMcpTurnContext>();

  constructor(opts: {
    portProvider: () => number;
    repo: StudioRepository;
    onTodosChanged?: (sessionId: string, items: SessionTodoItem[]) => void;
  }) {
    this.portProvider = opts.portProvider;
    this.repo = opts.repo;
    this.onTodosChanged = opts.onTodosChanged;
  }

  registerTurnToken(params: {
    sessionId: string;
    turnId: string;
    turnSeq?: number;
    turnGate?: TurnToolGate;
  }): TodoMcpConfig {
    const token = `ts-todo-${crypto.randomBytes(24).toString("hex")}`;
    this.tokens.set(token, {
      token,
      sessionId: params.sessionId,
      turnId: params.turnId,
      turnSeq: params.turnSeq,
      turnGate: params.turnGate,
    });
    return {
      url: `http://127.0.0.1:${this.portProvider()}/internal/todo-mcp`,
      bearerToken: token,
      envVarName: MCP_TOKEN_ENV_VAR,
    };
  }

  revokeTurnToken(token: string): void {
    const entry = this.tokens.get(token);
    if (!entry) return;
    if (entry.graceTimer) clearTimeout(entry.graceTimer);
    entry.graceTimer = setTimeout(() => {
      this.tokens.delete(token);
    }, MCP_TOKEN_GRACE_MS);
    entry.graceTimer.unref?.();
  }

  getActiveEphemeralSecrets(): Array<{ value: string; mask: string }> {
    const out: Array<{ value: string; mask: string }> = [];
    for (const entry of this.tokens.values()) {
      out.push({
        value: entry.token,
        mask: `ts-todo-…${entry.token.slice(-4)}`,
      });
    }
    return out;
  }

  disposeAll(): void {
    for (const entry of this.tokens.values()) {
      if (entry.graceTimer) clearTimeout(entry.graceTimer);
    }
    this.tokens.clear();
  }

  private getToolDefinitions() {
    return [
      {
        name: "todo_list",
        description:
          "Read the current persistent todo checklist for THIS session (stored on the Hub, survives turns, compaction, provider switches, and works in plan mode).",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            includeCompleted: {
              type: "boolean",
              description: "Include 'done' and 'cancelled' items (default true).",
            },
          },
        },
      },
      {
        name: "todo_write",
        description:
          "Create, update, replace, or clear items in THIS session's persistent Hub todo checklist. Use mode='merge' (default) to append new items or update existing items by id without losing other open items; use mode='replace' to initialize or reorder the entire checklist; use mode='clear_completed' or mode='clear_all' to clean up.",
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: false,
        },
        inputSchema: {
          type: "object",
          properties: {
            mode: {
              type: "string",
              enum: ["merge", "replace", "clear_completed", "clear_all"],
              description:
                "Write mode: 'merge' (default) patches existing ids / appends new items / removes removeIds; 'replace' replaces full list; 'clear_completed' deletes done/cancelled; 'clear_all' empties checklist.",
            },
            items: {
              type: "array",
              maxItems: 100,
              description: "Todo items to merge or replace.",
              items: {
                type: "object",
                properties: {
                  id: {
                    type: "string",
                    description: "Optional item id (e.g. 't1') to update an existing item.",
                  },
                  content: {
                    type: "string",
                    description: "Concise description of the task (required for new items and mode='replace').",
                  },
                  status: {
                    type: "string",
                    enum: ["pending", "in_progress", "done", "blocked", "cancelled"],
                    description: "Item status (default 'pending' for new items).",
                  },
                  note: {
                    type: ["string", "null"],
                    description: "Optional short blocker/context note (pass null or '' to clear).",
                  },
                },
              },
            },
            removeIds: {
              type: "array",
              maxItems: 100,
              items: { type: "string" },
              description: "Item ids to delete when mode='merge'.",
            },
          },
        },
      },
    ];
  }

  private async handleToolCall(
    ctx: TodoMcpTurnContext,
    toolName: string,
    rawArgs: unknown,
  ): Promise<ReturnType<typeof mcpToolOk>> {
    if (toolName === "todo_list") {
      const parsed = TodoListArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return mcpToolErr(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        );
      }
      const allItems = this.repo.listSessionTodos(ctx.sessionId);
      const includeCompleted = parsed.data.includeCompleted ?? true;
      const items = includeCompleted
        ? allItems
        : allItems.filter((it) => it.status !== "done" && it.status !== "cancelled");
      return mcpToolOk({
        sessionId: ctx.sessionId,
        summary: summarizeTodos(allItems),
        items,
      });
    }

    if (toolName === "todo_write") {
      const parsed = TodoWriteArgsSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return mcpToolErr(
          `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        );
      }
      const { mode, items, removeIds } = parsed.data;
      try {
        let updated: SessionTodoItem[];
        if (mode === "clear_all") {
          updated = this.repo.clearSessionTodos(ctx.sessionId, "all").items;
        } else if (mode === "clear_completed") {
          updated = this.repo.clearSessionTodos(ctx.sessionId, "completed").items;
        } else if (mode === "replace") {
          if (!items) {
            return mcpToolErr("mode='replace' requires an 'items' array.");
          }
          const replaceItems = items.map((it) => {
            if (!it.content) {
              throw new Error("Every item in mode='replace' requires non-empty 'content'.");
            }
            return {
              id: it.id,
              content: it.content,
              status: it.status,
              note: it.note,
              sourceTurnSeq: ctx.turnSeq ?? null,
            };
          });
          updated = this.repo.replaceSessionTodos(ctx.sessionId, replaceItems);
        } else {
          const mergeItems = (items ?? []).map((it) => ({
            id: it.id,
            content: it.content,
            status: it.status,
            note: it.note,
            sourceTurnSeq: ctx.turnSeq ?? null,
          }));
          updated = this.repo.mergeSessionTodos(ctx.sessionId, mergeItems, removeIds ?? []);
        }
        this.onTodosChanged?.(ctx.sessionId, updated);
        return mcpToolOk({
          ok: true,
          sessionId: ctx.sessionId,
          summary: summarizeTodos(updated),
          items: updated,
        });
      } catch (err) {
        return mcpToolErr(err instanceof Error ? err.message : String(err));
      }
    }

    return mcpToolErr(`Unknown tool: ${toolName}`);
  }

  async invokeTool(
    ctx: { sessionId: string; turnId: string; turnSeq?: number },
    toolName: string,
    rawArgs: unknown,
  ): Promise<ReturnType<typeof mcpToolOk>> {
    return this.handleToolCall(
      { token: "", sessionId: ctx.sessionId, turnId: ctx.turnId, turnSeq: ctx.turnSeq },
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
    if (!ctx) {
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
          serverInfo: { name: "studio_todo", version: "1.0.0" },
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
        const result = await this.handleToolCall(ctx, toolName, args);
        return c.json(jsonRpcResult(id, result));
      } finally {
        gate?.release();
      }
    }

    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }
}
