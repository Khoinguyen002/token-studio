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
const DEFAULT_BG_TASK_COOLDOWN_MS = 5_000;
const DEFAULT_BG_TASK_MAX_WAIT_MS = 180_000;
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
  bgTaskPostCooldownMs?: number;
  bgTaskMaxWaitMs?: number;
  promotionGraceMs?: number;
  clientFactory?: (cdpUrl: string) => CdpClient;
}

interface DomUserItem {
  id: string;
  busy: boolean;
  textPreview?: string;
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
    userItems.push({
      id: u.id,
      busy: Boolean(u.busy),
      ...(typeof u.textPreview === "string" ? { textPreview: u.textPreview.slice(0, 200) } : {}),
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
          userItems.push({ id, busy: isAriaBusy(el), textPreview: extractUserPreview(el), domIndex: i });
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
    if (!isSettled) return { nextEmitted: emitted, delta: "" };
    if (emitted.length === 0) return { nextEmitted: full, delta: full };
    let lcp = 0;
    const minLen = Math.min(emitted.length, full.length);
    while (lcp < minLen && emitted.charCodeAt(lcp) === full.charCodeAt(lcp)) lcp += 1;
    const emittedOpen = scanFencedCodeBlocks(emitted).find((b) => !b.closed);
    const fullFences = scanFencedCodeBlocks(full);
    const enclosing = fullFences.find((b) => lcp > b.startOffset && lcp < b.endOffset);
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

export class ChromeCdpMuseTransport implements MuseTransport {
  readonly cdpUrl: string;
  readonly accountId: string;
  private readonly explicitStageDir?: string;
  private stageDir: string | null = null;
  private readonly onForeignActivity?: (info: MuseChromeForeignActivityEvent) => void;
  private readonly settleQuietMs: number;
  private readonly mcpPostToolCooldownMs: number;
  private readonly bgTaskPostCooldownMs: number;
  private readonly bgTaskMaxWaitMs: number;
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
    this.bgTaskPostCooldownMs = opts.bgTaskPostCooldownMs ?? DEFAULT_BG_TASK_COOLDOWN_MS;
    this.bgTaskMaxWaitMs = opts.bgTaskMaxWaitMs ?? DEFAULT_BG_TASK_MAX_WAIT_MS;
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
  ): Promise<void> {
    const expectedPath = opts?.expectedThreadId ? `/thread/${opts.expectedThreadId}` : "/thread/new";
    const expectedPromptRaw = opts?.expectedPromptRaw ?? "";
    const expectedAttachmentNames = opts?.expectedAttachmentNames ?? [];
    try {
      await client.evaluate(`(() => {
        if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
        if (location.pathname !== ${JSON.stringify(expectedPath)}) return false;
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
        return true;
      })()`);
    } catch {
      console.warn("[muse-chrome] clearUnsentDraft failed");
    }
  }

  private async dispatchTrustedClick(
    client: CdpClient,
    x: number,
    y: number,
    reverifyBeforePress?: () => Promise<boolean>,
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
      expectedThreadId?: string | null;
      expectedPromptRaw?: string;
      expectedAttachmentNames?: string[];
      getResolvedThreadId?: () => string | null;
      isAlreadyAcked?: () => boolean;
      onBeforeClickSend?: () => void;
    },
  ): Promise<void> {
    signal.throwIfAborted();
    const expectedThreadId = opts?.expectedThreadId ?? null;
    const pinnedPreSubmitPath = expectedThreadId ? `/thread/${expectedThreadId}` : "/thread/new";
    const expectedPromptRaw = opts?.expectedPromptRaw ?? prompt.replace(/\r\n/g, "\n");
    const expectedAttachmentNames = opts?.expectedAttachmentNames ?? [];

    const preSubmitPathGuardJs = `location.pathname === ${JSON.stringify(pinnedPreSubmitPath)}`;

    const safety = await this.readAuthAndRoute(client);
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

    const filled = await client.evaluate<boolean | { ok: boolean; msgCount?: number }>(`(() => {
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
      return { ok: true, msgCount: document.querySelectorAll(${JSON.stringify(MUSE_DOM_SELECTORS.messageItem)}).length };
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
            const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
            if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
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
          if (!(${preSubmitPathGuardJs})) return false;
          const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
          if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
          const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
          if (btn && btn instanceof HTMLButtonElement && btn.disabled) return false;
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
    const markDispatch = () => {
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
        const msgCount = document.querySelectorAll(${JSON.stringify(MUSE_DOM_SELECTORS.messageItem)}).length;
        // N3: only treat msgCountIncrease as anti-retry signal AFTER dispatch
        const msgCountIncreased = ${JSON.stringify(dispatchStarted)} && msgCount > ${curBaseline};
        const hasStop = Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.stopBtn)}));
        if (hasStop || msgCountIncreased) {
          return { status: "busy_stop", draftMatches: true };
        }
        const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
        const slotOpen = !slot || slot.getAttribute("data-hatch-composer-action-slot") === "open";
        const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
        const sendEnabled = Boolean(btn && btn instanceof HTMLButtonElement && !btn.disabled);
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

    const waitForAckAfterStop = async (): Promise<void> => {
      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline) {
        signal.throwIfAborted();
        if (opts?.isAlreadyAcked?.()) return;
        const check = await readSendAcceptance();
        if (check.status === "accepted") return;
        if (check.status === "navigated") {
          throw new Error("Tab Chrome GUI đã chuyển trang trong khi gửi tin nhắn.");
        }
        await new Promise((r) => setTimeout(r, 150));
      }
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
          // N1: Stop appeared after dispatch before textarea cleared -> do NOT retry or fail!
          await waitForAckAfterStop();
          return true;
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
          const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
          if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
          const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
          return Boolean(btn && btn instanceof HTMLButtonElement && !btn.disabled);
        })()`);
      },
      DEFAULT_SEND_TIMEOUT_MS,
      signal,
      100,
    );

