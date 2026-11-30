import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  formatCountdownFromEpochMs,
  IndicatorId,
  QuotaWindow,
} from "./dashboard-model";

const execFileAsync = promisify(execFile);

export type GeminiIndicator = "gemini" | "gptClaude" | "argon";

export const GEMINI_INDICATOR_LABELS: Record<GeminiIndicator, string> = {
  gemini: "Gemini",
  gptClaude: "Other",
  argon: "Argon",
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function indicatorForName(name: string): GeminiIndicator {
  if (/argon/i.test(name)) return "argon";
  return /gemini|^(?:pro|flash)\b/i.test(name) ? "gemini" : "gptClaude";
}

export function getGeminiIndicator(window: QuotaWindow): IndicatorId {
  return window.indicator ?? indicatorForName(window.label);
}

function makeWindow(
  label: string,
  indicator: GeminiIndicator,
  period: string,
  quota: Record<string, unknown>,
): QuotaWindow | undefined {
  if (quota.disabled === true) return undefined;
  const resetTime = quota.resetTime ?? quota.reset_time;
  const parsedReset = typeof resetTime === "string" ? Date.parse(resetTime) : NaN;
  const resetsAt = Number.isFinite(parsedReset) ? parsedReset : undefined;
  // Quota responses can omit a zero-valued fraction. A valid reset still identifies the bucket.
  const fraction = quota.remainingFraction ??
    quota.remaining_fraction ??
    (resetsAt === undefined ? undefined : 0);
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return undefined;

  const percent = Math.max(0, Math.min(100, fraction * 100));
  return {
    label,
    indicator,
    period,
    remainingPercent: percent > 0 && percent < 1
      ? Math.max(0.1, Math.round(percent * 10) / 10)
      : Math.round(percent),
    resetsAt,
    resetLabel: formatCountdownFromEpochMs(resetsAt),
  };
}

export function parseGeminiQuotaSummary(value: unknown): QuotaWindow[] {
  const summary = asRecord(value);
  const groups = asRecord(summary?.response)?.groups ?? summary?.groups;
  if (!Array.isArray(groups)) return [];

  const windows: QuotaWindow[] = [];
  for (const entry of groups) {
    const group = asRecord(entry);
    const groupName = group?.displayName ?? group?.name;
    if (
      typeof groupName !== "string" ||
      !groupName.trim() ||
      !Array.isArray(group?.buckets)
    ) continue;

    const name = groupName.trim();
    const indicator = indicatorForName(name);
    const label = /^(?:claude and gpt models|gpt\/claude)$/i.test(name)
      ? "Claude/GPT"
      : /^gemini models$/i.test(name) ? "Gemini" : name;
    for (const rawBucket of group.buckets) {
      const bucket = asRecord(rawBucket);
      if (typeof bucket?.window !== "string" || !bucket.window.trim()) continue;
      const period = bucket.window.trim();
      const periodLabel = period === "weekly"
        ? "Weekly"
        : period === "5h" ? "5-hour" : period;
      const window = makeWindow(
        `${label} · ${periodLabel}`,
        indicator,
        period,
        bucket,
      );
      if (window) windows.push(window);
    }
  }
  return windows;
}

export function geminiSubscriptionWindows(windows: QuotaWindow[] = []): QuotaWindow[] {
  // Older saved accounts may contain model-catalog values without a quota period.
  return windows.filter((window) => window.period || / · (?:Weekly|5-hour)$/i.test(window.label));
}

export function selectGeminiStatusWindows(
  windows: QuotaWindow[],
): Partial<Record<IndicatorId, QuotaWindow>> {
  const selected: Partial<Record<IndicatorId, QuotaWindow>> = {};
  for (const window of windows) {
    const indicator = getGeminiIndicator(window);
    const current = selected[indicator];
    const reset = window.resetsAt;
    const currentReset = current?.resetsAt;
    // An exhausted quota stays blocked until all exhausted windows reset.
    const preferReset = reset !== undefined &&
      (currentReset === undefined ||
        (window.remainingPercent === 0 ? reset > currentReset : reset < currentReset));
    if (
      !current ||
      window.remainingPercent < current.remainingPercent ||
      (window.remainingPercent === current.remainingPercent && preferReset)
    ) {
      selected[indicator] = window;
    }
  }
  return selected;
}

export async function readAntigravityCliQuota(): Promise<QuotaWindow[]> {
  const home = homedir();
  const executable = process.platform === "win32" ? "agy.exe" : "agy";
  const installedPath = join(home, ".gemini", "bin", executable);
  const { stdout } = await execFileAsync(
    existsSync(installedPath) ? installedPath : executable,
    [
      "--settings",
      JSON.stringify({ disableSlashCommands: false }),
      "--print",
      "/usage",
      "--output-format",
      "json",
      "--print-timeout",
      "7s",
    ],
    { cwd: home, timeout: 10_000, maxBuffer: 256 * 1024, windowsHide: true },
  );
  const result = asRecord(JSON.parse(stdout));
  const command = asRecord(result?.command);
  if (result?.status !== "SUCCESS" || command?.name !== "usage") {
    throw new Error("Antigravity CLI did not return a quota report.");
  }
  const windows = parseGeminiQuotaSummary(command.data);
  if (windows.length === 0) throw new Error("Antigravity CLI reported no quotas.");
  return windows;
}
