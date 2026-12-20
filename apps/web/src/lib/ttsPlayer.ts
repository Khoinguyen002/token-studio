import { useEffect, useState } from "react";
import { api, type TtsAudioResult } from "./api";

export type TtsPlaybackStatus = "idle" | "loading" | "playing" | "paused";

export interface TtsTurnPlaybackSnapshot {
  status: TtsPlaybackStatus;
  currentTime: number;
  duration: number;
  playbackRate: number;
  voice?: string;
  cached?: boolean;
}

const SPEED_OPTIONS = [1, 1.25, 1.5, 1.75] as const;

interface ActivePlayback {
  turnId: string;
  status: TtsPlaybackStatus;
  currentTime: number;
  duration: number;
  voice?: string;
  cached?: boolean;
}

class TtsPlayerController {
  private audio: HTMLAudioElement | null = null;
  private active: ActivePlayback | null = null;
  private playbackRate = 1;
  private blobCache = new Map<string, { url: string; voice: string; cached: boolean }>();
  private listeners = new Set<() => void>();
  private requestSeq = 0;

  private ensureAudio(): HTMLAudioElement {
    if (this.audio) return this.audio;
    const el = new Audio();
    el.preload = "auto";
    el.addEventListener("loadedmetadata", () => {
      if (!this.active) return;
      this.active = {
        ...this.active,
        duration: Number.isFinite(el.duration) ? el.duration : 0,
      };
      this.emit();
    });
    el.addEventListener("timeupdate", () => {
      if (!this.active) return;
      this.active = {
        ...this.active,
        currentTime: el.currentTime || 0,
        duration: Number.isFinite(el.duration) ? el.duration : this.active.duration,
      };
      this.emit();
    });
    el.addEventListener("play", () => {
      if (!this.active) return;
      this.active = { ...this.active, status: "playing" };
      this.emit();
    });
    el.addEventListener("pause", () => {
      if (!this.active || this.active.status === "idle") return;
      if (el.ended) return;
      this.active = { ...this.active, status: "paused" };
      this.emit();
    });
    el.addEventListener("ended", () => {
      if (!this.active) return;
      this.active = null;
      this.emit();
    });
    el.addEventListener("error", () => {
      if (!this.active) return;
      this.active = null;
      this.emit();
    });
    this.audio = el;
    return el;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private emit(): void {
    for (const fn of this.listeners) {
      fn();
    }
  }

  getSnapshot(turnId: string): TtsTurnPlaybackSnapshot {
    if (!this.active || this.active.turnId !== turnId) {
      return {
        status: "idle",
        currentTime: 0,
        duration: 0,
        playbackRate: this.playbackRate,
      };
    }
    return {
      status: this.active.status,
      currentTime: this.active.currentTime,
      duration: this.active.duration,
      playbackRate: this.playbackRate,
      voice: this.active.voice,
      cached: this.active.cached,
    };
  }

  stop(): void {
    this.requestSeq += 1;
    if (this.audio) {
      this.audio.pause();
      this.audio.currentTime = 0;
    }
    this.active = null;
    this.emit();
  }

  togglePause(turnId: string): void {
    if (!this.active || this.active.turnId !== turnId || !this.audio) return;
    if (this.audio.paused) {
      this.audio.playbackRate = this.playbackRate;
      void this.audio.play();
    } else {
      this.audio.pause();
    }
  }

  cycleRate(): number {
    const idx = SPEED_OPTIONS.indexOf(this.playbackRate as (typeof SPEED_OPTIONS)[number]);
    const next = SPEED_OPTIONS[(idx + 1) % SPEED_OPTIONS.length] ?? 1;
    this.playbackRate = next;
    if (this.audio) {
      this.audio.playbackRate = next;
    }
    this.emit();
    return next;
  }

  clearMemoryCache(): void {
    this.stop();
    for (const entry of this.blobCache.values()) {
      URL.revokeObjectURL(entry.url);
    }
    this.blobCache.clear();
  }

  async playTurn(params: {
    turnId: string;
    sessionId?: string;
    text: string;
  }): Promise<TtsAudioResult | null> {
    const { turnId, sessionId, text } = params;
    const el = this.ensureAudio();

    // If same turn is currently playing/paused, toggle pause instead of restarting
    if (this.active?.turnId === turnId) {
      if (this.active.status === "playing" || this.active.status === "paused") {
        this.togglePause(turnId);
        return null;
      }
      if (this.active.status === "loading") {
        return null;
      }
    }

    const seq = ++this.requestSeq;
    el.pause();

    // Instant replay if already fetched in memory during this page session
    const cachedEntry = this.blobCache.get(turnId);
    if (cachedEntry) {
      this.active = {
        turnId,
        status: "loading",
        currentTime: 0,
        duration: 0,
        voice: cachedEntry.voice,
        cached: true,
      };
      this.emit();
      el.src = cachedEntry.url;
      el.currentTime = 0;
      el.playbackRate = this.playbackRate;
      try {
        await el.play();
      } catch {
        this.active = null;
        this.emit();
      }
      return null;
    }

    this.active = {
      turnId,
      status: "loading",
      currentTime: 0,
      duration: 0,
    };
    this.emit();

    try {
      const res = await api.synthesizeTts(
        sessionId && !turnId.startsWith("opt-") ? { sessionId, turnId } : { text },
      );
      if (seq !== this.requestSeq) {
        return null;
      }
      const objectUrl = URL.createObjectURL(res.blob);
      // Bound in-memory cache to 30 turns
      if (this.blobCache.size >= 30) {
        const oldestKey = this.blobCache.keys().next().value;
        if (oldestKey) {
          const old = this.blobCache.get(oldestKey);
          if (old) URL.revokeObjectURL(old.url);
          this.blobCache.delete(oldestKey);
        }
      }
      this.blobCache.set(turnId, {
        url: objectUrl,
        voice: res.voice,
        cached: res.cached,
      });

      this.active = {
        turnId,
        status: "loading",
        currentTime: 0,
        duration: 0,
        voice: res.voice,
        cached: res.cached,
      };
      this.emit();

      el.src = objectUrl;
      el.currentTime = 0;
      el.playbackRate = this.playbackRate;
      await el.play();
      return res;
    } catch (err) {
      if (seq === this.requestSeq) {
        this.active = null;
        this.emit();
      }
      throw err;
    }
  }
}

export const ttsPlayer = new TtsPlayerController();

export function useTurnTts(turnId: string): TtsTurnPlaybackSnapshot {
  const [snap, setSnap] = useState<TtsTurnPlaybackSnapshot>(() =>
    ttsPlayer.getSnapshot(turnId),
  );

  useEffect(() => {
    setSnap(ttsPlayer.getSnapshot(turnId));
    return ttsPlayer.subscribe(() => {
      const next = ttsPlayer.getSnapshot(turnId);
      setSnap((prev) => {
        if (
          prev.status === next.status &&
          Math.floor(prev.currentTime) === Math.floor(next.currentTime) &&
          Math.floor(prev.duration) === Math.floor(next.duration) &&
          prev.playbackRate === next.playbackRate
        ) {
          return prev;
        }
        return next;
      });
    });
  }, [turnId]);

  return snap;
}
