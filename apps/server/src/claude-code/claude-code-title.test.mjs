import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DEFAULT_CLAUDE_CODE_MODELS } from "@studio/protocol";
import { ClaudeCodeService, pickTitleModel } from "../../dist/claude-code/service.js";
import { sanitizeSessionTitle } from "../../dist/agent/title.js";

const SONNET = DEFAULT_CLAUDE_CODE_MODELS.find((m) => m.id === "claude-sonnet-4-6");
const HAIKU_4_5_DATED = { id: "claude-haiku-4-5-20251001", label: "Claude Haiku 4.5", contextWindow: 200_000, supportsEffort: false };
const HAIKU_5_5 = { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", contextWindow: 200_000, supportsEffort: true };

test("sanitizeSessionTitle: sentence-cases the first letter, Vietnamese-aware", () => {
  assert.equal(sanitizeSessionTitle("so sánh giá Claude Haiku"), "So sánh giá Claude Haiku");
  assert.equal(sanitizeSessionTitle("  \"đổi tên session\".  "), "Đổi tên session");
  assert.equal(sanitizeSessionTitle("Đã viết hoa sẵn"), "Đã viết hoa sẵn");
});

test("pickTitleModel: keeps lightweight session model, otherwise newest Claude haiku (not first listed)", () => {
  const models = [SONNET, HAIKU_4_5_DATED, HAIKU_5_5];
  assert.equal(pickTitleModel({ models, sessionModel: "claude-haiku-4-5-20251001", fallback: "x" }), "claude-haiku-4-5-20251001");
  assert.equal(pickTitleModel({ models, sessionModel: "claude-sonnet-4-6", fallback: "x" }), "claude-haiku-5-5");
  // Non-Claude "flash" models must never be picked for the Anthropic endpoint.
  const mixed = [{ id: "deepseek-v4-flash" }, HAIKU_4_5_DATED];
  assert.equal(pickTitleModel({ models: mixed, sessionModel: "claude-sonnet-4-6", fallback: "x" }), "claude-haiku-4-5-20251001");
  // No lightweight model at all -> session model, then fallback.
  assert.equal(pickTitleModel({ models: [SONNET], sessionModel: "claude-sonnet-4-6", fallback: "x" }), "claude-sonnet-4-6");
  assert.equal(pickTitleModel({ models: [SONNET], sessionModel: "", fallback: "fb" }), "fb");
});

test("generateSessionTitle: model selection, thinking disabled, max_tokens, retry and diagnostics", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-claude-title-"));
  const scripted = [];
  const reqs = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      reqs.push({ url: req.url, body: body ? JSON.parse(body) : null });
      const next = scripted.shift() ?? { status: 500, body: { error: { message: "no script" } } };
      res.writeHead(next.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(next.body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  const svc = new ClaudeCodeService({
    config: {
      claudeCode: {
        baseUrl: `http://127.0.0.1:${port}`,
        baseUrlSource: "config",
        authToken: "sk-title-test",
        authTokenSource: "config",
        authMode: "auto",
        defaultModel: "claude-sonnet-4-6",
        models: [SONNET, HAIKU_4_5_DATED, HAIKU_5_5],
      },
    },
    claudeHomeDir: path.join(tmpRoot, "claude-home"),
  });

  const ok = (text, stop = "end_turn") => ({ status: 200, body: { content: [{ type: "text", text }], stop_reason: stop } });
  const empty = (stop = "max_tokens") => ({ status: 200, body: { content: [], stop_reason: stop } });
  const run = async (sessionModel, script) => {
    reqs.length = 0;
    scripted.push(...script);
    return svc.generateSessionTitle({ prompt: "Hé lô", sessionModel });
  };

  try {
    // 1) Sonnet session -> newest haiku, thinking disabled, max_tokens 512.
    const a = await run("claude-sonnet-4-6", [ok("Chào hỏi ngắn gọn")]);
    assert.equal(a.title, "Chào hỏi ngắn gọn");
    assert.equal(a.model, "claude-haiku-5-5");
    assert.equal(reqs[0].body.model, "claude-haiku-5-5");
    assert.equal(reqs[0].body.max_tokens, 512);
    assert.deepEqual(reqs[0].body.thinking, { type: "disabled" });

    // 2) Haiku session stays on its own model.
    const b = await run("claude-haiku-4-5-20251001", [ok("Lời chào")]);
    assert.equal(b.model, "claude-haiku-4-5-20251001");
    assert.equal(reqs[0].body.model, "claude-haiku-4-5-20251001");

    // 3) Gateway rejects thinking param (400) -> resend once without it.
    const c = await run("claude-haiku-5-5", [
      { status: 400, body: { error: { message: "thinking not supported" } } },
      ok("Lời chào"),
    ]);
    assert.equal(c.title, "Lời chào");
    assert.equal(reqs.length, 2);
    assert.ok(!("thinking" in reqs[1].body));

    // 4) Thinking block before text -> only text is used.
    const d = await run("claude-haiku-5-5", [
      { status: 200, body: { content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Debug Proxy" }], stop_reason: "end_turn" } },
    ]);
    assert.equal(d.title, "Debug Proxy");

    // 5) Empty on max_tokens -> one retry on the session model, which succeeds.
    const e = await run("claude-sonnet-4-6", [empty(), ok("Chào hỏi")]);
    assert.equal(e.title, "Chào hỏi");
    assert.equal(e.model, "claude-sonnet-4-6");
    assert.equal(reqs.length, 2);
    assert.equal(reqs[0].body.model, "claude-haiku-5-5");
    assert.equal(reqs[1].body.model, "claude-sonnet-4-6");

    // 6) Empty twice -> throws with stop_reason + block types in the message.
    await assert.rejects(
      run("claude-sonnet-4-6", [empty(), { status: 200, body: { content: [{ type: "thinking", thinking: "x" }], stop_reason: "max_tokens" } }]),
      (err) => {
        assert.match(err.message, /empty label/);
        assert.match(err.message, /stop_reason=max_tokens/);
        assert.match(err.message, /blocks=thinking/);
        return true;
      },
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
