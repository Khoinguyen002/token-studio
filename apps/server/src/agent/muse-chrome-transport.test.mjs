import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
} from "../../dist/agent/muse-chrome-transport.js";
import { MuseService, MuseThreadNotFoundError } from "../../dist/agent/muse.js";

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
            lastEmit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify(
                makeSnap({
                  slotState: "open",
                  hasStop: true,
                  userItems: [{ id: "u-1", busy: true }],
                }),
              ),
            });
          }, 20);
          // Transient 120ms "closed" slot gap right when /thread/new promotes to /thread/<UUID>
          setTimeout(() => {
            curPath = `/thread/${threadUuid}`;
            curUrl = `https://muse.ai/thread/${threadUuid}`;
            curRouteKey = "thread";
            lastEmit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify(
                makeSnap({
                  slotState: "closed",
                  hasStop: false,
                  userItems: [{ id: "u-1", busy: false }],
                }),
              ),
            });
          }, 60);
          // Bubble 1 streaming
          setTimeout(() => {
            lastEmit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify(
                makeSnap({
                  slotState: "open",
                  hasStop: true,
                  userItems: [{ id: "u-1", busy: false }],
                  assistantItems: [
                    { id: "a-1", turnId: "t-1", busy: true, streaming: true, markdown: "Đang check **repo", imageSrcs: [] },
                  ],
                }),
              ),
            });
          }, 120);
          // Bubble 1 pauses during MCP call (even with Stop briefly false, inFlight=1 prevents settle!)
          setTimeout(() => {
            mcpState = { inFlight: 1, lastFinishedAt: 0 };
            lastEmit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify(
                makeSnap({
                  slotState: "closed",
                  hasStop: false,
                  userItems: [{ id: "u-1", busy: false }],
                  assistantItems: [
                    { id: "a-1", turnId: "t-1", busy: false, streaming: false, markdown: "Đang check **repo**", imageSrcs: [] },
                  ],
                }),
              ),
            });
          }, 180);
          // MCP finishes, foreign user msg injected, then bubble 2 + image arrives
          setTimeout(() => {
            mcpState = { inFlight: 0, lastFinishedAt: Date.now() };
            lastEmit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify(
                makeSnap({
                  slotState: "open",
                  hasStop: true,
                  userItems: [
                    { id: "u-1", busy: false },
                    { id: "u-foreign", busy: false },
                  ],
                  assistantItems: [
                    { id: "a-1", turnId: "t-1", busy: false, streaming: false, markdown: "Đang check **repo**", imageSrcs: [] },
                    { id: "a-2", turnId: "t-1", busy: false, streaming: false, markdown: "Xong rồi!", imageSrcs: [imgUrl] },
                  ],
                }),
              ),
            });
          }, 340);
          // Final settled state
          setTimeout(() => {
            lastEmit("Runtime.bindingCalled", {
              name: "__kstudio_dom_event",
              payload: JSON.stringify(
                makeSnap({
                  slotState: "closed",
                  hasStop: false,
                  userItems: [
                    { id: "u-1", busy: false },
                    { id: "u-foreign", busy: false },
                  ],
                  assistantItems: [
                    { id: "a-1", turnId: "t-1", busy: false, streaming: false, markdown: "Đang check **repo**", imageSrcs: [] },
                    { id: "a-2", turnId: "t-1", busy: false, streaming: false, markdown: "Xong rồi!", imageSrcs: [imgUrl] },
                  ],
                }),
              ),
            });
          }, 420);
          return { result: { value: true } };
        }
        if (expr.includes("fetch(src")) {
          return { result: { value: { ok: true, mime: "image/png", b64: fakePngB64, bytes: 8 } } };
        }
        if (expr.includes("__kstudio_muse_snapshot")) {
          return { result: { value: makeSnap() } };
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
    assert.equal(ackEvents.length, 1);
    assert.equal(ackEvents[0].messageId, "u-1");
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

    // Quota returns clean unsupported message without cookie
    const quotaA = await service.getQuota(true, accA);
    assert.equal(quotaA.ok, false);
    assert.match(quotaA.error ?? "", /Chrome GUI/i);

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

    // L2: missing onSessionTitle returns error
    turnHook = async () => {
      const noCb = await (
        await mcpCall(tok, {
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "studio_set_title", arguments: { title: "NoCb" } },
        })
      ).json();
      assert.equal(noCb.result.isError, true);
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
