import fs from "node:fs";
import path from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import type { FsChangedMessage } from "@studio/protocol";
import type { WebSocket } from "ws";
import { STUDIO_LOGS_DIR } from "../config.js";
import { sha256, type WorkspaceFsService } from "./fs.js";
import { isInsideRoot } from "./security.js";

interface WatchedRootEntry {
  realRoot: string;
  watcher: FSWatcher;
  sockets: Set<WebSocket>;
  pendingEvents: Map<
    string,
    { kind: "add" | "change" | "unlink" | "addDir" | "unlinkDir"; path: string; hash?: string }
  >;
  flushTimer: NodeJS.Timeout | null;
  disposeTimer: NodeJS.Timeout | null;
}

const GRACE_CLOSE_MS = 2500;

export class WorkspaceWatcherManager {
  private readonly entries = new Map<string, WatchedRootEntry>();
  private readonly fsService: WorkspaceFsService;

  constructor(fsService: WorkspaceFsService) {
    this.fsService = fsService;
  }

  attach(workspaceRoot: string, ws: WebSocket): () => void {
    const realRoot = fs.realpathSync(workspaceRoot);
    let entry = this.entries.get(realRoot);

    if (entry) {
      if (entry.disposeTimer) {
        clearTimeout(entry.disposeTimer);
        entry.disposeTimer = null;
      }
      entry.sockets.add(ws);
    } else {
      const sockets = new Set<WebSocket>([ws]);
      const pendingEvents = new Map<
        string,
        { kind: "add" | "change" | "unlink" | "addDir" | "unlinkDir"; path: string; hash?: string }
      >();

      const watcher = chokidar.watch(realRoot, {
        ignored: /(^|[/\\])(\.git|node_modules|dist|\.pnpm-store|\.next|coverage)([/\\]|$)/,
        ignoreInitial: true,
        persistent: true,
        awaitWriteFinish: { stabilityThreshold: 80, pollInterval: 25 },
      });

      entry = {
        realRoot,
        watcher,
        sockets,
        pendingEvents,
        flushTimer: null,
        disposeTimer: null,
      };
      this.entries.set(realRoot, entry);

      const captured = entry;
      const resolvedLogsDir = path.resolve(STUDIO_LOGS_DIR);
      const queueEvent = (
        kind: "add" | "change" | "unlink" | "addDir" | "unlinkDir",
        fullPath: string,
      ) => {
        if (isInsideRoot(resolvedLogsDir, path.resolve(fullPath))) return;
        const relPath = path.relative(realRoot, fullPath).split(path.sep).join("/");
        if (!relPath || relPath.startsWith("..")) return;

        let hash: string | undefined;
        if (kind === "add" || kind === "change") {
          try {
            const stat = fs.statSync(fullPath);
            if (stat.isFile() && stat.size <= 2 * 1024 * 1024) {
              hash = sha256(fs.readFileSync(fullPath));
            }
          } catch {
            // ignore transient race
          }
          if (this.fsService.isSelfWrite(realRoot, relPath, hash)) {
            return;
          }
        }

        captured.pendingEvents.set(relPath, { kind, path: relPath, hash });
        if (!captured.flushTimer) {
          captured.flushTimer = setTimeout(() => {
            const events = [...captured.pendingEvents.values()];
            captured.pendingEvents.clear();
            captured.flushTimer = null;
            if (events.length === 0) return;
            const payload = JSON.stringify({ type: "fs_changed", events } satisfies FsChangedMessage);
            for (const sock of captured.sockets) {
              if (sock.readyState === sock.OPEN) {
                sock.send(payload);
              }
            }
          }, 120);
        }
      };

      watcher
        .on("add", (p) => queueEvent("add", p))
        .on("change", (p) => queueEvent("change", p))
        .on("unlink", (p) => queueEvent("unlink", p))
        .on("addDir", (p) => queueEvent("addDir", p))
        .on("unlinkDir", (p) => queueEvent("unlinkDir", p))
        .on("error", () => {
          // Never crash server if a watched directory is removed externally
        });
    }

    let detached = false;
    const detach = () => {
      if (detached) return;
      detached = true;
      const current = this.entries.get(realRoot);
      if (!current) return;
      current.sockets.delete(ws);
      if (current.sockets.size === 0 && !current.disposeTimer) {
        current.disposeTimer = setTimeout(() => {
          const latest = this.entries.get(realRoot);
          if (!latest || latest.sockets.size > 0) return;
          void this.closeEntry(realRoot, latest);
        }, GRACE_CLOSE_MS);
      }
    };

    ws.on("close", detach);
    ws.on("error", detach);
    return detach;
  }

  private async closeEntry(realRoot: string, entry: WatchedRootEntry): Promise<void> {
    if (entry.flushTimer) {
      clearTimeout(entry.flushTimer);
      entry.flushTimer = null;
    }
    if (entry.disposeTimer) {
      clearTimeout(entry.disposeTimer);
      entry.disposeTimer = null;
    }
    entry.pendingEvents.clear();
    if (this.entries.get(realRoot) === entry) {
      this.entries.delete(realRoot);
    }
    try {
      await entry.watcher.close();
    } catch {
      // ignore close errors
    }
  }

  async stopAll(): Promise<void> {
    const all = [...this.entries.entries()];
    this.entries.clear();
    await Promise.all(all.map(([root, entry]) => this.closeEntry(root, entry)));
  }
}
