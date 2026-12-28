import type {
  HqAgentProfile,
  HqApprovalPolicy,
  HqProjectLock,
  HqTrustedAdapterId,
  ProjectRecord,
  ProjectRunbook,
} from "@studio/protocol";
import { Lock, RefreshCw, RotateCcw, Save, ShieldCheck, Unlock } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api";
import type { ProviderModelsCatalog, UnifiedModelOption } from "../../lib/defaultModel";
import type { NotifyFn } from "../ToastViewport";
import { Button } from "../ui/Button";

type TrustedAdapterId = Exclude<HqTrustedAdapterId, "muse">;

const TRUSTED_ADAPTER_OPTIONS: Array<{ id: TrustedAdapterId; label: string }> = [
  { id: "codex-openai", label: "Codex Official (ChatGPT)" },
  { id: "agy-acp", label: "Antigravity ACP" },
  { id: "claude-code", label: "Anthropic Compat" },
  { id: "codex", label: "OpenAI Compat / Token Plan" },
];

const APPROVAL_POLICY_OPTIONS: Array<{ value: HqApprovalPolicy; label: string; hint: string }> = [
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

function getModelsForAdapter(
  catalog: ProviderModelsCatalog,
  adapterId: TrustedAdapterId,
): UnifiedModelOption[] {
  if (adapterId === "codex-openai") return catalog.codexOpenAi;
  if (adapterId === "agy-acp") return catalog.agy;
  if (adapterId === "claude-code") return catalog.claudeCode;
  return catalog.tokenPlan;
}

export function HqSettingsTab({
  projects,
  providerModelsCatalog,
  onToast,
}: {
  projects: ProjectRecord[];
  providerModelsCatalog: ProviderModelsCatalog;
  onToast: NotifyFn;
}) {
  const [loading, setLoading] = useState(true);
  const [savingProfile, setSavingProfile] = useState(false);
  const [savingRunbook, setSavingRunbook] = useState(false);
  const [unlockingId, setUnlockingId] = useState<string | null>(null);

  const [activeRole, setActiveRole] = useState<"chief" | "lead" | "devops">("devops");
  const [leadScopeProjectId, setLeadScopeProjectId] = useState<string>("");
  const [allProfiles, setAllProfiles] = useState<HqAgentProfile[]>([]);
  const [effectiveProfiles, setEffectiveProfiles] = useState<{
    chief: HqAgentProfile | null;
    leadDefault: HqAgentProfile | null;
    devops: HqAgentProfile | null;
  }>({ chief: null, leadDefault: null, devops: null });
  const [adapterId, setAdapterId] = useState<TrustedAdapterId>("codex-openai");
  const [model, setModel] = useState("");
  const [thinkingLevel, setThinkingLevel] = useState("");
  const [approvalPolicy, setApprovalPolicy] = useState<HqApprovalPolicy>("always_ask");
  const [compactThreshold, setCompactThreshold] = useState(80_000);

  const [runbooksByProject, setRunbooksByProject] = useState<Record<string, ProjectRunbook>>({});
  const [selectedProjectId, setSelectedProjectId] = useState<string>(projects[0]?.id ?? "");
  const [deployScript, setDeployScript] = useState("");
  const [runbookMarkdown, setRunbookMarkdown] = useState("");

  const [locks, setLocks] = useState<HqProjectLock[]>([]);

  const activeProfileId =
    activeRole === "chief"
      ? "chief"
      : activeRole === "devops"
        ? "devops"
        : leadScopeProjectId
          ? `lead:${leadScopeProjectId}`
          : "lead:default";

  const savedActiveProfile = useMemo(
    () => allProfiles.find((p) => p.id === activeProfileId) ?? null,
    [activeProfileId, allProfiles],
  );

  const effectiveActiveProfile = useMemo(() => {
    if (savedActiveProfile) return savedActiveProfile;
    if (activeRole === "chief") return effectiveProfiles.chief;
    if (activeRole === "devops") return effectiveProfiles.devops;
    if (leadScopeProjectId) {
      return allProfiles.find((p) => p.id === "lead:default") ?? effectiveProfiles.leadDefault;
    }
    return effectiveProfiles.leadDefault;
  }, [activeRole, allProfiles, effectiveProfiles, leadScopeProjectId, savedActiveProfile]);

  const applyProfileToForm = useCallback((profile: HqAgentProfile | null) => {
    if (!profile) return;
    const nextAdapter: TrustedAdapterId =
      profile.adapterId === "codex-openai" ||
      profile.adapterId === "agy-acp" ||
      profile.adapterId === "claude-code" ||
      profile.adapterId === "codex"
        ? profile.adapterId
        : "codex-openai";
    setAdapterId(nextAdapter);
    setModel(profile.model);
    setThinkingLevel(profile.thinkingLevel ?? "");
    setApprovalPolicy(profile.approvalPolicy);
    setCompactThreshold(profile.compactTokenThreshold);
  }, []);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [profilesRes, runbooksRes, locksRes] = await Promise.all([
        api.hqProfiles(),
        api.hqRunbooks(),
        api.hqLocks(),
      ]);
      setAllProfiles(profilesRes.profiles);
      setEffectiveProfiles({
        chief: profilesRes.effectiveChief,
        leadDefault: profilesRes.effectiveLeadDefault,
        devops: profilesRes.effectiveDevops,
      });

      const rbMap: Record<string, ProjectRunbook> = {};
      for (const item of runbooksRes.runbooks) {
        rbMap[item.projectId] = item.runbook;
      }
      setRunbooksByProject(rbMap);
      setLocks(locksRes.locks);

      const targetProjId =
        selectedProjectId && runbooksRes.runbooks.some((r) => r.projectId === selectedProjectId)
          ? selectedProjectId
          : runbooksRes.runbooks[0]?.projectId ?? projects[0]?.id ?? "";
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
  }, [onToast, projects, selectedProjectId]);

  useEffect(() => {
    void loadAll();
    // Load once on mount; manual refresh button updates live state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    applyProfileToForm(effectiveActiveProfile);
  }, [activeProfileId, applyProfileToForm, effectiveActiveProfile]);

  useEffect(() => {
    if (!selectedProjectId) return;
    const rb = runbooksByProject[selectedProjectId];
    setDeployScript(rb?.deployScript ?? "");
    setRunbookMarkdown(rb?.runbookMarkdown ?? "");
  }, [runbooksByProject, selectedProjectId]);

  const modelOptions = useMemo(
    () => getModelsForAdapter(providerModelsCatalog, adapterId),
    [adapterId, providerModelsCatalog],
  );

  const activeModelMeta = useMemo(
    () => modelOptions.find((m) => m.id === model) ?? null,
    [model, modelOptions],
  );

  const projectNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of projects) m.set(p.id, p.name);
    return m;
  }, [projects]);

  const handleSaveProfile = async () => {
    const trimmedModel = model.trim();
    const roleLabel =
      activeRole === "chief"
        ? "Chief (L1)"
        : activeRole === "devops"
          ? "@devops (L2-Ops)"
          : leadScopeProjectId
            ? `Lead · ${projectNameById.get(leadScopeProjectId) ?? leadScopeProjectId}`
            : "Project Lead (mặc định)";
    if (!trimmedModel) {
      onToast(`Vui lòng chọn hoặc nhập model cho ${roleLabel}.`, "error");
      return;
    }
    const clampedThreshold = Math.min(200_000, Math.max(20_000, Math.round(compactThreshold || 80_000)));
    setSavingProfile(true);
    try {
      const res = await api.hqUpsertProfile(activeProfileId, {
        id: activeProfileId,
        role: activeRole,
        projectId: activeRole === "lead" ? (leadScopeProjectId || null) : null,
        adapterId,
        model: trimmedModel,
        thinkingLevel: thinkingLevel.trim() || null,
        approvalPolicy,
        compactTokenThreshold: clampedThreshold,
      });
      setAllProfiles((prev) => {
        const rest = prev.filter((p) => p.id !== res.profile.id);
        return [...rest, res.profile];
      });
      setEffectiveProfiles((prev) => ({
        chief: activeProfileId === "chief" ? res.profile : prev.chief,
        leadDefault: activeProfileId === "lead:default" ? res.profile : prev.leadDefault,
        devops: activeProfileId === "devops" ? res.profile : prev.devops,
      }));
      setCompactThreshold(clampedThreshold);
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
    try {
      await api.hqDeleteProfile(activeProfileId);
      const refreshed = await api.hqProfiles();
      setAllProfiles(refreshed.profiles);
      setEffectiveProfiles({
        chief: refreshed.effectiveChief,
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
      await api.hqReleaseLock(projectId);
      setLocks((prev) => prev.filter((l) => l.projectId !== projectId));
      onToast("Đã gỡ khoá ghi cho project.", "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Gỡ khoá thất bại", "error");
    } finally {
      setUnlockingId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-zinc-400">
          Cấu hình nhân sự HQ đáng tin (không cho phép dùng <code className="agy-code-chip px-1 rounded">muse</code>) và runbook deploy riêng từng project.
        </p>
        <Button size="sm" variant="secondary" disabled={loading} onClick={() => void loadAll()} className="gap-1.5 shrink-0">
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
              <span className="text-[11px] font-mono text-zinc-400 truncate max-w-[200px]">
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
          {activeRole === "lead" && (
            <select
              value={leadScopeProjectId}
              onChange={(e) => setLeadScopeProjectId(e.target.value)}
              className="rounded-xl border border-white/[0.1] bg-agy-canvas px-2.5 py-1.5 text-xs text-zinc-100 focus:outline-none focus:ring-1 focus:ring-agy-accent/40"
            >
              <option value="">Mặc định (mọi project)</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  Riêng: {p.name}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="space-y-1 text-xs text-zinc-400">
            <span>Adapter đáng tin (loại trừ Muse)</span>
            <select
              value={adapterId}
              onChange={(e) => {
                const next = e.target.value as TrustedAdapterId;
                setAdapterId(next);
                const opts = getModelsForAdapter(providerModelsCatalog, next);
                if (opts.length > 0 && !opts.some((m) => m.id === model)) {
                  setModel(opts[0]!.id);
                  setThinkingLevel(opts[0]!.defaultThinkingLevel ?? "");
                }
              }}
              className="w-full rounded-xl border border-white/[0.1] bg-agy-canvas px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:ring-1 focus:ring-agy-accent/40"
            >
              {TRUSTED_ADAPTER_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1 text-xs text-zinc-400">
            <span>Model</span>
            {modelOptions.length > 0 ? (
              <select
                value={modelOptions.some((m) => m.id === model) ? model : ""}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setModel(nextId);
                  const found = modelOptions.find((m) => m.id === nextId);
                  setThinkingLevel(found?.defaultThinkingLevel ?? "");
                }}
                className="w-full rounded-xl border border-white/[0.1] bg-agy-canvas px-3 py-2 text-xs text-zinc-100 font-mono focus:outline-none focus:ring-1 focus:ring-agy-accent/40"
              >
                {!modelOptions.some((m) => m.id === model) && (
                  <option value="">{model || "-- Chọn model --"}</option>
                )}
                {modelOptions.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label} ({m.id})
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="Nhập model ID..."
                className="w-full rounded-xl border border-white/[0.1] bg-agy-canvas px-3 py-2 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-1 focus:ring-agy-accent/40"
              />
            )}
          </label>

          <label className="space-y-1 text-xs text-zinc-400">
            <span>Thinking level</span>
            <select
              value={thinkingLevel}
              onChange={(e) => setThinkingLevel(e.target.value)}
              className="w-full rounded-xl border border-white/[0.1] bg-agy-canvas px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:ring-1 focus:ring-agy-accent/40"
            >
              <option value="">Mặc định của model</option>
              {(activeModelMeta?.thinkingLevels ?? [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }]).map((lvl) => (
                <option key={lvl.value} value={lvl.value}>
                  {lvl.name ?? lvl.value}
                </option>
              ))}
            </select>
          </label>

          <label className="space-y-1 text-xs text-zinc-400">
            <span>Ngưỡng auto-compact (tokens)</span>
            <input
              type="number"
              min={20000}
              max={200000}
              step={5000}
              value={compactThreshold}
              onChange={(e) => setCompactThreshold(Number(e.target.value))}
              className="w-full rounded-xl border border-white/[0.1] bg-agy-canvas px-3 py-2 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-1 focus:ring-agy-accent/40"
            />
          </label>
        </div>

        <label className="block space-y-1 text-xs text-zinc-400">
          <span>Chính sách phê duyệt deploy</span>
          <select
            value={approvalPolicy}
            onChange={(e) => setApprovalPolicy(e.target.value as HqApprovalPolicy)}
            className="w-full rounded-xl border border-white/[0.1] bg-agy-canvas px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:ring-1 focus:ring-agy-accent/40"
          >
            {APPROVAL_POLICY_OPTIONS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label} — {p.hint}
              </option>
            ))}
          </select>
        </label>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {savedActiveProfile && (
            <Button size="sm" variant="secondary" disabled={savingProfile} onClick={() => void handleResetProfile()} className="gap-1.5">
              <RotateCcw aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Reset mặc định</span>
            </Button>
          )}
          <Button size="sm" variant="primary" disabled={savingProfile} onClick={() => void handleSaveProfile()} className="gap-1.5 font-semibold">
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
            <label className="block space-y-1 text-xs text-zinc-400">
              <span>Chọn project</span>
              <select
                value={selectedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
                className="w-full rounded-xl border border-white/[0.1] bg-agy-canvas px-3 py-2 text-xs text-zinc-100 focus:outline-none focus:ring-1 focus:ring-agy-accent/40"
              >
                {projects.map((proj) => (
                  <option key={proj.id} value={proj.id}>
                    {proj.name} ({proj.path || "/"})
                  </option>
                ))}
              </select>
            </label>

            <label className="block space-y-1 text-xs text-zinc-400">
              <span>Deploy script (tuỳ chọn — @devops chạy thẳng 1 lệnh)</span>
              <input
                type="text"
                value={deployScript}
                onChange={(e) => setDeployScript(e.target.value)}
                placeholder="node scripts/deploy.mjs"
                className="w-full rounded-xl border border-white/[0.1] bg-agy-code px-3 py-2 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-1 focus:ring-agy-accent/40"
              />
            </label>

            <label className="block space-y-1 text-xs text-zinc-400">
              <span>Runbook ngắn gọn (10–25 dòng, @devops đọc thay cho cả AGENTS.md)</span>
              <textarea
                rows={7}
                value={runbookMarkdown}
                onChange={(e) => setRunbookMarkdown(e.target.value)}
                placeholder="- Build / restart / verify steps..."
                className="w-full rounded-xl border border-white/[0.1] bg-agy-code px-3 py-2 text-xs font-mono text-zinc-100 leading-relaxed focus:outline-none focus:ring-1 focus:ring-agy-accent/40"
              />
            </label>

            <div className="flex justify-end">
              <Button size="sm" variant="primary" disabled={savingRunbook || !selectedProjectId} onClick={() => void handleSaveRunbook()} className="gap-1.5 font-semibold">
                <Save aria-hidden="true" className="w-3.5 h-3.5" />
                <span>{savingRunbook ? "Đang lưu…" : "Lưu Runbook"}</span>
              </Button>
            </div>
          </>
        )}
      </section>

      {/* Section 3: Active Project Write Locks */}
      <section className="rounded-2xl border border-white/[0.08] bg-agy-surface p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Lock aria-hidden="true" className="w-4 h-4 text-agy-secondary shrink-0" />
            <h3 className="text-sm font-semibold text-zinc-100">Project Write Locks đang giữ</h3>
          </div>
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
              locks.length > 0 ? "bg-amber-400 text-zinc-950" : "bg-zinc-700 text-zinc-100"
            }`}
          >
            {locks.length}
          </span>
        </div>

        {locks.length === 0 ? (
          <p className="text-xs text-zinc-500">Không có project nào đang bị khoá ghi.</p>
        ) : (
          <div className="space-y-2">
            {locks.map((lock) => (
              <div
                key={lock.projectId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-white/[0.06] bg-agy-canvas px-3 py-2.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-medium text-zinc-100">
                      {projectNameById.get(lock.projectId) ?? lock.projectId}
                    </span>
                    <span
                      className={`rounded-full px-1.5 py-px text-[10px] font-semibold ${
                        lock.ownerRole === "devops"
                          ? "bg-amber-400 text-zinc-950"
                          : "bg-coastal-500 text-white"
                      }`}
                    >
                      {lock.ownerRole}
                    </span>
                    <span className="text-[10px] font-mono text-zinc-500">{lock.ownerTaskId}</span>
                  </div>
                  <p className="text-[11px] text-zinc-400 truncate">{lock.reason}</p>
                </div>
                <Button
                  size="sm"
                  variant="danger"
                  disabled={unlockingId === lock.projectId}
                  onClick={() => void handleUnlock(lock.projectId)}
                  className="gap-1 shrink-0"
                >
                  <Unlock aria-hidden="true" className="w-3 h-3" />
                  <span>Gỡ khoá</span>
                </Button>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
