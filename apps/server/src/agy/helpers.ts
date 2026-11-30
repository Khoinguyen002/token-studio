import fs from "node:fs";
import path from "node:path";
import type {
  AcpConfigOption,
  AcpConfigSelectOption,
  AgyAvailableCommand,
  AgyElicitationField,
  AgyNativeArtifact,
  AgyQuotaBucket,
  AgyQuotaGroup,
  AttachedContext,
  PermissionMode,
  PermissionOption,
} from "@studio/protocol";

export const MIN_RECOMMENDED_AGY_VERSION: readonly [number, number, number] = [1, 5, 10];

export function parseSemverTuple(raw?: string | null): [number, number, number] | null {
  if (!raw) return null;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isVersionAtLeast(
  version: string | null | undefined,
  min: readonly [number, number, number] = MIN_RECOMMENDED_AGY_VERSION,
): boolean {
  const parsed = parseSemverTuple(version);
  if (!parsed) return true; // unknown version string — don't false-warn
  for (let i = 0; i < 3; i += 1) {
    if (parsed[i]! > min[i]!) return true;
    if (parsed[i]! < min[i]!) return false;
  }
  return true;
}

export function flattenSelectOptions(raw: unknown): AcpConfigSelectOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigSelectOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (Array.isArray(rec.options)) {
      // Grouped select option (SessionConfigSelectGroup)
      for (const child of rec.options) {
        if (!child || typeof child !== "object") continue;
        const c = child as Record<string, unknown>;
        if (typeof c.value === "string" && typeof c.name === "string") {
          out.push({
            value: c.value,
            name: c.name,
            description: typeof c.description === "string" ? c.description : undefined,
          });
        }
      }
      continue;
    }
    if (typeof rec.value === "string" && typeof rec.name === "string") {
      out.push({
        value: rec.value,
        name: rec.name,
        description: typeof rec.description === "string" ? rec.description : undefined,
      });
    }
  }
  return out;
}

export function normalizeConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || typeof rec.name !== "string") continue;
    const optType = rec.type === "boolean" ? "boolean" : "select";
    const currentValue =
      typeof rec.currentValue === "string" || typeof rec.currentValue === "boolean"
        ? rec.currentValue
        : "";
    out.push({
      id: rec.id,
      name: rec.name,
      description: typeof rec.description === "string" ? rec.description : undefined,
      category: typeof rec.category === "string" ? rec.category : undefined,
      type: optType,
      currentValue,
      options: optType === "select" ? flattenSelectOptions(rec.options) : undefined,
    });
  }
  return out;
}

export function findConfigOption(
  options: AcpConfigOption[],
  category: string,
  fallbackIds: string[],
): AcpConfigOption | undefined {
  return (
    options.find((o) => o.category === category) ??
    options.find((o) => fallbackIds.includes(o.id.toLowerCase()))
  );
}

/**
 * Map Token Studio's permissionMode into Antigravity ACP's native session mode.
 * Turbo (`bypassPermissions`) uses `auto` / `accept-edits` on the session mode
 * and relies on `--dangerously-skip-permissions` + server auto-allow safeguard.
 */
export function pickAcpModeValue(
  permissionMode: PermissionMode,
  modeOption: AcpConfigOption | undefined,
): string | undefined {
  if (!modeOption || !modeOption.options || modeOption.options.length === 0) return undefined;
  const opts = modeOption.options;
  const matchBy = (patterns: RegExp[]): string | undefined => {
    for (const pat of patterns) {
      const hit = opts.find((o) => pat.test(o.value) || pat.test(o.name));
      if (hit) return hit.value;
    }
    return undefined;
  };
  if (permissionMode === "plan") {
    return matchBy([/^plan$/i, /plan/i, /read.?only/i]);
  }
  if (permissionMode === "default") {
    return matchBy([/^default$/i, /^ask$/i, /^request.?review$/i]);
  }
  if (permissionMode === "acceptEdits" || permissionMode === "dontAsk") {
    return matchBy([/^accept.?edits?$/i, /^auto.?edit/i, /accept.?edit/i, /^code$/i, /^default$/i]);
  }
  if (permissionMode === "auto") {
    return matchBy([/^auto$/i, /^accept.?edits?$/i, /^auto.?edit/i, /accept.?edit/i, /^default$/i]);
  }
  // bypassPermissions (Turbo) — never pick an unknown yolo mode on session config; use auto/accept-edits/default
  return matchBy([/^auto$/i, /^accept.?edits?$/i, /^auto.?edit/i, /accept.?edit/i, /^default$/i]);
}

