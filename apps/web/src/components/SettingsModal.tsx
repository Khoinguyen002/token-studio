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
  type ProjectRecord,
  type PublicMcpSecretEntry,
  type PublicMcpServerConfig,
  type RemoteNodeSummary,
  type ResolvedProviderConcurrencyLimits,
  type TokenPlanModel,
} from "@studio/protocol";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bell,
  BookOpen,
  Cpu,
  FolderGit2,
  Globe,
  GripVertical,
  ListChecks,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ScrollText,
  Search,
  Server,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { api, type SettingsResponse } from "../lib/api";
import {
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
import { DefaultModelPicker, DefaultProviderLogo } from "./DefaultModelPicker";
import { McpSettingsTab, RulesSettingsTab, SkillsSettingsTab } from "./ExtensionsSettingsTabs";
import { ModalShell } from "./ModalShell";
import { NotificationsSettingsTab } from "./NotificationsSettingsTab";
import { RuntimeSettingsTab } from "./RuntimeSettingsTab";
import type { NotifyFn } from "./ToastViewport";
import { Button } from "./ui/Button";

const LogInspectorModal = lazyWithRetry(() =>
  import("./LogInspectorModal").then((m) => ({ default: m.LogInspectorModal })),
);

export type SettingsDomainSubTab = "general" | "runtime" | "skills" | "rules" | "mcp";

export type SettingsTab =
  | "global"
  | "projects"
  | "models"
  | "observability"
  | "notifications"
  | "mobile"
  | "nodes";

interface SettingsModalProps {
  open: boolean;
  initialTab?: SettingsTab;
  initialSubTab?: SettingsDomainSubTab;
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
  onClaudeCodeStatusChange?: (status: ClaudeCodeStatus) => void;
  nightDiscountActive: boolean;
  onRefreshModels?: () => Promise<void>;
  onExtensionsChanged?: () => void;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onToast: NotifyFn;
}

function DomainSubTabs({
  value,
  onChange,
  skillsCount = 0,
  rulesCount = 0,
  mcpCount = 0,
  showRuntime = false,
  showSkillsRules = true,
}: {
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
    ...(showRuntime ? [{ id: "runtime" as const, label: "Runtime", icon: Cpu }] : []),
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
    <div
      role="tablist"
      aria-label="Domain sections"
      className="inline-flex max-w-full items-center gap-0.5 p-1 rounded-full bg-agy-sidebar border border-white/[0.06] overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {items.map((item) => {
        const Icon = item.icon;
        const active = value === item.id;
        return (
          <Button
            key={item.id}
            role="tab"
            variant="bare"
            size="auto"
            aria-selected={active}
            onClick={() => onChange(item.id)}
            className={`min-h-8 sm:min-h-0 px-2.5 py-1 shrink-0 text-xs gap-1.5 ${
              active
                ? "bg-agy-elevated text-zinc-100 shadow-xs"
                : "text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.03]"
            }`}
          >
            <Icon className={`w-3.5 h-3.5 ${active ? "text-amber-400" : "text-zinc-500"}`} />
            <span>{item.label}</span>
            {item.badge && (
              <span className="text-[10px] font-mono px-1.5 py-px rounded-full bg-white/[0.06] text-zinc-400">
                {item.badge}
              </span>
            )}
          </Button>
        );
      })}
    </div>
  );
}

/** Chip text color for a picked hue: keep it if readable on dark, lift if too dark. */
function chipFgFor(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
  return lum > 0.35 ? hex : `color-mix(in srgb, ${hex} 45%, white)`;
}

interface DragPayload {
  id: string;
  from: "left" | "right";
}

interface DropIndicator {
  targetId: string;
  position: "before" | "after";
}

