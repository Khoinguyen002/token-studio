import crypto from "node:crypto";
import type { TurnWidget, TurnOptionsWidget, WidgetMcpConfig } from "@studio/protocol";
import type { Context } from "hono";
import { z } from "zod";
import type { TurnToolGate } from "../agent/turn-tool-gate.js";

const MCP_TOKEN_ENV_VAR = "STUDIO_WIDGET_MCP_TOKEN";

export interface WidgetMcpTurnContext {
  sessionId: string;
  turnId: string;
  turnGate?: TurnToolGate;
  emitWidget: (widget: TurnWidget) => void;
  closed: boolean;
}

const clean = (max: number) => z.string().transform((value) =>
  value.replace(/\s+/gu, " ").replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, "")
    .replace(/ +/g, " ").trim(),
).pipe(z.string().max(max));

const argsSchema = z.object({
  prompt: clean(160).optional(),
  options: z.array(z.object({
    label: clean(60).pipe(z.string().min(1)),
    prompt: clean(500).optional(),
  })).min(2).max(4),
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

export class WidgetMcpServer {
  private readonly tokens = new Map<string, WidgetMcpTurnContext>();

  constructor(private readonly opts: { portProvider: () => number }) {}

  registerTurnToken(params: Omit<WidgetMcpTurnContext, "closed">): WidgetMcpConfig {
    const token = `ts-widget-${crypto.randomBytes(12).toString("hex")}`;
    this.tokens.set(token, { ...params, closed: false });
    return {
      url: `http://127.0.0.1:${this.opts.portProvider()}/internal/widget-mcp`,
      bearerToken: token,
      envVarName: MCP_TOKEN_ENV_VAR,
    };
  }

  revokeTurnToken(token: string): void {
    const entry = this.tokens.get(token);
    if (!entry) return;
    entry.closed = true;
    this.tokens.delete(token);
  }

  getActiveEphemeralSecrets(): string[] {
    return [...this.tokens.keys()];
  }

  disposeAll(): void {
    for (const ctx of this.tokens.values()) ctx.closed = true;
    this.tokens.clear();
  }

  private getToolDefinitions() {
    return [{
      name: "suggest_next_steps",
      description: "Attach 2–4 concise clickable quick replies only for concrete next actions or decisions. Skip plain Q&A. Call once after final text. Calling again replaces this turn's options.",
      inputSchema: {
        type: "object",
        required: ["options"],
        properties: {
          prompt: { type: "string", maxLength: 160 },
          options: {
            type: "array", minItems: 2, maxItems: 4,
            items: {
              type: "object", required: ["label"],
              properties: {
                label: { type: "string", minLength: 1, maxLength: 60 },
                prompt: { type: "string", maxLength: 500 },
              },
            },
          },
        },
      },
    }];
  }

  private handleToolCall(ctx: WidgetMcpTurnContext, toolName: string, args: unknown) {
    if (ctx.closed) return mcpToolErr("Turn has already ended; cannot attach quick-reply options.");
    if (toolName !== "suggest_next_steps") return mcpToolErr("Unknown tool.");
    const parsed = argsSchema.safeParse(args);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return mcpToolErr(`Expected 2–4 options. ${issue?.path.join(".")}: ${issue?.message}`);
    }
    const seen = new Set<string>();
    const options = [];
    for (const { label, prompt } of parsed.data.options) {
      const key = label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      options.push({ label, prompt: prompt || label });
    }
    if (options.length < 2) return mcpToolErr("Provide at least two distinct labels.");
    const widget: TurnOptionsWidget = {
      id: `hub-options:${ctx.turnId}`,
      kind: "options",
      ...(parsed.data.prompt ? { prompt: parsed.data.prompt } : {}),
      options,
    };
    ctx.emitWidget(widget);
    return mcpToolOk({ ok: true, widgetId: widget.id, optionCount: options.length });
  }

  invokeTool(
    ctx: Omit<WidgetMcpTurnContext, "closed">,
    toolName: string,
    rawArgs: unknown,
  ) {
    return this.handleToolCall({ ...ctx, closed: false }, toolName, rawArgs);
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

    if (body?.jsonrpc !== "2.0" || typeof body.method !== "string") {
      return c.json(jsonRpcError(null, -32600, "Invalid request"), 400);
    }
    const rpcMethod = body.method;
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
          serverInfo: { name: "studio_widgets", version: "1.0.0" },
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
      const gate = ctx.turnGate?.beginMcpTool("studio_widgets:suggest_next_steps");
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
        const result = this.handleToolCall(ctx, toolName, args);
        return c.json(jsonRpcResult(id, result));
      } finally {
        gate?.release();
      }
    }

    return c.json(jsonRpcError(id, -32601, `Method not found: ${rpcMethod}`));
  }
}
