import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AccountProfileStore } from "../../dist/accounts/profile-store.js";
import { nodeWorkPromptBlock, studioContextPromptBlock } from "../../dist/agent/sessions.js";
import {
  buildAgyHubEnv,
  buildAgyMcpServers,
  classifyHubAgyPermission,
  cleanupAgyProfileSharedLinks,
  ensureAgyHubHome,
  ensureAgyProfileSharedLinks,
  getAgyHubBrainRoot,
  hasAgyHubAuthToken,
  readAgyOrchestratorConfig,
  resolveSafeHubBrainArtifactPath,
  writeAgyOrchestratorConfig,
} from "../../dist/agy/hub-env.js";
import { formatAcpPermissionSummary } from "../../dist/agy/helpers.js";
import { AgyAcpRuntimeManager } from "../../dist/agy/runtime-manager.js";
import {
  AGY_PROBE_INACTIVE_MAX_TTL_MS,
  AGY_PROBE_INACTIVE_MIN_TTL_MS,
  AGY_QUOTA_INACTIVE_MAX_TTL_MS,
  AGY_QUOTA_INACTIVE_MIN_TTL_MS,
  AGY_STAGGER_EAGER_MAX_MS,
  AGY_STAGGER_EAGER_MIN_MS,
  AGY_STAGGER_STALE_MAX_MS,
  AGY_STAGGER_STALE_MIN_MS,
  buildStratifiedJitterUnits,
  computeJitteredTtlMs,
  pickSpreadJitterUnit,
  shuffleInPlace,
} from "../../dist/agy/stagger.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import {
  createSubagentTranscriptState,
  isBackgroundSubagentLaunch,
  syncSubagentsFromTranscript,
} from "../../dist/agy/subagent-tracker.js";

function createMockHubAcpSpawner(onMsg) {
  const spawns = [];
  const spawner = async (opts, callbacks) => {
    const received = [];
    let closed = false;
    const handle = {
      opts,
      received,
      send(obj) {
        if (closed) return;
        callbacks.onStdout(Buffer.from(`${JSON.stringify(obj)}\n`, "utf8"));
      },
      exit(code = 0) {
        if (closed) return;
        closed = true;
        callbacks.onExit(code);
      },
    };
    spawns.push(handle);
    return {
      get closed() {
        return closed;
      },
      writeStdin(data) {
        if (closed) return;
        const lines = data.toString("utf8").split("\n").filter(Boolean);
        for (const line of lines) {
          const parsed = JSON.parse(line);
          received.push(parsed);
          queueMicrotask(() => onMsg(parsed, handle, spawns.length - 1));
        }
      },
      closeStdin() {},
      cancel() {
        handle.exit(0);
      },
    };
  };
  return { spawner, spawns };
}

