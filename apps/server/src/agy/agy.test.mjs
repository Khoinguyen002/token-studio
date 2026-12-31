import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AdapterRegistry } from "@studio/adapters";
import {
  buildThinClientPromptBlocks,
  classifyArtifactPath,
  derivePerModelThinkingLevels,
  extractAgyAccountEmail,
  extractArtifactPathsFromText,
  extractArtifactPathsFromTool,
  extractArtifactsFromStoredTurns,
  formatAcpPermissionSummary,
  isVersionAtLeast,
  normalizeArtifactPath,
  normalizeConfigOptions,
  parseAgyUsageOutput,
  pickAcpModeValue,
  resolveAcpToolName,
  shouldStageAgyUpload,
} from "../../dist/agy/helpers.js";
import { AgyAcpRuntimeManager } from "../../dist/agy/runtime-manager.js";
import { AgentSessionManager, SessionCompactionError } from "../../dist/agent/sessions.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { ScheduleManager } from "../../dist/tasks/schedule-manager.js";
import { WakeupDispatcher } from "../../dist/tasks/wakeup-dispatcher.js";

/**
 * Create an in-memory mock ACP JSON-RPC 2.0 server stream compatible with `AcpStreamSpawner`.
 */
function createMockAcpHarness(handler) {
  const spawns = [];

  const spawner = async (opts, callbacks) => {
    let closed = false;
    let buf = "";
    const received = [];

    const sendLine = (obj) => {
      if (closed) return;
      callbacks.onStdout(Buffer.from(`${JSON.stringify(obj)}\n`, "utf8"));
    };

    const instance = {
      opts,
      received,
      sendNotification(method, params) {
        sendLine({ jsonrpc: "2.0", method, params });
      },
      sendRequest(id, method, params) {
        sendLine({ jsonrpc: "2.0", id, method, params });
      },
      sendResponse(id, result) {
        sendLine({ jsonrpc: "2.0", id, result });
      },
      sendError(id, code, message, data) {
        sendLine({ jsonrpc: "2.0", id, error: { code, message, data } });
      },
      terminate(exitCode = 0) {
        if (closed) return;
        closed = true;
        callbacks.onExit(exitCode);
      },
      get closed() {
        return closed;
      },
    };
    spawns.push(instance);

    const stream = {
      get closed() {
        return closed;
      },
      writeStdin(data) {
        if (closed) return;
        buf += Buffer.isBuffer(data) ? data.toString("utf8") : String(data);
        let idx;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          received.push(msg);
          Promise.resolve(handler(msg, instance)).catch((err) => {
            if (msg.id !== undefined) {
              instance.sendError(msg.id, -32603, err instanceof Error ? err.message : String(err));
            }
          });
        }
      },
      closeStdin() {
        // noop
      },
      cancel() {
        instance.terminate(0);
      },
    };

    return stream;
  };

  return { spawner, spawns };
}

async function waitUntil(fn, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

test("helpers: semver, configOptions grouping, safe mode selection, artifact classification & thin prompt blocks", () => {
  assert.equal(isVersionAtLeast("1.5.10", [1, 5, 10]), true);
  assert.equal(isVersionAtLeast("v1.6.0-beta.1", [1, 5, 10]), true);
  assert.equal(isVersionAtLeast("1.5.9", [1, 5, 10]), false);
  // Unknown / custom version string does not false-warn
  assert.equal(isVersionAtLeast(undefined, [1, 5, 10]), true);

  const normalized = normalizeConfigOptions([
    {
      id: "model",
      name: "Model",
      category: "model",
      currentValue: "gemini-3.1-pro-high",
      options: [
        {
          group: "Gemini 3",
          name: "Gemini 3",
          options: [
            { value: "gemini-3.1-pro-high", name: "Gemini 3.1 Pro (High)" },
            { value: "gemini-3-flash", name: "Gemini 3 Flash" },
          ],
        },
      ],
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "auto_edit", name: "Accept Edits" },
        { value: "plan", name: "Plan" },
        { value: "yolo", name: "YOLO" },
      ],
    },
  ]);

  assert.equal(normalized.length, 2);
  assert.equal(normalized[0].options.length, 2);
  assert.equal(normalized[0].options[0].value, "gemini-3.1-pro-high");

  // Strict thin-client invariant: bypassPermissions MUST NOT pick "yolo".
  const modeOpt = normalized[1];
  assert.equal(pickAcpModeValue("plan", modeOpt), "plan");
  assert.equal(pickAcpModeValue("acceptEdits", modeOpt), "auto_edit");
  assert.equal(pickAcpModeValue("default", modeOpt), "default");
  const bypassPicked = pickAcpModeValue("bypassPermissions", modeOpt);
  assert.notEqual(bypassPicked, "yolo");

  // Artifact path classification
  assert.equal(
    classifyArtifactPath("/home/user/.gemini/antigravity-cli/brain/s1/implementation_plan.md"),
    "plan",
  );
  assert.equal(
    classifyArtifactPath("/home/user/.gemini/antigravity-cli/brain/s1/task.md"),
    "markdown",
  );
  assert.equal(
    classifyArtifactPath("/home/user/.gemini/antigravity-cli/brain/s1/walkthrough.md"),
    "walkthrough",
  );
  assert.equal(
    classifyArtifactPath("/home/user/.gemini/antigravity-cli/brain/s1/mockup.png"),
    "image",
  );
  assert.equal(classifyArtifactPath("/home/user/project/src/index.ts"), null);

  // Thin-client prompt blocks (with a tiny PNG attachment + workspace selection)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-img-"));
  try {
    const imgPath = path.join(tmpDir, "dot.png");
    fs.writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const blocks = buildThinClientPromptBlocks("hello agy", [
      { kind: "workspace", path: "src/app.ts", selection: "const x = 1;", startLine: 1, endLine: 1 },
      { kind: "upload", path: imgPath, name: "dot.png", mimeType: "image/png" },
    ]);
    assert.equal(blocks.some((b) => b.type === "image" && b.mimeType === "image/png"), true);
    const allText = blocks
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    assert.ok(allText.includes("hello agy"));
    assert.ok(allText.includes("src/app.ts"));
    assert.ok(allText.includes("const x = 1;"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AgyAcpRuntimeManager.probeNode: discovers live Gemini models, thinking levels, version warning & auth errors", async () => {
  const { spawner } = createMockAcpHarness((msg, srv) => {
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity", version: "1.5.12" },
        agentCapabilities: {
          sessionCapabilities: { list: {}, resume: {}, close: {} },
        },
      });
    } else if (msg.method === "session/new") {
      srv.sendResponse(msg.id, {
        sessionId: "acp-probe-1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "gemini-3.1-pro",
            options: [
              { value: "gemini-3.1-pro", name: "Gemini 3.1 Pro", description: "Best reasoning" },
              { value: "gemini-3-flash", name: "Gemini 3 Flash" },
            ],
          },
          {
            id: "thought_level",
            name: "Thinking Level",
            category: "thought_level",
            currentValue: "medium",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            currentValue: "default",
            options: [
              { value: "default", name: "Default" },
              { value: "plan", name: "Plan" },
            ],
          },
        ],
      });
    } else if (msg.method === "session/close") {
      srv.sendResponse(msg.id, {});
    }
  });

  // 1) Supported version >= 1.5.10
  const mgr = new AgyAcpRuntimeManager({
    spawner,
    isNodeOnline: async () => ({ online: true, platform: "linux" }),
    resolveNodeAbsCwd: async () => "/home/dev/project",
    execVersionCheck: async () => ({ installed: true, version: "1.5.12", binaryPath: "/usr/local/bin/agy" }),
  });

  try {
    const status = await mgr.probeNode("node-a", true);
    assert.equal(status.online, true);
    assert.equal(status.installed, true);
    assert.equal(status.version, "1.5.12");
    assert.equal(status.versionSupported, true);
    assert.equal(status.versionWarning, undefined);
    assert.equal(status.authenticated, true);
    assert.equal(status.supportsListSessions, true);
    assert.deepEqual(
      status.models.map((m) => m.id),
      ["gemini-3.1-pro", "gemini-3-flash"],
    );
    assert.deepEqual(
      status.thinkingLevels.map((t) => t.value),
      ["low", "medium", "high"],
    );
    assert.equal(status.defaultModel, "gemini-3.1-pro");
    assert.equal(status.defaultThinkingLevel, "medium");
  } finally {
    await mgr.shutdownAll();
  }

  // 2) Old version < 1.5.10 emits warning + unauthenticated (-32000)
  const authHarness = createMockAcpHarness((msg, srv) => {
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, { protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === "session/new") {
      srv.sendError(msg.id, -32000, "Authentication required: run agy to sign in");
    }
  });

  const mgrOld = new AgyAcpRuntimeManager({
    spawner: authHarness.spawner,
    isNodeOnline: async () => ({ online: true, platform: "darwin" }),
    resolveNodeAbsCwd: async () => "/Users/dev/project",
    execVersionCheck: async () => ({ installed: true, version: "1.5.4", binaryPath: "agy" }),
  });

  try {
    const status = await mgrOld.probeNode("node-old", true);
    assert.equal(status.installed, true);
    assert.equal(status.versionSupported, false);
    assert.ok(status.versionWarning?.includes("1.5.10"));
    assert.equal(status.authenticated, false);
    assert.ok(status.authHint?.includes("agy"));
    assert.ok(status.error?.toLowerCase().includes("authentication"));
  } finally {
    await mgrOld.shutdownAll();
  }
});

