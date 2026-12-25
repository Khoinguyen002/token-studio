import { ChevronLeft, ChevronRight, ExternalLink, FileWarning, Loader2, ZoomIn, ZoomOut } from "lucide-react";
import {
  getDocument,
  GlobalWorkerOptions,
  type PDFDocumentLoadingTask,
  type PDFDocumentProxy,
  type RenderTask,
} from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../ui/Button";

// Bust 1-year immutable cache on worker URLs previously served as application/octet-stream.
GlobalWorkerOptions.workerSrc = `${pdfWorkerUrl}${pdfWorkerUrl.includes("?") ? "&" : "?"}v=2`;

interface PdfPageCanvasProps {
  pdfDoc: PDFDocumentProxy;
  pageNumber: number;
  targetWidth: number;
  fallbackAspectRatio: number;
  scrollRoot: HTMLDivElement | null;
  onRegisterEl: (pageNumber: number, el: HTMLDivElement | null) => void;
}

function PdfPageCanvas({
  pdfDoc,
  pageNumber,
  targetWidth,
  fallbackAspectRatio,
  scrollRoot,
  onRegisterEl,
}: PdfPageCanvasProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [nearViewport, setNearViewport] = useState(pageNumber <= 2);
  const [naturalDims, setNaturalDims] = useState<{ width: number; height: number } | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);

  const setRefs = useCallback(
    (el: HTMLDivElement | null) => {
      hostRef.current = el;
      onRegisterEl(pageNumber, el);
    },
    [onRegisterEl, pageNumber],
  );

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setNearViewport(true);
          }
        }
      },
      {
        root: scrollRoot,
        rootMargin: "650px 0px",
        threshold: 0.01,
      },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [scrollRoot]);

  useEffect(() => {
    if (!nearViewport) return;
    let cancelled = false;
    let renderTask: RenderTask | null = null;

    void (async () => {
      try {
        const page = await pdfDoc.getPage(pageNumber);
        if (cancelled) return;
        const baseViewport = page.getViewport({ scale: 1 });
        setNaturalDims((prev) =>
          prev && prev.width === baseViewport.width && prev.height === baseViewport.height
            ? prev
            : { width: baseViewport.width, height: baseViewport.height },
        );

        const canvas = canvasRef.current;
        if (!canvas || targetWidth <= 0) return;
        const scale = targetWidth / Math.max(1, baseViewport.width);
        const viewport = page.getViewport({ scale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
        canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        renderTask = page.render({
          canvas,
          canvasContext: ctx,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        });
        await renderTask.promise;
        if (!cancelled) setRenderError(null);
      } catch (err) {
        if (cancelled) return;
        const name = err instanceof Error ? err.name : "";
        if (name === "RenderingCancelledException") return;
        setRenderError(err instanceof Error ? err.message : "Render page error");
      }
    })();

    return () => {
      cancelled = true;
      try {
        renderTask?.cancel();
      } catch {
        // ignore cancel error
      }
    };
  }, [nearViewport, pdfDoc, pageNumber, targetWidth]);

  const aspect = naturalDims
    ? naturalDims.height / Math.max(1, naturalDims.width)
    : fallbackAspectRatio;
  const displayWidth = Math.max(200, Math.floor(targetWidth));
  const displayHeight = Math.max(120, Math.floor(displayWidth * aspect));

  return (
    <div
      ref={setRefs}
      data-page-number={pageNumber}
      style={{ width: `${displayWidth}px`, minHeight: `${displayHeight}px` }}
      className="relative mx-auto rounded-md border border-white/[0.1] bg-white shadow-[0_8px_28px_rgba(0,0,0,0.45)] overflow-hidden flex items-center justify-center"
    >
      {renderError ? (
        <div role="alert" className="p-4 text-xs text-rose-300 bg-agy-code w-full h-full flex items-center justify-center">
          Không vẽ được trang {pageNumber}: {renderError}
        </div>
      ) : (
        <canvas role="img" aria-label={`Trang ${pageNumber}`} ref={canvasRef} className="block" />
      )}
      <span aria-hidden="true" className="pointer-events-none absolute bottom-1.5 right-2 rounded-full px-1.5 py-0.5 text-[10px] font-mono font-medium bg-zinc-950 text-zinc-100 tabular-nums">
        {pageNumber}
      </span>
    </div>
  );
}

export default function PdfPreview({
  src,
  downloadSrc,
  name,
}: {
  src: string;
  downloadSrc?: string;
  name: string;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pageRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const [scrollRoot, setScrollRoot] = useState<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(720);
  const [zoomFactor, setZoomFactor] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [firstPageAspect, setFirstPageAspect] = useState(1.414);

  const setScrollContainerRef = useCallback((el: HTMLDivElement | null) => {
    scrollRef.current = el;
    setScrollRoot(el);
  }, []);

  const registerPageEl = useCallback((pageNumber: number, el: HTMLDivElement | null) => {
    if (el) pageRefs.current.set(pageNumber, el);
    else pageRefs.current.delete(pageNumber);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const updateWidth = () => {
      const next = el.clientWidth;
      if (next > 0) setContainerWidth(next);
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
    let loadingTask: PDFDocumentLoadingTask | null = null;
    let loadedDoc: PDFDocumentProxy | null = null;

    setLoading(true);
    setError(null);
    setPdfDoc(null);
    setNumPages(0);
    setCurrentPage(1);

    void (async () => {
      try {
        const res = await fetch(src, {
          signal: controller.signal,
          credentials: "same-origin",
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} (${res.statusText || "Failed to fetch PDF"})`);
        }
        const buf = await res.arrayBuffer();
        if (controller.signal.aborted) return;

        loadingTask = getDocument({ data: new Uint8Array(buf) });
        const doc = await loadingTask.promise;
        if (controller.signal.aborted) {
          await loadingTask.destroy();
          return;
        }
        loadedDoc = doc;
        try {
          const p1 = await doc.getPage(1);
          const vp = p1.getViewport({ scale: 1 });
          if (vp.width > 0 && vp.height > 0) {
            setFirstPageAspect(vp.height / vp.width);
          }
        } catch {
          // keep A4 fallback aspect ratio
        }
        if (!controller.signal.aborted) {
          setPdfDoc(doc);
          setNumPages(doc.numPages);
          setLoading(false);
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Không thể tải file PDF.");
        setLoading(false);
      }
    })();

    return () => {
      controller.abort();
      if (loadedDoc) {
        void loadedDoc.cleanup();
      }
      if (loadingTask) {
        void loadingTask.destroy();
      }
    };
  }, [src]);

  useEffect(() => {
    const root = scrollRef.current;
    if (!root || numPages === 0) return;
    const onScroll = () => {
      const rootRect = root.getBoundingClientRect();
      const midY = rootRect.top + rootRect.height * 0.35;
      let bestPage = 1;
      let bestDist = Infinity;
      for (const [pageNo, el] of pageRefs.current.entries()) {
        const rect = el.getBoundingClientRect();
        const dist =
          midY >= rect.top && midY <= rect.bottom
            ? 0
            : Math.min(Math.abs(rect.top - midY), Math.abs(rect.bottom - midY));
        if (dist < bestDist) {
          bestDist = dist;
          bestPage = pageNo;
        }
      }
      setCurrentPage(bestPage);
    };
    root.addEventListener("scroll", onScroll, { passive: true });
    return () => root.removeEventListener("scroll", onScroll);
  }, [numPages]);

  const scrollToPage = useCallback(
    (nextPage: number) => {
      const clamped = Math.min(Math.max(1, nextPage), Math.max(1, numPages));
      const el = pageRefs.current.get(clamped);
      if (el) {
        el.scrollIntoView({
          behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
          block: "start",
        });
        setCurrentPage(clamped);
      }
    },
    [numPages],
  );

  const fitWidth = Math.max(240, Math.min(containerWidth - 28, 920));
  const targetWidth = Math.round(fitWidth * zoomFactor);

  return (
    <div className="flex flex-col w-full h-full min-h-0 bg-agy-canvas text-zinc-200">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-white/[0.08] bg-agy-sidebar shrink-0">
        <div className="flex items-center gap-1">
          <Button
            size="icon-2xs"
            variant="ghost"
            disabled={loading || numPages <= 1 || currentPage <= 1}
            onClick={() => scrollToPage(currentPage - 1)}
            aria-label="Trang trước"
            title="Trang trước"
          >
            <ChevronLeft aria-hidden="true" className="w-3.5 h-3.5" />
          </Button>
          <span className="px-1.5 text-[11px] font-mono text-zinc-300 tabular-nums">
            {numPages > 0 ? `Trang ${currentPage} / ${numPages}` : "PDF"}
          </span>
          <Button
            size="icon-2xs"
            variant="ghost"
            disabled={loading || numPages <= 1 || currentPage >= numPages}
            onClick={() => scrollToPage(currentPage + 1)}
            aria-label="Trang sau"
            title="Trang sau"
          >
            <ChevronRight aria-hidden="true" className="w-3.5 h-3.5" />
          </Button>
        </div>

        <div className="flex items-center gap-1">
          <Button
            size="icon-2xs"
            variant="ghost"
            disabled={loading || zoomFactor <= 0.5}
            onClick={() => setZoomFactor((z) => Math.max(0.5, Number((z - 0.2).toFixed(2))))}
            aria-label="Thu nhỏ"
            title="Thu nhỏ"
          >
            <ZoomOut aria-hidden="true" className="w-3.5 h-3.5" />
          </Button>
          <Button
            size="auto"
            variant="subtle"
            disabled={loading}
            onClick={() => setZoomFactor(1)}
            title="Vừa chiều rộng"
            aria-label={`Vừa chiều rộng (${Math.round(zoomFactor * 100)}%)`}
            className="h-6 px-2 text-[11px] font-mono tabular-nums"
          >
            {Math.round(zoomFactor * 100)}%
          </Button>
          <Button
            size="icon-2xs"
            variant="ghost"
            disabled={loading || zoomFactor >= 2.5}
            onClick={() => setZoomFactor((z) => Math.min(2.5, Number((z + 0.2).toFixed(2))))}
            aria-label="Phóng to"
            title="Phóng to"
          >
            <ZoomIn aria-hidden="true" className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      <div ref={setScrollContainerRef} role="region" aria-label={name} tabIndex={0} className="flex-1 min-h-0 overflow-auto overscroll-contain bg-agy-code p-3 sm:p-4">
        {loading ? (
          <div role="status" aria-busy="true" className="h-full flex flex-col items-center justify-center gap-2 text-xs text-zinc-400">
            <Loader2 aria-hidden="true" className="w-5 h-5 animate-spin text-agy-accent" />
            <span>Đang tải tài liệu PDF…</span>
          </div>
        ) : error ? (
          <div role="alert" className="h-full flex items-center justify-center p-4">
            <div className="max-w-md w-full rounded-xl border border-rose-400/25 bg-rose-500/10 p-5 text-center space-y-2.5 text-xs">
              <FileWarning aria-hidden="true" className="w-7 h-7 text-rose-300 mx-auto" />
              <p className="font-medium text-rose-200">Không xem được file PDF này</p>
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
        ) : pdfDoc ? (
          <div className="space-y-3 pb-2">
            {Array.from({ length: numPages }, (_, i) => (
              <PdfPageCanvas
                key={i + 1}
                pdfDoc={pdfDoc}
                pageNumber={i + 1}
                targetWidth={targetWidth}
                fallbackAspectRatio={firstPageAspect}
                scrollRoot={scrollRoot}
                onRegisterEl={registerPageEl}
              />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
