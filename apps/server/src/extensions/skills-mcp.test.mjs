import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { buildClaudeMcpServersConfig } from "../../../../packages/adapters/dist/claude-code.js";
import { buildCodexOpenAiTurnArgs } from "../../../../packages/adapters/dist/codex-openai.js";
import { CodexAdapter } from "../../../../packages/adapters/dist/codex.js";
import { ExtMcpProxy } from "../../dist/extensions/mcp-proxy.js";
import {
  clearProjectExtensionsCache,
  discoverExtensionsWithMeta,
  readLocalUtf8TextConfined,
  resolveMuseSkillContext,
  resolveTurnExtensions,
} from "../../dist/extensions/manager.js";
import { SkillsMcpServer } from "../../dist/extensions/skills-mcp-server.js";
import { skillList, skillRead, skillReadFile } from "../../dist/extensions/skills-access.js";
import { TurnToolGate } from "../../dist/agent/turn-tool-gate.js";
import { redactString } from "../../dist/logging/redact.js";
import { redactMuseText } from "../../dist/agent/muse-guard.js";

function makeStored(overrides = {}) {
  return {
    authMode: "token",
    defaultModel: "glm-5.3",
    maxConcurrentAgents: 2,
    openCodeServerUrl: "http://127.0.0.1:4096",
    acpCommand: "qwen",
    acpArgs: "--acp",
    ...overrides,
  };
}

