import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileArchive,
  ImageOff,
  Loader2,
  X,
} from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { appendDownloadParam, type PreviewFileKind } from "../../lib/media";
import { ModalShell } from "../ModalShell";
import { Button } from "../ui/Button";
import { formatBytes } from "./formatters";

const PdfPreview = lazy(() => import("./previews/PdfPreview"));
const SpreadsheetPreview = lazy(() => import("./previews/SpreadsheetPreview"));
const DocxPreview = lazy(() => import("./previews/DocxPreview"));
const TextFilePreview = lazy(() => import("./previews/TextFilePreview"));

export interface PreviewImageItem {
  src: string;
  downloadSrc?: string;
  name: string;
  size?: number;
  mimeType?: string;
  /** Defaults to "image"; supports video/audio/pdf/spreadsheet/docx/text/binary. */
  kind?: PreviewFileKind;
}

export interface ImagePreviewState {
  images: PreviewImageItem[];
  index: number;
}

function isDocumentPreviewKind(kind: PreviewFileKind): boolean {
  return kind === "pdf" || kind === "spreadsheet" || kind === "docx" || kind === "text";
}

function PreviewLoadingFallback() {
  return (
    <div className="w-full h-full flex flex-col items-center justify-center gap-2 bg-agy-code text-xs text-zinc-400">
      <Loader2 aria-hidden="true" className="w-5 h-5 animate-spin text-agy-accent" />
      <span>Đang khởi tạo trình xem tệp…</span>
    </div>
  );
}

function MediaViewer({ item }: { item: PreviewImageItem }) {
  const kind: PreviewFileKind = item.kind ?? "image";
  const [failed, setFailed] = useState(false);
  const downloadHref = item.downloadSrc ?? appendDownloadParam(item.src);

  if (failed) {
    return (
      <div className="flex w-[min(90vw,520px)] flex-col items-center gap-2 rounded-xl border border-white/[0.12] bg-agy-code p-8 text-center text-xs text-zinc-400">
        <ImageOff aria-hidden="true" className="h-8 w-8 text-zinc-500" />
        <p className="font-medium text-zinc-200">Không tải được tài nguyên</p>
        <p className="text-zinc-500">
          File có thể quá lớn (&gt;10 MB) hoặc node đang offline.
        </p>
        <div className="flex items-center gap-4 pt-1">
          <a
            href={downloadHref}
            download={item.name}
            className="text-amber-200/90 hover:text-amber-100 underline underline-offset-2"
          >
            Tải xuống
          </a>
          <a
            href={item.src}
            target="_blank"
            rel="noopener noreferrer"
            className="text-coastal-300 hover:text-coastal-200 underline underline-offset-2"
          >
            Mở tab mới
          </a>
        </div>
      </div>
    );
  }

  if (kind === "pdf" || kind === "spreadsheet" || kind === "docx" || kind === "text") {
    return (
      <div className="w-[94vw] sm:w-[min(92vw,1080px)] h-[78vh] sm:h-[82vh] rounded-xl border border-white/[0.12] bg-agy-canvas overflow-hidden shadow-[0_24px_80px_rgba(0,0,0,0.85)]">
        <Suspense fallback={<PreviewLoadingFallback />}>
          {kind === "pdf" ? (
            <PdfPreview src={item.src} downloadSrc={downloadHref} name={item.name} />
          ) : kind === "spreadsheet" ? (
            <SpreadsheetPreview
              src={item.src}
              downloadSrc={downloadHref}
              name={item.name}
              mimeType={item.mimeType}
            />
          ) : kind === "docx" ? (
            <DocxPreview src={item.src} downloadSrc={downloadHref} name={item.name} />
          ) : (
            <TextFilePreview src={item.src} name={item.name} mimeType={item.mimeType} />
          )}
        </Suspense>
      </div>
    );
  }

  if (kind === "binary") {
    return (
      <div className="flex w-[min(90vw,520px)] flex-col items-center gap-3 rounded-xl border border-white/[0.12] bg-agy-code p-7 text-center text-xs text-zinc-400 shadow-[0_24px_80px_rgba(0,0,0,0.85)]">
        <span className="w-11 h-11 rounded-xl bg-white/[0.04] border border-white/[0.08] flex items-center justify-center">
          <FileArchive aria-hidden="true" className="w-5 h-5 text-amber-300" />
        </span>
        <div className="space-y-1 max-w-full">
          <p className="font-medium text-zinc-100 truncate px-2">{item.name}</p>
          <p className="text-[11px] font-mono text-zinc-500">
            {[item.size ? formatBytes(item.size) : null, item.mimeType].filter(Boolean).join(" · ") ||
              "Tệp nhị phân"}
          </p>
        </div>
        <p className="text-zinc-400">
          Định dạng này chưa hỗ trợ xem trực tiếp trên trình duyệt — tải xuống để mở bằng ứng dụng phù hợp.
        </p>
        <div className="flex items-center gap-2 pt-1">
          <a
            href={downloadHref}
            download={item.name}
            className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-full bg-agy-accent text-zinc-950 font-medium text-xs hover:brightness-110 transition-[filter]"
          >
            <Download aria-hidden="true" className="w-3.5 h-3.5" />
            Tải xuống
          </a>
          <a
            href={item.src}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 h-8 px-3.5 rounded-full bg-agy-surface border border-white/[0.1] text-zinc-200 hover:bg-agy-elevated text-xs transition-colors"
          >
            <ExternalLink aria-hidden="true" className="w-3.5 h-3.5" />
            Mở tab mới
          </a>
        </div>
      </div>
    );
  }

  if (kind === "video") {
    return (
      <video
        key={item.src}
        src={item.src}
        controls
        autoPlay
        playsInline
        preload="metadata"
        onError={() => setFailed(true)}
        className="max-w-[90vw] max-h-[80vh] w-auto h-auto min-w-[min(76vw,420px)] rounded-xl border border-white/[0.12] bg-black shadow-[0_24px_80px_rgba(0,0,0,0.85)]"
      />
    );
  }

  if (kind === "audio") {
    return (
      <div className="w-[min(90vw,520px)] rounded-xl border border-white/[0.12] bg-agy-code p-5 shadow-[0_24px_80px_rgba(0,0,0,0.85)]">
        <audio
          key={item.src}
          src={item.src}
          controls
          autoPlay
          preload="metadata"
          onError={() => setFailed(true)}
          className="w-full"
        />
      </div>
    );
  }

  return (
    <img
      src={item.src}
      decoding="async"
      alt={item.name}
      draggable={false}
      onError={() => setFailed(true)}
      className="max-w-[90vw] max-h-[80vh] w-auto h-auto min-w-[min(76vw,420px)] min-h-[min(62vh,420px)] object-contain rounded-xl border border-white/[0.12] bg-agy-code shadow-[0_24px_80px_rgba(0,0,0,0.85)] select-none"
    />
  );
}

