import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AdapterRegistry, ensureCodexHomeConfig } from "@studio/adapters";
import {
  CLI_ALLOWED_EFFORTS,
  EFFORT_LEVEL_ORDER,
  getDefaultAlibabaCompatModels,
  isGlmStrictModelId,
  isHardDisabledEffortModel,
  mergeSyncedModelEffort,
  normalizeEffort,
  pickLightestEffort,
  resolveEffortSpec,
  toEffectiveEffortSpecFromModel,
} from "@studio/protocol";
import { Hono } from "hono";
import { requestSessionTitle } from "../../dist/agent/title.js";
import { AgentSessionManager } from "../../dist/agent/sessions.js";
import { closeStudioDatabase, openStudioDatabase } from "../../dist/db/database.js";
import { StudioRepository } from "../../dist/db/repository.js";
import { LoggerBus } from "../../dist/logging/bus.js";
import { LogStore } from "../../dist/logging/store.js";
import { OpenAiCompatService } from "../../dist/openai-compat/service.js";
import { registerSessionRoutes } from "../../dist/routes/sessions.js";

test("effort registry invariants hold across engines, providers, and model families", () => {
  const engines = ["claude-code", "codex"];
  const providersByEngine = {
    "claude-code": ["alibaba", "anthropic", "openrouter", "stali", "gamikey", "custom"],
    codex: ["alibaba", "openrouter", "openai", "stali", "gamikey", "custom"],
  };
  const models = [
    "auto",
    "qwen4-max",
    "qwen4-max-preview",
    "qwen3.8-flash",
    "qwen3.8-max",
    "qwen3.7-max",
    "glm-5.2",
    "glm-5.3",
    "glm-5.4",
    "glm-10",
    "z-ai/glm-5.3-flash",
    "deepseek-v4-pro",
    "deepseek-v4-pro-0813",
    "deepseek-v4.1-flash",
    "deepseek-v4.1-flash-1017",
    "deepseek-v4.1-flash-1214",
    "deepseek-v4-flash-0731",
    "claude-haiku-4-5-20251001",
    "claude-3-5-haiku-20241022",
    "claude-opus-4-6",
    "anthropic/claude-sonnet-4",
    "other-vendor/claude-sonnet-4",
    "gpt-5.4",
  ];

  for (const engine of engines) {
    const cliAllowed = new Set(CLI_ALLOWED_EFFORTS[engine]);
    for (const providerId of providersByEngine[engine]) {
      for (const modelId of models) {
        const spec = resolveEffortSpec({ modelId, engine, providerId });
        if (!spec.supported) {
          assert.deepEqual(spec.levels, []);
          assert.equal(spec.defaultLevel, undefined);
          assert.equal(normalizeEffort("high", spec, { modelId, engine, providerId }), undefined);
          continue;
        }
        assert.ok(spec.levels.length >= 1, `${engine}/${providerId}/${modelId} must have >=1 level`);
        assert.ok(
          spec.levels.includes(spec.defaultLevel),
          `${engine}/${providerId}/${modelId} default ${spec.defaultLevel} must be in levels`,
        );
        for (const lvl of spec.levels) {
          assert.ok(cliAllowed.has(lvl), `${engine} level ${lvl} must be CLI-allowed`);
        }

        // Idempotency & closed range for every effort level
        for (const req of EFFORT_LEVEL_ORDER) {
          const norm1 = normalizeEffort(req, spec, { modelId, engine, providerId });
          if (req === "none" && !spec.levels.includes("none")) {
            assert.equal(norm1, undefined, "none must not silently map to low");
          } else if (norm1 !== undefined) {
            assert.ok(spec.levels.includes(norm1));
            const norm2 = normalizeEffort(norm1, spec, { modelId, engine, providerId });
            assert.equal(norm2, norm1, "normalizeEffort must be idempotent");
          }
        }
      }
    }
  }
});

