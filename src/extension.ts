import * as vscode from "vscode";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { promisify } from "node:util";
import * as http from "node:http";
import * as https from "node:https";
import { AccountDirectory, readClaudeAccount } from "./accounts";
import {
  parseResetCreditCount,
  ResetCreditSnapshot,
  resetCreditsForAccount,
} from "./codex-reset-credits";
import { Dashboard } from "./dashboard";
import {
  AccountIdentity,
  DashboardState,
  DisplaySettings,
  INDICATORS,
  IndicatorId,
  KnownAccount,
  ProviderId,
  ProviderQuota,
  QuotaWindow,
  formatCountdownFromEpochMs,
  statusText,
} from "./dashboard-model";
import {
  GEMINI_INDICATOR_LABELS,
  GeminiIndicator,
  geminiSubscriptionWindows,
  getGeminiIndicator,
  parseGeminiQuotaSummary,
  readAntigravityCliQuota,
  selectGeminiStatusWindows,
} from "./gemini-quota";

const execFileAsync = promisify(execFile);
const APP_SERVER_TIMEOUT_MS = 15_000;
const RESET_ATTEMPT_STORAGE_KEY = "resetCreditPendingIdempotencyKey";
const YELLOW_REMAINING_PERCENT = 30;
const ORANGE_REMAINING_PERCENT = 20;
const RED_REMAINING_PERCENT = 10;
const COUNTDOWN_REFRESH_INTERVAL_MS = 60_000;
const VISIBLE_PROVIDERS_SETTING = "visibleProviders";
const DEFAULT_VISIBLE_PROVIDERS = ["codex", "gemini", "claude"];
const PROVIDER_ICONS = {
  codex: "$(ai-limit-codex)",
  gemini: "$(ai-limit-gemini)",
  claude: "$(ai-limit-claude)",
} as const;
const CLAUDE_USAGE_API_PATH = "/api/oauth/usage";
const CLAUDE_USAGE_TIMEOUT_MS = 8_000;
const ANTIGRAVITY_API_TIMEOUT_MS = 5_000;
const ANTIGRAVITY_USAGE_API_PATH =
  "/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary";
const CLIENT_INFO = {
  name: "ai-limit-status-vscode",
  title: "AI Limit Status",
  version: "1.4.2",
};

