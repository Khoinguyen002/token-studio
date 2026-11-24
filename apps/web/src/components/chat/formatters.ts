import type { StoredToolTrace, StoredTurn } from "@studio/protocol";

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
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
    (typeof obj.target_file === "string" && obj.target_file) ||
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

export function summarizeToolHint(toolName: string, input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;
  if (typeof obj.cmd === "string") return cleanShellCommand(obj.cmd);
  if (typeof obj.command === "string") return cleanShellCommand(obj.command);
  if (typeof obj.query === "string") return obj.query;
  if (typeof obj.url === "string") return obj.url;
  if (typeof obj.pattern === "string") return obj.pattern;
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

/** Strip MCP server prefixes (`studio_node:`, `mcp__studio_node__`) to the bare tool name. */
function toolBaseName(toolName: string): string {
  const lower = toolName.trim().toLowerCase();
  if (lower.startsWith("mcp__")) {
    const parts = lower.split("__");
    return parts[parts.length - 1] || lower;
  }
  const colon = lower.lastIndexOf(":");
  return colon >= 0 ? lower.slice(colon + 1) : lower;
}

/** Human-readable label for tools without a verb phrase: `node_exec` -> `Node Exec`. */
export function friendlyToolName(toolName: string): string {
  const words = toolBaseName(toolName).split(/[_\-.]+/).filter(Boolean);
  if (words.length === 0) return toolName;
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

export function getToolCategory(toolName: string): "read" | "edit" | "command" | "search" | "other" {
  const lower = toolBaseName(toolName);
  if (lower === "read" || lower === "read_file" || lower === "node_read") return "read";
  if (
    lower === "edit" ||
    lower === "multiedit" ||
    lower === "edit_file" ||
    lower === "write" ||
    lower === "write_file" ||
    lower === "filechange" ||
    lower === "node_edit" ||
    lower === "node_write"
  ) {
    return "edit";
  }
  if (
    lower === "bash" ||
    lower === "exec_command" ||
    lower === "shell" ||
    lower === "node_exec" ||
    lower === "run_background_command"
  ) {
    return "command";
  }
  if (
    lower === "grep" ||
    lower === "glob" ||
    lower === "search" ||
    lower === "websearch" ||
    lower === "web_search" ||
    lower === "webfetch" ||
    lower === "node_grep" ||
    lower === "node_glob"
  ) {
    return "search";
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

export function buildTurnTimelineSegments(turn: StoredTurn): TurnTimelineSegment[] {
  const blocks = turn.blocks;
  if (!blocks || blocks.length === 0) {
    const legacy: TurnTimelineSegment[] = [];
    if (turn.thinking || turn.tools.length > 0) {
      const seg: ActivityBatchSegment = {
        kind: "activity",
        id: `${turn.id}:legacy-activity`,
        thinking: turn.thinking
          ? { id: `${turn.id}:legacy-think`, text: turn.thinking }
          : undefined,
        tools: turn.tools,
      };
      for (const t of turn.tools) mergeActivityTiming(seg, t.startedAt, t.finishedAt);
      legacy.push(seg);
    }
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
      if (!block.text) continue;
      // Every thinking block starts a fresh activity batch (thinking + subsequent tools)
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
      if (!trace || seenToolIds.has(trace.id)) continue;
      seenToolIds.add(trace.id);
      const last = segments[segments.length - 1];
      if (last && last.kind === "activity") {
        last.tools.push(trace);
        mergeActivityTiming(last, trace.startedAt ?? block.startedAt, trace.finishedAt);
      } else {
        const seg: ActivityBatchSegment = {
          kind: "activity",
          id: `batch:${trace.id}`,
          tools: [trace],
          startedAt: trace.startedAt ?? block.startedAt,
          finishedAt: trace.finishedAt,
        };
        segments.push(seg);
      }
    }
  }

  // Defensive: append any tool traces missing from blocks
  for (const trace of turn.tools) {
    if (seenToolIds.has(trace.id)) continue;
    const last = segments[segments.length - 1];
    if (last && last.kind === "activity") {
      last.tools.push(trace);
      mergeActivityTiming(last, trace.startedAt, trace.finishedAt);
    } else {
      segments.push({
        kind: "activity",
        id: `batch:${trace.id}`,
        tools: [trace],
        startedAt: trace.startedAt,
        finishedAt: trace.finishedAt,
      });
    }
  }

  return segments;
}

export function describeSingleToolRow(tool: StoredToolTrace, workDir: string, isLive: boolean): string {
  const finished = tool.output !== undefined;
  const isRunningTool = isLive && !finished;
  const cat = getToolCategory(tool.name);
  const relFile = extractRelativeToolFile(tool.input, workDir);
  const hint = summarizeToolHint(tool.name, tool.input);

  if (cat === "read") {
    return `${isRunningTool ? "Reading" : "Read"} ${relFile ? baseFileName(relFile) : hint || "file"}`;
  }
  if (cat === "edit") {
    const isWrite = tool.name.toLowerCase().includes("write");
    const verb = isWrite ? (isRunningTool ? "Creating" : "Created") : isRunningTool ? "Editing" : "Edited";
    return `${verb} ${relFile ? baseFileName(relFile) : hint || "file"}`;
  }
  if (cat === "command") {
    const cmd = hint ? compactText(hint, 64) : "command";
    return `${isRunningTool ? "Running" : "Ran"} ${cmd}`;
  }
  if (cat === "search") {
    const isWeb = tool.name.toLowerCase().includes("web");
    const verb = isWeb ? (isRunningTool ? "Searching web" : "Searched web") : isRunningTool ? "Searching" : "Searched";
    return hint ? `${verb} ${compactText(hint, 52)}` : verb;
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
  const commands: string[] = [];
  const searches: string[] = [];
  const others: string[] = [];

  for (const t of batch.tools) {
    const cat = getToolCategory(t.name);
    const rel = extractRelativeToolFile(t.input, workDir);
    const hint = summarizeToolHint(t.name, t.input);
    if (cat === "read") {
      readFiles.push(rel ? baseFileName(rel) : hint ? compactText(hint, 28) : "file");
    } else if (cat === "edit") {
      editFiles.push(rel ? baseFileName(rel) : hint ? compactText(hint, 28) : "file");
    } else if (cat === "command") {
      commands.push(hint ? compactText(hint, 44) : "command");
    } else if (cat === "search") {
      searches.push(hint ? compactText(hint, 36) : t.name);
    } else {
      others.push(friendlyToolName(t.name));
    }
  }

  const clauses: string[] = [];
  if (readFiles.length > 0) {
    clauses.push(
      formatFileList(
        readFiles,
        readFiles.length === 1 && editFiles.length === 0 && commands.length === 0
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
  if (commands.length > 0) {
    const verb = isRunningBatch ? "running" : "ran";
    const capVerb = isRunningBatch ? "Running" : "Ran";
    const prefix = clauses.length === 0 ? capVerb : verb;
    if (commands.length === 1) {
      clauses.push(`${prefix} ${commands[0]}`);
    } else {
      clauses.push(
        `${prefix} ${commands[0]} and ${commands.length - 1} other ${commands.length === 2 ? "command" : "commands"}`,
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
    if (getToolCategory(curr.name) === "read") {
      let j = i + 1;
      while (j < tools.length && getToolCategory(tools[j]!.name) === "read") {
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
