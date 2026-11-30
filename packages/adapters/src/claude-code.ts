import { spawn } from "node:child_process";
import {
  TOKEN_PLAN_ENDPOINTS,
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

interface ClaudeStreamPayload {
  type?: string;
  subtype?: string;
  session_id?: string;
  is_error?: boolean;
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
  };
  message?: {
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
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

export class ClaudeCodeAdapter implements AgentEngine {
  readonly id = "claude-code" as const;
  readonly label = "Claude Code (Alibaba Anthropic Endpoint)";
  readonly description =
    "Official Claude Code CLI routed to Alibaba Token Plan (/apps/anthropic).";
  readonly protocol = "stream-json (NDJSON stdio)";
  readonly supportsResume = true;

  async checkAvailability(): Promise<AdapterStatus> {
    const binaryPath = findBinary("claude");
    if (!binaryPath) {
      return {
        id: this.id,
        label: this.label,
        description: this.description,
        protocol: this.protocol,
        supportsResume: this.supportsResume,
        available: false,
        reason: "Binary `claude` not found in PATH or ~/.local/bin",
        installHint: "npm install -g @anthropic-ai/claude-code",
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
    const binaryPath = findBinary("claude");
    if (!binaryPath) {
      throw new Error("Claude Code CLI (`claude`) is not installed.");
    }
    if (!input.apiKey) {
      throw new Error(
        "Missing Alibaba Token Plan API Key (sk-sp-...). Configure it in Settings or TOKEN_PLAN_API_KEY.",
      );
    }

    const promptText = formatPromptWithContext(input.prompt, input.attachedContext, {
      remoteNode: Boolean(input.nodeMcp),
    });

    const claudePermissionMode =
      input.permissionMode === "default" || input.permissionMode === "auto"
        ? "acceptEdits"
        : input.permissionMode;

    const args = [
      "-p",
      promptText,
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

    if (input.systemPrompt && input.systemPrompt.trim().length > 0) {
      args.push("--append-system-prompt", input.systemPrompt.trim());
    }

    if (input.externalSessionId) {
      args.push("--resume", input.externalSessionId);
    }

    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    // Avoid nesting conflicts or credential leakage from outer Claude / Cloud sessions
    delete childEnv.CLAUDECODE;
    delete childEnv.CLAUDE_CODE_ENTRYPOINT;
    delete childEnv.ANTHROPIC_API_KEY;
    delete childEnv.ANTHROPIC_CUSTOM_HEADERS;
    delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
    delete childEnv.CLAUDE_CODE_USE_BEDROCK;
    delete childEnv.CLAUDE_CODE_USE_VERTEX;
    delete childEnv.CLAUDE_CODE_USE_FOUNDRY;

    if (input.proxyConfig) {
      childEnv.ANTHROPIC_AUTH_TOKEN = input.proxyConfig.ephemeralToken;
      childEnv.ANTHROPIC_BASE_URL = input.proxyConfig.anthropicBaseUrl;
      childEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    } else {
      childEnv.ANTHROPIC_AUTH_TOKEN = input.apiKey;
      childEnv.ANTHROPIC_BASE_URL = TOKEN_PLAN_ENDPOINTS.anthropicBaseUrl;
    }
    childEnv.ANTHROPIC_MODEL = input.model;
    childEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL = "qwen3.6-flash";
    childEnv.ANTHROPIC_DEFAULT_SONNET_MODEL = "qwen3.8-flash";
    childEnv.ANTHROPIC_DEFAULT_OPUS_MODEL = "qwen4-max-preview";

    const child = spawn(binaryPath, args, {
      cwd: input.workspaceRoot,
      env: childEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stderrRing = new RingBuffer();
    const lineBuffer = new LineBuffer();
    let externalSessionId = input.externalSessionId;
    let sawPartialText = false;
    let sawPartialThinking = false;
    const emittedToolCalls = new Set<string>();
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
    };
    signal.addEventListener("abort", onAbort, { once: true });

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
        }
        return;
      }

      if (data.type === "assistant" && Array.isArray(data.message?.content)) {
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
            if (!emittedToolCalls.has(block.id)) {
              emittedToolCalls.add(block.id);
              emit({
                type: "tool_call",
                sessionId: input.sessionId,
                turnId: input.turnId,
                toolCallId: block.id,
                toolName: block.name,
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
              output: outputText.slice(0, 12000),
              isError: Boolean(block.is_error),
            });
          }
        }
        return;
      }

      if (data.type === "result") {
        if (data.usage) {
          emit({
            type: "usage",
            sessionId: input.sessionId,
            turnId: input.turnId,
            usage: {
              inputTokens: data.usage.input_tokens,
              outputTokens: data.usage.output_tokens,
              cachedTokens: data.usage.cache_read_input_tokens,
              totalCostNote: "Billed in Alibaba Token Plan Credits (check Console Usage Analysis)",
            },
          });
        }
        if (data.is_error && data.result) {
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

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => lineBuffer.push(chunk, handleLine));

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => stderrRing.push(chunk));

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
              stderrText || `Claude Code exited with code ${String(code)}. Check API key & region.`,
            ),
          );
          return;
        }
        resolve({ externalSessionId, aborted: false });
      });
    });
  }
}
