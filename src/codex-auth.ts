import type {
  AccountIdentity,
  KnownAccount,
  ProviderId,
} from "./dashboard-model";
import { normalizeCodexTokenExpiry } from "./token-utils";

export interface CodexAuthTokenFields {
  accessToken: string;
  refreshToken?: string;
  idToken?: string;
  accountId?: string;
  expiresAt?: number;
  authMode?: string;
  oauthProvenance?: unknown;
  loginOwnerId?: string;
}

export interface ParsedCodexAuthFile {
  email?: string;
  name?: string;
  plan?: string;
  tokens: CodexAuthTokenFields;
}

function decodeJwtPayload(jwt?: string): Record<string, unknown> | undefined {
  if (!jwt || typeof jwt !== "string") return undefined;
  const parts = jwt.split(".");
  if (parts.length < 2) return undefined;
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return undefined;
  }
}

function readStringField(
  obj: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

/** Parses a Codex `auth.json` file into normalized token fields and claims. */
export function parseCodexAuthFile(
  raw: string,
): ParsedCodexAuthFile | undefined {
  let parsed: Record<string, unknown>;
  try {
    const json = JSON.parse(raw) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      return undefined;
    }
    parsed = json as Record<string, unknown>;
  } catch {
    return undefined;
  }

  const tokensObj =
    parsed.tokens && typeof parsed.tokens === "object" && !Array.isArray(parsed.tokens)
      ? (parsed.tokens as Record<string, unknown>)
      : parsed;

  const accessToken = readStringField(tokensObj, "access_token", "accessToken");
  if (!accessToken) return undefined;

  const refreshToken = readStringField(
    tokensObj,
    "refresh_token",
    "refreshToken",
  );
  const idToken =
    readStringField(tokensObj, "id_token", "idToken") ??
    readStringField(parsed, "id_token", "idToken");
  const rawAccountId =
    readStringField(tokensObj, "account_id", "accountId") ??
    readStringField(parsed, "account_id", "accountId");
  const authMode = readStringField(parsed, "auth_mode", "authMode");
  const oauthProvenance =
    tokensObj.oauth_provenance !== undefined
      ? tokensObj.oauth_provenance
      : parsed.oauth_provenance;
  const loginOwnerId =
    readStringField(tokensObj, "login_owner_id", "loginOwnerId") ??
    readStringField(parsed, "login_owner_id", "loginOwnerId");

  const idClaims = decodeJwtPayload(idToken);
  const accessClaims = decodeJwtPayload(accessToken);
  const readClaimObject = (
    claims: Record<string, unknown> | undefined,
    key: string,
  ): Record<string, unknown> | undefined =>
    claims && typeof claims[key] === "object" && claims[key] !== null
      ? (claims[key] as Record<string, unknown>)
      : undefined;

  const authClaim =
    readClaimObject(idClaims, "https://api.openai.com/auth") ??
    readClaimObject(accessClaims, "https://api.openai.com/auth");
  const profileClaim =
    readClaimObject(idClaims, "https://api.openai.com/profile") ??
    readClaimObject(accessClaims, "https://api.openai.com/profile");

  const email =
    readStringField(idClaims, "email") ??
    readStringField(accessClaims, "email") ??
    readStringField(profileClaim, "email");
  const name =
    readStringField(idClaims, "name") ?? readStringField(accessClaims, "name");
  const plan = readStringField(authClaim, "chatgpt_plan_type");
  const accountId =
    rawAccountId ?? readStringField(authClaim, "chatgpt_account_id");

  return {
    email,
    name,
    plan,
    tokens: {
      accessToken,
      refreshToken,
      idToken,
      accountId,
      expiresAt: normalizeCodexTokenExpiry(accessToken),
      authMode,
      oauthProvenance,
      loginOwnerId,
    },
  };
}

/** Builds a Codex CLI/Desktop-compatible `auth.json` payload. */
export function buildCodexAuthPayload(
  tokens: CodexAuthTokenFields,
  nowIso = new Date().toISOString(),
): Record<string, unknown> {
  return {
    auth_mode: tokens.authMode || "chatgpt",
    OPENAI_API_KEY: null,
    tokens: {
      id_token: tokens.idToken ?? "",
      access_token: tokens.accessToken,
      refresh_token: tokens.refreshToken ?? "",
      ...(tokens.oauthProvenance !== undefined
        ? { oauth_provenance: tokens.oauthProvenance }
        : {}),
      ...(tokens.loginOwnerId ? { login_owner_id: tokens.loginOwnerId } : {}),
      account_id: tokens.accountId ?? "",
    },
    last_refresh: nowIso,
  };
}

/** Selects whichever Codex token snapshot has the fresher expiration (or refresh token on tie). */
export function pickFresherCodexTokens<T extends CodexAuthTokenFields>(
  first: T,
  second: T,
): T {
  const firstExpiry = normalizeCodexTokenExpiry(
    first.accessToken,
    first.expiresAt,
  );
  const secondExpiry = normalizeCodexTokenExpiry(
    second.accessToken,
    second.expiresAt,
  );

  if (firstExpiry !== undefined && secondExpiry === undefined) {
    return first;
  }
  if (secondExpiry !== undefined && firstExpiry === undefined) {
    return second;
  }
  if (
    firstExpiry !== undefined &&
    secondExpiry !== undefined &&
    firstExpiry !== secondExpiry
  ) {
    return firstExpiry > secondExpiry ? first : second;
  }

  const firstHasRefresh = Boolean(first.refreshToken);
  const secondHasRefresh = Boolean(second.refreshToken);
  if (firstHasRefresh && !secondHasRefresh) {
    return first;
  }
  return second;
}

/** Returns true when a Codex access token can still be used directly if proactive refresh fails. */
export function shouldFallbackToCurrentAccessToken(
  tokens: Pick<CodexAuthTokenFields, "accessToken" | "expiresAt">,
  nowMs = Date.now(),
): boolean {
  if (!tokens.accessToken) return false;
  const expiry = normalizeCodexTokenExpiry(
    tokens.accessToken,
    tokens.expiresAt,
  );
  return expiry === undefined || expiry > nowMs;
}

/** Retries quota fetches with token refresh only on 401 responses for refresh-capable providers. */
export function shouldRetryQuotaWithRefresh(
  provider: ProviderId,
  error: unknown,
): boolean {
  if (provider !== "codex" && provider !== "gemini") {
    return false;
  }
  return error instanceof Error && /HTTP 401\b/.test(error.message);
}

/** Resolves whether an account row is active without allowing duplicate active flags. */
export function resolveAccountActiveFlag(
  account: Pick<KnownAccount, "email" | "active">,
  currentActive?: AccountIdentity,
): boolean {
  if (currentActive?.connected === true && currentActive.email) {
    return (
      currentActive.email.toLowerCase() === account.email?.toLowerCase()
    );
  }
  return account.active;
}
