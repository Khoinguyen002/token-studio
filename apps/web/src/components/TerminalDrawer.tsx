import { FitAddon } from "@xterm/addon-fit";
import { Terminal as XTerm } from "@xterm/xterm";
import { RotateCw, Terminal as TerminalIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { buildWsUrl } from "../lib/api";

interface TerminalDrawerProps {
  sessionId: string;
  workspaceRoot: string;
  visible?: boolean;
}

export function TerminalDrawer({
  sessionId,
  workspaceRoot,
  visible = true,
}: TerminalDrawerProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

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

  // Key terminal lifecycle ONLY by workspaceRoot + manual restart nonce so switching chats in the same project keeps PTY alive!
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const term = new XTerm({
      cursorBlink: true,
      fontSize: 12,
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      theme: {
        background: "#131316",
        foreground: "#f4f4f6",
        cursor: "#f5b942",
        selectionBackground: "#3d3017",
      },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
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

    const ws = new WebSocket(
      buildWsUrl("/ws/terminal", {
        sessionId: sessionIdRef.current,
        cols: String(Math.max(40, term.cols || 80)),
        rows: String(Math.max(12, term.rows || 24)),
      }),
    );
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
  }, [workspaceRoot, sessionNonce]);

  return (
    <div className="h-full flex flex-col bg-agy-sidebar">
      <div className="h-9 px-3 border-b border-white/[0.06] flex items-center justify-between shrink-0 select-none">
        <div className="flex items-center gap-2 text-xs text-zinc-300 min-w-0" title={workspaceRoot}>
          <TerminalIcon className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <span className="font-medium shrink-0">Terminal</span>
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              connected ? "bg-emerald-400" : "bg-zinc-600"
            }`}
          />
        </div>
        <button
          type="button"
          onClick={() => setSessionNonce((n) => n + 1)}
          title="Restart Shell"
          className="p-1 rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] shrink-0 transition-colors"
        >
          <RotateCw className="w-3.5 h-3.5" />
        </button>
      </div>
      <div ref={containerRef} className="flex-1 min-h-0 p-2 overflow-hidden" />
    </div>
  );
}