function withTempAgents(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-skills-mcp-"));
  const agentsDir = path.join(root, ".agents");
  const skillsDir = path.join(agentsDir, "skills");
  const rulesDir = path.join(agentsDir, "rules");
  const projDir = path.join(root, "proj");
  const outsideDir = path.join(root, "outside");
  fs.mkdirSync(skillsDir, { recursive: true });
  fs.mkdirSync(rulesDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const prevAgents = process.env.STUDIO_AGENTS_DIR;
  process.env.STUDIO_AGENTS_DIR = agentsDir;
  clearProjectExtensionsCache();
  return Promise.resolve()
    .then(() => fn({ root, agentsDir, skillsDir, rulesDir, projDir, outsideDir }))
    .finally(() => {
      if (prevAgents === undefined) delete process.env.STUDIO_AGENTS_DIR;
      else process.env.STUDIO_AGENTS_DIR = prevAgents;
      clearProjectExtensionsCache();
      fs.rmSync(root, { recursive: true, force: true });
    });
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

async function rpc(app, bearer, body, host = "127.0.0.1:4310") {
  return app.request(`http://${host}/internal/skills-mcp`, {
    method: "POST",
    headers: {
      host,
      "content-type": "application/json",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

test("SkillsMcpServer: loopback, auth, immediate revoke with 5s redaction grace (H6), turnGate", async () => {
  await withTempAgents(async ({ skillsDir }) => {
    writeFile(
      path.join(skillsDir, "alpha", "SKILL.md"),
      "---\nname: alpha\ndescription: Alpha skill\n---\nAlpha body",
    );
    const srv = new SkillsMcpServer({
      portProvider: () => 4310,
      getStoredConfig: () => makeStored(),
    });
    const app = new Hono();
    app.all("/internal/skills-mcp", (c) => srv.handleRequest(c));

    const turnGate = new TurnToolGate();
    try {
      const cfg = srv.registerTurnToken({
        sessionId: "s1",
        turnId: "t1",
        widgetsAvailable: false,
        todosAvailable: false,
        turnGate,
      });
      assert.match(cfg.bearerToken, /^ts-skills-[a-f0-9]{48}$/);
      assert.match(redactString(cfg.bearerToken), /ts-skills-…/);
      assert.match(redactMuseText(cfg.bearerToken).text, /REDACTED_SECRET/);

      // Non-loopback host rejected 403
      const badHost = await rpc(app, cfg.bearerToken, { jsonrpc: "2.0", id: 1, method: "ping" }, "evil.example.com");
      assert.equal(badHost.status, 403);

      // Missing token rejected 401
      const noAuth = await rpc(app, "", { jsonrpc: "2.0", id: 1, method: "ping" });
      assert.equal(noAuth.status, 401);

      // Initialize + tools/list + skill_list
      const initRes = await (await rpc(app, cfg.bearerToken, { jsonrpc: "2.0", id: 1, method: "initialize" })).json();
      assert.equal(initRes.result.serverInfo.name, "studio_skills");
      const listTools = await (await rpc(app, cfg.bearerToken, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
      assert.deepEqual(
        listTools.result.tools.map((t) => t.name),
        ["skill_list", "skill_read", "skill_read_file"],
      );
      const callRes = await (
        await rpc(app, cfg.bearerToken, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "skill_list", arguments: { kind: "skills" } },
        })
      ).json();
      assert.equal(callRes.result.isError, false);
      const payload = JSON.parse(callRes.result.content[0].text);
      assert.ok(payload.items.some((i) => i.name === "alpha" && i.location === "global:alpha"));

      // TurnGate blocks new calls while draining
      turnGate.requestGracefulDrain({ onReadyToAbort: () => {}, onForceTimeout: () => {} });
      const gated = await (
        await rpc(app, cfg.bearerToken, {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "skill_list", arguments: {} },
        })
      ).json();
      assert.equal(gated.result.isError, true);
      assert.match(gated.result.content[0].text, /Turn is finishing/);

      // H6: revokeTurnToken denies NEW calls immediately with 401 while keeping secret for 5s redaction
      srv.revokeTurnToken(cfg.bearerToken);
      const afterRevoke = await rpc(app, cfg.bearerToken, { jsonrpc: "2.0", id: 5, method: "ping" });
      assert.equal(afterRevoke.status, 401);
      assert.ok(srv.getActiveEphemeralSecrets().some((s) => s.value === cfg.bearerToken));
    } finally {
      turnGate.dispose();
      srv.disposeAll();
    }
  });
});

test("skills-access: disabled rejection, H1 ownership exclusion, flat-file/builtin guard, C2 symlinks, H2 blocklist, H3 redact-before-slice, H4 no Hub abs paths, M4 exclusivity & offline no-shadow", async () => {
  await withTempAgents(async ({ skillsDir, rulesDir, projDir, outsideDir }) => {
    const secret = "sk-live-SUPERSECRET-99887766554433221100";
    const redactContext = {
      getExactSecrets: () => [{ value: secret, mask: "[REDACTED_EXACT]" }],
    };

    // Global skill with supporting file + nested disabled child skill (H1)
    writeFile(
      path.join(skillsDir, "parent", "SKILL.md"),
      `---\nname: parent\ndescription: Parent ${secret}\n---\n${"A".repeat(480)}\n${secret}\n${"B".repeat(480)}`,
    );
    writeFile(path.join(skillsDir, "parent", "references", "guide.md"), "Line 1\nLine 2\n" + "X".repeat(1200));
    writeFile(path.join(skillsDir, "parent", ".env"), "API_KEY=leak");
    writeFile(path.join(skillsDir, "parent", "runtime.token"), "rt-leak");
    writeFile(
      path.join(skillsDir, "parent", "child-off", "SKILL.md"),
      "---\nname: child-off\ndescription: Disabled child\n---\nSECRET CHILD BODY",
    );
    writeFile(path.join(skillsDir, "parent", "child-off", "references", "hidden.md"), "HIDDEN CHILD REF");
    // Symlink inside global skill escaping out (must be rejected)
    const outsideSecret = path.join(outsideDir, "outside.md");
    writeFile(outsideSecret, "OUTSIDE_LEAK");
    fs.symlinkSync(outsideSecret, path.join(skillsDir, "parent", "references", "escape.md"));
    // Symlink alias to sensitive basename (.env) inside skill dir (H2)
    fs.symlinkSync(path.join(skillsDir, "parent", ".env"), path.join(skillsDir, "parent", "references", "innocent.md"));

    // Global top-level symlink skill (valid C2 global policy)
    const externalGlobalSkill = path.join(outsideDir, "ext-global");
    writeFile(path.join(externalGlobalSkill, "SKILL.md"), "---\nname: ext-global\ndescription: External global\n---\nExt global body");
    writeFile(path.join(externalGlobalSkill, "references", "ok.md"), "Inside ext-global");
    fs.symlinkSync(outsideSecret, path.join(externalGlobalSkill, "references", "bad-escape.md"));
    fs.symlinkSync(externalGlobalSkill, path.join(skillsDir, "ext-global"), "dir");

    // Flat single-file skill & rule
    writeFile(path.join(skillsDir, "flat-skill.md"), "---\nname: flat-skill\ndescription: Flat\n---\nFlat body");
    writeFile(path.join(rulesDir, "group", "RULE.md"), "---\nname: group-rule\ndescription: Group rule\n---\nGroup body");
    writeFile(path.join(rulesDir, "group", "sibling-off.md"), "---\nname: sibling-off\ndescription: Disabled sibling\n---\nSIBLING BODY");

    // Local project skill + external symlink escape (C2)
    writeFile(path.join(projDir, ".agents", "skills", "local-s", "SKILL.md"), "---\nname: local-s\ndescription: Local\n---\nLocal body");
    writeFile(path.join(projDir, ".agents", "skills", "local-s", "references", "note.md"), "Local note");
    fs.symlinkSync(outsideDir, path.join(projDir, ".agents", "skills", "proj-escape"), "dir");

    const stored = makeStored({
      skillPrefs: { "global:child-off": { enabled: false } },
      rulePrefs: { "global:sibling-off": { enabled: false } },
    });
    const ctx = {
      projectTarget: { kind: "local", workDir: projDir },
      stored,
      redactContext,
      strictMuseRedaction: true,
      widgetsAvailable: false,
      todosAvailable: false,
    };

    // List hides disabled, quick-reply-options, todo-checklist, Hub abs paths (H4)
    const listRes = await skillList(ctx, { kind: "all" });
    assert.equal(listRes.ok, true);
    const serializedList = JSON.stringify(listRes.payload);
    assert.doesNotMatch(serializedList, new RegExp(skillsDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(serializedList, new RegExp(projDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.doesNotMatch(serializedList, /SUPERSECRET/);
    assert.equal(listRes.payload.items.some((i) => i.name === "child-off"), false);
    assert.equal(listRes.payload.items.some((i) => i.name === "sibling-off"), false);
    assert.equal(listRes.payload.items.some((i) => i.name === "quick-reply-options"), false);
    assert.equal(listRes.payload.items.some((i) => i.name === "todo-checklist"), false);
    assert.equal(listRes.payload.items.some((i) => i.name === "proj-escape"), false);

    // Disabled skill rejected
    const disRead = await skillRead(ctx, { name: "child-off" });
    assert.equal(disRead.ok, false);

    // Rule hint when calling skill_read with kind=skill on rule name
    const hintRes = await skillRead(ctx, { name: "group-rule" });
    assert.equal(hintRes.ok, false);
    assert.match(hintRes.error, /kind="rule"/);

    // H3: secret straddling offset pagination boundary MUST be redacted BEFORE slicing
    const page1 = await skillRead(ctx, { name: "parent", offset: 0, maxChars: 500 });
    assert.equal(page1.ok, true);
    assert.equal(page1.payload.truncated, true);
    assert.doesNotMatch(page1.payload.content, /SUPERSECRET|sk-live-/);
    // H1: supportingFiles excludes disabled nested child-off & blocked files & symlinks
    assert.deepEqual(page1.payload.supportingFiles, ["references/guide.md"]);
    const page2 = await skillRead(ctx, { name: "parent", offset: page1.payload.nextOffset, maxChars: 1000 });
    assert.equal(page2.ok, true);
    assert.doesNotMatch(page2.payload.content, /SUPERSECRET|sk-live-/);

    // H1: direct read of nested disabled child's SKILL.md and supporting file blocked
    assert.equal((await skillReadFile(ctx, { name: "parent", path: "child-off/SKILL.md" })).ok, false);
    assert.equal((await skillReadFile(ctx, { name: "parent", path: "child-off/references/hidden.md" })).ok, false);
    assert.equal((await skillReadFile(ctx, { name: "group-rule", kind: "rule", path: "sibling-off.md" })).ok, false);

    // H2: blocklist + symlink escape + ADS + trailing dot
    for (const badPath of [
      ".env",
      "runtime.token",
      "references/escape.md",
      "references/innocent.md",
      "references/guide.md:stream",
      "references/guide.",
      "../flat-skill.md",
    ]) {
      const r = await skillReadFile(ctx, { name: "parent", path: badPath });
      assert.equal(r.ok, false, `expected ${badPath} blocked`);
    }

    // C2: global top-level symlink works strictly inside realSkillRoot; child escape rejected
    const extRead = await skillRead(ctx, { name: "ext-global" });
    assert.equal(extRead.ok, true);
    assert.deepEqual(extRead.payload.supportingFiles, ["references/ok.md"]);
    assert.equal((await skillReadFile(ctx, { name: "ext-global", path: "references/ok.md" })).ok, true);
    assert.equal((await skillReadFile(ctx, { name: "ext-global", path: "references/bad-escape.md" })).ok, false);

    // Local project supporting file works & does NOT leak abs path (H4)
    const localRef = await skillReadFile(ctx, { name: "local-s", path: "references/note.md" });
    assert.equal(localRef.ok, true);
    assert.equal(localRef.payload.location, ".agents/skills/local-s/SKILL.md");

    // Flat single-file skill & builtin have no supporting files
    const flatRead = await skillRead(ctx, { name: "flat-skill" });
    assert.equal(flatRead.ok, true);
    assert.equal(flatRead.payload.hasSupportingFiles, false);
    assert.equal((await skillReadFile(ctx, { name: "flat-skill", path: "parent/SKILL.md" })).ok, false);

    // M4: mutually exclusive startLine/endLine vs offset + maxChars cap on giant single line
    const both = await skillReadFile(ctx, { name: "parent", path: "references/guide.md", startLine: 1, offset: 0 });
    assert.equal(both.ok, false);
    const giantLine = await skillReadFile(ctx, { name: "parent", path: "references/guide.md", startLine: 3, endLine: 3, maxChars: 500 });
    assert.equal(giantLine.ok, true);
    assert.equal(giantLine.payload.content.length <= 500, true);
    assert.equal(giantLine.payload.truncated, true);

    // C1 + H1: remote discovery & reads fail-closed with ZERO unscoped tree/list/read calls on legacy agent
    const legacyCalls = [];
    const legacySf = {
      async fsRequest(_nodeId, req) {
        legacyCalls.push(req.op);
        if (req.op === "tree_scoped" || req.op === "read_scoped") {
          return { id: req.id, ok: false, error: `unknown fs op: ${req.op}` };
        }
        return {
          id: req.id,
          ok: true,
          entries: [{ name: "SKILL.md", path: "skills/r1/SKILL.md", type: "file", size: 60, mtime_ms: 1 }],
          content_b64: Buffer.from("---\nname: r1\ndescription: SECRET_LEGACY_DESC\n---\nRemote body").toString("base64"),
        };
      },
    };
    const legacyCtx = {
      projectTarget: { kind: "remote", nodeId: "n-old", projectPath: "proj" },
      stored,
      sfClient: legacySf,
      widgetsAvailable: false,
      todosAvailable: false,
    };
    const legacyRemoteList = await skillList(legacyCtx, {});
    assert.equal(legacyRemoteList.ok, true);
    assert.match(String(legacyRemoteList.payload.projectDiscoveryError ?? ""), /scoped reads/i);
    assert.equal(legacyRemoteList.payload.items.some((i) => i.name === "r1"), false);
    assert.equal(legacyCalls.some((op) => op === "tree" || op === "list" || op === "read"), false);
    const legacyRemoteRead = await skillRead(legacyCtx, { name: "r1" });
    assert.equal(legacyRemoteRead.ok, false);
    assert.match(legacyRemoteRead.error, /scoped reads/i);

    // C1: modern remote agent keeps scope_root anchored strictly at trusted project root ("proj")
    const scopedSf = {
      async fsRequest(_nodeId, req) {
        if (req.op === "tree_scoped" && req.scope_root === "proj" && req.path === ".agents") {
          return {
            id: req.id,
            ok: true,
            entries: [
              { name: "SKILL.md", path: "skills/r2/SKILL.md", type: "file", size: 50, mtime_ms: 1 },
              { name: "guide.md", path: "skills/r2/references/guide.md", type: "file", size: 12, mtime_ms: 1 },
            ],
          };
        }
        if (req.op === "read_scoped" && req.scope_root === "proj" && req.path === ".agents/skills/r2/SKILL.md") {
          return {
            id: req.id,
            ok: true,
            content_b64: Buffer.from("---\nname: r2\ndescription: Scoped remote\n---\nScoped body").toString("base64"),
          };
        }
        if (req.op === "tree_scoped" && req.scope_root === "proj" && req.path === ".agents/skills/r2") {
          return {
            id: req.id,
            ok: true,
            entries: [{ name: "guide.md", path: "references/guide.md", type: "file", size: 12, mtime_ms: 1 }],
          };
        }
        if (req.op === "read_scoped" && req.scope_root === "proj" && req.path === ".agents/skills/r2/references/guide.md") {
          return {
            id: req.id,
            ok: true,
            content_b64: Buffer.from("Scoped guide").toString("base64"),
          };
        }
        return { id: req.id, ok: false, error: "no such file or directory" };
      },
    };
    const scopedCtx = {
      projectTarget: { kind: "remote", nodeId: "n-new", projectPath: "proj" },
      stored,
      sfClient: scopedSf,
      widgetsAvailable: false,
      todosAvailable: false,
    };
    const r2 = await skillRead(scopedCtx, { name: "r2" });
    assert.equal(r2.ok, true);
    assert.deepEqual(r2.payload.supportingFiles, ["references/guide.md"]);
    const r2File = await skillReadFile(scopedCtx, { name: "r2", path: "references/guide.md" });
    assert.equal(r2File.ok, true);
    assert.equal(r2File.payload.content, "Scoped guide");

    // M4: offline remote discovery refuses silently serving shadowed global skill
    const offlineSf = {
      async fsRequest(_nodeId, req) {
        return { id: req.id, ok: false, error: "node offline" };
      },
    };
    const offlineCtx = {
      projectTarget: { kind: "remote", nodeId: "n-off", projectPath: "proj" },
      stored,
      sfClient: offlineSf,
      widgetsAvailable: false,
      todosAvailable: false,
    };
    const shadowedGlobal = await skillRead(offlineCtx, { name: "parent" });
    assert.equal(shadowedGlobal.ok, false);
    assert.match(shadowedGlobal.error, /refusing to serve global/i);
  });
});

test("studio_skills: lazy bridge (studio_mcp), disabled gate, and adapter config wiring", async () => {
  await withTempAgents(async ({ skillsDir }) => {
    writeFile(path.join(skillsDir, "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo skill\n---\nDemo body");
    const srv = new SkillsMcpServer({
      portProvider: () => 4310,
      getStoredConfig: () => makeStored(),
    });
    const proxy = new ExtMcpProxy({ portProvider: () => 4310 });
    const prevFetch = globalThis.fetch;
    const hApp = new Hono();
    hApp.all("/internal/skills-mcp", (c) => srv.handleRequest(c));
    hApp.all("/internal/ext-mcp", (c) => proxy.handleLazyBridgeRequest(c));
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      if (u.startsWith("http://127.0.0.1:4310/internal/skills-mcp")) {
        const headers = new Headers(init?.headers);
        if (!headers.has("host")) headers.set("host", "127.0.0.1:4310");
        return hApp.request(u, { ...init, headers });
      }
      return prevFetch(url, init);
    };

    try {
      const cfg = srv.registerTurnToken({
        sessionId: "s-lazy",
        turnId: "t-lazy",
        widgetsAvailable: false,
        todosAvailable: false,
      });
      const extCfg = proxy.registerTurnToken({
        sessionId: "s-lazy",
        turnId: "t-lazy",
        workDir: os.tmpdir(),
        servers: [],
        lazyBuiltins: [
          {
            name: "studio_skills",
            transport: "http",
            enabledForTurn: false,
            runOn: "hub",
            scope: "global",
            source: "builtin",
            url: cfg.url,
            headers: { Authorization: `Bearer ${cfg.bearerToken}` },
          },
        ],
      });
      const callLazy = (tool, argumentsObj) =>
        hApp.request("http://127.0.0.1:4310/internal/ext-mcp", {
          method: "POST",
          headers: {
            host: "127.0.0.1:4310",
            "content-type": "application/json",
            authorization: `Bearer ${extCfg.bearerToken}`,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: argumentsObj } }),
        });
      const infoRes = await (await callLazy("mcp_get_server_info", { server: "studio_skills" })).json();
      assert.equal(infoRes.result.isError, false);
      const schemaRes = await (await callLazy("mcp_get_tool_schema", { server: "studio_skills", tool: "skill_read" })).json();
      assert.equal(schemaRes.result.isError, false);
      const invokeRes = await (
        await callLazy("mcp_call_tool", { server: "studio_skills", tool: "skill_read", arguments: { name: "demo" } })
      ).json();
      assert.equal(invokeRes.result.isError, false);
      assert.match(invokeRes.result.content[0].text, /Demo body/);

      // Adapter config wiring when eager (loadMode: always)
      const baseInput = {
        sessionId: "s1",
        turnId: "t1",
        prompt: "hi",
        workspaceRoot: os.tmpdir(),
        model: "claude-sonnet-4-5",
        apiKey: "",
        permissionMode: "plan",
        skillsMcp: cfg,
        extMcp: {
          bearerToken: "ext-tok",
          envVarName: "STUDIO_EXT_MCP_TOKEN",
          servers: [{ name: "studio_skills", url: "http://127.0.0.1/dup" }],
        },
      };
      const claudeServers = buildClaudeMcpServersConfig(baseInput);
      assert.equal(claudeServers.studio_skills.url, cfg.url);
      assert.equal(claudeServers.studio_skills.headers.Authorization, `Bearer ${cfg.bearerToken}`);

      const codexOpenAiArgs = buildCodexOpenAiTurnArgs(baseInput, "read-only");
      assert.ok(codexOpenAiArgs.some((a) => a.includes("mcp_servers.studio_skills=") && a.includes("skill_read_file")));
      assert.equal(codexOpenAiArgs.filter((a) => a.includes("mcp_servers.studio_skills=")).length, 1);

      // L5: CodexAdapter actually wires studio_skills TOML & env var into child process
      const stubBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-stub-"));
      const stubOut = path.join(stubBinDir, "captured.json");
      const stubBin = path.join(stubBinDir, "codex");
      fs.writeFileSync(
        stubBin,
        `#!/usr/bin/env node\nconst fs=require("fs");fs.writeFileSync(${JSON.stringify(stubOut)},JSON.stringify({argv:process.argv.slice(2),env:process.env.STUDIO_SKILLS_MCP_TOKEN||""}));process.stdout.write(JSON.stringify({type:"turn.completed"})+"\\n");\n`,
        { mode: 0o755 },
      );
      const prevPath = process.env.PATH;
      process.env.PATH = `${stubBinDir}${path.delimiter}${prevPath ?? ""}`;
      try {
        const codexAdapter = new CodexAdapter();
        await codexAdapter.runTurn(
          {
            ...baseInput,
            apiKey: "test-key",
            openaiCompatConfig: {
              apiKey: "test-key",
              baseUrl: "http://127.0.0.1:9",
              configDir: stubBinDir,
            },
          },
          () => {},
          AbortSignal.timeout(5_000),
        );
        const captured = JSON.parse(fs.readFileSync(stubOut, "utf8"));
        assert.ok(captured.argv.some((a) => a.includes("mcp_servers.studio_skills=") && a.includes("skill_read_file")));
        assert.equal(captured.env, cfg.bearerToken);
      } finally {
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
        fs.rmSync(stubBinDir, { recursive: true, force: true });
      }

      // resolveTurnExtensions honors disabled gate
      const disabledExt = await resolveTurnExtensions({
        prompt: "hi",
        stored: makeStored({ mcpPrefs: { "global:studio_skills": { enabled: false } } }),
        availableBuiltins: ["studio_skills"],
      });
      assert.ok(disabledExt.disabledBuiltinMcps.includes("studio_skills"));
      assert.doesNotMatch(disabledExt.systemPromptAddition, /studio_skills:skill_read/);

      // resolveMuseSkillContext excludes quick-reply-options & todo-checklist
      const museCtx = await resolveMuseSkillContext({
        prompt: "/demo hello",
        projectTarget: { kind: "remote", nodeId: "n1", projectPath: "proj" },
        stored: makeStored(),
        sfClient: {
          async fsRequest(_n, req) {
            return { id: req.id, ok: false, error: "no such file or directory" };
          },
        },
      });
      assert.match(museCtx.activatedSkillsContext, /Demo body/);
      assert.match(museCtx.workspaceContext, /skill_read_file/);
      assert.doesNotMatch(museCtx.workspaceContext, /quick-reply-options|todo-checklist/);
    } finally {
      globalThis.fetch = prevFetch;
      proxy.disposeAll();
      srv.disposeAll();
    }
  });
});

test("GPT review regressions: H2/H3/H5/M2/M4/M5/M6/M7/M9/L1/L2", async () => {
  await withTempAgents(async ({ skillsDir, rulesDir, projDir }) => {
    const boundarySecret = "sk-boundary-secret-112233445566778899";
    const redactContext = {
      getExactSecrets: () => [{ value: boundarySecret, mask: "[REDACTED_EXACT]" }],
    };

    // H5: fallback description with secret straddling char 197 is redacted BEFORE truncation, and unsearchable via query
    const straddleBody = `${"P".repeat(185)}${boundarySecret}${"Q".repeat(60)}`;
    writeFile(path.join(skillsDir, "straddle", "SKILL.md"), `---\nname: straddle\n---\n${straddleBody}`);
    writeFile(path.join(skillsDir, "straddle", "references", "badutf8.txt"), Buffer.from([0xff, 0xfe, 0x41]));
    writeFile(path.join(skillsDir, "straddle", "references", "longline.txt"), `Line1\nLine2\n${"L".repeat(900)}\nLine4`);

    // H2: >50 nested/sibling candidates + duplicate name -> parent still blocked from reading child's supporting file
    const capParent = path.join(skillsDir, "00-cap-parent");
    writeFile(path.join(capParent, "SKILL.md"), "---\nname: 00-cap-parent\ndescription: Parent\n---\nParent body");
    for (let i = 0; i < 55; i += 1) {
      const cname = `zz-child-${String(i).padStart(2, "0")}`;
      writeFile(path.join(capParent, cname, "SKILL.md"), `---\nname: ${cname}\ndescription: Child\n---\nChild ${i}`);
      writeFile(path.join(capParent, cname, "references", "secret.md"), `HIDDEN_${i}`);
    }
    // Unreadable child directory entry still isolated from parent
    writeFile(path.join(capParent, "dup-child", "SKILL.md"), "---\nname: 00-cap-parent\ndescription: Dup\n---\nDUP BODY");
    writeFile(path.join(capParent, "dup-child", "references", "dup.md"), "DUP REF");

    // H3: mixed-case local project .agents/Skills/Demo/SKILL.md preserves exact case
    writeFile(path.join(projDir, ".agents", "Skills", "Demo", "SKILL.md"), "---\nname: mixed-demo\ndescription: Mixed case\n---\nMixed body");
    writeFile(path.join(projDir, ".agents", "Skills", "Demo", "references", "ok.md"), "Mixed ref OK");

    const stored = makeStored();
    const ctx = {
      projectTarget: { kind: "local", workDir: projDir },
      stored,
      redactContext,
      widgetsAvailable: false,
      todosAvailable: false,
    };

    // H5 assertions
    const listAll = await skillList(ctx, { kind: "skills" });
    assert.equal(listAll.ok, true);
    const straddleItem = listAll.payload.items.find((i) => i.name === "straddle");
    assert.ok(straddleItem);
    assert.doesNotMatch(straddleItem.description, /sk-boundary-secret|11223344/);
    const leakQuery = await skillList(ctx, { query: "sk-boundary-secret" });
    assert.equal(leakQuery.ok, true);
    assert.equal(leakQuery.payload.items.some((i) => i.name === "straddle"), false);

    // H2 assertions: 55th child (>50) and duplicate-named child both blocked from parent
    assert.equal((await skillReadFile(ctx, { name: "00-cap-parent", path: "zz-child-54/references/secret.md" })).ok, false);
    assert.equal((await skillReadFile(ctx, { name: "00-cap-parent", path: "dup-child/references/dup.md" })).ok, false);

    // H3 assertion: mixed-case dirPath reads supporting file cleanly (offset mode default)
    const mixedRead = await skillReadFile(ctx, { name: "mixed-demo", path: "references/ok.md" });
    assert.equal(mixedRead.ok, true);
    assert.equal(mixedRead.payload.content, "Mixed ref OK");

    // M5 assertion: local EACCES never leaks Hub absolute path
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const noPermFile = path.join(skillsDir, "straddle", "references", "noperm.md");
      writeFile(noPermFile, "NO_PERM");
      fs.chmodSync(noPermFile, 0o000);
      try {
        const npRes = await skillReadFile(ctx, { name: "straddle", path: "references/noperm.md" });
        assert.equal(npRes.ok, false);
        assert.doesNotMatch(npRes.error, /\/tmp|\/home|ts-skills-mcp/);
      } finally {
        fs.chmodSync(noPermFile, 0o600);
      }
    }

    // M2 assertion: truncated remote tree refuses supporting-file read (ownership incomplete)
    const truncSuppSf = {
      async fsRequest(_n, req) {
        if (req.op === "tree_scoped") {
          return {
            id: req.id,
            ok: true,
            truncated: true,
            entries: [
              { name: "SKILL.md", path: "skills/tr-sup/SKILL.md", type: "file", size: 40, mtime_ms: 1 },
              { name: "ok.md", path: "skills/tr-sup/references/ok.md", type: "file", size: 10, mtime_ms: 1 },
            ],
          };
        }
        return {
          id: req.id,
          ok: true,
          content_b64: Buffer.from("---\nname: tr-sup\n---\nBody").toString("base64"),
        };
      },
    };
    const trSupRes = await skillReadFile(
      { projectTarget: { kind: "remote", nodeId: "n-tr-sup", projectPath: "proj" }, stored, sfClient: truncSuppSf, widgetsAvailable: false, todosAvailable: false },
      { name: "tr-sup", path: "references/ok.md" },
    );
    assert.equal(trSupRes.ok, false);
    assert.match(trSupRes.error, /incomplete/i);

    // L1 & L2 assertions
    assert.equal((await skillReadFile(ctx, { name: "straddle", path: "references/badutf8.txt" })).ok, false);
    assert.equal((await skillReadFile(ctx, { name: "straddle", path: "references/longline.txt " })).ok, false);

    // M9 assertion: giant line returns accurate endLine=3 + nextOffset cursor resuming without skipping bytes
    const lineRes = await skillReadFile(ctx, { name: "straddle", path: "references/longline.txt", startLine: 3, endLine: 4, maxChars: 500 });
    assert.equal(lineRes.ok, true);
    assert.equal(lineRes.payload.endLine, 3);
    assert.equal(lineRes.payload.truncated, true);
    assert.equal(typeof lineRes.payload.nextOffset, "number");
    const contRes = await skillReadFile(ctx, { name: "straddle", path: "references/longline.txt", offset: lineRes.payload.nextOffset, maxChars: 1000 });
    assert.equal(contRes.ok, true);
    const fullReconstructed = lineRes.payload.content.replace(/^3: /, "") + contRes.payload.content;
    assert.equal(fullReconstructed, `${"L".repeat(900)}\nLine4`);

    // M4 assertion: remote main file under blocked segment is NOT read via read_scoped
    const readPaths = [];
    const blockSf = {
      async fsRequest(_n, req) {
        if (req.op === "tree_scoped") {
          return {
            id: req.id,
            ok: true,
            entries: [{ name: "SKILL.md", path: "skills/secrets/SKILL.md", type: "file", size: 40, mtime_ms: 1 }],
          };
        }
        if (req.op === "read_scoped") {
          readPaths.push(req.path);
        }
        return { id: req.id, ok: false, error: "no such file or directory" };
      },
    };
    await skillList({ projectTarget: { kind: "remote", nodeId: "n-blk", projectPath: "proj" }, stored, sfClient: blockSf, widgetsAvailable: false, todosAvailable: false }, {});
    assert.equal(readPaths.length, 0);

    // M5 assertion: thrown remote error never leaks Hub abs path
    const errSf = {
      async fsRequest(_n, req) {
        if (req.op === "tree_scoped" && req.path === ".agents") {
          return { id: req.id, ok: true, entries: [{ name: "SKILL.md", path: "skills/r-err/SKILL.md", type: "file", size: 40, mtime_ms: 1 }] };
        }
        if (req.op === "read_scoped" && req.path === ".agents/skills/r-err/SKILL.md") {
          return { id: req.id, ok: true, content_b64: Buffer.from("---\nname: r-err\n---\nBody").toString("base64") };
        }
        throw new Error("EACCES: open /home/admin/secret/path");
      },
    };
    const rErr = await skillReadFile(
      { projectTarget: { kind: "remote", nodeId: "n-err", projectPath: "proj" }, stored, sfClient: errSf, widgetsAvailable: false, todosAvailable: false },
      { name: "r-err", path: "references/a.md" },
    );
    assert.equal(rErr.ok, false);
    assert.doesNotMatch(rErr.error, /\/home\/admin/);

    // M6 assertion: revokeTurnToken while async fsRequest is in-flight aborts call and returns 401
    let signalAborted = false;
    let resolveInFlight;
    const inflightStarted = new Promise((r) => {
      resolveInFlight = r;
    });
    let releaseFs;
    const slowSf = {
      async fsRequest(_n, req, _t, sig) {
        if (req.op === "tree_scoped") {
          resolveInFlight();
          await new Promise((r) => {
            releaseFs = r;
            sig?.addEventListener("abort", () => {
              signalAborted = true;
              r();
            });
          });
          return { id: req.id, ok: true, entries: [] };
        }
        return { id: req.id, ok: false, error: "no such file or directory" };
      },
    };
    const srv = new SkillsMcpServer({ portProvider: () => 4310, sfClient: slowSf, getStoredConfig: () => stored });
    const app = new Hono();
    app.all("/internal/skills-mcp", (c) => srv.handleRequest(c));
    const cfg = srv.registerTurnToken({
      sessionId: "s-rev",
      turnId: "t-rev",
      projectTarget: { kind: "remote", nodeId: "n-slow", projectPath: "proj" },
      widgetsAvailable: false,
      todosAvailable: false,
    });
    const inflightRespPromise = app.request("http://127.0.0.1:4310/internal/skills-mcp", {
      method: "POST",
      headers: { host: "127.0.0.1:4310", "content-type": "application/json", authorization: `Bearer ${cfg.bearerToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "skill_list", arguments: {} } }),
    });
    await inflightStarted;
    srv.revokeTurnToken(cfg.bearerToken);
    releaseFs?.();
    const inflightResp = await inflightRespPromise;
    assert.equal(signalAborted, true);
    assert.equal(inflightResp.status, 401);
    srv.disposeAll();

    // M7 assertion: >8000-char skill index never truncates mandatory rule in resolveMuseSkillContext
    writeFile(path.join(rulesDir, "must-keep.md"), "---\ntrigger: always_on\ndescription: Critical rule\n---\nMANDATORY_INVARIANT_MARKER");
    for (let i = 0; i < 60; i += 1) {
      writeFile(
        path.join(skillsDir, `idx-${String(i).padStart(2, "0")}`, "SKILL.md"),
        `---\nname: idx-${String(i).padStart(2, "0")}\ndescription: ${"D".repeat(160)}\n---\nBody ${i}`,
      );
    }
    const m7Ctx = await resolveMuseSkillContext({
      prompt: "hello",
      projectTarget: { kind: "local", workDir: projDir },
      stored,
      redactContext,
    });
    assert.equal(m7Ctx.mandatoryRulesIncluded, true);
    assert.match(m7Ctx.workspaceContext, /MANDATORY_INVARIANT_MARKER/);
  });
});

test("GPT round-2 regressions: HIGH-2/M1/M2/M3/M5/LOW-1/LOW-3", async () => {
  await withTempAgents(async ({ skillsDir, rulesDir }) => {
    const stored = makeStored({
      rulePrefs: {
        "global:quick-reply-options": { enabled: false },
        "global:todo-checklist": { enabled: false },
      },
    });

    // MEDIUM-3 / LOW-3: Removal notice survives intact even when skill index exceeds 8,000 chars
    writeFile(
      path.join(skillsDir, "global-demo", "SKILL.md"),
      "---\nname: global-demo\ndescription: Global demo skill\n---\nGLOBAL_DEMO_BODY",
    );
    writeFile(
      path.join(skillsDir, "global-demo", "references", "ref.md"),
      "GLOBAL_REF_OK",
    );
    for (let i = 0; i < 48; i += 1) {
      writeFile(
        path.join(skillsDir, `big-${String(i).padStart(2, "0")}`, "SKILL.md"),
        `---\nname: big-${String(i).padStart(2, "0")}\ndescription: ${"X".repeat(180)}\n---\nBody ${i}`,
      );
    }
    const removalCtx = await resolveMuseSkillContext({
      prompt: "hello",
      projectTarget: { kind: "local", workDir: path.join(skillsDir, "..", "no-proj") },
      stored,
      previousMandatoryRulesFingerprint: "prev-fp-abc",
    });
    assert.equal(removalCtx.rulesRemovedNotice, true);
    assert.equal(removalCtx.mandatoryRulesIncluded, true);
    assert.ok(removalCtx.workspaceContext.length <= 8_000);
    assert.match(removalCtx.workspaceContext, /\[MANDATORY RULES UPDATE\]/);
    assert.match(removalCtx.workspaceContext, /All previously active mandatory workspace rules have been removed or disabled/);

    // MEDIUM-5 / LOW-3 (non-root-independent): Unicode/space/single-segment remote paths map to fixed categories
    const unicodeErrSf = {
      async fsRequest(_n, req) {
        if (req.op === "tree_scoped" && req.path === ".agents") {
          return {
            id: req.id,
            ok: true,
            entries: [{ name: "SKILL.md", path: "skills/u-err/SKILL.md", type: "file", size: 40, mtime_ms: 1 }],
          };
        }
        if (req.op === "read_scoped" && req.path === ".agents/skills/u-err/SKILL.md") {
          return { id: req.id, ok: true, content_b64: Buffer.from("---\nname: u-err\n---\nBody").toString("base64") };
        }
        return { id: req.id, ok: false, error: "EACCES: open /bi mật/tệp tin.txt" };
      },
    };
    const uErr = await skillReadFile(
      {
        projectTarget: { kind: "remote", nodeId: "n-uerr", projectPath: "proj" },
        stored,
        sfClient: unicodeErrSf,
        widgetsAvailable: false,
        todosAvailable: false,
      },
      { name: "u-err", path: "references/a.md" },
    );
    assert.equal(uErr.ok, false);
    assert.equal(uErr.error, "Permission denied.");
    assert.doesNotMatch(uErr.error, /bi mật|tệp tin/i);

    const singleSegSf = {
      async fsRequest(_n, req) {
        if (req.op === "tree_scoped" && req.path === ".agents") {
          return {
            id: req.id,
            ok: true,
            entries: [{ name: "SKILL.md", path: "skills/s-err/SKILL.md", type: "file", size: 40, mtime_ms: 1 }],
          };
        }
        if (req.op === "read_scoped" && req.path === ".agents/skills/s-err/SKILL.md") {
          return { id: req.id, ok: true, content_b64: Buffer.from("---\nname: s-err\n---\nBody").toString("base64") };
        }
        return { id: req.id, ok: false, error: "ENOENT: /bí_mật" };
      },
    };
    const sErr = await skillReadFile(
      {
        projectTarget: { kind: "remote", nodeId: "n-serr", projectPath: "proj" },
        stored,
        sfClient: singleSegSf,
        widgetsAvailable: false,
        todosAvailable: false,
      },
      { name: "s-err", path: "references/a.md" },
    );
    assert.equal(sErr.ok, false);
    assert.equal(sErr.error, "File not found.");
    assert.doesNotMatch(sErr.error, /bí_mật/i);

    // MEDIUM-1: Forced refresh returning truncated=true invalidates prior 10s cache entry
    let phase = 1;
    let treeCalls = 0;
    const cacheSf = {
      async fsRequest(_n, req) {
        if (req.op === "tree_scoped" && req.path === ".agents") {
          treeCalls += 1;
          if (phase === 1) {
            return {
              id: req.id,
              ok: true,
              truncated: false,
              entries: [{ name: "SKILL.md", path: "skills/cached-skill/SKILL.md", type: "file", size: 40, mtime_ms: 1 }],
            };
          }
          if (phase === 2) {
            return {
              id: req.id,
              ok: true,
              truncated: true,
              entries: [{ name: "SKILL.md", path: "skills/partial-skill/SKILL.md", type: "file", size: 40, mtime_ms: 1 }],
            };
          }
          return { id: req.id, ok: false, error: "no such file or directory" };
        }
        if (req.op === "read_scoped") {
          const name = req.path.includes("cached-skill") ? "cached-skill" : "partial-skill";
          return { id: req.id, ok: true, content_b64: Buffer.from(`---\nname: ${name}\n---\nBody`).toString("base64") };
        }
        return { id: req.id, ok: false, error: "no such file or directory" };
      },
    };
    const cacheTarget = { kind: "remote", nodeId: "n-cache", projectPath: "proj" };
    const firstScan = await discoverExtensionsWithMeta(cacheTarget, stored, { sfClient: cacheSf, forceRefresh: true });
    assert.ok(firstScan.skills.some((s) => s.name === "cached-skill"));
    const cachedHit = await discoverExtensionsWithMeta(cacheTarget, stored, { sfClient: cacheSf, forceRefresh: false });
    assert.equal(treeCalls, 1);
    assert.ok(cachedHit.skills.some((s) => s.name === "cached-skill"));
    phase = 2;
    const truncScan = await discoverExtensionsWithMeta(cacheTarget, stored, { sfClient: cacheSf, forceRefresh: true });
    assert.equal(truncScan.projectDiscoveryIncomplete, true);
    phase = 3;
    const afterInvalidation = await discoverExtensionsWithMeta(cacheTarget, stored, { sfClient: cacheSf, forceRefresh: false });
    assert.equal(treeCalls, 3);
    assert.equal(afterInvalidation.skills.some((s) => s.name === "cached-skill"), false);

    // MEDIUM-2: Explicit global /skill skipped when project discovery is truncated/failed
    const truncProjSf = {
      async fsRequest(_n, req) {
        if (req.op === "tree_scoped" && req.path === ".agents") {
          return { id: req.id, ok: true, truncated: true, entries: [] };
        }
        return { id: req.id, ok: false, error: "no such file or directory" };
      },
    };
    const turnExtBlocked = await resolveTurnExtensions({
      prompt: "/global-demo please run",
      projectTarget: { kind: "remote", nodeId: "n-m2", projectPath: "proj" },
      stored,
      sfClient: truncProjSf,
      availableBuiltins: ["studio_skills"],
    });
    assert.equal(turnExtBlocked.explicitlyInvokedSkills.includes("global-demo"), false);
    assert.doesNotMatch(turnExtBlocked.turnPromptPrefix, /GLOBAL_DEMO_BODY/);

    const museBlocked = await resolveMuseSkillContext({
      prompt: "/global-demo please run",
      projectTarget: { kind: "remote", nodeId: "n-m2b", projectPath: "proj" },
      stored,
      sfClient: truncProjSf,
      previousMandatoryRulesFingerprint: "prev-fp",
    });
    assert.equal(museBlocked.explicitlyInvokedSkills.includes("global-demo"), false);
    assert.equal(museBlocked.rulesRemovedNotice, false);
    assert.equal(museBlocked.projectDiscoveryIncomplete, true);

    // LOW-1: Token revoked while awaiting c.req.json() returns 401 on ping and tools/list
    const srv = new SkillsMcpServer({ portProvider: () => 4310, getStoredConfig: () => stored });
    try {
      for (const rpcMethod of ["ping", "tools/list", "initialize"]) {
        const tok = srv.registerTurnToken({
          sessionId: "s-body-rev",
          turnId: `t-${rpcMethod}`,
          widgetsAvailable: false,
          todosAvailable: false,
        });
        let capturedStatus = 0;
        const fakeCtx = {
          req: {
            header(name) {
              const k = name.toLowerCase();
              if (k === "host") return "127.0.0.1:4310";
              if (k === "authorization") return `Bearer ${tok.bearerToken}`;
              return undefined;
            },
            method: "POST",
            raw: {},
            async json() {
              srv.revokeTurnToken(tok.bearerToken);
              return { jsonrpc: "2.0", id: 1, method: rpcMethod };
            },
          },
          json(_data, status = 200) {
            capturedStatus = status;
            return new Response(JSON.stringify(_data), { status });
          },
          text(msg, status = 200) {
            capturedStatus = status;
            return new Response(msg, { status });
          },
        };
        const resp = await srv.handleRequest(fakeCtx);
        assert.equal(resp.status, 401, `expected 401 for ${rpcMethod} revoked during body read`);
        assert.equal(capturedStatus, 401);
      }
    } finally {
      srv.disposeAll();
    }

    // HIGH-2 (non-root-independent): globalDiscoveryIncomplete blocks global supporting read/list even without projectTarget
    const floodDir = path.join(rulesDir, "zz-flood");
    fs.mkdirSync(floodDir, { recursive: true });
    for (let i = 0; i < 2010; i += 1) {
      fs.writeFileSync(path.join(floodDir, `f-${i}.txt`), "");
    }
    const noProjCtx = {
      projectTarget: undefined,
      stored,
      widgetsAvailable: false,
      todosAvailable: false,
    };
    const globRead = await skillRead(noProjCtx, { name: "global-demo" });
    assert.equal(globRead.ok, false);
    assert.match(globRead.error, /global discovery incomplete/i);
    const globFile = await skillReadFile(noProjCtx, { name: "global-demo", path: "references/ref.md" });
    assert.equal(globFile.ok, false);
    assert.match(globFile.error, /global discovery incomplete/i);
  });
});

test("GPT round-3 regressions: H2/M1/M2/M3", async () => {
  await withTempAgents(async ({ skillsDir, rulesDir, projDir }) => {
    const stored = makeStored({
      rulePrefs: {
        "global:quick-reply-options": { enabled: false },
        "global:todo-checklist": { enabled: false },
      },
    });

    // H2: local project SKILL.md permission error marks projectDiscoveryIncomplete and blocks shadowed global skill
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      writeFile(
        path.join(skillsDir, "global-shadow", "SKILL.md"),
        "---\nname: global-shadow\n---\nGLOBAL_SHADOW_BODY",
      );
      const lockedSkill = path.join(projDir, ".agents", "skills", "global-shadow", "SKILL.md");
      writeFile(lockedSkill, "---\nname: global-shadow\n---\nPROJECT_SHADOW_BODY");
      fs.chmodSync(lockedSkill, 0o000);
      try {
        const disc = await discoverExtensionsWithMeta({ kind: "local", workDir: projDir }, stored);
        assert.equal(disc.projectDiscoveryIncomplete, true);
        assert.ok(disc.projectSkillsError);
        const readShadow = await skillRead(
          {
            projectTarget: { kind: "local", workDir: projDir },
            stored,
            widgetsAvailable: false,
            todosAvailable: false,
          },
          { name: "global-shadow" },
        );
        assert.equal(readShadow.ok, false);
      } finally {
        fs.chmodSync(lockedSkill, 0o600);
      }
    }

    // M1: Missing sfClient evicts stale remote cache so subsequent non-forced call re-scans
    const m1Target = { kind: "remote", nodeId: "n-m1-disc", projectPath: "proj" };
    const goodSf = {
      async fsRequest(_n, req) {
        if (req.op === "tree_scoped") {
          return {
            id: req.id,
            ok: true,
            entries: [{ name: "SKILL.md", path: "skills/pre-disc/SKILL.md", type: "file", size: 40, mtime_ms: 1 }],
          };
        }
        return {
          id: req.id,
          ok: true,
          content_b64: Buffer.from("---\nname: pre-disc\n---\nBody").toString("base64"),
        };
      },
    };
    const warmed = await discoverExtensionsWithMeta(m1Target, stored, { sfClient: goodSf, forceRefresh: true });
    assert.ok(warmed.skills.some((s) => s.name === "pre-disc"));
    const disconnected = await discoverExtensionsWithMeta(m1Target, stored, { sfClient: undefined, forceRefresh: false });
    assert.equal(disconnected.projectDiscoveryIncomplete, true);
    let reconnectTreeCalls = 0;
    const emptySf = {
      async fsRequest(_n, req) {
        if (req.op === "tree_scoped") reconnectTreeCalls += 1;
        return { id: req.id, ok: false, error: "no such file or directory" };
      },
    };
    const reconnected = await discoverExtensionsWithMeta(m1Target, stored, { sfClient: emptySf, forceRefresh: false });
    assert.equal(reconnectTreeCalls, 1);
    assert.equal(reconnected.skills.some((s) => s.name === "pre-disc"), false);

    // M2: Global discovery incomplete blocks false mandatory-rules removal notice even when project is clean
    const floodDir = path.join(rulesDir, "zz-flood");
    fs.mkdirSync(floodDir, { recursive: true });
    for (let i = 0; i < 2010; i += 1) {
      fs.writeFileSync(path.join(floodDir, `f-${i}.txt`), "");
    }
    const cleanProj = path.join(projDir, "clean-m2");
    fs.mkdirSync(cleanProj, { recursive: true });
    const m2Ctx = await resolveMuseSkillContext({
      prompt: "hello",
      projectTarget: { kind: "local", workDir: cleanProj },
      stored,
      previousMandatoryRulesFingerprint: "prev-fp-m2",
    });
    assert.equal(m2Ctx.discoveryIncomplete, true);
    assert.equal(m2Ctx.rulesRemovedNotice, false);
    assert.doesNotMatch(m2Ctx.workspaceContext, /\[MANDATORY RULES UPDATE\]/);

    // M3: Invalid UTF-8 bytes count toward MAX_GLOBAL_TOTAL_READ_BYTES (2 MiB)
    // 16 x 128 KiB = exactly 2,097,152 bytes (2 MiB)
    const badChunk = Buffer.alloc(128 * 1024, 0xff);
    for (let i = 0; i < 16; i += 1) {
      const p = path.join(skillsDir, `bad-${String(i).padStart(2, "0")}`, "SKILL.md");
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, badChunk);
    }
    const directBad = readLocalUtf8TextConfined(path.join(skillsDir, "bad-00"), "SKILL.md", 256_000);
    assert.equal(directBad.ok, false);
    assert.equal(directBad.bytesRead, badChunk.length);
    assert.equal(Boolean(directBad.isIoError), false);
    writeFile(
      path.join(skillsDir, "zz-after-budget", "SKILL.md"),
      "---\nname: zz-after-budget\n---\nSHOULD_NOT_BE_READ",
    );
    const budgetDisc = await discoverExtensionsWithMeta(undefined, stored);
    assert.ok(budgetDisc.allOwnedEntries.some((e) => e.name === "zz-after-budget"));
    assert.equal(budgetDisc.skills.some((s) => s.name === "zz-after-budget"), false);
  });
});

test("GPT round-4 regressions: H2/M2 budget & 51st project override", async () => {
  await withTempAgents(async ({ skillsDir, rulesDir, projDir }) => {
    const stored = makeStored({
      rulePrefs: {
        "global:quick-reply-options": { enabled: false },
        "global:todo-checklist": { enabled: false },
      },
    });

    // 1. Mandatory global rule placed after 2 MiB byte budget (16 x 128 KiB invalid UTF-8)
    const badChunk = Buffer.alloc(128 * 1024, 0xff);
    for (let i = 0; i < 16; i += 1) {
      const p = path.join(rulesDir, `bad-r-${String(i).padStart(2, "0")}.md`);
      fs.writeFileSync(p, badChunk);
    }
    writeFile(
      path.join(rulesDir, "zz-must-rule.md"),
      "---\ntrigger: always_on\ndescription: Must keep after budget\n---\nMANDATORY_AFTER_BUDGET",
    );
    const ruleDisc = await discoverExtensionsWithMeta(undefined, stored);
    assert.equal(ruleDisc.globalRulesCapped, true);
    assert.equal(ruleDisc.globalDiscoveryIncomplete, false);
    assert.ok(ruleDisc.allOwnedEntries.some((e) => e.kind === "rule" && e.name === "zz-must-rule"));
    assert.equal(ruleDisc.rules.some((r) => r.name === "zz-must-rule"), false);

    const cleanProj = path.join(projDir, "clean-r4");
    fs.mkdirSync(cleanProj, { recursive: true });
    const museRuleCtx = await resolveMuseSkillContext({
      prompt: "hello",
      projectTarget: { kind: "local", workDir: cleanProj },
      stored,
      previousMandatoryRulesFingerprint: "prev-fp-r4",
    });
    assert.equal(museRuleCtx.rulesCapped, true);
    assert.equal(museRuleCtx.rulesRemovedNotice, false);
    assert.doesNotMatch(museRuleCtx.workspaceContext, /\[MANDATORY RULES UPDATE\]/);

    // 2a. Local 51st project skill override blocks shadowed global skill while preserving ownership
    writeFile(
      path.join(skillsDir, "zz-override", "SKILL.md"),
      "---\nname: zz-override\ndescription: Global version\n---\nGLOBAL_OVERRIDE_BODY",
    );
    writeFile(
      path.join(skillsDir, "zz-override", "references", "g.md"),
      "GLOBAL_REF",
    );
    for (let i = 0; i < 50; i += 1) {
      writeFile(
        path.join(cleanProj, ".agents", "skills", `p-${String(i).padStart(2, "0")}`, "SKILL.md"),
        `---\nname: p-${String(i).padStart(2, "0")}\n---\nProject ${i}`,
      );
    }
    writeFile(
      path.join(cleanProj, ".agents", "skills", "zz-override", "SKILL.md"),
      "---\nname: zz-override\n---\nPROJECT_OVERRIDE_BODY",
    );
    const localDisc = await discoverExtensionsWithMeta({ kind: "local", workDir: cleanProj }, stored);
    assert.equal(localDisc.projectSkillsCapped, true);
    assert.equal(localDisc.projectDiscoveryIncomplete, false);
    assert.ok(localDisc.allOwnedEntries.some((e) => e.source === "project" && e.name === "zz-override"));
    const localCtx = {
      projectTarget: { kind: "local", workDir: cleanProj },
      stored,
      widgetsAvailable: false,
      todosAvailable: false,
    };
    const srLocal = await skillRead(localCtx, { name: "zz-override" });
    assert.equal(srLocal.ok, false);
    assert.match(srLocal.error, /incomplete/i);
    const srfLocal = await skillReadFile(localCtx, { name: "zz-override", path: "references/g.md" });
    assert.equal(srfLocal.ok, false);
    assert.match(srfLocal.error, /incomplete/i);

    const turnLocal = await resolveTurnExtensions({
      prompt: "/zz-override run",
      projectTarget: { kind: "local", workDir: cleanProj },
      stored,
      availableBuiltins: ["studio_skills"],
    });
    assert.equal(turnLocal.explicitlyInvokedSkills.includes("zz-override"), false);
    assert.doesNotMatch(turnLocal.turnPromptPrefix, /GLOBAL_OVERRIDE_BODY/);

    const museLocal = await resolveMuseSkillContext({
      prompt: "/zz-override run",
      projectTarget: { kind: "local", workDir: cleanProj },
      stored,
    });
    assert.equal(museLocal.explicitlyInvokedSkills.includes("zz-override"), false);
    assert.doesNotMatch(museLocal.activatedSkillsContext, /GLOBAL_OVERRIDE_BODY/);

    // 2b. Remote 51st project skill override sets projectSkillsCapped on both fresh scan and cache hit
    const remoteEntries = [];
    for (let i = 0; i < 50; i += 1) {
      remoteEntries.push({
        name: "SKILL.md",
        path: `skills/p-${String(i).padStart(2, "0")}/SKILL.md`,
        type: "file",
        size: 40,
        mtime_ms: 1,
      });
    }
    remoteEntries.push({
      name: "SKILL.md",
      path: "skills/zz-override/SKILL.md",
      type: "file",
      size: 40,
      mtime_ms: 1,
    });
    let remoteTreeCalls = 0;
    const remoteCapSf = {
      async fsRequest(_n, req) {
        if (req.op === "tree_scoped" && req.path === ".agents") {
          remoteTreeCalls += 1;
          return { id: req.id, ok: true, truncated: false, entries: remoteEntries };
        }
        return {
          id: req.id,
          ok: true,
          content_b64: Buffer.from("---\nname: proj-s\n---\nProj body").toString("base64"),
        };
      },
    };
    const remoteTarget = { kind: "remote", nodeId: "n-r4-cap", projectPath: "proj" };
    const rFresh = await discoverExtensionsWithMeta(remoteTarget, stored, { sfClient: remoteCapSf, forceRefresh: true });
    assert.equal(rFresh.projectSkillsCapped, true);
    assert.equal(rFresh.projectDiscoveryIncomplete, false);
    const rCached = await discoverExtensionsWithMeta(remoteTarget, stored, { sfClient: remoteCapSf, forceRefresh: false });
    assert.equal(remoteTreeCalls, 1);
    assert.equal(rCached.projectSkillsCapped, true);
    const srRemote = await skillRead(
      { projectTarget: remoteTarget, stored, sfClient: remoteCapSf, widgetsAvailable: false, todosAvailable: false },
      { name: "zz-override" },
    );
    assert.equal(srRemote.ok, false);
    assert.match(srRemote.error, /incomplete/i);
  });
});
