import type { KnownAccount } from "./dashboard-model";

export interface ResetCreditSnapshot {
  accountId?: string;
  count: number;
  checkedAt: number;
  stale?: boolean;
}

export function parseResetCreditCount(report: unknown): number | undefined {
  if (!report || typeof report !== "object") return undefined;
  const count = "availableCount" in report
    ? report.availableCount
    : "available_count" in report
      ? report.available_count
      : undefined;
  return typeof count === "number" && Number.isSafeInteger(count) && count >= 0
    ? count
    : undefined;
}

export function resetCreditsForAccount(
  account?: Pick<KnownAccount, "id" | "resetCredits" | "resetCreditsCheckedAt" | "resetCreditsStale">,
  live?: ResetCreditSnapshot,
): ResetCreditSnapshot | undefined {
  const matching = live?.accountId === account?.id ? live : undefined;
  if (account?.resetCredits === undefined) return matching;

  const checkedAt = account.resetCreditsCheckedAt ?? 0;
  if (matching && matching.checkedAt >= checkedAt) return matching;
  return {
    accountId: account.id,
    count: account.resetCredits,
    checkedAt,
    stale: account.resetCreditsStale,
  };
}
