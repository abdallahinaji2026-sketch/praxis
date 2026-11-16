import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { LOCAL_APP_DATABASE_URL, LOCAL_OWNER_DATABASE_URL } from "../src/config.js";
import { createPool } from "../src/db.js";
import { resetDatabase } from "../src/dev.js";
import {
  IdempotencyConflictError,
  LedgerError,
  postLedgerTransaction,
  reverseLedgerTransaction,
  type LedgerResult,
} from "../src/ledger.js";
import { runMigrations } from "../src/migrate.js";
import { reconcile } from "../src/reconcile.js";

const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000001";
const SYSTEM_FAUCET_ACCOUNT_ID = "00000000-0000-0000-0000-000000000002";

const ownerDatabaseUrl = process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL;
const appDatabaseUrl = process.env.APP_DATABASE_URL ?? LOCAL_APP_DATABASE_URL;

let failures = 0;

function pass(message: string): void {
  console.log(`  [PASS] ${message}`);
}

function fail(message: string): void {
  failures += 1;
  console.error(`  [FAIL] ${message}`);
}

function check(condition: boolean, message: string): void {
  if (condition) {
    pass(message);
  } else {
    fail(message);
  }
}

function errorSummary(error: unknown): string {
  if (error instanceof LedgerError) {
    return `${error.code}: ${error.message}`;
  }
  if (error !== null && typeof error === "object" && "code" in error) {
    const pg = error as { code?: string; constraint?: string; message?: string };
    return `PostgreSQL ${pg.code}${pg.constraint ? ` (${pg.constraint})` : ""}: ${pg.message ?? ""}`;
  }
  return error instanceof Error ? error.message : String(error);
}

async function expectFailure(name: string, operation: () => Promise<unknown>): Promise<void> {
  try {
    await operation();
    fail(`${name} unexpectedly succeeded`);
  } catch (error) {
    pass(`${name} was rejected — ${errorSummary(error)}`);
  }
}

async function balanceOf(pool: Pool, accountId: string): Promise<bigint> {
  const result = await pool.query<{ balance_cents: string }>(
    "SELECT balance_cents FROM accounts WHERE id = $1",
    [accountId]
  );
  return BigInt(result.rows[0]?.balance_cents ?? "0");
}

async function createDemoUser(appPool: Pool): Promise<{
  userId: string;
  availableAccountId: string;
  reservedAccountId: string;
}> {
  const userId = randomUUID();
  const availableAccountId = randomUUID();
  const reservedAccountId = randomUUID();

  await appPool.query("INSERT INTO users (id, handle) VALUES ($1, $2)", [
    userId,
    `demo_${userId.replace(/-/g, "").slice(0, 20)}`,
  ]);
  await appPool.query(
    `UPDATE user_profiles
        SET kyc_status = 'verified', kyc_verified_at = clock_timestamp()
      WHERE user_id = $1`,
    [userId]
  );
  await appPool.query(
    `INSERT INTO accounts (id, account_type, user_id)
     VALUES ($1, 'user_cash_available', $2),
            ($3, 'user_cash_reserved', $2)`,
    [availableAccountId, userId, reservedAccountId]
  );

  return { userId, availableAccountId, reservedAccountId };
}

async function faucetGrant(
  appPool: Pool,
  accountId: string,
  amountCents: bigint,
  idempotencyKey: string
): Promise<LedgerResult> {
  return postLedgerTransaction(appPool, {
    actorId: SYSTEM_USER_ID,
    idempotencyKey,
    operation: "faucet.grant",
    path: "/v1/ledger/faucet-grants",
    txType: "faucet_grant",
    currency: "PLAY",
    entries: [
      { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -amountCents },
      { accountId, amountCents },
    ],
  });
}

/**
 * Insert an unbalanced transaction with raw SQL. The deferred constraint
 * trigger must reject it at COMMIT.
 */