test("effort registry precedence, Alibaba matrix, and non-Alibaba isolation", () => {
  // 1. Hard-disabled `auto` on Alibaba cannot be re-enabled by overrides or explicitLevels
  assert.equal(isHardDisabledEffortModel("auto", "alibaba"), true);
  assert.equal(isHardDisabledEffortModel("openrouter/auto", "openrouter"), false);
  for (const engine of ["claude-code", "codex"]) {
    const autoDisabled = resolveEffortSpec({
      modelId: "auto",
      engine,
      providerId: "alibaba",
      effortOverride: "enabled",
      explicitLevels: ["low", "high"],
    });
    assert.equal(autoDisabled.supported, false);
    assert.deepEqual(autoDisabled.levels, []);
  }

  // 2. Explicit user disable beats explicit gateway levels
  const userDisabled = resolveEffortSpec({
    modelId: "qwen4-max",
    engine: "claude-code",
    providerId: "alibaba",
    explicitLevels: ["low", "high", "xhigh"],
    effortOverride: "disabled",
  });
  assert.equal(userDisabled.supported, false);

  // 3. CLI transport ceiling clips unsupported explicit levels (e.g. `minimal` on claude-code)
  const clippedClaude = resolveEffortSpec({
    modelId: "custom-model",
    engine: "claude-code",
    providerId: "custom",
    explicitLevels: ["minimal", "low", "high"],
  });
  assert.equal(clippedClaude.supported, true);
  assert.deepEqual(clippedClaude.levels, ["low", "high"]);

  // 4. `explicitLevels: []` or CLI-filtered-to-empty disables effort cleanly (no Tier 6 fallback)
  const emptyExplicit = resolveEffortSpec({
    modelId: "qwen4-max",
    engine: "claude-code",
    providerId: "custom",
    explicitLevels: [],
  });
  assert.equal(emptyExplicit.supported, false);

  const cliFilteredEmpty = resolveEffortSpec({
    modelId: "custom-model",
    engine: "claude-code",
    providerId: "custom",
    explicitLevels: ["none", "minimal"],
  });
  assert.equal(cliFilteredEmpty.supported, false);
  assert.deepEqual(cliFilteredEmpty.levels, []);

  // 5. Alibaba model matrix on BOTH claude-code & codex
  for (const engine of ["claude-code", "codex"]) {
    const q4 = resolveEffortSpec({ modelId: "qwen4-max-preview", engine, providerId: "alibaba" });
    assert.deepEqual(q4.levels, ["low", "high", "xhigh"]);
    assert.equal(q4.defaultLevel, "high");
    assert.equal(normalizeEffort("medium", q4, { modelId: "qwen4-max-preview", engine, providerId: "alibaba" }), "high");
    assert.equal(normalizeEffort("max", q4, { modelId: "qwen4-max-preview", engine, providerId: "alibaba" }), "xhigh");

    const q38f = resolveEffortSpec({ modelId: "qwen3.8-flash", engine, providerId: "alibaba" });
    assert.deepEqual(q38f.levels, ["low", "medium", "xhigh"]);
    assert.equal(q38f.defaultLevel, "medium");
    assert.equal(normalizeEffort("high", q38f, { modelId: "qwen3.8-flash", engine, providerId: "alibaba" }), "xhigh");
    assert.equal(normalizeEffort("max", q38f, { modelId: "qwen3.8-flash", engine, providerId: "alibaba" }), "xhigh");

    const q38m = resolveEffortSpec({ modelId: "qwen3.8-max", engine, providerId: "alibaba" });
    assert.deepEqual(q38m.levels, ["low", "medium", "xhigh"]);
    assert.equal(normalizeEffort("high", q38m, { modelId: "qwen3.8-max", engine, providerId: "alibaba" }), "xhigh");

    const glm52 = resolveEffortSpec({ modelId: "glm-5.2", engine, providerId: "alibaba" });
    assert.deepEqual(glm52.levels, ["high", "max"]);
    assert.equal(glm52.defaultLevel, "high");
    assert.equal(normalizeEffort("low", glm52, { modelId: "glm-5.2", engine, providerId: "alibaba" }), "high");

    const glm54 = resolveEffortSpec({ modelId: "glm-5.4", engine, providerId: "alibaba" });
    assert.deepEqual(glm54.levels, ["low", "high", "max"]);
    assert.equal(glm54.defaultLevel, "high");

    const dsPro = resolveEffortSpec({ modelId: "deepseek-v4-pro", engine, providerId: "alibaba" });
    assert.deepEqual(dsPro.levels, ["high", "max"]);
    assert.equal(dsPro.defaultLevel, "high");
    assert.equal(normalizeEffort("low", dsPro, { modelId: "deepseek-v4-pro", engine, providerId: "alibaba" }), "high");

    const dsPro0813 = resolveEffortSpec({ modelId: "deepseek-v4-pro-0813", engine, providerId: "alibaba" });
    assert.deepEqual(dsPro0813.levels, ["low", "high", "max"]);
    assert.equal(dsPro0813.defaultLevel, "high");

    for (const dsFlashId of [
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1017",
      "deepseek-v4.1-flash-1214",
      "deepseek-v4-flash-0731",
    ]) {
      const dsFlash = resolveEffortSpec({ modelId: dsFlashId, engine, providerId: "alibaba" });
      assert.deepEqual(dsFlash.levels, ["low", "high", "max"]);
      assert.equal(dsFlash.defaultLevel, "high");
      assert.equal(normalizeEffort("xhigh", dsFlash, { modelId: dsFlashId, engine, providerId: "alibaba" }), "high");
    }
  }

  // 6. Non-Alibaba isolation
  assert.equal(isGlmStrictModelId("glm-10"), true);
  assert.deepEqual(
    resolveEffortSpec({ modelId: "z-ai/glm-5.3-flash", engine: "codex", providerId: "openrouter" }).levels,
    ["low", "high"],
  );
  assert.equal(
    resolveEffortSpec({ modelId: "other-vendor/claude-sonnet-4", engine: "claude-code", providerId: "openrouter" }).supported,
    false,
  );
  assert.equal(
    resolveEffortSpec({ modelId: "anthropic/claude-sonnet-4", engine: "claude-code", providerId: "openrouter" }).supported,
    true,
  );
  assert.deepEqual(
    resolveEffortSpec({ modelId: "claude-3-5-haiku-20241022", engine: "claude-code", providerId: "anthropic" }).levels,
    ["low", "medium", "high"],
  );

  // 7. getDefaultAlibabaCompatModels matches spec (`auto` disabled, `deepseek-v4.1-flash` has max)
  const aliCompat = getDefaultAlibabaCompatModels();
  const aliAuto = aliCompat.find((m) => m.id === "auto");
  assert.equal(aliAuto?.supportsReasoningEffort, false);
  assert.deepEqual(aliAuto?.thinkingLevels, []);
  assert.equal(aliAuto?.defaultThinkingLevel, undefined);
  assert.deepEqual(
    aliCompat.find((m) => m.id === "deepseek-v4.1-flash")?.thinkingLevels?.map((l) => l.value),
    ["low", "high", "max"],
  );
});

