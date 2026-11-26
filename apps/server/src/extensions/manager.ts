import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DiscoveredRule,
  DiscoveredSkill,
  ExtensionLoadMode,
  ExtensionScope,
  McpServerConfig,
  McpServerRuntimeConfig,
  McpToolSummary,
  PublicMcpServerConfig,
  RulePreference,
  SkillPreference,
  SlashCommandItem,
} from "@studio/protocol";
import type { StoredConfig } from "../config.js";
import {
  isLikelyBinaryBuffer,
  normalizeNodePath,
  resolveNodeScopedPath,
} from "../nodes/paths.js";
import type { SfClient } from "../nodes/sf-client.js";

export const KEEP_SECRET_PLACEHOLDER = "__KEEP__";
const MAX_SKILL_CONTENT_BYTES = 24_000;
const MAX_SKILL_FILE_BYTES = 256_000;
const MAX_PROJECT_SKILLS = 50;
const MAX_RULE_CONTENT_BYTES = 24_000;
const MAX_RULE_FILE_BYTES = 256_000;
const MAX_PROJECT_RULES = 50;
const REMOTE_SKILLS_TIMEOUT_MS = 8_000;
const REMOTE_SKILLS_READ_CONCURRENCY = 6;
const PROJECT_SKILLS_CACHE_TTL_MS = 10_000;
const MCP_TEST_TIMEOUT_MS = 12_000;

const NON_SKILL_TOP_DIRS = new Set([
  "memory",
  "jobs",
  "rules",
  "workflows",
  "logs",
  "cache",
  "tmp",
  "node_modules",
]);

export type RemoteSkillFsClient = Pick<SfClient, "fsRequest">;

export type SkillProjectTarget =
  | { kind: "remote"; nodeId: string; projectPath: string; nodeName?: string; projectId?: string }
  | { kind: "local"; workDir: string; projectId?: string };

export interface DiscoverSkillsResult {
  skills: DiscoveredSkill[];
  projectSkillsDir?: string;
  projectSkillsError?: string;
}

export interface DiscoverExtensionsResult {
  skills: DiscoveredSkill[];
  rules: DiscoveredRule[];
  projectSkillsDir?: string;
  projectRulesDir?: string;
  projectSkillsError?: string;
  projectRulesError?: string;
}

export interface ListSlashCommandsResult {
  commands: SlashCommandItem[];
  projectSkillsError?: string;
}

interface InternalSkill {
  name: string;
  description: string;
  source: "global" | "project";
  filePath: string;
  dirPath: string;
  aliases: string[];
  nodeId?: string;
  rawContent: string;
}

interface InternalRule {
  name: string;
  description: string;
  source: "global" | "project";
  filePath: string;
  dirPath: string;
  trigger?: string;
  defaultLoadMode: ExtensionLoadMode;
  nodeId?: string;
  rawContent: string;
}

interface CachedRemoteAgents {
  skills: InternalSkill[];
  rules: InternalRule[];
  fetchedAt: number;
}

const projectAgentsCache = new Map<string, CachedRemoteAgents>();

export function clearProjectSkillsCache(): void {
  projectAgentsCache.clear();
}

export function clearProjectExtensionsCache(): void {
  projectAgentsCache.clear();
}

export function getGlobalSkillsDir(): string {
  return path.join(os.homedir(), ".agents", "skills");
}

export function getProjectSkillsDir(workDir: string): string {
  return path.join(workDir, ".agents", "skills");
}

export function getGlobalRulesDir(): string {
  return path.join(os.homedir(), ".agents", "rules");
}

export function getProjectRulesDir(workDir: string): string {
  return path.join(workDir, ".agents", "rules");
}

function isSensitiveEnvKey(key: string): boolean {
  return /(key|token|secret|pass|pwd|auth|cred|private)/i.test(key);
}

export function toPublicMcpServer(cfg: McpServerConfig): PublicMcpServerConfig {
  const envEntries = Object.entries(cfg.env ?? {}).map(([key, value]) => {
    const masked = isSensitiveEnvKey(key) && value.length > 0;
    return {
      key,
      value: masked ? KEEP_SECRET_PLACEHOLDER : value,
      masked,
    };
  });

  return {
    name: cfg.name,
    transport: cfg.transport,
    enabled: cfg.enabled,
    loadMode: cfg.loadMode,
    command: cfg.command,
    args: cfg.args ?? [],
    envEntries,
    url: cfg.url,
    bearerTokenEnvVar: cfg.bearerTokenEnvVar,
    cachedTools: cfg.cachedTools ?? [],
    lastTestedAt: cfg.lastTestedAt,
    lastTestError: cfg.lastTestError,
  };
}

