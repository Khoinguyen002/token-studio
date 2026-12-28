import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EFFORT_LEVEL_META,
  getModelContextWindow,
  normalizeEffort,
  resolveEffortSpec,
  toEffectiveEffortSpecFromModel,
  TOKEN_PLAN_ENDPOINTS,
  TOKEN_PLAN_MODELS,
  type AdapterStatus,
  type AgentEngine,
  type EffectiveEffortSpec,
  type McpServerRuntimeConfig,
  type OpenAiCompatProviderId,
  type PermissionMode,
  type RunTurnInput,
  type RunTurnResult,
  type StudioEvent,
} from "@studio/protocol";
import {
  assertEgressProxyReady,
  buildEgressProxyEnv,
  findBinary,
  formatPromptWithContext,
  getBinaryVersion,
  killProcessTree,
  LineBuffer,
  RingBuffer,
} from "./process-utils.js";

interface CodexEventPayload {
  type?: string;
  thread_id?: string;
  message?: string;
  error?: { message?: string };
  usage?: {
    input_tokens?: number;
    cached_input_tokens?: number;
    cache_write_input_tokens?: number;
    output_tokens?: number;
    reasoning_output_tokens?: number;
  };
  item?: {
    id?: string;
    type?: string;
    text?: string;
    message?: string;
    command?: string;
    aggregated_output?: string;
    exit_code?: number | null;
    status?: string;
    query?: string;
    action?: unknown;
    tool?: string;
    prompt?: string | null;
    receiver_thread_ids?: string[];
    agents_states?: Record<string, { status?: string; message?: string }>;
    changes?: unknown;
    server?: string;
    arguments?: unknown;
    result?: unknown;
    error?: unknown;
  };
}

function sanitizeMcpResultForLog(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const obj = value as Record<string, unknown>;
  if (!Array.isArray(obj.content)) return value;
  const nextContent = obj.content.map((block) => {
    if (!block || typeof block !== "object") return block;
    const rec = block as Record<string, unknown>;
    if (rec.type === "image" && typeof rec.data === "string") {
      const approxBytes = Math.floor((rec.data.length * 3) / 4);
      return { ...rec, data: `[image omitted: ${approxBytes} bytes]` };
    }
    return block;
  });
  return { ...obj, content: nextContent };
}

function getIsolatedCodexHome(): string {
  const cfgBase =
    process.env.STUDIO_CONFIG_DIR?.trim() || path.join(os.homedir(), ".config", "token-studio");
  return path.join(cfgBase, "codex-home");
}

function tomlKey(key: string): string {
  return /^[A-Za-z0-9_]+$/.test(key) ? key : JSON.stringify(key);
}

function stripBenignCodexStderr(raw: string): string {
  return raw
    .split(/\r?\n/)
    .filter((line) => !/^Reading additional input from stdin\.{0,3}$/i.test(line.trim()))
    .join("\n")
    .trim();
}

