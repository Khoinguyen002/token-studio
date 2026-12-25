import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isBlockedMusePath, redactMuseText } from "../agent/muse-guard.js";
import type { StoredConfig } from "../config.js";
import { redactString, type RedactContext } from "../logging/redact.js";
import { isLikelyBinaryBuffer, resolveNodeScopedPath } from "../nodes/paths.js";
import {
  discoverExtensionsWithMeta,
  isSkillsMcpEnabled,
  parseRuleFrontmatter,
  parseSkillFrontmatter,
  readLocalUtf8TextConfined,
  type DiscoveredRuleWithMeta,
  type DiscoveredSkillWithMeta,
  type OwnedExtensionEntryMeta,
  type RemoteSkillFsClient,
  type SkillProjectTarget,
} from "./manager.js";

export const STUDIO_SKILLS_TOOL_NAMES = [
  "skill_list",
  "skill_read",
  "skill_read_file",
] as const;

export type StudioSkillsToolName = (typeof STUDIO_SKILLS_TOOL_NAMES)[number];

const MAX_SUPPORTING_FILE_BYTES = 256_000;
const MAX_SUPPORTING_FILES_RETURNED = 100;
const MAX_SUPPORTING_VISITED = 500;
const MAX_SUPPORTING_DEPTH = 4;
const MAX_READ_LINES = 800;
const DEFAULT_MAX_CHARS = 24_000;
const MIN_MAX_CHARS = 500;
const MAX_MAX_CHARS = 40_000;
const REMOTE_SUPPORTING_TIMEOUT_MS = 10_000;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export const SKILL_LIST_ARGS_SCHEMA = z
  .object({
    kind: z.enum(["all", "skills", "rules"]).optional().default("all"),
    source: z.enum(["all", "project", "global", "builtin"]).optional().default("all"),
    query: z.string().trim().max(120).optional(),
  })
  .strict();

export const SKILL_READ_ARGS_SCHEMA = z
  .object({
    name: z.string().trim().min(1).max(160),
    kind: z.enum(["skill", "rule"]).optional().default("skill"),
    offset: z.number().int().min(0).optional().default(0),
    maxChars: z
      .number()
      .int()
      .transform((n) => Math.min(MAX_MAX_CHARS, Math.max(MIN_MAX_CHARS, n)))
      .optional()
      .default(DEFAULT_MAX_CHARS),
  })
  .strict();

// L2: Do NOT trim `path` before validation so trailing/leading whitespace is rejected explicitly.
export const SKILL_READ_FILE_ARGS_SCHEMA = z
  .object({
    name: z.string().trim().min(1).max(160),
    path: z.string().min(1).max(512),
    kind: z.enum(["skill", "rule"]).optional().default("skill"),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    offset: z.number().int().min(0).optional(),
    maxChars: z
      .number()
      .int()
      .transform((n) => Math.min(MAX_MAX_CHARS, Math.max(MIN_MAX_CHARS, n)))
      .optional()
      .default(DEFAULT_MAX_CHARS),
  })
  .strict()
  .superRefine((val, ctx) => {
    const hasLines = val.startLine !== undefined || val.endLine !== undefined;
    if (hasLines && val.offset !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Pass either startLine/endLine OR offset, not both.",
      });
    }
    if (val.startLine !== undefined && val.endLine !== undefined && val.endLine < val.startLine) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "endLine must be >= startLine.",
      });
    }
  });

const LEASE_TOKEN_PROP = {
  type: "string",
  description: "Required per-turn leaseToken supplied in the prompt header.",
} as const;

export function getSkillsToolDefinitions(opts?: { withLeaseToken?: boolean }) {
  const wrap = (schema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: readonly string[];
    additionalProperties: false;
  }) =>
    opts?.withLeaseToken
      ? {
          type: "object" as const,
          properties: { leaseToken: LEASE_TOKEN_PROP, ...schema.properties },
          required: ["leaseToken", ...(schema.required ?? [])],
          additionalProperties: false as const,
        }
      : schema;

  return [
    {
      name: "skill_list",
      description:
        "List enabled K Studio skills (global, built-in, project) and on-demand rules without exposing Hub filesystem paths.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: wrap({
        type: "object",
        properties: {
          kind: { type: "string", enum: ["all", "skills", "rules"] },
          source: { type: "string", enum: ["all", "project", "global", "builtin"] },
          query: { type: "string", maxLength: 120 },
        },
        additionalProperties: false,
      }),
    },
    {
      name: "skill_read",
      description:
        "Read an enabled skill or on-demand rule (SKILL.md / RULE.md) by name or alias (leading `/` optional) plus its supportingFiles list for directory-owned entries.",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: wrap({
        type: "object",
        properties: {
          name: { type: "string", minLength: 1, maxLength: 160 },
          kind: { type: "string", enum: ["skill", "rule"] },
          offset: { type: "integer", minimum: 0 },
          maxChars: { type: "integer", minimum: MIN_MAX_CHARS, maximum: MAX_MAX_CHARS },
        },
        required: ["name"],
        additionalProperties: false,
      }),
    },
    {
      name: "skill_read_file",
      description:
        "Read a text supporting file (e.g. references/guide.md) strictly inside a directory-owned skill or rule. Pass either startLine/endLine OR offset (not both).",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: wrap({
        type: "object",
        properties: {
          name: { type: "string", minLength: 1, maxLength: 160 },
          path: { type: "string", minLength: 1, maxLength: 512 },
          kind: { type: "string", enum: ["skill", "rule"] },
          startLine: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 },
          offset: { type: "integer", minimum: 0 },
          maxChars: { type: "integer", minimum: MIN_MAX_CHARS, maximum: MAX_MAX_CHARS },
        },
        required: ["name", "path"],
        additionalProperties: false,
      }),
    },
  ];
}

export interface SkillsAccessContext {
  projectTarget?: SkillProjectTarget;
  stored: StoredConfig;
  sfClient?: RemoteSkillFsClient;
  redactContext?: RedactContext;
  strictMuseRedaction?: boolean;
  widgetsAvailable: boolean;
  todosAvailable: boolean;
  signal?: AbortSignal;
}

export type SkillsAccessResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; error: string };

function redactText(text: string, ctx: SkillsAccessContext): string {
  if (!text) return "";
  if (ctx.strictMuseRedaction) {
    return redactMuseText(text, ctx.redactContext).text;
  }
  return redactString(text, ctx.redactContext);
}

