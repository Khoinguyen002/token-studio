import type {
  HqAgentProfile,
  HqApprovalPolicy,
  HqModelOption,
  HqProjectLock,
  HqProviderCatalog,
  HqTrustedAdapterId,
  ProjectRecord,
  ProjectRunbook,
  RemoteNodeSummary,
} from "@studio/protocol";
import { ChevronDown, Lock, RefreshCw, RotateCcw, Save, ShieldCheck, Unlock } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type SelectHTMLAttributes,
} from "react";
import { api } from "../../lib/api";
import type { NotifyFn } from "../ToastViewport";
import { Button } from "../ui/Button";

type TrustedAdapterId = Exclude<HqTrustedAdapterId, "muse">;

/** Shared field chrome for HQ settings: elevated surface, custom chevron,
 *  clear hover/focus — same pattern as SettingsModal selects. */
const HQ_FIELD_CLASS =
  "border border-white/[0.1] bg-agy-elevated text-[13px] font-medium text-zinc-100 transition-[border-color,background-color,box-shadow] duration-150 hover:border-white/[0.2] hover:bg-white/[0.06] focus:outline-none focus:border-amber-400/50 focus:ring-2 focus:ring-agy-accent/40 disabled:cursor-not-allowed disabled:opacity-50 [color-scheme:dark]";

function HqSelect({
  pill = false,
  children,
  ...props
}: SelectHTMLAttributes<HTMLSelectElement> & { pill?: boolean; children: ReactNode }) {
  return (
    <span className={`relative ${pill ? "inline-block max-w-full" : "block w-full"}`}>
      <select
        {...props}
        className={`${HQ_FIELD_CLASS} w-full cursor-pointer appearance-none truncate ${
          pill ? "h-[34px] rounded-full pl-3 pr-8 text-xs" : "h-10 rounded-xl pl-3 pr-9"
        }`}
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden="true"
        className={`pointer-events-none absolute top-1/2 -translate-y-1/2 text-zinc-400 ${
          pill ? "right-2.5 h-3.5 w-3.5" : "right-3 h-4 w-4"
        }`}
      />
    </span>
  );
}

const APPROVAL_POLICY_OPTIONS: Array<{ value: HqApprovalPolicy; label: string; hint: string }> = [
  {
    value: "auto_deploy",
    label: "Tự động deploy (không hỏi duyệt)",
    hint: "@devops tự xác minh conv gốc qua studio_conversations rồi commit, push, build & deploy cho cả Muse, Chief HQ và các conv thường.",
  },
  {
    value: "always_ask",
    label: "Luôn hỏi duyệt",
    hint: "Mọi thao tác deploy chạm prod đều hiện hộp thoại xác nhận.",
  },
  {
    value: "auto_web_only",
    label: "Tự duyệt web-only",
    hint: "Chỉ tự chạy khi diff nằm gọn trong web/static và không restart server.",
  },
  {
    value: "never_auto",
    label: "Khóa chặt hoàn toàn",
    hint: "Hỏi duyệt cả những thao tác kiểm tra hạ tầng quan trọng.",
  },
];

const DEVOPS_COMPACT_THRESHOLD_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 60_000, label: "60.000 tokens" },
  { value: 80_000, label: "80.000 tokens (khuyên dùng)" },
  { value: 120_000, label: "120.000 tokens" },
  { value: 160_000, label: "160.000 tokens" },
  { value: 240_000, label: "240.000 tokens" },
  { value: 0, label: "Tắt tự động compact" },
];

const DEFAULT_ADAPTER_OPTIONS: Array<{ id: TrustedAdapterId; label: string }> = [
  { id: "codex-openai", label: "Codex (ChatGPT / OpenAI)" },
  { id: "agy-acp", label: "Antigravity ACP" },
  { id: "claude-code", label: "Anthropic Compat" },
  { id: "codex", label: "OpenAI Compat" },
];

