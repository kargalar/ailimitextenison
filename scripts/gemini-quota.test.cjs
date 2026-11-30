const assert = require("node:assert/strict");
const { test } = require("node:test");
const {
  geminiSubscriptionWindows,
  parseGeminiQuotaSummary,
  selectGeminiStatusWindows,
} = require("../out/gemini-quota.js");

const shortReset = "2030-01-01T05:00:00Z";
const weeklyReset = "2030-01-07T00:00:00Z";

test("reads the structured CLI report and shows the most restrictive Gemini limit", () => {
  const windows = parseGeminiQuotaSummary({
    groups: [
      {
        name: "Gemini Models",
        buckets: [
          { window: "weekly", remaining_fraction: 0.04, reset_time: weeklyReset },
          { window: "5h", remaining_fraction: 1, reset_time: shortReset },
        ],
      },
      {
        name: "Gemini 4 Argon",
        buckets: [{ window: "weekly", remaining_fraction: 0.22 }],
      },
    ],
  });

  assert.deepEqual(windows.map((window) => window.remainingPercent), [4, 100, 22]);
  const selected = selectGeminiStatusWindows(windows);
  assert.equal(selected.gemini.label, "Gemini · Weekly");
  assert.equal(selected.gemini.resetsAt, Date.parse(weeklyReset));
  assert.equal(selected.argon.label, "Gemini 4 Argon · Weekly");
});

test("reads older local summaries and keeps zero different from missing quota data", () => {
  const windows = parseGeminiQuotaSummary({
    response: {
      groups: [{
        displayName: "Gemini",
        buckets: [
          { window: "5h", remainingFraction: 0, resetTime: shortReset },
          { window: "weekly", resetTime: weeklyReset },
          { window: "disabled", disabled: true, remainingFraction: 1 },
          { window: "unknown", resetTime: "unavailable" },
        ],
      }],
    },
  });

  assert.deepEqual(windows.map((window) => window.remainingPercent), [0, 0]);
  assert.equal(selectGeminiStatusWindows(windows).gemini.resetsAt, Date.parse(weeklyReset));
});

test("ignores model catalog values without a subscription quota period", () => {
  const report = {
    models: {
      "gemini-new-flash": { quotaInfo: { remainingFraction: 1, resetTime: shortReset } },
    },
  };
  assert.deepEqual(parseGeminiQuotaSummary(report), []);
  assert.deepEqual(geminiSubscriptionWindows([
    { label: "Gemini New Flash", remainingPercent: 100, resetLabel: "5h" },
  ]), []);
});

test("does not report Gemini as full when the saved account only returns Claude and GPT", () => {
  const windows = parseGeminiQuotaSummary({
    groups: [{
      displayName: "Claude and GPT models",
      buckets: [
        { window: "weekly", remainingFraction: 1, resetTime: weeklyReset },
        { window: "5h", remainingFraction: 1, resetTime: shortReset },
      ],
    }],
  });

  const selected = selectGeminiStatusWindows(windows);
  assert.equal(selected.gemini, undefined);
  assert.equal(selected.gptClaude.remainingPercent, 100);
  assert.equal(selected.gptClaude.label, "Claude/GPT · 5-hour");
});

test("selects the nearer reset on equal positive limits using existing saved windows", () => {
  const weekly = {
    label: "Gemini · Weekly",
    remainingPercent: 100,
    resetsAt: Date.parse(weeklyReset),
  };
  const short = {
    label: "Gemini · 5-hour",
    remainingPercent: 100,
    resetsAt: Date.parse(shortReset),
  };
  assert.equal(selectGeminiStatusWindows([weekly, short]).gemini, short);
});