// M5: Map errors to fixed safe categories so raw/Unicode/space/single-segment paths never leak.
function toPublicSafeError(raw: string): string {
  const s = raw.toLowerCase();
  if (s.includes("does not support scoped")) {
    return "Remote node sf agent does not support scoped reads yet (update sf agent).";
  }
  if (s.includes("aborted")) return "Aborted";
  if (s.includes("timed out") || s.includes("timeout")) return "Operation timed out.";
  if (s.includes("symlink") || s.includes("eloop")) {
    return "Symlink rejected inside allowed root.";
  }
  if (s.includes("permission denied") || s.includes("eacces") || s.includes("eperm")) {
    return "Permission denied.";
  }
  if (s.includes("not found") || s.includes("enoent") || s.includes("no such file")) {
    return "File not found.";
  }
  if (s.includes("escapes") || s.includes("outside")) {
    return "Path escapes allowed root.";
  }
  if (s.includes("not a directory") || s.includes("enotdir")) {
    return "Parent path is not a directory.";
  }
  if (s.includes("is a directory") || s.includes("eisdir")) {
    return "Target is a directory.";
  }
  if (s.includes("limit exceeded") || s.includes("capped")) {
    return "Directory scan incomplete; refusing operation.";
  }
  if (s.includes("exceeds") || s.includes("too large")) {
    return "File exceeds maximum allowed size.";
  }
  if (s.includes("binary") || s.includes("utf-8") || s.includes("utf8")) {
    return "Binary or invalid UTF-8 file rejected.";
  }
  if (s.includes("too many open files") || s.includes("emfile") || s.includes("enfile")) {
    return "Too many open files.";
  }
  if (s.includes("changed while opening")) {
    return "File changed while opening.";
  }
  if (s.includes("sensitive") || s.includes("blocked")) {
    return "Access to sensitive file path is blocked.";
  }
  if (s.includes("truncated") || s.includes("incomplete")) {
    return "Directory scan incomplete; refusing operation.";
  }
  if (s.includes("invalid") || s.includes("relative path")) {
    return "Invalid path.";
  }
  if (s.includes("client unavailable")) {
    return "Remote node client unavailable.";
  }
  if (s.includes("directory unavailable") || s.includes("root unavailable")) {
    return "Skill or project directory unavailable.";
  }
  if (s.includes("ownership") || s.includes("separate skill")) {
    return "Access denied: entry ownership verification failed.";
  }
  if (s.includes("file handle")) {
    return "Failed to verify file handle containment.";
  }
  return "Operation failed (fail-closed).";
}

function decodeStrictUtf8(buf: Buffer): string | null {
  if (isLikelyBinaryBuffer(buf)) return null;
  try {
    return STRICT_UTF8_DECODER.decode(buf);
  } catch {
    return null;
  }
}

function normalizeLookupToken(raw: string): string {
  return raw.trim().replace(/^\/+/, "").toLowerCase();
}

function isPathStrictlyInside(realRoot: string, candidate: string): boolean {
  const rel = path.relative(realRoot, candidate);
  return Boolean(rel && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel));
}

function projectRelativePath(absOrRel: string, ctx: SkillsAccessContext): string {
  const norm = absOrRel.replace(/\\/g, "/");
  if (ctx.projectTarget?.kind === "local" && path.isAbsolute(absOrRel)) {
    try {
      const realWorkDir = fs.realpathSync(ctx.projectTarget.workDir);
      const rel = path.relative(realWorkDir, absOrRel).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
    } catch {
      // fall through
    }
    const marker = norm.toLowerCase().indexOf("/.agents/");
    if (marker !== -1) return norm.slice(marker + 1);
    return path.basename(absOrRel);
  }
  return norm;
}

function logicalLocation(
  entry: { source: "builtin" | "global" | "project"; name: string; filePath: string },
  kind: "skill" | "rule",
  ctx: SkillsAccessContext,
): string {
  if (entry.source === "builtin") return `builtin://${kind}s/${redactText(entry.name, ctx)}`;
  if (entry.source === "global") return `global:${redactText(entry.name, ctx)}`;
  return redactText(projectRelativePath(entry.filePath, ctx), ctx);
}

// H5: Redact FULL raw content BEFORE re-parsing description, normalizing whitespace, and truncating.
function getSanitizedEntryMeta(
  entry: DiscoveredSkillWithMeta | DiscoveredRuleWithMeta,
  kind: "skill" | "rule",
  ctx: SkillsAccessContext,
): {
  redactedFull: string;
  safeName: string;
  safeLocation: string;
  safeDescription: string;
  safeAliases?: string[];
  safeSlashCommand?: string;
} {
  const redactedFull = redactText(entry.rawContent, ctx);
  const parsedDesc = redactedFull
    ? kind === "skill"
      ? parseSkillFrontmatter(redactedFull, entry.name).description
      : parseRuleFrontmatter(redactedFull, entry.name).description
    : "";
  const rawDesc = parsedDesc.trim() || redactText(entry.description, ctx);
  const safeDescription = redactText(rawDesc, ctx).replace(/\s+/g, " ").trim().slice(0, 300);
  const safeName = redactText(entry.name, ctx);
  const safeLocation = logicalLocation(entry, kind, ctx);
  if (kind === "skill") {
    const s = entry as DiscoveredSkillWithMeta;
    const safeAliases =
      s.aliases && s.aliases.length > 0 ? s.aliases.map((a) => redactText(a, ctx)) : undefined;
    return {
      redactedFull,
      safeName,
      safeLocation,
      safeDescription,
      safeAliases,
      safeSlashCommand: `/${safeName}`,
    };
  }
  return {
    redactedFull,
    safeName,
    safeLocation,
    safeDescription,
  };
}

function isIgnoredSupportSegment(seg: string): boolean {
  return (
    !seg ||
    seg === "." ||
    seg === ".." ||
    seg.startsWith(".") ||
    seg === "node_modules" ||
    seg === "__pycache__" ||
    seg === "dist"
  );
}

