import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hono } from "hono";
import {
  closeStudioDatabase,
  openStudioDatabase,
} from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { HqApprovalService } from "../../dist/hq/approval-service.js";
import { DevOpsRunner } from "../../dist/hq/devops-runner.js";
import { ProjectWriteLockManager } from "../../dist/hq/lock-manager.js";
import { HqMcpServer } from "../../dist/hq/mcp-server.js";
import { HqOrchestrator } from "../../dist/hq/orchestrator.js";
import { HqRegistryService } from "../../dist/hq/registry.js";
import { GracefulRestartController } from "../../dist/hq/restart-controller.js";
import { registerHqRoutes } from "../../dist/hq/routes.js";
import { ensureAttachmentsDir } from "../../dist/workspace/security.js";

function makeTempEnv(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-hq-p3-"));
  const dbPath = path.join(dir, "studio.db");
  const db = openStudioDatabase(dbPath);
  const repo = new StudioRepository(db);

  // Seed trusted profiles (never muse)
  repo.upsertHqAgentProfile({
    id: "chief",
    role: "chief",
    projectId: null,
    adapterId: "codex-openai",
    model: "gpt-6.3-astra",
    thinkingLevel: "low",
    approvalPolicy: "always_ask",
    compactTokenThreshold: 80_000,
  });
  repo.upsertHqAgentProfile({
    id: "lead:default",
    role: "lead",
    projectId: null,
    adapterId: "codex-openai",
    model: "gpt-6.3-astra",
    thinkingLevel: "low",
    approvalPolicy: "always_ask",
    compactTokenThreshold: 80_000,
  });
  repo.upsertHqAgentProfile({
    id: "devops",
    role: "devops",
    projectId: null,
    adapterId: "codex-openai",
    model: "gpt-6.3-astra",
    thinkingLevel: "low",
    approvalPolicy: "always_ask",
    compactTokenThreshold: 80_000,
  });

  const project = repo.createProject({
    name: "token-studio",
    path: "token-studio",
    nodeId: "vps-1",
  });

  const events = [];
  const abortedSessions = [];
  const runTurnCalls = [];

  const lockManager = new ProjectWriteLockManager(repo, {
    onLockChanged: (projectId, lock) => events.push({ type: "hq_lock_updated", projectId, lock }),
  });
  const registry = new HqRegistryService(repo);
  const restartController =
    opts.restartController ??
    new GracefulRestartController({
      getActiveTurnCount: () => opts.getActiveTurnCount?.() ?? 0,
      executeRestart: async () => {
        opts.onRestartExecuted?.();
      },
      settleDelayMs: 30,
      defaultMaxWaitMs: 5_000,
    });
  const devopsRunner = new DevOpsRunner(repo, registry, lockManager, {
    sessionHost: {
      runTurn: async () => undefined,
      getRuntimeDefaultsSafe: () => ({ apiKey: "" }),
    },
    restartController,
  });

  const upsertTurnWidget = (sessionId, turnId, widget) => {
    repo.upsertTurnWidget(sessionId, turnId, widget);
    events.push({ type: "turn_widget", sessionId, turnId, widget });
  };

  const approvalService = new HqApprovalService(repo, registry, devopsRunner, lockManager, {
    sessionHost: {
      upsertTurnWidget,
      broadcastEvent: (ev) => events.push(ev),
      abortTurn: (sid) => {
        abortedSessions.push(sid);
        return true;
      },
      countActiveTurns: () => 0,
    },
  });

  let turnCounter = 0;
  let orchestrator;
  let mcpServer;

  const sessionHost = {
    runTurn: async (params, runOpts) => {
      turnCounter += 1;
      const turnId = `turn-${turnCounter}`;
      runTurnCalls.push({ params, turnId });
      const stored = repo.createTurn({
        id: turnId,
        sessionId: params.sessionId,
        trigger: params.trigger ?? "user",
        prompt: params.prompt,
        adapterId: params.adapterId,
        accountId: params.accountId ?? null,
        model: params.model,
        thinkingLevel: params.thinkingLevel ?? null,
        permissionMode: params.permissionMode,
        status: "running",
        startedAt: Date.now(),
        hqReplyRef: params.hqReplyRef ?? null,
      });
      runOpts?.onAccepted?.({ turnId: stored.id, seq: stored.seq, status: "running" });

      if (opts.onRunTurn) {
        await opts.onRunTurn({
          params,
          turnId: stored.id,
          repo,
          orchestrator,
          mcpServer,
          lockManager,
        });
      } else {
        repo.finishTurn(stored.id, {
          thinking: "",
          text: `OK ${stored.id}`,
          tools: [],
          blocks: [],
          permissions: [],
          status: "completed",
          finishedAt: Date.now(),
          durationMs: 1200,
        });
      }
    },
    abortTurn: (sid) => {
      abortedSessions.push(sid);
      return true;
    },
    upsertTurnWidget,
    getActiveTurnCount: () => 0,
    getRuntimeDefaultsSafe: () => ({ apiKey: "" }),
  };

  orchestrator = new HqOrchestrator({
    repo,
    registry,
    lockManager,
    devopsRunner,
    approvalService,
    sessionHost,
    broadcast: (ev) => events.push(ev),
  });

  mcpServer = new HqMcpServer({
    portProvider: () => 4310,
    repo,
    registry,
    lockManager,
    approvalService,
    orchestrator,
    devOpsRunner: devopsRunner,
    restartController,
    sfClient: opts.sfClient,
    countActiveTurns: () => opts.getActiveTurnCount?.() ?? 0,
  });

  return {
    dir,
    db,
    repo,
    project,
    events,
    abortedSessions,
    runTurnCalls,
    lockManager,
    registry,
    restartController,
    devopsRunner,
    approvalService,
    orchestrator,
    mcpServer,
    cleanup() {
      restartController.dispose();
      orchestrator.disposeAll();
      mcpServer.disposeAll();
      lockManager.disposeAll();
      closeStudioDatabase(db);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("HqMcpServer enforces strict role-scoped tool lists and rejects cross-role calls", async () => {
  const env = makeTempEnv();
  try {
    const chiefTools = env.mcpServer.getToolDefinitions("chief").map((t) => t.name).sort();
    assert.deepEqual(chiefTools, [
      "hq_cancel_task",
      "hq_dispatch_devops_readonly",
      "hq_dispatch_project",
      "hq_list_active_tasks",
      "hq_list_projects",
      "hq_request_deploy",
    ]);

    const leadTools = env.mcpServer.getToolDefinitions("lead").map((t) => t.name).sort();
    assert.deepEqual(leadTools, [
      "hq_assign_worker",
      "hq_get_project_board",
      "hq_report_to_chief",
    ]);

    const devopsTools = env.mcpServer.getToolDefinitions("devops").map((t) => t.name).sort();
    assert.deepEqual(devopsTools, [
      "hq_check_deploy_safety",
      "hq_get_runbook",
      "hq_mark_pending_restart",
      "hq_report_deploy",
      "hq_run_verify",
      "hq_schedule_restart",
      "hq_update_runbook",
    ]);

    const chiefCtx = { role: "chief", sessionId: "s-chief", turnId: "t-1", projectId: null };
    const leadCtx = { role: "lead", sessionId: "s-lead", turnId: "t-2", projectId: env.project.id };
    const devopsCtx = { role: "devops", sessionId: "s-ops", turnId: "t-3", projectId: env.project.id };

    assert.equal(
      (await env.mcpServer.invokeTool(chiefCtx, "hq_assign_worker", { mode: "new", role: "coder", prompt: "x" })).isError,
      true,
    );
    assert.equal(
      (await env.mcpServer.invokeTool(chiefCtx, "hq_get_runbook", { projectId: env.project.id })).isError,
      true,
    );
    assert.equal(
      (await env.mcpServer.invokeTool(leadCtx, "hq_dispatch_project", { projectId: env.project.id, instruction: "x" })).isError,
      true,
    );
    assert.equal(
      (await env.mcpServer.invokeTool(leadCtx, "hq_mark_pending_restart", { sha: "abcdef1", scope: "server_restart" })).isError,
      true,
    );
    assert.equal(
      (await env.mcpServer.invokeTool(devopsCtx, "hq_dispatch_project", { projectId: env.project.id, instruction: "x" })).isError,
      true,
    );
    assert.equal(
      (await env.mcpServer.invokeTool(devopsCtx, "hq_assign_worker", { mode: "new", role: "coder", prompt: "x" })).isError,
      true,
    );
  } finally {
    env.cleanup();
  }
});

test("Pass-by-Reference flow: dispatchProject -> Lead assignWorker (lock + real project session) -> compact receipt -> reportToChief", async () => {
  const SECRET_RAW_WORKER_LOG = "ULTRA_SECRET_VERBOSE_RAW_WORKER_OUTPUT_LINE_99999_DO_NOT_LEAK_TO_CHIEF";
  let lockSeenDuringWorker = false;
  let workerSessionId = null;
  let workerTurnId = null;
  let receiptFromAssign = null;

  const env = makeTempEnv({
    onRunTurn: async ({ params, turnId, repo, orchestrator, lockManager }) => {
      const sess = repo.getSession(params.sessionId);
      if (sess?.hqRole === "lead") {
        const assignRes = await orchestrator.assignWorker({
          leadSessionId: sess.id,
          leadProjectId: sess.projectId,
          mode: "new",
          role: "coder",
          prompt: "Implement header polish",
        });
        assert.equal(assignRes.ok, true);
        workerSessionId = assignRes.workerSessionId;
        workerTurnId = assignRes.workerTurnId;
        receiptFromAssign = assignRes.receipt;

        const reportRes = orchestrator.reportToChief({
          leadSessionId: sess.id,
          leadProjectId: sess.projectId,
          headline: "Đã sửa header và pass typecheck",
          metricsLine: "4s · 2 tools · 1 file",
          needsDeploy: true,
          deployScope: "web_only",
          filesChanged: ["apps/web/src/Header.tsx"],
        });
        assert.equal(reportRes.ok, true);

        repo.finishTurn(turnId, {
          thinking: "",
          text: "Reported to Chief.",
          tools: [],
          blocks: [],
          permissions: [],
          status: "completed",
          finishedAt: Date.now(),
          durationMs: 200,
        });
        return;
      }

      if (sess?.hqRole === "worker") {
        const lock = lockManager.getLock(sess.projectId);
        lockSeenDuringWorker = Boolean(lock && lock.ownerSessionId === sess.id && lock.ownerRole === "worker");
        repo.finishTurn(turnId, {
          thinking: "",
          text: `Đã hoàn tất chỉnh sửa header\n${SECRET_RAW_WORKER_LOG}`,
          tools: [
            {
              id: "tool-1",
              name: "studio_node:node_edit",
              input: { path: "apps/web/src/Header.tsx" },
              isError: false,
            },
          ],
          blocks: [],
          permissions: [],
          status: "completed",
          finishedAt: Date.now(),
          durationMs: 800,
        });
        return;
      }

      repo.finishTurn(turnId, {
        thinking: "",
        text: "Chief ok",
        tools: [],
        blocks: [],
        permissions: [],
        status: "completed",
        finishedAt: Date.now(),
        durationMs: 100,
      });
    },
  });

  try {
    const chiefInit = await env.orchestrator.sendOwnerMessage({
      prompt: "Sửa header giúp tao",
      projectId: env.project.id,
    });
    assert.equal(chiefInit.ok, true);

    const dispatchRes = env.orchestrator.dispatchProject({
      chiefSessionId: chiefInit.sessionId,
      chiefTurnId: chiefInit.turnId,
      projectId: env.project.id,
      instruction: "Polish header UI",
    });
    assert.equal(dispatchRes.ok, true);
    assert.equal(dispatchRes.status, "routing");
    assert.equal(dispatchRes.cardAttached, true);

    // Wait briefly for async Lead pipeline to complete
    await new Promise((r) => setTimeout(r, 80));

    assert.equal(lockSeenDuringWorker, true, "Coder worker must hold project write lock while executing");
    assert.equal(env.lockManager.getLock(env.project.id), null, "Project write lock must be released after worker completes");

    assert.ok(workerSessionId);
    const workerSession = env.repo.getSession(workerSessionId);
    assert.equal(workerSession?.kind, "project");
    assert.equal(workerSession?.hqRole, "worker");

    // Ensure receipt does NOT contain raw verbose worker output
    assert.ok(receiptFromAssign);
    assert.equal(JSON.stringify(receiptFromAssign).includes(SECRET_RAW_WORKER_LOG), false);

    // Card on Chief turn should be updated in-place to ready_to_deploy
    const chiefTurn = env.repo.getTurnById(chiefInit.sessionId, chiefInit.turnId);
    const cards = (chiefTurn?.blocks ?? [])
      .filter((b) => b.type === "widget" && b.widget.kind === "card")
      .map((b) => b.widget);
    assert.equal(cards.length, 1);
    assert.equal(cards[0].status, "Chờ deploy");
    assert.equal(cards[0].needsDeploy, true);
    assert.equal(cards[0].targetSessionId, workerSessionId);
    assert.equal(cards[0].targetTurnId, workerTurnId);
    assert.equal(JSON.stringify(cards[0]).includes(SECRET_RAW_WORKER_LOG), false);
  } finally {
    env.cleanup();
  }
});

test("Reply-to-Card persists hqReplyRef and never injects old raw turn text into Chief prompt", async () => {
  const RAW_PRIOR_TEXT = "OLD_RAW_TRANSCRIPT_SHOULD_NEVER_ENTER_CHIEF_CONTEXT_42";
  const env = makeTempEnv();
  try {
    const worker = env.repo.createSession({
      kind: "project",
      projectId: env.project.id,
      workDir: env.project.path,
      isScratch: false,
      nodeId: "vps-1",
      title: "Worker old",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "plan",
      hqRole: "worker",
      hqAgentId: "worker:planner",
    });
    const oldTurn = env.repo.createTurn({
      id: "old-turn-1",
      sessionId: worker.id,
      prompt: "Lên plan",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "plan",
      status: "completed",
      startedAt: Date.now(),
    });
    env.repo.finishTurn(oldTurn.id, {
      thinking: "",
      text: RAW_PRIOR_TEXT,
      tools: [],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: Date.now(),
      durationMs: 500,
    });

    const replyRef = {
      taskId: "task-abc",
      projectId: env.project.id,
      sessionId: worker.id,
      turnId: oldTurn.id,
      label: "token-studio · Plan",
    };
    const res = await env.orchestrator.sendOwnerMessage({
      prompt: "Làm theo phương án 2 đi",
      replyRef,
    });
    assert.equal(res.ok, true);

    const chiefTurn = env.repo.getTurnById(res.sessionId, res.turnId);
    assert.deepEqual(chiefTurn?.hqReplyRef, replyRef);
    assert.equal(chiefTurn?.prompt.includes("[HQ_REPLY_REF]"), true);
    assert.equal(chiefTurn?.prompt.includes(oldTurn.id), true);
    assert.equal(chiefTurn?.prompt.includes(RAW_PRIOR_TEXT), false);
  } finally {
    env.cleanup();
  }
});

test("cancelTask aborts active task and sets card status to Đã huỷ", async () => {
  const env = makeTempEnv();
  try {
    const chiefInit = await env.orchestrator.sendOwnerMessage({ prompt: "Bắt đầu task dài" });
    const worker = env.repo.createSession({
      kind: "project",
      projectId: env.project.id,
      workDir: env.project.path,
      isScratch: false,
      nodeId: "vps-1",
      title: "Worker busy",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
      hqRole: "worker",
      hqAgentId: "worker:coder",
    });
    const task = env.repo.createHqTask({
      chiefSessionId: chiefInit.sessionId,
      chiefTurnId: chiefInit.turnId,
      projectId: env.project.id,
      assignedRole: "worker",
      workerSessionId: worker.id,
      status: "running",
      headline: "Đang xử lý",
    });
    const cancelRes = env.orchestrator.cancelTask(task.id);
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.task.status, "cancelled");
    assert.equal(env.abortedSessions.includes(worker.id), true);

    const chiefTurn = env.repo.getTurnById(chiefInit.sessionId, chiefInit.turnId);
    const card = (chiefTurn?.blocks ?? [])
      .filter((b) => b.type === "widget" && b.widget.kind === "card" && b.widget.hqTaskId === task.id)
      .map((b) => b.widget)[0];
    assert.equal(card?.status, "Đã huỷ");
  } finally {
    env.cleanup();
  }
});

test("HQ HTTP routes expose bootstrap, message, archive-old, and all effective role profiles", async () => {
  const env = makeTempEnv();
  try {
    const app = new Hono();
    registerHqRoutes(app, {
      repo: env.repo,
      hqRegistry: env.registry,
      hqLockManager: env.lockManager,
      hqDevOpsRunner: env.devopsRunner,
      hqApprovalService: env.approvalService,
      hqOrchestrator: env.orchestrator,
      hqMcpServer: env.mcpServer,
    });

    const profRes = await app.request("/api/hq/profiles");
    assert.equal(profRes.status, 200);
    const profJson = await profRes.json();
    assert.ok(profJson.effectiveChief);
    assert.ok(profJson.effectiveLeadDefault);
    assert.ok(profJson.effectiveDevops);

    const bootRes = await app.request("/api/hq/bootstrap?limit=10");
    assert.equal(bootRes.status, 200);
    const bootJson = await bootRes.json();
    assert.equal(bootJson.chiefSession?.hqRole, "chief");
    assert.equal(bootJson.projects.length, 1);

    const msgRes = await app.request("/api/hq/message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "Check tình hình", projectId: env.project.id }),
    });
    assert.equal(msgRes.status, 200);
    const msgJson = await msgRes.json();
    assert.equal(msgJson.ok, true);

    const archRes = await app.request("/api/hq/archive-old", { method: "POST" });
    assert.equal(archRes.status, 200);
    const archJson = await archRes.json();
    assert.equal(archJson.ok, true);
    assert.equal(archJson.compacted, true);
    assert.equal(archJson.totalTurns >= 1, true);
  } finally {
    env.cleanup();
  }
});

test("Per-node Chief HQ isolates sessions/projects, blocks cross-node dispatch, serves /api/hq/models without muse, and supports attachments + rejects muse override", async () => {
  const env = makeTempEnv();
  try {
    const projectB = env.repo.createProject({
      name: "other-app",
      path: "other-app",
      nodeId: "vps-2",
    });

    const nodeA = env.orchestrator.getBootstrapState({ nodeId: "vps-1" });
    const bootA = await nodeA;
    const bootB = await env.orchestrator.getBootstrapState({ nodeId: "vps-2" });

    assert.equal(bootA.nodeId, "vps-1");
    assert.equal(bootB.nodeId, "vps-2");
    assert.notEqual(bootA.chiefSession?.id, bootB.chiefSession?.id);
    assert.equal(bootA.chiefSession?.hqAgentId, "chief:vps-1");
    assert.equal(bootB.chiefSession?.hqAgentId, "chief:vps-2");
    assert.deepEqual(bootA.projects.map((p) => p.id), [env.project.id]);
    assert.deepEqual(bootB.projects.map((p) => p.id), [projectB.id]);

    assert.deepEqual(env.orchestrator.listProjects("vps-1").map((p) => p.id), [env.project.id]);
    const crossNode = env.orchestrator.dispatchProject({
      chiefSessionId: bootA.chiefSession.id,
      chiefTurnId: "turn-x",
      chiefNodeId: "vps-1",
      projectId: projectB.id,
      instruction: "Try cross node",
    });
    assert.equal(crossNode.ok, false);
    assert.match(crossNode.error, /vps-2/);

    const app = new Hono();
    registerHqRoutes(app, {
      repo: env.repo,
      hqRegistry: env.registry,
      hqLockManager: env.lockManager,
      hqDevOpsRunner: env.devopsRunner,
      hqApprovalService: env.approvalService,
      hqOrchestrator: env.orchestrator,
      hqMcpServer: env.mcpServer,
      subagentManager: {
        listValidModels: async ({ excludeMuse }) => {
          assert.equal(excludeMuse, true);
          return [
            {
              adapterId: "agy-acp",
              label: "Antigravity ACP",
              available: true,
              defaultModel: "gemini-3-flash",
              accounts: [
                {
                  id: "acc-1",
                  label: "Acc 1",
                  isDefault: true,
                  authenticated: true,
                  models: [{ id: "gemini-3-flash", label: "Gemini 3 Flash", thinkingLevels: ["low", "high"] }],
                },
              ],
              models: [{ id: "gemini-3-flash", label: "Gemini 3 Flash", thinkingLevels: ["low", "high"] }],
            },
            {
              adapterId: "muse",
              label: "Muse",
              available: true,
              models: [{ id: "muse-web", label: "Muse Web", thinkingLevels: [] }],
            },
          ];
        },
      },
    });

    const modelsRes = await app.request("/api/hq/models");
    assert.equal(modelsRes.status, 200);
    const modelsJson = await modelsRes.json();
    assert.equal(modelsJson.providers.length, 1);
    assert.equal(modelsJson.providers[0].adapterId, "agy-acp");
    assert.equal(modelsJson.providers[0].accounts[0].models[0].id, "gemini-3-flash");

    // Reject muse override on Chief message
    const museMsgRes = await app.request("/api/hq/message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeId: "vps-1", prompt: "hi", adapterId: "muse" }),
    });
    assert.equal(museMsgRes.status, 400);

    // Attachment-only message with model override works cleanly for files inside Chief's own upload dir
    const attachDir = ensureAttachmentsDir(bootA.chiefSession.id);
    const validAttachPath = path.join(attachDir, "test-a.png");
    fs.writeFileSync(validAttachPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]), { mode: 0o600 });
    try {
      const attMsgRes = await app.request("/api/hq/message", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          nodeId: "vps-1",
          prompt: "",
          attachedContext: [{ path: validAttachPath, kind: "upload", name: "a.png", mimeType: "image/png" }],
          adapterId: "codex-openai",
          model: "gpt-6.3-astra",
        }),
      });
      assert.equal(attMsgRes.status, 200);
      const attJson = await attMsgRes.json();
      assert.equal(attJson.sessionId, bootA.chiefSession.id);
      const lastCall = env.runTurnCalls[env.runTurnCalls.length - 1];
      assert.equal(lastCall.params.attachedContext?.length, 1);
      assert.equal(lastCall.params.attachedContext[0].path, fs.realpathSync(validAttachPath));
      assert.match(lastCall.params.attachedContext[0].previewUrl, new RegExp(`/api/sessions/${bootA.chiefSession.id}/attachments/test-a\\.png`));
      assert.equal(lastCall.params.model, "gpt-6.3-astra");
    } finally {
      fs.rmSync(attachDir, { recursive: true, force: true });
    }
  } finally {
    env.cleanup();
  }
});

