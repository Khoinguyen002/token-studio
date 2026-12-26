import {
  DEFAULT_PROVIDER_PINNED_MODELS,
  normalizePinnedModelEntry,
  normalizeProviderPinnedModels,
  type ConcurrencyProviderKey,
  type PinnedModelEntry,
  type ProviderPinnedModels,
  type ResolvedProviderPinnedModels,
} from "@studio/protocol";

export {
  DEFAULT_PROVIDER_PINNED_MODELS,
  normalizePinnedModelEntry,
  normalizeProviderPinnedModels,
  type ConcurrencyProviderKey,
  type PinnedModelEntry,
  type ProviderPinnedModels,
  type ResolvedProviderPinnedModels,
};

export const PINNED_MODELS_STORAGE_KEY = "token_studio_pinned_models_by_provider";

const PINNED_PROVIDER_KEYS: readonly ConcurrencyProviderKey[] = [
  "codex",
  "codex-openai",
  "agy-acp",
  "claude-code",
];

export function isSamePinnedEntry(
  a: PinnedModelEntry | null | undefined,
  b: PinnedModelEntry | null | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.model === b.model && (a.accountId ?? undefined) === (b.accountId ?? undefined);
}

export function isSamePinnedModels(
  a: ResolvedProviderPinnedModels,
  b: ResolvedProviderPinnedModels,
): boolean {
  return PINNED_PROVIDER_KEYS.every((key) => isSamePinnedEntry(a[key], b[key]));
}

export function isEmptyPinnedModels(pins: ResolvedProviderPinnedModels): boolean {
  return PINNED_PROVIDER_KEYS.every((key) => pins[key] === null);
}

export function isPinnedModel(
  pinned: PinnedModelEntry | null | undefined,
  modelId: string,
  opts?: {
    accountId?: string | null;
    matchFn?: (pinned: PinnedModelEntry) => boolean;
  },
): boolean {
  if (!pinned) return false;
  if (pinned.accountId && opts?.accountId && pinned.accountId !== opts.accountId) {
    return false;
  }
  return opts?.matchFn ? opts.matchFn(pinned) : pinned.model === modelId;
}

export function promotePinnedModel<T extends { id: string }>(
  models: readonly T[],
  pinned: PinnedModelEntry | null | undefined,
  opts?: {
    accountId?: string | null;
    matchFn?: (item: T, pinned: PinnedModelEntry) => boolean;
  },
): T[] {
  if (
    !pinned ||
    (pinned.accountId && opts?.accountId && pinned.accountId !== opts.accountId) ||
    models.length <= 1
  ) {
    return [...models];
  }
  const idx = models.findIndex((m) =>
    opts?.matchFn ? opts.matchFn(m, pinned) : m.id === pinned.model,
  );
  if (idx <= 0) return [...models];
  return [models[idx]!, ...models.slice(0, idx), ...models.slice(idx + 1)];
}

type StorageReader = Pick<Storage, "getItem">;
type StorageWriter = Pick<Storage, "setItem" | "removeItem">;

function getDefaultStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readStoredPinnedModels(
  storage: StorageReader | null = getDefaultStorage(),
): ResolvedProviderPinnedModels {
  if (!storage) return { ...DEFAULT_PROVIDER_PINNED_MODELS };
  try {
    const raw = storage.getItem(PINNED_MODELS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_PROVIDER_PINNED_MODELS };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ...DEFAULT_PROVIDER_PINNED_MODELS };
    }
    return normalizeProviderPinnedModels(parsed);
  } catch {
    return { ...DEFAULT_PROVIDER_PINNED_MODELS };
  }
}

export function writeStoredPinnedModels(
  pins: ProviderPinnedModels | null | undefined,
  storage: StorageWriter | null = getDefaultStorage(),
): ResolvedProviderPinnedModels {
  const normalized = normalizeProviderPinnedModels(pins);
  if (storage) {
    try {
      if (!pins || isEmptyPinnedModels(normalized)) {
        storage.removeItem(PINNED_MODELS_STORAGE_KEY);
      } else {
        storage.setItem(PINNED_MODELS_STORAGE_KEY, JSON.stringify(normalized));
      }
    } catch {
      // ignore storage quota / privacy mode errors
    }
  }
  return normalized;
}

// ---- Shared reactive store for live cross-component sync ----

let cachedPins: ResolvedProviderPinnedModels | null = null;
const listeners = new Set<() => void>();
let storageListenerAttached = false;

function ensureInitialized(): ResolvedProviderPinnedModels {
  if (cachedPins === null) {
    cachedPins = readStoredPinnedModels();
  }
  return cachedPins;
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== PINNED_MODELS_STORAGE_KEY) return;
  const next = readStoredPinnedModels();
  const prev = ensureInitialized();
  if (!isSamePinnedModels(prev, next)) {
    cachedPins = next;
    notifyListeners();
  }
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === "undefined") return;
  storageListenerAttached = true;
  window.addEventListener("storage", handleStorageEvent);
}

export function getPinnedModelsSnapshot(): ResolvedProviderPinnedModels {
  return ensureInitialized();
}

export function subscribePinnedModels(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setPinnedModelsLocal(
  next: ProviderPinnedModels | null | undefined,
): ResolvedProviderPinnedModels {
  const normalized = writeStoredPinnedModels(next);
  const prev = ensureInitialized();
  if (!isSamePinnedModels(prev, normalized)) {
    cachedPins = normalized;
    notifyListeners();
  }
  return normalized;
}

/**
 * Hydrates the shared store from server settings/health responses.
 * Only applies when `raw` is a non-array object so older servers omitting
 * `pinnedModelsByProvider` do not wipe locally cached pins.
 */
export function syncPinnedModelsFromServer(raw?: unknown): ResolvedProviderPinnedModels {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return ensureInitialized();
  }
  return setPinnedModelsLocal(raw as ProviderPinnedModels);
}

export function togglePinnedModelLocal(
  provider: ConcurrencyProviderKey,
  entry: PinnedModelEntry,
  opts?: { matchFn?: (pinned: PinnedModelEntry) => boolean },
): { next: ResolvedProviderPinnedModels; value: PinnedModelEntry | null } {
  const prev = ensureInitialized();
  const normalizedEntry = normalizePinnedModelEntry(entry);
  const current = prev[provider];
  const alreadyPinned = normalizedEntry
    ? isPinnedModel(current, normalizedEntry.model, {
        accountId: normalizedEntry.accountId,
        matchFn: opts?.matchFn,
      })
    : false;
  const nextValue = alreadyPinned ? current : normalizedEntry;
  const next: ResolvedProviderPinnedModels = {
    ...prev,
    [provider]: nextValue,
  };
  return {
    next: setPinnedModelsLocal(next),
    value: nextValue,
  };
}

export function resetPinnedModelsStoreForTests(): void {
  cachedPins = null;
}
