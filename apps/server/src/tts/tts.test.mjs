import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { invalidateStoredConfigCache } from "../../dist/config.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { registerTtsRoutes } from "../../dist/routes/tts.js";
import {
  cleanMarkdownForSpeech,
  countTtsCharacters,
  splitTextForStreamingPlayback,
  splitTextIntoUtf8Chunks,
} from "../../dist/tts/markdown-to-speech.js";
import { TtsService } from "../../dist/tts/service.js";

test("cleanMarkdownForSpeech strips code blocks, links, urls, tables, and formatting cleanly", () => {
  const input = [
    "### Kết quả kiểm tra",
    "",
    "- **Build:** pass sạch với `pnpm build`.",
    "- File: [notes.md](file:///home/admin/token-studio/notes.md) và https://example.com/foo/bar",
    "",
    "```ts",
    "const secret = 123;",
    "console.log(secret);",
    "```",
    "",
    "| Cột A | Cột B |",
    "|---|---|",
    "| Nhanh | 6.0x |",
  ].join("\n");

  const out = cleanMarkdownForSpeech(input, { stripCodeBlocks: true });
  assert.ok(!out.includes("const secret"), "fenced code should be stripped");
  assert.ok(!out.includes("https://"), "raw URL should be stripped");
  assert.ok(!out.includes("file://"), "markdown link URL should be stripped");
  assert.ok(!out.includes("**"), "bold markers should be stripped");
  assert.ok(!out.includes("|---"), "table separators should be stripped");
  assert.ok(out.includes("Kết quả kiểm tra"));
  assert.ok(out.includes("notes.md"));
  assert.ok(out.includes("Nhanh, 6.0x"));
});

test("splitTextIntoUtf8Chunks respects UTF-8 byte bounds for Vietnamese text", () => {
  const sentence = "Xin chào! Đây là câu tiếng Việt có rất nhiều dấu tiếng Việt để kiểm tra độ dài byte UTF-8. ";
  const longText = sentence.repeat(80);
  const chunks = splitTextIntoUtf8Chunks(longText, 500);
  assert.ok(chunks.length > 5);
  for (const chunk of chunks) {
    assert.ok(Buffer.byteLength(chunk, "utf8") <= 500, `chunk exceeded 500 bytes: ${Buffer.byteLength(chunk, "utf8")}`);
  }
  assert.equal(countTtsCharacters("tiếng Việt"), 10);
});

test("TtsService configures via Settings (no env), caches audio, tracks monthly usage, and auto-fallbacks Chirp 3 HD -> Neural2", async () => {
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  const prevGcpEnv = process.env.GOOGLE_CLOUD_TTS_API_KEY;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-tts-test-"));
  process.env.STUDIO_CONFIG_DIR = tmpRoot;
  process.env.GOOGLE_CLOUD_TTS_API_KEY = "SHOULD_NOT_BE_READ_FROM_ENV";
  invalidateStoredConfigCache();

  const db = openStudioDatabase(path.join(tmpRoot, "studio.db"));
  const repo = new StudioRepository(db);
  const calls = [];
  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xf3]);

  const fakeFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: String(url), headers: init?.headers, body });
    return new Response(JSON.stringify({ audioContent: fakeMp3.toString("base64") }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  try {
    const ttsService = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: fakeFetch,
    });

    // Must NOT pick up env var when config.json has no key
    const initial = ttsService.getStatus();
    assert.equal(initial.config.hasApiKey, false);
    assert.equal(initial.config.enabled, false);

    // Save API key & config via Settings
    const updated = ttsService.updateConfig({
      provider: "google-cloud",
      apiKey: "AIzaSyTestKey1234567890",
      voice: "vi-VN-Chirp3-HD-Kore",
      speakingRate: 1.1,
      monthlyCharLimit: 50,
      autoFallbackToNeural2: true,
    });
    assert.equal(updated.config.hasApiKey, true);
    assert.equal(updated.config.enabled, true);
    assert.ok(updated.config.apiKeyMasked.includes("AIzaSyTe"));
    assert.ok(!updated.config.apiKeyMasked.includes("1234567890"));
    assert.deepEqual(ttsService.getSecretsForRedaction(), ["AIzaSyTestKey1234567890"]);

    // 1st synthesis -> calls Google Cloud TTS Chirp 3 HD
    const r1 = await ttsService.synthesize({ rawText: "Xin chào **bạn** nhé!" });
    assert.equal(r1.cached, false);
    assert.equal(r1.voice, "vi-VN-Chirp3-HD-Kore");
    assert.equal(r1.tier, "chirp3-hd");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers["X-Goog-Api-Key"], "AIzaSyTestKey1234567890");
    assert.equal(calls[0].body.audioConfig.speakingRate, 1.1);

    // 2nd identical synthesis -> served from disk cache (0 new API calls!)
    const r2 = await ttsService.synthesize({ rawText: "Xin chào **bạn** nhé!" });
    assert.equal(r2.cached, true);
    assert.equal(calls.length, 1);

    // 3rd synthesis (~38 chars): 17 + 38 = 55 > 50 on Chirp 3 HD -> auto-fallback to vi-VN-Neural2-A (0 + 38 <= 50)
    const r3 = await ttsService.synthesize({
      rawText: "Câu này dài ba mươi tám ký tự để rơi!",
    });
    assert.equal(r3.cached, false);
    assert.equal(r3.voice, "vi-VN-Neural2-A");
    assert.equal(r3.tier, "neural2");
    assert.equal(r3.fallbackFrom, "vi-VN-Chirp3-HD-Kore");
    assert.equal(calls.length, 2);

    // 4th synthesis (49 chars): 17 + 49 > 50 on Chirp 3 HD AND 37 + 49 > 50 on Neural2 -> throws 429
    await assert.rejects(
      () => ttsService.synthesize({ rawText: "Câu mới dài hơn ba mươi lăm ký tự để vượt ngưỡng." }),
      (err) => err && err.status === 429 && err.code === "TTS_MONTHLY_LIMIT",
    );

    // Verify usage tracking & route integration
    const app = new Hono();
    registerTtsRoutes(app, { ttsService, repo });
    const cfgRes = await app.request("/api/tts/config");
    assert.equal(cfgRes.status, 200);
    const cfgJson = await cfgRes.json();
    assert.equal(cfgJson.usage.totalRequests, 2);
    assert.ok(cfgJson.cache.files >= 2);

    // Clear cache via HTTP route
    const delRes = await app.request("/api/tts/cache", { method: "DELETE" });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.cache.files, 0);
  } finally {
    closeStudioDatabase(db);
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    if (prevGcpEnv === undefined) delete process.env.GOOGLE_CLOUD_TTS_API_KEY;
    else process.env.GOOGLE_CLOUD_TTS_API_KEY = prevGcpEnv;
    invalidateStoredConfigCache();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

function makeFakeTtsFetch(calls) {
  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xf3]);
  return async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: String(url), headers: init?.headers, body });
    if (String(url).includes("generativelanguage.googleapis.com")) {
      const pcm = Buffer.alloc(480);
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: "audio/L16;rate=24000",
                      data: pcm.toString("base64"),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ audioContent: fakeMp3.toString("base64") }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
}

