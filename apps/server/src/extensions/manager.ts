import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  DiscoveredRule,
  DiscoveredSkill,
  ExtensionLoadMode,
  ExtensionScope,
  McpPrefOverride,
  McpRunOn,
  McpScope,
  McpServerConfig,
  McpServerRuntimeConfig,
  McpSourceKind,
  McpTestCacheEntry,
  McpToolSummary,
  PublicMcpSecretEntry,
  PublicMcpServerConfig,
  RulePreference,
  SkillPreference,
  SlashCommandItem,
} from "@studio/protocol";
import { isValidMcpUrl, McpServerNameSchema } from "@studio/protocol";
import type { StoredConfig } from "../config.js";
import {
  isLikelyBinaryBuffer,
  normalizeNodePath,
  resolveNodeScopedPath,
} from "../nodes/paths.js";
import type { SfClient } from "../nodes/sf-client.js";
import {
  BUILTIN_RULES,
  BUILTIN_SKILLS,
  findBuiltinRuleByName,
  findBuiltinSkillByName,
  getBuiltinMcpServers,
  isBuiltinRuleName,
  isBuiltinSkillName,
} from "./builtins.js";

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
  source: "builtin" | "global" | "project";
  filePath: string;
  dirPath: string;
  aliases: string[];
  nodeId?: string;
  rawContent: string;
}

interface InternalRule {
  name: string;
  description: string;
  source: "builtin" | "global" | "project";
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

interface RepoDiscoveredMcp {
  config: McpServerConfig;
  source: "project-repo-root" | "project-repo-agents";
  sourceFile: string;
}

interface CachedProjectMcp {
  servers: RepoDiscoveredMcp[];
  files: string[];
  error?: string;
  fetchedAt: number;
}

const projectAgentsCache = new Map<string, CachedRemoteAgents>();
const projectMcpCache = new Map<string, CachedProjectMcp>();

export function clearProjectSkillsCache(): void {
  projectAgentsCache.clear();
  projectMcpCache.clear();
}

export function clearProjectExtensionsCache(): void {
  projectAgentsCache.clear();
  projectMcpCache.clear();
}

export function getGlobalAgentsRootDir(): string {
  const override = process.env.STUDIO_AGENTS_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), ".agents");
}

export function getGlobalSkillsDir(): string {
  return path.join(getGlobalAgentsRootDir(), "skills");
}

export function getProjectSkillsDir(workDir: string): string {
  return path.join(workDir, ".agents", "skills");
}

export function getGlobalRulesDir(): string {
  return path.join(getGlobalAgentsRootDir(), "rules");
}

export function getProjectRulesDir(workDir: string): string {
  return path.join(workDir, ".agents", "rules");
}

export const RESERVED_MCP_NAMES = new Set([
  "studio_tasks",
  "studio_node",
  "studio_mcp",
  "studio_conversations",
  "studio_subagent",
  "studio_todo",
  "studio_widgets",
  "studio_sf",
]);
const VAR_REF_REGEX = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const MAX_MCP_FILE_BYTES = 256_000;

function isSensitiveEnvKey(key: string): boolean {
  return /(key|token|secret|pass|pwd|auth|cred|private)/i.test(key);
}

function isSensitiveHeaderKey(key: string): boolean {
  return /(authorization|api[-_]?key|token|secret|cookie|pass|auth|cred|private)/i.test(key);
}

/** Keep `${VAR}` templates visible in UI/raw JSON as long as no inline secret text is mixed in. */
function isPlaceholderOnlyValue(value: string): boolean {
  if (!value.includes("${")) return false;
  const remainder = value.replace(VAR_REF_REGEX, "").trim();
  return /^(?:Bearer|Basic|Token|Api-?Key)?[\s:/.,=-]*$/i.test(remainder);
}

function maskKeyValueEntries(
  map: Record<string, string> | undefined,
  sensitivePred: (key: string) => boolean,
): Array<{ key: string; value: string; masked: boolean }> {
  return Object.entries(map ?? {}).map(([key, value]) => {
    const masked = sensitivePred(key) && value.length > 0 && !isPlaceholderOnlyValue(value);
    return {
      key,
      value: masked ? KEEP_SECRET_PLACEHOLDER : value,
      masked,
    };
  });
}

