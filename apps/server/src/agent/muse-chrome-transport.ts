import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CdpClient,
  isAllowedMuseUrl,
  isCheckpointUrl,
  validateMuseCdpUrl,
} from "./muse-cdp-client.js";
import {
  MuseThreadNotFoundError,
  type MuseInboundAttachment,
  type MuseMediaItem,
  type MuseQuotaSnapshot,
  type MuseTransport,
  type MuseTurnTransportCallbacks,
} from "./muse.js";

const MUSE_ORIGIN = "https://muse.ai";
const DOM_BINDING_NAME = "__kstudio_dom_event";
const IDLE_BINDING_NAME = "__kstudio_idle_dom_event";
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_MEDIA_PER_TURN = 8;
const MAX_MEDIA_CONCURRENCY = 2;
const MAX_TOTAL_MEDIA_BYTES_PER_TURN = 50 * 1024 * 1024;
const MAX_INBOUND_UPLOAD_BYTES = 25 * 1024 * 1024;
const DEFAULT_SETTLE_QUIET_MS = 900;
const DEFAULT_MCP_COOLDOWN_MS = 2_000;
const DEFAULT_BG_TASK_COOLDOWN_MS = 5_000;
const DEFAULT_BG_TASK_MAX_WAIT_MS = 180_000;
const DEFAULT_BG_DISCOVERY_GRACE_MS = 7_500;
const DEFAULT_GOAL_ACTIVITY_MAX_WAIT_MS = 300_000;
const DEFAULT_GOAL_ACTIVITY_HARD_CAP_MS = 600_000;
const MAX_SETTLED_ANCHORS = 20;
const MAX_IDLE_SYNC_RETRIES = 5;
const IDLE_SYNC_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000];
const MAX_ACTIVE_GOAL_KEYS = 64;
const DEFAULT_PROMOTION_GRACE_MS = 4_000;
const DEFAULT_POST_DISPATCH_ACK_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_RELOAD_MS = 5 * 60_000;
const DEFAULT_PRESENCE_HEARTBEAT_MS = 4 * 60_000;
const DEFAULT_CONN_WAKE_TIMEOUT_MS = 20_000;
const DEFAULT_STUCK_STOP_FAIL_FAST_MS = 20_000;
const DEFAULT_MAX_UNDELIVERED_AUTO_RETRIES = 1;
const DEFAULT_NAV_TIMEOUT_MS = 15_000;
const DEFAULT_COMPOSE_TIMEOUT_MS = 8_000;
const DEFAULT_SEND_TIMEOUT_MS = 4_000;
const DEFAULT_STOP_WAIT_MS = 4_000;
const DEFAULT_QUOTA_TIMEOUT_MS = 15_000;
const MAX_QUOTA_RSC_BYTES = 256 * 1024;
const MAX_QUOTA_CHUNK_BYTES = 8 * 1024 * 1024;
const HEARTBEAT_MS = 500;
const BRIDGE_THROTTLE_MS = 30;
const IDLE_WATCH_THROTTLE_MS = 500;
const IDLE_HEALTH_CHECK_MS = 5_000;
const IDLE_RECONNECT_BACKOFF_MS = [10_000, 30_000, 60_000];
const MAX_SIDEBAR_ROWS = 30;
const MAX_SEEN_EVENT_KEYS = 256;
const MAX_USER_PREVIEW_LEN = 4096;
const MAX_USER_TAIL_LEN = 200;
const MAX_IDLE_HEALTH_FAILURES = 2;
const WATCH_HEARTBEAT_EMIT_INTERVAL_MS = 30_000;
const PENDING_NEW_THREAD_GRACE_MS = 20_000;
const UUID_THREAD_RE =
  /^\/thread\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;
const GENERIC_THREAD_RE = /^\/thread\/([^/?#]+)/i;
const AUTH_META_LOGIN_RE = /^https:\/\/auth\.meta\.com\//i;
const ALLOWED_MEDIA_HOST_SUFFIXES = ["muse.ai", "fbcdn.net", "fbsbx.com"];

export const MUSE_DOM_SELECTORS = {
  log: '[role="log"][aria-label="Chat messages"]',
  messageItem: '[data-message-item="true"]',
  assistantBody: '[data-hatch-assistant-message-body="true"]',
  plainText: '[data-hatch-plain-text="true"]',
  composerRoot: '[data-hatch-composer-root="true"]',
  textarea: 'textarea[aria-label="Message"]',
  fileInput: '[data-hatch-composer-root="true"] input[type="file"]',
  actionSlot: "[data-hatch-composer-action-slot]",
  sendBtn:
    '[data-hatch-composer-action-slot="open"] button[aria-label="Send"], [data-hatch-composer-root="true"] button[data-pel-click="chat_send_message"]',
  stopBtn:
    'button[data-testid="hatch-composer-stop-button"], button[data-pel-click="chat_stop_response"]',
  switcherTrigger: '[data-testid="hatch-chat-switcher-trigger"]',
  sidePanel: '[data-testid="hatch-side-chats-panel-shell"]',
  newSideChatBtn: '[data-testid="hatch-chat-compose"]',
  unreadIndicator:
    '[data-testid="hatch-chat-switcher-unread-indicator"], [data-testid="hatch-side-chat-unread-indicator"]',
  shellReady: '[data-hatch-shell-content-state="ready"]',
  connectionStatus: '[data-hatch-connection-status-announcer="true"]',
  attachmentImg: '[data-testid="hatch-chat-attachment-presentation-image"] img',
  statusPanel: '[data-testid="hatch-status-panel-sliding-surface"]',
  browserTaskBannerHost: '[data-testid="hatch-browser-task-banner-host"]',
  browserTaskBannerMotion: '[data-testid="hatch-browser-task-banner-motion"]',
  inlineApprovalCard: '[data-testid="hatch-inline-approval-card"]',
} as const;

export class MuseChromeCheckpointError extends Error {
  readonly isAuthError = true;
  readonly code = "MUSE_CHROME_CHECKPOINT";

  constructor(
    message = "Chrome GUI chưa đăng nhập Muse hoặc đang dính checkpoint (mở VNC kiểm tra).",
  ) {
    super(message);
    this.name = "MuseChromeCheckpointError";
  }
}

export class MuseQuotaParseError extends Error {
  readonly code:
    | "payload_too_large"
    | "invalid_response"
    | "missing_percent_used"
    | "invalid_schema";

  constructor(
    code:
      | "payload_too_large"
      | "invalid_response"
      | "missing_percent_used"
      | "invalid_schema",
    message: string,
  ) {
    super(message);
    this.name = "MuseQuotaParseError";
    this.code = code;
  }
}

export interface MuseChromeForeignActivityEvent {
  kind:
    | "foreign_message"
    | "foreign_thread"
    | "foreign_main_chat"
    | "thread_deleted"
    | "unread_indicator";
  severity?: "critical" | "suspect";
  threadId?: string | null;
  messageId?: string | null;
  reason?: string;
  details?: Record<string, unknown>;
}

export interface SidebarRowSummary {
  idx: number;
  isMain: boolean;
  isCurrent: boolean;
  hasUnread: boolean;
  sig: string;
}

export interface SettledMuseTurnAnchor {
  accountId: string;
  studioSessionId: string;
  studioTurnId: string;
  threadId: string;
  sentUserMsgId: string | null;
  museTurnId: string | null;
  syncedAssistantIds: string[];
  assistantFingerprints: Record<string, string>;
  syncedMediaKeys: string[];
  syncedMediaBytes: number;
}

export interface MuseTurnAnchorCandidate {
  threadId: string;
  sentUserMsgId: string | null;
  museTurnId: string | null;
  syncedAssistantIds: string[];
  assistantFingerprints: Record<string, string>;
  syncedMediaKeys: string[];
  syncedMediaBytes: number;
}

export interface MuseLateAssistantMediaCandidate {
  src: string;
  item: MuseMediaItem;
}

export interface MuseLateAssistantSyncPayload {
  accountId: string;
  studioSessionId: string;
  studioTurnId: string;
  threadId: string;
  sentUserMsgId: string | null;
  museTurnId: string | null;
  assistants: Array<{
    id: string;
    text: string;
    fingerprint: string;
    isBgTask?: boolean;
    bgTaskState?: "working" | "terminal" | null;
  }>;
  media: MuseLateAssistantMediaCandidate[];
  turnReqId: string;
  signal: AbortSignal;
  isStillValid: () => boolean;
}

export interface MuseLateAssistantSyncResult {
  acceptedMediaSrcs?: string[];
  retryable?: boolean;
  ok?: boolean;
}

export interface ChromeCdpMuseTransportOptions {
  cdpUrl: string;
  accountId: string;
  stageDir?: string;
  onForeignActivity?: (info: MuseChromeForeignActivityEvent) => void;
  onWatchStatus?: (ev: {
    status: "initializing" | "watching" | "coverage_lost" | "off";
    reason?: string | null;
    lastEventAt?: number;
  }) => void;
  onLateAssistantBubbles?: (
    payload: MuseLateAssistantSyncPayload,
  ) => Promise<MuseLateAssistantSyncResult | void>;
  loadPersistedAnchor?: (opts: {
    accountId: string;
    threadId: string;
  }) => SettledMuseTurnAnchor | null | Promise<SettledMuseTurnAnchor | null>;
  settleQuietMs?: number;
  mcpPostToolCooldownMs?: number;
  bgTaskPostCooldownMs?: number;
  bgTaskMaxWaitMs?: number;
  bgTaskDiscoveryGraceMs?: number;
  goalActivityMaxWaitMs?: number;
  goalActivityHardCapMs?: number;
  promotionGraceMs?: number;
  postDispatchAckTimeoutMs?: number;
  idleReloadMs?: number;
  presenceHeartbeatMs?: number;
  connWakeTimeoutMs?: number;
  stuckStopFailFastMs?: number;
  maxUndeliveredAutoRetries?: number;
  idleReconnectBackoffMs?: number[];
  idleHealthCheckMs?: number;
  quotaTimeoutMs?: number;
  existingThreadHydrateMs?: number;
  clientFactory?: (cdpUrl: string) => CdpClient;
}

interface DomUserItem {
  id: string;
  busy: boolean;
  textPreview?: string;
  textLen?: number;
  textTail?: string;
  textHash?: string;
  deliveryError?: string;
  domIndex?: number;
}

interface DomAssistantItem {
  id: string;
  turnId: string | null;
  busy: boolean;
  streaming: boolean;
  isBgTask?: boolean;
  bgTaskState?: "working" | "terminal" | null;
  domIndex?: number;
  markdown: string;
  imageSrcs: string[];
}

export interface MusePendingApprovalInfo {
  key: string;
  ariaLabel: string | null;
  title: string;
  detail: string | null;
  isBackgroundSurface: boolean;
  actions: string[];
}

export function formatMuseApprovalStatusText(approval: MusePendingApprovalInfo): string {
  const subject = (approval.title || approval.ariaLabel || "").replace(/\s+/g, " ").trim();
  const actionHint =
    approval.actions.length > 0 ? ` [${approval.actions.slice(0, 4).join(" / ")}]` : "";
  const base = subject
    ? `Muse đang chờ duyệt trên Chrome (VNC): ${subject}${actionHint}`
    : `Muse đang chờ duyệt thao tác trên Chrome (VNC)${actionHint}.`;
  return base.length <= 240 ? base : `${base.slice(0, 239).trimEnd()}…`;
}

export interface MuseDomSnapshot {
  bridgeToken?: string;
  url: string;
  path: string;
  threadId: string | null;
  routeKey: string | null;
  slotState: string | null;
  hasStop: boolean;
  hasLogin: boolean;
  connStatus: string;
  unreadCount: number;
  sidebarRows?: SidebarRowSummary[];
  switcherUnread?: boolean;
  statusPanelOpen?: boolean;
  activeGoalKeys?: string[];
  activeGoalProgressSig?: string;
  hasBrowserBanner?: boolean;
  pendingApproval?: MusePendingApprovalInfo | null;
  userItems: DomUserItem[];
  assistantItems: DomAssistantItem[];
}

function isAuthCheckpointUrl(url: string): boolean {
  return isCheckpointUrl(url) || AUTH_META_LOGIN_RE.test(url);
}

function matchesExpectedPrompt(
  preview: string | undefined,
  expectedPromptNorm: string,
): boolean {
  if (expectedPromptNorm.length === 0 || typeof preview !== "string") return true;
  const norm = preview.replace(/\s+/g, " ").trim().slice(0, 120);
  if (norm.length === 0) return false;
  if (norm === expectedPromptNorm) return true;
  if (expectedPromptNorm.length >= 40 && norm.length >= 40) {
    const pfxExpected = expectedPromptNorm.slice(0, 40);
    const pfxNorm = norm.slice(0, 40);
    return norm.startsWith(pfxExpected) || expectedPromptNorm.startsWith(pfxNorm);
  }
  return false;
}

/**
 * Deterministic 64-bit (16-hex) dual-32bit hash (FNV-1a + DJB2) matching the
 * identical helper injected inside the Chrome DOM bridge script.
 */
function hashNormalizedPrompt(norm: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 5381;
  for (let i = 0; i < norm.length; i++) {
    const c = norm.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2, 33) ^ c;
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

function formatDeliveryErrorMessage(raw: string): string {
  if (/delivery not confirmed/i.test(raw)) {
    return 'Muse không xác nhận gửi tin nhắn ("Delivery not confirmed" — kết nối Noise/proxy tạm gián đoạn). Hãy kiểm tra thread trên Muse trước khi gửi lại để tránh gửi trùng.';
  }
  return "Muse báo lỗi không xác nhận gửi tin nhắn (kết nối Noise/proxy tạm gián đoạn). Hãy kiểm tra thread trên Muse trước khi gửi lại.";
}

/**
 * C1 / R2-C1: Strict admission matcher — NEVER accepts empty expected prompts,
 * 40-char prefix collisions, busy optimistic bubbles, delivery-error bubbles,
 * or middle-tampered long prompts.
 */
function matchesConfirmedPrompt(
  u: DomUserItem,
  expectedPromptFullNorm: string,
  expectedPromptHash?: string,
): boolean {
  if (u.busy) return false;
  if (u.deliveryError) return false;
  if (expectedPromptFullNorm.length === 0) return false;
  if (typeof u.textPreview !== "string") return false;
  const norm = u.textPreview.replace(/\s+/g, " ").trim();
  if (norm.length === 0) return false;
  const expectedHash = expectedPromptHash ?? hashNormalizedPrompt(expectedPromptFullNorm);
  if (expectedPromptFullNorm.length <= MAX_USER_PREVIEW_LEN) {
    if (norm !== expectedPromptFullNorm) return false;
    if (typeof u.textHash === "string" && u.textHash.toLowerCase() !== expectedHash) {
      return false;
    }
    return true;
  }
  const expectedHead = expectedPromptFullNorm.slice(0, MAX_USER_PREVIEW_LEN).trimEnd();
  const expectedTail = expectedPromptFullNorm.slice(-MAX_USER_TAIL_LEN).trimStart();
  return (
    norm.trimEnd() === expectedHead &&
    u.textLen === expectedPromptFullNorm.length &&
    typeof u.textTail === "string" &&
    u.textTail.replace(/\s+/g, " ").trim().trimStart() === expectedTail &&
    typeof u.textHash === "string" &&
    u.textHash.toLowerCase() === expectedHash
  );
}

function sanitizeIdleWatchReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "");
  if (/chưa có tab muse/i.test(raw)) return "Chưa có tab Muse nào đang mở trên Chrome GUI.";
  if (/checkpoint|đăng nhập/i.test(raw)) return "Chrome GUI yêu cầu đăng nhập/checkpoint Muse.";
  if (/dom observer bị mất/i.test(raw)) return "Chrome DOM observer bị mất sau khi tải lại trang.";
  if (/econnrefused|fetch failed|timeout|abort|socket|closed|mất kết nối/i.test(raw)) {
    return "Chrome CDP mất kết nối hoặc không phản hồi.";
  }
  return "Chrome CDP gặp lỗi khi giám sát DOM.";
}

function isAllowedMediaSrc(src: string): boolean {
  if (/^(blob:|data:image\/)/i.test(src)) return true;
  try {
    const parsed = new URL(src);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_MEDIA_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
  } catch {
    return false;
  }
}

function parseAndValidateDomSnapshot(
  raw: unknown,
  expectedBridgeToken: string,
  requireBridgeToken: boolean,
): MuseDomSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (requireBridgeToken && o.bridgeToken !== expectedBridgeToken) return null;
  if (typeof o.bridgeToken === "string" && o.bridgeToken !== expectedBridgeToken) return null;
  if (typeof o.url !== "string" || typeof o.path !== "string") return null;
  if (!isAllowedMuseUrl(o.url) && !isAuthCheckpointUrl(o.url)) return null;
  if (!Array.isArray(o.userItems) || !Array.isArray(o.assistantItems)) return null;

  const userItems: DomUserItem[] = [];
  for (const item of o.userItems) {
    if (!item || typeof item !== "object") continue;
    const u = item as Record<string, unknown>;
    if (typeof u.id !== "string") continue;
    const domIndex =
      typeof u.domIndex === "number" && Number.isInteger(u.domIndex) && u.domIndex >= 0
        ? u.domIndex
        : undefined;
    const textLen =
      typeof u.textLen === "number" && Number.isInteger(u.textLen) && u.textLen >= 0
        ? u.textLen
        : undefined;
    const textHash =
      typeof u.textHash === "string" && /^[0-9a-f]{16}$/i.test(u.textHash)
        ? u.textHash.toLowerCase()
        : undefined;
    const deliveryError =
      typeof u.deliveryError === "string"
        ? u.deliveryError.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 120)
        : "";
    userItems.push({
      id: u.id,
      busy: Boolean(u.busy),
      ...(typeof u.textPreview === "string"
        ? { textPreview: u.textPreview.slice(0, MAX_USER_PREVIEW_LEN) }
        : {}),
      ...(textLen !== undefined ? { textLen } : {}),
      ...(typeof u.textTail === "string"
        ? { textTail: u.textTail.slice(0, MAX_USER_TAIL_LEN) }
        : {}),
      ...(textHash !== undefined ? { textHash } : {}),
      ...(deliveryError ? { deliveryError } : {}),
      ...(domIndex !== undefined ? { domIndex } : {}),
    });
  }
  const assistantItems: DomAssistantItem[] = [];
  for (const item of o.assistantItems) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    if (typeof a.id !== "string") continue;
    const domIndex =
      typeof a.domIndex === "number" && Number.isInteger(a.domIndex) && a.domIndex >= 0
        ? a.domIndex
        : undefined;
    const bgTaskState =
      a.bgTaskState === "working" || a.bgTaskState === "terminal" || a.bgTaskState === null
        ? a.bgTaskState
        : undefined;
    assistantItems.push({
      id: a.id,
      turnId: typeof a.turnId === "string" ? a.turnId : null,
      busy: Boolean(a.busy),
      streaming: Boolean(a.streaming),
      ...(typeof a.isBgTask === "boolean" ? { isBgTask: a.isBgTask } : {}),
      ...(bgTaskState !== undefined ? { bgTaskState } : {}),
      ...(domIndex !== undefined ? { domIndex } : {}),
      markdown: typeof a.markdown === "string" ? a.markdown : "",
      imageSrcs: Array.isArray(a.imageSrcs)
        ? a.imageSrcs.filter((s): s is string => typeof s === "string")
        : [],
    });
  }
  let sidebarRows: SidebarRowSummary[] | undefined;
  if (Array.isArray(o.sidebarRows)) {
    sidebarRows = [];
    for (const rawRow of o.sidebarRows) {
      if (sidebarRows.length >= MAX_SIDEBAR_ROWS) break;
      if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) continue;
      const r = rawRow as Record<string, unknown>;
      if (
        typeof r.idx !== "number" ||
        !Number.isInteger(r.idx) ||
        r.idx < 0 ||
        typeof r.isMain !== "boolean" ||
        typeof r.isCurrent !== "boolean" ||
        typeof r.hasUnread !== "boolean" ||
        typeof r.sig !== "string" ||
        !/^[0-9a-f]{1,16}$/i.test(r.sig)
      ) {
        continue;
      }
      sidebarRows.push({
        idx: r.idx,
        isMain: r.isMain,
        isCurrent: r.isCurrent,
        hasUnread: r.hasUnread,
        sig: r.sig.toLowerCase(),
      });
    }
  }
  const activeGoalKeys = Array.isArray(o.activeGoalKeys)
    ? o.activeGoalKeys
        .filter((s): s is string => typeof s === "string" && s.length > 0 && s.length <= 200)
        .slice(0, MAX_ACTIVE_GOAL_KEYS)
    : undefined;
  const activeGoalProgressSig =
    typeof o.activeGoalProgressSig === "string"
      ? o.activeGoalProgressSig.slice(0, 200)
      : undefined;
  let pendingApproval: MusePendingApprovalInfo | null | undefined = undefined;
  if (o.pendingApproval === null) {
    pendingApproval = null;
  } else if (o.pendingApproval && typeof o.pendingApproval === "object") {
    const p = o.pendingApproval as Record<string, unknown>;
    const key = typeof p.key === "string" ? p.key.trim().slice(0, 64) : "";
    const ariaLabel =
      typeof p.ariaLabel === "string" && p.ariaLabel.trim()
        ? p.ariaLabel.trim().slice(0, 160)
        : null;
    const title = typeof p.title === "string" ? p.title.trim().slice(0, 200) : "";
    const detail =
      typeof p.detail === "string" && p.detail.trim()
        ? p.detail.trim().slice(0, 240)
        : null;
    const actions = Array.isArray(p.actions)
      ? p.actions
          .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
          .map((a) => a.trim().slice(0, 60))
          .slice(0, 8)
      : [];
    if (key && (title.length > 0 || ariaLabel !== null || actions.length > 0)) {
      pendingApproval = {
        key,
        ariaLabel,
        title,
        detail,
        isBackgroundSurface: Boolean(p.isBackgroundSurface),
        actions,
      };
    } else {
      pendingApproval = null;
    }
  }
  return {
    bridgeToken: typeof o.bridgeToken === "string" ? o.bridgeToken : undefined,
    url: o.url,
    path: o.path,
    threadId: typeof o.threadId === "string" ? o.threadId : null,
    routeKey: typeof o.routeKey === "string" ? o.routeKey : null,
    slotState: typeof o.slotState === "string" ? o.slotState : null,
    hasStop: Boolean(o.hasStop),
    hasLogin: Boolean(o.hasLogin),
    connStatus: typeof o.connStatus === "string" ? o.connStatus : "",
    unreadCount: typeof o.unreadCount === "number" && Number.isFinite(o.unreadCount) ? o.unreadCount : 0,
    ...(sidebarRows !== undefined ? { sidebarRows } : {}),
    ...(typeof o.switcherUnread === "boolean" ? { switcherUnread: o.switcherUnread } : {}),
    ...(typeof o.statusPanelOpen === "boolean" ? { statusPanelOpen: o.statusPanelOpen } : {}),
    ...(activeGoalKeys !== undefined ? { activeGoalKeys } : {}),
    ...(activeGoalProgressSig !== undefined ? { activeGoalProgressSig } : {}),
    ...(typeof o.hasBrowserBanner === "boolean" ? { hasBrowserBanner: o.hasBrowserBanner } : {}),
    ...(pendingApproval !== undefined ? { pendingApproval } : {}),
    userItems,
    assistantItems,
  };
}

function buildDomSharedHelpersJs(): string {
  return `

    const KNOWN_CODE_LANGS = new Set([
      "json","js","javascript","ts","typescript","tsx","jsx","py","python",
      "sh","bash","zsh","shell","fish","powershell","ps1","cmd","bat","sql",
      "html","xml","css","scss","less","md","markdown","yaml","yml","toml",
      "ini","env","diff","patch","go","rust","rs","c","cpp","c++","cs","csharp",
      "java","kt","kotlin","swift","rb","ruby","php","lua","perl","r","dart",
      "scala","elixir","erlang","haskell","ocaml","zig","nim","groovy",
      "dockerfile","docker","makefile","cmake","nginx","graphql","gql","proto",
      "protobuf","prisma","hcl","terraform","tf","solidity","sol","tex","latex",
      "csv","tsv","txt","text","plaintext","plain","http","jsonc","json5",
      "svelte","vue","astro","regex","wasm","asm","llvm","mermaid","dot","log",
      "output","console",
    ]);

    const extractLangFromHeader = (node) => {
      if (!node || node.nodeType !== 1) return "";
      const txt = (node.textContent || "").trim().toLowerCase();
      if (!txt || txt.length > 24) return "";
      return KNOWN_CODE_LANGS.has(txt) ? txt : "";
    };

    const sanitizeHref = (raw) => {
      if (!raw || typeof raw !== "string") return "";
      try {
        const u = new URL(raw, location.href);
        if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "mailto:") {
          return u.href;
        }
      } catch {}
      return "";
    };

    const computeFence = (codeText) => {
      let maxRun = 2;
      const matches = codeText.match(/\`+/g);
      if (matches) {
        for (const m of matches) {
          if (m.length > maxRun) maxRun = m.length;
        }
      }
      return "\`".repeat(maxRun + 1);
    };

    const normalizeLangToken = (raw) => {
      if (!raw || typeof raw !== "string") return "";
      const txt = raw.trim();
      if (!txt || txt.length > 24) return "";
      return /^[a-z0-9_+#.-]+$/i.test(txt) ? txt.toLowerCase() : "";
    };

    const nodeContains = (parent, child) => {
      if (!parent || !child) return false;
      if (parent === child) return true;
      if (typeof parent.contains === "function") return Boolean(parent.contains(child));
      let cur = child.parentElement || null;
      for (let i = 0; i < 32 && cur; i++) {
        if (cur === parent) return true;
        cur = cur.parentElement || null;
      }
      return false;
    };

    const collectDescendantPres = (root) => {
      const out = [];
      const walk = (n) => {
        if (!n || !n.children) return;
        for (const c of n.children) {
          if (c.nodeType === 1 && c.tagName && c.tagName.toLowerCase() === "pre") {
            out.push(c);
          }
          walk(c);
        }
      };
      walk(root);
      return out;
    };

    const collectCodeWrappers = (root) => {
      const out = [];
      const walk = (n) => {
        if (!n || n.nodeType !== 1) return;
        if (n.hasAttribute && (n.hasAttribute("data-hatch-code-block") || isCodeWrapper(n))) {
          out.push(n);
        }
        for (const c of n.children || []) walk(c);
      };
      walk(root);
      return out;
    };

    const isMetadataSibling = (c) => {
      if (!c || c.nodeType !== 1) return true;
      const tag = (c.tagName || "").toLowerCase();
      if (tag === "button" || tag === "svg" || tag === "style" || tag === "script") return true;
      if (c.hasAttribute && c.hasAttribute("data-copy-exclude")) return true;
      const raw = (c.textContent || "").trim();
      if (!raw) return true;
      if (c.hasAttribute && c.hasAttribute("data-lang")) return true;
      const cleanedLower = raw.replace(/\\bcopy\\b/gi, "").trim().toLowerCase();
      return cleanedLower.length > 0 && KNOWN_CODE_LANGS.has(cleanedLower);
    };

    const resolveCodeLang = (preEl, containerEl) => {
      const codeEl = preEl.querySelector("code") || preEl;
      const codeCls = (codeEl.className || "").toString();
      const langMatch = codeCls.match(/language-([a-z0-9_+#.-]+)/i);
      if (langMatch) return langMatch[1].toLowerCase();

      let cur = preEl;
      const maxHops = containerEl ? 16 : 8;
      for (let i = 0; i < maxHops && cur; i++) {
        const attrLang =
          typeof cur.getAttribute === "function" ? normalizeLangToken(cur.getAttribute("data-lang")) : "";
        if (attrLang) return attrLang;
        if (containerEl && cur === containerEl) break;
        cur = cur.parentElement;
      }

      if (containerEl && typeof containerEl.getAttribute === "function") {
        const cLang = normalizeLangToken(containerEl.getAttribute("data-lang"));
        if (cLang) return cLang;
      }
      if (containerEl && typeof containerEl.querySelector === "function") {
        const langNode = containerEl.querySelector("[data-lang]");
        if (langNode && typeof langNode.getAttribute === "function") {
          const nestedLang = normalizeLangToken(langNode.getAttribute("data-lang"));
          if (nestedLang) return nestedLang;
        }
      }
      if (containerEl && containerEl.children) {
        for (const ch of containerEl.children) {
          if (nodeContains(ch, preEl)) continue;
          const hLang =
            extractLangFromHeader(ch) ||
            normalizeLangToken((ch.textContent || "").replace(/\\bcopy\\b/gi, "").trim());
          if (hLang) return hLang;
        }
      }
      const readSibLang = (sib) => {
        if (!sib || sib.nodeType !== 1) return "";
        const attr =
          typeof sib.getAttribute === "function" ? normalizeLangToken(sib.getAttribute("data-lang")) : "";
        if (attr) return attr;
        return extractLangFromHeader(sib);
      };
      let prevLang = readSibLang(preEl.previousElementSibling);
      if (!prevLang && preEl.parentElement && preEl.parentElement.previousElementSibling) {
        prevLang = readSibLang(preEl.parentElement.previousElementSibling);
      }
      return prevLang || "";
    };

    const isChlLineEl = (el) => {
      if (!el || el.nodeType !== 1) return false;
      if (el.classList && typeof el.classList.contains === "function" && el.classList.contains("chl-line")) {
        return true;
      }
      const cls =
        typeof el.getAttribute === "function"
          ? String(el.getAttribute("class") || "")
          : String(el.className || "");
      return /(?:^|\\s)chl-line(?:\\s|$)/.test(cls);
    };

    const serializeCodeBlock = (preEl, containerEl) => {
      const codeEl = preEl.querySelector("code") || preEl;
      const lineEls = codeEl.querySelectorAll(".chl-line");
      let codeText = "";
      if (lineEls.length > 0) {
        const parts = [];
        let prevEndedWithChlNewline = false;
        const walkCode = (n) => {
          if (!n) return;
          if (n.nodeType === 3) {
            let t = String(n.nodeValue || "").replace(/\\r\\n/g, "\\n");
            if (prevEndedWithChlNewline && t.startsWith("\\n")) {
              t = t.slice(1);
            }
            prevEndedWithChlNewline = false;
            if (t) parts.push(t);
            return;
          }
          if (n.nodeType !== 1) return;
          if (typeof n.hasAttribute === "function" && n.hasAttribute("data-copy-exclude")) return;
          const tag = String(n.tagName || "").toLowerCase();
          if (tag === "button" || tag === "svg" || tag === "style" || tag === "script") return;
          if (isChlLineEl(n)) {
            const t = String(n.textContent || "").replace(/\\r\\n/g, "\\n");
            if (t.endsWith("\\n")) {
              parts.push(t);
              prevEndedWithChlNewline = false;
            } else {
              parts.push(t + "\\n");
              prevEndedWithChlNewline = true;
            }
            return;
          }
          if (n.childNodes && n.childNodes.length > 0) {
            for (const ch of Array.from(n.childNodes)) walkCode(ch);
          } else if (n.textContent) {
            let t = String(n.textContent).replace(/\\r\\n/g, "\\n");
            if (prevEndedWithChlNewline && t.startsWith("\\n")) {
              t = t.slice(1);
            }
            prevEndedWithChlNewline = false;
            if (t) parts.push(t);
          }
        };
        walkCode(codeEl);
        codeText = parts.join("");
      } else {
        codeText = (codeEl.textContent || "").replace(/\\r\\n/g, "\\n");
      }
      codeText = codeText.replace(/\\n$/, "");
      const lang = resolveCodeLang(preEl, containerEl);
      const fence = computeFence(codeText);
      return fence + lang + "\\n" + codeText + "\\n" + fence;
    };

    const isCodeWrapper = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const pre = el.querySelector(":scope > pre");
      if (!pre) return false;
      const nonPreChildren = Array.from(el.children).filter((c) => c !== pre);
      if (!nonPreChildren.every(isMetadataSibling)) return false;
      const directTextNodes = Array.from(el.childNodes || []).filter((n) => n && n.nodeType === 3);
      for (const tn of directTextNodes) {
        const cleaned = String(tn.nodeValue || "").replace(/\\bcopy\\b/gi, "").trim().toLowerCase();
        if (cleaned && !KNOWN_CODE_LANGS.has(cleaned)) return false;
      }
      return true;
    };

    const isHatchCodeBlockWrapper = (el) => {
      if (isCodeWrapper(el)) return true;
      if (!el || el.nodeType !== 1 || !el.hasAttribute || !el.hasAttribute("data-hatch-code-block")) {
        return false;
      }
      const pres = collectDescendantPres(el);
      if (pres.length !== 1) return false;
      let cur = pres[0];
      for (let hops = 0; hops < 16 && cur && cur !== el; hops++) {
        const p = cur.parentElement;
        if (!p) break;
        const sibs = Array.from(p.children || []).filter((c) => c !== cur);
        if (!sibs.every(isMetadataSibling)) return false;
        const directTextNodes = Array.from(p.childNodes || []).filter((n) => n && n.nodeType === 3);
        for (const tn of directTextNodes) {
          const cleaned = String(tn.nodeValue || "").replace(/\\bcopy\\b/gi, "").trim().toLowerCase();
          if (cleaned && !KNOWN_CODE_LANGS.has(cleaned)) return false;
        }
        cur = p;
      }
      return cur === el;
    };

    const serializeInline = (node) => {
      if (!node) return "";
      if (node.nodeType === 3) return node.nodeValue || "";
      if (node.nodeType !== 1) return "";
      const tag = node.tagName.toLowerCase();
      if (node.hasAttribute("data-copy-exclude")) return "";
      if (tag === "button" || tag === "svg" || tag === "style" || tag === "script") return "";
      if (tag === "br") return "\\n";
      if (tag === "code") {
        const t = node.textContent || "";
        let maxTick = 0;
        const m = t.match(/\`+/g);
        if (m) for (const s of m) if (s.length > maxTick) maxTick = s.length;
        const delim = "\`".repeat(maxTick + 1);
        return maxTick > 0 ? delim + " " + t + " " + delim : delim + t + delim;
      }
      const inner = Array.from(node.childNodes).map(serializeInline).join("");
      if (tag === "strong" || tag === "b") return inner ? "**" + inner + "**" : "";
      if (tag === "em" || tag === "i") return inner ? "*" + inner + "*" : "";
      if (tag === "s" || tag === "del") return inner ? "~~" + inner + "~~" : "";
      if (tag === "a") {
        const safe = sanitizeHref(node.getAttribute("href") || "");
        if (!safe) return inner;
        const label = (inner || safe).replace(/\\]/g, "\\\\]");
        return "[" + label + "](" + safe + ")";
      }
      return inner;
    };

    const serializeTable = (tableEl) => {
      const rows = Array.from(tableEl.querySelectorAll("tr")).map((tr) =>
        Array.from(tr.querySelectorAll("th, td")).map((cell) =>
          Array.from(cell.childNodes).map(serializeInline).join("").replace(/\\s+/g, " ").trim().replace(/\\|/g, "\\\\|")
        )
      ).filter((r) => r.length > 0);
      if (rows.length === 0) return "";
      const header = "| " + rows[0].join(" | ") + " |";
      const sep = "| " + rows[0].map(() => "---").join(" | ") + " |";
      const body = rows.slice(1).map((r) => "| " + r.join(" | ") + " |");
      return [header, sep, ...body].join("\\n");
    };

    const collapseOutsideFences = (text) => {
      const lines = text.replace(/\\r\\n/g, "\\n").split("\\n");
      const out = [];
      let fence = null;
      let blankRun = 0;
      for (const line of lines) {
        const fm = line.match(/^(\`{3,})/);
        if (fence === null && fm) {
          fence = fm[1];
          blankRun = 0;
          out.push(line);
          continue;
        }
        if (fence !== null) {
          out.push(line);
          if (line.trim() === fence || (line.startsWith(fence) && line.slice(fence.length).trim() === "")) {
            fence = null;
          }
          continue;
        }
        if (line.trim() === "") {
          blankRun += 1;
          if (blankRun <= 1) out.push("");
        } else {
          blankRun = 0;
          out.push(line);
        }
      }
      return out.join("\\n").trim();
    };

    const serializeBlocks = (node, listIndent = "") => {
      if (!node) return "";
      if (node.nodeType === 3) return node.nodeValue || "";
      if (node.nodeType !== 1) return "";
      if (node.hasAttribute("data-copy-exclude")) return "";
      const tag = node.tagName.toLowerCase();
      if (tag === "button" || tag === "svg" || tag === "style" || tag === "script") return "";
      if (tag === "hr") return "\\n\\n---\\n\\n";
      if (tag === "br") return "\\n";
      if (tag === "pre") return "\\n\\n" + serializeCodeBlock(node, null) + "\\n\\n";
      if (isHatchCodeBlockWrapper(node)) {
        const pres = collectDescendantPres(node);
        if (pres.length === 1) return "\\n\\n" + serializeCodeBlock(pres[0], node) + "\\n\\n";
      }
      if (tag === "table") return "\\n\\n" + serializeTable(node) + "\\n\\n";
      if (/^h[1-6]$/.test(tag)) {
        const lvl = "#".repeat(Number(tag[1]));
        const txt = Array.from(node.childNodes).map(serializeInline).join("").trim();
        return txt ? "\\n\\n" + lvl + " " + txt + "\\n\\n" : "";
      }
      if (tag === "blockquote") {
        const inner = Array.from(node.childNodes).map((c) => serializeBlocks(c, listIndent)).join("").trim();
        if (!inner) return "";
        return "\\n\\n" + inner.split("\\n").map((l) => "> " + l).join("\\n") + "\\n\\n";
      }
      if (tag === "ul" || tag === "ol") {
        const items = Array.from(node.children).filter((c) => c.tagName && c.tagName.toLowerCase() === "li");
        const lines = items.map((li, idx) => {
          const marker = tag === "ol" ? (idx + 1) + ". " : "- ";
          const itemIndent = listIndent + " ".repeat(marker.length);
          const sub = Array.from(li.childNodes).map((c) => {
            const ct = c.nodeType === 1 ? c.tagName.toLowerCase() : "";
            if (ct === "ul" || ct === "ol") return "\\n" + serializeBlocks(c, itemIndent).trimEnd();
            if (
              ct === "pre" ||
              (c.nodeType === 1 && (isHatchCodeBlockWrapper(c) || (c.hasAttribute && c.hasAttribute("data-hatch-code-block"))))
            ) {
              const blockMd = serializeBlocks(c, itemIndent).trim();
              if (!blockMd) return "";
              return "\\n" + blockMd.split("\\n").map((l) => (l ? itemIndent + l : "")).join("\\n");
            }
            return serializeInline(c);
          }).join("").trim();
          return listIndent + marker + sub;
        });
        return "\\n\\n" + lines.join("\\n") + "\\n\\n";
      }
      if (tag === "p") {
        const txt = Array.from(node.childNodes).map(serializeInline).join("").trim();
        return txt ? txt + "\\n\\n" : "";
      }
      if (tag === "code" || tag === "strong" || tag === "b" || tag === "em" || tag === "i" || tag === "s" || tag === "del" || tag === "a") {
        return serializeInline(node);
      }
      if (
        node.nextElementSibling &&
        (node.nextElementSibling.tagName.toLowerCase() === "pre" || isHatchCodeBlockWrapper(node.nextElementSibling))
      ) {
        if (extractLangFromHeader(node)) return "";
      }
      const hasBlockChild = Array.from(node.children).some((c) => {
        const ct = c.tagName.toLowerCase();
        return ["div","p","pre","ul","ol","table","blockquote","h1","h2","h3","h4","h5","h6","hr"].includes(ct);
      });
      if (!hasBlockChild) {
        return Array.from(node.childNodes).map(serializeInline).join("");
      }
      return Array.from(node.childNodes).map((c) => serializeBlocks(c, listIndent)).join("");
    };

    const extractMarkdown = (msgEl) => {
      const bodyEl = msgEl.querySelector(SEL.assistantBody);
      if (bodyEl) {
        const clone = bodyEl.cloneNode(true);
        // Preserve code block language metadata for every <pre> before stripping [data-copy-exclude] controls (L1)
        for (const wrap of collectCodeWrappers(clone)) {
          const pres = collectDescendantPres(wrap);
          const containerForPre = pres.length === 1 ? wrap : null;
          for (const pre of pres) {
            if (typeof pre.setAttribute === "function" && (!pre.getAttribute || !pre.getAttribute("data-lang"))) {
              const lang = resolveCodeLang(pre, containerForPre);
              if (lang) pre.setAttribute("data-lang", lang);
            }
          }
        }
        clone.querySelectorAll("[data-copy-exclude]").forEach((n) => n.remove());
        let md = collapseOutsideFences(serializeBlocks(clone, ""));
        if (!md) {
          const plain = clone.querySelector(SEL.plainText);
          if (plain) md = (plain.textContent || "").trim();
        }
        return md;
      }
      const plain = msgEl.querySelector(SEL.plainText);
      return plain ? (plain.textContent || "").trim() : "";
    };

    const extractImages = (msgEl) => {
      const srcs = [];
      const imgs = msgEl.querySelectorAll(SEL.attachmentImg + ", [data-hatch-assistant-message-body] img");
      for (const img of imgs) {
        if (img.closest("[data-copy-exclude]")) continue;
        const src = img.getAttribute("src") || "";
        if (src && !srcs.includes(src)) srcs.push(src);
      }
      return srcs;
    };

    const isAriaBusy = (el) => {
      if (el.getAttribute("aria-busy") === "true") return true;
      return Array.from(el.querySelectorAll("[aria-busy]")).some((n) => n.getAttribute("aria-busy") === "true");
    };

    const classifyBackgroundTask = (el, role) => {
      if (role !== "assistant") return null;
      const id = el.getAttribute("data-message-id") || "";
      const isCard =
        id.startsWith("browser-task:") ||
        (el.getAttribute("data-message-has-presentation") === "true" &&
          !el.querySelector(SEL.assistantBody) &&
          !el.querySelector(SEL.plainText));
      if (!isCard) return null;
      const raw = (el.innerText || el.textContent || "").trim();
      if (!raw) return null;
      const lines = raw
        .split(/\\r?\\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && l.length <= 160);
      for (const line of lines) {
        if (/^(working|running|in progress|starting|opening|browsing|searching|loading)(?:\\b|\\s*[·:.-]|$)/i.test(line)) {
          return "working";
        }
        if (/^(completed|finished|failed|error|cancelled|canceled|stopped)(?:\\b|\\s*[·:.-]|$)/i.test(line)) {
          return "terminal";
        }
      }
      return null;
    };

    const isItemStreaming = (el) => el.querySelectorAll('[data-hatch-markdown-streaming="true"]').length > 0;

    const isSelfHiddenOrInert = (el) =>
      Boolean(
        el &&
          (el.getAttribute?.("aria-hidden") === "true" ||
            el.hasAttribute?.("inert") ||
            el.inert === true ||
            el.hidden === true ||
            el.hasAttribute?.("hidden")),
      );

    const isDescendantHiddenOrInert = (el, host) => {
      let cur = el;
      while (cur && cur !== host) {
        if (isSelfHiddenOrInert(cur)) return true;
        cur = cur.parentElement;
      }
      return false;
    };

    const hasActiveBrowserBanner = (host) => {
      if (!host || isSelfHiddenOrInert(host)) return false;
      try {
        if (typeof host.querySelectorAll === "function") {
          const motionEls = Array.from(host.querySelectorAll(SEL.browserTaskBannerMotion));
          if (motionEls.length > 0) {
            return motionEls.some((el) => !isDescendantHiddenOrInert(el, host));
          }
          const activeEls = Array.from(
            host.querySelectorAll(
              'button, a[href], [role="status"], [role="alert"], [role="progressbar"], [aria-busy="true"]',
            ),
          );
          if (activeEls.some((el) => !isDescendantHiddenOrInert(el, host))) {
            return true;
          }
        }
      } catch {}
      const rawTxt = String(host.textContent || "").trim();
      if (!rawTxt) return false;
      try {
        if (
          typeof host.querySelectorAll === "function" &&
          typeof host.cloneNode === "function" &&
          host.querySelectorAll('[aria-hidden="true"], [inert], [hidden]').length > 0
        ) {
          const clone = host.cloneNode(true);
          if (clone && typeof clone.querySelectorAll === "function") {
            clone.querySelectorAll('[aria-hidden="true"], [inert], [hidden]').forEach((n) => n.remove());
            return String(clone.textContent || "").trim().length > 0;
          }
        }
      } catch {}
      return true;
    };

    const collectPendingApproval = () => {
      try {
        const cards = Array.from(document.querySelectorAll(SEL.inlineApprovalCard));
        if (cards.length === 0) return null;
        const parsed = [];
        for (let i = 0; i < cards.length; i++) {
          const card = cards[i];
          if (!card || isSelfHiddenOrInert(card)) continue;
          const bgAttr = card.getAttribute?.("data-hatch-background-approval-surface");
          const isBackgroundSurface =
            Boolean(card.hasAttribute?.("data-hatch-background-approval-surface")) &&
            bgAttr !== "false";
          const rawAria = String(card.getAttribute?.("aria-label") || "")
            .replace(/\\s+/g, " ")
            .trim()
            .slice(0, 160);
          const ariaLabel = rawAria || null;
          const actions = [];
          const seenAct = new Set();
          const btnEls =
            typeof card.querySelectorAll === "function"
              ? Array.from(card.querySelectorAll("button"))
              : [];
          for (let j = 0; j < btnEls.length; j++) {
            const b = btnEls[j];
            if (!b || isDescendantHiddenOrInert(b, card)) continue;
            if (b.disabled === true || b.hasAttribute?.("disabled")) continue;
            const label = String(b.innerText || b.textContent || "")
              .replace(/\\s+/g, " ")
              .trim()
              .slice(0, 60);
            if (!label || /^(see|hide|show)\\s+details$/i.test(label)) continue;
            if (!seenAct.has(label) && actions.length < 8) {
              seenAct.add(label);
              actions.push(label);
            }
          }
          const rawText = String(card.innerText || card.textContent || "");
          const lines = rawText
            .split(/\\r?\\n/)
            .map((l) => l.replace(/\\s+/g, " ").trim())
            .filter(
              (l) =>
                l.length > 0 &&
                !seenAct.has(l) &&
                !/^(see|hide|show)\\s+details$/i.test(l),
            );
          if (lines.length === 0 && !ariaLabel && actions.length === 0) continue;
          const title = (lines[0] || ariaLabel || "Muse cần xác nhận").slice(0, 200);
          const detailLines = lines
            .slice(1)
            .filter((l) => !/^"?always allow"?\\s+covers\\s+/i.test(l));
          const detail = detailLines.join(" · ").slice(0, 240) || null;
          const rawKey = (isBackgroundSurface ? "bg:" : "in:") + (ariaLabel || "") + "|" + title + "|" + actions.join(",");
          let h = 2166136261;
          for (let k = 0; k < rawKey.length; k++) {
            h ^= rawKey.charCodeAt(k);
            h = Math.imul(h, 16777619);
          }
          const key = (isBackgroundSurface ? "bg-" : "in-") + (h >>> 0).toString(16).padStart(8, "0");
          parsed.push({ key, ariaLabel, title, detail, isBackgroundSurface, actions });
        }
        if (parsed.length === 0) return null;
        return parsed.find((p) => !p.isBackgroundSurface) || parsed[0];
      } catch {
        return null;
      }
    };

    const collectActiveGoals = () => {
      const panel = document.querySelector(SEL.statusPanel);
      const bannerHost = document.querySelector(SEL.browserTaskBannerHost);
      const hasBrowserBanner = hasActiveBrowserBanner(bannerHost);
      if (!panel) {
        return {
          statusPanelOpen: false,
          activeGoalKeys: [],
          activeGoalProgressSig: "",
          hasBrowserBanner,
        };
      }
      const keySet = new Set();
      const progressParts = [];
      const addGoal = (key, progress) => {
        const cleanKey = String(key || "").trim().slice(0, 200);
        if (!cleanKey) return;
        keySet.add(cleanKey);
        if (progressParts.length < 32) {
          progressParts.push(cleanKey + "=" + String(progress || "").trim().slice(0, 80));
        }
      };
      try {
        const nodes = [panel, ...Array.from(panel.querySelectorAll("*")).slice(0, 400)];
        for (const n of nodes) {
          if (!n || typeof n !== "object") continue;
          const ownKeys = Object.keys(n);
          for (const k of ownKeys) {
            if (!k.startsWith("__reactProps$") && !k.startsWith("__reactFiber$")) continue;
            const val = n[k];
            let action = null;
            if (k.startsWith("__reactProps$") && val && typeof val === "object") {
              action = val.action || null;
            } else if (val && typeof val === "object") {
              const mp = val.memoizedProps;
              action = mp && typeof mp === "object" ? mp.action || null : null;
            }
            if (
              action &&
              typeof action === "object" &&
              action.type === "goal" &&
              (action.status === "pending" || action.status === "running" || action.status === "working")
            ) {
              const details = action.details && typeof action.details === "object" ? action.details : {};
              const key =
                action.message_id ||
                action.id ||
                (details.activity_thread_agent_id ? "goal-agent:" + details.activity_thread_agent_id : "");
              if (key) {
                addGoal(key, String(action.status || "") + ":" + String(details.goal_action_count ?? ""));
              }
            }
          }
        }
      } catch {}
      try {
        const stopBtns = Array.from(panel.querySelectorAll('button[aria-label="Stop task"]'));
        for (let i = 0; i < stopBtns.length; i++) {
          const btn = stopBtns[i];
          const rawRow = btn.closest ? btn.closest('[data-testid], li, [role="listitem"], [data-message-id]') : null;
          const row = rawRow && rawRow !== panel ? rawRow : null;
          const attrId =
            row && typeof row.getAttribute === "function"
              ? row.getAttribute("data-message-id") ||
                row.getAttribute("data-goal-id") ||
                row.getAttribute("data-testid")
              : "";
          const safeAttrId =
            attrId && attrId !== "hatch-status-panel-sliding-surface" ? attrId : "";
          const rowId = safeAttrId || ("dom-stop-task:" + i);
          const rowTxt = String((row && row.textContent) || btn.parentElement?.textContent || "")
            .replace(/\\s+/g, " ")
            .trim()
            .slice(0, 80);
          if (keySet.size === 0 || Boolean(safeAttrId)) {
            addGoal(rowId, rowTxt);
          }
        }
        if (keySet.size === 0) {
          const pendingEls = Array.from(
            panel.querySelectorAll(
              '[data-goal-status="pending"], [data-goal-status="working"], [src*="ic-compose_agentic"], [data-animation*="ic-compose_agentic"]',
            ),
          );
          if (pendingEls.length > 0) {
            const pTxt = String(panel.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
            addGoal("dom-panel-pending", pendingEls.length + ":" + pTxt);
          }
        }
      } catch {}
      const activeGoalKeys = Array.from(keySet).sort().slice(0, ${MAX_ACTIVE_GOAL_KEYS});
      progressParts.sort();
      const rawProg = progressParts.join("|");
      let h = 2166136261;
      for (let i = 0; i < rawProg.length; i++) {
        h ^= rawProg.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      const activeGoalProgressSig = rawProg ? (activeGoalKeys.length + ":" + (h >>> 0).toString(16).padStart(8, "0")) : "";
      return {
        statusPanelOpen: true,
        activeGoalKeys,
        activeGoalProgressSig,
        hasBrowserBanner,
      };
    };`;
}

