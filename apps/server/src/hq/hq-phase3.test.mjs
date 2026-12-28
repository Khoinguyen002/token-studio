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
import { registerHqRoutes } from "../../dist/hq/routes.js";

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
  const devopsRunner = new DevOpsRunner(repo, registry, lockManager, {
    sessionHost: {
      runTurn: async () => undefined,
      getRuntimeDefaultsSafe: () => ({ apiKey: "" }),
    },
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
    countActiveTurns: () => 0,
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
    devopsRunner,
    approvalService,
    orchestrator,
    mcpServer,
    cleanup() {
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
