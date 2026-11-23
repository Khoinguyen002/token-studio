import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { AdapterRegistry } from "@studio/adapters";
import {
  AgentClientMessageSchema,
  CreateNodeBodySchema,
  CreatePathBodySchema,
  CreateProjectSchema,
  CreateSessionSchema,
  EnqueueMessageSchema,
  isNightDiscountActive,
  NodeExecBodySchema,
  NodePathBodySchema,
  NodeWriteBodySchema,
  RevertSessionSchema,
  SaveFileBodySchema,
  TOKEN_PLAN_ENDPOINTS,
  UpdateProjectSchema,
  UpdateSessionSchema,
  UpdateSettingsSchema,
  UpdateSkillPrefBodySchema,
  UpsertMcpServerBodySchema,
  type AttachedContext,
  type McpServerConfig,
  type FileNode,
  type RemoteDirEntry,
  type RemoteNodeConnectInfo,
} from "@studio/protocol";
import { Hono, type Context } from "hono";
import { WebSocketServer } from "ws";
import {
  AgentSessionManager,
  SessionCompactionError,
  SessionQueueError,
  SessionRevertError,
} from "./agent/sessions.js";
import { CloudflareAccessVerifier } from "./auth/cf-access.js";
import {
  initRuntimeConfig,
  loadStoredConfig,
  saveStoredConfig,
  STUDIO_DB_PATH,
  STUDIO_LOGS_DIR,
} from "./config.js";
import {
  closeStudioDatabase,
  openStudioDatabase,
  recoverInterruptedTurns,
  recoverOrphanedBackgroundTasks,
} from "./db/database.js";
import {
  discoverSkills,
  getGlobalSkillsDir,
  getProjectSkillsDir,
  listSlashCommands,
  mergeMcpEnvEntries,
  testMcpServer,
  toPublicMcpServer,
} from "./extensions/manager.js";
import { TaskMcpServer } from "./tasks/mcp-server.js";
import { ScheduleManager } from "./tasks/schedule-manager.js";
import { BackgroundTaskError, BackgroundTaskManager } from "./tasks/task-manager.js";
import { WakeupDispatcher } from "./tasks/wakeup-dispatcher.js";
import { StudioRepository } from "./db/repository.js";
import { LoggerBus } from "./logging/bus.js";
import { LlmProxyManager } from "./logging/llm-proxy.js";
import { maskSecretValue, type RedactContext } from "./logging/redact.js";
import { LogStore } from "./logging/store.js";
import { ModelCatalogService } from "./models/catalog.js";
import {
  NodeHub,
  NodeOfflineError,
  NodeTimeoutError,
  TunnelRateLimiter,
  nodePathError,
  parseDirList,
  resolveNodeScopedPath,
  type NodeCommand,
  type NodeCommandResult,
  type NodeOp,
  type NodeSocketHandle,
} from "./nodes/hub.js";
import { NodeMcpServer } from "./nodes/mcp-server.js";
import { NodeStore, type RemoteNodeRecord } from "./nodes/store.js";
import { ConflictError, PathSecurityError, WorkspaceFsService, inferLanguage, sha256 } from "./workspace/fs.js";
import { getGitFileOriginal, getGitLog, getGitStatus } from "./workspace/git.js";
import {
  assertSafeProjectPath,
  browseDirectoriesInHome,
  ensureAttachmentsDir,
  ensureScratchDir,
  resolveAttachmentPath,
  safeRemoveScratchDir,
} from "./workspace/security.js";
import { TerminalManager } from "./workspace/terminal.js";
import { WorkspaceWatcherManager } from "./workspace/watcher.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const config = initRuntimeConfig();

// Open SQLite database & recover any turns interrupted by a previous server crash/restart
const db = openStudioDatabase(STUDIO_DB_PATH);
const recoveredCount = recoverInterruptedTurns(db);
if (recoveredCount > 0) {
  console.log(`[token-studio] Recovered ${recoveredCount} interrupted turn(s) on boot.`);
}
const recoveredTasks = recoverOrphanedBackgroundTasks(db);
if (recoveredTasks > 0) {
  console.log(`[token-studio] Marked ${recoveredTasks} orphaned background task(s) on boot.`);
}
const repo = new StudioRepository(db);
const nodeStore = new NodeStore(db);
const nodeHub = new NodeHub();

// Seed default project on first boot if database has no projects yet
if (repo.listProjects().length === 0) {
  try {
    const safeInitial = assertSafeProjectPath(config.workspaceRoot);
    repo.createProject({ path: safeInitial });
  } catch {
    // Ignore if initial cwd is $HOME or a restricted directory
  }
}

const fsService = new WorkspaceFsService();
const terminalManager = new TerminalManager();
const watcherManager = new WorkspaceWatcherManager(fsService);

const registry = new AdapterRegistry({
  maxConcurrentAgents: config.maxConcurrentAgents,
  opencode: { getServerUrl: () => config.openCodeServerUrl },
  acp: {
    getCommand: () => ({
      command: config.acpCommand,
      args: config.acpArgs.split(/\s+/).filter(Boolean),
    }),
  },
});

// Observability core: Redactor + SQLite LogStore (logs.db + async .json.gz blobs) + LoggerBus + LLM Wire Proxy
let llmProxyRef: LlmProxyManager | null = null;
let taskMcpRef: TaskMcpServer | null = null;
let nodeMcpRef: NodeMcpServer | null = null;
const redactContext: RedactContext = {
  getExactSecrets: () => {
    const out: Array<{ value: string; mask: string }> = [];
    if (config.tokenPlanApiKey) {
      out.push({
        value: config.tokenPlanApiKey,
        mask: maskSecretValue(config.tokenPlanApiKey),
      });
    }
    if (config.authToken) {
      out.push({ value: config.authToken, mask: "[REDACTED_STUDIO_TOKEN]" });
    }
    if (llmProxyRef) {
      out.push(...llmProxyRef.getActiveEphemeralSecrets());
    }
    if (taskMcpRef) {
      out.push(...taskMcpRef.getActiveEphemeralSecrets());
    }
    if (nodeMcpRef) {
      out.push(...nodeMcpRef.getActiveEphemeralSecrets());
    }
    const storedForRedact = loadStoredConfig();
    for (const srv of Object.values(storedForRedact.mcpServers ?? {})) {
      for (const [k, v] of Object.entries(srv.env ?? {})) {
        if (v && v.length >= 6 && /(key|token|secret|pass|pwd|auth|cred|private)/i.test(k)) {
          out.push({ value: v, mask: maskSecretValue(v) });
        }
      }
    }
    return out;
  },
};

const logStore = new LogStore({ logsDir: STUDIO_LOGS_DIR, redactContext });
const recoveredLlm = logStore.recoverInterruptedLogs();
if (recoveredLlm > 0) {
  console.log(`[token-studio] Recovered ${recoveredLlm} interrupted LLM request(s) on boot.`);
}
const loggerBus = new LoggerBus(logStore);
const modelCatalog = new ModelCatalogService(loggerBus);
const llmProxy = new LlmProxyManager({
  port: config.port,
  store: logStore,
  bus: loggerBus,
  redactContext,
});
llmProxyRef = llmProxy;

// Prune expired & over-budget logs on boot & every 1h (unref so it never keeps process alive)
void logStore.prune();
const pruneInterval = setInterval(() => {
  void logStore.prune();
}, 60 * 60 * 1000);
pruneInterval.unref?.();

const sessionManager = new AgentSessionManager(
  registry,
  repo,
  {
    store: logStore,
    bus: loggerBus,
    proxy: llmProxy,
  },
  async (apiKey) => {
    const catalog = await modelCatalog.getModels(apiKey);
    return catalog.models.map((m) => m.id);
  },
  () => ({ apiKey: config.tokenPlanApiKey, globalSystemPrompt: config.systemPrompt }),
);

let wakeupDispatcherRef: WakeupDispatcher | null = null;

const scheduleManager = new ScheduleManager({
  repo,
  bus: loggerBus,
  callbacks: {
    onScheduleUpdated: (job) => {
      sessionManager.broadcastEvent({
        type: "schedule_updated",
        sessionId: job.sessionId,
        job,
      });
    },
    onJobFired: (job) => {
      wakeupDispatcherRef?.enqueueScheduleFired(job);
    },
  },
});

const taskManager = new BackgroundTaskManager({
  repo,
  redactContext,
  bus: loggerBus,
  callbacks: {
    onTaskUpdated: (task) => {
      sessionManager.broadcastEvent({
        type: "task_updated",
        sessionId: task.sessionId,
        task,
      });
    },
    onTaskFinished: (task, tail) => {
      wakeupDispatcherRef?.enqueueTaskFinished(task, tail);
    },
    onPatternMatched: (task, snippet, tail) => {
      wakeupDispatcherRef?.enqueueTaskPatternMatched(task, snippet, tail);
    },
  },
});

const wakeupDispatcher = new WakeupDispatcher({
  repo,
  scheduleManager,
  bus: loggerBus,
  host: {
    isSessionBusy: (sid) => sessionManager.isSessionActive(sid),
    isQueuePaused: (sid) => sessionManager.isQueuePaused(sid),
    clearQueuePaused: (sid) => sessionManager.clearQueuePaused(sid),
    hasQueuedMessages: (sid) => sessionManager.hasQueuedMessages(sid),
    getRuntimeDefaultsSafe: () => sessionManager.getRuntimeDefaultsSafe(),
    runWakeupTurn: (p) => sessionManager.runTurn(p),
    broadcast: (ev) => sessionManager.broadcastEvent(ev),
  },
});
wakeupDispatcherRef = wakeupDispatcher;

const nodeMcpServer = new NodeMcpServer({
  portProvider: () => {
    const addr = server.address();
    return typeof addr === "object" && addr && "port" in addr ? Number(addr.port) : config.port;
  },
  store: nodeStore,
  hub: nodeHub,
});
nodeMcpRef = nodeMcpServer;

const taskMcpServer = new TaskMcpServer({
  portProvider: () => {
    const addr = server.address();
    return typeof addr === "object" && addr && "port" in addr ? Number(addr.port) : config.port;
  },
  taskManager,
  scheduleManager,
});
taskMcpRef = taskMcpServer;

sessionManager.setTaskServices({
  taskManager,
  scheduleManager,
  wakeupDispatcher,
  mcpServer: taskMcpServer,
  nodeMcpServer,
  nodeHub,
  nodeStore,
});

const ALLOWED_HOST_SET = new Set(config.allowedHosts);
const cfAccessVerifier = new CloudflareAccessVerifier(config.cfAccess);

if (config.authMode === "cf-access" && cfAccessVerifier.mode === "unconfigured") {
  console.warn(
    "[token-studio] WARNING: STUDIO_AUTH_MODE=cf-access is enabled without STUDIO_CF_ACCESS_TEAM_DOMAIN / STUDIO_CF_ACCESS_AUD. All CF Access requests will be rejected (fail-closed) until configured.",
  );
}

function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.split(":")[0]?.toLowerCase() ?? "";
  return ALLOWED_HOST_SET.has(host);
}

function isAllowedOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return false;
  try {
    const u = new URL(originHeader);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      ALLOWED_HOST_SET.has(u.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

async function verifyCloudflareAccessIdentity(headers: {
  get?: (name: string) => string | undefined;
  raw?: http.IncomingHttpHeaders;
}): Promise<{ ok: boolean; email?: string; reason?: string }> {
  if (config.authMode !== "cf-access") return { ok: false };
  return cfAccessVerifier.verifyHeaders(headers);
}

function extractToken(req: http.IncomingMessage): string | null {
  const hdr = req.headers["x-studio-token"];
  if (typeof hdr === "string" && hdr.length > 0) return hdr;
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  if (req.url) {
    try {
      const u = new URL(req.url, "http://127.0.0.1");
      const q = u.searchParams.get("token");
      if (q) return q;
    } catch {
      // ignore
    }
  }
  return null;
}

class AuthorizedWorkDirError extends Error {
  readonly status: 400 | 404;
  constructor(status: 400 | 404, message: string) {
    super(message);
    this.status = status;
  }
}

function resolveAuthorizedWorkDir(params: {
  sessionId?: string | null;
  projectId?: string | null;
}): string {
  const sessionId = params.sessionId?.trim();
  const projectId = params.projectId?.trim();

  if (sessionId) {
    const session = repo.getSession(sessionId);
    if (!session) {
      throw new AuthorizedWorkDirError(404, `Session not found: ${sessionId}`);
    }
    if (session.isScratch && !fs.existsSync(session.workDir)) {
      return ensureScratchDir(session.id);
    }
    if (!fs.existsSync(session.workDir) || !fs.statSync(session.workDir).isDirectory()) {
      throw new AuthorizedWorkDirError(
        400,
        `Session working directory does not exist on disk: ${session.workDir}`,
      );
    }
    return fs.realpathSync(session.workDir);
  }

  if (projectId) {
    const project = repo.getProject(projectId);
    if (!project) {
      throw new AuthorizedWorkDirError(404, `Project not found: ${projectId}`);
    }
    if (!fs.existsSync(project.path) || !fs.statSync(project.path).isDirectory()) {
      throw new AuthorizedWorkDirError(
        400,
        `Project directory does not exist on disk: ${project.path}`,
      );
    }
    return fs.realpathSync(project.path);
  }

  throw new AuthorizedWorkDirError(400, "Missing required ?sessionId= or ?projectId= parameter.");
}

const app = new Hono();

// Strict Host + Auth/Origin security + HTTP Audit Logging middleware for all /api/* routes
app.use("/api/*", async (c, next) => {
  const startedAt = Date.now();
  const reqPath = c.req.path;
  const method = c.req.method;
  const host = c.req.header("host");
  if (!isAllowedHost(host)) {
    loggerBus.warn("http", "http.forbidden_host", `Blocked ${method} ${reqPath} from host ${host || "unknown"}`);
    return c.json({ error: "Forbidden host" }, 403);
  }

  const isAttachmentRead =
    method === "GET" && /^\/api\/sessions\/[^/]+\/attachments\/[^/]+$/.test(reqPath);
  const token =
    c.req.header("x-studio-token") ??
    (c.req.header("authorization")?.startsWith("Bearer ")
      ? c.req.header("authorization")?.slice(7).trim()
      : undefined) ??
    (isAttachmentRead ? c.req.query("token") : undefined);

  const origin = c.req.header("origin");
  const isMutating = !["GET", "HEAD", "OPTIONS"].includes(method);

  const tokenOk = token === config.authToken;
  const cfResult = tokenOk
    ? { ok: false }
    : await verifyCloudflareAccessIdentity({
        get: (name) => c.req.header(name),
      });

  if (!tokenOk && !cfResult.ok) {
    loggerBus.warn(
      "http",
      "http.unauthorized",
      `Unauthorized ${method} ${reqPath}${cfResult.reason ? ` (${cfResult.reason})` : ""}`,
    );
    return c.json({ error: "Unauthorized: invalid or missing Studio token" }, 401);
  }

  if (isMutating && origin && !isAllowedOrigin(origin)) {
    loggerBus.warn("http", "http.forbidden_origin", `Forbidden origin ${origin} on ${method} ${reqPath}`);
    return c.json({ error: "Forbidden origin" }, 403);
  }

  await next();

  // Exclude high-frequency polling/log-viewing endpoints to avoid noise & circular logging
  const skipAudit =
    (method === "GET" && reqPath === "/api/health") ||
    (method === "GET" && reqPath.startsWith("/api/logs/")) ||
    (method === "POST" && reqPath === "/api/logs/client");
  if (!skipAudit) {
    const status = c.res.status;
    const durationMs = Date.now() - startedAt;
    if (status >= 400 || isMutating) {
      const sessionMatch = /^\/api\/sessions\/([^/]+)/.exec(reqPath);
      const inferredSessionId =
        c.req.query("sessionId") ||
        (sessionMatch ? decodeURIComponent(sessionMatch[1]!) : undefined);
      const reqTraceId = `req-${crypto.randomUUID().slice(0, 8)}`;
      loggerBus.log({
        level: status >= 500 ? "error" : status >= 400 ? "warn" : "debug",
        subsystem: reqPath.startsWith("/api/workspace/") ? "fs" : "http",
        event: status === 409 ? "fs.conflict" : status === 403 ? "security.blocked" : "http.request",
        traceId: reqTraceId,
        sessionId: inferredSessionId,
        durationMs,
        summary: `${method} ${reqPath} -> ${status} (${durationMs}ms)`,
        data: { method, path: reqPath, status },
      });
    }
  }
});

// ---- Meta & Settings ----

app.get("/api/health", (c) => {
  return c.json({
    ok: true,
    apiKeyConfigured: Boolean(config.tokenPlanApiKey),
    apiKeySource: config.apiKeySource,
    authMode: config.authMode,
    defaultModel: config.defaultModel,
    region: TOKEN_PLAN_ENDPOINTS.region,
    nightDiscountActive: isNightDiscountActive(),
    concurrency: registry.semaphore.stats(),
    activeSessions: sessionManager.listActiveSummaries(),
  });
});

app.get("/api/adapters", async (c) => {
  const adapters = await registry.listStatus();
  return c.json({ adapters });
});

app.get("/api/models", async (c) => {
  const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
  const catalog = await modelCatalog.getModels(config.tokenPlanApiKey, { force });
  return c.json({
    region: TOKEN_PLAN_ENDPOINTS.region,
    endpoints: TOKEN_PLAN_ENDPOINTS,
    nightDiscountActive: isNightDiscountActive(),
    source: catalog.source,
    fetchedAt: catalog.fetchedAt,
    totalLiveCount: catalog.totalLiveCount,
    enabledModels: config.enabledModels,
    models: catalog.models,
    multimodalModels: catalog.multimodalModels,
    error: catalog.error,
  });
});

app.get("/api/settings", (c) => {
  return c.json({
    apiKeyConfigured: Boolean(config.tokenPlanApiKey),
    apiKeySource: config.apiKeySource,
    authMode: config.authMode,
    defaultModel: config.defaultModel,
    systemPrompt: config.systemPrompt,
    maxConcurrentAgents: config.maxConcurrentAgents,
    openCodeServerUrl: config.openCodeServerUrl,
    acpCommand: config.acpCommand,
    acpArgs: config.acpArgs,
    enabledModels: config.enabledModels,
  });
});

app.put("/api/settings", async (c) => {
  const body = UpdateSettingsSchema.safeParse(await c.req.json());
  if (!body.success) {
    return c.json({ error: body.error.flatten() }, 400);
  }

  const d = body.data;
  const toSave: Record<string, unknown> = {};
  if (d.defaultModel !== undefined) {
    config.defaultModel = d.defaultModel;
    toSave.defaultModel = d.defaultModel;
  }
  if (d.systemPrompt !== undefined) {
    config.systemPrompt = d.systemPrompt;
    toSave.systemPrompt = d.systemPrompt;
  }
  if (d.maxConcurrentAgents !== undefined) {
    config.maxConcurrentAgents = d.maxConcurrentAgents;
    registry.semaphore.setMax(d.maxConcurrentAgents);
    toSave.maxConcurrentAgents = d.maxConcurrentAgents;
  }
  if (d.openCodeServerUrl !== undefined) {
    config.openCodeServerUrl = d.openCodeServerUrl;
    toSave.openCodeServerUrl = d.openCodeServerUrl;
  }
  if (d.acpCommand !== undefined) {
    config.acpCommand = d.acpCommand;
    toSave.acpCommand = d.acpCommand;
  }
  if (d.acpArgs !== undefined) {
    config.acpArgs = d.acpArgs;
    toSave.acpArgs = d.acpArgs;
  }
  if (d.enabledModels !== undefined) {
    const normalized =
      d.enabledModels === null
        ? null
        : [...new Set(d.enabledModels.map((m) => m.trim()).filter(Boolean))];
    if (normalized !== null && normalized.length === 0) {
      return c.json({ error: "Select at least one model or pass null to show all." }, 400);
    }
    config.enabledModels = normalized;
    toSave.enabledModels = normalized;
  }

  saveStoredConfig(toSave);
  return c.json({
    ok: true,
    apiKeyConfigured: Boolean(config.tokenPlanApiKey),
    apiKeySource: config.apiKeySource,
    authMode: config.authMode,
    defaultModel: config.defaultModel,
    systemPrompt: config.systemPrompt,
    maxConcurrentAgents: config.maxConcurrentAgents,
    openCodeServerUrl: config.openCodeServerUrl,
    acpCommand: config.acpCommand,
    acpArgs: config.acpArgs,
    enabledModels: config.enabledModels,
  });
});

// ---- Extensions: Skills (.agents/skills/*/SKILL.md) & MCP Servers ----

function resolveOptionalProjectWorkDir(projectId?: string | null): string | undefined {
  const pid = projectId?.trim();
  if (!pid) return undefined;
  const proj = repo.getProject(pid);
  if (!proj || !fs.existsSync(proj.path)) return undefined;
  return proj.path;
}

app.get("/api/extensions", (c) => {
  const workDir = resolveOptionalProjectWorkDir(c.req.query("projectId"));
  const stored = loadStoredConfig();
  const skills = discoverSkills(workDir, stored.skillPrefs);
  const mcpServers = Object.values(stored.mcpServers ?? {})
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(toPublicMcpServer);

  return c.json({
    globalSkillsDir: getGlobalSkillsDir(),
    projectSkillsDir: workDir ? getProjectSkillsDir(workDir) : undefined,
    skills,
    mcpServers,
  });
});

app.get("/api/extensions/slash-commands", (c) => {
  const workDir = resolveOptionalProjectWorkDir(c.req.query("projectId"));
  const stored = loadStoredConfig();
  const commands = listSlashCommands(workDir, stored);
  return c.json({ commands });
});

app.put("/api/extensions/skills/:name", async (c) => {
  const skillName = decodeURIComponent(c.req.param("name")).trim();
  if (!skillName) return c.json({ error: "Missing skill name" }, 400);

  const parsed = UpdateSkillPrefBodySchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  const stored = loadStoredConfig();
  const nextPrefs = { ...(stored.skillPrefs ?? {}) };
  const prev = nextPrefs[skillName] ?? { enabled: true, loadMode: "on-demand" as const };
  nextPrefs[skillName] = {
    enabled: parsed.data.enabled ?? prev.enabled,
    loadMode: parsed.data.loadMode ?? prev.loadMode,
  };
  saveStoredConfig({ skillPrefs: nextPrefs });
  return c.json({ ok: true, name: skillName, preference: nextPrefs[skillName] });
});

app.post("/api/extensions/mcp", async (c) => {
  const parsed = UpsertMcpServerBodySchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  const d = parsed.data;
  if (d.name === "studio_tasks") {
    return c.json({ error: 'Name "studio_tasks" is reserved for built-in background tasks.' }, 400);
  }
  const stored = loadStoredConfig();
  const existing = stored.mcpServers?.[d.name];
  const nextServer: McpServerConfig = {
    name: d.name,
    transport: d.transport,
    enabled: d.enabled,
    loadMode: d.loadMode,
    command: d.transport === "stdio" ? d.command : undefined,
    args: d.transport === "stdio" ? (d.args ?? []).filter((a) => a.length > 0) : undefined,
    env: d.transport === "stdio" ? mergeMcpEnvEntries(d.envEntries, existing?.env) : undefined,
    url: d.transport === "http" ? d.url : undefined,
    bearerTokenEnvVar:
      d.transport === "http" && d.bearerTokenEnvVar ? d.bearerTokenEnvVar : undefined,
    cachedTools: existing?.cachedTools,
    lastTestedAt: existing?.lastTestedAt,
    lastTestError: existing?.lastTestError,
  };

  const nextServers = { ...(stored.mcpServers ?? {}), [d.name]: nextServer };
  saveStoredConfig({ mcpServers: nextServers });
  return c.json({ ok: true, server: toPublicMcpServer(nextServer) });
});

app.delete("/api/extensions/mcp/:name", (c) => {
  const name = decodeURIComponent(c.req.param("name")).trim();
  const stored = loadStoredConfig();
  const nextServers = { ...(stored.mcpServers ?? {}) };
  if (!(name in nextServers)) {
    return c.json({ error: `MCP server not found: ${name}` }, 404);
  }
  delete nextServers[name];
  saveStoredConfig({ mcpServers: nextServers });
  return c.json({ ok: true });
});

app.post("/api/extensions/mcp/:name/test", async (c) => {
  const name = decodeURIComponent(c.req.param("name")).trim();
  const stored = loadStoredConfig();
  const srv = stored.mcpServers?.[name];
  if (!srv) {
    return c.json({ error: `MCP server not found: ${name}` }, 404);
  }

  const res = await testMcpServer(srv);
  const updated: McpServerConfig = {
    ...srv,
    cachedTools: res.ok ? res.tools : srv.cachedTools,
    lastTestedAt: Date.now(),
    lastTestError: res.ok ? undefined : res.error,
  };
  saveStoredConfig({
    mcpServers: { ...(stored.mcpServers ?? {}), [name]: updated },
  });

  return c.json({
    ok: res.ok,
    tools: res.tools,
    error: res.error,
    durationMs: res.durationMs,
    server: toPublicMcpServer(updated),
  });
});

// ---- Safe Local Directory Browser (for Add Project / Bind Folder) ----

app.get("/api/fs/browse", async (c) => {
  try {
    const res = await browseDirectoriesInHome(c.req.query("path"));
    return c.json(res);
  } catch (err) {
    if (err instanceof PathSecurityError) {
      return c.json({ error: err.message }, 403);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

// ---- Projects CRUD ----

app.get("/api/projects", (c) => {
  const activeCounts = sessionManager.getActiveCountsByProjectId();
  const projects = repo.listProjects(activeCounts);
  return c.json({ projects });
});

app.post("/api/projects", async (c) => {
  const parsed = CreateProjectSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }
  try {
    const d = parsed.data;
    if (d.nodeId) {
      const node = nodeStore.getById(d.nodeId);
      if (!node) return c.json({ error: `Node not found: ${d.nodeId}` }, 404);
      const rel = assertSafeNodeRelPath(d.path);
      // Verify the folder exists on the node before registering the project.
      try {
        const res = await nodeHub.enqueue(
          node.id,
          node.lastSeenAt,
          { op: "list", path: rel, cwd: "", body: null },
          15_000,
        );
        if (!res.ok) {
          return c.json({ error: `Not a directory on node: ${rel || "/"}` }, 400);
        }
      } catch (err) {
        if (err instanceof NodeOfflineError) {
          return c.json({ error: "Node đang offline — connect node trước khi thêm project." }, 409);
        }
        if (err instanceof NodeTimeoutError) {
          return c.json({ error: "Node không phản hồi (timeout)." }, 504);
        }
        throw err;
      }
      const project = repo.createProject({ path: rel, name: d.name, nodeId: d.nodeId });
      return c.json({ project }, 201);
    }
    if (!d.path.trim()) return c.json({ error: "Path is required." }, 400);
    const canonicalPath = assertSafeProjectPath(d.path);
    const project = repo.createProject({
      path: canonicalPath,
      name: d.name,
    });
    return c.json({ project }, 201);
  } catch (err) {
    if (err instanceof PathSecurityError) {
      return c.json({ error: err.message }, 403);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.patch("/api/projects/:id", async (c) => {
  const parsed = UpdateProjectSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }
  const project = repo.updateProject(c.req.param("id"), parsed.data);
  if (!project) {
    return c.json({ error: "Project not found" }, 404);
  }
  return c.json({ project });
});

app.delete("/api/projects/:id", async (c) => {
  const projectId = c.req.param("id");
  const deleteSessions = c.req.query("deleteSessions") === "true";

  const deletedSessionIds = deleteSessions ? repo.listProjectSessionIds(projectId) : [];
  if (deleteSessions && deletedSessionIds.length > 0) {
    await Promise.all(deletedSessionIds.map((sid) => sessionManager.abortAndWait(sid, 3000)));
  }

  const deleted = repo.deleteProject(projectId, { deleteSessions });
  if (!deleted) {
    return c.json({ error: "Project not found" }, 404);
  }
  for (const sid of deletedSessionIds) {
    logStore.deleteSessionLogs(sid);
  }
  return c.json({ ok: true });
});

// ---- Sessions CRUD ----

app.get("/api/sessions", (c) => {
  const viewParam = c.req.query("view");
  const view =
    viewParam === "recent" || viewParam === "conversations" || viewParam === "project"
      ? viewParam
      : "all";
  const projectId = c.req.query("projectId") || undefined;
  const search = c.req.query("q") || undefined;
  const includeArchived = c.req.query("includeArchived") === "true";
  const limitRaw = Number(c.req.query("limit") ?? 200);
  const limit = Number.isFinite(limitRaw) ? limitRaw : 200;

  const sessions = repo
    .listSessions({ view, projectId, search, includeArchived, limit })
    .map((s) => sessionManager.enrichSessionSummary(s));

  return c.json({ sessions });
});

app.post("/api/sessions", async (c) => {
  const parsed = CreateSessionSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }
  const d = parsed.data;
  const id = crypto.randomUUID();
  if (d.nodeId && !nodeStore.getById(d.nodeId)) {
    return c.json({ error: `Node not found: ${d.nodeId}` }, 404);
  }

  try {
    if (d.kind === "project") {
      if (!d.projectId) {
        return c.json({ error: "projectId is required when kind is 'project'." }, 400);
      }
      const project = repo.getProject(d.projectId);
      if (!project) {
        return c.json({ error: `Project not found: ${d.projectId}` }, 404);
      }
      if (
        !project.nodeId &&
        (!fs.existsSync(project.path) || !fs.statSync(project.path).isDirectory())
      ) {
        return c.json({ error: `Project directory does not exist: ${project.path}` }, 400);
      }
      if (d.nodeId !== undefined && (d.nodeId ?? null) !== (project.nodeId ?? null)) {
        return c.json({ error: "nodeId does not match the project's node." }, 400);
      }
      const effectiveNodeId = project.nodeId ?? null;

      const session = repo.createSession({
        id,
        kind: "project",
        projectId: project.id,
        workDir: effectiveNodeId ? ensureScratchDir(id) : project.path,
        isScratch: Boolean(effectiveNodeId),
        nodeId: effectiveNodeId,
        title: d.title ?? "New Project Chat",
        adapterId: d.adapterId,
        model: d.model ?? project.defaultModel ?? config.defaultModel,
        permissionMode: d.permissionMode,
      });
      return c.json({ session }, 201);
    }

    // Conversation (chat outside project)
    let workDir: string;
    let isScratch = false;
    if (d.nodeId) {
      workDir = ensureScratchDir(id);
      isScratch = true;
    } else if (d.workDir) {
      workDir = assertSafeProjectPath(d.workDir);
    } else {
      // Create scratch directory eagerly so Auxiliary Drawer / Terminal works immediately
      workDir = ensureScratchDir(id);
      isScratch = true;
    }

    const session = repo.createSession({
      id,
      kind: "conversation",
      projectId: null,
      workDir,
      isScratch,
      nodeId: d.nodeId ?? null,
      title: d.title ?? "New Conversation",
      adapterId: d.adapterId,
      model: d.model ?? config.defaultModel,
      permissionMode: d.permissionMode,
    });
    return c.json({ session }, 201);
  } catch (err) {
    if (err instanceof PathSecurityError) {
      return c.json({ error: err.message }, 403);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get("/api/sessions/:id", (c) => {
  const turnLimitRaw = c.req.query("turnLimit");
  const turnLimitNum = turnLimitRaw ? Number(turnLimitRaw) : undefined;
  const turnLimit =
    turnLimitNum !== undefined && Number.isFinite(turnLimitNum) && turnLimitNum > 0
      ? Math.min(Math.max(Math.floor(turnLimitNum), 1), 200)
      : undefined;
  const detail = sessionManager.getSessionWithLiveState(c.req.param("id"), { turnLimit });
  if (!detail) {
    return c.json({ error: "Session not found" }, 404);
  }
  return c.json({ session: detail });
});

app.get("/api/sessions/:id/turns", (c) => {
  const sessionId = c.req.param("id");
  const session = repo.getSession(sessionId);
  if (!session) {
    return c.json({ error: "Session not found" }, 404);
  }
  const beforeSeqRaw = Number(c.req.query("beforeSeq"));
  if (!Number.isFinite(beforeSeqRaw)) {
    return c.json({ error: "beforeSeq query parameter is required" }, 400);
  }
  const limitRaw = c.req.query("limit");
  const limitNum = limitRaw ? Number(limitRaw) : 15;
  const limit = Number.isFinite(limitNum) && limitNum > 0 ? limitNum : 15;
  const page = repo.listTurnsBefore(sessionId, beforeSeqRaw, limit);
  return c.json(page);
});

app.patch("/api/sessions/:id", async (c) => {
  const sessionId = c.req.param("id");
  const parsed = UpdateSessionSchema.safeParse(await c.req.json());
  if (!parsed.success) {
    return c.json({ error: parsed.error.flatten() }, 400);
  }

  const current = repo.getSession(sessionId);
  if (!current) {
    return c.json({ error: "Session not found" }, 404);
  }

  const d = parsed.data;
  if (d.nodeId && !nodeStore.getById(d.nodeId)) {
    return c.json({ error: `Node not found: ${d.nodeId}` }, 404);
  }
  if (d.nodeId !== undefined && sessionManager.isSessionActive(sessionId)) {
    return c.json({ error: "Cannot change the remote node while a turn is running." }, 409);
  }
  const changingWorkScope = d.workDir !== undefined || d.projectId !== undefined;

  if (changingWorkScope) {
    if (sessionManager.isSessionActive(sessionId)) {
      return c.json(
        { error: "Cannot change session folder or project while a turn is running." },
        409,
      );
    }
    if (current.turnCount > 0) {
      return c.json(
        {
          error:
            "Working directory is locked after the first message to keep conversation history consistent. Start a new chat for a different folder.",
        },
        409,
      );
    }
  }

  try {
    let nextKind = current.kind;
    let nextProjectId = current.projectId;
    let nextWorkDir = current.workDir;
    let nextIsScratch = current.isScratch;
    let nextNodeId = current.nodeId ?? null;
    const oldScratchDir = current.isScratch ? current.workDir : null;

    if (d.projectId !== undefined) {
      if (d.projectId === null) {
        nextKind = "conversation";
        nextProjectId = null;
        if (d.workDir) {
          nextWorkDir = assertSafeProjectPath(d.workDir);
          nextIsScratch = false;
        } else if (!current.isScratch) {
          nextWorkDir = ensureScratchDir(current.id);
          nextIsScratch = true;
        }
      } else {
        const project = repo.getProject(d.projectId);
        if (!project) {
          return c.json({ error: `Project not found: ${d.projectId}` }, 404);
        }
        nextKind = "project";
        nextProjectId = project.id;
        nextNodeId = project.nodeId ?? null;
        nextWorkDir = project.path;
        nextIsScratch = false;
      }
    } else if (d.workDir !== undefined) {
      nextWorkDir = assertSafeProjectPath(d.workDir);
      nextKind = "conversation";
      nextProjectId = null;
      nextNodeId = null;
      nextIsScratch = false;
    }
    // Explicit nodeId wins; switching to "Conversation" keeps the current node
    // so a remote chat stays on its machine.
    if (d.nodeId !== undefined) nextNodeId = d.nodeId ?? null;

    if (nextKind === "project" && nextProjectId) {
      const proj = repo.getProject(nextProjectId);
      if (d.nodeId !== undefined && proj && nextNodeId !== (proj.nodeId ?? null)) {
        return c.json({ error: "nodeId does not match the project's node." }, 400);
      }
      if (!nextNodeId && proj && !proj.nodeId) {
        nextWorkDir = proj.path;
        nextIsScratch = false;
      }
    }
    if (nextNodeId) {
      nextWorkDir = ensureScratchDir(current.id);
      nextIsScratch = true;
    }

    const updated = repo.updateSession(sessionId, {
      title: d.title,
      pinned: d.pinned,
      archived: d.archived,
      adapterId: d.adapterId,
      model: d.model,
      permissionMode: d.permissionMode,
      kind: nextKind,
      projectId: nextProjectId,
      workDir: nextWorkDir,
      isScratch: nextIsScratch,
      nodeId: nextNodeId,
    });

    if (oldScratchDir && !nextIsScratch) {
      safeRemoveScratchDir(oldScratchDir, current.id, true);
    }

    return c.json({
      session: updated ? sessionManager.enrichSessionSummary(updated) : null,
    });
  } catch (err) {
    if (err instanceof PathSecurityError) {
      return c.json({ error: err.message }, 403);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.delete("/api/sessions/:id", async (c) => {
  const deleted = await sessionManager.deleteSessionSafe(c.req.param("id"));
  if (!deleted) {
    return c.json({ error: "Session not found" }, 404);
  }
  return c.json({ ok: true });
});

app.post("/api/sessions/:id/abort", (c) => {
  const ok = sessionManager.abortTurn(c.req.param("id"));
  return c.json({ ok });
});

// ---- Per-session message queue ----

app.get("/api/sessions/:id/queue", (c) => {
  const sessionId = c.req.param("id");
  if (!repo.getSession(sessionId)) {
    return c.json({ error: "Session not found" }, 404);
  }
  return c.json({ items: repo.listQueuedMessages(sessionId) });
});

app.post("/api/sessions/:id/queue", async (c) => {
  const sessionId = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = EnqueueMessageSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid queue payload", issues: parsed.error.issues.slice(0, 5) }, 400);
  }
  try {
    const item = sessionManager.enqueueMessage({ sessionId, ...parsed.data });
    return c.json({ item, items: repo.listQueuedMessages(sessionId) });
  } catch (err) {
    if (err instanceof SessionQueueError) {
      return c.json({ error: err.message }, err.status as 400 | 404 | 409);
    }
    throw err;
  }
});

app.delete("/api/sessions/:id/queue/:messageId", (c) => {
  const ok = sessionManager.removeQueuedMessage(c.req.param("id"), c.req.param("messageId"));
  if (!ok) {
    return c.json({ error: "Queued message not found" }, 404);
  }
  return c.json({ items: repo.listQueuedMessages(c.req.param("id")) });
});

app.post("/api/sessions/:id/queue/:messageId/send-now", async (c) => {
  try {
    const result = await sessionManager.sendQueuedNow(c.req.param("id"), c.req.param("messageId"));
    return c.json(result);
  } catch (err) {
    if (err instanceof SessionQueueError) {
      return c.json({ error: err.message }, err.status as 400 | 404 | 409);
    }
    throw err;
  }
});

// ---- Background Tasks, Schedules & Reactive Wakeups ----

app.get("/api/sessions/:id/tasks", (c) => {
  const sessionId = c.req.param("id");
  if (!repo.getSession(sessionId)) {
    return c.json({ error: "Session not found" }, 404);
  }
  return c.json({
    tasks: taskManager.listTasks(sessionId),
    schedules: scheduleManager.listJobs(sessionId),
    wakeupPaused: wakeupDispatcher.getPausedState(sessionId),
  });
});

app.get("/api/tasks/:taskId/log", (c) => {
  const taskId = c.req.param("taskId");
  const fromOffsetRaw = c.req.query("fromOffset");
  const tailBytesRaw = c.req.query("tailBytes");
  const fromOffset =
    fromOffsetRaw !== undefined && /^\d+$/.test(fromOffsetRaw) ? Number(fromOffsetRaw) : undefined;
  const tailBytes =
    tailBytesRaw !== undefined && /^\d+$/.test(tailBytesRaw) ? Number(tailBytesRaw) : undefined;
  try {
    return c.json(taskManager.readTaskLog(taskId, { fromOffset, tailBytes }));
  } catch (err) {
    if (err instanceof BackgroundTaskError && err.code === "TASK_NOT_FOUND") {
      return c.json({ error: err.message }, 404);
    }
    throw err;
  }
});

app.post("/api/tasks/:taskId/input", async (c) => {
  const taskId = c.req.param("taskId");
  const body = await c.req.json().catch(() => null);
  const input = typeof body?.input === "string" ? body.input : null;
  if (!input || input.length > 16384) {
    return c.json({ error: "Invalid input payload (must be 1..16384 chars)" }, 400);
  }
  try {
    return c.json(taskManager.sendInput(taskId, input));
  } catch (err) {
    if (err instanceof BackgroundTaskError) {
      const status = err.code === "TASK_NOT_FOUND" ? 404 : 409;
      return c.json({ error: err.message }, status);
    }
    throw err;
  }
});

app.post("/api/tasks/:taskId/kill", async (c) => {
  const taskId = c.req.param("taskId");
  try {
    const task = await taskManager.killTask(taskId);
    return c.json({ ok: true, task });
  } catch (err) {
    if (err instanceof BackgroundTaskError && err.code === "TASK_NOT_FOUND") {
      return c.json({ error: err.message }, 404);
    }
    throw err;
  }
});

app.delete("/api/schedules/:jobId", (c) => {
  const job = scheduleManager.cancelJob(c.req.param("jobId"));
  if (!job) {
    return c.json({ error: "Scheduled job not found" }, 404);
  }
  return c.json({ ok: true, schedule: job });
});

app.post("/api/sessions/:id/wakeup/resume", (c) => {
  const sessionId = c.req.param("id");
  if (!repo.getSession(sessionId)) {
    return c.json({ error: "Session not found" }, 404);
  }
  wakeupDispatcher.resumeSession(sessionId);
  return c.json({ ok: true });
});

// ---- Revert conversation to before a turn ----

app.post("/api/sessions/:id/revert", async (c) => {
  const sessionId = c.req.param("id");
  const body = await c.req.json().catch(() => null);
  const parsed = RevertSessionSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "Invalid revert payload", issues: parsed.error.issues.slice(0, 5) }, 400);
  }
  try {
    const result = await sessionManager.revertToTurn(sessionId, parsed.data.turnId);
    return c.json(result);
  } catch (err) {
    if (err instanceof SessionRevertError) {
      return c.json({ error: err.message }, err.status as 400 | 404 | 409);
    }
    throw err;
  }
});

app.get("/api/sessions/:id/context-stats", (c) => {
  const sessionId = c.req.param("id");
  const session = repo.getSession(sessionId);
  if (!session) {
    return c.json({ error: "Session not found" }, 404);
  }
  return c.json({ stats: logStore.getSessionContextStats(sessionId) });
});

app.post("/api/sessions/:id/compact", async (c) => {
  const sessionId = c.req.param("id");
  if (!config.tokenPlanApiKey) {
    return c.json(
      { error: "Missing Alibaba Token Plan API Key. Configure it in Settings first." },
      400,
    );
  }

  let preferredModel: string | undefined;
  try {
    const raw = (await c.req.json()) as { model?: unknown };
    if (typeof raw?.model === "string" && raw.model.trim()) {
      preferredModel = raw.model.trim();
    }
  } catch {
    // empty JSON body is fine
  }

  let availableModels: string[] | undefined;
  try {
    const catalog = await modelCatalog.getModels(config.tokenPlanApiKey);
    availableModels = catalog.models.map((m) => m.id);
  } catch {
    // fallback to default flash selection
  }

  try {
    const result = await sessionManager.compactSession({
      sessionId,
      apiKey: config.tokenPlanApiKey,
      preferredModel,
      availableModels,
    });
    return c.json(result);
  } catch (err) {
    if (err instanceof SessionCompactionError) {
      return c.json({ error: err.message }, err.status as 400 | 404 | 409 | 502 | 503);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

const MAX_UPLOAD_FILES = 8;
const MAX_UPLOAD_FILE_BYTES = 10 * 1024 * 1024; // 10 MB per file
const MAX_INLINE_TEXT_BYTES = 128 * 1024; // inline UTF-8 text up to 128 KB
const MAX_INLINE_TEXT_CHARS = 60_000;

const TEXT_ATTACHMENT_EXTS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".json",
  ".jsonl",
  ".csv",
  ".tsv",
  ".log",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".zsh",
  ".bash",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sql",
  ".graphql",
  ".env",
]);

function inferAttachmentMime(fileName: string, fallback?: string): string {
  const ext = path.extname(fileName).toLowerCase();
  const byExt: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".pdf": "application/pdf",
    ".json": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/markdown; charset=utf-8",
    ".log": "text/plain; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
  };
  return byExt[ext] ?? (fallback || "application/octet-stream");
}

function isLikelyTextAttachment(fileName: string, mimeType: string, buf: Buffer): boolean {
  if (buf.byteLength > MAX_INLINE_TEXT_BYTES) return false;
  const ext = path.extname(fileName).toLowerCase();
  const mimeLower = mimeType.toLowerCase();
  const hint =
    mimeLower.startsWith("text/") ||
    mimeLower === "application/json" ||
    mimeLower === "application/xml" ||
    mimeLower === "application/javascript" ||
    TEXT_ATTACHMENT_EXTS.has(ext);
  if (!hint) return false;
  const sampleLen = Math.min(buf.byteLength, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return false;
  }
  return true;
}

app.post("/api/sessions/:id/attachments", async (c) => {
  const sessionId = c.req.param("id");
  const session = repo.getSession(sessionId);
  if (!session) {
    return c.json({ error: "Session not found" }, 404);
  }

  try {
    const form = await c.req.formData();
    const rawEntries = form.getAll("files");
    const files: File[] = [];
    for (const entry of rawEntries) {
      if (entry instanceof File) {
        files.push(entry);
      }
    }
    if (files.length === 0) {
      return c.json({ error: "No files provided in multipart field 'files'." }, 400);
    }
    if (files.length > MAX_UPLOAD_FILES) {
      return c.json({ error: `Maximum ${MAX_UPLOAD_FILES} files per message.` }, 400);
    }

    const dir = ensureAttachmentsDir(sessionId);
    const attachments: AttachedContext[] = [];

    for (const file of files) {
      if (file.size > MAX_UPLOAD_FILE_BYTES) {
        return c.json(
          { error: `File "${file.name}" exceeds 10 MB limit.` },
          400,
        );
      }

      const originalName = (file.name || "attachment").trim() || "attachment";
      const safeBase = originalName.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "file";
      const storedName = `${crypto.randomBytes(4).toString("hex")}-${safeBase}`;
      const diskPath = path.join(dir, storedName);

      const arrayBuf = await file.arrayBuffer();
      const buf = Buffer.from(arrayBuf);
      fs.writeFileSync(diskPath, buf, { mode: 0o600 });

      const mimeType = inferAttachmentMime(originalName, file.type);
      const selection = isLikelyTextAttachment(originalName, mimeType, buf)
        ? buf.toString("utf8").slice(0, MAX_INLINE_TEXT_CHARS)
        : undefined;

      attachments.push({
        path: diskPath,
        name: originalName,
        mimeType,
        size: buf.byteLength,
        kind: "upload",
        previewUrl: `/api/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(storedName)}`,
        selection,
      });
    }

    return c.json({ attachments }, 201);
  } catch (err) {
    if (err instanceof PathSecurityError) {
      return c.json({ error: err.message }, 403);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get("/api/sessions/:id/attachments/:file", (c) => {
  const sessionId = c.req.param("id");
  const fileName = c.req.param("file");
  try {
    const filePath = resolveAttachmentPath(sessionId, fileName);
    const buf = fs.readFileSync(filePath);
    const mime = inferAttachmentMime(fileName);
    return new Response(buf, {
      headers: {
        "Content-Type": mime,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=3600",
      },
    });
  } catch (err) {
    if (err instanceof PathSecurityError) {
      return c.json({ error: err.message }, 404);
    }
    return c.json({ error: "Failed to read attachment" }, 400);
  }
});

// ---- Session / Project Scoped Workspace APIs (Secondary Editor Drawer) ----

function getWorkDirFromContext(c: { req: { query: (k: string) => string | undefined } }): string {
  return resolveAuthorizedWorkDir({
    sessionId: c.req.query("sessionId"),
    projectId: c.req.query("projectId"),
  });
}


// ---- Node-backed workspace (sessions bound to a remote node) ----

const NODE_TREE_IGNORED = new Set(["node_modules", ".git", "dist", ".pnpm-store", ".next", ".turbo", "coverage"]);

interface NodeWorkspaceContext {
  node: RemoteNodeRecord;
  basePath: string;
}

function getNodeContext(c: Context): NodeWorkspaceContext | null {
  const sessionId = c.req.query("sessionId")?.trim();
  if (sessionId) {
    const session = repo.getSession(sessionId);
    if (!session?.nodeId) return null;
    const node = nodeStore.getById(session.nodeId);
    if (!node) return null;
    const project = session.projectId ? repo.getProject(session.projectId) : null;
    const basePath = project && project.nodeId === node.id ? project.path : "";
    return { node, basePath };
  }
  const projectId = c.req.query("projectId")?.trim();
  if (projectId) {
    const project = repo.getProject(projectId);
    if (!project?.nodeId) return null;
    const node = nodeStore.getById(project.nodeId);
    if (!node) return null;
    return { node, basePath: project.path };
  }
  return null;
}

function nodeRouteError(c: Context, err: unknown): Response {
  if (err instanceof NodeOfflineError) return c.json({ error: err.message }, 409);
  if (err instanceof NodeTimeoutError) return c.json({ error: err.message }, 504);
  return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
}

function nodeRpc(node: RemoteNodeRecord, input: Omit<NodeCommand, "id">, timeoutMs = NODE_FS_TIMEOUT_MS) {
  return nodeHub.enqueue(node.id, node.lastSeenAt, input, timeoutMs);
}

function buildNodeTree(body: Buffer): FileNode[] {
  const byPath = new Map<string, FileNode>();
  for (const line of body.toString("utf8").split("\n")) {
    if (!line) continue;
    const t1 = line.indexOf("\t");
    const t2 = line.indexOf("\t", t1 + 1);
    if (t1 < 1 || t2 < 0) continue;
    const rel = line.slice(t2 + 1);
    if (!rel || byPath.has(rel)) continue;
    const type = line.slice(0, t1) === "d" ? "directory" : "file";
    const fn: FileNode = {
      name: rel.split("/").pop() ?? rel,
      path: rel,
      type,
      size: Number(line.slice(t1 + 1, t2)) || 0,
    };
    if (type === "directory") fn.children = [];
    byPath.set(rel, fn);
  }
  const roots: FileNode[] = [];
  for (const [rel, fn] of byPath) {
    const i = rel.lastIndexOf("/");
    const parent = i > 0 ? byPath.get(rel.slice(0, i)) : undefined;
    if (parent?.children) parent.children.push(fn);
    else roots.push(fn);
  }
  const sortRec = (ns: FileNode[]) => {
    ns.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1));
    for (const n of ns) if (n.children) sortRec(n.children);
  };
  sortRec(roots);
  return roots;
}

/** Fallback for nodes running an older script without the "tree" op: BFS list, capped. */
async function nodeTreeFallback(node: RemoteNodeRecord, basePath: string): Promise<FileNode[]> {
  const roots: FileNode[] = [];
  const queue: Array<{ rel: string; nodeRel: string; depth: number; children: FileNode[] }> = [
    { rel: "", nodeRel: basePath, depth: 0, children: roots },
  ];
  let ops = 0;
  while (queue.length > 0 && ops < 150) {
    const item = queue.shift()!;
    ops++;
    try {
      const r = await nodeRpc(node, { op: "list", path: item.nodeRel, cwd: "", body: null });
      if (!r.ok) continue;
      for (const e of parseDirList(r.body, item.rel)) {
        const fn: FileNode = { name: e.name, path: e.path, type: e.type, size: e.size };
        if (e.type === "directory") {
          fn.children = [];
          if (item.depth < 4 && !NODE_TREE_IGNORED.has(e.name)) {
            const childNodeRel = basePath ? `${basePath}/${e.path}` : e.path;
            queue.push({ rel: e.path, nodeRel: childNodeRel, depth: item.depth + 1, children: fn.children });
          }
        }
        item.children.push(fn);
      }
    } catch (err) {
      if (ops === 1) throw err;
      // offline/timeout mid-tree: return partial tree
      break;
    }
  }
  return roots;
}

async function nodeWorkspaceTree(c: Context, ctx: NodeWorkspaceContext): Promise<Response> {
  try {
    let tree: FileNode[];
    const r = await nodeRpc(ctx.node, { op: "tree", path: ctx.basePath, cwd: "", body: null });
    if (!r.ok) {
      const errMsg = r.body.toString("utf8") || "tree failed";
      if (errMsg.includes("unknown op")) {
        tree = await nodeTreeFallback(ctx.node, ctx.basePath);
      } else {
        return c.json({ error: errMsg }, 400);
      }
    } else {
      tree = buildNodeTree(r.body);
    }
    const workspaceRoot = ctx.basePath
      ? `node:${ctx.node.name}/${ctx.basePath}`
      : `node:${ctx.node.name}`;
    return c.json({ workspaceRoot, tree });
  } catch (err) {
    return nodeRouteError(c, err);
  }
}

app.get("/api/workspace/tree", async (c) => {
  const nodeCtx = getNodeContext(c);
  if (nodeCtx) return nodeWorkspaceTree(c, nodeCtx);
  try {
    const workDir = getWorkDirFromContext(c);
    const tree = fsService.listTree(workDir);
    return c.json({ workspaceRoot: workDir, tree });
  } catch (err) {
    if (err instanceof AuthorizedWorkDirError) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get("/api/workspace/file", async (c) => {
  const relPath = c.req.query("path");
  if (!relPath) return c.json({ error: "Missing ?path=" }, 400);
  const nodeCtx = getNodeContext(c);
  if (nodeCtx) {
    const scoped = resolveNodeScopedPath(nodeCtx.basePath, relPath, false);
    if (!scoped.ok) return c.json({ error: scoped.error }, 400);
    try {
      const r = await nodeRpc(nodeCtx.node, { op: "read", path: scoped.nodePath, cwd: "", body: null });
      if (!r.ok) return c.json({ error: r.body.toString("utf8") || "read failed" }, 400);
      return c.json({
        path: scoped.displayPath,
        content: r.body.toString("utf8"),
        hash: sha256(r.body),
        size: r.body.length,
        mtimeMs: r.mtimeMs ?? 0,
        language: inferLanguage(scoped.displayPath),
      });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  }
  try {
    const workDir = getWorkDirFromContext(c);
    const file = fsService.readFile(workDir, relPath);
    return c.json(file);
  } catch (err) {
    if (err instanceof AuthorizedWorkDirError) {
      return c.json({ error: err.message }, err.status);
    }
    if (err instanceof PathSecurityError) {
      return c.json({ error: err.message }, 403);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.put("/api/workspace/file", async (c) => {
  const body = SaveFileBodySchema.safeParse(await c.req.json());
  if (!body.success) return c.json({ error: body.error.flatten() }, 400);

  const nodeCtx = getNodeContext(c);
  if (nodeCtx) {
    const scoped = resolveNodeScopedPath(nodeCtx.basePath, body.data.path, false);
    if (!scoped.ok) return c.json({ error: scoped.error }, 400);
    try {
      if (body.data.expectedHash && !body.data.force) {
        const cur = await nodeRpc(nodeCtx.node, { op: "read", path: scoped.nodePath, cwd: "", body: null });
        const currentHash = cur.ok ? sha256(cur.body) : "";
        if (currentHash && currentHash !== body.data.expectedHash) {
          return c.json({ error: "File changed on the node since it was opened.", code: "CONFLICT", currentHash }, 409);
        }
      }
      const bytes = Buffer.from(body.data.content, "utf8");
      const r = await nodeRpc(nodeCtx.node, { op: "write", path: scoped.nodePath, cwd: "", body: bytes });
      if (!r.ok) return c.json({ error: r.body.toString("utf8") || "write failed" }, 400);
      return c.json({ ok: true, hash: sha256(bytes), size: bytes.length, mtimeMs: Date.now() });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  }

  try {
    const workDir = getWorkDirFromContext(c);
    const result = fsService.writeFile(
      workDir,
      body.data.path,
      body.data.content,
      body.data.expectedHash,
      body.data.force,
    );
    return c.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof AuthorizedWorkDirError) {
      return c.json({ error: err.message }, err.status);
    }
    if (err instanceof PathSecurityError) {
      return c.json({ error: err.message }, 403);
    }
    if (err instanceof ConflictError) {
      return c.json(
        { error: err.message, code: "CONFLICT", currentHash: err.currentHash },
        409,
      );
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.post("/api/workspace/path", async (c) => {
  const body = CreatePathBodySchema.safeParse(await c.req.json());
  if (!body.success) return c.json({ error: body.error.flatten() }, 400);

  const nodeCtx = getNodeContext(c);
  if (nodeCtx) {
    const scoped = resolveNodeScopedPath(nodeCtx.basePath, body.data.path, false);
    if (!scoped.ok) return c.json({ error: scoped.error }, 400);
    try {
      const op: NodeOp = body.data.type === "directory" ? "mkdir" : "write";
      const r = await nodeRpc(nodeCtx.node, {
        op,
        path: scoped.nodePath,
        cwd: "",
        body: op === "write" ? Buffer.from(body.data.content ?? "", "utf8") : null,
      });
      if (!r.ok) return c.json({ error: r.body.toString("utf8") || "create failed" }, 400);
      return c.json({ ok: true, path: scoped.displayPath });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  }

  try {
    const workDir = getWorkDirFromContext(c);
    const res = fsService.createPath(
      workDir,
      body.data.path,
      body.data.type,
      body.data.content,
    );
    return c.json({ ok: true, ...res });
  } catch (err) {
    if (err instanceof AuthorizedWorkDirError) {
      return c.json({ error: err.message }, err.status);
    }
    if (err instanceof PathSecurityError) return c.json({ error: err.message }, 403);
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.delete("/api/workspace/path", async (c) => {
  const relPath = c.req.query("path");
  if (!relPath) return c.json({ error: "Missing ?path=" }, 400);
  const nodeCtx = getNodeContext(c);
  if (nodeCtx) {
    const scoped = resolveNodeScopedPath(nodeCtx.basePath, relPath, false);
    if (!scoped.ok) return c.json({ error: scoped.error }, 400);
    try {
      const r = await nodeRpc(nodeCtx.node, { op: "delete", path: scoped.nodePath, cwd: "", body: null });
      if (!r.ok) return c.json({ error: r.body.toString("utf8") || "delete failed" }, 400);
      return c.json({ ok: true });
    } catch (err) {
      return nodeRouteError(c, err);
    }
  }
  try {
    const workDir = getWorkDirFromContext(c);
    fsService.deletePath(workDir, relPath);
    return c.json({ ok: true });
  } catch (err) {
    if (err instanceof AuthorizedWorkDirError) {
      return c.json({ error: err.message }, err.status);
    }
    if (err instanceof PathSecurityError) return c.json({ error: err.message }, 403);
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get("/api/workspace/git-status", async (c) => {
  if (getNodeContext(c)) return c.json({ isGitRepo: false, entries: [] });
  try {
    const workDir = getWorkDirFromContext(c);
    const status = await getGitStatus(workDir);
    return c.json(status);
  } catch (err) {
    if (err instanceof AuthorizedWorkDirError) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get("/api/workspace/git-log", async (c) => {
  if (getNodeContext(c)) return c.json({ isGitRepo: false, commits: [] });
  const limitRaw = Number(c.req.query("limit") ?? 60);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(200, Math.max(1, Math.floor(limitRaw)))
    : 60;
  try {
    const workDir = getWorkDirFromContext(c);
    const result = await getGitLog(workDir, limit);
    return c.json(result);
  } catch (err) {
    if (err instanceof AuthorizedWorkDirError) {
      return c.json({ error: err.message }, err.status);
    }
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

app.get("/api/workspace/git-diff", async (c) => {
  const relPath = c.req.query("path");
  if (!relPath) return c.json({ error: "Missing ?path=" }, 400);
  if (getNodeContext(c)) return c.json({ original: "", diff: "" });
  try {
    const workDir = getWorkDirFromContext(c);
    const result = await getGitFileOriginal(workDir, relPath);
    return c.json(result);
  } catch (err) {
    if (err instanceof AuthorizedWorkDirError) {
      return c.json({ error: err.message }, err.status);
    }
    if (err instanceof PathSecurityError) return c.json({ error: err.message }, 403);
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
  }
});

// ---- Observability: Logs, LLM Request Inspector & AGY JSONL Export ----


// ---- Remote Nodes (outbound tunnel registry + file/exec RPC) ----

const NODE_FS_TIMEOUT_MS = 30_000;
const NODE_EXEC_TIMEOUT_MS = 120_000;
const WEB_NODE_EXEC_TIMEOUT_MS = 90_000;
const NODE_ASSETS_DIR = path.resolve(__dirname, "../assets");
const NODE_MAX_RESULT_BYTES = 8 * 1024 * 1024;

function getRequestBaseUrl(c: Context): string {
  const rawProto = c.req.header("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  const proto = rawProto === "https" ? "https" : "http";
  const host = (c.req.header("host") ?? "127.0.0.1").replace(/[\r\n\s'"]/g, "");
  return `${proto}://${host}`;
}

/** Node project paths are relative to the node root; "" addresses the root. */
function assertSafeNodeRelPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("/") || trimmed.includes("\\") || /^[A-Za-z]:/.test(trimmed)) {
    throw new PathSecurityError("Node project path must be relative to the node root.");
  }
  const segs = trimmed.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  if (segs.includes("..")) {
    throw new PathSecurityError("Node project path must stay inside the node root.");
  }
  return segs.join("/");
}

function buildNodeConnectInfo(
  node: RemoteNodeRecord,
  baseUrl: string,
  connectToken: string,
  expiresAt: number,
): RemoteNodeConnectInfo {
  return {
    nodeId: node.id,
    token: connectToken,
    expiresAt,
    baseUrl,
    // One paste does it all: bootstrap + persist credential + install the OS
    // service (launchd/systemd-user/Scheduled Task) so closing the terminal
    // does not kill the node. Drop the flag to run foreground instead.
    bashCommand: `curl -fsSL ${baseUrl}/tunnel/k-node.sh | bash -s -- --url ${baseUrl} --token ${connectToken} --install-service`,
    windowsCommand: `powershell -NoProfile -Command "$env:K_URL='${baseUrl}'; $env:K_TOKEN='${connectToken}'; $env:K_INSTALL_SERVICE='1'; irm ${baseUrl}/tunnel/k-node.ps1 | iex"`,
  };
}

type NodeCommandOutcome =
  | { ok: true; result: NodeCommandResult }
  | { ok: false; response: Response };

async function nodeCommand(
  c: Context,
  input: Omit<NodeCommand, "id">,
  timeoutMs: number,
): Promise<NodeCommandOutcome> {
  const node = nodeStore.getById(c.req.param("id") ?? "");
  if (!node) return { ok: false, response: c.json({ error: "Node not found" }, 404) };
  try {
    const result = await nodeHub.enqueue(node.id, node.lastSeenAt, input, timeoutMs);
    return { ok: true, result };
  } catch (err) {
    if (err instanceof NodeOfflineError) return { ok: false, response: c.json({ error: err.message }, 409) };
    if (err instanceof NodeTimeoutError) return { ok: false, response: c.json({ error: err.message }, 504) };
    return {
      ok: false,
      response: c.json({ error: err instanceof Error ? err.message : String(err) }, 400),
    };
  }
}

app.get("/api/nodes", (c) => {
  const nodes = nodeStore
    .list()
    .map((n) => nodeStore.toSummary(n, nodeHub.isOnline(n.id, n.lastSeenAt)));
  return c.json({ nodes });
});

app.post("/api/nodes", async (c) => {
  const body = CreateNodeBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: body.error.flatten() }, 400);
  const node = nodeStore.create(body.data.name);
  // No token here: connect tokens are one-time + short-lived and are only
  // issued when the user actually copies the connect command.
  return c.json({ node: nodeStore.toSummary(node, false) });
});

app.delete("/api/nodes/:id", async (c) => {
  const id = c.req.param("id");
  if (!nodeStore.getById(id)) return c.json({ error: "Node not found" }, 404);
  // Node projects cascade-delete with the node; their sessions would block
  // the FK (ON DELETE RESTRICT), and conversation sessions bound to this node
  // would otherwise fall back to VPS via ON DELETE SET NULL. Clean up all.
  const projectIds = repo
    .listProjects()
    .filter((proj) => proj.nodeId === id)
    .map((proj) => proj.id);
  const projectSessionIds = projectIds.flatMap((pid) => repo.listProjectSessionIds(pid));
  const directNodeSessionIds = repo.listNodeSessionIds(id);
  const allSessionIds = [...new Set([...projectSessionIds, ...directNodeSessionIds])];
  await Promise.all(allSessionIds.map((sid) => sessionManager.deleteSessionSafe(sid)));
  for (const pid of projectIds) {
    repo.deleteProject(pid, { deleteSessions: true });
  }
  nodeHub.drop(id);
  nodeStore.delete(id);
  return c.json({ ok: true });
});

app.post("/api/nodes/:id/revoke", (c) => {
  const id = c.req.param("id");
  if (!nodeStore.getById(id)) return c.json({ error: "Node not found" }, 404);
  nodeStore.revokeToken(id);
  nodeHub.drop(id);
  return c.json({ ok: true });
});

// Issue a fresh one-time connect token (5 min TTL). Issuing revokes any
// previous unused token for this node. The long-lived node credential is
// never returned by the web API.
app.post("/api/nodes/:id/connect-token", (c) => {
  const node = nodeStore.getById(c.req.param("id"));
  if (!node) return c.json({ error: "Node not found" }, 404);
  const issued = nodeStore.issueConnectToken(node.id);
  if (!issued) return c.json({ error: "Node not found" }, 404);
  return c.json({
    connect: buildNodeConnectInfo(node, getRequestBaseUrl(c), issued.token, issued.expiresAt),
  });
});

app.post("/api/nodes/:id/list", async (c) => {
  const body = NodePathBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: body.error.flatten() }, 400);
  const pathError = nodePathError(body.data.path, true);
  if (pathError) return c.json({ error: pathError }, 400);
  const outcome = await nodeCommand(c, { op: "list", path: body.data.path, cwd: "", body: null }, NODE_FS_TIMEOUT_MS);
  if (!outcome.ok) return outcome.response;
  const result = outcome.result;
  if (!result.ok) return c.json({ error: result.body.toString("utf8") || "list failed" }, 400);
  const entries: RemoteDirEntry[] = [];
  for (const line of result.body.toString("utf8").split("\n")) {
    if (!line) continue;
    const t1 = line.indexOf("\t");
    const t2 = line.indexOf("\t", t1 + 1);
    const t3 = line.indexOf("\t", t2 + 1);
    if (t1 < 1 || t2 < 0 || t3 < 0) continue;
    const name = line.slice(t3 + 1);
    if (!name) continue;
    entries.push({
      name,
      path: body.data.path ? `${body.data.path}/${name}` : name,
      type: line.slice(0, t1) === "d" ? "directory" : "file",
      size: Number(line.slice(t1 + 1, t2)) || 0,
      mtimeMs: (Number(line.slice(t2 + 1, t3)) || 0) * 1000,
    });
  }
  entries.sort((a, b) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1,
  );
  return c.json({ path: body.data.path, entries });
});

app.post("/api/nodes/:id/read", async (c) => {
  const body = NodePathBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: body.error.flatten() }, 400);
  const pathError = nodePathError(body.data.path, false);
  if (pathError) return c.json({ error: pathError }, 400);
  const outcome = await nodeCommand(c, { op: "read", path: body.data.path, cwd: "", body: null }, NODE_FS_TIMEOUT_MS);
  if (!outcome.ok) return outcome.response;
  const result = outcome.result;
  if (!result.ok) return c.json({ error: result.body.toString("utf8") || "read failed" }, 400);
  return c.json({
    path: body.data.path,
    content: result.body.toString("utf8"),
    hash: sha256(result.body),
    size: result.body.length,
    mtimeMs: result.mtimeMs ?? 0,
    language: inferLanguage(body.data.path),
  });
});

app.post("/api/nodes/:id/write", async (c) => {
  const body = NodeWriteBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: body.error.flatten() }, 400);
  const pathError = nodePathError(body.data.path, false);
  if (pathError) return c.json({ error: pathError }, 400);
  const bytes = Buffer.from(body.data.content, "utf8");
  const outcome = await nodeCommand(c, { op: "write", path: body.data.path, cwd: "", body: bytes }, NODE_FS_TIMEOUT_MS);
  if (!outcome.ok) return outcome.response;
  const result = outcome.result;
  if (!result.ok) return c.json({ error: result.body.toString("utf8") || "write failed" }, 400);
  return c.json({ ok: true, hash: sha256(bytes), size: bytes.length, mtimeMs: Date.now() });
});

app.post("/api/nodes/:id/mkdir", async (c) => {
  const body = NodePathBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: body.error.flatten() }, 400);
  const pathError = nodePathError(body.data.path, false);
  if (pathError) return c.json({ error: pathError }, 400);
  const outcome = await nodeCommand(c, { op: "mkdir", path: body.data.path, cwd: "", body: null }, NODE_FS_TIMEOUT_MS);
  if (!outcome.ok) return outcome.response;
  if (!outcome.result.ok) return c.json({ error: outcome.result.body.toString("utf8") || "mkdir failed" }, 400);
  return c.json({ ok: true });
});

app.post("/api/nodes/:id/delete", async (c) => {
  const body = NodePathBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: body.error.flatten() }, 400);
  const pathError = nodePathError(body.data.path, false);
  if (pathError) return c.json({ error: pathError }, 400);
  const outcome = await nodeCommand(c, { op: "delete", path: body.data.path, cwd: "", body: null }, NODE_FS_TIMEOUT_MS);
  if (!outcome.ok) return outcome.response;
  if (!outcome.result.ok) return c.json({ error: outcome.result.body.toString("utf8") || "delete failed" }, 400);
  return c.json({ ok: true });
});

app.post("/api/nodes/:id/exec", async (c) => {
  const body = NodeExecBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: body.error.flatten() }, 400);
  const cwdError = nodePathError(body.data.cwd ?? "", true);
  if (cwdError) return c.json({ error: cwdError }, 400);
  const outcome = await nodeCommand(
    c,
    { op: "exec", path: "", cwd: body.data.cwd ?? "", body: Buffer.from(body.data.command, "utf8") },
    WEB_NODE_EXEC_TIMEOUT_MS,
  );
  if (!outcome.ok) return outcome.response;
  const result = outcome.result;
  if (!result.ok) return c.json({ error: result.body.toString("utf8") || "exec failed" }, 400);
  return c.json({ exitCode: result.exitCode ?? -1, output: result.body.toString("utf8") });
});

app.get("/api/logs/stats", (c) => {
  return c.json({ stats: logStore.getStats() });
});

app.get("/api/logs/events", (c) => {
  const limitRaw = Number(c.req.query("limit") ?? 100);
  const beforeRaw = c.req.query("beforeId") ? Number(c.req.query("beforeId")) : undefined;
  const entries = logStore.listSystemLogs({
    subsystem: c.req.query("subsystem") || undefined,
    level: c.req.query("level") || undefined,
    traceId: c.req.query("traceId") || undefined,
    sessionId: c.req.query("sessionId") || undefined,
    turnId: c.req.query("turnId") || undefined,
    llmRequestId: c.req.query("llmRequestId") || undefined,
    toolCallId: c.req.query("toolCallId") || undefined,
    q: c.req.query("q") || undefined,
    beforeId: beforeRaw && Number.isFinite(beforeRaw) ? beforeRaw : undefined,
    limit: Number.isFinite(limitRaw) ? limitRaw : 100,
  });
  return c.json({ entries });
});

app.get("/api/logs/llm", (c) => {
  const limitRaw = Number(c.req.query("limit") ?? 100);
  const requests = logStore.listLlmRequests({
    sessionId: c.req.query("sessionId") || undefined,
    turnId: c.req.query("turnId") || undefined,
    status: c.req.query("status") || undefined,
    model: c.req.query("model") || undefined,
    limit: Number.isFinite(limitRaw) ? limitRaw : 100,
  });
  return c.json({ requests });
});

app.get("/api/logs/llm/:id", async (c) => {
  const detail = await logStore.getLlmRequestDetail(c.req.param("id"));
  if (!detail) {
    return c.json({ error: "LLM request log not found" }, 404);
  }
  return c.json({ request: detail });
});

app.get("/api/logs/trace/:turnId", async (c) => {
  const trace = await logStore.getTurnTrace(c.req.param("turnId"));
  return c.json({ trace });
});

app.get("/api/logs/turn-counts", (c) => {
  const sessionId = c.req.query("sessionId");
  if (!sessionId) return c.json({ counts: {} });
  const detail = repo.getSessionWithTurns(sessionId);
  if (!detail) return c.json({ counts: {} });
  const counts = logStore.getLlmCountsByTurnIds(detail.turns.map((t) => t.id));
  return c.json({ counts });
});

app.get("/api/logs/export/:sessionId", async (c) => {
  const sessionId = c.req.param("sessionId");
  const detail = sessionManager.getSessionWithLiveState(sessionId);
  if (!detail) {
    return c.json({ error: "Session not found" }, 404);
  }
  const jsonl = await logStore.exportSessionJsonl(detail);
  const safeName = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
  return new Response(jsonl, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Content-Disposition": `attachment; filename="token-studio-${safeName}.jsonl"`,
    },
  });
});

const CLIENT_LOG_WINDOW_MS = 60_000;
const CLIENT_LOG_MAX_PER_WINDOW = 60;
const clientLogTimestamps: number[] = [];

app.post("/api/logs/client", async (c) => {
  const now = Date.now();
  while (clientLogTimestamps.length > 0 && now - clientLogTimestamps[0]! > CLIENT_LOG_WINDOW_MS) {
    clientLogTimestamps.shift();
  }
  if (clientLogTimestamps.length >= CLIENT_LOG_MAX_PER_WINDOW) {
    return c.json({ ok: false, dropped: "rate_limited" }, 429);
  }

  let body: Record<string, unknown>;
  try {
    body = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const rawLevel = typeof body.level === "string" ? body.level : "error";
  const level =
    rawLevel === "debug" || rawLevel === "info" || rawLevel === "warn" || rawLevel === "error"
      ? rawLevel
      : "error";
  const event =
    typeof body.event === "string" && body.event.trim()
      ? body.event.trim().slice(0, 80)
      : "ui.error";
  const summary =
    typeof body.summary === "string" && body.summary.trim()
      ? body.summary.trim().slice(0, 400)
      : "Client UI error";
  const sessionId =
    typeof body.sessionId === "string" && body.sessionId.trim()
      ? body.sessionId.trim().slice(0, 128)
      : undefined;
  const turnId =
    typeof body.turnId === "string" && body.turnId.trim()
      ? body.turnId.trim().slice(0, 128)
      : undefined;
  const data =
    body.data && typeof body.data === "object" && !Array.isArray(body.data)
      ? (body.data as Record<string, unknown>)
      : undefined;

  clientLogTimestamps.push(now);
  loggerBus.log({
    level,
    subsystem: "ui",
    event,
    traceId: turnId ? `trace-${turnId}` : undefined,
    sessionId,
    turnId,
    summary,
    data,
  });
  return c.json({ ok: true });
});

app.post("/api/logs/prune", async (c) => {
  const result = await logStore.prune();
  return c.json({ ok: true, ...result });
});

app.delete("/api/logs", (c) => {
  logStore.clearAllLogs();
  return c.json({ ok: true });
});

// ---- Local Transparent LLM Wire Proxy (MUST be registered BEFORE static fallback `*`) ----
app.all("/llm-proxy/*", (c) => llmProxy.handleProxyRequest(c));
app.all("/internal/mcp", (c) => taskMcpServer.handleRequest(c));
app.all("/internal/node-mcp", (c) => nodeMcpServer.handleRequest(c));


// ---- Node tunnel (outbound long-poll; node-token auth, outside /api/* studio auth) ----
// These paths must be excluded from Cloudflare Access (Bypass app for path "tunnel"),
// otherwise the node script receives a 302 to the Access login page.

const tunnelAuthFailLimiter = new TunnelRateLimiter({ windowMs: 60_000, maxHits: 20 });
const tunnelBootstrapLimiter = new TunnelRateLimiter({ windowMs: 60_000, maxHits: 15 });
const tunnelScriptLimiter = new TunnelRateLimiter({ windowMs: 60_000, maxHits: 30 });

function getTunnelClientIp(c: Context): string {
  const cf = c.req.header("cf-connecting-ip")?.trim();
  if (cf) return cf;
  const realIp = c.req.header("x-real-ip")?.trim();
  if (realIp) return realIp;
  const xff = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  return xff || "local";
}

function parseTunnelNodeMeta(c: Context): { hostname: string | null; platform: string | null } {
  let hostname: string | null = null;
  const hostHeader = c.req.header("x-k-host");
  if (hostHeader) {
    try {
      hostname = Buffer.from(hostHeader, "base64").toString("utf8").slice(0, 120) || null;
    } catch {
      hostname = null;
    }
  }
  const platform = c.req.header("x-k-platform")?.slice(0, 40) ?? null;
  return { hostname, platform };
}

function tunnelAuthNode(c: Context): RemoteNodeRecord | null {
  if (!isAllowedHost(c.req.header("host"))) return null;
  const auth = c.req.header("authorization");
  const token = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  return nodeStore.getByToken(token);
}

function serveNodeScript(c: Context, file: string): Response {
  if (!isAllowedHost(c.req.header("host"))) return c.json({ error: "Forbidden host" }, 403);
  const ip = getTunnelClientIp(c);
  const rl = tunnelScriptLimiter.check(ip);
  if (!rl.allowed) {
    return c.json({ error: "Too many requests" }, 429, { "Retry-After": String(rl.retryAfterSec) });
  }
  const target = path.join(NODE_ASSETS_DIR, file);
  if (!fs.existsSync(target)) return c.text("Node script missing on server", 500);
  let content = fs.readFileSync(target);
  if (content.length >= 3 && content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf) {
    content = content.subarray(3);
  }
  return new Response(content, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

app.get("/tunnel/k-node.sh", (c) => serveNodeScript(c, "k-node.sh"));
app.get("/tunnel/k-node.ps1", (c) => serveNodeScript(c, "k-node.ps1"));

app.post("/tunnel/bootstrap", (c) => {
  if (!isAllowedHost(c.req.header("host"))) return c.json({ error: "Forbidden host" }, 403);
  const ip = getTunnelClientIp(c);
  const bRl = tunnelBootstrapLimiter.check(ip);
  if (!bRl.allowed) {
    return c.json({ error: "Too many bootstrap requests" }, 429, { "Retry-After": String(bRl.retryAfterSec) });
  }
  const failCheck = tunnelAuthFailLimiter.isBlocked(ip);
  if (failCheck.blocked) {
    return c.json({ error: "Too many unauthorized attempts" }, 429, { "Retry-After": String(failCheck.retryAfterSec) });
  }

  const auth = c.req.header("authorization");
  const bearer = auth?.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  const consumed = nodeStore.consumeConnectToken(bearer);
  if (!consumed) {
    const stillAllowed = tunnelAuthFailLimiter.record(ip);
    if (stillAllowed) {
      loggerBus.warn("http", "tunnel.bootstrap_unauthorized", `Unauthorized tunnel bootstrap from host ${c.req.header("host") || "unknown"}`);
    }
    return c.json({ error: "Unauthorized or expired connect token" }, 401);
  }

  const { hostname, platform } = parseTunnelNodeMeta(c);
  nodeStore.touch(consumed.node.id, hostname, platform);
  // Drop any stale session/waiter running on the previous credential.
  nodeHub.drop(consumed.node.id);
  return c.json(
    { nodeId: consumed.node.id, token: consumed.token },
    200,
    { "Cache-Control": "no-store" },
  );
});

app.post("/tunnel/heartbeat", (c) => {
  if (!isAllowedHost(c.req.header("host"))) return c.json({ error: "Forbidden host" }, 403);
  const ip = getTunnelClientIp(c);
  const failCheck = tunnelAuthFailLimiter.isBlocked(ip);
  if (failCheck.blocked) {
    return c.json({ error: "Too many unauthorized attempts" }, 429, { "Retry-After": String(failCheck.retryAfterSec) });
  }
  const node = tunnelAuthNode(c);
  if (!node) {
    tunnelAuthFailLimiter.record(ip);
    return c.json({ error: "Unauthorized node token" }, 401);
  }
  nodeHub.heartbeat(node.id);
  if (nodeHub.consumeDbTouch(node.id)) {
    nodeStore.touch(node.id, null, null);
  }
  return c.body(null, 204);
});

app.get("/tunnel/poll", async (c) => {
  if (!isAllowedHost(c.req.header("host"))) {
    return c.json({ error: "Unauthorized node token" }, 401);
  }
  const ip = getTunnelClientIp(c);
  const failCheck = tunnelAuthFailLimiter.isBlocked(ip);
  if (failCheck.blocked) {
    return c.json({ error: "Too many unauthorized attempts" }, 429, { "Retry-After": String(failCheck.retryAfterSec) });
  }

  const node = tunnelAuthNode(c);
  if (!node) {
    const stillAllowed = tunnelAuthFailLimiter.record(ip);
    if (stillAllowed) {
      loggerBus.warn("http", "tunnel.unauthorized", `Unauthorized tunnel poll from host ${c.req.header("host") || "unknown"}`);
    }
    return c.json({ error: "Unauthorized node token" }, 401);
  }

  const { hostname, platform } = parseTunnelNodeMeta(c);
  const metaChanged =
    (hostname !== null && hostname !== node.hostname) ||
    (platform !== null && platform !== node.platform);
  if (nodeHub.consumeDbTouch(node.id) || metaChanged) {
    nodeStore.touch(node.id, hostname, platform);
  }

  const { cmd, superseded } = await nodeHub.poll(node.id, c.req.raw.signal);
  if (superseded) {
    return c.json(
      { error: "Superseded by another tunnel connection" },
      409,
      { "X-K-Superseded": "1", "Cache-Control": "no-store" },
    );
  }
  if (!cmd) return c.body(null, 204, { "Cache-Control": "no-store" });
  const timeoutSec = Math.max(5, Math.ceil((cmd.timeoutMs ?? NODE_FS_TIMEOUT_MS) / 1000));
  return new Response(cmd.body ?? null, {
    status: 200,
    headers: {
      "Content-Type": "application/octet-stream",
      "Cache-Control": "no-store",
      "X-K-Id": cmd.id,
      "X-K-Op": cmd.op,
      "X-K-Path": Buffer.from(cmd.path, "utf8").toString("base64"),
      "X-K-Cwd": Buffer.from(cmd.cwd, "utf8").toString("base64"),
      "X-K-Timeout": String(timeoutSec),
    },
  });
});

app.post("/tunnel/result", async (c) => {
  if (!isAllowedHost(c.req.header("host"))) return c.json({ error: "Forbidden host" }, 403);
  const ip = getTunnelClientIp(c);
  const failCheck = tunnelAuthFailLimiter.isBlocked(ip);
  if (failCheck.blocked) {
    return c.json({ error: "Too many unauthorized attempts" }, 429, { "Retry-After": String(failCheck.retryAfterSec) });
  }
  const node = tunnelAuthNode(c);
  if (!node) {
    tunnelAuthFailLimiter.record(ip);
    return c.json({ error: "Unauthorized node token" }, 401);
  }
  const cl = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(cl) && cl > NODE_MAX_RESULT_BYTES) {
    return c.json({ error: "Result too large" }, 413);
  }
  const commandId = c.req.header("x-k-id") ?? "";
  const ok = (c.req.header("x-k-status") ?? "ok") === "ok";
  const exitRaw = c.req.header("x-k-exit");
  const mtimeRaw = c.req.header("x-k-mtime");
  const raw = await c.req.arrayBuffer();
  if (raw.byteLength > NODE_MAX_RESULT_BYTES) return c.json({ error: "Result too large" }, 413);
  const accepted = nodeHub.complete(node.id, commandId, {
    ok,
    exitCode: exitRaw ? Number(exitRaw) : null,
    mtimeMs: mtimeRaw ? Number(mtimeRaw) * 1000 : null,
    body: Buffer.from(raw),
  });
  return c.json({ ok: true, accepted });
});

app.all("/tunnel", (c) => c.json({ error: "Not found" }, 404));
app.all("/tunnel/*", (c) => c.json({ error: "Not found" }, 404));

// Static fallback for production build (apps/web/dist)
const webDistDir = path.resolve(__dirname, "../../web/dist");
app.get("*", (c) => {
  if (!fs.existsSync(webDistDir)) {
    return c.text(
      "K Studio Server running. Start the Vite dev UI with `pnpm dev` or build `apps/web`.",
      200,
    );
  }
  const reqPath = c.req.path === "/" ? "/index.html" : c.req.path;
  const candidate = path.resolve(webDistDir, `.${reqPath}`);
  const safeTarget =
    candidate.startsWith(webDistDir) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
      ? candidate
      : path.join(webDistDir, "index.html");
  const ext = path.extname(safeTarget);
  const mime: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".json": "application/json",
  };
  return new Response(fs.readFileSync(safeTarget), {
    headers: { "Content-Type": mime[ext] ?? "application/octet-stream" },
  });
});

const requestListener = getRequestListener(app.fetch);
const server = http.createServer(requestListener);

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 2 * 1024 * 1024,
});

const tunnelWss = new WebSocketServer({
  noServer: true,
  maxPayload: 12 * 1024 * 1024,
});

function getRawClientIp(req: http.IncomingMessage): string {
  const cf = req.headers["cf-connecting-ip"];
  if (typeof cf === "string" && cf.trim()) return cf.trim();
  const realIp = req.headers["x-real-ip"];
  if (typeof realIp === "string" && realIp.trim()) return realIp.trim();
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) return xff.split(",")[0]?.trim() || "local";
  return "local";
}

server.on("upgrade", (req, socket, head) => {
  void (async () => {
    if (!isAllowedHost(req.headers.host)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    // Multiplexed remote-node tunnel WS: uses node Bearer token (not CF Access / Origin).
    if (pathname === "/tunnel/ws") {
      const ip = getRawClientIp(req);
      const failCheck = tunnelAuthFailLimiter.isBlocked(ip);
      if (failCheck.blocked) {
        socket.write(
          `HTTP/1.1 429 Too Many Requests\r\nRetry-After: ${failCheck.retryAfterSec}\r\n\r\n`,
        );
        socket.destroy();
        return;
      }
      const auth = req.headers.authorization;
      const bearer = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      const node = nodeStore.getByToken(bearer);
      if (!node) {
        const stillAllowed = tunnelAuthFailLimiter.record(ip);
        if (stillAllowed) {
          loggerBus.warn(
            "ws",
            "tunnel.ws_unauthorized",
            `Unauthorized tunnel WS from host ${req.headers.host || "unknown"}`,
          );
        }
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      let hostname: string | null = null;
      const hostHdr = req.headers["x-k-host"];
      if (typeof hostHdr === "string" && hostHdr) {
        try {
          hostname = Buffer.from(hostHdr, "base64").toString("utf8").slice(0, 120) || null;
        } catch {
          hostname = null;
        }
      }
      const platHdr = req.headers["x-k-platform"];
      const platform = typeof platHdr === "string" ? platHdr.slice(0, 40) : null;
      nodeStore.touch(node.id, hostname, platform);

      tunnelWss.handleUpgrade(req, socket, head, (ws) => {
        const handle: NodeSocketHandle = {
          send: (cmd) => {
            if (ws.readyState !== ws.OPEN) return false;
            try {
              const timeoutSec = Math.max(
                5,
                Math.ceil((cmd.timeoutMs ?? NODE_FS_TIMEOUT_MS) / 1000),
              );
              ws.send(
                JSON.stringify({
                  type: "cmd",
                  id: cmd.id,
                  op: cmd.op,
                  path: cmd.path,
                  cwd: cmd.cwd,
                  body: cmd.body ? cmd.body.toString("base64") : "",
                  timeoutSec,
                }),
              );
              return true;
            } catch {
              return false;
            }
          },
          close: (code, reason) => {
            try {
              ws.close(code, reason);
            } catch {
              // ignore
            }
          },
        };

        nodeHub.attachSocket(node.id, handle);

        let alive = true;
        const pingTimer = setInterval(() => {
          if (ws.readyState !== ws.OPEN) return;
          if (!alive) {
            ws.terminate();
            return;
          }
          alive = false;
          try {
            ws.ping();
          } catch {
            // ignore
          }
        }, 25_000);
        ws.on("pong", () => {
          alive = true;
          nodeHub.heartbeat(node.id);
          if (nodeHub.consumeDbTouch(node.id)) {
            nodeStore.touch(node.id, null, null);
          }
        });

        ws.on("message", (raw) => {
          try {
            const msg = JSON.parse(String(raw)) as {
              type?: string;
              id?: string;
              ok?: boolean;
              exitCode?: number | null;
              mtimeMs?: number | null;
              body?: string;
            };
            if (msg.type === "ping") {
              nodeHub.heartbeat(node.id);
              if (nodeHub.consumeDbTouch(node.id)) {
                nodeStore.touch(node.id, null, null);
              }
              if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "pong" }));
              return;
            }
            if (msg.type === "result" && typeof msg.id === "string" && msg.id) {
              const bodyBuf =
                typeof msg.body === "string" && msg.body.length > 0
                  ? Buffer.from(msg.body, "base64")
                  : Buffer.alloc(0);
              if (bodyBuf.byteLength > NODE_MAX_RESULT_BYTES) return;
              nodeHub.complete(node.id, msg.id, {
                ok: msg.ok !== false,
                exitCode: typeof msg.exitCode === "number" ? msg.exitCode : null,
                mtimeMs: typeof msg.mtimeMs === "number" ? msg.mtimeMs * 1000 : null,
                body: bodyBuf,
              });
              if (nodeHub.consumeDbTouch(node.id)) {
                nodeStore.touch(node.id, null, null);
              }
            }
          } catch {
            // ignore malformed tunnel frames
          }
        });

        const cleanup = () => {
          clearInterval(pingTimer);
          nodeHub.detachSocket(node.id, handle);
        };
        ws.on("close", cleanup);
        ws.on("error", cleanup);
      });
      return;
    }

    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }

    const token = extractToken(req);
    const tokenOk = token === config.authToken;
    const cfResult = tokenOk
      ? { ok: false }
      : await verifyCloudflareAccessIdentity({ raw: req.headers });
    if (!tokenOk && !cfResult.ok) {
      loggerBus.warn(
        "ws",
        "ws.unauthorized",
        `Unauthorized WS upgrade on ${req.url ?? "/"}${cfResult.reason ? ` (${cfResult.reason})` : ""}`,
      );
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

  if (
    pathname !== "/ws/workspace" &&
    pathname !== "/ws/terminal" &&
    pathname !== "/ws/agent" &&
    pathname !== "/ws/logs"
  ) {
    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
    socket.destroy();
    return;
  }

  // Validate scoped workDir BEFORE upgrading workspace or terminal WebSockets
  let scopedWorkDir: string | null = null;
  if (pathname === "/ws/workspace" || pathname === "/ws/terminal") {
    try {
      scopedWorkDir = resolveAuthorizedWorkDir({
        sessionId: url.searchParams.get("sessionId"),
        projectId: url.searchParams.get("projectId"),
      });
    } catch (err) {
      const code = err instanceof AuthorizedWorkDirError ? err.status : 400;
      const reason = code === 404 ? "Not Found" : "Bad Request";
      socket.write(`HTTP/1.1 ${code} ${reason}\r\n\r\n`);
      socket.destroy();
      return;
    }
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    if (pathname === "/ws/logs") {
      loggerBus.attachSocket(ws);
      return;
    }

    if (pathname === "/ws/workspace" && scopedWorkDir) {
      watcherManager.attach(scopedWorkDir, ws);
      return;
    }

    if (pathname === "/ws/terminal" && scopedWorkDir) {
      const cols = Number(url.searchParams.get("cols") ?? 100);
      const rows = Number(url.searchParams.get("rows") ?? 28);
      const termSessionId = url.searchParams.get("sessionId") || undefined;
      loggerBus.info(
        "terminal",
        "terminal.spawn",
        `PTY attached (${cols}x${rows}) at ${scopedWorkDir}`,
        {
          traceId: `term-${crypto.randomUUID().slice(0, 8)}`,
          sessionId: termSessionId,
        },
      );
      terminalManager.attach(ws, scopedWorkDir, cols, rows);
      return;
    }

    if (pathname === "/ws/agent") {
      const clientId = `ws-${crypto.randomUUID().slice(0, 8)}`;
      let closed = false;
      // Keepalive: proxies (nginx default proxy_read_timeout 60s, Cloudflare)
      // drop idle upgraded connections, which the browser reports as code=1006
      // and the UI used to surface as repeated "reconnected" toasts while the
      // user was just typing. Ping every 25s and drop peers that stop answering.
      let alive = true;
      const pingTimer = setInterval(() => {
        if (ws.readyState !== ws.OPEN) return;
        if (!alive) {
          ws.terminate();
          return;
        }
        alive = false;
        try {
          ws.ping();
        } catch {
          /* socket already closing */
        }
      }, 25_000);
      ws.on("pong", () => {
        alive = true;
      });
      loggerBus.debug("ws", "ws.agent.connect", `Agent WS connected (${clientId})`, {
        traceId: clientId,
      });

      const unsubscribe = sessionManager.subscribe((event) => {
        if (ws.readyState !== ws.OPEN) return;
        try {
          ws.send(JSON.stringify(event));
        } catch (err) {
          loggerBus.warn(
            "ws",
            "ws.agent.send_error",
            `Agent WS send failed (${clientId}): ${err instanceof Error ? err.message : String(err)}`,
            {
              traceId: clientId,
              sessionId: "sessionId" in event ? event.sessionId : undefined,
              turnId: "turnId" in event ? event.turnId : undefined,
              data: { eventType: event.type },
            },
          );
        }
      });

      const cleanup = (kind: "close" | "error", detail?: { code?: number; reason?: string; error?: string }) => {
        if (closed) return;
        closed = true;
        clearInterval(pingTimer);
        unsubscribe();
        const abnormal =
          kind === "error" ||
          (detail?.code !== undefined && detail.code !== 1000 && detail.code !== 1001 && detail.code !== 1005);
        loggerBus.log({
          level: abnormal ? "warn" : "debug",
          subsystem: "ws",
          event: kind === "error" ? "ws.agent.error" : "ws.agent.close",
          traceId: clientId,
          summary:
            kind === "error"
              ? `Agent WS error (${clientId}): ${detail?.error ?? "unknown"}`
              : `Agent WS closed (${clientId}, code=${detail?.code ?? "unknown"}${detail?.reason ? `, ${detail.reason}` : ""})`,
          data: detail,
        });
      };

      ws.on("close", (code, reasonBuf) => {
        const reason = reasonBuf?.toString("utf8").slice(0, 120) || undefined;
        cleanup("close", { code, reason });
      });
      ws.on("error", (err) => {
        cleanup("error", { error: err instanceof Error ? err.message : String(err) });
      });

      ws.on("message", (raw) => {
        try {
          const parsed = AgentClientMessageSchema.safeParse(JSON.parse(String(raw)));
          if (!parsed.success) {
            loggerBus.warn("ws", "ws.agent.invalid_payload", `Invalid agent WS payload (${clientId})`, {
              traceId: clientId,
              data: { issues: parsed.error.issues.slice(0, 5) },
            });
            ws.send(
              JSON.stringify({
                type: "error",
                sessionId: "unknown",
                turnId: "invalid",
                code: "INVALID_PAYLOAD",
                message: "Invalid agent message payload",
              }),
            );
            return;
          }

          if (parsed.data.type === "abort_turn") {
            sessionManager.abortTurn(parsed.data.sessionId);
            return;
          }

          void sessionManager.runTurn({
            sessionId: parsed.data.sessionId,
            clientTurnId: parsed.data.clientTurnId,
            prompt: parsed.data.prompt,
            adapterId: parsed.data.adapterId,
            model: parsed.data.model,
            permissionMode: parsed.data.permissionMode,
            apiKey: config.tokenPlanApiKey,
            globalSystemPrompt: config.systemPrompt,
            attachedContext: parsed.data.attachedContext,
          });
        } catch {
          // ignore malformed JSON
        }
      });
    }
  });
  })().catch((err) => {
    loggerBus.error(
      "ws",
      "ws.upgrade_error",
      `WS upgrade error: ${err instanceof Error ? err.message : String(err)}`,
    );
    try {
      socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
      socket.destroy();
    } catch {
      // ignore
    }
  });
});

server.listen(config.port, "127.0.0.1", () => {
  const restoredSched = scheduleManager.restoreOnBoot();
  if (restoredSched.armed > 0 || restoredSched.misfired > 0 || restoredSched.cancelled > 0) {
    console.log(
      `[token-studio] Schedules restored on boot: armed=${restoredSched.armed}, misfired=${restoredSched.misfired}, cancelled=${restoredSched.cancelled}`,
    );
  }
  console.log(`[token-studio] Server listening on http://127.0.0.1:${config.port}`);
  console.log(`[token-studio] SQLite DB: ${STUDIO_DB_PATH}`);
  console.log(`[token-studio] Logs DB: ${logStore.dbPath}`);
  console.log(
    `[token-studio] Alibaba Token Plan key: ${config.tokenPlanApiKey ? `configured (${config.apiKeySource})` : "not configured yet"}`,
  );
  console.log(
    `[token-studio] Auth mode: ${config.authMode}${config.authMode === "cf-access" ? ` (cf-verify=${cfAccessVerifier.mode})` : ""} (allowed hosts: ${config.allowedHosts.join(", ")})`,
  );
  loggerBus.info("system", "server.boot", `K Studio Server listening on 127.0.0.1:${config.port}`, {
    data: { port: config.port, apiKeyConfigured: Boolean(config.tokenPlanApiKey) },
  });
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(pruneInterval);
  scheduleManager.shutdownAll();
  wakeupDispatcher.disposeAll();
  taskMcpServer.disposeAll();
  nodeMcpServer.disposeAll();
  nodeHub.dropAll();
  llmProxy.disposeAll();
  await sessionManager.abortAllAndShutdown(3000);
  await taskManager.shutdownAll(1500);
  terminalManager.killAll();
  await watcherManager.stopAll();
  for (const client of [...wss.clients, ...tunnelWss.clients]) {
    try {
      client.close();
    } catch {
      // ignore
    }
  }
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    setTimeout(resolve, 1000);
  });
  await logStore.close();
  closeStudioDatabase(db);
  process.exit(0);
};

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