function mergeKeyValueEntries(
  entries: Array<{ key: string; value: string }> | undefined,
  existingMap?: Record<string, string>,
): Record<string, string> | undefined {
  if (!entries || entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const entry of entries) {
    const k = entry.key.trim();
    if (!k) continue;
    if (entry.value === KEEP_SECRET_PLACEHOLDER && existingMap && k in existingMap) {
      out[k] = existingMap[k]!;
    } else {
      out[k] = entry.value;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function mergeMcpEnvEntries(
  entries: Array<{ key: string; value: string }> | undefined,
  existingEnv?: Record<string, string>,
): Record<string, string> | undefined {
  return mergeKeyValueEntries(entries, existingEnv);
}

export function mergeMcpHeaderEntries(
  entries: Array<{ key: string; value: string }> | undefined,
  existingHeaders?: Record<string, string>,
): Record<string, string> | undefined {
  return mergeKeyValueEntries(entries, existingHeaders);
}

export function buildMcpPrefKey(scope: McpScope, name: string, scopeId?: string): string {
  const id = scopeId?.trim();
  if (scope === "node" && id) return `node:${id}:${name}`;
  if (scope === "project" && id) return `project:${id}:${name}`;
  return `global:${name}`;
}

export function applyBuiltinMcpPrefs(
  builtins: PublicMcpServerConfig[],
  stored: StoredConfig,
): PublicMcpServerConfig[] {
  return builtins.map((srv) => {
    const pref = findScopedPrefByKey(stored.mcpPrefs, buildMcpPrefKey("global", srv.name));
    if (!pref) return srv;
    const enabled = pref.enabled !== undefined ? pref.enabled : srv.enabled;
    const loadMode = pref.loadMode !== undefined ? pref.loadMode : srv.loadMode;
    const alias =
      pref.alias !== undefined ? (pref.alias.trim() ? pref.alias.trim() : undefined) : srv.alias;
    const hasPrefOverride =
      pref.enabled !== undefined || pref.loadMode !== undefined || pref.alias !== undefined;
    return {
      ...srv,
      enabled,
      loadMode,
      alias,
      hasPrefOverride,
    };
  });
}

export function buildMcpSecretScopeKey(scope: McpScope, scopeId?: string): string {
  const id = scopeId?.trim();
  if (scope === "node" && id) return `node:${id}`;
  if (scope === "project" && id) return `project:${id}`;
  return "global";
}

export function defaultMcpRunOn(scope: McpScope, transport: "stdio" | "http"): McpRunOn {
  if (transport === "http") return "hub";
  return scope === "global" ? "hub" : "node";
}

export function computeMcpCommandHash(srv: {
  command?: string;
  args?: string[];
  cwd?: string;
}): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        command: srv.command ?? "",
        args: srv.args ?? [],
        cwd: srv.cwd ?? "",
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

export function getScopeMcpServersBucket(
  stored: StoredConfig,
  scope: McpScope,
  scopeId?: string,
): Record<string, McpServerConfig> {
  if (scope === "global") return stored.mcpServers ?? {};
  const id = scopeId?.trim();
  if (!id) return {};
  if (scope === "node") return stored.nodeMcpServers?.[id] ?? {};
  return stored.projectMcpServers?.[id] ?? {};
}

export function setScopeMcpServersBucket(
  stored: StoredConfig,
  scope: McpScope,
  scopeId: string | undefined,
  nextBucket: Record<string, McpServerConfig>,
): Partial<StoredConfig> {
  if (scope === "global") {
    return { mcpServers: nextBucket };
  }
  const id = scopeId?.trim();
  if (!id) {
    throw new ExtensionCrudError(`${scope} ID is required`, 400);
  }
  if (scope === "node") {
    const nextAll = { ...(stored.nodeMcpServers ?? {}) };
    if (Object.keys(nextBucket).length === 0) {
      delete nextAll[id];
    } else {
      nextAll[id] = nextBucket;
    }
    return { nodeMcpServers: nextAll };
  }
  const nextAll = { ...(stored.projectMcpServers ?? {}) };
  if (Object.keys(nextBucket).length === 0) {
    delete nextAll[id];
  } else {
    nextAll[id] = nextBucket;
  }
  return { projectMcpServers: nextAll };
}

function collectVarsFromText(text: string | undefined, out: Set<string>): void {
  if (!text) return;
  VAR_REF_REGEX.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = VAR_REF_REGEX.exec(text)) !== null) {
    if (m[1]) out.add(m[1]);
  }
}

export function extractMcpReferencedVars(
  cfg: Pick<McpServerConfig, "command" | "args" | "env" | "cwd" | "url" | "headers">,
): string[] {
  const vars = new Set<string>();
  collectVarsFromText(cfg.command, vars);
  for (const arg of cfg.args ?? []) collectVarsFromText(arg, vars);
  collectVarsFromText(cfg.cwd, vars);
  for (const val of Object.values(cfg.env ?? {})) collectVarsFromText(val, vars);
  collectVarsFromText(cfg.url, vars);
  for (const val of Object.values(cfg.headers ?? {})) collectVarsFromText(val, vars);
  return [...vars].sort((a, b) => a.localeCompare(b));
}

export function resolveSecretLookupMap(
  stored: StoredConfig,
  ctx: { nodeId?: string; projectId?: string },
): Map<string, { value: string; scope: McpScope }> {
  const out = new Map<string, { value: string; scope: McpScope }>();
  const addBucket = (bucket: Record<string, string> | undefined, scope: McpScope) => {
    if (!bucket) return;
    for (const [k, v] of Object.entries(bucket)) {
      if (k && typeof v === "string") {
        out.set(k, { value: v, scope });
      }
    }
  };
  addBucket(stored.mcpSecrets?.global, "global");
  if (ctx.nodeId?.trim()) {
    addBucket(stored.mcpSecrets?.[buildMcpSecretScopeKey("node", ctx.nodeId)], "node");
  }
  if (ctx.projectId?.trim()) {
    addBucket(stored.mcpSecrets?.[buildMcpSecretScopeKey("project", ctx.projectId)], "project");
  }
  return out;
}

function interpolateMcpTemplate(
  raw: string,
  secrets: Map<string, { value: string }>,
  allowHubProcessEnv: boolean,
  missing: Set<string>,
): { value: string; hadUnresolvedVar: boolean } {
  let hadUnresolvedVar = false;
  const value = raw.replace(VAR_REF_REGEX, (full, varName: string) => {
    const secretHit = secrets.get(varName);
    if (secretHit !== undefined) {
      return secretHit.value;
    }
    if (allowHubProcessEnv) {
      const envHit = process.env[varName];
      if (envHit !== undefined) return envHit;
    }
    hadUnresolvedVar = true;
    missing.add(varName);
    return full;
  });
  return { value, hadUnresolvedVar };
}

export function resolveMcpServerRuntimeVars(
  cfg: McpServerConfig,
  runOn: McpRunOn,
  stored: StoredConfig,
  ctx: { nodeId?: string; projectId?: string },
): {
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  expandEnvKeys: string[];
  url?: string;
  headers?: Record<string, string>;
  referencedVars: string[];
  missingVars: string[];
} {
  const secrets = resolveSecretLookupMap(stored, ctx);
  const allowHubProcessEnv = runOn === "hub";
  const missing = new Set<string>();
  const expandEnvKeys: string[] = [];
  const referencedVars = extractMcpReferencedVars(cfg);

  const command = cfg.command
    ? interpolateMcpTemplate(cfg.command, secrets, allowHubProcessEnv, missing).value
    : undefined;
  const args = cfg.args
    ? cfg.args.map((a) => interpolateMcpTemplate(a, secrets, allowHubProcessEnv, missing).value)
    : undefined;
  const cwd = cfg.cwd
    ? interpolateMcpTemplate(cfg.cwd, secrets, allowHubProcessEnv, missing).value
    : undefined;
  const url = cfg.url
    ? interpolateMcpTemplate(cfg.url, secrets, allowHubProcessEnv, missing).value
    : undefined;

  let env: Record<string, string> | undefined;
  if (cfg.env && Object.keys(cfg.env).length > 0) {
    env = {};
    for (const [k, rawVal] of Object.entries(cfg.env)) {
      const res = interpolateMcpTemplate(rawVal, secrets, allowHubProcessEnv, missing);
      env[k] = res.value;
      if (runOn === "node" && res.hadUnresolvedVar) {
        expandEnvKeys.push(k);
      }
    }
  }

  let headers: Record<string, string> | undefined;
  if (cfg.headers && Object.keys(cfg.headers).length > 0) {
    headers = {};
    for (const [k, rawVal] of Object.entries(cfg.headers)) {
      headers[k] = interpolateMcpTemplate(rawVal, secrets, true, missing).value;
    }
  }

  if (cfg.transport === "http" && cfg.bearerTokenEnvVar) {
    if (!referencedVars.includes(cfg.bearerTokenEnvVar)) {
      referencedVars.push(cfg.bearerTokenEnvVar);
      referencedVars.sort((a, b) => a.localeCompare(b));
    }
    const secretHit = secrets.get(cfg.bearerTokenEnvVar)?.value;
    const procHit = process.env[cfg.bearerTokenEnvVar]?.trim();
    if (!secretHit && !procHit) {
      missing.add(cfg.bearerTokenEnvVar);
    } else if (secretHit && (!headers || !Object.keys(headers).some((h) => h.toLowerCase() === "authorization"))) {
      headers = { ...(headers ?? {}), Authorization: `Bearer ${secretHit}` };
    }
  }

  return {
    command,
    args,
    cwd,
    env,
    expandEnvKeys,
    url,
    headers,
    referencedVars,
    missingVars: [...missing].sort((a, b) => a.localeCompare(b)),
  };
}

export function collectMcpSecretsForRedaction(
  stored: StoredConfig,
): Array<{ value: string; mask: string }> {
  const out: Array<{ value: string; mask: string }> = [];
  const maskVal = (val: string) =>
    val.length <= 10 ? "[REDACTED_MCP_SECRET]" : `${val.slice(0, 4)}…${val.slice(-4)}`;

  for (const bucket of Object.values(stored.mcpSecrets ?? {})) {
    for (const val of Object.values(bucket ?? {})) {
      if (typeof val === "string" && val.length >= 4) {
        out.push({ value: val, mask: maskVal(val) });
      }
    }
  }

  const scanServers = (bucket: Record<string, McpServerConfig> | undefined) => {
    for (const srv of Object.values(bucket ?? {})) {
      for (const [k, v] of Object.entries(srv.env ?? {})) {
        if (v && v.length >= 6 && isSensitiveEnvKey(k) && !isPlaceholderOnlyValue(v)) {
          out.push({ value: v, mask: maskVal(v) });
        }
      }
      for (const [k, v] of Object.entries(srv.headers ?? {})) {
        if (v && v.length >= 6 && isSensitiveHeaderKey(k) && !isPlaceholderOnlyValue(v)) {
          out.push({ value: v, mask: maskVal(v) });
        }
      }
    }
  };
  scanServers(stored.mcpServers);
  for (const bucket of Object.values(stored.nodeMcpServers ?? {})) scanServers(bucket);
  for (const bucket of Object.values(stored.projectMcpServers ?? {})) scanServers(bucket);
  return out;
}

export interface ToPublicMcpMeta {
  scope?: McpScope;
  source?: McpSourceKind;
  sourceFile?: string;
  runOn?: McpRunOn;
  inherited?: boolean;
  hasPrefOverride?: boolean;
  overridesScope?: McpScope;
  needsApproval?: boolean;
  commandHash?: string;
  referencedVars?: string[];
  missingVars?: string[];
  editable?: boolean;
  cachedTools?: McpToolSummary[];
  lastTestedAt?: number;
  lastTestError?: string;
}

export function toPublicMcpServer(
  cfg: McpServerConfig,
  meta?: ToPublicMcpMeta,
): PublicMcpServerConfig {
  const scope = meta?.scope ?? "global";
  const runOn = meta?.runOn ?? cfg.runOn ?? defaultMcpRunOn(scope, cfg.transport);
  return {
    name: cfg.name,
    transport: cfg.transport,
    enabled: cfg.enabled,
    loadMode: cfg.loadMode,
    runOn,
    explicitRunOn: cfg.runOn,
    scope,
    source: meta?.source ?? "global",
    sourceFile: meta?.sourceFile,
    inherited: meta?.inherited,
    hasPrefOverride: meta?.hasPrefOverride,
    overridesScope: meta?.overridesScope,
    needsApproval: meta?.needsApproval,
    commandHash: meta?.commandHash,
    referencedVars: meta?.referencedVars ?? extractMcpReferencedVars(cfg),
    missingVars: meta?.missingVars ?? [],
    editable: meta?.editable ?? true,
    ...(cfg.alias ? { alias: cfg.alias } : {}),
    ...(cfg.description ? { description: cfg.description } : {}),
    ...(cfg.instructions ? { instructions: cfg.instructions } : {}),
    command: cfg.command,
    args: cfg.args ?? [],
    cwd: cfg.cwd,
    envEntries: maskKeyValueEntries(cfg.env, isSensitiveEnvKey),
    url: cfg.url,
    headerEntries: maskKeyValueEntries(cfg.headers, isSensitiveHeaderKey),
    bearerTokenEnvVar: cfg.bearerTokenEnvVar,
    cachedTools: meta?.cachedTools ?? cfg.cachedTools ?? [],
    lastTestedAt: meta?.lastTestedAt ?? cfg.lastTestedAt,
    lastTestError: meta?.lastTestError ?? cfg.lastTestError,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function parseStringMapField(
  raw: unknown,
  fieldLabel: string,
  serverName: string,
  existingMap?: Record<string, string>,
): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new ExtensionCrudError(
      `MCP "${serverName}": "${fieldLabel}" must be a JSON object`,
      400,
    );
  }
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    const k = rawKey.trim();
    if (!k) continue;
    if (typeof rawVal !== "string") {
      throw new ExtensionCrudError(
        `MCP "${serverName}": ${fieldLabel}.${k} must be a string`,
        400,
      );
    }
    if (rawVal === KEEP_SECRET_PLACEHOLDER && existingMap && k in existingMap) {
      out[k] = existingMap[k]!;
    } else {
      out[k] = rawVal;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parseRawMcpConfigJson(
  rawJson: string,
  existingServers?: Record<string, McpServerConfig>,
): Record<string, McpServerConfig> {
  let parsedRoot: unknown;
  try {
    parsedRoot = JSON.parse(rawJson.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new ExtensionCrudError(
      `Invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      400,
    );
  }
  if (!isPlainObject(parsedRoot) || !isPlainObject(parsedRoot.mcpServers)) {
    throw new ExtensionCrudError('Config must be a JSON object with a "mcpServers" object', 400);
  }

  const out: Record<string, McpServerConfig> = {};
  const seenLower = new Set<string>();

  for (const [rawKey, rawEntry] of Object.entries(parsedRoot.mcpServers)) {
    const name = rawKey.trim();
    const nameRes = McpServerNameSchema.safeParse(name);
    if (!nameRes.success) {
      throw new ExtensionCrudError(
        `Invalid MCP server name "${rawKey}": ${nameRes.error.issues[0]?.message ?? "invalid name"}`,
        400,
      );
    }
    const lower = name.toLowerCase();
    if (RESERVED_MCP_NAMES.has(lower)) {
      throw new ExtensionCrudError(`MCP name "${name}" is reserved`, 400);
    }
    if (seenLower.has(lower)) {
      throw new ExtensionCrudError(`Duplicate MCP server name (case-insensitive): "${name}"`, 400);
    }
    seenLower.add(lower);

    if (!isPlainObject(rawEntry)) {
      throw new ExtensionCrudError(`MCP "${name}" entry must be an object`, 400);
    }

    const command = typeof rawEntry.command === "string" ? rawEntry.command.trim() : "";
    const urlVal =
      typeof rawEntry.url === "string"
        ? rawEntry.url.trim()
        : typeof rawEntry.serverUrl === "string"
          ? rawEntry.serverUrl.trim()
          : "";

    if (command && urlVal) {
      throw new ExtensionCrudError(
        `MCP "${name}" cannot specify both "command" (stdio) and "url"/"serverUrl" (http)`,
        400,
      );
    }
    if (!command && !urlVal) {
      throw new ExtensionCrudError(
        `MCP "${name}" must specify either "command" (stdio) or "url"/"serverUrl" (http)`,
        400,
      );
    }

    const existing =
      existingServers?.[name] ??
      Object.values(existingServers ?? {}).find((s) => s.name.toLowerCase() === lower);

    const transport: "stdio" | "http" = command ? "stdio" : "http";
    if (typeof rawEntry.type === "string") {
      const t = rawEntry.type.trim().toLowerCase();
      if (t !== "stdio" && t !== "http" && t !== "streamable-http" && t !== "streamablehttp") {
        throw new ExtensionCrudError(
          `MCP "${name}": unsupported type "${rawEntry.type}" (use stdio or Streamable HTTP)`,
          400,
        );
      }
    }

    let enabled = true;
    if (typeof rawEntry.disabled === "boolean") {
      enabled = !rawEntry.disabled;
    } else if (typeof rawEntry.enabled === "boolean") {
      enabled = rawEntry.enabled;
    }

    let loadMode: ExtensionLoadMode = "on-demand";
    if (rawEntry.loadMode !== undefined) {
      if (rawEntry.loadMode !== "always" && rawEntry.loadMode !== "on-demand") {
        throw new ExtensionCrudError(
          `MCP "${name}": loadMode must be "always" or "on-demand"`,
          400,
        );
      }
      loadMode = rawEntry.loadMode;
    }

    let runOn: McpRunOn | undefined;
    if (rawEntry.runOn !== undefined) {
      if (rawEntry.runOn !== "hub" && rawEntry.runOn !== "node") {
        throw new ExtensionCrudError(`MCP "${name}": runOn must be "hub" or "node"`, 400);
      }
      runOn = rawEntry.runOn;
    }

    let alias: string | undefined;
    if (rawEntry.alias !== undefined) {
      if (typeof rawEntry.alias !== "string") {
        throw new ExtensionCrudError(`MCP "${name}": "alias" must be a string`, 400);
      }
      const cleanAlias = rawEntry.alias.trim();
      if (cleanAlias) {
        if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleanAlias)) {
          throw new ExtensionCrudError(
            `MCP "${name}": "alias" must contain only letters, numbers, hyphens, and underscores`,
            400,
          );
        }
        alias = cleanAlias;
      }
    }

    let description: string | undefined;
    if (rawEntry.description !== undefined) {
      if (typeof rawEntry.description !== "string") {
        throw new ExtensionCrudError(`MCP "${name}": "description" must be a string`, 400);
      }
      const cleanDesc = rawEntry.description.trim();
      if (cleanDesc) {
        if (cleanDesc.length > 500) {
          throw new ExtensionCrudError(
            `MCP "${name}": "description" exceeds 500 characters`,
            400,
          );
        }
        description = cleanDesc;
      }
    }

    let instructions: string | undefined;
    if (rawEntry.instructions !== undefined) {
      if (typeof rawEntry.instructions !== "string") {
        throw new ExtensionCrudError(`MCP "${name}": "instructions" must be a string`, 400);
      }
      const cleanInst = rawEntry.instructions.trim();
      if (cleanInst) {
        if (cleanInst.length > 32_000) {
          throw new ExtensionCrudError(
            `MCP "${name}": "instructions" exceeds 32,000 characters`,
            400,
          );
        }
        instructions = cleanInst;
      }
    }

    if (transport === "stdio") {
      let args: string[] | undefined;
      if (rawEntry.args !== undefined) {
        if (!Array.isArray(rawEntry.args) || rawEntry.args.some((a) => typeof a !== "string")) {
          throw new ExtensionCrudError(`MCP "${name}": "args" must be an array of strings`, 400);
        }
        args = rawEntry.args.filter((a) => a.length > 0);
      }
      const cwd =
        typeof rawEntry.cwd === "string" && rawEntry.cwd.trim() ? rawEntry.cwd.trim() : undefined;
      const env = parseStringMapField(rawEntry.env, "env", name, existing?.env);
      out[name] = {
        name,
        transport: "stdio",
        enabled,
        loadMode,
        ...(runOn ? { runOn } : {}),
        ...(alias ? { alias } : {}),
        ...(description ? { description } : {}),
        ...(instructions ? { instructions } : {}),
        command,
        ...(args && args.length > 0 ? { args } : {}),
        ...(env ? { env } : {}),
        ...(cwd ? { cwd } : {}),
        cachedTools: existing?.cachedTools,
        lastTestedAt: existing?.lastTestedAt,
        lastTestError: existing?.lastTestError,
      };
    } else {
      if (!isValidMcpUrl(urlVal)) {
        throw new ExtensionCrudError(
          `MCP "${name}": invalid URL "${urlVal}" (must start with http:// or https://)`,
          400,
        );
      }
      const headers = parseStringMapField(rawEntry.headers, "headers", name, existing?.headers);
      let bearerTokenEnvVar: string | undefined;
      if (typeof rawEntry.bearerTokenEnvVar === "string" && rawEntry.bearerTokenEnvVar.trim()) {
        const bv = rawEntry.bearerTokenEnvVar.trim();
        if (!/^[A-Z0-9_]+$/.test(bv)) {
          throw new ExtensionCrudError(
            `MCP "${name}": bearerTokenEnvVar must be UPPER_SNAKE_CASE`,
            400,
          );
        }
        bearerTokenEnvVar = bv;
      }
      out[name] = {
        name,
        transport: "http",
        enabled,
        loadMode,
        ...(runOn ? { runOn } : {}),
        ...(alias ? { alias } : {}),
        ...(description ? { description } : {}),
        ...(instructions ? { instructions } : {}),
        url: urlVal,
        ...(headers ? { headers } : {}),
        ...(bearerTokenEnvVar ? { bearerTokenEnvVar } : {}),
        cachedTools: existing?.cachedTools,
        lastTestedAt: existing?.lastTestedAt,
        lastTestError: existing?.lastTestError,
      };
    }
  }

  return out;
}

export function formatRawMcpConfigJson(
  servers: Record<string, McpServerConfig> | undefined,
): string {
  const mcpServers: Record<string, Record<string, unknown>> = {};
  const sorted = Object.values(servers ?? {}).sort((a, b) => a.name.localeCompare(b.name));

  for (const srv of sorted) {
    const entry: Record<string, unknown> = {};
    if (srv.transport === "stdio") {
      entry.command = srv.command ?? "";
      if (srv.args && srv.args.length > 0) entry.args = srv.args;
      if (srv.cwd) entry.cwd = srv.cwd;
      if (srv.env && Object.keys(srv.env).length > 0) {
        const maskedEnv: Record<string, string> = {};
        for (const { key, value } of maskKeyValueEntries(srv.env, isSensitiveEnvKey)) {
          maskedEnv[key] = value;
        }
        entry.env = maskedEnv;
      }
    } else {
      entry.url = srv.url ?? "";
      if (srv.headers && Object.keys(srv.headers).length > 0) {
        const maskedHeaders: Record<string, string> = {};
        for (const { key, value } of maskKeyValueEntries(srv.headers, isSensitiveHeaderKey)) {
          maskedHeaders[key] = value;
        }
        entry.headers = maskedHeaders;
      }
      if (srv.bearerTokenEnvVar) entry.bearerTokenEnvVar = srv.bearerTokenEnvVar;
    }
    if (srv.runOn) entry.runOn = srv.runOn;
    if (srv.alias) entry.alias = srv.alias;
    if (srv.description) entry.description = srv.description;
    if (srv.instructions) entry.instructions = srv.instructions;
    if (srv.loadMode === "always") entry.loadMode = "always";
    if (!srv.enabled) entry.disabled = true;
    mcpServers[srv.name] = entry;
  }

  return `${JSON.stringify({ mcpServers }, null, 2)}\n`;
}

async function readOptionalProjectMcpFile(
  target: SkillProjectTarget,
  relPath: string,
  sfClient?: RemoteSkillFsClient,
  signal?: AbortSignal,
): Promise<{ exists: boolean; content?: string; error?: string }> {
  if (target.kind === "local") {
    const absPath = path.join(target.workDir, ...relPath.split("/"));
    if (!fs.existsSync(absPath)) return { exists: false };
    try {
      const stat = fs.statSync(absPath);
      if (!stat.isFile() || stat.size > MAX_MCP_FILE_BYTES) {
        return { exists: true, error: `${relPath}: file too large or not a regular file` };
      }
      const content = fs.readFileSync(absPath, "utf8");
      return { exists: true, content };
    } catch (err) {
      return {
        exists: true,
        error: `${relPath}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const scoped = resolveNodeScopedPath(target.projectPath, relPath, false);
  if (!scoped.ok) {
    return { exists: false, error: `${relPath}: ${scoped.error}` };
  }
  if (!sfClient) {
    return { exists: false, error: "Remote node client unavailable" };
  }
  try {
    const readRes = await sfClient.fsRequest(
      target.nodeId,
      { op: "read", path: scoped.nodePath },
      REMOTE_SKILLS_TIMEOUT_MS,
      signal,
    );
    if (!readRes.ok) {
      if (isNotExistError(readRes.error)) return { exists: false };
      return { exists: true, error: `${relPath}: ${readRes.error || "failed to read"}` };
    }
    if (typeof readRes.size === "number" && readRes.size > MAX_MCP_FILE_BYTES) {
      return { exists: true, error: `${relPath}: exceeds ${MAX_MCP_FILE_BYTES} bytes` };
    }
    const buf = Buffer.from(readRes.content_b64 ?? "", "base64");
    if (buf.length > MAX_MCP_FILE_BYTES || isLikelyBinaryBuffer(buf)) {
      return { exists: true, error: `${relPath}: binary or oversized file` };
    }
    return { exists: true, content: buf.toString("utf8") };
  } catch (err) {
    return {
      exists: false,
      error: `${relPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function discoverProjectRepoMcpServers(
  target: SkillProjectTarget | undefined,
  opts?: { sfClient?: RemoteSkillFsClient; forceRefresh?: boolean; signal?: AbortSignal },
): Promise<{ servers: RepoDiscoveredMcp[]; files: string[]; error?: string }> {
  if (!target) return { servers: [], files: [] };
  const cacheKey =
    target.kind === "remote"
      ? `remote\0${target.nodeId}\0${normalizeNodePath(target.projectPath)}`
      : `local\0${path.resolve(target.workDir)}`;

  if (!opts?.forceRefresh) {
    const cached = projectMcpCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < PROJECT_SKILLS_CACHE_TTL_MS) {
      return { servers: cached.servers, files: cached.files, error: cached.error };
    }
  }

  const specs: Array<{ relPath: string; source: "project-repo-root" | "project-repo-agents" }> = [
    { relPath: ".mcp.json", source: "project-repo-root" },
    { relPath: ".agents/mcp_config.json", source: "project-repo-agents" },
  ];

  const reads = await Promise.all(
    specs.map((s) => readOptionalProjectMcpFile(target, s.relPath, opts?.sfClient, opts?.signal)),
  );

  const files: string[] = [];
  const errors: string[] = [];
  const servers: RepoDiscoveredMcp[] = [];
  let transientTransportFailure = false;

  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i]!;
    const res = reads[i]!;
    if (res.error) {
      errors.push(res.error);
      if (!res.exists) transientTransportFailure = true;
      continue;
    }
    if (!res.exists || !res.content || !res.content.trim()) continue;
    files.push(spec.relPath);
    try {
      const parsedMap = parseRawMcpConfigJson(res.content);
      for (const cfg of Object.values(parsedMap)) {
        servers.push({ config: cfg, source: spec.source, sourceFile: spec.relPath });
      }
    } catch (err) {
      errors.push(`${spec.relPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const error = errors.length > 0 ? errors.join("; ") : undefined;
  if (!transientTransportFailure) {
    projectMcpCache.set(cacheKey, { servers, files, error, fetchedAt: Date.now() });
  }
  return { servers, files, error };
}

export interface ResolveScopedMcpResult {
  scope: McpScope;
  effectiveServers: PublicMcpServerConfig[];
  runtimeServers: McpServerRuntimeConfig[];
  /** Includes approved disabled servers so settings Test works before enabling. */
  allRuntimeServers: McpServerRuntimeConfig[];
  rawJson: string;
  secrets: PublicMcpSecretEntry[];
  inheritedSecretKeys: Array<{ key: string; scope: McpScope }>;
  projectMcpFiles: string[];
  projectMcpError?: string;
}

export async function resolveScopedMcpServers(params: {
  scope?: McpScope;
  nodeId?: string;
  projectId?: string;
  projectTarget?: SkillProjectTarget;
  stored: StoredConfig;
  sfClient?: RemoteSkillFsClient;
  forceRefresh?: boolean;
  signal?: AbortSignal;
}): Promise<ResolveScopedMcpResult> {
  const scope: McpScope =
    params.scope ?? (params.projectTarget || params.projectId ? "project" : params.nodeId ? "node" : "global");

  const effectiveNodeId =
    scope === "global"
      ? undefined
      : (params.projectTarget?.kind === "remote" ? params.projectTarget.nodeId : params.nodeId)?.trim() ||
        undefined;
  const effectiveProjectId =
    scope === "project"
      ? (params.projectId ?? params.projectTarget?.projectId)?.trim() || undefined
      : undefined;
  const effectiveProjectPath =
    scope === "project" && params.projectTarget?.kind === "remote"
      ? params.projectTarget.projectPath
      : undefined;
  const currentScopeId = scope === "node" ? effectiveNodeId : scope === "project" ? effectiveProjectId : undefined;

  const repoDiscovery =
    scope === "project" && params.projectTarget
      ? await discoverProjectRepoMcpServers(params.projectTarget, {
          sfClient: params.sfClient,
          forceRefresh: params.forceRefresh,
          signal: params.signal,
        })
      : { servers: [], files: [], error: undefined };

  interface LayeredServer {
    config: McpServerConfig;
    definedScope: McpScope;
    definedScopeId?: string;
    source: McpSourceKind;
    sourceFile?: string;
    editable: boolean;
    overridesScope?: McpScope;
  }

  const byNameLower = new Map<string, LayeredServer>();
  const applyLayer = (
    items: Array<Omit<LayeredServer, "overridesScope">>,
  ) => {
    for (const item of items) {
      const lower = item.config.name.toLowerCase();
      if (RESERVED_MCP_NAMES.has(lower)) continue;
      const prev = byNameLower.get(lower);
      const overridesScope = prev
        ? prev.definedScope !== item.definedScope
          ? prev.definedScope
          : prev.overridesScope
        : undefined;
      byNameLower.set(lower, { ...item, overridesScope });
    }
  };

  // Layer 1: Global
  applyLayer(
    Object.values(params.stored.mcpServers ?? {}).map((config) => ({
      config,
      definedScope: "global",
      source: "global",
      editable: scope === "global",
    })),
  );

  // Layer 2: Node
  if ((scope === "node" || scope === "project") && effectiveNodeId) {
    applyLayer(
      Object.values(params.stored.nodeMcpServers?.[effectiveNodeId] ?? {}).map((config) => ({
        config,
        definedScope: "node",
        definedScopeId: effectiveNodeId,
        source: "node",
        editable: scope === "node",
      })),
    );
  }

  // Layer 3: Project (.mcp.json < .agents/mcp_config.json < Project Hub overrides)
  if (scope === "project") {
    applyLayer(
      repoDiscovery.servers
        .filter((s) => s.source === "project-repo-root")
        .map((s) => ({
          config: s.config,
          definedScope: "project",
          definedScopeId: effectiveProjectId,
          source: "project-repo-root",
          sourceFile: s.sourceFile,
          editable: false,
        })),
    );
    applyLayer(
      repoDiscovery.servers
        .filter((s) => s.source === "project-repo-agents")
        .map((s) => ({
          config: s.config,
          definedScope: "project",
          definedScopeId: effectiveProjectId,
          source: "project-repo-agents",
          sourceFile: s.sourceFile,
          editable: false,
        })),
    );
    if (effectiveProjectId) {
      applyLayer(
        Object.values(params.stored.projectMcpServers?.[effectiveProjectId] ?? {}).map((config) => ({
          config,
          definedScope: "project",
          definedScopeId: effectiveProjectId,
          source: "project-hub",
          editable: true,
        })),
      );
    }
  }

  const effectiveServers: PublicMcpServerConfig[] = [];
  const runtimeServers: McpServerRuntimeConfig[] = [];
  const allRuntimeServers: McpServerRuntimeConfig[] = [];

  for (const item of byNameLower.values()) {
    const cfg = item.config;
    const inherited = item.definedScope !== scope;
    const isRepo = item.source === "project-repo-root" || item.source === "project-repo-agents";

    // Inherit pref overrides strictly from layers below definedScope (or at project scope for repo entries).
    let effectiveEnabled = cfg.enabled;
    let effectiveLoadMode = cfg.loadMode;

    const prefSteps: Array<{ pScope: McpScope; pScopeId?: string }> = [];
    if (item.definedScope === "global") {
      if ((scope === "node" || scope === "project") && effectiveNodeId) {
        prefSteps.push({ pScope: "node", pScopeId: effectiveNodeId });
      }
      if (scope === "project" && effectiveProjectId) {
        prefSteps.push({ pScope: "project", pScopeId: effectiveProjectId });
      }
    } else if (item.definedScope === "node") {
      if (scope === "project" && effectiveProjectId) {
        prefSteps.push({ pScope: "project", pScopeId: effectiveProjectId });
      }
    } else if (isRepo && effectiveProjectId) {
      prefSteps.push({ pScope: "project", pScopeId: effectiveProjectId });
    }

    let hasPrefOverride = false;
    let projectPref: McpPrefOverride | undefined;
    for (const step of prefSteps) {
      const pref = findScopedPrefByKey(
        params.stored.mcpPrefs,
        buildMcpPrefKey(step.pScope, cfg.name, step.pScopeId),
      );
      if (!pref) continue;
      if (pref.enabled !== undefined) effectiveEnabled = pref.enabled;
      if (pref.loadMode !== undefined) effectiveLoadMode = pref.loadMode;
      if (step.pScope === scope && (pref.enabled !== undefined || pref.loadMode !== undefined)) {
        hasPrefOverride = true;
      }
      if (step.pScope === "project") {
        projectPref = pref;
      }
    }

    // Trust gate for repository stdio commands
    let needsApproval = false;
    let commandHash: string | undefined;
    if (isRepo && cfg.transport === "stdio") {
      commandHash = computeMcpCommandHash(cfg);
      const approved = Boolean(
        projectPref?.approvedCommandHash && projectPref.approvedCommandHash === commandHash,
      );
      if (!approved) {
        needsApproval = true;
        effectiveEnabled = false;
      }
    }

    // Execution target: respect explicit runOn; otherwise Global -> hub, Node/Project stdio -> node (if nodeId exists)
    const fallbackRunOn: McpRunOn =
      cfg.transport === "http"
        ? "hub"
        : item.definedScope === "global"
          ? "hub"
          : effectiveNodeId
            ? "node"
            : "hub";
    const runOn: McpRunOn = cfg.runOn ?? fallbackRunOn;

    // Test cache lookup: active scope -> defined scope -> server object fields
    const activeCacheKey = buildMcpPrefKey(scope, cfg.name, currentScopeId);
    const definedCacheKey = buildMcpPrefKey(item.definedScope, cfg.name, item.definedScopeId);
    const testCache =
      findScopedPrefByKey(params.stored.mcpTestCache, activeCacheKey) ??
      findScopedPrefByKey(params.stored.mcpTestCache, definedCacheKey);

    const cachedTools = testCache?.cachedTools ?? cfg.cachedTools ?? [];
    const lastTestedAt = testCache?.lastTestedAt ?? cfg.lastTestedAt;
    const lastTestError = testCache?.lastTestError ?? cfg.lastTestError;

    const resolvedVars = resolveMcpServerRuntimeVars(cfg, runOn, params.stored, {
      nodeId: effectiveNodeId,
      projectId: effectiveProjectId,
    });

    const pub = toPublicMcpServer(
      { ...cfg, enabled: effectiveEnabled, loadMode: effectiveLoadMode },
      {
        scope: item.definedScope,
        source: item.source,
        sourceFile: item.sourceFile,
        runOn,
        inherited,
        hasPrefOverride,
        overridesScope: item.overridesScope,
        needsApproval,
        commandHash,
        referencedVars: resolvedVars.referencedVars,
        missingVars: resolvedVars.missingVars,
        editable: item.editable,
        cachedTools,
        lastTestedAt,
        lastTestError,
      },
    );
    effectiveServers.push(pub);

    if (!needsApproval) {
      const runtimeCfg: McpServerRuntimeConfig = {
        name: cfg.name,
        transport: cfg.transport,
        enabledForTurn: false,
        runOn,
        scope: item.definedScope,
        source: item.source,
        ...(cfg.alias ? { alias: cfg.alias } : {}),
        ...(cfg.description ? { description: cfg.description } : {}),
        ...(cfg.instructions ? { instructions: cfg.instructions } : {}),
        command: resolvedVars.command,
        args: resolvedVars.args,
        env: resolvedVars.env,
        expandEnvKeys: resolvedVars.expandEnvKeys.length > 0 ? resolvedVars.expandEnvKeys : undefined,
        cwd: resolvedVars.cwd,
        url: resolvedVars.url,
        headers: resolvedVars.headers,
        bearerTokenEnvVar: cfg.bearerTokenEnvVar,
        cachedTools: cachedTools.length > 0 ? cachedTools : undefined,
        nodeId: effectiveNodeId,
        projectPath: effectiveProjectPath,
      };
      allRuntimeServers.push(runtimeCfg);
      if (effectiveEnabled) {
        runtimeServers.push(runtimeCfg);
      }
    }
  }

  if (scope === "global") {
    for (const builtinSrv of applyBuiltinMcpPrefs(getBuiltinMcpServers(), params.stored)) {
      effectiveServers.push(builtinSrv);
    }
  }

  effectiveServers.sort((a, b) => {
    const aRank = a.builtin ? 2 : a.inherited ? 1 : 0;
    const bRank = b.builtin ? 2 : b.inherited ? 1 : 0;
    if (aRank !== bRank) return aRank - bRank;
    return a.name.localeCompare(b.name);
  });

  const ownBucket = getScopeMcpServersBucket(params.stored, scope, currentScopeId);
  const rawJson = formatRawMcpConfigJson(ownBucket);

  const ownSecretsBucket =
    params.stored.mcpSecrets?.[buildMcpSecretScopeKey(scope, currentScopeId)] ?? {};
  const secrets: PublicMcpSecretEntry[] = Object.entries(ownSecretsBucket)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => ({
      key,
      value: value.length > 0 ? KEEP_SECRET_PLACEHOLDER : "",
      masked: value.length > 0,
      scope,
    }));

  const inheritedSecretMap = new Map<string, McpScope>();
  if (scope === "node" || scope === "project") {
    for (const key of Object.keys(params.stored.mcpSecrets?.global ?? {})) {
      inheritedSecretMap.set(key, "global");
    }
  }
  if (scope === "project" && effectiveNodeId) {
    for (const key of Object.keys(
      params.stored.mcpSecrets?.[buildMcpSecretScopeKey("node", effectiveNodeId)] ?? {},
    )) {
      inheritedSecretMap.set(key, "node");
    }
  }
  const inheritedSecretKeys = [...inheritedSecretMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, s]) => ({ key, scope: s }));

  return {
    scope,
    effectiveServers,
    runtimeServers,
    allRuntimeServers,
    rawJson,
    secrets,
    inheritedSecretKeys,
    projectMcpFiles: repoDiscovery.files,
    projectMcpError: repoDiscovery.error,
  };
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

  // Fallback for symlinked `.agents/skills` directory (Go filepath.WalkDir skips symlink children).
  let skillTreeEntries = treeEntries;
  const hasSkillsDirEntry = treeEntries.some(
    (e) =>
      e.type === "directory" &&
      e.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase() === "skills",
  );
  const hasSkillsChildrenInTree = treeEntries.some((e) =>
    e.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase().startsWith("skills/"),
  );
  if ((hasSkillsDirEntry || treeEntries.length === 0) && !hasSkillsChildrenInTree) {
    try {
      const listRes = await params.sfClient.fsRequest(
        params.nodeId,
        { op: "list", path: `${scoped.nodePath}/skills` },
        REMOTE_SKILLS_TIMEOUT_MS,
        params.signal,
      );
      if (listRes.ok && Array.isArray(listRes.entries)) {
        const extraEntries: TreeFsEntry[] = [];
        for (const entry of listRes.entries) {
          if (!entry.name || isIgnoredSegment(entry.name)) continue;
          extraEntries.push({
            path: `skills/${entry.name}`,
            name: entry.name,
            type: entry.type,
          });
        }
        if (extraEntries.length > 0) {
          skillTreeEntries = [...treeEntries, ...extraEntries];
        }
      }
    } catch {
      // Best-effort symlink fallback; keep original tree entries
    }
  }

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
  if ((hasRulesDirEntry || treeEntries.length === 0) && !hasRulesChildrenInTree) {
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

  const skillCandidates = collectSkillCandidatesFromTree(skillTreeEntries);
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
  skill: Pick<InternalSkill, "name" | "aliases"> & { source: ExtensionScope },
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

  // Built-in skills (and their aliases) cannot be overridden or shadowed by global/project files.
  for (const existingKey of [...skillsByNameLower.keys()]) {
    if (isBuiltinSkillName(existingKey)) {
      skillsByNameLower.delete(existingKey);
    }
  }
  for (const b of BUILTIN_SKILLS) {
    skillsByNameLower.set(b.name.toLowerCase(), {
      name: b.name,
      description: b.description,
      source: "builtin",
      filePath: `builtin://skills/${b.name}`,
      dirPath: "builtin://skills",
      aliases: [...b.aliases],
      rawContent: b.rawContent,
    });
  }

  // Skills are strictly always on-demand (ignore any legacy loadMode in stored prefs).
  const skills = [...skillsByNameLower.values()]
    .map((s) => {
      if (s.source === "builtin") {
        return {
          name: s.name,
          description: s.description,
          source: s.source,
          filePath: s.filePath,
          dirPath: s.dirPath,
          enabled: true,
          showInSlash: true,
          loadMode: "on-demand" as const,
          aliases: s.aliases.length > 0 ? s.aliases : undefined,
          nodeId: s.nodeId,
          builtin: true,
          editable: false,
          rawContent: s.rawContent,
        };
      }
      const pref = lookupSkillPref(
        prefs.skillPrefs,
        { name: s.name, aliases: s.aliases, source: s.source },
        projectId,
      );
      return {
        name: s.name,
        description: s.description,
        source: s.source,
        filePath: s.filePath,
        dirPath: s.dirPath,
        enabled: pref?.enabled ?? true,
        showInSlash: pref?.showInSlash ?? true,
        loadMode: "on-demand" as const,
        aliases: s.aliases.length > 0 ? s.aliases : undefined,
        nodeId: s.nodeId,
        rawContent: s.rawContent,
      };
    })
    .sort((a, b) => {
      const rank = (src: "builtin" | "global" | "project") =>
        src === "project" ? 0 : src === "global" ? 1 : 2;
      const diff = rank(a.source) - rank(b.source);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });

  // Built-in rules cannot be overridden or shadowed by global/project files.
  for (const existingKey of [...rulesByNameLower.keys()]) {
    if (isBuiltinRuleName(existingKey)) {
      rulesByNameLower.delete(existingKey);
    }
  }
  for (const b of BUILTIN_RULES) {
    rulesByNameLower.set(b.name.toLowerCase(), {
      name: b.name,
      description: b.description,
      source: "builtin",
      filePath: `builtin://rules/${b.name}`,
      dirPath: "builtin://rules",
      trigger: b.defaultLoadMode === "always" ? "always_on" : "on_demand",
      defaultLoadMode: b.defaultLoadMode,
      rawContent: b.rawContent,
    });
  }

  const rules = [...rulesByNameLower.values()]
    .map((r) => {
      if (r.source === "builtin") {
        const pref = lookupRulePref(prefs.rulePrefs, r.name, "global", undefined);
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
          builtin: true,
          editable: false,
          rawContent: r.rawContent,
        };
      }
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
      const rank = (src: "builtin" | "global" | "project") =>
        src === "project" ? 0 : src === "global" ? 1 : 2;
      const diff = rank(a.source) - rank(b.source);
      if (diff !== 0) return diff;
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
  opts?: {
    nodeId?: string;
    sfClient?: RemoteSkillFsClient;
    forceRefresh?: boolean;
    signal?: AbortSignal;
  },
): Promise<ListSlashCommandsResult> {
  const items: SlashCommandItem[] = [];
  const [discovered, resolvedMcp] = await Promise.all([
    discoverExtensionsInternal(
      target,
      { skillPrefs: stored.skillPrefs, rulePrefs: stored.rulePrefs },
      opts,
    ),
    resolveScopedMcpServers({
      scope: target ? "project" : opts?.nodeId ? "node" : "global",
      nodeId: target?.kind === "remote" ? target.nodeId : opts?.nodeId,
      projectId: target?.projectId,
      projectTarget: target,
      stored,
      sfClient: opts?.sfClient,
      forceRefresh: opts?.forceRefresh,
      signal: opts?.signal,
    }),
  ]);

  for (const skill of discovered.skills) {
    if (!skill.enabled || !skill.showInSlash) continue;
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

  const seenMcpNames = new Set<string>();
  const slashMcpCandidates: PublicMcpServerConfig[] = [];
  for (const srv of resolvedMcp.effectiveServers) {
    seenMcpNames.add(srv.name.toLowerCase());
    slashMcpCandidates.push(srv);
  }
  for (const builtinSrv of applyBuiltinMcpPrefs(getBuiltinMcpServers(), stored)) {
    if (!seenMcpNames.has(builtinSrv.name.toLowerCase())) {
      slashMcpCandidates.push(builtinSrv);
    }
  }

  for (const srv of slashMcpCandidates) {
    if (!srv.enabled || srv.needsApproval) continue;
    const alias = srv.alias?.trim();
    if (!alias) continue;
    const tools = srv.cachedTools ?? [];
    items.push({
      id: `mcp:${srv.name}`,
      command: `/${alias}`,
      label: alias,
      kind: "mcp",
      description:
        srv.description ||
        (tools.length > 0
          ? `MCP server ${srv.name} (${srv.transport}, ${srv.runOn}, ${tools.length} tools)`
          : `MCP server ${srv.name} (${srv.transport}, ${srv.runOn})`),
      source: srv.builtin ? "builtin" : srv.scope,
      loadMode: srv.loadMode,
      serverName: srv.name,
    });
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
  readonly status: 400 | 403 | 404 | 409;

  constructor(message: string, status: 400 | 403 | 404 | 409) {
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
  showInSlash: boolean;
  builtin?: boolean;
  editable?: boolean;
}

export interface GlobalRuleDetail {
  name: string;
  description: string;
  content: string;
  filePath: string;
  enabled: boolean;
  loadMode: ExtensionLoadMode;
  builtin?: boolean;
  editable?: boolean;
}

export function readGlobalSkillDetail(
  name: string,
  stored: StoredConfig,
): GlobalSkillDetail | null {
  const builtin = findBuiltinSkillByName(name);
  if (builtin) {
    return {
      name: builtin.name,
      description: builtin.description,
      content: builtin.content,
      filePath: `builtin://skills/${builtin.name}`,
      enabled: true,
      showInSlash: true,
      builtin: true,
      editable: false,
    };
  }
  const skill = findGlobalSkillByName(name);
  if (!skill) return null;
  assertPathStrictlyInside(getGlobalSkillsDir(), skill.filePath);
  const parsed = parseSkillFrontmatter(skill.rawContent, skill.name);
  const pref = lookupSkillPref(
    stored.skillPrefs,
    { ...skill, source: skill.source === "project" ? "project" : "global" },
    undefined,
  );
  return {
    name: skill.name,
    description: parsed.description,
    content: parsed.body,
    filePath: skill.filePath,
    enabled: pref?.enabled ?? true,
    showInSlash: pref?.showInSlash ?? true,
    editable: true,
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
  if (isBuiltinSkillName(nextName) || (input.originalName && isBuiltinSkillName(input.originalName))) {
    throw new ExtensionCrudError(
      `Built-in skill "${input.originalName || nextName}" is read-only and cannot be edited or overridden.`,
      403,
    );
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
  if (isBuiltinSkillName(name)) {
    throw new ExtensionCrudError(`Built-in skill "${name}" cannot be deleted.`, 403);
  }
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
  const builtin = findBuiltinRuleByName(name);
  if (builtin) {
    const pref = lookupRulePref(stored.rulePrefs, builtin.name, "global", undefined);
    return {
      name: builtin.name,
      description: builtin.description,
      content: builtin.content,
      filePath: `builtin://rules/${builtin.name}`,
      enabled: pref?.enabled ?? true,
      loadMode: pref?.loadMode ?? builtin.defaultLoadMode,
      builtin: true,
      editable: false,
    };
  }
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
  if (isBuiltinRuleName(nextName) || (input.originalName && isBuiltinRuleName(input.originalName))) {
    throw new ExtensionCrudError(
      `Built-in rule "${nextName}" is read-only and cannot be modified.`,
      400,
    );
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
  if (isBuiltinRuleName(name)) {
    throw new ExtensionCrudError(
      `Built-in rule "${name}" is read-only and cannot be deleted.`,
      400,
    );
  }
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
  lazyMcpServers: string[];
  activeBuiltinMcps: string[];
  lazyBuiltinMcps: PublicMcpServerConfig[];
  disabledBuiltinMcps: string[];
  requestedMcpTools: string[];
  projectSkillsError?: string;
  projectRulesError?: string;
  projectMcpError?: string;
}

export async function resolveTurnExtensions(params: {
  prompt: string;
  projectTarget?: SkillProjectTarget;
  workDir?: string;
  nodeId?: string;
  stored: StoredConfig;
  sfClient?: RemoteSkillFsClient;
  signal?: AbortSignal;
  /** Built-in MCP names actually available in this session (omit to assume all). */
  availableBuiltins?: readonly string[];
  /** Built-in MCP names forced eager for this session (e.g. studio_subagent on child sub-sessions). */
  forceEagerBuiltins?: readonly string[];
  /** Whether the lazy studio_mcp bridge (ExtMcpProxy) is available to serve on-demand MCPs. */
  lazyBridgeAvailable?: boolean;
}): Promise<ResolvedTurnExtensions> {
  const target: SkillProjectTarget | undefined =
    params.projectTarget ??
    (params.workDir && fs.existsSync(params.workDir)
      ? { kind: "local", workDir: params.workDir }
      : undefined);

  const effectiveNodeId =
    target?.kind === "remote" ? target.nodeId : params.nodeId?.trim() || undefined;
  const mcpScope: McpScope = target ? "project" : effectiveNodeId ? "node" : "global";

  const [discovered, resolvedMcp] = await Promise.all([
    discoverExtensionsInternal(
      target,
      { skillPrefs: params.stored.skillPrefs, rulePrefs: params.stored.rulePrefs },
      {
        sfClient: params.sfClient,
        forceRefresh: true,
        signal: params.signal,
      },
    ),
    resolveScopedMcpServers({
      scope: mcpScope,
      nodeId: effectiveNodeId,
      projectId: target?.projectId,
      projectTarget: target,
      stored: params.stored,
      sfClient: params.sfClient,
      forceRefresh: true,
      signal: params.signal,
    }),
  ]);

  const effectivePublicByName = new Map(
    resolvedMcp.effectiveServers.map((s) => [s.name.toLowerCase(), s]),
  );
  const builtinPublicServers = applyBuiltinMcpPrefs(getBuiltinMcpServers(), params.stored);
  const enabledRuntimeServers = [...resolvedMcp.runtimeServers];

  const sfEndpoint = (
    params.sfClient as
      | (RemoteSkillFsClient & {
          getMcpEndpoint?: () => { url: string; headers: Record<string, string> } | undefined;
        })
      | undefined
  )?.getMcpEndpoint?.();
  const sfMeta = builtinPublicServers.find((b) => b.name === "studio_sf");
  if (
    sfEndpoint &&
    sfMeta?.enabled !== false &&
    !enabledRuntimeServers.some((s) => s.name.toLowerCase() === "studio_sf")
  ) {
    enabledRuntimeServers.push({
      name: "studio_sf",
      transport: "http",
      enabledForTurn: sfMeta?.loadMode === "always",
      runOn: "hub",
      scope: "global",
      source: "builtin",
      alias: sfMeta?.alias,
      description: sfMeta?.description,
      url: sfEndpoint.url,
      headers: sfEndpoint.headers,
      instructions: sfMeta?.instructions,
      cachedTools: sfMeta?.cachedTools,
    });
    effectivePublicByName.set("studio_sf", {
      ...(sfMeta as PublicMcpServerConfig),
      url: sfEndpoint.url,
    });
  }

  const serverByName = new Map(enabledRuntimeServers.map((s) => [s.name.toLowerCase(), s]));
  const mcpByAlias = new Map<string, PublicMcpServerConfig>();
  for (const srv of resolvedMcp.effectiveServers) {
    if (!srv.enabled || srv.needsApproval) continue;
    const alias = srv.alias?.trim().toLowerCase();
    if (alias && !mcpByAlias.has(alias)) {
      mcpByAlias.set(alias, srv);
    }
  }
  for (const builtinSrv of builtinPublicServers) {
    if (!builtinSrv.enabled) continue;
    const alias = builtinSrv.alias?.trim().toLowerCase();
    if (alias && !mcpByAlias.has(alias)) {
      mcpByAlias.set(alias, builtinSrv);
    }
  }

  const rawSkillTokens: string[] = [];
  const requestedMcpNames = new Set<string>();
  const requestedMcpTools: Array<{ server: string; tool: string }> = [];
  const activatedInstructionMcps: PublicMcpServerConfig[] = [];
  const seenActivatedMcp = new Set<string>();

  // Match slash commands at start or after whitespace: `/alias`, `/skill-name`, `/mcp:server`, `/mcp:server:tool`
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
        const pub = effectivePublicByName.get(server.name.toLowerCase());
        if (pub && !seenActivatedMcp.has(pub.name)) {
          seenActivatedMcp.add(pub.name);
          activatedInstructionMcps.push(pub);
        }
      } else {
        const builtinPub = builtinPublicServers.find(
          (b) => b.enabled && b.name.toLowerCase() === srvKey,
        );
        if (builtinPub) {
          requestedMcpNames.add(builtinPub.name);
          if (toolName) {
            requestedMcpTools.push({ server: builtinPub.name, tool: toolName });
          }
          if (!seenActivatedMcp.has(builtinPub.name)) {
            seenActivatedMcp.add(builtinPub.name);
            activatedInstructionMcps.push(builtinPub);
          }
        }
      }
      continue;
    }

    const aliasedMcp = mcpByAlias.get(lower);
    if (aliasedMcp) {
      if (serverByName.has(aliasedMcp.name.toLowerCase())) {
        requestedMcpNames.add(aliasedMcp.name);
      }
      if (!seenActivatedMcp.has(aliasedMcp.name)) {
        seenActivatedMcp.add(aliasedMcp.name);
        activatedInstructionMcps.push(aliasedMcp);
      }
      continue;
    }

    rawSkillTokens.push(lower);
  }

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

  const widgetsAvailable =
    (params.availableBuiltins?.includes("studio_widgets") ?? true) &&
    builtinPublicServers.some((s) => s.name === "studio_widgets" && s.enabled);
  const enabledRules = discovered.rules.filter(
    (r) => r.enabled && (r.name !== "quick-reply-options" || widgetsAvailable),
  );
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
          s.source === "builtin"
            ? `- ${s.name} (built-in; invoke /${s.name})${suffix}`
            : isRemote && s.source === "global"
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
          r.source === "builtin"
            ? `- ${r.name} (built-in)${suffix}`
            : isRemote && r.source === "global"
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

  const availableBuiltinSet = params.availableBuiltins
    ? new Set(params.availableBuiltins)
    : null;
  const forceEagerSet = new Set(params.forceEagerBuiltins ?? []);
  const lazyBridgeAvailable = params.lazyBridgeAvailable ?? true;

  const activeBuiltinMcps: string[] = [];
  const lazyBuiltinMcps: PublicMcpServerConfig[] = [];
  const disabledBuiltinMcps: string[] = [];
  for (const b of builtinPublicServers) {
    if (!b.enabled) {
      disabledBuiltinMcps.push(b.name);
      continue;
    }
    if (b.name !== "studio_sf" && availableBuiltinSet && !availableBuiltinSet.has(b.name)) {
      continue;
    }
    if (
      b.loadMode === "always" ||
      forceEagerSet.has(b.name) ||
      requestedMcpNames.has(b.name) ||
      seenActivatedMcp.has(b.name)
    ) {
      activeBuiltinMcps.push(b.name);
    } else if (b.name !== "studio_sf" && lazyBridgeAvailable) {
      lazyBuiltinMcps.push(b);
    }
  }

  const formatLazyMcpLine = (item: {
    name: string;
    transport: string;
    runOn: string;
    scope: string;
    description?: string;
    instructions?: string;
    cachedTools?: McpToolSummary[];
  }): string => {
    const cachedNames = (item.cachedTools ?? []).map((t) => t.name).slice(0, 25);
    const toolsNote =
      cachedNames.length > 0
        ? `tools: ${cachedNames.join(", ")}${(item.cachedTools?.length ?? 0) > 25 ? ", …" : ""}`
        : "call mcp_get_tool_schema to inspect tools";
    const rawDesc =
      item.description?.trim() ||
      (item.instructions ?? "")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l.length > 0 && !l.startsWith("#")) ||
      "";
    const shortDesc = rawDesc ? formatShortIndexDescription(rawDesc, 140) : "";
    const descPart = shortDesc ? `${shortDesc} | ` : "";
    return `- ${item.name} (${item.transport}, ${item.runOn}, ${item.scope}): ${descPart}${toolsNote}`;
  };

  const mcpServers: McpServerRuntimeConfig[] = [];
  const activatedMcpServers: string[] = [];
  const lazyMcpServers: string[] = [];
  const lazyEntriesForSummary: Array<{
    name: string;
    transport: string;
    runOn: string;
    scope: string;
    description?: string;
    instructions?: string;
    cachedTools?: McpToolSummary[];
  }> = [];

  const sortedRuntimeServers = [...enabledRuntimeServers].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const srv of sortedRuntimeServers) {
    const pub = effectivePublicByName.get(srv.name.toLowerCase());
    const enabledForTurn = pub?.loadMode === "always" || requestedMcpNames.has(srv.name);
    if (enabledForTurn) {
      activatedMcpServers.push(srv.name);
    } else {
      lazyMcpServers.push(srv.name);
      lazyEntriesForSummary.push({
        name: srv.name,
        transport: srv.transport,
        runOn: srv.runOn,
        scope: srv.scope,
        description: srv.description ?? pub?.description,
        instructions: srv.instructions ?? pub?.instructions,
        cachedTools: srv.cachedTools,
      });
    }
    mcpServers.push({
      ...srv,
      enabledForTurn,
    });
  }

  for (const lb of lazyBuiltinMcps) {
    lazyMcpServers.push(lb.name);
    lazyEntriesForSummary.push({
      name: lb.name,
      transport: lb.transport,
      runOn: lb.runOn,
      scope: lb.scope,
      description: lb.description,
      instructions: lb.instructions,
      cachedTools: lb.cachedTools,
    });
  }

  lazyEntriesForSummary.sort((a, b) => a.name.localeCompare(b.name));
  const lazySummaryLines = lazyEntriesForSummary.map(formatLazyMcpLine);

  if (lazyBridgeAvailable && lazySummaryLines.length > 0) {
    systemSections.push(
      [
        "[ON-DEMAND MCP SERVERS (studio_mcp)]",
        "The following on-demand MCP servers are available via `studio_mcp` (`mcp_get_server_info`, `mcp_get_tool_schema`, `mcp_call_tool`) without needing a slash command.",
        "Call `studio_mcp:mcp_get_server_info` to read a server's full instructions/overview, `studio_mcp:mcp_get_tool_schema` (pass `tools: [...]` to batch multiple schemas in one call, or `tool` for one) for `inputSchema`, then execute it with `studio_mcp:mcp_call_tool`.",
        "IMPORTANT: These servers are NOT registered directly as MCP servers. NEVER pass an on-demand server name (e.g. `studio_sf`, `playwright`) directly as `ServerName` to `call_mcp_tool` — ALWAYS invoke `ServerName=\"studio_mcp\"`, `ToolName=\"mcp_call_tool\"` with `Arguments={\"server\":\"<server>\",\"tool\":\"<tool>\",\"arguments\":{...}}`.",
        "",
        ...lazySummaryLines,
      ].join("\n"),
    );
  }

  const sfRuntime = mcpServers.find((s) => s.name === "studio_sf" && s.enabledForTurn);
  if (sfRuntime?.instructions?.trim()) {
    systemSections.push(
      `[SSH-FLEET (studio_sf MCP)]\n${sfRuntime.instructions.trim()}`,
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

  const mcpInstructionBlocks = activatedInstructionMcps
    .filter((srv) => Boolean(srv.instructions?.trim()))
    .map(
      (srv) =>
        `<activated_mcp name="${escapeXmlAttr(srv.name)}"${srv.alias ? ` alias="${escapeXmlAttr(srv.alias)}"` : ""}>\n${srv.instructions!.trim()}\n</activated_mcp>`,
    );
  if (mcpInstructionBlocks.length > 0) {
    const invokedLabels = activatedInstructionMcps
      .filter((srv) => Boolean(srv.instructions?.trim()))
      .map((srv) => (srv.alias ? `/${srv.alias}` : `/mcp:${srv.name}`));
    turnPrefixBlocks.push(
      [
        "[ACTIVATED MCP — MANDATORY INSTRUCTIONS]",
        `The user explicitly invoked: ${invokedLabels.join(", ")}.`,
        "Follow the instructions below for this turn.",
        "",
        mcpInstructionBlocks.join("\n\n"),
      ].join("\n"),
    );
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
    lazyMcpServers,
    activeBuiltinMcps,
    lazyBuiltinMcps,
    disabledBuiltinMcps,
    requestedMcpTools: requestedMcpTools.map((t) => `${t.server}:${t.tool}`),
    projectSkillsError: discovered.projectSkillsError,
    projectRulesError: discovered.projectRulesError,
    projectMcpError: resolvedMcp.projectMcpError,
  };
}
