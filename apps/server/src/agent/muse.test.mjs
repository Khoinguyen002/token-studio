import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Hono } from "hono";
import {
  assertPromptNoSecrets,
  computeRedactedLineSet,
  containsRedactedMarker,
  isBlockedMuseNodePath,
  isBlockedMusePath,
  redactMuseText,
  StreamingRedactor,
  stripBlockedGitDiffSections,
} from "../../dist/agent/muse-guard.js";
import { appendTurnWidgetBlock, StudioEventSchema } from "@studio/protocol";
import { sanitizeMuseWidget, MUSE_CONTEXT_TOOL_NAMES, MUSE_READ_ONLY_TOOL_NAMES, MUSE_SKILL_TOOL_NAMES, MUSE_SUBAGENT_TOOL_NAMES, MUSE_TOOL_NAMES, MuseService, MuseTitleTagExtractor, PythonMuseWorkerTransport } from "../../dist/agent/muse.js";
import {
  buildMuseSandboxDockerCommand,
  formatMuseSandboxOutput,
  validateMuseSandboxArgs,
} from "../../dist/agent/muse-sandbox.js";

const HOST = "agent.dounus.id.vn";
const INITIAL_TOKEN = "muse_mcp_test_token_0123456789abcdef";

function createTestHarness(opts = {}) {
  const events = [];
  const fsCalls = [];
  const execCalls = [];
  const files = new Map(
    Object.entries(
      opts.files ?? {
        "demo/README.md": "# SkyFi Widget\nToken refresh guide.\nOTP verification flow.\nPassword reset instructions.\n",
        "demo/src/app.ts": [
          'const greeting = "hello";',
          'const API_KEY = "real_secret_123456789";',
          "export const x = 1;",
          "const pem = `-----BEGIN PRIVATE KEY-----",
          "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw",
          "-----END PRIVATE KEY-----`;",
          "",
        ].join("\n"),
        "demo/package.json": '{"name":"demo"}\n',
        "demo/.env": "SECRET=super_hidden_env\n",
      },
    ),
  );
  const liveSecrets = opts.liveSecrets ?? [{ value: "live_hub_secret_987654", mask: "[REDACTED]" }];

  let turnHook = null;
  const transport = {
    connected: true,
    isConnected() {
      return this.connected;
    },
    async reload() {
      this.connected = false;
    },
    async test() {
      return { ok: true, vmIdPrefix: "bb2dbd89", latencyMs: 120, error: null };
    },
    async runTurn(req, cb) {
      cb.onThread?.(req.threadId || "thread-muse-1");
      if (turnHook) return turnHook(req, cb);
      cb.onDelta?.("Xin chào từ Muse!");
      return { threadId: req.threadId || "thread-muse-1", text: "Xin chào từ Muse!" };
    },
    close() {
      this.connected = false;
    },
  };

  const sf = {
    async fsRequest(_node, req) {
      fsCalls.push(req);
      if (req.op === "tree") {
        return {
          id: "1",
          ok: true,
          entries: [...files.keys()].map((p) => ({
            name: p.split("/").pop(),
            path: p,
            type: "file",
            size: Buffer.byteLength(files.get(p) ?? ""),
            mtime_ms: Date.now(),
          })),
        };
      }
      if (req.op === "list") {
        if (req.path === "demo/nonempty") {
          return { id: "1", ok: true, entries: [{ name: "a.txt", path: "demo/nonempty/a.txt", type: "file", size: 1, mtime_ms: 1 }] };
        }
        if (req.path === "demo/emptydir") {
          return { id: "1", ok: true, entries: [] };
        }
        if (files.has(req.path)) {
          return { id: "1", ok: false, error: "ENOTDIR: not a directory" };
        }
        return {
          id: "1",
          ok: true,
          entries: [...files.keys()].map((p) => ({
            name: p.split("/").pop(),
            path: p,
            type: "file",
            size: Buffer.byteLength(files.get(p) ?? ""),
            mtime_ms: Date.now(),
          })),
        };
      }
      if (req.op === "glob") {
        return { id: "1", ok: true, matches: [...files.keys()] };
      }
      if (req.op === "grep") {
        const grep = [];
        for (const [p, content] of files.entries()) {
          content.split("\n").forEach((line, idx) => {
            if (line.includes(req.pattern)) grep.push({ path: p, line: idx + 1, text: line });
          });
        }
        return { id: "1", ok: true, grep };
      }
      if (req.op === "read") {
        if (!files.has(req.path)) return { id: "1", ok: false, error: "ENOENT: file not found" };
        const buf = Buffer.from(files.get(req.path), "utf8");
        return { id: "1", ok: true, content_b64: buf.toString("base64") };
      }
      if (req.op === "edit") {
        const cur = files.get(req.path);
        if (cur === undefined) return { id: "1", ok: false, error: "ENOENT" };
        const curHash = createHash("sha256").update(cur).digest("hex");
        if (req.expected_hash && req.expected_hash !== curHash) {
          return { id: "1", ok: false, error: "hash mismatch" };
        }
        let next = cur;
        let replacements = 0;
        for (const op of req.edits ?? []) {
          next = next.replace(op.old_string, op.new_string);
          replacements += 1;
        }
        files.set(req.path, next);
        return { id: "1", ok: true, replacements, sha256: createHash("sha256").update(next).digest("hex") };
      }
      if (req.op === "write") {
        const text = Buffer.from(req.content_b64 ?? "", "base64").toString("utf8");
        files.set(req.path, text);
        return { id: "1", ok: true, sha256: createHash("sha256").update(text).digest("hex") };
      }
      if (req.op === "mkdir") return { id: "1", ok: true };
      if (req.op === "delete") {
        files.delete(req.path);
        return { id: "1", ok: true };
      }
      return { id: "1", ok: false, error: "unsupported" };
    },
    async getNode() {
      return { id: "n", os: "linux", platform: "linux/amd64" };
    },
    async exec(_node, command) {
      execCalls.push(command);
      if (command.includes("rev-parse --show-prefix")) {
        return { exitCode: 0, output: "apps/demo/\n" };
      }
      if (command.includes("status --porcelain")) {
        return {
          exitCode: 0,
          output: "## main\n M apps/demo/src/app.ts\n?? apps/demo/.env\n M apps/other/secret.ts\n",
        };
      }
      if (command.includes("diff --name-only")) {
        return {
          exitCode: 0,
          output: "apps/demo/.env\napps/demo/src/app.ts\napps/other/outside.ts\n",
        };
      }
      if (command.includes("diff --no-ext-diff --no-textconv")) {
        // Ensure .env and outside.ts are NOT in command pathspec!
        assert.doesNotMatch(command, /\.env|outside\.ts/);
        return {
          exitCode: 0,
          output: [
            "diff --git a/apps/demo/src/app.ts b/apps/demo/src/app.ts",
            "--- a/apps/demo/src/app.ts",
            "+++ b/apps/demo/src/app.ts",
            '+const API_KEY = "real_secret_123456789";',
            '+const ok = "visible";',
            "",
          ].join("\n"),
        };
      }
      if (command.includes("log --topo-order")) {
        return {
          exitCode: 0,
          output: "abc1234\x1f\x1fabc1234\x1fdev <dev@example.com>\x1f1700000000\x1fchore: rotate sk-proj-1234567890abcdefghij\x1fHEAD\n",
        };
      }
      return { exitCode: 1, output: "" };
    },
  };

  const redactContext = { getExactSecrets: () => liveSecrets };
  const service = new MuseService({
    sf,
    transport,
    token: opts.token ?? INITIAL_TOKEN,
    authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "http://u:pass1234@1.2.3.4:8080", nodeId: "abcd1234" },
    allowedHostSet: new Set([HOST]),
    redactContext,
  });

  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));

  const mcpCall = async (body, { token = INITIAL_TOKEN, host = HOST, origin } = {}) => {
    const headers = { host, "content-type": "application/json" };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (origin) headers.origin = origin;
    return app.request("/muse-mcp", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
  };

  const setTurnHook = (fn) => {
    turnHook = fn;
  };

  const runTurn = (overrides = {}) =>
    service.runTurn({
      sessionId: "s1",
      turnId: "t1",
      node: "n",
      base: "demo",
      projectName: "demo",
      prompt: "check xem đây là source gì",
      sf,
      emit: (e) => events.push(e),
      signal: AbortSignal.timeout(5000),
      writable: true,
      ...overrides,
    });

  return { service, app, events, fsCalls, execCalls, files, mcpCall, runTurn, setTurnHook };
}


test("turn_widget schema, immutable append and replay", () => {
  const widget = { kind: "card", id: "demo", title: "Demo" };
  StudioEventSchema.parse({ type: "turn_widget", turnId: "t", sessionId: "s", widget });
  const blocks = [{ type: "text", text: "ok" }, { type: "thinking", text: "..." }];
  const next = appendTurnWidgetBlock(blocks, widget, 42);
  assert.equal(next[0], blocks[0]);
  assert.equal(blocks[1].finishedAt, undefined);
  assert.equal(next[1].finishedAt, 42);
  assert.deepEqual(next[2], { id: "widget:demo", type: "widget", widget, createdAt: 42 });
  assert.equal(appendTurnWidgetBlock(next, widget), next);
});

test("sanitizeMuseWidget cleans nested fields, links and option limits", () => {
  const secret = "sk-proj-1234567890abcdefghij";
  const card = { kind: "card", id: "a", title: " Demo [[hatch_widget:x]] ", status: secret };
  for (const url of ["javascript:x", "file:///a", "data:,x", "sandbox://x", "bad"]) {
    const clean = sanitizeMuseWidget({ ...card, url });
    assert.equal(clean.title, "Demo");
    assert.equal(clean.url, undefined);
    assert.ok(!JSON.stringify(clean).includes(secret));
  }
  assert.equal(sanitizeMuseWidget({ ...card, title: "[hatch_widget:x]" }), null);
  assert.equal(sanitizeMuseWidget({ ...card, url: "https://example.org" }).url, "https://example.org");
  const options = [{ label: " " }, ...Array(15).fill({ label: secret, prompt: " Next [hatch_widget:y]" })];
  const clean = sanitizeMuseWidget({ kind: "options", id: "b", options, prompt: secret });
  assert.equal(clean.options.length, 12);
  assert.equal(clean.options[0].prompt, "Next");
  assert.ok(!JSON.stringify(clean).includes(secret));
});

test("Muse caps widgets and discards them on abort", async () => {
  for (const abort of [false, true]) {
    const { events, setTurnHook, runTurn } = createTestHarness();
    const controller = new AbortController();
    setTurnHook(async (_req, cb) => {
      for (let i = 0; i < 15; i++) cb.onWidget({ id: String(i), kind: "card", title: "Demo" });
      assert.equal(events.some(e => e.type === "turn_widget"), false);
      if (abort) controller.abort();
      return { threadId: "t", text: "" };
    });
    await runTurn({ signal: controller.signal });
    assert.equal(events.filter(e => e.type === "turn_widget").length, abort ? 0 : 12);
  }
});

test("muse-guard: §4 paths, marker fix, multiline PEM/YAML, StreamingRedactor, fail-closed diff", () => {
  for (const blocked of [
    ".env",
    ".env.local",
    "config.json",
    "muse-auth.json",
    "codex-home/auth.json",
    "agy-home/token",
    "studio.db",
    "studio.db-wal",
    "id_rsa",
    "certs/server.pem",
    ".git/config",
    "node_modules/a.js",
  ]) {
    assert.equal(isBlockedMusePath(blocked), true, `expected blocked: ${blocked}`);
  }
  for (const allowed of [".env.example", "README.md", "src/auth.ts", "package.json", "src/config.ts"]) {
    assert.equal(isBlockedMusePath(allowed), false, `expected allowed: ${allowed}`);
  }

  assert.equal(containsRedactedMarker("[REDACTED_PRIVATE_KEY]"), true);
  assert.equal(containsRedactedMarker("[REDACTED_MUSE_MCP_TOKEN]"), true);
  assert.equal(containsRedactedMarker("normal text"), false);

  const readme = "# Docs\nToken refresh.\nOTP flow.\nPassword reset.\nconst token = req.header('authorization');\n";
  assert.equal(redactMuseText(readme).redactedCount, 0);

  // Single-line PEM marker in grep snippet
  assert.match(redactMuseText("-----BEGIN RSA PRIVATE KEY-----").text, /\[REDACTED_PRIVATE_KEY\]/);

  // Multiline YAML block scalar + exact line tracking
  const yaml = "service: api\nprivate_key: |\n  line_one_secret\n  line_two_secret\npublic: ok\n";
  const yamlRedacted = redactMuseText(yaml);
  assert.ok(yamlRedacted.redactedCount >= 1);
  assert.doesNotMatch(yamlRedacted.text, /line_one_secret|line_two_secret/);
  assert.match(yamlRedacted.text, /public: ok/);

  const spanLines = computeRedactedLineSet("a\n-----BEGIN PRIVATE KEY-----\nsecret_mid\n-----END PRIVATE KEY-----\nb\n");
  assert.ok(spanLines.has(2) && spanLines.has(3) && spanLines.has(4));
  assert.ok(!spanLines.has(1) && !spanLines.has(5));

  // StreamingRedactor catches token split across 2 deltas!
  const sr = new StreamingRedactor();
  const c1 = sr.push("Key is sk-proj-12345");
  const c2 = sr.push("67890abcdefghij\nDone.");
  const c3 = sr.finish();
  const combined = c1 + c2 + c3;
  assert.doesNotMatch(combined, /sk-proj-/);
  assert.match(combined, /\[REDACTED_SECRET\]/);
  assert.match(combined, /Done\./);

  // Fail-closed on unparseable git diff chunks + quoted paths
  const unparseable = "random leaked diff line\n+SECRET=xyz\n";
  const stripped1 = stripBlockedGitDiffSections(unparseable);
  assert.equal(stripped1.omittedFiles, 1);
  assert.doesNotMatch(stripped1.diff, /SECRET=xyz/);

  const quotedBlocked = 'diff --git "a/dir/.env" "b/dir/.env"\n+A=1\ndiff --git "a/src/ok.ts" "b/src/ok.ts"\n+const x = 1;\n';
  const stripped2 = stripBlockedGitDiffSections(quotedBlocked);
  assert.equal(stripped2.omittedFiles, 1);
  assert.match(stripped2.diff, /const x = 1/);
  assert.doesNotMatch(stripped2.diff, /\+A=1/);

  assert.throws(() => assertPromptNoSecrets("Dùng key sk-proj-1234567890abcdefghij"));
  assert.equal(assertPromptNoSecrets("check xem đây là source gì"), "check xem đây là source gì");
});

test("muse-mcp: status hides token, reveal/rotate work with no-store, strict Origin/JSON-RPC", async () => {
  const { app, mcpCall, service } = createTestHarness();

  const statusRes = await app.request("/api/muse/status", { headers: { host: HOST } });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.headers.get("cache-control"), "no-store");
  const statusJson = await statusRes.json();
  assert.ok(!("token" in statusJson));
  assert.ok(statusJson.tokenFingerprint.includes("…"));
  assert.equal(statusJson.authConfigured, true);
  assert.equal(statusJson.proxyHost, "1.2.3.4:8080");

  const revealRes = await app.request("/api/muse/token/reveal", { method: "POST", headers: { host: HOST } });
  assert.equal(revealRes.headers.get("cache-control"), "no-store");
  assert.equal((await revealRes.json()).token, INITIAL_TOKEN);

  // Origin check & strict JSON-RPC validation
  const badOrigin = await mcpCall({ jsonrpc: "2.0", id: 1, method: "ping" }, { origin: "https://evil.example" });
  assert.equal(badOrigin.status, 403);

  const batchReq = await mcpCall([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
  assert.equal(batchReq.status, 400);

  const badRpc = await mcpCall({ id: 1, method: "ping" });
  assert.equal(badRpc.status, 400);

  const listJson = await (await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
  assert.deepEqual(listJson.result.tools.map((t) => t.name), [...MUSE_TOOL_NAMES, ...MUSE_CONTEXT_TOOL_NAMES, ...MUSE_SKILL_TOOL_NAMES]);
  assert.ok(listJson.result.tools.every((t) => t.inputSchema.required?.includes("leaseToken")));

  const rotated = service.rotateToken();
  assert.equal((await mcpCall({ jsonrpc: "2.0", id: 3, method: "ping" }, { token: INITIAL_TOKEN })).status, 401);
  assert.equal((await mcpCall({ jsonrpc: "2.0", id: 4, method: "ping" }, { token: rotated })).status, 200);
});

test("muse-mcp: C1 leaseToken isolation, H1/H2 git scoping, M4/M5 revision & multiline edit block, H4 streaming", async () => {
  const { app, mcpCall, runTurn, setTurnHook, events, files } = createTestHarness();
  let capturedLeaseToken = "";

  setTurnHook(async (req, cb) => {
    const m = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt);
    assert.ok(m, "prompt header must contain leaseToken");
    capturedLeaseToken = m[1];
    const writableListJson = await (await mcpCall({ jsonrpc: "2.0", id: 99, method: "tools/list" })).json();
    assert.deepEqual(writableListJson.result.tools.map((t) => t.name), [...MUSE_TOOL_NAMES, ...MUSE_CONTEXT_TOOL_NAMES, ...MUSE_SKILL_TOOL_NAMES]);

    // C1: Wrong or missing leaseToken rejected even during active turn!
    const noLt = await (await mcpCall({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "node_tree", arguments: {} } })).json();
    assert.equal(noLt.result.isError, true);
    assert.match(noLt.result.content[0].text, /leaseToken/);

    const badLt = await (
      await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "node_tree", arguments: { leaseToken: "deadbeef" } } })
    ).json();
    assert.equal(badLt.result.isError, true);

    // Valid leaseToken succeeds; stripped from tool_call trace
    const treeJson = await (
      await mcpCall({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "node_tree", arguments: { leaseToken: capturedLeaseToken } } })
    ).json();
    assert.equal(treeJson.result.isError, false);
    assert.doesNotMatch(treeJson.result.content[0].text, /\.env/);

    // H1 & H2: Monorepo git status/diff/log scoped strictly to project prefix
    const statusJson = await (
      await mcpCall({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "node_git_status", arguments: { leaseToken: capturedLeaseToken } } })
    ).json();
    assert.doesNotMatch(statusJson.result.content[0].text, /\.env|other\/secret\.ts/);
    assert.match(statusJson.result.content[0].text, /src\/app\.ts/);

    const diffJson = await (
      await mcpCall({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "node_git_diff", arguments: { leaseToken: capturedLeaseToken } } })
    ).json();
    assert.doesNotMatch(diffJson.result.content[0].text, /real_secret_123456789|outside\.ts|\.env/);
    assert.match(diffJson.result.content[0].text, /visible/);

    const logJson = await (
      await mcpCall({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "node_git_log", arguments: { leaseToken: capturedLeaseToken } } })
    ).json();
    assert.doesNotMatch(logJson.result.content[0].text, /sk-proj-|dev@example\.com/);

    // M4: Redacted read returns opaque revision instead of sha256
    const readJson = await (
      await mcpCall({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "node_read", arguments: { leaseToken: capturedLeaseToken, path: "src/app.ts" } } })
    ).json();
    const readData = JSON.parse(readJson.result.content[0].text);
    assert.equal(readData.redacted, true);
    assert.ok(readData.revision?.startsWith("rev_"));
    assert.equal(readData.sha256, undefined);

    // M5: Edit touching middle line of multiline PEM key is rejected!
    const pemEditJson = await (
      await mcpCall({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "node_edit",
          arguments: {
            leaseToken: capturedLeaseToken,
            path: "src/app.ts",
            oldString: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw",
            newString: "REPLACED",
          },
        },
      })
    ).json();
    assert.equal(pemEditJson.result.isError, true);
    assert.match(pemEditJson.result.content[0].text, /redacted secrets/);

    // Edit non-secret line using opaque revision handle + approval route
    const editProm = mcpCall({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: {
        name: "node_edit",
        arguments: {
          leaseToken: capturedLeaseToken,
          path: "src/app.ts",
          oldString: 'const greeting = "hello";',
          newString: 'const greeting = "xin chao";',
          expectedHash: readData.revision,
        },
      },
    });
    await new Promise((r) => setImmediate(r));
    const appRes = await (await app.request("/api/muse/s1/approvals", { headers: { host: HOST } })).json();
    assert.equal(appRes.approval?.kind, "edit");
    await app.request(`/api/muse/s1/approvals/${appRes.approval.id}`, {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ approved: true }),
    });
    const editDone = await (await editProm).json();
    assert.equal(editDone.result.isError, false);
    assert.match(files.get("demo/src/app.ts"), /xin chao/);
    assert.match(files.get("demo/src/app.ts"), /real_secret_123456789/);

    // H4: Secret split across 2 streamed deltas never leaks
    cb.onStatus?.("is working");
    cb.onDelta?.("Token is sk-proj-12345");
    cb.onDelta?.("67890abcdefghij\nXong!");
    return { threadId: "thread-persisted-99", text: "ok" };
  });

  const res = await runTurn();
  assert.equal(res.threadId, "thread-persisted-99");
  assert.equal(events.filter((e) => e.type === "status").length, 0);
  const fullText = events.filter((e) => e.type === "text_delta").map((e) => e.delta).join("");
  assert.doesNotMatch(fullText, /sk-proj-/);
  assert.match(fullText, /Xong!/);
  const toolCalls = events.filter((e) => e.type === "tool_call");
  assert.ok(toolCalls.every((tc) => !("leaseToken" in (tc.input ?? {}))));
});

