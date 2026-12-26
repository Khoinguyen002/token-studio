import fs from "node:fs";
import {
  parseEgressProxyUrl,
  probeEgressProxy,
  redactProxyUrl,
} from "@studio/adapters";
import {
  DEFAULT_PROVIDER_ACCOUNT_ORDER,
  DEFAULT_PROVIDER_DEFAULT_THINKING_BY_PROVIDER,
  DEFAULT_PROVIDER_ENABLED_MODELS,
  DEFAULT_PROVIDER_ORDER,
  DEFAULT_PROVIDER_PINNED_MODELS,
  isNightDiscountActive,
  McpScopeSchema,
  normalizeAccountIdList,
  normalizeProviderAccountOrder,
  normalizeProviderOrder,
  ReplaceMcpSecretsBodySchema,
  SaveRawMcpConfigBodySchema,
  TestMcpServerBodySchema,
  TOKEN_PLAN_ENDPOINTS,
  UpdateMcpPrefBodySchema,
  UpdateRulePrefBodySchema,
  UpdateSettingsSchema,
  UpdateSkillPrefBodySchema,
  UpsertGlobalRuleBodySchema,
  UpsertGlobalSkillBodySchema,
  UpsertMcpSecretBodySchema,
  UpsertMcpServerBodySchema,
  type ConcurrencyProviderKey,
  type McpPrefOverride,
  type McpScope,
  type McpServerConfig,
  type McpTestCacheEntry,
  type PublicMcpSecretEntry,
  type ResolvedProviderAccountOrder,
  type ResolvedProviderDefaultThinkingByProvider,
  type ResolvedProviderEnabledModels,
  type RulePreference,
} from "@studio/protocol";
import type { Hono } from "hono";
import {
  loadStoredConfig,
  refreshRuntimeSecretsFromEnv,
  prioritize, liveOrder, reconcileOrder, orderSettings,
  saveStoredConfig,
  type StoredConfig,
} from "../config.js";
import {
  buildMcpPrefKey,
  buildMcpSecretScopeKey,
  buildScopedPrefKey,
  deleteGlobalRule,
  deleteGlobalSkill,
  deleteScopedPref,
  discoverExtensions,
  ExtensionCrudError,
  findScopedPrefByKey,
  getGlobalRulesDir,
  getGlobalSkillsDir,
  getScopeMcpServersBucket,
  KEEP_SECRET_PLACEHOLDER,
  listSlashCommands,
  mergeMcpEnvEntries,
  mergeMcpHeaderEntries,
  parseRawMcpConfigJson,
  readGlobalRuleDetail,
  readGlobalSkillDetail,
  renameScopedPref,
  RESERVED_MCP_NAMES,
  resolveScopedMcpServers,
  setScopeMcpServersBucket,
  upsertGlobalRule,
  upsertGlobalSkill,
  upsertScopedPref,
  type SkillProjectTarget,
} from "../extensions/manager.js";
import { isBuiltinMcpName, isBuiltinSkillName } from "../extensions/builtins.js";
import type { ServerDeps } from "./deps.js";

