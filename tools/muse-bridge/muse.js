// Streaming content script for Muse Web (/thread/...), driven by MV3 port "muse-tab-v3".
let activeCancel = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const HARD_TIMEOUT_MS = 10 * 60_000;
const USER_ANCHOR_WAIT_MS = 15_000;
const INITIAL_STABILITY_MS = 500;
const MIN_COMPLETION_ELAPSED_MS = 1_500;
const QUIET_DONE_MS = 2_500;
const POLL_INTERVAL_MS = 350;

const SEND_LABEL_RE = /^(send|gửi)( (message|tin nhắn))?$/i;
const STOP_LABEL_RE = /^(stop|dừng|cancel|huỷ|hủy)( (generating|response|reply|tạo|trả lời))?$/i;
const BLOCK_TAGS = new Set(["P", "DIV", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "TR", "SECTION", "ARTICLE"]);

function isVisible(el) {
  return Boolean(el && el.getClientRects && el.getClientRects().length > 0);
}

function findComposerInput() {
  const inputs = [...document.querySelectorAll("textarea")].filter((el) => isVisible(el) && !el.disabled);
  if (inputs.length !== 1) return null;
  return inputs[0];
}

function findButtonByRegex(re) {
  return [...document.querySelectorAll("button")].filter((b) => {
    if (b.disabled || !isVisible(b)) return false;
    const label = (b.ariaLabel || b.title || b.innerText || "").trim();
    return re.test(label);
  });
}

function isGenerating() {
  if (findButtonByRegex(STOP_LABEL_RE).length > 0) return true;
  if (document.querySelector('[aria-busy="true"]')) {
    const busy = [...document.querySelectorAll('[aria-busy="true"]')].filter(isVisible);
    if (busy.length > 0) return true;
  }
  const bars = [...document.querySelectorAll('[role="progressbar"]')].filter(isVisible);
  return bars.length > 0;
}

function isInsideComposer(el, composerRoot) {
  if (!el) return false;
  if (composerRoot && composerRoot.contains(el)) return true;
  return Boolean(el.closest && el.closest("form, footer, nav"));
}

function extractMarkdownFromNode(root, composerRoot) {
  const parts = [];

  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.nodeValue || "");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;

    const el = node;
    const tag = el.tagName.toUpperCase();
    if (tag === "BUTTON" || tag === "SVG" || tag === "SCRIPT" || tag === "STYLE" || tag === "TEXTAREA" || tag === "INPUT" || tag === "SELECT" || tag === "FORM" || tag === "FOOTER" || tag === "NAV") {
      return;
    }
    if (el.getAttribute("aria-hidden") === "true") return;
    if (composerRoot && (el === composerRoot || el.contains(composerRoot))) return;

    if (tag === "BR") {
      parts.push("\n");
      return;
    }

    if (tag === "PRE") {
      const codeEl = el.querySelector("code");
      const rawCode = (codeEl ? codeEl.textContent : el.textContent) || "";
      const langClass = codeEl?.className || "";
      const langMatch = /language-([a-zA-Z0-9_+-]+)/.exec(langClass);
      const lang = langMatch ? langMatch[1] : "";
      const trimmedCode = rawCode.replace(/\n$/, "");
      if (trimmedCode.startsWith("```")) {
        parts.push(`\n${trimmedCode}\n`);
      } else {
        parts.push(`\n\`\`\`${lang}\n${trimmedCode}\n\`\`\`\n`);
      }
      return;
    }

    if (tag === "CODE" && (!el.parentElement || el.parentElement.tagName.toUpperCase() !== "PRE")) {
      const inline = el.textContent || "";
      parts.push(inline.includes("`") ? inline : `\`${inline}\``);
      return;
    }

    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith("\n")) {
      parts.push("\n");
    }
    if (tag === "LI") {
      parts.push("- ");
    }

    for (const child of el.childNodes) {
      walk(child);
    }

    if (isBlock && parts.length > 0 && !parts[parts.length - 1].endsWith("\n")) {
      parts.push("\n");
    }
  };

  walk(root);
  return parts
    .join("")
    .replace(/\u00a0/g, " ")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function getComposerRoot(inputEl) {
  if (!inputEl) return null;
  return inputEl.closest("form") || inputEl.parentElement?.parentElement || inputEl.parentElement;
}

function buildSnippet(text) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const candidate = lines.length > 1 ? lines[lines.length - 1] : lines[0] || text;
  const clean = candidate.replace(/\s+/g, " ").trim();
  return clean.slice(0, Math.min(80, clean.length));
}

function findTurnAnchor(snippet, composerRoot, knownNodes) {
  if (!snippet) return null;
  const container = document.querySelector("main") || document.body;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_ELEMENT);
  let bestEl = null;

  let cur = walker.nextNode();
  while (cur) {
    if (
      cur instanceof HTMLElement &&
      !isInsideComposer(cur, composerRoot) &&
      !knownNodes.has(cur)
    ) {
      const text = (cur.innerText || "").replace(/\s+/g, " ");
      if (text.includes(snippet)) {
        // Keep descending to find the deepest matching element
        bestEl = cur;
      }
    }
    cur = walker.nextNode();
  }

  if (!bestEl) return null;

  // Walk up while parent only contains the user bubble (before a list of multiple sibling turns)
  let node = bestEl;
  while (node.parentElement && node.parentElement !== document.body) {
    const parent = node.parentElement;
    if (composerRoot && parent.contains(composerRoot)) break;
    const siblingCount = [...parent.children].filter((ch) => !isInsideComposer(ch, composerRoot)).length;
    if (siblingCount >= 2 && parent.tagName !== "P" && parent.tagName !== "SPAN") {
      return { turnList: parent, userTurn: node };
    }
    node = parent;
  }
  return { turnList: bestEl.parentElement || container, userTurn: bestEl };
}

