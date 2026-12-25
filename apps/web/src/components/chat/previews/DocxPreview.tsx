import { renderAsync } from "docx-preview";
import { ExternalLink, FileWarning, Loader2, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../ui/Button";

export default function DocxPreview({
  src,
  downloadSrc,
  name,
}: {
  src: string;
  downloadSrc?: string;
  name: string;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [containerWidth, setContainerWidth] = useState(760);
  const [naturalWidth, setNaturalWidth] = useState(816);
  const [naturalHeight, setNaturalHeight] = useState(0);
  const [zoomMultiplier, setZoomMultiplier] = useState(1);

  const measureDocSize = useCallback(() => {
    const host = hostRef.current;
    if (!host) return;
    const firstSection = host.querySelector<HTMLElement>("section.studio-docx");
    const wrapper = host.querySelector<HTMLElement>(".studio-docx-wrapper");
    const w = firstSection?.offsetWidth || wrapper?.scrollWidth || 816;
    const h = host.scrollHeight || 0;
    if (w > 0) setNaturalWidth(w + 32);
    if (h > 0) setNaturalHeight(h);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const updateWidth = () => {
      if (el.clientWidth > 0) setContainerWidth(el.clientWidth);
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updateWidth);
      return () => window.removeEventListener("resize", updateWidth);
    }
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loading]);

  useEffect(() => {
    const controller = new AbortController();
    const host = hostRef.current;
    setLoading(true);
    setError(null);
    setNaturalHeight(0);
    if (host) host.innerHTML = "";

    void (async () => {
      try {
        const res = await fetch(src, {
          signal: controller.signal,
          credentials: "same-origin",
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} (${res.statusText || "Failed to fetch DOCX"})`);
        }
        const buf = await res.arrayBuffer();
        if (controller.signal.aborted || !hostRef.current) return;

        await renderAsync(buf, hostRef.current, undefined, {
          className: "studio-docx",
          inWrapper: true,
          ignoreWidth: false,
          ignoreHeight: false,
          breakPages: true,
          useBase64URL: true,
        });
        if (controller.signal.aborted) return;
        setLoading(false);
        requestAnimationFrame(measureDocSize);
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Không thể hiển thị file Word (.docx).");
        setLoading(false);
      }
    })();

    return () => {
      controller.abort();
      if (hostRef.current) {
        hostRef.current.innerHTML = "";
      }
    };
  }, [src, measureDocSize]);

  const baseFitScale = Math.min(1, Math.max(0.35, (containerWidth - 24) / Math.max(1, naturalWidth)));
  const scale = Number((baseFitScale * zoomMultiplier).toFixed(3));
  const scaledWidth = Math.round(naturalWidth * scale);
  const scaledHeight = naturalHeight > 0 ? Math.round(naturalHeight * scale) : undefined;

  return (
    <div className="flex flex-col w-full h-full min-h-0 bg-agy-canvas text-zinc-200">
      <style>{`
        .studio-docx-host .studio-docx-wrapper {
          background: transparent !important;
          padding: 12px 16px !important;
          display: flex;
          flex-direction: column;
          align-items: center;
          gap: 14px;
        }
        .studio-docx-host section.studio-docx {
          box-shadow: 0 8px 28px rgba(0, 0, 0, 0.5) !important;
          margin-bottom: 0 !important;
          border-radius: 4px;
        }
      `}</style>

      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-white/[0.08] bg-agy-sidebar shrink-0">
        <span className="text-[11px] font-mono text-zinc-400 truncate" title={name}>{name}</span>
        <div className="flex items-center gap-1">
          <Button
            size="icon-2xs"
            variant="ghost"
            disabled={loading || zoomMultiplier <= 0.6}
            onClick={() => setZoomMultiplier((z) => Math.max(0.6, Number((z - 0.2).toFixed(2))))}
            aria-label="Thu nhỏ"
            title="Thu nhỏ"
          >
            <ZoomOut aria-hidden="true" className="w-3.5 h-3.5" />
          </Button>
          <Button
            size="auto"
            variant="subtle"
            disabled={loading}
            onClick={() => setZoomMultiplier(1)}
            title="Vừa chiều rộng"
            aria-label={`Vừa chiều rộng (${Math.round(zoomMultiplier * 100)}%)`}
            className="h-6 px-2 text-[11px] font-mono tabular-nums"
          >
            {Math.round(zoomMultiplier * 100)}%
          </Button>
          <Button
            size="icon-2xs"
            variant="ghost"
            disabled={loading || zoomMultiplier >= 2}
            onClick={() => setZoomMultiplier((z) => Math.min(2, Number((z + 0.2).toFixed(2))))}
            aria-label="Phóng to"
            title="Phóng to"
          >
            <ZoomIn aria-hidden="true" className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      <div ref={scrollRef} role="region" aria-label={name} tabIndex={0} className="flex-1 min-h-0 overflow-auto overscroll-contain bg-agy-code relative">
        {loading && (
          <div role="status" aria-busy="true" className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-xs text-zinc-400 z-10 bg-agy-code">
            <Loader2 aria-hidden="true" className="w-5 h-5 animate-spin text-agy-accent" />
            <span>Đang dựng tài liệu Word…</span>
          </div>
        )}
        {error ? (
          <div role="alert" className="h-full flex items-center justify-center p-4">
            <div className="max-w-md w-full rounded-xl border border-rose-400/25 bg-rose-500/10 p-5 text-center space-y-2.5 text-xs">
              <FileWarning aria-hidden="true" className="w-7 h-7 text-rose-300 mx-auto" />
              <p className="font-medium text-rose-200">Không xem được file Word này</p>
              <p className="text-rose-200/80 break-words">{error}</p>
              <div className="flex items-center justify-center gap-3 pt-1">
                {downloadSrc && (
                  <a
                    href={downloadSrc}
                    download={name}
                    className="text-amber-200 hover:text-amber-100 underline underline-offset-2"
                  >
                    Tải xuống
                  </a>
                )}
                <a
                  href={src}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-coastal-300 hover:text-coastal-200 underline underline-offset-2"
                >
                  <ExternalLink aria-hidden="true" className="w-3 h-3" />
                  Mở tab mới
                </a>
              </div>
            </div>
          </div>
        ) : (
          <div
            className="mx-auto overflow-hidden"
            style={{
              width: `${scaledWidth}px`,
              ...(scaledHeight ? { height: `${scaledHeight}px` } : {}),
            }}
          >
            <div
              ref={hostRef}
              className="studio-docx-host origin-top-left"
              style={{
                width: `${naturalWidth}px`,
                transform: `scale(${scale})`,
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