test("AgyAcpRuntimeManager.runTurn: Strict Thin Client boundaries, interactive permission & elicitation, warm pool, bg tasks/subagents/artifacts, autonomous wakeup, and session/resume", async () => {
  let permReply = null;
  let elicitReply = null;
  const configCalls = [];
  const initPayloads = [];
  const newSessionPayloads = [];
  const resumeSessionPayloads = [];
  const closeSessionPayloads = [];
  let activeSrv = null;

  const { spawner, spawns } = createMockAcpHarness(async (msg, srv) => {
    activeSrv = srv;
    if (msg.method === "initialize") {
      initPayloads.push(msg.params);
      srv.sendResponse(msg.id, {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: { resume: {}, close: {}, list: {} },
        },
      });
      return;
    }

    if (msg.method === "session/new") {
      newSessionPayloads.push(msg.params);
      srv.sendResponse(msg.id, {
        sessionId: "acp-sess-42",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "gemini-3.1-pro",
            options: [
              { value: "gemini-3.1-pro", name: "Gemini 3.1 Pro" },
              { value: "gemini-3-flash", name: "Gemini 3 Flash" },
            ],
          },
          {
            id: "thought_level",
            name: "Thinking Level",
            category: "thought_level",
            currentValue: "medium",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            currentValue: "default",
            options: [
              { value: "default", name: "Default" },
              { value: "auto_edit", name: "Accept Edits" },
              { value: "yolo", name: "YOLO" },
            ],
          },
        ],
      });
      return;
    }

    if (msg.method === "session/resume") {
      resumeSessionPayloads.push(msg.params);
      srv.sendResponse(msg.id, {
        sessionId: msg.params.sessionId,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "gemini-3-flash",
            options: [{ value: "gemini-3-flash", name: "Gemini 3 Flash" }],
          },
        ],
      });
      return;
    }

    if (msg.method === "session/set_config_option") {
      configCalls.push(msg.params);
      srv.sendResponse(msg.id, { configOptions: [] });
      return;
    }

    if (msg.method === "session/close") {
      closeSessionPayloads.push(msg.params);
      srv.sendResponse(msg.id, {});
      return;
    }

    // Responses from client to server-initiated requests (permission & elicitation)
    if (msg.id === "perm-rpc-1" && msg.result) {
      permReply = msg.result;
      return;
    }
    if (msg.id === "elicit-rpc-1" && msg.result) {
      elicitReply = msg.result;
      return;
    }

    if (msg.method === "session/prompt") {
      const promptText = msg.params?.prompt?.[0]?.text ?? "";

      if (promptText.includes("TURN_ONE")) {
        // Native slash commands + title update
        srv.sendNotification("session/update", {
          sessionId: "acp-sess-42",
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [
              { name: "plan", description: "Create a plan" },
              { name: "swarm", description: "Launch subagents" },
            ],
          },
        });
        srv.sendNotification("session/update", {
          sessionId: "acp-sess-42",
          update: {
            sessionUpdate: "session_info_update",
            title: "Antigravity Native Title",
          },
        });

        // Reasoning + interactive permission request
        srv.sendNotification("session/update", {
          sessionId: "acp-sess-42",
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Planning background test..." },
          },
        });

        srv.sendRequest("perm-rpc-1", "session/request_permission", {
          sessionId: "acp-sess-42",
          toolCall: {
            toolCallId: "tc-run-1",
            title: "run_command",
            rawInput: { CommandLine: "npm run dev" },
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
        });

        await waitUntil(() => permReply !== null);

        // Elicitation form request
        srv.sendRequest("elicit-rpc-1", "elicitation/create", {
          sessionId: "acp-sess-42",
          message: "Pick target environment",
          requestedSchema: {
            type: "object",
            required: ["env"],
            properties: {
              env: { type: "string", enum: ["staging", "prod"], description: "Deploy target" },
            },
          },
        });

        await waitUntil(() => elicitReply !== null);

        // Native background task tool call
        srv.sendNotification("session/update", {
          sessionId: "acp-sess-42",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-run-1",
            title: "run_command",
            kind: "execute",
            status: "in_progress",
            rawInput: { CommandLine: "npm run dev", IsDaemon: true },
          },
        });
        srv.sendNotification("session/update", {
          sessionId: "acp-sess-42",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-run-1",
            status: "completed",
            rawOutput: { taskId: "bg-task-99", text: "Started background task bg-task-99" },
          },
        });

        // Native subagent call (still running across turn boundary)
        srv.sendNotification("session/update", {
          sessionId: "acp-sess-42",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-sub-1",
            title: "invoke_subagent",
            status: "in_progress",
            rawInput: { Role: "Codebase Researcher", TypeName: "research", Prompt: "Scan routes" },
          },
        });

        // Native artifact write
        srv.sendNotification("session/update", {
          sessionId: "acp-sess-42",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-art-1",
            title: "write_to_file",
            status: "completed",
            rawInput: {
              TargetFile: "/home/dev/.gemini/antigravity-cli/brain/s42/implementation_plan.md",
            },
            rawOutput: "Wrote artifact",
          },
        });

        // Assistant text + usage
        srv.sendNotification("session/update", {
          sessionId: "acp-sess-42",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Started background dev server and researcher subagent." },
          },
        });
        srv.sendNotification("session/update", {
          sessionId: "acp-sess-42",
          update: {
            sessionUpdate: "usage_update",
            used: 1200,
            size: 1_000_000,
          },
        });

        srv.sendResponse(msg.id, {
          stopReason: "end_turn",
          usage: {
            inputTokens: 900,
            outputTokens: 300,
            cachedReadTokens: 1200,
            cachedWriteTokens: 50,
            totalTokens: 2450,
          },
        });
        return;
      }

      // Turn 2 or resumed turn
      srv.sendNotification("session/update", {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Echo: ${promptText}` },
        },
      });
      srv.sendResponse(msg.id, { stopReason: "end_turn" });
    }
  });

  const runtimeUpdates = [];
  const titles = [];
  const autonomousEvents = [];
  let autonomousSettledCount = 0;

  const mgr = new AgyAcpRuntimeManager({
    spawner,
    isNodeOnline: async () => ({ online: true, platform: "linux" }),
    resolveNodeAbsCwd: async () => "/home/dev/project",
    callbacks: {
      onRuntimeUpdated: (sid, st) => runtimeUpdates.push({ sid, st }),
      onSessionTitleUpdated: (sid, title) => titles.push({ sid, title }),
      onAutonomousEvent: (sid, ev) => autonomousEvents.push({ sid, ev }),
      onAutonomousSettled: () => {
        autonomousSettledCount += 1;
      },
    },
  });

  try {
    const turn1Events = [];
    const ac = new AbortController();

    // 1) Interactive permission mode (acceptEdits) keeps warm slot across Turn 1 -> Turn 2
    const turn1Promise = mgr.runTurn({
      sessionId: "studio-s1",
      turnId: "turn-1",
      nodeId: "node-pc",
      projectPath: "my-repo",
      prompt: "TURN_ONE",
      model: "gemini-3-flash",
      thinkingLevel: "high",
      permissionMode: "acceptEdits",
      emit: (ev) => {
        turn1Events.push(ev);
        if (ev.type === "permission_request") {
          setTimeout(() => {
            mgr.resolvePermission("studio-s1", ev.requestId, "allow_once", true);
          }, 15);
        }
        if (ev.type === "elicitation_request") {
          setTimeout(() => {
            mgr.resolveElicitation("studio-s1", ev.elicitation.requestId, "accept", {
              env: "staging",
            });
          }, 15);
        }
      },
      signal: ac.signal,
    });

    const result1 = await turn1Promise;

    // 1. Strict Thin Client invariants
    assert.equal(initPayloads.length, 1);
    assert.deepEqual(initPayloads[0].clientCapabilities, {});
    assert.equal(newSessionPayloads.length, 1);
    assert.deepEqual(newSessionPayloads[0].mcpServers, []);
    assert.equal(newSessionPayloads[0].cwd, "/home/dev/project");
    assert.equal("systemPrompt" in newSessionPayloads[0], false);

    // Config options applied: model, thinkingLevel, and mode MUST NOT be "yolo"
    assert.equal(
      configCalls.some((c) => c.configId === "model" && c.value === "gemini-3-flash"),
      true,
    );
    assert.equal(
      configCalls.some((c) => c.configId === "thought_level" && c.value === "high"),
      true,
    );
    assert.equal(
      configCalls.some((c) => c.configId === "mode" && c.value === "yolo"),
      false,
    );

    // 2. Interactive permission & elicitation round-trip
    assert.deepEqual(permReply, { outcome: { outcome: "selected", optionId: "allow_once" } });
    assert.deepEqual(elicitReply, { action: "accept", content: { env: "staging" } });
    assert.equal(
      turn1Events.some((e) => e.type === "permission_resolved" && e.decision === "allowed"),
      true,
    );
    assert.equal(
      turn1Events.some((e) => e.type === "elicitation_resolved" && e.status === "accepted"),
      true,
    );

    // 3. Result, usage, title, and warm state (bg tasks, subagents, artifacts)
    assert.equal(result1.externalSessionId, "acp-sess-42");
    const usageEvents = turn1Events.filter((e) => e.type === "usage");
    assert.equal(usageEvents.length, 2);
    assert.equal(usageEvents[0].usage.contextUsedTokens, 1200);
    assert.equal(usageEvents[0].usage.contextWindowTokens, 1_000_000);
    const finalUsageEvent = usageEvents[1];
    assert.equal(finalUsageEvent.usage.inputTokens, 2150);
    assert.equal(finalUsageEvent.usage.cachedTokens, 1200);
    assert.equal(finalUsageEvent.usage.cacheWriteTokens, 50);
    assert.equal(finalUsageEvent.usage.outputTokens, 300);
    assert.equal(finalUsageEvent.usage.contextUsedTokens, 1200);
    assert.equal(finalUsageEvent.usage.contextWindowTokens, 1_000_000);
    assert.equal(titles[0]?.title, "Antigravity Native Title");

    const rt = mgr.getRuntimeState("studio-s1");
    assert.ok(rt);
    assert.equal(rt.connected, true);
    assert.equal(rt.availableCommands.length, 2);
    assert.equal(rt.tasks.some((t) => t.id === "bg-task-99" && t.status === "running"), true);
    assert.equal(
      rt.subagents.some((s) => s.role === "Codebase Researcher" && s.status === "running"),
      true,
    );
    assert.equal(
      rt.artifacts.some((a) => a.name === "implementation_plan.md" && a.kind === "plan"),
      true,
    );
    assert.equal(mgr.hasActiveBackgroundWork("studio-s1"), true);

    // 4. Reactive post-turn autonomous wakeup (bg task / subagent completion)
    activeSrv.sendNotification("session/update", {
      sessionId: "acp-sess-42",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-sub-1",
        status: "completed",
        rawOutput: "Found 12 routes",
      },
    });
    activeSrv.sendNotification("session/update", {
      sessionId: "acp-sess-42",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Subagent finished scanning routes." },
      },
    });

    await waitUntil(() => autonomousEvents.some((e) => e.ev.type === "text_delta"));
    assert.equal(
      autonomousEvents.some(
        (e) =>
          e.ev.type === "text_delta" && e.ev.delta.includes("Subagent finished scanning routes"),
      ),
      true,
    );

    // 5. Turn 2 reuses the exact same warm process (spawns.length stays 1, no extra session/new)
    const turn2Events = [];
    const result2 = await mgr.runTurn({
      sessionId: "studio-s1",
      turnId: "turn-2",
      nodeId: "node-pc",
      projectPath: "my-repo",
      prompt: "TURN_TWO",
      model: "gemini-3-flash",
      permissionMode: "default",
      externalSessionId: "acp-sess-42",
      emit: (ev) => turn2Events.push(ev),
      signal: new AbortController().signal,
    });
    assert.equal(spawns.length, 1);
    assert.equal(newSessionPayloads.length, 1);
    assert.equal(result2.externalSessionId, "acp-sess-42");
    assert.equal(
      turn2Events.some((e) => e.type === "text_delta" && e.delta.includes("TURN_TWO")),
      true,
    );

    // 6. closeSession sends session/close; next turn spawns fresh and uses session/resume
    await mgr.closeSession("studio-s1");
    assert.equal(closeSessionPayloads.length, 1);
    assert.equal(mgr.getRuntimeState("studio-s1"), null);

    await mgr.runTurn({
      sessionId: "studio-s1",
      turnId: "turn-3",
      nodeId: "node-pc",
      projectPath: "my-repo",
      prompt: "TURN_THREE_RESUMED",
      model: "gemini-3-flash",
      permissionMode: "default",
      externalSessionId: "acp-sess-42",
      emit: () => {},
      signal: new AbortController().signal,
    });
    assert.equal(spawns.length, 2);
    assert.equal(resumeSessionPayloads.length, 1);
    assert.equal(resumeSessionPayloads[0].sessionId, "acp-sess-42");
    assert.deepEqual(resumeSessionPayloads[0].mcpServers, []);
    // Verify autonomous settle counter was touched (either via timer or Turn 2 start)
    assert.ok(autonomousSettledCount >= 1);
  } finally {
    await mgr.shutdownAll();
  }
});

test("AgentSessionManager + DB v16: agy-acp works without Alibaba API key, persists thinkingLevel, locks manual title, and enforces thin-client guards", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-mgr-"));
  const dbPath = path.join(tmpDir, "studio.db");
  const db = openStudioDatabase(dbPath);
  const repo = new StudioRepository(db);

  const { spawner } = createMockAcpHarness((msg, srv) => {
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, { protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === "session/new") {
      srv.sendResponse(msg.id, { sessionId: "acp-int-1", configOptions: [] });
    } else if (msg.method === "session/prompt") {
      srv.sendNotification("session/update", {
        sessionId: "acp-int-1",
        update: {
          sessionUpdate: "session_info_update",
          title: "Native ACP Title",
        },
      });
      srv.sendNotification("session/update", {
        sessionId: "acp-int-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Hello from Antigravity ACP!" },
        },
      });
      srv.sendResponse(msg.id, { stopReason: "end_turn" });
    } else if (msg.method === "session/close") {
      srv.sendResponse(msg.id, {});
    }
  });

  const agyManager = new AgyAcpRuntimeManager({
    spawner,
    isNodeOnline: async () => ({ online: true, platform: "linux" }),
    resolveNodeAbsCwd: async () => "/home/dev/app",
  });

  const registry = new AdapterRegistry({
    maxConcurrentAgents: 4,
    opencode: { serverUrl: "" },
    acp: { command: "" },
  });
  const manager = new AgentSessionManager(
    registry,
    repo,
    undefined,
    undefined,
    // Deliberately omit Alibaba API key — agy-acp MUST NOT require it
    () => ({
      apiKey: "",
      globalSystemPrompt: "DO NOT INJECT THIS INTO AGY",
    }),
  );
  manager.setTaskServices({ agyManager });

  try {
    // Verify DB schema >= v17
    const ver = db.prepare("PRAGMA user_version").get().user_version;
    assert.ok(ver >= 17, `Expected schema version >= 17, got ${ver}`);

    const session = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: "",
      isScratch: true,
      title: "New Chat",
      nodeId: "node-pc",
      adapterId: "agy-acp",
      model: "gemini-3.1-pro",
      thinkingLevel: "high",
      permissionMode: "default",
    });
    assert.equal(session.adapterId, "agy-acp");
    assert.equal(session.thinkingLevel, "high");

    const receivedEvents = [];
    const unsubscribe = manager.subscribe((ev) => {
      if ("sessionId" in ev && ev.sessionId === session.id) {
        receivedEvents.push(ev);
      }
    });

    await manager.runTurn({
      sessionId: session.id,
      prompt: "Say hello",
      adapterId: "agy-acp",
      model: "gemini-3.1-pro",
      thinkingLevel: "high",
      permissionMode: "default",
      apiKey: "",
    });
    unsubscribe();

    const detail = repo.getSessionWithTurns(session.id);
    assert.ok(detail);
    assert.equal(detail.turns.length, 1);
    const completedTurn = detail.turns[0];
    assert.equal(completedTurn.status, "completed");
    assert.equal(completedTurn.adapterId, "agy-acp");
    assert.equal(completedTurn.thinkingLevel, "high");
    assert.equal(completedTurn.text, "Hello from Antigravity ACP!");
    assert.equal(detail.externalSessionId, "acp-int-1");
    assert.equal(detail.title, "Native ACP Title");
    assert.equal(detail.titleLocked, false);

    // Explicit user rename locks the title so subsequent session_info_update cannot overwrite it
    const renamed = repo.updateSession(session.id, {
      title: "My Custom Renamed Title",
      titleLocked: true,
    });
    assert.equal(renamed?.title, "My Custom Renamed Title");
    assert.equal(renamed?.titleLocked, true);

    await manager.runTurn({
      sessionId: session.id,
      prompt: "Follow up after rename",
      adapterId: "agy-acp",
      model: "gemini-3.1-pro",
      thinkingLevel: "high",
      permissionMode: "default",
      apiKey: "",
    });
    const afterRenameTurn = repo.getSession(session.id);
    assert.equal(afterRenameTurn?.title, "My Custom Renamed Title");
    assert.equal(afterRenameTurn?.titleLocked, true);

    // Guard 1: Hub compaction is blocked for agy-acp
    await assert.rejects(
      () => manager.compactSession({ sessionId: session.id, apiKey: "dummy" }),
      (err) => err instanceof SessionCompactionError,
    );

    // Guard 2: Hub revert/replay is blocked for agy-acp
    await assert.rejects(
      () => manager.revertToTurn(session.id, completedTurn.id),
      /Antigravity|agy-acp|revert/i,
    );

    // Cross-provider switch from agy-acp -> codex is allowed via transcript handover
    // (must NOT emit ENGINE_SWITCH_BLOCKED and must create a new turn).
    const switchEvents = [];
    const unsubSwitch = manager.subscribe((ev) => switchEvents.push(ev));
    await manager.runTurn({
      sessionId: session.id,
      prompt: "Switch to codex",
      adapterId: "codex",
      model: "glm-5.3",
      permissionMode: "acceptEdits",
      apiKey: "dummy-key",
    });
    unsubSwitch();
    assert.equal(
      switchEvents.some((e) => e.type === "error" && e.code === "ENGINE_SWITCH_BLOCKED"),
      false,
    );
    assert.equal(repo.getSessionWithTurns(session.id)?.turns.length, 3);
    assert.equal(repo.getSession(session.id)?.adapterId, "codex");

    assert.equal(
      receivedEvents.some((e) => e.type === "turn_done" && e.status === "completed"),
      true,
    );
  } finally {
    await manager.abortAllAndShutdown();
    closeStudioDatabase(db);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("helpers: per-model thinking levels, usage quota parsing, tool normalization, and all 5 permission modes", () => {
  const modeOpt = normalizeConfigOptions([
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept edits" },
        { value: "auto", name: "Auto" },
        { value: "plan", name: "Plan" },
      ],
    },
  ])[0];
  assert.equal(pickAcpModeValue("plan", modeOpt), "plan");
  assert.equal(pickAcpModeValue("default", modeOpt), "default");
  assert.equal(pickAcpModeValue("acceptEdits", modeOpt), "accept-edits");
  assert.equal(pickAcpModeValue("auto", modeOpt), "auto");
  assert.equal(pickAcpModeValue("bypassPermissions", modeOpt), "auto");

  const perModel = derivePerModelThinkingLevels(
    [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
    ],
    [
      { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
      { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
      { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
      { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
      { modelId: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
      { modelId: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
      { modelId: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
      { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
      { modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium)" },
    ],
    "gemini-4-neon",
    {
      id: "thought_level",
      name: "Thinking Level",
      category: "thought_level",
      type: "select",
      currentValue: "high",
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra" },
      ],
    },
  );
  assert.deepEqual(
    perModel.get("gemini-4-neon")?.thinkingLevels.map((t) => t.value),
    ["low", "medium", "high", "xhigh"],
  );
  assert.deepEqual(
    perModel.get("gemini-4-carbon")?.thinkingLevels.map((t) => t.value),
    ["low", "medium", "high"],
  );
  assert.deepEqual(perModel.get("gemini-pro-orchestrator-neon")?.thinkingLevels, []);
  assert.deepEqual(perModel.get("gpt-oss-120b-medium")?.thinkingLevels, []);

  const usageRaw = `\x1b[?25l⠋ Loading...\n${JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        description: "Quota summary",
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.95,
                reset_time: "2026-11-30T11:41:30Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                disabled: true,
                remaining_fraction: 0,
              },
            ],
          },
        ],
      },
    },
  })}`;
  const parsedQuota = parseAgyUsageOutput(`${usageRaw}\n__STUDIO_EMAIL__=khoivnguyen2002@gmail.com\n`);
  assert.equal(parsedQuota.ok, true);
  assert.equal(parsedQuota.accountEmail, "khoivnguyen2002@gmail.com");
  assert.equal(parsedQuota.groups.length, 2);
  assert.equal(parsedQuota.groups[0].buckets[0].remainingFraction, 0.95);
  assert.equal(parsedQuota.groups[1].buckets[0].disabled, true);
  assert.equal(parseAgyUsageOutput("not json").ok, false);

  assert.equal(extractAgyAccountEmail("__STUDIO_EMAIL__=khoivnguyen2002@gmail.com"), "khoivnguyen2002@gmail.com");
  assert.equal(
    extractAgyAccountEmail(
      "I1130 14:27:10.642440 1 server_oauth.go:221] applyAuthResult: email=khoivnguyen2002@gmail.com, authMethod=consumer, quotaProject=",
    ),
    "khoivnguyen2002@gmail.com",
  );
  assert.equal(extractAgyAccountEmail(""), undefined);
  assert.equal(extractAgyAccountEmail("applyAuthResult: email=not-an-email, authMethod=consumer"), undefined);

  assert.equal(
    resolveAcpToolName({
      kind: "execute",
      title: "/Users/admin/.local/bin/agy --help",
      rawInput: { CommandLine: "/Users/admin/.local/bin/agy --help", toolSummary: "Run agy --help" },
    }),
    "run_command",
  );
  assert.equal(
    resolveAcpToolName({
      kind: "read",
      title: "File .gemini/settings.json",
      rawInput: { Path: "/Users/admin/.gemini/settings.json" },
    }),
    "read_file",
  );
  assert.deepEqual(
    formatAcpPermissionSummary({
      title: "which agy; agy --help",
      rawInput: { CommandLine: "which agy; agy --help", toolSummary: "Check agy CLI help" },
    }),
    { toolName: "Check agy CLI help", summary: "which agy; agy --help" },
  );
});

test("AgyAcpRuntimeManager: per-model probe + tier, quota caching/invalidation, PATH propagation, and Turbo respawn", async () => {
  let quotaCalls = 0;
  let permReplies = [];
  const { spawner, spawns } = createMockAcpHarness(async (msg, srv) => {
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
      });
    } else if (msg.method === "session/new") {
      srv.sendResponse(msg.id, {
        sessionId: "acp-turbo-1",
        models: {
          availableModels: [
            { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
            { modelId: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
            { modelId: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          ],
        },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "gemini-4-neon",
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
            ],
          },
          {
            id: "thought_level",
            name: "Thinking Level",
            category: "thought_level",
            currentValue: "high",
            options: [
              { value: "high", name: "High" },
              { value: "xhigh", name: "Extra" },
            ],
          },
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            currentValue: "default",
            options: [
              { value: "default", name: "Default" },
              { value: "auto", name: "Auto" },
            ],
          },
        ],
        _meta: { antigravity: { tier: { id: "g1-ultra-tier", name: "Google AI Ultra" } } },
      });
    } else if (msg.method === "session/resume") {
      srv.sendResponse(msg.id, { sessionId: msg.params.sessionId, configOptions: [] });
    } else if (msg.method === "session/set_config_option") {
      srv.sendResponse(msg.id, { configOptions: [] });
    } else if (msg.method === "session/close") {
      srv.sendResponse(msg.id, {});
    } else if (msg.id && String(msg.id).startsWith("perm-") && msg.result) {
      permReplies.push(msg.result);
    } else if (msg.method === "session/prompt") {
      const text = msg.params?.prompt?.[0]?.text ?? "";
      if (text.includes("TURBO_AUTO_ALLOW")) {
        srv.sendRequest("perm-turbo-1", "session/request_permission", {
          sessionId: msg.params.sessionId,
          toolCall: {
            toolCallId: "tc-p-1",
            title: "ls",
            rawInput: { CommandLine: "ls -la", toolSummary: "List files" },
          },
          options: [
            { optionId: "allow_once", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        await waitUntil(() => permReplies.length > 0);
      }
      srv.sendNotification("session/update", {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-norm-1",
          kind: "execute",
          title: "echo ok",
          rawInput: { CommandLine: "echo ok", toolSummary: "Print ok" },
        },
      });
      srv.sendNotification("session/update", {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-norm-1",
          status: "completed",
          rawOutput: "ok",
        },
      });
      srv.sendResponse(msg.id, { stopReason: "end_turn" });
    }
  });

  const mgr = new AgyAcpRuntimeManager({
    spawner,
    isNodeOnline: async () => ({ online: true, platform: "darwin" }),
    resolveNodeAbsCwd: async () => "/Users/dev/project",
    execVersionCheck: async () => ({ installed: true, version: "1.5.20", binaryPath: "/Users/dev/.local/bin/agy" }),
    execQuotaCheck: async () => {
      quotaCalls += 1;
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
                  buckets: [{ id: "gemini-5h", name: "5h", window: "5h", remaining_fraction: 0.8 }],
                },
              ],
            },
          },
        })}\n__STUDIO_EMAIL__=dev@example.com\n`,
      };
    },
  });

  try {
    const status = await mgr.probeNode("node-mac", true);
    assert.equal(status.tier?.name, "Google AI Ultra");
    assert.deepEqual(
      status.models.find((m) => m.id === "gemini-4-neon")?.thinkingLevels?.map((t) => t.value),
      ["high", "xhigh"],
    );
    assert.deepEqual(
      status.models.find((m) => m.id === "gemini-pro-orchestrator-neon")?.thinkingLevels,
      [],
    );

    const q1 = await mgr.getNodeQuota("node-mac", false);
    const q2 = await mgr.getNodeQuota("node-mac", false);
    assert.equal(q1.available, true);
    assert.equal(q1.accountEmail, "dev@example.com");
    assert.equal(q1.tier?.name, "Google AI Ultra");
    assert.equal(quotaCalls, 1); // cached
    assert.equal(q2.groups[0].buckets[0].remainingFraction, 0.8);
    const cachedProbeStatus = await mgr.probeNode("node-mac", false);
    assert.equal(cachedProbeStatus.accountEmail, "dev@example.com");

    // Non-Turbo turn -> spawns ["acp"]
    const ev1 = [];
    await mgr.runTurn({
      sessionId: "s-turbo",
      turnId: "t1",
      nodeId: "node-mac",
      projectPath: "",
      prompt: "NORMAL",
      model: "gemini-4-neon",
      thinkingLevel: "high",
      permissionMode: "default",
      emit: (ev) => ev1.push(ev),
      signal: new AbortController().signal,
    });
    assert.deepEqual(spawns[1].opts.args, ["acp"]);
    assert.equal(ev1.some((e) => e.type === "tool_call" && e.toolName === "run_command"), true);

    // runTurn invalidates quota cache -> next getNodeQuota hits execQuotaCheck again
    await mgr.getNodeQuota("node-mac", false);
    assert.equal(quotaCalls, 2);

    // Switch to Turbo -> respawns with ["--dangerously-skip-permissions"], resumes session, auto-allows permission
    const ev2 = [];
    await mgr.runTurn({
      sessionId: "s-turbo",
      turnId: "t2",
      nodeId: "node-mac",
      projectPath: "",
      prompt: "TURBO_AUTO_ALLOW",
      model: "gemini-4-neon",
      thinkingLevel: "high",
      permissionMode: "bypassPermissions",
      externalSessionId: "acp-turbo-1",
      emit: (ev) => ev2.push(ev),
      signal: new AbortController().signal,
    });
    assert.equal(spawns.length, 3);
    assert.deepEqual(spawns[2].opts.args, ["acp", "--dangerously-skip-permissions"]);
    assert.equal(spawns[2].received.some((m) => m.method === "session/resume"), true);
    assert.deepEqual(permReplies[0], { outcome: { outcome: "selected", optionId: "allow_once" } });
    assert.equal(
      ev2.some((e) => e.type === "permission_request" && e.decision === "auto_allowed"),
      true,
    );

    const freshProbeStatus = await mgr.probeNode("node-mac", true);
    assert.equal(freshProbeStatus.accountEmail, "dev@example.com");
  } finally {
    await mgr.shutdownAll();
  }
});

