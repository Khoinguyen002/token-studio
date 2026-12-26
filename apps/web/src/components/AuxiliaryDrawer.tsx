import type {
  AttachedContext,
  FileNode,
  GitStatusEntry,
  StudioEvent,
  SubagentSummary,
} from "@studio/protocol";
import {
  Bot,
  ExternalLink,
  FileCode2,
  FolderTree,
  GitBranch,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { Suspense, useCallback, useEffect, useId, useRef, useState } from "react";
import { api, getClientToken } from "../lib/api";
import { lazyWithRetry } from "../lib/lazyWithRetry";
import { workspacePreviewKindFromName } from "../lib/media";
import { ImagePreviewModal, type ImagePreviewState } from "./chat/ImagePreviewModal";
import { handleTabListKeyDown } from "./ui/InlineConfirm";
import { TabRail } from "./ui/TabRail";
import type { OpenTab } from "./CodeWorkspace";
import { FileExplorer } from "./FileExplorer";
import type { NotifyFn } from "./ToastViewport";
import { cn } from "../lib/cn";
import { Button, TOOLBAR_BTN } from "./ui/Button";

const CodeWorkspace = lazyWithRetry(() =>
  import("./CodeWorkspace").then((m) => ({ default: m.CodeWorkspace })),
);
const TerminalDrawer = lazyWithRetry(() =>
  import("./TerminalDrawer").then((m) => ({ default: m.TerminalDrawer })),
);
const GitGraphView = lazyWithRetry(() =>
  import("./GitGraph").then((m) => ({ default: m.GitGraph })),
);
const SubagentsDrawer = lazyWithRetry(() =>
  import("./SubagentsDrawer").then((m) => ({ default: m.SubagentsDrawer })),
);

function DrawerPaneFallback({ label }: { label: string }) {
  return (
    <div role="status" className="h-full w-full flex items-center justify-center bg-agy-canvas text-xs text-zinc-500">
      <span className="agy-shimmer-text font-medium">{label}</span>
    </div>
  );
}

export type DrawerTab = "editor" | "terminal" | "git" | "subagents";

interface AuxiliaryDrawerProps {
  sessionId: string;
  workDir: string;
  nodeId?: string | null;
  width?: number;
  visible?: boolean;
  fullScreen?: boolean;
  title?: string;
  initialTab?: DrawerTab;
  /** Optional controlled active tab (used for per-conversation drawer state in App). */
  activeTab?: DrawerTab;
  onTabChange?: (tab: DrawerTab) => void;
  /** Force a tab from outside (e.g. "Open terminal" in the chat header). */
  requestedTab?: { tab: DrawerTab; nonce: number } | null;
  requestedSubagentId?: { id: string; nonce: number } | null;
  onRequestedSubagentHandled?: (nonce: number) => void;
  subagents?: SubagentSummary[];
  subscribeRawEvents?: (fn: (ev: StudioEvent) => void) => () => void;
  wsReconnectNonce?: number;
  onRefreshSubagents?: () => void;
  onRespondPermission?: (
    sessionId: string,
    requestId: string,
    optionId: string,
    allow: boolean,
  ) => Promise<void> | void;
  onInspectTurn?: (turnId: string) => void;
  refreshNonce?: number;
  requestedFile: {
    path: string;
    nonce: number;
    sessionId: string;
    diff?: boolean;
    startLine?: number;
    endLine?: number;
  } | null;
  onRequestedFileHandled?: (nonce: number) => void;
  onAttachContext?: (ctx: AttachedContext) => void;
  onClose?: () => void;
  onToast: NotifyFn;
}

interface WorkDirTabCache {
  tabs: OpenTab[];
  activePath: string | null;
}

export function AuxiliaryDrawer({
  sessionId,
  workDir,
  nodeId = null,
  visible = true,
  fullScreen = false,
  title,
  initialTab = "editor",
  activeTab: controlledTab,
  onTabChange,
  requestedTab = null,
  requestedSubagentId = null,
  onRequestedSubagentHandled,
  subagents = [],
  subscribeRawEvents,
  wsReconnectNonce = 0,
  onRefreshSubagents,
  onRespondPermission,
  onInspectTurn,
  refreshNonce = 0,
  requestedFile,
  onRequestedFileHandled,
  onAttachContext,
  onClose,
  onToast,
}: AuxiliaryDrawerProps) {
  const [uncontrolledTab, setUncontrolledTab] = useState<DrawerTab>(initialTab);
  const panelId = useId();
  const activeTab = controlledTab ?? uncontrolledTab;
  const setActiveTab = useCallback(
    (nextTab: DrawerTab) => {
      if (onTabChange) {
        onTabChange(nextTab);
      } else {
        setUncontrolledTab(nextTab);
      }
    },
    [onTabChange],
  );
  const [terminalMounted, setTerminalMounted] = useState(activeTab === "terminal");
  const [gitMounted, setGitMounted] = useState(activeTab === "git");
  const [subagentsMounted, setSubagentsMounted] = useState(activeTab === "subagents");
  const [showTree, setShowTree] = useState(true);
  const [tree, setTree] = useState<FileNode[]>([]);
  const [gitBranch, setGitBranch] = useState<string | undefined>(undefined);
  const [gitEntries, setGitEntries] = useState<GitStatusEntry[]>([]);
  const [tabsByWorkDir, setTabsByWorkDir] = useState<Record<string, WorkDirTabCache>>({});
  const [drawerWidth, setDrawerWidth] = useState(540);
  const [mediaPreview, setMediaPreview] = useState<ImagePreviewState | null>(null);

  const [lastTabNonce, setLastTabNonce] = useState<number | null>(null);
  if (visible && requestedTab && requestedTab.nonce !== lastTabNonce) {
    setLastTabNonce(requestedTab.nonce);
    if (controlledTab === undefined) {
      setUncontrolledTab(requestedTab.tab);
    }
  }
  const [lastSubagentNonce, setLastSubagentNonce] = useState<number | null>(null);
  const [forcedSubagentId, setForcedSubagentId] = useState<string | null>(null);
  const [lastSessionId, setLastSessionId] = useState(sessionId);
  if (sessionId !== lastSessionId) {
    setLastSessionId(sessionId);
    setForcedSubagentId(null);
  }
  if (requestedSubagentId && requestedSubagentId.nonce !== lastSubagentNonce) {
    setLastSubagentNonce(requestedSubagentId.nonce);
    setForcedSubagentId(requestedSubagentId.id);
    if (controlledTab === undefined) {
      setUncontrolledTab("subagents");
    }
  }
  const onRequestedSubagentHandledRef = useRef(onRequestedSubagentHandled);
  onRequestedSubagentHandledRef.current = onRequestedSubagentHandled;
  useEffect(() => {
    if (!requestedSubagentId) return;
    if (requestedSubagentId.nonce !== lastSubagentNonce) return;
    onRequestedSubagentHandledRef.current?.(requestedSubagentId.nonce);
  }, [requestedSubagentId?.nonce, lastSubagentNonce]);
  if (activeTab === "terminal" && !terminalMounted) setTerminalMounted(true);
  if (activeTab === "git" && !gitMounted) setGitMounted(true);
  if (activeTab === "subagents" && !subagentsMounted) setSubagentsMounted(true);

  const runningSubagentCount = subagents.filter(
    (s) => s.status === "running" || s.status === "queued",
  ).length;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const sessionIdRef = useRef(sessionId);

  sessionIdRef.current = sessionId;

  const currentCache = tabsByWorkDir[workDir] ?? { tabs: [], activePath: null };
  const tabs = currentCache.tabs;
  const activePath = currentCache.activePath;
  const tabsRef = useRef<OpenTab[]>([]);
  tabsRef.current = tabs;

  const updateWorkDirCache = useCallback(
    (updater: (prev: WorkDirTabCache) => WorkDirTabCache) => {
      setTabsByWorkDir((prev) => {
        const curr = prev[workDir] ?? { tabs: [], activePath: null };
        return { ...prev, [workDir]: updater(curr) };
      });
    },
    [workDir],
  );

  // Measure drawer width for responsive DiffEditor inline vs side-by-side
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w) setDrawerWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const refreshWorkspace = useCallback(async () => {
    try {
      const [treeRes, gitRes] = await Promise.all([
        api.tree(sessionIdRef.current),
        api.gitStatus(sessionIdRef.current),
      ]);
      setTree(treeRes.tree);
      setGitBranch(gitRes.branch);
      setGitEntries(gitRes.entries);
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Failed to load workspace files", "error");
    }
  }, [onToast]);

  const refreshOpenTabs = useCallback(async () => {
    const open = tabsRef.current;
    if (open.length === 0) return;
    const targetSessionId = sessionIdRef.current;
    await Promise.all(
      open.map(async (tab) => {
        try {
          const fresh = await api.readFile(targetSessionId, tab.path);
          if (fresh.hash === tab.hash) return;
          updateWorkDirCache((latest) => ({
            ...latest,
            tabs: latest.tabs.map((t) => {
              if (t.path !== tab.path || t.hash === fresh.hash) return t;
              const isDirty = t.content !== t.savedContent;
              if (isDirty) {
                return { ...t, externalChanged: true };
              }
              return {
                ...t,
                content: fresh.content,
                savedContent: fresh.content,
                hash: fresh.hash,
                externalChanged: false,
              };
            }),
          }));
        } catch {
          // ignore files deleted or temporarily unavailable during refresh
        }
      }),
    );
  }, [updateWorkDirCache]);

  const pendingRefreshNonceRef = useRef(0);
  const lastAppliedRefreshNonceRef = useRef(0);

  // Refresh tree/git when workDir changes
  useEffect(() => {
    void refreshWorkspace();
  }, [workDir, refreshWorkspace]);

  // Refresh remote workspace when agent file/command tools finish (deferred until visible)
  useEffect(() => {
    if (refreshNonce && refreshNonce > pendingRefreshNonceRef.current) {
      pendingRefreshNonceRef.current = refreshNonce;
    }
    if (!visible) return;
    if (pendingRefreshNonceRef.current > lastAppliedRefreshNonceRef.current) {
      lastAppliedRefreshNonceRef.current = pendingRefreshNonceRef.current;
      void refreshWorkspace();
      void refreshOpenTabs();
    }
  }, [refreshNonce, visible, refreshWorkspace, refreshOpenTabs]);

  // Chat links and the file tree can hand us the same file as "apps/x.ts",
  // "./apps/x.ts" or "/home/.../apps/x.ts"; canonicalise to one relative path so
  // dedupe and the fs watcher always agree.
  const normalizeRelPath = useCallback(
    (raw: string) => {
      const root = workDir.replace(/\\/g, "/").replace(/\/+$/, "");
      let out = raw.trim().replace(/\\/g, "/");
      if (root && out.startsWith(root + "/")) out = out.slice(root.length + 1);
      return out.replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/{2,}/g, "/");
    },
    [workDir],
  );

  const handleOpenFile = useCallback(
    async (
      rawPath: string,
      opts?: boolean | { diff?: boolean; startLine?: number; endLine?: number; nonce?: number },
    ) => {
      const options = typeof opts === "boolean" ? { diff: opts } : (opts ?? {});
      const hasExplicitDiff = typeof opts === "boolean" || options.diff !== undefined;
      const withDiff = Boolean(options.diff);
      const revealTarget =
        options.startLine !== undefined
          ? {
              startLine: options.startLine,
              endLine: options.endLine,
              nonce: options.nonce ?? Date.now(),
            }
          : undefined;
      const relPath = normalizeRelPath(rawPath);
      setActiveTab("editor");
      if (window.innerWidth < 768) {
        setShowTree(false);
      }
      // Binary media & Office/PDF documents can't be rendered by Monaco — preview them inline
      // instead of failing with "Refusing to read binary file".
      const previewKind = workspacePreviewKindFromName(relPath);
      if (previewKind) {
        setMediaPreview({
          images: [
            {
              src: api.workspaceRawUrl(sessionIdRef.current, relPath),
              downloadSrc: api.workspaceRawUrl(sessionIdRef.current, relPath, { download: true }),
              name: relPath.split("/").pop() || relPath,
              kind: previewKind,
            },
          ],
          index: 0,
        });
        return;
      }
      const existing = tabs.find((t) => t.path === relPath);
      if (existing) {
        let diffOriginal = existing.diffOriginal;
        let freshFile: { content: string; hash: string } | null = null;
        if (existing.content === existing.savedContent) {
          try {
            const latest = await api.readFile(sessionIdRef.current, relPath);
            if (latest.hash !== existing.hash) {
              freshFile = { content: latest.content, hash: latest.hash };
            }
          } catch {
            // ignore background refresh error
          }
        }
        if (withDiff && (!existing.showDiff || freshFile || !diffOriginal)) {
          try {
            const diffRes = await api.gitDiff(sessionIdRef.current, relPath);
            diffOriginal = diffRes.original;
          } catch {
            // ignore diff load error
          }
        }
        updateWorkDirCache((c) => ({
          ...c,
          activePath: relPath,
          tabs: c.tabs.map((t) =>
            t.path === relPath
              ? {
                  ...t,
                  ...(freshFile
                    ? {
                        content: freshFile.content,
                        savedContent: freshFile.content,
                        hash: freshFile.hash,
                        externalChanged: false,
                      }
                    : {}),
                  ...(hasExplicitDiff ? { showDiff: withDiff, diffOriginal } : {}),
                  ...(revealTarget ? { revealTarget } : {}),
                }
              : t,
          ),
        }));
        return;
      }

      try {
        const file = await api.readFile(sessionIdRef.current, relPath);
        let diffOriginal: string | undefined;
        if (withDiff) {
          try {
            const diffRes = await api.gitDiff(sessionIdRef.current, relPath);
            diffOriginal = diffRes.original;
          } catch {
            // ignore
          }
        }
        updateWorkDirCache((c) => ({
          tabs: [
            ...c.tabs,
            {
              path: normalizeRelPath(file.path),
              language: file.language,
              content: file.content,
              savedContent: file.content,
              hash: file.hash,
              showDiff: withDiff,
              diffOriginal,
              revealTarget,
            },
          ],
          activePath: normalizeRelPath(file.path),
        }));
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Failed to open file", "error");
      }
    },
    [tabs, updateWorkDirCache, onToast, normalizeRelPath, setActiveTab],
  );

  // Open file requested by clicking a tool call in ChatCanvas. Each nonce is
  // handled exactly once: `handleOpenFile` changes identity whenever a tab is
  // added, which used to re-run this effect and keep reopening a stale path —
  // after switching projects that stale relative path resolved inside the NEW
  // workDir and produced an endless ENOENT toast loop.
  const handleOpenFileRef = useRef(handleOpenFile);
  handleOpenFileRef.current = handleOpenFile;
  const handledRequestRef = useRef(0);
  const onRequestedFileHandledRef = useRef(onRequestedFileHandled);
  onRequestedFileHandledRef.current = onRequestedFileHandled;
  useEffect(() => {
    if (!requestedFile) return;
    if (requestedFile.sessionId !== sessionIdRef.current) return;
    if (requestedFile.nonce === handledRequestRef.current) return;
    handledRequestRef.current = requestedFile.nonce;
    onRequestedFileHandledRef.current?.(requestedFile.nonce);
    void handleOpenFileRef.current(requestedFile.path, {
      diff: requestedFile.diff ?? false,
      startLine: requestedFile.startLine,
      endLine: requestedFile.endLine,
      nonce: requestedFile.nonce,
    });
  }, [requestedFile?.nonce, requestedFile?.sessionId, sessionId]);

  const handleSaveTab = useCallback(
    async (relPath: string, force = false) => {
      const tab = tabs.find((t) => t.path === relPath);
      if (!tab) return;
      try {
        const res = await api.saveFile(sessionIdRef.current, {
          path: tab.path,
          content: tab.content,
          expectedHash: tab.hash,
          force,
        });
        updateWorkDirCache((c) => ({
          ...c,
          tabs: c.tabs.map((t) =>
            t.path === relPath
              ? { ...t, savedContent: t.content, hash: res.hash, externalChanged: false }
              : t,
          ),
        }));
        void refreshWorkspace();
        onToast(`Đã lưu ${relPath}`, "success");
      } catch (err) {
        const typed = err as Error & { status?: number };
        if (typed.status === 409) {
          updateWorkDirCache((c) => ({
            ...c,
            tabs: c.tabs.map((t) => (t.path === relPath ? { ...t, externalChanged: true } : t)),
          }));
          onToast("Conflict: file changed on disk. Choose Reload Disk or Overwrite.", "warning");
        } else {
          onToast(typed.message, "error");
        }
      }
    },
    [tabs, updateWorkDirCache, refreshWorkspace, onToast],
  );

  const handleReloadTab = useCallback(
    async (relPath: string) => {
      try {
        const fresh = await api.readFile(sessionIdRef.current, relPath);
        updateWorkDirCache((c) => ({
          ...c,
          tabs: c.tabs.map((t) =>
            t.path === relPath
              ? {
                  ...t,
                  content: fresh.content,
                  savedContent: fresh.content,
                  hash: fresh.hash,
                  externalChanged: false,
                }
              : t,
          ),
        }));
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Failed to reload file");
      }
    },
    [updateWorkDirCache, onToast],
  );

  const handleToggleDiff = useCallback(
    async (relPath: string) => {
      const target = tabs.find((t) => t.path === relPath);
      if (!target) return;
      if (target.showDiff) {
        updateWorkDirCache((c) => ({
          ...c,
          tabs: c.tabs.map((t) => (t.path === relPath ? { ...t, showDiff: false } : t)),
        }));
        return;
      }
      try {
        const diffRes = await api.gitDiff(sessionIdRef.current, relPath);
        updateWorkDirCache((c) => ({
          ...c,
          tabs: c.tabs.map((t) =>
            t.path === relPath
              ? { ...t, showDiff: true, diffOriginal: diffRes.original }
              : t,
          ),
        }));
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Failed to load git diff");
      }
    },
    [tabs, updateWorkDirCache, onToast],
  );

  const handleCreateFile = useCallback(
    async (relPath: string) => {
      try {
        await api.createPath(sessionIdRef.current, { path: relPath, type: "file", content: "" });
        await refreshWorkspace();
        await handleOpenFile(relPath);
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Failed to create file");
      }
    },
    [refreshWorkspace, handleOpenFile, onToast],
  );

  const handleOpenInNewTab = () => {
    const params = new URLSearchParams();
    params.set("view", "workspace");
    params.set("sessionId", sessionId);
    if (activeTab !== "editor") params.set("tab", activeTab);
    if (activePath) params.set("file", activePath);
    const token = getClientToken();
    if (token) params.set("token", token);
    const url = `${window.location.origin}${window.location.pathname}?${params.toString()}`;
    window.open(url, "_blank");
  };

  return (
    <aside
      ref={containerRef}
      className="w-full shrink-0 h-full bg-agy-sidebar flex flex-col min-w-0"
    >
      {/* Auxiliary Tabs Header */}
      <div className="shrink-0 border-b border-white/[0.06] select-none bg-agy-sidebar pt-[env(safe-area-inset-top,0px)]">
        <div className="min-h-14 sm:min-h-0 sm:h-12 px-2.5 sm:px-3 py-1.5 sm:py-0 flex items-center justify-between gap-2">
          <div onKeyDown={handleTabListKeyDown} className="flex items-center gap-2.5 min-w-0">
            {fullScreen && (
              <div className="flex items-center gap-2 pr-2.5 mr-0.5 border-r border-white/[0.08] min-w-0">
                <img
                  src="/favicon-dark.svg?v=9020028"
                  alt=""
                  aria-hidden="true"
                  className="w-4 h-4 shrink-0 select-none object-contain"
                />
                <span className="text-xs font-medium text-zinc-200 truncate max-w-44 sm:max-w-60" title={workDir}>
                  {title || "Workspace"}
                </span>
                {gitBranch && (
                  <span className="hidden md:inline-flex items-center gap-1 text-[11px] font-mono text-zinc-500 shrink-0">
                    <GitBranch aria-hidden="true" className="w-3 h-3" />
                    {gitBranch}
                  </span>
                )}
              </div>
            )}
            <TabRail
              role="tablist"
              ariaLabel="Workspace panels"
              centerKey={activeTab}
              showEdgeFade={false}
              className="gap-0.5 p-0.5 rounded-full bg-black/25 border border-white/[0.05] min-w-0"
            >
            <Button
              variant="bare"
              size="auto"
              role="tab"
              aria-selected={activeTab === "editor"}
              id={`${panelId}-editor-tab`}
              aria-controls={`${panelId}-editor-panel`}
              tabIndex={activeTab === "editor" ? 0 : -1}
              onClick={() => setActiveTab("editor")}
              className={`min-h-9 sm:min-h-0 px-2.5 py-1.5 sm:py-1 shrink-0 text-xs gap-1.5 ${
                activeTab === "editor"
                  ? "text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.05]"
              }`}
            >
              <FileCode2 aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Editor</span>
            </Button>

            <Button
              variant="bare"
              size="auto"
              role="tab"
              aria-selected={activeTab === "terminal"}
              id={`${panelId}-terminal-tab`}
              aria-controls={`${panelId}-terminal-panel`}
              tabIndex={activeTab === "terminal" ? 0 : -1}
              onClick={() => setActiveTab("terminal")}
              className={`min-h-9 sm:min-h-0 px-2.5 py-1.5 sm:py-1 shrink-0 text-xs gap-1.5 ${
                activeTab === "terminal"
                  ? "text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.05]"
              }`}
            >
              <TerminalIcon aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Terminal</span>
            </Button>

            <Button
              variant="bare"
              size="auto"
              role="tab"
              aria-selected={activeTab === "subagents"}
              id={`${panelId}-subagents-tab`}
              aria-controls={`${panelId}-subagents-panel`}
              tabIndex={activeTab === "subagents" ? 0 : -1}
              onClick={() => setActiveTab("subagents")}
              className={`min-h-9 sm:min-h-0 px-2.5 py-1.5 sm:py-1 shrink-0 text-xs gap-1.5 ${
                activeTab === "subagents"
                  ? "text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.05]"
              }`}
            >
              <Bot aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Subagents</span>
              {subagents.length > 0 && (
                <span
                  className={cn(
                    "px-1.5 py-px rounded-full text-[10px] font-mono font-medium tabular-nums",
                    runningSubagentCount > 0
                      ? "bg-amber-400 text-zinc-950"
                      : "bg-zinc-700 text-zinc-100",
                  )}
                >
                  {runningSubagentCount > 0 ? runningSubagentCount : subagents.length}
                  <span className="sr-only">{runningSubagentCount > 0 ? " đang chạy" : " tổng cộng"}</span>
                </span>
              )}
            </Button>

            <Button
              variant="bare"
              size="auto"
              role="tab"
              aria-selected={activeTab === "git"}
              id={`${panelId}-git-tab`}
              aria-controls={`${panelId}-git-panel`}
              tabIndex={activeTab === "git" ? 0 : -1}
              onClick={() => setActiveTab("git")}
              className={`min-h-9 sm:min-h-0 px-2.5 py-1.5 sm:py-1 shrink-0 text-xs gap-1.5 ${
                activeTab === "git"
                  ? "text-zinc-100"
                  : "text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.05]"
              }`}
            >
              <GitBranch aria-hidden="true" className="w-3.5 h-3.5" />
              <span>Git</span>
              {gitEntries.length > 0 && (
                <span className="px-1.5 py-px rounded-full bg-amber-400 text-zinc-950 text-[10px] font-mono font-medium tabular-nums">
                  {gitEntries.length}<span className="sr-only"> thay đổi</span>
                </span>
              )}
            </Button>
          </TabRail>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {activeTab === "editor" && (
              <Button
                variant="bare"
                size="icon-md"
                onClick={() => setShowTree((v) => !v)}
                title="Toggle File Tree"
                aria-label="Toggle File Tree"
                aria-pressed={showTree}
                className={cn(
                  TOOLBAR_BTN,
                  "transition-colors",
                  showTree && "border-white/[0.12] bg-agy-elevated text-zinc-100",
                )}
              >
                <FolderTree aria-hidden="true" className="w-4.5 h-4.5 sm:w-3.5 sm:h-3.5" />
              </Button>
            )}
            {!fullScreen && (
              <Button
                size="icon-md"
                onClick={handleOpenInNewTab}
                title="Mở Workspace ở tab mới"
                aria-label="Open Workspace in new tab"
                className={TOOLBAR_BTN}
              >
                <ExternalLink aria-hidden="true" className="w-4.5 h-4.5 sm:w-3.5 sm:h-3.5" />
              </Button>
            )}
            {!fullScreen && onClose && (
              <Button
                size="icon-md"
                onClick={onClose}
                title="Close Workspace Drawer"
                aria-label="Close Workspace Drawer"
                className={TOOLBAR_BTN}
              >
                <X aria-hidden="true" className="w-4.5 h-4.5 sm:w-3.5 sm:h-3.5" />
              </Button>
            )}
          </div>
        </div>
      </div>

      {/* Body: Editor */}
      <div
        role="tabpanel"
        id={`${panelId}-editor-panel`}
        aria-labelledby={`${panelId}-editor-tab`}
        className={`flex-1 min-h-0 flex ${activeTab === "editor" ? "" : "hidden"}`}
      >
        {showTree && (
          <div
            className={cn(
              "w-full shrink-0 min-h-0 border-r border-white/[0.06]",
              fullScreen ? "md:w-60" : "md:w-48",
            )}
          >
            <FileExplorer
              tree={tree}
              activePath={activePath}
              gitEntries={gitEntries}
              onOpenFile={(p) => void handleOpenFile(p)}
              onRefresh={() => void refreshWorkspace()}
              onCreateFile={handleCreateFile}
            />
          </div>
        )}
        <div className={`flex-1 min-w-0 min-h-0 ${showTree ? "hidden md:block" : "block"}`}>
          <Suspense fallback={<DrawerPaneFallback label="Loading editor…" />}>
            <CodeWorkspace
              visible={visible && activeTab === "editor"}
              workDir={workDir}
              renderSideBySide={
                fullScreen ? drawerWidth >= 820 : drawerWidth >= 720 && !showTree
              }
              tabs={tabs}
              activePath={activePath}
              onSelectTab={(p) => updateWorkDirCache((c) => ({ ...c, activePath: p }))}
              onCloseTab={(p) =>
                updateWorkDirCache((c) => {
                  const next = c.tabs.filter((t) => t.path !== p);
                  const nextActive =
                    c.activePath === p ? (next[next.length - 1]?.path ?? null) : c.activePath;
                  return { tabs: next, activePath: nextActive };
                })
              }
              onChangeContent={(p, content) =>
                updateWorkDirCache((c) => ({
                  ...c,
                  tabs: c.tabs.map((t) => (t.path === p ? { ...t, content } : t)),
                }))
              }
              onSaveTab={handleSaveTab}
              onReloadTab={handleReloadTab}
              onToggleDiff={handleToggleDiff}
              onAttachContext={onAttachContext}
            />
          </Suspense>
        </div>
      </div>

      {/* Body: Terminal (mounts on first open, then stays mounted with hidden so PTY survives tab switching) */}
      <div
        role="tabpanel"
        id={`${panelId}-terminal-panel`}
        aria-labelledby={`${panelId}-terminal-tab`}
        className={`flex-1 min-h-0 ${activeTab === "terminal" ? "" : "hidden"}`}
      >
        {terminalMounted && (
          <Suspense fallback={<DrawerPaneFallback label="Loading terminal…" />}>
            <TerminalDrawer
              sessionId={sessionId}
              nodeId={nodeId}
              workspaceRoot={nodeId ? `node:${nodeId}:${workDir}` : workDir}
              title={nodeId ? "Remote Terminal" : "Terminal"}
              visible={visible && activeTab === "terminal"}
            />
          </Suspense>
        )}
      </div>

      {/* Body: Subagents (mounts on first open, then stays mounted cleanly across tab switches) */}
      <div
        role="tabpanel"
        id={`${panelId}-subagents-panel`}
        aria-labelledby={`${panelId}-subagents-tab`}
        className={`flex-1 min-h-0 flex flex-col ${activeTab === "subagents" ? "" : "hidden"}`}
      >
        {subagentsMounted && (
          <Suspense fallback={<DrawerPaneFallback label="Loading subagents…" />}>
            <SubagentsDrawer
              visible={visible && activeTab === "subagents"}
              key={sessionId}
              parentSessionId={sessionId}
              subagents={subagents}
              selectedSubagentId={forcedSubagentId}
              onSelectSubagent={(id) => setForcedSubagentId(id)}
              subscribeRawEvents={subscribeRawEvents ?? (() => () => {})}
              wsReconnectNonce={wsReconnectNonce}
              onRefreshSubagents={onRefreshSubagents ?? (() => {})}
              onRespondPermission={onRespondPermission}
              onOpenFile={(relPath, opts) => void handleOpenFile(relPath, opts)}
              onInspectTurn={onInspectTurn}
              onNotify={onToast}
            />
          </Suspense>
        )}
      </div>

      {/* Body: Git (working-tree changes + commit history merged) */}
      <div
        role="tabpanel"
        id={`${panelId}-git-panel`}
        aria-labelledby={`${panelId}-git-tab`}
        className={`flex-1 min-h-0 flex flex-col ${activeTab === "git" ? "" : "hidden"}`}
      >
        {/* Working tree changes */}
        <div className="shrink-0 max-h-[45%] overflow-y-auto overscroll-contain p-3 space-y-2 border-b border-white/[0.06]">
          <div className="flex items-center justify-between text-xs text-zinc-400">
            <span className="font-mono">
              {gitBranch ? `Branch: ${gitBranch}` : "Not a git repository"}
            </span>
            <Button variant="secondary" size="sm" onClick={() => void refreshWorkspace()}>
              Refresh
            </Button>
          </div>

          {gitEntries.length === 0 ? (
            <div className="py-2 text-center text-xs text-zinc-500">
              Working tree clean (no modified files).
            </div>
          ) : (
            <div className="space-y-1">
              {gitEntries.map((entry) => (
                <Button
                  align="between"
                  key={`${entry.path}-${entry.status}`}
                  variant="bare"
                  size="md"
                  fullWidth
                  onClick={() => void handleOpenFile(entry.path, true)}
                  className="gap-2 border border-white/[0.07] bg-agy-surface/80 font-mono text-left transition-colors hover:bg-agy-elevated"
                >
                  <span className="truncate text-zinc-200">{entry.path}</span>
                  <span className={cn(
                    "px-1.5 py-0.5 rounded-full text-[10px] font-mono font-medium shrink-0",
                    entry.status.includes("D") ? "bg-rose-500 text-white"
                      : /[?A]/.test(entry.status) ? "bg-emerald-400 text-zinc-950"
                      : "bg-amber-400 text-zinc-950",
                  )}>
                    {entry.status}
                  </span>
                </Button>
              ))}
            </div>
          )}
        </div>

        {/* Commit history (graph) */}
        <div className="flex-1 min-h-0">
          {gitMounted && (
            <Suspense fallback={<DrawerPaneFallback label="Loading git history…" />}>
              <GitGraphView sessionId={sessionId} workDir={workDir} refreshNonce={refreshNonce} />
            </Suspense>
          )}
        </div>
      </div>

      {mediaPreview && (
        <ImagePreviewModal
          preview={mediaPreview}
          onChangeIndex={(nextIndex) =>
            setMediaPreview((prev) => (prev ? { ...prev, index: nextIndex } : null))
          }
          onClose={() => setMediaPreview(null)}
        />
      )}
    </aside>
  );
}
