import assert from "node:assert/strict";
import test from "node:test";
import {
  ACCOUNT_ORDER_STORAGE_KEY,
  DEFAULT_PROVIDER_ACCOUNT_ORDER,
  getAccountOrderSnapshot,
  isEmptyAccountOrder,
  moveAccountInVisibleOrder,
  normalizeProviderAccountOrder,
  readStoredAccountOrder,
  resetAccountOrderStoreForTests,
  setAccountOrderLocal,
  setProviderAccountOrderLocal,
  sortItemsByAccountOrder,
  subscribeAccountOrder,
  syncAccountOrderFromServer,
  writeStoredAccountOrder,
} from "./accountOrder.ts";

function createMemoryStorage() {
  const map = new Map();
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

test("normalizeProviderAccountOrder handles null, invalid shapes, whitespace, duplicates, and unknown keys", () => {
  assert.deepEqual(normalizeProviderAccountOrder(null), DEFAULT_PROVIDER_ACCOUNT_ORDER);
  assert.deepEqual(normalizeProviderAccountOrder(undefined), DEFAULT_PROVIDER_ACCOUNT_ORDER);
  assert.deepEqual(normalizeProviderAccountOrder([]), DEFAULT_PROVIDER_ACCOUNT_ORDER);
  assert.equal(isEmptyAccountOrder(DEFAULT_PROVIDER_ACCOUNT_ORDER), true);

  const normalized = normalizeProviderAccountOrder({
    muse: [" m2 ", "m1", "m2", "", 123],
    "agy-acp": ["a1", "a2"],
    "unknown-provider": ["x1"],
  });
  assert.deepEqual(normalized, {
    muse: ["m2", "m1"],
    "codex-openai": [],
    "agy-acp": ["a1", "a2"],
    "claude-code": [],
    codex: [],
  });
  assert.equal(isEmptyAccountOrder(normalized), false);
});

test("sortItemsByAccountOrder orders known ids first, appends new items stably, and ignores stale ids", () => {
  const items = [
    { id: "a", name: "A" },
    { id: "b", name: "B" },
    { id: "c", name: "C" },
    { id: "d", name: "D" },
  ];

  // Empty order keeps original order
  assert.deepEqual(
    sortItemsByAccountOrder(items, [], (x) => x.id).map((x) => x.id),
    ["a", "b", "c", "d"],
  );

  // Stale "deleted" id ignored; unlisted "a", "d" stay in original relative order after ranked items
  assert.deepEqual(
    sortItemsByAccountOrder(items, ["deleted", "c", "b", "c"], (x) => x.id).map((x) => x.id),
    ["c", "b", "a", "d"],
  );
});

test("moveAccountInVisibleOrder swaps neighbors and clamps at boundaries", () => {
  assert.deepEqual(moveAccountInVisibleOrder(["a", "b", "c"], "a", -1), ["a", "b", "c"]);
  assert.deepEqual(moveAccountInVisibleOrder(["a", "b", "c"], "c", 1), ["a", "b", "c"]);
  assert.deepEqual(moveAccountInVisibleOrder(["a", "b", "c"], "b", -1), ["b", "a", "c"]);
  assert.deepEqual(moveAccountInVisibleOrder(["a", "b", "c"], "b", 1), ["a", "c", "b"]);
  assert.deepEqual(moveAccountInVisibleOrder(["a", "b", "c"], "missing", -1), ["a", "b", "c"]);
});

test("readStoredAccountOrder and writeStoredAccountOrder persist non-empty order and clear when empty", () => {
  const storage = createMemoryStorage();
  assert.deepEqual(readStoredAccountOrder(storage), DEFAULT_PROVIDER_ACCOUNT_ORDER);

  writeStoredAccountOrder({ muse: ["m2", "m1"] }, storage);
  assert.equal(storage.map.has(ACCOUNT_ORDER_STORAGE_KEY), true);
  assert.deepEqual(readStoredAccountOrder(storage), {
    muse: ["m2", "m1"],
    "codex-openai": [],
    "agy-acp": [],
    "claude-code": [],
    codex: [],
  });

  writeStoredAccountOrder(null, storage);
  assert.equal(storage.map.has(ACCOUNT_ORDER_STORAGE_KEY), false);
  assert.deepEqual(readStoredAccountOrder(storage), DEFAULT_PROVIDER_ACCOUNT_ORDER);
});

test("reactive store notifies listeners and syncAccountOrderFromServer ignores undefined/null", () => {
  resetAccountOrderStoreForTests();
  let notifications = 0;
  const unsub = subscribeAccountOrder(() => {
    notifications += 1;
  });

  setAccountOrderLocal({ "codex-openai": ["acc-2", "acc-1"] });
  assert.equal(notifications, 1);
  assert.deepEqual(getAccountOrderSnapshot()["codex-openai"], ["acc-2", "acc-1"]);

  // Older servers omitting field (undefined) or passing null must not wipe local cache
  syncAccountOrderFromServer(undefined);
  syncAccountOrderFromServer(null);
  assert.equal(notifications, 1);
  assert.deepEqual(getAccountOrderSnapshot()["codex-openai"], ["acc-2", "acc-1"]);

  setProviderAccountOrderLocal("muse", ["m-b", "m-a"]);
  assert.equal(notifications, 2);
  assert.deepEqual(getAccountOrderSnapshot().muse, ["m-b", "m-a"]);
  assert.deepEqual(getAccountOrderSnapshot()["codex-openai"], ["acc-2", "acc-1"]);

  syncAccountOrderFromServer({
    muse: ["m-a", "m-b"],
    "codex-openai": [],
    "agy-acp": ["g2", "g1"],
    "claude-code": [],
    codex: [],
  });
  assert.equal(notifications, 3);
  assert.deepEqual(getAccountOrderSnapshot().muse, ["m-a", "m-b"]);
  assert.deepEqual(getAccountOrderSnapshot()["agy-acp"], ["g2", "g1"]);

  unsub();
  resetAccountOrderStoreForTests();
});