test("AgyAcpRuntimeManager: persists status, quota, and accountEmail to disk across restarts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-agy-cache-"));
  const cacheFilePath = path.join(tmpDir, "agy-cache.json");
  let quotaCalls = 0;

  const createMgr = (opts = {}) => {
    const { spawner, spawns } = createMockAcpHarness(async (msg, srv) => {
      if (msg.method === "initialize") {
        srv.sendResponse(msg.id, {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } },
        });
      } else if (msg.method === "session/new") {
        srv.sendResponse(msg.id, {
          sessionId: "acp-cache-1",
          models: {
            availableModels: [{ modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }],
          },
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
            },
          ],
          _meta: { antigravity: { tier: { name: "Google AI Ultra", id: "g1-ultra-tier" } } },
        });
      } else if (msg.method === "session/close") {
        srv.sendResponse(msg.id, {});
      }
    });

    const mgr = new AgyAcpRuntimeManager({
      cacheFilePath,
      spawner: opts.forbidSpawns
        ? async () => {
            throw new Error("Unexpected ACP spawn while disk cache should be warm");
          }
        : spawner,
      isNodeOnline: async () => ({ online: true, platform: "darwin" }),
      resolveNodeAbsCwd: async () => "/Users/dev/project",
      execVersionCheck: async () => ({
        installed: true,
        version: "1.5.20",
        binaryPath: "/Users/dev/.local/bin/agy",
      }),
      execQuotaCheck: async () => {
        quotaCalls += 1;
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
                        id: "gemini-5h",
                        name: "5h",
                        window: "5h",
                        remaining_fraction: quotaCalls === 1 ? 0.85 : 0.75,
                      },
                    ],
                  },
                ],
              },
            },
          })}\n__STUDIO_EMAIL__=cached@example.com\n`,
        };
      },
    });
    return { mgr, spawns };
  };

  try {
    const first = createMgr();
    try {
      const s1 = await first.mgr.probeNode("node-cache", true);
      assert.equal(s1.tier?.name, "Google AI Ultra");
      assert.equal(first.spawns.length, 1);

      const q1 = await first.mgr.getNodeQuota("node-cache", true);
      assert.equal(q1.available, true);
      assert.equal(q1.accountEmail, "cached@example.com");
      assert.equal(q1.groups[0].buckets[0].remainingFraction, 0.85);
      assert.equal(quotaCalls, 1);
    } finally {
      await first.mgr.shutdownAll();
    }

    assert.equal(fs.existsSync(cacheFilePath), true);

    const restarted = createMgr({ forbidSpawns: true });
    try {
      const s2 = await restarted.mgr.probeNode("node-cache", false);
      assert.equal(s2.installed, true);
      assert.equal(s2.authenticated, true);
      assert.equal(s2.accountEmail, "cached@example.com");
      assert.equal(s2.tier?.name, "Google AI Ultra");
      assert.equal(restarted.spawns.length, 0);

      const q2 = await restarted.mgr.getNodeQuota("node-cache", false);
      assert.equal(q2.available, true);
      assert.equal(q2.accountEmail, "cached@example.com");
      assert.equal(q2.groups[0].buckets[0].remainingFraction, 0.85);
      assert.equal(quotaCalls, 1);

      const q3 = await restarted.mgr.getNodeQuota("node-cache", true);
      assert.equal(quotaCalls, 2);
      assert.equal(q3.groups[0].buckets[0].remainingFraction, 0.75);
    } finally {
      await restarted.mgr.shutdownAll();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AgyAcpRuntimeManager: account switch recycles idle slots, drops stale probe cache, and emits disconnected runtime", async () => {
  let activeAccount = "old"; // "old" = 1 model / Free tier; "new" = 2 models / Ultra tier
  const runtimeUpdates = [];
  const resumeCalls = [];
  let seq = 0;

  const { spawner, spawns } = createMockAcpHarness(async (msg, srv) => {
    const accountAtSpawn = activeAccount;
    const modelsPayload =
      accountAtSpawn === "old"
        ? {
            availableModels: [{ modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" }],
            options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
            defaultModel: "gemini-4-hydrogen",
            tier: { id: "free-tier", name: "Google AI Free" },
          }
        : {
            availableModels: [
              { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
              { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
            ],
            options: [
              { value: "gemini-4-neon", name: "Gemini 4 Neon" },
              { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
            ],
            defaultModel: "gemini-4-neon",
            tier: { id: "g1-ultra-tier", name: "Google AI Ultra" },
          };

    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
      });
    } else if (msg.method === "session/new") {
      seq += 1;
      srv.sendResponse(msg.id, {
        sessionId: `acp-acct-${seq}`,
        models: { availableModels: modelsPayload.availableModels },
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: modelsPayload.defaultModel,
            options: modelsPayload.options,
          },
        ],
        _meta: { antigravity: { tier: modelsPayload.tier } },
      });
    } else if (msg.method === "session/resume") {
      resumeCalls.push({ sessionId: msg.params.sessionId, accountAtSpawn });
      srv.sendResponse(msg.id, {
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: modelsPayload.defaultModel,
            options: modelsPayload.options,
          },
        ],
      });
    } else if (msg.method === "session/set_config_option") {
      srv.sendResponse(msg.id, {});
    } else if (msg.method === "session/prompt") {
      srv.sendNotification("session/update", {
        sessionId: msg.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `reply-from-${accountAtSpawn}` },
        },
      });
      srv.sendResponse(msg.id, { stopReason: "end_turn" });
    } else if (msg.method === "session/close") {
      srv.sendResponse(msg.id, {});
    }
  });

  const mgr = new AgyAcpRuntimeManager({
    spawner,
    isNodeOnline: async () => ({ online: true, platform: "darwin" }),
    resolveNodeAbsCwd: async () => "/Users/dev/project",
    execVersionCheck: async () => ({
      installed: true,
      version: "1.5.21",
      binaryPath: "/Users/dev/.local/bin/agy",
    }),
    execQuotaCheck: async () => ({
      exitCode: 0,
      output: `${JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [{ id: "gemini-5h", name: "5h", window: "5h", remaining_fraction: activeAccount === "old" ? 0 : 0.86 }],
              },
            ],
          },
        },
      })}\n__STUDIO_EMAIL__=${activeAccount === "old" ? "old@example.com" : "new@example.com"}\n`,
    }),
    callbacks: {
      onRuntimeUpdated: (sessionId, state) => runtimeUpdates.push({ sessionId, state }),
    },
  });

  try {
    // 1. Warm probe + quota + 2 idle sessions on old account
    const sOld = await mgr.probeNode("node-sw", true);
    assert.deepEqual(sOld.models.map((m) => m.id), ["gemini-4-hydrogen"]);
    const qOld = await mgr.getNodeQuota("node-sw", false);
    assert.equal(qOld.accountEmail, "old@example.com");
    assert.equal(qOld.tier?.name, "Google AI Free");

    let ext1;
    await mgr.runTurn({
      sessionId: "sess-1",
      turnId: "t1",
      nodeId: "node-sw",
      projectPath: "",
      prompt: "hi 1",
      model: "gemini-4-hydrogen",
      permissionMode: "default",
      onExternalSessionId: (id) => {
        ext1 = id;
      },
      emit: () => {},
      signal: new AbortController().signal,
    });
    await mgr.runTurn({
      sessionId: "sess-2",
      turnId: "t2",
      nodeId: "node-sw",
      projectPath: "",
      prompt: "hi 2",
      model: "gemini-4-hydrogen",
      permissionMode: "default",
      emit: () => {},
      signal: new AbortController().signal,
    });
    assert.equal(mgr.getRuntimeState("sess-1")?.connected, true);
    assert.equal(mgr.getRuntimeState("sess-2")?.connected, true);

    // 2. External account switch -> non-forced quota fetch (cache invalidated after runTurn)
    activeAccount = "new";
    const qNew = await mgr.getNodeQuota("node-sw", false);
    assert.equal(qNew.accountEmail, "new@example.com");
    assert.equal(qNew.tier, undefined); // Must not leak old account's tier

    // Both old idle slots must be closed immediately & have emitted disconnected state with empty configOptions
    assert.equal(mgr.getRuntimeState("sess-1"), null);
    assert.equal(mgr.getRuntimeState("sess-2"), null);
    const lastSess1Update = [...runtimeUpdates].reverse().find((u) => u.sessionId === "sess-1");
    assert.equal(lastSess1Update?.state.connected, false);
    assert.deepEqual(lastSess1Update?.state.configOptions, []);

    // probeCache was invalidated on email change -> non-forced probe fetches new account's 2 models
    const sNew = await mgr.probeNode("node-sw", false);
    assert.equal(sNew.accountEmail, "new@example.com");
    assert.equal(sNew.tier?.name, "Google AI Ultra");
    assert.deepEqual(sNew.models.map((m) => m.id), ["gemini-4-neon", "gemini-4-hydrogen"]);

    // 3. Follow-up turn on sess-1 spawns fresh ACP process under new account via session/resume
    const deltas = [];
    await mgr.runTurn({
      sessionId: "sess-1",
      turnId: "t3",
      nodeId: "node-sw",
      projectPath: "",
      prompt: "continue",
      model: "gemini-4-neon",
      permissionMode: "default",
      externalSessionId: ext1,
      emit: (ev) => {
        if (ev.type === "text_delta") deltas.push(ev.delta);
      },
      signal: new AbortController().signal,
    });
    assert.equal(deltas.join(""), "reply-from-new");
    assert.equal(resumeCalls.length, 1);
    assert.equal(resumeCalls[0].sessionId, ext1);
    assert.equal(resumeCalls[0].accountAtSpawn, "new");
    assert.ok(spawns.length >= 5);
  } finally {
    await mgr.shutdownAll();
  }
});

test("AgyAcpRuntimeManager: quota warning banner recycles all idle slots on node and forced probe defers busy slot", async () => {
  let mode = "quota_hit";
  let releaseBusyTurn = null;
  const runtimeUpdates = [];
  let seq = 0;

  const { spawner, spawns } = createMockAcpHarness(async (msg, srv) => {
    const spawnMode = mode;
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, {
        protocolVersion: 1,
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
      });
    } else if (msg.method === "session/new") {
      seq += 1;
      srv.sendResponse(msg.id, {
        sessionId: `acp-q-${seq}`,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-hydrogen",
            options: [{ value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" }],
          },
        ],
      });
    } else if (msg.method === "session/resume") {
      srv.sendResponse(msg.id, {
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gemini-4-neon",
            options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
          },
        ],
      });
    } else if (msg.method === "session/set_config_option") {
      srv.sendResponse(msg.id, {});
    } else if (msg.method === "session/prompt") {
      const promptText = msg.params?.prompt?.[0]?.text ?? "";
      if (promptText === "HOLD_BUSY") {
        await new Promise((resolve) => {
          releaseBusyTurn = resolve;
        });
        srv.sendNotification("session/update", {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done-busy" } },
        });
        srv.sendResponse(msg.id, { stopReason: "end_turn" });
      } else if (promptText === "HIT_QUOTA" && spawnMode === "quota_hit") {
        // Split across 2 chunks to verify tail-buffer matching
        srv.sendNotification("session/update", {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ Individual " } },
        });
        srv.sendNotification("session/update", {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "quota reached. Resets in 2h39m27s.\n" },
          },
        });
        srv.sendResponse(msg.id, { stopReason: "end_turn" });
      } else {
        srv.sendNotification("session/update", {
          sessionId: msg.params.sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `ok-${spawnMode}` } },
        });
        srv.sendResponse(msg.id, { stopReason: "end_turn" });
      }
    } else if (msg.method === "session/close") {
      srv.sendResponse(msg.id, {});
    }
  });

  const mgr = new AgyAcpRuntimeManager({
    spawner,
    isNodeOnline: async () => ({ online: true, platform: "darwin" }),
    resolveNodeAbsCwd: async () => "/Users/dev/project",
    execVersionCheck: async () => ({
      installed: true,
      version: "1.5.21",
      binaryPath: "/Users/dev/.local/bin/agy",
    }),
    callbacks: {
      onRuntimeUpdated: (sessionId, state) => runtimeUpdates.push({ sessionId, state }),
    },
  });

  try {
    // 1. Spawn an idle background session s-other AND s-main on same node
    let mainExtId;
    await mgr.runTurn({
      sessionId: "s-other",
      turnId: "t-other-1",
      nodeId: "node-q",
      projectPath: "",
      prompt: "normal",
      model: "gemini-4-hydrogen",
      permissionMode: "default",
      emit: () => {},
      signal: new AbortController().signal,
    });
    const quotaEvents = [];
    await mgr.runTurn({
      sessionId: "s-main",
      turnId: "t-main-1",
      nodeId: "node-q",
      projectPath: "",
      prompt: "HIT_QUOTA",
      model: "gemini-4-hydrogen",
      permissionMode: "default",
      onExternalSessionId: (id) => {
        mainExtId = id;
      },
      emit: (ev) => {
        quotaEvents.push(ev);
      },
      signal: new AbortController().signal,
    });

    const quotaErr = quotaEvents.find((ev) => ev.type === "error");
    assert.ok(quotaErr, "quota warning banner must emit an error event so parent/UI see failure status");
    assert.equal(quotaErr.code, "QUOTA_EXHAUSTED");
    assert.match(quotaErr.message, /Individual quota reached\. Resets in 2h39m27s\./i);

    // Both s-main AND idle s-other must have been closed right after quota banner
    assert.equal(mgr.getRuntimeState("s-main"), null);
    assert.equal(mgr.getRuntimeState("s-other"), null);
    assert.equal(
      [...runtimeUpdates].reverse().find((u) => u.sessionId === "s-main")?.state.connected,
      false,
    );

    // 2. Without clicking Refresh, user switches account and retries s-main -> spawns fresh process
    mode = "switched";
    const retryDeltas = [];
    await mgr.runTurn({
      sessionId: "s-main",
      turnId: "t-main-2",
      nodeId: "node-q",
      projectPath: "",
      prompt: "tiếp đi",
      model: "gemini-4-neon",
      permissionMode: "default",
      externalSessionId: mainExtId,
      emit: (ev) => {
        if (ev.type === "text_delta") retryDeltas.push(ev.delta);
      },
      signal: new AbortController().signal,
    });
    assert.equal(retryDeltas.join(""), "ok-switched");

    // 3. Forced probeNode recycles idle s-main immediately, but defers busy s-busy until its turn completes
    const busyPromise = mgr.runTurn({
      sessionId: "s-busy",
      turnId: "t-busy-1",
      nodeId: "node-q",
      projectPath: "",
      prompt: "HOLD_BUSY",
      model: "gemini-4-neon",
      permissionMode: "default",
      emit: () => {},
      signal: new AbortController().signal,
    });
    await waitUntil(() => releaseBusyTurn !== null);
    assert.equal(mgr.getRuntimeState("s-main")?.connected, true);
    assert.equal(mgr.getRuntimeState("s-busy")?.connected, true);

    await mgr.probeNode("node-q", true);
    assert.equal(mgr.getRuntimeState("s-main"), null); // idle closed immediately
    assert.equal(mgr.getRuntimeState("s-busy")?.connected, true); // busy preserved while running

    releaseBusyTurn();
    await busyPromise;
    assert.equal(mgr.getRuntimeState("s-busy"), null); // recycled as soon as busy turn settled
    assert.ok(spawns.length >= 5);
  } finally {
    await mgr.shutdownAll();
  }
});

test("helpers: artifact extraction supports Path, excludes scratch/system_generated/other-session paths, and normalizes file:/// URLs", () => {
  const extId = "11d67ea5-5a16-4e2c-aae6-99b078acfbb0";

  assert.equal(
    normalizeArtifactPath(`file:///Users/admin/.gemini/antigravity-cli/brain/${extId}/report%20v1.md#L10-L20`),
    `/Users/admin/.gemini/antigravity-cli/brain/${extId}/report v1.md`,
  );
  assert.equal(
    normalizeArtifactPath(`///Users/admin/.gemini/antigravity-cli/brain/${extId}/report.md`),
    `/Users/admin/.gemini/antigravity-cli/brain/${extId}/report.md`,
  );

  // Exclusions must run BEFORE extension checks
  assert.equal(
    classifyArtifactPath(`/Users/admin/.gemini/antigravity-cli/brain/${extId}/.system_generated/notes.md`),
    null,
  );
  assert.equal(
    classifyArtifactPath(`/Users/admin/.gemini/antigravity-cli/brain/${extId}/scratch/prior/report_v1.md`),
    null,
  );
  assert.equal(
    classifyArtifactPath(`/Users/admin/.gemini/antigravity-cli/brain/${extId}/.user_uploaded/img.png`),
    null,
  );
  assert.equal(
    classifyArtifactPath(`/Users/admin/.gemini/antigravity-cli/brain/${extId}/report.md.metadata.json`),
    null,
  );
  assert.equal(
    classifyArtifactPath(`/Users/admin/.gemini/antigravity-cli/brain/${extId}/report.md.resolved.0`),
    null,
  );

  // Capital `Path` parameter from native write_file must be extracted
  assert.deepEqual(
    extractArtifactPathsFromTool(
      "write_file",
      { Path: `/Users/admin/.gemini/antigravity-cli/brain/${extId}/job_search_report_v3_cdp.md` },
      undefined,
      { externalSessionId: extId },
    ),
    [`/Users/admin/.gemini/antigravity-cli/brain/${extId}/job_search_report_v3_cdp.md`],
  );

  // read_file of scratch or another session's brain dir must be ignored
  assert.deepEqual(
    extractArtifactPathsFromTool(
      "read_file",
      { Path: `/Users/admin/.gemini/antigravity-cli/brain/${extId}/scratch/prior/report_v1.md` },
      undefined,
      { externalSessionId: extId },
    ),
    [],
  );
  assert.deepEqual(
    extractArtifactPathsFromTool(
      "read_file",
      { Path: `/home/khoinguyen/.gemini/antigravity-cli/brain/192ba3e1-fa7a-4975-a0a9-dc500b289c67/job_search_report_v2.md` },
      undefined,
      { externalSessionId: extId },
    ),
    [],
  );

  // Noisy text/output must scope brain paths to this session only and normalize ///
  const textHits = extractArtifactPathsFromText(
    [
      "///home/khoinguyen/.gemini/antigravity-cli/brain/192ba3e1-fa7a-4975-a0a9-dc500b289c67/job_search_report_v2.md",
      `Wrote /Users/admin/.gemini/antigravity-cli/brain/${extId}/job_search_report_v1.md`,
      `[v2](file:///Users/admin/.gemini/antigravity-cli/brain/${extId}/job_search_report_v2.md)`,
      "/Users/admin/repo/docs/plan.md",
    ].join("\n"),
    { externalSessionId: extId },
  );
  assert.deepEqual(textHits.sort(), [
    `/Users/admin/.gemini/antigravity-cli/brain/${extId}/job_search_report_v1.md`,
    `/Users/admin/.gemini/antigravity-cli/brain/${extId}/job_search_report_v2.md`,
  ]);

  // Stored turns reconstruction matches real 0b1b19f5 pattern (3 real reports, 0 junk)
  const reconstructed = extractArtifactsFromStoredTurns(
    [
      {
        startedAt: 1000,
        finishedAt: 2000,
        text: "Checked remote session",
        toolsJson: JSON.stringify([
          {
            name: "read_file",
            input: { Path: `/Users/admin/.gemini/antigravity-cli/brain/${extId}/.system_generated/tasks/task-1.log` },
            output: "///home/khoinguyen/.gemini/antigravity-cli/brain/192ba3e1/job_search_report_v2.md",
            finishedAt: 1500,
          },
          {
            name: "write_file",
            input: { Path: `/Users/admin/.gemini/antigravity-cli/brain/${extId}/job_search_report_v3_cdp.md` },
            output: "{}",
            finishedAt: 1800,
          },
        ]),
      },
      {
        startedAt: 3000,
        finishedAt: 4000,
        text: [
          `- [job_search_report_v1.md](file:///Users/admin/.gemini/antigravity-cli/brain/${extId}/job_search_report_v1.md)`,
          `- [job_search_report_v2.md](file:///Users/admin/.gemini/antigravity-cli/brain/${extId}/job_search_report_v2.md)`,
          `- [job_search_report_v3_cdp.md](file:///Users/admin/.gemini/antigravity-cli/brain/${extId}/job_search_report_v3_cdp.md)`,
        ].join("\n"),
        toolsJson: JSON.stringify([
          {
            name: "read_file",
            input: { Path: `/Users/admin/.gemini/antigravity-cli/brain/${extId}/scratch/prior/report_v1.md` },
            output: "content",
            finishedAt: 3200,
          },
          {
            name: "run_command",
            input: { CommandLine: "python3 copy.py" },
            output: `Wrote /Users/admin/.gemini/antigravity-cli/brain/${extId}/job_search_report_v1.md`,
            finishedAt: 3500,
          },
        ]),
      },
    ],
    { externalSessionId: extId },
  );
  assert.deepEqual(
    reconstructed.map((a) => a.name).sort(),
    ["job_search_report_v1.md", "job_search_report_v2.md", "job_search_report_v3_cdp.md"],
  );
});

