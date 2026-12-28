import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  assertEgressProxyReady,
  buildEgressProxyEnv,
  findBinary,
  getBinaryVersion,
  killProcessTree,
  nativeCommand,
} from "@studio/adapters";
import {
  AgyNodeQuotaSchema,
  AgyNodeStatusSchema,
  type AcpConfigOption,
  type AgyAccountSummary,
  type AgyAccountTier,
  type AgyAvailableCommand,
  type AgyHubLoginState,
  type AgyNativeArtifact,
  type AgyNativeSubagent,
  type AgyNativeTask,
  type AgyNodeModelOption,
  type AgyNodeQuota,
  type AgyNodeStatus,
  type AgyOrchestratorConfig,
  type AgyOrchestratorUpdateBody,
  type AgyPendingElicitation,
  type AgyRemoteSessionSummary,
  type AgySessionRuntimeState,
  type AttachedContext,
  type ConversationsMcpConfig,
  type ExtMcpTurnConfig,
  type HqMcpConfig,
  type NodeMcpConfig,
  type PermissionMode,
  type PermissionOption,
  type RunTurnResult,
  type StudioEvent,
  type SubagentMcpConfig,
  type TaskMcpConfig,
  type TodoMcpConfig,
  type WidgetMcpConfig,
  type SkillsMcpConfig,
  type UsageMetrics,
} from "@studio/protocol";
import { AccountProfileStore } from "../accounts/profile-store.js";
import type { LoggerBus } from "../logging/bus.js";
import { resolveNodeScopedPath } from "../nodes/paths.js";
import type { SfClient } from "../nodes/sf-client.js";
import {
  buildAgyHubEnv,
  buildAgyMcpServers,
  classifyHubAgyPermission,
  cleanupAgyProfileSharedLinks,
  ensureAgyHubHome,
  ensureAgyProfileSharedLinks,
  getAgyHubBrainRoot,
  getAgyHubHome,
  hasAgyHubAuthToken,
  normalizeAgyOrchestratorConfig,
  readAgyOrchestratorConfig,
  writeAgyOrchestratorConfig,
} from "./hub-env.js";
import {
  buildArtifactRecord,
  buildThinClientPromptBlocks,
  derivePerModelThinkingLevels,
  extractAcpMcpCall,
  extractAgyAccountEmail,
  extractArtifactPathsFromText,
  extractArtifactPathsFromTool,
  extractBackgroundTaskId,
  findConfigOption,
  formatAcpPermissionSummary,
  formatAcpToolOutput,
  isCommandToolName,
  isScheduleToolName,
  isSubagentToolName,
  isVersionAtLeast,
  mergeAgyArtifacts,
  normalizeAvailableCommands,
  normalizeConfigOptions,
  normalizePermissionOptions,
  parseAgyUsageOutput,
  parseElicitationFields,
  pickAcpModeValue,
  resolveAcpToolName,
  shouldStageAgyUpload,
  type StagedAgyAttachment,
} from "./helpers.js";
import {
  createSubagentTranscriptState,
  extractSubagentConversationId,
  isBackgroundSubagentLaunch,
  syncSubagentsFromTranscript,
  type SubagentTranscriptState,
} from "./subagent-tracker.js";
import {
  AcpJsonRpcError,
  createLocalAcpSpawner,
  createSfAcpSpawner,
  JsonRpcAcpConnection,
  type AcpStreamSpawner,
} from "./transport.js";
import {
  AGY_PROBE_ACTIVE_JITTER_MS,
  AGY_PROBE_ACTIVE_TTL_MS,
  AGY_PROBE_INACTIVE_MAX_TTL_MS,
  AGY_PROBE_INACTIVE_MIN_TTL_MS,
  AGY_QUOTA_ACTIVE_JITTER_MS,
  AGY_QUOTA_ACTIVE_TTL_MS,
  AGY_QUOTA_INACTIVE_MAX_TTL_MS,
  AGY_QUOTA_INACTIVE_MIN_TTL_MS,
  AGY_QUOTA_INACTIVE_TTL_MS,
  AGY_STAGGER_EAGER_MAX_MS,
  AGY_STAGGER_EAGER_MIN_MS,
  AGY_STAGGER_SAME_ACCOUNT_MAX_MS,
  AGY_STAGGER_SAME_ACCOUNT_MIN_MS,
  AGY_STAGGER_STALE_MAX_MS,
  AGY_STAGGER_STALE_MIN_MS,
  buildStratifiedJitterUnits,
  clampUnit,
  computeJitteredTtlMs,
  pickRandomDelayMs,
  pickSpreadJitterUnit,
  shuffleInPlace,
} from "./stagger.js";

export {
  AGY_PROBE_ACTIVE_JITTER_MS,
  AGY_PROBE_ACTIVE_TTL_MS,
  AGY_PROBE_INACTIVE_MAX_TTL_MS,
  AGY_PROBE_INACTIVE_MIN_TTL_MS,
  AGY_QUOTA_ACTIVE_JITTER_MS,
  AGY_QUOTA_ACTIVE_TTL_MS,
  AGY_QUOTA_INACTIVE_MAX_TTL_MS,
  AGY_QUOTA_INACTIVE_MIN_TTL_MS,
  AGY_QUOTA_INACTIVE_TTL_MS,
  AGY_STAGGER_EAGER_MAX_MS,
  AGY_STAGGER_EAGER_MIN_MS,
  AGY_STAGGER_STALE_MAX_MS,
  AGY_STAGGER_STALE_MIN_MS,
};

const execFileAsync = promisify(execFile);
const HUB_CACHE_KEY = "__hub__";
const HUB_LOGIN_TIMEOUT_MS = 10 * 60_000;

const PROBE_CACHE_TTL_MS = AGY_PROBE_ACTIVE_TTL_MS;
export const AGY_RECENT_ACCOUNT_WINDOW_MS = 60 * 60_000;
const QUOTA_CACHE_TTL_MS = AGY_QUOTA_ACTIVE_TTL_MS;
const QUOTA_ERROR_CACHE_TTL_MS = 15_000;
// Keep truly idle `agy acp` processes short-lived: an idle `agy acp` holds the
// signed-in account's OAuth token in RAM and will refresh & overwrite the OS
// keyring ~5m before expiry if the user switched accounts externally. Active
// turns and sessions with running background tasks/subagents/timers are never
// swept (`slotHasActiveWork`).
const SESSION_IDLE_TTL_MS = 3 * 60_000;
const IDLE_SWEEP_INTERVAL_MS = 30_000;
const INIT_TIMEOUT_MS = 25_000;
const DEFAULT_ABORT_FORCE_CLOSE_MS = 1_500;
const AUTONOMOUS_SETTLE_IDLE_MS = 3_500;
const SUBAGENT_TRANSCRIPT_POLL_MS = 1_000;
const SUBAGENT_FAST_SYNC_MS = 350;
const RECENT_TEXT_TAIL_MAX_CHARS = 512;
const MAX_STAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const LEGACY_SF_WRITE_LIMIT_BYTES = 4 * 1024 * 1024;
const STAGE_ATTACHMENT_TIMEOUT_MS = 45_000;

const AGY_QUOTA_OR_AUTH_WARNING_RE =
  /⚠[^\n]*(?:quota\s+(?:reached|exceeded|limit)|individual quota|resource_exhausted|not logged in|authentication required|sign in|unauthorized)/i;
const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60_000;
const MAX_QUOTA_COOLDOWN_MS = 14 * 24 * 60 * 60_000;

interface AgyQuotaOrAuthWarningInfo {
  kind: "quota" | "auth";
  message: string;
  resetAfterMs?: number;
}

function parseQuotaResetDurationMs(text: string): number | undefined {
  const m = /resets?\s+in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(text);
  if (!m?.[1]) return undefined;
  let totalMs = 0;
  let matched = false;
  for (const part of m[1].matchAll(/(\d+)\s*([dhms])/gi)) {
    const val = Number(part[1]);
    const unit = (part[2] ?? "").toLowerCase();
    if (!Number.isFinite(val) || val < 0) continue;
    matched = true;
    if (unit === "d") totalMs += val * 86_400_000;
    else if (unit === "h") totalMs += val * 3_600_000;
    else if (unit === "m") totalMs += val * 60_000;
    else if (unit === "s") totalMs += val * 1_000;
  }
  if (!matched || totalMs <= 0) return undefined;
  return Math.min(totalMs, MAX_QUOTA_COOLDOWN_MS);
}

function extractQuotaOrAuthWarning(text: string): AgyQuotaOrAuthWarningInfo | null {
  const match = AGY_QUOTA_OR_AUTH_WARNING_RE.exec(text);
  if (!match) return null;
  const start = match.index;
  const lineEnd = text.indexOf("\n", start);
  const line = (lineEnd === -1 ? text.slice(start) : text.slice(start, lineEnd)).trim();
  if (!line) return null;
  const kind: "quota" | "auth" =
    /not logged in|authentication required|sign in|unauthorized/i.test(line) ? "auth" : "quota";
  const resetAfterMs = kind === "quota" ? parseQuotaResetDurationMs(line) : undefined;
  return {
    kind,
    message: line,
    ...(resetAfterMs !== undefined ? { resetAfterMs } : {}),
  };
}

interface PendingPermissionEntry {
  requestId: string;
  rpcId: number | string;
  turnId: string;
  toolName: string;
  options: PermissionOption[];
  resolve: (result: { optionId: string; allow: boolean; cancelled?: boolean }) => void;
}

interface PendingElicitationEntry {
  requestId: string;
  rpcId: number | string;
  turnId: string;
  elicitation: AgyPendingElicitation;
  resolve: (result: { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }) => void;
}

interface AgySessionSlot {
  sessionId: string;
  nodeId: string;
  hubMode: boolean;
  accountId?: string;
  profileHome?: string;
  allowedMcpServers: Set<string>;
  platform?: string | null;
  projectPath: string;
  absCwd: string;
  binary: string;
  skipPermissions: boolean;
  conn: JsonRpcAcpConnection;
  externalSessionId?: string;
  supportsResume: boolean;
  supportsClose: boolean;
  supportsListSessions: boolean;
  configOptions: AcpConfigOption[];
  availableCommands: AgyAvailableCommand[];
  tasks: Map<string, AgyNativeTask>;
  subagents: Map<string, AgyNativeSubagent>;
  subagentConvIdByKey: Map<string, string>;
  subagentKeyByConvId: Map<string, string>;
  subagentTranscriptState: SubagentTranscriptState | null;
  subagentPollTimer: NodeJS.Timeout | null;
  subagentFastSyncTimer: NodeJS.Timeout | null;
  artifacts: Map<string, AgyNativeArtifact>;
  pendingPermissions: Map<string, PendingPermissionEntry>;
  pendingElicitations: Map<string, PendingElicitationEntry>;
  toolMetaByCallId: Map<string, { name: string; rawTitle?: string; kind?: string; input: unknown; startedAt: number }>;
  accountEmail?: string;
  authGeneration: number;
  recycleWhenIdle: boolean;
  activeTurn: {
    turnId: string;
    emit: (ev: StudioEvent) => void;
    aborted: boolean;
    recentTextTail: string;
    hitQuotaOrAuthWarning: boolean;
    quotaOrAuthWarning: AgyQuotaOrAuthWarningInfo | null;
  } | null;
  autonomousWakeupActive: boolean;
  autonomousOpenTools: Set<string>;
  autonomousSettleTimer: NodeJS.Timeout | null;
  lastContextUsedTokens?: number;
  lastContextWindowTokens?: number;
  lastActivityAt: number;
}

export interface AgyRuntimeManagerCallbacks {
  onRuntimeUpdated?: (sessionId: string, state: AgySessionRuntimeState) => void;
  onSessionTitleUpdated?: (sessionId: string, title: string) => void;
  onAutonomousEvent?: (sessionId: string, event: StudioEvent) => void;
  onAutonomousSettled?: (sessionId: string) => void;
  /** Optional hook to re-hydrate persisted session artifacts when respawning a cold ACP slot. */
  getPersistedArtifacts?: (sessionId: string) => AgyNativeArtifact[];
}

export interface AgyRuntimeManagerOptions {
  sfClient?: SfClient;
  loggerBus?: LoggerBus;
  getNodeBinary?: (nodeId: string) => string | undefined;
  /** Run `agy acp` centrally on the Hub through the Egress Proxy + studio_node MCP. */
  hubMode?: boolean;
  /** Isolated HOME directory for Hub-hosted `agy` auth/settings/brain. */
  agyHome?: string;
  /** Optional override for Hub `agy` binary path (used in tests). */
  hubBinaryPathOverride?: string;
  /** Fail-closed Egress Proxy getter for Hub-hosted `agy` processes. */
  getEgressProxy?: () => { url: string; required: boolean };
  /** Optional path to persist AGY probe/quota/email cache across server restarts. */
  cacheFilePath?: string;
  /** Optional lookup for recently active Hub AGY account IDs (used for 5m vs 1h quota TTL). */
  getRecentAccountIds?: (sinceMs: number) => Iterable<string>;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Optional PRNG override for deterministic jitter/shuffle tests. */
  random?: () => number;
  /** Optional cancellable sleep override for deterministic stagger tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Optional overrides for testing without a live sf hub. */
  spawner?: AcpStreamSpawner;
  resolveNodeAbsCwd?: (nodeId: string, projectPath: string) => Promise<string>;
  execVersionCheck?: (nodeId: string, binary: string) => Promise<{ installed: boolean; version?: string; binaryPath?: string; error?: string }>;
  execQuotaCheck?: (nodeId: string, binary: string) => Promise<{ exitCode: number; output: string }>;
  isNodeOnline?: (nodeId: string) => Promise<{ online: boolean; platform?: string | null }>;
  stageAttachmentFile?: (params: {
    nodeId: string;
    path: string;
    contentBase64: string;
    signal?: AbortSignal;
  }) => Promise<{ ok: boolean; absPath?: string; error?: string }>;
  /** Delay before force-closing an ACP child that ignores `session/cancel` after abort. */
  abortForceCloseMs?: number;
  callbacks?: AgyRuntimeManagerCallbacks;
}

export interface AgyRunTurnParams {
  sessionId: string;
  turnId: string;
  nodeId: string;
  projectPath: string;
  /** Optional Hub AGY account profile ID (defaults to the active default account). */
  accountId?: string;
  /** Empty per-session Hub scratch dir used as cwd when running in Hub mode. */
  workDir?: string;
  systemPrompt?: string;
  nodeMcp?: NodeMcpConfig;
  taskMcp?: TaskMcpConfig;
  conversationsMcp?: ConversationsMcpConfig;
  subagentMcp?: SubagentMcpConfig;
  todoMcp?: TodoMcpConfig;
  widgetMcp?: WidgetMcpConfig;
  skillsMcp?: SkillsMcpConfig;
  hqMcp?: HqMcpConfig;
  extMcp?: ExtMcpTurnConfig;
  prompt: string;
  model: string;
  thinkingLevel?: string;
  permissionMode: PermissionMode;
  externalSessionId?: string;
  attachedContext?: AttachedContext[];
  onExternalSessionId?: (externalSessionId: string) => void;
  emit: (event: StudioEvent) => void;
  signal: AbortSignal;
}

function isAuthRequiredError(err: unknown): boolean {
  if (err instanceof AcpJsonRpcError && err.code === -32000) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /authentication required|not authenticated|not logged in|sign in|login required|-32000/i.test(msg);
}

function isQuotaExhaustedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /individual quota reached|quota\s+(?:reached|exceeded|limit)|resource_exhausted|\bhttp\s*429\b|\bcode\s*429\b/i.test(msg);
}

function modelIdSignature(models: Array<{ id?: string; value?: string }>): string {
  return models
    .map((m) => (typeof m.id === "string" ? m.id : typeof m.value === "string" ? m.value : ""))
    .filter(Boolean)
    .sort()
    .join(",");
}

export class AgyAcpRuntimeManager {
  private readonly sfClient?: SfClient;
  private readonly loggerBus?: LoggerBus;
  private readonly getNodeBinary?: (nodeId: string) => string | undefined;
  private readonly hubMode: boolean;
  private readonly agyHome: string;
  private readonly profileStore: AccountProfileStore;
  private readonly hubBinaryPathOverride?: string;
  private readonly getEgressProxy?: () => { url: string; required: boolean };
  private readonly cacheFilePath?: string;
  private readonly getRecentAccountIds?: (sinceMs: number) => Iterable<string>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly customSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly accountLastUsedAt = new Map<string, number>();
  private readonly spawner?: AcpStreamSpawner;
  private readonly customResolveAbsCwd?: AgyRuntimeManagerOptions["resolveNodeAbsCwd"];
  private readonly customExecVersionCheck?: AgyRuntimeManagerOptions["execVersionCheck"];
  private readonly customExecQuotaCheck?: AgyRuntimeManagerOptions["execQuotaCheck"];
  private readonly customIsNodeOnline?: AgyRuntimeManagerOptions["isNodeOnline"];
  private readonly customStageAttachmentFile?: AgyRuntimeManagerOptions["stageAttachmentFile"];
  private readonly abortForceCloseMs: number;
  private callbacks: AgyRuntimeManagerCallbacks;

  private readonly slots = new Map<string, AgySessionSlot>();
  /** Durable per-session artifact cache surviving idle slot sweeps & account-switch recycles. */
  private readonly sessionArtifacts = new Map<string, Map<string, AgyNativeArtifact>>();
  private readonly absCwdCache = new Map<string, string>();
  private readonly probeCache = new Map<
    string,
    { expiresAt: number; status: AgyNodeStatus; jitterUnit?: number }
  >();
  private readonly probeInFlight = new Map<string, Promise<AgyNodeStatus>>();
  private readonly quotaCache = new Map<
    string,
    { expiresAt: number; quota: AgyNodeQuota; jitterUnit?: number }
  >();
  private readonly quotaInFlight = new Map<string, Promise<AgyNodeQuota>>();
  private readonly bgRefreshQueue = new Map<
    string,
    {
      kind: "quota" | "probe";
      accountId: string;
      force: boolean;
      priority: "uncached" | "force" | "stale";
      enqueuedAt: number;
    }
  >();
  private bgRefreshWorkerPromise: Promise<void> | null = null;
  private bgRefreshActiveKey: string | null = null;
  private bgRefreshAbortController: AbortController | null = null;
  private lastHubOutboundCompletedAt = 0;
  private lastHubOutboundAccountId: string | null = null;
  private disposed = false;
  /** Absolute `agy` path discovered on a node (no override set), per node. */
  private readonly discoveredBinary = new Map<string, string>();
  /** Login-shell PATH discovered on a POSIX node so `agy acp` and its MCP servers find `npx`/`node`. */
  private readonly discoveredPath = new Map<string, string>();
  /** Signed-in Antigravity account email discovered via `agy --log-file`, per node. */
  private readonly discoveredEmail = new Map<string, string>();
  /** Monotonic epoch per node; bumped whenever slots should be recycled (account switch / refresh / quota exhaustion). */
  private readonly nodeAuthGeneration = new Map<string, number>();
  /** Runtime cooldown timestamp (epoch ms) when an account/node hits quota exhaustion mid-turn. */
  private readonly accountQuotaCooldownUntil = new Map<string, number>();
  private readonly idleSweepTimer: NodeJS.Timeout;

  // Hub centralized OAuth login state (`agy login --no-browser`)
  private hubLoginState: AgyHubLoginState = { status: "idle" };
  private activeHubLoginChild: ChildProcess | null = null;
  private activeHubLoginTimer: NodeJS.Timeout | null = null;
  private activeHubLoginDone: Promise<{ exitCode: number | null; output: string }> | null = null;
  private activeHubLoginAccountId: string | null = null;
  private activeHubLoginLabel?: string;
  private activeHubLoginIsNew = false;
  private orchestratorUpdateQueue: Promise<unknown> = Promise.resolve();

  constructor(opts: AgyRuntimeManagerOptions = {}) {
    this.sfClient = opts.sfClient;
    this.loggerBus = opts.loggerBus;
    this.getNodeBinary = opts.getNodeBinary;
    this.hubMode = Boolean(opts.hubMode);
    this.agyHome = getAgyHubHome(opts.agyHome);
    const agyBaseParent = path.dirname(path.resolve(this.agyHome));
    this.profileStore = new AccountProfileStore({
      baseHome: this.agyHome,
      profilesRoot: path.join(agyBaseParent, "agy-profiles"),
      registryPath: path.join(agyBaseParent, "agy-accounts.json"),
      detectLegacyAuth: hasAgyHubAuthToken,
      ensureProfileLinks: ensureAgyProfileSharedLinks,
      cleanupProfileLinks: cleanupAgyProfileSharedLinks,
    });
    this.hubBinaryPathOverride = opts.hubBinaryPathOverride;
    this.getEgressProxy = opts.getEgressProxy;
    this.cacheFilePath = opts.cacheFilePath;
    this.getRecentAccountIds = opts.getRecentAccountIds;
    this.now = opts.now ?? (() => Date.now());
    this.random = opts.random ?? Math.random;
    this.customSleep = opts.sleep;
    this.spawner =
      opts.spawner ??
      (this.hubMode
        ? createLocalAcpSpawner()
        : opts.sfClient
          ? createSfAcpSpawner(opts.sfClient)
          : undefined);
    this.customResolveAbsCwd = opts.resolveNodeAbsCwd;
    this.customExecVersionCheck = opts.execVersionCheck;
    this.customExecQuotaCheck = opts.execQuotaCheck;
    this.customIsNodeOnline = opts.isNodeOnline;
    this.customStageAttachmentFile = opts.stageAttachmentFile;
    this.abortForceCloseMs =
      typeof opts.abortForceCloseMs === "number" && Number.isFinite(opts.abortForceCloseMs)
        ? Math.max(50, Math.round(opts.abortForceCloseMs))
        : DEFAULT_ABORT_FORCE_CLOSE_MS;
    this.callbacks = opts.callbacks ?? {};

    this.loadPersistentCache();

    this.idleSweepTimer = setInterval(() => {
      this.sweepIdleSlots();
    }, IDLE_SWEEP_INTERVAL_MS);
    this.idleSweepTimer.unref?.();
  }

