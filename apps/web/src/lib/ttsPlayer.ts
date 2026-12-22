import { useEffect, useState } from "react";
import type { TtsPlanResponse } from "@studio/protocol";
import { api } from "./api";

export type TtsPlaybackStatus = "idle" | "loading" | "playing" | "paused";

export interface TtsTurnPlaybackSnapshot {
  status: TtsPlaybackStatus;
  currentTime: number;
  duration: number;
  playbackRate: number;
  voice?: string;
  cached?: boolean;
  fallbackFrom?: string;
  /** 0-based index of the chunk currently playing/loading. */
  chunkIndex: number;
  chunkCount: number;
}

export interface TtsPlayTurnResult {
  voice: string;
  fallbackFrom?: string;
  chunkCount: number;
}

const SPEED_OPTIONS = [1, 1.25, 1.5, 1.75] as const;
const MAX_CACHED_TURNS = 30;

interface PreparedChunk {
  index: number;
  url: string;
  voice: string;
  cached: boolean;
}

interface TurnCacheEntry {
  turnId: string;
  voice: string;
  fallbackFrom?: string;
  chunkCount: number;
  urls: Array<string | undefined>;
  cachedFlags: boolean[];
  complete: boolean;
  cachedAll: boolean;
}

interface ActiveSession {
  seq: number;
  turnId: string;
  controller: AbortController;
  status: TtsPlaybackStatus;
  voice?: string;
  fallbackFrom?: string;
  cached: boolean;
  chunkCount: number;
  chunkIndex: number;
  speakingRate: number;
  plan?: TtsPlanResponse;
  cacheEntry: TurnCacheEntry | null;
  fromMemoryCache: boolean;
  ready: Map<number, PreparedChunk>;
  inFlightIndex: number | null;
  waitingForNext: boolean;
  pausedByUser: boolean;
  hasActiveAudio: boolean;
  elapsedBeforeCurrent: number;
  chunkDurations: number[];
  onError?: (err: unknown) => void;
  errorNotified: boolean;
  terminal: boolean;
}

function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

function assertChunkMatchesPlan(
  plan: TtsPlanResponse,
  res: { provider?: string; voice?: string },
): void {
  if (res.provider && res.provider !== plan.provider) {
    throw new Error(
      `Phản hồi TTS không khớp kế hoạch (provider: ${res.provider} không khớp ${plan.provider}).`,
    );
  }
  if (res.voice && res.voice !== plan.voice) {
    throw new Error(
      `Phản hồi TTS không khớp kế hoạch (voice: ${res.voice} không khớp ${plan.voice}).`,
    );
  }
}

class TtsPlayerController {
  private audio: HTMLAudioElement | null = null;
  private session: ActiveSession | null = null;
  private playbackRate = 1;
  private turnCache = new Map<string, TurnCacheEntry>();
  private listeners = new Set<() => void>();
  private requestSeq = 0;