export function ImagePreviewModal({
  preview,
  onChangeIndex,
  onClose,
}: {
  preview: ImagePreviewState;
  onChangeIndex: (nextIndex: number) => void;
  onClose: () => void;
}) {
  const count = preview.images.length;
  const safeIndex = Math.min(Math.max(0, preview.index), Math.max(0, count - 1));
  const current = preview.images[safeIndex];

  // Escape + backdrop dismiss live in ModalShell; arrows stay local.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA")) {
        return;
      }
      if (e.key === "ArrowLeft" && count > 1) {
        e.preventDefault();
        onChangeIndex((safeIndex - 1 + count) % count);
      } else if (e.key === "ArrowRight" && count > 1) {
        e.preventDefault();
        onChangeIndex((safeIndex + 1) % count);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [count, safeIndex, onChangeIndex]);

  if (!current) return null;

  const currentKind: PreviewFileKind = current.kind ?? "image";
  const isDocument = isDocumentPreviewKind(currentKind);
  const downloadHref = current.downloadSrc ?? appendDownloadParam(current.src);

  return (
    <ModalShell
      open
      onClose={onClose}
      ariaLabel={`File preview: ${current.name}`}
      variant="fullscreen"
      zIndexClass="z-[80]"
      backdropClassName="bg-black/80 sm:backdrop-blur-sm"
      panelClassName="relative flex flex-col items-center justify-center gap-2.5 sm:max-w-[95vw] sm:max-h-[92vh]"
    >
      <div
        className={
          isDocument
            ? "w-[94vw] sm:w-[min(92vw,1080px)] flex items-center justify-between gap-3 px-3 py-1.5 rounded-xl bg-agy-surface/95 border border-white/[0.1]"
            : "w-full max-w-[90vw] flex items-center justify-between gap-3 px-3 py-1.5 rounded-xl bg-agy-surface/95 border border-white/[0.1]"
        }
      >
        <div className="flex items-center gap-2 min-w-0 text-xs text-zinc-200">
          <span className="truncate font-medium">{current.name}</span>
          {current.size ? (
            <span className="text-[11px] font-mono tabular-nums text-zinc-500 shrink-0">
              {formatBytes(current.size)}
            </span>
          ) : null}
          {count > 1 && (
            <span aria-live="polite" className="text-[11px] font-mono tabular-nums text-zinc-400 shrink-0">
              {safeIndex + 1} / {count}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <a
            href={downloadHref}
            download={current.name}
            title="Tải xuống"
            aria-label={`Tải xuống ${current.name}`}
            className="inline-flex h-8 w-8 sm:h-7 sm:w-7 items-center justify-center rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.08] transition-colors"
          >
            <Download aria-hidden="true" className="w-4 h-4" />
          </a>
          <a
            href={current.src}
            target="_blank"
            rel="noopener noreferrer"
            title="Mở tab mới"
            aria-label="Mở tab mới"
            className="inline-flex h-8 w-8 sm:h-7 sm:w-7 items-center justify-center rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.08] transition-colors"
          >
            <ExternalLink aria-hidden="true" className="w-4 h-4" />
          </a>
          <Button
            size="icon-sm"
            onClick={onClose}
            aria-label="Close preview"
            className="text-zinc-400 hover:text-zinc-100 shrink-0"
          >
            <X aria-hidden="true" className="w-4 h-4" />
          </Button>
        </div>
      </div>

      <div className="relative flex items-center justify-center">
        {count > 1 && (
          <Button
            variant="bare"
            size="icon-md"
            onClick={() => onChangeIndex((safeIndex - 1 + count) % count)}
            aria-label="Previous item"
            className="absolute left-2 z-10 bg-black/65 hover:bg-black/85 border border-white/[0.14] text-zinc-200 hover:text-white"
          >
            <ChevronLeft aria-hidden="true" className="w-4 h-4" />
          </Button>
        )}

        <MediaViewer key={current.src} item={current} />

        {count > 1 && (
          <Button
            variant="bare"
            size="icon-md"
            onClick={() => onChangeIndex((safeIndex + 1) % count)}
            aria-label="Next item"
            className="absolute right-2 z-10 bg-black/65 hover:bg-black/85 border border-white/[0.14] text-zinc-200 hover:text-white"
          >
            <ChevronRight aria-hidden="true" className="w-4 h-4" />
          </Button>
        )}
      </div>
    </ModalShell>
  );
}
