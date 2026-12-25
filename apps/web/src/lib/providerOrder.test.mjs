import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PROVIDER_ORDER,
  PROVIDER_ORDER_STORAGE_KEY,
  getProviderOrderSnapshot,
  isDefaultProviderOrder,
  moveProviderInOrder,
  normalizeProviderOrder,
  readStoredProviderOrder,
  resetProviderOrderStoreForTests,
  setProviderOrderLocal,
  sortItemsByProviderOrder,
  subscribeProviderOrder,
  syncProviderOrderFromServer,
  writeStoredProviderOrder,
} from "./providerOrder.ts";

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

test("DEFAULT_PROVIDER_ORDER puts Muse first followed by Codex, Antigravity, Anthropic Compat, OpenAI Compat", () => {
  assert.deepEqual(DEFAULT_PROVIDER_ORDER, [
    "muse",
    "codex-openai",
    "agy-acp",
    "claude-code",
    "codex",
  ]);
  assert.equal(isDefaultProviderOrder(DEFAULT_PROVIDER_ORDER), true);
});

test("normalizeProviderOrder handles null, empty, unknown ids, duplicates, whitespace, and missing providers", () => {
  assert.deepEqual(normalizeProviderOrder(null), DEFAULT_PROVIDER_ORDER);
  assert.deepEqual(normalizeProviderOrder(undefined), DEFAULT_PROVIDER_ORDER);
  assert.deepEqual(normalizeProviderOrder([]), DEFAULT_PROVIDER_ORDER);

  // Unknown ids ignored, duplicates deduped keeping first occurrence, missing appended in default order
  assert.deepEqual(
    normalizeProviderOrder([
      "unknown-provider",
      " codex ",
      "agy-acp",
      "codex",
      "future-engine",
      123,
    ]),
    ["codex", "agy-acp", "muse", "codex-openai", "claude-code"],
  );

  // Only unknown ids falls back to full default order (Muse first)
  assert.deepEqual(normalizeProviderOrder(["foo", "bar"]), DEFAULT_PROVIDER_ORDER);

  // Full custom permutation preserved
  const custom = ["claude-code", "codex", "muse", "agy-acp", "codex-openai"];
  assert.deepEqual(normalizeProviderOrder(custom), custom);
  assert.equal(isDefaultProviderOrder(custom), false);
});

test("moveProviderInOrder reorders immutably and clamps at boundaries", () => {
  const initial = [...DEFAULT_PROVIDER_ORDER];
  // Moving first item earlier is a no-op
  assert.deepEqual(moveProviderInOrder(initial, "muse", -1), initial);
  // Moving last item later is a no-op
  assert.deepEqual(moveProviderInOrder(initial, "codex", 1), initial);

  // Move Muse down one position
  const step1 = moveProviderInOrder(initial, "muse", 1);
  assert.deepEqual(step1, ["codex-openai", "muse", "agy-acp", "claude-code", "codex"]);
  assert.deepEqual(initial, DEFAULT_PROVIDER_ORDER); // input not mutated

  // Move OpenAI Compat (codex) earlier
  const step2 = moveProviderInOrder(step1, "codex", -1);
  assert.deepEqual(step2, ["codex-openai", "muse", "agy-acp", "codex", "claude-code"]);
});

test("sortItemsByProviderOrder applies order to full and filtered provider lists", () => {
  const customOrder = ["claude-code", "muse", "codex", "codex-openai", "agy-acp"];

  const allTabs = [
    { id: "codex-openai", label: "Codex" },
    { id: "agy-acp", label: "Antigravity" },
    { id: "claude-code", label: "Anthropic Compat" },
    { id: "codex", label: "OpenAI Compat" },
    { id: "muse", label: "Muse" },
  ];
  assert.deepEqual(
    sortItemsByProviderOrder(allTabs, customOrder, (t) => t.id).map((t) => t.id),
    ["claude-code", "muse", "codex", "codex-openai", "agy-acp"],
  );

  // DefaultModelPicker keeps Muse even when other providers have no models.
  const available = allTabs.filter((t) => t.id === "muse" || t.id === "codex");
  assert.deepEqual(
    sortItemsByProviderOrder(available, customOrder, (t) => t.id).map((t) => t.id),
    ["muse", "codex"],
  );

  // A picker that excludes Muse still keeps the remaining relative order.
  const withoutMuse = allTabs.filter((t) => t.id !== "muse");
  assert.deepEqual(
    sortItemsByProviderOrder(withoutMuse, customOrder, (t) => t.id).map((t) => t.id),
    ["claude-code", "codex", "codex-openai", "agy-acp"],
  );
});

