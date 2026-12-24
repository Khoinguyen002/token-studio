import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import {
  assertPromptNoSecrets,
  isBlockedMusePath,
  redactMuseText,
  stripBlockedGitDiffSections,
} from "../../dist/agent/muse-guard.js";
import { MUSE_TOOL_NAMES, MuseService } from "../../dist/agent/muse.js";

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
        "demo/src/app.ts": 'const greeting = "hello";\nconst API_KEY = "real_secret_123456789";\nexport const x = 1;\n',
        "demo/package.json": '{"name":"demo"}\n',
        "demo/.env": "SECRET=super_hidden_env\n",
      },
    ),
  );
  const liveSecrets = opts.liveSecrets ?? [{ value: "live_hub_secret_987654", mask: "[REDACTED]" }];
  const sf = {
    async fsRequest(_node, req) {
      fsCalls.push(req);
      if (req.op === "tree" || req.op === "list") {
        const entries = [...files.keys()].map((p) => ({
          name: p.split("/").pop(),
          path: p,
          type: "file",
          size: Buffer.byteLength(files.get(p) ?? ""),
          mtime_ms: Date.now(),
        }));
        return { id: "1", ok: true, entries };
      }
      if (req.op === "glob") {
        return { id: "1", ok: true, matches: [...files.keys()] };
      }
      if (req.op === "grep") {
        const grep = [];
        for (const [p, content] of files.entries()) {
          const lines = content.split("\n");
          lines.forEach((line, idx) => {
            if (line.includes(req.pattern)) {
              grep.push({ path: p, line: idx + 1, text: line });
            }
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
          if (op.replace_all) {
            const parts = next.split(op.old_string);
            replacements += parts.length - 1;
            next = parts.join(op.new_string);
          } else {
            next = next.replace(op.old_string, op.new_string);
            replacements += 1;
          }
        }
        files.set(req.path, next);
        return {
          id: "1",
          ok: true,
          replacements,
          sha256: createHash("sha256").update(next).digest("hex"),
        };
      }
      if (req.op === "write") {
        const text = Buffer.from(req.content_b64 ?? "", "base64").toString("utf8");
        files.set(req.path, text);
        return {
          id: "1",
          ok: true,
          sha256: createHash("sha256").update(text).digest("hex"),
        };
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
      if (command.includes("status --porcelain")) {
        return {
          exitCode: 0,
          output: "## main\n M src/app.ts\n?? .env\n",
        };
      }
      if (command.includes("diff --no-ext-diff")) {
        return {
          exitCode: 0,
          output: [
            "diff --git a/.env b/.env",
            "--- a/.env",
            "+++ b/.env",
            "+SECRET=super_hidden_env",
            "diff --git a/src/app.ts b/src/app.ts",
            "--- a/src/app.ts",
            "+++ b/src/app.ts",
            '+const API_KEY = "real_secret_123456789";',
            '+const ok = "visible";',
          ].join("\n"),
        };
      }
      if (command.includes("log --topo-order")) {
        return {
          exitCode: 0,
          output: "abc1234\x1f\x1fabc1234\x1fdev\x1f1700000000\x1fchore: rotate sk-proj-1234567890abcdefghij\x1fHEAD\n",
        };
      }
      return { exitCode: 1, output: "" };
    },
  };

  const redactContext = { getExactSecrets: () => liveSecrets };
  const service = new MuseService({
    sf,
    token: opts.token ?? INITIAL_TOKEN,
    allowedHostSet: new Set([HOST]),
    redactContext,
  });

  const app = new Hono();
  service.registerApiRoutes(app);
  app.all("/muse-mcp", (c) => service.handleMcpRequest(c));

  const mcpCall = async (body, { token = INITIAL_TOKEN, host = HOST } = {}) => {
    const headers = { host, "content-type": "application/json" };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    return app.request("/muse-mcp", { method: "POST", headers, body: JSON.stringify(body) });
  };

  const bridge = async (session, body) =>
    app.request(`/api/muse/${session}/bridge`, {
      method: "POST",
      headers: { host: HOST, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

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

  return { service, app, events, fsCalls, execCalls, files, mcpCall, bridge, runTurn };
}

test("muse-guard: path blocking & allowlist", () => {
  for (const blocked of [
    ".env",
    ".env.local",
    "apps/.env.production",
    "id_rsa",
    "certs/server.pem",
    "auth.json",
    ".git/config",
    "node_modules/a.js",
    "../outside.ts",
    "/etc/passwd",
    "secrets/key.txt",
    "service-account-prod.json",
  ]) {
    assert.equal(isBlockedMusePath(blocked), true, `expected blocked: ${blocked}`);
  }
  for (const allowed of [
    ".env.example",
    ".env.template",
    "README.md",
    "src/auth.ts",
    "package.json",
    "src/config.ts",
    "tsconfig.json",
  ]) {
    assert.equal(isBlockedMusePath(allowed), false, `expected allowed: ${allowed}`);
  }
});

test("muse-guard: zero false positives on README prose, redacts real secrets", () => {
  const readme = "# Docs\nToken refresh mechanism.\nOTP code expires in 5 min.\nPassword reset endpoint.\nconst token = req.header('authorization');\n";
  const clean = redactMuseText(readme);
  assert.equal(clean.redactedCount, 0);
  assert.equal(clean.text, readme);

  const leaky = [
    'const openai = "sk-proj-1234567890abcdefghij";',
    'const gh = "ghp_1234567890abcdefghijklmno";',
    "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcDEF1234567890",
    "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----",
    'API_KEY="real_secret_123456"',
    "postgres://admin:superpass123@db.local/app",
    "live_hub_secret_987654",
  ].join("\n");
  const redacted = redactMuseText(leaky, {
    getExactSecrets: () => [{ value: "live_hub_secret_987654", mask: "[REDACTED]" }],
  });
  assert.ok(redacted.redactedCount >= 6);
  assert.doesNotMatch(redacted.text, /sk-proj-|ghp_|eyJhbGci|superpass123|real_secret_123456|live_hub_secret_987654|BEGIN PRIVATE KEY/);
  assert.match(redacted.text, /\[REDACTED_PRIVATE_KEY\]/);
  assert.match(redacted.text, /\[REDACTED_SECRET\]/);

  const diffCheck = stripBlockedGitDiffSections(
    "diff --git a/.env b/.env\n+A=1\ndiff --git a/src/a.ts b/src/a.ts\n+const k = 'sk-proj-1234567890abcdefghij';\n",
  );
  assert.equal(diffCheck.omittedFiles, 1);
  assert.equal(diffCheck.redactedCount, 1);
  assert.doesNotMatch(diffCheck.diff, /sk-proj-/);
  assert.match(diffCheck.diff, /omitted sensitive file/);

  assert.throws(() => assertPromptNoSecrets("Dùng key sk-proj-1234567890abcdefghij"));
  assert.throws(() => assertPromptNoSecrets("Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.xyz1234567890"));
  assert.equal(assertPromptNoSecrets("check xem đây là source gì"), "check xem đây là source gì");
  assert.equal(assertPromptNoSecrets("giải thích cơ chế token refresh"), "giải thích cơ chế token refresh");
});

test("muse-mcp: auth, host check, idle fail-closed, token rotation", async () => {
  const { mcpCall, service } = createTestHarness();

  const badHost = await mcpCall({ jsonrpc: "2.0", id: 1, method: "ping" }, { host: "evil.example" });
  assert.equal(badHost.status, 403);

  const noAuth = await mcpCall({ jsonrpc: "2.0", id: 1, method: "ping" }, { token: null });
  assert.equal(noAuth.status, 401);

  const wrongAuth = await mcpCall({ jsonrpc: "2.0", id: 1, method: "ping" }, { token: "wrong" });
  assert.equal(wrongAuth.status, 401);

  const initRes = await mcpCall({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  assert.equal(initRes.status, 200);
  const initJson = await initRes.json();
  assert.equal(initJson.result.serverInfo.name, "k_studio_muse");

  const listRes = await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const listJson = await listRes.json();
  assert.deepEqual(listJson.result.tools.map((t) => t.name), [...MUSE_TOOL_NAMES]);

  const callIdle = await mcpCall({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "node_tree", arguments: {} } });
  const idleJson = await callIdle.json();
  assert.equal(idleJson.result.isError, true);
  assert.match(idleJson.result.content[0].text, /No active K Studio Muse turn\/lease/);

  const rotated = service.rotateToken();
  assert.notEqual(rotated, INITIAL_TOKEN);
  const oldTokRes = await mcpCall({ jsonrpc: "2.0", id: 4, method: "ping" }, { token: INITIAL_TOKEN });
  assert.equal(oldTokRes.status, 401);
  const newTokRes = await mcpCall({ jsonrpc: "2.0", id: 5, method: "ping" }, { token: rotated });
  assert.equal(newTokRes.status, 200);
});

test("muse-mcp: auto-read, redaction, git filters, concurrent edit approval & streaming", async () => {
  const { mcpCall, bridge, runTurn, events, files } = createTestHarness();
  const turnPromise = runTurn();

  const nextAsk = await (await bridge("s1", { action: "next" })).json();
  assert.ok(nextAsk.ask?.id);
  assert.match(nextAsk.ask.text, /MCP connector: k-studio/);

  // Auto-read tools work with zero approval popup
  const treeJson = await (await mcpCall({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "node_tree", arguments: {} } })).json();
  const treeData = JSON.parse(treeJson.result.content[0].text);
  assert.ok(treeData.entries.some((e) => e.path === "README.md"));
  assert.ok(!treeData.entries.some((e) => e.path === ".env"));

  const listJson = await (await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "node_list", arguments: {} } })).json();
  assert.ok(!listJson.result.content[0].text.includes(".env"));

  const globJson = await (await mcpCall({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "node_glob", arguments: { pattern: "**/*" } } })).json();
  assert.ok(!globJson.result.content[0].text.includes(".env"));

  const grepJson = await (await mcpCall({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "node_grep", arguments: { pattern: "API_KEY" } } })).json();
  assert.doesNotMatch(grepJson.result.content[0].text, /real_secret_123456789/);
  assert.match(grepJson.result.content[0].text, /\[REDACTED_SECRET\]/);

  const readmeJson = await (await mcpCall({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "node_read", arguments: { path: "README.md" } } })).json();
  const readmeData = JSON.parse(readmeJson.result.content[0].text);
  assert.equal(readmeData.redacted, false);
  assert.match(readmeData.content, /Token refresh guide/);

  const appJson = await (await mcpCall({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "node_read", arguments: { path: "src/app.ts" } } })).json();
  const appData = JSON.parse(appJson.result.content[0].text);
  assert.equal(appData.redacted, true);
  assert.doesNotMatch(appData.content, /real_secret_123456789/);

  const envJson = await (await mcpCall({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "node_read", arguments: { path: ".env" } } })).json();
  assert.equal(envJson.result.isError, true);

  // Git tools filter .env and redact secrets
  const gitStatusJson = await (await mcpCall({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "node_git_status", arguments: {} } })).json();
  assert.doesNotMatch(gitStatusJson.result.content[0].text, /\.env/);

  const gitDiffJson = await (await mcpCall({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "node_git_diff", arguments: {} } })).json();
  assert.doesNotMatch(gitDiffJson.result.content[0].text, /super_hidden_env|real_secret_123456789/);

  const gitLogJson = await (await mcpCall({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "node_git_log", arguments: {} } })).json();
  assert.doesNotMatch(gitLogJson.result.content[0].text, /sk-proj-/);

  // Reject editing a redacted secret line
  const badEditJson = await (
    await mcpCall({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "node_edit", arguments: { path: "src/app.ts", oldString: 'const API_KEY = "real_secret_123456789";', newString: 'const API_KEY = "x";' } },
    })
  ).json();
  assert.equal(badEditJson.result.isError, true);
  assert.match(badEditJson.result.content[0].text, /redacted secrets/);

  // Reject overwriting a file containing secrets
  const badWriteJson = await (
    await mcpCall({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "node_write", arguments: { path: "src/app.ts", content: "export const x = 2;\n", overwrite: true } },
    })
  ).json();
  assert.equal(badWriteJson.result.isError, true);
  assert.match(badWriteJson.result.content[0].text, /redacted secrets/);

  // Concurrent edit approval mid-turn (while ask is still open!)
  const editPromise = mcpCall({
    jsonrpc: "2.0",
    id: 13,
    method: "tools/call",
    params: {
      name: "node_edit",
      arguments: {
        path: "src/app.ts",
        oldString: 'const greeting = "hello";',
        newString: 'const greeting = "xin chao";',
        expectedHash: appData.sha256,
      },
    },
  });
  await new Promise((r) => setImmediate(r));
  const pollApproval = await (await bridge("s1", { action: "next" })).json();
  assert.equal(pollApproval.approval?.kind, "edit");
  assert.equal(pollApproval.approval?.path, "src/app.ts");
  assert.equal(pollApproval.mcpBusy, true);
  await bridge("s1", { action: "reply", id: pollApproval.approval.id, value: true });
  const editJson = await (await editPromise).json();
  assert.equal(editJson.result.isError, false);
  assert.match(files.get("demo/src/app.ts"), /xin chao/);
  assert.match(files.get("demo/src/app.ts"), /real_secret_123456789/);

  // Streaming deltas + tail-only final reply
  await bridge("s1", { action: "delta", id: nextAsk.ask.id, delta: "Đây là " });
  await bridge("s1", { action: "reply", id: nextAsk.ask.id, value: "Đây là repo demo." });
  await turnPromise;

  const textDeltas = events.filter((e) => e.type === "text_delta").map((e) => e.delta);
  assert.deepEqual(textDeltas, ["Đây là ", "repo demo."]);
  assert.ok(events.some((e) => e.type === "tool_call" && e.toolName === "node_tree"));
  assert.ok(events.some((e) => e.type === "tool_result" && e.toolName === "node_edit"));

  // Lease disarmed immediately after turn finishes
  const afterIdle = await (await mcpCall({ jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "node_tree", arguments: {} } })).json();
  assert.equal(afterIdle.result.isError, true);
});

