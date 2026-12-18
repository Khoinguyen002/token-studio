import { Check, Code2, Copy, Eye, FileWarning, Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../../../lib/cn";
import { isMarkdownFile } from "../../../lib/media";
import { MarkdownView } from "../../MarkdownView";
import { Button } from "../../ui/Button";
import { SlidingTabList } from "../../ui/SlidingTabIndicator";

const MAX_DISPLAY_CHARS = 512 * 1024;

export default function TextFilePreview({
  src,
  name,
  mimeType,
}: {
  src: string;
  name: string;
  mimeType?: string;
}) {
  const isMarkdown = isMarkdownFile(name, mimeType);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [content, setContent] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [copied, setCopied] = useState(false);
  const [viewMode, setViewMode] = useState<"preview" | "raw">(isMarkdown ? "preview" : "raw");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setContent("");
    setTruncated(false);
    setCopied(false);
    setViewMode(isMarkdown ? "preview" : "raw");

    void (async () => {
      try {
        const res = await fetch(src, {
          signal: controller.signal,
          credentials: "same-origin",
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} (${res.statusText || "Failed to fetch text file"})`);
        }
        const raw = await res.text();
        if (controller.signal.aborted) return;
        if (raw.length > MAX_DISPLAY_CHARS) {
          setContent(raw.slice(0, MAX_DISPLAY_CHARS));
          setTruncated(true);
        } else {
          setContent(raw);
          setTruncated(false);
        }
        setLoading(false);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Không thể đọc nội dung tệp.");
        setLoading(false);
      }
    })();

    return () => controller.abort();
  }, [src, isMarkdown]);

  const handleCopy = () => {
    if (!content) return;
    void navigator.clipboard.writeText(content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  const lineCount = content ? content.split("\n").length : 0;
  const showRenderedMarkdown = isMarkdown && viewMode === "preview" && !loading && !error;

  return (
    <div className="flex flex-col w-full h-full min-h-0 bg-agy-canvas text-zinc-200">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-white/[0.08] bg-agy-sidebar shrink-0">
        <span className="text-[11px] font-mono text-zinc-400 truncate">
          {name} {content ? `· ${lineCount} dòng` : ""}
        </span>
        <div className="flex items-center gap-2 shrink-0">
          {isMarkdown && (
            <SlidingTabList
              role="tablist"
              aria-label="Chế độ xem Markdown"
              activeKey={viewMode}
              className="inline-flex items-center gap-0.5 p-0.5 rounded-full bg-black/25 border border-white/[0.06]"
            >
              <Button
                variant="bare"
                size="auto"
                role="tab"
                aria-selected={viewMode === "preview"}
                disabled={loading}
                onClick={() => setViewMode("preview")}
                className={cn(
                  "h-6 px-2.5 text-[11px] gap-1",
                  viewMode === "preview"
                    ? "text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.05]",
                )}
              >
                <Eye className="w-3 h-3" />
                <span>Preview</span>
              </Button>
              <Button
                variant="bare"
                size="auto"
                role="tab"
                aria-selected={viewMode === "raw"}
                disabled={loading}
                onClick={() => setViewMode("raw")}
                className={cn(
                  "h-6 px-2.5 text-[11px] gap-1",
                  viewMode === "raw"
                    ? "text-zinc-100"
                    : "text-zinc-400 hover:text-zinc-200 hover:bg-white/[0.05]",
                )}
              >
                <Code2 className="w-3 h-3" />
                <span>Raw</span>
              </Button>
            </SlidingTabList>
          )}
          <Button
            size="sm"
            variant="ghost"
            disabled={loading || !content}
            onClick={handleCopy}
            className="h-6 px-2 text-[11px]"
          >
            {copied ? (
              <>
                <Check className="w-3 h-3 text-emerald-400" />
                <span>Đã chép</span>
              </>
            ) : (
              <>
                <Copy className="w-3 h-3" />
                <span>Sao chép</span>
              </>
            )}
          </Button>
        </div>
      </div>

      {truncated && (
        <div className="px-3 py-1.5 bg-amber-950/60 border-b border-amber-400/25 text-[11px] text-amber-200 shrink-0">
          File quá dài — chỉ hiển thị 512 KB đầu tiên. Tải xuống để xem toàn bộ.
        </div>
      )}

      <div
        className={cn(
          "flex-1 min-h-0 overflow-auto",
          showRenderedMarkdown ? "bg-agy-canvas" : "bg-agy-code p-3 sm:p-4",
        )}
      >
        {loading ? (
          <div className="h-full flex flex-col items-center justify-center gap-2 text-xs text-zinc-400">
            <Loader2 className="w-5 h-5 animate-spin text-agy-accent" />
            <span>Đang tải nội dung...</span>
          </div>
        ) : error ? (
          <div className="h-full flex items-center justify-center p-4">
            <div className="max-w-md w-full rounded-xl border border-rose-400/25 bg-rose-500/10 p-4 text-center space-y-2 text-xs">
              <FileWarning className="w-6 h-6 text-rose-300 mx-auto" />
              <p className="text-rose-200">{error}</p>
            </div>
          </div>
        ) : showRenderedMarkdown ? (
          <div className="max-w-3xl mx-auto px-4 py-4 sm:px-7 sm:py-6">
            <MarkdownView content={content} />
          </div>
        ) : (
          <pre className="text-xs font-mono leading-relaxed text-zinc-200 whitespace-pre-wrap break-words">
            {content}
          </pre>
        )}
      </div>
    </div>
  );
}
