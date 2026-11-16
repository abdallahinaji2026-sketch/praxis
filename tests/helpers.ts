import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { LOCAL_APP_DATABASE_URL, LOCAL_OWNER_DATABASE_URL } from "../src/config.js";
import { resetDatabase } from "../src/dev.js";
import { issueSession } from "../src/auth.js";
import type { LedgerTransactionType } from "../src/ledger.js";
import { runMigrations } from "../src/migrate.js";

export const ownerDatabaseUrl = process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL;
export const appDatabaseUrl = process.env.APP_DATABASE_URL ?? LOCAL_APP_DATABASE_URL;

export const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000001";
export const SYSTEM_FAUCET_ACCOUNT_ID = "00000000-0000-0000-0000-000000000002";

export async function resetAndMigrate(): Promise<void> {
  await resetDatabase(ownerDatabaseUrl);
  await runMigrations(ownerDatabaseUrl);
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
