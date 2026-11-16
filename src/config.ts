export interface AuthConfig {
  /** Lifetime of newly issued opaque bearer sessions. */
  sessionTtlSeconds: number;
  /** Only this trusted proxy header may supply actual location. */
  trustedCountryHeader: string | null;
  /** Development-only username-less session issuer. Disable in production. */
  developmentIssuer: boolean;
}

export interface Config {
  ownerDatabaseUrl: string;
  appDatabaseUrl: string;
  host: string;
  port: number;
  auth: AuthConfig;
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

export function loadAuthConfig(): AuthConfig {
  const ttl = Number(process.env.AUTH_SESSION_TTL_SECONDS ?? "604800");
  if (!Number.isInteger(ttl) || ttl < 1 || ttl > 31_536_000) {
    throw new Error(
      "AUTH_SESSION_TTL_SECONDS must be an integer between 1 and 31536000"
    );
  }

  const headerValue = process.env.AUTH_TRUSTED_COUNTRY_HEADER;
  const header =
    headerValue === undefined || headerValue.trim() === ""
      ? null
      : headerValue.trim().toLowerCase();
  if (header !== null && !/^[a-z0-9-]+$/.test(header)) {
    throw new Error("AUTH_TRUSTED_COUNTRY_HEADER must be a valid HTTP header name");
  }

  const configuredIssuer = parseBoolean(
    process.env.AUTH_DEV_SESSION_ISSUER,
    "AUTH_DEV_SESSION_ISSUER"
  );

  return {
    sessionTtlSeconds: ttl,
    trustedCountryHeader: header,
    developmentIssuer:
      configuredIssuer ?? process.env.NODE_ENV !== "production",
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
  };
}
