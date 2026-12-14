import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Pool } from "pg";
import { LOCAL_APP_DATABASE_URL, LOCAL_OWNER_DATABASE_URL } from "../src/config.js";
import { createPool } from "../src/db.js";
import { signup, updateKyc, verifyPassword } from "../src/auth.js";
import { getOrderBook, placeOrder, type MarketSpecInput } from "../src/market.js";
import { getMarketHistory } from "../src/history.js";
import { createOpenMarket } from "../src/lifecycle.js";
import { runMigrations } from "../src/migrate.js";

export type DemoAccountKey =
  | "creator"
  | "resolver"
  | "reviewer"
  | "compliance"
  | "trader"
  | "marketMaker";

export type DemoCredentials = Record<DemoAccountKey, string>;

const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000001";
const SIGNUP_PLAY_GRANT_CENTS = 100_000;
const ACCOUNT_DEFINITIONS: Array<{
  key: DemoAccountKey;
  handle: string;
  label: string;
  role?: "market_creator" | "resolver" | "dispute_reviewer" | "compliance";
}> = [
  { key: "creator", handle: "m6demo_creator", label: "Creator", role: "market_creator" },
  { key: "resolver", handle: "m6demo_resolver", label: "Resolver", role: "resolver" },
  { key: "reviewer", handle: "m6demo_reviewer", label: "Reviewer", role: "dispute_reviewer" },
  { key: "compliance", handle: "m6demo_compliance", label: "Compliance", role: "compliance" },
  { key: "trader", handle: "m6demo_trader", label: "Trader" },
  { key: "marketMaker", handle: "m6demo_market_maker", label: "Market maker" },
];
const ACCOUNT_KEYS: DemoAccountKey[] = [
  "creator",
  "resolver",
  "reviewer",
  "compliance",
  "trader",
  "marketMaker",
];
const CREDENTIAL_FILE_VERSION = 1;
const DEFAULT_CREDENTIALS_PATH = path.resolve(
  process.cwd(),
  ".m6-demo-credentials.json"
);

export interface LocalSeedTarget {
  nodeEnv?: string;
  allowLocalSeed?: boolean;
  ownerDatabaseUrl: string;
  appDatabaseUrl: string;
}

interface DatabaseTarget {
  host: string;
  port: string;
  database: string;
}

function parseLocalDatabaseTarget(databaseUrl: string, label: string): DatabaseTarget {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Error(`${label} must be a valid PostgreSQL connection URL`);
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error(`${label} must use PostgreSQL`);
  }
  for (const parameter of [
    "host",
    "hostaddr",
    "port",
    "database",
    "dbname",
    "service",
    "servicefile",
  ]) {
    if (url.searchParams.has(parameter)) {
      throw new Error(`${label} must put its database target in the URL authority and path`);
    }
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") {
    throw new Error(`${label} must point to a loopback host; remote databases are refused`);
  }
  const database = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
  if (!database) {
    throw new Error(`${label} must name a database`);
  }
  return { host, port: url.port || "5432", database };
}

export function assertLocalSeedTarget(target: LocalSeedTarget): void {
  const actualNodeEnv = process.env.NODE_ENV?.trim().toLowerCase();
  const nodeEnv = (target.nodeEnv ?? actualNodeEnv)?.trim().toLowerCase();
  if (actualNodeEnv === "production" || nodeEnv === "production") {
    throw new Error("The M6 demo seed refuses to run when NODE_ENV=production");
  }
  if (target.allowLocalSeed !== true) {
    throw new Error("Set M6_DEMO_SEED_ALLOW_LOCAL=1 to explicitly allow local demo seeding");
  }
  const owner = parseLocalDatabaseTarget(target.ownerDatabaseUrl, "DATABASE_URL");
  const app = parseLocalDatabaseTarget(target.appDatabaseUrl, "APP_DATABASE_URL");
  if (
    owner.host !== app.host ||
    owner.port !== app.port ||
    owner.database !== app.database
  ) {
    throw new Error("Owner and app database URLs must point to the same local database");
  }
  const databaseAllowed =
    nodeEnv === "test"
      ? owner.database.startsWith("praxis_test_")
      : owner.database === "praxis";
  if (!databaseAllowed) {
    throw new Error(
      nodeEnv === "test"
        ? "Test seeding is allowed only in a praxis_test_ database"
        : "Local demo seeding is allowed only in the praxis database"
    );
  }
}