  isHubMode(): boolean {
    return this.hubMode;
  }

  getHubHome(): string {
    return this.agyHome;
  }

  getHubLoginState(): AgyHubLoginState {
    return { ...this.hubLoginState };
  }

  getHubOrchestratorConfig(): AgyOrchestratorConfig {
    return readAgyOrchestratorConfig(this.agyHome);
  }

  private ensureSyncedHubProfileHome(profileHome: string): string {
    return ensureAgyHubHome(profileHome, {
      orchestrator: this.getHubOrchestratorConfig(),
    });
  }

  async setHubOrchestratorConfig(
    patch: AgyOrchestratorUpdateBody,
  ): Promise<{ orchestrator: AgyOrchestratorConfig; status: AgyNodeStatus }> {
    if (!this.hubMode) {
      throw new Error("Orchestrator configuration is only available in Hub mode.");
    }

    const run = async (): Promise<{ orchestrator: AgyOrchestratorConfig; status: AgyNodeStatus }> => {
      const current = this.getHubOrchestratorConfig();
      const next = normalizeAgyOrchestratorConfig({
        planner: patch.planner !== undefined ? patch.planner : current.planner,
        executor: patch.executor !== undefined ? patch.executor : current.executor,
      });

      const changed = next.planner !== current.planner || next.executor !== current.executor;

      if (changed) {
        // Write to base Hub home and sync across every registered AGY account profile.
        writeAgyOrchestratorConfig(this.agyHome, next);
        const homes = new Set<string>([path.resolve(this.agyHome)]);
        const accountKeys = new Set<string>();
        for (const acc of this.profileStore.listAccounts()) {
          accountKeys.add(`${HUB_CACHE_KEY}:${acc.id}`);
          const profileHome = path.resolve(this.profileStore.getProfileHome(acc.id));
          if (homes.has(profileHome)) continue;
          homes.add(profileHome);
          if (fs.existsSync(profileHome)) {
            writeAgyOrchestratorConfig(profileHome, next);
          }
        }

        // Update cached statuses in place so UI reflects the new config immediately.
        for (const [key, entry] of this.probeCache) {
          if (!key.startsWith(`${HUB_CACHE_KEY}:`)) continue;
          entry.status = {
            ...entry.status,
            orchestrator: next,
          };
        }
        this.persistCache();

        // Recycle idle ACP slots (and defer busy ones) so `agy acp` reloads settings.json.
        for (const slot of this.slots.values()) {
          if (slot.accountId) accountKeys.add(`${HUB_CACHE_KEY}:${slot.accountId}`);
        }
        if (accountKeys.size === 0) {
          accountKeys.add(`${HUB_CACHE_KEY}:${this.profileStore.getDefaultAccountId() ?? "default"}`);
        }
        await Promise.all(
          [...accountKeys].map((key) => this.recycleNodeSlots(key, "orchestrator_config_changed")),
        );
      }

      const latest = this.getHubOrchestratorConfig();
      const defaultAccountId = this.profileStore.getDefaultAccountId() ?? "default";
      const cached = this.probeCache.get(`${HUB_CACHE_KEY}:${defaultAccountId}`)?.status;
      const status = cached
        ? this.attachHubAccountMetadata({ ...cached, orchestrator: latest }, HUB_CACHE_KEY, defaultAccountId)
        : await this.probeHub(false);
      return { orchestrator: latest, status };
    };

    const nextTask = this.orchestratorUpdateQueue.then(run, run);
    this.orchestratorUpdateQueue = nextTask.then(
      () => undefined,
      () => undefined,
    );
    return nextTask;
  }

  private hubCacheKey(accountId?: string | null): string {
    const resolved = this.profileStore.resolveAccountId(accountId);
    return `${HUB_CACHE_KEY}:${resolved}`;
  }

  private extractAccountIdFromCacheKey(key: string): string {
    if (key.startsWith(`${HUB_CACHE_KEY}:`)) {
      return key.slice(HUB_CACHE_KEY.length + 1) || "default";
    }
    return this.profileStore.getDefaultAccountId() ?? "default";
  }

  private cacheKeyFor(nodeId: string, accountId?: string | null): string {
    if (!this.hubMode) return nodeId;
    if (accountId) return this.hubCacheKey(accountId);
    if (nodeId.startsWith(`${HUB_CACHE_KEY}:`)) return nodeId;
    return this.hubCacheKey(this.profileStore.getDefaultAccountId());
  }

  private resolveHubBinary(): string | undefined {
    if (this.hubBinaryPathOverride?.trim()) return this.hubBinaryPathOverride.trim();
    const found = findBinary("agy");
    if (found) return found;
    return this.spawner && this.hubMode && !this.sfClient ? "agy" : undefined;
  }

  private async prepareHubExecEnv(
    accountId?: string | null,
  ): Promise<{ accountId: string; agyHome: string; env: Record<string, string> }> {
    const proxyCfg = this.getEgressProxy?.();
    if (proxyCfg) {
      await assertEgressProxyReady({
        proxyUrl: proxyCfg.url,
        required: proxyCfg.required,
      });
    }
    const resolvedId = accountId?.trim()
      ? accountId.trim()
      : this.profileStore.resolveAccountId(null);
    const profileHome = this.profileStore.prepareProfileHome(resolvedId);
    const agyHome = this.ensureSyncedHubProfileHome(profileHome);
    const proxyEnv = buildEgressProxyEnv(proxyCfg?.url);
    return { accountId: resolvedId, agyHome, env: buildAgyHubEnv(agyHome, proxyEnv) };
  }

  private buildHubAccountSummaries(): AgyAccountSummary[] {
    if (!this.hubMode) return [];
    const accounts = this.profileStore.listAccounts();
    const defaultId = this.profileStore.getDefaultAccountId();
    return accounts.map((rec) => {
      const key = `${HUB_CACHE_KEY}:${rec.id}`;
      const probe = this.probeCache.get(key)?.status;
      const quota = this.quotaCache.get(key)?.quota ?? null;
      const email = this.discoveredEmail.get(key) ?? probe?.accountEmail ?? quota?.accountEmail ?? rec.email;
      const tier = probe?.tier ?? quota?.tier ?? (rec.tier ? { name: rec.tier } : undefined);
      const models = [...(probe?.models ?? [])];
      const ordered = this.orderModels?.(models.map(m => m.id));
      if (ordered) {
        const rank = new Map(ordered.order.map((id, idx) => [id, idx]));
        models.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
      }
      return {
        id: rec.id,
        ...(rec.label ? { label: rec.label } : {}),
        ...(email ? { email } : {}),
        ...(tier ? { tier } : {}),
        authenticated: probe ? probe.authenticated : hasAgyHubAuthToken(this.profileStore.getProfileHome(rec.id)),
        isDefault: rec.id === defaultId,
        models,
        defaultModel: ordered ? ordered.first : probe?.defaultModel,
        thinkingLevels: probe?.thinkingLevels ?? [],
        ...(probe?.defaultThinkingLevel ? { defaultThinkingLevel: probe.defaultThinkingLevel } : {}),
        quota,
        ...(probe?.fetchedAt ? { fetchedAt: probe.fetchedAt } : {}),
        ...(probe?.error ? { error: probe.error } : {}),
      };
    });
  }

  private attachHubAccountMetadata(
    status: AgyNodeStatus,
    nodeId: string,
    accountId: string,
  ): AgyNodeStatus {
    if (!this.hubMode) return status;
    const defaultAccountId = this.profileStore.getDefaultAccountId() ?? undefined;
    const accounts = this.buildHubAccountSummaries();
    const orchestrator = this.getHubOrchestratorConfig();
    return {
      ...status,
      nodeId,
      accountId,
      ...(this.orderModels ? {
        defaultModel: this.orderModels(status.models.map(m => m.id)).first,
      } : {}),
      ...(defaultAccountId ? { defaultAccountId } : {}),
      accounts,
      orchestrator,
    };
  }

