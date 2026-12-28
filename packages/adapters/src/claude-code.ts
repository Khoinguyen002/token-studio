import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  normalizeClaudeBaseUrl,
  type AdapterStatus,
  type AgentEngine,
  type RunTurnInput,
  type RunTurnResult,
  type StudioEvent,
} from "@studio/protocol";
import {
  findBinary,
  formatPromptWithContext,
  getBinaryVersion,
  killProcessTree,
  LineBuffer,
  RingBuffer,
} from "./process-utils.js";

const MAX_CLAUDE_IMAGE_BYTES = 10 * 1024 * 1024;
const RASTER_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export interface ClaudeCodeAdapterOptions {
  getConfigDir?: () => string;
  binaryPathOverride?: string;
}

interface ClaudeUsagePayload {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface ClaudeStreamPayload {
  type?: string;
  subtype?: string;
  session_id?: string;
  is_error?: boolean;
  is_api_error_message?: boolean;
  result?: string;
  event?: {
    type?: string;
    content_block?: {
      type?: string;
      id?: string;
      name?: string;
      input?: unknown;
    };
    delta?: {
      type?: string;
      text?: string;
      thinking?: string;
    };
    usage?: ClaudeUsagePayload;
  };
  message?: {
    usage?: ClaudeUsagePayload;
    content?: Array<{
      type?: string;
      text?: string;
      thinking?: string;
      id?: string;
      name?: string;
      input?: unknown;
      tool_use_id?: string;
      content?: unknown;
      is_error?: boolean;
    }>;
  };
  usage?: ClaudeUsagePayload;
  modelUsage?: Record<
    string,
    {
      contextWindow?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadInputTokens?: number;
      cacheCreationInputTokens?: number;
      costUSD?: number;
    }
  >;
}

/**
 * Converts Claude Code MCP tool names (`mcp__<server>__<tool>`) into Hub's
 * canonical `<server>:<tool>` convention used by Codex and Antigravity traces.
 */
export function normalizeClaudeToolName(rawName: string): string {
  const m = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(rawName);
  if (m) {
    return `${m[1]}:${m[2]}`;
  }
  return rawName;
}

export function buildClaudeMcpServersConfig(
  input: RunTurnInput,
): Record<string, { type: "http"; url: string; headers: Record<string, string> }> {
  const servers: Record<
    string,
    { type: "http"; url: string; headers: Record<string, string> }
  > = {};

  if (input.nodeMcp) {
    servers.studio_node = {
      type: "http",
      url: input.nodeMcp.url,
      headers: { Authorization: `Bearer ${input.nodeMcp.bearerToken}` },
    };
  }
  if (input.taskMcp) {
    servers.studio_tasks = {
      type: "http",
      url: input.taskMcp.url,
      headers: { Authorization: `Bearer ${input.taskMcp.bearerToken}` },
    };
  }
  if (input.conversationsMcp) {
    servers.studio_conversations = {
      type: "http",
      url: input.conversationsMcp.url,
      headers: { Authorization: `Bearer ${input.conversationsMcp.bearerToken}` },
    };
  }
  if (input.subagentMcp) {
    servers.studio_subagent = {
      type: "http",
      url: input.subagentMcp.url,
      headers: { Authorization: `Bearer ${input.subagentMcp.bearerToken}` },
    };
  }
  if (input.todoMcp) {
    servers.studio_todo = {
      type: "http",
      url: input.todoMcp.url,
      headers: { Authorization: `Bearer ${input.todoMcp.bearerToken}` },
    };
  }
  if (input.widgetMcp) {
    servers.studio_widgets = {
      type: "http",
      url: input.widgetMcp.url,
      headers: { Authorization: `Bearer ${input.widgetMcp.bearerToken}` },
    };
  }
  if (input.skillsMcp) {
    servers.studio_skills = {
      type: "http",
      url: input.skillsMcp.url,
      headers: { Authorization: `Bearer ${input.skillsMcp.bearerToken}` },
    };
  }
  if (input.hqMcp) {
    servers.studio_hq = {
      type: "http",
      url: input.hqMcp.url,
      headers: { Authorization: `Bearer ${input.hqMcp.bearerToken}` },
    };
  }
  if (input.extMcp && input.extMcp.servers.length > 0) {
    for (const srv of input.extMcp.servers) {
      if (
        srv.name === "studio_tasks" ||
        srv.name === "studio_node" ||
        srv.name === "studio_conversations" ||
        srv.name === "studio_subagent" ||
        srv.name === "studio_todo" ||
        srv.name === "studio_widgets" ||
        srv.name === "studio_skills" ||
        srv.name === "studio_hq"
      ) {
        continue;
      }
      servers[srv.name] = {
        type: "http",
        url: srv.url,
        headers: { Authorization: `Bearer ${input.extMcp.bearerToken}` },
      };
    }
  }

  return servers;
}

type ClaudeUserImageBlock = {
  type: "image";
  source: {
    type: "base64";
    media_type: string;
    data: string;
  };
};

function readClaudeImageAttachments(input: RunTurnInput): ClaudeUserImageBlock[] {
  if (!input.attachedContext || input.attachedContext.length === 0) return [];
  const blocks: ClaudeUserImageBlock[] = [];
  for (const ctx of input.attachedContext) {
    if (ctx.kind !== "upload" || !ctx.mimeType || ctx.selection) continue;
    const mime = ctx.mimeType.toLowerCase();
    if (!RASTER_IMAGE_MIMES.has(mime)) continue;
    try {
      const st = fs.statSync(ctx.path);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_CLAUDE_IMAGE_BYTES) continue;
      const b64 = fs.readFileSync(ctx.path).toString("base64");
      blocks.push({
        type: "image",
        source: {
          type: "base64",
          media_type: mime,
          data: b64,
        },
      });
    } catch {
      // Ignore unreadable uploads cleanly
    }
  }
  return blocks;
}