test("muse-mcp: H6 write TOCTOU, H7 delete non-empty dir block, H10/M10 pre-aborted & emit throw cleanup", async () => {
  const { app, mcpCall, runTurn, setTurnHook, files } = createTestHarness();

  setTurnHook(async (req, cb) => {
    const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];

    // H6: File created externally while write approval is pending -> aborted!
    const writeProm = mcpCall({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "node_write", arguments: { leaseToken: lt, path: "race.txt", content: "new" } },
    });
    await new Promise((r) => setImmediate(r));
    const app1 = await (await app.request("/api/muse/s1/approvals", { headers: { host: HOST } })).json();
    assert.equal(app1.approval?.kind, "write");
    files.set("demo/race.txt", "created-meanwhile");
    await app.request(`/api/muse/s1/approvals/${app1.approval.id}`, {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ approved: true }),
    });
    const writeRes = await (await writeProm).json();
    assert.equal(writeRes.result.isError, true);
    assert.match(writeRes.result.content[0].text, /created during approval/);
    assert.equal(files.get("demo/race.txt"), "created-meanwhile");

    // H7: Non-empty directory delete blocked; empty dir allowed with approval
    const badDel = await (
      await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "node_delete", arguments: { leaseToken: lt, path: "nonempty" } } })
    ).json();
    assert.equal(badDel.result.isError, true);
    assert.match(badDel.result.content[0].text, /Recursive directory delete is blocked/);

    const okDelProm = mcpCall({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "node_delete", arguments: { leaseToken: lt, path: "emptydir" } },
    });
    await new Promise((r) => setImmediate(r));
    const app2 = await (await app.request("/api/muse/s1/approvals", { headers: { host: HOST } })).json();
    assert.equal(app2.approval?.kind, "delete");
    assert.match(app2.approval.text, /thư mục rỗng/);
    await app.request(`/api/muse/s1/approvals/${app2.approval.id}`, {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ approved: true }),
    });
    assert.equal((await (await okDelProm).json()).result.isError, false);

    cb.onDelta?.("done");
    return { threadId: "t-2", text: "done" };
  });

  await runTurn();

  // M10: Pre-aborted signal never deadlocks `occupied`
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(runTurn({ signal: aborted.signal }));

  // Subsequent normal turn runs cleanly
  setTurnHook(async (_req, cb) => {
    cb.onDelta?.("recovered");
    return { threadId: "t-3", text: "recovered" };
  });
  const ok = await runTurn();
  assert.equal(ok.threadId, "t-3");
});

test("muse: 1-slot FIFO queue serializes concurrent turns, aborted waiter exits cleanly, read-only prompt & tool guard", async () => {
  const { mcpCall, runTurn, setTurnHook } = createTestHarness();
  const order = [];
  let releaseFirst;
  const firstStarted = new Promise((r) => {
    // resolved when first turn enters hook
    order.push(r);
  });
  order.length = 0;

  let markFirstEntered;
  const enteredFirst = new Promise((r) => {
    markFirstEntered = r;
  });
  const firstGate = new Promise((r) => {
    releaseFirst = r;
  });

  const capturedPrompts = [];
  const acquired = [];
  let callIndex = 0;

  setTurnHook(async (req, cb) => {
    const idx = ++callIndex;
    capturedPrompts.push(req.prompt);
    order.push(`start-${idx}`);
    if (idx === 1) {
      markFirstEntered();
      await firstGate;
      const m = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt);
      const roListJson = await (await mcpCall({ jsonrpc: "2.0", id: 98, method: "tools/list" })).json();
      assert.deepEqual(roListJson.result.tools.map((t) => t.name), [...MUSE_TOOL_NAMES, ...MUSE_CONTEXT_TOOL_NAMES, ...MUSE_SKILL_TOOL_NAMES]);
      const writeBlocked = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "node_write",
            arguments: { leaseToken: m[1], path: "x.txt", content: "nope" },
          },
        })
      ).json();
      assert.equal(writeBlocked.result.isError, true);
      assert.match(writeBlocked.result.content[0].text, /plan mode/);
      const editBlocked = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "node_edit",
            arguments: { leaseToken: m[1], path: "package.json", oldString: "demo", newString: "hack" },
          },
        })
      ).json();
      assert.equal(editBlocked.result.isError, true);
      assert.match(editBlocked.result.content[0].text, /plan mode/);
    }
    cb.onDelta?.(`ok-${idx}`);
    order.push(`end-${idx}`);
    return { threadId: `t-q-${idx}`, text: `ok-${idx}` };
  });
  void firstStarted;

  const p1 = runTurn({
    turnId: "t1",
    writable: false,
    onSlotAcquired: () => acquired.push("t1"),
  });
  await enteredFirst;

  // Queued turn that aborts while waiting must reject immediately without disturbing p1
  const abortQueued = new AbortController();
  const pAborted = runTurn({
    turnId: "t-abort",
    writable: false,
    signal: abortQueued.signal,
    onSlotAcquired: () => acquired.push("t-abort"),
  });
  abortQueued.abort();
  await assert.rejects(pAborted);

  // Second normal queued turn waits until p1 finishes
  const p2 = runTurn({
    turnId: "t2",
    writable: false,
    onSlotAcquired: () => acquired.push("t2"),
  });

  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.threadId, "t-q-1");
  assert.equal(r2.threadId, "t-q-2");
  assert.deepEqual(acquired, ["t1", "t2"]);
  assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
  assert.match(capturedPrompts[0], /mode: read-only/);
  assert.match(capturedPrompts[1], /mode: read-only/);
  assert.match(capturedPrompts[0], /role: planner/);
  assert.match(capturedPrompts[0], /Planner \/ Reviewer/);
  assert.match(capturedPrompts[0], /~\/USER\.md/);
});

test("muse-guard: §4 denylist completeness and isBlockedMuseNodePath", () => {
  for (const blocked of [
    "ssh-fleet-hub.service",
    ".config/systemd/user/ssh-fleet-hub.service",
    "etc/token-studio/env",
    "proc/self/environ",
    "proc/1234/environ",
    "run/user/1000/infisical/token-studio/.env",
    "codex-openai-home/auth.json",
  ]) {
    assert.equal(isBlockedMusePath(blocked), true, `expected blocked rel: ${blocked}`);
    assert.equal(isBlockedMuseNodePath(blocked), true, `expected blocked node: ${blocked}`);
  }
  assert.equal(isBlockedMuseNodePath("/etc/token-studio/env"), true);
  assert.equal(isBlockedMuseNodePath("/proc/1234/environ"), true);
  assert.equal(isBlockedMuseNodePath("D:\\Projects\\etc\\token-studio\\env"), true);

  for (const allowed of [
    "token-studio/apps/server/src/index.ts",
    "demo",
    "src/env.ts",
    "demo/src/app.ts",
  ]) {
    assert.equal(isBlockedMusePath(allowed), false, `expected allowed rel: ${allowed}`);
    assert.equal(isBlockedMuseNodePath(allowed), false, `expected allowed node: ${allowed}`);
  }
});

test("muse-guard: StreamingRedactor holds multiline YAML blocks and oversized/unclosed PEM fail-closed", () => {
  // YAML secret block split across 4 separate deltas
  const srYaml = new StreamingRedactor();
  const yOut =
    srYaml.push("private_key: |\n") +
    srYaml.push("  secret_line_1\n") +
    srYaml.push("  secret_line_2\n") +
    srYaml.push("public: ok\n") +
    srYaml.finish();
  assert.doesNotMatch(yOut, /secret_line_1|secret_line_2/);
  assert.match(yOut, /public: ok/);
  assert.match(yOut, /\[REDACTED_SECRET\]/);

  // Oversized PEM (> 20KB) split across chunks followed by END and trailing text
  const srPem = new StreamingRedactor();
  const chunkA = "A".repeat(10_000) + "\n";
  const chunkB = "B".repeat(10_500) + "\n";
  const pOut =
    srPem.push("before\n-----BEGIN PRIVATE KEY-----\n") +
    srPem.push(chunkA) +
    srPem.push(chunkB) +
    srPem.push("-----END PRIVATE KEY-----\nAfter.\n") +
    srPem.finish();
  assert.doesNotMatch(pOut, /AAAA|BBBB/);
  assert.match(pOut, /\[REDACTED_PRIVATE_KEY\]/);
  assert.match(pOut, /before/);
  assert.match(pOut, /After\./);

  // Unclosed PEM at EOF fails closed
  const srUnclosed = new StreamingRedactor();
  const uOut =
    srUnclosed.push("head\n-----BEGIN RSA PRIVATE KEY-----\nSUPER_SECRET_BODY_DATA\n") +
    srUnclosed.finish();
  assert.doesNotMatch(uOut, /SUPER_SECRET_BODY_DATA/);
  assert.match(uOut, /\[REDACTED_PRIVATE_KEY\]/);
  assert.match(uOut, /head/);
});

test("muse-mcp: node_grep full-file multiline redaction prevents leak and grep oracle", async () => {
  const { mcpCall, runTurn, setTurnHook } = createTestHarness({
    files: {
      "demo/src/app.ts": [
        'const greeting = "hello";',
        'const API_KEY = "real_secret_123456789";',
        "const pem = `-----BEGIN PRIVATE KEY-----",
        "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw",
        "-----END PRIVATE KEY-----`;",
        "",
      ].join("\n"),
      "demo/secrets.yaml": [
        "service: api",
        "private_key: |",
        "  yaml_secret_line_1",
        "  yaml_secret_line_2",
        "public: visible_value",
        "",
      ].join("\n"),
    },
  });

  setTurnHook(async (req, cb) => {
    const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];

    // Grepping inside PEM body yields 0 matches (no leak, no oracle)
    const pemGrep = await (
      await mcpCall({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "node_grep", arguments: { leaseToken: lt, pattern: "MIIEvQIBADAN" } },
      })
    ).json();
    assert.equal(pemGrep.result.isError, false);
    assert.deepEqual(JSON.parse(pemGrep.result.content[0].text).matches, []);

    // Grepping inside YAML secret block yields 0 matches
    const yamlGrep = await (
      await mcpCall({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "node_grep", arguments: { leaseToken: lt, pattern: "yaml_secret_line_2" } },
      })
    ).json();
    assert.equal(yamlGrep.result.isError, false);
    assert.deepEqual(JSON.parse(yamlGrep.result.content[0].text).matches, []);

    // Grepping key name still returns match with value redacted
    const keyGrep = await (
      await mcpCall({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "node_grep", arguments: { leaseToken: lt, pattern: "API_KEY" } },
      })
    ).json();
    const keyMatches = JSON.parse(keyGrep.result.content[0].text).matches;
    assert.equal(keyMatches.length, 1);
    assert.equal(keyMatches[0].path, "src/app.ts");
    assert.match(keyMatches[0].text, /\[REDACTED_SECRET\]/);
    assert.doesNotMatch(keyMatches[0].text, /real_secret_123456789/);

    cb.onDelta?.("ok");
    return { threadId: "t-grep", text: "ok" };
  });

  await runTurn();
});

test("muse-mcp: git --literal-pathspecs, pathspec magic rejection, and cwd-relative scoping", async () => {
  const { mcpCall, runTurn, setTurnHook, execCalls } = createTestHarness();

  setTurnHook(async (req, cb) => {
    const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];

    const sRes = await (
      await mcpCall({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "node_git_status", arguments: { leaseToken: lt } },
      })
    ).json();
    assert.equal(sRes.result.isError, false);

    const dMagic = await (
      await mcpCall({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "node_git_diff", arguments: { leaseToken: lt, paths: [":(top)"] } },
      })
    ).json();
    assert.equal(dMagic.result.isError, true);
    assert.match(dMagic.result.content[0].text, /pathspec magic/i);

    const lMagic = await (
      await mcpCall({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "node_git_log", arguments: { leaseToken: lt, path: ":(glob,top)**" } },
      })
    ).json();
    assert.equal(lMagic.result.isError, true);
    assert.match(lMagic.result.content[0].text, /pathspec magic/i);

    const lSub = await (
      await mcpCall({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "node_git_log", arguments: { leaseToken: lt, cwd: "src", path: "app.ts" } },
      })
    ).json();
    assert.equal(lSub.result.isError, false);

    const logCmd = execCalls.find((c) => c.includes("log --topo-order"));
    assert.ok(logCmd, "expected git log command");
    assert.match(logCmd, /-- 'app\.ts'$/);
    assert.doesNotMatch(logCmd, /'src\/app\.ts'/);

    for (const cmd of execCalls) {
      if (cmd.includes("rev-parse")) continue;
      assert.match(cmd, /^git --literal-pathspecs /, `missing --literal-pathspecs in: ${cmd}`);
    }

    cb.onDelta?.("ok");
    return { threadId: "t-git", text: "ok" };
  });

  await runTurn();
});

test("muse: onSlotAcquired throw cleans up busy state and activeLease", async () => {
  const { service, runTurn, setTurnHook } = createTestHarness();

  await assert.rejects(
    runTurn({
      turnId: "t-throw",
      onSlotAcquired: () => {
        throw new Error("boom");
      },
    }),
    /boom/,
  );

  assert.equal(service.isBusy(), false);
  setTurnHook(async (_req, cb) => {
    cb.onDelta?.("after-throw");
    return { threadId: "t-after-throw", text: "after-throw" };
  });
  const ok = await runTurn({ turnId: "t-next" });
  assert.equal(ok.threadId, "t-after-throw");
});

test("PythonMuseWorkerTransport: waits for cancel ACK before next turn and kills worker on ACK timeout", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "muse-cancel-test-"));
  const ackScript = path.join(dir, "mock_ack.py");
  const hangScript = path.join(dir, "mock_hang.py");

  writeFileSync(
    ackScript,
    [
      "import json, sys, threading, time",
      "active = None",
      "lock = threading.Lock()",
      "def emit(obj):",
      "    sys.stdout.write(json.dumps(obj) + '\\n')",
      "    sys.stdout.flush()",
      "emit({'type': 'ready'})",
      "for line in sys.stdin:",
      "    msg = json.loads(line)",
      "    cmd = msg.get('cmd')",
      "    if cmd == 'turn':",
      "        rid = msg['reqId']",
      "        with lock:",
      "            if active is not None:",
      "                emit({'type': 'error', 'reqId': rid, 'error': 'Another Muse turn is already running'})",
      "                continue",
      "            active = rid",
      "        if 'second' in msg['prompt']:",
      "            emit({'type': 'delta', 'reqId': rid, 'delta': 'ok-second'})",
      "            with lock:",
      "                active = None",
      "            emit({'type': 'done', 'reqId': rid, 'threadId': 't2', 'text': 'ok-second'})",
      "    elif cmd == 'cancel':",
      "        rid = msg['reqId']",
      "        def finish():",
      "            global active",
      "            time.sleep(0.02)",
      "            emit({'type': 'error', 'reqId': rid, 'error': 'Muse turn cancelled'})",
      "            time.sleep(0.08)",
      "            with lock:",
      "                if active == rid:",
      "                    active = None",
      "            emit({'type': 'cancelled', 'reqId': rid, 'cleaned': True})",
      "        threading.Thread(target=finish, daemon=True).start()",
      "    elif cmd == 'close':",
      "        break",
    ].join("\n"),
  );

  writeFileSync(
    hangScript,
    [
      "import json, sys, os",
      "state_file = os.path.join(os.path.dirname(__file__), 'hang_count')",
      "count = int(open(state_file).read()) if os.path.exists(state_file) else 0",
      "count += 1",
      "open(state_file, 'w').write(str(count))",
      "def emit(obj):",
      "    sys.stdout.write(json.dumps(obj) + '\\n')",
      "    sys.stdout.flush()",
      "emit({'type': 'ready'})",
      "for line in sys.stdin:",
      "    msg = json.loads(line)",
      "    cmd = msg.get('cmd')",
      "    if cmd == 'turn':",
      "        rid = msg['reqId']",
      "        if count >= 2:",
      "            emit({'type': 'delta', 'reqId': rid, 'delta': 'respawned'})",
      "            emit({'type': 'done', 'reqId': rid, 'threadId': 't-respawn', 'text': 'respawned'})",
      "    elif cmd == 'cancel':",
      "        pass  # intentionally hang without sending cancelled ACK",
      "    elif cmd == 'close':",
      "        break",
    ].join("\n"),
  );

  let tAck = null;
  let tHang = null;
  try {
    // Case A: delayed cancel ACK (emits error at 20ms, clears active + emits cancelled at 100ms)
    tAck = new PythonMuseWorkerTransport({
      pythonBin: "/usr/bin/python3",
      scriptPath: ackScript,
      authFile: path.join(dir, "unused.json"),
      cancelAckTimeoutMs: 2_000,
    });
    const svcAck = new MuseService({
      transport: tAck,
      authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "", nodeId: "n" },
    });
    const c1 = new AbortController();
    const p1 = svcAck.runTurn({
      sessionId: "s1",
      turnId: "t1",
      node: "n",
      base: "demo",
      prompt: "first",
      sf: { async fsRequest() { return { id: "1", ok: true }; } },
      emit: () => {},
      signal: c1.signal,
      writable: false,
    });
    await new Promise((r) => setTimeout(r, 80));
    const p2 = svcAck.runTurn({
      sessionId: "s1",
      turnId: "t2",
      node: "n",
      base: "demo",
      prompt: "second",
      sf: { async fsRequest() { return { id: "1", ok: true }; } },
      emit: () => {},
      signal: AbortSignal.timeout(5_000),
      writable: false,
    });
    c1.abort();
    await assert.rejects(p1, /dừng|abort/i);
    const r2 = await p2;
    assert.equal(r2.threadId, "t2");
    tAck.close();
    tAck = null;

    // Case B: cancel ACK timeout forces worker kill + fresh respawn for next turn
    tHang = new PythonMuseWorkerTransport({
      pythonBin: "/usr/bin/python3",
      scriptPath: hangScript,
      authFile: path.join(dir, "unused.json"),
      cancelAckTimeoutMs: 150,
    });
    const svcHang = new MuseService({
      transport: tHang,
      authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "", nodeId: "n" },
    });
    const ch1 = new AbortController();
    const ph1 = svcHang.runTurn({
      sessionId: "s1",
      turnId: "h1",
      node: "n",
      base: "demo",
      prompt: "hang",
      sf: { async fsRequest() { return { id: "1", ok: true }; } },
      emit: () => {},
      signal: ch1.signal,
      writable: false,
    });
    await new Promise((r) => setTimeout(r, 80));
    const ph2 = svcHang.runTurn({
      sessionId: "s1",
      turnId: "h2",
      node: "n",
      base: "demo",
      prompt: "second",
      sf: { async fsRequest() { return { id: "1", ok: true }; } },
      emit: () => {},
      signal: AbortSignal.timeout(5_000),
      writable: false,
    });
    ch1.abort();
    await assert.rejects(ph1, /dừng|abort/i);
    const rh2 = await ph2;
    assert.equal(rh2.threadId, "t-respawn");
    tHang.close();
    tHang = null;
  } finally {
    tAck?.close();
    tHang?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("muse-quota: caches for TTL, bypasses on refresh=1, invalidates on config change, keeps stale on error", async () => {
  let quotaCalls = 0;
  let shouldFail = false;
  let pct = 78;
  const transport = {
    isConnected: () => true,
    async reload() {},
    async test() {
      return { ok: true, vmIdPrefix: "aa", latencyMs: 10, error: null };
    },
    async quota() {
      quotaCalls += 1;
      if (shouldFail) return { ok: false, quota: null, error: "upstream error" };
      return {
        ok: true,
        quota: {
          tierId: "hatch_free",
          tierName: "Muse Free",
          isPaid: false,
          percentUsed: pct,
          quotaStatus: "SUFFICIENT",
          resetsAt: 1798450477,
          usageLabel: "Free plan",
          usageValueLabel: `${pct}% used`,
          topupLabel: "Additional tokens",
          topupValueLabel: "0% used (1B tokens left)",
          topupBalance: 40_000_000,
          topupTotal: 40_000_000,
          topupPercentUsed: 0,
          renewsAt: null,
          fetchedAt: Date.now(),
        },
        error: null,
      };
    },
    async runTurn() {
      return { threadId: "t", text: "ok" };
    },
    close() {},
  };

  const service = new MuseService({
    transport,
    authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "", nodeId: "n" },
    allowedHostSet: new Set([HOST]),
  });
  const app = new Hono();
  service.registerApiRoutes(app);

  // First call fetches fresh
  const r1 = await app.request("/api/muse/quota", { headers: { host: HOST } });
  assert.equal(r1.headers.get("cache-control"), "no-store");
  const j1 = await r1.json();
  assert.equal(j1.ok, true);
  assert.equal(j1.cached, false);
  assert.equal(j1.quota.percentUsed, 78);
  assert.equal(quotaCalls, 1);

  // Second call hits cache
  const j2 = await (await app.request("/api/muse/quota", { headers: { host: HOST } })).json();
  assert.equal(j2.ok, true);
  assert.equal(j2.cached, true);
  assert.equal(quotaCalls, 1);

  // refresh=1 bypasses cache
  pct = 82;
  const j3 = await (await app.request("/api/muse/quota?refresh=1", { headers: { host: HOST } })).json();
  assert.equal(j3.ok, true);
  assert.equal(j3.cached, false);
  assert.equal(j3.quota.percentUsed, 82);
  assert.equal(quotaCalls, 2);

  // Status includes cached quota
  const statusJson = await (await app.request("/api/muse/status", { headers: { host: HOST } })).json();
  assert.equal(statusJson.quota.percentUsed, 82);

  // Failure preserves stale quota
  shouldFail = true;
  const j4 = await (await app.request("/api/muse/quota?refresh=1", { headers: { host: HOST } })).json();
  assert.equal(j4.ok, false);
  assert.equal(j4.quota.percentUsed, 82);
  assert.match(j4.error, /upstream error/);

  // Saving new cookie invalidates cache
  shouldFail = false;
  pct = 12;
  const saveRes = await app.request("/api/muse/config", {
    method: "POST",
    headers: { host: HOST, "content-type": "application/json" },
    body: JSON.stringify({ cookie: "hatch_sess=rotated_cookie_value_999999" }),
  });
  assert.equal(saveRes.status, 200);
  const j5 = await (await app.request("/api/muse/quota", { headers: { host: HOST } })).json();
  assert.equal(j5.ok, true);
  assert.equal(j5.cached, false);
  assert.equal(j5.quota.percentUsed, 12);
});

