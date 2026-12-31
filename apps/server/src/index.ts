import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { AdapterRegistry, enableNativeVpnIsolation } from "@studio/adapters";
import { nativeProxy } from "./native-vpn.js";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { AgentSessionManager } from "./agent/sessions.js";
import { AgyAcpRuntimeManager } from "./agy/runtime-manager.js";
import { CloudflareAccessVerifier } from "./auth/cf-access.js";
import { CodexOpenAiService } from "./codex-openai/service.js";
import { ClaudeCodeService } from "./claude-code/service.js";
import { OpenAiCompatService } from "./openai-compat/service.js";
import {
  CONVERSATIONS_ROOT,
  initRuntimeConfig,
  STUDIO_CLAUDE_HOME_DIR,
  STUDIO_CODEX_HOME_DIR,
  STUDIO_CONFIG_DIR,
  loadStoredConfig,
  STUDIO_DB_PATH,
  STUDIO_LOGS_DIR,
} from "./config.js";
import {
  closeStudioDatabase,
  migrateLocalWorkspaceToNode,
  openStudioDatabase,
  recoverInterruptedTurns,
  recoverOrphanedBackgroundTasks,
  recoverStaleHqLocks,
} from "./db/database.js";
import { StudioRepository } from "./db/repository.js";
import { LoggerBus } from "./logging/bus.js";
import { LlmProxyManager } from "./logging/llm-proxy.js";
import { maskSecretValue, type RedactContext } from "./logging/redact.js";
import { LogStore } from "./logging/store.js";
import { ModelCatalogService } from "./models/catalog.js";
import { AndroidReleaseService } from "./android/release-service.js";
import { collectMcpSecretsForRedaction } from "./extensions/manager.js";
import { ExtMcpProxy } from "./extensions/mcp-proxy.js";
import { NotificationService } from "./notifications/service.js";
import { NodeMcpServer } from "./nodes/mcp-server.js";
import { SfClient } from "./nodes/sf-client.js";
import { registerApiAuthMiddleware } from "./routes/auth-middleware.js";
import { registerAgyRoutes } from "./routes/agy.js";
import { registerClaudeCodeRoutes } from "./routes/claude-code.js";
import { registerCodexOpenAiRoutes } from "./routes/codex-openai.js";
import { registerOpenAiCompatRoutes } from "./routes/openai-compat.js";
import type { ServerDeps } from "./routes/deps.js";
import { registerLogRoutes } from "./routes/logs.js";
import { registerMetaRoutes } from "./routes/meta.js";
import { registerAndroidRoutes } from "./routes/android.js";
import { registerTtsRoutes } from "./routes/tts.js";
import { TtsService } from "./tts/service.js";
import { registerNotificationRoutes } from "./routes/notifications.js";
import { registerNodeRoutes } from "./routes/nodes.js";
import { registerProjectRoutes } from "./routes/projects.js";
import { registerSessionRoutes } from "./routes/sessions.js";
import { registerTaskRoutes } from "./routes/tasks.js";
import { MuseService, setDefaultMuseService } from "./agent/muse.js";
import { registerWorkspaceRoutes } from "./routes/workspace.js";
import { InfisicalSecretManager } from "./vault/infisical.js";
import { ConversationsMcpServer } from "./conversations/mcp-server.js";
import { SubagentManager } from "./subagents/manager.js";
import { SubagentMcpServer } from "./subagents/mcp-server.js";
import { TodoMcpServer } from "./todos/mcp-server.js";
import { WidgetMcpServer } from "./widgets/mcp-server.js";
import { SkillsMcpServer } from "./extensions/skills-mcp-server.js";
import { TaskMcpServer } from "./tasks/mcp-server.js";
import { ScheduleManager } from "./tasks/schedule-manager.js";
import { BackgroundTaskManager } from "./tasks/task-manager.js";
import { WakeupDispatcher } from "./tasks/wakeup-dispatcher.js";
import { DevOpsRunner } from "./hq/devops-runner.js";
import { HqApprovalService } from "./hq/approval-service.js";
import { HqMcpServer } from "./hq/mcp-server.js";
import { HqOrchestrator } from "./hq/orchestrator.js";
import { ProjectWriteLockManager } from "./hq/lock-manager.js";
import { HqRegistryService } from "./hq/registry.js";
import { GracefulRestartController } from "./hq/restart-controller.js";
import { registerHqRoutes } from "./hq/routes.js";
import { ensureAttachmentsDir } from "./workspace/security.js";
import { attachWebSocketHandler } from "./ws/handler.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const infisicalSecrets = new InfisicalSecretManager();
if (infisicalSecrets.isConfigured()) {
  try {
    const { status } = await infisicalSecrets.sync();
    console.log(
      `[token-studio] Synced ${status.loadedCount} static secret(s) from Infisical (${status.environment}${status.secretPath}).`,
    );
  } catch (err) {
    console.warn(
      `[token-studio] Infisical sync failed at boot (continuing with local env/config): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
const config = initRuntimeConfig();

// Open SQLite database & recover any turns interrupted by a previous server crash/restart
const db = openStudioDatabase(STUDIO_DB_PATH);
const migrateTargetNodeId = process.env.SF_MIGRATE_LOCAL_TO_NODE_ID?.trim();
if (migrateTargetNodeId) {
  const migrateFsRoot = process.env.SF_MIGRATE_LOCAL_FS_ROOT?.trim() || "/home/admin";
  const migRes = migrateLocalWorkspaceToNode(db, {
    targetNodeId: migrateTargetNodeId,
    localFsRoot: migrateFsRoot,
    conversationsRoot: CONVERSATIONS_ROOT,
  });
  console.log(
    `[token-studio] Migrated local workspace -> node=${migrateTargetNodeId} (root=${migrateFsRoot}): projectsMigrated=${migRes.projectsMigrated}, projectsMerged=${migRes.projectsMerged}, sessionsMigrated=${migRes.sessionsMigrated}, skipped=${migRes.skippedProjects.length}`,
  );
  if (migRes.skippedProjects.length > 0) {
    console.warn(
      "[token-studio] Skipped projects during local->node migration:",
      migRes.skippedProjects,
    );
  }
}
const recoveredCount = recoverInterruptedTurns(db);
if (recoveredCount > 0) {
  console.log(`[token-studio] Recovered ${recoveredCount} interrupted turn(s) on boot.`);
}
const recoveredTasks = recoverOrphanedBackgroundTasks(db);
if (recoveredTasks > 0) {
  console.log(`[token-studio] Marked ${recoveredTasks} orphaned background task(s) on boot.`);
}
const recoveredLocks = recoverStaleHqLocks(db);
if (recoveredLocks > 0) {
  console.log(`[token-studio] Cleared ${recoveredLocks} stale HQ project write lock(s) on boot.`);
}

const repo = new StudioRepository(db);
const sfClient = new SfClient(config.sfHub);

let codexOpenAiRef: CodexOpenAiService | null = null;
const getEgressProxy = () => ({
  url: config.egressProxyUrl,
  required: config.egressProxyRequired,
});
if (process.platform === "linux") enableNativeVpnIsolation(config.port);
const getNativeProxy = () => nativeProxy(config.egressProxyUrl);
const registry = new AdapterRegistry({
  maxConcurrentAgents: config.maxConcurrentAgents,
  providerConcurrencyLimits: config.providerConcurrencyLimits,
  opencode: { getServerUrl: () => config.openCodeServerUrl },
  acp: {
    getCommand: () => ({
      command: config.acpCommand,
      args: config.acpArgs.split(/\s+/).filter(Boolean),
    }),
  },
  codex: {
    getEgressProxy,
  },
  codexOpenAi: {
    onRateLimitsUpdated: (snap, accountId) => codexOpenAiRef?.applyLiveRateLimits(snap, accountId),
    getModelSupportsVision: (id) => codexOpenAiRef?.getModelSupportsVision(id) ?? true,
    getAccountType: () => codexOpenAiRef?.getCachedAccountType(),
    getEgressProxy: getNativeProxy,
    getSessionAttachmentsDir: ensureAttachmentsDir,
  },
  claudeCode: {
    getConfigDir: () => STUDIO_CLAUDE_HOME_DIR,
  },
});

// Observability core: Redactor + SQLite LogStore (logs.db + async .json.gz blobs) + LoggerBus + LLM Wire Proxy
let llmProxyRef: LlmProxyManager | null = null;
let taskMcpRef: TaskMcpServer | null = null;
let nodeMcpRef: NodeMcpServer | null = null;
let extMcpRef: ExtMcpProxy | null = null;
let convMcpRef: ConversationsMcpServer | null = null;
let subagentMcpRef: SubagentMcpServer | null = null;
let todoMcpRef: TodoMcpServer | null = null;
let widgetMcpRef: WidgetMcpServer | null = null;
let skillsMcpRef: SkillsMcpServer | null = null;
let hqMcpRef: HqMcpServer | null = null;
let museServiceRef: MuseService | null = null;
let ttsServiceRef: TtsService | null = null;
const redactContext: RedactContext = {
  getExactSecrets: () => {
    const out: Array<{ value: string; mask: string }> = [];
    const seenClaudeTokens = new Set<string>();
    const addClaudeSecret = (raw?: string) => {
      const val = raw?.trim();
      if (!val || seenClaudeTokens.has(val)) return;
      seenClaudeTokens.add(val);
      out.push({ value: val, mask: maskSecretValue(val) });
    };
    for (const prof of config.claudeCode.profiles ?? []) {
      addClaudeSecret(prof.authToken);
    }
    addClaudeSecret(config.claudeCode.envAuthToken);
    addClaudeSecret(config.claudeCode.authToken);
    for (const prof of config.openAiCompat?.profiles ?? []) {
      addClaudeSecret(prof.apiKey);
    }
    addClaudeSecret(config.openAiCompat?.apiKey);
    if (config.authToken) {
      out.push({ value: config.authToken, mask: "[REDACTED_STUDIO_TOKEN]" });
    }
    if (config.sfHub.token) {
      out.push({
        value: config.sfHub.token,
        mask: maskSecretValue(config.sfHub.token),
      });
    }
    if (config.sfHub.cfClientSecret) {
      out.push({
        value: config.sfHub.cfClientSecret,
        mask: "[REDACTED_CF_SECRET]",
      });
    }
    if (config.egressProxyUrl) {
      try {
        const parsedProxy = new URL(config.egressProxyUrl);
        if (parsedProxy.password) {
          out.push({
            value: decodeURIComponent(parsedProxy.password),
            mask: "[REDACTED_PROXY_PASSWORD]",
          });
          out.push({
            value: parsedProxy.password,
            mask: "[REDACTED_PROXY_PASSWORD]",
          });
        }
      } catch {
        // ignore invalid url
      }
    }
    for (const secretVal of infisicalSecrets.getSecretValuesForRedaction()) {
      out.push({ value: secretVal, mask: maskSecretValue(secretVal) });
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
    if (extMcpRef) {
      out.push(...extMcpRef.getActiveEphemeralSecrets());
    }
    if (convMcpRef) {
      out.push(...convMcpRef.getActiveEphemeralSecrets());
    }
    if (subagentMcpRef) {
      out.push(...subagentMcpRef.getActiveEphemeralSecrets());
    }
    if (todoMcpRef) {
      out.push(...todoMcpRef.getActiveEphemeralSecrets());
    }
    if (widgetMcpRef) {
      for (const value of widgetMcpRef.getActiveEphemeralSecrets()) {
        out.push({ value, mask: `ts-widget-…${value.slice(-4)}` });
      }
    }
    if (skillsMcpRef) {
      out.push(...skillsMcpRef.getActiveEphemeralSecrets());
    }
    if (hqMcpRef) {
      for (const value of hqMcpRef.getActiveEphemeralSecrets()) {
        out.push({ value, mask: `ts-hq-…${value.slice(-4)}` });
      }
    }
    if (museServiceRef) {
      out.push(...museServiceRef.getActiveEphemeralSecrets());
    }
    if (ttsServiceRef) {
      for (const secretVal of ttsServiceRef.getSecretsForRedaction()) {
        if (secretVal.length >= 8) {
          out.push({ value: secretVal, mask: maskSecretValue(secretVal) });
        }
      }
    }
    out.push(...collectMcpSecretsForRedaction(loadStoredConfig()));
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
    redactContext,
    getNativeProxy,
  },
  async (apiKey) => {
    const catalog = await modelCatalog.getModels(apiKey);
    return catalog.models.map((m) => m.id);
  },
  () => ({ apiKey: "", globalSystemPrompt: config.systemPrompt }),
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
    onJobCancelled: (job) => {
      wakeupDispatcherRef?.prunePendingForJob(job.sessionId, job.id);
    },
  },
});

const taskManager = new BackgroundTaskManager({
  repo,
  redactContext,
  bus: loggerBus,
  sfClient,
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
    onTaskTerminal: (task) => {
      wakeupDispatcherRef?.notifyTaskTerminal(task);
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
    requiresGlobalApiKey: (adapterId, accountId) =>
      adapterId !== "muse" &&
      adapterId !== "codex-openai" &&
      adapterId !== "agy-acp" &&
      adapterId !== "claude-code" &&
      !(adapterId === "codex" && openAiCompatService.isConfigured(accountId ?? undefined)),
    runWakeupTurn: (p) => sessionManager.runTurn(p),
    broadcast: (ev) => sessionManager.broadcastEvent(ev),
  },
});
wakeupDispatcherRef = wakeupDispatcher;

const getListeningPort = () => {
  const addr = server.address();
  return typeof addr === "object" && addr && "port" in addr ? Number(addr.port) : config.port;
};

const nodeMcpServer = new NodeMcpServer({
  portProvider: getListeningPort,
  sf: sfClient,
});
nodeMcpRef = nodeMcpServer;

const taskMcpServer = new TaskMcpServer({
  portProvider: getListeningPort,
  taskManager,
  scheduleManager,
  wakeupDispatcher,
  repo,
  redactContext,
});
taskMcpRef = taskMcpServer;

const extMcpProxy = new ExtMcpProxy({
  portProvider: getListeningPort,
  sfClient,
  bus: loggerBus,
});
extMcpRef = extMcpProxy;

const agyManager = new AgyAcpRuntimeManager({
  sfClient,
  loggerBus,
  hubMode: true,
  agyHome: path.join(STUDIO_CONFIG_DIR, "agy-home"),
  getEgressProxy: getNativeProxy,
  cacheFilePath: path.join(STUDIO_CONFIG_DIR, "agy-cache.json"),
  getRecentAccountIds: (sinceMs) => repo.listRecentAgyAccountIds(sinceMs),
  getNodeBinary: (nodeId) => config.nodeOverrides[nodeId]?.agyAcpBinary ?? undefined,
});

const codexOpenAiService = new CodexOpenAiService({
  cacheFilePath: path.join(STUDIO_CONFIG_DIR, "codex-openai-cache.json"),
  loggerBus,
  getEgressProxy: getNativeProxy,
});
codexOpenAiRef = codexOpenAiService;

const claudeCodeService = new ClaudeCodeService({
  config,
  claudeHomeDir: STUDIO_CLAUDE_HOME_DIR,
  profilesRoot: path.join(STUDIO_CONFIG_DIR, "claude-profiles"),
  cacheFilePath: path.join(STUDIO_CONFIG_DIR, "claude-code-cache.json"),
  loggerBus,
});

const openAiCompatService = new OpenAiCompatService({
  config,
  codexHomeDir: STUDIO_CODEX_HOME_DIR,
  profilesRoot: path.join(STUDIO_CONFIG_DIR, "codex-profiles"),
  cacheFilePath: path.join(STUDIO_CONFIG_DIR, "openai-compat-cache.json"),
  loggerBus,
});

const conversationsMcpServer = new ConversationsMcpServer({
  portProvider: getListeningPort,
  repo,
  logStore,
  redactContext,
  getLiveSession: (sessionId) => sessionManager.getSessionWithLiveState(sessionId),
  getActiveStatus: (sessionId) =>
    sessionManager.isSessionActive(sessionId)
      ? (sessionManager.getSessionWithLiveState(sessionId)?.activeStatus ?? "running")
      : undefined,
});
convMcpRef = conversationsMcpServer;

const allowedHostSet = new Set(config.allowedHosts);
const museService = new MuseService({
  sf: sfClient,
  configDir: STUDIO_CONFIG_DIR,
  db,
  broadcastEvent: (ev) => sessionManager.broadcastEvent(ev),
  allowedHostSet,
  redactContext,
  loggerBus,
});
museServiceRef = museService;
setDefaultMuseService(museService);

const subagentManager = new SubagentManager({
  repo,
  sessionHost: {
    isSessionActive: (id) => sessionManager.isSessionActive(id),
    isSessionDeleting: (id) => sessionManager.isSessionDeleting(id),
    getActiveTurnSnapshot: (id) => sessionManager.getActiveTurnSnapshot(id),
    getSessionWithLiveState: (id, opts) => sessionManager.getSessionWithLiveState(id, opts),
    runTurn: (p, opts) => sessionManager.runTurn(p, opts),
    abortTurn: (id) => sessionManager.abortTurn(id),
    abortAndWait: (id, ms) => sessionManager.abortAndWait(id, ms),
    pauseQueue: (id) => sessionManager.pauseQueue(id),
    clearQueue: (id) => sessionManager.clearQueue(id),
    enqueueMessage: (p) => sessionManager.enqueueMessage(p),
    sendQueuedNow: (id, msgId, opts) => sessionManager.sendQueuedNow(id, msgId, opts),
    getRuntimeDefaultsSafe: () => sessionManager.getRuntimeDefaultsSafe(),
    broadcast: (ev) => sessionManager.broadcastEvent(ev),
  },
  wakeupDispatcher,
  registry,
  agyManager,
  codexOpenAiService,
  claudeCodeService,
  openAiCompatService,
  museService,
  taskManager,
  scheduleManager,
  modelCatalog,
  config,
  redactContext,
  bus: loggerBus,
});
museService.setSubagentManager(subagentManager);

const hqLockManager = new ProjectWriteLockManager(repo, {
  loggerBus,
  onLockChanged: (projectId, lock) => {
    sessionManager.broadcastEvent({ type: "hq_lock_updated", projectId, lock });
  },
});
const hqRegistry = new HqRegistryService(repo, {
  subagentManager,
  sessionHost: {
    compactSession: (params) => sessionManager.compactSession(params),
    getRuntimeDefaultsSafe: () => sessionManager.getRuntimeDefaultsSafe(),
  },
  loggerBus,
});
const hqRestartController = new GracefulRestartController({
  getActiveTurnCount: () => sessionManager.getTotalActiveTurnCount(),
  setDrainingForRestart: (draining) => sessionManager.setDrainingForRestart(draining),
  executeRestart: () =>
    new Promise<void>((resolve, reject) => {
      execFile(
        "systemctl",
        ["--user", "restart", "--no-block", "token-studio"],
        { timeout: 10_000 },
        (err) => (err ? reject(err) : resolve()),
      );
    }),
  loggerBus,
});
sessionManager.setOnActiveTurnCountChange((count) =>
  hqRestartController.onActiveTurnsChanged(count),
);
const hqDevOpsRunner = new DevOpsRunner(repo, hqRegistry, hqLockManager, {
  sessionHost: {
    runTurn: (params, opts) => sessionManager.runTurn(params, opts),
    compactSession: (params) => sessionManager.compactSession(params),
    resetSessionContextForRollover: (sessionId, summary) =>
      sessionManager.resetSessionContextForRollover(sessionId, summary),
    getRuntimeDefaultsSafe: () => sessionManager.getRuntimeDefaultsSafe(),
  },
  sfClient,
  logStore,
  loggerBus,
  restartController: hqRestartController,
  wakeupDispatcher,
});
const hqApprovalService = new HqApprovalService(repo, hqRegistry, hqDevOpsRunner, hqLockManager, {
  sessionHost: {
    upsertTurnWidget: (sessionId, turnId, widget) =>
      sessionManager.upsertTurnWidget(sessionId, turnId, widget),
    broadcastEvent: (ev) => sessionManager.broadcastEvent(ev),
    abortTurn: (sessionId) => sessionManager.abortTurn(sessionId),
    countActiveTurns: () => sessionManager.getActiveTurnCount(),
  },
  loggerBus,
});
const hqOrchestrator = new HqOrchestrator({
  repo,
  registry: hqRegistry,
  lockManager: hqLockManager,
  devopsRunner: hqDevOpsRunner,
  approvalService: hqApprovalService,
  sessionHost: {
    runTurn: (params, opts) => sessionManager.runTurn(params, opts),
    abortTurn: (sessionId) => sessionManager.abortTurn(sessionId),
    compactSession: (params) => sessionManager.compactSession(params),
    upsertTurnWidget: (sessionId, turnId, widget) =>
      sessionManager.upsertTurnWidget(sessionId, turnId, widget),
    getActiveTurnCount: () => sessionManager.getActiveTurnCount(),
    getRuntimeDefaultsSafe: () => sessionManager.getRuntimeDefaultsSafe(),
  },
  broadcast: (ev) => sessionManager.broadcastEvent(ev),
  sfClient,
  loggerBus,
});
const hqMcpServer = new HqMcpServer({
  portProvider: getListeningPort,
  repo,
  registry: hqRegistry,
  lockManager: hqLockManager,
  approvalService: hqApprovalService,
  orchestrator: hqOrchestrator,
  devOpsRunner: hqDevOpsRunner,
  restartController: hqRestartController,
  sfClient,
  countActiveTurns: () => sessionManager.getActiveTurnCount(),
});
hqMcpRef = hqMcpServer;
museService.setHqDevOpsRunner(hqDevOpsRunner, hqRegistry, repo);

const subagentMcpServer = new SubagentMcpServer({
  portProvider: getListeningPort,
  manager: subagentManager,
});
subagentMcpRef = subagentMcpServer;

const todoMcpServer = new TodoMcpServer({
  portProvider: getListeningPort,
  repo,
  onTodosChanged: (sessionId, items) => {
    sessionManager.broadcastEvent({ type: "session_todos_updated", sessionId, items });
  },
});
todoMcpRef = todoMcpServer;
const widgetMcpServer = new WidgetMcpServer({ portProvider: getListeningPort });
widgetMcpRef = widgetMcpServer;
const skillsMcpServer = new SkillsMcpServer({
  portProvider: getListeningPort,
  sfClient,
  redactContext,
  getStoredConfig: loadStoredConfig,
});
skillsMcpRef = skillsMcpServer;

museService.setMcpBridges({
  conversationsMcpServer,
  todoMcpServer,
  widgetMcpServer,
  taskMcpServer,
  extMcpProxy,
});

sessionManager.setTaskServices({
  taskManager,
  scheduleManager,
  wakeupDispatcher,
  mcpServer: taskMcpServer,
  nodeMcpServer,
  extMcpProxy,
  conversationsMcpServer,
  subagentMcpServer,
  todoMcpServer,
  widgetMcpServer,
  skillsMcpServer,
  hqMcpServer,
  subagentManager,
  sfClient,
  agyManager,
  codexOpenAiService,
  claudeCodeService,
  openAiCompatService,
  museService,
});

museService.setLifecycleHooks({
  hasActiveTurnForAccount: (accountId) => sessionManager.hasActiveTurnForMuseAccount(accountId),
  onInvalidateAccountSessions: (accountId) => {
    museService.invalidateSettledTurnAnchors(accountId, { all: true });
    return repo.invalidateExternalSessionsForAccount("muse", accountId);
  },
  onLateAssistantTurnContent: (input) => sessionManager.applyLateMuseTurnOutput(input),
  loadActiveMuseTurnAnchor: (opts) => repo.getActiveMuseTurnAnchorForSession(opts),
});

claudeCodeService.setLifecycleHooks({
  hasActiveTurnForProfile: (profileId) => sessionManager.hasActiveTurnForClaudeProfile(profileId),
  onInvalidateProfileSessions: (profileId) =>
    repo.invalidateExternalSessionsForAccount("claude-code", profileId),
});

openAiCompatService.setLifecycleHooks({
  hasActiveTurnForProfile: (profileId) =>
    sessionManager.hasActiveTurnForOpenAiCompatProfile(profileId),
  onInvalidateProfileSessions: (profileId) =>
    repo.invalidateExternalSessionsForAccount("codex", profileId),
});

const cfAccessVerifier = new CloudflareAccessVerifier(config.cfAccess);

if (config.authMode === "cf-access" && cfAccessVerifier.mode === "unconfigured") {
  console.warn(
    "[token-studio] WARNING: STUDIO_AUTH_MODE=cf-access is enabled without STUDIO_CF_ACCESS_TEAM_DOMAIN / STUDIO_CF_ACCESS_AUD. All CF Access requests will be rejected (fail-closed) until configured.",
  );
}

const notifications = new NotificationService(db, {
  configDir: STUDIO_CONFIG_DIR,
  repo,
  sfClient,
  loggerBus,
  hasQueuedMessages: (id) => sessionManager.hasQueuedMessages(id),
  hasActiveTurn: (id) => sessionManager.isSessionActive(id),
});
sessionManager.subscribe((event) => notifications.handleStudioEvent(event));
notifications.startNodeWatcher();

const androidReleases = new AndroidReleaseService({
  cacheDir: path.join(STUDIO_CONFIG_DIR, "cache", "android"),
});

const ttsService = new TtsService({
  db,
  cacheDir: path.join(STUDIO_CONFIG_DIR, "cache", "tts"),
  loggerBus,
});
ttsServiceRef = ttsService;

const deps: ServerDeps = {
  config,
  repo,
  sfClient,
  agyManager,
  codexOpenAiService,
  claudeCodeService,
  openAiCompatService,
  museService,
  infisicalSecrets,
  registry,
  logStore,
  loggerBus,
  modelCatalog,
  llmProxy,
  sessionManager,
  scheduleManager,
  taskManager,
  wakeupDispatcher,
  taskMcpServer,
  nodeMcpServer,
  extMcpProxy,
  conversationsMcpServer,
  subagentManager,
  subagentMcpServer,
  todoMcpServer,
  skillsMcpServer,
  hqRegistry,
  hqLockManager,
  hqDevOpsRunner,
  hqApprovalService,
  hqOrchestrator,
  hqMcpServer,
  cfAccessVerifier,
  notifications,
  androidReleases,
  ttsService,
  allowedHostSet,
};

const app = new Hono();

const compressMiddleware = compress();
app.use("/api/*", async (c, next) => {
  const p = c.req.path;
  if (
    c.req.header("range") ||
    /^\/api\/sessions\/[^/]+\/attachments\/[^/]+$/.test(p) ||
    p === "/api/workspace/raw" ||
    /^\/api\/nodes\/[^/]+\/agy\/artifact\/raw$/.test(p) ||
    p.startsWith("/api/android/") ||
    p.startsWith("/api/tts/")
  ) {
    return next();
  }
  return compressMiddleware(c, next);
});

registerApiAuthMiddleware(app, deps);
registerMetaRoutes(app, deps);
registerAgyRoutes(app, deps);
registerCodexOpenAiRoutes(app, deps);
registerClaudeCodeRoutes(app, deps);
registerOpenAiCompatRoutes(app, deps);
registerProjectRoutes(app, deps);
registerSessionRoutes(app, deps);
registerTaskRoutes(app, deps);
registerHqRoutes(app, deps);
registerWorkspaceRoutes(app, deps);
museService.registerApiRoutes(app);
registerNodeRoutes(app, deps);
registerNotificationRoutes(app, deps);
registerAndroidRoutes(app, deps);
registerLogRoutes(app, deps);
registerTtsRoutes(app, deps);

// ---- Local Transparent LLM Wire Proxy & Loopback MCP Bridges (MUST be registered BEFORE static fallback `*`) ----
app.all("/llm-proxy/*", (c) => llmProxy.handleProxyRequest(c));
app.all("/internal/mcp", (c) => taskMcpServer.handleRequest(c));
app.all("/internal/node-mcp", (c) => nodeMcpServer.handleRequest(c));
app.all("/internal/ext-mcp", (c) => extMcpProxy.handleLazyBridgeRequest(c));
app.all("/internal/ext-mcp/:name", (c) => extMcpProxy.handleRequest(c));
app.all("/internal/conversations-mcp", (c) => conversationsMcpServer.handleRequest(c));
app.all("/internal/subagent-mcp", (c) => subagentMcpServer.handleRequest(c));
app.all("/internal/todo-mcp", (c) => todoMcpServer.handleRequest(c));
app.all("/internal/widget-mcp", (c) => widgetMcpServer.handleRequest(c));
app.all("/internal/skills-mcp", (c) => skillsMcpServer.handleRequest(c));
app.all("/internal/hq-mcp", (c) => hqMcpServer.handleRequest(c));
app.all("/muse-mcp", (c) => museService.handleMcpRequest(c));

// Unknown API / internal paths must return 404 JSON, never fall back to SPA index.html.
app.all("/api/*", (c) => c.json({ error: `Not found: ${c.req.path}` }, 404));
app.all("/api", (c) => c.json({ error: `Not found: ${c.req.path}` }, 404));
app.all("/internal/*", (c) => c.json({ error: `Not found: ${c.req.path}` }, 404));
app.all("/internal", (c) => c.json({ error: `Not found: ${c.req.path}` }, 404));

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
  const ext = path.extname(safeTarget).toLowerCase();
  const mime: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".cjs": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".wasm": "application/wasm",
    ".json": "application/json",
    ".map": "application/json",
    ".webmanifest": "application/manifest+json; charset=utf-8",
  };
  const cacheControl =
    ext === ".html"
      ? "no-store"
      : reqPath.startsWith("/assets/")
        ? "public, max-age=31536000, immutable"
        : "no-cache";
  return new Response(fs.readFileSync(safeTarget), {
    headers: {
      "Content-Type": mime[ext] ?? "application/octet-stream",
      "Cache-Control": cacheControl,
    },
  });
});

const requestListener = getRequestListener(app.fetch);
const server = http.createServer(requestListener);
// Keep loopback HTTP/1.1 keep-alive sockets open longer than codex/rmcp client idle timeout (90s)
// to prevent Node's default 5s keepAliveTimeout half-close race on /internal/*-mcp calls.
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;
server.requestTimeout = 0;
const wsHandler = attachWebSocketHandler(server, deps);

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
  const oaiProfiles = openAiCompatService.getProfiles();
  const oaiConfiguredCount = oaiProfiles.filter((p) => p.configured).length;
  console.log(
    `[token-studio] OpenAI Compat profiles: ${oaiConfiguredCount}/${oaiProfiles.length} configured`,
  );
  console.log(
    `[token-studio] Auth mode: ${config.authMode}${config.authMode === "cf-access" ? ` (cf-verify=${cfAccessVerifier.mode})` : ""} (allowed hosts: ${config.allowedHosts.join(", ")})`,
  );
  loggerBus.info("system", "server.boot", `K Studio Server listening on 127.0.0.1:${config.port}`, {
    data: { port: config.port, openAiCompatConfigured: openAiCompatService.isConfigured() },
  });
  museService.startWatchers();
  void hqDevOpsRunner.recoverPendingRestartsOnBoot();
});

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(pruneInterval);
  notifications.stop();
  scheduleManager.shutdownAll();
  wakeupDispatcher.disposeAll();
  taskMcpServer.disposeAll();
  nodeMcpServer.disposeAll();
  extMcpProxy.disposeAll();
  conversationsMcpServer.disposeAll();
  subagentMcpServer.disposeAll();
  todoMcpServer.disposeAll();
  widgetMcpServer.disposeAll();
  skillsMcpServer.disposeAll();
  hqOrchestrator.disposeAll();
  hqMcpServer.disposeAll();
  hqRestartController.dispose();
  hqLockManager.disposeAll();
  sfClient.dispose();
  llmProxy.disposeAll();
  codexOpenAiService.disposeAll();
  await sessionManager.abortAllAndShutdown(3000);
  await museService.closeAll();
  await taskManager.shutdownAll(1500);
  wsHandler.closeAll();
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
