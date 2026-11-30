const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  buildCodexAuthPayload,
  parseCodexAuthFile,
  pickFresherCodexTokens,
  resolveAccountActiveFlag,
  shouldFallbackToCurrentAccessToken,
  shouldRetryQuotaWithRefresh,
} = require("../out/codex-auth.js");

function makeJwt(payload) {
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString(
    "base64url",
  );
  return `header.${encodedPayload}.signature`;
}

test("buildCodexAuthPayload includes auth_mode and preserves optional metadata", () => {
  const payload = buildCodexAuthPayload(
    {
      accessToken: "acc-1",
      refreshToken: "ref-1",
      idToken: "id-1",
      accountId: "acct-123",
      oauthProvenance: { issuer: "https://auth.openai.com" },
      loginOwnerId: "owner-xyz",
    },
    "2026-11-30T12:00:00.000Z",
  );

  assert.equal(payload.auth_mode, "chatgpt");
  assert.equal(payload.OPENAI_API_KEY, null);
  assert.equal(payload.last_refresh, "2026-11-30T12:00:00.000Z");
  assert.deepEqual(payload.tokens, {
    id_token: "id-1",
    access_token: "acc-1",
    refresh_token: "ref-1",
    oauth_provenance: { issuer: "https://auth.openai.com" },
    login_owner_id: "owner-xyz",
    account_id: "acct-123",
  });
});

test("parseCodexAuthFile extracts claims, metadata, and normalized expiry", () => {
  const accessToken = makeJwt({
    exp: 1_800_000_000,
    "https://api.openai.com/auth": {
      chatgpt_plan_type: "plus",
      chatgpt_account_id: "claim-acct",
    },
  });
  const idToken = makeJwt({
    email: "user@example.com",
    name: "Test User",
  });

  const parsed = parseCodexAuthFile(
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        access_token: accessToken,
        refresh_token: "ref-abc",
        id_token: idToken,
        oauth_provenance: { client_id: "app_123" },
        login_owner_id: "owner-1",
      },
    }),
  );

  assert.ok(parsed);
  assert.equal(parsed.email, "user@example.com");
  assert.equal(parsed.name, "Test User");
  assert.equal(parsed.plan, "plus");
  assert.equal(parsed.tokens.accountId, "claim-acct");
  assert.equal(parsed.tokens.expiresAt, 1_800_000_000_000);
  assert.equal(parsed.tokens.authMode, "chatgpt");
  assert.deepEqual(parsed.tokens.oauthProvenance, { client_id: "app_123" });
  assert.equal(parsed.tokens.loginOwnerId, "owner-1");
});

test("pickFresherCodexTokens chooses higher expiration and prefers refresh token on tie", () => {
  const older = {
    accessToken: makeJwt({ exp: 1_700_000_000 }),
    refreshToken: "ref-old",
  };
  const newer = {
    accessToken: makeJwt({ exp: 1_800_000_000 }),
    refreshToken: "ref-new",
  };
  assert.equal(pickFresherCodexTokens(older, newer), newer);
  assert.equal(pickFresherCodexTokens(newer, older), newer);

  const sameWithRefresh = {
    accessToken: makeJwt({ exp: 1_800_000_000 }),
    refreshToken: "ref-keep",
  };
  const sameWithoutRefresh = {
    accessToken: makeJwt({ exp: 1_800_000_000 }),
  };
  assert.equal(
    pickFresherCodexTokens(sameWithRefresh, sameWithoutRefresh),
    sameWithRefresh,
  );
});

test("shouldFallbackToCurrentAccessToken allows unexpired token and rejects expired token", () => {
  const now = 1_750_000_000_000;
  assert.equal(
    shouldFallbackToCurrentAccessToken(
      { accessToken: makeJwt({ exp: 1_750_000_060 }) },
      now,
    ),
    true,
  );
  assert.equal(
    shouldFallbackToCurrentAccessToken(
      { accessToken: makeJwt({ exp: 1_749_999_990 }) },
      now,
    ),
    false,
  );
});

test("shouldRetryQuotaWithRefresh only retries HTTP 401 for codex and gemini", () => {
  assert.equal(
    shouldRetryQuotaWithRefresh("codex", new Error("Codex quota HTTP 401")),
    true,
  );
  assert.equal(
    shouldRetryQuotaWithRefresh("codex", new Error("Codex quota HTTP 429")),
    false,
  );
  assert.equal(
    shouldRetryQuotaWithRefresh("codex", new Error("fetch failed")),
    false,
  );
  assert.equal(
    shouldRetryQuotaWithRefresh("gemini", new Error("Gemini loadCodeAssist HTTP 401")),
    true,
  );
  assert.equal(
    shouldRetryQuotaWithRefresh("claude", new Error("Claude quota HTTP 401")),
    false,
  );
});

test("resolveAccountActiveFlag keeps a single active account when current identity is known", () => {
  const current = {
    provider: "codex",
    connected: true,
    email: "Second@Example.com",
  };

  assert.equal(
    resolveAccountActiveFlag({ email: "first@example.com", active: true }, current),
    false,
  );
  assert.equal(
    resolveAccountActiveFlag({ email: "second@example.com", active: false }, current),
    true,
  );
  assert.equal(
    resolveAccountActiveFlag({ email: "first@example.com", active: true }, undefined),
    true,
  );
});
