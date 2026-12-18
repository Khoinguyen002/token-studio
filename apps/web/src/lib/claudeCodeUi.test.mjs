import assert from "node:assert/strict";
import test from "node:test";
import { formatClaudeQuotaAccountSummary } from "./claudeCodeUi.ts";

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

  assert.equal(
    formatClaudeQuotaAccountSummary(base),
    "Account credits: $9.59 / $10.00 · đã dùng $0.41",
  );
  // Already the main headline for uncapped keys -> do not duplicate.
  assert.equal(formatClaudeQuotaAccountSummary({ ...base, source: "openrouter-credits" }), null);
  // Missing /credits fields -> no secondary line.
  assert.equal(formatClaudeQuotaAccountSummary({ ...base, accountRemainingUsd: undefined }), null);
  assert.equal(formatClaudeQuotaAccountSummary({ ...base, accountCreditsUsd: undefined }), null);
  assert.equal(
    formatClaudeQuotaAccountSummary({ available: true, source: "openrouter-key", fetchedAt: 1 }),
    null,
  );
  // Other providers -> never show.
  assert.equal(formatClaudeQuotaAccountSummary({ ...base, source: "stali" }), null);
});