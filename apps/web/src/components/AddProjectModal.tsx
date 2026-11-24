import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  FolderPlus,
  Home,
  Loader2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api } from "../lib/api";
import { ModalShell } from "./ModalShell";
import type { NotifyFn } from "./ToastViewport";
import { Button } from "./ui/Button";

interface NodeFolderEntry {
  name: string;
  path: string;
  type: "file" | "directory";
  size?: number;
}

interface AddProjectModalProps {
  open: boolean;
  /** Remote node whose filesystem is browsed relative to its root. */
  nodeId: string;
  onClose: () => void;
  onConfirm: (path: string, name?: string) => Promise<void>;
  onToast: NotifyFn;
}

function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parentOf(rel: string): string | null {
  if (!rel) return null;
  const idx = rel.lastIndexOf("/");
  return idx <= 0 ? "" : rel.slice(0, idx);
}

/**
 * Two-pane explorer (Windows Explorer style): left = lazy folder tree,
 * right = children of the selected folder. Paths are relative to node root.
 */
export function AddProjectModal({ open, nodeId, onClose, onConfirm, onToast }: AddProjectModalProps) {
  const [treeCache, setTreeCache] = useState<Record<string, NodeFolderEntry[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [treeLoading, setTreeLoading] = useState<Record<string, boolean>>({});
  const [currentPath, setCurrentPath] = useState("");
  const [rightEntries, setRightEntries] = useState<NodeFolderEntry[]>([]);
  const [loadingRight, setLoadingRight] = useState(false);
  const [selectedPath, setSelectedPath] = useState("");
  const [customName, setCustomName] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const fetchDirs = useCallback(
    async (rel: string): Promise<NodeFolderEntry[]> => {
      const res = await api.nodeList(nodeId, rel);
      return res.entries
        .filter((e) => e.type === "directory")
        .map((e) => ({ name: e.name, path: e.path, type: "directory" as const }));
    },
    [nodeId],
  );

  /** Load right pane + make sure the left tree reveals (expands ancestors of) rel. */
  const openDir = useCallback(
    async (rel: string) => {
      setLoadingRight(true);
      try {
        const res = await api.nodeList(nodeId, rel);
        const entries = res.entries.map((e) => ({
          name: e.name,
          path: e.path,
          type: e.type,
          size: e.size,
        }));
        entries.sort((a, b) =>
          a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1,
        );
        setCurrentPath(res.path);
        setRightEntries(entries);

        // Reveal chain in the left tree: root -> ... -> parent of res.path.
        const chain: string[] = [""];
        if (res.path) {
          const parts = res.path.split("/");
          for (let i = 1; i <= parts.length; i++) chain.push(parts.slice(0, i).join("/"));
        }
        const missing = chain.slice(0, -1).filter((p) => treeCache[p] === undefined);
        if (missing.length > 0) {
          const loaded = await Promise.all(
            missing.map(async (p) => [p, await fetchDirs(p)] as const),
          );
          setTreeCache((prev) => {
            const next = { ...prev };
            for (const [p, dirs] of loaded) next[p] = dirs;
            return next;
          });
        }
        setExpanded((prev) => {
          const next = { ...prev };
          for (const p of chain.slice(0, -1)) next[p] = true;
          return next;
        });
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Failed to browse node directory", "error");
      } finally {
        setLoadingRight(false);
      }
    },
    [nodeId, fetchDirs, treeCache, onToast],
  );

  const toggleExpand = useCallback(
    async (path: string) => {
      if (expanded[path]) {
        setExpanded((prev) => ({ ...prev, [path]: false }));
        return;
      }
      if (treeCache[path] === undefined) {
        setTreeLoading((prev) => ({ ...prev, [path]: true }));
        try {
          const dirs = await fetchDirs(path);
          setTreeCache((prev) => ({ ...prev, [path]: dirs }));
        } catch (err) {
          onToast(err instanceof Error ? err.message : "Failed to load folders", "error");
          return;
        } finally {
          setTreeLoading((prev) => ({ ...prev, [path]: false }));
        }
      }
      setExpanded((prev) => ({ ...prev, [path]: true }));
    },
    [expanded, treeCache, fetchDirs, onToast],
  );

  useEffect(() => {
    if (!open) return;
    setTreeCache({});
    setExpanded({});
    setSelectedPath("");
    setCustomName("");
    setRightEntries([]);
    void openDir("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, nodeId]);

  const handleSubmit = async () => {
    const target = selectedPath.trim();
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

  const renderTree = (parentPath: string, depth: number): ReactNode =>
    (treeCache[parentPath] ?? []).map((entry) => (
      <div key={entry.path}>
        <div
          className={`flex items-center gap-1 pr-1.5 py-1 md:py-0.5 min-h-9 md:min-h-0 cursor-pointer transition-colors ${
            currentPath === entry.path
              ? "bg-white/[0.08] text-zinc-50"
              : "text-zinc-300 hover:bg-white/[0.045]"
          }`}
          style={{ paddingLeft: `${6 + depth * 12}px` }}
          onClick={() => void openDir(entry.path)}
        >
          <button
            type="button"
            aria-label={expanded[entry.path] ? `Collapse ${entry.name}` : `Expand ${entry.name}`}
            onClick={(e) => {
              e.stopPropagation();
              void toggleExpand(entry.path);
            }}
            className="shrink-0 w-5 h-5 flex items-center justify-center text-zinc-500 hover:text-zinc-200"
          >
            {treeLoading[entry.path] ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : expanded[entry.path] ? (
              <ChevronDown className="w-3 h-3" />
            ) : (
              <ChevronRight className="w-3 h-3" />
            )}
          </button>
          <Folder className="w-3.5 h-3.5 text-amber-400/80 shrink-0" />
          <span className="truncate text-xs font-mono">{entry.name}</span>
        </div>
        {expanded[entry.path] && renderTree(entry.path, depth + 1)}
      </div>
    ));

  const parent = parentOf(currentPath);

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="Add Project Workspace"
      panelClassName="w-full max-w-3xl bg-agy-canvas border border-white/[0.09] rounded-xl sm:rounded-2xl shadow-[0_24px_64px_rgba(0,0,0,0.55)] overflow-hidden flex flex-col max-h-[92dvh] sm:max-h-[82vh]"
    >
      <div className="px-4 sm:px-5 py-3.5 border-b border-white/[0.06] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
          <FolderPlus className="w-4 h-4 text-amber-400" />
          <span>Add Project Workspace</span>
        </div>
        <Button size="icon-md" onClick={onClose} aria-label="Close add project modal">
          <X className="w-5 h-5 sm:w-4 sm:h-4" />
        </Button>
      </div>

      <div className="p-4 sm:p-5 space-y-3.5 overflow-y-auto flex-1">
        <div className="grid sm:grid-cols-2 gap-3.5">
          <div className="space-y-1">
            <label className="text-xs font-medium text-zinc-300">
              Project Directory (relative to node root — empty = root)
            </label>
            <input
              value={selectedPath}
              onChange={(e) => setSelectedPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleSubmit();
              }}
              placeholder="vd: apps/web — để trống = root node"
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
        </div>

        {/* Two-pane remote node explorer */}
        <div className="border border-white/[0.08] rounded-xl overflow-hidden bg-agy-sidebar/70 flex flex-col">
          <div className="px-2.5 py-2 border-b border-white/[0.06] flex items-center justify-between gap-2 bg-agy-surface/70 shrink-0">
            <div className="flex items-center gap-1 min-w-0">
              <Button size="icon-sm" onClick={() => void openDir("")} title="Node root" className="shrink-0">
                <Home className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              </Button>
              <Button
                size="icon-sm"
                disabled={parent == null}
                onClick={() => parent != null && void openDir(parent)}
                title="Parent folder"
                className="shrink-0"
              >
                <ArrowUp className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
              </Button>
              <span className="text-[11px] font-mono text-zinc-400 truncate">
                {currentPath || "/"}
              </span>
            </div>
            <Button
              variant="bare"
              size="sm"
              onClick={() => setSelectedPath(currentPath)}
              className="shrink-0 border border-amber-400/25 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25"
            >
              Use Current
            </Button>
          </div>

          <div className="flex h-64 sm:h-72 min-h-0">
            {/* Left: folder tree */}
            <div className="w-2/5 min-w-0 border-r border-white/[0.06] overflow-y-auto py-1">
              {treeCache[""] === undefined ? (
                <div className="px-3 py-6 text-center text-xs text-zinc-500">Loading tree...</div>
              ) : (
                renderTree("", 0)
              )}
            </div>
            {/* Right: children of current folder */}
            <div className="flex-1 min-w-0 overflow-y-auto divide-y divide-white/[0.05]">
              {loadingRight ? (
                <div className="px-3 py-6 text-center text-xs text-zinc-500">Loading...</div>
              ) : rightEntries.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-zinc-500">Empty folder</div>
              ) : (
                rightEntries.map((entry) => (
                  <div
                    key={entry.path}
                    onClick={() => entry.type === "directory" && void openDir(entry.path)}
                    onDoubleClick={() => {
                      if (entry.type === "directory") {
                        setSelectedPath(entry.path);
                        void openDir(entry.path);
                      }
                    }}
                    title={entry.type === "directory" ? entry.path : `${entry.path} (file)`}
                    className={`min-h-11 sm:min-h-0 px-3 py-2.5 sm:py-1.5 flex items-center justify-between gap-2 text-xs transition-colors ${
                      entry.type === "directory"
                        ? "cursor-pointer text-zinc-300 hover:bg-white/[0.04]"
                        : "cursor-default text-zinc-500"
                    }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {entry.type === "directory" ? (
                        <Folder className="w-3.5 h-3.5 text-amber-400/80 shrink-0" />
                      ) : (
                        <FileText className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                      )}
                      <span className="truncate font-mono">{entry.name}</span>
                    </div>
                    <span className="shrink-0 text-[10px] text-zinc-600 tabular-nums">
                      {entry.type === "file" ? formatSize(entry.size) : ""}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
          <div className="px-2.5 py-1.5 border-t border-white/[0.06] text-[10.5px] text-zinc-500 shrink-0">
            Click folder để browse · double-click hoặc “Use Current” để chọn làm project directory
          </div>
        </div>
      </div>

      <div className="px-4 sm:px-5 py-3.5 border-t border-white/[0.06] flex items-center justify-end gap-2 shrink-0 bg-agy-sidebar/50">
        <Button variant="secondary" size="md" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="primary"
          size="md"
          disabled={submitting}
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
