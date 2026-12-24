import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { ProviderConcurrencyPool } from "@studio/adapters";
import { AgentClientMessageSchema } from "@studio/protocol";
import { AgentSessionManager } from "../../dist/agent/sessions.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { registerSessionRoutes } from "../../dist/routes/sessions.js";

test("AgentClientMessageSchema accepts app-level ping message", () => {
  const parsed = AgentClientMessageSchema.safeParse({ type: "ping", ts: Date.now() });
  assert.equal(parsed.success, true);
  assert.equal(parsed.data.type, "ping");
});

test("POST /api/sessions/:id/turns starts turn, deduplicates clientTurnId retries, rejects busy and missing sessions", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-start-turn-"));
  const dbPath = path.join(tmpDir, "studio.db");
  const prevDataDir = process.env.STUDIO_DATA_DIR;
  process.env.STUDIO_DATA_DIR = tmpDir;

  const db = openStudioDatabase(dbPath);
  const repo = new StudioRepository(db);

  const widget = { id: "card1", kind: "card", title: "Demo" };
  let releaseAdapter;
  let adapterRuns = 0;
  const fakeAdapter = {
    id: "codex-openai",
    label: "Fake Codex",
    supportsResume: false,
    async checkAvailability() {
      return { id: "codex-openai", label: "Fake Codex", available: true };
    },
    async runTurn(_input, onEvent, signal) {
      adapterRuns += 1;
      await new Promise((resolve) => {
        releaseAdapter = resolve;
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      onEvent({ type: "text_delta", delta: "ok" });
      onEvent({ type: "turn_widget", widget });
      return { text: "ok", thinking: "", aborted: signal.aborted };
    },
  };

  const registry = {
    concurrency: new ProviderConcurrencyPool({ "codex-openai": 2 }),
    semaphore: { stats: () => ({ active: 0, queued: 0, max: 2 }), setOnChange: () => {} },
    get: () => fakeAdapter,
    list: () => [fakeAdapter],
  };

  const sessionManager = new AgentSessionManager(registry, repo);

  const session = repo.createSession({
    id: "sess-http-turn-1",
    kind: "conversation",
    projectId: null,
    nodeId: "node-1",
    workDir: tmpDir,
    isScratch: true,
    title: "Test",
    adapterId: "codex-openai",
    model: "gpt-5.4",
    permissionMode: "acceptEdits",
  });

  const app = new Hono();
  registerSessionRoutes(app, {
    config: { defaultAdapter: "codex-openai", defaultModel: "gpt-5.4", systemPrompt: "" },
    repo,
    sfClient: {},
    sessionManager,
    logStore: {},
  });

  try {
    // 1. Missing session -> 404
    const res404 = await app.request("/api/sessions/does-not-exist/turns", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientTurnId: "opt-missing",
        prompt: "hi",
        adapterId: "codex-openai",
        model: "gpt-5.4",
        permissionMode: "acceptEdits",
      }),
    });
    assert.equal(res404.status, 404);
    const body404 = await res404.json();
    assert.equal(body404.code, "SESSION_NOT_FOUND");

    // 2. First submit -> 202 accepted immediately while adapter is still running
    const res1 = await app.request(`/api/sessions/${session.id}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientTurnId: "opt-abc-123",
        prompt: "hello",
        adapterId: "codex-openai",
        model: "gpt-5.4",
        permissionMode: "acceptEdits",
      }),
    });
    assert.equal(res1.status, 202);
    const body1 = await res1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.seq, 1);
    assert.equal(body1.clientTurnId, "opt-abc-123");
    assert.equal(body1.deduplicated, undefined);

    // 3. Retry with SAME clientTurnId -> 200 deduplicated (no duplicate turn, no 409)
    const resDup = await app.request(`/api/sessions/${session.id}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientTurnId: "opt-abc-123",
        prompt: "hello",
        adapterId: "codex-openai",
        model: "gpt-5.4",
        permissionMode: "acceptEdits",
      }),
    });
    assert.equal(resDup.status, 200);
    const bodyDup = await resDup.json();
    assert.equal(bodyDup.ok, true);
    assert.equal(bodyDup.turnId, body1.turnId);
    assert.equal(bodyDup.deduplicated, true);

    // 4. Different clientTurnId while active -> 409 SESSION_BUSY
    const resBusy = await app.request(`/api/sessions/${session.id}/turns`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientTurnId: "opt-other-456",
        prompt: "second",
        adapterId: "codex-openai",
        model: "gpt-5.4",
        permissionMode: "acceptEdits",
      }),
    });
    assert.equal(resBusy.status, 409);
    const bodyBusy = await resBusy.json();
    assert.equal(bodyBusy.code, "SESSION_BUSY");

    // Release adapter and wait for turn teardown
    releaseAdapter?.();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(adapterRuns, 1);

    const detail = repo.getSessionWithTurns(session.id);
    assert.equal(detail.turns.length, 1);
    assert.equal(detail.turns[0].id, body1.turnId);
    const row = db.prepare("SELECT blocks_json FROM turns WHERE id = ?").get(body1.turnId);
    const blocks = JSON.parse(row.blocks_json);
    assert.equal(blocks.at(-1).type, "widget");
    assert.deepEqual(blocks.at(-1).widget, widget);
    assert.deepEqual(detail.turns[0].blocks, blocks);
    assert.equal(detail.turns[0].text, "ok");
  } finally {
    sessionManager.abortTurn(session.id);
    await new Promise((r) => setTimeout(r, 50));
    closeStudioDatabase(db);
    if (prevDataDir === undefined) delete process.env.STUDIO_DATA_DIR;
    else process.env.STUDIO_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
