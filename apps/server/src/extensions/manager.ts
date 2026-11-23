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

export const KEEP_SECRET_PLACEHOLDER = "__KEEP__";
const MAX_SKILL_CONTENT_BYTES = 24_000;
const MCP_TEST_TIMEOUT_MS = 12_000;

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

/**
 * Parse YAML frontmatter (`--- ... ---`) from SKILL.md cleanly without external YAML deps.
 * Extracts `name` and `description` (supports quoted, unquoted, and multiline folded/block values).
 */
export function parseSkillFrontmatter(
  rawContent: string,
  fallbackName: string,
): { name: string; description: string; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(rawContent);
  if (!match) {
    return { name: fallbackName, description: "", body: rawContent.trim() };
  }

  const frontmatter = match[1] ?? "";
  const body = (match[2] ?? "").trim();
  const lines = frontmatter.split(/\r?\n/);

  let name = fallbackName;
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
      name = stripQuotes(rawVal) || fallbackName;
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

  return { name, description, body };
}

function scanSkillsDirectory(
  rootDir: string,
  source: "global" | "project",
): Array<{
  name: string;
  description: string;
  source: "global" | "project";
  filePath: string;
  dirPath: string;
}> {
  const results: Array<{
    name: string;
    description: string;
    source: "global" | "project";
    filePath: string;
    dirPath: string;
  }> = [];

  if (!fs.existsSync(rootDir)) return results;

  let entries: string[];
  try {
    entries = fs.readdirSync(rootDir);
  } catch {
    return results;
  }

  for (const entryName of entries) {
    if (!entryName || entryName.startsWith(".") || entryName.startsWith("Icon")) continue;
    const dirPath = path.join(rootDir, entryName);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(dirPath); // follows symlinks
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;

    const skillFile = path.join(dirPath, "SKILL.md");
    try {
      if (!fs.existsSync(skillFile) || !fs.statSync(skillFile).isFile()) continue;
      const content = fs.readFileSync(skillFile, "utf8");
      const parsed = parseSkillFrontmatter(content, entryName);
      results.push({
        name: parsed.name,
        description: parsed.description,
        source,
        filePath: skillFile,
        dirPath,
      });
    } catch {
      // skip unreadable SKILL.md
    }
  }

  return results;
}

/**
 * Discovers standard `.agents/skills/<name>/SKILL.md` skills from:
 * 1) Global: ~/.agents/skills
 * 2) Project (optional): <workDir>/.agents/skills (overrides Global on same name)
 */
export function discoverSkills(
  workDir: string | undefined,
  prefs?: Record<string, SkillPreference>,
): DiscoveredSkill[] {
  const byName = new Map<
    string,
    {
      name: string;
      description: string;
      source: "global" | "project";
      filePath: string;
      dirPath: string;
    }
  >();

  for (const s of scanSkillsDirectory(getGlobalSkillsDir(), "global")) {
    byName.set(s.name, s);
  }
  if (workDir) {
    for (const s of scanSkillsDirectory(getProjectSkillsDir(workDir), "project")) {
      byName.set(s.name, s);
    }
  }

  return [...byName.values()]
    .map((s) => {
      const pref = prefs?.[s.name];
      return {
        ...s,
        enabled: pref?.enabled ?? true,
        loadMode: pref?.loadMode ?? "on-demand",
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function listSlashCommands(
  workDir: string | undefined,
  stored: StoredConfig,
): SlashCommandItem[] {
  const items: SlashCommandItem[] = [];
  const skills = discoverSkills(workDir, stored.skillPrefs);
  for (const skill of skills) {
    if (!skill.enabled) continue;
    items.push({
      id: `skill:${skill.name}`,
      command: `/${skill.name}`,
      label: skill.name,
      kind: "skill",
      description: skill.description || `Load skill ${skill.name} from ${skill.source} .agents/skills`,
      source: skill.source,
      loadMode: skill.loadMode,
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

  return items;
}

export interface ResolvedTurnExtensions {
  extensionsPromptAddition: string;
  mcpServers: McpServerRuntimeConfig[];
  activatedSkills: string[];
  activatedMcpServers: string[];
  requestedMcpTools: string[];
}

export function resolveTurnExtensions(params: {
  prompt: string;
  workDir: string;
  stored: StoredConfig;
}): ResolvedTurnExtensions {
  const skills = discoverSkills(params.workDir, params.stored.skillPrefs).filter((s) => s.enabled);
  const skillByName = new Map(skills.map((s) => [s.name.toLowerCase(), s]));

  const configuredServers = Object.values(params.stored.mcpServers ?? {}).filter((s) => s.enabled);
  const serverByName = new Map(configuredServers.map((s) => [s.name.toLowerCase(), s]));

  const requestedSkillNames = new Set<string>();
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

    const skill = skillByName.get(lower);
    if (skill) {
      requestedSkillNames.add(skill.name);
    }
  }

  // Always-on skills also activate automatically
  for (const skill of skills) {
    if (skill.loadMode === "always") {
      requestedSkillNames.add(skill.name);
    }
  }

  const promptBlocks: string[] = [];
  const activatedSkills: string[] = [];

  for (const skill of skills) {
    if (!requestedSkillNames.has(skill.name)) continue;
    try {
      let content = fs.readFileSync(skill.filePath, "utf8").trim();
      if (content.length > MAX_SKILL_CONTENT_BYTES) {
        content = `${content.slice(0, MAX_SKILL_CONTENT_BYTES)}\n\n[Truncated at ${MAX_SKILL_CONTENT_BYTES} chars]`;
      }
      activatedSkills.push(skill.name);
      promptBlocks.push(
        `<activated_skill name="${skill.name}" source="${skill.source}" dir="${skill.dirPath}">\n${content}\n</activated_skill>`,
      );
    } catch {
      // skip if skill file disappeared mid-request
    }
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
    promptBlocks.push(`<requested_mcp_tools>\n${directives.join("\n")}\n</requested_mcp_tools>`);
  }

  return {
    extensionsPromptAddition: promptBlocks.join("\n\n"),
    mcpServers,
    activatedSkills,
    activatedMcpServers,
    requestedMcpTools: requestedMcpTools.map((t) => `${t.server}:${t.tool}`),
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