test("muse-media: ingests valid PNG/MP4/PDF into attachments with 0600, rejects traversal/symlink/empty", async () => {
  const attachRoot = mkdtempSync(path.join(tmpdir(), "muse-attach-test-"));
  const stageDir = mkdtempSync(path.join(tmpdir(), "muse-media-"));
  const outsideDir = mkdtempSync(path.join(tmpdir(), "muse-outside-"));
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const mp4Bytes = Buffer.from("0000ftypmp42data");
  const pdfBytes = Buffer.from("%PDF-1.4\nhello");
  const secretOutside = path.join(outsideDir, "secret.txt");
  writeFileSync(secretOutside, "TOP_SECRET_DATA");

  const pngPath = path.join(stageDir, "0_a_chart.png");
  const mp4Path = path.join(stageDir, "1_b_clip.mp4");
  const pdfPath = path.join(stageDir, "2_c_report.pdf");
  const symPath = path.join(stageDir, "3_d_sym.png");
  const emptyPath = path.join(stageDir, "4_e_empty.txt");
  writeFileSync(pngPath, pngBytes);
  writeFileSync(mp4Path, mp4Bytes);
  writeFileSync(pdfPath, pdfBytes);
  symlinkSync(secretOutside, symPath);
  writeFileSync(emptyPath, Buffer.alloc(0));

  try {
    const events = [];
    const transport = {
      isConnected: () => true,
      async reload() {},
      async test() {
        return { ok: true, vmIdPrefix: "aa", latencyMs: 10, error: null };
      },
      async runTurn(_req, cb) {
        cb.onWidget({ kind: "card", id: "chart", title: "Chart" });
        cb.onWidget({ kind: "card", id: "chart", title: "Duplicate" });
        cb.onDelta?.("Đây là kết quả:");
        cb.onMedia?.({ tempPath: pngPath, filename: "chart.png", mime: "image/png", kind: "image", label: "Chart" });
        cb.onMedia?.({ tempPath: mp4Path, filename: "clip.mp4", mime: "video/mp4", kind: "video", label: "Clip" });
        cb.onMedia?.({ tempPath: pdfPath, filename: "report.pdf", mime: "application/pdf", kind: "file", label: "Report" });
        cb.onMedia?.({ tempPath: secretOutside, filename: "secret.txt", mime: "text/plain", kind: "file" });
        cb.onMedia?.({ tempPath: symPath, filename: "sym.png", mime: "image/png", kind: "image" });
        cb.onMedia?.({ tempPath: emptyPath, filename: "empty.txt", mime: "text/plain", kind: "file" });
        return { threadId: "t-media", text: "Đây là kết quả:" };
      },
      close() {},
    };

    const service = new MuseService({
      transport,
      authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "", nodeId: "n" },
      attachmentsDirResolver: (sid) => path.join(attachRoot, sid),
    });

    await service.runTurn({
      sessionId: "s-media",
      turnId: "t1",
      node: "n",
      base: "demo",
      prompt: "tạo chart",
      sf: { async fsRequest() { return { id: "1", ok: true }; } },
      emit: (e) => events.push(e),
      signal: AbortSignal.timeout(5_000),
      writable: false,
    });

    const text = events.filter((e) => e.type === "text_delta").map((e) => e.delta).join("");
    assert.equal(events.at(-1).type, "turn_widget");
    assert.equal(events.at(-1).widget.title, "Chart");
    assert.equal(events.filter(e => e.type === "turn_widget").length, 1);
    assert.match(text, /!\[Chart\]\(\/api\/sessions\/s-media\/attachments\/[a-f0-9]{8}-chart\.png\)/);
    assert.match(text, /!\[Clip\]\(\/api\/sessions\/s-media\/attachments\/[a-f0-9]{8}-clip\.mp4\)/);
    assert.match(text, /(?<!!)\[Report\]\(\/api\/sessions\/s-media\/attachments\/[a-f0-9]{8}-report\.pdf\)/);
    assert.doesNotMatch(text, /secret\.txt|sym\.png|empty\.txt/);

    const storedFiles = readdirSync(path.join(attachRoot, "s-media"));
    assert.equal(storedFiles.length, 3);
    for (const f of storedFiles) {
      const mode = statSync(path.join(attachRoot, "s-media", f)).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    // Staged files unlinked; outside secret untouched
    assert.equal(existsSync(pngPath), false);
    assert.equal(existsSync(mp4Path), false);
    assert.equal(existsSync(pdfPath), false);
    assert.equal(existsSync(symPath), false);
    assert.equal(existsSync(emptyPath), false);
    assert.equal(readFileSync(secretOutside, "utf8"), "TOP_SECRET_DATA");
  } finally {
    rmSync(attachRoot, { recursive: true, force: true });
    rmSync(stageDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("muse-planner: approval-gated subagent orchestration, nested subagent block, redaction", async () => {
  const spawnCalls = [];
  const sendCalls = [];
  let lastListModelsOpts = null;
  const subagentBridge = {
    async listValidModels(opts) {
      lastListModelsOpts = opts;
      return [
        {
          adapterId: "agy-acp",
          label: "Antigravity ACP",
          available: true,
          defaultModel: "gemini-4-neon",
          accounts: [
            {
              id: "acc_1",
              label: "personal@example.com",
              email: "private@example.com",
              isDefault: true,
              authenticated: true,
              defaultModel: "gemini-4-neon",
              models: [{ id: "gemini-4-neon", label: "Gemini Neon", thinkingLevels: ["low", "high"], defaultThinkingLevel: "high" }],
              quota: { accountEmail: "private@example.com", tier: { name: "Google AI Ultra" }, description: "verbose quota", groups: [] },
              quotaExhaustedUntil: 9999999999,
            },
          ],
          models: [{ id: "gemini-4-neon", label: "Gemini Neon", thinkingLevels: ["low", "high"], defaultThinkingLevel: "high" }],
        },
        {
          adapterId: "codex",
          label: "OpenAI Compat",
          available: true,
          defaultModel: "glm-5.3",
          pinnedModel: { model: "glm-5.3", accountId: "openrouter" },
          accounts: [
            { id: "openrouter", label: "OpenRouter", providerId: "openrouter", isDefault: true, authenticated: true, models: [{ id: "glm-5.3", label: "GLM 5.3", thinkingLevels: ["high"], pinned: true }] },
          ],
          models: [{ id: "glm-5.3", label: "GLM 5.3", thinkingLevels: ["high"], pinned: true }],
        },
      ];
    },
    async spawnSubagent(ctx, args) {
      spawnCalls.push({ ctx, args });
      return { subagentId: "sub-1", status: "running", role: args.role, permissionMode: args.permissionMode };
    },
    async sendToSubagent(ctx, args) {
      sendCalls.push({ ctx, args });
      return { ok: true, subagentId: args.subagentId, delivery: "queued" };
    },
    listSubagents(parentId) {
      return [{ id: "sub-1", parentId, status: "completed" }];
    },
    readSubagent() {
      return { turn: { text: "done token=sk-proj-1234567890abcdefghijklmnop" } };
    },
    async stopSubagent(_ctx, subagentId) {
      return { ok: true, subagentId };
    },
    async closeSubagent(_ctx, subagentId) {
      return { ok: true, subagentId };
    },
  };

  const { app, mcpCall, runTurn, setTurnHook, service } = createTestHarness();
  service.setSubagentManager(subagentBridge);

  const statusRes = await (await app.request("/api/muse/status", { headers: { host: HOST } })).json();
  assert.deepEqual(statusRes.toolNames, [...MUSE_TOOL_NAMES, ...MUSE_CONTEXT_TOOL_NAMES, ...MUSE_SUBAGENT_TOOL_NAMES, ...MUSE_SKILL_TOOL_NAMES]);

  // Idle tools/list exposes stable full superset (Muse tools + context + subagent + skill tools)
  const idleList = await (await mcpCall({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json();
  assert.deepEqual(idleList.result.tools.map((t) => t.name), [
    ...MUSE_TOOL_NAMES,
    ...MUSE_CONTEXT_TOOL_NAMES,
    ...MUSE_SUBAGENT_TOOL_NAMES,
    ...MUSE_SKILL_TOOL_NAMES,
  ]);
  const spawnSchema = idleList.result.tools.find((t) => t.name === "spawn_subagent")?.inputSchema;
  assert.deepEqual(spawnSchema?.properties?.permissionMode?.enum, ["plan", "acceptEdits"]);

  // Multi-account stable tools/list exposes the full superset for all leases;
  // subagent leases are enforced at executeTool (cannot spawn or send to nested subagents).
  setTurnHook(async (req) => {
    const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];
    const subList = await (await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
    assert.deepEqual(subList.result.tools.map((t) => t.name), [
      ...MUSE_TOOL_NAMES,
      ...MUSE_CONTEXT_TOOL_NAMES,
      ...MUSE_SUBAGENT_TOOL_NAMES,
      ...MUSE_SKILL_TOOL_NAMES,
    ]);
    const nested = await (await mcpCall({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "spawn_subagent", arguments: { leaseToken: lt, role: "Nested", prompt: "do work" } },
    })).json();
    assert.equal(nested.result.isError, true);
    assert.match(nested.result.content[0].text, /nested subagents/i);
    const nestedSend = await (await mcpCall({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "send_to_subagent", arguments: { leaseToken: lt, subagentId: "sub-1", message: "ping" } },
    })).json();
    assert.equal(nestedSend.result.isError, true);
    assert.match(nestedSend.result.content[0].text, /nested subagents/i);
    return { threadId: "t-sub", text: "ok" };
  });
  await runTurn({ writable: false, isSubagent: true });

  // Main Muse Planner turn: auto-approved spawn & send, read redaction, wakeup prompt redaction
  let capturedPrompt = "";
  setTurnHook(async (req) => {
    capturedPrompt = req.prompt;
    const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];

    const mainList = await (await mcpCall({ jsonrpc: "2.0", id: 4, method: "tools/list" })).json();
    assert.deepEqual(mainList.result.tools.map((t) => t.name), [
      ...MUSE_TOOL_NAMES,
      ...MUSE_CONTEXT_TOOL_NAMES,
      ...MUSE_SUBAGENT_TOOL_NAMES,
      ...MUSE_SKILL_TOOL_NAMES,
    ]);

    const modelsRes = await (await mcpCall({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "list_subagent_models", arguments: { leaseToken: lt } },
    })).json();
    assert.equal(lastListModelsOpts?.excludeMuse, true);
    assert.equal(modelsRes.result.isError, false);
    const rawModelsText = modelsRes.result.content[0].text;
    assert.doesNotMatch(
      rawModelsText,
      /private@example\.com|personal@example\.com|accountEmail|quota|Google AI Ultra|quotaExhaustedUntil/,
    );
    const parsedProviders = JSON.parse(rawModelsText).providers;
    const agyAcc = parsedProviders.find((p) => p.adapterId === "agy-acp")?.accounts?.[0];
    assert.equal(agyAcc?.id, "acc_1");
    assert.equal(agyAcc?.isDefault, true);
    assert.equal(agyAcc?.authenticated, true);
    assert.equal(agyAcc?.defaultModel, "gemini-4-neon");
    assert.equal(agyAcc?.models?.length, 1);
    assert.equal(agyAcc?.label, undefined);
    assert.equal(agyAcc?.email, undefined);
    assert.equal(agyAcc?.quota, undefined);
    const codexProvider = parsedProviders.find((p) => p.adapterId === "codex");
    assert.deepEqual(codexProvider?.pinnedModel, { model: "glm-5.3", accountId: "openrouter" });
    assert.equal(codexProvider?.models?.[0]?.pinned, true);
    const codexAcc = codexProvider?.accounts?.[0];
    assert.equal(codexAcc?.label, "OpenRouter");
    assert.equal(codexAcc?.providerId, "openrouter");
    assert.equal(codexAcc?.models?.[0]?.pinned, true);

    // Reject spawning muse child
    const museReject = await (await mcpCall({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "spawn_subagent", arguments: { leaseToken: lt, adapterId: "muse", role: "R", prompt: "p" } },
    })).json();
    assert.equal(museReject.result.isError, true);
    assert.match(museReject.result.content[0].text, /không thể spawn subagent Muse khác/i);

    // Reject bypassPermissions on spawn_subagent
    const bypassReject = await (await mcpCall({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "spawn_subagent", arguments: { leaseToken: lt, role: "R", prompt: "p", permissionMode: "bypassPermissions" } },
    })).json();
    assert.equal(bypassReject.result.isError, true);

    // H1: In plan (read-only) mode, explicit acceptEdits is rejected; omitted permissionMode defaults to plan
    const elevReject = await (await mcpCall({
      jsonrpc: "2.0",
      id: 71,
      method: "tools/call",
      params: { name: "spawn_subagent", arguments: { leaseToken: lt, role: "Impl", prompt: "edit code", permissionMode: "acceptEdits" } },
    })).json();
    assert.equal(elevReject.result.isError, true);
    assert.match(elevReject.result.content[0].text, /plan mode.*acceptEdits/i);

    const okSpawnRes = await (await mcpCall({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "spawn_subagent", arguments: { leaseToken: lt, role: "Reviewer", prompt: "read code" } },
    })).json();
    const appAfterSpawn = await (await app.request("/api/muse/s1/approvals", { headers: { host: HOST } })).json();
    assert.equal(appAfterSpawn.approval, null);
    assert.equal(okSpawnRes.result.isError, false);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].ctx.allowElevatedFromMusePlanner, undefined);
    assert.equal(spawnCalls[0].ctx.permissionMode, "plan");
    assert.equal(spawnCalls[0].args.permissionMode, "plan");

    // send_to_subagent in plan mode passes plan ceiling + turnId without elevation flag
    const okSendRes = await (await mcpCall({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "send_to_subagent", arguments: { leaseToken: lt, subagentId: "sub-1", message: "review typo" } },
    })).json();
    assert.equal(okSendRes.result.isError, false);
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].ctx.allowElevatedFromMusePlanner, undefined);
    assert.equal(sendCalls[0].ctx.permissionMode, "plan");
    assert.equal(sendCalls[0].ctx.turnId, "t1");

    // read_subagent redacts secret tokens
    const readRes = await (await mcpCall({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "read_subagent", arguments: { leaseToken: lt, subagentId: "sub-1" } },
    })).json();
    assert.doesNotMatch(readRes.result.content[0].text, /sk-proj-1234567890/);
    assert.match(readRes.result.content[0].text, /\[REDACTED_SECRET\]/);

    return { threadId: "t-main", text: "ok" };
  });

  await runTurn({
    writable: false,
    isSubagent: false,
    redactPromptInsteadOfThrow: true,
    prompt: "[SUBAGENT NOTIFICATION] key=sk-proj-abcdef0123456789abcdef01",
  });
  assert.doesNotMatch(capturedPrompt, /sk-proj-abcdef0123456789abcdef01/);
  assert.match(capturedPrompt, /\[REDACTED_SECRET\]/);
  assert.match(capturedPrompt, /spawn_subagent/);
  assert.match(capturedPrompt, /pinnedModel/);
  assert.match(capturedPrompt, /~\/USER\.md/);
  assert.doesNotMatch(capturedPrompt, /duyệt trên UI/);
});