const POWERSHELL_CONNECTION_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$servers = @(Get-CimInstance Win32_Process | Where-Object {
  $_.Name -in @('language_server.exe', 'agy.exe') -and
  $_.CommandLine -match '--app_data_dir(?:=|\s+)antigravity(?:\s|$)'
})
$connections = foreach ($server in $servers) {
  $token = [regex]::Match($server.CommandLine, '--csrf_token(?:=|\s+)([a-zA-Z0-9-]+)').Groups[1].Value
  $ports = @(Get-NetTCPConnection -OwningProcess $server.ProcessId -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty LocalPort -Unique)
  if ($token -and $ports.Count -gt 0) {
    [pscustomobject]@{ ports = $ports; csrfToken = $token }
  }
}
if ($connections) { ConvertTo-Json -InputObject @($connections) -Compress -Depth 3 } else { '[]' }
`;

type ClaudeUsageWindow = {
  utilization?: number;
  resets_at?: string;
};

type ClaudeUsageResponse = {
  five_hour?: ClaudeUsageWindow;
  seven_day?: ClaudeUsageWindow;
  seven_day_sonnet?: ClaudeUsageWindow;
  seven_day_opus?: ClaudeUsageWindow;
};

type AntigravityConnection = {
  ports: number[] | number;
  csrfToken: string;
};

type AntigravityUserResponse = {
  userStatus?: {
    email?: string;
    name?: string;
    planStatus?: { planInfo?: { planName?: string } };
  };
};

type LocalGeminiQuota = {
  windows: QuotaWindow[];
  identity?: AccountIdentity;
  source: string;
};

type UsageWindow = {
  usedPercent?: number | null;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
};

type RateLimit = {
  limitId?: string | null;
  primary?: UsageWindow | null;
  secondary?: UsageWindow | null;
  planType?: string | null;
};

type RateLimitResponse = {
  rateLimits?: RateLimit | null;
  rateLimitsByLimitId?: Record<string, RateLimit | null> | null;
  rateLimitResetCredits?: { availableCount: number } | null;
};

type ResetCreditConsumeResponse = {
  outcome: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";
};

type JsonRpcMessage = {
  id?: number;
  result?: unknown;
  error?: { message?: string };
};

type RenderedWindow = {
  label: string;
  remainingPercent: number;
  resetsAt?: number;
  duration: number;
};

export function activate(context: vscode.ExtensionContext): void {
  let dashboard: Dashboard | undefined;
  const accounts = new AccountDirectory(context, () => dashboard?.publish());
  let dashboardRefreshing = false;
  let codexErrorMessage: string | undefined;
  const item = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  );
  const resetItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    101,
  );
  const claudeItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    99,
  );
  const geminiItems: Array<{
    item: vscode.StatusBarItem;
    key: GeminiIndicator;
  }> = [
    {
      item: vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Right,
        98,
      ),
      key: "gemini",
    },
    {
      item: vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Right,
        97,
      ),
      key: "argon",
    },
    {
      item: vscode.window.createStatusBarItem(
        vscode.StatusBarAlignment.Right,
        96,
      ),
      key: "gptClaude",
    },
  ];
  item.command = "codexUsage.openMenu";
  item.text = `$(sync~spin) ${PROVIDER_ICONS.codex} Codex limits`;
  item.tooltip = "Loading Codex usage limits";
  if (isIndicatorVisible("codex")) item.show();
  resetItem.command = "codexUsage.consumeResetCredit";
  resetItem.color = STATUS_COLORS.yellow;
  claudeItem.command = "codexUsage.openMenu";
  claudeItem.text = `${PROVIDER_ICONS.claude} Claude limits loading`;
  claudeItem.tooltip = "Loading Claude subscription limits";
  if (isIndicatorVisible("claude")) claudeItem.show();
  for (const { item: geminiItem, key } of geminiItems) {
    geminiItem.command = "codexUsage.openMenu";
    geminiItem.text = `${PROVIDER_ICONS.gemini} ${GEMINI_INDICATOR_LABELS[key]} quota data pending`;
    geminiItem.tooltip = "Reading Antigravity quotas";
    if (isIndicatorVisible(key)) geminiItem.show();
  }

  let windows: RenderedWindow[] = [];
  let planType: string | null | undefined;
  let lastUpdatedAt: Date | undefined;
  let liveResetCredits: ResetCreditSnapshot | undefined;
  let claudeWindows: RenderedWindow[] = [];
  let claudeLastUpdatedAt: Date | undefined;
  let claudeErrorMessage: string | undefined;
  let localGeminiQuota: (LocalGeminiQuota & { updatedAt: string }) | undefined;
  let antigravityErrorMessage: string | undefined;
  let refreshInProgress: Promise<void> | undefined;
  let claudeRefreshInProgress = false;
  let resetInProgress = false;
  let codexSwitchInProgress = false;

  const getActiveCodexAccount = (): KnownAccount | undefined =>
    accounts.list("codex").find((account) => account.active);

  const toRenderedCodexWindows = (account?: KnownAccount): RenderedWindow[] =>
    (account?.windows ?? []).map((w) => ({
      label: w.label === "5h" ? "5-hour" : w.label === "7d" ? "Week" : w.label,
      remainingPercent: w.remainingPercent,
      resetsAt: w.resetsAt ? Math.floor(w.resetsAt / 1000) : undefined,
      duration:
        w.label === "5h" || /5\s?[- ]?hour/i.test(w.label)
          ? 300
          : w.label === "7d" || /week/i.test(w.label)
            ? 10080
            : 0,
    }));

  const applyCodexWindowsFromAccount = (account?: KnownAccount): boolean => {
    const mapped = toRenderedCodexWindows(account);
    if (mapped.length === 0) return false;
    windows = mapped;
    planType = account?.plan;
    codexErrorMessage = undefined;
    lastUpdatedAt = new Date();
    return true;
  };

  const getActiveResetCredits = (): ResetCreditSnapshot | undefined =>
    resetCreditsForAccount(getActiveCodexAccount(), liveResetCredits);

  const updateResetStatus = (): void => {
    const credits = getActiveResetCredits();
    if (
      !isIndicatorVisible("codex") ||
      !getDisplaySettings().showResetCredits ||
      !credits ||
      credits.count === 0
    ) {
      resetItem.hide();
      return;
    }

    resetItem.text = `Reset ${credits.count}`;
    const countLabel = credits.stale ? "Last known reset credits" : "Reset credits available";
    resetItem.tooltip = `${countLabel}: ${credits.count}. Clicking checks limit eligibility and asks for confirmation before use.`;
    resetItem.show();
  };

  const readCodexQuota = async (): Promise<RateLimitResponse | undefined> => {
    const accountId = getActiveCodexAccount()?.id;
    const isCurrent = (): boolean =>
      !codexSwitchInProgress && getActiveCodexAccount()?.id === accountId;
    let response: RateLimitResponse | undefined;
    try {
      response = await readRateLimits();
      return isCurrent() ? response : undefined;
    } catch (error) {
      if (isCurrent()) throw error;
      return undefined;
    } finally {
      if (isCurrent()) {
        const count = parseResetCreditCount(response?.rateLimitResetCredits);
        if (count !== undefined) {
          liveResetCredits = { accountId, count, checkedAt: Date.now() };
        } else if (liveResetCredits && liveResetCredits.accountId === accountId) {
          liveResetCredits = { ...liveResetCredits, stale: true };
        }
        updateResetStatus();
      }
    }
  };

  const updateStatus = (): void => {
    if (!isIndicatorVisible("codex")) {
      item.hide();
      return;
    }
    if (windows.length === 0) {
      item.text = `${PROVIDER_ICONS.codex} ${codexErrorMessage ? "Codex unavailable" : "Waiting for Codex limit"}`;
      item.tooltip =
        codexErrorMessage ?? "Waiting for a Codex usage window.";
      item.color = undefined;
      item.show();
      return;
    }

    const primary = selectStatusWindow(windows);
    const remainingTime = formatRemainingTime(primary.resetsAt);
    const credits = getActiveResetCredits();
    item.text = statusText(
      PROVIDER_ICONS.codex,
      "Codex",
      primary.remainingPercent,
      remainingTime,
      getDisplaySettings(),
    );
    item.backgroundColor = undefined;
    item.color = getStatusBarColor(primary.remainingPercent);
    item.tooltip = [
      "Codex usage limits",
      ...windows.map(formatWindow),
      planType ? `Plan: ${planType}` : undefined,
      credits
        ? `Reset credits: ${credits.count}${credits.stale ? " (last known)" : ""}`
        : undefined,
      lastUpdatedAt
        ? `Last updated: ${lastUpdatedAt.toLocaleTimeString("en-US")}`
        : undefined,
      "Click to refresh or change the interval",
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n");
    item.show();
  };

  const updateClaudeStatus = (): void => {
    if (!isIndicatorVisible("claude")) {
      claudeItem.hide();
      return;
    }
    if (claudeWindows.length === 0) {
      claudeItem.text = `$(warning) ${PROVIDER_ICONS.claude} Claude limit unavailable`;
      claudeItem.color = undefined;
      claudeItem.tooltip =
        claudeErrorMessage ?? "Claude usage information is unavailable.";
      claudeItem.show();
      return;
    }

    const primary = selectStatusWindow(claudeWindows);
    claudeItem.text = statusText(
      PROVIDER_ICONS.claude,
      "Claude",
      primary.remainingPercent,
      formatRemainingTime(primary.resetsAt),
      getDisplaySettings(),
    );
    claudeItem.color = getStatusBarColor(primary.remainingPercent);
    claudeItem.backgroundColor = undefined;
    claudeItem.tooltip = [
      "Claude subscription usage limits",
      ...claudeWindows.map(formatWindow),
      claudeLastUpdatedAt
        ? `Last updated: ${claudeLastUpdatedAt.toLocaleTimeString("en-US")}`
        : undefined,
      "Click to refresh or choose visible limits",
    ]
      .filter((line): line is string => line !== undefined)
      .join("\n");
    claudeItem.show();
  };

  const getGeminiQuota = (
    activeAccount?: KnownAccount,
  ): Omit<ProviderQuota, "id" | "name"> => {
    if (localGeminiQuota && !accounts.isManuallySwitched("gemini")) {
      const { windows, identity, source, updatedAt } = localGeminiQuota;
      const email = identity?.email?.toLowerCase();
      const account = email && activeAccount?.email?.toLowerCase() === email
        ? activeAccount
        : undefined;
      return {
        windows: windows.map((window) => ({
          ...window,
          resetLabel: formatCountdownFromEpochMs(window.resetsAt),
        })),
        source,
        updatedAt,
        account,
        localSession: !account,
        error: undefined,
      };
    }

    return {
      windows: geminiSubscriptionWindows(activeAccount?.windows),
      source: "Google • CloudCode OAuth",
      account: activeAccount,
      updatedAt: activeAccount?.updatedAt,
      localSession: false,
      error: activeAccount?.error ?? antigravityErrorMessage,
    };
  };

  const updateAntigravityStatus = (): void => {
    const activeAccount = accounts.list("gemini").find((account) => account.active);
    const quota = getGeminiQuota(activeAccount);
    const selected = selectGeminiStatusWindows(quota.windows);
    const settings = getDisplaySettings();
    const updatedAt = quota.updatedAt && /^\d{4}-\d{2}-\d{2}T/.test(quota.updatedAt)
      ? new Date(quota.updatedAt).toLocaleTimeString("en-US")
      : quota.updatedAt;
    let showedError = false;
    for (const { item: statusItem, key } of geminiItems) {
      if (!isIndicatorVisible(key)) {
        statusItem.hide();
        continue;
      }

      const primary = selected[key];
      if (!primary) {
        if (quota.error && quota.windows.length === 0 && !showedError) {
          statusItem.text = `$(warning) ${PROVIDER_ICONS.gemini} Antigravity quota unavailable`;
          statusItem.color = undefined;
          statusItem.backgroundColor = undefined;
          statusItem.tooltip = quota.error;
          statusItem.show();
          showedError = true;
        } else if (key === "gemini" && quota.windows.length > 0) {
          const icon = PROVIDER_ICONS.gemini;
          statusItem.text = settings.statusBarStyle === "icon"
            ? icon
            : `${settings.showIcons ? `${icon} ` : ""}Gemini —`;
          statusItem.color = undefined;
          statusItem.backgroundColor = undefined;
          statusItem.tooltip = `Gemini model quota unavailable from ${quota.source}.`;
          statusItem.show();
        } else {
          statusItem.hide();
        }
        continue;
      }

      const label = GEMINI_INDICATOR_LABELS[key];
      const displaySettings = settings.statusBarStyle === "compact" && key !== "gemini"
        ? { ...settings, statusBarStyle: "full" as const }
        : settings;
      statusItem.text = statusText(
        PROVIDER_ICONS.gemini,
        label,
        primary.remainingPercent,
        primary.resetLabel,
        displaySettings,
      );
      statusItem.color = getStatusBarColor(primary.remainingPercent);
      statusItem.backgroundColor = undefined;
      statusItem.tooltip = [
        `${label} limits · ${quota.source}`,
        ...quota.windows
          .filter((window) => getGeminiIndicator(window) === key)
          .map((window) => `${window.label}: ${window.remainingPercent}% remaining · Reset: ${window.resetLabel}`),
        updatedAt ? `Last updated: ${updatedAt}` : undefined,
        quota.error,
      ]
        .filter((line): line is string => line !== undefined)
        .join("\n");
      statusItem.show();
    }
  };

  const refreshCodex = async (showErrors: boolean): Promise<void> => {
    try {
      const result = await readCodexQuota();
      if (!result) return;
      codexErrorMessage = undefined;
      const rateLimit = selectCodexLimit(result);
      windows = renderWindows(rateLimit);
      planType = rateLimit.planType;
      lastUpdatedAt = new Date();
      if (windows.length === 0) {
        if (!isIndicatorVisible("codex")) {
          item.hide();
          return;
        }
        item.text = `$(warning) ${PROVIDER_ICONS.codex} No Codex limits`;
        item.backgroundColor = undefined;
        item.color = undefined;
        item.tooltip =
          "No displayable usage windows were found for this account.";
        return;
      }
      updateStatus();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      codexErrorMessage = message;
      if (applyCodexWindowsFromAccount(getActiveCodexAccount())) {
        updateStatus();
        return;
      }
      windows = [];
      if (!isIndicatorVisible("codex")) {
        item.hide();
        return;
      }
      item.text = `$(warning) ${PROVIDER_ICONS.codex} Codex limits unavailable`;
      item.backgroundColor = undefined;
      item.color = undefined;
      item.tooltip = message;
      if (showErrors) {
        void vscode.window.showErrorMessage(
          `Could not retrieve Codex limits: ${message}`,
        );
      }
    }
  };

  const refresh = (showErrors: boolean): Promise<void> => {
    refreshInProgress ??= refreshCodex(showErrors).finally(() => {
      refreshInProgress = undefined;
    });
    return refreshInProgress;
  };

  const refreshClaude = async (showErrors: boolean): Promise<void> => {
    if (claudeRefreshInProgress) return;
    claudeRefreshInProgress = true;
    try {
      const response = await readClaudeUsage();
      claudeWindows = renderClaudeWindows(response);
      claudeLastUpdatedAt = new Date();
      claudeErrorMessage =
        claudeWindows.length > 0
          ? undefined
          : "No Claude subscription usage windows were found in the response.";
      updateClaudeStatus();
    } catch (error) {
      claudeErrorMessage =
        error instanceof Error ? error.message : String(error);
      claudeWindows = [];
      updateClaudeStatus();
      if (showErrors) {
        void vscode.window.showErrorMessage(
          `Could not retrieve Claude limits: ${claudeErrorMessage}`,
        );
      }
    } finally {
      claudeRefreshInProgress = false;
    }
  };

  const refreshAll = async (showErrors: boolean): Promise<void> => {
    if (dashboardRefreshing) return;
    dashboardRefreshing = true;
    dashboard?.publish();
    try {
      const localQuotaRequest: Promise<{ quota?: LocalGeminiQuota; error?: string }> =
        accounts.isManuallySwitched("gemini")
          ? Promise.resolve({})
          : readLocalGeminiQuota().then(
              (quota) => ({ quota }),
              (error: Error) => ({ error: error.message }),
            );
      await accounts.ensureInitialized();
      await accounts.discoverLocalAccounts();

      const { quota, error } = await localQuotaRequest;
      antigravityErrorMessage = error;
      localGeminiQuota = quota && { ...quota, updatedAt: new Date().toISOString() };
      const identity = quota?.identity;
      let syncedAccountId: string | undefined;
      if (quota && identity?.email && !accounts.isManuallySwitched("gemini")) {
        await accounts.record([identity]);
        await accounts.syncActiveAccountWindows("gemini", quota.windows, identity);
        const email = identity.email.toLowerCase();
        syncedAccountId = accounts.list("gemini").find(
          (account) => account.email?.toLowerCase() === email && account.active,
        )?.id;
      }
      if (quota) updateAntigravityStatus();
      await accounts.refreshAllAccountQuotas(syncedAccountId);
      if (!quota) updateAntigravityStatus();

      if (
        showErrors &&
        error &&
        !quota &&
        !accounts.list("gemini").some((account) => account.active && account.windows?.length)
      ) {
        void vscode.window.showErrorMessage(`Could not retrieve Gemini limits: ${error}`);
      }

      const [codexAccount, claudeAccount] = await Promise.all([
        appServerRequest<{
          account?: { type: string; email?: string; planType?: string };
        }>("account/read", { refreshToken: false })
          .then(({ account }): AccountIdentity => ({
            provider: "codex",
            connected: !!account,
            email: account?.email,
            plan: account?.planType,
            detail:
              account?.type === "apiKey" ? "API key session" : undefined,
          }))
          .catch((): AccountIdentity => {
            const activeCodex = accounts
              .list()
              .find((a) => a.provider === "codex" && a.active);
            return activeCodex
              ? {
                  provider: "codex",
                  connected: true,
                  email: activeCodex.email,
                  name: activeCodex.name,
                  plan: activeCodex.plan,
                }
              : {
                  provider: "codex",
                  connected: false,
                  detail: "Could not read the Codex session.",
                };
          }),
        readClaudeAccount(),
      ]);
      await accounts.record([codexAccount, claudeAccount]);
      await Promise.all([
        resetInProgress || codexSwitchInProgress ? undefined : refresh(showErrors),
        refreshClaude(showErrors),
      ]);
    } finally {
      dashboardRefreshing = false;
      dashboard?.publish();
    }
  };

  const useResetCredit = async (): Promise<void> => {
    if (resetInProgress) return;
    if (refreshInProgress || codexSwitchInProgress) {
      void vscode.window.showInformationMessage(
        "Limits are updating; try again shortly.",
      );
      return;
    }

    resetInProgress = true;
    const accountId = getActiveCodexAccount()?.id;
    try {
      const latestResult = await readCodexQuota();
      if (!latestResult) return;
      const latestLimit = selectCodexLimit(latestResult);
      windows = renderWindows(latestLimit);
      planType = latestLimit.planType;
      const availableResetCount = parseResetCreditCount(latestResult.rateLimitResetCredits);
      lastUpdatedAt = new Date();
      updateResetStatus();
      updateStatus();

      if (availableResetCount === undefined) {
        throw new Error(
          "Could not read the number of reset credits. No credits were used.",
        );
      }
      if (availableResetCount === 0) {
        void vscode.window.showInformationMessage(
          "No reset credits are available.",
        );
        return;
      }
      const confirmed = await vscode.window.showWarningMessage(
        `${availableResetCount} reset credit(s) available. Use one? If an eligible limit is found, it will be reset and one credit will be used.`,
        { modal: true },
        "Use one reset credit",
      );
      if (confirmed !== "Use one reset credit") return;
      if (getActiveCodexAccount()?.id !== accountId) {
        throw new Error("The active Codex account changed. Check its reset credits and try again.");
      }

      const idempotencyKey =
        context.globalState.get<string>(RESET_ATTEMPT_STORAGE_KEY) ??
        randomUUID();
      await context.globalState.update(
        RESET_ATTEMPT_STORAGE_KEY,
        idempotencyKey,
      );
      const result = await consumeResetCredit(idempotencyKey);
      await context.globalState.update(RESET_ATTEMPT_STORAGE_KEY, undefined);
      if (
        liveResetCredits &&
        liveResetCredits.accountId === accountId &&
        (result.outcome === "reset" || result.outcome === "noCredit")
      ) {
        liveResetCredits = {
          ...liveResetCredits,
          count: result.outcome === "noCredit" ? 0 : availableResetCount - 1,
          checkedAt: Date.now(),
        };
      }
      if (result.outcome === "reset") {
        void vscode.window.showInformationMessage(
          "One reset credit was used.",
        );
        await refresh(false);
      } else if (result.outcome === "nothingToReset") {
        void vscode.window.showInformationMessage(
          "No Codex limit can be reset right now.",
        );
        await refresh(false);
      } else if (result.outcome === "noCredit") {
        void vscode.window.showInformationMessage(
          "No reset credits remain; limits have been refreshed.",
        );
        await refresh(false);
      } else {
        void vscode.window.showInformationMessage(
          "This reset request was already processed; limits have been refreshed.",
        );
        await refresh(false);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      void vscode.window.showErrorMessage(
        `Could not use a reset credit: ${message}`,
      );
      await refresh(false);
    } finally {
      resetInProgress = false;
      updateResetStatus();
      dashboard?.publish();
    }
  };

  const getDashboardState = (): DashboardState => {
    const allAccounts = accounts.list();
    const activeCodexAcc = allAccounts.find(
      (a) => a.provider === "codex" && a.active,
    );
    const activeGeminiAcc = allAccounts.find(
      (a) => a.provider === "gemini" && a.active,
    );
    const activeClaudeAcc = allAccounts.find(
      (a) => a.provider === "claude" && a.active,
    );

    const quotaWindows = (entries: RenderedWindow[]): QuotaWindow[] =>
      entries.map((entry) => ({
        label: entry.label,
        remainingPercent: entry.remainingPercent,
        resetsAt: entry.resetsAt,
        resetLabel: formatRemainingTime(entry.resetsAt),
      }));

    const codexWins = accounts.isManuallySwitched("codex")
      ? (activeCodexAcc?.windows ?? [])
      : windows.length > 0
        ? quotaWindows(windows)
        : (activeCodexAcc?.windows ?? []);
    const geminiQuota = getGeminiQuota(activeGeminiAcc);
    const claudeWins = accounts.isManuallySwitched("claude")
      ? (activeClaudeAcc?.windows ?? [])
      : claudeWindows.length > 0
        ? quotaWindows(claudeWindows)
        : (activeClaudeAcc?.windows ?? []);

    const mappedAccounts = allAccounts.map((acc) => {
      if (acc.provider === "gemini") {
        const windows = geminiSubscriptionWindows(acc.windows);
        return { ...acc, windows, geminiLimit: selectGeminiStatusWindows(windows).gemini };
      }
      if (acc.provider === "codex") {
        const credits = resetCreditsForAccount(acc, liveResetCredits);
        return {
          ...acc,
          resetCredits: credits?.count,
          resetCreditsStale: credits?.stale,
        };
      }
      return acc;
    });

    const activeCredits = resetCreditsForAccount(activeCodexAcc, liveResetCredits);
    return {
      providers: [
        {
          id: "codex",
          name: "Codex",
          source: "OpenAI • Codex OAuth",
          windows: codexWins,
          account: activeCodexAcc ?? accounts.get("codex"),
          updatedAt: lastUpdatedAt?.toISOString(),
          error: codexWins.length > 0 ? undefined : codexErrorMessage,
        },
        {
          id: "gemini",
          name: "Gemini & Antigravity",
          ...geminiQuota,
          indicatorWindows: selectGeminiStatusWindows(geminiQuota.windows),
        },
        {
          id: "claude",
          name: "Claude",
          source: "Anthropic • Claude OAuth",
          windows: claudeWins,
          account: activeClaudeAcc ?? accounts.get("claude"),
          updatedAt: claudeLastUpdatedAt?.toISOString(),
          error: claudeWins.length > 0 ? undefined : claudeErrorMessage,
        },
      ],
      accounts: mappedAccounts,
      settings: getDisplaySettings(),
      resetCredits: activeCredits?.count,
      resetCreditsStale: activeCredits?.stale,
      refreshing: dashboardRefreshing,
      oauthSession: accounts.getOAuthSessionView(),
    };
  };

  dashboard = new Dashboard(context, getDashboardState, {
    refresh: () => refreshAll(false),
    save: async (settings) => {
      for (const [key, value] of Object.entries(settings)) {
        const section =
          key === "refreshIntervalSeconds" ? "codexUsage" : "aiQuotaStatus";
        await vscode.workspace
          .getConfiguration(section)
          .update(key, value, vscode.ConfigurationTarget.Global);
      }
    },
    prepareOAuth: async (provider) => {
      await accounts.prepareOAuthSession(provider);
      dashboard?.publish();
    },
    openExternalUrl: async (url) => {
      await vscode.env.openExternal(vscode.Uri.parse(url));
    },
    copyText: async (text) => {
      await vscode.env.clipboard.writeText(text);
    },
    completeOAuth: async (sessionId, callbackInput) => {
      const added = await accounts.completeOAuthManual(
        sessionId,
        callbackInput,
      );
      await refreshAll(false);
      return added.email ?? added.provider;
    },
    cancelOAuth: async () => {
      accounts.cancelOAuthSession();
      dashboard?.publish();
    },
    importAccountJson: async (provider, rawJson) => {
      const added = await accounts.importAccountFromJson(provider, rawJson);
      await refreshAll(false);
      return added.email ?? added.provider;
    },
    switchAccount: async (provider, id) => {
      const isCodex = provider === "codex";
      if (isCodex && resetInProgress) {
        throw new Error("Finish the open reset credit request before switching Codex accounts.");
      }
      if (isCodex) codexSwitchInProgress = true;
      try {
        await accounts.switchTo(id, provider);
        if (isCodex) {
          liveResetCredits = undefined;
          updateResetStatus();
        }
        await accounts.refreshAccountQuota(id);
      } finally {
        if (isCodex) codexSwitchInProgress = false;
      }
      if (isCodex) {
        const switchedAccount = accounts
          .list("codex")
          .find((account) => account.id === id);
        if (!applyCodexWindowsFromAccount(switchedAccount)) {
          windows = [];
          planType = switchedAccount?.plan;
          codexErrorMessage = switchedAccount?.error;
        }
        updateStatus();
        await refreshInProgress;
        await refresh(false);
      }
      if (provider === "gemini") updateAntigravityStatus();
      dashboard?.publish();
      const target = accounts.list().find((a) => a.id === id);
      void vscode.window
        .showInformationMessage(
          `${provider.toUpperCase()} account changed. Reload the window to apply it to the running app?`,
          "Reload Window",
        )
        .then((reload) => {
          if (reload === "Reload Window") {
            return vscode.commands.executeCommand(
              "workbench.action.reloadWindow",
            );
          }
          return undefined;
        });
      return target?.email ?? provider;
    },
    refreshAccount: async (id) => {
      await accounts.refreshAccountQuota(id);
      if (!resetInProgress && getActiveCodexAccount()?.id === id) {
        await refresh(false);
      }
      updateAntigravityStatus();
      dashboard?.publish();
    },
    forget: async (id) => {
      await accounts.forget(id);
      updateResetStatus();
      updateAntigravityStatus();
      dashboard?.publish();
    },
    reset: useResetCredit,
  });

  const countdownTimer = setInterval(() => {
    updateStatus();
    updateResetStatus();
    updateClaudeStatus();
    updateAntigravityStatus();
    dashboard?.publish();
  }, COUNTDOWN_REFRESH_INTERVAL_MS);
  context.subscriptions.push(
    item,
    resetItem,
    claudeItem,
    ...geminiItems.map(({ item: statusItem }) => statusItem),
    vscode.commands.registerCommand("codexUsage.refresh", () =>
      refreshAll(true),
    ),
    vscode.commands.registerCommand("codexUsage.openMenu", () =>
      dashboard?.open(),
    ),
    vscode.commands.registerCommand(
      "codexUsage.consumeResetCredit",
      useResetCredit,
    ),
    dashboard,
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (
        event.affectsConfiguration("aiQuotaStatus") ||
        event.affectsConfiguration("codexUsage.refreshIntervalSeconds")
      ) {
        updateStatus();
        updateResetStatus();
        updateClaudeStatus();
        updateAntigravityStatus();
        dashboard?.publish();
      }
    }),
    {
      dispose: () => {
        clearInterval(countdownTimer);
        accounts.cancelOAuthSession();
      },
    },
  );
  scheduleRefresh(context, refreshAll);
  void refreshAll(false);
}

function isProviderVisible(providerId: string): boolean {
  const visibleProviders = vscode.workspace
    .getConfiguration("aiQuotaStatus")
    .get<string[]>(VISIBLE_PROVIDERS_SETTING, DEFAULT_VISIBLE_PROVIDERS);
  return visibleProviders.includes(providerId);
}

function getDisplaySettings(): DisplaySettings {
  const config = vscode.workspace.getConfiguration("aiQuotaStatus");
  return {
    visibleProviders: config.get<ProviderId[]>(
      VISIBLE_PROVIDERS_SETTING,
      DEFAULT_VISIBLE_PROVIDERS as ProviderId[],
    ),
    visibleIndicators: config.get<IndicatorId[]>("visibleIndicators", [
      ...INDICATORS,
    ]),
    statusBarStyle: config.get("statusBarStyle", "full"),
    showIcons: config.get("showIcons", true),
    showResetTime: config.get("showResetTime", true),
    showResetCredits: config.get("showResetCredits", true),
    colorize: config.get("colorize", true),
    panelTheme: config.get("panelTheme", "auto"),
    refreshIntervalSeconds: vscode.workspace
      .getConfiguration("codexUsage")
      .get("refreshIntervalSeconds", 300),
  };
}

function isIndicatorVisible(id: IndicatorId): boolean {
  const provider = id === "gptClaude" || id === "argon" ? "gemini" : id;
  return (
    isProviderVisible(provider) &&
    getDisplaySettings().visibleIndicators.includes(id)
  );
}

export function deactivate(): void {}

function scheduleRefresh(
  context: vscode.ExtensionContext,
  refresh: (showErrors: boolean) => Promise<void>,
): void {
  let timer: NodeJS.Timeout;
  const resetTimer = (): void => {
    clearInterval(timer);
    const intervalSeconds = vscode.workspace
      .getConfiguration("codexUsage")
      .get<number>("refreshIntervalSeconds", 300);
    timer = setInterval(() => void refresh(false), intervalSeconds * 1000);
  };
  resetTimer();

  context.subscriptions.push(
    { dispose: () => clearInterval(timer) },
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("codexUsage.refreshIntervalSeconds")) {
        resetTimer();
      }
    }),
  );
}

function selectCodexLimit(response: RateLimitResponse): RateLimit {
  const exactMatch = response.rateLimitsByLimitId?.codex;
  if (exactMatch) return exactMatch;

  if (response.rateLimits?.limitId === "codex") return response.rateLimits;
  throw new Error("No limit information was found for the Codex account.");
}

function renderWindows(rateLimit: RateLimit): RenderedWindow[] {
  const list = [rateLimit.primary, rateLimit.secondary]
    .filter(
      (window): window is UsageWindow =>
        window !== null && window !== undefined,
    )
    .filter(
      (window) =>
        typeof window.usedPercent === "number" &&
        Number.isFinite(window.usedPercent),
    )
    .map((window) => {
      const duration = window.windowDurationMins ?? 0;
      return {
        label: formatWindowLabel(duration),
        remainingPercent: Math.max(
          0,
          Math.min(100, Math.round(100 - (window.usedPercent ?? 0))),
        ),
        resetsAt: window.resetsAt ?? undefined,
        duration,
      };
    })
    .sort((left, right) => left.duration - right.duration);

  const weekly = list.find((w) => w.duration >= 10080);
  if (weekly && weekly.remainingPercent === 0) {
    for (const w of list) {
      if (w.duration <= 300) {
        w.remainingPercent = 0;
      }
    }
  }

  return list;
}

function selectStatusWindow(windows: RenderedWindow[]): RenderedWindow {
  const fiveHour = windows.find((w) => w.duration > 0 && w.duration <= 300);
  const weekly = windows.find((w) => w.duration >= 10080);

  if (weekly && weekly.remainingPercent === 0) {
    return weekly;
  }

  return fiveHour ?? weekly ?? windows[0];
}

function renderClaudeWindows(response: ClaudeUsageResponse): RenderedWindow[] {
  const usageWindows: Array<{
    key: keyof ClaudeUsageResponse;
    label: string;
    duration: number;
  }> = [
    { key: "five_hour", label: "5-hour", duration: 300 },
    { key: "seven_day", label: "Week", duration: 10080 },
    { key: "seven_day_sonnet", label: "Sonnet weekly", duration: 10080 },
    { key: "seven_day_opus", label: "Opus weekly", duration: 10080 },
  ];

  const list = usageWindows.flatMap(({ key, label, duration }) => {
    const usageWindow = response[key];
    const utilization = usageWindow?.utilization;
    if (typeof utilization !== "number" || !Number.isFinite(utilization))
      return [];

    const usedPercent = Math.max(0, Math.min(100, utilization));
    const resetTime = usageWindow?.resets_at
      ? Date.parse(usageWindow.resets_at)
      : Number.NaN;
    return [
      {
        label,
        remainingPercent: Math.max(
          0,
          Math.min(100, Math.round(100 - usedPercent)),
        ),
        resetsAt: Number.isFinite(resetTime)
          ? Math.floor(resetTime / 1000)
          : undefined,
        duration,
      },
    ];
  });

  const weeklyZero = list.some(
    (w) => w.duration >= 10080 && w.remainingPercent === 0,
  );
  if (weeklyZero) {
    for (const w of list) {
      if (w.duration <= 300) {
        w.remainingPercent = 0;
      }
    }
  }

  return list;
}

function formatWindowLabel(durationMins: number): string {
  if (durationMins <= 0) return "Limit";
  if (durationMins <= 300) return "5-hour";
  if (durationMins >= 10080) return "Week";
  if (durationMins >= 1440) return "Day";
  return `${Math.round(durationMins / 60)} hours`;
}

function formatWindow(window: RenderedWindow): string {
  const resetText = window.resetsAt
    ? ` · ${formatRemainingTime(window.resetsAt)} remaining · resets ${new Date(window.resetsAt * 1000).toLocaleString("en-US")}`
    : "";
  return `${window.label}: ${window.remainingPercent}% remaining${resetText}`;
}

function formatRemainingTime(resetsAt?: number): string {
  if (!resetsAt) return "No reset time";

  const minutesRemaining = Math.max(
    0,
    Math.ceil((resetsAt * 1000 - Date.now()) / 60_000),
  );
  const days = Math.floor(minutesRemaining / 1440);
  const hours = Math.floor((minutesRemaining % 1440) / 60);
  const minutes = minutesRemaining % 60;

  if (minutesRemaining > 1440) return `${days}d`;
  if (minutesRemaining > 600) return `${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

const STATUS_COLORS = {
  yellow: "#A58B36",
  orange: "#B66D35",
  red: "#B6535B",
} as const;

function getStatusBarColor(remainingPercent: number): string | undefined {
  if (!getDisplaySettings().colorize) return undefined;
  if (remainingPercent < RED_REMAINING_PERCENT) {
    return STATUS_COLORS.red;
  }
  if (remainingPercent < ORANGE_REMAINING_PERCENT) {
    return STATUS_COLORS.orange;
  }
  if (remainingPercent < YELLOW_REMAINING_PERCENT) {
    return STATUS_COLORS.yellow;
  }
  return undefined;
}

function readRateLimits(): Promise<RateLimitResponse> {
  return appServerRequest<RateLimitResponse>("account/rateLimits/read", {});
}

function readClaudeUsage(): Promise<ClaudeUsageResponse> {
  const configDirectory =
    process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude");
  const credentialsPath = join(configDirectory, ".credentials.json");
  let accessToken: string | undefined;
  try {
    const credentials: unknown = JSON.parse(
      readFileSync(credentialsPath, "utf8"),
    );
    if (
      typeof credentials === "object" &&
      credentials !== null &&
      "claudeAiOauth" in credentials
    ) {
      const oauth = credentials.claudeAiOauth;
      if (
        typeof oauth === "object" &&
        oauth !== null &&
        "accessToken" in oauth &&
        typeof oauth.accessToken === "string"
      ) {
        accessToken = oauth.accessToken;
      }
    }
  } catch {
    throw new Error(
      "Claude subscription session not found. Sign in to Claude Code with your Claude account.",
    );
  }

  if (!accessToken) {
    throw new Error(
      "Claude subscription session not found. Sign in to Claude Code with a Claude Pro or Max account.",
    );
  }

  return new Promise((resolve, reject) => {
    const request = https.request(
      {
        hostname: "api.anthropic.com",
        path: CLAUDE_USAGE_API_PATH,
        method: "GET",
        timeout: CLAUDE_USAGE_TIMEOUT_MS,
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "anthropic-beta": "oauth-2025-04-20",
          Accept: "application/json",
        },
      },
      (response) => {
        let rawBody = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (rawBody += chunk));
        response.on("end", () => {
          if (response.statusCode !== 200) {
            const detail =
              response.statusCode === 401
                ? "Claude subscription session expired. Sign in to Claude Code again."
                : `Anthropic usage service returned HTTP ${response.statusCode}.`;
            reject(new Error(detail));
            return;
          }
          try {
            resolve(JSON.parse(rawBody) as ClaudeUsageResponse);
          } catch {
            reject(new Error("Could not read the Claude usage response."));
          }
        });
      },
    );
    request.on("error", reject);
    request.on("timeout", () => {
      request.destroy(
        new Error("Claude usage service timed out."),
      );
    });
    request.end();
  });
}

