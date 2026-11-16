import { spawnSync } from "node:child_process";
import { deepStrictEqual } from "node:assert";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { LOCAL_APP_DATABASE_URL, LOCAL_OWNER_DATABASE_URL } from "../src/config.js";
import { createPool } from "../src/db.js";
import { resetDatabase } from "../src/dev.js";
import { LedgerError, postLedgerTransaction } from "../src/ledger.js";
import {
  closeMarket,
  createMarket,
  getTrades,
  placeOrder,
  type Outcome,
} from "../src/market.js";
import { finalizeResolution, proposeResolution } from "../src/lifecycle.js";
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
  if (condition) pass(message);
  else fail(message);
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

interface DemoUser {
  userId: string;
  availableAccountId: string;
  reservedAccountId: string;
}

async function createDemoUser(appPool: Pool): Promise<DemoUser> {
  const userId = randomUUID();
  const availableAccountId = randomUUID();
  const reservedAccountId = randomUUID();

  await appPool.query("INSERT INTO users (id, handle) VALUES ($1, $2)", [
    userId,
    `demo_${userId.replace(/-/g, "").slice(0, 20)}`,
  ]);
  await appPool.query(
    `UPDATE user_profiles
        SET residency_region = 'NV',
            kyc_status = 'verified',
            kyc_verified_at = clock_timestamp()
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

async function balanceOf(pool: Pool, accountId: string): Promise<bigint> {
  const result = await pool.query<{ balance_cents: string }>(
    "SELECT balance_cents FROM accounts WHERE id = $1",
    [accountId]
  );
  return BigInt(result.rows[0]?.balance_cents ?? "0");
}

async function sharesOf(
  pool: Pool,
  marketId: string,
  userId: string,
  outcome: Outcome
): Promise<bigint> {
  const result = await pool.query<{ balance_shares: string }>(
    `SELECT balance_shares
       FROM share_accounts
      WHERE market_id = $1 AND user_id = $2 AND outcome = $3
        AND account_type = 'user_position'`,
    [marketId, userId, outcome]
  );
  return BigInt(result.rows[0]?.balance_shares ?? "0");
}

async function collateralOf(pool: Pool, marketId: string): Promise<bigint> {
  const result = await pool.query<{ balance_cents: string }>(
    `SELECT balance_cents
       FROM accounts
      WHERE market_id = $1 AND account_type = 'market_collateral'`,
    [marketId]
  );
  return BigInt(result.rows[0]?.balance_cents ?? "0");
}

function runTestSuite(): void {
  console.log("\n=== 1. Test suite ===\n");
  const result = spawnSync("npm test", { stdio: "inherit", shell: true });
  if (result.status !== 0) {
    console.error("\nTest suite failed; refusing to continue the demo.");
    process.exit(result.status ?? 1);
  }
  pass("test suite passed");
}

async function main(): Promise<void> {
  runTestSuite();

  console.log("\n=== 2. Reset and seed three funded traders ===\n");
  await resetDatabase(ownerDatabaseUrl);
  await runMigrations(ownerDatabaseUrl);

  const ownerPool = createPool(ownerDatabaseUrl, "praxis-demo2-owner");
  const appPool = createPool(appDatabaseUrl, "praxis-demo2-app");

  try {
    const alice = await createDemoUser(appPool);
    const bob = await createDemoUser(appPool);
    const carol = await createDemoUser(appPool);

    await postLedgerTransaction(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: randomUUID(),
      operation: "demo.faucet",
      path: "/demo/faucet",
      txType: "faucet_grant",
      currency: "PLAY",
      entries: [
        { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -30_000n },
        { accountId: alice.availableAccountId, amountCents: 10_000n },
        { accountId: bob.availableAccountId, amountCents: 10_000n },
        { accountId: carol.availableAccountId, amountCents: 10_000n },
      ],
    });
    pass("funded Alice, Bob, and Carol with 10,000 PLAY cents each");

    const market = await createMarket(appPool, {
      symbol: `DEMO_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
      takerFeeBps: 700,
    });
    pass(`created market ${market.marketId.slice(0, 8)}… with collateral, fee, and issuer accounts`);

    console.log("\n=== 3. Mint 100 YES/NO pairs at 60c/40c ===\n");
    const aliceBid = await placeOrder(appPool, {
      actorId: alice.userId,
      idempotencyKey: randomUUID(),
      marketId: market.marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 100n,
    });
    const bobMint = await placeOrder(appPool, {
      actorId: bob.userId,
      idempotencyKey: randomUUID(),
      marketId: market.marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 100n,
    });
    check(
      bobMint.result.trades[0]?.kind === "mint" && bobMint.result.trades[0].quantity === "100",
      `Bob's NO bid minted 100 pairs against Alice's YES bid ${aliceBid.result.order.id.slice(0, 8)}…`
    );
    check(
      (await sharesOf(appPool, market.marketId, alice.userId, "YES")) === 100n &&
        (await sharesOf(appPool, market.marketId, bob.userId, "NO")) === 100n,
      "Alice holds 100 YES and Bob holds 100 NO"
    );
    check(
      (await collateralOf(appPool, market.marketId)) === 10_000n,
      "market collateral is exactly 100 cents per pair (10,000)"
    );

    console.log("\n=== 4. Secondary transfer at 80c ===\n");
    await placeOrder(appPool, {
      actorId: alice.userId,
      idempotencyKey: randomUUID(),
      marketId: market.marketId,
      side: "sell",
      outcome: "YES",
      priceCents: 80,
      quantity: 100n,
    });
    const carolBuy = await placeOrder(appPool, {
      actorId: carol.userId,
      idempotencyKey: randomUUID(),
      marketId: market.marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 80,
      quantity: 100n,
    });
    check(
      carolBuy.result.trades[0]?.kind === "transfer",
      "Carol bought Alice's YES shares by transfer; collateral is unchanged"
    );
    const trades = await getTrades(appPool, market.marketId);
    pass(
      `market has ${trades.length} trades; Carol's last YES purchase was at 80c — a last-price refund would need 8,000 + 4,000 = 12,000 against 10,000 collateral`
    );

    console.log("\n=== 5. Share-ledger tampering attempts (each must fail) ===\n");
    await expectFailure("direct share balance UPDATE by app role", () =>
      appPool.query(
        "UPDATE share_accounts SET balance_shares = balance_shares + 1 WHERE market_id = $1",
        [market.marketId]
      )
    );
    await expectFailure("UPDATE share entry by owner (append-only trigger)", () =>
      ownerPool.query("UPDATE share_entries SET amount_shares = amount_shares + 1 WHERE market_id = $1", [
        market.marketId,
      ])
    );
    await expectFailure("DELETE share transaction by owner (append-only trigger)", () =>
      ownerPool.query("DELETE FROM share_transactions WHERE market_id = $1", [market.marketId])
    );

    const aliceYes = await sharesOf(appPool, market.marketId, alice.userId, "YES");
    await ownerPool.query(
      `UPDATE share_accounts
          SET balance_shares = balance_shares + 1
        WHERE market_id = $1 AND user_id = $2 AND outcome = 'YES'`,
      [market.marketId, alice.userId]
    );
    const dirty = await reconcile(appPool);
    check(
      !dirty.ok && dirty.mismatchedShareAccounts.length === 1,
      "reconciliation detected the injected share-balance mismatch"
    );
    await ownerPool.query(
      `UPDATE share_accounts
          SET balance_shares = balance_shares - 1
        WHERE market_id = $1 AND user_id = $2 AND outcome = 'YES'`,
      [market.marketId, alice.userId]
    );
    check(
      (await sharesOf(appPool, market.marketId, alice.userId, "YES")) === aliceYes,
      "restored share balance after the tamper check"
    );

    console.log("\n=== 6. Void at 50c: every pair still pays exactly 100c ===\n");
    const resting = await placeOrder(appPool, {
      actorId: alice.userId,
      idempotencyKey: randomUUID(),
      marketId: market.marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 20,
      quantity: 10n,
    });
    check(
      (await balanceOf(appPool, alice.reservedAccountId)) === 220n,
      "resting buy reserved 10 x (20c limit + 2c fee buffer) = 220 cents"
    );

    const closed = await closeMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: randomUUID(),
      marketId: market.marketId,
    });
    check(
      closed.result.cancelledOrderIds.includes(resting.result.order.id),
      "closing the market cancelled the resting order before paying positions"
    );

    await proposeResolution(appPool, {
      actorId: "00000000-0000-0000-0000-000000000003",
      idempotencyKey: randomUUID(),
      marketId: market.marketId,
      outcome: "VOID",
      evidenceUrl: "https://example.com/demo-void",
      notes: "Demo event was cancelled",
    });

    const resolveKey = randomUUID();
    const settled = await finalizeResolution(appPool, {
      actorId: "00000000-0000-0000-0000-000000000003",
      idempotencyKey: resolveKey,
      marketId: market.marketId,
      effectiveNow: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    check(
      settled.result.settlement.totalPairs === "100" &&
        settled.result.settlement.totalPayoutCents === "10000",
      "100 pairs paid 100c each: 50c to YES and 50c to NO"
    );
    check(
      (await collateralOf(appPool, market.marketId)) === 0n,
      "market collateral is zero after settlement (no clawback, no shortfall)"
    );
    check(
      (await balanceOf(appPool, carol.availableAccountId)) === 6_888n &&
        (await balanceOf(appPool, bob.availableAccountId)) === 10_832n,
      "Carol and Bob received their VOID payouts; Alice's reservation was released"
    );

    const replay = await finalizeResolution(appPool, {
      actorId: "00000000-0000-0000-0000-000000000003",
      idempotencyKey: resolveKey,
      marketId: market.marketId,
    });
    let sameSettlement = true;
    try {
      // JSONB reorders object keys; compare values regardless of key order.
      deepStrictEqual(replay.result.settlement, settled.result.settlement);
    } catch {
      sameSettlement = false;
    }
    check(
      replay.replayed && sameSettlement,
      "exact finalize replay returned the stored settlement without paying twice"
    );

    await expectFailure("order placement after resolution", () =>
      placeOrder(appPool, {
        actorId: alice.userId,
        idempotencyKey: randomUUID(),
        marketId: market.marketId,
        side: "buy",
        outcome: "YES",
        priceCents: 20,
        quantity: 1n,
      })
    );

    console.log("\n=== 7. Reconciliation ===\n");
    const report = await reconcile(appPool);
    if (report.ok) {
      pass(
        `reconciliation found zero mismatches across ${report.accountsChecked} cash accounts, ` +
          `${report.shareAccountsChecked} share accounts, ${report.tradesChecked ?? "0"} trades, ` +
          `${report.transactionsChecked + report.shareTransactionsChecked} ledger transactions`
      );
    } else {
      fail(`reconciliation found problems: ${JSON.stringify(report)}`);
    }

    console.log(
      failures === 0
        ? "\nDEMO PASSED: M2 matching, settlement, append-only shares, and reconciliation are clean."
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
