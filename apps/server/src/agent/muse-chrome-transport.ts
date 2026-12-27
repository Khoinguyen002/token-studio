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
  type MuseTransport,
  type MuseTurnTransportCallbacks,
} from "./muse.js";

const MUSE_ORIGIN = "https://muse.ai";
const DOM_BINDING_NAME = "__kstudio_dom_event";
const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const MAX_MEDIA_PER_TURN = 8;
const MAX_MEDIA_CONCURRENCY = 2;
const MAX_TOTAL_MEDIA_BYTES_PER_TURN = 50 * 1024 * 1024;
const MAX_INBOUND_UPLOAD_BYTES = 25 * 1024 * 1024;
const DEFAULT_SETTLE_QUIET_MS = 900;
const DEFAULT_MCP_COOLDOWN_MS = 2_000;
const DEFAULT_PROMOTION_GRACE_MS = 4_000;
const DEFAULT_NAV_TIMEOUT_MS = 15_000;
const DEFAULT_COMPOSE_TIMEOUT_MS = 8_000;
const DEFAULT_SEND_TIMEOUT_MS = 4_000;
const DEFAULT_STOP_WAIT_MS = 4_000;
const HEARTBEAT_MS = 500;
const BRIDGE_THROTTLE_MS = 30;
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

export interface MuseChromeForeignActivityEvent {
  kind: "foreign_message" | "unread_indicator";
  threadId?: string | null;
  messageId?: string | null;
}

export interface ChromeCdpMuseTransportOptions {
  cdpUrl: string;
  accountId: string;
  stageDir?: string;
  onForeignActivity?: (info: MuseChromeForeignActivityEvent) => void;
  settleQuietMs?: number;
  mcpPostToolCooldownMs?: number;
  promotionGraceMs?: number;
  clientFactory?: (cdpUrl: string) => CdpClient;
}

interface DomUserItem {
  id: string;
  busy: boolean;
  textPreview?: string;
}

interface DomAssistantItem {
  id: string;
  turnId: string | null;
  busy: boolean;
  streaming: boolean;
  markdown: string;
  imageSrcs: string[];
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
  userItems: DomUserItem[];
  assistantItems: DomAssistantItem[];
}