const CANONICAL_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
const CANONICAL_EFFORT_LABELS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Derive per-model thinking levels from ACP `models.availableModels` + `configOptions`.
 * Models like `gemini-pro-orchestrator-neon` or `gpt-oss-120b-medium` have no `-<effort>`
 * variants and therefore return `thinkingLevels: []`.
 */
export function derivePerModelThinkingLevels(
  modelOptions: AcpConfigSelectOption[],
  availableModels: unknown,
  activeModelId: string | undefined,
  activeThoughtOption: AcpConfigOption | undefined,
): Map<string, { thinkingLevels: AcpConfigSelectOption[]; defaultThinkingLevel?: string }> {
  const result = new Map<
    string,
    { thinkingLevels: AcpConfigSelectOption[]; defaultThinkingLevel?: string }
  >();
  const activeLevels = activeThoughtOption?.options ?? [];
  const activeCurrent =
    typeof activeThoughtOption?.currentValue === "string" && activeThoughtOption.currentValue
      ? activeThoughtOption.currentValue
      : undefined;

  const rawModelIds: string[] = Array.isArray(availableModels)
    ? availableModels
        .map((item) => {
          if (!item || typeof item !== "object") return "";
          const rec = item as Record<string, unknown>;
          return typeof rec.modelId === "string"
            ? rec.modelId
            : typeof rec.id === "string"
              ? rec.id
              : "";
        })
        .filter(Boolean)
    : [];

  if (rawModelIds.length === 0) {
    for (const m of modelOptions) {
      const def =
        activeCurrent && activeLevels.some((l) => l.value === activeCurrent)
          ? activeCurrent
          : activeLevels[0]?.value;
      result.set(m.value, {
        thinkingLevels: activeLevels.map((l) => ({ ...l })),
        defaultThinkingLevel: def,
      });
    }
    return result;
  }

  const labelByValue = new Map<string, AcpConfigSelectOption>();
  for (const opt of activeLevels) {
    labelByValue.set(opt.value.toLowerCase(), opt);
  }

  for (const m of modelOptions) {
    if (m.value === activeModelId && activeLevels.length > 0) {
      const def =
        activeCurrent && activeLevels.some((l) => l.value === activeCurrent)
          ? activeCurrent
          : activeLevels[0]?.value;
      result.set(m.value, {
        thinkingLevels: activeLevels.map((l) => ({ ...l })),
        defaultThinkingLevel: def,
      });
      continue;
    }

    const pattern = new RegExp(`^${escapeRegExp(m.value)}-(low|medium|high|xhigh|max)$`, "i");
    const foundValues = new Set<string>();
    const orderedFirstFound: string[] = [];
    for (const fullId of rawModelIds) {
      const match = pattern.exec(fullId);
      if (!match) continue;
      const eff = match[1]!.toLowerCase();
      if (!foundValues.has(eff)) {
        foundValues.add(eff);
        orderedFirstFound.push(eff);
      }
    }

    if (foundValues.size === 0) {
      result.set(m.value, { thinkingLevels: [], defaultThinkingLevel: undefined });
      continue;
    }

    const levels: AcpConfigSelectOption[] = [];
    for (const eff of CANONICAL_EFFORT_ORDER) {
      if (!foundValues.has(eff)) continue;
      const known = labelByValue.get(eff);
      levels.push(
        known
          ? { ...known }
          : { value: eff, name: CANONICAL_EFFORT_LABELS[eff] ?? eff },
      );
    }

    const def =
      (activeCurrent && foundValues.has(activeCurrent) ? activeCurrent : undefined) ??
      (foundValues.has("high") ? "high" : undefined) ??
      orderedFirstFound[0] ??
      levels[0]?.value;

    result.set(m.value, {
      thinkingLevels: levels,
      defaultThinkingLevel: def,
    });
  }

  return result;
}

export interface ParsedAgyUsageResult {
  ok: boolean;
  accountEmail?: string;
  description?: string;
  groups: AgyQuotaGroup[];
  error?: string;
}

const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Extract signed-in Antigravity email from our stdout marker or CLI log lines (`applyAuthResult: email=...`).
 */