test("muse-inbound: uploads PNG/PDF/SVG/text, redacts text+SVG into 0600 staged files, cleans up after turn", async () => {
  const attachRoot = mkdtempSync(path.join(tmpdir(), "muse-in-attach-"));
  const sessionDir = path.join(attachRoot, "s-in");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });

  const pngPath = path.join(sessionDir, "aaaa-shot.png");
  const pdfPath = path.join(sessionDir, "bbbb-doc.pdf");
  const txtPath = path.join(sessionDir, "cccc-notes.txt");
  const svgPath = path.join(sessionDir, "dddd-diagram.svg");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const pdfBytes = Buffer.from("%PDF-1.4\nhello world\n");
  const txtRaw = 'const greeting = "hi";\nAPI_KEY="real_secret_123456789"\n';
  const svgRaw = '<svg xmlns="http://www.w3.org/2000/svg"><text>API_KEY="real_secret_987654321"</text></svg>\n';

  writeFileSync(pngPath, pngBytes, { mode: 0o600 });
  writeFileSync(pdfPath, pdfBytes, { mode: 0o600 });
  writeFileSync(txtPath, txtRaw, { mode: 0o600 });
  writeFileSync(svgPath, svgRaw, { mode: 0o600 });

  let capturedAttachments = null;
  let stagedTxtPath = null;
  let stagedSvgPath = null;
  let stagedTxtContent = null;
  let stagedSvgContent = null;
  let stagedTxtMode = null;
  let stagedSvgMode = null;

  try {
    const transport = {
      isConnected: () => true,
      async reload() {},
      async test() {
        return { ok: true, vmIdPrefix: "aa", latencyMs: 10, error: null };
      },
      async runTurn(req) {
        capturedAttachments = req.attachments;
        const txtAtt = req.attachments.find((a) => a.filename === "notes.txt");
        const svgAtt = req.attachments.find((a) => a.filename === "diagram.svg");
        stagedTxtPath = txtAtt.path;
        stagedSvgPath = svgAtt.path;
        stagedTxtContent = readFileSync(stagedTxtPath, "utf8");
        stagedSvgContent = readFileSync(stagedSvgPath, "utf8");
        stagedTxtMode = statSync(stagedTxtPath).mode & 0o777;
        stagedSvgMode = statSync(stagedSvgPath).mode & 0o777;
        return { threadId: "t-in", text: "ok" };
      },
      close() {},
    };

    const service = new MuseService({
      transport,
      authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "", nodeId: "n" },
      attachmentsDirResolver: (sid) => path.join(attachRoot, sid),
    });

    await service.runTurn({
      sessionId: "s-in",
      turnId: "turn-inbound-1",
      node: "n",
      base: "demo",
      prompt: "kiểm tra file",
      attachedContext: [
        { path: pngPath, name: "shot.png", mimeType: "application/octet-stream", kind: "upload" },
        { path: pdfPath, name: "doc.pdf", mimeType: "application/pdf", kind: "upload" },
        { path: txtPath, name: "notes.txt", mimeType: "text/plain", kind: "upload" },
        { path: svgPath, name: "diagram.svg", mimeType: "image/svg+xml", kind: "upload" },
      ],
      sf: { async fsRequest() { return { id: "1", ok: true }; } },
      emit: () => {},
      signal: AbortSignal.timeout(5_000),
      writable: false,
    });

    assert.equal(capturedAttachments.length, 4);
    assert.equal(capturedAttachments[0].path, pngPath);
    assert.equal(capturedAttachments[0].mimeType, "image/png");
    assert.equal(capturedAttachments[1].path, pdfPath);
    assert.equal(capturedAttachments[1].mimeType, "application/pdf");

    // Text and SVG staged with 0600 and redacted
    assert.notEqual(stagedTxtPath, txtPath);
    assert.notEqual(stagedSvgPath, svgPath);
    assert.equal(stagedTxtMode, 0o600);
    assert.equal(stagedSvgMode, 0o600);
    assert.doesNotMatch(stagedTxtContent, /real_secret_123456789/);
    assert.match(stagedTxtContent, /\[REDACTED_SECRET\]/);
    assert.doesNotMatch(stagedSvgContent, /real_secret_987654321/);
    assert.match(stagedSvgContent, /\[REDACTED_SECRET\]/);

    // Original files untouched; staging dirs removed
    assert.equal(readFileSync(txtPath, "utf8"), txtRaw);
    assert.equal(readFileSync(svgPath, "utf8"), svgRaw);
    assert.equal(existsSync(path.dirname(stagedTxtPath)), false);
    assert.equal(existsSync(path.dirname(stagedSvgPath)), false);
  } finally {
    rmSync(attachRoot, { recursive: true, force: true });
  }
});

test("muse-inbound: workspace files fetched via sf, redacted, staged 0600, cleaned up; .env rejected", async () => {
  let captured = null;
  let stagedPath = null;
  let stagedContent = null;
  let stagedMode = null;

  const transport = {
    isConnected: () => true,
    async reload() {},
    async test() {
      return { ok: true, vmIdPrefix: "aa", latencyMs: 10, error: null };
    },
    async runTurn(req) {
      captured = req.attachments;
      stagedPath = req.attachments[0].path;
      stagedContent = readFileSync(stagedPath, "utf8");
      stagedMode = statSync(stagedPath).mode & 0o777;
      return { threadId: "t-ws", text: "ok" };
    },
    close() {},
  };

  const sf = {
    async fsRequest(_node, req) {
      if (req.op === "read" && req.path === "demo/src/app.ts") {
        return {
          id: "r1",
          ok: true,
          content_b64: Buffer.from('const API_KEY = "real_ws_secret_123456";\nexport const x = 1;\n').toString("base64"),
        };
      }
      return { id: "r-err", ok: false, error: "not found" };
    },
  };

  const service = new MuseService({
    transport,
    authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "", nodeId: "n" },
  });

  await service.runTurn({
    sessionId: "s-ws",
    turnId: "turn-ws-1",
    node: "n",
    base: "demo",
    prompt: "review app.ts",
    attachedContext: [{ path: "src/app.ts", name: "app.ts", kind: "workspace" }],
    sf,
    emit: () => {},
    signal: AbortSignal.timeout(5_000),
    writable: false,
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].filename, "app.ts");
  assert.equal(stagedMode, 0o600);
  assert.doesNotMatch(stagedContent, /real_ws_secret_123456/);
  assert.match(stagedContent, /\[REDACTED_SECRET\]/);
  assert.equal(existsSync(path.dirname(stagedPath)), false);

  await assert.rejects(
    service.runTurn({
      sessionId: "s-ws",
      turnId: "turn-ws-env",
      node: "n",
      base: "demo",
      prompt: "check env",
      attachedContext: [{ path: ".env", name: ".env", kind: "workspace" }],
      sf,
      emit: () => {},
      signal: AbortSignal.timeout(5_000),
      writable: false,
    }),
    /nhạy cảm/,
  );
});

