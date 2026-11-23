import type { BrowseDirEntry, BrowseDirResponse } from "@studio/protocol";
import { ArrowUp, Folder, FolderPlus, GitBranch, Home, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../lib/api";
import { ModalShell } from "./ModalShell";
import type { NotifyFn } from "./ToastViewport";
import { Button } from "./ui/Button";

interface AddProjectModalProps {
  open: boolean;
  /** null/undefined = browse the VPS disk; otherwise browse this node's root. */
  nodeId?: string | null;
  onClose: () => void;
  onConfirm: (path: string, name?: string) => Promise<void>;
  onToast: NotifyFn;
}

export function AddProjectModal({ open, nodeId, onClose, onConfirm, onToast }: AddProjectModalProps) {
  const [browse, setBrowse] = useState<BrowseDirResponse | null>(null);
  const [selectedPath, setSelectedPath] = useState("");
  const [customName, setCustomName] = useState("");
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const loadDir = useCallback(
    async (targetPath?: string) => {
      setLoading(true);
      try {
        if (nodeId) {
          // Node mode: paths are relative to the node root; "" = root itself.
          const rel = targetPath ?? "";
          const res = await api.nodeList(nodeId, rel);
          const dirs: BrowseDirEntry[] = res.entries
            .filter((e) => e.type === "directory")
            .map((e) => ({ name: e.name, path: e.path, isGitRepo: false }));
          setBrowse({
            currentPath: res.path,
            parentPath: rel ? rel.split("/").slice(0, -1).join("/") : null,
            homePath: "",
            entries: dirs,
            truncated: false,
          });
          setSelectedPath(res.path);
        } else {
          const res = await api.browseDir(targetPath);
          setBrowse(res);
          if (targetPath) {
            setSelectedPath(res.currentPath);
          }
        }
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Failed to browse directory", "error");
      } finally {
        setLoading(false);
      }
    },
    [onToast, nodeId],
  );

  useEffect(() => {
    if (!open) return;
    setSelectedPath("");
    setCustomName("");
    void loadDir();
  }, [open, loadDir]);

  const handleSubmit = async () => {
    const target = selectedPath.trim();
    if (!target && !nodeId) {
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
        <Button
          size="icon-md"
          onClick={onClose}
          aria-label="Close add project modal"
        >
          <X className="w-5 h-5 sm:w-4 sm:h-4" />
        </Button>
      </div>

      <div className="p-4 sm:p-5 space-y-3.5 overflow-y-auto flex-1">
        <div className="space-y-1">
          <label className="text-xs font-medium text-zinc-300">
            {nodeId ? "Project Directory (relative to node root — empty = root)" : "Project Directory Path"}
          </label>
          <input
            value={selectedPath}
            onChange={(e) => setSelectedPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleSubmit();
            }}
            placeholder={nodeId ? "vd: apps/web — để trống = root node" : "/Users/admin/Documents/my-project"}
            className="w-full bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2.5 sm:py-2 text-base sm:text-xs font-mono text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/50 transition-colors"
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
            className="w-full bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2.5 sm:py-2 text-base sm:text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/50 transition-colors"
          />
        </div>

        {/* Local Folder Browser */}
        <div className="border border-white/[0.08] rounded-xl overflow-hidden bg-agy-sidebar/70">
          <div className="px-2.5 py-2 border-b border-white/[0.06] flex items-center justify-between gap-2 bg-agy-surface/70">
            <div className="flex items-center gap-1 min-w-0">
              <Button
                size="icon-sm"
                onClick={() => void loadDir()}
                title="Home"
                className="shrink-0"
              >
                <Home className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              </Button>
              <Button
                size="icon-sm"
                disabled={browse?.parentPath == null}
                onClick={() => browse?.parentPath != null && void loadDir(browse.parentPath)}
                title="Parent folder"
                className="shrink-0"
              >
                <ArrowUp className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              </Button>
              <span className="text-[11px] font-mono text-zinc-400 truncate">
                {browse?.currentPath ?? "..."}
              </span>
            </div>
            {browse && browse.currentPath !== browse.homePath && (
              <Button
                variant="bare"
                size="sm"
                onClick={() => setSelectedPath(browse.currentPath)}
                className="shrink-0 border border-amber-400/25 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25"
              >
                Use Current
              </Button>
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
                    className={`min-h-11 sm:min-h-0 px-3 py-2.5 sm:py-2 flex items-center justify-between gap-2 text-xs cursor-pointer transition-colors ${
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
                      <Button
                        size="sm"
                        variant="subtle"
                        onClick={(e) => {
                          e.stopPropagation();
                          void loadDir(entry.path);
                        }}
                      >
                        Open
                      </Button>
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

      <div className="px-4 sm:px-5 py-3.5 border-t border-white/[0.06] flex items-center justify-end gap-2 shrink-0 bg-agy-sidebar/50">
        <Button variant="secondary" size="md" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="primary"
          size="md"
          disabled={submitting || !selectedPath.trim()}
          onClick={() => void handleSubmit()}
          className="gap-1.5 font-semibold"
        >
          <FolderPlus className="w-3.5 h-3.5" />
          <span>{submitting ? "Adding..." : "Add Project"}</span>
        </Button>
      </div>
    </ModalShell>
  );
}