test("mergeSyncedModelEffort preserves user overrides, keeps legacy non-Alibaba disables, and refreshes levels", () => {
  const aliUpgrade = mergeSyncedModelEffort({
    engine: "claude-code",
    providerId: "alibaba",
    existing: { supportsEffort: false, thinkingLevels: [] },
    fetched: {
      id: "qwen4-max",
      supportsEffort: true,
      thinkingLevels: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra High" },
      ],
      defaultThinkingLevel: "high",
    },
    preserveLegacyDisable: false,
  });
  assert.equal(aliUpgrade.supported, true);
  assert.deepEqual(aliUpgrade.thinkingLevels.map((l) => l.value), ["low", "high", "xhigh"]);

  const nonAliPreserve = mergeSyncedModelEffort({
    engine: "claude-code",
    providerId: "openrouter",
    existing: { supportsEffort: false, thinkingLevels: [] },
    fetched: {
      id: "anthropic/claude-sonnet-4",
      supportsEffort: true,
      thinkingLevels: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
      defaultThinkingLevel: "high",
    },
    preserveLegacyDisable: true,
  });
  assert.equal(nonAliPreserve.supported, false);

  const userEnabledPreserve = mergeSyncedModelEffort({
    engine: "claude-code",
    providerId: "openrouter",
    existing: { supportsEffort: true, effortOverride: "enabled", defaultThinkingLevel: "high" },
    fetched: { id: "deepseek/deepseek-r1", supportsEffort: false, thinkingLevels: [] },
    preserveLegacyDisable: true,
  });
  assert.equal(userEnabledPreserve.supported, true);
  assert.equal(userEnabledPreserve.effortOverride, "enabled");
  assert.equal(userEnabledPreserve.defaultThinkingLevel, "high");
});