export function SettingsModal({
  open,
  initialTab = "global",
  initialSubTab = "general",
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
  onClaudeCodeStatusChange,
  nightDiscountActive,
  onRefreshModels,
  onExtensionsChanged,
  onClose,
  onSaved,
  onToast,
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [globalSubTab, setGlobalSubTab] = useState<SettingsDomainSubTab>("general");
  const [nodeSubTab, setNodeSubTab] = useState<SettingsDomainSubTab>("general");
  const [projectSubTab, setProjectSubTab] = useState<SettingsDomainSubTab>("general");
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

  // Tabs rail behaves like a slider: drag with mouse, swipe on touch, wheel scroll.
  const railRef = useRef<HTMLDivElement>(null);
  const railDragRef = useRef({ down: false, moved: false, startX: 0, startLeft: 0 });
  const railCenteredRef = useRef(false);
  const [railEdges, setRailEdges] = useState({ left: false, right: false });
  const syncRailEdges = useCallback(() => {
    const el = railRef.current;
    if (!el) return;
    const max = el.scrollWidth - el.clientWidth;
    setRailEdges({ left: el.scrollLeft > 4, right: max > 4 && el.scrollLeft < max - 4 });
  }, []);
  useEffect(() => {
    const el = railRef.current;
    if (!el || !open) return;
    const ro = new ResizeObserver(syncRailEdges);
    ro.observe(el);
    syncRailEdges();
    return () => ro.disconnect();
  }, [open, syncRailEdges]);
  useEffect(() => {
    if (!open) {
      railCenteredRef.current = false;
      return;
    }
    const rail = railRef.current;
    if (!rail) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // First centring happens while the sheet is still animating in -> jump.
    // Later tab switches glide so the rail tracks the selection.
    const behavior: ScrollBehavior = !railCenteredRef.current || reduced ? "auto" : "smooth";
    railCenteredRef.current = true;
    rail
      .querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
      ?.scrollIntoView({ behavior, inline: "center", block: "nearest" });
    syncRailEdges();
  }, [open, activeTab, syncRailEdges]);
  const onRailPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "touch" || e.button !== 0) return;
    const el = railRef.current;
    if (!el) return;
    railDragRef.current = { down: true, moved: false, startX: e.clientX, startLeft: el.scrollLeft };
  };
  const onRailPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const s = railDragRef.current;
    const el = railRef.current;
    if (!s.down || !el) return;
    const dx = e.clientX - s.startX;
    if (!s.moved && Math.abs(dx) < 5) return;
    if (!s.moved) {
      s.moved = true;
      el.setPointerCapture?.(e.pointerId);
    }
    el.scrollLeft = s.startLeft - dx;
  };
  const endRailDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const el = railRef.current;
    railDragRef.current.down = false;
    if (el?.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
  };

  // Global draft state
  const [defaultSelection, setDefaultSelection] = useState<DefaultModelSelection>({
    adapterId: "codex",
    model: "glm-5.3",
    thinkingLevel: null,
  });
  const [systemPrompt, setSystemPrompt] = useState("");
  const [providerLimits, setProviderLimits] = useState<ResolvedProviderConcurrencyLimits>({
    ...DEFAULT_PROVIDER_CONCURRENCY_LIMITS,
  });

  // Transfer table state for Visible Models (ordered)
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [leftSearch, setLeftSearch] = useState("");
  const dragRef = useRef<DragPayload | null>(null);
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dropIndicator, setDropIndicator] = useState<DropIndicator | null>(null);
  const [overZone, setOverZone] = useState<"left" | "right" | null>(null);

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

  const modelById = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);
  const providerModelsCatalog = useMemo(
    () =>
      buildProviderModelsCatalog({
        tokenPlanModels: models,
        codexOpenAiStatus,
        agyStatus,
        claudeCodeStatus,
      }),
    [models, codexOpenAiStatus, agyStatus, claudeCodeStatus],
  );

  const loadGlobalExtensions = useCallback(async (refresh = false) => {
    setLoadingGlobalExtensions(true);
    try {
      const ext = await api.getExtensions({ refresh });
      setGlobalSkills(ext.skills.filter((s) => s.source === "global" || s.source === "builtin"));
      setGlobalSkillsDir(ext.globalSkillsDir);
      setGlobalRules(ext.rules.filter((r) => r.source === "global"));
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
  const modelsRef = useRef(models);
  modelsRef.current = models;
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
    setActiveTab(initialTab);
    setGlobalSubTab(initialTab === "global" ? initialSubTab : "general");
    setNodeSubTab(initialTab === "nodes" && initialSubTab === "mcp" ? "mcp" : "general");
    setProjectSubTab(
      initialTab === "projects" && initialSubTab !== "runtime" ? initialSubTab : "general",
    );
    setLeftSearch("");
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
        const normAdapter = normalizeDefaultAdapter(s.defaultAdapter);
        setDefaultSelection({
          adapterId: normAdapter,
          model: s.defaultModel || "glm-5.3",
          thinkingLevel: normAdapter === "codex" ? null : (s.defaultThinkingLevel ?? null),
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
        const latestModels = modelsRef.current;
        if (s.enabledModels && s.enabledModels.length > 0) {
          const knownIds = new Set(latestModels.map((m) => m.id));
          const valid = s.enabledModels.filter((id) => knownIds.has(id));
          setSelectedIds(valid.length > 0 ? valid : latestModels.map((m) => m.id));
        } else {
          setSelectedIds(latestModels.map((m) => m.id));
        }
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
            thinkingLevel:
              projAdapter === "codex" ? null : (selectedProject.defaultThinkingLevel ?? null),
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
            thinkingLevel:
              nodeAdapter === "codex" ? null : (selectedNodeOv?.defaultThinkingLevel ?? null),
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

  // Transfer table derived lists
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectedModels = useMemo(
    () =>
      selectedIds
        .map((id) => modelById.get(id))
        .filter((m): m is TokenPlanModel => Boolean(m)),
    [selectedIds, modelById],
  );

  const availableModels = useMemo(() => {
    const q = leftSearch.trim().toLowerCase();
    return models.filter((m) => {
      if (selectedSet.has(m.id)) return false;
      if (!q) return true;
      return (
        m.label.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        m.vendor.toLowerCase().includes(q)
      );
    });
  }, [models, selectedSet, leftSearch]);

  const emptySelection = selectedModels.length === 0;
  const isDefaultAllOrder =
    selectedModels.length === models.length &&
    models.every((m, idx) => selectedModels[idx]?.id === m.id);

  const addModelAt = (id: string, targetId?: string, position: "before" | "after" = "after") => {
    setSelectedIds((prev) => {
      const next = prev.filter((item) => item !== id);
      if (!targetId) {
        next.push(id);
        return next;
      }
      const targetIdx = next.indexOf(targetId);
      if (targetIdx === -1) {
        next.push(id);
        return next;
      }
      const insertIdx = position === "before" ? targetIdx : targetIdx + 1;
      next.splice(insertIdx, 0, id);
      return next;
    });
  };

  const removeModel = (id: string) => {
    setSelectedIds((prev) => prev.filter((item) => item !== id));
  };

  const nudgeModel = (id: string, delta: -1 | 1) => {
    setSelectedIds((prev) => {
      const idx = prev.indexOf(id);
      if (idx === -1) return prev;
      const nextIdx = idx + delta;
      if (nextIdx < 0 || nextIdx >= prev.length) return prev;
      const copy = [...prev];
      const [moved] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, moved!);
      return copy;
    });
  };

  const clearDragState = () => {
    dragRef.current = null;
    setDraggingId(null);
    setDropIndicator(null);
    setOverZone(null);
  };

  const handleRefreshModels = async () => {
    if (!onRefreshModels || refreshingModels) return;
    setRefreshingModels(true);
    try {
      await onRefreshModels();
      onToast("Đã đồng bộ danh sách model mới nhất từ Alibaba Token Plan.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to refresh models", "error");
    } finally {
      setRefreshingModels(false);
    }
  };

  const handleRefreshAllProviders = async () => {
    setRefreshingModels(true);
    try {
      await Promise.all([
        onRefreshModels?.(),
        Promise.resolve(onRefreshCodexOpenAiStatus?.(true)),
        Promise.resolve(onRefreshAgyStatus?.(true)),
      ]);
      onToast("Đã đồng bộ danh sách model từ tất cả providers.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to refresh provider models", "error");
    } finally {
      setRefreshingModels(false);
    }
  };

  const handleSaveGlobal = async () => {
    if (emptySelection) {
      onToast("Chọn ít nhất 1 model sang cột Selected hoặc bấm All trước khi lưu.", "warning");
      return;
    }
    setSaving(true);
    try {
      const savedThinking =
        defaultSelection.adapterId === "codex"
          ? null
          : resolveThinkingForUnifiedModel(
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
        defaultAdapter: defaultSelection.adapterId,
        defaultModel: defaultSelection.model,
        defaultThinkingLevel: savedThinking,
        systemPrompt,
        maxConcurrentAgents: sanitizedLimits.codex,
        providerConcurrencyLimits: sanitizedLimits,
        enabledModels: isDefaultAllOrder ? null : selectedModels.map((m) => m.id),
        inlineCodeColor,
        inlineCodeCustomColor,
      });
      await onSaved();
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
      const savedProjThinking =
        projInheritModel || projModelSelection.adapterId === "codex"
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
      const savedNodeThinking =
        nodeInheritModel || nodeModelSelection.adapterId === "codex"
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
    refreshingModels || codexOpenAiStatusLoading || agyStatusLoading,
  );

  const tabs: Array<{ id: SettingsTab; label: string; icon: typeof Globe; badge?: string }> = [
    { id: "global", label: "Global", icon: Globe },
    { id: "nodes", label: "Nodes", icon: Server },
    {
      id: "projects",
      label: "Projects",
      icon: FolderGit2,
      badge: projects.length > 0 ? String(projects.length) : undefined,
    },
    {
      id: "models",
      label: "Models",
      icon: Sparkles,
      badge: `${selectedModels.length}/${models.length}`,
    },
    { id: "notifications", label: "Notifications", icon: Bell },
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
            <SlidersHorizontal className="w-4 h-4 text-amber-400" />
            <span>Settings</span>
          </div>
          <Button size="icon-md" onClick={onClose} aria-label="Close settings">
            <X className="w-5 h-5 sm:w-4 sm:h-4" />
          </Button>
        </div>

        <div className="relative min-w-0">
          <div
            ref={railRef}
            role="tablist"
            aria-label="Settings sections"
            onScroll={syncRailEdges}
            onWheel={(e) => {
              // Mouse wheel scrolls the rail horizontally instead of doing nothing.
              const el = e.currentTarget;
              if (el.scrollWidth <= el.clientWidth) return;
              if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
              el.scrollLeft += e.deltaY;
            }}
            onPointerDown={onRailPointerDown}
            onPointerMove={onRailPointerMove}
            onPointerUp={endRailDrag}
            onPointerCancel={endRailDrag}
            onPointerLeave={endRailDrag}
            onClickCapture={(e) => {
              // Swallow the click that ends a drag so tabs don't fire by accident.
              if (!railDragRef.current.moved) return;
              railDragRef.current.moved = false;
              e.preventDefault();
              e.stopPropagation();
            }}
            className="flex items-center gap-0.5 sm:gap-1 p-1 rounded-full bg-agy-sidebar border border-white/[0.06] flex-nowrap overflow-x-auto touch-pan-x overscroll-x-contain cursor-grab select-none [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
          {tabs.map((t) => {
            const Icon = t.icon;
            const active = activeTab === t.id;
            return (
              <Button
                key={t.id}
                role="tab"
                variant="bare"
                size="auto"
                aria-selected={active}
                onClick={() => setActiveTab(t.id)}
                className={`min-h-10 sm:min-h-0 px-2.5 sm:px-2 py-2 sm:py-1.5 shrink-0 text-xs gap-1.5 ${
                  active
                    ? "bg-agy-elevated text-zinc-100 shadow-xs"
                    : "text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.03]"
                }`}
              >
                <Icon className={`w-3.5 h-3.5 ${active ? "text-amber-400" : "text-zinc-500"}`} />
                <span>{t.label}</span>
                {t.badge && (
                  <span className="text-[10px] font-mono px-1.5 py-px rounded-full bg-white/[0.06] text-zinc-400">
                    {t.badge}
                  </span>
                )}
              </Button>
            );
          })}
          </div>
          {railEdges.left && (
            <div className="pointer-events-none absolute inset-y-0 left-0 w-10 rounded-l-full bg-gradient-to-r from-agy-sidebar via-agy-sidebar/85 to-transparent" />
          )}
          {railEdges.right && (
            <div className="pointer-events-none absolute inset-y-0 right-0 w-10 rounded-r-full bg-gradient-to-l from-agy-sidebar via-agy-sidebar/85 to-transparent" />
          )}
        </div>
      </div>

      {/* Tab Body */}
      <div
        className={
          activeTab === "observability"
            ? "flex-1 min-h-0 flex flex-col overflow-hidden"
            : "flex-1 min-h-0 overflow-y-auto p-4 sm:p-5"
        }
      >
        {activeTab === "observability" ? (
          <div className="px-4 sm:px-5 pt-3.5 pb-3 border-b border-white/[0.06] flex items-center gap-2 text-sm font-semibold text-zinc-100 shrink-0">
            <ActiveTabIcon className="w-4 h-4 text-amber-400 shrink-0" />
            <span>{activeTabMeta.label}</span>
          </div>
        ) : (
          <div className="pb-3 mb-4 border-b border-white/[0.06] flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <ActiveTabIcon className="w-4 h-4 text-amber-400 shrink-0" />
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
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <DomainSubTabs
                value={globalSubTab}
                onChange={setGlobalSubTab}
                showRuntime
                skillsCount={globalSkills.length}
                rulesCount={globalRules.length}
                mcpCount={mcpServers.length}
              />
            </div>

            {globalSubTab === "general" && (
              <div className="space-y-5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-zinc-200">
                      Global Default Model
                    </label>
                    <DefaultModelPicker
                      value={defaultSelection}
                      catalog={providerModelsCatalog}
                      onChange={setDefaultSelection}
                      variant="global"
                      loadingProviders={providersLoading}
                      onRefreshProviders={() => void handleRefreshAllProviders()}
                      ariaLabelPrefix="Global default"
                    />
                    <p className="text-[11px] text-zinc-500">
                      Dùng mặc định cho mọi Conversation mới và mọi Node / Project đang kế thừa Global.
                    </p>
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-zinc-200">
                      Inline Code Color (chat)
                    </label>
                    <select
                      value={inlineCodeColor}
                      onChange={(e) =>
                        setInlineCodeColor(
                          e.target.value as "coastal" | "amber" | "zinc" | "accent" | "custom",
                        )
                      }
                      className="w-full bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2.5 sm:py-2 text-base sm:text-xs text-zinc-100 focus:outline-none focus:border-amber-400/50"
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
                          className="w-28 bg-agy-surface border border-white/[0.09] rounded-lg px-2 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-400/50"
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
                    {(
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
                          label: "Claude Code",
                          hint: "Mặc định 4 · Anthropic / API",
                        },
                        {
                          key: "codex" as ConcurrencyProviderKey,
                          label: "Token Plan",
                          hint: "Lite 1–2 · Essential 2–3 · Pro 6–8",
                        },
                      ] as const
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
                          className="w-full bg-agy-canvas border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-base sm:text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-400/50"
                        />
                        <p className="text-[10.5px] text-zinc-500">{item.hint}</p>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="text-xs font-medium text-zinc-200">
                      Global System Prompt
                    </label>
                    <span className="text-[11px] font-mono text-zinc-500">
                      {systemPrompt.length.toLocaleString()} chars
                    </span>
                  </div>
                  <textarea
                    rows={9}
                    value={systemPrompt}
                    onChange={(e) => setSystemPrompt(e.target.value)}
                    placeholder="Ví dụ: Luôn trả lời ngắn gọn bằng tiếng Việt, ưu tiên kiểm chứng bằng test trước khi báo xong..."
                    className="w-full resize-y bg-agy-surface border border-white/[0.09] rounded-xl px-3.5 py-2.5 text-base sm:text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/50 leading-relaxed"
                  />
                  <p className="text-[11px] text-zinc-500 leading-relaxed">
                    Tự động nạp vào <code className="font-mono text-zinc-300">developer_instructions</code> (Codex) hoặc <code className="font-mono text-zinc-300">--append-system-prompt</code> (Claude Code) cho tất cả cuộc hội thoại và các Project chưa ghi đè riêng.
                  </p>
                </div>
              </div>
            )}

            {globalSubTab === "runtime" && (
              <RuntimeSettingsTab
                settings={settings}
                onSettingsChange={setSettings}
                adapters={adapters}
                codexOpenAiStatus={codexOpenAiStatus}
                codexOpenAiStatusLoading={codexOpenAiStatusLoading}
                onRefreshCodexOpenAiStatus={onRefreshCodexOpenAiStatus}
                codexOpenAiQuotaLoading={codexOpenAiQuotaLoading}
                onRefreshCodexOpenAiQuota={onRefreshCodexOpenAiQuota}
                onCodexOpenAiStatusChange={onCodexOpenAiStatusChange}
                onAgyHubChanged={onAgyHubChanged}
                onAgyOrchestratorChanged={onAgyOrchestratorChanged}
                claudeCodeStatus={claudeCodeStatus}
                claudeCodeLoading={claudeCodeStatusLoading}
                onRefreshClaudeCode={onRefreshClaudeCodeStatus}
                onClaudeCodeStatusChange={onClaudeCodeStatusChange}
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
                Chưa có project nào. Hãy thêm project ở sidebar để cấu hình riêng theo từng project.
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="inline-flex items-center gap-2 min-w-0">
                    <FolderGit2 className="w-4 h-4 text-amber-400 shrink-0" />
                    <select
                      aria-label="Project"
                      value={selectedProject?.id ?? ""}
                      onChange={(e) => setSelectedProjectId(e.target.value)}
                      title={selectedProject?.path}
                      className="min-w-0 max-w-64 sm:max-w-72 bg-agy-surface border border-white/[0.09] rounded-full px-3 py-1.5 text-base sm:text-xs font-medium text-zinc-100 focus:outline-none focus:border-amber-400/50"
                    >
                      {projects.map((p) => (
                        <option key={p.id} value={p.id} className="bg-agy-surface">
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  {selectedProject && (
                    <DomainSubTabs
                      value={projectSubTab}
                      onChange={setProjectSubTab}
                      skillsCount={projectSkills.length}
                      rulesCount={projectRules.length}
                      mcpCount={projectMcpServers.length}
                    />
                  )}
                </div>

                {selectedProject && (
                  <div className="space-y-3">
                    {projectSubTab === "general" && (
                      <>
                        {/* Project Default Model */}
                        <div className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07] space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="text-xs font-semibold text-zinc-200 shrink-0">
                                Default Model
                              </span>
                              {projInheritModel ? (
                                <span
                                  title={projInheritedSummary.fullText}
                                  className="inline-flex items-center gap-1.5 text-[11px] font-mono text-zinc-300 px-2 py-0.5 rounded-md bg-agy-code/80 border border-white/[0.06] truncate max-w-64"
                                >
                                  <DefaultProviderLogo
                                    adapterId={projInheritedSelection.adapterId}
                                    className="size-3.5 shrink-0"
                                  />
                                  <span className="truncate">{projInheritedSummary.fullText}</span>
                                </span>
                              ) : (
                                <span className="text-[10px] font-mono px-2 py-0.5 rounded-full border bg-amber-500/15 border-amber-400/35 text-amber-300">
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
                                className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${
                                  projComposedPrompt
                                    ? projInheritPrompt && projPromptOverride.trim()
                                      ? "bg-amber-500/15 border-amber-400/35 text-amber-300"
                                      : projInheritPrompt
                                        ? "bg-white/[0.04] border-white/[0.08] text-zinc-400"
                                        : "bg-amber-500/15 border-amber-400/35 text-amber-300"
                                    : "bg-rose-500/10 border-rose-400/30 text-rose-300"
                                }`}
                              >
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
                              <RotateCcw className="w-3 h-3" />
                              <span>Clear</span>
                            </Button>
                          </div>

                          <textarea
                            rows={4}
                            value={projPromptOverride}
                            onChange={(e) => setProjPromptOverride(e.target.value)}
                            placeholder={`Prompt riêng cho ${selectedProject.name}...`}
                            className="w-full resize-y bg-agy-canvas border border-white/[0.09] rounded-lg px-3 py-2 text-base sm:text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/50 leading-relaxed"
                          />

                          <div className="rounded-lg bg-agy-code/60 border border-white/[0.06] px-2.5 py-2">
                            <div className="text-[10px] font-mono text-zinc-500 mb-0.5">
                              Effective prompt ({projComposedPrompt.length.toLocaleString()} chars)
                            </div>
                            <pre className="text-[10.5px] font-mono text-zinc-400 whitespace-pre-wrap break-words max-h-24 overflow-y-auto">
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

        {/* TAB 3: MODELS — DRAG & DROP TRANSFER TABLE */}
        {activeTab === "models" && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <div className="text-xs font-semibold text-zinc-200 flex flex-wrap items-center gap-2">
                  <span>
                    Visible Models in Chat ({selectedModels.length}/{models.length})
                  </span>
                  <span
                    className={`text-[10px] font-mono px-2 py-0.5 rounded-full border ${
                      nightDiscountActive
                        ? "bg-amber-500/15 border-amber-400/30 text-amber-300"
                        : "bg-white/[0.04] border-white/[0.08] text-zinc-400"
                    }`}
                  >
                    {nightDiscountActive
                      ? "Night Discount Active (21:00–07:00 VN)"
                      : "Night Discount: 21:00–07:00 VN"}
                  </span>
                </div>
                <p className="text-[11px] text-zinc-500">
                  Kéo từ cột All sang Selected để hiển thị trong chat; kéo hoặc dùng mũi tên ở cột Selected để đổi thứ tự.
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <Button size="sm" variant="secondary" onClick={() => setSelectedIds(models.map((m) => m.id))} className="gap-1">
                  <ArrowRight className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                  <span>All</span>
                </Button>
                <Button size="sm" variant="secondary" onClick={() => setSelectedIds([])} className="gap-1">
                  <Trash2 className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                  <span>Clear</span>
                </Button>
                {onRefreshModels && (
                  <Button
                    size="icon-sm"
                    variant="secondary"
                    disabled={refreshingModels}
                    onClick={() => void handleRefreshModels()}
                    title="Sync latest models from Alibaba Token Plan"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 sm:w-3 sm:h-3 ${refreshingModels ? "animate-spin" : ""}`} />
                  </Button>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {/* Left Column: All / Available Models */}
              <div
                onDragOver={(e) => {
                  if (dragRef.current?.from === "right") {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    setOverZone("left");
                    setDropIndicator(null);
                  }
                }}
                onDragLeave={() => {
                  setOverZone((curr) => (curr === "left" ? null : curr));
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const payload = dragRef.current;
                  if (payload?.from === "right") {
                    removeModel(payload.id);
                  }
                  clearDragState();
                }}
                className={`rounded-xl border flex flex-col bg-agy-sidebar/70 transition-colors ${
                  overZone === "left"
                    ? "border-rose-400/50 bg-rose-950/10"
                    : "border-white/[0.07]"
                }`}
              >
                <div className="px-2.5 py-2 border-b border-white/[0.06] flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-zinc-300">
                    All ({availableModels.length})
                  </span>
                  <div className="relative flex-1 max-w-44">
                    <Search className="w-3 h-3 text-zinc-500 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      value={leftSearch}
                      onChange={(e) => setLeftSearch(e.target.value)}
                      placeholder="Filter..."
                      className="w-full bg-agy-surface border border-white/[0.08] rounded-lg pl-6 pr-2 py-1.5 sm:py-0.5 text-base sm:text-[11px] text-zinc-200 placeholder:text-zinc-600 focus:outline-none focus:border-amber-400/50"
                    />
                  </div>
                </div>

                <div className="p-1.5 space-y-1 h-80 overflow-y-auto">
                  {availableModels.length === 0 ? (
                    <div className="h-full flex items-center justify-center text-[11px] text-zinc-500 px-3 text-center">
                      {leftSearch.trim()
                        ? "Không khớp model nào"
                        : "Tất cả model đã nằm bên Selected (kéo về đây để ẩn)"}
                    </div>
                  ) : (
                    availableModels.map((m) => (
                      <div
                        key={m.id}
                        draggable
                        onDragStart={(e) => {
                          dragRef.current = { id: m.id, from: "left" };
                          setDraggingId(m.id);
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", m.id);
                        }}
                        onDragEnd={clearDragState}
                        onDoubleClick={() => addModelAt(m.id)}
                        className={`group flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg border border-white/[0.06] bg-agy-surface/75 hover:bg-agy-elevated hover:border-white/[0.12] text-xs cursor-grab active:cursor-grabbing select-none ${
                          draggingId === m.id ? "opacity-45" : ""
                        }`}
                      >
                        <div className="flex items-center gap-1.5 min-w-0">
                          <GripVertical className="w-3.5 h-3.5 text-zinc-600 group-hover:text-zinc-400 shrink-0" />
                          <span className="truncate text-zinc-200 font-medium">{m.label}</span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-white/[0.06] text-zinc-400">
                            {m.tier}
                          </span>
                          {nightDiscountActive && m.nightDiscountPercent && (
                            <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-amber-500/15 text-amber-300">
                              -{m.nightDiscountPercent}%
                            </span>
                          )}
                          <Button
                            variant="bare"
                            size="icon-2xs"
                            onClick={() => addModelAt(m.id)}
                            title="Add to Selected"
                            className="text-zinc-400 hover:bg-amber-500/20 hover:text-amber-300"
                          >
                            <Plus className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                          </Button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

              {/* Right Column: Selected Models (Ordered) */}
              <div
                onDragOver={(e) => {
                  if (dragRef.current) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    setOverZone("right");
                  }
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setOverZone((curr) => (curr === "right" ? null : curr));
                    setDropIndicator(null);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const payload = dragRef.current;
                  if (payload) {
                    addModelAt(
                      payload.id,
                      dropIndicator?.targetId,
                      dropIndicator?.position ?? "after",
                    );
                  }
                  clearDragState();
                }}
                className={`rounded-xl border flex flex-col bg-agy-sidebar/70 transition-colors ${
                  overZone === "right"
                    ? "border-amber-400/50 bg-amber-500/10"
                    : "border-white/[0.07]"
                }`}
              >
                <div className="px-2.5 py-2 border-b border-white/[0.06] flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-amber-300">
                    Selected ({selectedModels.length})
                  </span>
                  <span className="text-[10px] text-zinc-500">Thứ tự dropdown chat</span>
                </div>

                <div className="p-1.5 space-y-1 h-80 overflow-y-auto">
                  {selectedModels.length === 0 ? (
                    <div className="h-full flex items-center justify-center text-[11px] text-zinc-500 px-3 text-center border border-dashed border-white/[0.08] rounded-lg">
                      Kéo model từ cột All bên trái thả vào đây
                    </div>
                  ) : (
                    selectedModels.map((m, idx) => {
                      const showBefore =
                        dropIndicator?.targetId === m.id && dropIndicator.position === "before";
                      const showAfter =
                        dropIndicator?.targetId === m.id && dropIndicator.position === "after";
                      return (
                        <div
                          key={m.id}
                          draggable
                          onDragStart={(e) => {
                            dragRef.current = { id: m.id, from: "right" };
                            setDraggingId(m.id);
                            e.dataTransfer.effectAllowed = "move";
                            e.dataTransfer.setData("text/plain", m.id);
                          }}
                          onDragOver={(e) => {
                            if (!dragRef.current || dragRef.current.id === m.id) return;
                            e.preventDefault();
                            e.stopPropagation();
                            const rect = e.currentTarget.getBoundingClientRect();
                            const position =
                              e.clientY - rect.top < rect.height / 2 ? "before" : "after";
                            setOverZone("right");
                            setDropIndicator({ targetId: m.id, position });
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const payload = dragRef.current;
                            if (payload && payload.id !== m.id) {
                              const rect = e.currentTarget.getBoundingClientRect();
                              const position =
                                e.clientY - rect.top < rect.height / 2 ? "before" : "after";
                              addModelAt(payload.id, m.id, position);
                            }
                            clearDragState();
                          }}
                          onDragEnd={clearDragState}
                          className={`group flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg border border-amber-400/25 bg-agy-surface hover:border-amber-400/45 text-xs cursor-grab active:cursor-grabbing select-none ${
                            draggingId === m.id ? "opacity-45" : ""
                          } ${showBefore ? "border-t-2 border-t-amber-400" : ""} ${
                            showAfter ? "border-b-2 border-b-amber-400" : ""
                          }`}
                        >
                          <div className="flex items-center gap-1.5 min-w-0">
                            <GripVertical className="w-3.5 h-3.5 text-zinc-500 group-hover:text-amber-300 shrink-0" />
                            <span className="text-[10px] font-mono text-zinc-500 w-4 text-right shrink-0">
                              {idx + 1}.
                            </span>
                            <span className="truncate text-zinc-100 font-medium">{m.label}</span>
                          </div>
                          <div className="flex items-center gap-0.5 shrink-0">
                            {nightDiscountActive && m.nightDiscountPercent && (
                              <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-amber-500/15 text-amber-300 mr-0.5">
                                -{m.nightDiscountPercent}%
                              </span>
                            )}
                            <Button
                              variant="bare"
                              size="icon-2xs"
                              disabled={idx === 0}
                              onClick={() => nudgeModel(m.id, -1)}
                              title="Move up"
                              className="text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
                            >
                              <ArrowUp className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                            </Button>
                            <Button
                              variant="bare"
                              size="icon-2xs"
                              disabled={idx === selectedModels.length - 1}
                              onClick={() => nudgeModel(m.id, 1)}
                              title="Move down"
                              className="text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
                            >
                              <ArrowDown className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                            </Button>
                            <Button
                              variant="bare"
                              size="icon-2xs"
                              onClick={() => removeModel(m.id)}
                              title="Remove from Selected"
                              className="text-zinc-400 hover:bg-rose-500/15 hover:text-rose-300"
                            >
                              <X className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                            </Button>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* TAB: NODES — middle layer of global > node > project */}
        {activeTab === "nodes" && (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex flex-wrap items-center gap-2.5 px-3 py-2 rounded-xl bg-agy-surface/70 border border-white/[0.07] min-w-0 flex-1">
                <Server className="w-4 h-4 text-amber-400 shrink-0" />
                <span className="text-xs font-medium text-zinc-300 shrink-0">Node</span>
                <select
                  value={selectedNode?.id ?? ""}
                  onChange={(e) => setSelectedNodeId(e.target.value)}
                  className="min-w-0 flex-1 sm:max-w-72 bg-agy-canvas border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-base sm:text-xs font-medium text-zinc-100 focus:outline-none focus:border-amber-400/50"
                >
                  {nodes.map((n) => (
                    <option key={n.id} value={n.id} className="bg-agy-surface">
                      {n.name}
                      {n.online ? "" : " (offline)"}
                    </option>
                  ))}
                </select>
                {selectedNode && (
                  <span className="hidden sm:inline-flex items-center gap-1.5 ml-auto text-[11px] font-mono text-zinc-500 shrink-0">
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
                  value={nodeSubTab}
                  onChange={setNodeSubTab}
                  showSkillsRules={false}
                  mcpCount={nodeMcpServers.length}
                />
              )}
            </div>
            {selectedNode && nodeSubTab === "general" && (
              <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)] gap-3">
                {/* Left: model override + node facts */}
                <div className="flex flex-col gap-3">
                <div className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07] space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-xs font-semibold text-zinc-200 shrink-0">
                        Default Model
                      </span>
                      {nodeInheritModel ? (
                        <span
                          title={globalDefaultSummary.fullText}
                          className="inline-flex items-center gap-1.5 text-[11px] font-mono text-zinc-300 px-2 py-0.5 rounded-md bg-agy-code/80 border border-white/[0.06] truncate max-w-52"
                        >
                          <DefaultProviderLogo
                            adapterId={defaultSelection.adapterId}
                            className="size-3.5 shrink-0"
                          />
                          <span className="truncate">{globalDefaultSummary.fullText}</span>
                        </span>
                      ) : (
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded-full border bg-amber-500/15 border-amber-400/35 text-amber-300">
                          Custom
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
                        Inherit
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
                        Custom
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
                <div className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07]">
                  <div className="text-[10px] font-mono uppercase tracking-wider text-zinc-500 mb-1.5">
                    Node facts
                  </div>
                  <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[11px] font-mono">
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
                </div>
                </div>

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
                      <RotateCcw className="w-3 h-3" />
                      <span>Clear</span>
                    </Button>
                  </div>

                  <textarea
                    value={nodePromptOverride}
                    onChange={(e) => setNodePromptOverride(e.target.value)}
                    rows={5}
                    placeholder={`Prompt riêng cho node ${selectedNode.name}...`}
                    className="w-full min-h-24 max-h-48 resize-y bg-agy-canvas border border-white/[0.09] rounded-lg px-3 py-2 text-base sm:text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/50 leading-relaxed"
                  />

                  <div className="rounded-lg bg-agy-code/60 border border-white/[0.06] overflow-hidden">
                    <div className="px-2.5 py-1.5 border-b border-white/[0.05] text-[10px] font-mono text-zinc-500">
                      Effective prompt ({nodeComposedPrompt.length.toLocaleString()} chars)
                    </div>
                    <pre className="px-2.5 py-2 text-[10.5px] font-mono text-zinc-400 whitespace-pre-wrap break-words max-h-44 overflow-y-auto">
                      {nodeComposedPrompt || "(trống)"}
                    </pre>
                  </div>
                </div>

                {/* Per-node Antigravity CLI (agy acp) binary override */}
                <div className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07] space-y-2">
                  <div>
                    <div className="text-xs font-medium text-zinc-200 flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-agy-secondary" />
                      <span>Antigravity CLI binary (`agy acp`)</span>
                    </div>
                    <p className="text-[11px] text-zinc-500 mt-0.5">
                      Tuỳ chọn đường dẫn binary <code className="font-mono text-zinc-300">agy</code> trên node này (để trống = dùng{" "}
                      <code className="font-mono text-zinc-300">agy</code> trên PATH). Antigravity chạy native trên máy này (Strict Thin Client — không inject system prompt hay MCP từ Hub).
                    </p>
                  </div>
                  <input
                    type="text"
                    value={nodeAgyBinary}
                    onChange={(e) => setNodeAgyBinary(e.target.value)}
                    placeholder="agy (mặc định theo PATH của node)"
                    className="w-full bg-agy-canvas border border-white/[0.09] rounded-lg px-3 py-2 text-base sm:text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-agy-accent/50"
                  />
                </div>
              </div>
            )}

            {selectedNode && nodeSubTab === "mcp" && (
              <div className="p-3 rounded-xl bg-agy-surface/60 border border-white/[0.07]">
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

        {activeTab === "notifications" && <NotificationsSettingsTab onToast={onToast} />}
        {activeTab === "mobile" && <AndroidAppSettingsTab onToast={onToast} />}
      </div>

      {/* Footer */}
      <div className="px-4 sm:px-5 py-3.5 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-2 bg-agy-sidebar/50 shrink-0">
        <span className="text-[11px] text-zinc-500 truncate">
          {activeTab === "projects" && selectedProject
            ? projectSubTab === "general"
              ? `Đang chỉnh sửa cấp Project: ${selectedProject.name}`
              : "Thay đổi ở Project Extensions & MCP được lưu ngay lập tức"
            : activeTab === "nodes" && selectedNode
              ? nodeSubTab === "general"
                ? `Đang chỉnh sửa cấp Node: ${selectedNode.name}`
                : "Thay đổi ở Node MCP được lưu ngay lập tức"
              : activeTab === "global" && globalSubTab === "runtime"
                ? "Thay đổi ở Runtime được lưu ngay lập tức"
                : activeTab === "global" && globalSubTab !== "general"
                  ? "Thay đổi ở Global Extensions & MCP được lưu ngay lập tức"
                : activeTab === "observability"
                  ? "Observability & LLM wire — chỉ đọc"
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
                <Save className="w-3.5 h-3.5" />
                <span>{saving ? "Saving..." : "Save Project Settings"}</span>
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
                <Save className="w-3.5 h-3.5" />
                <span>{saving ? "Saving..." : "Save Node Settings"}</span>
              </Button>
            ) : null
          ) : (activeTab === "global" && globalSubTab !== "general") ||
            activeTab === "observability" ||
            activeTab === "notifications" ||
            activeTab === "mobile" ? null : (
            <Button
              variant="primary"
              size="md"
              disabled={saving || emptySelection}
              onClick={() => void handleSaveGlobal()}
              className="gap-1.5 font-semibold"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? "Saving..." : "Save Global Settings"}</span>
            </Button>
          )}
        </div>
      </div>
    </ModalShell>
  );
}
