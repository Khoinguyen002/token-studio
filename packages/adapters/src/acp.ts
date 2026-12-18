import { spawn } from "node:child_process";
import {
  TOKEN_PLAN_ENDPOINTS,
  type AdapterStatus,
  type AgentEngine,
  type PermissionMode,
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

export interface AcpAdapterOptions {
  getCommand: () => { command: string; args: string[] };
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

function decideAcpPermission(
  mode: PermissionMode,
  params: Record<string, unknown>,
): { allow: boolean; optionId: string } {
  const options = Array.isArray(params.options)
    ? (params.options as Array<{ optionId?: string; kind?: string }>)
    : [];
  const allowOpt =
    options.find((o) => o.kind === "allow_once" || o.kind === "allow_always")?.optionId ??
    "allow_once";
  const rejectOpt =
    options.find((o) => o.kind === "reject_once" || o.kind === "reject_always")?.optionId ??
    "reject_once";

  if (mode === "plan") {
    return { allow: false, optionId: rejectOpt };
  }
  return { allow: true, optionId: allowOpt };
}

export class AcpAdapter implements AgentEngine {
  readonly id = "acp" as const;
  readonly label = "ACP Adapter (qwen-code / opencode acp / agy acp)";
  readonly description =
    "Bidirectional JSON-RPC 2.0 Agent Client Protocol over stdio — vendor-neutral anti-lock-in adapter (stateless per turn).";
  readonly protocol = "ACP JSON-RPC 2.0 (NDJSON stdio)";
  readonly supportsResume = false;

  private readonly getCommand: () => { command: string; args: string[] };

  constructor(options: AcpAdapterOptions) {
    this.getCommand = options.getCommand;
  }

  async checkAvailability(): Promise<AdapterStatus> {
    const { command, args } = this.getCommand();
    const binaryPath = findBinary(command);
    if (!binaryPath) {
      return {
        id: this.id,
        label: this.label,
        description: this.description,
        protocol: this.protocol,
        supportsResume: this.supportsResume,
        available: false,
        reason: `Configured ACP command \`${command} ${args.join(" ")}\` not found in PATH`,
        installHint:
          "Install Qwen Code (npm i -g @qwen-code/qwen-code) or set ACP_COMMAND in Settings (e.g. `opencode acp`, `agy acp`).",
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
      version: version ?? `${command} ${args.join(" ")}`.trim(),
    };
  }

  async runTurn(
    input: RunTurnInput,
    emit: (event: StudioEvent) => void,
    signal: AbortSignal,
  ): Promise<RunTurnResult> {
    const { command, args } = this.getCommand();
    const binaryPath = findBinary(command);
    if (!binaryPath) {
      throw new Error(`ACP binary \`${command}\` not found.`);
    }

    const PROXY_COMPATIBLE_ACP_BINS = new Set(["qwen", "qwen-code", "opencode", "claude", "codex"]);
    const baseBin = command.split("/").pop()?.toLowerCase() ?? "";
    const useProxy = Boolean(input.proxyConfig && PROXY_COMPATIBLE_ACP_BINS.has(baseBin));

    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.ANTHROPIC_API_KEY;
    delete childEnv.DASHSCOPE_API_KEY;
    delete childEnv.OPENAI_API_BASE;
    delete childEnv.ANTHROPIC_CUSTOM_HEADERS;
    delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;

    if (useProxy && input.proxyConfig) {
      childEnv.TOKEN_PLAN_API_KEY = input.proxyConfig.ephemeralToken;
      childEnv.OPENAI_API_KEY = input.proxyConfig.ephemeralToken;
      childEnv.OPENAI_BASE_URL = input.proxyConfig.openaiBaseUrl;
      childEnv.ANTHROPIC_AUTH_TOKEN = input.proxyConfig.ephemeralToken;
      childEnv.ANTHROPIC_BASE_URL = input.proxyConfig.anthropicBaseUrl;
    } else {
      childEnv.TOKEN_PLAN_API_KEY = input.apiKey;
      childEnv.OPENAI_API_KEY = input.apiKey;
      childEnv.OPENAI_BASE_URL = TOKEN_PLAN_ENDPOINTS.openaiBaseUrl;
      childEnv.ANTHROPIC_AUTH_TOKEN = input.apiKey;
      childEnv.ANTHROPIC_BASE_URL = TOKEN_PLAN_ENDPOINTS.anthropicBaseUrl;
    }

    if (signal.aborted) {
      return { externalSessionId: input.externalSessionId, aborted: true };
    }

    const child = spawn(binaryPath, args, {
      cwd: input.workspaceRoot,
      env: childEnv,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });

    const stderrRing = new RingBuffer();
    const lineBuffer = new LineBuffer();
    let nextId = 1;
    let acpSessionId = input.externalSessionId;
    let aborted = false;

    const pending = new Map<
      number,
      { resolve: (res: Record<string, unknown>) => void; reject: (err: Error) => void }
    >();

    const sendRaw = (payload: object) => {
      if (!child.stdin.destroyed) {
        child.stdin.write(`${JSON.stringify(payload)}\n`);
      }
    };

    const sendRequest = (
      method: string,
      params: Record<string, unknown>,
    ): Promise<Record<string, unknown>> => {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        sendRaw({ jsonrpc: "2.0", id, method, params });
      });
    };

    const onAbort = () => {
      aborted = true;
      if (acpSessionId) {
        sendRaw({
          jsonrpc: "2.0",
          method: "session/cancel",
          params: { sessionId: acpSessionId },
        });
      }
      killProcessTree(child, 1500);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }

    const handleLine = (line: string) => {
      let msg: JsonRpcMessage;
      try {
        msg = JSON.parse(line) as JsonRpcMessage;
      } catch {
        return;
      }

      // 1. Response to our outgoing JSON-RPC request
      if (msg.id !== undefined && !msg.method) {
        const entry = pending.get(Number(msg.id));
        if (entry) {
          pending.delete(Number(msg.id));
          if (msg.error) {
            entry.reject(new Error(msg.error.message ?? "ACP JSON-RPC error"));
          } else {
            entry.resolve(msg.result ?? {});
          }
        }
        return;
      }

      // 2. Bidirectional Agent -> Client request (MUST reply to avoid deadlock!)
      if (msg.id !== undefined && msg.method) {
        const params = msg.params ?? {};
        if (msg.method === "session/request_permission") {
          const decision = decideAcpPermission(input.permissionMode, params);
          const toolCall = params.toolCall as Record<string, unknown> | undefined;
          emit({
            type: "permission_request",
            sessionId: input.sessionId,
            turnId: input.turnId,
            requestId: String(msg.id),
            toolName: String(toolCall?.title ?? toolCall?.kind ?? "acp_tool"),
            summary: JSON.stringify(toolCall ?? params).slice(0, 300),
            decision: decision.allow ? "auto_allowed" : "auto_denied",
          });
          sendRaw({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              outcome: { outcome: "selected", optionId: decision.optionId },
            },
          });
        } else {
          sendRaw({
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: -32601,
              message: `Method ${msg.method} not supported by Studio MVP host`,
            },
          });
        }
        return;
      }

      // 3. Notifications (session/update)
      if (msg.method === "session/update" && msg.params) {
        const update = (msg.params.update ?? msg.params) as Record<string, unknown>;
        const updateType = String(update.sessionUpdate ?? update.type ?? "");
        const content = update.content as { text?: string } | undefined;

        if (updateType === "agent_thought_chunk" && content?.text) {
          emit({
            type: "thinking_delta",
            sessionId: input.sessionId,
            turnId: input.turnId,
            delta: content.text,
          });
        } else if (updateType === "agent_message_chunk" && content?.text) {
          emit({
            type: "text_delta",
            sessionId: input.sessionId,
            turnId: input.turnId,
            delta: content.text,
          });
        } else if (updateType === "tool_call") {
          emit({
            type: "tool_call",
            sessionId: input.sessionId,
            turnId: input.turnId,
            toolCallId: String(update.toolCallId ?? Date.now()),
            toolName: String(update.title ?? update.kind ?? "tool"),
            input: update.rawInput ?? {},
          });
        } else if (updateType === "tool_call_update") {
          const status = String(update.status ?? "");
          if (status === "completed" || status === "failed") {
            emit({
              type: "tool_result",
              sessionId: input.sessionId,
              turnId: input.turnId,
              toolCallId: String(update.toolCallId ?? ""),
              output: JSON.stringify(update.rawOutput ?? update.content ?? "").slice(0, 12000),
              isError: status === "failed",
            });
          }
        }
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => lineBuffer.push(chunk, handleLine));

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => stderrRing.push(chunk));

    child.on("close", (code) => {
      for (const [, entry] of pending) {
        entry.reject(
          new Error(stderrRing.toString() || `ACP process closed early (code ${String(code)})`),
        );
      }
      pending.clear();
    });

    try {
      await sendRequest("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "token-studio", version: "0.1.0" },
      });

      const sessionRes = await sendRequest("session/new", {
        cwd: input.workspaceRoot,
        mcpServers: [],
      });
      acpSessionId = String(sessionRes.sessionId ?? acpSessionId ?? input.sessionId);

      if (aborted || signal.aborted) {
        return { externalSessionId: undefined, aborted: true };
      }
      const promptText = formatPromptWithContext(input.prompt, input.attachedContext, {
        remoteNode: Boolean(input.nodeMcp),
      });
      await sendRequest("session/prompt", {
        sessionId: acpSessionId,
        prompt: [{ type: "text", text: promptText }],
      });

      // ACP process is torn down after each turn, so externalSessionId is not resumable across turns
      return { externalSessionId: undefined, aborted };
    } finally {
      signal.removeEventListener("abort", onAbort);
      killProcessTree(child, 500);
    }
  }
}