  private ensureAudio(): HTMLAudioElement {
    if (this.audio) return this.audio;
    const el = new Audio();
    el.preload = "auto";
    el.addEventListener("loadedmetadata", () => {
      const s = this.session;
      if (!s || s.terminal) return;
      if (Number.isFinite(el.duration) && el.duration > 0) {
        s.chunkDurations[s.chunkIndex] = el.duration;
      }
      this.emit();
    });
    el.addEventListener("timeupdate", () => {
      const s = this.session;
      if (!s || s.terminal || s.waitingForNext) return;
      this.emit();
    });
    el.addEventListener("play", () => {
      const s = this.session;
      if (!s || s.terminal) return;
      s.status = "playing";
      this.emit();
    });
    el.addEventListener("pause", () => {
      const s = this.session;
      if (!s || s.terminal || el.ended) return;
      if (s.pausedByUser) {
        s.status = "paused";
        this.emit();
      }
    });
    el.addEventListener("ended", () => {
      const s = this.session;
      // The shared element may have switched sources since this event was queued.
      if (!s || s.terminal || !s.hasActiveAudio || !el.ended) return;
      this.handleChunkEnded(s);
    });
    el.addEventListener("error", () => {
      const s = this.session;
      if (!s || s.terminal || !el.getAttribute("src")) return;
      this.failMidStream(s, new Error("Không thể phát audio TTS."));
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

  private sumDurationsBefore(session: ActiveSession, count: number): number {
    let total = 0;
    for (let i = 0; i < count && i < session.chunkDurations.length; i += 1) {
      const d = session.chunkDurations[i] ?? 0;
      if (Number.isFinite(d) && d > 0) total += d;
    }
    return total;
  }

  private knownDuration(session: ActiveSession): number {
    return this.sumDurationsBefore(session, session.chunkDurations.length);
  }

  getSnapshot(turnId: string): TtsTurnPlaybackSnapshot {
    const s = this.session;
    if (!s || s.turnId !== turnId) {
      return {
        status: "idle",
        currentTime: 0,
        duration: 0,
        playbackRate: this.playbackRate,
        chunkIndex: 0,
        chunkCount: 0,
      };
    }
    const el = this.audio;
    const currentTime =
      s.hasActiveAudio && el
        ? s.elapsedBeforeCurrent + (Number.isFinite(el.currentTime) ? el.currentTime : 0)
        : s.elapsedBeforeCurrent;
    return {
      status: s.status,
      currentTime,
      duration: this.knownDuration(s),
      playbackRate: this.playbackRate,
      voice: s.voice,
      cached: s.cached,
      fallbackFrom: s.fallbackFrom,
      chunkIndex: s.chunkIndex,
      chunkCount: s.chunkCount,
    };
  }

  private cleanupCacheEntry(turnId: string, entry: TurnCacheEntry): void {
    for (const url of entry.urls) {
      if (url) URL.revokeObjectURL(url);
    }
    entry.urls.fill(undefined);
    if (this.turnCache.get(turnId) === entry) {
      this.turnCache.delete(turnId);
    }
  }

  private terminateSession(abort: boolean): void {
    const s = this.session;
    this.session = null;
    if (!s) return;
    s.terminal = true;
    if (abort) {
      s.controller.abort();
    }
    if (s.cacheEntry && !s.cacheEntry.complete) {
      this.cleanupCacheEntry(s.turnId, s.cacheEntry);
    }
  }

  stop(): void {
    this.requestSeq += 1;
    this.terminateSession(true);
    if (this.audio) {
      this.audio.pause();
      try {
        this.audio.currentTime = 0;
      } catch {
        // ignore
      }
      try {
        this.audio.removeAttribute("src");
        this.audio.load();
      } catch {
        // ignore
      }
    }
    this.emit();
  }

  togglePause(turnId: string): void {
    const s = this.session;
    if (!s || s.turnId !== turnId || s.status === "idle") return;
    const el = this.ensureAudio();

    if (!s.pausedByUser) {
      s.pausedByUser = true;
      if (s.hasActiveAudio && !s.waitingForNext) {
        el.pause();
      }
      s.status = "paused";
      this.emit();
      return;
    }

    // Resume
    s.pausedByUser = false;
    if (s.waitingForNext) {
      let ready = s.ready.get(s.chunkIndex);
      if (!ready) {
        const cachedUrl = s.cacheEntry?.urls[s.chunkIndex];
        if (cachedUrl) {
          ready = {
            index: s.chunkIndex,
            url: cachedUrl,
            voice: s.voice ?? "",
            cached: s.cacheEntry?.cachedFlags[s.chunkIndex] ?? true,
          };
        }
      }
      if (ready) {
        s.ready.delete(s.chunkIndex);
        void this.startChunk(s, s.chunkIndex, ready).catch((err) => {
          this.handleChunkPlayError(s, err);
        });
      } else {
        s.status = "loading";
        this.emit();
        this.ensurePrefetch(s, s.chunkIndex);
      }
      return;
    }
    if (s.hasActiveAudio) {
      el.playbackRate = this.playbackRate;
      void el.play().catch((err) => {
        this.handleChunkPlayError(s, err);
      });
      return;
    }
    // Still loading the first chunk: go back to buffering; playback starts when it resolves.
    s.status = "loading";
    this.emit();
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
    for (const entry of this.turnCache.values()) {
      for (const url of entry.urls) {
        if (url) URL.revokeObjectURL(url);
      }
      entry.urls.fill(undefined);
    }
    this.turnCache.clear();
  }

  private evictTurnCache(protectedTurnId: string): void {
    while (this.turnCache.size > MAX_CACHED_TURNS) {
      let removed = false;
      for (const [key, entry] of this.turnCache) {
        if (key === protectedTurnId || this.session?.turnId === key) continue;
        if (!entry.complete) continue;
        this.cleanupCacheEntry(key, entry);
        removed = true;
        break;
      }
      if (!removed) break;
    }
  }

  private ensurePrefetch(session: ActiveSession, targetIndex: number): void {
    if (this.session !== session || session.terminal || session.fromMemoryCache) return;
    const plan = session.plan;
    if (!plan) return;
    if (targetIndex < 0 || targetIndex >= session.chunkCount) return;
    if (session.inFlightIndex !== null) return;
    if (session.ready.has(targetIndex)) return;
    if (session.cacheEntry?.urls[targetIndex]) return;
    session.inFlightIndex = targetIndex;
    void this.fetchChunk(session, targetIndex);
  }

  private async fetchChunk(session: ActiveSession, index: number): Promise<void> {
    const plan = session.plan;
    if (!plan) return;
    const chunk = plan.chunks[index];
    if (!chunk) return;
    try {
      const res = await api.synthesizeTts(
        { planId: plan.planId, chunkIndex: chunk.index },
        session.controller.signal,
      );
      if (this.session !== session || session.terminal || session.controller.signal.aborted) {
        return;
      }
      assertChunkMatchesPlan(plan, res);
      session.inFlightIndex = null;
      const url = URL.createObjectURL(res.blob);
      const entry = session.cacheEntry;
      if (entry) {
        entry.urls[index] = url;
        entry.cachedFlags[index] = res.cached;
      }
      const prepared: PreparedChunk = {
        index,
        url,
        voice: res.voice || plan.voice,
        cached: res.cached,
      };
      if (session.waitingForNext && session.chunkIndex === index && !session.pausedByUser) {
        await this.startChunk(session, index, prepared);
      } else {
        session.ready.set(index, prepared);
      }
    } catch (err) {
      if (this.session !== session || session.controller.signal.aborted || isAbortError(err)) {
        return;
      }
      session.inFlightIndex = null;
      this.failMidStream(session, err);
    }
  }

  private async startChunk(
    session: ActiveSession,
    index: number,
    prepared: PreparedChunk,
  ): Promise<void> {
    if (this.session !== session || session.terminal) return;
    const el = this.ensureAudio();
    session.chunkIndex = index;
    session.waitingForNext = false;
    session.hasActiveAudio = true;
    session.elapsedBeforeCurrent = this.sumDurationsBefore(session, index);
    el.src = prepared.url;
    try {
      el.currentTime = 0;
    } catch {
      // ignore
    }
    el.playbackRate = this.playbackRate;
    // Start playing immediately, and prefetch at most one chunk ahead.
    const playPromise = el.play();
    this.ensurePrefetch(session, index + 1);
    try {
      await playPromise;
    } catch (err) {
      if (this.session !== session || session.controller.signal.aborted || isAbortError(err)) {
        return;
      }
      throw err;
    }
  }

  private handleChunkEnded(session: ActiveSession): void {
    if (this.session !== session || session.terminal) return;
    const el = this.audio;
    const idx = session.chunkIndex;
    const dur =
      el && Number.isFinite(el.duration) && el.duration > 0
        ? el.duration
        : (session.chunkDurations[idx] ?? 0);
    session.chunkDurations[idx] = dur;
    session.elapsedBeforeCurrent = this.sumDurationsBefore(session, idx + 1);
    session.hasActiveAudio = false;

    const nextIndex = idx + 1;
    if (nextIndex >= session.chunkCount) {
      this.completeSession(session);
      return;
    }

    session.chunkIndex = nextIndex;
    let nextReady = session.ready.get(nextIndex);
    if (!nextReady) {
      const cachedUrl = session.cacheEntry?.urls[nextIndex];
      if (cachedUrl) {
        nextReady = {
          index: nextIndex,
          url: cachedUrl,
          voice: session.voice ?? "",
          cached: session.cacheEntry?.cachedFlags[nextIndex] ?? true,
        };
      }
    }

    if (nextReady && !session.pausedByUser) {
      session.ready.delete(nextIndex);
      void this.startChunk(session, nextIndex, nextReady).catch((err) => {
        this.handleChunkPlayError(session, err);
      });
      return;
    }

    if (nextReady) {
      session.waitingForNext = true;
      session.status = "paused";
      this.emit();
      return;
    }

    session.waitingForNext = true;
    session.status = "loading";
    this.emit();
    this.ensurePrefetch(session, nextIndex);
  }

  private completeSession(session: ActiveSession): void {
    if (this.session !== session) return;
    const entry = session.cacheEntry;
    if (entry) {
      const allUrls =
        entry.urls.length === session.chunkCount && entry.urls.every((url) => Boolean(url));
      if (allUrls) {
        entry.complete = true;
        entry.cachedAll = entry.cachedFlags.every(Boolean);
        // Touch LRU order
        if (this.turnCache.get(session.turnId) === entry) {
          this.turnCache.delete(session.turnId);
        }
        this.turnCache.set(session.turnId, entry);
        this.evictTurnCache(session.turnId);
      } else {
        this.cleanupCacheEntry(session.turnId, entry);
      }
    }
    session.terminal = true;
    this.session = null;
    this.emit();
  }

  private handleChunkPlayError(session: ActiveSession, err: unknown): void {
    if (this.session !== session || session.controller.signal.aborted || isAbortError(err)) {
      return;
    }
    this.failMidStream(session, err);
  }

  private failMidStream(session: ActiveSession, err: unknown): void {
    if (this.session !== session) return;
    const onError = session.onError;
    const evictEntry =
      session.fromMemoryCache && session.cacheEntry ? session.cacheEntry : null;
    this.terminateSession(true);
    if (evictEntry) {
      // Cached replay corrupted/failed: evict so the next play re-synthesizes.
      this.cleanupCacheEntry(session.turnId, evictEntry);
    }
    if (this.audio) {
      this.audio.pause();
      try {
        this.audio.removeAttribute("src");
        this.audio.load();
      } catch {
        // ignore
      }
    }
    this.emit();
    if (onError && !session.errorNotified) {
      session.errorNotified = true;
      onError(err);
    }
  }

  private async playCachedTurn(
    entry: TurnCacheEntry,
    onError?: (err: unknown) => void,
  ): Promise<TtsPlayTurnResult | null> {
    const seq = ++this.requestSeq;
    const urls = entry.urls.filter((url): url is string => Boolean(url));
    if (entry.chunkCount === 0 || urls.length !== entry.chunkCount) {
      this.cleanupCacheEntry(entry.turnId, entry);
      return null;
    }

    const session: ActiveSession = {
      seq,
      turnId: entry.turnId,
      controller: new AbortController(),
      status: "loading",
      voice: entry.voice,
      fallbackFrom: entry.fallbackFrom,
      cached: true,
      chunkCount: entry.chunkCount,
      chunkIndex: 0,
      speakingRate: 1,
      cacheEntry: entry,
      fromMemoryCache: true,
      ready: new Map(),
      inFlightIndex: null,
      waitingForNext: false,
      pausedByUser: false,
      hasActiveAudio: false,
      elapsedBeforeCurrent: 0,
      chunkDurations: new Array<number>(entry.chunkCount).fill(0),
      onError,
      errorNotified: false,
      terminal: false,
    };
    this.session = session;
    this.emit();

    const el = this.ensureAudio();
    el.pause();
    try {
      el.currentTime = 0;
    } catch {
      // ignore
    }

    const prepared0: PreparedChunk = {
      index: 0,
      url: entry.urls[0]!,
      voice: entry.voice,
      cached: true,
    };
    try {
      await this.startChunk(session, 0, prepared0);
    } catch (err) {
      if (this.session === session && seq === this.requestSeq) {
        if (isAbortError(err) || session.controller.signal.aborted) {
          this.terminateSession(true);
          this.emit();
        } else {
          this.failMidStream(session, err);
        }
      }
      return null;
    }
    return null;
  }

  async playTurn(params: {
    turnId: string;
    sessionId?: string;
    text: string;
    onError?: (err: unknown) => void;
  }): Promise<TtsPlayTurnResult | null> {
    const { turnId, sessionId, text, onError } = params;

    // Same turn: toggle pause while playing/paused, ignore while loading.
    if (this.session?.turnId === turnId) {
      if (this.session.status === "playing" || this.session.status === "paused") {
        this.togglePause(turnId);
      }
      return null;
    }

    // Starting a different turn aborts any in-flight plan/chunk requests immediately.
    if (this.session) this.stop();

    // Instant replay if the full turn was cached in memory during this page session.
    const existingCache = this.turnCache.get(turnId);
    if (existingCache) {
      const allUrls =
        existingCache.complete &&
        existingCache.chunkCount > 0 &&
        existingCache.urls.every((url) => Boolean(url));
      if (allUrls) {
        // Touch LRU order
        this.turnCache.delete(turnId);
        this.turnCache.set(turnId, existingCache);
        return this.playCachedTurn(existingCache, onError);
      }
      this.cleanupCacheEntry(turnId, existingCache);
    }

    const seq = ++this.requestSeq;
    const controller = new AbortController();
    const session: ActiveSession = {
      seq,
      turnId,
      controller,
      status: "loading",
      cached: false,
      chunkCount: 0,
      chunkIndex: 0,
      speakingRate: 1,
      cacheEntry: null,
      fromMemoryCache: false,
      ready: new Map(),
      inFlightIndex: null,
      waitingForNext: false,
      pausedByUser: false,
      hasActiveAudio: false,
      elapsedBeforeCurrent: 0,
      chunkDurations: [],
      onError,
      errorNotified: false,
      terminal: false,
    };
    this.session = session;
    this.emit();

    const el = this.ensureAudio();
    el.pause();
    try {
      el.currentTime = 0;
    } catch {
      // ignore
    }

    try {
      const planBody =
        sessionId && !turnId.startsWith("opt-") ? { sessionId, turnId } : { text };
      const plan = await api.planTts(planBody, controller.signal);
      if (this.session !== session || seq !== this.requestSeq) return null;
      if (!plan.chunks || plan.chunks.length === 0) {
        throw new Error("Không có nội dung để đọc.");
      }

      session.plan = plan;
      session.voice = plan.voice;
      session.fallbackFrom = plan.fallbackFrom;
      session.cached = plan.chunks.every((chunk) => chunk.cached);
      session.speakingRate = plan.speakingRate;
      session.chunkCount = plan.chunks.length;
      session.chunkDurations = new Array<number>(plan.chunks.length).fill(0);

      const entry: TurnCacheEntry = {
        turnId,
        voice: plan.voice,
        fallbackFrom: plan.fallbackFrom,
        chunkCount: plan.chunks.length,
        urls: new Array<string | undefined>(plan.chunks.length).fill(undefined),
        cachedFlags: plan.chunks.map((chunk) => chunk.cached),
        complete: false,
        cachedAll: plan.chunks.every((chunk) => chunk.cached),
      };
      session.cacheEntry = entry;
      this.turnCache.set(turnId, entry);
      this.emit();

      // Fetch chunk 0 first so playback can start immediately.
      session.inFlightIndex = 0;
      const res0 = await api.synthesizeTts(
        { planId: plan.planId, chunkIndex: plan.chunks[0]!.index },
        controller.signal,
      );
      if (this.session !== session || seq !== this.requestSeq) return null;
      assertChunkMatchesPlan(plan, res0);
      session.inFlightIndex = null;

      const url0 = URL.createObjectURL(res0.blob);
      entry.urls[0] = url0;
      entry.cachedFlags[0] = res0.cached;
      const prepared0: PreparedChunk = {
        index: 0,
        url: url0,
        voice: res0.voice || plan.voice,
        cached: res0.cached,
      };

      if (session.pausedByUser) {
        session.ready.set(0, prepared0);
        session.waitingForNext = true;
        session.status = "paused";
        this.emit();
      } else {
        await this.startChunk(session, 0, prepared0);
      }
      if (this.session !== session || seq !== this.requestSeq) return null;

      return {
        voice: plan.voice,
        fallbackFrom: plan.fallbackFrom,
        chunkCount: plan.chunks.length,
      };
    } catch (err) {
      if (seq !== this.requestSeq || controller.signal.aborted || isAbortError(err)) {
        if (this.session === session) {
          this.terminateSession(false);
          this.emit();
        }
        return null;
      }
      if (this.session === session) {
        this.terminateSession(true);
        if (this.audio) {
          this.audio.pause();
          try {
            this.audio.removeAttribute("src");
            this.audio.load();
          } catch {
            // ignore
          }
        }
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
          prev.playbackRate === next.playbackRate &&
          prev.chunkIndex === next.chunkIndex &&
          prev.chunkCount === next.chunkCount &&
          prev.voice === next.voice &&
          prev.cached === next.cached &&
          prev.fallbackFrom === next.fallbackFrom
        ) {
          return prev;
        }
        return next;
      });
    });
  }, [turnId]);

  return snap;
}
