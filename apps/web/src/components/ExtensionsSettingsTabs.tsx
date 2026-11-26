import type {
  DiscoveredRule,
  DiscoveredSkill,
  ExtensionLoadMode,
  PublicMcpServerConfig,
} from "@studio/protocol";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ListChecks,
  Loader2,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import { useState } from "react";
import { api } from "../lib/api";
import type { NotifyFn } from "./ToastViewport";

interface SkillsSettingsTabProps {
  scope: "global" | "project";
  skills: DiscoveredSkill[];
  skillsDir?: string;
  skillsError?: string;
  loading: boolean;
  embedded?: boolean;
  onRefresh: () => Promise<void>;
  onUpdated: () => Promise<void>;
  onToast: NotifyFn;
}

export function SkillsSettingsTab({
  scope,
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
  const isProject = scope === "project";

  const patchSkill = async (
    skill: DiscoveredSkill,
    patch: { enabled?: boolean },
  ) => {
    setBusyName(skill.name);
    try {
      await api.updateSkillPref(skill.name, patch);
      await onUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to update skill", "error");
    } finally {
      setBusyName(null);
    }
  };

  return (
    <div className={embedded ? "space-y-3" : "space-y-4"}>
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-zinc-100">
              {isProject ? `Project Skills (${skills.length})` : `Global Skills (${skills.length})`}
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
              <strong className="text-zinc-200 font-medium">On-demand</strong> — tên + đường dẫn được liệt kê gọn trong system prompt để agent tự đọc khi cần, hoặc gọi trực tiếp qua{" "}
              <code className="font-mono text-amber-200/90">/tên-skill</code>. Project skill ghi đè Global skill nếu trùng tên.
            </p>
          ) : (
            <p className="text-[11px] text-zinc-400 leading-relaxed">
              Tự động quét chuẩn <code className="font-mono text-zinc-300">~/.agents/skills/*/SKILL.md</code>{" "}
              (dùng chung cho mọi cuộc hội thoại và project). Skills luôn chạy{" "}
              <strong className="text-zinc-200 font-medium">On-demand</strong> — tên skill được liệt kê gọn trong system prompt để agent tự nạp khi cần hoặc gọi trực tiếp bằng{" "}
              <code className="font-mono text-amber-200/90">/tên-skill</code>.
            </p>
          )}
        </div>
        <button
          type="button"
          disabled={loading}
          onClick={() => void onRefresh()}
          className={`px-2.5 py-1.5 rounded-lg border border-white/[0.08] text-[11px] text-zinc-300 hover:text-zinc-100 hover:bg-agy-elevated flex items-center gap-1.5 shrink-0 transition-colors disabled:opacity-40 ${
            embedded ? "bg-agy-canvas/80" : "bg-agy-surface"
          }`}
        >
          <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          <span>Rescan</span>
        </button>
      </div>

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

      {loading && skills.length === 0 ? (
        <div className="p-5 rounded-xl border border-dashed border-white/[0.1] text-center space-y-1.5">
          <Loader2 className="w-4 h-4 animate-spin text-amber-300 mx-auto" />
          <p className="text-[11px] text-zinc-400">
            {isProject ? "Đang quét .agents của project..." : "Đang quét global skills..."}
          </p>
        </div>
      ) : skills.length === 0 ? (
        <div className="p-5 rounded-xl border border-dashed border-white/[0.1] text-center space-y-1.5">
          <Sparkles className="w-5 h-5 text-zinc-500 mx-auto" />
          <p className="text-xs text-zinc-300 font-medium">
            {isProject ? "Chưa tìm thấy project skill nào" : "Chưa tìm thấy global skill nào"}
          </p>
          <p className="text-[11px] text-zinc-500">
            Tạo thư mục kèm file <code className="font-mono">SKILL.md</code> trong{" "}
            <code className="font-mono">
              {isProject ? "<project>/.agents/skills/" : "~/.agents/skills/"}
            </code>{" "}
            rồi bấm Rescan.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {skills.map((skill) => {
            const busy = busyName === skill.name;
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
                      <code className="text-[11px] font-mono px-1.5 py-px rounded bg-white/[0.05] border border-amber-200/[0.14] text-amber-100/85">
                        /{skill.name}
                      </code>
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
                    {/* Enable switch */}
                    <button
                      type="button"
                      role="switch"
                      aria-checked={skill.enabled}
                      disabled={busy}
                      onClick={() => void patchSkill(skill, { enabled: !skill.enabled })}
                      className={`relative w-8 h-4.5 rounded-full transition-colors ${
                        skill.enabled ? "bg-amber-400/85" : "bg-white/[0.12]"
                      }`}
                    >
                      <span
                        className={`block w-3.5 h-3.5 rounded-full bg-zinc-950 transition-transform ${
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
    </div>
  );
}

interface RulesSettingsTabProps {
  scope: "global" | "project";
  rules: DiscoveredRule[];
  rulesDir?: string;
  rulesError?: string;
  loading: boolean;
  embedded?: boolean;
  onRefresh: () => Promise<void>;
  onUpdated: () => Promise<void>;
  onToast: NotifyFn;
}

export function RulesSettingsTab({
  scope,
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
  const isProject = scope === "project";

  const patchRule = async (
    rule: DiscoveredRule,
    patch: { enabled?: boolean; loadMode?: ExtensionLoadMode },
  ) => {
    setBusyName(rule.name);
    try {
      await api.updateRulePref(rule.name, patch);
      await onUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to update rule", "error");
    } finally {
      setBusyName(null);
    }
  };

  return (
    <div className={embedded ? "space-y-3" : "space-y-4"}>
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-zinc-100">
              {isProject ? `Project Rules (${rules.length})` : `Global Rules (${rules.length})`}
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
              (và <code className="font-mono text-zinc-300">.agents/rules/*/RULE.md</code>) của project này. Project rule ghi đè Global rule nếu trùng tên. Chỉ rule đặt{" "}
              <strong className="text-zinc-200 font-medium">Always</strong> mới chèn toàn bộ nội dung vào mọi turn; rule{" "}
              <strong className="text-zinc-200 font-medium">On-demand</strong> chỉ liệt kê tên để agent tự đọc khi cần.
            </p>
          ) : (
            <p className="text-[11px] text-zinc-400 leading-relaxed">
              Tự động quét <code className="font-mono text-zinc-300">~/.agents/rules/*.md</code>{" "}
              (và <code className="font-mono text-zinc-300">~/.agents/rules/*/RULE.md</code>). Chỉ rule đặt{" "}
              <strong className="text-zinc-200 font-medium">Always</strong> (bắt buộc) mới chèn chi tiết vào prompt; rule{" "}
              <strong className="text-zinc-200 font-medium">On-demand</strong> chỉ liệt kê tên để tiết kiệm context.
            </p>
          )}
        </div>
        <button
          type="button"
          disabled={loading}
          onClick={() => void onRefresh()}
          className={`px-2.5 py-1.5 rounded-lg border border-white/[0.08] text-[11px] text-zinc-300 hover:text-zinc-100 hover:bg-agy-elevated flex items-center gap-1.5 shrink-0 transition-colors disabled:opacity-40 ${
            embedded ? "bg-agy-canvas/80" : "bg-agy-surface"
          }`}
        >
          <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
          <span>Rescan</span>
        </button>
      </div>

      {rulesDir && (
        <div className="p-2.5 rounded-xl bg-agy-sidebar/70 border border-white/[0.06] text-[11px] font-mono text-zinc-400">
          <div className="truncate" title={rulesDir}>
            <span className="text-zinc-500">{isProject ? "Project:" : "Global:"}</span> {rulesDir}
          </div>
        </div>
      )}

      {rulesError && (
        <div className="p-2.5 rounded-xl bg-amber-950/50 border border-amber-400/25 text-[11px] text-amber-200/90 leading-relaxed">
          Không quét được thư mục <code className="font-mono">.agents/rules</code> của project: {rulesError}
        </div>
      )}

      {loading && rules.length === 0 ? (
        <div className="p-5 rounded-xl border border-dashed border-white/[0.1] text-center space-y-1.5">
          <Loader2 className="w-4 h-4 animate-spin text-amber-300 mx-auto" />
          <p className="text-[11px] text-zinc-400">
            {isProject ? "Đang quét .agents/rules của project..." : "Đang quét global rules..."}
          </p>
        </div>
      ) : rules.length === 0 ? (
        <div className="p-5 rounded-xl border border-dashed border-white/[0.1] text-center space-y-1.5">
          <ListChecks className="w-5 h-5 text-zinc-500 mx-auto" />
          <p className="text-xs text-zinc-300 font-medium">
            {isProject ? "Chưa tìm thấy project rule nào" : "Chưa tìm thấy global rule nào"}
          </p>
          <p className="text-[11px] text-zinc-500">
            Tạo file <code className="font-mono">.md</code> trong{" "}
            <code className="font-mono">
              {isProject ? "<project>/.agents/rules/" : "~/.agents/rules/"}
            </code>{" "}
            rồi bấm Rescan.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {rules.map((rule) => {
            const busy = busyName === rule.name;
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
                      {rule.trigger && (
                        <span className="text-[10.5px] font-mono px-1.5 py-px rounded bg-white/[0.05] border border-white/[0.08] text-zinc-400">
                          trigger: {rule.trigger}
                        </span>
                      )}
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
                    {/* Load mode pill */}
                    <div className="inline-flex items-center p-0.5 rounded-lg bg-agy-sidebar border border-white/[0.07] text-[10.5px]">
                      <button
                        type="button"
                        disabled={busy || !rule.enabled}
                        onClick={() => void patchRule(rule, { loadMode: "on-demand" })}
                        title="Chỉ liệt kê tên trong system prompt; agent tự đọc khi liên quan"
                        className={`px-2 py-0.5 rounded-md transition-colors disabled:opacity-40 ${
                          rule.loadMode === "on-demand"
                            ? "bg-agy-elevated text-zinc-100 font-medium"
                            : "text-zinc-500 hover:text-zinc-300"
                        }`}
                      >
                        On-demand
                      </button>
                      <button
                        type="button"
                        disabled={busy || !rule.enabled}
                        onClick={() => void patchRule(rule, { loadMode: "always" })}
                        title="Bắt buộc — chèn toàn bộ nội dung rule vào mọi turn"
                        className={`px-2 py-0.5 rounded-md transition-colors disabled:opacity-40 ${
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
                      type="button"
                      role="switch"
                      aria-checked={rule.enabled}
                      disabled={busy}
                      onClick={() => void patchRule(rule, { enabled: !rule.enabled })}
                      className={`relative w-8 h-4.5 rounded-full transition-colors ${
                        rule.enabled ? "bg-amber-400/85" : "bg-white/[0.12]"
                      }`}
                    >
                      <span
                        className={`block w-3.5 h-3.5 rounded-full bg-zinc-950 transition-transform ${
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
  mcpServers: PublicMcpServerConfig[];
  onUpdated: () => Promise<void>;
  onToast: NotifyFn;
}

interface McpFormState {
  editingOriginalName: string | null;
  name: string;
  transport: "stdio" | "http";
  enabled: boolean;
  loadMode: ExtensionLoadMode;
  command: string;
  argsText: string;
  envEntries: Array<{ key: string; value: string; masked?: boolean }>;
  url: string;
  bearerTokenEnvVar: string;
}

function createEmptyMcpForm(): McpFormState {
  return {
    editingOriginalName: null,
    name: "",
    transport: "stdio",
    enabled: true,
    loadMode: "on-demand",
    command: "npx",
    argsText: "",
    envEntries: [],
    url: "",
    bearerTokenEnvVar: "",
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

export function McpSettingsTab({ mcpServers, onUpdated, onToast }: McpSettingsTabProps) {
  const [form, setForm] = useState<McpFormState | null>(null);
  const [saving, setSaving] = useState(false);
  const [testingName, setTestingName] = useState<string | null>(null);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [expandedTools, setExpandedTools] = useState<Record<string, boolean>>({});

  const openEdit = (srv: PublicMcpServerConfig) => {
    setForm({
      editingOriginalName: srv.name,
      name: srv.name,
      transport: srv.transport,
      enabled: srv.enabled,
      loadMode: srv.loadMode,
      command: srv.command ?? "",
      argsText: (srv.args ?? [])
        .map((a) => (/\s/.test(a) ? JSON.stringify(a) : a))
        .join(" "),
      envEntries: srv.envEntries.map((e) => ({ ...e })),
      url: srv.url ?? "",
      bearerTokenEnvVar: srv.bearerTokenEnvVar ?? "",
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
        name: trimmedName,
        transport: form.transport,
        enabled: form.enabled,
        loadMode: form.loadMode,
        command: form.transport === "stdio" ? form.command.trim() : undefined,
        args: form.transport === "stdio" ? splitArgsString(form.argsText) : undefined,
        envEntries:
          form.transport === "stdio"
            ? form.envEntries
                .map((e) => ({ key: e.key.trim(), value: e.value }))
                .filter((e) => e.key.length > 0)
            : undefined,
        url: form.transport === "http" ? form.url.trim() : undefined,
        bearerTokenEnvVar:
          form.transport === "http" && form.bearerTokenEnvVar.trim()
            ? form.bearerTokenEnvVar.trim()
            : undefined,
      });
      // If renamed while editing, remove old name cleanly
      if (form.editingOriginalName && form.editingOriginalName !== trimmedName) {
        await api.deleteMcpServer(form.editingOriginalName).catch(() => {});
      }
      setForm(null);
      await onUpdated();
      onToast(`Đã lưu MCP server "${trimmedName}".`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save MCP server", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleQuickPatch = async (
    srv: PublicMcpServerConfig,
    patch: { enabled?: boolean; loadMode?: ExtensionLoadMode },
  ) => {
    setBusyName(srv.name);
    try {
      await api.upsertMcpServer({
        name: srv.name,
        transport: srv.transport,
        enabled: patch.enabled ?? srv.enabled,
        loadMode: patch.loadMode ?? srv.loadMode,
        command: srv.command,
        args: srv.args,
        envEntries: srv.envEntries.map((e) => ({ key: e.key, value: e.value })),
        url: srv.url,
        bearerTokenEnvVar: srv.bearerTokenEnvVar,
      });
      await onUpdated();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to update MCP server", "error");
    } finally {
      setBusyName(null);
    }
  };

  const handleDelete = async (name: string) => {
    setBusyName(name);
    try {
      await api.deleteMcpServer(name);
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
      const res = await api.testMcpServer(name);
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

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="text-xs font-semibold text-zinc-100">
            MCP Servers ({mcpServers.length})
          </div>
          <p className="text-[11px] text-zinc-400 leading-relaxed">
            Chọn <strong className="text-zinc-200 font-medium">On-demand</strong> để không tốn token tool schema ở turn thường — chỉ kích hoạt khi gõ{" "}
            <code className="font-mono text-amber-200/90">/mcp:&lt;tên&gt;</code> trong chat. Bấm{" "}
            <strong className="text-zinc-200 font-medium">Test</strong> để nạp sẵn danh sách tool cho autocomplete.
          </p>
        </div>
        {!form && (
          <button
            type="button"
            onClick={() => setForm(createEmptyMcpForm())}
            className="px-2.5 py-1.5 rounded-lg bg-amber-400 hover:bg-amber-300 text-zinc-950 text-[11px] font-semibold flex items-center gap-1 shrink-0 transition-colors"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add MCP</span>
          </button>
        )}
      </div>

      {/* Inline Add / Edit Form */}
      {form && (
        <div className="p-4 rounded-xl bg-agy-sidebar border border-amber-200/25 space-y-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-zinc-100">
              {form.editingOriginalName
                ? `Chỉnh sửa MCP: ${form.editingOriginalName}`
                : "Thêm MCP Server mới"}
            </span>
            <button
              type="button"
              onClick={() => setForm(null)}
              className="p-1 rounded-md text-zinc-500 hover:text-zinc-200"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-zinc-300">Server Name</label>
              <input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="memory / github / jira"
                className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-200/45"
              />
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-medium text-zinc-300">Transport</label>
              <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-agy-surface border border-white/[0.08]">
                {(["stdio", "http"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    onClick={() => setForm({ ...form, transport: t })}
                    className={`py-1 rounded-md text-[11px] font-medium transition-colors ${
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
              <label className="text-[11px] font-medium text-zinc-300">Load Mode</label>
              <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-agy-surface border border-white/[0.08]">
                <button
                  type="button"
                  onClick={() => setForm({ ...form, loadMode: "on-demand" })}
                  className={`py-1 rounded-md text-[11px] font-medium transition-colors ${
                    form.loadMode === "on-demand"
                      ? "bg-agy-elevated text-amber-200"
                      : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  On-demand
                </button>
                <button
                  type="button"
                  onClick={() => setForm({ ...form, loadMode: "always" })}
                  className={`py-1 rounded-md text-[11px] font-medium transition-colors ${
                    form.loadMode === "always"
                      ? "bg-agy-elevated text-zinc-100"
                      : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  Always
                </button>
              </div>
            </div>
          </div>

          {form.transport === "stdio" ? (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="space-y-1">
                  <label className="text-[11px] font-medium text-zinc-300">Command</label>
                  <input
                    value={form.command}
                    onChange={(e) => setForm({ ...form, command: e.target.value })}
                    placeholder="npx / uvx / node"
                    className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-200/45"
                  />
                </div>
                <div className="sm:col-span-2 space-y-1">
                  <label className="text-[11px] font-medium text-zinc-300">Args</label>
                  <input
                    value={form.argsText}
                    onChange={(e) => setForm({ ...form, argsText: e.target.value })}
                    placeholder="-y @modelcontextprotocol/server-memory"
                    className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-200/45"
                  />
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-[11px] font-medium text-zinc-300">
                    Environment Variables (optional)
                  </label>
                  <button
                    type="button"
                    onClick={() =>
                      setForm({
                        ...form,
                        envEntries: [...form.envEntries, { key: "", value: "" }],
                      })
                    }
                    className="text-[11px] text-amber-200/90 hover:text-amber-100 flex items-center gap-1"
                  >
                    <Plus className="w-3 h-3" />
                    <span>Add env</span>
                  </button>
                </div>

                {form.envEntries.map((entry, idx) => (
                  <div key={idx} className="flex items-center gap-2">
                    <input
                      value={entry.key}
                      onChange={(e) => {
                        const next = [...form.envEntries];
                        next[idx] = { ...entry, key: e.target.value };
                        setForm({ ...form, envEntries: next });
                      }}
                      placeholder="API_KEY"
                      className="w-40 bg-agy-surface border border-white/[0.09] rounded-lg px-2 py-1 text-[11px] font-mono text-zinc-100 focus:outline-none focus:border-amber-200/45"
                    />
                    <input
                      type={entry.masked ? "password" : "text"}
                      value={entry.value === "__KEEP__" ? "" : entry.value}
                      placeholder={entry.masked ? "Giữ nguyên secret đã lưu (gõ mới để đổi)" : "value"}
                      onChange={(e) => {
                        const next = [...form.envEntries];
                        next[idx] = { ...entry, value: e.target.value, masked: false };
                        setForm({ ...form, envEntries: next });
                      }}
                      className="flex-1 bg-agy-surface border border-white/[0.09] rounded-lg px-2 py-1 text-[11px] font-mono text-zinc-100 focus:outline-none focus:border-amber-200/45"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setForm({
                          ...form,
                          envEntries: form.envEntries.filter((_, i) => i !== idx),
                        })
                      }
                      className="p-1 rounded-md text-zinc-500 hover:text-rose-300"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2 space-y-1">
                <label className="text-[11px] font-medium text-zinc-300">Streamable HTTP URL</label>
                <input
                  value={form.url}
                  onChange={(e) => setForm({ ...form, url: e.target.value })}
                  placeholder="https://example.com/mcp"
                  className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-200/45"
                />
              </div>
              <div className="space-y-1">
                <label className="text-[11px] font-medium text-zinc-300">
                  Bearer Token Env Var
                </label>
                <input
                  value={form.bearerTokenEnvVar}
                  onChange={(e) => setForm({ ...form, bearerTokenEnvVar: e.target.value })}
                  placeholder="NOTION_TOKEN"
                  className="w-full bg-agy-surface border border-white/[0.09] rounded-lg px-2.5 py-1.5 text-xs font-mono text-zinc-100 focus:outline-none focus:border-amber-200/45"
                />
              </div>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setForm(null)}
              className="px-3 py-1.5 rounded-lg bg-agy-surface border border-white/[0.08] text-xs text-zinc-300 hover:bg-agy-elevated"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSaveForm()}
              className="px-3 py-1.5 rounded-lg bg-amber-400 hover:bg-amber-300 disabled:opacity-40 text-xs font-semibold text-zinc-950 flex items-center gap-1.5"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? "Saving..." : "Save MCP Server"}</span>
            </button>
          </div>
        </div>
      )}

      {/* Configured Servers List */}
      {mcpServers.length === 0 && !form ? (
        <div className="p-6 rounded-xl border border-dashed border-white/[0.1] text-center space-y-1.5">
          <Plug className="w-5 h-5 text-zinc-500 mx-auto" />
          <p className="text-xs text-zinc-300 font-medium">Chưa có MCP server nào</p>
          <p className="text-[11px] text-zinc-500">
            Bấm <strong className="text-zinc-300">Add MCP</strong> để gắn thêm server stdio (npx/uvx/node) hoặc HTTP/URL.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {mcpServers.map((srv) => {
            const busy = busyName === srv.name;
            const testing = testingName === srv.name;
            const toolsOpen = Boolean(expandedTools[srv.name]);
            const endpointSummary =
              srv.transport === "stdio"
                ? [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ")
                : srv.url ?? "";

            return (
              <div
                key={srv.name}
                className={`p-3 rounded-xl border transition-colors space-y-2.5 ${
                  srv.enabled
                    ? "bg-agy-surface/75 border-white/[0.08]"
                    : "bg-agy-surface/35 border-white/[0.05] opacity-65"
                }`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2.5">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {srv.transport === "stdio" ? (
                        <Terminal className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                      ) : (
                        <Plug className="w-3.5 h-3.5 text-zinc-400 shrink-0" />
                      )}
                      <span className="text-xs font-semibold text-zinc-100">{srv.name}</span>
                      <code className="text-[11px] font-mono px-1.5 py-px rounded bg-white/[0.05] border border-amber-200/[0.14] text-amber-100/85">
                        /mcp:{srv.name}
                      </code>
                      <span className="text-[10px] font-mono text-zinc-500 uppercase">
                        {srv.transport}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-zinc-500 truncate" title={endpointSummary}>
                      {endpointSummary}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <div className="inline-flex items-center p-0.5 rounded-lg bg-agy-sidebar border border-white/[0.07] text-[10.5px]">
                      <button
                        type="button"
                        disabled={busy || !srv.enabled}
                        onClick={() => void handleQuickPatch(srv, { loadMode: "on-demand" })}
                        title="Chỉ gắn vào turn khi gọi /mcp:..."
                        className={`px-2 py-0.5 rounded-md transition-colors disabled:opacity-40 ${
                          srv.loadMode === "on-demand"
                            ? "bg-agy-elevated text-amber-200 font-medium"
                            : "text-zinc-500 hover:text-zinc-300"
                        }`}
                      >
                        On-demand
                      </button>
                      <button
                        type="button"
                        disabled={busy || !srv.enabled}
                        onClick={() => void handleQuickPatch(srv, { loadMode: "always" })}
                        title="Nạp sẵn vào mọi turn"
                        className={`px-2 py-0.5 rounded-md transition-colors disabled:opacity-40 ${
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
                      disabled={testing || busy}
                      onClick={() => void handleTest(srv.name)}
                      title="Kiểm tra kết nối và lấy danh sách tools"
                      className="px-2 py-1 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] border border-white/[0.08] text-[11px] text-zinc-200 flex items-center gap-1 transition-colors disabled:opacity-40"
                    >
                      {testing ? (
                        <Loader2 className="w-3 h-3 animate-spin text-amber-300" />
                      ) : (
                        <Zap className="w-3 h-3 text-amber-300/90" />
                      )}
                      <span>Test</span>
                    </button>

                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => openEdit(srv)}
                      title="Edit MCP server"
                      className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>

                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleDelete(srv.name)}
                      title="Delete MCP server"
                      className="p-1.5 rounded-lg text-zinc-400 hover:text-rose-300 hover:bg-rose-500/15 transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>

                    <button
                      type="button"
                      role="switch"
                      aria-checked={srv.enabled}
                      disabled={busy}
                      onClick={() => void handleQuickPatch(srv, { enabled: !srv.enabled })}
                      className={`relative w-8 h-4.5 rounded-full transition-colors ml-0.5 ${
                        srv.enabled ? "bg-amber-400/85" : "bg-white/[0.12]"
                      }`}
                    >
                      <span
                        className={`block w-3.5 h-3.5 rounded-full bg-zinc-950 transition-transform ${
                          srv.enabled ? "translate-x-4" : "translate-x-0.5"
                        }`}
                      />
                    </button>
                  </div>
                </div>

                {/* Discovered Tools / Test Status Row */}
                {(srv.cachedTools.length > 0 || srv.lastTestError) && (
                  <div className="pt-1.5 border-t border-white/[0.06] space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      {srv.lastTestError ? (
                        <span className="flex items-center gap-1.5 text-rose-300 truncate">
                          <XCircle className="w-3.5 h-3.5 shrink-0" />
                          <span className="truncate" title={srv.lastTestError}>
                            {srv.lastTestError}
                          </span>
                        </span>
                      ) : (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedTools((prev) => ({ ...prev, [srv.name]: !toolsOpen }))
                          }
                          className="inline-flex items-center gap-1.5 text-zinc-300 hover:text-zinc-100 transition-colors"
                        >
                          {toolsOpen ? (
                            <ChevronDown className="w-3.5 h-3.5 text-zinc-500" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5 text-zinc-500" />
                          )}
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400/85" />
                          <span>{srv.cachedTools.length} tools đã khám phá</span>
                        </button>
                      )}
                    </div>

                    {toolsOpen && srv.cachedTools.length > 0 && (
                      <div className="max-h-40 overflow-y-auto rounded-lg bg-agy-code/80 border border-white/[0.06] divide-y divide-white/[0.04]">
                        {srv.cachedTools.map((t) => (
                          <div
                            key={t.name}
                            className="px-2.5 py-1.5 flex items-start gap-2 text-[11px]"
                          >
                            <Wrench className="w-3 h-3 text-zinc-500 mt-0.5 shrink-0" />
                            <div className="min-w-0 flex-1">
                              <div className="font-mono text-zinc-200 truncate">
                                /mcp:{srv.name}:{t.name}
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
          })}
        </div>
      )}
    </div>
  );
}