export function extractAgyAccountEmail(raw: string): string | undefined {
  const cleaned = raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "\n");
  for (const line of cleaned.split("\n")) {
    const studioMatch = line.match(/__STUDIO_EMAIL__\s*=\s*([^\s,]+)/);
    if (studioMatch?.[1]) {
      const email = studioMatch[1].trim();
      if (BASIC_EMAIL_RE.test(email)) return email;
    }
    const authMatch = line.match(/applyAuthResult:[^\n]*?\bemail=([^\s,]+)/);
    if (authMatch?.[1]) {
      const email = authMatch[1].trim();
      if (BASIC_EMAIL_RE.test(email)) return email;
    }
  }
  return undefined;
}

/**
 * Parse JSON output from `agy -p "/usage" --output-format json`.
 */
export function parseAgyUsageOutput(rawOutput: string): ParsedAgyUsageResult {
  const cleaned = rawOutput
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "\n")
    .trim();
  if (!cleaned) {
    return { ok: false, groups: [], error: "Empty output from `agy -p /usage`." };
  }
  const accountEmail = extractAgyAccountEmail(cleaned);

  let parsed: Record<string, unknown> | null = null;
  const lines = cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!line.startsWith("{")) continue;
    try {
      const candidate = JSON.parse(line) as unknown;
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
        parsed = candidate as Record<string, unknown>;
        break;
      }
    } catch {
      // try previous line
    }
  }

  if (!parsed) {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const candidate = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as unknown;
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, unknown>;
        }
      } catch {
        // fall through
      }
    }
  }

  if (!parsed) {
    return {
      ok: false,
      ...(accountEmail ? { accountEmail } : {}),
      groups: [],
      error: "Could not parse JSON from `agy -p /usage`.",
    };
  }

  if (typeof parsed.error === "string" && parsed.error.trim()) {
    return {
      ok: false,
      ...(accountEmail ? { accountEmail } : {}),
      groups: [],
      error: parsed.error.trim(),
    };
  }
  if (typeof parsed.status === "string" && parsed.status !== "SUCCESS") {
    return {
      ok: false,
      ...(accountEmail ? { accountEmail } : {}),
      groups: [],
      error: `agy /usage returned status ${parsed.status}`,
    };
  }

  const command = parsed.command as Record<string, unknown> | undefined;
  const data = (command?.data ?? parsed.data) as Record<string, unknown> | undefined;
  if (!data || typeof data !== "object") {
    return {
      ok: false,
      ...(accountEmail ? { accountEmail } : {}),
      groups: [],
      error: "Missing `command.data` in `agy -p /usage` output.",
    };
  }

  const rawGroups = Array.isArray(data.groups) ? data.groups : [];
  const groups: AgyQuotaGroup[] = [];
  for (const g of rawGroups) {
    if (!g || typeof g !== "object") continue;
    const gr = g as Record<string, unknown>;
    const name = typeof gr.name === "string" ? gr.name : "";
    if (!name) continue;
    const rawBuckets = Array.isArray(gr.buckets) ? gr.buckets : [];
    const buckets: AgyQuotaBucket[] = [];
    for (const b of rawBuckets) {
      if (!b || typeof b !== "object") continue;
      const br = b as Record<string, unknown>;
      const id = typeof br.id === "string" ? br.id : "";
      const bName = typeof br.name === "string" ? br.name : id;
      if (!id && !bName) continue;
      const frac =
        typeof br.remaining_fraction === "number"
          ? br.remaining_fraction
          : typeof br.remainingFraction === "number"
            ? br.remainingFraction
            : undefined;
      const resetTime =
        typeof br.reset_time === "string"
          ? br.reset_time
          : typeof br.resetTime === "string"
            ? br.resetTime
            : undefined;
      buckets.push({
        id: id || bName,
        name: bName,
        description: typeof br.description === "string" ? br.description : undefined,
        window: typeof br.window === "string" ? br.window : undefined,
        remainingFraction: frac,
        resetTime,
        disabled: typeof br.disabled === "boolean" ? br.disabled : undefined,
      });
    }
    groups.push({
      name,
      description: typeof gr.description === "string" ? gr.description : undefined,
      buckets,
    });
  }

  return {
    ok: true,
    ...(accountEmail ? { accountEmail } : {}),
    description: typeof data.description === "string" ? data.description : undefined,
    groups,
  };
}

/**
 * Normalize raw ACP `tool_call` / `tool_call_update` payloads into canonical tool names
 * instead of storing shell commands or file paths in `toolName`.
 */
