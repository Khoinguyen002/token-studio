import type { ClaudeCodeAuthHeaderMode } from "./claude-code.js";
import type { AdapterId } from "./events.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogSubsystem =
  | "llm"
  | "agent"
  | "tool"
  | "adapter"
  | "http"
  | "ws"
  | "fs"
  | "terminal"
  | "ui"
  | "system";

export type LlmRequestSource = "wire_proxy" | "adapter_events";
export type LlmProvider = "anthropic" | "openai" | "unknown";
export type LlmRequestStatus = "pending" | "completed" | "aborted" | "error";

export interface SystemLogEntry {
  id: number;
  ts: number;
  level: LogLevel;
  subsystem: LogSubsystem;
  event: string;
  traceId?: string;
  sessionId?: string;
  turnId?: string;
  llmRequestId?: string;
  toolCallId?: string;
  adapterId?: AdapterId;
  durationMs?: number;
  summary: string;
  data?: Record<string, unknown>;
  hasBlobPayload: boolean;
}

export interface LlmRequestUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  contextUsedTokens?: number;
  contextWindowTokens?: number;
}

export interface LlmStreamMetrics {
  firstThinkingMs?: number;
  firstTextMs?: number;
  sseEventCount?: number;
  thinkingChunkCount?: number;
  textChunkCount?: number;
  maxChunkGapMs?: number;
  thinkingChars?: number;
  textChars?: number;
}

export interface TurnVpnProbe {
  node: string;
  nodeId?: string;
  status: "Connected" | "Failed" | "Blocked";
  protocol?: "HTTP CONNECT" | "SOCKS5";
  protocolSource: "observed" | "probe";
  egressIp?: string;
  latencyMs?: number;
}

export interface LlmRequestSummary {
  vpn?: TurnVpnProbe;
  id: string;
  traceId?: string;
  sessionId?: string;
  turnId?: string;
  stepIndex: number;
  adapterId?: AdapterId;
  source: LlmRequestSource;
  provider: LlmProvider;
  /** Compat platform/provider id (e.g. alibaba, openrouter, stali, gamikey, custom) when known. */
  providerId?: string;
  /** Compat profile id used for the turn (e.g. default or a named profile). */
  profileId?: string;
  /** Origin of the resolved upstream gateway (protocol + host + port, no path/credentials). */
  upstreamOrigin?: string;
  /** Auth header mode used when sending credentials to the upstream gateway. */
  authHeaderMode?: ClaudeCodeAuthHeaderMode;
  endpoint: string;
  requestedModel?: string;
  actualModel?: string;
  upstreamRequestId?: string;
  httpStatus?: number;
  status: LlmRequestStatus;
  streaming: boolean;
  startedAt: number;
  firstByteAt?: number;
  finishedAt?: number;
  ttftMs?: number;
  durationMs?: number;
  usage: LlmRequestUsage;
  streamMetrics?: LlmStreamMetrics;
  stopReason?: string;
  toolCallCount: number;
  nightDiscountActive: boolean;
  error?: string;
}

export interface ClientLogPayload {
  level: LogLevel;
  event: string;
  summary: string;
  sessionId?: string;
  turnId?: string;
  data?: Record<string, unknown>;
}

export interface LlmCapturedToolCall {
  id?: string;
  name: string;
  arguments: unknown;
}

export interface LlmRequestDetail extends LlmRequestSummary {
  requestHeaders?: Record<string, string>;
  systemPrompt?: unknown;
  tools?: unknown[];
  messages?: unknown[];
  params?: Record<string, unknown>;
  response?: {
    thinking?: string;
    text?: string;
    toolCalls: LlmCapturedToolCall[];
    rawErrorBody?: string;
  };
}

export interface ToolExecutionRecord {
  id: string;
  sessionId?: string;
  turnId?: string;
  llmRequestId?: string;
  toolCallId: string;
  toolName: string;
  startedAt: number;
  finishedAt?: number;
  durationMs?: number;
  isError: boolean;
  permissionDecision?: string;
  inputPreview?: string;
  outputPreview?: string;
  fullInput?: unknown;
  fullOutput?: unknown;
}

export interface TurnTraceResponse {
  turnId: string;
  sessionId?: string;
  llmRequests: LlmRequestSummary[];
  toolExecutions: ToolExecutionRecord[];
  systemLogs: SystemLogEntry[];
}

export interface SessionContextStats {
  sessionId: string;
  requestCount: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  cacheHitRate: number | null;
  lastInputTokens: number;
  lastCachedTokens: number;
  /** Latest known context window occupancy (null when only cumulative turn totals exist). */
  lastContextUsedTokens?: number | null;
  /** Context window limit reported directly by the runtime/agent (e.g. ACP usage_update.size). */
  contextWindowTokens?: number | null;
  lastRequestAt: number | null;
  coldMissCount: number;
}

export interface LogsStatsResponse {
  systemLogsCount: number;
  llmRequestsCount: number;
  toolExecutionsCount: number;
  blobsCount: number;
  totalBlobBytes: number;
  retentionDays: number;
  maxBytes: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  cacheHitRate: number | null;
  coldMissCount: number;
  todayInputTokens: number;
  todayCachedTokens: number;
  todayCacheHitRate: number | null;
}