async function withTtsTestEnv(fn) {
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  const prevGcpEnv = process.env.GOOGLE_CLOUD_TTS_API_KEY;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-tts-test-"));
  process.env.STUDIO_CONFIG_DIR = tmpRoot;
  process.env.GOOGLE_CLOUD_TTS_API_KEY = "SHOULD_NOT_BE_READ_FROM_ENV";
  invalidateStoredConfigCache();
  const db = openStudioDatabase(path.join(tmpRoot, "studio.db"));
  const repo = new StudioRepository(db);
  try {
    return await fn({ tmpRoot, db, repo });
  } finally {
    closeStudioDatabase(db);
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    if (prevGcpEnv === undefined) delete process.env.GOOGLE_CLOUD_TTS_API_KEY;
    else process.env.GOOGLE_CLOUD_TTS_API_KEY = prevGcpEnv;
    invalidateStoredConfigCache();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

test("splitTextForStreamingPlayback keeps short text as one chunk and splits long Vietnamese text by sentence", () => {
  assert.deepEqual(splitTextForStreamingPlayback("Xin chào bạn!"), ["Xin chào bạn!"]);
  assert.deepEqual(splitTextForStreamingPlayback("   "), []);
  const shortNoPunct = Array.from({ length: 60 }, () => "xin").join(" ");
  assert.ok(countTtsCharacters(shortNoPunct) <= 240);
  assert.equal(splitTextForStreamingPlayback(shortNoPunct).length, 1);

  const sentences = Array.from(
    { length: 30 },
    (_, i) => `Đây là câu số ${i + 1} có nhiều dấu tiếng Việt để kiểm tra chia đoạn phát trực tiếp.`,
  );
  const text = sentences.join(" ");
  const chunks = splitTextForStreamingPlayback(text);
  assert.ok(chunks.length > 3, `expected multiple chunks, got ${chunks.length}`);
  assert.ok(countTtsCharacters(chunks[0]) <= 240, `first chunk too long: ${countTtsCharacters(chunks[0])}`);
  for (let i = 1; i < chunks.length; i += 1) {
    assert.ok(
      countTtsCharacters(chunks[i]) <= 700,
      `chunk ${i} too long: ${countTtsCharacters(chunks[i])}`,
    );
  }
  for (const chunk of chunks) {
    assert.ok(chunk.trim().length > 0);
    assert.match(chunk, /[\p{L}\p{N}]/u);
    assert.ok(Buffer.byteLength(chunk, "utf8") <= 3200);
  }
});

test("splitTextForStreamingPlayback respects UTF-8 byte bounds and handles very long unpunctuated sentences", () => {
  const vietnamese = "Tiếng Việt có dấu rất nhiều. ".repeat(50) + "Kết thúc!";
  const byteChunks = splitTextForStreamingPlayback(vietnamese, {
    firstChunkMaxChars: 80,
    nextChunkMaxChars: 160,
    maxChunkBytes: 300,
  });
  assert.ok(byteChunks.length > 2);
  for (const chunk of byteChunks) {
    assert.ok(Buffer.byteLength(chunk, "utf8") <= 300);
    assert.equal(Buffer.from(chunk, "utf8").toString("utf8"), chunk);
    assert.ok(!chunk.includes("\uFFFD"));
    assert.match(chunk, /[\p{L}\p{N}]/u);
  }

  const unpunctuated = Array.from({ length: 300 }, (_, i) => `từ${i}`).join(" ");
  const chunks = splitTextForStreamingPlayback(unpunctuated);
  assert.ok(chunks.length >= 2);
  assert.ok(countTtsCharacters(chunks[0]) <= 240);
  for (let i = 1; i < chunks.length; i += 1) {
    assert.ok(countTtsCharacters(chunks[i]) <= 700);
  }
  for (const chunk of chunks) {
    assert.ok(chunk.trim().length > 0);
    assert.match(chunk, /[\p{L}\p{N}]/u);
    assert.ok(Buffer.byteLength(chunk, "utf8") <= 3200);
  }

  // Punctuation-only fragments must never become standalone chunks.
  const punct = "Câu một! ... ... Câu hai? ... Câu ba.";
  for (const chunk of splitTextForStreamingPlayback(punct, { firstChunkMaxChars: 12, nextChunkMaxChars: 30 })) {
    assert.match(chunk, /[\p{L}\p{N}]/u);
    assert.ok(!/^[\p{P}\s]+$/u.test(chunk));
  }
});

test("TtsService.planPlayback keeps Gemini as a single local chunk", async () => {
  await withTtsTestEnv(async ({ tmpRoot, db }) => {
    const calls = [];
    const service = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: makeFakeTtsFetch(calls),
    });
    service.updateConfig({
      provider: "gemini",
      apiKey: "AIzaSyGeminiPlanTestKey123456",
      voice: "Kore",
      speakingRate: 1.0,
      monthlyCharLimit: 100_000,
    });

    const longText = Array.from(
      { length: 20 },
      (_, i) => `Đây là câu Gemini số ${i + 1} để kiểm tra kế hoạch phát một đoạn duy nhất.`,
    ).join(" ");
    const plan = service.planPlayback({ rawText: longText });
    assert.equal(plan.provider, "gemini");
    assert.equal(plan.tier, "gemini");
    assert.equal(plan.voice, "Kore");
    assert.equal(plan.speakingRate, 1.0);
    assert.equal(plan.chunks.length, 1);
    assert.equal(plan.chunks[0].index, 0);
    assert.equal(plan.chunks[0].chars, plan.totalChars);
    assert.equal(plan.chunks[0].cached, false);
    assert.equal(plan.fallbackFrom, undefined);
    assert.equal(calls.length, 0, "planPlayback must not call upstream TTS");
  });
});