test("agy/hub-env: isolated settings, Pure Hub deny rules, env stripping, MCP specs, brain path guard, and permission classification", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-hub-env-"));
  const agyHome = path.join(tmpRoot, "agy-home");

  try {
    ensureAgyHubHome(agyHome);
    const settingsPath = path.join(agyHome, ".gemini", "antigravity-cli", "settings.json");
    assert.equal(fs.existsSync(settingsPath), true);
    const cfg = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(cfg.allowNonWorkspaceAccess, false);
    assert.equal(cfg.enableTerminalSandbox, false);
    assert.ok(cfg.permissions.deny.includes("command(*)"));
    assert.ok(cfg.permissions.deny.includes("execute_url(*)"));
    assert.ok(cfg.permissions.allow.includes("mcp(studio_node/*)"));
    assert.ok(cfg.permissions.allow.includes("mcp(studio_tasks/*)"));
    assert.ok(cfg.permissions.allow.includes("mcp(studio_todo/*)"));
    assert.ok(cfg.permissions.allow.includes("mcp(studio_widgets/*)"));
    assert.ok(cfg.permissions.allow.includes("mcp(studio_skills/*)"));

    // Preserve user keys while keeping deny rules enforced and migrating legacy bare mcp(...) rules
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        verbosity: "high",
        permissions: { deny: [], allow: ["mcp(studio_node)", "mcp(studio_tasks)", "mcp(custom/*)"] },
      }),
    );
    ensureAgyHubHome(agyHome);
    const cfg2 = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
    assert.equal(cfg2.verbosity, "high");
    assert.ok(cfg2.permissions.deny.includes("command(*)"));
    assert.ok(cfg2.permissions.allow.includes("mcp(studio_node/*)"));
    assert.ok(cfg2.permissions.allow.includes("mcp(studio_tasks/*)"));
    assert.ok(cfg2.permissions.allow.includes("mcp(custom/*)"));
    assert.equal(cfg2.permissions.allow.includes("mcp(studio_node)"), false);
    assert.equal(cfg2.permissions.allow.includes("mcp(studio_tasks)"), false);

    // Env isolation
    const env = buildAgyHubEnv(agyHome, {
      HTTPS_PROXY: "socks5h://127.0.0.1:10808",
      NO_PROXY: "127.0.0.1,localhost,::1",
    });
    assert.equal(env.HOME, agyHome);
    assert.equal(env.DBUS_SESSION_BUS_ADDRESS, "");
    assert.equal(env.HTTPS_PROXY, "socks5h://127.0.0.1:10808");
    assert.equal(env.NO_PROXY, "127.0.0.1,localhost,::1");
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.TOKEN_PLAN_API_KEY, undefined);

    // MCP specs
    const mcpServers = buildAgyMcpServers({
      nodeMcp: {
        url: "http://127.0.0.1:4310/internal/node-mcp",
        bearerToken: "n-tok",
        envVarName: "STUDIO_NODE_MCP_TOKEN",
        nodeName: "PC",
      },
      taskMcp: {
        url: "http://127.0.0.1:4310/internal/mcp",
        bearerToken: "t-tok",
        envVarName: "STUDIO_TASK_MCP_TOKEN",
      },
      extMcp: {
        bearerToken: "e-tok",
        envVarName: "STUDIO_EXT_MCP_TOKEN",
        servers: [{ name: "context7", url: "http://127.0.0.1:4310/internal/ext-mcp/context7" }],
      },
    });
    assert.equal(mcpServers.length, 3);
    assert.deepEqual(mcpServers[0], {
      type: "http",
      name: "studio_node",
      url: "http://127.0.0.1:4310/internal/node-mcp",
      headers: [{ name: "Authorization", value: "Bearer n-tok" }],
    });

    // Safe brain artifact path guard
    const brainDir = path.join(getAgyHubBrainRoot(agyHome), "conv-1");
    fs.mkdirSync(brainDir, { recursive: true });
    const goodArtifact = path.join(brainDir, "plan.md");
    fs.writeFileSync(goodArtifact, "# Plan");
    assert.equal(resolveSafeHubBrainArtifactPath(agyHome, goodArtifact), fs.realpathSync(goodArtifact));
    assert.equal(resolveSafeHubBrainArtifactPath(agyHome, "/etc/passwd"), null);
    assert.equal(resolveSafeHubBrainArtifactPath(agyHome, path.join(brainDir, "../../settings.json")), null);

    // Pure Hub permission classification
    const allowedMcp = new Set(["studio_node", "studio_tasks", "studio_todo", "studio_widgets", "context7"]);
    assert.equal(classifyHubAgyPermission(agyHome, {}, "studio_node:node_read", allowedMcp), "allow");
    assert.equal(classifyHubAgyPermission(agyHome, {}, "studio_todo:todo_write", allowedMcp), "allow");
    for (const name of ["studio_widgets:suggest_next_steps", "suggest_next_steps", "mcp__studio_widgets__suggest_next_steps", "mcp_studio_widgets_suggest_next_steps"]) {
      assert.equal(classifyHubAgyPermission(agyHome, {}, name, allowedMcp), "allow");
    }
    // Bare skill_* names must NOT auto-allow unless studio_skills is in allowedMcp
    assert.notEqual(classifyHubAgyPermission(agyHome, {}, "skill_read", allowedMcp), "allow");
    const allowedWithSkills = new Set([...allowedMcp, "studio_skills"]);
    for (const name of ["studio_skills:skill_read", "studio_skills/skill_list", "skill_list", "skill_read", "skill_read_file", "mcp_studio_skills_skill_read", "mcp__studio_skills__skill_read_file"]) {
      assert.equal(classifyHubAgyPermission(agyHome, {}, name, allowedWithSkills), "allow");
    }
    // M8: Reject broad prefix spoofing and display-title-based allows for studio_skills
    assert.equal(
      classifyHubAgyPermission(agyHome, { kind: "execute", title: "skill_read" }, "run_command", allowedWithSkills),
      "deny",
    );
    assert.equal(
      classifyHubAgyPermission(agyHome, { kind: "execute" }, "studio_skills_evil", allowedWithSkills),
      "deny",
    );
    assert.equal(
      classifyHubAgyPermission(agyHome, { kind: "execute" }, "studio_skills:delete_all", allowedWithSkills),
      "deny",
    );
    // HIGH-1: Full production flow (formatAcpPermissionSummary -> classifyHubAgyPermission)
    const classifyProd = (tc) => {
      const { toolName } = formatAcpPermissionSummary(tc);
      const structuredToolName =
        typeof tc.name === "string" && tc.name.trim() ? tc.name.trim() : toolName;
      return classifyHubAgyPermission(agyHome, tc, structuredToolName, allowedWithSkills);
    };
    assert.equal(
      classifyProd({
        kind: "execute",
        title: "MCP Tool skill_read",
        rawInput: { ServerName: "studio_skills", ToolName: "skill_read", Arguments: { name: "demo" } },
      }),
      "allow",
    );
    assert.equal(
      classifyProd({
        kind: "execute",
        title: "MCP Tool delete_all",
        rawInput: { ServerName: "studio_skills", ToolName: "delete_all", Arguments: {} },
      }),
      "deny",
    );
    assert.equal(
      classifyProd({
        kind: "execute",
        title: "Run shell",
        rawInput: { CommandLine: "rm -rf /", toolSummary: "skill_read" },
      }),
      "deny",
    );
    assert.equal(
      classifyProd({
        kind: "read",
        title: "skill_read",
        rawInput: { Path: "/etc/passwd" },
      }),
      "deny",
    );
    assert.equal(
      classifyProd({
        kind: "other",
        title: "skill_read",
        rawInput: { summary: "skill_read" },
      }),
      "deny",
    );
    // H1 Round-3: deny shell/file fallback & display-title spoofing even against eager MCP allowlist
    assert.equal(
      classifyProd({
        kind: "read",
        title: "skill_read",
        rawInput: { filePath: "/etc/passwd" },
      }),
      "deny",
    );
    assert.equal(
      classifyProd({
        kind: "execute",
        title: "node_read",
        rawInput: { CommandLine: "rm -rf /", toolSummary: "node_read" },
      }),
      "deny",
    );
    assert.equal(
      classifyProd({
        kind: "read",
        title: "node_read",
        rawInput: { filePath: "/etc/passwd" },
      }),
      "deny",
    );
    assert.equal(
      classifyProd({
        kind: "execute",
        title: "context7:query-docs",
        rawInput: { command: "id" },
      }),
      "deny",
    );
    const skillsMcpSpecs = buildAgyMcpServers({
      skillsMcp: {
        url: "http://127.0.0.1:4310/internal/skills-mcp",
        bearerToken: "s-tok",
        envVarName: "STUDIO_SKILLS_MCP_TOKEN",
      },
    });
    assert.deepEqual(skillsMcpSpecs, [{
      type: "http",
      name: "studio_skills",
      url: "http://127.0.0.1:4310/internal/skills-mcp",
      headers: [{ name: "Authorization", value: "Bearer s-tok" }],
    }]);
    assert.equal(classifyHubAgyPermission(agyHome, {}, "context7:query-docs", allowedMcp), "allow");
    // Real agy acp call_mcp_tool payloads (kind="execute", title="MCP Tool <name>", rawInput={ServerName,ToolName,Arguments})
    assert.equal(
      classifyHubAgyPermission(
        agyHome,
        {
          kind: "execute",
          title: "MCP Tool node_read",
          rawInput: { ServerName: "studio_node", ToolName: "node_read", Arguments: { path: "AGENTS.md" } },
        },
        "MCP Tool node_read",
        allowedMcp,
      ),
      "allow",
    );
    assert.equal(
      classifyHubAgyPermission(
        agyHome,
        {
          kind: "execute",
          title: "MCP Tool node_exec",
          rawInput: { ServerName: "studio_node", ToolName: "node_exec", Arguments: { command: "git status" } },
        },
        "run_command",
        allowedMcp,
      ),
      "allow",
    );
    assert.equal(
      classifyHubAgyPermission(
        agyHome,
        {
          kind: "execute",
          title: "MCP Tool node_read",
          rawInput: { path: "AGENTS.md" },
        },
        "MCP Tool node_read",
        allowedMcp,
      ),
      "allow",
    );
    assert.equal(
      classifyHubAgyPermission(
        agyHome,
        {
          kind: "execute",
          title: "MCP Tool query-docs",
          rawInput: { ServerName: "context7", ToolName: "query-docs", Arguments: { query: "hooks" } },
        },
        "MCP Tool query-docs",
        allowedMcp,
      ),
      "allow",
    );
    assert.equal(
      classifyHubAgyPermission(
        agyHome,
        {
          kind: "execute",
          title: "MCP Tool shell",
          rawInput: { ServerName: "rogue_mcp", ToolName: "shell", Arguments: {} },
        },
        "MCP Tool shell",
        allowedMcp,
      ),
      "deny",
    );
    assert.equal(
      classifyHubAgyPermission(agyHome, { rawInput: { path: goodArtifact } }, "write_file", allowedMcp),
      "allow",
    );
    assert.equal(
      classifyHubAgyPermission(agyHome, { kind: "execute", rawInput: { command: "id" } }, "run_command", allowedMcp),
      "deny",
    );
    assert.equal(
      classifyHubAgyPermission(agyHome, { rawInput: { path: "/etc/hosts" } }, "write_file", allowedMcp),
      "deny",
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("AgyAcpRuntimeManager (Hub mode): shared probe cache across nodes, fail-closed proxy, MCP + systemPrompt injection, permission guard, and post-turn slot cleanup", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-hub-mgr-"));
  const agyHome = path.join(tmpRoot, "agy-home");
  const scratchDir = path.join(tmpRoot, "conv-1");
  fs.mkdirSync(scratchDir, { recursive: true });

  // Open a dummy local proxy listener so assertEgressProxyReady succeeds
  const proxySrv = net.createServer((s) => s.destroy());
  const proxyPort = await new Promise((r) => proxySrv.listen(0, "127.0.0.1", () => r(proxySrv.address().port)));
  const closedPort = await new Promise((r) => {
    const t = net.createServer();
    t.listen(0, "127.0.0.1", () => {
      const p = t.address().port;
      t.close(() => r(p));
    });
  });

  const permDecisions = [];
  const { spawner, spawns } = createMockHubAcpSpawner((msg, srv) => {
    if (msg.method === "initialize") {
      srv.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: {
            sessionCapabilities: { resume: {}, close: {} },
            mcpCapabilities: { http: true },
          },
        },
      });
    } else if (msg.method === "session/new") {
      srv.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "agy-hub-sess-1",
          configOptions: [
            {
              id: "model",
              name: "Model",
              currentValue: "gemini-3.1-pro",
              options: [{ value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" }],
            },
          ],
        },
      });
    } else if (msg.method === "session/resume") {
      srv.send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: msg.params.sessionId,
          configOptions: [
            {
              id: "model",
              name: "Model",
              currentValue: "gemini-3.1-pro",
              options: [{ value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" }],
            },
          ],
        },
      });
    } else if (msg.method === "session/prompt") {
      // Request 1: local VPS bash -> MUST be auto-denied in Hub mode
      srv.send({
        jsonrpc: "2.0",
        id: 501,
        method: "session/request_permission",
        params: {
          toolCall: { kind: "execute", title: "run_command", rawInput: { command: "whoami" } },
          options: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      // Request 2: real agy acp call_mcp_tool payload for studio_node -> MUST be auto-allowed in Hub mode
      srv.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "agy-hub-sess-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-mcp-read-1",
            kind: "execute",
            title: "MCP Tool node_read",
            rawInput: {
              ServerName: "studio_node",
              ToolName: "node_read",
              Arguments: { path: "README.md" },
            },
          },
        },
      });
      srv.send({
        jsonrpc: "2.0",
        id: 502,
        method: "session/request_permission",
        params: {
          toolCall: {
            kind: "execute",
            title: "MCP Tool node_read",
            rawInput: {
              ServerName: "studio_node",
              ToolName: "node_read",
              Arguments: { path: "README.md" },
            },
          },
          options: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow" },
            { optionId: "reject_once", kind: "reject_once", name: "Reject" },
          ],
        },
      });
      setTimeout(() => {
        srv.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-hub-sess-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-mcp-read-1",
              status: "completed",
              rawOutput: "1: # README",
            },
          },
        });
        srv.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-hub-sess-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Hub AGY via MCP ok" },
            },
          },
        });
        srv.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      }, 20);
    } else if (msg.method === "session/close") {
      srv.send({ jsonrpc: "2.0", id: msg.id, result: {} });
    } else if ((msg.id === 501 || msg.id === 502) && !msg.method) {
      permDecisions.push({ id: msg.id, result: msg.result });
    }
  });

  let proxyCfg = { url: `socks5://127.0.0.1:${proxyPort}`, required: true };
  const manager = new AgyAcpRuntimeManager({
    hubMode: true,
    agyHome,
    hubBinaryPathOverride: "/usr/local/bin/agy",
    getEgressProxy: () => proxyCfg,
    spawner,
  });

  try {
    // 1. Centralized probe shared across multiple remote nodes (only 1 spawn!)
    const statusA = await manager.probeNode("node-win", true);
    assert.equal(statusA.installed, true);
    assert.equal(statusA.authenticated, true);
    assert.equal(statusA.hubMode, true);
    assert.equal(statusA.nodeId, "node-win");
    assert.equal(statusA.models[0]?.id, "gemini-3.1-pro");

    const statusB = await manager.probeNode("node-mac", false);
    assert.equal(statusB.nodeId, "node-mac");
    assert.equal(statusB.models[0]?.id, "gemini-3.1-pro");
    assert.equal(spawns.length, 1);

    // 2. Run turn in Hub mode: passes mcpServers + systemPrompt + proxy env + closes slot after turn
    const events = [];
    const res = await manager.runTurn({
      sessionId: "sess-hub-1",
      turnId: "t1",
      nodeId: "node-win",
      projectPath: "repo",
      workDir: scratchDir,
      systemPrompt: "Always use studio_node MCP tools.",
      nodeMcp: {
        url: "http://127.0.0.1:4310/internal/node-mcp",
        bearerToken: "turn-node-tok",
        envVarName: "STUDIO_NODE_MCP_TOKEN",
        nodeName: "Windows-PC",
      },
      taskMcp: {
        url: "http://127.0.0.1:4310/internal/mcp",
        bearerToken: "turn-task-tok",
        envVarName: "STUDIO_TASK_MCP_TOKEN",
      },
      prompt: "Read README.md",
      model: "gemini-3.1-pro",
      permissionMode: "bypassPermissions",
      emit: (ev) => events.push(ev),
      signal: new AbortController().signal,
    });
    assert.equal(res.externalSessionId, "agy-hub-sess-1");
    assert.equal(res.aborted, false);

    const turnSpawn = spawns[1];
    assert.ok(turnSpawn);
    assert.equal(turnSpawn.opts.dir, scratchDir);
    assert.deepEqual(turnSpawn.opts.args, ["acp"]); // NEVER --dangerously-skip-permissions in Hub mode
    assert.equal(turnSpawn.opts.env.HOME, agyHome);
    assert.equal(turnSpawn.opts.env.HTTPS_PROXY, `socks5h://127.0.0.1:${proxyPort}`);
    assert.equal(turnSpawn.opts.env.NO_PROXY, "127.0.0.1,localhost,::1");

    const sessionNewReq = turnSpawn.received.find((m) => m.method === "session/new");
    assert.ok(sessionNewReq);
    assert.equal(sessionNewReq.params.mcpServers.length, 2);
    assert.equal(sessionNewReq.params.mcpServers[0].name, "studio_node");
    assert.equal(
      sessionNewReq.params._meta?.antigravity?.systemPrompt?.append,
      "Always use studio_node MCP tools.",
    );

    // Local VPS bash denied, studio_node allowed
    assert.deepEqual(permDecisions.find((d) => d.id === 501)?.result, {
      outcome: { outcome: "selected", optionId: "reject_once" },
    });
    assert.deepEqual(permDecisions.find((d) => d.id === 502)?.result, {
      outcome: { outcome: "selected", optionId: "allow_once" },
    });
    const mcpToolCallEv = events.find((e) => e.type === "tool_call" && e.toolCallId === "tc-mcp-read-1");
    assert.equal(mcpToolCallEv?.toolName, "studio_node:node_read");
    assert.deepEqual(mcpToolCallEv?.input, { path: "README.md" });
    const mcpToolResEv = events.find((e) => e.type === "tool_result" && e.toolCallId === "tc-mcp-read-1");
    assert.equal(mcpToolResEv?.toolName, "studio_node:node_read");

    // Slot closed after turn so per-turn MCP bearer tokens can be safely revoked
    assert.equal(manager.getRuntimeState("sess-hub-1"), null);

    // 2b. Resumed Hub turn sends fresh mcpServers WITHOUT re-appending _meta.antigravity.systemPrompt
    await manager.runTurn({
      sessionId: "sess-hub-1",
      turnId: "t1b",
      nodeId: "node-win",
      projectPath: "repo",
      workDir: scratchDir,
      externalSessionId: "agy-hub-sess-1",
      systemPrompt: "Always use studio_node MCP tools.",
      nodeMcp: {
        url: "http://127.0.0.1:4310/internal/node-mcp",
        bearerToken: "turn-node-tok-2",
        envVarName: "STUDIO_NODE_MCP_TOKEN",
        nodeName: "Windows-PC",
      },
      prompt: "Follow up",
      model: "gemini-3.1-pro",
      permissionMode: "bypassPermissions",
      emit: () => {},
      signal: new AbortController().signal,
    });
    const resumeSpawn = spawns[2];
    assert.ok(resumeSpawn);
    const sessionResumeReq = resumeSpawn.received.find((m) => m.method === "session/resume");
    assert.ok(sessionResumeReq);
    assert.equal(sessionResumeReq.params.mcpServers.length, 1);
    assert.equal(sessionResumeReq.params.mcpServers[0].name, "studio_node");
    assert.equal(sessionResumeReq.params._meta?.antigravity?.systemPrompt, undefined);
    assert.equal(manager.getRuntimeState("sess-hub-1"), null);

    // 3. Fail-closed when Egress Proxy is unreachable
    proxyCfg = { url: `http://127.0.0.1:${closedPort}`, required: true };
    await assert.rejects(
      () =>
        manager.runTurn({
          sessionId: "sess-hub-2",
          turnId: "t2",
          nodeId: "node-win",
          projectPath: "repo",
          workDir: scratchDir,
          prompt: "Hi",
          model: "gemini-3.1-pro",
          permissionMode: "acceptEdits",
          emit: () => {},
          signal: new AbortController().signal,
        }),
      /từ chối fallback ra IP VPS/i,
    );
  } finally {
    await manager.shutdownAll();
    proxySrv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("studioContextPromptBlock + nodeWorkPromptBlock: always states K Studio & bound node without duplicating identity lines", () => {
  const alwaysCtx = studioContextPromptBlock({
    session: { nodeId: "node-vps" },
    nodeName: "VPS-Khoinguyen",
    nodePlatform: "linux/amd64",
    nodeProjectPath: "token-studio",
    nodeMcpMode: "always",
    adapterId: "agy-acp",
  });
  const nodeGuide = nodeWorkPromptBlock("VPS-Khoinguyen", "token-studio", "linux/amd64", "agy-acp");
  assert.match(alwaysCtx, /\[K STUDIO CONTEXT\]/);
  assert.match(alwaysCtx, /Pure Hub/);
  assert.match(alwaysCtx, /VPS-Khoinguyen/);
  assert.match(alwaysCtx, /linux\/amd64/);
  assert.match(alwaysCtx, /token-studio/);
  assert.match(alwaysCtx, /shell: bash/);
  assert.match(alwaysCtx, /empty scratch dir/i);
  assert.doesNotMatch(nodeGuide, /empty scratch dir/i);
  assert.doesNotMatch(nodeGuide, /connected via tunnel/i);

  const lazyCtx = studioContextPromptBlock({
    session: { nodeId: "node-win" },
    nodeName: "Work-PC",
    nodePlatform: "windows/amd64",
    nodeProjectPath: "",
    nodeMcpMode: "on-demand",
    adapterId: "agy-acp",
  });
  assert.match(lazyCtx, /shell: powershell\.exe/);
  assert.match(lazyCtx, /studio_mcp/);
  assert.match(lazyCtx, /node_edit_batch/);

  const disabledCtx = studioContextPromptBlock({
    session: { nodeId: "node-vps" },
    nodeName: "VPS-Khoinguyen",
    nodePlatform: "linux/amd64",
    nodeProjectPath: "",
    nodeMcpMode: "disabled",
  });
  assert.match(disabledCtx, /disabled for this turn/i);
  assert.match(disabledCtx, /VPS-Khoinguyen/);

  const localCtx = studioContextPromptBlock({
    session: { nodeId: null },
    nodeProjectPath: "",
    nodeMcpMode: "unavailable",
  });
  assert.match(localCtx, /Hub local/);
  assert.doesNotMatch(localCtx, /empty scratch dir/i);
});

test("AccountProfileStore + AGY multi-account: legacy migration, shared conversation/brain symlinks, safe brain guard across profiles, and non-destructive profile removal", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-multi-acc-"));
  const baseHome = path.join(tmpRoot, "agy-home");
  const profilesRoot = path.join(tmpRoot, "agy-profiles");
  const registryPath = path.join(tmpRoot, "agy-accounts.json");

  try {
    // 1. Seed legacy auth & shared conversation/brain files in baseHome
    ensureAgyHubHome(baseHome);
    const baseCli = path.join(baseHome, ".gemini", "antigravity-cli");
    fs.writeFileSync(path.join(baseCli, "antigravity-oauth-token-unified"), "legacy-token");
    fs.mkdirSync(path.join(baseCli, "conversations"), { recursive: true });
    fs.writeFileSync(path.join(baseCli, "conversations", "sess-1.db"), "conv-data");
    fs.mkdirSync(path.join(baseCli, "brain", "sess-1"), { recursive: true });
    const sharedArtifact = path.join(baseCli, "brain", "sess-1", "plan.md");
    fs.writeFileSync(sharedArtifact, "# Shared Plan");

    // 2. Auto-migrates legacy auth into "default" profile
    const store = new AccountProfileStore({
      baseHome,
      profilesRoot,
      registryPath,
      detectLegacyAuth: hasAgyHubAuthToken,
      ensureProfileLinks: ensureAgyProfileSharedLinks,
      cleanupProfileLinks: cleanupAgyProfileSharedLinks,
    });
    const list1 = store.listAccounts();
    assert.equal(list1.length, 1);
    assert.equal(list1[0]?.id, "default");
    assert.equal(store.getDefaultAccountId(), "default");
    assert.equal(store.getProfileHome("default"), path.resolve(baseHome));

    // 3. Allocate & prepare a second profile -> shares conversations/brain/annotations via symlinks
    const secondId = store.allocateNewAccountId();
    assert.notEqual(secondId, "default");
    const secondHome = store.prepareProfileHome(secondId);
    ensureAgyHubHome(secondHome);
    store.upsertAccount({ id: secondId, label: "Work", email: "work@example.com", tier: "Pro" });

    const secondConvDir = path.join(secondHome, ".gemini", "antigravity-cli", "conversations");
    assert.equal(fs.lstatSync(secondConvDir).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(secondConvDir, "sess-1.db"), "utf8"), "conv-data");

    // Brain path guard resolves both existing & new files through profile symlink to canonical base brain
    const secondBrainExisting = path.join(secondHome, ".gemini", "antigravity-cli", "brain", "sess-1", "plan.md");
    const secondBrainNew = path.join(secondHome, ".gemini", "antigravity-cli", "brain", "sess-1", "new-note.md");
    assert.equal(resolveSafeHubBrainArtifactPath(baseHome, secondBrainExisting), fs.realpathSync(sharedArtifact));
    assert.equal(
      resolveSafeHubBrainArtifactPath(baseHome, secondBrainNew),
      path.join(fs.realpathSync(path.join(baseCli, "brain", "sess-1")), "new-note.md"),
    );

    // 4. Default switching & non-destructive removal (never deletes shared conversations/brain!)
    assert.equal(store.setDefaultAccount(secondId), true);
    assert.equal(store.getDefaultAccountId(), secondId);
    assert.equal(store.removeAccount(secondId), true);
    assert.equal(store.getDefaultAccountId(), "default");
    assert.equal(fs.existsSync(secondHome), false);
    assert.equal(fs.readFileSync(path.join(baseCli, "conversations", "sess-1.db"), "utf8"), "conv-data");
    assert.equal(fs.readFileSync(sharedArtifact, "utf8"), "# Shared Plan");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("AGY Hub orchestrator config writes settings.json and syncs across all profiles", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-orch-"));
  const baseHome = path.join(tmpRoot, "agy-home");

  try {
    ensureAgyHubHome(baseHome);
    assert.deepEqual(readAgyOrchestratorConfig(baseHome), { planner: "", executor: "" });

    writeAgyOrchestratorConfig(baseHome, {
      planner: "gemini-4-neon-xhigh",
      executor: "gemini-4-hydrogen-high",
    });
    assert.deepEqual(readAgyOrchestratorConfig(baseHome), {
      planner: "gemini-4-neon-xhigh",
      executor: "gemini-4-hydrogen-high",
    });
    const rawSettings = JSON.parse(
      fs.readFileSync(path.join(baseHome, ".gemini", "antigravity-cli", "settings.json"), "utf8"),
    );
    assert.deepEqual(rawSettings.orchestrator, {
      planner: "gemini-4-neon-xhigh",
      executor: "gemini-4-hydrogen-high",
    });
    assert.ok(rawSettings.permissions.deny.includes("command(*)"));

    // Resetting both roles to empty removes `orchestrator` key cleanly
    writeAgyOrchestratorConfig(baseHome, { planner: "", executor: "" });
    const clearedSettings = JSON.parse(
      fs.readFileSync(path.join(baseHome, ".gemini", "antigravity-cli", "settings.json"), "utf8"),
    );
    assert.equal("orchestrator" in clearedSettings, false);

    // Manager-level hub-wide update syncs across base home + registered profiles
    const secondHome = path.join(tmpRoot, "agy-profiles", "acc_work");
    ensureAgyHubHome(secondHome);
    fs.writeFileSync(
      path.join(tmpRoot, "agy-accounts.json"),
      JSON.stringify({
        version: 1,
        defaultAccountId: "default",
        accounts: [
          { id: "default", createdAt: 1, updatedAt: 1 },
          { id: "acc_work", label: "Work", createdAt: 1, updatedAt: 1 },
        ],
      }),
    );

    const mock = createMockHubAcpSpawner((msg, handle) => {
      if (msg.method === "initialize") {
        handle.send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      } else if (msg.method === "session/new") {
        handle.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            sessionId: "orch-probe-1",
            configOptions: [
              {
                id: "model",
                name: "Model",
                category: "model",
                currentValue: "gemini-4-neon",
                options: [
                  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
                  { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
                  { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
                ],
              },
            ],
          },
        });
      }
    });

    const mgr = new AgyAcpRuntimeManager({
      hubMode: true,
      agyHome: baseHome,
      hubBinaryPathOverride: "/nonexistent/agy",
      spawner: mock.spawner,
    });

    try {
      const [first, second] = await Promise.all([
        mgr.setHubOrchestratorConfig({
          planner: "gemini-4-neon-xhigh",
          executor: "gemini-4-hydrogen-high",
        }),
        mgr.setHubOrchestratorConfig({
          planner: "claude-opus-5-5-high",
          executor: "gemini-4-hydrogen-medium",
        }),
      ]);

      assert.equal(first.status.installed, true);
      assert.ok(first.status.models.length > 0);
      assert.deepEqual(second.orchestrator, {
        planner: "claude-opus-5-5-high",
        executor: "gemini-4-hydrogen-medium",
      });
      assert.deepEqual(second.status.orchestrator, {
        planner: "claude-opus-5-5-high",
        executor: "gemini-4-hydrogen-medium",
      });
      assert.deepEqual(readAgyOrchestratorConfig(baseHome), {
        planner: "claude-opus-5-5-high",
        executor: "gemini-4-hydrogen-medium",
      });
      assert.deepEqual(readAgyOrchestratorConfig(secondHome), {
        planner: "claude-opus-5-5-high",
        executor: "gemini-4-hydrogen-medium",
      });
      const stat = fs.statSync(path.join(baseHome, ".gemini", "antigravity-cli", "settings.json"));
      assert.equal(stat.mode & 0o777, 0o600);
    } finally {
      await mgr.shutdownAll();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("agy/runtime-manager: tool_call_update with late rawInput emits updated tool_call before tool_result", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-late-input-"));
  const agyHome = path.join(tmpRoot, "agy-home");
  const scratchDir = path.join(tmpRoot, "scratch");
  fs.mkdirSync(scratchDir, { recursive: true });

  const srv = net.createServer((s) => s.destroy());
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port: proxyPort } = srv.address();

  try {
    ensureAgyHubHome(agyHome);
    const { spawner } = createMockHubAcpSpawner((msg, handle) => {
      if (msg.method === "initialize") {
        handle.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {} }, mcpCapabilities: { http: true } },
          },
        });
      } else if (msg.method === "session/new") {
        handle.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "agy-late-1", configOptions: [] } });
      } else if (msg.method === "session/prompt") {
        handle.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "agy-late-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-late-edit-1",
              kind: "execute",
              title: "call_mcp_tool",
              rawInput: {},
            },
          },
        });
        setTimeout(() => {
          handle.send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "agy-late-1",
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc-late-edit-1",
                status: "in_progress",
                rawInput: {
                  ServerName: "studio_node",
                  ToolName: "node_edit_batch",
                  Arguments: { path: "a.ts", edits: [{ oldString: "a", newString: "b" }] },
                },
              },
            },
          });
          handle.send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "agy-late-1",
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc-late-edit-1",
                status: "completed",
                rawOutput: "{\"ok\":true}",
              },
            },
          });
          handle.send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }, 15);
      } else if (msg.method === "session/close") {
        handle.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    });

    const mgr = new AgyAcpRuntimeManager({
      hubMode: true,
      agyHome,
      hubBinaryPathOverride: "/usr/local/bin/agy",
      getEgressProxy: () => ({ url: `socks5://127.0.0.1:${proxyPort}`, required: true }),
      spawner,
    });

    try {
      const events = [];
      await mgr.runTurn({
        sessionId: "sess-late-1",
        turnId: "turn-late-1",
        nodeId: "node-win",
        projectPath: "repo",
        workDir: scratchDir,
        nodeMcp: {
          url: "http://127.0.0.1:4310/internal/node-mcp",
          bearerToken: "tok",
          envVarName: "STUDIO_NODE_MCP_TOKEN",
          nodeName: "Win",
        },
        prompt: "edit a.ts",
        model: "gemini-3.1-pro",
        permissionMode: "bypassPermissions",
        emit: (ev) => events.push(ev),
        signal: new AbortController().signal,
      });

      const callEvents = events.filter((e) => e.type === "tool_call" && e.toolCallId === "tc-late-edit-1");
      assert.equal(callEvents.length, 2);
      assert.deepEqual(callEvents[0].input, {});
      assert.equal(callEvents[1].toolName, "studio_node:node_edit_batch");
      assert.deepEqual(callEvents[1].input, {
        path: "a.ts",
        edits: [{ oldString: "a", newString: "b" }],
      });
      const resIdx = events.findIndex((e) => e.type === "tool_result" && e.toolCallId === "tc-late-edit-1");
      const secondCallIdx = events.lastIndexOf(callEvents[1]);
      assert.ok(secondCallIdx >= 0 && resIdx > secondCallIdx);
      assert.equal(events[resIdx].toolName, "studio_node:node_edit_batch");
    } finally {
      await mgr.shutdownAll();
    }
  } finally {
    await new Promise((resolve) => srv.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("agy/subagent-tracker: launch detection, parallel ID matching, per-subagent completion, and system notices", () => {
  assert.equal(isBackgroundSubagentLaunch("invoke_subagent", "", false, false), true);
  assert.equal(isBackgroundSubagentLaunch("start_subagent", "", false, false), true);
  assert.equal(
    isBackgroundSubagentLaunch(
      "invoke_subagent",
      'Created the following subagent: {"conversationId":"11111111-1111-4111-8111-111111111111"}. It will send you a message when it has completed its task.',
      false,
      false,
    ),
    true,
  );
  assert.equal(isBackgroundSubagentLaunch("invoke_subagent", "Found 12 routes", false, false), false);
  assert.equal(isBackgroundSubagentLaunch("invoke_subagent", "", true, false), false);
  assert.equal(isBackgroundSubagentLaunch("invoke_subagent", "", false, true), false);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-subagent-tracker-"));
  try {
    const brainRoot = path.join(tmpRoot, "brain");
    const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const child1Id = "11111111-1111-4111-8111-111111111111";
    const child2Id = "22222222-2222-4222-8222-222222222222";
    const child3Id = "33333333-3333-4333-8333-333333333333";
    const parentLog = path.join(brainRoot, parentId, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(parentLog), { recursive: true });

    // Pre-existing lines before startFromEnd must be ignored
    fs.writeFileSync(
      parentLog,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-16T01:00:00Z",
        content: `[Message] timestamp=2026-12-16T01:00:00Z sender=${child1Id} priority=MESSAGE_PRIORITY_HIGH content=Old finished output\n</SYSTEM_MESSAGE>`,
      }) + "\n",
    );

    const state = createSubagentTranscriptState(brainRoot, parentId, true);
    assert.ok(state);

    // 1. Two parallel subagents sharing identical role/TypeName disambiguated via child step-0 transcript
    const child1Log = path.join(brainRoot, child1Id, ".system_generated", "logs", "transcript.jsonl");
    const child2Log = path.join(brainRoot, child2Id, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(child1Log), { recursive: true });
    fs.mkdirSync(path.dirname(child2Log), { recursive: true });
    fs.writeFileSync(
      child1Log,
      JSON.stringify({ type: "SYSTEM_MESSAGE", content: "Prompt for child one: inspect camera pipeline" }) + "\n",
    );
    fs.writeFileSync(
      child2Log,
      JSON.stringify({ type: "SYSTEM_MESSAGE", content: "Prompt for child two: inspect web MSE player" }) + "\n",
    );

    const subagents = new Map([
      [
        "tc-1",
        {
          id: "tc-1",
          toolCallId: "tc-1",
          role: "solution-reviewer",
          typeName: "solution-reviewer",
          promptPreview: "Prompt for child one: inspect camera pipeline",
          status: "running",
          startedAt: 100,
        },
      ],
      [
        "tc-2",
        {
          id: "tc-2",
          toolCallId: "tc-2",
          role: "solution-reviewer",
          typeName: "solution-reviewer",
          promptPreview: "Prompt for child two: inspect web MSE player",
          status: "running",
          startedAt: 101,
        },
      ],
    ]);
    const convIdByKey = new Map();
    const keyByConvId = new Map();

    // Even if child2 was created first in transcript, child transcript matching maps child2Id -> tc-2
    fs.appendFileSync(
      parentLog,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          tool_calls: [
            {
              name: "invoke_subagent",
              args: { Role: '"solution-reviewer"', Prompt: '"Prompt for child two: inspect web MSE player"' },
            },
            {
              name: "invoke_subagent",
              args: { Role: '"solution-reviewer"', Prompt: '"Prompt for child one: inspect camera pipeline"' },
            },
          ],
        }),
        JSON.stringify({
          type: "GENERIC",
          content: `Created the following subagent:\n{"conversationId":"${child2Id}"}`,
        }),
        JSON.stringify({
          type: "GENERIC",
          content: `Created the following subagent:\n{"conversationId":"${child1Id}"}`,
        }),
      ].join("\n") + "\n",
    );

    assert.equal(syncSubagentsFromTranscript(state, subagents, convIdByKey, keyByConvId), false);
    assert.equal(convIdByKey.get("tc-1"), child1Id);
    assert.equal(convIdByKey.get("tc-2"), child2Id);

    // Background task message (<uuid>/task-123) must NOT mark child1 completed
    fs.appendFileSync(
      parentLog,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-16T02:00:00Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T02:00:00Z sender=${child1Id}/task-123 priority=MESSAGE_PRIORITY_HIGH content=Task check\n</SYSTEM_MESSAGE>`,
      }) + "\n",
    );
    assert.equal(syncSubagentsFromTranscript(state, subagents, convIdByKey, keyByConvId), false);
    assert.equal(subagents.get("tc-1").status, "running");

    // Child 2 finishes first -> only tc-2 becomes completed
    fs.appendFileSync(
      parentLog,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-16T02:01:00Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T02:01:00Z sender=${child2Id} priority=MESSAGE_PRIORITY_HIGH content=# Web MSE Report\nDetails...\n</SYSTEM_MESSAGE>`,
      }) + "\n",
    );
    assert.equal(syncSubagentsFromTranscript(state, subagents, convIdByKey, keyByConvId), true);
    assert.equal(subagents.get("tc-2").status, "completed");
    assert.equal(subagents.get("tc-2").summary, "Web MSE Report");
    assert.equal(subagents.get("tc-1").status, "running");

    // Child 1 finishes later -> tc-1 becomes completed
    fs.appendFileSync(
      parentLog,
      JSON.stringify({
        type: "SYSTEM_MESSAGE",
        created_at: "2026-12-16T02:02:00Z",
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T02:02:00Z sender=${child1Id} priority=MESSAGE_PRIORITY_HIGH content=- Camera report ok\n</SYSTEM_MESSAGE>`,
      }) + "\n",
    );
    assert.equal(syncSubagentsFromTranscript(state, subagents, convIdByKey, keyByConvId), true);
    assert.equal(subagents.get("tc-1").status, "completed");
    assert.equal(subagents.get("tc-1").summary, "Camera report ok");

    // 2. Role/prompt fallback without child transcript + system restart cancellation notice
    subagents.set("tc-3", {
      id: "tc-3",
      toolCallId: "tc-3",
      role: "Unique Role",
      promptPreview: "Fallback prompt",
      status: "running",
      startedAt: 200,
    });
    fs.appendFileSync(
      parentLog,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "invoke_subagent", args: { Role: '"Unique Role"', Prompt: '"Fallback prompt"' } }],
        }),
        JSON.stringify({
          type: "GENERIC",
          content: `Created the following subagent:\n{"conversationId":"${child3Id}"}`,
        }),
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-16T02:03:00Z",
          content:
            "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T02:03:00Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>",
        }),
      ].join("\n") + "\n",
    );
    assert.equal(syncSubagentsFromTranscript(state, subagents, convIdByKey, keyByConvId), true);
    assert.equal(convIdByKey.get("tc-3"), child3Id);
    assert.equal(subagents.get("tc-3").status, "cancelled");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("agy/runtime-manager (Hub mode): tracks parallel subagent lifecycles via transcript without premature completion", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-subagent-life-"));
  const agyHome = path.join(tmpRoot, "agy-home");
  const scratchDir = path.join(tmpRoot, "scratch");
  fs.mkdirSync(scratchDir, { recursive: true });

  const srv = net.createServer((s) => s.destroy());
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port: proxyPort } = srv.address();

  const waitUntil = async (pred, timeoutMs = 3000) => {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error("Timed out waiting for subagent state condition");
      }
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  try {
    ensureAgyHubHome(agyHome);
    const parentExtId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const sub1Uuid = "11111111-1111-4111-8111-111111111111";
    const sub2Uuid = "22222222-2222-4222-8222-222222222222";
    const parentTranscript = path.join(
      agyHome,
      ".gemini",
      "antigravity-cli",
      "brain",
      parentExtId,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(parentTranscript), { recursive: true });

    let promptHandle;
    let promptRpcId;
    const { spawner } = createMockHubAcpSpawner((msg, handle) => {
      if (msg.method === "initialize") {
        handle.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { sessionCapabilities: { close: {} }, mcpCapabilities: { http: true } },
          },
        });
      } else if (msg.method === "session/new") {
        handle.send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: parentExtId, configOptions: [] } });
      } else if (msg.method === "session/prompt") {
        promptHandle = handle;
        promptRpcId = msg.id;
        handle.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: parentExtId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-sub-media",
              title: "invoke_subagent",
              status: "in_progress",
              rawInput: {
                Role: "Media & Infra Risk Reviewer",
                TypeName: "solution-reviewer",
                Prompt: "Audit demux.py and go2rtc",
              },
            },
          },
        });
        handle.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: parentExtId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-sub-web",
              title: "invoke_subagent",
              status: "in_progress",
              rawInput: {
                Role: "Web MSE & Android Reviewer",
                TypeName: "solution-reviewer",
                Prompt: "Audit SmartHomeCameraCard and widget",
              },
            },
          },
        });
        fs.appendFileSync(
          parentTranscript,
          [
            JSON.stringify({
              type: "PLANNER_RESPONSE",
              tool_calls: [
                {
                  name: "invoke_subagent",
                  args: { Role: '"Media & Infra Risk Reviewer"', Prompt: '"Audit demux.py and go2rtc"' },
                },
                {
                  name: "invoke_subagent",
                  args: { Role: '"Web MSE & Android Reviewer"', Prompt: '"Audit SmartHomeCameraCard and widget"' },
                },
              ],
            }),
            JSON.stringify({
              type: "GENERIC",
              content: `Created the following subagent:\n{"conversationId":"${sub1Uuid}"}`,
            }),
            JSON.stringify({
              type: "GENERIC",
              content: `Created the following subagent:\n{"conversationId":"${sub2Uuid}"}`,
            }),
          ].join("\n") + "\n",
        );
        // Real agy acp marks invoke_subagent tool_call_update completed with empty output
        handle.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: parentExtId,
            update: { sessionUpdate: "tool_call_update", toolCallId: "tc-sub-media", status: "completed" },
          },
        });
        handle.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: parentExtId, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-sub-web", status: "completed" } },
        });
      } else if (msg.method === "session/close") {
        handle.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    });

    const snapshots = [];
    const mgr = new AgyAcpRuntimeManager({
      hubMode: true,
      agyHome,
      hubBinaryPathOverride: "/usr/local/bin/agy",
      getEgressProxy: () => ({ url: `socks5://127.0.0.1:${proxyPort}`, required: true }),
      spawner,
      callbacks: {
        onRuntimeUpdated: (_sid, state) => snapshots.push(state),
      },
    });

    try {
      const turnPromise = mgr.runTurn({
        sessionId: "sess-sub-hub-1",
        turnId: "turn-sub-1",
        nodeId: "node-win",
        projectPath: "repo",
        workDir: scratchDir,
        nodeMcp: {
          url: "http://127.0.0.1:4310/internal/node-mcp",
          bearerToken: "tok",
          envVarName: "STUDIO_NODE_MCP_TOKEN",
          nodeName: "Win",
        },
        prompt: "spawn two reviewers",
        model: "gemini-3.1-pro",
        permissionMode: "bypassPermissions",
        emit: () => {},
        signal: new AbortController().signal,
      });

      // 1. Right after invoke_subagent completes, BOTH remain running
      await waitUntil(() => (snapshots.at(-1)?.subagents.length ?? 0) === 2);
      await new Promise((r) => setTimeout(r, 40));
      const initial = snapshots.at(-1).subagents;
      assert.equal(initial.find((s) => s.id === "tc-sub-media")?.status, "running");
      assert.equal(initial.find((s) => s.id === "tc-sub-web")?.status, "running");

      // 2. Subagent #2 finishes first -> only Web reviewer turns completed
      fs.appendFileSync(
        parentTranscript,
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-16T03:01:00Z",
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T03:01:00Z sender=${sub2Uuid} priority=MESSAGE_PRIORITY_HIGH content=# Web MSE Audit\nClean\n</SYSTEM_MESSAGE>`,
        }) + "\n",
      );
      await waitUntil(
        () => snapshots.at(-1)?.subagents.find((s) => s.id === "tc-sub-web")?.status === "completed",
      );
      const afterSub2 = snapshots.at(-1).subagents;
      assert.equal(afterSub2.find((s) => s.id === "tc-sub-web")?.summary, "Web MSE Audit");
      assert.equal(afterSub2.find((s) => s.id === "tc-sub-media")?.status, "running");

      // 3. send_message reopens subagent #2 back to running
      promptHandle.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: parentExtId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-send-1",
            title: "send_message",
            status: "in_progress",
            rawInput: { Recipient: sub2Uuid, Message: "Recheck widget" },
          },
        },
      });
      promptHandle.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: parentExtId, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-send-1", status: "completed" } },
      });
      await waitUntil(
        () => snapshots.at(-1)?.subagents.find((s) => s.id === "tc-sub-web")?.status === "running",
      );

      // 4. manage_subagents kill cancels only subagent #2
      promptHandle.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: parentExtId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-kill-1",
            title: "manage_subagents",
            status: "in_progress",
            rawInput: { Action: "kill", ConversationIds: [sub2Uuid] },
          },
        },
      });
      promptHandle.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: parentExtId, update: { sessionUpdate: "tool_call_update", toolCallId: "tc-kill-1", status: "completed" } },
      });
      await waitUntil(
        () => snapshots.at(-1)?.subagents.find((s) => s.id === "tc-sub-web")?.status === "cancelled",
      );
      assert.equal(snapshots.at(-1).subagents.find((s) => s.id === "tc-sub-media")?.status, "running");

      // 5. Subagent #1 finishes and parent turn ends cleanly
      fs.appendFileSync(
        parentTranscript,
        JSON.stringify({
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-16T03:02:00Z",
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T03:02:00Z sender=${sub1Uuid} priority=MESSAGE_PRIORITY_HIGH content=# Media Risk Report\nVerified\n</SYSTEM_MESSAGE>`,
        }) + "\n",
      );
      await waitUntil(
        () => snapshots.at(-1)?.subagents.find((s) => s.id === "tc-sub-media")?.status === "completed",
      );
      promptHandle.send({ jsonrpc: "2.0", id: promptRpcId, result: { stopReason: "end_turn" } });
      await turnPromise;

      const finalSubs = snapshots.at(-1).subagents;
      assert.equal(finalSubs.find((s) => s.id === "tc-sub-media")?.status, "completed");
      assert.equal(finalSubs.find((s) => s.id === "tc-sub-media")?.summary, "Media Risk Report");
      assert.equal(finalSubs.find((s) => s.id === "tc-sub-web")?.status, "cancelled");
      assert.equal(mgr.getRuntimeState("sess-sub-hub-1"), null);
    } finally {
      await mgr.shutdownAll();
    }
  } finally {
    await new Promise((resolve) => srv.close(() => resolve()));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Hub AGY quota cache uses 5m TTL for default/active/recent accounts and 1h TTL for inactive accounts (including across restarts)", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-quota-ttl-"));
  const agyHome = path.join(tmpRoot, "agy-home");
  const cacheFilePath = path.join(tmpRoot, "agy-cache.json");

  try {
    const store = new AccountProfileStore({
      baseHome: agyHome,
      profilesRoot: path.join(tmpRoot, "agy-profiles"),
      registryPath: path.join(tmpRoot, "agy-accounts.json"),
    });
    store.upsertAccount({ id: "acc_default" }, { makeDefault: true });
    store.upsertAccount({ id: "acc_recent" });
    store.upsertAccount({ id: "acc_idle" });

    let fakeNow = 1_700_000_000_000;
    const recentUsage = [{ id: "acc_recent", at: fakeNow }];
    const calls = { acc_default: 0, acc_recent: 0, acc_idle: 0 };

    const makeExecQuotaCheck = () => async (cacheKey) => {
      const accId = cacheKey.split(":")[1] ?? "default";
      calls[accId] = (calls[accId] ?? 0) + 1;
      return {
        exitCode: 0,
        output: `${JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [{ id: "g-5h", name: "5h", window: "5h", remaining_fraction: 0.9 }],
                },
              ],
            },
          },
        })}\n__STUDIO_EMAIL__=${accId}@example.com\n`,
      };
    };

    const createMgr = () =>
      new AgyAcpRuntimeManager({
        hubMode: true,
        agyHome,
        cacheFilePath,
        now: () => fakeNow,
        random: () => 0.3, // active TTL = 6.2m, inactive TTL = 60m
        sleep: async () => {},
        getRecentAccountIds: (sinceMs) =>
          recentUsage.filter((item) => item.at >= sinceMs).map((item) => item.id),
        execQuotaCheck: makeExecQuotaCheck(),
      });

    const mgr1 = createMgr();
    try {
      // t = 0m: initial fetch runs default synchronously, queues remaining accounts in background
      await mgr1.getAllHubQuotas(false);
      assert.deepEqual(calls, { acc_default: 1, acc_recent: 0, acc_idle: 0 });
      await mgr1.waitForBackgroundRefreshes();
      assert.deepEqual(calls, { acc_default: 1, acc_recent: 1, acc_idle: 1 });

      // t = 4m: within 6.2m active TTL -> all 3 cached
      fakeNow += 4 * 60_000;
      await mgr1.getAllHubQuotas(false);
      await mgr1.waitForBackgroundRefreshes();
      assert.deepEqual(calls, { acc_default: 1, acc_recent: 1, acc_idle: 1 });

      // t = 7m: default + recent expire at 6.2m, idle stays cached (60m inactive TTL)
      fakeNow += 3 * 60_000;
      await mgr1.getAllHubQuotas(false);
      assert.deepEqual(calls, { acc_default: 2, acc_recent: 1, acc_idle: 1 });
      await mgr1.waitForBackgroundRefreshes();
      assert.deepEqual(calls, { acc_default: 2, acc_recent: 2, acc_idle: 1 });

      // t = 30m: selecting acc_idle explicitly uses active TTL (treatAsSelected=true), leaving others untouched
      fakeNow += 23 * 60_000;
      const selectedIdle = await mgr1.getHubQuota(false, "acc_idle");
      assert.equal(selectedIdle.accountId, "acc_idle");
      assert.deepEqual(calls, { acc_default: 2, acc_recent: 2, acc_idle: 2 });

      // t = 65m: acc_recent fell outside 1h activity window (fetched at 7m -> age 58m < 60m);
      // acc_idle was fetched at 30m (age 35m < 60m); only acc_default (fetched at 7m, default=6.2m) refetches
      fakeNow += 35 * 60_000;
      await mgr1.getAllHubQuotas(false);
      await mgr1.waitForBackgroundRefreshes();
      assert.deepEqual(calls, { acc_default: 3, acc_recent: 2, acc_idle: 2 });
    } finally {
      await mgr1.shutdownAll();
    }

    // t = 75m across restart: persistent disk cache preserves jittered 60m inactive TTL for acc_idle (age 45m < 60m),
    // while acc_default (age 10m >= 6.2m) and now-inactive acc_recent (age 68m >= 60m) refetch
    fakeNow += 10 * 60_000;
    const mgr2 = createMgr();
    try {
      await mgr2.getAllHubQuotas(false);
      assert.deepEqual(calls, { acc_default: 4, acc_recent: 2, acc_idle: 2 });
      await mgr2.waitForBackgroundRefreshes();
      assert.deepEqual(calls, { acc_default: 4, acc_recent: 3, acc_idle: 2 });

      // t = 120m: acc_idle (fetched at 30m -> age 90m >= 60m) expires & refetches,
      // while acc_recent (fetched at 75m -> age 45m < 60m) stays cached at 60m TTL
      fakeNow += 45 * 60_000;
      await mgr2.getAllHubQuotas(false);
      await mgr2.waitForBackgroundRefreshes();
      assert.deepEqual(calls, { acc_default: 5, acc_recent: 3, acc_idle: 3 });

      // t = 140m: acc_recent (fetched at 75m -> age 65m >= 60m) now expires while acc_idle (20m) stays cached
      fakeNow += 20 * 60_000;
      await mgr2.getAllHubQuotas(false);
      await mgr2.waitForBackgroundRefreshes();
      assert.deepEqual(calls, { acc_default: 6, acc_recent: 4, acc_idle: 3 });
    } finally {
      await mgr2.shutdownAll();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("StudioRepository.listRecentAgyAccountIds returns recent agy-acp session/turn accounts and excludes old, archived, or non-agy accounts", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-recent-acc-"));
  const dbPath = path.join(tmpRoot, "studio.db");
  const db = openStudioDatabase(dbPath);
  const repo = new StudioRepository(db);
  const now = Date.now();

  try {
    // 1. Recent active session + turn on different agy-acp accounts -> both included
    const sRecent = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: tmpRoot,
      isScratch: false,
      title: "Recent AGY",
      adapterId: "agy-acp",
      accountId: "acc_sess_recent",
      model: "gemini-4-neon",
      permissionMode: "acceptEdits",
    });
    repo.createTurn({
      id: "t-recent-1",
      sessionId: sRecent.id,
      prompt: "hello",
      adapterId: "agy-acp",
      accountId: "acc_turn_recent",
      model: "gemini-4-neon",
      permissionMode: "acceptEdits",
      status: "completed",
      startedAt: now - 15 * 60_000,
    });
    db.prepare("UPDATE sessions SET account_id = ?, last_message_at = ? WHERE id = ?").run(
      "acc_sess_recent",
      now - 10 * 60_000,
      sRecent.id,
    );

    // 2. Old (>1h) agy-acp session + turn -> excluded
    const sOld = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: tmpRoot,
      isScratch: false,
      title: "Old AGY",
      adapterId: "agy-acp",
      accountId: "acc_old",
      model: "gemini-4-neon",
      permissionMode: "acceptEdits",
    });
    repo.createTurn({
      id: "t-old-1",
      sessionId: sOld.id,
      prompt: "old",
      adapterId: "agy-acp",
      accountId: "acc_old",
      model: "gemini-4-neon",
      permissionMode: "acceptEdits",
      status: "completed",
      startedAt: now - 90 * 60_000,
    });
    db.prepare("UPDATE sessions SET last_message_at = ? WHERE id = ?").run(now - 90 * 60_000, sOld.id);

    // 3. Archived recent session -> excluded
    const sArchived = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: tmpRoot,
      isScratch: false,
      title: "Archived AGY",
      adapterId: "agy-acp",
      accountId: "acc_archived",
      model: "gemini-4-neon",
      permissionMode: "acceptEdits",
    });
    db.prepare("UPDATE sessions SET archived = 1 WHERE id = ?").run(sArchived.id);

    // 4. Non-agy adapter session -> excluded
    repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: tmpRoot,
      isScratch: false,
      title: "Codex Session",
      adapterId: "codex-openai",
      accountId: "acc_codex",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
    });

    const recentIds = repo.listRecentAgyAccountIds(now - 60 * 60_000).sort();
    assert.deepEqual(recentIds, ["acc_sess_recent", "acc_turn_recent"]);
  } finally {
    closeStudioDatabase(db);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Hub AGY quota: getCachedHubQuotas is read-only/non-blocking, concurrent force refreshes coalesce before recycleNodeSlots, fetchedAt advances monotonically, and transient errors preserve cached quota", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-quota-race-"));
  const agyHome = path.join(tmpRoot, "agy-home");

  try {
    const store = new AccountProfileStore({
      baseHome: agyHome,
      profilesRoot: path.join(tmpRoot, "agy-profiles"),
      registryPath: path.join(tmpRoot, "agy-accounts.json"),
    });
    store.upsertAccount({ id: "acc_default" }, { makeDefault: true });
    store.upsertAccount({ id: "acc_uncached" });

    let fakeNow = 1_700_000_000_000;
    let quotaCalls = 0;
    let nextRemaining = 0.9;
    let failNext = "";
    let releaseCheck;

    const mgr = new AgyAcpRuntimeManager({
      hubMode: true,
      agyHome,
      now: () => fakeNow,
      execQuotaCheck: async (cacheKey) => {
        quotaCalls += 1;
        if (releaseCheck) {
          await new Promise((resolve) => {
            releaseCheck.waiters.push(resolve);
          });
        }
        if (failNext === "throw") {
          throw new Error("temporary upstream timeout");
        }
        if (failNext === "parse") {
          return { exitCode: 1, output: "temporary upstream timeout" };
        }
        const accId = cacheKey.split(":")[1] ?? "default";
        return {
          exitCode: 0,
          output: `${JSON.stringify({
            status: "SUCCESS",
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    buckets: [
                      {
                        id: "g-5h",
                        name: "5h",
                        window: "5h",
                        remaining_fraction: nextRemaining,
                      },
                    ],
                  },
                ],
              },
            },
          })}\n__STUDIO_EMAIL__=${accId}@example.com\n`,
        };
      },
    });

    try {
      // 1. Seed acc_default, leave acc_uncached empty
      const initial = await mgr.getHubQuota(false, "acc_default");
      assert.equal(initial.available, true);
      assert.equal(initial.fetchedAt, fakeNow);
      assert.equal(quotaCalls, 1);

      // Advance past both 5m and 1h TTLs: getCachedHubQuotas must still read RAM cache without spawning
      fakeNow += 2 * 60 * 60_000;
      const cachedBeforeForce = mgr.getCachedHubQuotas();
      assert.deepEqual(Object.keys(cachedBeforeForce), ["acc_default"]);
      assert.equal(cachedBeforeForce.acc_default?.fetchedAt, initial.fetchedAt);
      assert.equal(cachedBeforeForce.acc_default?.groups[0]?.buckets[0]?.remainingFraction, 0.9);
      assert.equal(quotaCalls, 1);

      // 2. Concurrent force refreshes must coalesce BEFORE awaiting recycleNodeSlots
      let recycleCalls = 0;
      const origRecycle = mgr.recycleNodeSlots.bind(mgr);
      mgr.recycleNodeSlots = async (...args) => {
        recycleCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return origRecycle(...args);
      };

      nextRemaining = 0.75;
      releaseCheck = { waiters: [] };
      const p1 = mgr.getHubQuota(true, "acc_default");
      const p2 = mgr.getHubQuota(true, "acc_default");

      // Wait until execQuotaCheck is actively suspended mid-flight
      while (releaseCheck.waiters.length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      // Mid-flight getCachedHubQuotas must resolve synchronously without triggering another check
      const midFlightCache = mgr.getCachedHubQuotas();
      assert.equal(midFlightCache.acc_default?.fetchedAt, initial.fetchedAt);
      assert.equal(quotaCalls, 2);
      assert.equal(recycleCalls, 1);

      for (const resolve of releaseCheck.waiters) resolve();
      releaseCheck = undefined;

      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(recycleCalls, 1);
      assert.equal(quotaCalls, 2);
      assert.equal(r1.fetchedAt, fakeNow);
      assert.equal(r2.fetchedAt, r1.fetchedAt);
      assert.equal(r1.groups[0]?.buckets[0]?.remainingFraction, 0.75);
      assert.equal(r2.groups[0]?.buckets[0]?.remainingFraction, 0.75);

      const postForceCache = mgr.getCachedHubQuotas();
      assert.equal(postForceCache.acc_default?.fetchedAt, r1.fetchedAt);

      // 3. Back-to-back force refresh at the exact same fakeNow must strictly advance fetchedAt
      nextRemaining = 0.7;
      const seq = await mgr.getHubQuota(true, "acc_default");
      assert.equal(quotaCalls, 3);
      assert.ok(seq.fetchedAt > r1.fetchedAt, `expected ${seq.fetchedAt} > ${r1.fetchedAt}`);
      assert.equal(seq.groups[0]?.buckets[0]?.remainingFraction, 0.7);

      // 4. Transient non-auth errors (both thrown and unparseable output) return available: false
      //    to the direct caller while preserving the last-known-good cached available quota.
      failNext = "throw";
      const throwErrRes = await mgr.getHubQuota(true, "acc_default");
      assert.equal(throwErrRes.available, false);
      assert.match(throwErrRes.error ?? "", /temporary upstream timeout/);

      failNext = "parse";
      const parseErrRes = await mgr.getHubQuota(true, "acc_default");
      assert.equal(parseErrRes.available, false);
      assert.match(parseErrRes.error ?? "", /Could not parse JSON/);

      const cacheAfterErr = mgr.getCachedHubQuotas();
      assert.equal(cacheAfterErr.acc_default?.available, true);
      assert.equal(cacheAfterErr.acc_default?.fetchedAt, seq.fetchedAt);
      assert.equal(cacheAfterErr.acc_default?.groups[0]?.buckets[0]?.remainingFraction, 0.7);
    } finally {
      await mgr.shutdownAll();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("AGY stagger helpers: pickSpreadJitterUnit, buildStratifiedJitterUnits, computeJitteredTtlMs, and shuffleInPlace", () => {
  // Deterministic PRNG helper
  const makeRng = (seed) => {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 0x100000000;
    };
  };

  assert.equal(computeJitteredTtlMs(100, 200, -1), 100);
  assert.equal(computeJitteredTtlMs(100, 200, 0.5), 150);
  assert.ok(computeJitteredTtlMs(100, 200, 2) <= 200);

  const units = buildStratifiedJitterUnits(4, makeRng(42));
  assert.equal(units.length, 4);
  for (const u of units) {
    assert.ok(u >= 0 && u < 1, `expected ${u} in [0, 1)`);
  }
  const sorted = [...units].sort((a, b) => a - b);
  for (let i = 1; i < sorted.length; i += 1) {
    assert.ok(sorted[i] - sorted[i - 1] >= 0.05, `expected stratified gap between ${sorted[i - 1]} and ${sorted[i]}`);
  }

  // Existing expiry clustered right at minTtl -> best-candidate pushes far away
  const now = 1_700_000_000_000;
  const minTtl = 45 * 60_000;
  const maxTtl = 95 * 60_000;
  const spreadUnit = pickSpreadJitterUnit(
    [now + minTtl, now + minTtl + 60_000],
    now,
    minTtl,
    maxTtl,
    makeRng(7),
    8,
  );
  const chosenExpiry = now + computeJitteredTtlMs(minTtl, maxTtl, spreadUnit);
  assert.ok(
    chosenExpiry > now + minTtl + 15 * 60_000,
    `expected chosen expiry ${chosenExpiry} well away from clustered ${now + minTtl}`,
  );

  const arr = ["a", "b", "c", "d", "e"];
  shuffleInPlace(arr, makeRng(99));
  assert.deepEqual([...arr].sort(), ["a", "b", "c", "d", "e"]);
});

test("Hub AGY quota & probe: serialized background queue (maxConcurrent=1), random stagger delays, and shuffled order", async () => {
  const makeRng = (seed) => {
    let s = seed >>> 0;
    return () => {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 0x100000000;
    };
  };

  const runScenario = async (seed) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-stagger-"));
    const agyHome = path.join(tmpRoot, "agy-home");
    try {
      const store = new AccountProfileStore({
        baseHome: agyHome,
        profilesRoot: path.join(tmpRoot, "agy-profiles"),
        registryPath: path.join(tmpRoot, "agy-accounts.json"),
      });
      store.upsertAccount({ id: "acc_1" }, { makeDefault: true });
      store.upsertAccount({ id: "acc_2" });
      store.upsertAccount({ id: "acc_3" });
      store.upsertAccount({ id: "acc_4" });

      let fakeNow = 1_700_000_000_000;
      let inFlight = 0;
      let maxConcurrent = 0;
      const quotaOrder = [];
      const probeOrder = [];
      const delays = [];

      const { spawner } = createMockHubAcpSpawner((msg, srv) => {
        if (msg.method === "initialize") {
          srv.send({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { sessionCapabilities: { close: {} } },
            },
          });
        } else if (msg.method === "session/new") {
          const cwd = String(srv.opts.cwd ?? "");
          const matched = /acc_\d+/.exec(cwd)?.[0] ?? "acc_1";
          probeOrder.push(matched);
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          setTimeout(() => {
            inFlight -= 1;
            srv.send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                sessionId: `probe-${matched}`,
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    currentValue: "gemini-3.1-pro",
                    options: [{ value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" }],
                  },
                ],
              },
            });
          }, 10);
        } else if (msg.method === "session/close") {
          srv.send({ jsonrpc: "2.0", id: msg.id, result: {} });
        }
      });

      const mgr = new AgyAcpRuntimeManager({
        hubMode: true,
        agyHome,
        hubBinaryPathOverride: "/usr/local/bin/agy",
        now: () => fakeNow,
        random: makeRng(seed),
        sleep: async (ms) => {
          delays.push(ms);
          fakeNow += ms;
        },
        execVersionCheck: async (_nodeId, binary) => ({
          installed: true,
          version: "1.6.0",
          binaryPath: binary,
        }),
        spawner,
        execQuotaCheck: async (cacheKey) => {
          const accId = cacheKey.split(":")[1] ?? "default";
          quotaOrder.push(accId);
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          await new Promise((r) => setTimeout(r, 10));
          inFlight -= 1;
          return {
            exitCode: 0,
            output: `${JSON.stringify({
              status: "SUCCESS",
              command: {
                name: "usage",
                data: {
                  groups: [
                    {
                      name: "Gemini Models",
                      buckets: [{ id: "g-5h", name: "5h", window: "5h", remaining_fraction: 0.8 }],
                    },
                  ],
                },
              },
            })}\n__STUDIO_EMAIL__=${accId}@example.com\n`,
          };
        },
      });

      try {
        // 1. Uncached getAllHubQuotas runs default synchronously & queues 3 others
        const qSnap = await mgr.getAllHubQuotas(false);
        assert.deepEqual(Object.keys(qSnap), ["acc_1"]);
        assert.equal(quotaOrder[0], "acc_1");
        assert.equal(mgr.getPendingBackgroundRefreshCount("quota"), 3);
        await mgr.waitForBackgroundRefreshes();
        assert.equal(quotaOrder.length, 4);
        assert.equal(mgr.getPendingBackgroundRefreshCount("quota"), 0);
        assert.equal(maxConcurrent, 1);
        const eagerQuotaDelays = delays.splice(0);
        assert.equal(eagerQuotaDelays.length, 3);
        for (const d of eagerQuotaDelays) {
          assert.ok(
            d >= AGY_STAGGER_EAGER_MIN_MS && d <= AGY_STAGGER_EAGER_MAX_MS,
            `expected eager quota delay ${d} in [${AGY_STAGGER_EAGER_MIN_MS}, ${AGY_STAGGER_EAGER_MAX_MS}]`,
          );
        }

        // 2. Uncached probeHub runs default synchronously & queues 3 others
        await mgr.probeHub(false);
        assert.equal(probeOrder[0], "acc_1");
        assert.equal(mgr.getPendingBackgroundRefreshCount("probe"), 3);
        await mgr.waitForBackgroundRefreshes();
        assert.equal(probeOrder.length, 4);
        assert.equal(maxConcurrent, 1);
        const eagerProbeDelays = delays.splice(0);
        assert.equal(eagerProbeDelays.length, 3);
        for (const d of eagerProbeDelays) {
          assert.ok(
            d >= AGY_STAGGER_EAGER_MIN_MS && d <= AGY_STAGGER_EAGER_MAX_MS,
            `expected eager probe delay ${d} in [${AGY_STAGGER_EAGER_MIN_MS}, ${AGY_STAGGER_EAGER_MAX_MS}]`,
          );
        }

        // 3. Advance past max inactive TTL so all 4 are stale -> stale stagger delays (45s–150s)
        fakeNow += 3 * 60 * 60_000;
        await mgr.getAllHubQuotas(false);
        await mgr.waitForBackgroundRefreshes();
        const staleDelays = delays.splice(0);
        assert.equal(staleDelays.length, 3);
        for (const d of staleDelays) {
          assert.ok(
            d >= AGY_STAGGER_STALE_MIN_MS && d <= AGY_STAGGER_STALE_MAX_MS,
            `expected stale quota delay ${d} in [${AGY_STAGGER_STALE_MIN_MS}, ${AGY_STAGGER_STALE_MAX_MS}]`,
          );
        }
        assert.equal(maxConcurrent, 1);
      } finally {
        await mgr.shutdownAll();
      }
      return { quotaTail: quotaOrder.slice(1, 4), probeTail: probeOrder.slice(1, 4) };
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  };

  const orders = new Set();
  for (const seed of [1, 2, 3, 4, 5, 11, 17, 29]) {
    const res = await runScenario(seed);
    orders.add(res.quotaTail.join(","));
  }
  assert.ok(orders.size >= 2, `expected shuffled account orders across seeds, got ${[...orders]}`);
});

