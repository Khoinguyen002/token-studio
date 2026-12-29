import type { StoredToolTrace, StoredTurn } from "@studio/protocol";

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(tokens);
}

export function formatIdleDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} phút`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

export function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function cleanShellCommand(raw: string): string {
  const trimmed = raw.trim();
  const shellWrap = /^(?:\/bin\/(?:zsh|bash|sh)|zsh|bash|sh)\s+-[a-z]*c\s+(['"])([\s\S]*)\1$/.exec(
    trimmed,
  );
  if (shellWrap && shellWrap[2]) {
    return shellWrap[2].trim();
  }
  return trimmed;
}

export function extractRelativeToolFile(input: unknown, workDir: string): string | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  const raw =
    (typeof obj.file_path === "string" && obj.file_path) ||
    (typeof obj.path === "string" && obj.path) ||
    (typeof obj.Path === "string" && obj.Path) ||
    (typeof obj.target_file === "string" && obj.target_file) ||
    (typeof obj.TargetFile === "string" && obj.TargetFile) ||
    (typeof obj.AbsolutePath === "string" && obj.AbsolutePath) ||
    null;
  if (!raw) return null;
  if (workDir) {
    const normalizedRoot = workDir.endsWith("/") ? workDir : `${workDir}/`;
    if (raw.startsWith(normalizedRoot)) {
      return raw.slice(normalizedRoot.length);
    }
  }
  if (!raw.startsWith("/") && !raw.includes("..")) {
    return raw;
  }
  return null;
}

/** Extract the bare filename from a tool's path argument even when outside workDir (e.g. `/tmp/cdp.mjs`). */
export function extractToolRawFileName(
  input: unknown,
  outputObj?: Record<string, unknown> | null,
): string | null {
  const pick = (obj: unknown): string | null => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    const rec = obj as Record<string, unknown>;
    const raw =
      (typeof rec.file_path === "string" && rec.file_path) ||
      (typeof rec.path === "string" && rec.path) ||
      (typeof rec.Path === "string" && rec.Path) ||
      (typeof rec.target_file === "string" && rec.target_file) ||
      (typeof rec.TargetFile === "string" && rec.TargetFile) ||
      (typeof rec.AbsolutePath === "string" && rec.AbsolutePath) ||
      (typeof rec.destPath === "string" && rec.destPath) ||
      (typeof rec.attachment === "string" && rec.attachment) ||
      null;
    if (!raw) return null;
    const cleaned = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!cleaned) return null;
    return baseFileName(cleaned);
  };
  return pick(input) ?? pick(outputObj);
}

export function extractToolSummary(input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  for (const key of ["toolSummary", "summary", "Description", "description"] as const) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) {
      return compactText(v.trim(), 72);
    }
  }
  return null;
}

export function summarizeToolHint(toolName: string, input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  if (typeof obj.cmd === "string") return cleanShellCommand(obj.cmd);
  if (typeof obj.command === "string") return cleanShellCommand(obj.command);
  if (typeof obj.CommandLine === "string") return cleanShellCommand(obj.CommandLine);
  if (
    (obj.bin === "npm" || obj.bin === "pnpm") &&
    Array.isArray(obj.args) &&
    obj.args.every((a) => typeof a === "string")
  ) {
    return cleanShellCommand([obj.bin, ...obj.args].join(" "));
  }
  if (typeof obj.query === "string") return obj.query;
  if (typeof obj.Query === "string") return obj.Query;
  if (typeof obj.url === "string") return obj.url;
  if (typeof obj.Url === "string") return obj.Url;
  if (typeof obj.pattern === "string") return obj.pattern;
  if (typeof obj.Pattern === "string") return obj.Pattern;
  if (toolName === "Agent" && typeof obj.description === "string") return obj.description;
  return null;
}

export function formatElapsed(ms?: number): string | null {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 1) return "<1s";
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/** Short "time since" label for finished turns: `just now`, `5m ago`, `3h ago`, `2d ago`. */
export function formatRelativeAgo(ts?: number, now = Date.now()): string | null {
  if (ts === undefined || !Number.isFinite(ts) || ts <= 0) return null;
  const mins = Math.floor(Math.max(0, now - ts) / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

/** Strip MCP server prefixes (`studio_node:`, `mcp__studio_node__`) to the bare tool name. */
function toolBaseName(toolName: string): string {
  const lower = toolName.trim().toLowerCase();
  if (lower.startsWith("mcp__")) {
    const parts = lower.split("__");
    return parts[parts.length - 1] || lower;
  }
  const nsMatch = /^[a-z0-9_-]+:(.+)$/.exec(lower);
  if (nsMatch && nsMatch[1] && !nsMatch[1].startsWith("//")) {
    return nsMatch[1];
  }
  return lower;
}

export function isHiddenTurnTool(toolName: string, input?: unknown): boolean {
  const base = toolBaseName(toolName);
  if (base === "suggest_next_steps" || base === "mcp_studio_widgets_suggest_next_steps") {
    return true;
  }
  if (typeof input === "object" && input !== null) {
    const rec = input as Record<string, unknown>;
    if (base === "mcp_call_tool" && rec.server === "studio_widgets") return true;
    if (
      base === "call_mcp_tool" &&
      (rec.ServerName === "studio_widgets" || rec.serverName === "studio_widgets")
    ) {
      return true;
    }
  }
  return false;
}

/** Human-readable label for identifier-style tool names (`node_exec` -> `Node Exec`). */
export function friendlyToolName(toolName: string): string {
  const base = toolBaseName(toolName);
  if (!/^[a-z0-9_.-]+$/i.test(base) || toolName.includes("://") || toolName.includes("/")) {
    return compactText(toolName, 72);
  }
  const words = base.split(/[_\-.]+/).filter(Boolean);
  if (words.length === 0) return toolName;
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

export function getToolCategory(
  toolName: string,
  input?: unknown,
): "read" | "edit" | "command" | "search" | "other" {
  const lower = toolBaseName(toolName);
  if (
    lower === "read" ||
    lower === "read_file" ||
    lower === "view_file" ||
    lower === "node_read" ||
    lower === "node_read_image" ||
    lower === "node_pull_attachment" ||
    lower === "skill_read" ||
    lower === "skill_read_file"
  ) {
    return "read";
  }
  if (
    lower === "edit" ||
    lower === "multiedit" ||
    lower === "edit_file" ||
    lower === "write" ||
    lower === "write_file" ||
    lower === "write_to_file" ||
    lower === "replace_file_content" ||
    lower === "multi_replace_file_content" ||
    lower === "filechange" ||
    lower === "node_edit" ||
    lower === "node_edit_batch" ||
    lower === "node_write" ||
    lower === "node_push_attachment"
  ) {
    return "edit";
  }
  if (
    lower === "bash" ||
    lower === "exec_command" ||
    lower === "run_command" ||
    lower === "shell" ||
    lower === "node_exec" ||
    lower === "node_sandbox_exec" ||
    lower === "run_background_command"
  ) {
    return "command";
  }
  if (
    lower === "grep" ||
    lower === "grep_search" ||
    lower === "glob" ||
    lower === "find_by_name" ||
    lower === "search" ||
    lower === "websearch" ||
    lower === "web_search" ||
    lower === "google_search" ||
    lower === "webfetch" ||
    lower === "web_fetch" ||
    lower === "browse" ||
    lower === "node_grep" ||
    lower === "node_glob" ||
    lower === "skill_list"
  ) {
    return "search";
  }

  // Fallback for raw ACP tool titles (e.g. historical turns where toolName was command/file label)
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    if (
      typeof rec.CommandLine === "string" ||
      typeof rec.command === "string" ||
      typeof rec.cmd === "string"
    ) {
      return "command";
    }
    const hasPath =
      typeof rec.Path === "string" ||
      typeof rec.TargetFile === "string" ||
      typeof rec.file_path === "string" ||
      typeof rec.path === "string" ||
      typeof rec.AbsolutePath === "string";
    if (hasPath) {
      const hasEditPayload =
        typeof rec.Replacement === "string" ||
        typeof rec.Target === "string" ||
        typeof rec.ReplacementContent === "string" ||
        typeof rec.TargetContent === "string" ||
        typeof rec.old_string === "string" ||
        typeof rec.new_string === "string" ||
        typeof rec.oldString === "string" ||
        typeof rec.newString === "string" ||
        typeof rec.oldText === "string" ||
        typeof rec.newText === "string" ||
        typeof rec.target === "string" ||
        typeof rec.replacement === "string" ||
        typeof rec.Content === "string" ||
        typeof rec.content === "string" ||
        typeof rec.CodeContent === "string" ||
        Array.isArray(rec.edits);
      return hasEditPayload ? "edit" : "read";
    }
    if (
      typeof rec.Query === "string" ||
      typeof rec.query === "string" ||
      typeof rec.Pattern === "string" ||
      typeof rec.pattern === "string" ||
      typeof rec.Url === "string" ||
      typeof rec.url === "string"
    ) {
      return "search";
    }
  }
  if (toolName.trim().startsWith("File ")) {
    return "read";
  }
  return "other";
}

export function baseFileName(relPath: string): string {
  const parts = relPath.split("/");
  return parts[parts.length - 1] || relPath;
}

export function compactText(text: string, max = 56): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

export function formatFileList(files: string[], verb: string): string {
  const unique = Array.from(new Set(files));
  if (unique.length === 0) return verb;
  if (unique.length === 1) return `${verb} ${unique[0]}`;
  if (unique.length === 2) return `${verb} ${unique[0]} and ${unique[1]}`;
  return `${verb} ${unique[0]} and ${unique.length - 1} other files`;
}

export interface ActivityThinkingPart {
  id: string;
  text: string;
  startedAt?: number;
  finishedAt?: number;
}

export interface ActivityBatchSegment {
  kind: "activity";
  id: string;
  thinking?: ActivityThinkingPart;
  tools: StoredToolTrace[];
  startedAt?: number;
  finishedAt?: number;
}

export type TurnTimelineSegment =
  | ActivityBatchSegment
  | { kind: "text"; id: string; text: string };

export function mergeActivityTiming(
  seg: ActivityBatchSegment,
  startedAt?: number,
  finishedAt?: number,
): void {
  if (startedAt !== undefined) {
    seg.startedAt = seg.startedAt !== undefined ? Math.min(seg.startedAt, startedAt) : startedAt;
  }
  if (finishedAt !== undefined) {
    seg.finishedAt =
      seg.finishedAt !== undefined ? Math.max(seg.finishedAt, finishedAt) : finishedAt;
  }
}

/**
 * Batch boundaries must not depend on whether the provider exposes thinking:
 * agents like Muse hide it, so a whole turn would collapse into one endless
 * batch. Beyond thinking/text blocks, a new batch starts when the tool stream
 * itself shows a break — a long silent gap (the hidden thinking), a phase
 * change between inspecting and acting, or a hard size cap.
 */
const BATCH_MAX_TOOLS = 8;
const BATCH_GAP_MS = 10_000;
const BATCH_PHASE_MIN_TOOLS = 3;

type ToolPhase = "inspect" | "act" | "neutral";

function toolPhase(trace: StoredToolTrace): ToolPhase {
  const cat = getToolCategory(trace.name, trace.input);
  if (cat === "read" || cat === "search") return "inspect";
  if (cat === "edit" || cat === "command") return "act";
  const base = toolBaseName(trace.name);
  if (/spawn|subagent|deploy|ask_devops|send_to_subagent/.test(base)) return "act";
  if (/git_status|git_log|git_diff|list|tree|get_context|status|read|search|grep|glob/.test(base)) {
    return "inspect";
  }
  return "neutral";
}

function shouldStartNewBatch(
  last: ActivityBatchSegment,
  trace: StoredToolTrace,
  adapterId: string | undefined,
): boolean {
  // Codex reasoning stays its own segment; tools never merge into it.
  if (last.thinking && adapterId === "codex-openai") return true;
  if (last.tools.length === 0) return false;
  if (last.tools.length >= BATCH_MAX_TOOLS) return true;
  const prev = last.tools[last.tools.length - 1]!;
  if (
    last.tools.length >= 2 &&
    trace.startedAt !== undefined &&
    prev.finishedAt !== undefined &&
    trace.startedAt - prev.finishedAt > BATCH_GAP_MS
  ) {
    return true;
  }
  if (last.tools.length >= BATCH_PHASE_MIN_TOOLS) {
    const batchPhase = last.tools.map(toolPhase).find((p) => p !== "neutral");
    const nextPhase = toolPhase(trace);
    if (batchPhase && nextPhase !== "neutral" && nextPhase !== batchPhase) return true;
  }
  return false;
}

function appendToolToSegments(
  segments: TurnTimelineSegment[],
  trace: StoredToolTrace,
  adapterId: string | undefined,
  blockStartedAt?: number,
): void {
  const last = segments[segments.length - 1];
  if (last && last.kind === "activity" && !shouldStartNewBatch(last, trace, adapterId)) {
    last.tools.push(trace);
    mergeActivityTiming(last, trace.startedAt ?? blockStartedAt, trace.finishedAt);
    return;
  }
  segments.push({
    kind: "activity",
    id: `batch:${trace.id}`,
    tools: [trace],
    startedAt: trace.startedAt ?? blockStartedAt,
    finishedAt: trace.finishedAt,
  });
}

export function buildTurnTimelineSegments(turn: StoredTurn): TurnTimelineSegment[] {
  const blocks = turn.blocks;
  if (!blocks || blocks.length === 0) {
    const legacy: TurnTimelineSegment[] = [];
    const legacyThinking = turn.thinking?.trim() ? turn.thinking : "";
    const visibleTools = turn.tools.filter((t) => !isHiddenTurnTool(t.name, t.input));
    if (legacyThinking) {
      legacy.push({
        kind: "activity",
        id: `${turn.id}:legacy-activity`,
        thinking: { id: `${turn.id}:legacy-think`, text: legacyThinking },
        tools: [],
      });
    }
    for (const t of visibleTools) appendToolToSegments(legacy, t, turn.adapterId);
    if (turn.text) {
      legacy.push({ kind: "text", id: `${turn.id}:legacy-text`, text: turn.text });
    }
    return legacy;
  }

  const toolMap = new Map(turn.tools.map((t) => [t.id, t]));
  const seenToolIds = new Set<string>();
  const segments: TurnTimelineSegment[] = [];

  for (const block of blocks) {
    if (block.type === "thinking") {
      if (!block.text.trim()) continue;
      // Keep non-empty Codex reasoning visible even after a following tool group collapses.
      segments.push({
        kind: "activity",
        id: `batch:${block.id}`,
        thinking: {
          id: block.id,
          text: block.text,
          startedAt: block.startedAt,
          finishedAt: block.finishedAt,
        },
        tools: [],
        startedAt: block.startedAt,
        finishedAt: block.finishedAt,
      });
      continue;
    }

    if (block.type === "text") {
      if (block.text) {
        segments.push({ kind: "text", id: block.id, text: block.text });
      }
      continue;
    }

    if (block.type === "tool") {
      const trace = toolMap.get(block.toolCallId);
      if (!trace || isHiddenTurnTool(trace.name, trace.input) || seenToolIds.has(trace.id)) continue;
      seenToolIds.add(trace.id);
      appendToolToSegments(segments, trace, turn.adapterId, block.startedAt);
    }
  }

  // Defensive: append any tool traces missing from blocks
  for (const trace of turn.tools) {
    if (isHiddenTurnTool(trace.name, trace.input) || seenToolIds.has(trace.id)) continue;
    appendToolToSegments(segments, trace, turn.adapterId);
  }

  return segments;
}

export interface OpenFileOptions {
  diff?: boolean;
  startLine?: number;
  endLine?: number;
}

export interface ToolEditHunkPreview {
  oldText: string;
  newText: string;
}

export interface ToolEditDiffInfo {
  relFile: string | null;
  fileName: string;
  isCreate: boolean;
  added: number;
  removed: number;
  startLine?: number;
  endLine?: number;
  hunksPreview: ToolEditHunkPreview[];
}

function splitDiffLines(text: string): string[] {
  if (!text) return [];
  const norm = text.replace(/\r\n/g, "\n");
  const lines = norm.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function computeTextLineCounts(before: string, after: string): { added: number; removed: number } {
  const oldLines = splitDiffLines(before);
  const newLines = splitDiffLines(after);
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const a = oldLines.slice(prefix, oldLines.length - suffix);
  const b = newLines.slice(prefix, newLines.length - suffix);
  if (a.length === 0 && b.length === 0) return { added: 0, removed: 0 };
  if (a.length * b.length > 120_000) {
    return { added: b.length, removed: a.length };
  }
  const [rows, cols] = a.length >= b.length ? [a, b] : [b, a];
  let prev = new Uint32Array(cols.length + 1);
  let curr = new Uint32Array(cols.length + 1);
  for (let i = 1; i <= rows.length; i++) {
    const ri = rows[i - 1];
    for (let j = 1; j <= cols.length; j++) {
      curr[j] = ri === cols[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, curr[j - 1]!);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  const lcs = prev[cols.length] ?? 0;
  return {
    added: Math.max(0, b.length - lcs),
    removed: Math.max(0, a.length - lcs),
  };
}

export function parseJsonObjectLoose(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parseJsonObjectLoose(parsed);
      }
    } catch {
      return null;
    }
    return null;
  }
  if (typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.content)) {
      for (const item of rec.content) {
        if (item && typeof item === "object" && typeof (item as Record<string, unknown>).text === "string") {
          const inner = parseJsonObjectLoose((item as Record<string, unknown>).text);
          if (inner) return inner;
        }
      }
    }
    return rec;
  }
  return null;
}

function extractEditStrings(rec: Record<string, unknown>): { oldText: string; newText: string } | null {
  const oldText =
    typeof rec.oldString === "string"
      ? rec.oldString
      : typeof rec.old_string === "string"
        ? rec.old_string
        : typeof rec.oldText === "string"
          ? rec.oldText
          : typeof rec.target === "string"
            ? rec.target
            : typeof rec.TargetContent === "string"
              ? rec.TargetContent
              : typeof rec.Target === "string"
                ? rec.Target
                : null;
  const newText =
    typeof rec.newString === "string"
      ? rec.newString
      : typeof rec.new_string === "string"
        ? rec.new_string
        : typeof rec.newText === "string"
          ? rec.newText
          : typeof rec.replacement === "string"
            ? rec.replacement
            : typeof rec.ReplacementContent === "string"
              ? rec.ReplacementContent
              : typeof rec.Replacement === "string"
                ? rec.Replacement
                : null;
  return oldText !== null && newText !== null ? { oldText, newText } : null;
}

export function parseToolEditInfo(tool: StoredToolTrace, workDir: string): ToolEditDiffInfo | null {
  if (getToolCategory(tool.name, tool.input) !== "edit") return null;

  const inputObj =
    tool.input && typeof tool.input === "object" && !Array.isArray(tool.input)
      ? (tool.input as Record<string, unknown>)
      : parseJsonObjectLoose(tool.input);

  const outputObj = parseJsonObjectLoose(tool.output);
  const relFile =
    extractRelativeToolFile(inputObj ?? tool.input, workDir) ??
    (typeof outputObj?.path === "string" ? extractRelativeToolFile({ path: outputObj.path }, workDir) : null);

  const hint = summarizeToolHint(tool.name, tool.input);
  const rawFile = extractToolRawFileName(inputObj ?? tool.input, outputObj);
  const fileName = relFile ? baseFileName(relFile) : rawFile || hint || "file";

  const hunksPreview: ToolEditHunkPreview[] = [];
  let fallbackAdded = 0;
  let fallbackRemoved = 0;

  if (inputObj && !tool.detailsTruncated) {
    if (Array.isArray(inputObj.edits)) {
      for (const item of inputObj.edits) {
        if (!item || typeof item !== "object") continue;
        const pair = extractEditStrings(item as Record<string, unknown>);
        if (pair) {
          hunksPreview.push(pair);
          const c = computeTextLineCounts(pair.oldText, pair.newText);
          fallbackAdded += c.added;
          fallbackRemoved += c.removed;
        }
      }
    } else {
      const pair = extractEditStrings(inputObj);
      if (pair) {
        hunksPreview.push(pair);
        const c = computeTextLineCounts(pair.oldText, pair.newText);
        fallbackAdded += c.added;
        fallbackRemoved += c.removed;
      } else {
        const writeContent =
          typeof inputObj.content === "string"
            ? inputObj.content
            : typeof inputObj.Content === "string"
              ? inputObj.Content
              : typeof inputObj.CodeContent === "string"
                ? inputObj.CodeContent
                : null;
        if (writeContent !== null) {
          fallbackAdded = splitDiffLines(writeContent).length;
        }
      }
    }
  }

  const diffObj =
    outputObj?.diff && typeof outputObj.diff === "object" && !Array.isArray(outputObj.diff)
      ? (outputObj.diff as Record<string, unknown>)
      : null;

  const added =
    typeof diffObj?.added === "number" && Number.isFinite(diffObj.added)
      ? diffObj.added
      : tool.diffStats !== undefined
        ? tool.diffStats.added
        : fallbackAdded;
  const removed =
    typeof diffObj?.removed === "number" && Number.isFinite(diffObj.removed)
      ? diffObj.removed
      : tool.diffStats !== undefined
        ? tool.diffStats.removed
        : fallbackRemoved;
  const startLine =
    typeof diffObj?.startLine === "number" && Number.isFinite(diffObj.startLine)
      ? diffObj.startLine
      : typeof inputObj?.startLine === "number" && Number.isFinite(inputObj.startLine)
        ? inputObj.startLine
        : typeof inputObj?.StartLine === "number" && Number.isFinite(inputObj.StartLine)
          ? inputObj.StartLine
          : undefined;
  const endLine =
    typeof diffObj?.endLine === "number" && Number.isFinite(diffObj.endLine)
      ? diffObj.endLine
      : typeof inputObj?.endLine === "number" && Number.isFinite(inputObj.endLine)
        ? inputObj.endLine
        : typeof inputObj?.EndLine === "number" && Number.isFinite(inputObj.EndLine)
          ? inputObj.EndLine
          : startLine;

  const isWriteTool = tool.name.toLowerCase().includes("write");
  const isCreate =
    typeof outputObj?.created === "boolean"
      ? outputObj.created
      : isWriteTool && removed === 0;

  return {
    relFile,
    fileName,
    isCreate,
    added,
    removed,
    startLine,
    endLine,
    hunksPreview,
  };
}

export interface WakeupEventItem {
  kind: "task_finished" | "task_pattern" | "schedule" | "subagent_finished" | "subagent_message";
  id: string;
  summary: string;
  status?: string;
  exitCode?: number | null;
  signal?: string;
  durationLabel?: string;
  command?: string;
  pattern?: string;
  matchedLine?: string;
  cronExpr?: string;
  firedCount?: number;
  instruction?: string;
  outputTail?: string;
}

export interface ParsedWakeupPrompt {
  title: string;
  durationLabel?: string;
  items: WakeupEventItem[];
}

function formatShortSeconds(raw: string): string {
  const sec = Number.parseFloat(raw);
  if (!Number.isFinite(sec) || sec < 0) return raw;
  if (sec < 1) return "<1s";
  if (sec < 60) return `${Math.round(sec)}s`;
  const totalSec = Math.round(sec);
  const mins = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

const WAKEUP_HEADING_RE_PART =
  "### (?:Task Finished:|Task Pattern Matched:|Subagent Turn Finished:|Message from Subagent:|Scheduled (?:Cron|Timer) Fired:)";
const WAKEUP_HEADING_SPLIT_RE = new RegExp(`\\n(?=${WAKEUP_HEADING_RE_PART}\\s*)`);

export function parseSystemWakeupPrompt(
  prompt: string,
  trigger?: "wakeup" | "schedule" | "subagent",
): ParsedWakeupPrompt {
  const chunks = prompt.split(WAKEUP_HEADING_SPLIT_RE);
  const items: WakeupEventItem[] = [];

  for (let i = 1; i < chunks.length; i++) {
    const block = chunks[i]!.replace(/^###\s+/, "");
    const nl = block.indexOf("\n");
    const header = (nl >= 0 ? block.slice(0, nl) : block).trim();
    const body = nl >= 0 ? block.slice(nl + 1) : "";

    const finMatch = /^Task Finished:\s*(\S+)\s*\((.+)\)$/.exec(header);
    const patMatch = /^Task Pattern Matched:\s*(\S+)\s*\((.+)\)$/.exec(header);
    const schedMatch = /^Scheduled (Cron|Timer) Fired:\s*(\S+)$/.exec(header);
    const subFinMatch = /^Subagent Turn Finished:\s*(\S+)\s*\((.+)\)$/.exec(header);
    const subMsgMatch = /^Message from Subagent:\s*(\S+)\s*\((.+)\)$/.exec(header);

    const statusLine = /^- Status:\s*(.+)$/m.exec(body)?.[1];
    const taskStatusLine = /^- Task status:\s*(.+)$/m.exec(body)?.[1];
    const cmdMatch = /^- Command:\s*`([\s\S]*?)`(?:\n|$)/m.exec(body)?.[1];
    const regexMatch = /^- Matched regex:\s*`([\s\S]*?)`(?:\n|$)/m.exec(body)?.[1];
    const matchedLineMatch = /^- Matched line:\s*`([\s\S]*?)`(?:\n|$)/m.exec(body)?.[1];
    const cronLine = /^- Cron:\s*`([^`]+)`\s*\(fired #(\d+)\)/m.exec(body);
    const instructionMatch =
      /^- Instruction:\s*([\s\S]*?)(?=\n(?:### (?:Task Finished:|Task Pattern Matched:|Subagent Turn Finished:|Message from Subagent:|Scheduled (?:Cron|Timer) Fired:)|$))/m
        .exec(body)?.[1]
        ?.trim();

    const tailMatch = /^- (?:Output tail|Recent output):\s*\n```[^\n]*\n([\s\S]*?)\n```/m.exec(body);
    const outputTail = tailMatch ? tailMatch[1] : undefined;

    if (finMatch) {
      let status: string | undefined;
      let exitCode: number | null | undefined;
      let signal: string | undefined;
      let durationLabel: string | undefined;
      if (statusLine) {
        status = statusLine.split("|")[0]?.trim();
        const codeStr = /Exit code:\s*([^\s|]+)/.exec(statusLine)?.[1];
        if (codeStr === "null") exitCode = null;
        else if (codeStr !== undefined && /^-?\d+$/.test(codeStr)) exitCode = Number(codeStr);
        signal = /Signal:\s*([^\s|]+)/.exec(statusLine)?.[1];
        const durStr = /Duration:\s*([^\s|]+)/.exec(statusLine)?.[1];
        if (durStr && durStr !== "unknown") {
          durationLabel = durStr.endsWith("s") ? formatShortSeconds(durStr.slice(0, -1)) : durStr;
        }
      }
      items.push({
        kind: "task_finished",
        id: finMatch[1]!,
        summary: finMatch[2]!.trim(),
        status,
        exitCode,
        signal,
        durationLabel,
        command: cmdMatch,
        outputTail,
      });
    } else if (patMatch) {
      items.push({
        kind: "task_pattern",
        id: patMatch[1]!,
        summary: patMatch[2]!.trim(),
        status: taskStatusLine?.trim(),
        pattern: regexMatch,
        matchedLine: matchedLineMatch,
        outputTail,
      });
    } else if (subFinMatch) {
      const metaLine = /^- Title:[^\n]*Status:\s*([^\s|]+)[^\n]*Duration:\s*([^\s|\n]+)/m.exec(body);
      const subOut = /^- Output:\s*\n([\s\S]*)$/m.exec(body)?.[1]?.trim();
      const subErr = /^- Error:\s*(.+)$/m.exec(body)?.[1]?.trim();
      items.push({
        kind: "subagent_finished",
        id: subFinMatch[1]!,
        summary: `Subagent ${subFinMatch[2]!.trim()}`,
        status: metaLine?.[1],
        durationLabel: metaLine?.[2] ? formatShortSeconds(metaLine[2].replace(/s$/, "")) : undefined,
        outputTail: [subErr ? `Error: ${subErr}` : "", subOut].filter(Boolean).join("\n\n") || undefined,
      });
    } else if (subMsgMatch) {
      const kindMatch = /^-\s*Title:[^\n]*\|\s*Kind:\s*(blocked|info)\b/im.exec(body);
      const msgKind = kindMatch?.[1]?.toLowerCase() === "blocked" ? "blocked" : "info";
      const msgBody = /^- Message:\s*\n([\s\S]*)$/m.exec(body)?.[1]?.trim();
      const senderLabel = subMsgMatch[2]!.trim();
      items.push({
        kind: "subagent_message",
        id: subMsgMatch[1]!,
        summary:
          msgKind === "blocked"
            ? `${senderLabel} needs input`
            : `Message from ${senderLabel}`,
        status: msgKind,
        outputTail: msgBody,
      });
    } else if (schedMatch) {
      const firedCount = cronLine ? Number(cronLine[2]) : undefined;
      items.push({
        kind: "schedule",
        id: schedMatch[2]!,
        summary:
          instructionMatch ||
          (cronLine ? `Cron ${cronLine[1]}` : `${schedMatch[1]} ${schedMatch[2]}`),
        cronExpr: cronLine?.[1],
        firedCount,
        instruction: instructionMatch,
      });
    }
  }

  let title: string;
  if (items.length > 0) {
    const first = items[0]!;
    const base =
      first.kind === "schedule"
        ? compactText(first.instruction || first.summary, 68)
        : compactText(first.summary, 68);
    title = items.length > 1 ? `${base} (+${items.length - 1} more)` : base;
  } else {
    const firstMeaningful = prompt
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(
        (l) =>
          l.length > 0 &&
          !l.startsWith("[BACKGROUND TASK") &&
          !l.startsWith("[SUBAGENT NOTIFICATION") &&
          !l.startsWith("The following asynchronous") &&
          !l.startsWith("The following update"),
      );
    title = firstMeaningful
      ? compactText(firstMeaningful, 68)
      : trigger === "schedule"
        ? "Scheduled wakeup"
        : trigger === "subagent"
          ? "Subagent notification"
          : "Background task wakeup";
  }

  const durationLabel = items.find((it) => it.durationLabel)?.durationLabel;
  return { title, durationLabel, items };
}

export function extractSubagentIdFromTool(tool: StoredToolTrace): string | null {
  const base = toolBaseName(tool.name);
  if (
    base !== "spawn_subagent" &&
    base !== "send_to_subagent" &&
    base !== "read_subagent" &&
    base !== "stop_subagent" &&
    base !== "close_subagent" &&
    base !== "wait_subagent"
  ) {
    return null;
  }
  const outObj = parseJsonObjectLoose(tool.output);
  if (outObj) {
    if (typeof outObj.subagentId === "string" && outObj.subagentId.trim()) {
      return outObj.subagentId.trim();
    }
    const subObj = outObj.subagent as Record<string, unknown> | undefined;
    if (subObj && typeof subObj.id === "string" && subObj.id.trim()) {
      return subObj.id.trim();
    }
    if (Array.isArray(outObj.subagents) && outObj.subagents.length > 0) {
      const firstSub = outObj.subagents[0] as Record<string, unknown> | undefined;
      if (firstSub && typeof firstSub.id === "string" && firstSub.id.trim()) {
        return firstSub.id.trim();
      }
    }
  }
  const inObj = parseJsonObjectLoose(tool.input);
  if (inObj && typeof inObj.subagentId === "string" && inObj.subagentId.trim()) {
    return inObj.subagentId.trim();
  }
  if (inObj && Array.isArray(inObj.subagentIds) && typeof inObj.subagentIds[0] === "string") {
    const firstId = inObj.subagentIds[0].trim();
    if (firstId) return firstId;
  }
  return null;
}

function describeStudioMcpTool(tool: StoredToolTrace, isRunningTool: boolean): string | null {
  const base = toolBaseName(tool.name);
  const inObj = parseJsonObjectLoose(tool.input);
  if (base === "search_conversations") {
    const q = typeof inObj?.query === "string" ? inObj.query.trim() : "";
    return `${isRunningTool ? "Searching conversations" : "Searched conversations"}${q ? ` “${compactText(q, 36)}”` : ""}`;
  }
  if (base === "get_conversation") {
    const sid = typeof inObj?.sessionId === "string" ? inObj.sessionId.slice(0, 8) : "";
    return `${isRunningTool ? "Inspecting conversation" : "Inspected conversation"}${sid ? ` ${sid}` : ""}`;
  }
  if (base === "read_conversation_turn") {
    const seq = typeof inObj?.seq === "number" ? ` #${inObj.seq}` : "";
    return `${isRunningTool ? "Reading turn" : "Read turn"}${seq}`;
  }
  if (base === "node_git_status") {
    return isRunningTool ? "Checking git status…" : "Checked git status";
  }
  if (base === "node_git_diff") {
    const ref =
      typeof inObj?.ref === "string" && inObj.ref.trim()
        ? ` (${compactText(inObj.ref.trim(), 24)})`
        : "";
    return `${isRunningTool ? "Inspecting git diff" : "Inspected git diff"}${ref}`;
  }
  if (base === "node_git_log") {
    return isRunningTool ? "Checking git log…" : "Checked git log";
  }
  if (base === "list_subagent_models") {
    return isRunningTool ? "Checking available models…" : "Checked subagent models";
  }
  if (base === "spawn_subagent") {
    const role = typeof inObj?.role === "string" ? inObj.role.trim() : "";
    const mod = typeof inObj?.model === "string" ? ` (${inObj.model})` : "";
    return `${isRunningTool ? "Spawning subagent" : "Spawned subagent"}${role ? ` · ${compactText(role, 36)}` : ""}${mod}`;
  }
  if (base === "send_to_subagent") {
    const subId = typeof inObj?.subagentId === "string" ? inObj.subagentId.slice(0, 8) : "";
    return `${isRunningTool ? "Messaging subagent" : "Messaged subagent"}${subId ? ` ${subId}` : ""}`;
  }
  if (base === "read_subagent") {
    const subId = typeof inObj?.subagentId === "string" ? inObj.subagentId.slice(0, 8) : "";
    return `${isRunningTool ? "Reading subagent" : "Read subagent"}${subId ? ` ${subId}` : ""}`;
  }
  if (base === "list_subagents") {
    return isRunningTool ? "Listing subagents…" : "Listed subagents";
  }
  if (base === "wait_subagent") {
    return isRunningTool ? "Waiting for subagent…" : "Waited for subagent";
  }
  if (base === "stop_subagent") {
    return isRunningTool ? "Stopping subagent…" : "Stopped subagent";
  }
  if (base === "close_subagent") {
    return isRunningTool ? "Closing subagent…" : "Closed subagent";
  }
  if (base === "message_parent") {
    const isBlocked = inObj?.kind === "blocked";
    return isRunningTool
      ? isBlocked
        ? "Asking parent for input…"
        : "Notifying parent session…"
      : isBlocked
        ? "Asked parent for input"
        : "Sent progress to parent";
  }
  return null;
}

export function describeSingleToolRow(tool: StoredToolTrace, workDir: string, isLive: boolean): string {
  const finished = tool.output !== undefined;
  const isRunningTool = isLive && !finished;
  const cat = getToolCategory(tool.name, tool.input);
  const relFile = extractRelativeToolFile(tool.input, workDir);
  const rawFile = extractToolRawFileName(tool.input);
  const hint = summarizeToolHint(tool.name, tool.input);
  const summary = extractToolSummary(tool.input);

  if (cat === "read") {
    return `${isRunningTool ? "Reading" : "Read"} ${relFile ? baseFileName(relFile) : rawFile || hint || "file"}`;
  }
  if (cat === "edit") {
    const info = parseToolEditInfo(tool, workDir);
    const isCreate = info?.isCreate ?? tool.name.toLowerCase().includes("write");
    const verb = isCreate ? (isRunningTool ? "Creating" : "Created") : isRunningTool ? "Editing" : "Edited";
    return `${verb} ${relFile ? baseFileName(relFile) : rawFile || hint || "file"}`;
  }
  if (toolBaseName(tool.name) === "run_background_command") {
    const inObj =
      tool.input && typeof tool.input === "object" ? (tool.input as Record<string, unknown>) : null;
    const bgSummary = typeof inObj?.summary === "string" && inObj.summary.trim() ? inObj.summary.trim() : null;
    const label = bgSummary ? compactText(bgSummary, 60) : hint ? compactText(hint, 60) : "task";
    const outObj = parseJsonObjectLoose(tool.output);
    if (isRunningTool) {
      return `Triggering task ${label}`;
    }
    if (outObj?.backgrounded === true) {
      return `Triggered task ${label}`;
    }
    if (outObj?.status === "error" || tool.isError) {
      return `Task ${label} failed`;
    }
    return `Ran task ${label}`;
  }
  if (toolBaseName(tool.name) === "schedule") {
    const inObj =
      tool.input && typeof tool.input === "object" ? (tool.input as Record<string, unknown>) : null;
    const outObj = parseJsonObjectLoose(tool.output);
    const sched =
      outObj?.schedule && typeof outObj.schedule === "object"
        ? (outObj.schedule as Record<string, unknown>)
        : null;
    const secs = typeof inObj?.durationSeconds === "number" ? inObj.durationSeconds : null;
    const cron = typeof inObj?.cronExpression === "string" ? inObj.cronExpression : null;
    const prompt = typeof inObj?.prompt === "string" ? compactText(inObj.prompt, 44) : null;
    const fireAt = typeof sched?.fireAt === "number" ? sched.fireAt : null;
    const when =
      fireAt !== null
        ? `fires ${new Date(fireAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`
        : secs !== null
          ? `in ${secs}s`
          : cron
            ? `cron ${cron}`
            : null;
    const kind = cron ? "cron" : "timer";
    const head = isRunningTool ? `Scheduling ${kind}` : `Scheduled ${kind}`;
    return [head, when, prompt].filter(Boolean).join(" · ");
  }
  if (toolBaseName(tool.name) === "imagegeneration") {
    if (isRunningTool) return "Generating image…";
    if (tool.isError) return "Image generation failed";
    return "Generated image";
  }
  const studioToolLabel = describeStudioMcpTool(tool, isRunningTool);
  if (studioToolLabel) {
    return studioToolLabel;
  }
  if (cat === "command") {
    if (summary) {
      return isRunningTool ? `${summary}…` : summary;
    }
    const cmd = hint ? compactText(hint, 64) : "command";
    return `${isRunningTool ? "Running" : "Ran"} ${cmd}`;
  }
  if (cat === "search") {
    const isWeb = tool.name.toLowerCase().includes("web");
    const verb = isWeb ? (isRunningTool ? "Searching web" : "Searched web") : isRunningTool ? "Searching" : "Searched";
    const detail = hint ? compactText(hint, 52) : summary;
    return detail ? `${verb} ${detail}` : verb;
  }
  if (summary) {
    return isRunningTool ? `${summary}…` : summary;
  }
  const label = friendlyToolName(tool.name);
  if (relFile) return `${label} ${baseFileName(relFile)}`;
  return hint ? `${label} ${compactText(hint, 52)}` : label;
}

export function summarizeActivityBatch(
  batch: ActivityBatchSegment,
  workDir: string,
  isRunningBatch: boolean,
): string {
  if (batch.tools.length === 0) {
    return isRunningBatch ? "Thinking" : "Thought";
  }

  if (batch.tools.length === 1 && !batch.thinking) {
    return describeSingleToolRow(batch.tools[0]!, workDir, isRunningBatch);
  }

  const readFiles: string[] = [];
  const editFiles: string[] = [];
  const commands: Array<{ label: string; isSummary: boolean }> = [];
  const bgTasks: Array<{ kind: "triggering" | "triggered" | "ran"; label: string }> = [];
  const searches: string[] = [];
  const others: string[] = [];
  const schedLabels: string[] = [];

  for (const t of batch.tools) {
    // Schedule purpose must survive batch collapsing: keep fires/interval + prompt
    // in the header instead of falling into the bare `others` bucket.
    if (toolBaseName(t.name) === "schedule") {
      const inObj =
        t.input && typeof t.input === "object" ? (t.input as Record<string, unknown>) : null;
      const outObj = parseJsonObjectLoose(t.output);
      const sched =
        outObj?.schedule && typeof outObj.schedule === "object"
          ? (outObj.schedule as Record<string, unknown>)
          : null;
      const secs = typeof inObj?.durationSeconds === "number" ? inObj.durationSeconds : null;
      const cron = typeof inObj?.cronExpression === "string" ? inObj.cronExpression : null;
      const prompt = typeof inObj?.prompt === "string" ? compactText(inObj.prompt, 48) : null;
      const fireAt = typeof sched?.fireAt === "number" ? sched.fireAt : null;
      const when =
        fireAt !== null
          ? `fires ${new Date(fireAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`
          : secs !== null
            ? `in ${secs}s`
            : cron
              ? `cron ${cron}`
              : null;
      const kind = cron ? "cron" : "timer";
      const head =
        isRunningBatch && t.output === undefined ? `Scheduling ${kind}` : `Scheduled ${kind}`;
      schedLabels.push([head, when, prompt].filter(Boolean).join(" · "));
      continue;
    }
    const studioBatchLabel = describeStudioMcpTool(t, isRunningBatch && t.output === undefined);
    if (studioBatchLabel) {
      others.push(studioBatchLabel.replace(/…$/, ""));
      continue;
    }
    const cat = getToolCategory(t.name, t.input);
    const rel = extractRelativeToolFile(t.input, workDir);
    const rawFile = extractToolRawFileName(t.input);
    const hint = summarizeToolHint(t.name, t.input);
    const summary = extractToolSummary(t.input);
    if (cat === "read") {
      readFiles.push(rel ? baseFileName(rel) : rawFile || (hint ? compactText(hint, 28) : "file"));
    } else if (cat === "edit") {
      editFiles.push(rel ? baseFileName(rel) : rawFile || (hint ? compactText(hint, 28) : "file"));
    } else if (cat === "command") {
      if (toolBaseName(t.name) === "run_background_command") {
        const inObj =
          t.input && typeof t.input === "object" ? (t.input as Record<string, unknown>) : null;
        const bgSummary =
          typeof inObj?.summary === "string" && inObj.summary.trim() ? inObj.summary.trim() : null;
        const outObj = parseJsonObjectLoose(t.output);
        const taskLabel = bgSummary ? compactText(bgSummary, 48) : hint ? compactText(hint, 48) : "task";
        const isPending = isRunningBatch && t.output === undefined;
        bgTasks.push({
          kind: isPending ? "triggering" : outObj?.backgrounded === true ? "triggered" : "ran",
          label: taskLabel,
        });
        continue;
      }
      commands.push({
        label: summary ?? (hint ? compactText(hint, 44) : "command"),
        isSummary: Boolean(summary),
      });
    } else if (cat === "search") {
      searches.push(hint ? compactText(hint, 36) : summary ?? friendlyToolName(t.name));
    } else {
      others.push(summary ?? friendlyToolName(t.name));
    }
  }

  const clauses: string[] = [];
  if (readFiles.length > 0) {
    clauses.push(
      formatFileList(
        readFiles,
        readFiles.length === 1 && editFiles.length === 0 && commands.length === 0 && bgTasks.length === 0
          ? isRunningBatch
            ? "Reading"
            : "Read"
          : isRunningBatch
            ? "Inspecting"
            : "Inspected",
      ),
    );
  }
  if (editFiles.length > 0) {
    clauses.push(formatFileList(editFiles, isRunningBatch ? "Editing" : "Edited"));
  }
  if (bgTasks.length > 0) {
    if (bgTasks.length === 1) {
      const task = bgTasks[0]!;
      const verb =
        clauses.length === 0
          ? task.kind === "triggering"
            ? "Triggering task"
            : task.kind === "triggered"
              ? "Triggered task"
              : "Ran task"
          : task.kind === "triggering"
            ? "triggering task"
            : task.kind === "triggered"
              ? "triggered task"
              : "ran task";
      clauses.push(`${verb} ${task.label}`);
    } else {
      const anyTriggering = bgTasks.some((t) => t.kind === "triggering");
      const allRan = bgTasks.every((t) => t.kind === "ran");
      const verb =
        clauses.length === 0
          ? anyTriggering
            ? "Triggering"
            : allRan
              ? "Ran"
              : "Triggered"
          : anyTriggering
            ? "triggering"
            : allRan
              ? "ran"
              : "triggered";
      clauses.push(`${verb} ${bgTasks.length} tasks`);
    }
  }
  if (schedLabels.length > 0) {
    clauses.push(
      schedLabels.length === 1
        ? schedLabels[0]!
        : `${schedLabels[0]!} (+${schedLabels.length - 1} more schedules)`,
    );
  }
  if (commands.length > 0) {
    const verb = isRunningBatch ? "running" : "ran";
    const capVerb = isRunningBatch ? "Running" : "Ran";
    const prefix = clauses.length === 0 ? capVerb : verb;
    const first = commands[0]!;
    if (commands.length === 1) {
      clauses.push(
        first.isSummary
          ? isRunningBatch && clauses.length === 0
            ? `${first.label}…`
            : first.label
          : `${prefix} ${first.label}`,
      );
    } else if (first.isSummary) {
      clauses.push(
        clauses.length === 0
          ? `${first.label} and ${commands.length - 1} other ${commands.length === 2 ? "command" : "commands"}`
          : `${prefix} ${commands.length} commands`,
      );
    } else {
      clauses.push(
        `${prefix} ${first.label} and ${commands.length - 1} other ${commands.length === 2 ? "command" : "commands"}`,
      );
    }
  }
  if (searches.length > 0) {
    const verb =
      clauses.length === 0
        ? isRunningBatch
          ? "Searching"
          : "Searched"
        : isRunningBatch
          ? "searching"
          : "searched";
    clauses.push(
      searches.length === 1 ? `${verb} ${searches[0]}` : `${verb} ${searches.length} queries`,
    );
  }
  if (others.length > 0) {
    const counts = new Map<string, number>();
    for (const label of others) counts.set(label, (counts.get(label) ?? 0) + 1);
    const parts = Array.from(counts, ([label, n]) => (n > 1 ? `${label} ×${n}` : label));
    clauses.push(
      parts.length === 1
        ? parts[0]!
        : parts.length === 2
          ? parts.join(" and ")
          : `${others.length} actions`,
    );
  }

  if (clauses.length === 0) {
    return `${batch.tools.length} steps`;
  }
  // Keep the header a headline, not a sentence: at most three clauses.
  if (clauses.length > 3) {
    return `${clauses.slice(0, 3).join(" and ")} and more`;
  }
  return clauses.join(" and ");
}

export type ToolDisplayItem =
  | { kind: "single"; tool: StoredToolTrace }
  | { kind: "read_group"; id: string; tools: StoredToolTrace[] };

export function groupBatchToolsForDisplay(tools: StoredToolTrace[]): ToolDisplayItem[] {
  const out: ToolDisplayItem[] = [];
  let i = 0;
  while (i < tools.length) {
    const curr = tools[i]!;
    if (getToolCategory(curr.name, curr.input) === "read") {
      let j = i + 1;
      while (j < tools.length && getToolCategory(tools[j]!.name, tools[j]!.input) === "read") {
        j += 1;
      }
      if (j - i >= 2) {
        const group = tools.slice(i, j);
        out.push({ kind: "read_group", id: `reads:${group[0]!.id}`, tools: group });
        i = j;
        continue;
      }
    }
    out.push({ kind: "single", tool: curr });
    i += 1;
  }
  return out;
}