test("TtsService.planPlayback chunks Google Cloud TTS, tracks disk cache per chunk, and planId synth matches exact chunk text", async () => {
  await withTtsTestEnv(async ({ tmpRoot, db, repo }) => {
    const calls = [];
    const service = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: makeFakeTtsFetch(calls),
    });
    service.updateConfig({
      provider: "google-cloud",
      apiKey: "AIzaSyPlanTestKey1234567890",
      voice: "vi-VN-Chirp3-HD-Kore",
      speakingRate: 1.25,
      monthlyCharLimit: 100_000,
    });

    const rawText = Array.from(
      { length: 12 },
      (_, i) => `**Đoạn ${i + 1}** có nội dung tiếng Việt đủ dài để kiểm tra việc chia nhỏ khi phát trực tiếp.`,
    ).join("\n");
    const plan = service.planPlayback({ rawText });
    assert.equal(plan.provider, "google-cloud");
    assert.equal(plan.tier, "chirp3-hd");
    assert.equal(plan.voice, "vi-VN-Chirp3-HD-Kore");
    assert.equal(plan.speakingRate, 1.25);
    assert.equal(plan.fallbackFrom, undefined);
    assert.ok(plan.chunks.length >= 2);
    assert.equal(
      plan.totalChars,
      plan.chunks.reduce((sum, chunk) => sum + chunk.chars, 0),
    );
    plan.chunks.forEach((chunk, index) => {
      assert.equal(chunk.index, index);
      assert.equal(chunk.chars, countTtsCharacters(chunk.text));
      assert.equal(chunk.cached, false);
      assert.ok(chunk.text.length > 0);
    });
    assert.ok(countTtsCharacters(plan.chunks[0].text) <= 240);
    assert.ok(typeof plan.planId === "string" && plan.planId.length > 0);
    assert.equal(calls.length, 0);

    // planId + chunkIndex locks exact chunk text without re-cleaning markdown.
    const chunk0 = plan.chunks[0].text;
    assert.ok(!chunk0.includes("**"), "planned chunks must already be cleaned");
    const r0 = await service.synthesizePlanChunk({ planId: plan.planId, chunkIndex: 0 });
    assert.equal(r0.cached, false);
    assert.equal(r0.voice, plan.voice);
    assert.equal(r0.provider, plan.provider);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.input.text, chunk0);

    // Stale/missing plan and out-of-range chunk indexes are rejected cleanly.
    await assert.rejects(
      () => service.synthesizePlanChunk({ planId: "missing-plan-id", chunkIndex: 0 }),
      (err) => err && err.status === 409 && err.code === "TTS_PLAN_STALE",
    );
    await assert.rejects(
      () => service.synthesizePlanChunk({ planId: plan.planId, chunkIndex: 999 }),
      (err) => err && err.status === 400 && err.code === "TTS_INVALID_CHUNK",
    );

    // Plan now reports cached only for chunk 0.
    const plan2 = service.planPlayback({ rawText });
    assert.equal(plan2.chunks[0].cached, true);
    for (let i = 1; i < plan2.chunks.length; i += 1) {
      assert.equal(plan2.chunks[i].cached, false);
    }

    // Re-synthesizing chunk 0 hits disk cache without an upstream call.
    const r0again = await service.synthesizePlanChunk({ planId: plan.planId, chunkIndex: 0 });
    assert.equal(r0again.cached, true);
    assert.equal(calls.length, 1);

    // POST /api/tts/plan works with sessionId + turnId and with raw text.
    const session = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: tmpRoot,
      isScratch: true,
      title: "Plan route test",
      adapterId: "codex",
      model: "gpt-test",
      permissionMode: "default",
    });
    const turnId = "turn-plan-route-1";
    repo.createTurn({
      id: turnId,
      sessionId: session.id,
      prompt: "hi",
      adapterId: "codex",
      model: "gpt-test",
      permissionMode: "default",
      status: "completed",
      startedAt: Date.now(),
    });
    repo.updateTurnLive(turnId, { text: rawText });

    const app = new Hono();
    registerTtsRoutes(app, { ttsService: service, repo });
    const turnPlanRes = await app.request("/api/tts/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: session.id, turnId }),
    });
    assert.equal(turnPlanRes.status, 200);
    const turnPlan = await turnPlanRes.json();
    assert.equal(turnPlan.provider, "google-cloud");
    assert.ok(turnPlan.chunks.length >= 2);
    assert.equal(turnPlan.chunks[0].cached, true);
    assert.ok(typeof turnPlan.planId === "string");

    // POST /api/tts/synthesize routes planId + chunkIndex to the locked plan chunk.
    const planSynthRes = await app.request("/api/tts/synthesize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: turnPlan.planId, chunkIndex: 0 }),
    });
    assert.equal(planSynthRes.status, 200);
    assert.equal(planSynthRes.headers.get("X-TTS-Cached"), "1");

    // Partial planId/chunkIndex combination is rejected.
    const partialPlanRes = await app.request("/api/tts/synthesize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ planId: turnPlan.planId }),
    });
    assert.equal(partialPlanRes.status, 400);
    const partialChunkRes = await app.request("/api/tts/synthesize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chunkIndex: 0 }),
    });
    assert.equal(partialChunkRes.status, 400);

    const rawPlanRes = await app.request("/api/tts/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Xin chào bạn!" }),
    });
    assert.equal(rawPlanRes.status, 200);
    const rawPlan = await rawPlanRes.json();
    assert.equal(rawPlan.chunks.length, 1);
    assert.equal(rawPlan.chunks[0].text, "Xin chào bạn!");

    const missingRes = await app.request("/api/tts/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: session.id, turnId: "turn-does-not-exist" }),
    });
    assert.equal(missingRes.status, 404);
  });
});

