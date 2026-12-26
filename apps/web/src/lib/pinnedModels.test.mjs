import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PROVIDER_PINNED_MODELS,
  PINNED_MODELS_STORAGE_KEY,
  getPinnedModelsSnapshot,
  isPinnedModel,
  normalizeProviderPinnedModels,
  promotePinnedModel,
  readStoredPinnedModels,
  resetPinnedModelsStoreForTests,
  setPinnedModelsLocal,
  subscribePinnedModels,
  syncPinnedModelsFromServer,
  togglePinnedModelLocal,
  writeStoredPinnedModels,
} from "./pinnedModels.ts";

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

test("normalizeProviderPinnedModels handles defaults, strings, trimming, accountId, and invalid entries", () => {
  assert.deepEqual(normalizeProviderPinnedModels(undefined), DEFAULT_PROVIDER_PINNED_MODELS);
  assert.deepEqual(normalizeProviderPinnedModels(null), DEFAULT_PROVIDER_PINNED_MODELS);
  assert.deepEqual(normalizeProviderPinnedModels("bad"), DEFAULT_PROVIDER_PINNED_MODELS);

  const normalized = normalizeProviderPinnedModels({
    codex: { model: "  glm-5.3  ", accountId: "  openrouter  " },
    "codex-openai": "  gpt-5.4  ",
    "agy-acp": { model: "gemini-4-neon", accountId: "   " },
    "claude-code": { model: "   ", accountId: "p1" },
    unknown: { model: "foo" },
  });
  assert.deepEqual(normalized, {
    codex: { model: "glm-5.3", accountId: "openrouter" },
    "codex-openai": { model: "gpt-5.4" },
    "agy-acp": { model: "gemini-4-neon" },
    "claude-code": null,
  });
});

test("promotePinnedModel moves pinned model to index 0, respects accountId and matchFn", () => {
  const list = [
    { id: "a", label: "A" },
    { id: "b", label: "B" },
    { id: "c", label: "C" },
  ];

  // Promotes matching id without mutating input
  const promoted = promotePinnedModel(list, { model: "c" });
  assert.deepEqual(promoted.map((m) => m.id), ["c", "a", "b"]);
  assert.deepEqual(list.map((m) => m.id), ["a", "b", "c"]);

  // Missing pin or already first leaves order intact
  assert.deepEqual(promotePinnedModel(list, { model: "missing" }).map((m) => m.id), ["a", "b", "c"]);
  assert.deepEqual(promotePinnedModel(list, { model: "a" }).map((m) => m.id), ["a", "b", "c"]);
  assert.deepEqual(promotePinnedModel(list, null).map((m) => m.id), ["a", "b", "c"]);

  // Scoped by accountId when both specify it
  assert.deepEqual(
    promotePinnedModel(list, { model: "c", accountId: "openrouter" }, { accountId: "alibaba" }).map(
      (m) => m.id,
    ),
    ["a", "b", "c"],
  );
  assert.deepEqual(
    promotePinnedModel(
      list,
      { model: "c", accountId: "openrouter" },
      { accountId: "openrouter" },
    ).map((m) => m.id),
    ["c", "a", "b"],
  );

  // Custom matchFn (e.g. Antigravity orchestrator)
  const agy = [
    { id: "gemini-4-neon", label: "Neon" },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator" },
  ];
  const isOrch = (id) => id.includes("orchestrator");
  assert.deepEqual(
    promotePinnedModel(
      agy,
      { model: "gemini-pro-orchestrator-carbon" },
      { matchFn: (m, pin) => (isOrch(pin.model) ? isOrch(m.id) : m.id === pin.model) },
    ).map((m) => m.id),
    ["gemini-pro-orchestrator-neon", "gemini-4-neon"],
  );
  assert.equal(
    isPinnedModel(
      { model: "gemini-pro-orchestrator-carbon" },
      "gemini-pro-orchestrator-neon",
      { matchFn: (pin) => isOrch(pin.model) },
    ),
    true,
  );
});

