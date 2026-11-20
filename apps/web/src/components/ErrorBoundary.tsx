import { AlertTriangle, RotateCcw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { reportClientLog } from "../lib/telemetry";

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
      <div className="min-h-screen w-full bg-[#0f1012] text-zinc-100 flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl border border-amber-500/25 bg-[#18191d] p-6 shadow-2xl space-y-4">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-500/15 border border-amber-400/30 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-4.5 h-4.5 text-amber-400" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">UI crashed while rendering</h2>
              <p className="text-xs text-zinc-400">
                Lỗi đã được ghi vào hệ thống log (`subsystem=ui`) để trace.
              </p>
            </div>
          </div>

          <pre className="text-[11px] font-mono text-amber-200/90 bg-black/35 border border-white/[0.06] rounded-xl p-3 overflow-x-auto whitespace-pre-wrap break-words max-h-40">
            {this.state.message}
          </pre>

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: "" })}
              className="px-3 py-1.5 rounded-lg text-xs text-zinc-300 hover:text-white bg-white/[0.06] hover:bg-white/[0.1] transition-colors"
            >
              Try recover
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-zinc-950 bg-amber-400 hover:bg-amber-300 inline-flex items-center gap-1.5 transition-colors"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Reload app
            </button>
          </div>
        </div>
      </div>
    );
  }
}