test("muse-mcp: plan mode denies mutations, write/mkdir/delete require approval, revoke aborts turn", async () => {
  const { mcpCall, bridge, runTurn, service, files } = createTestHarness();

  // Plan mode
  const planTurn = runTurn({ writable: false });
  const planAsk = await (await bridge("s1", { action: "next" })).json();
  const planWrite = await (
    await mcpCall({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "node_write", arguments: { path: "new.txt", content: "hi" } },
    })
  ).json();
  assert.equal(planWrite.result.isError, true);
  assert.match(planWrite.result.content[0].text, /plan mode/);
  await bridge("s1", { action: "reply", id: planAsk.ask.id, value: "ok" });
  await planTurn;

  // Writable: create, mkdir, delete with approval + revoke abort
  const writeTurn = runTurn({ writable: true });
  await bridge("s1", { action: "next" });

  const wProm = mcpCall({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "node_write", arguments: { path: "notes.txt", content: "hello" } },
  });
  await new Promise((r) => setImmediate(r));
  const wPoll = await (await bridge("s1", { action: "next" })).json();
  assert.equal(wPoll.approval?.kind, "write");
  await bridge("s1", { action: "reply", id: wPoll.approval.id, value: true });
  assert.equal((await (await wProm).json()).result.isError, false);
  assert.equal(files.get("demo/notes.txt"), "hello");

  const mkProm = mcpCall({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "node_mkdir", arguments: { path: "sub" } },
  });
  await new Promise((r) => setImmediate(r));
  const mkPoll = await (await bridge("s1", { action: "next" })).json();
  assert.equal(mkPoll.approval?.kind, "mkdir");
  await bridge("s1", { action: "reply", id: mkPoll.approval.id, value: true });
  assert.equal((await (await mkProm).json()).result.isError, false);

  const delProm = mcpCall({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "node_delete", arguments: { path: "notes.txt" } },
  });
  await new Promise((r) => setImmediate(r));
  const delPoll = await (await bridge("s1", { action: "next" })).json();
  assert.equal(delPoll.approval?.kind, "delete");
  await bridge("s1", { action: "reply", id: delPoll.approval.id, value: true });
  assert.equal((await (await delProm).json()).result.isError, false);
  assert.equal(files.has("demo/notes.txt"), false);

  // Revoke aborts active turn immediately and locks /muse-mcp
  service.revokeLease();
  await assert.rejects(writeTurn);
  const locked = await (await mcpCall({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "node_tree", arguments: {} } })).json();
  assert.equal(locked.result.isError, true);
});