function normalizeRelPosix(rel: string): string | null {
  if (typeof rel !== "string" || !rel || /[\x00-\x1f\x7f]/.test(rel)) return null;
  // L2: Reject leading/trailing whitespace before segment validation.
  if (rel !== rel.trim()) return null;
  if (rel.startsWith("/") || rel.startsWith("\\") || /^[A-Za-z]:/.test(rel)) return null;
  const normalized = rel.replace(/\\/g, "/");
  const segs = normalized.split("/");
  for (const seg of segs) {
    if (!seg || seg === "." || seg === ".." || seg.includes(":") || /[.\s]$/.test(seg)) {
      return null;
    }
  }
  return segs.join("/");
}

function isRuleAllowedInContext(rule: DiscoveredRuleWithMeta, ctx: SkillsAccessContext): boolean {
  if (!rule.enabled) return false;
  if (rule.name === "quick-reply-options" && !ctx.widgetsAvailable) return false;
  if (rule.name === "todo-checklist" && !ctx.todosAvailable) return false;
  return true;
}

function entryMainPathKey(entry: { source: string; filePath: string }): string {
  return `${entry.source}\0${entry.filePath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()}`;
}

function entryDirKey(entry: { source: string; dirPath: string }): string {
  return `${entry.source}\0${entry.dirPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()}`;
}

function isRemoteProject(entry: { source: string }, ctx: SkillsAccessContext): boolean {
  return entry.source === "project" && ctx.projectTarget?.kind === "remote";
}

function candidateBelongsToOtherEntry(
  owner: {
    kind: "skill" | "rule";
    name: string;
    source: "builtin" | "global" | "project";
    dirPath: string;
    filePath: string;
    realSkillRoot?: string;
  },
  relFromOwner: string,
  allOwnedEntries: OwnedExtensionEntryMeta[],
  isRemote: boolean,
): boolean {
  const ownerNormDir = owner.dirPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const candidateLogical = `${ownerNormDir}/${relFromOwner}`.replace(/\\/g, "/").toLowerCase();
  const candidateReal =
    !isRemote && owner.realSkillRoot
      ? path.resolve(owner.realSkillRoot, ...relFromOwner.split("/")).toLowerCase()
      : null;

  for (const other of allOwnedEntries) {
    if (other.source !== owner.source) continue;
    if (entryMainPathKey(other) === entryMainPathKey(owner)) {
      continue;
    }

    const otherFileNorm = other.filePath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (candidateLogical === otherFileNorm) return true;
    if (other.isDirectoryOwned) {
      const otherDirNorm = other.dirPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      const ownerDirLower = ownerNormDir.toLowerCase();
      const otherIsNestedOrSameDir =
        otherDirNorm === ownerDirLower || otherDirNorm.startsWith(`${ownerDirLower}/`);
      if (
        otherDirNorm &&
        otherIsNestedOrSameDir &&
        candidateLogical.startsWith(`${otherDirNorm}/`) &&
        (otherDirNorm !== ownerDirLower || entryMainPathKey(other) !== entryMainPathKey(owner))
      ) {
        return true;
      }
    }

    if (candidateReal && other.realSkillRoot) {
      const otherRealLower = path.resolve(other.realSkillRoot).toLowerCase();
      const ownerRealLower = owner.realSkillRoot ? path.resolve(owner.realSkillRoot).toLowerCase() : "";
      const otherRealNested =
        ownerRealLower !== "" && otherRealLower.startsWith(`${ownerRealLower}${path.sep}`);
      if (
        otherRealNested &&
        (candidateReal === otherRealLower || candidateReal.startsWith(`${otherRealLower}${path.sep}`))
      ) {
        return true;
      }
    }
  }
  return false;
}

function verifyLocalProjectSkillBoundary(
  owner: { source: "builtin" | "global" | "project"; dirPath: string; projectWorkDir?: string },
  ctx: SkillsAccessContext,
): { ok: true; realProjectRoot: string; relDirFromProject: string; realSkillDir: string } | { ok: false; error: string } {
  const workDir = owner.projectWorkDir || (ctx.projectTarget?.kind === "local" ? ctx.projectTarget.workDir : "");
  if (!workDir) return { ok: false, error: "Project root directory unavailable." };
  let realProjectRoot: string;
  try {
    realProjectRoot = fs.realpathSync(workDir);
    if (!fs.statSync(realProjectRoot).isDirectory()) {
      return { ok: false, error: "Project root directory unavailable." };
    }
  } catch {
    return { ok: false, error: "Project root directory unavailable." };
  }
  const relDir = path.relative(realProjectRoot, owner.dirPath).replace(/\\/g, "/");
  const cleanRelDir = normalizeRelPosix(relDir);
  if (!cleanRelDir) {
    return { ok: false, error: "Skill directory escapes project root." };
  }
  // Walk every segment from realProjectRoot rejecting any symlink (H3).
  let cur = realProjectRoot;
  for (const seg of cleanRelDir.split("/")) {
    const next = path.join(cur, seg);
    if (!isPathStrictlyInside(realProjectRoot, next)) {
      return { ok: false, error: "Skill directory escapes project root." };
    }
    try {
      const lst = fs.lstatSync(next);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        return { ok: false, error: "Symlink or non-directory rejected in project skill path." };
      }
    } catch {
      return { ok: false, error: "Skill directory unavailable." };
    }
    cur = next;
  }
  return { ok: true, realProjectRoot, relDirFromProject: cleanRelDir, realSkillDir: cur };
}

