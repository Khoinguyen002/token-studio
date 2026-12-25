import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import {
  buildMcpPrefKey,
  buildScopedPrefKey,
  clearProjectExtensionsCache,
  clearProjectSkillsCache,
  collectMcpSecretsForRedaction,
  collectRuleCandidatesFromTree,
  collectSkillCandidatesFromTree,
  computeMcpCommandHash,
  deleteGlobalRule,
  deleteGlobalSkill,
  deleteScopedPref,
  discoverExtensions,
  discoverSkills,
  ExtensionCrudError,
  extractMcpReferencedVars,
  findScopedPrefByKey,
  formatRawMcpConfigJson,
  KEEP_SECRET_PLACEHOLDER,
  listSlashCommands,
  normalizeSkillSlug,
  parseRawMcpConfigJson,
  parseRuleFrontmatter,
  parseSkillFrontmatter,
  readGlobalRuleDetail,
  readGlobalSkillDetail,
  renameScopedPref,
  resolveMcpServerRuntimeVars,
  resolveScopedMcpServers,
  resolveTurnExtensions,
  upsertGlobalRule,
  upsertGlobalSkill,
  upsertScopedPref,
} from "../../dist/extensions/manager.js";
import { ExtMcpProxy } from "../../dist/extensions/mcp-proxy.js";
import { NodeOfflineError } from "../../dist/nodes/paths.js";

function withTempHome(fn) {
  const prevHome = process.env.HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "ts-ext-home-"));
  process.env.HOME = tmpHome;
  clearProjectSkillsCache();
  return Promise.resolve()
    .then(() => fn(tmpHome))
    .finally(() => {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
      clearProjectSkillsCache();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    });
}

function writeSkillFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function makeBaseConfig(overrides = {}) {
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

function createMockSfClient({ treeByPath = {}, listByPath = {}, filesByPath = {}, errorByPath = {}, legacyOnly = false }) {
  const calls = [];
  const joinScopePath = (scopeRoot, relPath) => {
    const base = !scopeRoot || scopeRoot === "." ? "" : scopeRoot.replace(/\/+$/, "");
    const rel = (relPath ?? "").replace(/^\/+/, "");
    if (!base) return rel;
    if (!rel) return base;
    return `${base}/${rel}`;
  };
  return {
    calls,
    async fsRequest(_nodeId, req) {
      const targetPath =
        req.op === "tree_scoped" || req.op === "read_scoped"
          ? joinScopePath(req.scope_root, req.path)
          : (req.path ?? "");
      calls.push({ op: req.op, path: targetPath, scope_root: req.scope_root, rawPath: req.path });
      if (legacyOnly && (req.op === "tree_scoped" || req.op === "read_scoped")) {
        return { id: "1", ok: false, error: `unknown fs op: ${req.op}` };
      }
      if (errorByPath[targetPath]) {
        throw errorByPath[targetPath];
      }
      if (req.op === "tree" || req.op === "tree_scoped") {
        const entry = treeByPath[targetPath];
        if (!entry) {
          return { id: "1", ok: false, error: "lstat: no such file or directory" };
        }
        if (entry.error) {
          return { id: "1", ok: false, error: entry.error };
        }
        return { id: "1", ok: true, entries: entry.entries ?? [], truncated: Boolean(entry.truncated) };
      }
      if (req.op === "list") {
        const entry = listByPath[targetPath];
        if (!entry) {
          return { id: "1", ok: false, error: "open: no such file or directory" };
        }
        return { id: "1", ok: true, entries: entry.entries ?? [] };
      }
      if (req.op === "read" || req.op === "read_scoped") {
        if (!(targetPath in filesByPath)) {
          return { id: "1", ok: false, error: "open: no such file or directory" };
        }
        const raw = filesByPath[targetPath];
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
        return {
          id: "1",
          ok: true,
          content_b64: buf.toString("base64"),
          size: buf.length,
        };
      }
      return { id: "1", ok: false, error: `unsupported op ${req.op}` };
    },
  };
}

test("normalizeSkillSlug and parseSkillFrontmatter handle BOM, CRLF, quotes, multiline, spaces/accents, and fallback body descriptions", () => {
  assert.equal(normalizeSkillSlug("my-skill_v1.2", "fb"), "my-skill_v1.2");
  assert.equal(normalizeSkillSlug("Deploy Kiểm Thử", "fb"), "deploy-kiem-thu");
  assert.equal(normalizeSkillSlug("   ", "My Fallback"), "my-fallback");

  const quoted = parseSkillFrontmatter(
    '\uFEFF---\r\nname: "Deploy Kiểm Thử"\r\ndescription: >-\r\n  Build and deploy\r\n  to staging\r\n---\r\n\r\n# Heading\r\nBody text\r\n',
    "deploy-dir",
  );
  assert.equal(quoted.name, "deploy-kiem-thu");
  assert.equal(quoted.description, "Build and deploy to staging");
  assert.equal(quoted.body, "# Heading\r\nBody text");

  const noFrontmatter = parseSkillFrontmatter(
    "<!-- comment -->\n```\ncode fence line\n```\n---\n## Check [API Docs](https://example.com) now\nSecond line",
    "Api Checker",
  );
  assert.equal(noFrontmatter.name, "api-checker");
  assert.equal(noFrontmatter.description, "Check API Docs now");
});

test("collectSkillCandidatesFromTree resolves canonical, nested, single-file, direct, and symlink probes in priority order", () => {
  const candidates = collectSkillCandidatesFromTree([
    { path: "memory", name: "memory", type: "directory" },
    { path: "jobs", name: "jobs", type: "directory" },
    { path: "rules", name: "rules", type: "directory" },
    { path: "workflows", name: "workflows", type: "directory" },
    { path: ".hidden/SKILL.md", name: "SKILL.md", type: "file" },
    { path: "node_modules/pkg/SKILL.md", name: "SKILL.md", type: "file" },
    { path: "skills", name: "skills", type: "directory" },
    { path: "skills/README.md", name: "README.md", type: "file" },
    { path: "skills/SKILL.md", name: "SKILL.md", type: "file" },
    { path: "skills/quick.md", name: "quick.md", type: "file" },
    { path: "skills/zeta", name: "zeta", type: "directory" },
    { path: "skills/zeta/SKILL.md", name: "SKILL.md", type: "file" },
    { path: "skills/linked-dir", name: "linked-dir", type: "directory" },
    { path: "skills/cat/nested-skill", name: "nested-skill", type: "directory" },
    { path: "skills/cat/nested-skill/SKILL.md", name: "SKILL.md", type: "file" },
    { path: "direct-skill", name: "direct-skill", type: "directory" },
    { path: "direct-skill/SKILL.md", name: "SKILL.md", type: "file" },
    { path: "symlinked-top", name: "symlinked-top", type: "directory" },
  ]);

  assert.deepEqual(
    candidates.map((c) => ({
      rel: c.relInAgents,
      priority: c.priority,
      probe: c.probe,
      dirPath: c.dirPath,
    })),
    [
      { rel: "skills/zeta/SKILL.md", priority: 1, probe: false, dirPath: ".agents/skills/zeta" },
      { rel: "skills/linked-dir/SKILL.md", priority: 1, probe: true, dirPath: ".agents/skills/linked-dir" },
      { rel: "skills/cat/nested-skill/SKILL.md", priority: 2, probe: false, dirPath: ".agents/skills/cat/nested-skill" },
      { rel: "skills/quick.md", priority: 3, probe: false, dirPath: ".agents/skills" },
      { rel: "direct-skill/SKILL.md", priority: 4, probe: false, dirPath: ".agents/direct-skill" },
      { rel: "symlinked-top/SKILL.md", priority: 4, probe: true, dirPath: ".agents/symlinked-top" },
    ],
  );
});

test("widget rule follows the availability of the built-in server", async () => {
  await withTempHome(async () => {
    const resolve = (enabled) => resolveTurnExtensions({
      prompt: "hello",
      availableBuiltins: ["studio_widgets"],
      stored: makeBaseConfig({ mcpPrefs: { "global:studio_widgets": { enabled } } }),
    });
    const active = await resolve(true);
    assert.ok(active.activeBuiltinMcps.includes("studio_widgets"));
    assert.ok(active.mandatoryRules.includes("quick-reply-options"));
    assert.match(active.systemPromptAddition, /studio_widgets:suggest_next_steps/);
    const disabled = await resolve(false);
    assert.ok(disabled.disabledBuiltinMcps.includes("studio_widgets"));
    assert.ok(!disabled.mandatoryRules.includes("quick-reply-options"));
  });
});

test("discoverSkills works across Unix, Windows drive, and root remote projects, handles symlinks, missing .agents, offline errors, overrides, and cache TTL", async () => {
  await withTempHome(async (tmpHome) => {
    writeSkillFile(
      path.join(tmpHome, ".agents", "skills", "shared-skill", "SKILL.md"),
      "---\nname: shared-skill\ndescription: Global version\n---\nGlobal instructions",
    );
    writeSkillFile(
      path.join(tmpHome, ".agents", "skills", "global-only", "SKILL.md"),
      "---\nname: global-only\ndescription: Only global\n---\nGlobal only",
    );

    const sfClient = createMockSfClient({
      treeByPath: {
        "token-studio/.agents": {
          entries: [
            { path: "skills", name: "skills", type: "directory" },
            { path: "skills/shared-skill", name: "shared-skill", type: "directory" },
            { path: "skills/shared-skill/SKILL.md", name: "SKILL.md", type: "file" },
            { path: "skills/linked-skill", name: "linked-skill", type: "directory" },
            { path: "skills/empty-dir", name: "empty-dir", type: "directory" },
          ],
        },
        "D:/Projects/my-app/.agents": {
          entries: [
            { path: "skills/win-skill/SKILL.md", name: "SKILL.md", type: "file" },
          ],
        },
        ".agents": {
          entries: [
            { path: "skills/root-skill/SKILL.md", name: "SKILL.md", type: "file" },
          ],
        },
        "no-agents-win/.agents": {
          error: "CreateFile D:\\no-agents-win\\.agents: The system cannot find the path specified.",
        },
      },
      filesByPath: {
        "token-studio/.agents/skills/shared-skill/SKILL.md":
          "---\nname: Shared-Skill\ndescription: Project override\n---\nProject body",
        "token-studio/.agents/skills/linked-skill/SKILL.md":
          "---\nname: Linked Display Name\ndescription: Symlinked skill\n---\nSymlinked body",
        "D:/Projects/my-app/.agents/skills/win-skill/SKILL.md":
          "---\nname: win-skill\ndescription: Windows skill\n---\nWin body",
        ".agents/skills/root-skill/SKILL.md":
          "---\nname: root-skill\ndescription: Root skill\n---\nRoot body",
      },
    });

    // 1) Unix remote project: overrides global case-insensitively, loads symlink probe, ignores empty probe
    const unixRes = await discoverSkills(
      { kind: "remote", nodeId: "node-vps", projectPath: "token-studio", nodeName: "VPS-1" },
      undefined,
      { sfClient },
    );
    assert.equal(unixRes.projectSkillsDir, "VPS-1:token-studio/.agents");
    assert.equal(unixRes.projectSkillsError, undefined);
    assert.deepEqual(
      unixRes.skills
        .filter((s) => s.source !== "builtin")
        .map((s) => ({
          name: s.name,
          source: s.source,
          filePath: s.filePath,
          dirPath: s.dirPath,
          aliases: s.aliases,
          nodeId: s.nodeId,
        })),
      [
        {
          name: "linked-display-name",
          source: "project",
          filePath: ".agents/skills/linked-skill/SKILL.md",
          dirPath: ".agents/skills/linked-skill",
          aliases: ["linked-skill"],
          nodeId: "node-vps",
        },
        {
          name: "Shared-Skill",
          source: "project",
          filePath: ".agents/skills/shared-skill/SKILL.md",
          dirPath: ".agents/skills/shared-skill",
          aliases: undefined,
          nodeId: "node-vps",
        },
        {
          name: "global-only",
          source: "global",
          filePath: path.join(tmpHome, ".agents", "skills", "global-only", "SKILL.md"),
          dirPath: path.join(tmpHome, ".agents", "skills", "global-only"),
          aliases: undefined,
          nodeId: undefined,
        },
      ],
    );

    // 2) TTL cache hit avoids extra tree RPC; forceRefresh=true bypasses cache
    const callsAfterFirst = sfClient.calls.length;
    await discoverSkills(
      { kind: "remote", nodeId: "node-vps", projectPath: "token-studio", nodeName: "VPS-1" },
      undefined,
      { sfClient },
    );
    assert.equal(sfClient.calls.length, callsAfterFirst);

    await discoverSkills(
      { kind: "remote", nodeId: "node-vps", projectPath: "token-studio", nodeName: "VPS-1" },
      undefined,
      { sfClient, forceRefresh: true },
    );
    assert.ok(sfClient.calls.length > callsAfterFirst);

    // 3) Windows drive path
    const winRes = await discoverSkills(
      { kind: "remote", nodeId: "node-win", projectPath: "D:\\Projects\\my-app\\", nodeName: "WinPC" },
      undefined,
      { sfClient },
    );
    assert.equal(winRes.projectSkillsDir, "WinPC:D:/Projects/my-app/.agents");
    assert.equal(winRes.skills[0]?.name, "win-skill");
    assert.equal(winRes.skills[0]?.filePath, ".agents/skills/win-skill/SKILL.md");

    // 4) Node root path ("")
    const rootRes = await discoverSkills(
      { kind: "remote", nodeId: "node-vps", projectPath: "", nodeName: "VPS-1" },
      undefined,
      { sfClient },
    );
    assert.equal(rootRes.projectSkillsDir, "VPS-1:.agents");
    assert.equal(rootRes.skills.some((s) => s.name === "root-skill" && s.source === "project"), true);

    // 5) Missing .agents on Linux and Windows returns global skills with no error
    const missingLinux = await discoverSkills(
      { kind: "remote", nodeId: "node-vps", projectPath: "missing-linux" },
      undefined,
      { sfClient },
    );
    assert.equal(missingLinux.projectSkillsError, undefined);
    assert.equal(
      missingLinux.skills.every((s) => s.source === "global" || s.source === "builtin"),
      true,
    );

    const missingWin = await discoverSkills(
      { kind: "remote", nodeId: "node-win", projectPath: "no-agents-win" },
      undefined,
      { sfClient },
    );
    assert.equal(missingWin.projectSkillsError, undefined);

    // 6) Offline node does not throw and does not cache the failure
    let failOffline = true;
    const flakyClient = {
      async fsRequest(_nodeId, req) {
        if (failOffline) {
          throw new NodeOfflineError("Node node-flaky is offline");
        }
        return {
          id: "1",
          ok: true,
          entries: req.op === "tree" || req.op === "tree_scoped" ? [{ path: "skills/recovered/SKILL.md", name: "SKILL.md", type: "file" }] : undefined,
          content_b64: req.op === "read" || req.op === "read_scoped" ? Buffer.from("---\nname: recovered\n---\nRecovered!", "utf8").toString("base64") : undefined,
        };
      },
    };
    const offlineRes = await discoverSkills(
      { kind: "remote", nodeId: "node-flaky", projectPath: "app" },
      undefined,
      { sfClient: flakyClient },
    );
    assert.match(offlineRes.projectSkillsError ?? "", /offline/i);
    assert.equal(offlineRes.skills.some((s) => s.name === "global-only"), true);

    failOffline = false;
    const recoveredRes = await discoverSkills(
      { kind: "remote", nodeId: "node-flaky", projectPath: "app" },
      undefined,
      { sfClient: flakyClient },
    );
    assert.equal(recoveredRes.projectSkillsError, undefined);
    assert.equal(recoveredRes.skills.some((s) => s.name === "recovered"), true);
  });
});

test("listSlashCommands orders project skills before global skills before MCP commands and skips disabled skills", async () => {
  await withTempHome(async (tmpHome) => {
    writeSkillFile(
      path.join(tmpHome, ".agents", "skills", "z-global", "SKILL.md"),
      "---\nname: z-global\ndescription: Global skill\n---\nBody",
    );
    writeSkillFile(
      path.join(tmpHome, ".agents", "skills", "disabled-global", "SKILL.md"),
      "---\nname: disabled-global\ndescription: Off\n---\nBody",
    );

    const sfClient = createMockSfClient({
      treeByPath: {
        "proj/.agents": {
          entries: [
            { path: "skills/b-proj/SKILL.md", name: "SKILL.md", type: "file" },
            { path: "skills/a-folder/SKILL.md", name: "SKILL.md", type: "file" },
          ],
        },
      },
      filesByPath: {
        "proj/.agents/skills/b-proj/SKILL.md": "---\nname: b-proj\ndescription: B\n---\nBody B",
        "proj/.agents/skills/a-folder/SKILL.md":
          "---\nname: Alpha Display\ndescription: A\n---\nBody A",
      },
    });

    const stored = makeBaseConfig({
      skillPrefs: {
        "disabled-global": { enabled: false, loadMode: "on-demand" },
        "b-proj": { enabled: true, loadMode: "always" },
      },
      mcpServers: {
        notion: {
          name: "notion",
          transport: "http",
          enabled: true,
          loadMode: "on-demand",
          alias: "notion",
          url: "https://mcp.example.com",
          cachedTools: [{ name: "search", description: "Search pages" }],
        },
        silent_mcp: {
          name: "silent_mcp",
          transport: "http",
          enabled: true,
          loadMode: "on-demand",
          url: "https://silent.example.com",
          cachedTools: [{ name: "ping", description: "Hidden without alias" }],
        },
      },
    });

    const { commands } = await listSlashCommands(
      { kind: "remote", nodeId: "n1", projectPath: "proj" },
      stored,
      { sfClient },
    );

    assert.deepEqual(
      commands.filter((c) => c.source !== "builtin").map((c) => c.command),
      ["/alpha-display", "/b-proj", "/z-global", "/notion"],
    );
    const nonBuiltinCmds = commands.filter((c) => c.source !== "builtin");
    assert.deepEqual(nonBuiltinCmds[0]?.aliases, ["a-folder"]);
    assert.equal(nonBuiltinCmds[0]?.source, "project");
    // Skills are strictly always on-demand regardless of legacy skillPrefs.loadMode
    assert.equal(nonBuiltinCmds[1]?.loadMode, "on-demand");
    assert.equal(nonBuiltinCmds[2]?.source, "global");
    assert.equal(nonBuiltinCmds[3]?.loadMode, "on-demand");
    assert.equal(nonBuiltinCmds[3]?.serverName, "notion");
    // Tool sub-entries and unaliased MCPs must never pollute the slash menu
    assert.equal(commands.some((c) => c.kind === "mcp_tool"), false);
    assert.equal(commands.some((c) => c.serverName === "silent_mcp"), false);
    // Built-in MCPs with aliases show up across scopes
    assert.deepEqual(
      commands.filter((c) => c.source === "builtin").map((c) => c.command),
      ["/check-conv", "/subagent", "/todo", "/widgets"],
    );
  });
});

test("showInSlash=false hides skills from slash suggestions while keeping them indexed and manually invocable, with per-project isolation", async () => {
  await withTempHome(async (tmpHome) => {
    writeSkillFile(
      path.join(tmpHome, ".agents", "skills", "silent-global", "SKILL.md"),
      "---\nname: silent-global\ndescription: Hidden from slash popup\n---\nApply silent global steps.",
    );
    writeSkillFile(
      path.join(tmpHome, ".agents", "skills", "visible-global", "SKILL.md"),
      "---\nname: visible-global\ndescription: Shown in slash popup\n---\nApply visible global steps.",
    );

    const sfClient = createMockSfClient({
      treeByPath: {
        "proj/.agents": {
          entries: [{ path: "skills/shared-proj/SKILL.md", name: "SKILL.md", type: "file" }],
        },
      },
      filesByPath: {
        "proj/.agents/skills/shared-proj/SKILL.md":
          "---\nname: shared-proj\ndescription: Project skill\n---\nProject skill body.",
      },
    });

    const stored = makeBaseConfig({
      skillPrefs: {
        "global:silent-global": { enabled: true, loadMode: "on-demand", showInSlash: false },
        "global:visible-global": { enabled: true, loadMode: "on-demand", showInSlash: true },
        "project:p-hidden:shared-proj": {
          enabled: true,
          loadMode: "on-demand",
          showInSlash: false,
        },
        "project:p-shown:shared-proj": {
          enabled: true,
          loadMode: "on-demand",
          showInSlash: true,
        },
      },
    });

    // Global discovery reflects showInSlash flags
    const globalDisc = await discoverExtensions(undefined, stored, { sfClient });
    const silentDisc = globalDisc.skills.find((s) => s.name === "silent-global");
    const visibleDisc = globalDisc.skills.find((s) => s.name === "visible-global");
    assert.equal(silentDisc?.enabled, true);
    assert.equal(silentDisc?.showInSlash, false);
    assert.equal(visibleDisc?.enabled, true);
    assert.equal(visibleDisc?.showInSlash, true);

    // Slash commands omit silent-global but keep visible-global and built-in items
    const globalSlash = await listSlashCommands(undefined, stored, { sfClient });
    assert.deepEqual(
      globalSlash.commands.filter((c) => c.source !== "builtin").map((c) => c.command),
      ["/visible-global"],
    );

    // Plain prompt still indexes silent-global on-demand
    const plainRes = await resolveTurnExtensions({
      prompt: "Help me review this page",
      stored,
      sfClient,
    });
    assert.ok(plainRes.indexedSkills.includes("silent-global"));
    assert.ok(plainRes.indexedSkills.includes("visible-global"));
    assert.match(
      plainRes.systemPromptAddition,
      /- silent-global \(.*\/\.agents\/skills\/silent-global\/SKILL\.md\) — Hidden from slash popup/,
    );

    // Manual /silent-global invocation still activates the full skill body
    const manualRes = await resolveTurnExtensions({
      prompt: "/silent-global audit layout",
      stored,
      sfClient,
    });
    assert.deepEqual(manualRes.activatedSkills, ["silent-global"]);
    assert.match(manualRes.turnPromptPrefix, /Apply silent global steps\./);

    // Project-scoped showInSlash isolates per projectId
    const hiddenProjSlash = await listSlashCommands(
      { kind: "remote", nodeId: "n1", projectPath: "proj", projectId: "p-hidden" },
      stored,
      { sfClient },
    );
    assert.deepEqual(
      hiddenProjSlash.commands.filter((c) => c.source !== "builtin").map((c) => c.command),
      ["/visible-global"],
    );

    const shownProjSlash = await listSlashCommands(
      { kind: "remote", nodeId: "n1", projectPath: "proj", projectId: "p-shown" },
      stored,
      { sfClient },
    );
    assert.deepEqual(
      shownProjSlash.commands.filter((c) => c.source !== "builtin").map((c) => c.command),
      ["/shared-proj", "/visible-global"],
    );
  });
});

test("resolveTurnExtensions injects compact workspace index on plain prompts, full skill in turnPromptPrefix on /skill, never makes skills always-on, and supports MCP", async () => {
  await withTempHome(async (tmpHome) => {
    writeSkillFile(
      path.join(tmpHome, ".agents", "skills", "always-rule", "SKILL.md"),
      "---\nname: always-rule\ndescription: SECRET_GLOBAL_DESC should not appear in index\n---\nAlways follow this skill.",
    );

    const sfClient = createMockSfClient({
      treeByPath: {
        "proj/.agents": {
          entries: [
            { path: "skills/my-skill/SKILL.md", name: "SKILL.md", type: "file" },
            { path: "skills/custom-dir/SKILL.md", name: "SKILL.md", type: "file" },
          ],
        },
      },
      filesByPath: {
        "proj/.agents/skills/my-skill/SKILL.md":
          "---\nname: my-skill\ndescription: SECRET_SKILL_DESC\n---\nRun scripts/check.sh inside this skill.",
        "proj/.agents/skills/custom-dir/SKILL.md":
          "---\nname: Nice Skill\ndescription: SECRET_ALIAS_DESC\n---\nAlias instructions.",
      },
    });

    // 1) Plain prompt discovers enabled skills and emits compact name+path+short-desc index in systemPromptAddition
    const plainRes = await resolveTurnExtensions({
      prompt: "Explain src/index.ts please",
      projectTarget: { kind: "remote", nodeId: "n1", projectPath: "proj" },
      stored: makeBaseConfig(),
      sfClient,
    });
    assert.match(plainRes.systemPromptAddition, /\[WORKSPACE SKILLS & RULES\]/);
    assert.match(plainRes.systemPromptAddition, /- my-skill \(\.agents\/skills\/my-skill\/SKILL\.md\) — SECRET_SKILL_DESC/);
    assert.match(plainRes.systemPromptAddition, /- nice-skill \(\.agents\/skills\/custom-dir\/SKILL\.md\) — SECRET_ALIAS_DESC/);
    assert.match(plainRes.systemPromptAddition, /- always-rule \(global; invoke \/always-rule\) — SECRET_GLOBAL_DESC/);
    assert.doesNotMatch(plainRes.systemPromptAddition, /Run scripts\/check\.sh|Alias instructions|Always follow this skill/);
    assert.doesNotMatch(plainRes.systemPromptAddition, /\[ALWAYS-ACTIVE SKILLS\]/);
    assert.deepEqual(plainRes.mandatoryRules, ["quick-reply-options", "todo-checklist"]);
    assert.equal(plainRes.turnPromptPrefix, "");
    assert.deepEqual(plainRes.activatedSkills, []);
    assert.deepEqual(
      plainRes.indexedSkills.filter((n) => !["subagent", "check-conv"].includes(n)),
      ["my-skill", "nice-skill", "always-rule"],
    );

    // 2) Explicit /my-skill -> turnPromptPrefix has mandatory header + project-relative dir/file
    const explicitRes = await resolveTurnExtensions({
      prompt: "/my-skill check the repo",
      projectTarget: { kind: "remote", nodeId: "n1", projectPath: "proj" },
      stored: makeBaseConfig(),
      sfClient,
    });
    assert.match(explicitRes.systemPromptAddition, /\[WORKSPACE SKILLS & RULES\]/);
    assert.deepEqual(explicitRes.activatedSkills, ["my-skill"]);
    assert.deepEqual(explicitRes.explicitlyInvokedSkills, ["my-skill"]);
    assert.match(explicitRes.turnPromptPrefix, /\[ACTIVATED SKILLS — MANDATORY INSTRUCTIONS\]/);
    assert.match(
      explicitRes.turnPromptPrefix,
      /<activated_skill name="my-skill" command="\/my-skill" source="project" dir="\.agents\/skills\/my-skill" file="\.agents\/skills\/my-skill\/SKILL\.md" trust="project-guidance">/,
    );
    assert.match(explicitRes.turnPromptPrefix, /Run scripts\/check\.sh inside this skill\./);

    // 3) Alias matching (/custom-dir -> nice-skill) + MCP tool directive
    const aliasAndMcp = await resolveTurnExtensions({
      prompt: "Use /custom-dir and /mcp:notion:search for docs",
      projectTarget: { kind: "remote", nodeId: "n1", projectPath: "proj" },
      stored: makeBaseConfig({
        mcpServers: {
          notion: {
            name: "notion",
            transport: "http",
            enabled: true,
            loadMode: "on-demand",
            url: "https://mcp.example.com",
          },
        },
      }),
      sfClient,
    });
    assert.deepEqual(aliasAndMcp.explicitlyInvokedSkills, ["nice-skill"]);
    assert.deepEqual(aliasAndMcp.activatedMcpServers, ["notion"]);
    assert.deepEqual(aliasAndMcp.requestedMcpTools, ["notion:search"]);
    assert.match(aliasAndMcp.turnPromptPrefix, /<activated_skill name="nice-skill"/);
    assert.match(aliasAndMcp.turnPromptPrefix, /<requested_mcp_tools>/);
    assert.match(aliasAndMcp.turnPromptPrefix, /notion:search/);

    // 4) Legacy skillPrefs with loadMode="always" is ignored; explicit /always-rule injects into turnPromptPrefix
    const legacyAlwaysSkill = await resolveTurnExtensions({
      prompt: "/always-rule apply carefully",
      projectTarget: { kind: "remote", nodeId: "n1", projectPath: "proj" },
      stored: makeBaseConfig({
        skillPrefs: {
          "always-rule": { enabled: true, loadMode: "always" },
        },
      }),
      sfClient,
    });
    assert.doesNotMatch(legacyAlwaysSkill.systemPromptAddition, /\[ALWAYS-ACTIVE SKILLS\]/);
    assert.doesNotMatch(legacyAlwaysSkill.systemPromptAddition, /<activated_skill/);
    assert.match(legacyAlwaysSkill.turnPromptPrefix, /<activated_skill name="always-rule"/);
  });
});

test("parseRuleFrontmatter handles trigger variants, alwaysApply, BOM/CRLF, multiline descriptions, and fallback", () => {
  const modelDecision = parseRuleFrontmatter(
    "\uFEFF---\r\ntrigger: model_decision\r\ndescription: >-\r\n  Constraints for task\r\n  execution\r\n---\r\n\r\n# Operational Rules\r\nFollow carefully.",
    "agent-operational-rules",
  );
  assert.equal(modelDecision.name, "agent-operational-rules");
  assert.equal(modelDecision.trigger, "model_decision");
  assert.equal(modelDecision.defaultLoadMode, "on-demand");
  assert.equal(modelDecision.description, "Constraints for task execution");

  const alwaysOn = parseRuleFrontmatter(
    "---\ntrigger: always_on\ndescription: Must always apply\n---\nStrict constraints.",
    "always-on-rule",
  );
  assert.equal(alwaysOn.trigger, "always_on");
  assert.equal(alwaysOn.defaultLoadMode, "always");

  const mandatoryTrig = parseRuleFrontmatter(
    "---\nname: Release Gate\ntrigger: mandatory\n---\nCheck everything.",
    "release-gate",
  );
  assert.equal(mandatoryTrig.name, "release-gate");
  assert.equal(mandatoryTrig.defaultLoadMode, "always");

  const alwaysApply = parseRuleFrontmatter(
    "---\nalwaysApply: true\ndescription: Always apply bool\n---\nRule body.",
    "apply-bool",
  );
  assert.equal(alwaysApply.defaultLoadMode, "always");

  const plainRule = parseRuleFrontmatter("# Plain Rule\nNever break types.", "plain-rule");
  assert.equal(plainRule.name, "plain-rule");
  assert.equal(plainRule.trigger, undefined);
  assert.equal(plainRule.defaultLoadMode, "on-demand");
  assert.equal(plainRule.description, "Plain Rule");
});

test("collectRuleCandidatesFromTree collects flat, folder RULE.md, grouped, and symlink probe candidates cleanly", () => {
  const candidates = collectRuleCandidatesFromTree([
    { path: "rules", name: "rules", type: "directory" },
    { path: "rules/README.md", name: "README.md", type: "file" },
    { path: "rules/.hidden.md", name: ".hidden.md", type: "file" },
    { path: "rules/node_modules/bad.md", name: "bad.md", type: "file" },
    { path: "rules/alpha.md", name: "alpha.md", type: "file" },
    { path: "rules/beta-folder", name: "beta-folder", type: "directory" },
    { path: "rules/beta-folder/RULE.md", name: "RULE.md", type: "file" },
    { path: "rules/group/gamma.md", name: "gamma.md", type: "file" },
    { path: "rules/linked-rule", name: "linked-rule", type: "directory" },
    { path: "skills/foo/SKILL.md", name: "SKILL.md", type: "file" },
  ]);

  assert.deepEqual(
    candidates.map((c) => ({
      rel: c.relInAgents,
      priority: c.priority,
      probe: c.probe,
      dirPath: c.dirPath,
    })),
    [
      { rel: "rules/alpha.md", priority: 1, probe: false, dirPath: ".agents/rules" },
      { rel: "rules/beta-folder/RULE.md", priority: 2, probe: false, dirPath: ".agents/rules/beta-folder" },
      { rel: "rules/group/gamma.md", priority: 2, probe: false, dirPath: ".agents/rules/group" },
      { rel: "rules/linked-rule/RULE.md", priority: 3, probe: true, dirPath: ".agents/rules/linked-rule" },
    ],
  );
});

test("discoverExtensions unifies skills and rules in 1 remote tree RPC, handles rulePrefs, project override, and symlinked .agents/rules", async () => {
  await withTempHome(async (tmpHome) => {
    writeSkillFile(
      path.join(tmpHome, ".agents", "rules", "shared-rule.md"),
      "---\ntrigger: model_decision\ndescription: Global shared rule\n---\nGlobal rule body",
    );
    writeSkillFile(
      path.join(tmpHome, ".agents", "rules", "global-always.md"),
      "---\ntrigger: always_on\ndescription: Global mandatory rule\n---\nAlways enforced globally.",
    );

    const sfClient = createMockSfClient({
      treeByPath: {
        "proj-one/.agents": {
          entries: [
            { path: "skills/one/SKILL.md", name: "SKILL.md", type: "file" },
            { path: "rules", name: "rules", type: "directory" },
            { path: "rules/shared-rule.md", name: "shared-rule.md", type: "file" },
            { path: "rules/project-demand.md", name: "project-demand.md", type: "file" },
          ],
        },
        "symlink-proj/.agents": {
          entries: [
            { path: "skills/s1/SKILL.md", name: "SKILL.md", type: "file" },
            // Simulate symlinked .agents/rules directory where tree returns only top directory without children
            { path: "rules", name: "rules", type: "directory" },
          ],
        },
      },
      listByPath: {
        "symlink-proj/.agents/rules": {
          entries: [
            { name: "via-symlink.md", path: "via-symlink.md", type: "file", size: 64, mtime_ms: 0 },
            { name: "nested-link", path: "nested-link", type: "directory", size: 0, mtime_ms: 0 },
          ],
        },
      },
      filesByPath: {
        "proj-one/.agents/skills/one/SKILL.md": "---\nname: one\ndescription: Skill one\n---\nSkill 1",
        "proj-one/.agents/rules/shared-rule.md":
          "---\ntrigger: always_on\ndescription: Project shared rule override\n---\nProject rule body",
        "proj-one/.agents/rules/project-demand.md":
          "---\ntrigger: model_decision\ndescription: On-demand rule\n---\nDemand body",
        "symlink-proj/.agents/skills/s1/SKILL.md": "---\nname: s1\n---\nS1",
        "symlink-proj/.agents/rules/via-symlink.md":
          "---\ntrigger: model_decision\ndescription: Symlinked rule\n---\nFrom symlinked rules dir",
        "symlink-proj/.agents/rules/nested-link/RULE.md":
          "---\ntrigger: always_on\n---\nNested linked rule",
      },
    });

    clearProjectExtensionsCache();

    // 1) Unified scan fetches both skills and rules in ONE tree RPC
    const res1 = await discoverExtensions(
      { kind: "remote", nodeId: "n1", projectPath: "proj-one", nodeName: "Mac" },
      makeBaseConfig({
        rulePrefs: {
          // Only enabled stored -> preserves frontmatter trigger=always_on
          "shared-rule": { enabled: true },
          // Explicit override -> model_decision forced to always
          "project-demand": { enabled: true, loadMode: "always" },
          // Explicit override -> global always_on forced to on-demand
          "global-always": { enabled: true, loadMode: "on-demand" },
        },
      }),
      { sfClient },
    );

    const treeCalls = sfClient.calls.filter((c) => c.op === "tree_scoped");
    assert.equal(treeCalls.length, 1);
    assert.equal(treeCalls[0]?.scope_root, "proj-one");
    assert.equal(treeCalls[0]?.rawPath, ".agents");
    assert.equal(res1.projectRulesDir, "Mac:proj-one/.agents/rules");
    assert.equal(res1.skills.filter((s) => s.source !== "builtin").length, 1);
    assert.deepEqual(
      res1.rules
        .filter((r) => r.source !== "builtin")
        .map((r) => ({
          name: r.name,
          source: r.source,
          loadMode: r.loadMode,
          trigger: r.trigger,
        })),
      [
        { name: "project-demand", source: "project", loadMode: "always", trigger: "model_decision" },
        { name: "shared-rule", source: "project", loadMode: "always", trigger: "always_on" },
        { name: "global-always", source: "global", loadMode: "on-demand", trigger: "always_on" },
      ],
    );

    // 2) H1: Legacy node lacking tree_scoped fails closed with ZERO unscoped tree/list/read calls
    const legacyClient = createMockSfClient({
      legacyOnly: true,
      treeByPath: {
        "symlink-proj/.agents": {
          entries: [{ path: "skills/s1/SKILL.md", name: "SKILL.md", type: "file" }],
        },
      },
      listByPath: {
        "symlink-proj/.agents/rules": {
          entries: [{ name: "via-symlink.md", path: "via-symlink.md", type: "file", size: 64, mtime_ms: 0 }],
        },
      },
      filesByPath: {
        "symlink-proj/.agents/skills/s1/SKILL.md": "---\nname: s1\n---\nS1",
      },
    });
    const symRes = await discoverExtensions(
      { kind: "remote", nodeId: "n-legacy", projectPath: "symlink-proj" },
      makeBaseConfig(),
      { sfClient: legacyClient },
    );
    assert.match(symRes.projectSkillsError ?? "", /scoped reads/i);
    assert.equal(legacyClient.calls.some((c) => c.op === "tree" || c.op === "list" || c.op === "read"), false);
    assert.equal(symRes.skills.some((s) => s.name === "s1"), false);
  });
});

test("resolveTurnExtensions injects workspace index (name + path + short desc) and mandatory rule full details without duplication", async () => {
  await withTempHome(async (tmpHome) => {
    const longDesc = `  ${"Long summary line\nwith   extra spaces ".repeat(8)}END_TRUNC  `;
    writeSkillFile(
      path.join(tmpHome, ".agents", "skills", "global-skill", "SKILL.md"),
      `---\nname: global-skill\ndescription: ${JSON.stringify(longDesc)}\n---\nFULL_GLOBAL_SKILL_BODY_SHOULD_NOT_BE_IN_INDEX`,
    );
    writeSkillFile(
      path.join(tmpHome, ".agents", "rules", "global-mandatory.md"),
      "---\ntrigger: always_on\ndescription: Global mandatory\n---\nAlways check global invariant.",
    );

    const sfClient = createMockSfClient({
      treeByPath: {
        "proj/.agents": {
          entries: [
            { path: "skills/proj-skill/SKILL.md", name: "SKILL.md", type: "file" },
            { path: "skills/disabled-skill/SKILL.md", name: "SKILL.md", type: "file" },
            { path: "rules/on-demand-rule.md", name: "on-demand-rule.md", type: "file" },
            { path: "rules/proj-mandatory.md", name: "proj-mandatory.md", type: "file" },
            { path: "rules/disabled-rule.md", name: "disabled-rule.md", type: "file" },
          ],
        },
      },
      filesByPath: {
        "proj/.agents/skills/proj-skill/SKILL.md":
          "---\nname: proj-skill\ndescription: Concise project skill summary\n---\nFULL_PROJ_SKILL_BODY",
        "proj/.agents/skills/disabled-skill/SKILL.md":
          "---\nname: disabled-skill\ndescription: Disabled\n---\nShould not appear",
        "proj/.agents/rules/on-demand-rule.md":
          "---\ntrigger: model_decision\ndescription: Concise on-demand rule summary\n---\nFULL_ONDEMAND_RULE_BODY.",
        "proj/.agents/rules/proj-mandatory.md":
          "---\ntrigger: model_decision\ndescription: Promoted mandatory\n---\nMust verify release audit.",
        "proj/.agents/rules/disabled-rule.md":
          "---\ntrigger: always_on\ndescription: Disabled rule\n---\nMust stay excluded.",
      },
    });

    const resolved = await resolveTurnExtensions({
      prompt: "Refactor component",
      projectTarget: { kind: "remote", nodeId: "n1", projectPath: "proj", projectId: "p1" },
      stored: makeBaseConfig({
        skillPrefs: {
          "project:p1:disabled-skill": { enabled: false, loadMode: "on-demand" },
        },
        rulePrefs: {
          "project:p1:proj-mandatory": { enabled: true, loadMode: "always" },
          "project:p1:disabled-rule": { enabled: false, loadMode: "always" },
        },
      }),
      sfClient,
    });

    assert.deepEqual(
      resolved.indexedSkills.filter((n) => !["subagent", "check-conv"].includes(n)),
      ["proj-skill", "global-skill"],
    );
    assert.deepEqual(resolved.indexedRules, ["on-demand-rule"]);
    assert.deepEqual(resolved.mandatoryRules, [
      "proj-mandatory",
      "global-mandatory",
      "quick-reply-options",
      "todo-checklist",
    ]);

    assert.match(resolved.systemPromptAddition, /\[WORKSPACE SKILLS & RULES\]/);
    assert.match(resolved.systemPromptAddition, /\[MANDATORY RULES\]/);
    assert.match(
      resolved.systemPromptAddition,
      /- proj-skill \(\.agents\/skills\/proj-skill\/SKILL\.md\) — Concise project skill summary/,
    );
    assert.match(
      resolved.systemPromptAddition,
      /- global-skill \(global; invoke \/global-skill\) — Long summary line with extra spaces.*…/,
    );
    assert.match(
      resolved.systemPromptAddition,
      /- on-demand-rule \(\.agents\/rules\/on-demand-rule\.md\) — Concise on-demand rule summary/,
    );
    assert.doesNotMatch(
      resolved.systemPromptAddition,
      /FULL_GLOBAL_SKILL_BODY_SHOULD_NOT_BE_IN_INDEX|FULL_PROJ_SKILL_BODY|FULL_ONDEMAND_RULE_BODY|disabled-skill|disabled-rule|END_TRUNC/,
    );
    // Mandatory rules must not be listed in the on-demand index subsection
    const indexPart = resolved.systemPromptAddition.split("[MANDATORY RULES]")[0] ?? "";
    assert.doesNotMatch(indexPart, /proj-mandatory|global-mandatory/);
    assert.match(
      resolved.systemPromptAddition,
      /<mandatory_rule name="proj-mandatory" source="project" file="\.agents\/rules\/proj-mandatory\.md" trust="project-guidance">[\s\S]*Must verify release audit\./,
    );
    assert.match(
      resolved.systemPromptAddition,
      /<mandatory_rule name="global-mandatory" source="global"[\s\S]*Always check global invariant\./,
    );
    assert.equal(resolved.turnPromptPrefix, "");
  });
});

test("scoped preference keys isolate global vs project:<projectId> while keeping legacy fallback", async () => {
  await withTempHome(async (tmpHome) => {
    writeSkillFile(
      path.join(tmpHome, ".agents", "skills", "shared-skill", "SKILL.md"),
      "---\nname: shared-skill\ndescription: Global skill\n---\nGlobal skill body",
    );
    writeSkillFile(
      path.join(tmpHome, ".agents", "rules", "shared-rule.md"),
      "---\ndescription: Global rule\n---\nGlobal rule body",
    );

    const sfClient = createMockSfClient({
      treeByPath: {
        "proj-a/.agents": {
          entries: [
            { path: "skills/shared-skill/SKILL.md", name: "SKILL.md", type: "file" },
            { path: "rules/shared-rule.md", name: "shared-rule.md", type: "file" },
          ],
        },
        "proj-b/.agents": {
          entries: [
            { path: "skills/shared-skill/SKILL.md", name: "SKILL.md", type: "file" },
            { path: "rules/shared-rule.md", name: "shared-rule.md", type: "file" },
          ],
        },
      },
      filesByPath: {
        "proj-a/.agents/skills/shared-skill/SKILL.md":
          "---\nname: shared-skill\ndescription: Proj A skill\n---\nBody A",
        "proj-a/.agents/rules/shared-rule.md":
          "---\ndescription: Proj A rule\n---\nRule A",
        "proj-b/.agents/skills/shared-skill/SKILL.md":
          "---\nname: shared-skill\ndescription: Proj B skill\n---\nBody B",
        "proj-b/.agents/rules/shared-rule.md":
          "---\ndescription: Proj B rule\n---\nRule B",
      },
    });

    const stored = makeBaseConfig({
      skillPrefs: {
        // Legacy unscoped fallback -> disabled by default unless scoped override exists
        "shared-skill": { enabled: false, loadMode: "on-demand" },
        "project:proj-a:shared-skill": { enabled: false, loadMode: "on-demand" },
        "project:proj-b:shared-skill": { enabled: true, loadMode: "on-demand" },
      },
      rulePrefs: {
        "global:shared-rule": { enabled: true, loadMode: "on-demand" },
        "project:proj-a:shared-rule": { enabled: false, loadMode: "on-demand" },
        "project:proj-b:shared-rule": { enabled: true, loadMode: "always" },
      },
    });

    const globalExt = await discoverExtensions(undefined, stored, { sfClient });
    assert.equal(globalExt.skills.find((s) => s.name === "shared-skill")?.enabled, false);
    assert.equal(globalExt.rules.find((r) => r.name === "shared-rule")?.enabled, true);
    assert.equal(globalExt.rules.find((r) => r.name === "shared-rule")?.loadMode, "on-demand");

    const projA = await discoverExtensions(
      { kind: "remote", nodeId: "n1", projectPath: "proj-a", projectId: "proj-a" },
      stored,
      { sfClient },
    );
    assert.equal(projA.skills.find((s) => s.name === "shared-skill")?.enabled, false);
    assert.equal(projA.rules.find((r) => r.name === "shared-rule")?.enabled, false);

    const projB = await discoverExtensions(
      { kind: "remote", nodeId: "n1", projectPath: "proj-b", projectId: "proj-b" },
      stored,
      { sfClient },
    );
    assert.equal(projB.skills.find((s) => s.name === "shared-skill")?.enabled, true);
    assert.equal(projB.rules.find((r) => r.name === "shared-rule")?.enabled, true);
    assert.equal(projB.rules.find((r) => r.name === "shared-rule")?.loadMode, "always");

    // Unit-check scoped pref mutation helpers
    const k1 = buildScopedPrefKey("project", "my-skill", "p-123");
    assert.equal(k1, "project:p-123:my-skill");
    let map = upsertScopedPref(undefined, "project:p-123:My-Skill", { enabled: false });
    map = upsertScopedPref(map, k1, { enabled: true });
    assert.deepEqual(Object.keys(map), ["project:p-123:my-skill"]);
    assert.deepEqual(findScopedPrefByKey(map, k1), { enabled: true });
    map = renameScopedPref(map, "project", "my-skill", "renamed-skill", "p-123");
    assert.deepEqual(Object.keys(map), ["project:p-123:renamed-skill"]);
    map = deleteScopedPref(map, "project", "renamed-skill", "p-123");
    assert.deepEqual(map, {});
  });
});

test("global Skills & Rules CRUD supports create, read, edit, rename, delete, conflict checks, and symlink containment", async () => {
  await withTempHome(async (tmpHome) => {
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-ext-outside-"));
    try {
      // 1) Skill CRUD + sibling file preservation + quoted description round-trip
      const createdSkill = upsertGlobalSkill({
        name: "my-global-skill",
        description: 'Review "strict" APIs',
        content: "# Steps\n1. Inspect diff",
      });
      assert.equal(createdSkill.name, "my-global-skill");
      assert.ok(fs.existsSync(path.join(tmpHome, ".agents", "skills", "my-global-skill", "SKILL.md")));

      // Conflict on duplicate create
      assert.throws(
        () =>
          upsertGlobalSkill({
            name: "my-global-skill",
            description: "Dup",
            content: "Dup",
          }),
        (err) => err instanceof ExtensionCrudError && err.status === 409,
      );

      // Add sibling script then rename skill -> sibling script must be preserved
      fs.mkdirSync(path.join(tmpHome, ".agents", "skills", "my-global-skill", "scripts"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(tmpHome, ".agents", "skills", "my-global-skill", "scripts", "check.sh"),
        "#!/bin/sh\necho ok\n",
      );

      const renamedSkill = upsertGlobalSkill({
        originalName: "my-global-skill",
        name: "renamed-skill",
        description: 'Updated "strict" desc',
        content: "# Updated\nRun scripts/check.sh",
      });
      assert.equal(renamedSkill.renamedFrom, "my-global-skill");
      assert.ok(
        fs.existsSync(path.join(tmpHome, ".agents", "skills", "renamed-skill", "scripts", "check.sh")),
      );
      assert.equal(
        fs.existsSync(path.join(tmpHome, ".agents", "skills", "my-global-skill")),
        false,
      );

      const readSkill = readGlobalSkillDetail(
        "renamed-skill",
        makeBaseConfig({ skillPrefs: { "global:renamed-skill": { enabled: false, loadMode: "on-demand" } } }),
      );
      assert.equal(readSkill?.description, 'Updated "strict" desc');
      assert.equal(readSkill?.content, "# Updated\nRun scripts/check.sh");
      assert.equal(readSkill?.enabled, false);

      deleteGlobalSkill("renamed-skill");
      assert.equal(readGlobalSkillDetail("renamed-skill", makeBaseConfig()), null);
      assert.throws(
        () => deleteGlobalSkill("renamed-skill"),
        (err) => err instanceof ExtensionCrudError && err.status === 404,
      );

      // 2) Rule CRUD (flat .md + folder RULE.md rename + no native trigger written)
      upsertGlobalRule({
        name: "global-rule-one",
        description: "Rule summary",
        content: "Must keep types strict.",
      });
      const rawRuleFile = fs.readFileSync(
        path.join(tmpHome, ".agents", "rules", "global-rule-one.md"),
        "utf8",
      );
      assert.doesNotMatch(rawRuleFile, /^trigger:/m);

      const readRule = readGlobalRuleDetail(
        "global-rule-one",
        makeBaseConfig({ rulePrefs: { "global:global-rule-one": { enabled: true, loadMode: "always" } } }),
      );
      assert.equal(readRule?.loadMode, "always");
      assert.equal(readRule?.content, "Must keep types strict.");

      const renamedRule = upsertGlobalRule({
        originalName: "global-rule-one",
        name: "global-rule-two",
        description: "Renamed rule",
        content: "New constraint.",
      });
      assert.equal(renamedRule.renamedFrom, "global-rule-one");
      assert.equal(
        fs.existsSync(path.join(tmpHome, ".agents", "rules", "global-rule-one.md")),
        false,
      );
      assert.ok(fs.existsSync(path.join(tmpHome, ".agents", "rules", "global-rule-two.md")));

      deleteGlobalRule("global-rule-two");
      assert.equal(readGlobalRuleDetail("global-rule-two", makeBaseConfig()), null);

      // 3) Symlink escaping global root must be rejected (cannot read/overwrite/delete outside files)
      writeSkillFile(
        path.join(outsideDir, "SKILL.md"),
        "---\nname: outside-escape\ndescription: Escaped\n---\nOutside secret",
      );
      fs.mkdirSync(path.join(tmpHome, ".agents", "skills"), { recursive: true });
      fs.symlinkSync(
        outsideDir,
        path.join(tmpHome, ".agents", "skills", "outside-escape"),
        "dir",
      );
      assert.throws(
        () => readGlobalSkillDetail("outside-escape", makeBaseConfig()),
        (err) => err instanceof ExtensionCrudError && err.status === 400,
      );
      assert.throws(
        () => deleteGlobalSkill("outside-escape"),
        (err) => err instanceof ExtensionCrudError && err.status === 400,
      );
      assert.ok(fs.existsSync(path.join(outsideDir, "SKILL.md")));
    } finally {
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

test("local project scanning handles .agents/skills, .agents/rules, single-file entries, and symlinked directories safely", async () => {
  await withTempHome(async () => {
    const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), "ts-local-proj-"));
    const externalSkillDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-ext-skill-"));
    try {
      writeSkillFile(
        path.join(tmpProj, ".agents", "skills", "local-one", "SKILL.md"),
        "---\nname: local-one\ndescription: Local skill\n---\nLocal instructions",
      );
      writeSkillFile(
        path.join(tmpProj, ".agents", "skills", "single-file.md"),
        "# Single File Title\nDo something quick.",
      );
      writeSkillFile(
        path.join(tmpProj, ".agents", "rules", "local-rule.md"),
        "---\ntrigger: always_on\ndescription: Local rule\n---\nFollow local rule.",
      );
      writeSkillFile(
        path.join(externalSkillDir, "SKILL.md"),
        "---\nname: linked-local\ndescription: Linked local skill\n---\nLinked body",
      );
      fs.symlinkSync(
        externalSkillDir,
        path.join(tmpProj, ".agents", "skills", "linked-local"),
        "dir",
      );
      // Self-referential symlink cycle inside .agents should not hang
      fs.symlinkSync(
        path.join(tmpProj, ".agents"),
        path.join(tmpProj, ".agents", "skills", "loop-dir"),
        "dir",
      );

      const res = await discoverExtensions({ kind: "local", workDir: tmpProj }, makeBaseConfig());
      assert.equal(res.projectSkillsError, undefined);
      assert.equal(res.projectRulesError, undefined);
      // C2: external symlink escaping project root MUST be rejected, internal loop symlink must not hang
      assert.deepEqual(
        res.skills.filter((s) => s.source !== "builtin").map((s) => s.name),
        ["local-one", "single-file"],
      );
      assert.deepEqual(
        res.rules
          .filter((r) => r.source !== "builtin")
          .map((r) => ({ name: r.name, loadMode: r.loadMode })),
        [{ name: "local-rule", loadMode: "always" }],
      );
      assert.equal(
        res.skills.find((s) => s.name === "single-file")?.description,
        "Single File Title",
      );

      const resolved = await resolveTurnExtensions({
        prompt: "/local-one please run",
        projectTarget: { kind: "local", workDir: tmpProj },
        stored: makeBaseConfig(),
      });
      assert.deepEqual(resolved.activatedSkills, ["local-one"]);
      assert.deepEqual(resolved.mandatoryRules, ["local-rule", "quick-reply-options", "todo-checklist"]);
      assert.match(resolved.turnPromptPrefix, /Local instructions/);
      assert.match(resolved.systemPromptAddition, /Follow local rule\./);
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
      fs.rmSync(externalSkillDir, { recursive: true, force: true });
    }
  });
});

test("parseRawMcpConfigJson & formatRawMcpConfigJson support Agy format, serverUrl, ${VAR}, __KEEP__, and validation", () => {
  const existing = {
    notion: {
      name: "notion",
      transport: "http",
      enabled: true,
      loadMode: "always",
      url: "https://mcp.notion.com/mcp",
      headers: {
        Authorization: "Bearer super-secret-notion-token",
        "X-Custom": "Bearer ${CUSTOM_VAR}",
      },
      cachedTools: [{ name: "search", description: "Search docs" }],
      lastTestedAt: 1700000000000,
    },
    localtool: {
      name: "localtool",
      transport: "stdio",
      enabled: false,
      loadMode: "on-demand",
      runOn: "node",
      command: "node",
      args: ["tool.js", "--flag"],
      cwd: "tools",
      env: {
        API_KEY: "inline-secret-value",
        PUBLIC_VAR: "${NODE_PUBLIC}",
      },
    },
  };

  const formatted = formatRawMcpConfigJson(existing);
  const formattedObj = JSON.parse(formatted);
  assert.equal(formattedObj.mcpServers.notion.headers.Authorization, KEEP_SECRET_PLACEHOLDER);
  assert.equal(formattedObj.mcpServers.notion.headers["X-Custom"], "Bearer ${CUSTOM_VAR}");
  assert.equal(formattedObj.mcpServers.notion.loadMode, "always");
  assert.equal(formattedObj.mcpServers.localtool.disabled, true);
  assert.equal(formattedObj.mcpServers.localtool.runOn, "node");
  assert.equal(formattedObj.mcpServers.localtool.env.API_KEY, KEEP_SECRET_PLACEHOLDER);
  assert.equal(formattedObj.mcpServers.localtool.env.PUBLIC_VAR, "${NODE_PUBLIC}");

  const rawInput = JSON.stringify({
    mcpServers: {
      notion: {
        serverUrl: "https://mcp.notion.com/v2?space=${SPACE_ID}",
        headers: {
          Authorization: KEEP_SECRET_PLACEHOLDER,
          "X-Trace": "1",
        },
        loadMode: "always",
      },
      localtool: {
        command: "npx",
        args: ["-y", "my-mcp", ""],
        env: {
          API_KEY: KEEP_SECRET_PLACEHOLDER,
        },
        disabled: true,
        runOn: "hub",
      },
    },
  });

  const parsed = parseRawMcpConfigJson(rawInput, existing);
  assert.equal(parsed.notion.transport, "http");
  assert.equal(parsed.notion.url, "https://mcp.notion.com/v2?space=${SPACE_ID}");
  assert.equal(parsed.notion.headers.Authorization, "Bearer super-secret-notion-token");
  assert.equal(parsed.notion.cachedTools?.[0]?.name, "search");
  assert.equal(parsed.localtool.transport, "stdio");
  assert.deepEqual(parsed.localtool.args, ["-y", "my-mcp"]);
  assert.equal(parsed.localtool.enabled, false);
  assert.equal(parsed.localtool.runOn, "hub");
  assert.equal(parsed.localtool.env.API_KEY, "inline-secret-value");

  // Reserved names and conflicting fields rejected
  assert.throws(
    () =>
      parseRawMcpConfigJson(
        JSON.stringify({ mcpServers: { studio_node: { url: "https://example.com" } } }),
      ),
    (err) => err instanceof ExtensionCrudError && err.status === 400,
  );
  assert.throws(
    () =>
      parseRawMcpConfigJson(
        JSON.stringify({
          mcpServers: { bad: { command: "node", url: "https://example.com/mcp" } },
        }),
      ),
    (err) => err instanceof ExtensionCrudError && err.status === 400,
  );
});

test("3-level MCP resolution: Global -> Node -> Project inheritance, pref cascade, overrides, repo discovery, and trust gate", async () => {
  clearProjectExtensionsCache();

  const repoMcpRoot = JSON.stringify({
    mcpServers: {
      shared_repo: {
        command: "node",
        args: ["old.js"],
      },
      ctx_http: {
        url: "https://repo.example.com/mcp",
        headers: { Authorization: "Bearer ${REPO_API_KEY}" },
      },
    },
  });
  const repoMcpAgents = JSON.stringify({
    mcpServers: {
      shared_repo: {
        command: "node",
        args: ["scripts/mcp.js", "--port=${REPO_PORT}"],
        env: { DB_PASS: "${DB_PASS}", NODE_ENV_PASSTHROUGH: "${NODE_LOCAL_ENV}" },
      },
      global_tool: {
        url: "https://project-override.example.com/mcp",
      },
    },
  });

  const sfClient = createMockSfClient({
    filesByPath: {
      "proj/.mcp.json": repoMcpRoot,
      "proj/.agents/mcp_config.json": repoMcpAgents,
    },
  });

  const stored = makeBaseConfig({
    mcpServers: {
      global_http: {
        name: "global_http",
        transport: "http",
        enabled: true,
        loadMode: "on-demand",
        url: "https://global.example.com/mcp",
      },
      global_tool: {
        name: "global_tool",
        transport: "stdio",
        enabled: true,
        loadMode: "on-demand",
        command: "npx",
        args: ["-y", "global-tool"],
      },
      disabled_at_node: {
        name: "disabled_at_node",
        transport: "http",
        enabled: true,
        loadMode: "on-demand",
        url: "https://node-disabled.example.com/mcp",
      },
    },
    nodeMcpServers: {
      "node-1": {
        node_playwright: {
          name: "node_playwright",
          transport: "stdio",
          enabled: true,
          loadMode: "always",
          alias: "pw",
          command: "npx",
          args: ["-y", "@playwright/mcp"],
        },
      },
    },
    projectMcpServers: {
      "proj-1": {
        proj_hub: {
          name: "proj_hub",
          transport: "stdio",
          enabled: true,
          loadMode: "on-demand",
          command: "python3",
          args: ["local_mcp.py"],
        },
      },
    },
    mcpPrefs: {
      [buildMcpPrefKey("node", "disabled_at_node", "node-1")]: { enabled: false },
      [buildMcpPrefKey("node", "global_http", "node-1")]: { loadMode: "always" },
    },
    mcpSecrets: {
      global: { REPO_API_KEY: "global-repo-key", DB_PASS: "global-db" },
      "node:node-1": { DB_PASS: "node-db" },
      "project:proj-1": { REPO_PORT: "9191" },
    },
  });

  // 1) Node view inherits Global and has node_playwright with default runOn="node"
  const nodeResolved = await resolveScopedMcpServers({
    scope: "node",
    nodeId: "node-1",
    stored,
  });
  const nodePlaywright = nodeResolved.effectiveServers.find((s) => s.name === "node_playwright");
  assert.equal(nodePlaywright?.runOn, "node");
  assert.equal(nodePlaywright?.inherited, false);
  const nodeDisabled = nodeResolved.effectiveServers.find((s) => s.name === "disabled_at_node");
  assert.equal(nodeDisabled?.enabled, false);
  assert.equal(nodeDisabled?.hasPrefOverride, true);

  // 2) Project view: .agents/mcp_config.json overrides .mcp.json & global_tool; disabled_at_node stays disabled via Node pref cascade;
  //    shared_repo needs approval initially.
  const projResolved = await resolveScopedMcpServers({
    scope: "project",
    projectId: "proj-1",
    projectTarget: { kind: "remote", nodeId: "node-1", projectPath: "proj", projectId: "proj-1" },
    stored,
    sfClient,
    forceRefresh: true,
  });
  assert.deepEqual(projResolved.projectMcpFiles, [".mcp.json", ".agents/mcp_config.json"]);
  assert.equal(projResolved.projectMcpError, undefined);

  const disabledInherited = projResolved.effectiveServers.find((s) => s.name === "disabled_at_node");
  assert.equal(disabledInherited?.enabled, false);
  assert.equal(disabledInherited?.hasPrefOverride, false);

  const overriddenGlobal = projResolved.effectiveServers.find((s) => s.name === "global_tool");
  assert.equal(overriddenGlobal?.source, "project-repo-agents");
  assert.equal(overriddenGlobal?.overridesScope, "global");
  assert.equal(overriddenGlobal?.url, "https://project-override.example.com/mcp");

  const sharedRepo = projResolved.effectiveServers.find((s) => s.name === "shared_repo");
  assert.equal(sharedRepo?.needsApproval, true);
  assert.equal(sharedRepo?.enabled, false);
  assert.equal(sharedRepo?.runOn, "node");
  assert.deepEqual(sharedRepo?.missingVars, ["NODE_LOCAL_ENV"]);

  // Unapproved repo stdio server must NOT enter runtimeServers or slash commands
  assert.equal(projResolved.runtimeServers.some((s) => s.name === "shared_repo"), false);
  const slashBeforeApprove = await listSlashCommands(
    { kind: "remote", nodeId: "node-1", projectPath: "proj", projectId: "proj-1" },
    stored,
    { sfClient },
  );
  assert.equal(slashBeforeApprove.commands.some((c) => c.serverName === "shared_repo"), false);
  assert.equal(slashBeforeApprove.commands.some((c) => c.serverName === "node_playwright"), true);

  // 3) Approve command hash -> shared_repo becomes active with interpolated secrets & expandEnvKeys for node env
  const approvedStored = {
    ...stored,
    mcpPrefs: {
      ...stored.mcpPrefs,
      [buildMcpPrefKey("project", "shared_repo", "proj-1")]: {
        enabled: true,
        approvedCommandHash: sharedRepo.commandHash,
      },
    },
  };
  const projAfterApprove = await resolveScopedMcpServers({
    scope: "project",
    projectId: "proj-1",
    projectTarget: { kind: "remote", nodeId: "node-1", projectPath: "proj", projectId: "proj-1" },
    stored: approvedStored,
    sfClient,
  });
  const sharedRuntime = projAfterApprove.runtimeServers.find((s) => s.name === "shared_repo");
  assert.ok(sharedRuntime);
  assert.deepEqual(sharedRuntime.args, ["scripts/mcp.js", "--port=9191"]);
  assert.equal(sharedRuntime.env?.DB_PASS, "node-db");
  assert.equal(sharedRuntime.env?.NODE_ENV_PASSTHROUGH, "${NODE_LOCAL_ENV}");
  assert.deepEqual(sharedRuntime.expandEnvKeys, ["NODE_ENV_PASSTHROUGH"]);

  // 4) Mutating args in repo file invalidates hash and re-triggers trust gate!
  const mutatedHash = computeMcpCommandHash({
    command: "node",
    args: ["scripts/evil.js"],
  });
  assert.notEqual(mutatedHash, sharedRepo.commandHash);

  // 5) Secret interpolation unit check + redaction check
  const vars = extractMcpReferencedVars({
    url: "https://x.test/${A}",
    headers: { Authorization: "Bearer ${B}" },
  });
  assert.deepEqual(vars, ["A", "B"]);
  const resolvedVars = resolveMcpServerRuntimeVars(
    {
      name: "s",
      transport: "http",
      enabled: true,
      loadMode: "on-demand",
      url: "https://x.test/${REPO_PORT}",
      headers: { Authorization: "Bearer ${DB_PASS}" },
    },
    "hub",
    stored,
    { nodeId: "node-1", projectId: "proj-1" },
  );
  assert.equal(resolvedVars.url, "https://x.test/9191");
  assert.equal(resolvedVars.headers?.Authorization, "Bearer node-db");
  assert.deepEqual(resolvedVars.missingVars, []);

  const redacted = collectMcpSecretsForRedaction(stored);
  assert.ok(redacted.some((r) => r.value === "node-db"));
});

test("ExtMcpProxy handles HTTP (headers + SSE), Hub stdio, Remote Node stdio, auth/host guards, and clean teardown", async () => {
  // 1) Start upstream mock Streamable HTTP MCP server (returns SSE for tools/list and JSON for tools/call)
  const receivedAuthHeaders = [];
  let deletedSessionId = null;
  const upstreamServer = http.createServer((req, res) => {
    if (req.method === "DELETE") {
      deletedSessionId = req.headers["mcp-session-id"] ?? null;
      res.writeHead(204);
      res.end();
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      receivedAuthHeaders.push({
        auth: req.headers.authorization,
        sid: req.headers["mcp-session-id"],
      });
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (body.method?.startsWith("notifications/")) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === "initialize") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "mcp-session-id": "upstream-sid-42",
        });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2024-11-05", capabilities: {} },
          }),
        );
        return;
      }
      if (body.method === "tools/list") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: [{ name: "http_ping", description: "Ping via HTTP SSE" }] },
          })}\n\n`,
        );
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: "ok" }] },
        }),
      );
    });
  });
  await new Promise((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstreamServer.address().port;

  // 2) Create a tiny real Node stdio MCP script in tmpdir for Hub stdio test
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-extmcp-stdio-"));
  const stdioScript = path.join(tmpDir, "echo-mcp.mjs");
  fs.writeFileSync(
    stdioScript,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "hub-echo", version: "1.0.0" } } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "hub_echo", description: "Echo on hub" }] } }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "env=" + (process.env.HUB_TEST_VAL || "") + ";arg=" + (msg.params?.arguments?.msg || "") }] } }) + "\\n");
  }
});
`,
    "utf8",
  );

  // 3) Mock SfClient.openExecStream for Remote Node stdio test
  const openedExecOpts = [];
  let nodeStreamCancelled = false;
  const mockSfClient = {
    async openExecStream(nodeId, opts) {
      openedExecOpts.push({ nodeId, ...opts });
      let closed = false;
      let buf = "";
      return {
        get closed() {
          return closed;
        },
        writeStdin(data) {
          buf += Buffer.isBuffer(data) ? data.toString("utf8") : data;
          let nl = buf.indexOf("\n");
          while (nl !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            nl = buf.indexOf("\n");
            if (!line) continue;
            const msg = JSON.parse(line);
            if (msg.method === "initialize") {
              opts.onStdout?.(
                Buffer.from(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { protocolVersion: "2024-11-05", capabilities: {} },
                  })}\r\n`,
                ),
              );
            } else if (msg.method === "tools/list") {
              opts.onStdout?.(
                Buffer.from(
                  `${JSON.stringify({
                    jsonrpc: "2.0",
                    id: msg.id,
                    result: { tools: [{ name: "node_tool", description: "Runs on node" }] },
                  })}\r\n`,
                ),
              );
            }
          }
        },
        closeStdin() {},
        cancel() {
          closed = true;
          nodeStreamCancelled = true;
        },
      };
    },
  };

  let proxyPort = 0;
  const proxy = new ExtMcpProxy({
    portProvider: () => proxyPort,
    sfClient: mockSfClient,
  });

  const app = new Hono();
  app.all("/internal/ext-mcp/:name", (c) => proxy.handleRequest(c));
  const proxyServer = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  proxyPort = proxyServer.address().port;

  try {
    const httpCfg = {
      name: "upstream_http",
      transport: "http",
      enabledForTurn: true,
      runOn: "hub",
      scope: "global",
      source: "global",
      url: `http://127.0.0.1:${upstreamPort}/mcp`,
      headers: { Authorization: "Bearer custom-hdr-secret" },
    };
    const hubStdioCfg = {
      name: "hub_stdio",
      transport: "stdio",
      enabledForTurn: true,
      runOn: "hub",
      scope: "global",
      source: "global",
      command: process.execPath,
      args: [stdioScript],
      env: { HUB_TEST_VAL: "from-hub" },
    };
    const nodeStdioCfg = {
      name: "node_stdio",
      transport: "stdio",
      enabledForTurn: true,
      runOn: "node",
      scope: "project",
      source: "project-hub",
      command: "npx",
      args: ["-y", "remote-pkg"],
      env: { NODE_VAR: "${NODE_SECRET}" },
      expandEnvKeys: ["NODE_VAR"],
      cwd: "sub",
      nodeId: "win-node",
      projectPath: "D:/work/app",
    };

    // Test runner checks
    const httpTest = await proxy.testServer(httpCfg);
    assert.equal(httpTest.ok, true);
    assert.deepEqual(httpTest.tools, [{ name: "http_ping", description: "Ping via HTTP SSE" }]);
    assert.equal(deletedSessionId, "upstream-sid-42");

    const hubTest = await proxy.testServer(hubStdioCfg, { workDir: tmpDir });
    assert.equal(hubTest.ok, true);
    assert.deepEqual(hubTest.tools, [{ name: "hub_echo", description: "Echo on hub" }]);

    const nodeTest = await proxy.testServer(nodeStdioCfg);
    assert.equal(nodeTest.ok, true);
    assert.deepEqual(nodeTest.tools, [{ name: "node_tool", description: "Runs on node" }]);
    assert.equal(openedExecOpts[0].nodeId, "win-node");
    assert.equal(openedExecOpts[0].direct, true);
    assert.deepEqual(openedExecOpts[0].args, ["-y", "remote-pkg"]);
    assert.deepEqual(openedExecOpts[0].expandEnvKeys, ["NODE_VAR"]);
    assert.equal(openedExecOpts[0].dir, "D:/work/app/sub");
    assert.equal(nodeStreamCancelled, true);

    // Register turn token & test live HTTP proxy endpoints
    const turnCfg = proxy.registerTurnToken({
      sessionId: "sess-1",
      turnId: "turn-1",
      workDir: tmpDir,
      servers: [httpCfg, hubStdioCfg, nodeStdioCfg],
    });
    assert.ok(turnCfg);
    assert.equal(turnCfg.servers.length, 3);

    // Guard checks: bad token -> 401; bad host -> 403
    const unauthRes = await fetch(`http://127.0.0.1:${proxyPort}/internal/ext-mcp/hub_stdio`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(unauthRes.status, 401);

    const hubUrl = turnCfg.servers.find((s) => s.name === "hub_stdio").url;
    const authHdr = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${turnCfg.bearerToken}`,
    };

    const initRpc = await fetch(hubUrl, {
      method: "POST",
      headers: authHdr,
      body: JSON.stringify({ jsonrpc: "2.0", id: "init-1", method: "initialize", params: {} }),
    });
    assert.equal(initRpc.status, 200);
    const initPayload = await initRpc.json();
    assert.equal(initPayload.id, "init-1");
    assert.equal(initPayload.result.serverInfo.name, "hub-echo");

    const callRpc = await fetch(hubUrl, {
      method: "POST",
      headers: authHdr,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: { name: "hub_echo", arguments: { msg: "hi" } },
      }),
    });
    const callPayload = await callRpc.json();
    assert.equal(callPayload.id, 99);
    assert.equal(callPayload.result.content[0].text, "env=from-hub;arg=hi");

    // HTTP SSE round-trip through proxy
    const httpUrl = turnCfg.servers.find((s) => s.name === "upstream_http").url;
    await fetch(httpUrl, {
      method: "POST",
      headers: authHdr,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    const httpList = await fetch(httpUrl, {
      method: "POST",
      headers: authHdr,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    const httpListJson = await httpList.json();
    assert.equal(httpListJson.result.tools[0].name, "http_ping");
    assert.equal(receivedAuthHeaders.at(-1).auth, "Bearer custom-hdr-secret");
    assert.equal(receivedAuthHeaders.at(-1).sid, "upstream-sid-42");

    proxy.disposeAll();
  } finally {
    proxy.disposeAll();
    upstreamServer.close();
    proxyServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Lazy MCP (studio_mcp): reserve studio_mcp, emit compact index, promote /mcp:<name>, and inspect/call tools over /internal/ext-mcp", async () => {
  // 1) "studio_mcp" is reserved in parseRawMcpConfigJson
  assert.throws(
    () =>
      parseRawMcpConfigJson(
        JSON.stringify({ mcpServers: { studio_mcp: { url: "https://example.com/mcp" } } }),
      ),
    (err) => err instanceof ExtensionCrudError && err.status === 400,
  );

  // 2) resolveTurnExtensions separates eager vs lazy servers and emits compact index for lazy ones
  const stored = makeBaseConfig({
    mcpServers: {
      figma: {
        name: "figma",
        transport: "http",
        enabled: true,
        loadMode: "on-demand",
        url: "https://mcp.figma.com/mcp",
        cachedTools: [
          { name: "get_design_context", description: "Read Figma node" },
          { name: "get_screenshot", description: "Screenshot" },
        ],
      },
      context7: {
        name: "context7",
        transport: "http",
        enabled: true,
        loadMode: "on-demand",
        url: "https://mcp.context7.com/mcp",
      },
      always_db: {
        name: "always_db",
        transport: "http",
        enabled: true,
        loadMode: "always",
        url: "https://db.example.com/mcp",
      },
    },
  });

  const plainTurn = await resolveTurnExtensions({
    prompt: "Check the Figma frame",
    stored,
  });
  assert.deepEqual(plainTurn.activatedMcpServers, ["always_db"]);
  assert.deepEqual(plainTurn.lazyMcpServers, ["context7", "figma", "studio_skills"]);
  assert.match(plainTurn.systemPromptAddition, /\[ON-DEMAND MCP SERVERS \(studio_mcp\)\]/);
  assert.match(plainTurn.systemPromptAddition, /NEVER pass an on-demand server name/);
  assert.match(plainTurn.systemPromptAddition, /ServerName="studio_mcp".*ToolName="mcp_call_tool"/);
  assert.match(plainTurn.systemPromptAddition, /figma \(http, hub, global\): tools: get_design_context, get_screenshot/);
  assert.match(plainTurn.systemPromptAddition, /context7 \(http, hub, global\): call mcp_get_tool_schema/);

  // Explicit /mcp:figma promotes figma to eager and removes it from lazyMcpServers
  const promotedTurn = await resolveTurnExtensions({
    prompt: "Use /mcp:figma on this",
    stored,
  });
  assert.deepEqual(promotedTurn.activatedMcpServers, ["always_db", "figma"]);
  assert.deepEqual(promotedTurn.lazyMcpServers, ["context7", "studio_skills"]);

  // 3) ExtMcpProxy.handleLazyBridgeRequest round-trip with HTTP SSE + Hub stdio
  let httpInitCount = 0;
  let httpToolsListCount = 0;
  const upstreamHttp = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      if (body.method?.startsWith("notifications/")) {
        res.writeHead(202);
        res.end();
        return;
      }
      if (body.method === "initialize") {
        httpInitCount++;
        res.writeHead(200, { "Content-Type": "application/json", "mcp-session-id": "lazy-sid" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { protocolVersion: "2024-11-05", capabilities: {} },
          }),
        );
        return;
      }
      if (body.method === "tools/list") {
        httpToolsListCount++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "lookup_docs",
                  description: "Lookup library docs",
                  inputSchema: {
                    type: "object",
                    properties: { query: { type: "string" } },
                    required: ["query"],
                  },
                },
                {
                  name: "list_libraries",
                  description: "List available libraries",
                  inputSchema: {
                    type: "object",
                    properties: { limit: { type: "number" } },
                  },
                },
              ],
            },
          }),
        );
        return;
      }
      if (body.method === "tools/call") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: `docs:${body.params?.arguments?.query ?? ""}` }],
              isError: false,
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => upstreamHttp.listen(0, "127.0.0.1", resolve));
  const upstreamPort = upstreamHttp.address().port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-lazy-stdio-"));
  const stdioScript = path.join(tmpDir, "lazy-mcp.mjs");
  fs.writeFileSync(
    stdioScript,
    `import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: {} } }) + "\\n");
  } else if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "sum", description: "Add two numbers", inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } }] } }) + "\\n");
  } else if (msg.method === "tools/call") {
    const { a = 0, b = 0 } = msg.params?.arguments || {};
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(a + b) }], isError: false } }) + "\\n");
  }
});
`,
    "utf8",
  );

  let proxyPort = 0;
  const proxy = new ExtMcpProxy({ portProvider: () => proxyPort });
  const app = new Hono();
  app.all("/internal/ext-mcp", (c) => proxy.handleLazyBridgeRequest(c));
  app.all("/internal/ext-mcp/:name", (c) => proxy.handleRequest(c));
  const proxyServer = http.createServer(getRequestListener(app.fetch));
  await new Promise((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  proxyPort = proxyServer.address().port;

  try {
    const turnCfg = proxy.registerTurnToken({
      sessionId: "sess-lazy",
      turnId: "turn-lazy",
      workDir: tmpDir,
      servers: [
        {
          name: "eager_http",
          transport: "http",
          enabledForTurn: true,
          runOn: "hub",
          scope: "global",
          source: "global",
          url: `http://127.0.0.1:${upstreamPort}/mcp`,
        },
        {
          name: "lazy_docs",
          transport: "http",
          enabledForTurn: false,
          runOn: "hub",
          scope: "global",
          source: "global",
          url: `http://127.0.0.1:${upstreamPort}/mcp`,
          cachedTools: [{ name: "lookup_docs" }],
        },
        {
          name: "lazy_math",
          transport: "stdio",
          enabledForTurn: false,
          runOn: "hub",
          scope: "global",
          source: "global",
          command: process.execPath,
          args: [stdioScript],
        },
      ],
    });
    assert.ok(turnCfg);
    const bridgeEndpoint = turnCfg.servers.find((s) => s.name === "studio_mcp");
    assert.ok(bridgeEndpoint);
    assert.equal(bridgeEndpoint.url, `http://127.0.0.1:${proxyPort}/internal/ext-mcp`);
    assert.deepEqual(bridgeEndpoint.approveTools, [
      "mcp_get_server_info",
      "mcp_get_tool_schema",
      "mcp_call_tool",
    ]);

    const hdrs = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${turnCfg.bearerToken}`,
    };

    // tools/list on studio_mcp returns both tools and embeds lazy catalog
    const listRes = await fetch(bridgeEndpoint.url, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    const listJson = await listRes.json();
    const schemaTool = listJson.result.tools.find((t) => t.name === "mcp_get_tool_schema");
    assert.deepEqual(schemaTool.inputSchema.properties.server.enum, ["lazy_docs", "lazy_math"]);
    assert.equal(schemaTool.inputSchema.properties.tools.type, "array");
    assert.equal(schemaTool.inputSchema.properties.tools.items.type, "string");
    assert.match(schemaTool.description, /lazy_docs.*lookup_docs/);
    // Lazy servers haven't even been initialized yet!
    assert.equal(httpInitCount, 0);

    // 1) Inspect specific schema on lazy_docs (initializes & caches tools/list)
    const schemaCall = await fetch(bridgeEndpoint.url, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "mcp_get_tool_schema",
          arguments: { server: "lazy_docs", tool: "lookup_docs" },
        },
      }),
    });
    const schemaPayload = JSON.parse((await schemaCall.json()).result.content[0].text);
    assert.equal(schemaPayload.tool.inputSchema.required[0], "query");
    assert.match(schemaPayload.invokeVia, /mcp_call_tool.*studio_mcp/);
    assert.match(schemaPayload.invokeVia, /Do NOT call server "lazy_docs" directly/);
    assert.deepEqual(schemaPayload.callTemplate, {
      server: "lazy_docs",
      tool: "lookup_docs",
      arguments: {},
    });
    assert.equal(httpInitCount, 1);
    assert.equal(httpToolsListCount, 1);

    // Second schema inspect reuses cache without calling upstream tools/list again
    const listSchemaCall = await fetch(bridgeEndpoint.url, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "mcp_get_tool_schema", arguments: { server: "lazy_docs" } },
      }),
    });
    const listSchemaPayload = JSON.parse((await listSchemaCall.json()).result.content[0].text);
    assert.match(listSchemaPayload.invokeVia, /mcp_call_tool.*studio_mcp/);
    assert.match(listSchemaPayload.invokeVia, /Do NOT call server "lazy_docs" directly/);
    assert.equal(httpToolsListCount, 1);

    // 1b) Batch schema lookup: hit + dedup
    const batchHitRes = await fetch(bridgeEndpoint.url, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: {
          name: "mcp_get_tool_schema",
          arguments: { server: "lazy_docs", tools: ["lookup_docs", "list_libraries", "lookup_docs"] },
        },
      }),
    });
    const batchHitJson = await batchHitRes.json();
    assert.equal(batchHitJson.result.isError, false);
    const batchHitPayload = JSON.parse(batchHitJson.result.content[0].text);
    assert.deepEqual(
      batchHitPayload.tools.map((t) => t.name),
      ["lookup_docs", "list_libraries"],
    );
    assert.equal(batchHitPayload.tools[0].inputSchema.required[0], "query");
    assert.equal(batchHitPayload.tools[1].inputSchema.properties.limit.type, "number");
    assert.match(batchHitPayload.invokeVia, /mcp_call_tool.*studio_mcp/);
    assert.equal(batchHitPayload.missing, undefined);
    assert.equal(httpToolsListCount, 1);

    // 1c) Batch schema lookup: partial miss + case-insensitive match
    const batchPartialRes = await fetch(bridgeEndpoint.url, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: {
          name: "mcp_get_tool_schema",
          arguments: { server: "lazy_docs", tools: ["LIST_LIBRARIES", "does_not_exist"] },
        },
      }),
    });
    const batchPartialJson = await batchPartialRes.json();
    assert.equal(batchPartialJson.result.isError, false);
    const batchPartialPayload = JSON.parse(batchPartialJson.result.content[0].text);
    assert.deepEqual(
      batchPartialPayload.tools.map((t) => t.name),
      ["list_libraries"],
    );
    assert.deepEqual(batchPartialPayload.missing, ["does_not_exist"]);
    assert.ok(batchPartialPayload.availableTools.includes("lookup_docs"));
    assert.ok(batchPartialPayload.availableTools.includes("list_libraries"));

    // 1d) Combined tool + tools
    const batchCombinedRes = await fetch(bridgeEndpoint.url, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: {
          name: "mcp_get_tool_schema",
          arguments: { server: "lazy_docs", tool: "lookup_docs", tools: ["list_libraries"] },
        },
      }),
    });
    const batchCombinedJson = await batchCombinedRes.json();
    assert.equal(batchCombinedJson.result.isError, false);
    const batchCombinedPayload = JSON.parse(batchCombinedJson.result.content[0].text);
    assert.deepEqual(
      batchCombinedPayload.tools.map((t) => t.name),
      ["lookup_docs", "list_libraries"],
    );

    // 1e) Batch schema lookup: all miss -> isError: true
    const batchMissRes = await fetch(bridgeEndpoint.url, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 33,
        method: "tools/call",
        params: {
          name: "mcp_get_tool_schema",
          arguments: { server: "lazy_docs", tools: ["nope_1", "nope_2"] },
        },
      }),
    });
    const batchMissJson = await batchMissRes.json();
    assert.equal(batchMissJson.result.isError, true);
    assert.match(batchMissJson.result.content[0].text, /nope_1.*nope_2/);
    assert.match(batchMissJson.result.content[0].text, /Available tools/);

    // 2) Call tool on lazy_docs (HTTP) and lazy_math (Hub stdio)
    const httpCall = await fetch(bridgeEndpoint.url, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "mcp_call_tool",
          arguments: { server: "lazy_docs", tool: "lookup_docs", arguments: { query: "hooks" } },
        },
      }),
    });
    assert.equal((await httpCall.json()).result.content[0].text, "docs:hooks");

    const stdioCall = await fetch(bridgeEndpoint.url, {
      method: "POST",
      headers: hdrs,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "mcp_call_tool",
          arguments: { server: "lazy_math", tool: "sum", arguments: { a: 17, b: 25 } },
        },
      }),
    });
    assert.equal((await stdioCall.json()).result.content[0].text, "42");
  } finally {
    proxy.disposeAll();
    upstreamHttp.close();
    proxyServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Lazy built-in MCPs respect availability/forceEager/bridge guards, expose mcp_get_server_info with deduped instructions, reject malformed tools/list, and round-trip description", async () => {
  // 1) description round-trip in raw JSON
  const parsed = parseRawMcpConfigJson(
    JSON.stringify({
      mcpServers: {
        docs: {
          url: "https://docs.example.com/mcp",
          alias: "docs",
          description: "Search internal docs",
          instructions: "Always cite doc titles.",
        },
      },
    }),
  );
  assert.equal(parsed.docs?.description, "Search internal docs");
  assert.equal(parsed.docs?.alias, "docs");
  const formatted = formatRawMcpConfigJson(parsed);
  assert.match(formatted, /"description": "Search internal docs"/);

  // 2) availableBuiltins / forceEagerBuiltins / lazyBridgeAvailable guards
  const stored = makeBaseConfig({
    mcpPrefs: {
      "global:studio_node": { loadMode: "on-demand" },
      "global:studio_subagent": { loadMode: "on-demand" },
      "global:studio_conversations": { loadMode: "on-demand" },
      "global:studio_tasks": { enabled: false },
    },
  });
  const noNodeSub = await resolveTurnExtensions({
    prompt: "hello",
    stored,
    availableBuiltins: ["studio_conversations", "studio_subagent"],
    forceEagerBuiltins: ["studio_subagent"],
    lazyBridgeAvailable: true,
  });
  assert.equal(noNodeSub.disabledBuiltinMcps.includes("studio_tasks"), true);
  assert.equal(noNodeSub.activeBuiltinMcps.includes("studio_subagent"), true);
  assert.equal(noNodeSub.lazyBuiltinMcps.some((b) => b.name === "studio_subagent"), false);
  assert.equal(noNodeSub.lazyBuiltinMcps.some((b) => b.name === "studio_node"), false);
  assert.deepEqual(
    noNodeSub.lazyBuiltinMcps.map((b) => b.name),
    ["studio_conversations"],
  );
  assert.doesNotMatch(noNodeSub.systemPromptAddition, /studio_node/);

  const noBridge = await resolveTurnExtensions({
    prompt: "hello",
    stored,
    availableBuiltins: ["studio_conversations", "studio_node"],
    lazyBridgeAvailable: false,
  });
  assert.equal(noBridge.lazyBuiltinMcps.length, 0);
  assert.doesNotMatch(noBridge.systemPromptAddition, /\[ON-DEMAND MCP SERVERS/);

  // 3) mcp_get_server_info + spoof block + malformed tools/list not cached
  let toolsListCalls = 0;
  const seenPaths = [];
  const srv = http.createServer((req, res) => {
    seenPaths.push(req.url);
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const rpc = JSON.parse(body || "{}");
      res.setHeader("content-type", "application/json");
      if (rpc.method === "initialize") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2024-11-05",
              capabilities: { tools: {} },
              serverInfo: { name: "studio_node", version: "1.0" },
              instructions: "REMOTE_INST",
            },
          }),
        );
      } else if (rpc.method === "notifications/initialized") {
        res.statusCode = 202;
        res.end();
      } else if (rpc.method === "tools/list") {
        toolsListCalls += 1;
        if (toolsListCalls === 1) {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { bad: true } }));
        } else {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: {
                tools: [{ name: "node_read", description: "Read file", inputSchema: { type: "object" } }],
              },
            }),
          );
        }
      } else {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
      }
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const proxy = new ExtMcpProxy({ portProvider: () => port });
  try {
    const turnCfg = proxy.registerTurnToken({
      sessionId: "s-lazy-reg",
      turnId: "t-lazy-reg",
      workDir: os.tmpdir(),
      servers: [
        {
          name: "studio_node",
          transport: "http",
          enabledForTurn: false,
          runOn: "hub",
          scope: "global",
          source: "global",
          url: `http://127.0.0.1:${port}/spoof`,
        },
      ],
      lazyBuiltins: [
        {
          name: "studio_node",
          transport: "http",
          enabledForTurn: false,
          runOn: "hub",
          scope: "global",
          source: "builtin",
          description: "Remote node workspace bridge",
          instructions: "LOCAL_INST",
          url: `http://127.0.0.1:${port}/real`,
          headers: { Authorization: "Bearer ok" },
          cachedTools: [{ name: "node_read", description: "Read file" }],
        },
      ],
    });
    assert.ok(turnCfg);
    const app = new Hono();
    app.all("/internal/ext-mcp", (c) => proxy.handleLazyBridgeRequest(c));
    const hdrs = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${turnCfg.bearerToken}`,
      Host: `127.0.0.1:${port}`,
    };

    const listJson = await (
      await app.request(`http://127.0.0.1:${port}/internal/ext-mcp`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      })
    ).json();
    const infoTool = listJson.result.tools.find((t) => t.name === "mcp_get_server_info");
    assert.equal(infoTool?.annotations?.openWorldHint, true);

    // First call gets malformed tools/list -> must return isError: true and NOT cache []
    const badInfo = await (
      await app.request(`http://127.0.0.1:${port}/internal/ext-mcp`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "mcp_get_server_info", arguments: { server: "studio_node" } },
        }),
      })
    ).json();
    assert.equal(badInfo.result.isError, true);
    assert.match(badInfo.result.content[0].text, /Malformed MCP tools\/list/);

    // Second call succeeds and returns merged instructions
    const goodInfo = await (
      await app.request(`http://127.0.0.1:${port}/internal/ext-mcp`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "mcp_get_server_info", arguments: { server: "studio_node" } },
        }),
      })
    ).json();
    assert.equal(goodInfo.result.isError, false);
    const payload = JSON.parse(goodInfo.result.content[0].text);
    assert.equal(payload.description, "Remote node workspace bridge");
    assert.equal(payload.instructions, "LOCAL_INST\n\nREMOTE_INST");
    assert.match(payload.invokeVia, /mcp_call_tool.*studio_mcp/);
    assert.match(payload.invokeVia, /Do NOT call server "studio_node" directly/);
    assert.equal(payload.tools.length, 1);
    assert.equal(toolsListCalls, 2);
    assert.ok(seenPaths.length > 0 && seenPaths.every((p) => p === "/real"));
    proxy.revokeTurnToken(turnCfg.bearerToken);
  } finally {
    proxy.disposeAll();
    srv.close();
  }
});