export function mergeMcpEnvEntries(
  entries: Array<{ key: string; value: string }> | undefined,
  existingEnv?: Record<string, string>,
): Record<string, string> | undefined {
  if (!entries || entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const k = entry.key.trim();
    if (!k) continue;
    if (entry.value === KEEP_SECRET_PLACEHOLDER && existingEnv && k in existingEnv) {
      out[k] = existingEnv[k]!;
    } else {
      out[k] = entry.value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeSkillSlug(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (/^[a-zA-Z0-9_.-]+$/.test(trimmed)) {
    return trimmed;
  }

  const slugify = (input: string): string =>
    input
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^[-.]+|[-.]+$/g, "");

  const primary = slugify(trimmed);
  if (primary) return primary;

  const fbTrimmed = fallback.trim();
  if (/^[a-zA-Z0-9_.-]+$/.test(fbTrimmed)) {
    return fbTrimmed;
  }
  return slugify(fbTrimmed) || "skill";
}

function extractFallbackDescription(body: string): string {
  const lines = body.split(/\r?\n/);
  let inFence = false;
  let inHtmlComment = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (inHtmlComment) {
      if (line.includes("-->")) inHtmlComment = false;
      continue;
    }
    if (line.startsWith("<!--")) {
      if (!line.includes("-->")) inHtmlComment = true;
      continue;
    }

    if (/^(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    if (/^([-*_]){3,}$/.test(line)) continue;

    const cleaned = line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^(?:[-*+]|\d+\.)\s+/, "")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[`*_~]+/g, "")
      .trim();
    if (!cleaned) continue;
    return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
  }

  return "";
}

function parseFrontmatterBlock(rawContent: string): {
  fields: Record<string, string>;
  body: string;
} {
  const normalized = rawContent.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(normalized);
  if (!match) {
    return { fields: {}, body: normalized.trim() };
  }

  const frontmatter = match[1] ?? "";
  const body = (match[2] ?? "").trim();
  const lines = frontmatter.split(/\r?\n/);
  const fields: Record<string, string> = {};

  const stripQuotes = (val: string): string => {
    const trimmed = val.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === "string") return parsed;
      } catch {
        // fall through to simple slice
      }
      return trimmed.slice(1, -1);
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const rawVal = (kv[2] ?? "").trim();

    if (rawVal === ">" || rawVal === "|" || rawVal === ">-" || rawVal === "|-") {
      const collected: string[] = [];
      while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1]!)) {
        i += 1;
        collected.push(lines[i]!.trim());
      }
      fields[key] = collected.join(" ").trim();
    } else {
      fields[key] = stripQuotes(rawVal);
    }
  }

  return { fields, body };
}

/**
 * Parse YAML frontmatter (`--- ... ---`) from SKILL.md cleanly without external YAML deps.
 * Extracts `name` and `description` (supports quoted, unquoted, and multiline folded/block values).
 */
export function parseSkillFrontmatter(
  rawContent: string,
  fallbackName: string,
): { name: string; description: string; body: string } {
  const { fields, body } = parseFrontmatterBlock(rawContent);
  const rawName = fields.name?.trim() || fallbackName;
  const name = normalizeSkillSlug(rawName, fallbackName);
  const description = fields.description?.trim() || extractFallbackDescription(body);
  return { name, description, body };
}

/**
 * Parse YAML frontmatter (`--- ... ---`) from a `.agents/rules` markdown file.
 * Derives default `loadMode` from `trigger` (`always_on` / `always` / `mandatory`) or `alwaysApply: true`.
 */
export function parseRuleFrontmatter(
  rawContent: string,
  fallbackName: string,
): {
  name: string;
  description: string;
  trigger?: string;
  defaultLoadMode: ExtensionLoadMode;
  body: string;
} {
  const { fields, body } = parseFrontmatterBlock(rawContent);
  const rawName = fields.name?.trim() || fallbackName;
  const name = normalizeSkillSlug(rawName, fallbackName);
  const description = fields.description?.trim() || extractFallbackDescription(body);
  const trigger = fields.trigger?.trim() || undefined;
  const alwaysApplyRaw = (
    fields.alwaysapply ||
    fields.always_apply ||
    fields.always ||
    ""
  ).trim();
  const isMandatory =
    Boolean(trigger && /^(always_on|always|mandatory)$/i.test(trigger)) ||
    alwaysApplyRaw.toLowerCase() === "true";

  return {
    name,
    description,
    trigger,
    defaultLoadMode: isMandatory ? "always" : "on-demand",
    body,
  };
}

export interface TreeFsEntry {
  path: string;
  name: string;
  type: "file" | "directory";
}

export interface SkillTreeCandidate {
  relInAgents: string;
  fallbackName: string;
  dirPath: string;
  priority: 1 | 2 | 3 | 4;
  probe: boolean;
}

export interface RuleTreeCandidate {
  relInAgents: string;
  fallbackName: string;
  dirPath: string;
  priority: 1 | 2 | 3;
  probe: boolean;
}

function isIgnoredSegment(seg: string): boolean {
  return !seg || seg.startsWith(".") || seg.startsWith("Icon") || seg === "node_modules";
}

function normalizeTreeEntries(entries: TreeFsEntry[]): {
  normalized: Array<{ segs: string[]; rel: string; type: "file" | "directory" }>;
  dirsWithChildren: Set<string>;
} {
  const dirsWithChildren = new Set<string>();
  const normalized: Array<{ segs: string[]; rel: string; type: "file" | "directory" }> = [];

  for (const entry of entries) {
    const rel = entry.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!rel) continue;
    const segs = rel.split("/").filter(Boolean);
    if (segs.length === 0 || segs.some(isIgnoredSegment)) continue;

    normalized.push({ segs, rel: segs.join("/"), type: entry.type });
    for (let k = 1; k < segs.length; k++) {
      dirsWithChildren.add(segs.slice(0, k).join("/").toLowerCase());
    }
  }

  return { normalized, dirsWithChildren };
}

/**
 * Collects candidate skill files from a directory listing relative to `.agents`.
 * Handles canonical `skills/<name>/SKILL.md`, nested `skills/<group>/<name>/SKILL.md`,
 * single-file `skills/<name>.md`, direct `<name>/SKILL.md`, and symlinked dir probes.
 */
export function collectSkillCandidatesFromTree(entries: TreeFsEntry[]): SkillTreeCandidate[] {
  const { normalized, dirsWithChildren } = normalizeTreeEntries(entries);

  const byRelLower = new Map<string, SkillTreeCandidate>();
  const addCandidate = (cand: SkillTreeCandidate) => {
    const key = cand.relInAgents.toLowerCase();
    const existing = byRelLower.get(key);
    if (
      !existing ||
      cand.priority < existing.priority ||
      (cand.priority === existing.priority && !cand.probe && existing.probe)
    ) {
      byRelLower.set(key, cand);
    }
  };

  for (const item of normalized) {
    const { segs, rel, type } = item;
    const firstLower = segs[0]!.toLowerCase();

    if (type === "file") {
      // Priority 1: skills/<name>/SKILL.md
      if (segs.length === 3 && firstLower === "skills" && segs[2]!.toLowerCase() === "skill.md") {
        addCandidate({
          relInAgents: rel,
          fallbackName: segs[1]!,
          dirPath: `.agents/skills/${segs[1]!}`,
          priority: 1,
          probe: false,
        });
        continue;
      }

      // Priority 2: skills/<group>/<name>/SKILL.md
      if (segs.length === 4 && firstLower === "skills" && segs[3]!.toLowerCase() === "skill.md") {
        addCandidate({
          relInAgents: rel,
          fallbackName: segs[2]!,
          dirPath: `.agents/skills/${segs[1]!}/${segs[2]!}`,
          priority: 2,
          probe: false,
        });
        continue;
      }

      // Priority 3: skills/<file>.md (excluding README.md / SKILL.md)
      if (segs.length === 2 && firstLower === "skills") {
        const fileLower = segs[1]!.toLowerCase();
        if (fileLower.endsWith(".md") && fileLower !== "readme.md" && fileLower !== "skill.md") {
          addCandidate({
            relInAgents: rel,
            fallbackName: segs[1]!.replace(/\.md$/i, ""),
            dirPath: ".agents/skills",
            priority: 3,
            probe: false,
          });
        }
        continue;
      }

      // Priority 4: <name>/SKILL.md directly under .agents/
      if (segs.length === 2 && firstLower !== "skills" && segs[1]!.toLowerCase() === "skill.md") {
        addCandidate({
          relInAgents: rel,
          fallbackName: segs[0]!,
          dirPath: `.agents/${segs[0]!}`,
          priority: 4,
          probe: false,
        });
      }
      continue;
    }

    // type === "directory": probe symlinked/untraversed skill directories (Go filepath.WalkDir skips symlink children)
    const relLower = rel.toLowerCase();
    if (dirsWithChildren.has(relLower)) continue;

    if (segs.length === 2 && firstLower === "skills") {
      addCandidate({
        relInAgents: `${rel}/SKILL.md`,
        fallbackName: segs[1]!,
        dirPath: `.agents/skills/${segs[1]!}`,
        priority: 1,
        probe: true,
      });
    } else if (segs.length === 1 && firstLower !== "skills" && !NON_SKILL_TOP_DIRS.has(firstLower)) {
      addCandidate({
        relInAgents: `${rel}/SKILL.md`,
        fallbackName: segs[0]!,
        dirPath: `.agents/${segs[0]!}`,
        priority: 4,
        probe: true,
      });
    }
  }

  return [...byRelLower.values()]
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.probe !== b.probe) return a.probe ? 1 : -1;
      return a.relInAgents.localeCompare(b.relInAgents);
    })
    .slice(0, MAX_PROJECT_SKILLS);
}

/**
 * Collects candidate rule files from a directory listing relative to `.agents`.
 * Handles flat `rules/<name>.md`, nested `rules/<group>/<name>.md`, `rules/<name>/RULE.md`,
 * and symlinked directory probes under `rules/`.
 */
export function collectRuleCandidatesFromTree(entries: TreeFsEntry[]): RuleTreeCandidate[] {
  const { normalized, dirsWithChildren } = normalizeTreeEntries(entries);

  const byRelLower = new Map<string, RuleTreeCandidate>();
  const addCandidate = (cand: RuleTreeCandidate) => {
    const key = cand.relInAgents.toLowerCase();
    const existing = byRelLower.get(key);
    if (
      !existing ||
      cand.priority < existing.priority ||
      (cand.priority === existing.priority && !cand.probe && existing.probe)
    ) {
      byRelLower.set(key, cand);
    }
  };

  for (const item of normalized) {
    const { segs, rel, type } = item;
    const firstLower = segs[0]!.toLowerCase();
    if (firstLower !== "rules") continue;

    if (type === "file") {
      // Priority 1: rules/<name>.md
      if (segs.length === 2) {
        const fileLower = segs[1]!.toLowerCase();
        if (fileLower.endsWith(".md") && fileLower !== "readme.md" && fileLower !== "rule.md") {
          addCandidate({
            relInAgents: rel,
            fallbackName: segs[1]!.replace(/\.md$/i, ""),
            dirPath: ".agents/rules",
            priority: 1,
            probe: false,
          });
        }
        continue;
      }

      // Priority 2a & 2b: rules/<name>/RULE.md or rules/<group>/<name>.md
      if (segs.length === 3) {
        const fileLower = segs[2]!.toLowerCase();
        if (fileLower === "rule.md") {
          addCandidate({
            relInAgents: rel,
            fallbackName: segs[1]!,
            dirPath: `.agents/rules/${segs[1]!}`,
            priority: 2,
            probe: false,
          });
        } else if (fileLower.endsWith(".md") && fileLower !== "readme.md") {
          addCandidate({
            relInAgents: rel,
            fallbackName: segs[2]!.replace(/\.md$/i, ""),
            dirPath: `.agents/rules/${segs[1]!}`,
            priority: 2,
            probe: false,
          });
        }
      }
      continue;
    }

    // type === "directory": probe untraversed symlinked rules/<name>/RULE.md
    const relLower = rel.toLowerCase();
    if (dirsWithChildren.has(relLower)) continue;

    if (segs.length === 2) {
      addCandidate({
        relInAgents: `${rel}/RULE.md`,
        fallbackName: segs[1]!,
        dirPath: `.agents/rules/${segs[1]!}`,
        priority: 3,
        probe: true,
      });
    }
  }

  return [...byRelLower.values()]
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.probe !== b.probe) return a.probe ? 1 : -1;
      return a.relInAgents.localeCompare(b.relInAgents);
    })
    .slice(0, MAX_PROJECT_RULES);
}

function buildSkillAliases(skillName: string, fallbackName: string): string[] {
  const fbSlug = normalizeSkillSlug(fallbackName, "");
  if (!fbSlug || fbSlug.toLowerCase() === skillName.toLowerCase()) {
    return [];
  }
  return [fbSlug];
}

function dedupeByNameLower<T extends { name: string }>(items: T[]): T[] {
  const byNameLower = new Map<string, T>();
  for (const item of items) {
    const key = item.name.toLowerCase();
    if (!byNameLower.has(key)) {
      byNameLower.set(key, item);
    }
  }
  return [...byNameLower.values()];
}

function walkLocalDirTree(rootDir: string, maxDepth: number): TreeFsEntry[] {
  if (!fs.existsSync(rootDir)) return [];
  try {
    if (!fs.statSync(rootDir).isDirectory()) return [];
  } catch {
    return [];
  }

  const out: TreeFsEntry[] = [];
  const visitedRealDirs = new Set<string>();
  try {
    visitedRealDirs.add(fs.realpathSync(rootDir));
  } catch {
    // ignore realpath failures on virtual filesystems
  }

  const walk = (absDir: string, relPrefix: string, depth: number) => {
    if (depth > maxDepth) return;
    let names: string[];
    try {
      names = fs.readdirSync(absDir);
    } catch {
      return;
    }

    for (const entryName of names) {
      if (isIgnoredSegment(entryName)) continue;
      const fullPath = path.join(absDir, entryName);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath); // follows symlinks
      } catch {
        continue;
      }

      const relPath = relPrefix ? `${relPrefix}/${entryName}` : entryName;
      if (stat.isDirectory()) {
        out.push({ path: relPath, name: entryName, type: "directory" });
        if (depth < maxDepth) {
          let realDir: string | null = null;
          try {
            realDir = fs.realpathSync(fullPath);
          } catch {
            realDir = null;
          }
          if (realDir && visitedRealDirs.has(realDir)) {
            continue;
          }
          if (realDir) visitedRealDirs.add(realDir);
          walk(fullPath, relPath, depth + 1);
        }
      } else if (stat.isFile()) {
        out.push({ path: relPath, name: entryName, type: "file" });
      }
    }
  };

  walk(rootDir, "", 1);
  return out;
}

function readLocalUtf8Text(filePath: string, maxBytes: number): string | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    const buf = fs.readFileSync(filePath);
    if (buf.length === 0 || buf.length > maxBytes || isLikelyBinaryBuffer(buf)) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

function scanGlobalSkillsDirectory(rootDir: string): InternalSkill[] {
  const rawEntries = walkLocalDirTree(rootDir, 3);
  if (rawEntries.length === 0) return [];

  // Wrap relative paths under `skills/` so we reuse the same candidate rules cleanly.
  const wrappedEntries: TreeFsEntry[] = rawEntries.map((e) => ({
    ...e,
    path: `skills/${e.path}`,
  }));
  const candidates = collectSkillCandidatesFromTree(wrappedEntries);
  const parsedList: InternalSkill[] = [];

  for (const cand of candidates) {
    const relFromSkills = cand.relInAgents.replace(/^skills\//i, "");
    const skillFile = path.join(rootDir, ...relFromSkills.split("/"));
    const content = readLocalUtf8Text(skillFile, MAX_SKILL_FILE_BYTES);
    if (!content) continue;
    const parsed = parseSkillFrontmatter(content, cand.fallbackName);
    const dirRelFromSkills = cand.dirPath.replace(/^\.agents\/skills\/?/i, "");
    const dirPath = dirRelFromSkills
      ? path.join(rootDir, ...dirRelFromSkills.split("/"))
      : rootDir;
    parsedList.push({
      name: parsed.name,
      description: parsed.description,
      source: "global",
      filePath: skillFile,
      dirPath,
      aliases: buildSkillAliases(parsed.name, cand.fallbackName),
      rawContent: content.replace(/^\uFEFF/, "").trim(),
    });
  }

  return dedupeByNameLower(parsedList);
}

function scanGlobalRulesDirectory(rootDir: string): InternalRule[] {
  const rawEntries = walkLocalDirTree(rootDir, 2);
  if (rawEntries.length === 0) return [];

  // Wrap relative paths under `rules/` so we reuse `collectRuleCandidatesFromTree`.
  const wrappedEntries: TreeFsEntry[] = rawEntries.map((e) => ({
    ...e,
    path: `rules/${e.path}`,
  }));
  const candidates = collectRuleCandidatesFromTree(wrappedEntries);
  const parsedList: InternalRule[] = [];

  for (const cand of candidates) {
    const relFromRules = cand.relInAgents.replace(/^rules\//i, "");
    const ruleFile = path.join(rootDir, ...relFromRules.split("/"));
    const content = readLocalUtf8Text(ruleFile, MAX_RULE_FILE_BYTES);
    if (!content) continue;
    const parsed = parseRuleFrontmatter(content, cand.fallbackName);
    const dirRelFromRules = cand.dirPath.replace(/^\.agents\/rules\/?/i, "");
    const dirPath = dirRelFromRules
      ? path.join(rootDir, ...dirRelFromRules.split("/"))
      : rootDir;
    parsedList.push({
      name: parsed.name,
      description: parsed.description,
      source: "global",
      filePath: ruleFile,
      dirPath,
      trigger: parsed.trigger,
      defaultLoadMode: parsed.defaultLoadMode,
      rawContent: content.replace(/^\uFEFF/, "").trim(),
    });
  }

  return dedupeByNameLower(parsedList);
}

function scanLocalProjectAgents(workDir: string): {
  skills: InternalSkill[];
  rules: InternalRule[];
} {
  const agentsDir = path.join(workDir, ".agents");
  const entries = walkLocalDirTree(agentsDir, 4);
  if (entries.length === 0) return { skills: [], rules: [] };

  const skillCandidates = collectSkillCandidatesFromTree(entries);
  const skillList: InternalSkill[] = [];
  for (const cand of skillCandidates) {
    const skillFile = path.join(agentsDir, ...cand.relInAgents.split("/"));
    const content = readLocalUtf8Text(skillFile, MAX_SKILL_FILE_BYTES);
    if (!content) continue;
    const parsed = parseSkillFrontmatter(content, cand.fallbackName);
    skillList.push({
      name: parsed.name,
      description: parsed.description,
      source: "project",
      filePath: skillFile,
      dirPath: path.join(workDir, ...cand.dirPath.split("/")),
      aliases: buildSkillAliases(parsed.name, cand.fallbackName),
      rawContent: content.replace(/^\uFEFF/, "").trim(),
    });
  }

  const ruleCandidates = collectRuleCandidatesFromTree(entries);
  const ruleList: InternalRule[] = [];
  for (const cand of ruleCandidates) {
    const ruleFile = path.join(agentsDir, ...cand.relInAgents.split("/"));
    const content = readLocalUtf8Text(ruleFile, MAX_RULE_FILE_BYTES);
    if (!content) continue;
    const parsed = parseRuleFrontmatter(content, cand.fallbackName);
    ruleList.push({
      name: parsed.name,
      description: parsed.description,
      source: "project",
      filePath: ruleFile,
      dirPath: path.join(workDir, ...cand.dirPath.split("/")),
      trigger: parsed.trigger,
      defaultLoadMode: parsed.defaultLoadMode,
      rawContent: content.replace(/^\uFEFF/, "").trim(),
    });
  }

  return {
    skills: dedupeByNameLower(skillList),
    rules: dedupeByNameLower(ruleList),
  };
}

function isNotExistError(errMsg?: string): boolean {
  if (!errMsg) return false;
  return /(no such file|cannot find the (?:file|path)|does not exist|enoent)/i.test(errMsg);
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx]!);
    }
  };

  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, () => runWorker()));
  return results;
}

async function readRemoteUtf8File(
  sfClient: RemoteSkillFsClient,
  nodeId: string,
  filePath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const readRes = await sfClient.fsRequest(
      nodeId,
      { op: "read", path: filePath },
      REMOTE_SKILLS_TIMEOUT_MS,
      signal,
    );
    if (!readRes.ok || !readRes.content_b64) return null;
    if (typeof readRes.size === "number" && readRes.size > maxBytes) {
      return null;
    }
    const buf = Buffer.from(readRes.content_b64, "base64");
    if (buf.length === 0 || buf.length > maxBytes || isLikelyBinaryBuffer(buf)) {
      return null;
    }
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

async function scanRemoteProjectAgents(params: {
  nodeId: string;
  projectPath: string;
  nodeName?: string;
  sfClient?: RemoteSkillFsClient;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<{
  skills: InternalSkill[];
  rules: InternalRule[];
  projectSkillsDir: string;
  projectRulesDir: string;
  error?: string;
}> {
  const normProject = normalizeNodePath(params.projectPath);
  const relAgents = normProject ? `${normProject}/.agents` : ".agents";
  const projectSkillsDir = params.nodeName ? `${params.nodeName}:${relAgents}` : relAgents;
  const projectRulesDir = `${projectSkillsDir}/rules`;

  const scoped = resolveNodeScopedPath(params.projectPath, ".agents", false);
  if (!scoped.ok) {
    return { skills: [], rules: [], projectSkillsDir, projectRulesDir, error: scoped.error };
  }

  if (!params.sfClient) {
    return {
      skills: [],
      rules: [],
      projectSkillsDir,
      projectRulesDir,
      error: "Remote node client unavailable",
    };
  }

  const cacheKey = `${params.nodeId}\0${normProject}`;
  if (!params.forceRefresh) {
    const cached = projectAgentsCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < PROJECT_SKILLS_CACHE_TTL_MS) {
      return {
        skills: cached.skills,
        rules: cached.rules,
        projectSkillsDir,
        projectRulesDir,
      };
    }
  }

  let treeRes;
  try {
    treeRes = await params.sfClient.fsRequest(
      params.nodeId,
      {
        op: "tree",
        path: scoped.nodePath,
        max_depth: 4,
        max_results: 500,
      },
      REMOTE_SKILLS_TIMEOUT_MS,
      params.signal,
    );
  } catch (err) {
    return {
      skills: [],
      rules: [],
      projectSkillsDir,
      projectRulesDir,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (!treeRes.ok) {
    if (isNotExistError(treeRes.error)) {
      projectAgentsCache.set(cacheKey, { skills: [], rules: [], fetchedAt: Date.now() });
      return { skills: [], rules: [], projectSkillsDir, projectRulesDir };
    }
    return {
      skills: [],
      rules: [],
      projectSkillsDir,
      projectRulesDir,
      error: treeRes.error || "Failed to scan .agents directory",
    };
  }

  const treeEntries: TreeFsEntry[] = (treeRes.entries ?? []).map((e) => ({
    path: e.path,
    name: e.name,
    type: e.type,
  }));

  // Fallback for symlinked `.agents/rules` directory (Go filepath.WalkDir skips symlink children).
  let ruleTreeEntries = treeEntries;
  const hasRulesDirEntry = treeEntries.some(
    (e) =>
      e.type === "directory" &&
      e.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase() === "rules",
  );
  const hasRulesChildrenInTree = treeEntries.some((e) =>
    e.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase().startsWith("rules/"),
  );
  if (hasRulesDirEntry && !hasRulesChildrenInTree) {
    try {
      const listRes = await params.sfClient.fsRequest(
        params.nodeId,
        { op: "list", path: `${scoped.nodePath}/rules` },
        REMOTE_SKILLS_TIMEOUT_MS,
        params.signal,
      );
      if (listRes.ok && Array.isArray(listRes.entries)) {
        const extraEntries: TreeFsEntry[] = [];
        for (const entry of listRes.entries) {
          if (!entry.name || isIgnoredSegment(entry.name)) continue;
          extraEntries.push({
            path: `rules/${entry.name}`,
            name: entry.name,
            type: entry.type,
          });
        }
        if (extraEntries.length > 0) {
          ruleTreeEntries = [...treeEntries, ...extraEntries];
        }
      }
    } catch {
      // Best-effort symlink fallback; keep original tree entries
    }
  }

  const skillCandidates = collectSkillCandidatesFromTree(treeEntries);
  const ruleCandidates = collectRuleCandidatesFromTree(ruleTreeEntries);

  const [loadedSkills, loadedRules] = await Promise.all([
    mapWithConcurrency(
      skillCandidates,
      REMOTE_SKILLS_READ_CONCURRENCY,
      async (cand): Promise<InternalSkill | null> => {
        const text = await readRemoteUtf8File(
          params.sfClient!,
          params.nodeId,
          `${scoped.nodePath}/${cand.relInAgents}`,
          MAX_SKILL_FILE_BYTES,
          params.signal,
        );
        if (!text) return null;
        const parsed = parseSkillFrontmatter(text, cand.fallbackName);
        return {
          name: parsed.name,
          description: parsed.description,
          source: "project",
          filePath: `.agents/${cand.relInAgents}`,
          dirPath: cand.dirPath,
          aliases: buildSkillAliases(parsed.name, cand.fallbackName),
          nodeId: params.nodeId,
          rawContent: text.replace(/^\uFEFF/, "").trim(),
        };
      },
    ),
    mapWithConcurrency(
      ruleCandidates,
      REMOTE_SKILLS_READ_CONCURRENCY,
      async (cand): Promise<InternalRule | null> => {
        const text = await readRemoteUtf8File(
          params.sfClient!,
          params.nodeId,
          `${scoped.nodePath}/${cand.relInAgents}`,
          MAX_RULE_FILE_BYTES,
          params.signal,
        );
        if (!text) return null;
        const parsed = parseRuleFrontmatter(text, cand.fallbackName);
        return {
          name: parsed.name,
          description: parsed.description,
          source: "project",
          filePath: `.agents/${cand.relInAgents}`,
          dirPath: cand.dirPath,
          trigger: parsed.trigger,
          defaultLoadMode: parsed.defaultLoadMode,
          nodeId: params.nodeId,
          rawContent: text.replace(/^\uFEFF/, "").trim(),
        };
      },
    ),
  ]);

  const dedupedSkills = dedupeByNameLower(
    loadedSkills.filter((item): item is InternalSkill => item !== null),
  );
  const dedupedRules = dedupeByNameLower(
    loadedRules.filter((item): item is InternalRule => item !== null),
  );
  projectAgentsCache.set(cacheKey, {
    skills: dedupedSkills,
    rules: dedupedRules,
    fetchedAt: Date.now(),
  });
  return {
    skills: dedupedSkills,
    rules: dedupedRules,
    projectSkillsDir,
    projectRulesDir,
  };
}

export function buildScopedPrefKey(
  scope: ExtensionScope,
  name: string,
  projectId?: string,
): string {
  const pid = projectId?.trim();
  if (scope === "project" && pid) {
    return `project:${pid}:${name}`;
  }
  if (scope === "project") {
    return `project:${name}`;
  }
  return `global:${name}`;
}

export function upsertScopedPref<T>(
  prefs: Record<string, T> | undefined,
  key: string,
  value: T,
): Record<string, T> {
  const next: Record<string, T> = {};
  const keyLower = key.toLowerCase();
  for (const [k, v] of Object.entries(prefs ?? {})) {
    if (k.toLowerCase() === keyLower) continue;
    next[k] = v;
  }
  next[key] = value;
  return next;
}

export function findScopedPrefByKey<T>(
  prefs: Record<string, T> | undefined,
  key: string,
  legacyFallbackName?: string,
): T | undefined {
  if (!prefs) return undefined;
  if (key in prefs) return prefs[key];

  const keyLower = key.toLowerCase();
  for (const [k, v] of Object.entries(prefs)) {
    if (k.toLowerCase() === keyLower) return v;
  }

  if (legacyFallbackName) {
    if (!legacyFallbackName.includes(":") && legacyFallbackName in prefs) {
      return prefs[legacyFallbackName];
    }
    const fbLower = legacyFallbackName.toLowerCase();
    for (const [k, v] of Object.entries(prefs)) {
      if (!k.includes(":") && k.toLowerCase() === fbLower) return v;
    }
  }
  return undefined;
}

export function deleteScopedPref<T>(
  prefs: Record<string, T> | undefined,
  scope: ExtensionScope,
  name: string,
  projectId?: string,
): Record<string, T> {
  const keyLower = buildScopedPrefKey(scope, name, projectId).toLowerCase();
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(prefs ?? {})) {
    if (k.toLowerCase() === keyLower) continue;
    next[k] = v;
  }
  return next;
}

export function renameScopedPref<T>(
  prefs: Record<string, T> | undefined,
  scope: ExtensionScope,
  oldName: string,
  newName: string,
  projectId?: string,
): Record<string, T> {
  const oldKey = buildScopedPrefKey(scope, oldName, projectId);
  const newKey = buildScopedPrefKey(scope, newName, projectId);
  const prev = findScopedPrefByKey(prefs, oldKey, scope === "global" ? oldName : undefined);
  const cleaned = deleteScopedPref(prefs, scope, oldName, projectId);
  if (prev === undefined) return cleaned;
  return upsertScopedPref(cleaned, newKey, prev);
}

function lookupSkillPref(
  prefs: Record<string, SkillPreference> | undefined,
  skill: InternalSkill,
  projectId?: string,
): SkillPreference | undefined {
  if (!prefs) return undefined;

  const scopedPrimary = buildScopedPrefKey(skill.source, skill.name, projectId);
  const exactPrimary = findScopedPrefByKey(prefs, scopedPrimary);
  if (exactPrimary !== undefined) return exactPrimary;

  for (const alias of skill.aliases) {
    const scopedAlias = buildScopedPrefKey(skill.source, alias, projectId);
    const matchedAlias = findScopedPrefByKey(prefs, scopedAlias);
    if (matchedAlias !== undefined) return matchedAlias;
  }

  // Backward-compatible fallback for legacy unscoped keys (without `:`)
  const legacyPrimary = findScopedPrefByKey(prefs, scopedPrimary, skill.name);
  if (legacyPrimary !== undefined) return legacyPrimary;

  for (const alias of skill.aliases) {
    const legacyAlias = findScopedPrefByKey(
      prefs,
      buildScopedPrefKey(skill.source, alias, projectId),
      alias,
    );
    if (legacyAlias !== undefined) return legacyAlias;
  }
  return undefined;
}

function lookupRulePref(
  prefs: Record<string, RulePreference> | undefined,
  ruleName: string,
  source: ExtensionScope,
  projectId?: string,
): RulePreference | undefined {
  if (!prefs) return undefined;
  const scopedKey = buildScopedPrefKey(source, ruleName, projectId);
  return findScopedPrefByKey(prefs, scopedKey, ruleName);
}

async function discoverExtensionsInternal(
  target: SkillProjectTarget | undefined,
  prefs: {
    skillPrefs?: Record<string, SkillPreference>;
    rulePrefs?: Record<string, RulePreference>;
  },
  opts?: { sfClient?: RemoteSkillFsClient; forceRefresh?: boolean; signal?: AbortSignal },
): Promise<{
  skills: Array<DiscoveredSkill & { rawContent: string }>;
  rules: Array<DiscoveredRule & { rawContent: string }>;
  projectSkillsDir?: string;
  projectRulesDir?: string;
  projectSkillsError?: string;
  projectRulesError?: string;
}> {
  const skillsByNameLower = new Map<string, InternalSkill>();
  const rulesByNameLower = new Map<string, InternalRule>();

  for (const s of scanGlobalSkillsDirectory(getGlobalSkillsDir())) {
    skillsByNameLower.set(s.name.toLowerCase(), s);
  }
  for (const r of scanGlobalRulesDirectory(getGlobalRulesDir())) {
    rulesByNameLower.set(r.name.toLowerCase(), r);
  }

  let projectSkillsDir: string | undefined;
  let projectRulesDir: string | undefined;
  let projectSkillsError: string | undefined;
  let projectRulesError: string | undefined;

  if (target?.kind === "remote") {
    const remoteRes = await scanRemoteProjectAgents({
      nodeId: target.nodeId,
      projectPath: target.projectPath,
      nodeName: target.nodeName,
      sfClient: opts?.sfClient,
      forceRefresh: opts?.forceRefresh,
      signal: opts?.signal,
    });
    projectSkillsDir = remoteRes.projectSkillsDir;
    projectRulesDir = remoteRes.projectRulesDir;
    projectSkillsError = remoteRes.error;
    projectRulesError = remoteRes.error;
    for (const s of remoteRes.skills) {
      skillsByNameLower.set(s.name.toLowerCase(), s);
    }
    for (const r of remoteRes.rules) {
      rulesByNameLower.set(r.name.toLowerCase(), r);
    }
  } else if (target?.kind === "local") {
    projectSkillsDir = path.join(target.workDir, ".agents");
    projectRulesDir = getProjectRulesDir(target.workDir);
    const localRes = scanLocalProjectAgents(target.workDir);
    for (const s of localRes.skills) {
      skillsByNameLower.set(s.name.toLowerCase(), s);
    }
    for (const r of localRes.rules) {
      rulesByNameLower.set(r.name.toLowerCase(), r);
    }
  }

  const projectId = target?.projectId;

  // Skills are strictly always on-demand (ignore any legacy loadMode in stored prefs).
  const skills = [...skillsByNameLower.values()]
    .map((s) => {
      const pref = lookupSkillPref(prefs.skillPrefs, s, projectId);
      return {
        name: s.name,
        description: s.description,
        source: s.source,
        filePath: s.filePath,
        dirPath: s.dirPath,
        enabled: pref?.enabled ?? true,
        loadMode: "on-demand" as const,
        aliases: s.aliases.length > 0 ? s.aliases : undefined,
        nodeId: s.nodeId,
        rawContent: s.rawContent,
      };
    })
    .sort((a, b) => {
      if (a.source !== b.source) return a.source === "project" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  const rules = [...rulesByNameLower.values()]
    .map((r) => {
      const pref = lookupRulePref(prefs.rulePrefs, r.name, r.source, projectId);
      return {
        name: r.name,
        description: r.description,
        source: r.source,
        filePath: r.filePath,
        dirPath: r.dirPath,
        trigger: r.trigger,
        enabled: pref?.enabled ?? true,
        loadMode: pref?.loadMode ?? r.defaultLoadMode,
        nodeId: r.nodeId,
        rawContent: r.rawContent,
      };
    })
    .sort((a, b) => {
      if (a.source !== b.source) return a.source === "project" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  return {
    skills,
    rules,
    projectSkillsDir,
    projectRulesDir,
    projectSkillsError,
    projectRulesError,
  };
}

/**
 * Discovers skills from:
 * 1) Global: ~/.agents/skills
 * 2) Project (optional, remote node or local): <project>/.agents (overrides Global on same name)
 */
export async function discoverSkills(
  target: SkillProjectTarget | undefined,
  prefs?: Record<string, SkillPreference>,
  opts?: { sfClient?: RemoteSkillFsClient; forceRefresh?: boolean; signal?: AbortSignal },
): Promise<DiscoverSkillsResult> {
  const { skills, projectSkillsDir, projectSkillsError } = await discoverExtensionsInternal(
    target,
    { skillPrefs: prefs },
    opts,
  );
  return {
    skills: skills.map(({ rawContent: _raw, ...pub }) => pub),
    projectSkillsDir,
    projectSkillsError,
  };
}

/**
 * Discovers both skills and rules from global `~/.agents/{skills,rules}` and project `.agents/{skills,rules}`.
 */
export async function discoverExtensions(
  target: SkillProjectTarget | undefined,
  stored: StoredConfig,
  opts?: { sfClient?: RemoteSkillFsClient; forceRefresh?: boolean; signal?: AbortSignal },
): Promise<DiscoverExtensionsResult> {
  const {
    skills,
    rules,
    projectSkillsDir,
    projectRulesDir,
    projectSkillsError,
    projectRulesError,
  } = await discoverExtensionsInternal(
    target,
    { skillPrefs: stored.skillPrefs, rulePrefs: stored.rulePrefs },
    opts,
  );
  return {
    skills: skills.map(({ rawContent: _raw, ...pub }) => pub),
    rules: rules.map(({ rawContent: _raw, ...pub }) => pub),
    projectSkillsDir,
    projectRulesDir,
    projectSkillsError,
    projectRulesError,
  };
}

export async function listSlashCommands(
  target: SkillProjectTarget | undefined,
  stored: StoredConfig,
  opts?: { sfClient?: RemoteSkillFsClient; forceRefresh?: boolean; signal?: AbortSignal },
): Promise<ListSlashCommandsResult> {
  const items: SlashCommandItem[] = [];
  const discovered = await discoverExtensionsInternal(
    target,
    { skillPrefs: stored.skillPrefs, rulePrefs: stored.rulePrefs },
    opts,
  );

  for (const skill of discovered.skills) {
    if (!skill.enabled) continue;
    items.push({
      id: `skill:${skill.name}`,
      command: `/${skill.name}`,
      label: skill.name,
      kind: "skill",
      description:
        skill.description ||
        `Load skill ${skill.name} from ${skill.source} .agents`,
      source: skill.source,
      loadMode: "on-demand",
      aliases: skill.aliases,
    });
  }

  const servers = Object.values(stored.mcpServers ?? {}).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const srv of servers) {
    if (!srv.enabled) continue;
    const tools = srv.cachedTools ?? [];
    items.push({
      id: `mcp:${srv.name}`,
      command: `/mcp:${srv.name}`,
      label: `mcp:${srv.name}`,
      kind: "mcp",
      description:
        tools.length > 0
          ? `MCP server (${srv.transport}, ${tools.length} tools)`
          : `MCP server (${srv.transport})`,
      loadMode: srv.loadMode,
      serverName: srv.name,
    });

    for (const tool of tools) {
      items.push({
        id: `mcp_tool:${srv.name}:${tool.name}`,
        command: `/mcp:${srv.name}:${tool.name}`,
        label: `${srv.name}:${tool.name}`,
        kind: "mcp_tool",
        description: tool.description || `Tool ${tool.name} on MCP server ${srv.name}`,
        loadMode: srv.loadMode,
        serverName: srv.name,
        toolName: tool.name,
      });
    }
  }

  return { commands: items, projectSkillsError: discovered.projectSkillsError };
}

function formatShortIndexDescription(desc: string, maxLen = 160): string {
  const normalized = desc.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`;
}

export class ExtensionCrudError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(message: string, status: 400 | 404 | 409) {
    super(message);
    this.name = "ExtensionCrudError";
    this.status = status;
  }
}

function resolveNearestExistingRealpath(targetPath: string): string | null {
  let cur = path.resolve(targetPath);
  while (true) {
    try {
      return fs.realpathSync(cur);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
}

function assertPathStrictlyInside(rootDir: string, targetPath: string): void {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new ExtensionCrudError("Path escapes global extensions directory", 400);
  }
  if (!fs.existsSync(resolvedRoot)) {
    return;
  }
  const realRoot = fs.realpathSync(resolvedRoot);
  try {
    const lstat = fs.lstatSync(resolvedTarget);
    if (lstat.isSymbolicLink()) {
      const linkDest = fs.readlinkSync(resolvedTarget);
      const absDest = path.resolve(path.dirname(resolvedTarget), linkDest);
      const linkRel = path.relative(realRoot, absDest);
      if (!linkRel || linkRel === "." || linkRel.startsWith("..") || path.isAbsolute(linkRel)) {
        throw new ExtensionCrudError("Symlink target escapes global extensions directory", 400);
      }
    }
  } catch (err) {
    if (err instanceof ExtensionCrudError) throw err;
  }
  const realNearest = resolveNearestExistingRealpath(resolvedTarget);
  if (!realNearest) {
    throw new ExtensionCrudError("Path escapes global extensions directory", 400);
  }
  const realRel = path.relative(realRoot, realNearest);
  if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
    throw new ExtensionCrudError("Resolved path escapes global extensions directory", 400);
  }
}

function serializeExtensionMarkdown(name: string, description: string, content: string): string {
  const cleanDesc = description.replace(/\s+/g, " ").trim();
  const lines = ["---", `name: ${name}`];
  if (cleanDesc) {
    lines.push(`description: ${JSON.stringify(cleanDesc)}`);
  }
  lines.push("---", "");
  const body = content.replace(/^\uFEFF/, "").trimEnd();
  if (body) {
    lines.push(body);
  }
  return `${lines.join("\n")}\n`;
}

function findGlobalSkillByName(name: string): InternalSkill | null {
  const targetLower = name.trim().toLowerCase();
  if (!targetLower) return null;
  const list = scanGlobalSkillsDirectory(getGlobalSkillsDir());
  return list.find((item) => item.name.toLowerCase() === targetLower) ?? null;
}

function findGlobalRuleByName(name: string): InternalRule | null {
  const targetLower = name.trim().toLowerCase();
  if (!targetLower) return null;
  const list = scanGlobalRulesDirectory(getGlobalRulesDir());
  return list.find((item) => item.name.toLowerCase() === targetLower) ?? null;
}

export interface GlobalSkillDetail {
  name: string;
  description: string;
  content: string;
  filePath: string;
  enabled: boolean;
}

export interface GlobalRuleDetail {
  name: string;
  description: string;
  content: string;
  filePath: string;
  enabled: boolean;
  loadMode: ExtensionLoadMode;
}

export function readGlobalSkillDetail(
  name: string,
  stored: StoredConfig,
): GlobalSkillDetail | null {
  const skill = findGlobalSkillByName(name);
  if (!skill) return null;
  assertPathStrictlyInside(getGlobalSkillsDir(), skill.filePath);
  const parsed = parseSkillFrontmatter(skill.rawContent, skill.name);
  const pref = lookupSkillPref(stored.skillPrefs, skill, undefined);
  return {
    name: skill.name,
    description: parsed.description,
    content: parsed.body,
    filePath: skill.filePath,
    enabled: pref?.enabled ?? true,
  };
}

export function upsertGlobalSkill(input: {
  name: string;
  originalName?: string;
  description: string;
  content: string;
}): { name: string; filePath: string; renamedFrom?: string } {
  const rootDir = getGlobalSkillsDir();
  const nextName = input.name.trim();
  if (!nextName) {
    throw new ExtensionCrudError("Skill name is required", 400);
  }
  const markdown = serializeExtensionMarkdown(nextName, input.description, input.content);

  if (input.originalName) {
    const existing = findGlobalSkillByName(input.originalName);
    if (!existing) {
      throw new ExtensionCrudError(`Global skill not found: ${input.originalName}`, 404);
    }
    assertPathStrictlyInside(rootDir, existing.filePath);

    if (existing.name.toLowerCase() === nextName.toLowerCase()) {
      fs.writeFileSync(existing.filePath, markdown, "utf8");
      return {
        name: nextName,
        filePath: existing.filePath,
        renamedFrom: existing.name !== nextName ? existing.name : undefined,
      };
    }

    if (findGlobalSkillByName(nextName)) {
      throw new ExtensionCrudError(`Skill "${nextName}" already exists`, 409);
    }

    const isTopLevelDirSkill =
      path.basename(existing.filePath).toLowerCase() === "skill.md" &&
      path.resolve(existing.dirPath) !== path.resolve(rootDir) &&
      path.resolve(path.dirname(existing.dirPath)) === path.resolve(rootDir);

    if (isTopLevelDirSkill) {
      const targetDir = path.join(rootDir, nextName);
      assertPathStrictlyInside(rootDir, targetDir);
      if (fs.existsSync(targetDir)) {
        throw new ExtensionCrudError(`Target skill directory already exists: ${nextName}`, 409);
      }
      assertPathStrictlyInside(rootDir, existing.dirPath);
      fs.renameSync(existing.dirPath, targetDir);
      const targetFile = path.join(targetDir, path.basename(existing.filePath));
      assertPathStrictlyInside(rootDir, targetFile);
      fs.writeFileSync(targetFile, markdown, "utf8");
      return { name: nextName, filePath: targetFile, renamedFrom: existing.name };
    }

    const targetDir = path.join(rootDir, nextName);
    const targetFile = path.join(targetDir, "SKILL.md");
    assertPathStrictlyInside(rootDir, targetFile);
    if (fs.existsSync(targetFile)) {
      throw new ExtensionCrudError(`Skill "${nextName}" already exists`, 409);
    }
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(targetFile, markdown, "utf8");
    fs.unlinkSync(existing.filePath);
    return { name: nextName, filePath: targetFile, renamedFrom: existing.name };
  }

  if (findGlobalSkillByName(nextName)) {
    throw new ExtensionCrudError(`Skill "${nextName}" already exists`, 409);
  }
  const targetDir = path.join(rootDir, nextName);
  const targetFile = path.join(targetDir, "SKILL.md");
  assertPathStrictlyInside(rootDir, targetFile);
  if (fs.existsSync(targetFile)) {
    throw new ExtensionCrudError(`Skill file already exists: ${nextName}/SKILL.md`, 409);
  }
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(targetFile, markdown, "utf8");
  return { name: nextName, filePath: targetFile };
}

export function deleteGlobalSkill(name: string): { deletedName: string } {
  const rootDir = getGlobalSkillsDir();
  const existing = findGlobalSkillByName(name);
  if (!existing) {
    throw new ExtensionCrudError(`Global skill not found: ${name}`, 404);
  }
  assertPathStrictlyInside(rootDir, existing.filePath);
  const isDirSkill =
    path.basename(existing.filePath).toLowerCase() === "skill.md" &&
    path.resolve(existing.dirPath) !== path.resolve(rootDir);

  if (isDirSkill) {
    assertPathStrictlyInside(rootDir, existing.dirPath);
    fs.rmSync(existing.dirPath, { recursive: true, force: false });
  } else {
    fs.unlinkSync(existing.filePath);
  }
  return { deletedName: existing.name };
}

export function readGlobalRuleDetail(
  name: string,
  stored: StoredConfig,
): GlobalRuleDetail | null {
  const rule = findGlobalRuleByName(name);
  if (!rule) return null;
  assertPathStrictlyInside(getGlobalRulesDir(), rule.filePath);
  const parsed = parseRuleFrontmatter(rule.rawContent, rule.name);
  const pref = lookupRulePref(stored.rulePrefs, rule.name, "global", undefined);
  return {
    name: rule.name,
    description: parsed.description,
    content: parsed.body,
    filePath: rule.filePath,
    enabled: pref?.enabled ?? true,
    loadMode: pref?.loadMode ?? rule.defaultLoadMode,
  };
}

export function upsertGlobalRule(input: {
  name: string;
  originalName?: string;
  description: string;
  content: string;
}): { name: string; filePath: string; renamedFrom?: string } {
  const rootDir = getGlobalRulesDir();
  const nextName = input.name.trim();
  if (!nextName) {
    throw new ExtensionCrudError("Rule name is required", 400);
  }
  const markdown = serializeExtensionMarkdown(nextName, input.description, input.content);

  if (input.originalName) {
    const existing = findGlobalRuleByName(input.originalName);
    if (!existing) {
      throw new ExtensionCrudError(`Global rule not found: ${input.originalName}`, 404);
    }
    assertPathStrictlyInside(rootDir, existing.filePath);

    if (existing.name.toLowerCase() === nextName.toLowerCase()) {
      fs.writeFileSync(existing.filePath, markdown, "utf8");
      return {
        name: nextName,
        filePath: existing.filePath,
        renamedFrom: existing.name !== nextName ? existing.name : undefined,
      };
    }

    if (findGlobalRuleByName(nextName)) {
      throw new ExtensionCrudError(`Rule "${nextName}" already exists`, 409);
    }

    const isTopLevelDirRule =
      path.basename(existing.filePath).toLowerCase() === "rule.md" &&
      path.resolve(existing.dirPath) !== path.resolve(rootDir) &&
      path.resolve(path.dirname(existing.dirPath)) === path.resolve(rootDir);

    if (isTopLevelDirRule) {
      const targetDir = path.join(rootDir, nextName);
      assertPathStrictlyInside(rootDir, targetDir);
      if (fs.existsSync(targetDir)) {
        throw new ExtensionCrudError(`Target rule directory already exists: ${nextName}`, 409);
      }
      assertPathStrictlyInside(rootDir, existing.dirPath);
      fs.renameSync(existing.dirPath, targetDir);
      const targetFile = path.join(targetDir, path.basename(existing.filePath));
      assertPathStrictlyInside(rootDir, targetFile);
      fs.writeFileSync(targetFile, markdown, "utf8");
      return { name: nextName, filePath: targetFile, renamedFrom: existing.name };
    }

    const targetDir = path.dirname(existing.filePath);
    const targetFile = path.join(targetDir, `${nextName}.md`);
    assertPathStrictlyInside(rootDir, targetFile);
    if (fs.existsSync(targetFile)) {
      throw new ExtensionCrudError(`Rule "${nextName}" already exists`, 409);
    }
    fs.writeFileSync(targetFile, markdown, "utf8");
    fs.unlinkSync(existing.filePath);
    return { name: nextName, filePath: targetFile, renamedFrom: existing.name };
  }

  if (findGlobalRuleByName(nextName)) {
    throw new ExtensionCrudError(`Rule "${nextName}" already exists`, 409);
  }
  const targetFile = path.join(rootDir, `${nextName}.md`);
  assertPathStrictlyInside(rootDir, targetFile);
  if (fs.existsSync(targetFile)) {
    throw new ExtensionCrudError(`Rule file already exists: ${nextName}.md`, 409);
  }
  fs.mkdirSync(rootDir, { recursive: true });
  fs.writeFileSync(targetFile, markdown, "utf8");
  return { name: nextName, filePath: targetFile };
}

export function deleteGlobalRule(name: string): { deletedName: string } {
  const rootDir = getGlobalRulesDir();
  const existing = findGlobalRuleByName(name);
  if (!existing) {
    throw new ExtensionCrudError(`Global rule not found: ${name}`, 404);
  }
  assertPathStrictlyInside(rootDir, existing.filePath);
  const isDirRule =
    path.basename(existing.filePath).toLowerCase() === "rule.md" &&
    path.resolve(existing.dirPath) !== path.resolve(rootDir);

  if (isDirRule) {
    assertPathStrictlyInside(rootDir, existing.dirPath);
    fs.rmSync(existing.dirPath, { recursive: true, force: false });
  } else {
    fs.unlinkSync(existing.filePath);
  }
  return { deletedName: existing.name };
}

function escapeXmlAttr(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function formatActivatedSkillXml(skill: DiscoveredSkill, rawContent: string): string {
  let content = rawContent.trim();
  if (content.length > MAX_SKILL_CONTENT_BYTES) {
    content = `${content.slice(0, MAX_SKILL_CONTENT_BYTES)}\n\n[Truncated at ${MAX_SKILL_CONTENT_BYTES} chars]`;
  }
  return `<activated_skill name="${escapeXmlAttr(skill.name)}" command="/${escapeXmlAttr(skill.name)}" source="${escapeXmlAttr(skill.source)}" dir="${escapeXmlAttr(skill.dirPath)}" file="${escapeXmlAttr(skill.filePath)}">\n${content}\n</activated_skill>`;
}

function formatMandatoryRuleXml(rule: DiscoveredRule, rawContent: string): string {
  let content = rawContent.trim();
  if (content.length > MAX_RULE_CONTENT_BYTES) {
    content = `${content.slice(0, MAX_RULE_CONTENT_BYTES)}\n\n[Truncated at ${MAX_RULE_CONTENT_BYTES} chars]`;
  }
  return `<mandatory_rule name="${escapeXmlAttr(rule.name)}" source="${escapeXmlAttr(rule.source)}" file="${escapeXmlAttr(rule.filePath)}">\n${content}\n</mandatory_rule>`;
}

export interface ResolvedTurnExtensions {
  /** Workspace skills/rules index + mandatory rule details -> appended to effectiveSystemPrompt. */
  systemPromptAddition: string;
  /** Per-turn explicit invocations (/skill, /mcp:*) -> prepended to adapterPrompt. */
  turnPromptPrefix: string;
  /** Back-compat combined string (systemPromptAddition + turnPromptPrefix). */
  extensionsPromptAddition: string;
  mcpServers: McpServerRuntimeConfig[];
  activatedSkills: string[];
  explicitlyInvokedSkills: string[];
  mandatoryRules: string[];
  indexedSkills: string[];
  indexedRules: string[];
  activatedMcpServers: string[];
  requestedMcpTools: string[];
  projectSkillsError?: string;
  projectRulesError?: string;
}

export async function resolveTurnExtensions(params: {
  prompt: string;
  projectTarget?: SkillProjectTarget;
  workDir?: string;
  stored: StoredConfig;
  sfClient?: RemoteSkillFsClient;
  signal?: AbortSignal;
}): Promise<ResolvedTurnExtensions> {
  const configuredServers = Object.values(params.stored.mcpServers ?? {}).filter((s) => s.enabled);
  const serverByName = new Map(configuredServers.map((s) => [s.name.toLowerCase(), s]));

  const rawSkillTokens: string[] = [];
  const requestedMcpNames = new Set<string>();
  const requestedMcpTools: Array<{ server: string; tool: string }> = [];

  // Match slash commands at start or after whitespace: `/skill-name`, `/mcp:server`, `/mcp:server:tool`
  const tokenRegex = /(?:^|\s)\/([a-zA-Z0-9_.:-]+)(?=\s|$|[.,!?;:])/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRegex.exec(params.prompt)) !== null) {
    const raw = match[1]!;
    const lower = raw.toLowerCase();

    if (lower.startsWith("mcp:")) {
      const rest = raw.slice(4);
      const colonIdx = rest.indexOf(":");
      const srvKey = (colonIdx === -1 ? rest : rest.slice(0, colonIdx)).toLowerCase();
      const toolName = colonIdx === -1 ? "" : rest.slice(colonIdx + 1).trim();
      const server = serverByName.get(srvKey);
      if (server) {
        requestedMcpNames.add(server.name);
        if (toolName) {
          requestedMcpTools.push({ server: server.name, tool: toolName });
        }
      }
      continue;
    }

    rawSkillTokens.push(lower);
  }

  const target: SkillProjectTarget | undefined =
    params.projectTarget ??
    (params.workDir && fs.existsSync(params.workDir)
      ? { kind: "local", workDir: params.workDir }
      : undefined);

  const discovered = await discoverExtensionsInternal(
    target,
    { skillPrefs: params.stored.skillPrefs, rulePrefs: params.stored.rulePrefs },
    {
      sfClient: params.sfClient,
      forceRefresh: true,
      signal: params.signal,
    },
  );

  const enabledSkills = discovered.skills.filter((s) => s.enabled);
  const skillByToken = new Map<string, DiscoveredSkill & { rawContent: string }>();

  for (const skill of enabledSkills) {
    skillByToken.set(skill.name.toLowerCase(), skill);
  }
  for (const skill of enabledSkills) {
    for (const alias of skill.aliases ?? []) {
      const key = alias.toLowerCase();
      if (!skillByToken.has(key)) {
        skillByToken.set(key, skill);
      }
    }
  }

  const explicitSkills: Array<DiscoveredSkill & { rawContent: string }> = [];
  const seenExplicit = new Set<string>();
  for (const tokenLower of rawSkillTokens) {
    const matched = skillByToken.get(tokenLower);
    if (matched && !seenExplicit.has(matched.name)) {
      seenExplicit.add(matched.name);
      explicitSkills.push(matched);
    }
  }

  const enabledRules = discovered.rules.filter((r) => r.enabled);
  const mandatoryRules = enabledRules.filter((r) => r.loadMode === "always");
  const onDemandRules = enabledRules.filter((r) => r.loadMode !== "always");

  const systemSections: string[] = [];
  if (enabledSkills.length > 0 || onDemandRules.length > 0) {
    const isRemote = target?.kind === "remote";
    const indexLines: string[] = [
      "[WORKSPACE SKILLS & RULES]",
      "Available skills and on-demand rules are listed below with name, location, and a short summary.",
      isRemote
        ? "For project entries (.agents/...), read the referenced file on the remote node via `studio_node:node_read` ONLY when relevant to the user's request or requested directly. Do NOT read unrelated files up front."
        : "Read the referenced file ONLY when relevant to the user's request or requested directly. Do NOT read unrelated files up front.",
    ];

    if (enabledSkills.length > 0) {
      indexLines.push("", "Available skills (on-demand; user may also invoke directly via /<name>):");
      for (const s of enabledSkills) {
        const shortDesc = formatShortIndexDescription(s.description);
        const suffix = shortDesc ? ` — ${shortDesc}` : "";
        indexLines.push(
          isRemote && s.source === "global"
            ? `- ${s.name} (global; invoke /${s.name})${suffix}`
            : `- ${s.name} (${s.filePath})${suffix}`,
        );
      }
    }

    if (onDemandRules.length > 0) {
      indexLines.push("", "Available rules (on-demand — read when relevant to the task):");
      for (const r of onDemandRules) {
        const shortDesc = formatShortIndexDescription(r.description);
        const suffix = shortDesc ? ` — ${shortDesc}` : "";
        indexLines.push(
          isRemote && r.source === "global"
            ? `- ${r.name} (global)${suffix}`
            : `- ${r.name} (${r.filePath})${suffix}`,
        );
      }
    }

    systemSections.push(indexLines.join("\n"));
  }

  if (mandatoryRules.length > 0) {
    const blocks = mandatoryRules.map((rule) => formatMandatoryRuleXml(rule, rule.rawContent));
    systemSections.push(
      [
        "[MANDATORY RULES]",
        "The following rule(s) are mandatory for this workspace. You MUST follow them on every turn.",
        "",
        blocks.join("\n\n"),
      ].join("\n"),
    );
  }

  const systemPromptAddition = systemSections.join("\n\n");

  const turnPrefixBlocks: string[] = [];
  if (explicitSkills.length > 0) {
    const headerLines = [
      "[ACTIVATED SKILLS — MANDATORY INSTRUCTIONS]",
      `The user explicitly invoked the following skill(s) via slash command: ${explicitSkills.map((s) => `/${s.name}`).join(", ")}.`,
      "You MUST follow the workflow, rules, and instructions of each activated skill for this turn — do not ignore them or treat the /skill token as plain text.",
      "If a skill references supporting files (scripts/, references/, resources/, etc.), read or execute them relative to the skill's `dir` path (on remote node sessions, use studio_node:node_read / studio_node:node_list / studio_node:node_exec with paths relative to the project root).",
    ];

    turnPrefixBlocks.push(
      [
        headerLines.join("\n"),
        explicitSkills.map((s) => formatActivatedSkillXml(s, s.rawContent)).join("\n\n"),
      ].join("\n\n"),
    );
  }

  const mcpServers: McpServerRuntimeConfig[] = [];
  const activatedMcpServers: string[] = [];

  for (const srv of configuredServers) {
    const enabledForTurn = srv.loadMode === "always" || requestedMcpNames.has(srv.name);
    if (enabledForTurn) {
      activatedMcpServers.push(srv.name);
    }
    mcpServers.push({
      name: srv.name,
      transport: srv.transport,
      enabledForTurn,
      command: srv.command,
      args: srv.args,
      env: srv.env,
      url: srv.url,
      bearerTokenEnvVar: srv.bearerTokenEnvVar,
    });
  }

  if (requestedMcpNames.size > 0 || requestedMcpTools.length > 0) {
    const directives: string[] = [];
    if (requestedMcpNames.size > 0) {
      directives.push(
        `The user explicitly requested MCP server(s): ${[...requestedMcpNames].join(", ")}.`,
      );
    }
    if (requestedMcpTools.length > 0) {
      directives.push(
        `Prioritize using these MCP tool(s) when relevant: ${requestedMcpTools.map((t) => `${t.server}:${t.tool}`).join(", ")}.`,
      );
    }
    turnPrefixBlocks.push(`<requested_mcp_tools>\n${directives.join("\n")}\n</requested_mcp_tools>`);
  }

  const turnPromptPrefix = turnPrefixBlocks.join("\n\n");
  const extensionsPromptAddition = [systemPromptAddition, turnPromptPrefix]
    .filter(Boolean)
    .join("\n\n");

  return {
    systemPromptAddition,
    turnPromptPrefix,
    extensionsPromptAddition,
    mcpServers,
    activatedSkills: explicitSkills.map((s) => s.name),
    explicitlyInvokedSkills: explicitSkills.map((s) => s.name),
    mandatoryRules: mandatoryRules.map((r) => r.name),
    indexedSkills: enabledSkills.map((s) => s.name),
    indexedRules: onDemandRules.map((r) => r.name),
    activatedMcpServers,
    requestedMcpTools: requestedMcpTools.map((t) => `${t.server}:${t.tool}`),
    projectSkillsError: discovered.projectSkillsError,
    projectRulesError: discovered.projectRulesError,
  };
}

export interface McpTestResult {
  ok: boolean;
  tools: McpToolSummary[];
  error?: string;
  durationMs: number;
}

function parseMcpToolsPayload(result: unknown): McpToolSummary[] {
  if (!result || typeof result !== "object") return [];
  const rawTools = (result as Record<string, unknown>).tools;
  if (!Array.isArray(rawTools)) return [];
  const out: McpToolSummary[] = [];
  for (const item of rawTools) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.name === "string" && obj.name.trim()) {
      out.push({
        name: obj.name.trim(),
        description:
          typeof obj.description === "string" && obj.description.trim()
            ? obj.description.trim().slice(0, 220)
            : undefined,
      });
    }
  }
  return out;
}

