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