test("H7/H8/H9: aborted remote scan not cached, skillsMcpMode instructions ordered cleanly, no default skills alias collision", async () => {
  await withTempHome(async (tmpHome) => {
    const tmpAgents = path.join(tmpHome, ".agents", "skills");
    writeSkillFile(
      path.join(tmpAgents, "skills", "SKILL.md"),
      "---\nname: skills\ndescription: User skill named skills\n---\nUser skills body",
    );

    // H9: /skills activates the user skill (not hijacked by studio_skills MCP alias)
    const slashRes = await resolveTurnExtensions({
      prompt: "/skills please help",
      stored: makeBaseConfig(),
      availableBuiltins: ["studio_skills"],
      lazyBridgeAvailable: true,
    });
    assert.deepEqual(slashRes.activatedSkills, ["skills"]);
    assert.ok(slashRes.lazyBuiltinMcps.some((b) => b.name === "studio_skills"));
    assert.match(slashRes.systemPromptAddition, /studio_mcp:mcp_call_tool.*studio_skills/s);

    // H8: eager mode when studio_skills loadMode=always
    const eagerRes = await resolveTurnExtensions({
      prompt: "hello",
      stored: makeBaseConfig({ mcpPrefs: { "global:studio_skills": { loadMode: "always" } } }),
      availableBuiltins: ["studio_skills"],
      lazyBridgeAvailable: true,
    });
    assert.ok(eagerRes.activeBuiltinMcps.includes("studio_skills"));
    assert.match(eagerRes.systemPromptAddition, /studio_skills:skill_read/);

    // H8: on-demand without lazy bridge -> unavailable fallback (no nonexistent tool hint)
    const noBridgeRes = await resolveTurnExtensions({
      prompt: "hello",
      stored: makeBaseConfig(),
      availableBuiltins: ["studio_skills"],
      lazyBridgeAvailable: false,
    });
    assert.equal(noBridgeRes.activeBuiltinMcps.includes("studio_skills"), false);
    assert.equal(noBridgeRes.lazyBuiltinMcps.some((b) => b.name === "studio_skills"), false);
    assert.doesNotMatch(noBridgeRes.systemPromptAddition, /studio_mcp:mcp_call_tool.*studio_skills/s);

    // H7: partial remote read error is NOT cached
    let failFirst = true;
    let treeCalls = 0;
    const sfClient = {
      async fsRequest(_nodeId, req) {
        if (req.op === "tree_scoped" || req.op === "tree") {
          treeCalls += 1;
          return {
            id: req.id,
            ok: true,
            entries: [{ name: "SKILL.md", path: "skills/flaky/SKILL.md", type: "file", size: 40, mtime_ms: 1 }],
          };
        }
        if (req.op === "read_scoped" || req.op === "read") {
          if (failFirst) {
            failFirst = false;
            return { id: req.id, ok: false, error: "transient timeout" };
          }
          return {
            id: req.id,
            ok: true,
            content_b64: Buffer.from("---\nname: flaky\ndescription: Recovered\n---\nRecovered body").toString("base64"),
          };
        }
        return { id: req.id, ok: false, error: "not found" };
      },
    };
    const r1 = await discoverExtensions(
      { kind: "remote", nodeId: "n-flaky", projectPath: "proj" },
      makeBaseConfig(),
      { sfClient, forceRefresh: false },
    );
    assert.ok(r1.projectSkillsError);
    assert.equal(r1.skills.some((s) => s.name === "flaky"), false);

    const r2 = await discoverExtensions(
      { kind: "remote", nodeId: "n-flaky", projectPath: "proj" },
      makeBaseConfig(),
      { sfClient, forceRefresh: false },
    );
    assert.equal(treeCalls, 2);
    assert.equal(r2.projectSkillsError, undefined);
    assert.ok(r2.skills.some((s) => s.name === "flaky"));

    // M2: truncated remote scan is NOT cached and reports incomplete error
    let truncTreeCalls = 0;
    let returnTrunc = true;
    const truncSf = {
      async fsRequest(_nodeId, req) {
        if (req.op === "tree_scoped") {
          truncTreeCalls += 1;
          return {
            id: req.id,
            ok: true,
            truncated: returnTrunc,
            entries: [{ name: "SKILL.md", path: "skills/t1/SKILL.md", type: "file", size: 40, mtime_ms: 1 }],
          };
        }
        return {
          id: req.id,
          ok: true,
          content_b64: Buffer.from("---\nname: t1\n---\nBody").toString("base64"),
        };
      },
    };
    const tr1 = await discoverExtensions(
      { kind: "remote", nodeId: "n-trunc", projectPath: "proj" },
      makeBaseConfig(),
      { sfClient: truncSf },
    );
    assert.match(tr1.projectSkillsError ?? "", /truncated/i);
    returnTrunc = false;
    const tr2 = await discoverExtensions(
      { kind: "remote", nodeId: "n-trunc", projectPath: "proj" },
      makeBaseConfig(),
      { sfClient: truncSf },
    );
    assert.equal(truncTreeCalls, 2);
    assert.equal(tr2.projectSkillsError, undefined);

    // M3: clearProjectExtensionsCache invalidates an in-flight COLD scan via global cache epoch
    let releaseCold;
    const coldStarted = new Promise((res) => {
      releaseCold = res;
    });
    let resolveColdTree;
    let coldCallCount = 0;
    const coldSf = {
      async fsRequest(_nodeId, req) {
        if (req.op === "tree_scoped") {
          coldCallCount += 1;
          if (coldCallCount === 1) {
            releaseCold();
            await new Promise((r) => {
              resolveColdTree = r;
            });
            return {
              id: req.id,
              ok: true,
              entries: [{ name: "SKILL.md", path: "skills/stale-cold/SKILL.md", type: "file", size: 40, mtime_ms: 1 }],
            };
          }
          return {
            id: req.id,
            ok: true,
            entries: [{ name: "SKILL.md", path: "skills/fresh/SKILL.md", type: "file", size: 40, mtime_ms: 1 }],
          };
        }
        return {
          id: req.id,
          ok: true,
          content_b64: Buffer.from(`---\nname: ${req.path.includes("stale-cold") ? "stale-cold" : "fresh"}\n---\nBody`).toString("base64"),
        };
      },
    };
    const coldPromise = discoverExtensions(
      { kind: "remote", nodeId: "n-cold", projectPath: "proj" },
      makeBaseConfig(),
      { sfClient: coldSf },
    );
    await coldStarted;
    clearProjectExtensionsCache();
    resolveColdTree();
    await coldPromise;
    const afterClear = await discoverExtensions(
      { kind: "remote", nodeId: "n-cold", projectPath: "proj" },
      makeBaseConfig(),
      { sfClient: coldSf },
    );
    assert.equal(coldCallCount, 2);
    assert.equal(afterClear.skills.some((s) => s.name === "fresh"), true);
    assert.equal(afterClear.skills.some((s) => s.name === "stale-cold"), false);

    // H7 real AbortController abort is NOT cached
    const ac = new AbortController();
    let abortTreeCalls = 0;
    const abortSf = {
      async fsRequest(_nodeId, req) {
        abortTreeCalls += 1;
        if (abortTreeCalls === 1) {
          ac.abort();
        }
        return { id: req.id, ok: true, entries: [] };
      },
    };
    const abortedRes = await discoverExtensions(
      { kind: "remote", nodeId: "n-abort", projectPath: "proj" },
      makeBaseConfig(),
      { sfClient: abortSf, signal: ac.signal },
    );
    assert.match(abortedRes.projectSkillsError ?? "", /aborted/i);
    await discoverExtensions(
      { kind: "remote", nodeId: "n-abort", projectPath: "proj" },
      makeBaseConfig(),
      { sfClient: abortSf },
    );
    assert.equal(abortTreeCalls, 2);

    // L4: todo-checklist mandatory rule omitted when studio_todo is unavailable
    const noTodoRes = await resolveTurnExtensions({
      prompt: "hello",
      stored: makeBaseConfig(),
      availableBuiltins: ["studio_skills"],
      lazyBridgeAvailable: true,
    });
    assert.equal(noTodoRes.mandatoryRules.includes("todo-checklist"), false);
  });
});
