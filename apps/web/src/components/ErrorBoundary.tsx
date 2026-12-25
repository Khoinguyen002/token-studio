import { AlertTriangle, RotateCcw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { isChunkLoadError, tryChunkReloadOnce } from "../lib/lazyWithRetry";
import { reportClientLog } from "../lib/telemetry";
import { Button } from "./ui/Button";

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || "Unexpected UI render error",
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (isChunkLoadError(error) && tryChunkReloadOnce()) {
      reportClientLog({
        level: "info",
        event: "ui.chunk_reload",
        summary: error?.message || "Reloading stale FE chunk after deploy",
      });
      return;
    }
    reportClientLog({
      level: "error",
      event: "ui.react_crash",
      summary: error?.message || "React ErrorBoundary caught render crash",
      data: {
        stack: error?.stack?.slice(0, 2000),
        componentStack: info.componentStack?.slice(0, 2000),
      },
    });
  }

  render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div role="alert" className="min-h-dvh w-full bg-agy-canvas text-zinc-100 flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl border border-amber-500/25 bg-agy-surface p-6 shadow-2xl space-y-4">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-400/30 flex items-center justify-center shrink-0">
              <AlertTriangle aria-hidden="true" className="w-4.5 h-4.5 text-amber-400" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">Giao diện gặp lỗi</h2>
              <p className="text-xs text-zinc-400">
                Hệ thống đã ghi lại lỗi để kiểm tra.
              </p>
            </div>
          </div>

          <pre className="text-[11px] font-mono text-amber-200/90 bg-black/35 border border-white/[0.06] rounded-xl p-3 overflow-x-auto overscroll-contain whitespace-pre-wrap break-words max-h-40">
            {this.state.message}
          </pre>

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button variant="subtle" size="sm" onClick={() => this.setState({ hasError: false, message: "" })}>
              Thử khôi phục
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => window.location.reload()}
              className="gap-1.5 font-medium"
            >
              <RotateCcw aria-hidden="true" className="w-3.5 h-3.5" />
              Tải lại ứng dụng
            </Button>
          </div>
        </div>
      </div>
    );
  }
}
