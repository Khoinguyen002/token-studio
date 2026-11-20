import { useEffect, useRef, useState } from "react";

/**
 * Progressively reveals newly arriving streamed text at 60fps with gentle,
 * capped velocity and word-boundary alignment so fast models feel calm and
 * easy on the eyes instead of flashing harsh blocks.
 * Already-present text on mount or turn switch renders immediately without replay.
 */
export function useSmoothStream(
  targetText: string,
  active: boolean,
  resetKey: string,
): { text: string; isStreamingVisual: boolean } {
  const [displayedLen, setDisplayedLen] = useState<number>(() => targetText.length);
  const [settling, setSettling] = useState(false);
  const displayedLenRef = useRef<number>(targetText.length);
  const targetRef = useRef<string>(targetText);
  const activeRef = useRef<boolean>(active);
  const prevKeyRef = useRef<string>(resetKey);
  const settleTimerRef = useRef<number | null>(null);

  targetRef.current = targetText;
  activeRef.current = active;

  // Reset immediately when switching to a different turn or if target shrinks
  useEffect(() => {
    if (prevKeyRef.current !== resetKey) {
      prevKeyRef.current = resetKey;
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
      setSettling(false);
      displayedLenRef.current = targetText.length;
      setDisplayedLen(targetText.length);
      return;
    }
    if (targetText.length < displayedLenRef.current) {
      displayedLenRef.current = targetText.length;
      setDisplayedLen(targetText.length);
    }
  }, [resetKey, targetText.length]);

  useEffect(() => {
    return () => {
      if (settleTimerRef.current !== null) {
        window.clearTimeout(settleTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const targetLen = targetText.length;
    if (displayedLenRef.current >= targetLen) {
      // Allow the final word's CSS opacity fade-in to finish smoothly before dropping streaming spans
      if (!active && settling) {
        if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
        settleTimerRef.current = window.setTimeout(() => {
          settleTimerRef.current = null;
          setSettling(false);
        }, 280);
      }
      return;
    }

    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    setSettling(true);

    // If turn is already done and backlog is huge, snap instead of lagging behind
    if (!active && targetLen - displayedLenRef.current > 520) {
      displayedLenRef.current = targetLen;
      setDisplayedLen(targetLen);
      setSettling(false);
      return;
    }

    let rafId = 0;
    let lastTs = performance.now();

    const step = (now: number) => {
      const dt = Math.min(48, Math.max(8, now - lastTs));
      lastTs = now;
      const frameScale = dt / 16.67;

      const full = targetRef.current;
      const curr = displayedLenRef.current;
      const remaining = full.length - curr;

      if (remaining <= 0) {
        if (!activeRef.current) {
          settleTimerRef.current = window.setTimeout(() => {
            settleTimerRef.current = null;
            setSettling(false);
          }, 280);
        }
        return;
      }

      // Gentle capped pace so fast token bursts glide in softly without eye strain
      const rateFactor = activeRef.current ? 0.11 : 0.28;
      const minStep = activeRef.current ? 2 : 5;
      const maxStep = activeRef.current
        ? remaining > 320
          ? 24
          : remaining > 140
            ? 14
            : 9
        : 32;
      const rawAdvance = Math.min(
        maxStep,
        Math.max(minStep, Math.ceil(remaining * rateFactor * frameScale)),
      );
      let next = Math.min(full.length, curr + rawAdvance);

      // Snap forward slightly to the next word boundary (up to 8 chars) to prevent mid-word line jitter
      if (next < full.length) {
        const ch = full[next - 1];
        if (ch && !/\s/.test(ch)) {
          const lookaheadEnd = Math.min(full.length, next + 8);
          for (let i = next; i < lookaheadEnd; i++) {
            if (/\s/.test(full[i]!)) {
              next = i + 1;
              break;
            }
          }
        }
      }

      // Avoid splitting a UTF-16 surrogate pair (e.g. emoji)
      if (next < full.length) {
        const code = full.charCodeAt(next - 1);
        if (code >= 0xd800 && code <= 0xdbff) {
          next += 1;
        }
      }

      displayedLenRef.current = next;
      setDisplayedLen(next);

      if (next < full.length) {
        rafId = window.requestAnimationFrame(step);
      } else if (!activeRef.current) {
        settleTimerRef.current = window.setTimeout(() => {
          settleTimerRef.current = null;
          setSettling(false);
        }, 280);
      }
    };

    rafId = window.requestAnimationFrame(step);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [targetText, active, settling]);

  const safeLen = Math.min(displayedLen, targetText.length);
  return {
    text: safeLen === targetText.length ? targetText : targetText.slice(0, safeLen),
    isStreamingVisual: active || safeLen < targetText.length || settling,
  };
}
