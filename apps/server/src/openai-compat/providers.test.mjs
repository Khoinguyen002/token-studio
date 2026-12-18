import assert from "node:assert/strict";
import test from "node:test";
import { normalizeOpenAiCompatBaseUrl } from "@studio/protocol";
import {
  detectOpenAiCompatProviderId,
  fetchNoRedirect,
  getOpenAiCompatGatewayAdapterById,
  getOpenAiCompatProviderAliases,
  getOpenAiCompatProviderPresets,
  OPENAI_COMPAT_GATEWAY_ADAPTERS,
  resolveOpenAiCompatGatewayAdapter,
  sanitizeExtraHeaders,
  validateOpenAiCompatGatewayUrl,
} from "../../dist/openai-compat/providers/index.js";

test("OpenAI Compat gateway registry, detection, presets, and aliases behave consistently", () => {
  const ids = OPENAI_COMPAT_GATEWAY_ADAPTERS.map((a) => a.id);
  assert.deepEqual(ids, ["alibaba", "openrouter", "openai", "stali", "gamikey", "custom"]);

  assert.equal(
    detectOpenAiCompatProviderId("https://coding-intl.dashscope.aliyuncs.com/v1"),
    "alibaba",
  );
  assert.equal(
    detectOpenAiCompatProviderId("https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"),
    "alibaba",
  );
  assert.equal(detectOpenAiCompatProviderId("https://openrouter.ai/api/v1"), "openrouter");
  assert.equal(detectOpenAiCompatProviderId("https://api.openai.com/v1"), "openai");
  assert.equal(detectOpenAiCompatProviderId("https://api.stali.vn/v1"), "stali");
  assert.equal(detectOpenAiCompatProviderId("https://ai.gamikey.com/v1"), "gamikey");
  assert.equal(detectOpenAiCompatProviderId("https://evilopenrouter.ai/v1"), "custom");
  assert.equal(detectOpenAiCompatProviderId("https://evilstali.vn/v1"), "custom");
  assert.equal(detectOpenAiCompatProviderId("https://evilgamikey.com/v1"), "custom");
  assert.equal(detectOpenAiCompatProviderId("http://127.0.0.1:4000/v1"), "custom");

  // Known host overrides mismatched explicit providerId; unknown host respects explicit providerId
  assert.equal(
    resolveOpenAiCompatGatewayAdapter("https://openrouter.ai/api/v1", "alibaba").id,
    "openrouter",
  );
  assert.equal(
    resolveOpenAiCompatGatewayAdapter("http://127.0.0.1:4000/v1", "openrouter").id,
    "openrouter",
  );
  assert.equal(
    resolveOpenAiCompatGatewayAdapter("http://127.0.0.1:4000/v1", "stali").id,
    "stali",
  );
  assert.equal(
    resolveOpenAiCompatGatewayAdapter("http://127.0.0.1:4000/v1", "gamikey").id,
    "gamikey",
  );
  assert.equal(resolveOpenAiCompatGatewayAdapter("http://127.0.0.1:4000/v1").id, "custom");

  const presets = getOpenAiCompatProviderPresets();
  assert.equal(presets.length, 6);

  const orPreset = presets.find((p) => p.id === "openrouter");
  assert.equal(orPreset?.defaultBaseUrl, "https://openrouter.ai/api/v1");
  assert.equal(orPreset?.capabilities.modelsApi, true);
  assert.equal(orPreset?.capabilities.inlinePricing, true);
  assert.equal(orPreset?.capabilities.balanceQuota, true);
  assert.equal(orPreset?.capabilities.nightDiscount, false);
  assert.equal(orPreset?.capabilities.webSearch, false);
  assert.equal(orPreset?.capabilities.customHeaders, true);

  const alibabaPreset = presets.find((p) => p.id === "alibaba");
  assert.equal(alibabaPreset?.capabilities.nightDiscount, true);
  assert.equal(alibabaPreset?.capabilities.webSearch, true);
  assert.equal(alibabaPreset?.capabilities.balanceQuota, false);

  const staliPreset = presets.find((p) => p.id === "stali");
  assert.equal(staliPreset?.defaultBaseUrl, "https://api.stali.vn/v1");
  assert.equal(staliPreset?.tokenPlaceholder, "sk-stali-...");
  assert.equal(staliPreset?.capabilities.inlinePricing, true);
  assert.equal(staliPreset?.capabilities.balanceQuota, true);
  assert.equal(staliPreset?.capabilities.webSearch, true);

  const gamikeyPreset = presets.find((p) => p.id === "gamikey");
  assert.equal(gamikeyPreset?.defaultBaseUrl, "https://ai.gamikey.com/v1");
  assert.equal(gamikeyPreset?.tokenPlaceholder, "sk-gk-...");
  assert.equal(gamikeyPreset?.capabilities.inlinePricing, false);
  assert.equal(gamikeyPreset?.capabilities.balanceQuota, true);
  assert.equal(gamikeyPreset?.capabilities.webSearch, true);

  const aliases = getOpenAiCompatProviderAliases();
  assert.equal(aliases.get("alibaba"), "alibaba");
  assert.equal(aliases.get("token-plan"), "alibaba");
  assert.equal(aliases.get("openrouter-openai"), "openrouter");
  assert.equal(aliases.get("or-openai"), "openrouter");
  assert.equal(aliases.get("openai-api"), "openai");
  assert.equal(aliases.get("stali-openai"), "stali");
  assert.equal(aliases.get("stali-codex"), "stali");
  assert.equal(aliases.get("stali"), undefined);
  assert.equal(aliases.get("gamikey-openai"), "gamikey");
  assert.equal(aliases.get("gamikey-codex"), "gamikey");
  assert.equal(aliases.get("gamikey"), undefined);
});