function buildBridgeInstallScript(bindingName: string, bridgeToken: string): string {
  const cfg = JSON.stringify({
    bindingName,
    bridgeToken,
    throttleMs: BRIDGE_THROTTLE_MS,
    selectors: MUSE_DOM_SELECTORS,
  });
  return `(() => {
    const CFG = ${cfg};
    const SEL = CFG.selectors;
    if (typeof window.__kstudio_muse_bridge_cleanup === "function") {
      try { window.__kstudio_muse_bridge_cleanup(); } catch {}
    }
    ${buildDomSharedHelpersJs()}

    const hashNorm = (norm) => {
      let h1 = 0x811c9dc5;
      let h2 = 5381;
      for (let i = 0; i < norm.length; i++) {
        const c = norm.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193);
        h2 = Math.imul(h2, 33) ^ c;
      }
      return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
    };

    const extractUserDeliveryError = (el) => {
      try {
        const alertEl = el.querySelector('[role="alert"][data-pel-impression="error_content_impression"], [role="alert"]');
        if (!alertEl) return null;
        const txt = String(alertEl.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
        const isErrImpression = alertEl.getAttribute("data-pel-impression") === "error_content_impression";
        if (
          isErrImpression ||
          /delivery not confirmed|failed to send|could not send|message not sent|network error|không gửi được/i.test(txt)
        ) {
          return txt || "Delivery not confirmed";
        }
        return null;
      } catch {
        return null;
      }
    };

    const extractUserPreview = (el) => {
      try {
        const clone = el.cloneNode(true);
        if (clone && typeof clone.querySelectorAll === "function") {
          clone.querySelectorAll('[data-copy-exclude], [role="alert"]').forEach((n) => n.remove());
        }
        const norm = (clone?.textContent || el.textContent || "")
          .replace(/^\\s*you:\\s*/i, "")
          .replace(/\\s+/g, " ")
          .trim();
        return {
          textPreview: norm.slice(0, ${MAX_USER_PREVIEW_LEN}),
          textLen: norm.length,
          textHash: hashNorm(norm),
          ...(norm.length > ${MAX_USER_PREVIEW_LEN} ? { textTail: norm.slice(-${MAX_USER_TAIL_LEN}) } : {}),
        };
      } catch {
        const norm = (el.textContent || "").replace(/^\\s*you:\\s*/i, "").replace(/\\s+/g, " ").trim();
        return {
          textPreview: norm.slice(0, ${MAX_USER_PREVIEW_LEN}),
          textLen: norm.length,
          textHash: hashNorm(norm),
          ...(norm.length > ${MAX_USER_PREVIEW_LEN} ? { textTail: norm.slice(-${MAX_USER_TAIL_LEN}) } : {}),
        };
      }
    };

    const takeSnapshot = () => {
      const pathname = location.pathname || "/";
      const m = pathname.match(/^\\/thread\\/([^/?#]+)/i);
      const tid = m && m[1] !== "new" ? m[1] : null;
      const msgEls = Array.from(document.querySelectorAll(SEL.messageItem));
      const userItems = [];
      const assistantItems = [];
      for (let i = 0; i < msgEls.length; i++) {
        const el = msgEls[i];
        const role = el.getAttribute("data-message-role") || "";
        const id = el.getAttribute("data-message-id") || ("idx-" + i);
        if (role === "user") {
          const pv = extractUserPreview(el);
          const deliveryError = extractUserDeliveryError(el);
          userItems.push({
            id,
            busy: isAriaBusy(el),
            ...pv,
            ...(deliveryError ? { deliveryError } : {}),
            domIndex: i,
          });
        } else if (role === "assistant") {
          const bgTaskState = classifyBackgroundTask(el, "assistant");
          assistantItems.push({
            id,
            turnId: el.getAttribute("data-message-turn-id") || null,
            busy: isAriaBusy(el) || bgTaskState === "working",
            streaming: isItemStreaming(el),
            isBgTask: id.startsWith("browser-task:") || bgTaskState !== null,
            bgTaskState,
            domIndex: i,
            markdown: extractMarkdown(el),
            imageSrcs: extractImages(el),
          });
        }
      }
      const actionSlot = document.querySelector(SEL.actionSlot);
      const hasStop = Boolean(document.querySelector(SEL.stopBtn));
      const hasLogin = Array.from(document.querySelectorAll("button, a")).some((el) => {
        const t = (el.textContent || "").trim();
        return /^(log in|sign in|create an account)$/i.test(t) || /log in or create an account/i.test(t);
      });
      const connEl = document.querySelector(SEL.connectionStatus);
      const unreadEls = document.querySelectorAll(SEL.unreadIndicator);
      const hashText = (s) => {
        let h = 2166136261;
        const str = String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();
        for (let i = 0; i < str.length; i++) {
          h ^= str.charCodeAt(i);
          h = Math.imul(h, 16777619);
        }
        return (h >>> 0).toString(16).padStart(8, "0");
      };
      const rowEls = Array.from(document.querySelectorAll('[data-testid="hatch-thread-row"]')).slice(0, ${MAX_SIDEBAR_ROWS});
      const sidebarRows = rowEls.map((el, idx) => ({
        idx,
        isMain: idx === 0,
        isCurrent: typeof el.getAttribute === "function" && el.getAttribute("aria-current") === "page",
        hasUnread: Boolean(typeof el.querySelector === "function" && el.querySelector('[data-testid="hatch-side-chat-unread-indicator"]')),
        sig: hashText(el.innerText || el.textContent || ""),
      }));
      const switcherUnread = Boolean(document.querySelector('[data-testid="hatch-chat-switcher-unread-indicator"]'));
      const goalInfo = collectActiveGoals();
      const pendingApproval = collectPendingApproval();
      return {
        bridgeToken: CFG.bridgeToken,
        url: location.href,
        path: pathname,
        threadId: tid,
        routeKey: document.querySelector("[data-hatch-route-key]")?.getAttribute("data-hatch-route-key") || null,
        slotState: actionSlot ? actionSlot.getAttribute("data-hatch-composer-action-slot") : null,
        hasStop,
        hasLogin,
        connStatus: connEl ? (connEl.textContent || "").trim() : "",
        unreadCount: unreadEls.length,
        sidebarRows,
        switcherUnread,
        statusPanelOpen: goalInfo.statusPanelOpen,
        activeGoalKeys: goalInfo.activeGoalKeys,
        activeGoalProgressSig: goalInfo.activeGoalProgressSig,
        hasBrowserBanner: goalInfo.hasBrowserBanner,
        pendingApproval,
        userItems,
        assistantItems,
      };
    };

    window.__kstudio_muse_snapshot = takeSnapshot;

    let timer = null;
    let lastPayload = "";
    const flush = () => {
      timer = null;
      if (typeof window[CFG.bindingName] !== "function") return;
      try {
        const snap = takeSnapshot();
        const serialized = JSON.stringify(snap);
        if (serialized !== lastPayload) {
          lastPayload = serialized;
          window[CFG.bindingName](serialized);
        }
      } catch {}
    };
    const schedule = () => {
      if (timer !== null) return;
      timer = setTimeout(flush, CFG.throttleMs);
    };

    const observer = new MutationObserver(schedule);
    observer.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        "aria-busy",
        "aria-hidden",
        "inert",
        "hidden",
        "data-hatch-markdown-streaming",
        "data-hatch-composer-action-slot",
        "data-message-id",
        "data-message-role",
        "aria-current",
        "data-active",
      ],
    });

    window.__kstudio_muse_bridge_cleanup = () => {
      observer.disconnect();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      delete window.__kstudio_muse_bridge_cleanup;
    };

    return takeSnapshot();
  })()`;
}

interface IdleDomSnapshot {
  bridgeToken?: string;
  url: string;
  path: string;
  threadId: string | null;
  hasLogin: boolean;
  sidebarRows: SidebarRowSummary[];
  switcherUnread: boolean;
  mainUserIds: string[];
  userItems: Array<{ id: string; busy: boolean; domIndex?: number }>;
  assistantItems: DomAssistantItem[];
}

function parseAndValidateIdleSnapshot(
  raw: unknown,
  expectedToken: string,
): IdleDomSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.bridgeToken !== expectedToken) return null;
  if (typeof o.url !== "string" || typeof o.path !== "string") return null;
  if (!isAllowedMuseUrl(o.url) && !isAuthCheckpointUrl(o.url)) return null;
  const sidebarRows: SidebarRowSummary[] = [];
  if (Array.isArray(o.sidebarRows)) {
    for (const rawRow of o.sidebarRows) {
      if (sidebarRows.length >= MAX_SIDEBAR_ROWS) break;
      if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) continue;
      const r = rawRow as Record<string, unknown>;
      if (
        typeof r.idx !== "number" ||
        !Number.isInteger(r.idx) ||
        r.idx < 0 ||
        typeof r.isMain !== "boolean" ||
        typeof r.isCurrent !== "boolean" ||
        typeof r.hasUnread !== "boolean" ||
        typeof r.sig !== "string" ||
        !/^[0-9a-f]{1,16}$/i.test(r.sig)
      ) {
        continue;
      }
      sidebarRows.push({
        idx: r.idx,
        isMain: r.isMain,
        isCurrent: r.isCurrent,
        hasUnread: r.hasUnread,
        sig: r.sig.toLowerCase(),
      });
    }
  }
  const mainUserIds = Array.isArray(o.mainUserIds)
    ? o.mainUserIds.filter((s): s is string => typeof s === "string" && s.length > 0 && s.length <= 200)
    : [];
  const userItems: Array<{ id: string; busy: boolean; domIndex?: number }> = [];
  if (Array.isArray(o.userItems)) {
    for (const rawUser of o.userItems) {
      if (!rawUser || typeof rawUser !== "object") continue;
      const u = rawUser as Record<string, unknown>;
      if (typeof u.id !== "string" || !u.id || u.id.length > 200) continue;
      const domIndex =
        typeof u.domIndex === "number" && Number.isInteger(u.domIndex) && u.domIndex >= 0
          ? u.domIndex
          : undefined;
      userItems.push({
        id: u.id,
        busy: Boolean(u.busy),
        ...(domIndex !== undefined ? { domIndex } : {}),
      });
    }
  }
  const assistantItems: DomAssistantItem[] = [];
  if (Array.isArray(o.assistantItems)) {
    for (const rawAsst of o.assistantItems) {
      if (!rawAsst || typeof rawAsst !== "object") continue;
      const a = rawAsst as Record<string, unknown>;
      if (typeof a.id !== "string" || !a.id || a.id.length > 200) continue;
      const domIndex =
        typeof a.domIndex === "number" && Number.isInteger(a.domIndex) && a.domIndex >= 0
          ? a.domIndex
          : undefined;
      const bgTaskState =
        a.bgTaskState === "working" || a.bgTaskState === "terminal" || a.bgTaskState === null
          ? a.bgTaskState
          : undefined;
      assistantItems.push({
        id: a.id,
        turnId: typeof a.turnId === "string" ? a.turnId : null,
        busy: Boolean(a.busy),
        streaming: Boolean(a.streaming),
        ...(typeof a.isBgTask === "boolean" ? { isBgTask: a.isBgTask } : {}),
        ...(bgTaskState !== undefined ? { bgTaskState } : {}),
        ...(domIndex !== undefined ? { domIndex } : {}),
        markdown: typeof a.markdown === "string" ? a.markdown : "",
        imageSrcs: Array.isArray(a.imageSrcs)
          ? a.imageSrcs.filter((s): s is string => typeof s === "string")
          : [],
      });
    }
  }
  return {
    bridgeToken: expectedToken,
    url: o.url,
    path: o.path,
    threadId: typeof o.threadId === "string" ? o.threadId : parseThreadIdFromPath(o.path),
    hasLogin: Boolean(o.hasLogin),
    sidebarRows,
    switcherUnread: Boolean(o.switcherUnread),
    mainUserIds,
    userItems,
    assistantItems,
  };
}

function buildIdleWatchInstallScript(bindingName: string, bridgeToken: string): string {
  const cfg = JSON.stringify({
    bindingName,
    bridgeToken,
    throttleMs: IDLE_WATCH_THROTTLE_MS,
    maxRows: MAX_SIDEBAR_ROWS,
    selectors: MUSE_DOM_SELECTORS,
  });
  return `(() => {
    const CFG = ${cfg};
    const SEL = CFG.selectors;
    if (typeof window.__kstudio_idle_watch_cleanup === "function") {
      try { window.__kstudio_idle_watch_cleanup(); } catch {}
    }
    ${buildDomSharedHelpersJs()}
    const hashText = (s) => {
      let h = 2166136261;
      const str = String(s || "").replace(/\\s+/g, " ").trim().toLowerCase();
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return (h >>> 0).toString(16).padStart(8, "0");
    };
    const takeIdleSnapshot = () => {
      const pathname = location.pathname || "/";
      const tm = pathname.match(/^\\/thread\\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\\/|$)/i);
      const threadId = tm ? tm[1] : null;
      const hasLogin = Array.from(document.querySelectorAll("button, a")).some((el) => {
        const t = (el.textContent || "").trim();
        return /^(log in|sign in|create an account)$/i.test(t) || /log in or create an account/i.test(t);
      });
      const rowEls = Array.from(document.querySelectorAll('[data-testid="hatch-thread-row"]')).slice(0, CFG.maxRows);
      const sidebarRows = rowEls.map((el, idx) => ({
        idx,
        isMain: idx === 0,
        isCurrent: typeof el.getAttribute === "function" && el.getAttribute("aria-current") === "page",
        hasUnread: Boolean(typeof el.querySelector === "function" && el.querySelector('[data-testid="hatch-side-chat-unread-indicator"]')),
        sig: hashText(el.innerText || el.textContent || ""),
      }));
      const switcherUnread = Boolean(document.querySelector('[data-testid="hatch-chat-switcher-unread-indicator"]'));
      const mainUserIds =
        pathname === "/"
          ? Array.from(document.querySelectorAll('[data-message-item="true"][data-message-role="user"]'))
              .map((el) => (typeof el.getAttribute === "function" ? el.getAttribute("data-message-id") : "") || "")
              .filter(Boolean)
          : [];
      const userItems = [];
      const assistantItems = [];
      if (threadId) {
        const msgEls = Array.from(document.querySelectorAll(SEL.messageItem));
        let lastUserIdx = -1;
        for (let i = 0; i < msgEls.length; i++) {
          const el = msgEls[i];
          const role = el.getAttribute("data-message-role") || "";
          if (role === "user") {
            lastUserIdx = i;
            const id = el.getAttribute("data-message-id") || "";
            if (id) userItems.push({ id, busy: isAriaBusy(el), domIndex: i });
          }
        }
        if (lastUserIdx >= 0) {
          for (let i = lastUserIdx + 1; i < msgEls.length; i++) {
            const el = msgEls[i];
            const role = el.getAttribute("data-message-role") || "";
            if (role !== "assistant") continue;
            const id = el.getAttribute("data-message-id") || "";
            if (!id) continue;
            const bgTaskState = classifyBackgroundTask(el, "assistant");
            const busy = isAriaBusy(el) || bgTaskState === "working";
            const streaming = isItemStreaming(el);
            const isBgTask = id.startsWith("browser-task:") || bgTaskState !== null;
            const canExtract = !busy && !streaming && !isBgTask;
            assistantItems.push({
              id,
              turnId: el.getAttribute("data-message-turn-id") || null,
              busy,
              streaming,
              isBgTask,
              bgTaskState,
              domIndex: i,
              markdown: canExtract ? extractMarkdown(el) : "",
              imageSrcs: canExtract ? extractImages(el) : [],
            });
          }
        }
      }
      return {
        bridgeToken: CFG.bridgeToken,
        url: location.href,
        path: pathname,
        threadId,
        hasLogin,
        sidebarRows,
        switcherUnread,
        mainUserIds,
        userItems,
        assistantItems,
      };
    };
    window.__kstudio_idle_watch_snapshot = takeIdleSnapshot;
    let timer = null;
    let lastPayload = "";
    const flush = () => {
      timer = null;
      if (typeof window[CFG.bindingName] !== "function") return;
      try {
        const snap = takeIdleSnapshot();
        const serialized = JSON.stringify(snap);
        if (serialized !== lastPayload) {
          lastPayload = serialized;
          window[CFG.bindingName](serialized);
        }
      } catch {}
    };
    const schedule = () => {
      if (timer !== null) return;
      timer = setTimeout(flush, CFG.throttleMs);
    };
    const observer = new MutationObserver(schedule);
    observer.observe(document.body || document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        "aria-current",
        "data-testid",
        "aria-busy",
        "data-hatch-markdown-streaming",
        "data-message-id",
        "data-message-role",
      ],
    });
    window.__kstudio_idle_watch_cleanup = () => {
      observer.disconnect();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      delete window.__kstudio_idle_watch_cleanup;
      delete window.__kstudio_idle_watch_snapshot;
    };
    return takeIdleSnapshot();
  })()`;
}

function hashAssistantMarkdown(text: string): string {
  return crypto.createHash("sha256").update(text.trim()).digest("hex").slice(0, 16);
}

export interface LateAssistantSelectionResult {
  matchedAnchor: boolean;
  hasForeignUser: boolean;
  anyWorking: boolean;
  museTurnId: string | null;
  assistants: Array<{
    id: string;
    text: string;
    fingerprint: string;
    isBgTask?: boolean;
    bgTaskState?: "working" | "terminal" | null;
    imageSrcs: string[];
  }>;
  newMediaSrcs: string[];
}

export function selectLateAssistantItems(
  anchor: SettledMuseTurnAnchor,
  snap: {
    threadId: string | null;
    userItems: Array<{ id: string; busy?: boolean; domIndex?: number }>;
    assistantItems: DomAssistantItem[];
  },
): LateAssistantSelectionResult {
  const empty: LateAssistantSelectionResult = {
    matchedAnchor: false,
    hasForeignUser: false,
    anyWorking: false,
    museTurnId: anchor.museTurnId,
    assistants: [],
    newMediaSrcs: [],
  };
  if (!snap.threadId || snap.threadId !== anchor.threadId) return empty;
  if (!anchor.sentUserMsgId && !anchor.museTurnId) return empty;

  let sentUserDomIndex = -1;
  if (anchor.sentUserMsgId) {
    const sentUser = snap.userItems.find((u) => u.id === anchor.sentUserMsgId);
    if (!sentUser || typeof sentUser.domIndex !== "number") {
      return empty;
    }
    sentUserDomIndex = sentUser.domIndex;
    const hasForeignUser = snap.userItems.some(
      (u) => u.id !== anchor.sentUserMsgId && typeof u.domIndex === "number" && u.domIndex > sentUserDomIndex,
    );
    if (hasForeignUser) {
      return { ...empty, matchedAnchor: true, hasForeignUser: true };
    }
  }

  let anyWorking = false;
  let inferredMuseTurnId = anchor.museTurnId;
  const syncedMediaSet = new Set(anchor.syncedMediaKeys);
  const assistants: LateAssistantSelectionResult["assistants"] = [];
  const newMediaSrcs: string[] = [];
  const seenSrcs = new Set<string>();

  for (const a of snap.assistantItems) {
    if (sentUserDomIndex >= 0 && typeof a.domIndex === "number" && a.domIndex <= sentUserDomIndex) {
      continue;
    }
    if (anchor.museTurnId && a.turnId && a.turnId !== anchor.museTurnId) {
      continue;
    }
    if (!anchor.sentUserMsgId && anchor.museTurnId && a.turnId !== anchor.museTurnId) {
      continue;
    }
    if (a.busy || a.streaming || a.bgTaskState === "working") {
      anyWorking = true;
      continue;
    }
    if (a.isBgTask) continue;
    if (!inferredMuseTurnId && a.turnId) {
      inferredMuseTurnId = a.turnId;
    }
    const cleanText = a.markdown.trim();
    const fp = cleanText ? hashAssistantMarkdown(cleanText) : "";
    const prevFp = anchor.assistantFingerprints[a.id];
    const textChanged = Boolean(cleanText) && prevFp !== fp;
    const freshSrcs = a.imageSrcs.filter(
      (src) => !syncedMediaSet.has(src) && !seenSrcs.has(src) && isAllowedMediaSrc(src),
    );
    for (const src of freshSrcs) {
      seenSrcs.add(src);
      newMediaSrcs.push(src);
    }
    if (textChanged || freshSrcs.length > 0) {
      assistants.push({
        id: a.id,
        text: cleanText,
        fingerprint: fp,
        isBgTask: a.isBgTask,
        bgTaskState: a.bgTaskState,
        imageSrcs: freshSrcs,
      });
    }
  }

  return {
    matchedAnchor: true,
    hasForeignUser: false,
    anyWorking,
    museTurnId: inferredMuseTurnId,
    assistants,
    newMediaSrcs,
  };
}