type AntigravityEndpoint = {
  port: number;
  csrfToken: string;
  protocol: "http" | "https";
};

let lastAntigravityEndpoint: AntigravityEndpoint | undefined;

async function readLocalGeminiQuota(): Promise<LocalGeminiQuota> {
  try {
    return {
      windows: await readAntigravityCliQuota(),
      source: "Antigravity CLI",
    };
  } catch {
    if (process.platform === "win32") {
      try {
        return await fetchLegacyAntigravityQuota();
      } catch {
        // The modern CLI and the legacy service can be installed independently.
      }
    }
    throw new Error("Antigravity quota unavailable. Check the local Antigravity sign-in.");
  }
}

async function fetchLegacyAntigravityQuota(): Promise<LocalGeminiQuota> {
  const previous = lastAntigravityEndpoint;
  if (previous) {
    try {
      return await readLegacyAntigravityQuota(previous);
    } catch {
      lastAntigravityEndpoint = undefined;
    }
  }

  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", POWERSHELL_CONNECTION_SCRIPT],
    {
      timeout: ANTIGRAVITY_API_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    },
  );
  const parsed = JSON.parse(stdout.trim()) as AntigravityConnection[] | AntigravityConnection;
  const connections = Array.isArray(parsed) ? parsed : [parsed];
  for (const connection of connections) {
    const ports = Array.isArray(connection.ports) ? connection.ports : [connection.ports];
    for (const port of ports) {
      for (const protocol of ["https", "http"] as const) {
        if (
          previous?.port === port &&
          previous.csrfToken === connection.csrfToken &&
          previous.protocol === protocol
        ) continue;
        const endpoint = { port, csrfToken: connection.csrfToken, protocol };
        try {
          const quota = await readLegacyAntigravityQuota(endpoint);
          lastAntigravityEndpoint = endpoint;
          return quota;
        } catch {
          // A language server may expose multiple ports for different services.
        }
      }
    }
  }
  throw new Error("Antigravity quota unavailable. Check the local Antigravity sign-in.");
}

