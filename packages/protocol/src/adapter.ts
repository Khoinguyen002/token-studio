import type { ClaudeCodeAuthHeaderMode, ClaudeProviderId } from "./claude-code.js";
import type { EffortOverride } from "./effort.js";
import type { OpenAiCompatProviderId } from "./openai-compat.js";
import type { AdapterId, PermissionMode, StudioEvent } from "./events.js";
import type { McpServerRuntimeConfig } from "./extensions.js";

export interface AdapterStatus {
  id: AdapterId;
  label: string;
  description: string;
  protocol: string;
  supportsResume?: boolean;
  available: boolean;
  binaryPath?: string;
  version?: string;
  reason?: string;
  installHint?: string;
}

export interface AttachedContext {
  path: string;
  name?: string;
  mimeType?: string;
  size?: number;
  kind?: "workspace" | "upload";
  previewUrl?: string;
  selection?: string;
  startLine?: number;
  endLine?: number;
}

export interface ProxyConfig {
  anthropicBaseUrl: string;
  openaiBaseUrl: string;
  ephemeralToken: string;
}

export interface TaskMcpConfig {
  url: string;
  bearerToken: string;
  envVarName: string;
}

export interface ConversationsMcpConfig {
  url: string;
  bearerToken: string;
  envVarName: string;
}

export interface SubagentMcpConfig {
  url: string;
  bearerToken: string;
  envVarName: string;
}

export interface TodoMcpConfig {
  url: string;
  bearerToken: string;
  envVarName: string;
}
export interface WidgetMcpConfig {
  url: string;
  bearerToken: string;
  envVarName: string;
}

export interface SkillsMcpConfig {
  url: string;
  bearerToken: string;
  envVarName: string;
}

export interface HqMcpConfig {
  url: string;
  bearerToken: string;
  envVarName: string;
}

export interface NodeMcpConfig {
  url: string;
  bearerToken: string;
  envVarName: string;
  nodeName: string;
  /** Project directory relative to node root ("" = node root). */
  projectPath?: string;
}

export interface ExtMcpServerEndpoint {
  name: string;
  url: string;
  approveTools?: string[];
}

export interface ExtMcpTurnConfig {
  bearerToken: string;
  envVarName: string;
  servers: ExtMcpServerEndpoint[];
}

export interface OpenAiCompatTurnConfig {
  profileId?: string;
  providerId?: OpenAiCompatProviderId;
  baseUrl: string;
  apiKey: string;
  configDir: string;
  extraHeaders?: Record<string, string>;
  webSearch?: boolean;
  models?: Array<{
    id: string;
    label?: string;
    contextWindow?: number;
    supportsVision?: boolean;
    supportsReasoningEffort?: boolean;
    thinkingLevels?: Array<{ value: string; name?: string; description?: string }>;
    defaultThinkingLevel?: string;
    effortOverride?: EffortOverride;
  }>;
}

export interface RunTurnInput {
  sessionId: string;
  turnId: string;
  prompt: string;
  workspaceRoot: string;
  model: string;
  thinkingLevel?: string;
  accountId?: string;
  /** Optional explicit CODEX_HOME directory for multi-account official Codex turns. */
  codexHome?: string;
  /** Optional explicit Claude Code API endpoint / token / isolated config dir. */
  claudeCodeConfig?: {
    profileId?: string;
    providerId?: ClaudeProviderId;
    baseUrl: string;
    authToken: string;
    authHeaderMode: ClaudeCodeAuthHeaderMode;
    configDir: string;
    extraHeaders?: Record<string, string>;
    webSearch?: boolean;
  };
  /** Optional explicit OpenAI-compatible API endpoint / key / isolated CODEX_HOME. */
  openaiCompatConfig?: OpenAiCompatTurnConfig;
  apiKey: string;
  permissionMode: PermissionMode;
  systemPrompt?: string;
  externalSessionId?: string;
  onExternalSessionId?: (externalSessionId: string) => void;
  onSessionTitle?: (title: string) => void;
  attachedContext?: AttachedContext[];
  proxyConfig?: ProxyConfig;
  taskMcp?: TaskMcpConfig;
  conversationsMcp?: ConversationsMcpConfig;
  subagentMcp?: SubagentMcpConfig;
  todoMcp?: TodoMcpConfig;
  widgetMcp?: WidgetMcpConfig;
  skillsMcp?: SkillsMcpConfig;
  hqMcp?: HqMcpConfig;
  nodeMcp?: NodeMcpConfig;
  extMcp?: ExtMcpTurnConfig;
  mcpServers?: McpServerRuntimeConfig[];
}

export interface AdapterTurnDiagnostics {
  exitCode?: number | null;
  eventCounts?: Record<string, number>;
  reasoning?: {
    completed: number;
    missingSummaryArray: number;
    summaryParts: number;
    summaryChars: number;
    streamedChars: number;
    empty: number;
  };
  unknownEvents?: string[];
  nonJsonLineCount?: number;
  nonJsonSamples?: string[];
  stderrPreview?: string;
}

export interface RunTurnResult {
  externalSessionId?: string;
  aborted?: boolean;
  diagnostics?: AdapterTurnDiagnostics;
}

export interface AgentEngine {
  readonly id: AdapterId;
  readonly label: string;
  readonly description: string;
  readonly protocol: string;
  readonly supportsResume: boolean;
  checkAvailability(): Promise<AdapterStatus>;
  runTurn(
    input: RunTurnInput,
    emit: (event: StudioEvent) => void,
    signal: AbortSignal,
  ): Promise<RunTurnResult>;
}
