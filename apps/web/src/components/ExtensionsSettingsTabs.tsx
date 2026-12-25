import type {
  DiscoveredRule,
  DiscoveredSkill,
  ExtensionLoadMode,
  McpRunOn,
  McpScope,
  McpSourceKind,
  PublicMcpSecretEntry,
  PublicMcpServerConfig,
} from "@studio/protocol";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Code2,
  Eye,
  EyeOff,
  KeyRound,
  ListChecks,
  Loader2,
  Lock,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Server,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import { useId, useEffect, useMemo, useRef, useState } from "react";
import { InlineConfirm } from "./ui/InlineConfirm";
import { api } from "../lib/api";
import type { NotifyFn } from "./ToastViewport";

interface SkillsSettingsTabProps {
  scope: "global" | "project";
  projectId?: string;
  skills: DiscoveredSkill[];
  skillsDir?: string;
  skillsError?: string;
  loading: boolean;
  embedded?: boolean;
  onRefresh: () => Promise<void>;
  onUpdated: () => Promise<void>;
  onToast: NotifyFn;
}

interface SkillFormState {
  editingOriginalName: string | null;
  name: string;
  description: string;
  content: string;
}

function createEmptySkillForm(): SkillFormState {
  return { editingOriginalName: null, name: "", description: "", content: "" };
}

