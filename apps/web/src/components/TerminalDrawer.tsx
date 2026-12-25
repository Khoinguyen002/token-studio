import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import { ClipboardPaste, RotateCw, Terminal as TerminalIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { buildWsUrl } from "../lib/api";
import { InlineConfirm } from "./ui/InlineConfirm";
import { Button } from "./ui/Button";

interface TerminalDrawerProps {
  sessionId?: string;
  nodeId?: string | null;
  remoteDir?: string;
  workspaceRoot: string;
  title?: string;
  visible?: boolean;
}

export function TerminalDrawer({
  sessionId,
  nodeId,
  remoteDir,
  workspaceRoot,
  title,
  visible = true,
}: TerminalDrawerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const nodeIdRef = useRef(nodeId);
  nodeIdRef.current = nodeId;
  const remoteDirRef = useRef(remoteDir);
  remoteDirRef.current = remoteDir;

  const [sessionNonce, setSessionNonce] = useState(0);
  const [connected, setConnected] = useState(false);

  // Re-fit safely when becoming visible again
  useEffect(() => {
    if (!visible) return;
    const el = containerRef.current;
    const fitAddon = fitAddonRef.current;
    const term = termRef.current;
    const ws = wsRef.current;
    if (!el || !fitAddon || !term) return;
    const id = window.requestAnimationFrame(() => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        try {
          fitAddon.fit();
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
          }
        } catch {
          // ignore
        }
      }
    });
    return () => window.cancelAnimationFrame(id);
  }, [visible]);

  const directNodeKey = sessionId ? "" : (nodeId ?? "");
  const directDirKey = sessionId ? "" : (remoteDir ?? "");

  // Key terminal lifecycle ONLY by workspaceRoot (+ direct node/dir when not session-bound) + manual restart nonce
  // so switching chats in the same project keeps PTY alive!
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new XTerm({
      cursorBlink: !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      fontSize: 12,
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      theme: {
        background: "#131316",
        foreground: "#f4f4f6",
        cursor: "#cabca5",
        selectionBackground: "#3a352c",
      },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    term.attachCustomKeyEventHandler((ev) => {
      if (ev.type !== "keydown") return true;
      const key = ev.key.toLowerCase();
      if (ev.ctrlKey && !ev.metaKey && !ev.altKey && key === "c") {
        if (ev.shiftKey || term.hasSelection()) {
          const sel = term.getSelection();
          if (sel) {
            void navigator.clipboard?.writeText(sel).catch(() => {});
          }
          term.clearSelection();
          ev.preventDefault();
          return false;
        }
        return true;
      }
      if (ev.ctrlKey && !ev.metaKey && !ev.altKey && key === "v") {
        if (!ev.shiftKey) {
          // Let xterm's textarea receive the browser's native paste event instead of sending ^V
          return false;
        }
        ev.preventDefault();
        void navigator.clipboard
          ?.readText()
          .then((text) => {
            if (text) term.paste(text);
          })
          .catch(() => {});
        return false;
      }
      if (ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.altKey && ev.key === "Insert") {
        return false;
      }
      return true;
    });
    termRef.current = term;
    fitAddonRef.current = fitAddon;

    const safeFit = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) {
        try {
          fitAddon.fit();
          return true;
        } catch {
          return false;
        }
      }
      return false;
    };

    safeFit();

    const params: Record<string, string> = {
      cols: String(Math.max(40, term.cols || 80)),
      rows: String(Math.max(12, term.rows || 24)),
    };
    if (sessionIdRef.current) {
      params.sessionId = sessionIdRef.current;
    } else if (nodeIdRef.current) {
      params.nodeId = nodeIdRef.current;
      if (remoteDirRef.current) {
        params.dir = remoteDirRef.current;
      }
    }

    const ws = new WebSocket(buildWsUrl("/ws/terminal", params));
    wsRef.current = ws;

    ws.onopen = () => {
      setConnected(true);
      if (safeFit()) {
        ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      }
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          type?: string;
          data?: string;
          code?: number;
        };
        if (msg.type === "output" && msg.data) {
          term.write(msg.data);
        } else if (msg.type === "exit") {
          term.writeln(`\r\n\x1b[90m[shell exited with code ${String(msg.code ?? 0)}]\x1b[0m`);
          setConnected(false);
        }
      } catch {
        // ignore
      }
    };

    ws.onclose = () => setConnected(false);

    const inputDisposable = term.onData((data) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "input", data }));
      }
    });

    const resizeObserver = new ResizeObserver(() => {
      if (safeFit() && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      }
    });
    resizeObserver.observe(el);

    return () => {
      resizeObserver.disconnect();
      inputDisposable.dispose();
      ws.close();
      wsRef.current = null;
      fitAddonRef.current = null;
      termRef.current = null;
      term.dispose();
    };
  }, [workspaceRoot, directNodeKey, directDirKey, sessionNonce]);

  const [restartTrigger, setRestartTrigger] = useState<HTMLButtonElement | null>(null);
  const [pasteError, setPasteError] = useState(false);
  useEffect(() => {
    setRestartTrigger(null);
    setPasteError(false);
  }, [visible, workspaceRoot, directNodeKey, directDirKey, sessionNonce]);

  const handleToolbarPaste = async () => {
    const term = termRef.current;
    setPasteError(false);
    try {
      const text = await navigator.clipboard.readText();
      if (text && term === termRef.current) term?.paste(text);
    } catch {
      if (term === termRef.current) setPasteError(true);
    } finally {
      if (term === termRef.current) term?.focus();
    }
  };

  return (
    <div className="h-full flex flex-col bg-agy-sidebar">
      <div className="h-11 sm:h-9 px-3 border-b border-white/[0.06] flex items-center justify-between shrink-0 select-none">
        <div className="flex items-center gap-2 text-xs text-zinc-300 min-w-0" title={workspaceRoot}>
          <TerminalIcon aria-hidden="true" className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <span className="font-medium truncate">{title || "Terminal"}</span>
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              connected ? "bg-emerald-400" : "bg-rose-500"
            }`}
          />
          <span role="status" className="sr-only">{connected ? "Đã kết nối" : "Chưa kết nối"}</span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <Button
            size="icon-sm"
            onClick={handleToolbarPaste}
            title="Paste from clipboard"
            aria-label="Paste from clipboard"
            className="shrink-0"
          >
            <ClipboardPaste aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
          </Button>
          <Button size="icon-sm" onClick={(e) => setRestartTrigger(e.currentTarget)} aria-label="Restart Shell" title="Restart Shell" className="shrink-0">
            <RotateCw aria-hidden="true" className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
          </Button>
        </div>
      </div>
      {pasteError && (
        <div role="status" className="px-3 py-1 text-xs text-rose-300">Không đọc được clipboard. Thử dán bằng bàn phím.</div>
      )}
      {restartTrigger && (
        <InlineConfirm
          className="mx-2.5 my-2 shrink-0"
          danger
          message="Khởi động lại shell và dừng phiên terminal hiện tại?"
          confirmLabel="Khởi động lại"
          onCancel={() => {
            setRestartTrigger(null);
            restartTrigger.focus();
          }}
          onConfirm={() => {
            setRestartTrigger(null);
            setSessionNonce((n) => n + 1);
          }}
        />
      )}
      <div ref={containerRef} role="region" aria-label={title || "Terminal"} className="flex-1 min-h-0 p-2 overflow-hidden overscroll-contain" />
    </div>
  );
}