function ensureDirectorySafe(targetDir: string): string {
  const resolved = path.resolve(targetDir);
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink CODEX_HOME: ${resolved}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`CODEX_HOME exists and is not a directory: ${resolved}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    } else {
      throw err;
    }
  }
  return resolved;
}

function escapeTomlString(raw: string): string {
  return raw.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function ensureCodexHomeConfig(opts: {
  configDir: string;
  baseUrl: string;
  providerId?: OpenAiCompatProviderId;
  activeModel?: string;
  models?: RunTurnInput["openaiCompatConfig"] extends infer T
    ? T extends { models?: infer M }
      ? M
      : never
    : never;
  webSearch?: boolean;
  extraHeaders?: Record<string, string>;
}): string {
  const codexHome = ensureDirectorySafe(opts.configDir);

  type CatalogSourceModel = {
    id: string;
    label: string;
    contextWindow?: number;
    supportsVision: boolean;
    effortSpec: EffectiveEffortSpec;
    levelDescriptions?: Record<string, string>;
  };

  const fallbackProviderId: OpenAiCompatProviderId = opts.providerId ?? "alibaba";

  const sourceModels: CatalogSourceModel[] =
    opts.models && opts.models.length > 0
      ? opts.models.map((m) => {
          const levelDescriptions: Record<string, string> = {};
          for (const lvl of m.thinkingLevels ?? []) {
            const key = lvl.value.trim().toLowerCase();
            if (key) {
              levelDescriptions[key] = lvl.description || lvl.name || lvl.value;
            }
          }
          return {
            id: m.id,
            label: m.label || m.id,
            contextWindow: m.contextWindow,
            supportsVision: m.supportsVision !== false,
            effortSpec: toEffectiveEffortSpecFromModel(m, {
              engine: "codex",
              providerId: fallbackProviderId,
            }),
            levelDescriptions,
          };
        })
      : TOKEN_PLAN_MODELS.map((m) => ({
          id: m.id,
          label: m.label,
          contextWindow: m.contextWindow,
          supportsVision: m.capabilities.includes("vision"),
          effortSpec: resolveEffortSpec({
            modelId: m.id,
            engine: "codex",
            providerId: fallbackProviderId,
          }),
        }));

  if (opts.activeModel && !sourceModels.some((m) => m.id === opts.activeModel)) {
    sourceModels.push({
      id: opts.activeModel,
      label: opts.activeModel,
      contextWindow: getModelContextWindow(opts.activeModel),
      supportsVision: true,
      effortSpec: resolveEffortSpec({
        modelId: opts.activeModel,
        engine: "codex",
        providerId: fallbackProviderId,
      }),
    });
  }

  const catalogPath = path.join(codexHome, "model-catalog.local.json");
  const catalog = {
    models: sourceModels.map((m, idx) => {
      const contextWindow = m.contextWindow ?? getModelContextWindow(m.id);
      const supportedLevels = m.effortSpec.supported
        ? m.effortSpec.levels.map((effort) => ({
            effort,
            description: m.levelDescriptions?.[effort] ?? EFFORT_LEVEL_META[effort].description,
          }))
        : [];
      const effectivePercent = 90;
      return {
        slug: m.id,
        display_name: m.id,
        description: `OpenAI Compat model: ${m.label}`,
        ...(m.effortSpec.supported
          ? { default_reasoning_level: m.effortSpec.defaultLevel }
          : {}),
        supported_reasoning_levels: supportedLevels,
        context_window: contextWindow,
        effective_context_window_percent: effectivePercent,
        supports_parallel_tool_calls: true,
        supports_image_detail_original: false,
        input_modalities: m.supportsVision ? ["text", "image"] : ["text"],
        shell_type: "default",
        visibility: "list",
        supported_in_api: true,
        priority: idx + 1,
        base_instructions: "",
        support_verbosity: false,
        supports_reasoning_summaries: true,
        experimental_supported_tools: [],
        truncation_policy: { mode: "bytes", limit: 10000 },
      };
    }),
  };

  fs.writeFileSync(catalogPath, JSON.stringify(catalog, null, 2), { encoding: "utf8", mode: 0o600 });

  const configPath = path.join(codexHome, "config.toml");
  const escapedCatalog = escapeTomlString(catalogPath);
  const escapedBaseUrl = escapeTomlString(opts.baseUrl);
  const defaultModel = opts.activeModel || sourceModels[0]?.id || "qwen3.8-flash";
  const webSearchSetting = opts.webSearch === false ? "disabled" : "live";

  const providerLines = [
    `[model_providers.Token_Plan]`,
    `name = "Token_Plan"`,
    `base_url = "${escapedBaseUrl}"`,
    `env_key = "TOKEN_STUDIO_CODEX_KEY"`,
    `wire_api = "responses"`,
  ];
  if (opts.extraHeaders && Object.keys(opts.extraHeaders).length > 0) {
    const headerEntries = Object.entries(opts.extraHeaders)
      .filter(([k, v]) => /^[a-z0-9-]+$/i.test(k) && !/[\r\n\0]/.test(v))
      .map(([k, v]) => `"${escapeTomlString(k)}" = "${escapeTomlString(v)}"`);
    if (headerEntries.length > 0) {
      providerLines.push(`http_headers = { ${headerEntries.join(", ")} }`);
    }
  }

  const configToml = [
    `model_provider = "Token_Plan"`,
    `model = "${escapeTomlString(defaultModel)}"`,
    `web_search = "${webSearchSetting}"`,
    `model_catalog_json = "${escapedCatalog}"`,
    ``,
    ...providerLines,
    ``,
    `[agents]`,
    `max_threads = 2`,
    ``,
  ].join("\n");

  fs.writeFileSync(configPath, configToml, { encoding: "utf8", mode: 0o600 });
  return codexHome;
}

function mapSandboxMode(permissionMode: PermissionMode): {
  sandbox: "read-only" | "workspace-write" | "danger-full-access";
  bypass: boolean;
} {
  switch (permissionMode) {
    case "plan":
      return { sandbox: "read-only", bypass: false };
    case "default":
    case "acceptEdits":
    case "auto":
    case "dontAsk":
      return { sandbox: "workspace-write", bypass: false };
    case "bypassPermissions":
      return { sandbox: "danger-full-access", bypass: true };
  }
}

export interface CodexAdapterOptions {
  getEgressProxy?: () => { url: string; required: boolean };
}

export class CodexAdapter implements AgentEngine {
  readonly id = "codex" as const;
  readonly label = "Codex CLI (OpenAI Compat Responses API + OS Sandbox)";
  readonly description =
    "OpenAI Codex CLI routed to OpenAI-compatible Responses API gateways (Alibaba Token Plan, OpenRouter, OpenAI, Custom) with OS Sandbox and MCP support.";
  readonly protocol = "codex exec --json (NDJSON stdio)";
  readonly supportsResume = true;

  private readonly options: CodexAdapterOptions;

  constructor(options: CodexAdapterOptions = {}) {
    this.options = options;
  }

  async checkAvailability(): Promise<AdapterStatus> {
    const binaryPath = findBinary("codex");
    if (!binaryPath) {
      return {
        id: this.id,
        label: this.label,
        description: this.description,
        protocol: this.protocol,
        supportsResume: this.supportsResume,
        available: false,
        reason: "Binary `codex` not found in PATH",
        installHint: "npm install -g @openai/codex",
      };
    }

    const version = await getBinaryVersion(binaryPath);
    return {
      id: this.id,
      label: this.label,
      description: this.description,
      protocol: this.protocol,
      supportsResume: this.supportsResume,
      available: true,
      binaryPath,
      version,
    };
  }

  async runTurn(
    input: RunTurnInput,
    emit: (event: StudioEvent) => void,
    signal: AbortSignal,
  ): Promise<RunTurnResult> {
    if (signal.aborted) {
      return { externalSessionId: input.externalSessionId, aborted: true };
    }
    const binaryPath = findBinary("codex");
    if (!binaryPath) {
      throw new Error("Codex CLI (`codex`) is not installed.");
    }
    const compatCfg = input.openaiCompatConfig;
    const directApiKey = compatCfg?.apiKey?.trim() || input.apiKey?.trim() || "";
    if (!input.proxyConfig && !directApiKey) {
      throw new Error(
        "Missing OpenAI Compat API Key. Configure a profile in Settings → Providers.",
      );
    }

    const proxyCfg = this.options.getEgressProxy?.();
    if (proxyCfg) {
      await assertEgressProxyReady({
        proxyUrl: proxyCfg.url,
        required: proxyCfg.required,
      });
    }

    if (signal.aborted) {
      return { externalSessionId: input.externalSessionId, aborted: true };
    }

    const baseUrl = input.proxyConfig
      ? input.proxyConfig.openaiBaseUrl
      : compatCfg?.baseUrl?.trim() || TOKEN_PLAN_ENDPOINTS.openaiBaseUrl;
    const codexHome = ensureCodexHomeConfig({
      configDir: compatCfg?.configDir?.trim() || getIsolatedCodexHome(),
      baseUrl,
      providerId: compatCfg?.providerId,
      activeModel: input.model,
      models: compatCfg?.models,
      webSearch: compatCfg?.webSearch,
      extraHeaders: input.proxyConfig ? undefined : compatCfg?.extraHeaders,
    });
    // Attach image uploads natively via `codex exec -i <path>` so the model
    // actually sees the pixels instead of a text path placeholder it cannot
    // open (codex exec has no Read/file tool). Only for vision-capable models;
    // unknown models are assumed vision-capable, matching the catalog override
    // in ensureCodexHomeConfig.
    const compatModel = compatCfg?.models?.find((m) => m.id === input.model);
    const catalogModel = TOKEN_PLAN_MODELS.find((m) => m.id === input.model);
    const modelSupportsVision = compatModel
      ? compatModel.supportsVision !== false
      : catalogModel
        ? catalogModel.capabilities.includes("vision")
        : true;
    const activeProviderId: OpenAiCompatProviderId = compatCfg?.providerId ?? "alibaba";
    const activeEffortSpec = compatModel
      ? toEffectiveEffortSpecFromModel(compatModel, {
          engine: "codex",
          providerId: activeProviderId,
        })
      : resolveEffortSpec({
          modelId: input.model,
          engine: "codex",
          providerId: activeProviderId,
        });
    const imageAttachments = modelSupportsVision
      ? (input.attachedContext ?? []).filter(
          (ctx) => ctx.kind === "upload" && ctx.mimeType?.startsWith("image/"),
        )
      : [];
    const promptText = formatPromptWithContext(input.prompt, input.attachedContext, {
      nativeImages: imageAttachments.length > 0,
      remoteNode: Boolean(input.nodeMcp),
    });
    // Node sessions work on the remote machine via studio_node MCP; keep the
    // VPS-side Codex process read-only so native tools never write/bypass on VPS.
    const { sandbox, bypass } = input.nodeMcp || input.hqMcp
      ? { sandbox: "read-only" as const, bypass: false }
      : mapSandboxMode(input.permissionMode);

    const escapedBaseUrl = escapeTomlString(baseUrl);

    const args: string[] = input.externalSessionId ? ["exec", "resume"] : ["exec"];
    args.push("--json", "--skip-git-repo-check", "-m", input.model);
    args.push("-c", `model_providers.Token_Plan.base_url="${escapedBaseUrl}"`);
    const rawEffort = input.thinkingLevel?.trim().toLowerCase();
    const effort =
      activeEffortSpec.supported && rawEffort
        ? normalizeEffort(rawEffort, activeEffortSpec, {
            modelId: input.model,
            engine: "codex",
            providerId: activeProviderId,
          })
        : undefined;
    if (effort && /^[a-z]+$/.test(effort)) {
      args.push("-c", `model_reasoning_effort="${effort}"`);
    }
    args.push("-c", `sandbox_mode="${sandbox}"`);
    args.push("-c", `approval_policy="never"`);
    if (input.extMcp && input.extMcp.servers.length > 0) {
      const extEnvVar = input.extMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
      for (const srv of input.extMcp.servers) {
        if (
          srv.name === "studio_tasks" ||
          srv.name === "studio_node" ||
          srv.name === "studio_conversations" ||
          srv.name === "studio_subagent" ||
          srv.name === "studio_todo" ||
          srv.name === "studio_widgets" ||
          srv.name === "studio_skills" ||
          srv.name === "studio_hq"
        ) {
          continue;
        }
        const escapedExtUrl = srv.url.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        const toolsClause =
          srv.approveTools && srv.approveTools.length > 0
            ? `,tools={${srv.approveTools.map((t) => `${tomlKey(t)}={approval_mode="approve"}`).join(",")}}`
            : "";
        args.push(
          "-c",
          `mcp_servers.${tomlKey(srv.name)}={url="${escapedExtUrl}",bearer_token_env_var="${extEnvVar}"${toolsClause}}`,
        );
      }
    }
    if (input.taskMcp) {
      const escapedMcpUrl = input.taskMcp.url.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const envVar = input.taskMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
      args.push(
        "-c",
        `mcp_servers.studio_tasks={url="${escapedMcpUrl}",bearer_token_env_var="${envVar}",tools={run_background_command={approval_mode="approve"},manage_task={approval_mode="approve"},schedule={approval_mode="approve"},conversation_search={approval_mode="approve"},conversation_read_turn={approval_mode="approve"}}}`,
      );
    }
    if (input.conversationsMcp) {
      const escapedConvUrl = input.conversationsMcp.url.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const convEnvVar = input.conversationsMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
      args.push(
        "-c",
        `mcp_servers.studio_conversations={url="${escapedConvUrl}",bearer_token_env_var="${convEnvVar}",tools={search_conversations={approval_mode="approve"},get_conversation={approval_mode="approve"},read_conversation_turn={approval_mode="approve"}}}`,
      );
    }
    if (input.subagentMcp) {
      const escapedSubUrl = input.subagentMcp.url.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const subEnvVar = input.subagentMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
      args.push(
        "-c",
        `mcp_servers.studio_subagent={url="${escapedSubUrl}",bearer_token_env_var="${subEnvVar}",tools={list_subagent_models={approval_mode="approve"},spawn_subagent={approval_mode="approve"},send_to_subagent={approval_mode="approve"},list_subagents={approval_mode="approve"},read_subagent={approval_mode="approve"},wait_subagent={approval_mode="approve"},stop_subagent={approval_mode="approve"},close_subagent={approval_mode="approve"},message_parent={approval_mode="approve"}}}`,
      );
    }
    if (input.todoMcp) {
      const escapedTodoUrl = input.todoMcp.url.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const todoEnvVar = input.todoMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
      args.push(
        "-c",
        `mcp_servers.studio_todo={url="${escapedTodoUrl}",bearer_token_env_var="${todoEnvVar}",tools={todo_list={approval_mode="approve"},todo_write={approval_mode="approve"}}}`,
      );
    }
    if (input.widgetMcp) {
      const escapedWidgetUrl = input.widgetMcp.url.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const widgetEnvVar = input.widgetMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
      args.push(
        "-c",
        `mcp_servers.studio_widgets={url="${escapedWidgetUrl}",bearer_token_env_var="${widgetEnvVar}",tools={suggest_next_steps={approval_mode="approve"}}}`,
      );
    }
    if (input.skillsMcp) {
      const escapedSkillsUrl = input.skillsMcp.url.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const skillsEnvVar = input.skillsMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
      args.push(
        "-c",
        `mcp_servers.studio_skills={url="${escapedSkillsUrl}",bearer_token_env_var="${skillsEnvVar}",tools={skill_list={approval_mode="approve"},skill_read={approval_mode="approve"},skill_read_file={approval_mode="approve"}}}`,
      );
    }
    if (input.nodeMcp) {
      const escapedNodeMcpUrl = input.nodeMcp.url.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const nodeEnvVar = input.nodeMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
      args.push("-c", "features.shell_tool=false", "-c", "features.view_image=false");
      args.push(
        "-c",
        `mcp_servers.studio_node={url="${escapedNodeMcpUrl}",bearer_token_env_var="${nodeEnvVar}",tools={node_list={approval_mode="approve"},node_tree={approval_mode="approve"},node_glob={approval_mode="approve"},node_grep={approval_mode="approve"},node_read={approval_mode="approve"},node_read_image={approval_mode="approve"},node_edit={approval_mode="approve"},node_edit_batch={approval_mode="approve"},node_write={approval_mode="approve"},node_mkdir={approval_mode="approve"},node_delete={approval_mode="approve"},node_exec={approval_mode="approve"}}}`,
      );
    }
    if (input.hqMcp) {
      const escapedHqUrl = input.hqMcp.url.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const hqEnvVar = input.hqMcp.envVarName.replace(/[^A-Za-z0-9_]/g, "");
      if (!input.nodeMcp) {
        args.push("-c", "features.shell_tool=false", "-c", "features.view_image=false");
      }
      const hqToolsExpr = [
        "hq_list_projects",
        "hq_list_active_tasks",
        "hq_dispatch_project",
        "hq_request_deploy",
        "hq_dispatch_devops_readonly",
        "hq_cancel_task",
        "hq_get_project_board",
        "hq_assign_worker",
        "hq_report_to_chief",
        "hq_get_runbook",
        "hq_update_runbook",
        "hq_check_deploy_safety",
        "hq_mark_pending_restart",
        "hq_report_deploy",
      ]
        .map((t) => `${t}={approval_mode="approve"}`)
        .join(",");
      args.push(
        "-c",
        `mcp_servers.studio_hq={url="${escapedHqUrl}",bearer_token_env_var="${hqEnvVar}",tools={${hqToolsExpr}}}`,
      );
    }
    if (input.systemPrompt && input.systemPrompt.trim().length > 0) {
      args.push("-c", `developer_instructions=${JSON.stringify(input.systemPrompt.trim())}`);
    }

    if (!input.externalSessionId) {
      args.push("-C", input.workspaceRoot, "-s", sandbox);
    }
    if (bypass) {
      args.push("--dangerously-bypass-approvals-and-sandbox");
    }
    for (const img of imageAttachments) {
      // Must use the `--image=<path>` form: in `codex exec` the `-i/--image`
      // option is variadic (`<FILE>...`), so passing it as two argv tokens
      // would swallow the positional prompt that follows and the CLI ends up
      // reading an empty stdin ("No prompt provided via stdin"). The attached
      // form binds exactly one value and works for both exec and exec resume.
      args.push(`--image=${img.path}`);
    }

    if (input.externalSessionId) {
      args.push(input.externalSessionId, promptText);
    } else {
      args.push(promptText);
    }

    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    // Strictly isolate Codex to profile config; never leak Hub secrets or personal keys
    for (const envKey of Object.keys(childEnv)) {
      if (envKey.startsWith("STUDIO_")) {
        delete childEnv[envKey];
      }
    }
    delete childEnv.TOKEN_PLAN_API_KEY;
    delete childEnv.ALIBABA_TOKEN_PLAN_API_KEY;
    delete childEnv.OPENAI_API_KEY;
    delete childEnv.OPENAI_BASE_URL;
    delete childEnv.ANTHROPIC_API_KEY;
    delete childEnv.ANTHROPIC_AUTH_TOKEN;
    if (input.taskMcp) {
      childEnv[input.taskMcp.envVarName] = input.taskMcp.bearerToken;
    }
    if (input.conversationsMcp) {
      childEnv[input.conversationsMcp.envVarName] = input.conversationsMcp.bearerToken;
    }
    if (input.subagentMcp) {
      childEnv[input.subagentMcp.envVarName] = input.subagentMcp.bearerToken;
    }
    if (input.todoMcp) {
      childEnv[input.todoMcp.envVarName] = input.todoMcp.bearerToken;
    }
    if (input.widgetMcp) {
      childEnv[input.widgetMcp.envVarName] = input.widgetMcp.bearerToken;
    }
    if (input.skillsMcp) {
      childEnv[input.skillsMcp.envVarName] = input.skillsMcp.bearerToken;
    }
    if (input.nodeMcp) {
      childEnv[input.nodeMcp.envVarName] = input.nodeMcp.bearerToken;
    }
    if (input.hqMcp) {
      childEnv[input.hqMcp.envVarName] = input.hqMcp.bearerToken;
    }
    if (input.extMcp && input.extMcp.servers.length > 0) {
      childEnv[input.extMcp.envVarName] = input.extMcp.bearerToken;
    }

    childEnv.CODEX_HOME = codexHome;
    childEnv.TOKEN_STUDIO_CODEX_KEY = input.proxyConfig
      ? input.proxyConfig.ephemeralToken
      : directApiKey;
    for (const [k, v] of Object.entries(buildEgressProxyEnv(proxyCfg?.url))) {
      childEnv[k] = v;
    }

    if (signal.aborted) {
      return { externalSessionId: input.externalSessionId, aborted: true };
    }

    const child = spawn(binaryPath, args, {
      cwd: input.workspaceRoot,
      env: childEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stderrRing = new RingBuffer();
    const lineBuffer = new LineBuffer();
    let externalSessionId = input.externalSessionId;
    const emittedToolCalls = new Set<string>();
    const emittedItemTextLen = new Map<string, number>();
    let anonymousItemCounter = 0;
    let aborted = false;
    let emittedTurnError = false;

    const eventCounts: Record<string, number> = {};
    const unknownEvents = new Set<string>();
    let nonJsonLineCount = 0;
    const nonJsonSamples: string[] = [];
    const bumpEventCount = (key: string) => {
      eventCounts[key] = (eventCounts[key] ?? 0) + 1;
    };
    const recordUnknown = (key: string) => {
      if (unknownEvents.size < 15) unknownEvents.add(key);
    };

    const emitItemTextDelta = (
      kind: "thinking_delta" | "text_delta",
      itemId: string | undefined,
      fullText: string,
    ) => {
      if (!fullText) return;
      const key = itemId || `codex-${kind}-${++anonymousItemCounter}`;
      const prevLen = emittedItemTextLen.get(key) ?? 0;
      if (fullText.length <= prevLen) return;
      const delta = fullText.slice(prevLen);
      emittedItemTextLen.set(key, fullText.length);
      emit({
        type: kind,
        sessionId: input.sessionId,
        turnId: input.turnId,
        delta,
        blockId: key,
      });
    };

    const onAbort = () => {
      aborted = true;
      killProcessTree(child);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }

    const handleLine = (line: string) => {
      let data: CodexEventPayload;
      try {
        data = JSON.parse(line) as CodexEventPayload;
      } catch {
        const trimmed = line.trim();
        if (trimmed) {
          nonJsonLineCount += 1;
          if (nonJsonSamples.length < 3) {
            nonJsonSamples.push(trimmed.slice(0, 200));
          }
        }
        return;
      }

      const eventKey = data.item?.type
        ? `${data.type ?? "unknown"}:${data.item.type}`
        : String(data.type ?? "unknown");
      bumpEventCount(eventKey);

      if (data.type === "thread.started" && data.thread_id) {
        externalSessionId = data.thread_id;
        input.onExternalSessionId?.(data.thread_id);
        return;
      }

      if (data.type === "turn.started") {
        return;
      }

      if (data.type === "item.started" && data.item) {
        const item = data.item;
        const callId = item.id ?? `codex-${emittedToolCalls.size + 1}`;
        if (item.type === "command_execution" && !emittedToolCalls.has(callId)) {
          emittedToolCalls.add(callId);
          emit({
            type: "tool_call",
            sessionId: input.sessionId,
            turnId: input.turnId,
            toolCallId: callId,
            toolName: "Bash",
            input: { command: item.command ?? "" },
          });
        } else if (item.type === "web_search" && !emittedToolCalls.has(callId)) {
          emittedToolCalls.add(callId);
          emit({
            type: "tool_call",
            sessionId: input.sessionId,
            turnId: input.turnId,
            toolCallId: callId,
            toolName: "WebSearch",
            input: { query: item.query ?? "", action: item.action },
          });
        } else if (item.type === "collab_tool_call" && !emittedToolCalls.has(callId)) {
          emittedToolCalls.add(callId);
          emit({
            type: "tool_call",
            sessionId: input.sessionId,
            turnId: input.turnId,
            toolCallId: callId,
            toolName: `Subagent:${item.tool ?? "agent"}`,
            input: {
              prompt: item.prompt ?? undefined,
              receiver_thread_ids: item.receiver_thread_ids ?? [],
            },
          });
        } else if (item.type === "mcp_tool_call" && !emittedToolCalls.has(callId)) {
          emittedToolCalls.add(callId);
          emit({
            type: "tool_call",
            sessionId: input.sessionId,
            turnId: input.turnId,
            toolCallId: callId,
            toolName: item.server ? `${item.server}:${item.tool ?? "tool"}` : (item.tool ?? "mcp"),
            input: item.arguments ?? {},
          });
        } else if (item.type === "file_change" && !emittedToolCalls.has(callId)) {
          emittedToolCalls.add(callId);
          emit({
            type: "tool_call",
            sessionId: input.sessionId,
            turnId: input.turnId,
            toolCallId: callId,
            toolName: "FileChange",
            input: item.changes ?? {},
          });
        } else if (
          item.type !== "command_execution" &&
          item.type !== "web_search" &&
          item.type !== "collab_tool_call" &&
          item.type !== "mcp_tool_call" &&
          item.type !== "file_change" &&
          item.type !== "reasoning" &&
          item.type !== "agent_message" &&
          item.type !== "error"
        ) {
          recordUnknown(eventKey);
        }
        return;
      }

      if (data.type === "item.updated" && data.item) {
        const item = data.item;
        if (item.type === "reasoning" && item.text) {
          emitItemTextDelta("thinking_delta", item.id, item.text);
        } else if (item.type === "agent_message" && item.text) {
          emitItemTextDelta("text_delta", item.id, item.text);
        } else if (
          item.type !== "reasoning" &&
          item.type !== "agent_message" &&
          item.type !== "command_execution" &&
          item.type !== "web_search" &&
          item.type !== "collab_tool_call" &&
          item.type !== "mcp_tool_call" &&
          item.type !== "file_change"
        ) {
          recordUnknown(eventKey);
        }
        return;
      }

      if (data.type === "item.completed" && data.item) {
        const item = data.item;
        const callId = item.id ?? "codex-tool";

        if (item.type === "reasoning" && item.text) {
          emitItemTextDelta("thinking_delta", item.id, item.text);
          return;
        }

        if (item.type === "agent_message" && item.text) {
          emitItemTextDelta("text_delta", item.id, item.text);
          return;
        }

        if (item.type === "command_execution") {
          if (!emittedToolCalls.has(callId)) {
            emittedToolCalls.add(callId);
            emit({
              type: "tool_call",
              sessionId: input.sessionId,
              turnId: input.turnId,
              toolCallId: callId,
              toolName: "Bash",
              input: { command: item.command ?? "" },
            });
          }
          emit({
            type: "tool_result",
            sessionId: input.sessionId,
            turnId: input.turnId,
            toolCallId: callId,
            toolName: "Bash",
            output: String(item.aggregated_output ?? "").slice(0, 12000),
            isError: item.exit_code != null && item.exit_code !== 0,
          });
          return;
        }

        if (item.type === "web_search") {
          if (!emittedToolCalls.has(callId)) {
            emittedToolCalls.add(callId);
            emit({
              type: "tool_call",
              sessionId: input.sessionId,
              turnId: input.turnId,
              toolCallId: callId,
              toolName: "WebSearch",
              input: { query: item.query ?? "" },
            });
          }
          emit({
            type: "tool_result",
            sessionId: input.sessionId,
            turnId: input.turnId,
            toolCallId: callId,
            toolName: "WebSearch",
            output: JSON.stringify(item.action ?? { query: item.query }, null, 2).slice(0, 12000),
            isError: false,
          });
          return;
        }

        if (item.type === "collab_tool_call") {
          const statesText = item.agents_states
            ? Object.entries(item.agents_states)
                .map(([tid, st]) => `[${tid.slice(0, 8)}] (${st.status ?? "done"}): ${st.message ?? ""}`)
                .join("\n\n")
            : JSON.stringify({ receiver_thread_ids: item.receiver_thread_ids ?? [] });
          emit({
            type: "tool_result",
            sessionId: input.sessionId,
            turnId: input.turnId,
            toolCallId: callId,
            toolName: `Subagent:${item.tool ?? "agent"}`,
            output: statesText.slice(0, 12000),
            isError: item.status === "failed",
          });
          return;
        }

        if (item.type === "mcp_tool_call") {
          const sanitized = sanitizeMcpResultForLog(item.result ?? item.error ?? "");
          emit({
            type: "tool_result",
            sessionId: input.sessionId,
            turnId: input.turnId,
            toolCallId: callId,
            toolName: item.server ? `${item.server}:${item.tool ?? "tool"}` : (item.tool ?? "mcp"),
            output: JSON.stringify(sanitized, null, 2).slice(0, 12000),
            isError: Boolean(item.error) || item.status === "failed",
          });
          return;
        }

        if (item.type === "file_change") {
          emit({
            type: "tool_result",
            sessionId: input.sessionId,
            turnId: input.turnId,
            toolCallId: callId,
            toolName: "FileChange",
            output: JSON.stringify(item.changes ?? {}, null, 2).slice(0, 12000),
            isError: item.status === "failed",
          });
          return;
        }

        if (item.type === "error" && item.message) {
          // Ignore non-fatal model metadata warnings
          if (item.message.includes("Model metadata for")) return;
          // Non-fatal resume model mismatch notice -> emit as status/warning, not hard error
          if (item.message.includes("This session was recorded with model")) {
            emit({
              type: "status",
              sessionId: input.sessionId,
              turnId: input.turnId,
              message: item.message,
            });
            return;
          }
          emittedTurnError = true;
          emit({
            type: "error",
            sessionId: input.sessionId,
            turnId: input.turnId,
            code: "CODEX_ITEM_ERROR",
            message: item.message,
          });
          return;
        }
        if (item.type !== "reasoning" && item.type !== "agent_message" && item.type !== "error") {
          recordUnknown(eventKey);
        }
        return;
      }

      if (data.type === "turn.completed" && data.usage) {
        emit({
          type: "usage",
          sessionId: input.sessionId,
          turnId: input.turnId,
          usage: {
            inputTokens: data.usage.input_tokens,
            outputTokens: data.usage.output_tokens,
            cachedTokens: data.usage.cached_input_tokens,
            totalCostNote:
              !compatCfg || compatCfg.providerId === "alibaba"
                ? "Billed in Alibaba Token Plan Credits (Responses API)"
                : "OpenAI Compat Responses API",
          },
        });
        return;
      }

      if ((data.type === "turn.failed" || data.type === "error") && (data.error?.message || data.message)) {
        emittedTurnError = true;
        emit({
          type: "error",
          sessionId: input.sessionId,
          turnId: input.turnId,
          code: "CODEX_TURN_ERROR",
          message: data.error?.message ?? data.message ?? "Codex turn failed",
        });
        return;
      }

      if (data.type !== "turn.completed") {
        recordUnknown(eventKey);
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => lineBuffer.push(chunk, handleLine));

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => stderrRing.push(chunk));

    return await new Promise<RunTurnResult>((resolve, reject) => {
      child.on("error", (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      });

      child.on("close", (code) => {
        signal.removeEventListener("abort", onAbort);
        lineBuffer.flush(handleLine);
        const stderrText = stderrRing.toString().trim();
        const cleanedStderr = stripBenignCodexStderr(stderrText);
        const diagnostics = {
          exitCode: code,
          eventCounts,
          unknownEvents: unknownEvents.size > 0 ? Array.from(unknownEvents) : undefined,
          nonJsonLineCount: nonJsonLineCount > 0 ? nonJsonLineCount : undefined,
          nonJsonSamples: nonJsonSamples.length > 0 ? nonJsonSamples : undefined,
          stderrPreview: cleanedStderr ? cleanedStderr.slice(0, 1500) : undefined,
        };
        if (aborted) {
          resolve({ externalSessionId, aborted: true, diagnostics });
          return;
        }
        if (code !== 0) {
          if (emittedTurnError) {
            resolve({ externalSessionId, aborted: false, diagnostics });
            return;
          }
          reject(
            new Error(
              cleanedStderr || `Codex exited with code ${String(code)}. Check API key & region.`,
            ),
          );
          return;
        }
        resolve({ externalSessionId, aborted: false, diagnostics });
      });
    });
  }
}
