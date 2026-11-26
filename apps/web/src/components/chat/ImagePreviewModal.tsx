import { ChevronLeft, ChevronRight, ExternalLink, ImageOff, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { MediaKind } from "../../lib/media";
import { Button } from "../ui/Button";
import { ModalShell } from "../ModalShell";
import { formatBytes } from "./formatters";

export interface PreviewImageItem {
  src: string;
  name: string;
  size?: number;
  /** Defaults to "image"; "video"/"audio" render native media players. */
  kind?: MediaKind;
}

export interface ImagePreviewState {
  images: PreviewImageItem[];
  index: number;
}

function MediaViewer({ item }: { item: PreviewImageItem }) {
  const kind = item.kind ?? "image";
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <div className="flex w-[min(90vw,520px)] flex-col items-center gap-2 rounded-xl border border-white/[0.12] bg-agy-code p-8 text-center text-xs text-zinc-400">
        <ImageOff className="h-8 w-8 text-zinc-500" />
        <p className="font-medium text-zinc-200">Không tải được tài nguyên</p>
        <p className="text-zinc-500">
          File có thể quá lớn (&gt;4 MB trên node) hoặc node đang offline.
        </p>
        <a
          href={item.src}
          target="_blank"
          rel="noopener noreferrer"
          className="text-amber-200/90 hover:text-amber-100 underline underline-offset-2"
        >
          Mở tab mới
        </a>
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
      alt={item.name}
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

  return (
    <ModalShell
      open
      onClose={onClose}
      ariaLabel={`Media preview: ${current.name}`}
      variant="fullscreen"
      zIndexClass="z-[80]"
      backdropClassName="bg-black/80 sm:backdrop-blur-sm"
      panelClassName="relative flex flex-col items-center justify-center gap-2.5 sm:max-w-[92vw] sm:max-h-[90vh]"
    >
      <div className="w-full max-w-[90vw] flex items-center justify-between gap-3 px-3 py-1.5 rounded-xl bg-agy-surface/95 border border-white/[0.1] shadow-lg">
        <div className="flex items-center gap-2 min-w-0 text-xs text-zinc-200">
          <span className="truncate font-medium">{current.name}</span>
          {current.size ? (
            <span className="text-[11px] font-mono text-zinc-500 shrink-0">
              {formatBytes(current.size)}
            </span>
          ) : null}
          {count > 1 && (
            <span className="text-[11px] font-mono text-zinc-400 shrink-0">
              {safeIndex + 1} / {count}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <a
            href={current.src}
            target="_blank"
            rel="noopener noreferrer"
            title="Mở tab mới"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.08] transition-colors"
          >
            <ExternalLink className="w-4 h-4" />
          </a>
          <Button
            size="icon-sm"
            onClick={onClose}
            aria-label="Close preview"
            className="text-zinc-400 hover:text-zinc-100 shrink-0"
          >
            <X className="w-4 h-4" />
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
            <ChevronLeft className="w-4 h-4" />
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
            <ChevronRight className="w-4 h-4" />
          </Button>
        )}
      </div>
    </ModalShell>
  );
}
