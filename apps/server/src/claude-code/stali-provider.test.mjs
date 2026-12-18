import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CLAUDE_GATEWAY_ADAPTERS,
  ClaudeCodeService,
  detectClaudeProviderId,
  parseStaliAmount,
  parseStaliPricingHtml,
  resolveClaudeGatewayAdapter,
  sanitizeClaudePricing,
} from "../../dist/claude-code/service.js";
import { invalidateStoredConfigCache, loadStoredConfig } from "../../dist/config.js";

const row = (id, unit, price, min, ctx) =>
  `<tr><td><code><a href="/vi/models/x">${id}</a></code></td><td><a href="/vi/models/x">Name</a></td><td>claude</td><td>${unit}</td><td>${price}</td><td>${min}</td><td>${ctx}</td><td>anthropic</td></tr>`;

const sampleHtml = `<table><thead><tr><th scope="col">Model ID</th><th scope="col">Tên hiển thị</th></tr></thead><tbody>${[
  row("claude-sonnet-5-5", "1M token", "7.700 ST/1M tok", "100 ST", "1M"),
  row("stali/claude-sonnet-5-5-medium", "1M token", "26.800 ST/1M tok", "300 ST", "1M"),
  row("req/claude-sonnet-5-5", "Theo lượt", "1.200 ST/req", "-", "1M"),
  row("free/deepseek-v4-flash", "1M token", "0 ST/1M tok", "-", "1M"),
  row("claude-haiku-4-5", "1M token", "4.000 ST/1M tok", "50 ST", "200K"),
].join("")}</tbody></table>`;

test("parseStaliAmount handles Vietnamese thousands separators", () => {
  assert.equal(parseStaliAmount("37.700 ST/1M tok"), 37700);
  assert.equal(parseStaliAmount("1.200 ST/req"), 1200);
  assert.equal(parseStaliAmount("400 ST"), 400);
  assert.equal(parseStaliAmount("-"), undefined);
});

test("parseStaliPricingHtml parses token, stali/, req/ and free/ 0 ST lanes", () => {
  const map = parseStaliPricingHtml(sampleHtml);
  assert.equal(map.size, 5);

  const sonnet = map.get("claude-sonnet-5-5");
  assert.deepEqual(sonnet, {
    pricing: {
      inputPerMillion: 7700,
      outputPerMillion: 7700,
      cacheReadPerMillion: 7700,
      cacheWritePerMillion: 7700,
      minChargePerCall: 100,
      currency: "VND",
      source: "web",
      sourceLabel: "Stali",
      providerId: "stali",
    },
    contextWindow: 1_000_000,
  });

  assert.equal(map.get("stali/claude-sonnet-5-5-medium")?.pricing.inputPerMillion, 26800);

  const req = map.get("req/claude-sonnet-5-5");
  assert.deepEqual(req?.pricing, {
    perRequest: 1200,
    currency: "VND",
    source: "web",
    sourceLabel: "Stali",
    providerId: "stali",
  });

  const freeDs = map.get("free/deepseek-v4-flash");
  assert.deepEqual(freeDs, {
    pricing: {
      inputPerMillion: 0,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
      currency: "VND",
      source: "web",
      sourceLabel: "Stali",
      providerId: "stali",
    },
    contextWindow: 1_000_000,
  });

  assert.equal(map.get("claude-haiku-4-5")?.contextWindow, 200_000);
});

test("detectClaudeProviderId and resolveClaudeGatewayAdapter match by host", () => {
  assert.equal(detectClaudeProviderId("https://api.stali.vn"), "stali");
  assert.equal(detectClaudeProviderId("https://ai.gamikey.com"), "gamikey");
  assert.equal(detectClaudeProviderId("https://openrouter.ai/api"), "openrouter");
  assert.equal(detectClaudeProviderId("https://api.anthropic.com"), "anthropic");
  assert.equal(detectClaudeProviderId("https://evilstali.vn"), "custom");
  assert.equal(detectClaudeProviderId("not a url"), "custom");
  assert.equal(resolveClaudeGatewayAdapter("https://api.stali.vn").id, "stali");
  assert.equal(resolveClaudeGatewayAdapter("https://custom.local", "openrouter").id, "openrouter");
  assert.equal(CLAUDE_GATEWAY_ADAPTERS.find((a) => a.id === "stali")?.capabilities.webPricing, true);
});

test("sanitizeClaudePricing keeps perRequest-only pricing", () => {
  assert.deepEqual(sanitizeClaudePricing({ perRequest: 100, currency: "VND", source: "stali-web" }), {
    perRequest: 100,
    currency: "VND",
    source: "stali-web",
  });
});