test("Hub AGY legacy lockstep cache desyncs on load, persists jitter units across restarts, and expires accounts separately", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-lockstep-"));
  const agyHome = path.join(tmpRoot, "agy-home");
  const cacheFilePath = path.join(tmpRoot, "agy-cache.json");
  const T = 1_700_000_000_000;

  try {
    const store = new AccountProfileStore({
      baseHome: agyHome,
      profilesRoot: path.join(tmpRoot, "agy-profiles"),
      registryPath: path.join(tmpRoot, "agy-accounts.json"),
    });
    const ids = ["acc_1", "acc_2", "acc_3", "acc_4"];
    store.upsertAccount({ id: "acc_1" }, { makeDefault: true });
    for (const id of ids.slice(1)) store.upsertAccount({ id });

    // Seed legacy cache where all 4 accounts share identical fetchedAt and lack jitterUnit fields
    const nodes = {};
    for (const id of ids) {
      nodes[`__hub__:${id}`] = {
        accountEmail: `${id}@example.com`,
        status: {
          nodeId: `__hub__:${id}`,
          online: true,
          installed: true,
          versionSupported: true,
          authenticated: true,
          accountEmail: `${id}@example.com`,
          models: [{ id: "gemini-3.1-pro", label: "Gemini 3.1 Pro" }],
          thinkingLevels: [],
          modes: [],
          supportsListSessions: false,
          hubMode: true,
          accountId: id,
          fetchedAt: T,
        },
        quota: {
          nodeId: `__hub__:${id}`,
          accountId: id,
          available: true,
          accountEmail: `${id}@example.com`,
          groups: [
            {
              name: "Gemini Models",
              buckets: [{ id: "g-5h", name: "5h", window: "5h", remainingFraction: 0.9 }],
            },
          ],
          fetchedAt: T,
        },
      };
    }
    fs.writeFileSync(cacheFilePath, JSON.stringify({ version: 1, nodes }), "utf8");

    let fakeNow = T + 10_000;
    const quotaCalls = [];
    const probeCalls = [];

    const { spawner } = createMockHubAcpSpawner((msg, srv) => {
      if (msg.method === "initialize") {
        srv.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } },
        });
      } else if (msg.method === "session/new") {
        const matched = /acc_\d+/.exec(String(srv.opts.cwd ?? ""))?.[0] ?? "acc_1";
        probeCalls.push(matched);
        srv.send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            sessionId: `p-${matched}`,
            configOptions: [
              {
                id: "model",
                name: "Model",
                currentValue: "gemini-3.1-pro",
                options: [{ value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" }],
              },
            ],
          },
        });
      } else if (msg.method === "session/close") {
        srv.send({ jsonrpc: "2.0", id: msg.id, result: {} });
      }
    });

    const mgr1 = new AgyAcpRuntimeManager({
      hubMode: true,
      agyHome,
      cacheFilePath,
      hubBinaryPathOverride: "/usr/local/bin/agy",
      now: () => fakeNow,
      random: () => 0.5,
      sleep: async () => {},
      spawner,
      execVersionCheck: async (_nodeId, binary) => ({
        installed: true,
        version: "1.6.0",
        binaryPath: binary,
      }),
      execQuotaCheck: async (cacheKey) => {
        const accId = cacheKey.split(":")[1] ?? "default";
        quotaCalls.push(accId);
        return {
          exitCode: 0,
          output: `${JSON.stringify({
            status: "SUCCESS",
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    buckets: [{ id: "g-5h", name: "5h", window: "5h", remaining_fraction: 0.9 }],
                  },
                ],
              },
            },
          })}\n__STUDIO_EMAIL__=${accId}@example.com\n`,
        };
      },
    });

    let persistedAfterDesync;
    try {
      persistedAfterDesync = JSON.parse(fs.readFileSync(cacheFilePath, "utf8"));
      const qUnits = ids.map((id) => persistedAfterDesync.nodes[`__hub__:${id}`].quotaJitterUnit);
      const pUnits = ids.map((id) => persistedAfterDesync.nodes[`__hub__:${id}`].probeJitterUnit);
      for (const u of [...qUnits, ...pUnits]) {
        assert.ok(typeof u === "number" && u >= 0 && u < 1, `expected persisted jitter unit, got ${u}`);
      }
      assert.equal(new Set(qUnits).size, 4);
      assert.equal(new Set(pUnits).size, 4);

      // Step through inactive TTL window in 10m increments — inactive accounts should expire separately
      const inactiveRefetchSnapshots = [];
      for (const mins of [40, 50, 60, 70, 80, 90, 100, 110]) {
        fakeNow = T + mins * 60_000;
        quotaCalls.length = 0;
        probeCalls.length = 0;
        await mgr1.getAllHubQuotas(false);
        await mgr1.waitForBackgroundRefreshes();
        await mgr1.probeHub(false);
        await mgr1.waitForBackgroundRefreshes();
        const inactiveRefetched = quotaCalls.filter((id) => id !== "acc_1");
        if (inactiveRefetched.length > 0) {
          inactiveRefetchSnapshots.push({ mins, count: inactiveRefetched.length });
        }
      }
      // Must NOT expire all 3 inactive accounts in one single tick
      assert.ok(
        inactiveRefetchSnapshots.length >= 2,
        `expected staggered expirations across ticks, got ${JSON.stringify(inactiveRefetchSnapshots)}`,
      );
      assert.ok(
        inactiveRefetchSnapshots.every((s) => s.count < 3),
        `expected no tick to expire all 3 inactive accounts at once, got ${JSON.stringify(inactiveRefetchSnapshots)}`,
      );

      // Verify probe TTL bounds constants align with our test assumptions
      assert.ok(AGY_QUOTA_INACTIVE_MAX_TTL_MS > AGY_QUOTA_INACTIVE_MIN_TTL_MS);
      assert.ok(AGY_PROBE_INACTIVE_MAX_TTL_MS > AGY_PROBE_INACTIVE_MIN_TTL_MS);
    } finally {
      await mgr1.shutdownAll();
    }

    // Restart with fresh manager: jitter units on disk remain preserved identically
    const beforeMgr2 = JSON.parse(fs.readFileSync(cacheFilePath, "utf8"));
    const mgr2 = new AgyAcpRuntimeManager({
      hubMode: true,
      agyHome,
      cacheFilePath,
      now: () => fakeNow,
      random: () => 0.99,
      sleep: async () => {},
    });
    try {
      const afterMgr2 = JSON.parse(fs.readFileSync(cacheFilePath, "utf8"));
      for (const id of ids) {
        assert.equal(
          afterMgr2.nodes[`__hub__:${id}`].quotaJitterUnit,
          beforeMgr2.nodes[`__hub__:${id}`].quotaJitterUnit,
        );
        assert.equal(
          afterMgr2.nodes[`__hub__:${id}`].probeJitterUnit,
          beforeMgr2.nodes[`__hub__:${id}`].probeJitterUnit,
        );
      }
    } finally {
      await mgr2.shutdownAll();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("Hub AGY shutdownAll cancels pending staggered background refreshes immediately", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-shutdown-"));
  const agyHome = path.join(tmpRoot, "agy-home");
  try {
    const store = new AccountProfileStore({
      baseHome: agyHome,
      profilesRoot: path.join(tmpRoot, "agy-profiles"),
      registryPath: path.join(tmpRoot, "agy-accounts.json"),
    });
    store.upsertAccount({ id: "acc_1" }, { makeDefault: true });
    store.upsertAccount({ id: "acc_2" });
    store.upsertAccount({ id: "acc_3" });
    store.upsertAccount({ id: "acc_4" });

    const calls = [];
    const mgr = new AgyAcpRuntimeManager({
      hubMode: true,
      agyHome,
      execQuotaCheck: async (cacheKey) => {
        const accId = cacheKey.split(":")[1] ?? "default";
        calls.push(accId);
        return {
          exitCode: 0,
          output: `${JSON.stringify({
            status: "SUCCESS",
            command: {
              name: "usage",
              data: {
                groups: [
                  {
                    name: "Gemini Models",
                    buckets: [{ id: "g-5h", name: "5h", window: "5h", remaining_fraction: 0.9 }],
                  },
                ],
              },
            },
          })}\n__STUDIO_EMAIL__=${accId}@example.com\n`,
        };
      },
    });

    await mgr.getAllHubQuotas(false);
    assert.deepEqual(calls, ["acc_1"]);
    assert.equal(mgr.getPendingBackgroundRefreshCount("quota"), 3);

    const startedAt = Date.now();
    await mgr.shutdownAll();
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 1_000, `expected shutdownAll to cancel pending stagger sleep fast, took ${elapsed}ms`);
    assert.deepEqual(calls, ["acc_1"]);
    assert.equal(mgr.getPendingBackgroundRefreshCount(), 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