function listLocalSupportingFiles(
  owner: {
    kind: "skill" | "rule";
    name: string;
    source: "builtin" | "global" | "project";
    dirPath: string;
    filePath: string;
    realSkillRoot?: string;
    projectWorkDir?: string;
    isDirectoryOwned?: boolean;
  },
  allOwnedEntries: OwnedExtensionEntryMeta[],
  ctx: SkillsAccessContext,
): { ok: true; files: string[]; truncated: boolean } | { ok: false; error: string } {
  if (!owner.isDirectoryOwned || !owner.realSkillRoot) {
    return { ok: true, files: [], truncated: false };
  }
  let canonicalRoot: string;
  let realProjectRoot: string | undefined;
  if (owner.source === "project") {
    const boundary = verifyLocalProjectSkillBoundary(owner, ctx);
    if (!boundary.ok) return boundary;
    canonicalRoot = boundary.realSkillDir;
    realProjectRoot = boundary.realProjectRoot;
  } else {
    // H3: Pin the exact canonical root resolved at discovery; never adopt a symlink replacement target.
    const expectedRoot = owner.realSkillRoot;
    try {
      const lst = fs.lstatSync(expectedRoot);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        return { ok: false, error: "Skill root directory changed or is a symlink." };
      }
      if (fs.realpathSync(expectedRoot) !== expectedRoot) {
        return { ok: false, error: "Skill root directory canonical path drifted." };
      }
      canonicalRoot = expectedRoot;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") {
        return { ok: true, files: [], truncated: false };
      }
      return { ok: false, error: "Skill root directory unavailable." };
    }
  }

  const isIgnorableWalkErr = (err: unknown): boolean => {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR";
  };

  const mainBaseLower = path.basename(owner.filePath).toLowerCase();
  const files: string[] = [];
  let visited = 0;
  let truncated = false;

  // M1 + H2 + H3: Bounded opendirSync/readSync loop with per-subdir canonical drift guard and I/O completeness tracking.
  const walk = (absDir: string, relPrefix: string, depth: number) => {
    if (depth > MAX_SUPPORTING_DEPTH || truncated) return;
    const expectedDir = relPrefix ? path.join(canonicalRoot, ...relPrefix.split("/")) : canonicalRoot;
    try {
      const actualReal = fs.realpathSync(absDir);
      if (
        actualReal !== expectedDir ||
        (relPrefix !== "" && !isPathStrictlyInside(canonicalRoot, actualReal)) ||
        (realProjectRoot && !isPathStrictlyInside(realProjectRoot, actualReal))
      ) {
        truncated = true;
        return;
      }
    } catch (err) {
      if (!isIgnorableWalkErr(err)) truncated = true;
      return;
    }
    let dir: fs.Dir;
    try {
      dir = fs.opendirSync(absDir);
    } catch (err) {
      if (!isIgnorableWalkErr(err)) truncated = true;
      return;
    }
    const subdirs: Array<{ fullPath: string; relPath: string }> = [];
    try {
      while (!truncated) {
        if (ctx.signal?.aborted) {
          truncated = true;
          return;
        }
        let ent: fs.Dirent | null;
        try {
          ent = dir.readSync();
        } catch (err) {
          if (!isIgnorableWalkErr(err)) truncated = true;
          break;
        }
        if (!ent) break;
        visited += 1;
        if (visited > MAX_SUPPORTING_VISITED) {
          truncated = true;
          break;
        }
        const name = ent.name;
        if (isIgnoredSupportSegment(name)) continue;
        const relPath = relPrefix ? `${relPrefix}/${name}` : name;
        if (relPath.split("/").some((s) => s.includes(":") || /[.\s]$/.test(s))) continue;
        const fullPath = path.join(absDir, name);
        let lstat: fs.Stats;
        try {
          lstat = fs.lstatSync(fullPath);
        } catch (err) {
          if (!isIgnorableWalkErr(err)) truncated = true;
          continue;
        }
        // Reject all symlinks inside skill dir
        if (lstat.isSymbolicLink()) continue;
        if (lstat.isDirectory()) {
          // Skip nested subtrees belonging to another skill/rule entry
          if (
            allOwnedEntries.some(
              (o) =>
                o.source === owner.source &&
                o.isDirectoryOwned &&
                entryDirKey(o) !== entryDirKey(owner) &&
                o.dirPath.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() ===
                  `${owner.dirPath.replace(/\\/g, "/").replace(/\/+$/, "")}/${relPath}`.toLowerCase(),
            )
          ) {
            continue;
          }
          subdirs.push({ fullPath, relPath });
        } else if (lstat.isFile()) {
          if (!relPrefix && name.toLowerCase() === mainBaseLower) continue;
          if (isBlockedMusePath(relPath)) continue;
          const projRel =
            owner.source === "project"
              ? `${projectRelativePath(owner.dirPath, ctx).replace(/\/+$/, "")}/${relPath}`
              : relPath;
          if (owner.source === "project" && isBlockedMusePath(projRel)) continue;
          if (candidateBelongsToOtherEntry(owner, relPath, allOwnedEntries, false)) continue;
          if (files.length >= MAX_SUPPORTING_FILES_RETURNED) {
            truncated = true;
            break;
          }
          files.push(redactText(relPath, ctx));
        }
      }
    } finally {
      try {
        dir.closeSync();
      } catch {
        // ignore close error
      }
    }
    for (const sub of subdirs) {
      if (truncated || ctx.signal?.aborted) break;
      walk(sub.fullPath, sub.relPath, depth + 1);
    }
  };

  walk(canonicalRoot, "", 1);
  files.sort((a, b) => a.localeCompare(b));
  return { ok: true, files, truncated };
}

async function listRemoteSupportingFiles(
  owner: {
    kind: "skill" | "rule";
    name: string;
    source: "builtin" | "global" | "project";
    dirPath: string;
    filePath: string;
    isDirectoryOwned?: boolean;
    scopedFsSupported?: boolean;
  },
  allOwnedEntries: OwnedExtensionEntryMeta[],
  ctx: SkillsAccessContext,
): Promise<{ ok: true; files: string[]; truncated: boolean } | { ok: false; error: string }> {
  if (!owner.isDirectoryOwned) return { ok: true, files: [], truncated: false };
  if (owner.scopedFsSupported === false) {
    return {
      ok: false,
      error: "Remote node sf agent does not support scoped reads yet (update sf agent).",
    };
  }
  const target = ctx.projectTarget;
  if (!target || target.kind !== "remote" || !ctx.sfClient) {
    return { ok: false, error: "Remote node client unavailable." };
  }
  // C1: Keep scope_root anchored strictly at the trusted PROJECT root.
  const projectScope = resolveNodeScopedPath(target.projectPath, "", true);
  if (!projectScope.ok) return { ok: false, error: projectScope.error };
  const scopeRoot = projectScope.nodePath || ".";
  const relDir = normalizeRelPosix(owner.dirPath);
  if (!relDir) return { ok: false, error: "Invalid skill directory path." };

  const signal = ctx.signal
    ? AbortSignal.any([ctx.signal, AbortSignal.timeout(REMOTE_SUPPORTING_TIMEOUT_MS)])
    : AbortSignal.timeout(REMOTE_SUPPORTING_TIMEOUT_MS);

  let treeRes;
  try {
    treeRes = await ctx.sfClient.fsRequest(
      target.nodeId,
      {
        op: "tree_scoped",
        scope_root: scopeRoot,
        path: relDir,
        max_depth: MAX_SUPPORTING_DEPTH,
        max_results: 200,
      },
      REMOTE_SUPPORTING_TIMEOUT_MS,
      signal,
    );
  } catch {
    return { ok: false, error: "Remote scoped tree request failed (fail-closed)." };
  }
  if (ctx.signal?.aborted) return { ok: false, error: "Aborted" };
  if (!treeRes.ok) {
    return {
      ok: false,
      error: toPublicSafeError(treeRes.error || "Remote scoped tree failed (fail-closed)."),
    };
  }

  const mainBaseLower = path.posix.basename(owner.filePath).toLowerCase();
  const files: string[] = [];
  let truncated = Boolean(treeRes.truncated);
  for (const e of treeRes.entries ?? []) {
    if (e.type !== "file") continue;
    const rel = normalizeRelPosix(e.path);
    if (!rel) continue;
    if (rel.split("/").some(isIgnoredSupportSegment)) continue;
    if (!rel.includes("/") && rel.toLowerCase() === mainBaseLower) continue;
    if (isBlockedMusePath(rel)) continue;
    if (isBlockedMusePath(`${relDir}/${rel}`)) continue;
    if (candidateBelongsToOtherEntry(owner, rel, allOwnedEntries, true)) continue;
    if (files.length >= MAX_SUPPORTING_FILES_RETURNED) {
      truncated = true;
      break;
    }
    files.push(redactText(rel, ctx));
  }
  files.sort((a, b) => a.localeCompare(b));
  return { ok: true, files, truncated };
}