async function attemptRawUnbalancedTransaction(
  appPool: Pool,
  availableAccountId: string
): Promise<void> {
  const client = await appPool.connect();
  const key = `demo-unbalanced-${randomUUID()}`;

  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO idempotency_keys (actor_id, idempotency_key, request_hash)
       VALUES ($1, $2, 'demo-unbalanced')`,
      [SYSTEM_USER_ID, key]
    );

    const transaction = await client.query<{ id: string }>(
      `INSERT INTO ledger_transactions (tx_type, currency, actor_id)
       VALUES ('faucet_grant', 'PLAY', $1)
       RETURNING id`,
      [SYSTEM_USER_ID]
    );
    const transactionId = transaction.rows[0]?.id;
    if (!transactionId) {
      throw new Error("raw transaction insert returned no id");
    }

    await client.query(
      `INSERT INTO ledger_entries (transaction_id, account_id, currency, amount_cents)
       VALUES ($1, $2, 'PLAY', -1000),
              ($1, $3, 'PLAY', 999)`,
      [transactionId, SYSTEM_FAUCET_ACCOUNT_ID, availableAccountId]
    );

    await client.query(
      `UPDATE idempotency_keys
          SET response_status = 201,
              response_body = '{}'::jsonb,
              transaction_id = $3,
              completed_at = now()
        WHERE actor_id = $1 AND idempotency_key = $2`,
      [SYSTEM_USER_ID, key, transactionId]
    );

    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // COMMIT failure already ended the transaction.
    }
    throw error;
  } finally {
    client.release();
  }
}

function runTestSuite(): void {
  console.log("\n=== 1. Test suite ===\n");
  const result = spawnSync("npm test", {
    stdio: "inherit",
    shell: true,
  });
  if (result.status !== 0) {
    console.error("\nTest suite failed; refusing to continue the demo.");
    process.exit(result.status ?? 1);
  }
  pass("test suite passed");
}

async function main(): Promise<void> {
  runTestSuite();

  console.log("\n=== 2. Reset and seed a clean demo ledger ===\n");
  await resetDatabase(ownerDatabaseUrl);
  await runMigrations(ownerDatabaseUrl);

  const ownerPool = createPool(ownerDatabaseUrl, "praxis-demo-owner");
  const appPool = createPool(appDatabaseUrl, "praxis-demo-app");

  try {
    const user = await createDemoUser(appPool);
    const grantKey = randomUUID();
    const grant = await faucetGrant(appPool, user.availableAccountId, 10_000n, grantKey);

    const reserve = await postLedgerTransaction(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: randomUUID(),
      operation: "order.reserve",
      path: "/v1/orders/reserve",
      txType: "order_reserve",
      currency: "PLAY",
      entries: [
        { accountId: user.availableAccountId, amountCents: -2_500n },
        { accountId: user.reservedAccountId, amountCents: 2_500n },
      ],
    });

    await reverseLedgerTransaction(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: randomUUID(),
      operation: "ledger.reverse",
      path: "/v1/ledger/reversals",
      transactionId: reserve.transactionId,
    });

    const startingBalance = await balanceOf(appPool, user.availableAccountId);
    pass(
      `posted grant ${grant.transactionId.slice(0, 8)}…, reserve, and exact reversal; available balance = ${startingBalance} cents`
    );

    console.log("\n=== 3. Tampering attempts (each must fail) ===\n");

    await expectFailure("direct balance UPDATE by app role", () =>
      appPool.query(
        "UPDATE accounts SET balance_cents = balance_cents + 1_000_000 WHERE id = $1",
        [user.availableAccountId]
      )
    );
    check(
      (await balanceOf(appPool, user.availableAccountId)) === startingBalance,
      "balance unchanged after failed direct UPDATE"
    );

    await expectFailure("DELETE ledger entry by app role", () =>
      appPool.query("DELETE FROM ledger_entries WHERE transaction_id = $1", [
        reserve.transactionId,
      ])
    );
    await expectFailure("DELETE ledger entry by owner (append-only trigger)", () =>
      ownerPool.query("DELETE FROM ledger_entries WHERE transaction_id = $1", [
        reserve.transactionId,
      ])
    );
    const entryCount = await appPool.query(
      "SELECT 1 FROM ledger_entries WHERE transaction_id = $1",
      [reserve.transactionId]
    );
    check(entryCount.rowCount === 2, "the two original entries still exist");

    await expectFailure("unbalanced transaction at COMMIT", () =>
      attemptRawUnbalancedTransaction(appPool, user.availableAccountId)
    );

    await expectFailure("idempotency key reuse with a different amount", () =>
      faucetGrant(appPool, user.availableAccountId, 10_001n, grantKey)
    );

    const replay = await faucetGrant(appPool, user.availableAccountId, 10_000n, grantKey);
    check(replay.replayed && replay.transactionId === grant.transactionId, "exact replay returned the original transaction");
    check(
      (await balanceOf(appPool, user.availableAccountId)) === startingBalance,
      "exact replay did not double-apply the grant"
    );

    console.log("\n=== 4. Reconciliation ===\n");
    const report = await reconcile(appPool);
    if (report.ok) {
      pass(
        `reconciliation found zero mismatches across ${report.accountsChecked} accounts, ${report.entriesChecked} entries, and ${report.transactionsChecked} transactions`
      );
    } else {
      fail(`reconciliation found problems: ${JSON.stringify(report)}`);
    }

    console.log(
      failures === 0
        ? "\nDEMO PASSED: every tampering attempt was rejected and reconciliation is clean."
        : `\nDEMO FAILED: ${failures} check(s) failed.`
    );
  } finally {
    await appPool.end();
    await ownerPool.end();
  }

  if (failures > 0) {
    process.exitCode = 1;
  }
}

await main();
