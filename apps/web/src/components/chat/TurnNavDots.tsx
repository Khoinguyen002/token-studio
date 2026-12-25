import type { StoredTurn } from "@studio/protocol";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { cn } from "../../lib/cn";
import { normalizeDefaultAdapter, providerDisplayName } from "../../lib/defaultModel";
import { doesJumpLandAtBottom } from "./chat-scroll";

interface TurnNavDotsProps {
  turns: StoredTurn[];
  scrollRef: RefObject<HTMLDivElement | null>;
  onBeforeJump?: (turn: StoredTurn, meta: { landsAtBottom: boolean }) => void;
}

export const TurnNavDots = memo(function TurnNavDots({
  turns,
  scrollRef,
  onBeforeJump,
}: TurnNavDotsProps) {
  const questionTurns = useMemo(
    () => turns.filter((t) => (!t.trigger || t.trigger === "user") && t.prompt.trim().length > 0),
    [turns],
  );

  const [activeId, setActiveId] = useState<string | null>(null);
  const [hovered, setHovered] = useState<{ turn: StoredTurn; top: number } | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const syncActiveFromScroll = useCallback(() => {
    const container = scrollRef.current;
    if (!container || questionTurns.length === 0) return;

    const { scrollTop, scrollHeight, clientHeight } = container;
    // Near the bottom -> always highlight the latest question.
    if (scrollHeight - scrollTop - clientHeight <= 32) {
      const last = questionTurns[questionTurns.length - 1];
      if (last) setActiveId(last.id);
      return;
    }

    const containerRect = container.getBoundingClientRect();
    const anchorY = containerRect.top + Math.min(140, clientHeight * 0.28);
    let bestId = questionTurns[0]!.id;
    for (const t of questionTurns) {
      const el = container.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(t.id)}"]`);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top <= anchorY) {
        bestId = t.id;
      } else {
        break;
      }
    }
    setActiveId(bestId);
  }, [questionTurns, scrollRef]);

  useEffect(() => {
    const container = scrollRef.current;
    if (!container || questionTurns.length < 2) return;

    let rafId: number | null = null;
    const onScroll = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        syncActiveFromScroll();
      });
    };

    syncActiveFromScroll();
    container.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      container.removeEventListener("scroll", onScroll);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [questionTurns.length, scrollRef, syncActiveFromScroll]);

  // Keep the active dot scrolled into view inside the dot rail for very long chats.
  useEffect(() => {
    const list = listRef.current;
    if (!activeId || !list) return;
    const dotEl = list.querySelector<HTMLElement>(
      `[data-dot-turn-id="${CSS.escape(activeId)}"]`,
    );
    if (!dotEl) return;
    const dotTop = dotEl.offsetTop;
    const dotBottom = dotTop + dotEl.offsetHeight;
    if (dotTop < list.scrollTop) {
      list.scrollTop = dotTop;
    } else if (dotBottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = dotBottom - list.clientHeight;
    }
  }, [activeId]);

  const jumpToTurn = useCallback(
    (turn: StoredTurn) => {
      const container = scrollRef.current;
      if (!container) return;
      const el = container.querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(turn.id)}"]`);
      if (!el) return;
      setActiveId(turn.id);
      const landsAtBottom = doesJumpLandAtBottom({
        currentScrollTop: container.scrollTop,
        targetRelTop: el.getBoundingClientRect().top - container.getBoundingClientRect().top,
        scrollMarginTop: Number.parseFloat(window.getComputedStyle(el).scrollMarginTop) || 0,
        scrollHeight: container.scrollHeight,
        clientHeight: container.clientHeight,
      });
      onBeforeJump?.(turn, { landsAtBottom });
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      el.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
    },
    [scrollRef, onBeforeJump],
  );

  if (questionTurns.length < 2) return null;

  const effectiveActiveId = activeId ?? questionTurns[questionTurns.length - 1]?.id ?? null;

  return (
    <nav
      ref={railRef}
      aria-label="Điều hướng các câu hỏi"
      onMouseLeave={() => setHovered(null)}
      className="hidden md:flex flex-col items-center absolute left-2 top-1/2 -translate-y-1/2 z-20 select-none"
    >
      <div
        ref={listRef}
        className="relative flex flex-col items-center max-h-[52vh] overflow-y-auto overscroll-contain py-1.5 px-1 rounded-full [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {questionTurns.map((turn, idx) => {
          const isActive = turn.id === effectiveActiveId;
          const isTurnLive = turn.status === "running" || turn.status === "queued";
          const isError = turn.status === "error";
          const questionNumber = idx + 1;
          const previewText = turn.prompt.replace(/\s+/g, " ").trim();

          return (
            <button
              key={turn.id}
              type="button"
              data-dot-turn-id={turn.id}
              aria-label={`Câu ${questionNumber}: ${previewText.slice(0, 80)}`}
              aria-current={isActive ? "true" : undefined}
              onClick={() => jumpToTurn(turn)}
              onMouseEnter={(e) => {
                const railRect = railRef.current?.getBoundingClientRect();
                const btnRect = e.currentTarget.getBoundingClientRect();
                if (!railRect) return;
                setHovered({
                  turn,
                  top: btnRect.top - railRect.top + btnRect.height / 2,
                });
              }}
              onFocus={(e) => {
                const railRect = railRef.current?.getBoundingClientRect();
                const btnRect = e.currentTarget.getBoundingClientRect();
                if (!railRect) return;
                setHovered({
                  turn,
                  top: btnRect.top - railRect.top + btnRect.height / 2,
                });
              }}
              onBlur={() => setHovered(null)}
              className="group/dot relative flex items-center justify-center w-6 h-4.5 shrink-0 cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-agy-accent/60 rounded-full"
            >
              <span
                className={cn(
                  "block rounded-full transition-[background-color,transform,box-shadow] duration-150",
                  isTurnLive
                    ? "w-1.5 h-1.5 bg-agy-accent animate-pulse"
                    : isActive
                      ? "w-1.5 h-1.5 bg-zinc-200 shadow-[0_0_6px_rgba(244,244,246,0.35)]"
                      : isError
                        ? "w-1.5 h-1.5 bg-rose-400/65 group-hover/dot:bg-rose-300 group-hover/dot:scale-125"
                        : "w-1.5 h-1.5 bg-white/[0.18] group-hover/dot:bg-zinc-300 group-hover/dot:scale-125",
                )}
              />
            </button>
          );
        })}
      </div>

      {hovered && (
        <div
          role="tooltip"
          style={{ top: `${hovered.top}px` }}
          className="pointer-events-none absolute left-full ml-2 -translate-y-1/2 w-64 max-w-[38vw] rounded-xl bg-agy-elevated/95 px-2.5 py-2 shadow-[0_12px_32px_rgba(0,0,0,0.65)] backdrop-blur-md"
        >
          <div className="flex items-center justify-between gap-2 text-[10px] font-mono text-zinc-400 mb-1">
            <span className="text-agy-accent">#{hovered.turn.seq}</span>
            <span className="truncate">
              {providerDisplayName(normalizeDefaultAdapter(hovered.turn.adapterId))}
            </span>
          </div>
          <p className="text-[11.5px] leading-snug text-zinc-200 line-clamp-2 break-words">
            {hovered.turn.prompt.replace(/\s+/g, " ").trim()}
          </p>
        </div>
      )}
    </nav>
  );
});
