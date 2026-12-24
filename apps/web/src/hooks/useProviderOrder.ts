import { useSyncExternalStore } from "react";
import {
  getProviderOrderSnapshot,
  subscribeProviderOrder,
  type ProviderOrderId,
} from "../lib/providerOrder";

export function useProviderOrder(): readonly ProviderOrderId[] {
  return useSyncExternalStore(
    subscribeProviderOrder,
    getProviderOrderSnapshot,
    getProviderOrderSnapshot,
  );
}
