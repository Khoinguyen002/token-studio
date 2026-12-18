import assert from "node:assert/strict";
import test from "node:test";
import {
  applyEnabledModelOrder,
  buildProviderModelsCatalog,
  collectClaudeCodeModels,
  formatDefaultModelSummary,
  normalizePermissionModeForAdapter,
  resolveClaudeProfile,
  resolveClaudeProfileModels,
  resolveEffectiveDefaultSelection,
  resolveThinkingForUnifiedModel,
} from "./defaultModel.ts";

const sampleCatalog = buildProviderModelsCatalog({
  tokenPlanModels: [
    {
      id: "deepseek-v4.1-flash",
      label: "DeepSeek V4.1 Flash",
      vendor: "DeepSeek",
      tier: "fast",
      capabilities: ["text", "reasoning", "vision"],
    },
    {
      id: "glm-5.3",
      label: "GLM 5.3",
      vendor: "Zhipu",
      tier: "flagship",
      capabilities: ["text", "reasoning"],
    },
  ],
  codexOpenAiStatus: {
    installed: true,
    codexHome: "/tmp/codex",
    authenticated: true,
    defaultAccountId: "acc1",
    accounts: [
      {
        id: "acc1",
        authenticated: true,
        isDefault: true,
        models: [
          {
            id: "gpt-5.4",
            label: "GPT-5.4",
            defaultThinkingLevel: "medium",
            thinkingLevels: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
              { value: "xhigh", name: "XHigh" },
            ],
          },
        ],
      },
    ],
    models: [],
    login: { status: "idle" },
    fetchedAt: Date.now(),
  },
  agyStatus: {
    nodeId: "node-1",
    online: true,
    installed: true,
    versionSupported: true,
    authenticated: true,
    defaultAccountId: "agy1",
    accounts: [
      {
        id: "agy1",
        authenticated: true,
        isDefault: true,
        models: [
          {
            id: "gemini-4-neon",
            label: "Gemini 4 Neon",
            defaultThinkingLevel: "high",
            thinkingLevels: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
              { value: "xhigh", name: "XHigh" },
            ],
          },
        ],
        thinkingLevels: [],
      },
    ],
    models: [],
    thinkingLevels: [],
    modes: [],
    supportsListSessions: false,
    fetchedAt: Date.now(),
  },
  claudeCodeStatus: {
    installed: true,
    configured: true,
    baseUrl: "https://ai.gamikey.com",
    baseUrlSource: "config",
    authTokenConfigured: true,
    authTokenMasked: "sk-gami…1234",
    authTokenSource: "config",
    authMode: "auto",
    resolvedAuthHeader: "bearer",
    defaultModel: "claude-sonnet-4-6",
    models: [
      {
        id: "claude-sonnet-4-6",
        label: "Claude Sonnet 4.6",
        contextWindow: 200_000,
        supportsEffort: true,
        defaultThinkingLevel: "medium",
        thinkingLevels: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      },
    ],
  },
});

test("buildProviderModelsCatalog aggregates models from all 4 providers", () => {
  assert.equal(sampleCatalog.codexOpenAi.length, 1);
  assert.equal(sampleCatalog.codexOpenAi[0].id, "gpt-5.4");
  assert.equal(sampleCatalog.agy.length, 1);
  assert.equal(sampleCatalog.agy[0].id, "gemini-4-neon");
  assert.equal(sampleCatalog.claudeCode.length, 1);
  assert.equal(sampleCatalog.claudeCode[0].id, "claude-sonnet-4-6");
  assert.equal(sampleCatalog.tokenPlan.length, 2);
});

