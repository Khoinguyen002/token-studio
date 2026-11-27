import {
  type AdapterStatus,
  type AgentEngine,
  type RunTurnInput,
  type RunTurnResult,
  type StudioEvent,
} from "@studio/protocol";
import { findBinary, formatPromptWithContext, getBinaryVersion } from "./process-utils.js";

export interface OpenCodeAdapterOptions {
  getServerUrl: () => string;
  idleTimeoutMs?: number;
}

export class OpenCodeAdapter implements AgentEngine {
  readonly id = "opencode" as const;
  readonly label = "OpenCode (`opencode serve`)";
  readonly description =
    "Client-server HTTP REST + SSE adapter connecting to a local OpenCode daemon configured for Alibaba Token Plan.";
  readonly protocol = "HTTP REST + SSE (OpenAPI 3.1)";
  readonly supportsResume = true;

  private readonly getServerUrl: () => string;
  private readonly idleTimeoutMs: number;

  constructor(options: OpenCodeAdapterOptions) {
    this.getServerUrl = options.getServerUrl;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
  }

  async checkAvailability(): Promise<AdapterStatus> {
    const baseUrl = this.getServerUrl().replace(/\/$/, "");
    const binaryPath = findBinary("opencode");
    const version = binaryPath ? await getBinaryVersion(binaryPath) : undefined;

    try {
      const res = await fetch(`${baseUrl}/global/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        return {
          id: this.id,
          label: this.label,
          description: this.description,
          protocol: this.protocol,
          supportsResume: this.supportsResume,
          available: true,
          binaryPath,
          version: version ?? `daemon @ ${baseUrl}`,
        };
      }
    } catch {
      // daemon not reachable
    }

    return {
      id: this.id,
      label: this.label,
      description: this.description,
      protocol: this.protocol,
      supportsResume: this.supportsResume,
      available: false,
      binaryPath,
      version,
      reason: binaryPath
        ? `OpenCode installed but daemon not reachable at ${baseUrl}`
        : `OpenCode binary not installed and daemon not reachable at ${baseUrl}`,
      installHint: binaryPath
        ? "Run: opencode serve --port 4096"
        : "Install: curl -fsSL https://opencode.ai/install | bash && opencode serve --port 4096",
    };
  }

  async runTurn(
    input: RunTurnInput,
    emit: (event: StudioEvent) => void,
    signal: AbortSignal,
  ): Promise<RunTurnResult> {
    const baseUrl = this.getServerUrl().replace(/\/$/, "");
    const dirParam = `directory=${encodeURIComponent(input.workspaceRoot)}`;
    const dirHeaders: Record<string, string> = {
      "x-opencode-directory": input.workspaceRoot,
    };

    let sessionId = input.externalSessionId;

    if (!sessionId) {
      const createRes = await fetch(`${baseUrl}/session?${dirParam}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...dirHeaders },
        body: JSON.stringify({ title: `Studio ${input.sessionId}` }),
        signal,
      });
      if (!createRes.ok) {
        throw new Error(`OpenCode create session failed: HTTP ${createRes.status}`);
      }
      const created = (await createRes.json()) as { id?: string };
      if (!created.id) {
        throw new Error("OpenCode server did not return a session id.");
      }
      sessionId = created.id;
    }

    const abortRemote = async () => {
      if (!sessionId) return;
      try {
        await fetch(
          `${baseUrl}/session/${encodeURIComponent(sessionId)}/abort?${dirParam}`,
          {
            method: "POST",
            headers: dirHeaders,
            signal: AbortSignal.timeout(2000),
          },
        );
      } catch {
        // best effort
      }
    };

    const sseController = new AbortController();
    const onOuterAbort = () => {
      sseController.abort();
      void abortRemote();
    };
    signal.addEventListener("abort", onOuterAbort, { once: true });

    let idleTimer: NodeJS.Timeout | undefined;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        sseController.abort(new Error("OpenCode SSE stream idle timeout"));
        void abortRemote();
      }, this.idleTimeoutMs);
    };

    let promptError: Error | null = null;

    try {
      const sseRes = await fetch(`${baseUrl}/event?${dirParam}`, {
        headers: { Accept: "text/event-stream", ...dirHeaders },
        signal: sseController.signal,
      });
      if (!sseRes.ok || !sseRes.body) {
        throw new Error(`OpenCode SSE connection failed: HTTP ${sseRes.status}`);
      }

      const promptText = formatPromptWithContext(input.prompt, input.attachedContext, {
        remoteNode: Boolean(input.nodeMcp),
      });

      // Kick off prompt asynchronously while consuming SSE stream; fail-fast on HTTP error
      const promptPromise = fetch(
        `${baseUrl}/session/${encodeURIComponent(sessionId)}/message?${dirParam}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...dirHeaders },
          body: JSON.stringify({
            parts: [{ type: "text", text: promptText }],
            model: input.model !== "auto" ? { modelID: input.model } : undefined,
          }),
          signal: sseController.signal,
        },
      )
        .then(async (res) => {
          if (!res.ok) {
            const bodyText = await res.text().catch(() => "");
            const detail = bodyText ? ` — ${bodyText.slice(0, 200)}` : "";
            promptError = new Error(
              `OpenCode message request failed: HTTP ${res.status}${detail}`,
            );
            sseController.abort(promptError);
          }
        })
        .catch((err) => {
          if (!signal.aborted && !sseController.signal.aborted) {
            promptError = err instanceof Error ? err : new Error(String(err));
            sseController.abort(promptError);
          }
        });

      const reader = sseRes.body.getReader();
      const decoder = new TextDecoder();
      let sseBuf = "";
      let finished = false;
      resetIdleTimer();

      while (!finished) {
        const { done, value } = await reader.read();
        if (done) break;
        resetIdleTimer();
        sseBuf += decoder.decode(value, { stream: true });

        let boundary = sseBuf.indexOf("\n\n");
        while (boundary !== -1) {
          const rawEvent = sseBuf.slice(0, boundary);
          sseBuf = sseBuf.slice(boundary + 2);
          boundary = sseBuf.indexOf("\n\n");

          const dataLines = rawEvent
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => l.slice(5).trim());
          if (dataLines.length === 0) continue;

          try {
            const payload = JSON.parse(dataLines.join("\n")) as {
              type?: string;
              properties?: Record<string, unknown>;
            };
            const props = payload.properties ?? {};
            const part = props.part as Record<string, unknown> | undefined;
            const evSessionId =
              (props.sessionID as string | undefined) ??
              (part?.sessionID as string | undefined);
            if (evSessionId && evSessionId !== sessionId) continue;

            if (payload.type === "message.part.updated" && part) {
              const delta = props.delta as string | undefined;
              if (part.type === "text" && delta) {
                emit({
                  type: "text_delta",
                  sessionId: input.sessionId,
                  turnId: input.turnId,
                  delta,
                });
              } else if (part.type === "reasoning" && delta) {
                emit({
                  type: "thinking_delta",
                  sessionId: input.sessionId,
                  turnId: input.turnId,
                  delta,
                });
              } else if (part.type === "tool" && typeof part.callID === "string") {
                const state = part.state as Record<string, unknown> | undefined;
                if (state?.status === "running") {
                  emit({
                    type: "tool_call",
                    sessionId: input.sessionId,
                    turnId: input.turnId,
                    toolCallId: part.callID,
                    toolName: String(part.tool ?? "tool"),
                    input: state.input ?? {},
                  });
                } else if (state?.status === "completed" || state?.status === "error") {
                  emit({
                    type: "tool_result",
                    sessionId: input.sessionId,
                    turnId: input.turnId,
                    toolCallId: part.callID,
                    toolName: String(part.tool ?? "tool"),
                    output: String(state.output ?? state.error ?? "").slice(0, 12000),
                    isError: state.status === "error",
                  });
                }
              }
            } else if (payload.type === "session.idle" && evSessionId === sessionId) {
              finished = true;
              break;
            }
          } catch {
            // ignore malformed SSE JSON frame
          }
        }
      }

      await promptPromise;
      if (promptError) {
        throw promptError;
      }
      return { externalSessionId: sessionId, aborted: signal.aborted };
    } catch (err) {
      if (promptError) {
        throw promptError;
      }
      if (signal.aborted) {
        return { externalSessionId: sessionId, aborted: true };
      }
      throw err;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      signal.removeEventListener("abort", onOuterAbort);
      sseController.abort();
    }
  }
}