test("AgentSessionManager + AgyAcpRuntimeManager: artifacts survive slot recycle, Hub restart, and split streaming file:// links", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-agy-artifacts-"));
  const dbPath = path.join(tmpDir, "studio.db");
  const extId = "11d67ea5-5a16-4e2c-aae6-99b078acfbb0";

  const makeHarness = () =>
    createMockAcpHarness(async (msg, srv) => {
      if (msg.method === "initialize") {
        srv.sendResponse(msg.id, {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
        });
      } else if (msg.method === "session/new") {
        srv.sendResponse(msg.id, {
          sessionId: extId,
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
            },
          ],
        });
      } else if (msg.method === "session/resume") {
        srv.sendResponse(msg.id, {
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: "gemini-4-neon",
              options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }],
            },
          ],
        });
      } else if (msg.method === "session/set_config_option") {
        srv.sendResponse(msg.id, {});
      } else if (msg.method === "session/prompt") {
        const promptText = msg.params?.prompt?.[0]?.text ?? "";
        if (promptText === "CREATE_ARTIFACTS") {
          srv.sendNotification("session/update", {
            sessionId: extId,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "tc-write-art",
              title: "write_file",
              kind: "edit",
              rawInput: {
                Path: `/Users/admin/.gemini/antigravity-cli/brain/${extId}/report_v1.md`,
                Content: "# Report 1",
              },
            },
          });
          srv.sendNotification("session/update", {
            sessionId: extId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-write-art",
              status: "completed",
              rawOutput: "{}",
            },
          });
          // Split a file:// markdown link across 2 chunks to verify no partial phantom artifact is emitted
          srv.sendNotification("session/update", {
            sessionId: extId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `Created [report_v2.md](file:///Users/admin/.gemini/antigravity-cli/brain/${extId}/report_`,
              },
            },
          });
          srv.sendNotification("session/update", {
            sessionId: extId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "v2.md) for you." },
            },
          });
          srv.sendResponse(msg.id, { stopReason: "end_turn" });
        } else {
          srv.sendNotification("session/update", {
            sessionId: extId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Resumed ok." },
            },
          });
          srv.sendResponse(msg.id, { stopReason: "end_turn" });
        }
      } else if (msg.method === "session/close") {
        srv.sendResponse(msg.id, {});
      }
    });

  let db1;
  let db2;
  let agy1;
  let agy2;
  let mgr1;
  let mgr2;
  try {
    // Boot #1: create artifacts during Turn 1, then recycle slot
    db1 = openStudioDatabase(dbPath);
    const repo1 = new StudioRepository(db1);
    const registry1 = new AdapterRegistry({
      maxConcurrentAgents: 4,
      opencode: { serverUrl: "" },
      acp: { command: "" },
    });
    const h1 = makeHarness();
    agy1 = new AgyAcpRuntimeManager({
      spawner: h1.spawner,
      isNodeOnline: async () => ({ online: true, platform: "darwin" }),
      resolveNodeAbsCwd: async () => "/Users/admin/project",
      execVersionCheck: async () => ({ installed: true, version: "1.5.21", binaryPath: "/usr/local/bin/agy" }),
    });
    mgr1 = new AgentSessionManager(registry1, repo1, undefined, undefined, () => ({ apiKey: "" }));
    mgr1.setTaskServices({ agyManager: agy1 });

    const session = repo1.createSession({
      kind: "conversation",
      projectId: null,
      workDir: tmpDir,
      isScratch: true,
      title: "Artifacts test",
      adapterId: "agy-acp",
      model: "gemini-4-neon",
      permissionMode: "bypassPermissions",
      nodeId: "node-mac",
    });

    await mgr1.runTurn({
      sessionId: session.id,
      prompt: "CREATE_ARTIFACTS",
      adapterId: "agy-acp",
      model: "gemini-4-neon",
      permissionMode: "bypassPermissions",
      apiKey: "",
    });

    const liveRt = mgr1.getAgyRuntimeState(session.id);
    assert.deepEqual(
      liveRt?.artifacts.map((a) => a.name).sort(),
      ["report_v1.md", "report_v2.md"],
    );

    // Recycle slot -> live slot gone, yet AgentSessionManager still returns both persisted artifacts
    await agy1.recycleNodeSlots("node-mac", "account_switch");
    assert.equal(agy1.getRuntimeState(session.id), null);
    const afterRecycleRt = mgr1.getAgyRuntimeState(session.id);
    assert.equal(afterRecycleRt?.connected, false);
    assert.deepEqual(afterRecycleRt?.configOptions, []);
    assert.deepEqual(
      afterRecycleRt?.artifacts.map((a) => a.name).sort(),
      ["report_v1.md", "report_v2.md"],
    );
    await mgr1.abortAllAndShutdown();
    await agy1.shutdownAll();
    closeStudioDatabase(db1);
    db1 = null;

    // Boot #2 (simulated Hub server restart): cold AgyAcpRuntimeManager + same SQLite DB
    db2 = openStudioDatabase(dbPath);
    const repo2 = new StudioRepository(db2);
    const registry2 = new AdapterRegistry({
      maxConcurrentAgents: 4,
      opencode: { serverUrl: "" },
      acp: { command: "" },
    });
    const h2 = makeHarness();
    const runtimeEvents = [];
    agy2 = new AgyAcpRuntimeManager({
      spawner: h2.spawner,
      isNodeOnline: async () => ({ online: true, platform: "darwin" }),
      resolveNodeAbsCwd: async () => "/Users/admin/project",
      execVersionCheck: async () => ({ installed: true, version: "1.5.21", binaryPath: "/usr/local/bin/agy" }),
    });
    mgr2 = new AgentSessionManager(registry2, repo2, undefined, undefined, () => ({ apiKey: "" }));
    mgr2.subscribe((ev) => {
      if (ev.type === "agy_runtime_updated" && ev.sessionId === session.id) {
        runtimeEvents.push(ev.runtime);
      }
    });
    mgr2.setTaskServices({ agyManager: agy2 });

    // Before any turn after restart, GET /api/sessions/:id still sees both artifacts
    const coldRt = mgr2.getAgyRuntimeState(session.id);
    assert.equal(coldRt?.connected, false);
    assert.deepEqual(
      coldRt?.artifacts.map((a) => a.name).sort(),
      ["report_v1.md", "report_v2.md"],
    );

    // Turn 2 after restart respawns a fresh ACP slot and must NEVER broadcast empty artifacts: []
    await mgr2.runTurn({
      sessionId: session.id,
      prompt: "FOLLOW_UP",
      adapterId: "agy-acp",
      model: "gemini-4-neon",
      permissionMode: "bypassPermissions",
      apiKey: "",
    });
    assert.ok(runtimeEvents.length > 0);
    for (const evRt of runtimeEvents) {
      assert.deepEqual(
        evRt.artifacts.map((a) => a.name).sort(),
        ["report_v1.md", "report_v2.md"],
      );
    }
  } finally {
    await mgr1?.abortAllAndShutdown();
    await mgr2?.abortAllAndShutdown();
    await agy1?.shutdownAll();
    await agy2?.shutdownAll();
    if (db1) closeStudioDatabase(db1);
    if (db2) closeStudioDatabase(db2);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildThinClientPromptBlocks & shouldStageAgyUpload handle binary, oversized text, small text, and raster images safely", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-attach-"));
  try {
    // 1) Small binary XLSX (< 128 KB) must NEVER be decoded as UTF-8 or silent-dropped
    const xlsxPath = path.join(tmpDir, "a7d73f58-Mau_Danh_gia.xlsx");
    const fakeXlsx = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x00, 0x00]),
      Buffer.from("BINARY_XLSX_MARKER_BYTES"),
      Buffer.alloc(128, 0),
    ]);
    fs.writeFileSync(xlsxPath, fakeXlsx);

    const xlsxCtx = {
      kind: "upload",
      path: xlsxPath,
      name: "Mau_Danh_gia.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      size: fakeXlsx.length,
    };
    assert.equal(shouldStageAgyUpload(xlsxCtx), true);

    // Unstaged binary -> fallback notice, never raw PK/binary bytes
    const unstagedBlocks = buildThinClientPromptBlocks("đọc đc file t gửi ko", [xlsxCtx]);
    const unstagedText = unstagedBlocks.map((b) => String(b.text ?? "")).join("\n");
    assert.ok(!unstagedText.includes("BINARY_XLSX_MARKER_BYTES"));
    assert.ok(unstagedText.includes("Mau_Danh_gia.xlsx"));
    assert.ok(unstagedText.includes("could not be inlined"));

    // Staged binary -> remote path block
    const stagedMap = new Map([
      [
        xlsxPath,
        {
          ok: true,
          remotePath: "/tmp/studio-attachments/sess-1/a7d73f58-Mau_Danh_gia.xlsx",
          size: fakeXlsx.length,
          mimeType: xlsxCtx.mimeType,
        },
      ],
    ]);
    const stagedBlocks = buildThinClientPromptBlocks("đọc đc file t gửi ko", [xlsxCtx], stagedMap);
    const stagedText = stagedBlocks.map((b) => String(b.text ?? "")).join("\n");
    assert.ok(!stagedText.includes("BINARY_XLSX_MARKER_BYTES"));
    assert.ok(stagedText.includes("/tmp/studio-attachments/sess-1/a7d73f58-Mau_Danh_gia.xlsx"));

    // Failed stage -> explicit error note in prompt
    const failedMap = new Map([
      [xlsxPath, { ok: false, size: fakeXlsx.length, error: "Node is offline" }],
    ]);
    const failedBlocks = buildThinClientPromptBlocks("check", [xlsxCtx], failedMap);
    const failedText = failedBlocks.map((b) => String(b.text ?? "")).join("\n");
    assert.ok(failedText.includes("failed to transfer"));
    assert.ok(failedText.includes("Node is offline"));

    // 2) Oversized text file (> 128 KB) must be staged and not silently dropped
    const bigLogPath = path.join(tmpDir, "big.log");
    fs.writeFileSync(bigLogPath, "line\n".repeat(30_000), "utf8");
    const bigCtx = {
      kind: "upload",
      path: bigLogPath,
      name: "big.log",
      mimeType: "text/plain",
      size: fs.statSync(bigLogPath).size,
    };
    assert.equal(shouldStageAgyUpload(bigCtx), true);

    // 3) Small valid UTF-8 text file (<= 128 KB) stays inline
    const smallCsvPath = path.join(tmpDir, "small.csv");
    fs.writeFileSync(smallCsvPath, "col1,col2\n1,2\n", "utf8");
    const smallCtx = {
      kind: "upload",
      path: smallCsvPath,
      name: "small.csv",
      mimeType: "text/csv",
      size: fs.statSync(smallCsvPath).size,
    };
    assert.equal(shouldStageAgyUpload(smallCtx), false);
    const smallBlocks = buildThinClientPromptBlocks("parse csv", [smallCtx]);
    const smallText = smallBlocks.map((b) => String(b.text ?? "")).join("\n");
    assert.ok(smallText.includes("col1,col2"));

    // 4) Raster PNG goes natively as image block without staging
    const pngPath = path.join(tmpDir, "shot.png");
    fs.writeFileSync(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const pngCtx = {
      kind: "upload",
      path: pngPath,
      name: "shot.png",
      mimeType: "image/png",
      size: 8,
    };
    assert.equal(shouldStageAgyUpload(pngCtx), false);
    const pngBlocks = buildThinClientPromptBlocks("see image", [pngCtx]);
    assert.equal(pngBlocks.some((b) => b.type === "image" && b.mimeType === "image/png"), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AgyAcpRuntimeManager.runTurn stages binary uploads onto POSIX/Windows nodes and reports stage errors gracefully", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-stage-"));
  const xlsxPath = path.join(tmpDir, "a7d73f58-report.xlsx");
  const pdfPath = path.join(tmpDir, "b8c9d0e1-cv.pdf");
  const pngPath = path.join(tmpDir, "c1d2e3f4-shot.png");
  const xlsxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0x02, 0x03]);
  const pdfBytes = Buffer.from("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n\x00binary", "latin1");
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  fs.writeFileSync(xlsxPath, xlsxBytes);
  fs.writeFileSync(pdfPath, pdfBytes);
  fs.writeFileSync(pngPath, pngBytes);

  const capturedPrompts = [];
  const stagedCalls = [];

  const makeMgr = (platform, absCwd, stageImpl) => {
    const harness = createMockAcpHarness((msg, srv) => {
      if (msg.method === "initialize") {
        srv.sendResponse(msg.id, {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } },
        });
      } else if (msg.method === "session/new") {
        srv.sendResponse(msg.id, { sessionId: `ext-${platform}`, configOptions: [] });
      } else if (msg.method === "session/prompt") {
        capturedPrompts.push(msg.params.prompt);
        srv.sendResponse(msg.id, { stopReason: "end_turn" });
      } else if (msg.method === "session/close") {
        srv.sendResponse(msg.id, {});
      }
    });
    return new AgyAcpRuntimeManager({
      spawner: harness.spawner,
      isNodeOnline: async () => ({ online: true, platform }),
      resolveNodeAbsCwd: async () => absCwd,
      execVersionCheck: async () => ({ installed: true, version: "1.5.23", binaryPath: "agy" }),
      stageAttachmentFile: stageImpl,
    });
  };

  let mgrPosix;
  let mgrWin;
  let mgrFail;
  try {
    // 1) POSIX: xlsx + pdf staged, png sent inline as ACP image
    mgrPosix = makeMgr("darwin", "/Users/admin/project", async (req) => {
      stagedCalls.push(req);
      return { ok: true, absPath: req.path };
    });

    await mgrPosix.runTurn({
      sessionId: "sess-posix-1",
      turnId: "t1",
      nodeId: "mac-1",
      projectPath: "",
      prompt: "Analyze files",
      model: "gemini-4-neon",
      permissionMode: "bypassPermissions",
      attachedContext: [
        {
          kind: "upload",
          path: xlsxPath,
          name: "report.xlsx",
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          size: xlsxBytes.length,
        },
        {
          kind: "upload",
          path: pdfPath,
          name: "cv.pdf",
          mimeType: "application/pdf",
          size: pdfBytes.length,
        },
        {
          kind: "upload",
          path: pngPath,
          name: "shot.png",
          mimeType: "image/png",
          size: pngBytes.length,
        },
      ],
      emit: () => {},
      signal: new AbortController().signal,
    });

    assert.equal(stagedCalls.length, 2);
    assert.equal(stagedCalls[0].path, "/tmp/studio-attachments/sess-posix-1/a7d73f58-report.xlsx");
    assert.equal(Buffer.from(stagedCalls[0].contentBase64, "base64").equals(xlsxBytes), true);
    assert.equal(stagedCalls[1].path, "/tmp/studio-attachments/sess-posix-1/b8c9d0e1-cv.pdf");

    const prompt1 = capturedPrompts[0];
    assert.equal(prompt1.some((b) => b.type === "image" && b.mimeType === "image/png"), true);
    const prompt1Text = prompt1.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    assert.ok(prompt1Text.includes("/tmp/studio-attachments/sess-posix-1/a7d73f58-report.xlsx"));
    assert.ok(prompt1Text.includes("/tmp/studio-attachments/sess-posix-1/b8c9d0e1-cv.pdf"));
    assert.ok(!prompt1Text.includes("%PDF-1.7"));

    // 2) Windows: uses .studio-attachments/<sessionId>/<file> and resolves under absCwd
    const winCalls = [];
    mgrWin = makeMgr("win32", "C:\\Users\\dev\\project", async (req) => {
      winCalls.push(req);
      return { ok: true };
    });

    await mgrWin.runTurn({
      sessionId: "sess-win-1",
      turnId: "t2",
      nodeId: "win-1",
      projectPath: "",
      prompt: "Read pdf",
      model: "gemini-4-neon",
      permissionMode: "bypassPermissions",
      attachedContext: [
        {
          kind: "upload",
          path: pdfPath,
          name: "cv.pdf",
          mimeType: "application/pdf",
          size: pdfBytes.length,
        },
      ],
      emit: () => {},
      signal: new AbortController().signal,
    });

    assert.equal(winCalls.length, 1);
    assert.equal(winCalls[0].path, ".studio-attachments/sess-win-1/b8c9d0e1-cv.pdf");
    const prompt2Text = capturedPrompts[1].filter((b) => b.type === "text").map((b) => b.text).join("\n");
    assert.ok(prompt2Text.includes("C:\\Users\\dev\\project\\.studio-attachments\\sess-win-1\\b8c9d0e1-cv.pdf"));

    // 3) Stage failure does not crash and reports error clearly in prompt
    mgrFail = makeMgr("linux", "/home/dev", async () => ({
      ok: false,
      error: "disk full on remote node",
    }));

    await mgrFail.runTurn({
      sessionId: "sess-fail-1",
      turnId: "t3",
      nodeId: "linux-1",
      projectPath: "",
      prompt: "Check xlsx",
      model: "gemini-4-neon",
      permissionMode: "bypassPermissions",
      attachedContext: [
        {
          kind: "upload",
          path: xlsxPath,
          name: "report.xlsx",
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
          size: xlsxBytes.length,
        },
      ],
      emit: () => {},
      signal: new AbortController().signal,
    });

    const prompt3Text = capturedPrompts[2].filter((b) => b.type === "text").map((b) => b.text).join("\n");
    assert.ok(prompt3Text.includes("failed to transfer from hub to this machine"));
    assert.ok(prompt3Text.includes("disk full on remote node"));
  } finally {
    await mgrPosix?.shutdownAll();
    await mgrWin?.shutdownAll();
    await mgrFail?.shutdownAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("abort regression: force-closes unresponsive session/cancel and drops post-abort notifications/permissions", async () => {
  const permReplies = [];
  const { spawner, spawns } = createMockAcpHarness(async (msg, srv) => {
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, { protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === "session/new") {
      srv.sendResponse(msg.id, { sessionId: "acp-abort-1", configOptions: [] });
    } else if (msg.method === "session/prompt") {
      srv.sendNotification("session/update", {
        sessionId: "acp-abort-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "working..." },
        },
      });
      // Intentionally ignore session/prompt completion until force-close
    } else if (msg.method === "session/cancel") {
      // Simulate unresponsive agy-acp that continues emitting updates/requests after cancel
      srv.sendNotification("session/update", {
        sessionId: "acp-abort-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "SHOULD_NOT_EMIT" },
        },
      });
      srv.sendNotification("session/update", {
        sessionId: "acp-abort-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-late",
          title: "Late tool",
          rawInput: {},
        },
      });
      srv.sendRequest("perm-late-1", "session/request_permission", {
        sessionId: "acp-abort-1",
        toolCall: { toolCallId: "tc-late", title: "Read", rawInput: {} },
        options: [
          { optionId: "allow_once", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      });
    } else if (msg.id === "perm-late-1" && msg.result) {
      permReplies.push(msg.result);
    }
  });

  const mgr = new AgyAcpRuntimeManager({
    spawner,
    abortForceCloseMs: 120,
    isNodeOnline: async () => ({ online: true, platform: "linux" }),
    resolveNodeAbsCwd: async () => "/home/dev/project",
  });

  try {
    const events = [];
    const ac = new AbortController();
    const turnPromise = mgr.runTurn({
      sessionId: "studio-abort-1",
      turnId: "t-abort-1",
      nodeId: "node-a",
      projectPath: "",
      prompt: "start",
      model: "gemini-4-neon",
      permissionMode: "bypassPermissions",
      emit: (ev) => events.push(ev),
      signal: ac.signal,
    });

    await waitUntil(() =>
      events.some((e) => e.type === "text_delta" && e.delta === "working..."),
    );

    ac.abort();
    const res = await turnPromise;
    assert.equal(res.aborted, true);
    assert.equal(spawns.length, 1);
    assert.equal(
      spawns[0].received.some((m) => m.method === "session/cancel"),
      true,
    );
    assert.equal(spawns[0].closed, true);

    const emittedText = events
      .filter((e) => e.type === "text_delta")
      .map((e) => e.delta)
      .join("");
    assert.equal(emittedText, "working...");
    assert.equal(events.some((e) => e.type === "tool_call"), false);
    assert.equal(events.some((e) => e.type === "permission_request"), false);
    assert.deepEqual(permReplies, [{ outcome: { outcome: "cancelled" } }]);
  } finally {
    await mgr.shutdownAll();
  }
});