export function registerMetaRoutes(app: Hono, deps: ServerDeps): void {
  const { config, repo, registry, modelCatalog, sessionManager, sfClient } = deps;

  const accountSources = {
    muse: deps.museService?.bindAccountOrder?.(head => onAccounts("muse", head)),
    "agy-acp": deps.agyManager?.bindAccountOrder?.(head => onAccounts("agy-acp", head),
      ids => orderModels("agy-acp", ids)),
    "codex-openai": deps.codexOpenAiService?.bindAccountOrder?.(head => onAccounts("codex-openai", head),
      ids => orderModels("codex-openai", ids)),
  };
  function onAccounts(key: keyof typeof accountSources, head?: string) {
    config.accountOrderByProvider[key] = prioritize(config.accountOrderByProvider[key], head);
    refreshOrder();
    saveStoredConfig(orderSettings(config));
  }
  function orderModels(key: "agy-acp" | "codex-openai", live: string[]) {
    const enabled = config.enabledModelsByProvider[key];
    const order = liveOrder(enabled ?? config.modelOrderByProvider?.[key] ?? [], live);
    return { order, first: enabled ? enabled.find(id => live.includes(id)) : order[0] };
  }
  function refreshOrder() {
    config.accountOrderByProvider ??= normalizeProviderAccountOrder();
    for (const key of ["muse", "agy-acp", "codex-openai"] as const) {
      const source = accountSources[key];
      if (!source) continue;
      const current = source.current();
      const ids = liveOrder(prioritize(config.accountOrderByProvider[key],
        config.migrateAccountOrder ? current : undefined), source.ids());
      config.accountOrderByProvider[key] = ids;
      if (ids[0] && ids[0] !== current) source.select(ids[0]);
    }
    config.migrateAccountOrder = false;
    reconcileOrder(config);
    for (const key of ["agy-acp", "codex-openai"] as const) {
      const snapshot = key === "agy-acp" ? deps.agyManager?.getCachedHubModelsSnapshot?.()
        : deps.codexOpenAiService?.getCachedModelsSnapshot?.();
      const accountId = config.accountOrderByProvider[key][0];
      const models = snapshot?.accounts.find(a => a.id === accountId)?.models;
      if (!models?.length) continue;
      const live = models.map(m => m.id);
      const { order, first: model } = orderModels(key, live);
      if (!config.enabledModelsByProvider[key]) config.modelOrderByProvider![key] = order;
      config.pinnedModelsByProvider[key] = model ? { model, accountId } : null;
      if (config.defaultAdapter === key) config.defaultModel = model ?? "";
    }
  }
  config.refreshOrder = refreshOrder;
  if (config.migrateAccountOrder !== undefined) {
    const migrate = config.migrateAccountOrder;
    refreshOrder();
    if (migrate && Object.keys(loadStoredConfig()).length) saveStoredConfig(orderSettings(config));
  }

  app.get("/api/health", (c) => {
    refreshOrder();
    return c.json({
      modelOrderByProvider: config.modelOrderByProvider,
      ok: true,
      authMode: config.authMode,
      defaultAdapter: config.defaultAdapter,
      defaultModel: config.defaultModel,
      defaultThinkingLevel: config.defaultThinkingLevel,
      defaultThinkingByProvider: config.defaultThinkingByProvider,
      providerOrder: config.providerOrder,
      accountOrderByProvider: config.accountOrderByProvider ?? DEFAULT_PROVIDER_ACCOUNT_ORDER,
      pinnedModelsByProvider: config.pinnedModelsByProvider ?? DEFAULT_PROVIDER_PINNED_MODELS,
      claudeCodeConfigured: deps.claudeCodeService?.isConfigured() ?? false,
      openAiCompatConfigured: deps.openAiCompatService?.isConfigured() ?? false,
      nodeOverrides: config.nodeOverrides,
      inlineCodeColor: config.inlineCodeColor,
      inlineCodeCustomColor: config.inlineCodeCustomColor,
      region: TOKEN_PLAN_ENDPOINTS.region,
      nightDiscountActive: isNightDiscountActive(),
      concurrency: registry.concurrency.stats(),
      activeSessions: sessionManager.listActiveSummaries(),
    });
  });

  app.get("/api/adapters", async (c) => {
    const adapters = await registry.listStatus();
    return c.json({ adapters });
  });

  app.get("/api/models", async (c) => {
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const catalog = await modelCatalog.getModels("", { force });
    refreshOrder();
    return c.json({
      region: TOKEN_PLAN_ENDPOINTS.region,
      endpoints: TOKEN_PLAN_ENDPOINTS,
      nightDiscountActive: isNightDiscountActive(),
      source: catalog.source,
      fetchedAt: catalog.fetchedAt,
      totalLiveCount: catalog.totalLiveCount,
      enabledModels: config.enabledModels,
      enabledModelsByProvider: config.enabledModelsByProvider,
      providerOrder: config.providerOrder,
      accountOrderByProvider: config.accountOrderByProvider ?? DEFAULT_PROVIDER_ACCOUNT_ORDER,
      pinnedModelsByProvider: config.pinnedModelsByProvider ?? DEFAULT_PROVIDER_PINNED_MODELS,
      models: catalog.models,
      multimodalModels: catalog.multimodalModels,
      error: catalog.error,
    });
  });

  app.get("/api/settings", (c) => {
    refreshOrder();
    return c.json({
      modelOrderByProvider: config.modelOrderByProvider,
      authMode: config.authMode,
      defaultAdapter: config.defaultAdapter,
      defaultModel: config.defaultModel,
      defaultThinkingLevel: config.defaultThinkingLevel,
      defaultThinkingByProvider: config.defaultThinkingByProvider,
      providerOrder: config.providerOrder,
      accountOrderByProvider: config.accountOrderByProvider ?? DEFAULT_PROVIDER_ACCOUNT_ORDER,
      pinnedModelsByProvider: config.pinnedModelsByProvider ?? DEFAULT_PROVIDER_PINNED_MODELS,
      claudeCodeConfigured: deps.claudeCodeService?.isConfigured() ?? false,
      openAiCompatConfigured: deps.openAiCompatService?.isConfigured() ?? false,
      systemPrompt: config.systemPrompt,
      maxConcurrentAgents: config.maxConcurrentAgents,
      providerConcurrencyLimits: config.providerConcurrencyLimits,
      openCodeServerUrl: config.openCodeServerUrl,
      acpCommand: config.acpCommand,
      acpArgs: config.acpArgs,
      enabledModels: config.enabledModels,
      enabledModelsByProvider: config.enabledModelsByProvider,
      nodeOverrides: config.nodeOverrides,
      inlineCodeColor: config.inlineCodeColor,
      inlineCodeCustomColor: config.inlineCodeCustomColor,
      egressProxyConfigured: Boolean(config.egressProxyUrl),
      egressProxyMaskedUrl: redactProxyUrl(config.egressProxyUrl),
      egressProxySource: config.egressProxySource,
      egressProxyRequired: config.egressProxyRequired,
      infisical: deps.infisicalSecrets?.getStatus() ?? {
        configured: false,
        loadedCount: 0,
        loadedKeys: [],
        lastSyncedAt: null,
      },
    });
  });

  app.post("/api/settings/infisical/reload", async (c) => {
    if (!deps.infisicalSecrets?.isConfigured()) {
      return c.json(
        {
          error:
            "Infisical chưa được cấu hình (thiếu INFISICAL_CLIENT_ID / INFISICAL_CLIENT_SECRET / INFISICAL_PROJECT_ID trong env).",
        },
        400,
      );
    }
    try {
      const { status } = await deps.infisicalSecrets.sync();
      refreshRuntimeSecretsFromEnv(config);
      return c.json({
        ok: true,
        infisical: status,
        egressProxyConfigured: Boolean(config.egressProxyUrl),
        egressProxyMaskedUrl: redactProxyUrl(config.egressProxyUrl),
        egressProxySource: config.egressProxySource,
        egressProxyRequired: config.egressProxyRequired,
      });
    } catch (err) {
      return c.json(
        {
          error: err instanceof Error ? err.message : String(err),
          infisical: deps.infisicalSecrets.getStatus(),
        },
        502,
      );
    }
  });

  app.post("/api/settings/egress-proxy/test", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { proxyUrl?: unknown };
    const candidate =
      typeof body?.proxyUrl === "string" && body.proxyUrl.trim()
        ? body.proxyUrl.trim()
        : config.egressProxyUrl;
    if (!candidate) {
      return c.json(
        {
          ok: false,
          maskedUrl: null,
          latencyMs: 0,
          error: "Chưa có URL Egress Proxy để kiểm tra.",
        },
        400,
      );
    }
    const result = await probeEgressProxy(candidate);
    return c.json(result, result.ok ? 200 : 502);
  });

  app.put("/api/settings", async (c) => {
    const body = UpdateSettingsSchema.safeParse(await c.req.json());
    if (!body.success) {
      return c.json({ error: body.error.flatten() }, 400);
    }

    const d = body.data;
    const toSave: Record<string, unknown> = {};
    if (d.defaultThinkingLevel !== undefined) {
      const normalizedThinking = d.defaultThinkingLevel?.trim() || null;
      config.defaultThinkingLevel = normalizedThinking;
      toSave.defaultThinkingLevel = normalizedThinking;
    }
    if (d.systemPrompt !== undefined) {
      config.systemPrompt = d.systemPrompt;
      toSave.systemPrompt = d.systemPrompt;
    }
    if (d.maxConcurrentAgents !== undefined || d.providerConcurrencyLimits !== undefined) {
      const nextLimits = {
        ...config.providerConcurrencyLimits,
        ...(d.maxConcurrentAgents !== undefined ? { codex: d.maxConcurrentAgents } : {}),
        ...(d.providerConcurrencyLimits?.codex !== undefined
          ? { codex: d.providerConcurrencyLimits.codex }
          : {}),
        ...(d.providerConcurrencyLimits?.["codex-openai"] !== undefined
          ? { "codex-openai": d.providerConcurrencyLimits["codex-openai"] }
          : {}),
        ...(d.providerConcurrencyLimits?.["agy-acp"] !== undefined
          ? { "agy-acp": d.providerConcurrencyLimits["agy-acp"] }
          : {}),
        ...(d.providerConcurrencyLimits?.["claude-code"] !== undefined
          ? { "claude-code": d.providerConcurrencyLimits["claude-code"] }
          : {}),
      };
      config.providerConcurrencyLimits = nextLimits;
      config.maxConcurrentAgents = nextLimits.codex;
      registry.concurrency.setLimits(nextLimits);
      toSave.providerConcurrencyLimits = nextLimits;
      toSave.maxConcurrentAgents = nextLimits.codex;
    }
    if (d.openCodeServerUrl !== undefined) {
      config.openCodeServerUrl = d.openCodeServerUrl;
      toSave.openCodeServerUrl = d.openCodeServerUrl;
    }
    if (d.acpCommand !== undefined) {
      config.acpCommand = d.acpCommand;
      toSave.acpCommand = d.acpCommand;
    }
    if (d.acpArgs !== undefined) {
      config.acpArgs = d.acpArgs;
      toSave.acpArgs = d.acpArgs;
    }
    if (d.enabledModels !== undefined || d.enabledModelsByProvider !== undefined) {
      const nextByProvider: ResolvedProviderEnabledModels = {
        ...DEFAULT_PROVIDER_ENABLED_MODELS,
        ...(config.enabledModelsByProvider ?? {}),
        ...(config.enabledModelsByProvider?.codex === undefined && config.enabledModels !== undefined
          ? { codex: config.enabledModels }
          : {}),
      };

      if (d.enabledModels !== undefined) {
        const normalized =
          d.enabledModels === null
            ? null
            : [...new Set(d.enabledModels.map((m) => m.trim()).filter(Boolean))];
        if (normalized !== null && normalized.length === 0) {
          return c.json({ error: "Select at least one model or pass null to show all." }, 400);
        }
        nextByProvider.codex = normalized;
      }

      if (d.enabledModelsByProvider !== undefined) {
        const providerKeys: ConcurrencyProviderKey[] = [
          "codex",
          "codex-openai",
          "agy-acp",
          "claude-code",
        ];
        for (const key of providerKeys) {
          const val = d.enabledModelsByProvider[key];
          if (val === undefined) continue;
          const normalized =
            val === null ? null : [...new Set(val.map((m) => m.trim()).filter(Boolean))];
          if (normalized !== null && normalized.length === 0) {
            return c.json(
              { error: `Select at least one model for ${key} or pass null to show all.` },
              400,
            );
          }
          nextByProvider[key] = normalized;
        }
      }

      config.enabledModelsByProvider = nextByProvider;
      config.enabledModels = nextByProvider.codex;
      toSave.enabledModelsByProvider = nextByProvider;
      toSave.enabledModels = nextByProvider.codex;
    }

    if (d.providerOrder !== undefined) {
      if (d.providerOrder === null) {
        config.providerOrder = [...DEFAULT_PROVIDER_ORDER];
        toSave.providerOrder = null;
      } else {
        const normalized = normalizeProviderOrder(d.providerOrder);
        config.providerOrder = normalized;
        toSave.providerOrder = normalized;
      }
    }

    if (d.accountOrderByProvider !== undefined) {
      if (d.accountOrderByProvider === null) {
        const empty = normalizeProviderAccountOrder(null);
        config.accountOrderByProvider = empty;
        toSave.accountOrderByProvider = null;
      } else {
        const nextOrder: ResolvedProviderAccountOrder = normalizeProviderAccountOrder(
          config.accountOrderByProvider,
        );
        for (const key of DEFAULT_PROVIDER_ORDER) {
          const val = d.accountOrderByProvider[key];
          if (val === undefined) continue;
          nextOrder[key] = val === null ? [] : normalizeAccountIdList(val);
        }
        config.accountOrderByProvider = nextOrder;
        toSave.accountOrderByProvider = nextOrder;
      }
    }

    if (d.defaultThinkingByProvider !== undefined) {
      const providerKeys: ConcurrencyProviderKey[] = [
        "codex",
        "codex-openai",
        "agy-acp",
        "claude-code",
      ];
      const nextByProvider: ResolvedProviderDefaultThinkingByProvider = {
        ...DEFAULT_PROVIDER_DEFAULT_THINKING_BY_PROVIDER,
        ...(config.defaultThinkingByProvider ?? {}),
      };
      for (const key of providerKeys) {
        const val: Record<string, string> | undefined = d.defaultThinkingByProvider[key];
        if (val === undefined) continue;
        const cleaned: Record<string, string> = {};
        for (const [modelId, level] of Object.entries(val) as Array<[string, string]>) {
          const id = modelId.trim();
          const lvl = level.trim().toLowerCase();
          if (!id || !lvl) continue;
          cleaned[id] = lvl;
        }
        nextByProvider[key] = cleaned;
      }
      config.defaultThinkingByProvider = nextByProvider;
      toSave.defaultThinkingByProvider = nextByProvider;
    }

    if (d.nodeOverrides !== undefined) {
      config.nodeOverrides = d.nodeOverrides;
      toSave.nodeOverrides = d.nodeOverrides;
    }
    if (d.inlineCodeColor !== undefined) {
      config.inlineCodeColor = d.inlineCodeColor;
      toSave.inlineCodeColor = d.inlineCodeColor;
    }
    if (d.inlineCodeCustomColor !== undefined) {
      config.inlineCodeCustomColor = d.inlineCodeCustomColor;
      toSave.inlineCodeCustomColor = d.inlineCodeCustomColor;
    }
    if (d.egressProxyUrl !== undefined) {
      if (config.egressProxySource === "env") {
        return c.json(
          {
            error:
              "Egress Proxy URL đang được cố định qua biến môi trường STUDIO_EGRESS_PROXY_URL.",
          },
          400,
        );
      }
      const nextUrl = (d.egressProxyUrl ?? "").trim();
      if (!nextUrl) {
        config.egressProxyUrl = "";
        config.egressProxySource = "none";
        toSave.egressProxyUrl = "";
      } else {
        try {
          const parsed = parseEgressProxyUrl(nextUrl);
          config.egressProxyUrl = parsed.url;
          config.egressProxySource = "config";
          toSave.egressProxyUrl = parsed.url;
        } catch (err) {
          return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
        }
      }
    }
    if (d.egressProxyRequired !== undefined) {
      config.egressProxyRequired = d.egressProxyRequired;
      toSave.egressProxyRequired = d.egressProxyRequired;
    }

    const changed = { ...d.enabledModelsByProvider };
    if (d.enabledModels !== undefined && changed.codex === undefined) changed.codex = d.enabledModels;
    for (const key of ["agy-acp", "codex-openai", "codex", "claude-code"] as const) {
      const order = d.modelOrderByProvider?.[key];
      if (order !== undefined || changed[key] === null) {
        config.modelOrderByProvider ??= normalizeProviderAccountOrder();
        config.modelOrderByProvider[key] = prioritize((order ?? []).map(id => id.trim()));
      }
    }
    reconcileOrder(config, { ...d, enabledModelsByProvider: changed });
    refreshOrder();
    saveStoredConfig({ ...toSave, ...orderSettings(config) });
    return c.json({
      ok: true,
      modelOrderByProvider: config.modelOrderByProvider,
      authMode: config.authMode,
      defaultAdapter: config.defaultAdapter,
      defaultModel: config.defaultModel,
      defaultThinkingLevel: config.defaultThinkingLevel,
      defaultThinkingByProvider: config.defaultThinkingByProvider,
      providerOrder: config.providerOrder,
      accountOrderByProvider: config.accountOrderByProvider ?? DEFAULT_PROVIDER_ACCOUNT_ORDER,
      pinnedModelsByProvider: config.pinnedModelsByProvider ?? DEFAULT_PROVIDER_PINNED_MODELS,
      claudeCodeConfigured: deps.claudeCodeService?.isConfigured() ?? false,
      openAiCompatConfigured: deps.openAiCompatService?.isConfigured() ?? false,
      systemPrompt: config.systemPrompt,
      maxConcurrentAgents: config.maxConcurrentAgents,
      providerConcurrencyLimits: config.providerConcurrencyLimits,
      openCodeServerUrl: config.openCodeServerUrl,
      acpCommand: config.acpCommand,
      acpArgs: config.acpArgs,
      enabledModels: config.enabledModels,
      enabledModelsByProvider: config.enabledModelsByProvider,
      nodeOverrides: config.nodeOverrides,
      inlineCodeColor: config.inlineCodeColor,
      inlineCodeCustomColor: config.inlineCodeCustomColor,
      egressProxyConfigured: Boolean(config.egressProxyUrl),
      egressProxyMaskedUrl: redactProxyUrl(config.egressProxyUrl),
      egressProxySource: config.egressProxySource,
      egressProxyRequired: config.egressProxyRequired,
      infisical: deps.infisicalSecrets?.getStatus() ?? {
        configured: false,
        loadedCount: 0,
        loadedKeys: [],
        lastSyncedAt: null,
      },
    });
  });

  // ---- Extensions: Skills (.agents) & MCP Servers ----

  async function resolveOptionalProjectTarget(
    projectId?: string | null,
  ): Promise<SkillProjectTarget | undefined> {
    const pid = projectId?.trim();
    if (!pid) return undefined;
    const proj = repo.getProject(pid);
    if (!proj) return undefined;
    if (proj.nodeId) {
      const node = sfClient.isConfigured()
        ? await sfClient.getNode(proj.nodeId).catch(() => null)
        : null;
      return {
        kind: "remote",
        nodeId: proj.nodeId,
        projectPath: proj.path,
        nodeName: node?.name ?? proj.nodeId,
        projectId: proj.id,
      };
    }
    if (proj.path && fs.existsSync(proj.path)) {
      return { kind: "local", workDir: proj.path, projectId: proj.id };
    }
    return undefined;
  }

  app.get("/api/extensions", async (c) => {
    const forceRefresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const rawProjectId = c.req.query("projectId")?.trim();
    const rawNodeId = c.req.query("nodeId")?.trim();
    const target = await resolveOptionalProjectTarget(rawProjectId);
    const stored = loadStoredConfig();

    const mcpScope: McpScope = target ? "project" : rawNodeId ? "node" : "global";
    const mcpNodeId = target?.kind === "remote" ? target.nodeId : rawNodeId;
    const mcpProjectId = target?.projectId;

    const [discovered, resolvedMcp] = await Promise.all([
      discoverExtensions(target, stored, {
        sfClient,
        forceRefresh,
      }),
      resolveScopedMcpServers({
        scope: mcpScope,
        nodeId: mcpNodeId,
        projectId: mcpProjectId,
        projectTarget: target,
        stored,
        sfClient,
        forceRefresh,
      }),
    ]);

    return c.json({
      globalSkillsDir: getGlobalSkillsDir(),
      projectSkillsDir: discovered.projectSkillsDir,
      projectSkillsError: discovered.projectSkillsError,
      skills: discovered.skills,
      globalRulesDir: getGlobalRulesDir(),
      projectRulesDir: discovered.projectRulesDir,
      projectRulesError: discovered.projectRulesError,
      rules: discovered.rules,
      mcpServers: resolvedMcp.effectiveServers,
      mcpRawJson: resolvedMcp.rawJson,
      mcpSecrets: resolvedMcp.secrets,
      mcpInheritedSecretKeys: resolvedMcp.inheritedSecretKeys,
      projectMcpFiles: resolvedMcp.projectMcpFiles,
      projectMcpError: resolvedMcp.projectMcpError,
      mcpScope: resolvedMcp.scope,
    });
  });

  app.get("/api/extensions/slash-commands", async (c) => {
    const forceRefresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const target = await resolveOptionalProjectTarget(c.req.query("projectId"));
    const nodeId = c.req.query("nodeId")?.trim() || undefined;
    const stored = loadStoredConfig();
    const result = await listSlashCommands(target, stored, {
      nodeId,
      sfClient,
      forceRefresh,
    });
    return c.json({
      commands: result.commands,
      projectSkillsError: result.projectSkillsError,
    });
  });

  app.put("/api/extensions/skills/:name", async (c) => {
    const skillName = decodeURIComponent(c.req.param("name")).trim();
    if (!skillName) return c.json({ error: "Missing skill name" }, 400);
    if (isBuiltinSkillName(skillName)) {
      return c.json(
        { error: `Built-in skill "${skillName}" is read-only and cannot be modified.` },
        403,
      );
    }

    const parsed = UpdateSkillPrefBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }

    const scope = parsed.data.scope ?? (parsed.data.projectId ? "project" : "global");
    if (scope === "project" && !parsed.data.projectId) {
      return c.json({ error: "projectId is required when scope is 'project'" }, 400);
    }

    const stored = loadStoredConfig();
    const prefKey = buildScopedPrefKey(scope, skillName, parsed.data.projectId);
    const prev = findScopedPrefByKey(stored.skillPrefs, prefKey, skillName) ?? {
      enabled: true,
      loadMode: "on-demand" as const,
      showInSlash: true,
    };
    const nextPref = {
      enabled: parsed.data.enabled ?? prev.enabled,
      loadMode: "on-demand" as const,
      showInSlash: parsed.data.showInSlash ?? prev.showInSlash ?? true,
    };
    const nextPrefs = upsertScopedPref(stored.skillPrefs, prefKey, nextPref);
    saveStoredConfig({ skillPrefs: nextPrefs });
    return c.json({ ok: true, name: skillName, key: prefKey, preference: nextPref });
  });

  app.put("/api/extensions/rules/:name", async (c) => {
    const ruleName = decodeURIComponent(c.req.param("name")).trim();
    if (!ruleName) return c.json({ error: "Missing rule name" }, 400);

    const parsed = UpdateRulePrefBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }

    const scope = parsed.data.scope ?? (parsed.data.projectId ? "project" : "global");
    if (scope === "project" && !parsed.data.projectId) {
      return c.json({ error: "projectId is required when scope is 'project'" }, 400);
    }

    const stored = loadStoredConfig();
    const prefKey = buildScopedPrefKey(scope, ruleName, parsed.data.projectId);
    const prev = findScopedPrefByKey(stored.rulePrefs, prefKey, ruleName);
    const nextPref: RulePreference = {
      enabled: parsed.data.enabled ?? prev?.enabled ?? true,
    };
    const nextLoadMode = parsed.data.loadMode ?? prev?.loadMode;
    if (nextLoadMode) {
      nextPref.loadMode = nextLoadMode;
    }
    const nextPrefs = upsertScopedPref(stored.rulePrefs, prefKey, nextPref);
    saveStoredConfig({ rulePrefs: nextPrefs });
    return c.json({ ok: true, name: ruleName, key: prefKey, preference: nextPref });
  });

  // ---- Global Skills & Rules CRUD (~/.agents/skills, ~/.agents/rules) ----

  app.get("/api/extensions/global/skills/:name", (c) => {
    const skillName = decodeURIComponent(c.req.param("name")).trim();
    if (!skillName) return c.json({ error: "Missing skill name" }, 400);
    try {
      const detail = readGlobalSkillDetail(skillName, loadStoredConfig());
      if (!detail) return c.json({ error: `Global skill not found: ${skillName}` }, 404);
      return c.json({ skill: detail });
    } catch (err) {
      if (err instanceof ExtensionCrudError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post("/api/extensions/global/skills", async (c) => {
    const parsed = UpsertGlobalSkillBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    try {
      const result = upsertGlobalSkill(parsed.data);
      const stored = loadStoredConfig();
      if (result.renamedFrom) {
        const nextPrefs = renameScopedPref(
          stored.skillPrefs,
          "global",
          result.renamedFrom,
          result.name,
        );
        saveStoredConfig({ skillPrefs: nextPrefs });
      }
      return c.json({ ok: true, name: result.name, filePath: result.filePath });
    } catch (err) {
      if (err instanceof ExtensionCrudError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.delete("/api/extensions/global/skills/:name", (c) => {
    const skillName = decodeURIComponent(c.req.param("name")).trim();
    if (!skillName) return c.json({ error: "Missing skill name" }, 400);
    try {
      const { deletedName } = deleteGlobalSkill(skillName);
      const stored = loadStoredConfig();
      const nextPrefs = deleteScopedPref(stored.skillPrefs, "global", deletedName);
      saveStoredConfig({ skillPrefs: nextPrefs });
      return c.json({ ok: true, name: deletedName });
    } catch (err) {
      if (err instanceof ExtensionCrudError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.get("/api/extensions/global/rules/:name", (c) => {
    const ruleName = decodeURIComponent(c.req.param("name")).trim();
    if (!ruleName) return c.json({ error: "Missing rule name" }, 400);
    try {
      const detail = readGlobalRuleDetail(ruleName, loadStoredConfig());
      if (!detail) return c.json({ error: `Global rule not found: ${ruleName}` }, 404);
      return c.json({ rule: detail });
    } catch (err) {
      if (err instanceof ExtensionCrudError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post("/api/extensions/global/rules", async (c) => {
    const parsed = UpsertGlobalRuleBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    try {
      const result = upsertGlobalRule(parsed.data);
      const stored = loadStoredConfig();
      let nextPrefs = stored.rulePrefs;
      if (result.renamedFrom) {
        nextPrefs = renameScopedPref(nextPrefs, "global", result.renamedFrom, result.name);
      }
      const prefKey = buildScopedPrefKey("global", result.name);
      const prev = findScopedPrefByKey(nextPrefs, prefKey, result.name);
      nextPrefs = upsertScopedPref(nextPrefs, prefKey, {
        enabled: prev?.enabled ?? true,
        loadMode: parsed.data.loadMode,
      });
      saveStoredConfig({ rulePrefs: nextPrefs });
      return c.json({ ok: true, name: result.name, filePath: result.filePath });
    } catch (err) {
      if (err instanceof ExtensionCrudError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.delete("/api/extensions/global/rules/:name", (c) => {
    const ruleName = decodeURIComponent(c.req.param("name")).trim();
    if (!ruleName) return c.json({ error: "Missing rule name" }, 400);
    try {
      const { deletedName } = deleteGlobalRule(ruleName);
      const stored = loadStoredConfig();
      const nextPrefs = deleteScopedPref(stored.rulePrefs, "global", deletedName);
      saveStoredConfig({ rulePrefs: nextPrefs });
      return c.json({ ok: true, name: deletedName });
    } catch (err) {
      if (err instanceof ExtensionCrudError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  async function resolveMcpRouteContext(
    scope: McpScope,
    nodeId?: string,
    projectId?: string,
  ): Promise<{
    scope: McpScope;
    scopeId?: string;
    nodeId?: string;
    projectId?: string;
    projectTarget?: SkillProjectTarget;
    localWorkDir?: string;
  }> {
    if (scope === "project") {
      const pid = projectId?.trim();
      if (!pid) throw new ExtensionCrudError("projectId is required for project MCP scope", 400);
      const proj = repo.getProject(pid);
      if (!proj) throw new ExtensionCrudError(`Project not found: ${pid}`, 404);
      const projectTarget = await resolveOptionalProjectTarget(pid);
      return {
        scope: "project",
        scopeId: proj.id,
        projectId: proj.id,
        nodeId: proj.nodeId ?? (nodeId?.trim() || undefined),
        projectTarget,
        localWorkDir: !proj.nodeId ? proj.path : undefined,
      };
    }
    if (scope === "node") {
      const nid = nodeId?.trim();
      if (!nid) throw new ExtensionCrudError("nodeId is required for node MCP scope", 400);
      return { scope: "node", scopeId: nid, nodeId: nid };
    }
    return { scope: "global" };
  }

  function removeCaseInsensitiveEntry<T>(
    map: Record<string, T> | undefined,
    key: string,
  ): { next: Record<string, T>; removedKey?: string; removedValue?: T } {
    const lower = key.toLowerCase();
    const next: Record<string, T> = {};
    let removedKey: string | undefined;
    let removedValue: T | undefined;
    for (const [k, v] of Object.entries(map ?? {})) {
      if (k.toLowerCase() === lower && removedKey === undefined) {
        removedKey = k;
        removedValue = v;
        continue;
      }
      next[k] = v;
    }
    return { next, removedKey, removedValue };
  }

  function toPublicSecretEntries(
    bucket: Record<string, string> | undefined,
    scope: McpScope,
  ): PublicMcpSecretEntry[] {
    return Object.entries(bucket ?? {})
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => ({
        key,
        value: value.length > 0 ? KEEP_SECRET_PLACEHOLDER : "",
        masked: value.length > 0,
        scope,
      }));
  }

  app.post("/api/extensions/mcp", async (c) => {
    const parsed = UpsertMcpServerBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }

    const d = parsed.data;
    if (isBuiltinMcpName(d.name)) {
      return c.json(
        { error: `Built-in MCP server "${d.name}" is read-only and cannot be edited or overridden.` },
        403,
      );
    }
    if (RESERVED_MCP_NAMES.has(d.name.toLowerCase())) {
      return c.json(
        { error: `Name "${d.name}" is reserved for built-in Token Studio tools.` },
        400,
      );
    }

    let ctx: Awaited<ReturnType<typeof resolveMcpRouteContext>>;
    try {
      ctx = await resolveMcpRouteContext(d.scope, d.nodeId, d.projectId);
    } catch (err) {
      if (err instanceof ExtensionCrudError) return c.json({ error: err.message }, err.status);
      throw err;
    }

    const stored = loadStoredConfig();
    const currentBucket = getScopeMcpServersBucket(stored, ctx.scope, ctx.scopeId);
    const lookupName = d.originalName ?? d.name;
    const existing =
      currentBucket[lookupName] ??
      Object.values(currentBucket).find((s) => s.name.toLowerCase() === lookupName.toLowerCase());

    const nextBucketBase =
      d.originalName && d.originalName.toLowerCase() !== d.name.toLowerCase()
        ? removeCaseInsensitiveEntry(currentBucket, d.originalName).next
        : removeCaseInsensitiveEntry(currentBucket, d.name).next;

    const nextArgs =
      d.transport === "stdio" ? (d.args ?? []).filter((a) => a.length > 0) : undefined;
    const nextCwd = d.transport === "stdio" && d.cwd ? d.cwd : undefined;
    const endpointChanged =
      !existing ||
      existing.transport !== d.transport ||
      existing.command !== (d.transport === "stdio" ? d.command : undefined) ||
      JSON.stringify(existing.args ?? []) !== JSON.stringify(nextArgs ?? []) ||
      existing.cwd !== nextCwd ||
      existing.url !== (d.transport === "http" ? d.url : undefined);

    const nextAlias = d.alias && d.alias.trim() ? d.alias.trim() : undefined;
    const nextDescription =
      d.description && d.description.trim() ? d.description.trim() : undefined;
    const nextInstructions =
      d.instructions && d.instructions.trim() ? d.instructions.trim() : undefined;

    const nextServer: McpServerConfig = {
      name: d.name,
      transport: d.transport,
      enabled: d.enabled,
      loadMode: d.loadMode,
      ...(d.runOn ? { runOn: d.runOn } : {}),
      ...(nextAlias ? { alias: nextAlias } : {}),
      ...(nextDescription ? { description: nextDescription } : {}),
      ...(nextInstructions ? { instructions: nextInstructions } : {}),
      command: d.transport === "stdio" ? d.command : undefined,
      args: nextArgs && nextArgs.length > 0 ? nextArgs : undefined,
      env: d.transport === "stdio" ? mergeMcpEnvEntries(d.envEntries, existing?.env) : undefined,
      cwd: nextCwd,
      url: d.transport === "http" ? d.url : undefined,
      headers:
        d.transport === "http" ? mergeMcpHeaderEntries(d.headerEntries, existing?.headers) : undefined,
      bearerTokenEnvVar:
        d.transport === "http" && d.bearerTokenEnvVar ? d.bearerTokenEnvVar : undefined,
      cachedTools: endpointChanged ? undefined : existing?.cachedTools,
      lastTestedAt: endpointChanged ? undefined : existing?.lastTestedAt,
      lastTestError: endpointChanged ? undefined : existing?.lastTestError,
    };

    const nextBucket = { ...nextBucketBase, [d.name]: nextServer };
    const patch: Partial<StoredConfig> = setScopeMcpServersBucket(
      stored,
      ctx.scope,
      ctx.scopeId,
      nextBucket,
    );

    if (endpointChanged || (d.originalName && d.originalName.toLowerCase() !== d.name.toLowerCase())) {
      const nextCache = { ...(stored.mcpTestCache ?? {}) };
      if (d.originalName) {
        delete nextCache[buildMcpPrefKey(ctx.scope, d.originalName, ctx.scopeId)];
      }
      if (endpointChanged) {
        delete nextCache[buildMcpPrefKey(ctx.scope, d.name, ctx.scopeId)];
      }
      patch.mcpTestCache = nextCache;
    }

    const saved = saveStoredConfig(patch);
    const resolved = await resolveScopedMcpServers({
      scope: ctx.scope,
      nodeId: ctx.nodeId,
      projectId: ctx.projectId,
      projectTarget: ctx.projectTarget,
      stored: saved,
      sfClient,
    });
    const publicSrv = resolved.effectiveServers.find(
      (s) => s.name.toLowerCase() === d.name.toLowerCase(),
    );
    return c.json({ ok: true, server: publicSrv });
  });

  app.put("/api/extensions/mcp/raw", async (c) => {
    const parsed = SaveRawMcpConfigBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }

    const d = parsed.data;
    try {
      const ctx = await resolveMcpRouteContext(d.scope, d.nodeId, d.projectId);
      const stored = loadStoredConfig();
      const existingBucket = getScopeMcpServersBucket(stored, ctx.scope, ctx.scopeId);
      const nextBucket = parseRawMcpConfigJson(d.rawJson, existingBucket);
      const saved = saveStoredConfig(
        setScopeMcpServersBucket(stored, ctx.scope, ctx.scopeId, nextBucket),
      );
      const resolved = await resolveScopedMcpServers({
        scope: ctx.scope,
        nodeId: ctx.nodeId,
        projectId: ctx.projectId,
        projectTarget: ctx.projectTarget,
        stored: saved,
        sfClient,
      });
      return c.json({
        ok: true,
        rawJson: resolved.rawJson,
        servers: resolved.effectiveServers,
      });
    } catch (err) {
      if (err instanceof ExtensionCrudError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.put("/api/extensions/mcp/:name/pref", async (c) => {
    const name = decodeURIComponent(c.req.param("name")).trim();
    if (!name) return c.json({ error: "Missing MCP server name" }, 400);
    const isBuiltin = isBuiltinMcpName(name);
    if (!isBuiltin && RESERVED_MCP_NAMES.has(name.toLowerCase())) {
      return c.json({ error: `Built-in MCP server "${name}" is read-only.` }, 403);
    }

    const parsed = UpdateMcpPrefBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    const d = parsed.data;
    if (isBuiltin && d.scope !== "global") {
      return c.json(
        { error: `Built-in MCP server "${name}" preferences can only be configured at global scope.` },
        403,
      );
    }

    try {
      const ctx = await resolveMcpRouteContext(d.scope, d.nodeId, d.projectId);
      const stored = loadStoredConfig();
      const prefKey = buildMcpPrefKey(ctx.scope, name, ctx.scopeId);

      if (d.reset) {
        const cleaned = removeCaseInsensitiveEntry(stored.mcpPrefs, prefKey).next;
        saveStoredConfig({ mcpPrefs: cleaned });
        return c.json({ ok: true });
      }

      const prev = findScopedPrefByKey(stored.mcpPrefs, prefKey);
      const nextPref: McpPrefOverride = {
        ...(prev ?? {}),
      };
      if (d.enabled !== undefined) nextPref.enabled = d.enabled;
      if (d.loadMode !== undefined) nextPref.loadMode = d.loadMode;
      if (d.alias !== undefined) {
        nextPref.alias = d.alias === null ? "" : d.alias.trim();
      }
      if (d.approveCommandHash !== undefined && !isBuiltin) {
        nextPref.approvedCommandHash = d.approveCommandHash;
      }

      const nextPrefs = upsertScopedPref(stored.mcpPrefs, prefKey, nextPref);
      saveStoredConfig({ mcpPrefs: nextPrefs });
      return c.json({ ok: true, preference: nextPref });
    } catch (err) {
      if (err instanceof ExtensionCrudError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.put("/api/extensions/mcp/secrets", async (c) => {
    const parsed = ReplaceMcpSecretsBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    const d = parsed.data;
    try {
      const ctx = await resolveMcpRouteContext(d.scope, d.nodeId, d.projectId);
      const stored = loadStoredConfig();
      const secretScopeKey = buildMcpSecretScopeKey(ctx.scope, ctx.scopeId);
      const existing = stored.mcpSecrets?.[secretScopeKey] ?? {};

      const nextBucket: Record<string, string> = {};
      for (const entry of d.entries) {
        const k = entry.key.trim();
        if (!k) continue;
        if (entry.value === KEEP_SECRET_PLACEHOLDER && k in existing) {
          nextBucket[k] = existing[k]!;
        } else {
          nextBucket[k] = entry.value;
        }
      }

      const nextAll = { ...(stored.mcpSecrets ?? {}) };
      if (Object.keys(nextBucket).length === 0) {
        delete nextAll[secretScopeKey];
      } else {
        nextAll[secretScopeKey] = nextBucket;
      }
      saveStoredConfig({ mcpSecrets: nextAll });
      return c.json({ ok: true, secrets: toPublicSecretEntries(nextBucket, ctx.scope) });
    } catch (err) {
      if (err instanceof ExtensionCrudError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post("/api/extensions/mcp/secrets", async (c) => {
    const parsed = UpsertMcpSecretBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    const d = parsed.data;
    try {
      const ctx = await resolveMcpRouteContext(d.scope, d.nodeId, d.projectId);
      const stored = loadStoredConfig();
      const secretScopeKey = buildMcpSecretScopeKey(ctx.scope, ctx.scopeId);
      const existing = { ...(stored.mcpSecrets?.[secretScopeKey] ?? {}) };
      if (d.value === "") {
        delete existing[d.key];
      } else if (d.value !== KEEP_SECRET_PLACEHOLDER || !(d.key in existing)) {
        existing[d.key] = d.value;
      }
      const nextAll = { ...(stored.mcpSecrets ?? {}) };
      if (Object.keys(existing).length === 0) {
        delete nextAll[secretScopeKey];
      } else {
        nextAll[secretScopeKey] = existing;
      }
      saveStoredConfig({ mcpSecrets: nextAll });
      return c.json({ ok: true, secrets: toPublicSecretEntries(existing, ctx.scope) });
    } catch (err) {
      if (err instanceof ExtensionCrudError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.delete("/api/extensions/mcp/:name", async (c) => {
    const name = decodeURIComponent(c.req.param("name")).trim();
    if (isBuiltinMcpName(name) || RESERVED_MCP_NAMES.has(name.toLowerCase())) {
      return c.json({ error: `Built-in MCP server "${name}" cannot be deleted.` }, 403);
    }
    const scopeRes = McpScopeSchema.safeParse(c.req.query("scope") || "global");
    if (!scopeRes.success) {
      return c.json({ error: "Invalid MCP scope" }, 400);
    }

    try {
      const ctx = await resolveMcpRouteContext(
        scopeRes.data,
        c.req.query("nodeId") || undefined,
        c.req.query("projectId") || undefined,
      );
      const stored = loadStoredConfig();
      const currentBucket = getScopeMcpServersBucket(stored, ctx.scope, ctx.scopeId);
      const { next, removedKey } = removeCaseInsensitiveEntry(currentBucket, name);
      if (!removedKey) {
        return c.json({ error: `MCP server not found: ${name}` }, 404);
      }

      const patch: Partial<StoredConfig> = setScopeMcpServersBucket(
        stored,
        ctx.scope,
        ctx.scopeId,
        next,
      );
      const cacheKey = buildMcpPrefKey(ctx.scope, removedKey, ctx.scopeId);
      const nextCache = removeCaseInsensitiveEntry(stored.mcpTestCache, cacheKey).next;
      patch.mcpTestCache = nextCache;
      saveStoredConfig(patch);
      return c.json({ ok: true });
    } catch (err) {
      if (err instanceof ExtensionCrudError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });

  app.post("/api/extensions/mcp/:name/test", async (c) => {
    const name = decodeURIComponent(c.req.param("name")).trim();
    if (isBuiltinMcpName(name) || RESERVED_MCP_NAMES.has(name.toLowerCase())) {
      return c.json({ error: `Built-in MCP server "${name}" is managed by Hub and does not support manual connection testing.` }, 403);
    }
    let rawBody: unknown = {};
    try {
      const text = await c.req.text();
      if (text.trim()) rawBody = JSON.parse(text);
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const parsed = TestMcpServerBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    const d = parsed.data;

    try {
      const ctx = await resolveMcpRouteContext(d.scope, d.nodeId, d.projectId);
      const stored = loadStoredConfig();
      const resolved = await resolveScopedMcpServers({
        scope: ctx.scope,
        nodeId: ctx.nodeId,
        projectId: ctx.projectId,
        projectTarget: ctx.projectTarget,
        stored,
        sfClient,
        forceRefresh: true,
      });

      const pub = resolved.effectiveServers.find(
        (s) => s.name.toLowerCase() === name.toLowerCase(),
      );
      if (!pub) {
        return c.json({ error: `MCP server not found: ${name}` }, 404);
      }
      if (pub.needsApproval) {
        return c.json(
          { error: "MCP server from repository requires approval before testing or running." },
          403,
        );
      }

      const runtimeSrv = resolved.allRuntimeServers.find(
        (s) => s.name.toLowerCase() === name.toLowerCase(),
      );
      if (!runtimeSrv) {
        return c.json({ error: `MCP server runtime config unavailable: ${name}` }, 400);
      }

      const res = await deps.extMcpProxy.testServer(runtimeSrv, {
        workDir: ctx.localWorkDir,
      });

      const testedAt = Date.now();
      const cacheKey = buildMcpPrefKey(ctx.scope, pub.name, ctx.scopeId);
      const cacheEntry: McpTestCacheEntry = {
        cachedTools: res.ok ? res.tools : pub.cachedTools,
        lastTestedAt: testedAt,
        lastTestError: res.ok ? undefined : res.error,
      };
      const nextCache = upsertScopedPref(stored.mcpTestCache, cacheKey, cacheEntry);
      const patch: Partial<StoredConfig> = { mcpTestCache: nextCache };

      if (pub.editable) {
        const ownBucket = { ...getScopeMcpServersBucket(stored, ctx.scope, ctx.scopeId) };
        const ownKey = Object.keys(ownBucket).find(
          (k) => k.toLowerCase() === pub.name.toLowerCase(),
        );
        if (ownKey && ownBucket[ownKey]) {
          ownBucket[ownKey] = {
            ...ownBucket[ownKey]!,
            cachedTools: cacheEntry.cachedTools,
            lastTestedAt: cacheEntry.lastTestedAt,
            lastTestError: cacheEntry.lastTestError,
          };
          Object.assign(
            patch,
            setScopeMcpServersBucket(stored, ctx.scope, ctx.scopeId, ownBucket),
          );
        }
      }

      saveStoredConfig(patch);

      return c.json({
        ok: res.ok,
        tools: res.tools,
        error: res.error,
        durationMs: res.durationMs,
        server: {
          ...pub,
          cachedTools: cacheEntry.cachedTools ?? [],
          lastTestedAt: cacheEntry.lastTestedAt,
          lastTestError: cacheEntry.lastTestError,
        },
      });
    } catch (err) {
      if (err instanceof ExtensionCrudError) {
        return c.json({ error: err.message }, err.status);
      }
      throw err;
    }
  });
}