test("ClaudeCodeService strips foreign web pricing on provider switch and force-refreshes pricing", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "studio-stali-sync-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = tmpRoot;
  invalidateStoredConfigCache();

  const fakeBin = path.join(tmpRoot, "claude");
  fs.writeFileSync(fakeBin, "#!/usr/bin/env sh\nexit 0\n", { mode: 0o755 });

  let pricingHits = 0;
  let currentSonnetPrice = "7.700 ST/1M tok";
  const fetchImpl = async (url) => {
    if (String(url).includes("/vi/pricing")) {
      pricingHits += 1;
      const html = `<table><tbody>${[
        row("claude-sonnet-5-5", "1M token", currentSonnetPrice, "100 ST", "1M"),
        row("free/deepseek-v4-flash", "1M token", "0 ST/1M tok", "-", "1M"),
      ].join("")}</tbody></table>`;
      return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response("Not found", { status: 404 });
  };

  const gamikeySonnetPricing = {
    inputPerMillion: 2,
    outputPerMillion: 10,
    cacheReadPerMillion: 0.1,
    currency: "USD",
    source: "gamikey-web",
  };

  const runtimeConfig = {
    claudeCode: {
      baseUrl: "https://api.stali.vn",
      baseUrlSource: "config",
      authToken: "sk-stali-test-token-123456",
      authTokenSource: "config",
      authMode: "auth-token",
      defaultModel: "claude-sonnet-5-5",
      models: [
        {
          id: "claude-sonnet-5-5",
          label: "Claude Sonnet 5.5",
          contextWindow: 200_000,
          supportsEffort: true,
          pricing: { ...gamikeySonnetPricing },
        },
        {
          id: "free/deepseek-v4-flash",
          label: "DeepSeek V4 Flash (Free)",
          contextWindow: 200_000,
          supportsEffort: true,
          pricing: { ...gamikeySonnetPricing },
        },
        {
          id: "unmatched-gamikey-only",
          label: "Unmatched Legacy",
          contextWindow: 200_000,
          supportsEffort: false,
          pricing: { ...gamikeySonnetPricing },
        },
      ],
    },
  };

  try {
    const svc = new ClaudeCodeService({
      config: runtimeConfig,
      claudeHomeDir: path.join(tmpRoot, "claude-home"),
      binaryPathOverride: fakeBin,
      fetchImpl,
    });

    // 1. getStatus() strips stale gamikey-web pricing and enriches Stali VND pricing
    const status1 = await svc.getStatus();
    assert.equal(pricingHits, 1);

    const sonnet1 = status1.models.find((m) => m.id === "claude-sonnet-5-5");
    assert.equal(sonnet1?.pricing?.source, "web");
    assert.equal(sonnet1?.pricing?.sourceLabel, "Stali");
    assert.equal(sonnet1?.pricing?.providerId, "stali");
    assert.equal(sonnet1?.pricing?.currency, "VND");
    assert.equal(sonnet1?.pricing?.inputPerMillion, 7700);
    assert.equal(sonnet1?.contextWindow, 1_000_000);

    const freeDs = status1.models.find((m) => m.id === "free/deepseek-v4-flash");
    assert.equal(freeDs?.pricing?.source, "web");
    assert.equal(freeDs?.pricing?.providerId, "stali");
    assert.equal(freeDs?.pricing?.currency, "VND");
    assert.equal(freeDs?.pricing?.inputPerMillion, 0);

    const unmatched = status1.models.find((m) => m.id === "unmatched-gamikey-only");
    assert.equal(unmatched?.pricing, undefined);

    // 2. Non-forced getStatus() uses cached pricing map
    await svc.getStatus();
    assert.equal(pricingHits, 1);

    // 3. Forced getStatus({ force: true }) bypasses TTL and updates existing stali-web pricing
    currentSonnetPrice = "8.100 ST/1M tok";
    const statusForce = await svc.getStatus({ force: true });
    assert.equal(pricingHits, 2);
    assert.equal(
      statusForce.models.find((m) => m.id === "claude-sonnet-5-5")?.pricing?.inputPerMillion,
      8100,
    );

    // 4. Switching to api.anthropic.com requires a new token (origin-change guard) & strips Stali pricing
    await svc.updateConfig({
      baseUrl: "https://api.stali.vn",
      authToken: "sk-stali-test-token-123456",
      models: statusForce.models,
    });
    await assert.rejects(
      () => svc.updateConfig({ baseUrl: "https://api.anthropic.com" }),
      (err) => err?.status === 400,
    );
    const statusAnthropic = await svc.updateConfig({
      baseUrl: "https://api.anthropic.com",
      authToken: "sk-ant-fresh-token-123456",
    });
    assert.equal(statusAnthropic.models.find((m) => m.id === "claude-sonnet-5-5")?.pricing, undefined);
    assert.equal(statusAnthropic.models.find((m) => m.id === "free/deepseek-v4-flash")?.pricing, undefined);
    const stored = loadStoredConfig();
    assert.equal(stored.claudeCode?.models?.find((m) => m.id === "claude-sonnet-5-5")?.pricing, undefined);
    assert.equal(
      stored.claudeCode?.profiles?.[0]?.models?.find((m) => m.id === "claude-sonnet-5-5")?.pricing,
      undefined,
    );
  } finally {
    invalidateStoredConfigCache();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
