import {
  DEFAULT_PROVIDER_CONCURRENCY_LIMITS,
  type AdapterStatus,
  type AgyNodeStatus,
  type AgyOrchestratorConfig,
  type ClaudeCodeStatus,
  type CodexOpenAiStatus,
  type ConcurrencyProviderKey,
  type DiscoveredRule,
  type DiscoveredSkill,
  type McpScope,
  type NodeConfigOverride,
  type OpenAiCompatStatus,
  type ProjectRecord,
  type PublicMcpSecretEntry,
  type PublicMcpServerConfig,
  type RemoteNodeSummary,
  type ResolvedProviderConcurrencyLimits,
  type TokenPlanModel,
} from "@studio/protocol";
import {
  Bell,
  BookOpen,
  ChevronDown,
  Cpu,
  FolderGit2,
  Globe,
  KeyRound,
  ListChecks,
  Plug,
  RefreshCw,
  RotateCcw,
  Save,
  ScrollText,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Volume2,
  X,
} from "lucide-react";
import { Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { syncAccountOrderFromServer } from "../lib/accountOrder";
import { syncPinnedModelsFromServer } from "../lib/pinnedModels";
import { usePinnedModels } from "../hooks/usePinnedModels";
import { useProviderOrder } from "../hooks/useProviderOrder";
import { api, type SettingsResponse } from "../lib/api";
import {
  sortItemsByProviderOrder,
  syncProviderOrderFromServer,
  type ProviderOrderId,
} from "../lib/providerOrder";
import {
  applyEnabledModelOrder,
  buildProviderModelsCatalog,
  findUnifiedModel,
  formatDefaultModelSummary,
  normalizeDefaultAdapter,
  resolveEffectiveDefaultSelection,
  resolveThinkingForUnifiedModel,
  type DefaultModelSelection,
} from "../lib/defaultModel";
import { lazyWithRetry } from "../lib/lazyWithRetry";
import { AndroidAppSettingsTab } from "./AndroidAppSettingsTab";
import { HqSettingsTab } from "./hq/HqSettingsTab";
import { DefaultModelPicker, DefaultProviderLogo } from "./DefaultModelPicker";
import { McpSettingsTab, RulesSettingsTab, SkillsSettingsTab } from "./ExtensionsSettingsTabs";
import { handleTabListKeyDown } from "./ui/InlineConfirm";
import { ModalShell } from "./ModalShell";
import { NotificationsSettingsTab } from "./NotificationsSettingsTab";
import { RuntimeSettingsTab } from "./RuntimeSettingsTab";
import { TtsSettingsTab } from "./TtsSettingsTab";
import type { NotifyFn } from "./ToastViewport";
import { Button } from "./ui/Button";
import { SlidingTabList } from "./ui/SlidingTabIndicator";
import { TabRail } from "./ui/TabRail";

const LogInspectorModal = lazyWithRetry(() =>
  import("./LogInspectorModal").then((m) => ({ default: m.LogInspectorModal })),
);

export type RuntimeProviderTab = ProviderOrderId;

export type SettingsDomainSubTab =
  | "general"
  | "providers"
  | "runtime"
  | "skills"
  | "rules"
  | "mcp";

export type SettingsTab =
  | "global"
  | "hq"
  | "projects"
  | "observability"
  | "notifications"
  | "tts"
  | "mobile"
  | "nodes";

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  initialSubTab?: SettingsDomainSubTab;
  initialProvider?: RuntimeProviderTab | null;
  initialProjectId?: string | null;
  projects: ProjectRecord[];
  activeProjectId?: string | null;
  activeSessionId?: string | null;
  nodes: RemoteNodeSummary[];
  adapters: AdapterStatus[];
  models: TokenPlanModel[];
  codexOpenAiStatus?: CodexOpenAiStatus | null;
  codexOpenAiStatusLoading?: boolean;
  onRefreshCodexOpenAiStatus?: (force?: boolean) => void;
  codexOpenAiQuotaLoading?: boolean;
  onRefreshCodexOpenAiQuota?: (force?: boolean, accountId?: string) => void;
  onCodexOpenAiStatusChange?: (status: CodexOpenAiStatus | null) => void;
  agyStatus?: AgyNodeStatus | null;
  agyStatusLoading?: boolean;
  onRefreshAgyStatus?: (force?: boolean) => void;
  onAgyHubChanged?: () => void;
  onAgyOrchestratorChanged?: (orchestrator: AgyOrchestratorConfig, status?: AgyNodeStatus) => void;
  claudeCodeStatus?: ClaudeCodeStatus | null;
  claudeCodeStatusLoading?: boolean;
  onRefreshClaudeCodeStatus?: (force?: boolean) => void;
  claudeCodeQuotaLoading?: boolean;
  onRefreshClaudeCodeQuota?: (force?: boolean, profileId?: string) => void;
  onClaudeCodeStatusChange?: (status: ClaudeCodeStatus) => void;
  openAiCompatStatus?: OpenAiCompatStatus | null;
  openAiCompatStatusLoading?: boolean;
  onRefreshOpenAiCompatStatus?: (force?: boolean) => void;
  openAiCompatQuotaLoading?: boolean;
  onRefreshOpenAiCompatQuota?: (force?: boolean, profileId?: string) => void;
  onOpenAiCompatStatusChange?: (status: OpenAiCompatStatus) => void;
  nightDiscountActive: boolean;
  onRefreshModels?: () => Promise<void>;
  onExtensionsChanged?: () => void;
  onClose: () => void;
  onOpenDevOps?: () => void;
  onSaved: () => Promise<void>;
  onToast: NotifyFn;
}

function DomainSubTabs({
  idPrefix,
  value,
  onChange,
  skillsCount = 0,
  rulesCount = 0,
  mcpCount = 0,
  showRuntime = false,
  showSkillsRules = true,
}: {
  idPrefix: string;
  value: SettingsDomainSubTab;
  onChange: (next: SettingsDomainSubTab) => void;
  skillsCount?: number;
  rulesCount?: number;
  mcpCount?: number;
  showRuntime?: boolean;
  showSkillsRules?: boolean;
}) {
  const items: Array<{
    id: SettingsDomainSubTab;
    label: string;
    icon: typeof SlidersHorizontal;
    badge?: string;
  }> = [
    { id: "general", label: "General", icon: SlidersHorizontal },
    ...(showRuntime
      ? [
          { id: "providers" as const, label: "Providers", icon: KeyRound },
          { id: "runtime" as const, label: "Runtime", icon: Cpu },
        ]
      : []),
    ...(showSkillsRules
      ? [
          {
            id: "skills" as const,
            label: "Skills",
            icon: BookOpen,
            badge: skillsCount > 0 ? String(skillsCount) : undefined,
          },
          {
            id: "rules" as const,
            label: "Rules",
            icon: ListChecks,
            badge: rulesCount > 0 ? String(rulesCount) : undefined,
          },
        ]
      : []),
    {
      id: "mcp",
      label: "MCP",
      icon: Plug,
      badge: mcpCount > 0 ? String(mcpCount) : undefined,
    },
  ];

  return (
    <SlidingTabList
      role="tablist"
      onKeyDown={handleTabListKeyDown}
      aria-label="Domain sections"
      activeKey={value}
      className="inline-flex max-w-full items-center gap-0.5 p-1 rounded-full bg-agy-sidebar border border-white/[0.06] overflow-x-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {items.map((item) => {
        const Icon = item.icon;
        const active = value === item.id;
        return (
          <Button
            key={item.id}
            role="tab"
            id={`${idPrefix}-tab-${item.id}`}
            aria-controls={`${idPrefix}-panel-${item.id}`}
            tabIndex={active ? 0 : -1}
            variant="bare"
            size="auto"
            aria-selected={active}
            onClick={() => onChange(item.id)}
            className={`min-h-8 sm:min-h-0 px-2.5 py-1 shrink-0 text-xs gap-1.5 ${
              active
                ? "text-zinc-100"
                : "text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.03]"
            }`}
          >
            <Icon aria-hidden="true" className={`w-3.5 h-3.5 transition-colors duration-200 ${active ? "text-amber-400" : "text-zinc-500"}`} />
            <span>{item.label}</span>
            {item.badge && (
              <span className="tabular-nums px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono">
                {item.badge}
              </span>
            )}
          </Button>
        );
      })}
    </SlidingTabList>
  );
}

/** Chip text color for a picked hue: keep it if readable on dark, lift if too dark. */
function chipFgFor(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
  return lum > 0.35 ? hex : `color-mix(in srgb, ${hex} 45%, white)`;
}

