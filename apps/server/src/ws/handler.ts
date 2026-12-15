import crypto from "node:crypto";
import type http from "node:http";
import { StringDecoder } from "node:string_decoder";
import { AgentClientMessageSchema } from "@studio/protocol";
import WebSocket, { WebSocketServer } from "ws";
import { extractClientIp } from "../notifications/service.js";
import { assertSafeNodeId, nodePathError, normalizeNodePath } from "../nodes/paths.js";
import {
  extractToken,
  isAllowedHost,
  isAllowedOrigin,
  safeTokenEquals,
  verifyCloudflareAccessIdentity,
  type ServerDeps,
} from "../routes/deps.js";

function attachRemoteTerminalBridge(
  deps: ServerDeps,
  browserWs: WebSocket,
  target: { nodeId: string; dir: string },
  opts: { cols: number; rows: number; sessionId?: string },
): void {
  const { loggerBus, sfClient } = deps;
  const traceId = `rterm-${crypto.randomUUID().slice(0, 8)}`;
  loggerBus.info(
    "terminal",
    "terminal.remote_spawn",
    `Remote PTY requested on node ${target.nodeId} (${opts.cols}x${opts.rows}${target.dir ? `, dir=${target.dir}` : ""})`,
    { traceId, sessionId: opts.sessionId },
  );

  let sfWs: WebSocket | null = null;
  let closed = false;
  const pendingInputs: Buffer[] = [];
  let pendingBytes = 0;
  const decoder = new StringDecoder("utf8");

  let alive = true;
  const pingTimer = setInterval(() => {
    if (browserWs.readyState !== browserWs.OPEN) return;
    if (!alive) {
      browserWs.terminate();
      return;
    }
    alive = false;
    try {
      browserWs.ping();
    } catch {
      // ignore
    }
  }, 25_000);
  pingTimer.unref?.();

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(pingTimer);
    if (sfWs) {
      try {
        sfWs.close();
      } catch {
        sfWs.terminate();
      }
      sfWs = null;
    }
  };

  browserWs.on("pong", () => {
    alive = true;
  });

  browserWs.on("message", (raw) => {
    if (closed) return;
    try {
      const msg = JSON.parse(String(raw)) as { type?: string; data?: string };
      if (msg.type === "input" && typeof msg.data === "string" && msg.data.length > 0) {
        const buf = Buffer.from(msg.data, "utf8");
        if (sfWs && sfWs.readyState === WebSocket.OPEN) {
          sfWs.send(buf, { binary: true });
        } else if (pendingBytes + buf.length <= 64 * 1024) {
          pendingInputs.push(buf);
          pendingBytes += buf.length;
        }
      }
    } catch {
      // ignore malformed messages
    }
  });

  browserWs.on("close", cleanup);
  browserWs.on("error", cleanup);

  void sfClient
    .openShellStream(target.nodeId, {
      cols: opts.cols,
      rows: opts.rows,
      dir: target.dir,
    })
    .then((remoteWs) => {
      if (closed || browserWs.readyState !== browserWs.OPEN) {
        try {
          remoteWs.close();
        } catch {
          remoteWs.terminate();
        }
        return;
      }
      sfWs = remoteWs;
      while (pendingInputs.length > 0) {
        const chunk = pendingInputs.shift()!;
        remoteWs.send(chunk, { binary: true });
      }
      pendingBytes = 0;

      remoteWs.on("message", (rawData) => {
        if (closed || browserWs.readyState !== browserWs.OPEN) return;
        const buf = Buffer.isBuffer(rawData)
          ? rawData
          : Array.isArray(rawData)
            ? Buffer.concat(rawData)
            : Buffer.from(rawData);
        const text = decoder.write(buf);
        if (text) {
          try {
            browserWs.send(JSON.stringify({ type: "output", data: text }));
          } catch {
            // ignore
          }
        }
      });

      remoteWs.on("close", () => {
        if (closed) return;
        const tail = decoder.end();
        if (browserWs.readyState === browserWs.OPEN) {
          try {
            if (tail) {
              browserWs.send(JSON.stringify({ type: "output", data: tail }));
            }
            browserWs.send(JSON.stringify({ type: "exit", code: 0 }));
            browserWs.close();
          } catch {
            // ignore
          }
        }
        cleanup();
      });

      remoteWs.on("error", (err) => {
        if (closed) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (browserWs.readyState === browserWs.OPEN) {
          try {
            browserWs.send(
              JSON.stringify({
                type: "output",
                data: `\r\n\x1b[31m[remote shell error: ${msg}]\x1b[0m\r\n`,
              }),
            );
            browserWs.send(JSON.stringify({ type: "exit", code: 1 }));
            browserWs.close();
          } catch {
            // ignore
          }
        }
        cleanup();
      });
    })
    .catch((err) => {
      if (closed) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (browserWs.readyState === browserWs.OPEN) {
        try {
          browserWs.send(
            JSON.stringify({
              type: "output",
              data: `\r\n\x1b[31m[remote shell unavailable: ${msg}]\x1b[0m\r\n`,
            }),
          );
          browserWs.send(JSON.stringify({ type: "exit", code: 1 }));
          browserWs.close();
        } catch {
          // ignore
        }
      }
      cleanup();
    });
}