test("TtsService.planPlayback applies consistent fallback across chunks and allows cached Chirp replay at cap", async () => {
  await withTtsTestEnv(async ({ tmpRoot, db }) => {
    const calls = [];
    const service = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: makeFakeTtsFetch(calls),
    });
    service.updateConfig({
      provider: "google-cloud",
      apiKey: "AIzaSyFallbackPlanKey1234567890",
      voice: "vi-VN-Chirp3-HD-Kore",
      speakingRate: 1.0,
      monthlyCharLimit: 400,
      autoFallbackToNeural2: true,
    });

    // Seed ~150 chars of Chirp usage so the next multi-chunk turn exceeds the 400-char cap.
    const seedText = (
      "Đây là câu kiểm tra dung lượng Chirp ba HD trước khi lập kế hoạch phát dài. "
    ).repeat(2).trim();
    const seed = await service.synthesize({ rawText: seedText });
    assert.equal(seed.voice, "vi-VN-Chirp3-HD-Kore");
    assert.equal(seed.tier, "chirp3-hd");

    const longText = Array.from(
      { length: 4 },
      (_, i) =>
        `Đoạn văn thứ ${i + 1} có đủ dài để tách thành nhiều khúc phát trực tiếp trong một lượt đọc.`,
    ).join(" ");
    const plan = service.planPlayback({ rawText: longText });
    assert.ok(plan.chunks.length >= 2);
    assert.equal(plan.fallbackFrom, "vi-VN-Chirp3-HD-Kore");
    assert.equal(plan.voice, "vi-VN-Neural2-A");
    assert.equal(plan.tier, "neural2");
    for (const chunk of plan.chunks) {
      assert.equal(chunk.cached, false);
    }

    // All chunks synthesize cleanly on the planned Neural2 voice (locked by planId).
    for (const chunk of plan.chunks) {
      const res = await service.synthesizePlanChunk({
        planId: plan.planId,
        chunkIndex: chunk.index,
      });
      assert.equal(res.voice, "vi-VN-Neural2-A");
      assert.equal(res.tier, "neural2");
    }
    // Config still says Chirp, but plan-locked chunks must all use Neural2.
    for (const call of calls.slice(1)) {
      assert.equal(call.body.voice.name, "vi-VN-Neural2-A");
    }

    // Plan still reports the same consistent fallback and all chunks cached.
    const planCached = service.planPlayback({ rawText: longText });
    assert.equal(planCached.fallbackFrom, "vi-VN-Chirp3-HD-Kore");
    assert.equal(planCached.voice, "vi-VN-Neural2-A");
    assert.ok(planCached.chunks.every((chunk) => chunk.cached));

    // If both Chirp 3 HD and Neural2 would exceed the cap, planPlayback rejects with 429.
    const anotherLong = Array.from(
      { length: 4 },
      (_, i) =>
        `Nội dung mới số ${i + 1} cũng đủ dài để vượt quá ngưỡng tháng của cả hai giọng đọc hiện có.`,
    ).join(" ");
    await assert.rejects(
      async () => service.planPlayback({ rawText: anotherLong }),
      (err) => err && err.status === 429 && err.code === "TTS_MONTHLY_LIMIT",
    );
  });

  await withTtsTestEnv(async ({ tmpRoot, db }) => {
    const calls = [];
    const service = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: makeFakeTtsFetch(calls),
    });
    service.updateConfig({
      provider: "google-cloud",
      apiKey: "AIzaSyCachedCapKey123456789012",
      voice: "vi-VN-Chirp3-HD-Kore",
      speakingRate: 1.0,
      monthlyCharLimit: 300,
      autoFallbackToNeural2: true,
    });
    const longText = Array.from(
      { length: 3 },
      (_, i) =>
        `Câu ${i + 1} được lưu trong bộ nhớ đệm để phát lại dễ dàng khi tài khoản đã chạm ngưỡng tháng.`,
    ).join(" ");
    const plan = service.planPlayback({ rawText: longText });
    assert.ok(plan.chunks.length >= 2);
    assert.equal(plan.fallbackFrom, undefined);
    for (const chunk of plan.chunks) {
      await service.synthesizePlanChunk({ planId: plan.planId, chunkIndex: chunk.index });
    }
    // Simulate usage over the cap after the turn was cached.
    db.prepare(
      `UPDATE tts_usage SET chars = 999 WHERE provider = 'google-cloud' AND tier = 'chirp3-hd'`,
    ).run();

    const replayPlan = service.planPlayback({ rawText: longText });
    assert.equal(replayPlan.voice, "vi-VN-Chirp3-HD-Kore");
    assert.equal(replayPlan.fallbackFrom, undefined);
    assert.ok(replayPlan.chunks.every((chunk) => chunk.cached));

    const beforeCalls = calls.length;
    const cachedChunk = await service.synthesizePlanChunk({
      planId: replayPlan.planId,
      chunkIndex: 0,
    });
    assert.equal(cachedChunk.cached, true);
    assert.equal(calls.length, beforeCalls);
  });
});

test("splitTextForStreamingPlayback preserves abbreviations and 200/240 char boundaries", () => {
  const text =
    "TS. Nguyễn Văn A đến TP. HCM cùng Dr. Smith. " +
    "Dr. Smith nói về v3.6 và e.g. mẫu mới, etc. trong báo cáo. " +
    "Xem mục Q. 1 và P. 2 để rõ hơn.";
  const chunks = splitTextForStreamingPlayback(text, {
    firstChunkMaxChars: 50,
    nextChunkMaxChars: 120,
  });
  assert.ok(chunks.length >= 2);
  assert.equal(chunks[0], "TS. Nguyễn Văn A đến TP. HCM cùng Dr. Smith.");
  const joined = chunks.join(" ");
  for (const expected of [
    "TS. Nguyễn",
    "TP. HCM",
    "Dr. Smith",
    "v3.6",
    "e.g. mẫu",
    "etc. trong",
    "Q. 1",
    "P. 2",
  ]) {
    assert.ok(joined.includes(expected), `lost abbreviation fragment: ${expected}`);
  }
  for (const chunk of chunks) {
    assert.ok(!chunk.trim().startsWith("Nguyễn"));
    assert.ok(
      !/(?:^|\s)(?:TS|PGS|GS|ThS|BS|TP|Q|P|Mr|Mrs|Ms|Dr|Prof|St|No|vs|etc)\.$/.test(
        chunk.trim(),
      ),
      `chunk ended on abbreviation: ${chunk}`,
    );
  }

  assert.equal(splitTextForStreamingPlayback("b".repeat(200)).length, 1);
  assert.equal(splitTextForStreamingPlayback("a".repeat(240)).length, 1);
  const boundary = splitTextForStreamingPlayback("a".repeat(241));
  assert.equal(boundary.length, 2);
  assert.equal(countTtsCharacters(boundary[0]), 200);
  assert.equal(countTtsCharacters(boundary[1]), 41);

  const twoSentences = `${"c".repeat(150)}. ${"d".repeat(100)}.`;
  const grouped = splitTextForStreamingPlayback(twoSentences);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0], `${"c".repeat(150)}.`);
  assert.equal(grouped[1], `${"d".repeat(100)}.`);

  // Oversized-sentence whitespace fallback must not split right after an abbreviation.
  const abbrevOverflow = splitTextForStreamingPlayback(`Xin TS. ${"a".repeat(80)}`, {
    firstChunkMaxChars: 12,
    nextChunkMaxChars: 12,
  });
  assert.equal(abbrevOverflow[0], "Xin");
  assert.ok(abbrevOverflow[1].startsWith("TS. "));
  for (const chunk of abbrevOverflow) {
    assert.ok(!/TS\.$/.test(chunk.trim()), `split right after abbreviation: ${chunk}`);
  }
});