function addBoundedSeenKey(set: Set<string>, key: string): void {
  if (set.has(key)) return;
  if (set.size >= MAX_SEEN_EVENT_KEYS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(key);
}

export function detectSidebarIntrusion(
  baseline: { rows: SidebarRowSummary[]; switcherUnread: boolean },
  current: { rows: SidebarRowSummary[]; switcherUnread: boolean },
  opts: {
    isCreatingNewThread: boolean;
    pendingNewThreadExpired?: boolean;
    isIdle: boolean;
    suppressTopChangedForAnchoredLateReply?: boolean;
    seenEventKeys: Set<string>;
  },
): MuseChromeForeignActivityEvent[] {
  if (current.rows.length === 0 && baseline.rows.length > 0) return [];
  const baseMainUnread = baseline.rows.find((r) => r.isMain)?.hasUnread ?? false;
  const emitOnce = (key: string, ev: MuseChromeForeignActivityEvent, out: MuseChromeForeignActivityEvent[]) => {
    if (opts.seenEventKeys.has(key)) return;
    addBoundedSeenKey(opts.seenEventKeys, key);
    out.push(ev);
  };
  // H9 / R2-M2: Delayed sidebar hydration (only Main Chat -> full list without new side unread dots),
  // while still inspecting Main Chat unread and switcherUnread in the same snapshot.
  if (
    baseline.rows.length <= 1 &&
    current.rows.length > baseline.rows.length + 1 &&
    !current.rows.some((r) => !r.isMain && r.hasUnread)
  ) {
    const hydrationEvents: MuseChromeForeignActivityEvent[] = [];
    const curMain = current.rows.find((r) => r.isMain);
    if (curMain && (opts.isIdle || !curMain.isCurrent) && !baseMainUnread && curMain.hasUnread) {
      emitOnce("unread:main", {
        kind: "unread_indicator",
        severity: "suspect",
        reason: "Phát hiện thông báo chưa đọc mới trên Main Chat của Muse.",
        details: { isMain: true, sig: curMain.sig },
      }, hydrationEvents);
    }
    if (!baseline.switcherUnread && current.switcherUnread) {
      emitOnce("unread:switcher", {
        kind: "unread_indicator",
        severity: "suspect",
        reason: "Phát hiện chỉ báo chưa đọc mới trên nút chuyển hội thoại Muse.",
        details: { switcherUnread: true },
      }, hydrationEvents);
    }
    return hydrationEvents;
  }
  const events: MuseChromeForeignActivityEvent[] = [];
  const baseSideRows = baseline.rows.filter((r) => !r.isMain);
  const baseSideSigs = new Set(baseSideRows.map((r) => r.sig));
  const baseUnreadBySig = new Map<string, boolean>();
  for (const r of baseSideRows) {
    baseUnreadBySig.set(r.sig, Boolean(baseUnreadBySig.get(r.sig)) || r.hasUnread);
  }
  const baseTopSideRow = baseSideRows[0] ?? null;
  const baseTopSideSig = baseTopSideRow?.sig ?? null;
  const hasCurrentSideRow = current.rows.some((r) => !r.isMain && r.isCurrent);

  const emit = (key: string, ev: MuseChromeForeignActivityEvent) => emitOnce(key, ev, events);

  for (const r of current.rows) {
    if (r.isMain) {
      if ((opts.isIdle || !r.isCurrent) && !baseMainUnread && r.hasUnread) {
        emit("unread:main", {
          kind: "unread_indicator",
          severity: "suspect",
          reason: "Phát hiện thông báo chưa đọc mới trên Main Chat của Muse.",
          details: { isMain: true, sig: r.sig },
        });
      }
      continue;
    }

    if (!opts.isIdle && r.isCurrent) continue;

    if (!baseSideSigs.has(r.sig)) {
      const allowPendingNewCurrent =
        !opts.isIdle &&
        opts.isCreatingNewThread &&
        !opts.pendingNewThreadExpired &&
        r.idx === 1 &&
        current.rows.length === baseline.rows.length + 1 &&
        !hasCurrentSideRow;
      if (allowPendingNewCurrent) continue;

      if (current.rows.length > baseline.rows.length) {
        emit(`foreign_thread:new:${r.sig}`, {
          kind: "foreign_thread",
          severity: "critical",
          reason: "Phát hiện side-chat mới lạ xuất hiện trên sidebar Muse.",
          details: { idx: r.idx, sig: r.sig, hasUnread: r.hasUnread },
        });
      } else if (current.rows.length === baseline.rows.length && r.idx === 1) {
        // H9: Distinguish top unread thread pushing bottom row off window from rename/scroll shift
        if (r.hasUnread) {
          emit(`foreign_thread:new:${r.sig}`, {
            kind: "foreign_thread",
            severity: "critical",
            reason: "Phát hiện side-chat mới lạ có tin nhắn chưa đọc ở đầu sidebar Muse.",
            details: { idx: r.idx, sig: r.sig, hasUnread: true },
          });
        } else {
          if (opts.isIdle && opts.suppressTopChangedForAnchoredLateReply && r.isCurrent) {
            continue;
          }
          emit(`unread:top-changed:${r.sig}`, {
            kind: "unread_indicator",
            severity: "suspect",
            reason: "Phát hiện thay đổi tiêu đề hoặc hội thoại mới ở đầu sidebar Muse.",
            details: { idx: r.idx, sig: r.sig, hasUnread: false },
          });
        }
      }
      continue;
    }

    if (
      r.idx === 1 &&
      baseTopSideSig !== null &&
      r.sig !== baseTopSideSig &&
      r.hasUnread
    ) {
      emit(`foreign_thread:jump:${r.sig}`, {
        kind: "foreign_thread",
        severity: "critical",
        reason: "Phát hiện hoạt động mới trên một side-chat khác nhảy lên đầu danh sách Muse.",
        details: { idx: r.idx, sig: r.sig },
      });
      continue;
    }

    if (r.hasUnread && !baseUnreadBySig.get(r.sig)) {
      emit(`unread:side:${r.sig}`, {
        kind: "unread_indicator",
        severity: "suspect",
        reason: "Phát hiện thông báo chưa đọc mới trên hội thoại khác của Muse.",
        details: { isMain: false, sig: r.sig, idx: r.idx },
      });
    }
  }

  if (!baseline.switcherUnread && current.switcherUnread) {
    emit("unread:switcher", {
      kind: "unread_indicator",
      severity: "suspect",
      reason: "Phát hiện chỉ báo chưa đọc mới trên nút chuyển hội thoại Muse.",
      details: { switcherUnread: true },
    });
  }

  // M2: Check ALL baseline side rows (up to MAX_SIDEBAR_ROWS=30), not just top 5
  if (baseline.rows.length >= 2 && current.rows.length > 0 && current.rows.length < baseline.rows.length) {
    const curSigs = new Set(current.rows.map((r) => r.sig));
    for (const br of baseSideRows) {
      if (!opts.isIdle && br.isCurrent) continue;
      if (!curSigs.has(br.sig)) {
        emit(`thread_deleted:${br.sig}`, {
          kind: "thread_deleted",
          severity: "suspect",
          reason: "Phát hiện một hội thoại trên sidebar Muse vừa biến mất.",
          details: { sig: br.sig, prevCount: baseline.rows.length, curCount: current.rows.length },
        });
      }
    }
  }

  return events;
}

function guessExtFromMime(mime: string): string {
  const clean = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (clean === "image/png") return ".png";
  if (clean === "image/jpeg") return ".jpg";
  if (clean === "image/webp") return ".webp";
  if (clean === "image/gif") return ".gif";
  return ".bin";
}

function parseThreadIdFromPath(pathname: string): string | null {
  const uuid = pathname.match(UUID_THREAD_RE);
  if (uuid?.[1]) return uuid[1];
  const gen = pathname.match(GENERIC_THREAD_RE);
  if (gen?.[1] && gen[1] !== "new") return gen[1];
  return null;
}

interface FencedCodeBlockSpan {
  startOffset: number;
  endOffset: number;
  fence: string;
  closed: boolean;
}

function scanFencedCodeBlocks(text: string): FencedCodeBlockSpan[] {
  const spans: FencedCodeBlockSpan[] = [];
  let open: { startOffset: number; fence: string; char: string; len: number } | null = null;
  let pos = 0;
  while (pos < text.length) {
    const nlIdx = text.indexOf("\n", pos);
    const lineEnd = nlIdx === -1 ? text.length : nlIdx + 1;
    const rawLine = nlIdx === -1 ? text.slice(pos) : text.slice(pos, nlIdx);
    const lineNoCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!open) {
      const m = lineNoCr.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
      if (m) {
        const fence = m[1]!;
        const info = m[2] ?? "";
        if (!(fence[0] === "`" && info.includes("`"))) {
          open = { startOffset: pos, fence, char: fence[0]!, len: fence.length };
        }
      }
    } else {
      const closeRe =
        open.char === "`"
          ? /^[ ]{0,3}(`{3,})[ \t]*$/
          : /^[ ]{0,3}(~{3,})[ \t]*$/;
      const cm = lineNoCr.match(closeRe);
      if (cm && cm[1]!.length >= open.len) {
        spans.push({
          startOffset: open.startOffset,
          endOffset: lineEnd,
          fence: open.fence,
          closed: true,
        });
        open = null;
      }
    }
    pos = lineEnd;
  }
  if (open) {
    spans.push({
      startOffset: open.startOffset,
      endOffset: text.length,
      fence: open.fence,
      closed: false,
    });
  }
  return spans;
}

export function computeStableDelta(
  emitted: string,
  full: string,
  isSettled: boolean,
): { nextEmitted: string; delta: string } {
  if (!full || full === emitted) return { nextEmitted: emitted, delta: "" };
  if (!full.startsWith(emitted)) {
    if (emitted.length === 0) {
      return isSettled ? { nextEmitted: full, delta: full } : { nextEmitted: emitted, delta: "" };
    }
    let lcp = 0;
    const minLen = Math.min(emitted.length, full.length);
    while (lcp < minLen && emitted.charCodeAt(lcp) === full.charCodeAt(lcp)) lcp += 1;
    const emittedOpen = scanFencedCodeBlocks(emitted).find((b) => !b.closed);
    const fullFences = scanFencedCodeBlocks(full);
    const enclosing = fullFences.find((b) => lcp > b.startOffset && lcp < b.endOffset);
    // Recover cleanly when an earlier bubble/phrase expands mid-stream before an already-emitted tail
    // (avoids duplicating the shared suffix or splitting words into a new paragraph on settle).
    if (!emittedOpen && !enclosing) {
      const emittedSuffix = emitted.slice(lcp);
      const fullTail = full.slice(lcp);
      if (emittedSuffix.trim().length >= 16) {
        const overlapIdx = fullTail.indexOf(emittedSuffix);
        if (overlapIdx > 0) {
          const continuation = fullTail.slice(overlapIdx + emittedSuffix.length);
          if (!continuation) {
            return { nextEmitted: full, delta: "" };
          }
          const sub = computeStableDelta(emittedSuffix, emittedSuffix + continuation, isSettled);
          return {
            nextEmitted: sub.delta
              ? full.slice(0, lcp + overlapIdx + emittedSuffix.length + sub.delta.length)
              : full.slice(0, lcp + overlapIdx + emittedSuffix.length),
            delta: sub.delta,
          };
        }
      }
    }
    if (!isSettled) return { nextEmitted: emitted, delta: "" };
    const sliceStart = enclosing ? enclosing.startOffset : lcp;
    const tail = full.slice(sliceStart);
    if (emittedOpen) {
      const closeLine = `${emitted.endsWith("\n") ? "" : "\n"}${emittedOpen.fence}`;
      if (!tail.trim()) return { nextEmitted: full, delta: closeLine };
      return { nextEmitted: full, delta: `${closeLine}\n\n${tail}` };
    }
    if (!tail.trim()) return { nextEmitted: emitted, delta: "" };
    return { nextEmitted: full, delta: `\n\n${tail}` };
  }
  let target = full;
  if (!isSettled) {
    const fences = scanFencedCodeBlocks(target);
    const lastFence = fences[fences.length - 1];
    if (lastFence && (!lastFence.closed || target.slice(lastFence.endOffset).trim() === "")) {
      let safeCut = lastFence.startOffset;
      while (safeCut > emitted.length && /[ \t\r\n]/.test(target[safeCut - 1]!)) {
        safeCut -= 1;
      }
      if (safeCut >= emitted.length) {
        target = target.slice(0, safeCut);
      }
    }
    const targetFences = scanFencedCodeBlocks(target);
    const lastTargetFence = targetFences[targetFences.length - 1];
    const endsAtClosedFence = Boolean(
      lastTargetFence && lastTargetFence.closed && target.slice(lastTargetFence.endOffset).trim() === "",
    );
    if (!endsAtClosedFence) {
      const tailMatch = target.match(/([*`\[~\\]{1,4})$/);
      if (tailMatch?.[1]) {
        const candidate = target.slice(0, target.length - tailMatch[1].length);
        if (candidate.length >= emitted.length && !scanFencedCodeBlocks(candidate).some((b) => !b.closed)) {
          target = candidate;
        }
      }
    }
  }
  if (target.length <= emitted.length) return { nextEmitted: emitted, delta: "" };
  return { nextEmitted: target, delta: target.slice(emitted.length) };
}

