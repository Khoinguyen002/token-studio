import type { FileNode, GitStatusEntry } from "@studio/protocol";
import {
  ChevronDown,
  ChevronRight,
  FileCode2,
  FilePlus,
  Folder,
  FolderOpen,
  HardDrive,
  RefreshCw,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "./ui/Button";

interface FileExplorerProps {
  tree: FileNode[];
  activePath: string | null;
  gitEntries: GitStatusEntry[];
  onOpenFile: (relPath: string) => void;
  onRefresh: () => void;
  onCreateFile: (relPath: string) => Promise<void>;
}

function statusBadgeColor(status: string): string {
  if (status.includes("?")) return "text-emerald-400";
  if (status.includes("A")) return "text-emerald-400";
  if (status.includes("D")) return "text-rose-400";
  return "text-amber-400";
}

export function FileExplorer({
  tree,
  activePath,
  gitEntries,
  onOpenFile,
  onRefresh,
  onCreateFile,
}: FileExplorerProps) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(["packages", "apps", "src"]));
  const [creating, setCreating] = useState(false);
  const [newPath, setNewPath] = useState("");

  const gitMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of gitEntries) m.set(e.path, e.status);
    return m;
  }, [gitEntries]);

  const toggleDir = (dirPath: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  };

  const submitNewFile = async () => {
    const trimmed = newPath.trim();
    if (!trimmed) {
      setCreating(false);
      return;
    }
    await onCreateFile(trimmed);
    setNewPath("");
    setCreating(false);
  };

  const renderNodes = (nodes: FileNode[], depth = 0) =>
    nodes.map((node) => {
      const isDir = node.type === "directory";
      const isDrive = depth === 0 && isDir && /^[A-Za-z]:$/.test(node.path);
      const isOpen = expanded.has(node.path);
      const isActive = activePath === node.path;
      const gitStatus = gitMap.get(node.path);

      return (
        <div key={node.path}>
          <Button
            variant="bare"
            size="auto"
            fullWidth
            align="between"
            aria-expanded={isDir ? isOpen : undefined}
            onClick={() => (isDir ? toggleDir(node.path) : onOpenFile(node.path))}
            style={{ paddingLeft: `${depth * 12 + 8}px` }}
            className={`pr-2 min-h-10 sm:min-h-0 py-2 sm:py-1 text-left text-xs ${
              isActive
                ? "bg-white/[0.085] text-zinc-50"
                : "text-zinc-400 hover:bg-white/[0.045] hover:text-zinc-100"
            }`}
          >
            <span className="flex items-center gap-1.5 min-w-0 truncate">
              {isDir ? (
                <>
                  {isOpen ? (
                    <ChevronDown className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                  ) : (
                    <ChevronRight className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                  )}
                  {isDrive ? (
                    <HardDrive className="w-3.5 h-3.5 text-coastal-300 shrink-0" />
                  ) : isOpen ? (
                    <FolderOpen className="w-3.5 h-3.5 text-amber-400/80 shrink-0" />
                  ) : (
                    <Folder className="w-3.5 h-3.5 text-amber-400/70 shrink-0" />
                  )}
                </>
              ) : (
                <>
                  <span className="w-3.5 shrink-0" />
                  <FileCode2 className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                </>
              )}
              <span className="truncate font-mono text-[12px]">{node.name}</span>
            </span>

            {gitStatus && (
              <span className={`text-[10px] font-mono font-semibold ml-2 ${statusBadgeColor(gitStatus)}`}>
                {gitStatus}
              </span>
            )}
          </Button>

          {isDir && isOpen && node.children && node.children.length > 0 && (
            <div>{renderNodes(node.children, depth + 1)}</div>
          )}
        </div>
      );
    });

  return (
    <aside className="h-full flex flex-col bg-agy-sidebar border-r border-white/[0.06] select-none">
      <div className="h-11 sm:h-9 px-3 border-b border-white/[0.06] flex items-center justify-between shrink-0">
        <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
          Explorer
        </span>
        <div className="flex items-center gap-0.5">
          <Button
            size="icon-sm"
            onClick={() => setCreating((v) => !v)}
            title="New File"
          >
            <FilePlus className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
          </Button>
          <Button size="icon-sm" onClick={onRefresh} title="Refresh Tree">
            <RefreshCw className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
          </Button>
        </div>
      </div>

      {creating && (
        <div className="p-2 border-b border-white/[0.06] bg-agy-surface/60">
          <input
            autoFocus
            value={newPath}
            onChange={(e) => setNewPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitNewFile();
              if (e.key === "Escape") setCreating(false);
            }}
            placeholder="src/example.ts"
            className="w-full bg-agy-canvas border border-amber-400/50 rounded-md px-2 py-1.5 sm:py-1 text-base sm:text-xs font-mono text-zinc-100 focus:outline-none"
          />
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-1.5">
        {tree.length === 0 ? (
          <div className="text-xs text-zinc-500 px-2 py-4 text-center">
            Workspace empty
          </div>
        ) : (
          renderNodes(tree)
        )}
      </div>
    </aside>
  );
}
