import type {
  ActiveSessionRuntimeSummary,
  AdapterId,
  AdapterStatus,
  AgyHubLoginState,
  AgyNodeQuota,
  AgyNodeStatus,
  AgyOrchestratorConfig,
  AgyOrchestratorUpdateBody,
  AgyRemoteSessionSummary,
  AgySessionRuntimeState,
  AttachedContext,
  BackgroundTaskSummary,
  ClaudeCodeFetchModelsResult,
  ClaudeCodeQuota,
  ClaudeCodeStatus,
  ClaudeCodeSyncModelsResult,
  ClaudeCodeTestResult,
  CompactSessionResult,
  CreateClaudeCodeProfileBody,
  CreateOpenAiCompatProfileBody,
  CreateWakeRelayResult,
  DiscoveredRule,
  DiscoveredSkill,
  ExtensionLoadMode,
  FileNode,
  FileReadResult,
  FleetHubInfo,
  FleetJoinTokenResult,
  GitLogEntry,
  GitStatusEntry,
  LlmRequestDetail,
  LlmRequestSummary,
  LogsStatsResponse,
  McpPrefOverride,
  McpRunOn,
  McpScope,
  McpToolSummary,
  MuseAccountSummary,
  MuseAuditAckBody,
  MuseAuditAlert,
  MuseAuditResponse,
  MuseAuditSummary,
  MuseAuditUnlockBody,
  MuseLeaseSummary,
  MuseQuotaSnapshot,
  MuseStatus,
  NodeConfigOverride,
  NodePowerAction,
  NodePowerResult,
  NodeUnlockKeyringResult,
  NodeUpdateResult,
  NodeWolConfig,
  OpenAiCompatFetchModelsBody,
  OpenAiCompatFetchModelsResult,
  OpenAiCompatQuota,
  OpenAiCompatStatus,
  OpenAiCompatSyncModelsResult,
  OpenAiCompatTestBody,
  OpenAiCompatTestResult,
  OpenRouterEndpointsResult,
  PermissionMode,
  ProjectRecord,
  ProviderAccountOrder,
  ProviderConcurrencyLimits,
  ProviderDefaultThinkingByProvider,
  ProviderEnabledModels,
  ProviderOrderId,
  ProviderPinnedModels,
  PublicMcpSecretEntry,
  PublicMcpServerConfig,
  QueuedMessage,
  RemoteDirEntry,
  RemoteNodeExecResult,
  RemoteNodeSummary,
  ResolvedProviderAccountOrder,
  ResolvedProviderConcurrencyLimits,
  ResolvedProviderDefaultThinkingByProvider,
  ResolvedProviderEnabledModels,
  ResolvedProviderPinnedModels,
  PlanTtsBody,
  RevertSessionResult,
  ScheduledJobSummary,
  SessionContextStats,
  SessionDetail,
  SessionKind,
  SessionSummary,
  SessionTodoItem,
  SessionTurnsPage,
  TodoStatus,
  StartTurnResult,
  SetDefaultClaudeCodeProfileBody,
  SetDefaultOpenAiCompatProfileBody,
  SlashCommandItem,
  SubagentSummary,
  CodexOpenAiLoginState,
  CodexOpenAiQuota,
  CodexOpenAiStatus,
  SystemLogEntry,
  TestClaudeCodeBody,
  TestTtsBody,
  TokenPlanModel,
  TtsCacheStats,
  TtsProviderId,
  TtsStatusResponse,
  TtsPlanResponse,
  TtsVoiceOption,
  TurnTraceResponse,
  SynthesizeTtsBody,
  UpdateClaudeCodeConfigBody,
  UpdateClaudeCodeProfileBody,
  UpdateOpenAiCompatProfileBody,
  UpdateTtsConfigBody,
  WakeRelaySummary,
  WakeupPausedState,
} from "@studio/protocol";

import { reportClientLog } from "./telemetry";

const TOKEN_STORAGE_KEY = "token_studio_auth_token";

export function getClientToken(): string | null {
  return sessionStorage.getItem(TOKEN_STORAGE_KEY);
}

export function initClientToken(): string | null {
  const params = new URLSearchParams(window.location.search);
  const fromQuery = params.get("token");
  if (fromQuery) {
    sessionStorage.setItem(TOKEN_STORAGE_KEY, fromQuery);
    params.delete("token");
    const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ""}${window.location.hash}`;
    window.history.replaceState({}, "", nextUrl);
    return fromQuery;
  }
  return sessionStorage.getItem(TOKEN_STORAGE_KEY);
}

function getHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...extra };
  const token = sessionStorage.getItem(TOKEN_STORAGE_KEY);
  if (token) {
    headers["x-studio-token"] = token;
  }
  return headers;
}

export function buildWsUrl(pathname: string, params?: Record<string, string>): string {
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const url = new URL(`${proto}//${window.location.host}${pathname}`);
  const token = sessionStorage.getItem(TOKEN_STORAGE_KEY);
  if (token) {
    url.searchParams.set("token", token);
  }
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
  }
  return url.toString();
}

export function buildApiAssetUrl(pathname: string): string {
  const token = sessionStorage.getItem(TOKEN_STORAGE_KEY);
  if (!token) return pathname;
  const sep = pathname.includes("?") ? "&" : "?";
  return `${pathname}${sep}token=${encodeURIComponent(token)}`;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const method = init?.method ?? "GET";
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: getHeaders(
        init?.body
          ? { "Content-Type": "application/json", ...(init.headers as Record<string, string>) }
          : (init?.headers as Record<string, string>),
      ),
    });
  } catch (err) {
    if ((err as Error)?.name !== "AbortError" && !url.startsWith("/api/logs/client")) {
      reportClientLog({
        level: "error",
        event: "ui.api.network_error",
        summary: `${method} ${url} failed: ${err instanceof Error ? err.message : String(err)}`,
        data: { method, url },
      });
    }
    throw err;
  }
  const contentType = res.headers.get("content-type") ?? "";
  const rawText = await res.text();
  if (!res.ok) {
    let errBody: { error?: string; code?: string } = {};
    if (rawText.trim()) {
      try {
        errBody = JSON.parse(rawText) as { error?: string; code?: string };
      } catch {
        errBody = {};
      }
    }
    const err = new Error(
      typeof errBody.error === "string" ? errBody.error : `HTTP ${res.status}`,
    ) as Error & { status?: number; code?: string };
    err.status = res.status;
    err.code = errBody.code;
    if (res.status >= 500 && !url.startsWith("/api/logs/client")) {
      reportClientLog({
        level: "error",
        event: "ui.api.http_error",
        summary: `${method} ${url} -> HTTP ${res.status}: ${err.message}`,
        data: { method, url, status: res.status, code: errBody.code },
      });
    }
    throw err;
  }
  let data: T;
  if (contentType.includes("text/html")) {
    const err = new Error(
      `Server trả về HTML thay vì JSON cho ${method} ${url} (backend có thể chưa restart sau khi deploy).`,
    ) as Error & { status?: number; code?: string };
    err.status = res.status;
    err.code = "INVALID_JSON_RESPONSE";
    if (!url.startsWith("/api/logs/client")) {
      reportClientLog({
        level: "error",
        event: "ui.api.invalid_json",
        summary: `${method} ${url} returned HTML instead of JSON`,
        data: { method, url, status: res.status, contentType },
      });
    }
    throw err;
  }
  if (res.status === 204 || rawText.trim() === "") {
    data = {} as T;
  } else {
    try {
      data = JSON.parse(rawText) as T;
    } catch {
      const err = new Error(
        `Invalid JSON response (${contentType || "unknown"}) from ${method} ${url}`,
      ) as Error & { status?: number; code?: string };
      err.status = res.status;
      err.code = "INVALID_JSON_RESPONSE";
      if (!url.startsWith("/api/logs/client")) {
        reportClientLog({
          level: "error",
          event: "ui.api.invalid_json",
          summary: `${method} ${url} returned invalid JSON (${contentType || "unknown"})`,
          data: { method, url, status: res.status, contentType },
        });
      }
      throw err;
    }
  }
  if (typeof window !== "undefined" && method !== "GET" &&
    (url === "/api/settings" || /^\/api\/[^/]+\/(profiles|accounts)(\/|$)/.test(url))) {
    window.dispatchEvent(new Event("studio:order-changed"));
  }
  return data;
}

export interface ConcurrencyBucketStats {
  active: number;
  queued: number;
  max: number;
}

export interface ConcurrencySnapshot extends ConcurrencyBucketStats {
  byProvider?: {
    codex: ConcurrencyBucketStats;
    "codex-openai": ConcurrencyBucketStats;
    "agy-acp": ConcurrencyBucketStats;
    "claude-code"?: ConcurrencyBucketStats;
  };
}

export interface HealthResponse {
  modelOrderByProvider?: ResolvedProviderAccountOrder;
  ok: boolean;
  authMode: "token" | "cf-access";
  defaultAdapter?: AdapterId;
  defaultModel?: string;
  defaultThinkingLevel?: string | null;
  defaultThinkingByProvider?: ResolvedProviderDefaultThinkingByProvider;
  providerOrder?: ProviderOrderId[];
  accountOrderByProvider?: ResolvedProviderAccountOrder;
  pinnedModelsByProvider?: ResolvedProviderPinnedModels;
  claudeCodeConfigured?: boolean;
  openAiCompatConfigured?: boolean;
  nodeOverrides?: Record<string, NodeConfigOverride>;
  inlineCodeColor?: "coastal" | "amber" | "zinc" | "accent" | "custom";
  inlineCodeCustomColor?: string;
  region: string;
  nightDiscountActive: boolean;
  concurrency: ConcurrencySnapshot;
  activeSessions: ActiveSessionRuntimeSummary[];
}

