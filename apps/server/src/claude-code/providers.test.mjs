import assert from "node:assert/strict";
import test from "node:test";
import {
  CLAUDE_GATEWAY_ADAPTERS,
  detectClaudeProviderId,
  fetchNoRedirect,
  getClaudeGatewayAdapterById,
  getClaudeProviderAliases,
  getClaudeProviderPresets,
  resolveClaudeGatewayAdapter,
  sanitizeExtraHeaders,
  validateClaudeGatewayUrl,
} from "../../dist/claude-code/providers/index.js";

test("Claude gateway registry, detection, presets, and aliases behave consistently", () => {
  const ids = CLAUDE_GATEWAY_ADAPTERS.map((a) => a.id);
  assert.deepEqual(ids, ["anthropic", "alibaba", "openrouter", "stali", "gamikey", "custom"]);

  assert.equal(detectClaudeProviderId("https://api.anthropic.com"), "anthropic");
  assert.equal(
    detectClaudeProviderId("https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic"),
    "alibaba",
  );
  assert.equal(
    detectClaudeProviderId("https://coding-intl.dashscope.aliyuncs.com/apps/anthropic"),
    "alibaba",
  );
  assert.equal(detectClaudeProviderId("https://evilmaas.aliyuncs.com"), "custom");
  assert.equal(detectClaudeProviderId("https://openrouter.ai/api"), "openrouter");
  assert.equal(detectClaudeProviderId("https://api.stali.vn"), "stali");
  assert.equal(detectClaudeProviderId("https://ai.gamikey.com"), "gamikey");
  assert.equal(detectClaudeProviderId("https://evilopenrouter.ai"), "custom");
  assert.equal(detectClaudeProviderId("http://127.0.0.1:4000"), "custom");

  // Known host overrides mismatched explicit providerId; unknown host respects explicit providerId
  assert.equal(resolveClaudeGatewayAdapter("https://openrouter.ai/api", "stali").id, "openrouter");
  assert.equal(resolveClaudeGatewayAdapter("http://127.0.0.1:4000", "openrouter").id, "openrouter");
  assert.equal(resolveClaudeGatewayAdapter("http://127.0.0.1:4000").id, "custom");

  const presets = getClaudeProviderPresets();
  assert.equal(presets.length, 6);
  const alibabaPreset = presets.find((p) => p.id === "alibaba");
  assert.equal(
    alibabaPreset?.defaultBaseUrl,
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
  );
  assert.equal(alibabaPreset?.defaultAuthMode, "auth-token");
  assert.equal(alibabaPreset?.capabilities.modelsApi, true);
  assert.equal(alibabaPreset?.capabilities.webSearch, false);

  const orPreset = presets.find((p) => p.id === "openrouter");
  assert.equal(orPreset?.defaultBaseUrl, "https://openrouter.ai/api");
  assert.equal(orPreset?.capabilities.inlinePricing, true);
  assert.equal(orPreset?.capabilities.webSearch, false);
  assert.equal(orPreset?.capabilities.customHeaders, true);

  const aliases = getClaudeProviderAliases();
  assert.equal(aliases.get("alibaba-anthropic"), "alibaba");
  assert.equal(aliases.get("alibaba-claude"), "alibaba");
  assert.equal(aliases.get("dashscope-anthropic"), "alibaba");
  assert.equal(aliases.get("alibaba"), undefined);
  assert.equal(aliases.get("openrouter"), "openrouter");
  assert.equal(aliases.get("stali"), "stali");
  assert.equal(aliases.get("gamikey"), "gamikey");
  assert.equal(aliases.get("anthropic"), "anthropic");
});