test("TtsService reserves quota atomically for concurrent syntheses and releases reservations on failure", async () => {
  await withTtsTestEnv(async ({ tmpRoot, db }) => {
    const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xf3]);
    let releaseGate = () => {};
    const gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    const service = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: async () => {
        await gate;
        return new Response(JSON.stringify({ audioContent: fakeMp3.toString("base64") }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    service.updateConfig({
      provider: "google-cloud",
      apiKey: "AIzaSyConcurrencyKey1234567890",
      voice: "vi-VN-Neural2-A",
      speakingRate: 1.0,
      monthlyCharLimit: 100,
      autoFallbackToNeural2: false,
    });

    // 59 chars + appended period = 60 chars.
    const p1 = service.synthesize({ rawText: "A".repeat(59) });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const p2 = service.synthesize({ rawText: "B".repeat(59) });
    await assert.rejects(
      p2,
      (err) => err && err.status === 429 && err.code === "TTS_MONTHLY_LIMIT",
    );
    releaseGate();
    const r1 = await p1;
    assert.equal(r1.cached, false);

    // Committed is now 60: 40 more fits exactly, any extra must fail.
    const rFit = await service.synthesize({ rawText: "C".repeat(39) });
    assert.equal(rFit.cached, false);
    await assert.rejects(
      () => service.synthesize({ rawText: "D".repeat(1) }),
      (err) => err && err.status === 429 && err.code === "TTS_MONTHLY_LIMIT",
    );
    const neural = service
      .getStatus()
      .usage.tiers.find((t) => t.provider === "google-cloud" && t.tier === "neural2");
    assert.equal(neural.chars, 100);
    assert.ok(neural.chars <= 100);
  });

  await withTtsTestEnv(async ({ tmpRoot, db }) => {
    let shouldFail = true;
    const service = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: async () => {
        if (shouldFail) {
          shouldFail = false;
          return new Response(JSON.stringify({ error: { message: "upstream down" } }), {
            status: 502,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ audioContent: Buffer.from([1, 2, 3]).toString("base64") }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    service.updateConfig({
      provider: "google-cloud",
      apiKey: "AIzaSyReservationReleaseKey12345",
      voice: "vi-VN-Neural2-A",
      speakingRate: 1.0,
      monthlyCharLimit: 100,
      autoFallbackToNeural2: false,
    });
    const text = "E".repeat(79); // 80 chars after cleaning
    await assert.rejects(
      () => service.synthesize({ rawText: text }),
      (err) => err && err.status === 502,
    );
    // Reservation from the failed request must be released, so 80 chars still fit.
    const ok = await service.synthesize({ rawText: text });
    assert.equal(ok.cached, false);
  });
});

test("planId locks voice/rate across chunks and updateConfig invalidates old plans with 409 TTS_PLAN_STALE", async () => {
  await withTtsTestEnv(async ({ tmpRoot, db }) => {
    const calls = [];
    const service = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: makeFakeTtsFetch(calls),
    });
    service.updateConfig({
      provider: "google-cloud",
      apiKey: "AIzaSyStaleTestKey12345678901",
      voice: "vi-VN-Chirp3-HD-Kore",
      speakingRate: 1.1,
      monthlyCharLimit: 100_000,
    });
    const rawText = Array.from(
      { length: 10 },
      (_, i) => `Câu số ${i + 1} kiểm tra giọng cố định theo kế hoạch phát trực tiếp.`,
    ).join(" ");
    const plan = service.planPlayback({ rawText });
    assert.ok(plan.chunks.length >= 2);

    const r0 = await service.synthesizePlanChunk({ planId: plan.planId, chunkIndex: 0 });
    const r1 = await service.synthesizePlanChunk({ planId: plan.planId, chunkIndex: 1 });
    assert.equal(r0.voice, "vi-VN-Chirp3-HD-Kore");
    assert.equal(r1.voice, "vi-VN-Chirp3-HD-Kore");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].body.voice.name, "vi-VN-Chirp3-HD-Kore");
    assert.equal(calls[1].body.voice.name, "vi-VN-Chirp3-HD-Kore");
    assert.equal(calls[0].body.audioConfig.speakingRate, 1.1);
    assert.equal(calls[1].body.audioConfig.speakingRate, 1.1);

    service.updateConfig({ voice: "vi-VN-Neural2-D", speakingRate: 1.5 });
    await assert.rejects(
      () => service.synthesizePlanChunk({ planId: plan.planId, chunkIndex: 2 }),
      (err) => err && err.status === 409 && err.code === "TTS_PLAN_STALE",
    );
  });
});

test("synthesize schema ignores precleaned and turn-based synthesis always strips markdown and code blocks", async () => {
  await withTtsTestEnv(async ({ tmpRoot, db, repo }) => {
    const calls = [];
    const service = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: makeFakeTtsFetch(calls),
    });
    service.updateConfig({
      provider: "google-cloud",
      apiKey: "AIzaSyCleaningTestKey123456789",
      voice: "vi-VN-Chirp3-HD-Kore",
      speakingRate: 1.0,
      monthlyCharLimit: 100_000,
    });
    const session = repo.createSession({
      kind: "conversation",
      projectId: null,
      workDir: tmpRoot,
      isScratch: true,
      title: "Cleaning test",
      adapterId: "codex",
      model: "gpt-test",
      permissionMode: "default",
    });
    const turnId = "turn-cleaning-test";
    repo.createTurn({
      id: turnId,
      sessionId: session.id,
      prompt: "hi",
      adapterId: "codex",
      model: "gpt-test",
      permissionMode: "default",
      status: "completed",
      startedAt: Date.now(),
    });
    repo.updateTurnLive(turnId, {
      text: "### Tiêu đề\n\n**Đậm** và `code`\n\n```ts\nconst secret = 1;\n```\n\nKết thúc.",
    });

    const app = new Hono();
    registerTtsRoutes(app, { ttsService: service, repo });
    const turnRes = await app.request("/api/tts/synthesize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: session.id, turnId, precleaned: true }),
    });
    assert.equal(turnRes.status, 200);
    assert.equal(calls.length, 1);
    const fromTurn = calls[0].body.input.text;
    assert.ok(!fromTurn.includes("**"));
    assert.ok(!fromTurn.includes("###"));
    assert.ok(!fromTurn.includes("const secret"));
    assert.ok(fromTurn.includes("Kết thúc"));

    const rawRes = await app.request("/api/tts/synthesize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "**Đậm** không được giữ dấu sao", precleaned: true }),
    });
    assert.equal(rawRes.status, 200);
    assert.equal(calls.length, 2);
    assert.ok(!calls[1].body.input.text.includes("**"));
    assert.ok(calls[1].body.input.text.includes("Đậm"));
  });
});