export function attachWebSocketHandler(
  server: http.Server,
  deps: ServerDeps,
): { closeAll: () => void } {
  const { config, repo, loggerBus, sessionManager, allowedHostSet } = deps;

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 2 * 1024 * 1024,
  });

  server.on("upgrade", (req, socket, head) => {
    void (async () => {
      if (!isAllowedHost(req.headers.host, allowedHostSet)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }

      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;

      const origin = req.headers.origin;
      if (origin && !isAllowedOrigin(origin, allowedHostSet)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }

      const token = extractToken(req);
      const tokenOk = safeTokenEquals(token, config.authToken);
      const cfResult = tokenOk
        ? { ok: false }
        : await verifyCloudflareAccessIdentity(deps, { raw: req.headers });
      if (!tokenOk && !cfResult.ok) {
        loggerBus.warn(
          "ws",
          "ws.unauthorized",
          `Unauthorized WS upgrade on ${req.url ?? "/"}${cfResult.reason ? ` (${cfResult.reason})` : ""}`,
        );
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      deps.notifications.recordAccess(
        tokenOk ? "token" : ((cfResult as { email?: string }).email ?? "cf-access"),
        extractClientIp((n) => {
          const v = req.headers[n];
          return Array.isArray(v) ? v[0] : v;
        }),
        req.headers["user-agent"],
        req.headers["cf-ipcountry"] as string | undefined,
      );

      if (
        pathname !== "/ws/terminal" &&
        pathname !== "/ws/agent" &&
        pathname !== "/ws/logs" &&
        pathname !== "/ws/hunonic"
      ) {
        if (pathname === "/ws/workspace") {
          socket.write("HTTP/1.1 410 Gone\r\n\r\n");
          socket.destroy();
          return;
        }
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      // Require a remote node target for /ws/terminal (Pure Hub disables local host PTYs)
      let remoteTerminalTarget: { nodeId: string; dir: string } | null = null;
      if (pathname === "/ws/terminal") {
        const directNodeId = url.searchParams.get("nodeId")?.trim() || "";
        const directDir = url.searchParams.get("dir")?.trim() || "";
        const termSessionId = url.searchParams.get("sessionId")?.trim() || "";
        const termProjectId = url.searchParams.get("projectId")?.trim() || "";

        if (directNodeId && !termSessionId && !termProjectId) {
          if (!assertSafeNodeId(directNodeId) || nodePathError(directDir, true)) {
            socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
            socket.destroy();
            return;
          }
          remoteTerminalTarget = { nodeId: directNodeId, dir: normalizeNodePath(directDir) };
        } else if (termSessionId) {
          const sess = repo.getSession(termSessionId);
          if (!sess) {
            socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
            socket.destroy();
            return;
          }
          if (!sess.nodeId) {
            socket.write("HTTP/1.1 410 Gone\r\n\r\n");
            socket.destroy();
            return;
          }
          const proj = sess.projectId ? repo.getProject(sess.projectId) : null;
          const dir = proj && proj.nodeId === sess.nodeId ? proj.path : "";
          remoteTerminalTarget = { nodeId: sess.nodeId, dir };
        } else if (termProjectId) {
          const proj = repo.getProject(termProjectId);
          if (!proj) {
            socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
            socket.destroy();
            return;
          }
          if (!proj.nodeId) {
            socket.write("HTTP/1.1 410 Gone\r\n\r\n");
            socket.destroy();
            return;
          }
          remoteTerminalTarget = { nodeId: proj.nodeId, dir: proj.path };
        } else {
          socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
          socket.destroy();
          return;
        }
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        if (pathname === "/ws/logs") {
          loggerBus.attachSocket(ws);
          return;
        }

        if (pathname === "/ws/hunonic") {
          let closed = false;
          let alive = true;
          const pingTimer = setInterval(() => {
            if (ws.readyState !== ws.OPEN) return;
            if (!alive) {
              ws.terminate();
              return;
            }
            alive = false;
            try {
              ws.ping();
            } catch {
              // ignore
            }
          }, 25_000);
          pingTimer.unref?.();
          ws.on("pong", () => {
            alive = true;
          });

          const sendSnapshot = (
            snapshot: ReturnType<typeof deps.hunonicService.getSnapshot>,
          ) => {
            if (closed || ws.readyState !== ws.OPEN) return;
            try {
              ws.send(JSON.stringify({ type: "snapshot", snapshot }));
            } catch {
              // ignore
            }
          };

          const unsubscribe = deps.hunonicService.subscribe(sendSnapshot);
          sendSnapshot(deps.hunonicService.getSnapshot());

          const cleanup = () => {
            if (closed) return;
            closed = true;
            clearInterval(pingTimer);
            unsubscribe();
          };
          ws.on("close", cleanup);
          ws.on("error", cleanup);
          return;
        }

        if (pathname === "/ws/terminal" && remoteTerminalTarget) {
          const cols = Number(url.searchParams.get("cols") ?? 100);
          const rows = Number(url.searchParams.get("rows") ?? 28);
          const termSessionId = url.searchParams.get("sessionId") || undefined;
          attachRemoteTerminalBridge(deps, ws, remoteTerminalTarget, {
            cols,
            rows,
            sessionId: termSessionId,
          });
          return;
        }

        if (pathname === "/ws/agent") {
          const clientId = `ws-${crypto.randomUUID().slice(0, 8)}`;
          let closed = false;
          // Keepalive: proxies (nginx default proxy_read_timeout 60s, Cloudflare)
          // drop idle upgraded connections, which the browser reports as code=1006
          // and the UI used to surface as repeated "reconnected" toasts while the
          // user was just typing. Ping every 25s and drop peers that stop answering.
          let alive = true;
          const pingTimer = setInterval(() => {
            if (ws.readyState !== ws.OPEN) return;
            if (!alive) {
              ws.terminate();
              return;
            }
            alive = false;
            try {
              ws.ping();
            } catch {
              /* socket already closing */
            }
          }, 25_000);
          ws.on("pong", () => {
            alive = true;
          });
          loggerBus.debug("ws", "ws.agent.connect", `Agent WS connected (${clientId})`, {
            traceId: clientId,
          });

          const unsubscribe = sessionManager.subscribe((event) => {
            if (ws.readyState !== ws.OPEN) return;
            try {
              ws.send(JSON.stringify(event));
            } catch (err) {
              loggerBus.warn(
                "ws",
                "ws.agent.send_error",
                `Agent WS send failed (${clientId}): ${err instanceof Error ? err.message : String(err)}`,
                {
                  traceId: clientId,
                  sessionId: "sessionId" in event ? event.sessionId : undefined,
                  turnId: "turnId" in event ? event.turnId : undefined,
                  data: { eventType: event.type },
                },
              );
            }
          });

          const cleanup = (
            kind: "close" | "error",
            detail?: { code?: number; reason?: string; error?: string },
          ) => {
            if (closed) return;
            closed = true;
            clearInterval(pingTimer);
            unsubscribe();
            const abnormal =
              kind === "error" ||
              (detail?.code !== undefined &&
                detail.code !== 1000 &&
                detail.code !== 1001 &&
                detail.code !== 1005);
            loggerBus.log({
              level: abnormal ? "warn" : "debug",
              subsystem: "ws",
              event: kind === "error" ? "ws.agent.error" : "ws.agent.close",
              traceId: clientId,
              summary:
                kind === "error"
                  ? `Agent WS error (${clientId}): ${detail?.error ?? "unknown"}`
                  : `Agent WS closed (${clientId}, code=${detail?.code ?? "unknown"}${detail?.reason ? `, ${detail.reason}` : ""})`,
              data: detail,
            });
          };

          ws.on("close", (code, reasonBuf) => {
            const reason = reasonBuf?.toString("utf8").slice(0, 120) || undefined;
            cleanup("close", { code, reason });
          });
          ws.on("error", (err) => {
            cleanup("error", { error: err instanceof Error ? err.message : String(err) });
          });

          ws.on("message", (raw) => {
            try {
              const parsed = AgentClientMessageSchema.safeParse(JSON.parse(String(raw)));
              if (!parsed.success) {
                loggerBus.warn(
                  "ws",
                  "ws.agent.invalid_payload",
                  `Invalid agent WS payload (${clientId})`,
                  {
                    traceId: clientId,
                    data: { issues: parsed.error.issues.slice(0, 5) },
                  },
                );
                ws.send(
                  JSON.stringify({
                    type: "error",
                    sessionId: "unknown",
                    turnId: "invalid",
                    code: "INVALID_PAYLOAD",
                    message: "Invalid agent message payload",
                  }),
                );
                return;
              }

              if (parsed.data.type === "abort_turn") {
                sessionManager.abortTurn(parsed.data.sessionId);
                return;
              }

              if (parsed.data.type === "permission_response") {
                sessionManager.resolvePermission(
                  parsed.data.sessionId,
                  parsed.data.requestId,
                  parsed.data.optionId,
                  parsed.data.allow,
                );
                return;
              }

              if (parsed.data.type === "elicitation_response") {
                sessionManager.resolveElicitation(
                  parsed.data.sessionId,
                  parsed.data.requestId,
                  parsed.data.action,
                  parsed.data.content,
                );
                return;
              }

              void sessionManager.runTurn({
                sessionId: parsed.data.sessionId,
                clientTurnId: parsed.data.clientTurnId,
                prompt: parsed.data.prompt,
                adapterId: parsed.data.adapterId,
                accountId: parsed.data.accountId,
                model: parsed.data.model,
                thinkingLevel: parsed.data.thinkingLevel,
                permissionMode: parsed.data.permissionMode,
                apiKey: config.tokenPlanApiKey,
                globalSystemPrompt: config.systemPrompt,
                attachedContext: parsed.data.attachedContext,
              });
            } catch {
              // ignore malformed JSON
            }
          });
        }
      });
    })().catch((err) => {
      loggerBus.error(
        "ws",
        "ws.upgrade_error",
        `WS upgrade error: ${err instanceof Error ? err.message : String(err)}`,
      );
      try {
        socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
        socket.destroy();
      } catch {
        // ignore
      }
    });
  });

  return {
    closeAll: () => {
      for (const client of wss.clients) {
        try {
          client.close();
        } catch {
          // ignore
        }
      }
    },
  };
}
