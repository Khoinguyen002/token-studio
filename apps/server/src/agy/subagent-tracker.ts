import fs from "node:fs";
import path from "node:path";
import type { AgyNativeSubagent } from "@studio/protocol";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SUBAGENT_LAUNCH_TOOL_RE = /(?:^|[:/._\s])(?:invoke_subagent|start_subagent)$/i;

const SUBAGENT_MESSAGE_RE =
  /\[Message\][^\n]*\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=\s)[^\n]*?\bcontent=([\s\S]*?)(?=\n\[Message\]\s+timestamp=|\n<\/SYSTEM_MESSAGE>|$)/gi;

const MAX_READ_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_PENDING_HINTS = 50;
const MAX_BUFFERED_MESSAGES = 50;

export interface PendingSubagentLaunchHint {
  role?: string;
  typeName?: string;
  promptPrefix?: string;
}

export interface BufferedSubagentMessage {
  conversationId: string;
  finishedAt: number;
  summary: string;
}

export interface SubagentTranscriptState {
  brainRoot: string;
  externalSessionId: string;
  filePath: string;
  offset: number;
  lineRemainder: string;
  pendingLaunches: PendingSubagentLaunchHint[];
  bufferedMessages: Map<string, BufferedSubagentMessage>;
}

/** Extracts a lowercased subagent conversation UUID from tool output or transcript text. */
export function extractSubagentConversationId(text: string): string | undefined {
  if (!text) return undefined;
  const match =
    /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i.exec(
      text,
    ) ??
    /\bconversation_?id\b\s*[:=]\s*"?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"?/i.exec(
      text,
    );
  return match?.[1] ? match[1].toLowerCase() : undefined;
}

/**
 * Determines whether a completed `invoke_subagent` / `start_subagent` tool call merely
 * launched an async background subagent (rather than finishing synchronously or erroring).
 */
export function isBackgroundSubagentLaunch(
  toolName: string,
  output: string,
  isError: boolean,
  isCancelled: boolean,
): boolean {
  if (isError || isCancelled) return false;
  const trimmed = output.trim();
  if (trimmed === "") {
    return SUBAGENT_LAUNCH_TOOL_RE.test(toolName.trim());
  }
  if (/created the following subagent|will send you a message when|running in the background/i.test(trimmed)) {
    return true;
  }
  if (/\bconversation.?id\b/i.test(trimmed) && !/\b(completed|finished)\b/i.test(trimmed)) {
    return true;
  }
  return false;
}

export function createSubagentTranscriptState(
  brainRoot: string,
  externalSessionId: string,
  startFromEnd = true,
): SubagentTranscriptState | null {
  const trimmedId = externalSessionId.trim();
  if (!trimmedId || /[/\\]|\.\./.test(trimmedId)) {
    return null;
  }
  const filePath = path.join(brainRoot, trimmedId, ".system_generated", "logs", "transcript.jsonl");
  let offset = 0;
  if (startFromEnd) {
    try {
      if (fs.existsSync(filePath)) {
        offset = fs.statSync(filePath).size;
      }
    } catch {
      offset = 0;
    }
  }
  return {
    brainRoot,
    externalSessionId: trimmedId,
    filePath,
    offset,
    lineRemainder: "",
    pendingLaunches: [],
    bufferedMessages: new Map(),
  };
}

export function unquoteTranscriptArg(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "string") return parsed;
    } catch {
      // fall through to raw string
    }
  }
  return raw;
}

export function summarizeSubagentMessage(content: string): string {
  for (const rawLine of content.split(/\r?\n/)) {
    const cleaned = rawLine.replace(/^[#>*\-\s]+/, "").trim();
    if (cleaned) return cleaned.slice(0, 240);
  }
  return "";
}

export function readChildPromptSnippet(brainRoot: string, conversationId: string): string | null {
  if (!UUID_RE.test(conversationId)) return null;
  const childPath = path.join(
    brainRoot,
    conversationId.toLowerCase(),
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  let fd: number | undefined;
  try {
    fd = fs.openSync(childPath, "r");
    const buf = Buffer.allocUnsafe(4096);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead <= 0) return null;
    const rawChunk = buf.subarray(0, bytesRead).toString("utf8");
    const nlIdx = rawChunk.indexOf("\n");
    const firstLine = nlIdx >= 0 ? rawChunk.slice(0, nlIdx) : rawChunk;
    try {
      const parsed = JSON.parse(firstLine) as { content?: unknown };
      if (typeof parsed.content === "string") return parsed.content;
    } catch {
      // Incomplete first JSON line (>4 KB); fall back to raw text slice
    }
    return firstLine;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close failure
      }
    }
  }
}

