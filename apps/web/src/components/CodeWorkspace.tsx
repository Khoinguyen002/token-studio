import Editor, { DiffEditor, type BeforeMount, type OnMount } from "@monaco-editor/react";
import type { AttachedContext } from "@studio/protocol";
import {
  AlertTriangle,
  Code2,
  Columns2,
  Eye,
  RefreshCw,
  Save,
  X,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { cn } from "../lib/cn";
import { isMarkdownFile } from "../lib/media";
import { MarkdownView } from "./MarkdownView";
import { InlineConfirm, handleTabListKeyDown } from "./ui/InlineConfirm";
import { TabRail } from "./ui/TabRail";
import { Button } from "./ui/Button";

export interface OpenTab {
  path: string;
  language: string;
  content: string;
  savedContent: string;
  hash: string;
  externalChanged?: boolean;
  diffOriginal?: string;
  showDiff?: boolean;
  revealTarget?: { startLine: number; endLine?: number; nonce: number };
}

interface CodeWorkspaceProps {
  visible?: boolean;
  workDir: string;
  renderSideBySide?: boolean;
  tabs: OpenTab[];
  activePath: string | null;
  onSelectTab: (path: string) => void;
  onCloseTab: (path: string) => void;
  onChangeContent: (path: string, content: string) => void;
  onSaveTab: (path: string, force?: boolean) => Promise<void>;
  onReloadTab: (path: string) => Promise<void>;
  onToggleDiff?: (path: string) => Promise<void>;
  onAttachContext?: (ctx: AttachedContext) => void;
}

type MonacoEditorInstance = Parameters<OnMount>[0];
type MonacoApi = Parameters<BeforeMount>[0];

let monacoDefaultsConfigured = false;

const defineAgyTheme: BeforeMount = (monaco) => {
  monaco.editor.defineTheme("agy-dark", {
    base: "vs-dark",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#09090b",
      "editorGutter.background": "#09090b",
      "editor.lineHighlightBackground": "#16161b",
      "editor.selectionBackground": "#3a352c",
      "editorCursor.foreground": "#cabca5",
      "editorLineNumber.foreground": "#71717a",
      "editorLineNumber.activeForeground": "#f4f4f5",
    },
  });

  if (!monacoDefaultsConfigured) {
    monacoDefaultsConfigured = true;
    // Disable Monaco's in-browser validation squigglies (no disk node_modules/@types LSP here;
    // the coding agent owns real tsc/build/lint verification).
    const disableTsDiag = {
      noSemanticValidation: true,
      noSyntaxValidation: true,
      noSuggestionDiagnostics: true,
    };
    monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions(disableTsDiag);
    monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions(disableTsDiag);
    monaco.languages.json?.jsonDefaults?.setDiagnosticsOptions({
      validate: false,
      allowComments: true,
    });
    monaco.languages.css?.cssDefaults?.setOptions({ validate: false });
    monaco.languages.css?.scssDefaults?.setOptions({ validate: false });
    monaco.languages.css?.lessDefaults?.setOptions({ validate: false });
  }
};

