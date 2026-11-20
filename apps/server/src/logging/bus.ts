import type { AdapterId, LogLevel, LogSubsystem, SystemLogEntry } from "@studio/protocol";
import type { WebSocket } from "ws";
import type { LogStore } from "./store.js";

const HIGH_WATER_BYTES = 1024 * 1024; // 1 MB WS backpressure cap

interface LogWsSubscriber {
  ws: WebSocket;
  droppedCount: number;
}

export class LoggerBus {
  private readonly store: LogStore;
  private readonly subscribers = new Set<LogWsSubscriber>();

  constructor(store: LogStore) {
    this.store = store;
  }

  attachSocket(ws: WebSocket): void {
    const sub: LogWsSubscriber = { ws, droppedCount: 0 };
    this.subscribers.add(sub);
    const detach = () => {
      this.subscribers.delete(sub);
    };
    ws.on("close", detach);
    ws.on("error", detach);
  }

  log(input: {
    level: LogLevel;
    subsystem: LogSubsystem;
    event: string;
    traceId?: string;
    sessionId?: string;
    turnId?: string;
    llmRequestId?: string;
    toolCallId?: string;
    adapterId?: AdapterId;
    durationMs?: number;
    summary: string;
    data?: Record<string, unknown>;
  }): SystemLogEntry | null {
    const entry = this.store.insertSystemLog(input);
    if (!entry) return null;

    const frame = JSON.stringify({ type: "log_entry", entry });

    for (const sub of this.subscribers) {
      if (sub.ws.readyState !== sub.ws.OPEN) continue;

      if (sub.ws.bufferedAmount > HIGH_WATER_BYTES) {
        // Under backpressure: drop debug/info frames, prioritize warn/error
        if (entry.level === "debug" || entry.level === "info") {
          sub.droppedCount += 1;
          continue;
        }
      } else if (sub.droppedCount > 0) {
        try {
          sub.ws.send(JSON.stringify({ type: "logs_dropped", count: sub.droppedCount }));
          sub.droppedCount = 0;
        } catch {
          // NEVER log /ws/logs send errors back into LoggerBus (prevents circular flood)
          continue;
        }
      }

      try {
        sub.ws.send(frame);
      } catch {
        // ignore failing log subscriber
      }
    }

    return entry;
  }

  debug(subsystem: LogSubsystem, event: string, summary: string, extra?: Partial<Parameters<LoggerBus["log"]>[0]>) {
    return this.log({ level: "debug", subsystem, event, summary, ...extra });
  }

  info(subsystem: LogSubsystem, event: string, summary: string, extra?: Partial<Parameters<LoggerBus["log"]>[0]>) {
    return this.log({ level: "info", subsystem, event, summary, ...extra });
  }

  warn(subsystem: LogSubsystem, event: string, summary: string, extra?: Partial<Parameters<LoggerBus["log"]>[0]>) {
    return this.log({ level: "warn", subsystem, event, summary, ...extra });
  }

  error(subsystem: LogSubsystem, event: string, summary: string, extra?: Partial<Parameters<LoggerBus["log"]>[0]>) {
    return this.log({ level: "error", subsystem, event, summary, ...extra });
  }
}