async function readLegacyAntigravityQuota(endpoint: AntigravityEndpoint): Promise<LocalGeminiQuota> {
  const windows = parseGeminiQuotaSummary(await requestAntigravityQuota(endpoint, ANTIGRAVITY_USAGE_API_PATH));
  if (windows.length === 0) throw new Error("Antigravity reported no quotas.");

  const status = await requestAntigravityQuota<AntigravityUserResponse>(
    endpoint,
    "/exa.language_server_pb.LanguageServerService/GetUserStatus",
  ).catch(() => undefined);
  const user = status?.userStatus;
  const identity: AccountIdentity | undefined = typeof user?.email === "string" && user.email
    ? {
        provider: "gemini",
        connected: true,
        email: user.email,
        name: user.name,
        plan: user.planStatus?.planInfo?.planName,
      }
    : undefined;
  return { windows, identity, source: "Antigravity IDE" };
}

function requestAntigravityQuota<T = unknown>(
  { port, csrfToken, protocol }: AntigravityEndpoint,
  path: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      metadata: {
        ideName: "antigravity",
        extensionName: "antigravity",
        locale: "tr",
      },
      forceRefresh: true,
    });
    const transport = protocol === "https" ? https : http;
    const request = transport.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "POST",
        rejectUnauthorized: false,
        timeout: ANTIGRAVITY_API_TIMEOUT_MS,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "Connect-Protocol-Version": "1",
          "X-Codeium-Csrf-Token": csrfToken,
        },
      },
      (response) => {
        let rawBody = "";
        response.setEncoding("utf8");
        response.on("error", reject);
        response.on("data", (chunk: string) => (rawBody += chunk));
        response.on("end", () => {
          if (response.statusCode !== 200) {
            reject(
              new Error(
                `Local Antigravity service returned HTTP ${response.statusCode}.`,
              ),
            );
            return;
          }
          try {
            const parsed: unknown = JSON.parse(rawBody);
            if (typeof parsed !== "object" || parsed === null) {
              reject(
                new Error("Antigravity quota response has an unexpected format."),
              );
              return;
            }
            resolve(parsed as T);
          } catch {
            reject(new Error("Could not read the Antigravity quota response."));
          }
        });
      },
    );
    request.on("error", reject);
    request.on("timeout", () => {
      request.destroy(
        new Error("Antigravity quota service timed out."),
      );
    });
    request.end(body);
  });
}