test("abort regression: aborts cleanly during startup initialize and skips pre-aborted runTurn", async () => {
  const { spawner, spawns } = createMockAcpHarness(() => {
    // Stall initialize forever
  });

  const mgr = new AgyAcpRuntimeManager({
    spawner,
    abortForceCloseMs: 120,
    isNodeOnline: async () => ({ online: true, platform: "linux" }),
    resolveNodeAbsCwd: async () => "/home/dev/project",
  });

  try {
    // 1) Pre-aborted signal never spawns ACP
    const preAc = new AbortController();
    preAc.abort();
    const preRes = await mgr.runTurn({
      sessionId: "studio-abort-pre",
      turnId: "t-pre",
      nodeId: "node-a",
      projectPath: "",
      prompt: "never",
      model: "gemini-4-neon",
      permissionMode: "default",
      emit: () => {},
      signal: preAc.signal,
    });
    assert.equal(preRes.aborted, true);
    assert.equal(spawns.length, 0);

    // 2) Abort while initialize is pending closes connection and never calls session/prompt
    const ac = new AbortController();
    const turnPromise = mgr.runTurn({
      sessionId: "studio-abort-init",
      turnId: "t-init",
      nodeId: "node-a",
      projectPath: "",
      prompt: "init stall",
      model: "gemini-4-neon",
      permissionMode: "default",
      emit: () => {},
      signal: ac.signal,
    });

    await waitUntil(() =>
      spawns.some((s) => s.received.some((m) => m.method === "initialize")),
    );
    ac.abort();
    const res = await turnPromise;
    assert.equal(res.aborted, true);
    assert.equal(spawns[0].closed, true);
    assert.equal(
      spawns[0].received.some((m) => m.method === "session/prompt"),
      false,
    );
  } finally {
    await mgr.shutdownAll();
  }
});