test("muse-inbound: rejects blocked names, outside/symlink uploads, empty/oversized files, and >8 attachments", async () => {
  const attachRoot = mkdtempSync(path.join(tmpdir(), "muse-sec-attach-"));
  const outsideDir = mkdtempSync(path.join(tmpdir(), "muse-sec-out-"));
  const sessionDir = path.join(attachRoot, "s-sec");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });

  const outsideFile = path.join(outsideDir, "outside.txt");
  const symFile = path.join(sessionDir, "sym.txt");
  const envFile = path.join(sessionDir, "a1-.env");
  const rsaFile = path.join(sessionDir, "a2-id_rsa");
  const cfgFile = path.join(sessionDir, "a3-config.json");
  const emptyFile = path.join(sessionDir, "a4-empty.txt");
  const bigFile = path.join(sessionDir, "a5-big.bin");
  const okFile = path.join(sessionDir, "a6-ok.txt");

  writeFileSync(outsideFile, "outside");
  symlinkSync(outsideFile, symFile);
  writeFileSync(envFile, "A=1");
  writeFileSync(rsaFile, "KEY");
  writeFileSync(cfgFile, "{}");
  writeFileSync(emptyFile, Buffer.alloc(0));
  writeFileSync(bigFile, Buffer.alloc(10 * 1024 * 1024 + 1));
  writeFileSync(okFile, "hello");

  try {
    const service = new MuseService({
      transport: {
        isConnected: () => true,
        async reload() {},
        async test() {
          return { ok: true, vmIdPrefix: "aa", latencyMs: 10, error: null };
        },
        async runTurn() {
          return { threadId: "t-sec", text: "ok" };
        },
        close() {},
      },
      authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "", nodeId: "n" },
      attachmentsDirResolver: (sid) => path.join(attachRoot, sid),
    });

    const runWith = (attachedContext) =>
      service.runTurn({
        sessionId: "s-sec",
        turnId: "turn-sec",
        node: "n",
        base: "demo",
        prompt: "check",
        attachedContext,
        sf: { async fsRequest() { return { id: "1", ok: true }; } },
        emit: () => {},
        signal: AbortSignal.timeout(5_000),
        writable: false,
      });

    await assert.rejects(runWith([{ path: envFile, name: ".env", kind: "upload" }]), /nhạy cảm/);
    await assert.rejects(runWith([{ path: rsaFile, name: "id_rsa", kind: "upload" }]), /nhạy cảm/);
    await assert.rejects(runWith([{ path: cfgFile, name: "config.json", kind: "upload" }]), /nhạy cảm/);
    await assert.rejects(runWith([{ path: outsideFile, name: "outside.txt", kind: "upload" }]), /ngoài thư mục/);
    await assert.rejects(runWith([{ path: symFile, name: "sym.txt", kind: "upload" }]), /symlink/);
    await assert.rejects(runWith([{ path: emptyFile, name: "empty.txt", kind: "upload" }]), /Kích thước tệp/);
    await assert.rejects(runWith([{ path: bigFile, name: "big.bin", kind: "upload" }]), /Kích thước tệp/);
    await assert.rejects(
      runWith(Array.from({ length: 9 }, () => ({ path: okFile, name: "ok.txt", kind: "upload" }))),
      /tối đa 8/,
    );
  } finally {
    rmSync(attachRoot, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("muse-inbound: attachment-only turn with empty prompt uses default Vietnamese prompt", async () => {
  const attachRoot = mkdtempSync(path.join(tmpdir(), "muse-empty-prompt-"));
  const sessionDir = path.join(attachRoot, "s-ep");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const okFile = path.join(sessionDir, "ok.txt");
  writeFileSync(okFile, "hello attachment");

  let capturedPrompt = "";
  let capturedAtts = null;
  try {
    const service = new MuseService({
      transport: {
        isConnected: () => true,
        async reload() {},
        async test() {
          return { ok: true, vmIdPrefix: "aa", latencyMs: 10, error: null };
        },
        async runTurn(req) {
          capturedPrompt = req.prompt;
          capturedAtts = req.attachments;
          return { threadId: "t-ep", text: "ok" };
        },
        close() {},
      },
      authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "", nodeId: "n" },
      attachmentsDirResolver: (sid) => path.join(attachRoot, sid),
    });

    await service.runTurn({
      sessionId: "s-ep",
      turnId: "turn-ep",
      node: "n",
      base: "demo",
      prompt: "   ",
      attachedContext: [{ path: okFile, name: "ok.txt", mimeType: "text/plain", kind: "upload" }],
      sf: { async fsRequest() { return { id: "1", ok: true }; } },
      emit: () => {},
      signal: AbortSignal.timeout(5_000),
      writable: false,
    });

    assert.match(capturedPrompt, /Phân tích các tệp đính kèm giúp mình\./);
    assert.equal(capturedAtts?.length, 1);
  } finally {
    rmSync(attachRoot, { recursive: true, force: true });
  }
});

test("multi-account Muse: parallel barrier across A & B, FIFO within A, hash-keyed lease isolation & scoped revoke/rotate", async () => {
  const cfgDir = mkdtempSync(path.join(tmpdir(), "muse-multi-cfg-"));
  const app = new Hono();
  const events = [];
  const activeByAcc = new Map();
  const seqByAcc = new Map();
  let bothRunningResolve;
  const bothRunning = new Promise((r) => { bothRunningResolve = r; });
  let releaseBarrier;
  const barrier = new Promise((r) => { releaseBarrier = r; });
  const leaseTokens = [];
  const turnOrderA = [];
  const invalidated = [];
  let busyHookAccount = null;

  const service = new MuseService({
    configDir: cfgDir,
    token: INITIAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    lifecycleHooks: {
      hasActiveTurnForAccount: (id) => busyHookAccount === id,
      onInvalidateAccountSessions: (id) => invalidated.push(id),
    },
    transportFactory: (accountId) => ({
      isConnected: () => true,
      async reload() {},
      async test() { return { ok: true, vmIdPrefix: accountId.slice(0, 4), latencyMs: 5, error: null }; },
      async runTurn(req, cb) {
        const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)?.[1];
        if (lt) leaseTokens.push(lt);
        const seq = (seqByAcc.get(accountId) ?? 0) + 1;
        seqByAcc.set(accountId, seq);
        activeByAcc.set(accountId, (activeByAcc.get(accountId) ?? 0) + 1);
        assert.equal(activeByAcc.get(accountId), 1, `account ${accountId} must stay 1-slot`);
        if (accountId === accA.id) turnOrderA.push(`start:${seq}`);
        if (seq === 1) {
          if (activeByAcc.get(accA.id) === 1 && activeByAcc.get(accB.id) === 1) {
            bothRunningResolve();
          }
          await barrier;
        }
        cb.onDelta?.(`ok:${accountId}:${seq}`);
        if (accountId === accA.id) turnOrderA.push(`end:${seq}`);
        activeByAcc.set(accountId, 0);
        return { threadId: `thread-${accountId}`, text: "done" };
      },
      close() {},
    }),
  });
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));

  const createA = await app.request("/api/muse/accounts", {
    method: "POST",
    headers: { host: HOST, "content-type": "application/json" },
    body: JSON.stringify({ label: "Acc A", cookie: "hatch_sess=cookie_secret_account_A_1111111" }),
  });
  assert.equal(createA.status, 201);
  const accA = (await createA.json()).account;

  const createB = await app.request("/api/muse/accounts", {
    method: "POST",
    headers: { host: HOST, "content-type": "application/json" },
    body: JSON.stringify({ label: "Acc B", cookie: "hatch_sess=cookie_secret_account_B_2222222" }),
  });
  assert.equal(createB.status, 201);
  const accB = (await createB.json()).account;

  const sf = { async fsRequest() { return { id: "1", ok: true, entries: [] }; } };
  const baseInput = (accountId, sessionId, turnId) => ({
    accountId,
    sessionId,
    turnId,
    node: "n",
    base: "demo",
    prompt: "hello",
    sf,
    emit: (e) => events.push(e),
    signal: AbortSignal.timeout(5_000),
    writable: false,
  });

  try {
    // 1. Parallel across A & B, while 2nd turn on A queues behind 1st turn on A
    const pA1 = service.runTurn(baseInput(accA.id, "s-a1", "t-a1"));
    const pB1 = service.runTurn(baseInput(accB.id, "s-b1", "t-b1"));
    await bothRunning;
    assert.equal(service.isBusy(accA.id), true);
    assert.equal(service.isBusy(accB.id), true);

    const statusDuring = await (await app.request("/api/muse/status", { headers: { host: HOST } })).json();
    assert.equal(statusDuring.leases.length, 2);
    for (const lt of leaseTokens) {
      assert.doesNotMatch(JSON.stringify(statusDuring), new RegExp(lt));
    }

    // Admission gate: PATCH rejected with 409 while busy
    const busyPatch = await app.request(`/api/muse/accounts/${accA.id}`, {
      method: "PATCH",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ cookie: "hatch_sess=new_cookie_during_turn_333333" }),
    });
    assert.equal(busyPatch.status, 409);

    const pA2 = service.runTurn(baseInput(accA.id, "s-a2", "t-a2"));
    releaseBarrier();
    await Promise.all([pA1, pB1, pA2]);
    assert.deepEqual(turnOrderA, ["start:1", "end:1", "start:2", "end:2"]);

    // 2. Empty revoke body returns 400
    const badRevoke = await app.request("/api/muse/lease/revoke", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(badRevoke.status, 400);

    // 3. Lifecycle hook busy (queued turn) returns 409
    busyHookAccount = accA.id;
    const queuedPatch = await app.request(`/api/muse/accounts/${accA.id}`, {
      method: "PATCH",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ cookie: "hatch_sess=new_cookie_queued_444444444" }),
    });
    assert.equal(queuedPatch.status, 409);
    busyHookAccount = null;

    // 4. Cookie change triggers onInvalidateAccountSessions
    const okPatch = await app.request(`/api/muse/accounts/${accA.id}`, {
      method: "PATCH",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ cookie: "hatch_sess=rotated_cookie_555555555555" }),
    });
    assert.equal(okPatch.status, 200);
    assert.ok(invalidated.includes(accA.id));

    // 5. rotateToken revokes all active leases & scoped revoke({ turnId }) kills only targeted lease
    let revokeHoldResolve;
    const revokeHold = new Promise((r) => { revokeHoldResolve = r; });
    const service2 = new MuseService({
      configDir: cfgDir,
      token: INITIAL_TOKEN,
      allowedHostSet: new Set([HOST]),
      transportFactory: () => ({
        isConnected: () => true,
        async reload() {},
        async test() { return { ok: true, vmIdPrefix: "aa", latencyMs: 1, error: null }; },
        async runTurn(req) {
          await new Promise((resolve, reject) => {
            if (req.signal.aborted) {
              reject(new Error("aborted"));
              return;
            }
            req.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            revokeHold.then(resolve);
          });
          return { threadId: "t-hold", text: "ok" };
        },
        close() {},
      }),
    });
    const app2 = new Hono();
    service2.registerApiRoutes(app2);
    const heldA = service2.runTurn(baseInput(accA.id, "s-h1", "t-h1")).catch((e) => e);
    const heldB = service2.runTurn(baseInput(accB.id, "s-h2", "t-h2")).catch((e) => e);
    await new Promise((r) => setTimeout(r, 20));
    const revokeOne = await app2.request("/api/muse/lease/revoke", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify({ turnId: "t-h1" }),
    });
    assert.equal(revokeOne.status, 200);
    assert.equal((await revokeOne.json()).revokedCount, 1);
    const resA = await heldA;
    assert.ok(resA instanceof Error);
    assert.equal(service2.isBusy(accB.id), true);
    service2.rotateToken();
    const resB = await heldB;
    assert.ok(resB instanceof Error);
    revokeHoldResolve();
    await service2.closeAll();
    await service.closeAll();
  } finally {
    rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("MuseAccountStore: legacy migration once, no resurrection on delete, corrupt fails loud, strict resolver", async () => {
  const { MuseAccountStore, MuseAccountNotFoundError, MuseStoreError } = await import("../../dist/agent/muse-store.js");
  const cfgDir = mkdtempSync(path.join(tmpdir(), "muse-store-test-"));
  try {
    writeFileSync(
      path.join(cfgDir, "muse-auth.json"),
      JSON.stringify({ cookie: "hatch_sess=legacy_cookie_secret_999999", proxyUrl: "" }),
      { mode: 0o600 },
    );
    const store1 = new MuseAccountStore({ configDir: cfgDir });
    const migrated = store1.listAccounts();
    assert.equal(migrated.length, 1);
    assert.equal(migrated[0].id, "default");
    assert.throws(() => store1.resolveAccountForRequest("missing-id"), MuseAccountNotFoundError);

    store1.deleteAccount("default");
    // Recreating store must NOT resurrect legacy muse-auth.json
    const store2 = new MuseAccountStore({ configDir: cfgDir });
    assert.equal(store2.listAccounts().length, 0);
    assert.equal(store2.resolveAccountForRequest(undefined), null);

    // Corrupt registry fails loud
    writeFileSync(path.join(cfgDir, "muse-accounts.json"), "{broken json", { mode: 0o600 });
    assert.throws(() => new MuseAccountStore({ configDir: cfgDir }), MuseStoreError);
  } finally {
    rmSync(cfgDir, { recursive: true, force: true });
  }
});

test("multi-account Muse: handover fail-closed secret check & subagent arg redaction", async () => {
  const secretVal = "sk-live-super-secret-value-1234567890";
  const spawnedArgs = [];
  let capturedPrompt = "";
  const serviceRed = new MuseService({
    token: INITIAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    redactContext: {
      getExactSecrets: () => [{ label: "API_KEY", value: secretVal }],
      getCustomPatterns: () => [],
    },
    authConfig: { cookie: "hatch_sess=cookie_redact_test_222222222", proxyUrl: "", nodeId: "n" },
    transport: {
      isConnected: () => true,
      async reload() {},
      async test() { return { ok: true, vmIdPrefix: "aa", latencyMs: 1, error: null }; },
      async runTurn(req) {
        capturedPrompt = req.prompt;
        const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)?.[1];
        const app = new Hono();
        serviceRed.registerApiRoutes(app);
        app.all("/muse-mcp", (c) => serviceRed.handleMcpRequest(c));
        await app.request("/muse-mcp", {
          method: "POST",
          headers: {
            host: HOST,
            authorization: `Bearer ${INITIAL_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "spawn_subagent",
              arguments: {
                leaseToken: lt,
                role: `role ${secretVal}`,
                title: `title ${secretVal}`,
                prompt: `do work with ${secretVal}`,
              },
            },
          }),
        });
        return { threadId: "t-red", text: "ok" };
      },
      close() {},
    },
    subagentManager: {
      async listValidModels() { return []; },
      async spawnSubagent(_ctx, args) {
        spawnedArgs.push(args);
        return { subagentId: "s1", status: "running", role: args.role, permissionMode: "acceptEdits" };
      },
      async sendToSubagent() { return { ok: true, subagentId: "s1", delivery: "queued" }; },
      listSubagents() { return []; },
      readSubagent() { return {}; },
      async stopSubagent() { return { ok: true, subagentId: "s1" }; },
      async closeSubagent() { return { ok: true, subagentId: "s1" }; },
    },
  });

  await serviceRed.runTurn({
    sessionId: "s-red",
    turnId: "t-red",
    node: "n",
    base: "demo",
    prompt: "continue",
    handoverContext: `Prior output leaked ${secretVal} and leaseToken: 0123456789abcdef0123456789abcdef`,
    sf: { async fsRequest() { return { id: "1", ok: true }; } },
    emit: () => {},
    signal: AbortSignal.timeout(5_000),
    writable: false,
  });
  assert.doesNotMatch(capturedPrompt, new RegExp(secretVal));
  assert.doesNotMatch(capturedPrompt, /0123456789abcdef0123456789abcdef/);
  assert.equal(spawnedArgs.length, 1);
  assert.doesNotMatch(spawnedArgs[0].role, new RegExp(secretVal));
  assert.doesNotMatch(spawnedArgs[0].title, new RegExp(secretVal));
  assert.doesNotMatch(spawnedArgs[0].prompt, new RegExp(secretVal));
  await serviceRed.closeAll();
});

test("Muse skill tools: skill_list/skill_read/skill_read_file enforce leaseToken, disabled gate, strict redaction, and subagent read access", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "ts-muse-skills-"));
  const agentsDir = path.join(root, ".agents");
  const skillDir = path.join(agentsDir, "skills", "muse-guide");
  mkdirSync(path.join(skillDir, "references"), { recursive: true });
  const secretVal = "sk-muse-skill-leak-0123456789abcdef";
  writeFileSync(
    path.join(skillDir, "SKILL.md"),
    `---\nname: muse-guide\ndescription: Guide for Muse\n---\nGuide body with ${secretVal}`,
    "utf8",
  );
  writeFileSync(
    path.join(skillDir, "references", "extra.md"),
    `Extra ref with ${secretVal}`,
    "utf8",
  );
  const prevAgents = process.env.STUDIO_AGENTS_DIR;
  process.env.STUDIO_AGENTS_DIR = agentsDir;
  let skillsEnabled = true;
  let turnHook = async () => ({ threadId: "t1", text: "ok" });
  const service = new MuseService({
    token: INITIAL_TOKEN,
    authConfig: { cookie: "hatch_sess=valid_cookie_value_1234567890" },
    redactContext: { getExactSecrets: () => [{ value: secretVal, mask: "[REDACTED_EXACT]" }] },
    getStoredConfig: () => ({
      authMode: "token",
      defaultModel: "glm-5.3",
      maxConcurrentAgents: 2,
      openCodeServerUrl: "http://127.0.0.1:4096",
      acpCommand: "qwen",
      acpArgs: "--acp",
      mcpPrefs: { "global:studio_skills": { enabled: skillsEnabled } },
    }),
    transport: {
      isConnected: () => true,
      async reload() {},
      async test() { return { ok: true, vmIdPrefix: "aa", latencyMs: 1, error: null }; },
      async runTurn(req) { return turnHook(req); },
      close() {},
    },
  });
  const app = new Hono();
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));
  const token = INITIAL_TOKEN;
  const mcpCall = (body) =>
    app.request("/muse-mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  try {
    let capturedPrompt = "";
    turnHook = async (req) => {
      capturedPrompt = req.prompt;
      const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];
      // L4: When enabled, tools/list advertises the 3 skill tools
      const enabledList = await (await mcpCall({ jsonrpc: "2.0", id: 10, method: "tools/list" })).json();
      assert.ok(enabledList.result.tools.some((t) => t.name === "skill_read"));

      // Allowed even for Muse subagent!
      const listRes = await (await mcpCall({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "skill_list", arguments: { leaseToken: lt, kind: "skills" } },
      })).json();
      assert.equal(listRes.result.isError, false);
      assert.ok(listRes.result.content[0].text.includes("muse-guide"));

      const readRes = await (await mcpCall({
        jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "skill_read", arguments: { leaseToken: lt, name: "muse-guide" } },
      })).json();
      assert.equal(readRes.result.isError, false);
      assert.doesNotMatch(readRes.result.content[0].text, new RegExp(secretVal));
      assert.match(readRes.result.content[0].text, /Guide body/);

      const refRes = await (await mcpCall({
        jsonrpc: "2.0", id: 3, method: "tools/call",
        params: { name: "skill_read_file", arguments: { leaseToken: lt, name: "muse-guide", path: "references/extra.md" } },
      })).json();
      assert.equal(refRes.result.isError, false);
      assert.doesNotMatch(refRes.result.content[0].text, new RegExp(secretVal));
      assert.match(refRes.result.content[0].text, /Extra ref/);

      // Cannot pass extra scope override arguments
      const badOverride = await (await mcpCall({
        jsonrpc: "2.0", id: 4, method: "tools/call",
        params: { name: "skill_list", arguments: { leaseToken: lt, projectPath: "/etc" } },
      })).json();
      assert.equal(badOverride.result.isError, true);

      // Disabled studio_skills gate blocks skill tools AND removes them from tools/list (L4)
      skillsEnabled = false;
      const disabledList = await (await mcpCall({ jsonrpc: "2.0", id: 11, method: "tools/list" })).json();
      assert.equal(disabledList.result.tools.some((t) => t.name === "skill_read"), false);
      const disabledRes = await (await mcpCall({
        jsonrpc: "2.0", id: 5, method: "tools/call",
        params: { name: "skill_list", arguments: { leaseToken: lt } },
      })).json();
      assert.equal(disabledRes.result.isError, true);
      assert.match(disabledRes.result.content[0].text, /disabled/i);
      return { threadId: "t-skill", text: "ok" };
    };
    await service.runTurn({
      sessionId: "s-skill",
      turnId: "t-skill",
      node: "n",
      base: "demo",
      projectId: "p-1",
      prompt: "check skills",
      workspaceSkillsContext: `INDEX WITH ${secretVal}`,
      activatedSkillsContext: `ACTIVE WITH ${secretVal}`,
      sf: { async fsRequest(n, req) { return { id: req.id, ok: false, error: "no such file or directory" }; } },
      emit: () => {},
      signal: AbortSignal.timeout(5_000),
      writable: false,
      isSubagent: true,
    });
    // L5: Assert captured transport prompt itself is completely scrubbed of secretVal
    assert.doesNotMatch(capturedPrompt, new RegExp(secretVal));
    // L4: Disabled modeInstruction must not advertise skill_list/skill_read/skill_read_file
    turnHook = async (req) => {
      capturedPrompt = req.prompt;
      return { threadId: "t-skill-off", text: "ok" };
    };
    await service.runTurn({
      sessionId: "s-skill-off",
      turnId: "t-skill-off",
      node: "n",
      base: "demo",
      projectId: "p-1",
      prompt: "hello without skills",
      sf: { async fsRequest(n, req) { return { id: req.id, ok: false, error: "no such file or directory" }; } },
      emit: () => {},
      signal: AbortSignal.timeout(5_000),
      writable: false,
      isSubagent: true,
    });
    assert.doesNotMatch(capturedPrompt, /skill_list|skill_read|skill_read_file/);
  } finally {
    if (prevAgents === undefined) delete process.env.STUDIO_AGENTS_DIR;
    else process.env.STUDIO_AGENTS_DIR = prevAgents;
    await service.closeAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test("muse-sandbox: arg validator, hardened docker command builder, and output redactor/truncator", () => {
  // Valid offline dev commands
  assert.deepEqual(validateMuseSandboxArgs("pnpm", ["typecheck"]), { ok: true });
  assert.deepEqual(validateMuseSandboxArgs("pnpm", ["--filter", "@studio/server", "test"]), { ok: true });
  assert.deepEqual(validateMuseSandboxArgs("npm", ["run", "build", "--", "--flag"]), { ok: true });
  assert.deepEqual(validateMuseSandboxArgs("pnpm", ["config", "get", "registry"]), { ok: true });

  // Rejected unsafe args
  assert.equal(validateMuseSandboxArgs("pnpm", ["publish"]).ok, false);
  assert.equal(validateMuseSandboxArgs("npm", ["login"]).ok, false);
  assert.equal(validateMuseSandboxArgs("pnpm", ["config", "set", "registry", "https://evil"]).ok, false);
  assert.equal(validateMuseSandboxArgs("pnpm", ["test\nrm -rf /"]).ok, false);
  assert.equal(validateMuseSandboxArgs("pnpm", ["--cwd=/etc", "test"]).ok, false);
  assert.equal(validateMuseSandboxArgs("pnpm", ["-C", "../other", "test"]).ok, false);
  assert.equal(validateMuseSandboxArgs("pnpm", ["-C../etc", "test"]).ok, false);
  assert.equal(validateMuseSandboxArgs("pnpm", ["--prefix", "/var/lib", "run", "test"]).ok, false);
  assert.equal(validateMuseSandboxArgs("pnpm", ["--cwd", "apps/server", "typecheck"]).ok, true);
  assert.equal(validateMuseSandboxArgs("pnpm", ["--cwd", "/workspace/apps/server", "typecheck"]).ok, true);
  assert.equal(validateMuseSandboxArgs("pnpm", ["--cwd", "/workspace/../etc", "typecheck"]).ok, false);

  const cmd = buildMuseSandboxDockerCommand({
    containerName: "studio-muse-sbx-deadbeef",
    image: "studio-muse-sandbox:node22",
    bin: "pnpm",
    args: ["--filter", "@studio/server", "test"],
    subCwd: "apps/server",
    timeoutSec: 60,
  });
  assert.match(cmd, /--network=none/);
  assert.match(cmd, /--read-only/);
  assert.match(cmd, /--cap-drop=ALL/);
  assert.match(cmd, /--security-opt=no-new-privileges:true/);
  assert.match(cmd, /\[\[ "\$base_lc" == "\.git" \]\]/);
  assert.match(cmd, /-v "\$entry:\/workspace\/\$rel:ro"/);
  assert.match(cmd, /node_modules\/\.pnpm:\/workspace\/node_modules\/\.pnpm:ro/);
  assert.match(cmd, /\/dev\/null:\/workspace\/\$rel:ro/);
  assert.match(cmd, /type=tmpfs,dst=\/workspace\/\$rel,readonly,tmpfs-size=1m/);
  assert.match(cmd, /\*'\.pem'/);
  assert.match(cmd, /'id_rsa\.'\*/);
  assert.match(cmd, /trap cleanup EXIT INT TERM/);
  assert.match(cmd, /docker rm -f "\$CNAME"/);
  assert.match(cmd, /DOCKER_USER="\$\(id -u\):\$\(id -g\)"/);
  assert.match(cmd, /name=rootless/);
  assert.match(cmd, /DOCKER_USER="0:0"/);
  assert.match(cmd, /--user "\$DOCKER_USER"/);
  assert.match(cmd, /npm_config_manage_package_manager_versions=false/);
  assert.match(cmd, /'pnpm' '--filter' '@studio\/server' 'test'/);

  // Output redaction & truncation
  const huge = `${"A".repeat(10_000)} token=sk-proj-1234567890abcdefghijklmnop ${"Z".repeat(20_000)}`;
  const formatted = formatMuseSandboxOutput(huge);
  assert.equal(formatted.truncated, true);
  assert.ok(formatted.redactedCount >= 1);
  assert.doesNotMatch(formatted.output, /sk-proj-1234567890abcdefghijklmnop/);
  assert.match(formatted.output, /\.\.\.\[truncated \d+ chars\]\.\.\./);
  assert.ok(formatted.output.endsWith("Z".repeat(100)));
});

test("muse-sandbox: autoApproveWrites executes edit/batch/write/mkdir/delete without approvals & node_sandbox_exec enforces guards", async () => {
  const { app, mcpCall, runTurn, setTurnHook, files, fsCalls, execCalls } = createTestHarness();
  files.set("demo/multi.txt", "alpha\nbeta\ngamma\n");
  files.set("demo/secret.ts", "const ok = 1;\nconst API_KEY = \"super_secret_value_12345\";\nconst end = 2;\n");

  let capturedPrompt = "";
  let sandboxExecCalls = 0;
  let fakeIsWindows = false;
  const customSf = {
    async fsRequest(node, req) {
      fsCalls.push({ node, req });
      if (req.op === "read") {
        const content = files.get(req.path);
        if (content === undefined) return { id: req.id, ok: false, error: "no such file or directory" };
        return { id: req.id, ok: true, content_b64: Buffer.from(content, "utf8").toString("base64") };
      }
      if (req.op === "write") {
        const decoded = Buffer.from(req.content_b64, "base64").toString("utf8");
        files.set(req.path, decoded);
        return { id: req.id, ok: true, sha256: createHash("sha256").update(decoded).digest("hex") };
      }
      if (req.op === "edit") {
        let content = files.get(req.path) ?? "";
        let replacements = 0;
        for (const e of req.edits ?? []) {
          if (e.replace_all) {
            const parts = content.split(e.old_string);
            replacements += parts.length - 1;
            content = parts.join(e.new_string);
          } else {
            const idx = content.indexOf(e.old_string);
            if (idx === -1) return { id: req.id, ok: false, error: "old_string not found" };
            replacements += 1;
            content = `${content.slice(0, idx)}${e.new_string}${content.slice(idx + e.old_string.length)}`;
          }
        }
        files.set(req.path, content);
        return { id: req.id, ok: true, sha256: createHash("sha256").update(content).digest("hex"), replacements };
      }
      if (req.op === "mkdir") return { id: req.id, ok: true };
      if (req.op === "list") return { id: req.id, ok: false, error: "not a directory" };
      if (req.op === "delete") {
        files.delete(req.path);
        return { id: req.id, ok: true };
      }
      return { id: req.id, ok: false, error: "unsupported" };
    },
    async getNode() {
      return { os: fakeIsWindows ? "windows" : "linux", platform: fakeIsWindows ? "windows" : "linux" };
    },
    async exec(_node, command) {
      sandboxExecCalls += 1;
      execCalls.push({ command });
      return { exitCode: 0, output: "ok sk-proj-9999999999abcdefghij" };
    },
  };

  setTurnHook(async (req) => {
    capturedPrompt = req.prompt;
    const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];

    // 1. node_edit_batch succeeds without approval modal
    const batchRes = await (await mcpCall({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "node_edit_batch",
        arguments: {
          leaseToken: lt,
          path: "multi.txt",
          edits: [
            { oldString: "alpha", newString: "ALPHA" },
            { oldString: "gamma", newString: "GAMMA" },
          ],
        },
      },
    })).json();
    assert.equal(batchRes.result.isError, false);
    assert.equal(files.get("demo/multi.txt"), "ALPHA\nbeta\nGAMMA\n");

    // 2. node_edit_batch refuses secret lines & [REDACTED] markers
    const secretBatch = await (await mcpCall({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "node_edit_batch",
        arguments: {
          leaseToken: lt,
          path: "secret.ts",
          edits: [
            { oldString: "const ok = 1;", newString: "const ok = 2;" },
            { oldString: "super_secret_value_12345", newString: "leaked" },
          ],
        },
      },
    })).json();
    assert.equal(secretBatch.result.isError, true);
    assert.match(secretBatch.result.content[0].text, /redacted secrets/i);
    assert.match(files.get("demo/secret.ts"), /const ok = 1;/);

    const markerBatch = await (await mcpCall({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "node_edit_batch",
        arguments: {
          leaseToken: lt,
          path: "multi.txt",
          edits: [{ oldString: "beta", newString: "[REDACTED_SECRET]" }],
        },
      },
    })).json();
    assert.equal(markerBatch.result.isError, true);

    // 3. node_write, node_mkdir, node_delete, node_edit run without queuing approvals
    const wRes = await (await mcpCall({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "node_write", arguments: { leaseToken: lt, path: "tmp.txt", content: "hello" } },
    })).json();
    assert.equal(wRes.result.isError, false);
    const eRes = await (await mcpCall({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "node_edit", arguments: { leaseToken: lt, path: "tmp.txt", oldString: "hello", newString: "world" } },
    })).json();
    assert.equal(eRes.result.isError, false);
    const mRes = await (await mcpCall({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "node_mkdir", arguments: { leaseToken: lt, path: "sub" } },
    })).json();
    assert.equal(mRes.result.isError, false);
    const dRes = await (await mcpCall({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "node_delete", arguments: { leaseToken: lt, path: "tmp.txt" } },
    })).json();
    assert.equal(dRes.result.isError, false);
    assert.equal(files.has("demo/tmp.txt"), false);
    const pendingApp = await (await app.request("/api/muse/s1/approvals", { headers: { host: HOST } })).json();
    assert.equal(pendingApp.approval, null);

    // 4. node_sandbox_exec runs hardened docker command & redacts output
    const sbxOk = await (await mcpCall({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "node_sandbox_exec", arguments: { leaseToken: lt, bin: "pnpm", args: ["typecheck"], cwd: "apps" } },
    })).json();
    assert.equal(sbxOk.result.isError, false);
    const sbxPayload = JSON.parse(sbxOk.result.content[0].text);
    assert.equal(sbxPayload.ok, true);
    assert.equal(sbxPayload.exitCode, 0);
    assert.doesNotMatch(sbxPayload.output, /sk-proj-9999999999abcdefghij/);
    assert.match(sbxPayload.output, /\[REDACTED_SECRET\]/);
    assert.equal(sandboxExecCalls, 1);

    // 5. Rejects non-npm/pnpm and Windows node
    const badBin = await (await mcpCall({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "node_sandbox_exec", arguments: { leaseToken: lt, bin: "bash", args: ["-c", "id"] } },
    })).json();
    assert.equal(badBin.result.isError, true);

    fakeIsWindows = true;
    const winRes = await (await mcpCall({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "node_sandbox_exec", arguments: { leaseToken: lt, bin: "pnpm", args: ["typecheck"] } },
    })).json();
    assert.equal(winRes.result.isError, true);
    assert.match(winRes.result.content[0].text, /Windows/i);
    fakeIsWindows = false;

    return { threadId: "t-sbx", text: "ok" };
  });

  await runTurn({
    sf: customSf,
    writable: true,
    autoApproveWrites: true,
    sandboxExec: true,
  });
  assert.match(capturedPrompt, /mode: sandbox/);
  assert.match(capturedPrompt, /node_sandbox_exec/);
  assert.match(capturedPrompt, /~\/USER\.md/);

  // Plan mode & subagent leases strictly block edit_batch and sandbox_exec
  setTurnHook(async (req) => {
    const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];
    const b1 = await (await mcpCall({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "node_edit_batch", arguments: { leaseToken: lt, path: "multi.txt", edits: [{ oldString: "a", newString: "b" }] } },
    })).json();
    assert.equal(b1.result.isError, true);
    const b2 = await (await mcpCall({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "node_sandbox_exec", arguments: { leaseToken: lt, bin: "pnpm", args: ["test"] } },
    })).json();
    assert.equal(b2.result.isError, true);
    return { threadId: "t-plan", text: "ok" };
  });
  await runTurn({ sf: customSf, writable: false, autoApproveWrites: false, sandboxExec: false });
  await runTurn({ sf: customSf, writable: true, autoApproveWrites: true, sandboxExec: true, isSubagent: true });
});

test("muse-mcp: node_pull_attachment pulls binary files <=10MB in plan mode and enforces path/size/sf guards", async () => {
  const attachRoot = mkdtempSync(path.join(tmpdir(), "muse-pull-attach-"));
  const apkBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xde, 0xad, 0xbe, 0xef]);
  const apkPath = "demo/app/build/outputs/apk/release/app-release.apk";
  const tooBigPath = "demo/dist/too-big.apk";
  const truncPath = "demo/dist/trunc.apk";
  const legBinPath = "demo/dist/leg-bin.apk";
  const leg4mPath = "demo/dist/leg-4m.apk";
  const fsCalls = [];
  let turnHook = null;

  const customSf = {
    async fsRequest(_node, req) {
      fsCalls.push(req);
      if (req.op === "read") {
        if (req.path === apkPath) {
          return { id: "1", ok: true, content_b64: apkBytes.toString("base64") };
        }
        if (req.path === tooBigPath) {
          return { id: "1", ok: true, content_b64: Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64") };
        }
        if (req.path === truncPath) {
          return { id: "1", ok: true, truncated: true, content_b64: apkBytes.toString("base64") };
        }
        if (req.path === legBinPath) {
          return { id: "1", ok: false, error: "file appears to be binary" };
        }
        if (req.path === leg4mPath) {
          return { id: "1", ok: false, error: "file size exceeds 4194304 bytes" };
        }
        return { id: "1", ok: false, error: "ENOENT: file not found" };
      }
      return { id: "1", ok: false, error: "unsupported" };
    },
    async getNode() {
      return { id: "n", os: "linux", platform: "linux/amd64" };
    },
  };

  try {
    assert.equal(MUSE_TOOL_NAMES.includes("node_pull_attachment"), true);
    assert.equal(MUSE_READ_ONLY_TOOL_NAMES.includes("node_pull_attachment"), true);

    const service = new MuseService({
      sf: customSf,
      transport: {
        isConnected: () => true,
        async reload() {},
        async test() {
          return { ok: true, vmIdPrefix: "aa", latencyMs: 10, error: null };
        },
        async runTurn(req, cb) {
          cb.onThread?.(req.threadId || "thread-pull-1");
          if (turnHook) return turnHook(req, cb);
          return { threadId: "thread-pull-1", text: "ok" };
        },
        close() {},
      },
      token: INITIAL_TOKEN,
      authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "", nodeId: "n" },
      allowedHostSet: new Set([HOST]),
      attachmentsDirResolver: (sid) => path.join(attachRoot, sid),
    });

    const app = new Hono();
    service.registerApiRoutes(app);
    app.all("/muse-mcp", (c) => service.handleMcpRequest(c));
    const mcpCall = async (body) =>
      app.request("/muse-mcp", {
        method: "POST",
        headers: {
          host: HOST,
          "content-type": "application/json",
          authorization: `Bearer ${INITIAL_TOKEN}`,
        },
        body: JSON.stringify(body),
      });

    let planPrompt = "";
    turnHook = async (req) => {
      planPrompt = req.prompt;
      const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];

      // 1. Valid binary APK pull in plan mode
      const okRpc = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "node_pull_attachment",
            arguments: {
              leaseToken: lt,
              path: "app/build/outputs/apk/release/app-release.apk",
              label: "VPN Release [v1.1]",
            },
          },
        })
      ).json();
      assert.equal(okRpc.result.isError, false);
      const okText = okRpc.result.content[0].text;
      assert.doesNotMatch(okText, new RegExp(apkBytes.toString("base64").replace(/[+/=]/g, "\\$&")));
      const payload = JSON.parse(okText);
      assert.equal(payload.ok, true);
      assert.equal(payload.name, "app-release.apk");
      assert.equal(payload.mimeType, "application/vnd.android.package-archive");
      assert.equal(payload.size, apkBytes.byteLength);
      assert.match(payload.url, /^\/api\/sessions\/s-pull\/attachments\/[0-9a-f]{8}-app-release\.apk$/);
      assert.equal(payload.markdown, `[VPN Release v1.1](${payload.url})`);
      assert.deepEqual(fsCalls.at(-1), { op: "read", path: apkPath, allow_binary: true });

      const savedPath = path.join(attachRoot, "s-pull", payload.storedName);
      assert.deepEqual(readFileSync(savedPath), apkBytes);
      assert.equal(statSync(savedPath).mode & 0o777, 0o600);

      // 2. Sensitive paths rejected BEFORE calling sf.fsRequest
      const countBeforeSensitive = fsCalls.length;
      for (const badPath of [
        ".env",
        "signing/release.keystore",
        "certs/server.pem",
        "config.json",
        "studio.db",
      ]) {
        const res = await (
          await mcpCall({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "node_pull_attachment", arguments: { leaseToken: lt, path: badPath } },
          })
        ).json();
        assert.equal(res.result.isError, true, `expected blocked: ${badPath}`);
      }
      assert.equal(fsCalls.length, countBeforeSensitive);

      // 3. Traversal / out-of-project paths rejected BEFORE calling sf.fsRequest
      for (const travPath of ["../outside.apk", "/tmp/outside.apk"]) {
        const res = await (
          await mcpCall({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "node_pull_attachment", arguments: { leaseToken: lt, path: travPath } },
          })
        ).json();
        assert.equal(res.result.isError, true, `expected traversal blocked: ${travPath}`);
      }
      assert.equal(fsCalls.length, countBeforeSensitive);

      // 4. Oversize (>10MB) and truncated responses rejected without writing files
      const filesBeforeOver = readdirSync(path.join(attachRoot, "s-pull"));
      for (const bigPath of ["dist/too-big.apk", "dist/trunc.apk"]) {
        const res = await (
          await mcpCall({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "node_pull_attachment", arguments: { leaseToken: lt, path: bigPath } },
          })
        ).json();
        assert.equal(res.result.isError, true, `expected reject: ${bigPath}`);
        assert.match(res.result.content[0].text, /10 MB/);
      }
      assert.deepEqual(readdirSync(path.join(attachRoot, "s-pull")), filesBeforeOver);

      // 5. Legacy sf errors return actionable hints
      const legBinRes = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "node_pull_attachment", arguments: { leaseToken: lt, path: "dist/leg-bin.apk" } },
        })
      ).json();
      assert.equal(legBinRes.result.isError, true);
      assert.match(legBinRes.result.content[0].text, /v1\.4\.5/);

      const leg4mRes = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "node_pull_attachment", arguments: { leaseToken: lt, path: "dist/leg-4m.apk" } },
        })
      ).json();
      assert.equal(leg4mRes.result.isError, true);
      assert.match(leg4mRes.result.content[0].text, /v1\.5\.4/);

      // 6. node_read on binary APK hints node_pull_attachment
      const readBinRes = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "node_read", arguments: { leaseToken: lt, path: "app/build/outputs/apk/release/app-release.apk" } },
        })
      ).json();
      assert.equal(readBinRes.result.isError, true);
      assert.match(readBinRes.result.content[0].text, /node_pull_attachment/);

      return { threadId: "thread-pull-1", text: "ok" };
    };

    await service.runTurn({
      sessionId: "s-pull",
      turnId: "t-pull-plan",
      node: "n",
      base: "demo",
      projectName: "demo",
      prompt: "đưa t cái app",
      sf: customSf,
      emit: () => {},
      signal: AbortSignal.timeout(5_000),
      writable: false,
    });
    assert.match(planPrompt, /node_pull_attachment/);

    let sandboxPrompt = "";
    turnHook = async (req) => {
      sandboxPrompt = req.prompt;
      return { threadId: "thread-pull-2", text: "ok" };
    };
    await service.runTurn({
      sessionId: "s-pull-sbx",
      turnId: "t-pull-sbx",
      node: "n",
      base: "demo",
      projectName: "demo",
      prompt: "build và đưa t cái app",
      sf: customSf,
      emit: () => {},
      signal: AbortSignal.timeout(5_000),
      writable: true,
      autoApproveWrites: true,
      sandboxExec: true,
    });
    assert.match(sandboxPrompt, /node_pull_attachment/);
  } finally {
    rmSync(attachRoot, { recursive: true, force: true });
  }
});

test("muse-title: MuseTitleTagExtractor strips tag across arbitrary splits, multi-bubble, rejects secrets/sentences, zero-loss on normal text", async () => {
  // 1. Char-by-char split on first line
  const ex1 = new MuseTitleTagExtractor();
  const sample1 = "[[STUDIO_TITLE: Audit giao diện app VPN]]\n\nTao kiểm tra repo ngay.";
  let text1 = "";
  const titles1 = [];
  for (const ch of sample1) {
    const r = ex1.push(ch);
    text1 += r.text;
    if (r.title) titles1.push(r.title);
  }
  const f1 = ex1.finish();
  text1 += f1.text;
  if (f1.title) titles1.push(f1.title);
  assert.deepEqual(titles1, ["Audit giao diện app VPN"]);
  assert.equal(ex1.getTitle(), "Audit giao diện app VPN");
  assert.equal(text1, "Tao kiểm tra repo ngay.");

  // 2. Leading blank lines before tag + indentation preserved on first content line
  const ex2 = new MuseTitleTagExtractor();
  const p2 = ex2.push("\n [[STUDIO_TITLE: fix bug]]\n  const x = 1;");
  const f2 = ex2.finish();
  assert.equal(p2.title, "Fix bug");
  assert.equal(p2.text + f2.text, "  const x = 1;");

  // 3. Multi-bubble: extracts ONLY first title, strips BOTH tags cleanly
  const ex3 = new MuseTitleTagExtractor();
  const b1 = ex3.push("Đang check repo...");
  const b2 = ex3.push("\n\n[[STUDIO_TITLE: Audit UI app]]\nXong rồi.");
  const b3 = ex3.push("\n\n[[STUDIO_TITLE: Second ignored]]\nThêm nữa.");
  const f3 = ex3.finish();
  assert.equal(b1.title, undefined);
  assert.equal(b2.title, "Audit UI app");
  assert.equal(b3.title, undefined);
  assert.equal(ex3.getTitle(), "Audit UI app");
  assert.equal(b1.text + b2.text + b3.text + f3.text, "Đang check repo...\n\nXong rồi.\n\nThêm nữa.");

  // 4. Normal text with brackets without any tag -> 100% lossless, no title
  const ex4 = new MuseTitleTagExtractor();
  const n1 = ex4.push("[link](url) và arr[0] [");
  const n2 = ex4.push("x]");
  const f4 = ex4.finish();
  assert.equal(ex4.getTitle(), null);
  assert.equal(n1.text + n2.text + f4.text, "[link](url) và arr[0] [x]");

  // 5. Malformed/unclosed tag -> fails open cleanly, no hang, no title
  const ex5 = new MuseTitleTagExtractor();
  const m1 = ex5.push("[[STUDIO_TITLE: forgot close\nHello");
  const f5 = ex5.finish();
  assert.equal(ex5.getTitle(), null);
  assert.equal(m1.text + f5.text, "[[STUDIO_TITLE: forgot close\nHello");

  // 6. Overlong sentence inside tag (>10 words / >60 chars) -> tag stripped, title rejected
  const ex6 = new MuseTitleTagExtractor();
  const longTitle = "Đây là một câu trả lời rất dài vượt quá mười từ và sáu mươi ký tự nên phải bị từ chối";
  const o1 = ex6.push(`[[STUDIO_TITLE: ${longTitle}]]\nNội dung chính.`);
  const f6 = ex6.finish();
  assert.equal(ex6.getTitle(), null);
  assert.equal(o1.title, undefined);
  assert.equal(o1.text + f6.text, "Nội dung chính.");

  // 7. Secret inside tag via full runTurn (StreamingRedactor runs before MuseTitleTagExtractor)
  const { events, setTurnHook, runTurn } = createTestHarness();
  const titlesSeen = [];
  setTurnHook(async (_req, cb) => {
    cb.onDelta?.("[[STUDIO_TITLE: key sk-proj-12345");
    cb.onDelta?.("67890abcdefghij]]\nOk.");
    return { threadId: "t-secret-title", text: "" };
  });
  await runTurn({
    requestSessionTitle: true,
    onSessionTitle: (t) => titlesSeen.push(t),
  });
  const secretVisible = events.filter((e) => e.type === "text_delta").map((e) => e.delta).join("");
  assert.equal(secretVisible, "Ok.");
  assert.deepEqual(titlesSeen, []);
});

test("muse-title: runTurn injects Turn #1 tag instruction, strips tag from text_delta, calls onSessionTitle, and skips on Turn #2 / subagent", async () => {
  const { events, setTurnHook, runTurn } = createTestHarness();
  const prompts = [];
  const titlesSeen = [];

  setTurnHook(async (req, cb) => {
    prompts.push(req.prompt);
    cb.onDelta?.("[[STUDIO_TITLE: ");
    cb.onDelta?.("audit giao diện app]]\n\n");
    cb.onDelta?.("Tao bắt đầu đọc source.");
    return { threadId: "t-title-1", text: "" };
  });
  await runTurn({
    requestSessionTitle: true,
    onSessionTitle: (t) => titlesSeen.push(t),
  });
  assert.match(prompts[0], /\[\[STUDIO_TITLE:/);
  assert.deepEqual(titlesSeen, ["Audit giao diện app"]);
  assert.equal(
    events.filter((e) => e.type === "text_delta").map((e) => e.delta).join(""),
    "Tao bắt đầu đọc source.",
  );

  // Turn #2 (requestSessionTitle: false) and subagent leave literal tag untouched and inject no instruction
  for (const overrides of [
    { requestSessionTitle: false },
    { requestSessionTitle: true, isSubagent: true },
  ]) {
    const h = createTestHarness();
    let seenPrompt = "";
    const seenTitles = [];
    h.setTurnHook(async (req, cb) => {
      seenPrompt = req.prompt;
      cb.onDelta?.("[[STUDIO_TITLE: literal]]\nHello");
      return { threadId: "t-title-skip", text: "" };
    });
    await h.runTurn({
      ...overrides,
      onSessionTitle: (t) => seenTitles.push(t),
    });
    assert.doesNotMatch(seenPrompt, /\[\[STUDIO_TITLE:/);
    assert.deepEqual(seenTitles, []);
    assert.equal(
      h.events.filter((e) => e.type === "text_delta").map((e) => e.delta).join(""),
      "[[STUDIO_TITLE: literal]]\nHello",
    );
  }
});

test("muse-quickwins: node_grep defaults to RE2 regex with literal fallback, skips build/cache dirs while preserving targeted apk glob, and node_edit_batch clarifies atomic failure", async () => {
  const cleanText = "line one\nline two\n";
  const secretText = 'const safe = 1;\nconst API_KEY = "real_secret_123456789";\nconst end = 2;\n';
  const files = new Map([
    ["demo/src/main.kt", "NEEDLE_OK\n"],
    ["demo/app/build/gen.kt", "NEEDLE_OK\n"],
    ["demo/app/build/outputs/apk/release/app-release.apk", "APK"],
    ["demo/.gradle/cache.txt", "NEEDLE_OK\n"],
    ["demo/.cxx/a.cpp", "NEEDLE_OK\n"],
    ["demo/target/debug/a.rs", "NEEDLE_OK\n"],
    ["demo/__pycache__/a.py", "NEEDLE_OK\n"],
    ["demo/.venv/a.py", "NEEDLE_OK\n"],
    ["demo/.idea/a.xml", "NEEDLE_OK\n"],
    ["demo/clean.txt", cleanText],
    ["demo/secret.txt", secretText],
  ]);
  const grepCalls = [];
  const customSf = {
    async fsRequest(_node, req) {
      if (req.op === "tree") {
        return {
          id: "1",
          ok: true,
          entries: [...files.keys()].map((p) => ({
            name: p.split("/").pop(),
            path: p,
            type: "file",
            size: 10,
            mtime_ms: 1,
          })),
        };
      }
      if (req.op === "glob") {
        return { id: "1", ok: true, matches: [...files.keys()] };
      }
      if (req.op === "grep") {
        grepCalls.push({ pattern: req.pattern, regex: req.regex, glob: req.glob });
        if (req.regex && req.pattern === "foo(bar") {
          return { id: "1", ok: false, error: "invalid regex: missing closing )" };
        }
        return {
          id: "1",
          ok: true,
          grep: [
            { path: "demo/src/main.kt", line: 1, text: "NEEDLE_OK" },
            { path: "demo/app/build/gen.kt", line: 1, text: "NEEDLE_OK" },
            { path: "demo/.gradle/cache.txt", line: 1, text: "NEEDLE_OK" },
            { path: "demo/.cxx/a.cpp", line: 1, text: "NEEDLE_OK" },
            { path: "demo/target/debug/a.rs", line: 1, text: "NEEDLE_OK" },
            { path: "demo/__pycache__/a.py", line: 1, text: "NEEDLE_OK" },
            { path: "demo/.venv/a.py", line: 1, text: "NEEDLE_OK" },
            { path: "demo/.idea/a.xml", line: 1, text: "NEEDLE_OK" },
          ],
        };
      }
      if (req.op === "read") {
        const val = files.get(req.path);
        if (val === undefined) return { id: "1", ok: false, error: "ENOENT" };
        return { id: "1", ok: true, content_b64: Buffer.from(val, "utf8").toString("base64") };
      }
      return { id: "1", ok: false, error: "unsupported" };
    },
    async getNode() {
      return { id: "n", os: "linux", platform: "linux/amd64" };
    },
  };

  const { mcpCall, runTurn, setTurnHook } = createTestHarness();
  setTurnHook(async (req) => {
    const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];

    // 1. node_tree & node_glob skip build/cache dirs, targeted APK glob still passes
    const treeJson = JSON.parse(
      (
        await (
          await mcpCall({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "node_tree", arguments: { leaseToken: lt } },
          })
        ).json()
      ).result.content[0].text,
    );
    assert.deepEqual(
      treeJson.entries.map((e) => e.path).sort(),
      ["clean.txt", "secret.txt", "src/main.kt"],
    );

    const globAll = JSON.parse(
      (
        await (
          await mcpCall({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "node_glob", arguments: { leaseToken: lt, pattern: "**/*.kt" } },
          })
        ).json()
      ).result.content[0].text,
    );
    assert.deepEqual(
      globAll.matches.sort(),
      ["clean.txt", "secret.txt", "src/main.kt"],
    );

    const globApk = JSON.parse(
      (
        await (
          await mcpCall({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "node_glob",
              arguments: { leaseToken: lt, pattern: "app/build/outputs/apk/**/*.apk" },
            },
          })
        ).json()
      ).result.content[0].text,
    );
    assert.ok(
      globApk.matches.includes("app/build/outputs/apk/release/app-release.apk"),
      "targeted build apk glob should remain visible",
    );

    // 2. node_grep defaults to regex:true, skips noisy dirs, falls back to literal when omitted, hints RE2 when explicit
    const grepOk = JSON.parse(
      (
        await (
          await mcpCall({
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "node_grep", arguments: { leaseToken: lt, pattern: "NEEDLE_OK" } },
          })
        ).json()
      ).result.content[0].text,
    );
    assert.equal(grepCalls[0].regex, true);
    assert.equal(grepOk.regex, true);
    assert.deepEqual(
      grepOk.matches.map((m) => m.path),
      ["src/main.kt"],
    );

    const fallbackRes = JSON.parse(
      (
        await (
          await mcpCall({
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "node_grep", arguments: { leaseToken: lt, pattern: "foo(bar" } },
          })
        ).json()
      ).result.content[0].text,
    );
    assert.equal(fallbackRes.regex, false);
    assert.equal(grepCalls[1].regex, true);
    assert.equal(grepCalls[2].regex, false);

    const explicitErr = await (
      await mcpCall({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "node_grep", arguments: { leaseToken: lt, pattern: "foo(bar", regex: true } },
      })
    ).json();
    assert.equal(explicitErr.result.isError, true);
    assert.match(explicitErr.result.content[0].text, /RE2/);

    // 3. node_edit_batch clarifies atomic failure: sha256 on clean file, opaque rev_ on secret file
    const expectedCleanSha = createHash("sha256").update(cleanText).digest("hex");
    const cleanFail = await (
      await mcpCall({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "node_edit_batch",
          arguments: {
            leaseToken: lt,
            path: "clean.txt",
            edits: [
              { oldString: "line one", newString: "LINE ONE" },
              { oldString: "does not exist", newString: "nope" },
            ],
          },
        },
      })
    ).json();
    assert.equal(cleanFail.result.isError, true);
    assert.match(cleanFail.result.content[0].text, /no changes were written/i);
    assert.ok(cleanFail.result.content[0].text.includes(`current sha256: ${expectedCleanSha}`));

    const rawSecretSha = createHash("sha256").update(secretText).digest("hex");
    const secretFail = await (
      await mcpCall({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "node_edit_batch",
          arguments: {
            leaseToken: lt,
            path: "secret.txt",
            edits: [{ oldString: "missing line", newString: "nope" }],
          },
        },
      })
    ).json();
    assert.equal(secretFail.result.isError, true);
    assert.match(secretFail.result.content[0].text, /no changes were written/i);
    assert.match(secretFail.result.content[0].text, /current revision: rev_[0-9a-f]+/);
    assert.equal(secretFail.result.content[0].text.includes(rawSecretSha), false);

    return { threadId: "t-qw1", text: "ok" };
  });

  await runTurn({ sf: customSf, writable: true, autoApproveWrites: true });
});

test("muse-quickwins: list_subagent_models exposes compact quotaStatus & active cooldownUntil without leaking PII or billing details", async () => {
  const activeCooldown = Date.now() + 60_000;
  const expiredCooldown = Date.now() - 60_000;
  const subagentBridge = {
    async listValidModels() {
      return [
        {
          adapterId: "codex-openai",
          label: "Codex (ChatGPT / OpenAI)",
          available: true,
          defaultModel: "gpt-5.4",
          quotaStatus: "exhausted",
          accounts: [
            {
              id: "acct-cx",
              email: "secret@example.com",
              isDefault: true,
              authenticated: true,
              quotaStatus: "exhausted",
              quotaRemainingPercent: 0,
              quotaResetsAt: 1799000000,
              quota: { planType: "plus", limitUsd: 100, remainingUsd: 0 },
            },
          ],
          models: [{ id: "gpt-5.4", label: "GPT 5.4", thinkingLevels: ["high"] }],
        },
        {
          adapterId: "agy-acp",
          label: "Antigravity ACP",
          available: true,
          defaultModel: "gemini-4-neon",
          quotaStatus: "ok",
          accounts: [
            {
              id: "acc-cool",
              label: "cool@example.com",
              email: "cool@example.com",
              isDefault: false,
              authenticated: true,
              quotaStatus: "exhausted",
              quotaExhaustedUntil: activeCooldown,
              quota: { tier: { name: "Google AI Ultra" } },
            },
            {
              id: "acc-ok",
              label: "Main",
              email: "main@example.com",
              isDefault: true,
              authenticated: true,
              quotaStatus: "ok",
              quotaRemainingPercent: 85,
              quotaExhaustedUntil: expiredCooldown,
              limitUsd: 50,
              remainingUsd: 42,
              planName: "Ultra",
            },
          ],
          models: [{ id: "gemini-4-neon", label: "Gemini Neon", thinkingLevels: ["high"] }],
        },
      ];
    },
    async spawnSubagent() { return {}; },
    async sendToSubagent() { return {}; },
    listSubagents() { return []; },
    readSubagent() { return {}; },
    async stopSubagent() { return {}; },
    async closeSubagent() { return {}; },
  };

  const { app, mcpCall, runTurn, setTurnHook } = createTestHarness();
  const service = new MuseService({
    transport: {
      isConnected: () => true,
      async reload() {},
      async test() { return { ok: true, vmIdPrefix: "aa", latencyMs: 10, error: null }; },
      async runTurn(req, cb) {
        cb.onThread?.("t-qw-quota");
        if (hook) return hook(req, cb);
        return { threadId: "t-qw-quota", text: "ok" };
      },
      close() {},
    },
    token: INITIAL_TOKEN,
    authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "", nodeId: "n" },
    allowedHostSet: new Set([HOST]),
    subagentManager: subagentBridge,
  });
  const qApp = new Hono();
  service.registerApiRoutes(qApp);
  qApp.all("/muse-mcp", (c) => service.handleMcpRequest(c));
  const qMcp = (body) =>
    qApp.request("/muse-mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${INITIAL_TOKEN}` },
      body: JSON.stringify(body),
    });

  let hook = async (req) => {
    const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];
    const res = await (
      await qMcp({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_subagent_models", arguments: { leaseToken: lt } },
      })
    ).json();
    assert.equal(res.result.isError, false);
    const rawText = res.result.content[0].text;
    assert.doesNotMatch(rawText, /secret@example\.com|cool@example\.com|main@example\.com|Google AI Ultra|limitUsd|remainingUsd|planName|"quota":/);
    const providers = JSON.parse(rawText).providers;
    const codex = providers.find((p) => p.adapterId === "codex-openai");
    assert.equal(codex.quotaStatus, "exhausted");
    assert.equal(codex.accounts[0].quotaStatus, "exhausted");
    assert.equal(codex.accounts[0].quotaRemainingPercent, 0);
    assert.equal(codex.accounts[0].quotaResetsAt, 1799000000);
    const agy = providers.find((p) => p.adapterId === "agy-acp");
    assert.equal(agy.quotaStatus, "ok");
    assert.equal(agy.accounts[0].quotaStatus, "exhausted");
    assert.equal(agy.accounts[0].cooldownUntil, activeCooldown);
    assert.equal(agy.accounts[1].quotaStatus, "ok");
    assert.equal(agy.accounts[1].quotaRemainingPercent, 85);
    assert.equal(agy.accounts[1].cooldownUntil, undefined);
    assert.equal(app !== undefined, true);
    return { threadId: "t-qw-quota", text: "ok" };
  };

  void mcpCall;
  void runTurn;
  void setTurnHook;
  await service.runTurn({
    sessionId: "s-qw-quota",
    turnId: "t-qw-quota",
    node: "n",
    base: "demo",
    projectName: "demo",
    prompt: "check models",
    sf: { async fsRequest() { return { id: "1", ok: false, error: "ENOENT" }; } },
    emit: () => {},
    signal: AbortSignal.timeout(5_000),
    writable: false,
  });
});

test("muse: Planner and Sandbox modeInstruction and subagent tool descriptions instruct reusing open subagents", async () => {
  const subagentBridge = {
    async listModels() {
      return [];
    },
    async spawnSubagent() { return {}; },
    async sendToSubagent() { return {}; },
    listSubagents() { return []; },
    readSubagent() { return {}; },
    async stopSubagent() { return {}; },
    async closeSubagent() { return {}; },
  };
  let capturedPrompt = "";
  let turnHook = null;
  const service = new MuseService({
    transport: {
      isConnected: () => true,
      async reload() {},
      async test() { return { ok: true, vmIdPrefix: "aa", latencyMs: 10, error: null }; },
      async runTurn(req, cb) {
        capturedPrompt = req.prompt;
        cb.onThread?.(req.turnId);
        if (turnHook) return turnHook(req, cb);
        return { threadId: req.turnId, text: "ok" };
      },
      close() {},
    },
    token: INITIAL_TOKEN,
    authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "", nodeId: "n" },
    allowedHostSet: new Set([HOST]),
    subagentManager: subagentBridge,
  });
  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));
  const mcpCall = (body) =>
    app.request("/muse-mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${INITIAL_TOKEN}` },
      body: JSON.stringify(body),
    });
  const dummySf = { async fsRequest() { return { id: "1", ok: false, error: "ENOENT" }; } };

  try {
    // 1. Planner mode (read-only orchestrator)
    turnHook = async () => {
      const listRes = await (await mcpCall({ jsonrpc: "2.0", id: 1, method: "tools/list" })).json();
      const tools = listRes.result.tools;
      const spawnTool = tools.find((t) => t.name === "spawn_subagent");
      const sendTool = tools.find((t) => t.name === "send_to_subagent");
      const closeTool = tools.find((t) => t.name === "close_subagent");
      assert.ok(spawnTool && sendTool && closeTool);
      assert.match(spawnTool.description, /list_subagents/);
      assert.match(spawnTool.description, /send_to_subagent/);
      assert.match(sendTool.description, /Reuse an open subagent/i);
      assert.match(sendTool.description, /commit, push, build, deploy/i);
      assert.match(closeTool.description, /completely done/i);
      assert.match(closeTool.description, /keep it open/i);
      assert.match(closeTool.description, /send_to_subagent/);
      return { threadId: "t-reuse-planner", text: "ok" };
    };
    await service.runTurn({
      sessionId: "s-reuse-planner",
      turnId: "t-reuse-planner",
      node: "n",
      base: "demo",
      projectName: "demo",
      prompt: "implement and deploy",
      sf: dummySf,
      emit: () => {},
      signal: AbortSignal.timeout(5_000),
      writable: false,
      isSubagent: false,
    });
    assert.match(capturedPrompt, /list_subagents/);
    assert.match(capturedPrompt, /tái sử dụng lại qua send_to_subagent/);
    assert.match(capturedPrompt, /permissionMode='plan'/);
    assert.match(capturedPrompt, /KHÔNG đóng subagent ngay sau mỗi bước trung gian/);
    assert.match(capturedPrompt, /close_subagent khi toàn bộ luồng việc đã hoàn tất hẳn hoặc khi chuyển sang task hoàn toàn khác/);

    // 2. Sandbox mode (auto-edit + docker npm/pnpm)
    turnHook = null;
    await service.runTurn({
      sessionId: "s-reuse-sandbox",
      turnId: "t-reuse-sandbox",
      node: "n",
      base: "demo",
      projectName: "demo",
      prompt: "edit and deploy",
      sf: dummySf,
      emit: () => {},
      signal: AbortSignal.timeout(5_000),
      writable: true,
      sandboxExec: true,
      isSubagent: false,
    });
    assert.match(capturedPrompt, /list_subagents/);
    assert.match(capturedPrompt, /MẶC ĐỊNH TỰ CODE TRỰC TIẾP/);
    assert.match(capturedPrompt, /ƯU TIÊN tái sử dụng qua send_to_subagent để giữ context/);
    assert.match(capturedPrompt, /KHÔNG đóng subagent ngay sau mỗi bước trung gian/);
    assert.match(capturedPrompt, /close_subagent khi toàn bộ luồng việc đã hoàn tất hẳn hoặc khi chuyển sang task hoàn toàn khác/);
  } finally {
    await service.closeAll();
  }
});

