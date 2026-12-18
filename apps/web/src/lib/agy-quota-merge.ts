import type { AgyAccountSummary, AgyNodeQuota, AgyNodeStatus } from "@studio/protocol";

const AGY_AUTH_ERROR_RE =
  /authentication required|not authenticated|not logged in|sign in|login required|-32000/i;

export function isAgyAuthError(error: string | undefined): boolean {
  return Boolean(error && AGY_AUTH_ERROR_RE.test(error));
}

function isDifferentAccount(prev: AgyNodeQuota, incoming: AgyNodeQuota): boolean {
  if (prev.accountId && incoming.accountId) {
    return prev.accountId !== incoming.accountId;
  }
  if (
    !prev.accountId &&
    !incoming.accountId &&
    prev.accountEmail &&
    incoming.accountEmail &&
    prev.accountEmail !== incoming.accountEmail
  ) {
    return true;
  }
  return false;
}

/**
 * Monotonically merges an incoming AgyNodeQuota into an existing cached quota:
 * - Newer `available` snapshots beat older ones (`fetchedAt`), preserving `prev` ref on tie.
 * - Transient non-auth errors do not clobber an existing `available` quota unless
 *   `allowErrorOverwrite` is set AND `incoming.fetchedAt >= prev.fetchedAt`.
 * - Auth errors replace `available` quota when `incoming.fetchedAt >= prev.fetchedAt`.
 */
export function mergeAgyQuota(
  prev: AgyNodeQuota | null | undefined,
  incoming: AgyNodeQuota | null | undefined,
  opts?: { allowErrorOverwrite?: boolean },
): AgyNodeQuota | null {
  if (!incoming) return prev ?? null;
  if (!prev) return incoming;
  if (prev === incoming) return prev;
  if (isDifferentAccount(prev, incoming)) return incoming;

  if (prev.available && !incoming.available) {
    if (incoming.fetchedAt < prev.fetchedAt) {
      return prev;
    }
    if (isAgyAuthError(incoming.error) || opts?.allowErrorOverwrite) {
      return incoming;
    }
    return prev;
  }

  if (!prev.available && incoming.available) {
    return incoming.fetchedAt >= prev.fetchedAt ? incoming : prev;
  }

  if (incoming.fetchedAt > prev.fetchedAt) {
    return incoming;
  }
  if (incoming.fetchedAt < prev.fetchedAt) {
    return prev;
  }
  if (!prev.tier && incoming.tier) {
    return incoming;
  }
  return prev;
}

export function mergeAgyAccountQuotas(
  accounts: AgyAccountSummary[],
  updates: Record<string, AgyNodeQuota | null | undefined>,
  opts?: { allowErrorOverwrite?: boolean },
): { accounts: AgyAccountSummary[]; changed: boolean } {
  let changed = false;
  const next = accounts.map((acc) => {
    const incoming = updates[acc.id];
    if (!incoming) return acc;
    const mergedQuota = mergeAgyQuota(acc.quota, incoming, opts);
    if (mergedQuota === (acc.quota ?? null)) {
      return acc;
    }
    changed = true;
    const nextEmail =
      mergedQuota?.available && mergedQuota.accountEmail
        ? mergedQuota.accountEmail
        : acc.email;
    const nextTier = mergedQuota?.tier ?? acc.tier;
    return {
      ...acc,
      ...(nextEmail ? { email: nextEmail } : {}),
      ...(nextTier ? { tier: nextTier } : {}),
      quota: mergedQuota,
    };
  });
  return changed ? { accounts: next, changed: true } : { accounts, changed: false };
}

export function mergeAgyStatusWithExistingQuotas(
  prev: AgyNodeStatus | null | undefined,
  incoming: AgyNodeStatus,
): AgyNodeStatus {
  if (!prev?.accounts?.length || !incoming.accounts?.length) {
    return incoming;
  }
  const prevById = new Map(prev.accounts.map((acc) => [acc.id, acc]));
  let changed = false;
  const accounts = incoming.accounts.map((acc) => {
    if (!acc.authenticated) return acc;
    const prevAcc = prevById.get(acc.id);
    if (!prevAcc?.quota) return acc;
    const mergedQuota = mergeAgyQuota(prevAcc.quota, acc.quota, {
      allowErrorOverwrite: false,
    });
    if (!mergedQuota || mergedQuota === (acc.quota ?? null)) {
      return acc;
    }
    changed = true;
    return {
      ...acc,
      ...(mergedQuota.available && mergedQuota.accountEmail
        ? { email: mergedQuota.accountEmail }
        : {}),
      ...(mergedQuota.tier ? { tier: mergedQuota.tier } : {}),
      quota: mergedQuota,
    };
  });
  return changed ? { ...incoming, accounts } : incoming;
}
