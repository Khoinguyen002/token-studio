import crypto from "node:crypto";
import type http from "node:http";
import type { AdapterRegistry } from "@studio/adapters";
import type { Context } from "hono";
import type { AgentSessionManager } from "../agent/sessions.js";
import type { CloudflareAccessVerifier } from "../auth/cf-access.js";
import type { StudioRuntimeConfig } from "../config.js";
import type { StudioRepository } from "../db/repository.js";
import type { LoggerBus } from "../logging/bus.js";
import type { LlmProxyManager } from "../logging/llm-proxy.js";
import type { LogStore } from "../logging/store.js";
import type { ModelCatalogService } from "../models/catalog.js";
import type { NodeMcpServer } from "../nodes/mcp-server.js";
import {
  NodeOfflineError,
  NodeTimeoutError,
  SfHubError,
  nodePathError,
  normalizeNodePath,
} from "../nodes/paths.js";
import type { AgyAcpRuntimeManager } from "../agy/runtime-manager.js";
import type { AndroidReleaseService } from "../android/release-service.js";
import type { CodexOpenAiService } from "../codex-openai/service.js";
import type { ClaudeCodeService } from "../claude-code/service.js";
import type { OpenAiCompatService } from "../openai-compat/service.js";
import type { MuseService } from "../agent/muse.js";
import type { ExtMcpProxy } from "../extensions/mcp-proxy.js";
import type { TtsService } from "../tts/service.js";
import type { InfisicalSecretManager } from "../vault/infisical.js";
import type { NotificationService } from "../notifications/service.js";
import type { SfClient } from "../nodes/sf-client.js";
import type { ConversationsMcpServer } from "../conversations/mcp-server.js";
import type { SubagentManager } from "../subagents/manager.js";
import type { SubagentMcpServer } from "../subagents/mcp-server.js";
import type { TodoMcpServer } from "../todos/mcp-server.js";
import type { SkillsMcpServer } from "../extensions/skills-mcp-server.js";
import type { TaskMcpServer } from "../tasks/mcp-server.js";
import type { ScheduleManager } from "../tasks/schedule-manager.js";
import type { BackgroundTaskManager } from "../tasks/task-manager.js";
import type { WakeupDispatcher } from "../tasks/wakeup-dispatcher.js";
import type { DevOpsRunner } from "../hq/devops-runner.js";
import type { HqApprovalService } from "../hq/approval-service.js";
import type { ProjectWriteLockManager } from "../hq/lock-manager.js";
import type { HqMcpServer } from "../hq/mcp-server.js";
import type { HqOrchestrator } from "../hq/orchestrator.js";
import type { HqRegistryService } from "../hq/registry.js";
import { PathSecurityError } from "../workspace/fs.js";

export const NODE_FS_TIMEOUT_MS = 30_000;
export const WEB_NODE_EXEC_TIMEOUT_MS = 90_000;

export interface ServerDeps {
  config: StudioRuntimeConfig;
  repo: StudioRepository;
  sfClient: SfClient;
  agyManager: AgyAcpRuntimeManager;
  codexOpenAiService: CodexOpenAiService;
  claudeCodeService?: ClaudeCodeService;
  openAiCompatService?: OpenAiCompatService;
  museService?: MuseService;
  infisicalSecrets?: InfisicalSecretManager;
  registry: AdapterRegistry;
  logStore: LogStore;
  loggerBus: LoggerBus;
  modelCatalog: ModelCatalogService;
  llmProxy: LlmProxyManager;
  sessionManager: AgentSessionManager;
  scheduleManager: ScheduleManager;
  taskManager: BackgroundTaskManager;
  wakeupDispatcher: WakeupDispatcher;
  taskMcpServer: TaskMcpServer;
  nodeMcpServer: NodeMcpServer;
  extMcpProxy: ExtMcpProxy;
  conversationsMcpServer: ConversationsMcpServer;
  subagentManager: SubagentManager;
  subagentMcpServer: SubagentMcpServer;
  todoMcpServer: TodoMcpServer;
  skillsMcpServer?: SkillsMcpServer;
  hqRegistry?: HqRegistryService;
  hqLockManager?: ProjectWriteLockManager;
  hqDevOpsRunner?: DevOpsRunner;
  hqApprovalService?: HqApprovalService;
  hqOrchestrator?: HqOrchestrator;
  hqMcpServer?: HqMcpServer;
  cfAccessVerifier: CloudflareAccessVerifier;
  notifications: NotificationService;
  androidReleases: AndroidReleaseService;
  ttsService: TtsService;
  allowedHostSet: ReadonlySet<string>;
}

export function isAllowedHost(
  hostHeader: string | undefined,
  allowedHostSet: ReadonlySet<string>,
): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.split(":")[0]?.toLowerCase() ?? "";
  return allowedHostSet.has(host);
}

export function isAllowedOrigin(
  originHeader: string | undefined,
  allowedHostSet: ReadonlySet<string>,
): boolean {
  if (!originHeader) return false;
  try {
    const u = new URL(originHeader);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      allowedHostSet.has(u.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

export async function verifyCloudflareAccessIdentity(
  deps: Pick<ServerDeps, "config" | "cfAccessVerifier">,
  headers: {
    get?: (name: string) => string | undefined;
    raw?: http.IncomingHttpHeaders;
  },
): Promise<{ ok: boolean; email?: string; reason?: string }> {
  if (deps.config.authMode !== "cf-access") return { ok: false };
  return deps.cfAccessVerifier.verifyHeaders(headers);
}

export function extractToken(req: http.IncomingMessage): string | null {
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

export function safeTokenEquals(provided: string | null | undefined, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function nodeRouteError(c: Context, err: unknown): Response {
  if (err instanceof NodeOfflineError) return c.json({ error: err.message }, 409);
  if (err instanceof NodeTimeoutError) return c.json({ error: err.message }, 504);
  if (err instanceof SfHubError) {
    const status = err.status >= 400 && err.status < 600 ? err.status : 502;
    return c.json({ error: err.message, ...(err.code ? { code: err.code } : {}) }, status as 400);
  }
  return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
}

/** Node project paths are relative to the node root (or Windows drive-rooted like `D:/Projects/app`); "" addresses the root. */
export function assertSafeNodeRelPath(raw: string): string {
  const err = nodePathError(raw, true);
  if (err) {
    throw new PathSecurityError(err);
  }
  return normalizeNodePath(raw);
}
