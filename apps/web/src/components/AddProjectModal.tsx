import {
  ArrowUp,
  ChevronDown,
  ChevronRight,
  FileText,
  Folder,
  FolderPlus,
  HardDrive,
  Home,
  Loader2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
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
  const displayNameId = useId();
  const [treeCache, setTreeCache] = useState<Record<string, NodeFolderEntry[]>>({});
  const treeCacheRef = useRef<Record<string, NodeFolderEntry[]>>({});
  treeCacheRef.current = treeCache;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [treeLoading, setTreeLoading] = useState<Record<string, boolean>>({});
  const [currentPath, setCurrentPath] = useState("");
  const [rightEntries, setRightEntries] = useState<NodeFolderEntry[]>([]);
  const [loadingRight, setLoadingRight] = useState(false);
  const [customName, setCustomName] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const fetchDirs = useCallback(
    async (rel: string): Promise<NodeFolderEntry[]> => {
      const res = await api.nodeList(nodeId, rel);
      return res.entries
        .filter((e) => e.type === "directory")
        .map((e) => ({ name: e.name, path: e.path, type: "directory" as const }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
    [nodeId],
  );

  /** Load right pane + populate left tree for res.path and expand its ancestors. */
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
        const currentDirs = entries
          .filter((e) => e.type === "directory")
          .map((e) => ({ name: e.name, path: e.path, type: "directory" as const }));

        setCurrentPath(res.path);
        setRightEntries(entries);
        setTreeCache((prev) => {
          const next = { ...prev, [res.path]: currentDirs };
          treeCacheRef.current = next;
          return next;
        });

        // Reveal ancestor chain in the left tree: root -> ... -> parent of res.path.
        const chain: string[] = [""];
        if (res.path) {
          const parts = res.path.split("/");
          for (let i = 1; i <= parts.length; i++) chain.push(parts.slice(0, i).join("/"));
        }
        const missing = chain
          .slice(0, -1)
          .filter((p) => p !== res.path && treeCacheRef.current[p] === undefined);
        if (missing.length > 0) {
          const loaded = await Promise.all(
            missing.map(async (p) => [p, await fetchDirs(p)] as const),
          );
          setTreeCache((prev) => {
            const next = { ...prev };
            for (const [p, dirs] of loaded) next[p] = dirs;
            treeCacheRef.current = next;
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
    [nodeId, fetchDirs, onToast],
  );

  const toggleExpand = useCallback(
    async (path: string) => {
      if (expanded[path]) {
        setExpanded((prev) => ({ ...prev, [path]: false }));
        return;
      }
      if (treeCacheRef.current[path] === undefined) {
        setTreeLoading((prev) => ({ ...prev, [path]: true }));
        try {
          const dirs = await fetchDirs(path);
          setTreeCache((prev) => {
            const next = { ...prev, [path]: dirs };
            treeCacheRef.current = next;
            return next;
          });
        } catch (err) {
          onToast(err instanceof Error ? err.message : "Failed to load folders", "error");
          return;
        } finally {
          setTreeLoading((prev) => ({ ...prev, [path]: false }));
        }
      }
      setExpanded((prev) => ({ ...prev, [path]: true }));
    },
    [expanded, fetchDirs, onToast],
  );

  useEffect(() => {
    if (!open) return;
    treeCacheRef.current = {};
    setTreeCache({});
    setExpanded({});
    setCurrentPath("");
    setCustomName("");
    setRightEntries([]);
    void openDir("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, nodeId]);

  const handleSubmit = async () => {
    setSubmitting(true);
    try {
      await onConfirm(currentPath.trim(), customName.trim() || undefined);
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
        >
          <button
            type="button"
            aria-label={expanded[entry.path] ? `Collapse ${entry.name}` : `Expand ${entry.name}`}
            aria-expanded={!!expanded[entry.path]}
            onClick={() => void toggleExpand(entry.path)}
            className="shrink-0 w-5 h-5 flex items-center justify-center text-zinc-500 hover:text-zinc-200"
          >
            {treeLoading[entry.path] ? (
              <Loader2 aria-hidden="true" className="w-3 h-3 animate-spin" />
            ) : expanded[entry.path] ? (
              <ChevronDown aria-hidden="true" className="w-3 h-3" />
            ) : (
              <ChevronRight aria-hidden="true" className="w-3 h-3" />
            )}
          </button>
          <button
            type="button"
            onClick={() => void openDir(entry.path)}
            className="flex flex-1 items-center gap-1 min-w-0 text-left truncate"
          >
            {/^[A-Za-z]:$/.test(entry.path) ? (
              <HardDrive aria-hidden="true" className="w-3.5 h-3.5 text-coastal-300 shrink-0" />
            ) : (
              <Folder aria-hidden="true" className="w-3.5 h-3.5 text-amber-400/80 shrink-0" />
            )}
            <span className="truncate text-xs font-mono">{entry.name}</span>
          </button>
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
      panelClassName="sm:max-w-3xl bg-agy-canvas border border-white/[0.09] shadow-[0_24px_64px_rgba(0,0,0,0.55)] overflow-hidden flex flex-col sm:max-h-[82vh]"
    >
      <div className="px-4 sm:px-5 py-3 border-b border-white/[0.06] flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
          <FolderPlus aria-hidden="true" className="w-4 h-4 text-amber-400" />
          <span>Add Project Workspace</span>
        </div>
        <Button size="icon-md" onClick={onClose} aria-label="Close add project modal">
          <X aria-hidden="true" className="w-5 h-5 sm:w-4 sm:h-4" />
        </Button>
      </div>

      <div className="p-4 sm:p-5 space-y-3 overflow-y-auto overscroll-contain flex-1">
        <div className="space-y-1">
          <label htmlFor={displayNameId} className="text-xs font-medium text-zinc-300">
            Display Name <span className="text-zinc-500 font-normal">(optional)</span>
          </label>
          <input
            id={displayNameId}
            spellCheck={false}
            autoComplete="off"
            value={customName}
            onChange={(e) => setCustomName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void handleSubmit();
            }}
            placeholder="Mặc định lấy theo tên thư mục"
            className="w-full bg-agy-surface border border-white/[0.09] rounded-xl px-3 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:ring-2 focus:ring-agy-accent/40 focus:border-amber-400/50 transition-colors"
          />
        </div>

        {/* Two-pane remote node explorer */}
        <div className="border border-white/[0.08] rounded-xl overflow-hidden bg-agy-sidebar/70 flex flex-col">
          <div className="px-2.5 py-1.5 border-b border-white/[0.06] flex items-center gap-1 bg-agy-surface/70 shrink-0">
            <Button size="icon-sm" onClick={() => void openDir("")} aria-label="Node root" title="Node root" className="shrink-0">
              <Home aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
            </Button>
            <Button
              size="icon-sm"
              disabled={parent == null}
              onClick={() => parent != null && void openDir(parent)}
              aria-label="Parent folder" title="Parent folder"
              className="shrink-0"
            >
              <ArrowUp aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
            </Button>
            <span className="text-[11.5px] font-mono text-zinc-300 truncate pl-1">
              {currentPath || "/"}
            </span>
          </div>

          <div className="flex h-72 sm:h-80 min-h-0">
            {/* Left: folder tree */}
            <div className="w-2/5 min-w-0 border-r border-white/[0.06] overflow-y-auto overscroll-contain py-1">
              {treeCache[""] === undefined ? (
                <div className="px-3 py-6 text-center text-xs text-zinc-500">Loading…</div>
              ) : (treeCache[""]?.length ?? 0) === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-zinc-500">No folders</div>
              ) : (
                renderTree("", 0)
              )}
            </div>
            {/* Right: children of current folder */}
            <div className="flex-1 min-w-0 overflow-y-auto overscroll-contain divide-y divide-white/[0.05]">
              {loadingRight ? (
                <div className="px-3 py-6 text-center text-xs text-zinc-500">Loading…</div>
              ) : rightEntries.length === 0 ? (
                <div className="px-3 py-6 text-center text-xs text-zinc-500">Empty folder</div>
              ) : (
                rightEntries.map((entry) => {
                  const rowClass = "w-full min-h-10 sm:min-h-0 px-3 py-2 sm:py-1.5 flex items-center gap-2 text-left text-xs";
                  if (entry.type === "directory") {
                    return (
                      <button
                        key={entry.path}
                        type="button"
                        title={entry.path}
                        onClick={() => void openDir(entry.path)}
                        className={`${rowClass} text-zinc-300 hover:bg-white/[0.04] transition-colors`}
                      >
                        {/^[A-Za-z]:$/.test(entry.path) ? (
                          <HardDrive aria-hidden="true" className="w-3.5 h-3.5 text-coastal-300 shrink-0" />
                        ) : (
                          <Folder aria-hidden="true" className="w-3.5 h-3.5 text-amber-400/80 shrink-0" />
                        )}
                        <span className="truncate font-mono">{entry.name}</span>
                      </button>
                    );
                  }
                  return (
                    <div key={entry.path} title={`${entry.path} (file)`} className={`${rowClass} text-zinc-500`}>
                      <FileText aria-hidden="true" className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate font-mono">{entry.name}</span>
                      <span className="ml-auto shrink-0 text-[10px] tabular-nums">{formatSize(entry.size)}</span>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </div>

      <div className="px-4 sm:px-5 py-3 border-t border-white/[0.06] flex items-center justify-between gap-3 shrink-0 bg-agy-sidebar/50">
        <span className="text-[11px] font-mono text-zinc-400 truncate min-w-0">
          {currentPath || "/ (node root)"}
        </span>
        <div className="flex items-center gap-2 shrink-0">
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
            <FolderPlus aria-hidden="true" className="w-3.5 h-3.5" />
            <span>{submitting ? "Adding…" : "Add Project"}</span>
          </Button>
        </div>
      </div>
    </ModalShell>
  );
}