export function HqSettingsTab({
  projects,
  nodes = [],
  activeNodeId = null,
  onOpenDevOps,
  onToast,
}: {
  projects: ProjectRecord[];
  nodes?: RemoteNodeSummary[];
  activeNodeId?: string | null;
  onOpenDevOps?: () => void;
  onToast: NotifyFn;
}) {
  const [loading, setLoading] = useState(true);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingRunbook, setSavingRunbook] = useState(false);
  const [unlockingId, setUnlockingId] = useState<string | null>(null);

  const [providers, setProviders] = useState<HqProviderCatalog[]>([]);
  const [activeRole, setActiveRole] = useState<"chief" | "lead" | "devops">("chief");
  const [chiefScopeNodeId, setChiefScopeNodeId] = useState<string>(
    activeNodeId ?? nodes[0]?.id ?? "",
  );
  const [devopsScopeNodeId, setDevopsScopeNodeId] = useState<string>("");
  const [leadScopeProjectId, setLeadScopeProjectId] = useState<string>("");
  const [allProfiles, setAllProfiles] = useState<HqAgentProfile[]>([]);
  const profilesSeqRef = useRef(0);
  const [effectiveChiefByScope, setEffectiveChiefByScope] = useState<Record<string, HqAgentProfile | null>>({});
  const [effectiveDevopsByScope, setEffectiveDevopsByScope] = useState<Record<string, HqAgentProfile | null>>({});
  const [effectiveProfiles, setEffectiveProfiles] = useState<{
    leadDefault: HqAgentProfile | null;
    devops: HqAgentProfile | null;
  }>({ leadDefault: null, devops: null });

  const [adapterId, setAdapterId] = useState<TrustedAdapterId>("codex-openai");
  const [accountId, setAccountId] = useState<string>("");
  const [model, setModel] = useState<string>("");
  const [thinkingLevel, setThinkingLevel] = useState<string>("");
  const [approvalPolicy, setApprovalPolicy] = useState<HqApprovalPolicy>("always_ask");
  const [compactTokenThreshold, setCompactTokenThreshold] = useState<number>(80_000);

  const [runbooksByProject, setRunbooksByProject] = useState<Record<string, ProjectRunbook>>({});
  const [selectedProjectId, setSelectedProjectId] = useState<string>(projects[0]?.id ?? "");
  const [deployScript, setDeployScript] = useState("");
  const [runbookMarkdown, setRunbookMarkdown] = useState("");

  const [locks, setLocks] = useState<HqProjectLock[]>([]);

  const nodeNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const n of nodes) m.set(n.id, n.name);
    return m;
  }, [nodes]);

  const projectNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of projects) m.set(p.id, p.name);
    return m;
  }, [projects]);

  const activeProfileId =
    activeRole === "chief"
      ? chiefScopeNodeId
        ? `chief:${chiefScopeNodeId}`
        : "chief"
      : activeRole === "devops"
        ? devopsScopeNodeId
          ? `devops:${devopsScopeNodeId}`
          : "devops"
        : leadScopeProjectId
          ? `lead:${leadScopeProjectId}`
          : "lead:default";

  const savedActiveProfile = useMemo(
    () => allProfiles.find((p) => p.id === activeProfileId) ?? null,
    [activeProfileId, allProfiles],
  );

  const effectiveActiveProfile = useMemo(() => {
    if (savedActiveProfile) return savedActiveProfile;
    if (activeRole === "chief") {
      if (chiefScopeNodeId) {
        const globalChief = allProfiles.find((p) => p.id === "chief");
        if (globalChief) return globalChief;
      }
      return effectiveChiefByScope[chiefScopeNodeId] ?? null;
    }
    if (activeRole === "devops") {
      if (devopsScopeNodeId) {
        const globalDevops = allProfiles.find((p) => p.id === "devops");
        if (globalDevops) return globalDevops;
      }
      return effectiveDevopsByScope[devopsScopeNodeId] ?? effectiveProfiles.devops;
    }
    if (leadScopeProjectId) {
      return allProfiles.find((p) => p.id === "lead:default") ?? effectiveProfiles.leadDefault;
    }
    return effectiveProfiles.leadDefault;
  }, [activeRole, allProfiles, chiefScopeNodeId, devopsScopeNodeId, effectiveChiefByScope, effectiveDevopsByScope, effectiveProfiles, leadScopeProjectId, savedActiveProfile]);

  const sortedProviders = useMemo(() => {
    if (providers.length === 0) return [];
    return [...providers].sort((a, b) => Number(b.available) - Number(a.available));
  }, [providers]);

  const activeProvider = useMemo(
    () => sortedProviders.find((p) => p.adapterId === adapterId) ?? null,
    [adapterId, sortedProviders],
  );

  const activeAccounts = useMemo(() => activeProvider?.accounts ?? [], [activeProvider]);

  const activeModelOptions = useMemo((): HqModelOption[] => {
    if (!activeProvider) return [];
    if (activeAccounts.length > 0 && accountId) {
      const acc = activeAccounts.find((a) => a.id === accountId);
      if (acc && acc.models.length > 0) return acc.models;
    }
    return activeProvider.models;
  }, [accountId, activeAccounts, activeProvider]);

  const activeModelMeta = useMemo(
    () => activeModelOptions.find((m) => m.id === model) ?? null,
    [activeModelOptions, model],
  );

  const applyProfileToForm = useCallback((profile: HqAgentProfile | null, roleForDefault?: "chief" | "lead" | "devops") => {
    if (!profile) {
      setAccountId("");
      setModel("");
      setThinkingLevel("");
      setApprovalPolicy(roleForDefault === "devops" ? "auto_deploy" : "always_ask");
      setCompactTokenThreshold(80_000);
      return;
    }
    const nextAdapter = profile.adapterId as TrustedAdapterId;
    setAdapterId(nextAdapter);
    setAccountId(profile.accountId ?? "");
    setModel(profile.model);
    setThinkingLevel(profile.thinkingLevel ?? "");
    setApprovalPolicy(profile.approvalPolicy);
    setCompactTokenThreshold(profile.compactTokenThreshold ?? 80_000);
  }, []);

  const loadProfilesForScope = useCallback(async (scopeNodeId: string, role: "chief" | "devops" = "chief") => {
    const seq = ++profilesSeqRef.current;
    try {
      const profilesRes = await api.hqProfiles(scopeNodeId || null);
      if (seq !== profilesSeqRef.current) return;
      setAllProfiles(profilesRes.profiles);
      if (role === "chief") {
        setEffectiveChiefByScope((prev) => ({
          ...prev,
          [scopeNodeId]: profilesRes.effectiveChief,
        }));
      } else {
        setEffectiveDevopsByScope((prev) => ({
          ...prev,
          [scopeNodeId]: profilesRes.effectiveDevops,
        }));
      }
      setEffectiveProfiles({
        leadDefault: profilesRes.effectiveLeadDefault,
        devops: profilesRes.effectiveDevops,
      });
    } catch (err) {
      if (seq !== profilesSeqRef.current) return;
      onToast(err instanceof Error ? err.message : "Không tải được profile HQ", "error");
    }
  }, [onToast]);

  const loadAll = useCallback(
    async (refreshModels = false) => {
      setLoading(true);
      const scopeKey = chiefScopeNodeId;
      const seq = ++profilesSeqRef.current;
      try {
        const [modelsRes, profilesRes, runbooksRes, locksRes] = await Promise.all([
          api.hqModels(refreshModels),
          api.hqProfiles(scopeKey || null),
          api.hqRunbooks(),
          api.hqLocks(activeNodeId),
        ]);
        const nonMuseProviders = (modelsRes.providers ?? []).filter(
          (p) => (p.adapterId as string) !== "muse",
        );
        setProviders(nonMuseProviders);
        if (seq === profilesSeqRef.current) {
          setAllProfiles(profilesRes.profiles);
          setEffectiveChiefByScope((prev) => ({
            ...prev,
            [scopeKey]: profilesRes.effectiveChief,
          }));
          setEffectiveDevopsByScope((prev) => ({
            ...prev,
            [devopsScopeNodeId]: profilesRes.effectiveDevops,
          }));
          setEffectiveProfiles({
            leadDefault: profilesRes.effectiveLeadDefault,
            devops: profilesRes.effectiveDevops,
          });
        }

        const rbMap: Record<string, ProjectRunbook> = {};
        for (const item of runbooksRes.runbooks) {
          rbMap[item.projectId] = item.runbook;
        }
        setRunbooksByProject(rbMap);
        setLocks(locksRes.locks);

        const targetProjId =
          selectedProjectId && runbooksRes.runbooks.some((r) => r.projectId === selectedProjectId)
            ? selectedProjectId
            : (runbooksRes.runbooks[0]?.projectId ?? projects[0]?.id ?? "");
        setSelectedProjectId(targetProjId);
        if (targetProjId && rbMap[targetProjId]) {
          setDeployScript(rbMap[targetProjId]!.deployScript ?? "");
          setRunbookMarkdown(rbMap[targetProjId]!.runbookMarkdown ?? "");
        }
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Không tải được cấu hình HQ", "error");
      } finally {
        setLoading(false);
      }
    },
    [activeNodeId, chiefScopeNodeId, devopsScopeNodeId, onToast, projects, selectedProjectId],
  );

  useEffect(() => {
    void loadAll(false);
    // Initial fetch on mount; user can click Làm mới to force refresh live models.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (activeRole === "chief") {
      if (Object.prototype.hasOwnProperty.call(effectiveChiefByScope, chiefScopeNodeId)) return;
      void loadProfilesForScope(chiefScopeNodeId, "chief");
      return;
    }
    if (activeRole === "devops") {
      if (Object.prototype.hasOwnProperty.call(effectiveDevopsByScope, devopsScopeNodeId)) return;
      void loadProfilesForScope(devopsScopeNodeId, "devops");
    }
  }, [activeRole, chiefScopeNodeId, devopsScopeNodeId, effectiveChiefByScope, effectiveDevopsByScope, loadProfilesForScope]);

  useEffect(() => {
    applyProfileToForm(effectiveActiveProfile, activeRole);
  }, [activeProfileId, activeRole, applyProfileToForm, effectiveActiveProfile]);

  useEffect(() => {
    if (!activeProvider) return;
    if (accountId && activeAccounts.length > 0 && !activeAccounts.some((a) => a.id === accountId)) {
      setAccountId("");
      return;
    }
    if (activeModelMeta) {
      const levels = activeModelMeta.thinkingLevels ?? [];
      if (levels.length === 0 && thinkingLevel) {
        setThinkingLevel("");
      } else if (levels.length > 0 && thinkingLevel && !levels.includes(thinkingLevel)) {
        setThinkingLevel(activeModelMeta.defaultThinkingLevel ?? "");
      }
    }
  }, [accountId, activeAccounts, activeModelMeta, activeProvider, thinkingLevel]);

  useEffect(() => {
    if (!selectedProjectId) return;
    const rb = runbooksByProject[selectedProjectId];
    setDeployScript(rb?.deployScript ?? "");
    setRunbookMarkdown(rb?.runbookMarkdown ?? "");
  }, [runbooksByProject, selectedProjectId]);

  const handleAdapterChange = (nextAdapter: TrustedAdapterId) => {
    setAdapterId(nextAdapter);
    const prov = sortedProviders.find((p) => p.adapterId === nextAdapter);
    const defAcc =
      prov?.accounts?.find((a) => a.isDefault && a.authenticated) ??
      prov?.accounts?.find((a) => a.authenticated) ??
      prov?.accounts?.[0];
    setAccountId(defAcc?.id ?? "");
    const nextModels = defAcc?.models?.length ? defAcc.models : (prov?.models ?? []);
    const chosen =
      nextModels.find((m) => m.id === (defAcc?.defaultModel ?? prov?.defaultModel)) ??
      nextModels[0];
    setModel(chosen?.id ?? "");
    setThinkingLevel(chosen?.defaultThinkingLevel ?? "");
  };

  const handleAccountChange = (nextAccountId: string) => {
    setAccountId(nextAccountId);
    const acc = activeAccounts.find((a) => a.id === nextAccountId);
    const nextModels = acc?.models?.length ? acc.models : (activeProvider?.models ?? []);
    if (nextModels.length > 0 && !nextModels.some((m) => m.id === model)) {
      const chosen =
        nextModels.find((m) => m.id === acc?.defaultModel) ?? nextModels[0]!;
      setModel(chosen.id);
      setThinkingLevel(chosen.defaultThinkingLevel ?? "");
      return;
    }
    const matched = nextModels.find((m) => m.id === model);
    if (matched) {
      const levels = matched.thinkingLevels ?? [];
      if (levels.length === 0) {
        setThinkingLevel("");
      } else if (thinkingLevel && !levels.includes(thinkingLevel)) {
        setThinkingLevel(matched.defaultThinkingLevel ?? "");
      }
    }
  };

  const handleSaveProfile = async () => {
    const trimmedModel = model.trim();
    const roleLabel =
      activeRole === "chief"
        ? chiefScopeNodeId
          ? `Chief · ${nodeNameById.get(chiefScopeNodeId) ?? chiefScopeNodeId}`
          : "Chief (mặc định toàn Hub)"
        : activeRole === "devops"
          ? devopsScopeNodeId
            ? `@devops · ${nodeNameById.get(devopsScopeNodeId) ?? devopsScopeNodeId}`
            : "@devops (mặc định toàn Hub)"
          : leadScopeProjectId
            ? `Lead · ${projectNameById.get(leadScopeProjectId) ?? leadScopeProjectId}`
            : "Project Lead (mặc định)";
    if (!trimmedModel) {
      onToast(`Vui lòng chọn model khả dụng cho ${roleLabel}.`, "error");
      return;
    }
    const supportedThinking = activeModelMeta?.thinkingLevels ?? [];
    const safeThinking =
      activeModelMeta
        ? supportedThinking.length > 0 && supportedThinking.includes(thinkingLevel)
          ? thinkingLevel
          : null
        : thinkingLevel.trim() || null;
    setSavingProfile(true);
    try {
      const res = await api.hqUpsertProfile(activeProfileId, {
        id: activeProfileId,
        role: activeRole,
        projectId: activeRole === "lead" ? (leadScopeProjectId || null) : null,
        adapterId,
        accountId: accountId.trim() || null,
        model: trimmedModel,
        thinkingLevel: safeThinking,
        approvalPolicy,
        compactTokenThreshold: activeRole === "devops" ? compactTokenThreshold : 80_000,
      });
      setAllProfiles((prev) => {
        const rest = prev.filter((p) => p.id !== res.profile.id);
        return [...rest, res.profile];
      });
      if (activeRole === "chief") {
        setEffectiveChiefByScope((prev) => ({
          ...prev,
          [chiefScopeNodeId]: res.profile,
        }));
      } else if (activeRole === "devops") {
        setEffectiveDevopsByScope((prev) => ({
          ...prev,
          [devopsScopeNodeId]: res.profile,
        }));
      }
      setEffectiveProfiles((prev) => ({
        leadDefault: activeProfileId === "lead:default" ? res.profile : prev.leadDefault,
        devops: activeProfileId === "devops" ? res.profile : prev.devops,
      }));
      onToast(`Đã lưu cấu hình ${roleLabel}.`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : `Lưu profile ${roleLabel} thất bại`, "error");
    } finally {
      setSavingProfile(false);
    }
  };

  const handleResetProfile = async () => {
    if (!savedActiveProfile) return;
    setSavingProfile(true);
    const scopeKey = activeRole === "devops" ? devopsScopeNodeId : chiefScopeNodeId;
    const seq = ++profilesSeqRef.current;
    try {
      await api.hqDeleteProfile(activeProfileId);
      const refreshed = await api.hqProfiles(scopeKey || null);
      if (seq !== profilesSeqRef.current) return;
      setAllProfiles(refreshed.profiles);
      if (activeRole === "devops") {
        setEffectiveDevopsByScope((prev) => ({
          ...prev,
          [scopeKey]: refreshed.effectiveDevops,
        }));
      } else {
        setEffectiveChiefByScope((prev) => ({
          ...prev,
          [scopeKey]: refreshed.effectiveChief,
        }));
      }
      setEffectiveProfiles({
        leadDefault: refreshed.effectiveLeadDefault,
        devops: refreshed.effectiveDevops,
      });
      onToast("Đã reset profile về mặc định tự động.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Reset profile thất bại", "error");
    } finally {
      setSavingProfile(false);
    }
  };

  const handleSaveRunbook = async () => {
    if (!selectedProjectId) return;
    setSavingRunbook(true);
    try {
      const existing = runbooksByProject[selectedProjectId];
      const res = await api.hqUpsertRunbook(selectedProjectId, {
        projectId: selectedProjectId,
        deployScript: deployScript.trim() || null,
        runbookMarkdown,
        requireRestartGlobs: existing?.requireRestartGlobs ?? ["apps/server/**", "packages/**"],
        webOnlyGlobs: existing?.webOnlyGlobs ?? ["apps/web/**"],
      });
      setRunbooksByProject((prev) => ({ ...prev, [selectedProjectId]: res.runbook }));
      onToast("Đã lưu runbook deploy cho project.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Lưu runbook thất bại", "error");
    } finally {
      setSavingRunbook(false);
    }
  };

  const handleUnlock = async (projectId: string) => {
    setUnlockingId(projectId);
    try {
      await api.hqReleaseLock(projectId, activeNodeId);
      setLocks((prev) => prev.filter((l) => l.projectId !== projectId));
      onToast("Đã gỡ khoá ghi cho project.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Gỡ khoá thất bại", "error");
    } finally {
      setUnlockingId(null);
    }
  };

  const thinkingOptions = activeModelMeta?.thinkingLevels ?? [];
  const hasSavedModelOutsideLiveList = Boolean(
    model && !activeModelOptions.some((m) => m.id === model),
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-zinc-400">
          Provider &amp; model được load động từ server (loại trừ{" "}
          <code className="agy-code-chip px-1 rounded">muse</code>). Chief (L1) cấu hình riêng theo từng node.
        </p>
        <Button
          size="sm"
          variant="secondary"
          disabled={loading}
          onClick={() => void loadAll(true)}
          className="gap-1.5 shrink-0"
        >
          <RefreshCw aria-hidden="true" className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          <span>Làm mới</span>
        </Button>
      </div>

      {/* Section 1: Persistent HQ Agent Profiles */}
      <section className="rounded-2xl border border-white/[0.08] bg-agy-surface p-4 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 flex-wrap">
            {(
              [
                { id: "chief", label: "Chief (L1)" },
                { id: "lead", label: "Project Lead (L2)" },
                { id: "devops", label: "@devops (L2-Ops)" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveRole(tab.id)}
                className={`rounded-full px-3 py-1 text-xs font-semibold transition-colors cursor-pointer ${
                  activeRole === tab.id
                    ? "bg-agy-accent text-zinc-950"
                    : "bg-white/[0.06] text-zinc-300 hover:bg-white/[0.1] hover:text-zinc-100"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <div className="flex items-center gap-2 min-w-0">
            {savedActiveProfile ? (
              <span className="rounded-full bg-emerald-400 px-2 py-0.5 text-[10px] font-semibold text-zinc-950 shrink-0">
                Đã cấu hình
              </span>
            ) : (
              <span className="rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-medium text-zinc-100 shrink-0">
                Tự động
              </span>
            )}
            {effectiveActiveProfile && (
              <span className="text-[11px] font-mono text-zinc-400 truncate max-w-[210px]">
                {effectiveActiveProfile.adapterId} / {effectiveActiveProfile.model}
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <ShieldCheck aria-hidden="true" className="w-4 h-4 text-agy-accent shrink-0" />
            <h3 className="text-sm font-semibold text-zinc-100">
              {activeRole === "chief"
                ? "Chief HQ Orchestrator"
                : activeRole === "devops"
                  ? "@devops Specialist"
                  : "Project Lead Dispatcher"}
            </h3>
            <span className="rounded-full bg-coastal-500 px-2 py-0.5 text-[10px] font-semibold text-white shrink-0">
              {activeRole === "chief" ? "L1" : activeRole === "devops" ? "L2-Ops" : "L2"}
            </span>
          </div>

          {activeRole === "chief" && (
            <HqSelect
              pill
              value={chiefScopeNodeId}
              onChange={(e) => setChiefScopeNodeId(e.target.value)}
            >
              <option value="">Mặc định toàn Hub (chief)</option>
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  Node: {n.name}
                </option>
              ))}
            </HqSelect>
          )}

          {activeRole === "devops" && (
            <div className="flex items-center gap-2 flex-wrap">
              <HqSelect
                pill
                value={devopsScopeNodeId}
                onChange={(e) => setDevopsScopeNodeId(e.target.value)}
              >
                <option value="">Mặc định toàn Hub (devops)</option>
                {nodes.map((n) => (
                  <option key={n.id} value={n.id}>
                    Node: {n.name}
                  </option>
                ))}
              </HqSelect>
              {onOpenDevOps && (
                <Button size="sm" variant="secondary" onClick={onOpenDevOps}>
                  <span>Mở conv @devops</span>
                </Button>
              )}
            </div>
          )}

          {activeRole === "lead" && (
            <HqSelect
              pill
              value={leadScopeProjectId}
              onChange={(e) => setLeadScopeProjectId(e.target.value)}
            >
              <option value="">Mặc định (mọi project)</option>
              {projects.map((p) => {
                const nodeLabel = p.nodeId ? nodeNameById.get(p.nodeId) : undefined;
                return (
                  <option key={p.id} value={p.id}>
                    Riêng: {p.name}
                    {nodeLabel ? ` (${nodeLabel})` : ""}
                  </option>
                );
              })}
            </HqSelect>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="space-y-1.5">
            <span className="text-xs font-medium text-zinc-300">Provider (loại trừ Muse)</span>
            <HqSelect
              value={adapterId}
              onChange={(e) => handleAdapterChange(e.target.value as TrustedAdapterId)}
            >
              {sortedProviders.length > 0
                ? sortedProviders.map((prov) => (
                    <option key={prov.adapterId} value={prov.adapterId}>
                      {prov.label}
                      {prov.available ? "" : " (Chưa cấu hình)"}
                    </option>
                  ))
                : DEFAULT_ADAPTER_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
            </HqSelect>
          </label>

          <label className="space-y-1.5">
            <span className="text-xs font-medium text-zinc-300">Tài khoản / Profile</span>
            <HqSelect
              value={accountId}
              disabled={activeAccounts.length === 0}
              onChange={(e) => handleAccountChange(e.target.value)}
            >
              <option value="">
                {activeAccounts.length === 0 ? "Mặc định của provider" : "Mặc định (tự động)"}
              </option>
              {activeAccounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.label || acc.email || acc.id}
                  {acc.authenticated ? "" : " (Chưa đăng nhập)"}
                </option>
              ))}
            </HqSelect>
          </label>

          <label className="space-y-1.5">
            <span className="text-xs font-medium text-zinc-300">Model</span>
            <HqSelect
              value={model}
              title={model}
              disabled={activeModelOptions.length === 0 && !hasSavedModelOutsideLiveList}
              onChange={(e) => {
                const nextId = e.target.value;
                setModel(nextId);
                const found = activeModelOptions.find((m) => m.id === nextId);
                setThinkingLevel(found?.defaultThinkingLevel ?? "");
              }}
            >
              {activeModelOptions.length === 0 && !hasSavedModelOutsideLiveList && (
                <option value="">Chưa có model khả dụng — bấm Làm mới</option>
              )}
              {hasSavedModelOutsideLiveList && (
                <option value={model}>{model} (Đã lưu)</option>
              )}
              {activeModelOptions.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} ({m.id})
                </option>
              ))}
            </HqSelect>
          </label>

          <label className="space-y-1.5">
            <span className="text-xs font-medium text-zinc-300">Thinking level</span>
            <HqSelect
              value={thinkingLevel}
              disabled={thinkingOptions.length === 0}
              onChange={(e) => setThinkingLevel(e.target.value)}
            >
              <option value="">
                {thinkingOptions.length === 0
                  ? "Model này không hỗ trợ thinking level"
                  : "Mặc định của model"}
              </option>
              {thinkingOptions.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {lvl}
                </option>
              ))}
            </HqSelect>
          </label>
        </div>

        <label className="block space-y-1.5">
          <span className="text-xs font-medium text-zinc-300">Chính sách phê duyệt deploy</span>
          <HqSelect
            value={approvalPolicy}
            title={APPROVAL_POLICY_OPTIONS.find((p) => p.value === approvalPolicy)?.hint}
            onChange={(e) => setApprovalPolicy(e.target.value as HqApprovalPolicy)}
          >
            {APPROVAL_POLICY_OPTIONS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label} — {p.hint}
              </option>
            ))}
          </HqSelect>
        </label>

        {activeRole === "devops" && (
          <label className="block space-y-1.5">
            <span className="text-xs font-medium text-zinc-300">
              Ngưỡng tự động compact (tokens)
            </span>
            <HqSelect
              value={String(compactTokenThreshold)}
              onChange={(e) => setCompactTokenThreshold(Number(e.target.value))}
            >
              {!DEVOPS_COMPACT_THRESHOLD_OPTIONS.some((o) => o.value === compactTokenThreshold) && (
                <option value={String(compactTokenThreshold)}>
                  {compactTokenThreshold.toLocaleString("vi-VN")} tokens (đã lưu)
                </option>
              )}
              {DEVOPS_COMPACT_THRESHOLD_OPTIONS.map((opt) => (
                <option key={opt.value} value={String(opt.value)}>
                  {opt.label}
                </option>
              ))}
            </HqSelect>
            <p className="text-[11px] text-zinc-500">
              OpenAI Compat gọi <code>compactSession</code>; adapter native (<code>agy-acp</code>,{" "}
              <code>codex-openai</code>, <code>claude-code</code>) tự rollover context và vẫn giữ nguyên runbook trong DB cùng lịch sử chat trên UI.
            </p>
          </label>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {savedActiveProfile && (
            <Button
              size="sm"
              variant="secondary"
              disabled={savingProfile}
              onClick={() => void handleResetProfile()}
              className="gap-1.5"
            >
              <RotateCcw aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Reset mặc định</span>
            </Button>
          )}
          <Button
            size="sm"
            variant="primary"
            disabled={savingProfile || !model.trim()}
            onClick={() => void handleSaveProfile()}
            className="gap-1.5 font-semibold"
          >
            <Save aria-hidden="true" className="w-3.5 h-3.5" />
            <span>
              {savingProfile
                ? "Đang lưu…"
                : activeRole === "chief"
                  ? "Lưu profile Chief"
                  : activeRole === "devops"
                    ? "Lưu profile @devops"
                    : "Lưu profile Lead"}
            </span>
          </Button>
        </div>
      </section>

      {/* Section 2: Project Runbooks */}
      <section className="rounded-2xl border border-white/[0.08] bg-agy-surface p-4 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-zinc-100">Project Deploy Runbooks</h3>
          <span className="rounded-full bg-zinc-700 px-2 py-0.5 text-[10px] font-medium text-zinc-100">
            {projects.length} projects
          </span>
        </div>

        {projects.length === 0 ? (
          <p className="text-xs text-zinc-500">Chưa có project nào được đăng ký.</p>
        ) : (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-zinc-300">Project</span>
                <HqSelect
                  value={selectedProjectId}
                  onChange={(e) => setSelectedProjectId(e.target.value)}
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </HqSelect>
              </label>

              <label className="space-y-1.5">
                <span className="text-xs font-medium text-zinc-300">Deploy script</span>
                <input
                  type="text"
                  value={deployScript}
                  onChange={(e) => setDeployScript(e.target.value)}
                  placeholder="vd: node scripts/deploy.mjs"
                  className={`${HQ_FIELD_CLASS} h-10 w-full rounded-xl px-3 font-mono placeholder:text-zinc-500`}
                />
              </label>
            </div>

            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-zinc-300">Runbook Markdown (nguồn sự thật duy nhất cho @devops)</span>
              <textarea
                rows={7}
                value={runbookMarkdown}
                onChange={(e) => setRunbookMarkdown(e.target.value)}
                placeholder="Ghi ngắn gọn lệnh build, scope restart và checklist verify…"
                className={`${HQ_FIELD_CLASS} w-full rounded-xl px-3 py-2.5 font-mono leading-relaxed placeholder:text-zinc-500`}
              />
            </label>

            <div className="flex justify-end">
              <Button
                size="sm"
                variant="primary"
                disabled={savingRunbook || !selectedProjectId}
                onClick={() => void handleSaveRunbook()}
                className="gap-1.5 font-semibold"
              >
                <Save aria-hidden="true" className="w-3.5 h-3.5" />
                <span>{savingRunbook ? "Đang lưu…" : "Lưu Runbook"}</span>
              </Button>
            </div>
          </>
        )}
      </section>

      {/* Section 3: Active Project Write Locks */}
      <section className="rounded-2xl border border-white/[0.08] bg-agy-surface p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Lock aria-hidden="true" className="w-4 h-4 text-agy-accent" />
            <h3 className="text-sm font-semibold text-zinc-100">Project Write Locks</h3>
          </div>
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
              locks.length > 0 ? "bg-amber-400 text-zinc-950" : "bg-zinc-700 text-zinc-100"
            }`}
          >
            {locks.length} đang khoá
          </span>
        </div>

        {locks.length === 0 ? (
          <p className="text-xs text-zinc-500">Không có project nào đang bị khoá ghi.</p>
        ) : (
          <div className="space-y-2">
            {locks.map((lock) => (
              <div
                key={lock.projectId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-agy-canvas px-3 py-2.5"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-zinc-100 truncate">
                      {projectNameById.get(lock.projectId) ?? lock.projectId}
                    </span>
                    <span className="rounded-full bg-coastal-500 px-2 py-0.5 text-[10px] font-semibold text-white">
                      {lock.ownerRole}
                    </span>
                  </div>
                  <p className="text-[11px] text-zinc-400 truncate">{lock.reason}</p>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={unlockingId === lock.projectId}
                  onClick={() => void handleUnlock(lock.projectId)}
                  className="gap-1.5 shrink-0"
                >
                  <Unlock aria-hidden="true" className="w-3.5 h-3.5" />
                  <span>{unlockingId === lock.projectId ? "Đang gỡ…" : "Force Unlock"}</span>
                </Button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