test("abort regression: closes non-Hub slot on turnAborted so late post-cancel notifications cannot emit autonomous events", async () => {
  let promptMsgId;
  let lateTimer;
  const { spawner, spawns } = createMockAcpHarness(async (msg, srv) => {
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, { protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === "session/new") {
      srv.sendResponse(msg.id, { sessionId: "acp-abort-auto-1", configOptions: [] });
    } else if (msg.method === "session/prompt") {
      promptMsgId = msg.id;
      srv.sendNotification("session/update", {
        sessionId: "acp-abort-auto-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "partial..." },
        },
      });
    } else if (msg.method === "session/cancel") {
      if (promptMsgId !== undefined) {
        srv.sendResponse(promptMsgId, { stopReason: "cancelled" });
      }
      lateTimer = setTimeout(() => {
        srv.sendNotification("session/update", {
          sessionId: "acp-abort-auto-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "LATE_AUTONOMOUS_LEAK" },
          },
        });
      }, 20);
    }
  });

  const autonomousEvents = [];
  const mgr = new AgyAcpRuntimeManager({
    spawner,
    abortForceCloseMs: 500,
    isNodeOnline: async () => ({ online: true, platform: "linux" }),
    resolveNodeAbsCwd: async () => "/home/dev/project",
    callbacks: {
      onAutonomousEvent: (sid, ev) => autonomousEvents.push({ sid, ev }),
    },
  });

  try {
    const events = [];
    const ac = new AbortController();
    const turnPromise = mgr.runTurn({
      sessionId: "studio-abort-auto",
      turnId: "t-abort-auto",
      nodeId: "node-a",
      projectPath: "",
      prompt: "start",
      model: "gemini-4-neon",
      permissionMode: "bypassPermissions",
      emit: (ev) => events.push(ev),
      signal: ac.signal,
    });

    await waitUntil(() =>
      events.some((e) => e.type === "text_delta" && e.delta === "partial..."),
    );

    ac.abort();
    const res = await turnPromise;
    assert.equal(res.aborted, true);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].closed, true);
    assert.equal(mgr.getRuntimeState("studio-abort-auto"), null);

    await new Promise((r) => setTimeout(r, 60));
    assert.deepEqual(autonomousEvents, []);
  } finally {
    if (lateTimer) clearTimeout(lateTimer);
    await mgr.shutdownAll();
  }
});

