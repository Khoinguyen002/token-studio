import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { toHqTaskReceipt } from "@studio/protocol";
import {
  closeStudioDatabase,
  openStudioDatabase,
} from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import {
  buildHqApprovalCardWidget,
  buildHqTaskCardWidget,
  evaluateDeployScope,
  HqApprovalService,
  matchesSimpleGlob,
} from "../../dist/hq/approval-service.js";
import { DevOpsRunner } from "../../dist/hq/devops-runner.js";
import { ProjectWriteLockManager } from "../../dist/hq/lock-manager.js";
import { HqRegistryService } from "../../dist/hq/registry.js";

function makeTempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-hq-p2-"));
  const dbPath = path.join(dir, "studio.db");
  const db = openStudioDatabase(dbPath);
  const repo = new StudioRepository(db);
  return {
    dir,
    dbPath,
    db,
    repo,
    cleanup() {
      closeStudioDatabase(db);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("DB migration v26 is idempotent and persists turns.hq_reply_ref_json", () => {
  const ctx = makeTempDb();
  try {
    const verRow = ctx.db.prepare("PRAGMA user_version").get();
    assert.equal(Number(verRow?.user_version), 26);

    closeStudioDatabase(ctx.db);
    const db2 = openStudioDatabase(ctx.dbPath);
    const repo2 = new StudioRepository(db2);
    assert.equal(Number(db2.prepare("PRAGMA user_version").get()?.user_version), 26);

    const sess = repo2.createSession({
      kind: "conversation",
      projectId: null,
      workDir: "/tmp/hq",
      isScratch: true,
      nodeId: "vps-1",
      title: "Chief HQ",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "plan",
      hqRole: "chief",
      hqAgentId: "chief",
    });

    const ref = {
      taskId: "t-1",
      projectId: null,
      sessionId: "s-worker",
      turnId: "turn-w1",
      label: "token-studio · Thinking effort",
    };
    const turn = repo2.createTurn({
      id: "turn-c1",
      sessionId: sess.id,
      prompt: "làm phương án 2 đi",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "plan",
      status: "completed",
      startedAt: Date.now(),
      hqReplyRef: ref,
    });
    assert.deepEqual(turn.hqReplyRef, ref);
    const fetched = repo2.getTurnById(sess.id, turn.id);
    assert.deepEqual(fetched?.hqReplyRef, ref);

    closeStudioDatabase(db2);
    ctx.db = openStudioDatabase(ctx.dbPath);
  } finally {
    ctx.cleanup();
  }
});

test("repo.upsertTurnWidget replaces card in-place without duplicates and getTurnForPeek returns full turn + meta", () => {
  const ctx = makeTempDb();
  try {
    const proj = ctx.repo.createProject({ name: "token-studio", path: "token-studio", nodeId: "vps-1" });
    const worker = ctx.repo.createSession({
      kind: "project",
      projectId: proj.id,
      workDir: proj.path,
      isScratch: false,
      nodeId: "vps-1",
      title: "Worker session",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "acceptEdits",
      hqRole: "worker",
      hqAgentId: "worker:1",
    });
    const turn = ctx.repo.createTurn({
      id: "w-turn-1",
      sessionId: worker.id,
      prompt: "Sửa UI header",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      thinkingLevel: "medium",
      permissionMode: "acceptEdits",
      status: "running",
      startedAt: Date.now(),
    });
    ctx.repo.finishTurn(turn.id, {
      thinking: "",
      text: "Đã sửa xong `SubagentsDrawer.tsx`.\n\n**Chi tiết đầy đủ.**",
      tools: [{ id: "tool-1", name: "node_edit", input: {}, output: "ok", isError: false }],
      blocks: [],
      permissions: [],
      status: "completed",
      finishedAt: Date.now(),
      durationMs: 1234,
    });

    const w1 = {
      id: "hq-task:abc",
      kind: "card",
      cardKind: "hq_task",
      title: "Đang chạy",
      statusTone: "info",
    };
    const w2 = {
      id: "hq-task:abc",
      kind: "card",
      cardKind: "hq_task",
      title: "Hoàn thành",
      statusTone: "success",
    };
    const after1 = ctx.repo.upsertTurnWidget(worker.id, turn.id, w1);
    const after2 = ctx.repo.upsertTurnWidget(worker.id, turn.id, w2);
    assert.equal(after1?.blocks?.length, 1);
    assert.equal(after2?.blocks?.length, 1);
    assert.equal(after2?.blocks?.[0]?.type, "widget");
    if (after2?.blocks?.[0]?.type === "widget") {
      assert.equal(after2.blocks[0].widget.title, "Hoàn thành");
    }

    const peek = ctx.repo.getTurnForPeek(worker.id, turn.id);
    assert.ok(peek);
    assert.equal(peek.projectName, "token-studio");
    assert.equal(peek.nodeId, "vps-1");
    assert.equal(peek.model, "gpt-6.3-astra");
    assert.equal(peek.thinkingLevel, "medium");
    assert.ok(peek.turn.text.includes("Chi tiết đầy đủ."));
    assert.equal(peek.turn.tools.length, 1);
    assert.equal(ctx.repo.getTurnForPeek(worker.id, "missing-turn"), null);
  } finally {
    ctx.cleanup();
  }
});

test("evaluateDeployScope and toHqTaskReceipt enforce safety & compactness", () => {
  assert.equal(matchesSimpleGlob("apps/web/src/App.tsx", "apps/web/**"), true);
  assert.equal(matchesSimpleGlob("apps/server/src/index.ts", "apps/web/**"), false);

  const runbook = {
    requireRestartGlobs: ["apps/server/**", "packages/**"],
    webOnlyGlobs: ["apps/web/**"],
  };
  assert.deepEqual(evaluateDeployScope(["apps/web/src/App.tsx"], runbook), {
    scope: "web_only",
    requiresRestart: false,
    isWebOnly: true,
  });
  assert.deepEqual(evaluateDeployScope(["apps/web/src/App.tsx", "apps/server/src/index.ts"], runbook), {
    scope: "server_restart",
    requiresRestart: true,
    isWebOnly: false,
  });
  assert.deepEqual(evaluateDeployScope(["packages/protocol/src/hq.ts"], runbook), {
    scope: "server_restart",
    requiresRestart: true,
    isWebOnly: false,
  });
  assert.deepEqual(evaluateDeployScope(["services/sf/main.go"], runbook), {
    scope: "sf_binary",
    requiresRestart: true,
    isWebOnly: false,
  });

  const receipt = toHqTaskReceipt({
    id: "t1",
    chiefSessionId: "c1",
    chiefTurnId: "ct1",
    widgetId: "hq-task:t1",
    parentTaskId: null,
    projectId: "p1",
    projectName: "token-studio",
    assignedRole: "worker",
    leadSessionId: null,
    workerSessionId: "ws1",
    workerTurnId: "wt1",
    rolePath: "Lead → Coder",
    status: "ready_to_deploy",
    headline: "x".repeat(300),
    metricsLine: "m".repeat(200),
    filesChanged: Array.from({ length: 30 }, (_, i) => `file-${i}.ts`),
    needsDeploy: true,
    deployScope: "web_only",
    commitSha: null,
    createdAt: 1,
    updatedAt: 2,
  });
  assert.equal(receipt.headline.length, 180);
  assert.equal(receipt.metricsLine?.length, 120);
  assert.equal(receipt.filesChanged?.length, 20);
  assert.equal("text" in receipt, false);
});

test("HqApprovalService covers always_ask, reject + 409 duplicate guard, approve -> deploy, and auto_web_only vs server_restart", async () => {
  const ctx = makeTempDb();
  try {
    const proj = ctx.repo.createProject({ name: "token-studio", path: "token-studio", nodeId: "vps-1" });
    ctx.repo.upsertHqAgentProfile({
      id: "devops",
      role: "devops",
      projectId: null,
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      thinkingLevel: "low",
      approvalPolicy: "always_ask",
      compactTokenThreshold: 80_000,
    });
    const chief = ctx.repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: "/tmp/hq-c",
      isScratch: true,
      nodeId: "vps-1",
      title: "Chief HQ",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "plan",
      hqRole: "chief",
      hqAgentId: "chief",
    });
    const chiefTurn = ctx.repo.createTurn({
      id: "chief-turn-1",
      sessionId: chief.id,
      prompt: "deploy giúp",
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      permissionMode: "plan",
      status: "completed",
      startedAt: Date.now(),
    });

    const lockMgr = new ProjectWriteLockManager(ctx.repo);
    const registry = new HqRegistryService(ctx.repo);
    let deployRuns = 0;
    const runner = new DevOpsRunner(ctx.repo, registry, lockMgr, {
      sessionHost: {
        async runTurn(params, opts) {
          deployRuns += 1;
          const t = ctx.repo.createTurn({
            id: `devops-t-${deployRuns}`,
            sessionId: params.sessionId,
            prompt: params.prompt,
            trigger: params.trigger,
            adapterId: params.adapterId,
            model: params.model,
            permissionMode: params.permissionMode,
            status: "running",
            startedAt: Date.now(),
          });
          opts?.onAccepted?.({ turnId: t.id, seq: t.seq, status: "running" });
          ctx.repo.finishTurn(t.id, {
            thinking: "",
            text: 'Done\n```json\n{"ok":true,"sha":"deadbeef1234","restarted":false}\n```',
            tools: [],
            blocks: [],
            permissions: [],
            status: "completed",
            finishedAt: Date.now(),
            durationMs: 50,
          });
        },
        getRuntimeDefaultsSafe: () => ({ apiKey: "" }),
      },
    });

    const emitted = [];
    const approvalSvc = new HqApprovalService(ctx.repo, registry, runner, lockMgr, {
      sessionHost: {
        upsertTurnWidget: (sid, tid, widget) => Boolean(ctx.repo.upsertTurnWidget(sid, tid, widget)),
        broadcastEvent: (ev) => emitted.push(ev),
        countActiveTurns: () => 2,
      },
    });

    const task = ctx.repo.createHqTask({
      chiefSessionId: chief.id,
      chiefTurnId: chiefTurn.id,
      projectId: proj.id,
      assignedRole: "worker",
      rolePath: "Lead → Coder",
      status: "ready_to_deploy",
      headline: "Fix header spacing",
      filesChanged: ["apps/web/src/App.tsx"],
      needsDeploy: true,
    });

    // 1) always_ask -> pending approval + hq_approval card
    const req1 = await approvalSvc.requestDeployApproval({
      taskId: task.id,
      files: ["apps/web/src/App.tsx"],
      commitMessage: "fix(web): header spacing",
    });
    assert.equal(req1.ok, true);
    if (!req1.ok) return;
    assert.equal(req1.autoApproved, false);
    assert.equal(req1.approval.status, "pending");
    assert.equal(req1.task.status, "awaiting_approval");
    assert.equal(buildHqApprovalCardWidget(req1.approval).cardKind, "hq_approval");

    // 2) reject -> back to ready_to_deploy, double decide -> 409
    const rej = await approvalSvc.decideApproval(req1.approval.id, "reject", "later");
    assert.equal(rej.ok, true);
    if (!rej.ok) return;
    assert.equal(rej.task?.status, "ready_to_deploy");
    const dup = await approvalSvc.decideApproval(req1.approval.id, "approve");
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.equal(dup.status, 409);

    // 3) new request -> approve -> deploys and transitions card to completed with SHA
    const req2 = await approvalSvc.requestDeployApproval({
      taskId: task.id,
      files: ["apps/web/src/App.tsx"],
      commitMessage: "fix(web): header spacing",
    });
    assert.equal(req2.ok, true);
    if (!req2.ok) return;
    const appRes = await approvalSvc.decideApproval(req2.approval.id, "approve", undefined, {
      awaitExecution: true,
    });
    assert.equal(appRes.ok, true);
    if (!appRes.ok) return;
    assert.equal(appRes.task?.status, "completed");
    assert.equal(appRes.task?.commitSha, "deadbeef1234");
    assert.equal(deployRuns, 1);
    const updatedCard = buildHqTaskCardWidget(appRes.task);
    assert.equal(updatedCard.statusTone, "success");
    assert.equal(updatedCard.needsDeploy, false);
    assert.ok(emitted.some((e) => e.type === "hq_approval_updated"));
    assert.ok(emitted.some((e) => e.type === "hq_task_updated"));

    // 4) auto_web_only: auto-approves pure web, forces pending when server touched
    ctx.repo.upsertHqAgentProfile({
      id: "devops",
      role: "devops",
      projectId: null,
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      thinkingLevel: "low",
      approvalPolicy: "auto_web_only",
      compactTokenThreshold: 80_000,
    });
    const taskWeb = ctx.repo.createHqTask({
      chiefSessionId: chief.id,
      chiefTurnId: chiefTurn.id,
      projectId: proj.id,
      assignedRole: "worker",
      status: "ready_to_deploy",
      headline: "Web tweak",
      needsDeploy: true,
    });
    const autoRes = await approvalSvc.requestDeployApproval({
      taskId: taskWeb.id,
      files: ["apps/web/src/components/hq/HqTaskCard.tsx"],
      commitMessage: "style(web): tweak",
      awaitExecution: true,
    });
    assert.equal(autoRes.ok, true);
    if (!autoRes.ok) return;
    assert.equal(autoRes.autoApproved, true);
    assert.equal(autoRes.task.status, "completed");
    assert.equal(deployRuns, 2);

    const taskSrv = ctx.repo.createHqTask({
      chiefSessionId: chief.id,
      chiefTurnId: chiefTurn.id,
      projectId: proj.id,
      assignedRole: "worker",
      status: "ready_to_deploy",
      headline: "Server change",
      needsDeploy: true,
    });
    const srvRes = await approvalSvc.requestDeployApproval({
      taskId: taskSrv.id,
      files: ["apps/server/src/index.ts"],
      commitMessage: "fix(server): tweak",
    });
    assert.equal(srvRes.ok, true);
    if (!srvRes.ok) return;
    assert.equal(srvRes.autoApproved, false);
    assert.equal(srvRes.approval.status, "pending");
    assert.equal(srvRes.approval.payload.requiresRestart, true);
    assert.equal(srvRes.approval.payload.activeTurnsCount, 2);

    // 5) auto_deploy: auto-approves even server_restart without creating pending approval
    ctx.repo.upsertHqAgentProfile({
      id: "devops",
      role: "devops",
      projectId: null,
      adapterId: "codex-openai",
      model: "gpt-6.3-astra",
      thinkingLevel: "low",
      approvalPolicy: "auto_deploy",
      compactTokenThreshold: 80_000,
    });
    const taskAuto = ctx.repo.createHqTask({
      chiefSessionId: chief.id,
      chiefTurnId: chiefTurn.id,
      projectId: proj.id,
      assignedRole: "worker",
      status: "ready_to_deploy",
      headline: "Server auto deploy",
      needsDeploy: true,
    });
    const autoSrvRes = await approvalSvc.requestDeployApproval({
      taskId: taskAuto.id,
      files: ["apps/server/src/index.ts"],
      commitMessage: "feat(server): auto deploy",
      awaitExecution: true,
    });
    assert.equal(autoSrvRes.ok, true);
    if (!autoSrvRes.ok) return;
    assert.equal(autoSrvRes.autoApproved, true);
    assert.equal(autoSrvRes.approval.status, "approved");
    assert.equal(autoSrvRes.approval.decisionNote, "auto_deploy");
    assert.equal(autoSrvRes.task.status, "completed");
    assert.equal(deployRuns, 3);

    lockMgr.disposeAll();
  } finally {
    ctx.cleanup();
  }
});
