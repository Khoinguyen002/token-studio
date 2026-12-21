import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { killProcessTree } from "@studio/adapters";
import type { BackgroundTaskKind, BackgroundTaskSummary } from "@studio/protocol";
import { TASKS_ROOT } from "../config.js";
import {
  toBackgroundTaskSummary,
  type BackgroundTaskRecord,
  type StudioRepository,
} from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";
import { redactString, type RedactContext } from "../logging/redact.js";
import type { SfClient, SfExecStream } from "../nodes/sf-client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PTY_TASK_BRIDGE_PATH = path.resolve(__dirname, "../../scripts/pty_task_bridge.py");

export const MAX_TASKS_PER_SESSION = 5;
export const MAX_TASKS_GLOBAL = 20;
export const MAX_TASK_LOG_BYTES = 10 * 1024 * 1024;
export const RING_TAIL_BYTES = 32 * 1024;
export const MAX_WAKE_PATTERN_LEN = 256;
export const DEFAULT_READ_TAIL_BYTES = 8192;
export const MAX_READ_BYTES = 32 * 1024;

const STRIPPED_ENV_KEYS = [
  "STUDIO_TASK_MCP_TOKEN",
  "STUDIO_AUTH_TOKEN",
  "TOKEN_PLAN_API_KEY",
  "ALIBABA_TOKEN_PLAN_API_KEY",
  "TOKEN_STUDIO_CODEX_KEY",
];

export interface StartTaskParams {
  sessionId: string;
  originTurnId?: string;
  command: string;
  cwd: string;
  nodeId?: string;
  summary: string;
  tty?: boolean;
  isDaemon?: boolean;
  waitMsBeforeAsync?: number;
  wakeOnExit?: boolean;
  wakeOnPattern?: string;
}

export interface StartTaskResult {
  status: "completed" | "failed" | "running";
  backgrounded: boolean;
  task: BackgroundTaskSummary;
  output: string;
  logBytes: number;
}

export interface ReadTaskLogResult {
  task: BackgroundTaskSummary;
  output: string;
  nextOffset: number;
  logBytes: number;
}

interface PendingStart {
  sessionId: string;
  cancelled: boolean;
  cancel?: () => void;
}

interface RunningTaskHandle {
  record: BackgroundTaskRecord;
  child?: ChildProcess;
  remoteStream?: SfExecStream;
  logFd: number | null;
  logBytes: number;
  logTruncated: boolean;
  tailBuffer: Buffer;
  lineRemainder: string;
  backgrounded: boolean;
  killedIntentionally: boolean;
  patternRegex: RegExp | null;
  patternMatched: boolean;
  resolveExitPromise: () => void;
  exitPromise: Promise<void>;
  onPatternEarly?: () => void;
}

export interface TaskManagerCallbacks {
  onTaskUpdated?: (task: BackgroundTaskSummary) => void;
  onTaskFinished?: (task: BackgroundTaskSummary, redactedTail: string) => void;
  onTaskTerminal?: (task: BackgroundTaskSummary) => void;
  onPatternMatched?: (
    task: BackgroundTaskSummary,
    matchedSnippet: string,
    redactedTail: string,
  ) => void;
}

const MAX_WAKE_LINE_LEN = 2048;

/**
 * Validate a user/agent-supplied wakeOnPattern regex and reject patterns prone to
 * catastrophic backtracking (ReDoS), such as nested unbounded quantifiers `(a+)+`
 * or quantified backreferences.
 */