test("AgentSessionManager thin-client agy-acp user turn absorbs pending wakeup and resets loop guard", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-agy-wakeup-"));
  const dbPath = path.join(tmpDir, "studio.db");
  const db = openStudioDatabase(dbPath);
  const repo = new StudioRepository(db);
  const receivedPrompts = [];

  const { spawner } = createMockAcpHarness((msg, srv) => {
    if (msg.method === "initialize") {
      srv.sendResponse(msg.id, { protocolVersion: 1, agentCapabilities: {} });
    } else if (msg.method === "session/new") {
      srv.sendResponse(msg.id, { sessionId: "acp-wakeup-1", configOptions: [] });
    } else if (msg.method === "session/prompt") {
      receivedPrompts.push(msg.params?.prompt ?? []);
      srv.sendNotification("session/update", {
        sessionId: "acp-wakeup-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Thin AGY ok" },
        },
      });
      srv.sendResponse(msg.id, { stopReason: "end_turn" });
    } else if (msg.method === "session/close") {
      srv.sendResponse(msg.id, {});
    }
  });

  const agyManager = new AgyAcpRuntimeManager({
    spawner,
    isNodeOnline: async () => ({ online: true, platform: "linux" }),
    resolveNodeAbsCwd: async () => "/home/dev/app",
  });
  const registry = new AdapterRegistry({
    maxConcurrentAgents: 4,
    opencode: { serverUrl: "" },
    acp: { command: "" },
  });
  const manager = new AgentSessionManager(
    registry,
    repo,
    undefined,
    undefined,
    () => ({ apiKey: "", globalSystemPrompt: "" }),
  );
  const sm = new ScheduleManager({ repo });
  const wd = new WakeupDispatcher({
    repo,
    scheduleManager: sm,
    coalesceMs: 60_000,
    maxAutoWakeups: 1,
    host: {
      isSessionBusy: (sid) => manager.isSessionActive(sid),
      isQueuePaused: (sid) => manager.isQueuePaused(sid),
      clearQueuePaused: (sid) => manager.clearQueuePaused(sid),
      hasQueuedMessages: (sid) => manager.hasQueuedMessages(sid),
      getRuntimeDefaultsSafe: () => manager.getRuntimeDefaultsSafe(),
      requiresGlobalApiKey: (adapterId) => adapterId !== "agy-acp",
      runWakeupTurn: (p) => manager.runTurn(p),
      broadcast: () => {},
    },
  });
  manager.setTaskServices({ agyManager, wakeupDispatcher: wd, scheduleManager: sm });

  try {
    const session = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: "",
      isScratch: true,
      title: "Thin AGY Wakeup",
      nodeId: "node-pc",
      adapterId: "agy-acp",
      model: "gemini-3.1-pro",
      thinkingLevel: "high",
      permissionMode: "default",
    });

    wd.enqueueTaskFinished(
      {
        id: "task_thin_1",
        sessionId: session.id,
        kind: "command",
        summary: "Thin task",
        command: "echo done",
        cwd: tmpDir,
        tty: false,
        status: "completed",
        exitCode: 0,
        wakeOnExit: true,
        patternMatched: false,
        logBytes: 4,
        startedAt: Date.now() - 100,
        finishedAt: Date.now(),
      },
      "thin-out",
    );

    await manager.runTurn({
      sessionId: session.id,
      prompt: "hello thin agy",
      trigger: "user",
      adapterId: "agy-acp",
      model: "gemini-3.1-pro",
      thinkingLevel: "high",
      permissionMode: "default",
      apiKey: "",
    });

    assert.equal(receivedPrompts.length, 1);
    const promptText = receivedPrompts[0].map((b) => (b.type === "text" ? b.text : "")).join("\n");
    assert.match(promptText, /task_thin_1/);
    assert.match(promptText, /hello thin agy/);

    const detail = repo.getSessionWithTurns(session.id);
    assert.equal(detail?.turns[0]?.prompt, "hello thin agy");
    assert.equal(wd.notifyUserTurn(session.id), null);
  } finally {
    wd.disposeAll();
    sm.shutdownAll();
    await agyManager.shutdownAll();
    closeStudioDatabase(db);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

