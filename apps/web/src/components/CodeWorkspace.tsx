import Editor, { DiffEditor, type BeforeMount, type OnMount } from "@monaco-editor/react";
import type { AttachedContext } from "@studio/protocol";
import {
  AlertTriangle,
  Columns2,
  Paperclip,
  RefreshCw,
  Save,
  X,
} from "lucide-react";
import { useEffect, useRef } from "react";

export interface OpenTab {
  path: string;
  language: string;
  content: string;
  savedContent: string;
  hash: string;
  externalChanged?: boolean;
  diffOriginal?: string;
  showDiff?: boolean;
}

interface CodeWorkspaceProps {
  workDir: string;
  renderSideBySide?: boolean;
  tabs: OpenTab[];
  activePath: string | null;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onChangeContent: (path: string, content: string) => void;
  onSaveTab: (path: string, force?: boolean) => Promise<void>;
  onReloadTab: (path: string) => Promise<void>;
  onToggleDiff: (path: string) => Promise<void>;
  onAttachContext: (ctx: AttachedContext) => void;
}

type MonacoEditorInstance = Parameters<OnMount>[0];

const defineAgyTheme: BeforeMount = (monaco) => {
  monaco.editor.defineTheme("agy-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#09090b",
      "editorGutter.background": "#09090b",
      "editor.lineHighlightBackground": "#16161b",
      "editor.selectionBackground": "#3d3017",
      "editorCursor.foreground": "#f5b942",
      "editorLineNumber.foreground": "#52525b",
      "editorLineNumber.activeForeground": "#f4f4f5",
    },
  });
};

