export interface AuthConfig {
  /** Lifetime of newly issued opaque bearer sessions. */
  sessionTtlSeconds: number;
  /** Exact allowed Origin for first-party cookie-authenticated requests. */
  browserOrigin: string | null;
  /** Only this trusted proxy header may supply actual country. */
  trustedCountryHeader: string | null;
  /** Only this trusted proxy header may supply actual state/region. */
  trustedRegionHeader: string | null;
  /**
   * Development-only username-less session issuer. Opt-in only and always
   * disabled when NODE_ENV=production.
   */
  developmentIssuer: boolean;
  /** Minimum first-party password length. */
  passwordMinLength: number;
  /** Play-money cents granted automatically to each new account. */
  signupPlayGrantCents: number;
  /** Fixed play-money cents granted by a self-service faucet request. */
  faucetGrantCents: number;
  /** Maximum self-service faucet grants per user per UTC day, in cents. */
  faucetDailyLimitCents: number;
  /** Self-service faucet requests allowed per user and IP per minute. */
  faucetRateLimitPerMinute: number;
  /** Failed logins from one (account, IP) pair before a temporary lock. */
  loginMaxFailures: number;
  /** Lock duration after too many failed logins from one (account, IP) pair. */
  lockoutSeconds: number;
  /** Login attempts allowed per IP and per handle in one minute. */
  loginRateLimitPerMinute: number;
  /** Signup attempts allowed per IP in one hour. */
  signupRateLimitPerHour: number;
}

export interface ReadLimitConfig {
  /** Public reads allowed per IP in one fixed one-minute window. */
  readRateLimitPerMinute: number;
  /** Quote calls allowed per authenticated actor in one fixed one-minute window. */
  quoteRateLimitPerMinute: number;
  /** Admin reads allowed per authenticated actor in one fixed one-minute window. */
  adminReadRateLimitPerMinute: number;
}

export interface Config {
  ownerDatabaseUrl: string;
  appDatabaseUrl: string;
  host: string;
  port: number;
  auth: AuthConfig;
  limits: ReadLimitConfig;
}

export const LOCAL_OWNER_DATABASE_URL = "postgres://praxis:praxis@localhost:5435/praxis";
export const LOCAL_APP_DATABASE_URL = "postgres://praxis_app:praxis_app@localhost:5435/praxis";

function parseBoolean(value: string | undefined, field: string): boolean | null {
  if (value === undefined || value === "") {
    return null;
  }
  if (value === "true" || value === "1") {
    return true;
  }
  if (value === "false" || value === "0") {
    return false;
  }
  throw new Error(`${field} must be true/false or 1/0`);
}

function parseInteger(
  value: string | undefined,
  field: string,
  fallback: number,
  min: number,
  max: number
): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function parseHeader(value: string | undefined, field: string): string | null {
  if (value === undefined || value.trim() === "") {
    return null;
  }
  const header = value.trim().toLowerCase();
  if (!/^[a-z0-9-]+$/.test(header)) {
    throw new Error(`${field} must be a valid HTTP header name`);
  }
  return header;
}

function parseOrigin(value: string | undefined, field: string): string | null {
  if (value === undefined || value.trim() === "") {
    return null;
  }

  const origin = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    throw new Error(`${field} must be an exact HTTP(S) origin`);
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.origin !== origin ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw new Error(`${field} must be an exact HTTP(S) origin`);
  }
  return origin;
}