function validateCredentials(value: unknown): DemoCredentials {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("M6 demo credential file has an invalid format");
  }
  const source = value as Record<string, unknown>;
  const credentials = {} as DemoCredentials;
  for (const key of ACCOUNT_KEYS) {
    const password = source[key];
    if (
      typeof password !== "string" ||
      password.length < 12 ||
      password.length > 128
    ) {
      throw new Error(
        `M6 demo credential for ${key} must be a 12-128 character password`
      );
    }
    credentials[key] = password;
  }
  return credentials;
}

function environmentPasswordName(key: DemoAccountKey): string {
  return `M6_DEMO_PASSWORD_${key
    .replace(/[A-Z]/g, (letter) => `_${letter}`)
    .toUpperCase()}`;
}

async function readCredentialsFile(filePath: string): Promise<DemoCredentials | null> {
  try {
    const contents = await readFile(filePath, "utf8");
    const parsed: unknown = JSON.parse(contents);
    if (
      parsed === null ||
      typeof parsed !== "object" ||
      !("version" in parsed) ||
      parsed.version !== CREDENTIAL_FILE_VERSION ||
      !("credentials" in parsed)
    ) {
      throw new Error("M6 demo credential file has an unsupported format");
    }
    return validateCredentials(parsed.credentials);
  } catch (error) {
    if (
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return null;
    }
    throw error;
  }
}

function assertEnvironmentPasswordsMatch(
  credentials: DemoCredentials,
  environment: NodeJS.ProcessEnv
): void {
  for (const key of ACCOUNT_KEYS) {
    const envName = environmentPasswordName(key);
    const supplied = environment[envName];
    if (supplied !== undefined && supplied !== credentials[key]) {
      throw new Error(
        `${envName} differs from the password saved in the local credential file`
      );
    }
  }
}