test("planPlayback counts duplicate identical uncached chunks only once", async () => {
  await withTtsTestEnv(async ({ tmpRoot, db }) => {
    const calls = [];
    const sentence =
      "Đây là một câu kiểm tra trùng lặp nội dung khá dài để tạo thành một khối phát trực tiếp hoàn chỉnh và dễ nghe trong kế hoạch đọc của chúng ta.";
    const cleanedSentence = cleanMarkdownForSpeech(sentence);
    const sentenceChars = countTtsCharacters(cleanedSentence);
    assert.ok(sentenceChars > 20 && sentenceChars <= 200);
    assert.ok(sentenceChars * 2 + 1 > 200);

    const service = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: makeFakeTtsFetch(calls),
    });
    service.updateConfig({
      provider: "google-cloud",
      apiKey: "AIzaSyDedupeKey123456789012345",
      voice: "vi-VN-Chirp3-HD-Kore",
      speakingRate: 1.0,
      monthlyCharLimit: sentenceChars + 20,
      autoFallbackToNeural2: true,
    });

    const rawText = `${sentence} ${sentence}`;
    const plan = service.planPlayback({ rawText });
    assert.equal(plan.chunks.length, 2);
    assert.equal(plan.chunks[0].text, plan.chunks[1].text);
    assert.equal(plan.voice, "vi-VN-Chirp3-HD-Kore");
    assert.equal(plan.fallbackFrom, undefined);
    assert.equal(plan.totalChars, sentenceChars * 2);

    const first = await service.synthesizePlanChunk({ planId: plan.planId, chunkIndex: 0 });
    assert.equal(first.cached, false);
    const second = await service.synthesizePlanChunk({ planId: plan.planId, chunkIndex: 1 });
    assert.equal(second.cached, true);
    assert.equal(calls.length, 1);
  });
});

