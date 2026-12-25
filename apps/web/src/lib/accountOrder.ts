import {
  DEFAULT_PROVIDER_ACCOUNT_ORDER,
  DEFAULT_PROVIDER_ORDER,
  normalizeAccountIdList,
  normalizeProviderAccountOrder,
  type ProviderAccountOrder,
  type ProviderOrderId,
  type ResolvedProviderAccountOrder,
} from "@studio/protocol";

export {
  DEFAULT_PROVIDER_ACCOUNT_ORDER,
  DEFAULT_PROVIDER_ORDER,
  normalizeAccountIdList,
  normalizeProviderAccountOrder,
  type ProviderAccountOrder,
  type ProviderOrderId,
  type ResolvedProviderAccountOrder,
};

export const ACCOUNT_ORDER_STORAGE_KEY = "token_studio_account_order_by_provider";

function cloneEmptyAccountOrder(): ResolvedProviderAccountOrder {
  return {
    muse: [],
    "codex-openai": [],
    "agy-acp": [],
    "claude-code": [],
    codex: [],
  };
}

function isSameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function isSameAccountOrder(
  a: ResolvedProviderAccountOrder,
  b: ResolvedProviderAccountOrder,
): boolean {
  for (const key of DEFAULT_PROVIDER_ORDER) {
    if (!isSameStringList(a[key], b[key])) return false;
  }
  return true;
}

export function isEmptyAccountOrder(order: ResolvedProviderAccountOrder): boolean {
  for (const key of DEFAULT_PROVIDER_ORDER) {
    if (order[key].length > 0) return false;
  }
  return true;
}

/**
 * Stably sorts items using a configured id list. Ranked items come first in the
 * exact configured order; newly added/unlisted items stay after them in their
 * original relative order; stale ids no longer in `items` are ignored.
 */
export function sortItemsByAccountOrder<T>(
  items: readonly T[],
  orderIds: readonly string[] | null | undefined,
  getId: (item: T) => string,
): T[] {
  if (!orderIds || orderIds.length === 0 || items.length <= 1) {
    return [...items];
  }
  const normalized = normalizeAccountIdList(orderIds);
  if (normalized.length === 0) {
    return [...items];
  }
  const rank = new Map<string, number>();
  normalized.forEach((id, index) => rank.set(id, index));
  return items
    .map((item, originalIndex) => ({
      item,
      originalIndex,
      rank: rank.get(getId(item)) ?? Number.MAX_SAFE_INTEGER,
    }))
    .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.originalIndex - b.originalIndex))
    .map((entry) => entry.item);
}

/**
 * Moves `targetId` earlier (`delta = -1`) or later (`delta = 1`) within the
 * currently visible account id list. Returns a new normalized array; returns
 * the unchanged normalized list if already at a boundary or missing.
 */
export function moveAccountInVisibleOrder(
  visibleIds: readonly string[],
  targetId: string,
  delta: -1 | 1,
): string[] {
  const normalized = normalizeAccountIdList(visibleIds);
  const idx = normalized.indexOf(targetId.trim());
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

export function readStoredAccountOrder(
  storage: StorageReader | null = getDefaultStorage(),
): ResolvedProviderAccountOrder {
  if (!storage) return cloneEmptyAccountOrder();
  try {
    const raw = storage.getItem(ACCOUNT_ORDER_STORAGE_KEY);
    if (!raw) return cloneEmptyAccountOrder();
    const parsed: unknown = JSON.parse(raw);
    return normalizeProviderAccountOrder(parsed);
  } catch {
    return cloneEmptyAccountOrder();
  }
}

export function writeStoredAccountOrder(
  order: ProviderAccountOrder | ResolvedProviderAccountOrder | null,
  storage: StorageWriter | null = getDefaultStorage(),
): ResolvedProviderAccountOrder {
  const normalized = normalizeProviderAccountOrder(order);
  if (storage) {
    try {
      if (order === null || isEmptyAccountOrder(normalized)) {
        storage.removeItem(ACCOUNT_ORDER_STORAGE_KEY);
      } else {
        storage.setItem(ACCOUNT_ORDER_STORAGE_KEY, JSON.stringify(normalized));
      }
    } catch {
      // ignore storage quota / privacy mode errors
    }
  }
  return normalized;
}

// ---- Shared reactive store for live cross-component sync ----

let cachedOrder: ResolvedProviderAccountOrder | null = null;
const listeners = new Set<() => void>();
let storageListenerAttached = false;

function ensureInitialized(): ResolvedProviderAccountOrder {
  if (cachedOrder === null) {
    cachedOrder = readStoredAccountOrder();
  }
  return cachedOrder;
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== ACCOUNT_ORDER_STORAGE_KEY) return;
  const next = readStoredAccountOrder();
  const prev = ensureInitialized();
  if (!isSameAccountOrder(prev, next)) {
    cachedOrder = next;
    notifyListeners();
  }
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === "undefined") return;
  storageListenerAttached = true;
  window.addEventListener("storage", handleStorageEvent);
}

export function getAccountOrderSnapshot(): ResolvedProviderAccountOrder {
  return ensureInitialized();
}

export function subscribeAccountOrder(listener: () => void): () => void {
  ensureStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Updates the in-memory per-provider account order immediately, mirrors it to
 * localStorage, and notifies all subscribed UI components.
 */
export function setAccountOrderLocal(
  next: ProviderAccountOrder | ResolvedProviderAccountOrder | null,
): ResolvedProviderAccountOrder {
  const normalized = writeStoredAccountOrder(next);
  const prev = ensureInitialized();
  if (!isSameAccountOrder(prev, normalized)) {
    cachedOrder = normalized;
    notifyListeners();
  }
  return normalized;
}

export function setProviderAccountOrderLocal(
  provider: ProviderOrderId,
  ids: readonly string[] | null,
): ResolvedProviderAccountOrder {
  const prev = ensureInitialized();
  const next: ResolvedProviderAccountOrder = {
    ...prev,
    [provider]: ids === null ? [] : normalizeAccountIdList(ids),
  };
  return setAccountOrderLocal(next);
}

/**
 * Hydrates the shared store from server settings/health responses.
 * Only applies when `raw` is a non-null plain object so older servers that omit
 * `accountOrderByProvider` never wipe a locally cached order.
 */
export function syncAccountOrderFromServer(
  raw?: ProviderAccountOrder | ResolvedProviderAccountOrder | null,
): ResolvedProviderAccountOrder {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return ensureInitialized();
  }
  return setAccountOrderLocal(raw);
}

export function resetAccountOrderStoreForTests(): void {
  cachedOrder = null;
}
