import { useCallback, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import {
  getAccountOrderSnapshot,
  moveAccountInVisibleOrder,
  normalizeAccountIdList,
  setProviderAccountOrderLocal,
  subscribeAccountOrder,
  syncAccountOrderFromServer,
  type ProviderOrderId,
  type ResolvedProviderAccountOrder,
} from "../lib/accountOrder";

// Module-level coalesced save queue per provider so rapid up/down clicks never race.
const pendingByProvider = new Map<ProviderOrderId, { nextIds: string[]; seq: number }>();
const inFlightByProvider = new Set<ProviderOrderId>();
const lastCommittedByProvider = new Map<ProviderOrderId, string[]>();
const seqByProvider = new Map<ProviderOrderId, number>();

function nextProviderSeq(provider: ProviderOrderId): number {
  const next = (seqByProvider.get(provider) ?? 0) + 1;
  seqByProvider.set(provider, next);
  return next;
}

function isSameList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function flushProviderSave(
  provider: ProviderOrderId,
  onError?: (message: string) => void,
): Promise<void> {
  if (inFlightByProvider.has(provider)) return;
  const queued = pendingByProvider.get(provider);
  if (!queued) return;
  pendingByProvider.delete(provider);
  inFlightByProvider.add(provider);
  const { nextIds, seq } = queued;
  const payload = nextIds.length === 0 ? null : nextIds;
  try {
    const res = await api.updateSettings({
      accountOrderByProvider: { [provider]: payload },
    });
    if ((seqByProvider.get(provider) ?? 0) === seq) {
      lastCommittedByProvider.set(provider, nextIds);
      if (res.accountOrderByProvider) {
        syncAccountOrderFromServer(res.accountOrderByProvider);
      }
    }
  } catch (err) {
    if ((seqByProvider.get(provider) ?? 0) === seq) {
      const rollback = lastCommittedByProvider.get(provider) ?? [];
      setProviderAccountOrderLocal(provider, rollback);
    }
    const msg =
      err instanceof Error ? err.message : "Không lưu được thứ tự tài khoản.";
    onError?.(msg);
  } finally {
    inFlightByProvider.delete(provider);
    if (pendingByProvider.has(provider)) {
      void flushProviderSave(provider, onError);
    }
  }
}

export function useAccountOrder(onError?: (message: string) => void): {
  accountOrderByProvider: ResolvedProviderAccountOrder;
  moveAccount: (
    provider: ProviderOrderId,
    visibleIds: readonly string[],
    targetId: string,
    delta: -1 | 1,
  ) => void;
  resetAccountOrder: (provider: ProviderOrderId) => void;
} {
  const accountOrderByProvider = useSyncExternalStore(
    subscribeAccountOrder,
    getAccountOrderSnapshot,
    getAccountOrderSnapshot,
  );

  const enqueue = useCallback(
    (provider: ProviderOrderId, nextIds: string[]) => {
      if (!lastCommittedByProvider.has(provider)) {
        lastCommittedByProvider.set(provider, [...getAccountOrderSnapshot()[provider]]);
      }
      const seq = nextProviderSeq(provider);
      setProviderAccountOrderLocal(provider, nextIds);
      pendingByProvider.set(provider, { nextIds, seq });
      void flushProviderSave(provider, onError);
    },
    [onError],
  );

  const moveAccount = useCallback(
    (
      provider: ProviderOrderId,
      visibleIds: readonly string[],
      targetId: string,
      delta: -1 | 1,
    ) => {
      const normalizedVisible = normalizeAccountIdList(visibleIds);
      const nextIds = moveAccountInVisibleOrder(normalizedVisible, targetId, delta);
      if (isSameList(normalizedVisible, nextIds)) return;
      enqueue(provider, nextIds);
    },
    [enqueue],
  );

  const resetAccountOrder = useCallback(
    (provider: ProviderOrderId) => {
      enqueue(provider, []);
    },
    [enqueue],
  );

  return { accountOrderByProvider, moveAccount, resetAccountOrder };
}