export class ClaudeCodeAdapter implements AgentEngine {
  readonly id = "claude-code" as const;
  readonly label = "Claude Code";
  readonly description =
    "Official Claude Code CLI with configurable Anthropic-compatible Base URL, Auth Token, isolated CLAUDE_CONFIG_DIR, and Hub MCP servers.";
  readonly protocol = "stream-json (NDJSON stdio)";
  readonly supportsResume = true;

  private readonly options: ClaudeCodeAdapterOptions;

  constructor(options: ClaudeCodeAdapterOptions = {}) {
    this.options = options;
  }

  private resolveBinaryPath(): string | undefined {
    const override = this.options.binaryPathOverride?.trim();
    if (override) {
      return findBinary(override);
    }
    return findBinary("claude");
  }

  async checkAvailability(): Promise<AdapterStatus> {
    const binaryPath = this.resolveBinaryPath();
    if (!binaryPath) {
      return {
        id: this.id,
        label: this.label,
        description: this.description,
        protocol: this.protocol,
        supportsResume: this.supportsResume,
        available: false,
        reason: "Binary `claude` not found in PATH or ~/.local/bin",
        installHint: "npm install -g --prefix ~/.local @anthropic-ai/claude-code",
      };
    }

    const version = await getBinaryVersion(binaryPath);
    return {
      id: this.id,
      label: this.label,
      description: this.description,
      protocol: this.protocol,
      supportsResume: this.supportsResume,
      available: true,
      binaryPath,
      version,
    };
  }

  async runTurn(
    input: RunTurnInput,
    emit: (event: StudioEvent) => void,
    signal: AbortSignal,
  ): Promise<RunTurnResult> {
    const binaryPath = this.resolveBinaryPath();
    if (!binaryPath) {
      throw new Error(
        "Claude Code CLI (`claude`) is not installed. Install `@anthropic-ai/claude-code` on the Hub host first.",
      );
    }

    const normalizedDirectBase = normalizeClaudeBaseUrl(input.claudeCodeConfig?.baseUrl ?? "");
    const directToken = input.claudeCodeConfig?.authToken?.trim() ?? "";
    if (!input.proxyConfig && (!normalizedDirectBase || !directToken)) {
      throw new Error(
        "Claude Code provider is not configured (missing Base URL or Auth Token). Configure it in Settings → Runtime.",
      );
    }

    const imageBlocks = readClaudeImageAttachments(input);
    const promptText = formatPromptWithContext(input.prompt, input.attachedContext, {
      nativeImages: imageBlocks.length > 0,
      remoteNode: Boolean(input.nodeMcp),
    });

    const mcpServers = buildClaudeMcpServersConfig(input);
    let tempMcpPath: string | null = null;
    if (Object.keys(mcpServers).length > 0 || input.nodeMcp) {
      tempMcpPath = path.join(
        os.tmpdir(),
        `studio-claude-mcp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`,
      );
      fs.writeFileSync(tempMcpPath, JSON.stringify({ mcpServers }), { mode: 0o600 });
    }

    const isRemoteHub = Boolean(input.nodeMcp || input.hqMcp);
    // Remote node sessions strip local FS/shell tools (`--tools "WebSearch,WebFetch"`) and enforce
    // `plan` / `acceptEdits` / `bypassPermissions` server-side inside Hub MCPs.
    // CLI-side `bypassPermissions` ensures read-only Hub MCP tools (e.g. `node_read`)
    // execute smoothly even in Read-Only chat mode.
    const claudePermissionMode = isRemoteHub
      ? "bypassPermissions"
      : input.permissionMode === "default" ||
          input.permissionMode === "auto" ||
          input.permissionMode === "dontAsk"
        ? "acceptEdits"
        : input.permissionMode;

    const args: string[] = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-mode",
      claudePermissionMode,
      "--permission-prompts",
      "none",
      "--model",
      input.model,
    ];