function extractAssistantText(anchor, composerRoot) {
  if (!anchor) return "";
  const { turnList, userTurn } = anchor;
  const siblings = [...turnList.children];
  const userIdx = siblings.indexOf(userTurn);
  if (userIdx === -1) return "";

  const chunks = [];
  for (let i = userIdx + 1; i < siblings.length; i += 1) {
    const sib = siblings[i];
    if (!sib || isInsideComposer(sib, composerRoot)) continue;
    if (sib.querySelector && sib.querySelector("textarea")) continue;
    const txt = extractMarkdownFromNode(sib, composerRoot);
    if (txt) chunks.push(txt);
  }
  return chunks.join("\n\n").trim();
}

function runStreamingAsk(port, id, text) {
  if (activeCancel) {
    activeCancel(false);
  }

  const startUrl = location.href;
  const doneSend = (finalText) => {
    try {
      port.postMessage({ type: "done", id, text: finalText });
    } catch {}
  };

  if (!location.pathname.startsWith("/thread/")) {
    doneSend(null);
    return;
  }

  const input = findComposerInput();
  if (!input || input.value) {
    doneSend(null);
    return;
  }

  const composerRoot = getComposerRoot(input);
  const preExistingEls = new Set();
  const mainRoot = document.querySelector("main") || document.body;
  for (const el of mainRoot.querySelectorAll("*")) {
    preExistingEls.add(el);
  }
  const snippet = buildSnippet(text);

  let cancelled = false;
  let finished = false;
  let observer = null;
  let intervalId = null;

  const cleanup = () => {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    if (intervalId !== null) {
      clearInterval(intervalId);
      intervalId = null;
    }
    if (activeCancel === cancelFn) {
      activeCancel = null;
    }
  };

  const cancelFn = (clickStop = true) => {
    if (finished) return;
    cancelled = true;
    finished = true;
    if (clickStop) {
      const stopBtns = findButtonByRegex(STOP_LABEL_RE);
      if (stopBtns.length > 0) {
        try {
          stopBtns[0].click();
        } catch {}
      }
    }
    cleanup();
  };
  activeCancel = cancelFn;

  (async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    if (!setter) {
      if (!cancelled) {
        finished = true;
        cleanup();
        doneSend(null);
      }
      return;
    }

    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(350);

    if (cancelled || location.href !== startUrl || input.value !== text) {
      if (!cancelled) {
        finished = true;
        cleanup();
        doneSend(null);
      }
      return;
    }

    const sendButtons = findButtonByRegex(SEND_LABEL_RE);
    if (sendButtons.length === 1) {
      sendButtons[0].click();
    } else {
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        }),
      );
    }

    const startedAt = Date.now();
    let anchor = null;
    let emittedText = "";
    let lastObservedText = "";
    let lastChangeAt = startedAt;
    let firstSeenTextAt = 0;

    const finishWith = (value) => {
      if (finished) return;
      finished = true;
      cleanup();
      doneSend(value);
    };

    const tick = () => {
      if (cancelled || finished) return;
      const now = Date.now();
      if (location.href !== startUrl || now - startedAt > HARD_TIMEOUT_MS) {
        finishWith(lastObservedText || null);
        return;
      }

      if (!anchor && now - startedAt <= USER_ANCHOR_WAIT_MS) {
        anchor = findTurnAnchor(snippet, composerRoot, preExistingEls);
        if (!anchor) {
          // Relax preExisting check after 3s in case Muse re-rendered wrapper nodes
          if (now - startedAt > 3000) {
            anchor = findTurnAnchor(snippet, composerRoot, new Set());
          }
        }
      }

      if (!anchor) return;

      const extracted = extractAssistantText(anchor, composerRoot);
      if (extracted && !firstSeenTextAt) {
        firstSeenTextAt = now;
      }

      if (extracted !== lastObservedText) {
        lastObservedText = extracted;
        lastChangeAt = now;
      }

      // Stream monotonic deltas after initial stability window
      if (
        extracted &&
        firstSeenTextAt &&
        now - firstSeenTextAt >= INITIAL_STABILITY_MS &&
        extracted.length > emittedText.length &&
        extracted.startsWith(emittedText)
      ) {
        const delta = extracted.slice(emittedText.length);
        emittedText = extracted;
        try {
          port.postMessage({ type: "delta", id, delta });
        } catch {}
      }

      const generating = isGenerating();
      if (
        now - startedAt > MIN_COMPLETION_ELAPSED_MS &&
        !generating &&
        lastObservedText.length > 0 &&
        now - lastChangeAt >= QUIET_DONE_MS
      ) {
        finishWith(lastObservedText);
      }
    };

    observer = new MutationObserver(() => {
      tick();
    });
    observer.observe(mainRoot, { childList: true, subtree: true, characterData: true });
    intervalId = setInterval(tick, POLL_INTERVAL_MS);
  })();
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "muse-tab-v3") return;

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "cancel") {
      if (activeCancel) activeCancel(true);
      return;
    }
    if (msg.type === "ask" && typeof msg.id === "string" && typeof msg.text === "string") {
      runStreamingAsk(port, msg.id, msg.text);
    }
  });

  port.onDisconnect.addListener(() => {
    if (activeCancel) activeCancel(true);
  });
});
