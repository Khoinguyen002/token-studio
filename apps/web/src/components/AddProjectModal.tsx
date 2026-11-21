import type { BrowseDirResponse } from "@studio/protocol";
import { ArrowUp, Folder, FolderPlus, GitBranch, Home, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { ModalShell } from "./ModalShell";
import type { NotifyFn } from "./ToastViewport";

interface AddProjectModalProps {
  open: boolean;
  onClose: () => void;
  onConfirm: (path: string, name?: string) => Promise<void>;
  onToast: NotifyFn;
}

export function AddProjectModal({ open, onClose, onConfirm, onToast }: AddProjectModalProps) {
  const [browse, setBrowse] = useState<BrowseDirResponse | null>(null);
  const [selectedPath, setSelectedPath] = useState("");
  const [customName, setCustomName] = useState("");
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const loadDir = useCallback(
    async (targetPath?: string) => {
      setLoading(true);
      try {
        const res = await api.browseDir(targetPath);
        setBrowse(res);
        if (targetPath) {
          setSelectedPath(res.currentPath);
        }
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Failed to browse directory", "error");
      } finally {
        setLoading(false);
      }
    },
    [onToast],
  );

  useEffect(() => {
    if (!open) return;
    setSelectedPath("");
    setCustomName("");
    void loadDir();
  }, [open, loadDir]);

  const handleSubmit = async () => {
    const target = selectedPath.trim();
    if (!target) {
      onToast("Hãy chọn một thư mục hoặc nhập đường dẫn tuyệt đối.", "warning");
      return;
    }
    setSubmitting(true);
    try {
      await onConfirm(target, customName.trim() || undefined);
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to add project", "error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="Add Project Workspace"
      panelClassName="w-full max-w-lg bg-agy-canvas border border-white/[0.09] rounded-xl sm:rounded-2xl shadow-[0_24px_64px_rgba(0,0,0,0.55)] overflow-hidden flex flex-col max-h-[92dvh] sm:max-h-[82vh]"
    >
      <div className="px-4 sm:px-5 py-3.5 border-b border-white/[0.06] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
          <FolderPlus className="w-4 h-4 text-amber-400" />
          <span>Add Project Workspace</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close add project modal"
          className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-4 sm:p-5 space-y-3.5 overflow-y-auto flex-1">
        <div className="space-y-1">
          <label className="text-xs font-medium text-zinc-300">Project Directory Path</label>
          <input
            value={selectedPath}
            onChange={(e) => setSelectedPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleSubmit();
            }}
            placeholder="/Users/admin/Documents/my-project"
            className="w-full bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2 text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/50 transition-colors"
          />
        </div>

        <div className="space-y-1">
          <label className="text-xs font-medium text-zinc-300">
            Display Name <span className="text-zinc-500 font-normal">(optional)</span>
          </label>
          <input
            value={customName}
            onChange={(e) => setCustomName(e.target.value)}
            placeholder="Mặc định lấy theo tên thư mục"
            className="w-full bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/50 transition-colors"
          />
        </div>

        {/* Local Folder Browser */}
        <div className="border border-white/[0.08] rounded-xl overflow-hidden bg-agy-sidebar/70">
          <div className="px-2.5 py-2 border-b border-white/[0.06] flex items-center justify-between gap-2 bg-agy-surface/70">
            <div className="flex items-center gap-1 min-w-0">
              <button
                type="button"
                onClick={() => void loadDir()}
                title="Home"
                className="p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06]"
              >
                <Home className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                disabled={!browse?.parentPath}
                onClick={() => browse?.parentPath && void loadDir(browse.parentPath)}
                title="Parent folder"
                className="p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] disabled:opacity-30"
              >
                <ArrowUp className="w-3.5 h-3.5" />
              </button>
              <span className="text-[11px] font-mono text-zinc-400 truncate">
                {browse?.currentPath ?? "..."}
              </span>
            </div>
            {browse && browse.currentPath !== browse.homePath && (
              <button
                type="button"
                onClick={() => setSelectedPath(browse.currentPath)}
                className="text-[11px] px-2.5 py-0.5 rounded-md bg-amber-500/15 text-amber-200 border border-amber-400/25 hover:bg-amber-500/25 shrink-0 transition-colors"
              >
                Use Current
              </button>
            )}
          </div>

          <div className="max-h-56 overflow-y-auto divide-y divide-white/[0.05]">
            {loading ? (
              <div className="px-3 py-6 text-center text-xs text-zinc-500">Loading folders...</div>
            ) : browse?.entries.length === 0 ? (
              <div className="px-3 py-6 text-center text-xs text-zinc-500">
                No subdirectories
              </div>
            ) : (
              browse?.entries.map((entry) => {
                const isSelected = selectedPath === entry.path;
                return (
                  <div
                    key={entry.path}
                    onClick={() => setSelectedPath(entry.path)}
                    onDoubleClick={() => void loadDir(entry.path)}
                    className={`px-3 py-2 flex items-center justify-between gap-2 text-xs cursor-pointer transition-colors ${
                      isSelected
                        ? "bg-amber-500/15 text-zinc-50"
                        : "text-zinc-300 hover:bg-white/[0.04]"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <Folder className="w-3.5 h-3.5 text-amber-400/80 shrink-0" />
                      <span className="truncate font-mono">{entry.name}</span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {entry.isGitRepo && (
                        <span className="inline-flex items-center gap-0.5 text-[10px] px-1.5 py-0.5 rounded-md bg-emerald-500/12 text-emerald-300 border border-emerald-400/20">
                          <GitBranch className="w-2.5 h-2.5" />
                          git
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void loadDir(entry.path);
                        }}
                        className="text-[10.5px] px-2 py-0.5 rounded-md bg-agy-elevated hover:bg-white/[0.12] text-zinc-300"
                      >
                        Open
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
          {browse?.truncated && (
            <div className="px-3 py-1.5 bg-agy-surface/70 border-t border-white/[0.06] text-[10.5px] text-zinc-500">
              Showing first 200 folders. Type full path above if not listed.
            </div>
          )}
        </div>
      </div>

      <div className="px-5 py-3.5 border-t border-white/[0.06] flex items-center justify-end gap-2 shrink-0 bg-agy-sidebar/50">
        <button
          type="button"
          onClick={onClose}
          className="px-3.5 py-1.5 rounded-xl bg-agy-surface border border-white/[0.08] text-xs text-zinc-300 hover:bg-agy-elevated transition-colors"
        >
          Cancel
        </button>
        <button
          type="button"
          disabled={submitting || !selectedPath.trim()}
          onClick={() => void handleSubmit()}
          className="px-3.5 py-1.5 rounded-xl bg-amber-400 hover:bg-amber-300 disabled:opacity-40 text-xs font-semibold text-zinc-950 flex items-center gap-1.5 transition-colors"
        >
          <FolderPlus className="w-3.5 h-3.5" />
          <span>{submitting ? "Adding..." : "Add Project"}</span>
        </button>
      </div>
    </ModalShell>
  );
}
