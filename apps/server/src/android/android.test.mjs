import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AndroidReleaseService,
  fetchGitHubAssetBytes,
  parseAndroidRelease,
} from "../../dist/android/release-service.js";

test("parseAndroidRelease merges metadata and picks kstudio-android.apk", () => {
  const info = parseAndroidRelease(
    "Khoinguyen002/token-studio",
    "android-latest",
    {
      published_at: "2026-11-24T12:00:00Z",
      assets: [
        { id: 10, name: "kstudio-android.json", size: 120 },
        { id: 20, name: "kstudio-android.apk", size: 3500000, updated_at: "2026-11-24T12:01:00Z" },
      ],
    },
    {
      versionName: "1.0.0",
      versionCode: 42,
      buildType: "release",
      hasFirebase: true,
      commitSha: "abcdef1234567",
      builtAt: "2026-11-24T12:00:30Z",
    },
  );
  assert.equal(info.available, true);
  assert.equal(info.assetId, 20);
  assert.equal(info.fileName, "kstudio-android-v1.0.0-b42.apk");
  assert.equal(info.buildType, "release");
  assert.equal(info.hasFirebase, true);
  assert.equal(info.downloadUrl, "/api/android/download");
});

test("parseAndroidRelease returns unavailable when release has no APK", () => {
  const info = parseAndroidRelease("o/r", "android-latest", { assets: [{ id: 1, name: "notes.txt" }] });
  assert.equal(info.available, false);
});

test("fetchGitHubAssetBytes strips Authorization on redirect", async () => {
  const calls = [];
  const mockFetch = async (url, init = {}) => {
    calls.push({ url, headers: init.headers ?? {}, redirect: init.redirect });
    if (calls.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: "https://objects.githubusercontent.com/signed-apk" },
      });
    }
    return new Response(Buffer.from("PK\x03\x04apk-bytes"), { status: 200 });
  };

  const buf = await fetchGitHubAssetBytes(
    "https://api.github.com/repos/o/r/releases/assets/20",
    "secret-tok",
    mockFetch,
  );
  assert.equal(buf.toString("utf8"), "PK\x03\x04apk-bytes");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers.Authorization, "Bearer secret-tok");
  assert.equal(calls[1].headers.Authorization, undefined);
});

test("AndroidReleaseService caches APK atomically and prunes stale cached versions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "android-rel-"));
  let currentAssetId = 101;
  let assetFetchCount = 0;

  const mockFetch = async (url) => {
    if (url.includes("/releases/tags/")) {
      return new Response(
        JSON.stringify({
          assets: [
            { id: currentAssetId, name: "kstudio-android.apk", size: 8 },
            { id: 999, name: "kstudio-android.json", size: 60 },
          ],
        }),
        { status: 200 },
      );
    }
    if (url.endsWith("/assets/999")) {
      return new Response(
        JSON.stringify({ versionName: "1.0.0", versionCode: currentAssetId, buildType: "release", hasFirebase: true }),
        { status: 200 },
      );
    }
    assetFetchCount++;
    return new Response(Buffer.from(`PK-v-${currentAssetId}`), { status: 200 });
  };

  const svc = new AndroidReleaseService({
    cacheDir: dir,
    repo: "o/r",
    tag: "android-latest",
    tokenProvider: async () => "tok",
    fetchImpl: mockFetch,
  });

  const first = await svc.getApkFile();
  assert.ok(first);
  assert.equal(first.sizeBytes, 8);
  assert.equal(assetFetchCount, 1);

  const second = await svc.getApkFile();
  assert.equal(second.filePath, first.filePath);
  assert.equal(assetFetchCount, 1);

  // Rotate to new release assetId and force refresh
  currentAssetId = 202;
  await svc.getLatest(true);
  const third = await svc.getApkFile();
  assert.ok(third);
  assert.equal(assetFetchCount, 2);
  assert.equal(fs.existsSync(first.filePath), false);
  assert.equal(fs.existsSync(third.filePath), true);
});
