import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  clearProjectSkillsCache,
  collectSkillCandidatesFromTree,
  discoverSkills,
  listSlashCommands,
  normalizeSkillSlug,
  parseSkillFrontmatter,
  resolveTurnExtensions,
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

function createMockSfClient({ treeByPath = {}, filesByPath = {}, errorByPath = {} }) {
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
    assert.equal(commands[1]?.loadMode, "always");
    assert.equal(commands[2]?.source, "global");
  });
});

test("resolveTurnExtensions fast-paths plain prompts, injects mandatory turnPromptPrefix for /skill and alias, keeps always skills in systemPromptAddition, and supports MCP", async () => {
  await withTempHome(async (tmpHome) => {
    writeSkillFile(
      path.join(tmpHome, ".agents", "skills", "always-rule", "SKILL.md"),
      "---\nname: always-rule\ndescription: Always active\n---\nAlways follow this rule.",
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
          "---\nname: my-skill\ndescription: My skill\n---\nRun scripts/check.sh inside this skill.",
        "proj/.agents/skills/custom-dir/SKILL.md":
          "---\nname: Nice Skill\ndescription: Custom name\n---\nAlias instructions.",
      },
    });

    // 1) Fast path: plain prompt with no always prefs -> 0 RPC calls
    const plainRes = await resolveTurnExtensions({
      prompt: "Explain src/index.ts please",
      projectTarget: { kind: "remote", nodeId: "n1", projectPath: "proj" },
      stored: makeBaseConfig(),
      sfClient,
    });
    assert.equal(sfClient.calls.length, 0);
    assert.equal(plainRes.systemPromptAddition, "");
    assert.equal(plainRes.turnPromptPrefix, "");
    assert.deepEqual(plainRes.activatedSkills, []);

    // 2) Explicit /my-skill -> turnPromptPrefix has mandatory header + project-relative dir/file, systemPromptAddition is empty
    const explicitRes = await resolveTurnExtensions({
      prompt: "/my-skill check the repo",
      projectTarget: { kind: "remote", nodeId: "n1", projectPath: "proj" },
      stored: makeBaseConfig(),
      sfClient,
    });
    assert.equal(explicitRes.systemPromptAddition, "");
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

    // 4) Always-on skill goes into systemPromptAddition and is NOT duplicated when explicitly invoked
    const alwaysBoth = await resolveTurnExtensions({
      prompt: "/always-rule apply carefully",
      projectTarget: { kind: "remote", nodeId: "n1", projectPath: "proj" },
      stored: makeBaseConfig({
        skillPrefs: {
          "always-rule": { enabled: true, loadMode: "always" },
        },
      }),
      sfClient,
    });
    assert.match(alwaysBoth.systemPromptAddition, /\[ALWAYS-ACTIVE SKILLS\]/);
    assert.match(alwaysBoth.systemPromptAddition, /<activated_skill name="always-rule"/);
    assert.match(
      alwaysBoth.turnPromptPrefix,
      /Already loaded in your system instructions \(\[ALWAYS-ACTIVE SKILLS\]\): \/always-rule/,
    );
    assert.doesNotMatch(alwaysBoth.turnPromptPrefix, /<activated_skill name="always-rule"/);
  });
});

test("local project scanning handles .agents/skills, single-file skills, and symlinked directories safely", async () => {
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

      const res = await discoverSkills({ kind: "local", workDir: tmpProj });
      assert.equal(res.projectSkillsError, undefined);
      assert.deepEqual(
        res.skills.map((s) => s.name),
        ["linked-local", "local-one", "single-file"],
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
      assert.match(resolved.turnPromptPrefix, /Linked body/);
    } finally {
      fs.rmSync(tmpProj, { recursive: true, force: true });
      fs.rmSync(externalSkillDir, { recursive: true, force: true });
    }
  });
});