test("muse ask_devops: combined deploy validation, instructions alias, async status polling, and anti-SESSION_BUSY", async () => {
  const startCalls = [];
  const jobs = new Map();
  let jobSeq = 0;
  let releaseJob;
  let jobGate = new Promise((resolve) => {
    releaseJob = resolve;
  });

  const fakeDevOpsRunner = {
    getJob(id) {
      return jobs.get(id) ?? null;
    },
    getActiveJobForProject(projectId) {
      for (const j of jobs.values()) {
        if (j.projectId === projectId && j.status === "running") return j;
      }
      return null;
    },
    getLatestJobForProject(projectId) {
      let latest = null;
      for (const j of jobs.values()) {
        if (j.projectId === projectId && (!latest || j.startedAt > latest.startedAt)) latest = j;
      }
      return latest;
    },
    startJob(input) {
      const existing = this.getActiveJobForProject(input.projectId);
      if (existing) return { started: false, alreadyRunning: true, job: { ...existing, alreadyRunning: true } };
      startCalls.push(input);
      const jobId = `job-${++jobSeq}`;
      const job = {
        ok: true,
        jobId,
        projectId: input.projectId,
        action: input.action,
        devopsSessionId: "s-devops",
        turnId: `t-ops-${jobSeq}`,
        status: "running",
        startedAt: Date.now() + jobSeq,
        elapsedMs: 10,
        summary: "Running...",
      };
      jobs.set(jobId, job);
      void jobGate.then(() => {
        job.status = "completed";
        job.sha = "abc9876";
        job.restarted = false;
        job.summary = "Deploy done";
        job.finishedAt = Date.now();
      });
      return { started: true, alreadyRunning: false, job: { ...job } };
    },
    async waitJob(jobId, timeoutMs) {
      const job = jobs.get(jobId);
      if (!job) return null;
      if (job.status !== "running" || timeoutMs <= 0) return { ...job };
      await new Promise((r) => setTimeout(r, Math.min(timeoutMs, 25)));
      return { ...job };
    },
    markJobObserved() {},
  };

  let turnHook = null;
  const service = new MuseService({
    transport: {
      isConnected: () => true,
      async reload() {},
      async test() { return { ok: true, vmIdPrefix: "aa", latencyMs: 10, error: null }; },
      async runTurn(req, cb) {
        cb.onThread?.(req.turnId);
        if (turnHook) return turnHook(req, cb);
        return { threadId: req.turnId, text: "ok" };
      },
      close() {},
    },
    token: INITIAL_TOKEN,
    authConfig: { cookie: "hatch_sess=test_cookie_value_123456", proxyUrl: "", nodeId: "n" },
    allowedHostSet: new Set([HOST]),
    hqDevOpsRunner: fakeDevOpsRunner,
  });
  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));
  const mcpCall = (body) =>
    app.request("/muse-mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${INITIAL_TOKEN}` },
      body: JSON.stringify(body),
    });

  try {
    turnHook = async (req) => {
      const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];

      // 1. action="deploy" works without files/commitMessage (optional) and accepts short untrusted note; blocked path still rejected
      const blockedPathRes = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "ask_devops",
            arguments: { leaseToken: lt, action: "deploy", files: [".env"] },
          },
        })
      ).json();
      assert.equal(blockedPathRes.result.isError, true);
      assert.match(blockedPathRes.result.content[0].text, /Blocked sensitive or protected path/);

      const optDeployRes = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 11,
          method: "tools/call",
          params: {
            name: "ask_devops",
            arguments: {
              leaseToken: lt,
              action: "deploy",
              note: "gộp file vừa sửa giúp tao",
              waitSeconds: 1,
            },
          },
        })
      ).json();
      assert.equal(optDeployRes.result.isError, false);
      const optDeployPayload = JSON.parse(optDeployRes.result.content[0].text);
      assert.equal(optDeployPayload.status, "running");
      assert.equal(optDeployPayload.jobId, "job-1");
      assert.equal(startCalls[0].files, undefined);
      assert.equal(startCalls[0].commitMessage, undefined);
      assert.equal(startCalls[0].callerNote, "gộp file vừa sửa giúp tao");
      assert.equal(startCalls[0].callerAdapterId, "muse");

      // 2. Unrecognized keys (instructions) and oversized note (>500 chars) are rejected with studio_conversations hint
      const rejectedNotes = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "ask_devops",
            arguments: {
              leaseToken: lt,
              action: "check",
              instructions: "kiểm tra bundle hiện tại",
            },
          },
        })
      ).json();
      assert.equal(rejectedNotes.result.isError, true);
      assert.match(rejectedNotes.result.content[0].text, /studio_conversations/);

      const longNoteRes = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 22,
          method: "tools/call",
          params: {
            name: "ask_devops",
            arguments: {
              leaseToken: lt,
              action: "check",
              note: "x".repeat(501),
            },
          },
        })
      ).json();
      assert.equal(longNoteRes.result.isError, true);

      // 3. Anti-SESSION_BUSY: calling verify while job-1 is running returns alreadyRunning instead of error
      const verifyBusy = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: {
            name: "ask_devops",
            arguments: { leaseToken: lt, action: "verify", waitSeconds: 1 },
          },
        })
      ).json();
      assert.equal(verifyBusy.result.isError, false);
      const busyPayload = JSON.parse(verifyBusy.result.content[0].text);
      assert.equal(busyPayload.status, "running");
      assert.equal(busyPayload.alreadyRunning, true);
      assert.equal(busyPayload.jobId, "job-1");
      assert.equal(startCalls.length, 1);

      // 4. Finish job-1 and poll via action="status"
      releaseJob();
      await new Promise((r) => setImmediate(r));
      const statusRes = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "ask_devops",
            arguments: { leaseToken: lt, action: "status", jobId: "job-1" },
          },
        })
      ).json();
      assert.equal(statusRes.result.isError, false);
      const donePayload = JSON.parse(statusRes.result.content[0].text);
      assert.equal(donePayload.status, "completed");
      assert.equal(donePayload.sha, "abc9876");

      // 5. action="deploy" with explicit files skips popup when default @devops policy is auto_deploy
      const deployAuto = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: {
            name: "ask_devops",
            arguments: {
              leaseToken: lt,
              action: "deploy",
              files: ["apps/web/src/App.tsx"],
              commitMessage: "feat(web): auto muse deploy",
              waitSeconds: 1,
            },
          },
        })
      ).json();
      assert.equal(deployAuto.result.isError, false);
      const autoDeployPayload = JSON.parse(deployAuto.result.content[0].text);
      assert.equal(autoDeployPayload.status, "completed");
      assert.equal(startCalls[1].approvedByOwner, false);
      assert.equal(startCalls[1].callerSessionId, "s-devops-muse");
      assert.equal(startCalls[1].callerTurnId, "t-devops-muse");

      // 6. action="restart" skips popup when policy=auto_deploy
      const restartAuto = await (
        await mcpCall({
          jsonrpc: "2.0",
          id: 66,
          method: "tools/call",
          params: {
            name: "ask_devops",
            arguments: {
              leaseToken: lt,
              action: "restart",
              note: "pending restart",
              waitSeconds: 1,
            },
          },
        })
      ).json();
      assert.equal(restartAuto.result.isError, false);
      assert.equal(startCalls[2].action, "restart");
      assert.equal(startCalls[2].callerNote, "pending restart");
      assert.equal(startCalls[2].approvedByOwner, false);

      // 7. action="deploy" and action="restart" show compact popup (with Scope, Hint if present, no Notes:) when policy=always_ask
      service.setHqDevOpsRunner(
        fakeDevOpsRunner,
        {
          getEffectiveProfile: async () => ({ approvalPolicy: "always_ask" }),
          getEffectiveRunbook: () => ({
            projectId: "proj-demo",
            deployScript: null,
            runbookMarkdown: "",
            requireRestartGlobs: ["apps/server/**"],
            webOnlyGlobs: ["apps/web/**"],
            updatedAt: 0,
          }),
        },
        {
          getProject: () => ({ id: "proj-demo", name: "demo", path: "demo", nodeId: "n" }),
        },
      );
      const deployProm = mcpCall({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "ask_devops",
          arguments: {
            leaseToken: lt,
            action: "deploy",
            files: ["apps/web/src/App.tsx"],
            commitMessage: "feat(web): gated muse deploy",
            note: "verify bundle",
            waitSeconds: 1,
          },
        },
      });
      await new Promise((r) => setImmediate(r));
      const pendingRes = await (
        await app.request("/api/muse/s-devops-muse/approvals", { headers: { host: HOST } })
      ).json();
      assert.equal(pendingRes.approval?.kind, "devops");
      assert.match(pendingRes.approval.text, /Scope: web_only/);
      assert.match(pendingRes.approval.text, /Hint: verify bundle/);
      assert.doesNotMatch(pendingRes.approval.text, /Notes:/);
      await app.request(`/api/muse/s-devops-muse/approvals/${pendingRes.approval.id}`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ approved: true }),
      });
      const gatedRes = await (await deployProm).json();
      assert.equal(gatedRes.result.isError, false);
      assert.equal(startCalls[3].approvedByOwner, true);

      const restartProm = mcpCall({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: {
          name: "ask_devops",
          arguments: {
            leaseToken: lt,
            action: "restart",
            waitSeconds: 1,
          },
        },
      });
      await new Promise((r) => setImmediate(r));
      const pendingRestartPopup = await (
        await app.request("/api/muse/s-devops-muse/approvals", { headers: { host: HOST } })
      ).json();
      assert.equal(pendingRestartPopup.approval?.kind, "devops");
      assert.match(pendingRestartPopup.approval.text, /Action: restart/);
      assert.match(pendingRestartPopup.approval.text, /Scope: server_restart/);
      assert.doesNotMatch(pendingRestartPopup.approval.text, /Notes:/);
      await app.request(`/api/muse/s-devops-muse/approvals/${pendingRestartPopup.approval.id}`, {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ approved: true }),
      });
      const gatedRestartRes = await (await restartProm).json();
      assert.equal(gatedRestartRes.result.isError, false);
      assert.equal(startCalls[4].action, "restart");
      assert.equal(startCalls[4].approvedByOwner, true);

      return { threadId: "t-devops-ok", text: "ok" };
    };

    await service.runTurn({
      sessionId: "s-devops-muse",
      turnId: "t-devops-muse",
      node: "n",
      base: "demo",
      projectId: "proj-demo",
      projectName: "demo",
      prompt: "deploy demo",
      sf: { async fsRequest() { return { id: "1", ok: false, error: "ENOENT" }; } },
      emit: () => {},
      signal: AbortSignal.timeout(5_000),
      writable: true,
    });
  } finally {
    await service.closeAll();
  }
});