export function resolveAcpToolName(
  update: { kind?: unknown; title?: unknown; name?: unknown; rawInput?: unknown },
  fallbackName?: string,
): string {
  const kind = typeof update.kind === "string" ? update.kind.toLowerCase() : "";
  const rawTitle = String(update.title ?? update.name ?? fallbackName ?? update.kind ?? "tool");
  const rec =
    update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput)
      ? (update.rawInput as Record<string, unknown>)
      : null;

  if (rec) {
    if (
      Array.isArray(rec.Subagents) ||
      typeof rec.Role === "string" ||
      typeof rec.TypeName === "string"
    ) {
      return "invoke_subagent";
    }
    if (typeof rec.CronExpression === "string" || typeof rec.DurationSeconds === "number") {
      return "schedule";
    }
    if (
      typeof rec.CommandLine === "string" ||
      typeof rec.command === "string" ||
      typeof rec.cmd === "string"
    ) {
      return "run_command";
    }
    const hasEditDiff =
      typeof rec.Replacement === "string" ||
      typeof rec.Target === "string" ||
      typeof rec.ReplacementContent === "string" ||
      typeof rec.TargetContent === "string" ||
      typeof rec.old_string === "string" ||
      typeof rec.new_string === "string" ||
      typeof rec.oldString === "string" ||
      typeof rec.newString === "string" ||
      Array.isArray(rec.edits);
    if (hasEditDiff) {
      return "edit_file";
    }
    const hasPath =
      typeof rec.Path === "string" ||
      typeof rec.TargetFile === "string" ||
      typeof rec.file_path === "string" ||
      typeof rec.path === "string" ||
      typeof rec.AbsolutePath === "string";
    if (
      hasPath &&
      (typeof rec.Content === "string" ||
        typeof rec.content === "string" ||
        typeof rec.CodeContent === "string")
    ) {
      return "write_file";
    }
    if (typeof rec.Url === "string" || typeof rec.url === "string") {
      return "web_fetch";
    }
    if (
      typeof rec.Query === "string" ||
      typeof rec.query === "string" ||
      typeof rec.Pattern === "string" ||
      typeof rec.pattern === "string"
    ) {
      const hasSearchPath =
        typeof rec.SearchPath === "string" ||
        typeof rec.Directory === "string" ||
        typeof rec.path === "string" ||
        typeof rec.Path === "string";
      return (typeof rec.Query === "string" || typeof rec.query === "string") && !hasSearchPath
        ? "web_search"
        : "search";
    }
    if (hasPath) {
      return kind === "edit" ? "edit_file" : "read_file";
    }
  }

  if (kind === "execute") return "run_command";
  if (kind === "edit") return "edit_file";
  if (kind === "read" || rawTitle.startsWith("File ")) return "read_file";
  if (kind === "fetch") return "web_fetch";
  if (kind === "search") return "search";

  return rawTitle;
}

export function formatAcpPermissionSummary(toolCall: Record<string, unknown>): {
  toolName: string;
  summary: string;
} {
  const rawInput = toolCall.rawInput;
  const rec =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : null;
  const title = typeof toolCall.title === "string" ? toolCall.title.trim() : "";
  const toolSummary =
    rec && typeof rec.toolSummary === "string" && rec.toolSummary.trim()
      ? rec.toolSummary.trim()
      : rec && typeof rec.summary === "string" && rec.summary.trim()
        ? rec.summary.trim()
        : "";

  if (rec) {
    const cmd =
      typeof rec.CommandLine === "string"
        ? rec.CommandLine
        : typeof rec.command === "string"
          ? rec.command
          : typeof rec.cmd === "string"
            ? rec.cmd
            : null;
    if (cmd) {
      return {
        toolName: toolSummary || "run_command",
        summary: cmd.slice(0, 600),
      };
    }

    const filePath =
      typeof rec.Path === "string"
        ? rec.Path
        : typeof rec.TargetFile === "string"
          ? rec.TargetFile
          : typeof rec.file_path === "string"
            ? rec.file_path
            : typeof rec.path === "string"
              ? rec.path
              : typeof rec.AbsolutePath === "string"
                ? rec.AbsolutePath
                : null;
    if (filePath) {
      return {
        toolName: toolSummary || title || "file",
        summary: filePath.slice(0, 600),
      };
    }
  }

  const fallbackName = String(toolCall.title ?? toolCall.kind ?? "agy_tool");
  const rawSummary =
    rawInput !== undefined ? JSON.stringify(rawInput) : JSON.stringify(toolCall);
  return {
    toolName: toolSummary || fallbackName,
    summary: rawSummary.slice(0, 600),
  };
}