export function CodeWorkspace({
  workDir,
  renderSideBySide = true,
  tabs,
  activePath,
  onSelectTab,
  onCloseTab,
  onChangeContent,
  onSaveTab,
  onReloadTab,
  onToggleDiff,
  onAttachContext,
}: CodeWorkspaceProps) {
  const editorRef = useRef<MonacoEditorInstance | null>(null);
  const activeTab = tabs.find((t) => t.path === activePath) ?? null;
  const lastExternalHashRef = useRef<string | null>(null);

  // Sync clean reloads via executeEdits so Monaco preserves Cmd+Z Undo stack
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !activeTab || activeTab.showDiff) return;
    const model = editor.getModel();
    if (!model) return;
    if (
      model.getValue() !== activeTab.content &&
      lastExternalHashRef.current !== activeTab.hash
    ) {
      const fullRange = model.getFullModelRange();
      editor.pushUndoStop();
      model.pushEditOperations(
        [],
        [{ range: fullRange, text: activeTab.content }],
        () => null,
      );
      editor.pushUndoStop();
    }
    lastExternalHashRef.current = activeTab.hash;
  }, [activeTab?.path, activeTab?.hash, activeTab?.content, activeTab?.showDiff]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        if (!activeTab) return;
        e.preventDefault();
        void onSaveTab(activeTab.path);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab, onSaveTab]);

  const handleAttach = () => {
    if (!activeTab) return;
    const editor = editorRef.current;
    const selection = editor?.getSelection();
    const model = editor?.getModel();
    if (selection && model && !selection.isEmpty()) {
      const text = model.getValueInRange(selection);
      onAttachContext({
        path: activeTab.path,
        selection: text,
        startLine: selection.startLineNumber,
        endLine: selection.endLineNumber,
      });
      return;
    }
    onAttachContext({ path: activeTab.path });
  };

  if (tabs.length === 0) {
    return (
      <div className="h-full flex flex-col items-center justify-center bg-agy-canvas text-zinc-500 p-6 text-center select-none">
        <p className="text-sm font-medium text-zinc-300">Workspace Editor</p>
        <p className="text-xs text-zinc-500 mt-1.5 max-w-sm leading-relaxed">
          Chọn một file bên Explorer để mở bằng Monaco Editor, xem Git Diff, hoặc gắn file/đoạn code đang chọn thẳng vào khung chat.
        </p>
      </div>
    );
  }

  const isDirty = activeTab ? activeTab.content !== activeTab.savedContent : false;

  return (
    <div className="h-full flex flex-col bg-agy-canvas min-w-0">
      {/* Tabs + Actions */}
      <div className="h-9 border-b border-white/[0.06] flex items-center justify-between bg-agy-sidebar shrink-0">
        <div className="flex items-center overflow-x-auto min-w-0 scrollbar-none">
          {tabs.map((tab) => {
            const tabDirty = tab.content !== tab.savedContent;
            const active = tab.path === activePath;
            const name = tab.path.split("/").pop() ?? tab.path;
            return (
              <div
                key={tab.path}
                onClick={() => onSelectTab(tab.path)}
                className={`group h-9 px-3 flex items-center gap-2 border-r border-white/[0.06] text-xs font-mono cursor-pointer select-none shrink-0 transition-colors ${
                  active
                    ? "bg-agy-canvas text-zinc-100 border-b-2 border-b-amber-400"
                    : "bg-agy-sidebar text-zinc-400 hover:bg-white/[0.03] hover:text-zinc-200"
                }`}
              >
                <span className="truncate max-w-28 xs:max-w-36 sm:max-w-44" title={tab.path}>
                  {name}
                </span>
                {tabDirty && <span className="w-1.5 h-1.5 rounded-full bg-amber-400" />}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tab.path);
                  }}
                  className="opacity-60 group-hover:opacity-100 hover:text-zinc-100 p-0.5"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            );
          })}
        </div>

        {activeTab && (
          <div className="flex items-center gap-1 px-2 shrink-0">
            <button
              type="button"
              onClick={handleAttach}
              title="Attach current file or selection to Agent prompt"
              className="flex items-center gap-1 text-[11px] px-2 py-1 rounded-md bg-amber-500/12 text-amber-300 border border-amber-400/25 hover:bg-amber-500/20 transition-colors"
            >
              <Paperclip className="w-3 h-3" />
              <span className="hidden sm:inline">Attach</span>
            </button>
            <button
              type="button"
              onClick={() => void onToggleDiff(activeTab.path)}
              title="Toggle Git HEAD Diff"
              className={`flex items-center gap-1 text-[11px] px-2 py-1 rounded-md border transition-colors ${
                activeTab.showDiff
                  ? "bg-amber-500/15 text-amber-200 border-amber-400/35"
                  : "bg-agy-surface text-zinc-300 border-white/[0.08] hover:bg-agy-elevated"
              }`}
            >
              <Columns2 className="w-3 h-3" />
              <span className="hidden sm:inline">Diff</span>
            </button>
            <button
              type="button"
              disabled={!isDirty}
              onClick={() => void onSaveTab(activeTab.path)}
              title="Save (Cmd/Ctrl+S)"
              className={`flex items-center gap-1 text-[11px] px-2 py-1 rounded-md border transition-colors ${
                isDirty
                  ? "bg-emerald-500/15 text-emerald-300 border-emerald-400/30 hover:bg-emerald-500/25"
                  : "bg-agy-surface text-zinc-600 border-white/[0.06] cursor-not-allowed"
              }`}
            >
              <Save className="w-3 h-3" />
              <span className="hidden sm:inline">Save</span>
            </button>
          </div>
        )}
      </div>

      {/* External disk conflict banner */}
      {activeTab?.externalChanged && (
        <div className="px-3 py-1.5 bg-amber-500/12 border-b border-amber-400/25 flex items-center justify-between text-xs text-amber-200 shrink-0">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span>
              File thay đổi trên disk (có thể do Agent vừa sửa) trong khi tab còn nội dung chưa lưu.
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void onReloadTab(activeTab.path)}
              className="flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/20 hover:bg-amber-500/30 text-amber-100"
            >
              <RefreshCw className="w-3 h-3" />
              <span>Reload Disk</span>
            </button>
            <button
              type="button"
              onClick={() => void onSaveTab(activeTab.path, true)}
              className="px-2 py-0.5 rounded-md bg-agy-elevated hover:bg-white/[0.12] text-zinc-200"
            >
              Overwrite Disk
            </button>
          </div>
        </div>
      )}

      {/* Monaco Editor / DiffEditor */}
      <div className="flex-1 min-h-0">
        {activeTab &&
          (activeTab.showDiff ? (
            <DiffEditor
              beforeMount={defineAgyTheme}
              theme="agy-dark"
              language={activeTab.language}
              original={activeTab.diffOriginal ?? ""}
              modified={activeTab.content}
              options={{
                readOnly: true,
                minimap: { enabled: false },
                fontSize: 13,
                fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
                renderSideBySide,
                scrollBeyondLastLine: false,
              }}
            />
          ) : (
            <Editor
              path={`${workDir}/${activeTab.path}`}
              beforeMount={defineAgyTheme}
              theme="agy-dark"
              language={activeTab.language}
              value={activeTab.content}
              onMount={(editor) => {
                editorRef.current = editor;
                lastExternalHashRef.current = activeTab.hash;
              }}
              onChange={(val) => {
                if (val !== undefined) {
                  onChangeContent(activeTab.path, val);
                }
              }}
              options={{
                minimap: { enabled: false },
                fontSize: 13,
                fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
                lineHeight: 20,
                tabSize: 2,
                wordWrap: "on",
                smoothScrolling: true,
                scrollBeyondLastLine: false,
                automaticLayout: true,
              }}
            />
          ))}
      </div>
    </div>
  );
}