export interface AndroidLatestInfo {
  available: boolean;
  repo: string;
  tag: string;
  reason?: string;
  assetId?: number;
  fileName?: string;
  sizeBytes?: number;
  updatedAt?: string;
  downloadUrl?: string;
  versionName?: string;
  versionCode?: number;
  buildType?: "release" | "debug";
  hasFirebase?: boolean;
  commitSha?: string;
  builtAt?: string;
  runId?: string;
}

export interface SettingsResponse {
  modelOrderByProvider?: ResolvedProviderAccountOrder;
  authMode: "token" | "cf-access";
  defaultAdapter?: AdapterId;
  defaultModel: string;
  defaultThinkingLevel?: string | null;
  defaultThinkingByProvider?: ResolvedProviderDefaultThinkingByProvider;
  providerOrder?: ProviderOrderId[];
  accountOrderByProvider?: ResolvedProviderAccountOrder;
  pinnedModelsByProvider?: ResolvedProviderPinnedModels;
  claudeCodeConfigured?: boolean;
  openAiCompatConfigured?: boolean;
  systemPrompt: string;
  maxConcurrentAgents: number;
  providerConcurrencyLimits?: ResolvedProviderConcurrencyLimits;
  openCodeServerUrl: string;
  acpCommand: string;
  acpArgs: string;
  enabledModels: string[] | null;
  enabledModelsByProvider?: ResolvedProviderEnabledModels;
  nodeOverrides: Record<string, NodeConfigOverride>;
  inlineCodeColor: "coastal" | "amber" | "zinc" | "accent" | "custom";
  inlineCodeCustomColor: string;
  egressProxyConfigured: boolean;
  egressProxyMaskedUrl: string | null;
  egressProxySource: "env" | "config" | "none";
  egressProxyRequired: boolean;
  infisical?: {
    configured: boolean;
    siteUrl?: string;
    environment?: string;
    secretPath?: string;
    loadedCount: number;
    loadedKeys: string[];
    lastSyncedAt: number | null;
    error?: string;
  };
}

export interface EgressProxyProbeResponse {
  ok: boolean;
  maskedUrl: string | null;
  egressIp?: string;
  country?: string;
  colo?: string;
  latencyMs: number;
  error?: string;
}

export type {
  MuseAccountSummary,
  MuseAuditAckBody,
  MuseAuditAlert,
  MuseAuditResponse,
  MuseAuditSummary,
  MuseAuditUnlockBody,
  MuseLeaseSummary,
  MuseQuotaSnapshot,
  MuseStatus,
};

export interface MuseQuotaAllResult {
  ok: boolean;
  accountId: string | null;
  quota: MuseQuotaSnapshot | null;
  cached: boolean;
  error: string | null;
  quotas?: Record<
    string,
    {
      ok: boolean;
      accountId?: string | null;
      quota: MuseQuotaSnapshot | null;
      cached: boolean;
      error: string | null;
    }
  >;
}

