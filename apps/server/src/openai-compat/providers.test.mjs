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
  assert.deepEqual(ids, ["alibaba", "openrouter", "openai", "custom"]);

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
  assert.equal(detectOpenAiCompatProviderId("https://evilopenrouter.ai/v1"), "custom");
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
  assert.equal(resolveOpenAiCompatGatewayAdapter("http://127.0.0.1:4000/v1").id, "custom");

  const presets = getOpenAiCompatProviderPresets();
  assert.equal(presets.length, 4);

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

  const aliases = getOpenAiCompatProviderAliases();
  assert.equal(aliases.get("alibaba"), "alibaba");
  assert.equal(aliases.get("token-plan"), "alibaba");
  assert.equal(aliases.get("openrouter-openai"), "openrouter");
  assert.equal(aliases.get("or-openai"), "openrouter");
  assert.equal(aliases.get("openai-api"), "openai");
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
      { data: { label: "Cap Key", limit: 20, limit_remaining: 15, usage: 5, usage_daily: 1 } },
      200,
      { data: { total_credits: 100, total_usage: 90 } },
    ),
  });
  assert.equal(q1.available, true);
  assert.equal(q1.source, "openrouter-key");
  assert.equal(q1.limitUsd, 20);
  assert.equal(q1.remainingUsd, 10);
  assert.equal(q1.remainingPercent, 50);
  assert.equal(q1.status, "active");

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
  assert.equal(qZero.status, "exhausted");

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
});

test("alibabaAdapter, openaiAdapter, customAdapter, and security validators work correctly", async () => {
  const alibaba = getOpenAiCompatGatewayAdapterById("alibaba");
  assert.equal(
    alibaba.normalizeBaseUrl?.("https://coding-intl.dashscope.aliyuncs.com"),
    "https://coding-intl.dashscope.aliyuncs.com/v1",
  );
  const starter = alibaba.getStarterModels?.() ?? [];
  assert.ok(starter.length > 0);
  const aliFetch = await alibaba.fetchModels({
    baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
    apiKey: "sk-sp-test",
    extraHeaders: {},
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: [{ id: "deepseek-v4.1-flash" }, { id: "custom-qwen" }] }), {
        status: 200,
      }),
  });
  assert.equal(aliFetch.ok, true);
  assert.equal(
    alibaba.normalizeBaseUrl?.("https://token-plan.ap-southeast-1.maas.aliyuncs.com"),
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
  );
  assert.ok(aliFetch.models.some((m) => m.id === "deepseek-v4.1-flash"));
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