function consumeResetCredit(
  idempotencyKey: string,
): Promise<ResetCreditConsumeResponse> {
  return appServerRequest<ResetCreditConsumeResponse>(
    "account/rateLimitResetCredit/consume",
    { idempotencyKey },
  );
}

function appServerRequest<T>(
  method: string,
  params: object,
  env?: NodeJS.ProcessEnv,
): Promise<T> {
  const executable = resolveCodexExecutable();
  return new Promise<T>((resolve, reject) => {
    const child = spawn(executable, ["app-server", "--listen", "stdio://"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: env ? { ...process.env, ...env } : process.env,
    });
    let stdoutBuffer = "";
    let stderrBuffer = "";
    let settled = false;

    const finish = (error?: Error, value?: T): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.kill();
      if (error) reject(error);
      else if (value) resolve(value);
      else reject(new Error("Codex app server did not respond."));
    };

    const send = (message: object): void => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    };

    const timeout = setTimeout(
      () => finish(new Error("Codex app server timed out.")),
      APP_SERVER_TIMEOUT_MS,
    );

    child.once("error", (error) => {
      finish(new Error(`Could not start Codex CLI: ${error.message}`));
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrBuffer = `${stderrBuffer}${chunk}`.slice(-2000);
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let newlineIndex = stdoutBuffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = stdoutBuffer.slice(0, newlineIndex).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        newlineIndex = stdoutBuffer.indexOf("\n");
        if (!line) continue;

        let message: JsonRpcMessage;
        try {
          message = JSON.parse(line) as JsonRpcMessage;
        } catch {
          finish(new Error("Codex app server returned an invalid response."));
          return;
        }

        if (message.id === 1) {
          if (message.error) {
            finish(
              new Error(
                message.error.message ?? "Could not start the Codex session.",
              ),
            );
            return;
          }
          send({ method: "initialized", params: {} });
          send({ id: 2, method, params });
        } else if (message.id === 2) {
          if (message.error) {
            finish(
              new Error(
                message.error.message ??
                  (stderrBuffer.trim() || "Limit request failed."),
              ),
            );
            return;
          }
          finish(undefined, message.result as T);
          return;
        }
      }
    });

    send({
      id: 1,
      method: "initialize",
      params: { clientInfo: CLIENT_INFO, capabilities: {} },
    });
  });
}

