export const MUSE_QUOTA_CACHE_TTL_MS = 10 * 60_000;

export interface MuseQuotaAccountLike {
  id: string;
  transport?: "python-worker" | "chrome-cdp";
  cdpUrl?: string | null;
  authConfigured: boolean;
  proxyHost?: string | null;
  quota?: MuseQuotaSnapshotLike | null;
  quotaError?: string | null;
  watch?: { quarantined?: boolean } | null;
}

export interface MuseQuotaSnapshotLike {
  fetchedAt: number;
}

export function museRemainingPct(percentUsed: number): number {
  return Math.max(0, Math.min(100, Math.round(100 - percentUsed)));
}

export function formatMuseRemaining(remainingPct: number, topupLabel?: string | null): string {
  const tokens = topupLabel?.match(/\(\d[\d.,]*\s*[KMBT]?\s+tokens? left\)\s*$/i)?.[0].trim();
  return `${remainingPct}% còn${tokens ? " " + tokens : ""}`;
}

export function museUnconfiguredQuotaHint(transport?: "python-worker" | "chrome-cdp"): string {
  return transport === "chrome-cdp"
    ? "Cấu hình CDP URL Chrome GUI để xem hạn mức."
    : "Nạp Cookie để xem hạn mức.";
}

export function museAccountQuotaFingerprint(acc: MuseQuotaAccountLike): string {
  const transport = acc.transport ?? "python-worker";
  const cdpUrl = (acc.cdpUrl ?? "").trim().toLowerCase();
  const proxyHost = (acc.proxyHost ?? "").trim().toLowerCase();
  const quarantined = Boolean(acc.watch?.quarantined);
  return `${transport}|${cdpUrl}|${acc.authConfigured ? "1" : "0"}|${proxyHost}|${quarantined ? "1" : "0"}`;
}

function pickNewerQuota<Q extends MuseQuotaSnapshotLike>(
  a: Q | null | undefined,
  b: Q | null | undefined,
): Q | null {
  if (a && b) return a.fetchedAt >= b.fetchedAt ? a : b;
  return a ?? b ?? null;
}

export function resolveVisibleMuseQuota<Q extends MuseQuotaSnapshotLike>(
  acc: MuseQuotaAccountLike | null | undefined,
  quotaById: Record<string, Q | null | undefined>,
  errorById: Record<string, string | null | undefined>,
  loadingById: Record<string, boolean | undefined>,
): {
  quota: Q | null;
  error: string | null;
  loading: boolean;
  quarantined: boolean;
} {
  if (!acc) {
    return { quota: null, error: null, loading: false, quarantined: false };
  }
  if (acc.watch?.quarantined) {
    return { quota: null, error: null, loading: false, quarantined: true };
  }
  return {
    quota: pickNewerQuota<Q>(quotaById[acc.id] ?? null, (acc.quota as Q | null | undefined) ?? null),
    error: errorById[acc.id] !== undefined ? (errorById[acc.id] ?? null) : (acc.quotaError ?? null),
    loading: Boolean(loadingById[acc.id]),
    quarantined: false,
  };
}

export function reconcileMuseQuotaState<Q extends MuseQuotaSnapshotLike>(args: {
  prevAccounts?: readonly MuseQuotaAccountLike[];
  nextAccounts: readonly MuseQuotaAccountLike[];
  prevQuotaById: Record<string, Q | null>;
  prevErrorById: Record<string, string | null>;
  prevLoadingById: Record<string, boolean>;
  reqSeqById: Record<string, number>;
  forceResetIds?: readonly string[];
}): {
  quotaById: Record<string, Q | null>;
  errorById: Record<string, string | null>;
  loadingById: Record<string, boolean>;
  reqSeqById: Record<string, number>;
  invalidatedIds: string[];
} {
  const prevById = new Map<string, MuseQuotaAccountLike>();
  for (const acc of args.prevAccounts ?? []) {
    prevById.set(acc.id, acc);
  }
  const nextIds = new Set<string>();
  const forceSet = new Set(args.forceResetIds ?? []);
  const invalidatedIds: string[] = [];
  const quotaById: Record<string, Q | null> = {};
  const errorById: Record<string, string | null> = {};
  const loadingById: Record<string, boolean> = {};
  const reqSeqById: Record<string, number> = { ...args.reqSeqById };

  for (const acc of args.nextAccounts) {
    nextIds.add(acc.id);
    const prev = prevById.get(acc.id);
    const quarantined = Boolean(acc.watch?.quarantined);
    const changed = Boolean(prev && museAccountQuotaFingerprint(prev) !== museAccountQuotaFingerprint(acc));
    const invalidated = changed || quarantined || !acc.authConfigured || forceSet.has(acc.id);

    if (invalidated) {
      invalidatedIds.push(acc.id);
      reqSeqById[acc.id] = (reqSeqById[acc.id] ?? 0) + 1;
      loadingById[acc.id] = false;
      if (quarantined || !acc.authConfigured) {
        quotaById[acc.id] = null;
        errorById[acc.id] = null;
      } else {
        quotaById[acc.id] = (acc.quota as Q | null | undefined) ?? null;
        errorById[acc.id] = acc.quotaError ?? null;
      }
      continue;
    }

    quotaById[acc.id] = pickNewerQuota<Q>(
      (acc.quota as Q | null | undefined) ?? null,
      args.prevQuotaById[acc.id] ?? null,
    );
    if (args.prevErrorById[acc.id] !== undefined) {
      errorById[acc.id] = args.prevErrorById[acc.id] ?? null;
    } else if (acc.quotaError) {
      errorById[acc.id] = acc.quotaError;
    } else {
      errorById[acc.id] = null;
    }
    loadingById[acc.id] = Boolean(args.prevLoadingById[acc.id]);
  }

  for (const prevId of Object.keys({
    ...args.prevQuotaById,
    ...args.prevErrorById,
    ...args.prevLoadingById,
    ...reqSeqById,
  })) {
    if (!nextIds.has(prevId)) {
      if (prevId in args.prevQuotaById || prevId in args.prevErrorById || prevId in args.prevLoadingById) {
        invalidatedIds.push(prevId);
      }
      reqSeqById[prevId] = (reqSeqById[prevId] ?? 0) + 1;
    }
  }

  return { quotaById, errorById, loadingById, reqSeqById, invalidatedIds };
}

export function shouldAutoRefreshMuseQuotas<Q extends MuseQuotaSnapshotLike>(
  accounts: readonly MuseQuotaAccountLike[],
  quotaById: Record<string, Q | null | undefined>,
  nowMs: number,
): MuseQuotaAccountLike[] {
  const eligible = accounts.filter((a) => a.authConfigured && !a.watch?.quarantined);
  if (eligible.length === 0) return [];
  const needsQuota = eligible.some((a) => {
    const q = pickNewerQuota<Q>(
      (a.quota as Q | null | undefined) ?? null,
      quotaById[a.id] ?? null,
    );
    return !q || nowMs - q.fetchedAt >= MUSE_QUOTA_CACHE_TTL_MS;
  });
  return needsQuota ? eligible : [];
}
