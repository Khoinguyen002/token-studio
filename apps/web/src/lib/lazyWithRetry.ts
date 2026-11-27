import { lazy, type ComponentType, type LazyExoticComponent } from "react";

const CHUNK_RELOAD_KEY = "token_studio_chunk_reload_at";
const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

const CHUNK_ERROR_RE =
  /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|Failed to load module script|Loading chunk \S+ failed/i;

export function isChunkLoadError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; message?: unknown };
  if (e.name === "ChunkLoadError") return true;
  return typeof e.message === "string" && CHUNK_ERROR_RE.test(e.message);
}

/**
 * Reload at most once per cooldown window when a stale FE deployment returns
 * 404 for an old hashed lazy chunk.
 */
export function tryChunkReloadOnce(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.sessionStorage?.getItem(CHUNK_RELOAD_KEY);
    const last = raw ? Number(raw) : 0;
    const now = Date.now();
    if (Number.isFinite(last) && last > 0 && now - last < CHUNK_RELOAD_COOLDOWN_MS) {
      return false;
    }
    window.sessionStorage?.setItem(CHUNK_RELOAD_KEY, String(now));
  } catch {
    // Restricted storage (e.g. private/incognito iframe) still gets a single reload attempt.
  }
  window.location.reload();
  return true;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyWithRetry<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(() =>
    factory().catch((err: unknown) => {
      if (isChunkLoadError(err) && tryChunkReloadOnce()) {
        // Keep Suspense fallback mounted while the page reloads the fresh bundle.
        return new Promise<never>(() => {});
      }
      throw err;
    }),
  );
}
