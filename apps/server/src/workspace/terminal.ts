import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { TerminalClientMessageSchema } from "@studio/protocol";
import { killProcessTree } from "@studio/adapters";
import type { WebSocket } from "ws";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PTY_SCRIPT_PATH = path.resolve(__dirname, "../../scripts/pty_bridge.py");
const HIGH_WATER_BYTES = 1024 * 1024; // 1MB WS backpressure cap

export class TerminalManager {
  private readonly activeTerminals = new Set<ChildProcess>();

  attach(ws: WebSocket, workspaceRoot: string, cols = 100, rows = 28): void {
    const child = spawn("python3", [PTY_SCRIPT_PATH, workspaceRoot, String(cols), String(rows)], {
      cwd: workspaceRoot,
      detached: true,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });

    this.activeTerminals.add(child);
    const ctrlPipe = child.stdio[3] as Writable | null;

    let paused = false;
    const maybeResume = () => {
      if (paused && ws.bufferedAmount < HIGH_WATER_BYTES / 2) {
        paused = false;
        child.stdout?.resume();
      }
    };

    const resumeTimer = setInterval(maybeResume, 50);

    child.stdout?.on("data", (chunk: Buffer) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(JSON.stringify({ type: "output", data: chunk.toString("utf8") }));
      if (ws.bufferedAmount > HIGH_WATER_BYTES && !paused) {
        paused = true;
        child.stdout?.pause();
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: "output", data: chunk.toString("utf8") }));
      }
    });

    child.on("error", (err) => {
      clearInterval(resumeTimer);
      this.activeTerminals.delete(child);
      if (ws.readyState === ws.OPEN) {
        ws.send(
          JSON.stringify({
            type: "output",
            data: `\r\n\x1b[31m[terminal error: ${err.message}]\x1b[0m\r\n`,
          }),
        );
        ws.send(JSON.stringify({ type: "exit", code: 1 }));
        ws.close();
      }
    });

    child.on("close", (code) => {
      clearInterval(resumeTimer);
      this.activeTerminals.delete(child);
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: "exit", code: code ?? 0 }));
        ws.close();
      }
    });

    ws.on("message", (raw) => {
      try {
        const parsed = TerminalClientMessageSchema.safeParse(JSON.parse(String(raw)));
        if (!parsed.success) return;
        if (parsed.data.type === "input") {
          child.stdin?.write(parsed.data.data);
        } else if (parsed.data.type === "resize") {
          ctrlPipe?.write(
            `${JSON.stringify({ cols: parsed.data.cols, rows: parsed.data.rows })}\n`,
          );
        }
      } catch {
        // ignore malformed WS frames
      }
    });

    ws.on("close", () => {
      clearInterval(resumeTimer);
      this.activeTerminals.delete(child);
      killProcessTree(child, 500);
    });
  }

  killAll(): void {
    for (const child of this.activeTerminals) {
      killProcessTree(child, 500);
    }
    this.activeTerminals.clear();
  }
}
