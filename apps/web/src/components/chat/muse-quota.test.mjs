import assert from "node:assert/strict";
import test from "node:test";
import {
  MUSE_QUOTA_CACHE_TTL_MS,
  formatMuseRemaining,
  museRemainingPct,
  museUnconfiguredQuotaHint,
  reconcileMuseQuotaState,
  resolveVisibleMuseQuota,
  shouldAutoRefreshMuseQuotas,
} from "./muse-quota.ts";

test("Muse labels show the same remaining percentage as the bar", () => {
  assert.equal(formatMuseRemaining(museRemainingPct(78)), "22% còn");
  assert.equal(formatMuseRemaining(museRemainingPct(0)), "100% còn");
  assert.equal(formatMuseRemaining(museRemainingPct(100)), "0% còn");
});

test("Muse topup keeps only the remaining token count", () => {
  assert.equal(formatMuseRemaining(100, "0% used (1B tokens left)"), "100% còn (1B tokens left)");
  assert.equal(formatMuseRemaining(22, "78% used (78% used)"), "22% còn");
  assert.equal(formatMuseRemaining(22, null), "22% còn");
});

test("museUnconfiguredQuotaHint returns transport-specific guidance", () => {
  assert.match(museUnconfiguredQuotaHint("chrome-cdp"), /CDP URL Chrome GUI/i);
  assert.match(museUnconfiguredQuotaHint("python-worker"), /Cookie/i);
  assert.match(museUnconfiguredQuotaHint(undefined), /Cookie/i);
});

