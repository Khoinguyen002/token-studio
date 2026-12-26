import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeEffort as normalizeCanonicalEffort,
  resolveEffortSpec as resolveCanonicalEffortSpec,
  toEffectiveEffortSpecFromModel,
} from "@studio/protocol";
import {
  applyEnabledModelOrder,
  buildProviderModelsCatalog,
  collectClaudeCodeModels,
  collectOpenAiCompatModels,
  findUnifiedModel,
  formatDefaultModelSummary,
  normalizeDefaultAdapter,
  normalizeDisplayAdapter,
  normalizePermissionModeForAdapter,
  providerDisplayName,
  resolveClaudeProfile,
  resolveClaudeProfileModels,
  resolveEffectiveDefaultSelection,
  resolveOpenAiCompatProfile,
  resolveOpenAiCompatProfileModels,
  resolveThinkingForUnifiedModel,
} from "./defaultModel.ts";

const sampleCatalog = buildProviderModelsCatalog({
  tokenPlanModels: [
    {
      id: "auto",
      label: "Auto (Platform Router)",
      vendor: "Alibaba",
      tier: "auto",
      capabilities: ["text", "reasoning"],
    },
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
  assert.equal(sampleCatalog.tokenPlan.length, 3);
});

test("resolveEffectiveDefaultSelection enforces Project > Node > Global bundle inheritance", () => {
  const globalOnly = resolveEffectiveDefaultSelection({
    global: {
      providerOrder: ["agy-acp", "muse"],
      pinnedModelsByProvider: { "agy-acp": { model: "gemini-4-neon" } },
      defaultAdapter: "muse",
      defaultModel: "Muse Web",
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

  // Project overrides to legacy Token Plan (no defaultAdapter stored) -> does NOT leak agy xhigh; uses deepseek-v4.1-flash default ("high")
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
    thinkingLevel: "high",
    source: "project",
  });

  // Token Plan `auto` router has effort disabled -> returns null even when global had xhigh
  const autoProject = resolveEffectiveDefaultSelection({
    global: {
      defaultAdapter: "agy-acp",
      defaultModel: "gemini-4-neon",
      defaultThinkingLevel: "xhigh",
    },
    project: {
      defaultAdapter: "codex",
      defaultModel: "auto",
      defaultThinkingLevel: null,
    },
    catalog: sampleCatalog,
  });
  assert.deepEqual(autoProject, {
    adapterId: "codex",
    model: "auto",
    thinkingLevel: null,
    source: "project",
  });
});

test("resolveThinkingForUnifiedModel falls back to model default when preferred level is unsupported", () => {
  const neon = sampleCatalog.agy[0];
  assert.equal(resolveThinkingForUnifiedModel(neon, "xhigh"), "xhigh");
  assert.equal(resolveThinkingForUnifiedModel(neon, "medium"), "high");
  const tpAuto = sampleCatalog.tokenPlan.find((m) => m.id === "auto");
  const tpFlash = sampleCatalog.tokenPlan.find((m) => m.id === "deepseek-v4.1-flash");
  assert.equal(resolveThinkingForUnifiedModel(tpAuto, "high"), null);
  assert.equal(resolveThinkingForUnifiedModel(tpFlash, "xhigh"), "high");
});

test("formatDefaultModelSummary & normalizePermissionModeForAdapter produce expected labels and modes", () => {
  const summary = formatDefaultModelSummary(
    { adapterId: "agy-acp", model: "gemini-4-neon", thinkingLevel: "xhigh" },
    sampleCatalog,
  );
  assert.equal(summary.fullText, "Antigravity · Gemini 4 Neon · XHigh");

  const tokenPlanSummary = formatDefaultModelSummary(
    { adapterId: "codex", model: "auto", thinkingLevel: null },
    sampleCatalog,
  );
  assert.equal(tokenPlanSummary.fullText, "OpenAI Compat · Auto (Platform Router)");

  assert.equal(normalizePermissionModeForAdapter("codex", "auto"), "acceptEdits");
  assert.equal(normalizePermissionModeForAdapter("codex-openai", "default"), "acceptEdits");
  assert.equal(normalizePermissionModeForAdapter("agy-acp", "auto"), "auto");
  assert.equal(normalizePermissionModeForAdapter("agy-acp", "dontAsk"), "acceptEdits");
  assert.equal(normalizePermissionModeForAdapter("claude-code", "default"), "acceptEdits");
  assert.equal(normalizePermissionModeForAdapter("claude-code", "bypassPermissions"), "bypassPermissions");
  assert.equal(normalizePermissionModeForAdapter("muse", undefined), "acceptEdits");
  assert.equal(normalizePermissionModeForAdapter("muse", "bypassPermissions"), "acceptEdits");
  assert.equal(normalizePermissionModeForAdapter("muse", "default"), "acceptEdits");
  assert.equal(normalizePermissionModeForAdapter("muse", "plan"), "plan");

  const claudeSummary = formatDefaultModelSummary(
    { adapterId: "claude-code", model: "claude-sonnet-4-6", thinkingLevel: "high" },
    sampleCatalog,
  );
  assert.equal(claudeSummary.fullText, "Anthropic Compat · Claude Sonnet 4.6 · High");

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
  assert.deepEqual(applyEnabledModelOrder(catalog, []), []);
  assert.deepEqual(
    applyEnabledModelOrder(catalog, ["m3", "stale-id", "m1", "m3"]).map((m) => m.id),
    ["m3", "m1"],
  );
  assert.deepEqual(applyEnabledModelOrder(catalog, ["nonexistent-only"]), []);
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

test("collectOpenAiCompatModels, resolveOpenAiCompatProfile, and resolveOpenAiCompatProfileModels handle multi-profile OpenAI Compat catalogs", () => {
  const multiStatus = {
    installed: true,
    configured: true,
    providerId: "openrouter",
    profileId: "openrouter",
    defaultProfileId: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1",
    baseUrlSource: "config",
    apiKeyConfigured: true,
    apiKeyMasked: "sk-or…9999",
    apiKeySource: "config",
    defaultModel: "openai/gpt-5.4",
    models: [],
    profiles: [
      {
        id: "default",
        label: "Alibaba Token Plan",
        providerId: "alibaba",
        providerLabel: "Alibaba Token Plan",
        baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
        apiKeyConfigured: true,
        apiKeyMasked: "sk-sp…1111",
        apiKeySource: "config",
        configured: true,
        isDefault: false,
        defaultModel: "deepseek-v4.1-flash",
        models: [
          {
            id: "deepseek-v4.1-flash",
            label: "DeepSeek V4.1 Flash",
            supportsReasoningEffort: true,
            thinkingLevels: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
            defaultThinkingLevel: "high",
          },
          {
            id: "qwen-non-reasoning",
            label: "Qwen Non-Reasoning",
            supportsReasoningEffort: false,
            thinkingLevels: [{ value: "low", name: "Low" }],
          },
        ],
        capabilities: {
          modelsApi: true,
          inlinePricing: false,
          balanceQuota: false,
          nightDiscount: true,
          webSearch: true,
          customHeaders: false,
        },
      },
      {
        id: "openrouter",
        label: "OpenRouter",
        providerId: "openrouter",
        providerLabel: "OpenRouter",
        baseUrl: "https://openrouter.ai/api/v1",
        apiKeyConfigured: true,
        apiKeyMasked: "sk-or…9999",
        apiKeySource: "config",
        configured: true,
        isDefault: true,
        defaultModel: "openai/gpt-5.4",
        models: [
          {
            id: "openai/gpt-5.4",
            label: "GPT-5.4",
            supportsReasoningEffort: true,
            thinkingLevels: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
            defaultThinkingLevel: "medium",
          },
          {
            id: "deepseek-v4.1-flash",
            label: "OR DeepSeek V4.1 Flash",
            supportsReasoningEffort: false,
          },
        ],
        capabilities: {
          modelsApi: true,
          inlinePricing: true,
          balanceQuota: true,
          nightDiscount: false,
          webSearch: false,
          customHeaders: true,
        },
      },
    ],
  };

  assert.equal(resolveOpenAiCompatProfile(multiStatus)?.id, "openrouter");
  assert.equal(resolveOpenAiCompatProfile(multiStatus, "default")?.id, "default");
  assert.deepEqual(
    resolveOpenAiCompatProfileModels(multiStatus, "default").map((m) => m.id),
    ["deepseek-v4.1-flash", "qwen-non-reasoning"],
  );
  assert.deepEqual(
    resolveOpenAiCompatProfileModels(multiStatus, "openrouter").map((m) => m.id),
    ["openai/gpt-5.4", "deepseek-v4.1-flash"],
  );

  // Default profile models come first, followed by union from non-default profiles without overriding default entry
  const collected = collectOpenAiCompatModels(multiStatus);
  assert.deepEqual(
    collected.map((m) => m.id),
    ["openai/gpt-5.4", "deepseek-v4.1-flash", "qwen-non-reasoning"],
  );
  assert.equal(collected.find((m) => m.id === "deepseek-v4.1-flash")?.label, "OR DeepSeek V4.1 Flash");

  const cat = buildProviderModelsCatalog({
    tokenPlanModels: [],
    openAiCompatStatus: multiStatus,
  });
  const gpt = cat.tokenPlan.find((m) => m.id === "openai/gpt-5.4");
  assert.equal(gpt?.adapterId, "codex");
  assert.deepEqual(
    gpt?.thinkingLevels.map((t) => t.value),
    ["low", "medium", "high"],
  );
  assert.equal(gpt?.defaultThinkingLevel, "medium");

  const nonReasoning = cat.tokenPlan.find((m) => m.id === "qwen-non-reasoning");
  assert.deepEqual(nonReasoning?.thinkingLevels, []);

  // Resolve thinking respects supportsReasoningEffort=true vs empty thinkingLevels
  assert.equal(resolveThinkingForUnifiedModel(gpt, "high"), "high");
  assert.equal(resolveThinkingForUnifiedModel(gpt, "xhigh"), "medium");
  assert.equal(resolveThinkingForUnifiedModel(nonReasoning, "high"), null);
});

test("Duplicate model ID across profiles preserves per-profile effort levels and clamps switch defaults", () => {
  const aliGlmSpec = resolveCanonicalEffortSpec({
    modelId: "glm-5.4",
    engine: "codex",
    providerId: "alibaba",
  });
  const staliGlmSpec = resolveCanonicalEffortSpec({
    modelId: "glm-5.4",
    engine: "codex",
    providerId: "stali",
  });
  assert.deepEqual(aliGlmSpec.levels, ["low", "high", "max"]);
  assert.deepEqual(staliGlmSpec.levels, ["low", "high"]);

  const multiProfileStatus = {
    configured: true,
    apiKeySource: "config",
    baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
    defaultModel: "glm-5.4",
    defaultProfileId: "alibaba",
    models: [],
    enabledModels: ["glm-5.4"],
    profiles: [
      {
        id: "alibaba",
        label: "Alibaba",
        providerId: "alibaba",
        baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
        configured: true,
        apiKeySource: "config",
        defaultModel: "glm-5.4",
        enabledModels: ["glm-5.4"],
        models: [
          {
            id: "glm-5.4",
            label: "GLM 5.4 (Alibaba)",
            supportsReasoningEffort: true,
            thinkingLevels: aliGlmSpec.levels.map((v) => ({ value: v, name: v })),
            defaultThinkingLevel: aliGlmSpec.defaultLevel,
          },
        ],
      },
      {
        id: "stali",
        label: "Stali",
        providerId: "stali",
        baseUrl: "https://stali.example.com/v1",
        configured: true,
        apiKeySource: "config",
        defaultModel: "glm-5.4",
        enabledModels: ["glm-5.4"],
        models: [
          {
            id: "glm-5.4",
            label: "GLM 5.4 (Stali)",
            supportsReasoningEffort: true,
            thinkingLevels: staliGlmSpec.levels.map((v) => ({ value: v, name: v })),
            defaultThinkingLevel: staliGlmSpec.defaultLevel,
          },
        ],
      },
    ],
  };

  const aliModels = resolveOpenAiCompatProfileModels(multiProfileStatus, "alibaba");
  const staliModels = resolveOpenAiCompatProfileModels(multiProfileStatus, "stali");
  assert.deepEqual(
    aliModels[0].thinkingLevels.map((l) => l.value),
    ["low", "high", "max"],
  );
  assert.deepEqual(
    staliModels[0].thinkingLevels.map((l) => l.value),
    ["low", "high"],
  );

  // Switching from Alibaba glm-5.4 ("max") to Stali glm-5.4 clamps "max" -> "high"
  const staliEffective = toEffectiveEffortSpecFromModel(staliModels[0], {
    engine: "codex",
    providerId: "stali",
  });
  assert.equal(normalizeCanonicalEffort("max", staliEffective, { modelId: "glm-5.4", engine: "codex", providerId: "stali" }), "high");
});

test("Muse is available without provider status and has no thinking levels", () => {
  const catalog = buildProviderModelsCatalog({ tokenPlanModels: [] });
  assert.equal(normalizeDefaultAdapter("muse"), "muse");
  assert.equal(normalizeDefaultAdapter("unknown"), "codex");
  assert.deepEqual(catalog.muse, [
    { adapterId: "muse", id: "Muse Web", label: "Muse Web", thinkingLevels: [] },
  ]);
  assert.equal(findUnifiedModel(catalog, "muse", "Muse Web"), catalog.muse[0]);
  assert.equal(resolveThinkingForUnifiedModel(catalog.muse[0], "high"), null);
});

test("Muse defaults respect global, node and project precedence and clear stale thinking", () => {
  const muse = { defaultAdapter: "muse", defaultModel: "Muse Web", defaultThinkingLevel: "high" };
  const other = { defaultAdapter: "codex", defaultModel: "auto" };
  const expected = { adapterId: "muse", model: "Muse Web", thinkingLevel: null };
  assert.deepEqual(resolveEffectiveDefaultSelection({ global: muse }), { ...expected, source: "global" });
  assert.deepEqual(resolveEffectiveDefaultSelection({ global: other, nodeOverride: muse }),
    { ...expected, source: "node" });
  const selection = resolveEffectiveDefaultSelection({
    global: other, nodeOverride: other, project: muse, catalog: sampleCatalog,
  });
  assert.deepEqual(selection, { ...expected, source: "project" });
  assert.deepEqual(formatDefaultModelSummary(selection, sampleCatalog), {
    providerLabel: "Muse", modelLabel: "Muse Web", thinkingLabel: null, fullText: "Muse · Muse Web",
  });
});

test("normalizeDisplayAdapter and providerDisplayName preserve muse", () => {
  assert.equal(normalizeDisplayAdapter("muse"), "muse");
  assert.equal(providerDisplayName("muse"), "Muse");
});