test("ensureCodexHomeConfig omits default_reasoning_level when disabled and applies spec across all 3 catalog sources", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ts-codex-catalog-"));
  try {
    // 1. Explicit models list including disabled model + synthetic activeModel
    const dir1 = path.join(tmpDir, "c1");
    ensureCodexHomeConfig({
      configDir: dir1,
      baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
      providerId: "alibaba",
      activeModel: "deepseek-v4.1-flash-1214",
      models: [
        {
          id: "auto",
          label: "Auto",
          supportsReasoningEffort: false,
          thinkingLevels: [],
        },
        {
          id: "qwen4-max",
          label: "Qwen4 Max",
          supportsReasoningEffort: true,
          thinkingLevels: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra High" },
          ],
          defaultThinkingLevel: "high",
        },
      ],
    });
    const cat1 = JSON.parse(fs.readFileSync(path.join(dir1, "model-catalog.local.json"), "utf8"));
    const autoEntry = cat1.models.find((m) => m.slug === "auto");
    assert.ok(autoEntry);
    assert.equal("default_reasoning_level" in autoEntry, false);
    assert.deepEqual(autoEntry.supported_reasoning_levels, []);
    assert.equal(autoEntry.supports_reasoning_summaries, true);

    const q4Entry = cat1.models.find((m) => m.slug === "qwen4-max");
    assert.equal(q4Entry.default_reasoning_level, "high");
    assert.deepEqual(
      q4Entry.supported_reasoning_levels.map((l) => l.effort),
      ["low", "high", "xhigh"],
    );

    const synthEntry = cat1.models.find((m) => m.slug === "deepseek-v4.1-flash-1214");
    assert.equal(synthEntry.default_reasoning_level, "high");
    assert.deepEqual(
      synthEntry.supported_reasoning_levels.map((l) => l.effort),
      ["low", "high", "max"],
    );

    // 2. Fallback TOKEN_PLAN_MODELS path when models is omitted
    const dir2 = path.join(tmpDir, "c2");
    ensureCodexHomeConfig({
      configDir: dir2,
      baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
      providerId: "alibaba",
      activeModel: "auto",
    });
    const cat2 = JSON.parse(fs.readFileSync(path.join(dir2, "model-catalog.local.json"), "utf8"));
    const fallbackAuto = cat2.models.find((m) => m.slug === "auto");
    assert.equal("default_reasoning_level" in fallbackAuto, false);
    assert.deepEqual(fallbackAuto.supported_reasoning_levels, []);
    assert.deepEqual(
      cat2.models.find((m) => m.slug === "glm-5.2").supported_reasoning_levels.map((l) => l.effort),
      ["high", "max"],
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("requestSessionTitle respects effortSpec: omits reasoning_effort when disabled and picks lightest valid level", async () => {
  const receivedBodies = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      receivedBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: "Short valid title" } }],
        }),
      );
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;

  try {
    // 1. Disabled model omits reasoning_effort completely
    await requestSessionTitle({
      apiKey: "sk-sp-test",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "auto",
      effortSpec: { supported: false, levels: [] },
      prompt: "Explain how caching works",
    });
    assert.equal("reasoning_effort" in receivedBodies[0], false);

    // 2. deepseek-v4-pro sends lightest supported level ("high", not "low")
    const proSpec = resolveEffortSpec({
      modelId: "deepseek-v4-pro",
      engine: "codex",
      providerId: "alibaba",
    });
    assert.equal(pickLightestEffort(proSpec), "high");
    await requestSessionTitle({
      apiKey: "sk-sp-test",
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: "deepseek-v4-pro",
      effortSpec: proSpec,
      prompt: "Explain how caching works",
    });
    assert.equal(receivedBodies[1].reasoning_effort, "high");
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

test("PATCH /api/sessions/:id normalizes/clears stale thinkingLevel when switching models within the same profile", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ts-patch-effort-"));
  const prevConfigDir = process.env.STUDIO_CONFIG_DIR;
  process.env.STUDIO_CONFIG_DIR = root;

  const db = openStudioDatabase(path.join(root, "studio.db"));
  const repo = new StudioRepository(db);
  const logStore = new LogStore({ logsDir: path.join(root, "logs"), redactContext: { getExactSecrets: () => [] } });
  const loggerBus = new LoggerBus(logStore);

  const config = {
    port: 4310,
    host: "127.0.0.1",
    tokenPlanApiKey: "",
    defaultAdapter: "codex",
    defaultModel: "deepseek-v4-pro",
    defaultThinkingLevel: "max",
    systemPrompt: "",
    maxConcurrentAgents: 2,
    providerConcurrencyLimits: {},
    openAiCompat: {
      hasExplicitProfiles: true,
      defaultProfileId: "ali",
      profiles: [
        {
          id: "ali",
          label: "Alibaba Token Plan",
          providerId: "alibaba",
          baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
          apiKey: "sk-sp-test",
          defaultModel: "deepseek-v4-pro",
          models: getDefaultAlibabaCompatModels(),
        },
      ],
      baseUrl: "",
      baseUrlSource: "none",
      apiKey: "",
      apiKeySource: "none",
      defaultModel: "deepseek-v4-pro",
      models: getDefaultAlibabaCompatModels(),
    },
    claudeCode: {
      hasExplicitProfiles: true,
      profiles: [],
      baseUrl: "",
      baseUrlSource: "none",
      authToken: "",
      authTokenSource: "none",
      authMode: "auto",
      defaultModel: "claude-sonnet-4-6",
      models: [],
    },
  };

  const openAiCompatService = new OpenAiCompatService({
    config,
    loggerBus,
    codexHomeDir: path.join(root, "codex-home"),
    profilesRoot: path.join(root, "codex-profiles"),
    cacheFilePath: path.join(root, "openai-compat-cache.json"),
  });
  const registry = new AdapterRegistry({
    maxConcurrentAgents: 2,
    opencode: { serverUrl: "" },
    acp: { command: "" },
  });
  const sessionManager = new AgentSessionManager(registry, repo);

  const app = new Hono();
  registerSessionRoutes(app, {
    config,
    repo,
    sfClient: { isConfigured: () => false, getNode: async () => null },
    modelCatalog: { getModels: async () => ({ models: [] }) },
    sessionManager,
    logStore,
    openAiCompatService,
  });

  const sess = repo.createSession({
    kind: "conversation",
    projectId: null,
    workDir: root,
    isScratch: true,
    nodeId: "node-1",
    title: "Patch Effort",
    adapterId: "codex",
    accountId: "ali",
    model: "deepseek-v4-pro",
    thinkingLevel: "max",
    permissionMode: "acceptEdits",
  });

  try {
    // Switching deepseek-v4-pro (max) -> qwen4-max-preview (low/high/xhigh) normalizes max -> xhigh
    const res1 = await app.request(`/api/sessions/${sess.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "qwen4-max-preview" }),
    });
    assert.equal(res1.status, 200);
    assert.equal((await res1.json()).session.thinkingLevel, "xhigh");

    // Switching qwen4-max-preview (xhigh) -> auto clears thinkingLevel to null
    const res2 = await app.request(`/api/sessions/${sess.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto" }),
    });
    assert.equal(res2.status, 200);
    assert.equal((await res2.json()).session.thinkingLevel, undefined);

    // Explicit thinkingLevel on auto is cleared to null
    const res3 = await app.request(`/api/sessions/${sess.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "auto", thinkingLevel: "high" }),
    });
    assert.equal(res3.status, 200);
    assert.equal((await res3.json()).session.thinkingLevel, undefined);
  } finally {
    await sessionManager.abortAllAndShutdown(1000);
    closeStudioDatabase(db);
    logStore.close();
    if (prevConfigDir === undefined) delete process.env.STUDIO_CONFIG_DIR;
    else process.env.STUDIO_CONFIG_DIR = prevConfigDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
