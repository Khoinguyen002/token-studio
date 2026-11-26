import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DiscoveredSkill,
  McpServerConfig,
  McpServerRuntimeConfig,
  McpToolSummary,
  PublicMcpServerConfig,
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
  | { kind: "remote"; nodeId: string; projectPath: string; nodeName?: string }
  | { kind: "local"; workDir: string };

export interface DiscoverSkillsResult {
  skills: DiscoveredSkill[];
  projectSkillsDir?: string;
  projectSkillsError?: string;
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

interface CachedRemoteSkills {
  skills: InternalSkill[];
  fetchedAt: number;
}

const projectSkillsCache = new Map<string, CachedRemoteSkills>();

export function clearProjectSkillsCache(): void {
  projectSkillsCache.clear();
}

export function getGlobalSkillsDir(): string {
  return path.join(os.homedir(), ".agents", "skills");
}

export function getProjectSkillsDir(workDir: string): string {
  return path.join(workDir, ".agents", "skills");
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

/**
 * Parse YAML frontmatter (`--- ... ---`) from SKILL.md cleanly without external YAML deps.
 * Extracts `name` and `description` (supports quoted, unquoted, and multiline folded/block values).
 */
export function parseSkillFrontmatter(
  rawContent: string,
  fallbackName: string,
): { name: string; description: string; body: string } {
  const normalized = rawContent.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(normalized);
  if (!match) {
    const body = normalized.trim();
    return {
      name: normalizeSkillSlug(fallbackName, fallbackName),
      description: extractFallbackDescription(body),
      body,
    };
  }

  const frontmatter = match[1] ?? "";
  const body = (match[2] ?? "").trim();
  const lines = frontmatter.split(/\r?\n/);

  let rawName = fallbackName;
  let description = "";

  const stripQuotes = (val: string): string => {
    const trimmed = val.trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
    ) {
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

    if (key === "name" && rawVal) {
      rawName = stripQuotes(rawVal) || fallbackName;
      continue;
    }

    if (key === "description") {
      if (rawVal === ">" || rawVal === "|" || rawVal === ">-" || rawVal === "|-") {
        const collected: string[] = [];
        while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1]!)) {
          i += 1;
          collected.push(lines[i]!.trim());
        }
        description = collected.join(" ").trim();
      } else {
        description = stripQuotes(rawVal);
      }
    }
  }

  const name = normalizeSkillSlug(rawName, fallbackName);
  if (!description) {
    description = extractFallbackDescription(body);
  }
  return { name, description, body };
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

function isIgnoredSegment(seg: string): boolean {
  return !seg || seg.startsWith(".") || seg.startsWith("Icon") || seg === "node_modules";
}

/**
 * Collects candidate skill files from a directory listing relative to `.agents`.
 * Handles canonical `skills/<name>/SKILL.md`, nested `skills/<group>/<name>/SKILL.md`,
 * single-file `skills/<name>.md`, direct `<name>/SKILL.md`, and symlinked dir probes.
 */
export function collectSkillCandidatesFromTree(entries: TreeFsEntry[]): SkillTreeCandidate[] {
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

function buildSkillAliases(skillName: string, fallbackName: string): string[] {
  const fbSlug = normalizeSkillSlug(fallbackName, "");
  if (!fbSlug || fbSlug.toLowerCase() === skillName.toLowerCase()) {
    return [];
  }
  return [fbSlug];
}

function dedupeInternalSkillsByPriority(items: InternalSkill[]): InternalSkill[] {
  const byNameLower = new Map<string, InternalSkill>();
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
    try {
      const stat = fs.statSync(skillFile);
      if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES) continue;
      const buf = fs.readFileSync(skillFile);
      if (buf.length === 0 || isLikelyBinaryBuffer(buf)) continue;
      const content = buf.toString("utf8");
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
    } catch {
      // skip unreadable skill file
    }
  }

  return dedupeInternalSkillsByPriority(parsedList);
}