async function testStdioMcpServer(cfg: McpServerConfig): Promise<McpToolSummary[]> {
  if (!cfg.command) throw new Error("Missing stdio command");

  return await new Promise<McpToolSummary[]>((resolve, reject) => {
    const child = spawn(cfg.command!, cfg.args ?? [], {
      env: { ...process.env, ...(cfg.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let buf = "";
    let stderrBuf = "";
    let settled = false;
    let initSentTools = false;

    const cleanup = () => {
      clearTimeout(timer);
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          if (!child.killed) child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 600).unref();
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (tools: McpToolSummary[]) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(tools);
    };

    const timer = setTimeout(() => {
      fail(
        new Error(
          `Timed out after ${MCP_TEST_TIMEOUT_MS / 1000}s waiting for MCP stdio response${stderrBuf ? `: ${stderrBuf.slice(0, 240)}` : ""}`,
        ),
      );
    }, MCP_TEST_TIMEOUT_MS);

    child.on("error", (err) => fail(err));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (stderrBuf.length < 2000) stderrBuf += chunk;
    });

    const sendRpc = (payload: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line) continue;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (msg.id === 1) {
          if (msg.error) {
            fail(new Error(`MCP initialize error: ${JSON.stringify(msg.error)}`));
            return;
          }
          if (!initSentTools) {
            initSentTools = true;
            sendRpc({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
            sendRpc({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
          }
        } else if (msg.id === 2) {
          if (msg.error) {
            fail(new Error(`MCP tools/list error: ${JSON.stringify(msg.error)}`));
            return;
          }
          succeed(parseMcpToolsPayload(msg.result));
          return;
        }
      }
    });

    child.on("close", (code) => {
      if (!settled) {
        fail(
          new Error(
            `MCP process exited (code ${String(code)}) before responding${stderrBuf ? `: ${stderrBuf.trim().slice(0, 240)}` : ""}`,
          ),
        );
      }
    });

    sendRpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "token-studio", version: "0.1.0" },
      },
    });
  });
}