// M9: Track exact line start/end offsets so line-mode truncation returns accurate endLine AND nextOffset.
function splitLinesWithOffsets(text: string): Array<{ line: string; start: number; end: number; nextStart: number }> {
  const out: Array<{ line: string; start: number; end: number; nextStart: number }> = [];
  let cursor = 0;
  while (cursor <= text.length) {
    const lf = text.indexOf("\n", cursor);
    if (lf === -1) {
      out.push({ line: text.slice(cursor), start: cursor, end: text.length, nextStart: text.length });
      break;
    }
    const lineEnd = lf > cursor && text[lf - 1] === "\r" ? lf - 1 : lf;
    out.push({ line: text.slice(cursor, lineEnd), start: cursor, end: lineEnd, nextStart: lf + 1 });
    cursor = lf + 1;
    if (cursor === text.length) {
      out.push({ line: "", start: cursor, end: cursor, nextStart: cursor });
      break;
    }
  }
  return out;
}

function sliceRedactedText(
  redactedFull: string,
  opts: { startLine?: number; endLine?: number; offset?: number; maxChars: number },
): Record<string, unknown> {
  const totalChars = redactedFull.length;
  if (opts.startLine !== undefined || opts.endLine !== undefined) {
    const lineInfos = splitLinesWithOffsets(redactedFull);
    const totalLines = lineInfos.length;
    const start = opts.startLine ?? 1;
    const requestedEnd = opts.endLine ?? Math.min(totalLines, start + MAX_READ_LINES - 1);
    const maxEnd = Math.min(totalLines, requestedEnd, start + MAX_READ_LINES - 1);

    const numbered: string[] = [];
    let usedChars = 0;
    let actualEndLine = start - 1;
    let truncated = maxEnd < totalLines;
    let nextOffset: number | null =
      maxEnd < totalLines && maxEnd >= 1 ? (lineInfos[maxEnd - 1]?.nextStart ?? null) : null;

    if (start <= maxEnd && start - 1 < totalLines) {
      for (let i = start; i <= maxEnd; i += 1) {
        const info = lineInfos[i - 1]!;
        const prefix = `${i}: `;
        const entry = `${prefix}${info.line}`;
        const addLen = numbered.length > 0 ? 1 + entry.length : entry.length;
        if (usedChars + addLen <= opts.maxChars) {
          numbered.push(entry);
          usedChars += addLen;
          actualEndLine = i;
        } else if (numbered.length === 0) {
          // First requested line itself exceeds maxChars: slice it and emit exact continuation offset.
          const slice = entry.slice(0, opts.maxChars);
          const bodyTaken = Math.max(0, slice.length - prefix.length);
          numbered.push(slice);
          actualEndLine = i;
          truncated = true;
          nextOffset = Math.min(totalChars, info.start + bodyTaken);
          break;
        } else {
          // Stop cleanly before this overflowing line and return exact offset of this unread line.
          truncated = true;
          nextOffset = info.start;
          break;
        }
      }
    }

    return {
      content: numbered.join("\n"),
      startLine: start,
      endLine: Math.max(start - 1, actualEndLine),
      totalLines,
      totalChars,
      truncated,
      ...(truncated && nextOffset !== null ? { nextOffset } : {}),
    };
  }

  const offset = Math.min(opts.offset ?? 0, totalChars);
  const content = redactedFull.slice(offset, offset + opts.maxChars);
  const nextOffset = offset + content.length < totalChars ? offset + content.length : null;
  return {
    content,
    offset,
    totalChars,
    truncated: nextOffset !== null,
    nextOffset,
  };
}

function findMatchingSkill(
  skills: DiscoveredSkillWithMeta[],
  tokenLower: string,
): DiscoveredSkillWithMeta | undefined {
  const enabled = skills.filter((s) => s.enabled);
  const exact = enabled.find((s) => s.name.toLowerCase() === tokenLower);
  if (exact) return exact;
  return enabled.find((s) => (s.aliases ?? []).some((a) => a.toLowerCase() === tokenLower));
}

function findMatchingRule(
  rules: DiscoveredRuleWithMeta[],
  tokenLower: string,
  ctx: SkillsAccessContext,
): DiscoveredRuleWithMeta | undefined {
  return rules.find((r) => isRuleAllowedInContext(r, ctx) && r.name.toLowerCase() === tokenLower);
}

