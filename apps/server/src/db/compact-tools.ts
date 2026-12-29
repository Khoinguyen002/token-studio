import type { StoredToolTrace, StoredTurn } from "@studio/protocol";

const COMPACT_THRESHOLD_CHARS = 1_200;
const MAX_COMPACT_OUTPUT_CHARS = 500;
const MAX_COMPACT_FIELD_CHARS = 300;

const PRESERVED_SHORT_INPUT_KEYS = new Set([
  "path",
  "Path",
  "file_path",
  "command",
  "CommandLine",
  "pattern",
  "query",
  "glob",
  "cwd",
  "role",
  "title",
  "action",
  "mode",
  "startLine",
  "endLine",
  "StartLine",
  "EndLine",
  "subagentId",
  "taskId",
  "toolSummary",
  "summary",
  "files",
  "commitMessage",
  "server",
  "tool",
  "name",
  "overwrite",
  "append",
  "ref",
  "staged",
  "statOnly",
]);

function countLines(text: string): number {
  if (!text) return 0;
  return text.replace(/\r\n/g, "\n").split("\n").length;
}

function computeLineDiffStats(
  oldText: string,
  newText: string,
): { added: number; removed: number } {
  const oldLines = oldText ? oldText.replace(/\r\n/g, "\n").split("\n") : [];
  const newLines = newText ? newText.replace(/\r\n/g, "\n").split("\n") : [];
  let start = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (start < minLen && oldLines[start] === newLines[start]) start += 1;
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > start && newEnd > start && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  return {
    added: Math.max(0, newEnd - start),
    removed: Math.max(0, oldEnd - start),
  };
}

function extractEditStatsFromInput(
  input: unknown,
): { added: number; removed: number } | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const rec = input as Record<string, unknown>;
  if (Array.isArray(rec.edits)) {
    let added = 0;
    let removed = 0;
    let matched = false;
    for (const item of rec.edits) {
      if (!item || typeof item !== "object") continue;
      const e = item as Record<string, unknown>;
      const oldText =
        typeof e.oldString === "string"
          ? e.oldString
          : typeof e.Target === "string"
            ? e.Target
            : typeof e.old_string === "string"
              ? e.old_string
              : null;
      const newText =
        typeof e.newString === "string"
          ? e.newString
          : typeof e.Replacement === "string"
            ? e.Replacement
            : typeof e.new_string === "string"
              ? e.new_string
              : null;
      if (oldText !== null && newText !== null) {
        const s = computeLineDiffStats(oldText, newText);
        added += s.added;
        removed += s.removed;
        matched = true;
      }
    }
    return matched ? { added, removed } : undefined;
  }

  const oldText =
    typeof rec.oldString === "string"
      ? rec.oldString
      : typeof rec.Target === "string"
        ? rec.Target
        : typeof rec.old_string === "string"
          ? rec.old_string
          : null;
  const newText =
    typeof rec.newString === "string"
      ? rec.newString
      : typeof rec.Replacement === "string"
        ? rec.Replacement
        : typeof rec.new_string === "string"
          ? rec.new_string
          : null;
  if (oldText !== null && newText !== null) {
    return computeLineDiffStats(oldText, newText);
  }

  const content =
    typeof rec.content === "string"
      ? rec.content
      : typeof rec.Content === "string"
        ? rec.Content
        : typeof rec.CodeContent === "string"
          ? rec.CodeContent
          : null;
  if (content !== null) {
    return { added: countLines(content), removed: 0 };
  }
  return undefined;
}

