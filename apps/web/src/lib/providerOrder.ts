import {
  DEFAULT_PROVIDER_ORDER,
  normalizeProviderOrder,
  type ProviderOrderId,
} from "@studio/protocol";

export { DEFAULT_PROVIDER_ORDER, normalizeProviderOrder, type ProviderOrderId };

export const PROVIDER_ORDER_STORAGE_KEY = "token_studio_provider_order";

export function isSameProviderOrder(
  a: readonly ProviderOrderId[],
  b: readonly ProviderOrderId[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isDefaultProviderOrder(order: readonly ProviderOrderId[]): boolean {
  return isSameProviderOrder(normalizeProviderOrder(order), DEFAULT_PROVIDER_ORDER);
}

/**
 * Moves `id` earlier (`delta = -1`) or later (`delta = 1`) in the normalized order.
 * Returns a new array; if already at the boundary, returns an equivalent order.
 */
export function moveProviderInOrder(
  order: readonly ProviderOrderId[],
  id: ProviderOrderId,
  delta: -1 | 1,
): ProviderOrderId[] {
  const normalized = normalizeProviderOrder(order);
  const idx = normalized.indexOf(id);
  if (idx === -1) return normalized;
  const targetIdx = idx + delta;
  if (targetIdx < 0 || targetIdx >= normalized.length) return normalized;
  const next = [...normalized];
  const [moved] = next.splice(idx, 1);
  if (moved !== undefined) {
    next.splice(targetIdx, 0, moved);
  }
  return next;
}

/**
 * Orders an arbitrary list of provider items according to `order`, preserving
 * only the items present in `items` (so hidden/subset providers like Muse in
 * subagent mode or the 4-provider model pickers stay filtered in relative order).
 */
export function sortItemsByProviderOrder<T>(
  items: readonly T[],
  order: readonly ProviderOrderId[],
  getId: (item: T) => ProviderOrderId,
): T[] {
  const normalized = normalizeProviderOrder(order);
  const rank = new Map<ProviderOrderId, number>();
  normalized.forEach((id, index) => rank.set(id, index));
  return [...items].sort((a, b) => {
    const ra = rank.get(getId(a)) ?? Number.MAX_SAFE_INTEGER;
    const rb = rank.get(getId(b)) ?? Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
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

export function readStoredProviderOrder(
  storage: StorageReader | null = getDefaultStorage(),
): ProviderOrderId[] {
  if (!storage) return [...DEFAULT_PROVIDER_ORDER];
  try {
    const raw = storage.getItem(PROVIDER_ORDER_STORAGE_KEY);
    if (!raw) return [...DEFAULT_PROVIDER_ORDER];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [...DEFAULT_PROVIDER_ORDER];
    return normalizeProviderOrder(parsed as string[]);
  } catch {
    return [...DEFAULT_PROVIDER_ORDER];
  }
}

export function writeStoredProviderOrder(
  order: readonly string[] | null,
  storage: StorageWriter | null = getDefaultStorage(),
): ProviderOrderId[] {
  const normalized = normalizeProviderOrder(order);
  if (storage) {
    try {
      if (order === null || isDefaultProviderOrder(normalized)) {
        storage.removeItem(PROVIDER_ORDER_STORAGE_KEY);
      } else {
        storage.setItem(PROVIDER_ORDER_STORAGE_KEY, JSON.stringify(normalized));
      }
    } catch {
      // ignore storage quota / privacy mode errors
    }
  }
  return normalized;
}

// ---- Shared reactive store for live cross-component sync ----

let cachedOrder: ProviderOrderId[] | null = null;
const listeners = new Set<() => void>();
let storageListenerAttached = false;

function ensureInitialized(): ProviderOrderId[] {
  if (cachedOrder === null) {
    cachedOrder = readStoredProviderOrder();
  }
  return cachedOrder;
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== PROVIDER_ORDER_STORAGE_KEY) return;
  const next = readStoredProviderOrder();
  const prev = ensureInitialized();
  if (!isSameProviderOrder(prev, next)) {
    cachedOrder = next;
    notifyListeners();
  }
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === "undefined") return;
  storageListenerAttached = true;
  window.addEventListener("storage", handleStorageEvent);
}

export function getProviderOrderSnapshot(): readonly ProviderOrderId[] {
  return ensureInitialized();
}

export function subscribeProviderOrder(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Updates the in-memory provider order immediately, mirrors it to localStorage,
 * and notifies all subscribed UI components (ChatComposer, Settings, pickers).
 */
export function setProviderOrderLocal(next: readonly string[] | null): ProviderOrderId[] {
  const normalized = writeStoredProviderOrder(next);
  const prev = ensureInitialized();
  if (!isSameProviderOrder(prev, normalized)) {
    cachedOrder = normalized;
    notifyListeners();
  }
  return normalized;
}

/**
 * Hydrates the shared store from server settings/health responses.
 * Only applies when `raw` is an array so older servers that omit `providerOrder`
 * do not wipe a locally cached order.
 */
export function syncProviderOrderFromServer(raw?: readonly string[] | null): ProviderOrderId[] {
  if (!Array.isArray(raw)) {
    return ensureInitialized();
  }
  return setProviderOrderLocal(raw);
}

export function resetProviderOrderStoreForTests(): void {
  cachedOrder = null;
}