  private loadPersistentCache(): void {
    if (!this.cacheFilePath) return;
    try {
      if (!fs.existsSync(this.cacheFilePath)) return;
      const raw = fs.readFileSync(this.cacheFilePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object") return;
      const nodes = (parsed as { nodes?: unknown }).nodes;
      if (!nodes || typeof nodes !== "object" || Array.isArray(nodes)) return;

      const missingProbeKeys: string[] = [];
      const missingQuotaKeys: string[] = [];

      for (const [rawNodeId, rawEntry] of Object.entries(nodes as Record<string, unknown>)) {
        if (!rawEntry || typeof rawEntry !== "object") continue;
        // Migrate legacy single-account "__hub__" cache entry to "__hub__:default"
        const nodeId = rawNodeId === HUB_CACHE_KEY ? `${HUB_CACHE_KEY}:default` : rawNodeId;
        const entry = rawEntry as {
          status?: unknown;
          quota?: unknown;
          accountEmail?: unknown;
          probeJitterUnit?: unknown;
          quotaJitterUnit?: unknown;
        };
        const probeJitterUnit =
          typeof entry.probeJitterUnit === "number" && Number.isFinite(entry.probeJitterUnit)
            ? clampUnit(entry.probeJitterUnit)
            : undefined;
        const quotaJitterUnit =
          typeof entry.quotaJitterUnit === "number" && Number.isFinite(entry.quotaJitterUnit)
            ? clampUnit(entry.quotaJitterUnit)
            : undefined;

        let parsedStatus: AgyNodeStatus | undefined;
        if (entry.status !== undefined) {
          const res = AgyNodeStatusSchema.safeParse(entry.status);
          if (res.success && res.data.installed && res.data.authenticated) {
            parsedStatus = res.data;
            this.probeCache.set(nodeId, {
              expiresAt: res.data.fetchedAt + PROBE_CACHE_TTL_MS,
              status: res.data,
              ...(probeJitterUnit !== undefined ? { jitterUnit: probeJitterUnit } : {}),
            });
            if (this.hubMode && nodeId.startsWith(`${HUB_CACHE_KEY}:`) && probeJitterUnit === undefined) {
              missingProbeKeys.push(nodeId);
            }
          }
        }

        let parsedQuota: AgyNodeQuota | undefined;
        if (entry.quota !== undefined) {
          const res = AgyNodeQuotaSchema.safeParse(entry.quota);
          if (res.success && res.data.available) {
            parsedQuota = res.data;
            this.quotaCache.set(nodeId, {
              expiresAt: res.data.fetchedAt + QUOTA_CACHE_TTL_MS,
              quota: res.data,
              ...(quotaJitterUnit !== undefined ? { jitterUnit: quotaJitterUnit } : {}),
            });
            if (this.hubMode && nodeId.startsWith(`${HUB_CACHE_KEY}:`) && quotaJitterUnit === undefined) {
              missingQuotaKeys.push(nodeId);
            }
          }
        }

        const email =
          typeof entry.accountEmail === "string" && entry.accountEmail.trim()
            ? entry.accountEmail.trim()
            : (parsedQuota?.accountEmail ?? parsedStatus?.accountEmail);
        if (email) {
          this.discoveredEmail.set(nodeId, email);
          if (parsedStatus && !parsedStatus.accountEmail) {
            parsedStatus.accountEmail = email;
          }
        }
      }

      let desynced = false;
      if (this.hubMode && missingProbeKeys.length > 0) {
        const units = buildStratifiedJitterUnits(missingProbeKeys.length, this.random);
        for (let i = 0; i < missingProbeKeys.length; i += 1) {
          const key = missingProbeKeys[i]!;
          const unit = units[i]!;
          const entry = this.probeCache.get(key);
          if (entry) {
            entry.jitterUnit = unit;
            entry.expiresAt =
              entry.status.fetchedAt +
              computeJitteredTtlMs(
                AGY_PROBE_INACTIVE_MIN_TTL_MS,
                AGY_PROBE_INACTIVE_MAX_TTL_MS,
                unit,
              );
            desynced = true;
          }
        }
      }
      if (this.hubMode && missingQuotaKeys.length > 0) {
        const units = buildStratifiedJitterUnits(missingQuotaKeys.length, this.random);
        for (let i = 0; i < missingQuotaKeys.length; i += 1) {
          const key = missingQuotaKeys[i]!;
          const unit = units[i]!;
          const entry = this.quotaCache.get(key);
          if (entry) {
            entry.jitterUnit = unit;
            entry.expiresAt =
              entry.quota.fetchedAt +
              computeJitteredTtlMs(
                AGY_QUOTA_INACTIVE_MIN_TTL_MS,
                AGY_QUOTA_INACTIVE_MAX_TTL_MS,
                unit,
              );
            desynced = true;
          }
        }
      }
      if (desynced) {
        this.persistCache();
      }
    } catch (err) {
      this.loggerBus?.warn(
        "agent",
        "agy.cache_load_failed",
        `Failed to load persistent AGY cache from ${this.cacheFilePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private persistCache(): void {
    if (!this.cacheFilePath) return;
    try {
      const nodeIds = new Set<string>([
        ...this.probeCache.keys(),
        ...this.quotaCache.keys(),
        ...this.discoveredEmail.keys(),
      ]);
      const nodes: Record<
        string,
        {
          status?: AgyNodeStatus;
          quota?: AgyNodeQuota;
          accountEmail?: string;
          probeJitterUnit?: number;
          quotaJitterUnit?: number;
        }
      > = {};
      for (const nodeId of nodeIds) {
        const probeEntry = this.probeCache.get(nodeId);
        const probe = probeEntry?.status;
        const status = probe?.installed && probe?.authenticated ? probe : undefined;
        const quotaCached = this.quotaCache.get(nodeId);
        const quotaEntry = quotaCached?.quota;
        const quota = quotaEntry?.available ? quotaEntry : undefined;
        const accountEmail = this.discoveredEmail.get(nodeId);
        if (!status && !quota && !accountEmail) continue;
        nodes[nodeId] = {
          ...(status ? { status } : {}),
          ...(status && typeof probeEntry?.jitterUnit === "number" && Number.isFinite(probeEntry.jitterUnit)
            ? { probeJitterUnit: clampUnit(probeEntry.jitterUnit) }
            : {}),
          ...(quota ? { quota } : {}),
          ...(quota && typeof quotaCached?.jitterUnit === "number" && Number.isFinite(quotaCached.jitterUnit)
            ? { quotaJitterUnit: clampUnit(quotaCached.jitterUnit) }
            : {}),
          ...(accountEmail ? { accountEmail } : {}),
        };
      }

      fs.mkdirSync(path.dirname(this.cacheFilePath), { recursive: true });
      const tmpPath = `${this.cacheFilePath}.tmp-${process.pid}`;
      fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, nodes }), "utf8");
      fs.renameSync(tmpPath, this.cacheFilePath);
    } catch (err) {
      this.loggerBus?.warn(
        "agent",
        "agy.cache_persist_failed",
        `Failed to persist AGY cache to ${this.cacheFilePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  setCallbacks(callbacks: AgyRuntimeManagerCallbacks): void {
    this.callbacks = callbacks;
  }

  getRuntimeState(sessionId: string): AgySessionRuntimeState | null {
    const slot = this.slots.get(sessionId);
    if (!slot) return null;
    return this.buildRuntimeSnapshot(slot);
  }

  hasActiveBackgroundWork(sessionId: string): boolean {
    const slot = this.slots.get(sessionId);
    if (!slot) return false;
    return this.slotHasActiveWork(slot);
  }

  private slotHasActiveWork(slot: AgySessionSlot): boolean {
    if (slot.activeTurn !== null) return true;
    if (slot.autonomousWakeupActive) return true;
    if (slot.pendingPermissions.size > 0 || slot.pendingElicitations.size > 0) return true;
    for (const t of slot.tasks.values()) {
      if (t.status === "running") return true;
    }
    for (const s of slot.subagents.values()) {
      if (s.status === "running") return true;
    }
    return false;
  }

  private orderModels?: (live: string[]) => { order: string[]; first?: string };

  bindAccountOrder(onChange: (head?: string) => void, orderModels: NonNullable<AgyAcpRuntimeManager["orderModels"]>) {
    this.orderModels = orderModels;
    this.profileStore.onOrderChange = onChange;
    return {
      ids: () => this.profileStore.listAccounts().map(a => a.id),
      current: () => this.profileStore.getDefaultAccountId(),
      select: (id: string) => this.profileStore.setDefaultAccount(id, false),
    };
  }

  getDefaultHubAccountId(): string | undefined {
    return this.profileStore.getDefaultAccountId() ?? undefined;
  }

  getCachedDefaultModel(nodeId?: string | null, accountId?: string | null): string | undefined {
    const key = this.hubMode
      ? this.hubCacheKey(accountId)
      : nodeId?.trim() || HUB_CACHE_KEY;
    const status = this.probeCache.get(key)?.status;
    return status?.defaultModel ?? status?.models[0]?.id;
  }

  getCachedHubModelsSnapshot(): {
    defaultAccountId?: string;
    accounts: AgyAccountSummary[];
  } {
    if (!this.hubMode) return { accounts: [] };
    return {
      defaultAccountId: this.profileStore.getDefaultAccountId() ?? undefined,
      accounts: this.buildHubAccountSummaries(),
    };
  }

  async getHubModelCatalog(opts?: {
    refresh?: boolean;
    accountId?: string;
  }): Promise<{
    defaultAccountId?: string;
    accounts: AgyAccountSummary[];
  }> {
    if (!this.hubMode) return { accounts: [] };
    const snap = this.getCachedHubModelsSnapshot();
    const explicitAccountId = opts?.accountId?.trim() || undefined;
    const needsProbe = explicitAccountId
      ? Boolean(opts?.refresh) ||
        Boolean(
          snap.accounts.find((a) => a.id === explicitAccountId && a.authenticated && a.models.length === 0),
        )
      : Boolean(opts?.refresh) ||
        snap.accounts.some((a) => a.authenticated && a.models.length === 0);
    if (needsProbe) {
      await this.probeHub(Boolean(opts?.refresh), explicitAccountId).catch(() => null);
    }
    return this.getCachedHubModelsSnapshot();
  }

  resolveHubAccountId(accountId?: string | null): string {
    return this.profileStore.resolveAccountId(accountId);
  }

  getHubAccountQuotaCooldownUntil(accountId?: string | null): number | undefined {
    if (!this.hubMode) return undefined;
    const key = this.hubCacheKey(accountId);
    const until = this.accountQuotaCooldownUntil.get(key);
    if (!until) return undefined;
    if (until <= Date.now()) {
      this.accountQuotaCooldownUntil.delete(key);
      return undefined;
    }
    return until;
  }

  private getNodeAuthGeneration(nodeId: string): number {
    return this.nodeAuthGeneration.get(this.cacheKeyFor(nodeId)) ?? 0;
  }

  /**
   * Close all idle ACP session processes on a node (or for a specific Hub account profile)
   * and mark any active slots to close as soon as their current turn/background work settles.
   */
  async recycleNodeSlots(nodeId: string, reason: string): Promise<number> {
    const key = this.cacheKeyFor(nodeId);
    const targetHubAccountId = this.hubMode ? this.extractAccountIdFromCacheKey(key) : undefined;
    const nextGen = this.getNodeAuthGeneration(key) + 1;
    this.nodeAuthGeneration.set(key, nextGen);

    const idleSessionIds: string[] = [];
    let markedBusy = 0;
    for (const [sessionId, slot] of this.slots) {
      if (!this.hubMode && slot.nodeId !== nodeId) continue;
      if (this.hubMode && targetHubAccountId && slot.accountId && slot.accountId !== targetHubAccountId) {
        continue;
      }
      if (this.slotHasActiveWork(slot)) {
        slot.recycleWhenIdle = true;
        markedBusy += 1;
      } else {
        idleSessionIds.push(sessionId);
      }
    }

    if (idleSessionIds.length > 0) {
      await Promise.all(idleSessionIds.map((sid) => this.closeSession(sid)));
    }

    if (idleSessionIds.length > 0 || markedBusy > 0) {
      this.loggerBus?.info(
        "agent",
        "agy.slots_recycled",
        `Recycled Antigravity ACP slots on node ${nodeId} (reason=${reason}, closed=${idleSessionIds.length}, deferred=${markedBusy})`,
        { data: { nodeId, reason, closed: idleSessionIds.length, deferred: markedBusy, generation: nextGen } },
      );
    }

    return idleSessionIds.length;
  }

  forgetSession(sessionId: string): void {
    this.sessionArtifacts.delete(sessionId);
  }

  private getOrCreateSessionArtifacts(sessionId: string): Map<string, AgyNativeArtifact> {
    let map = this.sessionArtifacts.get(sessionId);
    if (!map) {
      map = new Map();
      this.sessionArtifacts.set(sessionId, map);
    }
    return map;
  }

  private recordSlotArtifacts(
    slot: AgySessionSlot,
    filePaths: string[],
    now: number,
    strictOpts?: { strictBrainSessionId?: string },
  ): boolean {
    if (filePaths.length === 0) return false;
    const durableMap = this.getOrCreateSessionArtifacts(slot.sessionId);
    let changed = false;
    for (const p of filePaths) {
      const art = buildArtifactRecord(p, now, strictOpts);
      if (!art) continue;
      const existing = slot.artifacts.get(art.id);
      if (!existing || existing.kind !== art.kind || existing.path !== art.path) {
        changed = true;
      }
      slot.artifacts.set(art.id, art);
      durableMap.set(art.id, art);
    }
    return changed;
  }

  private buildRuntimeSnapshot(slot: AgySessionSlot): AgySessionRuntimeState {
    const connected = !slot.conn.isClosed;
    const activeConfigOptions = connected ? slot.configOptions : [];
    const modelOpt = findConfigOption(activeConfigOptions, "model", ["model"]);
    const thoughtOpt = findConfigOption(activeConfigOptions, "thought_level", [
      "thought_level",
      "thinking_level",
      "reasoning",
      "effort",
    ]);
    const modeOpt = findConfigOption(activeConfigOptions, "mode", ["mode", "permission_mode"]);

    return {
      sessionId: slot.sessionId,
      nodeId: slot.nodeId,
      connected,
      externalSessionId: slot.externalSessionId,
      activeModel: typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : undefined,
      activeThinkingLevel:
        typeof thoughtOpt?.currentValue === "string" ? thoughtOpt.currentValue : undefined,
      activeMode: typeof modeOpt?.currentValue === "string" ? modeOpt.currentValue : undefined,
      configOptions: activeConfigOptions,
      availableCommands: connected ? slot.availableCommands : [],
      tasks: [...slot.tasks.values()].sort((a, b) => b.startedAt - a.startedAt),
      subagents: [...slot.subagents.values()].sort((a, b) => b.startedAt - a.startedAt),
      artifacts: [...slot.artifacts.values()].sort((a, b) => b.updatedAt - a.updatedAt),
      pendingElicitations: [...slot.pendingElicitations.values()].map((e) => e.elicitation),
      autonomousWakeupActive: slot.autonomousWakeupActive,
      updatedAt: Date.now(),
    };
  }

  private emitRuntimeState(slot: AgySessionSlot): void {
    this.callbacks.onRuntimeUpdated?.(slot.sessionId, this.buildRuntimeSnapshot(slot));
  }

  private resolveBinaryForNode(nodeId: string): string {
    return this.getNodeBinary?.(nodeId)?.trim() || this.discoveredBinary.get(nodeId) || "agy";
  }

  /**
   * Resolve `agy` for a node, discovering it once when no per-node override is set.
   * `sf exec` inherits the agent's non-login PATH (on macOS usually just
   * /usr/bin:/bin:/usr/sbin:/sbin), so a bare `agy` miss must fall back to a login
   * shell or the usual user install dirs before we declare the CLI missing.
   */
  private async ensureBinaryResolved(nodeId: string, platform?: string | null): Promise<string> {
    const override = this.getNodeBinary?.(nodeId)?.trim();
    if (override) {
      if (this.sfClient?.isConfigured() && !this.customExecVersionCheck && !this.discoveredPath.has(nodeId)) {
        await this.checkAgyVersionOnNode(nodeId, override, platform);
      }
      return override;
    }
    const cached = this.discoveredBinary.get(nodeId);
    if (cached && (this.discoveredPath.has(nodeId) || !this.sfClient?.isConfigured() || this.customExecVersionCheck || /^win/i.test(platform?.trim() || ""))) {
      return cached;
    }
    const info = await this.checkAgyVersionOnNode(nodeId, "agy", platform);
    return info.installed && info.binaryPath ? info.binaryPath : "agy";
  }

  private async checkNodeOnline(nodeId: string): Promise<{ online: boolean; platform?: string | null }> {
    if (this.hubMode) {
      return { online: true, platform: process.platform };
    }
    if (this.customIsNodeOnline) {
      return this.customIsNodeOnline(nodeId);
    }
    if (!this.sfClient?.isConfigured()) {
      return { online: false };
    }
    const node = await this.sfClient.getNode(nodeId).catch(() => null);
    if (!node) return { online: false };
    return { online: Boolean(node.online), platform: node.platform ?? node.os ?? null };
  }

  async resolveNodeAbsCwd(
    nodeId: string,
    projectPath: string,
    platform?: string | null,
  ): Promise<string> {
    if (this.customResolveAbsCwd) {
      return this.customResolveAbsCwd(nodeId, projectPath);
    }
    const cacheKey = `${nodeId}::${projectPath}`;
    const cached = this.absCwdCache.get(cacheKey);
    if (cached) return cached;

    if (!this.sfClient?.isConfigured()) {
      throw new Error("sfClient is not configured.");
    }
    const isWindows = /^win/i.test(platform?.trim() || "");
    const cmd = isWindows ? "(Get-Location).Path" : "pwd";
    const res = await this.sfClient.exec(nodeId, cmd, projectPath, 12_000);
    const resolved = res.output.replace(/\r/g, "").trim().split("\n").pop()?.trim() ?? "";
    if (res.exitCode !== 0 || !resolved) {
      throw new Error(
        `Failed to resolve absolute working directory on node ${nodeId}: ${res.output.trim() || `exit ${res.exitCode}`}`,
      );
    }
    this.absCwdCache.set(cacheKey, resolved);
    return resolved;
  }

  private async checkAgyVersionOnNode(
    nodeId: string,
    binary: string,
    platform?: string | null,
  ): Promise<{ installed: boolean; version?: string; binaryPath?: string; error?: string }> {
    if (this.customExecVersionCheck) {
      return this.customExecVersionCheck(nodeId, binary);
    }
    if (this.hubMode) {
      const bin = this.resolveHubBinary();
      if (!bin) {
        return {
          installed: false,
          error: "Binary `agy` not found in PATH on Hub server.",
        };
      }
      const version =
        this.hubBinaryPathOverride && !fs.existsSync(bin)
          ? undefined
          : await getBinaryVersion(bin, this.getEgressProxy);
      this.discoveredBinary.set(HUB_CACHE_KEY, bin);
      return { installed: true, version, binaryPath: bin };
    }
    if (!this.sfClient?.isConfigured()) {
      return { installed: false, error: "ssh-fleet is not configured." };
    }
    try {
      const isWindows = /^win/i.test(platform?.trim() || "");
      const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
      const quotedBinary = isWindows ? `'${binary.replace(/'/g, "''")}'` : shellQuote(binary);
      const baseName = path.basename(binary);
      // 1) login-shell (zsh/bash) PATH + standard user dirs, 2) locate binary, 3) run --version.
      const posixProbe = [
        `NODE_PATH=""`,
        `for sh in zsh bash; do command -v "$sh" >/dev/null 2>&1 || continue; NODE_PATH=$("$sh" -lc 'printf "\\n__STUDIO_PATH__=%s\\n" "$PATH"' 2>/dev/null | grep '^__STUDIO_PATH__=' | tail -n 1 | cut -d= -f2-); [ -n "$NODE_PATH" ] && break; done`,
        `if [ -z "$NODE_PATH" ]; then NODE_PATH="$PATH"; fi`,
        `for d in /usr/local/bin /opt/homebrew/bin "$HOME/bin" "$HOME/.local/bin"; do case ":$NODE_PATH:" in *":$d:"*) ;; *) [ -d "$d" ] && NODE_PATH="$d:$NODE_PATH" ;; esac; done`,
        `BIN=$(PATH="$NODE_PATH" command -v ${quotedBinary} 2>/dev/null || true)`,
        `if [ -z "$BIN" ]; then for d in "$HOME/.local/bin" "$HOME/bin" /opt/homebrew/bin /usr/local/bin; do if [ -x "$d/${baseName}" ]; then BIN="$d/${baseName}"; break; fi; done; fi`,
        `if [ -z "$BIN" ]; then echo "NOT_FOUND: ${binary} not in PATH on this node (PATH=$NODE_PATH)"; exit 127; fi`,
        `echo "BIN=$BIN"`,
        `echo "NODE_PATH=$NODE_PATH"`,
        `"$BIN" --version 2>&1`,
      ].join("; ");
      const cmd = isWindows
        ? `$c = Get-Command ${quotedBinary} -ErrorAction Stop; Write-Output ("BIN=" + $c.Source); & $c.Source --version`
        : posixProbe;
      const res = await this.sfClient.exec(nodeId, cmd, "", 12_000);
      const output = res.output.replace(/\r/g, "");
      const lines = output
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      const binLine = lines.find((l) => l.startsWith("BIN="));
      const binaryPath = binLine ? binLine.slice(4).trim() : undefined;
      const nodePathLine = lines.find((l) => l.startsWith("NODE_PATH="));
      const nodePath = nodePathLine ? nodePathLine.slice(10).trim() : undefined;
      if (nodePath) {
        this.discoveredPath.set(nodeId, nodePath);
      }
      const versionLines = lines.filter(
        (l) => !l.startsWith("BIN=") && !l.startsWith("NODE_PATH=") && !l.startsWith("NOT_FOUND:"),
      );
      const version = versionLines.find((l) => /\d+\.\d+/.test(l)) || versionLines[0] || undefined;
      if ((res.exitCode !== 0 && !version) || !binaryPath) {
        this.discoveredBinary.delete(nodeId);
        return {
          installed: false,
          error:
            output.trim().replace(/^NOT_FOUND:\s*/, "") ||
            `\`${binary}\` not found in PATH on this node.`,
        };
      }
      this.discoveredBinary.set(nodeId, binaryPath);
      return { installed: true, version, binaryPath };
    } catch (err) {
      return {
        installed: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async spawnAcpConnection(
    nodeId: string,
    projectPath: string,
    binary: string,
    opts?: { skipPermissions?: boolean; hubCwd?: string; accountId?: string },
  ): Promise<JsonRpcAcpConnection> {
    if (!this.spawner) {
      throw new Error("ACP node spawner is not available.");
    }
    let dir = projectPath;
    let env: Record<string, string> | undefined;
    let args: string[];

    if (this.hubMode) {
      const { agyHome, env: hubEnv } = await this.prepareHubExecEnv(opts?.accountId);
      dir = opts?.hubCwd || agyHome;
      env = hubEnv;
      // Never pass --dangerously-skip-permissions in Hub mode so Pure Hub permission
      // guardrails always evaluate tool requests before execution.
      args = ["acp"];
    } else {
      const nodePath = this.discoveredPath.get(nodeId);
      if (nodePath) env = { PATH: nodePath };
      args = opts?.skipPermissions ? ["acp", "--dangerously-skip-permissions"] : ["acp"];
    }

    let connRef: JsonRpcAcpConnection | null = null;
    const [command, argv] = this.hubMode ? nativeCommand(binary, args, env) : [binary, args];
    const stream = await this.spawner(
      {
        nodeId,
        command,
        args: argv,
        dir,
        ...(env ? { env } : {}),
      },
      {
        onStdout: (chunk) => connRef?.feedStdout(chunk),
        onStderr: (chunk) => connRef?.feedStderr(chunk),
        onExit: (code, error) => connRef?.notifyExit(code, error),
        onError: (err) => connRef?.notifyExit(-1, err.message),
      },
    );
    connRef = new JsonRpcAcpConnection({ stream });
    return connRef;
  }

  /**
   * Probe Antigravity CLI (`agy acp`), version, sign-in status, available Gemini models,
   * thinking levels, and session modes. In Hub mode, probes centrally per registered
   * account profile through the Egress Proxy and shares results across all remote nodes.
   */
  async probeHub(force = false, accountId?: string): Promise<AgyNodeStatus> {
    if (!this.hubMode) {
      return this.probeNode(HUB_CACHE_KEY, force);
    }
    return this.probeHubInternal(HUB_CACHE_KEY, force, accountId);
  }

  async probeNode(nodeId: string, force = false, accountId?: string): Promise<AgyNodeStatus> {
    if (this.hubMode) {
      return this.probeHubInternal(nodeId, force, accountId);
    }
    return this.probeSingleKey(nodeId, force);
  }

  private async probeHubInternal(
    nodeId: string,
    force = false,
    accountId?: string,
  ): Promise<AgyNodeStatus> {
    const registered = this.profileStore.listAccounts();
    const targetAccountId = accountId
      ? this.profileStore.resolveAccountId(accountId)
      : (this.profileStore.getDefaultAccountId() ?? "default");

    const res = await this.probeSingleKey(
      `${HUB_CACHE_KEY}:${targetAccountId}`,
      force,
      targetAccountId,
      { treatAsSelected: Boolean(accountId) },
    );

    if (!accountId && registered.length > 1) {
      const now = this.now();
      const otherDue = registered.filter(
        (rec) => rec.id !== targetAccountId && (force || !this.isHubProbeFresh(rec.id, now, false)),
      );
      shuffleInPlace(otherDue, this.random);
      for (const rec of otherDue) {
        const cached = this.probeCache.get(`${HUB_CACHE_KEY}:${rec.id}`);
        const hasCachedAuthProbe = Boolean(cached?.status.installed && cached.status.authenticated);
        this.enqueueHubBackgroundRefresh({
          kind: "probe",
          accountId: rec.id,
          force,
          priority: !hasCachedAuthProbe ? "uncached" : force ? "force" : "stale",
          enqueuedAt: now,
        });
      }
    }

    return this.attachHubAccountMetadata(res, nodeId, targetAccountId);
  }

  private async probeSingleKey(
    key: string,
    force = false,
    hubAccountId?: string,
    opts?: { treatAsSelected?: boolean },
  ): Promise<AgyNodeStatus> {
    const now = this.now();
    const cached = this.probeCache.get(key);
    if (!force && cached) {
      const fresh =
        this.hubMode && hubAccountId && cached.status.installed && cached.status.authenticated
          ? this.isHubProbeFresh(hubAccountId, now, opts?.treatAsSelected ?? false)
          : now < cached.expiresAt;
      if (fresh) {
        return cached.status;
      }
    }
    if (this.hubMode && hubAccountId && this.bgRefreshActiveKey !== `probe:${hubAccountId}`) {
      this.bgRefreshQueue.delete(`probe:${hubAccountId}`);
    }
    if (force) {
      await this.recycleNodeSlots(key, "probe_refresh");
    }
    const existingInFlight = this.probeInFlight.get(key);
    if (existingInFlight) {
      return existingInFlight;
    }

    const promise = this.runProbeNode(key, force, hubAccountId).finally(() => {
      this.probeInFlight.delete(key);
    });
    this.probeInFlight.set(key, promise);
    return promise;
  }

  private async runProbeNode(
    nodeId: string,
    alreadyRecycled = false,
    hubAccountId?: string,
  ): Promise<AgyNodeStatus> {
    const fetchedAt = this.now();
    const resolvedHubAccountId = this.hubMode
      ? (hubAccountId ?? this.extractAccountIdFromCacheKey(nodeId))
      : undefined;
    const resolvedHubHome = this.hubMode
      ? this.profileStore.getProfileHome(resolvedHubAccountId!)
      : this.agyHome;
    const prevStatus = this.probeCache.get(nodeId)?.status;
    const { online, platform } = await this.checkNodeOnline(nodeId);
    if (!online) {
      return {
        nodeId,
        online: false,
        installed: false,
        versionSupported: true,
        authenticated: false,
        models: [],
        thinkingLevels: [],
        modes: [],
        supportsListSessions: false,
        ...(this.hubMode ? { hubMode: true, agyHome: resolvedHubHome, accountId: resolvedHubAccountId } : {}),
        fetchedAt,
        error: "Node is offline.",
      };
    }

    const binary = this.hubMode
      ? (this.resolveHubBinary() ?? "agy")
      : this.resolveBinaryForNode(nodeId);
    const verInfo = await this.checkAgyVersionOnNode(nodeId, binary, platform);
    if (!verInfo.installed) {
      const status: AgyNodeStatus = {
        nodeId,
        online: true,
        installed: false,
        versionSupported: true,
        authenticated: false,
        authHint: this.hubMode
          ? "Cài Antigravity CLI (`agy` >= 1.5.10) trên VPS Hub rồi đăng nhập ở Settings → Runtime."
          : "Install Antigravity CLI (>= 1.5.10) on this machine and sign in with `agy`.",
        models: [],
        thinkingLevels: [],
        modes: [],
        supportsListSessions: false,
        ...(this.hubMode ? { hubMode: true, agyHome: resolvedHubHome, accountId: resolvedHubAccountId } : {}),
        fetchedAt,
        error: verInfo.error,
      };
      this.probeCache.set(nodeId, { expiresAt: fetchedAt + 60_000, status });
      return status;
    }

    const versionSupported = isVersionAtLeast(verInfo.version);
    const versionWarning = versionSupported
      ? undefined
      : `Detected ${verInfo.version ?? "older agy"}. Upgrade to >= 1.5.10 for reliable background task & subagent wakeup streaming.`;

    let conn: JsonRpcAcpConnection | null = null;
    try {
      const absCwd = this.hubMode
        ? this.ensureSyncedHubProfileHome(this.profileStore.prepareProfileHome(resolvedHubAccountId!))
        : await this.resolveNodeAbsCwd(nodeId, "", platform);
      const spawnBin = this.hubMode
        ? (verInfo.binaryPath ?? binary)
        : this.resolveBinaryForNode(nodeId);
      conn = await this.spawnAcpConnection(nodeId, "", spawnBin, {
        ...(this.hubMode ? { hubCwd: absCwd, accountId: resolvedHubAccountId } : {}),
      });

      const initRes = await conn.sendRequest(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "token-studio", version: "0.1.0" },
        },
        INIT_TIMEOUT_MS,
      );

      const agentCaps = (initRes.agentCapabilities ?? {}) as Record<string, unknown>;
      const sessionCaps = (agentCaps.sessionCapabilities ?? {}) as Record<string, unknown>;
      const supportsListSessions = Boolean(sessionCaps.list);
      const supportsClose = Boolean(sessionCaps.close);

      const sessionRes = await conn.sendRequest(
        "session/new",
        {
          cwd: absCwd,
          mcpServers: [],
        },
        INIT_TIMEOUT_MS,
      );

      const probeSessionId =
        typeof sessionRes.sessionId === "string" ? sessionRes.sessionId : undefined;
      const configOptions = normalizeConfigOptions(sessionRes.configOptions);

      if (probeSessionId && supportsClose) {
        await conn
          .sendRequest("session/close", { sessionId: probeSessionId }, 5_000)
          .catch(() => {});
      }

      const modelOpt = findConfigOption(configOptions, "model", ["model"]);
      const thoughtOpt = findConfigOption(configOptions, "thought_level", [
        "thought_level",
        "thinking_level",
        "reasoning",
        "effort",
      ]);
      const modeOpt = findConfigOption(configOptions, "mode", ["mode", "permission_mode"]);

      const defaultModel =
        typeof modelOpt?.currentValue === "string" && modelOpt.currentValue
          ? modelOpt.currentValue
          : modelOpt?.options?.[0]?.value;
      const perModelThinking = derivePerModelThinkingLevels(
        modelOpt?.options ?? [],
        (sessionRes.models as { availableModels?: unknown } | undefined)?.availableModels,
        defaultModel,
        thoughtOpt,
      );
      const models: AgyNodeModelOption[] = (modelOpt?.options ?? []).map((o) => {
        const meta = perModelThinking.get(o.value);
        return {
          id: o.value,
          label: o.name,
          description: o.description,
          thinkingLevels: meta?.thinkingLevels,
          defaultThinkingLevel: meta?.defaultThinkingLevel,
        };
      });
      const thinkingLevels = thoughtOpt?.options ?? [];
      const defaultThinkingLevel =
        typeof thoughtOpt?.currentValue === "string" && thoughtOpt.currentValue
          ? thoughtOpt.currentValue
          : thinkingLevels[0]?.value;
      const modes = modeOpt?.options ?? [];
      const rawTier = (
        sessionRes._meta as
          | { antigravity?: { tier?: { id?: unknown; name?: unknown; upgradeUri?: unknown } } }
          | undefined
      )?.antigravity?.tier;
      const tier: AgyAccountTier | undefined =
        rawTier && typeof rawTier.name === "string" && rawTier.name.trim()
          ? {
              id: typeof rawTier.id === "string" ? rawTier.id : undefined,
              name: rawTier.name.trim(),
              upgradeUri: typeof rawTier.upgradeUri === "string" ? rawTier.upgradeUri : undefined,
            }
          : undefined;

      const status: AgyNodeStatus = {
        nodeId,
        online: true,
        installed: true,
        binaryPath: verInfo.binaryPath,
        version: verInfo.version,
        versionSupported,
        versionWarning,
        authenticated: true,
        accountEmail: this.discoveredEmail.get(nodeId),
        tier,
        models,
        defaultModel,
        thinkingLevels,
        defaultThinkingLevel,
        modes,
        supportsListSessions,
        ...(this.hubMode
          ? { hubMode: true, agyHome: resolvedHubHome, accountId: resolvedHubAccountId }
          : {}),
        fetchedAt,
      };
      if (this.hubMode && resolvedHubAccountId) {
        this.profileStore.upsertAccount({
          id: resolvedHubAccountId,
          ...(status.accountEmail ? { email: status.accountEmail } : {}),
          ...(tier?.name ? { tier: tier.name } : {}),
        });
      }
      const statusChanged = Boolean(
        prevStatus &&
          (prevStatus.authenticated !== status.authenticated ||
            prevStatus.tier?.id !== status.tier?.id ||
            prevStatus.tier?.name !== status.tier?.name ||
            modelIdSignature(prevStatus.models) !== modelIdSignature(status.models)),
      );
      if (this.hubMode && resolvedHubAccountId) {
        const isActive = this.isHubAccountActiveOrRecent(resolvedHubAccountId, fetchedAt, false);
        const jitterUnit = this.rollHubJitterUnit("probe", nodeId, fetchedAt, isActive);
        const ttl = this.getProbeCacheTtlMs(resolvedHubAccountId, fetchedAt, false, jitterUnit);
        this.probeCache.set(nodeId, { expiresAt: fetchedAt + ttl, status, jitterUnit });
      } else {
        this.probeCache.set(nodeId, { expiresAt: fetchedAt + PROBE_CACHE_TTL_MS, status });
      }
      if (statusChanged) {
        const cachedQuota = this.quotaCache.get(nodeId)?.quota;
        if (!cachedQuota || cachedQuota.fetchedAt < fetchedAt) {
          this.quotaCache.delete(nodeId);
        }
        if (!alreadyRecycled) {
          await this.recycleNodeSlots(nodeId, "probe_status_changed");
        }
      }
      this.persistCache();
      return status;
    } catch (err) {
      const authMissing = isAuthRequiredError(err);
      const msg = err instanceof Error ? err.message : String(err);
      if (authMissing) {
        this.discoveredEmail.delete(nodeId);
        this.quotaCache.delete(nodeId);
        if (!alreadyRecycled) {
          await this.recycleNodeSlots(nodeId, "probe_unauthenticated");
        }
      }
      const status: AgyNodeStatus = {
        nodeId,
        online: true,
        installed: true,
        binaryPath: verInfo.binaryPath,
        version: verInfo.version,
        versionSupported,
        versionWarning,
        authenticated: !authMissing,
        authHint: authMissing
          ? this.hubMode
            ? "Chưa đăng nhập Antigravity trên Hub. Mở Settings → Runtime để đăng nhập Google (No-browser OAuth)."
            : "Not signed in on this node. Run `agy` or `agy acp --login` directly on this machine, then refresh."
          : undefined,
        models: [],
        thinkingLevels: [],
        modes: [],
        supportsListSessions: false,
        ...(this.hubMode
          ? { hubMode: true, agyHome: resolvedHubHome, accountId: resolvedHubAccountId }
          : {}),
        fetchedAt,
        error: authMissing
          ? this.hubMode
            ? "Authentication required on Hub."
            : "Authentication required on node."
          : msg,
      };
      this.probeCache.set(nodeId, { expiresAt: fetchedAt + 30_000, status });
      if (authMissing) {
        this.persistCache();
      }
      return status;
    } finally {
      conn?.close();
      if (this.hubMode && resolvedHubAccountId) {
        this.recordHubOutboundComplete(resolvedHubAccountId);
      }
    }
  }

  private markAccountUsed(accountId: string | undefined, at = this.now()): void {
    if (!this.hubMode || !accountId) return;
    this.accountLastUsedAt.set(accountId, at);
  }

  private isHubAccountActiveOrRecent(
    accountId: string,
    now: number,
    treatAsSelected = false,
  ): boolean {
    if (treatAsSelected) return true;
    const defaultId = this.profileStore.getDefaultAccountId();
    if (defaultId && accountId === defaultId) return true;
    for (const slot of this.slots.values()) {
      if (slot.hubMode && slot.accountId === accountId) return true;
    }
    const lastUsed = this.accountLastUsedAt.get(accountId);
    if (lastUsed !== undefined && now - lastUsed < AGY_RECENT_ACCOUNT_WINDOW_MS) {
      return true;
    }
    if (this.getRecentAccountIds) {
      const recent = this.getRecentAccountIds(now - AGY_RECENT_ACCOUNT_WINDOW_MS);
      for (const id of recent) {
        if (id.trim() === accountId) return true;
      }
    }
    return false;
  }

  private getQuotaCacheTtlMs(
    accountId: string | undefined,
    now: number,
    treatAsSelected = false,
    jitterUnit?: number,
  ): number {
    if (!this.hubMode || !accountId) return AGY_QUOTA_ACTIVE_TTL_MS;
    const isActive = this.isHubAccountActiveOrRecent(accountId, now, treatAsSelected);
    if (jitterUnit === undefined) {
      return isActive ? AGY_QUOTA_ACTIVE_TTL_MS : AGY_QUOTA_INACTIVE_TTL_MS;
    }
    return isActive
      ? computeJitteredTtlMs(
          AGY_QUOTA_ACTIVE_TTL_MS,
          AGY_QUOTA_ACTIVE_TTL_MS + AGY_QUOTA_ACTIVE_JITTER_MS,
          jitterUnit,
        )
      : computeJitteredTtlMs(
          AGY_QUOTA_INACTIVE_MIN_TTL_MS,
          AGY_QUOTA_INACTIVE_MAX_TTL_MS,
          jitterUnit,
        );
  }

  private getProbeCacheTtlMs(
    accountId: string | undefined,
    now: number,
    treatAsSelected = false,
    jitterUnit?: number,
  ): number {
    if (!this.hubMode || !accountId) return PROBE_CACHE_TTL_MS;
    const isActive = this.isHubAccountActiveOrRecent(accountId, now, treatAsSelected);
    if (jitterUnit === undefined) {
      return isActive ? AGY_PROBE_ACTIVE_TTL_MS : AGY_PROBE_INACTIVE_MIN_TTL_MS;
    }
    return isActive
      ? computeJitteredTtlMs(
          AGY_PROBE_ACTIVE_TTL_MS,
          AGY_PROBE_ACTIVE_TTL_MS + AGY_PROBE_ACTIVE_JITTER_MS,
          jitterUnit,
        )
      : computeJitteredTtlMs(
          AGY_PROBE_INACTIVE_MIN_TTL_MS,
          AGY_PROBE_INACTIVE_MAX_TTL_MS,
          jitterUnit,
        );
  }

  private isHubQuotaFresh(
    accountId: string,
    now: number,
    treatAsSelected = false,
  ): boolean {
    const cached = this.quotaCache.get(this.cacheKeyFor(HUB_CACHE_KEY, accountId));
    if (!cached) return false;
    if (!cached.quota.available) return now < cached.expiresAt;
    const ttl = this.getQuotaCacheTtlMs(accountId, now, treatAsSelected, cached.jitterUnit);
    return now - cached.quota.fetchedAt < ttl;
  }

  private isHubProbeFresh(
    accountId: string,
    now: number,
    treatAsSelected = false,
  ): boolean {
    const cached = this.probeCache.get(this.cacheKeyFor(HUB_CACHE_KEY, accountId));
    if (!cached) return false;
    if (!cached.status.installed || !cached.status.authenticated) return now < cached.expiresAt;
    const ttl = this.getProbeCacheTtlMs(accountId, now, treatAsSelected, cached.jitterUnit);
    return now - cached.status.fetchedAt < ttl;
  }

  private rollHubJitterUnit(
    kind: "quota" | "probe",
    excludeKey: string,
    now: number,
    active: boolean,
  ): number {
    const minTtlMs =
      kind === "quota"
        ? active
          ? AGY_QUOTA_ACTIVE_TTL_MS
          : AGY_QUOTA_INACTIVE_MIN_TTL_MS
        : active
          ? AGY_PROBE_ACTIVE_TTL_MS
          : AGY_PROBE_INACTIVE_MIN_TTL_MS;
    const maxTtlMs =
      kind === "quota"
        ? active
          ? AGY_QUOTA_ACTIVE_TTL_MS + AGY_QUOTA_ACTIVE_JITTER_MS
          : AGY_QUOTA_INACTIVE_MAX_TTL_MS
        : active
          ? AGY_PROBE_ACTIVE_TTL_MS + AGY_PROBE_ACTIVE_JITTER_MS
          : AGY_PROBE_INACTIVE_MAX_TTL_MS;

    const existingExpiryTimesMs: number[] = [];
    if (kind === "quota") {
      for (const [k, entry] of this.quotaCache) {
        if (k === excludeKey || !k.startsWith(`${HUB_CACHE_KEY}:`) || !entry.quota.available) {
          continue;
        }
        existingExpiryTimesMs.push(entry.expiresAt);
      }
    } else {
      for (const [k, entry] of this.probeCache) {
        if (
          k === excludeKey ||
          !k.startsWith(`${HUB_CACHE_KEY}:`) ||
          !entry.status.installed ||
          !entry.status.authenticated
        ) {
          continue;
        }
        existingExpiryTimesMs.push(entry.expiresAt);
      }
    }
    return pickSpreadJitterUnit(existingExpiryTimesMs, now, minTtlMs, maxTtlMs, this.random);
  }

  private recordHubOutboundComplete(accountId: string): void {
    this.lastHubOutboundCompletedAt = this.now();
    this.lastHubOutboundAccountId = accountId;
  }

  private isHubAccountRegistered(accountId: string): boolean {
    const accounts = this.profileStore.listAccounts();
    if (accounts.length === 0) return accountId === "default";
    return accounts.some((rec) => rec.id === accountId);
  }

  private enqueueHubBackgroundRefresh(job: {
    kind: "quota" | "probe";
    accountId: string;
    force: boolean;
    priority: "uncached" | "force" | "stale";
    enqueuedAt: number;
  }): void {
    if (this.disposed || !this.hubMode) return;
    const key = `${job.kind}:${job.accountId}`;
    if (this.bgRefreshActiveKey === key && !job.force) return;
    const rank = (p: "uncached" | "force" | "stale"): number =>
      p === "uncached" ? 0 : p === "force" ? 1 : 2;
    const existing = this.bgRefreshQueue.get(key);
    if (existing) {
      existing.force = existing.force || job.force;
      if (rank(job.priority) < rank(existing.priority)) {
        existing.priority = job.priority;
      }
    } else {
      this.bgRefreshQueue.set(key, { ...job });
    }
    this.startBgRefreshWorker();
  }

  private startBgRefreshWorker(): void {
    if (this.bgRefreshWorkerPromise || this.disposed) return;
    const p = this.runBgRefreshWorker().finally(() => {
      this.bgRefreshActiveKey = null;
      if (this.bgRefreshWorkerPromise === p) {
        this.bgRefreshWorkerPromise = null;
      }
    });
    this.bgRefreshWorkerPromise = p;
  }

  private pickNextBgRefreshJob(): {
    key: string;
    job: {
      kind: "quota" | "probe";
      accountId: string;
      force: boolean;
      priority: "uncached" | "force" | "stale";
      enqueuedAt: number;
    };
  } | null {
    const rank = (p: "uncached" | "force" | "stale"): number =>
      p === "uncached" ? 0 : p === "force" ? 1 : 2;
    let bestKey: string | null = null;
    let bestRank = Number.POSITIVE_INFINITY;
    for (const [k, job] of this.bgRefreshQueue) {
      const r = rank(job.priority);
      if (r < bestRank) {
        bestRank = r;
        bestKey = k;
        if (r === 0) break;
      }
    }
    if (!bestKey) return null;
    const job = this.bgRefreshQueue.get(bestKey)!;
    this.bgRefreshQueue.delete(bestKey);
    return { key: bestKey, job };
  }

  private async sleepWithAbort(ms: number): Promise<void> {
    if (ms <= 0 || this.disposed) return;
    const ac = new AbortController();
    this.bgRefreshAbortController = ac;
    try {
      if (this.customSleep) {
        await this.customSleep(ms, ac.signal);
      } else {
        await new Promise<void>((resolve) => {
          if (ac.signal.aborted) {
            resolve();
            return;
          }
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            ac.signal.removeEventListener("abort", onAbort);
            resolve();
          }, ms);
          timer.unref?.();
          ac.signal.addEventListener("abort", onAbort, { once: true });
        });
      }
    } finally {
      if (this.bgRefreshAbortController === ac) {
        this.bgRefreshAbortController = null;
      }
    }
  }

  private async runBgRefreshWorker(): Promise<void> {
    while (!this.disposed && this.bgRefreshQueue.size > 0) {
      const picked = this.pickNextBgRefreshJob();
      if (!picked) break;
      const { key, job } = picked;
      this.bgRefreshActiveKey = key;

      if (!this.isHubAccountRegistered(job.accountId)) {
        this.bgRefreshActiveKey = null;
        continue;
      }
      if (!job.force) {
        const now = this.now();
        const fresh =
          job.kind === "quota"
            ? this.isHubQuotaFresh(job.accountId, now, false)
            : this.isHubProbeFresh(job.accountId, now, false);
        if (fresh) {
          this.bgRefreshActiveKey = null;
          continue;
        }
      }

      const targetGapMs =
        this.lastHubOutboundAccountId === job.accountId
          ? pickRandomDelayMs(
              AGY_STAGGER_SAME_ACCOUNT_MIN_MS,
              AGY_STAGGER_SAME_ACCOUNT_MAX_MS,
              this.random,
            )
          : job.priority === "uncached" || job.priority === "force"
            ? pickRandomDelayMs(AGY_STAGGER_EAGER_MIN_MS, AGY_STAGGER_EAGER_MAX_MS, this.random)
            : pickRandomDelayMs(AGY_STAGGER_STALE_MIN_MS, AGY_STAGGER_STALE_MAX_MS, this.random);

      if (this.lastHubOutboundCompletedAt > 0) {
        while (!this.disposed) {
          const observedOutboundAt = this.lastHubOutboundCompletedAt;
          const waitMs = Math.max(0, observedOutboundAt + targetGapMs - this.now());
          if (waitMs <= 0) break;
          await this.sleepWithAbort(waitMs);
          if (this.disposed) break;
          if (this.lastHubOutboundCompletedAt === observedOutboundAt) {
            break;
          }
        }
      }

      if (this.disposed || !this.isHubAccountRegistered(job.accountId)) {
        this.bgRefreshActiveKey = null;
        continue;
      }
      if (!job.force) {
        const now = this.now();
        const fresh =
          job.kind === "quota"
            ? this.isHubQuotaFresh(job.accountId, now, false)
            : this.isHubProbeFresh(job.accountId, now, false);
        if (fresh) {
          this.bgRefreshActiveKey = null;
          continue;
        }
      }

      try {
        if (job.kind === "quota") {
          await this.getHubQuota(job.force, job.accountId, { treatAsSelected: false });
        } else {
          await this.probeSingleKey(`${HUB_CACHE_KEY}:${job.accountId}`, job.force, job.accountId, {
            treatAsSelected: false,
          });
        }
      } catch {
        // Background staggered refreshes never surface unhandled rejections
      } finally {
        this.bgRefreshActiveKey = null;
      }
    }
  }

  getPendingBackgroundRefreshCount(kind?: "quota" | "probe"): number {
    let count = 0;
    for (const job of this.bgRefreshQueue.values()) {
      if (!kind || job.kind === kind) count += 1;
    }
    if (this.bgRefreshActiveKey && (!kind || this.bgRefreshActiveKey.startsWith(`${kind}:`))) {
      count += 1;
    }
    return count;
  }

  async waitForBackgroundRefreshes(): Promise<void> {
    while (this.bgRefreshWorkerPromise) {
      await this.bgRefreshWorkerPromise;
    }
  }

  invalidateQuotaCache(nodeId: string, accountId?: string): void {
    if (this.quotaCache.delete(this.cacheKeyFor(nodeId, accountId))) {
      this.persistCache();
    }
  }

  async getHubQuota(
    force = false,
    accountId?: string,
    opts?: { treatAsSelected?: boolean },
  ): Promise<AgyNodeQuota> {
    if (this.hubMode) {
      const targetAccountId = accountId
        ? this.profileStore.resolveAccountId(accountId)
        : (this.profileStore.getDefaultAccountId() ?? "default");
      const treatAsSelected = opts?.treatAsSelected ?? Boolean(accountId);
      const quota = await this.getNodeQuota(HUB_CACHE_KEY, force, targetAccountId, {
        treatAsSelected,
      });
      return { ...quota, accountId: targetAccountId };
    }
    return this.getNodeQuota(HUB_CACHE_KEY, force);
  }

  async getAllHubQuotas(force = false): Promise<Record<string, AgyNodeQuota>> {
    const accounts = this.profileStore.listAccounts();
    if (accounts.length === 0) {
      const q = await this.getHubQuota(force, undefined, { treatAsSelected: false });
      return { default: q };
    }
    const primaryId = this.profileStore.getDefaultAccountId() ?? accounts[0]!.id;
    const primaryQuota = await this.getHubQuota(force, primaryId, { treatAsSelected: false });
    const out: Record<string, AgyNodeQuota> = { [primaryId]: primaryQuota };
    const now = this.now();
    const otherDue: typeof accounts = [];

    for (const rec of accounts) {
      if (rec.id === primaryId) continue;
      const cached = this.quotaCache.get(this.cacheKeyFor(HUB_CACHE_KEY, rec.id))?.quota;
      if (cached?.available) {
        out[rec.id] = { ...cached, nodeId: HUB_CACHE_KEY, accountId: rec.id };
      }
      if (force || !this.isHubQuotaFresh(rec.id, now, false)) {
        otherDue.push(rec);
      }
    }

    shuffleInPlace(otherDue, this.random);
    for (const rec of otherDue) {
      const cached = this.quotaCache.get(this.cacheKeyFor(HUB_CACHE_KEY, rec.id))?.quota;
      this.enqueueHubBackgroundRefresh({
        kind: "quota",
        accountId: rec.id,
        force,
        priority: !cached?.available ? "uncached" : force ? "force" : "stale",
        enqueuedAt: now,
      });
    }

    return out;
  }

  /**
   * Synchronous read-only snapshot of available Hub quota entries currently in RAM cache.
   * Never recycles ACP slots, spawns `agy`, or blocks on in-flight refreshes.
   */
  getCachedHubQuotas(): Record<string, AgyNodeQuota> {
    if (!this.hubMode) {
      const cached = this.quotaCache.get(HUB_CACHE_KEY)?.quota;
      return cached?.available ? { default: cached } : {};
    }
    const accounts = this.profileStore.listAccounts();
    const ids = accounts.length > 0 ? accounts.map((rec) => rec.id) : ["default"];
    const out: Record<string, AgyNodeQuota> = {};
    for (const id of ids) {
      const cached = this.quotaCache.get(this.cacheKeyFor(HUB_CACHE_KEY, id))?.quota;
      if (cached?.available) {
        out[id] = { ...cached, nodeId: HUB_CACHE_KEY, accountId: id };
      }
    }
    return out;
  }

  /**
   * Query per-group Antigravity quota buckets via `agy -p "/usage" --output-format json`.
   * In Hub mode, executes per account profile centrally on the Hub through the Egress Proxy.
   */
  async getNodeQuota(
    nodeId: string,
    force = false,
    accountId?: string,
    opts?: { treatAsSelected?: boolean },
  ): Promise<AgyNodeQuota> {
    const resolvedHubAccountId = this.hubMode
      ? (accountId
          ? this.profileStore.resolveAccountId(accountId)
          : (this.profileStore.getDefaultAccountId() ?? "default"))
      : undefined;
    const key = this.cacheKeyFor(nodeId, resolvedHubAccountId);
    const now = this.now();
    const cached = this.quotaCache.get(key);
    if (!force && cached) {
      const fresh = cached.quota.available
        ? now - cached.quota.fetchedAt <
          this.getQuotaCacheTtlMs(
            resolvedHubAccountId,
            now,
            opts?.treatAsSelected ?? false,
            cached.jitterUnit,
          )
        : now < cached.expiresAt;
      if (fresh) {
        return this.hubMode
          ? { ...cached.quota, nodeId, accountId: resolvedHubAccountId }
          : cached.quota;
      }
    }
    if (this.hubMode && resolvedHubAccountId && this.bgRefreshActiveKey !== `quota:${resolvedHubAccountId}`) {
      this.bgRefreshQueue.delete(`quota:${resolvedHubAccountId}`);
    }
    const existing = this.quotaInFlight.get(key);
    if (existing) {
      const res = await existing;
      return this.hubMode ? { ...res, nodeId, accountId: resolvedHubAccountId } : res;
    }

    const promise = (async () => {
      if (force) {
        await this.recycleNodeSlots(key, "quota_refresh");
      }
      return this.runGetNodeQuota(key, force, resolvedHubAccountId);
    })().finally(() => {
      if (this.quotaInFlight.get(key) === promise) {
        this.quotaInFlight.delete(key);
      }
    });
    this.quotaInFlight.set(key, promise);
    const res = await promise;
    return this.hubMode ? { ...res, nodeId, accountId: resolvedHubAccountId } : res;
  }

  private async runGetNodeQuota(
    nodeId: string,
    alreadyRecycled = false,
    hubAccountId?: string,
  ): Promise<AgyNodeQuota> {
    const fetchedAt = this.now();
    const resolvedHubAccountId = this.hubMode
      ? (hubAccountId ?? this.extractAccountIdFromCacheKey(nodeId))
      : undefined;
    const { online, platform } = await this.checkNodeOnline(nodeId);
    const prevEmail = this.discoveredEmail.get(nodeId);
    const probeBefore = this.probeCache.get(nodeId)?.status;
    if (!online) {
      return {
        nodeId,
        ...(resolvedHubAccountId ? { accountId: resolvedHubAccountId } : {}),
        available: false,
        accountEmail: prevEmail,
        tier: this.probeCache.get(nodeId)?.status.tier,
        groups: [],
        fetchedAt,
        error: "Node is offline.",
      };
    }

    const binary = this.hubMode
      ? (this.resolveHubBinary() ?? "agy")
      : await this.ensureBinaryResolved(nodeId, platform);
    let execOut: { exitCode: number; output: string };
    try {
      if (this.customExecQuotaCheck) {
        execOut = await this.customExecQuotaCheck(nodeId, binary);
      } else if (this.hubMode) {
        const { agyHome, env } = await this.prepareHubExecEnv(resolvedHubAccountId);
        const tmpLog = path.join(
          os.tmpdir(),
          `agy-hub-usage-${process.pid}-${Date.now()}-${randomUUID().slice(0, 8)}.log`,
        );
        try {
          const { stdout, stderr } = await execFileAsync(
            ...nativeCommand(binary,
              ["-p", "/usage", "--output-format", "json", "--print-timeout", "15s", "--log-file", tmpLog], env),
            {
              cwd: agyHome,
              env,
              timeout: 20_000,
              maxBuffer: 2 * 1024 * 1024,
            },
          );
          let emailMarker = "";
          if (fs.existsSync(tmpLog)) {
            const logText = fs.readFileSync(tmpLog, "utf8");
            const m = /applyAuthResult:[^\n]*email=([^,\s]+)/.exec(logText);
            if (m?.[1]) emailMarker = `\n__STUDIO_EMAIL__=${m[1]}\n`;
          }
          execOut = { exitCode: 0, output: `${stdout}${stderr}${emailMarker}` };
        } catch (err) {
          const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
          let emailMarker = "";
          if (fs.existsSync(tmpLog)) {
            try {
              const logText = fs.readFileSync(tmpLog, "utf8");
              const m = /applyAuthResult:[^\n]*email=([^,\s]+)/.exec(logText);
              if (m?.[1]) emailMarker = `\n__STUDIO_EMAIL__=${m[1]}\n`;
            } catch {
              // ignore
            }
          }
          execOut = {
            exitCode: typeof e.code === "number" ? e.code : 1,
            output: `${e.stdout ?? ""}${e.stderr ?? ""}${emailMarker}` || (e.message ?? String(err)),
          };
        } finally {
          try {
            if (fs.existsSync(tmpLog)) fs.unlinkSync(tmpLog);
          } catch {
            // ignore
          }
        }
      } else if (!this.sfClient?.isConfigured()) {
        return {
          nodeId,
          available: false,
          accountEmail: prevEmail,
          tier: this.probeCache.get(nodeId)?.status.tier,
          groups: [],
          fetchedAt,
          error: "ssh-fleet is not configured.",
        };
      } else {
        const isWindows = /^win/i.test(platform?.trim() || "");
        const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
        const nodePath = this.discoveredPath.get(nodeId);
        const cmd = isWindows
          ? `$tmp = [System.IO.Path]::GetTempFileName(); try { & '${binary.replace(/'/g, "''")}' -p '/usage' --output-format json --print-timeout 15s --log-file $tmp; $rc = $LASTEXITCODE; $m = Select-String -Path $tmp -Pattern 'applyAuthResult:.*email=([^,\\s]+)' | Select-Object -First 1; if ($m) { Write-Output ('__STUDIO_EMAIL__=' + $m.Matches[0].Groups[1].Value) }; exit $rc } finally { Remove-Item -Force -ErrorAction SilentlyContinue $tmp }`
          : `${nodePath ? `export PATH=${shellQuote(nodePath)}; ` : `export PATH="$HOME/.local/bin:$HOME/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; `}TMP=$(mktemp "\${TMPDIR:-/tmp}/agy-usage.XXXXXX" 2>/dev/null || echo "/tmp/agy-usage-$$.log"); ${shellQuote(binary)} -p '/usage' --output-format json --print-timeout 15s --log-file "$TMP"; RC=$?; EMAIL=$(sed -n 's/.*applyAuthResult:.*email=\\([^,[:space:]]*\\).*/\\1/p' "$TMP" 2>/dev/null | head -n 1); rm -f "$TMP"; [ -n "$EMAIL" ] && printf '\\n__STUDIO_EMAIL__=%s\\n' "$EMAIL"; exit $RC`;
        execOut = await this.sfClient.exec(nodeId, cmd, "", 20_000);
      }
    } catch (err) {
      const quota: AgyNodeQuota = {
        nodeId,
        ...(resolvedHubAccountId ? { accountId: resolvedHubAccountId } : {}),
        available: false,
        accountEmail: prevEmail,
        tier: this.probeCache.get(nodeId)?.status.tier,
        groups: [],
        fetchedAt,
        error: err instanceof Error ? err.message : String(err),
      };
      if (!this.quotaCache.get(nodeId)?.quota.available) {
        this.quotaCache.set(nodeId, { expiresAt: fetchedAt + QUOTA_ERROR_CACHE_TTL_MS, quota });
      }
      if (this.hubMode && resolvedHubAccountId) {
        this.recordHubOutboundComplete(resolvedHubAccountId);
      }
      return quota;
    }

    const parsed = parseAgyUsageOutput(execOut.output);
    const accountEmail = parsed.accountEmail ?? extractAgyAccountEmail(execOut.output);
    if (!parsed.ok) {
      const errText =
        parsed.error ||
        (execOut.exitCode !== 0 ? `agy /usage exited with ${execOut.exitCode}` : "Failed to load quota.");
      const authFailed = isAuthRequiredError(errText) || isAuthRequiredError(execOut.output);
      if (authFailed) {
        this.discoveredEmail.delete(nodeId);
        this.probeCache.delete(nodeId);
        if (!alreadyRecycled) {
          await this.recycleNodeSlots(nodeId, "quota_auth_error");
        }
      }
      const quota: AgyNodeQuota = {
        nodeId,
        ...(resolvedHubAccountId ? { accountId: resolvedHubAccountId } : {}),
        available: false,
        accountEmail: authFailed ? undefined : (accountEmail ?? prevEmail),
        tier: authFailed ? undefined : this.probeCache.get(nodeId)?.status.tier,
        groups: [],
        fetchedAt,
        error: errText,
      };
      if (authFailed || !this.quotaCache.get(nodeId)?.quota.available) {
        this.quotaCache.set(nodeId, { expiresAt: fetchedAt + QUOTA_ERROR_CACHE_TTL_MS, quota });
      }
      if (authFailed) {
        this.persistCache();
      }
      if (this.hubMode && resolvedHubAccountId) {
        this.recordHubOutboundComplete(resolvedHubAccountId);
      }
      return quota;
    }

    const emailChanged = Boolean(prevEmail && accountEmail && prevEmail !== accountEmail);
    const emailCleared = Boolean(prevEmail && !accountEmail);

    if (accountEmail) {
      this.discoveredEmail.set(nodeId, accountEmail);
    } else {
      this.discoveredEmail.delete(nodeId);
    }

    let resolvedTier: AgyAccountTier | undefined;
    if (emailChanged || emailCleared) {
      // Account changed on the node: discard stale models/tier cache instead of
      // stamping the new email onto the old account's probe result.
      const existingProbe = this.probeCache.get(nodeId);
      if (existingProbe && existingProbe.status !== probeBefore) {
        // A concurrent probe replaced the cache while this quota check was in flight.
        if (accountEmail) {
          existingProbe.status.accountEmail = accountEmail;
        } else {
          delete existingProbe.status.accountEmail;
        }
        resolvedTier = existingProbe.status.tier;
      } else {
        this.probeCache.delete(nodeId);
        resolvedTier = undefined;
      }
      if (!alreadyRecycled) {
        await this.recycleNodeSlots(nodeId, "account_email_changed");
      }
    } else {
      const cachedProbe = this.probeCache.get(nodeId);
      if (cachedProbe) {
        if (accountEmail) {
          cachedProbe.status.accountEmail = accountEmail;
        } else {
          delete cachedProbe.status.accountEmail;
        }
        resolvedTier = cachedProbe.status.tier;
      }
    }

    const prevCached = this.quotaCache.get(nodeId)?.quota;
    const completedAt = Math.max(
      this.now(),
      prevCached?.available ? prevCached.fetchedAt + 1 : 0,
    );
    const quota: AgyNodeQuota = {
      nodeId,
      ...(resolvedHubAccountId ? { accountId: resolvedHubAccountId } : {}),
      available: true,
      accountEmail,
      tier: resolvedTier,
      description: parsed.description,
      groups: parsed.groups,
      fetchedAt: completedAt,
    };
    if (this.hubMode && resolvedHubAccountId) {
      this.profileStore.upsertAccount({
        id: resolvedHubAccountId,
        ...(accountEmail ? { email: accountEmail } : {}),
        ...(resolvedTier?.name ? { tier: resolvedTier.name } : {}),
      });
      const isActive = this.isHubAccountActiveOrRecent(resolvedHubAccountId, completedAt, false);
      const jitterUnit = this.rollHubJitterUnit("quota", nodeId, completedAt, isActive);
      const ttl = this.getQuotaCacheTtlMs(resolvedHubAccountId, completedAt, false, jitterUnit);
      this.quotaCache.set(nodeId, { expiresAt: completedAt + ttl, quota, jitterUnit });
      this.recordHubOutboundComplete(resolvedHubAccountId);
    } else {
      this.quotaCache.set(nodeId, { expiresAt: completedAt + QUOTA_CACHE_TTL_MS, quota });
    }
    this.persistCache();
    return quota;
  }

  /**
   * Read-only discovery of existing native `agy` conversations on a node via ACP `session/list`.
   */
  async listRemoteSessions(
    nodeId: string,
    projectPath = "",
  ): Promise<AgyRemoteSessionSummary[]> {
    const { online, platform } = await this.checkNodeOnline(nodeId);
    if (!online) return [];
    const binary = await this.ensureBinaryResolved(nodeId, platform);
    let conn: JsonRpcAcpConnection | null = null;
    try {
      const absCwd = await this.resolveNodeAbsCwd(nodeId, projectPath, platform);
      conn = await this.spawnAcpConnection(nodeId, projectPath, binary);
      const initRes = await conn.sendRequest(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "token-studio", version: "0.1.0" },
        },
        INIT_TIMEOUT_MS,
      );
      const agentCaps = (initRes.agentCapabilities ?? {}) as Record<string, unknown>;
      const sessionCaps = (agentCaps.sessionCapabilities ?? {}) as Record<string, unknown>;
      if (!sessionCaps.list) return [];

      const res = await conn.sendRequest("session/list", { cwd: absCwd }, 15_000);
      const rawList = Array.isArray(res.sessions) ? res.sessions : [];
      const out: AgyRemoteSessionSummary[] = [];
      for (const item of rawList) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const sid = typeof rec.sessionId === "string" ? rec.sessionId : "";
        if (!sid) continue;
        const updatedAtRaw = rec.updatedAt;
        const updatedAt =
          typeof updatedAtRaw === "number"
            ? updatedAtRaw
            : typeof updatedAtRaw === "string"
              ? Date.parse(updatedAtRaw) || undefined
              : undefined;
        out.push({
          externalSessionId: sid,
          cwd: typeof rec.cwd === "string" ? rec.cwd : undefined,
          title: typeof rec.title === "string" ? rec.title : undefined,
          updatedAt,
        });
      }
      return out;
    } catch {
      return [];
    } finally {
      conn?.close();
    }
  }

  private async ensureSessionSlot(params: {
    sessionId: string;
    nodeId: string;
    projectPath: string;
    accountId?: string;
    workDir?: string;
    systemPrompt?: string;
    nodeMcp?: NodeMcpConfig;
    taskMcp?: TaskMcpConfig;
    conversationsMcp?: ConversationsMcpConfig;
    subagentMcp?: SubagentMcpConfig;
    todoMcp?: TodoMcpConfig;
    widgetMcp?: WidgetMcpConfig;
    skillsMcp?: SkillsMcpConfig;
    hqMcp?: HqMcpConfig;
    extMcp?: ExtMcpTurnConfig;
    skipPermissions: boolean;
    externalSessionId?: string;
    onExternalSessionId?: (id: string) => void;
    signal?: AbortSignal;
  }): Promise<AgySessionSlot> {
    if (params.signal?.aborted) {
      throw new Error("Antigravity turn aborted before startup.");
    }
    const existing = this.slots.get(params.sessionId);
    const resolvedAccountId = this.hubMode
      ? this.profileStore.resolveAccountId(params.accountId)
      : undefined;
    const cacheKey = this.cacheKeyFor(params.nodeId, resolvedAccountId);
    const currentEmail = this.discoveredEmail.get(cacheKey);
    const currentGeneration = this.getNodeAuthGeneration(cacheKey);
    const emailMismatched = Boolean(
      existing?.accountEmail && currentEmail && existing.accountEmail !== currentEmail,
    );
    // In Hub mode, always respawn per-turn when MCP bearer tokens are bound so each turn
    // receives fresh MCP credentials & permissionMode, then closes cleanly on turn finish.
    const hasPerTurnMcp = Boolean(
      this.hubMode &&
        (params.nodeMcp ||
          params.taskMcp ||
          params.conversationsMcp ||
          params.subagentMcp ||
          params.todoMcp ||
          params.widgetMcp ||
          params.skillsMcp ||
          params.hqMcp ||
          params.extMcp?.servers.length),
    );
    if (
      !hasPerTurnMcp &&
      existing &&
      !existing.conn.isClosed &&
      !existing.recycleWhenIdle &&
      existing.authGeneration === currentGeneration &&
      existing.accountId === resolvedAccountId &&
      !emailMismatched &&
      existing.nodeId === params.nodeId &&
      existing.projectPath === params.projectPath &&
      existing.skipPermissions === params.skipPermissions
    ) {
      existing.lastActivityAt = Date.now();
      return existing;
    }

    if (existing) {
      await this.closeSession(params.sessionId);
    }

    const { online, platform } = await this.checkNodeOnline(params.nodeId);
    if (!online) {
      throw new Error(`Node ${params.nodeId} is offline. Connect the node first.`);
    }

    const binary = this.hubMode
      ? (this.resolveHubBinary() ?? "agy")
      : await this.ensureBinaryResolved(params.nodeId, platform);
    const profileHome = this.hubMode
      ? this.ensureSyncedHubProfileHome(this.profileStore.prepareProfileHome(resolvedAccountId!))
      : undefined;
    const absCwd = this.hubMode
      ? (params.workDir || profileHome!)
      : await this.resolveNodeAbsCwd(params.nodeId, params.projectPath, platform);
    const spawnGeneration = this.getNodeAuthGeneration(cacheKey);
    const conn = await this.spawnAcpConnection(params.nodeId, params.projectPath, binary, {
      skipPermissions: params.skipPermissions,
      ...(this.hubMode ? { hubCwd: absCwd, accountId: resolvedAccountId } : {}),
    });

    const onStartupAbort = () => {
      conn.close();
    };
    if (params.signal?.aborted) {
      conn.close();
      throw new Error("Antigravity turn aborted during startup.");
    }
    params.signal?.addEventListener("abort", onStartupAbort, { once: true });

    const mcpServers = this.hubMode
      ? buildAgyMcpServers({
          nodeMcp: params.nodeMcp,
          taskMcp: params.taskMcp,
          conversationsMcp: params.conversationsMcp,
          subagentMcp: params.subagentMcp,
          todoMcp: params.todoMcp,
          widgetMcp: params.widgetMcp,
          skillsMcp: params.skillsMcp,
          hqMcp: params.hqMcp,
          extMcp: params.extMcp,
        })
      : [];
    const allowedMcpServers = new Set<string>(mcpServers.map((s) => s.name));

    const slot: AgySessionSlot = {
      sessionId: params.sessionId,
      nodeId: params.nodeId,
      hubMode: this.hubMode,
      accountId: resolvedAccountId,
      profileHome,
      allowedMcpServers,
      platform,
      projectPath: params.projectPath,
      absCwd,
      binary,
      skipPermissions: params.skipPermissions,
      conn,
      externalSessionId: params.externalSessionId,
      supportsResume: false,
      supportsClose: false,
      supportsListSessions: false,
      configOptions: [],
      availableCommands: [],
      tasks: new Map(),
      subagents: new Map(),
      subagentConvIdByKey: new Map(),
      subagentKeyByConvId: new Map(),
      subagentTranscriptState: null,
      subagentPollTimer: null,
      subagentFastSyncTimer: null,
      artifacts: new Map(),
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      toolMetaByCallId: new Map(),
      accountEmail: this.discoveredEmail.get(cacheKey),
      authGeneration: spawnGeneration,
      recycleWhenIdle: false,
      activeTurn: null,
      autonomousWakeupActive: false,
      autonomousOpenTools: new Set(),
      autonomousSettleTimer: null,
      lastActivityAt: Date.now(),
    };

    conn.setHandlers({
      onServerRequest: (id, method, reqParams) => this.handleServerRequest(slot, id, method, reqParams),
      onNotification: (method, notifParams) => this.handleNotification(slot, method, notifParams),
      onClose: (info) => this.handleSlotClosed(slot, info),
    });

    try {
      const initRes = await conn.sendRequest(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "token-studio", version: "0.1.0" },
        },
        INIT_TIMEOUT_MS,
      );

      const agentCaps = (initRes.agentCapabilities ?? {}) as Record<string, unknown>;
      const sessionCaps = (agentCaps.sessionCapabilities ?? {}) as Record<string, unknown>;
      slot.supportsResume = Boolean(sessionCaps.resume);
      slot.supportsClose = Boolean(sessionCaps.close);
      slot.supportsListSessions = Boolean(sessionCaps.list);

      const systemPromptMeta =
        this.hubMode && params.systemPrompt?.trim()
          ? {
              _meta: {
                antigravity: {
                  systemPrompt: {
                    append: params.systemPrompt.trim(),
                  },
                },
              },
            }
          : {};

      if (params.externalSessionId && slot.supportsResume) {
        try {
          const resumeRes = await conn.sendRequest(
            "session/resume",
            {
              sessionId: params.externalSessionId,
              cwd: absCwd,
              mcpServers,
              // Do NOT re-send `_meta.antigravity.systemPrompt.append` on session/resume:
              // `agy acp` persists the `session/new` append inside the session and layers
              // a resume append on top of it, duplicating the entire system prompt.
            },
            INIT_TIMEOUT_MS,
          );
          slot.externalSessionId = params.externalSessionId;
          if (resumeRes.configOptions) {
            slot.configOptions = normalizeConfigOptions(resumeRes.configOptions);
          }
        } catch (resumeErr) {
          if (isAuthRequiredError(resumeErr)) throw resumeErr;
          throw new Error(
            `Could not resume native Antigravity session (${params.externalSessionId}). Start a new session instead. (${resumeErr instanceof Error ? resumeErr.message : String(resumeErr)})`,
          );
        }
      } else if (params.externalSessionId && !slot.supportsResume) {
        throw new Error(
          "This version of `agy acp` does not advertise `session/resume`. Start a new session instead.",
        );
      } else {
        const newRes = await conn.sendRequest(
          "session/new",
          {
            cwd: absCwd,
            mcpServers,
            ...systemPromptMeta,
          },
          INIT_TIMEOUT_MS,
        );
        const sid = typeof newRes.sessionId === "string" ? newRes.sessionId : "";
        if (!sid) {
          throw new Error("`agy acp` did not return a sessionId from session/new.");
        }
        slot.externalSessionId = sid;
        if (newRes.configOptions) {
          slot.configOptions = normalizeConfigOptions(newRes.configOptions);
        }
        params.onExternalSessionId?.(sid);
      }

      // If the fresh ACP process advertises a different model set than our cached
      // probe, an external account switch happened — drop stale probe/quota caches.
      const slotModelOpt = findConfigOption(slot.configOptions, "model", ["model"]);
      const cachedProbe = this.probeCache.get(cacheKey);
      if (
        slotModelOpt?.options &&
        slotModelOpt.options.length > 0 &&
        cachedProbe &&
        cachedProbe.status.models.length > 0 &&
        modelIdSignature(slotModelOpt.options) !== modelIdSignature(cachedProbe.status.models)
      ) {
        this.probeCache.delete(cacheKey);
        this.quotaCache.delete(cacheKey);
        this.persistCache();
      }

      // Re-hydrate durable artifacts across idle sweeps, account switches, and Hub restarts
      const cachedArts = [...(this.sessionArtifacts.get(params.sessionId)?.values() ?? [])];
      const persistedArts = this.callbacks.getPersistedArtifacts?.(params.sessionId) ?? [];
      const mergedArts = mergeAgyArtifacts(persistedArts, cachedArts);
      if (mergedArts.length > 0) {
        const durableMap = this.getOrCreateSessionArtifacts(params.sessionId);
        for (const art of mergedArts) {
          slot.artifacts.set(art.id, art);
          durableMap.set(art.id, art);
        }
      }

      this.slots.set(params.sessionId, slot);
      this.emitRuntimeState(slot);
      return slot;
    } catch (err) {
      conn.close();
      if (params.signal?.aborted) {
        throw err;
      }
      if (isAuthRequiredError(err)) {
        this.discoveredEmail.delete(cacheKey);
        this.probeCache.delete(cacheKey);
        this.quotaCache.delete(cacheKey);
        this.persistCache();
        void this.recycleNodeSlots(cacheKey, "session_auth_required");
        throw new Error(
          this.hubMode
            ? "Antigravity CLI chưa đăng nhập trên Hub server. Mở Settings → Runtime để đăng nhập Google rồi thử lại."
            : "Antigravity CLI is not signed in on this node. Run `agy` or `agy acp --login` directly on that machine and try again.",
        );
      }
      throw err;
    } finally {
      params.signal?.removeEventListener("abort", onStartupAbort);
    }
  }

  private async applySessionConfigOptions(
    slot: AgySessionSlot,
    desired: { model?: string; thinkingLevel?: string; permissionMode: PermissionMode },
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) return;
    if (!slot.externalSessionId || slot.configOptions.length === 0) return;

    const onConfigAbort = () => {
      slot.conn.close();
    };
    signal?.addEventListener("abort", onConfigAbort, { once: true });

    const trySet = async (opt: AcpConfigOption | undefined, value: string | undefined) => {
      if (signal?.aborted) return;
      if (!opt || !value) return;
      if (opt.currentValue === value) return;
      if (opt.options && opt.options.length > 0 && !opt.options.some((o) => o.value === value)) {
        return;
      }
      try {
        const res = await slot.conn.sendRequest(
          "session/set_config_option",
          {
            sessionId: slot.externalSessionId,
            configId: opt.id,
            value,
          },
          10_000,
        );
        const nextOptions = res.configOptions ? normalizeConfigOptions(res.configOptions) : [];
        if (nextOptions.length > 0) {
          slot.configOptions = nextOptions;
        } else {
          opt.currentValue = value;
        }
      } catch (err) {
        if (signal?.aborted) return;
        this.loggerBus?.warn(
          "agent",
          "agy.config_option_failed",
          `Failed to set ACP config option ${opt.id}=${value}: ${err instanceof Error ? err.message : String(err)}`,
          { sessionId: slot.sessionId },
        );
      }
    };

    try {
      const modelOpt = findConfigOption(slot.configOptions, "model", ["model"]);
      await trySet(modelOpt, desired.model);

      // Re-lookup after model change because available thought levels can depend on model
      const thoughtOpt = findConfigOption(slot.configOptions, "thought_level", [
        "thought_level",
        "thinking_level",
        "reasoning",
        "effort",
      ]);
      await trySet(thoughtOpt, desired.thinkingLevel);

      const modeOpt = findConfigOption(slot.configOptions, "mode", ["mode", "permission_mode"]);
      const targetMode = pickAcpModeValue(desired.permissionMode, modeOpt);
      await trySet(modeOpt, targetMode);
    } finally {
      signal?.removeEventListener("abort", onConfigAbort);
    }
  }

  private async stageTurnUploadsToNode(
    slot: AgySessionSlot,
    sessionId: string,
    attachedContext: AttachedContext[] | undefined,
    signal: AbortSignal,
  ): Promise<Map<string, StagedAgyAttachment>> {
    const results = new Map<string, StagedAgyAttachment>();
    if (slot.hubMode || !attachedContext || attachedContext.length === 0) {
      return results;
    }

    const isWindows = /^win/i.test(slot.platform?.trim() || "");
    const safeSessionId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 64) || "session";

    for (const ctx of attachedContext) {
      if (!ctx.path || results.has(ctx.path) || !shouldStageAgyUpload(ctx)) {
        continue;
      }

      if (!fs.existsSync(ctx.path)) {
        results.set(ctx.path, {
          ok: false,
          size: ctx.size,
          mimeType: ctx.mimeType,
          error: "Attachment file not found on hub.",
        });
        continue;
      }

      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(ctx.path);
      } catch (err) {
        results.set(ctx.path, {
          ok: false,
          size: ctx.size,
          mimeType: ctx.mimeType,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      if (bytes.length > MAX_STAGE_ATTACHMENT_BYTES) {
        results.set(ctx.path, {
          ok: false,
          size: bytes.length,
          mimeType: ctx.mimeType,
          error: `File exceeds 10 MB transfer limit (${bytes.length} bytes).`,
        });
        continue;
      }

      if (!this.customStageAttachmentFile && !this.sfClient?.isConfigured()) {
        results.set(ctx.path, {
          ok: false,
          size: bytes.length,
          mimeType: ctx.mimeType,
          error: "Remote file transfer (ssh-fleet) is not configured.",
        });
        continue;
      }

      const rawBase = path.basename(ctx.path) || ctx.name || "attachment";
      const safeFile =
        rawBase
          .replace(/[^a-zA-Z0-9._-]/g, "_")
          .replace(/^\.+/, "")
          .slice(0, 120) || "attachment";

      let nodeWritePath = `/tmp/studio-attachments/${safeSessionId}/${safeFile}`;
      let fallbackRemotePath = nodeWritePath;
      if (isWindows) {
        const rawDest = `.studio-attachments/${safeSessionId}/${safeFile}`;
        const scoped = resolveNodeScopedPath(slot.projectPath, rawDest, false, {
          allowTmp: false,
        });
        if (!scoped.ok) {
          results.set(ctx.path, {
            ok: false,
            size: bytes.length,
            mimeType: ctx.mimeType,
            error: scoped.error,
          });
          continue;
        }
        nodeWritePath = scoped.nodePath;
        fallbackRemotePath = path.win32.join(slot.absCwd, rawDest);
      }

      const contentBase64 = bytes.toString("base64");
      try {
        if (this.customStageAttachmentFile) {
          const customRes = await this.customStageAttachmentFile({
            nodeId: slot.nodeId,
            path: nodeWritePath,
            contentBase64,
            signal,
          });
          if (!customRes.ok) {
            results.set(ctx.path, {
              ok: false,
              size: bytes.length,
              mimeType: ctx.mimeType,
              error: customRes.error || "Failed to transfer attachment to remote node.",
            });
          } else {
            results.set(ctx.path, {
              ok: true,
              remotePath: customRes.absPath?.trim() || fallbackRemotePath,
              size: bytes.length,
              mimeType: ctx.mimeType,
            });
          }
          continue;
        }

        const sfRes = await this.sfClient!.fsRequest(
          slot.nodeId,
          {
            op: "write",
            path: nodeWritePath,
            content_b64: contentBase64,
          },
          STAGE_ATTACHMENT_TIMEOUT_MS,
          signal,
        );
        if (!sfRes.ok) {
          let errText = sfRes.error || "Remote write failed.";
          if (
            bytes.length > LEGACY_SF_WRITE_LIMIT_BYTES &&
            /exceeds|frame payload too large|FS stream closed/i.test(errText)
          ) {
            errText = `${errText}. Remote sf agent may be older than v1.5.3 (4 MiB write cap) — update sf on that node via Nodes UI or "sf update".`;
          }
          results.set(ctx.path, {
            ok: false,
            size: bytes.length,
            mimeType: ctx.mimeType,
            error: errText,
          });
          continue;
        }

        results.set(ctx.path, {
          ok: true,
          remotePath: sfRes.abs_path?.trim() || fallbackRemotePath,
          size: bytes.length,
          mimeType: ctx.mimeType,
        });
      } catch (err) {
        if (signal.aborted) {
          throw err;
        }
        let errText = err instanceof Error ? err.message : String(err);
        if (
          bytes.length > LEGACY_SF_WRITE_LIMIT_BYTES &&
          /exceeds|frame payload too large|FS stream closed/i.test(errText)
        ) {
          errText = `${errText}. Remote sf agent may be older than v1.5.3 (4 MiB write cap) — update sf on that node via Nodes UI or "sf update".`;
        }
        results.set(ctx.path, {
          ok: false,
          size: bytes.length,
          mimeType: ctx.mimeType,
          error: errText,
        });
      }
    }

    return results;
  }

  async runTurn(params: AgyRunTurnParams): Promise<RunTurnResult> {
    if (params.signal.aborted) {
      return { externalSessionId: params.externalSessionId, aborted: true };
    }

    let slot: AgySessionSlot;
    try {
      slot = await this.ensureSessionSlot({
        sessionId: params.sessionId,
        nodeId: params.nodeId,
        projectPath: params.projectPath,
        accountId: params.accountId,
        workDir: params.workDir,
        systemPrompt: params.systemPrompt,
        nodeMcp: params.nodeMcp,
        taskMcp: params.taskMcp,
        conversationsMcp: params.conversationsMcp,
        subagentMcp: params.subagentMcp,
        todoMcp: params.todoMcp,
        widgetMcp: params.widgetMcp,
        skillsMcp: params.skillsMcp,
        hqMcp: params.hqMcp,
        extMcp: params.extMcp,
        skipPermissions: params.permissionMode === "bypassPermissions",
        externalSessionId: params.externalSessionId,
        onExternalSessionId: params.onExternalSessionId,
        signal: params.signal,
      });
    } catch (err) {
      if (params.signal.aborted) {
        return { externalSessionId: params.externalSessionId, aborted: true };
      }
      throw err;
    }

    if (params.signal.aborted) {
      if (slot.hubMode) {
        await this.closeSession(params.sessionId);
      }
      return { externalSessionId: slot.externalSessionId, aborted: true };
    }

    if (slot.activeTurn) {
      throw new Error("Antigravity ACP session already has an active turn.");
    }

    // If an autonomous wakeup turn was streaming, settle it cleanly before user turn starts
    if (slot.autonomousWakeupActive) {
      this.settleAutonomousWakeup(slot, false);
    }

    await this.applySessionConfigOptions(
      slot,
      {
        model: params.model,
        thinkingLevel: params.thinkingLevel,
        permissionMode: params.permissionMode,
      },
      params.signal,
    );

    if (params.signal.aborted) {
      if (slot.hubMode) {
        await this.closeSession(params.sessionId);
      }
      return { externalSessionId: slot.externalSessionId, aborted: true };
    }

    this.emitRuntimeState(slot);

    slot.activeTurn = {
      turnId: params.turnId,
      emit: params.emit,
      aborted: false,
      recentTextTail: "",
      hitQuotaOrAuthWarning: false,
      quotaOrAuthWarning: null,
    };
    slot.lastActivityAt = Date.now();
    this.markAccountUsed(slot.accountId);
    this.initSubagentTranscriptState(slot);

    let forceCloseTimer: NodeJS.Timeout | null = null;
    let promptSettled = false;

    const onAbort = () => {
      if (slot.activeTurn) {
        slot.activeTurn.aborted = true;
      }
      if (slot.externalSessionId && !slot.conn.isClosed) {
        slot.conn.sendNotification("session/cancel", {
          sessionId: slot.externalSessionId,
        });
      }
      this.cancelAllPendingInteractions(slot);
      if (!promptSettled && !forceCloseTimer) {
        forceCloseTimer = setTimeout(() => {
          forceCloseTimer = null;
          if (!promptSettled && !slot.conn.isClosed) {
            this.loggerBus?.warn(
              "agent",
              "agy.abort_force_close",
              `Antigravity ACP did not settle within ${this.abortForceCloseMs}ms after session/cancel — force closing process`,
              { sessionId: params.sessionId, turnId: params.turnId },
            );
            slot.conn.close();
          }
        }, this.abortForceCloseMs);
      }
    };
    params.signal.addEventListener("abort", onAbort, { once: true });
    if (params.signal.aborted) {
      onAbort();
    }

    let turnQuotaOrAuthError: "auth" | "quota" | null = null;
    let turnAborted = false;
    let turnErrored = false;
    try {
      if (params.signal.aborted) {
        if (slot.activeTurn) slot.activeTurn.aborted = true;
        turnAborted = true;
        return { externalSessionId: slot.externalSessionId, aborted: true };
      }
      const stagedAttachments = await this.stageTurnUploadsToNode(
        slot,
        params.sessionId,
        params.attachedContext,
        params.signal,
      );
      if (params.signal.aborted) {
        if (slot.activeTurn) slot.activeTurn.aborted = true;
        turnAborted = true;
        return { externalSessionId: slot.externalSessionId, aborted: true };
      }
      const promptBlocks = buildThinClientPromptBlocks(
        params.prompt,
        params.attachedContext,
        stagedAttachments,
      );
      const res = await slot.conn.sendRequest("session/prompt", {
        sessionId: slot.externalSessionId,
        prompt: promptBlocks,
      });

      const usage = this.extractUsageMetrics(res, slot);
      if (usage) {
        params.emit({
          type: "usage",
          sessionId: params.sessionId,
          turnId: params.turnId,
          usage,
        });
      }

      // Final sweep of trailing turn text in case a bare `file://` link ended the message without trailing whitespace
      if (slot.activeTurn?.recentTextTail.includes("file://")) {
        const linked = extractArtifactPathsFromText(slot.activeTurn.recentTextTail, {
          externalSessionId: slot.externalSessionId,
          fileUrlsOnly: true,
        });
        this.recordSlotArtifacts(
          slot,
          linked,
          Date.now(),
          slot.externalSessionId ? { strictBrainSessionId: slot.externalSessionId } : undefined,
        );
      }

      const stopReason = typeof res.stopReason === "string" ? res.stopReason : undefined;
      const aborted = Boolean(slot.activeTurn?.aborted || stopReason === "cancelled");
      turnAborted = aborted;

      if (!aborted && slot.activeTurn?.hitQuotaOrAuthWarning) {
        const refinedWarning = extractQuotaOrAuthWarning(slot.activeTurn.recentTextTail);
        const warning =
          refinedWarning &&
          (!slot.activeTurn.quotaOrAuthWarning ||
            refinedWarning.message.length >= slot.activeTurn.quotaOrAuthWarning.message.length)
            ? refinedWarning
            : slot.activeTurn.quotaOrAuthWarning;
        if (warning) {
          slot.activeTurn.quotaOrAuthWarning = warning;
          turnQuotaOrAuthError = warning.kind;
          params.emit({
            type: "error",
            sessionId: params.sessionId,
            turnId: params.turnId,
            code: warning.kind === "auth" ? "AUTH_REQUIRED" : "QUOTA_EXHAUSTED",
            message: warning.message,
          });
        }
      }

      return {
        externalSessionId: slot.externalSessionId,
        aborted,
      };
    } catch (err) {
      if (isAuthRequiredError(err)) {
        turnQuotaOrAuthError = "auth";
      } else if (isQuotaExhaustedError(err)) {
        turnQuotaOrAuthError = "quota";
      }
      if (slot.activeTurn?.aborted || params.signal.aborted) {
        turnAborted = true;
        return {
          externalSessionId: slot.externalSessionId,
          aborted: true,
        };
      }
      turnErrored = true;
      throw err;
    } finally {
      promptSettled = true;
      if (forceCloseTimer) {
        clearTimeout(forceCloseTimer);
        forceCloseTimer = null;
      }
      params.signal.removeEventListener("abort", onAbort);
      const hitWarning = Boolean(slot.activeTurn?.hitQuotaOrAuthWarning);
      const quotaWarningInfo = slot.activeTurn?.quotaOrAuthWarning ?? null;
      slot.activeTurn = null;
      slot.lastActivityAt = Date.now();
      this.syncSlotSubagentsFromTranscript(slot, false);
      this.stopSubagentPoller(slot);
      if (slot.hubMode) {
        this.finalizeRunningSubagents(
          slot,
          turnAborted ? "cancelled" : turnErrored ? "failed" : "completed",
          Date.now(),
        );
      }
      this.markAccountUsed(slot.accountId);
      this.invalidateQuotaCache(params.nodeId, slot.accountId);

      const cacheKey = this.cacheKeyFor(params.nodeId, slot.accountId);
      if (turnQuotaOrAuthError === "auth") {
        this.discoveredEmail.delete(cacheKey);
        this.probeCache.delete(cacheKey);
        this.persistCache();
        await this.recycleNodeSlots(cacheKey, "turn_auth_error");
      } else if (turnQuotaOrAuthError === "quota" || hitWarning) {
        if (turnQuotaOrAuthError === "quota" || quotaWarningInfo?.kind === "quota") {
          const resetMs = quotaWarningInfo?.resetAfterMs ?? DEFAULT_QUOTA_COOLDOWN_MS;
          this.accountQuotaCooldownUntil.set(cacheKey, Date.now() + resetMs);
        }
        // Recycle all idle ACP processes so switching accounts
        // immediately takes effect on the next turn and old processes cannot
        // refresh & overwrite credentials.
        await this.recycleNodeSlots(
          cacheKey,
          hitWarning ? "turn_quota_warning" : "turn_quota_error",
        );
      } else if (slot.hubMode) {
        if (!turnAborted && !turnErrored) {
          this.accountQuotaCooldownUntil.delete(cacheKey);
        }
        // Close Hub slot after turn completes so per-turn MCP bearer tokens can be cleanly revoked
        // and the next turn resumes via `session/resume` with fresh MCP credentials.
        await this.closeSession(params.sessionId);
      } else if (
        turnAborted ||
        slot.conn.isClosed ||
        (slot.recycleWhenIdle && !this.slotHasActiveWork(slot))
      ) {
        if (!turnAborted && !turnErrored) {
          this.accountQuotaCooldownUntil.delete(cacheKey);
        }
        await this.closeSession(params.sessionId);
      } else if (!turnAborted && !turnErrored) {
        this.accountQuotaCooldownUntil.delete(cacheKey);
      }

      if (this.slots.get(params.sessionId) === slot) {
        this.emitRuntimeState(slot);
      }
    }
  }

  resolvePermission(
    sessionId: string,
    requestId: string,
    optionId: string,
    allow: boolean,
  ): boolean {
    const slot = this.slots.get(sessionId);
    if (!slot) return false;
    const entry = slot.pendingPermissions.get(requestId);
    if (!entry) return false;
    slot.pendingPermissions.delete(requestId);
    entry.resolve({ optionId, allow });
    this.emitRuntimeState(slot);
    return true;
  }

  resolveElicitation(
    sessionId: string,
    requestId: string,
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
  ): boolean {
    const slot = this.slots.get(sessionId);
    if (!slot) return false;
    const entry = slot.pendingElicitations.get(requestId);
    if (!entry) return false;
    slot.pendingElicitations.delete(requestId);
    entry.resolve({ action, content });
    this.emitRuntimeState(slot);
    return true;
  }

  private cancelAllPendingInteractions(slot: AgySessionSlot): void {
    for (const [reqId, entry] of slot.pendingPermissions) {
      slot.pendingPermissions.delete(reqId);
      entry.resolve({ optionId: "reject_once", allow: false, cancelled: true });
    }
    for (const [reqId, entry] of slot.pendingElicitations) {
      slot.pendingElicitations.delete(reqId);
      entry.resolve({ action: "cancel" });
    }
  }

  private handleServerRequest(
    slot: AgySessionSlot,
    rpcId: number | string,
    method: string,
    params: Record<string, unknown>,
  ): void {
    slot.lastActivityAt = Date.now();
    const turnId = slot.activeTurn?.turnId ?? `agy-wakeup-${Date.now()}`;
    const emitTarget = (ev: StudioEvent) => {
      if (slot.activeTurn) {
        slot.activeTurn.emit(ev);
      } else {
        this.emitAutonomousEvent(slot, ev);
      }
    };

    if (method === "session/request_permission") {
      const requestId = `acp-perm-${String(rpcId)}-${Date.now()}`;
      const options = normalizePermissionOptions(params.options);
      const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
      if (slot.activeTurn?.aborted) {
        slot.conn.replyResult(rpcId, { outcome: { outcome: "cancelled" } });
        return;
      }
      const { toolName, summary } = formatAcpPermissionSummary(toolCall);

      if (slot.hubMode) {
        const structuredToolName =
          typeof toolCall.name === "string" && toolCall.name.trim()
            ? toolCall.name.trim()
            : toolName;
        const verdict = classifyHubAgyPermission(
          this.agyHome,
          toolCall,
          structuredToolName,
          slot.allowedMcpServers,
        );
        if (verdict === "deny") {
          const rejectOpt =
            options.find((o) => /reject|deny/i.test(o.kind) || /reject|deny/i.test(o.optionId)) ??
            undefined;
          slot.conn.replyResult(
            rpcId,
            rejectOpt
              ? { outcome: { outcome: "selected", optionId: rejectOpt.optionId } }
              : { outcome: { outcome: "cancelled" } },
          );
          emitTarget({
            type: "permission_request",
            sessionId: slot.sessionId,
            turnId,
            requestId,
            toolName,
            summary: `[Pure Hub blocked local VPS tool] ${summary}`,
            decision: "denied",
            options,
          });
          return;
        }
        const allowOpt =
          options.find((o) => /allow_always/i.test(o.kind)) ??
          options.find((o) => /allow/i.test(o.kind) || /allow/i.test(o.optionId)) ??
          options.find((o) => !/reject|deny|cancel/i.test(o.kind) && !/reject|deny/i.test(o.optionId)) ??
          options[0];
        const optionId = allowOpt?.optionId ?? "allow_once";
        slot.conn.replyResult(rpcId, {
          outcome: { outcome: "selected", optionId },
        });
        emitTarget({
          type: "permission_request",
          sessionId: slot.sessionId,
          turnId,
          requestId,
          toolName,
          summary,
          decision: "auto_allowed",
          options,
        });
        return;
      }

      if (slot.skipPermissions) {
        const allowOpt =
          options.find((o) => /allow_always/i.test(o.kind)) ??
          options.find((o) => /allow/i.test(o.kind) || /allow/i.test(o.optionId)) ??
          options.find((o) => !/reject|deny|cancel/i.test(o.kind) && !/reject|deny/i.test(o.optionId)) ??
          options[0];
        const optionId = allowOpt?.optionId ?? "allow_once";
        slot.conn.replyResult(rpcId, {
          outcome: { outcome: "selected", optionId },
        });
        emitTarget({
          type: "permission_request",
          sessionId: slot.sessionId,
          turnId,
          requestId,
          toolName,
          summary,
          decision: "auto_allowed",
          options,
        });
        return;
      }

      emitTarget({
        type: "permission_request",
        sessionId: slot.sessionId,
        turnId,
        requestId,
        toolName,
        summary,
        decision: "pending",
        options,
      });

      const entry: PendingPermissionEntry = {
        requestId,
        rpcId,
        turnId,
        toolName,
        options,
        resolve: ({ optionId, allow, cancelled }) => {
          if (cancelled) {
            slot.conn.replyResult(rpcId, {
              outcome: { outcome: "cancelled" },
            });
          } else {
            slot.conn.replyResult(rpcId, {
              outcome: { outcome: "selected", optionId },
            });
          }
          emitTarget({
            type: "permission_resolved",
            sessionId: slot.sessionId,
            turnId,
            requestId,
            decision: allow && !cancelled ? "allowed" : "denied",
            optionId,
          });
        },
      };
      slot.pendingPermissions.set(requestId, entry);
      this.emitRuntimeState(slot);
      return;
    }

    if (method === "elicitation/create") {
      if (slot.activeTurn?.aborted) {
        slot.conn.replyResult(rpcId, { action: "cancel" });
        return;
      }
      const requestId = `acp-elicit-${String(rpcId)}-${Date.now()}`;
      const message =
        typeof params.message === "string" && params.message.trim()
          ? params.message.trim()
          : "Antigravity is requesting additional information:";
      const mode = params.mode === "url" ? "url" : "form";
      const url = typeof params.url === "string" ? params.url : undefined;
      const fields = parseElicitationFields(params.requestedSchema);

      const elicitation: AgyPendingElicitation = {
        requestId,
        sessionId: slot.sessionId,
        turnId,
        message,
        mode,
        url,
        fields,
        createdAt: Date.now(),
        status: "pending",
      };

      emitTarget({
        type: "elicitation_request",
        sessionId: slot.sessionId,
        turnId,
        elicitation,
      });

      const entry: PendingElicitationEntry = {
        requestId,
        rpcId,
        turnId,
        elicitation,
        resolve: ({ action, content }) => {
          slot.conn.replyResult(rpcId, {
            action,
            ...(action === "accept" && content ? { content } : {}),
          });
          emitTarget({
            type: "elicitation_resolved",
            sessionId: slot.sessionId,
            turnId,
            requestId,
            status:
              action === "accept"
                ? "accepted"
                : action === "decline"
                  ? "declined"
                  : "cancelled",
          });
        },
      };
      slot.pendingElicitations.set(requestId, entry);
      this.emitRuntimeState(slot);
      return;
    }

    slot.conn.replyError(rpcId, -32601, `Method ${method} not supported by thin client`);
  }

  private emitAutonomousEvent(slot: AgySessionSlot, ev: StudioEvent): void {
    if (!slot.autonomousWakeupActive) {
      slot.autonomousWakeupActive = true;
      this.emitRuntimeState(slot);
    }
    this.callbacks.onAutonomousEvent?.(slot.sessionId, ev);
    this.scheduleAutonomousSettle(slot);
  }

  private scheduleAutonomousSettle(slot: AgySessionSlot): void {
    if (slot.autonomousSettleTimer) {
      clearTimeout(slot.autonomousSettleTimer);
      slot.autonomousSettleTimer = null;
    }
    // Keep autonomous wakeup turn open while tools or interactions are still active
    if (
      slot.autonomousOpenTools.size > 0 ||
      slot.pendingPermissions.size > 0 ||
      slot.pendingElicitations.size > 0
    ) {
      return;
    }
    slot.autonomousSettleTimer = setTimeout(() => {
      this.settleAutonomousWakeup(slot);
    }, AUTONOMOUS_SETTLE_IDLE_MS);
    slot.autonomousSettleTimer.unref?.();
  }

  private settleAutonomousWakeup(slot: AgySessionSlot, allowRecycle = true): void {
    if (slot.autonomousSettleTimer) {
      clearTimeout(slot.autonomousSettleTimer);
      slot.autonomousSettleTimer = null;
    }
    if (!slot.autonomousWakeupActive) return;
    slot.autonomousWakeupActive = false;
    slot.autonomousOpenTools.clear();
    this.callbacks.onAutonomousSettled?.(slot.sessionId);
    if (allowRecycle && slot.recycleWhenIdle && !this.slotHasActiveWork(slot)) {
      void this.closeSession(slot.sessionId);
      return;
    }
    this.emitRuntimeState(slot);
  }

  private handleNotification(
    slot: AgySessionSlot,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (method !== "session/update") return;
    slot.lastActivityAt = Date.now();

    const update = (params.update ?? params) as Record<string, unknown>;
    const updateType = String(update.sessionUpdate ?? update.type ?? "");

    // Non-turn metadata notifications (always processed even when idle)
    if (updateType === "config_option_update") {
      slot.configOptions = normalizeConfigOptions(update.configOptions);
      this.emitRuntimeState(slot);
      return;
    }
    if (updateType === "available_commands_update") {
      slot.availableCommands = normalizeAvailableCommands(update.availableCommands);
      this.emitRuntimeState(slot);
      return;
    }
    if (updateType === "session_info_update") {
      const title = typeof update.title === "string" ? update.title.trim() : "";
      if (title) {
        this.callbacks.onSessionTitleUpdated?.(slot.sessionId, title);
      }
      return;
    }

    if (slot.activeTurn?.aborted) {
      return;
    }

    const turnId = slot.activeTurn?.turnId ?? "autonomous";
    const emit = (ev: StudioEvent) => {
      if (slot.activeTurn) {
        slot.activeTurn.emit(ev);
      } else {
        this.emitAutonomousEvent(slot, ev);
      }
    };

    const content = update.content as { type?: string; text?: string } | undefined;

    if (updateType === "agent_thought_chunk" && typeof content?.text === "string" && content.text) {
      emit({
        type: "thinking_delta",
        sessionId: slot.sessionId,
        turnId,
        delta: content.text,
        blockId: typeof update.messageId === "string" ? `think-${update.messageId}` : undefined,
      });
      return;
    }

    if (updateType === "agent_message_chunk" && typeof content?.text === "string" && content.text) {
      if (slot.activeTurn) {
        const nextTail = `${slot.activeTurn.recentTextTail}${content.text}`;
        slot.activeTurn.recentTextTail =
          nextTail.length > RECENT_TEXT_TAIL_MAX_CHARS
            ? nextTail.slice(-RECENT_TEXT_TAIL_MAX_CHARS)
            : nextTail;
        const warnInfo = extractQuotaOrAuthWarning(slot.activeTurn.recentTextTail);
        if (warnInfo) {
          slot.activeTurn.hitQuotaOrAuthWarning = true;
          if (
            !slot.activeTurn.quotaOrAuthWarning ||
            warnInfo.message.length >= slot.activeTurn.quotaOrAuthWarning.message.length
          ) {
            slot.activeTurn.quotaOrAuthWarning = warnInfo;
          }
        }
        if (slot.activeTurn.recentTextTail.includes("file://")) {
          // Only match delimited `file://` links during streaming so a URL split across
          // two chunks never registers a truncated half-path as a phantom artifact.
          const completeUrls = [
            ...slot.activeTurn.recentTextTail.matchAll(
              /file:\/\/(?:localhost)?(?:\/[^\s"'`<>)\]]+|[A-Za-z]:[\\/][^\s"'`<>)\]]+)(?=[\s"'`<>)\]])/gi,
            ),
          ].map((m) => m[0]);
          if (completeUrls.length > 0) {
            const linked = extractArtifactPathsFromText(completeUrls.join("\n"), {
              externalSessionId: slot.externalSessionId,
              fileUrlsOnly: true,
            });
            if (
              this.recordSlotArtifacts(
                slot,
                linked,
                Date.now(),
                slot.externalSessionId ? { strictBrainSessionId: slot.externalSessionId } : undefined,
              )
            ) {
              this.emitRuntimeState(slot);
            }
          }
        }
      }
      emit({
        type: "text_delta",
        sessionId: slot.sessionId,
        turnId,
        delta: content.text,
        blockId: typeof update.messageId === "string" ? `msg-${update.messageId}` : undefined,
      });
      return;
    }

    if (updateType === "tool_call") {
      const toolCallId = String(update.toolCallId ?? `acp-tool-${Date.now()}`);
      const rawTitle = String(update.title ?? update.name ?? update.kind ?? "tool");
      const rawKind = typeof update.kind === "string" ? update.kind : undefined;
      let rawInput = update.rawInput ?? {};
      if (
        rawInput &&
        typeof rawInput === "object" &&
        !Array.isArray(rawInput) &&
        Object.keys(rawInput as Record<string, unknown>).length === 0 &&
        Array.isArray(update.locations) &&
        update.locations[0] &&
        typeof (update.locations[0] as Record<string, unknown>).path === "string"
      ) {
        rawInput = { Path: (update.locations[0] as Record<string, unknown>).path };
      }
      const mcpCall = extractAcpMcpCall(rawInput);
      const displayInput = mcpCall ? mcpCall.argumentsObj : rawInput;
      const toolName = resolveAcpToolName(
        { kind: rawKind, title: update.title, name: update.name, rawInput },
        rawTitle,
      );
      const now = Date.now();
      slot.toolMetaByCallId.set(toolCallId, {
        name: toolName,
        rawTitle,
        kind: rawKind,
        input: displayInput,
        startedAt: now,
      });
      if (!slot.activeTurn) {
        slot.autonomousOpenTools.add(toolCallId);
      }

      this.trackToolStart(slot, toolCallId, toolName, displayInput, update.locations, now);
      emit({
        type: "tool_call",
        sessionId: slot.sessionId,
        turnId,
        toolCallId,
        toolName,
        input: displayInput,
      });
      return;
    }

    if (updateType === "tool_call_update") {
      const toolCallId = String(update.toolCallId ?? "");
      if (!toolCallId) return;
      const status = String(update.status ?? "");
      const meta = slot.toolMetaByCallId.get(toolCallId);
      const hasUpdateInput =
        update.rawInput !== undefined &&
        !(
          typeof update.rawInput === "object" &&
          update.rawInput !== null &&
          !Array.isArray(update.rawInput) &&
          Object.keys(update.rawInput as Record<string, unknown>).length === 0
        );
      let rawInput = hasUpdateInput ? update.rawInput : (meta?.input ?? update.rawInput ?? {});
      if (
        rawInput &&
        typeof rawInput === "object" &&
        !Array.isArray(rawInput) &&
        Object.keys(rawInput as Record<string, unknown>).length === 0 &&
        Array.isArray(update.locations) &&
        update.locations[0] &&
        typeof (update.locations[0] as Record<string, unknown>).path === "string"
      ) {
        rawInput = { Path: (update.locations[0] as Record<string, unknown>).path };
      }
      const mcpCall = extractAcpMcpCall(rawInput);
      const displayInput = mcpCall ? mcpCall.argumentsObj : rawInput;
      const toolName = resolveAcpToolName(
        {
          kind: update.kind ?? meta?.kind,
          title: update.title ?? meta?.rawTitle,
          name: update.name,
          rawInput,
        },
        meta?.name,
      );
      let inputChanged = false;
      if (hasUpdateInput) {
        try {
          inputChanged =
            !meta ||
            toolName !== meta.name ||
            JSON.stringify(displayInput ?? {}) !== JSON.stringify(meta.input ?? {});
        } catch {
          inputChanged = true;
        }
      }
      if (meta) {
        slot.toolMetaByCallId.set(toolCallId, {
          ...meta,
          name: toolName,
          input: displayInput,
        });
      }

      if (inputChanged) {
        emit({
          type: "tool_call",
          sessionId: slot.sessionId,
          turnId,
          toolCallId,
          toolName,
          input: displayInput,
        });
        if (status !== "completed" && status !== "failed" && status !== "cancelled") {
          const now = Date.now();
          let lateChanged = false;
          if (toolName.toLowerCase().includes("send_message")) {
            lateChanged = this.applySendMessageAction(slot, displayInput, now);
          } else if (toolName.toLowerCase().includes("manage_subagents")) {
            lateChanged = this.applyManageSubagentsAction(slot, displayInput, now);
            if (!this.hasRunningSubagents(slot)) {
              this.stopSubagentPoller(slot);
            }
          }
          if (lateChanged) this.emitRuntimeState(slot);
        }
      }

      // Check for newly discovered artifact paths on in_progress or completed updates
      this.trackArtifactLocations(slot, toolName, displayInput, update.locations);

      if (status === "completed" || status === "failed" || status === "cancelled") {
        const output = formatAcpToolOutput(update.rawOutput, update.content);
        const isError = status === "failed";
        this.trackToolCompletion(slot, toolCallId, toolName, displayInput, output, status);
        slot.autonomousOpenTools.delete(toolCallId);
        emit({
          type: "tool_result",
          sessionId: slot.sessionId,
          turnId,
          toolCallId,
          toolName,
          output,
          isError,
        });
      }
      return;
    }

    if (updateType === "usage_update" || updateType === "usage") {
      const usage = this.extractUsageMetrics(update, slot);
      if (usage) {
        emit({
          type: "usage",
          sessionId: slot.sessionId,
          turnId,
          usage,
        });
      }
      return;
    }

    if (updateType === "plan") {
      // Agent plan update (e.g. step checklist) — emit as concise status note
      const entries = Array.isArray(update.entries) ? update.entries : [];
      const activeStep = entries.find(
        (e) => e && typeof e === "object" && (e as Record<string, unknown>).status === "in_progress",
      ) as Record<string, unknown> | undefined;
      if (activeStep && typeof activeStep.content === "string") {
        emit({
          type: "status",
          sessionId: slot.sessionId,
          turnId,
          message: activeStep.content.slice(0, 140),
        });
      }
    }
  }

  private trackArtifactLocations(
    slot: AgySessionSlot,
    toolName: string,
    rawInput: unknown,
    locations: unknown,
  ): void {
    const foundPaths = extractArtifactPathsFromTool(toolName, rawInput, locations, {
      externalSessionId: slot.externalSessionId,
    });
    if (foundPaths.length === 0) return;
    const now = Date.now();
    if (this.recordSlotArtifacts(slot, foundPaths, now)) {
      this.emitRuntimeState(slot);
    }
  }

  private trackToolStart(
    slot: AgySessionSlot,
    toolCallId: string,
    toolName: string,
    rawInput: unknown,
    locations: unknown,
    now: number,
  ): void {
    let changed = false;

    if (isSubagentToolName(toolName)) {
      const rec =
        rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
          ? (rawInput as Record<string, unknown>)
          : {};
      const subagentsList = Array.isArray(rec.Subagents) ? rec.Subagents : null;
      if (subagentsList && subagentsList.length > 0) {
        subagentsList.forEach((entry, idx) => {
          const item = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
          const id = `${toolCallId}:${idx}`;
          slot.subagents.set(id, {
            id,
            toolCallId,
            role: String(item.Role ?? item.role ?? item.TypeName ?? "Subagent"),
            typeName: typeof item.TypeName === "string" ? item.TypeName : undefined,
            model: typeof item.Model === "string" ? item.Model : undefined,
            promptPreview:
              typeof item.Prompt === "string" ? item.Prompt.slice(0, 160) : undefined,
            status: "running",
            startedAt: now,
          });
        });
      } else {
        slot.subagents.set(toolCallId, {
          id: toolCallId,
          toolCallId,
          role: String(rec.Role ?? rec.role ?? rec.name ?? toolName),
          typeName: typeof rec.TypeName === "string" ? rec.TypeName : undefined,
          model: typeof rec.Model === "string" ? rec.Model : undefined,
          promptPreview:
            typeof rec.Prompt === "string"
              ? rec.Prompt.slice(0, 160)
              : typeof rec.prompt === "string"
                ? rec.prompt.slice(0, 160)
                : undefined,
          status: "running",
          startedAt: now,
        });
      }
      changed = true;
      this.ensureSubagentTranscriptPoller(slot, false);
    } else if (isScheduleToolName(toolName)) {
      const rec =
        rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
          ? (rawInput as Record<string, unknown>)
          : {};
      slot.tasks.set(toolCallId, {
        id: toolCallId,
        toolCallId,
        kind: "timer",
        title: String(rec.summary ?? rec.prompt ?? toolName).slice(0, 120),
        status: "running",
        startedAt: now,
      });
      changed = true;
    } else if (toolName.toLowerCase().includes("send_message")) {
      if (this.applySendMessageAction(slot, rawInput, now)) {
        changed = true;
      }
    } else if (toolName.toLowerCase().includes("manage_subagents")) {
      if (this.applyManageSubagentsAction(slot, rawInput, now)) {
        changed = true;
      }
      if (!this.hasRunningSubagents(slot)) {
        this.stopSubagentPoller(slot);
      }
    }

    this.trackArtifactLocations(slot, toolName, rawInput, locations);
    if (changed) this.emitRuntimeState(slot);
  }

  private trackToolCompletion(
    slot: AgySessionSlot,
    toolCallId: string,
    toolName: string,
    rawInput: unknown,
    output: string,
    status: string,
  ): void {
    const now = Date.now();
    let changed = false;
    const isError = status === "failed";
    const isCancelled = status === "cancelled";

    // Check if a run_command transitioned into a native Antigravity background task
    if (isCommandToolName(toolName)) {
      const bgTaskId = extractBackgroundTaskId(output);
      if (bgTaskId) {
        const rec =
          rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
            ? (rawInput as Record<string, unknown>)
            : {};
        const cmd =
          typeof rec.CommandLine === "string"
            ? rec.CommandLine
            : typeof rec.command === "string"
              ? rec.command
              : toolName;
        slot.tasks.set(bgTaskId, {
          id: bgTaskId,
          toolCallId,
          kind: "command",
          title: cmd.slice(0, 100),
          command: cmd,
          status: "running",
          startedAt: now,
        });
        changed = true;
      }
    }

    // If manage_task killed or reported a background task finished, update its state
    if (toolName.toLowerCase().includes("manage_task")) {
      const rec =
        rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
          ? (rawInput as Record<string, unknown>)
          : {};
      const taskId = typeof rec.TaskId === "string" ? rec.TaskId : undefined;
      const action = typeof rec.Action === "string" ? rec.Action : undefined;
      if (taskId && slot.tasks.has(taskId)) {
        const task = slot.tasks.get(taskId)!;
        if (action === "kill") {
          task.status = "cancelled";
          task.finishedAt = now;
          changed = true;
        } else if (/exited|completed|finished|failed/i.test(output)) {
          task.status = /failed|exit code [1-9]/i.test(output) ? "failed" : "completed";
          task.finishedAt = now;
          changed = true;
        }
      }
    }

    if (!isError && !isCancelled && toolName.toLowerCase().includes("manage_subagents")) {
      if (this.applyManageSubagentsAction(slot, rawInput, now)) {
        changed = true;
      }
    }

    if (!isError && !isCancelled && toolName.toLowerCase().includes("send_message")) {
      const startedAt = slot.toolMetaByCallId.get(toolCallId)?.startedAt ?? now;
      if (this.applySendMessageAction(slot, rawInput, startedAt)) {
        changed = true;
      }
    }

    // Update tracked subagents
    for (const sub of slot.subagents.values()) {
      if (sub.toolCallId === toolCallId) {
        const convId = extractSubagentConversationId(output);
        if (convId) {
          this.bindSubagentConversationId(slot, sub.id, convId);
        }
        const stillBackground = isBackgroundSubagentLaunch(toolName, output, isError, isCancelled);
        if (stillBackground) {
          this.ensureSubagentTranscriptPoller(slot, true);
        } else {
          sub.status = isCancelled ? "cancelled" : isError ? "failed" : "completed";
          sub.finishedAt = now;
          sub.summary = output.slice(0, 240);
          changed = true;
        }
      }
    }

    if (this.hasRunningSubagents(slot)) {
      if (this.syncSlotSubagentsFromTranscript(slot, false)) {
        changed = true;
      }
    } else {
      this.stopSubagentPoller(slot);
    }

    // Check output of mutating/command/image tools for newly created brain artifacts
    if (!/^(?:read_file|view_file|search|grep|glob|list_dir|find_by_name)$/i.test(toolName.trim())) {
      const outputArtifacts = extractArtifactPathsFromText(output, {
        externalSessionId: slot.externalSessionId,
      });
      if (
        this.recordSlotArtifacts(
          slot,
          outputArtifacts,
          now,
          slot.externalSessionId ? { strictBrainSessionId: slot.externalSessionId } : undefined,
        )
      ) {
        changed = true;
      }
    }

    if (changed) this.emitRuntimeState(slot);
  }

  private extractUsageMetrics(
    payload: Record<string, unknown>,
    slot?: AgySessionSlot,
  ): UsageMetrics | null {
    const rawCandidate = payload.usage ?? payload._meta;
    const raw =
      rawCandidate && typeof rawCandidate === "object" && !Array.isArray(rawCandidate)
        ? (rawCandidate as Record<string, unknown>)
        : undefined;

    const readNum = (obj: Record<string, unknown> | undefined, keys: string[]): number | undefined => {
      if (!obj) return undefined;
      for (const k of keys) {
        const val = obj[k];
        if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
          return val;
        }
      }
      return undefined;
    };

    const used = readNum(payload, ["used"]) ?? readNum(raw, ["used"]);
    const size = readNum(payload, ["size", "contextWindow", "contextWindowSize"]) ??
      readNum(raw, ["size", "contextWindow", "contextWindowSize"]);

    if (slot) {
      if (used !== undefined) {
        slot.lastContextUsedTokens = used;
      }
      if (size !== undefined && size > 0) {
        slot.lastContextWindowTokens = size;
      }
    }

    const uncachedInput = readNum(raw, ["inputTokens", "input_tokens"]);
    const outputTokens = readNum(raw, ["outputTokens", "output_tokens"]);
    const cachedTokens = readNum(raw, ["cachedReadTokens", "cachedTokens", "cached_tokens"]);
    const cacheWriteTokens = readNum(raw, [
      "cachedWriteTokens",
      "cacheWriteTokens",
      "cache_creation_input_tokens",
    ]);
    const totalTokens = readNum(raw, ["totalTokens", "total_tokens"]);

    let inputTokens: number | undefined;
    if (uncachedInput !== undefined || cachedTokens !== undefined || cacheWriteTokens !== undefined) {
      const baseIn = uncachedInput ?? 0;
      const cacheRead = cachedTokens ?? 0;
      const cacheWrite = cacheWriteTokens ?? 0;
      // ACP `PromptResponse.usage` keeps `inputTokens` disjoint from `cachedReadTokens` /
      // `cachedWriteTokens` (totalTokens = input + output + cachedRead + cachedWrite).
      // Normalize `inputTokens` to total input so cache hit rates stay within 0..100%.
      const inclusiveTotal = baseIn + (outputTokens ?? 0);
      const disjointTotal = baseIn + cacheRead + cacheWrite + (outputTokens ?? 0);
      const alreadyInclusive =
        totalTokens !== undefined &&
        cacheRead > 0 &&
        Math.abs(totalTokens - inclusiveTotal) <= 5 &&
        Math.abs(totalTokens - disjointTotal) > 5;
      inputTokens = alreadyInclusive ? baseIn : baseIn + cacheRead + cacheWrite;
    }

    const contextUsedTokens = used ?? slot?.lastContextUsedTokens;
    const contextWindowTokens =
      (size !== undefined && size > 0 ? size : undefined) ?? slot?.lastContextWindowTokens;

    if (
      inputTokens === undefined &&
      outputTokens === undefined &&
      cachedTokens === undefined &&
      cacheWriteTokens === undefined &&
      contextUsedTokens === undefined &&
      contextWindowTokens === undefined
    ) {
      return null;
    }

    return {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(cachedTokens !== undefined ? { cachedTokens } : {}),
      ...(cacheWriteTokens !== undefined && cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      ...(contextUsedTokens !== undefined ? { contextUsedTokens } : {}),
      ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
      totalCostNote: "Antigravity ACP (native)",
    };
  }

  private handleSlotClosed(
    slot: AgySessionSlot,
    info: { exitCode?: number; error?: string; stderr: string },
  ): void {
    this.stopSubagentPoller(slot);
    this.finalizeRunningSubagents(slot, "cancelled", Date.now());
    this.cancelAllPendingInteractions(slot);
    if (slot.autonomousWakeupActive) {
      this.settleAutonomousWakeup(slot, false);
    }
    // Only delete if still the active slot for this session
    if (this.slots.get(slot.sessionId) === slot) {
      this.slots.delete(slot.sessionId);
    }
    this.loggerBus?.info(
      "agent",
      "agy.slot_closed",
      `Antigravity ACP process closed for session ${slot.sessionId} (node=${slot.nodeId}, code=${String(info.exitCode ?? -1)})`,
      { sessionId: slot.sessionId, data: { error: info.error } },
    );
    this.emitRuntimeState(slot);
  }

  private initSubagentTranscriptState(slot: AgySessionSlot): void {
    if (!slot.hubMode || !slot.externalSessionId) return;
    const brainRoot = getAgyHubBrainRoot(slot.profileHome || this.agyHome);
    if (
      !slot.subagentTranscriptState ||
      slot.subagentTranscriptState.externalSessionId !== slot.externalSessionId ||
      slot.subagentTranscriptState.brainRoot !== brainRoot
    ) {
      slot.subagentTranscriptState = createSubagentTranscriptState(
        brainRoot,
        slot.externalSessionId,
        true,
      );
    }
  }

  private stopSubagentPoller(slot: AgySessionSlot): void {
    if (slot.subagentPollTimer) {
      clearInterval(slot.subagentPollTimer);
      slot.subagentPollTimer = null;
    }
    if (slot.subagentFastSyncTimer) {
      clearTimeout(slot.subagentFastSyncTimer);
      slot.subagentFastSyncTimer = null;
    }
  }

  private hasRunningSubagents(slot: AgySessionSlot): boolean {
    for (const s of slot.subagents.values()) {
      if (s.status === "running") return true;
    }
    return false;
  }

  private bindSubagentConversationId(slot: AgySessionSlot, subId: string, convId: string): void {
    const normalized = convId.trim().toLowerCase();
    if (!normalized) return;
    slot.subagentConvIdByKey.set(subId, normalized);
    slot.subagentKeyByConvId.set(normalized, subId);
  }

  private syncSlotSubagentsFromTranscript(slot: AgySessionSlot, emitIfChanged = true): boolean {
    if (!slot.hubMode || !slot.subagentTranscriptState) return false;
    const changed = syncSubagentsFromTranscript(
      slot.subagentTranscriptState,
      slot.subagents,
      slot.subagentConvIdByKey,
      slot.subagentKeyByConvId,
    );
    if (!this.hasRunningSubagents(slot)) {
      this.stopSubagentPoller(slot);
    }
    if (changed && emitIfChanged) {
      this.emitRuntimeState(slot);
    }
    return changed;
  }

  private ensureSubagentTranscriptPoller(slot: AgySessionSlot, scheduleFastSync = false): void {
    if (!slot.hubMode || !slot.externalSessionId) return;
    this.initSubagentTranscriptState(slot);
    if (!slot.subagentTranscriptState) return;

    if (!slot.subagentPollTimer && this.hasRunningSubagents(slot)) {
      slot.subagentPollTimer = setInterval(() => {
        this.syncSlotSubagentsFromTranscript(slot, true);
      }, SUBAGENT_TRANSCRIPT_POLL_MS);
      slot.subagentPollTimer.unref?.();
    }

    if (scheduleFastSync && !slot.subagentFastSyncTimer) {
      slot.subagentFastSyncTimer = setTimeout(() => {
        slot.subagentFastSyncTimer = null;
        this.syncSlotSubagentsFromTranscript(slot, true);
      }, SUBAGENT_FAST_SYNC_MS);
      slot.subagentFastSyncTimer.unref?.();
    }
  }

  private applySendMessageAction(
    slot: AgySessionSlot,
    rawInput: unknown,
    startedAt: number,
  ): boolean {
    const rec =
      rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)
        : null;
    if (!rec) return false;
    const recipient = String(rec.Recipient ?? rec.recipient ?? "").trim().toLowerCase();
    if (!recipient) return false;
    const subKey = slot.subagentKeyByConvId.get(recipient);
    const sub = subKey ? slot.subagents.get(subKey) : undefined;
    if (!sub || sub.status === "running") return false;
    if (sub.finishedAt !== undefined && sub.finishedAt >= startedAt) return false;
    sub.status = "running";
    sub.finishedAt = undefined;
    this.ensureSubagentTranscriptPoller(slot, false);
    return true;
  }

  private applyManageSubagentsAction(
    slot: AgySessionSlot,
    rawInput: unknown,
    now: number,
  ): boolean {
    const rec =
      rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)
        : null;
    if (!rec) return false;
    const action = String(rec.Action ?? rec.action ?? "").trim().toLowerCase();
    let changed = false;
    if (action === "kill_all") {
      for (const sub of slot.subagents.values()) {
        if (sub.status === "running") {
          sub.status = "cancelled";
          sub.finishedAt = now;
          changed = true;
        }
      }
      return changed;
    }
    if (action === "kill") {
      const ids = Array.isArray(rec.ConversationIds)
        ? rec.ConversationIds
        : Array.isArray(rec.conversationIds)
          ? rec.conversationIds
          : [];
      for (const rawId of ids) {
        if (typeof rawId !== "string") continue;
        const trimmed = rawId.trim();
        if (!trimmed) continue;
        const subKey = slot.subagentKeyByConvId.get(trimmed.toLowerCase());
        const sub = (subKey ? slot.subagents.get(subKey) : undefined) ?? slot.subagents.get(trimmed);
        if (sub && sub.status === "running") {
          sub.status = "cancelled";
          sub.finishedAt = now;
          changed = true;
        }
      }
    }
    return changed;
  }

  private finalizeRunningSubagents(
    slot: AgySessionSlot,
    finalStatus: "completed" | "failed" | "cancelled",
    now: number,
  ): boolean {
    let changed = false;
    for (const sub of slot.subagents.values()) {
      if (sub.status === "running") {
        sub.status = finalStatus;
        sub.finishedAt = now;
        changed = true;
      }
    }
    return changed;
  }

  private sweepIdleSlots(): void {
    const now = Date.now();
    for (const [sessionId, slot] of this.slots) {
      if (this.slotHasActiveWork(slot)) continue;
      if (!slot.recycleWhenIdle && now - slot.lastActivityAt < SESSION_IDLE_TTL_MS) continue;
      void this.closeSession(sessionId);
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    const slot = this.slots.get(sessionId);
    if (!slot) return;
    this.slots.delete(sessionId);
    this.stopSubagentPoller(slot);
    this.finalizeRunningSubagents(slot, "cancelled", Date.now());
    this.cancelAllPendingInteractions(slot);
    if (slot.autonomousSettleTimer) {
      clearTimeout(slot.autonomousSettleTimer);
      slot.autonomousSettleTimer = null;
    }
    if (slot.externalSessionId && slot.supportsClose && !slot.conn.isClosed) {
      await slot.conn
        .sendRequest("session/close", { sessionId: slot.externalSessionId }, 3_000)
        .catch(() => {});
    }
    slot.conn.close();
    // Notify UI immediately so disconnected sessions drop stale configOptions/models
    this.emitRuntimeState(slot);
  }

  private clearActiveHubLoginHandle(): void {
    if (this.activeHubLoginTimer) {
      clearTimeout(this.activeHubLoginTimer);
      this.activeHubLoginTimer = null;
    }
    const child = this.activeHubLoginChild;
    this.activeHubLoginChild = null;
    this.activeHubLoginDone = null;
    if (child && child.exitCode === null) {
      killProcessTree(child);
    }
  }

  private discardPendingHubLoginProfile(): void {
    if (this.activeHubLoginIsNew && this.activeHubLoginAccountId) {
      this.profileStore.discardPendingProfile(this.activeHubLoginAccountId);
    }
    this.activeHubLoginAccountId = null;
    this.activeHubLoginLabel = undefined;
    this.activeHubLoginIsNew = false;
  }

  /**
   * Starts headless Google OAuth login (`agy login --no-browser`) on the Hub
   * routed through the fail-closed Egress Proxy and captures the sign-in URL.
   * Supports adding a new isolated account profile (`addNew: true`) or re-authenticating an existing one.
   */
  async startHubLogin(opts?: {
    accountId?: string;
    label?: string;
    addNew?: boolean;
  }): Promise<{ login: AgyHubLoginState }> {
    if (!this.hubMode) {
      throw new Error("Centralized Hub login is only available when AGY runs in Hub mode.");
    }
    const binary = this.resolveHubBinary();
    if (!binary) {
      throw new Error("Binary `agy` is not installed on the Hub server.");
    }

    this.clearActiveHubLoginHandle();
    this.discardPendingHubLoginProfile();

    const targetAccountId = opts?.accountId?.trim()
      ? opts.accountId.trim()
      : opts?.addNew
        ? this.profileStore.allocateNewAccountId()
        : (this.profileStore.getDefaultAccountId() ?? this.profileStore.allocateNewAccountId());
    const isNew = !this.profileStore.getAccount(targetAccountId);
    const { agyHome, env } = await this.prepareHubExecEnv(targetAccountId);

    this.activeHubLoginAccountId = targetAccountId;
    this.activeHubLoginLabel = opts?.label?.trim() || undefined;
    this.activeHubLoginIsNew = isNew;

    const child = spawn(...nativeCommand(binary, ["login", "--no-browser"], env), {
      cwd: agyHome,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.activeHubLoginChild = child;

    let combined = "";
    let resolvedUrl = false;
    let resolveUrl!: (url: string) => void;
    let rejectUrl!: (err: Error) => void;
    const urlPromise = new Promise<string>((resolve, reject) => {
      resolveUrl = resolve;
      rejectUrl = reject;
    });

    const urlTimer = setTimeout(() => {
      if (!resolvedUrl) {
        resolvedUrl = true;
        rejectUrl(new Error("Timed out waiting for Antigravity OAuth sign-in URL."));
      }
    }, 15_000);
    urlTimer.unref?.();

    const checkForUrl = () => {
      if (resolvedUrl) return;
      const match =
        /https:\/\/accounts\.google\.com\/[^\s"'<>]+/i.exec(combined) ??
        /https:\/\/[^\s"'<>]+oauth[^\s"'<>]*/i.exec(combined);
      if (match?.[0]) {
        resolvedUrl = true;
        clearTimeout(urlTimer);
        resolveUrl(match[0]);
      }
    };

    const donePromise = new Promise<{ exitCode: number | null; output: string }>((resolve) => {
      child.stdout.on("data", (chunk: Buffer | string) => {
        combined += chunk.toString();
        checkForUrl();
      });
      child.stderr.on("data", (chunk: Buffer | string) => {
        combined += chunk.toString();
        checkForUrl();
      });
      child.on("error", (err) => {
        if (!resolvedUrl) {
          resolvedUrl = true;
          clearTimeout(urlTimer);
          rejectUrl(err);
        }
        resolve({ exitCode: -1, output: `${combined}\n${err.message}`.trim() });
      });
      child.on("close", (code) => {
        if (!resolvedUrl) {
          resolvedUrl = true;
          clearTimeout(urlTimer);
          rejectUrl(
            new Error(combined.trim() || `agy login exited unexpectedly (code=${String(code)})`),
          );
        }
        if (this.activeHubLoginChild === child) {
          this.activeHubLoginChild = null;
          if (this.activeHubLoginTimer) {
            clearTimeout(this.activeHubLoginTimer);
            this.activeHubLoginTimer = null;
          }
          if (this.hubLoginState.status === "pending" && code !== 0) {
            this.hubLoginState = {
              ...this.hubLoginState,
              status: "failed",
              completedAt: Date.now(),
              error: combined.trim().slice(-500) || `agy login exited with code ${String(code)}`,
            };
            this.discardPendingHubLoginProfile();
          }
        }
        resolve({ exitCode: code, output: combined });
      });
    });
    this.activeHubLoginDone = donePromise;

    try {
      const authUrl = await urlPromise;
      if (this.activeHubLoginChild !== child) {
        if (child.exitCode === null) killProcessTree(child);
        throw new Error("Antigravity login flow was superseded by a newer request.");
      }
      this.hubLoginState = {
        status: "pending",
        accountId: targetAccountId,
        ...(this.activeHubLoginLabel ? { label: this.activeHubLoginLabel } : {}),
        authUrl,
        startedAt: Date.now(),
      };
      this.activeHubLoginTimer = setTimeout(() => {
        if (this.activeHubLoginChild === child && this.hubLoginState.status === "pending") {
          void this.cancelHubLogin();
        }
      }, HUB_LOGIN_TIMEOUT_MS);
      this.activeHubLoginTimer.unref?.();
      return { login: { ...this.hubLoginState } };
    } catch (err) {
      if (this.activeHubLoginChild === child) {
        this.clearActiveHubLoginHandle();
        this.discardPendingHubLoginProfile();
        this.hubLoginState = {
          status: "failed",
          completedAt: Date.now(),
          error: err instanceof Error ? err.message : String(err),
        };
      }
      throw err;
    }
  }

  /**
   * Submits the authorization code (or full callback URL) pasted by the user
   * to the pending Hub `agy login --no-browser` process.
   */
  async completeHubLogin(code: string): Promise<{ login: AgyHubLoginState; status: AgyNodeStatus }> {
    const trimmed = code.trim();
    if (!trimmed) {
      throw new Error("Authorization code is required.");
    }
    const child = this.activeHubLoginChild;
    const donePromise = this.activeHubLoginDone;
    const targetAccountId = this.activeHubLoginAccountId ?? "default";
    const label = this.activeHubLoginLabel;
    const isNew = this.activeHubLoginIsNew;
    if (!child || !donePromise || child.exitCode !== null) {
      throw new Error("Không có phiên đăng nhập Antigravity đang chờ. Bấm Đăng nhập lại trước.");
    }

    child.stdin?.write(`${trimmed}\n`);
    const res = await Promise.race([
      donePromise,
      new Promise<never>((_, reject) => {
        const t = setTimeout(
          () => reject(new Error("Timed out waiting for Antigravity to exchange authorization code.")),
          30_000,
        );
        t.unref?.();
      }),
    ]);

    this.clearActiveHubLoginHandle();
    if (res.exitCode !== 0) {
      this.discardPendingHubLoginProfile();
      const errMsg =
        res.output
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-3)
          .join(" ") || `agy login failed (exit ${String(res.exitCode)})`;
      this.hubLoginState = {
        status: "failed",
        completedAt: Date.now(),
        error: errMsg,
      };
      throw new Error(errMsg);
    }

    this.activeHubLoginAccountId = null;
    this.activeHubLoginLabel = undefined;
    this.activeHubLoginIsNew = false;

    // Register profile, then probe + fetch quota to capture email & tier
    this.profileStore.upsertAccount(
      { id: targetAccountId, ...(label ? { label } : {}) },
      { makeDefaultIfEmpty: true },
    );

    const cacheKey = `${HUB_CACHE_KEY}:${targetAccountId}`;
    this.probeCache.delete(cacheKey);
    this.quotaCache.delete(cacheKey);
    this.discoveredEmail.delete(cacheKey);
    await this.recycleNodeSlots(cacheKey, "hub_login_succeeded");
    this.persistCache();

    let finalAccountId = targetAccountId;
    const quotaRes = await this.getHubQuota(true, targetAccountId).catch(() => null);
    const loggedEmail = quotaRes?.accountEmail?.trim();

    // Dedup: if adding a new profile produced the same email as an existing account,
    // copy the fresh token into the existing profile so existing sessions stay attached.
    if (isNew && loggedEmail) {
      const existingDup = this.profileStore.findByEmail(loggedEmail);
      if (existingDup && existingDup.id !== targetAccountId) {
        const srcToken = path.join(
          this.profileStore.getProfileHome(targetAccountId),
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token-unified",
        );
        const dstHome = this.ensureSyncedHubProfileHome(
          this.profileStore.prepareProfileHome(existingDup.id),
        );
        const dstToken = path.join(
          dstHome,
          ".gemini",
          "antigravity-cli",
          "antigravity-oauth-token-unified",
        );
        try {
          if (fs.existsSync(srcToken)) {
            fs.copyFileSync(srcToken, dstToken);
            fs.chmodSync(dstToken, 0o600);
          }
        } catch {
          // ignore copy failure
        }
        this.probeCache.delete(cacheKey);
        this.quotaCache.delete(cacheKey);
        this.discoveredEmail.delete(cacheKey);
        this.profileStore.removeAccount(targetAccountId, { deleteProfileDir: true });
        finalAccountId = existingDup.id;
        if (label) {
          this.profileStore.renameAccount(finalAccountId, label);
        }
        const dstKey = `${HUB_CACHE_KEY}:${finalAccountId}`;
        this.probeCache.delete(dstKey);
        this.quotaCache.delete(dstKey);
        await this.recycleNodeSlots(dstKey, "hub_login_deduped");
        await this.getHubQuota(true, finalAccountId).catch(() => null);
      }
    }

    this.markAccountUsed(finalAccountId);

    this.hubLoginState = {
      status: "succeeded",
      accountId: finalAccountId,
      ...(label ? { label } : {}),
      completedAt: Date.now(),
    };

    const status = await this.probeHub(true, finalAccountId);
    return { login: { ...this.hubLoginState }, status };
  }

  async cancelHubLogin(): Promise<AgyHubLoginState> {
    this.clearActiveHubLoginHandle();
    this.discardPendingHubLoginProfile();
    this.hubLoginState = {
      ...this.hubLoginState,
      status: "cancelled",
      completedAt: Date.now(),
    };
    return { ...this.hubLoginState };
  }

  async setDefaultHubAccount(accountId: string): Promise<AgyNodeStatus> {
    if (!this.profileStore.setDefaultAccount(accountId)) {
      throw new Error(`Account "${accountId}" not found.`);
    }
    this.markAccountUsed(accountId);
    return this.probeHub(false, accountId);
  }

  async renameHubAccount(accountId: string, label: string | null): Promise<AgyNodeStatus> {
    const updated = this.profileStore.renameAccount(accountId, label);
    if (!updated) {
      throw new Error(`Account "${accountId}" not found.`);
    }
    return this.probeHub(false, accountId);
  }

  async logoutHub(accountId?: string): Promise<AgyNodeStatus> {
    this.clearActiveHubLoginHandle();
    this.discardPendingHubLoginProfile();
    this.hubLoginState = { status: "idle" };
    const targetId = accountId?.trim()
      ? accountId.trim()
      : (this.profileStore.getDefaultAccountId() ?? "default");
    const binary = this.resolveHubBinary();
    if (binary && this.hubMode) {
      try {
        const { agyHome, env } = await this.prepareHubExecEnv(targetId);
        await execFileAsync(...nativeCommand(binary, ["logout"], env), {
          cwd: agyHome,
          env,
          timeout: 15_000,
        }).catch(() => {});
      } catch {
        // still clean up profile if proxy/binary unavailable
      }
    }
    const cacheKey = `${HUB_CACHE_KEY}:${targetId}`;
    this.bgRefreshQueue.delete(`quota:${targetId}`);
    this.bgRefreshQueue.delete(`probe:${targetId}`);
    this.probeCache.delete(cacheKey);
    this.quotaCache.delete(cacheKey);
    this.discoveredEmail.delete(cacheKey);
    await this.recycleNodeSlots(cacheKey, "hub_logout");
    this.profileStore.removeAccount(targetId, { deleteProfileDir: targetId !== "default" });
    this.persistCache();
    return this.probeHub(true);
  }

  async shutdownAll(): Promise<void> {
    this.disposed = true;
    this.bgRefreshQueue.clear();
    this.bgRefreshAbortController?.abort();
    clearInterval(this.idleSweepTimer);
    this.clearActiveHubLoginHandle();
    await this.bgRefreshWorkerPromise?.catch(() => {});
    const ids = [...this.slots.keys()];
    await Promise.all(ids.map((id) => this.closeSession(id)));
  }
}
