import assert from "node:assert/strict";
import test from "node:test";
import {
  mergeAgyAccountQuotas,
  mergeAgyQuota,
  mergeAgyStatusWithExistingQuotas,
} from "./agy-quota-merge.ts";

function makeQuota(overrides = {}) {
  return {
    nodeId: "__hub__",
    accountId: "acc_1",
    available: true,
    accountEmail: "u1@example.com",
    tier: { name: "Google AI Ultra" },
    groups: [],
    fetchedAt: 1_000,
    ...overrides,
  };
}

function makeAccount(id, overrides = {}) {
  return {
    id,
    email: `${id}@example.com`,
    authenticated: true,
    isDefault: id === "acc_1",
    models: [],
    thinkingLevels: [],
    quota: null,
    ...overrides,
  };
}

test("mergeAgyQuota prefers newer available snapshots and preserves ref on equal/older timestamps", () => {
  const older = makeQuota({ fetchedAt: 1_000 });
  const newer = makeQuota({ fetchedAt: 2_000, accountEmail: "u1+new@example.com" });

  assert.equal(mergeAgyQuota(older, newer), newer);
  assert.equal(mergeAgyQuota(newer, older), newer);

  const sameTimeClone = makeQuota({ fetchedAt: 2_000, accountEmail: "u1+new@example.com" });
  assert.equal(mergeAgyQuota(newer, sameTimeClone), newer);
});

test("mergeAgyQuota keeps cached available quota on non-auth transient errors unless allowErrorOverwrite is set", () => {
  const cached = makeQuota({ fetchedAt: 2_000 });
  const transientErr = makeQuota({
    available: false,
    fetchedAt: 3_000,
    error: "temporary timeout",
  });

  assert.equal(mergeAgyQuota(cached, transientErr), cached);
  assert.equal(
    mergeAgyQuota(cached, transientErr, { allowErrorOverwrite: false }),
    cached,
  );
});

test("mergeAgyQuota rejects stale force errors even with allowErrorOverwrite, but accepts newer force errors", () => {
  const cached = makeQuota({ fetchedAt: 2_000 });
  const staleForceErr = makeQuota({
    available: false,
    fetchedAt: 1_500,
    error: "stale force failure",
  });
  const freshForceErr = makeQuota({
    available: false,
    fetchedAt: 2_500,
    error: "fresh force failure",
  });

  assert.equal(
    mergeAgyQuota(cached, staleForceErr, { allowErrorOverwrite: true }),
    cached,
  );
  assert.equal(
    mergeAgyQuota(cached, freshForceErr, { allowErrorOverwrite: true }),
    freshForceErr,
  );
});

test("mergeAgyQuota accepts auth errors at fetchedAt >= prev.fetchedAt and ignores stale auth errors", () => {
  const cached = makeQuota({ fetchedAt: 2_000 });
  const staleAuthErr = makeQuota({
    available: false,
    fetchedAt: 1_999,
    error: "Authentication required",
  });
  const freshAuthErr = makeQuota({
    available: false,
    fetchedAt: 2_000,
    error: "Authentication required",
  });

  assert.equal(mergeAgyQuota(cached, staleAuthErr), cached);
  assert.equal(mergeAgyQuota(cached, freshAuthErr), freshAuthErr);
});

test("mergeAgyAccountQuotas preserves unchanged account references and updates only improved accounts", () => {
  const q1 = makeQuota({ accountId: "acc_1", fetchedAt: 2_000 });
  const q2 = makeQuota({
    accountId: "acc_2",
    accountEmail: "u2@example.com",
    fetchedAt: 1_000,
  });
  const acc1 = makeAccount("acc_1", { quota: q1 });
  const acc2 = makeAccount("acc_2", { quota: q2 });
  const accounts = [acc1, acc2];

  // Older/equal updates -> no change and same array/object refs
  const noop = mergeAgyAccountQuotas(accounts, {
    acc_1: makeQuota({ accountId: "acc_1", fetchedAt: 1_500 }),
    acc_2: makeQuota({ accountId: "acc_2", accountEmail: "u2@example.com", fetchedAt: 1_000 }),
  });
  assert.equal(noop.changed, false);
  assert.equal(noop.accounts, accounts);

  // Only acc_2 improves -> acc1 reference preserved, acc2 updated
  const q2New = makeQuota({
    accountId: "acc_2",
    accountEmail: "u2@example.com",
    fetchedAt: 3_000,
  });
  const partial = mergeAgyAccountQuotas(accounts, {
    acc_1: makeQuota({ accountId: "acc_1", fetchedAt: 1_500 }),
    acc_2: q2New,
  });
  assert.equal(partial.changed, true);
  assert.equal(partial.accounts[0], acc1);
  assert.notEqual(partial.accounts[1], acc2);
  assert.equal(partial.accounts[1]?.quota, q2New);
});

test("mergeAgyStatusWithExistingQuotas preserves newer per-account quotas when /status returns an older snapshot", () => {
  const newerQ1 = makeQuota({ accountId: "acc_1", fetchedAt: 5_000 });
  const olderQ2 = makeQuota({
    accountId: "acc_2",
    accountEmail: "u2@example.com",
    fetchedAt: 1_000,
  });
  const prevStatus = {
    nodeId: "node-1",
    online: true,
    installed: true,
    authenticated: true,
    hubMode: true,
    models: [],
    thinkingLevels: [],
    modes: [],
    supportsListSessions: false,
    fetchedAt: 5_000,
    accounts: [
      makeAccount("acc_1", { quota: newerQ1 }),
      makeAccount("acc_2", { quota: olderQ2 }),
    ],
  };

  const incomingOlderQ1 = makeQuota({ accountId: "acc_1", fetchedAt: 2_000 });
  const incomingNewerQ2 = makeQuota({
    accountId: "acc_2",
    accountEmail: "u2@example.com",
    fetchedAt: 6_000,
  });
  const incomingStatus = {
    ...prevStatus,
    fetchedAt: 6_000,
    accounts: [
      makeAccount("acc_1", { quota: incomingOlderQ1 }),
      makeAccount("acc_2", { quota: incomingNewerQ2 }),
    ],
  };

  const merged = mergeAgyStatusWithExistingQuotas(prevStatus, incomingStatus);
  assert.equal(merged.accounts?.[0]?.quota, newerQ1);
  assert.equal(merged.accounts?.[1]?.quota, incomingNewerQ2);
});
