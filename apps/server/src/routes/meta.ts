import fs from "node:fs";
import {
  isNightDiscountActive,
  TOKEN_PLAN_ENDPOINTS,
  UpdateRulePrefBodySchema,
  UpdateSettingsSchema,
  UpdateSkillPrefBodySchema,
  UpsertMcpServerBodySchema,
  type McpServerConfig,
  type RulePreference,
} from "@studio/protocol";
import type { Hono } from "hono";
import { loadStoredConfig, saveStoredConfig } from "../config.js";
import {
  discoverExtensions,
  getGlobalRulesDir,
  getGlobalSkillsDir,
  listSlashCommands,
  mergeMcpEnvEntries,
  testMcpServer,
  toPublicMcpServer,
  type SkillProjectTarget,
} from "../extensions/manager.js";
import type { ServerDeps } from "./deps.js";

export function registerMetaRoutes(app: Hono, deps: ServerDeps): void {
  const { config, repo, registry, modelCatalog, sessionManager, sfClient } = deps;

  app.get("/api/health", (c) => {
    return c.json({
      ok: true,
      apiKeyConfigured: Boolean(config.tokenPlanApiKey),
      apiKeySource: config.apiKeySource,
      authMode: config.authMode,
      defaultModel: config.defaultModel,
      nodeOverrides: config.nodeOverrides,
      inlineCodeColor: config.inlineCodeColor,
      inlineCodeCustomColor: config.inlineCodeCustomColor,
      region: TOKEN_PLAN_ENDPOINTS.region,
      nightDiscountActive: isNightDiscountActive(),
      concurrency: registry.semaphore.stats(),
      activeSessions: sessionManager.listActiveSummaries(),
    });
  });

  app.get("/api/adapters", async (c) => {
    const adapters = await registry.listStatus();
    return c.json({ adapters });
  });

  app.get("/api/models", async (c) => {
    const force = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const catalog = await modelCatalog.getModels(config.tokenPlanApiKey, { force });
    return c.json({
      region: TOKEN_PLAN_ENDPOINTS.region,
      endpoints: TOKEN_PLAN_ENDPOINTS,
      nightDiscountActive: isNightDiscountActive(),
      source: catalog.source,
      fetchedAt: catalog.fetchedAt,
      totalLiveCount: catalog.totalLiveCount,
      enabledModels: config.enabledModels,
      models: catalog.models,
      multimodalModels: catalog.multimodalModels,
      error: catalog.error,
    });
  });

  app.get("/api/settings", (c) => {
    return c.json({
      apiKeyConfigured: Boolean(config.tokenPlanApiKey),
      apiKeySource: config.apiKeySource,
      authMode: config.authMode,
      defaultModel: config.defaultModel,
      systemPrompt: config.systemPrompt,
      maxConcurrentAgents: config.maxConcurrentAgents,
      openCodeServerUrl: config.openCodeServerUrl,
      acpCommand: config.acpCommand,
      acpArgs: config.acpArgs,
      enabledModels: config.enabledModels,
      nodeOverrides: config.nodeOverrides,
      inlineCodeColor: config.inlineCodeColor,
      inlineCodeCustomColor: config.inlineCodeCustomColor,
    });
  });

  app.put("/api/settings", async (c) => {
    const body = UpdateSettingsSchema.safeParse(await c.req.json());
    if (!body.success) {
      return c.json({ error: body.error.flatten() }, 400);
    }

    const d = body.data;
    const toSave: Record<string, unknown> = {};
    if (d.defaultModel !== undefined) {
      config.defaultModel = d.defaultModel;
      toSave.defaultModel = d.defaultModel;
    }
    if (d.systemPrompt !== undefined) {
      config.systemPrompt = d.systemPrompt;
      toSave.systemPrompt = d.systemPrompt;
    }
    if (d.maxConcurrentAgents !== undefined) {
      config.maxConcurrentAgents = d.maxConcurrentAgents;
      registry.semaphore.setMax(d.maxConcurrentAgents);
      toSave.maxConcurrentAgents = d.maxConcurrentAgents;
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
    if (d.enabledModels !== undefined) {
      const normalized =
        d.enabledModels === null
          ? null
          : [...new Set(d.enabledModels.map((m) => m.trim()).filter(Boolean))];
      if (normalized !== null && normalized.length === 0) {
        return c.json({ error: "Select at least one model or pass null to show all." }, 400);
      }
      config.enabledModels = normalized;
      toSave.enabledModels = normalized;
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

    saveStoredConfig(toSave);
    return c.json({
      ok: true,
      apiKeyConfigured: Boolean(config.tokenPlanApiKey),
      apiKeySource: config.apiKeySource,
      authMode: config.authMode,
      defaultModel: config.defaultModel,
      systemPrompt: config.systemPrompt,
      maxConcurrentAgents: config.maxConcurrentAgents,
      openCodeServerUrl: config.openCodeServerUrl,
      acpCommand: config.acpCommand,
      acpArgs: config.acpArgs,
      enabledModels: config.enabledModels,
      nodeOverrides: config.nodeOverrides,
      inlineCodeColor: config.inlineCodeColor,
      inlineCodeCustomColor: config.inlineCodeCustomColor,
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
      };
    }
    if (proj.path && fs.existsSync(proj.path)) {
      return { kind: "local", workDir: proj.path };
    }
    return undefined;
  }

  app.get("/api/extensions", async (c) => {
    const forceRefresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const target = await resolveOptionalProjectTarget(c.req.query("projectId"));
    const stored = loadStoredConfig();
    const discovered = await discoverExtensions(target, stored, {
      sfClient,
      forceRefresh,
    });
    const mcpServers = Object.values(stored.mcpServers ?? {})
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(toPublicMcpServer);

    return c.json({
      globalSkillsDir: getGlobalSkillsDir(),
      projectSkillsDir: discovered.projectSkillsDir,
      projectSkillsError: discovered.projectSkillsError,
      skills: discovered.skills,
      globalRulesDir: getGlobalRulesDir(),
      projectRulesDir: discovered.projectRulesDir,
      projectRulesError: discovered.projectRulesError,
      rules: discovered.rules,
      mcpServers,
    });
  });

  app.get("/api/extensions/slash-commands", async (c) => {
    const forceRefresh = c.req.query("refresh") === "1" || c.req.query("refresh") === "true";
    const target = await resolveOptionalProjectTarget(c.req.query("projectId"));
    const stored = loadStoredConfig();
    const result = await listSlashCommands(target, stored, {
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

    const parsed = UpdateSkillPrefBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }

    const stored = loadStoredConfig();
    const nextPrefs = { ...(stored.skillPrefs ?? {}) };
    const prev = nextPrefs[skillName] ?? { enabled: true, loadMode: "on-demand" as const };
    nextPrefs[skillName] = {
      enabled: parsed.data.enabled ?? prev.enabled,
      loadMode: "on-demand",
    };
    saveStoredConfig({ skillPrefs: nextPrefs });
    return c.json({ ok: true, name: skillName, preference: nextPrefs[skillName] });
  });

  app.put("/api/extensions/rules/:name", async (c) => {
    const ruleName = decodeURIComponent(c.req.param("name")).trim();
    if (!ruleName) return c.json({ error: "Missing rule name" }, 400);

    const parsed = UpdateRulePrefBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }

    const stored = loadStoredConfig();
    const nextPrefs = { ...(stored.rulePrefs ?? {}) };
    const prev = nextPrefs[ruleName];
    const nextPref: RulePreference = {
      enabled: parsed.data.enabled ?? prev?.enabled ?? true,
    };
    const nextLoadMode = parsed.data.loadMode ?? prev?.loadMode;
    if (nextLoadMode) {
      nextPref.loadMode = nextLoadMode;
    }
    nextPrefs[ruleName] = nextPref;
    saveStoredConfig({ rulePrefs: nextPrefs });
    return c.json({ ok: true, name: ruleName, preference: nextPref });
  });

  app.post("/api/extensions/mcp", async (c) => {
    const parsed = UpsertMcpServerBodySchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }

    const d = parsed.data;
    if (d.name === "studio_tasks") {
      return c.json({ error: 'Name "studio_tasks" is reserved for built-in background tasks.' }, 400);
    }
    const stored = loadStoredConfig();
    const existing = stored.mcpServers?.[d.name];
    const nextServer: McpServerConfig = {
      name: d.name,
      transport: d.transport,
      enabled: d.enabled,
      loadMode: d.loadMode,
      command: d.transport === "stdio" ? d.command : undefined,
      args: d.transport === "stdio" ? (d.args ?? []).filter((a) => a.length > 0) : undefined,
      env: d.transport === "stdio" ? mergeMcpEnvEntries(d.envEntries, existing?.env) : undefined,
      url: d.transport === "http" ? d.url : undefined,
      bearerTokenEnvVar:
        d.transport === "http" && d.bearerTokenEnvVar ? d.bearerTokenEnvVar : undefined,
      cachedTools: existing?.cachedTools,
      lastTestedAt: existing?.lastTestedAt,
      lastTestError: existing?.lastTestError,
    };

    const nextServers = { ...(stored.mcpServers ?? {}), [d.name]: nextServer };
    saveStoredConfig({ mcpServers: nextServers });
    return c.json({ ok: true, server: toPublicMcpServer(nextServer) });
  });

  app.delete("/api/extensions/mcp/:name", (c) => {
    const name = decodeURIComponent(c.req.param("name")).trim();
    const stored = loadStoredConfig();
    const nextServers = { ...(stored.mcpServers ?? {}) };
    if (!(name in nextServers)) {
      return c.json({ error: `MCP server not found: ${name}` }, 404);
    }
    delete nextServers[name];
    saveStoredConfig({ mcpServers: nextServers });
    return c.json({ ok: true });
  });

  app.post("/api/extensions/mcp/:name/test", async (c) => {
    const name = decodeURIComponent(c.req.param("name")).trim();
    const stored = loadStoredConfig();
    const srv = stored.mcpServers?.[name];
    if (!srv) {
      return c.json({ error: `MCP server not found: ${name}` }, 404);
    }

    const res = await testMcpServer(srv);
    const updated: McpServerConfig = {
      ...srv,
      cachedTools: res.ok ? res.tools : srv.cachedTools,
      lastTestedAt: Date.now(),
      lastTestError: res.ok ? undefined : res.error,
    };
    saveStoredConfig({
      mcpServers: { ...(stored.mcpServers ?? {}), [name]: updated },
    });

    return c.json({
      ok: res.ok,
      tools: res.tools,
      error: res.error,
      durationMs: res.durationMs,
      server: toPublicMcpServer(updated),
    });
  });
}