test("readStoredPinnedModels and writeStoredPinnedModels persist and handle corrupt JSON", () => {
  const storage = createMemoryStorage();
  assert.deepEqual(readStoredPinnedModels(storage), DEFAULT_PROVIDER_PINNED_MODELS);

  storage.setItem(PINNED_MODELS_STORAGE_KEY, "{broken");
  assert.deepEqual(readStoredPinnedModels(storage), DEFAULT_PROVIDER_PINNED_MODELS);

  storage.setItem(PINNED_MODELS_STORAGE_KEY, JSON.stringify(["not-an-object"]));
  assert.deepEqual(readStoredPinnedModels(storage), DEFAULT_PROVIDER_PINNED_MODELS);

  const saved = writeStoredPinnedModels(
    { codex: { model: "glm-5.3", accountId: "p1" } },
    storage,
  );
  assert.deepEqual(saved.codex, { model: "glm-5.3", accountId: "p1" });
  assert.deepEqual(readStoredPinnedModels(storage), saved);

  // Clearing all pins removes key from storage
  writeStoredPinnedModels(DEFAULT_PROVIDER_PINNED_MODELS, storage);
  assert.equal(storage.getItem(PINNED_MODELS_STORAGE_KEY), null);
});

test("togglePinnedModelLocal enforces 1 pin per provider, moves to front idempotently, and sync ignores undefined", () => {
  resetPinnedModelsStoreForTests();
  let notifications = 0;
  const unsub = subscribePinnedModels(() => {
    notifications += 1;
  });

  try {
    // Pin model on codex
    const r1 = togglePinnedModelLocal("codex", { model: "glm-5.3", accountId: "openrouter" });
    assert.deepEqual(r1.value, { model: "glm-5.3", accountId: "openrouter" });
    assert.deepEqual(getPinnedModelsSnapshot().codex, { model: "glm-5.3", accountId: "openrouter" });
    assert.equal(notifications, 1);

    // Pin another provider without disturbing codex
    togglePinnedModelLocal("agy-acp", { model: "gemini-4-neon" });
    assert.deepEqual(getPinnedModelsSnapshot().codex, { model: "glm-5.3", accountId: "openrouter" });
    assert.deepEqual(getPinnedModelsSnapshot()["agy-acp"], { model: "gemini-4-neon" });
    assert.equal(notifications, 2);

    // Replace existing pin on codex (max 1 per provider)
    togglePinnedModelLocal("codex", { model: "qwen4-max-preview", accountId: "alibaba" });
    assert.deepEqual(getPinnedModelsSnapshot().codex, {
      model: "qwen4-max-preview",
      accountId: "alibaba",
    });
    assert.equal(notifications, 3);

    // Moving the first entry again leaves the order unchanged
    const repeated = togglePinnedModelLocal("codex", {
      model: "qwen4-max-preview",
      accountId: "alibaba",
    });
    assert.deepEqual(repeated.value, getPinnedModelsSnapshot().codex);
    assert.equal(repeated.value.model, "qwen4-max-preview");
    assert.deepEqual(getPinnedModelsSnapshot()["agy-acp"], { model: "gemini-4-neon" });
    assert.equal(notifications, 3);

    // Undefined / array from older server does not clobber local state
    syncPinnedModelsFromServer(undefined);
    syncPinnedModelsFromServer([]);
    assert.deepEqual(getPinnedModelsSnapshot()["agy-acp"], { model: "gemini-4-neon" });
    assert.equal(notifications, 3);

    // Explicit object from server updates store
    syncPinnedModelsFromServer({ "codex-openai": { model: "gpt-5.4" } });
    assert.deepEqual(getPinnedModelsSnapshot(), {
      codex: null,
      "codex-openai": { model: "gpt-5.4" },
      "agy-acp": null,
      "claude-code": null,
    });
    assert.equal(notifications, 4);

    setPinnedModelsLocal(null);
    assert.deepEqual(getPinnedModelsSnapshot(), DEFAULT_PROVIDER_PINNED_MODELS);
    assert.equal(notifications, 5);
  } finally {
    unsub();
    resetPinnedModelsStoreForTests();
  }
});
