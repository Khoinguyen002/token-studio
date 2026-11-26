import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildScopedPrefKey,
  clearProjectExtensionsCache,
  clearProjectSkillsCache,
  collectRuleCandidatesFromTree,
  collectSkillCandidatesFromTree,
  deleteGlobalRule,
  deleteGlobalSkill,
  deleteScopedPref,
  discoverExtensions,
  discoverSkills,
  ExtensionCrudError,
  findScopedPrefByKey,
  listSlashCommands,
  normalizeSkillSlug,
  parseRuleFrontmatter,
  parseSkillFrontmatter,
  readGlobalRuleDetail,
  readGlobalSkillDetail,
  renameScopedPref,
  resolveTurnExtensions,
  upsertGlobalRule,
  upsertGlobalSkill,
  upsertScopedPref,
} from "../../dist/extensions/manager.js";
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

function createMockSfClient({ treeByPath = {}, listByPath = {}, filesByPath = {}, errorByPath = {} }) {
  const calls = [];
  return {
    calls,
    async fsRequest(_nodeId, req) {
      calls.push({ op: req.op, path: req.path });
      const targetPath = req.path ?? "";
      if (errorByPath[targetPath]) {
        throw errorByPath[targetPath];
      }
      if (req.op === "tree") {
        const entry = treeByPath[targetPath];
        if (!entry) {
          return { id: "1", ok: false, error: "lstat: no such file or directory" };
        }
        if (entry.error) {
          return { id: "1", ok: false, error: entry.error };
        }
        return { id: "1", ok: true, entries: entry.entries ?? [] };
      }
      if (req.op === "list") {
        const entry = listByPath[targetPath];
        if (!entry) {
          return { id: "1", ok: false, error: "open: no such file or directory" };
        }
        return { id: "1", ok: true, entries: entry.entries ?? [] };
      }
      if (req.op === "read") {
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
      unixRes.skills.map((s) => ({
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
    assert.equal(missingLinux.skills.every((s) => s.source === "global"), true);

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
          entries: req.op === "tree" ? [{ path: "skills/recovered/SKILL.md", name: "SKILL.md", type: "file" }] : undefined,
          content_b64: req.op === "read" ? Buffer.from("---\nname: recovered\n---\nRecovered!", "utf8").toString("base64") : undefined,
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
          url: "https://mcp.example.com",
          cachedTools: [{ name: "search", description: "Search pages" }],
        },
      },
    });

    const { commands } = await listSlashCommands(
      { kind: "remote", nodeId: "n1", projectPath: "proj" },
      stored,
      { sfClient },
    );

    assert.deepEqual(
      commands.map((c) => c.command),
      ["/alpha-display", "/b-proj", "/z-global", "/mcp:notion", "/mcp:notion:search"],
    );
    assert.deepEqual(commands[0]?.aliases, ["a-folder"]);
    assert.equal(commands[0]?.source, "project");
    // Skills are strictly always on-demand regardless of legacy skillPrefs.loadMode
    assert.equal(commands[1]?.loadMode, "on-demand");
    assert.equal(commands[2]?.source, "global");
    assert.equal(commands[3]?.loadMode, "on-demand");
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
    assert.doesNotMatch(plainRes.systemPromptAddition, /\[MANDATORY RULES\]|\[ALWAYS-ACTIVE SKILLS\]/);
    assert.equal(plainRes.turnPromptPrefix, "");
    assert.deepEqual(plainRes.activatedSkills, []);
    assert.deepEqual(plainRes.indexedSkills, ["my-skill", "nice-skill", "always-rule"]);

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
      /<activated_skill name="my-skill" command="\/my-skill" source="project" dir="\.agents\/skills\/my-skill" file="\.agents\/skills\/my-skill\/SKILL\.md">/,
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

    const treeCalls = sfClient.calls.filter((c) => c.op === "tree");
    assert.equal(treeCalls.length, 1);
    assert.equal(res1.projectRulesDir, "Mac:proj-one/.agents/rules");
    assert.equal(res1.skills.length, 1);
    assert.deepEqual(
      res1.rules.map((r) => ({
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

    // 2) Symlinked .agents/rules dir triggers ONE fallback list RPC and discovers both files and folder RULE.md
    const symRes = await discoverExtensions(
      { kind: "remote", nodeId: "n1", projectPath: "symlink-proj" },
      makeBaseConfig(),
      { sfClient },
    );
    const listCalls = sfClient.calls.filter((c) => c.op === "list");
    assert.equal(listCalls.length, 1);
    assert.equal(listCalls[0]?.path, "symlink-proj/.agents/rules");
    assert.deepEqual(
      symRes.rules.map((r) => ({ name: r.name, loadMode: r.loadMode })).slice(0, 2),
      [
        { name: "nested-link", loadMode: "always" },
        { name: "via-symlink", loadMode: "on-demand" },
      ],
    );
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

    assert.deepEqual(resolved.indexedSkills, ["proj-skill", "global-skill"]);
    assert.deepEqual(resolved.indexedRules, ["on-demand-rule"]);
    assert.deepEqual(resolved.mandatoryRules, ["proj-mandatory", "global-mandatory"]);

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
      /<mandatory_rule name="proj-mandatory" source="project" file="\.agents\/rules\/proj-mandatory\.md">[\s\S]*Must verify release audit\./,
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
      assert.deepEqual(
        res.skills.map((s) => s.name),
        ["linked-local", "local-one", "single-file"],
      );
      assert.deepEqual(
        res.rules.map((r) => ({ name: r.name, loadMode: r.loadMode })),
        [{ name: "local-rule", loadMode: "always" }],
      );
      assert.equal(
        res.skills.find((s) => s.name === "single-file")?.description,
        "Single File Title",
      );

      const resolved = await resolveTurnExtensions({
        prompt: "/linked-local please run",
        projectTarget: { kind: "local", workDir: tmpProj },
        stored: makeBaseConfig(),
      });
      assert.deepEqual(resolved.activatedSkills, ["linked-local"]);
      assert.deepEqual(resolved.mandatoryRules, ["local-rule"]);
      assert.match(resolved.turnPromptPrefix, /Linked body/);
      assert.match(resolved.systemPromptAddition, /Follow local rule\./);
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
      fs.rmSync(externalSkillDir, { recursive: true, force: true });
    }
  });
});
