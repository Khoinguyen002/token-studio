import type { RemoteDirEntry, RemoteNodeConnectInfo, RemoteNodeSummary } from "@studio/protocol";
import {
  Cable,
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  FilePlus,
  Folder,
  FolderPlus,
  Laptop,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  Unplug,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../lib/api";
import { cn } from "../lib/cn";
import { CodeWorkspace, type OpenTab } from "./CodeWorkspace";
import { ModalShell } from "./ModalShell";
import { Button } from "./ui/Button";
import type { NotifyFn } from "./ToastViewport";

interface NodesModalProps {
  open: boolean;
  onClose: () => void;
  onToast: NotifyFn;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatMtime(ms: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function ConnectPanel({ nodeId, onToast }: { nodeId: string; onToast: NotifyFn }) {
  // The connect command (and its token) only exists after the user presses
  // Copy: the server issues a one-time token with a 5-minute TTL at that moment.
  const [connect, setConnect] = useState<RemoteNodeConnectInfo | null>(null);
  const [copied, setCopied] = useState<"bash" | "win" | null>(null);
  const [issuing, setIssuing] = useState<"bash" | "win" | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!connect) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [connect]);

  const doCopy = async (kind: "bash" | "win") => {
    if (issuing) return;
    setIssuing(kind);
    try {
      const res = await api.issueNodeConnectToken(nodeId);
      setConnect(res.connect);
      setNow(Date.now());
      const text = kind === "bash" ? res.connect.bashCommand : res.connect.windowsCommand;
      if (await copyText(text)) {
        setCopied(kind);
        window.setTimeout(() => setCopied((v) => (v === kind ? null : v)), 1500);
        onToast("Đã copy lệnh connect + cài service — token dùng 1 lần, hết hạn sau 5 phút.", "success");
      } else {
        onToast("Không copy được vào clipboard — lệnh đã hiện bên dưới, tự copy tay.", "warning");
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to issue connect token", "error");
    } finally {
      setIssuing(null);
    }
  };

  const remainingMs = connect ? connect.expiresAt - now : 0;
  const expired = connect !== null && remainingMs <= 0;
  const mm = Math.floor(Math.max(0, remainingMs) / 60_000);
  const ss = Math.floor((Math.max(0, remainingMs) % 60_000) / 1000);

  const block = (kind: "bash" | "win", label: string, command: string | null) => (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">{label}</span>
        <Button
          variant="subtle"
          size="sm"
          className="gap-1"
          disabled={issuing !== null}
          onClick={() => void doCopy(kind)}
        >
          {copied === kind ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
          <span>{issuing === kind ? "Issuing…" : copied === kind ? "Copied" : "Copy"}</span>
        </Button>
      </div>
      <code className="block w-full overflow-x-auto whitespace-nowrap rounded-lg border border-white/[0.08] bg-agy-canvas px-3 py-2 text-[11.5px] font-mono text-emerald-200/90 select-all">
        {command ?? "Bấm Copy để sinh lệnh — token chỉ được tạo lúc copy."}
      </code>
    </div>
  );

  return (
    <div className="space-y-3 border-b border-white/[0.06] bg-agy-surface/50 px-3 py-3">
      <div className="flex items-start justify-between gap-2">
        <p className="text-[12px] text-zinc-400 leading-relaxed">
          Mở terminal trên máy cần connect, chạy <span className="text-zinc-200 font-medium">đúng 1 lệnh</span> dưới đây:
          connect + cài service nền tự khởi động theo OS — <span className="text-zinc-200 font-medium">đóng terminal không chết</span>.
          Root mặc định là thư mục chạy lệnh; muốn chia sẻ thư mục khác: thêm{" "}
          <code className="text-amber-200/90">--root DIR</code> (bash) hoặc đặt{" "}
          <code className="text-amber-200/90">$env:K_ROOT='DIR'</code> (Windows).
        </p>
        {connect && (
          <span
            className={cn(
              "shrink-0 px-2 py-0.5 rounded-md border text-[10.5px] font-mono",
              expired
                ? "bg-rose-500/10 border-rose-400/25 text-rose-300"
                : "bg-emerald-500/10 border-emerald-400/25 text-emerald-300",
            )}
          >
            {expired ? "token hết hạn" : `token còn ${mm}:${String(ss).padStart(2, "0")}`}
          </span>
        )}
      </div>
      {block("bash", "Linux / macOS", connect?.bashCommand ?? null)}
      {block("win", "Windows (cmd hoặc PowerShell)", connect?.windowsCommand ?? null)}
      <p className="text-[11px] text-zinc-500 leading-relaxed">
        Token dùng <span className="text-zinc-300">1 lần</span>, hết hạn sau{" "}
        <span className="text-zinc-300">5 phút</span>, chỉ sinh khi bấm Copy — copy lại là token mới, token cũ thành vô hiệu. Chạy lệnh mới tự động ghi đè credential cũ trên máy đó và thu hồi credential trước của node này.
        {expired ? " Token cũ đã hết hạn: bấm Copy để tạo token mới." : ""}
      </p>
      <p className="text-[11px] text-zinc-500 leading-relaxed">
        Muốn chạy foreground (không service): bỏ{" "}
        <code className="text-zinc-300">--install-service</code> /{" "}
        <code className="text-zinc-300">$env:K_INSTALL_SERVICE='1'</code> khỏi lệnh. Đã cài service thì đừng chạy connect tay song song.
      </p>
      <p className="text-[11px] text-zinc-500 leading-relaxed">
        Script báo redirect 302? Vào Cloudflare Zero Trust → Access → Applications, thêm app self-hosted cho path{" "}
        <code className="text-zinc-300">tunnel</code> của domain này với policy <span className="text-zinc-300">Bypass (Everyone)</span>.
        Tunnel được bảo vệ bằng token riêng của node.
      </p>
    </div>
  );
}

export function NodesModal({ open, onClose, onToast }: NodesModalProps) {
  const [nodes, setNodes] = useState<RemoteNodeSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [creatingNode, setCreatingNode] = useState(false);
  const [showConnect, setShowConnect] = useState(false);

  const [cwd, setCwd] = useState("");
  const [entries, setEntries] = useState<RemoteDirEntry[]>([]);
  const [loadingDir, setLoadingDir] = useState(false);
  const [dirError, setDirError] = useState<string | null>(null);

  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);

  const [creating, setCreating] = useState<"file" | "directory" | null>(null);
  const [newEntryName, setNewEntryName] = useState("");

  const [execOpen, setExecOpen] = useState(false);
  const [execInput, setExecInput] = useState("");
  const [execBusy, setExecBusy] = useState(false);
  const [execResult, setExecResult] = useState<{ exitCode: number; output: string } | null>(null);

  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const cwdRef = useRef("");
  cwdRef.current = cwd;

  const selectedNode = nodes.find((n) => n.id === selectedId) ?? null;

  const refreshNodes = useCallback(async () => {
    try {
      const res = await api.listNodes();
      setNodes(res.nodes);
    } catch {
      // silent: periodic refresh
    }
  }, []);

  const loadDir = useCallback(
    async (nodeId: string, path: string) => {
      setLoadingDir(true);
      setDirError(null);
      try {
        const res = await api.nodeList(nodeId, path);
        if (selectedIdRef.current !== nodeId) return;
        setEntries(res.entries);
        setCwd(path);
      } catch (err) {
        if (selectedIdRef.current !== nodeId) return;
        setEntries([]);
        setDirError(err instanceof Error ? err.message : String(err));
      } finally {
        if (selectedIdRef.current === nodeId) setLoadingDir(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!open) return;
    void refreshNodes();
    const timer = window.setInterval(() => void refreshNodes(), 5000);
    return () => window.clearInterval(timer);
  }, [open, refreshNodes]);

  const selectNode = useCallback(
    (id: string | null) => {
      setSelectedId(id);
      setShowConnect(false);
      setEntries([]);
      setDirError(null);
      setCwd("");
      setTabs([]);
      setActivePath(null);
      setExecResult(null);
      if (!id) return;
      void loadDir(id, "");
    },
    [loadDir],
  );

  const addNode = async () => {
    const name = newName.trim();
    if (!name || creatingNode) return;
    setCreatingNode(true);
    try {
      const res = await api.createNode(name);
      setNewName("");
      await refreshNodes();
      selectNode(res.node.id);
      setShowConnect(true);
      onToast(`Đã tạo node "${name}". Bấm Copy để lấy lệnh connect (token 1 lần, 5 phút).`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to create node", "error");
    } finally {
      setCreatingNode(false);
    }
  };

  const removeNode = async (node: RemoteNodeSummary) => {
    if (!window.confirm(`Xoá node "${node.name}"? Toàn bộ project và chat của node này sẽ bị xoá; máy đang connect mất quyền truy cập.`)) return;
    try {
      await api.deleteNode(node.id);
      if (selectedIdRef.current === node.id) selectNode(null);
      await refreshNodes();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to delete node", "error");
    }
  };

  const revokeNode = async (node: RemoteNodeSummary) => {
    if (!window.confirm(`Thu hồi credential của node "${node.name}"? Máy đang connect sẽ bị ngắt ngay (project và chat vẫn giữ nguyên). Bấm Copy để cấp lệnh connect mới.`)) return;
    try {
      await api.revokeNodeToken(node.id);
      await refreshNodes();
      onToast(`Đã thu hồi credential của node "${node.name}".`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to revoke credential", "error");
    }
  };

  const openFile = async (path: string) => {
    if (!selectedId) return;
    const existing = tabs.find((t) => t.path === path);
    if (existing) {
      setActivePath(path);
      return;
    }
    try {
      const file = await api.nodeRead(selectedId, path);
      setTabs((prev) => [
        ...prev,
        {
          path,
          language: file.language,
          content: file.content,
          savedContent: file.content,
          hash: file.hash,
        },
      ]);
      setActivePath(path);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to read file", "error");
    }
  };

  const saveTab = async (path: string) => {
    if (!selectedId) return;
    const tab = tabs.find((t) => t.path === path);
    if (!tab) return;
    try {
      const res = await api.nodeWrite(selectedId, path, tab.content);
      setTabs((prev) =>
        prev.map((t) =>
          t.path === path ? { ...t, savedContent: t.content, hash: res.hash } : t,
        ),
      );
      onToast(`Đã lưu ${path} lên node.`, "success");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to save file", "error");
    }
  };

  const reloadTab = async (path: string) => {
    if (!selectedId) return;
    try {
      const file = await api.nodeRead(selectedId, path);
      setTabs((prev) =>
        prev.map((t) =>
          t.path === path
            ? { ...t, content: file.content, savedContent: file.content, hash: file.hash, language: file.language }
            : t,
        ),
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to reload file", "error");
    }
  };

  const submitNewEntry = async () => {
    const name = newEntryName.trim();
    const kind = creating;
    setCreating(null);
    setNewEntryName("");
    if (!name || !kind || !selectedId) return;
    if (name.includes("/") || name.includes("\\") || name === ".." || name === ".") {
      onToast("Tên không hợp lệ", "error");
      return;
    }
    const path = cwd ? `${cwd}/${name}` : name;
    try {
      if (kind === "directory") {
        await api.nodeMkdir(selectedId, path);
        await loadDir(selectedId, cwdRef.current);
      } else {
        await api.nodeWrite(selectedId, path, "");
        await loadDir(selectedId, cwdRef.current);
        await openFile(path);
      }
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to create path", "error");
    }
  };

  const removeEntry = async (entry: RemoteDirEntry) => {
    if (!selectedId) return;
    const label = entry.type === "directory" ? "thư mục (đệ quy)" : "file";
    if (!window.confirm(`Xoá ${label} "${entry.path}" trên máy remote?`)) return;
    try {
      await api.nodeDelete(selectedId, entry.path);
      setTabs((prev) => prev.filter((t) => t.path !== entry.path && !t.path.startsWith(`${entry.path}/`)));
      setActivePath((prev) =>
        prev && (prev === entry.path || prev.startsWith(`${entry.path}/`)) ? null : prev,
      );
      await loadDir(selectedId, cwdRef.current);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to delete", "error");
    }
  };

  const runExec = async () => {
    const command = execInput.trim();
    if (!command || !selectedId || execBusy) return;
    setExecBusy(true);
    setExecResult(null);
    try {
      const res = await api.nodeExec(selectedId, command, cwd || undefined);
      setExecResult(res);
      await loadDir(selectedId, cwdRef.current);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Exec failed", "error");
    } finally {
      setExecBusy(false);
    }
  };

  const crumbs = cwd ? cwd.split("/") : [];

  return (
    <ModalShell
      open={open}
      onClose={onClose}
      ariaLabel="K Studio Remote Nodes"
      panelClassName="w-[min(1240px,96vw)] h-[min(780px,92dvh)] sm:h-[min(780px,88vh)] bg-agy-canvas border border-white/[0.09] rounded-xl sm:rounded-2xl shadow-[0_24px_64px_rgba(0,0,0,0.55)] flex flex-col overflow-hidden"
    >
      <div className="h-12 px-4 flex items-center justify-between border-b border-white/[0.06] shrink-0">
        <div className="flex items-center gap-2">
          <Laptop className="w-4 h-4 text-zinc-400" />
          <span className="text-sm font-semibold text-zinc-100">Remote Nodes</span>
          <span className="text-[11px] text-zinc-500 hidden sm:inline">
            connect máy local bằng 1 lệnh — đọc/ghi file như SSH
          </span>
        </div>
        <Button size="icon-sm" onClick={onClose} aria-label="Close">
          <X className="w-4 h-4" />
        </Button>
      </div>

      <div className="flex-1 min-h-0 flex flex-col md:flex-row">
        {/* Node list */}
        <div className="md:w-60 shrink-0 border-b md:border-b-0 md:border-r border-white/[0.06] flex flex-col max-h-44 md:max-h-none">
          <div className="p-2 flex items-center gap-1.5 border-b border-white/[0.06]">
            <input
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void addNode();
              }}
              placeholder="Tên node mới…"
              className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-agy-canvas border border-white/[0.09] text-xs text-zinc-100 placeholder:text-zinc-600 outline-none focus:border-agy-accent/50"
            />
            <Button size="icon-sm" variant="secondary" onClick={() => void addNode()} disabled={creatingNode || !newName.trim()} title="Add node">
              <Plus className="w-4 h-4" />
            </Button>
          </div>
          <div className="flex-1 overflow-y-auto p-1.5 space-y-0.5">
            {nodes.length === 0 && (
              <p className="px-2 py-3 text-[11.5px] text-zinc-500 leading-relaxed">
                Chưa có node nào. Đặt tên rồi bấm + để tạo, sau đó chạy lệnh connect trên máy cần chia sẻ.
              </p>
            )}
            {nodes.map((node) => (
              <div
                key={node.id}
                className={cn(
                  "group rounded-lg px-2 py-1.5 cursor-pointer border transition-colors",
                  node.id === selectedId
                    ? "bg-white/[0.07] border-white/[0.1]"
                    : "border-transparent hover:bg-white/[0.04]",
                )}
                onClick={() => selectNode(node.id)}
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <span
                    title={node.online ? "Online" : "Offline"}
                    className={cn(
                      "w-1.5 h-1.5 rounded-full shrink-0",
                      node.online ? "bg-emerald-400" : "bg-zinc-600",
                    )}
                  />
                  <span className="text-xs font-medium text-zinc-100 truncate flex-1">{node.name}</span>
                  <Button
                    size="icon-xs"
                    className="opacity-60 group-hover:opacity-100"
                    title="Connect command"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (selectedIdRef.current !== node.id) selectNode(node.id);
                      setShowConnect((v) => (selectedIdRef.current === node.id ? !v : true));
                    }}
                  >
                    <Cable className="w-3.5 h-3.5" />
                  </Button>
                  <Button
                    size="icon-xs"
                    className="opacity-60 group-hover:opacity-100 hover:text-amber-300"
                    title="Revoke credential"
                    onClick={(e) => {
                      e.stopPropagation();
                      void revokeNode(node);
                    }}
                  >
                    <Unplug className="w-3.5 h-3.5" />
                  </Button>
                  <Button
                    size="icon-xs"
                    className="opacity-60 group-hover:opacity-100 hover:text-rose-300"
                    title="Delete node"
                    onClick={(e) => {
                      e.stopPropagation();
                      void removeNode(node);
                    }}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </Button>
                </div>
                <div className="pl-3 text-[10.5px] text-zinc-500 truncate">
                  {node.hostname || "chưa connect"}
                  {node.platform ? ` · ${node.platform}` : ""}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Right pane */}
        <div className="flex-1 min-w-0 min-h-0 flex flex-col">
          {!selectedNode ? (
            <div className="flex-1 flex items-center justify-center p-6 text-center">
              <p className="text-xs text-zinc-500 max-w-sm leading-relaxed">
                Chọn một node để duyệt file, hoặc tạo node mới. Mỗi node connect bằng một lệnh duy nhất chạy trên máy đó.
              </p>
            </div>
          ) : (
            <>
              {(showConnect || !selectedNode.online) && (
                <ConnectPanel key={selectedNode.id} nodeId={selectedNode.id} onToast={onToast} />
              )}

              {/* Browser toolbar */}
              <div className="h-10 px-2.5 flex items-center gap-1 border-b border-white/[0.06] shrink-0">
                <div className="flex items-center gap-0.5 min-w-0 flex-1 overflow-x-auto scrollbar-none text-[11.5px] font-mono">
                  <Button variant="bare" size="auto" className="px-1 py-0.5 text-zinc-300 hover:text-zinc-100" onClick={() => void loadDir(selectedNode.id, "")}>
                    {selectedNode.name}
                  </Button>
                  {crumbs.map((seg, i) => {
                    const target = crumbs.slice(0, i + 1).join("/");
                    return (
                      <span key={target} className="flex items-center gap-0.5 shrink-0">
                        <ChevronRight className="w-3 h-3 text-zinc-600" />
                        <Button variant="bare" size="auto" className="px-1 py-0.5 text-zinc-300 hover:text-zinc-100" onClick={() => void loadDir(selectedNode.id, target)}>
                          {seg}
                        </Button>
                      </span>
                    );
                  })}
                </div>
                {!selectedNode.online && (
                  <span className="text-[10.5px] text-amber-300/90 shrink-0 px-1.5 py-0.5 rounded-md bg-amber-500/10 border border-amber-400/20">
                    offline
                  </span>
                )}
                <Button size="icon-sm" title="Refresh" onClick={() => void loadDir(selectedNode.id, cwd)}>
                  <RefreshCw className={cn("w-4 h-4", loadingDir && "animate-spin")} />
                </Button>
                <Button size="icon-sm" title="New file" onClick={() => setCreating("file")}>
                  <FilePlus className="w-4 h-4" />
                </Button>
                <Button size="icon-sm" title="New folder" onClick={() => setCreating("directory")}>
                  <FolderPlus className="w-4 h-4" />
                </Button>
                <Button
                  size="icon-sm"
                  title="Run command on node"
                  className={cn(execOpen && "bg-white/[0.08]")}
                  onClick={() => setExecOpen((v) => !v)}
                >
                  <Terminal className="w-4 h-4" />
                </Button>
              </div>

              {creating && (
                <div className="px-2.5 py-2 border-b border-white/[0.06] bg-agy-surface/60 flex items-center gap-2">
                  <span className="text-[11px] text-zinc-500 shrink-0">
                    {creating === "file" ? "File mới:" : "Thư mục mới:"}
                  </span>
                  <input
                    autoFocus
                    value={newEntryName}
                    onChange={(e) => setNewEntryName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void submitNewEntry();
                      if (e.key === "Escape") setCreating(null);
                    }}
                    placeholder={cwd ? `${cwd}/…` : "tên…"}
                    className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-agy-canvas border border-white/[0.09] text-xs font-mono text-zinc-100 outline-none focus:border-agy-accent/50"
                  />
                  <Button size="sm" variant="secondary" onClick={() => void submitNewEntry()}>
                    Create
                  </Button>
                </div>
              )}

              {/* Entries */}
              <div className={cn("overflow-y-auto min-h-0", tabs.length > 0 ? "h-[38%] shrink-0" : "flex-1")}>
                {dirError ? (
                  <p className="px-3 py-4 text-xs text-rose-300">{dirError}</p>
                ) : entries.length === 0 && !loadingDir ? (
                  <p className="px-3 py-4 text-xs text-zinc-500">Thư mục trống.</p>
                ) : (
                  entries.map((entry) => (
                    <div
                      key={entry.path}
                      className="group flex items-center gap-2 px-2.5 py-1.5 hover:bg-white/[0.04] cursor-pointer border-b border-white/[0.03]"
                      onClick={() =>
                        entry.type === "directory"
                          ? void loadDir(selectedNode.id, entry.path)
                          : void openFile(entry.path)
                      }
                    >
                      {entry.type === "directory" ? (
                        <Folder className="w-3.5 h-3.5 text-amber-400/70 shrink-0" />
                      ) : (
                        <FileCode2 className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                      )}
                      <span className="flex-1 min-w-0 truncate text-xs font-mono text-zinc-200">{entry.name}</span>
                      <span className="text-[10px] text-zinc-600 font-mono shrink-0 hidden sm:inline">
                        {entry.type === "file" ? formatSize(entry.size) : ""}
                      </span>
                      <span className="text-[10px] text-zinc-600 font-mono shrink-0 hidden md:inline">
                        {formatMtime(entry.mtimeMs)}
                      </span>
                      <Button
                        size="icon-xs"
                        className="opacity-0 group-hover:opacity-100 hover:text-rose-300 shrink-0"
                        title="Delete on remote"
                        onClick={(e) => {
                          e.stopPropagation();
                          void removeEntry(entry);
                        }}
                      >
                        <Trash2 className="w-3 h-3" />
                      </Button>
                    </div>
                  ))
                )}
              </div>

              {/* Exec bar */}
              {execOpen && (
                <div className="border-t border-white/[0.06] bg-agy-surface/50 px-2.5 py-2 space-y-1.5 shrink-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[11px] font-mono text-emerald-300/80 shrink-0">
                      {selectedNode.platform === "Windows" ? ">" : "$"}
                    </span>
                    <input
                      value={execInput}
                      onChange={(e) => setExecInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void runExec();
                      }}
                      placeholder={`chạy lệnh trong ${cwd || "root"} của node…`}
                      className="flex-1 min-w-0 h-8 px-2.5 rounded-lg bg-agy-canvas border border-white/[0.09] text-xs font-mono text-zinc-100 outline-none focus:border-agy-accent/50"
                    />
                    <Button size="sm" variant="secondary" disabled={execBusy || !execInput.trim()} onClick={() => void runExec()}>
                      {execBusy ? "Running…" : "Run"}
                    </Button>
                  </div>
                  {execResult && (
                    <pre className="max-h-36 overflow-auto rounded-lg border border-white/[0.08] bg-agy-canvas px-2.5 py-2 text-[11px] font-mono text-zinc-300 whitespace-pre-wrap">
                      {execResult.output || "(no output)"}
                      {"\n"}[exit {execResult.exitCode}]
                    </pre>
                  )}
                </div>
              )}

              {/* Editor */}
              {tabs.length > 0 && (
                <div className="flex-1 min-h-0 border-t border-white/[0.06]">
                  <CodeWorkspace
                    workDir={`node:${selectedNode.name}`}
                    tabs={tabs}
                    activePath={activePath}
                    onSelectTab={setActivePath}
                    onCloseTab={(path) => {
                      setTabs((prev) => prev.filter((t) => t.path !== path));
                      setActivePath((prev) => (prev === path ? null : prev));
                    }}
                    onChangeContent={(path, content) =>
                      setTabs((prev) => prev.map((t) => (t.path === path ? { ...t, content } : t)))
                    }
                    onSaveTab={saveTab}
                    onReloadTab={reloadTab}
                  />
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </ModalShell>
  );
}
