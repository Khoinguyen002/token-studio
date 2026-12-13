import type {
  AdapterStatus,
  AgyHubLoginState,
  AgyNodeQuota,
  AgyNodeStatus,
  CodexOpenAiStatus,
  DiscoveredRule,
  DiscoveredSkill,
  McpScope,
  ProjectRecord,
  PublicMcpSecretEntry,
  PublicMcpServerConfig,
  RemoteNodeSummary,
  TokenPlanModel,
} from "@studio/protocol";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bell,
  BookOpen,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  ExternalLink,
  FolderGit2,
  Globe,
  GripVertical,
  KeyRound,
  ListChecks,
  Loader2,
  LogOut,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ScrollText,
  Search,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { api, type EgressProxyProbeResponse, type SettingsResponse } from "../lib/api";
import { lazyWithRetry } from "../lib/lazyWithRetry";
import { McpSettingsTab, RulesSettingsTab, SkillsSettingsTab } from "./ExtensionsSettingsTabs";
import { ModalShell } from "./ModalShell";
import type { NotifyFn } from "./ToastViewport";
import { AndroidAppSettingsTab } from "./AndroidAppSettingsTab";
import { NotificationsSettingsTab } from "./NotificationsSettingsTab";
import { Button } from "./ui/Button";

const LogInspectorModal = lazyWithRetry(() =>
  import("./LogInspectorModal").then((m) => ({ default: m.LogInspectorModal })),
);

export type SettingsDomainSubTab = "general" | "skills" | "rules" | "mcp";