    if (isRemoteHub) {
      const toolsArg =
        input.claudeCodeConfig?.webSearch === false ? "WebFetch" : "WebSearch,WebFetch";
      args.push("--tools", toolsArg);
    }
    if (tempMcpPath) {
      args.push(`--mcp-config=${tempMcpPath}`, "--strict-mcp-config");
    }
    if (input.thinkingLevel?.trim()) {
      args.push("--effort", input.thinkingLevel.trim());
    }
    if (input.systemPrompt && input.systemPrompt.trim().length > 0) {
      args.push("--append-system-prompt", input.systemPrompt.trim());
    }
    if (input.externalSessionId) {
      args.push("--resume", input.externalSessionId);
    }

    const useStreamJsonStdin = imageBlocks.length > 0;
    if (useStreamJsonStdin) {
      args.push("--input-format", "stream-json");
    } else {
      args.push("--", promptText);
    }

    const configDir =
      input.claudeCodeConfig?.configDir?.trim() ||
      this.options.getConfigDir?.() ||
      path.join(os.homedir(), ".config", "token-studio", "claude-home");
    const resolvedConfigDir = path.resolve(configDir);
    try {
      const st = fs.lstatSync(resolvedConfigDir);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink CLAUDE_CONFIG_DIR: ${resolvedConfigDir}`);
      }
      if (!st.isDirectory()) {
        throw new Error(`CLAUDE_CONFIG_DIR is not a directory: ${resolvedConfigDir}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        fs.mkdirSync(resolvedConfigDir, { recursive: true, mode: 0o700 });
      } else {
        throw err;
      }
    }

    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const envKey of Object.keys(childEnv)) {
      if (envKey.startsWith("STUDIO_")) {
        delete childEnv[envKey];
      }
    }
    // Avoid nesting conflicts or credential leakage from host Claude installations
    delete childEnv.CLAUDECODE;
    delete childEnv.CLAUDE_CODE_ENTRYPOINT;
    delete childEnv.ANTHROPIC_API_KEY;
    delete childEnv.ANTHROPIC_AUTH_TOKEN;
    delete childEnv.ANTHROPIC_BASE_URL;
    delete childEnv.ANTHROPIC_MODEL;
    delete childEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL;
    delete childEnv.ANTHROPIC_DEFAULT_SONNET_MODEL;
    delete childEnv.ANTHROPIC_DEFAULT_OPUS_MODEL;
    delete childEnv.ANTHROPIC_CUSTOM_HEADERS;
    delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
    delete childEnv.CLAUDE_CODE_USE_BEDROCK;
    delete childEnv.CLAUDE_CODE_USE_VERTEX;
    delete childEnv.CLAUDE_CODE_USE_FOUNDRY;

    childEnv.CLAUDE_CONFIG_DIR = configDir;
    childEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";

    if (input.proxyConfig) {
      childEnv.ANTHROPIC_BASE_URL = input.proxyConfig.anthropicBaseUrl;
      childEnv.ANTHROPIC_AUTH_TOKEN = input.proxyConfig.ephemeralToken;
      delete childEnv.HTTP_PROXY;
      delete childEnv.HTTPS_PROXY;
      delete childEnv.ALL_PROXY;
      delete childEnv.http_proxy;
      delete childEnv.https_proxy;
      delete childEnv.all_proxy;
      childEnv.NO_PROXY = "127.0.0.1,localhost,::1";
      childEnv.no_proxy = "127.0.0.1,localhost,::1";
    } else {
      childEnv.ANTHROPIC_BASE_URL = normalizedDirectBase;
      if (input.claudeCodeConfig?.authHeaderMode === "x-api-key") {
        childEnv.ANTHROPIC_API_KEY = directToken;
      } else {
        childEnv.ANTHROPIC_AUTH_TOKEN = directToken;
      }
      const rawExtra = input.claudeCodeConfig?.extraHeaders;
      if (rawExtra && Object.keys(rawExtra).length > 0) {
        const forbidden = new Set([
          "authorization",
          "x-api-key",
          "host",
          "content-length",
          "transfer-encoding",
          "connection",
          "keep-alive",
          "proxy-authorization",
          "cookie",
          "set-cookie",
        ]);
        const safeLines: string[] = [];
        for (const [k, v] of Object.entries(rawExtra)) {
          const name = k.trim().toLowerCase();
          const val = String(v ?? "").trim();
          if (
            !name ||
            !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name) ||
            forbidden.has(name) ||
            /[\r\n\0]/.test(k) ||
            /[\r\n\0]/.test(val)
          ) {
            throw new Error(`Invalid or unsafe custom gateway header "${k}".`);
          }
          safeLines.push(`${name}: ${val}`);
        }
        if (safeLines.length > 0) {
          childEnv.ANTHROPIC_CUSTOM_HEADERS = safeLines.join("\n");
        }
      }
    }

    const cleanupTempMcp = () => {
      if (!tempMcpPath) return;
      try {
        fs.rmSync(tempMcpPath, { force: true });
      } catch {
        // ignore cleanup failure
      }
      tempMcpPath = null;
    };

    try {
      if (signal.aborted) {
        return { externalSessionId: input.externalSessionId, aborted: true };
      }
      const child = spawn(binaryPath, args, {
        cwd: input.workspaceRoot,
        env: childEnv,
        detached: true,
        stdio: [useStreamJsonStdin ? "pipe" : "ignore", "pipe", "pipe"],
      });

      if (useStreamJsonStdin && child.stdin) {
        const userPayload = JSON.stringify({
          type: "user",
          message: {
            role: "user",
            content: [{ type: "text", text: promptText }, ...imageBlocks],
          },
        });
        child.stdin.on("error", () => {
          // ignore EPIPE if child exits early
        });
        child.stdin.write(`${userPayload}\n`);
        child.stdin.end();
      }

      const stderrRing = new RingBuffer();
      const lineBuffer = new LineBuffer();
      let externalSessionId = input.externalSessionId;
      let sawPartialText = false;
      let sawPartialThinking = false;
      const emittedToolCalls = new Set<string>();
      const toolNamesById = new Map<string, string>();
      let lastAssistantContextUsed: number | undefined;
      let lastResultError: string | undefined;
      let aborted = false;

      const onAbort = () => {
        aborted = true;
        killProcessTree(child);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }

      const handleLine = (line: string) => {
        let data: ClaudeStreamPayload;
        try {
          data = JSON.parse(line) as ClaudeStreamPayload;
        } catch {
          return;
        }

        if (data.session_id) {
          externalSessionId = data.session_id;
          input.onExternalSessionId?.(data.session_id);
        }

        if (data.type === "stream_event" && data.event) {
          const ev = data.event;
          if (ev.type === "content_block_delta" && ev.delta) {
            if (ev.delta.type === "thinking_delta" && ev.delta.thinking) {
              sawPartialThinking = true;
              emit({
                type: "thinking_delta",
                sessionId: input.sessionId,
                turnId: input.turnId,
                delta: ev.delta.thinking,
              });
            } else if (ev.delta.type === "text_delta" && ev.delta.text) {
              sawPartialText = true;
              emit({
                type: "text_delta",
                sessionId: input.sessionId,
                turnId: input.turnId,
                delta: ev.delta.text,
              });
            }
          } else if (ev.type === "message_delta" && ev.usage) {
            const deltaCtx =
              (ev.usage.input_tokens ?? 0) +
              (ev.usage.cache_read_input_tokens ?? 0) +
              (ev.usage.cache_creation_input_tokens ?? 0);
            if (deltaCtx > 0) {
              lastAssistantContextUsed = deltaCtx;
            }
          }
          return;
        }

        if (data.type === "assistant" && Array.isArray(data.message?.content)) {
          if (data.is_api_error_message) {
            const errText = data.message.content
              .map((b) => (typeof b.text === "string" ? b.text : ""))
              .filter(Boolean)
              .join("\n")
              .trim();
            if (errText) lastResultError = errText;
            sawPartialText = false;
            sawPartialThinking = false;
            return;
          }

          const stepUsage = data.message.usage;
          if (stepUsage) {
            const stepCtx =
              (stepUsage.input_tokens ?? 0) +
              (stepUsage.cache_read_input_tokens ?? 0) +
              (stepUsage.cache_creation_input_tokens ?? 0);
            if (stepCtx > 0) {
              lastAssistantContextUsed = stepCtx;
            }
          }

          for (const block of data.message.content) {
            if (block.type === "thinking" && block.thinking && !sawPartialThinking) {
              emit({
                type: "thinking_delta",
                sessionId: input.sessionId,
                turnId: input.turnId,
                delta: block.thinking,
              });
            } else if (block.type === "text" && block.text && !sawPartialText) {
              emit({
                type: "text_delta",
                sessionId: input.sessionId,
                turnId: input.turnId,
                delta: block.text,
              });
            } else if (block.type === "tool_use" && block.id && block.name) {
              const canonicalName = normalizeClaudeToolName(block.name);
              toolNamesById.set(block.id, canonicalName);
              if (!emittedToolCalls.has(block.id)) {
                emittedToolCalls.add(block.id);
                emit({
                  type: "tool_call",
                  sessionId: input.sessionId,
                  turnId: input.turnId,
                  toolCallId: block.id,
                  toolName: canonicalName,
                  input: block.input ?? {},
                });
              }
            }
          }
          // Reset partial flags for the next assistant message in multi-step tool loop
          sawPartialText = false;
          sawPartialThinking = false;
          return;
        }

        if (data.type === "user" && Array.isArray(data.message?.content)) {
          for (const block of data.message.content) {
            if (block.type === "tool_result" && block.tool_use_id) {
              const outputText =
                typeof block.content === "string"
                  ? block.content
                  : JSON.stringify(block.content ?? "", null, 2);
              emit({
                type: "tool_result",
                sessionId: input.sessionId,
                turnId: input.turnId,
                toolCallId: block.tool_use_id,
                toolName: toolNamesById.get(block.tool_use_id),
                output: outputText.slice(0, 12000),
                isError: Boolean(block.is_error),
              });
            }
          }
          return;
        }

        if (data.type === "result") {
          if (data.usage) {
            const uncached = data.usage.input_tokens;
            const cacheRead = data.usage.cache_read_input_tokens;
            const cacheWrite = data.usage.cache_creation_input_tokens;
            const totalInput =
              uncached !== undefined || cacheRead !== undefined || cacheWrite !== undefined
                ? (uncached ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
                : undefined;

            const modelEntry =
              data.modelUsage?.[input.model] ??
              (data.modelUsage ? Object.values(data.modelUsage)[0] : undefined);
            const contextWindowTokens =
              typeof modelEntry?.contextWindow === "number" && modelEntry.contextWindow > 0
                ? modelEntry.contextWindow
                : undefined;

            emit({
              type: "usage",
              sessionId: input.sessionId,
              turnId: input.turnId,
              usage: {
                inputTokens: totalInput,
                outputTokens: data.usage.output_tokens,
                cachedTokens: cacheRead,
                cacheWriteTokens: cacheWrite,
                ...(lastAssistantContextUsed !== undefined
                  ? { contextUsedTokens: lastAssistantContextUsed }
                  : {}),
                ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
              },
            });
          }
          if (data.is_error && data.result) {
            lastResultError = data.result;
            emit({
              type: "error",
              sessionId: input.sessionId,
              turnId: input.turnId,
              code: "CLAUDE_RESULT_ERROR",
              message: data.result,
            });
          }
        }
      };

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => lineBuffer.push(chunk, handleLine));

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => stderrRing.push(chunk));

      return await new Promise<RunTurnResult>((resolve, reject) => {
        child.on("error", (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        });

        child.on("close", (code) => {
          signal.removeEventListener("abort", onAbort);
          lineBuffer.flush(handleLine);
          if (aborted) {
            resolve({ externalSessionId, aborted: true });
            return;
          }
          if (code !== 0) {
            const stderrText = stderrRing.toString();
            reject(
              new Error(
                lastResultError ||
                  stderrText ||
                  `Claude Code exited with code ${String(code)}. Check Base URL & Auth Token.`,
              ),
            );
            return;
          }
          resolve({ externalSessionId, aborted: false });
        });
      });
    } finally {
      cleanupTempMcp();
    }
  }
}