function extractDiffStatsFromOutput(
  output?: string,
): { added: number; removed: number } | undefined {
  if (!output) return undefined;
  const objMatch = /"diff"\s*:\s*(\{[^{}]*\})/.exec(output);
  if (!objMatch) return undefined;
  try {
    const parsed = JSON.parse(objMatch[1]!) as Record<string, unknown>;
    const added =
      typeof parsed.added === "number" && Number.isFinite(parsed.added) ? parsed.added : null;
    const removed =
      typeof parsed.removed === "number" && Number.isFinite(parsed.removed) ? parsed.removed : null;
    if (added !== null || removed !== null) {
      return { added: added ?? 0, removed: removed ?? 0 };
    }
  } catch {
    const addedMatch = /"added"\s*:\s*(\d+)/.exec(objMatch[1]!);
    const removedMatch = /"removed"\s*:\s*(\d+)/.exec(objMatch[1]!);
    if (addedMatch || removedMatch) {
      return {
        added: addedMatch ? Number(addedMatch[1]) : 0,
        removed: removedMatch ? Number(removedMatch[1]) : 0,
      };
    }
  }
  return undefined;
}

function compactInputValue(input: unknown): unknown {
  if (typeof input === "string") {
    return input.length > MAX_COMPACT_FIELD_CHARS
      ? `${input.slice(0, MAX_COMPACT_FIELD_CHARS)}…`
      : input;
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }
  const src = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === "edits" && Array.isArray(v) && v.length > 0) {
      out[k] = `[${v.length} edits — expand to load]`;
      continue;
    }
    if (PRESERVED_SHORT_INPUT_KEYS.has(k)) {
      if (typeof v === "string" && v.length > 1_000) {
        out[k] = `${v.slice(0, 1_000)}…`;
      } else {
        out[k] = v;
      }
      continue;
    }
    if (typeof v === "string") {
      out[k] = v.length > MAX_COMPACT_FIELD_CHARS ? `${v.slice(0, MAX_COMPACT_FIELD_CHARS)}…` : v;
      continue;
    }
    if (Array.isArray(v)) {
      const s = JSON.stringify(v);
      out[k] = s.length > MAX_COMPACT_FIELD_CHARS ? `[${v.length} items — expand to load]` : v;
      continue;
    }
    if (v && typeof v === "object") {
      const s = JSON.stringify(v);
      out[k] = s.length > MAX_COMPACT_FIELD_CHARS ? `${s.slice(0, MAX_COMPACT_FIELD_CHARS)}…` : v;
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function compactToolTrace(tool: StoredToolTrace): StoredToolTrace {
  let rawInputLen = 0;
  try {
    rawInputLen =
      typeof tool.input === "string" ? tool.input.length : JSON.stringify(tool.input ?? null).length;
  } catch {
    rawInputLen = 0;
  }
  const rawOutputLen = typeof tool.output === "string" ? tool.output.length : 0;

  if (rawInputLen <= COMPACT_THRESHOLD_CHARS && rawOutputLen <= COMPACT_THRESHOLD_CHARS) {
    return tool;
  }

  const diffStats =
    extractDiffStatsFromOutput(tool.output) ?? extractEditStatsFromInput(tool.input);
  const nextInput = rawInputLen > COMPACT_THRESHOLD_CHARS ? compactInputValue(tool.input) : tool.input;
  const nextOutput =
    typeof tool.output === "string" && rawOutputLen > COMPACT_THRESHOLD_CHARS
      ? `${tool.output.slice(0, MAX_COMPACT_OUTPUT_CHARS)}\n… (truncated — expand to load full output)`
      : tool.output;

  return {
    ...tool,
    input: nextInput,
    ...(nextOutput !== undefined ? { output: nextOutput } : {}),
    detailsTruncated: true,
    ...(diffStats ? { diffStats } : {}),
  };
}

export function compactTurnToolsForList(turn: StoredTurn): StoredTurn {
  if (turn.status === "running" || turn.status === "queued") {
    return turn;
  }
  if (!turn.tools || turn.tools.length === 0) {
    return turn;
  }
  let changed = false;
  const nextTools = turn.tools.map((t) => {
    const compacted = compactToolTrace(t);
    if (compacted !== t) changed = true;
    return compacted;
  });
  return changed ? { ...turn, tools: nextTools } : turn;
}