test("reconcileMuseQuotaState is immutable on reqSeqById, keeps newer fetchedAt, and resets only invalidated accounts", () => {
  const q1 = { fetchedAt: 1000, percentUsed: 10 };
  const q2 = { fetchedAt: 2000, percentUsed: 50 };
  const prevAccounts = [
    { id: "a1", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9225", authConfigured: true, proxyHost: null, watch: { quarantined: false } },
    { id: "a2", transport: "python-worker", cdpUrl: null, authConfigured: true, proxyHost: "p1", watch: { quarantined: false } },
    { id: "a3", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9226", authConfigured: true, proxyHost: null, watch: { quarantined: false } },
  ];
  const reqSeqInput = { a1: 3, a2: 1, a3: 2 };

  // Unchanged config keeps quota, error, loading & seq (without mutating input reqSeqById)
  const rSame = reconcileMuseQuotaState({
    prevAccounts,
    nextAccounts: prevAccounts,
    prevQuotaById: { a1: q1, a2: q2, a3: q1 },
    prevErrorById: { a1: "temp err", a2: null, a3: null },
    prevLoadingById: { a1: true, a2: false, a3: false },
    reqSeqById: reqSeqInput,
  });
  assert.deepEqual(rSame.invalidatedIds, []);
  assert.equal(rSame.quotaById.a1, q1);
  assert.equal(rSame.errorById.a1, "temp err");
  assert.equal(rSame.loadingById.a1, true);
  assert.equal(rSame.reqSeqById.a1, 3);
  assert.deepEqual(reqSeqInput, { a1: 3, a2: 1, a3: 2 });

  // R2-M2: Older server snapshot does not overwrite newer local snapshot with identical fingerprint
  const rNewer = reconcileMuseQuotaState({
    prevAccounts: [prevAccounts[0]],
    nextAccounts: [{ ...prevAccounts[0], quota: { fetchedAt: 1500, percentUsed: 99 } }],
    prevQuotaById: { a1: { fetchedAt: 3000, percentUsed: 12 } },
    prevErrorById: {},
    prevLoadingById: { a1: false },
    reqSeqById: { a1: 4 },
  });
  assert.equal(rNewer.quotaById.a1.percentUsed, 12);
  assert.equal(rNewer.quotaById.a1.fetchedAt, 3000);

  // Changing cdpUrl on a1, proxyHost on a2, deleting a3 invalidates all three & returns new reqSeqById
  const nextAccounts = [
    { id: "a1", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9299", authConfigured: true, proxyHost: null, quota: null, quotaError: null, watch: { quarantined: false } },
    { id: "a2", transport: "python-worker", cdpUrl: null, authConfigured: true, proxyHost: "p2", quota: null, quotaError: null, watch: { quarantined: false } },
  ];
  const rChanged = reconcileMuseQuotaState({
    prevAccounts,
    nextAccounts,
    prevQuotaById: { a1: q1, a2: q2, a3: q1 },
    prevErrorById: { a1: "old err", a2: "old err2", a3: "old err3" },
    prevLoadingById: { a1: true, a2: true, a3: true },
    reqSeqById: reqSeqInput,
  });
  // R2-L3: Original input object must remain untouched
  assert.deepEqual(reqSeqInput, { a1: 3, a2: 1, a3: 2 });
  assert.equal(rChanged.quotaById.a1, null);
  assert.equal(rChanged.errorById.a1, null);
  assert.equal(rChanged.loadingById.a1, false);
  assert.equal(rChanged.quotaById.a2, null);
  assert.equal(rChanged.loadingById.a2, false);
  assert.equal("a3" in rChanged.quotaById, false);
  assert.equal(rChanged.reqSeqById.a1, 4);
  assert.equal(rChanged.reqSeqById.a2, 2);
  assert.equal(rChanged.reqSeqById.a3, 3);

  // R2-M3: Editing/resetting account B while account A is loading preserves A's loading & seq
  const rEditB = reconcileMuseQuotaState({
    prevAccounts: nextAccounts,
    nextAccounts,
    prevQuotaById: { a1: q1, a2: q2 },
    prevErrorById: { a1: null, a2: "e2" },
    prevLoadingById: { a1: true, a2: true },
    reqSeqById: rChanged.reqSeqById,
    forceResetIds: ["a2"],
  });
  assert.equal(rEditB.loadingById.a1, true);
  assert.equal(rEditB.reqSeqById.a1, 4);
  assert.equal(rEditB.loadingById.a2, false);
  assert.equal(rEditB.quotaById.a2, null);
  assert.equal(rEditB.reqSeqById.a2, 3);

  // Quarantine clears state & bumps seq
  const rQuar = reconcileMuseQuotaState({
    prevAccounts: nextAccounts,
    nextAccounts: [
      { ...nextAccounts[0], watch: { quarantined: true } },
      nextAccounts[1],
    ],
    prevQuotaById: { a1: q1, a2: q2 },
    prevErrorById: { a1: "e1", a2: null },
    prevLoadingById: { a1: true, a2: false },
    reqSeqById: rChanged.reqSeqById,
  });
  assert.equal(rQuar.quotaById.a1, null);
  assert.equal(rQuar.errorById.a1, null);
  assert.equal(rQuar.loadingById.a1, false);
  assert.equal(rQuar.reqSeqById.a1, 5);

  // Changing transport invalidates even when quota is missing on server snapshot
  const rTrans = reconcileMuseQuotaState({
    prevAccounts: [{ id: "a1", transport: "chrome-cdp", cdpUrl: "http://127.0.0.1:9225", authConfigured: true }],
    nextAccounts: [{ id: "a1", transport: "python-worker", cdpUrl: null, authConfigured: true }],
    prevQuotaById: { a1: q1 },
    prevErrorById: { a1: "err" },
    prevLoadingById: { a1: true },
    reqSeqById: { a1: 10 },
  });
  assert.equal(rTrans.quotaById.a1, null);
  assert.equal(rTrans.errorById.a1, null);
  assert.equal(rTrans.loadingById.a1, false);
});

test("resolveVisibleMuseQuota hides stale acc.quota/error/loading when quarantined and picks newer snapshot otherwise", () => {
  const stale = { fetchedAt: 1000, percentUsed: 80 };
  const newer = { fetchedAt: 5000, percentUsed: 20 };
  const quarAcc = {
    id: "q1",
    authConfigured: true,
    quota: stale,
    quotaError: "old err",
    watch: { quarantined: true },
  };
  assert.deepEqual(
    resolveVisibleMuseQuota(quarAcc, { q1: newer }, { q1: "local err" }, { q1: true }),
    { quota: null, error: null, loading: false, quarantined: true },
  );

  const okAcc = {
    id: "ok1",
    authConfigured: true,
    quota: stale,
    quotaError: null,
    watch: { quarantined: false },
  };
  assert.deepEqual(
    resolveVisibleMuseQuota(okAcc, { ok1: newer }, {}, { ok1: false }),
    { quota: newer, error: null, loading: false, quarantined: false },
  );
  assert.deepEqual(
    resolveVisibleMuseQuota(null, {}, {}, {}),
    { quota: null, error: null, loading: false, quarantined: false },
  );
});

test("shouldAutoRefreshMuseQuotas respects 10m TTL, newer local snapshot, config reset, and quarantine", () => {
  const now = 20 * 60_000;
  const fresh = { fetchedAt: now - MUSE_QUOTA_CACHE_TTL_MS + 1000 };
  const expired = { fetchedAt: now - MUSE_QUOTA_CACHE_TTL_MS };
  const accounts = [
    { id: "fresh", authConfigured: true, quota: expired, watch: { quarantined: false } },
    { id: "quar", authConfigured: true, watch: { quarantined: true } },
    { id: "unconf", authConfigured: false, watch: { quarantined: false } },
  ];
  // Newer local snapshot prevents unnecessary refresh even if server snapshot is older
  assert.deepEqual(
    shouldAutoRefreshMuseQuotas(accounts, { fresh, quar: null, unconf: null }, now),
    [],
  );
  // Reset to null with no server quota refreshes immediately without waiting 10m
  const noServerQuota = [
    { id: "fresh", authConfigured: true, watch: { quarantined: false } },
    accounts[1],
    accounts[2],
  ];
  assert.deepEqual(
    shouldAutoRefreshMuseQuotas(noServerQuota, { fresh: null, quar: null, unconf: null }, now).map((a) => a.id),
    ["fresh"],
  );
  // At exact 10m boundary refreshes
  assert.deepEqual(
    shouldAutoRefreshMuseQuotas(noServerQuota, { fresh: expired, quar: null, unconf: null }, now).map((a) => a.id),
    ["fresh"],
  );
});