export function SkillsSettingsTab({
  scope,
  projectId,
  skills,
  skillsDir,
  skillsError,
  loading,
  embedded = false,
  onRefresh,
  onUpdated,
  onToast,
}: SkillsSettingsTabProps) {
  const [busyName, setBusyName] = useState<string | null>(null);
  const [busyAllSlash, setBusyAllSlash] = useState(false);
  const formId = useId();
  const [form, setForm] = useState<SkillFormState | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  const [loadingEditName, setLoadingEditName] = useState<string | null>(null);
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null);
  useEffect(() => {
    setConfirmDeleteName(null);
  }, [scope, projectId, form?.editingOriginalName]);
  const [viewingSkill, setViewingSkill] = useState<{
    name: string;
    description: string;
    content: string;
    filePath: string;
    aliases?: string[];
  } | null>(null);
  const [loadingViewName, setLoadingViewName] = useState<string | null>(null);
  const isProject = scope === "project";
  const canCrud = !isProject;

  const customSkills = useMemo(
    () => skills.filter((s) => s.source !== "builtin"),
    [skills],
  );
  const builtinSkills = useMemo(
    () => (isProject ? [] : skills.filter((s) => s.source === "builtin")),
    [isProject, skills],
  );
  const visibleCount = isProject ? customSkills.length : skills.length;
  const slashVisibleCount = useMemo(
    () => customSkills.filter((s) => s.showInSlash !== false).length,
    [customSkills],
  );
  const anyShownInSlash = slashVisibleCount > 0;

  const handleOpenView = async (skill: DiscoveredSkill) => {
    setLoadingViewName(skill.name);
    try {
      const { skill: detail } = await api.getGlobalSkill(skill.name);
      setViewingSkill({
        name: detail.name,
        description: detail.description,
        content: detail.content,
        filePath: detail.filePath,
        aliases: skill.aliases,
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không đọc được nội dung skill", "error");
    } finally {
      setLoadingViewName(null);
    }
  };

  const patchSkill = async (
    skill: DiscoveredSkill,
    patch: { enabled?: boolean; showInSlash?: boolean },
  ) => {
    setBusyName(skill.name);
    try {
      await api.updateSkillPref(skill.name, {
        ...patch,
        scope,
        ...(isProject && projectId ? { projectId } : {}),
      });
      await onUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to update skill", "error");
    } finally {
      setBusyName(null);
    }
  };

  const handleToggleAllSlash = async (nextShow: boolean) => {
    const targets = customSkills.filter((s) => (s.showInSlash !== false) !== nextShow);
    if (targets.length === 0) return;
    setBusyAllSlash(true);
    try {
      await Promise.all(
        targets.map((skill) =>
          api.updateSkillPref(skill.name, {
            showInSlash: nextShow,
            scope,
            ...(isProject && projectId ? { projectId } : {}),
          }),
        ),
      );
      await onUpdated();
      onToast(
        nextShow
          ? `Đã hiện ${targets.length} skill trong gợi ý /.`
          : `Đã chuyển ${targets.length} skill sang chạy ngầm (ẩn khỏi gợi ý /).`,
        "info",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không cập nhật được gợi ý /", "error");
    } finally {
      setBusyAllSlash(false);
    }
  };

  const handleOpenEdit = async (skillName: string) => {
    setLoadingEditName(skillName);
    setConfirmDeleteName(null);
    setViewingSkill(null);
    try {
      const { skill } = await api.getGlobalSkill(skillName);
      setForm({
        editingOriginalName: skill.name,
        name: skill.name,
        description: skill.description,
        content: skill.content,
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không đọc được nội dung skill", "error");
    } finally {
      setLoadingEditName(null);
    }
  };

  const handleSaveForm = async () => {
    if (!form) return;
    const trimmedName = form.name.trim();
    if (!trimmedName) {
      onToast("Nhập tên skill trước đã.", "warning");
      return;
    }
    setSavingForm(true);
    try {
      const res = await api.saveGlobalSkill({
        name: trimmedName,
        originalName: form.editingOriginalName ?? undefined,
        description: form.description.trim(),
        content: form.content,
      });
      setForm(null);
      await onUpdated();
      onToast(
        form.editingOriginalName
          ? `Đã cập nhật global skill "${res.name}".`
          : `Đã tạo global skill "${res.name}".`,
        "success",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save global skill", "error");
    } finally {
      setSavingForm(false);
    }
  };

  const handleDelete = async (name: string) => {
    setBusyName(name);
    try {
      await api.deleteGlobalSkill(name);
      setConfirmDeleteName(null);
      if (form?.editingOriginalName?.toLowerCase() === name.toLowerCase()) {
        setForm(null);
      }
      await onUpdated();
      onToast(`Đã xóa global skill "${name}".`, "info");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to delete global skill", "error");
    } finally {
      setBusyName(null);
    }
  };

  return (
    <div className={embedded ? "space-y-3" : "space-y-4"}>
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="tabular-nums text-xs font-semibold text-zinc-100">
              {isProject
                ? `Project Skills (${visibleCount})`
                : `Global Skills (${customSkills.length}${builtinSkills.length > 0 ? ` + ${builtinSkills.length} built-in` : ""})`}
            </span>
            {embedded && (
              <span className="text-[10px] font-mono text-zinc-500">
                Lưu ngay
              </span>
            )}
          </div>
          {isProject ? (
            <p className="text-[11px] text-zinc-400 leading-relaxed">
              Tự động quét <code className="font-mono text-zinc-300">.agents/skills/*/SKILL.md</code>{" "}
              (và <code className="font-mono text-zinc-300">.agents/skills/*.md</code>,{" "}
              <code className="font-mono text-zinc-300">.agents/*/SKILL.md</code>) của project này. Skills luôn chạy{" "}
              <strong className="text-zinc-200 font-medium">On-demand</strong> — chuyển sang{" "}
              <strong className="text-zinc-200 font-medium">Ngầm</strong> để ẩn khỏi menu gợi ý{" "}
              <code className="font-mono text-amber-200/90">/</code> mà vẫn index cho agent và gọi tay được bằng{" "}
              <code className="font-mono text-amber-200/90">/tên-skill</code>. Bật/tắt và gợi ý lưu riêng theo từng project.
            </p>
          ) : (
            <p className="text-[11px] text-zinc-400 leading-relaxed">
              Quản lý skill trong <code className="font-mono text-zinc-300">~/.agents/skills/*/SKILL.md</code>{" "}
              (dùng chung cho mọi cuộc hội thoại). Skills luôn chạy{" "}
              <strong className="text-zinc-200 font-medium">On-demand</strong> — chuyển sang{" "}
              <strong className="text-zinc-200 font-medium">Ngầm</strong> để ẩn khỏi menu gợi ý{" "}
              <code className="font-mono text-amber-200/90">/</code> mà vẫn index cho agent và gọi tay được bằng{" "}
              <code className="font-mono text-amber-200/90">/tên-skill</code>.
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {customSkills.length > 0 && (
            <button
              type="button"
              disabled={loading || busyAllSlash || busyName !== null}
              onClick={() => void handleToggleAllSlash(!anyShownInSlash)}
              title={
                anyShownInSlash
                  ? "Ẩn tất cả custom skill khỏi menu gợi ý / (vẫn chạy ngầm on-demand)"
                  : "Hiện lại tất cả custom skill trong menu gợi ý /"
              }
              className={`px-2.5 py-1.5 rounded-lg border border-white/[0.08] text-[11px] text-zinc-300 hover:text-zinc-100 hover:bg-agy-elevated flex items-center gap-1.5 shrink-0 active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
                embedded ? "bg-agy-canvas/80" : "bg-agy-surface"
              }`}
            >
              {busyAllSlash ? (
                <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
              ) : anyShownInSlash ? (
                <EyeOff aria-hidden="true" className="w-3 h-3 text-zinc-400" />
              ) : (
                <Eye aria-hidden="true" className="w-3 h-3 text-amber-300" />
              )}
              <span className="tabular-nums">
                {anyShownInSlash ? "Ẩn khỏi /" : "Hiện trong /"} ({slashVisibleCount}/{customSkills.length})
              </span>
            </button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={() => void onRefresh()}
            className={`px-2.5 py-1.5 rounded-lg border border-white/[0.08] text-[11px] text-zinc-300 hover:text-zinc-100 hover:bg-agy-elevated flex items-center gap-1.5 shrink-0 active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
              embedded ? "bg-agy-canvas/80" : "bg-agy-surface"
            }`}
          >
            <RefreshCw aria-hidden="true" className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
            <span>Rescan</span>
          </button>
          {canCrud && !form && (
            <button
              type="button"
              onClick={() => {
                setConfirmDeleteName(null);
                setViewingSkill(null);
                setForm(createEmptySkillForm());
              }}
              className="px-2.5 py-1.5 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 text-[11px] font-semibold flex items-center gap-1 shrink-0 active:scale-[0.97] transition-[color,background-color,border-color,transform]"
            >
              <Plus aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Add Skill</span>
            </button>
          )}
        </div>
      </div>

      {canCrud && form && (
        <div className="p-4 rounded-xl bg-agy-sidebar border border-amber-200/25 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-zinc-100">
              {form.editingOriginalName
                ? `Chỉnh sửa skill: ${form.editingOriginalName}`
                : "Thêm Global Skill mới"}
            </span>
            <button
              aria-label="Đóng trình sửa skill"
              type="button"
              onClick={() => setForm(null)}
              className="active:scale-[0.97] transition-[color,background-color,border-color,transform] p-1 rounded-md text-zinc-500 hover:text-zinc-200"
            >
              <X aria-hidden="true" className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label htmlFor={`${formId}-name`} className="text-[11px] font-medium text-zinc-300">Skill Name (slug)</label>
              <input
                id={`${formId}-name`}
                spellCheck={false}
                autoComplete="off"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="gl-review / deploy-check"
                className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor={`${formId}-description`} className="text-[11px] font-medium text-zinc-300">Short Description</label>
              <input
                id={`${formId}-description`}
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="Mô tả ngắn gọn khi nào cần dùng skill…"
                className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor={`${formId}-content`} className="text-[11px] font-medium text-zinc-300">SKILL.md Content (Markdown)</label>
            <textarea
              id={`${formId}-content`}
              rows={7}
              value={form.content}
              onChange={(e) => setForm({ ...form, content: e.target.value })}
              placeholder={"# Instructions\n- Step 1...\n- Step 2..."}
              className="overscroll-contain w-full resize-y bg-agy-surface border border-white/[0.09] rounded-lg px-3 py-2 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 leading-relaxed"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setForm(null)}
              className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-3 py-1.5 rounded-lg border border-white/[0.09] bg-agy-surface text-[11px] text-zinc-300 hover:text-zinc-100"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={savingForm}
              onClick={() => void handleSaveForm()}
              className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-3 py-1.5 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 text-[11px] font-semibold flex items-center gap-1.5 disabled:opacity-50"
            >
              <Save aria-hidden="true" className="w-3 h-3" />
              <span>{savingForm ? "Saving…" : "Save Skill"}</span>
            </button>
          </div>
        </div>
      )}

      {skillsDir && (
        <div className="p-2.5 rounded-xl bg-agy-sidebar/70 border border-white/[0.06] text-[11px] font-mono text-zinc-400">
          <div className="truncate" title={skillsDir}>
            <span className="text-zinc-500">{isProject ? "Project:" : "Global:"}</span> {skillsDir}
          </div>
        </div>
      )}

      {skillsError && (
        <div className="p-2.5 rounded-xl bg-amber-950/50 border border-amber-400/25 text-[11px] text-amber-200/90 leading-relaxed">
          Không quét được thư mục <code className="font-mono">.agents</code> của project: {skillsError}
        </div>
      )}

      {viewingSkill && (
        <div className="p-4 rounded-xl bg-agy-sidebar border border-amber-400/30 space-y-3">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-zinc-100">{viewingSkill.name}</span>
                <code className="text-[11px] font-mono px-1.5 py-px rounded bg-white/[0.05] border border-amber-200/[0.14] text-amber-100/85">
                  /{viewingSkill.name}
                </code>
                {viewingSkill.aliases?.map((alias) => (
                  <code
                    key={alias}
                    className="text-[10.5px] font-mono px-1.5 py-px rounded bg-white/[0.04] border border-white/[0.08] text-zinc-400"
                  >
                    /{alias}
                  </code>
                ))}
                <span className="inline-flex items-center gap-1 text-[10px] font-mono font-medium px-1.5 py-px rounded-full bg-amber-400 text-zinc-950">
                  <Lock aria-hidden="true" className="w-2.5 h-2.5" />
                  <span>Built-in · Read-only</span>
                </span>
              </div>
              {viewingSkill.description && (
                <p className="text-[11px] text-zinc-400 leading-relaxed">
                  {viewingSkill.description}
                </p>
              )}
            </div>
            <button
              aria-label="Đóng nội dung skill"
              type="button"
              onClick={() => setViewingSkill(null)}
              className="active:scale-[0.97] transition-[color,background-color,border-color,transform] p-1 rounded-md text-zinc-500 hover:text-zinc-200 shrink-0"
              title="Đóng"
            >
              <X aria-hidden="true" className="w-3.5 h-3.5" />
            </button>
          </div>
          <pre className="max-h-80 overflow-y-auto overscroll-contain whitespace-pre-wrap break-words rounded-lg bg-agy-canvas border border-white/[0.08] p-3 text-[11.5px] font-mono text-zinc-200 leading-relaxed">
            {viewingSkill.content}
          </pre>
        </div>
      )}

      {loading && customSkills.length === 0 ? (
        <div className="p-5 rounded-xl border border-dashed border-white/[0.1] text-center space-y-1.5">
          <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin text-amber-300 mx-auto" />
          <p className="text-[11px] text-zinc-400">
            {isProject ? "Đang quét .agents của project…" : "Đang quét global skills…"}
          </p>
        </div>
      ) : customSkills.length === 0 ? (
        <div className="p-5 rounded-xl border border-dashed border-white/[0.1] text-center space-y-1.5">
          <Sparkles aria-hidden="true" className="w-5 h-5 text-zinc-500 mx-auto" />
          <p className="text-xs text-zinc-300 font-medium">
            {isProject ? "Chưa tìm thấy project skill nào" : "Chưa có custom global skill nào"}
          </p>
          <p className="text-[11px] text-zinc-500">
            {isProject ? (
              <>
                Tạo thư mục kèm file <code className="font-mono">SKILL.md</code> trong{" "}
                <code className="font-mono">&lt;project&gt;/.agents/skills/</code> rồi bấm Rescan.
              </>
            ) : (
              <>
                Bấm <strong className="text-zinc-300">Add Skill</strong> để tạo trực tiếp hoặc thêm vào{" "}
                <code className="font-mono">~/.agents/skills/</code>.
              </>
            )}
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {customSkills.map((skill) => {
            const busy = busyAllSlash || busyName === skill.name || loadingEditName === skill.name;
            const confirmingDelete = confirmDeleteName === skill.name;
            const shownInSlash = skill.showInSlash !== false;
            return (
              <div
                key={skill.name}
                className={`p-3 rounded-xl border transition-colors ${
                  skill.enabled
                    ? embedded
                      ? "bg-agy-canvas/70 border-white/[0.08]"
                      : "bg-agy-surface/75 border-white/[0.08]"
                    : embedded
                      ? "bg-agy-canvas/35 border-white/[0.05] opacity-65"
                      : "bg-agy-surface/35 border-white/[0.05] opacity-65"
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-zinc-100">{skill.name}</span>
                      <code
                        className={`text-[11px] font-mono px-1.5 py-px rounded border ${
                          skill.enabled && !shownInSlash
                            ? "bg-white/[0.02] border-white/[0.07] text-zinc-500"
                            : "bg-white/[0.05] border-amber-200/[0.14] text-amber-100/85"
                        }`}
                      >
                        /{skill.name}
                      </code>
                      {skill.enabled && !shownInSlash && (
                        <span className="inline-flex items-center gap-1 text-[10px] font-mono font-medium px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100">
                          <EyeOff aria-hidden="true" className="w-2.5 h-2.5" />
                          <span>Chạy ngầm</span>
                        </span>
                      )}
                    </div>
                    {skill.description && (
                      <p className="text-[11.5px] text-zinc-400 leading-relaxed line-clamp-2">
                        {skill.description}
                      </p>
                    )}
                    <div className="text-[10.5px] font-mono text-zinc-500 truncate" title={skill.filePath}>
                      {skill.filePath}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {canCrud && !confirmingDelete && (
                      <>
                        <button
                          aria-label={`Chỉnh sửa skill ${skill.name}`}
                          type="button"
                          disabled={busy}
                          onClick={() => void handleOpenEdit(skill.name)}
                          className="p-1.5 rounded-lg border border-white/[0.08] bg-agy-canvas/80 text-zinc-400 hover:text-zinc-100 active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40"
                          title="Chỉnh sửa skill"
                        >
                          {loadingEditName === skill.name ? (
                            <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Pencil aria-hidden="true" className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <button
                          aria-label={`Xóa skill ${skill.name}`}
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirmDeleteName(skill.name)}
                          className="p-1.5 rounded-lg border border-white/[0.08] bg-agy-canvas/80 text-zinc-400 hover:text-rose-300 active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40"
                          title="Xóa skill"
                        >
                          <Trash2 aria-hidden="true" className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}

                    {canCrud && confirmingDelete && (
                      <div className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-agy-sidebar border border-rose-400/30 text-[10.5px]">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDelete(skill.name)}
                          className="px-2 py-1 rounded-md bg-rose-500/20 text-rose-200 hover:bg-rose-500/30 font-medium active:scale-[0.97] transition-[color,background-color,border-color,transform]"
                        >
                          Xóa
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirmDeleteName(null)}
                          className="px-2 py-1 rounded-md text-zinc-400 hover:text-zinc-200 active:scale-[0.97] transition-[color,background-color,border-color,transform]"
                        >
                          Hủy
                        </button>
                      </div>
                    )}

                    {/* Slash suggestion visibility pill */}
                    <div className="inline-flex items-center p-0.5 rounded-lg bg-agy-sidebar border border-white/[0.07] text-[10.5px]">
                      <button
                        aria-pressed={shownInSlash}
                        type="button"
                        disabled={busy || !skill.enabled}
                        onClick={() => {
                          if (!shownInSlash) void patchSkill(skill, { showInSlash: true });
                        }}
                        title="Hiện trong menu gợi ý khi gõ /"
                        className={`px-2 py-0.5 rounded-md active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
                          shownInSlash
                            ? "bg-agy-elevated text-amber-200 font-medium"
                            : "text-zinc-500 hover:text-zinc-300"
                        }`}
                      >
                        Gợi ý /
                      </button>
                      <button
                        aria-pressed={!shownInSlash}
                        type="button"
                        disabled={busy || !skill.enabled}
                        onClick={() => {
                          if (shownInSlash) void patchSkill(skill, { showInSlash: false });
                        }}
                        title="Ẩn khỏi menu gợi ý / — vẫn index ngầm on-demand và gọi tay được bằng /tên-skill"
                        className={`px-2 py-0.5 rounded-md active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
                          !shownInSlash
                            ? "bg-agy-elevated text-zinc-100 font-medium"
                            : "text-zinc-500 hover:text-zinc-300"
                        }`}
                      >
                        Ngầm
                      </button>
                    </div>

                    {/* Enable switch */}
                    <button
                      aria-label={`Skill ${skill.name}`}
                      type="button"
                      role="switch"
                      aria-checked={skill.enabled}
                      disabled={busy}
                      onClick={() => void patchSkill(skill, { enabled: !skill.enabled })}
                      className={`relative w-8 h-4.5 rounded-full active:scale-[0.97] transition-[color,background-color,border-color,transform] ${
                        skill.enabled ? "bg-amber-400/85" : "bg-white/[0.12]"
                      }`}
                    >
                      <span
                        className={`block w-3.5 h-3.5 rounded-full bg-zinc-950 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] ${
                          skill.enabled ? "translate-x-4" : "translate-x-0.5"
                        }`}
                      />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {!isProject && builtinSkills.length > 0 && (
        <div className="space-y-2 pt-2 border-t border-white/[0.06]">
          <div className="tabular-nums flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
            <Lock aria-hidden="true" className="w-3 h-3 text-amber-300" />
            <span>Built-in Skills · Read-only ({builtinSkills.length})</span>
          </div>
          {builtinSkills.map((skill) => {
            const viewing = loadingViewName === skill.name;
            return (
              <div
                key={`builtin:${skill.name}`}
                className={`p-3 rounded-xl border transition-colors ${
                  embedded
                    ? "bg-agy-canvas/70 border-white/[0.08]"
                    : "bg-agy-surface/75 border-white/[0.08]"
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-zinc-100">{skill.name}</span>
                      <code className="text-[11px] font-mono px-1.5 py-px rounded bg-white/[0.05] border border-amber-200/[0.14] text-amber-100/85">
                        /{skill.name}
                      </code>
                      {skill.aliases?.map((alias) => (
                        <code
                          key={alias}
                          className="text-[10.5px] font-mono px-1.5 py-px rounded bg-white/[0.04] border border-white/[0.07] text-zinc-400"
                        >
                          /{alias}
                        </code>
                      ))}
                      <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-mono font-medium">
                        Built-in
                      </span>
                    </div>
                    {skill.description && (
                      <p className="text-[11.5px] text-zinc-400 leading-relaxed line-clamp-2">
                        {skill.description}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={viewing}
                      onClick={() => void handleOpenView(skill)}
                      className="px-2.5 py-1 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-[11px] text-zinc-200 flex items-center gap-1.5 active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40"
                      title="Xem nội dung built-in skill (chỉ đọc)"
                    >
                      {viewing ? (
                        <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin text-amber-300" />
                      ) : (
                        <Eye aria-hidden="true" className="w-3 h-3 text-amber-300" />
                      )}
                      <span>View</span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface RulesSettingsTabProps {
  scope: "global" | "project";
  projectId?: string;
  rules: DiscoveredRule[];
  rulesDir?: string;
  rulesError?: string;
  loading: boolean;
  embedded?: boolean;
  onRefresh: () => Promise<void>;
  onUpdated: () => Promise<void>;
  onToast: NotifyFn;
}

interface RuleFormState {
  editingOriginalName: string | null;
  name: string;
  description: string;
  loadMode: ExtensionLoadMode;
  content: string;
}

function createEmptyRuleForm(): RuleFormState {
  return {
    editingOriginalName: null,
    name: "",
    description: "",
    loadMode: "on-demand",
    content: "",
  };
}

export function RulesSettingsTab({
  scope,
  projectId,
  rules,
  rulesDir,
  rulesError,
  loading,
  embedded = false,
  onRefresh,
  onUpdated,
  onToast,
}: RulesSettingsTabProps) {
  const [busyName, setBusyName] = useState<string | null>(null);
  const formId = useId();
  const [form, setForm] = useState<RuleFormState | null>(null);
  const [savingForm, setSavingForm] = useState(false);
  const [loadingEditName, setLoadingEditName] = useState<string | null>(null);
  const [confirmDeleteName, setConfirmDeleteName] = useState<string | null>(null);
  useEffect(() => {
    setConfirmDeleteName(null);
  }, [scope, projectId, form?.editingOriginalName]);
  const [loadingViewName, setLoadingViewName] = useState<string | null>(null);
  const [viewingRule, setViewingRule] = useState<{
    name: string;
    description: string;
    content: string;
    filePath: string;
  } | null>(null);
  const isProject = scope === "project";
  const canCrud = !isProject;

  const customRules = useMemo(
    () => rules.filter((r) => r.source !== "builtin"),
    [rules],
  );
  const builtinRules = useMemo(
    () => (isProject ? [] : rules.filter((r) => r.source === "builtin")),
    [rules, isProject],
  );

  const handleOpenView = async (rule: DiscoveredRule) => {
    setLoadingViewName(rule.name);
    setForm(null);
    setConfirmDeleteName(null);
    try {
      const { rule: detail } = await api.getGlobalRule(rule.name);
      setViewingRule({
        name: detail.name,
        description: detail.description,
        content: detail.content,
        filePath: detail.filePath,
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không đọc được nội dung built-in rule", "error");
    } finally {
      setLoadingViewName(null);
    }
  };

  const patchRule = async (
    rule: DiscoveredRule,
    patch: { enabled?: boolean; loadMode?: ExtensionLoadMode },
  ) => {
    setBusyName(rule.name);
    try {
      await api.updateRulePref(rule.name, {
        ...patch,
        scope,
        ...(isProject && projectId ? { projectId } : {}),
      });
      await onUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to update rule", "error");
    } finally {
      setBusyName(null);
    }
  };

  const handleOpenEdit = async (ruleName: string) => {
    setLoadingEditName(ruleName);
    setConfirmDeleteName(null);
    try {
      const { rule } = await api.getGlobalRule(ruleName);
      setForm({
        editingOriginalName: rule.name,
        name: rule.name,
        description: rule.description,
        loadMode: rule.loadMode,
        content: rule.content,
      });
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Không đọc được nội dung rule", "error");
    } finally {
      setLoadingEditName(null);
    }
  };

  const handleSaveForm = async () => {
    if (!form) return;
    const trimmedName = form.name.trim();
    if (!trimmedName) {
      onToast("Nhập tên rule trước đã.", "warning");
      return;
    }
    setSavingForm(true);
    try {
      const res = await api.saveGlobalRule({
        name: trimmedName,
        originalName: form.editingOriginalName ?? undefined,
        description: form.description.trim(),
        content: form.content,
        loadMode: form.loadMode,
      });
      setForm(null);
      await onUpdated();
      onToast(
        form.editingOriginalName
          ? `Đã cập nhật global rule "${res.name}".`
          : `Đã tạo global rule "${res.name}".`,
        "success",
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save global rule", "error");
    } finally {
      setSavingForm(false);
    }
  };

  const handleDelete = async (name: string) => {
    setBusyName(name);
    try {
      await api.deleteGlobalRule(name);
      setConfirmDeleteName(null);
      if (form?.editingOriginalName?.toLowerCase() === name.toLowerCase()) {
        setForm(null);
      }
      await onUpdated();
      onToast(`Đã xóa global rule "${name}".`, "info");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to delete global rule", "error");
    } finally {
      setBusyName(null);
    }
  };

  return (
    <div className={embedded ? "space-y-3" : "space-y-4"}>
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="tabular-nums text-xs font-semibold text-zinc-100">
              {isProject
                ? `Project Rules (${customRules.length})`
                : `Global Rules (${customRules.length}${builtinRules.length > 0 ? ` + ${builtinRules.length} built-in` : ""})`}
            </span>
            {embedded && (
              <span className="text-[10px] font-mono text-zinc-500">
                Lưu ngay
              </span>
            )}
          </div>
          {isProject ? (
            <p className="text-[11px] text-zinc-400 leading-relaxed">
              Tự động quét <code className="font-mono text-zinc-300">.agents/rules/*.md</code>{" "}
              (và <code className="font-mono text-zinc-300">.agents/rules/*/RULE.md</code>) của project này.{" "}
              <strong className="text-zinc-200 font-medium">On-demand</strong> liệt kê tên + mô tả ngắn để agent tự đọc khi liên quan;{" "}
              <strong className="text-zinc-200 font-medium">Always</strong> chèn thẳng nội dung đầy đủ vào mọi turn. Bật/tắt & chế độ được lưu riêng cho từng project.
            </p>
          ) : (
            <p className="text-[11px] text-zinc-400 leading-relaxed">
              Quản lý rule trong <code className="font-mono text-zinc-300">~/.agents/rules/*.md</code>{" "}
              (và <code className="font-mono text-zinc-300">~/.agents/rules/*/RULE.md</code>).{" "}
              <strong className="text-zinc-200 font-medium">On-demand</strong> liệt kê tên + mô tả ngắn để tiết kiệm context;{" "}
              <strong className="text-zinc-200 font-medium">Always</strong> chèn thẳng nội dung đầy đủ vào mọi turn.
            </p>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={loading}
            onClick={() => void onRefresh()}
            className={`px-2.5 py-1.5 rounded-lg border border-white/[0.08] text-[11px] text-zinc-300 hover:text-zinc-100 hover:bg-agy-elevated flex items-center gap-1.5 shrink-0 active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
              embedded ? "bg-agy-canvas/80" : "bg-agy-surface"
            }`}
          >
            <RefreshCw aria-hidden="true" className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
            <span>Rescan</span>
          </button>
          {canCrud && !form && (
            <button
              type="button"
              onClick={() => {
                setConfirmDeleteName(null);
                setForm(createEmptyRuleForm());
              }}
              className="px-2.5 py-1.5 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 text-[11px] font-semibold flex items-center gap-1 shrink-0 active:scale-[0.97] transition-[color,background-color,border-color,transform]"
            >
              <Plus aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Add Rule</span>
            </button>
          )}
        </div>
      </div>

      {canCrud && form && (
        <div className="p-4 rounded-xl bg-agy-sidebar border border-amber-200/25 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-zinc-100">
              {form.editingOriginalName
                ? `Chỉnh sửa rule: ${form.editingOriginalName}`
                : "Thêm Global Rule mới"}
            </span>
            <button
              aria-label="Đóng trình sửa rule"
              type="button"
              onClick={() => setForm(null)}
              className="active:scale-[0.97] transition-[color,background-color,border-color,transform] p-1 rounded-md text-zinc-500 hover:text-zinc-200"
            >
              <X aria-hidden="true" className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1">
              <label htmlFor={`${formId}-name`} className="text-[11px] font-medium text-zinc-300">Rule Name (slug)</label>
              <input
                id={`${formId}-name`}
                spellCheck={false}
                autoComplete="off"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="strict-code-review"
                className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
              />
            </div>

            <div className="space-y-1">
              <span id={`${formId}-mode`} className="text-[11px] font-medium text-zinc-300">Mode</span>
              <div role="group" aria-labelledby={`${formId}-mode`} className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-agy-surface border border-white/[0.08]">
                <button
                  aria-pressed={form.loadMode === "on-demand"}
                  type="button"
                  onClick={() => setForm({ ...form, loadMode: "on-demand" })}
                  className={`py-1 rounded-md text-[11px] font-medium active:scale-[0.97] transition-[color,background-color,border-color,transform] ${
                    form.loadMode === "on-demand"
                      ? "bg-agy-elevated text-zinc-100"
                      : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  On-demand
                </button>
                <button
                  aria-pressed={form.loadMode === "always"}
                  type="button"
                  onClick={() => setForm({ ...form, loadMode: "always" })}
                  className={`py-1 rounded-md text-[11px] font-medium active:scale-[0.97] transition-[color,background-color,border-color,transform] ${
                    form.loadMode === "always"
                      ? "bg-agy-elevated text-amber-200"
                      : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  Always
                </button>
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor={`${formId}-description`} className="text-[11px] font-medium text-zinc-300">Short Description</label>
              <input
                id={`${formId}-description`}
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                placeholder="Mô tả ngắn khi nào áp dụng…"
                className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor={`${formId}-content`} className="text-[11px] font-medium text-zinc-300">Rule Content (Markdown)</label>
            <textarea
              id={`${formId}-content`}
              rows={7}
              value={form.content}
              onChange={(e) => setForm({ ...form, content: e.target.value })}
              placeholder={"# Rules\n- Mandatory constraint 1...\n- Mandatory constraint 2..."}
              className="overscroll-contain w-full resize-y bg-agy-surface border border-white/[0.09] rounded-lg px-3 py-2 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 leading-relaxed"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setForm(null)}
              className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-3 py-1.5 rounded-lg border border-white/[0.09] bg-agy-surface text-[11px] text-zinc-300 hover:text-zinc-100"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={savingForm}
              onClick={() => void handleSaveForm()}
              className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-3 py-1.5 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 text-[11px] font-semibold flex items-center gap-1.5 disabled:opacity-50"
            >
              <Save aria-hidden="true" className="w-3 h-3" />
              <span>{savingForm ? "Saving…" : "Save Rule"}</span>
            </button>
          </div>
        </div>
      )}

      {rulesDir && (
        <div className="p-2.5 rounded-xl bg-agy-sidebar/70 border border-white/[0.06] text-[11px] font-mono text-zinc-400">
          <div className="truncate" title={rulesDir}>
            <span className="text-zinc-500">{isProject ? "Project:" : "Global:"}</span> {rulesDir}
          </div>
        </div>
      )}

      {viewingRule && (
        <div className="p-4 rounded-xl bg-agy-sidebar border border-amber-200/25 space-y-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-semibold text-zinc-100">{viewingRule.name}</span>
                <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-mono font-medium">
                  Built-in
                </span>
              </div>
              {viewingRule.description && (
                <p className="text-[11px] text-zinc-400 leading-relaxed">
                  {viewingRule.description}
                </p>
              )}
              <div className="text-[10.5px] font-mono text-zinc-500">{viewingRule.filePath}</div>
            </div>
            <button
              aria-label="Đóng nội dung rule"
              type="button"
              onClick={() => setViewingRule(null)}
              className="active:scale-[0.97] transition-[color,background-color,border-color,transform] p-1 rounded-md text-zinc-500 hover:text-zinc-200 shrink-0"
              title="Đóng"
            >
              <X aria-hidden="true" className="w-3.5 h-3.5" />
            </button>
          </div>
          <pre className="max-h-80 overflow-y-auto overscroll-contain whitespace-pre-wrap break-words rounded-lg bg-agy-canvas border border-white/[0.08] p-3 text-[11.5px] font-mono text-zinc-200 leading-relaxed">
            {viewingRule.content}
          </pre>
        </div>
      )}

      {rulesError && (
        <div className="p-2.5 rounded-xl bg-amber-950/50 border border-amber-400/25 text-[11px] text-amber-200/90 leading-relaxed">
          Không quét được thư mục <code className="font-mono">.agents/rules</code> của project: {rulesError}
        </div>
      )}

      {loading && customRules.length === 0 ? (
        <div className="p-5 rounded-xl border border-dashed border-white/[0.1] text-center space-y-1.5">
          <Loader2 aria-hidden="true" className="w-4 h-4 animate-spin text-amber-300 mx-auto" />
          <p className="text-[11px] text-zinc-400">
            {isProject ? "Đang quét .agents/rules của project…" : "Đang quét global rules…"}
          </p>
        </div>
      ) : customRules.length === 0 ? (
        <div className="p-5 rounded-xl border border-dashed border-white/[0.1] text-center space-y-1.5">
          <ListChecks aria-hidden="true" className="w-5 h-5 text-zinc-500 mx-auto" />
          <p className="text-xs text-zinc-300 font-medium">
            {isProject ? "Chưa tìm thấy project rule nào" : "Chưa có custom global rule nào"}
          </p>
          <p className="text-[11px] text-zinc-500">
            {isProject ? (
              <>
                Tạo file <code className="font-mono">.md</code> trong{" "}
                <code className="font-mono">&lt;project&gt;/.agents/rules/</code> rồi bấm Rescan.
              </>
            ) : (
              <>
                Bấm <strong className="text-zinc-300">Add Rule</strong> để tạo trực tiếp hoặc thêm vào{" "}
                <code className="font-mono">~/.agents/rules/</code>.
              </>
            )}
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {customRules.map((rule) => {
            const busy = busyName === rule.name || loadingEditName === rule.name;
            const confirmingDelete = confirmDeleteName === rule.name;
            return (
              <div
                key={rule.name}
                className={`p-3 rounded-xl border transition-colors ${
                  rule.enabled
                    ? embedded
                      ? "bg-agy-canvas/70 border-white/[0.08]"
                      : "bg-agy-surface/75 border-white/[0.08]"
                    : embedded
                      ? "bg-agy-canvas/35 border-white/[0.05] opacity-65"
                      : "bg-agy-surface/35 border-white/[0.05] opacity-65"
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-zinc-100">{rule.name}</span>
                    </div>
                    {rule.description && (
                      <p className="text-[11.5px] text-zinc-400 leading-relaxed line-clamp-2">
                        {rule.description}
                      </p>
                    )}
                    <div className="text-[10.5px] font-mono text-zinc-500 truncate" title={rule.filePath}>
                      {rule.filePath}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {canCrud && !confirmingDelete && (
                      <>
                        <button
                          aria-label={`Chỉnh sửa rule ${rule.name}`}
                          type="button"
                          disabled={busy}
                          onClick={() => void handleOpenEdit(rule.name)}
                          className="p-1.5 rounded-lg border border-white/[0.08] bg-agy-canvas/80 text-zinc-400 hover:text-zinc-100 active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40"
                          title="Chỉnh sửa rule"
                        >
                          {loadingEditName === rule.name ? (
                            <Loader2 aria-hidden="true" className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Pencil aria-hidden="true" className="w-3.5 h-3.5" />
                          )}
                        </button>
                        <button
                          aria-label={`Xóa rule ${rule.name}`}
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirmDeleteName(rule.name)}
                          className="p-1.5 rounded-lg border border-white/[0.08] bg-agy-canvas/80 text-zinc-400 hover:text-rose-300 active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40"
                          title="Xóa rule"
                        >
                          <Trash2 aria-hidden="true" className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}

                    {canCrud && confirmingDelete && (
                      <div className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-agy-sidebar border border-rose-400/30 text-[10.5px]">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDelete(rule.name)}
                          className="px-2 py-1 rounded-md bg-rose-500/20 text-rose-200 hover:bg-rose-500/30 font-medium active:scale-[0.97] transition-[color,background-color,border-color,transform]"
                        >
                          Xóa
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setConfirmDeleteName(null)}
                          className="px-2 py-1 rounded-md text-zinc-400 hover:text-zinc-200 active:scale-[0.97] transition-[color,background-color,border-color,transform]"
                        >
                          Hủy
                        </button>
                      </div>
                    )}

                    {/* Load mode pill */}
                    <div className="inline-flex items-center p-0.5 rounded-lg bg-agy-sidebar border border-white/[0.07] text-[10.5px]">
                      <button
                        aria-pressed={rule.loadMode === "on-demand"}
                        type="button"
                        disabled={busy || !rule.enabled}
                        onClick={() => void patchRule(rule, { loadMode: "on-demand" })}
                        title="Liệt kê tên + mô tả ngắn trong system prompt; agent tự đọc khi liên quan"
                        className={`px-2 py-0.5 rounded-md active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
                          rule.loadMode === "on-demand"
                            ? "bg-agy-elevated text-zinc-100 font-medium"
                            : "text-zinc-500 hover:text-zinc-300"
                        }`}
                      >
                        On-demand
                      </button>
                      <button
                        aria-pressed={rule.loadMode === "always"}
                        type="button"
                        disabled={busy || !rule.enabled}
                        onClick={() => void patchRule(rule, { loadMode: "always" })}
                        title="Bắt buộc — chèn toàn bộ nội dung rule vào mọi turn"
                        className={`px-2 py-0.5 rounded-md active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
                          rule.loadMode === "always"
                            ? "bg-agy-elevated text-amber-200 font-medium"
                            : "text-zinc-500 hover:text-zinc-300"
                        }`}
                      >
                        Always
                      </button>
                    </div>

                    {/* Enable switch */}
                    <button
                      aria-label={`Rule ${rule.name}`}
                      type="button"
                      role="switch"
                      aria-checked={rule.enabled}
                      disabled={busy}
                      onClick={() => void patchRule(rule, { enabled: !rule.enabled })}
                      className={`relative w-8 h-4.5 rounded-full active:scale-[0.97] transition-[color,background-color,border-color,transform] ${
                        rule.enabled ? "bg-amber-400/85" : "bg-white/[0.12]"
                      }`}
                    >
                      <span
                        className={`block w-3.5 h-3.5 rounded-full bg-zinc-950 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] ${
                          rule.enabled ? "translate-x-4" : "translate-x-0.5"
                        }`}
                      />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {!isProject && builtinRules.length > 0 && (
        <div className="space-y-2 pt-2 border-t border-white/[0.06]">
          <div className="tabular-nums flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
            <Lock aria-hidden="true" className="w-3 h-3 text-amber-300" />
            <span>Built-in Rules · Read-only ({builtinRules.length})</span>
          </div>
          {builtinRules.map((rule) => {
            const busy = busyName === rule.name;
            const viewing = loadingViewName === rule.name;
            return (
              <div
                key={`builtin:${rule.name}`}
                className={`p-3 rounded-xl border transition-colors ${
                  rule.enabled
                    ? embedded
                      ? "bg-agy-canvas/70 border-white/[0.08]"
                      : "bg-agy-surface/75 border-white/[0.08]"
                    : embedded
                      ? "bg-agy-canvas/35 border-white/[0.05] opacity-65"
                      : "bg-agy-surface/35 border-white/[0.05] opacity-65"
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-semibold text-zinc-100">{rule.name}</span>
                      <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-mono font-medium">
                        Built-in
                      </span>
                    </div>
                    {rule.description && (
                      <p className="text-[11.5px] text-zinc-400 leading-relaxed line-clamp-2">
                        {rule.description}
                      </p>
                    )}
                    <div className="text-[10.5px] font-mono text-zinc-500 truncate" title={rule.filePath}>
                      {rule.filePath}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={viewing}
                      onClick={() => void handleOpenView(rule)}
                      className="px-2.5 py-1 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-[11px] text-zinc-200 flex items-center gap-1.5 active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40"
                      title="Xem nội dung built-in rule (chỉ đọc)"
                    >
                      {viewing ? (
                        <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin text-amber-300" />
                      ) : (
                        <Eye aria-hidden="true" className="w-3 h-3 text-amber-300" />
                      )}
                      <span>View</span>
                    </button>

                    <div className="inline-flex items-center p-0.5 rounded-lg bg-agy-sidebar border border-white/[0.07] text-[10.5px]">
                      <button
                        aria-pressed={rule.loadMode === "on-demand"}
                        type="button"
                        disabled={busy || !rule.enabled}
                        onClick={() => void patchRule(rule, { loadMode: "on-demand" })}
                        title="Liệt kê tên + mô tả ngắn trong system prompt"
                        className={`px-2 py-0.5 rounded-md active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
                          rule.loadMode === "on-demand"
                            ? "bg-agy-elevated text-zinc-100 font-medium"
                            : "text-zinc-500 hover:text-zinc-300"
                        }`}
                      >
                        On-demand
                      </button>
                      <button
                        aria-pressed={rule.loadMode === "always"}
                        type="button"
                        disabled={busy || !rule.enabled}
                        onClick={() => void patchRule(rule, { loadMode: "always" })}
                        title="Bắt buộc — chèn toàn bộ nội dung rule vào mọi turn"
                        className={`px-2 py-0.5 rounded-md active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
                          rule.loadMode === "always"
                            ? "bg-agy-elevated text-amber-200 font-medium"
                            : "text-zinc-500 hover:text-zinc-300"
                        }`}
                      >
                        Always
                      </button>
                    </div>

                    <button
                      aria-label={`Rule ${rule.name}`}
                      type="button"
                      role="switch"
                      aria-checked={rule.enabled}
                      disabled={busy}
                      onClick={() => void patchRule(rule, { enabled: !rule.enabled })}
                      className={`relative w-8 h-4.5 rounded-full active:scale-[0.97] transition-[color,background-color,border-color,transform] ${
                        rule.enabled ? "bg-amber-400/85" : "bg-white/[0.12]"
                      }`}
                    >
                      <span
                        className={`block w-3.5 h-3.5 rounded-full bg-zinc-950 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] ${
                          rule.enabled ? "translate-x-4" : "translate-x-0.5"
                        }`}
                      />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface McpSettingsTabProps {
  scope: McpScope;
  nodeId?: string;
  nodeName?: string;
  projectId?: string;
  embedded?: boolean;
  mcpServers: PublicMcpServerConfig[];
  rawJson: string;
  secrets: PublicMcpSecretEntry[];
  inheritedSecretKeys: Array<{ key: string; scope: McpScope }>;
  projectMcpFiles?: string[];
  projectMcpError?: string;
  loading?: boolean;
  onRefresh?: () => Promise<void>;
  onUpdated: () => Promise<void>;
  onToast: NotifyFn;
}

interface McpFormState {
  editingOriginalName: string | null;
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  loadMode: ExtensionLoadMode;
  runOn: "auto" | McpRunOn;
  command: string;
  argsText: string;
  cwd: string;
  envEntries: Array<{ key: string; value: string; masked?: boolean }>;
  url: string;
  headerEntries: Array<{ key: string; value: string; masked?: boolean }>;
  bearerTokenEnvVar: string;
  alias: string;
  description: string;
  instructions: string;
}

function createEmptyMcpForm(): McpFormState {
  return {
    editingOriginalName: null,
    name: "",
    transport: "stdio",
    enabled: true,
    loadMode: "on-demand",
    runOn: "auto",
    command: "npx",
    argsText: "",
    cwd: "",
    envEntries: [],
    url: "",
    headerEntries: [],
    bearerTokenEnvVar: "",
    alias: "",
    description: "",
    instructions: "",
  };
}

function splitArgsString(raw: string): string[] {
  const out: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(raw)) !== null) {
    out.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return out;
}

function formatSourceLabel(source: McpSourceKind, sourceFile?: string): string {
  switch (source) {
    case "builtin":
      return "Built-in";
    case "global":
      return "Global";
    case "node":
      return "Node";
    case "project-repo-root":
      return sourceFile || ".mcp.json";
    case "project-repo-agents":
      return sourceFile || ".agents/mcp_config.json";
    case "project-hub":
      return "Project";
  }
}

function formatScopeName(scope: McpScope): string {
  return scope === "global" ? "Global" : scope === "node" ? "Node" : "Project";
}

function validateRawMcpJson(raw: string): { valid: boolean; error?: string; count?: number } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { valid: false, error: "Root phải là JSON object" };
    }
    const mcpServers = (parsed as Record<string, unknown>).mcpServers;
    if (!mcpServers || typeof mcpServers !== "object" || Array.isArray(mcpServers)) {
      return { valid: false, error: 'Thiếu object "mcpServers"' };
    }
    return { valid: true, count: Object.keys(mcpServers as Record<string, unknown>).length };
  } catch (err) {
    return { valid: false, error: err instanceof Error ? err.message : "Invalid JSON" };
  }
}

function KeyValueListEditor({
  label,
  addLabel,
  entries,
  keyPlaceholder,
  valuePlaceholder,
  maskedPlaceholder,
  onChange,
}: {
  label: string;
  addLabel: string;
  entries: Array<{ key: string; value: string; masked?: boolean }>;
  keyPlaceholder: string;
  valuePlaceholder: string;
  maskedPlaceholder: string;
  onChange: (next: Array<{ key: string; value: string; masked?: boolean }>) => void;
}) {
  const formId = useId();
  return (
    <div role="group" aria-labelledby={formId} className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span id={formId} className="text-[11px] font-medium text-zinc-300">{label}</span>
        <button
          type="button"
          onClick={() => onChange([...entries, { key: "", value: "" }])}
          className="active:scale-[0.97] transition-[color,background-color,border-color,transform] text-[11px] text-amber-200/90 hover:text-amber-100 flex items-center gap-1"
        >
          <Plus aria-hidden="true" className="w-3 h-3" />
          <span>{addLabel}</span>
        </button>
      </div>

      {entries.map((entry, idx) => (
        <div key={idx} className="flex items-center gap-2">
          <input
            spellCheck={false}
            autoComplete="off"
            aria-label={`${label} · tên ${idx + 1}`}
            value={entry.key}
            onChange={(e) => {
              const next = [...entries];
              next[idx] = { ...entry, key: e.target.value };
              onChange(next);
            }}
            placeholder={keyPlaceholder}
            className="w-36 sm:w-44 bg-agy-surface border border-white/[0.09] rounded-lg px-2 py-1 text-[11px] font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
          />
          <input
            spellCheck={false}
            autoComplete="off"
            aria-label={`${label} · giá trị ${idx + 1}`}
            type={entry.masked ? "password" : "text"}
            value={entry.value === "__KEEP__" ? "" : entry.value}
            placeholder={entry.masked ? maskedPlaceholder : valuePlaceholder}
            onChange={(e) => {
              const next = [...entries];
              next[idx] = { ...entry, value: e.target.value, masked: false };
              onChange(next);
            }}
            className="flex-1 bg-agy-surface border border-white/[0.09] rounded-lg px-2 py-1 text-[11px] font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
          />
          <button
            aria-label={`Xóa dòng ${idx + 1} trong ${label}`}
            type="button"
            onClick={() => onChange(entries.filter((_, i) => i !== idx))}
            className="active:scale-[0.97] transition-[color,background-color,border-color,transform] p-1 rounded-md text-zinc-500 hover:text-rose-300"
          >
            <X aria-hidden="true" className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}

export function McpSettingsTab({
  scope,
  nodeId,
  nodeName,
  projectId,
  embedded = false,
  mcpServers,
  rawJson,
  secrets,
  inheritedSecretKeys,
  projectMcpFiles,
  projectMcpError,
  loading = false,
  onRefresh,
  onUpdated,
  onToast,
}: McpSettingsTabProps) {
  const formId = useId();
  const [viewMode, setViewMode] = useState<"cards" | "json">("cards");
  const [form, setForm] = useState<McpFormState | null>(null);
  const [deleteName, setDeleteName] = useState<string | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const [saving, setSaving] = useState(false);
  const [testingName, setTestingName] = useState<string | null>(null);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [editingAliasName, setEditingAliasName] = useState<string | null>(null);
  const [aliasDraft, setAliasDraft] = useState("");
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  // Raw JSON editor state
  const [rawDraft, setRawDraft] = useState(rawJson);
  const [rawDirty, setRawDirty] = useState(false);
  const [savingRaw, setSavingRaw] = useState(false);
  const scopeKey = `${scope}:${nodeId ?? ""}:${projectId ?? ""}`;
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setDeleteName(null);
    setForm(null);
    setRawDraft(rawJson);
    setRawDirty(false);
  }
  useEffect(() => {
    setDeleteName(null);
  }, [viewMode, form?.editingOriginalName, editingAliasName]);
  useEffect(() => {
    if (!rawDirty) {
      setRawDraft(rawJson);
    }
  }, [rawJson, rawDirty]);

  // Inline missing-var quick-fill values: key = `${serverName}:${varName}`
  const [quickSecretInputs, setQuickSecretInputs] = useState<Record<string, string>>({});
  const [savingQuickSecretKey, setSavingQuickSecretKey] = useState<string | null>(null);

  // Scoped secrets panel state
  const [secretsOpen, setSecretsOpen] = useState(false);
  const [secretDrafts, setSecretDrafts] = useState<
    Array<{ key: string; value: string; masked?: boolean }>
  >([]);
  const [secretsDirty, setSecretsDirty] = useState(false);
  const [savingSecrets, setSavingSecrets] = useState(false);
  useEffect(() => {
    if (!secretsDirty) {
      setSecretDrafts(secrets.map((s) => ({ key: s.key, value: s.value, masked: s.masked })));
    }
  }, [secrets, secretsDirty]);

  const scopeTarget = useMemo(
    () => ({
      scope,
      ...(scope === "node" && nodeId ? { nodeId } : {}),
      ...(scope === "project" && projectId ? { projectId } : {}),
    }),
    [scope, nodeId, projectId],
  );

  const rawValidation = useMemo(() => validateRawMcpJson(rawDraft), [rawDraft]);
  const ownServers = useMemo(
    () => mcpServers.filter((s) => !s.inherited && !s.builtin && s.source !== "builtin"),
    [mcpServers],
  );
  const inheritedServers = useMemo(
    () => mcpServers.filter((s) => Boolean(s.inherited) && !s.builtin && s.source !== "builtin"),
    [mcpServers],
  );
  const builtinServers = useMemo(
    () =>
      scope === "global"
        ? mcpServers.filter((s) => Boolean(s.builtin) || s.source === "builtin")
        : [],
    [mcpServers, scope],
  );
  const customServerCount = ownServers.length + inheritedServers.length;

  const autoRunOnLabel =
    form?.transport === "http" ? "Hub" : scope === "global" ? "Hub" : "Node";

  const openEditOrOverride = (srv: PublicMcpServerConfig, asOverride: boolean) => {
    setViewMode("cards");
    setForm({
      editingOriginalName: asOverride ? null : srv.name,
      name: srv.name,
      transport: srv.transport,
      enabled: srv.enabled,
      loadMode: srv.loadMode,
      runOn: srv.explicitRunOn ?? "auto",
      command: srv.command ?? "",
      argsText: (srv.args ?? [])
        .map((a) => (/\s/.test(a) ? JSON.stringify(a) : a))
        .join(" "),
      cwd: srv.cwd ?? "",
      envEntries: srv.envEntries.map((e) => ({ ...e })),
      url: srv.url ?? "",
      headerEntries: (srv.headerEntries ?? []).map((e) => ({ ...e })),
      bearerTokenEnvVar: srv.bearerTokenEnvVar ?? "",
      alias: srv.alias ?? "",
      description: srv.description ?? "",
      instructions: srv.instructions ?? "",
    });
  };

  const handleSaveForm = async () => {
    if (!form) return;
    const trimmedName = form.name.trim();
    if (!trimmedName) {
      onToast("Nhập tên MCP server trước đã.", "warning");
      return;
    }
    setSaving(true);
    try {
      await api.upsertMcpServer({
        ...scopeTarget,
        originalName: form.editingOriginalName ?? undefined,
        name: trimmedName,
        transport: form.transport,
        enabled: form.enabled,
        loadMode: form.loadMode,
        runOn: form.runOn === "auto" ? undefined : form.runOn,
        alias: form.alias.trim() || undefined,
        description: form.description.trim() || undefined,
        instructions: form.instructions.trim() || undefined,
        command: form.transport === "stdio" ? form.command.trim() : undefined,
        args: form.transport === "stdio" ? splitArgsString(form.argsText) : undefined,
        cwd: form.transport === "stdio" && form.cwd.trim() ? form.cwd.trim() : undefined,
        envEntries:
          form.transport === "stdio"
            ? form.envEntries
                .map((e) => ({ key: e.key.trim(), value: e.value }))
                .filter((e) => e.key.length > 0)
            : undefined,
        url: form.transport === "http" ? form.url.trim() : undefined,
        headerEntries:
          form.transport === "http"
            ? form.headerEntries
                .map((e) => ({ key: e.key.trim(), value: e.value }))
                .filter((e) => e.key.length > 0)
            : undefined,
        bearerTokenEnvVar:
          form.transport === "http" && form.bearerTokenEnvVar.trim()
            ? form.bearerTokenEnvVar.trim()
            : undefined,
      });
      setForm(null);
      setRawDirty(false);
      await onUpdated();
      onToast(`Đã lưu MCP server "${trimmedName}".`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save MCP server", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRawJson = async () => {
    if (!rawValidation.valid) {
      onToast(rawValidation.error || "JSON chưa hợp lệ", "warning");
      return;
    }
    setSavingRaw(true);
    try {
      const res = await api.saveRawMcpConfig({
        ...scopeTarget,
        rawJson: rawDraft,
      });
      setRawDraft(res.rawJson);
      setRawDirty(false);
      await onUpdated();
      onToast(`Đã lưu ${formatScopeName(scope)} mcp_config.json.`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save raw mcp_config.json", "error");
    } finally {
      setSavingRaw(false);
    }
  };

  const handleQuickPatch = async (
    srv: PublicMcpServerConfig,
    patch: { enabled?: boolean; loadMode?: ExtensionLoadMode; alias?: string | null },
  ) => {
    setBusyName(srv.name);
    try {
      if (srv.editable) {
        await api.upsertMcpServer({
          ...scopeTarget,
          originalName: srv.name,
          name: srv.name,
          transport: srv.transport,
          enabled: patch.enabled ?? srv.enabled,
          loadMode: patch.loadMode ?? srv.loadMode,
          runOn: srv.explicitRunOn,
          command: srv.command,
          args: srv.args,
          cwd: srv.cwd,
          envEntries: srv.envEntries.map((e) => ({ key: e.key, value: e.value })),
          url: srv.url,
          headerEntries: (srv.headerEntries ?? []).map((e) => ({ key: e.key, value: e.value })),
          bearerTokenEnvVar: srv.bearerTokenEnvVar,
          alias: patch.alias !== undefined ? (patch.alias?.trim() || undefined) : srv.alias,
          description: srv.description,
          instructions: srv.instructions,
        });
      } else {
        await api.updateMcpPref(srv.name, {
          ...scopeTarget,
          ...patch,
        });
      }
      setRawDirty(false);
      setEditingAliasName(null);
      await onUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to update MCP server", "error");
    } finally {
      setBusyName(null);
    }
  };

  const handleApproveRepoMcp = async (srv: PublicMcpServerConfig) => {
    if (!srv.commandHash || scope !== "project" || !projectId) return;
    setBusyName(srv.name);
    try {
      await api.updateMcpPref(srv.name, {
        scope: "project",
        projectId,
        enabled: true,
        approveCommandHash: srv.commandHash,
      });
      await onUpdated();
      onToast(`Đã duyệt và bật MCP "${srv.name}" từ repo.`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to approve MCP server", "error");
    } finally {
      setBusyName(null);
    }
  };

  const handleResetPref = async (srv: PublicMcpServerConfig) => {
    setBusyName(srv.name);
    try {
      await api.updateMcpPref(srv.name, { ...scopeTarget, reset: true });
      await onUpdated();
      onToast(`Đã khôi phục kế thừa mặc định cho "${srv.name}".`, "info");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to reset override", "error");
    } finally {
      setBusyName(null);
    }
  };

  const handleDelete = async (name: string) => {
    setBusyName(name);
    try {
      await api.deleteMcpServer(name, scopeTarget);
      setRawDirty(false);
      await onUpdated();
      onToast(`Đã xóa MCP server "${name}".`, "info");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to delete MCP server", "error");
    } finally {
      setBusyName(null);
    }
  };

  const handleTest = async (name: string) => {
    setTestingName(name);
    try {
      const res = await api.testMcpServer(name, scopeTarget);
      await onUpdated();
      if (res.ok) {
        setExpandedTools((prev) => ({ ...prev, [name]: true }));
        onToast(
          `MCP "${name}" OK — phát hiện ${res.tools.length} tool (${res.durationMs}ms).`,
          "success",
        );
      } else {
        onToast(`MCP "${name}" lỗi: ${res.error ?? "Unknown error"}`, "error");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to test MCP server", "error");
    } finally {
      setTestingName(null);
    }
  };

  const handleSaveQuickSecret = async (serverName: string, varName: string) => {
    const inputKey = `${serverName}:${varName}`;
    const value = quickSecretInputs[inputKey] ?? "";
    if (!value) {
      onToast(`Nhập giá trị cho ${varName} trước đã.`, "warning");
      return;
    }
    setSavingQuickSecretKey(inputKey);
    try {
      await api.upsertMcpSecret({
        ...scopeTarget,
        key: varName,
        value,
      });
      setQuickSecretInputs((prev) => {
        const next = { ...prev };
        delete next[inputKey];
        return next;
      });
      setSecretsDirty(false);
      await onUpdated();
      onToast(`Đã lưu secret ${varName} ở cấp ${formatScopeName(scope)}.`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save secret", "error");
    } finally {
      setSavingQuickSecretKey(null);
    }
  };

  const handleSaveSecrets = async () => {
    setSavingSecrets(true);
    try {
      const cleaned = secretDrafts
        .map((e) => ({ key: e.key.trim(), value: e.value }))
        .filter((e) => e.key.length > 0);
      await api.replaceMcpSecrets({ ...scopeTarget, entries: cleaned });
      setSecretsDirty(false);
      await onUpdated();
      onToast(`Đã lưu secrets cấp ${formatScopeName(scope)}.`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save secrets", "error");
    } finally {
      setSavingSecrets(false);
    }
  };

  const renderServerCard = (srv: PublicMcpServerConfig) => {
    const isBuiltin = Boolean(srv.builtin) || srv.source === "builtin";
    const busy = busyName === srv.name;
    const testing = testingName === srv.name;
    const toolsOpen = Boolean(expandedTools[srv.name]);
    const endpointSummary =
      srv.transport === "stdio"
        ? [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ")
        : srv.url ?? "";

    return (
      <div
        key={`${srv.source}:${srv.name}`}
        className={`p-3 rounded-xl border transition-colors space-y-2.5 ${
          srv.needsApproval
            ? "bg-amber-950/25 border-amber-400/30"
            : srv.enabled
              ? "bg-agy-surface/75 border-white/[0.08]"
              : "bg-agy-surface/35 border-white/[0.05] opacity-70"
        }`}
      >
        <div className="flex flex-wrap items-start justify-between gap-2.5">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {srv.transport === "stdio" ? (
                <Terminal aria-hidden="true" className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
              ) : (
                <Plug aria-hidden="true" className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
              )}
              <span className="text-xs font-semibold text-zinc-100">{srv.name}</span>
              {!isBuiltin && (
                <code className="text-[11px] font-mono px-1.5 py-px rounded bg-white/[0.05] border border-amber-200/[0.14] text-amber-100/85">
                  /mcp:{srv.name}
                </code>
              )}
              <span className="text-[11px] font-medium text-zinc-400">
                {srv.transport}
              </span>
              <span
                className={`inline-flex items-center gap-1 text-[10px] font-mono font-medium px-1.5 py-px rounded-full ${
                  srv.runOn === "node"
                    ? "bg-amber-400 text-zinc-950"
                    : "bg-coastal-500 text-white"
                }`}
                title={
                  srv.runOn === "node"
                    ? "Chạy trực tiếp trên máy Node qua ssh-fleet"
                    : "Chạy trên VPS Hub"
                }
              >
                <span className="w-1.5 h-1.5 rounded-full bg-current opacity-80" />
                {srv.runOn === "node" ? "Node" : "Hub"}
              </span>
              <span
                className={`text-[10px] font-mono font-medium px-1.5 py-px rounded-full ${
                  isBuiltin || srv.source === "project-hub"
                    ? "bg-amber-400 text-zinc-950"
                    : srv.source === "global"
                      ? "bg-zinc-700 text-zinc-100"
                      : "bg-coastal-500 text-white"
                }`}
              >
                {formatSourceLabel(srv.source, srv.sourceFile)}
              </span>
              {srv.alias && (
                <span className="px-1.5 py-px rounded-full bg-zinc-800 text-amber-200 text-[10px] font-mono font-medium">
                  /{srv.alias}
                </span>
              )}
              {srv.overridesScope && (
                <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-mono font-medium">
                  Overrides {formatScopeName(srv.overridesScope)}
                </span>
              )}
              {srv.hasPrefOverride && (
                <span className="px-1.5 py-px rounded-full bg-coastal-500 text-white text-[10px] font-mono font-medium">
                  Pref overridden
                </span>
              )}
            </div>
            {srv.description ? (
              <p className="text-[11px] text-zinc-400 leading-relaxed">{srv.description}</p>
            ) : (
              <div className="text-[11px] font-mono text-zinc-500 truncate" title={endpointSummary}>
                {endpointSummary}
              </div>
            )}
          </div>

          {isBuiltin ? (
            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
              <div className="inline-flex items-center p-0.5 rounded-lg bg-agy-sidebar border border-white/[0.07] text-[10.5px]">
                <button
                  aria-pressed={srv.loadMode === "on-demand"}
                  type="button"
                  disabled={busy || !srv.enabled}
                  onClick={() => void handleQuickPatch(srv, { loadMode: "on-demand" })}
                  title="Chỉ gắn vào turn khi gọi /<alias> hoặc /mcp:<name>"
                  className={`px-2 py-0.5 rounded-md active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
                    srv.loadMode === "on-demand"
                      ? "bg-agy-elevated text-amber-200 font-medium"
                      : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  On-demand
                </button>
                <button
                  aria-pressed={srv.loadMode === "always"}
                  type="button"
                  disabled={busy || !srv.enabled}
                  onClick={() => void handleQuickPatch(srv, { loadMode: "always" })}
                  title="Nạp sẵn vào mọi turn"
                  className={`px-2 py-0.5 rounded-md active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
                    srv.loadMode === "always"
                      ? "bg-agy-elevated text-zinc-100 font-medium"
                      : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  Always
                </button>
              </div>

              {editingAliasName === srv.name ? (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleQuickPatch(srv, { alias: aliasDraft.trim() });
                  }}
                  className="inline-flex items-center gap-1"
                >
                  <input
                    spellCheck={false}
                    autoComplete="off"
                    aria-label={`Slash alias của ${srv.name}`}
                    value={aliasDraft}
                    onChange={(e) => setAliasDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        setEditingAliasName(null);
                      }
                    }}
                    placeholder="alias (trống = ẩn)"
                    className="w-28 bg-agy-surface border border-white/[0.12] rounded-lg px-2 py-0.5 text-[11px] font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                  />
                  <button
                    aria-label={`Lưu alias của ${srv.name}`}
                    type="submit"
                    disabled={busy}
                    title="Lưu alias"
                    className="p-1 rounded-lg text-amber-200 hover:bg-white/[0.08] active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40"
                  >
                    <Save aria-hidden="true" className="w-3.5 h-3.5" />
                  </button>
                </form>
              ) : (
                <button
                  aria-label={`Sửa alias của ${srv.name}`}
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditingAliasName(srv.name);
                    setAliasDraft(srv.alias ?? "");
                  }}
                  title="Sửa slash alias (để trống để ẩn khỏi menu /)"
                  className="px-2 py-1 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-[11px] font-mono text-zinc-200 flex items-center gap-1 active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40"
                >
                  <Pencil aria-hidden="true" className="w-3 h-3 text-zinc-400" />
                  <span>{srv.alias ? `/${srv.alias}` : "Alias"}</span>
                </button>
              )}

              {srv.hasPrefOverride && (
                <button
                  aria-label={`Khôi phục cấu hình built-in của ${srv.name}`}
                  type="button"
                  disabled={busy}
                  onClick={() => void handleResetPref(srv)}
                  title="Khôi phục cấu hình built-in mặc định"
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40"
                >
                  <RotateCcw aria-hidden="true" className="w-3.5 h-3.5" />
                </button>
              )}

              <button
                aria-label={`MCP server ${srv.name}`}
                type="button"
                role="switch"
                aria-checked={srv.enabled}
                disabled={busy}
                onClick={() => void handleQuickPatch(srv, { enabled: !srv.enabled })}
                className={`relative w-8 h-4.5 rounded-full active:scale-[0.97] transition-[color,background-color,border-color,transform] ml-0.5 disabled:opacity-40 ${
                  srv.enabled ? "bg-amber-400/85" : "bg-white/[0.12]"
                }`}
              >
                <span
                  className={`block w-3.5 h-3.5 rounded-full bg-zinc-950 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] ${
                    srv.enabled ? "translate-x-4" : "translate-x-0.5"
                  }`}
                />
              </button>
            </div>
          ) : (
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <div className="inline-flex items-center p-0.5 rounded-lg bg-agy-sidebar border border-white/[0.07] text-[10.5px]">
              <button
                aria-pressed={srv.loadMode === "on-demand"}
                type="button"
                disabled={busy || !srv.enabled || srv.needsApproval}
                onClick={() => void handleQuickPatch(srv, { loadMode: "on-demand" })}
                title="Chỉ gắn vào turn khi gọi /mcp:..."
                className={`px-2 py-0.5 rounded-md active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
                  srv.loadMode === "on-demand"
                    ? "bg-agy-elevated text-amber-200 font-medium"
                    : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                On-demand
              </button>
              <button
                aria-pressed={srv.loadMode === "always"}
                type="button"
                disabled={busy || !srv.enabled || srv.needsApproval}
                onClick={() => void handleQuickPatch(srv, { loadMode: "always" })}
                title="Nạp sẵn vào mọi turn"
                className={`px-2 py-0.5 rounded-md active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
                  srv.loadMode === "always"
                    ? "bg-agy-elevated text-zinc-100 font-medium"
                    : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                Always
              </button>
            </div>

            <button
              type="button"
              disabled={testing || busy || srv.needsApproval}
              onClick={() => void handleTest(srv.name)}
              title="Kiểm tra kết nối và lấy danh sách tools"
              className="px-2 py-1 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-[11px] text-zinc-200 flex items-center gap-1 active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40"
            >
              {testing ? (
                <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin text-amber-300" />
              ) : (
                <Zap aria-hidden="true" className="w-3 h-3 text-amber-300/90" />
              )}
              <span>Test</span>
            </button>

            {srv.editable ? (
              <>
                <button
                  aria-label={`Chỉnh sửa MCP server ${srv.name}`}
                  type="button"
                  disabled={busy}
                  onClick={() => openEditOrOverride(srv, false)}
                  title="Edit MCP server"
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-[0.97] transition-[color,background-color,border-color,transform]"
                >
                  <Pencil aria-hidden="true" className="w-3.5 h-3.5" />
                </button>
                <button
                  aria-label={`Xóa MCP server ${srv.name}`}
                  type="button"
                  disabled={busy}
                  onClick={(e) => {
                    deleteTrigger.current = e.currentTarget;
                    setDeleteName(srv.name);
                  }}
                  title="Delete MCP server"
                  className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-300 hover:bg-rose-500/15 active:scale-[0.97] transition-[color,background-color,border-color,transform]"
                >
                  <Trash2 aria-hidden="true" className="w-3.5 h-3.5" />
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => openEditOrOverride(srv, true)}
                  title={`Tạo override đầy đủ ở cấp ${formatScopeName(scope)}`}
                  className="px-2 py-1 rounded-lg bg-white/[0.04] hover:bg-white/[0.09] border border-white/[0.08] text-[11px] text-zinc-300 hover:text-zinc-100 active:scale-[0.97] transition-[color,background-color,border-color,transform]"
                >
                  Override
                </button>
                {srv.hasPrefOverride && (
                  <button
                    aria-label={`Khôi phục cấu hình kế thừa của ${srv.name}`}
                    type="button"
                    disabled={busy}
                    onClick={() => void handleResetPref(srv)}
                    title="Khôi phục trạng thái kế thừa mặc định"
                    className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-[0.97] transition-[color,background-color,border-color,transform]"
                  >
                    <RotateCcw aria-hidden="true" className="w-3.5 h-3.5" />
                  </button>
                )}
              </>
            )}

            <button
              aria-label={`MCP server ${srv.name}`}
              type="button"
              role="switch"
              aria-checked={srv.enabled}
              disabled={busy || srv.needsApproval}
              onClick={() => void handleQuickPatch(srv, { enabled: !srv.enabled })}
              className={`relative w-8 h-4.5 rounded-full active:scale-[0.97] transition-[color,background-color,border-color,transform] ml-0.5 disabled:opacity-40 ${
                srv.enabled ? "bg-amber-400/85" : "bg-white/[0.12]"
              }`}
            >
              <span
                className={`block w-3.5 h-3.5 rounded-full bg-zinc-950 transition-transform duration-200 ease-[cubic-bezier(0.32,0.72,0,1)] ${
                  srv.enabled ? "translate-x-4" : "translate-x-0.5"
                }`}
              />
            </button>
          </div>
          )}
        </div>

        {srv.editable && deleteName === srv.name && (
          <InlineConfirm
            message={`Xóa MCP server “${srv.name}”?`}
            confirmLabel="Xóa"
            danger
            busy={busy}
            onCancel={() => {
              setDeleteName(null);
              deleteTrigger.current?.focus();
            }}
            onConfirm={() => {
              setDeleteName(null);
              void handleDelete(srv.name);
            }}
          />
        )}

        {/* Repo stdio Trust Gate */}
        {srv.needsApproval && (
          <div className="p-2.5 rounded-lg bg-amber-950/50 border border-amber-400/30 flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex items-start gap-2 min-w-0 flex-1">
              <ShieldAlert aria-hidden="true" className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
              <div className="space-y-0.5 min-w-0">
                <div className="font-medium text-amber-100">
                  Cần duyệt trước khi chạy lệnh stdio từ repo
                </div>
                <div className="font-mono text-[10.5px] text-amber-200/80 break-all">
                  {endpointSummary}
                </div>
              </div>
            </div>
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleApproveRepoMcp(srv)}
              className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-2.5 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 font-semibold text-[11px] shrink-0 disabled:opacity-50"
            >
              Approve &amp; Enable
            </button>
          </div>
        )}

        {/* Missing ${VAR} inline quick-fill */}
        {srv.missingVars.length > 0 && (
          <div className="p-2.5 rounded-lg bg-amber-950/35 border border-amber-400/25 space-y-2 text-[11px]">
            <div className="flex items-center gap-1.5 text-amber-200 font-medium">
              <AlertTriangle aria-hidden="true" className="w-3.5 h-3.5 text-amber-300 shrink-0" />
              <span>
                Thiếu biến:{" "}
                {srv.missingVars.map((v, i) => (
                  <span key={v}>
                    {i > 0 ? ", " : ""}
                    <code className="font-mono text-amber-100">${`{${v}}`}</code>
                  </span>
                ))}
              </span>
              {srv.runOn === "node" && (
                <span className="text-[10px] text-amber-200/70 font-normal ml-auto">
                  (hoặc dùng env có sẵn trên node)
                </span>
              )}
            </div>
            <div className="space-y-1.5">
              {srv.missingVars.map((varName) => {
                const inputKey = `${srv.name}:${varName}`;
                const savingThis = savingQuickSecretKey === inputKey;
                return (
                  <div key={varName} className="flex items-center gap-2">
                    <code className="w-36 sm:w-44 font-mono text-[10.5px] text-zinc-200 truncate">
                      {varName}
                    </code>
                    <input
                      spellCheck={false}
                      autoComplete="off"
                      aria-label={`Secret ${varName} của ${srv.name}`}
                      type="password"
                      value={quickSecretInputs[inputKey] ?? ""}
                      onChange={(e) =>
                        setQuickSecretInputs((prev) => ({
                          ...prev,
                          [inputKey]: e.target.value,
                        }))
                      }
                      placeholder={`Điền vào ${formatScopeName(scope)} Secrets…`}
                      className="flex-1 bg-agy-canvas border border-white/[0.09] rounded-lg px-2 py-1 text-[11px] font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                    />
                    <button
                      type="button"
                      disabled={savingThis}
                      onClick={() => void handleSaveQuickSecret(srv.name, varName)}
                      className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-2.5 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 font-semibold text-[11px] shrink-0 disabled:opacity-50"
                    >
                      {savingThis ? "…" : "Save"}
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Discovered Tools / Test Status Row */}
        {(srv.cachedTools.length > 0 || srv.lastTestError) && (
          <div className="pt-1.5 border-t border-white/[0.06] space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              {srv.lastTestError ? (
                <span className="flex items-center gap-1.5 text-rose-300 truncate">
                  <XCircle aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate" title={srv.lastTestError}>
                    {srv.lastTestError}
                  </span>
                </span>
              ) : (
                <button
                  aria-expanded={toolsOpen}
                  type="button"
                  onClick={() =>
                    setExpandedTools((prev) => ({ ...prev, [srv.name]: !toolsOpen }))
                  }
                  className="inline-flex items-center gap-1.5 text-zinc-300 hover:text-zinc-100 active:scale-[0.97] transition-[color,background-color,border-color,transform]"
                >
                  {toolsOpen ? (
                    <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500" />
                  ) : (
                    <ChevronRight aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500" />
                  )}
                  <CheckCircle2 aria-hidden="true" className="w-3.5 h-3.5 text-emerald-400/85" />
                  <span className="tabular-nums">
                    {srv.cachedTools.length} {isBuiltin ? "built-in tools" : "tools đã khám phá"}
                  </span>
                </button>
              )}
            </div>

            {toolsOpen && srv.cachedTools.length > 0 && (
              <div className="max-h-40 overflow-y-auto overscroll-contain rounded-lg bg-agy-code/80 border border-white/[0.06] divide-y divide-white/[0.04]">
                {srv.cachedTools.map((t) => (
                  <div
                    key={t.name}
                    className="px-2.5 py-1.5 flex items-start gap-2 text-[11px]"
                  >
                    <Wrench aria-hidden="true" className="w-3 h-3 text-zinc-500 mt-0.5 shrink-0" />
                    <div className="min-w-0 flex-1">
                      <div className="font-mono text-zinc-200 truncate">
                        {isBuiltin ? `${srv.name}:${t.name}` : `/mcp:${srv.name}:${t.name}`}
                      </div>
                      {t.description && (
                        <div className="text-zinc-500 line-clamp-1">{t.description}</div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className={embedded ? "space-y-3" : "space-y-4"}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="tabular-nums text-xs font-semibold text-zinc-100">
              {scope === "global"
                ? `Global MCP (${customServerCount}${builtinServers.length > 0 ? ` + ${builtinServers.length} built-in` : ""})`
                : scope === "node"
                  ? `Node MCP${nodeName ? ` · ${nodeName}` : ""} (${customServerCount})`
                  : `Project MCP (${customServerCount})`}
            </span>
            {embedded && (
              <span className="text-[10px] font-mono text-zinc-500">Lưu ngay</span>
            )}
          </div>
          <p className="text-[11px] text-zinc-400 leading-relaxed">
            Kế thừa theo thứ tự <strong className="text-zinc-200 font-medium">Global → Node → Project</strong>.{" "}
            {scope === "project" && (
              <>
                Tự quét <code className="font-mono text-zinc-300">.mcp.json</code> và{" "}
                <code className="font-mono text-zinc-300">.agents/mcp_config.json</code>.{" "}
              </>
            )}
            Chọn <strong className="text-zinc-200 font-medium">On-demand</strong> để tự nạp danh mục gọn qua{" "}
            <code className="font-mono text-zinc-200">studio_mcp</code> (agent tự soi schema &amp; gọi khi cần, không tốn token schema ở turn thường) hoặc gõ{" "}
            <code className="font-mono text-amber-200/90">/mcp:&lt;tên&gt;</code> để gắn trực tiếp.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div className="inline-flex items-center p-0.5 rounded-lg bg-agy-sidebar border border-white/[0.08] text-[11px]">
            <button
              aria-pressed={viewMode === "cards"}
              type="button"
              onClick={() => setViewMode("cards")}
              className={`px-2 py-1 rounded-md flex items-center gap-1 active:scale-[0.97] transition-[color,background-color,border-color,transform] ${
                viewMode === "cards"
                  ? "bg-agy-elevated text-zinc-100 font-medium"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Plug aria-hidden="true" className="w-3 h-3" />
              <span>Cards</span>
            </button>
            <button
              aria-pressed={viewMode === "json"}
              type="button"
              onClick={() => {
                setForm(null);
                setViewMode("json");
              }}
              className={`px-2 py-1 rounded-md flex items-center gap-1 active:scale-[0.97] transition-[color,background-color,border-color,transform] ${
                viewMode === "json"
                  ? "bg-agy-elevated text-zinc-100 font-medium"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <Code2 aria-hidden="true" className="w-3 h-3" />
              <span>Raw JSON</span>
            </button>
          </div>

          {onRefresh && (
            <button
              type="button"
              disabled={loading}
              onClick={() => void onRefresh()}
              className={`px-2.5 py-1.5 rounded-lg border border-white/[0.08] text-[11px] text-zinc-300 hover:text-zinc-100 hover:bg-agy-elevated flex items-center gap-1.5 active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-40 ${
                embedded ? "bg-agy-canvas/80" : "bg-agy-surface"
              }`}
            >
              <RefreshCw aria-hidden="true" className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
              <span>Rescan</span>
            </button>
          )}

          {viewMode === "cards" && !form && (
            <button
              type="button"
              onClick={() => setForm(createEmptyMcpForm())}
              className="px-2.5 py-1.5 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 text-[11px] font-semibold flex items-center gap-1 active:scale-[0.97] transition-[color,background-color,border-color,transform]"
            >
              <Plus aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Add MCP</span>
            </button>
          )}
        </div>
      </div>

      {scope === "project" && projectMcpFiles && projectMcpFiles.length > 0 && (
        <div className="px-2.5 py-2 rounded-xl bg-agy-sidebar/70 border border-white/[0.06] flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="text-zinc-500">Repo config đã quét:</span>
          {projectMcpFiles.map((f) => (
            <code
              key={f}
              className="font-mono text-[10.5px] px-1.5 py-0.5 rounded bg-coastal-900/60 border border-coastal-400/20 text-coastal-300"
            >
              {f}
            </code>
          ))}
        </div>
      )}

      {projectMcpError && (
        <div className="p-2.5 rounded-xl bg-amber-950/45 border border-amber-400/25 text-[11px] text-amber-200/90 leading-relaxed">
          Lỗi đọc file MCP của project: {projectMcpError}
        </div>
      )}

      {viewMode === "json" ? (
        <div className="p-3.5 rounded-xl bg-agy-sidebar border border-white/[0.08] space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="text-zinc-400">
              Chuẩn <code className="font-mono text-zinc-200">mcp_config.json</code> (tương thích Agy — paste trực tiếp block{" "}
              <code className="font-mono text-zinc-200">{"{ \"mcpServers\": ... }"}</code>, dùng{" "}
              <code className="font-mono text-amber-200/90">${`{VAR_NAME}`}</code> cho secrets).
              {scope === "project" && (
                <span className="text-zinc-500">
                  {" "}Phần JSON này lưu override trên Hub (file trong repo Git vẫn được tự quét riêng).
                </span>
              )}
            </div>
            {rawValidation.valid ? (
              <span className="text-[10.5px] font-mono text-emerald-400/90 shrink-0">
                Valid ({rawValidation.count} servers)
              </span>
            ) : (
              <span className="text-[10.5px] font-mono text-rose-300 shrink-0">
                {rawValidation.error}
              </span>
            )}
          </div>

          <textarea
            aria-label="Cấu hình MCP dạng JSON"
            rows={14}
            spellCheck={false}
            value={rawDraft}
            onChange={(e) => {
              setRawDraft(e.target.value);
              setRawDirty(true);
            }}
            className="overscroll-contain w-full resize-y bg-agy-canvas border border-white/[0.09] rounded-xl px-3 py-2.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 leading-relaxed"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  try {
                    const formatted = `${JSON.stringify(JSON.parse(rawDraft), null, 2)}\n`;
                    setRawDraft(formatted);
                    setRawDirty(true);
                  } catch {
                    onToast("JSON chưa hợp lệ nên chưa format được.", "warning");
                  }
                }}
                className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-2.5 py-1.5 rounded-lg bg-agy-surface border border-white/[0.08] text-[11px] text-zinc-300 hover:text-zinc-100"
              >
                Format
              </button>
              <button
                type="button"
                disabled={!rawDirty}
                onClick={() => {
                  setRawDraft(rawJson);
                  setRawDirty(false);
                }}
                className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-2.5 py-1.5 rounded-lg bg-agy-surface border border-white/[0.08] text-[11px] text-zinc-300 hover:text-zinc-100 disabled:opacity-40"
              >
                Reset
              </button>
            </div>
            <button
              type="button"
              disabled={savingRaw || !rawValidation.valid}
              onClick={() => void handleSaveRawJson()}
              className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-3 py-1.5 rounded-lg bg-amber-400 hover:bg-amber-300 disabled:opacity-40 text-xs font-semibold text-zinc-950 flex items-center gap-1.5"
            >
              <Save aria-hidden="true" className="w-3.5 h-3.5" />
              <span>{savingRaw ? "Saving…" : "Save JSON"}</span>
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Inline Add / Edit Form */}
          {form && (
            <div className="p-4 rounded-xl bg-agy-sidebar border border-amber-200/25 space-y-3.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-zinc-100">
                  {form.editingOriginalName
                    ? `Chỉnh sửa MCP: ${form.editingOriginalName}`
                    : `Thêm / Override MCP ở cấp ${formatScopeName(scope)}`}
                </span>
                <button
                  aria-label="Đóng trình sửa MCP"
                  type="button"
                  onClick={() => setForm(null)}
                  className="active:scale-[0.97] transition-[color,background-color,border-color,transform] p-1 rounded-md text-zinc-500 hover:text-zinc-200"
                >
                  <X aria-hidden="true" className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="space-y-1">
                  <label htmlFor={`${formId}-server`} className="text-[11px] font-medium text-zinc-300">Server Name</label>
                  <input
                    id={`${formId}-server`}
                    spellCheck={false}
                    autoComplete="off"
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    placeholder="memory / github / jira"
                    className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                  />
                </div>

                <div className="space-y-1">
                  <span id={`${formId}-transport`} className="text-[11px] font-medium text-zinc-300">Transport</span>
                  <div role="group" aria-labelledby={`${formId}-transport`} className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-agy-surface border border-white/[0.08]">
                    {(["stdio", "http"] as const).map((t) => (
                      <button
                        aria-pressed={form.transport === t}
                        key={t}
                        type="button"
                        onClick={() => setForm({ ...form, transport: t })}
                        className={`py-1 rounded-md text-[11px] font-medium active:scale-[0.97] transition-[color,background-color,border-color,transform] ${
                          form.transport === t
                            ? "bg-agy-elevated text-zinc-100"
                            : "text-zinc-500 hover:text-zinc-300"
                        }`}
                      >
                        {t === "stdio" ? "stdio" : "HTTP / URL"}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1">
                  <span id={`${formId}-load-mode`} className="text-[11px] font-medium text-zinc-300">Load Mode</span>
                  <div role="group" aria-labelledby={`${formId}-load-mode`} className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-agy-surface border border-white/[0.08]">
                    <button
                      aria-pressed={form.loadMode === "on-demand"}
                      type="button"
                      onClick={() => setForm({ ...form, loadMode: "on-demand" })}
                      className={`py-1 rounded-md text-[11px] font-medium active:scale-[0.97] transition-[color,background-color,border-color,transform] ${
                        form.loadMode === "on-demand"
                          ? "bg-agy-elevated text-amber-200"
                          : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      On-demand
                    </button>
                    <button
                      aria-pressed={form.loadMode === "always"}
                      type="button"
                      onClick={() => setForm({ ...form, loadMode: "always" })}
                      className={`py-1 rounded-md text-[11px] font-medium active:scale-[0.97] transition-[color,background-color,border-color,transform] ${
                        form.loadMode === "always"
                          ? "bg-agy-elevated text-zinc-100"
                          : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      Always
                    </button>
                  </div>
                </div>

                <div className="space-y-1">
                  <span id={`${formId}-run-target`} className="text-[11px] font-medium text-zinc-300">Run Target</span>
                  <div role="group" aria-labelledby={`${formId}-run-target`} className="grid grid-cols-3 gap-1 p-0.5 rounded-lg bg-agy-surface border border-white/[0.08]">
                    {(["auto", "hub", "node"] as const).map((r) => (
                      <button
                        aria-pressed={form.runOn === r}
                        key={r}
                        type="button"
                        disabled={r === "node" && form.transport === "http"}
                        onClick={() => setForm({ ...form, runOn: r })}
                        className={`py-1 rounded-md text-[11px] font-medium active:scale-[0.97] transition-[color,background-color,border-color,transform] disabled:opacity-35 ${
                          form.runOn === r
                            ? "bg-agy-elevated text-zinc-100"
                            : "text-zinc-500 hover:text-zinc-300"
                        }`}
                      >
                        {r === "auto" ? `Auto (${autoRunOnLabel})` : r === "hub" ? "Hub" : "Node"}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {form.transport === "stdio" ? (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="space-y-1">
                      <label htmlFor={`${formId}-command`} className="text-[11px] font-medium text-zinc-300">Command</label>
                      <input
                        id={`${formId}-command`}
                        spellCheck={false}
                        autoComplete="off"
                        value={form.command}
                        onChange={(e) => setForm({ ...form, command: e.target.value })}
                        placeholder="npx / uvx / node"
                        className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor={`${formId}-args`} className="text-[11px] font-medium text-zinc-300">Args</label>
                      <input
                        id={`${formId}-args`}
                        spellCheck={false}
                        autoComplete="off"
                        value={form.argsText}
                        onChange={(e) => setForm({ ...form, argsText: e.target.value })}
                        placeholder="-y @modelcontextprotocol/server-memory"
                        className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor={`${formId}-cwd`} className="text-[11px] font-medium text-zinc-300">
                        Working Dir (optional)
                      </label>
                      <input
                        id={`${formId}-cwd`}
                        spellCheck={false}
                        autoComplete="off"
                        value={form.cwd}
                        onChange={(e) => setForm({ ...form, cwd: e.target.value })}
                        placeholder=". (mặc định theo scope)"
                        className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                      />
                    </div>
                  </div>

                  <KeyValueListEditor
                    label="Environment Variables (hỗ trợ ${VAR_NAME})"
                    addLabel="Add env"
                    entries={form.envEntries}
                    keyPlaceholder="API_KEY"
                    valuePlaceholder="value hoặc ${SECRET_VAR}"
                    maskedPlaceholder="Giữ nguyên secret đã lưu (gõ mới để đổi)"
                    onChange={(envEntries) => setForm({ ...form, envEntries })}
                  />
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div className="sm:col-span-2 space-y-1">
                      <label htmlFor={`${formId}-url`} className="text-[11px] font-medium text-zinc-300">
                        Streamable HTTP URL
                      </label>
                      <input
                        id={`${formId}-url`}
                        spellCheck={false}
                        autoComplete="off"
                        value={form.url}
                        onChange={(e) => setForm({ ...form, url: e.target.value })}
                        placeholder="https://example.com/mcp"
                        className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor={`${formId}-token-env`} className="text-[11px] font-medium text-zinc-300">
                        Bearer Token Env Var (optional)
                      </label>
                      <input
                        id={`${formId}-token-env`}
                        spellCheck={false}
                        autoComplete="off"
                        value={form.bearerTokenEnvVar}
                        onChange={(e) => setForm({ ...form, bearerTokenEnvVar: e.target.value })}
                        placeholder="NOTION_TOKEN"
                        className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                      />
                    </div>
                  </div>

                  <KeyValueListEditor
                    label="HTTP Headers (hỗ trợ Bearer ${VAR_NAME})"
                    addLabel="Add header"
                    entries={form.headerEntries}
                    keyPlaceholder="Authorization"
                    valuePlaceholder="Bearer ${API_TOKEN}"
                    maskedPlaceholder="Giữ nguyên header secret đã lưu"
                    onChange={(headerEntries) => setForm({ ...form, headerEntries })}
                  />
                </div>
              )}

              <div className="space-y-3 pt-2 border-t border-white/[0.06]">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1">
                    <label htmlFor={`${formId}-alias`} className="text-[11px] font-medium text-zinc-300">
                      Slash Alias (optional)
                    </label>
                    <input
                      id={`${formId}-alias`}
                      spellCheck={false}
                      autoComplete="off"
                      value={form.alias}
                      onChange={(e) => setForm({ ...form, alias: e.target.value })}
                      placeholder="pw (để trống nếu không muốn hiện trong menu /)"
                      className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                    />
                  </div>
                  <div className="space-y-1">
                    <label htmlFor={`${formId}-description`} className="text-[11px] font-medium text-zinc-300">
                      Description (short, optional)
                    </label>
                    <input
                      id={`${formId}-description`}
                      value={form.description}
                      onChange={(e) => setForm({ ...form, description: e.target.value })}
                      placeholder="Mô tả ngắn cho agent khi ở chế độ On-demand…"
                      className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50"
                    />
                  </div>
                </div>
                <div className="space-y-1">
                  <label htmlFor={`${formId}-instructions`} className="text-[11px] font-medium text-zinc-300">
                    Instructions (optional)
                  </label>
                  <textarea
                    id={`${formId}-instructions`}
                    value={form.instructions}
                    onChange={(e) => setForm({ ...form, instructions: e.target.value })}
                    rows={3}
                    placeholder="Hướng dẫn/quy tắc đi kèm khi agent gọi mcp_get_server_info hoặc người dùng gọi /<alias>…"
                    className="overscroll-contain w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 resize-y"
                  />
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setForm(null)}
                  className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-3 py-1.5 rounded-lg bg-agy-surface border border-white/[0.08] text-xs text-zinc-300 hover:bg-agy-elevated"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveForm()}
                  className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-3 py-1.5 rounded-lg bg-amber-400 hover:bg-amber-300 disabled:opacity-40 text-xs font-semibold text-zinc-950 flex items-center gap-1.5"
                >
                  <Save aria-hidden="true" className="w-3.5 h-3.5" />
                  <span>{saving ? "Saving…" : "Save MCP Server"}</span>
                </button>
              </div>
            </div>
          )}

          {/* Configured Servers List */}
          {customServerCount === 0 && !form ? (
            <div className="p-6 rounded-xl border border-dashed border-white/[0.1] text-center space-y-1.5">
              <Plug aria-hidden="true" className="w-5 h-5 text-zinc-500 mx-auto" />
              <p className="text-xs text-zinc-300 font-medium">
                Chưa có custom MCP server nào ở cấp {formatScopeName(scope)}
              </p>
              <p className="text-[11px] text-zinc-500">
                Bấm <strong className="text-zinc-300">Add MCP</strong> hoặc chuyển sang{" "}
                <strong className="text-zinc-300">Raw JSON</strong> để paste cấu hình Agy.
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {ownServers.length > 0 && (
                <div className="space-y-2">
                  {inheritedServers.length > 0 && (
                    <div className="tabular-nums text-[11px] font-medium text-zinc-400">
                      Định nghĩa tại {formatScopeName(scope)} ({ownServers.length})
                    </div>
                  )}
                  {ownServers.map(renderServerCard)}
                </div>
              )}

              {inheritedServers.length > 0 && (
                <div className="space-y-2">
                  <div className="tabular-nums flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
                    <Server aria-hidden="true" className="w-3 h-3" />
                    <span>Kế thừa từ tầng trên ({inheritedServers.length})</span>
                  </div>
                  {inheritedServers.map(renderServerCard)}
                </div>
              )}
            </div>
          )}

          {builtinServers.length > 0 && (
            <div className="space-y-2 pt-2 border-t border-white/[0.06]">
              <div className="tabular-nums flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
                <Lock aria-hidden="true" className="w-3 h-3 text-amber-300" />
                <span>Built-in Hub MCPs · Read-only ({builtinServers.length})</span>
              </div>
              {builtinServers.map(renderServerCard)}
            </div>
          )}
        </>
      )}

      {/* Scoped Secrets (${VAR_NAME}) Panel */}
      <div className="rounded-xl bg-agy-sidebar/70 border border-white/[0.07] overflow-hidden">
        <button
          type="button"
          aria-expanded={secretsOpen}
          onClick={() => setSecretsOpen((v) => !v)}
          className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left hover:bg-white/[0.025] transition-colors"
        >
          <div className="flex items-center gap-2 min-w-0">
            <KeyRound aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="text-xs font-medium text-zinc-200">
              {formatScopeName(scope)} Secrets (<code className="font-mono">${"{VAR}"}</code>)
            </span>
            <span className="tabular-nums px-1.5 py-px rounded-full bg-zinc-700 text-zinc-100 text-[10px] font-mono">
              {secrets.length}
            </span>
            {inheritedSecretKeys.length > 0 && (
              <span className="tabular-nums text-[10.5px] text-zinc-500 truncate">
                + {inheritedSecretKeys.length} kế thừa
              </span>
            )}
          </div>
          {secretsOpen ? (
            <ChevronDown aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
          ) : (
            <ChevronRight aria-hidden="true" className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
          )}
        </button>

        {secretsOpen && (
          <div className="px-3 pb-3 pt-1.5 border-t border-white/[0.06] space-y-3">
            <p className="text-[11px] text-zinc-400 leading-relaxed">
              Dùng để giải biến <code className="font-mono text-zinc-200">${`{TEN_BIEN}`}</code> trong{" "}
              <code className="font-mono text-zinc-200">mcp_config.json</code> hoặc repo{" "}
              <code className="font-mono text-zinc-200">.mcp.json</code> mà không lộ secret lên Git. Ưu tiên:{" "}
              <strong className="text-zinc-200 font-medium">Project → Node → Global → Node env</strong>.
            </p>

            {inheritedSecretKeys.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]">
                <span className="text-zinc-500">Đang kế thừa:</span>
                {inheritedSecretKeys.map((item) => (
                  <span
                    key={`${item.scope}:${item.key}`}
                    className="font-mono px-1.5 py-0.5 rounded bg-agy-surface border border-white/[0.07] text-zinc-300"
                  >
                    {item.key}{" "}
                    <span className="text-zinc-500">({formatScopeName(item.scope)})</span>
                  </span>
                ))}
              </div>
            )}

            <KeyValueListEditor
              label={`Secrets lưu tại ${formatScopeName(scope)}`}
              addLabel="Add secret"
              entries={secretDrafts}
              keyPlaceholder="NOTION_API_KEY"
              valuePlaceholder="secret value"
              maskedPlaceholder="Giữ nguyên secret đã lưu (gõ mới để đổi)"
              onChange={(next) => {
                setSecretDrafts(next);
                setSecretsDirty(true);
              }}
            />

            <div className="flex items-center justify-end gap-2">
              {secretsDirty && (
                <button
                  type="button"
                  onClick={() => {
                    setSecretDrafts(
                      secrets.map((s) => ({ key: s.key, value: s.value, masked: s.masked })),
                    );
                    setSecretsDirty(false);
                  }}
                  className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-2.5 py-1 rounded-lg bg-agy-surface border border-white/[0.08] text-[11px] text-zinc-300 hover:text-zinc-100"
                >
                  Reset
                </button>
              )}
              <button
                type="button"
                disabled={savingSecrets || !secretsDirty}
                onClick={() => void handleSaveSecrets()}
                className="active:scale-[0.97] transition-[color,background-color,border-color,transform] px-3 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 disabled:opacity-40 text-[11px] font-semibold text-zinc-950 flex items-center gap-1"
              >
                <Save aria-hidden="true" className="w-3 h-3" />
                <span>{savingSecrets ? "Saving…" : "Save Secrets"}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