export type SettingsTab =
  | "global"
  | "projects"
  | "models"
  | "runtime"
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
  onAgyHubChanged?: () => void;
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
  showSkillsRules = true,
}: {
  value: SettingsDomainSubTab;
  onChange: (next: SettingsDomainSubTab) => void;
  skillsCount?: number;
  rulesCount?: number;
  mcpCount?: number;
  showSkillsRules?: boolean;
}) {
  const items: Array<{
    id: SettingsDomainSubTab;
    label: string;
    icon: typeof SlidersHorizontal;
    badge?: string;
  }> = [
    { id: "general", label: "General", icon: SlidersHorizontal },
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
      className="inline-flex items-center gap-0.5 p-1 rounded-full bg-agy-sidebar border border-white/[0.06]"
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
            className={`min-h-8 sm:min-h-0 px-2.5 py-1 text-xs gap-1.5 ${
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

function formatCodexQuotaReset(resetsAt?: number | null): string | undefined {
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt) || resetsAt <= 0) return undefined;
  const diffMs = resetsAt - Date.now();
  if (diffMs <= 0) return "soon";
  const mins = Math.round(diffMs / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hrs < 24) return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
  return new Date(resetsAt).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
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
  onAgyHubChanged,
  nightDiscountActive,
  onRefreshModels,
  onExtensionsChanged,
  onClose,
  onSaved,
  onToast,
}: SettingsModalProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [codexOpenAiBusy, setCodexOpenAiBusy] = useState<
    "refresh" | "login-device" | "login-key" | "cancel" | "logout" | null
  >(null);
  const [codexOpenAiKeyOpen, setCodexOpenAiKeyOpen] = useState(false);
  const [codexOpenAiKeyInput, setCodexOpenAiKeyInput] = useState("");
  const [codexCodeCopied, setCodexCodeCopied] = useState(false);
  const [egressProxyInput, setEgressProxyInput] = useState("");
  const [egressProxyRequired, setEgressProxyRequired] = useState(false);
  const [egressProxyBusy, setEgressProxyBusy] = useState<"save" | "clear" | "test" | null>(null);
  const [egressProxyProbe, setEgressProxyProbe] = useState<EgressProxyProbeResponse | null>(null);
  const [infisicalReloading, setInfisicalReloading] = useState(false);
  const [agyHubStatus, setAgyHubStatus] = useState<AgyNodeStatus | null>(null);
  const [agyHubQuota, setAgyHubQuota] = useState<AgyNodeQuota | null>(null);
  const [agyHubLogin, setAgyHubLogin] = useState<AgyHubLoginState>({ status: "idle" });
  const [agyHubCodeInput, setAgyHubCodeInput] = useState("");
  const [agyHubBusy, setAgyHubBusy] = useState<
    "refresh" | "quota" | "login-start" | "login-complete" | "cancel" | "logout" | null
  >(null);
  const codexOpenAiStatusRef = useRef(codexOpenAiStatus);
  codexOpenAiStatusRef.current = codexOpenAiStatus;

  const handleStartCodexDeviceLogin = useCallback(
    async (opts?: { addNew?: boolean; accountId?: string }) => {
      setCodexOpenAiBusy("login-device");
      try {
        const res = await api.startCodexOpenAiLogin({
          mode: "chatgptDeviceCode",
          ...(opts?.addNew ? { addNew: true } : {}),
          ...(opts?.accountId ? { accountId: opts.accountId } : {}),
        });
        if (res.status) {
          onCodexOpenAiStatusChange?.(res.status);
        } else if (codexOpenAiStatusRef.current) {
          onCodexOpenAiStatusChange?.({
            ...codexOpenAiStatusRef.current,
            login: res.login,
          });
        } else {
          const fresh = await api.getCodexOpenAiStatus(false);
          onCodexOpenAiStatusChange?.(fresh.status);
        }
        if (res.login.verificationUrl) {
          window.open(res.login.verificationUrl, "_blank", "noopener,noreferrer");
        }
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không thể khởi tạo Device Code login.",
          "error",
        );
      } finally {
        setCodexOpenAiBusy(null);
      }
    },
    [onCodexOpenAiStatusChange, onToast],
  );

  const handleStartCodexApiKeyLogin = useCallback(async () => {
    const key = codexOpenAiKeyInput.trim();
    if (!key) {
      onToast("Nhập OpenAI API Key trước.", "warning");
      return;
    }
    setCodexOpenAiBusy("login-key");
    try {
      const hasExisting = Boolean((codexOpenAiStatusRef.current?.accounts?.length ?? 0) > 0);
      const res = await api.startCodexOpenAiLogin({
        mode: "apiKey",
        apiKey: key,
        ...(hasExisting ? { addNew: true } : {}),
      });
      if (res.status) {
        onCodexOpenAiStatusChange?.(res.status);
      } else {
        const fresh = await api.getCodexOpenAiStatus(true);
        onCodexOpenAiStatusChange?.(fresh.status);
      }
      setCodexOpenAiKeyInput("");
      setCodexOpenAiKeyOpen(false);
      onToast("Đã cấu hình OpenAI API Key cho Codex Official.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không thể đăng nhập bằng API Key.", "error");
    } finally {
      setCodexOpenAiBusy(null);
    }
  }, [codexOpenAiKeyInput, onCodexOpenAiStatusChange, onToast]);

  const handleCancelCodexLogin = useCallback(async () => {
    setCodexOpenAiBusy("cancel");
    try {
      const res = await api.cancelCodexOpenAiLogin();
      if (codexOpenAiStatusRef.current) {
        onCodexOpenAiStatusChange?.({
          ...codexOpenAiStatusRef.current,
          login: res.login,
        });
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không huỷ được phiên đăng nhập.", "error");
    } finally {
      setCodexOpenAiBusy(null);
    }
  }, [onCodexOpenAiStatusChange, onToast]);

  const handleSetDefaultCodexAccount = useCallback(
    async (accountId: string) => {
      setCodexOpenAiBusy("refresh");
      try {
        const res = await api.setDefaultCodexOpenAiAccount(accountId);
        onCodexOpenAiStatusChange?.(res.status);
        onToast("Đã đổi tài khoản mặc định cho Codex Official.", "success");
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không thể đổi tài khoản mặc định.",
          "error",
        );
      } finally {
        setCodexOpenAiBusy(null);
      }
    },
    [onCodexOpenAiStatusChange, onToast],
  );

  const handleLogoutCodexOpenAi = useCallback(
    async (accountId?: string) => {
      setCodexOpenAiBusy("logout");
      try {
        const res = await api.logoutCodexOpenAi(accountId);
        onCodexOpenAiStatusChange?.(res.status);
        onToast("Đã đăng xuất tài khoản Codex Official.", "success");
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không thể đăng xuất Codex Official.", "error");
      } finally {
        setCodexOpenAiBusy(null);
      }
    },
    [onCodexOpenAiStatusChange, onToast],
  );

  const [settings, setSettings] = useState<SettingsResponse | null>(null);

  const handleSaveEgressProxy = useCallback(async () => {
    setEgressProxyBusy("save");
    try {
      const payload: { egressProxyUrl?: string | null; egressProxyRequired: boolean } = {
        egressProxyRequired,
      };
      if (settings?.egressProxySource !== "env" && egressProxyInput.trim()) {
        payload.egressProxyUrl = egressProxyInput.trim();
      }
      const res = await api.updateSettings(payload);
      setSettings((prev) =>
        prev
          ? {
              ...prev,
              egressProxyConfigured:
                res.egressProxyConfigured ?? prev.egressProxyConfigured,
              egressProxyMaskedUrl:
                res.egressProxyMaskedUrl !== undefined
                  ? res.egressProxyMaskedUrl
                  : prev.egressProxyMaskedUrl,
              egressProxySource: res.egressProxySource ?? prev.egressProxySource,
              egressProxyRequired:
                res.egressProxyRequired ?? prev.egressProxyRequired,
            }
          : prev,
      );
      setEgressProxyInput("");
      setEgressProxyProbe(null);
      onToast("Đã lưu cấu hình Egress Proxy (VPN Gate).", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không thể lưu Egress Proxy.", "error");
    } finally {
      setEgressProxyBusy(null);
    }
  }, [egressProxyInput, egressProxyRequired, onToast, settings?.egressProxySource]);

  const handleClearEgressProxy = useCallback(async () => {
    setEgressProxyBusy("clear");
    try {
      const res = await api.updateSettings({
        egressProxyUrl: "",
        egressProxyRequired: false,
      });
      setSettings((prev) =>
        prev
          ? {
              ...prev,
              egressProxyConfigured: Boolean(res.egressProxyConfigured),
              egressProxyMaskedUrl: res.egressProxyMaskedUrl ?? null,
              egressProxySource: res.egressProxySource ?? "none",
              egressProxyRequired: Boolean(res.egressProxyRequired),
            }
          : prev,
      );
      setEgressProxyInput("");
      setEgressProxyRequired(false);
      setEgressProxyProbe(null);
      onToast("Đã tắt Egress Proxy (VPN Gate).", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không thể tắt Egress Proxy.", "error");
    } finally {
      setEgressProxyBusy(null);
    }
  }, [onToast]);

  const handleTestEgressProxy = useCallback(async () => {
    setEgressProxyBusy("test");
    setEgressProxyProbe(null);
    try {
      const res = await api.testEgressProxy(egressProxyInput.trim() || undefined);
      setEgressProxyProbe(res);
      if (res.ok) {
        onToast(
          `VPN Gate OK${res.egressIp ? ` · IP ra: ${res.egressIp}` : ""} (${res.latencyMs}ms)`,
          "success",
        );
      } else {
        onToast(res.error || "Kiểm tra VPN Gate thất bại.", "error");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Không thể kiểm tra VPN Gate.";
      setEgressProxyProbe({ ok: false, maskedUrl: null, latencyMs: 0, error: msg });
      onToast(msg, "error");
    } finally {
      setEgressProxyBusy(null);
    }
  }, [egressProxyInput, onToast]);

  const refreshAgyHubStatus = useCallback(
    async (force = false) => {
      setAgyHubBusy("refresh");
      try {
        const res = await api.getAgyHubStatus(force);
        setAgyHubStatus(res.status);
        setAgyHubLogin(res.login);
        if (res.status.authenticated || (res.status.accounts?.length ?? 0) > 0) {
          void api
            .getAgyHubQuota(force, { all: true })
            .then((q) => {
              setAgyHubQuota(q.quota);
              if (q.quotas) {
                setAgyHubStatus((prev) =>
                  prev?.accounts
                    ? {
                        ...prev,
                        accounts: prev.accounts.map((acc) => {
                          const aq = q.quotas?.[acc.id];
                          return aq
                            ? {
                                ...acc,
                                email: aq.accountEmail ?? acc.email,
                                tier: aq.tier ?? acc.tier,
                                quota: aq,
                              }
                            : acc;
                        }),
                      }
                    : prev,
                );
              }
            })
            .catch(() => {});
        } else {
          setAgyHubQuota(null);
        }
        if (force) onAgyHubChanged?.();
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không kiểm tra được trạng thái Antigravity Hub.",
          "error",
        );
      } finally {
        setAgyHubBusy(null);
      }
    },
    [onAgyHubChanged, onToast],
  );

  const handleStartAgyHubLogin = useCallback(
    async (opts?: { addNew?: boolean; accountId?: string }) => {
      setAgyHubBusy("login-start");
      try {
        const res = await api.startAgyHubLogin(opts);
        setAgyHubLogin(res.login);
        setAgyHubCodeInput("");
        if (res.login.authUrl) {
          window.open(res.login.authUrl, "_blank", "noopener,noreferrer");
        }
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không khởi tạo được đăng nhập Antigravity.",
          "error",
        );
      } finally {
        setAgyHubBusy(null);
      }
    },
    [onToast],
  );

  const handleCompleteAgyHubLogin = useCallback(async () => {
    const code = agyHubCodeInput.trim();
    if (!code) {
      onToast("Dán mã xác nhận (hoặc callback URL) từ Google trước.", "warning");
      return;
    }
    setAgyHubBusy("login-complete");
    try {
      const res = await api.completeAgyHubLogin(code);
      setAgyHubLogin(res.login);
      setAgyHubStatus(res.status);
      setAgyHubCodeInput("");
      onAgyHubChanged?.();
      onToast("Đã đăng nhập Antigravity (Hub) thành công.", "success");
      void api
        .getAgyHubQuota(true, { all: true })
        .then((q) => {
          setAgyHubQuota(q.quota);
          if (q.quotas) {
            setAgyHubStatus((prev) =>
              prev?.accounts
                ? {
                    ...prev,
                    accounts: prev.accounts.map((acc) => {
                      const aq = q.quotas?.[acc.id];
                      return aq
                        ? {
                            ...acc,
                            email: aq.accountEmail ?? acc.email,
                            tier: aq.tier ?? acc.tier,
                            quota: aq,
                          }
                        : acc;
                    }),
                  }
                : prev,
            );
          }
        })
        .catch(() => {});
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Đăng nhập Antigravity thất bại.", "error");
    } finally {
      setAgyHubBusy(null);
    }
  }, [agyHubCodeInput, onAgyHubChanged, onToast]);

  const handleCancelAgyHubLogin = useCallback(async () => {
    setAgyHubBusy("cancel");
    try {
      const res = await api.cancelAgyHubLogin();
      setAgyHubLogin(res.login);
      setAgyHubCodeInput("");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không huỷ được đăng nhập Antigravity.", "error");
    } finally {
      setAgyHubBusy(null);
    }
  }, [onToast]);

  const handleSetDefaultAgyHubAccount = useCallback(
    async (accountId: string) => {
      setAgyHubBusy("refresh");
      try {
        const res = await api.setDefaultAgyHubAccount(accountId);
        setAgyHubStatus(res.status);
        setAgyHubLogin(res.login);
        onAgyHubChanged?.();
        onToast("Đã đổi tài khoản mặc định cho Antigravity.", "success");
      } catch (err) {
        onToast(
          err instanceof Error ? err.message : "Không thể đổi tài khoản mặc định.",
          "error",
        );
      } finally {
        setAgyHubBusy(null);
      }
    },
    [onAgyHubChanged, onToast],
  );

  const handleLogoutAgyHub = useCallback(
    async (accountId?: string) => {
      setAgyHubBusy("logout");
      try {
        const res = await api.logoutAgyHub(accountId);
        setAgyHubStatus(res.status);
        setAgyHubLogin(res.login);
        setAgyHubQuota(null);
        onAgyHubChanged?.();
        onToast("Đã đăng xuất tài khoản Antigravity trên Hub.", "success");
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không đăng xuất được Antigravity.", "error");
      } finally {
        setAgyHubBusy(null);
      }
    },
    [onAgyHubChanged, onToast],
  );

  useEffect(() => {
    if (!open || activeTab !== "runtime") return;
    if (agyHubStatus !== null) return;
    void refreshAgyHubStatus(false);
  }, [open, activeTab, agyHubStatus, refreshAgyHubStatus]);

  const handleReloadInfisical = useCallback(async () => {
    setInfisicalReloading(true);
    try {
      const res = await api.reloadInfisicalSecrets();
      setSettings((prev) =>
        prev
          ? {
              ...prev,
              ...(res.infisical ? { infisical: res.infisical } : {}),
              apiKeyConfigured: res.apiKeyConfigured ?? prev.apiKeyConfigured,
              apiKeySource: res.apiKeySource ?? prev.apiKeySource,
              egressProxyConfigured: res.egressProxyConfigured ?? prev.egressProxyConfigured,
              egressProxyMaskedUrl:
                res.egressProxyMaskedUrl !== undefined
                  ? res.egressProxyMaskedUrl
                  : prev.egressProxyMaskedUrl,
              egressProxySource: res.egressProxySource ?? prev.egressProxySource,
              egressProxyRequired: res.egressProxyRequired ?? prev.egressProxyRequired,
            }
          : prev,
      );
      if (res.egressProxyRequired !== undefined) {
        setEgressProxyRequired(res.egressProxyRequired);
      }
      onToast(
        `Đã đồng bộ ${res.infisical?.loadedCount ?? 0} secret từ Infisical Cloud.`,
        "success",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Đồng bộ Infisical thất bại.", "error");
    } finally {
      setInfisicalReloading(false);
    }
  }, [onToast]);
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
  const [defaultModel, setDefaultModel] = useState("glm-5.3");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [maxConcurrent, setMaxConcurrent] = useState(2);
  const [openCodeUrl, setOpenCodeUrl] = useState("http://127.0.0.1:4096");
  const [acpCommand, setAcpCommand] = useState("qwen");
  const [acpArgs, setAcpArgs] = useState("--acp");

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
  const [projModelOverride, setProjModelOverride] = useState("glm-5.3");
  const [projInheritPrompt, setProjInheritPrompt] = useState(true);
  const [projPromptOverride, setProjPromptOverride] = useState("");

  const [refreshingModels, setRefreshingModels] = useState(false);
  const [saving, setSaving] = useState(false);

  // Node-level config layer (global > node > project)
  const [nodeOverrides, setNodeOverrides] = useState<
    Record<
      string,
      {
        defaultModel?: string | null;
        systemPrompt?: string | null;
        appendToGlobalPrompt?: boolean;
        agyAcpBinary?: string | null;
      }
    >
  >({});
  const [selectedNodeId, setSelectedNodeId] = useState("");
  const [nodeInheritModel, setNodeInheritModel] = useState(true);
  const [nodeModelOverride, setNodeModelOverride] = useState("");
  const [nodeInheritPrompt, setNodeInheritPrompt] = useState(true);
  const [nodePromptOverride, setNodePromptOverride] = useState("");
  const [nodeAgyBinary, setNodeAgyBinary] = useState("");
  const [inlineCodeColor, setInlineCodeColor] = useState<
    "coastal" | "amber" | "zinc" | "accent" | "custom"
  >("amber");
  const [inlineCodeCustomColor, setInlineCodeCustomColor] = useState("#cabca5");

  const modelById = useMemo(() => new Map(models.map((m) => [m.id, m])), [models]);

  const loadGlobalExtensions = useCallback(async (refresh = false) => {
    setLoadingGlobalExtensions(true);
    try {
      const ext = await api.getExtensions({ refresh });
      setGlobalSkills(ext.skills.filter((s) => s.source === "global"));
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
    setProjectSubTab(initialTab === "projects" ? initialSubTab : "general");
    setLeftSearch("");
    void loadGlobalExtensionsRef.current(false);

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
        setDefaultModel(s.defaultModel || "glm-5.3");
        setSystemPrompt(s.systemPrompt ?? "");
        setMaxConcurrent(s.maxConcurrentAgents);
        setOpenCodeUrl(s.openCodeServerUrl);
        setAcpCommand(s.acpCommand);
        setAcpArgs(s.acpArgs);
        setNodeOverrides(s.nodeOverrides ?? {});
        setInlineCodeColor(s.inlineCodeColor ?? "amber");
        setInlineCodeCustomColor(s.inlineCodeCustomColor ?? "#cabca5");
        setEgressProxyRequired(Boolean(s.egressProxyRequired));
        setEgressProxyInput("");
        setEgressProxyProbe(null);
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

  // Hydrate project override fields whenever the selected project changes
  const projSyncKey = selectedProject
    ? `${selectedProject.id}|${selectedProject.defaultModel ?? ""}|${selectedProject.systemPrompt ?? ""}|${selectedProject.appendToGlobalPrompt !== false}`
    : "";
  const [prevProjSyncKey, setPrevProjSyncKey] = useState("");
  if (selectedProject && prevProjSyncKey !== projSyncKey) {
    setPrevProjSyncKey(projSyncKey);
    const hasModelOverride = Boolean(selectedProject.defaultModel);
    setProjInheritModel(!hasModelOverride);
    setProjModelOverride(selectedProject.defaultModel ?? defaultModel);
    setProjInheritPrompt(selectedProject.appendToGlobalPrompt !== false);
    setProjPromptOverride(selectedProject.systemPrompt ?? "");
  }

  // Hydrate node override fields whenever the selected node (or saved overrides) change
  const selectedNodeOv = selectedNode ? nodeOverrides[selectedNode.id] : undefined;
  const nodeSyncKey = selectedNode
    ? `${selectedNode.id}|${selectedNodeOv?.defaultModel ?? ""}|${selectedNodeOv?.systemPrompt ?? ""}|${selectedNodeOv?.appendToGlobalPrompt !== false}|${selectedNodeOv?.agyAcpBinary ?? ""}`
    : "";
  const [prevNodeSyncKey, setPrevNodeSyncKey] = useState("");
  if (selectedNode && prevNodeSyncKey !== nodeSyncKey) {
    setPrevNodeSyncKey(nodeSyncKey);
    setNodeInheritModel(!selectedNodeOv?.defaultModel);
    setNodeModelOverride(selectedNodeOv?.defaultModel ?? defaultModel);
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

  const handleSaveGlobal = async () => {
    if (emptySelection) {
      onToast("Chọn ít nhất 1 model sang cột Selected hoặc bấm All trước khi lưu.", "warning");
      return;
    }
    setSaving(true);
    try {
      await api.updateSettings({
        defaultModel,
        systemPrompt,
        maxConcurrentAgents: maxConcurrent,
        openCodeServerUrl: openCodeUrl.trim(),
        acpCommand: acpCommand.trim(),
        acpArgs: acpArgs.trim(),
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
      await api.updateProject(selectedProject.id, {
        defaultModel: projInheritModel ? null : projModelOverride,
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
      const next = {
        ...nodeOverrides,
        [selectedNode.id]: {
          defaultModel: nodeInheritModel ? null : nodeModelOverride,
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

  const keySourceLabel =
    settings?.apiKeySource === "env"
      ? "Configured via server env"
      : settings?.apiKeySource === "config"
        ? "Configured via server config.json"
        : "Not configured on server";

  const globalModelLabel =
    models.find((m) => m.id === defaultModel)?.label ?? defaultModel;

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
    { id: "runtime", label: "Runtime", icon: Cpu },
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
                    <select
                      value={defaultModel}
                      onChange={(e) => setDefaultModel(e.target.value)}
                      className="w-full bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2.5 sm:py-2 text-base sm:text-xs text-zinc-100 focus:outline-none focus:border-amber-400/50"
                    >
                      {!models.some((m) => m.id === defaultModel) && defaultModel && (
                        <option value={defaultModel} className="bg-agy-surface">
                          {defaultModel}
                        </option>
                      )}
                      {models.map((m) => (
                        <option key={m.id} value={m.id} className="bg-agy-surface">
                          {m.label} ({m.tier})
                        </option>
                      ))}
                    </select>
                    <p className="text-[11px] text-zinc-500">
                      Dùng mặc định cho mọi Conversation mới và mọi Project đang kế thừa Global.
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

                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-zinc-200">
                      Max Concurrent Agents
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={16}
                      value={maxConcurrent}
                      onChange={(e) => setMaxConcurrent(Number(e.target.value))}
                      className="w-full bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2.5 sm:py-2 text-base sm:text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-400/50"
                    />
                    <p className="text-[11px] text-zinc-500">
                      Lite: 1-2 · Essential: 2-3 · Standard: 3-4 · Pro: 6-8
                    </p>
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
                                <span className="text-[11px] font-mono text-zinc-300 px-2 py-0.5 rounded-md bg-agy-code/80 border border-white/[0.06] truncate">
                                  {globalModelLabel}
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
                                onClick={() => setProjInheritModel(false)}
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
                            <select
                              value={projModelOverride}
                              onChange={(e) => setProjModelOverride(e.target.value)}
                              className="w-full bg-agy-canvas border border-white/[0.09] rounded-lg px-2.5 py-2 sm:py-1.5 text-base sm:text-xs text-zinc-100 focus:outline-none focus:border-amber-400/50"
                            >
                              {!models.some((m) => m.id === projModelOverride) && projModelOverride && (
                                <option value={projModelOverride} className="bg-agy-surface">
                                  {projModelOverride}
                                </option>
                              )}
                              {models.map((m) => (
                                <option key={m.id} value={m.id} className="bg-agy-surface">
                                  {m.label} ({m.tier})
                                </option>
                              ))}
                            </select>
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
                        <span className="text-[11px] font-mono text-zinc-300 px-2 py-0.5 rounded-md bg-agy-code/80 border border-white/[0.06] truncate">
                          {globalModelLabel}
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
                        onClick={() => setNodeInheritModel(false)}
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
                    <select
                      value={nodeModelOverride}
                      onChange={(e) => setNodeModelOverride(e.target.value)}
                      className="w-full bg-agy-canvas border border-white/[0.09] rounded-lg px-2.5 py-2 sm:py-1.5 text-base sm:text-xs text-zinc-100 focus:outline-none focus:border-amber-400/50"
                    >
                      {!models.some((m) => m.id === nodeModelOverride) && nodeModelOverride && (
                        <option value={nodeModelOverride} className="bg-agy-surface">
                          {nodeModelOverride}
                        </option>
                      )}
                      {models.map((m) => (
                        <option key={m.id} value={m.id} className="bg-agy-surface">
                          {m.label} ({m.tier})
                        </option>
                      ))}
                    </select>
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

        {/* TAB 4: RUNTIME & ADAPTERS */}
        {activeTab === "runtime" && (
          <div className="space-y-5">
            <div className="p-3.5 rounded-xl bg-agy-surface/75 border border-white/[0.07] space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="flex items-center gap-2 text-zinc-300 font-medium">
                  <Server className="w-3.5 h-3.5 text-amber-400" />
                  <span>Backend API Key (Server-managed)</span>
                </span>
                <span
                  className={`inline-flex items-center gap-1.5 text-[11px] font-mono px-2 py-0.5 rounded-full border ${
                    settings?.apiKeyConfigured
                      ? "bg-emerald-500/12 border-emerald-400/25 text-emerald-300"
                      : "bg-rose-500/12 border-rose-400/25 text-rose-300"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      settings?.apiKeyConfigured ? "bg-emerald-400" : "bg-rose-400"
                    }`}
                  />
                  {keySourceLabel}
                </span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
                <span className="flex items-center gap-1.5">
                  <ShieldCheck className="w-3.5 h-3.5 text-zinc-400" />
                  <span>
                    Auth:{" "}
                    <strong className="text-zinc-300 font-medium">
                      {settings?.authMode === "cf-access"
                        ? "Cloudflare Access"
                        : "Local Studio Token"}
                    </strong>
                  </span>
                </span>
                <span className="font-mono text-[10.5px]">env: TOKEN_PLAN_API_KEY</span>
              </div>
            </div>

            {/* Antigravity ACP (Hub Centralized) */}
            <div className="p-3.5 rounded-xl bg-agy-surface/75 border border-white/[0.08] space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Sparkles className="w-4 h-4 text-agy-accent shrink-0" />
                  <span className="text-xs font-semibold text-zinc-100">
                    Antigravity ACP (Hub Centralized)
                  </span>
                  {agyHubStatus?.authenticated && agyHubStatus.tier?.name && (
                    <span className="px-1.5 py-px rounded bg-amber-950/60 border border-amber-400/20 text-[10px] font-medium text-amber-200">
                      {agyHubStatus.tier.name}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {agyHubStatus ? (
                    <span
                      className={`inline-flex items-center gap-1.5 text-[11px] font-mono px-2 py-0.5 rounded-full border ${
                        !agyHubStatus.installed
                          ? "bg-rose-500/12 border-rose-400/25 text-rose-300"
                          : agyHubLogin.status === "pending"
                            ? "bg-amber-500/12 border-amber-400/25 text-amber-300"
                            : agyHubStatus.authenticated
                              ? "bg-emerald-500/12 border-emerald-400/25 text-emerald-300"
                              : "bg-white/[0.04] border-white/[0.08] text-zinc-400"
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          !agyHubStatus.installed
                            ? "bg-rose-400"
                            : agyHubLogin.status === "pending"
                              ? "bg-amber-400 animate-pulse"
                              : agyHubStatus.authenticated
                                ? "bg-emerald-400"
                                : "bg-zinc-500"
                        }`}
                      />
                      {!agyHubStatus.installed
                        ? "CLI chưa cài"
                        : agyHubLogin.status === "pending"
                          ? "Chờ dán mã"
                          : agyHubStatus.authenticated
                            ? "Đã kết nối"
                            : "Chưa đăng nhập"}
                    </span>
                  ) : null}

                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={agyHubBusy !== null}
                    onClick={() => void refreshAgyHubStatus(true)}
                    className="gap-1.5 text-[11px]"
                  >
                    <RefreshCw
                      className={`w-3 h-3 ${agyHubBusy === "refresh" ? "animate-spin" : ""}`}
                    />
                    <span>Làm mới</span>
                  </Button>
                </div>
              </div>

              {agyHubStatus && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-400">
                  {agyHubStatus.authenticated && agyHubStatus.accountEmail && (
                    <span>
                      Tài khoản:{" "}
                      <strong className="text-zinc-200 font-medium">
                        {agyHubStatus.accountEmail}
                      </strong>
                    </span>
                  )}
                  {agyHubStatus.version && (
                    <span>
                      CLI: <span className="font-mono text-zinc-300">{agyHubStatus.version}</span>
                    </span>
                  )}
                  {agyHubStatus.models.length > 0 && (
                    <span>
                      Models:{" "}
                      <span className="font-mono text-zinc-300">{agyHubStatus.models.length}</span>
                    </span>
                  )}
                  {agyHubStatus.agyHome && (
                    <span className="truncate max-w-full" title={agyHubStatus.agyHome}>
                      AGY_HOME:{" "}
                      <span className="font-mono text-[10.5px] text-zinc-300">
                        {agyHubStatus.agyHome}
                      </span>
                    </span>
                  )}
                </div>
              )}

              {agyHubStatus && !agyHubStatus.installed && (
                <div className="p-2.5 rounded-lg bg-agy-code border border-amber-400/20 text-[11px] text-amber-200/90">
                  {agyHubStatus.authHint || "Chưa tìm thấy binary `agy` trên Hub server."}
                </div>
              )}

              {agyHubStatus?.error && agyHubStatus.installed && !agyHubStatus.authenticated && (
                <div className="p-2.5 rounded-lg bg-agy-code border border-white/[0.08] text-[11px] text-zinc-400 break-words">
                  {agyHubStatus.authHint || agyHubStatus.error}
                </div>
              )}

              {agyHubLogin.status === "pending" && (
                <div className="p-3 rounded-xl bg-agy-code border border-amber-400/25 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-medium text-amber-200">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-300" />
                      <span>Đăng nhập Google trên trình duyệt rồi dán mã xác nhận vào đây</span>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={agyHubBusy === "cancel"}
                      onClick={() => void handleCancelAgyHubLogin()}
                      className="text-[11px]"
                    >
                      Huỷ
                    </Button>
                  </div>

                  {agyHubLogin.authUrl && (
                    <div className="flex flex-wrap items-center gap-2">
                      <a
                        href={agyHubLogin.authUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full text-[11px] font-medium bg-coastal-900 border border-coastal-400/30 text-coastal-200 hover:text-coastal-100"
                      >
                        <span>Mở trang đăng nhập Google</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                  )}

                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                    <input
                      type="text"
                      value={agyHubCodeInput}
                      onChange={(e) => setAgyHubCodeInput(e.target.value)}
                      placeholder="Dán authorization code hoặc full callback URL..."
                      autoComplete="off"
                      className="flex-1 bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-base sm:text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-400/50"
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={agyHubBusy === "login-complete" || !agyHubCodeInput.trim()}
                      onClick={() => void handleCompleteAgyHubLogin()}
                      className="gap-1.5 justify-center"
                    >
                      {agyHubBusy === "login-complete" && (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      )}
                      <span>Xác nhận mã</span>
                    </Button>
                  </div>
                </div>
              )}

              {agyHubLogin.status === "failed" && agyHubLogin.error && (
                <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-400/25 text-[11px] text-rose-300 break-words">
                  {agyHubLogin.error}
                </div>
              )}

              {agyHubStatus?.authenticated &&
                (!agyHubStatus.accounts || agyHubStatus.accounts.length === 0) &&
                agyHubQuota?.available &&
                agyHubQuota.groups.length > 0 && (
                <div className="p-2.5 rounded-xl bg-agy-code/80 border border-white/[0.06] space-y-2">
                  <div className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
                    Antigravity Quota (Hub)
                  </div>
                  <div className="space-y-2">
                    {agyHubQuota.groups.map((g) => (
                      <div key={g.name} className="space-y-1">
                        <div className="text-[10.5px] font-medium text-zinc-300">{g.name}</div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {g.buckets.map((b) => {
                            const rem = Math.max(
                              0,
                              Math.min(100, Math.round((b.remainingFraction ?? 0) * 100)),
                            );
                            const barTone =
                              rem >= 50
                                ? "bg-emerald-400"
                                : rem >= 15
                                  ? "bg-amber-400"
                                  : "bg-rose-400";
                            const pctTone =
                              rem >= 50
                                ? "text-emerald-300"
                                : rem >= 15
                                  ? "text-amber-300"
                                  : "text-rose-300";
                            return (
                              <div
                                key={`${g.name}:${b.id}`}
                                className="p-2 rounded-lg bg-agy-surface/70 border border-white/[0.06] space-y-1"
                              >
                                <div className="flex items-center justify-between gap-2 text-[11px]">
                                  <span className="text-zinc-300 font-medium truncate">
                                    {b.name || g.name}
                                  </span>
                                  <span className={`font-mono font-medium ${pctTone}`}>{rem}%</span>
                                </div>
                                <div className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                                  <div
                                    className={`h-full rounded-full transition-all ${barTone}`}
                                    style={{ width: `${rem}%` }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* AGY Multi-Account List with Per-Account Quota */}
              {agyHubStatus?.accounts && agyHubStatus.accounts.length > 0 && (
                <div className="p-2.5 rounded-xl bg-agy-code/80 border border-white/[0.06] space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
                      Tài khoản & Quota Antigravity ({agyHubStatus.accounts.length})
                    </span>
                    <button
                      type="button"
                      disabled={agyHubBusy !== null}
                      onClick={() => void refreshAgyHubStatus(true)}
                      className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200 disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${agyHubBusy === "refresh" ? "animate-spin" : ""}`}
                      />
                      <span>Cập nhật quota</span>
                    </button>
                  </div>
                  <div className="space-y-2">
                    {agyHubStatus.accounts.map((acc) => {
                      const accQuota =
                        acc.quota ??
                        (acc.isDefault && agyHubQuota?.available ? agyHubQuota : null);
                      return (
                        <div
                          key={acc.id}
                          className="p-2.5 rounded-lg bg-agy-surface/75 border border-white/[0.07] space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className={`w-2 h-2 rounded-full shrink-0 ${
                                  acc.authenticated ? "bg-emerald-400" : "bg-zinc-600"
                                }`}
                              />
                              <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                                <span className="text-xs font-medium text-zinc-100 truncate">
                                  {acc.email || acc.label || (acc.id === "default" ? "Default" : acc.id)}
                                </span>
                                {acc.isDefault && (
                                  <span className="px-1.5 py-px rounded bg-coastal-900 border border-coastal-400/25 text-[9.5px] font-medium text-coastal-200">
                                    Mặc định
                                  </span>
                                )}
                                {acc.tier?.name && (
                                  <span className="px-1.5 py-px rounded bg-amber-950/60 border border-amber-400/20 text-[9.5px] font-medium text-amber-200">
                                    {acc.tier.name}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {!acc.isDefault && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={agyHubBusy !== null}
                                  onClick={() => void handleSetDefaultAgyHubAccount(acc.id)}
                                  className="text-[10.5px] py-1 px-2"
                                >
                                  Đặt mặc định
                                </Button>
                              )}
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={agyHubBusy !== null}
                                onClick={() => void handleLogoutAgyHub(acc.id)}
                                title="Đăng xuất tài khoản này"
                                className="text-[10.5px] py-1 px-2 text-rose-300 border-rose-400/20 hover:border-rose-400/40"
                              >
                                <LogOut className="w-3 h-3" />
                              </Button>
                            </div>
                          </div>

                          {accQuota?.available && accQuota.groups.length > 0 ? (
                            <div className="space-y-2 pt-1.5 border-t border-white/[0.06]">
                              {accQuota.groups.map((g) => (
                                <div key={`${acc.id}:${g.name}`} className="space-y-1">
                                  <div className="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                                    {g.name}
                                  </div>
                                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                                    {g.buckets.map((b) => {
                                      const rem = Math.max(
                                        0,
                                        Math.min(100, Math.round((b.remainingFraction ?? 0) * 100)),
                                      );
                                      const barTone = b.disabled
                                        ? "bg-zinc-600"
                                        : rem >= 50
                                          ? "bg-emerald-400"
                                          : rem >= 15
                                            ? "bg-amber-400"
                                            : "bg-rose-400";
                                      const pctTone = b.disabled
                                        ? "text-zinc-500"
                                        : rem >= 50
                                          ? "text-emerald-300"
                                          : rem >= 15
                                            ? "text-amber-300"
                                            : "text-rose-300";
                                      return (
                                        <div
                                          key={`${acc.id}:${g.name}:${b.id}`}
                                          className="p-2 rounded-lg bg-agy-code/70 border border-white/[0.05] space-y-1"
                                        >
                                          <div className="flex items-center justify-between gap-2 text-[11px]">
                                            <span className="text-zinc-300 font-medium truncate">
                                              {b.name || b.window || g.name}
                                            </span>
                                            <span className={`font-mono font-medium shrink-0 ${pctTone}`}>
                                              {b.disabled ? "Disabled" : `${rem}%`}
                                            </span>
                                          </div>
                                          <div className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                                            <div
                                              className={`h-full rounded-full transition-all ${barTone}`}
                                              style={{ width: `${b.disabled ? 0 : rem}%` }}
                                            />
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              ))}
                            </div>
                          ) : (
                            <div className="text-[11px] text-zinc-500 pt-1 border-t border-white/[0.05]">
                              {accQuota?.error || "Chưa có dữ liệu quota — bấm Cập nhật quota để tải."}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!agyHubStatus?.installed || agyHubBusy !== null}
                  onClick={() =>
                    void handleStartAgyHubLogin(
                      (agyHubStatus?.accounts?.length ?? 0) > 0 ? { addNew: true } : undefined,
                    )
                  }
                  className="gap-1.5 font-medium"
                >
                  {agyHubBusy === "login-start" ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {(agyHubStatus?.accounts?.length ?? 0) > 0
                      ? "Thêm tài khoản Google"
                      : "Đăng nhập Google (No-browser OAuth)"}
                  </span>
                </Button>

                {agyHubStatus?.authenticated && (!agyHubStatus.accounts || agyHubStatus.accounts.length === 0) && (
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={agyHubBusy !== null}
                    onClick={() => void handleLogoutAgyHub()}
                    className="gap-1.5 ml-auto text-rose-300 border-rose-400/20 hover:border-rose-400/40"
                  >
                    {agyHubBusy === "logout" ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <LogOut className="w-3.5 h-3.5" />
                    )}
                    <span>Đăng xuất</span>
                  </Button>
                )}
              </div>
            </div>

            {/* Codex Official (ChatGPT Plus / App Server) */}
            <div className="p-3.5 rounded-xl bg-agy-surface/75 border border-white/[0.08] space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Cpu className="w-4 h-4 text-coastal-300 shrink-0" />
                  <span className="text-xs font-semibold text-zinc-100">
                    Codex Official (ChatGPT Plus / App Server)
                  </span>
                  {codexOpenAiStatus?.authenticated && codexOpenAiStatus.account?.planType && (
                    <span className="px-1.5 py-px rounded bg-amber-950/60 border border-amber-400/20 text-[10px] font-medium text-amber-200">
                      {codexOpenAiStatus.account.planType}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {codexOpenAiStatus ? (
                    <span
                      className={`inline-flex items-center gap-1.5 text-[11px] font-mono px-2 py-0.5 rounded-full border ${
                        !codexOpenAiStatus.installed
                          ? "bg-rose-500/12 border-rose-400/25 text-rose-300"
                          : codexOpenAiStatus.login.status === "pending"
                            ? "bg-amber-500/12 border-amber-400/25 text-amber-300"
                            : codexOpenAiStatus.authenticated
                              ? "bg-emerald-500/12 border-emerald-400/25 text-emerald-300"
                              : "bg-white/[0.04] border-white/[0.08] text-zinc-400"
                      }`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full ${
                          !codexOpenAiStatus.installed
                            ? "bg-rose-400"
                            : codexOpenAiStatus.login.status === "pending"
                              ? "bg-amber-400 animate-pulse"
                              : codexOpenAiStatus.authenticated
                                ? "bg-emerald-400"
                                : "bg-zinc-500"
                        }`}
                      />
                      {!codexOpenAiStatus.installed
                        ? "CLI chưa cài"
                        : codexOpenAiStatus.login.status === "pending"
                          ? "Chờ xác nhận"
                          : codexOpenAiStatus.authenticated
                            ? "Đã kết nối"
                            : "Chưa đăng nhập"}
                    </span>
                  ) : null}

                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={codexOpenAiStatusLoading}
                    onClick={() => onRefreshCodexOpenAiStatus?.(true)}
                    className="gap-1.5 text-[11px]"
                  >
                    <RefreshCw
                      className={`w-3 h-3 ${codexOpenAiStatusLoading ? "animate-spin" : ""}`}
                    />
                    <span>Làm mới</span>
                  </Button>
                </div>
              </div>

              {codexOpenAiStatus && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-zinc-400">
                  {codexOpenAiStatus.authenticated && codexOpenAiStatus.account?.email && (
                    <span>
                      Tài khoản:{" "}
                      <strong className="text-zinc-200 font-medium">
                        {codexOpenAiStatus.account.email}
                      </strong>
                    </span>
                  )}
                  {codexOpenAiStatus.version && (
                    <span>
                      CLI: <span className="font-mono text-zinc-300">{codexOpenAiStatus.version}</span>
                    </span>
                  )}
                  {codexOpenAiStatus.models.length > 0 && (
                    <span>
                      Models:{" "}
                      <span className="font-mono text-zinc-300">
                        {codexOpenAiStatus.models.length}
                      </span>
                    </span>
                  )}
                  <span className="truncate max-w-full" title={codexOpenAiStatus.codexHome}>
                    CODEX_HOME:{" "}
                    <span className="font-mono text-[10.5px] text-zinc-300">
                      {codexOpenAiStatus.codexHome}
                    </span>
                  </span>
                </div>
              )}

              {codexOpenAiStatus && !codexOpenAiStatus.installed && (
                <div className="p-2.5 rounded-lg bg-agy-code border border-amber-400/20 text-[11px] text-amber-200/90 space-y-1">
                  <div>Chưa tìm thấy binary `codex` trên Hub server. Cài đặt bằng:</div>
                  <div className="font-mono text-[10.5px] text-amber-100 select-all">
                    npm install -g @openai/codex
                  </div>
                </div>
              )}

              {codexOpenAiStatus?.error && (
                <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-400/25 text-[11px] text-rose-300 break-words">
                  {codexOpenAiStatus.error}
                </div>
              )}

              {codexOpenAiStatus?.login.status === "pending" && (
                <div className="p-3 rounded-xl bg-agy-code border border-amber-400/25 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs font-medium text-amber-200">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-300" />
                      <span>Đang chờ xác nhận Device Code trên trình duyệt</span>
                    </div>
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={codexOpenAiBusy === "cancel"}
                      onClick={() => void handleCancelCodexLogin()}
                      className="text-[11px]"
                    >
                      Huỷ đăng nhập
                    </Button>
                  </div>

                  {codexOpenAiStatus.login.userCode && (
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="px-3 py-1.5 rounded-lg bg-agy-surface border border-white/[0.1] font-mono text-base font-semibold tracking-[0.18em] text-amber-200 select-all">
                        {codexOpenAiStatus.login.userCode}
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          const code = codexOpenAiStatus.login.userCode ?? "";
                          void navigator.clipboard.writeText(code).then(
                            () => {
                              setCodexCodeCopied(true);
                              window.setTimeout(() => setCodexCodeCopied(false), 1800);
                            },
                            () => onToast("Không copy được mã — hãy bôi đen copy tay.", "error"),
                          );
                        }}
                        className="gap-1.5 text-[11px]"
                      >
                        {codexCodeCopied ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span>{codexCodeCopied ? "Đã copy" : "Copy mã"}</span>
                      </Button>
                      {codexOpenAiStatus.login.verificationUrl && (
                        <a
                          href={codexOpenAiStatus.login.verificationUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full text-[11px] font-medium bg-coastal-900 border border-coastal-400/30 text-coastal-200 hover:text-coastal-100"
                        >
                          <span>Mở trang xác nhận OpenAI</span>
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                  )}

                  <p className="text-[11px] text-zinc-400 leading-relaxed">
                    Nếu OpenAI báo chưa bật Device code, hãy mở{" "}
                    <strong className="text-zinc-200 font-medium">
                      ChatGPT Settings → Security
                    </strong>{" "}
                    và bật tuỳ chọn{" "}
                    <strong className="text-zinc-200 font-medium">Device code login</strong>. Hệ
                    thống tự kiểm tra mỗi 2.5 giây sau khi bạn xác nhận xong.
                  </p>
                </div>
              )}

              {codexOpenAiStatus?.login.status === "failed" && codexOpenAiStatus.login.error && (
                <div className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-400/25 text-[11px] text-rose-300">
                  {codexOpenAiStatus.login.error}
                </div>
              )}

              {codexOpenAiStatus?.authenticated &&
                (!codexOpenAiStatus.accounts || codexOpenAiStatus.accounts.length === 0) && (
                <div className="p-2.5 rounded-xl bg-agy-code/80 border border-white/[0.06] space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
                      ChatGPT Quota
                    </span>
                    <button
                      type="button"
                      disabled={codexOpenAiQuotaLoading}
                      onClick={() => onRefreshCodexOpenAiQuota?.(true)}
                      className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200 disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${codexOpenAiQuotaLoading ? "animate-spin" : ""}`}
                      />
                      <span>Cập nhật quota</span>
                    </button>
                  </div>

                  {codexOpenAiStatus.quota?.available &&
                  codexOpenAiStatus.quota.buckets.length > 0 ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {codexOpenAiStatus.quota.buckets.map((bucket) =>
                        bucket.windows.map((w) => {
                          const rem = Math.max(0, Math.min(100, Math.round(w.remainingPercent)));
                          const barTone =
                            rem >= 50
                              ? "bg-emerald-400"
                              : rem >= 15
                                ? "bg-amber-400"
                                : "bg-rose-400";
                          const pctTone =
                            rem >= 50
                              ? "text-emerald-300"
                              : rem >= 15
                                ? "text-amber-300"
                                : "text-rose-300";
                          const resetLabel = formatCodexQuotaReset(w.resetsAt);
                          return (
                            <div
                              key={`${bucket.limitId}:${w.id}`}
                              className="p-2 rounded-lg bg-agy-surface/70 border border-white/[0.06] space-y-1.5"
                            >
                              <div className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="text-zinc-300 font-medium truncate">
                                  {codexOpenAiStatus.quota!.buckets.length > 1
                                    ? `${bucket.limitName} · ${w.label}`
                                    : w.label}
                                </span>
                                <span className={`font-mono font-medium ${pctTone}`}>{rem}%</span>
                              </div>
                              <div className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                                <div
                                  className={`h-full rounded-full transition-all ${barTone}`}
                                  style={{ width: `${rem}%` }}
                                />
                              </div>
                              {resetLabel && (
                                <div className="text-[10px] text-zinc-500">
                                  Reset sau {resetLabel}
                                </div>
                              )}
                            </div>
                          );
                        }),
                      )}
                    </div>
                  ) : (
                    <div className="text-[11px] text-zinc-500">
                      {codexOpenAiStatus.quota?.error ||
                        "Chưa có thông số quota (sẽ cập nhật khi chạy turn hoặc bấm Cập nhật quota)."}
                    </div>
                  )}
                </div>
              )}

              {/* Codex Official Multi-Account List with Per-Account Quota */}
              {codexOpenAiStatus?.accounts && codexOpenAiStatus.accounts.length > 0 && (
                <div className="p-2.5 rounded-xl bg-agy-code/80 border border-white/[0.06] space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-400">
                      Tài khoản & Quota ChatGPT ({codexOpenAiStatus.accounts.length})
                    </span>
                    <button
                      type="button"
                      disabled={codexOpenAiQuotaLoading}
                      onClick={() => onRefreshCodexOpenAiQuota?.(true)}
                      className="inline-flex items-center gap-1 text-[11px] text-zinc-400 hover:text-zinc-200 disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${codexOpenAiQuotaLoading ? "animate-spin" : ""}`}
                      />
                      <span>Cập nhật quota</span>
                    </button>
                  </div>
                  <div className="space-y-2">
                    {codexOpenAiStatus.accounts.map((acc) => {
                      const accQuota =
                        acc.quota ??
                        (acc.isDefault && codexOpenAiStatus.quota?.available
                          ? codexOpenAiStatus.quota
                          : null);
                      return (
                        <div
                          key={acc.id}
                          className="p-2.5 rounded-lg bg-agy-surface/75 border border-white/[0.07] space-y-2"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className={`w-2 h-2 rounded-full shrink-0 ${
                                  acc.authenticated ? "bg-emerald-400" : "bg-zinc-600"
                                }`}
                              />
                              <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                                <span className="text-xs font-medium text-zinc-100 truncate">
                                  {acc.account?.email ||
                                    acc.label ||
                                    (acc.account?.type === "apiKey"
                                      ? `API Key (${acc.id})`
                                      : acc.id === "default"
                                        ? "Default"
                                        : acc.id)}
                                </span>
                                {acc.isDefault && (
                                  <span className="px-1.5 py-px rounded bg-coastal-900 border border-coastal-400/25 text-[9.5px] font-medium text-coastal-200">
                                    Mặc định
                                  </span>
                                )}
                                {acc.account?.planType && (
                                  <span className="px-1.5 py-px rounded bg-amber-950/60 border border-amber-400/20 text-[9.5px] font-medium text-amber-200">
                                    {acc.account.planType}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {!acc.isDefault && (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  disabled={codexOpenAiBusy !== null}
                                  onClick={() => void handleSetDefaultCodexAccount(acc.id)}
                                  className="text-[10.5px] py-1 px-2"
                                >
                                  Đặt mặc định
                                </Button>
                              )}
                              <Button
                                variant="secondary"
                                size="sm"
                                disabled={codexOpenAiBusy !== null}
                                onClick={() => void handleLogoutCodexOpenAi(acc.id)}
                                title="Đăng xuất tài khoản này"
                                className="text-[10.5px] py-1 px-2 text-rose-300 border-rose-400/20 hover:border-rose-400/40"
                              >
                                <LogOut className="w-3 h-3" />
                              </Button>
                            </div>
                          </div>

                          {accQuota?.available && accQuota.buckets.length > 0 ? (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1.5 border-t border-white/[0.06]">
                              {accQuota.buckets.map((bucket) =>
                                bucket.windows.map((w) => {
                                  const rem = Math.max(
                                    0,
                                    Math.min(100, Math.round(w.remainingPercent)),
                                  );
                                  const barTone =
                                    rem >= 50
                                      ? "bg-emerald-400"
                                      : rem >= 15
                                        ? "bg-amber-400"
                                        : "bg-rose-400";
                                  const pctTone =
                                    rem >= 50
                                      ? "text-emerald-300"
                                      : rem >= 15
                                        ? "text-amber-300"
                                        : "text-rose-300";
                                  const resetLabel = formatCodexQuotaReset(w.resetsAt);
                                  return (
                                    <div
                                      key={`${acc.id}:${bucket.limitId}:${w.id}`}
                                      className="p-2 rounded-lg bg-agy-code/70 border border-white/[0.05] space-y-1"
                                    >
                                      <div className="flex items-center justify-between gap-2 text-[11px]">
                                        <span className="text-zinc-300 font-medium truncate">
                                          {accQuota.buckets.length > 1
                                            ? `${bucket.limitName} · ${w.label}`
                                            : w.label}
                                        </span>
                                        <span className={`font-mono font-medium shrink-0 ${pctTone}`}>
                                          {rem}%
                                        </span>
                                      </div>
                                      <div className="h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                                        <div
                                          className={`h-full rounded-full transition-all ${barTone}`}
                                          style={{ width: `${rem}%` }}
                                        />
                                      </div>
                                      {resetLabel && (
                                        <div className="text-[10px] text-zinc-500">
                                          Reset sau {resetLabel}
                                        </div>
                                      )}
                                    </div>
                                  );
                                }),
                              )}
                            </div>
                          ) : (
                            <div className="text-[11px] text-zinc-500 pt-1 border-t border-white/[0.05]">
                              {accQuota?.error ||
                                "Chưa có thông số quota — bấm Cập nhật quota để tải."}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!codexOpenAiStatus?.installed || codexOpenAiBusy !== null}
                  onClick={() =>
                    void handleStartCodexDeviceLogin(
                      (codexOpenAiStatus?.accounts?.length ?? 0) > 0 ? { addNew: true } : undefined,
                    )
                  }
                  className="gap-1.5 font-medium"
                >
                  {codexOpenAiBusy === "login-device" ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" />
                  )}
                  <span>
                    {(codexOpenAiStatus?.accounts?.length ?? 0) > 0
                      ? "Thêm tài khoản ChatGPT (Device Code)"
                      : "Đăng nhập ChatGPT (Device Code)"}
                  </span>
                </Button>

                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!codexOpenAiStatus?.installed || codexOpenAiBusy !== null}
                  onClick={() => setCodexOpenAiKeyOpen((v) => !v)}
                  className="gap-1.5"
                >
                  <KeyRound className="w-3.5 h-3.5 text-zinc-400" />
                  <span>Dùng OpenAI API Key...</span>
                </Button>

                {codexOpenAiStatus?.authenticated &&
                  (!codexOpenAiStatus.accounts || codexOpenAiStatus.accounts.length === 0) && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={codexOpenAiBusy !== null}
                      onClick={() => void handleLogoutCodexOpenAi()}
                      className="gap-1.5 ml-auto text-rose-300 border-rose-400/20 hover:border-rose-400/40"
                    >
                      {codexOpenAiBusy === "logout" ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <LogOut className="w-3.5 h-3.5" />
                      )}
                      <span>Đăng xuất</span>
                    </Button>
                  )}
              </div>

              {codexOpenAiKeyOpen && (
                <div className="pt-2 border-t border-white/[0.06] flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                  <input
                    type="password"
                    value={codexOpenAiKeyInput}
                    onChange={(e) => setCodexOpenAiKeyInput(e.target.value)}
                    placeholder="sk-..."
                    autoComplete="off"
                    className="flex-1 bg-agy-code border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-base sm:text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-400/50"
                  />
                  <Button
                    variant="coastal"
                    size="sm"
                    disabled={codexOpenAiBusy === "login-key" || !codexOpenAiKeyInput.trim()}
                    onClick={() => void handleStartCodexApiKeyLogin()}
                    className="gap-1.5 justify-center"
                  >
                    {codexOpenAiBusy === "login-key" && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    )}
                    <span>Lưu API Key</span>
                  </Button>
                </div>
              )}
            </div>

            {/* Egress Proxy / VPN Gate for Hub Engines */}
            <div className="p-3.5 rounded-xl bg-agy-surface/75 border border-white/[0.08] space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Globe className="w-4 h-4 text-coastal-300 shrink-0" />
                  <span className="text-xs font-semibold text-zinc-100">
                    Egress Proxy / VPN Gate (Hub Engines)
                  </span>
                  {settings?.egressProxySource === "env" && (
                    <span className="px-1.5 py-px rounded bg-amber-950/60 border border-amber-400/20 text-[10px] font-mono text-amber-200">
                      ENV
                    </span>
                  )}
                </div>

                <span
                  className={`inline-flex items-center gap-1.5 text-[11px] font-mono px-2 py-0.5 rounded-full border ${
                    settings?.egressProxyConfigured
                      ? "bg-emerald-500/12 border-emerald-400/25 text-emerald-300"
                      : egressProxyRequired
                        ? "bg-amber-500/12 border-amber-400/25 text-amber-300"
                        : "bg-white/[0.04] border-white/[0.08] text-zinc-400"
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      settings?.egressProxyConfigured
                        ? "bg-emerald-400"
                        : egressProxyRequired
                          ? "bg-amber-400"
                          : "bg-zinc-500"
                    }`}
                  />
                  {settings?.egressProxyConfigured
                    ? "Đang route qua Gate"
                    : egressProxyRequired
                      ? "Thiếu Gate (Fail-closed)"
                      : "Trực tiếp (VPS IP)"}
                </span>
              </div>

              <p className="text-[11px] text-zinc-400 leading-relaxed">
                Đẩy riêng outbound traffic của{" "}
                <span className="font-mono text-zinc-300">codex-openai</span> /{" "}
                <span className="font-mono text-zinc-300">codex</span> trên VPS qua proxy ở máy
                nhà (<span className="font-mono text-zinc-300">socks5h://</span> hoặc{" "}
                <span className="font-mono text-zinc-300">http://</span>) để ra cùng 1 IP
                residential. Loopback MCP (<span className="font-mono text-zinc-300">127.0.0.1</span>
                ) luôn đi local.
              </p>

              {settings?.egressProxyMaskedUrl && (
                <div className="text-[11px] text-zinc-400 flex items-center gap-1.5 flex-wrap">
                  <span>Đang dùng:</span>
                  <span className="font-mono text-zinc-200 bg-agy-code px-2 py-0.5 rounded border border-white/[0.07]">
                    {settings.egressProxyMaskedUrl}
                  </span>
                </div>
              )}

              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
                <input
                  type="text"
                  value={egressProxyInput}
                  onChange={(e) => setEgressProxyInput(e.target.value)}
                  disabled={settings?.egressProxySource === "env"}
                  placeholder={
                    settings?.egressProxySource === "env"
                      ? "Cố định bởi STUDIO_EGRESS_PROXY_URL"
                      : settings?.egressProxyConfigured
                        ? "Nhập URL mới để thay thế (vd: socks5h://127.0.0.1:10808)"
                        : "socks5h://127.0.0.1:10808 hoặc http://user:pass@100.x.y.z:8080"
                  }
                  autoComplete="off"
                  className="flex-1 bg-agy-code border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-base sm:text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-400/50 disabled:opacity-60"
                />
                <Button
                  variant="coastal"
                  size="sm"
                  disabled={
                    egressProxyBusy !== null ||
                    (!egressProxyInput.trim() && !settings?.egressProxyConfigured)
                  }
                  onClick={() => void handleTestEgressProxy()}
                  className="gap-1.5 justify-center shrink-0"
                >
                  {egressProxyBusy === "test" ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <RefreshCw className="w-3.5 h-3.5" />
                  )}
                  <span>Kiểm tra IP ra</span>
                </Button>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <label className="inline-flex items-center gap-2 text-[11px] text-zinc-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={egressProxyRequired}
                    onChange={(e) => setEgressProxyRequired(e.target.checked)}
                    className="rounded border-white/20 bg-agy-code accent-agy-accent"
                  />
                  <span>Fail-closed: chặn chạy nếu VPN Gate không sẵn sàng (không fallback ra IP VPS)</span>
                </label>

                <div className="flex items-center gap-2">
                  {settings?.egressProxyConfigured && settings.egressProxySource !== "env" && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={egressProxyBusy !== null}
                      onClick={() => void handleClearEgressProxy()}
                      className="text-rose-300 border-rose-400/20 hover:border-rose-400/40"
                    >
                      {egressProxyBusy === "clear" ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <span>Tắt Gate</span>
                      )}
                    </Button>
                  )}
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={
                      egressProxyBusy !== null ||
                      (!egressProxyInput.trim() &&
                        egressProxyRequired === Boolean(settings?.egressProxyRequired))
                    }
                    onClick={() => void handleSaveEgressProxy()}
                    className="gap-1.5"
                  >
                    {egressProxyBusy === "save" && (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    )}
                    <span>Lưu Gate</span>
                  </Button>
                </div>
              </div>

              {egressProxyProbe && (
                <div
                  className={`p-2.5 rounded-lg border text-[11px] font-mono break-words ${
                    egressProxyProbe.ok
                      ? "bg-emerald-500/10 border-emerald-400/25 text-emerald-300"
                      : "bg-rose-500/10 border-rose-400/25 text-rose-300"
                  }`}
                >
                  {egressProxyProbe.ok ? (
                    <span>
                      OK · IP ra: <strong>{egressProxyProbe.egressIp ?? "unknown"}</strong>
                      {egressProxyProbe.country ? ` (${egressProxyProbe.country})` : ""}
                      {egressProxyProbe.colo ? ` · CF ${egressProxyProbe.colo}` : ""} ·{" "}
                      {egressProxyProbe.latencyMs}ms
                    </span>
                  ) : (
                    <span>{egressProxyProbe.error || "Probe failed"}</span>
                  )}
                </div>
              )}
            </div>

            {/* Infisical Cloud Static Secrets */}
            <div className="p-3.5 rounded-xl bg-agy-surface/75 border border-white/[0.08] space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <KeyRound className="w-4 h-4 text-agy-accent shrink-0" />
                  <span className="text-xs font-semibold text-zinc-100">
                    Infisical Cloud (Static Secrets)
                  </span>
                  {settings?.infisical?.configured && settings.infisical.environment && (
                    <span className="px-1.5 py-px rounded bg-amber-950/60 border border-amber-400/20 text-[10px] font-mono text-amber-200">
                      {settings.infisical.environment}
                      {settings.infisical.secretPath && settings.infisical.secretPath !== "/"
                        ? `:${settings.infisical.secretPath}`
                        : ""}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <span
                    className={`inline-flex items-center gap-1.5 text-[11px] font-mono px-2 py-0.5 rounded-full border ${
                      settings?.infisical?.configured
                        ? settings.infisical.error
                          ? "bg-rose-500/12 border-rose-400/25 text-rose-300"
                          : "bg-emerald-500/12 border-emerald-400/25 text-emerald-300"
                        : "bg-white/[0.04] border-white/[0.08] text-zinc-400"
                    }`}
                  >
                    <span
                      className={`w-1.5 h-1.5 rounded-full ${
                        settings?.infisical?.configured
                          ? settings.infisical.error
                            ? "bg-rose-400"
                            : "bg-emerald-400"
                          : "bg-zinc-500"
                      }`}
                    />
                    {settings?.infisical?.configured
                      ? settings.infisical.error
                        ? "Lỗi đồng bộ"
                        : `${settings.infisical.loadedCount} keys`
                      : "Chưa bật"}
                  </span>

                  {settings?.infisical?.configured && (
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={infisicalReloading}
                      onClick={() => void handleReloadInfisical()}
                      className="gap-1.5 text-[11px]"
                    >
                      <RefreshCw
                        className={`w-3 h-3 ${infisicalReloading ? "animate-spin" : ""}`}
                      />
                      <span>Đồng bộ</span>
                    </Button>
                  )}
                </div>
              </div>

              {settings?.infisical?.configured ? (
                <div className="space-y-1.5 text-[11px] text-zinc-400">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {settings.infisical.siteUrl && (
                      <span className="font-mono text-zinc-300">{settings.infisical.siteUrl}</span>
                    )}
                    {settings.infisical.lastSyncedAt && (
                      <span>
                        Sync gần nhất:{" "}
                        <span className="font-mono text-zinc-300">
                          {new Date(settings.infisical.lastSyncedAt).toLocaleTimeString()}
                        </span>
                      </span>
                    )}
                  </div>
                  {settings.infisical.loadedKeys.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {settings.infisical.loadedKeys.map((k) => (
                        <span
                          key={k}
                          className="px-1.5 py-0.5 rounded bg-agy-code border border-white/[0.07] font-mono text-[10px] text-zinc-300"
                        >
                          {k}
                        </span>
                      ))}
                    </div>
                  )}
                  {settings.infisical.error && (
                    <div className="p-2 rounded-lg bg-rose-500/10 border border-rose-400/25 text-rose-300 font-mono text-[10.5px] break-words">
                      {settings.infisical.error}
                    </div>
                  )}
                </div>
              ) : (
                <p className="text-[11px] text-zinc-400 leading-relaxed">
                  Đặt{" "}
                  <span className="font-mono text-zinc-300">
                    INFISICAL_CLIENT_ID / INFISICAL_CLIENT_SECRET / INFISICAL_PROJECT_ID
                  </span>{" "}
                  trong <span className="font-mono text-zinc-300">/etc/token-studio/env</span> để
                  kéo tập trung các static secrets (API keys, proxy URL, SF token…) từ Infisical
                  Cloud lúc boot và hỗ trợ đồng bộ nóng. OAuth session của Codex/AGY vẫn tự refresh
                  local trên Hub.
                </p>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="space-y-1">
                <label className="text-xs font-medium text-zinc-300">OpenCode Daemon URL</label>
                <input
                  value={openCodeUrl}
                  onChange={(e) => setOpenCodeUrl(e.target.value)}
                  className="w-full bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-base sm:text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-400/50"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-zinc-300">ACP Binary Command</label>
                <input
                  value={acpCommand}
                  onChange={(e) => setAcpCommand(e.target.value)}
                  placeholder="qwen / opencode / agy"
                  className="w-full bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-base sm:text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-400/50"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-zinc-300">ACP Args</label>
                <input
                  value={acpArgs}
                  onChange={(e) => setAcpArgs(e.target.value)}
                  placeholder="--acp / acp"
                  className="w-full bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2 sm:py-1.5 text-base sm:text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-400/50"
                />
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-semibold text-zinc-200">Adapter Diagnostics</div>
                <span className="text-[10.5px] text-zinc-500">
                  Pure Hub hỗ trợ Codex, Codex Official & Antigravity
                </span>
              </div>
              <div className="space-y-1.5">
                {adapters.map((a) => {
                  const isPureHubActive =
                    a.id === "codex" || a.id === "codex-openai" || a.id === "agy-acp";
                  return (
                    <div
                      key={a.id}
                      className={`p-3 rounded-xl border flex items-start justify-between gap-2 text-xs ${
                        isPureHubActive
                          ? "bg-agy-surface/70 border-white/[0.08]"
                          : "bg-agy-surface/35 border-white/[0.05] opacity-60"
                      }`}
                    >
                      <div className="space-y-0.5 min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap font-medium text-zinc-200">
                          {a.available && isPureHubActive ? (
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          ) : (
                            <XCircle className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                          )}
                          <span>{a.label}</span>
                          {isPureHubActive ? (
                            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-amber-400/10 text-amber-300 border border-amber-400/20">
                              Pure Hub active
                            </span>
                          ) : (
                            <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-white/[0.04] text-zinc-500 border border-white/[0.07]">
                              Không hỗ trợ trên Pure Hub
                            </span>
                          )}
                        </div>
                        <p className="text-[11px] text-zinc-400">
                          Protocol: <span className="font-mono">{a.protocol}</span>
                          {a.version ? ` · ${a.version}` : ""}
                        </p>
                        {isPureHubActive && !a.available && (a.installHint || a.reason) && (
                          <p className="text-[10.5px] font-mono text-amber-300/90">
                            {a.installHint || a.reason}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}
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