export async function loadOrCreateDemoCredentials(
  filePath = DEFAULT_CREDENTIALS_PATH,
  environment: NodeJS.ProcessEnv = process.env
): Promise<DemoCredentials> {
  const existing = await readCredentialsFile(filePath);
  if (existing) {
    assertEnvironmentPasswordsMatch(existing, environment);
    return existing;
  }

  const credentials = {} as DemoCredentials;
  for (const key of ACCOUNT_KEYS) {
    const envName = environmentPasswordName(key);
    credentials[key] =
      environment[envName] ?? randomBytes(24).toString("base64url");
    if (credentials[key].length < 12 || credentials[key].length > 128) {
      throw new Error(`${envName} must be a 12-128 character password`);
    }
  }
  const contents = `${JSON.stringify(
    { version: CREDENTIAL_FILE_VERSION, credentials },
    null,
    2
  )}\n`;
  try {
    await writeFile(filePath, contents, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    return credentials;
  } catch (error) {
    if (
      error !== null &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "EEXIST"
    ) {
      const concurrent = await readCredentialsFile(filePath);
      if (!concurrent) {
        throw new Error(
          "M6 demo credential file was created concurrently but could not be read"
        );
      }
      assertEnvironmentPasswordsMatch(concurrent, environment);
      return concurrent;
    }
    throw error;
  }
}

export interface SeededDemoMarket {
  symbol: string;
  marketId: string;
}

export interface M6DemoSeedResult {
  accounts: Record<DemoAccountKey, { id: string; handle: string }>;
  markets: SeededDemoMarket[];
}

function demoMarketSpecs(): Array<{ symbol: string; spec: MarketSpecInput }> {
  const closeTime = new Date(Date.now() + 60 * 24 * 60 * 60 * 1000);
  const maxResolutionTime = new Date(
    closeTime.getTime() + 30 * 24 * 60 * 60 * 1000
  );
  const shared = {
    primarySourceName: "Time and Date Gregorian Calendar",
    primarySourceUrl: "https://www.timeanddate.com/calendar/",
    fallbackSourceName: "Calendarpedia Gregorian Calendar",
    fallbackSourceUrl: "https://www.calendar-365.com/",
    resolutionTimezone: "UTC",
    closeTime,
    tieBreakRule: "Use the proleptic Gregorian calendar in UTC if the sources disagree.",
    postponementRule:
      "There is no postponement; use the close time recorded in this market's rulebook.",
    cancellationRule: "void_at_price" as const,
    cancellationVoidPriceCents: 50,
    lastTradeFallbackPriceCents: 50,
    maxResolutionTime,
    disputeWindowMinutes: 1,
    disputeDecisionDeadlineMinutes: 4320,
  };
  return [
    {
      symbol: "M6_DEMO_CALENDAR_31",
      spec: {
        ...shared,
        question: "Will the UTC calendar month containing this market's close time have 31 days?",
        tieBreakRule:
          "Resolve YES if the Gregorian UTC month containing the recorded close time has 31 days; otherwise resolve NO.",
      },
    },
    {
      symbol: "M6_DEMO_FRIDAY_13",
      spec: {
        ...shared,
        question:
          "Will the UTC calendar month containing this market's close time include a Friday the 13th?",
        tieBreakRule:
          "Resolve YES if any date in the Gregorian UTC month containing the recorded close time is Friday the 13th; otherwise resolve NO.",
      },
    },
    {
      symbol: "M6_DEMO_CLOSE_FRIDAY",
      spec: {
        ...shared,
        question: "Will the UTC calendar date of this market's close time be a Friday?",
        tieBreakRule:
          "Resolve YES if the Gregorian UTC calendar date containing the recorded close time is Friday; otherwise resolve NO.",
      },
    },
  ];
}

async function ensureAccount(
  appPool: Pool,
  definition: (typeof ACCOUNT_DEFINITIONS)[number],
  password: string
): Promise<{ id: string; handle: string }> {
  const existing = await appPool.query<{ id: string; password_hash: string }>(
    `SELECT u.id, c.password_hash
       FROM users u
       JOIN user_credentials c ON c.user_id = u.id
      WHERE u.handle = $1`,
    [definition.handle]
  );
  const current = existing.rows[0];
  if (current) {
    if (!(await verifyPassword(current.password_hash, password))) {
      throw new Error(
        `Existing account ${definition.handle} does not match its saved password; refusing to alter it`
      );
    }
    return { id: current.id, handle: definition.handle };
  }

  try {
    const created = await signup(appPool, {
      handle: definition.handle,
      password,
      ttlSeconds: 24 * 60 * 60,
      playGrantCents: SIGNUP_PLAY_GRANT_CENTS,
    });
    return created.user;
  } catch (error) {
    const raced = await appPool.query<{ id: string; password_hash: string }>(
      `SELECT u.id, c.password_hash
         FROM users u
         JOIN user_credentials c ON c.user_id = u.id
        WHERE u.handle = $1`,
      [definition.handle]
    );
    const account = raced.rows[0];
    if (!account || !(await verifyPassword(account.password_hash, password))) {
      throw error;
    }
    return { id: account.id, handle: definition.handle };
  }
}

async function ensureMarket(
  appPool: Pool,
  creatorId: string,
  fixture: { symbol: string; spec: MarketSpecInput }
): Promise<SeededDemoMarket> {
  const existing = await appPool.query<{
    id: string;
    status: string;
    question: string | null;
    primary_source_url: string | null;
    fallback_source_url: string | null;
    dispute_window_minutes: number | null;
  }>(
    `SELECT m.id, m.status, s.question, s.primary_source_url,
            s.fallback_source_url, s.dispute_window_minutes
       FROM markets m
       LEFT JOIN market_specs s ON s.market_id = m.id
      WHERE m.symbol = $1`,
    [fixture.symbol]
  );
  const current = existing.rows[0];
  if (current) {
    if (
      current.status !== "open" ||
      current.question !== fixture.spec.question ||
      current.primary_source_url !== fixture.spec.primarySourceUrl ||
      current.fallback_source_url !== fixture.spec.fallbackSourceUrl ||
      current.dispute_window_minutes !== fixture.spec.disputeWindowMinutes
    ) {
      throw new Error(`Existing demo market ${fixture.symbol} has a different rulebook`);
    }
    return { symbol: fixture.symbol, marketId: current.id };
  }

  try {
    const created = await createOpenMarket(appPool, {
      symbol: fixture.symbol,
      actorId: creatorId,
      spec: fixture.spec,
    });
    return { symbol: fixture.symbol, marketId: created.marketId };
  } catch (error) {
    const raced = await appPool.query<{
      id: string;
      status: string;
      question: string | null;
      primary_source_url: string | null;
      fallback_source_url: string | null;
      dispute_window_minutes: number | null;
    }>(
      `SELECT m.id, m.status, s.question, s.primary_source_url,
              s.fallback_source_url, s.dispute_window_minutes
         FROM markets m
         LEFT JOIN market_specs s ON s.market_id = m.id
        WHERE m.symbol = $1`,
      [fixture.symbol]
    );
    const market = raced.rows[0];
    if (
      !market ||
      market.status !== "open" ||
      market.question !== fixture.spec.question ||
      market.primary_source_url !== fixture.spec.primarySourceUrl ||
      market.fallback_source_url !== fixture.spec.fallbackSourceUrl ||
      market.dispute_window_minutes !== fixture.spec.disputeWindowMinutes
    ) {
      throw error;
    }
    return { symbol: fixture.symbol, marketId: market.id };
  }
}

async function grantRole(
  ownerPool: Pool,
  actorId: string,
  targetId: string,
  role: "market_creator" | "resolver" | "dispute_reviewer" | "compliance"
): Promise<void> {
  await ownerPool.query(
    "SELECT grant_admin_role($1::uuid, $2::uuid, $3::admin_role)",
    [actorId, targetId, role]
  );
}

export async function seedM6DemoData(
  ownerPool: Pool,
  appPool: Pool,
  credentials: DemoCredentials
): Promise<M6DemoSeedResult> {
  const accounts = {} as M6DemoSeedResult["accounts"];
  for (const definition of ACCOUNT_DEFINITIONS) {
    accounts[definition.key] = await ensureAccount(
      appPool,
      definition,
      credentials[definition.key]
    );
  }

  for (const definition of ACCOUNT_DEFINITIONS) {
    if (definition.role) {
      await grantRole(
        ownerPool,
        SYSTEM_USER_ID,
        accounts[definition.key].id,
        definition.role
      );
    }
  }

  for (const account of [accounts.trader, accounts.marketMaker]) {
    const profile = await appPool.query<{ kyc_status: string }>(
      "SELECT kyc_status FROM user_profiles WHERE user_id = $1",
      [account.id]
    );
    if (profile.rows[0]?.kyc_status !== "verified") {
      await updateKyc(appPool, {
        actorId: accounts.compliance.id,
        userId: account.id,
        kycStatus: "verified",
      });
    }
  }

  const markets: SeededDemoMarket[] = [];
  for (const fixture of demoMarketSpecs()) {
    markets.push(await ensureMarket(appPool, accounts.creator.id, fixture));
  }

  const orderOperations = [
    {
      account: accounts.trader,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 10n,
      key: "cross-yes",
    },
    {
      account: accounts.marketMaker,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 10n,
      key: "cross-no",
    },
    {
      account: accounts.trader,
      side: "buy",
      outcome: "YES",
      priceCents: 40,
      quantity: 5n,
      key: "yes-bid",
    },
    {
      account: accounts.trader,
      side: "sell",
      outcome: "YES",
      priceCents: 70,
      quantity: 5n,
      key: "yes-ask",
    },
    {
      account: accounts.marketMaker,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 5n,
      key: "no-bid",
    },
    {
      account: accounts.marketMaker,
      side: "sell",
      outcome: "NO",
      priceCents: 70,
      quantity: 5n,
      key: "no-ask",
    },
  ] as const;
  if (markets.length === 0) {
    throw new Error("The demo order references a missing market");
  }
  for (const market of markets) {
    for (const operation of orderOperations) {
      await placeOrder(appPool, {
        actorId: operation.account.id,
        idempotencyKey: `m6-demo:${market.symbol}:${operation.key}`,
        marketId: market.marketId,
        side: operation.side,
        outcome: operation.outcome,
        priceCents: operation.priceCents,
        quantity: operation.quantity,
      });
    }

    const book = await getOrderBook(appPool, market.marketId);
    if (
      book.bids.YES.length === 0 ||
      book.bids.NO.length === 0 ||
      book.asks.YES.length === 0 ||
      book.asks.NO.length === 0
    ) {
      throw new Error(`The seeded market ${market.symbol} must have YES and NO bids and asks`);
    }
    const history = await getMarketHistory(appPool, market.marketId, {
      outcome: "YES",
      bucket: "1h",
    });
    if (history.buckets.length === 0 || history.buckets[0]?.lastPriceCents <= 0) {
      throw new Error(`The seeded market ${market.symbol} must have a non-empty executed-trade price`);
    }
  }

  return { accounts, markets };
}

export async function runM6DemoSeed(
  target: LocalSeedTarget = {
    nodeEnv: process.env.NODE_ENV,
    allowLocalSeed: process.env.M6_DEMO_SEED_ALLOW_LOCAL === "1",
    ownerDatabaseUrl: process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL,
    appDatabaseUrl: process.env.APP_DATABASE_URL ?? LOCAL_APP_DATABASE_URL,
  },
  credentialsPath = DEFAULT_CREDENTIALS_PATH,
  environment: NodeJS.ProcessEnv = process.env
): Promise<M6DemoSeedResult> {
  assertLocalSeedTarget(target);
  const credentials = await loadOrCreateDemoCredentials(credentialsPath, environment);
  await runMigrations(target.ownerDatabaseUrl);
  const ownerPool = createPool(target.ownerDatabaseUrl, "praxis-m6-demo-seed-owner");
  const appPool = createPool(target.appDatabaseUrl, "praxis-m6-demo-seed-app");
  try {
    return await seedM6DemoData(ownerPool, appPool, credentials);
  } finally {
    await Promise.all([ownerPool.end(), appPool.end()]);
  }
}

function printLoginInstructions(
  result: M6DemoSeedResult,
  credentials: DemoCredentials
): void {
  console.log("M6 local demo seed is ready. PLAY balances are fictional demo money.");
  console.log(`Markets: ${result.markets.map((market) => market.symbol).join(", ")}`);
  console.log("Log in to the local app with these accounts:");
  for (const definition of ACCOUNT_DEFINITIONS) {
    const account = result.accounts[definition.key];
    console.log(
      `  ${definition.label}: ${account.handle} / ${credentials[definition.key]}`
    );
  }
  console.log(
    `Passwords are stored locally in ${DEFAULT_CREDENTIALS_PATH} (ignored by Git).`
  );
}

async function main(): Promise<void> {
  const target: LocalSeedTarget = {
    nodeEnv: process.env.NODE_ENV,
    allowLocalSeed: process.env.M6_DEMO_SEED_ALLOW_LOCAL === "1",
    ownerDatabaseUrl: process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL,
    appDatabaseUrl: process.env.APP_DATABASE_URL ?? LOCAL_APP_DATABASE_URL,
  };
  assertLocalSeedTarget(target);
  const credentials = await loadOrCreateDemoCredentials();
  const result = await runM6DemoSeed(target, DEFAULT_CREDENTIALS_PATH, process.env);
  printLoginInstructions(result, credentials);
}

const invokedPath = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : undefined;
if (invokedPath === import.meta.url) {
  main().catch((error: unknown) => {
    console.error("M6 local demo seed failed:", error);
    process.exitCode = 1;
  });
}