export async function skillList(
  ctx: SkillsAccessContext,
  rawArgs: unknown,
): Promise<SkillsAccessResult> {
  if (!isSkillsMcpEnabled(ctx.stored)) {
    return { ok: false, error: "studio_skills is disabled in K Studio Settings." };
  }
  if (ctx.signal?.aborted) return { ok: false, error: "Aborted" };

  const parsed = SKILL_LIST_ARGS_SCHEMA.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    };
  }
  const { kind, source, query } = parsed.data;
  const qLower = query?.toLowerCase() ?? "";

  const discovered = await discoverExtensionsWithMeta(ctx.projectTarget, ctx.stored, {
    sfClient: ctx.sfClient,
    forceRefresh: false,
    signal: ctx.signal,
  });
  if (ctx.signal?.aborted) return { ok: false, error: "Aborted" };

  const items: Array<Record<string, unknown>> = [];
  if (kind === "all" || kind === "skills") {
    for (const s of discovered.skills) {
      if (!s.enabled) continue;
      if (source !== "all" && s.source !== source) continue;
      // H5: Sanitize metadata FIRST, then match query strictly against sanitized fields.
      const meta = getSanitizedEntryMeta(s, "skill", ctx);
      if (qLower) {
        const hay = `${meta.safeName} ${meta.safeDescription} ${(meta.safeAliases ?? []).join(" ")}`.toLowerCase();
        if (!hay.includes(qLower)) continue;
      }
      const entry: Record<string, unknown> = {
        name: meta.safeName,
        kind: "skill",
        source: s.source,
        location: meta.safeLocation,
        description: meta.safeDescription,
        hasSupportingFiles: Boolean(s.isDirectoryOwned),
        slashCommand: meta.safeSlashCommand,
      };
      if (meta.safeAliases && meta.safeAliases.length > 0) {
        entry.aliases = meta.safeAliases;
      }
      items.push(entry);
    }
  }
  if (kind === "all" || kind === "rules") {
    for (const r of discovered.rules) {
      if (!isRuleAllowedInContext(r, ctx)) continue;
      if (source !== "all" && r.source !== source) continue;
      const meta = getSanitizedEntryMeta(r, "rule", ctx);
      if (qLower) {
        const hay = `${meta.safeName} ${meta.safeDescription}`.toLowerCase();
        if (!hay.includes(qLower)) continue;
      }
      items.push({
        name: meta.safeName,
        kind: "rule",
        source: r.source,
        location: meta.safeLocation,
        description: meta.safeDescription,
        loadMode: r.loadMode,
        hasSupportingFiles: Boolean(r.isDirectoryOwned),
      });
    }
  }

  const payload: Record<string, unknown> = { items, total: items.length };
  if (discovered.projectSkillsError) {
    payload.projectDiscoveryError = toPublicSafeError(discovered.projectSkillsError);
  }
  return { ok: true, payload };
}

export async function skillRead(
  ctx: SkillsAccessContext,
  rawArgs: unknown,
): Promise<SkillsAccessResult> {
  if (!isSkillsMcpEnabled(ctx.stored)) {
    return { ok: false, error: "studio_skills is disabled in K Studio Settings." };
  }
  if (ctx.signal?.aborted) return { ok: false, error: "Aborted" };

  const parsed = SKILL_READ_ARGS_SCHEMA.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    };
  }
  const { name, kind, offset, maxChars } = parsed.data;
  const tokenLower = normalizeLookupToken(name);
  if (!tokenLower) return { ok: false, error: "Missing skill/rule name." };

  const discovered = await discoverExtensionsWithMeta(ctx.projectTarget, ctx.stored, {
    sfClient: ctx.sfClient,
    forceRefresh: false,
    signal: ctx.signal,
  });
  if (ctx.signal?.aborted) return { ok: false, error: "Aborted" };

  const projectErr = kind === "skill" ? discovered.projectSkillsError : discovered.projectRulesError;
  const entry =
    kind === "skill"
      ? findMatchingSkill(discovered.skills, tokenLower)
      : findMatchingRule(discovered.rules, tokenLower, ctx);

  if (!entry) {
    if (projectErr && ctx.projectTarget) {
      return {
        ok: false,
        error: `Project discovery failed (${toPublicSafeError(projectErr)}); cannot confirm whether "${redactText(name, ctx)}" exists in project.`,
      };
    }
    if (kind === "skill" && findMatchingRule(discovered.rules, tokenLower, ctx)) {
      return {
        ok: false,
        error: `Skill "${redactText(name, ctx)}" not found, but an enabled rule with that name exists. Retry with kind="rule".`,
      };
    }
    return { ok: false, error: `${kind === "skill" ? "Skill" : "Rule"} "${redactText(name, ctx)}" not found or disabled.` };
  }

  // M4 + MEDIUM-2: Refuse silently shadowing a potential project override when project discovery failed/incomplete/capped.
  const projectKindCapped =
    kind === "skill" ? discovered.projectSkillsCapped : discovered.projectRulesCapped;
  if (entry.source === "global" && (projectErr || discovered.projectDiscoveryIncomplete || projectKindCapped) && ctx.projectTarget) {
    return {
      ok: false,
      error: `Project discovery failed or incomplete (${toPublicSafeError(projectErr ?? (projectKindCapped ? "project candidate limit exceeded" : "truncated scan"))}); refusing to serve global ${kind} "${redactText(entry.name, ctx)}" that might be shadowed by a project override.`,
    };
  }

  // M4: Block sensitive project paths uniformly.
  if (entry.source === "project" && isBlockedMusePath(projectRelativePath(entry.filePath, ctx))) {
    return { ok: false, error: "Access to sensitive file path is blocked." };
  }

  // C1 + H1: Fail-closed for remote project entries when remote sf agent lacks scoped reads.
  if (isRemoteProject(entry, ctx) && entry.scopedFsSupported === false) {
    return {
      ok: false,
      error: `Remote node sf agent does not support scoped reads yet (update sf agent, or read ${logicalLocation(entry, kind, ctx)} via studio_node:node_read).`,
    };
  }

  let supportingFiles: string[] = [];
  let supportingFilesTruncated = false;
  if (entry.isDirectoryOwned) {
    // H2 + M2: Refuse supporting-file listing per source when that source's discovery is incomplete.
    if (entry.source === "project" && (discovered.projectDiscoveryIncomplete || projectErr)) {
      return {
        ok: false,
        error: "Project discovery incomplete; refusing supporting-file listing because entry ownership cannot be verified.",
      };
    }
    if (entry.source === "global" && discovered.globalDiscoveryIncomplete) {
      return {
        ok: false,
        error: "Global discovery incomplete; refusing supporting-file listing because entry ownership cannot be verified.",
      };
    }
    const ownedEntry = { ...entry, kind };
    if (isRemoteProject(entry, ctx)) {
      const supRes = await listRemoteSupportingFiles(ownedEntry, discovered.allOwnedEntries, ctx);
      if (supRes.ok) {
        supportingFiles = supRes.files;
        supportingFilesTruncated = supRes.truncated;
      } else {
        return { ok: false, error: toPublicSafeError(supRes.error) };
      }
    } else {
      const supRes = listLocalSupportingFiles(ownedEntry, discovered.allOwnedEntries, ctx);
      if (supRes.ok) {
        supportingFiles = supRes.files;
        supportingFilesTruncated = supRes.truncated;
      } else {
        return { ok: false, error: toPublicSafeError(supRes.error) };
      }
    }
  }
  if (ctx.signal?.aborted) return { ok: false, error: "Aborted" };

  // H3 + H5: Redact ENTIRE text before parsing description or slicing.
  const meta = getSanitizedEntryMeta(entry, kind, ctx);
  const sliced = sliceRedactedText(meta.redactedFull, { offset, maxChars });

  const payload: Record<string, unknown> = {
    name: meta.safeName,
    kind,
    source: entry.source,
    location: meta.safeLocation,
    description: meta.safeDescription,
    hasSupportingFiles: Boolean(entry.isDirectoryOwned),
    supportingFiles,
    supportingFilesTruncated,
    ...sliced,
  };
  if (kind === "rule") {
    payload.loadMode = (entry as DiscoveredRuleWithMeta).loadMode;
  } else {
    payload.slashCommand = meta.safeSlashCommand;
    if (meta.safeAliases && meta.safeAliases.length > 0) {
      payload.aliases = meta.safeAliases;
    }
  }
  return { ok: true, payload };
}