function resolveCodexExecutable(): string {
  const configuredPath = vscode.workspace
    .getConfiguration("codexUsage")
    .get<string>("codexExecutable", "codex")
    .trim();

  if (process.platform !== "win32") return configuredPath;

  if (isAbsolute(configuredPath)) {
    if (isFile(configuredPath)) return configuredPath;
    throw new Error(`Codex CLI executable not found: ${configuredPath}`);
  }

  const executableName =
    configuredPath.toLowerCase() === "codex"
      ? "codex.exe"
      : configuredPath.toLowerCase().endsWith(".exe")
        ? configuredPath
        : `${configuredPath}.exe`;

  const environmentPath = process.env.CODEX_CLI_PATH;
  if (environmentPath && isFile(environmentPath)) return environmentPath;

  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    const candidate = join(directory, executableName);
    if (isFile(candidate)) return candidate;
  }

  if (configuredPath.toLowerCase() === "codex") {
    const localAppData = process.env.LOCALAPPDATA;
    if (localAppData) {
      const installDirectory = join(localAppData, "OpenAI", "Codex", "bin");
      try {
        const installedExecutables = readdirSync(installDirectory, {
          withFileTypes: true,
        })
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(installDirectory, entry.name, "codex.exe"))
          .filter(isFile)
          .sort(
            (left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs,
          );
        if (installedExecutables.length > 0) return installedExecutables[0];
      } catch {
        // The Codex app may use another installation location.
      }
    }
  }

  throw new Error(
    "Codex CLI not found. Set the full path to codex.exe in the codexUsage.codexExecutable setting.",
  );
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
