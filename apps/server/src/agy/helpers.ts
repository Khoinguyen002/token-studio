import fs from "node:fs";
import path from "node:path";
import type {
  AcpConfigOption,
  AcpConfigSelectOption,
  AgyAvailableCommand,
  AgyElicitationField,
  AgyNativeArtifact,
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
 * Map Token Studio's permissionMode into Antigravity ACP's safe native session mode
 * (never passes `--dangerously-skip-permissions`).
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
  if (permissionMode === "acceptEdits" || permissionMode === "dontAsk") {
    return matchBy([/^auto.?edit/i, /accept.?edit/i, /^code$/i, /^default$/i]);
  }
  // Never elevate to yolo/bypass on personal subscription thin client — prefer safe default/ask first
  return matchBy([/^default$/i, /^ask$/i, /^auto.?edit/i, /accept.?edit/i]);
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