test("readStoredProviderOrder and writeStoredProviderOrder validate and persist cleanly", () => {
  const storage = createMemoryStorage();

  // Empty storage -> default order (Muse first)
  assert.deepEqual(readStoredProviderOrder(storage), DEFAULT_PROVIDER_ORDER);

  // Corrupt JSON / non-array JSON -> safe fallback to default
  storage.setItem(PROVIDER_ORDER_STORAGE_KEY, "{not-json");
  assert.deepEqual(readStoredProviderOrder(storage), DEFAULT_PROVIDER_ORDER);
  storage.setItem(PROVIDER_ORDER_STORAGE_KEY, JSON.stringify({ order: ["codex"] }));
  assert.deepEqual(readStoredProviderOrder(storage), DEFAULT_PROVIDER_ORDER);

  // Partial + unknown saved list -> normalized on read
  storage.setItem(PROVIDER_ORDER_STORAGE_KEY, JSON.stringify(["agy-acp", "stale-id", "agy-acp"]));
  assert.deepEqual(readStoredProviderOrder(storage), [
    "agy-acp",
    "muse",
    "codex-openai",
    "claude-code",
    "codex",
  ]);

  // Writing custom order persists normalized JSON
  const saved = writeStoredProviderOrder(["codex", "muse"], storage);
  assert.deepEqual(saved, ["codex", "muse", "codex-openai", "agy-acp", "claude-code"]);
  assert.deepEqual(readStoredProviderOrder(storage), saved);

  // Writing null or default order clears storage key
  writeStoredProviderOrder(null, storage);
  assert.equal(storage.getItem(PROVIDER_ORDER_STORAGE_KEY), null);
  assert.deepEqual(readStoredProviderOrder(storage), DEFAULT_PROVIDER_ORDER);
});

test("shared reactive provider order store notifies subscribers and respects server sync semantics", () => {
  resetProviderOrderStoreForTests();
  let notifications = 0;
  const unsub = subscribeProviderOrder(() => {
    notifications += 1;
  });

  try {
    assert.deepEqual(getProviderOrderSnapshot(), DEFAULT_PROVIDER_ORDER);

    const custom = ["codex-openai", "muse", "agy-acp", "claude-code", "codex"];
    setProviderOrderLocal(custom);
    assert.deepEqual(getProviderOrderSnapshot(), custom);
    assert.equal(notifications, 1);

    // Setting same order does not emit spurious notifications
    setProviderOrderLocal(custom);
    assert.equal(notifications, 1);

    // Undefined from older server does not clobber local state
    syncProviderOrderFromServer(undefined);
    assert.deepEqual(getProviderOrderSnapshot(), custom);
    assert.equal(notifications, 1);

    // Explicit array from server updates store and notifies subscribers
    syncProviderOrderFromServer(["claude-code", "unknown-id"]);
    assert.deepEqual(getProviderOrderSnapshot(), [
      "claude-code",
      "muse",
      "codex-openai",
      "agy-acp",
      "codex",
    ]);
    assert.equal(notifications, 2);

    // Resetting to null restores default order (Muse first)
    setProviderOrderLocal(null);
    assert.deepEqual(getProviderOrderSnapshot(), DEFAULT_PROVIDER_ORDER);
    assert.equal(notifications, 3);
  } finally {
    unsub();
    resetProviderOrderStoreForTests();
  }
});