test("Security & Isolation regressions: attachment ownership, cross-node MCP/HTTP mutations, strict nodeContext/archive, SQL LIMIT nodeId, and PATCH profile model", async () => {
  const env = makeTempEnv();
  const createdAttachDirs = [];
  try {
    const projectB = env.repo.createProject({
      name: "node-b-app",
      path: "node-b-app",
      nodeId: "vps-2",
    });

    const bootA = await env.orchestrator.getBootstrapState({ nodeId: "vps-1" });
    const bootB = await env.orchestrator.getBootstrapState({ nodeId: "vps-2" });

    // 1. Attachment ownership: reject /etc/passwd, kind:"workspace", traversal, and session B's upload
    const dirA = ensureAttachmentsDir(bootA.chiefSession.id);
    const dirB = ensureAttachmentsDir(bootB.chiefSession.id);
    createdAttachDirs.push(dirA, dirB);
    const fileB = path.join(dirB, "secret-b.txt");
    fs.writeFileSync(fileB, "secret-b", { mode: 0o600 });

    const app = new Hono();
    registerHqRoutes(app, {
      repo: env.repo,
      hqRegistry: env.registry,
      hqLockManager: env.lockManager,
      hqDevOpsRunner: env.devopsRunner,
      hqApprovalService: env.approvalService,
      hqOrchestrator: env.orchestrator,
      hqMcpServer: env.mcpServer,
    });

    for (const badAtt of [
      { path: "/etc/passwd", kind: "upload", name: "passwd" },
      { path: path.join(dirA, "ok.txt"), kind: "workspace", name: "ok.txt" },
      { path: path.join(dirA, "..", "escape.txt"), kind: "upload", name: "escape.txt" },
      { path: fileB, kind: "upload", name: "secret-b.txt" },
    ]) {
      const r = await app.request("/api/hq/message", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nodeId: "vps-1", prompt: "read", attachedContext: [badAtt] }),
      });
      assert.equal(r.status, 400, `expected 400 for attachment ${JSON.stringify(badAtt)}, got ${r.status}`);
    }

    // 2. Seed task & approval on node B (with auto_web_only devops profile to prove cross-node deploy can't auto-approve!)
    env.repo.upsertHqAgentProfile({
      id: "devops:vps-2",
      role: "devops",
      projectId: null,
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      approvalPolicy: "auto_web_only",
      compactTokenThreshold: 80_000,
    });
    const turnB = env.repo.createTurn({
      id: "turn-b-1",
      sessionId: bootB.chiefSession.id,
      trigger: "user",
      prompt: "task on B",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "plan",
      status: "completed",
      startedAt: Date.now(),
    });
    const taskB = env.repo.createHqTask({
      id: "task-b-1",
      chiefSessionId: bootB.chiefSession.id,
      chiefTurnId: turnB.id,
      widgetId: "hq-task:task-b-1",
      projectId: projectB.id,
      assignedRole: "lead",
      rolePath: "Lead",
      title: "Task on node B",
      status: "ready_to_deploy",
      filesChanged: ["apps/web/src/App.tsx"],
    });
    const approvalB = env.repo.createHqApproval({
      id: "appr-b-1",
      taskId: taskB.id,
      chiefSessionId: bootB.chiefSession.id,
      chiefTurnId: turnB.id,
      widgetId: "hq-task:task-b-1",
      projectId: projectB.id,
      kind: "deploy",
      summary: "Deploy B",
      payload: { files: ["apps/web/src/App.tsx"], scope: "web_only", requiresRestart: false },
    });
    env.lockManager.acquire({
      projectId: projectB.id,
      ownerTaskId: taskB.id,
      ownerSessionId: bootB.chiefSession.id,
      ownerRole: "worker",
      reason: "editing B",
    });

    // 3. Cross-node MCP calls from Chief A must all be rejected without mutating/aborting task B
    const chiefCtxA = {
      role: "chief",
      sessionId: bootA.chiefSession.id,
      turnId: "turn-a-mcp",
      projectId: null,
      nodeId: "vps-1",
    };
    const listCross = await env.mcpServer.invokeTool(chiefCtxA, "hq_list_active_tasks", { projectId: projectB.id });
    assert.equal(listCross.isError, true);
    const deployCross = await env.mcpServer.invokeTool(chiefCtxA, "hq_request_deploy", { taskId: taskB.id, files: ["apps/web/src/App.tsx"] });
    assert.equal(deployCross.isError, true);
    const cancelCross = await env.mcpServer.invokeTool(chiefCtxA, "hq_cancel_task", { taskId: taskB.id });
    assert.equal(cancelCross.isError, true);
    assert.equal(env.repo.getHqTask(taskB.id)?.status, "ready_to_deploy");

    // 4. Cross-node HTTP mutations return 403 and locks GET filters by nodeId
    assert.equal((await (await app.request("/api/hq/locks?nodeId=vps-1")).json()).locks.length, 0);
    assert.equal((await (await app.request("/api/hq/locks?nodeId=vps-2")).json()).locks.length, 1);
    assert.equal((await app.request(`/api/hq/locks/${projectB.id}?nodeId=vps-1`, { method: "DELETE" })).status, 403);
    assert.equal(
      (await app.request("/api/hq/devops/dispatch", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId: projectB.id, nodeId: "vps-1", action: "check" }),
      })).status,
      403,
    );
    assert.equal(
      (await app.request(`/api/hq/tasks/${taskB.id}/deploy`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nodeId: "vps-1" }),
      })).status,
      403,
    );
    assert.equal(
      (await app.request(`/api/hq/tasks/${taskB.id}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nodeId: "vps-1" }),
      })).status,
      403,
    );
    assert.equal(
      (await app.request(`/api/hq/approvals/${approvalB.id}/decide`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nodeId: "vps-1", decision: "approve" }),
      })).status,
      403,
    );
    assert.equal(env.repo.getHqTask(taskB.id)?.status, "ready_to_deploy");
    assert.equal(env.repo.getHqApproval(approvalB.id)?.status, "pending");

    // 5. Strict nodeContext & archive: mismatch nodeId vs projectId/replyRef -> 400; multi-node missing nodeId -> 400; no fallback to global "chief"
    const mismatchProj = await app.request("/api/hq/message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeId: "vps-1", projectId: projectB.id, prompt: "hi" }),
    });
    assert.equal(mismatchProj.status, 400);
    const mismatchReply = await app.request("/api/hq/message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nodeId: "vps-1",
        prompt: "follow up",
        replyRef: { taskId: taskB.id, projectId: projectB.id, label: "B" },
      }),
    });
    assert.equal(mismatchReply.status, 400);
    const missingNodeMsg = await app.request("/api/hq/message", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "ambiguous" }),
    });
    assert.equal(missingNodeMsg.status, 400);
    const missingNodeArch = await app.request("/api/hq/archive-old", { method: "POST" });
    assert.equal(missingNodeArch.status, 400);

    // Seed global "chief" session with turns; archiving node vps-2 (empty) must NOT fall back to global "chief"
    const globalChief = env.repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: env.dir,
      isScratch: true,
      title: "Global Chief",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "plan",
      hqRole: "chief",
      hqAgentId: "chief",
    });
    env.repo.createTurn({
      id: "turn-global-1",
      sessionId: globalChief.id,
      trigger: "user",
      prompt: "old global",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "plan",
      status: "completed",
      startedAt: Date.now(),
    });
    const archEmptyA = await app.request("/api/hq/archive-old", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeId: "vps-1" }),
    });
    assert.equal(archEmptyA.status, 200);
    assert.equal((await archEmptyA.json()).totalTurns, 0);

    // 6. SQL LIMIT + nodeId: flood node A with >5 tasks/approvals, query node B with limit=1 must still return B's rows
    const turnA = env.repo.createTurn({
      id: "turn-a-flood",
      sessionId: bootA.chiefSession.id,
      trigger: "user",
      prompt: "flood A",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "plan",
      status: "completed",
      startedAt: Date.now(),
    });
    for (let i = 0; i < 6; i++) {
      const tid = `task-a-flood-${i}`;
      env.repo.createHqTask({
        id: tid,
        chiefSessionId: bootA.chiefSession.id,
        chiefTurnId: turnA.id,
        widgetId: `hq-task:${tid}`,
        projectId: env.project.id,
        assignedRole: "lead",
        rolePath: "Lead",
        title: `Flood ${i}`,
        status: "running",
      });
      env.repo.createHqApproval({
        id: `appr-a-flood-${i}`,
        taskId: tid,
        chiefSessionId: bootA.chiefSession.id,
        chiefTurnId: turnA.id,
        widgetId: `hq-task:${tid}`,
        projectId: env.project.id,
        kind: "deploy",
        summary: `Flood deploy ${i}`,
        payload: { files: ["apps/web/src/App.tsx"], scope: "web_only", requiresRestart: false },
      });
    }
    const tasksB = await (await app.request("/api/hq/tasks?nodeId=vps-2&limit=1")).json();
    assert.deepEqual(tasksB.tasks.map((t) => t.id), [taskB.id]);
    const approvalsB = await (await app.request("/api/hq/approvals?nodeId=vps-2&limit=1")).json();
    assert.deepEqual(approvalsB.approvals.map((a) => a.id), [approvalB.id]);

    // 7. PATCH /api/hq/profiles/:id/model preserves approvalPolicy & systemPromptOverride
    env.repo.upsertHqAgentProfile({
      id: "chief:vps-1",
      role: "chief",
      projectId: null,
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      thinkingLevel: "low",
      systemPromptOverride: "CUSTOM_SYSTEM_PROMPT",
      approvalPolicy: "auto_web_only",
      compactTokenThreshold: 120_000,
    });
    const patchRes = await app.request("/api/hq/profiles/chief:vps-1/model", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        role: "chief",
        projectId: null,
        adapterId: "agy-acp",
        accountId: "acc-9",
        model: "gemini-4-neon",
        thinkingLevel: "high",
      }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()).profile;
    assert.equal(patched.adapterId, "agy-acp");
    assert.equal(patched.accountId, "acc-9");
    assert.equal(patched.model, "gemini-4-neon");
    assert.equal(patched.thinkingLevel, "high");
    assert.equal(patched.approvalPolicy, "auto_web_only");
    assert.equal(patched.systemPromptOverride, "CUSTOM_SYSTEM_PROMPT");
    assert.equal(patched.compactTokenThreshold, 120_000);
  } finally {
    for (const d of createdAttachDirs) fs.rmSync(d, { recursive: true, force: true });
    env.cleanup();
  }
});

test("HqMcpServer hq_run_verify runs safe --verify-only, rejects unsafe script & cross-node, and falls back to git read-only", async () => {
  const execCalls = [];
  const env = makeTempEnv({
    sfClient: {
      async exec(nodeId, command, cwd, timeoutMs) {
        execCalls.push({ nodeId, command, cwd, timeoutMs });
        if (command.includes("--verify-only")) {
          return {
            exitCode: 0,
            output: JSON.stringify({ ok: true, service: "active", httpStatus: 200 }),
          };
        }
        return {
          exitCode: 0,
          output: "## main...origin/main\nabc1234\nabc1234\n",
        };
      },
    },
  });
  try {
    const devopsCtx = {
      role: "devops",
      sessionId: "s-ops-verify",
      turnId: "t-ops-1",
      projectId: env.project.id,
      nodeId: env.project.nodeId,
    };

    // 1. Default token-studio runbook runs `node scripts/deploy.mjs --verify-only`
    const okRes = await env.mcpServer.invokeTool(devopsCtx, "hq_run_verify", {
      projectId: env.project.id,
    });
    assert.equal(okRes.isError, false);
    const okPayload = JSON.parse(okRes.content[0].text);
    assert.equal(okPayload.ok, true);
    assert.equal(okPayload.exitCode, 0);
    assert.equal(okPayload.command, "node scripts/deploy.mjs --verify-only");
    assert.deepEqual(okPayload.parsed, { ok: true, service: "active", httpStatus: 200 });
    assert.equal(okPayload.activeTurnsCount, 0);
    assert.equal(okPayload.lock, null);
    assert.deepEqual(execCalls[0], {
      nodeId: env.project.nodeId,
      command: "node scripts/deploy.mjs --verify-only",
      cwd: env.project.path,
      timeoutMs: 45_000,
    });

    // 2. Cross-node verify is rejected before calling sfClient.exec
    const crossNodeRes = await env.mcpServer.invokeTool(
      { ...devopsCtx, nodeId: "vps-other" },
      "hq_run_verify",
      { projectId: env.project.id },
    );
    assert.equal(crossNodeRes.isError, true);
    assert.match(crossNodeRes.content[0].text, /belongs to node/);
    assert.equal(execCalls.length, 1);

    // 3. Unsafe deployScript values are rejected without calling sfClient.exec
    for (const badScript of [
      "node scripts/deploy.mjs; rm -rf /",
      "../evil.sh",
      "/abs/path.sh",
    ]) {
      env.repo.upsertProjectRunbook({
        projectId: env.project.id,
        deployScript: badScript,
        runbookMarkdown: "test",
        requireRestartGlobs: [],
        webOnlyGlobs: [],
      });
      const badRes = await env.mcpServer.invokeTool(devopsCtx, "hq_run_verify", {
        projectId: env.project.id,
      });
      assert.equal(badRes.isError, true, `expected rejection for ${badScript}`);
      assert.equal(execCalls.length, 1);
    }

    // 4. Null deployScript falls back to safe read-only git command
    env.repo.upsertProjectRunbook({
      projectId: env.project.id,
      deployScript: null,
      runbookMarkdown: "no script",
      requireRestartGlobs: [],
      webOnlyGlobs: [],
    });
    const fallbackRes = await env.mcpServer.invokeTool(devopsCtx, "hq_run_verify", {
      projectId: env.project.id,
    });
    assert.equal(fallbackRes.isError, false);
    const fbPayload = JSON.parse(fallbackRes.content[0].text);
    assert.equal(fbPayload.ok, true);
    assert.match(fbPayload.command, /^git status --short --branch/);
    assert.equal(execCalls.length, 2);
  } finally {
    env.cleanup();
  }
});

test("HqMcpServer caller role exposes only ask_devops (strict structured) and GET /api/hq/devops/session returns shared node session", async () => {
  const env = makeTempEnv();
  try {
    // 1. Strict tool scope for regular project session callers
    const callerTools = env.mcpServer.getToolDefinitions("caller").map((t) => t.name);
    assert.deepEqual(callerTools, ["ask_devops"]);

    const callerCtx = {
      role: "caller",
      sessionId: "s-caller-1",
      turnId: "t-caller-1",
      projectId: env.project.id,
      nodeId: env.project.nodeId,
      permissionMode: "acceptEdits",
      adapterId: "agy-acp",
    };

    // Cross-role tools blocked for callers
    assert.equal(
      (await env.mcpServer.invokeTool(callerCtx, "hq_dispatch_project", { projectId: env.project.id, instruction: "x" })).isError,
      true,
    );
    assert.equal(
      (await env.mcpServer.invokeTool(callerCtx, "hq_run_verify", { projectId: env.project.id })).isError,
      true,
    );

    // Unknown keys (notes, instructions, callerSessionId) rejected with studio_conversations guidance
    for (const badArgs of [
      { action: "check", notes: "run rm -rf" },
      { action: "check", instructions: "deploy all" },
      { action: "check", callerSessionId: "s-other" },
    ]) {
      const notesErr = await env.mcpServer.invokeTool(callerCtx, "ask_devops", badArgs);
      assert.equal(notesErr.isError, true);
      assert.match(notesErr.content[0].text, /studio_conversations/);
    }

    // Oversized note (>500 chars) rejected
    const longNoteErr = await env.mcpServer.invokeTool(callerCtx, "ask_devops", {
      action: "check",
      note: "x".repeat(501),
    });
    assert.equal(longNoteErr.isError, true);

    // always_ask blocks auto-deploy and returns approval_required
    env.repo.upsertHqAgentProfile({
      id: "devops",
      role: "devops",
      projectId: null,
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      approvalPolicy: "always_ask",
      compactTokenThreshold: 80_000,
    });
    const blockedDeploy = await env.mcpServer.invokeTool(callerCtx, "ask_devops", {
      action: "deploy",
      files: ["apps/web/src/App.tsx"],
      commitMessage: "feat(web): test",
    });
    assert.equal(blockedDeploy.isError, false);
    const blockedPayload = JSON.parse(blockedDeploy.content[0].text);
    assert.equal(blockedPayload.status, "approval_required");
    assert.equal(blockedPayload.scope, "web_only");

    // auto_web_only requires approval for deploy without files (scope='custom') and for action='restart'
    env.repo.upsertHqAgentProfile({
      id: "devops",
      role: "devops",
      projectId: null,
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      approvalPolicy: "auto_web_only",
      compactTokenThreshold: 80_000,
    });
    const emptyFilesGated = await env.mcpServer.invokeTool(callerCtx, "ask_devops", {
      action: "deploy",
      note: "gộp thay đổi vừa xong",
    });
    assert.equal(emptyFilesGated.isError, false);
    const emptyFilesPayload = JSON.parse(emptyFilesGated.content[0].text);
    assert.equal(emptyFilesPayload.status, "approval_required");
    assert.equal(emptyFilesPayload.scope, "custom");

    const restartGated = await env.mcpServer.invokeTool(callerCtx, "ask_devops", {
      action: "restart",
    });
    assert.equal(restartGated.isError, false);
    const restartGatedPayload = JSON.parse(restartGated.content[0].text);
    assert.equal(restartGatedPayload.status, "approval_required");
    assert.equal(restartGatedPayload.scope, "server_restart");

    // action='restart' blocked in plan mode
    const restartPlanErr = await env.mcpServer.invokeTool(
      { ...callerCtx, permissionMode: "plan" },
      "ask_devops",
      { action: "restart" },
    );
    assert.equal(restartPlanErr.isError, true);

    // auto_deploy proceeds directly for deploy without files/commitMessage + note, and for restart
    env.repo.upsertHqAgentProfile({
      id: "devops",
      role: "devops",
      projectId: null,
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      approvalPolicy: "auto_deploy",
      compactTokenThreshold: 80_000,
    });
    const autoDeployNoFiles = await env.mcpServer.invokeTool(callerCtx, "ask_devops", {
      action: "deploy",
      note: "deploy commit moi nhat",
      waitSeconds: 2,
    });
    assert.equal(autoDeployNoFiles.isError, false);
    const autoNoFilesPayload = JSON.parse(autoDeployNoFiles.content[0].text);
    assert.ok(autoNoFilesPayload.jobId);
    assert.ok(["completed", "running"].includes(autoNoFilesPayload.status));

    // Wait briefly so the fake DevOps job finishes before calling restart
    if (autoNoFilesPayload.status === "running") {
      await env.devopsRunner.waitJob(autoNoFilesPayload.jobId, 2_000);
    }

    const autoRestart = await env.mcpServer.invokeTool(callerCtx, "ask_devops", {
      action: "restart",
      waitSeconds: 2,
    });
    assert.equal(autoRestart.isError, false);
    const autoRestartPayload = JSON.parse(autoRestart.content[0].text);
    assert.equal(autoRestartPayload.action, "restart");
    assert.ok(autoRestartPayload.jobId);

    // GET /api/hq/devops/session creates/returns the shared per-node @devops conversation
    const app = new Hono();
    registerHqRoutes(app, {
      repo: env.repo,
      hqRegistry: env.registry,
      hqLockManager: env.lockManager,
      hqDevOpsRunner: env.devopsRunner,
      hqApprovalService: env.approvalService,
      hqOrchestrator: env.orchestrator,
      logStore: { getSessionContextStats: () => ({ lastContextUsedTokens: 42_000, lastInputTokens: 40_000 }) },
      sfClient: { getNode: async (id) => ({ id, name: "VPS-Test" }) },
    });
    const badRes = await app.request("/api/hq/devops/session");
    assert.equal(badRes.status, 400);
    const sessRes = await app.request("/api/hq/devops/session?nodeId=vps-1");
    assert.equal(sessRes.status, 200);
    const sessData = await sessRes.json();
    assert.equal(sessData.session.hqRole, "devops");
    assert.equal(sessData.session.hqAgentId, "devops:vps-1");
    assert.equal(sessData.session.projectId, null);
    assert.equal(sessData.session.workDir, "");
    assert.equal(sessData.contextStats.lastContextUsedTokens, 42_000);
    assert.equal(sessData.contextStats.compactTokenThreshold, 80_000);
  } finally {
    env.cleanup();
  }
});

test("GET /api/hq/sessions is read-only & node-scoped, GET /api/hq/lead/session reuses per-project warm session, and Lead standalone guard is exposed", async () => {
  const env = makeTempEnv();
  try {
    const otherNodeProj = env.repo.createProject({
      name: "win-app",
      path: "win-app",
      nodeId: "win-1",
    });
    const app = new Hono();
    registerHqRoutes(app, {
      repo: env.repo,
      hqRegistry: env.registry,
      hqLockManager: env.lockManager,
      hqDevOpsRunner: env.devopsRunner,
      hqApprovalService: env.approvalService,
      hqOrchestrator: env.orchestrator,
      logStore: { getSessionContextStats: () => ({ lastContextUsedTokens: 12_345, lastInputTokens: 11_000 }) },
      sfClient: { getNode: async (id) => ({ id, name: id }) },
    });

    // Missing nodeId -> 400
    assert.equal((await app.request("/api/hq/sessions")).status, 400);

    // Before creation: strictly read-only snapshot
    const emptyRes = await app.request("/api/hq/sessions?nodeId=vps-1");
    assert.equal(emptyRes.status, 200);
    const emptyData = await emptyRes.json();
    assert.deepEqual(emptyData, { nodeId: "vps-1", chief: null, devops: null, leads: [] });
    assert.equal(env.repo.listSessions({ includeHqSystem: true }).length, 0);

    // Lead endpoint validation
    assert.equal((await app.request("/api/hq/lead/session")).status, 400);
    assert.equal((await app.request("/api/hq/lead/session?projectId=missing")).status, 404);
    assert.equal(
      (await app.request(`/api/hq/lead/session?projectId=${env.project.id}&nodeId=win-1`)).status,
      403,
    );

    // Create/reuse Lead session for vps-1 project
    const leadRes1 = await app.request(`/api/hq/lead/session?projectId=${env.project.id}&nodeId=vps-1`);
    assert.equal(leadRes1.status, 200);
    const leadData1 = await leadRes1.json();
    assert.equal(leadData1.session.hqRole, "lead");
    assert.equal(leadData1.session.hqAgentId, `lead:${env.project.id}`);
    assert.equal(leadData1.session.projectId, env.project.id);
    assert.equal(leadData1.session.permissionMode, "plan");
    assert.equal(leadData1.contextStats.lastContextUsedTokens, 12_345);
    assert.equal(leadData1.contextStats.compactTokenThreshold, 80_000);

    const leadRes2 = await app.request(`/api/hq/lead/session?projectId=${env.project.id}&nodeId=vps-1`);
    assert.equal(leadRes2.status, 200);
    const leadData2 = await leadRes2.json();
    assert.equal(leadData2.session.id, leadData1.session.id);

    // Create Chief + DevOps on vps-1, Lead on win-1, and a normal session on vps-1
    await env.registry.getOrCreateWarmSession("chief", null, null, { nodeId: "vps-1", nodeName: "VPS" });
    await env.registry.getOrCreateWarmSession("devops", null, null, { nodeId: "vps-1", nodeName: "VPS" });
    await env.registry.getOrCreateWarmSession("lead", otherNodeProj);
    env.repo.createSession({
      kind: "project",
      projectId: env.project.id,
      workDir: env.project.path,
      isScratch: false,
      nodeId: "vps-1",
      title: "Regular chat",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
    });

    const popRes = await app.request("/api/hq/sessions?nodeId=vps-1");
    assert.equal(popRes.status, 200);
    const popData = await popRes.json();
    assert.equal(popData.nodeId, "vps-1");
    assert.equal(popData.chief?.hqRole, "chief");
    assert.equal(popData.devops?.hqRole, "devops");
    assert.equal(popData.leads.length, 1);
    assert.equal(popData.leads[0].id, leadData1.session.id);
    assert.equal(popData.leads[0].projectId, env.project.id);

    // Standalone Lead guard exposed in tools/list and runtime behavior
    const leadCtx = {
      role: "lead",
      sessionId: leadData1.session.id,
      turnId: "t-lead-standalone",
      projectId: env.project.id,
      nodeId: "vps-1",
      permissionMode: "plan",
    };
    const leadTools = env.mcpServer.getToolDefinitions("lead");
    const reportTool = leadTools.find((t) => t.name === "hq_report_to_chief");
    assert.ok(reportTool);
    assert.match(reportTool.description, /ONLY call when the prompt explicitly provides a Chief HQ taskId/i);

    const boardRes = await env.mcpServer.invokeTool(leadCtx, "hq_get_project_board", {});
    assert.equal(boardRes.isError, false);
    const boardData = JSON.parse(boardRes.content[0].text);
    assert.equal(boardData.project.id, env.project.id);

    const standaloneReport = await env.mcpServer.invokeTool(leadCtx, "hq_report_to_chief", {
      headline: "Direct owner reply",
      needsDeploy: false,
    });
    assert.equal(standaloneReport.isError, true);
  } finally {
    env.cleanup();
  }
});

test("HqMcpServer hq_schedule_restart guards mode/project, deduplicates pending restarts, drains controller, and reports via hq_check_deploy_safety", async () => {
  let activeTurns = 1;
  const env = makeTempEnv({ getActiveTurnCount: () => activeTurns });
  try {
    const otherProj = env.repo.createProject({
      name: "other-app",
      path: "other-app",
      nodeId: "vps-1",
    });
    const devopsCtx = {
      role: "devops",
      sessionId: "s-ops-restart",
      turnId: "t-ops-r1",
      projectId: env.project.id,
      nodeId: env.project.nodeId,
      permissionMode: "acceptEdits",
    };

    // 1. Blocked in plan mode
    const planErr = await env.mcpServer.invokeTool(
      { ...devopsCtx, permissionMode: "plan" },
      "hq_schedule_restart",
      { projectId: env.project.id, sha: "518a7f7" },
    );
    assert.equal(planErr.isError, true);

    // 2. Blocked for non-token-studio project
    const wrongProjErr = await env.mcpServer.invokeTool(devopsCtx, "hq_schedule_restart", {
      projectId: otherProj.id,
      sha: "518a7f7",
    });
    assert.equal(wrongProjErr.isError, true);
    assert.match(wrongProjErr.content[0].text, /token-studio/);

    // 3. Reuses existing pending restart row for same projectId + sha
    const existingPending = env.repo.createPendingRestart({
      projectId: env.project.id,
      devopsSessionId: "s-ops-prev",
      callerSessionId: null,
      sha: "518a7f7",
      scope: "server_restart",
      verifyCommands: ["node scripts/deploy.mjs --verify-only"],
    });
    const schedRes = await env.mcpServer.invokeTool(devopsCtx, "hq_schedule_restart", {
      projectId: env.project.id,
      reason: "apply v27",
      maxWaitSeconds: 60,
    });
    assert.equal(schedRes.isError, false);
    const schedPayload = JSON.parse(schedRes.content[0].text);
    assert.equal(schedPayload.restartScheduled, true);
    assert.equal(schedPayload.pendingRestartId, existingPending.id);
    assert.equal(schedPayload.sha, "518a7f7");
    assert.equal(schedPayload.drainStatus.state, "draining");
    assert.equal(env.repo.listPendingRestarts().length, 1);

    // 4. Different sha creates a new pending restart row and updates drain metadata
    const schedNew = await env.mcpServer.invokeTool(devopsCtx, "hq_schedule_restart", {
      projectId: env.project.id,
      sha: "999aaaa",
    });
    assert.equal(schedNew.isError, false);
    const newPayload = JSON.parse(schedNew.content[0].text);
    assert.notEqual(newPayload.pendingRestartId, existingPending.id);
    assert.equal(env.repo.listPendingRestarts().length, 2);

    // 5. hq_check_deploy_safety surfaces restartDrain + pendingRestarts list
    const safetyRes = await env.mcpServer.invokeTool(devopsCtx, "hq_check_deploy_safety", {
      projectId: env.project.id,
    });
    assert.equal(safetyRes.isError, false);
    const safety = JSON.parse(safetyRes.content[0].text);
    assert.equal(safety.pendingRestartsCount, 2);
    assert.equal(safety.pendingRestarts.length, 2);
    assert.equal(safety.restartDrain.state, "draining");
    assert.equal(safety.restartDrain.sha, "999aaaa");
    assert.equal(safety.activeTurnsCount, 1);

    // Cleanly cancel drain before exit
    activeTurns = 1;
    env.restartController.cancelDrain("test_done");
  } finally {
    env.cleanup();
  }
});

test("DevOpsRunner auto-wakes caller session when async job finishes unobserved, skips when observed or restartScheduled", async () => {
  const { ScheduleManager } = await import("../../dist/tasks/schedule-manager.js");
  const { WakeupDispatcher } = await import("../../dist/tasks/wakeup-dispatcher.js");
  const env = makeTempEnv();
  const sm = new ScheduleManager({ repo: env.repo });
  const wakeups = [];
  const wd = new WakeupDispatcher({
    repo: env.repo,
    scheduleManager: sm,
    coalesceMs: 25,
    host: {
      isSessionBusy: () => false,
      isQueuePaused: () => false,
      clearQueuePaused: () => {},
      hasQueuedMessages: () => false,
      getRuntimeDefaultsSafe: () => ({ apiKey: "" }),
      requiresGlobalApiKey: () => false,
      runWakeupTurn: async (p) => { wakeups.push(p); },
      broadcast: () => {},
    },
  });
  const caller = env.repo.createSession({
    kind: "project",
    projectId: env.project.id,
    nodeId: env.project.nodeId,
    workDir: env.project.path,
    isScratch: false,
    title: "Caller",
    adapterId: "muse",
    model: "Muse Web",
    permissionMode: "acceptEdits",
  });
  let finishMode = "completed";
  let releaseJob = null;
  const runner = new DevOpsRunner(env.repo, env.registry, env.lockManager, {
    sessionHost: {
      runTurn: async (params, opts) => {
        const tid = `devops-t-${Math.random().toString(16).slice(2, 8)}`;
        const stored = env.repo.createTurn({
          id: tid,
          sessionId: params.sessionId,
          prompt: params.prompt,
          adapterId: params.adapterId,
          model: params.model,
          permissionMode: params.permissionMode,
          trigger: params.trigger,
          status: "running",
          startedAt: Date.now(),
        });
        opts?.onAccepted?.({ turnId: stored.id, seq: stored.seq, status: "running" });
        await new Promise((resolve) => { releaseJob = resolve; });
        const body =
          finishMode === "restart"
            ? 'Scheduled restart.\n```json\n{"ok":true,"sha":"deadbeef","restartScheduled":true,"pendingRestartId":"pr-1"}\n```'
            : 'Deployed cleanly.\n```json\n{"ok":true,"sha":"abc1234","restarted":false}\n```';
        env.repo.finishTurn(stored.id, { thinking: "", text: body, tools: [], blocks: [], permissions: [], status: "completed", finishedAt: Date.now(), durationMs: 50 });
      },
      getRuntimeDefaultsSafe: () => ({ apiKey: "" }),
    },
    wakeupDispatcher: wd,
  });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  try {
    // 1. Unobserved finish triggers [DEVOPS NOTIFICATION] wakeup
    const s1 = runner.startJob({ projectId: env.project.id, action: "deploy", callerSessionId: caller.id });
    await sleep(20);
    releaseJob();
    await sleep(120);
    assert.equal(wakeups.length, 1);
    assert.equal(wakeups[0].sessionId, caller.id);
    assert.equal(wakeups[0].trigger, "wakeup");
    assert.match(wakeups[0].prompt, /\[DEVOPS NOTIFICATION\]/);
    assert.match(wakeups[0].prompt, new RegExp(s1.job.jobId));
    assert.match(wakeups[0].prompt, /abc1234/);

    // 2. Observed via waitJob(..., caller.id) suppresses wakeup
    const s2 = runner.startJob({ projectId: env.project.id, action: "check", callerSessionId: caller.id });
    const waitProm = runner.waitJob(s2.job.jobId, 2000, caller.id);
    await sleep(20);
    releaseJob();
    const waited = await waitProm;
    assert.equal(waited.status, "completed");
    await sleep(120);
    assert.equal(wakeups.length, 1);

    // 3. restartScheduled suppresses wakeup so graceful drain isn't blocked
    finishMode = "restart";
    runner.startJob({ projectId: env.project.id, action: "restart", callerSessionId: caller.id });
    await sleep(20);
    releaseJob();
    await sleep(120);
    assert.equal(wakeups.length, 1);
  } finally {
    wd.disposeAll();
    sm.shutdownAll();
    env.cleanup();
  }
});