async function parseHttpMcpResponse(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 260)}`);
  }
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("text/event-stream")) {
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i]!;
      if (l.startsWith("data:")) {
        const raw = l.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        try {
          return JSON.parse(raw) as Record<string, unknown>;
        } catch {
          // continue
        }
      }
    }
    throw new Error("Empty SSE response from MCP server");
  }
  return JSON.parse(text) as Record<string, unknown>;
}

async function testHttpMcpServer(cfg: McpServerConfig): Promise<McpToolSummary[]> {
  if (!cfg.url) throw new Error("Missing MCP server URL");
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (cfg.bearerTokenEnvVar) {
    const tokenVal = process.env[cfg.bearerTokenEnvVar]?.trim();
    if (!tokenVal) {
      throw new Error(`Environment variable ${cfg.bearerTokenEnvVar} is not set on server`);
    }
    headers.Authorization = `Bearer ${tokenVal}`;
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), MCP_TEST_TIMEOUT_MS);
  try {
    const initRes = await fetch(cfg.url, {
      method: "POST",
      headers,
      signal: ac.signal,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "token-studio", version: "0.1.0" },
        },
      }),
    });
    const sessionHeader = initRes.headers.get("mcp-session-id");
    const initJson = await parseHttpMcpResponse(initRes);
    if (initJson.error) {
      throw new Error(`MCP initialize error: ${JSON.stringify(initJson.error)}`);
    }

    const listHeaders = sessionHeader ? { ...headers, "mcp-session-id": sessionHeader } : headers;
    const listRes = await fetch(cfg.url, {
      method: "POST",
      headers: listHeaders,
      signal: ac.signal,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    });
    const listJson = await parseHttpMcpResponse(listRes);
    if (listJson.error) {
      throw new Error(`MCP tools/list error: ${JSON.stringify(listJson.error)}`);
    }
    return parseMcpToolsPayload(listJson.result);
  } finally {
    clearTimeout(timer);
  }
}

export async function testMcpServer(cfg: McpServerConfig): Promise<McpTestResult> {
  const startedAt = Date.now();
  try {
    const tools =
      cfg.transport === "stdio"
        ? await testStdioMcpServer(cfg)
        : await testHttpMcpServer(cfg);
    return { ok: true, tools, durationMs: Math.max(0, Date.now() - startedAt) };
  } catch (err) {
    return {
      ok: false,
      tools: [],
      error: err instanceof Error ? err.message : String(err),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
}