export function normalizePermissionOptions(raw: unknown): PermissionOption[] {
  if (!Array.isArray(raw)) {
    return [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ];
  }
  const out: PermissionOption[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const optionId = typeof rec.optionId === "string" ? rec.optionId : "";
    if (!optionId) continue;
    const kind = typeof rec.kind === "string" ? rec.kind : optionId;
    const name =
      typeof rec.name === "string" && rec.name.trim()
        ? rec.name.trim()
        : kind === "allow_always"
          ? "Always allow"
          : kind === "allow_once"
            ? "Allow once"
            : kind === "reject_always"
              ? "Always deny"
              : kind === "reject_once"
                ? "Deny"
                : optionId;
    out.push({ optionId, name, kind });
  }
  if (out.length === 0) {
    return [
      { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject_once", name: "Deny", kind: "reject_once" },
    ];
  }
  return out;
}

export function normalizeAvailableCommands(raw: unknown): AgyAvailableCommand[] {
  if (!Array.isArray(raw)) return [];
  const out: AgyAvailableCommand[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.name !== "string" || !rec.name.trim()) continue;
    const input = rec.input as { hint?: string } | undefined;
    out.push({
      name: rec.name.trim(),
      description: typeof rec.description === "string" ? rec.description : undefined,
      inputHint: typeof input?.hint === "string" ? input.hint : undefined,
    });
  }
  return out;
}

export function parseElicitationFields(schema: unknown): AgyElicitationField[] {
  if (!schema || typeof schema !== "object") return [];
  const rec = schema as Record<string, unknown>;
  const props = rec.properties;
  if (!props || typeof props !== "object") return [];
  const requiredSet = new Set(
    Array.isArray(rec.required) ? rec.required.filter((r): r is string => typeof r === "string") : [],
  );
  const fields: AgyElicitationField[] = [];
  for (const [name, propVal] of Object.entries(props as Record<string, unknown>)) {
    if (!propVal || typeof propVal !== "object") continue;
    const p = propVal as Record<string, unknown>;
    const enumValues = Array.isArray(p.enum)
      ? p.enum.filter((v): v is string => typeof v === "string")
      : undefined;
    const rawType = typeof p.type === "string" ? p.type : "string";
    const fieldType: AgyElicitationField["type"] =
      enumValues && enumValues.length > 0
        ? "enum"
        : rawType === "boolean"
          ? "boolean"
          : rawType === "number" || rawType === "integer"
            ? "number"
            : "string";
    const defaultValue =
      typeof p.default === "string" ||
      typeof p.default === "number" ||
      typeof p.default === "boolean"
        ? p.default
        : undefined;
    fields.push({
      name,
      title: typeof p.title === "string" ? p.title : undefined,
      description: typeof p.description === "string" ? p.description : undefined,
      type: fieldType,
      required: requiredSet.has(name),
      enumValues,
      defaultValue,
    });
  }
  return fields;
}

export function classifyArtifactPath(filePath: string): AgyNativeArtifact["kind"] | null {
  const norm = filePath.replace(/\\/g, "/");
  const base = path.posix.basename(norm).toLowerCase();
  const isBrainArtifact =
    norm.includes("/.gemini/antigravity-cli/brain/") ||
    norm.includes("/.gemini/jetski/brain/") ||
    norm.includes("/.gemini/antigravity/brain/");

  if (base === "implementation_plan.md" || base.includes("plan.md")) return "plan";
  if (base === "walkthrough.md") return "walkthrough";
  if (isBrainArtifact) {
    if (base.endsWith(".html") || base.endsWith(".htm")) return "html";
    if (/\.(png|jpe?g|webp|gif|svg)$/i.test(base)) return "image";
    if (base.endsWith(".md") || base.endsWith(".markdown")) return "markdown";
    // Ignore internal system_generated logs/transcripts
    if (norm.includes("/.system_generated/")) return null;
    return "file";
  }
  return null;
}

export function extractArtifactPathsFromTool(
  toolName: string,
  rawInput: unknown,
  locations: unknown,
): string[] {
  const paths = new Set<string>();
  const addIfArtifact = (candidate: unknown) => {
    if (typeof candidate !== "string" || !candidate.trim()) return;
    if (classifyArtifactPath(candidate.trim())) {
      paths.add(candidate.trim());
    }
  };

  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    addIfArtifact(rec.TargetFile);
    addIfArtifact(rec.target_file);
    addIfArtifact(rec.file_path);
    addIfArtifact(rec.path);
    addIfArtifact(rec.AbsolutePath);
  }
  if (Array.isArray(locations)) {
    for (const loc of locations) {
      if (loc && typeof loc === "object") {
        addIfArtifact((loc as Record<string, unknown>).path);
      }
    }
  }
  // `generate_image` may output path in rawInput/name; handled when output arrives too
  void toolName;
  return [...paths];
}

