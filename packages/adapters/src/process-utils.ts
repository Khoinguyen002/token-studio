import { execFile, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AttachedContext } from "@studio/protocol";

const execFileAsync = promisify(execFile);

export function findBinary(name: string): string | undefined {
  if (path.isAbsolute(name)) {
    return fs.existsSync(name) ? name : undefined;
  }

  const extraDirs = [
    path.join(os.homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ];
  const envDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const dirs = [...new Set([...envDirs, ...extraDirs])];

  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return undefined;
}

export async function getBinaryVersion(binaryPath: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(binaryPath, ["--version"], {
      timeout: 3000,
    });
    return stdout.trim().split("\n")[0];
  } catch {
    return undefined;
  }
}

export function killProcessTree(child: ChildProcess, graceMs = 1500): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null) return;

  const tryKill = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        // already dead
      }
    }
  };

  tryKill("SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      tryKill("SIGKILL");
    }
  }, graceMs);
  timer.unref();
}

export function formatPromptWithContext(
  prompt: string,
  attachedContext?: AttachedContext[],
  options?: { nativeImages?: boolean; remoteNode?: boolean },
): string {
  if (!attachedContext || attachedContext.length === 0) return prompt;

  const blocks = attachedContext.map((ctx) => {
    if (ctx.kind === "upload") {
      const displayName = ctx.name || path.basename(ctx.path);
      const isImage = ctx.mimeType?.startsWith("image/");
      if (options?.remoteNode) {
        const storedName = path.basename(ctx.path);
        if (ctx.selection) {
          return `[Uploaded file: ${displayName} (attachment: ${storedName})]\n\`\`\`\n${ctx.selection}\n\`\`\``;
        }
        if (isImage && options?.nativeImages) {
          return `[Uploaded image: ${displayName} (${ctx.mimeType}, attachment: ${storedName}) — attached natively to this message; use node_push_attachment if you need to transfer this file to the remote node.]`;
        }
        return `[Uploaded ${isImage ? "image" : "file"}: ${displayName} (${ctx.mimeType ?? "application/octet-stream"}, attachment: ${storedName}) — stored on hub; use node_push_attachment to transfer it to the remote node.]`;
      }
      if (ctx.selection) {
        return `[Uploaded file: ${displayName}]\n\`\`\`\n${ctx.selection}\n\`\`\``;
      }
      if (isImage && options?.nativeImages) {
        return `[Uploaded image: ${displayName} (${ctx.mimeType}) — attached natively to this message; it is already visible to you.]`;
      }
      return `[Uploaded ${isImage ? "image" : "file"}: ${displayName} (${ctx.mimeType ?? "application/octet-stream"}) — absolute path on disk: ${ctx.path}. Inspect this file directly using your Read/file tool.]`;
    }

    const range =
      ctx.startLine && ctx.endLine ? ` (lines ${ctx.startLine}-${ctx.endLine})` : "";
    if (ctx.selection) {
      return `[Attached file: ${ctx.path}${range}]\n\`\`\`\n${ctx.selection}\n\`\`\``;
    }
    return `[Active file in editor: ${ctx.path}]`;
  });

  return `${blocks.join("\n\n")}\n\n${prompt}`;
}

export class LineBuffer {
  private buffer = "";
  private readonly maxLineBytes: number;

  constructor(maxLineBytes = 4 * 1024 * 1024) {
    this.maxLineBytes = maxLineBytes;
  }

  push(chunk: string, onLine: (line: string) => void): void {
    this.buffer += chunk;
    if (this.buffer.length > this.maxLineBytes) {
      const truncated = this.buffer.slice(0, this.maxLineBytes);
      this.buffer = "";
      onLine(truncated);
      return;
    }

    let idx = this.buffer.indexOf("\n");
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, "");
      this.buffer = this.buffer.slice(idx + 1);
      if (line.length > 0) onLine(line);
      idx = this.buffer.indexOf("\n");
    }
  }

  flush(onLine: (line: string) => void): void {
    const trimmed = this.buffer.trim();
    this.buffer = "";
    if (trimmed.length > 0) onLine(trimmed);
  }
}

export class RingBuffer {
  private buf = "";
  private readonly maxChars: number;

  constructor(maxChars = 8192) {
    this.maxChars = maxChars;
  }

  push(chunk: string): void {
    this.buf += chunk;
    if (this.buf.length > this.maxChars) {
      this.buf = this.buf.slice(-this.maxChars);
    }
  }

  toString(): string {
    return this.buf.trim();
  }
}