function isAuthCheckpointUrl(url: string): boolean {
  return isCheckpointUrl(url) || AUTH_META_LOGIN_RE.test(url);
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
    userItems.push({
      id: u.id,
      busy: Boolean(u.busy),
      ...(typeof u.textPreview === "string" ? { textPreview: u.textPreview.slice(0, 200) } : {}),
    });
  }
  const assistantItems: DomAssistantItem[] = [];
  for (const item of o.assistantItems) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    if (typeof a.id !== "string") continue;
    assistantItems.push({
      id: a.id,
      turnId: typeof a.turnId === "string" ? a.turnId : null,
      busy: Boolean(a.busy),
      streaming: Boolean(a.streaming),
      markdown: typeof a.markdown === "string" ? a.markdown : "",
      imageSrcs: Array.isArray(a.imageSrcs)
        ? a.imageSrcs.filter((s): s is string => typeof s === "string")
        : [],
    });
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
    userItems,
    assistantItems,
  };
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

    const extractLangFromHeader = (node) => {
      if (!node || node.nodeType !== 1) return "";
      const txt = (node.textContent || "").trim();
      if (!txt || txt.length > 24) return "";
      if (/^[a-z0-9_+#.-]+$/i.test(txt)) return txt.toLowerCase();
      return "";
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

    const serializeCodeBlock = (preEl) => {
      const codeEl = preEl.querySelector("code") || preEl;
      const lineEls = codeEl.querySelectorAll(".chl-line");
      let codeText = "";
      if (lineEls.length > 0) {
        codeText = Array.from(lineEls)
          .map((l) => {
            const t = (l.textContent || "").replace(/\\r\\n/g, "\\n");
            return t.endsWith("\\n") ? t : t + "\\n";
          })
          .join("");
      } else {
        codeText = (codeEl.textContent || "").replace(/\\r\\n/g, "\\n");
      }
      codeText = codeText.replace(/\\n$/, "");
      let lang = "";
      const codeCls = (codeEl.className || "").toString();
      const langMatch = codeCls.match(/language-([a-z0-9_+#.-]+)/i);
      if (langMatch) {
        lang = langMatch[1].toLowerCase();
      } else {
        const prev = preEl.previousElementSibling;
        lang = extractLangFromHeader(prev);
        if (!lang && preEl.parentElement && preEl.parentElement.previousElementSibling) {
          lang = extractLangFromHeader(preEl.parentElement.previousElementSibling);
        }
      }
      const fence = computeFence(codeText);
      return fence + lang + "\\n" + codeText + "\\n" + fence;
    };

    const isCodeWrapper = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const pre = el.querySelector(":scope > pre");
      if (!pre) return false;
      const nonPreChildren = Array.from(el.children).filter((c) => c !== pre);
      return nonPreChildren.every((c) => {
        if (c.hasAttribute("data-copy-exclude")) return true;
        const t = (c.textContent || "").replace(/\\bcopy\\b/gi, "").trim();
        return t.length <= 24 && /^[a-z0-9_+#.-]*$/i.test(t);
      });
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
      if (tag === "pre") return "\\n\\n" + serializeCodeBlock(node) + "\\n\\n";
      if (isCodeWrapper(node)) {
        const pre = node.querySelector(":scope > pre");
        return "\\n\\n" + serializeCodeBlock(pre) + "\\n\\n";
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
          const sub = Array.from(li.childNodes).map((c) => {
            const ct = c.nodeType === 1 ? c.tagName.toLowerCase() : "";
            if (ct === "ul" || ct === "ol") return "\\n" + serializeBlocks(c, listIndent + "  ").trimEnd();
            if (ct === "pre" || (c.nodeType === 1 && isCodeWrapper(c))) return serializeBlocks(c, listIndent);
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
      if (node.nextElementSibling && (node.nextElementSibling.tagName.toLowerCase() === "pre" || isCodeWrapper(node.nextElementSibling))) {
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

    const isItemBusy = (el) => {
      if (el.getAttribute("aria-busy") === "true") return true;
      return Array.from(el.querySelectorAll("[aria-busy]")).some((n) => n.getAttribute("aria-busy") === "true");
    };

    const extractUserPreview = (el) => {
      try {
        const clone = el.cloneNode(true);
        if (clone && typeof clone.querySelectorAll === "function") {
          clone.querySelectorAll("[data-copy-exclude]").forEach((n) => n.remove());
        }
        return (clone?.textContent || el.textContent || "")
          .replace(/^\\s*you:\\s*/i, "")
          .replace(/\\s+/g, " ")
          .trim()
          .slice(0, 160);
      } catch {
        return (el.textContent || "").replace(/^\\s*you:\\s*/i, "").replace(/\\s+/g, " ").trim().slice(0, 160);
      }
    };

    const isItemStreaming = (el) => el.querySelectorAll('[data-hatch-markdown-streaming="true"]').length > 0;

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
          userItems.push({ id, busy: isItemBusy(el), textPreview: extractUserPreview(el) });
        } else if (role === "assistant") {
          assistantItems.push({
            id,
            turnId: el.getAttribute("data-message-turn-id") || null,
            busy: isItemBusy(el),
            streaming: isItemStreaming(el),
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

function computeStableDelta(
  emitted: string,
  full: string,
  isSettled: boolean,
): { nextEmitted: string; delta: string } {
  if (!full || full === emitted) return { nextEmitted: emitted, delta: "" };
  if (!full.startsWith(emitted)) {
    if (!isSettled) return { nextEmitted: emitted, delta: "" };
    if (emitted.length === 0) return { nextEmitted: full, delta: full };
    let lcp = 0;
    const minLen = Math.min(emitted.length, full.length);
    while (lcp < minLen && emitted.charCodeAt(lcp) === full.charCodeAt(lcp)) lcp += 1;
    const tail = full.slice(lcp);
    if (!tail.trim()) return { nextEmitted: emitted, delta: "" };
    return { nextEmitted: full, delta: `\n\n${tail}` };
  }
  let target = full;
  if (!isSettled) {
    const tailMatch = target.match(/([*`\[~\\]{1,4})$/);
    if (tailMatch?.[1] && target.length - tailMatch[1].length >= emitted.length) {
      target = target.slice(0, target.length - tailMatch[1].length);
    }
  }
  if (target.length <= emitted.length) return { nextEmitted: emitted, delta: "" };
  return { nextEmitted: target, delta: target.slice(emitted.length) };
}

function sha256Short(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

export class ChromeCdpMuseTransport implements MuseTransport {
  readonly cdpUrl: string;
  readonly accountId: string;
  private readonly explicitStageDir?: string;
  private stageDir: string | null = null;
  private readonly onForeignActivity?: (info: MuseChromeForeignActivityEvent) => void;
  private readonly settleQuietMs: number;
  private readonly mcpPostToolCooldownMs: number;
  private readonly promotionGraceMs: number;
  private readonly clientFactory: (cdpUrl: string) => CdpClient;
  private client: CdpClient | null = null;

  constructor(opts: ChromeCdpMuseTransportOptions) {
    this.cdpUrl = validateMuseCdpUrl(opts.cdpUrl);
    this.accountId = opts.accountId;
    this.explicitStageDir = opts.stageDir;
    this.onForeignActivity = opts.onForeignActivity;
    this.settleQuietMs = opts.settleQuietMs ?? DEFAULT_SETTLE_QUIET_MS;
    this.mcpPostToolCooldownMs = opts.mcpPostToolCooldownMs ?? DEFAULT_MCP_COOLDOWN_MS;
    this.promotionGraceMs = opts.promotionGraceMs ?? DEFAULT_PROMOTION_GRACE_MS;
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

  private async ensureClient(): Promise<CdpClient> {
    if (!this.client) {
      this.client = this.clientFactory(this.cdpUrl);
    }
    if (!this.client.isConnected()) {
      await this.client.connectToMusePage({ museOrigin: MUSE_ORIGIN });
    }
    return this.client;
  }

  async reload(): Promise<void> {
    const old = this.client;
    this.client = null;
    if (old) {
      await old.close().catch(() => {});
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
  }> {
    return client.evaluate(`(() => ({
      url: location.href,
      path: location.pathname || "/",
      hasLogin: Array.from(document.querySelectorAll("button, a")).some((el) => {
        const t = (el.textContent || "").trim();
        return /^(log in|sign in|create an account)$/i.test(t) || /log in or create an account/i.test(t);
      }),
      shellReady: Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.shellReady)})),
      hasTextarea: Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)})),
      hasComposeBtn: Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.newSideChatBtn)})),
      routeKey: document.querySelector("[data-hatch-route-key]")?.getAttribute("data-hatch-route-key") || null,
      msgCount: document.querySelectorAll(${JSON.stringify(MUSE_DOM_SELECTORS.messageItem)}).length,
      hasStop: Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.stopBtn)})),
    }))()`);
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
  ): Promise<void> {
    signal.throwIfAborted();
    const check = await this.readAuthAndRoute(client);
    if (!isAllowedMuseUrl(check.url) || isAuthCheckpointUrl(check.url) || check.hasLogin) {
      throw new MuseChromeCheckpointError();
    }

    if (threadId) {
      const targetPath = `/thread/${threadId}`;
      if (check.path === targetPath && check.hasTextarea) {
        return;
      }
      await client.send("Page.navigate", {
        url: `${MUSE_ORIGIN}/thread/${encodeURIComponent(threadId)}`,
      });
      const ready = await this.waitFor(
        async () => {
          const st = await this.readAuthAndRoute(client);
          if (!isAllowedMuseUrl(st.url) || isAuthCheckpointUrl(st.url) || st.hasLogin) {
            throw new MuseChromeCheckpointError();
          }
          if (st.shellReady && st.path === "/") {
            throw new MuseThreadNotFoundError(`Muse thread "${threadId}" redirected to main chat.`);
          }
          return st.shellReady && st.hasTextarea && st.path === targetPath;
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
      return;
    }

    const isDraftSettled = (st: Awaited<ReturnType<ChromeCdpMuseTransport["readAuthAndRoute"]>>) =>
      (st.path === "/thread/new" || st.routeKey === "draft") &&
      st.hasTextarea &&
      (st.msgCount ?? 0) === 0 &&
      !st.hasStop;

    if (isDraftSettled(check)) {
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
    if (!clickedCompose) {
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
    signal.throwIfAborted();
  }

  private async uploadAttachments(
    client: CdpClient,
    attachments: MuseInboundAttachment[],
    signal: AbortSignal,
  ): Promise<void> {
    if (attachments.length === 0) return;
    signal.throwIfAborted();
    const safety = await this.readAuthAndRoute(client);
    if (!isAllowedMuseUrl(safety.url) || isAuthCheckpointUrl(safety.url) || safety.hasLogin) {
      throw new MuseChromeCheckpointError();
    }
    if (!safety.path.startsWith("/thread/")) {
      throw new Error("Chặn đính kèm tệp ngoài side-thread Muse.");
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
      if (!location.pathname.startsWith("/thread/")) return false;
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

  private async clearUnsentDraft(client: CdpClient): Promise<void> {
    await client
      .evaluate(`(() => {
        if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return;
        const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
        if (ta) {
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
          if (setter) setter.call(ta, "");
          else ta.value = "";
          ta.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
        }
        const inp = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.fileInput)});
        if (inp) {
          inp.value = "";
          inp.dispatchEvent(new Event("change", { bubbles: true }));
        }
      })()`)
      .catch(() => {});
  }

  private async fillAndSend(
    client: CdpClient,
    prompt: string,
    signal: AbortSignal,
    onBeforeClickSend?: () => void,
  ): Promise<void> {
    signal.throwIfAborted();
    const safety = await this.readAuthAndRoute(client);
    if (!isAllowedMuseUrl(safety.url) || isAuthCheckpointUrl(safety.url) || safety.hasLogin) {
      throw new MuseChromeCheckpointError();
    }
    if (!safety.path.startsWith("/thread/")) {
      throw new Error("Chặn gửi vào Main Chat (/). Phải mở side-thread trước khi gửi.");
    }

    const filled = await client.evaluate<boolean>(`(() => {
      if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
      if (!location.pathname.startsWith("/thread/")) return false;
      const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
      if (!ta) return false;
      ta.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      if (setter) setter.call(ta, ${JSON.stringify(prompt)});
      else ta.value = ${JSON.stringify(prompt)};
      ta.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }));
      ta.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    if (!filled) {
      throw new Error("Không tìm thấy ô nhập tin nhắn Muse hợp lệ trên Chrome GUI.");
    }

    signal.throwIfAborted();
    onBeforeClickSend?.();
    const clickedSend = await this.waitFor(
      async () => {
        signal.throwIfAborted();
        return client.evaluate<boolean>(`(() => {
          if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
          if (!location.pathname.startsWith("/thread/")) return false;
          const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
          if (btn && btn instanceof HTMLButtonElement && !btn.disabled) {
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
        if (!location.pathname.startsWith("/thread/")) return false;
        const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
        return Boolean(ta && document.activeElement === ta);
      })()`);
      if (!focusedValid) {
        throw new Error("Composer không còn focus hoặc đã chuyển trang trước khi nhấn Enter.");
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
  ): Promise<{ threadId: string | null; text: string }> {
    req.signal.throwIfAborted();
    const client = await this.ensureClient();
    await this.navigateToTargetThread(client, req.threadId, req.signal);

    await client.send("Runtime.addBinding", { name: DOM_BINDING_NAME });
    const turnReqId = crypto.randomBytes(6).toString("hex");
    const bridgeToken = crypto.randomBytes(12).toString("hex");
    let resolvedThreadId: string | null = req.threadId ?? null;
    let preExistingIds = new Set<string>();
    const expectedPromptNorm = req.prompt.replace(/\s+/g, " ").trim().slice(0, 120);
    let sentUserMsgId: string | null = null;
    let sendInitiated = false;
    let sentAckKey = "";
    const reportedForeignIds = new Set<string>();
    let emittedText = "";
    let finalText = "";
    const seenMediaSrcs = new Set<string>();
    let mediaBytesUsed = 0;
    let mediaInFlight = 0;
    const mediaQueue: string[] = [];
    const mediaTasks: Promise<void>[] = [];
    let sawStop = false;
    let stopDisappearedAt = 0;
    let lastMutationAt = Date.now();
    let lastSig = "";
    let lastStatusKey = "";
    let latestSnap: MuseDomSnapshot | null = null;
    let settleError: Error | null = null;
    let done = false;
    let stopPromise: Promise<void> | null = null;
    let unsubBinding: (() => void) | null = null;
    let unsubNav: (() => void) | null = null;
    let heartbeat: NodeJS.Timeout | null = null;
    let resolveDone: (() => void) | null = null;
    let rejectDone: ((err: Error) => void) | null = null;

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
      rejectDone?.(err);
    };

    const pumpMediaQueue = () => {
      while (mediaInFlight < MAX_MEDIA_CONCURRENCY && mediaQueue.length > 0 && !req.signal.aborted) {
        const src = mediaQueue.shift()!;
        const remaining = MAX_TOTAL_MEDIA_BYTES_PER_TURN - mediaBytesUsed;
        if (remaining <= 0) continue;
        mediaInFlight += 1;
        const task = this.downloadMediaItem(client, src, turnReqId, remaining, req.signal)
          .then((item) => {
            if (item && !req.signal.aborted && !done) {
              mediaBytesUsed += item.bytes ?? 0;
              cb.onMedia?.(item);
            } else if (item && (req.signal.aborted || done)) {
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

      if (!isAllowedMuseUrl(snap.url) || isAuthCheckpointUrl(snap.url) || snap.hasLogin) {
        finishErr(new MuseChromeCheckpointError());
        return;
      }
      if (snap.path === "/" && (resolvedThreadId || sentUserMsgId || sendInitiated)) {
        // NEVER throw MuseThreadNotFoundError after sendInitiated/sentUserMsgId (avoids double-send retry!)
        finishErr(
          sendInitiated || sentUserMsgId
            ? new Error("Muse thread bị chuyển về Main Chat sau khi đã gửi tin nhắn; dừng để tránh gửi trùng.")
            : new MuseThreadNotFoundError("Muse thread bị chuyển về Main Chat trước khi gửi."),
        );
        return;
      }

      const detectedTid = snap.threadId ?? parseThreadIdFromPath(snap.path);
      if (detectedTid && detectedTid !== resolvedThreadId) {
        resolvedThreadId = detectedTid;
        cb.onThread?.(detectedTid, "chrome-cdp");
      }

      const userItems = Array.isArray(snap.userItems) ? snap.userItems : [];
      const assistantItems = Array.isArray(snap.assistantItems) ? snap.assistantItems : [];
      const newUsers = userItems.filter((u) => !preExistingIds.has(u.id));
      if (newUsers.length > 0) {
        if (!sentUserMsgId) {
          sentUserMsgId = newUsers[0]!.id;
        } else if (newUsers.length === 1 && newUsers[0]!.id !== sentUserMsgId) {
          // Muse SPA replaces the temporary optimistic data-message-id in-place with the server UUID.
          const candidate = newUsers[0]!;
          const preview = candidate.textPreview;
          let matchesPrompt = false;
          if (expectedPromptNorm.length === 0 || typeof preview !== "string") {
            matchesPrompt = true;
          } else {
            const norm = preview.replace(/\s+/g, " ").trim().slice(0, 120);
            if (norm === expectedPromptNorm) {
              matchesPrompt = true;
            } else if (expectedPromptNorm.length >= 40 && norm.length >= 40) {
              const pfxExpected = expectedPromptNorm.slice(0, 40);
              const pfxNorm = norm.slice(0, 40);
              matchesPrompt = norm.startsWith(pfxExpected) || expectedPromptNorm.startsWith(pfxNorm);
            }
          }
          if (matchesPrompt) {
            sentUserMsgId = candidate.id;
          }
        }
        for (const u of newUsers) {
          if (u.id !== sentUserMsgId && !reportedForeignIds.has(u.id)) {
            reportedForeignIds.add(u.id);
            this.onForeignActivity?.({
              kind: "foreign_message",
              threadId: resolvedThreadId,
              messageId: u.id,
            });
          }
        }
      }
      if (sentUserMsgId && resolvedThreadId) {
        const ackKey = `${resolvedThreadId}:${sentUserMsgId}`;
        if (ackKey !== sentAckKey) {
          sentAckKey = ackKey;
          cb.onUserMessageAck?.({
            threadId: resolvedThreadId,
            messageId: sentUserMsgId,
            vmId: "chrome-cdp",
          });
        }
      }

      const newAssistants = assistantItems.filter((a) => !preExistingIds.has(a.id));
      const combined = newAssistants
        .map((a) => a.markdown.trim())
        .filter(Boolean)
        .join("\n\n");
      const hasCurrentAssistant = newAssistants.some(
        (a) => a.markdown.trim().length > 0 || a.imageSrcs.length > 0,
      );

      for (const a of newAssistants) {
        for (const src of a.imageSrcs) {
          if (!seenMediaSrcs.has(src) && seenMediaSrcs.size < MAX_MEDIA_PER_TURN && isAllowedMediaSrc(src)) {
            seenMediaSrcs.add(src);
            mediaQueue.push(src);
          }
        }
      }
      if (mediaQueue.length > 0) pumpMediaQueue();

      if (snap.hasStop) {
        sawStop = true;
        stopDisappearedAt = 0;
      } else if (sawStop && stopDisappearedAt === 0) {
        stopDisappearedAt = now;
      }

      const anyBusy = newUsers.some((u) => u.busy) || newAssistants.some((a) => a.busy);
      const anyStreaming = newAssistants.some((a) => a.streaming);

      const sig = JSON.stringify({
        p: snap.path,
        hs: snap.hasStop,
        u: newUsers.map((u) => [u.id, u.busy]),
        a: newAssistants.map((a) => [a.id, a.busy, a.streaming, a.imageSrcs.length]),
        ch: sha256Short(combined),
      });
      if (sig !== lastSig) {
        lastSig = sig;
        lastMutationAt = now;
      }

      const mcpActivity = cb.getMcpActivity?.() ?? { inFlight: 0, lastFinishedAt: 0 };
      const statusText =
        mcpActivity.inFlight > 0 ? "Đang gọi công cụ K Studio..." : snap.connStatus || "";
      if (statusText && statusText !== lastStatusKey) {
        lastStatusKey = statusText;
        cb.onStatus?.(statusText);
      }

      const mcpSettled =
        mcpActivity.inFlight === 0 &&
        (mcpActivity.lastFinishedAt === 0 || now - mcpActivity.lastFinishedAt >= this.mcpPostToolCooldownMs);

      const readyToSettle =
        allowSettle &&
        resolvedThreadId !== null &&
        (hasCurrentAssistant ||
          (sawStop && sentUserMsgId !== null && stopDisappearedAt > 0 && now - stopDisappearedAt >= this.promotionGraceMs)) &&
        !snap.hasStop &&
        !anyBusy &&
        !anyStreaming &&
        mcpSettled &&
        now - lastMutationAt >= this.settleQuietMs;

      const deltaRes = computeStableDelta(emittedText, combined, readyToSettle);
      if (deltaRes.delta) {
        emittedText = deltaRes.nextEmitted;
        cb.onDelta?.(deltaRes.delta);
      }
      finalText = combined || emittedText;

      if (readyToSettle) {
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
        preExistingIds = new Set([
          ...initialSnap.userItems.map((u) => u.id),
          ...initialSnap.assistantItems.map((a) => a.id),
        ]);
      }

      unsubBinding = client.onEvent("Runtime.bindingCalled", (params) => {
        if (params.name !== DOM_BINDING_NAME || typeof params.payload !== "string") return;
        try {
          const parsed = JSON.parse(params.payload);
          const valid = parseAndValidateDomSnapshot(parsed, bridgeToken, true);
          if (valid) evaluateSnapshot(valid, true);
        } catch {
          // ignore malformed payload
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
          const tid = parseThreadIdFromPath(new URL(url).pathname);
          if (tid && tid !== resolvedThreadId) {
            resolvedThreadId = tid;
            cb.onThread?.(tid, "chrome-cdp");
          }
        } catch {}
      });

      req.signal.addEventListener("abort", onAbort, { once: true });

      if (req.attachments && req.attachments.length > 0) {
        await this.uploadAttachments(client, req.attachments, req.signal);
      }

      await this.fillAndSend(client, req.prompt, req.signal, () => {
        sendInitiated = true;
        cb.onSendStarted?.({ threadId: resolvedThreadId, vmId: "chrome-cdp" });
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
      return { threadId: resolvedThreadId, text: finalText };
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      unsubBinding?.();
      unsubNav?.();
      req.signal.removeEventListener("abort", onAbort);
      const pendingStop = stopPromise as Promise<void> | null;
      if (pendingStop) {
        await pendingStop.catch(() => {});
      }
      if (!sendInitiated && req.signal.aborted) {
        await this.clearUnsentDraft(client);
      }
      await Promise.allSettled(mediaTasks);
      await client
        .evaluate(
          "if (typeof window.__kstudio_muse_bridge_cleanup === 'function') window.__kstudio_muse_bridge_cleanup();",
        )
        .catch(() => {});
      await client.send("Runtime.removeBinding", { name: DOM_BINDING_NAME }).catch(() => {});
    }
  }

  async close(): Promise<void> {
    const old = this.client;
    this.client = null;
    if (old) {
      await old.close().catch(() => {});
    }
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