test("resolveEffectiveDefaultSelection enforces Project > Node > Global bundle inheritance", () => {
  const globalOnly = resolveEffectiveDefaultSelection({
    global: {
      defaultAdapter: "agy-acp",
      defaultModel: "gemini-4-neon",
      defaultThinkingLevel: "xhigh",
    },
    catalog: sampleCatalog,
  });
  assert.deepEqual(globalOnly, {
    adapterId: "agy-acp",
    model: "gemini-4-neon",
    thinkingLevel: "xhigh",
    source: "global",
  });

  // Node overrides global with Codex Official + high reasoning
  const nodeOverride = resolveEffectiveDefaultSelection({
    global: {
      defaultAdapter: "agy-acp",
      defaultModel: "gemini-4-neon",
      defaultThinkingLevel: "xhigh",
    },
    nodeOverride: {
      defaultAdapter: "codex-openai",
      defaultModel: "gpt-5.4",
      defaultThinkingLevel: "high",
    },
    catalog: sampleCatalog,
  });
  assert.deepEqual(nodeOverride, {
    adapterId: "codex-openai",
    model: "gpt-5.4",
    thinkingLevel: "high",
    source: "node",
  });

  // Project overrides to legacy Token Plan (no defaultAdapter stored) -> does NOT leak thinkingLevel or agy adapter
  const legacyProject = resolveEffectiveDefaultSelection({
    global: {
      defaultAdapter: "agy-acp",
      defaultModel: "gemini-4-neon",
      defaultThinkingLevel: "xhigh",
    },
    nodeOverride: {
      defaultAdapter: "codex-openai",
      defaultModel: "gpt-5.4",
      defaultThinkingLevel: "high",
    },
    project: {
      defaultAdapter: null,
      defaultModel: "deepseek-v4.1-flash",
      defaultThinkingLevel: null,
    },
    catalog: sampleCatalog,
  });
  assert.deepEqual(legacyProject, {
    adapterId: "codex",
    model: "deepseek-v4.1-flash",
    thinkingLevel: null,
    source: "project",
  });
});

test("resolveThinkingForUnifiedModel falls back to model default when preferred level is unsupported", () => {
  const neon = sampleCatalog.agy[0];
  assert.equal(resolveThinkingForUnifiedModel(neon, "xhigh"), "xhigh");
  assert.equal(resolveThinkingForUnifiedModel(neon, "medium"), "high");
  assert.equal(resolveThinkingForUnifiedModel(sampleCatalog.tokenPlan[0], "high"), null);
});

test("formatDefaultModelSummary & normalizePermissionModeForAdapter produce expected labels and modes", () => {
  const summary = formatDefaultModelSummary(
    { adapterId: "agy-acp", model: "gemini-4-neon", thinkingLevel: "xhigh" },
    sampleCatalog,
  );
  assert.equal(summary.fullText, "Antigravity · Gemini 4 Neon · XHigh");

  const tokenPlanSummary = formatDefaultModelSummary(
    { adapterId: "codex", model: "deepseek-v4.1-flash", thinkingLevel: null },
    sampleCatalog,
  );
  assert.equal(tokenPlanSummary.fullText, "Token Plan · DeepSeek V4.1 Flash");

  assert.equal(normalizePermissionModeForAdapter("codex", "auto"), "acceptEdits");
  assert.equal(normalizePermissionModeForAdapter("codex-openai", "default"), "acceptEdits");
  assert.equal(normalizePermissionModeForAdapter("agy-acp", "auto"), "auto");
  assert.equal(normalizePermissionModeForAdapter("agy-acp", "dontAsk"), "acceptEdits");
  assert.equal(normalizePermissionModeForAdapter("claude-code", "default"), "acceptEdits");
  assert.equal(normalizePermissionModeForAdapter("claude-code", "bypassPermissions"), "bypassPermissions");

  const claudeSummary = formatDefaultModelSummary(
    { adapterId: "claude-code", model: "claude-sonnet-4-6", thinkingLevel: "high" },
    sampleCatalog,
  );
  assert.equal(claudeSummary.fullText, "Claude Code · Claude Sonnet 4.6 · High");

  const claudeResolved = resolveEffectiveDefaultSelection({
    global: {
      defaultAdapter: "claude-code",
      defaultModel: "claude-sonnet-4-6",
      defaultThinkingLevel: "high",
    },
    catalog: sampleCatalog,
  });
  assert.deepEqual(claudeResolved, {
    adapterId: "claude-code",
    model: "claude-sonnet-4-6",
    thinkingLevel: "high",
    source: "global",
  });
});

