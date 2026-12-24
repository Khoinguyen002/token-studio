import { useCallback, useSyncExternalStore } from "react";
import { api } from "../lib/api";
import {
  getPinnedModelsSnapshot,
  setPinnedModelsLocal,
  subscribePinnedModels,
  syncPinnedModelsFromServer,
  togglePinnedModelLocal,
  type ConcurrencyProviderKey,
  type PinnedModelEntry,
  type ProviderPinnedModels,
  type ResolvedProviderPinnedModels,
} from "../lib/pinnedModels";

const saveQueue: {
  inFlight: boolean;
  pending: ProviderPinnedModels;
  lastConfirmed: ResolvedProviderPinnedModels | null;
  onError?: (message: string) => void;
} = {
  inFlight: false,
  pending: {},
  lastConfirmed: null,
};

function hasPendingKeys(patch: ProviderPinnedModels): boolean {
  return Object.keys(patch).length > 0;
}

async function flushPinnedModelSaves(): Promise<void> {
  if (saveQueue.inFlight) return;
  saveQueue.inFlight = true;
  try {
    while (hasPendingKeys(saveQueue.pending)) {
      const batch: ProviderPinnedModels = { ...saveQueue.pending };
      saveQueue.pending = {};
      try {
        const updated = await api.updateSettings({ pinnedModelsByProvider: batch });
        if (updated.pinnedModelsByProvider) {
          saveQueue.lastConfirmed = updated.pinnedModelsByProvider;
          if (!hasPendingKeys(saveQueue.pending)) {
            syncPinnedModelsFromServer(updated.pinnedModelsByProvider);
          }
        } else {
          saveQueue.lastConfirmed = getPinnedModelsSnapshot();
        }
      } catch (err) {
        if (saveQueue.lastConfirmed) {
          const current = getPinnedModelsSnapshot();
          const reverted: ResolvedProviderPinnedModels = { ...current };
          for (const key of Object.keys(batch) as ConcurrencyProviderKey[]) {
            if (saveQueue.pending[key] === undefined) {
              reverted[key] = saveQueue.lastConfirmed[key];
            }
          }
          setPinnedModelsLocal(reverted);
        }
        const msg =
          err instanceof Error && err.message
            ? err.message
            : "Không lưu được model ghim.";
        saveQueue.onError?.(msg);
      }
    }
  } finally {
    saveQueue.inFlight = false;
  }
}

export function usePinnedModels(opts?: { onError?: (message: string) => void }) {
  const pinnedModels = useSyncExternalStore(
    subscribePinnedModels,
    getPinnedModelsSnapshot,
    getPinnedModelsSnapshot,
  );

  const togglePinnedModel = useCallback(
    (
      provider: ConcurrencyProviderKey,
      entry: PinnedModelEntry,
      toggleOpts?: { matchFn?: (pinned: PinnedModelEntry) => boolean },
    ) => {
      if (!saveQueue.inFlight && !hasPendingKeys(saveQueue.pending)) {
        saveQueue.lastConfirmed = getPinnedModelsSnapshot();
      }
      if (opts?.onError) {
        saveQueue.onError = opts.onError;
      }
      const { value } = togglePinnedModelLocal(provider, entry, toggleOpts);
      saveQueue.pending[provider] = value;
      void flushPinnedModelSaves();
      return value;
    },
    [opts?.onError],
  );

  return { pinnedModels, togglePinnedModel };
}
