import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { Pool as PGPool } from "pg";
import { LOCAL_APP_DATABASE_URL, LOCAL_OWNER_DATABASE_URL } from "../src/config.js";
import { resetDatabase } from "../src/dev.js";
import { issueSession } from "../src/auth.js";
import type { LedgerTransactionType } from "../src/ledger.js";
import { runMigrations } from "../src/migrate.js";

export const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000001";
export const SYSTEM_FAUCET_ACCOUNT_ID = "00000000-0000-0000-0000-000000000002";

/**
 * Test database naming convention. The helper REFUSES to drop or reset any
 * database whose name does not start with `praxis_test_`, so the dev database
 * `praxis` can never be wiped by tests. Two concurrent test runs cannot
 * collide because each gets its own random database name.
 */
const TEST_DB_PREFIX = "praxis_test_";

// Mutable state - resetAndMigrate sets these to the test-specific URLs
let testOwnerDbUrl: string = process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL;
let testAppDbUrl: string = process.env.APP_DATABASE_URL ?? LOCAL_APP_DATABASE_URL;

/**
 * Generate a unique database name for this test run.
 */
export function generateTestDatabaseName(): string {
  return `${TEST_DB_PREFIX}${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

/**
 * Parse a connection string to extract connection parameters without the database name.
 */
interface ConnectionParams {
  host: string;
  port: number;
  user: string;
  password: string;
}

function parseConnectionString(connectionString: string): ConnectionParams {
  const url = new URL(connectionString);
  return {
    host: url.hostname,
    port: parseInt(url.port, 10) || 5432,
    user: url.username,
    password: decodeURIComponent(url.password || ""),
  };
}

/**
 * Build a connection string for a specific database.
 */
export function buildDatabaseUrl(baseConnectionString: string, dbName: string): string {
  const url = new URL(baseConnectionString);
  url.pathname = `/${dbName}`;
  return url.toString();
}

/**
 * Create a new test database with the given name. Must be called from the owner
 * role (postgres user with appropriate privileges).
 */
export async function createTestDatabase(dbName: string): Promise<void> {
  const params = parseConnectionString(
    process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL
  );
  const pool = new PGPool({
    host: params.host,
    port: params.port,
    user: params.user,
    password: params.password,
    database: "postgres", // Connect to default db to create new db
    application_name: "praxis-test-setup",
  });

  try {
    // Terminate any existing connections to the test database
    await pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`,
      [dbName]
    );
    // Drop if exists (from a previous failed run), then create
    await pool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await pool.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await pool.end();
  }
}

/**
 * Drop a test database. Only operates on databases matching the test prefix.
 * This safety check ensures the dev database `praxis` can never be dropped by tests.
 */