export function isSubagentToolName(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  return (
    lower.includes("invoke_subagent") ||
    lower.includes("start_subagent") ||
    lower.startsWith("subagent:") ||
    lower === "subagent" ||
    lower === "agent"
  );
}

export function isScheduleToolName(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  return lower === "schedule" || lower.includes("schedule_task") || lower.includes("timer");
}

export function isCommandToolName(toolName: string): boolean {
  const lower = toolName.toLowerCase();
  return (
    lower === "run_command" ||
    lower === "bash" ||
    lower === "shell" ||
    lower === "terminal" ||
    lower.includes("run_background")
  );
}

export function extractBackgroundTaskId(outputText: string): string | null {
  const m =
    /background task(?:\s+with)?\s+task\s+id[:\s]+([A-Za-z0-9_./:-]+)/i.exec(outputText) ??
    /task[_\s-]?id[:\s="']+([A-Za-z0-9_./:-]+task-\d+)/i.exec(outputText);
  return m?.[1] ?? null;
}

/**
 * Strict Thin Client prompt builder:
 * Sends ONLY the human-typed prompt plus any explicit user attachments
 * (uploaded images as ACP `image` content blocks, user-selected workspace context).
 * Never injects system instructions, tool schemas, or replayed history.
 */
export function buildThinClientPromptBlocks(
  prompt: string,
  attachedContext?: AttachedContext[],
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [];

  if (attachedContext && attachedContext.length > 0) {
    for (const ctx of attachedContext) {
      if (ctx.kind === "upload" && ctx.mimeType?.startsWith("image/") && ctx.path) {
        try {
          if (fs.existsSync(ctx.path)) {
            const buf = fs.readFileSync(ctx.path);
            blocks.push({
              type: "image",
              mimeType: ctx.mimeType,
              data: buf.toString("base64"),
            });
            continue;
          }
        } catch {
          // fall through to text mention if unreadable
        }
      }
      if (ctx.kind === "workspace" && ctx.selection) {
        const header = ctx.startLine && ctx.endLine
          ? `${ctx.path}:${ctx.startLine}-${ctx.endLine}`
          : ctx.path;
        blocks.push({
          type: "text",
          text: `Attached context (${header}):\n\`\`\`\n${ctx.selection}\n\`\`\``,
        });
      } else if (ctx.kind === "upload" && ctx.name && !ctx.mimeType?.startsWith("image/")) {
        try {
          if (ctx.path && fs.existsSync(ctx.path)) {
            const stat = fs.statSync(ctx.path);
            if (stat.size <= 256 * 1024) {
              const rawText = fs.readFileSync(ctx.path, "utf8");
              blocks.push({
                type: "text",
                text: `Attached file (${ctx.name}):\n\`\`\`\n${rawText}\n\`\`\``,
              });
              continue;
            }
          }
        } catch {
          // ignore
        }
      }
    }
  }

  const trimmed = prompt.trim();
  if (trimmed.length > 0 || blocks.length === 0) {
    blocks.push({ type: "text", text: prompt });
  }

  return blocks;
}

export function formatAcpToolOutput(rawOutput: unknown, content: unknown): string {
  if (typeof rawOutput === "string") return rawOutput.slice(0, 12_000);
  if (rawOutput !== undefined && rawOutput !== null) {
    try {
      return JSON.stringify(rawOutput, null, 2).slice(0, 12_000);
    } catch {
      return String(rawOutput).slice(0, 12_000);
    }
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      if (rec.type === "diff" && typeof rec.path === "string") {
        parts.push(`Diff: ${rec.path}`);
      } else if (rec.type === "content" && rec.content && typeof rec.content === "object") {
        const inner = rec.content as Record<string, unknown>;
        if (typeof inner.text === "string") parts.push(inner.text);
      } else if (typeof rec.text === "string") {
        parts.push(rec.text);
      }
    }
    if (parts.length > 0) return parts.join("\n").slice(0, 12_000);
  }
  if (content !== undefined && content !== null) {
    try {
      return JSON.stringify(content).slice(0, 12_000);
    } catch {
      return String(content).slice(0, 12_000);
    }
  }
  return "";
}
