const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  parseResetCreditCount,
  resetCreditsForAccount,
} = require("../out/codex-reset-credits.js");

test("reads the count from both Codex usage responses and keeps zero distinct from unknown", () => {
  assert.equal(parseResetCreditCount({ available_count: 2, applicable_available_count: 0 }), 2);
  assert.equal(parseResetCreditCount({ availableCount: 0 }), 0);
  for (const unusable of [null, {}, { availableCount: -1 }, { availableCount: "2" }]) {
    assert.equal(parseResetCreditCount(unusable), undefined);
  }
});

test("keeps the most recent known count when a refresh fails", () => {
  const account = { id: "a", resetCredits: 3, resetCreditsCheckedAt: 10 };
  const live = { accountId: "a", count: 1, checkedAt: 20, stale: true };
  assert.deepEqual(resetCreditsForAccount(account, live), live);
  assert.equal(
    resetCreditsForAccount({ ...account, resetCredits: 0, resetCreditsCheckedAt: 30 }, live).count,
    0,
  );
});

test("never applies a live count from another account", () => {
  const live = { accountId: "old", count: 3, checkedAt: 20 };
  assert.equal(
    resetCreditsForAccount({ id: "selected", resetCredits: 0, resetCreditsCheckedAt: 10 }, live).count,
    0,
  );
  assert.equal(resetCreditsForAccount({ id: "selected" }, live), undefined);
  assert.equal(resetCreditsForAccount(undefined, live), undefined);
});