test("muse: onStatus suppresses generic info status, forwards & redacts approval_needed, and clears once", async () => {
  const { runTurn, setTurnHook, events } = createTestHarness();
  setTurnHook(async (_req, cb) => {
    cb.onStatus?.("is working");
    cb.onStatus?.("Muse đang chạy tác vụ nền...", { kind: "info" });
    cb.onStatus?.(
      "Muse đang chờ duyệt trên Chrome (VNC): token sk-proj-1234567890abcdefghij",
      { kind: "approval_needed", approvalKey: "in-12345678" },
    );
    // Clearing triggers a single empty info status
    cb.onStatus?.("", { kind: "info" });
    // Subsequent info status does not emit duplicate clear
    cb.onStatus?.("is working");
    return { threadId: "t-appr-status", text: "ok" };
  });

  await runTurn();
  const statusEvents = events.filter((e) => e.type === "status");
  assert.equal(statusEvents.length, 2);
  assert.equal(statusEvents[0].kind, "approval_needed");
  assert.equal(statusEvents[0].approvalKey, "in-12345678");
  assert.doesNotMatch(statusEvents[0].message, /sk-proj-/);
  assert.equal(statusEvents[1].kind, "info");
  assert.equal(statusEvents[1].message, "");
});

test("muse-mcp: Zod validation errors include issue details and bounded limit args clamp cleanly", async () => {
  const fsCalls = [];
  const files = new Map([["demo/README.md", "hello\n"]]);
  const customSf = {
    async fsRequest(_node, req) {
      fsCalls.push(req);
      if (req.op === "tree") {
        return { id: "1", ok: true, entries: [{ name: "README.md", path: "README.md", type: "file", size: 6, mtime_ms: 1 }] };
      }
      if (req.op === "glob") {
        return { id: "1", ok: true, matches: ["README.md"] };
      }
      if (req.op === "grep") {
        return { id: "1", ok: true, grep: [{ path: "README.md", line: 1, text: "hello" }] };
      }
      if (req.op === "read") {
        const val = files.get(req.path);
        if (val === undefined) return { id: "1", ok: false, error: "ENOENT" };
        return { id: "1", ok: true, content_b64: Buffer.from(val, "utf8").toString("base64") };
      }
      return { id: "1", ok: false, error: "unsupported" };
    },
    async getNode() {
      return { id: "n", os: "linux", platform: "linux/amd64" };
    },
  };

  const { mcpCall, runTurn, setTurnHook } = createTestHarness();
  setTurnHook(async (req) => {
    const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];
    const call = async (id, name, args) =>
      (await mcpCall({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { leaseToken: lt, ...args } } })).json();

    const grepClamped = await call(1, "node_grep", { pattern: "hello", maxResults: 500 });
    assert.equal(grepClamped.result.isError, false, grepClamped.result.content[0].text);
    const grepReq = fsCalls.find((c) => c.op === "grep");
    assert.equal(grepReq.max_results, 200);

    const globClamped = await call(2, "node_glob", { pattern: "*.md", maxResults: 999 });
    assert.equal(globClamped.result.isError, false, globClamped.result.content[0].text);
    const globReq = fsCalls.find((c) => c.op === "glob");
    assert.equal(globReq.max_results, 300);

    const treeClamped = await call(3, "node_tree", { maxDepth: 20, maxEntries: 5000 });
    assert.equal(treeClamped.result.isError, false, treeClamped.result.content[0].text);
    const treeReq = fsCalls.find((c) => c.op === "tree");
    assert.equal(treeReq.max_depth, 8);
    assert.equal(treeReq.max_results, 1500);

    const badGrep = await call(4, "node_grep", { pattern: "x", maxResults: 0 });
    assert.equal(badGrep.result.isError, true);
    assert.match(badGrep.result.content[0].text, /Invalid args for node_grep:/);
    assert.match(badGrep.result.content[0].text, /maxResults/);

    const badRead = await call(5, "node_read", {});
    assert.equal(badRead.result.isError, true);
    assert.match(badRead.result.content[0].text, /Invalid args for node_read:/);
    assert.match(badRead.result.content[0].text, /path/);

    const badEdit = await call(6, "node_edit", { path: "README.md", oldString: "", newString: "x" });
    assert.equal(badEdit.result.isError, true);
    assert.match(badEdit.result.content[0].text, /Invalid args for node_edit:/);
    assert.match(badEdit.result.content[0].text, /oldString/);

    const badGitLog = await call(7, "node_git_log", { limit: 0 });
    assert.equal(badGitLog.result.isError, true);
    assert.match(badGitLog.result.content[0].text, /Invalid args for node_git_log:/);
    assert.match(badGitLog.result.content[0].text, /limit/);

    return { threadId: "t-zod-clamp", text: "ok" };
  });

  await runTurn({ sf: customSf });
});