test("legacy synthesize fallback does not share an inflight promise with a planned Chirp chunk", async () => {
  await withTtsTestEnv(async ({ tmpRoot, db }) => {
    const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xf3]);
    let gate = null;
    let releaseGate = () => {};
    const service = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: async () => {
        if (gate) await gate;
        return new Response(JSON.stringify({ audioContent: fakeMp3.toString("base64") }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    service.updateConfig({
      provider: "google-cloud",
      apiKey: "AIzaSyInflightFallbackKey1234567",
      voice: "vi-VN-Chirp3-HD-Kore",
      speakingRate: 1.0,
      monthlyCharLimit: 400,
      autoFallbackToNeural2: true,
    });
    const legacyText = "L".repeat(199); // cleaned -> 200 chars, single chunk
    const plan = service.planPlayback({ rawText: legacyText });
    assert.equal(plan.chunks.length, 1);
    assert.equal(plan.voice, "vi-VN-Chirp3-HD-Kore");

    // Commit 250 Chirp chars so legacy synth (200 chars) must fallback to Neural2.
    const seed = await service.synthesize({ rawText: "S".repeat(249) });
    assert.equal(seed.voice, "vi-VN-Chirp3-HD-Kore");

    gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    const legacyPromise = service.synthesize({ rawText: legacyText });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const planChunkPromise = service
      .synthesizePlanChunk({ planId: plan.planId, chunkIndex: 0 })
      .then(
        () => ({ rejected: false, error: null }),
        (error) => ({ rejected: true, error }),
      );
    await new Promise((resolve) => setTimeout(resolve, 10));
    releaseGate();
    gate = null;

    const [legacyOutcome, planOutcome] = await Promise.allSettled([
      legacyPromise,
      planChunkPromise,
    ]);
    assert.equal(legacyOutcome.status, "fulfilled");
    assert.equal(legacyOutcome.value.voice, "vi-VN-Neural2-A");
    assert.equal(legacyOutcome.value.fallbackFrom, "vi-VN-Chirp3-HD-Kore");
    assert.equal(planOutcome.status, "fulfilled");
    assert.equal(planOutcome.value.rejected, true);
    assert.equal(planOutcome.value.error.status, 429);
    assert.equal(planOutcome.value.error.code, "TTS_MONTHLY_LIMIT");

    // After the legacy fallback commits, a Chirp-locked plan chunk still cannot silently use Neural2.
    await assert.rejects(
      () => service.synthesizePlanChunk({ planId: plan.planId, chunkIndex: 0 }),
      (err) => err && err.status === 429 && err.code === "TTS_MONTHLY_LIMIT",
    );
  });
});

test("testVoice reserves quota atomically and fails 429 under concurrent cap pressure", async () => {
  await withTtsTestEnv(async ({ tmpRoot, db }) => {
    const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xf3]);
    let releaseGate = () => {};
    const gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    const service = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: async () => {
        await gate;
        return new Response(JSON.stringify({ audioContent: fakeMp3.toString("base64") }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    service.updateConfig({
      provider: "google-cloud",
      apiKey: "AIzaSyTestVoiceQuotaKey1234567",
      voice: "vi-VN-Neural2-A",
      speakingRate: 1.0,
      monthlyCharLimit: 100,
      autoFallbackToNeural2: false,
    });

    const p1 = service.testVoice({ text: "T".repeat(79) });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await assert.rejects(
      () => service.testVoice({ text: "U".repeat(79) }),
      (err) => err && err.status === 429 && err.code === "TTS_MONTHLY_LIMIT",
    );
    releaseGate();
    const r1 = await p1;
    assert.equal(r1.chars, 79);
    assert.equal(r1.voice, "vi-VN-Chirp3-HD-Kore");
    const chirp = service
      .getStatus()
      .usage.tiers.find((t) => t.provider === "google-cloud" && t.tier === "chirp3-hd");
    assert.equal(chirp.chars, 79);
  });
});

test("planPlayback does not double-count an in-flight chunk key against quota", async () => {
  await withTtsTestEnv(async ({ tmpRoot, db }) => {
    const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xf3]);
    let releaseGate = () => {};
    const gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    const service = new TtsService({
      db,
      cacheDir: path.join(tmpRoot, "cache", "tts"),
      fetchImpl: async () => {
        await gate;
        return new Response(JSON.stringify({ audioContent: fakeMp3.toString("base64") }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    service.updateConfig({
      provider: "google-cloud",
      apiKey: "AIzaSyPlanInflightKey123456789",
      voice: "vi-VN-Neural2-A",
      speakingRate: 1.0,
      monthlyCharLimit: 100,
      autoFallbackToNeural2: false,
    });
    const text = "P".repeat(59); // cleaned -> 60 chars
    const synthPromise = service.synthesize({ rawText: text });
    await new Promise((resolve) => setTimeout(resolve, 10));

    // 60 chars committed/reserved: plan must not add the same in-flight key again.
    const plan = service.planPlayback({ rawText: text });
    assert.equal(plan.voice, "vi-VN-Neural2-A");
    assert.equal(plan.chunks.length, 1);
    assert.equal(plan.chunks[0].cached, false);

    releaseGate();
    const result = await synthPromise;
    assert.equal(result.cached, false);
  });
});

test("ttsPlayer streams via planId/chunkIndex, pauses while loading, validates metadata, and evicts corrupted cache", async () => {
  const origAudio = globalThis.Audio;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;
  const origApi = globalThis.__ttsPlayerTestApi;
  const createdUrls = [];
  const revokedUrls = [];
  let lastAudio = null;

  class FakeAudio extends EventTarget {
    constructor() {
      super();
      this.preload = "";
      this.src = "";
      this.paused = true;
      this.ended = false;
      this.currentTime = 0;
      this.duration = 10;
      this.playbackRate = 1;
      this.playCount = 0;
      lastAudio = this;
    }
    play() {
      this.playCount += 1;
      this.paused = false;
      this.ended = false;
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
      this.dispatchEvent(new Event("pause"));
    }
    load() {}
    removeAttribute(name) {
      if (name === "src") this.src = "";
    }
    getAttribute(name) {
      return name === "src" ? this.src || null : null;
    }
    finish() {
      this.currentTime = this.duration;
      this.ended = true;
      this.paused = true;
      this.dispatchEvent(new Event("ended"));
    }
  }

  globalThis.Audio = FakeAudio;
  URL.createObjectURL = () => {
    const url = `blob:tts-test-${createdUrls.length + 1}`;
    createdUrls.push(url);
    return url;
  };
  URL.revokeObjectURL = (url) => {
    revokedUrls.push(url);
  };

  const planCalls = [];
  const synthCalls = [];
  const makeResult = (overrides = {}) => ({
    blob: new Blob(["mp3"]),
    provider: "google-cloud",
    voice: "vi-VN-Chirp3-HD-Kore",
    tier: "chirp3-hd",
    chars: 8,
    cached: false,
    latencyMs: 1,
    ...overrides,
  });
  const makePlan = (planId, chunkCount) => ({
    planId,
    provider: "google-cloud",
    voice: "vi-VN-Chirp3-HD-Kore",
    tier: "chirp3-hd",
    speakingRate: 1.1,
    totalChars: chunkCount * 8,
    chunks: Array.from({ length: chunkCount }, (_, index) => ({
      index,
      text: `Câu ${index + 1}.`,
      chars: 8,
      cached: false,
    })),
  });

  const apiImpl = {
    planTts: async (body, signal) => {
      planCalls.push({ body, hasSignal: Boolean(signal) });
      return makePlan("plan-player-1", 3);
    },
    synthesizeTts: async (body, signal) => {
      synthCalls.push({ body, hasSignal: Boolean(signal) });
      return makeResult();
    },
  };
  globalThis.__ttsPlayerTestApi = apiImpl;

  const loaderSource = [
    "export async function resolve(specifier, context, nextResolve) {",
    "  if (specifier === 'react') {",
    "    return { url: 'data:text/javascript,export const useEffect=()=>{};export const useState=(init)=>[init,()=>{}];', shortCircuit: true };",
    "  }",
    "  if (specifier === './api' && context.parentURL && context.parentURL.includes('/apps/web/src/lib/ttsPlayer.ts')) {",
    "    return { url: 'data:text/javascript,export const api = globalThis.__ttsPlayerTestApi;', shortCircuit: true };",
    "  }",
    "  return nextResolve(specifier, context);",
    "}",
  ].join("\n");

  try {
    const { register } = await import("node:module");
    register(`data:text/javascript,${encodeURIComponent(loaderSource)}`);
    const { ttsPlayer } = await import("../../../../apps/web/src/lib/ttsPlayer.ts");
    ttsPlayer.clearMemoryCache();

    const res = await ttsPlayer.playTurn({
      turnId: "turn-stream-1",
      sessionId: "sess-1",
      text: "raw",
    });
    assert.equal(res.chunkCount, 3);
    assert.equal(res.voice, "vi-VN-Chirp3-HD-Kore");
    assert.deepEqual(planCalls[0].body, { sessionId: "sess-1", turnId: "turn-stream-1" });
    assert.equal(planCalls[0].hasSignal, true);
    assert.deepEqual(synthCalls[0].body, { planId: "plan-player-1", chunkIndex: 0 });
    assert.equal(synthCalls[0].hasSignal, true);

    // At most one chunk prefetched ahead while chunk 0 plays.
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(synthCalls.map((c) => c.body.chunkIndex), [0, 1]);
    let snap = ttsPlayer.getSnapshot("turn-stream-1");
    assert.equal(snap.status, "playing");
    assert.equal(snap.chunkIndex, 0);
    assert.equal(snap.chunkCount, 3);

    lastAudio.finish();
    await new Promise((resolve) => setTimeout(resolve, 5));
    snap = ttsPlayer.getSnapshot("turn-stream-1");
    assert.equal(snap.chunkIndex, 1);
    assert.equal(snap.status, "playing");
    assert.deepEqual(synthCalls.map((c) => c.body.chunkIndex), [0, 1, 2]);

    // A late ended event from the previous source must not interrupt chunk 1.
    const currentSrc = lastAudio.src;
    lastAudio.dispatchEvent(new Event("ended"));
    assert.equal(ttsPlayer.getSnapshot("turn-stream-1").chunkIndex, 1);
    assert.equal(lastAudio.src, currentSrc);

    lastAudio.finish();
    await new Promise((resolve) => setTimeout(resolve, 5));
    lastAudio.finish();
    assert.equal(ttsPlayer.getSnapshot("turn-stream-1").status, "idle");

    // Replay from memory cache: no new plan/synthesis calls.
    const plansBeforeReplay = planCalls.length;
    const synthsBeforeReplay = synthCalls.length;
    await ttsPlayer.playTurn({
      turnId: "turn-stream-1",
      sessionId: "sess-1",
      text: "raw",
    });
    assert.equal(planCalls.length, plansBeforeReplay);
    assert.equal(synthCalls.length, synthsBeforeReplay);
    assert.equal(ttsPlayer.getSnapshot("turn-stream-1").chunkCount, 3);
    ttsPlayer.stop();

    // Corrupted cached playback: onError fired, entry evicted so next play re-plans.
    const cacheErrors = [];
    await ttsPlayer.playTurn({
      turnId: "turn-stream-1",
      sessionId: "sess-1",
      text: "raw",
      onError: (err) => cacheErrors.push(err),
    });
    lastAudio.dispatchEvent(new Event("error"));
    assert.equal(cacheErrors.length, 1);
    assert.equal(ttsPlayer.getSnapshot("turn-stream-1").status, "idle");
    const synthsBeforeEvictedReplay = synthCalls.length;
    await ttsPlayer.playTurn({
      turnId: "turn-stream-1",
      sessionId: "sess-1",
      text: "raw",
    });
    assert.ok(synthCalls.length > synthsBeforeEvictedReplay, "evicted cache should re-synthesize");
    ttsPlayer.stop();

    // Pause during initial loading: chunk resolves but must not autoplay until resumed.
    let resolvePendingChunk0;
    const pendingChunk0 = new Promise((resolve) => {
      resolvePendingChunk0 = resolve;
    });
    apiImpl.planTts = async (body, signal) => {
      planCalls.push({ body, hasSignal: Boolean(signal) });
      return makePlan("plan-player-2", 2);
    };
    apiImpl.synthesizeTts = async (body, signal) => {
      synthCalls.push({ body, hasSignal: Boolean(signal) });
      if (body.planId === "plan-player-2" && body.chunkIndex === 0) {
        return pendingChunk0;
      }
      return makeResult();
    };
    const loadPromise = ttsPlayer.playTurn({
      turnId: "turn-stream-2",
      sessionId: "sess-2",
      text: "raw2",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(ttsPlayer.getSnapshot("turn-stream-2").status, "loading");
    ttsPlayer.togglePause("turn-stream-2");
    assert.equal(ttsPlayer.getSnapshot("turn-stream-2").status, "paused");
    resolvePendingChunk0(makeResult());
    await loadPromise;
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(ttsPlayer.getSnapshot("turn-stream-2").status, "paused");
    ttsPlayer.togglePause("turn-stream-2");
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(ttsPlayer.getSnapshot("turn-stream-2").status, "playing");
    ttsPlayer.stop();

    // Metadata mismatch on chunk > 0 notifies onError and stops playback.
    const mismatchErrors = [];
    apiImpl.planTts = async (body, signal) => {
      planCalls.push({ body, hasSignal: Boolean(signal) });
      return makePlan("plan-player-3", 2);
    };
    apiImpl.synthesizeTts = async (body, signal) => {
      synthCalls.push({ body, hasSignal: Boolean(signal) });
      if (body.planId === "plan-player-3" && body.chunkIndex === 1) {
        return makeResult({ voice: "vi-VN-Wrong-Voice" });
      }
      return makeResult();
    };
    await ttsPlayer.playTurn({
      turnId: "turn-stream-3",
      sessionId: "sess-3",
      text: "raw3",
      onError: (err) => mismatchErrors.push(err),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(mismatchErrors.length, 1);
    assert.match(mismatchErrors[0].message, /không khớp/i);
    assert.equal(ttsPlayer.getSnapshot("turn-stream-3").status, "idle");

    // Late resolution after switching turns must not mutate the new turn or auto-play.
    let resolveLate;
    const latePromise = new Promise((resolve) => {
      resolveLate = resolve;
    });
    const lateErrors = [];
    let lateSignal = null;
    apiImpl.planTts = async (body, signal) => {
      planCalls.push({ body, hasSignal: Boolean(signal) });
      return body.turnId === "turn-late-4"
        ? makePlan("plan-late-4", 1)
        : makePlan("plan-late-5", 1);
    };
    apiImpl.synthesizeTts = async (body, signal) => {
      synthCalls.push({ body, hasSignal: Boolean(signal) });
      if (body.planId === "plan-late-4") {
        lateSignal = signal;
        return latePromise;
      }
      return makeResult();
    };
    const latePlayPromise = ttsPlayer.playTurn({
      turnId: "turn-late-4",
      sessionId: "sess-4",
      text: "raw4",
      onError: (err) => lateErrors.push(err),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const switched = await ttsPlayer.playTurn({
      turnId: "turn-late-5",
      sessionId: "sess-5",
      text: "raw5",
      onError: (err) => lateErrors.push(err),
    });
    assert.equal(switched.chunkCount, 1);
    assert.equal(lateSignal.aborted, true);
    assert.equal(ttsPlayer.getSnapshot("turn-late-5").status, "playing");
    const srcBeforeLate = lastAudio.src;
    const playsBeforeLate = lastAudio.playCount;
    resolveLate(makeResult());
    assert.equal(await latePlayPromise, null);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(ttsPlayer.getSnapshot("turn-late-4").status, "idle");
    assert.equal(ttsPlayer.getSnapshot("turn-late-5").status, "playing");
    assert.equal(lastAudio.src, srcBeforeLate);
    assert.equal(lastAudio.playCount, playsBeforeLate);
    assert.equal(lateErrors.length, 0);
    ttsPlayer.stop();

    // Late resolution after explicit stop() must not auto-play or notify onError.
    let resolveStopped;
    const stoppedPromise = new Promise((resolve) => {
      resolveStopped = resolve;
    });
    const stopErrors = [];
    let stoppedSignal = null;
    apiImpl.planTts = async (body, signal) => {
      planCalls.push({ body, hasSignal: Boolean(signal) });
      return makePlan("plan-late-6", 1);
    };
    apiImpl.synthesizeTts = async (body, signal) => {
      synthCalls.push({ body, hasSignal: Boolean(signal) });
      if (body.planId === "plan-late-6") {
        stoppedSignal = signal;
        return stoppedPromise;
      }
      return makeResult();
    };
    const stoppedPlayPromise = ttsPlayer.playTurn({
      turnId: "turn-late-6",
      sessionId: "sess-6",
      text: "raw6",
      onError: (err) => stopErrors.push(err),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    ttsPlayer.stop();
    assert.equal(stoppedSignal.aborted, true);
    const playsAfterStop = lastAudio.playCount;
    resolveStopped(makeResult());
    assert.equal(await stoppedPlayPromise, null);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(ttsPlayer.getSnapshot("turn-late-6").status, "idle");
    assert.equal(lastAudio.playCount, playsAfterStop);
    assert.equal(stopErrors.length, 0);

    ttsPlayer.clearMemoryCache();
    assert.ok(revokedUrls.length > 0, "cache eviction/clear must revoke object URLs");
  } finally {
    globalThis.Audio = origAudio;
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
    if (origApi === undefined) delete globalThis.__ttsPlayerTestApi;
    else globalThis.__ttsPlayerTestApi = origApi;
  }
});