export async function dropTestDatabase(dbName: string): Promise<void> {
  // SAFETY CHECK: Refuse to drop any database not prefixed with test prefix
  if (!dbName.startsWith(TEST_DB_PREFIX)) {
    throw new Error(
      `Refusing to drop database "${dbName}": it doesn't start with "${TEST_DB_PREFIX}" prefix`
    );
  }

  const params = parseConnectionString(
    process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL
  );
  const pool = new PGPool({
    host: params.host,
    port: params.port,
    user: params.user,
    password: params.password,
    database: "postgres",
    application_name: "praxis-test-teardown",
  });

  try {
    await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`, [
      dbName,
    ]);
    await pool.query(`DROP DATABASE IF EXISTS "${dbName}"`);
  } finally {
    await pool.end();
  }
}

/**
 * Get the current owner database URL.
 */
export function getOwnerDatabaseUrl(): string {
  return testOwnerDbUrl;
}

/**
 * Get the current app database URL.
 */
export function getAppDatabaseUrl(): string {
  return testAppDbUrl;
}

/**
 * Setup a fresh test database namespace. Creates a new database, runs migrations,
 * and sets up all test-related connection strings. This isolates each test file
 * from others by giving it its own database.
 */
export async function resetAndMigrate(): Promise<{
  ownerDatabaseUrl: string;
  appDatabaseUrl: string;
}> {
  // Generate unique database name
  const dbName = generateTestDatabaseName();

  // Create the database
  await createTestDatabase(dbName);

  // Build connection strings for owner and app roles
  testOwnerDbUrl = buildDatabaseUrl(
    process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL,
    dbName
  );
  // Both roles connect to the same physical database. Keep the app role's own
  // credentials: privilege tests must not accidentally run as the owner.
  testAppDbUrl = buildDatabaseUrl(
    process.env.APP_DATABASE_URL ?? LOCAL_APP_DATABASE_URL,
    dbName
  );

  // Reset the schema and run migrations (now in our isolated database)
  await resetDatabase(testOwnerDbUrl);
  await runMigrations(testOwnerDbUrl);

  return {
    ownerDatabaseUrl: testOwnerDbUrl,
    appDatabaseUrl: testAppDbUrl,
  };
}

/**
 * Cleanup: drop the test database created by resetAndMigrate().
 * Should be called in afterAll() hook.
 */
export async function cleanupTestDatabase(): Promise<void> {
  const currentUrl = testOwnerDbUrl;
  if (currentUrl === (process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL) ||
      currentUrl === LOCAL_APP_DATABASE_URL) {
    return;
  }

  // Extract database name from the URL
  const dbName = currentUrl.split("/").pop() ?? "";
  await dropTestDatabase(dbName);
}

/**
 * Helper: Get owner and app database URLs. Use this in tests after calling resetAndMigrate()
 * instead of importing ownerDatabaseUrl / appDatabaseUrl directly.
 */
export function getTestDatabaseUrls(): {
  ownerDatabaseUrl: string;
  appDatabaseUrl: string;
} {
  return {
    ownerDatabaseUrl: testOwnerDbUrl,
    appDatabaseUrl: testAppDbUrl,
  };
}

export interface TestUser {
  userId: string;
  availableAccountId: string;
  reservedAccountId: string;
}

export interface CreateUserOptions {
  verified?: boolean;
  residencyCountry?: string;
  residencyRegion?: string | null;
  dailyTradeLimitCents?: bigint | null;
}

export async function createUser(
  pool: Pool,
  options: CreateUserOptions = {}
): Promise<TestUser> {
  const userId = randomUUID();
  const availableAccountId = randomUUID();
  const reservedAccountId = randomUUID();
  const handle = `user_${userId.replace(/-/g, "").slice(0, 20)}`;
  const verified = options.verified ?? true;
  const residencyCountry = options.residencyCountry ?? "US";
  // US policy is state-level and fail-closed. Test users default to US-NV so
  // they are eligible for every seeded product; a caller may pass `null`
  // explicitly to prove that a missing state is denied.
  const residencyRegion =
    options.residencyRegion === undefined
      ? residencyCountry === "US"
        ? "NV"
        : null
      : options.residencyRegion;

  await pool.query("INSERT INTO users (id, handle) VALUES ($1, $2)", [userId, handle]);
  await pool.query(
    `UPDATE user_profiles
        SET residency_country = $2,
            residency_region = $3,
            kyc_status = $4::kyc_status,
            kyc_verified_at = CASE WHEN $4 = 'verified' THEN clock_timestamp() ELSE NULL END,
            daily_trade_limit_cents = $5
      WHERE user_id = $1`,
    [
      userId,
      residencyCountry,
      residencyRegion,
      verified ? "verified" : "unverified",
      options.dailyTradeLimitCents === undefined
        ? null
        : options.dailyTradeLimitCents === null
          ? null
          : options.dailyTradeLimitCents.toString(),
    ]
  );
  await pool.query(
    `INSERT INTO accounts (id, account_type, user_id)
     VALUES ($1, 'user_cash_available', $2),
            ($3, 'user_cash_reserved', $2)`,
    [availableAccountId, userId, reservedAccountId]
  );

  return { userId, availableAccountId, reservedAccountId };
}

export async function issueTestToken(
  pool: Pool,
  userId: string,
  ttlSeconds = 3600
): Promise<string> {
  const session = await issueSession(pool, { userId, ttlSeconds });
  return session.token;
}

export function bearerHeaders(token: string): { authorization: string } {
  return { authorization: `Bearer ${token}` };
}

export async function readBalance(pool: Pool, accountId: string): Promise<bigint> {
  const result = await pool.query<{ balance_cents: string }>(
    "SELECT balance_cents FROM accounts WHERE id = $1",
    [accountId]
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error(`Account ${accountId} not found`);
  }
  return BigInt(row.balance_cents);
}

export interface RawEntry {
  accountId: string;
  amountCents: bigint;
}

export interface RawTransactionInput {
  actorId: string;
  txType: LedgerTransactionType;
  entries: readonly RawEntry[];
  reversesTransactionId?: string;
  idempotencyKey?: string;
  withIdempotency?: boolean;
  completeIdempotency?: boolean;
}

/**
 * Write a ledger transaction with raw SQL (bypassing the service) for tests
 * that must prove database-level enforcement. All statements run in one
 * explicit transaction so deferred constraint triggers fire at COMMIT.
 */
export async function insertRawLedgerTransaction(
  pool: Pool,
  input: RawTransactionInput
): Promise<{ transactionId: string; idempotencyKey: string }> {
  const client = await pool.connect();
  const idempotencyKey = input.idempotencyKey ?? randomUUID();
  const withIdempotency = input.withIdempotency ?? true;
  const completeIdempotency = input.completeIdempotency ?? true;

  try {
    await client.query("BEGIN");

    if (withIdempotency) {
      await client.query(
        `INSERT INTO idempotency_keys (actor_id, idempotency_key, request_hash)
         VALUES ($1, $2, 'raw-test-hash')`,
        [input.actorId, idempotencyKey]
      );
    }

    const transaction = await client.query<{ id: string }>(
      `INSERT INTO ledger_transactions
         (tx_type, currency, actor_id, reverses_transaction_id)
       VALUES ($1, 'PLAY', $2, $3)
       RETURNING id`,
      [input.txType, input.actorId, input.reversesTransactionId ?? null]
    );
    const transactionRow = transaction.rows[0];
    if (!transactionRow) {
      throw new Error("Raw transaction insert returned no row");
    }

    for (const entry of input.entries) {
      await client.query(
        `INSERT INTO ledger_entries
           (transaction_id, account_id, currency, amount_cents)
         VALUES ($1, $2, 'PLAY', $3)`,
        [transactionRow.id, entry.accountId, entry.amountCents.toString()]
      );
    }

    if (withIdempotency) {
      await client.query(
        `INSERT INTO transaction_idempotency
           (transaction_kind, transaction_id, actor_id, idempotency_key)
         VALUES ('cash', $1, $2, $3)`,
        [transactionRow.id, input.actorId, idempotencyKey]
      );
    }

    if (withIdempotency && completeIdempotency) {
      await client.query(
        `UPDATE idempotency_keys
            SET response_status = 201,
                response_body = '{}'::jsonb,
                transaction_id = $3,
                completed_at = now()
          WHERE actor_id = $1 AND idempotency_key = $2`,
        [input.actorId, idempotencyKey, transactionRow.id]
      );
    }

    await client.query("COMMIT");
    return { transactionId: transactionRow.id, idempotencyKey };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Preserve the original assertion failure.
    }
    throw error;
  } finally {
    client.release();
  }
}