test("muse-mcp: node_grep, node_glob, node_tree, node_list resolve subdir and single-file relative sf paths without ENOENT or security bypass", async () => {
  const makeSf = (fileMap) => ({
    async fsRequest(_node, req) {
      const reqPath = (req.path || "").replace(/\/+$/, "");
      const prefix = reqPath ? `${reqPath}/` : "";
      if (req.op === "list") {
        if (fileMap.has(reqPath)) return { id: "1", ok: false, error: "not a directory" };
        const seen = new Map();
        for (const p of fileMap.keys()) {
          if (prefix && !p.startsWith(prefix)) continue;
          const rel = prefix ? p.slice(prefix.length) : p;
          const seg = rel.split("/")[0];
          if (!seg) continue;
          const isDir = rel.includes("/");
          if (!seen.has(seg)) {
            seen.set(seg, { name: seg, path: seg, type: isDir ? "directory" : "file", size: isDir ? 0 : fileMap.get(p).length, mtime_ms: 1 });
          }
        }
        return { id: "1", ok: true, entries: [...seen.values()] };
      }
      if (req.op === "tree") {
        if (fileMap.has(reqPath)) return { id: "1", ok: false, error: "not a directory" };
        const entries = [];
        const dirs = new Set();
        for (const [p, content] of fileMap.entries()) {
          if (prefix && !p.startsWith(prefix)) continue;
          const rel = prefix ? p.slice(prefix.length) : p;
          const parts = rel.split("/");
          for (let i = 1; i < parts.length; i += 1) {
            const dRel = parts.slice(0, i).join("/");
            if (!dirs.has(dRel)) {
              dirs.add(dRel);
              entries.push({ name: parts[i - 1], path: dRel, type: "directory", size: 0, mtime_ms: 1 });
            }
          }
          entries.push({ name: parts[parts.length - 1], path: rel, type: "file", size: content.length, mtime_ms: 1 });
        }
        return { id: "1", ok: true, entries };
      }
      if (req.op === "glob") {
        if (fileMap.has(reqPath)) return { id: "1", ok: false, error: "not a directory" };
        const suffix = req.pattern.startsWith("**/*.") ? req.pattern.slice(4) : null;
        const matches = [];
        for (const p of fileMap.keys()) {
          if (prefix && !p.startsWith(prefix)) continue;
          const rel = prefix ? p.slice(prefix.length) : p;
          if (suffix ? rel.endsWith(suffix) : true) matches.push(rel);
        }
        return { id: "1", ok: true, matches: matches.sort() };
      }
      if (req.op === "grep") {
        const grep = [];
        if (fileMap.has(reqPath)) {
          const baseName = reqPath.includes("/") ? reqPath.slice(reqPath.lastIndexOf("/") + 1) : reqPath;
          fileMap.get(reqPath).split("\n").forEach((line, idx) => {
            if (line.includes(req.pattern)) grep.push({ path: baseName, line: idx + 1, text: line });
          });
          return { id: "1", ok: true, grep };
        }
        for (const [p, content] of fileMap.entries()) {
          if (prefix && !p.startsWith(prefix)) continue;
          const rel = prefix ? p.slice(prefix.length) : p;
          content.split("\n").forEach((line, idx) => {
            if (line.includes(req.pattern)) grep.push({ path: rel, line: idx + 1, text: line });
          });
        }
        return { id: "1", ok: true, grep };
      }
      if (req.op === "read") {
        if (fileMap.has(reqPath)) {
          return { id: "1", ok: true, content_b64: Buffer.from(fileMap.get(reqPath), "utf8").toString("base64") };
        }
        if ([...fileMap.keys()].some((k) => k.startsWith(`${reqPath}/`))) {
          return { id: "1", ok: false, error: "is a directory" };
        }
        return { id: "1", ok: false, error: "ENOENT" };
      }
      return { id: "1", ok: false, error: "unsupported" };
    },
    async getNode() {
      return { id: "n", os: "linux", platform: "linux/amd64" };
    },
  });

  const projectFiles = new Map([
    ["demo/apps/api/src/services/ai-gateway.ts", "export function embedText() { return 1; }\n"],
    ["demo/apps/api/src/scripts/backfill.ts", "embedText();\n"],
    ["demo/apps/api/src/.env", "embedText=SECRET_ENV_VALUE\n"],
    ["demo/apps/api/src/build/gen.ts", "embedText(); // generated\n"],
    ["demo/apps/api/src/secret.txt", 'const API_KEY = "real_secret_123456789";\nembedText();\n'],
    ["demo/apps/foo/foo", "SAME_NAME_NEEDLE\n"],
    ["demo/README.md", "ROOT_FILE_NEEDLE\n"],
  ]);
  const { mcpCall, runTurn, setTurnHook } = createTestHarness();
  setTurnHook(async (req) => {
    const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];
    const callJson = async (id, name, args) => {
      const res = await (
        await mcpCall({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { leaseToken: lt, ...args } } })
      ).json();
      assert.equal(res.result.isError, false, `${name}: ${res.result.content[0].text}`);
      return JSON.parse(res.result.content[0].text);
    };

    const subGrep = await callJson(1, "node_grep", { path: "apps/api/src", pattern: "embedText" });
    assert.deepEqual(
      subGrep.matches.map((m) => m.path).sort(),
      ["apps/api/src/scripts/backfill.ts", "apps/api/src/secret.txt", "apps/api/src/services/ai-gateway.ts"],
    );

    const fileGrep = await callJson(2, "node_grep", { path: "apps/api/src/services/ai-gateway.ts", pattern: "embedText" });
    assert.deepEqual(fileGrep.matches.map((m) => ({ path: m.path, line: m.line })), [
      { path: "apps/api/src/services/ai-gateway.ts", line: 1 },
    ]);

    const rootFileGrep = await callJson(3, "node_grep", { path: "README.md", pattern: "ROOT_FILE_NEEDLE" });
    assert.deepEqual(rootFileGrep.matches.map((m) => ({ path: m.path, line: m.line })), [
      { path: "README.md", line: 1 },
    ]);

    const oracleGrep = await callJson(4, "node_grep", { path: "apps/api/src/secret.txt", pattern: "real_secret_123456789" });
    assert.deepEqual(oracleGrep.matches, []);

    const redactedGrep = await callJson(5, "node_grep", { path: "apps/api/src/secret.txt", pattern: "API_KEY" });
    assert.equal(redactedGrep.matches.length, 1);
    assert.equal(redactedGrep.matches[0].path, "apps/api/src/secret.txt");
    assert.ok(!redactedGrep.matches[0].text.includes("real_secret_123456789"));

    const sameNameGrep = await callJson(6, "node_grep", { path: "apps/foo", pattern: "SAME_NAME_NEEDLE" });
    assert.deepEqual(sameNameGrep.matches, [{ path: "apps/foo/foo", line: 1, text: "SAME_NAME_NEEDLE" }]);

    const subGlob = await callJson(7, "node_glob", { path: "apps/api/src", pattern: "**/*.ts" });
    assert.deepEqual(
      subGlob.matches.sort(),
      ["apps/api/src/scripts/backfill.ts", "apps/api/src/services/ai-gateway.ts"],
    );

    const subTree = await callJson(8, "node_tree", { path: "apps/api/src" });
    const treePaths = subTree.entries.map((e) => e.path);
    assert.ok(treePaths.includes("apps/api/src/services/ai-gateway.ts"), `got ${JSON.stringify(treePaths)}`);
    assert.ok(!treePaths.some((p) => p.endsWith(".env")));
    assert.ok(!treePaths.some((p) => p.includes("/build/")));

    const subList = await callJson(9, "node_list", { path: "apps/api/src" });
    const listPaths = subList.entries.map((e) => e.path);
    assert.ok(listPaths.includes("apps/api/src/secret.txt"), `got ${JSON.stringify(listPaths)}`);
    assert.ok(!listPaths.some((p) => p.endsWith(".env")));

    return { threadId: "t-subdir-paths", text: "ok" };
  });
  await runTurn({ sf: makeSf(projectFiles) });

  // Repeated subdir prefix ("apps/apps/x.ts") must keep both segments when searching path: "apps"
  const nestedFiles = new Map([["demo/apps/apps/x.ts", "NESTED_NEEDLE\n"]]);
  const nestedHarness = createTestHarness();
  nestedHarness.setTurnHook(async (req) => {
    const lt = /leaseToken:\s*([a-f0-9]{32})/.exec(req.prompt)[1];
    const callJson = async (id, name, args) => {
      const res = await (
        await nestedHarness.mcpCall({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: { leaseToken: lt, ...args } } })
      ).json();
      assert.equal(res.result.isError, false, `${name}: ${res.result.content[0].text}`);
      return JSON.parse(res.result.content[0].text);
    };

    const g = await callJson(1, "node_grep", { path: "apps", pattern: "NESTED_NEEDLE" });
    assert.deepEqual(g.matches, [{ path: "apps/apps/x.ts", line: 1, text: "NESTED_NEEDLE" }]);

    const gl = await callJson(2, "node_glob", { path: "apps", pattern: "**/*.ts" });
    assert.deepEqual(gl.matches, ["apps/apps/x.ts"]);

    return { threadId: "t-nested-prefix-paths", text: "ok" };
  });
  await nestedHarness.runTurn({ base: "demo", sf: makeSf(nestedFiles) });
});

test("muse cleanMessageMode: surfaces open todos on auto-wakeup, unchanged-contextVersion tool call, studio_get_context top/ETag, and reserves wrap-up budget past 120 calls", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ts-muse-todos-wrap-"));
  const projDir = path.join(dir, "proj");
  mkdirSync(projDir, { recursive: true });
  writeFileSync(path.join(projDir, "a.txt"), "alpha\n", "utf8");
  const { openStudioDatabase } = await import("../../dist/db/database.js");
  const db = openStudioDatabase(path.join(dir, "studio.db"));

  let openTodos = 2;
  const capturedPrompts = [];
  let turnHook = async () => ({ threadId: "t-cm-1", text: "ok" });
  const service = new MuseService({
    configDir: dir,
    db,
    token: "legacy_tok_0123456789abcdef0123456789",
    allowedHostSet: new Set([HOST]),
    sf: { fsRequest: async () => ({ ok: false, error: "unused" }) },
    todoMcpServer: {
      invokeTool: async (_ctx, name) => {
        if (name === "todo_write") {
          openTodos = 0;
          return { isError: false, content: [{ type: "text", text: JSON.stringify({ ok: true, summary: { open: 0, done: 2 } }) }] };
        }
        return { isError: false, content: [{ type: "text", text: JSON.stringify({ summary: { open: openTodos } }) }] };
      },
    },
    transportFactory: () => ({
      isConnected: () => true,
      async reload() {},
      async test() { return { ok: true, vmIdPrefix: "chrome-cdp", latencyMs: 1, error: null }; },
      async runTurn(req, cb) {
        capturedPrompts.push(req.prompt);
        return turnHook(req, cb);
      },
      close() {},
    }),
  });
  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));
  const mcpCall = (token, id, name, args = {}) =>
    app.request("/muse-mcp", {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    }).then((r) => r.json());

  try {
    const created = await (
      await app.request("/api/muse/accounts", {
        method: "POST",
        headers: { host: HOST, "content-type": "application/json" },
        body: JSON.stringify({ label: "CleanTodo", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9240" }),
      })
    ).json();
    const accId = created.account.id;
    const tok = (
      await (await app.request(`/api/muse/accounts/${accId}/token/reveal`, { method: "POST", headers: { host: HOST } })).json()
    ).token;
    const fakeSf = {
      fsRequest: async (_node, req) => {
        if (req.op === "read") {
          return { ok: true, content_b64: readFileSync(path.join(projDir, "a.txt")).toString("base64"), size: 6 };
        }
        return { ok: false, error: "unsupported" };
      },
    };
    const todosBlock = '[ACTIVE TODO CHECKLIST (0/2 done, 2 open)]\n- [ ] t1: Finish UI (pending)\nUpdate via `todo_write` on connector `k-studio` (`mode="merge"`, with `leaseToken`).';
    const baseInput = {
      sessionId: "s-cm",
      accountId: accId,
      node: "vps",
      base: "proj",
      projectId: "p-cm",
      projectName: "CleanProj",
      fullSystemPromptContext: "SYS",
      fullWorkspaceSkillsContext: "SKILLS",
      todosContext: todosBlock,
      writable: false,
      sf: fakeSf,
      emit: () => {},
      signal: AbortSignal.timeout(5000),
    };

    // Turn 1 (user): prompt stays 100% clean; studio_get_context puts todos before mode & returns todos on ETag hit
    let ctxVersion = "";
    turnHook = async () => {
      const ctx1 = await mcpCall(tok, 1, "studio_get_context");
      const rawText = ctx1.result.content[0].text;
      const parsed = JSON.parse(rawText);
      ctxVersion = parsed.contextVersion;
      const keys = Object.keys(parsed);
      assert.ok(keys.indexOf("todos") > -1 && keys.indexOf("todos") < keys.indexOf("mode"), `expected todos before mode, got ${keys.join(",")}`);
      const ctxEtag = await mcpCall(tok, 2, "studio_get_context", { ifNoneMatch: ctxVersion });
      const etagParsed = JSON.parse(ctxEtag.result.content[0].text);
      assert.equal(etagParsed.changed, false);
      assert.match(etagParsed.todos, /ACTIVE TODO CHECKLIST/);
      assert.doesNotMatch(etagParsed.todos, /leaseToken/);
      return { threadId: "t-cm-1", text: "ok" };
    };
    await service.runTurn({ ...baseInput, turnId: "turn-cm-1", prompt: "hello user", isAutoWakeup: false });
    assert.equal(capturedPrompts[0], "hello user");

    // Turn 2 (user, same contextVersion already read): first non-todo tool appends 1-time todo reminder; 2nd does not
    turnHook = async () => {
      const r1 = await mcpCall(tok, 3, "node_read", { path: "a.txt" });
      assert.equal(r1.result.isError, false);
      assert.equal(r1.result.content.length, 2);
      assert.ok(JSON.parse(r1.result.content[0].text).content.includes("alpha"));
      assert.match(r1.result.content[1].text, /ACTIVE TODO CHECKLIST/);
      assert.doesNotMatch(r1.result.content[1].text, /leaseToken/);
      const r2 = await mcpCall(tok, 4, "node_read", { path: "a.txt" });
      assert.equal(r2.result.content.length, 1);
      return { threadId: "t-cm-1", text: "ok" };
    };
    await service.runTurn({ ...baseInput, turnId: "turn-cm-2", externalSessionId: "t-cm-1", prompt: "follow up", isAutoWakeup: false });
    assert.equal(capturedPrompts[1], "follow up");

    // Turn 3 (user, todo_write first clears open todos so later tool calls don't get stale reminder)
    turnHook = async () => {
      const tw = await mcpCall(tok, 5, "todo_write", { mode: "merge", items: [{ id: "t1", status: "done" }] });
      assert.equal(tw.result.isError, false);
      const r3 = await mcpCall(tok, 6, "node_read", { path: "a.txt" });
      assert.equal(r3.result.content.length, 1);
      return { threadId: "t-cm-1", text: "ok" };
    };
    await service.runTurn({ ...baseInput, turnId: "turn-cm-3", externalSessionId: "t-cm-1", prompt: "close it", isAutoWakeup: false });

    // Turn 4 (auto-wakeup): clean prompt gets clean open todos appended directly (zero leaseToken)
    turnHook = async () => ({ threadId: "t-cm-1", text: "ok" });
    await service.runTurn({ ...baseInput, turnId: "turn-cm-4", externalSessionId: "t-cm-1", prompt: "[SUBAGENT NOTIFICATION] Done", isAutoWakeup: true });
    assert.match(capturedPrompts[3], /\[SUBAGENT NOTIFICATION\] Done/);
    assert.match(capturedPrompts[3], /ACTIVE TODO CHECKLIST/);
    assert.doesNotMatch(capturedPrompts[3], /leaseToken/);

    // Turn 5: regular cap 120, reserved +10 wrap-up budget for todo_write / studio_get_context up to 130
    turnHook = async () => {
      for (let i = 0; i < 120; i++) {
        const res = await mcpCall(tok, 100 + i, "node_read", { path: "a.txt" });
        assert.equal(res.result.isError, false, `regular call ${i + 1} should succeed`);
      }
      const blocked = await mcpCall(tok, 300, "node_read", { path: "a.txt" });
      assert.equal(blocked.result.isError, true);
      assert.match(blocked.result.content[0].text, /120/);
      assert.match(blocked.result.content[0].text, /todo_write/);

      const wrapTodo = await mcpCall(tok, 301, "todo_write", { mode: "merge", items: [{ id: "t1", status: "done" }] });
      assert.equal(wrapTodo.result.isError, false);
      for (let i = 0; i < 9; i++) {
        const wrapCtx = await mcpCall(tok, 310 + i, "studio_get_context");
        assert.equal(wrapCtx.result.isError, false, `wrap-up call ${i + 2} should succeed`);
      }
      const overAll = await mcpCall(tok, 330, "studio_get_context");
      assert.equal(overAll.result.isError, true);
      assert.match(overAll.result.content[0].text, /130/);
      return { threadId: "t-cm-1", text: "ok" };
    };
    await service.runTurn({ ...baseInput, turnId: "turn-cm-5", externalSessionId: "t-cm-1", prompt: "budget test", isAutoWakeup: false });
  } finally {
    await service.closeAll();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