test("applyEnabledModelOrder filters, preserves custom order, and falls back safely", () => {
  const catalog = [
    { id: "m1", label: "M1" },
    { id: "m2", label: "M2" },
    { id: "m3", label: "M3" },
  ];
  assert.deepEqual(applyEnabledModelOrder(catalog, null), catalog);
  assert.deepEqual(applyEnabledModelOrder(catalog, []), catalog);
  assert.deepEqual(
    applyEnabledModelOrder(catalog, ["m3", "stale-id", "m1", "m3"]).map((m) => m.id),
    ["m3", "m1"],
  );
  assert.deepEqual(applyEnabledModelOrder(catalog, ["nonexistent-only"]), catalog);
});

test("collectClaudeCodeModels, resolveClaudeProfile, and resolveClaudeProfileModels handle multi-profile catalogs cleanly", () => {
  const multiStatus = {
    installed: true,
    configured: true,
    providerId: "openrouter",
    profileId: "openrouter",
    defaultProfileId: "openrouter",
    baseUrl: "https://openrouter.ai/api",
    baseUrlSource: "config",
    authTokenConfigured: true,
    authTokenMasked: "sk-or…1111",
    authTokenSource: "config",
    authMode: "auth-token",
    resolvedAuthHeader: "bearer",
    defaultModel: "anthropic/claude-sonnet-4",
    models: [],
    profiles: [
      {
        id: "stali",
        label: "Stali",
        providerId: "stali",
        providerLabel: "Stali",
        baseUrl: "https://api.stali.vn",
        authTokenConfigured: true,
        authTokenMasked: "sk-st…2222",
        authMode: "auth-token",
        resolvedAuthHeader: "bearer",
        configured: true,
        isDefault: false,
        defaultModel: "claude-sonnet-4-6",
        models: [
          {
            id: "claude-sonnet-4-6",
            label: "Stali Sonnet",
            supportsEffort: true,
          },
        ],
        capabilities: {
          modelsApi: true,
          inlinePricing: false,
          webPricing: true,
          balanceQuota: true,
          webSearch: true,
          customHeaders: false,
        },
      },
      {
        id: "openrouter",
        label: "OpenRouter",
        providerId: "openrouter",
        providerLabel: "OpenRouter",
        baseUrl: "https://openrouter.ai/api",
        authTokenConfigured: true,
        authTokenMasked: "sk-or…1111",
        authMode: "auth-token",
        resolvedAuthHeader: "bearer",
        configured: true,
        isDefault: true,
        defaultModel: "anthropic/claude-sonnet-4",
        models: [
          {
            id: "anthropic/claude-sonnet-4",
            label: "OR Sonnet 4",
            supportsEffort: true,
          },
          {
            id: "deepseek/deepseek-r1",
            label: "DeepSeek R1",
            supportsEffort: false,
          },
        ],
        capabilities: {
          modelsApi: true,
          inlinePricing: true,
          webPricing: false,
          balanceQuota: true,
          webSearch: false,
          customHeaders: true,
        },
      },
    ],
  };

  assert.equal(resolveClaudeProfile(multiStatus)?.id, "openrouter");
  assert.equal(resolveClaudeProfile(multiStatus, "stali")?.id, "stali");
  assert.deepEqual(
    resolveClaudeProfileModels(multiStatus, "stali").map((m) => m.id),
    ["claude-sonnet-4-6"],
  );
  assert.deepEqual(
    resolveClaudeProfileModels(multiStatus, "openrouter").map((m) => m.id),
    ["anthropic/claude-sonnet-4", "deepseek/deepseek-r1"],
  );

  // Default profile models come first, followed by union from non-default profiles
  const collected = collectClaudeCodeModels(multiStatus);
  assert.deepEqual(
    collected.map((m) => m.id),
    ["anthropic/claude-sonnet-4", "deepseek/deepseek-r1", "claude-sonnet-4-6"],
  );

  const cat = buildProviderModelsCatalog({
    tokenPlanModels: [],
    claudeCodeStatus: multiStatus,
  });
  const ds = cat.claudeCode.find((m) => m.id === "deepseek/deepseek-r1");
  assert.deepEqual(ds?.thinkingLevels, []);
});