test("openrouterAdapter normalizes baseUrl, injects attribution headers, filters text models, converts pricing, and guards effort", async () => {
  const openrouter = getClaudeGatewayAdapterById("openrouter");
  assert.equal(openrouter.normalizeBaseUrl?.("https://openrouter.ai"), "https://openrouter.ai/api");
  assert.equal(
    openrouter.normalizeBaseUrl?.("https://openrouter.ai/api/v1/"),
    "https://openrouter.ai/api",
  );
  assert.equal(
    openrouter.normalizeBaseUrl?.("http://127.0.0.1:9999/custom/v1"),
    "http://127.0.0.1:9999/custom",
  );

  const extra = openrouter.getExtraHeaders?.({ baseUrl: "https://openrouter.ai/api" });
  assert.deepEqual(extra, {
    "http-referer": "https://token-studio.local",
    "x-title": "K Studio",
  });

  const seenCalls = [];
  const fetchImpl = async (url, init) => {
    seenCalls.push({ url: String(url), init });
    return new Response(
      JSON.stringify({
        data: [
          {
            id: "openai/gpt-image-gen",
            name: "Image Gen",
            architecture: { output_modalities: ["image"] },
            reasoning: true,
          },
          {
            id: "deepseek/deepseek-r1",
            name: "DeepSeek R1",
            context_length: 163840,
            architecture: { output_modalities: ["text"] },
            reasoning: true,
            pricing: {
              prompt: "0.00000055",
              completion: "0.00000219",
              input_cache_read: "0.00000014",
            },
          },
          {
            id: "anthropic/claude-sonnet-4.6",
            name: "Claude Sonnet 4.6",
            context_length: 1_000_000,
            architecture: { output_modalities: ["text"] },
            pricing: {
              prompt: "0.000003",
              completion: "0.000015",
              input_cache_read: "0.0000003",
              input_cache_write: "0.00000375",
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  const result = await openrouter.fetchModels({
    baseUrl: "https://openrouter.ai/api",
    authToken: "sk-or-v1-test",
    authHeaderMode: "bearer",
    extraHeaders: extra,
    fetchImpl,
  });

  assert.equal(result.ok, true);
  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].url, "https://openrouter.ai/api/v1/models");
  assert.equal(seenCalls[0].init.redirect, "error");
  assert.equal(seenCalls[0].init.headers["http-referer"], "https://token-studio.local");
  assert.equal(seenCalls[0].init.headers["x-title"], "K Studio");
  assert.equal(seenCalls[0].init.headers["anthropic-version"], undefined);

  const starters = openrouter.getStarterModels?.() ?? [];
  assert.deepEqual(
    starters.map((m) => m.id),
    ["anthropic/claude-sonnet-4", "anthropic/claude-opus-4", "anthropic/claude-haiku-4.5"],
  );

  // Image-only filtered out; anthropic/claude-* sorted first
  assert.deepEqual(
    result.models.map((m) => m.id),
    ["anthropic/claude-sonnet-4.6", "deepseek/deepseek-r1"],
  );

  const claude = result.models[0];
  assert.equal(claude.supportsEffort, true);
  assert.equal(claude.contextWindow, 1_000_000);
  assert.deepEqual(claude.pricing, {
    inputPerMillion: 3,
    outputPerMillion: 15,
    cacheReadPerMillion: 0.3,
    cacheWritePerMillion: 3.75,
    currency: "USD",
    source: "api",
    sourceLabel: "OpenRouter",
    providerId: "openrouter",
  });

  // Non-Claude model does NOT enable CLI --effort merely because OpenRouter reasoning: true
  const ds = result.models[1];
  assert.equal(ds.supportsEffort, false);
  assert.deepEqual(ds.thinkingLevels, []);

  // Explicit reasoning_efforts on OpenRouter is sanitized via resolveEffortSpec (CLI ceiling)
  const explicitRes = await openrouter.fetchModels({
    baseUrl: "https://openrouter.ai/api",
    authToken: "sk-or-v1-test",
    authHeaderMode: "bearer",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          data: [
            {
              id: "openai/gpt-5-custom",
              name: "GPT-5 Custom",
              reasoning_efforts: ["none", "minimal", "low", "High"],
            },
            {
              id: "vendor/minimal-only",
              name: "Minimal Only",
              reasoning_efforts: ["none", "minimal"],
            },
            {
              id: "anthropic/claude-sonnet-empty-efforts",
              name: "Claude Empty Efforts",
              reasoning_efforts: [],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  assert.equal(explicitRes.ok, true);
  const gptCustom = explicitRes.models.find((m) => m.id === "openai/gpt-5-custom");
  assert.equal(gptCustom?.supportsEffort, true);
  assert.deepEqual(
    gptCustom?.thinkingLevels.map((l) => l.value),
    ["low", "high"],
  );
  const minimalOnly = explicitRes.models.find((m) => m.id === "vendor/minimal-only");
  assert.equal(minimalOnly?.supportsEffort, false);
  assert.deepEqual(minimalOnly?.thinkingLevels, []);
  const emptyEfforts = explicitRes.models.find((m) => m.id === "anthropic/claude-sonnet-empty-efforts");
  assert.equal(emptyEfforts?.supportsEffort, false);
  assert.deepEqual(emptyEfforts?.thinkingLevels, []);
});

test("openrouterAdapter fetchBalance handles capped keys (incl. limit=0), credits fallback, and 403 unlimited keys", async () => {
  const openrouter = getClaudeGatewayAdapterById("openrouter");
  const balanceHeaders = [];

  const makeMockFetch = (keyBody, creditsStatus, creditsBody) => async (url, init) => {
    balanceHeaders.push(init?.headers ?? {});
    if (String(url).endsWith("/v1/key")) {
      return new Response(JSON.stringify(keyBody), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (String(url).endsWith("/v1/credits")) {
      return new Response(JSON.stringify(creditsBody), {
        status: creditsStatus,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  };

  // (a1) Capped key with explicit limit > 0 clamped by account remaining
  const q1 = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api",
    authToken: "sk-or-test",
    authHeaderMode: "bearer",
    fetchImpl: makeMockFetch(
      {
        data: {
          label: "Team Key",
          limit: 10,
          usage: 2.5,
          limit_reset: "weekly",
          budgets: [{ scope: "key_limit", resets_at: "2026-12-21T00:00:00.000Z" }],
        },
      },
      200,
      { data: { total_credits: 50, total_usage: 45 } }, // account remaining = 5 < key remaining = 7.5
    ),
  });
  assert.equal(q1.available, true);
  assert.equal(q1.source, "openrouter-key");
  assert.equal(q1.limitUsd, 10);
  assert.equal(q1.spentUsd, 2.5);
  assert.equal(q1.remainingUsd, 5);
  assert.equal(q1.keyRemainingUsd, 7.5);
  assert.equal(q1.remainingPercent, 50);
  assert.equal(q1.accountCreditsUsd, 50);
  assert.equal(q1.accountUsageUsd, 45);
  assert.equal(q1.accountRemainingUsd, 5);
  assert.equal(q1.limitReset, "weekly");
  assert.equal(q1.resetsAt, "2026-12-21T00:00:00.000Z");
  assert.ok(balanceHeaders.length >= 2);
  assert.ok(balanceHeaders.every((h) => h["anthropic-version"] === undefined));

  // (a2) Capped key with explicit limit === 0 -> exhausted (NOT treated as unlimited)
  const qZero = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api",
    authToken: "sk-or-test",
    authHeaderMode: "bearer",
    fetchImpl: makeMockFetch(
      { data: { label: "Zero Cap Key", limit: 0, limit_remaining: 0, usage: 0 } },
      200,
      { data: { total_credits: 50, total_usage: 0 } },
    ),
  });
  assert.equal(qZero.available, true);
  assert.equal(qZero.source, "openrouter-key");
  assert.equal(qZero.limitUsd, 0);
  assert.equal(qZero.remainingUsd, 0);
  assert.equal(qZero.keyRemainingUsd, 0);
  assert.equal(qZero.status, "exhausted");

  // (a3) Missing/invalid total_usage must NOT be treated as 0 spent
  const qMissingUsage = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api",
    authToken: "sk-or-test",
    authHeaderMode: "bearer",
    fetchImpl: makeMockFetch(
      { data: { label: "Cap Key", limit: 10, usage: 2.5 } },
      200,
      { data: { total_credits: 50 } },
    ),
  });
  assert.equal(qMissingUsage.available, true);
  assert.equal(qMissingUsage.remainingUsd, 7.5);
  assert.equal(qMissingUsage.keyRemainingUsd, 7.5);
  assert.equal(qMissingUsage.accountCreditsUsd, 50);
  assert.equal(qMissingUsage.accountUsageUsd, undefined);
  assert.equal(qMissingUsage.accountRemainingUsd, undefined);

  // (a4) Capped key + /credits 403 -> key-only balance still shown
  const qCredits403 = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api",
    authToken: "sk-or-test",
    authHeaderMode: "bearer",
    fetchImpl: makeMockFetch(
      { data: { label: "Cap Key", limit: 10, usage: 2.5 } },
      403,
      { error: { message: "Management key required" } },
    ),
  });
  assert.equal(qCredits403.available, true);
  assert.equal(qCredits403.remainingUsd, 7.5);
  assert.equal(qCredits403.keyRemainingUsd, 7.5);
  assert.equal(qCredits403.accountCreditsUsd, undefined);

  // (a5) Empty account clamps effective remaining to 0 (exhausted) while raw key remaining stays visible
  const qAccountEmpty = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api",
    authToken: "sk-or-test",
    authHeaderMode: "bearer",
    fetchImpl: makeMockFetch(
      { data: { label: "Cap Key", limit: 10, usage: 2.5 } },
      200,
      { data: { total_credits: 10, total_usage: 10 } },
    ),
  });
  assert.equal(qAccountEmpty.available, true);
  assert.equal(qAccountEmpty.remainingUsd, 0);
  assert.equal(qAccountEmpty.keyRemainingUsd, 7.5);
  assert.equal(qAccountEmpty.accountRemainingUsd, 0);
  assert.equal(qAccountEmpty.status, "exhausted");

  // (b) Key limit === null -> falls back to /v1/credits
  const q2 = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api",
    authToken: "sk-or-test",
    authHeaderMode: "bearer",
    fetchImpl: makeMockFetch(
      { data: { label: "Unlimited", limit: null, usage: 1.5 } },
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
  assert.equal(q2.keyRemainingUsd, undefined);

  // (c) Key limit === null + /v1/credits 403 -> unlimited key still reports spentUsd cleanly
  const q3 = await openrouter.fetchBalance({
    baseUrl: "https://openrouter.ai/api",
    authToken: "sk-or-test",
    authHeaderMode: "bearer",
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

test("anthropicAdapter skips quota probe cleanly and security helpers block SSRF/redirects/header injection", async () => {
  const anthropic = getClaudeGatewayAdapterById("anthropic");
  assert.equal(anthropic.capabilities.webSearch, true);
  const q = await anthropic.fetchBalance({
    baseUrl: "https://api.anthropic.com",
    authToken: "sk-ant-test",
    authHeaderMode: "x-api-key",
    fetchImpl: async () => {
      throw new Error("Should not be called");
    },
  });
  assert.equal(q.available, false);
  assert.equal(q.unsupported, true);

  // URL validator allows LAN/loopback proxies while rejecting userinfo/query/fragment & metadata IPs
  assert.equal(validateClaudeGatewayUrl("http://127.0.0.1:4000/proxy/v1").baseUrl, "http://127.0.0.1:4000/proxy");
  assert.equal(validateClaudeGatewayUrl("http://192.168.1.50:8080").hostname, "192.168.1.50");
  assert.throws(() => validateClaudeGatewayUrl("https://user:pass@openrouter.ai"));
  assert.throws(() => validateClaudeGatewayUrl("https://openrouter.ai/api?foo=bar"));
  assert.throws(() => validateClaudeGatewayUrl("https://openrouter.ai/api#frag"));
  assert.throws(() => validateClaudeGatewayUrl("http://169.254.169.254/latest/meta-data"));
  assert.throws(() => validateClaudeGatewayUrl("http://metadata.google.internal/computeMetadata"));

  // fetchNoRedirect forces redirect: "error"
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

  // sanitizeExtraHeaders blocks control chars and forbidden auth/hop-by-hop headers
  assert.deepEqual(sanitizeExtraHeaders({ " X-Title ": "K Studio" }), { "x-title": "K Studio" });
  assert.throws(() => sanitizeExtraHeaders({ Authorization: "Bearer spoof" }));
  assert.throws(() => sanitizeExtraHeaders({ "x-api-key": "spoof" }));
  assert.throws(() => sanitizeExtraHeaders({ Host: "evil.com" }));
  assert.throws(() => sanitizeExtraHeaders({ "x-title": "bad\r\nInjected: 1" }));
});

test("alibabaAdapter (Anthropic Compat) normalizes baseUrl, provides starter models, fetches models with same-origin fallback, skips balance, and picks fast title model", async () => {
  const alibaba = getClaudeGatewayAdapterById("alibaba");
  assert.equal(alibaba.defaultAuthMode, "auth-token");
  assert.equal(
    alibaba.normalizeBaseUrl?.("https://token-plan.ap-southeast-1.maas.aliyuncs.com"),
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
  );
  assert.equal(
    alibaba.normalizeBaseUrl?.("https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/"),
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
  );
  assert.equal(
    alibaba.normalizeBaseUrl?.("https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic/v1/"),
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
  );
  assert.equal(
    alibaba.normalizeBaseUrl?.("https://coding-intl.dashscope.aliyuncs.com"),
    "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic",
  );

  const starters = alibaba.getStarterModels?.() ?? [];
  assert.ok(starters.length > 0);
  assert.equal(starters[0]?.id, "qwen4-max-preview");
  const starterQ4 = starters.find((m) => m.id === "qwen4-max-preview");
  assert.equal(starterQ4?.supportsEffort, true);
  assert.deepEqual(starterQ4?.thinkingLevels?.map((l) => l.value), ["low", "high", "xhigh"]);
  assert.equal(starterQ4?.defaultThinkingLevel, "high");
  const starterDsFlash = starters.find((m) => m.id === "deepseek-v4.1-flash");
  assert.equal(starterDsFlash?.supportsEffort, true);
  assert.deepEqual(starterDsFlash?.thinkingLevels?.map((l) => l.value), ["low", "high", "max"]);
  const starterQ38 = starters.find((m) => m.id === "qwen3.8-flash");
  assert.equal(starterQ38?.supportsEffort, true);
  assert.deepEqual(starterQ38?.thinkingLevels?.map((l) => l.value), ["low", "medium", "xhigh"]);
  const starterAuto = starters.find((m) => m.id === "auto");
  assert.equal(starterAuto?.supportsEffort, false);
  assert.deepEqual(starterAuto?.thinkingLevels, []);

  // Primary /apps/anthropic/v1/models path
  const primaryCalls = [];
  const primaryRes = await alibaba.fetchModels?.({
    baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
    authToken: "sk-sp-test",
    authHeaderMode: "bearer",
    extraHeaders: {},
    fetchImpl: async (url, init) => {
      primaryCalls.push({ url: String(url), headers: init?.headers });
      return new Response(
        JSON.stringify({
          data: [
            { id: "wan-t2v-plus" },
            { id: "qwen4-max-preview" },
            { id: "deepseek-v4.1-flash" },
          ],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(primaryRes?.ok, true);
  assert.deepEqual(primaryCalls.map((c) => c.url), [
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic/v1/models",
  ]);
  assert.equal(primaryRes?.models.some((m) => m.id === "wan-t2v-plus"), false);
  assert.equal(primaryRes?.models.some((m) => m.id === "qwen4-max-preview"), true);
  assert.equal(primaryRes?.models.some((m) => m.id === "deepseek-v4.1-flash"), true);
  const fetchedQ4 = primaryRes?.models.find((m) => m.id === "qwen4-max-preview");
  assert.equal(fetchedQ4?.supportsEffort, true);
  assert.deepEqual(fetchedQ4?.thinkingLevels?.map((l) => l.value), ["low", "high", "xhigh"]);
  const fetchedDs = primaryRes?.models.find((m) => m.id === "deepseek-v4.1-flash");
  assert.equal(fetchedDs?.supportsEffort, true);
  assert.deepEqual(fetchedDs?.thinkingLevels?.map((l) => l.value), ["low", "high", "max"]);

  // 404 fallback to same-origin OpenAI models path (maas -> /compatible-mode/v1/models, coding-intl -> /v1/models)
  const fallbackUrls = [];
  const fallbackRes = await alibaba.fetchModels?.({
    baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
    authToken: "sk-sp-test",
    authHeaderMode: "bearer",
    extraHeaders: {},
    fetchImpl: async (url) => {
      const u = String(url);
      fallbackUrls.push(u);
      if (u.endsWith("/apps/anthropic/v1/models")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(
        JSON.stringify({ data: [{ id: "glm-5.4" }, { id: "qwen3.8-flash" }] }),
        { status: 200 },
      );
    },
  });
  assert.equal(fallbackRes?.ok, true);
  assert.deepEqual(fallbackUrls, [
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic/v1/models",
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/models",
  ]);

  const dashUrls = [];
  const dashRes = await alibaba.fetchModels?.({
    baseUrl: "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic",
    authToken: "sk-sp-test",
    authHeaderMode: "bearer",
    extraHeaders: {},
    fetchImpl: async (url) => {
      const u = String(url);
      dashUrls.push(u);
      if (u.endsWith("/apps/anthropic/v1/models")) {
        return new Response("Not Found", { status: 404 });
      }
      return new Response(JSON.stringify({ data: [{ id: "qwen4-max-preview" }] }), { status: 200 });
    },
  });
  assert.equal(dashRes?.ok, true);
  assert.deepEqual(dashUrls, [
    "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic/v1/models",
    "https://coding-intl.dashscope.aliyuncs.com/v1/models",
  ]);

  const bal = await alibaba.fetchBalance?.({
    baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic",
    authToken: "sk-sp-test",
    authHeaderMode: "bearer",
    extraHeaders: {},
    fetchImpl: async () => {
      throw new Error("Should not be called");
    },
  });
  assert.equal(bal?.available, false);
  assert.equal(bal?.unsupported, true);

  assert.equal(
    alibaba.pickTitleModel?.(
      [
        { id: "qwen4-max-preview", label: "Qwen4 Max Preview", supportsEffort: false },
        { id: "qwen3.8-flash", label: "Qwen3.8 Flash", supportsEffort: false },
        { id: "deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", supportsEffort: false },
      ],
      "qwen4-max-preview",
    ),
    "deepseek-v4.1-flash",
  );
});