export const api = {
  museApprovals: (session: string) =>
    requestJson<{
      approval: {
        id: string;
        kind: "edit" | "write" | "mkdir" | "delete" | "subagent" | "devops";
        path: string;
        before?: string;
        text: string;
        summary: string;
      } | null;
      mcpBusy: boolean;
    }>("/api/muse/" + encodeURIComponent(session) + "/approvals"),
  museDecideApproval: (session: string, id: string, approved: boolean) =>
    requestJson<{ ok: boolean }>(
      "/api/muse/" + encodeURIComponent(session) + "/approvals/" + encodeURIComponent(id),
      { method: "POST", body: JSON.stringify({ approved }) },
    ),
  hqModels: (refresh = false) =>
    requestJson<{ providers: import("@studio/protocol").HqProviderCatalog[] }>(
      refresh ? "/api/hq/models?refresh=1" : "/api/hq/models",
    ),
  hqProfiles: (nodeId?: string | null) =>
    requestJson<{
      profiles: import("@studio/protocol").HqAgentProfile[];
      effectiveChief: import("@studio/protocol").HqAgentProfile | null;
      effectiveLeadDefault: import("@studio/protocol").HqAgentProfile | null;
      effectiveDevops: import("@studio/protocol").HqAgentProfile | null;
    }>(
      nodeId ? `/api/hq/profiles?nodeId=${encodeURIComponent(nodeId)}` : "/api/hq/profiles",
    ),
  hqUpsertProfile: (id: string, body: import("@studio/protocol").UpsertHqAgentProfile) =>
    requestJson<{ profile: import("@studio/protocol").HqAgentProfile }>(
      "/api/hq/profiles/" + encodeURIComponent(id),
      { method: "PUT", body: JSON.stringify(body) },
    ),
  hqPatchProfileModel: (id: string, body: import("@studio/protocol").PatchHqProfileModelBody) =>
    requestJson<{ profile: import("@studio/protocol").HqAgentProfile }>(
      "/api/hq/profiles/" + encodeURIComponent(id) + "/model",
      { method: "PATCH", body: JSON.stringify(body) },
    ),
  hqDeleteProfile: (id: string) =>
    requestJson<{ ok: boolean }>("/api/hq/profiles/" + encodeURIComponent(id), {
      method: "DELETE",
    }),
  hqRunbooks: () =>
    requestJson<{
      runbooks: Array<{
        projectId: string;
        projectName: string;
        nodeId: string | null;
        path: string;
        runbook: import("@studio/protocol").ProjectRunbook;
      }>;
    }>("/api/hq/runbooks"),
  hqUpsertRunbook: (projectId: string, body: import("@studio/protocol").UpsertProjectRunbook) =>
    requestJson<{ runbook: import("@studio/protocol").ProjectRunbook }>(
      "/api/hq/runbooks/" + encodeURIComponent(projectId),
      { method: "PUT", body: JSON.stringify(body) },
    ),
  hqLocks: (nodeId?: string | null) =>
    requestJson<{ locks: import("@studio/protocol").HqProjectLock[] }>(
      nodeId ? `/api/hq/locks?nodeId=${encodeURIComponent(nodeId)}` : "/api/hq/locks",
    ),
  hqReleaseLock: (projectId: string, nodeId?: string | null) =>
    requestJson<{ ok: boolean; released: boolean }>(
      `/api/hq/locks/${encodeURIComponent(projectId)}${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
      { method: "DELETE" },
    ),
  hqDevOpsSession: (nodeId: string) =>
    requestJson<import("@studio/protocol").HqDevOpsSessionResponse>(
      `/api/hq/devops/session?nodeId=${encodeURIComponent(nodeId)}`,
    ),
  hqLeadSession: (projectId: string, nodeId?: string | null) =>
    requestJson<import("@studio/protocol").HqLeadSessionResponse>(
      `/api/hq/lead/session?projectId=${encodeURIComponent(projectId)}${nodeId ? `&nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),
  hqSessions: (nodeId: string) =>
    requestJson<import("@studio/protocol").HqNodeSessionsResponse>(
      `/api/hq/sessions?nodeId=${encodeURIComponent(nodeId)}`,
    ),
  hqPeekTurn: (sessionId: string, turnId: string) =>
    requestJson<import("@studio/protocol").HqPeekTurnResponse>(
      `/api/hq/peek/${encodeURIComponent(sessionId)}/${encodeURIComponent(turnId)}`,
    ),
  hqTasks: (opts?: { chiefSessionId?: string; projectId?: string; nodeId?: string; status?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.chiefSessionId) qs.set("chiefSessionId", opts.chiefSessionId);
    if (opts?.projectId) qs.set("projectId", opts.projectId);
    if (opts?.nodeId) qs.set("nodeId", opts.nodeId);
    if (opts?.status) qs.set("status", opts.status);
    if (opts?.limit) qs.set("limit", String(opts.limit));
    const q = qs.toString();
    return requestJson<{ tasks: import("@studio/protocol").HqTaskRecord[] }>(
      q ? `/api/hq/tasks?${q}` : "/api/hq/tasks",
    );
  },
  hqTaskDeploy: (
    taskId: string,
    body?: { nodeId?: string; files?: string[]; commitMessage?: string; notes?: string },
  ) =>
    requestJson<{
      ok: true;
      autoApproved: boolean;
      approval: import("@studio/protocol").HqApprovalItem;
      task: import("@studio/protocol").HqTaskRecord;
    }>(`/api/hq/tasks/${encodeURIComponent(taskId)}/deploy`, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    }),
  hqTaskCancel: (taskId: string, nodeId?: string | null) =>
    requestJson<{ ok: true; task: import("@studio/protocol").HqTaskRecord }>(
      `/api/hq/tasks/${encodeURIComponent(taskId)}/cancel`,
      {
        method: "POST",
        body: JSON.stringify(nodeId ? { nodeId } : {}),
      },
    ),
  hqApprovals: (opts?: {
    status?: string;
    chiefSessionId?: string;
    nodeId?: string;
    taskId?: string;
  }) => {
    const qs = new URLSearchParams();
    if (opts?.status) qs.set("status", opts.status);
    if (opts?.chiefSessionId) qs.set("chiefSessionId", opts.chiefSessionId);
    if (opts?.nodeId) qs.set("nodeId", opts.nodeId);
    if (opts?.taskId) qs.set("taskId", opts.taskId);
    const q = qs.toString();
    return requestJson<{ approvals: import("@studio/protocol").HqApprovalItem[] }>(
      q ? `/api/hq/approvals?${q}` : "/api/hq/approvals",
    );
  },
  hqDecideApproval: (
    approvalId: string,
    decision: "approve" | "reject",
    note?: string,
    nodeId?: string | null,
  ) =>
    requestJson<{
      ok: true;
      approval: import("@studio/protocol").HqApprovalItem;
      task: import("@studio/protocol").HqTaskRecord | null;
    }>(`/api/hq/approvals/${encodeURIComponent(approvalId)}/decide`, {
      method: "POST",
      body: JSON.stringify({
        decision,
        ...(note ? { note } : {}),
        ...(nodeId ? { nodeId } : {}),
      }),
    }),
  hqBootstrap: (opts?: { nodeId?: string | null; limit?: number } | number) => {
    const qs = new URLSearchParams();
    if (typeof opts === "number") {
      qs.set("limit", String(opts));
    } else if (opts) {
      if (opts.nodeId) qs.set("nodeId", opts.nodeId);
      if (opts.limit) qs.set("limit", String(opts.limit));
    }
    const q = qs.toString();
    return requestJson<import("@studio/protocol").HqBootstrapResponse>(
      q ? `/api/hq/bootstrap?${q}` : "/api/hq/bootstrap",
    );
  },
  hqSendMessage: (body: {
    prompt: string;
    nodeId?: string;
    projectId?: string;
    replyRef?: import("@studio/protocol").HqReplyRef | null;
    attachedContext?: AttachedContext[];
    adapterId?: import("@studio/protocol").HqTrustedAdapterId;
    accountId?: string | null;
    model?: string;
    thinkingLevel?: string | null;
    clientTurnId?: string;
  }) =>
    requestJson<import("@studio/protocol").HqSendMessageResponse>("/api/hq/message", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  hqArchiveOld: (nodeId?: string | null) =>
    requestJson<import("@studio/protocol").HqArchiveResponse>("/api/hq/archive-old", {
      method: "POST",
      ...(nodeId ? { body: JSON.stringify({ nodeId }) } : {}),
    }),
  museStatus: (accountId?: string) =>
    requestJson<MuseStatus>(
      accountId
        ? "/api/muse/status?accountId=" + encodeURIComponent(accountId)
        : "/api/muse/status",
    ),
  museQuota: (refresh = false, opts?: { accountId?: string; all?: boolean }) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (opts?.all) qs.set("all", "1");
    if (opts?.accountId) qs.set("accountId", opts.accountId);
    const query = qs.toString();
    return requestJson<MuseQuotaAllResult>(query ? `/api/muse/quota?${query}` : "/api/muse/quota");
  },
  museRevealToken: () =>
    requestJson<{ token: string; tokenFingerprint: string }>("/api/muse/token/reveal", {
      method: "POST",
    }),
  museRotateToken: () =>
    requestJson<{ token: string; tokenFingerprint: string }>("/api/muse/token/rotate", {
      method: "POST",
    }),
  museRevealAccountToken: (accountId: string) =>
    requestJson<{ accountId: string; token: string; tokenFingerprint: string }>(
      "/api/muse/accounts/" + encodeURIComponent(accountId) + "/token/reveal",
      { method: "POST" },
    ),
  museRotateAccountToken: (accountId: string) =>
    requestJson<{ accountId: string; token: string; tokenFingerprint: string }>(
      "/api/muse/accounts/" + encodeURIComponent(accountId) + "/token/rotate",
      { method: "POST" },
    ),
  museCreateAccount: (body: {
    label?: string;
    transport?: "python-worker" | "chrome-cdp";
    cookie?: string;
    cdpUrl?: string;
    cleanMessageMode?: boolean;
    proxyUrl?: string;
    makeDefault?: boolean;
    intrusionWatchEnabled?: boolean;
  }) =>
    requestJson<{ ok: boolean; account: MuseAccountSummary | null; status: MuseStatus }>(
      "/api/muse/accounts",
      { method: "POST", body: JSON.stringify(body) },
    ),
  museUpdateAccount: (
    accountId: string,
    body: {
      label?: string | null;
      transport?: "python-worker" | "chrome-cdp";
      cookie?: string;
      cdpUrl?: string | null;
      cleanMessageMode?: boolean;
      proxyUrl?: string;
      intrusionWatchEnabled?: boolean;
    },
  ) =>
    requestJson<{ ok: boolean; account: MuseAccountSummary | null; status: MuseStatus }>(
      "/api/muse/accounts/" + encodeURIComponent(accountId),
      { method: "PATCH", body: JSON.stringify(body) },
    ),
  museSetDefaultAccount: (accountId: string) =>
    requestJson<{ ok: boolean; status: MuseStatus }>("/api/muse/accounts/default", {
      method: "POST",
      body: JSON.stringify({ accountId }),
    }),
  museDeleteAccount: (accountId: string) =>
    requestJson<{ ok: boolean; status: MuseStatus }>(
      "/api/muse/accounts/" + encodeURIComponent(accountId),
      { method: "DELETE" },
    ),
  museSaveConfig: (body: {
    accountId?: string;
    label?: string;
    cookie?: string;
    proxyUrl?: string;
  }) =>
    requestJson<{
      ok: boolean;
      accountId?: string;
      authConfigured: boolean;
      proxyConfigured: boolean;
      proxyHost: string | null;
    }>("/api/muse/config", { method: "POST", body: JSON.stringify(body) }),
  museTestConnection: (accountId?: string) =>
    requestJson<{
      ok: boolean;
      accountId?: string | null;
      vmIdPrefix?: string | null;
      latencyMs?: number;
      error?: string | null;
    }>("/api/muse/test", {
      method: "POST",
      body: JSON.stringify(accountId ? { accountId } : {}),
    }),
  museRevokeLease: (
    body: { turnId: string } | { all: true } | { accountId?: string; sessionId?: string },
  ) =>
    requestJson<{ ok: boolean; revokedCount?: number }>("/api/muse/lease/revoke", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  museAudit: (accountId?: string, limit?: number) => {
    const qs = new URLSearchParams();
    if (accountId) qs.set("accountId", accountId);
    if (typeof limit === "number" && Number.isFinite(limit)) qs.set("limit", String(limit));
    const query = qs.toString();
    return requestJson<MuseAuditResponse>(query ? `/api/muse/audit?${query}` : "/api/muse/audit");
  },
  museAuditCheck: (accountId?: string) =>
    requestJson<{ ok: boolean; results: Array<{ accountId: string; watch: MuseAuditSummary }> }>(
      "/api/muse/audit/check",
      {
        method: "POST",
        body: JSON.stringify(accountId ? { accountId } : {}),
      },
    ),
  museAuditAck: (body: MuseAuditAckBody) =>
    requestJson<{ ok: boolean; accountId: string; ackedCount: number; watch: MuseAuditSummary }>(
      "/api/muse/audit/ack",
      { method: "POST", body: JSON.stringify(body) },
    ),
  museAuditUnlock: (body: MuseAuditUnlockBody) =>
    requestJson<{
      ok: boolean;
      accountId: string;
      tokenRotated: boolean;
      watch: MuseAuditSummary;
      status: MuseStatus;
    }>("/api/muse/audit/unlock", { method: "POST", body: JSON.stringify(body) }),
  // Meta & Settings
  health: () => requestJson<HealthResponse>("/api/health"),
  adapters: () => requestJson<{ adapters: AdapterStatus[] }>("/api/adapters"),
  models: (refresh = false) =>
    requestJson<{
      region: string;
      nightDiscountActive: boolean;
      source: "live" | "fallback";
      fetchedAt: number | null;
      totalLiveCount: number;
      enabledModels: string[] | null;
      enabledModelsByProvider?: ResolvedProviderEnabledModels;
      providerOrder?: ProviderOrderId[];
      accountOrderByProvider?: ResolvedProviderAccountOrder;
      pinnedModelsByProvider?: ResolvedProviderPinnedModels;
      models: TokenPlanModel[];
      multimodalModels?: TokenPlanModel[];
      error?: string;
    }>(refresh ? "/api/models?refresh=1" : "/api/models"),
  settings: () => requestJson<SettingsResponse>("/api/settings"),
  updateSettings: (payload: {
    defaultAdapter?: AdapterId;
    defaultModel?: string;
    defaultThinkingLevel?: string | null;
    systemPrompt?: string;
    maxConcurrentAgents?: number;
    providerConcurrencyLimits?: ProviderConcurrencyLimits;
    openCodeServerUrl?: string;
    acpCommand?: string;
    acpArgs?: string;
    enabledModels?: string[] | null;
    enabledModelsByProvider?: ProviderEnabledModels;
    modelOrderByProvider?: ProviderEnabledModels;
    providerOrder?: ProviderOrderId[] | null;
    accountOrderByProvider?: ProviderAccountOrder | null;
    defaultThinkingByProvider?: ProviderDefaultThinkingByProvider;
    pinnedModelsByProvider?: ProviderPinnedModels;
    nodeOverrides?: Record<string, NodeConfigOverride>;
    inlineCodeColor?: "coastal" | "amber" | "zinc" | "accent" | "custom";
    inlineCodeCustomColor?: string;
    egressProxyUrl?: string | null;
    egressProxyRequired?: boolean;
  }) =>
    requestJson<{ ok: boolean } & Partial<SettingsResponse>>("/api/settings", {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  testEgressProxy: (proxyUrl?: string) =>
    requestJson<EgressProxyProbeResponse>("/api/settings/egress-proxy/test", {
      method: "POST",
      body: JSON.stringify(proxyUrl?.trim() ? { proxyUrl: proxyUrl.trim() } : {}),
    }),
  reloadInfisicalSecrets: () =>
    requestJson<{ ok: boolean } & Partial<SettingsResponse>>("/api/settings/infisical/reload", {
      method: "POST",
    }),

  // Projects
  listProjects: () => requestJson<{ projects: ProjectRecord[] }>("/api/projects"),
  createProject: (payload: { path: string; name?: string; nodeId: string }) =>
    requestJson<{ project: ProjectRecord }>("/api/projects", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateProject: (
    id: string,
    payload: {
      name?: string;
      pinned?: boolean;
      defaultAdapter?: AdapterId | null;
      defaultModel?: string | null;
      defaultThinkingLevel?: string | null;
      systemPrompt?: string | null;
      appendToGlobalPrompt?: boolean;
    },
  ) =>
    requestJson<{ project: ProjectRecord }>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteProject: (id: string, deleteSessions = false) =>
    requestJson<{ ok: boolean }>(
      `/api/projects/${encodeURIComponent(id)}${deleteSessions ? "?deleteSessions=true" : ""}`,
      { method: "DELETE" },
    ),

  // Sessions
  listSessions: (params?: {
    view?: "recent" | "conversations" | "project" | "all";
    projectId?: string;
    nodeId?: string;
    q?: string;
    limit?: number;
    includeArchived?: boolean;
  }) => {
    const qs = new URLSearchParams();
    if (params?.view) qs.set("view", params.view);
    if (params?.projectId) qs.set("projectId", params.projectId);
    if (params?.nodeId) qs.set("nodeId", params.nodeId);
    if (params?.q) qs.set("q", params.q);
    if (params?.limit) qs.set("limit", String(params.limit));
    if (params?.includeArchived) qs.set("includeArchived", "true");
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{ sessions: SessionSummary[] }>(`/api/sessions${suffix}`);
  },
  createSession: (payload: {
    kind: SessionKind;
    projectId?: string;
    workDir?: string;
    title?: string;
    adapterId?: AdapterId;
    accountId?: string;
    model?: string;
    thinkingLevel?: string;
    permissionMode?: PermissionMode;
    nodeId?: string | null;
    externalSessionId?: string;
  }) =>
    requestJson<{ session: SessionSummary }>("/api/sessions", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  getSession: (
    id: string,
    signal?: AbortSignal,
    options?: { turnLimit?: number; compactTools?: boolean; includeMeta?: boolean },
  ) => {
    const qs = new URLSearchParams();
    if (options?.turnLimit && options.turnLimit > 0) {
      qs.set("turnLimit", String(options.turnLimit));
    }
    if (options?.compactTools) {
      qs.set("compactTools", "1");
    }
    if (options?.includeMeta) {
      qs.set("includeMeta", "1");
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{
      session: SessionDetail;
      agyRuntime?: AgySessionRuntimeState | null;
      queue?: QueuedMessage[];
      todos?: SessionTodoItem[];
      tasks?: BackgroundTaskSummary[];
      schedules?: ScheduledJobSummary[];
      wakeupPaused?: WakeupPausedState | null;
      subagents?: SubagentSummary[];
    }>(`/api/sessions/${encodeURIComponent(id)}${suffix}`, { signal });
  },
  listOlderTurns: (
    id: string,
    beforeSeq: number,
    limit = 15,
    signal?: AbortSignal,
    options?: { compactTools?: boolean },
  ) =>
    requestJson<SessionTurnsPage>(
      `/api/sessions/${encodeURIComponent(id)}/turns?beforeSeq=${encodeURIComponent(String(beforeSeq))}&limit=${encodeURIComponent(String(limit))}${options?.compactTools ? "&compactTools=1" : ""}`,
      { signal },
    ),
  getTurnToolDetail: (sessionId: string, turnId: string, toolId: string, signal?: AbortSignal) =>
    requestJson<{ tool: import("@studio/protocol").StoredToolTrace }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/turns/${encodeURIComponent(turnId)}/tools/${encodeURIComponent(toolId)}`,
      { signal },
    ),
  updateSession: (
    id: string,
    payload: {
      title?: string;
      pinned?: boolean;
      archived?: boolean;
      adapterId?: AdapterId;
      accountId?: string | null;
      model?: string;
      thinkingLevel?: string | null;
      permissionMode?: PermissionMode;
      workDir?: string;
      projectId?: string | null;
    },
  ) =>
    requestJson<{ session: SessionSummary }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),
  deleteSession: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  abortSession: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(id)}/abort`, {
      method: "POST",
    }),
  startTurn: (
    id: string,
    payload: {
      clientTurnId?: string;
      prompt: string;
      adapterId: AdapterId;
      accountId?: string | null;
      model: string;
      thinkingLevel?: string | null;
      permissionMode: PermissionMode;
      attachedContext?: AttachedContext[];
    },
    signal?: AbortSignal,
  ) =>
    requestJson<StartTurnResult>(`/api/sessions/${encodeURIComponent(id)}/turns`, {
      method: "POST",
      body: JSON.stringify(payload),
      signal,
    }),
  getSessionContextStats: (id: string) =>
    requestJson<{ stats: SessionContextStats }>(
      `/api/sessions/${encodeURIComponent(id)}/context-stats`,
    ),
  compactSession: (id: string, model?: string) =>
    requestJson<CompactSessionResult>(`/api/sessions/${encodeURIComponent(id)}/compact`, {
      method: "POST",
      body: JSON.stringify(model ? { model } : {}),
    }),
  listQueue: (id: string) =>
    requestJson<{ items: QueuedMessage[] }>(`/api/sessions/${encodeURIComponent(id)}/queue`),
  enqueueMessage: (
    id: string,
    payload: {
      prompt: string;
      attachedContext?: AttachedContext[];
      adapterId: AdapterId;
      accountId?: string | null;
      model: string;
      thinkingLevel?: string | null;
      permissionMode: PermissionMode;
    },
  ) =>
    requestJson<{ item: QueuedMessage; items: QueuedMessage[] }>(
      `/api/sessions/${encodeURIComponent(id)}/queue`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  removeQueuedMessage: (id: string, messageId: string) =>
    requestJson<{ items: QueuedMessage[] }>(
      `/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(messageId)}`,
      { method: "DELETE" },
    ),
  sendQueuedNow: (id: string, messageId: string, opts?: { force?: boolean }) =>
    requestJson<{
      ok: boolean;
      state: "sent" | "draining" | "aborting";
      abortedActive: boolean;
      waitingTools?: string[];
    }>(
      `/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(messageId)}/send-now`,
      {
        method: "POST",
        ...(opts?.force !== undefined ? { body: JSON.stringify({ force: opts.force }) } : {}),
      },
    ),
  listSubagents: (sessionId: string) =>
    requestJson<{ subagents: SubagentSummary[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/subagents`,
    ),
  sendSubagentMessage: (
    parentSessionId: string,
    subagentId: string,
    payload: { message: string; mode?: "queue" | "graceful" | "force" },
  ) =>
    requestJson<{
      ok: boolean;
      subagentId: string;
      delivery: "started" | "queued" | "draining" | "aborting";
      waitingTools?: string[];
    }>(
      `/api/sessions/${encodeURIComponent(parentSessionId)}/subagents/${encodeURIComponent(subagentId)}/send`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  stopSubagent: (parentSessionId: string, subagentId: string) =>
    requestJson<{ ok: boolean; subagent: SubagentSummary | null }>(
      `/api/sessions/${encodeURIComponent(parentSessionId)}/subagents/${encodeURIComponent(subagentId)}/stop`,
      { method: "POST" },
    ),
  closeSubagent: (parentSessionId: string, subagentId: string) =>
    requestJson<{ ok: boolean; subagent: SubagentSummary | null }>(
      `/api/sessions/${encodeURIComponent(parentSessionId)}/subagents/${encodeURIComponent(subagentId)}/close`,
      { method: "POST" },
    ),
  revertSession: (id: string, turnId: string) =>
    requestJson<RevertSessionResult>(`/api/sessions/${encodeURIComponent(id)}/revert`, {
      method: "POST",
      body: JSON.stringify({ turnId }),
    }),
  uploadAttachments: async (
    sessionId: string,
    files: File[],
  ): Promise<{ attachments: AttachedContext[] }> => {
    const form = new FormData();
    for (const file of files) {
      form.append("files", file, file.name);
    }
    const res = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/attachments`, {
      method: "POST",
      headers: getHeaders(),
      body: form,
    });
    const data = (await res.json().catch(() => ({}))) as {
      attachments?: AttachedContext[];
      error?: string;
    };
    if (!res.ok) {
      throw new Error(typeof data.error === "string" ? data.error : `HTTP ${res.status}`);
    }
    return { attachments: data.attachments ?? [] };
  },

  // Session-scoped Workspace APIs (for Auxiliary Drawer)
  tree: (sessionId: string, depth?: number) =>
    requestJson<{ workspaceRoot: string; tree: FileNode[] }>(
      `/api/workspace/tree?sessionId=${encodeURIComponent(sessionId)}${depth ? `&depth=${depth}` : ""}`,
    ),
  readFile: (sessionId: string, relPath: string) =>
    requestJson<FileReadResult>(
      `/api/workspace/file?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(relPath)}`,
    ),
  /** Byte URL for inline media preview (img/video/audio src, supports Range). */
  listAttachments: (sessionId: string) =>
    requestJson<{
      attachments: Array<{
        name: string;
        storedName: string;
        size?: number;
        mtimeMs?: number;
        mimeType?: string;
        previewUrl: string;
      }>;
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/attachments`),
  workspaceRawUrl: (sessionId: string, relPath: string, opts?: { download?: boolean }) =>
    buildApiAssetUrl(
      `/api/workspace/raw?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(relPath)}${opts?.download ? "&download=1" : ""}`,
    ),
  saveFile: (
    sessionId: string,
    payload: {
      path: string;
      content: string;
      expectedHash?: string;
      force?: boolean;
    },
  ) =>
    requestJson<{ ok: boolean; path: string; hash: string; mtimeMs: number }>(
      `/api/workspace/file?sessionId=${encodeURIComponent(sessionId)}`,
      {
        method: "PUT",
        body: JSON.stringify(payload),
      },
    ),
  createPath: (
    sessionId: string,
    payload: { path: string; type: "file" | "directory"; content?: string },
  ) =>
    requestJson<{ ok: boolean; path: string }>(
      `/api/workspace/path?sessionId=${encodeURIComponent(sessionId)}`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  gitStatus: (sessionId: string) =>
    requestJson<{ isGitRepo: boolean; branch?: string; entries: GitStatusEntry[] }>(
      `/api/workspace/git-status?sessionId=${encodeURIComponent(sessionId)}`,
    ),
  gitLog: (sessionId: string, limit = 60) =>
    requestJson<{ isGitRepo: boolean; commits: GitLogEntry[] }>(
      `/api/workspace/git-log?sessionId=${encodeURIComponent(sessionId)}&limit=${limit}`,
    ),
  gitDiff: (sessionId: string, relPath: string) =>
    requestJson<{ original: string; diff: string }>(
      `/api/workspace/git-diff?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(relPath)}`,
    ),

  // Observability: Logs & LLM Request Inspector
  logsStats: () => requestJson<{ stats: LogsStatsResponse }>("/api/logs/stats"),
  listLogEvents: (params?: {
    subsystem?: string;
    level?: string;
    traceId?: string;
    sessionId?: string;
    turnId?: string;
    llmRequestId?: string;
    toolCallId?: string;
    q?: string;
    beforeId?: number;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.subsystem) qs.set("subsystem", params.subsystem);
    if (params?.level) qs.set("level", params.level);
    if (params?.traceId) qs.set("traceId", params.traceId);
    if (params?.sessionId) qs.set("sessionId", params.sessionId);
    if (params?.turnId) qs.set("turnId", params.turnId);
    if (params?.llmRequestId) qs.set("llmRequestId", params.llmRequestId);
    if (params?.toolCallId) qs.set("toolCallId", params.toolCallId);
    if (params?.q) qs.set("q", params.q);
    if (params?.beforeId) qs.set("beforeId", String(params.beforeId));
    if (params?.limit) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{ entries: SystemLogEntry[] }>(`/api/logs/events${suffix}`);
  },
  listLlmRequests: (params?: {
    sessionId?: string;
    turnId?: string;
    status?: string;
    model?: string;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.sessionId) qs.set("sessionId", params.sessionId);
    if (params?.turnId) qs.set("turnId", params.turnId);
    if (params?.status) qs.set("status", params.status);
    if (params?.model) qs.set("model", params.model);
    if (params?.limit) qs.set("limit", String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{ requests: LlmRequestSummary[] }>(`/api/logs/llm${suffix}`);
  },
  getLlmRequestDetail: (id: string) =>
    requestJson<{ request: LlmRequestDetail }>(`/api/logs/llm/${encodeURIComponent(id)}`),
  getTurnTrace: (turnId: string) =>
    requestJson<{ trace: TurnTraceResponse }>(`/api/logs/trace/${encodeURIComponent(turnId)}`),
  getTurnLlmCounts: (sessionId: string) =>
    requestJson<{ counts: Record<string, number> }>(
      `/api/logs/turn-counts?sessionId=${encodeURIComponent(sessionId)}`,
    ),
  pruneLogs: () =>
    requestJson<{ ok: boolean; deletedLogs: number; deletedLlm: number; deletedBlobs: number }>(
      "/api/logs/prune",
      { method: "POST" },
    ),
  clearLogs: () => requestJson<{ ok: boolean }>("/api/logs", { method: "DELETE" }),
  exportSessionJsonl: async (sessionId: string): Promise<void> => {
    const res = await fetch(`/api/logs/export/${encodeURIComponent(sessionId)}?format=jsonl`, {
      headers: getHeaders(),
    });
    if (!res.ok) {
      throw new Error(`Export failed: HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `k-studio-${sessionId}.jsonl`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  },

  // Background Tasks, Schedules & Reactive Wakeups
  listSessionTasks: (sessionId: string) =>
    requestJson<{
      tasks: BackgroundTaskSummary[];
      schedules: ScheduledJobSummary[];
      wakeupPaused: WakeupPausedState | null;
    }>(`/api/sessions/${encodeURIComponent(sessionId)}/tasks`),
  readTaskLog: (taskId: string, opts?: { fromOffset?: number; tailBytes?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.fromOffset !== undefined) qs.set("fromOffset", String(opts.fromOffset));
    if (opts?.tailBytes !== undefined) qs.set("tailBytes", String(opts.tailBytes));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{
      task: BackgroundTaskSummary;
      output: string;
      nextOffset: number;
      logBytes: number;
    }>(`/api/tasks/${encodeURIComponent(taskId)}/log${suffix}`);
  },
  sendTaskInput: (taskId: string, input: string) =>
    requestJson<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(taskId)}/input`, {
      method: "POST",
      body: JSON.stringify({ input }),
    }),
  killTask: (taskId: string) =>
    requestJson<{ ok: boolean; task: BackgroundTaskSummary }>(
      `/api/tasks/${encodeURIComponent(taskId)}/kill`,
      { method: "POST" },
    ),
  cancelSchedule: (jobId: string) =>
    requestJson<{ ok: boolean; schedule: ScheduledJobSummary }>(
      `/api/schedules/${encodeURIComponent(jobId)}`,
      { method: "DELETE" },
    ),
  resumeWakeups: (sessionId: string) =>
    requestJson<{ ok: boolean }>(`/api/sessions/${encodeURIComponent(sessionId)}/wakeup/resume`, {
      method: "POST",
    }),

  // Extensions: Skills & Rules (.agents) + 3-level MCP Servers
  getExtensions: (opts?: {
    projectId?: string | null;
    nodeId?: string | null;
    refresh?: boolean;
  }) => {
    const params = new URLSearchParams();
    if (opts?.projectId) params.set("projectId", opts.projectId);
    if (opts?.nodeId) params.set("nodeId", opts.nodeId);
    if (opts?.refresh) params.set("refresh", "1");
    const qs = params.toString() ? `?${params.toString()}` : "";
    return requestJson<{
      globalSkillsDir: string;
      projectSkillsDir?: string;
      projectSkillsError?: string;
      skills: DiscoveredSkill[];
      globalRulesDir: string;
      projectRulesDir?: string;
      projectRulesError?: string;
      rules: DiscoveredRule[];
      mcpServers: PublicMcpServerConfig[];
      mcpRawJson: string;
      mcpSecrets: PublicMcpSecretEntry[];
      mcpInheritedSecretKeys: Array<{ key: string; scope: McpScope }>;
      projectMcpFiles?: string[];
      projectMcpError?: string;
      mcpScope: McpScope;
    }>(`/api/extensions${qs}`);
  },
  getSlashCommands: (
    projectId?: string | null,
    opts?: { nodeId?: string | null; refresh?: boolean },
  ) => {
    const params = new URLSearchParams();
    if (projectId) params.set("projectId", projectId);
    if (opts?.nodeId) params.set("nodeId", opts.nodeId);
    if (opts?.refresh) params.set("refresh", "1");
    const qs = params.toString() ? `?${params.toString()}` : "";
    return requestJson<{
      commands: SlashCommandItem[];
      projectSkillsError?: string;
    }>(`/api/extensions/slash-commands${qs}`);
  },
  updateSkillPref: (
    name: string,
    payload: {
      enabled?: boolean;
      showInSlash?: boolean;
      scope?: "global" | "project";
      projectId?: string;
    },
  ) =>
    requestJson<{
      ok: boolean;
      name: string;
      key?: string;
      preference: { enabled: boolean; loadMode: ExtensionLoadMode; showInSlash?: boolean };
    }>(`/api/extensions/skills/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  updateRulePref: (
    name: string,
    payload: {
      enabled?: boolean;
      loadMode?: ExtensionLoadMode;
      scope?: "global" | "project";
      projectId?: string;
    },
  ) =>
    requestJson<{
      ok: boolean;
      name: string;
      key?: string;
      preference: { enabled: boolean; loadMode?: ExtensionLoadMode };
    }>(`/api/extensions/rules/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify(payload),
    }),
  getGlobalSkill: (name: string) =>
    requestJson<{
      skill: {
        name: string;
        description: string;
        content: string;
        filePath: string;
        enabled: boolean;
        showInSlash?: boolean;
        builtin?: boolean;
        editable?: boolean;
      };
    }>(`/api/extensions/global/skills/${encodeURIComponent(name)}`),
  saveGlobalSkill: (payload: {
    name: string;
    originalName?: string;
    description: string;
    content: string;
  }) =>
    requestJson<{ ok: boolean; name: string; filePath: string }>(
      "/api/extensions/global/skills",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  deleteGlobalSkill: (name: string) =>
    requestJson<{ ok: boolean; name: string }>(
      `/api/extensions/global/skills/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    ),
  getGlobalRule: (name: string) =>
    requestJson<{
      rule: {
        name: string;
        description: string;
        content: string;
        filePath: string;
        enabled: boolean;
        loadMode: ExtensionLoadMode;
        builtin?: boolean;
        editable?: boolean;
      };
    }>(`/api/extensions/global/rules/${encodeURIComponent(name)}`),
  saveGlobalRule: (payload: {
    name: string;
    originalName?: string;
    description: string;
    content: string;
    loadMode: ExtensionLoadMode;
  }) =>
    requestJson<{ ok: boolean; name: string; filePath: string }>(
      "/api/extensions/global/rules",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  deleteGlobalRule: (name: string) =>
    requestJson<{ ok: boolean; name: string }>(
      `/api/extensions/global/rules/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    ),
  upsertMcpServer: (payload: {
    scope: McpScope;
    nodeId?: string;
    projectId?: string;
    originalName?: string;
    name: string;
    transport: "stdio" | "http";
    enabled: boolean;
    loadMode: ExtensionLoadMode;
    runOn?: McpRunOn;
    command?: string;
    args?: string[];
    cwd?: string;
    envEntries?: Array<{ key: string; value: string }>;
    url?: string;
    headerEntries?: Array<{ key: string; value: string }>;
    bearerTokenEnvVar?: string;
    alias?: string;
    description?: string;
    instructions?: string;
  }) =>
    requestJson<{ ok: boolean; server?: PublicMcpServerConfig }>("/api/extensions/mcp", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  saveRawMcpConfig: (payload: {
    scope: McpScope;
    nodeId?: string;
    projectId?: string;
    rawJson: string;
  }) =>
    requestJson<{ ok: boolean; rawJson: string; servers: PublicMcpServerConfig[] }>(
      "/api/extensions/mcp/raw",
      {
        method: "PUT",
        body: JSON.stringify(payload),
      },
    ),
  updateMcpPref: (
    name: string,
    payload: {
      scope: McpScope;
      nodeId?: string;
      projectId?: string;
      enabled?: boolean;
      loadMode?: ExtensionLoadMode;
      alias?: string | null;
      approveCommandHash?: string;
      reset?: boolean;
    },
  ) =>
    requestJson<{ ok: boolean; preference?: McpPrefOverride }>(
      `/api/extensions/mcp/${encodeURIComponent(name)}/pref`,
      {
        method: "PUT",
        body: JSON.stringify(payload),
      },
    ),
  deleteMcpServer: (
    name: string,
    opts?: { scope?: McpScope; nodeId?: string; projectId?: string },
  ) => {
    const params = new URLSearchParams();
    if (opts?.scope) params.set("scope", opts.scope);
    if (opts?.nodeId) params.set("nodeId", opts.nodeId);
    if (opts?.projectId) params.set("projectId", opts.projectId);
    const qs = params.toString() ? `?${params.toString()}` : "";
    return requestJson<{ ok: boolean }>(
      `/api/extensions/mcp/${encodeURIComponent(name)}${qs}`,
      { method: "DELETE" },
    );
  },
  testMcpServer: (
    name: string,
    opts?: { scope?: McpScope; nodeId?: string; projectId?: string },
  ) =>
    requestJson<{
      ok: boolean;
      tools: McpToolSummary[];
      error?: string;
      durationMs: number;
      server: PublicMcpServerConfig;
    }>(`/api/extensions/mcp/${encodeURIComponent(name)}/test`, {
      method: "POST",
      body: JSON.stringify({
        scope: opts?.scope ?? "global",
        ...(opts?.nodeId ? { nodeId: opts.nodeId } : {}),
        ...(opts?.projectId ? { projectId: opts.projectId } : {}),
      }),
    }),
  replaceMcpSecrets: (payload: {
    scope: McpScope;
    nodeId?: string;
    projectId?: string;
    entries: Array<{ key: string; value: string }>;
  }) =>
    requestJson<{ ok: boolean; secrets: PublicMcpSecretEntry[] }>(
      "/api/extensions/mcp/secrets",
      {
        method: "PUT",
        body: JSON.stringify(payload),
      },
    ),
  upsertMcpSecret: (payload: {
    scope: McpScope;
    nodeId?: string;
    projectId?: string;
    key: string;
    value: string;
  }) =>
    requestJson<{ ok: boolean; secrets: PublicMcpSecretEntry[] }>(
      "/api/extensions/mcp/secrets",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),

  // Remote nodes (proxied to ssh-fleet / sf hub)
  listNodes: () =>
    requestJson<{ nodes: RemoteNodeSummary[]; hub: FleetHubInfo }>("/api/nodes"),
  createNodeJoinToken: () =>
    requestJson<{ connect: FleetJoinTokenResult }>("/api/nodes/join-token", {
      method: "POST",
    }),
  renameNode: (id: string, name: string) =>
    requestJson<{ node: RemoteNodeSummary }>(`/api/nodes/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    }),
  deleteNode: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/nodes/${encodeURIComponent(id)}`, { method: "DELETE" }),
  nodePower: (
    id: string,
    payload: {
      action: NodePowerAction;
      mac?: string;
      broadcastIp?: string;
      relayNodeId?: string;
      keyringPassword?: string;
    },
  ) =>
    requestJson<NodePowerResult>(`/api/nodes/${encodeURIComponent(id)}/power`, {
      method: "POST",
      body: JSON.stringify(payload),
    }),
  updateNodeWol: (id: string, wol: NodeWolConfig | null) =>
    requestJson<{ node: RemoteNodeSummary }>(`/api/nodes/${encodeURIComponent(id)}/wol`, {
      method: "PATCH",
      body: JSON.stringify({ wol }),
    }),
  unlockNodeKeyring: (id: string, password: string) =>
    requestJson<NodeUnlockKeyringResult>(
      `/api/nodes/${encodeURIComponent(id)}/unlock-keyring`,
      {
        method: "POST",
        body: JSON.stringify({ password }),
      },
    ),
  updateNodeAgent: (id: string) =>
    requestJson<NodeUpdateResult>(`/api/nodes/${encodeURIComponent(id)}/update`, {
      method: "POST",
    }),
  listWakeRelays: () =>
    requestJson<{ wakeRelays: WakeRelaySummary[] }>("/api/wake-relays"),
  createWakeRelay: (name: string) =>
    requestJson<CreateWakeRelayResult>("/api/wake-relays", {
      method: "POST",
      body: JSON.stringify({ name }),
    }),
  rotateWakeRelay: (id: string) =>
    requestJson<CreateWakeRelayResult>(
      `/api/wake-relays/${encodeURIComponent(id)}/rotate`,
      { method: "POST" },
    ),
  deleteWakeRelay: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/wake-relays/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  nodeList: (id: string, path: string) =>
    requestJson<{ path: string; entries: RemoteDirEntry[] }>(
      `/api/nodes/${encodeURIComponent(id)}/list`,
      { method: "POST", body: JSON.stringify({ path }) },
    ),
  nodeRead: (id: string, path: string) =>
    requestJson<FileReadResult>(`/api/nodes/${encodeURIComponent(id)}/read`, {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  nodeWrite: (id: string, path: string, content: string) =>
    requestJson<{ ok: boolean; hash: string; size: number; mtimeMs: number }>(
      `/api/nodes/${encodeURIComponent(id)}/write`,
      { method: "POST", body: JSON.stringify({ path, content }) },
    ),
  nodeMkdir: (id: string, path: string) =>
    requestJson<{ ok: boolean }>(`/api/nodes/${encodeURIComponent(id)}/mkdir`, {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  nodeDelete: (id: string, path: string) =>
    requestJson<{ ok: boolean }>(`/api/nodes/${encodeURIComponent(id)}/delete`, {
      method: "POST",
      body: JSON.stringify({ path }),
    }),
  nodeExec: (id: string, command: string, cwd?: string) =>
    requestJson<RemoteNodeExecResult>(`/api/nodes/${encodeURIComponent(id)}/exec`, {
      method: "POST",
      body: JSON.stringify({ command, cwd }),
    }),
  notifConfig: () =>
    requestJson<{
      vapidPublicKey: string;
      fcmEnabled: boolean;
      devices: Array<{
        id: string;
        kind: "webpush" | "fcm";
        endpoint: string;
        label: string;
        email: string | null;
        prefs: { turn: boolean; node: boolean };
        createdAt: number;
      }>;
    }>("/api/notifications/config"),
  notifSubscribe: (body: {
    endpoint: string;
    keys: { p256dh: string; auth: string };
    label?: string;
  }) =>
    requestJson<{ ok: boolean }>("/api/notifications/subscribe", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  notifRegisterFcm: (token: string, label?: string) =>
    requestJson<{ ok: boolean }>("/api/notifications/register-fcm", {
      method: "POST",
      body: JSON.stringify({ token, label }),
    }),
  notifUnsubscribe: (endpoint: string) =>
    requestJson<{ ok: boolean }>("/api/notifications/unsubscribe", {
      method: "POST",
      body: JSON.stringify({ endpoint }),
    }),
  notifPrefs: (endpoint: string, prefs: { turn?: boolean; node?: boolean }) =>
    requestJson<{ ok: boolean }>("/api/notifications/prefs", {
      method: "POST",
      body: JSON.stringify({ endpoint, ...prefs }),
    }),
  notifPresence: (clientId: string, focused: boolean) =>
    requestJson<{ ok: boolean }>("/api/notifications/presence", {
      method: "POST",
      body: JSON.stringify({ clientId, focused }),
    }),
  notifTest: () =>
    requestJson<{ ok: boolean; sent: number }>("/api/notifications/test", { method: "POST" }),
  androidLatest: (refresh = false) =>
    requestJson<AndroidLatestInfo>(
      refresh ? "/api/android/latest?refresh=1" : "/api/android/latest",
    ),
  notifAccessIps: () =>
    requestJson<{
      items: Array<{
        email: string;
        ip: string;
        country: string | null;
        userAgent: string | null;
        firstSeen: number;
        lastSeen: number;
        hits: number;
      }>;
      currentIp: string;
      currentEmail: string | null;
    }>("/api/notifications/access-ips"),

  // Antigravity ACP (Hub Centralized Auth & Status)
  getAgyHubStatus: (refresh = false, accountId?: string) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (accountId) qs.set("accountId", accountId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{ status: AgyNodeStatus; login: AgyHubLoginState }>(
      `/api/agy/status${suffix}`,
    );
  },
  getAgyHubQuota: (refresh = false, opts?: { accountId?: string; all?: boolean }) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (opts?.all) qs.set("all", "1");
    if (opts?.accountId) qs.set("accountId", opts.accountId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{
      quota: AgyNodeQuota;
      quotas?: Record<string, AgyNodeQuota>;
      pendingRefreshCount?: number;
    }>(
      `/api/agy/quota${suffix}`,
    );
  },
  getAgyHubCachedQuotas: () =>
    requestJson<{
      quota: AgyNodeQuota | null;
      quotas: Record<string, AgyNodeQuota>;
      pendingRefreshCount?: number;
    }>(
      "/api/agy/quota?all=1&cachedOnly=1",
    ),
  startAgyHubLogin: (payload?: { addNew?: boolean; accountId?: string; label?: string }) =>
    requestJson<{ login: AgyHubLoginState }>("/api/agy/login/start", {
      method: "POST",
      body: JSON.stringify(payload ?? {}),
    }),
  completeAgyHubLogin: (code: string) =>
    requestJson<{ login: AgyHubLoginState; status: AgyNodeStatus }>("/api/agy/login/complete", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),
  cancelAgyHubLogin: () =>
    requestJson<{ login: AgyHubLoginState }>("/api/agy/login/cancel", {
      method: "POST",
    }),
  setDefaultAgyHubAccount: (accountId: string) =>
    requestJson<{ status: AgyNodeStatus; login: AgyHubLoginState }>("/api/agy/accounts/default", {
      method: "POST",
      body: JSON.stringify({ accountId }),
    }),
  renameAgyHubAccount: (accountId: string, label: string | null) =>
    requestJson<{ status: AgyNodeStatus; login: AgyHubLoginState }>(
      `/api/agy/accounts/${encodeURIComponent(accountId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ label }),
      },
    ),
  logoutAgyHub: (accountId?: string) =>
    requestJson<{ status: AgyNodeStatus; login: AgyHubLoginState }>("/api/agy/logout", {
      method: "POST",
      body: JSON.stringify(accountId ? { accountId } : {}),
    }),
  getAgyOrchestrator: () =>
    requestJson<{ orchestrator: AgyOrchestratorConfig }>("/api/agy/orchestrator"),
  updateAgyOrchestrator: (payload: AgyOrchestratorUpdateBody) =>
    requestJson<{
      orchestrator: AgyOrchestratorConfig;
      status: AgyNodeStatus;
      login: AgyHubLoginState;
    }>("/api/agy/orchestrator", {
      method: "PATCH",
      body: JSON.stringify(payload),
    }),

  // Antigravity ACP (Per-node endpoint; transparently backed by Hub in Hub mode)
  getNodeAgyStatus: (nodeId: string, refresh = false, accountId?: string) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (accountId) qs.set("accountId", accountId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{ status: AgyNodeStatus }>(
      `/api/nodes/${encodeURIComponent(nodeId)}/agy/status${suffix}`,
    );
  },
  getNodeAgyQuota: (nodeId: string, refresh = false, accountId?: string) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (accountId) qs.set("accountId", accountId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{ quota: AgyNodeQuota }>(
      `/api/nodes/${encodeURIComponent(nodeId)}/agy/quota${suffix}`,
    );
  },
  listNodeAgySessions: (nodeId: string, projectPath = "") =>
    requestJson<{ sessions: AgyRemoteSessionSummary[] }>(
      `/api/nodes/${encodeURIComponent(nodeId)}/agy/sessions${projectPath ? `?projectPath=${encodeURIComponent(projectPath)}` : ""}`,
    ),
  readNodeAgyArtifact: (nodeId: string, artifactPath: string) =>
    requestJson<
      | { path: string; kind: "image"; mimeType: string; dataUrl: string; size: number }
      | {
          path: string;
          kind: "markdown" | "html" | "text";
          language: string;
          content: string;
          hash: string;
          size: number;
        }
    >(
      `/api/nodes/${encodeURIComponent(nodeId)}/agy/artifact?path=${encodeURIComponent(artifactPath)}`,
    ),
  nodeAgyArtifactRawUrl: (nodeId: string, artifactPath: string, opts?: { download?: boolean }) =>
    buildApiAssetUrl(
      `/api/nodes/${encodeURIComponent(nodeId)}/agy/artifact/raw?path=${encodeURIComponent(artifactPath)}${opts?.download ? "&download=1" : ""}`,
    ),

  // Codex Official (OpenAI ChatGPT App Server)
  getCodexOpenAiStatus: (refresh = false, accountId?: string) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (accountId) qs.set("accountId", accountId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{ status: CodexOpenAiStatus }>(`/api/codex-openai/status${suffix}`);
  },
  getCodexOpenAiQuota: (refresh = false, opts?: { accountId?: string; all?: boolean }) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (opts?.all) qs.set("all", "1");
    if (opts?.accountId) qs.set("accountId", opts.accountId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return requestJson<{ quota: CodexOpenAiQuota; quotas?: Record<string, CodexOpenAiQuota> }>(
      `/api/codex-openai/quota${suffix}`,
    );
  },
  startCodexOpenAiLogin: (payload: {
    mode: "chatgptDeviceCode" | "apiKey";
    apiKey?: string;
    addNew?: boolean;
    accountId?: string;
    label?: string;
  }) =>
    requestJson<{ login: CodexOpenAiLoginState; status?: CodexOpenAiStatus }>(
      "/api/codex-openai/login/start",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  cancelCodexOpenAiLogin: () =>
    requestJson<{ login: CodexOpenAiLoginState }>("/api/codex-openai/login/cancel", {
      method: "POST",
    }),
  setDefaultCodexOpenAiAccount: (accountId: string) =>
    requestJson<{ status: CodexOpenAiStatus }>("/api/codex-openai/accounts/default", {
      method: "POST",
      body: JSON.stringify({ accountId }),
    }),
  renameCodexOpenAiAccount: (accountId: string, label: string | null) =>
    requestJson<{ status: CodexOpenAiStatus }>(
      `/api/codex-openai/accounts/${encodeURIComponent(accountId)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ label }),
      },
    ),
  logoutCodexOpenAi: (accountId?: string) =>
    requestJson<{ status: CodexOpenAiStatus }>("/api/codex-openai/logout", {
      method: "POST",
      body: JSON.stringify(accountId ? { accountId } : {}),
    }),

  // Claude Code (Anthropic / Gateway Profiles)
  getClaudeCodeStatus: (refresh = false, profileId?: string | null) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (profileId) qs.set("profileId", profileId);
    const q = qs.toString();
    return requestJson<{ status: ClaudeCodeStatus }>(
      `/api/claude-code/status${q ? `?${q}` : ""}`,
    );
  },
  updateClaudeCodeConfig: (body: UpdateClaudeCodeConfigBody) =>
    requestJson<{ status: ClaudeCodeStatus }>("/api/claude-code/config", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
  createClaudeCodeProfile: (body: CreateClaudeCodeProfileBody) =>
    requestJson<{ status: ClaudeCodeStatus }>("/api/claude-code/profiles", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateClaudeCodeProfile: (profileId: string, body: UpdateClaudeCodeProfileBody) =>
    requestJson<{ status: ClaudeCodeStatus }>(
      `/api/claude-code/profiles/${encodeURIComponent(profileId)}`,
      {
        method: "PUT",
        body: JSON.stringify(body),
      },
    ),
  deleteClaudeCodeProfile: (profileId: string) =>
    requestJson<{ status: ClaudeCodeStatus }>(
      `/api/claude-code/profiles/${encodeURIComponent(profileId)}`,
      { method: "DELETE" },
    ),
  setDefaultClaudeCodeProfile: (body: SetDefaultClaudeCodeProfileBody) =>
    requestJson<{ status: ClaudeCodeStatus }>("/api/claude-code/profiles/default", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  testClaudeCodeConnection: (body: TestClaudeCodeBody = {}) =>
    requestJson<ClaudeCodeTestResult>("/api/claude-code/test", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  fetchClaudeCodeModels: (body: TestClaudeCodeBody = {}) =>
    requestJson<ClaudeCodeFetchModelsResult>("/api/claude-code/models/fetch", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  syncClaudeCodeProfileModels: (profileId: string) =>
    requestJson<ClaudeCodeSyncModelsResult>(
      `/api/claude-code/profiles/${encodeURIComponent(profileId)}/sync-models`,
      { method: "POST" },
    ),
  getClaudeCodeQuota: (
    refresh = false,
    opts?: { profileId?: string | null; all?: boolean },
  ) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (opts?.profileId) qs.set("profileId", opts.profileId);
    if (opts?.all) qs.set("all", "1");
    const q = qs.toString();
    return requestJson<{ quota: ClaudeCodeQuota; quotas?: Record<string, ClaudeCodeQuota> }>(
      `/api/claude-code/quota${q ? `?${q}` : ""}`,
    );
  },
  getClaudeCodeOpenRouterEndpoints: (
    model: string,
    opts?: { profileId?: string | null; refresh?: boolean },
  ) => {
    const qs = new URLSearchParams({ model });
    if (opts?.profileId) qs.set("profileId", opts.profileId);
    if (opts?.refresh) qs.set("refresh", "1");
    return requestJson<OpenRouterEndpointsResult>(
      `/api/claude-code/openrouter/endpoints?${qs.toString()}`,
    );
  },

  // OpenAI Compat (Codex CLI / OpenAI Responses API Gateway Profiles)
  getOpenAiCompatStatus: (refresh = false, profileId?: string | null) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (profileId) qs.set("profileId", profileId);
    const q = qs.toString();
    return requestJson<{ status: OpenAiCompatStatus }>(
      `/api/openai-compat/status${q ? `?${q}` : ""}`,
    );
  },
  createOpenAiCompatProfile: (body: CreateOpenAiCompatProfileBody) =>
    requestJson<{ status: OpenAiCompatStatus }>("/api/openai-compat/profiles", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  updateOpenAiCompatProfile: (profileId: string, body: UpdateOpenAiCompatProfileBody) =>
    requestJson<{ status: OpenAiCompatStatus }>(
      `/api/openai-compat/profiles/${encodeURIComponent(profileId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),
  deleteOpenAiCompatProfile: (profileId: string) =>
    requestJson<{ status: OpenAiCompatStatus }>(
      `/api/openai-compat/profiles/${encodeURIComponent(profileId)}`,
      { method: "DELETE" },
    ),
  setDefaultOpenAiCompatProfile: (body: SetDefaultOpenAiCompatProfileBody) =>
    requestJson<{ status: OpenAiCompatStatus }>("/api/openai-compat/profiles/default", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  testOpenAiCompat: (body: OpenAiCompatTestBody = {}) =>
    requestJson<OpenAiCompatTestResult>("/api/openai-compat/test", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  fetchOpenAiCompatModels: (body: OpenAiCompatFetchModelsBody = {}) =>
    requestJson<OpenAiCompatFetchModelsResult>("/api/openai-compat/models/fetch", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  syncOpenAiCompatProfileModels: (profileId: string) =>
    requestJson<OpenAiCompatSyncModelsResult>(
      `/api/openai-compat/profiles/${encodeURIComponent(profileId)}/sync-models`,
      { method: "POST" },
    ),
  getOpenAiCompatQuota: (
    refresh = false,
    opts?: { profileId?: string | null },
  ) => {
    const qs = new URLSearchParams();
    if (refresh) qs.set("refresh", "1");
    if (opts?.profileId) qs.set("profileId", opts.profileId);
    const q = qs.toString();
    return requestJson<{ quota: OpenAiCompatQuota }>(
      `/api/openai-compat/quota${q ? `?${q}` : ""}`,
    );
  },
  getAllOpenAiCompatQuotas: (refresh = false) => {
    const qs = new URLSearchParams({ all: "1" });
    if (refresh) qs.set("refresh", "1");
    return requestJson<{ quota: OpenAiCompatQuota; quotas?: Record<string, OpenAiCompatQuota> }>(
      `/api/openai-compat/quota?${qs.toString()}`,
    );
  },
  getOpenAiCompatOpenRouterEndpoints: (
    model: string,
    opts?: { profileId?: string | null; refresh?: boolean },
  ) => {
    const qs = new URLSearchParams({ model });
    if (opts?.profileId) qs.set("profileId", opts.profileId);
    if (opts?.refresh) qs.set("refresh", "1");
    return requestJson<OpenRouterEndpointsResult>(
      `/api/openai-compat/openrouter/endpoints?${qs.toString()}`,
    );
  },

  // Text-to-Speech (Google Cloud TTS / Gemini TTS)
  getTtsConfig: () => requestJson<TtsStatusResponse>("/api/tts/config"),
  updateTtsConfig: (body: UpdateTtsConfigBody) =>
    requestJson<TtsStatusResponse>("/api/tts/config", {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  listTtsVoices: (provider?: TtsProviderId) => {
    const q = provider ? `?provider=${encodeURIComponent(provider)}` : "";
    return requestJson<{ voices: TtsVoiceOption[] }>(`/api/tts/voices${q}`);
  },
  testTtsVoice: (body: TestTtsBody) => requestTtsAudio("/api/tts/test", body),
  planTts: (body: PlanTtsBody, signal?: AbortSignal) =>
    requestJson<TtsPlanResponse>("/api/tts/plan", {
      method: "POST",
      body: JSON.stringify(body),
      signal,
    }),
  synthesizeTts: (body: SynthesizeTtsBody, signal?: AbortSignal) =>
    requestTtsAudio("/api/tts/synthesize", body, signal),
  clearTtsCache: () =>
    requestJson<{ ok: boolean; cache: TtsCacheStats }>("/api/tts/cache", {
      method: "DELETE",
    }),
  listSessionTodos: (sessionId: string) =>
    requestJson<{ items: SessionTodoItem[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/todos`,
    ),
  createSessionTodo: (
    sessionId: string,
    payload: { content: string; status?: TodoStatus; note?: string },
  ) =>
    requestJson<{ item: SessionTodoItem; items: SessionTodoItem[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/todos`,
      { method: "POST", body: JSON.stringify(payload) },
    ),
  updateSessionTodo: (
    sessionId: string,
    todoId: string,
    payload: { content?: string; status?: TodoStatus; note?: string | null; position?: number },
  ) =>
    requestJson<{ item: SessionTodoItem; items: SessionTodoItem[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/todos/${encodeURIComponent(todoId)}`,
      { method: "PATCH", body: JSON.stringify(payload) },
    ),
  deleteSessionTodo: (sessionId: string, todoId: string) =>
    requestJson<{ ok: boolean; deleted: boolean; items: SessionTodoItem[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/todos/${encodeURIComponent(todoId)}`,
      { method: "DELETE" },
    ),
  clearSessionTodos: (sessionId: string, scope: "completed" | "all" = "all") =>
    requestJson<{ removed: number; items: SessionTodoItem[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/todos?scope=${encodeURIComponent(scope)}`,
      { method: "DELETE" },
    ),
};

export interface TtsAudioResult {
  blob: Blob;
  provider: string;
  voice: string;
  tier: string;
  chars: number;
  cached: boolean;
  fallbackFrom?: string;
  latencyMs: number;
}

async function requestTtsAudio(
  url: string,
  body: unknown,
  signal?: AbortSignal,
): Promise<TtsAudioResult> {
  const res = await fetch(url, {
    method: "POST",
    headers: getHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    let message = `TTS error (${res.status})`;
    let code: string | undefined;
    try {
      const parsed = (await res.json()) as { error?: string; code?: string };
      if (parsed.error) message = parsed.error;
      if (parsed.code) code = parsed.code;
    } catch {
      // ignore non-json
    }
    const err = new Error(message) as Error & { status?: number; code?: string };
    err.status = res.status;
    err.code = code;
    throw err;
  }
  const blob = await res.blob();
  return {
    blob,
    provider: res.headers.get("X-TTS-Provider") ?? "",
    voice: res.headers.get("X-TTS-Voice") ?? "",
    tier: res.headers.get("X-TTS-Tier") ?? "",
    chars: Number(res.headers.get("X-TTS-Chars") ?? 0),
    cached: res.headers.get("X-TTS-Cached") === "1",
    fallbackFrom: res.headers.get("X-TTS-Fallback-From") ?? undefined,
    latencyMs: Number(res.headers.get("X-TTS-Latency-Ms") ?? 0),
  };
}