function scanLocalProjectSkills(workDir: string): InternalSkill[] {
  const agentsDir = path.join(workDir, ".agents");
  const entries = walkLocalDirTree(agentsDir, 4);
  if (entries.length === 0) return [];

  const candidates = collectSkillCandidatesFromTree(entries);
  const parsedList: InternalSkill[] = [];

  for (const cand of candidates) {
    const skillFile = path.join(agentsDir, ...cand.relInAgents.split("/"));
    try {
      const stat = fs.statSync(skillFile);
      if (!stat.isFile() || stat.size > MAX_SKILL_FILE_BYTES) continue;
      const buf = fs.readFileSync(skillFile);
      if (buf.length === 0 || isLikelyBinaryBuffer(buf)) continue;
      const content = buf.toString("utf8");
      const parsed = parseSkillFrontmatter(content, cand.fallbackName);
      parsedList.push({
        name: parsed.name,
        description: parsed.description,
        source: "project",
        filePath: skillFile,
        dirPath: path.join(workDir, ...cand.dirPath.split("/")),
        aliases: buildSkillAliases(parsed.name, cand.fallbackName),
        rawContent: content.replace(/^\uFEFF/, "").trim(),
      });
    } catch {
      // skip unreadable skill file
    }
  }

  return dedupeInternalSkillsByPriority(parsedList);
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

async function scanRemoteProjectSkills(params: {
  nodeId: string;
  projectPath: string;
  nodeName?: string;
  sfClient?: RemoteSkillFsClient;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<{ skills: InternalSkill[]; projectSkillsDir: string; error?: string }> {
  const normProject = normalizeNodePath(params.projectPath);
  const relAgents = normProject ? `${normProject}/.agents` : ".agents";
  const projectSkillsDir = params.nodeName ? `${params.nodeName}:${relAgents}` : relAgents;

  const scoped = resolveNodeScopedPath(params.projectPath, ".agents", false);
  if (!scoped.ok) {
    return { skills: [], projectSkillsDir, error: scoped.error };
  }

  if (!params.sfClient) {
    return { skills: [], projectSkillsDir, error: "Remote node client unavailable" };
  }

  const cacheKey = `${params.nodeId}\0${normProject}`;
  if (!params.forceRefresh) {
    const cached = projectSkillsCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < PROJECT_SKILLS_CACHE_TTL_MS) {
      return { skills: cached.skills, projectSkillsDir };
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
      projectSkillsDir,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (!treeRes.ok) {
    if (isNotExistError(treeRes.error)) {
      projectSkillsCache.set(cacheKey, { skills: [], fetchedAt: Date.now() });
      return { skills: [], projectSkillsDir };
    }
    return {
      skills: [],
      projectSkillsDir,
      error: treeRes.error || "Failed to scan .agents directory",
    };
  }

  const treeEntries: TreeFsEntry[] = (treeRes.entries ?? []).map((e) => ({
    path: e.path,
    name: e.name,
    type: e.type,
  }));
  const candidates = collectSkillCandidatesFromTree(treeEntries);

  const loaded = await mapWithConcurrency(
    candidates,
    REMOTE_SKILLS_READ_CONCURRENCY,
    async (cand): Promise<InternalSkill | null> => {
      try {
        const readRes = await params.sfClient!.fsRequest(
          params.nodeId,
          {
            op: "read",
            path: `${scoped.nodePath}/${cand.relInAgents}`,
          },
          REMOTE_SKILLS_TIMEOUT_MS,
          params.signal,
        );
        if (!readRes.ok || !readRes.content_b64) return null;
        if (typeof readRes.size === "number" && readRes.size > MAX_SKILL_FILE_BYTES) {
          return null;
        }
        const buf = Buffer.from(readRes.content_b64, "base64");
        if (buf.length === 0 || buf.length > MAX_SKILL_FILE_BYTES || isLikelyBinaryBuffer(buf)) {
          return null;
        }
        const text = buf.toString("utf8");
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
      } catch {
        return null;
      }
    },
  );

  const deduped = dedupeInternalSkillsByPriority(
    loaded.filter((item): item is InternalSkill => item !== null),
  );
  projectSkillsCache.set(cacheKey, { skills: deduped, fetchedAt: Date.now() });
  return { skills: deduped, projectSkillsDir };
}

function lookupSkillPref(
  prefs: Record<string, SkillPreference> | undefined,
  skill: InternalSkill,
): SkillPreference | undefined {
  if (!prefs) return undefined;
  if (prefs[skill.name]) return prefs[skill.name];

  const lowerName = skill.name.toLowerCase();
  for (const [k, v] of Object.entries(prefs)) {
    if (k.toLowerCase() === lowerName) return v;
  }
  for (const alias of skill.aliases) {
    if (prefs[alias]) return prefs[alias];
    const lowerAlias = alias.toLowerCase();
    for (const [k, v] of Object.entries(prefs)) {
      if (k.toLowerCase() === lowerAlias) return v;
    }
  }
  return undefined;
}

async function discoverSkillsInternal(
  target: SkillProjectTarget | undefined,
  prefs: Record<string, SkillPreference> | undefined,
  opts?: { sfClient?: RemoteSkillFsClient; forceRefresh?: boolean; signal?: AbortSignal },
): Promise<{
  skills: Array<DiscoveredSkill & { rawContent: string }>;
  projectSkillsDir?: string;
  projectSkillsError?: string;
}> {
  const byNameLower = new Map<string, InternalSkill>();

  for (const s of scanGlobalSkillsDirectory(getGlobalSkillsDir())) {
    byNameLower.set(s.name.toLowerCase(), s);
  }

  let projectSkillsDir: string | undefined;
  let projectSkillsError: string | undefined;

  if (target?.kind === "remote") {
    const remoteRes = await scanRemoteProjectSkills({
      nodeId: target.nodeId,
      projectPath: target.projectPath,
      nodeName: target.nodeName,
      sfClient: opts?.sfClient,
      forceRefresh: opts?.forceRefresh,
      signal: opts?.signal,
    });
    projectSkillsDir = remoteRes.projectSkillsDir;
    projectSkillsError = remoteRes.error;
    for (const s of remoteRes.skills) {
      byNameLower.set(s.name.toLowerCase(), s);
    }
  } else if (target?.kind === "local") {
    projectSkillsDir = path.join(target.workDir, ".agents");
    for (const s of scanLocalProjectSkills(target.workDir)) {
      byNameLower.set(s.name.toLowerCase(), s);
    }
  }

  const skills = [...byNameLower.values()]
    .map((s) => {
      const pref = lookupSkillPref(prefs, s);
      return {
        name: s.name,
        description: s.description,
        source: s.source,
        filePath: s.filePath,
        dirPath: s.dirPath,
        enabled: pref?.enabled ?? true,
        loadMode: pref?.loadMode ?? "on-demand",
        aliases: s.aliases.length > 0 ? s.aliases : undefined,
        nodeId: s.nodeId,
        rawContent: s.rawContent,
      };
    })
    .sort((a, b) => {
      if (a.source !== b.source) return a.source === "project" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

  return { skills, projectSkillsDir, projectSkillsError };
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
  const { skills, projectSkillsDir, projectSkillsError } = await discoverSkillsInternal(
    target,
    prefs,
    opts,
  );
  return {
    skills: skills.map(({ rawContent: _raw, ...pub }) => pub),
    projectSkillsDir,
    projectSkillsError,
  };
}

export async function listSlashCommands(
  target: SkillProjectTarget | undefined,
  stored: StoredConfig,
  opts?: { sfClient?: RemoteSkillFsClient; forceRefresh?: boolean; signal?: AbortSignal },
): Promise<ListSlashCommandsResult> {
  const items: SlashCommandItem[] = [];
  const discovered = await discoverSkillsInternal(target, stored.skillPrefs, opts);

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
      loadMode: skill.loadMode,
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

export interface ResolvedTurnExtensions {
  /** Stable across turns (always-on skills) -> appended to effectiveSystemPrompt. */
  systemPromptAddition: string;
  /** Per-turn explicit invocations (/skill, /mcp:*) -> prepended to adapterPrompt. */
  turnPromptPrefix: string;
  /** Back-compat combined string (systemPromptAddition + turnPromptPrefix). */
  extensionsPromptAddition: string;
  mcpServers: McpServerRuntimeConfig[];
  activatedSkills: string[];
  explicitlyInvokedSkills: string[];
  activatedMcpServers: string[];
  requestedMcpTools: string[];
  projectSkillsError?: string;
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

  const hasCandidateSkillTokens = rawSkillTokens.length > 0;
  const hasAlwaysSkillPref = Object.values(params.stored.skillPrefs ?? {}).some(
    (p) => p.enabled !== false && p.loadMode === "always",
  );

  let projectSkillsError: string | undefined;
  const explicitSkills: Array<DiscoveredSkill & { rawContent: string }> = [];
  const alwaysSkills: Array<DiscoveredSkill & { rawContent: string }> = [];

  if (hasCandidateSkillTokens || hasAlwaysSkillPref) {
    const target: SkillProjectTarget | undefined =
      params.projectTarget ??
      (params.workDir && fs.existsSync(params.workDir)
        ? { kind: "local", workDir: params.workDir }
        : undefined);

    const discovered = await discoverSkillsInternal(target, params.stored.skillPrefs, {
      sfClient: params.sfClient,
      forceRefresh: true,
      signal: params.signal,
    });
    projectSkillsError = discovered.projectSkillsError;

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

    const seenExplicit = new Set<string>();
    for (const tokenLower of rawSkillTokens) {
      const matched = skillByToken.get(tokenLower);
      if (matched && !seenExplicit.has(matched.name)) {
        seenExplicit.add(matched.name);
        explicitSkills.push(matched);
      }
    }

    for (const skill of enabledSkills) {
      if (skill.loadMode === "always") {
        alwaysSkills.push(skill);
      }
    }
  }

  let systemPromptAddition = "";
  if (alwaysSkills.length > 0) {
    const blocks = alwaysSkills.map((skill) => formatActivatedSkillXml(skill, skill.rawContent));
    systemPromptAddition = [
      "[ALWAYS-ACTIVE SKILLS]",
      "The following skill(s) are always active for this workspace. Follow their instructions whenever relevant to the user's request. If a skill references supporting files (scripts/, references/, resources/, etc.), access them relative to the skill's `dir` path shown below (on remote node sessions, use studio_node:node_read / studio_node:node_list / studio_node:node_exec with paths relative to the project root).",
      "",
      blocks.join("\n\n"),
    ].join("\n");
  }

  const turnPrefixBlocks: string[] = [];
  if (explicitSkills.length > 0) {
    const alwaysSet = new Set(alwaysSkills.map((s) => s.name));
    const onDemandExplicit = explicitSkills.filter((s) => !alwaysSet.has(s.name));
    const alwaysExplicit = explicitSkills.filter((s) => alwaysSet.has(s.name));

    const headerLines = [
      "[ACTIVATED SKILLS — MANDATORY INSTRUCTIONS]",
      `The user explicitly invoked the following skill(s) via slash command: ${explicitSkills.map((s) => `/${s.name}`).join(", ")}.`,
      "You MUST follow the workflow, rules, and instructions of each activated skill for this turn — do not ignore them or treat the /skill token as plain text.",
      "If a skill references supporting files (scripts/, references/, resources/, etc.), read or execute them relative to the skill's `dir` path (on remote node sessions, use studio_node:node_read / studio_node:node_list / studio_node:node_exec with paths relative to the project root).",
    ];
    if (alwaysExplicit.length > 0) {
      headerLines.push(
        `Already loaded in your system instructions ([ALWAYS-ACTIVE SKILLS]): ${alwaysExplicit.map((s) => `/${s.name}`).join(", ")} — prioritize and apply them for this turn.`,
      );
    }

    const parts = [headerLines.join("\n")];
    if (onDemandExplicit.length > 0) {
      parts.push(onDemandExplicit.map((s) => formatActivatedSkillXml(s, s.rawContent)).join("\n\n"));
    }
    turnPrefixBlocks.push(parts.join("\n\n"));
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

  const activatedSet = new Set<string>();
  for (const s of alwaysSkills) activatedSet.add(s.name);
  for (const s of explicitSkills) activatedSet.add(s.name);

  return {
    systemPromptAddition,
    turnPromptPrefix,
    extensionsPromptAddition,
    mcpServers,
    activatedSkills: [...activatedSet],
    explicitlyInvokedSkills: explicitSkills.map((s) => s.name),
    activatedMcpServers,
    requestedMcpTools: requestedMcpTools.map((t) => `${t.server}:${t.tool}`),
    projectSkillsError,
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