test("openrouterAdapter normalizes baseUrl, injects headers, validates via /key, parses models & balance", async () => {
  const openrouter = getOpenAiCompatGatewayAdapterById("openrouter");
  assert.equal(openrouter.normalizeBaseUrl?.("https://openrouter.ai"), "https://openrouter.ai/api/v1");
  assert.equal(
    openrouter.normalizeBaseUrl?.("https://openrouter.ai/api"),
    "https://openrouter.ai/api/v1",
  );
  assert.equal(
    openrouter.normalizeBaseUrl?.("https://openrouter.ai/api/v1/"),
    "https://openrouter.ai/api/v1",
  );

  const extra = openrouter.getExtraHeaders?.({ baseUrl: "https://openrouter.ai/api/v1" });
  assert.deepEqual(extra, {
    "http-referer": "https://token-studio.local",
    "x-title": "K Studio",
  });

  // testConnection uses /key (fails on 401, succeeds on 200 with key label)
  const badTest = await openrouter.testConnection({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-bad",
    extraHeaders: {},
    fetchImpl: async (url) => {
      assert.equal(String(url), "https://openrouter.ai/api/v1/key");
      return new Response(JSON.stringify({ error: { message: "Invalid key" } }), { status: 401 });
    },
  });
  assert.equal(badTest.ok, false);
  assert.equal(badTest.httpStatus, 401);

  const goodTest = await openrouter.testConnection({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-good",
    extraHeaders: extra ?? {},
    fetchImpl: async (url) => {
      assert.equal(String(url), "https://openrouter.ai/api/v1/key");
      return new Response(JSON.stringify({ data: { label: "Prod OR" } }), { status: 200 });
    },
  });
  assert.equal(goodTest.ok, true);
  assert.ok(goodTest.message?.includes("Prod OR"));

  // fetchModels filters non-text models, maps pricing, vision, and reasoning capabilities
  const fetchRes = await openrouter.fetchModels({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-good",
    extraHeaders: extra ?? {},
    fetchImpl: async (url) => {
      assert.equal(String(url), "https://openrouter.ai/api/v1/models");
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "openai/gpt-image-gen",
              name: "Image Gen",
              architecture: { output_modalities: ["image"] },
              supported_parameters: ["reasoning"],
            },
            {
              id: "anthropic/claude-sonnet-4.6",
              name: "Claude Sonnet 4.6",
              context_length: 1_000_000,
              architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
              supported_parameters: ["reasoning", "tools"],
              pricing: {
                prompt: "0.000003",
                completion: "0.000015",
                input_cache_read: "0.0000003",
                input_cache_write: "0.00000375",
              },
            },
            {
              id: "meta-llama/llama-3.3-70b-instruct",
              name: "Llama 3.3 70B",
              context_length: 131_072,
              architecture: { input_modalities: ["text"], output_modalities: ["text"] },
              supported_parameters: ["tools"],
            },
          ],
        }),
        { status: 200 },
      );
    },
  });

  assert.equal(fetchRes.ok, true);
  assert.equal(fetchRes.models.length, 2);
  assert.equal(
    fetchRes.models.some((m) => m.id === "openai/gpt-image-gen"),
    false,
  );

  const sonnet = fetchRes.models.find((m) => m.id === "anthropic/claude-sonnet-4.6");
  assert.equal(sonnet?.supportsVision, true);
  assert.equal(sonnet?.supportsReasoningEffort, true);
  assert.equal(sonnet?.pricing?.inputPerMillion, 3);
  assert.equal(sonnet?.pricing?.outputPerMillion, 15);
  assert.equal(sonnet?.pricing?.cacheReadPerMillion, 0.3);
  assert.equal(sonnet?.pricing?.cacheWritePerMillion, 3.75);
  assert.equal(sonnet?.pricing?.source, "api");

  const llama = fetchRes.models.find((m) => m.id === "meta-llama/llama-3.3-70b-instruct");
  assert.equal(llama?.supportsVision, false);
  assert.equal(llama?.supportsReasoningEffort, false);

  // fetchBalance: (a) capped key bounded by account remaining
  const makeMockFetch = (keyPayload, creditsStatus, creditsPayload) => async (url) => {
    const s = String(url);
    if (s.endsWith("/key")) {
      return new Response(JSON.stringify(keyPayload), { status: 200 });
    }
    if (s.endsWith("/credits")) {
      return new Response(JSON.stringify(creditsPayload), { status: creditsStatus });
    }
    return new Response("not found", { status: 404 });
  };

  const q1 = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-test",
    extraHeaders: {},
    fetchImpl: makeMockFetch(
      {
        data: {
          label: "Cap Key",
          limit: 20,
          limit_remaining: 15,
          usage: 5,
          usage_daily: 1,
          limit_reset: "weekly",
          effective_budget: { resets_at: "2026-12-21T00:00:00.000Z" },
        },
      },
      200,
      { data: { total_credits: 100, total_usage: 90 } },
    ),
  });
  assert.equal(q1.available, true);
  assert.equal(q1.source, "openrouter-key");
  assert.equal(q1.limitUsd, 20);
  assert.equal(q1.remainingUsd, 10);
  assert.equal(q1.keyRemainingUsd, 15);
  assert.equal(q1.remainingPercent, 50);
  assert.equal(q1.status, "active");
  assert.equal(q1.accountCreditsUsd, 100);
  assert.equal(q1.accountUsageUsd, 90);
  assert.equal(q1.accountRemainingUsd, 10);
  assert.equal(q1.limitReset, "weekly");
  assert.equal(q1.resetsAt, "2026-12-21T00:00:00.000Z");

  // (a2) Capped key with explicit limit === 0 -> exhausted
  const qZero = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-test",
    extraHeaders: {},
    fetchImpl: makeMockFetch(
      { data: { label: "Zero Cap", limit: 0, limit_remaining: 0, usage: 0 } },
      200,
      { data: { total_credits: 50, total_usage: 0 } },
    ),
  });
  assert.equal(qZero.available, true);
  assert.equal(qZero.limitUsd, 0);
  assert.equal(qZero.remainingUsd, 0);
  assert.equal(qZero.keyRemainingUsd, 0);
  assert.equal(qZero.status, "exhausted");

  // (a3) Missing total_usage must not be treated as 0 spent
  const qMissingUsage = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-test",
    extraHeaders: {},
    fetchImpl: makeMockFetch(
      { data: { label: "Cap Key", limit: 20, limit_remaining: 15, usage: 5, usage_daily: 1 } },
      200,
      { data: { total_credits: 100 } },
    ),
  });
  assert.equal(qMissingUsage.available, true);
  assert.equal(qMissingUsage.remainingUsd, 15);
  assert.equal(qMissingUsage.keyRemainingUsd, 15);
  assert.equal(qMissingUsage.accountCreditsUsd, 100);
  assert.equal(qMissingUsage.accountUsageUsd, undefined);
  assert.equal(qMissingUsage.accountRemainingUsd, undefined);

  // (a4) Capped key + /credits 403 -> key-only balance
  const qCredits403 = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-test",
    extraHeaders: {},
    fetchImpl: makeMockFetch(
      { data: { label: "Cap Key", limit: 20, limit_remaining: 15, usage: 5 } },
      403,
      { error: { message: "Management key required" } },
    ),
  });
  assert.equal(qCredits403.available, true);
  assert.equal(qCredits403.remainingUsd, 15);
  assert.equal(qCredits403.keyRemainingUsd, 15);
  assert.equal(qCredits403.accountCreditsUsd, undefined);

  // (a5) Empty account clamps effective remaining to 0 while raw key remaining stays visible
  const qAccountEmpty = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-test",
    extraHeaders: {},
    fetchImpl: makeMockFetch(
      { data: { label: "Cap Key", limit: 20, limit_remaining: 15, usage: 5 } },
      200,
      { data: { total_credits: 100, total_usage: 100 } },
    ),
  });
  assert.equal(qAccountEmpty.available, true);
  assert.equal(qAccountEmpty.remainingUsd, 0);
  assert.equal(qAccountEmpty.keyRemainingUsd, 15);
  assert.equal(qAccountEmpty.accountRemainingUsd, 0);
  assert.equal(qAccountEmpty.status, "exhausted");

  // (b) Key limit === null -> falls back to /credits
  const q2 = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-test",
    extraHeaders: {},
    fetchImpl: makeMockFetch(
      { data: { label: "Unlimited", limit: null, usage: 1 } },
      200,
      { data: { total_credits: 20, total_usage: 5 } },
    ),
  });
  assert.equal(q2.available, true);
  assert.equal(q2.source, "openrouter-credits");
  assert.equal(q2.limitUsd, 20);
  assert.equal(q2.spentUsd, 5);
  assert.equal(q2.remainingUsd, 15);
  assert.equal(q2.remainingPercent, 75);
  assert.equal(q2.accountCreditsUsd, 20);
  assert.equal(q2.accountUsageUsd, 5);
  assert.equal(q2.accountRemainingUsd, 15);

  // (c) Key limit === null + /credits 403 -> unlimited key reports spentUsd
  const q3 = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "sk-or-test",
    extraHeaders: {},
    fetchImpl: makeMockFetch(
      { data: { label: "Scoped Key", limit: null, usage: 4.25, is_free_tier: false } },
      403,
      { error: { message: "Management key required" } },
    ),
  });
  assert.equal(q3.available, true);
  assert.equal(q3.source, "openrouter-key");
  assert.equal(q3.limitUsd, null);
  assert.equal(q3.remainingUsd, null);
  assert.equal(q3.spentUsd, 4.25);
  assert.equal(q3.accountCreditsUsd, undefined);
});