export function validateSafeWakePattern(raw: string): RegExp {
  if (raw.length > MAX_WAKE_PATTERN_LEN) {
    throw new BackgroundTaskError(
      "INVALID_PATTERN",
      `wakeOnPattern exceeds max length of ${MAX_WAKE_PATTERN_LEN} characters.`,
    );
  }

  // Scan regex tokens outside character classes to detect:
  // 1) backreferences (\1..\9)
  // 2) parenthesized groups containing an unbounded quantifier (+, *, {m,}) or alternation
  //    that are themselves quantified with an unbounded quantifier (+, *, {m,})
  const stack: Array<{ hasUnbounded: boolean; hasAlternation: boolean }> = [];
  let inCharClass = false;
  let lastWasGroupEnd = false;
  let lastGroupStats: { hasUnbounded: boolean; hasAlternation: boolean } | null = null;

  const isUnboundedQuantifierAt = (idx: number): { matched: boolean; nextIdx: number } => {
    const ch = raw[idx];
    if (ch === "+" || ch === "*") {
      return { matched: true, nextIdx: idx + (raw[idx + 1] === "?" ? 1 : 0) };
    }
    if (ch === "{") {
      const m = /^\{(\d+),(\d*)\}(\??)/.exec(raw.slice(idx));
      if (m) {
        const min = Number(m[1]);
        const maxStr = m[2] ?? "";
        const isUnbounded = maxStr === "" || Number(maxStr) - min >= 20;
        if (isUnbounded) {
          return { matched: true, nextIdx: idx + m[0].length - 1 };
        }
      }
    }
    return { matched: false, nextIdx: idx };
  };

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;

    if (ch === "\\") {
      const next = raw[i + 1];
      if (!inCharClass && next && /[1-9]/.test(next)) {
        throw new BackgroundTaskError(
          "INVALID_PATTERN",
          "wakeOnPattern cannot use numeric backreferences (potential ReDoS).",
        );
      }
      lastWasGroupEnd = false;
      lastGroupStats = null;
      i += 1;
      continue;
    }

    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      lastWasGroupEnd = false;
      lastGroupStats = null;
      continue;
    }

    if (ch === "(") {
      stack.push({ hasUnbounded: false, hasAlternation: false });
      lastWasGroupEnd = false;
      lastGroupStats = null;
      continue;
    }

    if (ch === ")") {
      const popped = stack.pop();
      if (popped) {
        const parent = stack[stack.length - 1];
        if (parent) {
          if (popped.hasUnbounded) parent.hasUnbounded = true;
          if (popped.hasAlternation) parent.hasAlternation = true;
        }
        lastWasGroupEnd = true;
        lastGroupStats = popped;
      } else {
        lastWasGroupEnd = false;
        lastGroupStats = null;
      }
      continue;
    }

    if (ch === "|") {
      const top = stack[stack.length - 1];
      if (top) top.hasAlternation = true;
      lastWasGroupEnd = false;
      lastGroupStats = null;
      continue;
    }

    const q = isUnboundedQuantifierAt(i);
    if (q.matched) {
      if (lastWasGroupEnd && lastGroupStats && (lastGroupStats.hasUnbounded || lastGroupStats.hasAlternation)) {
        throw new BackgroundTaskError(
          "INVALID_PATTERN",
          "wakeOnPattern contains nested quantifiers or repeated alternations (potential ReDoS). Simplify the regex.",
        );
      }
      const top = stack[stack.length - 1];
      if (top) top.hasUnbounded = true;
      i = q.nextIdx;
      lastWasGroupEnd = false;
      lastGroupStats = null;
      continue;
    }

    lastWasGroupEnd = false;
    lastGroupStats = null;
  }

  try {
    return new RegExp(raw, "m");
  } catch (err) {
    throw new BackgroundTaskError(
      "INVALID_PATTERN",
      `Invalid wakeOnPattern regex: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export class BackgroundTaskError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BackgroundTaskError";
    this.code = code;
  }
}

export class BackgroundTaskManager {
  private readonly repo: StudioRepository;
  private readonly tasksRoot: string;
  private readonly redactContext?: RedactContext;
  private readonly bus?: LoggerBus;
  private readonly sfClient?: SfClient;
  private readonly allowLocalExecution: boolean;
  private readonly callbacks: TaskManagerCallbacks;
  private readonly running = new Map<string, RunningTaskHandle>();
  private readonly pendingStarts = new Map<string, PendingStart>();
  private shuttingDown = false;

  constructor(opts: {
    repo: StudioRepository;
    tasksRoot?: string;
    redactContext?: RedactContext;
    bus?: LoggerBus;
    sfClient?: SfClient;
    allowLocalExecution?: boolean;
    callbacks?: TaskManagerCallbacks;
  }) {
    this.repo = opts.repo;
    this.tasksRoot = opts.tasksRoot ?? TASKS_ROOT;
    this.redactContext = opts.redactContext;
    this.bus = opts.bus;
    this.sfClient = opts.sfClient;
    this.allowLocalExecution = Boolean(opts.allowLocalExecution);
    this.callbacks = opts.callbacks ?? {};
    fs.mkdirSync(this.tasksRoot, { recursive: true, mode: 0o700 });
  }

  private redact(text: string): string {
    return redactString(text, this.redactContext);
  }

  private emitUpdated(record: BackgroundTaskRecord): void {
    this.callbacks.onTaskUpdated?.(toBackgroundTaskSummary(record));
  }

  private appendTail(handle: RunningTaskHandle, chunk: Buffer): void {
    const combined =
      handle.tailBuffer.length > 0 ? Buffer.concat([handle.tailBuffer, chunk]) : chunk;
    if (combined.length > RING_TAIL_BYTES) {
      handle.tailBuffer = combined.subarray(combined.length - RING_TAIL_BYTES);
    } else {
      handle.tailBuffer = Buffer.from(combined);
    }
  }

  private writeLogChunk(handle: RunningTaskHandle, chunk: Buffer): void {
    this.appendTail(handle, chunk);

    if (handle.logFd !== null && !handle.logTruncated) {
      const remaining = MAX_TASK_LOG_BYTES - handle.logBytes;
      if (remaining <= 0) {
        handle.logTruncated = true;
      } else if (chunk.length <= remaining) {
        fs.writeSync(handle.logFd, chunk);
        handle.logBytes += chunk.length;
      } else {
        fs.writeSync(handle.logFd, chunk.subarray(0, remaining));
        fs.writeSync(handle.logFd, Buffer.from("\n[...log truncated at 10MB...]\n", "utf8"));
        handle.logBytes = MAX_TASK_LOG_BYTES;
        handle.logTruncated = true;
      }
    }

    if (
      handle.patternRegex &&
      !handle.patternMatched &&
      !handle.killedIntentionally &&
      !this.shuttingDown
    ) {
      handle.lineRemainder += chunk.toString("utf8");
      // Split complete lines BEFORE capping the partial remainder, otherwise a
      // >16KB chunk containing a match line can be truncated away before matching.
      const lines = handle.lineRemainder.split(/\r?\n/);
      const remainder = lines.pop() ?? "";
      handle.lineRemainder = remainder.length > 16384 ? remainder.slice(-16384) : remainder;

      const candidates = handle.lineRemainder ? [...lines, handle.lineRemainder] : lines;
      for (const rawCandidate of candidates) {
        if (!rawCandidate) continue;
        const candidate =
          rawCandidate.length > MAX_WAKE_LINE_LEN
            ? rawCandidate.slice(0, MAX_WAKE_LINE_LEN)
            : rawCandidate;
        handle.patternRegex.lastIndex = 0;
        const m = handle.patternRegex.exec(candidate);
        if (m) {
          handle.patternMatched = true;
          const updated = this.repo.updateBackgroundTask(handle.record.id, {
            patternMatched: true,
            logBytes: handle.logBytes,
          });
          if (updated) {
            handle.record = updated;
            this.emitUpdated(updated);
          }
          if (handle.backgrounded) {
            const snippet = this.redact(candidate.slice(0, 400));
            const tail = this.redact(handle.tailBuffer.toString("utf8"));
            this.callbacks.onPatternMatched?.(toBackgroundTaskSummary(handle.record), snippet, tail);
          } else {
            handle.onPatternEarly?.();
          }
          break;
        }
      }
    }
  }

  async startCommand(params: StartTaskParams): Promise<StartTaskResult> {
    if (this.shuttingDown) {
      throw new BackgroundTaskError("SERVER_SHUTTING_DOWN", "Server is shutting down.");
    }

    const command = params.command.trim();
    if (!command) {
      throw new BackgroundTaskError("INVALID_COMMAND", "Command cannot be empty.");
    }

    const sessionRunning =
      [...this.running.values()].filter((h) => h.record.sessionId === params.sessionId).length +
      [...this.pendingStarts.values()].filter((p) => p.sessionId === params.sessionId).length;
    if (sessionRunning >= MAX_TASKS_PER_SESSION) {
      throw new BackgroundTaskError(
        "TASK_QUOTA_EXCEEDED",
        `Session already has ${sessionRunning} running background tasks (max ${MAX_TASKS_PER_SESSION}). Kill or wait for one first.`,
      );
    }
    if (this.running.size + this.pendingStarts.size >= MAX_TASKS_GLOBAL) {
      throw new BackgroundTaskError(
        "GLOBAL_TASK_QUOTA_EXCEEDED",
        `Global background task limit reached (${MAX_TASKS_GLOBAL}).`,
      );
    }

    let patternRegex: RegExp | null = null;
    const rawPattern = params.wakeOnPattern?.trim();
    if (rawPattern) {
      patternRegex = validateSafeWakePattern(rawPattern);
    }

    const nodeId = params.nodeId?.trim() || undefined;
    if (!nodeId && !this.allowLocalExecution) {
      throw new BackgroundTaskError(
        "LOCAL_EXECUTION_DISABLED",
        "Local host background commands are disabled in Pure Hub mode. Bind the session to a remote node.",
      );
    }
    if (nodeId && !this.sfClient) {
      throw new BackgroundTaskError(
        "SF_NOT_CONFIGURED",
        "sf hub client is not configured for remote background tasks.",
      );
    }

    const tty = nodeId ? false : Boolean(params.tty);
    const isDaemon = Boolean(params.isDaemon);
    const kind: BackgroundTaskKind = isDaemon ? "daemon" : "command";
    const wakeOnExit = params.wakeOnExit ?? !isDaemon;
    const defaultWait = isDaemon ? 1000 : 5000;
    const waitMs = Math.min(Math.max(Math.round(params.waitMsBeforeAsync ?? defaultWait), 500), 15000);

    const id = `task_${crypto.randomBytes(4).toString("hex")}`;
    const safeSessionDir = params.sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
    const sessionLogDir = path.join(this.tasksRoot, safeSessionDir || "default");
    fs.mkdirSync(sessionLogDir, { recursive: true, mode: 0o700 });
    const logPath = path.join(sessionLogDir, `${id}.log`);
    fs.writeFileSync(logPath, "", { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(logPath, 0o600);
    } catch {
      // ignore
    }

    const logFd = fs.openSync(logPath, "a", 0o600);
    const reservation: PendingStart = { sessionId: params.sessionId, cancelled: false };
    this.pendingStarts.set(id, reservation);

    let child: ChildProcess | undefined;
    let remoteStream: SfExecStream | undefined;
    let pid: number | null = null;
    const displayCwd = nodeId
      ? params.cwd
        ? `node:${nodeId}/${params.cwd}`
        : `node:${nodeId}`
      : params.cwd;

    let handleRef: RunningTaskHandle | null = null;
    let earlyChunks: Buffer[] = [];
    const earlyState: {
      exit: { code: number | null; sig: string | null; err?: Error } | null;
      finalized: boolean;
    } = { exit: null, finalized: false };
    let finalizeExitFn: ((exitCode: number | null, signal: string | null, spawnErr?: Error) => void) | null = null;

    const triggerFinalize = (exitCode: number | null, signal: string | null, spawnErr?: Error) => {
      if (earlyState.finalized) return;
      earlyState.finalized = true;
      if (finalizeExitFn) {
        finalizeExitFn(exitCode, signal, spawnErr);
      } else {
        earlyState.exit = { code: exitCode, sig: signal, err: spawnErr };
      }
    };

    let record!: BackgroundTaskRecord;
    let handle!: RunningTaskHandle;
    let startedAt = 0;
    let inserted = false;
    let remoteCancelled = false;
    const cancelRemote = () => {
      if (remoteStream && !remoteCancelled) {
        remoteCancelled = true;
        try {
          remoteStream.cancel();
        } catch {
          // ignore
        }
      }
    };

    try {
    if (nodeId) {
      const pushRemoteChunk = (chunk: Buffer) => {
        if (handleRef) {
          this.writeLogChunk(handleRef, chunk);
        } else {
          earlyChunks.push(Buffer.from(chunk));
        }
      };

      remoteStream = await this.sfClient!.openExecStream(nodeId, {
        command,
        dir: params.cwd,
        onStdout: pushRemoteChunk,
        onStderr: pushRemoteChunk,
        onExit: (code, error) => {
          triggerFinalize(code, null, error ? new Error(error) : undefined);
        },
        onError: (err) => {
          triggerFinalize(1, null, err);
        },
      });
      reservation.cancel = cancelRemote;

      if (this.shuttingDown || reservation.cancelled) {
        cancelRemote();
        throw new BackgroundTaskError(
          this.shuttingDown ? "SERVER_SHUTTING_DOWN" : "START_CANCELLED",
          this.shuttingDown
            ? "Server is shutting down."
            : "Task start was cancelled before it began.",
        );
      }
    } else {
      const childEnv: NodeJS.ProcessEnv = { ...process.env };
      for (const key of STRIPPED_ENV_KEYS) {
        delete childEnv[key];
      }

      const spawnCmd = tty ? "python3" : "/bin/bash";
      const spawnArgs = tty
        ? [PTY_TASK_BRIDGE_PATH, params.cwd, "120", "32", "--", "/bin/bash", "-lc", command]
        : ["-lc", command];

      child = spawn(spawnCmd, spawnArgs, {
        cwd: params.cwd,
        env: childEnv,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      pid = child.pid ?? null;
    }

    startedAt = Date.now();
    record = this.repo.insertBackgroundTask({
      id,
      sessionId: params.sessionId,
      originTurnId: params.originTurnId,
      kind,
      summary: params.summary.trim() || command.slice(0, 120),
      command,
      cwd: displayCwd,
      tty,
      pid,
      status: "running",
      wakeOnExit,
      wakeOnPattern: rawPattern ?? null,
      logPath,
      startedAt,
    });
    inserted = true;

    let resolveExitPromise!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExitPromise = resolve;
    });

    handle = {
      record,
      child,
      remoteStream,
      logFd,
      logBytes: 0,
      logTruncated: false,
      tailBuffer: Buffer.alloc(0),
      lineRemainder: "",
      backgrounded: false,
      killedIntentionally: false,
      patternRegex,
      patternMatched: false,
      resolveExitPromise,
      exitPromise,
    };

    this.running.set(id, handle);
    } catch (err) {
      cancelRemote();
      if (child) {
        try {
          killProcessTree(child, 1000);
        } catch {
          // ignore
        }
      }
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore
      }
      if (inserted) {
        try {
          this.repo.updateBackgroundTask(id, { status: "failed", exitCode: null, finishedAt: Date.now() });
        } catch {
          // ignore
        }
      } else {
        try {
          fs.rmSync(logPath, { force: true });
        } catch {
          // ignore
        }
      }
      throw err;
    } finally {
      if (this.pendingStarts.get(id) === reservation) {
        this.pendingStarts.delete(id);
      }
    }

    this.emitUpdated(record);

    this.bus?.info("agent", "task.start", `Started ${kind} task ${id}: ${record.summary}`, {
      sessionId: params.sessionId,
      turnId: params.originTurnId,
      data: {
        taskId: id,
        pid,
        nodeId,
        tty,
        isDaemon,
        wakeOnExit,
        wakeOnPattern: rawPattern,
      },
    });

    let settledInitial = false;
    let resolveInitial!: (res: StartTaskResult) => void;
    const initialPromise = new Promise<StartTaskResult>((resolve) => {
      resolveInitial = resolve;
    });

    const finishInitialAsBackground = () => {
      if (settledInitial) return;
      settledInitial = true;
      handle.backgrounded = true;
      const tail = this.redact(handle.tailBuffer.toString("utf8"));
      resolveInitial({
        status: "running",
        backgrounded: true,
        task: toBackgroundTaskSummary(handle.record),
        output: tail,
        logBytes: handle.logBytes,
      });
    };

    handle.onPatternEarly = () => {
      finishInitialAsBackground();
    };

    const waitTimer = setTimeout(() => {
      finishInitialAsBackground();
    }, waitMs);
    waitTimer.unref?.();

    let didFinalize = false;
    const finalizeExit = (exitCode: number | null, signal: string | null, spawnErr?: Error) => {
      if (didFinalize) return;
      didFinalize = true;
      clearTimeout(waitTimer);
      if (spawnErr) {
        this.writeLogChunk(handle, Buffer.from(`\n[exec error: ${spawnErr.message}]\n`, "utf8"));
      }
      if (handle.logFd !== null) {
        const fd = handle.logFd;
        handle.logFd = null;
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      this.running.delete(id);

      const finishedAt = Date.now();
      const status = handle.killedIntentionally
        ? "killed"
        : exitCode === 0
          ? "completed"
          : "failed";
      const updated =
        this.repo.updateBackgroundTask(id, {
          status,
          exitCode,
          signal,
          logBytes: handle.logBytes,
          finishedAt,
        }) ?? handle.record;
      handle.record = updated;
      this.emitUpdated(updated);
      handle.resolveExitPromise();

      const summary = toBackgroundTaskSummary(updated);
      this.callbacks.onTaskTerminal?.(summary);
      const redactedTail = this.redact(handle.tailBuffer.toString("utf8"));

      this.bus?.info(
        "agent",
        "task.exit",
        `Task ${id} finished (${status}, exit=${exitCode ?? "null"}, sig=${signal ?? "none"})`,
        {
          sessionId: params.sessionId,
          durationMs: finishedAt - startedAt,
          data: { taskId: id, status, exitCode, signal, backgrounded: handle.backgrounded },
        },
      );

      if (!settledInitial) {
        settledInitial = true;
        resolveInitial({
          status: status === "completed" ? "completed" : "failed",
          backgrounded: false,
          task: summary,
          output: redactedTail,
          logBytes: handle.logBytes,
        });
        return;
      }

      const shouldWake =
        !handle.killedIntentionally &&
        !this.shuttingDown &&
        (updated.wakeOnExit || (updated.kind === "daemon" && exitCode !== 0));
      if (shouldWake) {
        this.callbacks.onTaskFinished?.(summary, redactedTail);
      }
    };

    finalizeExitFn = finalizeExit;
    handleRef = handle;

    if (earlyChunks.length > 0) {
      const pending = earlyChunks;
      earlyChunks = [];
      for (const chunk of pending) {
        this.writeLogChunk(handle, chunk);
      }
    }

    if (child) {
      child.stdout?.on("data", (chunk: Buffer) => {
        this.writeLogChunk(handle, chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        this.writeLogChunk(handle, chunk);
      });
      child.on("error", (err) => {
        triggerFinalize(1, null, err);
      });
      child.on("close", (code, sig) => {
        triggerFinalize(code, sig);
      });
    } else if (earlyState.exit) {
      finalizeExit(earlyState.exit.code, earlyState.exit.sig, earlyState.exit.err);
    }

    return initialPromise;
  }

  listTasks(sessionId: string): BackgroundTaskSummary[] {
    return this.repo.listBackgroundTasks(sessionId, 50).map((rec) => {
      const live = this.running.get(rec.id);
      const merged = live ? { ...rec, logBytes: live.logBytes } : rec;
      return toBackgroundTaskSummary(merged);
    });
  }

  getTask(taskId: string): BackgroundTaskSummary | null {
    const rec = this.repo.getBackgroundTask(taskId);
    if (!rec) return null;
    const live = this.running.get(taskId);
    return toBackgroundTaskSummary(live ? { ...rec, logBytes: live.logBytes } : rec);
  }

  readTaskLog(
    taskId: string,
    opts?: { sessionId?: string; fromOffset?: number; tailBytes?: number },
  ): ReadTaskLogResult {
    const rec = this.repo.getBackgroundTask(taskId);
    if (!rec || (opts?.sessionId && rec.sessionId !== opts.sessionId)) {
      throw new BackgroundTaskError("TASK_NOT_FOUND", `Task not found: ${taskId}`);
    }

    const live = this.running.get(taskId);
    const tailCap = Math.min(Math.max(opts?.tailBytes ?? DEFAULT_READ_TAIL_BYTES, 256), MAX_READ_BYTES);
    let output = "";
    let size = rec.logBytes;
    let nextOffset = size;

    if (fs.existsSync(rec.logPath)) {
      const fd = fs.openSync(rec.logPath, "r");
      try {
        const stat = fs.fstatSync(fd);
        size = stat.size;
        if (opts?.fromOffset !== undefined) {
          const start = Math.min(Math.max(0, Math.floor(opts.fromOffset)), size);
          const toRead = Math.min(tailCap, size - start);
          if (toRead > 0) {
            const buf = Buffer.allocUnsafe(toRead);
            const readLen = fs.readSync(fd, buf, 0, toRead, start);
            output = buf.subarray(0, readLen).toString("utf8");
            nextOffset = start + readLen;
          } else {
            nextOffset = start;
          }
        } else {
          const start = Math.max(0, size - tailCap);
          const toRead = size - start;
          if (toRead > 0) {
            const buf = Buffer.allocUnsafe(toRead);
            const readLen = fs.readSync(fd, buf, 0, toRead, start);
            output = buf.subarray(0, readLen).toString("utf8");
          }
          nextOffset = size;
        }
      } finally {
        fs.closeSync(fd);
      }
    } else if (live) {
      output = live.tailBuffer.toString("utf8");
      size = live.logBytes;
      nextOffset = size;
    }

    const summary = toBackgroundTaskSummary(live ? { ...rec, logBytes: size } : { ...rec, logBytes: size });
    return {
      task: summary,
      output: this.redact(output),
      nextOffset,
      logBytes: size,
    };
  }

  sendInput(taskId: string, input: string, sessionId?: string): { ok: true } {
    const handle = this.running.get(taskId);
    const rec = handle?.record ?? this.repo.getBackgroundTask(taskId);
    if (!rec || (sessionId && rec.sessionId !== sessionId)) {
      throw new BackgroundTaskError("TASK_NOT_FOUND", `Task not found: ${taskId}`);
    }
    if (!handle || handle.record.status !== "running") {
      throw new BackgroundTaskError("TASK_NOT_RUNNING", `Task ${taskId} is not running.`);
    }
    if (handle.remoteStream) {
      if (handle.remoteStream.closed) {
        throw new BackgroundTaskError("STDIN_CLOSED", `Task ${taskId} stdin is closed.`);
      }
      handle.remoteStream.writeStdin(input);
      return { ok: true };
    }
    if (!handle.child || handle.child.exitCode !== null) {
      throw new BackgroundTaskError("TASK_NOT_RUNNING", `Task ${taskId} is not running.`);
    }
    if (!handle.child.stdin || handle.child.stdin.destroyed) {
      throw new BackgroundTaskError("STDIN_CLOSED", `Task ${taskId} stdin is closed.`);
    }
    handle.child.stdin.write(input);
    return { ok: true };
  }

  async killTask(taskId: string, sessionId?: string): Promise<BackgroundTaskSummary> {
    const handle = this.running.get(taskId);
    const rec = handle?.record ?? this.repo.getBackgroundTask(taskId);
    if (!rec || (sessionId && rec.sessionId !== sessionId)) {
      throw new BackgroundTaskError("TASK_NOT_FOUND", `Task not found: ${taskId}`);
    }
    if (!handle || handle.record.status !== "running") {
      return toBackgroundTaskSummary(rec);
    }

    handle.killedIntentionally = true;
    if (handle.remoteStream) {
      handle.remoteStream.cancel();
    } else if (handle.child) {
      killProcessTree(handle.child, 1500);
    }
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        handle.exitPromise,
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, 2000);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }

    const latest = this.repo.getBackgroundTask(taskId) ?? handle.record;
    return toBackgroundTaskSummary(latest);
  }

  removeSessionLogs(sessionId: string): void {
    try {
      const safeSessionDir = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
      if (!safeSessionDir) return;
      const target = path.join(this.tasksRoot, safeSessionDir);
      if (!fs.existsSync(target)) return;
      const realRoot = fs.realpathSync(this.tasksRoot);
      const realTarget = fs.realpathSync(target);
      if (path.dirname(realTarget) !== realRoot) return;
      fs.rmSync(realTarget, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }

  async killSessionTasks(sessionId: string): Promise<void> {
    for (const reservation of this.pendingStarts.values()) {
      if (reservation.sessionId === sessionId) {
        reservation.cancelled = true;
        reservation.cancel?.();
      }
    }
    const handles = [...this.running.values()].filter((h) => h.record.sessionId === sessionId);
    if (handles.length === 0) return;
    await Promise.all(handles.map((h) => this.killTask(h.record.id, sessionId)));
  }

  async shutdownAll(graceMs = 1500): Promise<void> {
    this.shuttingDown = true;
    for (const reservation of this.pendingStarts.values()) {
      reservation.cancelled = true;
      reservation.cancel?.();
    }
    const handles = [...this.running.values()];
    if (handles.length === 0) return;

    for (const handle of handles) {
      handle.killedIntentionally = true;
      if (handle.remoteStream) {
        handle.remoteStream.cancel();
      } else if (handle.child) {
        killProcessTree(handle.child, Math.max(500, graceMs - 300));
      }
    }

    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(handles.map((h) => h.exitPromise)),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, graceMs);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
}