export async function skillReadFile(
  ctx: SkillsAccessContext,
  rawArgs: unknown,
): Promise<SkillsAccessResult> {
  if (!isSkillsMcpEnabled(ctx.stored)) {
    return { ok: false, error: "studio_skills is disabled in K Studio Settings." };
  }
  if (ctx.signal?.aborted) return { ok: false, error: "Aborted" };

  const parsed = SKILL_READ_FILE_ARGS_SCHEMA.safeParse(rawArgs ?? {});
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid arguments: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    };
  }
  const { name, path: rawRelPath, kind, startLine, endLine, offset, maxChars } = parsed.data;
  const tokenLower = normalizeLookupToken(name);
  if (!tokenLower) return { ok: false, error: "Missing skill/rule name." };

  const cleanRel = normalizeRelPosix(rawRelPath);
  if (!cleanRel) return { ok: false, error: "Invalid supporting file path." };
  if (cleanRel.split("/").some(isIgnoredSupportSegment)) {
    return { ok: false, error: "Supporting file path is ignored or sensitive." };
  }
  // H2 layer 1: logical relative path blocklist
  if (isBlockedMusePath(cleanRel)) {
    return { ok: false, error: "Access to sensitive file path is blocked." };
  }

  const discovered = await discoverExtensionsWithMeta(ctx.projectTarget, ctx.stored, {
    sfClient: ctx.sfClient,
    forceRefresh: false,
    signal: ctx.signal,
  });
  if (ctx.signal?.aborted) return { ok: false, error: "Aborted" };

  const projectErr = kind === "skill" ? discovered.projectSkillsError : discovered.projectRulesError;
  const entry =
    kind === "skill"
      ? findMatchingSkill(discovered.skills, tokenLower)
      : findMatchingRule(discovered.rules, tokenLower, ctx);

  if (!entry) {
    if (projectErr && ctx.projectTarget) {
      return {
        ok: false,
        error: `Project discovery failed (${toPublicSafeError(projectErr)}); cannot resolve "${redactText(name, ctx)}".`,
      };
    }
    return { ok: false, error: `${kind === "skill" ? "Skill" : "Rule"} "${redactText(name, ctx)}" not found or disabled.` };
  }

  const projectKindCapped =
    kind === "skill" ? discovered.projectSkillsCapped : discovered.projectRulesCapped;
  if (entry.source === "global" && (projectErr || discovered.projectDiscoveryIncomplete || projectKindCapped) && ctx.projectTarget) {
    return {
      ok: false,
      error: `Project discovery failed or incomplete (${toPublicSafeError(projectErr ?? (projectKindCapped ? "project candidate limit exceeded" : "truncated scan"))}); refusing to serve global ${kind} "${redactText(entry.name, ctx)}".`,
    };
  }

  if (!entry.isDirectoryOwned) {
    return {
      ok: false,
      error: `"${redactText(entry.name, ctx)}" is a flat/built-in ${kind} and has no supporting files directory.`,
    };
  }

  // H2 + M2: Refuse supporting-file reads per source when discovery is incomplete.
  if (entry.source === "project" && (discovered.projectDiscoveryIncomplete || projectErr)) {
    return {
      ok: false,
      error: "Project discovery incomplete; refusing supporting-file read because entry ownership cannot be verified.",
    };
  }
  if (entry.source === "global" && discovered.globalDiscoveryIncomplete) {
    return {
      ok: false,
      error: "Global discovery incomplete; refusing supporting-file read because entry ownership cannot be verified.",
    };
  }

  // H2 layer 2: project-relative path blocklist
  if (entry.source === "project") {
    const projectRel = `${projectRelativePath(entry.dirPath, ctx).replace(/\/+$/, "")}/${cleanRel}`;
    if (isBlockedMusePath(projectRel)) {
      return { ok: false, error: "Access to sensitive file path is blocked." };
    }
  }

  // H1: Ownership exclusion against ALL uncapped candidates BEFORE enabled filtering
  const remote = isRemoteProject(entry, ctx);
  if (
    candidateBelongsToOtherEntry({ ...entry, kind }, cleanRel, discovered.allOwnedEntries, remote)
  ) {
    return {
      ok: false,
      error: "Access denied: requested path belongs to a separate skill/rule entry.",
    };
  }

  let rawText: string;
  if (remote) {
    if (entry.scopedFsSupported === false) {
      return {
        ok: false,
        error: "Remote node sf agent does not support scoped reads yet (update sf agent).",
      };
    }
    const target = ctx.projectTarget!;
    if (target.kind !== "remote" || !ctx.sfClient) {
      return { ok: false, error: "Remote node client unavailable." };
    }
    // C1: Keep scope_root anchored strictly at the trusted PROJECT root.
    const projectScope = resolveNodeScopedPath(target.projectPath, "", true);
    if (!projectScope.ok) return { ok: false, error: toPublicSafeError(projectScope.error) };
    const scopeRoot = projectScope.nodePath || ".";
    const relDir = normalizeRelPosix(entry.dirPath);
    if (!relDir) return { ok: false, error: "Invalid skill directory path." };
    const relFromProject = `${relDir}/${cleanRel}`;
    if (isBlockedMusePath(relFromProject)) {
      return { ok: false, error: "Access to sensitive file path is blocked." };
    }

    const signal = ctx.signal
      ? AbortSignal.any([ctx.signal, AbortSignal.timeout(REMOTE_SUPPORTING_TIMEOUT_MS)])
      : AbortSignal.timeout(REMOTE_SUPPORTING_TIMEOUT_MS);

    let readRes;
    try {
      readRes = await ctx.sfClient.fsRequest(
        target.nodeId,
        {
          op: "read_scoped",
          scope_root: scopeRoot,
          path: relFromProject,
          max_bytes: MAX_SUPPORTING_FILE_BYTES,
        },
        REMOTE_SUPPORTING_TIMEOUT_MS,
        signal,
      );
    } catch {
      return { ok: false, error: "Remote scoped file read failed (fail-closed)." };
    }
    if (ctx.signal?.aborted) return { ok: false, error: "Aborted" };
    if (!readRes.ok) {
      return { ok: false, error: toPublicSafeError(readRes.error || "Scoped file read failed.") };
    }
    if (!readRes.content_b64) return { ok: false, error: "File is empty." };
    const buf = Buffer.from(readRes.content_b64, "base64");
    if (buf.length > MAX_SUPPORTING_FILE_BYTES) {
      return { ok: false, error: `File exceeds ${MAX_SUPPORTING_FILE_BYTES} bytes limit.` };
    }
    const decoded = decodeStrictUtf8(buf);
    if (decoded === null) return { ok: false, error: "Binary or invalid UTF-8 file rejected." };
    rawText = decoded;
  } else if (entry.source === "project") {
    // H3: Anchor local project supporting read directly at the original project root.
    const boundary = verifyLocalProjectSkillBoundary(entry, ctx);
    if (!boundary.ok) return { ok: false, error: toPublicSafeError(boundary.error) };
    const relFromProject = `${boundary.relDirFromProject}/${cleanRel}`;
    const readRes = readLocalUtf8TextConfined(
      boundary.realProjectRoot,
      relFromProject,
      MAX_SUPPORTING_FILE_BYTES,
    );
    if (!readRes.ok) {
      return { ok: false, error: toPublicSafeError(readRes.error) };
    }
    // H2 layer 3 + H3: Verify canonical FD target stays strictly inside the expected owner dir,
    // matches the exact relative path requested, and still passes ownership exclusion.
    const canonicalProjRel = path.relative(boundary.realProjectRoot, readRes.realPath).replace(/\\/g, "/");
    const canonicalSkillRel = path.relative(boundary.realSkillDir, readRes.realPath).replace(/\\/g, "/");
    if (
      !isPathStrictlyInside(boundary.realSkillDir, readRes.realPath) ||
      normalizeRelPosix(canonicalSkillRel) !== cleanRel
    ) {
      return { ok: false, error: "Access denied: resolved file handle does not match expected skill path." };
    }
    if (isBlockedMusePath(canonicalProjRel) || isBlockedMusePath(canonicalSkillRel)) {
      return { ok: false, error: "Access to sensitive canonical target is blocked." };
    }
    if (
      candidateBelongsToOtherEntry({ ...entry, kind }, canonicalSkillRel, discovered.allOwnedEntries, false)
    ) {
      return { ok: false, error: "Access denied: resolved file belongs to a separate skill/rule entry." };
    }
    rawText = readRes.text;
  } else {
    if (!entry.realSkillRoot) {
      return { ok: false, error: "Skill root directory unavailable." };
    }
    // H3: Pin the exact canonical root resolved at discovery; reject symlink swaps or drift.
    const expectedSkillRoot = entry.realSkillRoot;
    try {
      const lst = fs.lstatSync(expectedSkillRoot);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        return { ok: false, error: "Skill root directory changed or is a symlink." };
      }
      if (fs.realpathSync(expectedSkillRoot) !== expectedSkillRoot) {
        return { ok: false, error: "Skill root directory canonical path drifted." };
      }
    } catch {
      return { ok: false, error: "Skill root directory unavailable." };
    }
    const readRes = readLocalUtf8TextConfined(
      expectedSkillRoot,
      cleanRel,
      MAX_SUPPORTING_FILE_BYTES,
    );
    if (!readRes.ok) {
      return { ok: false, error: toPublicSafeError(readRes.error) };
    }
    const canonicalRel = path.relative(expectedSkillRoot, readRes.realPath).replace(/\\/g, "/");
    if (
      !isPathStrictlyInside(expectedSkillRoot, readRes.realPath) ||
      normalizeRelPosix(canonicalRel) !== cleanRel
    ) {
      return { ok: false, error: "Access denied: resolved file handle does not match expected skill path." };
    }
    if (isBlockedMusePath(canonicalRel)) {
      return { ok: false, error: "Access to sensitive canonical target is blocked." };
    }
    if (
      candidateBelongsToOtherEntry({ ...entry, kind }, canonicalRel, discovered.allOwnedEntries, false)
    ) {
      return { ok: false, error: "Access denied: resolved file belongs to a separate skill/rule entry." };
    }
    rawText = readRes.text;
  }

  if (ctx.signal?.aborted) return { ok: false, error: "Aborted" };

  // H3: Redact ENTIRE file content before slicing lines/chars.
  const redactedFull = redactText(rawText, ctx);
  const sliced = sliceRedactedText(redactedFull, { startLine, endLine, offset, maxChars });

  return {
    ok: true,
    payload: {
      name: redactText(entry.name, ctx),
      kind,
      source: entry.source,
      location: logicalLocation(entry, kind, ctx),
      path: redactText(cleanRel, ctx),
      ...sliced,
    },
  };
}
