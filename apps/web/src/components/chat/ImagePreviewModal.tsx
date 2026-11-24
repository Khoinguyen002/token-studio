import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { useEffect } from "react";
import { Button } from "../ui/Button";
import { ModalShell } from "../ModalShell";
import { formatBytes } from "./formatters";

export interface PreviewImageItem {
  src: string;
  name: string;
  size?: number;
}

export interface ImagePreviewState {
  images: PreviewImageItem[];
  index: number;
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
      ariaLabel={`Image preview: ${current.name}`}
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
        <Button
          size="icon-sm"
          onClick={onClose}
          aria-label="Close preview"
          className="text-zinc-400 hover:text-zinc-100 shrink-0"
        >
          <X className="w-4 h-4" />
        </Button>
      </div>

      <div className="relative flex items-center justify-center">
        {count > 1 && (
          <Button
            variant="bare"
            size="icon-md"
            onClick={() => onChangeIndex((safeIndex - 1 + count) % count)}
            aria-label="Previous image"
            className="absolute left-2 z-10 bg-black/65 hover:bg-black/85 border border-white/[0.14] text-zinc-200 hover:text-white"
          >
            <ChevronLeft className="w-4 h-4" />
          </Button>
        )}

        <img
          src={current.src}
          alt={current.name}
          className="max-w-[90vw] max-h-[80vh] w-auto h-auto min-w-[min(76vw,420px)] min-h-[min(62vh,420px)] object-contain rounded-xl border border-white/[0.12] bg-agy-code shadow-[0_24px_80px_rgba(0,0,0,0.85)] select-none"
        />

        {count > 1 && (
          <Button
            variant="bare"
            size="icon-md"
            onClick={() => onChangeIndex((safeIndex + 1) % count)}
            aria-label="Next image"
            className="absolute right-2 z-10 bg-black/65 hover:bg-black/85 border border-white/[0.14] text-zinc-200 hover:text-white"
          >
            <ChevronRight className="w-4 h-4" />
          </Button>
        )}
      </div>
    </ModalShell>
  );
}