test("staliAdapter (OpenAI Compat) normalizes baseUrl, tests via billing subscription, filters non-responses models, parses VND & web pricing, and fetches balance", async () => {
  const stali = getOpenAiCompatGatewayAdapterById("stali");
  assert.equal(stali.normalizeBaseUrl?.("https://api.stali.vn"), "https://api.stali.vn/v1");
  assert.equal(
    stali.normalizeBaseUrl?.("https://api.stali.vn/v1/responses"),
    "https://api.stali.vn/v1",
  );
  assert.ok((stali.getStarterModels?.() ?? []).length > 0);

  const badTest = await stali.testConnection({
    baseUrl: "https://api.stali.vn/v1",
    apiKey: "sk-stali-bad",
    extraHeaders: {},
    fetchImpl: async (url) => {
      assert.equal(String(url), "https://api.stali.vn/v1/dashboard/billing/subscription");
      return new Response(JSON.stringify({ error: { message: "Unauthorized" } }), { status: 401 });
    },
  });
  assert.equal(badTest.ok, false);
  assert.equal(badTest.httpStatus, 401);

  const goodTest = await stali.testConnection({
    baseUrl: "https://api.stali.vn/v1",
    apiKey: "sk-stali-good",
    extraHeaders: {},
    fetchImpl: async (url) => {
      assert.equal(String(url), "https://api.stali.vn/v1/dashboard/billing/subscription");
      return new Response(JSON.stringify({ hard_limit_usd: 100 }), { status: 200 });
    },
  });
  assert.equal(goodTest.ok, true);

  const staliPricingRow = (id, unit, price, min, ctx) =>
    `<tr><td><code>${id}</code></td><td>Name</td><td>gpt</td><td>${unit}</td><td>${price}</td><td>${min}</td><td>${ctx}</td><td>openai</td></tr>`;
  const mockStaliPricingHtml = `<table><tbody>${staliPricingRow("claude-sonnet-5-5", "1M token", "7.700 ST/1M tok", "100 ST", "1M")}</tbody></table>`;

  const fetchRes = await stali.fetchModels({
    baseUrl: "https://api.stali.vn/v1",
    apiKey: "sk-stali-good",
    extraHeaders: {},
    pricingPageUrlOverride: "https://mock.stali.local/vi/pricing?test=openai-compat",
    fetchImpl: async (url) => {
      const s = String(url);
      if (s === "https://api.stali.vn/v1/models") {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: "req/banana-2",
                name: "Banana 2",
                supported_endpoint_types: ["images"],
                architecture: { output_modalities: ["image"] },
              },
              {
                id: "st1/veo-3.1",
                name: "Veo 3.1",
                supported_endpoint_types: ["videos"],
                architecture: { output_modalities: ["video"] },
              },
              {
                id: "req/text-embedding-3-large",
                name: "Text Embedding",
                supported_endpoint_types: ["embeddings"],
                architecture: { output_modalities: ["embeddings"] },
              },
              {
                id: "grok-stt",
                name: "Grok STT",
                supported_endpoint_types: ["audio"],
                architecture: { output_modalities: ["text"] },
              },
              {
                id: "claude-sonnet-5-5",
                name: "Claude Sonnet 5.5",
                supported_endpoint_types: ["openai", "anthropic", "openai-response"],
                architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
                capabilities: { reasoning: true, vision: true },
              },
              {
                id: "req/gpt-5.4",
                name: "GPT-5.4 (Req)",
                context_length: 1_050_000,
                supported_endpoint_types: ["openai", "openai-response"],
                architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
                capabilities: { reasoning: true, vision: true },
                pricing_vnd: { min_per_request: 1450, per_mtok: null, per_request: 1450 },
              },
              {
                id: "gpt-6.3-astra",
                name: "GPT 6.3 Astra",
                context_length: 1_050_000,
                supported_endpoint_types: ["openai", "openai-response"],
                architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
                capabilities: { reasoning: true, vision: true },
                pricing_vnd: { min_per_request: 300, per_mtok: 26800, per_request: null },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (s === "https://mock.stali.local/vi/pricing?test=openai-compat") {
        return new Response(mockStaliPricingHtml, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  assert.equal(fetchRes.ok, true);
  assert.deepEqual(
    fetchRes.models.map((m) => m.id),
    ["gpt-6.3-astra", "claude-sonnet-5-5", "req/gpt-5.4"],
  );
  assert.equal(fetchRes.pricingSource, "mixed");
  assert.equal(fetchRes.pricingSourceLabel, "Stali");
  assert.equal(fetchRes.pricedModelsCount, 3);

  const astra = fetchRes.models.find((m) => m.id === "gpt-6.3-astra");
  assert.equal(astra?.supportsReasoningEffort, true);
  assert.equal(astra?.supportsVision, true);
  assert.equal(astra?.pricing?.inputPerMillion, 26800);
  assert.equal(astra?.pricing?.minChargePerCall, 300);
  assert.equal(astra?.pricing?.currency, "VND");
  assert.equal(astra?.pricing?.source, "api");

  const reqGpt = fetchRes.models.find((m) => m.id === "req/gpt-5.4");
  assert.equal(reqGpt?.pricing?.perRequest, 1450);
  assert.equal(reqGpt?.pricing?.currency, "VND");
  assert.equal(reqGpt?.pricing?.source, "api");

  const sonnet = fetchRes.models.find((m) => m.id === "claude-sonnet-5-5");
  assert.equal(sonnet?.pricing?.inputPerMillion, 7700);
  assert.equal(sonnet?.pricing?.source, "web");
  assert.equal(sonnet?.contextWindow, 1_000_000);

  const balUrls = [];
  const bal = await stali.fetchBalance({
    baseUrl: "https://api.stali.vn/v1",
    apiKey: "sk-stali-good",
    extraHeaders: {},
    fetchImpl: async (url) => {
      const s = String(url);
      balUrls.push(s);
      if (s === "https://api.stali.vn/v1/dashboard/billing/subscription") {
        return new Response(JSON.stringify({ hard_limit_usd: 50 }), { status: 200 });
      }
      if (s.startsWith("https://api.stali.vn/v1/dashboard/billing/usage")) {
        return new Response(JSON.stringify({ total_usage: 1200 }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  assert.equal(bal.available, true);
  assert.equal(bal.limitUsd, 50);
  assert.equal(bal.spentUsd, 12);
  assert.equal(bal.remainingUsd, 38);
  assert.ok(balUrls.every((u) => !u.includes("/v1/v1")));
});

test("gamikeyAdapter (OpenAI Compat) normalizes baseUrl, validates via balance/subscription, keeps reasoning enabled on text models, enriches web pricing, and fetches balance", async () => {
  const gamikey = getOpenAiCompatGatewayAdapterById("gamikey");
  assert.equal(gamikey.normalizeBaseUrl?.("https://ai.gamikey.com"), "https://ai.gamikey.com/v1");
  assert.ok((gamikey.getStarterModels?.() ?? []).length > 0);

  const badTest = await gamikey.testConnection({
    baseUrl: "https://ai.gamikey.com/v1",
    apiKey: "sk-gk-bad",
    extraHeaders: {},
    fetchImpl: async (url) => {
      assert.equal(String(url), "https://ai.gamikey.com/v1/gamikey/balance");
      return new Response(JSON.stringify({ error: { message: "Invalid key" } }), { status: 401 });
    },
  });
  assert.equal(badTest.ok, false);
  assert.equal(badTest.httpStatus, 401);

  const goodNativeTest = await gamikey.testConnection({
    baseUrl: "https://ai.gamikey.com/v1",
    apiKey: "sk-gk-good",
    extraHeaders: {},
    fetchImpl: async (url) => {
      assert.equal(String(url), "https://ai.gamikey.com/v1/gamikey/balance");
      return new Response(JSON.stringify({ object: "gamikey.balance", remaining_usd: 15 }), {
        status: 200,
      });
    },
  });
  assert.equal(goodNativeTest.ok, true);

  const fallbackSubUrls = [];
  const fallbackSubTest = await gamikey.testConnection({
    baseUrl: "https://ai.gamikey.com/v1",
    apiKey: "sk-gk-good",
    extraHeaders: {},
    fetchImpl: async (url) => {
      const s = String(url);
      fallbackSubUrls.push(s);
      if (s === "https://ai.gamikey.com/v1/gamikey/balance") {
        return new Response("Not Found", { status: 404 });
      }
      if (s === "https://ai.gamikey.com/v1/dashboard/billing/subscription") {
        return new Response(JSON.stringify({ hard_limit_usd: 30 }), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  assert.equal(fallbackSubTest.ok, true);
  assert.deepEqual(fallbackSubUrls, [
    "https://ai.gamikey.com/v1/gamikey/balance",
    "https://ai.gamikey.com/v1/dashboard/billing/subscription",
  ]);

  const mockGamikeyPricingHtml = `
    <div class="rt-row">
      <span class="mono">gpt-6.3-astra</span>
      <span data-l="Ngữ cảnh">1.05M</span>
      <span data-l="Vào">0,85</span>
      <span data-l="Ra">4,20</span>
      <span data-l="Đọc cache">0,08</span>
      <span data-l="Ghi cache">—</span>
    </div>
    <button>close</button>
  `;

  const fetchRes = await gamikey.fetchModels({
    baseUrl: "https://ai.gamikey.com/v1",
    apiKey: "sk-gk-good",
    extraHeaders: {},
    pricingPageUrlOverride: "https://mock.gamikey.local/bang-gia?test=openai-compat",
    fetchImpl: async (url) => {
      const s = String(url);
      if (s === "https://ai.gamikey.com/v1/models") {
        return new Response(
          JSON.stringify({
            data: [
              { id: "gpt-realtime", architecture: { output_modalities: ["text", "audio"] } },
              { id: "gpt-4o-transcribe", architecture: { output_modalities: ["text"] } },
              { id: "grok-stt", architecture: { output_modalities: ["text"] } },
              { id: "grok-voice-3.0", architecture: { output_modalities: ["audio"] } },
              { id: "gpt-image-2", architecture: { output_modalities: ["image"] } },
              { id: "kling-3.0", architecture: { output_modalities: ["video"] } },
              {
                id: "deepseek-v4.1-flash",
                name: "DeepSeek V4.1 Flash",
                context_length: 1_000_000,
                supported_parameters: ["max_tokens", "tools", "tool_choice"],
                architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
              },
              {
                id: "gpt-6.3-astra",
                name: "GPT-6.3 Astra",
                context_length: 0,
                supported_parameters: ["max_tokens", "tools", "tool_choice"],
                architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (s === "https://mock.gamikey.local/bang-gia?test=openai-compat") {
        return new Response(mockGamikeyPricingHtml, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });

  assert.equal(fetchRes.ok, true);
  assert.deepEqual(
    fetchRes.models.map((m) => m.id),
    ["gpt-6.3-astra", "deepseek-v4.1-flash"],
  );
  assert.equal(fetchRes.pricingSource, "web");
  assert.equal(fetchRes.pricingSourceLabel, "Gamikey");
  assert.equal(fetchRes.pricedModelsCount, 1);

  const astra = fetchRes.models.find((m) => m.id === "gpt-6.3-astra");
  assert.equal(astra?.supportsReasoningEffort, true);
  assert.equal(astra?.contextWindow, 1_050_000);
  assert.equal(astra?.pricing?.inputPerMillion, 0.85);
  assert.equal(astra?.pricing?.outputPerMillion, 4.2);
  assert.equal(astra?.pricing?.cacheReadPerMillion, 0.08);
  assert.equal(astra?.pricing?.providerId, "gamikey");

  const bal1Urls = [];
  const balNative = await gamikey.fetchBalance({
    baseUrl: "https://ai.gamikey.com/v1",
    apiKey: "sk-gk-good",
    extraHeaders: {},
    fetchImpl: async (url) => {
      const s = String(url);
      bal1Urls.push(s);
      return new Response(
        JSON.stringify({ object: "gamikey.balance", limit_usd: 25, spent_usd: 5, remaining_usd: 20 }),
        { status: 200 },
      );
    },
  });
  assert.equal(balNative.available, true);
  assert.equal(balNative.source, "gamikey-balance");
  assert.equal(balNative.remainingUsd, 20);
  assert.deepEqual(bal1Urls, ["https://ai.gamikey.com/v1/gamikey/balance"]);

  const bal2Urls = [];
  const balFallback = await gamikey.fetchBalance({
    baseUrl: "https://ai.gamikey.com/v1",
    apiKey: "sk-gk-good",
    extraHeaders: {},
    fetchImpl: async (url) => {
      const s = String(url);
      bal2Urls.push(s);
      if (s === "https://ai.gamikey.com/v1/gamikey/balance") {
        return new Response("Not Found", { status: 404 });
      }
      if (s === "https://ai.gamikey.com/v1/dashboard/billing/subscription") {
        return new Response(JSON.stringify({ hard_limit_usd: 40 }), { status: 200 });
      }
      if (s.startsWith("https://ai.gamikey.com/v1/dashboard/billing/usage")) {
        return new Response(JSON.stringify({ total_usage: 1000 }), { status: 200 });
      }
      return new Response("Not Found", { status: 404 });
    },
  });
  assert.equal(balFallback.available, true);
  assert.equal(balFallback.source, "billing-subscription");
  assert.equal(balFallback.limitUsd, 40);
  assert.equal(balFallback.spentUsd, 10);
  assert.equal(balFallback.remainingUsd, 30);
  assert.ok(bal2Urls.every((u) => !u.includes("/v1/v1")));
});

test("alibabaAdapter, openaiAdapter, customAdapter, and security validators work correctly", async () => {
  const alibaba = getOpenAiCompatGatewayAdapterById("alibaba");
  assert.equal(
    alibaba.normalizeBaseUrl?.("https://coding-intl.dashscope.aliyuncs.com"),
    "https://coding-intl.dashscope.aliyuncs.com/v1",
  );
  const starter = alibaba.getStarterModels?.() ?? [];
  assert.ok(starter.length > 0);
  const starterAuto = starter.find((m) => m.id === "auto");
  assert.equal(starterAuto?.supportsReasoningEffort, false);
  assert.deepEqual(starterAuto?.thinkingLevels, []);
  assert.deepEqual(
    starter.find((m) => m.id === "qwen4-max-preview")?.thinkingLevels?.map((l) => l.value),
    ["low", "high", "xhigh"],
  );
  assert.deepEqual(
    starter.find((m) => m.id === "deepseek-v4.1-flash")?.thinkingLevels?.map((l) => l.value),
    ["low", "high", "max"],
  );
  const aliFetch = await alibaba.fetchModels({
    baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
    apiKey: "sk-sp-test",
    extraHeaders: {},
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ data: [{ id: "auto" }, { id: "deepseek-v4.1-flash" }, { id: "custom-qwen" }] }),
        { status: 200 },
      ),
  });
  assert.equal(aliFetch.ok, true);
  assert.equal(
    alibaba.normalizeBaseUrl?.("https://token-plan.ap-southeast-1.maas.aliyuncs.com"),
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
  );
  assert.equal(aliFetch.models.find((m) => m.id === "auto")?.supportsReasoningEffort, false);
  assert.deepEqual(
    aliFetch.models.find((m) => m.id === "deepseek-v4.1-flash")?.thinkingLevels?.map((l) => l.value),
    ["low", "high", "max"],
  );
  assert.ok(aliFetch.models.some((m) => m.id === "custom-qwen"));

  const aliQuota = await alibaba.fetchBalance({
    baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
    apiKey: "sk-sp-test",
    extraHeaders: {},
    fetchImpl: async () => {
      throw new Error("Should not be called");
    },
  });
  assert.equal(aliQuota.available, false);
  assert.equal(aliQuota.unsupported, true);

  const openai = getOpenAiCompatGatewayAdapterById("openai");
  assert.equal(openai.normalizeBaseUrl?.("https://api.openai.com"), "https://api.openai.com/v1");
  const openaiFetch = await openai.fetchModels({
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-proj-test",
    extraHeaders: {},
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "whisper-1" },
            { id: "dall-e-3" },
            { id: "text-embedding-3-large" },
            { id: "gpt-4o-realtime" },
            { id: "gpt-4.1" },
            { id: "gpt-5.4" },
            { id: "o3" },
          ],
        }),
        { status: 200 },
      ),
  });
  assert.equal(openaiFetch.ok, true);
  assert.deepEqual(
    openaiFetch.models.map((m) => m.id),
    ["gpt-5.4", "o3", "gpt-4.1"],
  );
  assert.equal(openaiFetch.models.find((m) => m.id === "gpt-5.4")?.supportsReasoningEffort, true);
  assert.equal(openaiFetch.models.find((m) => m.id === "o3")?.supportsReasoningEffort, true);
  assert.equal(openaiFetch.models.find((m) => m.id === "gpt-4.1")?.supportsReasoningEffort, false);
  const oaiQuota = await openai.fetchBalance({
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-proj-test",
    extraHeaders: {},
    fetchImpl: async () => {
      throw new Error("Should not be called");
    },
  });
  assert.equal(oaiQuota.available, false);
  assert.equal(oaiQuota.unsupported, true);

  const custom = getOpenAiCompatGatewayAdapterById("custom");
  assert.equal(custom.matchesHost("localhost"), false);
  assert.deepEqual(custom.getStarterModels?.(), []);
  assert.equal(
    (
      await custom.fetchBalance({
        baseUrl: "http://127.0.0.1:4000/v1",
        apiKey: "sk-custom",
        extraHeaders: {},
        fetchImpl: async () => {
          throw new Error("Should not be called");
        },
      })
    ).unsupported,
    true,
  );
  // Custom OpenAI Compat gateway passes providerId: "custom", so model "auto" is NOT hard-disabled
  const customFetch = await custom.fetchModels({
    baseUrl: "http://127.0.0.1:4000/v1",
    apiKey: "sk-custom",
    extraHeaders: {},
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: [{ id: "auto", name: "Custom Auto Router" }] }), {
        status: 200,
      }),
  });
  assert.equal(customFetch.ok, true);
  const customAuto = customFetch.models.find((m) => m.id === "auto");
  assert.equal(customAuto?.supportsReasoningEffort, true);
  assert.deepEqual(
    customAuto?.thinkingLevels.map((l) => l.value),
    ["low", "medium", "high"],
  );

  // URL normalization & SSRF validation
  assert.equal(normalizeOpenAiCompatBaseUrl("https://api.openai.com/v1/responses"), "https://api.openai.com/v1");
  assert.equal(validateOpenAiCompatGatewayUrl("http://127.0.0.1:4000/proxy/").baseUrl, "http://127.0.0.1:4000/proxy");
  assert.equal(validateOpenAiCompatGatewayUrl("http://192.168.1.50:8080/v1").hostname, "192.168.1.50");
  assert.throws(() => validateOpenAiCompatGatewayUrl("https://user:pass@openrouter.ai/api/v1"));
  assert.throws(() => validateOpenAiCompatGatewayUrl("https://openrouter.ai/api/v1?foo=bar"));
  assert.throws(() => validateOpenAiCompatGatewayUrl("https://openrouter.ai/api/v1#frag"));
  assert.throws(() => validateOpenAiCompatGatewayUrl("http://169.254.169.254/latest/meta-data"));
  assert.throws(() => validateOpenAiCompatGatewayUrl("http://metadata.google.internal/computeMetadata"));

  // fetchNoRedirect enforces redirect: "error"
  let observedInit;
  await fetchNoRedirect(
    async (_url, init) => {
      observedInit = init;
      return new Response("ok", { status: 200 });
    },
    "https://example.com/v1/models",
    { method: "GET" },
  );
  assert.equal(observedInit?.redirect, "error");

  // sanitizeExtraHeaders blocks forbidden auth/hop-by-hop headers & control chars
  assert.deepEqual(sanitizeExtraHeaders({ " X-Title ": "K Studio" }), { "x-title": "K Studio" });
  assert.throws(() => sanitizeExtraHeaders({ Authorization: "Bearer spoof" }));
  assert.throws(() => sanitizeExtraHeaders({ "x-api-key": "spoof" }));
  assert.throws(() => sanitizeExtraHeaders({ Host: "evil.com" }));
  assert.throws(() => sanitizeExtraHeaders({ "x-title": "bad\r\nInjected: 1" }));
});