export function CodeWorkspace({
  visible = true,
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
}: CodeWorkspaceProps) {
  const editorRef = useRef<MonacoEditorInstance | null>(null);
  const monacoRef = useRef<MonacoApi | null>(null);
  const diffEditorRef = useRef<{ getModifiedEditor: () => MonacoEditorInstance } | null>(null);
  const decorationsRef = useRef<{ clear: () => void } | null>(null);
  const clearHighlightTimerRef = useRef<number | null>(null);
  const lastRevealedNonceRef = useRef<number>(0);
  const activeTab = tabs.find((t) => t.path === activePath) ?? null;
  const lastExternalHashRef = useRef<string | null>(null);
  const instanceId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const diffOrigPath = `diff-orig://${instanceId}`;
  const diffModPath = `diff-mod://${instanceId}`;
  const isMountedRef = useRef(true);
  const [previewPaths, setPreviewPaths] = useState<Record<string, boolean>>({});
  const isMarkdownTab = activeTab
    ? activeTab.language === "markdown" || isMarkdownFile(activeTab.path)
    : false;
  const showPreview = Boolean(
    activeTab && isMarkdownTab && !activeTab.showDiff && previewPaths[activeTab.path],
  );

  const [pending, setPending] = useState<{
    action: "close" | "reload" | "overwrite";
    path: string;
    trigger: HTMLButtonElement;
  } | null>(null);
  useEffect(() => {
    setPending(null);
  }, [workDir, activePath, visible, showPreview, activeTab?.showDiff, activeTab?.externalChanged, activeTab?.content]);
  const prefersReducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const applyRevealToEditor = (
    editor: MonacoEditorInstance,
    target: { startLine: number; endLine?: number; nonce: number },
  ) => {
    const model = editor.getModel();
    if (!model) return;
    const maxLine = Math.max(1, model.getLineCount());
    const start = Math.min(Math.max(1, target.startLine), maxLine);
    const end = Math.min(Math.max(start, target.endLine ?? start), maxLine);
    editor.revealRangeInCenter({
      startLineNumber: start,
      startColumn: 1,
      endLineNumber: end,
      endColumn: 1,
    });
    editor.setPosition({ lineNumber: start, column: 1 });
    lastRevealedNonceRef.current = target.nonce;

    const monaco = monacoRef.current;
    if (monaco) {
      decorationsRef.current?.clear();
      if (clearHighlightTimerRef.current !== null) {
        window.clearTimeout(clearHighlightTimerRef.current);
      }
      decorationsRef.current = editor.createDecorationsCollection([
        {
          range: new monaco.Range(start, 1, end, 1),
          options: {
            isWholeLine: true,
            className: "agy-editor-edit-highlight",
          },
        },
      ]);
      clearHighlightTimerRef.current = window.setTimeout(() => {
        decorationsRef.current?.clear();
        decorationsRef.current = null;
        clearHighlightTimerRef.current = null;
      }, 2800);
    }
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (clearHighlightTimerRef.current !== null) {
        window.clearTimeout(clearHighlightTimerRef.current);
      }
      // Dispose diff models after DiffEditor unmounts to avoid "TextModel got disposed before DiffEditorWidget model got reset".
      queueMicrotask(() => {
        if (isMountedRef.current) return;
        const monaco = monacoRef.current;
        if (!monaco) return;
        monaco.editor.getModel(monaco.Uri.parse(diffOrigPath))?.dispose();
        monaco.editor.getModel(monaco.Uri.parse(diffModPath))?.dispose();
      });
    };
  }, [diffOrigPath, diffModPath]);

  useEffect(() => {
    if (!activeTab?.showDiff) {
      diffEditorRef.current = null;
    }
  }, [activeTab?.showDiff]);

  useEffect(() => {
    if (showPreview) {
      editorRef.current = null;
    }
  }, [showPreview]);

  // Sync clean reloads via executeEdits so Monaco preserves Cmd+Z Undo stack
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !activeTab || activeTab.showDiff || showPreview) return;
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
  }, [activeTab?.path, activeTab?.hash, activeTab?.content, activeTab?.showDiff, showPreview]);

  useEffect(() => {
    const target = activeTab?.revealTarget;
    if (!target || target.nonce === lastRevealedNonceRef.current) return;
    if (showPreview && activeTab) {
      setPreviewPaths((prev) => ({ ...prev, [activeTab.path]: false }));
      return;
    }
    const editor = activeTab.showDiff
      ? diffEditorRef.current?.getModifiedEditor()
      : editorRef.current;
    if (!editor) return;
    applyRevealToEditor(editor, target);
  }, [activeTab?.path, activeTab?.showDiff, activeTab?.revealTarget?.nonce, showPreview]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        if (!activeTab || showPreview) return;
        // Multiple CodeWorkspace instances can be mounted (local drawer + remote
        // nodes modal); only the focused editor should capture the save hotkey.
        if (!editorRef.current?.hasTextFocus()) return;
        e.preventDefault();
        void onSaveTab(activeTab.path);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeTab, showPreview, onSaveTab]);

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
      <div onKeyDown={handleTabListKeyDown} className="h-11 sm:h-9 border-b border-white/[0.06] flex items-center justify-between bg-agy-sidebar shrink-0">
        <TabRail
          role="tablist"
          ariaLabel="Open files"
          centerKey={activePath}
          indicator="underline"
          className="min-w-0 gap-0"
        >
          {tabs.map((tab, index) => {
            const tabDirty = tab.content !== tab.savedContent;
            const active = tab.path === activePath;
            const name = tab.path.split("/").pop() ?? tab.path;
            return (
              <div
                key={tab.path}
                className={`group h-11 sm:h-9 pr-2 flex items-center border-r border-white/[0.06] text-xs font-mono cursor-pointer select-none shrink-0 transition-colors ${
                  active
                    ? "bg-agy-canvas text-zinc-100"
                    : "bg-agy-sidebar text-zinc-400 hover:bg-white/[0.03] hover:text-zinc-200"
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  id={`${instanceId}-file-${index}`}
                  aria-controls={`${instanceId}-content`}
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  data-tab-path={tab.path}
                  onClick={() => onSelectTab(tab.path)}
                  className="flex h-full items-center gap-2 pl-3 pr-2 cursor-pointer"
                >
                  <span className="truncate max-w-40 sm:max-w-52" title={tab.path}>
                    {name}
                  </span>
                  {tabDirty && (
                    <span className="w-1.5 h-1.5 rounded-full bg-amber-400">
                      <span className="sr-only"> chưa lưu</span>
                    </span>
                  )}
                </button>
                <Button
                  size="icon-2xs"
                  aria-label={`Đóng ${name}`}
                  onClick={(e) => {
                    if (tabDirty) setPending({ action: "close", path: tab.path, trigger: e.currentTarget });
                    else {
                      setPending(null);
                      onCloseTab(tab.path);
                    }
                  }}
                  className="opacity-80 hover:text-zinc-100 sm:opacity-60 sm:group-hover:opacity-100"
                >
                  <X aria-hidden="true" className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
                </Button>
              </div>
            );
          })}
        </TabRail>

        {activeTab && (
          <div className="flex items-center gap-1 px-2 shrink-0">
            {isMarkdownTab && (
              <Button
                variant="bare"
                size="sm"
                onClick={() => {
                  const next = !showPreview;
                  setPreviewPaths((prev) => ({ ...prev, [activeTab.path]: next }));
                  if (next && activeTab.showDiff && onToggleDiff) {
                    void onToggleDiff(activeTab.path);
                  }
                }}
                aria-label={showPreview ? "Editor" : "Preview Markdown"}
                aria-pressed={showPreview}
                title={showPreview ? "Quay lại Editor" : "Xem trước Markdown"}
                className={cn(
                  "gap-1 border transition-colors",
                  showPreview
                    ? "border-amber-400/35 bg-amber-500/15 text-amber-200"
                    : "border-white/[0.08] bg-agy-surface text-zinc-300 hover:bg-agy-elevated",
                )}
              >
                {showPreview ? (
                  <Code2 aria-hidden="true" className="w-4 h-4 sm:w-3 sm:h-3" />
                ) : (
                  <Eye aria-hidden="true" className="w-4 h-4 sm:w-3 sm:h-3" />
                )}
                <span className="hidden sm:inline">{showPreview ? "Editor" : "Preview"}</span>
              </Button>
            )}
            {onToggleDiff && (
            <Button
              variant="bare"
              size="sm"
              onClick={() => {
                if (showPreview) {
                  setPreviewPaths((prev) => ({ ...prev, [activeTab.path]: false }));
                }
                void onToggleDiff(activeTab.path);
              }}
              title="Toggle Git HEAD Diff"
              aria-label="Diff với Git HEAD"
              aria-pressed={Boolean(activeTab.showDiff)}
              className={cn(
                "gap-1 border transition-colors",
                activeTab.showDiff
                  ? "border-amber-400/35 bg-amber-500/15 text-amber-200"
                  : "border-white/[0.08] bg-agy-surface text-zinc-300 hover:bg-agy-elevated",
              )}
            >
              <Columns2 aria-hidden="true" className="w-4 h-4 sm:w-3 sm:h-3" />
              <span className="hidden sm:inline">Diff</span>
            </Button>
            )}
            <Button
              variant="bare"
              size="sm"
              disabled={!isDirty}
              onClick={() => void onSaveTab(activeTab.path)}
              title="Save (Cmd/Ctrl+S)"
              aria-label="Save"
              className={cn(
                "gap-1 border transition-colors",
                isDirty
                  ? "border-amber-400/35 bg-amber-500/20 text-amber-200 hover:bg-amber-500/30"
                  : "border-white/[0.06] bg-agy-surface text-zinc-500",
              )}
            >
              <Save aria-hidden="true" className="w-4 h-4 sm:w-3 sm:h-3" />
              <span className="hidden sm:inline">Save</span>
            </Button>
          </div>
        )}
      </div>

      {/* External disk conflict banner */}
      {activeTab?.externalChanged && (
        <div role="alert" className="px-3 py-1.5 bg-amber-500/12 border-b border-amber-400/25 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200 shrink-0">
          <div className="flex items-center gap-2">
            <AlertTriangle aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span>
              File thay đổi trên disk (có thể do Agent vừa sửa) trong khi tab còn nội dung chưa lưu.
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <Button
              variant="bare"
              size="sm"
              onClick={(e) => setPending({ action: "reload", path: activeTab.path, trigger: e.currentTarget })}
              className="gap-1 bg-amber-500/20 text-amber-100 hover:bg-amber-500/30"
            >
              <RefreshCw aria-hidden="true" className="w-3 h-3" />
              <span>Reload Disk</span>
            </Button>
            <Button
              size="sm"
              variant="subtle"
              onClick={(e) => setPending({ action: "overwrite", path: activeTab.path, trigger: e.currentTarget })}
            >
              Overwrite Disk
            </Button>
          </div>
        </div>
      )}

      {pending && (
        <InlineConfirm
          key={pending.action + pending.path}
          className="mx-2.5 my-2 shrink-0"
          danger
          message={pending.action === "overwrite"
            ? `Ghi đè ${pending.path} trên đĩa?`
            : `Bỏ thay đổi chưa lưu và ${pending.action === "close" ? "đóng" : "tải lại"} ${pending.path}?`}
          confirmLabel={{ close: "Đóng file", reload: "Tải lại", overwrite: "Ghi đè" }[pending.action]}
          onCancel={() => {
            setPending(null);
            pending.trigger.focus();
          }}
          onConfirm={() => {
            setPending(null);
            if (pending.action === "close") onCloseTab(pending.path);
            else if (pending.action === "reload") void onReloadTab(pending.path);
            else void onSaveTab(pending.path, true);
          }}
        />
      )}

      {/* Monaco Editor / DiffEditor / Markdown Preview */}
      <div
        role="tabpanel"
        id={`${instanceId}-content`}
        aria-labelledby={activeTab ? `${instanceId}-file-${tabs.indexOf(activeTab)}` : undefined}
        className="flex-1 min-h-0"
      >
        {activeTab &&
          (showPreview ? (
            <div role="region" aria-label={`Markdown ${activeTab.path}`} tabIndex={0} className="h-full overflow-auto overscroll-contain bg-agy-canvas">
              <div className="max-w-3xl mx-auto px-4 py-4 sm:px-8 sm:py-6">
                <MarkdownView content={activeTab.content} />
              </div>
            </div>
          ) : activeTab.showDiff ? (
            <DiffEditor
              beforeMount={(monaco) => {
                monacoRef.current = monaco;
                defineAgyTheme(monaco);
              }}
              theme="agy-dark"
              language={activeTab.language}
              original={activeTab.diffOriginal ?? ""}
              modified={activeTab.content}
              originalModelPath={diffOrigPath}
              modifiedModelPath={diffModPath}
              keepCurrentOriginalModel
              keepCurrentModifiedModel
              onMount={(diffEditor, monaco) => {
                monacoRef.current = monaco;
                diffEditorRef.current = diffEditor;
                const diffModels = diffEditor.getModel();
                const nextOrig = activeTab.diffOriginal ?? "";
                if (diffModels?.original) {
                  if (diffModels.original.getValue() !== nextOrig) {
                    diffModels.original.setValue(nextOrig);
                  }
                  monaco.editor.setModelLanguage(diffModels.original, activeTab.language);
                }
                if (diffModels?.modified) {
                  if (diffModels.modified.getValue() !== activeTab.content) {
                    diffModels.modified.setValue(activeTab.content);
                  }
                  monaco.editor.setModelLanguage(diffModels.modified, activeTab.language);
                }
                if (activeTab.revealTarget) {
                  applyRevealToEditor(diffEditor.getModifiedEditor(), activeTab.revealTarget);
                }
              }}
              options={{
                readOnly: true,
                automaticLayout: true,
                wordWrap: "on",
                ariaLabel: `Diff ${activeTab.path}`,
                minimap: { enabled: false },
                fontSize: 13,
                fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
                renderSideBySide,
                scrollBeyondLastLine: false,
                renderValidationDecorations: "off",
              }}
            />
          ) : (
            <Editor
              path={`${workDir}/${activeTab.path}`}
              beforeMount={(monaco) => {
                monacoRef.current = monaco;
                defineAgyTheme(monaco);
              }}
              theme="agy-dark"
              language={activeTab.language}
              value={activeTab.content}
              onMount={(editor, monaco) => {
                monacoRef.current = monaco;
                editorRef.current = editor;
                lastExternalHashRef.current = activeTab.hash;
                if (activeTab.revealTarget) {
                  applyRevealToEditor(editor, activeTab.revealTarget);
                }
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
                smoothScrolling: !prefersReducedMotion,
                scrollBeyondLastLine: false,
                automaticLayout: true,
                renderValidationDecorations: "off",
              }}
            />
          ))}
      </div>
    </div>
  );
}