function sha256Short(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

export function parseMuseSubscriptionActionResponse(bodyText: string): MuseQuotaSnapshot {
  if (
    typeof bodyText !== "string" ||
    bodyText.length > MAX_QUOTA_RSC_BYTES ||
    Buffer.byteLength(bodyText, "utf8") > MAX_QUOTA_RSC_BYTES
  ) {
    throw new MuseQuotaParseError(
      "payload_too_large",
      "Phản hồi hạn mức Muse vượt quá giới hạn kích thước cho phép.",
    );
  }
  if (/^\s*<(?:!doctype|html)\b/i.test(bodyText)) {
    throw new MuseQuotaParseError("invalid_response", "Phản hồi hạn mức Muse không hợp lệ.");
  }
  const candidates: Record<string, unknown>[] = [];
  for (const line of bodyText.split(/\r?\n/)) {
    const m = line.match(/^[0-9a-f]+:(\{.*\})\s*$/);
    if (!m) continue;
    let row: unknown;
    try {
      row = JSON.parse(m[1]!);
    } catch {
      continue;
    }
    if (
      row &&
      typeof row === "object" &&
      !Array.isArray(row) &&
      (row as Record<string, unknown>).success === true
    ) {
      const cand = (row as Record<string, unknown>).subscription;
      if (cand && typeof cand === "object" && !Array.isArray(cand)) {
        candidates.push(cand as Record<string, unknown>);
      }
    }
  }
  if (candidates.length === 0) {
    throw new MuseQuotaParseError("invalid_response", "Phản hồi hạn mức Muse không hợp lệ.");
  }
  if (candidates.length > 1) {
    throw new MuseQuotaParseError(
      "invalid_schema",
      "Phản hồi hạn mức Muse chứa nhiều bản ghi trùng lặp không hợp lệ.",
    );
  }
  const sub = candidates[0]!;
  if (!sub.usage || typeof sub.usage !== "object" || Array.isArray(sub.usage)) {
    throw new MuseQuotaParseError(
      "missing_percent_used",
      "Thiếu dữ liệu percentUsed trong phản hồi hạn mức Muse.",
    );
  }
  const usage = sub.usage as Record<string, unknown>;
  const pctRaw = usage.percentUsed;
  if (typeof pctRaw !== "number" || !Number.isFinite(pctRaw)) {
    throw new MuseQuotaParseError(
      "missing_percent_used",
      "Thiếu dữ liệu percentUsed trong phản hồi hạn mức Muse.",
    );
  }
  const tier =
    sub.tier && typeof sub.tier === "object" && !Array.isArray(sub.tier)
      ? (sub.tier as Record<string, unknown>)
      : {};
  const agreement =
    sub.agreement && typeof sub.agreement === "object" && !Array.isArray(sub.agreement)
      ? (sub.agreement as Record<string, unknown>)
      : {};
  const topupBal = sub.topupBalance;
  const topupTot = sub.topupTotal;
  const hasTopupBal = typeof topupBal === "number" && Number.isFinite(topupBal) && topupBal >= 0;
  const hasTopupTot = typeof topupTot === "number" && Number.isFinite(topupTot) && topupTot >= 0;
  const topupPercentUsed =
    hasTopupBal && hasTopupTot && topupTot > 0
      ? Math.round(Math.max(0, Math.min(100, ((topupTot - topupBal) * 100) / topupTot)) * 10) / 10
      : null;
  const resetsAt = usage.resetsAt;
  const renewsAt = agreement.currentPeriodEndTime;
  const optStr = (v: unknown): string | null => (typeof v === "string" ? v.slice(0, 120) : null);
  return {
    tierId: optStr(tier.tierId),
    tierName: optStr(tier.name),
    isPaid: tier.isPaid === true,
    percentUsed: Math.max(0, Math.min(100, pctRaw)),
    quotaStatus: optStr(usage.quotaStatus),
    resetsAt:
      typeof resetsAt === "number" && Number.isFinite(resetsAt) && resetsAt > 0
        ? Math.trunc(resetsAt)
        : null,
    usageLabel: optStr(sub.usageRowLabel),
    usageValueLabel: optStr(sub.usageRowValueLabel),
    topupLabel: optStr(sub.topupRowLabel),
    topupValueLabel: optStr(sub.topupRowValueLabel),
    topupBalance: hasTopupBal ? Math.trunc(topupBal) : null,
    topupTotal: hasTopupTot ? Math.trunc(topupTot) : null,
    topupPercentUsed,
    renewsAt:
      typeof renewsAt === "number" && Number.isFinite(renewsAt) && renewsAt > 0
        ? Math.trunc(renewsAt)
        : null,
    fetchedAt: Date.now(),
  };
}

export function shouldReloadChromeTabForTurn(params: {
  nowMs: number;
  transportCreatedAt: number;
  hasEstablishedFreshPage: boolean;
  lastActivityAt: number;
  idleReloadMs: number;
  needsReloadBeforeNextTurn: boolean;
  hasDeliveryError?: boolean;
  pageTimeOrigin?: number | null;
  pageAgeMs?: number | null;
  pageLastActivityAt?: number | null;
}): { reload: boolean; reason: string | null } {
  if (params.needsReloadBeforeNextTurn) {
    return { reload: true, reason: "needs_reload_flag" };
  }
  if (params.hasDeliveryError) {
    return { reload: true, reason: "dom_delivery_error" };
  }
  if (params.idleReloadMs <= 0) {
    return { reload: false, reason: null };
  }

  const hasValidTimeOrigin =
    typeof params.pageTimeOrigin === "number" &&
    Number.isFinite(params.pageTimeOrigin) &&
    params.pageTimeOrigin > 0;
  const hasValidPageLastActive =
    typeof params.pageLastActivityAt === "number" &&
    Number.isFinite(params.pageLastActivityAt) &&
    params.pageLastActivityAt > 0;

  // Cold-start after server restart attaching to a Chrome tab loaded before this transport existed:
  // always reload once to guarantee a fresh Noise WebSocket and clean DOM/bridge state.
  if (
    !params.hasEstablishedFreshPage &&
    hasValidTimeOrigin &&
    params.pageTimeOrigin! < params.transportCreatedAt
  ) {
    return { reload: true, reason: "cold_start_preexisting_tab" };
  }

  // Process-tracked idle timeout
  if (params.nowMs - params.lastActivityAt >= params.idleReloadMs) {
    return { reload: true, reason: "ram_idle_timeout" };
  }

  // Page-tracked age / idle timeout (survives restarts & detects stale tabs via performance.timeOrigin / performance.now)
  if (hasValidTimeOrigin) {
    const effectivePageActiveAt = Math.max(
      params.pageTimeOrigin!,
      hasValidPageLastActive ? params.pageLastActivityAt! : 0,
      params.hasEstablishedFreshPage ? params.lastActivityAt : 0,
    );
    if (params.nowMs - effectivePageActiveAt >= params.idleReloadMs) {
      return { reload: true, reason: "page_time_origin_idle_timeout" };
    }
  } else if (
    typeof params.pageAgeMs === "number" &&
    Number.isFinite(params.pageAgeMs) &&
    params.pageAgeMs >= params.idleReloadMs
  ) {
    const recentActivity =
      (hasValidPageLastActive && params.nowMs - params.pageLastActivityAt! < params.idleReloadMs) ||
      (params.hasEstablishedFreshPage && params.nowMs - params.lastActivityAt < params.idleReloadMs);
    if (!recentActivity) {
      return { reload: true, reason: "page_age_idle_timeout" };
    }
  }

  return { reload: false, reason: null };
}

export function isMuseConnStatusUnhealthy(connStatus: string | null | undefined): boolean {
  const norm = String(connStatus ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!norm) return false;
  return /\b(is idle|is connecting|is warming up|is offline|is disconnected|has a connection error|reconnecting|disconnected|offline|connection error)\b/i.test(
    norm,
  );
}

export type MuseReadinessState = "ready" | "waiting" | "unknown";

export interface MuseRouteReadinessInput {
  path?: string | null;
  targetThreadId?: string | null;
  connStatus?: string | null;
  rpcConnectionState?: string | null;
  rpcIsReady?: boolean | null;
  wakeWaitingForPresence?: boolean | null;
  recoveryError?: boolean | null;
  historyLoaded?: boolean | null;
  isLoadingHistory?: boolean | null;
  hasProvisionalCachedHistory?: boolean | null;
  historyScopeMatches?: boolean | null;
  composerDeferred?: boolean | null;
}

export function evaluateMuseTransportReadiness(
  input: MuseRouteReadinessInput,
): { state: MuseReadinessState; reason: string } {
  if (isMuseConnStatusUnhealthy(input.connStatus)) {
    return { state: "waiting", reason: "conn_status_unhealthy" };
  }
  if (input.wakeWaitingForPresence === true) {
    return { state: "waiting", reason: "wake_waiting_for_presence" };
  }
  if (input.recoveryError === true) {
    return { state: "waiting", reason: "recovery_error" };
  }
  const rpcState =
    typeof input.rpcConnectionState === "string"
      ? input.rpcConnectionState.trim().toLowerCase()
      : "";
  if (rpcState.length > 0 && rpcState !== "connected") {
    return { state: "waiting", reason: `rpc_${rpcState}` };
  }
  if (input.rpcIsReady === false) {
    return { state: "waiting", reason: "rpc_not_ready" };
  }
  if (input.composerDeferred === true) {
    return { state: "waiting", reason: "composer_deferred" };
  }
  const isExistingThread =
    Boolean(input.targetThreadId) ||
    (typeof input.path === "string" && parseThreadIdFromPath(input.path) !== null);
  if (isExistingThread) {
    if (input.hasProvisionalCachedHistory === true) {
      return { state: "waiting", reason: "provisional_cached_history" };
    }
    if (input.historyScopeMatches === false) {
      return { state: "waiting", reason: "history_scope_mismatch" };
    }
    if (input.historyLoaded === false) {
      return { state: "waiting", reason: "history_not_loaded" };
    }
    if (input.isLoadingHistory === true) {
      return { state: "waiting", reason: "history_loading" };
    }
  }
  if (rpcState === "connected") {
    return { state: "ready", reason: "fiber_connected" };
  }
  return { state: "unknown", reason: "no_fiber_telemetry" };
}

export function hasNewPostAnchorMessage(params: {
  baselineIds: string[];
  baselineCount: number;
  currentItems: Array<{ id: string; busy?: boolean; hasDeliveryError?: boolean }>;
}): boolean {
  const rankMap = new Map<string, number>();
  for (const id of params.baselineIds) {
    if (id.length > 0 && !id.startsWith("idx-") && !rankMap.has(id)) {
      rankMap.set(id, rankMap.size);
    }
  }
  if (rankMap.size === 0) {
    return params.currentItems.length > params.baselineCount;
  }
  const visibleAnchors: Array<{ id: string; domIndex: number }> = [];
  for (let i = 0; i < params.currentItems.length; i++) {
    const id = params.currentItems[i]!.id;
    if (rankMap.has(id)) {
      visibleAnchors.push({ id, domIndex: i });
    }
  }
  let ordered = visibleAnchors.length > 0;
  if (ordered) {
    const seenAnchorIds = new Set<string>();
    let prevRank = -1;
    for (const anchor of visibleAnchors) {
      if (seenAnchorIds.has(anchor.id)) {
        ordered = false;
        break;
      }
      seenAnchorIds.add(anchor.id);
      const rank = rankMap.get(anchor.id);
      if (rank === undefined || rank <= prevRank) {
        ordered = false;
        break;
      }
      prevRank = rank;
    }
  }
  if (!ordered) {
    return (
      params.currentItems.length > params.baselineCount ||
      params.currentItems.some((item) => item.busy === true || item.hasDeliveryError === true)
    );
  }
  const minAnchorIdx = visibleAnchors[0]!.domIndex;
  for (let i = 0; i < params.currentItems.length; i++) {
    const item = params.currentItems[i]!;
    if (rankMap.has(item.id)) continue;
    if (i < minAnchorIdx) {
      if (
        item.id.length > 0 &&
        !item.id.startsWith("idx-") &&
        !item.busy &&
        !item.hasDeliveryError
      ) {
        continue;
      }
      return true;
    }
    return true;
  }
  return false;
}

function buildHasNewPostAnchorMessageExpr(baselineIds: string[], baselineCount: number): string {
  const cappedIds = baselineIds
    .filter((id) => id.length > 0 && !id.startsWith("idx-"))
    .slice(-200);
  return `(() => {
    const baseIds = ${JSON.stringify(cappedIds)};
    const baseCount = ${JSON.stringify(baselineCount)};
    const nodes = Array.from(document.querySelectorAll(${JSON.stringify(MUSE_DOM_SELECTORS.messageItem)}));
    const curItems = nodes.map((el) => ({
      id: (el.getAttribute("data-message-id") || "").trim(),
      busy: el.getAttribute("aria-busy") === "true",
      hasDeliveryError: Boolean(el.querySelector('[role="alert"][data-pel-impression="error_content_impression"]')),
    }));
    const rankMap = new Map();
    for (const id of baseIds) {
      if (id && !id.startsWith("idx-") && !rankMap.has(id)) {
        rankMap.set(id, rankMap.size);
      }
    }
    if (rankMap.size === 0) return curItems.length > baseCount;
    const anchors = [];
    for (let i = 0; i < curItems.length; i++) {
      const id = curItems[i].id;
      if (rankMap.has(id)) anchors.push({ id, domIndex: i });
    }
    let ordered = anchors.length > 0;
    if (ordered) {
      const seen = new Set();
      let prev = -1;
      for (const a of anchors) {
        if (seen.has(a.id)) { ordered = false; break; }
        seen.add(a.id);
        const r = rankMap.get(a.id);
        if (r === undefined || r <= prev) { ordered = false; break; }
        prev = r;
      }
    }
    if (!ordered) {
      return curItems.length > baseCount || curItems.some((it) => it.busy || it.hasDeliveryError);
    }
    const minAnchorIdx = anchors[0].domIndex;
    for (let i = 0; i < curItems.length; i++) {
      const it = curItems[i];
      if (rankMap.has(it.id)) continue;
      if (i < minAnchorIdx) {
        if (it.id && !it.id.startsWith("idx-") && !it.busy && !it.hasDeliveryError) continue;
        return true;
      }
      return true;
    }
    return false;
  })()`;
}

class MuseSafeUndeliveredRetryError extends Error {
  readonly userMessage?: string;

  constructor(userMessage?: string) {
    super("MUSE_SAFE_UNDELIVERED_RETRY");
    this.name = "MuseSafeUndeliveredRetryError";
    this.userMessage = userMessage;
  }
}

export class ChromeCdpMuseTransport implements MuseTransport {
  readonly cdpUrl: string;
  readonly accountId: string;
  private readonly explicitStageDir?: string;
  private stageDir: string | null = null;
  private readonly onForeignActivity?: (info: MuseChromeForeignActivityEvent) => void;
  private readonly onWatchStatus?: (ev: {
    status: "initializing" | "watching" | "coverage_lost" | "off";
    reason?: string | null;
    lastEventAt?: number;
  }) => void;
  private readonly onLateAssistantBubbles?: (
    payload: MuseLateAssistantSyncPayload,
  ) => Promise<MuseLateAssistantSyncResult | void>;
  private readonly loadPersistedAnchor?: (opts: {
    accountId: string;
    threadId: string;
  }) => SettledMuseTurnAnchor | null | Promise<SettledMuseTurnAnchor | null>;
  private readonly settleQuietMs: number;
  private readonly mcpPostToolCooldownMs: number;
  private readonly bgTaskPostCooldownMs: number;
  private readonly bgTaskMaxWaitMs: number;
  private readonly bgTaskDiscoveryGraceMs: number;
  private readonly goalActivityMaxWaitMs: number;
  private readonly goalActivityHardCapMs: number;
  private readonly promotionGraceMs: number;
  private readonly postDispatchAckTimeoutMs: number;
  private readonly idleReloadMs: number;
  private readonly presenceHeartbeatMs: number;
  private readonly connWakeTimeoutMs: number;
  private readonly explicitStuckStopFailFastMs: number | undefined;
  private readonly maxUndeliveredAutoRetries: number;
  private readonly idleReconnectBackoffMs: number[];
  private readonly idleHealthCheckMs: number;
  private readonly quotaTimeoutMs: number;
  private readonly existingThreadHydrateMs: number;
  private readonly clientFactory: (cdpUrl: string) => CdpClient;
  private client: CdpClient | null = null;
  private clientOpTail: Promise<void> = Promise.resolve();
  private lifecycleGen = 0;
  private quotaEpoch = 0;
  private reloadDepth = 0;
  private idleWatchWanted = false;
  private closed = false;
  private turnRunning = false;
  private readonly createdAt = Date.now();
  private hasEstablishedFreshPage = false;
  private lastActivityAt = Date.now();
  private needsReloadBeforeNextTurn = false;
  private presenceNudgeToggle = false;
  private cachedSubscriptionActionId: string | null = null;
  private quotaInFlight: Promise<{
    ok: boolean;
    quota?: MuseQuotaSnapshot | null;
    error?: string | null;
    httpStatus?: number | null;
    isAuthError?: boolean;
    isRateLimit?: boolean;
  }> | null = null;
  private idleWatchActive = false;
  private idleWatchGen = 0;
  private idleOwnerGen = 0;
  private idleOpTail: Promise<void> = Promise.resolve();
  private idleBridgeToken = "";
  private idleUnsubBinding: (() => void) | null = null;
  private idleUnsubNav: (() => void) | null = null;
  private idleHealthTimer: NodeJS.Timeout | null = null;
  private idleReconnectTimer: NodeJS.Timeout | null = null;
  private idleBackoffIdx = 0;
  private idleConsecutiveHealthFailures = 0;
  private lastWatchHeartbeatEmitAt = 0;
  private idleBaseline: {
    rows: SidebarRowSummary[];
    switcherUnread: boolean;
    mainUserIds: Set<string>;
    mainUserIdOrder: string[];
    path: string;
  } | null = null;
  private idleSeenKeys = new Set<string>();
  private readonly settledAnchors = new Map<string, SettledMuseTurnAnchor>();
  private lastIdleSnap: IdleDomSnapshot | null = null;
  private idleSyncEpoch = 0;
  private activeIdleSync: {
    epoch: number;
    studioTurnId: string;
    threadId: string;
    studioSessionId: string;
    controller: AbortController;
    promise: Promise<void>;
  } | null = null;
  private idleSyncRetryTimer: NodeJS.Timeout | null = null;
  private readonly idleSyncRetryCounts = new Map<string, number>();

  constructor(opts: ChromeCdpMuseTransportOptions) {
    this.cdpUrl = validateMuseCdpUrl(opts.cdpUrl);
    this.accountId = opts.accountId;
    this.explicitStageDir = opts.stageDir;
    this.onForeignActivity = opts.onForeignActivity;
    this.onWatchStatus = opts.onWatchStatus;
    this.onLateAssistantBubbles = opts.onLateAssistantBubbles;
    this.loadPersistedAnchor = opts.loadPersistedAnchor;
    this.settleQuietMs = opts.settleQuietMs ?? DEFAULT_SETTLE_QUIET_MS;
    this.mcpPostToolCooldownMs = opts.mcpPostToolCooldownMs ?? DEFAULT_MCP_COOLDOWN_MS;
    this.bgTaskPostCooldownMs = opts.bgTaskPostCooldownMs ?? DEFAULT_BG_TASK_COOLDOWN_MS;
    this.bgTaskMaxWaitMs = opts.bgTaskMaxWaitMs ?? DEFAULT_BG_TASK_MAX_WAIT_MS;
    this.bgTaskDiscoveryGraceMs =
      opts.bgTaskDiscoveryGraceMs !== undefined
        ? Math.max(0, opts.bgTaskDiscoveryGraceMs)
        : this.settleQuietMs >= 500
          ? DEFAULT_BG_DISCOVERY_GRACE_MS
          : 0;
    this.goalActivityMaxWaitMs = Math.max(
      0,
      opts.goalActivityMaxWaitMs ?? DEFAULT_GOAL_ACTIVITY_MAX_WAIT_MS,
    );
    this.goalActivityHardCapMs = Math.max(
      this.goalActivityMaxWaitMs,
      opts.goalActivityHardCapMs ?? DEFAULT_GOAL_ACTIVITY_HARD_CAP_MS,
    );
    this.promotionGraceMs = opts.promotionGraceMs ?? DEFAULT_PROMOTION_GRACE_MS;
    this.postDispatchAckTimeoutMs =
      opts.postDispatchAckTimeoutMs ?? DEFAULT_POST_DISPATCH_ACK_TIMEOUT_MS;
    this.idleReloadMs = opts.idleReloadMs ?? DEFAULT_IDLE_RELOAD_MS;
    this.presenceHeartbeatMs = Math.max(0, opts.presenceHeartbeatMs ?? DEFAULT_PRESENCE_HEARTBEAT_MS);
    this.connWakeTimeoutMs = Math.max(0, opts.connWakeTimeoutMs ?? DEFAULT_CONN_WAKE_TIMEOUT_MS);
    this.explicitStuckStopFailFastMs =
      opts.stuckStopFailFastMs !== undefined ? Math.max(0, opts.stuckStopFailFastMs) : undefined;
    this.maxUndeliveredAutoRetries = Math.max(
      0,
      Math.trunc(opts.maxUndeliveredAutoRetries ?? DEFAULT_MAX_UNDELIVERED_AUTO_RETRIES),
    );
    this.idleReconnectBackoffMs =
      opts.idleReconnectBackoffMs && opts.idleReconnectBackoffMs.length > 0
        ? opts.idleReconnectBackoffMs
        : IDLE_RECONNECT_BACKOFF_MS;
    this.idleHealthCheckMs = opts.idleHealthCheckMs ?? IDLE_HEALTH_CHECK_MS;
    this.quotaTimeoutMs = opts.quotaTimeoutMs ?? DEFAULT_QUOTA_TIMEOUT_MS;
    this.existingThreadHydrateMs = Math.max(0, opts.existingThreadHydrateMs ?? 1_200);
    this.clientFactory = opts.clientFactory ?? ((url) => new CdpClient({ cdpUrl: url }));
  }

  isConnected(): boolean {
    return Boolean(this.client?.isConnected());
  }

  getStageDir(): string | null {
    if (this.stageDir && fs.existsSync(this.stageDir)) return this.stageDir;
    if (this.explicitStageDir) {
      fs.mkdirSync(this.explicitStageDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(this.explicitStageDir, 0o700);
      this.stageDir = this.explicitStageDir;
      return this.stageDir;
    }
    const safeAcc = this.accountId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "acc";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `muse-chrome-${safeAcc}-`));
    fs.chmodSync(dir, 0o700);
    this.stageDir = dir;
    return dir;
  }

  private emitWatchStatusSafe(ev: {
    status: "initializing" | "watching" | "coverage_lost" | "off";
    reason?: string | null;
    lastEventAt?: number;
  }): void {
    try {
      this.onWatchStatus?.(ev);
    } catch (err) {
      console.warn("[muse-chrome] onWatchStatus callback failed:", sanitizeIdleWatchReason(err));
    }
  }

  private logDiag(event: string, fields: Record<string, unknown>): void {
    try {
      console.info(
        `[muse-chrome] ${event} ${JSON.stringify({ accountId: this.accountId, ...fields })}`,
      );
    } catch {
      // best effort scalar diagnostics
    }
  }

  private withClientLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.clientOpTail.then(fn, fn);
    this.clientOpTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async ensureClient(opts?: { attachOnly?: boolean }): Promise<CdpClient> {
    return this.withClientLock(async () => {
      if (this.closed) {
        throw new Error("Chrome CDP transport đã đóng.");
      }
      const gen = this.lifecycleGen;
      if (!this.client) {
        this.client = this.clientFactory(this.cdpUrl);
      }
      let targetClient = this.client;
      if (targetClient.isConnected() && opts?.attachOnly) {
        // R2-M4: Verify the existing connected tab is still on an allowed Muse origin
        const rawUrl = await targetClient
          .evaluate<unknown>("location.href")
          .catch(() => null);
        if (this.closed || this.lifecycleGen !== gen || this.client !== targetClient) {
          throw new Error("Chrome CDP transport đã thay đổi hoặc đóng.");
        }
        const curHref =
          typeof rawUrl === "string"
            ? rawUrl
            : rawUrl && typeof rawUrl === "object" && typeof (rawUrl as { url?: unknown }).url === "string"
              ? ((rawUrl as { url: string }).url)
              : "";
        if (curHref && !isAllowedMuseUrl(curHref) && !isAuthCheckpointUrl(curHref)) {
          const stale = targetClient;
          targetClient = this.clientFactory(this.cdpUrl);
          this.client = targetClient;
          await stale.close().catch(() => {});
          if (this.closed || this.lifecycleGen !== gen || this.client !== targetClient) {
            await targetClient.close().catch(() => {});
            throw new Error("Chrome CDP transport đã thay đổi hoặc đóng.");
          }
        }
      }
      if (!targetClient.isConnected()) {
        await targetClient.connectToMusePage({
          museOrigin: MUSE_ORIGIN,
          attachOnly: opts?.attachOnly,
        });
        if (this.closed || this.lifecycleGen !== gen || this.client !== targetClient) {
          await targetClient.close().catch(() => {});
          throw new Error("Chrome CDP transport đã thay đổi hoặc đóng.");
        }
      }
      return targetClient;
    });
  }

  private runIdleOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.idleOpTail.then(fn, fn);
    this.idleOpTail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private clearIdleTimers(): void {
    if (this.idleHealthTimer) {
      clearInterval(this.idleHealthTimer);
      this.idleHealthTimer = null;
    }
    if (this.idleReconnectTimer) {
      clearTimeout(this.idleReconnectTimer);
      this.idleReconnectTimer = null;
    }
  }

  private abortIdleSync(reason?: string): void {
    this.idleSyncEpoch += 1;
    if (this.idleSyncRetryTimer) {
      clearTimeout(this.idleSyncRetryTimer);
      this.idleSyncRetryTimer = null;
    }
    const active = this.activeIdleSync;
    if (active && !active.controller.signal.aborted) {
      active.controller.abort(new Error(reason ?? "Idle sync aborted"));
    }
  }

  private cacheSettledAnchor(anchor: SettledMuseTurnAnchor): void {
    this.settledAnchors.delete(anchor.threadId);
    this.settledAnchors.set(anchor.threadId, {
      ...anchor,
      syncedAssistantIds: [...anchor.syncedAssistantIds],
      assistantFingerprints: { ...anchor.assistantFingerprints },
      syncedMediaKeys: [...anchor.syncedMediaKeys],
    });
    if (this.settledAnchors.size > MAX_SETTLED_ANCHORS) {
      const oldest = this.settledAnchors.keys().next().value;
      if (oldest !== undefined) this.settledAnchors.delete(oldest);
    }
  }

  activateSettledTurnAnchor(anchor: SettledMuseTurnAnchor): void {
    if (this.closed || !anchor.threadId || !anchor.studioTurnId) return;
    this.cacheSettledAnchor(anchor);
    this.idleSyncRetryCounts.delete(anchor.studioTurnId);
    if (
      this.idleWatchActive &&
      !this.turnRunning &&
      this.lastIdleSnap?.threadId === anchor.threadId
    ) {
      this.maybeTriggerIdleLateSync(this.lastIdleSnap);
    }
  }

  invalidateSettledTurnAnchors(filter?: {
    threadId?: string;
    studioSessionId?: string;
    studioTurnId?: string;
    all?: true;
  }): void {
    const matchAll = !filter || filter.all === true;
    const matches = (a: { threadId: string; studioSessionId: string; studioTurnId: string }) =>
      matchAll ||
      (filter.threadId !== undefined && a.threadId === filter.threadId) ||
      (filter.studioSessionId !== undefined && a.studioSessionId === filter.studioSessionId) ||
      (filter.studioTurnId !== undefined && a.studioTurnId === filter.studioTurnId);
    for (const [tid, a] of this.settledAnchors) {
      if (matches(a)) {
        this.settledAnchors.delete(tid);
        this.idleSyncRetryCounts.delete(a.studioTurnId);
      }
    }
    if (this.activeIdleSync && matches(this.activeIdleSync)) {
      this.abortIdleSync("Anchor invalidated");
    }
  }

  private async resolveAnchorForThread(threadId: string): Promise<SettledMuseTurnAnchor | null> {
    const cached = this.settledAnchors.get(threadId);
    if (cached) return cached;
    if (!this.loadPersistedAnchor) return null;
    try {
      const loaded = await this.loadPersistedAnchor({
        accountId: this.accountId,
        threadId,
      });
      if (loaded && loaded.threadId === threadId && loaded.accountId === this.accountId) {
        this.cacheSettledAnchor(loaded);
        return this.settledAnchors.get(threadId) ?? loaded;
      }
    } catch {
      // ignore loader error; fail closed (no automatic sync)
    }
    return null;
  }

  private maybeTriggerIdleLateSync(snap: IdleDomSnapshot): void {
    if (!this.onLateAssistantBubbles || this.closed || !this.idleWatchActive || this.turnRunning) {
      return;
    }
    if (!snap.threadId) return;
    const cached = this.settledAnchors.get(snap.threadId);
    if (!cached) {
      if (this.loadPersistedAnchor && snap.assistantItems.length > 0 && !this.activeIdleSync) {
        const epoch = this.idleSyncEpoch;
        const ownerGen = this.idleOwnerGen;
        const threadId = snap.threadId;
        void this.resolveAnchorForThread(threadId).then((loaded) => {
          if (
            !loaded ||
            this.closed ||
            this.turnRunning ||
            !this.idleWatchActive ||
            epoch !== this.idleSyncEpoch ||
            ownerGen !== this.idleOwnerGen
          ) {
            return;
          }
          if (this.lastIdleSnap?.threadId === threadId) {
            this.maybeTriggerIdleLateSync(this.lastIdleSnap);
          }
        });
      }
      return;
    }
    const selection = selectLateAssistantItems(cached, snap);
    if (!selection.matchedAnchor) return;
    if (selection.hasForeignUser) {
      this.invalidateSettledTurnAnchors({
        threadId: cached.threadId,
        studioTurnId: cached.studioTurnId,
      });
      return;
    }
    if (selection.assistants.length === 0 && selection.newMediaSrcs.length === 0) {
      return;
    }
    this.scheduleIdleLateSync(cached);
  }

  private scheduleIdleLateSync(anchor: SettledMuseTurnAnchor): void {
    if (!this.onLateAssistantBubbles || this.closed || !this.idleWatchActive || this.turnRunning) {
      return;
    }
    if (this.activeIdleSync) {
      return;
    }
    const epoch = this.idleSyncEpoch;
    const ownerGen = this.idleOwnerGen;
    const controller = new AbortController();
    const isStillValid = (): boolean =>
      !this.closed &&
      !this.turnRunning &&
      this.idleWatchActive &&
      epoch === this.idleSyncEpoch &&
      ownerGen === this.idleOwnerGen &&
      !controller.signal.aborted &&
      this.settledAnchors.get(anchor.threadId)?.studioTurnId === anchor.studioTurnId;

    const promise = (async () => {
      const downloadedItems: MuseLateAssistantMediaCandidate[] = [];
      const unlinkDownloaded = (excludeSrcs?: Set<string>) => {
        for (const entry of downloadedItems) {
          if (excludeSrcs?.has(entry.src)) continue;
          try {
            fs.unlinkSync(entry.item.tempPath);
          } catch {}
        }
      };
      try {
        const snap = this.lastIdleSnap;
        const curAnchor = this.settledAnchors.get(anchor.threadId);
        if (!snap || !curAnchor || !isStillValid()) return;
        const selection = selectLateAssistantItems(curAnchor, snap);
        if (!selection.matchedAnchor || selection.hasForeignUser) {
          if (selection.hasForeignUser) {
            this.invalidateSettledTurnAnchors({
              threadId: curAnchor.threadId,
              studioTurnId: curAnchor.studioTurnId,
            });
          }
          return;
        }
        if (selection.assistants.length === 0 && selection.newMediaSrcs.length === 0) return;

        const client = this.client;
        const turnReqId = `late-${crypto.randomBytes(4).toString("hex")}`;
        let remainingBytes = Math.max(0, MAX_TOTAL_MEDIA_BYTES_PER_TURN - curAnchor.syncedMediaBytes);
        let remainingCount = Math.max(0, MAX_MEDIA_PER_TURN - curAnchor.syncedMediaKeys.length);
        if (client && client.isConnected() && remainingCount > 0 && remainingBytes > 0) {
          for (const src of selection.newMediaSrcs) {
            if (remainingCount <= 0 || remainingBytes <= 0 || !isStillValid()) break;
            const item = await this.downloadMediaItem(
              client,
              src,
              turnReqId,
              remainingBytes,
              controller.signal,
            );
            if (!isStillValid()) {
              if (item) {
                try {
                  fs.unlinkSync(item.tempPath);
                } catch {}
              }
              unlinkDownloaded();
              return;
            }
            if (item) {
              downloadedItems.push({ src, item });
              remainingBytes = Math.max(0, remainingBytes - (item.bytes ?? 0));
              remainingCount -= 1;
            }
          }
        }
        if (!isStillValid()) {
          unlinkDownloaded();
          return;
        }
        if (selection.assistants.length === 0 && downloadedItems.length === 0) return;
        const res = await this.onLateAssistantBubbles?.({
          accountId: curAnchor.accountId,
          studioSessionId: curAnchor.studioSessionId,
          studioTurnId: curAnchor.studioTurnId,
          threadId: curAnchor.threadId,
          sentUserMsgId: curAnchor.sentUserMsgId,
          museTurnId: selection.museTurnId,
          assistants: selection.assistants.map((a) => ({
            id: a.id,
            text: a.text,
            fingerprint: a.fingerprint,
            ...(a.isBgTask !== undefined ? { isBgTask: a.isBgTask } : {}),
            ...(a.bgTaskState !== undefined ? { bgTaskState: a.bgTaskState } : {}),
          })),
          media: downloadedItems,
          turnReqId,
          signal: controller.signal,
          isStillValid,
        });
        if (!isStillValid()) {
          unlinkDownloaded();
          return;
        }
        if (res && (res.ok === false || res.retryable)) {
          unlinkDownloaded();
          if (res.retryable) {
            const tries = (this.idleSyncRetryCounts.get(curAnchor.studioTurnId) ?? 0) + 1;
            this.idleSyncRetryCounts.set(curAnchor.studioTurnId, tries);
            if (tries <= MAX_IDLE_SYNC_RETRIES && isStillValid()) {
              const delay = IDLE_SYNC_BACKOFF_MS[Math.min(tries - 1, IDLE_SYNC_BACKOFF_MS.length - 1)]!;
              this.idleSyncRetryTimer = setTimeout(() => {
                this.idleSyncRetryTimer = null;
                if (this.lastIdleSnap && isStillValid()) {
                  this.maybeTriggerIdleLateSync(this.lastIdleSnap);
                }
              }, delay);
              this.idleSyncRetryTimer.unref?.();
            }
          }
          return;
        }
        const acceptedSrcs = res?.acceptedMediaSrcs
          ? new Set(res.acceptedMediaSrcs)
          : new Set(downloadedItems.map((d) => d.src));
        unlinkDownloaded(acceptedSrcs);
        const latestAnchor = this.settledAnchors.get(curAnchor.threadId);
        if (latestAnchor && latestAnchor.studioTurnId === curAnchor.studioTurnId) {
          const nextIds = new Set(latestAnchor.syncedAssistantIds);
          const nextFps = { ...latestAnchor.assistantFingerprints };
          for (const a of selection.assistants) {
            nextIds.add(a.id);
            if (a.fingerprint) nextFps[a.id] = a.fingerprint;
          }
          const nextMediaKeys = new Set(latestAnchor.syncedMediaKeys);
          let nextMediaBytes = latestAnchor.syncedMediaBytes;
          for (const d of downloadedItems) {
            if (acceptedSrcs.has(d.src) && !nextMediaKeys.has(d.src)) {
              nextMediaKeys.add(d.src);
              nextMediaBytes += d.item.bytes ?? 0;
            }
          }
          this.cacheSettledAnchor({
            ...latestAnchor,
            museTurnId: latestAnchor.museTurnId ?? selection.museTurnId,
            syncedAssistantIds: Array.from(nextIds),
            assistantFingerprints: nextFps,
            syncedMediaKeys: Array.from(nextMediaKeys),
            syncedMediaBytes: nextMediaBytes,
          });
        }
        this.idleSyncRetryCounts.delete(curAnchor.studioTurnId);
      } catch {
        unlinkDownloaded();
        if (isStillValid()) {
          const tries = (this.idleSyncRetryCounts.get(anchor.studioTurnId) ?? 0) + 1;
          this.idleSyncRetryCounts.set(anchor.studioTurnId, tries);
          if (tries <= MAX_IDLE_SYNC_RETRIES) {
            const delay = IDLE_SYNC_BACKOFF_MS[Math.min(tries - 1, IDLE_SYNC_BACKOFF_MS.length - 1)]!;
            this.idleSyncRetryTimer = setTimeout(() => {
              this.idleSyncRetryTimer = null;
              if (this.lastIdleSnap && isStillValid()) {
                this.maybeTriggerIdleLateSync(this.lastIdleSnap);
              }
            }, delay);
            this.idleSyncRetryTimer.unref?.();
          }
        }
      } finally {
        if (this.activeIdleSync?.epoch === epoch) {
          this.activeIdleSync = null;
          if (
            this.lastIdleSnap &&
            isStillValid() &&
            this.lastIdleSnap.threadId === anchor.threadId
          ) {
            const afterAnchor = this.settledAnchors.get(anchor.threadId);
            if (afterAnchor) {
              const more = selectLateAssistantItems(afterAnchor, this.lastIdleSnap);
              if (
                more.matchedAnchor &&
                !more.hasForeignUser &&
                (more.assistants.length > 0 || more.newMediaSrcs.length > 0)
              ) {
                this.scheduleIdleLateSync(afterAnchor);
              }
            }
          }
        }
      }
    })();

    this.activeIdleSync = {
      epoch,
      studioTurnId: anchor.studioTurnId,
      threadId: anchor.threadId,
      studioSessionId: anchor.studioSessionId,
      controller,
      promise,
    };
  }

  private async teardownIdleObserver(client: CdpClient | null, ownerGen?: number): Promise<void> {
    if (ownerGen !== undefined && ownerGen !== this.idleOwnerGen) {
      return;
    }
    this.abortIdleSync("Idle observer torn down");
    this.idleWatchActive = false;
    this.idleConsecutiveHealthFailures = 0;
    this.idleUnsubBinding?.();
    this.idleUnsubBinding = null;
    this.idleUnsubNav?.();
    this.idleUnsubNav = null;
    if (this.idleHealthTimer) {
      clearInterval(this.idleHealthTimer);
      this.idleHealthTimer = null;
    }
    if (client && client.isConnected()) {
      await client
        .evaluate(
          "if (typeof window.__kstudio_idle_watch_cleanup === 'function') window.__kstudio_idle_watch_cleanup();",
        )
        .catch(() => {});
      await client.send("Runtime.removeBinding", { name: IDLE_BINDING_NAME }).catch(() => {});
    }
  }

  private scheduleIdleReconnect(reason: string): void {
    if (this.closed || !this.idleWatchWanted || this.turnRunning) return;
    if (this.idleReconnectTimer) return;
    const safeReason = sanitizeIdleWatchReason(reason);
    const delay =
      this.idleReconnectBackoffMs[
        Math.min(this.idleBackoffIdx, this.idleReconnectBackoffMs.length - 1)
      ]!;
    this.idleBackoffIdx = Math.min(this.idleBackoffIdx + 1, this.idleReconnectBackoffMs.length);
    // R2-H4: Arm reconnect timer BEFORE invoking external callback so a throw can never kill recovery
    this.idleReconnectTimer = setTimeout(() => {
      this.idleReconnectTimer = null;
      if (this.closed || !this.idleWatchWanted || this.turnRunning) return;
      void this.runIdleOp(() => this.installIdleWatchInternal());
    }, delay);
    this.idleReconnectTimer.unref?.();
    this.emitWatchStatusSafe({ status: "coverage_lost", reason: safeReason });
  }

  private handleIdleSnapshot(snap: IdleDomSnapshot): void {
    if (!this.idleWatchActive || this.turnRunning) return;
    this.idleConsecutiveHealthFailures = 0;
    if (snap.hasLogin || isAuthCheckpointUrl(snap.url)) {
      this.abortIdleSync("Auth checkpoint detected");
      const gen = ++this.idleWatchGen;
      const owner = this.idleOwnerGen;
      void gen;
      void this.runIdleOp(async () => {
        await this.teardownIdleObserver(this.client, owner);
        this.scheduleIdleReconnect("Chrome GUI yêu cầu đăng nhập/checkpoint Muse.");
      });
      return;
    }
    this.lastIdleSnap = snap;
    const now = Date.now();
    if (!this.idleBaseline) {
      this.idleBaseline = {
        rows: snap.sidebarRows,
        switcherUnread: snap.switcherUnread,
        mainUserIds: new Set(snap.mainUserIds),
        mainUserIdOrder: [...snap.mainUserIds],
        path: snap.path,
      };
      this.lastWatchHeartbeatEmitAt = now;
      this.emitWatchStatusSafe({ status: "watching", lastEventAt: now });
      this.maybeTriggerIdleLateSync(snap);
      return;
    }
    if (now - this.lastWatchHeartbeatEmitAt >= WATCH_HEARTBEAT_EMIT_INTERVAL_MS) {
      this.lastWatchHeartbeatEmitAt = now;
      this.emitWatchStatusSafe({ status: "watching", lastEventAt: now });
    }
    // R2-M3: Update baseline path on SPA route transitions; re-seed Main Chat ids when returning to "/"
    if (this.idleBaseline.path !== snap.path) {
      this.abortIdleSync("SPA route changed");
      this.idleBaseline.path = snap.path;
      if (snap.path === "/") {
        this.idleBaseline.mainUserIds = new Set(snap.mainUserIds);
        this.idleBaseline.mainUserIdOrder = [...snap.mainUserIds];
      }
    }
    if (snap.path === "/" && this.idleBaseline.path === "/") {
      // H9: Only treat IDs appended AFTER the last known baseline ID as new messages.
      // Older history prepended above the baseline is absorbed silently.
      let idsToCheck = snap.mainUserIds;
      const lastBaseId =
        this.idleBaseline.mainUserIdOrder.length > 0
          ? this.idleBaseline.mainUserIdOrder[this.idleBaseline.mainUserIdOrder.length - 1]
          : undefined;
      if (lastBaseId) {
        const lastBaseIdx = snap.mainUserIds.lastIndexOf(lastBaseId);
        if (lastBaseIdx >= 0) {
          for (let i = 0; i <= lastBaseIdx; i++) {
            this.idleBaseline.mainUserIds.add(snap.mainUserIds[i]!);
          }
          idsToCheck = snap.mainUserIds.slice(lastBaseIdx + 1);
        }
      }
      for (const uid of idsToCheck) {
        if (!this.idleBaseline.mainUserIds.has(uid)) {
          const key = `foreign_main_chat:${uid}`;
          if (!this.idleSeenKeys.has(key)) {
            addBoundedSeenKey(this.idleSeenKeys, key);
            this.onForeignActivity?.({
              kind: "foreign_main_chat",
              severity: "critical",
              messageId: uid,
              reason: "Phát hiện tin nhắn người dùng lạ trên Main Chat Muse khi K Studio đang rảnh.",
            });
          }
        }
      }
    }
    const anchoredForRoute = snap.threadId ? this.settledAnchors.get(snap.threadId) : undefined;
    const lateSelection = anchoredForRoute ? selectLateAssistantItems(anchoredForRoute, snap) : null;
    const suppressTopChangedForAnchoredLateReply = Boolean(
      lateSelection &&
        lateSelection.matchedAnchor &&
        !lateSelection.hasForeignUser &&
        (lateSelection.assistants.length > 0 || lateSelection.newMediaSrcs.length > 0),
    );
    const events = detectSidebarIntrusion(
      { rows: this.idleBaseline.rows, switcherUnread: this.idleBaseline.switcherUnread },
      { rows: snap.sidebarRows, switcherUnread: snap.switcherUnread },
      {
        isCreatingNewThread: false,
        isIdle: true,
        suppressTopChangedForAnchoredLateReply,
        seenEventKeys: this.idleSeenKeys,
      },
    );
    for (const ev of events) {
      this.onForeignActivity?.(ev);
    }
    this.maybeTriggerIdleLateSync(snap);
    // M2: Rolling baseline for cleared unreads & H9 delayed sidebar hydration
    if (
      this.idleBaseline.rows.length <= 1 &&
      snap.sidebarRows.length > this.idleBaseline.rows.length + 1 &&
      !snap.sidebarRows.some((r) => !r.isMain && r.hasUnread)
    ) {
      this.idleBaseline.rows = snap.sidebarRows;
      return;
    }
    const curUnreadBySig = new Map<string, boolean>();
    for (const r of snap.sidebarRows) {
      curUnreadBySig.set(r.sig, Boolean(curUnreadBySig.get(r.sig)) || r.hasUnread);
    }
    this.idleBaseline.rows = this.idleBaseline.rows.map((br) => {
      const curUnread = curUnreadBySig.get(br.sig);
      if (br.hasUnread && curUnread === false) {
        this.idleSeenKeys.delete(br.isMain ? "unread:main" : `unread:side:${br.sig}`);
        return { ...br, hasUnread: false };
      }
      if (!br.hasUnread && curUnread === true) {
        return { ...br, hasUnread: true };
      }
      return br;
    });
    if (this.idleBaseline.switcherUnread && !snap.switcherUnread) {
      this.idleBaseline.switcherUnread = false;
      this.idleSeenKeys.delete("unread:switcher");
    } else if (!this.idleBaseline.switcherUnread && snap.switcherUnread) {
      this.idleBaseline.switcherUnread = true;
    }
  }

  private async installIdleWatchInternal(): Promise<void> {
    if (!this.idleWatchWanted || this.turnRunning || this.idleWatchActive) return;
    const gen = ++this.idleWatchGen;
    this.idleOwnerGen = gen;
    let client: CdpClient | null = null;
    try {
      client = await this.ensureClient({ attachOnly: true });
      if (!this.idleWatchWanted || this.turnRunning || gen !== this.idleWatchGen) return;
      await client.send("Runtime.addBinding", { name: IDLE_BINDING_NAME });
      if (!this.idleWatchWanted || this.turnRunning || gen !== this.idleWatchGen) {
        if (gen === this.idleOwnerGen) {
          await client.send("Runtime.removeBinding", { name: IDLE_BINDING_NAME }).catch(() => {});
        }
        return;
      }
      const token = crypto.randomBytes(12).toString("hex");
      this.idleBridgeToken = token;
      this.idleSeenKeys.clear();
      this.idleUnsubBinding?.();
      this.idleUnsubBinding = client.onEvent("Runtime.bindingCalled", (params) => {
        if (gen !== this.idleOwnerGen) return;
        if (params.name !== IDLE_BINDING_NAME || typeof params.payload !== "string") return;
        let valid: IdleDomSnapshot | null = null;
        try {
          const parsed = JSON.parse(params.payload);
          valid = parseAndValidateIdleSnapshot(parsed, this.idleBridgeToken);
        } catch {
          return;
        }
        if (!valid) return;
        try {
          this.handleIdleSnapshot(valid);
        } catch (err) {
          console.warn("[muse-chrome] idle snapshot handler error:", sanitizeIdleWatchReason(err));
        }
      });
      this.idleUnsubNav?.();
      this.idleUnsubNav = client.onEvent("Page.frameNavigated", (params) => {
        if (gen !== this.idleOwnerGen || !this.idleWatchWanted || this.turnRunning) return;
        const frame = params.frame as { parentId?: string; url?: string } | undefined;
        if (frame?.parentId) return;
        const nextUrl = typeof frame?.url === "string" ? frame.url : "";
        if (!isAllowedMuseUrl(nextUrl) || isAuthCheckpointUrl(nextUrl)) {
          void this.runIdleOp(async () => {
            if (gen !== this.idleOwnerGen) return;
            await this.teardownIdleObserver(client, gen);
            this.scheduleIdleReconnect("Chrome GUI yêu cầu đăng nhập/checkpoint Muse.");
          });
          return;
        }
        // Top-frame reload/navigation wipes injected JS observer -> trigger immediate verify/reinstall
        void this.runIdleOp(async () => {
          if (gen !== this.idleOwnerGen || !this.idleWatchActive || this.turnRunning) return;
          const raw = await client
            ?.evaluate<unknown>(
              "window.__kstudio_idle_watch_snapshot ? window.__kstudio_idle_watch_snapshot() : null",
            )
            .catch(() => null);
          if (gen !== this.idleOwnerGen) return;
          if (!raw) {
            await this.teardownIdleObserver(client, gen);
            this.scheduleIdleReconnect("Chrome DOM observer bị mất sau khi tải lại trang.");
          }
        });
      });
      const rawInit = await client.evaluate<unknown>(
        buildIdleWatchInstallScript(IDLE_BINDING_NAME, token),
      );
      if (!this.idleWatchWanted || this.turnRunning || gen !== this.idleWatchGen) {
        await this.teardownIdleObserver(client, gen);
        return;
      }
      const initSnap = parseAndValidateIdleSnapshot(rawInit, token);
      if (!initSnap) {
        await this.teardownIdleObserver(client, gen);
        this.scheduleIdleReconnect("Không đọc được trạng thái ban đầu của Chrome GUI.");
        return;
      }
      if (initSnap.hasLogin || isAuthCheckpointUrl(initSnap.url)) {
        await this.teardownIdleObserver(client, gen);
        this.scheduleIdleReconnect("Chrome GUI yêu cầu đăng nhập/checkpoint Muse.");
        return;
      }
      this.idleBaseline = {
        rows: initSnap.sidebarRows,
        switcherUnread: initSnap.switcherUnread,
        mainUserIds: new Set(initSnap.mainUserIds),
        mainUserIdOrder: [...initSnap.mainUserIds],
        path: initSnap.path,
      };
      this.lastIdleSnap = initSnap;
      this.idleWatchActive = true;
      this.idleBackoffIdx = 0;
      this.idleConsecutiveHealthFailures = 0;
      const now = Date.now();
      this.lastWatchHeartbeatEmitAt = now;
      this.emitWatchStatusSafe({ status: "watching", lastEventAt: now });
      this.maybeTriggerIdleLateSync(initSnap);
      if (this.idleHealthTimer) clearInterval(this.idleHealthTimer);
      this.idleHealthTimer = setInterval(() => {
        if (!this.idleWatchWanted || this.turnRunning || !this.idleWatchActive || gen !== this.idleOwnerGen) return;
        if (!this.client || !this.client.isConnected()) {
          void this.runIdleOp(async () => {
            if (gen !== this.idleOwnerGen) return;
            await this.teardownIdleObserver(this.client, gen);
            this.scheduleIdleReconnect("Chrome CDP mất kết nối.");
          });
          return;
        }
        void this.client
          .evaluate<unknown>(
            "window.__kstudio_idle_watch_snapshot ? window.__kstudio_idle_watch_snapshot() : null",
          )
          .then((raw) => {
            if (!this.idleWatchActive || this.turnRunning || gen !== this.idleOwnerGen) return;
            if (raw === null || raw === undefined) {
              void this.runIdleOp(async () => {
                if (gen !== this.idleOwnerGen) return;
                await this.teardownIdleObserver(this.client, gen);
                this.scheduleIdleReconnect("Chrome DOM observer bị mất sau khi tải lại trang.");
              });
              return;
            }
            const valid = parseAndValidateIdleSnapshot(raw, this.idleBridgeToken);
            if (!valid) {
              this.idleConsecutiveHealthFailures += 1;
              if (this.idleConsecutiveHealthFailures >= MAX_IDLE_HEALTH_FAILURES) {
                void this.runIdleOp(async () => {
                  if (gen !== this.idleOwnerGen) return;
                  await this.teardownIdleObserver(this.client, gen);
                  this.scheduleIdleReconnect("Không đọc được trạng thái hợp lệ từ Chrome DOM observer.");
                });
              }
              return;
            }
            this.handleIdleSnapshot(valid);
          })
          .catch(() => {
            if (!this.idleWatchActive || this.turnRunning || gen !== this.idleOwnerGen) return;
            this.idleConsecutiveHealthFailures += 1;
            if (
              !this.client ||
              !this.client.isConnected() ||
              this.idleConsecutiveHealthFailures >= MAX_IDLE_HEALTH_FAILURES
            ) {
              void this.runIdleOp(async () => {
                if (gen !== this.idleOwnerGen) return;
                await this.teardownIdleObserver(this.client, gen);
                this.scheduleIdleReconnect("Chrome CDP mất kết nối.");
              });
            }
          });
      }, this.idleHealthCheckMs);
      this.idleHealthTimer.unref?.();
    } catch (err) {
      if (gen !== this.idleWatchGen || !this.idleWatchWanted || this.turnRunning) return;
      await this.teardownIdleObserver(client ?? this.client, gen);
      this.scheduleIdleReconnect(sanitizeIdleWatchReason(err));
    }
  }

  async startIdleWatch(): Promise<void> {
    this.idleWatchWanted = true;
    await this.runIdleOp(async () => {
      if (!this.idleWatchWanted || this.turnRunning || this.idleWatchActive) return;
      await this.installIdleWatchInternal();
    });
  }

  async stopIdleWatch(): Promise<void> {
    this.idleWatchWanted = false;
    this.idleWatchGen += 1;
    this.abortIdleSync("Idle watch stopped");
    this.clearIdleTimers();
    await this.runIdleOp(async () => {
      await this.teardownIdleObserver(this.client);
    });
    this.emitWatchStatusSafe({ status: "off" });
  }

  async verifyAndResetIdleBaseline(): Promise<{
    ok: boolean;
    status: "watching" | "coverage_lost" | "off";
    reason?: string;
  }> {
    return this.runIdleOp(async () => {
      this.idleSeenKeys.clear();
      if (!this.idleWatchWanted) {
        this.idleBaseline = null;
        return { ok: false, status: "off" };
      }
      if (!this.idleWatchActive || !this.client?.isConnected()) {
        this.idleBaseline = null;
        await this.installIdleWatchInternal();
      }
      if (!this.idleWatchActive || !this.client?.isConnected()) {
        const reason = "Chrome CDP chưa sẵn sàng hoặc chưa có tab Muse.";
        this.scheduleIdleReconnect(reason);
        return { ok: false, status: "coverage_lost", reason };
      }
      try {
        const raw = await this.client.evaluate<unknown>(
          "window.__kstudio_idle_watch_snapshot ? window.__kstudio_idle_watch_snapshot() : null",
        );
        const valid = parseAndValidateIdleSnapshot(raw, this.idleBridgeToken);
        if (!valid) {
          const reason = "Không đọc được trạng thái hợp lệ từ Chrome DOM observer.";
          await this.teardownIdleObserver(this.client, this.idleOwnerGen);
          this.scheduleIdleReconnect(reason);
          return { ok: false, status: "coverage_lost", reason };
        }
        if (valid.hasLogin || isAuthCheckpointUrl(valid.url)) {
          const reason = "Chrome GUI yêu cầu đăng nhập/checkpoint Muse.";
          await this.teardownIdleObserver(this.client, this.idleOwnerGen);
          this.scheduleIdleReconnect(reason);
          return { ok: false, status: "coverage_lost", reason };
        }
        this.idleBaseline = {
          rows: valid.sidebarRows,
          switcherUnread: valid.switcherUnread,
          mainUserIds: new Set(valid.mainUserIds),
          mainUserIdOrder: [...valid.mainUserIds],
          path: valid.path,
        };
        this.lastIdleSnap = valid;
        this.idleConsecutiveHealthFailures = 0;
        const now = Date.now();
        this.lastWatchHeartbeatEmitAt = now;
        this.emitWatchStatusSafe({ status: "watching", lastEventAt: now });
        this.maybeTriggerIdleLateSync(valid);
        return { ok: true, status: "watching" };
      } catch (err) {
        const reason = sanitizeIdleWatchReason(err);
        await this.teardownIdleObserver(this.client, this.idleOwnerGen);
        this.scheduleIdleReconnect(reason);
        return { ok: false, status: "coverage_lost", reason };
      }
    });
  }

  async resetIdleBaseline(): Promise<void> {
    await this.verifyAndResetIdleBaseline();
  }

  private async abortActiveBrowserQuotaBestEffort(): Promise<void> {
    const client = this.client;
    if (!client || !client.isConnected()) return;
    await client
      .evaluate(
        "(function(){ const r = typeof window !== 'undefined' ? window.__kstudio_quota_cancels : null; if (r) { for (const k of Object.keys(r)) { try { r[k](); } catch {} } } })()",
        { timeoutMs: 1_200 },
      )
      .catch(() => {});
  }

  invalidateQuota(): void {
    this.quotaEpoch += 1;
    this.cachedSubscriptionActionId = null;
    this.quotaInFlight = null;
    void this.abortActiveBrowserQuotaBestEffort();
  }

  private async pauseIdleWatchForTurn(): Promise<void> {
    const prevQuota = this.quotaInFlight;
    this.turnRunning = true;
    this.quotaEpoch += 1;
    this.idleWatchGen += 1;
    this.abortIdleSync("Paused for new turn");
    this.quotaInFlight = null;
    this.clearIdleTimers();
    await this.runIdleOp(async () => {
      await this.abortActiveBrowserQuotaBestEffort();
      if (prevQuota) {
        await Promise.race([
          prevQuota.catch(() => {}),
          new Promise<void>((r) => setTimeout(r, 400)),
        ]);
      }
      await this.teardownIdleObserver(this.client);
    });
  }

  private resumeIdleWatchAfterTurn(): void {
    this.turnRunning = false;
    if (this.closed || !this.idleWatchWanted) return;
    this.idleBaseline = null;
    this.idleSeenKeys.clear();
    void this.runIdleOp(() => this.installIdleWatchInternal());
  }

  async reload(): Promise<void> {
    this.reloadDepth += 1;
    this.lifecycleGen += 1;
    this.quotaEpoch += 1;
    this.idleWatchGen += 1;
    this.abortIdleSync("Transport reload");
    this.cachedSubscriptionActionId = null;
    this.quotaInFlight = null;
    this.clearIdleTimers();
    try {
      await this.runIdleOp(async () => {
        await this.abortActiveBrowserQuotaBestEffort();
        await this.teardownIdleObserver(this.client);
        await this.withClientLock(async () => {
          const old = this.client;
          this.client = null;
          this.cachedSubscriptionActionId = null;
          this.quotaInFlight = null;
          if (old) {
            await old.close().catch(() => {});
          }
        });
      });
    } finally {
      this.reloadDepth = Math.max(0, this.reloadDepth - 1);
    }
    // R2-M1: Never resurrect idle watch if stopIdleWatch() or close() ran during reload
    if (!this.closed && this.idleWatchWanted && !this.turnRunning) {
      void this.runIdleOp(() => this.installIdleWatchInternal());
    }
  }

  async test(): Promise<{
    ok: boolean;
    vmIdPrefix?: string | null;
    latencyMs?: number;
    error?: string | null;
  }> {
    const t0 = Date.now();
    try {
      const client = await this.ensureClient();
      const probe = await client.evaluate<{
        url: string;
        title: string;
        hasLogin: boolean;
        shellReady: boolean;
        tz: string;
        webdriver: boolean;
      }>(`(() => ({
        url: location.href,
        title: document.title,
        hasLogin: Array.from(document.querySelectorAll("button, a")).some((el) => {
          const t = (el.textContent || "").trim();
          return /^(log in|sign in|create an account)$/i.test(t) || /log in or create an account/i.test(t);
        }),
        shellReady: Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.shellReady)})),
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "",
        webdriver: Boolean(navigator.webdriver),
      }))()`);
      const latencyMs = Date.now() - t0;
      if (!probe || !isAllowedMuseUrl(probe.url) || isAuthCheckpointUrl(probe.url) || probe.hasLogin) {
        return {
          ok: false,
          latencyMs,
          error: "Chrome GUI chưa đăng nhập Muse hoặc đang dính checkpoint (mở VNC kiểm tra).",
        };
      }
      if (!probe.shellReady) {
        return {
          ok: false,
          latencyMs,
          error: "Tab Muse trên Chrome GUI chưa tải xong giao diện chat.",
        };
      }
      return { ok: true, vmIdPrefix: "chrome-cdp", latencyMs, error: null };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async quota(): Promise<{
    ok: boolean;
    quota?: MuseQuotaSnapshot | null;
    error?: string | null;
    httpStatus?: number | null;
    isAuthError?: boolean;
    isRateLimit?: boolean;
  }> {
    if (this.closed) {
      return { ok: false, quota: null, error: "Chrome CDP transport đã đóng." };
    }
    if (this.reloadDepth > 0) {
      return {
        ok: false,
        quota: null,
        error: "Chrome CDP transport đang tải lại, tạm hoãn kiểm tra hạn mức.",
      };
    }
    if (this.turnRunning) {
      return {
        ok: false,
        quota: null,
        error: "Tài khoản Muse đang xử lý lượt chat, tạm hoãn kiểm tra hạn mức.",
      };
    }
    if (this.quotaInFlight) return this.quotaInFlight;
    const capturedGen = this.lifecycleGen;
    const capturedQuotaEpoch = this.quotaEpoch;
    const isInvalidated = () =>
      this.closed ||
      this.reloadDepth > 0 ||
      this.turnRunning ||
      this.lifecycleGen !== capturedGen ||
      this.quotaEpoch !== capturedQuotaEpoch;
    const quotaToken = crypto.randomBytes(8).toString("hex");
    const run = async (): Promise<{
      ok: boolean;
      quota?: MuseQuotaSnapshot | null;
      error?: string | null;
      httpStatus?: number | null;
      isAuthError?: boolean;
      isRateLimit?: boolean;
    }> => {
      try {
        if (this.turnRunning) {
          return {
            ok: false,
            quota: null,
            error: "Tài khoản Muse đang xử lý lượt chat, tạm hoãn kiểm tra hạn mức.",
          };
        }
        if (isInvalidated()) {
          return { ok: false, quota: null, error: "Chrome CDP transport đã thay đổi hoặc đóng." };
        }
        const client = await this.ensureClient({ attachOnly: true });
        if (this.turnRunning) {
          return {
            ok: false,
            quota: null,
            error: "Tài khoản Muse đang xử lý lượt chat, tạm hoãn kiểm tra hạn mức.",
          };
        }
        if (isInvalidated()) {
          return { ok: false, quota: null, error: "Chrome CDP transport đã thay đổi hoặc đóng." };
        }
        const cachedAid = this.cachedSubscriptionActionId;
        const timeoutMs = Math.max(50, Math.trunc(this.quotaTimeoutMs));
        const res = await client.evaluate<{
          kind:
            | "ok"
            | "auth_error"
            | "no_action_id"
            | "stale_action_id"
            | "http_error"
            | "redirect_error"
            | "redirect_or_network_error"
            | "chunk_fetch_error"
            | "invalid_content_type"
            | "payload_too_large"
            | "timeout"
            | "cancelled";
          status?: number;
          actionId?: string;
          body?: string;
        }>(
          `(async () => {
            const href = String(location.href || "");
            const origin = String(location.origin || "");
            const isMuseOrigin = origin === "https://muse.ai" || origin === "https://www.muse.ai";
            const isAuthUrl = (u) => {
              const s = String(u || "");
              try {
                const parsed = new URL(s, origin);
                const host = String(parsed.hostname || "").toLowerCase();
                if (host === "auth.meta.com" || host === "auth.meta.ai" || host === "auth.muse.ai") {
                  return true;
                }
                const p = String(parsed.pathname || "").toLowerCase();
                return /^\\/(?:checkpoints?|login)(?:\\/|$)/.test(p);
              } catch {
                return (
                  /^https:\\/\\/auth\\.(meta|muse)\\.(ai|com)(?:\\/|[?#]|$)/i.test(s) ||
                  /\\/(?:checkpoints?|login)(?:\\/|[?#]|$)/i.test(s)
                );
              }
            };
            const isSameOrigin = (u) => {
              try {
                return new URL(String(u || ""), origin).origin === origin;
              } catch {
                return false;
              }
            };
            const hasLogin = Array.from(document.querySelectorAll("button, a")).some((el) => {
              const t = (el.textContent || "").trim();
              return /^(log in|sign in|create an account)$/i.test(t) || /log in or create an account/i.test(t);
            });
            if (!isMuseOrigin || isAuthUrl(href) || hasLogin) {
              return { kind: "auth_error" };
            }
            const maxBytes = ${JSON.stringify(MAX_QUOTA_RSC_BYTES)};
            const maxChunkBytes = ${JSON.stringify(MAX_QUOTA_CHUNK_BYTES)};
            const quotaToken = ${JSON.stringify(quotaToken)};
            const actionRe = /["']([0-9a-f]{40,128})["']\\s*,\\s*[^"'\\n]{0,200}["']fetchSubscriptionAction["']/;
            const htmlRe = /^\\s*<(?:!doctype|html)\\b/i;
            const htmlAuthRe = /checkpoints?|log in|sign in|loggedOut|auth\\.meta\\./i;
            const ctrl = new AbortController();
            let timedOut = false;
            let cancelled = false;
            const reg =
              typeof window !== "undefined"
                ? (window.__kstudio_quota_cancels = window.__kstudio_quota_cancels || Object.create(null))
                : null;
            if (reg) {
              reg[quotaToken] = () => {
                cancelled = true;
                try { ctrl.abort(); } catch {}
              };
            }
            const timer = setTimeout(() => {
              timedOut = true;
              try { ctrl.abort(); } catch {}
            }, ${JSON.stringify(timeoutMs)});
            const readTextBounded = async (resp, limitBytes) => {
              const clRaw =
                resp && resp.headers && typeof resp.headers.get === "function"
                  ? resp.headers.get("content-length")
                  : null;
              if (clRaw !== null && clRaw !== undefined && String(clRaw).trim() !== "") {
                const clNum = Number(clRaw);
                if (Number.isFinite(clNum) && clNum > limitBytes) {
                  try { await resp.body?.cancel?.(); } catch {}
                  return { ok: false, kind: "payload_too_large" };
                }
              }
              if (
                resp &&
                resp.body &&
                typeof resp.body.getReader === "function" &&
                typeof TextDecoder === "function"
              ) {
                const reader = resp.body.getReader();
                const decoder = new TextDecoder("utf-8");
                let total = 0;
                let text = "";
                try {
                  while (true) {
                    if (cancelled) {
                      try { await reader.cancel(); } catch {}
                      return { ok: false, kind: "cancelled" };
                    }
                    if (timedOut) {
                      try { await reader.cancel(); } catch {}
                      return { ok: false, kind: "timeout" };
                    }
                    const step = await reader.read();
                    if (step.done) break;
                    const chunk = step.value;
                    const size = chunk && typeof chunk.byteLength === "number" ? chunk.byteLength : 0;
                    total += size;
                    if (total > limitBytes) {
                      try { await reader.cancel(); } catch {}
                      return { ok: false, kind: "payload_too_large" };
                    }
                    text += decoder.decode(chunk, { stream: true });
                  }
                  text += decoder.decode();
                  if (text.length > limitBytes) {
                    return { ok: false, kind: "payload_too_large" };
                  }
                  return { ok: true, text };
                } catch (e) {
                  try { await reader.cancel(); } catch {}
                  if (cancelled) return { ok: false, kind: "cancelled" };
                  if (timedOut || (e && e.name === "AbortError")) return { ok: false, kind: "timeout" };
                  return { ok: false, kind: "read_error" };
                }
              }
              let body = "";
              try {
                body = await resp.text();
              } catch (e) {
                if (cancelled) return { ok: false, kind: "cancelled" };
                if (timedOut || (e && e.name === "AbortError")) return { ok: false, kind: "timeout" };
                return { ok: false, kind: "read_error" };
              }
              if (cancelled) return { ok: false, kind: "cancelled" };
              if (body.length > limitBytes) {
                return { ok: false, kind: "payload_too_large" };
              }
              return { ok: true, text: body };
            };
            const discoverActionId = async (bypassCache) => {
              const seen = new Set();
              const scripts = [];
              for (const el of Array.from(document.querySelectorAll("script[src]"))) {
                const rawSrc = el && el.src;
                if (typeof rawSrc !== "string" || !rawSrc) continue;
                try {
                  const parsed = new URL(rawSrc, origin);
                  if (
                    parsed.origin === origin &&
                    parsed.pathname.startsWith("/_next/static/") &&
                    parsed.pathname.endsWith(".js") &&
                    !seen.has(parsed.href)
                  ) {
                    seen.add(parsed.href);
                    scripts.push(parsed.href);
                    if (scripts.length >= 240) break;
                  }
                } catch {}
              }
              if (scripts.length === 0) return { kind: "no_action_id" };
              for (const url of scripts) {
                if (cancelled) return { kind: "cancelled" };
                if (timedOut) return { kind: "timeout" };
                let r;
                try {
                  r = await fetch(url, {
                    cache: bypassCache ? "no-cache" : "force-cache",
                    credentials: "same-origin",
                    redirect: "error",
                    signal: ctrl.signal,
                  });
                } catch (e) {
                  if (cancelled) return { kind: "cancelled" };
                  if (timedOut || (e && e.name === "AbortError")) return { kind: "timeout" };
                  return { kind: "chunk_fetch_error" };
                }
                if (cancelled) {
                  try { await r.body?.cancel?.(); } catch {}
                  return { kind: "cancelled" };
                }
                const rUrl = String(r && r.url ? r.url : "");
                if (
                  r.type === "opaqueredirect" ||
                  r.redirected ||
                  (r.status >= 300 && r.status < 400) ||
                  (rUrl && !isSameOrigin(rUrl))
                ) {
                  try { await r.body?.cancel?.(); } catch {}
                  return { kind: isAuthUrl(rUrl) ? "auth_error" : "redirect_error", status: r.status || 0 };
                }
                if (r.status === 401 || r.status === 403) {
                  try { await r.body?.cancel?.(); } catch {}
                  return { kind: "auth_error", status: r.status };
                }
                if (r.status === 429 || r.status >= 500) {
                  try { await r.body?.cancel?.(); } catch {}
                  return { kind: "http_error", status: r.status };
                }
                if (!r.ok) {
                  try { await r.body?.cancel?.(); } catch {}
                  continue;
                }
                const readRes = await readTextBounded(r, maxChunkBytes);
                if (!readRes.ok) {
                  if (readRes.kind === "cancelled" || readRes.kind === "timeout") {
                    return { kind: readRes.kind };
                  }
                  if (readRes.kind === "payload_too_large") {
                    return { kind: "payload_too_large" };
                  }
                  return { kind: "chunk_fetch_error" };
                }
                const m = readRes.text.match(actionRe);
                if (m && m[1]) return { kind: "ok", actionId: m[1] };
              }
              return { kind: "no_action_id" };
            };
            const postAction = async (aid) => {
              if (cancelled) return { kind: "cancelled" };
              let resp;
              try {
                resp = await fetch("/", {
                  method: "POST",
                  credentials: "same-origin",
                  redirect: "error",
                  signal: ctrl.signal,
                  headers: {
                    Accept: "text/x-component",
                    "Next-Action": aid,
                    "Content-Type": "text/plain;charset=UTF-8",
                  },
                  body: JSON.stringify([{ includeAgreement: true }]),
                });
              } catch (e) {
                if (cancelled) return { kind: "cancelled" };
                if (timedOut || (e && e.name === "AbortError")) return { kind: "timeout" };
                return { kind: "redirect_or_network_error" };
              }
              if (cancelled) {
                try { await resp.body?.cancel?.(); } catch {}
                return { kind: "cancelled" };
              }
              const rUrl = String(resp && resp.url ? resp.url : "");
              if (isAuthUrl(rUrl)) {
                try { await resp.body?.cancel?.(); } catch {}
                return { kind: "auth_error", status: resp.status || 0 };
              }
              if (
                resp.type === "opaqueredirect" ||
                resp.redirected ||
                (resp.status >= 300 && resp.status < 400) ||
                (rUrl && !isSameOrigin(rUrl))
              ) {
                try { await resp.body?.cancel?.(); } catch {}
                return { kind: "redirect_error", status: resp.status || 0 };
              }
              if (resp.status === 401 || resp.status === 403) {
                try { await resp.body?.cancel?.(); } catch {}
                return { kind: "auth_error", status: resp.status };
              }
              if (resp.status === 429 || resp.status >= 500) {
                try { await resp.body?.cancel?.(); } catch {}
                return { kind: "http_error", status: resp.status };
              }
              const readRes = await readTextBounded(resp, maxBytes);
              if (!readRes.ok) {
                if (readRes.kind === "cancelled" || readRes.kind === "timeout") {
                  return { kind: readRes.kind };
                }
                if (readRes.kind === "payload_too_large") {
                  return { kind: "payload_too_large", status: resp.status };
                }
                return { kind: "redirect_or_network_error", status: resp.status };
              }
              const body = readRes.text;
              const normBody = body.replace(/\\\\"/g, '"');
              if (normBody.includes('"kind":"loggedOut"')) {
                return { kind: "auth_error", status: resp.status };
              }
              const ct =
                resp.headers && typeof resp.headers.get === "function"
                  ? String(resp.headers.get("content-type") || "").toLowerCase()
                  : "";
              if (resp.status === 200 && (ct.includes("text/html") || htmlRe.test(body))) {
                return {
                  kind: htmlAuthRe.test(normBody) ? "auth_error" : "invalid_content_type",
                  status: 200,
                };
              }
              if (resp.status !== 200) {
                return { kind: "http_error", status: resp.status };
              }
              return { kind: "ok", status: 200, actionId: aid, body };
            };
            try {
              let actionId = ${JSON.stringify(cachedAid)};
              let usedFreshDiscovery = false;
              if (!actionId) {
                const disc = await discoverActionId(false);
                if (disc.kind !== "ok") return disc;
                actionId = disc.actionId;
                usedFreshDiscovery = true;
              }
              if (cancelled) return { kind: "cancelled" };
              let out = await postAction(actionId);
              if (
                !usedFreshDiscovery &&
                out.kind === "http_error" &&
                (out.status === 400 || out.status === 404 || out.status === 409)
              ) {
                if (cancelled) return { kind: "cancelled" };
                const d2 = await discoverActionId(true);
                if (d2.kind !== "ok") return d2;
                if (d2.actionId === actionId) {
                  return { kind: "stale_action_id", status: out.status };
                }
                if (cancelled) return { kind: "cancelled" };
                actionId = d2.actionId;
                out = await postAction(actionId);
              }
              return out;
            } finally {
              clearTimeout(timer);
              if (reg && reg[quotaToken]) delete reg[quotaToken];
            }
          })()`,
          { awaitPromise: true, timeoutMs: timeoutMs + 2_000 },
        );
        if (this.turnRunning) {
          return {
            ok: false,
            quota: null,
            error: "Tài khoản Muse đang xử lý lượt chat, tạm hoãn kiểm tra hạn mức.",
          };
        }
        if (isInvalidated() || res?.kind === "cancelled") {
          return { ok: false, quota: null, error: "Chrome CDP transport đã thay đổi hoặc đóng." };
        }
        if (!res || res.kind === "auth_error") {
          this.cachedSubscriptionActionId = null;
          return {
            ok: false,
            quota: null,
            httpStatus: res?.status ?? null,
            isAuthError: true,
            error: "Chrome GUI chưa đăng nhập Muse hoặc phiên đã hết hạn (mở VNC kiểm tra).",
          };
        }
        if (res.kind === "no_action_id") {
          this.cachedSubscriptionActionId = null;
          return {
            ok: false,
            quota: null,
            error: "Không tìm thấy fetchSubscriptionAction trong trang Muse hiện tại.",
          };
        }
        if (res.kind === "stale_action_id") {
          this.cachedSubscriptionActionId = null;
          return {
            ok: false,
            quota: null,
            httpStatus: res.status ?? null,
            error: "Phiên bản action hạn mức Muse đã cũ — vui lòng tải lại trang Muse trên Chrome GUI.",
          };
        }
        if (res.kind === "timeout") {
          return {
            ok: false,
            quota: null,
            error: "Hết thời gian chờ khi kiểm tra hạn mức Muse trên Chrome GUI.",
          };
        }
        if (res.kind === "chunk_fetch_error") {
          return {
            ok: false,
            quota: null,
            error: "Không thể tải script kiểm tra hạn mức trên Chrome GUI.",
          };
        }
        if (res.kind === "redirect_error" || res.kind === "redirect_or_network_error") {
          this.cachedSubscriptionActionId = null;
          return {
            ok: false,
            quota: null,
            httpStatus: res.status ?? null,
            error: "Yêu cầu kiểm tra hạn mức Muse bị chuyển hướng hoặc lỗi mạng bất thường.",
          };
        }
        if (res.kind === "invalid_content_type") {
          this.cachedSubscriptionActionId = null;
          return {
            ok: false,
            quota: null,
            httpStatus: res.status ?? 200,
            error: "Phản hồi hạn mức Muse không đúng định dạng dữ liệu.",
          };
        }
        if (res.kind === "payload_too_large") {
          return {
            ok: false,
            quota: null,
            httpStatus: res.status ?? null,
            error: "Phản hồi hạn mức Muse vượt quá giới hạn kích thước cho phép.",
          };
        }
        if (res.kind === "http_error" || res.status !== 200 || typeof res.body !== "string") {
          const st = res.status ?? 0;
          if (st === 400 || st === 404 || st === 409) {
            this.cachedSubscriptionActionId = null;
          }
          return {
            ok: false,
            quota: null,
            httpStatus: st || null,
            isAuthError: st === 401 || st === 403,
            isRateLimit: st === 429,
            error: `Muse trả HTTP ${st} khi kiểm tra hạn mức.`,
          };
        }
        const quota = parseMuseSubscriptionActionResponse(res.body);
        if (
          !isInvalidated() &&
          typeof res.actionId === "string" &&
          /^[0-9a-f]{40,128}$/.test(res.actionId)
        ) {
          this.cachedSubscriptionActionId = res.actionId;
        }
        return { ok: true, quota, error: null };
      } catch (err) {
        if (this.turnRunning) {
          return {
            ok: false,
            quota: null,
            error: "Tài khoản Muse đang xử lý lượt chat, tạm hoãn kiểm tra hạn mức.",
          };
        }
        if (err instanceof MuseQuotaParseError) {
          if (!isInvalidated()) {
            this.cachedSubscriptionActionId = null;
          }
          return { ok: false, quota: null, error: err.message };
        }
        if (isInvalidated()) {
          return { ok: false, quota: null, error: "Chrome CDP transport đã thay đổi hoặc đóng." };
        }
        return {
          ok: false,
          quota: null,
          error: sanitizeIdleWatchReason(err),
        };
      }
    };
    const promise = run().finally(() => {
      if (this.quotaInFlight === promise) {
        this.quotaInFlight = null;
      }
    });
    this.quotaInFlight = promise;
    return promise;
  }

  private async readAuthAndRoute(client: CdpClient): Promise<{
    url: string;
    path: string;
    hasLogin: boolean;
    shellReady: boolean;
    hasTextarea: boolean;
    hasComposeBtn: boolean;
    routeKey: string | null;
    msgCount?: number;
    hasStop?: boolean;
    hasDeliveryError?: boolean;
    connStatus?: string;
    rpcConnectionState?: string | null;
    rpcIsReady?: boolean | null;
    wakeWaitingForPresence?: boolean | null;
    recoveryError?: boolean | null;
    historyLoaded?: boolean | null;
    isLoadingHistory?: boolean | null;
    hasProvisionalCachedHistory?: boolean | null;
    historyScopeMatches?: boolean | null;
    composerDeferred?: boolean;
    pageTimeOrigin?: number | null;
    pageAgeMs?: number | null;
    pageLastActivityAt?: number | null;
  }> {
    return client.evaluate(`(() => {
      const hasLogin = Array.from(document.querySelectorAll("button, a")).some((el) => {
        const t = (el.textContent || "").trim();
        return /^(log in|sign in|create an account)$/i.test(t) || /log in or create an account/i.test(t);
      });
      const isAllowedOrigin = location.origin === "https://muse.ai" || location.origin === "https://www.muse.ai";
      let rpcConnFromProvider = null;
      let wakeConnFallback = null;
      let rpcIsReady = null;
      let wakeWaitingForPresence = null;
      let recoveryError = null;
      let historyLoaded = null;
      let isLoadingHistory = null;
      let hasProvisionalCachedHistory = null;
      let historyScopeMatches = null;
      let chatStoreRead = false;
      if (isAllowedOrigin && !hasLogin) {
        try {
          const anchor =
            document.querySelector("[data-hatch-shell-content-state]") ||
            document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.composerRoot)}) ||
            document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.connectionStatus)});
          if (anchor) {
            const fiberKey = Object.keys(anchor).find((k) => k.startsWith("__reactFiber$"));
            let f = fiberKey ? anchor[fiberKey] : null;
            const pathMatch = location.pathname.match(/^\\/thread\\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\\/|$)/i);
            const pathTid = pathMatch ? pathMatch[1] : null;
            for (let i = 0; i < 220 && f; i++, f = f.return) {
              const p = f.memoizedProps;
              if (!p || typeof p !== "object") continue;
              const candidates = [];
              if (p.value && typeof p.value === "object") candidates.push(p.value);
              candidates.push(p);
              for (const obj of candidates) {
                if (
                  rpcConnFromProvider === null &&
                  "connectionState" in obj &&
                  "isReady" in obj &&
                  "sendRequest" in obj
                ) {
                  if (typeof obj.connectionState === "string" && obj.connectionState.length <= 40) {
                    rpcConnFromProvider = obj.connectionState;
                  }
                  if (typeof obj.isReady === "boolean") {
                    rpcIsReady = obj.isReady;
                  }
                }
                if (
                  wakeWaitingForPresence === null &&
                  "wakeWaitingForPresence" in obj &&
                  "connectionState" in obj
                ) {
                  if (typeof obj.wakeWaitingForPresence === "boolean") {
                    wakeWaitingForPresence = obj.wakeWaitingForPresence;
                  }
                  if (typeof obj.recoveryError === "boolean") {
                    recoveryError = obj.recoveryError;
                  }
                  if (
                    wakeConnFallback === null &&
                    typeof obj.connectionState === "string" &&
                    obj.connectionState.length <= 40
                  ) {
                    wakeConnFallback = obj.connectionState;
                  }
                }
                if (!chatStoreRead && typeof obj.getState === "function") {
                  try {
                    const st = obj.getState();
                    if (
                      st &&
                      typeof st === "object" &&
                      st.chat &&
                      typeof st.chat === "object" &&
                      ("historyLoaded" in st.chat ||
                        "hasProvisionalCachedHistory" in st.chat ||
                        "mainHistorySourceKey" in st.chat)
                    ) {
                      chatStoreRead = true;
                      if (typeof st.chat.historyLoaded === "boolean") {
                        historyLoaded = st.chat.historyLoaded;
                      }
                      if (typeof st.chat.isLoading === "boolean") {
                        isLoadingHistory = st.chat.isLoading;
                      }
                      if (typeof st.chat.hasProvisionalCachedHistory === "boolean") {
                        hasProvisionalCachedHistory = st.chat.hasProvisionalCachedHistory;
                      }
                      if (
                        pathTid &&
                        typeof st.chat.mainHistorySourceKey === "string" &&
                        st.chat.mainHistorySourceKey.length > 0
                      ) {
                        historyScopeMatches = st.chat.mainHistorySourceKey.includes(pathTid);
                      }
                    }
                  } catch {}
                }
              }
              if (
                rpcConnFromProvider !== null &&
                rpcIsReady !== null &&
                wakeWaitingForPresence !== null &&
                chatStoreRead
              ) {
                break;
              }
            }
          }
        } catch {}
      }
      return {
        url: location.href,
        path: location.pathname || "/",
        hasLogin,
        shellReady: Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.shellReady)})),
        hasTextarea: Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)})),
        hasComposeBtn: Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.newSideChatBtn)})),
        routeKey: document.querySelector("[data-hatch-route-key]")?.getAttribute("data-hatch-route-key") || null,
        msgCount: document.querySelectorAll(${JSON.stringify(MUSE_DOM_SELECTORS.messageItem)}).length,
        hasStop: Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.stopBtn)})),
        hasDeliveryError: Boolean(document.querySelector('[data-message-item="true"][data-message-role="user"] [role="alert"][data-pel-impression="error_content_impression"]')),
        connStatus: (document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.connectionStatus)})?.textContent || "").trim(),
        rpcConnectionState: rpcConnFromProvider !== null ? rpcConnFromProvider : wakeConnFallback,
        rpcIsReady,
        wakeWaitingForPresence,
        recoveryError,
        historyLoaded,
        isLoadingHistory,
        hasProvisionalCachedHistory,
        historyScopeMatches,
        composerDeferred: Boolean(document.querySelector('[data-hatch-composer-root="true"][data-hatch-composer-chrome-deferred="true"]')),
        pageTimeOrigin:
          typeof performance !== "undefined" && typeof performance.timeOrigin === "number" && Number.isFinite(performance.timeOrigin) && performance.timeOrigin > 0
            ? Math.round(performance.timeOrigin)
            : null,
        pageAgeMs:
          typeof performance !== "undefined" && typeof performance.now === "function" && Number.isFinite(performance.now())
            ? Math.max(0, Math.round(performance.now()))
            : null,
        pageLastActivityAt:
          typeof window.__kstudio_last_activity_at === "number" && Number.isFinite(window.__kstudio_last_activity_at) && window.__kstudio_last_activity_at > 0
            ? Math.round(window.__kstudio_last_activity_at)
            : null,
      };
    })()`);
  }

  private async dispatchPresenceNudge(
    client: CdpClient,
    coords?: { x: number; y: number } | null,
  ): Promise<void> {
    try {
      this.presenceNudgeToggle = !this.presenceNudgeToggle;
      const baseX =
        coords && Number.isFinite(coords.x) && coords.x >= 0 ? Math.round(coords.x) : 300;
      const baseY =
        coords && Number.isFinite(coords.y) && coords.y >= 0 ? Math.round(coords.y) : 300;
      const dx = this.presenceNudgeToggle ? 18 : -18;
      const dy = this.presenceNudgeToggle ? 6 : -6;
      const x1 = Math.max(0, baseX);
      const y1 = Math.max(0, baseY);
      const x2 = Math.max(0, baseX + dx);
      const y2 = Math.max(0, baseY + dy);
      await client.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: x1,
        y: y1,
        button: "none",
        clickCount: 0,
      });
      await client.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: x2,
        y: y2,
        button: "none",
        clickCount: 0,
      });
    } catch {
      // best effort presence nudge
    }
  }

  private async waitForHealthyConnection(
    client: CdpClient,
    signal: AbortSignal,
    onStatus?: (status: string) => void,
    opts?: { targetThreadId?: string | null; postReload?: boolean },
  ): Promise<{
    healthy: boolean;
    readiness: MuseReadinessState;
    reason: string;
    state: Awaited<ReturnType<ChromeCdpMuseTransport["readAuthAndRoute"]>>;
  }> {
    signal.throwIfAborted();
    let lastState = await this.readAuthAndRoute(client);
    if (!isAllowedMuseUrl(lastState.url) || isAuthCheckpointUrl(lastState.url) || lastState.hasLogin) {
      throw new MuseChromeCheckpointError();
    }
    let evalRes = evaluateMuseTransportReadiness({
      ...lastState,
      targetThreadId: opts?.targetThreadId ?? null,
    });
    if (evalRes.state !== "waiting") {
      return {
        healthy: true,
        readiness: evalRes.state,
        reason: evalRes.reason,
        state: lastState,
      };
    }
    if (this.connWakeTimeoutMs <= 0) {
      return {
        healthy: false,
        readiness: evalRes.state,
        reason: evalRes.reason,
        state: lastState,
      };
    }
    onStatus?.(
      opts?.postReload
        ? "Đang chờ kết nối Muse sẵn sàng..."
        : "Đang đánh thức kết nối Muse...",
    );
    const startedAt = Date.now();
    const deadline = startedAt + this.connWakeTimeoutMs;
    let nudged4s = false;
    let nudged10s = false;
    if (
      !opts?.postReload ||
      lastState.wakeWaitingForPresence === true ||
      isMuseConnStatusUnhealthy(lastState.connStatus)
    ) {
      await this.dispatchPresenceNudge(client);
    }
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      signal.throwIfAborted();
      const elapsed = Date.now() - startedAt;
      if (!nudged4s && elapsed >= 4_000) {
        nudged4s = true;
        await this.dispatchPresenceNudge(client);
      } else if (!nudged10s && elapsed >= 10_000) {
        nudged10s = true;
        await this.dispatchPresenceNudge(client);
      }
      lastState = await this.readAuthAndRoute(client);
      if (!isAllowedMuseUrl(lastState.url) || isAuthCheckpointUrl(lastState.url) || lastState.hasLogin) {
        throw new MuseChromeCheckpointError();
      }
      evalRes = evaluateMuseTransportReadiness({
        ...lastState,
        targetThreadId: opts?.targetThreadId ?? null,
      });
      if (evalRes.state !== "waiting") {
        return {
          healthy: true,
          readiness: evalRes.state,
          reason: evalRes.reason,
          state: lastState,
        };
      }
    }
    return {
      healthy: false,
      readiness: evalRes.state,
      reason: evalRes.reason,
      state: lastState,
    };
  }

  private async isUnsentDraftIntact(
    client: CdpClient,
    opts: { expectedThreadId?: string | null; expectedPromptRaw: string },
  ): Promise<boolean> {
    const expectedPath = opts.expectedThreadId ? `/thread/${opts.expectedThreadId}` : "/thread/new";
    try {
      const raw = await client.evaluate<unknown>(`(() => {
        /* __kstudio_check_draft_intact */
        if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") {
          return { __kstudioDraftIntact: false };
        }
        if (location.pathname !== ${JSON.stringify(expectedPath)}) {
          return { __kstudioDraftIntact: false };
        }
        const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
        if (!ta || !("value" in ta)) return { __kstudioDraftIntact: false };
        const curRaw = String(ta.value || "");
        if (curRaw.trim().length === 0) return { __kstudioDraftIntact: false };
        const expectedRaw = ${JSON.stringify(opts.expectedPromptRaw)};
        const matches = expectedRaw.length === 0 || curRaw.replace(/\\r\\n/g, "\\n") === expectedRaw;
        return { __kstudioDraftIntact: matches };
      })()`);
      return Boolean(
        raw &&
          typeof raw === "object" &&
          (raw as { __kstudioDraftIntact?: unknown }).__kstudioDraftIntact === true,
      );
    } catch {
      return false;
    }
  }

  private async reloadCurrentPage(client: CdpClient, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const marker = crypto.randomBytes(6).toString("hex");
    await client
      .evaluate(`window.__kstudio_pre_reload_marker = ${JSON.stringify(marker)};`)
      .catch(() => {});
    let navSeen = false;
    const unsub = client.onEvent("Page.frameNavigated", (params) => {
      const frame = params.frame as { parentId?: string } | undefined;
      if (frame && !frame.parentId) {
        navSeen = true;
      }
    });
    try {
      await client.send("Page.reload", { ignoreCache: false });
      await this.waitFor(
        async () => {
          if (navSeen) return true;
          const cur = await client
            .evaluate<string | null>("window.__kstudio_pre_reload_marker ?? null")
            .catch(() => null);
          return cur !== marker;
        },
        Math.min(2_500, DEFAULT_NAV_TIMEOUT_MS),
        signal,
        80,
      );
    } finally {
      unsub();
    }
  }

  private async waitFor(
    predicate: () => Promise<boolean>,
    timeoutMs: number,
    signal?: AbortSignal,
    intervalMs = 200,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      signal?.throwIfAborted();
      if (await predicate()) return true;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    return false;
  }

  private async navigateToTargetThread(
    client: CdpClient,
    threadId: string | null | undefined,
    signal: AbortSignal,
    onStatus?: (status: string) => void,
    attempt = 0,
  ): Promise<void> {
    signal.throwIfAborted();
    let check = await this.readAuthAndRoute(client);
    if (!isAllowedMuseUrl(check.url) || isAuthCheckpointUrl(check.url) || check.hasLogin) {
      throw new MuseChromeCheckpointError();
    }

    const reloadDecision = shouldReloadChromeTabForTurn({
      nowMs: Date.now(),
      transportCreatedAt: this.createdAt,
      hasEstablishedFreshPage: this.hasEstablishedFreshPage,
      lastActivityAt: this.lastActivityAt,
      idleReloadMs: this.idleReloadMs,
      needsReloadBeforeNextTurn: this.needsReloadBeforeNextTurn,
      hasDeliveryError: Boolean(check.hasDeliveryError),
      pageTimeOrigin: check.pageTimeOrigin,
      pageAgeMs: check.pageAgeMs,
      pageLastActivityAt: check.pageLastActivityAt,
    });
    const initialReadiness = evaluateMuseTransportReadiness({
      ...check,
      targetThreadId: threadId ?? null,
    });
    this.logDiag("attempt_start", {
      attempt,
      path: check.path,
      reload: reloadDecision.reload,
      reloadReason: reloadDecision.reason,
      readiness: initialReadiness.state,
      readinessReason: initialReadiness.reason,
      connStatus: check.connStatus ?? "",
      rpcConnectionState: check.rpcConnectionState ?? null,
      rpcIsReady: check.rpcIsReady ?? null,
      wakeWaitingForPresence: check.wakeWaitingForPresence ?? null,
      historyLoaded: check.historyLoaded ?? null,
      hasProvisionalCachedHistory: check.hasProvisionalCachedHistory ?? null,
      historyScopeMatches: check.historyScopeMatches ?? null,
      composerDeferred: check.composerDeferred ?? false,
    });
    let shouldFreshReload = reloadDecision.reload;

    if (!shouldFreshReload) {
      await this.dispatchPresenceNudge(client);
      if (initialReadiness.state === "waiting") {
        const wake = await this.waitForHealthyConnection(client, signal, onStatus, {
          targetThreadId: threadId ?? null,
          postReload: false,
        });
        check = wake.state;
        if (!wake.healthy) {
          shouldFreshReload = true;
        }
      }
    }

    const ensurePostNavConnection = async (
      knownState?: Awaited<ReturnType<ChromeCdpMuseTransport["readAuthAndRoute"]>> | null,
      navOpts?: { targetThreadId: string | null; postReload: boolean; attempt: number },
    ): Promise<Awaited<ReturnType<ChromeCdpMuseTransport["readAuthAndRoute"]>>> => {
      const targetTid = navOpts?.targetThreadId ?? (threadId ?? null);
      const postReload = navOpts?.postReload ?? true;
      const st = knownState ?? (await this.readAuthAndRoute(client));
      if (!isAllowedMuseUrl(st.url) || isAuthCheckpointUrl(st.url) || st.hasLogin) {
        throw new MuseChromeCheckpointError();
      }
      if (this.connWakeTimeoutMs <= 0) return st;
      const readyEval = evaluateMuseTransportReadiness({
        ...st,
        targetThreadId: targetTid,
      });
      if (readyEval.state === "waiting") {
        const wake = await this.waitForHealthyConnection(client, signal, onStatus, {
          targetThreadId: targetTid,
          postReload,
        });
        if (!wake.healthy) {
          this.logDiag("post_nav_timeout", {
            attempt: navOpts?.attempt ?? attempt,
            targetThreadId: targetTid,
            postReload,
            readiness: wake.readiness,
            reason: wake.reason,
            connStatus: wake.state.connStatus ?? "",
            rpcConnectionState: wake.state.rpcConnectionState ?? null,
            rpcIsReady: wake.state.rpcIsReady ?? null,
            historyLoaded: wake.state.historyLoaded ?? null,
            hasProvisionalCachedHistory: wake.state.hasProvisionalCachedHistory ?? null,
            historyScopeMatches: wake.state.historyScopeMatches ?? null,
          });
          this.needsReloadBeforeNextTurn = true;
          throw new MuseSafeUndeliveredRetryError(
            "Kết nối Muse chưa sẵn sàng sau khi tải lại trang (chưa gửi tin nhắn — bạn có thể thử gửi lại).",
          );
        }
        this.logDiag("post_nav_ready", {
          attempt: navOpts?.attempt ?? attempt,
          targetThreadId: targetTid,
          postReload,
          readiness: wake.readiness,
          reason: wake.reason,
        });
        return wake.state;
      }
      return st;
    };

    if (threadId) {
      const targetPath = `/thread/${threadId}`;
      const waitForExistingThreadHydration = async (
        initialState: Awaited<ReturnType<ChromeCdpMuseTransport["readAuthAndRoute"]>> | null,
      ): Promise<void> => {
        if (
          this.existingThreadHydrateMs <= 0 ||
          typeof initialState?.msgCount !== "number" ||
          initialState.msgCount > 0
        ) {
          signal.throwIfAborted();
          return;
        }
        await this.waitFor(
          async () => {
            const st = await this.readAuthAndRoute(client);
            if (!isAllowedMuseUrl(st.url) || isAuthCheckpointUrl(st.url) || st.hasLogin) {
              throw new MuseChromeCheckpointError();
            }
            if (st.shellReady && st.path === "/") {
              throw new MuseThreadNotFoundError(`Muse thread "${threadId}" redirected to main chat.`);
            }
            if (st.shellReady && st.path !== targetPath && parseThreadIdFromPath(st.path) !== null) {
              throw new MuseThreadNotFoundError(
                `Muse thread "${threadId}" redirected to different thread "${st.path}".`,
              );
            }
            return (
              st.shellReady &&
              st.hasTextarea &&
              st.path === targetPath &&
              (st.msgCount ?? 0) > 0
            );
          },
          this.existingThreadHydrateMs,
          signal,
        );
        signal.throwIfAborted();
        const post = await this.readAuthAndRoute(client);
        signal.throwIfAborted();
        if (!isAllowedMuseUrl(post.url) || isAuthCheckpointUrl(post.url) || post.hasLogin) {
          throw new MuseChromeCheckpointError();
        }
        if (post.path === "/" || !post.shellReady || !post.hasTextarea || post.path !== targetPath) {
          throw new MuseThreadNotFoundError(`Không mở được thread Muse "${threadId}" trên Chrome GUI.`);
        }
      };

      if (check.path === targetPath && check.shellReady && check.hasTextarea && !shouldFreshReload) {
        await waitForExistingThreadHydration(check);
        return;
      }
      const sourcePath = check.path;
      if (check.path === targetPath && shouldFreshReload) {
        await this.reloadCurrentPage(client, signal);
      } else {
        await client.send("Page.navigate", {
          url: `${MUSE_ORIGIN}/thread/${encodeURIComponent(threadId)}`,
        });
      }
      const readyStateHolder: {
        state: Awaited<ReturnType<ChromeCdpMuseTransport["readAuthAndRoute"]>> | null;
      } = { state: null };
      let sawTargetPath = false;
      const ready = await this.waitFor(
        async () => {
          const st = await this.readAuthAndRoute(client);
          if (!isAllowedMuseUrl(st.url) || isAuthCheckpointUrl(st.url) || st.hasLogin) {
            throw new MuseChromeCheckpointError();
          }
          if (st.path === targetPath) {
            sawTargetPath = true;
          }
          if (st.shellReady && st.path === "/") {
            throw new MuseThreadNotFoundError(`Muse thread "${threadId}" redirected to main chat.`);
          }
          if (st.shellReady && st.path !== targetPath && parseThreadIdFromPath(st.path) !== null) {
            if (st.path !== sourcePath || sawTargetPath) {
              throw new MuseThreadNotFoundError(
                `Muse thread "${threadId}" redirected to different thread "${st.path}".`,
              );
            }
            return false;
          }
          const ok = st.shellReady && st.hasTextarea && st.path === targetPath;
          if (ok) readyStateHolder.state = st;
          return ok;
        },
        DEFAULT_NAV_TIMEOUT_MS,
        signal,
      );
      if (!ready) {
        const st = await this.readAuthAndRoute(client);
        if (!isAllowedMuseUrl(st.url) || isAuthCheckpointUrl(st.url) || st.hasLogin) {
          throw new MuseChromeCheckpointError();
        }
        throw new MuseThreadNotFoundError(`Không mở được thread Muse "${threadId}" trên Chrome GUI.`);
      }
      if (check.path === targetPath && shouldFreshReload) {
        await new Promise((r) => setTimeout(r, 350));
      }
      const postNavState = await ensurePostNavConnection(
        check.path === targetPath && shouldFreshReload ? null : readyStateHolder.state,
        { targetThreadId: threadId, postReload: true, attempt },
      );
      await waitForExistingThreadHydration(postNavState);
      signal.throwIfAborted();
      this.needsReloadBeforeNextTurn = false;
      this.hasEstablishedFreshPage = true;
      this.lastActivityAt = Date.now();
      return;
    }

    const isDraftSettled = (st: Awaited<ReturnType<ChromeCdpMuseTransport["readAuthAndRoute"]>>) =>
      (st.path === "/thread/new" || st.routeKey === "draft") &&
      st.hasTextarea &&
      (st.msgCount ?? 0) === 0 &&
      !st.hasStop;

    if (isDraftSettled(check) && !shouldFreshReload) {
      return;
    }
    if (
      (check.path === "/thread/new" || check.routeKey === "draft") &&
      (shouldFreshReload || ((check.msgCount ?? 0) > 0 && !check.hasStop))
    ) {
      if ((check.msgCount ?? 0) > 0 && !check.hasStop) {
        await client.send("Page.navigate", { url: `${MUSE_ORIGIN}/thread/new` });
      } else {
        await this.reloadCurrentPage(client, signal);
      }
      const reloaded = await this.waitFor(
        async () => {
          const st = await this.readAuthAndRoute(client);
          if (!isAllowedMuseUrl(st.url) || isAuthCheckpointUrl(st.url) || st.hasLogin) {
            throw new MuseChromeCheckpointError();
          }
          return isDraftSettled(st);
        },
        DEFAULT_NAV_TIMEOUT_MS,
        signal,
      );
      if (!reloaded) {
        throw new Error("Không làm mới được side-thread (/thread/new) trên Chrome GUI.");
      }
      await new Promise((r) => setTimeout(r, 350));
      await ensurePostNavConnection(null, { targetThreadId: null, postReload: true, attempt });
      signal.throwIfAborted();
      this.needsReloadBeforeNextTurn = false;
      this.hasEstablishedFreshPage = true;
      this.lastActivityAt = Date.now();
      return;
    }
    if (shouldFreshReload) {
      await client.send("Page.navigate", { url: `${MUSE_ORIGIN}/thread/new` });
      const reloaded = await this.waitFor(
        async () => {
          const st = await this.readAuthAndRoute(client);
          if (!isAllowedMuseUrl(st.url) || isAuthCheckpointUrl(st.url) || st.hasLogin) {
            throw new MuseChromeCheckpointError();
          }
          return isDraftSettled(st);
        },
        DEFAULT_NAV_TIMEOUT_MS,
        signal,
      );
      if (!reloaded) {
        throw new Error("Không làm mới được side-thread (/thread/new) trên Chrome GUI.");
      }
      await new Promise((r) => setTimeout(r, 350));
      await ensurePostNavConnection(null, { targetThreadId: null, postReload: true, attempt });
      signal.throwIfAborted();
      this.needsReloadBeforeNextTurn = false;
      this.hasEstablishedFreshPage = true;
      this.lastActivityAt = Date.now();
      return;
    }
    if (!check.hasComposeBtn) {
      await client.evaluate(`(() => {
        if (!/^https:\\/\\/(www\\.)?muse\\.ai(\\/|$)/i.test(location.href)) return false;
        const trig = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.switcherTrigger)});
        if (trig) trig.click();
        return true;
      })()`);
      await this.waitFor(
        async () => (await this.readAuthAndRoute(client)).hasComposeBtn,
        3_000,
        signal,
      );
    }
    const clickedCompose = await client.evaluate<boolean>(`(() => {
      if (!/^https:\\/\\/(www\\.)?muse\\.ai(\\/|$)/i.test(location.href)) return false;
      const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.newSideChatBtn)});
      if (btn && btn instanceof HTMLElement) { btn.click(); return true; }
      return false;
    })()`);
    let usedPageNav = false;
    if (!clickedCompose) {
      usedPageNav = true;
      await client.send("Page.navigate", { url: `${MUSE_ORIGIN}/thread/new` });
    }
    const composed = await this.waitFor(
      async () => {
        const st = await this.readAuthAndRoute(client);
        if (!isAllowedMuseUrl(st.url) || isAuthCheckpointUrl(st.url) || st.hasLogin) {
          throw new MuseChromeCheckpointError();
        }
        return isDraftSettled(st);
      },
      DEFAULT_COMPOSE_TIMEOUT_MS,
      signal,
    );
    if (!composed) {
      usedPageNav = true;
      await client.send("Page.navigate", { url: `${MUSE_ORIGIN}/thread/new` });
      const fallbackReady = await this.waitFor(
        async () => {
          const st = await this.readAuthAndRoute(client);
          if (!isAllowedMuseUrl(st.url) || isAuthCheckpointUrl(st.url) || st.hasLogin) {
            throw new MuseChromeCheckpointError();
          }
          return isDraftSettled(st);
        },
        DEFAULT_NAV_TIMEOUT_MS,
        signal,
      );
      if (!fallbackReady) {
        throw new Error("Không mở được side-thread mới (/thread/new) trên Chrome GUI.");
      }
    }
    // Let React finish swapping route composer handlers after / -> /thread/new clears messages
    await new Promise((r) => setTimeout(r, 350));
    await ensurePostNavConnection(null, { targetThreadId: null, postReload: usedPageNav, attempt });
    signal.throwIfAborted();
    if (usedPageNav) {
      this.needsReloadBeforeNextTurn = false;
      this.hasEstablishedFreshPage = true;
      this.lastActivityAt = Date.now();
    }
  }

  private async uploadAttachments(
    client: CdpClient,
    attachments: MuseInboundAttachment[],
    signal: AbortSignal,
    expectedThreadId?: string | null,
  ): Promise<void> {
    if (attachments.length === 0) return;
    signal.throwIfAborted();
    const pinnedPath = expectedThreadId ? `/thread/${expectedThreadId}` : "/thread/new";
    const safety = await this.readAuthAndRoute(client);
    if (!isAllowedMuseUrl(safety.url) || isAuthCheckpointUrl(safety.url) || safety.hasLogin) {
      throw new MuseChromeCheckpointError();
    }
    if (safety.path !== pinnedPath) {
      throw new Error(
        expectedThreadId
          ? "Chặn đính kèm tệp ngoài thread mục tiêu."
          : "Chặn đính kèm tệp ngoài /thread/new.",
      );
    }

    const files: Array<{ name: string; mimeType: string; b64: string }> = [];
    for (const att of attachments) {
      signal.throwIfAborted();
      const buf = fs.readFileSync(att.path);
      if (buf.byteLength > MAX_INBOUND_UPLOAD_BYTES) {
        throw new Error(`Tệp đính kèm quá lớn: ${att.filename}`);
      }
      files.push({
        name: att.filename,
        mimeType: att.mimeType || "application/octet-stream",
        b64: buf.toString("base64"),
      });
    }
    signal.throwIfAborted();
    const ok = await client.evaluate<boolean>(`(() => {
      if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
      if (location.pathname !== ${JSON.stringify(pinnedPath)}) return false;
      const input = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.fileInput)});
      if (!input) return false;
      const dt = new DataTransfer();
      const items = ${JSON.stringify(files)};
      for (const item of items) {
        const bin = atob(item.b64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        dt.items.add(new File([bytes], item.name, { type: item.mimeType }));
      }
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    if (!ok) {
      throw new Error("Không tìm thấy input[type=file] hợp lệ trên side-thread Muse.");
    }
    await this.waitFor(
      async () => {
        signal.throwIfAborted();
        return client.evaluate<boolean>(`(() => {
          const inp = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.fileInput)});
          return Boolean(inp && inp.files && inp.files.length >= ${files.length}) ||
            Boolean(document.querySelector('[data-testid="hatch-chat-attachment-presentation-image"], [data-hatch-composer-root] [role="status"]'));
        })()`);
      },
      2_000,
      signal,
      150,
    );
  }

  private async clearUnsentDraft(
    client: CdpClient,
    opts?: {
      expectedThreadId?: string | null;
      expectedPromptRaw?: string;
      expectedAttachmentNames?: string[];
    },
  ): Promise<boolean> {
    const expectedPath = opts?.expectedThreadId ? `/thread/${opts.expectedThreadId}` : "/thread/new";
    const expectedPromptRaw = opts?.expectedPromptRaw ?? "";
    const expectedAttachmentNames = opts?.expectedAttachmentNames ?? [];
    try {
      const res = await client.evaluate<boolean>(`(() => {
        if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
        if (location.pathname !== ${JSON.stringify(expectedPath)}) return false;
        let clearedText = false;
        const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
        if (ta && "value" in ta) {
          const curRaw = String(ta.value || "");
          const expectedRaw = ${JSON.stringify(expectedPromptRaw)};
          if (curRaw.trim().length > 0) {
            if (expectedRaw.length > 0) {
              if (curRaw.replace(/\\r\\n/g, "\\n") !== expectedRaw) return false;
            }
            const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
            if (setter) setter.call(ta, "");
            else ta.value = "";
            ta.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
            clearedText = true;
          }
        }
        const expectedFiles = ${JSON.stringify(expectedAttachmentNames)};
        if (expectedFiles.length > 0) {
          const inp = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.fileInput)});
          if (inp && inp.files) {
            const curNames = Array.from(inp.files).map((f) => f && f.name).filter((n) => typeof n === "string");
            const sameFiles =
              curNames.length === expectedFiles.length &&
              curNames.every((n, i) => n === expectedFiles[i]);
            if (sameFiles) {
              inp.value = "";
              inp.dispatchEvent(new Event("change", { bubbles: true }));
            }
          }
        }
        return clearedText;
      })()`);
      return res === true;
    } catch {
      console.warn("[muse-chrome] clearUnsentDraft failed");
      return false;
    }
  }

  private async dispatchTrustedClick(
    client: CdpClient,
    x: number,
    y: number,
    reverifyBeforePress?: () => Promise<boolean>,
    onBeforePress?: () => void,
  ): Promise<boolean> {
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      button: "none",
      clickCount: 0,
    });
    if (reverifyBeforePress) {
      const stillSafe = await reverifyBeforePress();
      if (!stillSafe) return false;
    }
    onBeforePress?.();
    await client.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    await client.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    return true;
  }

  private async fillAndSend(
    client: CdpClient,
    prompt: string,
    signal: AbortSignal,
    opts?: {
      attemptNo?: number;
      expectedThreadId?: string | null;
      expectedPromptRaw?: string;
      expectedAttachmentNames?: string[];
      getResolvedThreadId?: () => string | null;
      isAlreadyAcked?: () => boolean;
      onStatus?: (status: string) => void;
      onBeforeClickSend?: () => void;
      onDispatchAttempt?: (branch: string) => void;
      onFillExit?: (info: { outcome: string; branch: string; dispatchStarted: boolean }) => void;
    },
  ): Promise<void> {
    signal.throwIfAborted();
    const expectedThreadId = opts?.expectedThreadId ?? null;
    const pinnedPreSubmitPath = expectedThreadId ? `/thread/${expectedThreadId}` : "/thread/new";
    const expectedPromptRaw = opts?.expectedPromptRaw ?? prompt.replace(/\r\n/g, "\n");
    const expectedAttachmentNames = opts?.expectedAttachmentNames ?? [];

    const preSubmitPathGuardJs = `location.pathname === ${JSON.stringify(pinnedPreSubmitPath)}`;

    let safety = await this.readAuthAndRoute(client);
    if (!isAllowedMuseUrl(safety.url) || isAuthCheckpointUrl(safety.url) || safety.hasLogin) {
      throw new MuseChromeCheckpointError();
    }
    if (safety.path !== pinnedPreSubmitPath) {
      throw new Error(
        expectedThreadId
          ? "Tab Chrome GUI không nằm ở thread mục tiêu trước khi gửi."
          : "Chặn gửi vào Main Chat hoặc thread khác. Phải mở /thread/new trước khi gửi.",
      );
    }
    const preSendReadiness = evaluateMuseTransportReadiness({
      ...safety,
      targetThreadId: expectedThreadId,
    });
    if (preSendReadiness.state === "waiting") {
      const wake = await this.waitForHealthyConnection(client, signal, opts?.onStatus, {
        targetThreadId: expectedThreadId,
        postReload: false,
      });
      if (!wake.healthy) {
        this.logDiag("pre_send_timeout", {
          attempt: opts?.attemptNo ?? 0,
          targetThreadId: expectedThreadId,
          readiness: wake.readiness,
          reason: wake.reason,
          connStatus: wake.state.connStatus ?? "",
          rpcConnectionState: wake.state.rpcConnectionState ?? null,
          rpcIsReady: wake.state.rpcIsReady ?? null,
          historyLoaded: wake.state.historyLoaded ?? null,
          hasProvisionalCachedHistory: wake.state.hasProvisionalCachedHistory ?? null,
          historyScopeMatches: wake.state.historyScopeMatches ?? null,
        });
        this.needsReloadBeforeNextTurn = true;
        throw new MuseSafeUndeliveredRetryError(
          "Kết nối Muse chưa sẵn sàng trước khi gửi (chưa gửi tin nhắn — bạn có thể thử gửi lại).",
        );
      }
      safety = wake.state;
      if (safety.path !== pinnedPreSubmitPath) {
        throw new Error(
          expectedThreadId
            ? "Tab Chrome GUI không nằm ở thread mục tiêu trước khi gửi."
            : "Chặn gửi vào Main Chat hoặc thread khác. Phải mở /thread/new trước khi gửi.",
        );
      }
    }

    const taRectRaw = await client
      .evaluate<unknown>(`(() => {
        /* __kstudio_probe_textarea_rect */
        if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return null;
        if (!(${preSubmitPathGuardJs})) return null;
        const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
        if (!ta || typeof ta.getBoundingClientRect !== "function") return null;
        const rect = ta.getBoundingClientRect();
        const cx = Math.round(rect.x + rect.width / 2);
        const cy = Math.round(rect.y + rect.height / 2);
        if (!(rect.width > 0 && rect.height > 0 && Number.isFinite(cx) && Number.isFinite(cy) && (cx > 0 || cy > 0))) {
          return null;
        }
        if (typeof document.elementFromPoint === "function") {
          const hit = document.elementFromPoint(cx, cy);
          if (!hit || (hit !== ta && !(typeof ta.contains === "function" && ta.contains(hit)))) {
            return null;
          }
        }
        return { __kstudioTaRect: true, x: cx, y: cy };
      })()`)
      .catch(() => null);
    if (
      taRectRaw &&
      typeof taRectRaw === "object" &&
      (taRectRaw as { __kstudioTaRect?: unknown }).__kstudioTaRect === true &&
      typeof (taRectRaw as { x?: unknown }).x === "number" &&
      typeof (taRectRaw as { y?: unknown }).y === "number" &&
      Number.isFinite((taRectRaw as { x: number }).x) &&
      Number.isFinite((taRectRaw as { y: number }).y) &&
      ((taRectRaw as { x: number }).x > 0 || (taRectRaw as { y: number }).y > 0)
    ) {
      signal.throwIfAborted();
      await this.dispatchTrustedClick(
        client,
        (taRectRaw as { x: number }).x,
        (taRectRaw as { y: number }).y,
      ).catch(() => {});
    }

    const filled = await client.evaluate<
      boolean | { ok: boolean; msgCount?: number; msgIds?: string[] }
    >(`(() => {
      if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return { ok: false };
      if (!(${preSubmitPathGuardJs})) return { ok: false };
      const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
      if (!ta) return { ok: false };
      ta.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (setter) setter.call(ta, ${JSON.stringify(prompt)});
      else ta.value = ${JSON.stringify(prompt)};
      ta.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      ta.dispatchEvent(new Event("change", { bubbles: true }));
      const msgNodes = Array.from(document.querySelectorAll(${JSON.stringify(MUSE_DOM_SELECTORS.messageItem)}));
      const msgIds = msgNodes
        .map((el) => (el.getAttribute("data-message-id") || "").trim())
        .filter((id) => id.length > 0 && !id.startsWith("idx-"))
        .slice(-200);
      return { ok: true, msgCount: msgNodes.length, msgIds };
    })()`);
    const filledOk =
      filled === true ||
      (Boolean(filled) && typeof filled === "object" && Boolean((filled as { ok?: unknown }).ok));
    if (!filledOk) {
      throw new Error("Không tìm thấy ô nhập tin nhắn Muse hợp lệ trên Chrome GUI.");
    }
    let baselineMsgCount =
      filled &&
      typeof filled === "object" &&
      typeof (filled as { msgCount?: unknown }).msgCount === "number"
        ? (filled as { msgCount: number }).msgCount
        : null;
    let baselineMsgIds: string[] =
      filled &&
      typeof filled === "object" &&
      Array.isArray((filled as { msgIds?: unknown }).msgIds)
        ? (filled as { msgIds: unknown[] }).msgIds
            .filter((id): id is string => typeof id === "string" && id.length > 0 && !id.startsWith("idx-"))
            .slice(-200)
        : [];

    if (baselineMsgCount === null) {
      // Legacy minimal boolean-mock compatibility path
      signal.throwIfAborted();
      opts?.onBeforeClickSend?.();
      const clickedSend = await this.waitFor(
        async () => {
          signal.throwIfAborted();
          return client.evaluate<boolean>(`(() => {
            if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
            if (!(${preSubmitPathGuardJs})) return false;
            const compRoot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.composerRoot)});
            if (compRoot && compRoot.getAttribute("data-hatch-composer-chrome-deferred") === "true") return false;
            const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
            if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
            const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
            const sendAriaDisabled = Boolean(btn && btn.getAttribute("aria-disabled") === "true");
            if (btn && btn instanceof HTMLButtonElement && !btn.disabled && !sendAriaDisabled) {
              btn.click();
              return true;
            }
            return false;
          })()`);
        },
        DEFAULT_SEND_TIMEOUT_MS,
        signal,
        100,
      );

      if (!clickedSend) {
        signal.throwIfAborted();
        const focusedValid = await client.evaluate<boolean>(`(() => {
          if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
          if (!(${preSubmitPathGuardJs})) return false;
          const compRoot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.composerRoot)});
          if (compRoot && compRoot.getAttribute("data-hatch-composer-chrome-deferred") === "true") return false;
          const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
          if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
          const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
          const sendAriaDisabled = Boolean(btn && btn.getAttribute("aria-disabled") === "true");
          if (btn && btn instanceof HTMLButtonElement && (btn.disabled || sendAriaDisabled)) return false;
          const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
          return Boolean(ta && document.activeElement === ta);
        })()`);
        if (!focusedValid) {
          throw new Error("Composer không còn focus, slot đóng, hoặc đã chuyển trang trước khi nhấn Enter.");
        }
        signal.throwIfAborted();
        await client.send("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
        });
        await client.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
        });
      }
      opts?.onFillExit?.({ outcome: clickedSend ? "legacy_clicked" : "legacy_enter", branch: "legacy", dispatchStarted: true });
      return;
    }

    type SendAcceptance =
      | { status: "accepted" }
      | { status: "navigated" }
      | { status: "draft_modified" }
      | { status: "busy_stop"; draftMatches: boolean }
      | { status: "uncertain" }
      | {
          status: "pending";
          taMissing: boolean;
          msgCount: number;
          msgIds?: string[];
          msgCountIncreased: boolean;
          slotOpen: boolean;
          sendEnabled: boolean;
          draftMatches: boolean;
          hasRect: boolean;
          x: number;
          y: number;
        };

    const validateSendAcceptance = (raw: unknown): SendAcceptance => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { status: "uncertain" };
      const o = raw as Record<string, unknown>;
      if (o.status === "accepted") return { status: "accepted" };
      if (o.status === "navigated") return { status: "navigated" };
      if (o.status === "draft_modified") return { status: "draft_modified" };
      if (o.status === "busy_stop") {
        if (o.draftMatches !== undefined && typeof o.draftMatches !== "boolean") {
          return { status: "uncertain" };
        }
        return { status: "busy_stop", draftMatches: o.draftMatches ?? false };
      }
      if (o.status === "pending") {
        if (
          typeof o.slotOpen !== "boolean" ||
          typeof o.sendEnabled !== "boolean" ||
          typeof o.draftMatches !== "boolean" ||
          (o.taMissing !== undefined && typeof o.taMissing !== "boolean") ||
          (o.msgCount !== undefined &&
            !(typeof o.msgCount === "number" && Number.isInteger(o.msgCount) && o.msgCount >= 0)) ||
          (o.msgIds !== undefined &&
            (!Array.isArray(o.msgIds) || !o.msgIds.every((id) => typeof id === "string"))) ||
          (o.msgCountIncreased !== undefined && typeof o.msgCountIncreased !== "boolean") ||
          (o.hasRect !== undefined && typeof o.hasRect !== "boolean")
        ) {
          return { status: "uncertain" };
        }
        const x = typeof o.x === "number" && Number.isFinite(o.x) ? o.x : 0;
        const y = typeof o.y === "number" && Number.isFinite(o.y) ? o.y : 0;
        const hasRect = Boolean(o.hasRect) && (x > 0 || y > 0);
        return {
          status: "pending",
          taMissing: o.taMissing ?? false,
          msgCount: typeof o.msgCount === "number" ? o.msgCount : 0,
          msgIds: Array.isArray(o.msgIds)
            ? o.msgIds
                .filter((id) => id.length > 0 && !id.startsWith("idx-"))
                .slice(-200)
            : undefined,
          msgCountIncreased: o.msgCountIncreased ?? false,
          slotOpen: o.slotOpen,
          sendEnabled: o.sendEnabled,
          draftMatches: o.draftMatches,
          hasRect,
          x,
          y,
        };
      }
      return { status: "uncertain" };
    };

    let dispatchStarted = false;
    let lastDispatchBranch = "";
    const markDispatch = (branch: string) => {
      lastDispatchBranch = branch;
      opts?.onDispatchAttempt?.(branch);
      if (!dispatchStarted) {
        dispatchStarted = true;
        opts?.onBeforeClickSend?.();
      }
    };

    const readSendAcceptance = async (): Promise<SendAcceptance> => {
      const liveResolvedTid = opts?.getResolvedThreadId?.() ?? expectedThreadId;
      const allowedPaths = [pinnedPreSubmitPath];
      if (liveResolvedTid) {
        const rp = `/thread/${liveResolvedTid}`;
        if (!allowedPaths.includes(rp)) allowedPaths.push(rp);
      }
      const allowUuidPromo = expectedThreadId === null && dispatchStarted;
      const curBaseline = baselineMsgCount ?? 0;
      const hasNewPostAnchorJs = buildHasNewPostAnchorMessageExpr(baselineMsgIds, curBaseline);
      const raw = await client.evaluate<unknown>(`(() => {
        /* __kstudio_check_send_accepted */
        if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") {
          return { status: "navigated" };
        }
        const allowed = ${JSON.stringify(allowedPaths)};
        const isAllowedPath = allowed.includes(location.pathname);
        const isPromotedUuid = ${JSON.stringify(allowUuidPromo)} && /^\\/thread\\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\\/|$)/i.test(location.pathname);
        const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
        if (!ta || !("value" in ta)) {
          if (!isAllowedPath && !isPromotedUuid) return { status: "navigated" };
          return {
            status: "pending",
            taMissing: true,
            msgCount: 0,
            msgCountIncreased: false,
            slotOpen: false,
            sendEnabled: false,
            draftMatches: false,
            hasRect: false,
            x: 0,
            y: 0,
          };
        }
        const curRaw = String(ta.value || "");
        if (curRaw.trim().length === 0) {
          if (!isAllowedPath && !isPromotedUuid) return { status: "navigated" };
          return { status: "accepted" };
        }
        if (!isAllowedPath) {
          return { status: "navigated" };
        }
        const expectedRaw = ${JSON.stringify(expectedPromptRaw)};
        const draftMatches = expectedRaw.length === 0 || curRaw.replace(/\\r\\n/g, "\\n") === expectedRaw;
        if (!draftMatches) {
          return { status: "draft_modified" };
        }
        const msgNodes = Array.from(document.querySelectorAll(${JSON.stringify(MUSE_DOM_SELECTORS.messageItem)}));
        const msgCount = msgNodes.length;
        const msgIds = msgNodes
          .map((el) => (el.getAttribute("data-message-id") || "").trim())
          .filter((id) => id.length > 0 && !id.startsWith("idx-"))
          .slice(-200);
        // N3: only treat post-anchor new message as anti-retry signal AFTER dispatch (ignores settled history prepend)
        const msgCountIncreased = ${JSON.stringify(dispatchStarted)} && (${hasNewPostAnchorJs});
        const hasStop = Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.stopBtn)}));
        if (hasStop || msgCountIncreased) {
          return { status: "busy_stop", draftMatches: true };
        }
        const compRoot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.composerRoot)});
        const composerDeferred = Boolean(compRoot && compRoot.getAttribute("data-hatch-composer-chrome-deferred") === "true");
        const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
        const slotOpen = !slot || slot.getAttribute("data-hatch-composer-action-slot") === "open";
        const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
        const sendAriaDisabled = Boolean(btn && btn.getAttribute("aria-disabled") === "true");
        const sendEnabled = Boolean(!composerDeferred && btn && btn instanceof HTMLButtonElement && !btn.disabled && !sendAriaDisabled);
        const rect = slotOpen && sendEnabled && btn ? btn.getBoundingClientRect() : null;
        const cx = rect ? Math.round(rect.x + rect.width / 2) : 0;
        const cy = rect ? Math.round(rect.y + rect.height / 2) : 0;
        let hasRect = Boolean(rect && rect.width > 0 && rect.height > 0 && Number.isFinite(cx) && Number.isFinite(cy));
        if (hasRect && btn && typeof document.elementFromPoint === "function") {
          const hit = document.elementFromPoint(cx, cy);
          hasRect = Boolean(hit && (hit === btn || (typeof btn.contains === "function" && btn.contains(hit))));
        }
        return {
          status: "pending",
          taMissing: false,
          msgCount,
          msgIds,
          msgCountIncreased,
          slotOpen,
          sendEnabled,
          draftMatches: true,
          hasRect,
          x: cx,
          y: cy,
        };
      })()`);
      return validateSendAcceptance(raw);
    };

    const waitForAckAfterStop = async (): Promise<boolean> => {
      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        if (opts?.isAlreadyAcked?.()) return true;
        const check = await readSendAcceptance();
        if (check.status === "accepted") return true;
        if (check.status === "navigated") {
          throw new Error("Tab Chrome GUI đã chuyển trang trong khi gửi tin nhắn.");
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      return false;
    };

    const handleStatus = async (acc: SendAcceptance, afterDispatch: boolean): Promise<boolean> => {
      if (acc.status === "accepted") return true;
      if (acc.status === "navigated") {
        throw new Error("Tab Chrome GUI đã chuyển trang trong khi gửi tin nhắn.");
      }
      if (acc.status === "draft_modified") {
        throw new Error("Draft trên composer đã bị thay đổi trong khi gửi; dừng để không ghi đè.");
      }
      if (acc.status === "busy_stop") {
        if (opts?.isAlreadyAcked?.()) return true;
        if (afterDispatch) {
          // N1: Stop appeared after dispatch before textarea cleared -> wait briefly; if Stop vanished
          // and draft is still pending unchanged, let retry/fail logic run instead of hanging forever.
          const confirmed = await waitForAckAfterStop();
          if (confirmed) return true;
          const afterWait = await readSendAcceptance();
          if (afterWait.status === "accepted" || afterWait.status === "busy_stop") return true;
          return false;
        }
        throw new Error("Muse đang ở trạng thái Stop trước khi gửi; dừng để tránh xung đột.");
      }
      return false;
    };

    const pollAccepted = async (timeoutMs: number, intervalMs: number): Promise<SendAcceptance> => {
      const deadline = Date.now() + timeoutMs;
      let last: SendAcceptance = { status: "uncertain" };
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        if (opts?.isAlreadyAcked?.()) return { status: "accepted" };
        last = await readSendAcceptance();
        if (
          last.status === "accepted" ||
          last.status === "navigated" ||
          last.status === "draft_modified" ||
          last.status === "busy_stop"
        ) {
          return last;
        }
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      return last;
    };

    // Wait read-only for Send button readiness BEFORE calling onBeforeClickSend (M4)
    const sendReady = await this.waitFor(
      async () => {
        signal.throwIfAborted();
        return client.evaluate<boolean>(`(() => {
          /* __kstudio_wait_send_ready */
          if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
          if (!(${preSubmitPathGuardJs})) return false;
          const compRoot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.composerRoot)});
          if (compRoot && compRoot.getAttribute("data-hatch-composer-chrome-deferred") === "true") return false;
          const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
          if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
          const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
          const sendAriaDisabled = Boolean(btn && btn.getAttribute("aria-disabled") === "true");
          return Boolean(btn && btn instanceof HTMLButtonElement && !btn.disabled && !sendAriaDisabled);
        })()`);
      },
      DEFAULT_SEND_TIMEOUT_MS,
      signal,
      100,
    );

    let primaryUsedTrustedClick = false;
    if (sendReady) {
      signal.throwIfAborted();
      const preCheck = await readSendAcceptance();
      signal.throwIfAborted();
      if (opts?.isAlreadyAcked?.() || (await handleStatus(preCheck, false))) {
        opts?.onFillExit?.({ outcome: `precheck_${preCheck.status}`, branch: "precheck", dispatchStarted });
        return;
      }
      if (preCheck.status === "pending" && !preCheck.taMissing && preCheck.draftMatches && preCheck.slotOpen && preCheck.sendEnabled) {
        // N3: refresh baseline to include any history hydrated between fill and initial dispatch
        if (preCheck.msgCount > baselineMsgCount) {
          baselineMsgCount = preCheck.msgCount;
        }
        if (preCheck.msgIds && preCheck.msgIds.length > 0) {
          baselineMsgIds = preCheck.msgIds.slice(-200);
        }
        signal.throwIfAborted();
        if (opts?.isAlreadyAcked?.()) {
          opts?.onFillExit?.({ outcome: "already_acked_before_primary", branch: "precheck", dispatchStarted });
          return;
        }
        if (preCheck.hasRect) {
          let abortedBeforePress = false;
          const didPress = await this.dispatchTrustedClick(
            client,
            preCheck.x,
            preCheck.y,
            async () => {
              if (signal.aborted || opts?.isAlreadyAcked?.()) {
                abortedBeforePress = true;
                return false;
              }
              const re = await readSendAcceptance();
              if (signal.aborted || opts?.isAlreadyAcked?.()) {
                abortedBeforePress = true;
                return false;
              }
              if (await handleStatus(re, dispatchStarted)) {
                abortedBeforePress = true;
                return false;
              }
              return (
                re.status === "pending" &&
                !re.taMissing &&
                !re.msgCountIncreased &&
                re.draftMatches &&
                re.slotOpen &&
                re.sendEnabled &&
                re.hasRect &&
                Math.abs(re.x - preCheck.x) <= 4 &&
                Math.abs(re.y - preCheck.y) <= 4
              );
            },
            () => {
              primaryUsedTrustedClick = true;
              markDispatch("primary_trusted");
            },
          );
          if (abortedBeforePress) {
            signal.throwIfAborted();
            opts?.onFillExit?.({ outcome: "aborted_before_press", branch: "primary_trusted", dispatchStarted });
            return;
          }
          if (!didPress) {
            signal.throwIfAborted();
            const afterMiss = await readSendAcceptance();
            if (opts?.isAlreadyAcked?.() || (await handleStatus(afterMiss, dispatchStarted))) {
              opts?.onFillExit?.({ outcome: `after_miss_${afterMiss.status}`, branch: "primary_trusted", dispatchStarted });
              return;
            }
            if (
              !(
                afterMiss.status === "pending" &&
                !afterMiss.taMissing &&
                !afterMiss.msgCountIncreased &&
                afterMiss.draftMatches &&
                afterMiss.slotOpen &&
                afterMiss.sendEnabled
              )
            ) {
              throw new Error("Không thể bấm nút Send (nút đã bị ẩn/khóa hoặc đổi trang).");
            }
          }
        } else {
          markDispatch("primary_synthetic");
          const clicked = await client.evaluate<boolean>(`(() => {
            if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
            if (!(${preSubmitPathGuardJs})) return false;
            const compRoot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.composerRoot)});
            if (compRoot && compRoot.getAttribute("data-hatch-composer-chrome-deferred") === "true") return false;
            const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
            if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
            const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
            const sendAriaDisabled = Boolean(btn && btn.getAttribute("aria-disabled") === "true");
            if (btn && btn instanceof HTMLButtonElement && !btn.disabled && !sendAriaDisabled) {
              btn.click();
              return true;
            }
            return false;
          })()`);
          if (!clicked) {
            signal.throwIfAborted();
            const afterMiss = await readSendAcceptance();
            if (opts?.isAlreadyAcked?.() || (await handleStatus(afterMiss, true))) {
              opts?.onFillExit?.({ outcome: `primary_syn_miss_${afterMiss.status}`, branch: "primary_synthetic", dispatchStarted });
              return;
            }
            throw new Error("Không thể bấm nút Send (nút đã bị ẩn/khóa hoặc đổi trang).");
          }
        }
      }
    } else {
      signal.throwIfAborted();
      const preEnter = await readSendAcceptance();
      signal.throwIfAborted();
      if (opts?.isAlreadyAcked?.() || (await handleStatus(preEnter, false))) {
        opts?.onFillExit?.({ outcome: `preenter_${preEnter.status}`, branch: "pre_enter", dispatchStarted });
        return;
      }
      if (!(preEnter.status === "pending" && !preEnter.taMissing && preEnter.draftMatches && preEnter.slotOpen && preEnter.sendEnabled)) {
        if (preEnter.status === "pending" && !preEnter.taMissing && preEnter.draftMatches) {
          await this.clearUnsentDraft(client, {
            expectedThreadId,
            expectedPromptRaw,
            expectedAttachmentNames,
          });
        }
        throw new Error("Composer chưa sẵn sàng gửi (slot đóng, Send bị khóa hoặc mất focus).");
      }
      if (preEnter.msgCount > baselineMsgCount) {
        baselineMsgCount = preEnter.msgCount;
      }
      if (preEnter.msgIds && preEnter.msgIds.length > 0) {
        baselineMsgIds = preEnter.msgIds.slice(-200);
      }
      const focusedValid = await client.evaluate<boolean>(`(() => {
        if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
        if (!(${preSubmitPathGuardJs})) return false;
        const compRoot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.composerRoot)});
        if (compRoot && compRoot.getAttribute("data-hatch-composer-chrome-deferred") === "true") return false;
        const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
        if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
        const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
        const sendAriaDisabled = Boolean(btn && btn.getAttribute("aria-disabled") === "true");
        if (btn && btn instanceof HTMLButtonElement && (btn.disabled || sendAriaDisabled)) return false;
        const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
        return Boolean(ta && document.activeElement === ta);
      })()`);
      if (!focusedValid) {
        await this.clearUnsentDraft(client, {
          expectedThreadId,
          expectedPromptRaw,
          expectedAttachmentNames,
        });
        throw new Error("Composer không còn focus hoặc đã chuyển trang trước khi nhấn Enter.");
      }
      signal.throwIfAborted();
      if (opts?.isAlreadyAcked?.()) {
        opts?.onFillExit?.({ outcome: "already_acked_before_enter", branch: "primary_enter", dispatchStarted });
        return;
      }
      markDispatch("primary_enter");
      await client.send("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      });
      await client.send("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
      });
    }

    let acc: SendAcceptance = { status: "uncertain" };
    if (dispatchStarted) {
      acc = await pollAccepted(1_000, 120);
      if (opts?.isAlreadyAcked?.() || (await handleStatus(acc, dispatchStarted))) {
        opts?.onFillExit?.({ outcome: acc.status, branch: lastDispatchBranch || "primary", dispatchStarted });
        return;
      }
    }

    // Retry #1: atomic re-check (incl. coords drift <=4px) immediately before mousePressed (H1/H2/N1/L2)
    signal.throwIfAborted();
    const fresh1 = await readSendAcceptance();
    signal.throwIfAborted();
    if (opts?.isAlreadyAcked?.() || (await handleStatus(fresh1, dispatchStarted))) {
      opts?.onFillExit?.({ outcome: `fresh1_${fresh1.status}`, branch: lastDispatchBranch || "retry1", dispatchStarted });
      return;
    }
    if (
      fresh1.status === "pending" &&
      !fresh1.taMissing &&
      !fresh1.msgCountIncreased &&
      fresh1.draftMatches &&
      fresh1.slotOpen &&
      fresh1.sendEnabled
    ) {
      if (!primaryUsedTrustedClick && fresh1.hasRect) {
        let abortedBeforePress = false;
        const didPress = await this.dispatchTrustedClick(
          client,
          fresh1.x,
          fresh1.y,
          async () => {
            if (signal.aborted || opts?.isAlreadyAcked?.()) {
              abortedBeforePress = true;
              return false;
            }
            const re = await readSendAcceptance();
            if (signal.aborted || opts?.isAlreadyAcked?.()) {
              abortedBeforePress = true;
              return false;
            }
            if (await handleStatus(re, dispatchStarted)) {
              abortedBeforePress = true;
              return false;
            }
            return (
              re.status === "pending" &&
              !re.taMissing &&
              !re.msgCountIncreased &&
              re.draftMatches &&
              re.slotOpen &&
              re.sendEnabled &&
              re.hasRect &&
              Math.abs(re.x - fresh1.x) <= 4 &&
              Math.abs(re.y - fresh1.y) <= 4
            );
          },
          () => {
            markDispatch("retry1_trusted");
          },
        );
        if (abortedBeforePress) {
          signal.throwIfAborted();
          opts?.onFillExit?.({ outcome: "aborted_before_press", branch: "retry1_trusted", dispatchStarted });
          return;
        }
        if (didPress) {
          acc = await pollAccepted(1_000, 150);
          if (opts?.isAlreadyAcked?.() || (await handleStatus(acc, true))) {
            opts?.onFillExit?.({ outcome: acc.status, branch: "retry1_trusted", dispatchStarted });
            return;
          }
        }
      } else {
        signal.throwIfAborted();
        if (opts?.isAlreadyAcked?.()) {
          opts?.onFillExit?.({ outcome: "already_acked_before_retry1_syn", branch: "retry1_synthetic", dispatchStarted });
          return;
        }
        const curBaseline = baselineMsgCount;
        const hasNewPostAnchorRetry1Js = buildHasNewPostAnchorMessageExpr(baselineMsgIds, curBaseline);
        markDispatch("retry1_synthetic");
        const retried = await client.evaluate<boolean>(`(() => {
          if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
          if (!(${preSubmitPathGuardJs})) return false;
          if (Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.stopBtn)}))) return false;
          if (${hasNewPostAnchorRetry1Js}) return false;
          const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
          if (!ta || !("value" in ta)) return false;
          const expectedRaw = ${JSON.stringify(expectedPromptRaw)};
          if (expectedRaw.length > 0 && String(ta.value || "").replace(/\\r\\n/g, "\\n") !== expectedRaw) return false;
          ta.focus();
          const compRoot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.composerRoot)});
          if (compRoot && compRoot.getAttribute("data-hatch-composer-chrome-deferred") === "true") return false;
          const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
          if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
          const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
          const sendAriaDisabled = Boolean(btn && btn.getAttribute("aria-disabled") === "true");
          if (btn && btn instanceof HTMLButtonElement && !btn.disabled && !sendAriaDisabled) {
            btn.click();
            return true;
          }
          return false;
        })()`);
        if (!retried) {
          signal.throwIfAborted();
          const afterMiss = await readSendAcceptance();
          if (opts?.isAlreadyAcked?.() || (await handleStatus(afterMiss, dispatchStarted))) {
            opts?.onFillExit?.({ outcome: `retry1_syn_miss_${afterMiss.status}`, branch: "retry1_synthetic", dispatchStarted });
            return;
          }
        } else {
          acc = await pollAccepted(1_000, 150);
          if (opts?.isAlreadyAcked?.() || (await handleStatus(acc, true))) {
            opts?.onFillExit?.({ outcome: acc.status, branch: "retry1_synthetic", dispatchStarted });
            return;
          }
        }
      }
    }

    // Retry #2: atomic re-check immediately before Enter dispatch (H1/H2/M4/N1)
    signal.throwIfAborted();
    const fresh2 = await readSendAcceptance();
    signal.throwIfAborted();
    if (opts?.isAlreadyAcked?.() || (await handleStatus(fresh2, dispatchStarted))) {
      opts?.onFillExit?.({ outcome: `fresh2_${fresh2.status}`, branch: lastDispatchBranch || "retry2", dispatchStarted });
      return;
    }
    if (
      fresh2.status === "pending" &&
      !fresh2.taMissing &&
      !fresh2.msgCountIncreased &&
      fresh2.draftMatches &&
      fresh2.slotOpen &&
      fresh2.sendEnabled
    ) {
      const curBaseline = baselineMsgCount;
      const hasNewPostAnchorRetry2Js = buildHasNewPostAnchorMessageExpr(baselineMsgIds, curBaseline);
      const focusedForRetry = await client.evaluate<boolean>(`(() => {
        if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
        if (!(${preSubmitPathGuardJs})) return false;
        if (Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.stopBtn)}))) return false;
        if (${hasNewPostAnchorRetry2Js}) return false;
        const compRoot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.composerRoot)});
        if (compRoot && compRoot.getAttribute("data-hatch-composer-chrome-deferred") === "true") return false;
        const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
        if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
        const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
        const sendAriaDisabled = Boolean(btn && btn.getAttribute("aria-disabled") === "true");
        if (!btn || !(btn instanceof HTMLButtonElement) || btn.disabled || sendAriaDisabled) return false;
        const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
        if (!ta || !("value" in ta)) return false;
        const expectedRaw = ${JSON.stringify(expectedPromptRaw)};
        if (expectedRaw.length > 0 && String(ta.value || "").replace(/\\r\\n/g, "\\n") !== expectedRaw) return false;
        ta.focus();
        return document.activeElement === ta;
      })()`);
      signal.throwIfAborted();
      if (opts?.isAlreadyAcked?.()) {
        opts?.onFillExit?.({ outcome: "already_acked_before_retry2", branch: "retry2_enter", dispatchStarted });
        return;
      }
      if (focusedForRetry) {
        markDispatch("retry2_enter");
        await client.send("Input.dispatchKeyEvent", {
          type: "rawKeyDown",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
        });
        await client.send("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
        });
        acc = await pollAccepted(1_000, 150);
        if (opts?.isAlreadyAcked?.() || (await handleStatus(acc, true))) {
          opts?.onFillExit?.({ outcome: acc.status, branch: "retry2_enter", dispatchStarted });
          return;
        }
      }
    }

    const finalAcc = await readSendAcceptance();
    if (opts?.isAlreadyAcked?.() || (await handleStatus(finalAcc, dispatchStarted))) {
      opts?.onFillExit?.({ outcome: `final_${finalAcc.status}`, branch: lastDispatchBranch || "final", dispatchStarted });
      return;
    }
    if (finalAcc.status === "pending" && !finalAcc.taMissing && finalAcc.draftMatches) {
      await this.clearUnsentDraft(client, {
        expectedThreadId,
        expectedPromptRaw,
        expectedAttachmentNames,
      });
    }
    opts?.onFillExit?.({ outcome: `throw_${finalAcc.status}`, branch: lastDispatchBranch || "none", dispatchStarted });
    throw new Error("Không gửi được tin nhắn lên Muse (composer vẫn giữ draft sau khi bấm Send).");
  }

  private async clickStopAndWait(client: CdpClient): Promise<void> {
    await client
      .evaluate(`(() => {
        const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.stopBtn)});
        if (btn && btn instanceof HTMLElement) btn.click();
      })()`)
      .catch(() => {});
    const deadline = Date.now() + DEFAULT_STOP_WAIT_MS;
    while (Date.now() < deadline) {
      const stillStopping = await client
        .evaluate<boolean>(
          `Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.stopBtn)}))`,
        )
        .catch(() => false);
      if (!stillStopping) return;
      await new Promise((r) => setTimeout(r, 150));
    }
  }

  private async downloadMediaItem(
    client: CdpClient,
    src: string,
    turnReqId: string,
    remainingBudgetBytes: number,
    signal: AbortSignal,
  ): Promise<MuseMediaItem | null> {
    if (signal.aborted || !isAllowedMediaSrc(src)) return null;
    const capBytes = Math.min(MAX_MEDIA_BYTES, remainingBudgetBytes);
    if (capBytes <= 0) return null;

    let tempPath: string | null = null;
    try {
      const evalPromise = client.evaluate<{
        ok: boolean;
        mime?: string;
        b64?: string;
        bytes?: number;
      }>(
        `(async () => {
          const src = ${JSON.stringify(src)};
          const maxBytes = ${capBytes};
          const sameOrigin = src.startsWith("blob:") || src.startsWith("data:") || new URL(src, location.href).origin === location.origin;
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 20000);
          try {
            const res = await fetch(src, { credentials: sameOrigin ? "include" : "omit", signal: ac.signal });
            if (!res.ok) return { ok: false };
            const lenHdr = Number(res.headers.get("content-length") || "0");
            if (Number.isFinite(lenHdr) && lenHdr > maxBytes) { ac.abort(); return { ok: false }; }
            const mime = (res.headers.get("content-type") || "image/png").split(";")[0].trim().toLowerCase();
            if (!mime.startsWith("image/")) { ac.abort(); return { ok: false }; }
            const chunks = [];
            let total = 0;
            if (res.body && typeof res.body.getReader === "function") {
              const reader = res.body.getReader();
              while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                total += value.byteLength;
                if (total > maxBytes) {
                  try { await reader.cancel(); } catch {}
                  return { ok: false };
                }
                chunks.push(value);
              }
            } else {
              const buf = new Uint8Array(await res.arrayBuffer());
              if (buf.byteLength > maxBytes) return { ok: false };
              total = buf.byteLength;
              chunks.push(buf);
            }
            if (total <= 0) return { ok: false };
            const merged = new Uint8Array(total);
            let off = 0;
            for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
            let bin = "";
            const step = 0x8000;
            for (let i = 0; i < merged.length; i += step) {
              bin += String.fromCharCode.apply(null, merged.subarray(i, i + step));
            }
            return { ok: true, mime, b64: btoa(bin), bytes: total };
          } finally {
            clearTimeout(timer);
          }
        })()`,
        { awaitPromise: true, timeoutMs: 25_000 },
      );

      const abortPromise = new Promise<null>((resolve) => {
        if (signal.aborted) {
          resolve(null);
          return;
        }
        signal.addEventListener("abort", () => resolve(null), { once: true });
      });
      const fetched = await Promise.race([evalPromise, abortPromise]);
      if (signal.aborted || !fetched?.ok || !fetched.b64) return null;

      const buf = Buffer.from(fetched.b64, "base64");
      if (buf.byteLength === 0 || buf.byteLength > capBytes) return null;
      const mime = (fetched.mime || "image/png").split(";")[0]!.trim().toLowerCase();
      if (!mime.startsWith("image/")) return null;
      const stageDir = this.getStageDir();
      if (!stageDir || signal.aborted) return null;
      const filename = `${turnReqId}_muse-media-${crypto.randomBytes(4).toString("hex")}${guessExtFromMime(mime)}`;
      tempPath = path.join(stageDir, filename);
      fs.writeFileSync(tempPath, buf, { mode: 0o600 });
      if (signal.aborted) {
        try {
          fs.unlinkSync(tempPath);
        } catch {}
        return null;
      }
      return {
        reqId: turnReqId,
        tempPath,
        filename,
        mime,
        kind: "image",
        label: filename,
        bytes: buf.byteLength,
      };
    } catch {
      if (tempPath) {
        try {
          fs.unlinkSync(tempPath);
        } catch {}
      }
      return null;
    }
  }

  async runTurn(
    req: {
      threadId?: string | null;
      title?: string | null;
      prompt: string;
      attachments?: MuseInboundAttachment[];
      signal: AbortSignal;
    },
    cb: MuseTurnTransportCallbacks,
  ): Promise<{
    threadId: string | null;
    text: string;
    anchorCandidate?: MuseTurnAnchorCandidate | null;
    unfinishedBgWork?: boolean;
  }> {
    req.signal.throwIfAborted();
    await this.pauseIdleWatchForTurn();
    let turnSucceeded = false;
    try {
      const maxAttempts = 1 + this.maxUndeliveredAutoRetries;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        try {
          const res = await this.runTurnAttempt(req, cb, {
            attempt,
            canAutoRetry: attempt + 1 < maxAttempts,
          });
          turnSucceeded = true;
          return res;
        } catch (err) {
          if (err instanceof MuseSafeUndeliveredRetryError) {
            if (attempt + 1 < maxAttempts && !req.signal.aborted) {
              this.needsReloadBeforeNextTurn = true;
              this.logDiag("attempt_retry", {
                attempt,
                nextAttempt: attempt + 1,
                reason: err.userMessage ? "readiness_timeout" : "safe_undelivered",
              });
              cb.onStatus?.("Kết nối Muse bị gián đoạn khi gửi — đang tự tải lại và gửi lại...");
              continue;
            }
            throw new Error(
              err.userMessage ??
                "Muse không phản hồi sau khi bấm gửi (có thể kết nối Noise WS đang gián đoạn / 502). Draft chưa gửi đã được dọn sạch — bạn có thể gửi lại.",
            );
          }
          throw err;
        }
      }
      throw new Error(
        "Muse không phản hồi sau khi bấm gửi (có thể kết nối Noise WS đang gián đoạn / 502). Draft chưa gửi đã được dọn sạch — bạn có thể gửi lại.",
      );
    } finally {
      if (turnSucceeded) {
        this.lastActivityAt = Date.now();
        this.hasEstablishedFreshPage = true;
      }
      this.resumeIdleWatchAfterTurn();
    }
  }

  private async runTurnAttempt(
    req: {
      threadId?: string | null;
      title?: string | null;
      prompt: string;
      attachments?: MuseInboundAttachment[];
      signal: AbortSignal;
    },
    cb: MuseTurnTransportCallbacks,
    opts: { attempt: number; canAutoRetry: boolean },
  ): Promise<{
    threadId: string | null;
    text: string;
    anchorCandidate?: MuseTurnAnchorCandidate | null;
    unfinishedBgWork?: boolean;
  }> {
    let turnSucceeded = false;
    const client = await this.ensureClient();
    await this.navigateToTargetThread(client, req.threadId, req.signal, cb.onStatus, opts.attempt);

    let previousTurnAnchor: SettledMuseTurnAnchor | null = req.threadId
      ? await this.resolveAnchorForThread(req.threadId)
      : null;
    const excludedPrevMuseTurnId: string | null = previousTurnAnchor?.museTurnId ?? null;
    let preSendReconcilePromise: Promise<void> | null = null;
    const baselineGoalKeys = new Set<string>();
    let baselineHasBrowserBanner = false;
    const baselineBackgroundApprovalKeys = new Set<string>();
    let activeApprovalKey: string | null = null;
    const notifiedApprovalKeys = new Set<string>();

    await client.send("Runtime.addBinding", { name: DOM_BINDING_NAME });
    const turnReqId = crypto.randomBytes(6).toString("hex");
    const bridgeToken = crypto.randomBytes(12).toString("hex");
    let resolvedThreadId: string | null = req.threadId ?? null;
    let preExistingIds = new Set<string>();
    const baselineStableOrder = new Map<string, number>();
    let hadStableBaseline = false;
    let turnTaintedByForeign = false;
    const isStableMessageId = (id: string): boolean => id.length > 0 && !id.startsWith("idx-");
    const expectedPromptRaw = req.prompt.replace(/\r\n/g, "\n");
    const expectedPromptFullNorm = req.prompt.replace(/\s+/g, " ").trim();
    const expectedPromptHash = hashNormalizedPrompt(expectedPromptFullNorm);
    const expectedPromptNorm = expectedPromptFullNorm.slice(0, 120);
    const expectedAttachmentNames = (req.attachments ?? []).map((a) => a.filename);
    let sentUserMsgId: string | null = null;
    let confirmedUserAck = false;
    let confirmedMsgId: string | null = null;
    let confirmedOnThreadId: string | null = null;
    let lastKnownSentUserDomIndex: number | null = null;
    let sendInitiated = false;
    let dispatchState: "idle" | "dispatched" | "acked" | "delivery_unknown" = "idle";
    let dispatchAt = 0;
    let initialDispatchAt = 0;
    let watchdogTriggered = false;
    let watchdogTimer: NodeJS.Timeout | null = null;
    let sentAckKey = "";
    const reportedForeignIds = new Set<string>();
    let baselineSidebar: { rows: SidebarRowSummary[]; switcherUnread: boolean } | null = null;
    const seenSidebarKeys = new Set<string>();
    let emittedText = "";
    let finalText = "";
    const discoveredMediaSrcs = new Set<string>();
    const ingestedMediaSrcs = new Set<string>();
    let mediaBytesUsed = 0;
    let mediaInFlight = 0;
    const mediaQueue: string[] = [];
    const mediaTasks: Promise<void>[] = [];
    let sawStop = false;
    let stopDisappearedAt = 0;
    let sawBgTaskWorking = false;
    let sawGoalOrBannerWork = false;
    let goalWorkStartedAt = 0;
    let firstAssistantSeenAt = 0;
    let unfinishedBgWork = false;
    let bgTaskFinishedAt = 0;
    const terminalBgTaskIds = new Set<string>();
    const postBgReplyBaseline = new Map<string, string>();
    let lastMutationAt = Date.now();
    let lastMcpActiveAt = 0;
    let lastSig = "";
    let lastStatusKey = "";
    let latestSnap: MuseDomSnapshot | null = null;
    let settleError: Error | null = null;
    let done = false;
    let stopPromise: Promise<void> | null = null;
    let unsubBinding: (() => void) | null = null;
    let unsubNav: (() => void) | null = null;
    let heartbeat: NodeJS.Timeout | null = null;
    let presenceHeartbeat: NodeJS.Timeout | null = null;
    let resolveDone: (() => void) | null = null;
    let rejectDone: ((err: Error) => void) | null = null;
    const turnAbort = new AbortController();
    const forwardAbort = () => turnAbort.abort(req.signal.reason);
    if (req.signal.aborted) turnAbort.abort(req.signal.reason);
    else req.signal.addEventListener("abort", forwardAbort, { once: true });

    const donePromise = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    // Prevent unhandled rejection if abort/checkpoint triggers during upload or fillAndSend
    donePromise.catch(() => {});

    const finishOk = () => {
      if (done) return;
      done = true;
      resolveDone?.();
    };
    const finishErr = (err: Error) => {
      if (done) return;
      done = true;
      settleError = err;
      turnAbort.abort(err);
      rejectDone?.(err);
    };

    const isActiveNewAssistant = (a: DomAssistantItem): boolean =>
      a.busy ||
      a.streaming ||
      a.markdown.trim().length > 0 ||
      a.imageSrcs.length > 0 ||
      a.bgTaskState === "working";
    const maxPreAckWallMs =
      this.postDispatchAckTimeoutMs >= 5_000
        ? Math.max(this.postDispatchAckTimeoutMs * 4, 48_000)
        : Math.max(this.postDispatchAckTimeoutMs * 4, 1_500);
    const preAckHardCeilingMs =
      this.postDispatchAckTimeoutMs >= 5_000
        ? Math.max(this.postDispatchAckTimeoutMs * 5, 75_000)
        : Math.max(this.postDispatchAckTimeoutMs * 4, 1_500);
    const stuckStopFailFastMs =
      this.explicitStuckStopFailFastMs !== undefined
        ? this.explicitStuckStopFailFastMs
        : this.postDispatchAckTimeoutMs >= 5_000
          ? Math.min(
              preAckHardCeilingMs,
              Math.max(this.postDispatchAckTimeoutMs + 5_000, DEFAULT_STUCK_STOP_FAIL_FAST_MS),
            )
          : Math.min(preAckHardCeilingMs, Math.max(Math.round(this.postDispatchAckTimeoutMs * 1.5), 250));
    let stuckStopChecked = false;

    const recordBaselineFromSnapshot = (snap: MuseDomSnapshot): void => {
      const stableItems: Array<{ id: string; domIndex: number }> = [];
      for (const u of snap.userItems) {
        if (isStableMessageId(u.id)) {
          preExistingIds.add(u.id);
          if (typeof u.domIndex === "number") {
            stableItems.push({ id: u.id, domIndex: u.domIndex });
          }
        }
      }
      for (const a of snap.assistantItems) {
        if (isStableMessageId(a.id)) {
          preExistingIds.add(a.id);
          if (typeof a.domIndex === "number") {
            stableItems.push({ id: a.id, domIndex: a.domIndex });
          }
        }
      }
      if (stableItems.length > 0) {
        stableItems.sort((a, b) => a.domIndex - b.domIndex);
        baselineStableOrder.clear();
        for (let i = 0; i < stableItems.length; i++) {
          if (!baselineStableOrder.has(stableItems[i]!.id)) {
            baselineStableOrder.set(stableItems[i]!.id, i);
          }
        }
        hadStableBaseline = true;
      }
    };

    const syncBaselineGoals = (snap: MuseDomSnapshot): void => {
      if (Array.isArray(snap.activeGoalKeys)) {
        for (const k of snap.activeGoalKeys) baselineGoalKeys.add(k);
      }
      if (snap.hasBrowserBanner) {
        baselineHasBrowserBanner = true;
      }
      if (snap.pendingApproval?.isBackgroundSurface) {
        baselineBackgroundApprovalKeys.add(snap.pendingApproval.key);
      }
    };

    const reconcilePreviousAnchorFromSnapshot = async (
      snap: MuseDomSnapshot,
      allowMedia: boolean,
    ): Promise<void> => {
      if (!previousTurnAnchor || !this.onLateAssistantBubbles || req.signal.aborted || sendInitiated) {
        return;
      }
      const anchor = previousTurnAnchor;
      const selection = selectLateAssistantItems(anchor, snap);
      if (!selection.matchedAnchor) return;
      if (selection.hasForeignUser) {
        this.invalidateSettledTurnAnchors({
          threadId: anchor.threadId,
          studioTurnId: anchor.studioTurnId,
        });
        previousTurnAnchor = null;
        return;
      }
      if (selection.assistants.length === 0 && selection.newMediaSrcs.length === 0) return;

      const downloadedItems: MuseLateAssistantMediaCandidate[] = [];
      const unlinkDownloaded = (excludeSrcs?: Set<string>) => {
        for (const entry of downloadedItems) {
          if (excludeSrcs?.has(entry.src)) continue;
          try {
            fs.unlinkSync(entry.item.tempPath);
          } catch {}
        }
      };
      try {
        const preTurnReqId = `pre-${crypto.randomBytes(4).toString("hex")}`;
        if (allowMedia) {
          let remainingBytes = Math.max(0, MAX_TOTAL_MEDIA_BYTES_PER_TURN - anchor.syncedMediaBytes);
          let remainingCount = Math.max(0, MAX_MEDIA_PER_TURN - anchor.syncedMediaKeys.length);
          for (const src of selection.newMediaSrcs) {
            if (remainingCount <= 0 || remainingBytes <= 0 || req.signal.aborted || done || sendInitiated) {
              break;
            }
            const item = await this.downloadMediaItem(
              client,
              src,
              preTurnReqId,
              remainingBytes,
              req.signal,
            );
            if (item) {
              if (req.signal.aborted || done || sendInitiated) {
                try {
                  fs.unlinkSync(item.tempPath);
                } catch {}
                unlinkDownloaded();
                return;
              }
              downloadedItems.push({ src, item });
              remainingBytes = Math.max(0, remainingBytes - (item.bytes ?? 0));
              remainingCount -= 1;
            }
          }
        }
        if (req.signal.aborted || done || sendInitiated) {
          unlinkDownloaded();
          return;
        }
        if (selection.assistants.length === 0 && downloadedItems.length === 0) return;
        const res = await this.onLateAssistantBubbles({
          accountId: anchor.accountId,
          studioSessionId: anchor.studioSessionId,
          studioTurnId: anchor.studioTurnId,
          threadId: anchor.threadId,
          sentUserMsgId: anchor.sentUserMsgId,
          museTurnId: selection.museTurnId,
          assistants: selection.assistants.map((a) => ({
            id: a.id,
            text: a.text,
            fingerprint: a.fingerprint,
            ...(a.isBgTask !== undefined ? { isBgTask: a.isBgTask } : {}),
            ...(a.bgTaskState !== undefined ? { bgTaskState: a.bgTaskState } : {}),
          })),
          media: downloadedItems,
          turnReqId: preTurnReqId,
          signal: req.signal,
          isStillValid: () => !req.signal.aborted && !done && !sendInitiated,
        });
        if (res && (res.ok === false || res.retryable)) {
          unlinkDownloaded();
          return;
        }
        const acceptedSrcs = res?.acceptedMediaSrcs
          ? new Set(res.acceptedMediaSrcs)
          : new Set(downloadedItems.map((d) => d.src));
        unlinkDownloaded(acceptedSrcs);
        const nextIds = new Set(anchor.syncedAssistantIds);
        const nextFps = { ...anchor.assistantFingerprints };
        for (const a of selection.assistants) {
          nextIds.add(a.id);
          if (a.fingerprint) nextFps[a.id] = a.fingerprint;
        }
        const nextMediaKeys = new Set(anchor.syncedMediaKeys);
        let nextMediaBytes = anchor.syncedMediaBytes;
        for (const d of downloadedItems) {
          if (acceptedSrcs.has(d.src) && !nextMediaKeys.has(d.src)) {
            nextMediaKeys.add(d.src);
            nextMediaBytes += d.item.bytes ?? 0;
          }
        }
        const updatedAnchor: SettledMuseTurnAnchor = {
          ...anchor,
          museTurnId: anchor.museTurnId ?? selection.museTurnId,
          syncedAssistantIds: Array.from(nextIds),
          assistantFingerprints: nextFps,
          syncedMediaKeys: Array.from(nextMediaKeys),
          syncedMediaBytes: nextMediaBytes,
        };
        previousTurnAnchor = updatedAnchor;
        this.cacheSettledAnchor(updatedAnchor);
      } catch {
        unlinkDownloaded();
      }
    };

    const validateSnapshotRoute = (
      snap: MuseDomSnapshot,
    ): "ok" | "checkpoint" | "main_redirect" | "wrong_thread" => {
      if (!isAllowedMuseUrl(snap.url) || isAuthCheckpointUrl(snap.url) || snap.hasLogin) {
        return "checkpoint";
      }
      if (snap.path === "/" && (resolvedThreadId || sentUserMsgId || sendInitiated)) {
        return "main_redirect";
      }
      const detectedTid = snap.threadId ?? parseThreadIdFromPath(snap.path);
      if (detectedTid && resolvedThreadId !== null && detectedTid !== resolvedThreadId) {
        return "wrong_thread";
      }
      if (detectedTid && !resolvedThreadId) {
        resolvedThreadId = detectedTid;
        cb.onThread?.(detectedTid, "chrome-cdp");
      }
      return "ok";
    };

    const handleInvalidRoute = (
      routeStatus: "checkpoint" | "main_redirect" | "wrong_thread",
    ): void => {
      if (routeStatus === "checkpoint") {
        finishErr(new MuseChromeCheckpointError());
      } else if (routeStatus === "main_redirect") {
        // NEVER throw MuseThreadNotFoundError after sendInitiated/sentUserMsgId (avoids double-send retry!)
        finishErr(
          sendInitiated || sentUserMsgId
            ? new Error("Muse thread bị chuyển về Main Chat sau khi đã gửi tin nhắn; dừng để tránh gửi trùng.")
            : new MuseThreadNotFoundError("Muse thread bị chuyển về Main Chat trước khi gửi."),
        );
      } else {
        finishErr(new Error("Tab Chrome GUI đã chuyển sang thread khác trong khi đang gửi/chờ phản hồi."));
      }
    };

    // Pure non-mutating classifier (H1/L2):
    // - Only excludes settled items strictly BEFORE the MINIMUM visible stable baseline anchor.
    // - Never mutates preExistingIds, so moved/busy/errored bubbles are re-evaluated fail-closed.
    // - Note (L2): foreign_message detection authenticates user messages only; assistant ownership is bounded by domIndex > sentUserDomIndex.
    const classifySnapshot = (
      snap: MuseDomSnapshot,
    ): {
      newUsers: DomUserItem[];
      newAssistants: DomAssistantItem[];
      hasVisibleStableAnchor: boolean;
    } => {
      const userItems = Array.isArray(snap.userItems) ? snap.userItems : [];
      const assistantItems = Array.isArray(snap.assistantItems) ? snap.assistantItems : [];
      let minStableBaselineDomIndex = -1;
      if (req.threadId && preExistingIds.size > 0) {
        const visibleAnchors: Array<{ id: string; domIndex: number }> = [];
        for (const u of userItems) {
          if (
            preExistingIds.has(u.id) &&
            isStableMessageId(u.id) &&
            !reportedForeignIds.has(u.id) &&
            typeof u.domIndex === "number"
          ) {
            visibleAnchors.push({ id: u.id, domIndex: u.domIndex });
          }
        }
        for (const a of assistantItems) {
          if (
            preExistingIds.has(a.id) &&
            isStableMessageId(a.id) &&
            typeof a.domIndex === "number"
          ) {
            visibleAnchors.push({ id: a.id, domIndex: a.domIndex });
          }
        }
        if (visibleAnchors.length > 0) {
          visibleAnchors.sort((a, b) => a.domIndex - b.domIndex);
          const seenAnchorIds = new Set<string>();
          let prevRank = -1;
          let ordered = true;
          for (const anchor of visibleAnchors) {
            if (seenAnchorIds.has(anchor.id)) {
              ordered = false;
              break;
            }
            seenAnchorIds.add(anchor.id);
            const rank = baselineStableOrder.get(anchor.id);
            if (rank === undefined || rank <= prevRank) {
              ordered = false;
              break;
            }
            prevRank = rank;
          }
          if (ordered) {
            minStableBaselineDomIndex = visibleAnchors[0]!.domIndex;
          }
        }
      }
      const currentSentUser = sentUserMsgId
        ? userItems.find((u) => u.id === sentUserMsgId && typeof u.domIndex === "number")
        : undefined;
      const currentSentDomIndex =
        currentSentUser && typeof currentSentUser.domIndex === "number"
          ? currentSentUser.domIndex
          : null;

      const isPrependedPrefixUser = (u: DomUserItem): boolean =>
        minStableBaselineDomIndex > 0 &&
        isStableMessageId(u.id) &&
        u.id !== sentUserMsgId &&
        !reportedForeignIds.has(u.id) &&
        !u.busy &&
        !u.deliveryError &&
        typeof u.domIndex === "number" &&
        u.domIndex < minStableBaselineDomIndex &&
        (currentSentDomIndex === null || u.domIndex < currentSentDomIndex);

      const isPrependedPrefixAssistant = (a: DomAssistantItem): boolean =>
        minStableBaselineDomIndex > 0 &&
        isStableMessageId(a.id) &&
        !a.busy &&
        !a.streaming &&
        typeof a.domIndex === "number" &&
        a.domIndex < minStableBaselineDomIndex &&
        (currentSentDomIndex === null || a.domIndex < currentSentDomIndex);

      return {
        newUsers: userItems.filter((u) => !preExistingIds.has(u.id) && !isPrependedPrefixUser(u)),
        newAssistants: assistantItems.filter(
          (a) => !preExistingIds.has(a.id) && !isPrependedPrefixAssistant(a),
        ),
        hasVisibleStableAnchor: minStableBaselineDomIndex >= 0,
      };
    };

    const reconcileUsersAndDetectForeign = (
      newUsers: DomUserItem[],
      opts?: { anchorLost?: boolean },
    ): void => {
      if (newUsers.length === 0) return;
      const anchorLost = Boolean(opts?.anchorLost);
      const strictMatches = newUsers.filter((u) =>
        matchesConfirmedPrompt(u, expectedPromptFullNorm, expectedPromptHash),
      );
      const nonEmptyLooseMatches = newUsers.filter(
        (u) =>
          typeof u.textPreview === "string" &&
          u.textPreview.trim().length > 0 &&
          matchesExpectedPrompt(u.textPreview, expectedPromptNorm),
      );
      if (!sentUserMsgId) {
        if (anchorLost) {
          confirmedUserAck = false;
          confirmedMsgId = null;
          confirmedOnThreadId = null;
          if (newUsers.length === 1) {
            const only = newUsers[0]!;
            if (
              strictMatches.length === 1 ||
              nonEmptyLooseMatches.length === 1 ||
              (only.busy && (only.textPreview ?? "").trim() === "") ||
              (only.textPreview === undefined &&
                matchesExpectedPrompt(only.textPreview, expectedPromptNorm))
            ) {
              // Hold admission pending until a stable baseline anchor returns (R2-H2).
              return;
            }
            turnTaintedByForeign = true;
          } else if (strictMatches.length === 1) {
            sentUserMsgId = strictMatches[0]!.id;
          } else {
            turnTaintedByForeign = true;
          }
        } else if (strictMatches.length === 1) {
          sentUserMsgId = strictMatches[0]!.id;
          if (
            resolvedThreadId !== null &&
            newUsers.length === 1 &&
            isStableMessageId(strictMatches[0]!.id) &&
            !turnTaintedByForeign &&
            reportedForeignIds.size === 0
          ) {
            confirmedUserAck = true;
            confirmedMsgId = sentUserMsgId;
            confirmedOnThreadId = resolvedThreadId;
          }
        } else if (strictMatches.length === 0 && newUsers.length === 1) {
          const only = newUsers[0]!;
          if (
            nonEmptyLooseMatches.length === 1 ||
            (only.busy && (only.textPreview ?? "").trim() === "") ||
            (only.textPreview === undefined &&
              matchesExpectedPrompt(only.textPreview, expectedPromptNorm))
          ) {
            sentUserMsgId = only.id;
          } else {
            turnTaintedByForeign = true;
            confirmedUserAck = false;
            confirmedMsgId = null;
            confirmedOnThreadId = null;
          }
        } else {
          // Ambiguous duplicate prompts or multiple bubbles without unique strict match (M1): fail closed.
          turnTaintedByForeign = true;
          confirmedUserAck = false;
          confirmedMsgId = null;
          confirmedOnThreadId = null;
        }
      } else if (!newUsers.some((u) => u.id === sentUserMsgId)) {
        if (anchorLost) {
          confirmedUserAck = false;
          confirmedMsgId = null;
          confirmedOnThreadId = null;
          if (
            newUsers.length === 1 &&
            (strictMatches.length === 1 ||
              matchesExpectedPrompt(newUsers[0]!.textPreview, expectedPromptNorm))
          ) {
            return;
          }
          turnTaintedByForeign = true;
        } else if (strictMatches.length === 1) {
          // Muse SPA replaces temporary optimistic data-message-id in-place with server UUID.
          // Only rebind when replacement identity is unambiguous (M1).
          sentUserMsgId = strictMatches[0]!.id;
          if (
            resolvedThreadId !== null &&
            newUsers.length === 1 &&
            isStableMessageId(strictMatches[0]!.id) &&
            !turnTaintedByForeign &&
            reportedForeignIds.size === 0
          ) {
            confirmedUserAck = true;
            confirmedMsgId = sentUserMsgId;
            confirmedOnThreadId = resolvedThreadId;
          } else {
            confirmedUserAck = false;
            confirmedMsgId = null;
            confirmedOnThreadId = null;
          }
        } else if (
          strictMatches.length === 0 &&
          newUsers.length === 1 &&
          matchesExpectedPrompt(newUsers[0]!.textPreview, expectedPromptNorm)
        ) {
          sentUserMsgId = newUsers[0]!.id;
          confirmedUserAck = false;
          confirmedMsgId = null;
          confirmedOnThreadId = null;
        } else {
          turnTaintedByForeign = true;
          confirmedUserAck = false;
          confirmedMsgId = null;
          confirmedOnThreadId = null;
        }
      } else if (
        !confirmedUserAck ||
        confirmedMsgId !== sentUserMsgId ||
        confirmedOnThreadId !== resolvedThreadId
      ) {
        const selfBubble = newUsers.find((u) => u.id === sentUserMsgId);
        if (
          !anchorLost &&
          resolvedThreadId !== null &&
          newUsers.length === 1 &&
          !turnTaintedByForeign &&
          reportedForeignIds.size === 0 &&
          selfBubble &&
          isStableMessageId(selfBubble.id) &&
          matchesConfirmedPrompt(selfBubble, expectedPromptFullNorm, expectedPromptHash)
        ) {
          confirmedUserAck = true;
          confirmedMsgId = selfBubble.id;
          confirmedOnThreadId = resolvedThreadId;
        } else if (
          anchorLost ||
          newUsers.length > 1 ||
          turnTaintedByForeign ||
          reportedForeignIds.size > 0 ||
          (confirmedOnThreadId !== null && confirmedOnThreadId !== resolvedThreadId)
        ) {
          confirmedUserAck = false;
          confirmedMsgId = null;
          confirmedOnThreadId = null;
        }
      }

      let sawForeignThisSnap = false;
      for (const u of newUsers) {
        if (u.id !== sentUserMsgId) {
          sawForeignThisSnap = true;
          if (!reportedForeignIds.has(u.id)) {
            reportedForeignIds.add(u.id);
            turnTaintedByForeign = true;
            this.onForeignActivity?.({
              kind: "foreign_message",
              severity: "critical",
              threadId: resolvedThreadId,
              messageId: u.id,
              reason: "Phát hiện tin nhắn người dùng lạ chèn vào cùng thread Muse đang chạy.",
            });
          }
        }
      }
      if (sawForeignThisSnap || turnTaintedByForeign || reportedForeignIds.size > 0) {
        turnTaintedByForeign = true;
        confirmedUserAck = false;
        confirmedMsgId = null;
        confirmedOnThreadId = null;
      }
    };

    const syncAckEmission = (): void => {
      if (done || !sentUserMsgId || !resolvedThreadId) return;
      const identityConfirmed =
        confirmedUserAck &&
        !turnTaintedByForeign &&
        reportedForeignIds.size === 0 &&
        confirmedMsgId === sentUserMsgId &&
        confirmedOnThreadId === resolvedThreadId;
      const canConfirmNow = identityConfirmed && dispatchState === "dispatched";
      const ackConfirmed = identityConfirmed && (canConfirmNow || dispatchState === "acked");
      if (canConfirmNow) {
        dispatchState = "acked";
      }
      const ackKey = `${resolvedThreadId}:${sentUserMsgId}:${ackConfirmed ? "c" : "u"}`;
      if (ackKey !== sentAckKey) {
        sentAckKey = ackKey;
        cb.onUserMessageAck?.({
          threadId: resolvedThreadId,
          messageId: sentUserMsgId,
          vmId: "chrome-cdp",
          confirmed: Boolean(ackConfirmed),
        });
      }
    };

    const isExpectedSafeRetryRoute = (snap: MuseDomSnapshot): boolean => {
      if (req.threadId) {
        return snap.path === `/thread/${req.threadId}`;
      }
      return (
        snap.path === "/thread/new" ||
        (resolvedThreadId !== null && snap.path === `/thread/${resolvedThreadId}`)
      );
    };

    const isStuckStopFailFastDue = (nowMs: number, snap: MuseDomSnapshot | null): boolean => {
      if (
        stuckStopFailFastMs <= 0 ||
        stuckStopChecked ||
        initialDispatchAt <= 0 ||
        nowMs - initialDispatchAt < stuckStopFailFastMs ||
        snap?.hasStop !== true ||
        sentUserMsgId !== null
      ) {
        return false;
      }
      const cls = classifySnapshot(snap);
      if (cls.newUsers.length > 0 || cls.newAssistants.some(isActiveNewAssistant)) {
        return false;
      }
      const mcpAct = cb.getMcpActivity?.() ?? { inFlight: 0, lastFinishedAt: 0 };
      return mcpAct.inFlight === 0 && mcpAct.lastFinishedAt === 0;
    };

    const runWatchdogReconcile = async () => {
      if (watchdogTriggered || done || dispatchState !== "dispatched") return;
      watchdogTriggered = true;
      // H7: Freeze admission immediately while reconciling latest DOM state
      dispatchState = "delivery_unknown";
      try {
        const rawFresh = await client
          .evaluate<unknown>(
            "window.__kstudio_muse_snapshot ? window.__kstudio_muse_snapshot() : null",
          )
          .catch(() => null);
        if (done) return;
        const fresh = parseAndValidateDomSnapshot(rawFresh, bridgeToken, false);
        const hardWallExpired =
          initialDispatchAt > 0 && Date.now() - initialDispatchAt >= preAckHardCeilingMs;
        let stuckStopUndelivered = false;
        if (fresh) {
          const freshRoute = validateSnapshotRoute(fresh);
          if (freshRoute !== "ok") {
            handleInvalidRoute(freshRoute);
            return;
          }
          const freshCls = classifySnapshot(fresh);
          const freshAnchorLost =
            Boolean(req.threadId) && hadStableBaseline && !freshCls.hasVisibleStableAnchor;
          reconcileUsersAndDetectForeign(freshCls.newUsers, { anchorLost: freshAnchorLost });
          if (done) return;
          syncAckEmission();
          const hasActiveAsst = freshCls.newAssistants.some(isActiveNewAssistant);
          const failedUser = freshCls.newUsers.find((u) => Boolean(u.deliveryError));
          if (failedUser && !fresh.hasStop && !hasActiveAsst) {
            this.needsReloadBeforeNextTurn = true;
            finishErr(new Error(formatDeliveryErrorMessage(failedUser.deliveryError!)));
            return;
          }
          const freshTid =
            resolvedThreadId ?? fresh.threadId ?? parseThreadIdFromPath(fresh.path);
          const freshTainted = turnTaintedByForeign || reportedForeignIds.size > 0;
          const hasConfirmedNow =
            !freshTainted &&
            !freshAnchorLost &&
            freshTid !== null &&
            freshCls.newUsers.length === 1 &&
            isStableMessageId(freshCls.newUsers[0]!.id) &&
            matchesConfirmedPrompt(freshCls.newUsers[0]!, expectedPromptFullNorm, expectedPromptHash);
          const mcpAct = cb.getMcpActivity?.() ?? { inFlight: 0, lastFinishedAt: 0 };
          const hasInFlightMcp = mcpAct.inFlight > 0;
          const hasMcpAct = hasInFlightMcp || mcpAct.lastFinishedAt > 0;
          if (
            !hardWallExpired &&
            stuckStopFailFastMs > 0 &&
            !stuckStopChecked &&
            initialDispatchAt > 0 &&
            Date.now() - initialDispatchAt >= stuckStopFailFastMs &&
            fresh.hasStop &&
            !freshTainted &&
            !hasConfirmedNow &&
            !hasInFlightMcp &&
            !hasActiveAsst &&
            !hasMcpAct &&
            freshCls.newUsers.length === 0
          ) {
            const draftIntact = await this.isUnsentDraftIntact(client, {
              expectedThreadId: req.threadId ?? null,
              expectedPromptRaw,
            });
            if (done) return;
            if (draftIntact || isMuseConnStatusUnhealthy(fresh.connStatus)) {
              stuckStopUndelivered = true;
            } else {
              stuckStopChecked = true;
            }
          }
          if (
            !freshTainted &&
            (hasConfirmedNow ||
              hasInFlightMcp ||
              (!hardWallExpired &&
                !stuckStopUndelivered &&
                (hasActiveAsst || hasMcpAct || fresh.hasStop)))
          ) {
            dispatchState = "dispatched";
            watchdogTriggered = false;
            dispatchAt = Date.now();
            evaluateSnapshot(fresh, false);
            return;
          }
        }
        this.needsReloadBeforeNextTurn = true;
        if (fresh?.hasStop) {
          await this.clickStopAndWait(client).catch(() => {});
          if (done) return;
        }
        const cleared = await this.clearUnsentDraft(client, {
          expectedThreadId: req.threadId ?? null,
          expectedPromptRaw,
          expectedAttachmentNames,
        });
        if (done) return;
        // R2-H2 / H2: Final post-cleanup reconcile before reporting safe-to-retry
        const rawAfter = await client
          .evaluate<unknown>(
            "window.__kstudio_muse_snapshot ? window.__kstudio_muse_snapshot() : null",
          )
          .catch(() => null);
        if (done) return;
        const afterSnap = parseAndValidateDomSnapshot(rawAfter, bridgeToken, false);
        let afterUsers: DomUserItem[] = [];
        let afterHasActiveAsst = false;
        let afterHasMcpAct = false;
        if (afterSnap) {
          const afterRoute = validateSnapshotRoute(afterSnap);
          if (afterRoute !== "ok") {
            handleInvalidRoute(afterRoute);
            return;
          }
          const afterCls = classifySnapshot(afterSnap);
          afterUsers = afterCls.newUsers;
          const afterAnchorLost =
            Boolean(req.threadId) && hadStableBaseline && !afterCls.hasVisibleStableAnchor;
          reconcileUsersAndDetectForeign(afterUsers, { anchorLost: afterAnchorLost });
          if (done) return;
          syncAckEmission();
          afterHasActiveAsst = afterCls.newAssistants.some(isActiveNewAssistant);
          const afterFailedUser = afterUsers.find((u) => Boolean(u.deliveryError));
          if (afterFailedUser && !afterSnap.hasStop && !afterHasActiveAsst) {
            this.needsReloadBeforeNextTurn = true;
            finishErr(new Error(formatDeliveryErrorMessage(afterFailedUser.deliveryError!)));
            return;
          }
          const afterTid =
            resolvedThreadId ?? afterSnap.threadId ?? parseThreadIdFromPath(afterSnap.path);
          const afterTainted = turnTaintedByForeign || reportedForeignIds.size > 0;
          const afterConfirmed =
            !afterTainted &&
            !afterAnchorLost &&
            afterTid !== null &&
            afterUsers.length === 1 &&
            isStableMessageId(afterUsers[0]!.id) &&
            matchesConfirmedPrompt(afterUsers[0]!, expectedPromptFullNorm, expectedPromptHash);
          const afterMcpAct = cb.getMcpActivity?.() ?? { inFlight: 0, lastFinishedAt: 0 };
          const afterHasInFlightMcp = afterMcpAct.inFlight > 0;
          afterHasMcpAct = afterHasInFlightMcp || afterMcpAct.lastFinishedAt > 0;
          const afterHardWallExpired =
            initialDispatchAt > 0 && Date.now() - initialDispatchAt >= preAckHardCeilingMs;
          if (
            !afterTainted &&
            (afterConfirmed ||
              afterHasInFlightMcp ||
              (!afterHardWallExpired && (afterHasActiveAsst || afterHasMcpAct || afterSnap.hasStop)))
          ) {
            dispatchState = "dispatched";
            watchdogTriggered = false;
            dispatchAt = Date.now();
            this.needsReloadBeforeNextTurn = false;
            evaluateSnapshot(afterSnap, false);
            return;
          }
        }
        const safeToReportRetry =
          cleared &&
          afterSnap !== null &&
          !afterSnap.hasStop &&
          isExpectedSafeRetryRoute(afterSnap) &&
          !turnTaintedByForeign &&
          reportedForeignIds.size === 0 &&
          afterUsers.length === 0 &&
          !afterHasActiveAsst &&
          !afterHasMcpAct;
        const canPerformAutoRetry =
          safeToReportRetry &&
          opts.canAutoRetry &&
          !req.signal.aborted &&
          emittedText.length === 0 &&
          discoveredMediaSrcs.size === 0 &&
          !confirmedUserAck &&
          sentUserMsgId === null &&
          (req.threadId != null || resolvedThreadId === null);
        this.logDiag("watchdog", {
          attempt: opts.attempt,
          reason: stuckStopUndelivered
            ? "stuck_stop_undelivered"
            : hardWallExpired
              ? "hard_wall_expired"
              : "ack_timeout",
          elapsedFromInitialMs: initialDispatchAt > 0 ? Date.now() - initialDispatchAt : null,
          elapsedFromDispatchMs: dispatchAt > 0 ? Date.now() - dispatchAt : null,
          hasStop: Boolean(afterSnap?.hasStop ?? fresh?.hasStop),
          cleared,
          afterUsersCount: afterUsers.length,
          safeToReportRetry,
          canPerformAutoRetry,
        });
        if (safeToReportRetry) {
          if (canPerformAutoRetry) {
            finishErr(new MuseSafeUndeliveredRetryError());
          } else {
            finishErr(
              new Error(
                "Muse không phản hồi sau khi bấm gửi (có thể kết nối Noise WS đang gián đoạn / 502). Draft chưa gửi đã được dọn sạch — bạn có thể gửi lại.",
              ),
            );
          }
        } else if (fresh?.hasStop && (hardWallExpired || stuckStopUndelivered)) {
          finishErr(
            new Error(
              "Trạng thái gửi tin nhắn sang Muse không xác định (hết thời gian chờ xác nhận dù nút Stop vẫn treo — kết nối Noise/proxy có thể đã gián đoạn). Hãy kiểm tra thread trên Muse trước khi gửi lại để tránh gửi trùng.",
            ),
          );
        } else {
          finishErr(
            new Error(
              "Trạng thái gửi tin nhắn sang Muse không xác định (hết thời gian chờ xác nhận). Hãy kiểm tra thread trên Muse trước khi gửi lại để tránh gửi trùng.",
            ),
          );
        }
      } catch {
        this.needsReloadBeforeNextTurn = true;
        if (!done) {
          finishErr(
            new Error(
              "Trạng thái gửi tin nhắn sang Muse không xác định (hết thời gian chờ xác nhận). Hãy kiểm tra thread trên Muse trước khi gửi lại để tránh gửi trùng.",
            ),
          );
        }
      }
    };

    const startWatchdogTimer = () => {
      if (watchdogTimer) return;
      const tickMs = Math.min(250, Math.max(40, Math.floor(this.postDispatchAckTimeoutMs / 4)));
      watchdogTimer = setInterval(() => {
        if (done || !sendInitiated || watchdogTriggered || dispatchState !== "dispatched") return;
        if (confirmedUserAck && resolvedThreadId !== null) return;
        const nowTick = Date.now();
        const wallElapsed = dispatchAt > 0 ? nowTick - dispatchAt : 0;
        const hardElapsed = initialDispatchAt > 0 ? nowTick - initialDispatchAt : 0;
        const wallExpired =
          wallElapsed >= maxPreAckWallMs || hardElapsed >= preAckHardCeilingMs;
        const stuckStopDue = isStuckStopFailFastDue(nowTick, latestSnap);
        if (!wallExpired && !stuckStopDue) {
          if (latestSnap?.hasStop) return;
          const hasActiveAssistant = Boolean(
            latestSnap?.assistantItems.some(
              (a) => !preExistingIds.has(a.id) && isActiveNewAssistant(a),
            ),
          );
          if (hasActiveAssistant) return;
        }
        const refAt = Math.max(dispatchAt, stopDisappearedAt);
        if (
          wallExpired ||
          stuckStopDue ||
          (refAt > 0 && nowTick - refAt >= this.postDispatchAckTimeoutMs)
        ) {
          void runWatchdogReconcile();
        }
      }, tickMs);
      watchdogTimer.unref?.();
    };

    const pumpMediaQueue = () => {
      while (
        mediaInFlight < MAX_MEDIA_CONCURRENCY &&
        mediaQueue.length > 0 &&
        !req.signal.aborted &&
        !settleError
      ) {
        const src = mediaQueue.shift()!;
        const remaining = MAX_TOTAL_MEDIA_BYTES_PER_TURN - mediaBytesUsed;
        if (remaining <= 0) continue;
        mediaInFlight += 1;
        const task = this.downloadMediaItem(client, src, turnReqId, remaining, req.signal)
          .then((item) => {
            if (item && !req.signal.aborted && !settleError) {
              mediaBytesUsed += item.bytes ?? 0;
              ingestedMediaSrcs.add(src);
              cb.onMedia?.(item);
            } else if (item && (req.signal.aborted || settleError)) {
              try {
                fs.unlinkSync(item.tempPath);
              } catch {}
            }
          })
          .finally(() => {
            mediaInFlight = Math.max(0, mediaInFlight - 1);
            pumpMediaQueue();
          });
        mediaTasks.push(task);
      }
    };

    const evaluateSnapshot = (snap: MuseDomSnapshot, allowSettle: boolean) => {
      if (done) return;
      latestSnap = snap;
      const now = Date.now();

      const routeStatus = validateSnapshotRoute(snap);
      if (routeStatus !== "ok") {
        handleInvalidRoute(routeStatus);
        return;
      }

      const userItems = Array.isArray(snap.userItems) ? snap.userItems : [];
      // Absorb late-hydrated history & sidebar baseline while still before first send dispatch (H5)
      if (!sendInitiated) {
        if (previousTurnAnchor && !preSendReconcilePromise && this.onLateAssistantBubbles) {
          const check = selectLateAssistantItems(previousTurnAnchor, snap);
          if (
            check.matchedAnchor &&
            !check.hasForeignUser &&
            (check.assistants.length > 0 || check.newMediaSrcs.length > 0)
          ) {
            preSendReconcilePromise = reconcilePreviousAnchorFromSnapshot(snap, false).finally(() => {
              preSendReconcilePromise = null;
            });
          }
        }
        recordBaselineFromSnapshot(snap);
        syncBaselineGoals(snap);
        if (snap.sidebarRows && snap.sidebarRows.length > 0) {
          baselineSidebar = {
            rows: snap.sidebarRows,
            switcherUnread: Boolean(snap.switcherUnread),
          };
        }
        return;
      }

      if (baselineSidebar && snap.sidebarRows && snap.sidebarRows.length > 0) {
        const sidebarEvents = detectSidebarIntrusion(
          baselineSidebar,
          { rows: snap.sidebarRows, switcherUnread: Boolean(snap.switcherUnread) },
          {
            isCreatingNewThread: !req.threadId,
            pendingNewThreadExpired:
              dispatchAt > 0 && Date.now() - dispatchAt > PENDING_NEW_THREAD_GRACE_MS,
            isIdle: false,
            seenEventKeys: seenSidebarKeys,
          },
        );
        for (const sev of sidebarEvents) {
          this.onForeignActivity?.(sev);
        }
      }

      const {
        newUsers,
        newAssistants: classifiedAssistants,
        hasVisibleStableAnchor,
      } = classifySnapshot(snap);
      const anchorLost = Boolean(req.threadId) && hadStableBaseline && !hasVisibleStableAnchor;
      const hasAnyNewAssistant = classifiedAssistants.some(isActiveNewAssistant);
      const mcpActNow = cb.getMcpActivity?.();
      const hasMcpActNow = Boolean(
        mcpActNow && (mcpActNow.inFlight > 0 || mcpActNow.lastFinishedAt > 0),
      );
      // Reconcile identity & report any foreign user BEFORE deliveryError early returns (H2).
      reconcileUsersAndDetectForeign(newUsers, { anchorLost });
      if (done) return;
      if (newUsers.length > 0 && sendInitiated && !done) {
        const failedSelf = newUsers.find(
          (u) =>
            Boolean(u.deliveryError) &&
            (u.id === sentUserMsgId ||
              (dispatchState !== "acked" &&
                (matchesExpectedPrompt(u.textPreview, expectedPromptNorm) ||
                  newUsers.length === 1))),
        );
        if (
          failedSelf &&
          !snap.hasStop &&
          !hasAnyNewAssistant &&
          !(dispatchState === "acked" && hasMcpActNow)
        ) {
          confirmedUserAck = false;
          confirmedMsgId = null;
          confirmedOnThreadId = null;
          sentAckKey = "";
          dispatchState = "delivery_unknown";
          watchdogTriggered = true;
          this.needsReloadBeforeNextTurn = true;
          if (resolvedThreadId && sentUserMsgId) {
            cb.onUserMessageAck?.({
              threadId: resolvedThreadId,
              messageId: sentUserMsgId,
              vmId: "chrome-cdp",
              confirmed: false,
            });
          }
          finishErr(new Error(formatDeliveryErrorMessage(failedSelf.deliveryError!)));
          return;
        }
        if (dispatchState === "acked" && sentUserMsgId && !hasAnyNewAssistant && !hasMcpActNow) {
          const selfBubble = newUsers.find((u) => u.id === sentUserMsgId);
          if (selfBubble?.busy === true) {
            dispatchState = "dispatched";
            confirmedUserAck = false;
            confirmedMsgId = null;
            confirmedOnThreadId = null;
            sentAckKey = resolvedThreadId ? `${resolvedThreadId}:${sentUserMsgId}:u` : "";
            if (resolvedThreadId) {
              cb.onUserMessageAck?.({
                threadId: resolvedThreadId,
                messageId: sentUserMsgId,
                vmId: "chrome-cdp",
                confirmed: false,
              });
            }
          }
        }
      }
      syncAckEmission();

      if (snap.hasStop) {
        sawStop = true;
        stopDisappearedAt = 0;
      } else if (sawStop && stopDisappearedAt === 0) {
        stopDisappearedAt = now;
      }

      // H7/H8/R2-H3: Watchdog also fires from snapshot ticks if threshold or wall ceiling elapsed
      const wallElapsedSnap = dispatchAt > 0 ? now - dispatchAt : 0;
      const hardElapsedSnap = initialDispatchAt > 0 ? now - initialDispatchAt : 0;
      const wallExpiredSnap =
        wallElapsedSnap >= maxPreAckWallMs || hardElapsedSnap >= preAckHardCeilingMs;
      const stuckStopDueSnap = isStuckStopFailFastDue(now, snap);
      if (
        sendInitiated &&
        dispatchState === "dispatched" &&
        !(confirmedUserAck && resolvedThreadId !== null) &&
        !watchdogTriggered &&
        (wallExpiredSnap ||
          stuckStopDueSnap ||
          (!snap.hasStop &&
            !hasAnyNewAssistant &&
            Math.max(dispatchAt, stopDisappearedAt) > 0 &&
            now - Math.max(dispatchAt, stopDisappearedAt) >= this.postDispatchAckTimeoutMs))
      ) {
        void runWatchdogReconcile();
        return;
      }

      // Strict pre-ACK gate (H5): do not emit deltas, fetch media, track bg tasks, or settle before user message ACK
      if (sentUserMsgId === null) {
        return;
      }

      const sentUserItem = userItems.find((u) => u.id === sentUserMsgId);
      if (sentUserItem && typeof sentUserItem.domIndex === "number") {
        lastKnownSentUserDomIndex = sentUserItem.domIndex;
      }
      const sentUserDomIndex = lastKnownSentUserDomIndex;
      const newAssistants = classifiedAssistants.filter(
        (a) =>
          (sentUserDomIndex === null || typeof a.domIndex !== "number" || a.domIndex > sentUserDomIndex) &&
          !(excludedPrevMuseTurnId && a.turnId === excludedPrevMuseTurnId),
      );
      const combined = newAssistants
        .map((a) => a.markdown.trim())
        .filter(Boolean)
        .join("\n\n");
      const hasCurrentAssistant = newAssistants.some(
        (a) => a.markdown.trim().length > 0 || a.imageSrcs.length > 0,
      );
      if (hasCurrentAssistant && firstAssistantSeenAt === 0) {
        firstAssistantSeenAt = now;
      }

      for (const a of newAssistants) {
        for (const src of a.imageSrcs) {
          if (
            !discoveredMediaSrcs.has(src) &&
            discoveredMediaSrcs.size < MAX_MEDIA_PER_TURN &&
            isAllowedMediaSrc(src)
          ) {
            discoveredMediaSrcs.add(src);
            mediaQueue.push(src);
          }
        }
      }
      if (mediaQueue.length > 0) pumpMediaQueue();

      const anyBgTaskBusy = newAssistants.some(
        (a) => a.isBgTask && (a.bgTaskState === "working" || a.busy),
      );
      const newActiveGoalKeys = (snap.activeGoalKeys ?? []).filter(
        (k) => !baselineGoalKeys.has(k),
      );
      const anyGoalBusy = newActiveGoalKeys.length > 0;
      const anyBannerBusy = Boolean(snap.hasBrowserBanner) && !baselineHasBrowserBanner;
      const anyAsyncWorkBusy = anyBgTaskBusy || anyGoalBusy || anyBannerBusy;
      if (anyAsyncWorkBusy) {
        if (anyBgTaskBusy) sawBgTaskWorking = true;
        if (anyGoalBusy || anyBannerBusy) sawGoalOrBannerWork = true;
        if (goalWorkStartedAt === 0) goalWorkStartedAt = now;
        bgTaskFinishedAt = 0;
      } else {
        const finishedTasks = newAssistants.filter(
          (a) =>
            a.isBgTask &&
            !a.busy &&
            (a.bgTaskState === "terminal" || (a.bgTaskState === undefined && sawBgTaskWorking)),
        );
        const newlyTerminal = finishedTasks.some((a) => !terminalBgTaskIds.has(a.id));
        if (
          newlyTerminal ||
          ((sawBgTaskWorking || sawGoalOrBannerWork) && bgTaskFinishedAt === 0)
        ) {
          for (const t of finishedTasks) terminalBgTaskIds.add(t.id);
          bgTaskFinishedAt = now;
          postBgReplyBaseline.clear();
          for (const a of newAssistants) {
            if (!a.isBgTask) {
              postBgReplyBaseline.set(a.id, `${a.markdown.length}:${a.imageSrcs.length}`);
            }
          }
        }
      }
      const lastBgIdx = newAssistants.reduce((acc, a, i) => (a.isBgTask ? i : acc), -1);
      const hasPostBgReply =
        bgTaskFinishedAt > 0 &&
        ((lastBgIdx >= 0 &&
          newAssistants.slice(lastBgIdx + 1).some((a) => {
            if (a.isBgTask) return false;
            if (a.markdown.trim().length === 0 && a.imageSrcs.length === 0) return false;
            const prevSig = postBgReplyBaseline.get(a.id);
            return prevSig === undefined || prevSig !== `${a.markdown.length}:${a.imageSrcs.length}`;
          })) ||
          (lastBgIdx < 0 &&
            sawGoalOrBannerWork &&
            newAssistants.some((a) => {
              if (a.isBgTask) return false;
              if (a.markdown.trim().length === 0 && a.imageSrcs.length === 0) return false;
              const prevSig = postBgReplyBaseline.get(a.id);
              return prevSig === undefined || prevSig !== `${a.markdown.length}:${a.imageSrcs.length}`;
            })));

      const anyBusy = newUsers.some((u) => u.busy) || newAssistants.some((a) => a.busy);
      const anyStreaming = newAssistants.some((a) => a.streaming);
      const activePendingApproval =
        snap.pendingApproval &&
        !(
          snap.pendingApproval.isBackgroundSurface &&
          baselineBackgroundApprovalKeys.has(snap.pendingApproval.key)
        )
          ? snap.pendingApproval
          : null;

      if (activePendingApproval) {
        activeApprovalKey = activePendingApproval.key;
        if (!notifiedApprovalKeys.has(activePendingApproval.key)) {
          notifiedApprovalKeys.add(activePendingApproval.key);
          cb.onApprovalNeeded?.(activePendingApproval);
        }
      } else if (activeApprovalKey !== null) {
        activeApprovalKey = null;
        cb.onApprovalNeeded?.(null);
      }

      const sig = JSON.stringify({
        p: snap.path,
        hs: snap.hasStop,
        u: newUsers.map((u) => [u.id, u.busy]),
        a: newAssistants.map((a) => [a.id, a.busy, a.streaming, a.bgTaskState ?? null, a.imageSrcs.length]),
        ag: newActiveGoalKeys,
        agp: snap.activeGoalProgressSig ?? "",
        bb: anyBannerBusy,
        ap: activePendingApproval?.key ?? "",
        ch: sha256Short(combined),
      });
      if (sig !== lastSig) {
        lastSig = sig;
        lastMutationAt = now;
      }

      const mcpActivity = cb.getMcpActivity?.() ?? { inFlight: 0, lastFinishedAt: 0 };
      if (mcpActivity.inFlight > 0) {
        lastMcpActiveAt = now;
      }
      const effectiveMcpLastAt =
        mcpActivity.lastFinishedAt > 0 ? Math.min(mcpActivity.lastFinishedAt, now) : 0;
      const lastActivityAt = Math.max(lastMutationAt, lastMcpActiveAt, effectiveMcpLastAt);
      if (
        !activePendingApproval &&
        anyBgTaskBusy &&
        !hasCurrentAssistant &&
        mcpActivity.inFlight === 0 &&
        now - lastActivityAt >= this.bgTaskMaxWaitMs
      ) {
        finishErr(new Error("Tác vụ nền của Muse (browser-task) chạy quá lâu không phản hồi."));
        return;
      }
      if (
        !activePendingApproval &&
        (anyGoalBusy || anyBannerBusy) &&
        !hasCurrentAssistant &&
        mcpActivity.inFlight === 0 &&
        ((this.goalActivityMaxWaitMs > 0 && now - lastActivityAt >= this.goalActivityMaxWaitMs) ||
          (this.goalActivityHardCapMs > 0 &&
            goalWorkStartedAt > 0 &&
            now - goalWorkStartedAt >= this.goalActivityHardCapMs))
      ) {
        finishErr(new Error("Tác vụ nền của Muse chạy quá lâu không phản hồi."));
        return;
      }

      const statusText = activePendingApproval
        ? formatMuseApprovalStatusText(activePendingApproval)
        : mcpActivity.inFlight > 0
          ? "Đang gọi công cụ K Studio..."
          : anyAsyncWorkBusy
            ? "Muse đang chạy tác vụ nền..."
            : snap.connStatus || "";
      const statusMeta: { kind: "info" | "approval_needed"; approvalKey?: string } =
        activePendingApproval
          ? { kind: "approval_needed", approvalKey: activePendingApproval.key }
          : { kind: "info" };
      const statusKey = `${statusMeta.kind}:${statusMeta.approvalKey ?? ""}:${statusText}`;
      if (statusKey !== lastStatusKey) {
        const hadPrevious = lastStatusKey !== "";
        lastStatusKey = statusKey;
        if (statusText || hadPrevious) {
          cb.onStatus?.(statusText, statusMeta);
        }
      }

      const mcpSettled =
        mcpActivity.inFlight === 0 &&
        (mcpActivity.lastFinishedAt === 0 || now - mcpActivity.lastFinishedAt >= this.mcpPostToolCooldownMs);

      const idleGoalFallback =
        anyAsyncWorkBusy &&
        hasCurrentAssistant &&
        mcpActivity.inFlight === 0 &&
        this.goalActivityMaxWaitMs > 0 &&
        now - lastActivityAt >= this.goalActivityMaxWaitMs;
      const hardCapGoalFallback =
        anyAsyncWorkBusy &&
        hasCurrentAssistant &&
        mcpActivity.inFlight === 0 &&
        this.goalActivityHardCapMs > 0 &&
        goalWorkStartedAt > 0 &&
        now - goalWorkStartedAt >= this.goalActivityHardCapMs;
      const goalFallbackAllowed =
        !activePendingApproval &&
        (idleGoalFallback || hardCapGoalFallback) &&
        !snap.hasStop &&
        !anyBusy &&
        !anyStreaming &&
        mcpSettled;

      const bgTaskSettled =
        !anyAsyncWorkBusy &&
        (bgTaskFinishedAt === 0 ||
          hasPostBgReply ||
          now - bgTaskFinishedAt >= this.bgTaskPostCooldownMs);

      const sawTerminalBgTaskAfterCooldown =
        terminalBgTaskIds.size > 0 &&
        !anyAsyncWorkBusy &&
        bgTaskFinishedAt > 0 &&
        now - bgTaskFinishedAt >= this.bgTaskPostCooldownMs;

      const discoveryGraceRequired =
        this.bgTaskDiscoveryGraceMs > 0 &&
        snap.statusPanelOpen === false &&
        !sawBgTaskWorking &&
        !sawGoalOrBannerWork &&
        terminalBgTaskIds.size === 0 &&
        firstAssistantSeenAt > 0;
      const discoveryGraceSatisfied =
        !discoveryGraceRequired || now - firstAssistantSeenAt >= this.bgTaskDiscoveryGraceMs;

      const readyToSettle =
        allowSettle &&
        !activePendingApproval &&
        resolvedThreadId !== null &&
        (hasCurrentAssistant ||
          sawTerminalBgTaskAfterCooldown ||
          (sawStop && confirmedUserAck && stopDisappearedAt > 0 && now - stopDisappearedAt >= this.promotionGraceMs)) &&
        !snap.hasStop &&
        !anyBusy &&
        !anyStreaming &&
        mcpSettled &&
        discoveryGraceSatisfied &&
        (bgTaskSettled || goalFallbackAllowed) &&
        (now - lastMutationAt >= this.settleQuietMs || hardCapGoalFallback);

      const streamAssistants: typeof newAssistants = [];
      for (const a of newAssistants) {
        streamAssistants.push(a);
        if (a.busy || a.streaming) break;
      }
      const streamCombined = readyToSettle
        ? combined
        : streamAssistants
            .map((a) => a.markdown.trim())
            .filter(Boolean)
            .join("\n\n");
      const deltaRes = computeStableDelta(emittedText, streamCombined, readyToSettle);
      if (deltaRes.delta) {
        emittedText = deltaRes.nextEmitted;
        cb.onDelta?.(deltaRes.delta);
      }
      finalText = combined || emittedText;

      if (readyToSettle) {
        if (goalFallbackAllowed && anyAsyncWorkBusy) {
          unfinishedBgWork = true;
        }
        finishOk();
      }
    };

    const onAbort = () => {
      const abortErr = new Error("Muse Chrome turn aborted.");
      abortErr.name = "AbortError";
      if (sendInitiated) {
        stopPromise = this.clickStopAndWait(client);
        void stopPromise.finally(() => finishErr(abortErr));
      } else {
        finishErr(abortErr);
      }
    };

    try {
      const rawInit = await client.evaluate<unknown>(
        buildBridgeInstallScript(DOM_BINDING_NAME, bridgeToken),
      );
      const initialSnap = parseAndValidateDomSnapshot(rawInit, bridgeToken, false);
      if (initialSnap) {
        await reconcilePreviousAnchorFromSnapshot(initialSnap, true);
        preExistingIds = new Set();
        baselineStableOrder.clear();
        hadStableBaseline = false;
        recordBaselineFromSnapshot(initialSnap);
        syncBaselineGoals(initialSnap);
        if (initialSnap.sidebarRows && initialSnap.sidebarRows.length > 0) {
          baselineSidebar = {
            rows: initialSnap.sidebarRows,
            switcherUnread: Boolean(initialSnap.switcherUnread),
          };
        }
      }

      if (this.presenceHeartbeatMs > 0) {
        presenceHeartbeat = setInterval(() => {
          if (done || !client.isConnected()) return;
          void this.dispatchPresenceNudge(client);
        }, this.presenceHeartbeatMs);
        presenceHeartbeat.unref?.();
      }

      unsubBinding = client.onEvent("Runtime.bindingCalled", (params) => {
        if (params.name !== DOM_BINDING_NAME || typeof params.payload !== "string") return;
        let valid: MuseDomSnapshot | null = null;
        try {
          const parsed = JSON.parse(params.payload);
          valid = parseAndValidateDomSnapshot(parsed, bridgeToken, true);
        } catch {
          return;
        }
        if (!valid) return;
        try {
          evaluateSnapshot(valid, true);
        } catch (err) {
          console.warn("[muse-chrome] turn snapshot handler error:", sanitizeIdleWatchReason(err));
        }
      });

      unsubNav = client.onEvent("Page.frameNavigated", (params) => {
        const frame = params.frame as { parentId?: string; url?: string } | undefined;
        if (!frame || frame.parentId) return;
        const url = frame.url ?? "";
        if (isAuthCheckpointUrl(url) || !isAllowedMuseUrl(url)) {
          finishErr(new MuseChromeCheckpointError());
          return;
        }
        try {
          const pathname = new URL(url).pathname;
          if (pathname === "/" && (resolvedThreadId || sentUserMsgId || sendInitiated)) {
            finishErr(
              sendInitiated || sentUserMsgId
                ? new Error("Muse thread bị chuyển về Main Chat sau khi đã gửi tin nhắn; dừng để tránh gửi trùng.")
                : new MuseThreadNotFoundError("Muse thread bị chuyển về Main Chat trước khi gửi."),
            );
            return;
          }
          const tid = parseThreadIdFromPath(pathname);
          if (tid && resolvedThreadId !== null && tid !== resolvedThreadId) {
            finishErr(new Error("Tab Chrome GUI đã chuyển sang thread khác trong khi đang gửi/chờ phản hồi."));
            return;
          }
          if (tid && !resolvedThreadId) {
            resolvedThreadId = tid;
            cb.onThread?.(tid, "chrome-cdp");
          }
        } catch {}
      });

      req.signal.addEventListener("abort", onAbort, { once: true });

      if (req.attachments && req.attachments.length > 0) {
        await this.uploadAttachments(client, req.attachments, turnAbort.signal, req.threadId ?? null);
      }

      const pendingPreSendReconcile = preSendReconcilePromise as Promise<void> | null;
      if (pendingPreSendReconcile) {
        await pendingPreSendReconcile.catch(() => {});
      }
      if (previousTurnAnchor) {
        req.signal.throwIfAborted();
        const rawPreSend = await client
          .evaluate<unknown>(
            "window.__kstudio_muse_snapshot ? window.__kstudio_muse_snapshot() : null",
          )
          .catch(() => null);
        const freshPreSend = parseAndValidateDomSnapshot(rawPreSend, bridgeToken, false);
        if (freshPreSend) {
          const preRoute = validateSnapshotRoute(freshPreSend);
          if (preRoute !== "ok") {
            handleInvalidRoute(preRoute);
            throw settleError ?? new Error("Route changed before sending Muse turn.");
          }
          await reconcilePreviousAnchorFromSnapshot(freshPreSend, true);
          recordBaselineFromSnapshot(freshPreSend);
          syncBaselineGoals(freshPreSend);
          if (freshPreSend.sidebarRows && freshPreSend.sidebarRows.length > 0) {
            baselineSidebar = {
              rows: freshPreSend.sidebarRows,
              switcherUnread: Boolean(freshPreSend.switcherUnread),
            };
          }
        }
      }

      await this.fillAndSend(client, req.prompt, turnAbort.signal, {
        attemptNo: opts.attempt,
        expectedThreadId: req.threadId ?? null,
        expectedPromptRaw,
        expectedAttachmentNames,
        getResolvedThreadId: () => resolvedThreadId,
        isAlreadyAcked: () =>
          Boolean(
            (confirmedUserAck && resolvedThreadId !== null) ||
              dispatchState === "delivery_unknown" ||
              (sendInitiated && latestSnap?.hasStop) ||
              done,
          ),
        onStatus: cb.onStatus,
        onDispatchAttempt: (branch) => {
          const nowDisp = Date.now();
          dispatchAt = nowDisp;
          this.logDiag("dispatch", {
            attempt: opts.attempt,
            branch,
            dispatchAt: nowDisp,
            initialDispatchAt: initialDispatchAt || nowDisp,
          });
        },
        onFillExit: (info) => {
          this.logDiag("fill_exit", {
            attempt: opts.attempt,
            ...info,
          });
        },
        onBeforeClickSend: () => {
          sendInitiated = true;
          dispatchState = "dispatched";
          const nowSend = Date.now();
          dispatchAt = nowSend;
          if (initialDispatchAt === 0) {
            initialDispatchAt = nowSend;
          }
          startWatchdogTimer();
          cb.onSendStarted?.({ threadId: resolvedThreadId, vmId: "chrome-cdp" });
        },
      });

      heartbeat = setInterval(() => {
        if (done) return;
        void client
          .evaluate<unknown>(
            "window.__kstudio_muse_snapshot ? window.__kstudio_muse_snapshot() : null",
          )
          .then((raw) => {
            if (done) return;
            const valid = parseAndValidateDomSnapshot(raw, bridgeToken, false);
            if (valid) {
              evaluateSnapshot(valid, true);
            } else if (latestSnap) {
              evaluateSnapshot(latestSnap, true);
            }
          })
          .catch((err) => {
            if (!client.isConnected()) {
              finishErr(err instanceof Error ? err : new Error(String(err)));
            }
          });
      }, HEARTBEAT_MS);

      await donePromise;
      await Promise.allSettled(mediaTasks);
      req.signal.throwIfAborted();
      if (settleError) throw settleError;
      turnSucceeded = true;
      let anchorCandidate: MuseTurnAnchorCandidate | null = null;
      if (resolvedThreadId && latestSnap) {
        const finalClassified = classifySnapshot(latestSnap);
        const finalNewAssistants = finalClassified.newAssistants.filter(
          (a) =>
            (lastKnownSentUserDomIndex === null ||
              typeof a.domIndex !== "number" ||
              a.domIndex > lastKnownSentUserDomIndex) &&
            !(excludedPrevMuseTurnId && a.turnId === excludedPrevMuseTurnId),
        );
        const settledContentAssistants = finalNewAssistants.filter(
          (a) => !a.isBgTask && a.markdown.trim().length > 0,
        );
        const assistantFingerprints: Record<string, string> = {};
        const syncedAssistantIds: string[] = [];
        for (const a of settledContentAssistants) {
          syncedAssistantIds.push(a.id);
          assistantFingerprints[a.id] = hashAssistantMarkdown(a.markdown);
        }
        const museTurnId =
          settledContentAssistants.find((a) => Boolean(a.turnId))?.turnId ??
          finalNewAssistants.find((a) => Boolean(a.turnId))?.turnId ??
          null;
        anchorCandidate = {
          threadId: resolvedThreadId,
          sentUserMsgId,
          museTurnId,
          syncedAssistantIds,
          assistantFingerprints,
          syncedMediaKeys: Array.from(ingestedMediaSrcs),
          syncedMediaBytes: mediaBytesUsed,
        };
      }
      return {
        threadId: resolvedThreadId,
        text: finalText,
        anchorCandidate,
        unfinishedBgWork,
      };
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      if (presenceHeartbeat) {
        clearInterval(presenceHeartbeat);
        presenceHeartbeat = null;
      }
      if (watchdogTimer) {
        clearInterval(watchdogTimer);
        watchdogTimer = null;
      }
      unsubBinding?.();
      unsubNav?.();
      req.signal.removeEventListener("abort", onAbort);
      req.signal.removeEventListener("abort", forwardAbort);
      const pendingStop = stopPromise as Promise<void> | null;
      if (pendingStop) {
        await pendingStop.catch(() => {});
      }
      if (!sendInitiated && req.signal.aborted) {
        await this.clearUnsentDraft(client, {
          expectedThreadId: req.threadId ?? null,
          expectedPromptRaw,
          expectedAttachmentNames,
        });
      }
      await Promise.allSettled(mediaTasks);
      await client
        .evaluate(
          `if (typeof window.__kstudio_muse_bridge_cleanup === 'function') window.__kstudio_muse_bridge_cleanup();${turnSucceeded ? " window.__kstudio_last_activity_at = Date.now();" : ""}`,
        )
        .catch(() => {});
      await client.send("Runtime.removeBinding", { name: DOM_BINDING_NAME }).catch(() => {});
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.hasEstablishedFreshPage = false;
    this.lifecycleGen += 1;
    this.quotaEpoch += 1;
    this.abortIdleSync("Transport closed");
    this.settledAnchors.clear();
    this.idleSyncRetryCounts.clear();
    this.cachedSubscriptionActionId = null;
    this.quotaInFlight = null;
    await this.abortActiveBrowserQuotaBestEffort();
    if (!this.idleWatchActive && this.client && !this.client.isConnected()) {
      void this.client.close().catch(() => {});
    }
    await this.stopIdleWatch().catch(() => {});
    await this.withClientLock(async () => {
      const old = this.client;
      this.client = null;
      this.cachedSubscriptionActionId = null;
      this.quotaInFlight = null;
      if (old) {
        await old.close().catch(() => {});
      }
    });
    if (this.stageDir && !this.explicitStageDir) {
      try {
        fs.rmSync(this.stageDir, { recursive: true, force: true });
      } catch {
        // best effort cleanup
      }
      this.stageDir = null;
    }
  }
}
