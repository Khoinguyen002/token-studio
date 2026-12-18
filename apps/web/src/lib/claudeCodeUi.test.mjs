import assert from "node:assert/strict";
import test from "node:test";
import { formatClaudeQuotaAccountSummary, formatClaudeQuotaReset } from "./claudeCodeUi.ts";

test("formatClaudeQuotaAccountSummary shows OpenRouter account credits only when fully available", () => {
  const base = {
    available: true,
    source: "openrouter-key",
    unit: "USD",
    currencySymbol: "$",
    fetchedAt: 1,
    accountCreditsUsd: 10,
    accountUsageUsd: 0.41,
    accountRemainingUsd: 9.59,
  };

  assert.equal(formatClaudeQuotaAccountSummary(base), "Balance: $9.59");
  // Already the main headline for uncapped keys -> do not duplicate.
  assert.equal(formatClaudeQuotaAccountSummary({ ...base, source: "openrouter-credits" }), null);
  // Missing account remaining -> no secondary line; credits/usage not needed for remaining-only label.
  assert.equal(formatClaudeQuotaAccountSummary({ ...base, accountRemainingUsd: undefined }), null);
  assert.equal(
    formatClaudeQuotaAccountSummary({ ...base, accountCreditsUsd: undefined }),
    "Balance: $9.59",
  );
  assert.equal(
    formatClaudeQuotaAccountSummary({ available: true, source: "openrouter-key", fetchedAt: 1 }),
    null,
  );
  // Other providers -> never show.
  assert.equal(formatClaudeQuotaAccountSummary({ ...base, source: "stali" }), null);
});

test("formatClaudeQuotaReset formats compact relative reset countdown", () => {
  assert.equal(formatClaudeQuotaReset({ limitReset: "weekly" }), null);
  assert.equal(formatClaudeQuotaReset({}), null);
  assert.equal(
    formatClaudeQuotaReset({ resetsAt: new Date(Date.now() + 3 * 86_400_000 + 60_000).toISOString() }),
    "Reset in 3d",
  );
  assert.equal(
    formatClaudeQuotaReset({ resetsAt: new Date(Date.now() + 2 * 86_400_000 + 3 * 3_600_000 + 60_000).toISOString() }),
    "Reset in 2d 3h",
  );
  assert.match(
    formatClaudeQuotaReset({ resetsAt: new Date(Date.now() + 3_600_000 + 60_000).toISOString() }),
    /^Reset in \d+h/,
  );
  assert.match(
    formatClaudeQuotaReset({ resetsAt: new Date(Date.now() + 5 * 60_000).toISOString() }),
    /^Reset in \d+m$/,
  );
  assert.equal(formatClaudeQuotaReset({ resetsAt: "2020-01-01T00:00:00.000Z" }), "Reset now");
});