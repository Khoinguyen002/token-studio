import assert from "node:assert/strict";
import test from "node:test";
import {
  CLAUDE_PROVIDER_ADAPTERS,
  parseStaliAmount,
  parseStaliPricingHtml,
  resolveClaudeProviderAdapter,
  sanitizeClaudePricing,
} from "../../dist/claude-code/service.js";

const row = (id, unit, price, min, ctx) =>
  `<tr><td><code><a href="/vi/models/x">${id}</a></code></td><td><a href="/vi/models/x">Name</a></td><td>claude</td><td>${unit}</td><td>${price}</td><td>${min}</td><td>${ctx}</td><td>anthropic</td></tr>`;

const sampleHtml = `<table><thead><tr><th scope="col">Model ID</th><th scope="col">Tên hiển thị</th></tr></thead><tbody>${[
  row("claude-sonnet-5-5", "1M token", "7.700 ST/1M tok", "100 ST", "1M"),
  row("stali/claude-sonnet-5-5-medium", "1M token", "26.800 ST/1M tok", "300 ST", "1M"),
  row("req/claude-sonnet-5-5", "Theo lượt", "1.200 ST/req", "-", "1M"),
  row("claude-haiku-4-5", "1M token", "4.000 ST/1M tok", "50 ST", "200K"),
].join("")}</tbody></table>`;

test("parseStaliAmount handles Vietnamese thousands separators", () => {
  assert.equal(parseStaliAmount("37.700 ST/1M tok"), 37700);
  assert.equal(parseStaliAmount("1.200 ST/req"), 1200);
  assert.equal(parseStaliAmount("400 ST"), 400);
  assert.equal(parseStaliAmount("-"), undefined);
});

test("parseStaliPricingHtml parses token, stali/ and req/ lanes", () => {
  const map = parseStaliPricingHtml(sampleHtml);
  assert.equal(map.size, 4);

  const sonnet = map.get("claude-sonnet-5-5");
  assert.deepEqual(sonnet, {
    pricing: {
      inputPerMillion: 7700,
      outputPerMillion: 7700,
      cacheReadPerMillion: 7700,
      cacheWritePerMillion: 7700,
      minChargePerCall: 100,
      currency: "VND",
      source: "stali-web",
    },
    contextWindow: 1_000_000,
  });

  assert.equal(map.get("stali/claude-sonnet-5-5-medium")?.pricing.inputPerMillion, 26800);

  const req = map.get("req/claude-sonnet-5-5");
  assert.deepEqual(req?.pricing, { perRequest: 1200, currency: "VND", source: "stali-web" });

  assert.equal(map.get("claude-haiku-4-5")?.contextWindow, 200_000);
});

test("resolveClaudeProviderAdapter matches by host", () => {
  assert.equal(resolveClaudeProviderAdapter("https://api.stali.vn")?.id, "stali");
  assert.equal(resolveClaudeProviderAdapter("https://ai.gamikey.com")?.id, "gamikey");
  assert.equal(resolveClaudeProviderAdapter("https://api.anthropic.com"), undefined);
  assert.equal(resolveClaudeProviderAdapter("https://evilstali.vn"), undefined);
  assert.equal(resolveClaudeProviderAdapter("not a url"), undefined);
  assert.equal(CLAUDE_PROVIDER_ADAPTERS.find((a) => a.id === "stali")?.balance, "none");
});

test("sanitizeClaudePricing keeps perRequest-only pricing", () => {
  assert.deepEqual(sanitizeClaudePricing({ perRequest: 100, currency: "VND", source: "stali-web" }), {
    perRequest: 100,
    currency: "VND",
    source: "stali-web",
  });
});