    if (sendReady) {
      signal.throwIfAborted();
      const preCheck = await readSendAcceptance();
      signal.throwIfAborted();
      if (opts?.isAlreadyAcked?.() || (await handleStatus(preCheck, false))) return;
      if (preCheck.status === "pending" && !preCheck.taMissing && preCheck.draftMatches && preCheck.slotOpen && preCheck.sendEnabled) {
        // N3: refresh baseline to include any history hydrated between fill and initial dispatch
        if (preCheck.msgCount > baselineMsgCount) {
          baselineMsgCount = preCheck.msgCount;
        }
        signal.throwIfAborted();
        if (opts?.isAlreadyAcked?.()) return;
        markDispatch();
        const clicked = await client.evaluate<boolean>(`(() => {
          if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
          if (!(${preSubmitPathGuardJs})) return false;
          const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
          if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
          const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
          if (btn && btn instanceof HTMLButtonElement && !btn.disabled) {
            btn.click();
            return true;
          }
          return false;
        })()`);
        if (!clicked) {
          signal.throwIfAborted();
          const afterMiss = await readSendAcceptance();
          if (opts?.isAlreadyAcked?.() || (await handleStatus(afterMiss, true))) return;
          throw new Error("Không thể bấm nút Send (nút đã bị ẩn/khóa hoặc đổi trang).");
        }
      }
    } else {
      signal.throwIfAborted();
      const preEnter = await readSendAcceptance();
      signal.throwIfAborted();
      if (opts?.isAlreadyAcked?.() || (await handleStatus(preEnter, false))) return;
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
      const focusedValid = await client.evaluate<boolean>(`(() => {
        if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
        if (!(${preSubmitPathGuardJs})) return false;
        const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
        if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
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
      if (opts?.isAlreadyAcked?.()) return;
      markDispatch();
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

    let acc = await pollAccepted(1_000, 120);
    if (opts?.isAlreadyAcked?.() || (await handleStatus(acc, dispatchStarted))) return;

    // Retry #1: atomic re-check (incl. coords drift <=4px) immediately before mousePressed (H1/H2/N1/L2)
    signal.throwIfAborted();
    const fresh1 = await readSendAcceptance();
    signal.throwIfAborted();
    if (opts?.isAlreadyAcked?.() || (await handleStatus(fresh1, dispatchStarted))) return;
    if (
      fresh1.status === "pending" &&
      !fresh1.taMissing &&
      !fresh1.msgCountIncreased &&
      fresh1.draftMatches &&
      fresh1.slotOpen &&
      fresh1.sendEnabled
    ) {
      if (fresh1.hasRect) {
        markDispatch();
        let abortedBeforePress = false;
        const didPress = await this.dispatchTrustedClick(client, fresh1.x, fresh1.y, async () => {
          if (signal.aborted || opts?.isAlreadyAcked?.()) {
            abortedBeforePress = true;
            return false;
          }
          const re = await readSendAcceptance();
          if (signal.aborted || opts?.isAlreadyAcked?.()) {
            abortedBeforePress = true;
            return false;
          }
          if (await handleStatus(re, true)) {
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
        });
        if (abortedBeforePress) {
          signal.throwIfAborted();
          return;
        }
        if (didPress) {
          acc = await pollAccepted(1_000, 150);
          if (opts?.isAlreadyAcked?.() || (await handleStatus(acc, true))) return;
        }
      } else {
        signal.throwIfAborted();
        if (opts?.isAlreadyAcked?.()) return;
        markDispatch();
        const curBaseline = baselineMsgCount;
        const retried = await client.evaluate<boolean>(`(() => {
          if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
          if (!(${preSubmitPathGuardJs})) return false;
          if (Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.stopBtn)}))) return false;
          if (document.querySelectorAll(${JSON.stringify(MUSE_DOM_SELECTORS.messageItem)}).length > ${curBaseline}) return false;
          const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
          if (!ta || !("value" in ta)) return false;
          const expectedRaw = ${JSON.stringify(expectedPromptRaw)};
          if (expectedRaw.length > 0 && String(ta.value || "").replace(/\\r\\n/g, "\\n") !== expectedRaw) return false;
          ta.focus();
          const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
          if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
          const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
          if (btn && btn instanceof HTMLButtonElement && !btn.disabled) {
            btn.click();
            return true;
          }
          return false;
        })()`);
        if (!retried) {
          signal.throwIfAborted();
          const afterMiss = await readSendAcceptance();
          if (opts?.isAlreadyAcked?.() || (await handleStatus(afterMiss, true))) return;
        } else {
          acc = await pollAccepted(1_000, 150);
          if (opts?.isAlreadyAcked?.() || (await handleStatus(acc, true))) return;
        }
      }
    }

    // Retry #2: atomic re-check immediately before Enter dispatch (H1/H2/M4/N1)
    signal.throwIfAborted();
    const fresh2 = await readSendAcceptance();
    signal.throwIfAborted();
    if (opts?.isAlreadyAcked?.() || (await handleStatus(fresh2, dispatchStarted))) return;
    if (
      fresh2.status === "pending" &&
      !fresh2.taMissing &&
      !fresh2.msgCountIncreased &&
      fresh2.draftMatches &&
      fresh2.slotOpen &&
      fresh2.sendEnabled
    ) {
      const curBaseline = baselineMsgCount;
      const focusedForRetry = await client.evaluate<boolean>(`(() => {
        if (location.origin !== "https://muse.ai" && location.origin !== "https://www.muse.ai") return false;
        if (!(${preSubmitPathGuardJs})) return false;
        if (Boolean(document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.stopBtn)}))) return false;
        if (document.querySelectorAll(${JSON.stringify(MUSE_DOM_SELECTORS.messageItem)}).length > ${curBaseline}) return false;
        const slot = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.actionSlot)});
        if (slot && slot.getAttribute("data-hatch-composer-action-slot") !== "open") return false;
        const btn = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.sendBtn)});
        if (!btn || !(btn instanceof HTMLButtonElement) || btn.disabled) return false;
        const ta = document.querySelector(${JSON.stringify(MUSE_DOM_SELECTORS.textarea)});
        if (!ta || !("value" in ta)) return false;
        const expectedRaw = ${JSON.stringify(expectedPromptRaw)};
        if (expectedRaw.length > 0 && String(ta.value || "").replace(/\\r\\n/g, "\\n") !== expectedRaw) return false;
        ta.focus();
        return document.activeElement === ta;
      })()`);
      signal.throwIfAborted();
      if (opts?.isAlreadyAcked?.()) return;
      if (focusedForRetry) {
        markDispatch();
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
        if (opts?.isAlreadyAcked?.() || (await handleStatus(acc, true))) return;
      }
    }

    const finalAcc = await readSendAcceptance();
    if (opts?.isAlreadyAcked?.() || (await handleStatus(finalAcc, dispatchStarted))) return;
    if (finalAcc.status === "pending" && !finalAcc.taMissing && finalAcc.draftMatches) {
      await this.clearUnsentDraft(client, {
        expectedThreadId,
        expectedPromptRaw,
        expectedAttachmentNames,
      });
    }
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
  ): Promise<{ threadId: string | null; text: string }> {
    req.signal.throwIfAborted();
    const client = await this.ensureClient();
    await this.navigateToTargetThread(client, req.threadId, req.signal);

    await client.send("Runtime.addBinding", { name: DOM_BINDING_NAME });
    const turnReqId = crypto.randomBytes(6).toString("hex");
    const bridgeToken = crypto.randomBytes(12).toString("hex");
    let resolvedThreadId: string | null = req.threadId ?? null;
    let preExistingIds = new Set<string>();
    const expectedPromptRaw = req.prompt.replace(/\r\n/g, "\n");
    const expectedPromptFullNorm = req.prompt.replace(/\s+/g, " ").trim();
    const expectedPromptNorm = expectedPromptFullNorm.slice(0, 120);
    const expectedAttachmentNames = (req.attachments ?? []).map((a) => a.filename);
    let sentUserMsgId: string | null = null;
    let lastKnownSentUserDomIndex: number | null = null;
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
    let sawBgTaskWorking = false;
    let bgTaskFinishedAt = 0;
    const terminalBgTaskIds = new Set<string>();
    const postBgReplyBaseline = new Map<string, string>();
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
      if (detectedTid && resolvedThreadId !== null && detectedTid !== resolvedThreadId) {
        finishErr(new Error("Tab Chrome GUI đã chuyển sang thread khác trong khi đang gửi/chờ phản hồi."));
        return;
      }
      if (detectedTid && !resolvedThreadId) {
        resolvedThreadId = detectedTid;
        cb.onThread?.(detectedTid, "chrome-cdp");
      }

      const userItems = Array.isArray(snap.userItems) ? snap.userItems : [];
      const assistantItems = Array.isArray(snap.assistantItems) ? snap.assistantItems : [];
      // Absorb late-hydrated history while still before first send dispatch (H5)
      if (!sendInitiated) {
        for (const u of userItems) preExistingIds.add(u.id);
        for (const a of assistantItems) preExistingIds.add(a.id);
        return;
      }

      const newUsers = userItems.filter((u) => !preExistingIds.has(u.id));
      if (newUsers.length > 0) {
        if (!sentUserMsgId) {
          const matched = newUsers.find((u) => matchesExpectedPrompt(u.textPreview, expectedPromptNorm));
          if (matched) {
            sentUserMsgId = matched.id;
          } else if (newUsers.length === 1 && newUsers[0]!.busy && (newUsers[0]!.textPreview ?? "").trim() === "") {
            // Single optimistic busy bubble while text is not yet hydrated
            sentUserMsgId = newUsers[0]!.id;
          }
        } else if (newUsers.length === 1 && newUsers[0]!.id !== sentUserMsgId) {
          // Muse SPA replaces the temporary optimistic data-message-id in-place with the server UUID.
          const candidate = newUsers[0]!;
          if (matchesExpectedPrompt(candidate.textPreview, expectedPromptNorm)) {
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

      if (snap.hasStop) {
        sawStop = true;
        stopDisappearedAt = 0;
      } else if (sawStop && stopDisappearedAt === 0) {
        stopDisappearedAt = now;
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
      const newAssistants = assistantItems.filter(
        (a) =>
          !preExistingIds.has(a.id) &&
          (sentUserDomIndex === null || typeof a.domIndex !== "number" || a.domIndex > sentUserDomIndex),
      );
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

      const anyBgTaskBusy = newAssistants.some(
        (a) => a.isBgTask && (a.bgTaskState === "working" || a.busy),
      );
      if (anyBgTaskBusy) {
        sawBgTaskWorking = true;
        bgTaskFinishedAt = 0;
      } else {
        const finishedTasks = newAssistants.filter(
          (a) =>
            a.isBgTask &&
            !a.busy &&
            (a.bgTaskState === "terminal" || (a.bgTaskState === undefined && sawBgTaskWorking)),
        );
        const newlyTerminal = finishedTasks.some((a) => !terminalBgTaskIds.has(a.id));
        if (newlyTerminal || (sawBgTaskWorking && bgTaskFinishedAt === 0)) {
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
        lastBgIdx >= 0 &&
        newAssistants.slice(lastBgIdx + 1).some((a) => {
          if (a.isBgTask) return false;
          if (a.markdown.trim().length === 0 && a.imageSrcs.length === 0) return false;
          const prevSig = postBgReplyBaseline.get(a.id);
          return prevSig === undefined || prevSig !== `${a.markdown.length}:${a.imageSrcs.length}`;
        });

      const anyBusy = newUsers.some((u) => u.busy) || newAssistants.some((a) => a.busy);
      const anyStreaming = newAssistants.some((a) => a.streaming);

      const sig = JSON.stringify({
        p: snap.path,
        hs: snap.hasStop,
        u: newUsers.map((u) => [u.id, u.busy]),
        a: newAssistants.map((a) => [a.id, a.busy, a.streaming, a.bgTaskState ?? null, a.imageSrcs.length]),
        ch: sha256Short(combined),
      });
      if (sig !== lastSig) {
        lastSig = sig;
        lastMutationAt = now;
      }

      const mcpActivity = cb.getMcpActivity?.() ?? { inFlight: 0, lastFinishedAt: 0 };
      if (anyBgTaskBusy && mcpActivity.inFlight === 0 && now - lastMutationAt >= this.bgTaskMaxWaitMs) {
        finishErr(new Error("Tác vụ nền của Muse (browser-task) chạy quá lâu không phản hồi."));
        return;
      }

      const statusText =
        mcpActivity.inFlight > 0
          ? "Đang gọi công cụ K Studio..."
          : anyBgTaskBusy
            ? "Muse đang chạy tác vụ nền..."
            : snap.connStatus || "";
      if (statusText && statusText !== lastStatusKey) {
        lastStatusKey = statusText;
        cb.onStatus?.(statusText);
      }

      const mcpSettled =
        mcpActivity.inFlight === 0 &&
        (mcpActivity.lastFinishedAt === 0 || now - mcpActivity.lastFinishedAt >= this.mcpPostToolCooldownMs);

      const bgTaskSettled =
        !anyBgTaskBusy &&
        (bgTaskFinishedAt === 0 ||
          hasPostBgReply ||
          now - bgTaskFinishedAt >= this.bgTaskPostCooldownMs);

      const sawTerminalBgTaskAfterCooldown =
        terminalBgTaskIds.size > 0 &&
        !anyBgTaskBusy &&
        bgTaskFinishedAt > 0 &&
        now - bgTaskFinishedAt >= this.bgTaskPostCooldownMs;

      const readyToSettle =
        allowSettle &&
        resolvedThreadId !== null &&
        (hasCurrentAssistant ||
          sawTerminalBgTaskAfterCooldown ||
          (sawStop && sentUserMsgId !== null && stopDisappearedAt > 0 && now - stopDisappearedAt >= this.promotionGraceMs)) &&
        !snap.hasStop &&
        !anyBusy &&
        !anyStreaming &&
        mcpSettled &&
        bgTaskSettled &&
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

      await this.fillAndSend(client, req.prompt, turnAbort.signal, {
        expectedThreadId: req.threadId ?? null,
        expectedPromptRaw,
        expectedAttachmentNames,
        getResolvedThreadId: () => resolvedThreadId,
        isAlreadyAcked: () => Boolean(sentUserMsgId || sawStop || done),
        onBeforeClickSend: () => {
          sendInitiated = true;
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
      return { threadId: resolvedThreadId, text: finalText };
    } finally {
      if (heartbeat) clearInterval(heartbeat);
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