function pickBestSubagentMatch(
  state: SubagentTranscriptState,
  conversationId: string,
  hint: PendingSubagentLaunchHint | undefined,
  subagents: Map<string, AgyNativeSubagent>,
  convIdByKey: Map<string, string>,
): AgyNativeSubagent | undefined {
  const unmapped = [...subagents.values()]
    .filter((s) => !convIdByKey.has(s.id))
    .sort((a, b) => {
      if (a.status === "running" && b.status !== "running") return -1;
      if (a.status !== "running" && b.status === "running") return 1;
      return a.startedAt - b.startedAt;
    });

  if (unmapped.length === 0) return undefined;
  if (unmapped.length === 1) return unmapped[0];

  const childSnippet = readChildPromptSnippet(state.brainRoot, conversationId);
  if (childSnippet) {
    const promptMatch = unmapped.find((s) => {
      const needle = s.promptPreview?.slice(0, 60).trim();
      return needle ? childSnippet.includes(needle) : false;
    });
    if (promptMatch) return promptMatch;
  }

  if (hint?.role) {
    const roleMatches = unmapped.filter((s) => s.role === hint.role);
    if (roleMatches.length === 1) return roleMatches[0];
    if (roleMatches.length > 1 && hint.promptPrefix) {
      const prefixNeedle = hint.promptPrefix.slice(0, 60).trim();
      const refined = roleMatches.find(
        (s) => prefixNeedle && s.promptPreview?.startsWith(prefixNeedle),
      );
      if (refined) return refined;
    }
    if (roleMatches.length > 0) return roleMatches[0];
  }

  if (hint?.promptPrefix) {
    const prefixNeedle = hint.promptPrefix.slice(0, 60).trim();
    const promptHintMatch = unmapped.find(
      (s) => prefixNeedle && s.promptPreview?.startsWith(prefixNeedle),
    );
    if (promptHintMatch) return promptHintMatch;
  }

  return unmapped[0];
}

function applyBufferedMessage(
  sub: AgyNativeSubagent,
  msg: BufferedSubagentMessage,
): boolean {
  const nextSummary = msg.summary || sub.summary;
  if (
    sub.status === "completed" &&
    sub.finishedAt === msg.finishedAt &&
    sub.summary === nextSummary
  ) {
    return false;
  }
  sub.status = "completed";
  sub.finishedAt = msg.finishedAt;
  if (msg.summary) {
    sub.summary = msg.summary;
  }
  return true;
}

/**
 * Incrementally parses newly appended lines in an AGY parent conversation's `transcript.jsonl`
 * to map each launched subagent's `conversationId` and update individual subagent statuses.
 */