export function SettingsModal({
  open,
  initialTab = "global",
  initialSubTab = "general",
  initialProvider = null,
  initialProjectId = null,
  projects,
  activeProjectId = null,
  activeSessionId = null,
  nodes,
  adapters,
  models,
  codexOpenAiStatus = null,
  codexOpenAiStatusLoading = false,
  onRefreshCodexOpenAiStatus,
  codexOpenAiQuotaLoading = false,
  onRefreshCodexOpenAiQuota,
  onCodexOpenAiStatusChange,
  agyStatus = null,
  agyStatusLoading = false,
  onRefreshAgyStatus,
  onAgyHubChanged,
  onAgyOrchestratorChanged,
  claudeCodeStatus = null,
  claudeCodeStatusLoading = false,
  onRefreshClaudeCodeStatus,
  claudeCodeQuotaLoading = false,
  onRefreshClaudeCodeQuota,
  onClaudeCodeStatusChange,
  openAiCompatStatus = null,
  openAiCompatStatusLoading = false,
  onRefreshOpenAiCompatStatus,
  openAiCompatQuotaLoading = false,
  onRefreshOpenAiCompatQuota,
  onOpenAiCompatStatusChange,
  nightDiscountActive,
  onRefreshModels,
  onExtensionsChanged,
  onClose,
  onOpenDevOps,
  onSaved,
  onToast,
}: SettingsModalProps) {
  const providerOrder = useProviderOrder();
  const [prevOpen, setPrevOpen] = useState(open);
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const settingsId = useId();
  const globalId = useId();
  const projectId = useId();
  const nodeIdPrefix = useId();
  const colorId = useId();
  const promptId = useId();
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [globalSubTab, setGlobalSubTab] = useState<SettingsDomainSubTab>(
    initialTab === "global" ? initialSubTab : "general",
  );
  const [focusedProvider, setFocusedProvider] = useState<RuntimeProviderTab>(
    initialProvider ?? providerOrder[0] ?? "muse",
  );
  const [nodeSubTab, setNodeSubTab] = useState<SettingsDomainSubTab>(
    initialTab === "nodes" && initialSubTab === "mcp" ? "mcp" : "general",
  );
  const [projectSubTab, setProjectSubTab] = useState<SettingsDomainSubTab>(
    initialTab === "projects" && initialSubTab !== "runtime" && initialSubTab !== "providers"
      ? initialSubTab
      : "general",
  );
  if (open && !prevOpen) {
    setPrevOpen(true);
    setActiveTab(initialTab);
    setGlobalSubTab(initialTab === "global" ? initialSubTab : "general");
    setFocusedProvider(initialProvider ?? providerOrder[0] ?? "muse");
    setNodeSubTab(initialTab === "nodes" && initialSubTab === "mcp" ? "mcp" : "general");
    setProjectSubTab(
      initialTab === "projects" && initialSubTab !== "runtime" && initialSubTab !== "providers"
        ? initialSubTab
        : "general",
    );
  } else if (!open && prevOpen) {
    setPrevOpen(false);
  }
  const [globalSkills, setGlobalSkills] = useState<DiscoveredSkill[]>([]);
  const [globalSkillsDir, setGlobalSkillsDir] = useState("~/.agents/skills");
  const [globalRules, setGlobalRules] = useState<DiscoveredRule[]>([]);
  const [globalRulesDir, setGlobalRulesDir] = useState("~/.agents/rules");
  const [loadingGlobalExtensions, setLoadingGlobalExtensions] = useState(false);
  const [mcpServers, setMcpServers] = useState<PublicMcpServerConfig[]>([]);
  const [globalMcpRawJson, setGlobalMcpRawJson] = useState('{\n  "mcpServers": {}\n}\n');
  const [globalMcpSecrets, setGlobalMcpSecrets] = useState<PublicMcpSecretEntry[]>([]);

  const [nodeMcpServers, setNodeMcpServers] = useState<PublicMcpServerConfig[]>([]);
  const [nodeMcpRawJson, setNodeMcpRawJson] = useState('{\n  "mcpServers": {}\n}\n');
  const [nodeMcpSecrets, setNodeMcpSecrets] = useState<PublicMcpSecretEntry[]>([]);
  const [nodeMcpInheritedSecretKeys, setNodeMcpInheritedSecretKeys] = useState<
    Array<{ key: string; scope: McpScope }>
  >([]);
  const [loadingNodeExtensions, setLoadingNodeExtensions] = useState(false);
  const loadedNodeExtensionsIdRef = useRef<string | null>(null);
  const nodeExtensionsReqSeqRef = useRef(0);

  const [projectSkills, setProjectSkills] = useState<DiscoveredSkill[]>([]);
  const [projectSkillsDir, setProjectSkillsDir] = useState<string | undefined>(undefined);
  const [projectSkillsError, setProjectSkillsError] = useState<string | undefined>(undefined);
  const [projectRules, setProjectRules] = useState<DiscoveredRule[]>([]);
  const [projectRulesDir, setProjectRulesDir] = useState<string | undefined>(undefined);
  const [projectRulesError, setProjectRulesError] = useState<string | undefined>(undefined);
  const [projectMcpServers, setProjectMcpServers] = useState<PublicMcpServerConfig[]>([]);
  const [projectMcpRawJson, setProjectMcpRawJson] = useState('{\n  "mcpServers": {}\n}\n');
  const [projectMcpSecrets, setProjectMcpSecrets] = useState<PublicMcpSecretEntry[]>([]);
  const [projectMcpInheritedSecretKeys, setProjectMcpInheritedSecretKeys] = useState<
    Array<{ key: string; scope: McpScope }>
  >([]);
  const [projectMcpFiles, setProjectMcpFiles] = useState<string[]>([]);
  const [projectMcpError, setProjectMcpError] = useState<string | undefined>(undefined);
  const [loadingProjectExtensions, setLoadingProjectExtensions] = useState(false);
  const loadedProjectExtensionsIdRef = useRef<string | null>(null);
  const projectExtensionsReqSeqRef = useRef(0);

  // Global draft state
  const [defaultSelection, setDefaultSelection] = useState<DefaultModelSelection>({
    adapterId: "codex",
    model: "glm-5.3",
    thinkingLevel: null,
  });
  const { pinnedModels } = usePinnedModels();
  const [selectionEdited, setSelectionEdited] = useState(false);
  useEffect(() => {
    if (selectionEdited) return;
    const adapterId = providerOrder[0];
    if (!adapterId) return;
    const model = adapterId === "muse" ? "Muse Web" : pinnedModels[adapterId]?.model;
    setDefaultSelection(prev => prev.adapterId === adapterId && (!model || prev.model === model)
      ? prev : {adapterId, model: model ?? "", thinkingLevel: null});
  }, [providerOrder, pinnedModels, selectionEdited]);
  const [systemPrompt, setSystemPrompt] = useState("");
  const [providerLimits, setProviderLimits] = useState<ResolvedProviderConcurrencyLimits>({
    ...DEFAULT_PROVIDER_CONCURRENCY_LIMITS,
  });

  // Project-level override draft state
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [projInheritModel, setProjInheritModel] = useState(true);
  const [projModelSelection, setProjModelSelection] = useState<DefaultModelSelection>({
    adapterId: "codex",
    model: "glm-5.3",
    thinkingLevel: null,
  });
  const [projInheritPrompt, setProjInheritPrompt] = useState(true);
  const [projPromptOverride, setProjPromptOverride] = useState("");

  const [refreshingModels, setRefreshingModels] = useState(false);
  const [saving, setSaving] = useState(false);

  // Node-level config layer (global > node > project)
  const [nodeOverrides, setNodeOverrides] = useState<Record<string, NodeConfigOverride>>({});
  const [selectedNodeId, setSelectedNodeId] = useState("");
  const [nodeInheritModel, setNodeInheritModel] = useState(true);
  const [nodeModelSelection, setNodeModelSelection] = useState<DefaultModelSelection>({
    adapterId: "codex",
    model: "glm-5.3",
    thinkingLevel: null,
  });
  const [nodeInheritPrompt, setNodeInheritPrompt] = useState(true);
  const [nodePromptOverride, setNodePromptOverride] = useState("");
  const [nodeAgyBinary, setNodeAgyBinary] = useState("");
  const [inlineCodeColor, setInlineCodeColor] = useState<
    "coastal" | "amber" | "zinc" | "accent" | "custom"
  >("amber");
  const [inlineCodeCustomColor, setInlineCodeCustomColor] = useState("#cabca5");

  const providerModelsCatalog = useMemo(
    () =>
      buildProviderModelsCatalog({
        tokenPlanModels: models,
        codexOpenAiStatus,
        agyStatus,
        claudeCodeStatus,
        openAiCompatStatus,
        defaultThinkingByProvider: settings?.defaultThinkingByProvider ?? null,
      }),
    [
      models,
      codexOpenAiStatus,
      agyStatus,
      claudeCodeStatus,
      openAiCompatStatus,
      settings?.defaultThinkingByProvider,
    ],
  );

  const globalCatalog = useMemo(() => {
    const enabled = settings?.enabledModelsByProvider;
    const order = settings?.modelOrderByProvider;
    const claude = claudeCodeStatus?.profiles?.find(p => p.id === pinnedModels["claude-code"]?.accountId);
    const compat = openAiCompatStatus?.profiles?.find(p => p.id === pinnedModels.codex?.accountId);
    const catalog = providerModelsCatalog;
    return {
      ...catalog,
      codexOpenAi: applyEnabledModelOrder(catalog.codexOpenAi, enabled?.["codex-openai"], order?.["codex-openai"]),
      agy: applyEnabledModelOrder(catalog.agy, enabled?.["agy-acp"], order?.["agy-acp"]),
      claudeCode: applyEnabledModelOrder(catalog.claudeCode,
        claude ? claude.enabledModels ?? claude.models.map(m => m.id) : enabled?.["claude-code"]),
      tokenPlan: applyEnabledModelOrder(catalog.tokenPlan,
        compat ? compat.enabledModels ?? compat.models.map(m => m.id) : enabled?.codex),
    };
  }, [settings, providerModelsCatalog, pinnedModels, claudeCodeStatus, openAiCompatStatus]);

  const loadGlobalExtensions = useCallback(async (refresh = false) => {
    setLoadingGlobalExtensions(true);
    try {
      const ext = await api.getExtensions({ refresh });
      setGlobalSkills(ext.skills.filter((s) => s.source === "global" || s.source === "builtin"));
      setGlobalSkillsDir(ext.globalSkillsDir);
      setGlobalRules(ext.rules.filter((r) => r.source === "global" || r.source === "builtin"));
      setGlobalRulesDir(ext.globalRulesDir);
      setMcpServers(ext.mcpServers);
      setGlobalMcpRawJson(ext.mcpRawJson);
      setGlobalMcpSecrets(ext.mcpSecrets);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to load global skills, rules & MCP", "error");
    } finally {
      setLoadingGlobalExtensions(false);
    }
  }, [onToast]);

  const loadNodeExtensions = useCallback(async (nodeId: string, refresh = false) => {
    const seq = ++nodeExtensionsReqSeqRef.current;
    setLoadingNodeExtensions(true);
    try {
      const ext = await api.getExtensions({ nodeId, refresh });
      if (seq !== nodeExtensionsReqSeqRef.current) return;
      setNodeMcpServers(ext.mcpServers);
      setNodeMcpRawJson(ext.mcpRawJson);
      setNodeMcpSecrets(ext.mcpSecrets);
      setNodeMcpInheritedSecretKeys(ext.mcpInheritedSecretKeys);
    } catch (err) {
      if (seq === nodeExtensionsReqSeqRef.current) {
        onToast(err instanceof Error ? err.message : "Failed to load node MCP", "error");
      }
    } finally {
      if (seq === nodeExtensionsReqSeqRef.current) {
        setLoadingNodeExtensions(false);
      }
    }
  }, [onToast]);

  const loadProjectExtensions = useCallback(async (projectId: string, refresh = false) => {
    const seq = ++projectExtensionsReqSeqRef.current;
    setLoadingProjectExtensions(true);
    try {
      const ext = await api.getExtensions({ projectId, refresh });
      if (seq !== projectExtensionsReqSeqRef.current) return;
      setProjectSkills(ext.skills.filter((s) => s.source === "project"));
      setProjectSkillsDir(ext.projectSkillsDir);
      setProjectSkillsError(ext.projectSkillsError);
      setProjectRules(ext.rules.filter((r) => r.source === "project"));
      setProjectRulesDir(ext.projectRulesDir);
      setProjectRulesError(ext.projectRulesError);
      setProjectMcpServers(ext.mcpServers);
      setProjectMcpRawJson(ext.mcpRawJson);
      setProjectMcpSecrets(ext.mcpSecrets);
      setProjectMcpInheritedSecretKeys(ext.mcpInheritedSecretKeys);
      setProjectMcpFiles(ext.projectMcpFiles ?? []);
      setProjectMcpError(ext.projectMcpError);
    } catch (err) {
      if (seq === projectExtensionsReqSeqRef.current) {
        const msg = err instanceof Error ? err.message : "Failed to load project extensions";
        setProjectSkillsError(msg);
        setProjectRulesError(msg);
        setProjectMcpError(msg);
      }
    } finally {
      if (seq === projectExtensionsReqSeqRef.current) {
        setLoadingProjectExtensions(false);
      }
    }
  }, []);

  const projectsRef = useRef(projects);
  projectsRef.current = projects;
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const activeProjectIdRef = useRef(activeProjectId);
  activeProjectIdRef.current = activeProjectId;
  const loadGlobalExtensionsRef = useRef(loadGlobalExtensions);
  loadGlobalExtensionsRef.current = loadGlobalExtensions;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const codexStatusRef = useRef(codexOpenAiStatus);
  codexStatusRef.current = codexOpenAiStatus;
  const agyStatusRef = useRef(agyStatus);
  agyStatusRef.current = agyStatus;
  const onRefreshCodexRef = useRef(onRefreshCodexOpenAiStatus);
  onRefreshCodexRef.current = onRefreshCodexOpenAiStatus;
  const onRefreshAgyRef = useRef(onRefreshAgyStatus);
  onRefreshAgyRef.current = onRefreshAgyStatus;

  // Load global settings & initialize active tab/project ONLY when the modal opens
  // (or when caller explicitly requests a new initialTab/initialProjectId).
  // Background polling of `nodes` / `projects` / `models` must NOT reset activeTab or discard edits.
  useEffect(() => {
    if (!open) {
      loadedProjectExtensionsIdRef.current = null;
      loadedNodeExtensionsIdRef.current = null;
      return;
    }
    void loadGlobalExtensionsRef.current(false);
    if (!codexStatusRef.current) {
      onRefreshCodexRef.current?.(false);
    }
    if (!agyStatusRef.current) {
      onRefreshAgyRef.current?.(false);
    }

    const curProjects = projectsRef.current;
    const curNodes = nodesRef.current;
    const preferredProjId =
      initialProjectId ?? activeProjectIdRef.current ?? curProjects[0]?.id ?? "";
    setSelectedProjectId((prev) => {
      if (initialProjectId) return initialProjectId;
      if (preferredProjId && curProjects.some((p) => p.id === preferredProjId)) {
        return preferredProjId;
      }
      return prev && curProjects.some((p) => p.id === prev) ? prev : (curProjects[0]?.id ?? "");
    });
    setSelectedNodeId((prev) =>
      prev && curNodes.some((n) => n.id === prev) ? prev : (curNodes[0]?.id ?? ""),
    );

    void api
      .settings()
      .then((s) => {
        setSettings(s);
        setSelectionEdited(false);
        syncProviderOrderFromServer(s.providerOrder);
        syncAccountOrderFromServer(s.accountOrderByProvider);
        syncPinnedModelsFromServer(s.pinnedModelsByProvider);
        const normAdapter = normalizeDefaultAdapter(s.defaultAdapter);
        setDefaultSelection({
          adapterId: normAdapter,
          model: s.defaultModel,
          thinkingLevel: s.defaultThinkingLevel ?? null,
        });
        setSystemPrompt(s.systemPrompt ?? "");
        setProviderLimits({
          codex: s.providerConcurrencyLimits?.codex ?? s.maxConcurrentAgents ?? 2,
          "codex-openai":
            s.providerConcurrencyLimits?.["codex-openai"] ??
            DEFAULT_PROVIDER_CONCURRENCY_LIMITS["codex-openai"],
          "agy-acp":
            s.providerConcurrencyLimits?.["agy-acp"] ??
            DEFAULT_PROVIDER_CONCURRENCY_LIMITS["agy-acp"],
          "claude-code":
            s.providerConcurrencyLimits?.["claude-code"] ??
            DEFAULT_PROVIDER_CONCURRENCY_LIMITS["claude-code"],
        });
        setNodeOverrides(s.nodeOverrides ?? {});
        setInlineCodeColor(s.inlineCodeColor ?? "amber");
        setInlineCodeCustomColor(s.inlineCodeCustomColor ?? "#cabca5");
      })
      .catch((err) => {
        onToastRef.current(err instanceof Error ? err.message : "Failed to load settings", "error");
      });
  }, [open, initialTab, initialSubTab, initialProjectId]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? projects[0] ?? null,
    [projects, selectedProjectId],
  );

  useEffect(() => {
    if (!open || activeTab !== "projects" || !selectedProject?.id) return;
    if (loadedProjectExtensionsIdRef.current === selectedProject.id) return;
    loadedProjectExtensionsIdRef.current = selectedProject.id;
    setProjectSkills([]);
    setProjectSkillsDir(undefined);
    setProjectSkillsError(undefined);
    setProjectRules([]);
    setProjectRulesDir(undefined);
    setProjectRulesError(undefined);
    setProjectMcpServers([]);
    setProjectMcpRawJson('{\n  "mcpServers": {}\n}\n');
    setProjectMcpSecrets([]);
    setProjectMcpInheritedSecretKeys([]);
    setProjectMcpFiles([]);
    setProjectMcpError(undefined);
    void loadProjectExtensions(selectedProject.id, false);
  }, [open, activeTab, selectedProject?.id, loadProjectExtensions]);

  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedNodeId) ?? nodes[0] ?? null,
    [nodes, selectedNodeId],
  );

  useEffect(() => {
    if (!open || activeTab !== "nodes" || !selectedNode?.id) return;
    if (loadedNodeExtensionsIdRef.current === selectedNode.id) return;
    loadedNodeExtensionsIdRef.current = selectedNode.id;
    setNodeMcpServers([]);
    setNodeMcpRawJson('{\n  "mcpServers": {}\n}\n');
    setNodeMcpSecrets([]);
    setNodeMcpInheritedSecretKeys([]);
    void loadNodeExtensions(selectedNode.id, false);
  }, [open, activeTab, selectedNode?.id, loadNodeExtensions]);

  const projInheritedSelection = useMemo(
    () =>
      resolveEffectiveDefaultSelection({
        global: {
          defaultAdapter: defaultSelection.adapterId,
          defaultModel: defaultSelection.model,
          defaultThinkingLevel: defaultSelection.thinkingLevel,
        },
        nodeOverride: selectedProject?.nodeId ? nodeOverrides[selectedProject.nodeId] : null,
        catalog: providerModelsCatalog,
      }),
    [defaultSelection, nodeOverrides, selectedProject?.nodeId, providerModelsCatalog],
  );

  // Hydrate project override fields whenever the selected project changes
  const projSyncKey = selectedProject
    ? `${selectedProject.id}|${selectedProject.defaultAdapter ?? ""}|${selectedProject.defaultModel ?? ""}|${selectedProject.defaultThinkingLevel ?? ""}|${selectedProject.systemPrompt ?? ""}|${selectedProject.appendToGlobalPrompt !== false}`
    : "";
  const [prevProjSyncKey, setPrevProjSyncKey] = useState("");
  if (selectedProject && prevProjSyncKey !== projSyncKey) {
    setPrevProjSyncKey(projSyncKey);
    const hasModelOverride = Boolean(selectedProject.defaultModel);
    const projAdapter = normalizeDefaultAdapter(selectedProject.defaultAdapter);
    setProjInheritModel(!hasModelOverride);
    setProjModelSelection(
      hasModelOverride
        ? {
            adapterId: projAdapter,
            model: selectedProject.defaultModel!,
            thinkingLevel: selectedProject.defaultThinkingLevel ?? null,
          }
        : {
            adapterId: projInheritedSelection.adapterId,
            model: projInheritedSelection.model,
            thinkingLevel: projInheritedSelection.thinkingLevel,
          },
    );
    setProjInheritPrompt(selectedProject.appendToGlobalPrompt !== false);
    setProjPromptOverride(selectedProject.systemPrompt ?? "");
  }

  // Hydrate node override fields whenever the selected node (or saved overrides) change
  const selectedNodeOv = selectedNode ? nodeOverrides[selectedNode.id] : undefined;
  const nodeSyncKey = selectedNode
    ? `${selectedNode.id}|${selectedNodeOv?.defaultAdapter ?? ""}|${selectedNodeOv?.defaultModel ?? ""}|${selectedNodeOv?.defaultThinkingLevel ?? ""}|${selectedNodeOv?.systemPrompt ?? ""}|${selectedNodeOv?.appendToGlobalPrompt !== false}|${selectedNodeOv?.agyAcpBinary ?? ""}`
    : "";
  const [prevNodeSyncKey, setPrevNodeSyncKey] = useState("");
  if (selectedNode && prevNodeSyncKey !== nodeSyncKey) {
    setPrevNodeSyncKey(nodeSyncKey);
    const hasNodeModel = Boolean(selectedNodeOv?.defaultModel);
    const nodeAdapter = normalizeDefaultAdapter(selectedNodeOv?.defaultAdapter);
    setNodeInheritModel(!hasNodeModel);
    setNodeModelSelection(
      hasNodeModel
        ? {
            adapterId: nodeAdapter,
            model: selectedNodeOv!.defaultModel!,
            thinkingLevel: selectedNodeOv?.defaultThinkingLevel ?? null,
          }
        : defaultSelection,
    );
    setNodeInheritPrompt(selectedNodeOv?.appendToGlobalPrompt !== false);
    setNodePromptOverride(selectedNodeOv?.systemPrompt ?? "");
    setNodeAgyBinary(selectedNodeOv?.agyAcpBinary ?? "");
  }

  // Exactly what the server composes for this project (kept in one place, mirrors sessions.ts):
  // global > node > project, each layer appending unless it opts to replace.
  const projComposedPrompt = useMemo(() => {
    const globalText = systemPrompt.trim();
    const nodeOv = selectedProject?.nodeId ? nodeOverrides[selectedProject.nodeId] : undefined;
    const nodeText = (nodeOv?.systemPrompt ?? "").trim();
    const nodeBase =
      nodeOv?.appendToGlobalPrompt === false
        ? nodeText
        : [globalText, nodeText].filter(Boolean).join("\n\n");
    const projectText = projPromptOverride.trim();
    return projInheritPrompt
      ? [nodeBase, projectText].filter(Boolean).join("\n\n")
      : projectText;
  }, [systemPrompt, nodeOverrides, selectedProject?.nodeId, projPromptOverride, projInheritPrompt]);

  const nodeComposedPrompt = useMemo(() => {
    const globalText = systemPrompt.trim();
    const nodeText = nodePromptOverride.trim();
    return nodeInheritPrompt
      ? [globalText, nodeText].filter(Boolean).join("\n\n")
      : nodeText;
  }, [systemPrompt, nodePromptOverride, nodeInheritPrompt]);

  const handleRefreshAllProviders = async () => {
    setRefreshingModels(true);
    try {
      await Promise.all([
        onRefreshModels?.(),
        Promise.resolve(onRefreshCodexOpenAiStatus?.(true)),
        Promise.resolve(onRefreshAgyStatus?.(true)),
        Promise.resolve(onRefreshClaudeCodeStatus?.(true)),
        Promise.resolve(onRefreshOpenAiCompatStatus?.(true)),
      ]);
      onToast("Đã đồng bộ danh sách model từ tất cả providers.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to refresh provider models", "error");
    } finally {
      setRefreshingModels(false);
    }
  };

  const handleSaveGlobal = async () => {
    setSaving(true);
    try {
      const savedThinking = resolveThinkingForUnifiedModel(
        findUnifiedModel(
          providerModelsCatalog,
          defaultSelection.adapterId,
          defaultSelection.model,
        ),
        defaultSelection.thinkingLevel,
      );
      const clampLimit = (v: number, fallback: number) =>
        Number.isFinite(v) ? Math.max(1, Math.min(16, Math.round(v))) : fallback;
      const sanitizedLimits: ResolvedProviderConcurrencyLimits = {
        codex: clampLimit(providerLimits.codex, DEFAULT_PROVIDER_CONCURRENCY_LIMITS.codex),
        "codex-openai": clampLimit(
          providerLimits["codex-openai"],
          DEFAULT_PROVIDER_CONCURRENCY_LIMITS["codex-openai"],
        ),
        "agy-acp": clampLimit(
          providerLimits["agy-acp"],
          DEFAULT_PROVIDER_CONCURRENCY_LIMITS["agy-acp"],
        ),
        "claude-code": clampLimit(
          providerLimits["claude-code"],
          DEFAULT_PROVIDER_CONCURRENCY_LIMITS["claude-code"],
        ),
      };
      setProviderLimits(sanitizedLimits);
      await api.updateSettings({
        ...(selectionEdited ? {
          defaultAdapter: defaultSelection.adapterId,
          defaultModel: defaultSelection.model,
          defaultThinkingLevel: savedThinking,
        } : {}),
        systemPrompt,
        maxConcurrentAgents: sanitizedLimits.codex,
        providerConcurrencyLimits: sanitizedLimits,
        inlineCodeColor,
        inlineCodeCustomColor,
      });
      await onSaved();
      setSelectionEdited(false);
      onToast("Đã lưu cài đặt Global.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save global settings", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveProject = async () => {
    if (!selectedProject) return;
    setSaving(true);
    try {
      const savedProjThinking = projInheritModel
        ? null
        : resolveThinkingForUnifiedModel(
            findUnifiedModel(
              providerModelsCatalog,
              projModelSelection.adapterId,
              projModelSelection.model,
            ),
            projModelSelection.thinkingLevel,
          );
      await api.updateProject(selectedProject.id, {
        defaultAdapter: projInheritModel ? null : projModelSelection.adapterId,
        defaultModel: projInheritModel ? null : projModelSelection.model,
        defaultThinkingLevel: savedProjThinking,
        systemPrompt: projPromptOverride.trim() ? projPromptOverride : null,
        appendToGlobalPrompt: projInheritPrompt,
      });
      await onSaved();
      onToast(`Đã lưu cấu hình cho project "${selectedProject.name}".`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save project settings", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveNode = async () => {
    if (!selectedNode) return;
    setSaving(true);
    try {
      const savedNodeThinking = nodeInheritModel
        ? null
        : resolveThinkingForUnifiedModel(
            findUnifiedModel(
              providerModelsCatalog,
              nodeModelSelection.adapterId,
              nodeModelSelection.model,
            ),
            nodeModelSelection.thinkingLevel,
          );
      const next: Record<string, NodeConfigOverride> = {
        ...nodeOverrides,
        [selectedNode.id]: {
          defaultAdapter: nodeInheritModel ? null : nodeModelSelection.adapterId,
          defaultModel: nodeInheritModel ? null : nodeModelSelection.model,
          defaultThinkingLevel: savedNodeThinking,
          systemPrompt: nodePromptOverride.trim() ? nodePromptOverride : null,
          appendToGlobalPrompt: nodeInheritPrompt,
          agyAcpBinary: nodeAgyBinary.trim() ? nodeAgyBinary.trim() : null,
        },
      };
      await api.updateSettings({ nodeOverrides: next });
      setNodeOverrides(next);
      await onSaved();
      onToast(`Đã lưu cấu hình cho node "${selectedNode.name}".`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save node settings", "error");
    } finally {
      setSaving(false);
    }
  };

  const globalDefaultSummary = useMemo(
    () => formatDefaultModelSummary(defaultSelection, providerModelsCatalog),
    [defaultSelection, providerModelsCatalog],
  );
  const projInheritedSummary = useMemo(
    () => formatDefaultModelSummary(projInheritedSelection, providerModelsCatalog),
    [projInheritedSelection, providerModelsCatalog],
  );
  const providersLoading = Boolean(
    refreshingModels ||
      codexOpenAiStatusLoading ||
      agyStatusLoading ||
      claudeCodeStatusLoading ||
      openAiCompatStatusLoading,
  );

  const tabs: Array<{ id: SettingsTab; label: string; icon: typeof Globe; badge?: string }> = [
    { id: "global", label: "Global", icon: Globe },
    { id: "hq", label: "Đội ngũ HQ", icon: ShieldCheck },
    { id: "nodes", label: "Nodes", icon: Server },
    {
      id: "projects",
      label: "Projects",
      icon: FolderGit2,
      badge: projects.length > 0 ? String(projects.length) : undefined,
    },
    { id: "notifications", label: "Notifications", icon: Bell },
    { id: "tts", label: "Voice / TTS", icon: Volume2 },
    { id: "mobile", label: "Android App", icon: Smartphone },
    { id: "observability", label: "Observability", icon: ScrollText },
  ];

  const activeTabMeta = tabs.find((t) => t.id === activeTab) ?? tabs[0]!;
  const ActiveTabIcon = activeTabMeta.icon;

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="K Studio Settings"
      mobileSize="full"
      panelClassName={
        activeTab === "observability"
          ? "sm:max-w-6xl sm:h-[86vh] bg-agy-canvas border border-white/[0.09] shadow-[0_24px_64px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
          : "sm:max-w-4xl sm:h-[min(660px,86vh)] bg-agy-canvas border border-white/[0.09] shadow-[0_24px_64px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
      }
    >
      {/* Header + Tabs */}
      <div className="px-4 sm:px-5 pt-3.5 pb-3 border-b border-white/[0.06] space-y-3 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <SlidersHorizontal aria-hidden="true" className="w-4 h-4 text-amber-400" />
            <span>Settings</span>
          </div>
          <Button size="icon-md" onClick={onClose} aria-label="Close settings">
            <X aria-hidden="true" className="w-5 h-5 sm:w-4 sm:h-4" />
          </Button>
        </div>

        <div onKeyDown={handleTabListKeyDown} className="min-w-0 overflow-hidden rounded-full bg-agy-sidebar border border-white/[0.06]">
          <TabRail
            role="tablist"
            ariaLabel="Settings sections"
            centerKey={activeTab}
            fadeFrom="from-agy-sidebar"
            className="gap-0.5 sm:gap-1 p-1"
          >
          {tabs.map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <Button
                key={t.id}
                role="tab"
                id={`${settingsId}-tab-${t.id}`}
                aria-controls={`${settingsId}-panel-${t.id}`}
                tabIndex={active ? 0 : -1}
                variant="bare"
                size="auto"
                aria-selected={active}
                onClick={() => setActiveTab(t.id)}
                className={`min-h-10 sm:min-h-0 px-2.5 sm:px-2 py-2 sm:py-1.5 shrink-0 text-xs gap-1.5 ${
                  active
                    ? "text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.03]"
                }`}
              >
                <Icon aria-hidden="true" className={`w-3.5 h-3.5 transition-colors duration-200 ${active ? "text-amber-400" : "text-zinc-500"}`} />
                <span>{t.label}</span>
                {t.badge && (
                  <span className="tabular-nums px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono">
                    {t.badge}
                  </span>
                )}
              </Button>
            );
          })}
          </TabRail>
        </div>
      </div>

      {/* Tab Body */}
      <div role="tabpanel" id={`${settingsId}-panel-${activeTab}`} aria-labelledby={`${settingsId}-tab-${activeTab}`}
        className={
          activeTab === "observability"
            ? "flex-1 min-h-0 flex flex-col overflow-hidden"
            : "flex-1 min-h-0 overflow-y-auto overscroll-contain p-4 sm:p-5"
        }
      >
        {activeTab === "observability" ? (
          <div className="px-4 sm:px-5 pt-3.5 pb-3 border-b border-white/[0.06] flex items-center gap-2 text-sm font-semibold text-zinc-100 shrink-0">
            <ActiveTabIcon aria-hidden="true" className="w-4 h-4 text-amber-400 shrink-0" />
            <span>{activeTabMeta.label}</span>
          </div>
        ) : (
          <div className="pb-3 mb-4 border-b border-white/[0.06] flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <ActiveTabIcon aria-hidden="true" className="w-4 h-4 text-amber-400 shrink-0" />
            <span>{activeTabMeta.label}</span>
          </div>
        )}

        {activeTab === "observability" && (
          <Suspense fallback={null}>
            <LogInspectorModal
              embedded
              open={open}
              activeSessionId={activeSessionId}
              target={null}
              onClose={onClose}
              onToast={onToast}
            />
          </Suspense>
        )}
        {/* TAB 1: GLOBAL */}
        {activeTab === "global" && (
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <DomainSubTabs
              idPrefix={globalId}
              value={globalSubTab}
              onChange={setGlobalSubTab}
              showRuntime
              skillsCount={globalSkills.length}
              rulesCount={globalRules.length}
              mcpCount={mcpServers.length}
            />
          </div>
        )}
        {activeTab === "global" && (
          <div role="tabpanel" id={`${globalId}-panel-${globalSubTab}`} aria-labelledby={`${globalId}-tab-${globalSubTab}`} className="space-y-4">

            {globalSubTab === "general" && (
              <div className="space-y-5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-zinc-200">
                      Global Default Model
                    </span>
                    <DefaultModelPicker
                      value={defaultSelection}
                      catalog={globalCatalog}
                      onChange={next => { setSelectionEdited(true); setDefaultSelection(next); }}
                      variant="global"
                      loadingProviders={providersLoading}
                      onRefreshProviders={() => void handleRefreshAllProviders()}
                      ariaLabelPrefix="Global default"
                    />
                    <p className="text-[11px] text-zinc-500">
                      Lưu: provider/model lên đầu. Override Project/Node giữ nguyên.
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor={colorId} className="text-xs font-medium text-zinc-200">
                      Inline Code Color (chat)
                    </label>
                    <div className="relative">
                      <select
                        id={colorId}
                        value={inlineCodeColor}
                        onChange={(e) =>
                          setInlineCodeColor(
                            e.target.value as "coastal" | "amber" | "zinc" | "accent" | "custom",
                          )
                        }
                        className="w-full appearance-none bg-agy-surface border border-white/[0.09] rounded-xl pl-3 pr-9 py-2.5 sm:py-2 text-xs text-zinc-100 cursor-pointer focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 [color-scheme:dark]"
                      >
                        <option value="amber" className="bg-agy-surface">
                          Champagne amber
                        </option>
                        <option value="accent" className="bg-agy-surface">
                          Accent champagne (chữ màu nút Save)
                        </option>
                        <option value="coastal" className="bg-agy-surface">
                          Coastal teal
                        </option>
                        <option value="zinc" className="bg-agy-surface">
                          Zinc bright (neutral)
                        </option>
                        <option value="custom" className="bg-agy-surface">
                          Custom… (tự chọn màu chữ)
                        </option>
                      </select>
                      <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-400" />
                    </div>
                    {inlineCodeColor === "custom" && (
                      <div className="flex items-center gap-2">
                        <input
                          type="color"
                          value={
                            /^#[0-9a-fA-F]{6}$/.test(inlineCodeCustomColor)
                              ? inlineCodeCustomColor
                              : "#cabca5"
                          }
                          onChange={(e) => setInlineCodeCustomColor(e.target.value)}
                          aria-label="Custom inline code chip color"
                          className="w-9 h-9 shrink-0 rounded-lg border border-white/[0.12] bg-agy-surface cursor-pointer p-0.5"
                        />
                        <input
                          spellCheck={false}
                          autoComplete="off"
                          value={inlineCodeCustomColor}
                          onChange={(e) => {
                            const v = e.target.value.trim();
                            if (/^#[0-9a-fA-F]{0,6}$/.test(v)) setInlineCodeCustomColor(v);
                          }}
                          onBlur={() => {
                            if (!/^#[0-9a-fA-F]{6}$/.test(inlineCodeCustomColor)) {
                              setInlineCodeCustomColor("#cabca5");
                            }
                          }}
                          aria-label="Custom chip color hex"
                          className="w-28 bg-agy-surface border border-white/[0.09] rounded-lg px-2 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                        />
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-500">
                      <span>Màu chip inline code trong tin nhắn chat. Lưu cùng Global.</span>
                      <span
                        className={`px-1.5 py-[0.5px] rounded-[5px] font-mono text-[11.5px] shrink-0 ${
                          inlineCodeColor === "coastal"
                            ? "text-coastal-300 bg-coastal-500/12"
                            : inlineCodeColor === "zinc"
                              ? "text-zinc-200 bg-white/[0.06]"
                              : inlineCodeColor === "amber"
                                ? "text-agy-bronze bg-agy-bronze/10"
                                : inlineCodeColor === "accent"
                                  ? "text-amber-300 bg-amber-300/12"
                                  : ""
                        }`}
                        style={
                          inlineCodeColor === "custom"
                            ? {
                                color: chipFgFor(
                                  /^#[0-9a-fA-F]{6}$/.test(inlineCodeCustomColor)
                                    ? inlineCodeCustomColor
                                    : "#cabca5",
                                ),
                                backgroundColor: `${
                                  /^#[0-9a-fA-F]{6}$/.test(inlineCodeCustomColor)
                                    ? inlineCodeCustomColor
                                    : "#cabca5"
                                }1f`,
                              }
                            : undefined
                        }
                      >
                        queue_updated
                      </span>
                    </div>
                  </div>

                </div>

                {/* Per-provider concurrency limits */}
                <div className="rounded-xl bg-agy-surface/60 border border-white/[0.07] p-3.5 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="text-xs font-medium text-zinc-200">
                      Max Concurrent Turns (theo Provider)
                    </span>
                    <span className="text-[11px] text-zinc-500">
                      Độc lập từng provider — không chặn chéo nhau
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                    {sortItemsByProviderOrder(
                      [
                        {
                          key: "agy-acp" as ConcurrencyProviderKey,
                          label: "Antigravity",
                          hint: "Mặc định 4 · Google ACP",
                        },
                        {
                          key: "codex-openai" as ConcurrencyProviderKey,
                          label: "Codex",
                          hint: "Mặc định 4 · ChatGPT / OpenAI",
                        },
                        {
                          key: "claude-code" as ConcurrencyProviderKey,
                          label: "Anthropic Compat",
                          hint: "Mặc định 4 · Claude Code CLI · Đa profile",
                        },
                        {
                          key: "codex" as ConcurrencyProviderKey,
                          label: "OpenAI Compat",
                          hint: "Mặc định 2 · Codex CLI · Đa profile",
                        },
                      ] as const,
                      providerOrder,
                      (item) => item.key,
                    ).map((item) => (
                      <div key={item.key} className="space-y-1">
                        <label
                          htmlFor={`concurrency-${item.key}`}
                          className="flex items-center gap-1.5 text-[11.5px] font-medium text-zinc-200"
                        >
                          <DefaultProviderLogo adapterId={item.key} className="size-3.5 shrink-0" />
                          <span>{item.label}</span>
                        </label>
                        <input
                          inputMode="numeric"
                          id={`concurrency-${item.key}`}
                          type="number"
                          min={1}
                          max={16}
                          value={providerLimits[item.key]}
                          onChange={(e) => {
                            const raw = Number(e.target.value);
                            setProviderLimits((prev) => ({
                              ...prev,
                              [item.key]: Number.isFinite(raw) ? raw : prev[item.key],
                            }));
                          }}
                          onBlur={() =>
                            setProviderLimits((prev) => ({
                              ...prev,
                              [item.key]: Math.max(
                                1,
                                Math.min(
                                  16,
                                  Math.round(
                                    prev[item.key] ||
                                      DEFAULT_PROVIDER_CONCURRENCY_LIMITS[item.key],
                                  ),
                                ),
                              ),
                            }))
                          }
                          className="tabular-nums w-full bg-agy-canvas border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                        />
                        <p className="text-[10.5px] text-zinc-500">{item.hint}</p>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor={promptId} className="text-xs font-medium text-zinc-200">
                      Global System Prompt
                    </label>
                    <span className="tabular-nums text-[11px] font-mono text-zinc-500">
                      {systemPrompt.length.toLocaleString()} chars
                    </span>
                  </div>
                  <textarea
                    id={promptId}
                    rows={9}
                    value={systemPrompt}
                    onChange={(e) => setSystemPrompt(e.target.value)}
                    placeholder="Ví dụ: Luôn trả lời ngắn gọn bằng tiếng Việt, ưu tiên kiểm chứng bằng test trước khi báo xong…"
                    className="w-full resize-y bg-agy-surface border border-white/[0.09] rounded-xl px-3.5 py-2.5 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 leading-relaxed"
                  />
                  <p className="text-[11px] text-zinc-500 leading-relaxed">
                    Tự động nạp vào <code className="font-mono text-zinc-300">developer_instructions</code> (Codex / OpenAI Compat) hoặc <code className="font-mono text-zinc-300">--append-system-prompt</code> (Anthropic Compat) cho tất cả cuộc hội thoại và các Project chưa ghi đè riêng.
                  </p>
                </div>
              </div>
            )}

            {(globalSubTab === "providers" || globalSubTab === "runtime") && (
              <RuntimeSettingsTab
                view={globalSubTab === "providers" ? "providers" : "runtime"}
                activeProvider={focusedProvider}
                onActiveProviderChange={setFocusedProvider}
                settings={settings}
                onSettingsChange={setSettings}
                adapters={adapters}
                models={models}
                nightDiscountActive={nightDiscountActive}
                onRefreshModels={onRefreshModels}
                codexOpenAiStatus={codexOpenAiStatus}
                codexOpenAiStatusLoading={codexOpenAiStatusLoading}
                onRefreshCodexOpenAiStatus={onRefreshCodexOpenAiStatus}
                codexOpenAiQuotaLoading={codexOpenAiQuotaLoading}
                onRefreshCodexOpenAiQuota={onRefreshCodexOpenAiQuota}
                onCodexOpenAiStatusChange={onCodexOpenAiStatusChange}
                agyStatus={agyStatus}
                agyStatusLoading={agyStatusLoading}
                onAgyHubChanged={onAgyHubChanged}
                onAgyOrchestratorChanged={onAgyOrchestratorChanged}
                claudeCodeStatus={claudeCodeStatus}
                claudeCodeLoading={claudeCodeStatusLoading}
                onRefreshClaudeCode={onRefreshClaudeCodeStatus}
                claudeCodeQuotaLoading={claudeCodeQuotaLoading}
                onRefreshClaudeCodeQuota={onRefreshClaudeCodeQuota}
                onClaudeCodeStatusChange={onClaudeCodeStatusChange}
                openAiCompatStatus={openAiCompatStatus}
                openAiCompatLoading={openAiCompatStatusLoading}
                onRefreshOpenAiCompat={onRefreshOpenAiCompatStatus}
                openAiCompatQuotaLoading={openAiCompatQuotaLoading}
                onRefreshOpenAiCompatQuota={onRefreshOpenAiCompatQuota}
                onOpenAiCompatStatusChange={onOpenAiCompatStatusChange}
                onSaved={onSaved}
                onToast={onToast}
              />
            )}

            {globalSubTab === "skills" && (
              <SkillsSettingsTab
                scope="global"
                skills={globalSkills}
                skillsDir={globalSkillsDir}
                loading={loadingGlobalExtensions}
                onRefresh={() => loadGlobalExtensions(true)}
                onUpdated={async () => {
                  await loadGlobalExtensions(true);
                  onExtensionsChanged?.();
                }}
                onToast={onToast}
              />
            )}

            {globalSubTab === "rules" && (
              <RulesSettingsTab
                scope="global"
                rules={globalRules}
                rulesDir={globalRulesDir}
                loading={loadingGlobalExtensions}
                onRefresh={() => loadGlobalExtensions(true)}
                onUpdated={async () => {
                  await loadGlobalExtensions(true);
                  onExtensionsChanged?.();
                }}
                onToast={onToast}
              />
            )}

            {globalSubTab === "mcp" && (
              <McpSettingsTab
                scope="global"
                embedded
                mcpServers={mcpServers}
                rawJson={globalMcpRawJson}
                secrets={globalMcpSecrets}
                inheritedSecretKeys={[]}
                loading={loadingGlobalExtensions}
                onRefresh={() => loadGlobalExtensions(true)}
                onUpdated={async () => {
                  loadedNodeExtensionsIdRef.current = null;
                  loadedProjectExtensionsIdRef.current = null;
                  await loadGlobalExtensions(true);
                  onExtensionsChanged?.();
                }}
                onToast={onToast}
              />
            )}
          </div>
        )}

        {/* TAB 2: PROJECTS (INHERIT GLOBAL OR OVERRIDE) */}
        {activeTab === "projects" && (
          <div className="space-y-3">
            {projects.length === 0 ? (
              <div className="py-10 text-center text-xs text-zinc-500">
                Chưa có project. Thêm ở sidebar để cấu hình riêng.
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="inline-flex items-center gap-2 min-w-0">
                    <FolderGit2 aria-hidden="true" className="w-4 h-4 text-amber-400 shrink-0" />
                    <div className="relative inline-flex min-w-0">
                      <select
                        aria-label="Project"
                        value={selectedProject?.id ?? ""}
                        onChange={(e) => setSelectedProjectId(e.target.value)}
                        title={selectedProject?.path}
                        className="min-w-0 max-w-64 sm:max-w-72 appearance-none bg-agy-surface border border-white/[0.09] rounded-full pl-3 pr-8 py-1.5 text-xs font-medium text-zinc-100 cursor-pointer focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 [color-scheme:dark]"
                      >
                        {projects.map((p) => (
                          <option key={p.id} value={p.id} className="bg-agy-surface">
                            {p.name}
                          </option>
                        ))}
                      </select>
                      <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
                    </div>
                  </div>

                  {selectedProject && (
                    <DomainSubTabs
                      idPrefix={projectId}
                      value={projectSubTab}
                      onChange={setProjectSubTab}
                      skillsCount={projectSkills.length}
                      rulesCount={projectRules.length}
                      mcpCount={projectMcpServers.length}
                    />
                  )}
                </div>

                {selectedProject && (
                  <div role="tabpanel" id={`${projectId}-panel-${projectSubTab}`} aria-labelledby={`${projectId}-tab-${projectSubTab}`} className="space-y-3">
                    {projectSubTab === "general" && (
                      <>
                        {/* Project Default Model */}
                        <div className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07] space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="text-xs font-semibold text-zinc-200 shrink-0">
                                Project Override
                              </span>
                              {projInheritModel ? (
                                <span
                                  title={projInheritedSummary.fullText}
                                  className="inline-flex items-center gap-1.5 text-[11px] font-mono text-zinc-100 px-2 py-0.5 rounded-full bg-zinc-700 truncate max-w-64"
                                >
                                  <DefaultProviderLogo
                                    adapterId={projInheritedSelection.adapterId}
                                    className="size-3.5 shrink-0"
                                  />
                                  <span className="truncate">{projInheritedSummary.fullText}</span>
                                </span>
                              ) : (
                                <span className="px-2 py-0.5 rounded-full bg-amber-400 text-zinc-950 text-[10px] font-mono font-medium">
                                  Custom
                                </span>
                              )}
                            </div>

                            <div className="inline-flex items-center gap-0.5 p-0.5 rounded-full bg-agy-sidebar border border-white/[0.06] text-[11px]">
                              <Button
                                variant="bare"
                                size="auto"
                                aria-pressed={projInheritModel}
                                onClick={() => setProjInheritModel(true)}
                                className={`min-h-8 sm:min-h-0 px-2.5 py-1 ${
                                  projInheritModel
                                    ? "bg-agy-elevated text-zinc-100"
                                    : "text-zinc-400 hover:text-zinc-200"
                                }`}
                              >
                                Inherit
                              </Button>
                              <Button
                                variant="bare"
                                size="auto"
                                aria-pressed={!projInheritModel}
                                onClick={() => {
                                  if (projInheritModel) {
                                    setProjModelSelection({
                                      adapterId: projInheritedSelection.adapterId,
                                      model: projInheritedSelection.model,
                                      thinkingLevel: projInheritedSelection.thinkingLevel,
                                    });
                                  }
                                  setProjInheritModel(false);
                                }}
                                className={`min-h-8 sm:min-h-0 px-2.5 py-1 ${
                                  !projInheritModel
                                    ? "bg-agy-elevated text-zinc-100"
                                    : "text-zinc-400 hover:text-zinc-200"
                                }`}
                              >
                                Custom
                              </Button>
                            </div>
                          </div>

                          {!projInheritModel && (
                            <DefaultModelPicker
                              value={projModelSelection}
                              catalog={providerModelsCatalog}
                              onChange={setProjModelSelection}
                              variant="card"
                              loadingProviders={providersLoading}
                              ariaLabelPrefix="Project default"
                            />
                          )}
                        </div>

                        {/* Project System Prompt */}
                        <div className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07] space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <label className="flex items-center gap-2 cursor-pointer select-none">
                                <input
                                  type="checkbox"
                                  checked={projInheritPrompt}
                                  onChange={(e) => setProjInheritPrompt(e.target.checked)}
                                  className="w-4 h-4 sm:w-3.5 sm:h-3.5 accent-amber-500 cursor-pointer"
                                />
                                <span className="text-xs font-semibold text-zinc-200">
                                  Kế thừa Global System Prompt
                                </span>
                              </label>
                              <span
                                className={`inline-flex items-center gap-1.5 text-[10px] font-mono font-medium px-2 py-0.5 rounded-full ${
                                  projComposedPrompt
                                    ? projInheritPrompt && projPromptOverride.trim()
                                      ? "bg-amber-400 text-zinc-950"
                                      : projInheritPrompt
                                        ? "bg-zinc-700 text-zinc-100"
                                        : "bg-amber-400 text-zinc-950"
                                    : "bg-rose-500 text-white"
                                }`}
                              >
                                <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
                                {projInheritPrompt
                                  ? projPromptOverride.trim()
                                    ? "Global + Project"
                                    : "Chỉ Global"
                                  : projPromptOverride.trim()
                                    ? "Chỉ Project"
                                    : "Không gửi prompt"}
                              </span>
                            </div>

                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setProjPromptOverride("")}
                              disabled={!projPromptOverride}
                              className="h-7 px-2 gap-1 text-[11px]"
                            >
                              <RotateCcw aria-hidden="true" className="w-3 h-3" />
                              <span>Clear</span>
                            </Button>
                          </div>

                          <textarea
                            aria-label="Project system prompt"
                            rows={4}
                            value={projPromptOverride}
                            onChange={(e) => setProjPromptOverride(e.target.value)}
                            placeholder={`Prompt riêng cho ${selectedProject.name}…`}
                            className="w-full resize-y bg-agy-canvas border border-white/[0.09] rounded-lg px-3 py-2 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 leading-relaxed"
                          />

                          <div className="rounded-lg bg-agy-code/60 border border-white/[0.06] px-2.5 py-2">
                            <div className="text-[10px] font-mono text-zinc-500 mb-0.5">
                              Effective prompt ({projComposedPrompt.length.toLocaleString()} chars)
                            </div>
                            <pre className="text-[10.5px] font-mono text-zinc-400 whitespace-pre-wrap break-words max-h-24 overflow-y-auto overscroll-contain">
                              {projComposedPrompt || "(trống)"}
                            </pre>
                          </div>
                        </div>
                      </>
                    )}

                    {projectSubTab === "skills" && (
                      <div className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07]">
                        <SkillsSettingsTab
                          scope="project"
                          projectId={selectedProject.id}
                          embedded
                          skills={projectSkills}
                          skillsDir={projectSkillsDir}
                          skillsError={projectSkillsError}
                          loading={loadingProjectExtensions}
                          onRefresh={() => loadProjectExtensions(selectedProject.id, true)}
                          onUpdated={async () => {
                            await loadProjectExtensions(selectedProject.id, true);
                            onExtensionsChanged?.();
                          }}
                          onToast={onToast}
                        />
                      </div>
                    )}

                    {projectSubTab === "rules" && (
                      <div className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07]">
                        <RulesSettingsTab
                          scope="project"
                          projectId={selectedProject.id}
                          embedded
                          rules={projectRules}
                          rulesDir={projectRulesDir}
                          rulesError={projectRulesError}
                          loading={loadingProjectExtensions}
                          onRefresh={() => loadProjectExtensions(selectedProject.id, true)}
                          onUpdated={async () => {
                            await loadProjectExtensions(selectedProject.id, true);
                            onExtensionsChanged?.();
                          }}
                          onToast={onToast}
                        />
                      </div>
                    )}

                    {projectSubTab === "mcp" && (
                      <div className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07]">
                        <McpSettingsTab
                          scope="project"
                          projectId={selectedProject.id}
                          nodeId={selectedProject.nodeId ?? undefined}
                          embedded
                          mcpServers={projectMcpServers}
                          rawJson={projectMcpRawJson}
                          secrets={projectMcpSecrets}
                          inheritedSecretKeys={projectMcpInheritedSecretKeys}
                          projectMcpFiles={projectMcpFiles}
                          projectMcpError={projectMcpError}
                          loading={loadingProjectExtensions}
                          onRefresh={() => loadProjectExtensions(selectedProject.id, true)}
                          onUpdated={async () => {
                            await loadProjectExtensions(selectedProject.id, true);
                            onExtensionsChanged?.();
                          }}
                          onToast={onToast}
                        />
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* TAB: NODES — middle layer of global > node > project */}
        {activeTab === "nodes" && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2.5 px-3 py-2 rounded-xl bg-agy-surface/70 border border-white/[0.07] min-w-0 flex-1">
                <Server aria-hidden="true" className="w-4 h-4 text-amber-400 shrink-0" />
                <span className="text-xs font-medium text-zinc-300 shrink-0">Node</span>
                <div className="relative flex-1 min-w-0 sm:max-w-72">
                  <select
                    aria-label="Node"
                    value={selectedNode?.id ?? ""}
                    onChange={(e) => setSelectedNodeId(e.target.value)}
                    className="w-full appearance-none bg-agy-surface border border-white/[0.09] rounded-full pl-3 pr-8 py-1.5 text-xs font-medium text-zinc-100 cursor-pointer focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 [color-scheme:dark]"
                  >
                    {nodes.map((n) => (
                      <option key={n.id} value={n.id} className="bg-agy-surface">
                        {n.name}
                        {n.online ? "" : " (offline)"}
                      </option>
                    ))}
                  </select>
                  <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-zinc-400" />
                </div>
                {selectedNode && (
                  <span className="inline-flex items-center gap-1.5 ml-auto text-[11px] font-mono text-zinc-500 shrink-0">
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        selectedNode.online ? "bg-emerald-400" : "bg-zinc-600"
                      }`}
                    />
                    {selectedNode.online ? "online" : "offline"}
                    {selectedNode.platform ? ` · ${selectedNode.platform}` : ""}
                    {selectedNode.version ? ` · ${selectedNode.version}` : ""}
                  </span>
                )}
              </div>

              {selectedNode && (
                <DomainSubTabs
                  idPrefix={nodeIdPrefix}
                  value={nodeSubTab}
                  onChange={setNodeSubTab}
                  showSkillsRules={false}
                  mcpCount={nodeMcpServers.length}
                />
              )}
            </div>
            {selectedNode && nodeSubTab === "general" && (
              <div role="tabpanel" id={`${nodeIdPrefix}-panel-${nodeSubTab}`} aria-labelledby={`${nodeIdPrefix}-tab-${nodeSubTab}`} className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)] gap-3">
                {/* Left: model override + node facts */}
                <div className="flex flex-col gap-3">
                <div className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07] space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-xs font-semibold text-zinc-200 shrink-0">
                        Model mặc định của node
                      </span>
                      {nodeInheritModel && (
                        <span
                          title={globalDefaultSummary.fullText}
                          className="inline-flex items-center gap-1.5 text-[11px] text-zinc-400 truncate max-w-52"
                        >
                          <DefaultProviderLogo
                            adapterId={defaultSelection.adapterId}
                            className="size-3.5 shrink-0"
                          />
                          <span className="truncate">Đang dùng: {globalDefaultSummary.fullText}</span>
                        </span>
                      )}
                    </div>

                    <div className="inline-flex items-center gap-0.5 p-0.5 rounded-full bg-agy-sidebar border border-white/[0.06] text-[11px]">
                      <Button
                        variant="bare"
                        size="auto"
                        aria-pressed={nodeInheritModel}
                        onClick={() => setNodeInheritModel(true)}
                        className={`min-h-8 sm:min-h-0 px-2.5 py-1 ${
                          nodeInheritModel
                            ? "bg-agy-elevated text-zinc-100"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        Kế thừa
                      </Button>
                      <Button
                        variant="bare"
                        size="auto"
                        aria-pressed={!nodeInheritModel}
                        onClick={() => {
                          if (nodeInheritModel) {
                            setNodeModelSelection(defaultSelection);
                          }
                          setNodeInheritModel(false);
                        }}
                        className={`min-h-8 sm:min-h-0 px-2.5 py-1 ${
                          !nodeInheritModel
                            ? "bg-agy-elevated text-zinc-100"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        Tùy chỉnh
                      </Button>
                    </div>
                  </div>

                  {!nodeInheritModel && (
                    <DefaultModelPicker
                      value={nodeModelSelection}
                      catalog={providerModelsCatalog}
                      onChange={setNodeModelSelection}
                      variant="card"
                      loadingProviders={providersLoading}
                      ariaLabelPrefix="Node default"
                    />
                  )}
                </div>

                {/* Node facts */}
                <details className="group p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07]">
                  <summary className="flex items-center gap-2 cursor-pointer list-none [&::-webkit-details-marker]:hidden text-xs font-medium text-zinc-300">
                    <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 transition-transform group-open:rotate-180" />
                    Thông tin node
                    <span className="ml-auto text-[11px] font-mono text-zinc-500 truncate">
                      {selectedNode.hostname ?? selectedNode.id}
                      {selectedNode.localIps?.[0] ? ` · ${selectedNode.localIps[0]}` : ""}
                    </span>
                  </summary>
                  <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px] font-mono">
                    <dt className="text-zinc-500">id</dt>
                    <dd className="text-zinc-300 truncate">{selectedNode.id}</dd>
                    <dt className="text-zinc-500">host</dt>
                    <dd className="text-zinc-300 truncate">{selectedNode.hostname ?? "—"}</dd>
                    {selectedNode.sshUser && (
                      <>
                        <dt className="text-zinc-500">ssh</dt>
                        <dd className="text-zinc-300 truncate">
                          {selectedNode.sshUser}:{selectedNode.sshPort ?? 22}
                        </dd>
                      </>
                    )}
                    {selectedNode.localIps && selectedNode.localIps.length > 0 && (
                      <>
                        <dt className="text-zinc-500">ip</dt>
                        <dd className="text-zinc-300 truncate">
                          {selectedNode.localIps.join(", ")}
                        </dd>
                      </>
                    )}
                    <dt className="text-zinc-500">seen</dt>
                    <dd className="text-zinc-300">
                      {selectedNode.lastSeenAt
                        ? new Date(selectedNode.lastSeenAt).toLocaleString()
                        : "—"}
                    </dd>
                  </dl>
                </details>
                </div>

                {/* Right: system prompt + advanced */}
                <div className="flex flex-col gap-3">

                <div className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07] space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="flex items-center gap-2 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={nodeInheritPrompt}
                        onChange={(e) => setNodeInheritPrompt(e.target.checked)}
                        className="w-4 h-4 sm:w-3.5 sm:h-3.5 accent-amber-500 cursor-pointer"
                      />
                      <span className="text-xs font-semibold text-zinc-200">
                        Kế thừa Global System Prompt
                      </span>
                    </label>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setNodePromptOverride("")}
                      disabled={!nodePromptOverride}
                      className="h-7 px-2 gap-1 text-[11px]"
                    >
                      <RotateCcw aria-hidden="true" className="w-3 h-3" />
                      <span>Xóa</span>
                    </Button>
                  </div>

                  <textarea
                    aria-label="Node system prompt"
                    value={nodePromptOverride}
                    onChange={(e) => setNodePromptOverride(e.target.value)}
                    rows={5}
                    placeholder={`Prompt riêng cho node ${selectedNode.name}…`}
                    className="w-full min-h-24 max-h-48 resize-y bg-agy-canvas border border-white/[0.09] rounded-lg px-3 py-2 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 leading-relaxed"
                  />

                  <details className="group rounded-lg bg-agy-code/60 border border-white/[0.06] overflow-hidden">
                    <summary className="flex items-center gap-2 px-2.5 py-1.5 cursor-pointer list-none [&::-webkit-details-marker]:hidden text-[11px] text-zinc-400 hover:text-zinc-200">
                      <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 transition-transform group-open:rotate-180" />
                      Prompt hiệu lực
                      <span className="ml-auto font-mono text-[10px] text-zinc-500">
                        {nodeComposedPrompt.length.toLocaleString()} ký tự
                      </span>
                    </summary>
                    <pre className="px-2.5 py-2 border-t border-white/[0.05] text-[10.5px] font-mono text-zinc-400 whitespace-pre-wrap break-words max-h-44 overflow-y-auto overscroll-contain">
                      {nodeComposedPrompt || "(trống)"}
                    </pre>
                  </details>
                </div>

                {/* Per-node Antigravity CLI (agy acp) binary override */}
                <details className="group p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07]">
                  <summary className="flex items-center gap-2 cursor-pointer list-none [&::-webkit-details-marker]:hidden text-xs font-medium text-zinc-300">
                    <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 transition-transform group-open:rotate-180" />
                    Nâng cao
                    <span className="ml-auto text-[11px] font-mono text-zinc-500 truncate">
                      Antigravity CLI binary: {nodeAgyBinary || "agy (PATH)"}
                    </span>
                  </summary>
                  <div className="mt-2 space-y-2">
                    <div className="text-xs font-medium text-zinc-200 flex items-center gap-1.5">
                      <Sparkles aria-hidden="true" className="w-3.5 h-3.5 text-agy-secondary" />
                      <span>Antigravity CLI binary (`agy acp`)</span>
                    </div>
                    <p className="text-[11px] text-zinc-500 mt-0.5">
                      Tuỳ chọn đường dẫn binary <code className="font-mono text-zinc-300">agy</code> trên node này (để trống = dùng{" "}
                      <code className="font-mono text-zinc-300">agy</code> trên PATH). Antigravity chạy native trên máy này (Strict Thin Client — không inject system prompt hay MCP từ Hub).
                    </p>
                  <input
                    spellCheck={false}
                    autoComplete="off"
                    aria-label="Đường dẫn agy binary"
                    type="text"
                    value={nodeAgyBinary}
                    onChange={(e) => setNodeAgyBinary(e.target.value)}
                    placeholder="agy (mặc định theo PATH của node)"
                    className="w-full bg-agy-canvas border border-white/[0.09] rounded-lg px-3 py-2 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-agy-accent/50"
                  />
                  </div>
                </details>
                </div>
              </div>
            )}

            {selectedNode && nodeSubTab === "mcp" && (
              <div role="tabpanel" id={`${nodeIdPrefix}-panel-${nodeSubTab}`} aria-labelledby={`${nodeIdPrefix}-tab-${nodeSubTab}`} className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07]">
                <McpSettingsTab
                  scope="node"
                  nodeId={selectedNode.id}
                  nodeName={selectedNode.name}
                  embedded
                  mcpServers={nodeMcpServers}
                  rawJson={nodeMcpRawJson}
                  secrets={nodeMcpSecrets}
                  inheritedSecretKeys={nodeMcpInheritedSecretKeys}
                  loading={loadingNodeExtensions}
                  onRefresh={() => loadNodeExtensions(selectedNode.id, true)}
                  onUpdated={async () => {
                    loadedProjectExtensionsIdRef.current = null;
                    await loadNodeExtensions(selectedNode.id, true);
                    onExtensionsChanged?.();
                  }}
                  onToast={onToast}
                />
              </div>
            )}
          </div>
        )}

        {activeTab === "hq" && (
          <HqSettingsTab
            projects={projects}
            nodes={nodes}
            activeNodeId={selectedNode?.id ?? nodes[0]?.id ?? null}
            onOpenDevOps={
              onOpenDevOps
                ? () => {
                    onClose();
                    onOpenDevOps();
                  }
                : undefined
            }
            onToast={onToast}
          />
        )}
        {activeTab === "notifications" && <NotificationsSettingsTab onToast={onToast} />}
        {activeTab === "tts" && <TtsSettingsTab onToast={onToast} />}
        {activeTab === "mobile" && <AndroidAppSettingsTab onToast={onToast} />}
      </div>

      {/* Footer */}
      <div className="px-4 sm:px-5 py-3.5 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-2 bg-agy-sidebar/50 shrink-0">
        <span className="text-[11px] text-zinc-500 truncate">
          {activeTab === "projects" && selectedProject
            ? projectSubTab === "general"
              ? `Đang chỉnh sửa cấp Project: ${selectedProject.name}`
              : "Thay đổi được lưu ngay"
            : activeTab === "nodes" && selectedNode
              ? nodeSubTab === "general"
                ? `Đang chỉnh sửa cấp Node: ${selectedNode.name}`
                : "Thay đổi được lưu ngay"
              : activeTab === "global" && globalSubTab === "providers"
                ? "Lưu trong từng mục"
                : activeTab === "global" && globalSubTab === "runtime"
                  ? "Thay đổi được lưu ngay"
                  : activeTab === "global" && globalSubTab !== "general"
                    ? "Thay đổi được lưu ngay"
                : activeTab === "observability"
                  ? "Observability & LLM wire — chỉ đọc"
                  : activeTab === "hq"
                    ? "Cấu hình @devops, Runbooks & Project Write Locks (lưu trong từng mục)"
                    : activeTab === "tts"
                      ? "Voice / Text-to-Speech (lưu trong từng mục)"
                      : activeTab === "notifications" || activeTab === "mobile"
                        ? "Thông báo & ứng dụng Android"
                        : "Đang chỉnh sửa cấp Global"}
        </span>
        <div className="flex items-center gap-2 shrink-0 ml-auto">
          <Button variant="secondary" size="md" onClick={onClose}>
            Close
          </Button>
          {activeTab === "projects" ? (
            projectSubTab === "general" ? (
              <Button
                variant="primary"
                size="md"
                disabled={saving || !selectedProject}
                onClick={() => void handleSaveProject()}
                className="gap-1.5 font-semibold"
              >
                <Save aria-hidden="true" className="w-3.5 h-3.5" />
                <span>{saving ? "Saving…" : "Save Project Settings"}</span>
              </Button>
            ) : null
          ) : activeTab === "nodes" ? (
            nodeSubTab === "general" ? (
              <Button
                variant="primary"
                size="md"
                disabled={saving || !selectedNode}
                onClick={() => void handleSaveNode()}
                className="gap-1.5 font-semibold"
              >
                <Save aria-hidden="true" className="w-3.5 h-3.5" />
                <span>{saving ? "Saving…" : "Save Node Settings"}</span>
              </Button>
            ) : null
          ) : (activeTab === "global" && globalSubTab !== "general") ||
            activeTab === "observability" ||
            activeTab === "hq" ||
            activeTab === "notifications" ||
            activeTab === "tts" ||
            activeTab === "mobile" ? null : (
            <Button
              variant="primary"
              size="md"
              disabled={saving}
              onClick={() => void handleSaveGlobal()}
              className="gap-1.5 font-semibold"
            >
              <Save aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{saving ? "Saving…" : "Save Global Settings"}</span>
            </Button>
          )}
        </div>
      </div>
    </ModalShell>
  );
}
