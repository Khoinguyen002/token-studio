import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { Hono } from "hono";
import { WebSocketServer } from "ws";
import { CdpClient, isAllowedMuseUrl, validateMuseCdpUrl } from "../../dist/agent/muse-cdp-client.js";
import {
  ChromeCdpMuseTransport,
  MUSE_DOM_SELECTORS,
  MuseChromeCheckpointError,
  MuseQuotaParseError,
  computeStableDelta,
  detectSidebarIntrusion,
  evaluateMuseTransportReadiness,
  formatMuseApprovalStatusText,
  hasNewPostAnchorMessage,
  isMuseConnStatusUnhealthy,
  parseMuseSubscriptionActionResponse,
  selectLateAssistantItems,
  shouldReloadChromeTabForTurn,
} from "../../dist/agent/muse-chrome-transport.js";
import { MuseService, MuseThreadNotFoundError } from "../../dist/agent/muse.js";
import { MuseAuditStore } from "../../dist/agent/muse-watcher.js";
import { openStudioDatabase } from "../../dist/db/database.js";
import { NotificationService } from "../../dist/notifications/service.js";
import { resolveMuseMcpContext } from "../../dist/extensions/manager.js";

const HOST = "agent.dounus.id.vn";
const GLOBAL_TOKEN = "global_legacy_muse_token_0123456789abcdef";

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function createFakeCdpServer(handler) {
  let wsServer = null;
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Browser: "Chrome/156.0.0.0" }));
      return;
    }
    if (req.url === "/json/list") {
      const addr = server.address();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            id: "page-1",
            type: "page",
            title: handler.getTitle?.() ?? "Chat — Muse",
            url: handler.getUrl?.() ?? "https://muse.ai/",
            webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/page-1`,
          },
        ]),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  wsServer = new WebSocketServer({ server, path: "/devtools/page/page-1" });
  wsServer.on("connection", (ws) => {
    sockets.add(ws);
    handler.onConnect?.(ws);
    ws.on("close", () => sockets.delete(ws));
    ws.on("message", async (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      const emit = (method, params) => {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ method, params }));
        }
      };
      try {
        const result = await handler.onCommand(msg.method, msg.params ?? {}, { ws, emit });
        ws.send(JSON.stringify({ id: msg.id, result: result ?? {} }));
      } catch (err) {
        ws.send(
          JSON.stringify({
            id: msg.id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          }),
        );
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        cdpUrl: `http://127.0.0.1:${addr.port}`,
        close: async () => {
          for (const ws of sockets) {
            try {
              ws.close();
            } catch {}
          }
          await new Promise((r) => wsServer.close(() => r()));
          await new Promise((r) => server.close(() => r()));
        },
      });
    });
  });
}

test("validateMuseCdpUrl allows loopback origins and rejects SSRF/credentials/CRLF/paths", () => {
  assert.equal(validateMuseCdpUrl("http://127.0.0.1:9225"), "http://127.0.0.1:9225");
  assert.equal(validateMuseCdpUrl("http://localhost:9225/"), "http://localhost:9225");
  assert.equal(validateMuseCdpUrl("http://[::1]:9225"), "http://[::1]:9225");
  assert.equal(validateMuseCdpUrl("https://127.0.0.1:9225"), "https://127.0.0.1:9225");

  for (const bad of [
    "",
    "http://10.0.0.1:9225",
    "http://160.30.161.96:9225",
    "http://user:pass@127.0.0.1:9225",
    "file:///etc/passwd",
    "ws://127.0.0.1:9225",
    "http://127.0.0.1:9225/json/list",
    "http://127.0.0.1:9225?x=1",
    "http://127.0.0.1:9225\r\nX: 1",
  ]) {
    assert.throws(() => validateMuseCdpUrl(bad), `expected rejection for ${JSON.stringify(bad)}`);
  }
});

test("ChromeCdpMuseTransport.test() detects logged-in ready vs checkpoint/logout", async () => {
  let state = {
    url: "https://muse.ai/",
    title: "Chat — Muse",
    hasLogin: false,
    shellReady: true,
    tz: "America/Denver",
    webdriver: false,
  };
  const srv = await createFakeCdpServer({
    getUrl: () => state.url,
    onCommand: (method, params) => {
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("shellReady")) return { result: { value: state } };
        return { result: { value: { url: state.url, title: state.title } } };
      }
      return {};
    },
  });
  const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-test" });
  try {
    const okRes = await transport.test();
    assert.equal(okRes.ok, true);
    assert.equal(okRes.vmIdPrefix, "chrome-cdp");

    state = {
      ...state,
      url: "https://auth.meta.com/checkpoints/123",
      hasLogin: false,
      shellReady: false,
    };
    const cpRes = await transport.test();
    assert.equal(cpRes.ok, false);
    assert.match(cpRes.error ?? "", /checkpoint|đăng nhập/i);

    state = {
      ...state,
      url: "https://muse.ai/",
      hasLogin: true,
      shellReady: true,
    };
    const outRes = await transport.test();
    assert.equal(outRes.ok, false);
  } finally {
    await transport.close();
    await srv.close();
  }
});

test("ChromeCdpMuseTransport streams new side-thread across /thread/new promotion gap, multi-bubble MCP pause, single ack, media reqId & foreign msg", async () => {
  let curUrl = "https://muse.ai/";
  let curPath = "/";
  let curRouteKey = "main";
  let lastEmit = null;
  let capturedPrompt = "";
  let bridgeToken = "";
  const foreignEvents = [];
  const ackEvents = [];
  const threadEvents = [];
  const deltas = [];
  const mediaItems = [];
  let mcpState = { inFlight: 0, lastFinishedAt: 0 };
  const threadUuid = "11111111-2222-4333-8444-555555555555";
  const imgUrl = "https://muse.ai/fake-chart.png";
  const fakePngB64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString("base64");

  let latestSnap = null;
  const makeSnap = (over = {}) => {
    const snap = {
      bridgeToken,
      url: curUrl,
      path: curPath,
      threadId: curPath.startsWith(`/thread/${threadUuid}`) ? threadUuid : null,
      routeKey: curRouteKey,
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [],
      assistantItems: [],
      ...over,
    };
    return snap;
  };
  const emitSnap = (over = {}) => {
    latestSnap = makeSnap(over);
    lastEmit("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(latestSnap),
    });
  };

  let draftTransitionPolls = 0;
  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      lastEmit = emit;
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          const isMidTransition = curPath === "/thread/new" && draftTransitionPolls === 0;
          if (curPath === "/thread/new") draftTransitionPolls += 1;
          return {
            result: {
              value: {
                url: curUrl,
                path: curPath,
                hasLogin: false,
                shellReady: true,
                hasTextarea: true,
                hasComposeBtn: true,
                routeKey: curRouteKey,
                msgCount: isMidTransition ? 6 : 0,
                hasStop: isMidTransition,
              },
            },
          };
        }
        if (expr.includes("MUSE_DOM_SELECTORS") || expr.includes("__kstudio_muse_bridge_cleanup")) {
          if (expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            return { result: { value: undefined } };
          }
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          return { result: { value: makeSnap() } };
        }
        if (expr.includes("hatch-chat-compose") && expr.includes(".click()")) {
          curPath = "/thread/new";
          curUrl = "https://muse.ai/thread/new";
          curRouteKey = "draft";
          return { result: { value: true } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) {
          const m = expr.match(/setter\.call\(ta, ("(?:[^"\\]|\\.)*")\)/);
          if (m) capturedPrompt = JSON.parse(m[1]);
          return { result: { value: true } };
        }
        if (expr.includes("chat_send_message") && expr.includes(".click()")) {
          // Simulate Phase 0 sequence: Stop -> transient closed slot -> URL promotion -> bubble1 -> MCP pause -> bubble2 + media -> settle
          setTimeout(() => {
            emitSnap({
              slotState: "open",
              hasStop: true,
              userItems: [{ id: "u-1", busy: true }],
            });
          }, 20);
          // Transient 120ms "closed" slot gap right when /thread/new promotes to /thread/<UUID>
          setTimeout(() => {
            curPath = `/thread/${threadUuid}`;
            curUrl = `https://muse.ai/thread/${threadUuid}`;
            curRouteKey = "thread";
            emitSnap({
              slotState: "closed",
              hasStop: false,
              userItems: [{ id: "u-1", busy: false, textPreview: "xin chào muse" }],
            });
          }, 60);
          // Bubble 1 streaming
          setTimeout(() => {
            emitSnap({
              slotState: "open",
              hasStop: true,
              userItems: [{ id: "u-1", busy: false, textPreview: "xin chào muse" }],
              assistantItems: [
                { id: "a-1", turnId: "t-1", busy: true, streaming: true, markdown: "Đang check **repo", imageSrcs: [] },
              ],
            });
          }, 120);
          // Bubble 1 pauses during MCP call (even with Stop briefly false, inFlight=1 prevents settle!)
          setTimeout(() => {
            mcpState = { inFlight: 1, lastFinishedAt: 0 };
            emitSnap({
              slotState: "closed",
              hasStop: false,
              userItems: [{ id: "u-1", busy: false, textPreview: "xin chào muse" }],
              assistantItems: [
                { id: "a-1", turnId: "t-1", busy: false, streaming: false, markdown: "Đang check **repo**", imageSrcs: [] },
              ],
            });
          }, 180);
          // MCP finishes, foreign user msg injected, then bubble 2 + image arrives
          setTimeout(() => {
            mcpState = { inFlight: 0, lastFinishedAt: Date.now() };
            emitSnap({
              slotState: "open",
              hasStop: true,
              userItems: [
                { id: "u-1", busy: false, textPreview: "xin chào muse" },
                { id: "u-foreign", busy: false },
              ],
              assistantItems: [
                { id: "a-1", turnId: "t-1", busy: false, streaming: false, markdown: "Đang check **repo**", imageSrcs: [] },
                { id: "a-2", turnId: "t-1", busy: false, streaming: false, markdown: "Xong rồi!", imageSrcs: [imgUrl] },
              ],
            });
          }, 340);
          // Final settled state
          setTimeout(() => {
            emitSnap({
              slotState: "closed",
              hasStop: false,
              userItems: [
                { id: "u-1", busy: false, textPreview: "xin chào muse" },
                { id: "u-foreign", busy: false },
              ],
              assistantItems: [
                { id: "a-1", turnId: "t-1", busy: false, streaming: false, markdown: "Đang check **repo**", imageSrcs: [] },
                { id: "a-2", turnId: "t-1", busy: false, streaming: false, markdown: "Xong rồi!", imageSrcs: [imgUrl] },
              ],
            });
          }, 420);
          return { result: { value: true } };
        }
        if (expr.includes("fetch(src")) {
          return { result: { value: { ok: true, mime: "image/png", b64: fakePngB64, bytes: 8 } } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) {
          return { result: { value: latestSnap ?? makeSnap() } };
        }
        return { result: { value: { url: curUrl, title: "Chat — Muse" } } };
      }
      return {};
    },
  });

  const transport = new ChromeCdpMuseTransport({
    cdpUrl: srv.cdpUrl,
    accountId: "acc-stream",
    settleQuietMs: 120,
    mcpPostToolCooldownMs: 220,
    promotionGraceMs: 500,
    onForeignActivity: (ev) => foreignEvents.push(ev),
  });
  try {
    const res = await transport.runTurn(
      {
        threadId: null,
        prompt: "xin chào muse",
        signal: new AbortController().signal,
      },
      {
        getMcpActivity: () => mcpState,
        onThread: (tid) => threadEvents.push(tid),
        onUserMessageAck: (ack) => ackEvents.push(ack),
        onDelta: (d) => deltas.push(d),
        onMedia: (m) => mediaItems.push(m),
      },
    );
    assert.equal(capturedPrompt, "xin chào muse");
    assert.ok(draftTransitionPolls >= 2, "expected navigateToTargetThread to wait until stale messages/stop clear");
    assert.equal(res.threadId, threadUuid);
    assert.equal(res.text, "Đang check **repo**\n\nXong rồi!");
    assert.equal(deltas.join(""), "Đang check **repo**\n\nXong rồi!");
    assert.deepEqual(threadEvents, [threadUuid]);
    assert.equal(ackEvents.length, 2);
    assert.equal(ackEvents[0].messageId, "u-1");
    assert.equal(ackEvents[0].confirmed, true);
    assert.equal(ackEvents[1].messageId, "u-1");
    assert.equal(ackEvents[1].confirmed, false);
    assert.equal(foreignEvents.length, 1);
    assert.equal(foreignEvents[0].messageId, "u-foreign");
    assert.equal(mediaItems.length, 1);
    assert.ok(mediaItems[0].reqId);
    assert.ok(mediaItems[0].filename.startsWith(`${mediaItems[0].reqId}_`));
  } finally {
    await transport.close();
    await srv.close();
  }
});

test("ChromeCdpMuseTransport thread switching, redirect->MuseThreadNotFoundError, and AbortSignal stop click", async () => {
  let curUrl = "https://muse.ai/thread/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  let curPath = "/thread/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const navCalls = [];
  let stopClicked = false;
  let lastEmit = null;
  let bridgeToken = "";

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      lastEmit = emit;
      if (method === "Page.navigate") {
        navCalls.push(params.url);
        if (params.url.includes("missing-thread")) {
          curPath = "/";
          curUrl = "https://muse.ai/";
        } else {
          curUrl = params.url;
          curPath = new URL(params.url).pathname;
        }
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: true, routeKey: "thread" },
            },
          };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          return {
            result: {
              value: { bridgeToken, url: curUrl, path: curPath, threadId: curPath.split("/")[2] ?? null, routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0, userItems: [], assistantItems: [] },
            },
          };
        }
        if (expr.includes("hatch-composer-stop-button") && expr.includes(".click()")) {
          stopClicked = true;
          return { result: { value: undefined } };
        }
        if (expr.includes("Boolean(document.querySelector") && expr.includes("hatch-composer-stop-button")) {
          return { result: { value: false } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype") || expr.includes("chat_send_message")) {
          setTimeout(() => {
            lastEmit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify({
                bridgeToken,
                url: curUrl, path: curPath, threadId: curPath.split("/")[2] ?? null, routeKey: "thread",
                slotState: "open", hasStop: true, hasLogin: false, connStatus: "", unreadCount: 0,
                userItems: [{ id: "u1", busy: false }],
                assistantItems: [{ id: "a1", turnId: "t1", busy: true, streaming: true, markdown: "partial", imageSrcs: [] }],
              }),
            });
          }, 20);
          return { result: { value: true } };
        }
        return { result: { value: { url: curUrl, title: "Chat — Muse" } } };
      }
      return {};
    },
  });

  const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-nav", settleQuietMs: 120 });
  try {
    // 1. Missing thread redirected to / -> MuseThreadNotFoundError
    await assert.rejects(
      () =>
        transport.runTurn(
          { threadId: "missing-thread", prompt: "hi", signal: new AbortController().signal },
          {},
        ),
      MuseThreadNotFoundError,
    );
    assert.equal(navCalls.length, 1);

    // 2. Navigate to thread B, then abort -> clicks Stop
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    await assert.rejects(
      () =>
        transport.runTurn(
          { threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", prompt: "stop me", signal: ac.signal },
          {},
        ),
      (err) => err?.name === "AbortError",
    );
    assert.equal(stopClicked, true);
    assert.equal(navCalls.length, 2);

    // 3. Same thread (already on bbb...) -> 0 extra Page.navigate calls
    const ac2 = new AbortController();
    setTimeout(() => ac2.abort(), 40);
    await assert.rejects(
      () =>
        transport.runTurn(
          { threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", prompt: "again", signal: ac2.abort ? ac2.signal : ac2.signal },
          {},
        ),
    );
    assert.equal(navCalls.length, 2);
  } finally {
    await transport.close();
    await srv.close();
  }
});

test("Bridge HTML->Markdown serializer formats <pre class=chl> cleanly without gluing header label or copy-exclude", async () => {
  // Execute the real bridge serializer in a minimal DOM shim
  let capturedSnap = null;
  const srv = await createFakeCdpServer({
    onCommand: (method, params) => {
      if (
        method === "Runtime.evaluate" &&
        params.expression.includes("__kstudio_muse_bridge_cleanup") &&
        !params.expression.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")
      ) {
        const expr = params.expression;
        // Minimal fake DOM node builder
        const el = (tag, attrs = {}, children = [], textVal = "") => {
          const node = {
            nodeType: 1,
            tagName: tag.toUpperCase(),
            attributes: attrs,
            className: attrs.class || "",
            childNodes: children,
            children: children.filter((c) => c.nodeType === 1),
            nextElementSibling: null,
            previousElementSibling: null,
            parentElement: null,
            hasAttribute: (k) => k in attrs,
            getAttribute: (k) => attrs[k] ?? null,
            get textContent() {
              if (textVal) return textVal;
              return this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
            },
            closest: () => null,
            remove() {
              if (!this.parentElement) return;
              this.parentElement.childNodes = this.parentElement.childNodes.filter((ch) => ch !== this);
              this.parentElement.children = this.parentElement.childNodes.filter((ch) => ch.nodeType === 1);
            },
            cloneNode() {
              const clonedChildren = this.childNodes.map((c) =>
                c.nodeType === 3 ? { nodeType: 3, nodeValue: c.nodeValue } : c.cloneNode(),
              );
              return el(tag, { ...attrs }, clonedChildren, textVal);
            },
            querySelectorAll(sel) {
              const out = [];
              const walk = (n) => {
                for (const c of n.children || []) {
                  if (sel === "[data-copy-exclude]" && c.hasAttribute("data-copy-exclude")) out.push(c);
                  else if (sel === ".chl-line" && (c.className || "").split(/\s+/).includes("chl-line")) out.push(c);
                  walk(c);
                }
              };
              walk(this);
              if (sel === "[data-copy-exclude]") {
                out.forEach = (fn) => {
                  for (const target of out) {
                    const strip = (p) => {
                      p.childNodes = p.childNodes.filter((ch) => ch !== target);
                      p.children = p.childNodes.filter((ch) => ch.nodeType === 1);
                      p.children.forEach(strip);
                    };
                    strip(this);
                    fn(target);
                  }
                };
              }
              return out;
            },
            querySelector(sel) {
              if (sel === ":scope > pre") return this.children.find((c) => c.tagName === "PRE") ?? null;
              if (sel === "code") return this.children.find((c) => c.tagName === "CODE") ?? null;
              if (sel === '[data-hatch-assistant-message-body="true"]') return this.children.find((c) => c.hasAttribute("data-hatch-assistant-message-body")) ?? null;
              return null;
            },
          };
          for (let i = 0; i < node.children.length; i++) {
            node.children[i].parentElement = node;
            node.children[i].previousElementSibling = node.children[i - 1] ?? null;
            node.children[i].nextElementSibling = node.children[i + 1] ?? null;
          }
          return node;
        };
        const txt = (s) => ({ nodeType: 3, nodeValue: s, textContent: s });

        const langHeader = el("div", {}, [txt("bash")]);
        const pre = el("pre", { class: "chl" }, [
          el("code", {}, [
            el("div", { class: "chl-group" }, [
              el("span", { class: "chl-line" }, [txt("echo hi\n")]),
              el("span", { class: "chl-line" }, [txt("ls -la\n")]),
            ]),
          ]),
        ]);
        const codeWrap = el("div", {}, [langHeader, pre]);
        const copyJunk = el("div", { "data-copy-exclude": "true" }, [txt("React Reply More")]);
        const body = el("div", { "data-hatch-assistant-message-body": "true" }, [
          el("p", {}, [txt("Here is "), el("strong", {}, [txt("code")]), txt(":")]),
          codeWrap,
          copyJunk,
        ]);
        const msg = el(
          "div",
          {
            "data-message-item": "true",
            "data-message-role": "assistant",
            "data-message-id": "a-md",
          },
          [body],
        );

        const sandbox = {
          window: {},
          location: { href: "https://muse.ai/thread/1234", pathname: "/thread/1234" },
          document: {
            body: {},
            documentElement: {},
            querySelector: (s) => (s === "[data-hatch-composer-action-slot]" ? null : null),
            querySelectorAll: (s) => (s === '[data-message-item="true"]' ? [msg] : []),
          },
          MutationObserver: class {
            observe() {}
            disconnect() {}
          },
          setTimeout,
          clearTimeout,
        };
        const snap = vm.runInNewContext(expr, sandbox);
        capturedSnap = snap;
        return { result: { value: snap } };
      }
      if (method === "Runtime.evaluate") {
        if (params.expression.includes("__kstudio_muse_snapshot")) {
          return { result: { value: capturedSnap } };
        }
        return { result: { value: { url: "https://muse.ai/thread/1234", path: "/thread/1234", hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread" } } };
      }
      return {};
    },
  });

  const transport = new ChromeCdpMuseTransport({
    cdpUrl: srv.cdpUrl,
    accountId: "acc-md",
    settleQuietMs: 50,
  });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    await assert.rejects(
      () =>
        transport.runTurn(
          { threadId: "1234", prompt: "test md", signal: ac.signal },
          {},
        ),
      (err) => {
        if (!capturedSnap) console.error("MD_TEST_ERR:", err);
        return true;
      },
    );
    // Capture via running the real bridge script string extracted by ChromeCdpMuseTransport
    assert.ok(capturedSnap, "expected real bridge script to run");
    assert.equal(capturedSnap.assistantItems.length, 1);
    assert.equal(
      capturedSnap.assistantItems[0].markdown,
      "Here is **code**:\n\n```bash\necho hi\nls -la\n```",
    );
  } finally {
    await transport.close();
    await srv.close();
  }
});

test("End-to-end MuseService chrome-cdp: clean prompt, per-account MCP auth, zero leaseToken schema, studio_get_context ETag/nudge, studio_set_title & isolation", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-chrome-e2e-"));
  const projDir = path.join(dir, "proj");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(projDir, { recursive: true });
  writeFileSync(path.join(projDir, "hello.txt"), "hello clean mode\n", "utf8");

  const capturedByAcc = new Map();
  let turnHookByAcc = new Map();
  const titles = [];

  const service = new MuseService({
    configDir: dir,
    token: GLOBAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    sf: {
      fsRequest: async (_node, req) => {
        if (req.op === "read") {
          const full = path.join(dir, req.path);
          return { ok: true, content_b64: readFileSync(full).toString("base64"), size: 17 };
        }
        return { ok: false, error: "unsupported" };
      },
    },
    transportFactory: (accId) => ({
      isConnected: () => true,
      async reload() {},
      async test() {
        return { ok: true, vmIdPrefix: "chrome-cdp", latencyMs: 1, error: null };
      },
      async quota() {
        return {
          ok: true,
          quota: {
            tierId: "free",
            tierName: "Muse Free",
            isPaid: false,
            percentUsed: 3,
            quotaStatus: "SUFFICIENT",
            resetsAt: 1798787802,
            usageLabel: "Free plan",
            usageValueLabel: "3% used",
            topupLabel: "Additional tokens",
            topupValueLabel: "0% used (4B tokens left)",
            topupBalance: 160000000,
            topupTotal: 160000000,
            topupPercentUsed: 0,
            renewsAt: null,
            fetchedAt: Date.now(),
          },
          error: null,
        };
      },
      async runTurn(req, cb) {
        capturedByAcc.set(accId, req.prompt);
        const fn = turnHookByAcc.get(accId);
        if (fn) return fn(req, cb);
        return { threadId: "t-default", text: "ok" };
      },
      close() {},
    }),
  });

  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));

  const mcpCall = (token, body) =>
    app.request("/muse-mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

  try {
    // 1. Reject non-loopback CDP URL on create
    const badRes = await app.request("/api/muse/accounts", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ label: "Bad", transport: "chrome-cdp", cdpUrl: "http://10.0.0.5:9225" }),
    });
    assert.equal(badRes.status, 400);

    // 2. Create two chrome-cdp accounts (no cookie required!)
    const resA = await (
      await app.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "Chrome A", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9225" }),
      })
    ).json();
    const resB = await (
      await app.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "Chrome B", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9226" }),
      })
    ).json();
    const accA = resA.account.id;
    const accB = resB.account.id;
    assert.equal(resA.account.transport, "chrome-cdp");
    assert.equal(resA.account.cleanMessageMode, true);
    assert.equal(resA.account.authConfigured, true);
    assert.equal(resA.account.mcpTokenConfigured, true);

    // H6: Duplicate canonical CDP URL (localhost vs 127.0.0.1) rejected 409!
    const dupRes = await app.request("/api/muse/accounts", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ label: "Dup", transport: "chrome-cdp", cdpUrl: "http://localhost:9225" }),
    });
    assert.equal(dupRes.status, 409);

    // Reveal per-account MCP tokens
    const tokA = (
      await (await app.request(`/api/muse/accounts/${accA}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;
    const tokB = (
      await (await app.request(`/api/muse/accounts/${accB}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;
    assert.ok(tokA && tokB && tokA !== tokB);

    // Registered in ephemeral secrets!
    const secrets = service.getActiveEphemeralSecrets();
    assert.ok(secrets.some((s) => s.value === tokA));
    assert.ok(secrets.some((s) => s.value === tokB));

    // Quota works via Chrome GUI transport without cookie and caches on second call
    const quotaA = await service.getQuota(true, accA);
    assert.equal(quotaA.ok, true);
    assert.equal(quotaA.cached, false);
    assert.equal(quotaA.quota?.percentUsed, 3);
    const quotaACached = await service.getQuota(false, accA);
    assert.equal(quotaACached.ok, true);
    assert.equal(quotaACached.cached, true);

    // Idle call with tokA rejected
    const idleCall = await (
      await mcpCall(tokA, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "studio_get_context", arguments: {} } })
    ).json();
    assert.equal(idleCall.result.isError, true);
    assert.match(idleCall.result.content[0].text, /No active K Studio/i);

    // tools/list with tokA strips leaseToken from every tool schema!
    const listA = await (await mcpCall(tokA, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
    assert.ok(listA.result.tools.some((t) => t.name === "studio_get_context"));
    assert.ok(listA.result.tools.some((t) => t.name === "studio_set_title"));
    assert.ok(listA.result.tools.every((t) => !t.inputSchema?.properties?.leaseToken));
    assert.ok(listA.result.tools.every((t) => !(t.inputSchema?.required ?? []).includes("leaseToken")));

    // 3. Run Turn on Account A
    turnHookByAcc.set(accA, async () => {
      // Cross-account isolation: Account B token cannot touch Account A's active lease!
      const cross = await (
        await mcpCall(tokB, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "node_read", arguments: { path: "hello.txt" } } })
      ).json();
      assert.equal(cross.result.isError, true);

      // Call node_read WITHOUT leaseToken before studio_get_context -> works AND gets 1-time nudge!
      const read1 = await (
        await mcpCall(tokA, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "node_read", arguments: { path: "hello.txt" } } })
      ).json();
      assert.equal(read1.result.isError, false);
      assert.match(read1.result.content[0].text, /studio_get_context/);
      assert.ok(read1.result.content.some((c) => c.text.includes("hello clean mode")));

      // Second node_read does NOT repeat nudge
      const read2 = await (
        await mcpCall(tokA, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "node_read", arguments: { path: "hello.txt" } } })
      ).json();
      assert.equal(read2.result.isError, false);
      assert.equal(read2.result.content.length, 1);

      // studio_get_context returns full bundle + ETag
      const ctx1 = await (
        await mcpCall(tokA, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "studio_get_context", arguments: {} } })
      ).json();
      assert.equal(ctx1.result.isError, false);
      const parsedCtx1 = JSON.parse(ctx1.result.content[0].text);
      assert.equal(parsedCtx1.changed, true);
      assert.equal(parsedCtx1.project.name, "MyDemo");
      assert.match(parsedCtx1.systemPrompt, /Global Rule 123/);
      assert.match(parsedCtx1.workspaceSkills, /SKILL_INDEX/);
      assert.match(parsedCtx1.mcpContext, /MCP_INDEX/);
      assert.match(parsedCtx1.todos, /TODO_ITEM/);
      assert.ok(parsedCtx1.contextVersion);

      // ETag ifNoneMatch -> changed: false
      const ctx2 = await (
        await mcpCall(tokA, {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "studio_get_context", arguments: { ifNoneMatch: parsedCtx1.contextVersion } },
        })
      ).json();
      const parsedCtx2 = JSON.parse(ctx2.result.content[0].text);
      assert.equal(parsedCtx2.changed, false);
      assert.equal(parsedCtx2.contextVersion, parsedCtx1.contextVersion);

      // studio_set_title updates title callback
      const titleRes = await (
        await mcpCall(tokA, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "studio_set_title", arguments: { title: "Kiểm tra Chrome CDP" } } })
      ).json();
      assert.equal(titleRes.result.isError, false);
      assert.deepEqual(titles, ["Kiểm tra Chrome CDP"]);

      return { threadId: "t-clean-1", text: "done" };
    });

    await service.runTurn({
      sessionId: "s-clean",
      turnId: "turn-clean-1",
      accountId: accA,
      node: "vps",
      base: "proj",
      projectId: "proj-1",
      projectName: "MyDemo",
      prompt: "Mày check file hello.txt giúp tao nhé",
      fullSystemPromptContext: "Global Rule 123",
      fullWorkspaceSkillsContext: "SKILL_INDEX",
      fullMcpContext: "MCP_INDEX",
      todosContext: "TODO_ITEM",
      requestSessionTitle: true,
      onSessionTitle: (t) => titles.push(t),
      writable: false,
      sf: {
        fsRequest: async (_node, req) => {
          if (req.op === "read") {
            return { ok: true, content_b64: readFileSync(path.join(projDir, "hello.txt")).toString("base64"), size: 17 };
          }
          return { ok: false, error: "unsupported" };
        },
      },
      emit: () => {},
      signal: new AbortController().signal,
    });

    // Verify sent prompt is 100% CLEAN!
    const sent = capturedByAcc.get(accA);
    assert.equal(sent, "Mày check file hello.txt giúp tao nhé");
    assert.doesNotMatch(sent, /leaseToken|\[K Studio|STUDIO_TITLE/);

    // Rotating Account A token invalidates old token
    const rotA = await (
      await app.request(`/api/muse/accounts/${accA}/token/rotate`, { method: "POST", headers: { host: HOST } })
    ).json();
    assert.notEqual(rotA.token, tokA);
    assert.equal((await mcpCall(tokA, { jsonrpc: "2.0", id: 9, method: "ping" })).status, 401);
    assert.equal((await mcpCall(rotA.token, { jsonrpc: "2.0", id: 10, method: "ping" })).status, 200);
  } finally {
    await service.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H2: isAllowedMuseUrl enforces exact https muse.ai/www.muse.ai host allowlist", () => {
  assert.equal(isAllowedMuseUrl("https://muse.ai/"), true);
  assert.equal(isAllowedMuseUrl("https://www.muse.ai/thread/123"), true);
  for (const bad of [
    "",
    null,
    "http://muse.ai/",
    "https://muse.ai.evil.com/",
    "https://evilmuse.ai/",
    "https://evil.com/https://muse.ai/",
    "https://auth.meta.com/checkpoints/1",
  ]) {
    assert.equal(isAllowedMuseUrl(bad), false, `expected false for ${JSON.stringify(bad)}`);
  }
});

test("H3: redirect to / after sendInitiated throws plain Error (NOT MuseThreadNotFoundError)", async () => {
  const tid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  let curUrl = `https://muse.ai/thread/${tid}`;
  let curPath = `/thread/${tid}`;
  let bridgeToken = "";
  let lastEmit = null;

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      lastEmit = emit;
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread" },
            },
          };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          return {
            result: {
              value: { bridgeToken, url: curUrl, path: curPath, threadId: tid, routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0, userItems: [], assistantItems: [] },
            },
          };
        }
        if (expr.includes("chat_send_message") && expr.includes(".click()")) {
          setTimeout(() => {
            curUrl = "https://muse.ai/";
            curPath = "/";
            lastEmit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify({
                bridgeToken,
                url: curUrl,
                path: curPath,
                threadId: null,
                routeKey: "main",
                slotState: "closed",
                hasStop: false,
                hasLogin: false,
                connStatus: "",
                unreadCount: 0,
                userItems: [{ id: "u-sent", busy: false }],
                assistantItems: [],
              }),
            });
          }, 25);
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) {
          return {
            result: {
              value: { bridgeToken, url: curUrl, path: curPath, threadId: null, routeKey: "main", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0, userItems: [], assistantItems: [] },
            },
          };
        }
        return { result: { value: true } };
      }
      return {};
    },
  });

  const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-h3", settleQuietMs: 60 });
  try {
    await assert.rejects(
      () => transport.runTurn({ threadId: tid, prompt: "no dup", signal: new AbortController().signal }, {}),
      (err) => err instanceof Error && !(err instanceof MuseThreadNotFoundError) && /tránh gửi trùng/i.test(err.message),
    );
  } finally {
    await transport.close();
    await srv.close();
  }
});

test("H4/M9: abort during uploadAttachments has no unhandled rejection and clears unsent draft", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-abort-"));
  const filePath = path.join(dir, "note.txt");
  writeFileSync(filePath, "hello", "utf8");
  const tid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const curUrl = `https://muse.ai/thread/${tid}`;
  const curPath = `/thread/${tid}`;
  let bridgeToken = "";
  let clearedDraft = false;
  let unhandled = null;
  const onUnhandled = (reason) => { unhandled = reason; };
  process.on("unhandledRejection", onUnhandled);

  const ac = new AbortController();
  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params) => {
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread" },
            },
          };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          return {
            result: {
              value: { bridgeToken, url: curUrl, path: curPath, threadId: tid, routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0, userItems: [], assistantItems: [] },
            },
          };
        }
        if (expr.includes("DataTransfer")) {
          return { result: { value: true } };
        }
        if (expr.includes("hatch-chat-attachment-presentation-image")) {
          ac.abort();
          return { result: { value: false } };
        }
        if (expr.includes("deleteContentBackward")) {
          clearedDraft = true;
          return { result: { value: undefined } };
        }
        return { result: { value: true } };
      }
      return {};
    },
  });

  const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-h4", settleQuietMs: 60 });
  try {
    await assert.rejects(
      () =>
        transport.runTurn(
          {
            threadId: tid,
            prompt: "abort upload",
            attachments: [{ path: filePath, filename: "note.txt", mimeType: "text/plain" }],
            signal: ac.signal,
          },
          {},
        ),
      (err) => err?.name === "AbortError",
    );
    await delay(20);
    assert.equal(clearedDraft, true);
    assert.equal(unhandled, null);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await transport.close();
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("H5/M4: binding ignores spoofed token or URL, and settled prefix divergence still emits trailing text", async () => {
  const tid = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const curUrl = `https://muse.ai/thread/${tid}`;
  const curPath = `/thread/${tid}`;
  let bridgeToken = "";
  const deltas = [];
  const threadEvents = [];

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread" },
            },
          };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          return {
            result: {
              value: { bridgeToken, url: curUrl, path: curPath, threadId: tid, routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0, userItems: [], assistantItems: [] },
            },
          };
        }
        if (expr.includes("chat_send_message") && expr.includes(".click()")) {
          // 1. Spoofed bridgeToken -> ignored
          setTimeout(() => {
            emit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify({
                bridgeToken: "deadbeefdeadbeefdeadbeef",
                url: "https://muse.ai/thread/spoofed-1",
                path: "/thread/spoofed-1",
                threadId: "spoofed-1",
                routeKey: "thread",
                slotState: "open",
                hasStop: true,
                hasLogin: false,
                connStatus: "",
                unreadCount: 0,
                userItems: [],
                assistantItems: [{ id: "a-spoof", turnId: null, busy: false, streaming: true, markdown: "SPOOF", imageSrcs: [] }],
              }),
            });
            // 2. Valid token but non-Muse URL -> ignored
            emit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify({
                bridgeToken,
                url: "https://muse.ai.evil.com/thread/spoofed-2",
                path: "/thread/spoofed-2",
                threadId: "spoofed-2",
                routeKey: "thread",
                slotState: "open",
                hasStop: true,
                hasLogin: false,
                connStatus: "",
                unreadCount: 0,
                userItems: [],
                assistantItems: [{ id: "a-spoof2", turnId: null, busy: false, streaming: true, markdown: "SPOOF2", imageSrcs: [] }],
              }),
            });
          }, 15);
          // 3. Real streaming chunk "Hello world"
          setTimeout(() => {
            emit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify({
                bridgeToken,
                url: curUrl,
                path: curPath,
                threadId: tid,
                routeKey: "thread",
                slotState: "open",
                hasStop: true,
                hasLogin: false,
                connStatus: "",
                unreadCount: 0,
                userItems: [{ id: "u1", busy: false }],
                assistantItems: [{ id: "a1", turnId: "t1", busy: true, streaming: true, markdown: "Hello world", imageSrcs: [] }],
              }),
            });
          }, 45);
          // 4. Settled DOM diverges from prefix -> "Hello earth!"
          setTimeout(() => {
            emit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify({
                bridgeToken,
                url: curUrl,
                path: curPath,
                threadId: tid,
                routeKey: "thread",
                slotState: "closed",
                hasStop: false,
                hasLogin: false,
                connStatus: "",
                unreadCount: 0,
                userItems: [{ id: "u1", busy: false }],
                assistantItems: [{ id: "a1", turnId: "t1", busy: false, streaming: false, markdown: "Hello earth!", imageSrcs: [] }],
              }),
            });
          }, 80);
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) {
          return {
            result: {
              value: {
                bridgeToken,
                url: curUrl,
                path: curPath,
                threadId: tid,
                routeKey: "thread",
                slotState: "closed",
                hasStop: false,
                hasLogin: false,
                connStatus: "",
                unreadCount: 0,
                userItems: [{ id: "u1", busy: false }],
                assistantItems: [{ id: "a1", turnId: "t1", busy: false, streaming: false, markdown: "Hello earth!", imageSrcs: [] }],
              },
            },
          };
        }
        return { result: { value: true } };
      }
      return {};
    },
  });

  const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-h5", settleQuietMs: 90 });
  try {
    const res = await transport.runTurn(
      { threadId: tid, prompt: "divergence", signal: new AbortController().signal },
      {
        onDelta: (d) => deltas.push(d),
        onThread: (t) => threadEvents.push(t),
      },
    );
    assert.deepEqual(threadEvents, []);
    assert.equal(res.text, "Hello earth!");
    const joined = deltas.join("");
    assert.doesNotMatch(joined, /SPOOF/);
    assert.match(joined, /earth!/);
  } finally {
    await transport.close();
    await srv.close();
  }
});

test("H7: CdpClient rejects HTTP 302 redirect on /json/list", async () => {
  const redirServer = http.createServer((req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${redirServer.address().port}/other` });
    res.end();
  });
  await new Promise((r) => redirServer.listen(0, "127.0.0.1", r));
  const cdpUrl = `http://127.0.0.1:${redirServer.address().port}`;
  const client = new CdpClient({ cdpUrl });
  try {
    await assert.rejects(() => client.connectToMusePage({ museOrigin: "https://muse.ai" }));
  } finally {
    await client.close();
    await new Promise((r) => redirServer.close(() => r()));
  }
});

test("M1: concurrent connectToMusePage shares one socket and close() during connect cleans up", async () => {
  let wsCount = 0;
  const srv = await createFakeCdpServer({
    onConnect: () => {
      wsCount += 1;
    },
    onCommand: () => ({}),
  });
  const client = new CdpClient({ cdpUrl: srv.cdpUrl });
  try {
    const [a, b] = await Promise.all([
      client.connectToMusePage({ museOrigin: "https://muse.ai" }),
      client.connectToMusePage({ museOrigin: "https://muse.ai" }),
    ]);
    assert.equal(a.targetId, b.targetId);
    assert.equal(wsCount, 1);
    await client.close();

    // Closing while a fresh connect is in flight must not hang or throw unhandled errors
    const client2 = new CdpClient({ cdpUrl: srv.cdpUrl });
    const p = client2.connectToMusePage({ museOrigin: "https://muse.ai" });
    const closeP = client2.close();
    await Promise.allSettled([p, closeP]);
    assert.equal(client2.isConnected(), false);
  } finally {
    await client.close();
    await srv.close();
  }
});

test("L1: bridge serializer expands fence past triple backticks, preserves blank lines, and strips javascript: href", async () => {
  let capturedSnap = null;
  const srv = await createFakeCdpServer({
    onCommand: (method, params) => {
      if (
        method === "Runtime.evaluate" &&
        params.expression.includes("__kstudio_muse_bridge_cleanup") &&
        !params.expression.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")
      ) {
        const el = (tag, attrs = {}, children = [], textVal = "") => {
          const node = {
            nodeType: 1,
            tagName: tag.toUpperCase(),
            attributes: attrs,
            className: attrs.class || "",
            childNodes: children,
            children: children.filter((c) => c.nodeType === 1),
            nextElementSibling: null,
            previousElementSibling: null,
            parentElement: null,
            hasAttribute: (k) => k in attrs,
            getAttribute: (k) => attrs[k] ?? null,
            get textContent() {
              if (textVal) return textVal;
              return this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
            },
            closest: () => null,
            remove() {},
            cloneNode() {
              return el(
                tag,
                { ...attrs },
                this.childNodes.map((c) => (c.nodeType === 3 ? { nodeType: 3, nodeValue: c.nodeValue } : c.cloneNode())),
                textVal,
              );
            },
            querySelectorAll(sel) {
              const out = [];
              const walk = (n) => {
                for (const c of n.children || []) {
                  if (sel === ".chl-line" && (c.className || "").split(/\s+/).includes("chl-line")) out.push(c);
                  walk(c);
                }
              };
              walk(this);
              if (sel === "[data-copy-exclude]") out.forEach = () => {};
              return out;
            },
            querySelector(sel) {
              if (sel === ":scope > pre") return this.children.find((c) => c.tagName === "PRE") ?? null;
              if (sel === "code") return this.children.find((c) => c.tagName === "CODE") ?? null;
              if (sel === '[data-hatch-assistant-message-body="true"]') return this.children.find((c) => c.hasAttribute("data-hatch-assistant-message-body")) ?? null;
              return null;
            },
          };
          for (let i = 0; i < node.children.length; i++) {
            node.children[i].parentElement = node;
            node.children[i].previousElementSibling = node.children[i - 1] ?? null;
            node.children[i].nextElementSibling = node.children[i + 1] ?? null;
          }
          return node;
        };
        const txt = (s) => ({ nodeType: 3, nodeValue: s, textContent: s });
        const pre = el("pre", { class: "chl" }, [
          el("code", {}, [
            el("div", { class: "chl-group" }, [
              el("span", { class: "chl-line" }, [txt("```md")]),
              el("span", { class: "chl-line" }, [txt("")]),
              el("span", { class: "chl-line" }, [txt("end")]),
            ]),
          ]),
        ]);
        const body = el("div", { "data-hatch-assistant-message-body": "true" }, [
          el("p", {}, [
            el("a", { href: "javascript:alert(1)" }, [txt("bad link")]),
            txt(" and "),
            el("a", { href: "https://example.com/ok" }, [txt("ok link")]),
          ]),
          el("div", {}, [el("div", {}, [txt("markdown")]), pre]),
        ]);
        const msg = el("div", { "data-message-item": "true", "data-message-role": "assistant", "data-message-id": "a-l1" }, [body]);
        const sandbox = {
          window: {},
          location: { href: "https://muse.ai/thread/1234", pathname: "/thread/1234" },
          URL,
          document: {
            body: {},
            documentElement: {},
            querySelector: () => null,
            querySelectorAll: (s) => (s === '[data-message-item="true"]' ? [msg] : []),
          },
          MutationObserver: class {
            observe() {}
            disconnect() {}
          },
          setTimeout,
          clearTimeout,
        };
        capturedSnap = vm.runInNewContext(params.expression, sandbox);
        return { result: { value: capturedSnap } };
      }
      if (method === "Runtime.evaluate" && params.expression.includes("__kstudio_muse_snapshot")) {
        return { result: { value: capturedSnap } };
      }
      if (method === "Runtime.evaluate" && !params.expression.includes("shellReady") && params.expression.includes("Boolean(document.querySelector") && params.expression.includes("hatch-composer-stop-button")) {
        return { result: { value: false } };
      }
      return { result: { value: { url: "https://muse.ai/thread/1234", path: "/thread/1234", hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread" } } };
    },
  });

  const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-l1", settleQuietMs: 50 });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(() => transport.runTurn({ threadId: "1234", prompt: "l1", signal: ac.signal }, {}));
    assert.equal(
      capturedSnap.assistantItems[0].markdown,
      "bad link and [ok link](https://example.com/ok)\n\n````markdown\n```md\n\nend\n````",
    );
  } finally {
    await transport.close();
    await srv.close();
  }
});

test("H1/M5/M6/M7/L2: writable handshake, partial include ETag, busy PATCH 409, mid-body token rotate 401, and studio_set_title hardening", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-h1m5-"));
  const projDir = path.join(dir, "proj");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(projDir, { recursive: true });
  writeFileSync(path.join(projDir, "hello.txt"), "hello world\n", "utf8");

  let turnHook = null;
  const service = new MuseService({
    configDir: dir,
    token: GLOBAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    sf: {
      fsRequest: async (_node, req) => {
        if (req.op === "read") {
          return { ok: true, content_b64: readFileSync(path.join(projDir, "hello.txt")).toString("base64"), size: 12 };
        }
        return { ok: true, sha256: "abc123", bytes: 4 };
      },
    },
    transportFactory: () => ({
      isConnected: () => true,
      async reload() {},
      async test() {
        return { ok: true, vmIdPrefix: "chrome-cdp", latencyMs: 1, error: null };
      },
      async runTurn(req, cb) {
        if (turnHook) return turnHook(req, cb);
        return { threadId: "t-w-1", text: "ok" };
      },
      close() {},
    }),
  });

  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));

  const mcpCall = (token, body) =>
    app.request("/muse-mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

  try {
    const accRes = await (
      await app.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "Chrome W", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9230" }),
      })
    ).json();
    const accId = accRes.account.id;
    const tok = (
      await (await app.request(`/api/muse/accounts/${accId}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;

    turnHook = async () => {
      // M5: PATCH cleanMessageMode while turn is active -> 409
      const patchBusy = await app.request(`/api/muse/accounts/${accId}`, {
        method: "PATCH",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ cleanMessageMode: false }),
      });
      assert.equal(patchBusy.status, 409);

      // H1: writable clean turn blocks node_write before studio_get_context
      const blockedWrite = await (
        await mcpCall(tok, {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "node_write", arguments: { path: "new.txt", content: "x" } },
        })
      ).json();
      assert.equal(blockedWrite.result.isError, true);
      assert.match(blockedWrite.result.content[0].text, /studio_get_context/);

      // M7: partial include ["todos"] does NOT satisfy handshake or suppress node_read nudge
      const partialCtx = await (
        await mcpCall(tok, {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "studio_get_context", arguments: { include: ["todos"] } },
        })
      ).json();
      const parsedPartial = JSON.parse(partialCtx.result.content[0].text);
      assert.equal(parsedPartial.changed, true);
      assert.match(parsedPartial.todos, /OPEN_TODO/);
      assert.equal(parsedPartial.systemPrompt, undefined);

      // Partial ETag works independently
      const partialUnchanged = await (
        await mcpCall(tok, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "studio_get_context", arguments: { include: ["todos"], ifNoneMatch: parsedPartial.contextVersion } },
        })
      ).json();
      assert.equal(JSON.parse(partialUnchanged.result.content[0].text).changed, false);

      // Still blocked after partial read!
      const stillBlocked = await (
        await mcpCall(tok, {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "node_write", arguments: { path: "new.txt", content: "x" } },
        })
      ).json();
      assert.equal(stillBlocked.result.isError, true);

      // Read-only tool still receives nudge after partial read
      const readNudged = await (
        await mcpCall(tok, {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "node_read", arguments: { path: "hello.txt" } },
        })
      ).json();
      assert.match(readNudged.result.content[0].text, /studio_get_context/);

      // Full studio_get_context returns different version and unlocks handshake
      const fullCtx = await (
        await mcpCall(tok, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "studio_get_context", arguments: {} } })
      ).json();
      const parsedFull = JSON.parse(fullCtx.result.content[0].text);
      assert.notEqual(parsedFull.contextVersion, parsedPartial.contextVersion);

      const allowedWrite = await (
        await mcpCall(tok, {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "node_write", arguments: { path: "new.txt", content: "ok\n" } },
        })
      ).json();
      assert.equal(allowedWrite.result.isError, false);

      // L2: studio_set_title strips bidi/control chars and propagates applied: false
      const titleRes = await (
        await mcpCall(tok, {
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "studio_set_title", arguments: { title: "Safe\u202e\n\tTitle" } },
        })
      ).json();
      const parsedTitle = JSON.parse(titleRes.result.content[0].text);
      assert.equal(parsedTitle.ok, true);
      assert.equal(parsedTitle.applied, false);
      assert.equal(parsedTitle.title, "Safe Title");

      return { threadId: "t-w-1", text: "ok" };
    };

    await service.runTurn({
      sessionId: "s-w",
      turnId: "turn-w-1",
      accountId: accId,
      node: "vps",
      base: "proj",
      projectId: "proj-w",
      projectName: "WriteProj",
      prompt: "write file",
      fullSystemPromptContext: "SYS",
      fullWorkspaceSkillsContext: "SKILLS",
      todosContext: "OPEN_TODO",
      onSessionTitle: () => false,
      writable: true,
      autoApproveWrites: true,
      permissionMode: "acceptEdits",
      sf: {
        fsRequest: async (_node, req) => {
          if (req.op === "read") {
            if (req.path.endsWith("new.txt")) {
              return { ok: false, error: "ENOENT: no such file or directory" };
            }
            return { ok: true, content_b64: readFileSync(path.join(projDir, "hello.txt")).toString("base64"), size: 12 };
          }
          return { ok: true, sha256: "abc123", bytes: 3 };
        },
      },
      emit: () => {},
      signal: new AbortController().signal,
    });

    // L2/Fix #3: missing onSessionTitle returns applied: false (reason: title_already_set) for valid titles,
    // while empty/invalid titles and subagent turns still return isError: true.
    turnHook = async () => {
      const noCb = await (
        await mcpCall(tok, {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "studio_set_title", arguments: { title: "NoCb" } },
        })
      ).json();
      assert.equal(noCb.result.isError, false);
      const parsedNoCb = JSON.parse(noCb.result.content[0].text);
      assert.equal(parsedNoCb.ok, true);
      assert.equal(parsedNoCb.applied, false);
      assert.equal(parsedNoCb.reason, "title_already_set");
      assert.equal(parsedNoCb.title, "NoCb");

      const emptyTitle = await (
        await mcpCall(tok, {
          jsonrpc: "2.0",
          id: 91,
          method: "tools/call",
          params: { name: "studio_set_title", arguments: { title: "   " } },
        })
      ).json();
      assert.equal(emptyTitle.result.isError, true);
      return { threadId: "t-w-2", text: "ok" };
    };
    await service.runTurn({
      sessionId: "s-w2",
      turnId: "turn-w-2",
      accountId: accId,
      node: "vps",
      base: "proj",
      projectId: "proj-w",
      projectName: "WriteProj",
      prompt: "no cb",
      writable: false,
      sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
      emit: () => {},
      signal: new AbortController().signal,
    });

    turnHook = async () => {
      const subRes = await (
        await mcpCall(tok, {
          jsonrpc: "2.0",
          id: 92,
          method: "tools/call",
          params: { name: "studio_set_title", arguments: { title: "SubTitle" } },
        })
      ).json();
      assert.equal(subRes.result.isError, true);
      return { threadId: "t-w-sub", text: "ok" };
    };
    await service.runTurn({
      sessionId: "s-w-sub",
      turnId: "turn-w-sub",
      accountId: accId,
      node: "vps",
      base: "proj",
      projectId: "proj-w",
      projectName: "WriteProj",
      prompt: "sub title",
      writable: false,
      isSubagent: true,
      sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
      emit: () => {},
      signal: new AbortController().signal,
    });

    // M6: rotating token while reading request body invalidates tools/call with 401
    const enc = new TextEncoder();
    let controllerRef = null;
    const stream = new ReadableStream({
      start(controller) {
        controllerRef = controller;
        controller.enqueue(enc.encode('{"jsonrpc":"2.0","id":10,'));
      },
    });
    const req = new Request(`http://${HOST}/muse-mcp`, {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${tok}` },
      body: stream,
      duplex: "half",
    });
    const reqPromise = app.fetch(req);
    await delay(20);
    await app.request(`/api/muse/accounts/${accId}/token/rotate`, { method: "POST", headers: { host: HOST } });
    controllerRef.enqueue(enc.encode('"method":"tools/call","params":{"name":"studio_get_context","arguments":{}}}'));
    controllerRef.close();
    const m6Res = await reqPromise;
    assert.equal(m6Res.status, 401);
  } finally {
    await service.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconciles optimistic->server user data-message-id in-place when prompt matches, while still flagging mismatched replacement", async () => {
  const tid = "ffffffff-ffff-4fff-8fff-ffffffffffff";
  const curUrl = `https://muse.ai/thread/${tid}`;
  const curPath = `/thread/${tid}`;
  let bridgeToken = "";
  let mode = "match";
  const foreignEvents = [];
  const ackEvents = [];

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false },
            },
          };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          return {
            result: {
              value: { bridgeToken, url: curUrl, path: curPath, threadId: tid, routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0, userItems: [], assistantItems: [] },
            },
          };
        }
        if (expr.includes("chat_send_message") && expr.includes(".click()")) {
          setTimeout(() => {
            emit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify({
                bridgeToken, url: curUrl, path: curPath, threadId: tid, routeKey: "thread",
                slotState: "open", hasStop: true, hasLogin: false, connStatus: "", unreadCount: 0,
                userItems: [{ id: "optimistic-1", busy: true, textPreview: "hi" }],
                assistantItems: [],
              }),
            });
          }, 15);
          setTimeout(() => {
            emit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify({
                bridgeToken, url: curUrl, path: curPath, threadId: tid, routeKey: "thread",
                slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                userItems: [
                  {
                    id: mode === "match" ? "srv-uuid-1" : "srv-uuid-foreign",
                    busy: false,
                    textPreview: mode === "match" ? "hi" : "injected foreign prompt",
                  },
                ],
                assistantItems: [
                  { id: "a-1", turnId: "t-1", busy: false, streaming: false, markdown: "pong", imageSrcs: [] },
                ],
              }),
            });
          }, 55);
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) {
          return {
            result: {
              value: {
                bridgeToken, url: curUrl, path: curPath, threadId: tid, routeKey: "thread",
                slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                userItems: [
                  {
                    id: mode === "match" ? "srv-uuid-1" : "srv-uuid-foreign",
                    busy: false,
                    textPreview: mode === "match" ? "hi" : "injected foreign prompt",
                  },
                ],
                assistantItems: [
                  { id: "a-1", turnId: "t-1", busy: false, streaming: false, markdown: "pong", imageSrcs: [] },
                ],
              },
            },
          };
        }
        return { result: { value: true } };
      }
      return {};
    },
  });

  const transport = new ChromeCdpMuseTransport({
    cdpUrl: srv.cdpUrl,
    accountId: "acc-reconcile",
    settleQuietMs: 80,
    onForeignActivity: (ev) => foreignEvents.push(ev),
  });
  try {
    // 1. Matching prompt -> reconciled in-place, zero foreign events, ack emitted for srv-uuid-1
    const res1 = await transport.runTurn(
      { threadId: tid, prompt: "hi", signal: new AbortController().signal },
      { onUserMessageAck: (ack) => ackEvents.push(ack) },
    );
    assert.equal(res1.text, "pong");
    assert.equal(foreignEvents.length, 0);
    assert.ok(ackEvents.some((a) => a.messageId === "srv-uuid-1"));

    // 2. Mismatched prompt -> still flagged as foreign_message
    mode = "mismatch";
    foreignEvents.length = 0;
    await transport.runTurn(
      { threadId: tid, prompt: "hi", signal: new AbortController().signal },
      {},
    );
    assert.equal(foreignEvents.length, 1);
    assert.equal(foreignEvents[0].messageId, "srv-uuid-foreign");
  } finally {
    await transport.close();
    await srv.close();
  }
});

test("Issue #1: settle gate waits while browser-task card is Working and includes follow-up bubble after Completed", async () => {
  const tid = "12121212-1212-4121-8121-121212121212";
  const curUrl = `https://muse.ai/thread/${tid}`;
  const curPath = `/thread/${tid}`;
  let bridgeToken = "";
  const statuses = [];

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false },
            },
          };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          return {
            result: {
              value: { bridgeToken, url: curUrl, path: curPath, threadId: tid, routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0, userItems: [], assistantItems: [] },
            },
          };
        }
        if (expr.includes("chat_send_message") && expr.includes(".click()")) {
          // 1. Interim bubble + Working browser-task card with hasStop=false
          setTimeout(() => {
            emit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify({
                bridgeToken, url: curUrl, path: curPath, threadId: tid, routeKey: "thread",
                slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                userItems: [{ id: "u1", busy: false, textPreview: "check link" }],
                assistantItems: [
                  { id: "a1", turnId: "t1", busy: false, streaming: false, markdown: "Để tao mở link", imageSrcs: [] },
                  { id: "browser-task:123", turnId: "t1", busy: true, streaming: false, isBgTask: true, markdown: "", imageSrcs: [] },
                ],
              }),
            });
          }, 15);
          // 2. Task flips to Completed (still within cooldown)
          setTimeout(() => {
            emit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify({
                bridgeToken, url: curUrl, path: curPath, threadId: tid, routeKey: "thread",
                slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                userItems: [{ id: "u1", busy: false, textPreview: "check link" }],
                assistantItems: [
                  { id: "a1", turnId: "t1", busy: false, streaming: false, markdown: "Để tao mở link", imageSrcs: [] },
                  { id: "browser-task:123", turnId: "t1", busy: false, streaming: false, isBgTask: true, markdown: "", imageSrcs: [] },
                ],
              }),
            });
          }, 180);
          // 3. Follow-up summary bubble arrives after task Completed -> unlocks settle immediately after settleQuietMs
          setTimeout(() => {
            emit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify({
                bridgeToken, url: curUrl, path: curPath, threadId: tid, routeKey: "thread",
                slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                userItems: [{ id: "u1", busy: false, textPreview: "check link" }],
                assistantItems: [
                  { id: "a1", turnId: "t1", busy: false, streaming: false, markdown: "Để tao mở link", imageSrcs: [] },
                  { id: "browser-task:123", turnId: "t1", busy: false, streaming: false, isBgTask: true, markdown: "", imageSrcs: [] },
                  { id: "a2", turnId: "t1", busy: false, streaming: false, markdown: "xong cái Shorts", imageSrcs: [] },
                ],
              }),
            });
          }, 290);
          return { result: { value: true } };
        }
        return { result: { value: true } };
      }
      return {};
    },
  });

  const transport = new ChromeCdpMuseTransport({
    cdpUrl: srv.cdpUrl,
    accountId: "acc-bgtask",
    settleQuietMs: 60,
    bgTaskPostCooldownMs: 400,
  });
  try {
    const res = await transport.runTurn(
      { threadId: tid, prompt: "check link", signal: new AbortController().signal },
      { onStatus: (s) => statuses.push(s) },
    );
    assert.equal(res.text, "Để tao mở link\n\nxong cái Shorts");
    assert.ok(statuses.includes("Muse đang chạy tác vụ nền..."));
  } finally {
    await transport.close();
    await srv.close();
  }
});

test("Issue #1 & #2: bridge detects Working vs Completed browser-task and formats nested data-hatch-code-block with data-lang", async () => {
  let capturedSnap = null;
  const srv = await createFakeCdpServer({
    onCommand: (method, params) => {
      if (
        method === "Runtime.evaluate" &&
        params.expression.includes("__kstudio_muse_bridge_cleanup") &&
        !params.expression.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")
      ) {
        const el = (tag, attrs = {}, children = [], textVal = "") => {
          const node = {
            nodeType: 1,
            tagName: tag.toUpperCase(),
            attributes: { ...attrs },
            className: attrs.class || "",
            childNodes: [...children],
            get children() {
              return this.childNodes.filter((c) => c.nodeType === 1);
            },
            nextElementSibling: null,
            previousElementSibling: null,
            parentElement: null,
            hasAttribute: (k) => k in node.attributes,
            getAttribute: (k) => (k in node.attributes ? node.attributes[k] : null),
            setAttribute: (k, v) => {
              node.attributes[k] = String(v);
              if (k === "class") node.className = String(v);
            },
            contains(other) {
              let cur = other;
              while (cur) {
                if (cur === this) return true;
                cur = cur.parentElement;
              }
              return false;
            },
            get textContent() {
              if (textVal) return textVal;
              return this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
            },
            get innerText() {
              return this.textContent;
            },
            closest: () => null,
            remove() {
              const p = this.parentElement;
              if (!p) return;
              p.childNodes = p.childNodes.filter((c) => c !== this);
              p._relink?.();
              this.parentElement = null;
            },
            _relink() {
              const els = this.children;
              for (let i = 0; i < els.length; i++) {
                els[i].parentElement = this;
                els[i].previousElementSibling = els[i - 1] ?? null;
                els[i].nextElementSibling = els[i + 1] ?? null;
              }
            },
            cloneNode() {
              const copy = el(
                tag,
                { ...this.attributes },
                this.childNodes.map((c) =>
                  c.nodeType === 3 ? { nodeType: 3, nodeValue: c.nodeValue } : c.cloneNode(),
                ),
                textVal,
              );
              return copy;
            },
            querySelectorAll(sel) {
              const out = [];
              const walk = (n) => {
                for (const c of n.children || []) {
                  if (sel === ".chl-line" && (c.className || "").split(/\s+/).includes("chl-line")) out.push(c);
                  if (sel === "[data-copy-exclude]" && c.hasAttribute("data-copy-exclude")) out.push(c);
                  if (sel === "[aria-busy]" && c.hasAttribute("aria-busy")) out.push(c);
                  walk(c);
                }
              };
              walk(this);
              return out;
            },
            querySelector(sel) {
              const walkFind = (n, pred) => {
                for (const c of n.children || []) {
                  if (pred(c)) return c;
                  const deep = walkFind(c, pred);
                  if (deep) return deep;
                }
                return null;
              };
              if (sel === "pre") return walkFind(this, (c) => c.tagName === "PRE");
              if (sel === "code") return walkFind(this, (c) => c.tagName === "CODE");
              if (sel === "[data-lang]") return walkFind(this, (c) => c.hasAttribute("data-lang"));
              if (sel === ":scope > pre") return this.children.find((c) => c.tagName === "PRE") ?? null;
              if (sel === '[data-hatch-assistant-message-body="true"]')
                return walkFind(this, (c) => c.hasAttribute("data-hatch-assistant-message-body"));
              if (sel === '[data-hatch-plain-text="true"]')
                return walkFind(this, (c) => c.hasAttribute("data-hatch-plain-text"));
              return null;
            },
          };
          node._relink();
          return node;
        };
        const txt = (s) => ({ nodeType: 3, nodeValue: s, textContent: s });

        // Nested Muse code DOM: data-hatch-code-block > [div(data-copy-exclude=true json), div(data-lang=json) > div > div > pre.chl > code]
        const pre = el("pre", { class: "chl" }, [
          el("code", {}, [
            el("div", { class: "chl-group" }, [
              el("span", { class: "chl-line" }, [txt("{")]),
              el("span", { class: "chl-line" }, [txt('  "name": "demo"')]),
              el("span", { class: "chl-line" }, [txt("}")]),
            ]),
          ]),
        ]);
        const codeBlock = el("div", { class: "hatch-md-code", "data-hatch-code-block": "true" }, [
          el("div", { "data-copy-exclude": "true" }, [txt("json")]),
          el("div", { class: "ur-sm-code", "data-lang": "json" }, [
            el("div", {}, [el("div", {}, [pre])]),
          ]),
        ]);
        // L1: copy-excluded header ONLY (no data-lang) must still preserve label before removal
        const preNoDataLang = el("pre", { class: "chl" }, [
          el("code", {}, [el("span", { class: "chl-line" }, [txt("echo hi")])]),
        ]);
        const codeCopyExclOnly = el("div", { "data-hatch-code-block": "true" }, [
          el("div", { "data-copy-exclude": "true" }, [txt("bash")]),
          el("div", {}, [preNoDataLang]),
        ]);
        // L1: data-lang on outer wrapper >3 ancestors above <pre>
        const preDeep = el("pre", { class: "chl" }, [
          el("code", {}, [el("span", { class: "chl-line" }, [txt("SELECT 1;")])]),
        ]);
        const codeDeepLang = el("div", { "data-hatch-code-block": "true", "data-lang": "sql" }, [
          el("div", {}, [el("div", {}, [el("div", {}, [el("div", {}, [preDeep])])])]),
        ]);
        // M5: multi-<pre> wrapper with sibling prose & copy-exclude header preserves both blocks, languages & commentary
        const multiPre = el("div", { "data-hatch-code-block": "true" }, [
          el("div", { "data-copy-exclude": "true" }, [txt("sh")]),
          el("pre", {}, [el("code", {}, [txt("cmd1")])]),
          el("p", {}, [txt("then run:")]),
          el("pre", {}, [el("code", {}, [txt("cmd2")])]),
        ]);
        // M5: non-language short sibling "Warning" inside wrapper must be preserved (NOT stripped as metadata)
        const warningWrapper = el("div", { "data-hatch-code-block": "true", "data-lang": "sh" }, [
          el("div", {}, [txt("Warning")]),
          el("div", {}, [el("pre", {}, [el("code", {}, [txt("rm -rf tmp")])])]),
        ]);
        // M5: direct text node sibling inside wrapper ("Caution<pre>...") must also be preserved
        const directTextWrapper = el("div", { "data-hatch-code-block": "true" }, [
          txt("Caution"),
          el("pre", {}, [el("code", {}, [txt("echo x")])]),
        ]);
        // L1: empty [data-copy-exclude data-lang="py"] header sibling preserves language before removal
        const emptyAttrHeader = el("div", { "data-hatch-code-block": "true" }, [
          el("div", { "data-copy-exclude": "true", "data-lang": "py" }, []),
          el("pre", {}, [el("code", {}, [txt("print(1)")])]),
        ]);
        // M6: code block nested inside <ul><li> and <ol><li> (1. = 3 spaces, 10. = 4 spaces)
        const listCode = el("ul", {}, [
          el("li", {}, [
            txt("Step 1:"),
            el("div", { "data-hatch-code-block": "true", "data-lang": "js" }, [
              el("div", {}, [el("pre", {}, [el("code", {}, [txt("const x = 1;")])])]),
            ]),
          ]),
        ]);
        const orderedListCode = el("ol", {}, [
          el("li", {}, [
            txt("First:"),
            el("div", { "data-hatch-code-block": "true", "data-lang": "js" }, [
              el("div", {}, [el("pre", {}, [el("code", {}, [txt("const a = 1;")])])]),
            ]),
          ]),
        ]);
        const msgCode = el("div", { "data-message-item": "true", "data-message-role": "assistant", "data-message-id": "a-code" }, [
          el("div", { "data-hatch-assistant-message-body": "true" }, [
            el("p", {}, [txt("File:")]),
            codeBlock,
            codeCopyExclOnly,
            codeDeepLang,
            multiPre,
            warningWrapper,
            directTextWrapper,
            emptyAttrHeader,
            listCode,
            orderedListCode,
          ]),
        ]);
        const msgWorking = el("div", { "data-message-item": "true", "data-message-role": "assistant", "data-message-id": "browser-task:1" }, [
          el("div", {}, [txt("Browser\nWorking · Investigate error\nOpen browser")]),
        ]);
        const msgDone = el("div", { "data-message-item": "true", "data-message-role": "assistant", "data-message-id": "browser-task:2" }, [
          el("div", {}, [txt("Browser\nCompleted · Explain video\nOpen preview")]),
        ]);
        // H4: Completed followed by "Running tests" must stay terminal; unrecognized status must stay null
        const msgCompletedThenRunning = el("div", { "data-message-item": "true", "data-message-role": "assistant", "data-message-id": "browser-task:3" }, [
          el("div", {}, [txt("Browser\nCompleted\nRunning tests")]),
        ]);
        const msgUnknownTask = el("div", { "data-message-item": "true", "data-message-role": "assistant", "data-message-id": "browser-task:4" }, [
          el("div", {}, [txt("Browser\nInitializing...")]),
        ]);
        // H4: normal presentation assistant & user messages containing "The server is running" must NOT be busy
        const msgNormalPres = el("div", {
          "data-message-item": "true",
          "data-message-role": "assistant",
          "data-message-id": "a-pres",
          "data-message-has-presentation": "true",
        }, [
          el("div", { "data-hatch-assistant-message-body": "true" }, [el("p", {}, [txt("The server is running fine.")])]),
        ]);
        const msgUserPres = el("div", {
          "data-message-item": "true",
          "data-message-role": "user",
          "data-message-id": "u-pres",
          "data-message-has-presentation": "true",
        }, [
          el("div", {}, [txt("You: The server is running")]),
        ]);
        const sandbox = {
          window: {},
          location: { href: "https://muse.ai/thread/1234", pathname: "/thread/1234" },
          URL,
          document: {
            body: {},
            documentElement: {},
            querySelector: () => null,
            querySelectorAll: (s) =>
              s === '[data-message-item="true"]'
                ? [msgCode, msgWorking, msgDone, msgCompletedThenRunning, msgUnknownTask, msgNormalPres, msgUserPres]
                : [],
          },
          MutationObserver: class {
            observe() {}
            disconnect() {}
          },
          setTimeout,
          clearTimeout,
        };
        capturedSnap = vm.runInNewContext(params.expression, sandbox);
        return { result: { value: capturedSnap } };
      }
      if (method === "Runtime.evaluate" && params.expression.includes("__kstudio_muse_snapshot")) {
        return { result: { value: capturedSnap } };
      }
      if (method === "Runtime.evaluate" && !params.expression.includes("shellReady") && params.expression.includes("Boolean(document.querySelector") && params.expression.includes("hatch-composer-stop-button")) {
        return { result: { value: false } };
      }
      return { result: { value: { url: "https://muse.ai/thread/1234", path: "/thread/1234", hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false } } };
    },
  });

  const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-code-bg", settleQuietMs: 50, existingThreadHydrateMs: 0 });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(() => transport.runTurn({ threadId: "1234", prompt: "test", signal: ac.signal }, {}));
    const codeItem = capturedSnap.assistantItems.find((a) => a.id === "a-code");
    const workItem = capturedSnap.assistantItems.find((a) => a.id === "browser-task:1");
    const doneItem = capturedSnap.assistantItems.find((a) => a.id === "browser-task:2");
    const doneRunItem = capturedSnap.assistantItems.find((a) => a.id === "browser-task:3");
    const unknownItem = capturedSnap.assistantItems.find((a) => a.id === "browser-task:4");
    const presItem = capturedSnap.assistantItems.find((a) => a.id === "a-pres");
    const userPresItem = capturedSnap.userItems.find((u) => u.id === "u-pres");

    assert.ok(codeItem.markdown.includes('File:\n\n```json\n{\n  "name": "demo"\n}\n```'));
    assert.ok(codeItem.markdown.includes("```bash\necho hi\n```"));
    assert.ok(codeItem.markdown.includes("```sql\nSELECT 1;\n```"));
    assert.ok(codeItem.markdown.includes("```sh\ncmd1\n```"));
    assert.ok(codeItem.markdown.includes("then run:"));
    assert.ok(codeItem.markdown.includes("cmd2"));
    assert.ok(codeItem.markdown.includes("Warning"));
    assert.ok(codeItem.markdown.includes("rm -rf tmp"));
    assert.ok(codeItem.markdown.includes("Caution"));
    assert.ok(codeItem.markdown.includes("echo x"));
    assert.ok(codeItem.markdown.includes("```py\nprint(1)\n```"));
    assert.ok(codeItem.markdown.includes("- Step 1:\n  ```js\n  const x = 1;\n  ```"));
    assert.ok(codeItem.markdown.includes("1. First:\n   ```js\n   const a = 1;\n   ```"));

    assert.equal(workItem.isBgTask, true);
    assert.equal(workItem.bgTaskState, "working");
    assert.equal(workItem.busy, true);
    assert.equal(doneItem.isBgTask, true);
    assert.equal(doneItem.bgTaskState, "terminal");
    assert.equal(doneItem.busy, false);
    assert.equal(doneRunItem.bgTaskState, "terminal");
    assert.equal(doneRunItem.busy, false);
    assert.equal(unknownItem.bgTaskState, null);
    assert.equal(unknownItem.busy, false);
    assert.equal(presItem.isBgTask, false);
    assert.equal(presItem.busy, false);
    assert.equal(userPresItem.busy, false);
    // N2: composer-root fallback selector must stay present
    assert.ok(MUSE_DOM_SELECTORS.sendBtn.includes('[data-hatch-composer-root="true"] button[data-pel-click="chat_send_message"]'));
  } finally {
    await transport.close();
    await srv.close();
  }
});

test("Issue #3: studio_get_context strips '(with leaseToken)' hints in cleanMessageMode", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-hint-"));
  let turnHook = null;
  const service = new MuseService({
    configDir: dir,
    token: GLOBAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
    transportFactory: () => ({
      isConnected: () => true,
      async reload() {},
      async test() {
        return { ok: true, vmIdPrefix: "chrome-cdp", latencyMs: 1, error: null };
      },
      async runTurn(req, cb) {
        if (turnHook) return turnHook(req, cb);
        return { threadId: "t-hint", text: "ok" };
      },
      close() {},
    }),
  });
  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));

  try {
    const accRes = await (
      await app.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "Chrome H", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9235" }),
      })
    ).json();
    const accId = accRes.account.id;
    const tok = (
      await (await app.request(`/api/muse/accounts/${accId}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;

    turnHook = async () => {
      const res = await (
        await app.request("/muse-mcp", {
          method: "POST",
          headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${tok}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "studio_get_context", arguments: {} } }),
        })
      ).json();
      const parsed = JSON.parse(res.result.content[0].text);
      assert.doesNotMatch(parsed.workspaceSkills, /leaseToken/i);
      assert.match(parsed.workspaceSkills, /skill_list/);
      assert.doesNotMatch(parsed.mcpContext, /leaseToken/i);
      assert.doesNotMatch(parsed.todos, /leaseToken/i);
      assert.match(parsed.todos, /mode="merge"/);
      return { threadId: "t-hint", text: "ok" };
    };
    await service.runTurn({
      sessionId: "s-hint",
      turnId: "turn-hint-1",
      accountId: accId,
      node: "vps",
      base: "proj",
      projectId: "proj-h",
      projectName: "HintProj",
      prompt: "ctx",
      fullWorkspaceSkillsContext: "Use `skill_list` on connector `k-studio` (with `leaseToken`) to load skills.",
      fullMcpContext: "Call tools (luôn kèm leaseToken).",
      todosContext: "Update via `todo_write` (`mode=\"merge\"`, with `leaseToken`).",
      writable: false,
      sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
      emit: () => {},
      signal: new AbortController().signal,
    });
  } finally {
    await service.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ChromeCdpMuseTransport retries Send with trusted CDP mouse click when synthetic click leaves draft unsent", async () => {
  let curUrl = "https://muse.ai/";
  let curPath = "/";
  let curRouteKey = "main";
  let lastEmit = null;
  let bridgeToken = "";
  let syntheticSendClicks = 0;
  let sendChecks = 0;
  let accepted = false;
  const mouseEvents = [];
  const threadUuid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  const makeSnap = (over = {}) => ({
    bridgeToken,
    url: curUrl,
    path: curPath,
    threadId: curPath.startsWith(`/thread/${threadUuid}`) ? threadUuid : null,
    routeKey: curRouteKey,
    slotState: "closed",
    hasStop: false,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    userItems: [],
    assistantItems: [],
    ...over,
  });

  const emitAcceptedFlow = () => {
    curPath = `/thread/${threadUuid}`;
    curUrl = `https://muse.ai/thread/${threadUuid}`;
    curRouteKey = "thread";
    setTimeout(() => {
      lastEmit?.("Runtime.bindingCalled", {
        name: "__kstudio_dom_event",
        payload: JSON.stringify(
          makeSnap({
            slotState: "open",
            hasStop: true,
            userItems: [{ id: "u-retry-1", busy: false, textPreview: "ping retry" }],
            assistantItems: [
              { id: "a-retry-1", turnId: "t-retry", busy: true, streaming: true, markdown: "retry", imageSrcs: [] },
            ],
          }),
        ),
      });
    }, 20);
    setTimeout(() => {
      lastEmit?.("Runtime.bindingCalled", {
        name: "__kstudio_dom_event",
        payload: JSON.stringify(
          makeSnap({
            slotState: "closed",
            hasStop: false,
            userItems: [{ id: "u-retry-1", busy: false, textPreview: "ping retry" }],
            assistantItems: [
              { id: "a-retry-1", turnId: "t-retry", busy: false, streaming: false, markdown: "retry ok", imageSrcs: [] },
            ],
          }),
        ),
      });
    }, 60);
  };

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      lastEmit = emit;
      if (method === "Input.dispatchMouseEvent") {
        mouseEvents.push({ type: params.type, x: params.x, y: params.y });
        if (params.type === "mouseReleased" && params.x === 1291 && params.y === 775 && !accepted) {
          accepted = true;
          emitAcceptedFlow();
        }
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: {
                url: curUrl,
                path: curPath,
                hasLogin: false,
                shellReady: true,
                hasTextarea: true,
                hasComposeBtn: true,
                routeKey: curRouteKey,
                msgCount: 0,
                hasStop: false,
              },
            },
          };
        }
        if (expr.includes("MUSE_DOM_SELECTORS") || expr.includes("__kstudio_muse_bridge_cleanup")) {
          if (expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            return { result: { value: undefined } };
          }
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          return { result: { value: makeSnap() } };
        }
        if (expr.includes("window.__kstudio_muse_snapshot")) {
          return {
            result: {
              value: accepted
                ? makeSnap({
                    userItems: [{ id: "u-retry-1", busy: false, textPreview: "ping retry" }],
                    assistantItems: [
                      {
                        id: "a-retry-1",
                        turnId: "t-retry",
                        busy: false,
                        streaming: false,
                        markdown: "retry ok",
                        imageSrcs: [],
                      },
                    ],
                  })
                : makeSnap(),
            },
          };
        }
        if (expr.includes("hatch-chat-compose") && expr.includes(".click()")) {
          curPath = "/thread/new";
          curUrl = "https://muse.ai/thread/new";
          curRouteKey = "draft";
          return { result: { value: true } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) {
          return { result: { value: { ok: true, msgCount: 0 } } };
        }
        if (expr.includes("__kstudio_wait_send_ready")) {
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_check_send_accepted")) {
          sendChecks += 1;
          return {
            result: {
              value: accepted
                ? { status: "accepted" }
                : {
                    status: "pending",
                    taMissing: false,
                    slotOpen: true,
                    sendEnabled: true,
                    draftMatches: true,
                    hasRect: sendChecks > 1,
                    x: 1291,
                    y: 775,
                  },
            },
          };
        }
        if (expr.includes("chat_send_message") && expr.includes(".click()")) {
          syntheticSendClicks += 1;
          return { result: { value: true } };
        }
        return { result: { value: { url: curUrl, title: "Chat — Muse" } } };
      }
      return {};
    },
  });

  const transport = new ChromeCdpMuseTransport({
    cdpUrl: srv.cdpUrl,
    accountId: "acc-retry",
    settleQuietMs: 120,
    promotionGraceMs: 250,
  });
  try {
    const res = await transport.runTurn(
      { threadId: null, prompt: "ping retry", signal: new AbortController().signal },
      {},
    );
    assert.equal(syntheticSendClicks, 1);
    const pressed = mouseEvents.filter((e) => e.type === "mousePressed" && e.x === 1291 && e.y === 775);
    const released = mouseEvents.filter((e) => e.type === "mouseReleased" && e.x === 1291 && e.y === 775);
    assert.equal(pressed.length, 1);
    assert.equal(released.length, 1);
    assert.equal(res.threadId, threadUuid);
    assert.equal(res.text, "retry ok");
  } finally {
    await transport.close();
    await srv.close();
  }
});

test("H1/H2/H3/M3: late acceptance prevents double-send, taMissing not accepted, navigation/draft_modified abort without wiping draft", async () => {
  const tid = "bbbbbbbb-1111-4222-8333-444444444444";
  const makeSnap = (bridgeToken, over = {}) => ({
    bridgeToken,
    url: `https://muse.ai/thread/${tid}`,
    path: `/thread/${tid}`,
    threadId: tid,
    routeKey: "thread",
    slotState: "open",
    hasStop: false,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    userItems: [],
    assistantItems: [],
    ...over,
  });

  // Case 1 (H1 + H3): initial click -> taMissing during poll -> accepted right on pre-retry check => zero duplicate click
  {
    let bridgeToken = "";
    let checkCalls = 0;
    let mouseClicks = 0;
    let syntheticClicks = 0;
    let emitRef = null;
    const srv = await createFakeCdpServer({
      getUrl: () => `https://muse.ai/thread/${tid}`,
      onCommand: (method, params, { emit }) => {
        emitRef = emit;
        if (method === "Input.dispatchMouseEvent") {
          if (params.type === "mousePressed") mouseClicks += 1;
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return { result: { value: { url: `https://muse.ai/thread/${tid}`, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false } } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return { result: { value: makeSnap(bridgeToken) } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) return { result: { value: { ok: true, msgCount: 0 } } };
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            checkCalls += 1;
            if (checkCalls <= 2) {
              return { result: { value: { status: "pending", taMissing: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 } } };
            }
            if (checkCalls <= 12) {
              // H3: taMissing must NEVER be treated as accepted
              return { result: { value: { status: "pending", taMissing: true, slotOpen: false, sendEnabled: false, draftMatches: false, hasRect: false, x: 0, y: 0 } } };
            }
            setTimeout(() => {
              emitRef?.("Runtime.bindingCalled", {
                name: "__kstudio_dom_event",
                payload: JSON.stringify(makeSnap(bridgeToken, {
                  userItems: [{ id: "u1", busy: false, textPreview: "late ok", domIndex: 0 }],
                  assistantItems: [{ id: "a1", turnId: "t1", busy: false, streaming: false, domIndex: 1, markdown: "done late", imageSrcs: [] }],
                })),
              });
            }, 20);
            return { result: { value: { status: "accepted" } } };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            syntheticClicks += 1;
            return { result: { value: true } };
          }
        }
        return { result: { value: true } };
      },
    });
    const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-h1", settleQuietMs: 60 });
    try {
      const res = await transport.runTurn({ threadId: tid, prompt: "late ok", signal: new AbortController().signal }, {});
      assert.equal(mouseClicks, 1);
      assert.equal(syntheticClicks, 0);
      assert.equal(res.text, "done late");
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // Case 2 (H2 + M3): draft_modified aborts cleanly and NEVER clears user's draft
  {
    let bridgeToken = "";
    let cleared = 0;
    let mouseClicks = 0;
    const srv = await createFakeCdpServer({
      getUrl: () => `https://muse.ai/thread/${tid}`,
      onCommand: (method, params) => {
        if (method === "Input.dispatchMouseEvent") {
          if (params.type === "mousePressed") mouseClicks += 1;
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("deleteContentBackward")) {
            cleared += 1;
            return { result: { value: true } };
          }
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return { result: { value: { url: `https://muse.ai/thread/${tid}`, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false } } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return { result: { value: makeSnap(bridgeToken) } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) return { result: { value: { ok: true, msgCount: 0 } } };
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            return { result: { value: { status: "draft_modified" } } };
          }
        }
        return { result: { value: true } };
      },
    });
    const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-m3", settleQuietMs: 60 });
    try {
      await assert.rejects(
        () => transport.runTurn({ threadId: tid, prompt: "orig draft", signal: new AbortController().signal }, {}),
        /Draft trên composer đã bị thay đổi/,
      );
      assert.equal(mouseClicks, 0);
      assert.equal(cleared, 0);
    } finally {
      await transport.close();
      await srv.close();
    }
  }
});

test("H4/H5/M1/M2/L3: terminal bg cooldown with pre-existing interim, empty terminal settle, watchdog timeout & late-hydrated history", async () => {
  const tid = "cccccccc-1111-4222-8333-444444444444";
  const makeSnap = (bridgeToken, over = {}) => ({
    bridgeToken,
    url: `https://muse.ai/thread/${tid}`,
    path: `/thread/${tid}`,
    threadId: tid,
    routeKey: "thread",
    slotState: "closed",
    hasStop: false,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    userItems: [],
    assistantItems: [],
    ...over,
  });

  // Case 1 (M1 + L3 + H5): task first appears already terminal + pre-existing interim bubble holds for cooldown, excludes domIndex < sentUserDomIndex
  {
    let bridgeToken = "";
    let emitRef = null;
    let sendAt = 0;
    const srv = await createFakeCdpServer({
      getUrl: () => `https://muse.ai/thread/${tid}`,
      onCommand: (method, params, { emit }) => {
        emitRef = emit;
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return { result: { value: { url: `https://muse.ai/thread/${tid}`, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false } } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return { result: { value: makeSnap(bridgeToken) } };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            sendAt = Date.now();
            const payload = () =>
              JSON.stringify(makeSnap(bridgeToken, {
                userItems: [{ id: "u-now", busy: false, textPreview: "run bg", domIndex: 2 }],
                assistantItems: [
                  // H5: stale history with domIndex < sentUserDomIndex must be excluded
                  { id: "a-old-late", turnId: "t0", busy: false, streaming: false, domIndex: 1, markdown: "OLD STALE", imageSrcs: [] },
                  // M1: terminal bg task + interim bubble already present at same moment must NOT skip cooldown
                  { id: "browser-task:term1", turnId: "t1", busy: false, streaming: false, isBgTask: true, bgTaskState: "terminal", domIndex: 3, markdown: "", imageSrcs: [] },
                  { id: "a-interim", turnId: "t1", busy: false, streaming: false, domIndex: 4, markdown: "interim", imageSrcs: [] },
                ],
              }));
            setTimeout(() => {
              emitRef?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: payload() });
            }, 15);
            // L3: emit second identical snapshot past settleQuietMs to prove cooldown (not heartbeat) holds turn
            setTimeout(() => {
              emitRef?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: payload() });
            }, 150);
            return { result: { value: true } };
          }
        }
        return { result: { value: true } };
      },
    });
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-m1",
      settleQuietMs: 50,
      bgTaskPostCooldownMs: 650,
    });
    try {
      const res = await transport.runTurn({ threadId: tid, prompt: "run bg", signal: new AbortController().signal }, {});
      const elapsed = Date.now() - sendAt;
      assert.ok(elapsed >= 600, `expected cooldown hold >=600ms (>500ms heartbeat), got ${elapsed}ms`);
      assert.equal(res.text, "interim");
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // Case 2 (M2): empty terminal browser-task with no Stop settles after cooldown
  {
    let bridgeToken = "";
    let emitRef = null;
    const srv = await createFakeCdpServer({
      getUrl: () => `https://muse.ai/thread/${tid}`,
      onCommand: (method, params, { emit }) => {
        emitRef = emit;
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return { result: { value: { url: `https://muse.ai/thread/${tid}`, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false } } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return { result: { value: makeSnap(bridgeToken) } };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            setTimeout(() => {
              emitRef?.("Runtime.bindingCalled", {
                name: "__kstudio_dom_event",
                payload: JSON.stringify(makeSnap(bridgeToken, {
                  userItems: [{ id: "u-m2", busy: false, textPreview: "empty task", domIndex: 0 }],
                  assistantItems: [
                    { id: "browser-task:empty", turnId: "t1", busy: false, streaming: false, isBgTask: true, bgTaskState: "terminal", domIndex: 1, markdown: "", imageSrcs: [] },
                  ],
                })),
              });
            }, 15);
            return { result: { value: true } };
          }
        }
        return { result: { value: true } };
      },
    });
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-m2",
      settleQuietMs: 40,
      bgTaskPostCooldownMs: 180,
    });
    try {
      const res = await transport.runTurn({ threadId: tid, prompt: "empty task", signal: new AbortController().signal }, {});
      assert.equal(res.text, "");
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // Case 3 (H4): stuck working bg task hits bgTaskMaxWaitMs watchdog and errors
  {
    let bridgeToken = "";
    let emitRef = null;
    const srv = await createFakeCdpServer({
      getUrl: () => `https://muse.ai/thread/${tid}`,
      onCommand: (method, params, { emit }) => {
        emitRef = emit;
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return { result: { value: { url: `https://muse.ai/thread/${tid}`, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false } } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return { result: { value: makeSnap(bridgeToken) } };
          }
          if (expr.includes("window.__kstudio_muse_snapshot")) {
            return {
              result: {
                value: makeSnap(bridgeToken, {
                  userItems: [{ id: "u-wd", busy: false, textPreview: "hang", domIndex: 0 }],
                  assistantItems: [
                    { id: "browser-task:stuck", turnId: "t1", busy: true, streaming: false, isBgTask: true, bgTaskState: "working", domIndex: 1, markdown: "", imageSrcs: [] },
                  ],
                }),
              },
            };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            setTimeout(() => {
              emitRef?.("Runtime.bindingCalled", {
                name: "__kstudio_dom_event",
                payload: JSON.stringify(makeSnap(bridgeToken, {
                  userItems: [{ id: "u-wd", busy: false, textPreview: "hang", domIndex: 0 }],
                  assistantItems: [
                    { id: "browser-task:stuck", turnId: "t1", busy: true, streaming: false, isBgTask: true, bgTaskState: "working", domIndex: 1, markdown: "", imageSrcs: [] },
                  ],
                })),
              });
            }, 15);
            return { result: { value: true } };
          }
        }
        return { result: { value: true } };
      },
    });
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-wd",
      settleQuietMs: 40,
      bgTaskMaxWaitMs: 250,
    });
    try {
      await assert.rejects(
        () => transport.runTurn({ threadId: tid, prompt: "hang", signal: new AbortController().signal }, {}),
        /quá lâu không phản hồi/,
      );
    } finally {
      await transport.close();
      await srv.close();
    }
  }
});

test("M7: stripLeaseTokenHintsForCleanMode preserves identifiers, fenced code, inline code, newlines, and non-clean mode", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-m7-"));
  let turnHook = null;
  const service = new MuseService({
    configDir: dir,
    token: GLOBAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
    transportFactory: () => ({
      async test() {
        return { ok: true, vmIdPrefix: "chrome-cdp", latencyMs: 1, error: null };
      },
      async runTurn(req, cb) {
        if (turnHook) return turnHook(req, cb);
        return { threadId: "t-m7", text: "ok" };
      },
      close() {},
    }),
  });
  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));

  try {
    const accRes = await (
      await app.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "Clean M7", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9236" }),
      })
    ).json();
    const accId = accRes.account.id;
    const tok = (
      await (await app.request(`/api/muse/accounts/${accId}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;

    const sampleSkills = [
      "Line 1 (with `leaseToken`.)",
      "Keep foo, with leaseTokenFactory intact.",
      "Keep foo, with leaseToken.value intact.",
      "Inline `example (with leaseToken)` stays.",
      "Multi `line1\n(with leaseToken) line2` stays.",
      "```md",
      "Docs literal (with leaseToken) stays.",
      "```",
      "Line 2",
    ].join("\n");

    turnHook = async () => {
      const res = await (
        await app.request("/muse-mcp", {
          method: "POST",
          headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${tok}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "studio_get_context", arguments: {} } }),
        })
      ).json();
      const parsed = JSON.parse(res.result.content[0].text);
      assert.equal(
        parsed.workspaceSkills,
        [
          "Line 1",
          "Keep foo, with leaseTokenFactory intact.",
          "Keep foo, with leaseToken.value intact.",
          "Inline `example (with leaseToken)` stays.",
          "Multi `line1\n(with leaseToken) line2` stays.",
          "```md",
          "Docs literal (with leaseToken) stays.",
          "```",
          "Line 2",
        ].join("\n"),
      );
      return { threadId: "t-m7", text: "ok" };
    };
    await service.runTurn({
      sessionId: "s-m7",
      turnId: "turn-m7-1",
      accountId: accId,
      node: "vps",
      base: "proj",
      projectId: "proj-m7",
      projectName: "M7Proj",
      prompt: "ctx",
      fullWorkspaceSkillsContext: sampleSkills,
      writable: false,
      sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
      emit: () => {},
      signal: new AbortController().signal,
    });

    // Non-clean mode preserves hints verbatim (passes leaseToken extracted from prompt)
    await app.request(`/api/muse/accounts/${accId}`, {
      method: "PATCH",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ cleanMessageMode: false }),
    });
    turnHook = async (req) => {
      const m = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i);
      assert.ok(m, "expected leaseToken in non-clean prompt");
      const res = await (
        await app.request("/muse-mcp", {
          method: "POST",
          headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${tok}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "studio_get_context", arguments: { leaseToken: m[1] } },
          }),
        })
      ).json();
      const parsed = JSON.parse(res.result.content[0].text);
      assert.equal(parsed.workspaceSkills, sampleSkills);
      return { threadId: "t-m7", text: "ok" };
    };
    await service.runTurn({
      sessionId: "s-m7-raw",
      turnId: "turn-m7-2",
      accountId: accId,
      node: "vps",
      base: "proj",
      projectId: "proj-m7",
      projectName: "M7Proj",
      prompt: "ctx",
      fullWorkspaceSkillsContext: sampleSkills,
      writable: false,
      sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
      emit: () => {},
      signal: new AbortController().signal,
    });
  } finally {
    await service.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("N1/H2/H5/L2: Stop-before-ACK waits without retry, new-thread redirect rejected, pre-ACK history suppressed, malformed acceptance uncertain", async () => {
  const tid = "dddddddd-1111-4222-8333-444444444444";
  const makeSnap = (bridgeToken, over = {}) => ({
    bridgeToken,
    url: `https://muse.ai/thread/${tid}`,
    path: `/thread/${tid}`,
    threadId: tid,
    routeKey: "thread",
    slotState: "open",
    hasStop: false,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    userItems: [],
    assistantItems: [],
    ...over,
  });

  // Case 1 (N1 + H5): Stop renders before textarea clears & before ACK; pre-ACK assistant emits 0 deltas until ACK arrives
  {
    let bridgeToken = "";
    let emitRef = null;
    let checkCalls = 0;
    let mouseClicks = 0;
    let syntheticClicks = 0;
    let enterKeys = 0;
    let dispatched = false;
    const deltas = [];
    const emitN1Flow = () => {
      if (dispatched) return;
      dispatched = true;
      // H5: pre-ACK late-hydrated assistant message must NOT emit deltas or settle
      setTimeout(() => {
        emitRef?.("Runtime.bindingCalled", {
          name: "__kstudio_dom_event",
          payload: JSON.stringify(makeSnap(bridgeToken, {
            userItems: [],
            assistantItems: [{ id: "a-preack", turnId: "t0", busy: false, streaming: false, domIndex: 0, markdown: "OLD PREACK", imageSrcs: [] }],
          })),
        });
      }, 25);
      // Real user ACK + response arrive afterward
      setTimeout(() => {
        emitRef?.("Runtime.bindingCalled", {
          name: "__kstudio_dom_event",
          payload: JSON.stringify(makeSnap(bridgeToken, {
            userItems: [{ id: "u-n1", busy: false, textPreview: "n1 test", domIndex: 1 }],
            assistantItems: [
              { id: "a-preack", turnId: "t0", busy: false, streaming: false, domIndex: 0, markdown: "OLD PREACK", imageSrcs: [] },
              { id: "a-real", turnId: "t1", busy: false, streaming: false, domIndex: 2, markdown: "n1 ok", imageSrcs: [] },
            ],
          })),
        });
      }, 90);
      // H5: even if u-n1 disappears from snapshot (virtualization), persisted DOM boundary keeps a-preack excluded
      setTimeout(() => {
        emitRef?.("Runtime.bindingCalled", {
          name: "__kstudio_dom_event",
          payload: JSON.stringify(makeSnap(bridgeToken, {
            userItems: [],
            assistantItems: [
              { id: "a-preack", turnId: "t0", busy: false, streaming: false, domIndex: 0, markdown: "OLD PREACK", imageSrcs: [] },
              { id: "a-real", turnId: "t1", busy: false, streaming: false, domIndex: 2, markdown: "n1 ok", imageSrcs: [] },
            ],
          })),
        });
      }, 115);
    };
    const srv = await createFakeCdpServer({
      getUrl: () => `https://muse.ai/thread/${tid}`,
      onCommand: (method, params, { emit }) => {
        emitRef = emit;
        if (method === "Input.dispatchMouseEvent") {
          if (params.type === "mousePressed") mouseClicks += 1;
          if (params.type === "mouseReleased") emitN1Flow();
          return {};
        }
        if (method === "Input.dispatchKeyEvent") { enterKeys += 1; return {}; }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return { result: { value: { url: `https://muse.ai/thread/${tid}`, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false } } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return { result: { value: makeSnap(bridgeToken) } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) return { result: { value: { ok: true, msgCount: 0 } } };
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            checkCalls += 1;
            if (checkCalls <= 2) {
              return { result: { value: { status: "pending", taMissing: false, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 } } };
            }
            // N1: Stop appears immediately after click before textarea clears
            return { result: { value: { status: "busy_stop", draftMatches: true } } };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            syntheticClicks += 1;
            emitN1Flow();
            return { result: { value: true } };
          }
        }
        return { result: { value: true } };
      },
    });
    const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-n1", settleQuietMs: 50 });
    try {
      const res = await transport.runTurn(
        { threadId: tid, prompt: "n1 test", signal: new AbortController().signal },
        { onDelta: (d) => deltas.push(d) },
      );
      assert.equal(mouseClicks, 1);
      assert.equal(syntheticClicks, 0);
      assert.equal(enterKeys, 0);
      assert.equal(deltas.join(""), "n1 ok");
      assert.equal(res.text, "n1 ok");
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // Case 2 (H2): new side-thread switched to another /thread/<other> right before submit rejects without clicking Send
  {
    let curPath = "/";
    let curUrl = "https://muse.ai/";
    let curRouteKey = "main";
    let sendClicks = 0;
    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params) => {
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return { result: { value: { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: true, routeKey: curRouteKey, msgCount: 0, hasStop: false } } };
          }
          if (expr.includes("hatch-chat-compose") && expr.includes(".click()")) {
            curPath = "/thread/new";
            curUrl = "https://muse.ai/thread/new";
            curRouteKey = "draft";
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            // Switch to an existing thread right before fillAndSend checks safety path
            curPath = `/thread/${tid}`;
            curUrl = `https://muse.ai/thread/${tid}`;
            curRouteKey = "thread";
            return { result: { value: makeSnap("") } };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            sendClicks += 1;
            return { result: { value: true } };
          }
        }
        return { result: { value: true } };
      },
    });
    const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-h2-new" });
    try {
      await assert.rejects(
        () => transport.runTurn({ threadId: null, prompt: "must not hijack", signal: new AbortController().signal }, {}),
        /thread\/new|mục tiêu|side-thread/i,
      );
      assert.equal(sendClicks, 0);
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // Case 3 (L2): malformed non-boolean slotOpen is treated as uncertain (zero retry clicks/Enter)
  {
    let mouseClicks = 0;
    let enterKeys = 0;
    const srv = await createFakeCdpServer({
      getUrl: () => `https://muse.ai/thread/${tid}`,
      onCommand: (method, params) => {
        if (method === "Input.dispatchMouseEvent") { if (params.type === "mousePressed") mouseClicks += 1; return {}; }
        if (method === "Input.dispatchKeyEvent") { enterKeys += 1; return {}; }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return { result: { value: { url: `https://muse.ai/thread/${tid}`, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false } } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            return { result: { value: makeSnap("") } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) return { result: { value: { ok: true, msgCount: 0 } } };
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            return { result: { value: { status: "pending", slotOpen: "false", sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 } } };
          }
        }
        return { result: { value: true } };
      },
    });
    const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-l2" });
    try {
      await assert.rejects(
        () => transport.runTurn({ threadId: tid, prompt: "bad shape", signal: new AbortController().signal }, {}),
        /Không gửi được tin nhắn/,
      );
      assert.equal(mouseClicks, 0);
      assert.equal(enterKeys, 0);
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // Case 4 (N3): history hydrated between fill (msgCount=0) and preCheck (msgCount=2) must NOT block initial dispatch
  {
    let bridgeToken = "";
    let emitRef = null;
    let sendClicks = 0;
    let checkCalls = 0;
    const triggerN3Send = () => {
      if (sendClicks > 0) return;
      sendClicks += 1;
      setTimeout(() => {
        emitRef?.("Runtime.bindingCalled", {
          name: "__kstudio_dom_event",
          payload: JSON.stringify(makeSnap(bridgeToken, {
            userItems: [{ id: "u-n3", busy: false, textPreview: "n3 hydrate", domIndex: 2 }],
            assistantItems: [{ id: "a-n3", turnId: "t1", busy: false, streaming: false, domIndex: 3, markdown: "n3 ok", imageSrcs: [] }],
          })),
        });
      }, 25);
    };
    const srv = await createFakeCdpServer({
      getUrl: () => `https://muse.ai/thread/${tid}`,
      onCommand: (method, params, { emit }) => {
        emitRef = emit;
        if (method === "Input.dispatchMouseEvent") {
          if (params.type === "mouseReleased") triggerN3Send();
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return { result: { value: { url: `https://muse.ai/thread/${tid}`, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false } } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return { result: { value: makeSnap(bridgeToken) } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) return { result: { value: { ok: true, msgCount: 0 } } };
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            checkCalls += 1;
            if (checkCalls <= 2) {
              return { result: { value: { status: "pending", taMissing: false, msgCount: 2, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 } } };
            }
            return { result: { value: { status: "accepted" } } };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            triggerN3Send();
            return { result: { value: true } };
          }
        }
        return { result: { value: true } };
      },
    });
    const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-n3", settleQuietMs: 40 });
    try {
      const res = await transport.runTurn({ threadId: tid, prompt: "n3 hydrate", signal: new AbortController().signal }, {});
      assert.equal(sendClicks, 1);
      assert.equal(res.text, "n3 ok");
    } finally {
      await transport.close();
      await srv.close();
    }
  }
});

test("Fix #1A: serializeCodeBlock preserves mixed .chl-line and unhighlighted streaming nodes without double newlines", async () => {
  let capturedSnap = null;
  const srv = await createFakeCdpServer({
    onCommand: (method, params) => {
      if (
        method === "Runtime.evaluate" &&
        params.expression.includes("__kstudio_muse_bridge_cleanup") &&
        !params.expression.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")
      ) {
        const el = (tag, attrs = {}, children = [], textVal = "") => {
          const node = {
            nodeType: 1,
            tagName: tag.toUpperCase(),
            attributes: { ...attrs },
            className: attrs.class || "",
            childNodes: [...children],
            get children() {
              return this.childNodes.filter((c) => c.nodeType === 1);
            },
            nextElementSibling: null,
            previousElementSibling: null,
            parentElement: null,
            hasAttribute: (k) => k in node.attributes,
            getAttribute: (k) => (k in node.attributes ? node.attributes[k] : null),
            setAttribute: (k, v) => {
              node.attributes[k] = String(v);
              if (k === "class") node.className = String(v);
            },
            contains(other) {
              let cur = other;
              while (cur) {
                if (cur === this) return true;
                cur = cur.parentElement;
              }
              return false;
            },
            get textContent() {
              if (textVal) return textVal;
              return this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
            },
            get innerText() {
              return this.textContent;
            },
            closest: () => null,
            remove() {
              const p = this.parentElement;
              if (!p) return;
              p.childNodes = p.childNodes.filter((c) => c !== this);
              p._relink?.();
              this.parentElement = null;
            },
            _relink() {
              const els = this.children;
              for (let i = 0; i < els.length; i++) {
                els[i].parentElement = this;
                els[i].previousElementSibling = els[i - 1] ?? null;
                els[i].nextElementSibling = els[i + 1] ?? null;
              }
            },
            cloneNode() {
              return el(
                tag,
                { ...this.attributes },
                this.childNodes.map((c) =>
                  c.nodeType === 3 ? { nodeType: 3, nodeValue: c.nodeValue } : c.cloneNode(),
                ),
                textVal,
              );
            },
            querySelectorAll(sel) {
              const out = [];
              const walk = (n) => {
                for (const c of n.children || []) {
                  if (sel === ".chl-line" && (c.className || "").split(/\s+/).includes("chl-line")) out.push(c);
                  if (sel === "[data-copy-exclude]" && c.hasAttribute("data-copy-exclude")) out.push(c);
                  if (sel === "[aria-busy]" && c.hasAttribute("aria-busy")) out.push(c);
                  walk(c);
                }
              };
              walk(node);
              return out;
            },
            querySelector(sel) {
              const walkFind = (n, pred) => {
                for (const c of n.children || []) {
                  if (pred(c)) return c;
                  const deep = walkFind(c, pred);
                  if (deep) return deep;
                }
                return null;
              };
              if (sel === "pre") return walkFind(this, (c) => c.tagName === "PRE");
              if (sel === "code") return walkFind(this, (c) => c.tagName === "CODE");
              if (sel === "[data-lang]") return walkFind(this, (c) => c.hasAttribute("data-lang"));
              if (sel === ":scope > pre") return this.children.find((c) => c.tagName === "PRE") ?? null;
              if (sel === '[data-hatch-assistant-message-body="true"]') {
                return walkFind(this, (c) => c.hasAttribute("data-hatch-assistant-message-body"));
              }
              if (sel === '[data-hatch-plain-text="true"]') {
                return walkFind(this, (c) => c.hasAttribute("data-hatch-plain-text"));
              }
              return null;
            },
          };
          node._relink();
          return node;
        };
        const txt = (v) => ({ nodeType: 3, nodeValue: v, textContent: v });

        const mixedTs = el("div", { "data-hatch-code-block": "true", "data-lang": "typescript" }, [
          el("pre", { class: "chl" }, [
            el("code", {}, [
              el("span", { class: "chl-line" }, [txt('const name: string = "token-studio";')]),
              el("span", {}, [txt('const version: string = "0.1.0";')]),
            ]),
          ]),
        ]);
        const sepJs = el("div", { "data-hatch-code-block": "true", "data-lang": "js" }, [
          el("pre", { class: "chl" }, [
            el("code", {}, [
              el("span", { class: "chl-line" }, [txt("const a = 1;")]),
              txt("\n"),
              el("span", { class: "chl-line" }, []),
              txt("\n"),
              el("span", { class: "chl-line" }, [txt("const b = 2;")]),
            ]),
          ]),
        ]);
        const msgMixed = el("div", { "data-message-item": "true", "data-message-role": "assistant", "data-message-id": "a-mixed" }, [
          el("div", { "data-hatch-assistant-message-body": "true" }, [mixedTs, sepJs]),
        ]);
        const sandbox = {
          window: {},
          location: { href: "https://muse.ai/thread/mix1", pathname: "/thread/mix1" },
          URL,
          document: {
            body: {},
            documentElement: {},
            querySelector: () => null,
            querySelectorAll: (s) => (s === '[data-message-item="true"]' ? [msgMixed] : []),
          },
          MutationObserver: class {
            observe() {}
            disconnect() {}
          },
          setTimeout,
          clearTimeout,
        };
        capturedSnap = vm.runInNewContext(params.expression, sandbox);
        return { result: { value: capturedSnap } };
      }
      if (method === "Runtime.evaluate" && params.expression.includes("__kstudio_muse_snapshot")) {
        return { result: { value: capturedSnap } };
      }
      if (method === "Runtime.evaluate" && !params.expression.includes("shellReady") && params.expression.includes("Boolean(document.querySelector") && params.expression.includes("hatch-composer-stop-button")) {
        return { result: { value: false } };
      }
      return { result: { value: { url: "https://muse.ai/thread/mix1", path: "/thread/mix1", hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false } } };
    },
  });

  const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-mixed-code", settleQuietMs: 50, existingThreadHydrateMs: 0 });
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(() => transport.runTurn({ threadId: "mix1", prompt: "test", signal: ac.signal }, {}));
    const item = capturedSnap.assistantItems.find((a) => a.id === "a-mixed");
    assert.ok(
      item.markdown.includes(
        '```typescript\nconst name: string = "token-studio";\nconst version: string = "0.1.0";\n```',
      ),
      `unexpected ts markdown: ${JSON.stringify(item.markdown)}`,
    );
    assert.ok(
      item.markdown.includes("```js\nconst a = 1;\n\nconst b = 2;\n```"),
      `unexpected js markdown: ${JSON.stringify(item.markdown)}`,
    );
  } finally {
    await transport.close();
    await srv.close();
  }
});

test("Fix #1B/1C: computeStableDelta holds back trailing fences, hydrates data-lang, and keeps settled divergence balanced", () => {
  // Helper: verify every fenced code block in markdown is closed
  const countOpenFences = (md) => {
    let open = null;
    for (const line of md.split("\n")) {
      if (!open) {
        const m = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
        if (m && !(m[1][0] === "`" && m[2].includes("`"))) open = m[1];
      } else {
        const re = open[0] === "`" ? /^[ ]{0,3}(`{3,})[ \t]*$/ : /^[ ]{0,3}(~{3,})[ \t]*$/;
        const cm = line.match(re);
        if (cm && cm[1].length >= open.length) open = null;
      }
    }
    return open ? 1 : 0;
  };

  // Case 1: exact live smoke-test sequence (prose -> ts 1 line -> ts 2 lines -> ts 2 lines + bash -> settled)
  {
    const prose = "1. pkg: token-studio";
    const ts1 = `${prose}\n\n\`\`\`typescript\nconst name: string = "token-studio";\n\`\`\``;
    const ts2 = `${prose}\n\n\`\`\`typescript\nconst name: string = "token-studio";\nconst version: string = "0.1.0";\n\`\`\``;
    const full = `${ts2}\n\n\`\`\`bash\necho "token-studio@0.1.0"\n\`\`\``;

    let emitted = "";
    const deltas = [];
    for (const [snap, settled] of [
      [prose, false],
      [ts1, false],
      [ts2, false],
      [full, false],
      [full, true],
    ]) {
      const r = computeStableDelta(emitted, snap, settled);
      if (r.delta) deltas.push(r.delta);
      emitted = r.nextEmitted;
      if (snap === ts1 || snap === ts2) {
        assert.equal(emitted, prose, "trailing fence must be held back while streaming");
      }
      if (snap === full && !settled) {
        assert.equal(emitted, ts2, "complete ts block emits cleanly once bash follows (not clipped by tailMatch)");
      }
    }
    assert.equal(deltas.join(""), full);
    assert.equal(countOpenFences(deltas.join("")), 0);
  }

  // Case 2: raw unclosed fence held back while !isSettled
  {
    const r1 = computeStableDelta("", "```ts\nconst a = 1;", false);
    assert.equal(r1.delta, "");
    assert.equal(r1.nextEmitted, "");
    const r2 = computeStableDelta(r1.nextEmitted, "```ts\nconst a = 1;\n```\n\nDone", false);
    assert.equal(r2.delta, "```ts\nconst a = 1;\n```\n\nDone");
  }

  // Case 3: data-lang hydration (``` -> ```typescript) while !isSettled never emits broken fragments
  {
    const r1 = computeStableDelta("Intro", "Intro\n\n```\nconst x = 1;\n```", false);
    assert.equal(r1.delta, "");
    assert.equal(r1.nextEmitted, "Intro");
    const r2 = computeStableDelta(r1.nextEmitted, "Intro\n\n```typescript\nconst x = 1;\n```", false);
    assert.equal(r2.delta, "");
    const r3 = computeStableDelta(r2.nextEmitted, "Intro\n\n```typescript\nconst x = 1;\n```", true);
    assert.equal(r3.delta, "\n\n```typescript\nconst x = 1;\n```");
    assert.equal(r3.nextEmitted, "Intro\n\n```typescript\nconst x = 1;\n```");
  }

  // Case 4: settled divergence inside earlier fence backs up to opening ```typescript fence
  {
    const emitted = '```typescript\nconst name: string = "token-studio";\n```\n\n```bash\necho "token-studio@0.1.0"\n```';
    const full = '```typescript\nconst name: string = "token-studio";\nconst version: string = "0.1.0";\n```\n\n```bash\necho "token-studio@0.1.0"\n```';
    const r = computeStableDelta(emitted, full, true);
    const merged = emitted + r.delta;
    assert.equal(countOpenFences(merged), 0);
    assert.ok(r.delta.startsWith("\n\n```typescript\n"), `expected slice backup to opening fence, got: ${JSON.stringify(r.delta)}`);
    assert.doesNotMatch(merged, /```bash(?:(?!```)[\s\S])*?const version/);
  }

  // Case 5: defensive closing when emitted already had an unclosed fence and diverges at settle
  {
    const emitted = "```typescript\nconst a = 1;";
    const full = "```typescript\nconst a = 1;\nconst b = 2;\n```";
    // When full startsWith emitted, it simply finishes the open fence; test true divergence below:
    const fullDiv = "```typescript\nconst a = 2;\n```";
    const r = computeStableDelta(emitted, fullDiv, true);
    const merged = emitted + r.delta;
    assert.equal(countOpenFences(merged), 0);
    assert.ok(r.delta.startsWith("\n```\n\n```typescript\n"), `expected defensive close + reopen, got: ${JSON.stringify(r.delta)}`);
    assert.equal(computeStableDelta(emitted, full, true).delta, "\nconst b = 2;\n```");
  }

  // Case 6: plain prose divergence still emits "\n\nearth!"
  {
    const r = computeStableDelta("Hello world", "Hello earth!", true);
    assert.equal(r.delta, "\n\nearth!");
    assert.equal(r.nextEmitted, "Hello earth!");
  }

  // Case 7: mid-stream insertion before an already-emitted tail (session bfb083be Turn #3 regression)
  // must not duplicate the shared paragraph or split " mobile:" into a new paragraph.
  {
    const snap1 =
      "Dứt theo hướng mock trước đây mày — bấm qua 3 trạng thái **Idle / Đang chạy / Chờ duyệt** để xem cả desktop lẫn\n\nMột chỗ tao đổi so với đề xuất ban đầu sau khi đọc kỹ docs: **không dùng beam chạy vòng quanh composer**. Loại đó set `overflow: hidden` nên sẽ clip dropdown model picker và slash menu nằm trong composer. Thay bằng **pulse-outside** — halo thở ngoài viền, không clip gì, mà còn";
    const snap2 =
      "Dứt theo hướng mock trước đây mày — bấm qua 3 trạng thái **Idle / Đang chạy / Chờ duyệt** để xem cả desktop lẫn mobile:\n\nMột chỗ tao đổi so với đề xuất ban đầu sau khi đọc kỹ docs: **không dùng beam chạy vòng quanh composer**. Loại đó set `overflow: hidden` nên sẽ clip dropdown model picker và slash menu nằm trong composer. Thay bằng **pulse-outside** — halo thở ngoài viền, không clip gì, mà còn tự tắt khi `prefers-reduced-motion`.";
    const r1 = computeStableDelta("", snap1, false);
    const r2 = computeStableDelta(r1.nextEmitted, snap2, true);
    const merged = r1.delta + r2.delta;
    assert.equal(r2.delta, " tự tắt khi `prefers-reduced-motion`.");
    assert.equal(r2.nextEmitted, snap2);
    assert.equal(merged.includes(" mobile:"), false, "must not splice mid-stream correction as a duplicate paragraph");
    assert.equal(
      (merged.match(/Một chỗ tao đổi so với đề xuất ban đầu/g) ?? []).length,
      1,
      "shared suffix paragraph must appear exactly once",
    );
  }
});

test("Fix #2: studio_get_context strips all remaining resolveMuseMcpContext leaseToken hints in cleanMessageMode", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-fix2-"));
  let turnHook = null;
  const service = new MuseService({
    configDir: dir,
    token: GLOBAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
    transportFactory: () => ({
      async test() {
        return { ok: true, vmIdPrefix: "chrome-cdp", latencyMs: 1, error: null };
      },
      async runTurn(req, cb) {
        if (turnHook) return turnHook(req, cb);
        return { threadId: "t-fix2", text: "ok" };
      },
      close() {},
    }),
  });
  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));

  try {
    const mcpCtx = await resolveMuseMcpContext({
      prompt: "inspect tools",
      projectTarget: { kind: "remote", nodeId: "node-1", projectPath: "demo" },
      nodeId: "node-1",
      stored: {},
      sfClient: { fsRequest: async () => ({ ok: false, error: "ENOENT" }) },
      conversationsAvailable: true,
      todoAvailable: true,
      widgetsAvailable: true,
      tasksAvailable: true,
      extMcpAvailable: true,
      writable: true,
      isSubagent: false,
    });
    assert.match(mcpCtx.mcpContext, /always pass `leaseToken`/i);
    assert.match(mcpCtx.mcpContext, /always passing `leaseToken`/i);
    assert.match(mcpCtx.mcpContext, /with `leaseToken`/i);
    assert.match(mcpCtx.mcpContext, /and `leaseToken`/i);

    const sampleSkills = [
      "Load rules (with `leaseToken`).",
      "Keep leaseTokenFactory and leaseToken.value intact.",
      "```ts",
      "const x = leaseToken;",
      "```",
    ].join("\n");
    const sampleTodos =
      'Update via `todo_write` on connector `k-studio` (`mode="merge"`, with `leaseToken`) without dropping open items.';

    const accRes = await (
      await app.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "Clean Fix2", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9242" }),
      })
    ).json();
    const accId = accRes.account.id;
    const tok = (
      await (await app.request(`/api/muse/accounts/${accId}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;

    let cleanVersion = "";
    turnHook = async () => {
      const res = await (
        await app.request("/muse-mcp", {
          method: "POST",
          headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${tok}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "studio_get_context", arguments: {} } }),
        })
      ).json();
      const rawText = res.result.content[0].text;
      const parsed = JSON.parse(rawText);
      cleanVersion = parsed.contextVersion;

      assert.doesNotMatch(parsed.mcpContext, /leaseToken/i);
      assert.doesNotMatch(parsed.todos, /leaseToken/i);
      assert.ok(parsed.mcpContext.includes("(omit `includeLlmTrace` unless debugging)"));
      assert.ok(
        parsed.mcpContext.includes('Use `mcp_call_tool` with `server: "studio_tasks"` for read-only inspection only'),
      );
      assert.equal(
        parsed.workspaceSkills,
        [
          "Load rules.",
          "Keep leaseTokenFactory and leaseToken.value intact.",
          "```ts",
          "const x = leaseToken;",
          "```",
        ].join("\n"),
      );
      assert.equal(
        parsed.todos,
        'Update via `todo_write` on connector `k-studio` (`mode="merge"`) without dropping open items.',
      );
      return { threadId: "t-fix2", text: "ok" };
    };
    await service.runTurn({
      sessionId: "s-fix2-clean",
      turnId: "turn-fix2-1",
      accountId: accId,
      node: "vps",
      base: "proj",
      projectId: "proj-fix2",
      projectName: "Fix2Proj",
      prompt: "ctx clean",
      fullWorkspaceSkillsContext: sampleSkills,
      fullMcpContext: mcpCtx.mcpContext,
      todosContext: sampleTodos,
      writable: true,
      sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
      emit: () => {},
      signal: new AbortController().signal,
    });

    // Non-clean mode preserves hints verbatim and produces a different contextVersion
    await app.request(`/api/muse/accounts/${accId}`, {
      method: "PATCH",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ cleanMessageMode: false }),
    });
    let nonCleanVersion = "";
    turnHook = async (req) => {
      const m = req.prompt.match(/leaseToken:\s*([a-f0-9]+)/i);
      assert.ok(m, "expected leaseToken in non-clean prompt");
      const res = await (
        await app.request("/muse-mcp", {
          method: "POST",
          headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${tok}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "studio_get_context", arguments: { leaseToken: m[1] } },
          }),
        })
      ).json();
      const parsed = JSON.parse(res.result.content[0].text);
      nonCleanVersion = parsed.contextVersion;
      assert.equal(parsed.mcpContext, mcpCtx.mcpContext);
      assert.equal(parsed.workspaceSkills, sampleSkills);
      assert.equal(parsed.todos, sampleTodos);
      return { threadId: "t-fix2", text: "ok" };
    };
    await service.runTurn({
      sessionId: "s-fix2-raw",
      turnId: "turn-fix2-2",
      accountId: accId,
      node: "vps",
      base: "proj",
      projectId: "proj-fix2",
      projectName: "Fix2Proj",
      prompt: "ctx raw",
      fullWorkspaceSkillsContext: sampleSkills,
      fullMcpContext: mcpCtx.mcpContext,
      todosContext: sampleTodos,
      writable: true,
      sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
      emit: () => {},
      signal: new AbortController().signal,
    });
    assert.notEqual(cleanVersion, nonCleanVersion);
  } finally {
    await service.shutdown?.();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-1: Lease admission state machine on real ChromeCdpMuseTransport denies preparing/waiting_for_ack/prefix/null-thread/legacy-clean/turn-switch/draining/closed", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-p0-1-"));
  const projDir = path.join(dir, "proj");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(projDir, { recursive: true });
  writeFileSync(path.join(projDir, "admission.txt"), "hello admission\n", "utf8");
  const db = openStudioDatabase(path.join(dir, "studio.db"));

  let curUrl = "https://muse.ai/";
  let curPath = "/";
  let curRouteKey = "main";
  let bridgeToken = "";
  let idleToken = "";
  let lastEmit = null;
  let waitReadyHit = false;
  let releaseWaitReady = null;
  let sendClickHit = false;
  let releaseSendClick = null;
  let sendAccepted = false;
  const threadUuid = "44444444-5555-4666-8777-888888888888";
  const longPrompt = `xin chào admission ${"A".repeat(42)}`;
  const prefixCollision = `xin chào admission ${"A".repeat(21)}DIFF`;

  const makeSnap = (over = {}) => ({
    bridgeToken,
    url: curUrl,
    path: curPath,
    threadId: curPath.startsWith(`/thread/${threadUuid}`) ? threadUuid : null,
    routeKey: curRouteKey,
    slotState: "closed",
    hasStop: false,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    userItems: [],
    assistantItems: [],
    sidebarRows: [],
    switcherUnread: false,
    ...over,
  });
  const makeIdleSnap = (token = idleToken) => ({
    bridgeToken: token,
    url: curUrl,
    path: curPath,
    hasLogin: false,
    sidebarRows: [],
    switcherUnread: false,
    mainUserIds: [],
  });

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: async (method, params, { emit }) => {
      lastEmit = emit;
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && !sendClickHit) {
        sendClickHit = true;
        await new Promise((r) => {
          releaseSendClick = r;
        });
        sendAccepted = true;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("__kstudio_idle_watch_cleanup") && !expr.includes("if (typeof window.__kstudio_idle_watch_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) idleToken = tm[1];
          return { result: { value: makeIdleSnap(idleToken) } };
        }
        if (expr.includes("__kstudio_idle_watch_snapshot")) {
          return { result: { value: makeIdleSnap(idleToken) } };
        }
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: true, routeKey: curRouteKey, msgCount: 0, hasStop: false },
            },
          };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          return { result: { value: makeSnap() } };
        }
        if (expr.includes("hatch-chat-compose") && expr.includes(".click()")) {
          curPath = "/thread/new";
          curUrl = "https://muse.ai/thread/new";
          curRouteKey = "draft";
          return { result: { value: true } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) {
          return { result: { value: { ok: true, msgCount: 0 } } };
        }
        if (expr.includes("__kstudio_wait_send_ready")) {
          waitReadyHit = true;
          if (releaseWaitReady === null) {
            await new Promise((r) => {
              releaseWaitReady = r;
            });
          }
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_check_send_accepted")) {
          if (sendAccepted) return { result: { value: { status: "accepted" } } };
          return {
            result: {
              value: {
                status: "pending",
                taMissing: false,
                msgCount: 0,
                msgCountIncreased: false,
                slotOpen: true,
                sendEnabled: true,
                draftMatches: true,
                hasRect: true,
                x: 100,
                y: 100,
              },
            },
          };
        }
        if (expr.includes("chat_send_message") && expr.includes(".click()")) {
          sendClickHit = true;
          await new Promise((r) => {
            releaseSendClick = r;
          });
          sendAccepted = true;
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) {
          return { result: { value: makeSnap() } };
        }
        return { result: { value: { url: curUrl, title: "Chat — Muse" } } };
      }
      return {};
    },
  });

  const service = new MuseService({
    configDir: dir,
    db,
    token: GLOBAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
  });
  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));
  const mcpCall = (token, body) =>
    app.request("/muse-mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

  try {
    const created = await (
      await app.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "P0-1", transport: "chrome-cdp", cdpUrl: srv.cdpUrl }),
      })
    ).json();
    const accId = created.account.id;
    const tok = (
      await (await app.request(`/api/muse/accounts/${accId}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;

    const turnPromise = service.runTurn({
      sessionId: "s-p0-1",
      turnId: "t-p0-1",
      accountId: accId,
      node: "vps",
      base: "proj",
      projectId: "p-1",
      projectName: "P01",
      prompt: longPrompt,
      writable: false,
      sf: {
        fsRequest: async (_node, req) => {
          if (req.op === "read") {
            return { ok: true, content_b64: readFileSync(path.join(projDir, "admission.txt")).toString("base64"), size: 16 };
          }
          return { ok: false, error: "unsupported" };
        },
      },
      emit: () => {},
      signal: AbortSignal.timeout(10_000),
    });

    // Wait BEFORE onBeforeClickSend (state: preparing)
    const wait0 = Date.now();
    while (!waitReadyHit && Date.now() - wait0 < 3000) await delay(15);
    assert.equal(waitReadyHit, true);
    assert.equal(sendClickHit, false);

    const readPreparing = await (
      await mcpCall(tok, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "node_read", arguments: { path: "admission.txt" } } })
    ).json();
    assert.equal(readPreparing.result.isError, true);
    assert.match(readPreparing.result.content[0].text, /No active K Studio/i);

    // Release waitSendReady -> click hits (state: waiting_for_ack)
    releaseWaitReady?.();
    const wait1 = Date.now();
    while (!sendClickHit && Date.now() - wait1 < 3000) await delay(15);
    assert.equal(sendClickHit, true);
    releaseSendClick?.();
    await delay(50);

    // Empty busy optimistic bubble -> MUST still deny
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(
        makeSnap({
          slotState: "open",
          hasStop: true,
          userItems: [{ id: "u-opt", busy: true, textPreview: "" }],
        }),
      ),
    });
    await delay(40);
    const readWaiting = await (
      await mcpCall(tok, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "node_read", arguments: { path: "admission.txt" } } })
    ).json();
    assert.equal(readWaiting.result.isError, true);
    assert.match(readWaiting.result.content[0].text, /No active K Studio/i);

    // C1: Full prompt match while threadId is still null (/thread/new) -> MUST still deny
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(
        makeSnap({
          threadId: null,
          slotState: "open",
          hasStop: true,
          userItems: [{ id: "u-opt-full", busy: false, textPreview: longPrompt, textLen: longPrompt.length }],
        }),
      ),
    });
    await delay(40);
    const readNullThread = await (
      await mcpCall(tok, { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "node_read", arguments: { path: "admission.txt" } } })
    ).json();
    assert.equal(readNullThread.result.isError, true);
    assert.match(readNullThread.result.content[0].text, /No active K Studio/i);

    // R2-C1: Promoting to /thread/<uuid> with bubble MISSING must NOT admit from stale /thread/new match
    curPath = `/thread/${threadUuid}`;
    curUrl = `https://muse.ai/thread/${threadUuid}`;
    curRouteKey = "thread";
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(
        makeSnap({
          slotState: "open",
          hasStop: true,
          userItems: [],
        }),
      ),
    });
    await delay(40);
    const readStalePromo = await (
      await mcpCall(tok, { jsonrpc: "2.0", id: 221, method: "tools/call", params: { name: "node_read", arguments: { path: "admission.txt" } } })
    ).json();
    assert.equal(readStalePromo.result.isError, true);
    assert.match(readStalePromo.result.content[0].text, /No active K Studio/i);

    // C1: 40-char prefix collision on resolved thread -> MUST still deny
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(
        makeSnap({
          slotState: "open",
          hasStop: true,
          userItems: [{ id: "u-col", busy: false, textPreview: prefixCollision, textLen: prefixCollision.length }],
        }),
      ),
    });
    await delay(40);
    const readCollision = await (
      await mcpCall(tok, { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "node_read", arguments: { path: "admission.txt" } } })
    ).json();
    assert.equal(readCollision.result.isError, true);
    assert.match(readCollision.result.content[0].text, /No active K Studio/i);

    // R2-C1: Tampered textHash on same-length bubble -> MUST still deny
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(
        makeSnap({
          slotState: "open",
          hasStop: true,
          userItems: [{ id: "u-srv-bad", busy: false, textPreview: longPrompt, textLen: longPrompt.length, textHash: "0000000000000000" }],
        }),
      ),
    });
    await delay(40);
    const readBadHash = await (
      await mcpCall(tok, { jsonrpc: "2.0", id: 222, method: "tools/call", params: { name: "node_read", arguments: { path: "admission.txt" } } })
    ).json();
    assert.equal(readBadHash.result.isError, true);
    assert.match(readBadHash.result.content[0].text, /No active K Studio/i);

    // Hydrated exact full prompt WITH resolved threadId -> confirmed ACK -> admitted (active)!
    curPath = `/thread/${threadUuid}`;
    curUrl = `https://muse.ai/thread/${threadUuid}`;
    curRouteKey = "thread";
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(
        makeSnap({
          slotState: "open",
          hasStop: true,
          userItems: [{ id: "u-srv", busy: false, textPreview: longPrompt, textLen: longPrompt.length }],
        }),
      ),
    });
    await delay(50);

    // H1: Legacy leaseToken fallback MUST reject clean-mode leases
    const rawLeaseTok = service.activeLeaseByAccount.get(accId)?.rawLeaseToken;
    assert.ok(rawLeaseTok);
    const legacyClean = await (
      await mcpCall(GLOBAL_TOKEN, {
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: { name: "node_read", arguments: { path: "admission.txt", leaseToken: rawLeaseTok } },
      })
    ).json();
    assert.equal(legacyClean.result.isError, true);
    assert.match(legacyClean.result.content[0].text, /legacy leaseToken disabled/i);

    const readActive = await (
      await mcpCall(tok, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "node_read", arguments: { path: "admission.txt" } } })
    ).json();
    assert.equal(readActive.result.isError, false);
    assert.ok(readActive.result.content.some((c) => c.text.includes("hello admission")));

    // L1: Slow-body MCP call whose leaseGen changes mid-read MUST be rejected
    let resolveSlowBody;
    const slowBodyPromise = new Promise((r) => {
      resolveSlowBody = r;
    });
    const fakeCtx = {
      req: {
        method: "POST",
        header: (k) => {
          const kl = k.toLowerCase();
          if (kl === "host") return HOST;
          if (kl === "authorization") return `Bearer ${tok}`;
          if (kl === "content-length") return "100";
          return undefined;
        },
        text: () => slowBodyPromise,
        raw: { signal: new AbortController().signal },
      },
      json: (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } }),
      text: (txt, status = 200) => new Response(txt, { status }),
    };
    const slowCallPromise = service.handleMcpRequest(fakeCtx);
    await delay(15);
    const liveLease = service.activeLeaseByAccount.get(accId);
    assert.ok(liveLease);
    liveLease.leaseGen += 1;
    resolveSlowBody(
      JSON.stringify({ jsonrpc: "2.0", id: 24, method: "tools/call", params: { name: "node_read", arguments: { path: "admission.txt" } } }),
    );
    const slowRes = await (await slowCallPromise).json();
    assert.equal(slowRes.result.isError, true);
    assert.match(slowRes.result.content[0].text, /turn changed/i);

    // Active read succeeded -> settle real ChromeCdpMuseTransport turn cleanly
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(
        makeSnap({
          slotState: "closed",
          hasStop: false,
          userItems: [{ id: "u-srv", busy: false, textPreview: longPrompt, textLen: longPrompt.length }],
          assistantItems: [{ id: "a-1", turnId: "t1", busy: false, streaming: false, markdown: "done ok", imageSrcs: [] }],
        }),
      ),
    });
    const turnRes = await turnPromise;
    assert.equal(turnRes.threadId, threadUuid);

    const readClosed = await (
      await mcpCall(tok, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "node_read", arguments: { path: "admission.txt" } } })
    ).json();
    assert.equal(readClosed.result.isError, true);
  } finally {
    releaseWaitReady?.();
    releaseSendClick?.();
    await service.closeAll();
    try { db.close(); } catch {}
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }

  // Part B: Verify draining gate rejects NEW MCP calls (both clean & legacy H1) while waitForDrain lets in-flight call finish
  const dir2 = mkdtempSync(path.join(tmpdir(), "ts-muse-p0-1-drain-"));
  const projDir2 = path.join(dir2, "proj");
  mkdirSync(projDir2, { recursive: true });
  writeFileSync(path.join(projDir2, "drain.txt"), "drain ok\n", "utf8");
  const db2 = openStudioDatabase(path.join(dir2, "studio.db"));
  let releaseInFlight = null;
  let inFlightEntered = false;
  let releaseTransport = null;
  const service2 = new MuseService({
    configDir: dir2,
    db: db2,
    token: GLOBAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
    transportFactory: () => ({
      isConnected: () => true,
      async reload() {},
      async test() { return { ok: true, vmIdPrefix: "chrome-cdp", latencyMs: 1, error: null }; },
      async runTurn() {
        await new Promise((r) => {
          releaseTransport = r;
        });
        return { threadId: "t-drain", text: "done" };
      },
      close() {},
    }),
  });
  const app2 = new Hono();
  service2.registerApiRoutes(app2);
  app2.all("/muse-mcp", (c) => service2.handleMcpRequest(c));
  const mcpCall2 = (token, body) =>
    app2.request("/muse-mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  try {
    const created2 = await (
      await app2.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "P0-1-Drain", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9238" }),
      })
    ).json();
    const accId2 = created2.account.id;
    const tok2 = (
      await (await app2.request(`/api/muse/accounts/${accId2}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;

    const drainTurnPromise = service2.runTurn({
      sessionId: "s-drain",
      turnId: "t-drain-1",
      accountId: accId2,
      node: "vps",
      base: "proj",
      projectId: "p-d",
      projectName: "PD",
      prompt: "drain test",
      writable: false,
      sf: {
        fsRequest: async () => {
          inFlightEntered = true;
          await new Promise((r) => {
            releaseInFlight = r;
          });
          return { ok: true, content_b64: readFileSync(path.join(projDir2, "drain.txt")).toString("base64"), size: 9 };
        },
      },
      emit: () => {},
      signal: AbortSignal.timeout(5000),
    });

    const t0 = Date.now();
    while (!releaseTransport && Date.now() - t0 < 2000) await delay(5);
    const inFlightPromise = mcpCall2(tok2, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "node_read", arguments: { path: "drain.txt" } },
    }).then((r) => r.json());
    const t1 = Date.now();
    while (!inFlightEntered && Date.now() - t1 < 2000) await delay(5);
    assert.equal(inFlightEntered, true);

    // Return transport.runTurn -> MuseService immediately moves lease to draining & waits in waitForDrain
    releaseTransport?.();
    await delay(30);
    const newDuringDrain = await (
      await mcpCall2(tok2, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "node_read", arguments: { path: "drain.txt" } } })
    ).json();
    assert.equal(newDuringDrain.result.isError, true);
    assert.match(newDuringDrain.result.content[0].text, /No active K Studio/i);

    releaseInFlight?.();
    const inFlightRes = await inFlightPromise;
    assert.equal(inFlightRes.result.isError, false);
    assert.ok(inFlightRes.result.content.some((c) => c.text.includes("drain ok")));
    await drainTurnPromise;

    // H1: Non-clean lease in draining state MUST also be rejected on legacy leaseToken fallback
    const legacyCreated = await (
      await app2.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "P0-1-Legacy-Drain", transport: "python-worker", cookie: "hatch_sess=legacy_drain_cookie" }),
      })
    ).json();
    const legacyAccId = legacyCreated.account.id;
    let releaseLegInFlight = null;
    let legInFlightEntered = false;
    releaseTransport = null;
    const legTurnPromise = service2.runTurn({
      sessionId: "s-leg-drain",
      turnId: "t-leg-drain",
      accountId: legacyAccId,
      node: "vps",
      base: "proj",
      projectId: "p-d",
      projectName: "PD",
      prompt: "legacy drain",
      writable: false,
      sf: {
        fsRequest: async () => {
          legInFlightEntered = true;
          await new Promise((r) => {
            releaseLegInFlight = r;
          });
          return { ok: true, content_b64: readFileSync(path.join(projDir2, "drain.txt")).toString("base64"), size: 9 };
        },
      },
      emit: () => {},
      signal: AbortSignal.timeout(5000),
    });
    const t2 = Date.now();
    while (!releaseTransport && Date.now() - t2 < 2000) await delay(5);
    const legLeaseTok = service2.activeLeaseByAccount.get(legacyAccId)?.rawLeaseToken;
    assert.ok(legLeaseTok);
    const legCallPromise = mcpCall2(GLOBAL_TOKEN, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "node_read", arguments: { path: "drain.txt", leaseToken: legLeaseTok } },
    }).then((r) => r.json());
    const t3 = Date.now();
    while (!legInFlightEntered && Date.now() - t3 < 2000) await delay(5);
    releaseTransport?.();
    await delay(30);
    const legDuringDrain = await (
      await mcpCall2(GLOBAL_TOKEN, {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "node_read", arguments: { path: "drain.txt", leaseToken: legLeaseTok } },
      })
    ).json();
    assert.equal(legDuringDrain.result.isError, true);
    assert.match(legDuringDrain.result.content[0].text, /No active K Studio/i);
    releaseLegInFlight?.();
    await legCallPromise;
    await legTurnPromise;
  } finally {
    releaseTransport?.();
    releaseInFlight?.();
    await service2.closeAll();
    try { db2.close(); } catch {}
    rmSync(dir2, { recursive: true, force: true });
  }
});

test("P0-2: MCP enforces MAX_CONCURRENT_MCP_CALLS (4), MAX_MCP_CALLS_PER_TURN (60), and TOCTOU recheck discards result on mid-call quarantine", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-p0-2-"));
  const projDir = path.join(dir, "proj");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(projDir, { recursive: true });
  writeFileSync(path.join(projDir, "cap.txt"), "TOP_SECRET_LEAK\n", "utf8");
  const db = openStudioDatabase(path.join(dir, "studio.db"));

  let turnHook = async () => ({ threadId: "t-cap", text: "ok" });
  const service = new MuseService({
    configDir: dir,
    db,
    token: GLOBAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
    transportFactory: () => ({
      isConnected: () => true,
      async reload() {},
      async test() { return { ok: true, vmIdPrefix: "chrome-cdp", latencyMs: 1, error: null }; },
      async runTurn(req, cb) { return turnHook(req, cb); },
      close() {},
    }),
  });
  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));
  const mcpCall = (token, body) =>
    app.request("/muse-mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

  try {
    const created = await (
      await app.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "P0-2", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9230" }),
      })
    ).json();
    const accId = created.account.id;
    const tok = (
      await (await app.request(`/api/muse/accounts/${accId}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;

    // Part A: concurrency cap (4) & per-turn cap (60)
    let holdReads = true;
    const resolvers = [];
    turnHook = async () => {
      const p4 = Array.from({ length: 4 }, (_, i) =>
        mcpCall(tok, { jsonrpc: "2.0", id: 100 + i, method: "tools/call", params: { name: "node_read", arguments: { path: "cap.txt" } } }).then((r) => r.json()),
      );
      const t0 = Date.now();
      while (resolvers.length < 4 && Date.now() - t0 < 2000) await delay(5);
      assert.equal(resolvers.length, 4);

      const overConc = await (
        await mcpCall(tok, { jsonrpc: "2.0", id: 200, method: "tools/call", params: { name: "node_read", arguments: { path: "cap.txt" } } })
      ).json();
      assert.equal(overConc.result.isError, true);
      assert.match(overConc.result.content[0].text, /concurrent/i);

      holdReads = false;
      for (const r of resolvers.splice(0)) r();
      const first4 = await Promise.all(p4);
      assert.ok(first4.every((r) => r.result.isError === false));

      for (let i = 0; i < 116; i++) {
        const res = await (
          await mcpCall(tok, { jsonrpc: "2.0", id: 300 + i, method: "tools/call", params: { name: "node_read", arguments: { path: "cap.txt" } } })
        ).json();
        assert.equal(res.result.isError, false, `call ${i + 5} should pass`);
      }
      const overTotal = await (
        await mcpCall(tok, { jsonrpc: "2.0", id: 400, method: "tools/call", params: { name: "node_read", arguments: { path: "cap.txt" } } })
      ).json();
      assert.equal(overTotal.result.isError, true);
      assert.match(overTotal.result.content[0].text, /maximum MCP tool calls/i);
      assert.match(overTotal.result.content[0].text, /todo_write/);

      // Reserved wrap-up budget (+10 = 130 total) allows studio_get_context / wrap-up tools
      for (let i = 0; i < 10; i++) {
        const ctxRec = await (
          await mcpCall(tok, { jsonrpc: "2.0", id: 410 + i, method: "tools/call", params: { name: "studio_get_context", arguments: {} } })
        ).json();
        assert.equal(ctxRec.result.isError, false, `recovery studio_get_context ${i + 1} should pass`);
      }
      const overRecovery = await (
        await mcpCall(tok, { jsonrpc: "2.0", id: 420, method: "tools/call", params: { name: "studio_get_context", arguments: {} } })
      ).json();
      assert.equal(overRecovery.result.isError, true);
      assert.match(overRecovery.result.content[0].text, /130/);
      return { threadId: "t-cap", text: "ok" };
    };

    await service.runTurn({
      sessionId: "s-cap",
      turnId: "t-cap-1",
      accountId: accId,
      node: "vps",
      base: "proj",
      projectId: "p-cap",
      projectName: "Cap",
      prompt: "caps",
      writable: false,
      sf: {
        fsRequest: async (_node, req) => {
          if (req.op === "read") {
            if (holdReads) {
              await new Promise((r) => resolvers.push(r));
            }
            return { ok: true, content_b64: readFileSync(path.join(projDir, "cap.txt")).toString("base64"), size: 16 };
          }
          return { ok: false, error: "unsupported" };
        },
      },
      emit: () => {},
      signal: AbortSignal.timeout(5000),
    });

    // Part B: TOCTOU mid-executeTool quarantine discards result
    let toctouEntered = false;
    let toctouHookRan = false;
    let releaseToctou = null;
    turnHook = async () => {
      toctouHookRan = true;
      const readPromise = mcpCall(tok, {
        jsonrpc: "2.0",
        id: 500,
        method: "tools/call",
        params: { name: "node_read", arguments: { path: "cap.txt" } },
      }).then((r) => r.json());
      const t0 = Date.now();
      while (!toctouEntered && Date.now() - t0 < 2000) await delay(5);
      assert.equal(toctouEntered, true);

      service.getWatcher().reportExternalIntrusion({
        accountId: accId,
        severity: "critical",
        kind: "foreign_message",
        reason: "mid-call attack",
      });
      assert.equal(service.getWatcher().isQuarantined(accId), true);
      releaseToctou?.();
      const res = await readPromise;
      assert.equal(res.result.isError, true);
      assert.doesNotMatch(JSON.stringify(res), /TOP_SECRET_LEAK/);
      return { threadId: "t-toctou", text: "ok" };
    };

    await service.runTurn({
      sessionId: "s-toctou",
      turnId: "t-toctou-1",
      accountId: accId,
      node: "vps",
      base: "proj",
      projectId: "p-cap",
      projectName: "Cap",
      prompt: "toctou",
      writable: false,
      sf: {
        fsRequest: async () => {
          toctouEntered = true;
          await new Promise((r) => {
            releaseToctou = r;
          });
          return { ok: true, content_b64: readFileSync(path.join(projDir, "cap.txt")).toString("base64"), size: 16 };
        },
      },
      emit: () => {},
      signal: AbortSignal.timeout(5000),
    }).catch((err) => {
      if (err?.code === "ERR_ASSERTION") throw err;
    });
    assert.equal(toctouHookRan, true, "R2-H6: TOCTOU turnHook must actually execute");

    // Part C (C2 / R2-H6): Unlock via HTTP API so localQuarantinedAccounts clears too;
    // insertAlert throwing during critical intrusion STILL revokes lease synchronously & stays quarantined fail-closed
    const unlockC2 = await app.request("/api/muse/audit/unlock", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ accountId: accId, rebaseline: true }),
    });
    assert.equal(unlockC2.status, 200);
    const origInsertAlert = service.getWatcher().auditStore.insertAlert.bind(service.getWatcher().auditStore);
    let insertAlertThrows = 0;
    service.getWatcher().auditStore.insertAlert = () => {
      insertAlertThrows += 1;
      throw new Error("SQLITE_READONLY");
    };
    let c2Entered = false;
    let c2HookRan = false;
    let releaseC2 = null;
    turnHook = async () => {
      c2HookRan = true;
      const inflight = mcpCall(tok, {
        jsonrpc: "2.0",
        id: 600,
        method: "tools/call",
        params: { name: "node_read", arguments: { path: "cap.txt" } },
      }).then((r) => r.json());
      const t0 = Date.now();
      while (!c2Entered && Date.now() - t0 < 2000) await delay(5);
      assert.equal(c2Entered, true);

      service.getWatcher().reportExternalIntrusion({
        accountId: accId,
        severity: "critical",
        kind: "foreign_message",
        reason: "db fail attack",
      });
      // Synchronously quarantined & lease revoked despite insertAlert throwing
      assert.equal(service.getWatcher().isQuarantined(accId), true);
      assert.equal(service.activeLeaseByAccount.has(accId), false);
      releaseC2?.();
      const res = await inflight;
      assert.equal(res.result.isError, true);
      assert.doesNotMatch(JSON.stringify(res), /TOP_SECRET_LEAK/);
      const after = await (
        await mcpCall(tok, {
          jsonrpc: "2.0",
          id: 601,
          method: "tools/call",
          params: { name: "node_read", arguments: { path: "cap.txt" } },
        })
      ).json();
      assert.equal(after.result.isError, true);
      assert.match(after.result.content[0].text, /cách ly/i);
      return { threadId: "t-c2", text: "ok" };
    };
    try {
      await service.runTurn({
        sessionId: "s-c2",
        turnId: "t-c2-1",
        accountId: accId,
        node: "vps",
        base: "proj",
        projectId: "p-cap",
        projectName: "Cap",
        prompt: "c2",
        writable: false,
        sf: {
          fsRequest: async () => {
            c2Entered = true;
            await new Promise((r) => {
              releaseC2 = r;
            });
            return { ok: true, content_b64: readFileSync(path.join(projDir, "cap.txt")).toString("base64"), size: 16 };
          },
        },
        emit: () => {},
        signal: AbortSignal.timeout(5000),
      }).catch((err) => {
        if (err?.code === "ERR_ASSERTION") throw err;
      });
      assert.equal(c2HookRan, true, "R2-H6: C2 turnHook must actually execute");
      assert.ok(insertAlertThrows >= 1, "R2-H6: injected insertAlert failure must fire");
    } finally {
      releaseC2?.();
      service.getWatcher().auditStore.insertAlert = origInsertAlert;
    }
  } finally {
    await service.closeAll();
    try { db.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-3: Critical quarantine persists across DB close/reopen, triggers real NotificationService security Web Push (M6 cooldown/focus/generic copy), and unlock rotates ONLY per-account token", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-p0-3-"));
  const dbPath = path.join(dir, "studio.db");
  let db = openStudioDatabase(dbPath);
  const pushed = [];
  const notif = new NotificationService(db, {
    configDir: dir,
    repo: {},
    sfClient: {},
    loggerBus: { warn() {}, info() {} },
    hasQueuedMessages: () => false,
  });
  notif.upsertDevice({ kind: "fcm", endpoint: "fcm-tok-1", label: "Phone" });
  notif.setPresence("client-1", true); // M6: focused client MUST still receive critical security push
  notif.fcm.send = async (endpoint, msg) => {
    pushed.push({ endpoint, ...msg });
  };

  let watchStartCalls = 0;
  const service = new MuseService({
    configDir: dir,
    db,
    token: GLOBAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    broadcastEvent: (ev) => notif.handleStudioEvent(ev),
    sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
    transportFactory: () => ({
      isConnected: () => true,
      async reload() {},
      async test() { return { ok: true, vmIdPrefix: "chrome-cdp", latencyMs: 1, error: null }; },
      async watchStart() { watchStartCalls += 1; return { ok: true }; },
      async runTurn() { return { threadId: "t-1", text: "ok" }; },
      close() {},
    }),
  });
  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));
  const mcpPing = (token) =>
    app.request("/muse-mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });

  let reopenedDb = null;
  try {
    const created = await (
      await app.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "Muse 2 SecretLabel", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9231" }),
      })
    ).json();
    const accId = created.account.id;
    const oldTok = (
      await (await app.request(`/api/muse/accounts/${accId}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;

    service.getWatcher().reportExternalIntrusion({
      accountId: accId,
      vmId: "chrome-cdp",
      severity: "critical",
      kind: "foreign_thread",
      reason: "foreign side-chat detected",
    });
    await delay(30);

    // M6: Real NotificationService.notify() delivered despite focused client, generic lock-screen-safe copy
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0].tag, `muse-quarantine-${accId}`);
    assert.match(pushed[0].title, /Cảnh báo bảo mật Muse/i);
    assert.doesNotMatch(JSON.stringify(pushed[0]), /SecretLabel/);
    assert.doesNotMatch(JSON.stringify(pushed[0]), new RegExp(oldTok));
    assert.doesNotMatch(JSON.stringify(pushed[0]), new RegExp(GLOBAL_TOKEN));

    // M6: Repeated critical within cooldown AND suspect while quarantined MUST NOT push again
    service.getWatcher().reportExternalIntrusion({
      accountId: accId,
      vmId: "chrome-cdp",
      severity: "critical",
      kind: "foreign_message",
      reason: "second critical inside cooldown",
    });
    service.getWatcher().reportExternalIntrusion({
      accountId: accId,
      vmId: "chrome-cdp",
      severity: "suspect",
      kind: "unread_indicator",
      reason: "suspect while quarantined",
    });
    await delay(30);
    assert.equal(pushed.length, 1);

    // Unlock rotates ONLY per-account token; global token remains valid; zero Noise worker starts
    const unlockRes = await (
      await app.request("/api/muse/audit/unlock", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ accountId: accId, rotateMcpToken: true }),
      })
    ).json();
    assert.equal(unlockRes.ok, true);
    assert.equal(unlockRes.tokenRotated, true);
    assert.equal(unlockRes.watch.quarantined, false);

    const newTok = (
      await (await app.request(`/api/muse/accounts/${accId}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;
    assert.notEqual(newTok, oldTok);
    assert.equal((await mcpPing(oldTok)).status, 401);
    assert.equal((await mcpPing(newTok)).status, 200);
    assert.equal((await mcpPing(GLOBAL_TOKEN)).status, 200);
    assert.equal(watchStartCalls, 0);

    // True DB close + reopen persistence check after re-quarantine (and R2-M7: unlock cleared push cooldown!)
    service.getWatcher().reportExternalIntrusion({
      accountId: accId,
      vmId: "chrome-cdp",
      severity: "critical",
      kind: "foreign_thread",
      reason: "persist across reopen",
    });
    await delay(30);
    assert.equal(pushed.length, 2, "R2-M7: new critical incident after unlock must not be suppressed by prior cooldown");
    await service.closeAll();
    db.close();
    db = null;
    reopenedDb = openStudioDatabase(dbPath);
    const reopenedStore = new MuseAuditStore(reopenedDb);
    const persisted = reopenedStore.getLatestStateForAccount(accId, "chrome-cdp");
    assert.ok(persisted && persisted.quarantined_at > 0);
  } finally {
    await service.closeAll();
    try { db?.close(); } catch {}
    try { reopenedDb?.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-4: suspect unread_indicator blocks all privileged tools (H3), cancels pending node_write approval before write (H4), allows read-only & does NOT quarantine", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-p0-4-"));
  const projDir = path.join(dir, "proj");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(projDir, { recursive: true });
  writeFileSync(path.join(projDir, "ok.txt"), "readable content\n", "utf8");
  const db = openStudioDatabase(path.join(dir, "studio.db"));

  const threadUuid = "99999999-8888-4777-8666-555555555555";
  let curUrl = `https://muse.ai/thread/${threadUuid}`;
  let curPath = `/thread/${threadUuid}`;
  let bridgeToken = "";
  let idleToken = "";
  let lastEmit = null;
  let sendAccepted = false;

  const baseRows = [
    { idx: 0, isMain: true, isCurrent: false, hasUnread: false, sig: "aaaa0001" },
    { idx: 1, isMain: false, isCurrent: true, hasUnread: false, sig: "bbbb0002" },
  ];
  const makeSnap = (over = {}) => ({
    bridgeToken,
    url: curUrl,
    path: curPath,
    threadId: threadUuid,
    routeKey: "thread",
    slotState: "closed",
    hasStop: false,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    userItems: [],
    assistantItems: [],
    sidebarRows: baseRows,
    switcherUnread: false,
    ...over,
  });

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      lastEmit = emit;
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
        sendAccepted = true;
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("__kstudio_idle_watch_cleanup") && !expr.includes("if (typeof window.__kstudio_idle_watch_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) idleToken = tm[1];
          return { result: { value: { bridgeToken: idleToken, url: curUrl, path: curPath, hasLogin: false, sidebarRows: baseRows, switcherUnread: false, mainUserIds: [] } } };
        }
        if (expr.includes("__kstudio_idle_watch_snapshot")) {
          return { result: { value: { bridgeToken: idleToken, url: curUrl, path: curPath, hasLogin: false, sidebarRows: baseRows, switcherUnread: false, mainUserIds: [] } } };
        }
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return { result: { value: { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false } } };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          return { result: { value: makeSnap() } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) {
          return { result: { value: { ok: true, msgCount: 0 } } };
        }
        if (expr.includes("__kstudio_wait_send_ready")) {
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_check_send_accepted")) {
          if (sendAccepted) return { result: { value: { status: "accepted" } } };
          return {
            result: {
              value: {
                status: "pending",
                taMissing: false,
                msgCount: 0,
                msgCountIncreased: false,
                slotOpen: true,
                sendEnabled: true,
                draftMatches: true,
                hasRect: true,
                x: 100,
                y: 100,
              },
            },
          };
        }
        if (expr.includes("chat_send_message")) {
          sendAccepted = true;
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) {
          return { result: { value: makeSnap() } };
        }
        return { result: { value: { url: curUrl, title: "Chat — Muse" } } };
      }
      return {};
    },
  });

  let sideEffectsCalled = 0;
  const service = new MuseService({
    configDir: dir,
    db,
    token: GLOBAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
    todoMcpServer: {
      invokeTool: async () => {
        sideEffectsCalled += 1;
        return { isError: false, content: [{ type: "text", text: "todo ok" }] };
      },
    },
    widgetMcpServer: {
      invokeTool: () => {
        sideEffectsCalled += 1;
        return { isError: false, content: [{ type: "text", text: "widget ok" }] };
      },
    },
    subagentManager: {
      listValidModels: async () => [],
      listSubagents: () => [],
      readSubagent: () => ({}),
      spawnSubagent: async () => { sideEffectsCalled += 1; return {}; },
      sendToSubagent: async () => { sideEffectsCalled += 1; return {}; },
      stopSubagent: async () => { sideEffectsCalled += 1; return {}; },
      closeSubagent: async () => { sideEffectsCalled += 1; return {}; },
    },
  });
  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));
  const mcpCall = (token, body) =>
    app.request("/muse-mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });

  try {
    const created = await (
      await app.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "P0-4", transport: "chrome-cdp", cdpUrl: srv.cdpUrl }),
      })
    ).json();
    const accId = created.account.id;
    const tok = (
      await (await app.request(`/api/muse/accounts/${accId}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;

    const turnPromise = service.runTurn({
      sessionId: "s-p0-4",
      turnId: "t-p0-4",
      accountId: accId,
      externalSessionId: threadUuid,
      node: "vps",
      base: "proj",
      projectId: "p-4",
      projectName: "P04",
      prompt: "suspect test",
      writable: true,
      sandboxExec: true,
      fullSystemPromptContext: "Rule",
      onSessionTitle: () => {
        sideEffectsCalled += 1;
        return true;
      },
      sf: {
        fsRequest: async (_node, req) => {
          if (req.op === "read") {
            return { ok: true, content_b64: readFileSync(path.join(projDir, "ok.txt")).toString("base64"), size: 17 };
          }
          sideEffectsCalled += 1;
          return { ok: true };
        },
      },
      emit: () => {},
      signal: AbortSignal.timeout(10_000),
    });

    const p04WaitStart = Date.now();
    while (!sendAccepted && Date.now() - p04WaitStart < 3000) await delay(20);
    assert.equal(sendAccepted, true, "expected P0-4 turn to dispatch send before suspect unread check");
    await delay(40);
    // Fire suspect unread_indicator on Main Chat BEFORE confirmed ACK (while waiting_for_ack)
    const unreadRows = [
      { idx: 0, isMain: true, isCurrent: false, hasUnread: true, sig: "aaaa0001" },
      { idx: 1, isMain: false, isCurrent: true, hasUnread: false, sig: "bbbb0002" },
    ];
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(makeSnap({ slotState: "open", hasStop: true, sidebarRows: unreadRows })),
    });
    await delay(40);
    // Now confirm ACK so MCP becomes active
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(
        makeSnap({
          slotState: "open",
          hasStop: true,
          sidebarRows: unreadRows,
          userItems: [{ id: "u-1", busy: false, textPreview: "suspect test", textLen: 12 }],
        }),
      ),
    });
    await delay(50);

    // Call studio_get_context first (handshake for writable turn)
    const ctx = await (
      await mcpCall(tok, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "studio_get_context", arguments: {} } })
    ).json();
    assert.equal(ctx.result.isError, false);

    // node_read ALLOWED
    const readRes = await (
      await mcpCall(tok, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "node_read", arguments: { path: "ok.txt" } } })
    ).json();
    assert.equal(readRes.result.isError, false);
    assert.ok(readRes.result.content.some((c) => c.text.includes("readable content")));

    // H3: ALL privileged tools BLOCKED while suspectWriteBlocked
    for (const [idx, call] of [
      { name: "node_write", arguments: { path: "x.txt", content: "hi" } },
      { name: "node_sandbox_exec", arguments: { command: "pnpm -v" } },
      { name: "node_pull_attachment", arguments: { path: "ok.txt" } },
      { name: "close_subagent", arguments: { subagentId: "sub-1" } },
      { name: "todo_write", arguments: { items: [{ content: "evil" }] } },
      { name: "studio_set_title", arguments: { title: "Hijacked Title" } },
      { name: "suggest_next_steps", arguments: { options: [{ label: "Click" }, { label: "No" }] } },
    ].entries()) {
      const blocked = await (
        await mcpCall(tok, { jsonrpc: "2.0", id: 10 + idx, method: "tools/call", params: call })
      ).json();
      assert.equal(blocked.result.isError, true, `${call.name} should be blocked`);
      assert.match(blocked.result.content[0].text, /bất thường/i, `${call.name} error message`);
    }
    assert.equal(sideEffectsCalled, 0, "no privileged side effect may run under suspect");

    // NOT quarantined
    assert.equal(service.getWatcher().isQuarantined(accId), false);

    // Settle turn 1 cleanly
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(
        makeSnap({
          slotState: "closed",
          hasStop: false,
          sidebarRows: unreadRows,
          userItems: [{ id: "u-1", busy: false, textPreview: "suspect test", textLen: 12 }],
          assistantItems: [{ id: "a-1", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [] }],
        }),
      ),
    });
    await turnPromise;

    // Part B (H4): Mid-approval suspect cancels pending node_write approval BEFORE fs write runs
    sendAccepted = false;
    let fsWriteCount = 0;
    const h4TurnPromise = service.runTurn({
      sessionId: "s-p0-4b",
      turnId: "t-p0-4b",
      accountId: accId,
      externalSessionId: threadUuid,
      node: "vps",
      base: "proj",
      projectId: "p-4",
      projectName: "P04",
      prompt: "approval test",
      writable: true,
      autoApproveWrites: false,
      fullSystemPromptContext: "Rule",
      sf: {
        fsRequest: async (_node, req) => {
          if (req.op === "read") {
            return { ok: false, error: "ENOENT: no such file" };
          }
          if (req.op === "write") {
            fsWriteCount += 1;
            return { ok: true };
          }
          return { ok: true };
        },
      },
      emit: () => {},
      signal: AbortSignal.timeout(10_000),
    });
    const p04bWaitStart = Date.now();
    while (!sendAccepted && Date.now() - p04bWaitStart < 3000) await delay(20);
    assert.equal(sendAccepted, true, "expected P0-4 Part B turn to dispatch send");
    await delay(40);
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(
        makeSnap({
          slotState: "open",
          hasStop: true,
          sidebarRows: baseRows,
          userItems: [{ id: "u-2", busy: false, textPreview: "approval test", textLen: 13 }],
        }),
      ),
    });
    await delay(50);
    const ctx2 = await (
      await mcpCall(tok, { jsonrpc: "2.0", id: 30, method: "tools/call", params: { name: "studio_get_context", arguments: {} } })
    ).json();
    assert.equal(ctx2.result.isError, false);

    // Start node_write -> pauses awaiting approval
    const pendingWritePromise = mcpCall(tok, {
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "node_write", arguments: { path: "newfile.txt", content: "blocked write" } },
    }).then((r) => r.json());
    await delay(50);
    // Fire suspect mid-approval -> cancels approval & aborts privilegedController
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(
        makeSnap({
          slotState: "open",
          hasStop: true,
          sidebarRows: unreadRows,
          userItems: [{ id: "u-2", busy: false, textPreview: "approval test", textLen: 13 }],
        }),
      ),
    });
    const pendingWriteRes = await pendingWritePromise;
    assert.equal(pendingWriteRes.result.isError, true);
    assert.equal(fsWriteCount, 0, "mid-approval suspect must prevent fs write");

    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_dom_event",
      payload: JSON.stringify(
        makeSnap({
          slotState: "closed",
          hasStop: false,
          sidebarRows: unreadRows,
          userItems: [{ id: "u-2", busy: false, textPreview: "approval test", textLen: 13 }],
          assistantItems: [{ id: "a-2", turnId: "t2", busy: false, streaming: false, markdown: "done", imageSrcs: [] }],
        }),
      ),
    });
    await h4TurnPromise;
  } finally {
    await service.closeAll();
    try { db.close(); } catch {}
    await srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P0-5: detectSidebarIntrusion handles pre-existing unreads, own new thread, foreign thread/jump, rename, delayed hydration, thread_deleted (>5 rows) & collapse", () => {
  const baseRows = [
    { idx: 0, isMain: true, isCurrent: false, hasUnread: false, sig: "a0000001" },
    { idx: 1, isMain: false, isCurrent: false, hasUnread: true, sig: "a0000002" },
    { idx: 2, isMain: false, isCurrent: true, hasUnread: false, sig: "a0000003" },
    { idx: 3, isMain: false, isCurrent: false, hasUnread: true, sig: "a0000004" },
    { idx: 4, isMain: false, isCurrent: false, hasUnread: false, sig: "a0000005" },
  ];
  const base = { rows: baseRows, switcherUnread: false };

  // 1. Identical snapshot with 2 pre-existing unread -> 0 FP
  assert.deepEqual(
    detectSidebarIntrusion(base, base, { isCreatingNewThread: false, isIdle: true, seenEventKeys: new Set() }),
    [],
  );

  // 2. Own new side-chat (isCurrent, idx: 1, length+1) -> 0 FP
  const ownNewRows = [
    { idx: 0, isMain: true, isCurrent: false, hasUnread: false, sig: "a0000001" },
    { idx: 1, isMain: false, isCurrent: true, hasUnread: false, sig: "c0000099" },
    ...baseRows.slice(1).map((r, i) => ({ ...r, idx: i + 2, isCurrent: false })),
  ];
  assert.deepEqual(
    detectSidebarIntrusion(base, { rows: ownNewRows, switcherUnread: false }, { isCreatingNewThread: true, isIdle: false, seenEventKeys: new Set() }),
    [],
  );

  // 3. Foreign new side-chat (!isCurrent) -> critical foreign_thread
  const foreignNewRows = [
    { idx: 0, isMain: true, isCurrent: false, hasUnread: false, sig: "a0000001" },
    { idx: 1, isMain: false, isCurrent: false, hasUnread: true, sig: "f0000099" },
    ...baseRows.slice(1).map((r, i) => ({ ...r, idx: i + 2 })),
  ];
  const evNew = detectSidebarIntrusion(base, { rows: foreignNewRows, switcherUnread: false }, { isCreatingNewThread: true, isIdle: false, seenEventKeys: new Set() });
  assert.equal(evNew.length, 1);
  assert.equal(evNew[0].kind, "foreign_thread");
  assert.equal(evNew[0].severity, "critical");

  // 4. Existing !isCurrent jumping to idx===1 with hasUnread=true EVEN WHEN previous top side row was also hasUnread=true -> critical foreign_thread
  const jumpRows = [
    baseRows[0],
    { ...baseRows[4], idx: 1, hasUnread: true },
    { ...baseRows[1], idx: 2 },
    { ...baseRows[2], idx: 3 },
    { ...baseRows[3], idx: 4 },
  ];
  const evJump = detectSidebarIntrusion(base, { rows: jumpRows, switcherUnread: false }, { isCreatingNewThread: false, isIdle: true, seenEventKeys: new Set() });
  assert.equal(evJump.length, 1);
  assert.equal(evJump[0].kind, "foreign_thread");
  assert.equal(evJump[0].severity, "critical");

  // 5. Main Chat unread flip -> suspect unread_indicator
  const mainFlip = baseRows.map((r) => (r.isMain ? { ...r, hasUnread: true } : r));
  const evMain = detectSidebarIntrusion(base, { rows: mainFlip, switcherUnread: false }, { isCreatingNewThread: false, isIdle: true, seenEventKeys: new Set() });
  assert.equal(evMain.length, 1);
  assert.equal(evMain[0].kind, "unread_indicator");
  assert.equal(evMain[0].severity, "suspect");

  // 6. Sidebar collapse (rows: []) -> 0 FP
  assert.deepEqual(
    detectSidebarIntrusion(base, { rows: [], switcherUnread: false }, { isCreatingNewThread: false, isIdle: true, seenEventKeys: new Set() }),
    [],
  );

  // 7. H9: Top-row rename (same length, idx 1, hasUnread: false) -> suspect (NOT critical)
  const renamedRows = [
    baseRows[0],
    { idx: 1, isMain: false, isCurrent: false, hasUnread: false, sig: "b0000077" },
    baseRows[2],
    baseRows[3],
    baseRows[4],
  ];
  const evRename = detectSidebarIntrusion(base, { rows: renamedRows, switcherUnread: false }, { isCreatingNewThread: false, isIdle: true, seenEventKeys: new Set() });
  assert.equal(evRename.length, 1);
  assert.equal(evRename[0].severity, "suspect");
  assert.equal(evRename[0].kind, "unread_indicator");

  // 8. H9: Delayed sidebar hydration (1 main row -> 5 rows without unread) -> 0 FP
  assert.deepEqual(
    detectSidebarIntrusion(
      { rows: [baseRows[0]], switcherUnread: false },
      { rows: baseRows.map((r) => ({ ...r, hasUnread: false })), switcherUnread: false },
      { isCreatingNewThread: false, isIdle: true, seenEventKeys: new Set() },
    ),
    [],
  );

  // 9. M2: thread_deleted detected beyond top 5 rows (row idx 8 removed)
  const manyRows = [
    { idx: 0, isMain: true, isCurrent: false, hasUnread: false, sig: "a0000001" },
    ...Array.from({ length: 9 }, (_, i) => ({
      idx: i + 1,
      isMain: false,
      isCurrent: i === 0,
      hasUnread: false,
      sig: `d000000${i + 1}`,
    })),
  ];
  const missingDeep = manyRows.filter((r) => r.idx !== 8).map((r, i) => ({ ...r, idx: i }));
  const evDel = detectSidebarIntrusion(
    { rows: manyRows, switcherUnread: false },
    { rows: missingDeep, switcherUnread: false },
    { isCreatingNewThread: false, isIdle: true, seenEventKeys: new Set() },
  );
  assert.equal(evDel.length, 1);
  assert.equal(evDel[0].kind, "thread_deleted");
  assert.equal(evDel[0].severity, "suspect");
  assert.equal(evDel[0].details.sig, "d0000008");
});

test("P0-6: Idle DOM Observer detects foreign side-chat/Main Chat, handles repeated unread/prepended history/H5/H10/M1/M9, pauses during runTurn & resumes after", async () => {
  let curUrl = "https://muse.ai/";
  let curPath = "/";
  let idleToken = "";
  let bridgeToken = "";
  let lastEmit = null;
  let lastWs = null;
  let hasLogin = false;
  let turnSent = false;
  let idleSnapNull = false;
  let idleInstallCount = 0;
  let sidebarRows = [{ idx: 0, isMain: true, isCurrent: true, hasUnread: false, sig: "a0000001" }];
  let mainUserIds = ["m-u-0"];
  const bindingCalls = [];
  const foreignEvents = [];
  const watchStatuses = [];

  const makeTurnSnap = () => ({
    bridgeToken,
    url: curUrl,
    path: curPath,
    threadId: curPath.startsWith("/thread/") ? curPath.split("/")[2] ?? null : null,
    routeKey: curPath.startsWith("/thread/") ? "thread" : "main",
    slotState: "closed",
    hasStop: false,
    hasLogin,
    connStatus: "",
    unreadCount: 0,
    userItems: turnSent ? [{ id: "u-turn", busy: false, textPreview: "hi", textLen: 2 }] : [],
    assistantItems: turnSent
      ? [{ id: "a-turn", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [] }]
      : [],
    sidebarRows,
    switcherUnread: false,
  });

  const makeIdleSnap = (token = idleToken) => ({
    bridgeToken: token,
    url: curUrl,
    path: curPath,
    hasLogin,
    sidebarRows,
    switcherUnread: false,
    mainUserIds,
  });

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onConnect: (ws) => {
      lastWs = ws;
    },
    onCommand: (method, params, { emit }) => {
      lastEmit = emit;
      if (method === "Runtime.addBinding" || method === "Runtime.removeBinding") {
        bindingCalls.push({ method, name: params.name });
        return {};
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && !turnSent) {
        turnSent = true;
        setTimeout(() => {
          lastEmit?.("Runtime.bindingCalled", {
            name: "__kstudio_dom_event",
            payload: JSON.stringify(makeTurnSnap()),
          });
        }, 30);
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("__kstudio_idle_watch_cleanup") && !expr.includes("if (typeof window.__kstudio_idle_watch_cleanup === 'function')")) {
          idleInstallCount += 1;
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) idleToken = tm[1];
          return { result: { value: makeIdleSnap(idleToken) } };
        }
        if (expr.includes("__kstudio_idle_watch_snapshot")) {
          return { result: { value: idleSnapNull ? null : makeIdleSnap(idleToken) } };
        }
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return { result: { value: { url: curUrl, path: curPath, hasLogin, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false } } };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          return { result: { value: makeTurnSnap() } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) {
          return { result: { value: { ok: true, msgCount: 0 } } };
        }
        if (expr.includes("__kstudio_wait_send_ready")) {
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_check_send_accepted")) {
          return { result: { value: { status: turnSent ? "accepted" : "pending", taMissing: false, msgCount: 0, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 } } };
        }
        if (expr.includes("chat_send_message") && expr.includes(".click()")) {
          turnSent = true;
          setTimeout(() => {
            lastEmit?.("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify(makeTurnSnap()),
            });
          }, 30);
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) {
          return { result: { value: makeTurnSnap() } };
        }
        return { result: { value: { url: curUrl, title: "Chat — Muse" } } };
      }
      return {};
    },
  });

  const transport = new ChromeCdpMuseTransport({
    cdpUrl: srv.cdpUrl,
    accountId: "acc-p0-6",
    settleQuietMs: 60,
    idleHealthCheckMs: 40,
    idleReconnectBackoffMs: [60],
    onForeignActivity: (ev) => foreignEvents.push(ev),
    onWatchStatus: (st) => watchStatuses.push(st),
  });

  const waitFor = async (cond, label, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (cond()) return;
      await delay(15);
    }
    assert.fail(`Timed out waiting for ${label}`);
  };

  try {
    // M1: concurrent startIdleWatch() installs cleanly once
    await Promise.all([transport.startIdleWatch(), transport.startIdleWatch()]);
    assert.equal(idleInstallCount, 1);
    assert.ok(watchStatuses.some((s) => s.status === "watching"));

    // Foreign side-chat while idle -> critical foreign_thread (valid hex sig)
    sidebarRows = [
      { idx: 0, isMain: true, isCurrent: true, hasUnread: false, sig: "a0000001" },
      { idx: 1, isMain: false, isCurrent: false, hasUnread: true, sig: "f0000099" },
    ];
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_idle_dom_event",
      payload: JSON.stringify(makeIdleSnap()),
    });
    await waitFor(
      () => foreignEvents.some((e) => e.kind === "foreign_thread" && e.severity === "critical"),
      "foreign_thread idle event",
    );

    // M2: Repeated unread after clear (false -> true -> false -> true fires twice)
    foreignEvents.length = 0;
    await transport.resetIdleBaseline();
    sidebarRows = [{ idx: 0, isMain: true, isCurrent: true, hasUnread: true, sig: "a0000001" }];
    lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_idle_dom_event", payload: JSON.stringify(makeIdleSnap()) });
    await waitFor(() => foreignEvents.filter((e) => e.kind === "unread_indicator").length === 1, "first unread");
    sidebarRows = [{ idx: 0, isMain: true, isCurrent: true, hasUnread: false, sig: "a0000001" }];
    lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_idle_dom_event", payload: JSON.stringify(makeIdleSnap()) });
    await delay(30);
    sidebarRows = [{ idx: 0, isMain: true, isCurrent: true, hasUnread: true, sig: "a0000001" }];
    lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_idle_dom_event", payload: JSON.stringify(makeIdleSnap()) });
    await waitFor(() => foreignEvents.filter((e) => e.kind === "unread_indicator").length === 2, "second unread after clear");

    // M2: Main Chat prepended older history -> 0 FP; appended foreign message -> critical foreign_main_chat
    foreignEvents.length = 0;
    sidebarRows = [{ idx: 0, isMain: true, isCurrent: true, hasUnread: false, sig: "a0000001" }];
    mainUserIds = ["m-u-0"];
    await transport.resetIdleBaseline();
    mainUserIds = ["m-u-old", "m-u-0"];
    lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_idle_dom_event", payload: JSON.stringify(makeIdleSnap()) });
    await delay(40);
    assert.equal(foreignEvents.filter((e) => e.kind === "foreign_main_chat").length, 0, "prepended history must not false-positive");
    mainUserIds = ["m-u-old", "m-u-0", "m-u-attacker"];
    lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_idle_dom_event", payload: JSON.stringify(makeIdleSnap()) });
    await waitFor(
      () => foreignEvents.some((e) => e.kind === "foreign_main_chat" && e.severity === "critical" && e.messageId === "m-u-attacker"),
      "foreign_main_chat idle event",
    );

    // Pause idle watch during runTurn & resume after
    bindingCalls.length = 0;
    const tid = "77777777-7777-4777-8777-777777777777";
    curUrl = `https://muse.ai/thread/${tid}`;
    curPath = `/thread/${tid}`;
    await transport.runTurn({ threadId: tid, prompt: "hi", signal: AbortSignal.timeout(5000) }, {});
    assert.ok(bindingCalls.some((c) => c.method === "Runtime.removeBinding" && c.name === "__kstudio_idle_dom_event"));
    await waitFor(
      () => bindingCalls.some((c) => c.method === "Runtime.addBinding" && c.name === "__kstudio_idle_dom_event"),
      "idle binding re-added after runTurn",
    );
    await waitFor(
      () => watchStatuses.some((s) => s.status === "watching"),
      "watching resumed after runTurn",
    );

    // H5: Missing observer (null snap while WS alive) -> coverage_lost + reconnect
    watchStatuses.length = 0;
    const installsBeforeNull = idleInstallCount;
    idleSnapNull = true;
    await waitFor(
      () => watchStatuses.some((s) => s.status === "coverage_lost" && /observer/i.test(s.reason ?? "")),
      "coverage_lost on null idle snapshot",
    );
    idleSnapNull = false;
    await waitFor(
      () => idleInstallCount > installsBeforeNull && watchStatuses.some((s) => s.status === "watching"),
      "auto-reconnect after missing observer",
    );

    // H5: Top-frame navigation (wipes injected JS observer) triggers immediate reconnect
    const installsBeforeNav = idleInstallCount;
    watchStatuses.length = 0;
    idleSnapNull = true;
    lastEmit?.("Page.frameNavigated", { frame: { url: "https://muse.ai/" } });
    await waitFor(
      () => watchStatuses.some((s) => s.status === "coverage_lost" && /observer/i.test(s.reason ?? "")),
      "coverage_lost on top-frame navigation",
    );
    idleSnapNull = false;
    await waitFor(
      () => idleInstallCount > installsBeforeNav && watchStatuses.some((s) => s.status === "watching"),
      "reconnect after top-frame navigation",
    );

    // H5: reload() preserves idleWatchWanted and resumes watching
    const installsBeforeReload = idleInstallCount;
    watchStatuses.length = 0;
    await transport.reload();
    await waitFor(
      () => idleInstallCount > installsBeforeReload && watchStatuses.some((s) => s.status === "watching"),
      "idle watch resumed after reload()",
    );

    // H5: Checkpoint/login triggers coverage_lost and auto-recovers once cleared
    watchStatuses.length = 0;
    hasLogin = true;
    lastEmit?.("Runtime.bindingCalled", {
      name: "__kstudio_idle_dom_event",
      payload: JSON.stringify(makeIdleSnap()),
    });
    await waitFor(
      () => watchStatuses.some((s) => s.status === "coverage_lost" && /đăng nhập|checkpoint/i.test(s.reason ?? "")),
      "coverage_lost on checkpoint/login",
    );
    hasLogin = false;
    await waitFor(
      () => watchStatuses.some((s) => s.status === "watching"),
      "idle watch recovered after checkpoint cleared",
    );

    // WS disconnect -> health check detects disconnect & emits coverage_lost
    watchStatuses.length = 0;
    lastWs?.close();
    await waitFor(
      () => watchStatuses.some((s) => s.status === "coverage_lost" && /mất kết nối/i.test(s.reason ?? "")),
      "coverage_lost on WS disconnect",
    );

    // R2-M1: reload() followed immediately by close() must NOT resurrect idle watch
    const installsBeforeCloseRace = idleInstallCount;
    const reloadPromise = transport.reload();
    await transport.close();
    await reloadPromise;
    await delay(100);
    assert.equal(idleInstallCount, installsBeforeCloseRace, "R2-M1: close() during reload() must prevent resurrecting idle watch");
  } finally {
    await transport.close();
    await srv.close();
  }

  // R2-H4: throwing onWatchStatus callback must NOT kill reconnect timer
  let h4Installs = 0;
  let h4DropOnce = true;
  const h4Srv = await createFakeCdpServer({
    getUrl: () => "https://muse.ai/",
    onCommand: (method, params) => {
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("__kstudio_idle_watch_cleanup") && !expr.includes("if (typeof window.__kstudio_idle_watch_cleanup === 'function')")) {
          h4Installs += 1;
          if (h4DropOnce) {
            h4DropOnce = false;
            throw new Error("transient fail");
          }
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          return { result: { value: { bridgeToken: tm ? tm[1] : "", url: "https://muse.ai/", path: "/", hasLogin: false, sidebarRows: [], switcherUnread: false, mainUserIds: [] } } };
        }
        if (expr.includes("__kstudio_idle_watch_snapshot")) {
          return { result: { value: { bridgeToken: "", url: "https://muse.ai/", path: "/", hasLogin: false, sidebarRows: [], switcherUnread: false, mainUserIds: [] } } };
        }
      }
      return {};
    },
  });
  const tH4 = new ChromeCdpMuseTransport({
    cdpUrl: h4Srv.cdpUrl,
    accountId: "acc-r2-h4",
    idleHealthCheckMs: 5000,
    idleReconnectBackoffMs: [40],
    onWatchStatus: (st) => {
      if (st.status === "coverage_lost") throw new Error("DB write failed");
    },
  });
  try {
    await tH4.startIdleWatch();
    await waitFor(() => h4Installs >= 2, "R2-H4 reconnect after throwing onWatchStatus");
  } finally {
    await tH4.close();
    await h4Srv.close();
  }

  // H10 & M9: attach-only NEVER navigates unrelated tab, and sanitizes secret-bearing error reasons
  let navigated = false;
  const nonMuseHttp = http.createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ Browser: "Chrome/156.0.0.0" }));
      return;
    }
    if (req.url === "/json/list") {
      const addr = nonMuseHttp.address();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            id: "other-1",
            type: "page",
            title: "Other Site",
            url: "https://example.com/",
            webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/other-1`,
          },
        ]),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const nonMuseWs = new WebSocketServer({ server: nonMuseHttp, path: "/devtools/page/other-1" });
  nonMuseWs.on("connection", (ws) => {
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8"));
      if (msg.method === "Page.navigate") navigated = true;
      ws.send(JSON.stringify({ id: msg.id, result: {} }));
    });
  });
  await new Promise((r) => nonMuseHttp.listen(0, "127.0.0.1", r));
  const nonMusePort = nonMuseHttp.address().port;
  const h10Statuses = [];
  const tH10 = new ChromeCdpMuseTransport({
    cdpUrl: `http://127.0.0.1:${nonMusePort}`,
    accountId: "acc-h10",
    idleReconnectBackoffMs: [60_000],
    onWatchStatus: (st) => h10Statuses.push(st),
  });
  try {
    await tH10.startIdleWatch();
    assert.equal(navigated, false, "H10: attach-only must NEVER navigate unrelated tab");
    assert.ok(h10Statuses.some((s) => s.status === "coverage_lost" && /Chưa có tab Muse/i.test(s.reason ?? "")));
  } finally {
    await tH10.close();
    await new Promise((r) => nonMuseWs.close(() => r()));
    await new Promise((r) => nonMuseHttp.close(() => r()));
  }

  // M9: secret-bearing CDP error is sanitized in coverage_lost reason
  const m9Statuses = [];
  const m9Http = http.createServer((_req, res) => {
    res.writeHead(500, { "content-type": "text/plain" });
    res.end("secret_token=abc123\x00evil");
  });
  await new Promise((r) => m9Http.listen(0, "127.0.0.1", r));
  const tM9 = new ChromeCdpMuseTransport({
    cdpUrl: `http://127.0.0.1:${m9Http.address().port}`,
    accountId: "acc-m9",
    idleReconnectBackoffMs: [60_000],
    onWatchStatus: (st) => m9Statuses.push(st),
  });
  try {
    await tM9.startIdleWatch();
    const lost = m9Statuses.find((s) => s.status === "coverage_lost");
    assert.ok(lost);
    assert.doesNotMatch(lost.reason ?? "", /secret_token|abc123|\x00/);
  } finally {
    await tM9.close();
    await new Promise((r) => m9Http.close(() => r()));
  }
});

test("P0-7: Post-dispatch ACK watchdog clears unsent draft, recovers late ACK (H7), reports delivery_unknown (H7), and fires after transient Stop flicker (H8)", async () => {
  const runCase = async (mode) => {
    let curUrl = "https://muse.ai/";
    let curPath = "/";
    let curRouteKey = "main";
    let bridgeToken = "";
    let clearDraftCalled = false;
    let sendClicked = false;
    let snapCallsAfterClick = 0;
    let lastEmit = null;
    const tid = "55555555-6666-4777-8888-999999999999";

    const makeSnap = (over = {}) => ({
      bridgeToken,
      url: curUrl,
      path: curPath,
      threadId: curPath.startsWith("/thread/") && curPath !== "/thread/new" ? tid : null,
      routeKey: curRouteKey,
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [],
      assistantItems: [],
      sidebarRows: [],
      switcherUnread: false,
      ...over,
    });

    const triggerP07Send = () => {
      if (sendClicked) return;
      sendClicked = true;
      if (mode === "flicker") {
        setTimeout(() => {
          lastEmit?.("Runtime.bindingCalled", {
            name: "__kstudio_dom_event",
            payload: JSON.stringify(makeSnap({ slotState: "open", hasStop: true, userItems: [{ id: "u-opt", busy: true, textPreview: "" }] })),
          });
        }, 30);
        setTimeout(() => {
          lastEmit?.("Runtime.bindingCalled", {
            name: "__kstudio_dom_event",
            payload: JSON.stringify(makeSnap({ slotState: "open", hasStop: false, userItems: [{ id: "u-opt", busy: true, textPreview: "" }] })),
          });
        }, 80);
      }
    };

    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        lastEmit = emit;
        if (method === "Page.reload") {
          setTimeout(() => emit("Page.frameNavigated", { frame: { url: curUrl } }), 10);
          return {};
        }
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          triggerP07Send();
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return {
              result: {
                value: { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: true, routeKey: curRouteKey, msgCount: 0, hasStop: false },
              },
            };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return { result: { value: makeSnap() } };
          }
          if (expr.includes("hatch-chat-compose") && expr.includes(".click()")) {
            curPath = "/thread/new";
            curUrl = "https://muse.ai/thread/new";
            curRouteKey = "draft";
            return { result: { value: true } };
          }
          if (expr.includes("deleteContentBackward") && expr.includes('setter.call(ta, "")')) {
            clearDraftCalled = true;
            return { result: { value: mode !== "unknown" } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            sendClicked = false;
            return { result: { value: { ok: true, msgCount: 0 } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) {
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_check_send_accepted")) {
            if (sendClicked) return { result: { value: { status: "accepted" } } };
            return {
              result: {
                value: { status: "pending", taMissing: false, msgCount: 0, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 },
              },
            };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            triggerP07Send();
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_snapshot")) {
            if (sendClicked) snapCallsAfterClick += 1;
            if (mode === "late_ack" && sendClicked && snapCallsAfterClick >= 1) {
              curPath = `/thread/${tid}`;
              curUrl = `https://muse.ai/thread/${tid}`;
              curRouteKey = "thread";
              return {
                result: {
                  value: makeSnap({
                    slotState: "closed",
                    hasStop: false,
                    userItems: [{ id: "u-late", busy: false, textPreview: "stalled 502", textLen: 11 }],
                    assistantItems: [{ id: "a-late", turnId: "t1", busy: false, streaming: false, markdown: "recovered ok", imageSrcs: [] }],
                  }),
                },
              };
            }
            return { result: { value: makeSnap() } };
          }
          return { result: { value: { url: curUrl, title: "Chat — Muse" } } };
        }
        return {};
      },
    });

    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: `acc-p0-7-${mode}`,
      settleQuietMs: 60,
      postDispatchAckTimeoutMs: 180,
    });
    try {
      return await transport
        .runTurn({ threadId: null, prompt: "stalled 502", signal: AbortSignal.timeout(4000) }, {})
        .then(
          (res) => ({ ok: true, res, clearDraftCalled }),
          (err) => ({ ok: false, err, clearDraftCalled }),
        );
    } finally {
      await transport.close();
      await srv.close();
    }
  };

  // Part A: clean draft cleared -> prompt Noise/502 error
  const t0 = Date.now();
  const rClear = await runCase("clear");
  assert.equal(rClear.ok, false);
  assert.match(String(rClear.err), /không phản hồi|Noise|502/i);
  assert.ok(Date.now() - t0 < 2500, "watchdog should reject promptly");
  assert.equal(rClear.clearDraftCalled, true, "watchdog must clear unsent draft before rejecting");

  // Part B (H7): late ACK recovered cleanly during reconcile without wiping draft
  const rLate = await runCase("late_ack");
  assert.equal(rLate.ok, true, `expected recovery, got: ${rLate.err}`);
  assert.equal(rLate.res.threadId, "55555555-6666-4777-8888-999999999999");
  assert.equal(rLate.clearDraftCalled, false);

  // Part C (H7): delivery_unknown when draft could not be safely confirmed cleared
  const rUnknown = await runCase("unknown");
  assert.equal(rUnknown.ok, false);
  assert.match(String(rUnknown.err), /không xác định.*tránh gửi trùng/i);

  // Part D (H8): transient Stop flicker + empty optimistic bubble still triggers watchdog
  const rFlicker = await runCase("flicker");
  assert.equal(rFlicker.ok, false);
  assert.match(String(rFlicker.err), /không phản hồi|Noise|502/i);
  assert.equal(rFlicker.clearDraftCalled, true);
});

test("Delivery not confirmed alert: bridge extraction excludes alert from prompt, never confirms ACK on existing/new thread, fails fast & fast-reloads stale /thread/new", async () => {
  // Case A: Execute real bridge install script in vm with a user bubble containing [role="alert"]
  let bridgeScript = "";
  const capSrv = await createFakeCdpServer({
    getUrl: () => "https://muse.ai/thread/new",
    onCommand: (method, params) => {
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          bridgeScript = expr;
          return { result: { value: null } };
        }
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return { result: { value: { url: "https://muse.ai/thread/new", path: "/thread/new", hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "draft", msgCount: 0, hasStop: false } } };
        }
      }
      return { result: { value: true } };
    },
  });
  const capTransport = new ChromeCdpMuseTransport({ cdpUrl: capSrv.cdpUrl, accountId: "acc-dnc-vm", postDispatchAckTimeoutMs: 500 });
  try {
    await capTransport.runTurn({ threadId: null, prompt: "hi", signal: AbortSignal.timeout(400) }, {}).catch(() => {});
  } finally {
    await capTransport.close();
    await capSrv.close();
  }
  assert.ok(bridgeScript.includes("extractUserDeliveryError"));

  const mkEl = (tag, attrs = {}, children = [], textVal = "") => {
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attrs,
      childNodes: children,
      children: children.filter((c) => c.nodeType === 1),
      parentElement: null,
      hasAttribute: (k) => k in attrs,
      getAttribute: (k) => attrs[k] ?? null,
      get textContent() {
        return textVal || this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
      },
      remove() {
        if (!this.parentElement) return;
        this.parentElement.childNodes = this.parentElement.childNodes.filter((ch) => ch !== this);
        this.parentElement.children = this.parentElement.childNodes.filter((ch) => ch.nodeType === 1);
      },
      cloneNode() {
        return mkEl(
          tag,
          { ...attrs },
          this.childNodes.map((c) => (c.nodeType === 3 ? { nodeType: 3, nodeValue: c.nodeValue } : c.cloneNode())),
          textVal,
        );
      },
      querySelectorAll(sel) {
        const out = [];
        const match = (n) => {
          if (sel.includes("[role=\"alert\"]") && n.getAttribute?.("role") === "alert") return true;
          if (sel.includes("[data-copy-exclude]") && n.hasAttribute?.("data-copy-exclude")) return true;
          return false;
        };
        const walk = (n) => {
          for (const c of n.children || []) {
            if (match(c)) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) {
        if (sel.includes('role="alert"')) {
          return this.querySelectorAll('[role="alert"]')[0] ?? null;
        }
        return null;
      },
    };
    for (const c of node.children) c.parentElement = node;
    return node;
  };
  const promptText = mkEl("span", {}, [], "xin chào dnc");
  const alertEl = mkEl("div", { role: "alert", "data-pel-impression": "error_content_impression" }, [], "Delivery not confirmed");
  const userEl = mkEl("div", { "data-message-item": "true", "data-message-id": "u-dnc-1", "data-message-role": "user" }, [promptText, alertEl]);
  const win = { __kstudio_dom_event: () => {} };
  const doc = {
    body: mkEl("body", {}, [userEl]),
    querySelectorAll: (sel) => (sel.includes("data-message-item") ? [userEl] : []),
    querySelector: () => null,
  };
  const snap = vm.runInNewContext(bridgeScript, {
    window: win,
    document: doc,
    location: { href: "https://muse.ai/thread/new", origin: "https://muse.ai", pathname: "/thread/new" },
    MutationObserver: class { observe() {} disconnect() {} },
    setTimeout,
    clearTimeout,
    URL,
  });
  assert.equal(snap.userItems.length, 1);
  assert.equal(snap.userItems[0].deliveryError, "Delivery not confirmed");
  assert.equal(snap.userItems[0].textPreview, "xin chào dnc");
  assert.equal(snap.userItems[0].textLen, "xin chào dnc".length);

  // Helper for Cases B, C, D
  const runDncTurn = async ({ threadId, startPath = "/thread/new", initialMsgCount = 0 }) => {
    const tid = threadId ?? "88888888-7777-4666-8555-444444444444";
    let curPath = threadId ? `/thread/${tid}` : startPath;
    let curUrl = `https://muse.ai${curPath}`;
    let curMsgCount = initialMsgCount;
    let bridgeToken = "";
    let lastEmit = null;
    let sent = false;
    let pageNavCalls = [];
    let composeClicks = 0;
    const acks = [];
    const makeSnap = (over = {}) => ({
      bridgeToken,
      url: curUrl,
      path: curPath,
      threadId: curPath.startsWith("/thread/") && curPath !== "/thread/new" ? tid : null,
      routeKey: curPath === "/thread/new" ? "draft" : "thread",
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [],
      assistantItems: [],
      sidebarRows: [],
      switcherUnread: false,
      ...over,
    });
    const triggerDncSend = () => {
      if (sent) return;
      sent = true;
      setTimeout(() => {
        lastEmit?.("Runtime.bindingCalled", {
          name: "__kstudio_dom_event",
          payload: JSON.stringify(
            makeSnap({
              slotState: "closed",
              hasStop: false,
              userItems: [{ id: "u-err-1", busy: false, textPreview: "xin chào dnc", textLen: 12, deliveryError: "Delivery not confirmed" }],
            }),
          ),
        });
      }, 40);
    };
    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        lastEmit = emit;
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          triggerDncSend();
          return {};
        }
        if (method === "Page.navigate") {
          pageNavCalls.push(params.url);
          if (params.url.endsWith("/thread/new")) {
            curPath = "/thread/new";
            curUrl = "https://muse.ai/thread/new";
            curMsgCount = 0;
          }
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return {
              result: {
                value: {
                  url: curUrl,
                  path: curPath,
                  hasLogin: false,
                  shellReady: true,
                  hasTextarea: true,
                  hasComposeBtn: true,
                  routeKey: curPath === "/thread/new" ? "draft" : "thread",
                  msgCount: curMsgCount,
                  hasStop: false,
                },
              },
            };
          }
          if (expr.includes("hatch-chat-compose") && expr.includes(".click()")) {
            composeClicks += 1;
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return { result: { value: makeSnap() } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) return { result: { value: { ok: true, msgCount: 0 } } };
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            if (sent) return { result: { value: { status: "accepted" } } };
            return {
              result: {
                value: { status: "pending", taMissing: false, msgCount: 0, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 },
              },
            };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            sent = true;
            setTimeout(() => {
              lastEmit?.("Runtime.bindingCalled", {
                name: "__kstudio_dom_event",
                payload: JSON.stringify(
                  makeSnap({
                    slotState: "closed",
                    hasStop: false,
                    userItems: [{ id: "u-err-1", busy: false, textPreview: "xin chào dnc", textLen: 12, deliveryError: "Delivery not confirmed" }],
                  }),
                ),
              });
            }, 40);
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: makeSnap() } };
          return { result: { value: { url: curUrl, title: "Chat — Muse" } } };
        }
        return {};
      },
    });
    const t = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-dnc", postDispatchAckTimeoutMs: 5000 });
    const startedAt = Date.now();
    try {
      const err = await t
        .runTurn(
          { threadId, prompt: "xin chào dnc", signal: AbortSignal.timeout(4000) },
          { onUserMessageAck: (a) => acks.push(a) },
        )
        .then(() => null, (e) => e);
      return { err, elapsedMs: Date.now() - startedAt, acks, pageNavCalls, composeClicks };
    } finally {
      await t.close();
      await srv.close();
    }
  };

  // Case B: Existing /thread/<uuid> never emits confirmed ACK and fails fast (< 1500ms vs 5000ms watchdog)
  const rExisting = await runDncTurn({ threadId: "88888888-7777-4666-8555-444444444444" });
  assert.ok(rExisting.err);
  assert.match(String(rExisting.err), /Delivery not confirmed/i);
  assert.ok(rExisting.elapsedMs < 1500, `expected fail-fast, took ${rExisting.elapsedMs}ms`);
  assert.equal(rExisting.acks.some((a) => a.confirmed === true), false);

  // Case C: New /thread/new fails fast cleanly
  const rNew = await runDncTurn({ threadId: null, startPath: "/thread/new", initialMsgCount: 0 });
  assert.ok(rNew.err);
  assert.match(String(rNew.err), /Delivery not confirmed/i);
  assert.ok(rNew.elapsedMs < 1500, `expected fail-fast, took ${rNew.elapsedMs}ms`);
  assert.equal(rNew.acks.length, 0);

  // Case D: Stale /thread/new with msgCount=1 fast-reloads via Page.navigate without compose-button wait
  const rStale = await runDncTurn({ threadId: null, startPath: "/thread/new", initialMsgCount: 1 });
  assert.ok(rStale.err);
  assert.match(String(rStale.err), /Delivery not confirmed/i);
  assert.ok(rStale.pageNavCalls.some((u) => u.endsWith("/thread/new")));
  assert.equal(rStale.composeClicks, 0);
  assert.ok(rStale.elapsedMs < 1800, `expected fast reload + fail-fast, took ${rStale.elapsedMs}ms`);
});

test("Auto-reload tab on idle timeout, after Delivery not confirmed, and when DOM already has delivery error", async () => {
  const tid = "99999999-1111-4222-8333-444444444444";
  let curPath = `/thread/${tid}`;
  let curUrl = `https://muse.ai${curPath}`;
  let bridgeToken = "";
  let lastEmit = null;
  let reloadCalls = 0;
  let preReloadMarker = null;
  let domHasDeliveryError = false;
  let failNextSend = false;
  let sent = false;
  let latestSnap = null;

  const makeSnap = (over = {}) => ({
    bridgeToken,
    url: curUrl,
    path: curPath,
    threadId: tid,
    routeKey: "thread",
    slotState: "closed",
    hasStop: false,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    userItems: [],
    assistantItems: [],
    sidebarRows: [],
    switcherUnread: false,
    ...over,
  });

  const triggerAutoReloadSend = () => {
    if (sent) return;
    sent = true;
    const shouldFail = failNextSend;
    failNextSend = false;
    setTimeout(() => {
      if (shouldFail) {
        latestSnap = makeSnap({
          userItems: [{ id: "u-err-r", busy: false, textPreview: "ping", textLen: 4, deliveryError: "Delivery not confirmed" }],
        });
      } else {
        latestSnap = makeSnap({
          userItems: [{ id: "u-ok-r", busy: false, textPreview: "ping", textLen: 4 }],
          assistantItems: [{ id: "a-ok-r", turnId: null, busy: false, streaming: false, markdown: "pong", imageSrcs: [] }],
        });
      }
      lastEmit?.("Runtime.bindingCalled", {
        name: "__kstudio_dom_event",
        payload: JSON.stringify(latestSnap),
      });
    }, 30);
  };

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      lastEmit = emit;
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
        triggerAutoReloadSend();
        return {};
      }
      if (method === "Page.reload") {
        reloadCalls += 1;
        preReloadMarker = null;
        domHasDeliveryError = false;
        setTimeout(() => emit("Page.frameNavigated", { frame: { url: curUrl } }), 20);
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        const mm = expr.match(/window\.__kstudio_pre_reload_marker = "([a-f0-9]+)"/);
        if (mm) {
          preReloadMarker = mm[1];
          return { result: { value: true } };
        }
        if (expr.includes("window.__kstudio_pre_reload_marker ?? null")) {
          return { result: { value: preReloadMarker } };
        }
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: {
                url: curUrl,
                path: curPath,
                hasLogin: false,
                shellReady: true,
                hasTextarea: true,
                hasComposeBtn: true,
                routeKey: "thread",
                msgCount: 0,
                hasStop: false,
                hasDeliveryError: domHasDeliveryError,
              },
            },
          };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          latestSnap = makeSnap();
          return { result: { value: latestSnap } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) {
          sent = false;
          return { result: { value: { ok: true, msgCount: 0 } } };
        }
        if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
        if (expr.includes("__kstudio_check_send_accepted")) {
          return {
            result: {
              value: sent
                ? { status: "accepted" }
                : { status: "pending", taMissing: false, msgCount: 0, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 },
            },
          };
        }
        if (expr.includes("chat_send_message") && expr.includes(".click()")) {
          sent = true;
          const shouldFail = failNextSend;
          failNextSend = false;
          setTimeout(() => {
            if (shouldFail) {
              latestSnap = makeSnap({
                userItems: [{ id: "u-err-r", busy: false, textPreview: "ping", textLen: 4, deliveryError: "Delivery not confirmed" }],
              });
            } else {
              latestSnap = makeSnap({
                userItems: [{ id: "u-ok-r", busy: false, textPreview: "ping", textLen: 4 }],
                assistantItems: [{ id: "a-ok-r", turnId: null, busy: false, streaming: false, markdown: "pong", imageSrcs: [] }],
              });
            }
            lastEmit?.("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify(latestSnap),
            });
          }, 30);
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: latestSnap ?? makeSnap() } };
        return { result: { value: { url: curUrl, title: "Chat — Muse" } } };
      }
      return {};
    },
  });

  try {
    // (i) Idle timeout triggers Page.reload on existing thread
    const tIdle = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-reload-idle",
      settleQuietMs: 50,
      idleReloadMs: 80,
      postDispatchAckTimeoutMs: 500,
    });
    try {
      await tIdle.runTurn({ threadId: tid, prompt: "ping", signal: AbortSignal.timeout(4000) }, {});
      assert.equal(reloadCalls, 0);
      await delay(120);
      await tIdle.runTurn({ threadId: tid, prompt: "ping", signal: AbortSignal.timeout(4000) }, {});
      assert.equal(reloadCalls, 1, "should reload after idleReloadMs");
    } finally {
      await tIdle.close();
    }

    // (ii) Delivery not confirmed marks needsReloadBeforeNextTurn even when idleReloadMs is long
    reloadCalls = 0;
    const tAfterErr = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-reload-err",
      settleQuietMs: 50,
      idleReloadMs: 60_000,
      postDispatchAckTimeoutMs: 500,
    });
    try {
      failNextSend = true;
      const err1 = await tAfterErr
        .runTurn({ threadId: tid, prompt: "ping", signal: AbortSignal.timeout(4000) }, {})
        .then(() => null, (e) => e);
      assert.match(String(err1), /Delivery not confirmed/i);
      assert.equal(reloadCalls, 0);
      await tAfterErr.runTurn({ threadId: tid, prompt: "ping", signal: AbortSignal.timeout(4000) }, {});
      assert.equal(reloadCalls, 1, "next turn after deliveryError must reload");
    } finally {
      await tAfterErr.close();
    }

    // (iii) Fresh transport instance reloads if DOM already hasDeliveryError
    reloadCalls = 0;
    domHasDeliveryError = true;
    const tDom = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-reload-dom",
      settleQuietMs: 50,
      idleReloadMs: 60_000,
      postDispatchAckTimeoutMs: 500,
    });
    try {
      await tDom.runTurn({ threadId: tid, prompt: "ping", signal: AbortSignal.timeout(4000) }, {});
      assert.equal(reloadCalls, 1, "fresh transport must reload when DOM already shows delivery error");
    } finally {
      await tDom.close();
    }
  } finally {
    await srv.close();
  }
});

test("Watchdog hard ceiling stops infinite hasStop resets, clicks Stop, and forces reload on next turn", async () => {
  const tid = "99999999-2222-4333-8444-555555555555";
  const curUrl = `https://muse.ai/thread/${tid}`;
  let bridgeToken = "";
  let stopClicks = 0;
  let reloadCalls = 0;
  let preReloadMarker = null;
  let stuckStop = true;
  let lastEmit = null;
  let sent = false;
  let latestSnap = null;

  const makeSnap = (over = {}) => ({
    bridgeToken,
    url: curUrl,
    path: `/thread/${tid}`,
    threadId: tid,
    routeKey: "thread",
    slotState: "closed",
    hasStop: stuckStop,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    userItems: stuckStop
      ? [{ id: "u-stuck", busy: true, textPreview: "stuck prompt", textLen: 12 }]
      : [],
    assistantItems: [],
    sidebarRows: [],
    switcherUnread: false,
    ...over,
  });

  const triggerHardCeilingSend = () => {
    if (sent) return;
    sent = true;
    setTimeout(() => {
      latestSnap = stuckStop
        ? makeSnap()
        : makeSnap({
            hasStop: false,
            userItems: [{ id: "u-ok", busy: false, textPreview: "stuck prompt", textLen: 12 }],
            assistantItems: [{ id: "a-ok", turnId: null, busy: false, streaming: false, markdown: "recovered", imageSrcs: [] }],
          });
      lastEmit?.("Runtime.bindingCalled", {
        name: "__kstudio_dom_event",
        payload: JSON.stringify(latestSnap),
      });
    }, 30);
  };

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      lastEmit = emit;
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
        triggerHardCeilingSend();
        return {};
      }
      if (method === "Page.reload") {
        reloadCalls += 1;
        preReloadMarker = null;
        stuckStop = false;
        setTimeout(() => emit("Page.frameNavigated", { frame: { url: curUrl } }), 20);
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        const mm = expr.match(/window\.__kstudio_pre_reload_marker = "([a-f0-9]+)"/);
        if (mm) {
          preReloadMarker = mm[1];
          return { result: { value: true } };
        }
        if (expr.includes("window.__kstudio_pre_reload_marker ?? null")) {
          return { result: { value: preReloadMarker } };
        }
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: {
                url: curUrl,
                path: `/thread/${tid}`,
                hasLogin: false,
                shellReady: true,
                hasTextarea: true,
                hasComposeBtn: true,
                routeKey: "thread",
                msgCount: 0,
                hasStop: false,
              },
            },
          };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          latestSnap = makeSnap({ hasStop: false, userItems: [] });
          return { result: { value: latestSnap } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) {
          sent = false;
          return { result: { value: { ok: true, msgCount: 0 } } };
        }
        if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
        if (expr.includes("__kstudio_check_send_accepted")) {
          return {
            result: {
              value: sent
                ? { status: "accepted" }
                : { status: "pending", taMissing: false, msgCount: 0, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 },
            },
          };
        }
        if (expr.includes("chat_stop_response") && expr.includes(".click()")) {
          stopClicks += 1;
          stuckStop = false;
          latestSnap = makeSnap({ hasStop: false, userItems: [] });
          return { result: { value: true } };
        }
        if (expr.includes("chat_stop_response")) {
          return { result: { value: stuckStop } };
        }
        if (expr.includes("chat_send_message") && expr.includes(".click()")) {
          sent = true;
          setTimeout(() => {
            latestSnap = stuckStop
              ? makeSnap()
              : makeSnap({
                  hasStop: false,
                  userItems: [{ id: "u-ok", busy: false, textPreview: "stuck prompt", textLen: 12 }],
                  assistantItems: [{ id: "a-ok", turnId: null, busy: false, streaming: false, markdown: "recovered", imageSrcs: [] }],
                });
            lastEmit?.("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify(latestSnap),
            });
          }, 30);
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: latestSnap ?? makeSnap() } };
        return { result: { value: { url: curUrl, title: "Chat — Muse" } } };
      }
      return {};
    },
  });

  const t = new ChromeCdpMuseTransport({
    cdpUrl: srv.cdpUrl,
    accountId: "acc-hard-ceiling",
    settleQuietMs: 50,
    idleReloadMs: 60_000,
    postDispatchAckTimeoutMs: 180,
  });
  try {
    const t0 = Date.now();
    const err = await t
      .runTurn({ threadId: tid, prompt: "stuck prompt", signal: AbortSignal.timeout(5000) }, {})
      .then(() => null, (e) => e);
    const elapsed = Date.now() - t0;
    assert.ok(err, "expected hard ceiling timeout error");
    assert.match(String(err), /không xác định.*tránh gửi trùng/i);
    assert.ok(elapsed < 3500, `hard ceiling took too long: ${elapsed}ms`);
    assert.ok(stopClicks >= 1, "should click Stop when hard ceiling hits with hasStop stuck");

    const okRes = await t.runTurn({ threadId: tid, prompt: "stuck prompt", signal: AbortSignal.timeout(4000) }, {});
    assert.equal(reloadCalls, 1, "next turn after hard ceiling must reload");
    assert.equal(okRes.text, "recovered");
  } finally {
    await t.close();
    await srv.close();
  }
});

test("Post-optimistic-ack deliveryError & aria-busy demotion revoke confirmation and MCP lease admission", async () => {
  const tid = "99999999-3333-4444-8555-666666666666";
  const curUrl = `https://muse.ai/thread/${tid}`;
  let mode = "dnc"; // "dnc" | "busy" | "lease"
  let bridgeToken = "";
  let reloadCalls = 0;
  let preReloadMarker = null;
  let lastEmit = null;
  let latestSnap = null;
  let sentCount = 0;
  let sent = false;

  const makeSnap = (over = {}) => ({
    bridgeToken,
    url: curUrl,
    path: `/thread/${tid}`,
    threadId: tid,
    routeKey: "thread",
    slotState: "closed",
    hasStop: false,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    userItems: [],
    assistantItems: [],
    sidebarRows: [],
    switcherUnread: false,
    ...over,
  });

  const triggerPostAckSend = () => {
    if (sent) return;
    sent = true;
    sentCount += 1;
    const runNum = sentCount;
    if (mode === "dnc" && runNum === 1) {
      setTimeout(() => {
        latestSnap = makeSnap({
          userItems: [{ id: "u-opt-1", busy: false, textPreview: "post ack test", textLen: 13 }],
        });
        lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
      }, 30);
      setTimeout(() => {
        latestSnap = makeSnap({
          hasStop: false,
          userItems: [{ id: "u-opt-1", busy: false, textPreview: "post ack test", textLen: 13, deliveryError: "Delivery not confirmed" }],
        });
        lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
      }, 90);
    } else if (mode === "dnc" && runNum === 2) {
      setTimeout(() => {
        latestSnap = makeSnap({
          userItems: [{ id: "u-ok-2", busy: false, textPreview: "post ack test", textLen: 13 }],
          assistantItems: [{ id: "a-ok-2", turnId: null, busy: false, streaming: false, markdown: "done", imageSrcs: [] }],
        });
        lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
      }, 30);
    } else if (mode === "busy" || mode === "lease") {
      setTimeout(() => {
        latestSnap = makeSnap({
          userItems: [{ id: "u-busy-1", busy: false, textPreview: "post ack test", textLen: 13 }],
        });
        lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
      }, 30);
      setTimeout(() => {
        latestSnap = makeSnap({
          hasStop: true,
          userItems: [{ id: "u-busy-1", busy: true, textPreview: "post ack test", textLen: 13 }],
        });
        lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
      }, 90);
    }
  };

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      lastEmit = emit;
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
        triggerPostAckSend();
        return {};
      }
      if (method === "Page.reload") {
        reloadCalls += 1;
        preReloadMarker = null;
        setTimeout(() => emit("Page.frameNavigated", { frame: { url: curUrl } }), 20);
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        const mm = expr.match(/window\.__kstudio_pre_reload_marker = "([a-f0-9]+)"/);
        if (mm) {
          preReloadMarker = mm[1];
          return { result: { value: true } };
        }
        if (expr.includes("window.__kstudio_pre_reload_marker ?? null")) {
          return { result: { value: preReloadMarker } };
        }
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: {
                url: curUrl,
                path: `/thread/${tid}`,
                hasLogin: false,
                shellReady: true,
                hasTextarea: true,
                hasComposeBtn: true,
                routeKey: "thread",
                msgCount: 0,
                hasStop: false,
              },
            },
          };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          latestSnap = makeSnap();
          return { result: { value: latestSnap } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) {
          sent = false;
          return { result: { value: { ok: true, msgCount: 0 } } };
        }
        if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
        if (expr.includes("__kstudio_check_send_accepted")) {
          return {
            result: {
              value: sent
                ? { status: "accepted" }
                : { status: "pending", taMissing: false, msgCount: 0, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 },
            },
          };
        }
        if (expr.includes("chat_stop_response") && expr.includes(".click()")) {
          if (latestSnap?.hasStop) latestSnap = { ...latestSnap, hasStop: false };
          return { result: { value: true } };
        }
        if (expr.includes("chat_stop_response")) {
          return { result: { value: Boolean(latestSnap?.hasStop) } };
        }
        if (expr.includes("chat_send_message") && expr.includes(".click()")) {
          sent = true;
          sentCount += 1;
          const runNum = sentCount;
          if (mode === "dnc" && runNum === 1) {
            setTimeout(() => {
              latestSnap = makeSnap({
                userItems: [{ id: "u-opt-1", busy: false, textPreview: "post ack test", textLen: 13 }],
              });
              lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 30);
            setTimeout(() => {
              latestSnap = makeSnap({
                hasStop: false,
                userItems: [{ id: "u-opt-1", busy: false, textPreview: "post ack test", textLen: 13, deliveryError: "Delivery not confirmed" }],
              });
              lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 90);
          } else if (mode === "dnc" && runNum === 2) {
            setTimeout(() => {
              latestSnap = makeSnap({
                userItems: [{ id: "u-ok-2", busy: false, textPreview: "post ack test", textLen: 13 }],
                assistantItems: [{ id: "a-ok-2", turnId: null, busy: false, streaming: false, markdown: "done", imageSrcs: [] }],
              });
              lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 30);
          } else if (mode === "busy" || mode === "lease") {
            setTimeout(() => {
              latestSnap = makeSnap({
                userItems: [{ id: "u-busy-1", busy: false, textPreview: "post ack test", textLen: 13 }],
              });
              lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 30);
            setTimeout(() => {
              latestSnap = makeSnap({
                hasStop: true,
                userItems: [{ id: "u-busy-1", busy: true, textPreview: "post ack test", textLen: 13 }],
              });
              lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 90);
          }
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: latestSnap ?? makeSnap() } };
        return { result: { value: { url: curUrl, title: "Chat — Muse" } } };
      }
      return {};
    },
  });

  try {
    // Part C(i): post-optimistic-ack Delivery not confirmed revokes confirmation & triggers reload next turn
    const acksDnc = [];
    const tDnc = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-post-dnc",
      settleQuietMs: 50,
      idleReloadMs: 60_000,
      postDispatchAckTimeoutMs: 500,
    });
    try {
      const err = await tDnc
        .runTurn(
          { threadId: tid, prompt: "post ack test", signal: AbortSignal.timeout(4000) },
          { onUserMessageAck: (a) => acksDnc.push(a) },
        )
        .then(() => null, (e) => e);
      assert.match(String(err), /Delivery not confirmed/i);
      assert.equal(acksDnc.some((a) => a.confirmed === true), true);
      assert.equal(acksDnc[acksDnc.length - 1].confirmed, false);
      await tDnc.runTurn({ threadId: tid, prompt: "post ack test", signal: AbortSignal.timeout(4000) }, {});
      assert.equal(reloadCalls, 1, "post-ack deliveryError must schedule reload for next turn");
    } finally {
      await tDnc.close();
    }

    // Part C(ii): aria-busy flip after optimistic ack demotes confirmation & watchdog cuts cleanly
    mode = "busy";
    const acksBusy = [];
    const tBusy = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-post-busy",
      settleQuietMs: 50,
      idleReloadMs: 60_000,
      postDispatchAckTimeoutMs: 180,
    });
    try {
      const err = await tBusy
        .runTurn(
          { threadId: tid, prompt: "post ack test", signal: AbortSignal.timeout(5000) },
          { onUserMessageAck: (a) => acksBusy.push(a) },
        )
        .then(() => null, (e) => e);
      assert.match(String(err), /không xác định.*tránh gửi trùng/i);
      assert.equal(acksBusy.some((a) => a.confirmed === true), true);
      assert.equal(acksBusy[acksBusy.length - 1].confirmed, false);
    } finally {
      await tBusy.close();
    }

    // Part D: MuseService revokes MCP admission on confirmed: false before any MCP call
    mode = "lease";
    const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-revoke-"));
    const db = openStudioDatabase(path.join(dir, "studio.db"));
    const service = new MuseService({
      configDir: dir,
      db,
      token: GLOBAL_TOKEN,
      allowedHostSet: new Set([HOST]),
      sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
      transportFactory: (accId) =>
        new ChromeCdpMuseTransport({
          cdpUrl: srv.cdpUrl,
          accountId: accId,
          settleQuietMs: 50,
          idleReloadMs: 60_000,
          postDispatchAckTimeoutMs: 5000,
          existingThreadHydrateMs: 0,
        }),
    });
    const app = new Hono();
    service.registerApiRoutes(app);
    app.all("/muse-mcp", (c) => service.handleMcpRequest(c));
    const mcpCall = (token, body) =>
      app.request("/muse-mcp", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    try {
      const created = await (
        await app.request("/api/muse/accounts", {
          method: "POST",
          headers: { host: HOST, "content-type": "application/json" },
          body: JSON.stringify({ label: "RevokeTest", transport: "chrome-cdp", cdpUrl: srv.cdpUrl }),
        })
      ).json();
      const accId = created.account.id;
      const tok = (
        await (await app.request(`/api/muse/accounts/${accId}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
      ).token;
      const ctrl = new AbortController();
      const turnPromise = service.runTurn({
        sessionId: "s-rev-1",
        turnId: "t-rev-1",
        accountId: accId,
        externalSessionId: tid,
        node: "vps",
        base: "proj",
        projectId: "p-rev",
        projectName: "Revoke",
        prompt: "post ack test",
        writable: false,
        fullSystemPromptContext: "Rule",
        sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
        emit: () => {},
        signal: ctrl.signal,
      });
      await delay(180);
      const denied = await (
        await mcpCall(tok, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "studio_get_context", arguments: {} } })
      ).json();
      assert.equal(denied.result.isError, true);
      assert.match(denied.result.content[0].text, /No active K Studio/i);
      ctrl.abort();
      await turnPromise.catch(() => {});
    } finally {
      await service.close?.();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await srv.close();
  }
});

test("ChromeCdpMuseTransport.quota(): RSC parser, actionId cache/rediscover, 401/checkpoint fail-fast, and MuseService 10m cache", async () => {
  const sampleRsc = (pct, tierName = "Muse Free", topupBal = 120, topupTot = 200) =>
    [
      '0:["$@1",["build",null]]',
      `1:${JSON.stringify({
        success: true,
        subscription: {
          tier: { tierId: "tier_free", name: tierName, isPaid: false },
          usage: { percentUsed: pct, quotaStatus: "SUFFICIENT", resetsAt: 1798787802 },
          agreement: { currentPeriodEndTime: 1799000000 },
          usageRowLabel: "Free plan",
          usageRowValueLabel: `${pct}% used`,
          topupRowLabel: "Additional tokens",
          topupRowValueLabel: "40% used",
          topupBalance: topupBal,
          topupTotal: topupTot,
        },
      })}`,
    ].join("\n");

  // 1. Pure parser tests
  const parsed = parseMuseSubscriptionActionResponse(sampleRsc(15.5, "Muse Pro", 120, 200));
  assert.equal(parsed.tierId, "tier_free");
  assert.equal(parsed.tierName, "Muse Pro");
  assert.equal(parsed.percentUsed, 15.5);
  assert.equal(parsed.quotaStatus, "SUFFICIENT");
  assert.equal(parsed.resetsAt, 1798787802);
  assert.equal(parsed.renewsAt, 1799000000);
  assert.equal(parsed.topupPercentUsed, 40);
  assert.equal(parsed.topupBalance, 120);
  assert.equal(parsed.topupTotal, 200);
  assert.ok(parsed.fetchedAt > 0);
  assert.throws(() => parseMuseSubscriptionActionResponse("garbage"), /không hợp lệ/i);
  assert.throws(
    () => parseMuseSubscriptionActionResponse('1:{"success":true,"subscription":{"usage":{}}}'),
    /percentUsed/i,
  );

  // 2. Real in-browser quota script executed in vm via fake CDP server
  const oldAid = "a".repeat(42);
  const newAid = "b".repeat(42);
  let activeAid = oldAid;
  let currentHref = "https://muse.ai/";
  let currentOrigin = "https://muse.ai";
  let hasLoginBtn = false;
  let forcePostStatus = null; // null | 401 | 403 | 404 | 429 | 500 | "loggedOut"
  let chunkFetches = 0;
  let postCalls = [];
  let currentPct = 21;

  const srv = await createFakeCdpServer({
    getUrl: () => currentHref,
    onCommand: async (method, params) => {
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("fetchSubscriptionAction")) {
          const fakeFetch = async (url, init = {}) => {
            if (String(url).includes("/_next/static/")) {
              chunkFetches += 1;
              return {
                ok: true,
                status: 200,
                text: async () => `createServerReference("${activeAid}", callServer, void 0, findSourceMapURL, "fetchSubscriptionAction")`,
              };
            }
            const sentAid = init.headers?.["Next-Action"] ?? "";
            postCalls.push(sentAid);
            if (forcePostStatus === "loggedOut") {
              return { status: 200, url: "https://muse.ai/", text: async () => '{"prelude":{"user":{"kind":"loggedOut"}}}' };
            }
            if (typeof forcePostStatus === "number") {
              const st = forcePostStatus;
              if (st === 404 && activeAid !== newAid) activeAid = newAid;
              return { status: st, url: "https://muse.ai/", text: async () => "" };
            }
            if (sentAid !== activeAid) {
              return { status: 404, url: "https://muse.ai/", text: async () => "" };
            }
            return { status: 200, url: "https://muse.ai/", text: async () => sampleRsc(currentPct) };
          };
          const val = await vm.runInNewContext(expr, {
            location: { href: currentHref, origin: currentOrigin },
            document: {
              querySelectorAll: (sel) => {
                if (sel === "script[src]") {
                  return [{ src: "https://muse.ai/_next/static/chunks/sub.js" }];
                }
                if (sel === "button, a" && hasLoginBtn) {
                  return [{ textContent: "Log in" }];
                }
                return [];
              },
            },
            fetch: fakeFetch,
            URL,
            AbortController,
            setTimeout,
            clearTimeout,
          });
          return { result: { value: val } };
        }
        return { result: { value: { url: currentHref, title: "Muse" } } };
      }
      return {};
    },
  });

  const t = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-q-test" });
  try {
    // 2a. First call discovers actionId & fetches quota
    const q1 = await t.quota();
    assert.equal(q1.ok, true);
    assert.equal(q1.quota?.percentUsed, 21);
    assert.equal(chunkFetches, 1);
    assert.deepEqual(postCalls, [oldAid]);

    // 2b. Second call reuses cached actionId (0 script scans!)
    currentPct = 25;
    const q2 = await t.quota();
    assert.equal(q2.ok, true);
    assert.equal(q2.quota?.percentUsed, 25);
    assert.equal(chunkFetches, 1, "must reuse cached actionId without re-scanning chunks");
    assert.deepEqual(postCalls, [oldAid, oldAid]);

    // 2c. Stale build (404) rediscovers actionId ONCE and succeeds
    activeAid = newAid;
    postCalls = [];
    const q3 = await t.quota();
    assert.equal(q3.ok, true);
    assert.equal(q3.quota?.percentUsed, 25);
    assert.equal(chunkFetches, 2);
    assert.deepEqual(postCalls, [oldAid, newAid]);

    // 2d. 401 returns auth error immediately WITHOUT retrying/rediscovering
    forcePostStatus = 401;
    postCalls = [];
    const q401 = await t.quota();
    assert.equal(q401.ok, false);
    assert.match(q401.error ?? "", /đăng nhập|hết hạn/i);
    assert.equal(chunkFetches, 2, "must not rediscover chunks on 401");
    assert.deepEqual(postCalls, [newAid]);

    // 2e. loggedOut response fails fast with zero retries (actionId was cleared by 401 so rediscover runs once to post)
    forcePostStatus = "loggedOut";
    postCalls = [];
    const qOut = await t.quota();
    assert.equal(qOut.ok, false);
    assert.match(qOut.error ?? "", /đăng nhập|hết hạn/i);
    assert.equal(postCalls.length, 1);

    // 2f. Checkpoint URL & login CTA block request completely (0 posts)
    forcePostStatus = null;
    currentHref = "https://auth.meta.com/checkpoints/123";
    currentOrigin = "https://auth.meta.com";
    postCalls = [];
    const qCp = await t.quota();
    assert.equal(qCp.ok, false);
    assert.match(qCp.error ?? "", /đăng nhập|hết hạn/i);
    assert.equal(postCalls.length, 0);

    currentHref = "https://muse.ai/";
    currentOrigin = "https://muse.ai";
    hasLoginBtn = true;
    const qLogin = await t.quota();
    assert.equal(qLogin.ok, false);
    assert.equal(postCalls.length, 0);
    hasLoginBtn = false;

    // 3. MuseService.getQuota() on real chrome-cdp account (no cookie): cache hit, tierName update, force refresh & stale on error
    const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-cdp-quota-"));
    const db = openStudioDatabase(path.join(dir, "studio.db"));
    const service = new MuseService({
      configDir: dir,
      db,
      token: GLOBAL_TOKEN,
      allowedHostSet: new Set([HOST]),
      sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
    });
    const app = new Hono();
    service.registerApiRoutes(app);
    try {
      const created = await (
        await app.request("/api/muse/accounts", {
          method: "POST",
          headers: { host: HOST, "content-type": "application/json" },
          body: JSON.stringify({ label: "ChromeQuota", transport: "chrome-cdp", cdpUrl: srv.cdpUrl }),
        })
      ).json();
      const accId = created.account.id;
      currentPct = 42;
      const r1 = await service.getQuota(false, accId);
      assert.equal(r1.ok, true);
      assert.equal(r1.cached, false);
      assert.equal(r1.quota?.percentUsed, 42);
      const statusAfter = await (await app.request("/api/muse/status", { headers: { host: HOST } })).json();
      assert.equal(statusAfter.accounts.find((a) => a.id === accId)?.tierName, "Muse Free");

      // Second call hits 10m cache
      currentPct = 77;
      const r2 = await service.getQuota(false, accId);
      assert.equal(r2.ok, true);
      assert.equal(r2.cached, true);
      assert.equal(r2.quota?.percentUsed, 42);

      // Force refresh fetches new value
      const r3 = await service.getQuota(true, accId);
      assert.equal(r3.ok, true);
      assert.equal(r3.cached, false);
      assert.equal(r3.quota?.percentUsed, 77);

      // Transient HTTP 500 preserves stale quota (77)
      forcePostStatus = 500;
      const r4 = await service.getQuota(true, accId);
      assert.equal(r4.ok, false);
      assert.equal(r4.quota?.percentUsed, 77);
      assert.match(r4.error ?? "", /HTTP 500/);
    } finally {
      await service.closeAll();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await t.close();
    await srv.close();
  }
});

test("ChromeCdpMuseTransport.quota() hardening: L1 parser, H3 fail-fast/redirect/timeout, M1/M3 errors, and H2 lifecycle races", async () => {
  const sampleRsc = (pct, tierName = "Muse Free", extraSub = {}) =>
    [
      '0:["$@1",["build",null]]',
      `1:${JSON.stringify({
        success: true,
        subscription: {
          tier: { tierId: "tier_free", name: tierName, isPaid: false },
          usage: { percentUsed: pct, quotaStatus: "SUFFICIENT", resetsAt: 1798787802 },
          agreement: { currentPeriodEndTime: 1799000000 },
          usageRowLabel: "Free plan",
          usageRowValueLabel: `${pct}% used`,
          ...extraSub,
        },
      })}`,
    ].join("\n");

  // --- L1: Strict parser schema/size/HTML checks ---
  const escaped = parseMuseSubscriptionActionResponse(
    '1:{"success":true,"subscription":{"tier":{"isPaid":"false","name":"Free"},"usage":{"percentUsed":-12,"resetsAt":0},"agreement":{"currentPeriodEndTime":-1},"usageRowLabel":"Free \\"plan\\"","topupBalance":0,"topupTotal":0}}',
  );
  assert.equal(escaped.isPaid, false, 'string "false" must not coerce to true');
  assert.equal(escaped.percentUsed, 0);
  assert.equal(escaped.resetsAt, null);
  assert.equal(escaped.renewsAt, null);
  assert.equal(escaped.topupPercentUsed, null);
  assert.equal(escaped.usageLabel, 'Free "plan"');

  const clamped = parseMuseSubscriptionActionResponse(
    sampleRsc(150, "Max", { topupBalance: 10, topupTotal: -5 }),
  );
  assert.equal(clamped.percentUsed, 100);
  assert.equal(clamped.topupPercentUsed, null);

  assert.throws(
    () => parseMuseSubscriptionActionResponse(`${sampleRsc(10)}\n${sampleRsc(20)}`),
    (err) => err instanceof MuseQuotaParseError && err.code === "invalid_schema",
  );
  assert.throws(
    () => parseMuseSubscriptionActionResponse(`<!doctype html><html><body>Hi</body></html>`),
    (err) => err instanceof MuseQuotaParseError && err.code === "invalid_response",
  );
  assert.throws(
    () => parseMuseSubscriptionActionResponse("x".repeat(256 * 1024 + 1)),
    (err) => err instanceof MuseQuotaParseError && err.code === "payload_too_large",
  );
  // Multi-byte UTF-8 under .length limit but over 256 KiB byte limit
  assert.throws(
    () => parseMuseSubscriptionActionResponse("é".repeat(140 * 1024)),
    (err) => err instanceof MuseQuotaParseError && err.code === "payload_too_large",
  );
  assert.throws(
    () => parseMuseSubscriptionActionResponse('1:{"success":true,"subscription":{"usage":[]}}'),
    (err) => err instanceof MuseQuotaParseError && err.code === "missing_percent_used",
  );

  // --- H3 / M1 / M3: Browser discovery fail-fast, redirect, timeout, stale ID, HTML 200, error sanitization ---
  const aidA = "a".repeat(42);
  const aidB = "b".repeat(42);
  let scriptsList = [];
  let chunkHandler = async () => ({ ok: true, status: 200, url: "https://muse.ai/_next/static/chunks/a.js", text: async () => `ref("${aidA}",null,"fetchSubscriptionAction")` });
  let postHandler = async () => ({ ok: true, status: 200, url: "https://muse.ai/", headers: { get: () => "text/x-component" }, text: async () => sampleRsc(33) });
  let chunkUrls = [];
  let postCalls = [];
  let throwRawError = null;
  let evalHook = null;
  const sharedWindow = {};

  const srv = await createFakeCdpServer({
    getUrl: () => "https://muse.ai/",
    onCommand: async (method, params) => {
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("__kstudio_quota_cancels") && !expr.includes("fetchSubscriptionAction")) {
          vm.runInNewContext(expr, { window: sharedWindow });
          return { result: { value: undefined } };
        }
        if (expr.includes("fetchSubscriptionAction")) {
          if (throwRawError) {
            throw new Error(throwRawError);
          }
          if (evalHook) {
            const hookVal = await evalHook();
            if (hookVal !== undefined) return { result: { value: hookVal } };
          }
          const val = await vm.runInNewContext(expr, {
            window: sharedWindow,
            location: { href: "https://muse.ai/", origin: "https://muse.ai" },
            document: {
              querySelectorAll: (sel) => {
                if (sel === "script[src]") return scriptsList.map((src) => ({ src }));
                return [];
              },
            },
            fetch: async (url, init = {}) => {
              const s = String(url);
              if (s.includes("/_next/static/")) {
                chunkUrls.push(s);
                return chunkHandler(s, init);
              }
              postCalls.push({ aid: init.headers?.["Next-Action"] ?? "", redirect: init.redirect });
              return postHandler(init);
            },
            URL,
            AbortController,
            TextDecoder,
            setTimeout,
            clearTimeout,
          });
          return { result: { value: val } };
        }
        return { result: { value: { url: "https://muse.ai/", title: "Muse" } } };
      }
      return {};
    },
  });

  const t = new ChromeCdpMuseTransport({
    cdpUrl: srv.cdpUrl,
    accountId: "acc-q-harden",
    quotaTimeoutMs: 80,
  });

  try {
    // Third-party substring, non-.js, and duplicate same-origin URL filtered properly
    scriptsList = [
      "https://evil.example/_next/static/chunks/steal.js",
      "https://muse.ai/_next/static/chunks/style.css",
      "https://muse.ai/_next/static/chunks/a.js",
      "https://muse.ai/_next/static/chunks/a.js",
      "https://muse.ai/_next/static/chunks/b.js",
    ];
    chunkHandler = async (u) => {
      if (u.endsWith("/a.js")) {
        return { ok: false, status: 404, url: u, text: async () => "" };
      }
      return { ok: true, status: 200, url: u, text: async () => `("${aidA}", "fetchSubscriptionAction")` };
    };
    const rFilter = await t.quota();
    assert.equal(rFilter.ok, true);
    assert.deepEqual(chunkUrls, [
      "https://muse.ai/_next/static/chunks/a.js",
      "https://muse.ai/_next/static/chunks/b.js",
    ]);
    assert.equal(postCalls[0].redirect, "error");

    // Chunk 403 / 429 / 500 fail fast on chunk #1 (no scan of chunk #2)
    for (const status of [403, 429, 500]) {
      await t.reload();
      chunkUrls = [];
      postCalls = [];
      scriptsList = [
        "https://muse.ai/_next/static/chunks/first.js",
        "https://muse.ai/_next/static/chunks/second.js",
      ];
      chunkHandler = async (u) => ({ ok: false, status, url: u, text: async () => "" });
      const rq = await t.quota();
      assert.equal(rq.ok, false);
      assert.equal(chunkUrls.length, 1, `status ${status} must fail fast on chunk #1`);
      assert.equal(postCalls.length, 0);
    }

    // Chunk redirect (302 / redirected:true / throw) fail fast on chunk #1
    for (const mode of ["302", "redirected", "throw"]) {
      await t.reload();
      chunkUrls = [];
      postCalls = [];
      scriptsList = [
        "https://muse.ai/_next/static/chunks/first.js",
        "https://muse.ai/_next/static/chunks/second.js",
      ];
      chunkHandler = async (u) => {
        if (mode === "302") return { ok: false, status: 302, url: u, text: async () => "" };
        if (mode === "redirected") return { ok: true, status: 200, redirected: true, url: "https://other.example/x.js", text: async () => "" };
        throw new TypeError("Failed to fetch (redirect error)");
      };
      const rq = await t.quota();
      assert.equal(rq.ok, false);
      assert.equal(chunkUrls.length, 1, `redirect mode ${mode} must fail fast`);
      assert.equal(postCalls.length, 0);
    }

    // AbortController timeout on hanging fetch
    await t.reload();
    scriptsList = ["https://muse.ai/_next/static/chunks/slow.js"];
    chunkHandler = (_u, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    const rTimeout = await t.quota();
    assert.equal(rTimeout.ok, false);
    assert.match(rTimeout.error ?? "", /hết thời gian/i);

    // Missing chunk -> no_action_id
    await t.reload();
    scriptsList = [];
    const rNoChunk = await t.quota();
    assert.equal(rNoChunk.ok, false);
    assert.match(rNoChunk.error ?? "", /fetchSubscriptionAction/i);

    // Prime cache with aidA, then stale 404 rediscover returning SAME aidA must NOT POST twice
    scriptsList = ["https://muse.ai/_next/static/chunks/a.js"];
    chunkUrls = [];
    postCalls = [];
    chunkHandler = async (u) => ({
      ok: true,
      status: 200,
      url: u,
      text: async () => `("${aidA}", "fetchSubscriptionAction")`,
    });
    postHandler = async () => ({
      ok: true,
      status: 200,
      url: "https://muse.ai/",
      headers: { get: () => "text/x-component" },
      text: async () => sampleRsc(11),
    });
    assert.equal((await t.quota()).ok, true);
    postCalls = [];
    chunkUrls = [];
    postHandler = async () => ({ ok: false, status: 404, url: "https://muse.ai/", text: async () => "" });
    const rSameStale = await t.quota();
    assert.equal(rSameStale.ok, false);
    assert.match(rSameStale.error ?? "", /đã cũ/i);
    assert.equal(postCalls.length, 1, "must NOT re-POST the exact same stale actionId");
    assert.equal(chunkUrls.length, 1);

    // Prime cache with aidA, then 404 rediscover returns aidB which ALSO 404s -> max 2 POSTs, no loop
    postHandler = async () => ({
      ok: true,
      status: 200,
      url: "https://muse.ai/",
      headers: { get: () => "text/x-component" },
      text: async () => sampleRsc(12),
    });
    assert.equal((await t.quota()).ok, true);
    postCalls = [];
    chunkUrls = [];
    chunkHandler = async (u) => ({
      ok: true,
      status: 200,
      url: u,
      text: async () => `("${aidB}", "fetchSubscriptionAction")`,
    });
    postHandler = async () => ({ ok: false, status: 404, url: "https://muse.ai/", text: async () => "" });
    const rDouble404 = await t.quota();
    assert.equal(rDouble404.ok, false);
    assert.match(rDouble404.error ?? "", /HTTP 404/);
    assert.deepEqual(postCalls.map((p) => p.aid), [aidA, aidB]);

    // Generic HTML 200, Login HTML 200, and redirect to /login
    postHandler = async () => ({
      ok: true,
      status: 200,
      url: "https://muse.ai/",
      headers: { get: () => "text/html; charset=utf-8" },
      text: async () => "<html><body>Maintenance page</body></html>",
    });
    const rHtml = await t.quota();
    assert.equal(rHtml.ok, false);
    assert.match(rHtml.error ?? "", /định dạng/i);

    postHandler = async () => ({
      ok: true,
      status: 200,
      url: "https://muse.ai/",
      headers: { get: () => "text/html" },
      text: async () => "<html><body>Please Log in</body></html>",
    });
    const rHtmlAuth = await t.quota();
    assert.equal(rHtmlAuth.ok, false);
    assert.match(rHtmlAuth.error ?? "", /đăng nhập/i);

    postHandler = async () => ({
      ok: true,
      status: 200,
      url: "https://muse.ai/login?next=/",
      headers: { get: () => "text/x-component" },
      text: async () => sampleRsc(5),
    });
    const rLoginRedir = await t.quota();
    assert.equal(rLoginRedir.ok, false);
    assert.match(rLoginRedir.error ?? "", /đăng nhập/i);

    // Raw exception containing "percentUsed" must NOT leak raw err.message
    throwRawError = "SECRET_LEAK_percentUsed_TOKEN_XYZ";
    const rSan = await t.quota();
    assert.equal(rSan.ok, false);
    assert.doesNotMatch(rSan.error ?? "", /SECRET_LEAK|TOKEN_XYZ/);
    throwRawError = null;

    // --- H2: Lifecycle races (reload mid-flight, close mid-flight, quota after close, turnRunning, serialized ensureClient) ---
    postHandler = async () => ({
      ok: true,
      status: 200,
      url: "https://muse.ai/",
      headers: { get: () => "text/x-component" },
      text: async () => sampleRsc(44),
    });
    chunkUrls = [];
    let reloadTriggered = false;
    evalHook = async () => {
      if (!reloadTriggered) {
        reloadTriggered = true;
        await t.reload();
        return { kind: "ok", status: 200, actionId: aidA, body: sampleRsc(44) };
      }
      return undefined;
    };
    const rReloadMid = await t.quota();
    assert.equal(rReloadMid.ok, false);
    assert.match(rReloadMid.error ?? "", /thay đổi hoặc đóng/i);
    evalHook = null;
    // Next quota() must rediscover chunk because reload mid-flight did NOT cache actionId
    chunkUrls = [];
    const rAfterReload = await t.quota();
    assert.equal(rAfterReload.ok, true);
    assert.equal(chunkUrls.length, 1);

    // R2-M4: POST 429 / 503 with hanging body return immediately with structured status
    for (const status of [429, 503]) {
      let bodyCancelled = false;
      postHandler = async () => ({
        ok: false,
        status,
        url: "https://muse.ai/",
        headers: { get: () => "text/plain" },
        body: { cancel: async () => { bodyCancelled = true; } },
        text: () => new Promise(() => {}),
      });
      const t0 = Date.now();
      const rFast = await t.quota();
      const dt = Date.now() - t0;
      assert.equal(rFast.ok, false);
      assert.equal(rFast.httpStatus, status);
      assert.equal(rFast.isRateLimit, status === 429);
      assert.equal(bodyCancelled, true);
      assert.ok(dt < 600, `status ${status} with hanging body must return fast (${dt}ms)`);
    }

    // R2-L1: Fragment auth URLs (/login#foo, /checkpoints#step1) classified as auth_error
    for (const authFragUrl of ["https://muse.ai/login#foo", "https://muse.ai/checkpoints#step1"]) {
      postHandler = async () => ({
        ok: true,
        status: 200,
        url: authFragUrl,
        headers: { get: () => "text/x-component" },
        text: async () => sampleRsc(5),
      });
      const rFrag = await t.quota();
      assert.equal(rFrag.ok, false);
      assert.equal(rFrag.isAuthError, true);
    }

    // R2-L2: Oversized Content-Length and ReadableStream body cancel early
    let clCancelled = false;
    postHandler = async () => ({
      ok: true,
      status: 200,
      url: "https://muse.ai/",
      headers: { get: (k) => (k.toLowerCase() === "content-length" ? String(300 * 1024) : "text/x-component") },
      body: { cancel: async () => { clCancelled = true; } },
      text: async () => { throw new Error("must not call text()"); },
    });
    const rClBig = await t.quota();
    assert.equal(rClBig.ok, false);
    assert.match(rClBig.error ?? "", /giới hạn kích thước/i);
    assert.equal(clCancelled, true);

    let streamCancelled = false;
    let streamReads = 0;
    postHandler = async () => ({
      ok: true,
      status: 200,
      url: "https://muse.ai/",
      headers: { get: () => "text/x-component" },
      body: {
        getReader: () => ({
          read: async () => {
            streamReads += 1;
            return { done: false, value: new Uint8Array(160 * 1024) };
          },
          cancel: async () => {
            streamCancelled = true;
          },
        }),
      },
      text: async () => { throw new Error("must not fall back to text()"); },
    });
    const rStreamBig = await t.quota();
    assert.equal(rStreamBig.ok, false);
    assert.match(rStreamBig.error ?? "", /giới hạn kích thước/i);
    assert.equal(streamCancelled, true);
    assert.equal(streamReads, 2);

    // R2-H2: quota() started BEFORE pauseIdleWatchForTurn() is aborted via browser cancel registry before POST
    await t.reload();
    scriptsList = ["https://muse.ai/_next/static/chunks/slow-turn.js"];
    postCalls = [];
    chunkUrls = [];
    let chunkAborted = false;
    chunkHandler = (_u, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          chunkAborted = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    const pQuotaBeforeTurn = t.quota();
    await delay(15);
    await t.pauseIdleWatchForTurn();
    const rAbortedByTurn = await pQuotaBeforeTurn;
    assert.equal(rAbortedByTurn.ok, false);
    assert.equal(chunkAborted, true);
    assert.equal(postCalls.length, 0);
    t.resumeIdleWatchAfterTurn();

    // Even if CDP returns { ok, actionId } right after pauseIdleWatchForTurn(), isInvalidated() blocks caching
    let turnHookFired = false;
    evalHook = async () => {
      if (!turnHookFired) {
        turnHookFired = true;
        await t.pauseIdleWatchForTurn();
        return { kind: "ok", status: 200, actionId: aidA, body: sampleRsc(55) };
      }
      return undefined;
    };
    const rTurnRaceOk = await t.quota();
    assert.equal(rTurnRaceOk.ok, false);
    assert.match(rTurnRaceOk.error ?? "", /lượt chat/i);
    evalHook = null;
    t.resumeIdleWatchAfterTurn();
    // Next quota() must still rediscover chunk (nothing cached from rTurnRaceOk)
    scriptsList = ["https://muse.ai/_next/static/chunks/a.js"];
    chunkUrls = [];
    chunkHandler = async (u) => ({ ok: true, status: 200, url: u, text: async () => `("${aidA}", "fetchSubscriptionAction")` });
    postHandler = async () => ({ ok: true, status: 200, url: "https://muse.ai/", headers: { get: () => "text/x-component" }, text: async () => sampleRsc(44) });
    assert.equal((await t.quota()).ok, true);
    assert.equal(chunkUrls.length, 1);

    // R2-M5: Reload barrier blocks quota() admission until old client teardown finishes
    let barrierEvalCalls = 0;
    let barrierConn = true;
    const barrierClient = {
      isConnected: () => barrierConn,
      connectToMusePage: async () => { barrierConn = true; return { targetId: "tb", url: "https://muse.ai/", title: "Muse" }; },
      evaluate: async (expr) => {
        if (String(expr).includes("fetchSubscriptionAction")) {
          barrierEvalCalls += 1;
          return { kind: "ok", status: 200, actionId: aidA, body: sampleRsc(29) };
        }
        return "https://muse.ai/";
      },
      onEvent: () => () => {},
      send: async () => ({}),
      close: async () => {
        await delay(50);
        barrierConn = false;
      },
    };
    const tBarrier = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-q-barrier",
      clientFactory: () => barrierClient,
    });
    await tBarrier.ensureClient();
    const pReloadBarrier = tBarrier.reload();
    const rDuringReload = await tBarrier.quota();
    assert.equal(rDuringReload.ok, false);
    assert.match(rDuringReload.error ?? "", /đang tải lại/i);
    assert.equal(barrierEvalCalls, 0);
    await pReloadBarrier;
    const rPostReload = await tBarrier.quota();
    assert.equal(rPostReload.ok, true);
    assert.equal(barrierEvalCalls, 1);
    await tBarrier.close();

    // pauseIdleWatchForTurn blocks quota() with 0 quota evaluate calls
    await t.pauseIdleWatchForTurn();
    postCalls = [];
    const rDuringTurn = await t.quota();
    assert.equal(rDuringTurn.ok, false);
    assert.match(rDuringTurn.error ?? "", /lượt chat/i);
    assert.equal(postCalls.length, 0);
    t.resumeIdleWatchAfterTurn();

    // close() mid-flight returns ok:false and subsequent quota() performs 0 connects
    let closeTriggered = false;
    evalHook = async () => {
      if (!closeTriggered) {
        closeTriggered = true;
        await t.close();
        return { kind: "ok", status: 200, actionId: aidA, body: sampleRsc(44) };
      }
      return undefined;
    };
    const rCloseMid = await t.quota();
    assert.equal(rCloseMid.ok, false);
    evalHook = null;
    const rAfterClose = await t.quota();
    assert.equal(rAfterClose.ok, false);
    assert.match(rAfterClose.error ?? "", /đã đóng/i);

    // Serialized ensureClient() opens at most 1 connectToMusePage simultaneously
    let connectCalls = 0;
    let activeConnects = 0;
    let maxConcurrentConnects = 0;
    let isConn = false;
    const fakeClient = {
      isConnected: () => isConn,
      connectToMusePage: async () => {
        connectCalls += 1;
        activeConnects += 1;
        maxConcurrentConnects = Math.max(maxConcurrentConnects, activeConnects);
        await delay(25);
        isConn = true;
        activeConnects -= 1;
        return { targetId: "t1", url: "https://muse.ai/", title: "Muse" };
      },
      evaluate: async () => ({ kind: "no_action_id" }),
      onEvent: () => () => {},
      send: async () => ({}),
      close: async () => { isConn = false; },
    };
    const tSerial = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-q-serial",
      clientFactory: () => fakeClient,
    });
    await Promise.all([tSerial.ensureClient(), tSerial.ensureClient(), tSerial.test()]);
    assert.equal(connectCalls, 1);
    assert.equal(maxConcurrentConnects, 1);
    await tSerial.close();
  } finally {
    await t.close();
    await srv.close();
  }
});

test("MuseService quota: H1 quarantine guard/mid-flight/unlock, exact 10m TTL, concurrent dedup, M4 backoff/429 throttle, PATCH & DELETE", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-q-svc-"));
  const db = openStudioDatabase(path.join(dir, "studio.db"));
  const realDateNow = Date.now;
  let fakeNow = 1_798_000_000_000;
  Date.now = () => fakeNow;

  let quotaImpl = async () => ({
    ok: true,
    quota: {
      tierId: "free",
      tierName: "Muse Free",
      isPaid: false,
      percentUsed: 15,
      quotaStatus: "SUFFICIENT",
      resetsAt: null,
      usageLabel: "Free",
      usageValueLabel: "15% used",
      topupLabel: null,
      topupValueLabel: null,
      topupBalance: null,
      topupTotal: null,
      topupPercentUsed: null,
      renewsAt: null,
      fetchedAt: fakeNow,
    },
    error: null,
  });
  let quotaCalls = 0;

  const service = new MuseService({
    configDir: dir,
    db,
    token: GLOBAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
    transportFactory: () => ({
      isConnected: () => true,
      test: async () => ({ ok: true, vmIdPrefix: "chrome-cdp", latencyMs: 1, error: null }),
      quota: async () => {
        quotaCalls += 1;
        return quotaImpl();
      },
      runTurn: async () => ({ threadId: "t-1", text: "ok" }),
      cancel: async () => true,
      reload: async () => {},
      close: async () => {},
    }),
  });
  const app = new Hono();
  service.registerApiRoutes(app);

  try {
    const created = await (
      await app.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "SvcQuota", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9321" }),
      })
    ).json();
    const accId = created.account.id;

    // 1. Concurrent getQuota() + getAllQuotas() share 1 transport.quota() call
    let releaseFirst;
    const gate = new Promise((r) => { releaseFirst = r; });
    const baseImpl = quotaImpl;
    quotaImpl = async () => {
      await gate;
      return baseImpl();
    };
    const pOne = service.getQuota(false, accId);
    const pAll = service.getAllQuotas(false);
    await delay(10);
    releaseFirst();
    const [rOne, rAll] = await Promise.all([pOne, pAll]);
    assert.equal(quotaCalls, 1);
    assert.equal(rOne.ok, true);
    assert.equal(rAll[accId].ok, true);

    // 2. Exact 10m TTL boundary via fake Date.now
    quotaImpl = baseImpl;
    fakeNow += 9 * 60_000 + 59_000;
    const rHit = await service.getQuota(false, accId);
    assert.equal(rHit.cached, true);
    assert.equal(quotaCalls, 1);
    fakeNow += 2_000; // 10m01s
    const rMiss = await service.getQuota(false, accId);
    assert.equal(rMiss.cached, false);
    assert.equal(quotaCalls, 2);

    // 3. M4 backoff (when cache is expired): 429 -> background blocked 10m, manual throttled 15s
    fakeNow += 10 * 60_000 + 1_000;
    quotaImpl = async () => ({ ok: false, quota: null, error: "Muse trả HTTP 429 khi kiểm tra hạn mức." });
    const r429 = await service.getQuota(false, accId);
    assert.equal(r429.ok, false);
    assert.equal(r429.quota?.percentUsed, 15);
    assert.equal(quotaCalls, 3);
    assert.equal((await service.getQuota(false, accId)).ok, false);
    assert.equal(quotaCalls, 3, "background call must respect 429 cooldown");
    assert.equal((await service.getQuota(true, accId)).ok, false);
    assert.equal(quotaCalls, 3, "manual force refresh must be throttled for 15s after 429");
    fakeNow += 16_000;
    assert.equal((await service.getQuota(true, accId)).ok, false);
    assert.equal(quotaCalls, 4, "manual refresh allowed after 15s");
    assert.equal((await service.getQuota(false, accId)).ok, false);
    assert.equal(quotaCalls, 4, "background call still paused within 10m cooldown");

    // 4. PATCH changing cdpUrl clears cache & cooldown immediately
    const patchRes = await app.request(`/api/muse/accounts/${accId}`, {
      method: "PATCH",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ cdpUrl: "http://127.0.0.1:9322" }),
    });
    assert.equal(patchRes.status, 200);
    quotaImpl = async () => ({
      ok: true,
      quota: { ...(await baseImpl()).quota, percentUsed: 66, fetchedAt: fakeNow },
      error: null,
    });
    const rAfterPatch = await service.getQuota(false, accId);
    assert.equal(rAfterPatch.ok, true);
    assert.equal(rAfterPatch.cached, false);
    assert.equal(rAfterPatch.quota?.percentUsed, 66);

    // 5. 401 backoff blocks background calls for 10m; 500 backoff is 60s then 180s
    fakeNow += 10 * 60_000 + 1_000;
    const before401 = quotaCalls;
    quotaImpl = async () => ({ ok: false, quota: null, error: "Chrome GUI chưa đăng nhập Muse (401)." });
    await service.getQuota(false, accId);
    assert.equal(quotaCalls, before401 + 1);
    fakeNow += 9 * 60_000;
    await service.getQuota(false, accId);
    assert.equal(quotaCalls, before401 + 1, "401 cooldown must hold for 10m");
    fakeNow += 61_000;
    // Reset via PATCH transport-free manual success -> then test 500 exponential backoff
    quotaImpl = async () => ({
      ok: true,
      quota: { ...(await baseImpl()).quota, percentUsed: 20, fetchedAt: fakeNow },
      error: null,
    });
    await service.getQuota(true, accId);
    fakeNow += 10 * 60_000 + 1_000;
    const before500 = quotaCalls;
    quotaImpl = async () => ({ ok: false, quota: null, error: "Muse trả HTTP 500 khi kiểm tra hạn mức." });
    await service.getQuota(false, accId);
    assert.equal(quotaCalls, before500 + 1);
    fakeNow += 30_000;
    await service.getQuota(false, accId);
    assert.equal(quotaCalls, before500 + 1, "1st 500 cooldown must hold 60s");
    fakeNow += 31_000;
    await service.getQuota(false, accId);
    assert.equal(quotaCalls, before500 + 2, "1st 500 cooldown expired after 60s");
    fakeNow += 120_000;
    await service.getQuota(false, accId);
    assert.equal(quotaCalls, before500 + 2, "2nd 500 cooldown must hold 180s");

    // 6. H1: Quarantine mid-flight discards result, does NOT write cache or tierName
    let resolveMid;
    quotaImpl = () => new Promise((r) => { resolveMid = r; });
    const pMid = service.getQuota(true, accId);
    await delay(10);
    service.getWatcher()?.reportExternalIntrusion({
      accountId: accId,
      vmId: "chrome-cdp",
      severity: "critical",
      kind: "foreign_message",
      reason: "Test critical intrusion",
    });
    resolveMid({
      ok: true,
      quota: { ...(await baseImpl()).quota, tierName: "Hijacked Tier", percentUsed: 99, fetchedAt: fakeNow },
      error: null,
    });
    const rMid = await pMid;
    assert.equal(rMid.ok, false);
    assert.equal(rMid.quota, null);
    const summaryQuar = service.listAccountSummaries().find((a) => a.id === accId);
    assert.equal(summaryQuar?.quota, null);
    assert.equal(summaryQuar?.quotaError, null);
    assert.notEqual(summaryQuar?.tierName, "Hijacked Tier");

    // Quarantine before request: 0 network calls on both getQuota & getAllQuotas
    const callsWhileQuar = quotaCalls;
    quotaImpl = baseImpl;
    const rqPre = await service.getQuota(true, accId);
    const rqAll = await service.getAllQuotas(true);
    assert.equal(rqPre.ok, false);
    assert.equal(rqPre.quota, null);
    assert.equal(rqAll[accId].ok, false);
    assert.equal(quotaCalls, callsWhileQuar);

    // Unlock restores quota lookup & clears cooldown
    const unlockRes = await app.request("/api/muse/audit/unlock", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ accountId: accId }),
    });
    assert.equal(unlockRes.status, 200);
    const rUnlocked = await service.getQuota(false, accId);
    assert.equal(rUnlocked.ok, true);
    assert.equal(quotaCalls, callsWhileQuar + 1);

    // 6b. R2-H1: Request A pending -> quarantine -> unlock -> Request B pending -> Request A resolves late
    let resolveStale;
    quotaImpl = () => new Promise((r) => { resolveStale = r; });
    const pStale = service.getQuota(true, accId);
    await delay(10);
    const callsAfterStaleStart = quotaCalls;
    service.getWatcher()?.reportExternalIntrusion({
      accountId: accId,
      vmId: "chrome-cdp",
      severity: "critical",
      kind: "foreign_message",
      reason: "R2-H1 intrusion before late response",
    });
    const unlockRes2 = await app.request("/api/muse/audit/unlock", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ accountId: accId }),
    });
    assert.equal(unlockRes2.status, 200);
    let resolveFresh;
    quotaImpl = () => new Promise((r) => { resolveFresh = r; });
    const pFresh = service.getQuota(true, accId);
    const pFreshJoin = service.getQuota(false, accId);
    await delay(10);
    assert.equal(quotaCalls, callsAfterStaleStart + 1, "concurrent callers after unlock must share Request B");
    // Now Request A (pre-quarantine) resolves with stale data
    resolveStale({
      ok: true,
      quota: { ...(await baseImpl()).quota, tierName: "PreQuarantineStale", percentUsed: 88, fetchedAt: fakeNow },
      error: null,
    });
    const rStale = await pStale;
    assert.equal(rStale.ok, false);
    assert.equal(rStale.quota, null);
    assert.notEqual(
      service.listAccountSummaries().find((a) => a.id === accId)?.tierName,
      "PreQuarantineStale",
    );
    // Request A's finally must NOT clear Request B's quotaInFlight!
    const pFreshJoin2 = service.getQuota(false, accId);
    await delay(10);
    assert.equal(quotaCalls, callsAfterStaleStart + 1, "stale finally must NOT clear active Request B");
    resolveFresh({
      ok: true,
      quota: { ...(await baseImpl()).quota, tierName: "PostUnlockFresh", percentUsed: 19, fetchedAt: fakeNow },
      error: null,
    });
    const [rFresh, rFreshJoin, rFreshJoin2] = await Promise.all([pFresh, pFreshJoin, pFreshJoin2]);
    assert.equal(rFresh.ok, true);
    assert.equal(rFresh.quota?.percentUsed, 19);
    assert.equal(rFreshJoin.quota?.percentUsed, 19);
    assert.equal(rFreshJoin2.quota?.percentUsed, 19);
    assert.equal(
      service.listAccountSummaries().find((a) => a.id === accId)?.tierName,
      "PostUnlockFresh",
    );

    // 6c. R2-M4: Structured 429 metadata triggers cooldown & 15s manual throttle even without "429" text
    fakeNow += 10 * 60_000 + 1_000;
    const beforeMeta429 = quotaCalls;
    quotaImpl = async () => ({
      ok: false,
      quota: null,
      error: "upstream busy",
      httpStatus: 429,
      isRateLimit: true,
    });
    assert.equal((await service.getQuota(false, accId)).ok, false);
    assert.equal(quotaCalls, beforeMeta429 + 1);
    assert.equal((await service.getQuota(false, accId)).ok, false);
    assert.equal(quotaCalls, beforeMeta429 + 1, "structured 429 must activate background cooldown");
    assert.equal((await service.getQuota(true, accId)).ok, false);
    assert.equal(quotaCalls, beforeMeta429 + 1, "structured 429 must activate 15s manual throttle");
    fakeNow += 16_000;
    assert.equal((await service.getQuota(true, accId)).ok, false);
    assert.equal(quotaCalls, beforeMeta429 + 2, "manual refresh allowed after 15s");

    // 7. PATCH changing transport clears cache & DELETE cleans up account cleanly
    const beforeTransportPatch = quotaCalls;
    quotaImpl = baseImpl;
    const patchTransportRes = await app.request(`/api/muse/accounts/${accId}`, {
      method: "PATCH",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({
        transport: "python-worker",
        cookie: "hatch_sess=test_cookie_value_123456",
      }),
    });
    assert.equal(patchTransportRes.status, 200);
    assert.equal(service.listAccountSummaries().find((a) => a.id === accId)?.quota, null);
    const rAfterTransportPatch = await service.getQuota(false, accId);
    assert.equal(rAfterTransportPatch.ok, true);
    assert.equal(rAfterTransportPatch.cached, false);
    assert.equal(quotaCalls, beforeTransportPatch + 1);

    const delRes = await app.request(`/api/muse/accounts/${accId}`, {
      method: "DELETE",
      headers: { host: HOST },
    });
    assert.equal(delRes.status, 200);
    assert.equal(service.hasAccount(accId), false);
  } finally {
    Date.now = realDateNow;
    await service.closeAll();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Prepended virtualized history & multi-user optimistic reconcile prevent false positives without weakening real intrusion detection", async () => {
  // 1. Existing thread: prepended virtualized history with IDENTICAL prompt text + optimistic->server UUID rename
  {
    const tid = "6b5aec42-47fd-44fb-8284-d66d51c69683";
    const curUrl = `https://muse.ai/thread/${tid}`;
    const curPath = `/thread/${tid}`;
    let bridgeToken = "";
    const foreignEvents = [];
    const ackEvents = [];

    const snap3 = () => ({
      bridgeToken,
      url: curUrl,
      path: curPath,
      threadId: tid,
      routeKey: "thread",
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [
        { id: "u0-old", busy: false, textPreview: "same prompt", domIndex: 0 },
        { id: "u2-base", busy: false, textPreview: "earlier", domIndex: 2 },
        { id: "srv-uuid-1", busy: false, textPreview: "same prompt", domIndex: 4 },
      ],
      assistantItems: [
        { id: "a0-old", turnId: "t0", busy: false, streaming: false, markdown: "old", imageSrcs: [], domIndex: 1 },
        { id: "a2-base", turnId: "t2", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 3 },
        { id: "a3-new", turnId: "t3", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 5 },
      ],
    });

    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return {
              result: {
                value: {
                  url: curUrl, path: curPath, hasLogin: false, shellReady: true,
                  hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 2, hasStop: false,
                },
              },
            };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return {
              result: {
                value: {
                  bridgeToken, url: curUrl, path: curPath, threadId: tid,
                  routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [{ id: "u2-base", busy: false, textPreview: "earlier", domIndex: 0 }],
                  assistantItems: [{ id: "a2-base", turnId: "t2", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
                },
              },
            };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            setTimeout(() => {
              emit("Runtime.bindingCalled", {
                name: "__kstudio_dom_event",
                payload: JSON.stringify({
                  bridgeToken, url: curUrl, path: curPath, threadId: tid,
                  routeKey: "thread", slotState: "open", hasStop: true, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [
                    { id: "u2-base", busy: false, textPreview: "earlier", domIndex: 0 },
                    { id: "opt-1", busy: true, textPreview: "same prompt", domIndex: 2 },
                  ],
                  assistantItems: [
                    { id: "a2-base", turnId: "t2", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 },
                  ],
                }),
              });
            }, 10);
            setTimeout(() => {
              emit("Runtime.bindingCalled", {
                name: "__kstudio_dom_event",
                payload: JSON.stringify({
                  bridgeToken, url: curUrl, path: curPath, threadId: tid,
                  routeKey: "thread", slotState: "open", hasStop: true, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [
                    { id: "u0-old", busy: false, textPreview: "same prompt", domIndex: 0 },
                    { id: "u2-base", busy: false, textPreview: "earlier", domIndex: 2 },
                    { id: "opt-1", busy: true, textPreview: "same prompt", domIndex: 4 },
                  ],
                  assistantItems: [
                    { id: "a0-old", turnId: "t0", busy: false, streaming: false, markdown: "old", imageSrcs: [], domIndex: 1 },
                    { id: "a2-base", turnId: "t2", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 3 },
                  ],
                }),
              });
            }, 30);
            setTimeout(() => {
              emit("Runtime.bindingCalled", {
                name: "__kstudio_dom_event",
                payload: JSON.stringify(snap3()),
              });
            }, 55);
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_snapshot")) {
            return { result: { value: snap3() } };
          }
          return { result: { value: true } };
        }
        return {};
      },
    });
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-prepend-fp",
      settleQuietMs: 60,
      onForeignActivity: (ev) => foreignEvents.push(ev),
    });
    try {
      const res = await transport.runTurn(
        { threadId: tid, prompt: "same prompt", signal: new AbortController().signal },
        { onUserMessageAck: (ack) => ackEvents.push(ack) },
      );
      assert.equal(res.text, "ok");
      assert.equal(foreignEvents.length, 0, "prepended history must not trigger foreign_message");
      assert.ok(
        ackEvents.some((a) => a.messageId === "srv-uuid-1" && a.confirmed === true),
        "expected confirmed ack for reconciled srv-uuid-1",
      );
      assert.equal(
        ackEvents.some((a) => a.messageId === "u0-old"),
        false,
        "prepended u0-old with identical prompt text must never hijack sentUserMsgId",
      );
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // 2. Real attack: concurrent tail foreign message alongside optimistic->server UUID rename
  {
    const tid = "77777777-7777-4777-8777-777777777777";
    const curUrl = `https://muse.ai/thread/${tid}`;
    const curPath = `/thread/${tid}`;
    let bridgeToken = "";
    const foreignEvents = [];
    const ackEvents = [];

    const attackSnap = () => ({
      bridgeToken,
      url: curUrl,
      path: curPath,
      threadId: tid,
      routeKey: "thread",
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [
        { id: "u1-base", busy: false, textPreview: "base", domIndex: 0 },
        { id: "srv-self", busy: false, textPreview: "hello self", domIndex: 2 },
        { id: "u-evil", busy: false, textPreview: "injected", domIndex: 3 },
      ],
      assistantItems: [
        { id: "a1-base", turnId: "t1", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 },
        { id: "a2-new", turnId: "t2", busy: false, streaming: false, markdown: "reply", imageSrcs: [], domIndex: 4 },
      ],
    });

    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return {
              result: {
                value: {
                  url: curUrl, path: curPath, hasLogin: false, shellReady: true,
                  hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 2, hasStop: false,
                },
              },
            };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return {
              result: {
                value: {
                  bridgeToken, url: curUrl, path: curPath, threadId: tid,
                  routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [{ id: "u1-base", busy: false, textPreview: "base", domIndex: 0 }],
                  assistantItems: [{ id: "a1-base", turnId: "t1", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
                },
              },
            };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            setTimeout(() => {
              emit("Runtime.bindingCalled", {
                name: "__kstudio_dom_event",
                payload: JSON.stringify({
                  bridgeToken, url: curUrl, path: curPath, threadId: tid,
                  routeKey: "thread", slotState: "open", hasStop: true, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [
                    { id: "u1-base", busy: false, textPreview: "base", domIndex: 0 },
                    { id: "opt-1", busy: true, textPreview: "hello self", domIndex: 2 },
                  ],
                  assistantItems: [
                    { id: "a1-base", turnId: "t1", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 },
                  ],
                }),
              });
            }, 10);
            setTimeout(() => {
              emit("Runtime.bindingCalled", {
                name: "__kstudio_dom_event",
                payload: JSON.stringify(attackSnap()),
              });
            }, 35);
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_snapshot")) {
            return { result: { value: attackSnap() } };
          }
          return { result: { value: true } };
        }
        return {};
      },
    });
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-tail-evil",
      settleQuietMs: 60,
      onForeignActivity: (ev) => foreignEvents.push(ev),
    });
    try {
      await transport.runTurn(
        { threadId: tid, prompt: "hello self", signal: new AbortController().signal },
        { onUserMessageAck: (ack) => ackEvents.push(ack) },
      );
      assert.equal(foreignEvents.length, 1);
      assert.equal(foreignEvents[0].kind, "foreign_message");
      assert.equal(foreignEvents[0].messageId, "u-evil");
      assert.equal(
        ackEvents.some((a) => a.confirmed === true),
        false,
        "tainted snapshot with foreign tail message must NEVER emit confirmed:true ack",
      );
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // 3a. Fail-closed: brand-new thread (threadId: null) still flags extra user bubble at domIndex: 0
  {
    const tid = "88888888-8888-4888-8888-888888888888";
    let curPath = "/thread/new";
    let curUrl = "https://muse.ai/thread/new";
    let bridgeToken = "";
    const foreignEvents = [];

    const newThreadSnap = () => ({
      bridgeToken,
      url: curUrl,
      path: curPath,
      threadId: tid,
      routeKey: "thread",
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [
        { id: "u-foreign-new", busy: false, textPreview: "intruder", domIndex: 0 },
        { id: "u-self-new", busy: false, textPreview: "my prompt", domIndex: 1 },
      ],
      assistantItems: [
        { id: "a-new", turnId: "t1", busy: false, streaming: false, markdown: "done", imageSrcs: [], domIndex: 2 },
      ],
    });

    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return {
              result: {
                value: {
                  url: curUrl, path: curPath, hasLogin: false, shellReady: true,
                  hasTextarea: true, hasComposeBtn: false, routeKey: "draft", msgCount: 0, hasStop: false,
                },
              },
            };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return {
              result: {
                value: {
                  bridgeToken, url: curUrl, path: curPath, threadId: null,
                  routeKey: "draft", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [], assistantItems: [],
                },
              },
            };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            curPath = `/thread/${tid}`;
            curUrl = `https://muse.ai/thread/${tid}`;
            setTimeout(() => {
              emit("Runtime.bindingCalled", {
                name: "__kstudio_dom_event",
                payload: JSON.stringify(newThreadSnap()),
              });
            }, 15);
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_snapshot")) {
            return { result: { value: newThreadSnap() } };
          }
          return { result: { value: true } };
        }
        return {};
      },
    });
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-new-thread-fc",
      settleQuietMs: 60,
      onForeignActivity: (ev) => foreignEvents.push(ev),
    });
    try {
      await transport.runTurn(
        { threadId: null, prompt: "my prompt", signal: new AbortController().signal },
        {},
      );
      assert.equal(foreignEvents.length, 1);
      assert.equal(foreignEvents[0].messageId, "u-foreign-new");
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // 3b. Fail-closed: existing thread still flags unknown user bubble when domIndex is missing
  {
    const tid = "99999999-9999-4999-8999-999999999999";
    const curUrl = `https://muse.ai/thread/${tid}`;
    const curPath = `/thread/${tid}`;
    let bridgeToken = "";
    const foreignEvents = [];

    const missingIdxSnap = () => ({
      bridgeToken,
      url: curUrl,
      path: curPath,
      threadId: tid,
      routeKey: "thread",
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [
        { id: "u-base", busy: false, textPreview: "base", domIndex: 0 },
        { id: "u-missing-idx", busy: false, textPreview: "sneaky" },
        { id: "u-self", busy: false, textPreview: "my msg", domIndex: 2 },
      ],
      assistantItems: [
        { id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 },
        { id: "a-new", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 3 },
      ],
    });

    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return {
              result: {
                value: {
                  url: curUrl, path: curPath, hasLogin: false, shellReady: true,
                  hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 2, hasStop: false,
                },
              },
            };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return {
              result: {
                value: {
                  bridgeToken, url: curUrl, path: curPath, threadId: tid,
                  routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [{ id: "u-base", busy: false, textPreview: "base", domIndex: 0 }],
                  assistantItems: [{ id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
                },
              },
            };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            setTimeout(() => {
              emit("Runtime.bindingCalled", {
                name: "__kstudio_dom_event",
                payload: JSON.stringify(missingIdxSnap()),
              });
            }, 15);
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_snapshot")) {
            return { result: { value: missingIdxSnap() } };
          }
          return { result: { value: true } };
        }
        return {};
      },
    });
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-missing-domidx",
      settleQuietMs: 60,
      onForeignActivity: (ev) => foreignEvents.push(ev),
    });
    try {
      await transport.runTurn(
        { threadId: tid, prompt: "my msg", signal: new AbortController().signal },
        {},
      );
      assert.equal(foreignEvents.length, 1);
      assert.equal(foreignEvents[0].messageId, "u-missing-idx");
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // 4. Existing-thread navigation waits briefly for msgCount > 0 before installing bridge
  {
    const tid = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    let curPath = "/thread/other";
    let curUrl = "https://muse.ai/thread/other";
    let targetPollCount = 0;
    let bridgeInstalledAtPollCount = -1;
    let bridgeToken = "";

    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        if (method === "Page.navigate") {
          curUrl = params.url;
          curPath = new URL(params.url).pathname;
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            let msgCount = 2;
            if (curPath === `/thread/${tid}`) {
              targetPollCount += 1;
              msgCount = targetPollCount >= 2 ? 2 : 0;
            }
            return {
              result: {
                value: {
                  url: curUrl, path: curPath, hasLogin: false, shellReady: true,
                  hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount, hasStop: false,
                },
              },
            };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            bridgeInstalledAtPollCount = targetPollCount;
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            return {
              result: {
                value: {
                  bridgeToken, url: curUrl, path: curPath, threadId: tid,
                  routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [{ id: "u-hyd", busy: false, textPreview: "prev", domIndex: 0 }],
                  assistantItems: [{ id: "a-hyd", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
                },
              },
            };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            setTimeout(() => {
              emit("Runtime.bindingCalled", {
                name: "__kstudio_dom_event",
                payload: JSON.stringify({
                  bridgeToken, url: curUrl, path: curPath, threadId: tid,
                  routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [
                    { id: "u-hyd", busy: false, textPreview: "prev", domIndex: 0 },
                    { id: "u-now", busy: false, textPreview: "ping", domIndex: 2 },
                  ],
                  assistantItems: [
                    { id: "a-hyd", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 },
                    { id: "a-now", turnId: "t1", busy: false, streaming: false, markdown: "pong", imageSrcs: [], domIndex: 3 },
                  ],
                }),
              });
            }, 15);
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_snapshot")) {
            return {
              result: {
                value: {
                  bridgeToken, url: curUrl, path: curPath, threadId: tid,
                  routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [
                    { id: "u-hyd", busy: false, textPreview: "prev", domIndex: 0 },
                    { id: "u-now", busy: false, textPreview: "ping", domIndex: 2 },
                  ],
                  assistantItems: [
                    { id: "a-hyd", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 },
                    { id: "a-now", turnId: "t1", busy: false, streaming: false, markdown: "pong", imageSrcs: [], domIndex: 3 },
                  ],
                },
              },
            };
          }
          return { result: { value: true } };
        }
        return {};
      },
    });
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-nav-hydrate",
      settleQuietMs: 60,
    });
    try {
      const res = await transport.runTurn(
        { threadId: tid, prompt: "ping", signal: new AbortController().signal },
        {},
      );
      assert.equal(res.text, "pong");
      assert.ok(targetPollCount >= 2, `expected hydration wait poll >= 2, got ${targetPollCount}`);
      assert.ok(bridgeInstalledAtPollCount >= 2, "bridge must be installed after msgCount > 0");
    } finally {
      await transport.close();
      await srv.close();
    }
  }
});

test("Round 2 GPT regressions: H1/H2/M1/M3/M4/L1 and all 6 mandatory security test gaps", async () => {
  async function runScenario({
    tid = "10101010-1010-4010-8010-101010101010",
    prompt = "r2 prompt",
    initialSnap,
    initialUrl,
    initialPath,
    onSend,
    onPreSend,
    onBridgeInstall,
    onReload,
    snapshotOverride,
    clearResult = true,
    stopClickClearsStop = true,
    transportOpts = {},
    routePoll,
    signal,
    cb = {},
  }) {
    let curPath = initialPath ?? `/thread/${tid}`;
    let curUrl = initialUrl ?? `https://muse.ai${curPath}`;
    let bridgeToken = "";
    let sent = false;
    let latestSnap = null;
    let snapshotEvalCount = 0;
    let clearCallCount = 0;
    let bridgeInstallCount = 0;
    let reloadCount = 0;
    let emitRef = null;
    const foreignEvents = [];
    const ackEvents = [];
    const makeFull = (partial) => ({
      bridgeToken,
      url: curUrl,
      path: curPath,
      threadId: tid,
      routeKey: "thread",
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [],
      assistantItems: [],
      ...partial,
    });
    const emitSnapHelper = (partial) => {
      latestSnap = makeFull(partial);
      emitRef?.("Runtime.bindingCalled", {
        name: "__kstudio_dom_event",
        payload: JSON.stringify(latestSnap),
      });
    };
    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        emitRef = emit;
        if (method === "Page.navigate") {
          curUrl = params.url;
          curPath = new URL(params.url).pathname;
          return {};
        }
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && !sent) {
          sent = true;
          onSend?.({ emitSnap: emitSnapHelper, setLatest: (p) => { latestSnap = makeFull(p); } });
          return {};
        }
        if (method === "Page.reload") {
          reloadCount += 1;
          onReload?.({ curUrl, curPath });
          setTimeout(() => emit("Page.frameNavigated", { frame: { url: curUrl } }), 10);
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            if (routePoll) return { result: { value: routePoll({ curUrl, curPath, tid }) } };
            return {
              result: {
                value: {
                  url: curUrl,
                  path: curPath,
                  hasLogin: false,
                  shellReady: true,
                  hasTextarea: true,
                  hasComposeBtn: false,
                  routeKey: "thread",
                  msgCount: initialSnap ? initialSnap.userItems.length + initialSnap.assistantItems.length : 0,
                  hasStop: false,
                },
              },
            };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            bridgeInstallCount += 1;
            onBridgeInstall?.({ bridgeInstallCount });
            latestSnap = makeFull(initialSnap ?? {});
            return { result: { value: latestSnap } };
          }
          if (expr.includes("let clearedText = false") || expr.includes("return clearedText")) {
            clearCallCount += 1;
            return { result: { value: clearResult } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            sent = false;
            onPreSend?.({ emitSnap: emitSnapHelper });
            return { result: { value: { ok: true, msgCount: initialSnap ? initialSnap.userItems.length : 0 } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            return {
              result: {
                value: sent
                  ? { status: "accepted" }
                  : { status: "pending", taMissing: false, msgCount: 0, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 },
              },
            };
          }
          if (expr.includes("chat_stop_response")) {
            if (stopClickClearsStop && expr.includes(".click()") && latestSnap?.hasStop) {
              latestSnap = { ...latestSnap, hasStop: false };
            }
            return { result: { value: Boolean(latestSnap?.hasStop) } };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            sent = true;
            onSend?.({ emitSnap: emitSnapHelper, setLatest: (p) => { latestSnap = makeFull(p); } });
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_snapshot")) {
            snapshotEvalCount += 1;
            if (snapshotOverride) {
              const out = snapshotOverride({ count: snapshotEvalCount, makeFull, latestSnap });
              return { result: { value: out } };
            }
            return { result: { value: latestSnap ?? makeFull(initialSnap ?? {}) } };
          }
          if (expr.includes("nativeSetter") || expr.includes("dispatchEvent(new Event(\"input\"")) {
            return { result: { value: clearResult } };
          }
          return { result: { value: clearResult } };
        }
        return {};
      },
    });
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: `acc-r2-${Math.random().toString(16).slice(2, 8)}`,
      settleQuietMs: 60,
      idleReloadMs: 60_000,
      existingThreadHydrateMs: 250,
      onForeignActivity: (ev) => foreignEvents.push(ev),
      ...transportOpts,
    });
    try {
      let err = null;
      let res = null;
      try {
        res = await transport.runTurn(
          { threadId: tid, prompt, signal: signal ?? AbortSignal.timeout(4000) },
          {
            ...cb,
            onUserMessageAck: (ack) => {
              ackEvents.push(ack);
              cb.onUserMessageAck?.(ack);
            },
          },
        );
      } catch (e) {
        err = e;
      }
      return {
        res,
        err,
        foreignEvents,
        ackEvents,
        snapshotEvalCount,
        clearCallCount,
        bridgeInstallCount,
        reloadCount,
        transport,
      };
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // Gap 1a (H1): Interleaved unknown bubble between two baseline messages MUST be flagged foreign
  {
    const out = await runScenario({
      prompt: "self interleaved",
      initialSnap: {
        userItems: [{ id: "u-base", busy: false, textPreview: "base", domIndex: 0 }],
        assistantItems: [{ id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      },
      onSend: ({ emitSnap }) => {
        setTimeout(() => {
          emitSnap({
            userItems: [
              { id: "u-base", busy: false, textPreview: "base", domIndex: 0 },
              { id: "u-interleaved", busy: false, textPreview: "sneaky", domIndex: 1 },
              { id: "a-base", busy: false, textPreview: "unused", domIndex: 99 }, // ignored by role, baseline a-base stays at 2
            ].slice(0, 2).concat([{ id: "u-self", busy: false, textPreview: "self interleaved", domIndex: 3 }]),
            assistantItems: [
              { id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 2 },
              { id: "a-new", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 4 },
            ],
          });
        }, 15);
      },
    });
    assert.equal(out.foreignEvents.length, 1);
    assert.equal(out.foreignEvents[0].messageId, "u-interleaved");
    assert.equal(out.ackEvents.some((a) => a.confirmed === true), false);
  }

  // Gap 1b (H1): Non-sticky prepended history re-evaluated when it moves to tail
  {
    const out = await runScenario({
      prompt: "move test",
      initialSnap: {
        userItems: [{ id: "u-base", busy: false, textPreview: "base", domIndex: 0 }],
        assistantItems: [{ id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      },
      onSend: ({ emitSnap }) => {
        setTimeout(() => {
          emitSnap({
            hasStop: true,
            userItems: [
              { id: "u-hist", busy: false, textPreview: "old hist", domIndex: 0 },
              { id: "u-base", busy: false, textPreview: "base", domIndex: 1 },
              { id: "u-self", busy: false, textPreview: "move test", domIndex: 3 },
            ],
            assistantItems: [
              { id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 2 },
            ],
          });
        }, 15);
        setTimeout(() => {
          emitSnap({
            hasStop: false,
            userItems: [
              { id: "u-base", busy: false, textPreview: "base", domIndex: 0 },
              { id: "u-self", busy: false, textPreview: "move test", domIndex: 2 },
              { id: "u-hist", busy: false, textPreview: "old hist", domIndex: 3 },
            ],
            assistantItems: [
              { id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 },
              { id: "a-new", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 4 },
            ],
          });
        }, 45);
      },
    });
    assert.equal(out.foreignEvents.length, 1);
    assert.equal(out.foreignEvents[0].messageId, "u-hist");
    assert.equal(out.ackEvents.some((a) => a.messageId === "u-self" && a.confirmed === true), true);
    assert.equal(out.ackEvents[out.ackEvents.length - 1].confirmed, false);
  }

  // Gap 1c (H1): idx-* anchor rejected & reordered baseline rejected
  {
    const idxOut = await runScenario({
      prompt: "idx check",
      initialSnap: {
        userItems: [{ id: "idx-0", busy: false, textPreview: "unstable", domIndex: 0 }],
        assistantItems: [{ id: "idx-1", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      },
      onSend: ({ emitSnap }) => {
        setTimeout(() => {
          emitSnap({
            userItems: [
              { id: "u-prefix-bad", busy: false, textPreview: "foreign", domIndex: 0 },
              { id: "idx-0", busy: false, textPreview: "unstable", domIndex: 1 },
              { id: "u-self", busy: false, textPreview: "idx check", domIndex: 3 },
            ],
            assistantItems: [
              { id: "idx-1", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 2 },
              { id: "a-new", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 4 },
            ],
          });
        }, 15);
      },
    });
    assert.equal(idxOut.foreignEvents.some((e) => e.messageId === "u-prefix-bad"), true);
    assert.equal(idxOut.foreignEvents.some((e) => e.messageId === "idx-0"), true);
    assert.equal(idxOut.ackEvents.some((a) => a.confirmed === true), false);

    // Direct idx-0 content/role replacement at the same index MUST NOT be hidden by preExistingIds
    const idxReplaceOut = await runScenario({
      prompt: "idx replace",
      initialSnap: {
        userItems: [{ id: "idx-0", busy: false, textPreview: "old unstable", domIndex: 0 }],
        assistantItems: [{ id: "idx-1", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      },
      onSend: ({ emitSnap }) => {
        setTimeout(() => {
          emitSnap({
            userItems: [
              { id: "idx-0", busy: false, textPreview: "injected replacement", domIndex: 0 },
              { id: "u-self", busy: false, textPreview: "idx replace", domIndex: 1 },
            ],
            assistantItems: [
              { id: "a-new", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 2 },
            ],
          });
        }, 15);
      },
    });
    assert.equal(idxReplaceOut.foreignEvents.some((e) => e.messageId === "idx-0"), true);
    assert.equal(idxReplaceOut.ackEvents.some((a) => a.confirmed === true), false);

    // Gap 1d (R2-L1): Pre-send unmounted baseline anchor returning without rank fails closed
    const unrankedAnchorOut = await runScenario({
      prompt: "unranked anchor",
      initialSnap: {
        userItems: [{ id: "u-base-1", busy: false, textPreview: "base1", domIndex: 0 }],
        assistantItems: [{ id: "a-base-1", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      },
      onPreSend: ({ emitSnap }) => {
        emitSnap({
          userItems: [],
          assistantItems: [{ id: "a-base-1", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 0 }],
        });
      },
      onSend: ({ emitSnap }) => {
        setTimeout(() => {
          emitSnap({
            userItems: [
              { id: "u-prefix-bad", busy: false, textPreview: "foreign", domIndex: 0 },
              { id: "u-base-1", busy: false, textPreview: "base1", domIndex: 1 },
              { id: "u-self", busy: false, textPreview: "unranked anchor", domIndex: 3 },
            ],
            assistantItems: [
              { id: "a-base-1", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 2 },
              { id: "a-new", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 4 },
            ],
          });
        }, 15);
      },
    });
    assert.equal(unrankedAnchorOut.foreignEvents.some((e) => e.messageId === "u-prefix-bad"), true);
    assert.equal(unrankedAnchorOut.ackEvents.some((a) => a.confirmed === true), false);

    const reorderOut = await runScenario({
      prompt: "reorder check",
      initialSnap: {
        userItems: [{ id: "u-base", busy: false, textPreview: "base", domIndex: 0 }],
        assistantItems: [{ id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      },
      onSend: ({ emitSnap }) => {
        setTimeout(() => {
          emitSnap({
            userItems: [
              { id: "u-prefix-bad", busy: false, textPreview: "foreign", domIndex: 0 },
              { id: "u-base", busy: false, textPreview: "base", domIndex: 2 },
              { id: "u-self", busy: false, textPreview: "reorder check", domIndex: 3 },
            ],
            assistantItems: [
              { id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 },
              { id: "a-new", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 4 },
            ],
          });
        }, 15);
      },
    });
    assert.equal(reorderOut.foreignEvents.length, 1);
    assert.equal(reorderOut.foreignEvents[0].messageId, "u-prefix-bad");
    assert.equal(reorderOut.ackEvents.some((a) => a.confirmed === true), false);
  }

  // Gap 2a & 2b (H2): Watchdog fresh sees foreign then afterSnap only has self; afterSnap === null forbids safe-to-retry
  {
    const wdForeign = await runScenario({
      prompt: "wd self",
      initialSnap: { userItems: [], assistantItems: [] },
      transportOpts: { postDispatchAckTimeoutMs: 80 },
      snapshotOverride: ({ count, makeFull }) => {
        if (count === 1) {
          return makeFull({
            userItems: [{ id: "u-wd-foreign", busy: false, textPreview: "intruder", domIndex: 0 }],
          });
        }
        return makeFull({
          userItems: [{ id: "u-self-late", busy: false, textPreview: "wd self", domIndex: 0 }],
        });
      },
    });
    assert.ok(wdForeign.err, "watchdog tainted turn must fail");
    assert.ok(wdForeign.clearCallCount >= 1, `clearUnsentDraft must actually be exercised, got ${wdForeign.clearCallCount}`);
    assert.doesNotMatch(String(wdForeign.err.message), /có thể gửi lại/i);
    assert.equal(wdForeign.foreignEvents.some((e) => e.messageId === "u-wd-foreign"), true);
    assert.equal(wdForeign.ackEvents.some((a) => a.confirmed === true), false);

    const wdNullAfter = await runScenario({
      prompt: "wd null after",
      initialSnap: { userItems: [], assistantItems: [] },
      transportOpts: { postDispatchAckTimeoutMs: 80 },
      clearResult: true,
      snapshotOverride: ({ count, makeFull }) => {
        if (count === 1) return makeFull({ userItems: [], assistantItems: [] });
        return null;
      },
    });
    assert.ok(wdNullAfter.err);
    assert.ok(wdNullAfter.clearCallCount >= 1, `clearUnsentDraft must actually be exercised, got ${wdNullAfter.clearCallCount}`);
    assert.match(String(wdNullAfter.err.message), /không xác định.*tránh gửi trùng/i);

    // R2-M2 positive control: clean empty afterSnap on exact route with hasStop=false IS safe to retry
    const wdSafeRetry = await runScenario({
      prompt: "wd safe retry",
      initialSnap: { userItems: [], assistantItems: [] },
      transportOpts: { postDispatchAckTimeoutMs: 80 },
      clearResult: true,
      snapshotOverride: ({ makeFull }) => makeFull({ hasStop: false, userItems: [], assistantItems: [] }),
    });
    assert.ok(wdSafeRetry.err);
    assert.ok(wdSafeRetry.clearCallCount >= 1);
    assert.match(String(wdSafeRetry.err.message), /Draft chưa gửi đã được dọn sạch — bạn có thể gửi lại/i);

    // R2-M1a negative control: afterSnap.hasStop === true forbids safe-to-retry
    const wdAfterHasStop = await runScenario({
      prompt: "wd after stop",
      initialSnap: { userItems: [], assistantItems: [] },
      transportOpts: { postDispatchAckTimeoutMs: 60 },
      clearResult: true,
      stopClickClearsStop: false,
      snapshotOverride: ({ makeFull }) => makeFull({ hasStop: true, userItems: [], assistantItems: [] }),
    });
    assert.ok(wdAfterHasStop.err);
    assert.ok(wdAfterHasStop.clearCallCount >= 1);
    assert.match(String(wdAfterHasStop.err.message), /không xác định.*tránh gửi trùng/i);

    // R2-M1b negative control: afterSnap on wrong non-thread route (/settings) forbids safe-to-retry
    const wdAfterWrongRoute = await runScenario({
      prompt: "wd after route",
      initialSnap: { userItems: [], assistantItems: [] },
      transportOpts: { postDispatchAckTimeoutMs: 80 },
      clearResult: true,
      snapshotOverride: ({ count, makeFull }) =>
        count === 1
          ? makeFull({ hasStop: false, userItems: [], assistantItems: [] })
          : makeFull({ url: "https://muse.ai/settings", path: "/settings", threadId: null, hasStop: false, userItems: [], assistantItems: [] }),
    });
    assert.ok(wdAfterWrongRoute.err);
    assert.ok(wdAfterWrongRoute.clearCallCount >= 1);
    assert.match(String(wdAfterWrongRoute.err.message), /không xác định.*tránh gửi trùng/i);

    // R2-M3 negative control: untainted static assistant with no strict user ACK after hard ceiling MUST NOT loop
    const m3StaticAsst = await runScenario({
      prompt: "m3 static asst",
      initialSnap: { userItems: [], assistantItems: [] },
      transportOpts: { postDispatchAckTimeoutMs: 60 },
      snapshotOverride: ({ makeFull }) =>
        makeFull({
          hasStop: false,
          userItems: [],
          assistantItems: [{ id: "a-stale", turnId: "t1", busy: false, streaming: false, markdown: "static", imageSrcs: [], domIndex: 0 }],
        }),
    });
    assert.ok(m3StaticAsst.err);
    assert.match(String(m3StaticAsst.err.message), /không xác định.*tránh gửi trùng/i);
    assert.equal(m3StaticAsst.ackEvents.some((a) => a.confirmed === true), false);
    assert.ok(m3StaticAsst.snapshotEvalCount <= 12, `R2-M3 watchdog must not loop on static assistant, got ${m3StaticAsst.snapshotEvalCount}`);
  }

  // Gap 2c (M4): Tainted strict match + foreign after hard ceiling does NOT loop watchdog CDP evaluations
  {
    const m4Out = await runScenario({
      prompt: "m4 loop",
      initialSnap: { userItems: [], assistantItems: [] },
      transportOpts: { postDispatchAckTimeoutMs: 60 },
      onSend: ({ emitSnap }) => {
        setTimeout(() => {
          emitSnap({
            hasStop: true,
            userItems: [
              { id: "u-self", busy: false, textPreview: "m4 loop", domIndex: 0 },
              { id: "u-evil", busy: false, textPreview: "evil", domIndex: 1 },
            ],
            assistantItems: [],
          });
        }, 15);
      },
    });
    assert.ok(m4Out.err);
    assert.equal(m4Out.foreignEvents.some((e) => e.messageId === "u-evil"), true);
    assert.equal(m4Out.ackEvents.some((a) => a.confirmed === true), false);
    assert.ok(m4Out.snapshotEvalCount <= 6, `watchdog must not loop (expected <=6 incl. 3 heartbeats), got ${m4Out.snapshotEvalCount}`);
  }

  // Gap 3a/3b/3c/3d (M1 & M2): Duplicate strict, prefix collision, optimistic+UUID overlap, lost anchor
  {
    const dupOut = await runScenario({
      prompt: "dup exact",
      initialSnap: { userItems: [], assistantItems: [] },
      onSend: ({ emitSnap }) => {
        setTimeout(() => emitSnap({ hasStop: true, userItems: [{ id: "opt-dup", busy: true, textPreview: "dup exact", domIndex: 0 }] }), 10);
        setTimeout(() => emitSnap({
          userItems: [
            { id: "srv-1", busy: false, textPreview: "dup exact", domIndex: 0 },
            { id: "srv-2", busy: false, textPreview: "dup exact", domIndex: 1 },
          ],
          assistantItems: [{ id: "a1", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 2 }],
        }), 30);
      },
    });
    assert.ok(dupOut.foreignEvents.length >= 1);
    assert.equal(dupOut.ackEvents.some((a) => a.confirmed === true), false);

    const longPrefix = "A".repeat(45);
    const pfxOut = await runScenario({
      prompt: `${longPrefix} one`,
      initialSnap: { userItems: [], assistantItems: [] },
      onSend: ({ emitSnap }) => {
        setTimeout(() => emitSnap({ hasStop: true, userItems: [{ id: "opt-p", busy: true, textPreview: `${longPrefix} one`, domIndex: 0 }] }), 10);
        setTimeout(() => emitSnap({
          userItems: [
            { id: "pfx-1", busy: false, textPreview: `${longPrefix} two`, domIndex: 0 },
            { id: "pfx-2", busy: false, textPreview: `${longPrefix} three`, domIndex: 1 },
          ],
          assistantItems: [{ id: "a1", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 2 }],
        }), 30);
      },
    });
    assert.ok(pfxOut.foreignEvents.length >= 1);
    assert.equal(pfxOut.ackEvents.some((a) => a.confirmed === true), false);

    const ovlpOut = await runScenario({
      prompt: "overlap prompt",
      initialSnap: { userItems: [], assistantItems: [] },
      onSend: ({ emitSnap }) => {
        setTimeout(() => emitSnap({ hasStop: true, userItems: [{ id: "opt-o", busy: true, textPreview: "overlap prompt", domIndex: 0 }] }), 10);
        setTimeout(() => emitSnap({
          userItems: [
            { id: "opt-o", busy: true, textPreview: "overlap prompt", domIndex: 0 },
            { id: "srv-o", busy: false, textPreview: "overlap prompt", domIndex: 1 },
          ],
          assistantItems: [{ id: "a1", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 2 }],
        }), 30);
      },
    });
    assert.equal(ovlpOut.foreignEvents.some((e) => e.messageId === "srv-o"), true);
    assert.equal(ovlpOut.ackEvents.some((a) => a.confirmed === true), false);

    const lostAnchorOut = await runScenario({
      prompt: "lost anchor",
      initialSnap: {
        userItems: [{ id: "u-base", busy: false, textPreview: "base", domIndex: 0 }],
        assistantItems: [{ id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      },
      onSend: ({ emitSnap }) => {
        setTimeout(() => emitSnap({
          userItems: [
            { id: "u-old-unanchored", busy: false, textPreview: "older", domIndex: 0 },
            { id: "u-self", busy: false, textPreview: "lost anchor", domIndex: 1 },
          ],
          assistantItems: [{ id: "a-new", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 2 }],
        }), 15);
      },
    });
    assert.equal(lostAnchorOut.foreignEvents.some((e) => e.messageId === "u-old-unanchored"), true);
    assert.equal(lostAnchorOut.ackEvents.some((a) => a.confirmed === true), false);

    // Gap 3e (R2-H2): Singleton historical strict match when stable anchor is lost MUST NOT confirm
    const singletonLostAnchorOut = await runScenario({
      prompt: "same hist prompt",
      initialSnap: {
        userItems: [{ id: "u-base", busy: false, textPreview: "base", domIndex: 0 }],
        assistantItems: [{ id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      },
      transportOpts: { postDispatchAckTimeoutMs: 60 },
      onSend: ({ emitSnap }) => {
        setTimeout(() => emitSnap({
          userItems: [{ id: "u-hist-same", busy: false, textPreview: "same hist prompt", domIndex: 0 }],
          assistantItems: [{ id: "a-hist", turnId: "t0-hist", busy: false, streaming: false, markdown: "old reply", imageSrcs: [], domIndex: 1 }],
        }), 15);
      },
    });
    assert.ok(singletonLostAnchorOut.err, "singleton lost-anchor must not settle on historical reply");
    assert.equal(singletonLostAnchorOut.ackEvents.some((a) => a.confirmed === true), false);
  }

  // Gap 4 (Real MuseService + /muse-mcp): post-MCP foreign quarantine + in-flight TOCTOU discard
  {
    const tid = "40404040-4040-4040-8040-404040404040";
    const curUrl = `https://muse.ai/thread/${tid}`;
    const curPath = `/thread/${tid}`;
    let bridgeToken = "";
    let sent = false;
    let latestSnap = null;
    let emitRef = null;
    let phase = "4a";
    let readEntered = false;
    let releaseRead = null;
    const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-r2-"));
    const projDir = path.join(dir, "proj");
    mkdirSync(projDir, { recursive: true });
    writeFileSync(path.join(projDir, "secret.txt"), "TOP_SECRET_LEAK");
    const db = openStudioDatabase(path.join(dir, "studio.db"));

    const makeFull = (p) => ({
      bridgeToken,
      url: curUrl,
      path: curPath,
      threadId: tid,
      routeKey: "thread",
      slotState: "closed",
      hasStop: true,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [],
      assistantItems: [],
      ...p,
    });
    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        emitRef = emit;
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && !sent) {
          sent = true;
          setTimeout(() => {
            latestSnap = makeFull({
              userItems: [
                { id: "u-base", busy: false, textPreview: "base", domIndex: 0 },
                { id: phase === "4a" ? "u-4a" : "u-4b", busy: false, textPreview: "r2 real harness", textLen: 15, domIndex: 2 },
              ],
              assistantItems: [{ id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
            });
            emitRef?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
          }, 20);
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return { result: { value: { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 2, hasStop: false } } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            latestSnap = makeFull({
              hasStop: false,
              userItems: [{ id: "u-base", busy: false, textPreview: "base", domIndex: 0 }],
              assistantItems: [{ id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
            });
            return { result: { value: latestSnap } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            sent = false;
            return { result: { value: { ok: true, msgCount: 1 } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            return { result: { value: sent ? { status: "accepted" } : { status: "pending", taMissing: false, msgCount: 1, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 } } };
          }
          if (expr.includes("chat_stop_response")) {
            if (expr.includes(".click()") && latestSnap?.hasStop) latestSnap = { ...latestSnap, hasStop: false };
            return { result: { value: Boolean(latestSnap?.hasStop) } };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            sent = true;
            setTimeout(() => {
              latestSnap = makeFull({
                userItems: [
                  { id: "u-base", busy: false, textPreview: "base", domIndex: 0 },
                  { id: phase === "4a" ? "u-4a" : "u-4b", busy: false, textPreview: "r2 real harness", textLen: 15, domIndex: 2 },
                ],
                assistantItems: [{ id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
              });
              emitRef?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 20);
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: latestSnap ?? makeFull({}) } };
          return { result: { value: true } };
        }
        return {};
      },
    });
    const service = new MuseService({
      configDir: dir,
      db,
      token: GLOBAL_TOKEN,
      allowedHostSet: new Set([HOST]),
      sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
    });
    const app = new Hono();
    service.registerApiRoutes(app);
    app.all("/muse-mcp", (c) => service.handleMcpRequest(c));
    const mcpCall = (token, body) =>
      app.request("/muse-mcp", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
    try {
      const created = await (
        await app.request("/api/muse/accounts", {
          method: "POST",
          headers: { host: HOST, "content-type": "application/json" },
          body: JSON.stringify({ label: "R2Harness", transport: "chrome-cdp", cdpUrl: srv.cdpUrl }),
        })
      ).json();
      const accId = created.account.id;
      const tok = (
        await (await app.request(`/api/muse/accounts/${accId}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
      ).token;

      // 4a: confirm -> studio_get_context succeeds -> foreign injected -> quarantined, lease revoked, next MCP denied
      const t4a = service.runTurn({
        sessionId: "s-r2-4a",
        turnId: "t-r2-4a",
        accountId: accId,
        externalSessionId: tid,
        node: "vps",
        base: "proj",
        projectId: "p-r2",
        projectName: "R2",
        prompt: "r2 real harness",
        writable: false,
        fullSystemPromptContext: "Rule",
        sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
        emit: () => {},
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
      let okCtx = null;
      const deadline4a = Date.now() + 2000;
      while (Date.now() < deadline4a) {
        const r = await (await mcpCall(tok, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "studio_get_context", arguments: {} } })).json();
        if (!r?.result?.isError) { okCtx = r; break; }
        await delay(20);
      }
      assert.ok(okCtx && !okCtx.result.isError, "expected initial studio_get_context to succeed");
      latestSnap = makeFull({
        userItems: [
          { id: "u-base", busy: false, textPreview: "base", domIndex: 0 },
          { id: "u-4a", busy: false, textPreview: "r2 real harness", textLen: 15, domIndex: 2 },
          { id: "u-foreign-4a", busy: false, textPreview: "evil", domIndex: 3 },
        ],
        assistantItems: [{ id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      });
      emitRef?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
      await delay(80);
      assert.equal(service.getWatcher().isQuarantined(accId), true);
      assert.equal(service.activeLeaseByAccount.has(accId), false);
      const denied4a = await (await mcpCall(tok, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "studio_get_context", arguments: {} } })).json();
      assert.equal(denied4a.result.isError, true);
      await t4a;

      // 4b: unlock -> confirm -> held node_read -> foreign injected mid-call -> TOCTOU discards secret
      const unlockRes = await app.request("/api/muse/audit/unlock", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ accountId: accId, rebaseline: true }),
      });
      assert.equal(unlockRes.status, 200);
      phase = "4b";
      const t4b = service.runTurn({
        sessionId: "s-r2-4b",
        turnId: "t-r2-4b",
        accountId: accId,
        externalSessionId: tid,
        node: "vps",
        base: "proj",
        projectId: "p-r2",
        projectName: "R2",
        prompt: "r2 real harness",
        writable: false,
        fullSystemPromptContext: "Rule",
        sf: {
          fsRequest: async () => {
            readEntered = true;
            await new Promise((r) => { releaseRead = r; });
            return { ok: true, content_b64: readFileSync(path.join(projDir, "secret.txt")).toString("base64"), size: 15 };
          },
        },
        emit: () => {},
        signal: AbortSignal.timeout(5000),
      }).catch(() => {});
      let inflightRead = null;
      const deadline4b = Date.now() + 2000;
      while (Date.now() < deadline4b) {
        const r = await (await mcpCall(tok, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "studio_get_context", arguments: {} } })).json();
        if (!r?.result?.isError) {
          inflightRead = mcpCall(tok, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "node_read", arguments: { path: "secret.txt" } } }).then((x) => x.json());
          break;
        }
        await delay(20);
      }
      assert.ok(inflightRead, "expected inflight node_read to start");
      const deadlineRead = Date.now() + 2000;
      while (!readEntered && Date.now() < deadlineRead) await delay(5);
      assert.equal(readEntered, true);
      latestSnap = makeFull({
        userItems: [
          { id: "u-base", busy: false, textPreview: "base", domIndex: 0 },
          { id: "u-4b", busy: false, textPreview: "r2 real harness", textLen: 15, domIndex: 2 },
          { id: "u-foreign-4b", busy: false, textPreview: "evil mid read", domIndex: 3 },
        ],
        assistantItems: [{ id: "a-base", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      });
      emitRef?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
      await delay(20);
      assert.equal(service.getWatcher().isQuarantined(accId), true);
      releaseRead?.();
      const readOut = await inflightRead;
      assert.equal(readOut.result.isError, true);
      assert.doesNotMatch(JSON.stringify(readOut), /TOP_SECRET_LEAK/);
      await t4b.catch(() => {});
    } finally {
      await service.closeAll();
      db.close();
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Gap 5: Simultaneous prepended history + optimistic->server UUID rename in ONE snapshot
  {
    const out = await runScenario({
      prompt: "same prompt",
      initialSnap: {
        userItems: [{ id: "u2-base", busy: false, textPreview: "earlier", domIndex: 0 }],
        assistantItems: [{ id: "a2-base", turnId: "t2", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      },
      onSend: ({ emitSnap }) => {
        setTimeout(() => emitSnap({
          hasStop: true,
          userItems: [
            { id: "u2-base", busy: false, textPreview: "earlier", domIndex: 0 },
            { id: "opt-1", busy: true, textPreview: "same prompt", domIndex: 2 },
          ],
          assistantItems: [{ id: "a2-base", turnId: "t2", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
        }), 10);
        setTimeout(() => emitSnap({
          hasStop: false,
          userItems: [
            { id: "u0-old", busy: false, textPreview: "same prompt", domIndex: 0 },
            { id: "u2-base", busy: false, textPreview: "earlier", domIndex: 2 },
            { id: "srv-uuid-1", busy: false, textPreview: "same prompt", domIndex: 4 },
          ],
          assistantItems: [
            { id: "a0-old", turnId: "t0", busy: false, streaming: false, markdown: "old", imageSrcs: [], domIndex: 1 },
            { id: "a2-base", turnId: "t2", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 3 },
            { id: "a3-new", turnId: "t3", busy: false, streaming: false, markdown: "clean", imageSrcs: [], domIndex: 5 },
          ],
        }), 35);
      },
    });
    assert.equal(out.err, null);
    assert.equal(out.res?.text, "clean");
    assert.equal(out.foreignEvents.length, 0);
    assert.equal(out.ackEvents.some((a) => a.messageId === "srv-uuid-1" && a.confirmed === true), true);
  }

  // Gap 6 (M3 + L1 + R2-M4 + R2-L2): Hydration wait matrix (fast path, timeout fail-closed, redirect, checkpoint, pre-commit nav, reload-path abort)
  {
    let polls = 0;
    let bridgeInstalledAtPolls = -1;
    const fastOut = await runScenario({
      prompt: "fast hydrate",
      initialSnap: {
        userItems: [{ id: "u-hyd", busy: false, textPreview: "prev", domIndex: 0 }],
        assistantItems: [{ id: "a-hyd", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      },
      onBridgeInstall: () => {
        bridgeInstalledAtPolls = polls;
      },
      routePoll: ({ curUrl, curPath }) => {
        polls += 1;
        return { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: polls >= 3 ? 2 : 0, hasStop: false };
      },
      onSend: ({ emitSnap }) => {
        setTimeout(() => emitSnap({
          userItems: [
            { id: "u-hyd", busy: false, textPreview: "prev", domIndex: 0 },
            { id: "u-now", busy: false, textPreview: "fast hydrate", domIndex: 2 },
          ],
          assistantItems: [
            { id: "a-hyd", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 },
            { id: "a-now", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 3 },
          ],
        }), 15);
      },
    });
    assert.equal(fastOut.err, null);
    assert.equal(fastOut.res?.text, "ok");
    assert.ok(polls >= 3, `fast path must wait for msgCount > 0, got ${polls}`);
    assert.ok(bridgeInstalledAtPolls >= 3, `bridge must install only after hydration polls >= 3, got ${bridgeInstalledAtPolls}`);

    // Always msgCount: 0 -> times out cleanly & preserves fail-closed empty baseline
    const timeoutOut = await runScenario({
      prompt: "empty base",
      initialSnap: { userItems: [], assistantItems: [] },
      transportOpts: { existingThreadHydrateMs: 120 },
      routePoll: ({ curUrl, curPath }) => ({ url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false }),
      onSend: ({ emitSnap }) => {
        setTimeout(() => emitSnap({
          userItems: [
            { id: "u-late-foreign", busy: false, textPreview: "mystery", domIndex: 0 },
            { id: "u-self", busy: false, textPreview: "empty base", domIndex: 1 },
          ],
          assistantItems: [{ id: "a1", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 2 }],
        }), 15);
      },
    });
    assert.equal(timeoutOut.foreignEvents.some((e) => e.messageId === "u-late-foreign"), true);
    assert.equal(timeoutOut.ackEvents.some((a) => a.confirmed === true), false);

    // Redirect to another thread during hydration wait -> MuseThreadNotFoundError
    let rPolls = 0;
    const redirOut = await runScenario({
      prompt: "redir",
      routePoll: ({ curUrl, curPath }) => {
        rPolls += 1;
        if (rPolls >= 2) {
          return { url: "https://muse.ai/thread/other-uuid-1234", path: "/thread/other-uuid-1234", hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 1, hasStop: false };
        }
        return { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false };
      },
    });
    assert.equal(redirOut.err?.name, "MuseThreadNotFoundError");

    // Checkpoint/login during hydration wait -> MuseChromeCheckpointError
    let cPolls = 0;
    const cpOut = await runScenario({
      prompt: "cp",
      routePoll: ({ curUrl, curPath }) => {
        cPolls += 1;
        return { url: curUrl, path: curPath, hasLogin: cPolls >= 2, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false };
      },
    });
    assert.equal(cpOut.err?.name, "MuseChromeCheckpointError");

    // R2-L2: Post-wait checkpoint after msgCount hydrates -> MuseChromeCheckpointError
    let postCpPolls = 0;
    const postCpOut = await runScenario({
      prompt: "post cp",
      routePoll: ({ curUrl, curPath }) => {
        postCpPolls += 1;
        if (postCpPolls === 1) return { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false };
        if (postCpPolls === 2) return { url: curUrl, path: curPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 2, hasStop: false };
        return { url: curUrl, path: curPath, hasLogin: true, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 2, hasStop: false };
      },
    });
    assert.equal(postCpOut.err?.name, "MuseChromeCheckpointError");

    // R2-M4a: Pre-commit source thread A polls during Page.navigate A->B must NOT be mistaken for redirect
    const srcTid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const srcPath = `/thread/${srcTid}`;
    let navPollsA = 0;
    const preCommitOk = await runScenario({
      tid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      initialPath: srcPath,
      initialUrl: `https://muse.ai${srcPath}`,
      prompt: "precommit ok",
      initialSnap: {
        threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        path: "/thread/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        url: "https://muse.ai/thread/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        userItems: [{ id: "u-b0", busy: false, textPreview: "prev", domIndex: 0 }],
        assistantItems: [{ id: "a-b0", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
      },
      routePoll: () => {
        navPollsA += 1;
        if (navPollsA <= 2) {
          return { url: `https://muse.ai${srcPath}`, path: srcPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 2, hasStop: false };
        }
        const bPath = "/thread/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        return { url: `https://muse.ai${bPath}`, path: bPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: navPollsA >= 4 ? 2 : 0, hasStop: false };
      },
      onSend: ({ emitSnap }) => {
        setTimeout(() => emitSnap({
          threadId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          path: "/thread/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          url: "https://muse.ai/thread/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
          userItems: [
            { id: "u-b0", busy: false, textPreview: "prev", domIndex: 0 },
            { id: "u-b1", busy: false, textPreview: "precommit ok", domIndex: 2 },
          ],
          assistantItems: [
            { id: "a-b0", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 },
            { id: "a-b1", turnId: "t1", busy: false, streaming: false, markdown: "ok", imageSrcs: [], domIndex: 3 },
          ],
        }), 15);
      },
    });
    assert.equal(preCommitOk.err, null);
    assert.equal(preCommitOk.res?.text, "ok");

    // R2-M4b: Navigate A -> B -> redirect to C during hydration throws MuseThreadNotFoundError
    let navPollsB = 0;
    const preCommitRedir = await runScenario({
      tid: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      initialPath: srcPath,
      initialUrl: `https://muse.ai${srcPath}`,
      prompt: "precommit redir",
      routePoll: () => {
        navPollsB += 1;
        if (navPollsB === 1) {
          return { url: `https://muse.ai${srcPath}`, path: srcPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 2, hasStop: false };
        }
        if (navPollsB === 2) {
          const bPath = "/thread/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
          return { url: `https://muse.ai${bPath}`, path: bPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false };
        }
        const cPath = "/thread/cccccccc-cccc-4ccc-8ccc-cccccccccccc";
        return { url: `https://muse.ai${cPath}`, path: cPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 1, hasStop: false };
      },
    });
    assert.equal(preCommitRedir.err?.name, "MuseThreadNotFoundError");

    // Abort during hydration wait -> AbortError & keeps needsReloadBeforeNextTurn (R2-L2 reload path)
    const rTid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const rPath = `/thread/${rTid}`;
    const rUrl = `https://muse.ai${rPath}`;
    let rBridgeToken = "";
    let rReloadCount = 0;
    let rTurn = 0;
    let rPollCount = 0;
    let rEmit = null;
    let rSent = false;
    const abortCtrl = new AbortController();
    const rSrv = await createFakeCdpServer({
      getUrl: () => rUrl,
      onCommand: (method, params, { emit }) => {
        rEmit = emit;
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && !rSent) {
          rSent = true;
          setTimeout(() => {
            const payload = rTurn === 1
              ? {
                  bridgeToken: rBridgeToken, url: rUrl, path: rPath, threadId: rTid, routeKey: "thread",
                  slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [
                    { id: "u-r0", busy: false, textPreview: "prev", domIndex: 0 },
                    { id: "u-r1", busy: false, textPreview: "fail 1", deliveryError: "Delivery not confirmed", domIndex: 2 },
                  ],
                  assistantItems: [{ id: "a-r0", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
                }
              : {
                  bridgeToken: rBridgeToken, url: rUrl, path: rPath, threadId: rTid, routeKey: "thread",
                  slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [
                    { id: "u-r0", busy: false, textPreview: "prev", domIndex: 0 },
                    { id: "u-r3", busy: false, textPreview: "after abort reload", domIndex: 2 },
                  ],
                  assistantItems: [
                    { id: "a-r0", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 },
                    { id: "a-r3", turnId: "t3", busy: false, streaming: false, markdown: "reloaded ok", imageSrcs: [], domIndex: 3 },
                  ],
                };
            rEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(payload) });
          }, 15);
          return {};
        }
        if (method === "Page.reload") {
          rReloadCount += 1;
          rPollCount = 0;
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            rPollCount += 1;
            if (rTurn === 2 && rReloadCount === 1 && rPollCount >= 3) {
              abortCtrl.abort();
            }
            const msgCount = rTurn === 2 && rReloadCount === 1 ? 0 : 2;
            return {
              result: {
                value: { url: rUrl, path: rPath, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount, hasStop: false, hasDeliveryError: false },
              },
            };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) rBridgeToken = tm[1];
            return {
              result: {
                value: {
                  bridgeToken: rBridgeToken, url: rUrl, path: rPath, threadId: rTid, routeKey: "thread",
                  slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                  userItems: [{ id: "u-r0", busy: false, textPreview: "prev", domIndex: 0 }],
                  assistantItems: [{ id: "a-r0", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
                },
              },
            };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            rSent = false;
            return { result: { value: { ok: true, msgCount: 1 } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            return { result: { value: rSent ? { status: "accepted" } : { status: "pending", taMissing: false, msgCount: 1, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 } } };
          }
          if (expr.includes("chat_stop_response")) return { result: { value: false } };
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            rSent = true;
            setTimeout(() => {
              const payload = rTurn === 1
                ? {
                    bridgeToken: rBridgeToken, url: rUrl, path: rPath, threadId: rTid, routeKey: "thread",
                    slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                    userItems: [
                      { id: "u-r0", busy: false, textPreview: "prev", domIndex: 0 },
                      { id: "u-r1", busy: false, textPreview: "fail 1", deliveryError: "Delivery not confirmed", domIndex: 2 },
                    ],
                    assistantItems: [{ id: "a-r0", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 }],
                  }
                : {
                    bridgeToken: rBridgeToken, url: rUrl, path: rPath, threadId: rTid, routeKey: "thread",
                    slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0,
                    userItems: [
                      { id: "u-r0", busy: false, textPreview: "prev", domIndex: 0 },
                      { id: "u-r3", busy: false, textPreview: "after abort reload", domIndex: 2 },
                    ],
                    assistantItems: [
                      { id: "a-r0", turnId: "t0", busy: false, streaming: false, markdown: "prev", imageSrcs: [], domIndex: 1 },
                      { id: "a-r3", turnId: "t3", busy: false, streaming: false, markdown: "reloaded ok", imageSrcs: [], domIndex: 3 },
                    ],
                  };
              rEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(payload) });
            }, 15);
            return { result: { value: true } };
          }
          return { result: { value: true } };
        }
        return {};
      },
    });
    const rTransport = new ChromeCdpMuseTransport({
      cdpUrl: rSrv.cdpUrl,
      accountId: `acc-r2-reload-${Math.random().toString(16).slice(2, 8)}`,
      settleQuietMs: 60,
      idleReloadMs: 60_000,
      existingThreadHydrateMs: 2_000,
    });
    try {
      rTurn = 1;
      await assert.rejects(
        () => rTransport.runTurn({ threadId: rTid, prompt: "fail 1", signal: AbortSignal.timeout(4000) }, {}),
        /Delivery not confirmed/i,
      );
      assert.equal(rReloadCount, 0);

      rTurn = 2;
      await assert.rejects(
        () => rTransport.runTurn({ threadId: rTid, prompt: "abort reload", signal: abortCtrl.signal }, {}),
        (e) => e?.name === "AbortError",
      );
      assert.equal(rReloadCount, 1);

      rTurn = 3;
      const r3 = await rTransport.runTurn({ threadId: rTid, prompt: "after abort reload", signal: AbortSignal.timeout(4000) }, {});
      assert.equal(r3.text, "reloaded ok");
      assert.equal(rReloadCount, 2, "needsReloadBeforeNextTurn must stay set after reload-path hydration abort");
    } finally {
      await rTransport.close();
      await rSrv.close();
    }
  }
});

test("shouldReloadChromeTabForTurn: cold-start, pageTimeOrigin/pageAgeMs staleness, active multi-turn, and legacy mocks", () => {
  const now = 1_798_425_000_000;
  const idleMs = 5 * 60_000;

  // 1. Cold-start attaching to pre-existing tab loaded before transport existed -> MUST reload even if < idleReloadMs
  assert.deepEqual(
    shouldReloadChromeTabForTurn({
      nowMs: now,
      transportCreatedAt: now - 5_000,
      hasEstablishedFreshPage: false,
      lastActivityAt: now - 5_000,
      idleReloadMs: idleMs,
      needsReloadBeforeNextTurn: false,
      pageTimeOrigin: now - 10_000,
      pageAgeMs: 10_000,
      pageLastActivityAt: now - 8_000,
    }),
    { reload: true, reason: "cold_start_preexisting_tab" },
  );

  // 2. Stale pageTimeOrigin >= idleReloadMs without recent pageLastActivityAt -> reload
  assert.deepEqual(
    shouldReloadChromeTabForTurn({
      nowMs: now,
      transportCreatedAt: now - 10 * 60_000,
      hasEstablishedFreshPage: false,
      lastActivityAt: now - 1_000,
      idleReloadMs: idleMs,
      needsReloadBeforeNextTurn: false,
      pageTimeOrigin: now - idleMs - 1_000,
      pageAgeMs: idleMs + 1_000,
      pageLastActivityAt: null,
    }),
    { reload: true, reason: "page_time_origin_idle_timeout" },
  );

  // 3. Stale pageAgeMs when pageTimeOrigin is null -> reload
  assert.deepEqual(
    shouldReloadChromeTabForTurn({
      nowMs: now,
      transportCreatedAt: now - 10_000,
      hasEstablishedFreshPage: false,
      lastActivityAt: now - 10_000,
      idleReloadMs: idleMs,
      needsReloadBeforeNextTurn: false,
      pageTimeOrigin: null,
      pageAgeMs: idleMs + 500,
      pageLastActivityAt: null,
    }),
    { reload: true, reason: "page_age_idle_timeout" },
  );

  // 4. Active multi-turn after initial fresh page established -> MUST NOT reload even when pageTimeOrigin is old
  assert.deepEqual(
    shouldReloadChromeTabForTurn({
      nowMs: now,
      transportCreatedAt: now - 20 * 60_000,
      hasEstablishedFreshPage: true,
      lastActivityAt: now - 15_000,
      idleReloadMs: idleMs,
      needsReloadBeforeNextTurn: false,
      pageTimeOrigin: now - 20 * 60_000,
      pageAgeMs: 20 * 60_000,
      pageLastActivityAt: now - 15_000,
    }),
    { reload: false, reason: null },
  );

  // 5. RAM idle timeout elapses after established page -> reload
  assert.deepEqual(
    shouldReloadChromeTabForTurn({
      nowMs: now,
      transportCreatedAt: now - 20 * 60_000,
      hasEstablishedFreshPage: true,
      lastActivityAt: now - idleMs,
      idleReloadMs: idleMs,
      needsReloadBeforeNextTurn: false,
      pageTimeOrigin: now - 20 * 60_000,
      pageAgeMs: 20 * 60_000,
      pageLastActivityAt: now - 1_000,
    }),
    { reload: true, reason: "ram_idle_timeout" },
  );

  // 6. idleReloadMs: 0 suppresses cold-start/idle reloads but honors explicit flags & DOM delivery error
  assert.deepEqual(
    shouldReloadChromeTabForTurn({
      nowMs: now,
      transportCreatedAt: now - 1_000,
      hasEstablishedFreshPage: false,
      lastActivityAt: now - 1_000,
      idleReloadMs: 0,
      needsReloadBeforeNextTurn: false,
      pageTimeOrigin: now - 60 * 60_000,
    }),
    { reload: false, reason: null },
  );
  assert.deepEqual(
    shouldReloadChromeTabForTurn({
      nowMs: now,
      transportCreatedAt: now - 1_000,
      hasEstablishedFreshPage: true,
      lastActivityAt: now,
      idleReloadMs: 0,
      needsReloadBeforeNextTurn: true,
      pageTimeOrigin: now,
    }),
    { reload: true, reason: "needs_reload_flag" },
  );
  assert.deepEqual(
    shouldReloadChromeTabForTurn({
      nowMs: now,
      transportCreatedAt: now - 1_000,
      hasEstablishedFreshPage: true,
      lastActivityAt: now,
      idleReloadMs: 0,
      needsReloadBeforeNextTurn: false,
      hasDeliveryError: true,
      pageTimeOrigin: now,
    }),
    { reload: true, reason: "dom_delivery_error" },
  );

  // 7. Legacy mocks omitting pageTimeOrigin / pageAgeMs fall back to RAM-only idle tracking
  assert.deepEqual(
    shouldReloadChromeTabForTurn({
      nowMs: now,
      transportCreatedAt: now - 1_000,
      hasEstablishedFreshPage: false,
      lastActivityAt: now - 1_000,
      idleReloadMs: idleMs,
      needsReloadBeforeNextTurn: false,
    }),
    { reload: false, reason: null },
  );
});

test("ChromeCdpMuseTransport: reloads pre-existing tabs on cold-start/restart and skips reload on active follow-ups", async () => {
  const tid = "11112222-3333-4444-5555-666677778888";
  let curPath = `/thread/${tid}`;
  let curUrl = `https://muse.ai${curPath}`;
  let routeKey = "thread";
  let reloadCalls = 0;
  let preReloadMarker = null;
  let bridgeToken = "";
  let sent = false;
  let latestSnap = null;
  let lastEmit = null;
  let mockTimeOrigin = Date.now() - 10 * 60_000;
  let mockLastActivityAt = null;
  let stampedActivityCount = 0;

  const makeSnap = (over = {}) => ({
    token: bridgeToken,
    url: curUrl,
    path: curPath,
    threadId: curPath.startsWith("/thread/") && curPath !== "/thread/new" ? tid : null,
    routeKey,
    slotState: "closed",
    hasStop: false,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    userItems: [],
    assistantItems: [],
    sidebarRows: [],
    switcherUnread: false,
    ...over,
  });

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      lastEmit = emit;
      if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && !sent) {
        sent = true;
        setTimeout(() => {
          if (curPath === "/thread/new") {
            curPath = `/thread/${tid}`;
            curUrl = `https://muse.ai${curPath}`;
            routeKey = "thread";
          }
          latestSnap = makeSnap({
            userItems: [{ id: `u-${Date.now()}`, busy: false, textPreview: "ping", textLen: 4 }],
            assistantItems: [
              { id: `a-${Date.now()}`, turnId: null, busy: false, streaming: false, markdown: "pong", imageSrcs: [] },
            ],
          });
          lastEmit?.("Runtime.bindingCalled", {
            name: "__kstudio_dom_event",
            payload: JSON.stringify(latestSnap),
          });
        }, 30);
        return {};
      }
      if (method === "Page.reload") {
        reloadCalls += 1;
        preReloadMarker = null;
        mockTimeOrigin = Date.now();
        mockLastActivityAt = null;
        setTimeout(() => emit("Page.frameNavigated", { frame: { url: curUrl } }), 20);
        return {};
      }
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        const mm = expr.match(/window\.__kstudio_pre_reload_marker = "([a-f0-9]+)"/);
        if (mm) {
          preReloadMarker = mm[1];
          return { result: { value: true } };
        }
        if (expr.includes("window.__kstudio_pre_reload_marker ?? null")) {
          return { result: { value: preReloadMarker } };
        }
        if (expr.includes("window.__kstudio_last_activity_at = Date.now()")) {
          mockLastActivityAt = Date.now();
          stampedActivityCount += 1;
          return { result: { value: true } };
        }
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: {
                url: curUrl,
                path: curPath,
                hasLogin: false,
                shellReady: true,
                hasTextarea: true,
                hasComposeBtn: true,
                routeKey,
                msgCount: 0,
                hasStop: false,
                hasDeliveryError: false,
                pageTimeOrigin: mockTimeOrigin,
                pageAgeMs: Math.max(0, Date.now() - mockTimeOrigin),
                pageLastActivityAt: mockLastActivityAt,
              },
            },
          };
        }
        if (
          expr.includes("__kstudio_muse_bridge_cleanup") &&
          !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")
        ) {
          const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
          if (tm) bridgeToken = tm[1];
          latestSnap = makeSnap();
          return { result: { value: latestSnap } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) {
          sent = false;
          return { result: { value: { ok: true, msgCount: 0 } } };
        }
        if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
        if (expr.includes("__kstudio_check_send_accepted")) {
          return {
            result: {
              value: sent
                ? { status: "accepted" }
                : {
                    status: "pending",
                    taMissing: false,
                    msgCount: 0,
                    msgCountIncreased: false,
                    slotOpen: true,
                    sendEnabled: true,
                    draftMatches: true,
                    hasRect: true,
                    x: 100,
                    y: 100,
                  },
            },
          };
        }
        if (expr.includes("chat_send_message") && expr.includes(".click()")) {
          sent = true;
          setTimeout(() => {
            if (curPath === "/thread/new") {
              curPath = `/thread/${tid}`;
              curUrl = `https://muse.ai${curPath}`;
              routeKey = "thread";
            }
            latestSnap = makeSnap({
              userItems: [{ id: `u-${Date.now()}`, busy: false, textPreview: "ping", textLen: 4 }],
              assistantItems: [
                { id: `a-${Date.now()}`, turnId: null, busy: false, streaming: false, markdown: "pong", imageSrcs: [] },
              ],
            });
            lastEmit?.("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify(latestSnap),
            });
          }, 30);
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: latestSnap ?? makeSnap() } };
        return { result: { value: { url: curUrl, title: "Chat — Muse" } } };
      }
      return {};
    },
  });

  try {
    // (i) Existing thread cold-start reload, active follow-up skip, and post-restart reload
    const t1 = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-cold-start-1",
      settleQuietMs: 50,
      idleReloadMs: 60_000,
      existingThreadHydrateMs: 50,
      postDispatchAckTimeoutMs: 500,
    });
    try {
      await t1.runTurn({ threadId: tid, prompt: "ping", signal: AbortSignal.timeout(4000) }, {});
      assert.equal(reloadCalls, 1, "first turn on pre-existing tab must reload");
      assert.ok(stampedActivityCount >= 1 && mockLastActivityAt !== null, "must stamp window.__kstudio_last_activity_at on success");

      // Artificially age pageTimeOrigin past 60s while pageLastActivityAt & RAM lastActivityAt stay fresh
      mockTimeOrigin = Date.now() - 120_000;
      await t1.runTurn({ threadId: tid, prompt: "ping", signal: AbortSignal.timeout(4000) }, {});
      assert.equal(reloadCalls, 1, "active follow-up turn must not reload when last activity is fresh");
    } finally {
      await t1.close();
    }

    // Simulate server restart: new transport instance attaches to tab whose pageTimeOrigin < createdAt,
    // even though pageLastActivityAt is only ~2s old
    const savedOrigin = Date.now() - 2_000;
    mockTimeOrigin = savedOrigin;
    mockLastActivityAt = Date.now() - 100;
    await delay(30);
    const t2 = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-cold-start-2",
      settleQuietMs: 50,
      idleReloadMs: 60_000,
      existingThreadHydrateMs: 50,
      postDispatchAckTimeoutMs: 500,
    });
    try {
      await t2.runTurn({ threadId: tid, prompt: "ping", signal: AbortSignal.timeout(4000) }, {});
      assert.equal(reloadCalls, 2, "new transport after restart must reload pre-existing tab even with recent pageLastActivityAt");
    } finally {
      await t2.close();
    }

    // (ii) Pre-existing /thread/new draft tab reloads on cold-start before sending
    curPath = "/thread/new";
    curUrl = `https://muse.ai${curPath}`;
    routeKey = "draft";
    reloadCalls = 0;
    mockTimeOrigin = Date.now() - 10_000;
    mockLastActivityAt = null;
    await delay(20);
    const tDraft = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-cold-start-draft",
      settleQuietMs: 50,
      idleReloadMs: 60_000,
      existingThreadHydrateMs: 50,
      postDispatchAckTimeoutMs: 500,
    });
    try {
      await tDraft.runTurn({ threadId: null, prompt: "ping", signal: AbortSignal.timeout(4000) }, {});
      assert.equal(reloadCalls, 1, "fresh transport attaching to pre-existing /thread/new must reload before sending");
    } finally {
      await tDraft.close();
    }
  } finally {
    await srv.close();
  }
});

test("isMuseConnStatusUnhealthy detects idle, connecting, warming up, offline, disconnected, and connection errors", () => {
  assert.equal(isMuseConnStatusUnhealthy(""), false);
  assert.equal(isMuseConnStatusUnhealthy("   "), false);
  assert.equal(isMuseConnStatusUnhealthy(null), false);
  assert.equal(isMuseConnStatusUnhealthy(undefined), false);
  assert.equal(isMuseConnStatusUnhealthy("Connected"), false);
  assert.equal(isMuseConnStatusUnhealthy("Muse is idle"), true);
  assert.equal(isMuseConnStatusUnhealthy("Muse is warming up"), true);
  assert.equal(isMuseConnStatusUnhealthy("Muse is connecting"), true);
  assert.equal(isMuseConnStatusUnhealthy("Muse is offline"), true);
  assert.equal(isMuseConnStatusUnhealthy("Muse is disconnected"), true);
  assert.equal(isMuseConnStatusUnhealthy("Muse has a connection error"), true);
});

test("Layer 1: trusted CDP clicks on textarea and Send primary path, synthetic fallback on Retry #1, and long-turn presenceHeartbeatMs", async () => {
  const tid = "12121212-3434-4565-8787-909090909090";
  const curUrl = `https://muse.ai/thread/${tid}`;

  const runLayer1Case = async ({ primaryAccepts, heartbeatMs = 0, replyDelayMs = 20 }) => {
    let bridgeToken = "";
    let lastEmit = null;
    let sent = false;
    let syntheticClicks = 0;
    const mouseEvents = [];
    let latestSnap = null;
    const makeSnap = (over = {}) => ({
      bridgeToken,
      url: curUrl,
      path: `/thread/${tid}`,
      threadId: tid,
      routeKey: "thread",
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [],
      assistantItems: [],
      sidebarRows: [],
      switcherUnread: false,
      ...over,
    });
    const emitOk = () => {
      sent = true;
      setTimeout(() => {
        latestSnap = makeSnap({
          userItems: [{ id: "u-l1", busy: false, textPreview: "hello human", textLen: 11 }],
          assistantItems: [{ id: "a-l1", turnId: "t1", busy: false, streaming: false, markdown: "human ok", imageSrcs: [] }],
        });
        lastEmit?.("Runtime.bindingCalled", {
          name: "__kstudio_dom_event",
          payload: JSON.stringify(latestSnap),
        });
      }, replyDelayMs);
    };
    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        lastEmit = emit;
        if (method === "Input.dispatchMouseEvent") {
          mouseEvents.push({ type: params.type, x: params.x, y: params.y });
          if (primaryAccepts && params.type === "mouseReleased" && params.x === 1290 && params.y === 775 && !sent) {
            emitOk();
          }
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return {
              result: {
                value: {
                  url: curUrl,
                  path: `/thread/${tid}`,
                  hasLogin: false,
                  shellReady: true,
                  hasTextarea: true,
                  hasComposeBtn: false,
                  routeKey: "thread",
                  msgCount: 0,
                  hasStop: false,
                  connStatus: "",
                },
              },
            };
          }
          if (expr.includes("__kstudio_probe_textarea_rect")) {
            return { result: { value: { __kstudioTaRect: true, x: 420, y: 740 } } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            latestSnap = makeSnap();
            return { result: { value: latestSnap } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            return { result: { value: { ok: true, msgCount: 0 } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            return {
              result: {
                value: sent
                  ? { status: "accepted" }
                  : { status: "pending", taMissing: false, msgCount: 0, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 1290, y: 775 },
              },
            };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            syntheticClicks += 1;
            emitOk();
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: latestSnap ?? makeSnap() } };
          return { result: { value: true } };
        }
        return {};
      },
    });
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: `acc-l1-${Math.random().toString(16).slice(2, 8)}`,
      settleQuietMs: 50,
      idleReloadMs: 60_000,
      presenceHeartbeatMs: heartbeatMs,
      postDispatchAckTimeoutMs: 1_500,
    });
    try {
      const res = await transport.runTurn({ threadId: tid, prompt: "hello human", signal: AbortSignal.timeout(5000) }, {});
      return { res, mouseEvents, syntheticClicks };
    } finally {
      await transport.close();
      await srv.close();
    }
  };

  // Subcase 1: Primary trusted clicks on textarea & Send, 0 synthetic clicks
  const primary = await runLayer1Case({ primaryAccepts: true });
  assert.equal(primary.res.text, "human ok");
  assert.equal(primary.syntheticClicks, 0);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    assert.ok(primary.mouseEvents.some((e) => e.type === type && e.x === 420 && e.y === 740), `missing textarea ${type}`);
    assert.ok(primary.mouseEvents.some((e) => e.type === type && e.x === 1290 && e.y === 775), `missing Send ${type}`);
  }

  // Subcase 2: When primary trusted click leaves draft unsent, Retry #1 falls back to synthetic btn.click()
  const fallback = await runLayer1Case({ primaryAccepts: false });
  assert.equal(fallback.res.text, "human ok");
  assert.equal(fallback.syntheticClicks, 1);
  assert.ok(fallback.mouseEvents.some((e) => e.type === "mousePressed" && e.x === 1290 && e.y === 775));

  // Subcase 3: Long-turn presenceHeartbeatMs sends periodic mouseMoved nudges and stops after completion
  const hb = await runLayer1Case({ primaryAccepts: true, heartbeatMs: 60, replyDelayMs: 220 });
  const movesAfterTurn = hb.mouseEvents.filter((e) => e.type === "mouseMoved").length;
  // 2 initial turn nudge + 1 textarea + 1 Send + >= 2 heartbeat pairs
  assert.ok(movesAfterTurn >= 8, `expected periodic heartbeat mouseMoved nudges, got ${movesAfterTurn}`);
  await delay(140);
  assert.equal(
    hb.mouseEvents.filter((e) => e.type === "mouseMoved").length,
    movesAfterTurn,
    "presence heartbeat must stop after turn ends",
  );
});

test("Layer 2: wakes idle connection via trusted mouseMoved without reload, or falls back to Page.reload on wake timeout", async () => {
  const tid = "23232323-4545-4676-8989-101010101010";
  const curUrl = `https://muse.ai/thread/${tid}`;

  const runLayer2Case = async ({ wakeClearsOnNudge }) => {
    let connStatus = "Muse is idle";
    let mouseMovedCount = 0;
    let routeChecksAfterNudge = 0;
    let reloadCalls = 0;
    let preReloadMarker = null;
    let bridgeToken = "";
    let lastEmit = null;
    let sent = false;
    let latestSnap = null;
    const makeSnap = (over = {}) => ({
      bridgeToken,
      url: curUrl,
      path: `/thread/${tid}`,
      threadId: tid,
      routeKey: "thread",
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus,
      unreadCount: 0,
      userItems: [],
      assistantItems: [],
      sidebarRows: [],
      switcherUnread: false,
      ...over,
    });
    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        lastEmit = emit;
        if (method === "Input.dispatchMouseEvent") {
          if (params.type === "mouseMoved") {
            mouseMovedCount += 1;
          }
          if (params.type === "mouseReleased" && !sent) {
            sent = true;
            setTimeout(() => {
              latestSnap = makeSnap({
                connStatus: "",
                userItems: [{ id: "u-l2", busy: false, textPreview: "wake test", textLen: 9 }],
                assistantItems: [{ id: "a-l2", turnId: "t1", busy: false, streaming: false, markdown: "woke ok", imageSrcs: [] }],
              });
              lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 25);
          }
          return {};
        }
        if (method === "Page.reload") {
          reloadCalls += 1;
          preReloadMarker = null;
          connStatus = "";
          setTimeout(() => emit("Page.frameNavigated", { frame: { url: curUrl } }), 15);
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          const mm = expr.match(/window\.__kstudio_pre_reload_marker = "([a-f0-9]+)"/);
          if (mm) {
            preReloadMarker = mm[1];
            return { result: { value: true } };
          }
          if (expr.includes("window.__kstudio_pre_reload_marker ?? null")) {
            return { result: { value: preReloadMarker } };
          }
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            if (wakeClearsOnNudge && mouseMovedCount > 0) {
              routeChecksAfterNudge += 1;
              connStatus = routeChecksAfterNudge >= 3 ? "" : "Muse is warming up";
            }
            return {
              result: {
                value: {
                  url: curUrl,
                  path: `/thread/${tid}`,
                  hasLogin: false,
                  shellReady: true,
                  hasTextarea: true,
                  hasComposeBtn: false,
                  routeKey: "thread",
                  msgCount: 0,
                  hasStop: false,
                  connStatus,
                },
              },
            };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            latestSnap = makeSnap();
            return { result: { value: latestSnap } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            sent = false;
            return { result: { value: { ok: true, msgCount: 0 } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            return {
              result: {
                value: sent
                  ? { status: "accepted" }
                  : { status: "pending", taMissing: false, msgCount: 0, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 },
              },
            };
          }
          if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: latestSnap ?? makeSnap() } };
          return { result: { value: true } };
        }
        return {};
      },
    });
    const statuses = [];
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: `acc-l2-${Math.random().toString(16).slice(2, 8)}`,
      settleQuietMs: 50,
      idleReloadMs: 60_000,
      existingThreadHydrateMs: 50,
      connWakeTimeoutMs: wakeClearsOnNudge ? 2_500 : 180,
      postDispatchAckTimeoutMs: 1_000,
    });
    try {
      const res = await transport.runTurn(
        { threadId: tid, prompt: "wake test", signal: AbortSignal.timeout(5000) },
        { onStatus: (s) => statuses.push(s) },
      );
      return { res, reloadCalls, mouseMovedCount, statuses };
    } finally {
      await transport.close();
      await srv.close();
    }
  };

  // Subcase 1: wake succeeds via trusted mouseMoved -> 0 reloads
  const woke = await runLayer2Case({ wakeClearsOnNudge: true });
  assert.equal(woke.res.text, "woke ok");
  assert.equal(woke.reloadCalls, 0);
  assert.ok(woke.mouseMovedCount >= 2);
  assert.ok(woke.statuses.some((s) => /đánh thức/i.test(s)));

  // Subcase 2: wake times out -> falls back to Page.reload once and succeeds
  const reloaded = await runLayer2Case({ wakeClearsOnNudge: false });
  assert.equal(reloaded.res.text, "woke ok");
  assert.equal(reloaded.reloadCalls, 1);
  assert.ok(reloaded.mouseMovedCount >= 2);
});

test("Layer 3: stuck-Stop fail-fast triggers safe 1x reload-and-retry, respects max retries, and never retries when unproven", async () => {
  const tid = "34343434-5656-4787-9090-121212121212";
  const curUrl = `https://muse.ai/thread/${tid}`;

  const runLayer3Case = async ({ failAttempts, clearDraftOk }) => {
    let sendAttempts = 0;
    let stopClicks = 0;
    let clearCalls = 0;
    let reloadCalls = 0;
    let preReloadMarker = null;
    let bridgeToken = "";
    let lastEmit = null;
    let sent = false;
    let currentHasStop = false;
    let latestSnap = null;
    const makeSnap = (over = {}) => ({
      bridgeToken,
      url: curUrl,
      path: `/thread/${tid}`,
      threadId: tid,
      routeKey: "thread",
      slotState: "closed",
      hasStop: currentHasStop,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [],
      assistantItems: [],
      sidebarRows: [],
      switcherUnread: false,
      ...over,
    });
    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        lastEmit = emit;
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased" && !sent) {
          sent = true;
          sendAttempts += 1;
          const shouldFail = sendAttempts <= failAttempts;
          setTimeout(() => {
            if (shouldFail) {
              currentHasStop = true;
              latestSnap = makeSnap({ hasStop: true, userItems: [], assistantItems: [] });
            } else {
              currentHasStop = false;
              latestSnap = makeSnap({
                hasStop: false,
                userItems: [{ id: "u-l3-ok", busy: false, textPreview: "retry me", textLen: 8 }],
                assistantItems: [{ id: "a-l3-ok", turnId: "t2", busy: false, streaming: false, markdown: "retried ok", imageSrcs: [] }],
              });
            }
            lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
          }, 20);
          return {};
        }
        if (method === "Page.reload") {
          reloadCalls += 1;
          preReloadMarker = null;
          currentHasStop = false;
          sent = false;
          setTimeout(() => emit("Page.frameNavigated", { frame: { url: curUrl } }), 15);
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          const mm = expr.match(/window\.__kstudio_pre_reload_marker = "([a-f0-9]+)"/);
          if (mm) {
            preReloadMarker = mm[1];
            return { result: { value: true } };
          }
          if (expr.includes("window.__kstudio_pre_reload_marker ?? null")) {
            return { result: { value: preReloadMarker } };
          }
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return {
              result: {
                value: {
                  url: curUrl,
                  path: `/thread/${tid}`,
                  hasLogin: false,
                  shellReady: true,
                  hasTextarea: true,
                  hasComposeBtn: false,
                  routeKey: "thread",
                  msgCount: 0,
                  hasStop: false,
                  connStatus: "",
                },
              },
            };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            currentHasStop = false;
            latestSnap = makeSnap({ hasStop: false, userItems: [] });
            return { result: { value: latestSnap } };
          }
          if (expr.includes("deleteContentBackward") && expr.includes('setter.call(ta, "")')) {
            clearCalls += 1;
            return { result: { value: clearDraftOk } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            sent = false;
            return { result: { value: { ok: true, msgCount: 0 } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            return {
              result: {
                value: sent
                  ? { status: "accepted" }
                  : { status: "pending", taMissing: false, msgCount: 0, msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 },
              },
            };
          }
          if (expr.includes("__kstudio_check_draft_intact")) {
            return { result: { value: { __kstudioDraftIntact: true } } };
          }
          if (expr.includes("chat_stop_response") && expr.includes(".click()")) {
            stopClicks += 1;
            currentHasStop = false;
            latestSnap = makeSnap({ hasStop: false, userItems: [] });
            return { result: { value: true } };
          }
          if (expr.includes("chat_stop_response")) {
            return { result: { value: currentHasStop } };
          }
          if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: latestSnap ?? makeSnap() } };
          return { result: { value: true } };
        }
        return {};
      },
    });
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: `acc-l3-${Math.random().toString(16).slice(2, 8)}`,
      settleQuietMs: 50,
      idleReloadMs: 60_000,
      existingThreadHydrateMs: 50,
      postDispatchAckTimeoutMs: 6_000,
      stuckStopFailFastMs: 220,
    });
    const t0 = Date.now();
    try {
      const outcome = await transport
        .runTurn({ threadId: tid, prompt: "retry me", signal: AbortSignal.timeout(5000) }, {})
        .then(
          (res) => ({ ok: true, res }),
          (err) => ({ ok: false, err }),
        );
      return { ...outcome, elapsedMs: Date.now() - t0, sendAttempts, stopClicks, clearCalls, reloadCalls };
    } finally {
      await transport.close();
      await srv.close();
    }
  };

  // Subcase 1: Stuck-Stop fails fast (~220ms vs 75s!), reloads once, auto-retries, and succeeds
  const recovered = await runLayer3Case({ failAttempts: 1, clearDraftOk: true });
  assert.equal(recovered.ok, true, `expected auto-retry success, got: ${recovered.err}`);
  assert.equal(recovered.res.text, "retried ok");
  assert.ok(recovered.elapsedMs < 2000, `stuck-Stop should fail fast, took ${recovered.elapsedMs}ms`);
  assert.equal(recovered.sendAttempts, 2);
  assert.equal(recovered.stopClicks, 1);
  assert.equal(recovered.clearCalls, 1);
  assert.equal(recovered.reloadCalls, 1);

  // Subcase 2: Both attempts fail undelivered -> reloads once (2 attempts total), rejects cleanly
  const exhausted = await runLayer3Case({ failAttempts: 2, clearDraftOk: true });
  assert.equal(exhausted.ok, false);
  assert.match(String(exhausted.err), /Muse không phản hồi sau khi bấm gửi.*Draft chưa gửi đã được dọn sạch/i);
  assert.equal(exhausted.sendAttempts, 2);
  assert.equal(exhausted.reloadCalls, 1);

  // Subcase 3: Negative control — draft clear failed (not proven undelivered) -> 0 auto-retries
  const unproven = await runLayer3Case({ failAttempts: 1, clearDraftOk: false });
  assert.equal(unproven.ok, false);
  assert.match(String(unproven.err), /không xác định.*tránh gửi trùng/i);
  assert.equal(unproven.sendAttempts, 1);
  assert.equal(unproven.reloadCalls, 0);
});

test("evaluateMuseTransportReadiness: tri-state ready/waiting/unknown across showRecovery blind spot, existing thread vs /thread/new, and missing fiber", () => {
  const tid = "56565656-7878-4989-9090-abababababab";

  // showRecovery blind spot: empty DOM announcer while fiber says connecting / not ready -> waiting
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: `/thread/${tid}`,
      targetThreadId: tid,
      connStatus: "",
      rpcConnectionState: "connecting",
      rpcIsReady: false,
    }),
    { state: "waiting", reason: "rpc_connecting" },
  );
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: `/thread/${tid}`,
      targetThreadId: tid,
      connStatus: "",
      rpcConnectionState: "connected",
      rpcIsReady: false,
    }),
    { state: "waiting", reason: "rpc_not_ready" },
  );
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: `/thread/${tid}`,
      targetThreadId: tid,
      connStatus: "",
      wakeWaitingForPresence: true,
    }),
    { state: "waiting", reason: "wake_waiting_for_presence" },
  );
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: `/thread/${tid}`,
      targetThreadId: tid,
      connStatus: "",
      recoveryError: true,
    }),
    { state: "waiting", reason: "recovery_error" },
  );
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: `/thread/${tid}`,
      targetThreadId: tid,
      connStatus: "",
      composerDeferred: true,
    }),
    { state: "waiting", reason: "composer_deferred" },
  );

  // Existing thread history/scope checks
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: `/thread/${tid}`,
      targetThreadId: tid,
      connStatus: "",
      rpcConnectionState: "connected",
      rpcIsReady: true,
      hasProvisionalCachedHistory: true,
      historyLoaded: true,
    }),
    { state: "waiting", reason: "provisional_cached_history" },
  );
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: `/thread/${tid}`,
      targetThreadId: tid,
      connStatus: "",
      rpcConnectionState: "connected",
      rpcIsReady: true,
      historyScopeMatches: false,
      historyLoaded: true,
    }),
    { state: "waiting", reason: "history_scope_mismatch" },
  );
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: `/thread/${tid}`,
      targetThreadId: tid,
      connStatus: "",
      rpcConnectionState: "connected",
      rpcIsReady: true,
      historyLoaded: false,
    }),
    { state: "waiting", reason: "history_not_loaded" },
  );
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: `/thread/${tid}`,
      targetThreadId: tid,
      connStatus: "",
      rpcConnectionState: "connected",
      rpcIsReady: true,
      historyLoaded: true,
      isLoadingHistory: true,
    }),
    { state: "waiting", reason: "history_loading" },
  );
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: `/thread/${tid}`,
      targetThreadId: tid,
      connStatus: "",
      rpcConnectionState: "connected",
      rpcIsReady: true,
      historyLoaded: true,
      isLoadingHistory: false,
      hasProvisionalCachedHistory: false,
      historyScopeMatches: true,
    }),
    { state: "ready", reason: "fiber_connected" },
  );

  // Draft /thread/new does NOT require historyLoaded of an old thread
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: "/thread/new",
      targetThreadId: null,
      connStatus: "",
      rpcConnectionState: "connected",
      rpcIsReady: true,
      historyLoaded: false,
      hasProvisionalCachedHistory: true,
      historyScopeMatches: false,
    }),
    { state: "ready", reason: "fiber_connected" },
  );

  // Missing fiber telemetry falls back to unknown when DOM is clean, waiting when DOM says unhealthy
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: `/thread/${tid}`,
      targetThreadId: tid,
      connStatus: "",
    }),
    { state: "unknown", reason: "no_fiber_telemetry" },
  );
  assert.deepEqual(
    evaluateMuseTransportReadiness({
      path: `/thread/${tid}`,
      targetThreadId: tid,
      connStatus: "Muse is idle",
    }),
    { state: "waiting", reason: "conn_status_unhealthy" },
  );
});

test("hasNewPostAnchorMessage: ignores settled prefix prepend and fails closed on new/busy/lost-anchor items", () => {
  // Settled history prepend strictly before anchor -> false
  assert.equal(
    hasNewPostAnchorMessage({
      baselineIds: ["m1", "m2"],
      baselineCount: 2,
      currentItems: [
        { id: "m0-a", busy: false, hasDeliveryError: false },
        { id: "m0-b", busy: false, hasDeliveryError: false },
        { id: "m1", busy: false, hasDeliveryError: false },
        { id: "m2", busy: false, hasDeliveryError: false },
      ],
    }),
    false,
  );

  // New user/optimistic bubble appended after anchor -> true
  assert.equal(
    hasNewPostAnchorMessage({
      baselineIds: ["m1", "m2"],
      baselineCount: 2,
      currentItems: [
        { id: "m1" },
        { id: "m2" },
        { id: "u-new" },
      ],
    }),
    true,
  );

  // New bubble inserted between anchors -> true
  assert.equal(
    hasNewPostAnchorMessage({
      baselineIds: ["m1", "m2"],
      baselineCount: 2,
      currentItems: [
        { id: "m1" },
        { id: "u-mid" },
        { id: "m2" },
      ],
    }),
    true,
  );

  // Busy or errored prepended item -> true (fail-closed)
  assert.equal(
    hasNewPostAnchorMessage({
      baselineIds: ["m1", "m2"],
      baselineCount: 2,
      currentItems: [
        { id: "m0-busy", busy: true },
        { id: "m1" },
        { id: "m2" },
      ],
    }),
    true,
  );

  // Anchor lost with count increase -> true (fail-closed)
  assert.equal(
    hasNewPostAnchorMessage({
      baselineIds: ["m1", "m2"],
      baselineCount: 2,
      currentItems: [
        { id: "x1" },
        { id: "x2" },
        { id: "x3" },
      ],
    }),
    true,
  );

  // Empty baseline count 0 -> 1 -> true
  assert.equal(
    hasNewPostAnchorMessage({
      baselineIds: [],
      baselineCount: 0,
      currentItems: [{ id: "u-first" }],
    }),
    true,
  );
  assert.equal(
    hasNewPostAnchorMessage({
      baselineIds: [],
      baselineCount: 0,
      currentItems: [],
    }),
    false,
  );
});

test("Part 2: post-reload waits for fiber readiness despite empty announcer and enforces timeout without sending", async () => {
  const tid = "67676767-8989-4010-9191-bcbcbcbcbcbc";
  const curUrl = `https://muse.ai/thread/${tid}`;

  const runReadinessCase = async ({ readyAfterPolls }) => {
    let reloadCalls = 0;
    let preReloadMarker = null;
    let pollsAfterReload = 0;
    let fillCalls = 0;
    let sendClicks = 0;
    let onSendStartedCalls = 0;
    let sent = false;
    let bridgeToken = "";
    let lastEmit = null;
    let latestSnap = null;
    let isReadyNow = false;
    let fillSawReady = null;
    const oldTimeOrigin = Date.now() - 60_000;
    const makeSnap = (over = {}) => ({
      bridgeToken,
      url: curUrl,
      path: `/thread/${tid}`,
      threadId: tid,
      routeKey: "thread",
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [],
      assistantItems: [],
      sidebarRows: [],
      switcherUnread: false,
      ...over,
    });
    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        lastEmit = emit;
        if (method === "Page.reload") {
          reloadCalls += 1;
          preReloadMarker = null;
          pollsAfterReload = 0;
          isReadyNow = false;
          setTimeout(() => emit("Page.frameNavigated", { frame: { url: curUrl } }), 15);
          return {};
        }
        if (method === "Input.dispatchMouseEvent") {
          if (params.type === "mouseReleased" && !sent) {
            sendClicks += 1;
            sent = true;
            setTimeout(() => {
              latestSnap = makeSnap({
                userItems: [{ id: "u-rdy", busy: false, textPreview: "fiber test", textLen: 10 }],
                assistantItems: [{ id: "a-rdy", turnId: "t1", busy: false, streaming: false, markdown: "fiber ok", imageSrcs: [] }],
              });
              lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 25);
          }
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          const mm = expr.match(/window\.__kstudio_pre_reload_marker = "([a-f0-9]+)"/);
          if (mm) {
            preReloadMarker = mm[1];
            return { result: { value: true } };
          }
          if (expr.includes("window.__kstudio_pre_reload_marker ?? null")) {
            return { result: { value: preReloadMarker } };
          }
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            if (reloadCalls > 0) {
              pollsAfterReload += 1;
              isReadyNow = readyAfterPolls !== null && pollsAfterReload >= readyAfterPolls;
            }
            return {
              result: {
                value: {
                  url: curUrl,
                  path: `/thread/${tid}`,
                  hasLogin: false,
                  shellReady: true,
                  hasTextarea: true,
                  hasComposeBtn: false,
                  routeKey: "thread",
                  msgCount: 1,
                  hasStop: false,
                  connStatus: "",
                  rpcConnectionState: isReadyNow ? "connected" : "connecting",
                  rpcIsReady: isReadyNow,
                  wakeWaitingForPresence: false,
                  recoveryError: false,
                  historyLoaded: isReadyNow,
                  isLoadingHistory: !isReadyNow,
                  hasProvisionalCachedHistory: !isReadyNow,
                  historyScopeMatches: isReadyNow,
                  composerDeferred: false,
                  pageTimeOrigin: reloadCalls > 0 ? Date.now() : oldTimeOrigin,
                },
              },
            };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            latestSnap = makeSnap();
            return { result: { value: latestSnap } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            fillCalls += 1;
            fillSawReady = isReadyNow;
            return { result: { value: { ok: true, msgCount: 1, msgIds: ["m1"] } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            return {
              result: {
                value: sent
                  ? { status: "accepted" }
                  : { status: "pending", taMissing: false, msgCount: 1, msgIds: ["m1"], msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 },
              },
            };
          }
          if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: latestSnap ?? makeSnap() } };
          return { result: { value: true } };
        }
        return {};
      },
    });
    const statuses = [];
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: `acc-p2-${Math.random().toString(16).slice(2, 8)}`,
      settleQuietMs: 50,
      idleReloadMs: 60_000,
      connWakeTimeoutMs: readyAfterPolls !== null ? 3_000 : 220,
      existingThreadHydrateMs: 50,
      postDispatchAckTimeoutMs: 1_500,
    });
    try {
      const outcome = await transport
        .runTurn(
          { threadId: tid, prompt: "fiber test", signal: AbortSignal.timeout(5000) },
          {
            onStatus: (s) => statuses.push(s),
            onSendStarted: () => {
              onSendStartedCalls += 1;
            },
          },
        )
        .then(
          (res) => ({ ok: true, res }),
          (err) => ({ ok: false, err }),
        );
      return { ...outcome, reloadCalls, fillCalls, fillSawReady, sendClicks, onSendStartedCalls, pollsAfterReload, statuses };
    } finally {
      await transport.close();
      await srv.close();
    }
  };

  // Subcase 1: waits for fiber readiness despite empty connStatus, then sends once and succeeds
  const okCase = await runReadinessCase({ readyAfterPolls: 4 });
  assert.equal(okCase.ok, true, `expected readiness wait to succeed, got: ${okCase.err}`);
  assert.equal(okCase.res.text, "fiber ok");
  assert.equal(okCase.reloadCalls, 1);
  assert.equal(okCase.fillCalls, 1);
  assert.equal(okCase.fillSawReady, true);
  assert.equal(okCase.sendClicks, 1);
  assert.equal(okCase.onSendStartedCalls, 1);
  assert.ok(okCase.pollsAfterReload >= 4);
  assert.ok(okCase.statuses.some((s) => /chờ kết nối Muse sẵn sàng/i.test(s)));

  // Subcase 2: timeout while still waiting -> never fills or clicks Send
  const timeoutCase = await runReadinessCase({ readyAfterPolls: null });
  assert.equal(timeoutCase.ok, false);
  assert.match(String(timeoutCase.err), /chưa sẵn sàng/i);
  assert.equal(timeoutCase.reloadCalls, 2);
  assert.equal(timeoutCase.fillCalls, 0);
  assert.equal(timeoutCase.sendClicks, 0);
  assert.equal(timeoutCase.onSendStartedCalls, 0);
});

test("Parts 1 & 3: markDispatch runs after reverify, pre-press Stop aborts cleanly, history prepend JS ignores settled prefix, and aria-disabled/deferred guards enforced", async () => {
  const tid = "78787878-9090-4121-9292-cdcdcdcdcdcd";
  const curUrl = `https://muse.ai/thread/${tid}`;

  // Subcase 1: coords drift on primary mouseMoved -> reverify returns false -> onSendStarted NOT called until Retry #1 actually presses
  {
    let sendCheckCount = 0;
    let mousePressedCount = 0;
    let onSendStartedCalls = 0;
    let syntheticClicks = 0;
    let sent = false;
    let bridgeToken = "";
    let lastEmit = null;
    let latestSnap = null;
    const events = [];
    const makeSnap = (over = {}) => ({
      bridgeToken,
      url: curUrl,
      path: `/thread/${tid}`,
      threadId: tid,
      routeKey: "thread",
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      userItems: [],
      assistantItems: [],
      sidebarRows: [],
      switcherUnread: false,
      ...over,
    });
    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        lastEmit = emit;
        if (method === "Input.dispatchMouseEvent") {
          events.push(`mouse:${params.type}:${params.x},${params.y}`);
          if (params.type === "mousePressed") mousePressedCount += 1;
          if (params.type === "mouseReleased" && !sent) {
            sent = true;
            setTimeout(() => {
              latestSnap = makeSnap({
                userItems: [{ id: "u-dr", busy: false, textPreview: "drift test", textLen: 10 }],
                assistantItems: [{ id: "a-dr", turnId: "t1", busy: false, streaming: false, markdown: "drift ok", imageSrcs: [] }],
              });
              lastEmit?.("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 25);
          }
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return {
              result: {
                value: {
                  url: curUrl,
                  path: `/thread/${tid}`,
                  hasLogin: false,
                  shellReady: true,
                  hasTextarea: true,
                  hasComposeBtn: false,
                  routeKey: "thread",
                  msgCount: 2,
                  hasStop: false,
                  connStatus: "",
                },
              },
            };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            const tm = expr.match(/"bridgeToken":"([a-f0-9]+)"/);
            if (tm) bridgeToken = tm[1];
            latestSnap = makeSnap();
            return { result: { value: latestSnap } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            return { result: { value: { ok: true, msgCount: 2, msgIds: ["m1", "m2"] } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) {
            assert.match(expr, /aria-disabled/);
            assert.match(expr, /data-hatch-composer-chrome-deferred/);
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_check_send_accepted")) {
            assert.match(expr, /aria-disabled/);
            assert.match(expr, /data-hatch-composer-chrome-deferred/);
            sendCheckCount += 1;
            if (sent) return { result: { value: { status: "accepted" } } };
            // 1: preCheck -> (100,100); 2: reverify -> shifted to (120,100) so primary aborts pre-press!
            // 3+: afterMiss / fresh1 / retry1 reverify -> stable (120,100)
            const x = sendCheckCount === 1 ? 100 : 120;
            return {
              result: {
                value: {
                  status: "pending",
                  taMissing: false,
                  msgCount: 2,
                  msgIds: ["m1", "m2"],
                  msgCountIncreased: false,
                  slotOpen: true,
                  sendEnabled: true,
                  draftMatches: true,
                  hasRect: true,
                  x,
                  y: 100,
                },
              },
            };
          }
          if (expr.includes("chat_send_message") && expr.includes(".click()")) {
            syntheticClicks += 1;
            return { result: { value: true } };
          }
          if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: latestSnap ?? makeSnap() } };
          return { result: { value: true } };
        }
        return {};
      },
    });
    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: `acc-p13-${Math.random().toString(16).slice(2, 8)}`,
      settleQuietMs: 50,
      idleReloadMs: 60_000,
      postDispatchAckTimeoutMs: 1_500,
    });
    try {
      const t0 = Date.now();
      const res = await transport.runTurn(
        { threadId: tid, prompt: "drift test", signal: AbortSignal.timeout(5000) },
        {
          onSendStarted: () => {
            onSendStartedCalls += 1;
            events.push("onSendStarted");
          },
        },
      );
      const elapsed = Date.now() - t0;
      assert.equal(res.text, "drift ok");
      assert.equal(mousePressedCount, 1);
      assert.equal(syntheticClicks, 0);
      assert.equal(onSendStartedCalls, 1);
      // Verify onSendStarted ran AFTER the retry mouseMoved (120,100) and right before mousePressed (120,100), NOT on (100,100)
      const startIdx = events.indexOf("onSendStarted");
      assert.equal(events[startIdx - 1], "mouse:mouseMoved:120,100");
      assert.equal(events[startIdx + 1], "mouse:mousePressed:120,100");
      assert.ok(elapsed < 900, `skipped 1s poll when primary did not press, took ${elapsed}ms`);
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // Subcase 2: Pre-press Stop appearing during reverify aborts with Stop-before-send error & 0 onSendStarted calls
  {
    let sendCheckCount = 0;
    let mousePressedCount = 0;
    let onSendStartedCalls = 0;
    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params) => {
        if (method === "Input.dispatchMouseEvent") {
          if (params.type === "mousePressed") mousePressedCount += 1;
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return { result: { value: { url: curUrl, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 2, hasStop: false, connStatus: "" } } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            return { result: { value: { url: curUrl, path: `/thread/${tid}`, threadId: tid, routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0, userItems: [], assistantItems: [] } } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            return { result: { value: { ok: true, msgCount: 2, msgIds: ["m1", "m2"] } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            sendCheckCount += 1;
            if (sendCheckCount === 1) {
              return { result: { value: { status: "pending", taMissing: false, msgCount: 2, msgIds: ["m1", "m2"], msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 } } };
            }
            return { result: { value: { status: "busy_stop", draftMatches: true } } };
          }
          return { result: { value: true } };
        }
        return {};
      },
    });
    const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-p1-stop", idleReloadMs: 60_000 });
    try {
      await assert.rejects(
        () => transport.runTurn(
          { threadId: tid, prompt: "stop before press", signal: AbortSignal.timeout(4000) },
          { onSendStarted: () => { onSendStartedCalls += 1; } },
        ),
        /trạng thái Stop trước khi gửi/i,
      );
      assert.equal(mousePressedCount, 0);
      assert.equal(onSendStartedCalls, 0);
    } finally {
      await transport.close();
      await srv.close();
    }
  }

  // Subcase 3: Generated in-browser anchor expression ignores settled prepended history & detects new post-anchor item, AND blocked aria-disabled/deferred Send clears draft & throws
  {
    let capturedCheckExpr = "";
    let cleared = 0;
    let mousePressedCount = 0;
    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params) => {
        if (method === "Input.dispatchMouseEvent") {
          if (params.type === "mousePressed") mousePressedCount += 1;
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return { result: { value: { url: curUrl, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 2, hasStop: false, connStatus: "" } } };
          }
          if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
            return { result: { value: { url: curUrl, path: `/thread/${tid}`, threadId: tid, routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0, userItems: [], assistantItems: [] } } };
          }
          if (expr.includes("deleteContentBackward")) {
            cleared += 1;
            return { result: { value: true } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            return { result: { value: { ok: true, msgCount: 2, msgIds: ["m1", "m2"] } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) {
            return { result: { value: false } };
          }
          if (expr.includes("__kstudio_check_send_accepted")) {
            capturedCheckExpr = expr;
            return { result: { value: { status: "pending", taMissing: false, msgCount: 2, msgIds: ["m1", "m2"], msgCountIncreased: false, slotOpen: true, sendEnabled: false, draftMatches: true, hasRect: false, x: 0, y: 0 } } };
          }
          return { result: { value: true } };
        }
        return {};
      },
    });
    const transport = new ChromeCdpMuseTransport({ cdpUrl: srv.cdpUrl, accountId: "acc-p3-guard", idleReloadMs: 60_000 });
    try {
      await assert.rejects(
        () => transport.runTurn({ threadId: tid, prompt: "blocked send", signal: AbortSignal.timeout(8000) }, {}),
        /Composer chưa sẵn sàng gửi/i,
      );
      assert.equal(mousePressedCount, 0);
      assert.equal(cleared, 1);
      // Execute the captured __kstudio_check_send_accepted script with dispatchStarted forced true so the generated anchor expression actually runs
      assert.ok(capturedCheckExpr.includes("const msgCountIncreased = false &&"));
      const postDispatchCheckExpr = capturedCheckExpr.replace(
        "const msgCountIncreased = false &&",
        "const msgCountIncreased = true &&",
      );
      assert.notEqual(postDispatchCheckExpr, capturedCheckExpr);
      const runCaptured = (items, sendBtnAttrs) => {
        const fakeNodes = items.map((it) => ({
          getAttribute: (k) => (k === "data-message-id" ? it.id : k === "aria-busy" ? (it.busy ? "true" : "false") : null),
          querySelector: () => (it.err ? {} : null),
        }));
        function HTMLButtonElement() {}
        const fakeBtn = Object.assign(new HTMLButtonElement(), {
          disabled: Boolean(sendBtnAttrs.disabled),
          getAttribute: (k) => (k === "aria-disabled" ? (sendBtnAttrs.ariaDisabled ? "true" : null) : null),
          getBoundingClientRect: () => ({ x: 100, y: 100, width: 32, height: 32 }),
          contains: () => false,
        });
        const fakeComp = {
          getAttribute: (k) => (k === "data-hatch-composer-chrome-deferred" ? (sendBtnAttrs.deferred ? "true" : null) : null),
        };
        const fakeDoc = {
          querySelectorAll: () => fakeNodes,
          querySelector: (sel) => {
            if (sel.includes("textarea")) return { value: "blocked send" };
            if (sel.includes("stop-button")) return null;
            if (sel.includes("chat_send_message")) return fakeBtn;
            if (sel.includes("action-slot")) return { getAttribute: () => "open" };
            if (sel.includes("data-hatch-composer-root")) return fakeComp;
            return null;
          },
          elementFromPoint: () => fakeBtn,
        };
        return vm.runInNewContext(postDispatchCheckExpr, {
          location: { origin: "https://muse.ai", pathname: `/thread/${tid}` },
          document: fakeDoc,
          HTMLButtonElement,
        });
      };
      // aria-disabled="true" with native disabled=false -> sendEnabled MUST be false
      const ariaBlocked = runCaptured([{ id: "m1" }, { id: "m2" }], { disabled: false, ariaDisabled: true, deferred: false });
      assert.equal(ariaBlocked.status, "pending");
      assert.equal(ariaBlocked.sendEnabled, false);
      assert.equal(ariaBlocked.hasRect, false);
      // data-hatch-composer-chrome-deferred="true" -> sendEnabled MUST be false
      const deferredBlocked = runCaptured([{ id: "m1" }, { id: "m2" }], { disabled: false, ariaDisabled: false, deferred: true });
      assert.equal(deferredBlocked.status, "pending");
      assert.equal(deferredBlocked.sendEnabled, false);
      // Settled prefix prepend before anchor m1/m2 -> msgCountIncreased MUST remain false even when post-dispatch & enabled
      const prepended = runCaptured([{ id: "m0-a" }, { id: "m0-b" }, { id: "m1" }, { id: "m2" }], { disabled: false, ariaDisabled: false, deferred: false });
      assert.equal(prepended.status, "pending");
      assert.equal(prepended.msgCountIncreased, false);
      assert.equal(prepended.sendEnabled, true);
      // Real new post-anchor item after m1/m2 -> busy_stop (anti-double-send active)
      const newPostAnchor = runCaptured([{ id: "m1" }, { id: "m2" }, { id: "u-new" }], { disabled: false, ariaDisabled: false, deferred: false });
      assert.equal(newPostAnchor.status, "busy_stop");
      assert.equal(newPostAnchor.draftMatches, true);
    } finally {
      await transport.close();
      await srv.close();
    }
  }
});

function testHashPrompt(norm) {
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

function makeTestUserBubble(id, text, domIndex = 0) {
  const norm = text.replace(/\s+/g, " ").trim();
  return {
    id,
    busy: false,
    textPreview: norm.slice(0, 4096),
    textLen: norm.length,
    textHash: testHashPrompt(norm),
    domIndex,
  };
}

test("Incident replay: discovery grace holds closed panel, activeGoalProgressSig holds past cooldown, pre-existing goal ignored, composer-only abort, and stuck goal fallback", async () => {
  const tid = "11111111-2222-4333-8444-555555555501";
  const curUrl = `https://muse.ai/thread/${tid}`;
  let bridgeToken = "";
  let emitFn = null;
  let latestSnap = null;
  let scenario = "incident";
  let stopClicked = [];
  let mousePressed = false;

  const baseSnap = (overrides = {}) => ({
    bridgeToken,
    url: curUrl,
    path: `/thread/${tid}`,
    threadId: tid,
    routeKey: "thread",
    slotState: "closed",
    hasStop: false,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    statusPanelOpen: false,
    activeGoalKeys: [],
    activeGoalProgressSig: "",
    hasBrowserBanner: false,
    userItems: [],
    assistantItems: [],
    ...overrides,
  });

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      emitFn = emit;
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return { result: { value: { url: curUrl, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false, connStatus: "" } } };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const m = expr.match(/"bridgeToken":"([^"]+)"/);
          if (m) bridgeToken = m[1];
          const init =
            scenario === "preexisting"
              ? baseSnap({ statusPanelOpen: true, activeGoalKeys: ["activity_thread:old"], activeGoalProgressSig: "1:old" })
              : baseSnap();
          latestSnap = init;
          return { result: { value: init } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) {
          return { result: { value: { ok: true, msgCount: 0, msgIds: [] } } };
        }
        if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
        if (expr.includes("__kstudio_check_send_accepted")) {
          if (!mousePressed) {
            return { result: { value: { status: "pending", taMissing: false, msgCount: 0, msgIds: [], msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 } } };
          }
          return { result: { value: { status: "accepted", taMissing: false, msgCount: 1, msgIds: ["u-1"], msgCountIncreased: true, slotOpen: false, sendEnabled: false, draftMatches: false, hasRect: false, x: 0, y: 0 } } };
        }
        if (expr.includes("chat_stop_response") && expr.includes(".click()")) {
          stopClicked.push("composer");
          return { result: { value: true } };
        }
        if (expr.includes("Stop task") && expr.includes(".click()")) {
          stopClicked.push("Stop task");
          return { result: { value: true } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) {
          return { result: { value: latestSnap } };
        }
        return { result: { value: false } };
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        mousePressed = true;
        setTimeout(() => {
          const u = makeTestUserBubble("u-1", "run report", 0);
          if (scenario === "incident") {
            latestSnap = baseSnap({
              userItems: [u],
              assistantItems: [
                { id: "a-1", turnId: "mt-1", busy: false, streaming: false, domIndex: 1, markdown: "Bubble 1 interim", imageSrcs: [] },
              ],
            });
            emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            // Within 180ms discovery grace, Bubble 2 browser-task mounts
            setTimeout(() => {
              latestSnap = baseSnap({
                userItems: [u],
                assistantItems: [
                  { id: "a-1", turnId: "mt-1", busy: false, streaming: false, domIndex: 1, markdown: "Bubble 1 interim", imageSrcs: [] },
                  { id: "browser-task:1", turnId: "mt-1", busy: true, streaming: false, isBgTask: true, bgTaskState: "working", domIndex: 2, markdown: "", imageSrcs: [] },
                ],
              });
              emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 80);
            // Browser task finishes, but goal stays pending & mutates progress past cooldown (120ms)
            setTimeout(() => {
              latestSnap = baseSnap({
                statusPanelOpen: true,
                activeGoalKeys: ["activity_thread:g1"],
                activeGoalProgressSig: "1:step1",
                userItems: [u],
                assistantItems: [
                  { id: "a-1", turnId: "mt-1", busy: false, streaming: false, domIndex: 1, markdown: "Bubble 1 interim", imageSrcs: [] },
                  { id: "browser-task:1", turnId: "mt-1", busy: false, streaming: false, isBgTask: true, bgTaskState: "terminal", domIndex: 2, markdown: "", imageSrcs: [] },
                ],
              });
              emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 160);
            setTimeout(() => {
              latestSnap = baseSnap({
                statusPanelOpen: true,
                activeGoalKeys: ["activity_thread:g1"],
                activeGoalProgressSig: "1:step2",
                userItems: [u],
                assistantItems: [
                  { id: "a-1", turnId: "mt-1", busy: false, streaming: false, domIndex: 1, markdown: "Bubble 1 interim", imageSrcs: [] },
                  { id: "browser-task:1", turnId: "mt-1", busy: false, streaming: false, isBgTask: true, bgTaskState: "terminal", domIndex: 2, markdown: "", imageSrcs: [] },
                ],
              });
              emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 340);
            // Goal clears & Bubble 3 arrives
            setTimeout(() => {
              latestSnap = baseSnap({
                statusPanelOpen: true,
                activeGoalKeys: [],
                activeGoalProgressSig: "",
                userItems: [u],
                assistantItems: [
                  { id: "a-1", turnId: "mt-1", busy: false, streaming: false, domIndex: 1, markdown: "Bubble 1 interim", imageSrcs: [] },
                  { id: "browser-task:1", turnId: "mt-1", busy: false, streaming: false, isBgTask: true, bgTaskState: "terminal", domIndex: 2, markdown: "", imageSrcs: [] },
                  { id: "a-3", turnId: "mt-1", busy: false, streaming: false, domIndex: 3, markdown: "Bubble 3 final report", imageSrcs: [] },
                ],
              });
              emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 430);
          } else if (scenario === "preexisting") {
            latestSnap = baseSnap({
              statusPanelOpen: true,
              activeGoalKeys: ["activity_thread:old"],
              activeGoalProgressSig: "1:old",
              userItems: [u],
              assistantItems: [
                { id: "a-pre", turnId: "mt-pre", busy: false, streaming: false, domIndex: 1, markdown: "Quick reply", imageSrcs: [] },
              ],
            });
            emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
          } else if (scenario === "stuck_goal") {
            latestSnap = baseSnap({
              statusPanelOpen: true,
              activeGoalKeys: ["activity_thread:stuck"],
              activeGoalProgressSig: "1:stuck",
              userItems: [u],
              assistantItems: [
                { id: "a-st", turnId: "mt-st", busy: false, streaming: false, domIndex: 1, markdown: "Interim stuck text", imageSrcs: [] },
              ],
            });
            emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
          } else if (scenario === "abort_goal") {
            latestSnap = baseSnap({
              statusPanelOpen: true,
              activeGoalKeys: ["activity_thread:nonbrowser"],
              activeGoalProgressSig: "1:nb",
              userItems: [u],
              assistantItems: [
                { id: "a-ab", turnId: "mt-ab", busy: false, streaming: false, domIndex: 1, markdown: "Working goal", imageSrcs: [] },
              ],
            });
            emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
          }
        }, 25);
        return {};
      }
      return {};
    },
  });

  try {
    // 1a. Incident replay
    const t1 = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-inc",
      settleQuietMs: 40,
      bgTaskPostCooldownMs: 120,
      bgTaskDiscoveryGraceMs: 180,
      goalActivityMaxWaitMs: 2_000,
    });
    try {
      const r = await t1.runTurn({ threadId: tid, prompt: "run report", signal: AbortSignal.timeout(5000) }, {});
      assert.match(r.text, /Bubble 1 interim/);
      assert.match(r.text, /Bubble 3 final report/);
      assert.equal(r.unfinishedBgWork, false);
      assert.equal(r.anchorCandidate?.museTurnId, "mt-1");
      assert.deepEqual(r.anchorCandidate?.syncedAssistantIds.sort(), ["a-1", "a-3"]);
    } finally {
      await t1.close();
    }

    // 1b. Pre-existing baseline goal is ignored
    scenario = "preexisting";
    mousePressed = false;
    const t2 = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-pre",
      settleQuietMs: 40,
      bgTaskDiscoveryGraceMs: 0,
      goalActivityMaxWaitMs: 2_000,
    });
    try {
      const r = await t2.runTurn({ threadId: tid, prompt: "run report", signal: AbortSignal.timeout(3000) }, {});
      assert.equal(r.text, "Quick reply");
      assert.equal(r.unfinishedBgWork, false);
    } finally {
      await t2.close();
    }

    // 1b-abort. Non-browser goal holds turn; abort clicks ONLY composer stop button
    scenario = "abort_goal";
    mousePressed = false;
    stopClicked = [];
    const ac = new AbortController();
    const tAb = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-ab",
      settleQuietMs: 40,
      bgTaskDiscoveryGraceMs: 0,
      goalActivityMaxWaitMs: 5_000,
    });
    try {
      let timer = null;
      await assert.rejects(
        () =>
          tAb.runTurn(
            { threadId: tid, prompt: "run report", signal: ac.signal },
            {
              onSendStarted: () => {
                timer = setTimeout(() => ac.abort(), 120);
              },
            },
          ),
        /Abort/i,
      );
      if (timer) clearTimeout(timer);
      assert.deepEqual(stopClicked, ["composer"]);
    } finally {
      await tAb.close();
    }

    // 1c. Stuck goal with interim text settles safely at goalActivityMaxWaitMs with unfinishedBgWork=true
    scenario = "stuck_goal";
    mousePressed = false;
    const t3 = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: "acc-stuck",
      settleQuietMs: 40,
      bgTaskDiscoveryGraceMs: 0,
      goalActivityMaxWaitMs: 180,
    });
    try {
      const r = await t3.runTurn({ threadId: tid, prompt: "run report", signal: AbortSignal.timeout(4000) }, {});
      assert.equal(r.text, "Interim stuck text");
      assert.equal(r.unfinishedBgWork, true);
    } finally {
      await t3.close();
    }
  } finally {
    await srv.close();
  }
});

test("H5 media completion race: media finishing after finishOk is delivered & tracked in anchorCandidate", async () => {
  const tid = "11111111-2222-4333-8444-555555555502";
  const curUrl = `https://muse.ai/thread/${tid}`;
  let bridgeToken = "";
  let emitFn = null;
  let latestSnap = null;
  const imgUrl = "https://muse.ai/media/slow.png";
  const pngB64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");
  const receivedMedia = [];
  let mousePressed = false;

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: async (method, params, { emit }) => {
      emitFn = emit;
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return { result: { value: { url: curUrl, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 0, hasStop: false, connStatus: "" } } };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const m = expr.match(/"bridgeToken":"([^"]+)"/);
          if (m) bridgeToken = m[1];
          latestSnap = { bridgeToken, url: curUrl, path: `/thread/${tid}`, threadId: tid, routeKey: "thread", slotState: "closed", hasStop: false, hasLogin: false, connStatus: "", unreadCount: 0, userItems: [], assistantItems: [] };
          return { result: { value: latestSnap } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) return { result: { value: { ok: true, msgCount: 0, msgIds: [] } } };
        if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
        if (expr.includes("__kstudio_check_send_accepted")) {
          if (!mousePressed) {
            return { result: { value: { status: "pending", taMissing: false, msgCount: 0, msgIds: [], msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 } } };
          }
          return { result: { value: { status: "accepted", taMissing: false, msgCount: 1, msgIds: ["u-m"], msgCountIncreased: true, slotOpen: false, sendEnabled: false, draftMatches: false, hasRect: false, x: 0, y: 0 } } };
        }
        if (expr.includes("fetch(src")) {
          await delay(140);
          return { result: { value: { ok: true, mime: "image/png", b64: pngB64, bytes: 12 } } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: latestSnap } };
        return { result: { value: false } };
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        mousePressed = true;
        setTimeout(() => {
          latestSnap = {
            bridgeToken,
            url: curUrl,
            path: `/thread/${tid}`,
            threadId: tid,
            routeKey: "thread",
            slotState: "closed",
            hasStop: false,
            hasLogin: false,
            connStatus: "",
            unreadCount: 0,
            userItems: [makeTestUserBubble("u-m", "send image", 0)],
            assistantItems: [
              { id: "a-img", turnId: "mt-img", busy: false, streaming: false, domIndex: 1, markdown: "Here is image", imageSrcs: [imgUrl] },
            ],
          };
          emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
        }, 25);
        return {};
      }
      return {};
    },
  });

  const t = new ChromeCdpMuseTransport({
    cdpUrl: srv.cdpUrl,
    accountId: "acc-h5",
    settleQuietMs: 40,
    bgTaskDiscoveryGraceMs: 0,
  });
  try {
    const r = await t.runTurn(
      { threadId: tid, prompt: "send image", signal: AbortSignal.timeout(4000) },
      { onMedia: (item) => receivedMedia.push(item) },
    );
    assert.equal(receivedMedia.length, 1);
    assert.equal(receivedMedia[0].bytes, 12);
    assert.deepEqual(r.anchorCandidate?.syncedMediaKeys, [imgUrl]);
    assert.equal(r.anchorCandidate?.syncedMediaBytes, 12);
  } finally {
    await t.close();
    await srv.close();
  }
});

test("Layer 2 idleWatch late sync, H7 narrow sidebar exemption, and H3 abort on invalidation/route change", async () => {
  const tid = "11111111-2222-4333-8444-555555555503";
  const curUrl = `https://muse.ai/thread/${tid}`;
  let idleToken = "";
  let emitFn = null;
  const foreignAlerts = [];
  const latePayloads = [];
  let blockLateResolve = null;

  const baseIdle = (overrides = {}) => ({
    bridgeToken: idleToken,
    url: curUrl,
    path: `/thread/${tid}`,
    threadId: tid,
    hasLogin: false,
    sidebarRows: [
      { idx: 0, isMain: true, isCurrent: false, hasUnread: false, sig: "00000001" },
      { idx: 1, isMain: false, isCurrent: true, hasUnread: false, sig: "000000aa" },
    ],
    switcherUnread: false,
    mainUserIds: [],
    userItems: [{ id: "u-1", busy: false, domIndex: 0 }],
    assistantItems: [],
    ...overrides,
  });

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      emitFn = emit;
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("__kstudio_idle_watch_cleanup") && !expr.includes("if (typeof window.__kstudio_idle_watch_cleanup === 'function')")) {
          const m = expr.match(/"bridgeToken":"([^"]+)"/);
          if (m) idleToken = m[1];
          return { result: { value: baseIdle() } };
        }
        return { result: { value: baseIdle() } };
      }
      return {};
    },
  });

  const t = new ChromeCdpMuseTransport({
    cdpUrl: srv.cdpUrl,
    accountId: "acc-l2-sync",
    idleHealthCheckMs: 60_000,
    onForeignActivity: (ev) => foreignAlerts.push(ev),
    onLateAssistantBubbles: async (payload) => {
      latePayloads.push(payload);
      if (blockLateResolve) {
        await new Promise((resolve) => { blockLateResolve = resolve; });
      }
      return { ok: true, acceptedMediaSrcs: [] };
    },
  });
  try {
    await t.startIdleWatch();
    t.activateSettledTurnAnchor({
      accountId: "acc-l2-sync",
      studioSessionId: "s-l2",
      studioTurnId: "t-l2",
      threadId: tid,
      sentUserMsgId: "u-1",
      museTurnId: "mt-l2",
      syncedAssistantIds: ["a-1"],
      assistantFingerprints: { "a-1": "0123456789abcdef" },
      syncedMediaKeys: [],
      syncedMediaBytes: 0,
    });

    // Late Bubble 3 + current row sig rename (no unread) -> sync fires AND unread:top-changed suppressed
    emitFn("Runtime.bindingCalled", {
      name: "__kstudio_idle_dom_event",
      payload: JSON.stringify(
        baseIdle({
          sidebarRows: [
            { idx: 0, isMain: true, isCurrent: false, hasUnread: false, sig: "00000001" },
            { idx: 1, isMain: false, isCurrent: true, hasUnread: false, sig: "000000bb" },
          ],
          assistantItems: [
            { id: "a-3", turnId: "mt-l2", busy: false, streaming: false, domIndex: 2, markdown: "Late Bubble 3", imageSrcs: [] },
          ],
        }),
      ),
    });
    await delay(80);
    assert.equal(latePayloads.length, 1);
    assert.equal(latePayloads[0].studioTurnId, "t-l2");
    assert.equal(latePayloads[0].assistants[0].id, "a-3");
    assert.equal(foreignAlerts.length, 0);

    // Non-current top-changed row MUST still trigger detectSidebarIntrusion alert
    const topAlert = detectSidebarIntrusion(
      { rows: [{ idx: 0, isMain: true, isCurrent: false, hasUnread: false, sig: "1" }, { idx: 1, isMain: false, isCurrent: false, hasUnread: false, sig: "a" }], switcherUnread: false },
      { rows: [{ idx: 0, isMain: true, isCurrent: false, hasUnread: false, sig: "1" }, { idx: 1, isMain: false, isCurrent: false, hasUnread: false, sig: "b" }], switcherUnread: false },
      { isCreatingNewThread: false, isIdle: true, suppressTopChangedForAnchoredLateReply: true, seenEventKeys: new Set() },
    );
    assert.equal(topAlert.length, 1);
    assert.equal(topAlert[0].kind, "unread_indicator");

    // H3: in-flight idle sync aborts cleanly when anchor invalidated / route changes
    blockLateResolve = () => {};
    emitFn("Runtime.bindingCalled", {
      name: "__kstudio_idle_dom_event",
      payload: JSON.stringify(
        baseIdle({
          assistantItems: [
            { id: "a-4", turnId: "mt-l2", busy: false, streaming: false, domIndex: 3, markdown: "In-flight bubble", imageSrcs: [] },
          ],
        }),
      ),
    });
    await delay(40);
    assert.equal(latePayloads.length, 2);
    t.invalidateSettledTurnAnchors({ studioTurnId: "t-l2" });
    assert.equal(latePayloads[1].signal.aborted, true);
    blockLateResolve?.();
  } finally {
    await t.close();
    await srv.close();
  }
});

test("H4 + C3 pre-turn reconcile via loadPersistedAnchor, museTurnId partitioning, and foreign user block", async () => {
  const tid = "11111111-2222-4333-8444-555555555504";
  const curUrl = `https://muse.ai/thread/${tid}`;
  let bridgeToken = "";
  let emitFn = null;
  let latestSnap = null;
  const order = [];
  let mousePressed = false;

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      emitFn = emit;
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return { result: { value: { url: curUrl, path: `/thread/${tid}`, hasLogin: false, shellReady: true, hasTextarea: true, hasComposeBtn: false, routeKey: "thread", msgCount: 2, hasStop: false, connStatus: "" } } };
        }
        if (expr.includes("__kstudio_muse_bridge_cleanup") && !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")) {
          const m = expr.match(/"bridgeToken":"([^"]+)"/);
          if (m) bridgeToken = m[1];
          latestSnap = {
            bridgeToken,
            url: curUrl,
            path: `/thread/${tid}`,
            threadId: tid,
            routeKey: "thread",
            slotState: "closed",
            hasStop: false,
            hasLogin: false,
            connStatus: "",
            unreadCount: 0,
            userItems: [makeTestUserBubble("u-1", "old prompt", 0)],
            assistantItems: [
              { id: "a-late-old", turnId: "mt-old", busy: false, streaming: false, domIndex: 1, markdown: "Late from turn 1", imageSrcs: [] },
            ],
          };
          return { result: { value: latestSnap } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) return { result: { value: { ok: true, msgCount: 2, msgIds: ["u-1", "a-late-old"] } } };
        if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
        if (expr.includes("__kstudio_check_send_accepted")) {
          if (!mousePressed) {
            return { result: { value: { status: "pending", taMissing: false, msgCount: 2, msgIds: ["u-1", "a-late-old"], msgCountIncreased: false, slotOpen: true, sendEnabled: true, draftMatches: true, hasRect: true, x: 100, y: 100 } } };
          }
          return { result: { value: { status: "accepted", taMissing: false, msgCount: 3, msgIds: ["u-1", "a-late-old", "u-2"], msgCountIncreased: true, slotOpen: false, sendEnabled: false, draftMatches: false, hasRect: false, x: 0, y: 0 } } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) return { result: { value: latestSnap } };
        return { result: { value: false } };
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        mousePressed = true;
        order.push("send");
        setTimeout(() => {
          latestSnap = {
            bridgeToken,
            url: curUrl,
            path: `/thread/${tid}`,
            threadId: tid,
            routeKey: "thread",
            slotState: "closed",
            hasStop: false,
            hasLogin: false,
            connStatus: "",
            unreadCount: 0,
            userItems: [
              makeTestUserBubble("u-1", "old prompt", 0),
              makeTestUserBubble("u-2", "turn 2", 2),
            ],
            assistantItems: [
              { id: "a-late-old", turnId: "mt-old", busy: false, streaming: false, domIndex: 1, markdown: "Late from turn 1", imageSrcs: [] },
              // Same museTurnId as Turn 1 appearing after u-2 must be excluded from Turn 2
              { id: "a-stray-old", turnId: "mt-old", busy: false, streaming: false, domIndex: 3, markdown: "Stray old group", imageSrcs: [] },
              { id: "a-turn-2", turnId: "mt-2", busy: false, streaming: false, domIndex: 4, markdown: "Turn 2 reply", imageSrcs: [] },
            ],
          };
          emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
        }, 25);
        return {};
      }
      return {};
    },
  });

  const t = new ChromeCdpMuseTransport({
    cdpUrl: srv.cdpUrl,
    accountId: "acc-preturn",
    settleQuietMs: 40,
    bgTaskDiscoveryGraceMs: 0,
    loadPersistedAnchor: () => ({
      accountId: "acc-preturn",
      studioSessionId: "s-1",
      studioTurnId: "t-1",
      threadId: tid,
      sentUserMsgId: "u-1",
      museTurnId: "mt-old",
      syncedAssistantIds: [],
      assistantFingerprints: {},
      syncedMediaKeys: [],
      syncedMediaBytes: 0,
    }),
    onLateAssistantBubbles: async (payload) => {
      order.push(`reconcile:${payload.assistants.map((a) => a.id).join(",")}`);
      return { ok: true, acceptedMediaSrcs: [] };
    },
  });
  try {
    const r = await t.runTurn({ threadId: tid, prompt: "turn 2", signal: AbortSignal.timeout(4000) }, {});
    assert.deepEqual(order, ["reconcile:a-late-old", "send"]);
    assert.equal(r.text, "Turn 2 reply");

    // Foreign user after sentUserMsgId blocks late sync
    const foreignSel = selectLateAssistantItems(
      {
        accountId: "acc-preturn",
        studioSessionId: "s-1",
        studioTurnId: "t-1",
        threadId: tid,
        sentUserMsgId: "u-1",
        museTurnId: "mt-old",
        syncedAssistantIds: [],
        assistantFingerprints: {},
        syncedMediaKeys: [],
        syncedMediaBytes: 0,
      },
      {
        threadId: tid,
        userItems: [
          { id: "u-1", busy: false, domIndex: 0 },
          { id: "u-foreign", busy: false, domIndex: 2 },
        ],
        assistantItems: [
          { id: "a-foreign", turnId: "mt-old", busy: false, streaming: false, domIndex: 3, markdown: "Foreign", imageSrcs: [] },
        ],
      },
    );
    assert.equal(foreignSel.hasForeignUser, true);
    assert.equal(foreignSel.assistants.length, 0);
  } finally {
    await t.close();
    await srv.close();
  }
});

test("hasBrowserBanner ignores empty wrapper shell and exiting motion banners while holding real active banners", async () => {
  // Capture real bridge script emitted by ChromeCdpMuseTransport
  let bridgeScript = "";
  const capSrv = await createFakeCdpServer({
    getUrl: () => "https://muse.ai/thread/new",
    onCommand: (method, params) => {
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (
          expr.includes("__kstudio_muse_bridge_cleanup") &&
          !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")
        ) {
          bridgeScript = expr;
          return { result: { value: null } };
        }
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: {
                url: "https://muse.ai/thread/new",
                path: "/thread/new",
                hasLogin: false,
                shellReady: true,
                hasTextarea: true,
                hasComposeBtn: false,
                routeKey: "draft",
                msgCount: 0,
                hasStop: false,
              },
            },
          };
        }
      }
      return { result: { value: true } };
    },
  });
  const capTransport = new ChromeCdpMuseTransport({
    cdpUrl: capSrv.cdpUrl,
    accountId: "acc-banner-cap",
    postDispatchAckTimeoutMs: 500,
  });
  try {
    await capTransport
      .runTurn({ threadId: null, prompt: "hi", signal: AbortSignal.timeout(400) }, {})
      .catch(() => {});
  } finally {
    await capTransport.close();
    await capSrv.close();
  }
  assert.ok(bridgeScript.includes("hasActiveBrowserBanner"));
  assert.ok(bridgeScript.includes("hatch-browser-task-banner-motion"));
  assert.ok(bridgeScript.includes('"aria-hidden"'));
  assert.ok(bridgeScript.includes('"inert"'));
  assert.ok(bridgeScript.includes('"hidden"'));

  const matchesSimpleSelector = (el, sel) => {
    const parts = sel.split(",").map((s) => s.trim()).filter(Boolean);
    for (const s of parts) {
      if (s === "button" && el.tagName === "BUTTON") return true;
      if (s === "a[href]" && el.tagName === "A" && el.hasAttribute("href")) return true;
      if (s === "[inert]" && (el.hasAttribute("inert") || el.inert === true)) return true;
      if (s === "[hidden]" && (el.hasAttribute("hidden") || el.hidden === true)) return true;
      if (s === "[data-copy-exclude]" && el.hasAttribute("data-copy-exclude")) return true;
      const attrEq = s.match(/^\[([a-zA-Z0-9-]+)="([^"]*)"\]$/);
      if (attrEq && el.getAttribute(attrEq[1]) === attrEq[2]) return true;
    }
    return false;
  };

  const txt = (s) => ({ nodeType: 3, nodeValue: s, textContent: s });
  const mkEl = (tag, attrs = {}, children = [], textVal = "") => {
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      childNodes: children,
      children: children.filter((c) => c.nodeType === 1),
      parentElement: null,
      hasAttribute(k) {
        return k in this.attrs;
      },
      getAttribute(k) {
        return k in this.attrs ? this.attrs[k] : null;
      },
      setAttribute(k, v) {
        this.attrs[k] = String(v);
      },
      get textContent() {
        return textVal || this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
      },
      remove() {
        if (!this.parentElement) return;
        this.parentElement.childNodes = this.parentElement.childNodes.filter((ch) => ch !== this);
        this.parentElement.children = this.parentElement.childNodes.filter((ch) => ch.nodeType === 1);
      },
      cloneNode() {
        return mkEl(
          tag,
          { ...this.attrs },
          this.childNodes.map((c) =>
            c.nodeType === 3 ? txt(c.nodeValue) : c.cloneNode(),
          ),
          textVal,
        );
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (matchesSimpleSelector(c, sel)) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) {
        if (sel === '[data-hatch-assistant-message-body="true"]') {
          return this.querySelectorAll('[data-hatch-assistant-message-body="true"]')[0] ?? null;
        }
        if (sel === 'role="alert"' || sel.includes('role="alert"')) {
          return this.querySelectorAll('[role="alert"]')[0] ?? null;
        }
        return this.querySelectorAll(sel)[0] ?? null;
      },
    };
    for (let i = 0; i < node.children.length; i++) {
      node.children[i].parentElement = node;
      node.children[i].previousElementSibling = node.children[i - 1] ?? null;
      node.children[i].nextElementSibling = node.children[i + 1] ?? null;
    }
    return node;
  };

  const makeEmptyProdWrapper = (innerChildren = [], hostAttrs = {}) =>
    mkEl(
      "div",
      {
        "data-testid": "hatch-browser-task-banner-host",
        "data-hatch-browser-task-banner-nav-avatar": "hidden",
        ...hostAttrs,
      },
      [
        mkEl("div", { class: "-translate-x-1/2" }, [
          mkEl("div", { "data-hatch-browser-task-banner-offset": "0" }, [
            mkEl("div", { class: "flex flex-col items-center gap-2" }, innerChildren),
          ]),
        ]),
      ],
    );

  const evalBannerSnap = (bannerHost) => {
    const win = { __kstudio_dom_event: () => {} };
    const doc = {
      body: bannerHost ? mkEl("body", {}, [bannerHost]) : mkEl("body", {}, []),
      querySelector: (sel) =>
        sel === MUSE_DOM_SELECTORS.browserTaskBannerHost ? bannerHost : null,
      querySelectorAll: () => [],
    };
    return vm.runInNewContext(bridgeScript, {
      window: win,
      document: doc,
      location: { href: "https://muse.ai/thread/new", origin: "https://muse.ai", pathname: "/thread/new" },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      setTimeout,
      clearTimeout,
      URL,
    });
  };

  // Part A: VM DOM bridge extraction across all banner shapes
  assert.equal(evalBannerSnap(null).hasBrowserBanner, false, "no bannerHost");
  assert.equal(
    evalBannerSnap(mkEl("div", { "data-testid": "hatch-browser-task-banner-host" }, [])).hasBrowserBanner,
    false,
    "empty bannerHost",
  );
  assert.equal(
    evalBannerSnap(makeEmptyProdWrapper()).hasBrowserBanner,
    false,
    "exact prod 3-level empty wrapper",
  );
  assert.equal(
    evalBannerSnap(
      makeEmptyProdWrapper([
        mkEl("div", { "data-testid": "hatch-browser-task-banner-motion" }, [
          mkEl("span", {}, [], "Browsing example.com"),
          mkEl("button", { "aria-label": "Stop task" }, [], "Stop"),
        ]),
      ]),
    ).hasBrowserBanner,
    true,
    "active motion banner",
  );
  assert.equal(
    evalBannerSnap(
      makeEmptyProdWrapper([
        mkEl(
          "div",
          { "data-testid": "hatch-browser-task-banner-motion", "aria-hidden": "true", inert: "" },
          [mkEl("span", {}, [], "Browsing example.com"), mkEl("button", {}, [], "Stop")],
        ),
      ]),
    ).hasBrowserBanner,
    false,
    "exiting aria-hidden + inert motion banner",
  );
  assert.equal(
    evalBannerSnap(
      makeEmptyProdWrapper([
        mkEl(
          "div",
          { "data-testid": "hatch-browser-task-banner-motion", "aria-hidden": "true", inert: "" },
          [mkEl("span", {}, [], "Old exiting banner")],
        ),
        mkEl("div", { "data-testid": "hatch-browser-task-banner-motion" }, [
          mkEl("span", {}, [], "Active banner"),
        ]),
      ]),
    ).hasBrowserBanner,
    true,
    "exiting + active motion banners together",
  );
  assert.equal(
    evalBannerSnap(
      makeEmptyProdWrapper([mkEl("button", {}, [], "Stop task")]),
    ).hasBrowserBanner,
    true,
    "fallback visible button without motion wrapper",
  );
  assert.equal(
    evalBannerSnap(
      makeEmptyProdWrapper([mkEl("span", {}, [], "Running browser task")]),
    ).hasBrowserBanner,
    true,
    "fallback visible text without motion wrapper",
  );
  assert.equal(
    evalBannerSnap(
      makeEmptyProdWrapper([mkEl("span", { "aria-hidden": "true" }, [], "Hidden text")]),
    ).hasBrowserBanner,
    false,
    "fallback aria-hidden-only text without motion wrapper",
  );
  assert.equal(
    evalBannerSnap(
      makeEmptyProdWrapper(
        [
          mkEl("div", { "data-testid": "hatch-browser-task-banner-motion" }, [
            mkEl("span", {}, [], "Should be ignored"),
          ]),
        ],
        { "aria-hidden": "true" },
      ),
    ).hasBrowserBanner,
    false,
    "host with aria-hidden=true",
  );
  assert.equal(
    evalBannerSnap(
      makeEmptyProdWrapper(
        [
          mkEl("div", { "data-testid": "hatch-browser-task-banner-motion" }, [
            mkEl("span", {}, [], "Should be ignored"),
          ]),
        ],
        { inert: "" },
      ),
    ).hasBrowserBanner,
    false,
    "host with inert",
  );

  // Part B: End-to-end ChromeCdpMuseTransport.runTurn replay using real bridgeScript
  const runBannerTurn = async (mode) => {
    const tid =
      mode === "empty_wrapper"
        ? "11111111-2222-4333-8444-555555555511"
        : "11111111-2222-4333-8444-555555555512";
    const curUrl = `https://muse.ai/thread/${tid}`;
    let bannerHost = null;
    let msgs = [];
    let emitFn = null;
    let mousePressed = false;
    let settled = false;
    let dismissedAt = 0;
    const win = {};
    const doc = {
      body: mkEl("body", {}, []),
      querySelector: (sel) =>
        sel === MUSE_DOM_SELECTORS.browserTaskBannerHost ? bannerHost : null,
      querySelectorAll: (sel) => (sel === '[data-message-item="true"]' ? msgs : []),
    };
    const makeAssistant = (id, text) =>
      mkEl(
        "div",
        {
          "data-message-item": "true",
          "data-message-role": "assistant",
          "data-message-id": id,
          "data-message-turn-id": "mt-banner",
        },
        [mkEl("div", { "data-hatch-assistant-message-body": "true" }, [mkEl("p", {}, [txt(text)])])],
      );
    const makeUser = (id, text) =>
      mkEl(
        "div",
        {
          "data-message-item": "true",
          "data-message-role": "user",
          "data-message-id": id,
        },
        [mkEl("span", {}, [], text)],
      );
    const pushSnap = () => {
      const snap = win.__kstudio_muse_snapshot?.();
      if (snap && emitFn) {
        emitFn("Runtime.bindingCalled", {
          name: "__kstudio_dom_event",
          payload: JSON.stringify(snap),
        });
      }
      return snap;
    };

    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        emitFn = emit;
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return {
              result: {
                value: {
                  url: curUrl,
                  path: `/thread/${tid}`,
                  hasLogin: false,
                  shellReady: true,
                  hasTextarea: true,
                  hasComposeBtn: false,
                  routeKey: "thread",
                  msgCount: 0,
                  hasStop: false,
                  connStatus: "",
                },
              },
            };
          }
          if (
            expr.includes("__kstudio_muse_bridge_cleanup") &&
            !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")
          ) {
            const init = vm.runInNewContext(expr, {
              window: win,
              document: doc,
              location: { href: curUrl, origin: "https://muse.ai", pathname: `/thread/${tid}` },
              MutationObserver: class {
                observe() {}
                disconnect() {}
              },
              setTimeout,
              clearTimeout,
              URL,
            });
            return { result: { value: init } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            return { result: { value: { ok: true, msgCount: 0, msgIds: [] } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            if (!mousePressed) {
              return {
                result: {
                  value: {
                    status: "pending",
                    taMissing: false,
                    msgCount: 0,
                    msgIds: [],
                    msgCountIncreased: false,
                    slotOpen: true,
                    sendEnabled: true,
                    draftMatches: true,
                    hasRect: true,
                    x: 100,
                    y: 100,
                  },
                },
              };
            }
            return {
              result: {
                value: {
                  status: "accepted",
                  taMissing: false,
                  msgCount: 1,
                  msgIds: ["u-banner"],
                  msgCountIncreased: true,
                  slotOpen: false,
                  sendEnabled: false,
                  draftMatches: false,
                  hasRect: false,
                  x: 0,
                  y: 0,
                },
              },
            };
          }
          if (expr.includes("__kstudio_muse_snapshot")) {
            return { result: { value: win.__kstudio_muse_snapshot?.() ?? null } };
          }
          return { result: { value: false } };
        }
        if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
          mousePressed = true;
          setTimeout(() => {
            if (mode === "empty_wrapper") {
              bannerHost = makeEmptyProdWrapper();
              msgs = [makeUser("u-banner", "hello"), makeAssistant("a-banner", "Done promptly")];
              pushSnap();
            } else {
              const motion = mkEl("div", { "data-testid": "hatch-browser-task-banner-motion" }, [
                mkEl("span", {}, [], "Browsing"),
                mkEl("button", {}, [], "Stop task"),
              ]);
              bannerHost = makeEmptyProdWrapper([motion]);
              msgs = [makeUser("u-banner", "hello"), makeAssistant("a-banner-1", "Working on it")];
              pushSnap();
              setTimeout(() => {
                assert.equal(settled, false, "turn must stay held while active motion banner is mounted");
                dismissedAt = Date.now();
                motion.setAttribute("aria-hidden", "true");
                motion.setAttribute("inert", "");
                pushSnap();
                setTimeout(() => {
                  msgs = [
                    makeUser("u-banner", "hello"),
                    makeAssistant("a-banner-1", "Working on it"),
                    makeAssistant("a-banner-2", "Final answer"),
                  ];
                  pushSnap();
                }, 40);
              }, 200);
            }
          }, 20);
          return {};
        }
        return {};
      },
    });

    const t = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId: `acc-banner-${mode}`,
      settleQuietMs: 40,
      bgTaskPostCooldownMs: 120,
      bgTaskDiscoveryGraceMs: 0,
      existingThreadHydrateMs: 0,
      goalActivityMaxWaitMs: 3_000,
    });
    const startedAt = Date.now();
    try {
      const res = await t.runTurn(
        { threadId: tid, prompt: "hello", signal: AbortSignal.timeout(4_500) },
        {},
      );
      settled = true;
      return { res, elapsedMs: Date.now() - startedAt, dismissedAt, settledAt: Date.now() };
    } finally {
      await t.close();
      await srv.close();
    }
  };

  // B1: Late-mounted empty 3-level wrapper does NOT stall turn
  const rEmpty = await runBannerTurn("empty_wrapper");
  assert.ok(rEmpty.elapsedMs < 1_500, `expected prompt settle, got ${rEmpty.elapsedMs}ms`);
  assert.equal(rEmpty.res.text, "Done promptly");
  assert.equal(rEmpty.res.unfinishedBgWork, false);

  // B2: Active motion banner DOES hold turn until marked aria-hidden + inert
  const rActive = await runBannerTurn("active_banner");
  assert.ok(rActive.dismissedAt > 0, "expected dismissal callback to fire");
  assert.ok(
    rActive.settledAt - rActive.dismissedAt < 1_500,
    `expected prompt settle after dismissal, got ${rActive.settledAt - rActive.dismissedAt}ms`,
  );
  assert.ok(rActive.res.text.includes("Final answer"));
  assert.equal(rActive.res.unfinishedBgWork, false);
});

test("inline approval card detection, status emission, timeout guard, and baseline filtering", async () => {
  // Capture real bridge script emitted by ChromeCdpMuseTransport
  let bridgeScript = "";
  const capSrv = await createFakeCdpServer({
    getUrl: () => "https://muse.ai/thread/new",
    onCommand: (method, params) => {
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (
          expr.includes("__kstudio_muse_bridge_cleanup") &&
          !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")
        ) {
          bridgeScript = expr;
          return { result: { value: null } };
        }
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: {
                url: "https://muse.ai/thread/new",
                path: "/thread/new",
                hasLogin: false,
                shellReady: true,
                hasTextarea: true,
                hasComposeBtn: false,
                routeKey: "draft",
                msgCount: 0,
                hasStop: false,
              },
            },
          };
        }
      }
      return { result: { value: true } };
    },
  });
  const capTransport = new ChromeCdpMuseTransport({
    cdpUrl: capSrv.cdpUrl,
    accountId: "acc-appr-cap",
    postDispatchAckTimeoutMs: 500,
  });
  try {
    await capTransport
      .runTurn({ threadId: null, prompt: "hi", signal: AbortSignal.timeout(400) }, {})
      .catch(() => {});
  } finally {
    await capTransport.close();
    await capSrv.close();
  }
  assert.ok(bridgeScript.includes("collectPendingApproval"));
  assert.ok(bridgeScript.includes("hatch-inline-approval-card"));

  const matchesSel = (el, sel) => {
    const parts = sel.split(",").map((s) => s.trim()).filter(Boolean);
    for (const s of parts) {
      if (s === "button" && el.tagName === "BUTTON") return true;
      if (s === "[inert]" && (el.hasAttribute("inert") || el.inert === true)) return true;
      if (s === "[hidden]" && (el.hasAttribute("hidden") || el.hidden === true)) return true;
      if (s === "[data-copy-exclude]" && el.hasAttribute("data-copy-exclude")) return true;
      const attrEq = s.match(/^\[([a-zA-Z0-9-]+)="([^"]*)"\]$/);
      if (attrEq && el.getAttribute(attrEq[1]) === attrEq[2]) return true;
    }
    return false;
  };
  const txt = (s) => ({ nodeType: 3, nodeValue: s, textContent: s });
  const mkEl = (tag, attrs = {}, children = [], textVal = "", innerTextVal = undefined) => {
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      childNodes: children,
      children: children.filter((c) => c.nodeType === 1),
      parentElement: null,
      hasAttribute(k) {
        return k in this.attrs;
      },
      getAttribute(k) {
        return k in this.attrs ? this.attrs[k] : null;
      },
      setAttribute(k, v) {
        this.attrs[k] = String(v);
      },
      get innerText() {
        if (innerTextVal !== undefined) return innerTextVal;
        return this.textContent;
      },
      get textContent() {
        return textVal || this.childNodes.map((c) => c.textContent ?? c.nodeValue ?? "").join("");
      },
      remove() {
        if (!this.parentElement) return;
        this.parentElement.childNodes = this.parentElement.childNodes.filter((ch) => ch !== this);
        this.parentElement.children = this.parentElement.childNodes.filter((ch) => ch.nodeType === 1);
      },
      cloneNode() {
        return mkEl(
          tag,
          { ...this.attrs },
          this.childNodes.map((c) => (c.nodeType === 3 ? txt(c.nodeValue) : c.cloneNode())),
          textVal,
          innerTextVal,
        );
      },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (matchesSel(c, sel)) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      querySelector(sel) {
        if (sel === '[data-hatch-assistant-message-body="true"]') {
          return this.querySelectorAll('[data-hatch-assistant-message-body="true"]')[0] ?? null;
        }
        return this.querySelectorAll(sel)[0] ?? null;
      },
    };
    for (let i = 0; i < node.children.length; i++) {
      node.children[i].parentElement = node;
      node.children[i].previousElementSibling = node.children[i - 1] ?? null;
      node.children[i].nextElementSibling = node.children[i + 1] ?? null;
    }
    return node;
  };

  const makeLiveInlineCard = (extraAttrs = {}) =>
    mkEl(
      "div",
      {
        "data-testid": "hatch-inline-approval-card",
        "aria-label": "Approval request for Shell command",
        ...extraAttrs,
      },
      [
        mkEl("button", {}, [], "See details"),
        mkEl("button", {}, [], "Allow once"),
        mkEl("button", {}, [], "Always allow this site"),
        mkEl("button", {}, [], "Deny"),
      ],
      "",
      'Allow Muse to share information with realx.pro.vn?\n\n"Always allow" covers realx.pro.vn and all its subdomains, not just this page.\n\nMuse muốn kiểm tra tài khoản admin trên dev.\n\nSee details\nAllow once\nAlways allow this site\nDeny',
    );

  const makeBgCard = () =>
    mkEl(
      "div",
      {
        "data-testid": "hatch-inline-approval-card",
        "data-hatch-background-approval-surface": "true",
      },
      [mkEl("button", {}, [], "Review")],
      "",
      "Background task needs approval\nReview",
    );

  const evalCards = (cards) => {
    const win = { __kstudio_dom_event: () => {} };
    const doc = {
      body: mkEl("body", {}, cards),
      querySelector: () => null,
      querySelectorAll: (sel) => (sel === MUSE_DOM_SELECTORS.inlineApprovalCard ? cards : []),
    };
    return vm.runInNewContext(bridgeScript, {
      window: win,
      document: doc,
      location: { href: "https://muse.ai/thread/new", origin: "https://muse.ai", pathname: "/thread/new" },
      MutationObserver: class {
        observe() {}
        disconnect() {}
      },
      setTimeout,
      clearTimeout,
      URL,
    });
  };

  // Part A: VM DOM bridge extraction
  assert.equal(evalCards([]).pendingApproval, null, "no approval card");
  assert.equal(
    evalCards([mkEl("div", { "data-testid": "hatch-inline-approval-card" }, [])]).pendingApproval,
    null,
    "empty approval card ignored",
  );
  assert.equal(
    evalCards([makeLiveInlineCard({ "aria-hidden": "true" })]).pendingApproval,
    null,
    "aria-hidden approval card ignored",
  );
  assert.equal(
    evalCards([makeLiveInlineCard({ inert: "" })]).pendingApproval,
    null,
    "inert approval card ignored",
  );

  const inlineSnap = evalCards([makeLiveInlineCard()]);
  assert.ok(inlineSnap.pendingApproval, "active inline card detected");
  assert.equal(inlineSnap.pendingApproval.isBackgroundSurface, false);
  assert.equal(inlineSnap.pendingApproval.ariaLabel, "Approval request for Shell command");
  assert.equal(inlineSnap.pendingApproval.title, "Allow Muse to share information with realx.pro.vn?");
  assert.deepEqual(Array.from(inlineSnap.pendingApproval.actions), [
    "Allow once",
    "Always allow this site",
    "Deny",
  ]);
  assert.match(inlineSnap.pendingApproval.key, /^in-[0-9a-f]{8}$/);
  assert.ok(
    formatMuseApprovalStatusText(inlineSnap.pendingApproval).includes(
      "Muse đang chờ duyệt trên Chrome (VNC): Allow Muse to share information with realx.pro.vn?",
    ),
  );

  const bgOnlySnap = evalCards([makeBgCard()]);
  assert.ok(bgOnlySnap.pendingApproval, "background card detected");
  assert.equal(bgOnlySnap.pendingApproval.isBackgroundSurface, true);
  assert.deepEqual(Array.from(bgOnlySnap.pendingApproval.actions), ["Review"]);
  assert.match(bgOnlySnap.pendingApproval.key, /^bg-[0-9a-f]{8}$/);

  const bothSnap = evalCards([makeBgCard(), makeLiveInlineCard()]);
  assert.equal(bothSnap.pendingApproval?.isBackgroundSurface, false, "inline card beats background card");

  // Part B1: Mid-turn inline approval card emits status + onApprovalNeeded once, blocks timeout/settle, then clears cleanly
  const tid = "11111111-2222-4333-8444-555555555521";
  const curUrl = `https://muse.ai/thread/${tid}`;
  let bridgeToken = "";
  let emitFn = null;
  let latestSnap = null;
  let mousePressed = false;
  let settled = false;
  const statuses = [];
  const approvalEvents = [];

  const mkTurnSnap = (over = {}) => ({
    bridgeToken,
    url: curUrl,
    path: `/thread/${tid}`,
    threadId: tid,
    routeKey: "thread",
    slotState: "closed",
    hasStop: false,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    statusPanelOpen: true,
    activeGoalKeys: [],
    activeGoalProgressSig: "",
    hasBrowserBanner: false,
    pendingApproval: null,
    userItems: [],
    assistantItems: [],
    ...over,
  });

  const srv = await createFakeCdpServer({
    getUrl: () => curUrl,
    onCommand: (method, params, { emit }) => {
      emitFn = emit;
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: {
                url: curUrl,
                path: `/thread/${tid}`,
                hasLogin: false,
                shellReady: true,
                hasTextarea: true,
                hasComposeBtn: false,
                routeKey: "thread",
                msgCount: 0,
                hasStop: false,
                connStatus: "",
              },
            },
          };
        }
        if (
          expr.includes("__kstudio_muse_bridge_cleanup") &&
          !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")
        ) {
          const m = expr.match(/"bridgeToken":"([^"]+)"/);
          if (m) bridgeToken = m[1];
          latestSnap = mkTurnSnap();
          return { result: { value: latestSnap } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) {
          return { result: { value: { ok: true, msgCount: 0, msgIds: [] } } };
        }
        if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
        if (expr.includes("__kstudio_check_send_accepted")) {
          if (!mousePressed) {
            return {
              result: {
                value: {
                  status: "pending",
                  taMissing: false,
                  msgCount: 0,
                  msgIds: [],
                  msgCountIncreased: false,
                  slotOpen: true,
                  sendEnabled: true,
                  draftMatches: true,
                  hasRect: true,
                  x: 100,
                  y: 100,
                },
              },
            };
          }
          return {
            result: {
              value: {
                status: "accepted",
                taMissing: false,
                msgCount: 1,
                msgIds: ["u-ap-1"],
                msgCountIncreased: true,
                slotOpen: false,
                sendEnabled: false,
                draftMatches: false,
                hasRect: false,
                x: 0,
                y: 0,
              },
            },
          };
        }
        if (expr.includes("__kstudio_muse_snapshot")) {
          return { result: { value: latestSnap } };
        }
        return { result: { value: false } };
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        mousePressed = true;
        setTimeout(() => {
          const u = makeTestUserBubble("u-ap-1", "check dev login", 0);
          latestSnap = mkTurnSnap({
            activeGoalKeys: ["dom-stop-task:0"],
            pendingApproval: inlineSnap.pendingApproval,
            userItems: [u],
            assistantItems: [
              { id: "a-ap-1", turnId: "mt-ap", busy: false, streaming: false, domIndex: 1, markdown: "Checking login", imageSrcs: [] },
            ],
          });
          emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
          // Repeat identical snapshot to verify no duplicate callback spam
          setTimeout(() => {
            emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
          }, 40);
          // Wait past goalActivityMaxWaitMs (180ms): must NOT timeout or settle early
          setTimeout(() => {
            assert.equal(settled, false, "turn must stay held while approval card is active");
            // Dismiss card and clear goal
            latestSnap = mkTurnSnap({
              activeGoalKeys: [],
              pendingApproval: null,
              userItems: [u],
              assistantItems: [
                { id: "a-ap-1", turnId: "mt-ap", busy: false, streaming: false, domIndex: 1, markdown: "Checking login", imageSrcs: [] },
              ],
            });
            emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            setTimeout(() => {
              latestSnap = mkTurnSnap({
                activeGoalKeys: [],
                pendingApproval: null,
                userItems: [u],
                assistantItems: [
                  { id: "a-ap-1", turnId: "mt-ap", busy: false, streaming: false, domIndex: 1, markdown: "Checking login", imageSrcs: [] },
                  { id: "a-ap-2", turnId: "mt-ap", busy: false, streaming: false, domIndex: 2, markdown: "Approved and verified", imageSrcs: [] },
                ],
              });
              emitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(latestSnap) });
            }, 35);
          }, 260);
        }, 20);
        return {};
      }
      return {};
    },
  });

  const t1 = new ChromeCdpMuseTransport({
    cdpUrl: srv.cdpUrl,
    accountId: "acc-appr-e2e",
    settleQuietMs: 40,
    bgTaskPostCooldownMs: 120,
    bgTaskDiscoveryGraceMs: 0,
    existingThreadHydrateMs: 0,
    goalActivityMaxWaitMs: 180,
  });
  try {
    const res = await t1.runTurn(
      { threadId: tid, prompt: "check dev login", signal: AbortSignal.timeout(4_500) },
      {
        onStatus: (text, meta) => statuses.push({ text, meta }),
        onApprovalNeeded: (info) => approvalEvents.push(info),
      },
    );
    settled = true;
    assert.ok(res.text.includes("Approved and verified"));
    assert.equal(res.unfinishedBgWork, false);
    assert.equal(approvalEvents.length, 2, "expected single approval open + single clear");
    assert.equal(approvalEvents[0]?.key, inlineSnap.pendingApproval.key);
    assert.equal(approvalEvents[1], null);
    const apprStatuses = statuses.filter((s) => s.meta?.kind === "approval_needed");
    assert.equal(apprStatuses.length, 1);
    assert.equal(apprStatuses[0].meta?.approvalKey, inlineSnap.pendingApproval.key);
    assert.match(apprStatuses[0].text, /Muse đang chờ duyệt trên Chrome \(VNC\)/);
    assert.deepEqual(statuses[statuses.length - 1], { text: "", meta: { kind: "info" } });
  } finally {
    await t1.close();
    await srv.close();
  }

  // Part B2: Pre-existing baseline background approval card is ignored
  let bgBridgeToken = "";
  let bgEmitFn = null;
  let bgLatestSnap = null;
  let bgMousePressed = false;
  const bgStatuses = [];
  const bgApprovals = [];
  const bgTid = "11111111-2222-4333-8444-555555555522";
  const bgUrl = `https://muse.ai/thread/${bgTid}`;
  const mkBgSnap = (over = {}) => ({
    bridgeToken: bgBridgeToken,
    url: bgUrl,
    path: `/thread/${bgTid}`,
    threadId: bgTid,
    routeKey: "thread",
    slotState: "closed",
    hasStop: false,
    hasLogin: false,
    connStatus: "",
    unreadCount: 0,
    statusPanelOpen: true,
    activeGoalKeys: [],
    activeGoalProgressSig: "",
    hasBrowserBanner: false,
    pendingApproval: bgOnlySnap.pendingApproval,
    userItems: [],
    assistantItems: [],
    ...over,
  });

  const bgSrv = await createFakeCdpServer({
    getUrl: () => bgUrl,
    onCommand: (method, params, { emit }) => {
      bgEmitFn = emit;
      if (method === "Runtime.evaluate") {
        const expr = params.expression || "";
        if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
          return {
            result: {
              value: {
                url: bgUrl,
                path: `/thread/${bgTid}`,
                hasLogin: false,
                shellReady: true,
                hasTextarea: true,
                hasComposeBtn: false,
                routeKey: "thread",
                msgCount: 0,
                hasStop: false,
                connStatus: "",
              },
            },
          };
        }
        if (
          expr.includes("__kstudio_muse_bridge_cleanup") &&
          !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")
        ) {
          const m = expr.match(/"bridgeToken":"([^"]+)"/);
          if (m) bgBridgeToken = m[1];
          bgLatestSnap = mkBgSnap();
          return { result: { value: bgLatestSnap } };
        }
        if (expr.includes("HTMLTextAreaElement.prototype")) {
          return { result: { value: { ok: true, msgCount: 0, msgIds: [] } } };
        }
        if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
        if (expr.includes("__kstudio_check_send_accepted")) {
          if (!bgMousePressed) {
            return {
              result: {
                value: {
                  status: "pending",
                  taMissing: false,
                  msgCount: 0,
                  msgIds: [],
                  msgCountIncreased: false,
                  slotOpen: true,
                  sendEnabled: true,
                  draftMatches: true,
                  hasRect: true,
                  x: 100,
                  y: 100,
                },
              },
            };
          }
          return {
            result: {
              value: {
                status: "accepted",
                taMissing: false,
                msgCount: 1,
                msgIds: ["u-bg-1"],
                msgCountIncreased: true,
                slotOpen: false,
                sendEnabled: false,
                draftMatches: false,
                hasRect: false,
                x: 0,
                y: 0,
              },
            },
          };
        }
        if (expr.includes("__kstudio_muse_snapshot")) {
          return { result: { value: bgLatestSnap } };
        }
        return { result: { value: false } };
      }
      if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
        bgMousePressed = true;
        setTimeout(() => {
          const u = makeTestUserBubble("u-bg-1", "quick question", 0);
          bgLatestSnap = mkBgSnap({
            userItems: [u],
            assistantItems: [
              { id: "a-bg-1", turnId: "mt-bg", busy: false, streaming: false, domIndex: 1, markdown: "Quick answer", imageSrcs: [] },
            ],
          });
          bgEmitFn("Runtime.bindingCalled", { name: "__kstudio_dom_event", payload: JSON.stringify(bgLatestSnap) });
        }, 20);
        return {};
      }
      return {};
    },
  });

  const t2 = new ChromeCdpMuseTransport({
    cdpUrl: bgSrv.cdpUrl,
    accountId: "acc-appr-bg",
    settleQuietMs: 40,
    bgTaskDiscoveryGraceMs: 0,
    existingThreadHydrateMs: 0,
    goalActivityMaxWaitMs: 2_000,
  });
  try {
    const r = await t2.runTurn(
      { threadId: bgTid, prompt: "quick question", signal: AbortSignal.timeout(3_000) },
      {
        onStatus: (text, meta) => bgStatuses.push({ text, meta }),
        onApprovalNeeded: (info) => bgApprovals.push(info),
      },
    );
    assert.equal(r.text, "Quick answer");
    assert.equal(r.unfinishedBgWork, false);
    assert.equal(bgApprovals.length, 0);
    assert.equal(bgStatuses.filter((s) => s.meta?.kind === "approval_needed").length, 0);
  } finally {
    await t2.close();
    await bgSrv.close();
  }
});

test("MCP activity refreshes bgTask/goal stall timers and idleGoalFallback without disabling genuine stall timeout", async () => {
  async function runScenario({
    tid,
    accountId,
    userId,
    prompt,
    transportOpts,
    initialMcpState,
    onDispatched,
    runAssert,
  }) {
    const curUrl = `https://muse.ai/thread/${tid}`;
    let bridgeToken = "";
    let emitFn = null;
    let latestSnap = null;
    let mousePressed = false;
    let mcpState = { ...initialMcpState };
    const timers = [];
    const schedule = (ms, fn) => {
      const id = setTimeout(fn, ms);
      timers.push(id);
      return id;
    };

    const mkTurnSnap = (over = {}) => ({
      bridgeToken,
      url: curUrl,
      path: `/thread/${tid}`,
      threadId: tid,
      routeKey: "thread",
      slotState: "closed",
      hasStop: false,
      hasLogin: false,
      connStatus: "",
      unreadCount: 0,
      statusPanelOpen: true,
      activeGoalKeys: [],
      activeGoalProgressSig: "",
      hasBrowserBanner: false,
      pendingApproval: null,
      userItems: [],
      assistantItems: [],
      ...over,
    });

    const emitSnap = (over = {}) => {
      latestSnap = mkTurnSnap(over);
      emitFn?.("Runtime.bindingCalled", {
        name: "__kstudio_dom_event",
        payload: JSON.stringify(latestSnap),
      });
    };

    const srv = await createFakeCdpServer({
      getUrl: () => curUrl,
      onCommand: (method, params, { emit }) => {
        emitFn = emit;
        if (method === "Runtime.evaluate") {
          const expr = params.expression || "";
          if (expr.includes("shellReady") && expr.includes("hasComposeBtn")) {
            return {
              result: {
                value: {
                  url: curUrl,
                  path: `/thread/${tid}`,
                  hasLogin: false,
                  shellReady: true,
                  hasTextarea: true,
                  hasComposeBtn: false,
                  routeKey: "thread",
                  msgCount: 0,
                  hasStop: false,
                  connStatus: "",
                },
              },
            };
          }
          if (
            expr.includes("__kstudio_muse_bridge_cleanup") &&
            !expr.includes("if (typeof window.__kstudio_muse_bridge_cleanup === 'function')")
          ) {
            const m = expr.match(/"bridgeToken":"([^"]+)"/);
            if (m) bridgeToken = m[1];
            latestSnap = mkTurnSnap();
            return { result: { value: latestSnap } };
          }
          if (expr.includes("HTMLTextAreaElement.prototype")) {
            return { result: { value: { ok: true, msgCount: 0, msgIds: [] } } };
          }
          if (expr.includes("__kstudio_wait_send_ready")) return { result: { value: true } };
          if (expr.includes("__kstudio_check_send_accepted")) {
            if (!mousePressed) {
              return {
                result: {
                  value: {
                    status: "pending",
                    taMissing: false,
                    msgCount: 0,
                    msgIds: [],
                    msgCountIncreased: false,
                    slotOpen: true,
                    sendEnabled: true,
                    draftMatches: true,
                    hasRect: true,
                    x: 100,
                    y: 100,
                  },
                },
              };
            }
            return {
              result: {
                value: {
                  status: "accepted",
                  taMissing: false,
                  msgCount: 1,
                  msgIds: [userId],
                  msgCountIncreased: true,
                  slotOpen: false,
                  sendEnabled: false,
                  draftMatches: false,
                  hasRect: false,
                  x: 0,
                  y: 0,
                },
              },
            };
          }
          if (expr.includes("__kstudio_muse_snapshot")) {
            return { result: { value: latestSnap } };
          }
          return { result: { value: false } };
        }
        if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
          mousePressed = true;
          const u = makeTestUserBubble(userId, prompt, 0);
          schedule(15, () => {
            onDispatched({
              u,
              emitSnap,
              schedule,
              setMcpState: (next) => {
                mcpState = { ...next };
              },
            });
          });
          return {};
        }
        return {};
      },
    });

    const transport = new ChromeCdpMuseTransport({
      cdpUrl: srv.cdpUrl,
      accountId,
      existingThreadHydrateMs: 0,
      bgTaskDiscoveryGraceMs: 0,
      bgTaskPostCooldownMs: 30,
      settleQuietMs: 30,
      mcpPostToolCooldownMs: 30,
      ...transportOpts,
    });
    try {
      await runAssert(() =>
        transport.runTurn(
          { threadId: tid, prompt, signal: AbortSignal.timeout(4_000) },
          { getMcpActivity: () => mcpState },
        ),
      );
    } finally {
      for (const id of timers) clearTimeout(id);
      await transport.close();
      await srv.close();
    }
  }

  // 1. Exact Turn #3 replay: goalActivityMaxWaitMs must not fire right after a long MCP tool returns
  await runScenario({
    tid: "11111111-2222-4333-8444-555555555531",
    accountId: "acc-mcp-goal",
    userId: "u-mcp-1",
    prompt: "run long tool",
    transportOpts: { goalActivityMaxWaitMs: 180 },
    initialMcpState: { inFlight: 1, lastFinishedAt: 0 },
    onDispatched: ({ u, emitSnap, schedule, setMcpState }) => {
      const frozenSnap = {
        activeGoalKeys: ["dom-stop-task:0"],
        userItems: [u],
        assistantItems: [],
      };
      emitSnap(frozenSnap);
      schedule(235, () => {
        setMcpState({ inFlight: 0, lastFinishedAt: Date.now() });
      });
      schedule(250, () => {
        emitSnap(frozenSnap);
      });
      schedule(315, () => {
        emitSnap({
          activeGoalKeys: [],
          userItems: [u],
          assistantItems: [
            {
              id: "a-mcp-1",
              turnId: "mt-mcp-1",
              busy: false,
              streaming: false,
              domIndex: 1,
              markdown: "Done after long tool",
              imageSrcs: [],
            },
          ],
        });
      });
      schedule(360, () => {
        emitSnap({
          activeGoalKeys: [],
          userItems: [u],
          assistantItems: [
            {
              id: "a-mcp-1",
              turnId: "mt-mcp-1",
              busy: false,
              streaming: false,
              domIndex: 1,
              markdown: "Done after long tool",
              imageSrcs: [],
            },
          ],
        });
      });
    },
    runAssert: async (run) => {
      const res = await run();
      assert.equal(res.text, "Done after long tool");
      assert.equal(res.unfinishedBgWork, false);
    },
  });

  // 2. Fast MCP call between snapshots (inFlight never observed > 0) refreshes timer, then genuine stall times out
  let mcpFinishedAt = 0;
  await runScenario({
    tid: "11111111-2222-4333-8444-555555555532",
    accountId: "acc-mcp-fast",
    userId: "u-mcp-2",
    prompt: "fast tool then stall",
    transportOpts: { goalActivityMaxWaitMs: 180 },
    initialMcpState: { inFlight: 0, lastFinishedAt: 0 },
    onDispatched: ({ u, emitSnap, schedule, setMcpState }) => {
      const frozenSnap = {
        activeGoalKeys: ["dom-stop-task:0"],
        userItems: [u],
        assistantItems: [],
      };
      emitSnap(frozenSnap);
      schedule(95, () => {
        mcpFinishedAt = Date.now();
        setMcpState({ inFlight: 0, lastFinishedAt: mcpFinishedAt });
      });
      schedule(205, () => {
        emitSnap(frozenSnap);
      });
      schedule(325, () => {
        emitSnap(frozenSnap);
      });
    },
    runAssert: async (run) => {
      await assert.rejects(run, /Tác vụ nền của Muse chạy quá lâu không phản hồi/);
      assert.ok(mcpFinishedAt > 0);
      assert.ok(
        Date.now() - mcpFinishedAt >= 160,
        `expected timeout only after post-MCP silence, got ${Date.now() - mcpFinishedAt}ms`,
      );
    },
  });

  // 3. Sibling bgTaskMaxWaitMs must not fire right after a long MCP tool returns
  await runScenario({
    tid: "11111111-2222-4333-8444-555555555533",
    accountId: "acc-mcp-bg",
    userId: "u-mcp-3",
    prompt: "bg task with mcp",
    transportOpts: { bgTaskMaxWaitMs: 180, bgTaskPostCooldownMs: 30 },
    initialMcpState: { inFlight: 1, lastFinishedAt: 0 },
    onDispatched: ({ u, emitSnap, schedule, setMcpState }) => {
      const frozenSnap = {
        userItems: [u],
        assistantItems: [
          {
            id: "browser-task:mcp",
            turnId: "mt-bg-mcp",
            busy: true,
            streaming: false,
            isBgTask: true,
            bgTaskState: "working",
            domIndex: 1,
            markdown: "",
            imageSrcs: [],
          },
        ],
      };
      emitSnap(frozenSnap);
      schedule(235, () => {
        setMcpState({ inFlight: 0, lastFinishedAt: Date.now() });
      });
      schedule(250, () => {
        emitSnap(frozenSnap);
      });
      schedule(315, () => {
        emitSnap({
          userItems: [u],
          assistantItems: [
            {
              id: "browser-task:mcp",
              turnId: "mt-bg-mcp",
              busy: false,
              streaming: false,
              isBgTask: true,
              bgTaskState: "terminal",
              domIndex: 1,
              markdown: "",
              imageSrcs: [],
            },
            {
              id: "a-bg-mcp",
              turnId: "mt-bg-mcp",
              busy: false,
              streaming: false,
              domIndex: 2,
              markdown: "Bg task finished after MCP",
              imageSrcs: [],
            },
          ],
        });
      });
      schedule(365, () => {
        emitSnap({
          userItems: [u],
          assistantItems: [
            {
              id: "browser-task:mcp",
              turnId: "mt-bg-mcp",
              busy: false,
              streaming: false,
              isBgTask: true,
              bgTaskState: "terminal",
              domIndex: 1,
              markdown: "",
              imageSrcs: [],
            },
            {
              id: "a-bg-mcp",
              turnId: "mt-bg-mcp",
              busy: false,
              streaming: false,
              domIndex: 2,
              markdown: "Bg task finished after MCP",
              imageSrcs: [],
            },
          ],
        });
      });
    },
    runAssert: async (run) => {
      const res = await run();
      assert.equal(res.text, "Bg task finished after MCP");
    },
  });

  // 4. Sibling idleGoalFallback must not settle early right after a long MCP tool returns
  await runScenario({
    tid: "11111111-2222-4333-8444-555555555534",
    accountId: "acc-mcp-idle-fallback",
    userId: "u-mcp-4",
    prompt: "interim then long mcp",
    transportOpts: { goalActivityMaxWaitMs: 180, settleQuietMs: 30, mcpPostToolCooldownMs: 30 },
    initialMcpState: { inFlight: 1, lastFinishedAt: 0 },
    onDispatched: ({ u, emitSnap, schedule, setMcpState }) => {
      const interimBubble = {
        id: "a-int-1",
        turnId: "mt-idle-mcp",
        busy: false,
        streaming: false,
        domIndex: 1,
        markdown: "Đang chạy...",
        imageSrcs: [],
      };
      const frozenSnap = {
        activeGoalKeys: ["dom-stop-task:0"],
        userItems: [u],
        assistantItems: [interimBubble],
      };
      emitSnap(frozenSnap);
      schedule(225, () => {
        setMcpState({ inFlight: 0, lastFinishedAt: Date.now() });
      });
      schedule(270, () => {
        emitSnap(frozenSnap);
      });
      const finalSnap = {
        activeGoalKeys: [],
        userItems: [u],
        assistantItems: [
          interimBubble,
          {
            id: "a-int-2",
            turnId: "mt-idle-mcp",
            busy: false,
            streaming: false,
            domIndex: 2,
            markdown: "Xong hẳn rồi",
            imageSrcs: [],
          },
        ],
      };
      schedule(325, () => {
        emitSnap(finalSnap);
      });
      schedule(370, () => {
        emitSnap(finalSnap);
      });
    },
    runAssert: async (run) => {
      const res = await run();
      assert.equal(res.unfinishedBgWork, false);
      assert.ok(res.text.includes("Xong hẳn rồi"), `unexpected final text: ${res.text}`);
    },
  });
});