export function syncSubagentsFromTranscript(
  state: SubagentTranscriptState,
  subagents: Map<string, AgyNativeSubagent>,
  convIdByKey: Map<string, string>,
  keyByConvId: Map<string, string>,
): boolean {
  let changed = false;

  let size: number;
  try {
    size = fs.statSync(state.filePath).size;
  } catch {
    return false;
  }

  if (size < state.offset) {
    state.offset = 0;
    state.lineRemainder = "";
  }

  if (size > state.offset) {
    let fd: number | undefined;
    let appended = "";
    try {
      fd = fs.openSync(state.filePath, "r");
      while (state.offset < size) {
        const toRead = Math.min(MAX_READ_CHUNK_BYTES, size - state.offset);
        const buf = Buffer.allocUnsafe(toRead);
        const bytesRead = fs.readSync(fd, buf, 0, toRead, state.offset);
        if (bytesRead <= 0) break;
        state.offset += bytesRead;
        appended += buf.subarray(0, bytesRead).toString("utf8");
      }
    } catch {
      return false;
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close failure
        }
      }
    }

    if (appended) {
      const combined = state.lineRemainder + appended;
      const lines = combined.split("\n");
      state.lineRemainder = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let entry: Record<string, unknown>;
        try {
          entry = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }

        if (entry.type === "PLANNER_RESPONSE" && Array.isArray(entry.tool_calls)) {
          for (const rawTc of entry.tool_calls) {
            if (!rawTc || typeof rawTc !== "object") continue;
            const tc = rawTc as Record<string, unknown>;
            if (typeof tc.name !== "string" || !SUBAGENT_LAUNCH_TOOL_RE.test(tc.name.trim())) {
              continue;
            }
            const args =
              tc.args && typeof tc.args === "object" && !Array.isArray(tc.args)
                ? (tc.args as Record<string, unknown>)
                : {};
            const role = unquoteTranscriptArg(args.Role ?? args.role);
            const typeName = unquoteTranscriptArg(args.TypeName ?? args.typeName);
            const prompt = unquoteTranscriptArg(args.Prompt ?? args.prompt);
            state.pendingLaunches.push({
              role,
              typeName,
              promptPrefix: prompt?.slice(0, 160),
            });
            if (state.pendingLaunches.length > MAX_PENDING_HINTS) {
              state.pendingLaunches.shift();
            }
          }
          continue;
        }

        if (
          entry.type === "GENERIC" &&
          typeof entry.content === "string" &&
          /created the following subagent:/i.test(entry.content)
        ) {
          const conversationId = extractSubagentConversationId(entry.content);
          const hint = state.pendingLaunches.shift();
          if (conversationId && !keyByConvId.has(conversationId)) {
            const matched = pickBestSubagentMatch(
              state,
              conversationId,
              hint,
              subagents,
              convIdByKey,
            );
            if (matched) {
              convIdByKey.set(matched.id, conversationId);
              keyByConvId.set(conversationId, matched.id);
              const buffered = state.bufferedMessages.get(conversationId);
              if (buffered) {
                if (applyBufferedMessage(matched, buffered)) {
                  changed = true;
                }
                state.bufferedMessages.delete(conversationId);
              }
            }
          }
          continue;
        }

        if (entry.type === "SYSTEM_MESSAGE" && typeof entry.content === "string") {
          const parsedTs =
            typeof entry.created_at === "string" ? Date.parse(entry.created_at) : Number.NaN;
          const ts = Number.isFinite(parsedTs) ? parsedTs : Date.now();

          if (
            /\bsender=system\b/i.test(entry.content) &&
            /all your subagents.*stopped/i.test(entry.content)
          ) {
            for (const sub of subagents.values()) {
              if (sub.status === "running") {
                sub.status = "cancelled";
                sub.finishedAt = ts;
                changed = true;
              }
            }
          }

          SUBAGENT_MESSAGE_RE.lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = SUBAGENT_MESSAGE_RE.exec(entry.content)) !== null) {
            const convId = match[1]!.toLowerCase();
            const summary = summarizeSubagentMessage(match[2] ?? "");
            const msg: BufferedSubagentMessage = {
              conversationId: convId,
              finishedAt: ts,
              summary,
            };
            const subKey = keyByConvId.get(convId);
            const sub = subKey ? subagents.get(subKey) : undefined;
            if (sub) {
              if (applyBufferedMessage(sub, msg)) {
                changed = true;
              }
            } else {
              state.bufferedMessages.set(convId, msg);
              if (state.bufferedMessages.size > MAX_BUFFERED_MESSAGES) {
                const oldestKey = state.bufferedMessages.keys().next().value;
                if (oldestKey !== undefined) {
                  state.bufferedMessages.delete(oldestKey);
                }
              }
            }
          }
        }
      }
    }
  }

  for (const [convId, msg] of state.bufferedMessages) {
    const subKey = keyByConvId.get(convId);
    const sub = subKey ? subagents.get(subKey) : undefined;
    if (sub) {
      if (applyBufferedMessage(sub, msg)) {
        changed = true;
      }
      state.bufferedMessages.delete(convId);
    }
  }

  return changed;
}