export function loadAuthConfig(): AuthConfig {
  const configuredIssuer = parseBoolean(
    process.env.AUTH_DEV_SESSION_ISSUER,
    "AUTH_DEV_SESSION_ISSUER"
  );
  const browserOrigin = parseOrigin(
    process.env.AUTH_BROWSER_ORIGIN,
    "AUTH_BROWSER_ORIGIN"
  );
  if (
    process.env.NODE_ENV === "production" &&
    browserOrigin !== null &&
    !browserOrigin.startsWith("https://")
  ) {
    throw new Error("AUTH_BROWSER_ORIGIN must use HTTPS in production");
  }

  return {
    browserOrigin,
    sessionTtlSeconds: parseInteger(
      process.env.AUTH_SESSION_TTL_SECONDS,
      "AUTH_SESSION_TTL_SECONDS",
      604_800,
      1,
      31_536_000
    ),
    trustedCountryHeader: parseHeader(
      process.env.AUTH_TRUSTED_COUNTRY_HEADER,
      "AUTH_TRUSTED_COUNTRY_HEADER"
    ),
    trustedRegionHeader: parseHeader(
      process.env.AUTH_TRUSTED_REGION_HEADER,
      "AUTH_TRUSTED_REGION_HEADER"
    ),
    developmentIssuer:
      configuredIssuer === true && process.env.NODE_ENV !== "production",
    passwordMinLength: parseInteger(
      process.env.AUTH_PASSWORD_MIN_LENGTH,
      "AUTH_PASSWORD_MIN_LENGTH",
      12,
      8,
      128
    ),
    signupPlayGrantCents: parseInteger(
      process.env.AUTH_SIGNUP_PLAY_GRANT_CENTS,
      "AUTH_SIGNUP_PLAY_GRANT_CENTS",
      100_000,
      0,
      100_000_000
    ),
    faucetGrantCents: parseInteger(
      process.env.AUTH_FAUCET_GRANT_CENTS,
      "AUTH_FAUCET_GRANT_CENTS",
      10_000,
      1,
      100_000_000
    ),
    faucetDailyLimitCents: parseInteger(
      process.env.AUTH_FAUCET_DAILY_LIMIT_CENTS,
      "AUTH_FAUCET_DAILY_LIMIT_CENTS",
      10_000,
      1,
      100_000_000
    ),
    faucetRateLimitPerMinute: parseInteger(
      process.env.AUTH_FAUCET_RATE_LIMIT_PER_MINUTE,
      "AUTH_FAUCET_RATE_LIMIT_PER_MINUTE",
      5,
      1,
      100_000
    ),
    loginMaxFailures: parseInteger(
      process.env.AUTH_LOGIN_MAX_FAILURES,
      "AUTH_LOGIN_MAX_FAILURES",
      5,
      1,
      100
    ),
    lockoutSeconds: parseInteger(
      process.env.AUTH_LOCKOUT_SECONDS,
      "AUTH_LOCKOUT_SECONDS",
      900,
      1,
      86_400
    ),
    loginRateLimitPerMinute: parseInteger(
      process.env.AUTH_LOGIN_RATE_LIMIT_PER_MINUTE,
      "AUTH_LOGIN_RATE_LIMIT_PER_MINUTE",
      20,
      1,
      100_000
    ),
    signupRateLimitPerHour: parseInteger(
      process.env.AUTH_SIGNUP_RATE_LIMIT_PER_HOUR,
      "AUTH_SIGNUP_RATE_LIMIT_PER_HOUR",
      10,
      1,
      100_000
    ),
  };
}

export function loadReadLimitConfig(): ReadLimitConfig {
  return {
    readRateLimitPerMinute: parseInteger(
      process.env.READ_RATE_LIMIT_PER_MINUTE,
      "READ_RATE_LIMIT_PER_MINUTE",
      120,
      1,
      1_000_000
    ),
    quoteRateLimitPerMinute: parseInteger(
      process.env.QUOTE_RATE_LIMIT_PER_MINUTE,
      "QUOTE_RATE_LIMIT_PER_MINUTE",
      60,
      1,
      1_000_000
    ),
    adminReadRateLimitPerMinute: parseInteger(
      process.env.ADMIN_READ_RATE_LIMIT_PER_MINUTE,
      "ADMIN_READ_RATE_LIMIT_PER_MINUTE",
      120,
      1,
      1_000_000
    ),
  };
}

export function loadConfig(): Config {
  const port = Number(process.env.PORT ?? "3000");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535");
  }

  return {
    ownerDatabaseUrl: process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL,
    appDatabaseUrl: process.env.APP_DATABASE_URL ?? LOCAL_APP_DATABASE_URL,
    host: process.env.HOST ?? "127.0.0.1",
    port,
    auth: loadAuthConfig(),
    limits: loadReadLimitConfig(),
  };
}
