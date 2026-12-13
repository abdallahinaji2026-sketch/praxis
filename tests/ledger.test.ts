import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AccountNotFoundError,
  IdempotencyConflictError,
  InsufficientFundsError,
  ReversalMismatchError,
  ReversalOfReversalError,
  ReversalWouldNegativeBalanceError,
  TransactionAlreadyReversedError,
  ValidationError,
  getAccountBalance,
  postLedgerTransaction,
  reverseLedgerTransaction,
  type LedgerResult,
} from "../src/ledger.js";
import { reconcile } from "../src/reconcile.js";
import { buildServer } from "../src/server.js";
import {
  SYSTEM_FAUCET_ACCOUNT_ID,
  SYSTEM_USER_ID,
  bearerHeaders,
  createUser,
  insertRawLedgerTransaction,
  issueTestToken,
  readBalance,
  resetAndMigrate,
  getTestDatabaseUrls,
  type TestUser,
  cleanupTestDatabase,
} from "./helpers.js";

let ownerPool: Pool;
let appPool: Pool;

beforeAll(async () => {
  await resetAndMigrate();
  const dbUrls = getTestDatabaseUrls();
  ownerPool = new Pool({ connectionString: dbUrls.ownerDatabaseUrl, max: 30 });
  appPool = new Pool({ connectionString: dbUrls.appDatabaseUrl, max: 30 });
}, 180_000);

afterAll(async () => {
  await Promise.all([ownerPool?.end(), appPool?.end()]);
  await cleanupTestDatabase();
});

async function grant(
  accountId: string,
  amountCents: bigint,
  options: {
    key?: string;
    actorId?: string;
    operation?: string;
    path?: string;
    accountIdsOrder?: "normal" | "reversed";
  } = {}
): Promise<LedgerResult> {
  const entries = [
    { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -amountCents },
    { accountId, amountCents },
  ];
  if (options.accountIdsOrder === "reversed") {
    entries.reverse();
  }

  return postLedgerTransaction(appPool, {
    actorId: options.actorId ?? SYSTEM_USER_ID,
    idempotencyKey: options.key ?? randomUUID(),
    operation: options.operation ?? "faucet.grant",
    path: options.path ?? "/tests/faucet-grants",
    txType: "faucet_grant",
    currency: "PLAY",
    entries,
  });
}

async function reserve(
  user: TestUser,
  amountCents: bigint,
  key: string = randomUUID()
): Promise<LedgerResult> {
  return postLedgerTransaction(appPool, {
    actorId: SYSTEM_USER_ID,
    idempotencyKey: key,
    operation: "order.reserve",
    path: "/tests/reservations",
    txType: "order_reserve",
    currency: "PLAY",
    entries: [
      { accountId: user.availableAccountId, amountCents: -amountCents },
      { accountId: user.reservedAccountId, amountCents },
    ],
  });
}

async function release(
  user: TestUser,
  amountCents: bigint,
  key: string = randomUUID()
): Promise<LedgerResult> {
  return postLedgerTransaction(appPool, {
    actorId: SYSTEM_USER_ID,
    idempotencyKey: key,
    operation: "order.release",
    path: "/tests/reservations",
    txType: "order_release",
    currency: "PLAY",
    entries: [
      { accountId: user.availableAccountId, amountCents },
      { accountId: user.reservedAccountId, amountCents: -amountCents },
    ],
  });
}

async function idempotencyCount(actorId: string, key: string): Promise<number> {
  const result = await appPool.query(
    "SELECT 1 FROM idempotency_keys WHERE actor_id = $1 AND idempotency_key = $2",
    [actorId, key]
  );
  return result.rowCount ?? 0;
}

async function expectPgFailure(
  operation: Promise<unknown>,
  expected: { code: string; constraint?: string }
): Promise<void> {
  let error: unknown;
  try {
    await operation;
  } catch (caught) {
    error = caught;
  }

  expect(error, "expected the database to reject this operation").toBeDefined();
  expect((error as { code?: string }).code).toBe(expected.code);
  if (expected.constraint) {
    expect((error as { constraint?: string }).constraint).toBe(expected.constraint);
  }
}

async function entriesFor(transactionId: string): Promise<Array<{ accountId: string; amountCents: bigint }>> {
  const result = await appPool.query<{ account_id: string; amount_cents: string }>(
    `SELECT account_id, amount_cents
       FROM ledger_entries
      WHERE transaction_id = $1
      ORDER BY account_id`,
    [transactionId]
  );
  return result.rows.map((row) => ({
    accountId: row.account_id,
    amountCents: BigInt(row.amount_cents),
  }));
}

describe("schema, currency, and seed", () => {
  it("seeds a bot system user and a play-money faucet, and only PLAY exists", async () => {
    const system = await appPool.query<{ handle: string; is_bot: boolean }>(
      "SELECT handle, is_bot FROM users WHERE id = $1",
      [SYSTEM_USER_ID]
    );
    expect(system.rows[0]).toEqual({ handle: "system", is_bot: true });

    const faucet = await appPool.query<{ account_type: string; balance_cents: string }>(
      "SELECT account_type, balance_cents FROM accounts WHERE id = $1",
      [SYSTEM_FAUCET_ACCOUNT_ID]
    );
    expect(faucet.rows[0]?.account_type).toBe("system_faucet");
    expect(BigInt(faucet.rows[0]?.balance_cents ?? "0")).toBe(0n);

    const currencies = await appPool.query<{ values: string }>(
      "SELECT enum_range(NULL::currency)::text AS values"
    );
    expect(currencies.rows[0]?.values).toBe("{PLAY}");
  });

  it("supports separate per-market fee and collateral accounts", async () => {
    const marketId = randomUUID();
    const feeAccountId = randomUUID();
    const collateralAccountId = randomUUID();

    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("INSERT INTO markets (id, symbol) VALUES ($1, $2)", [
        marketId,
        `MKT_${marketId.replace(/-/g, "").slice(0, 16)}`,
      ]);
      await client.query(
        `INSERT INTO accounts (id, account_type, market_id)
         VALUES ($1, 'market_fees', $3),
                ($2, 'market_collateral', $3)`,
        [feeAccountId, collateralAccountId, marketId]
      );
      await client.query(
        `INSERT INTO share_accounts (account_type, market_id, outcome)
         VALUES ('market_issuer', $1, 'YES'), ('market_issuer', $1, 'NO')`,
        [marketId]
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const accounts = await appPool.query<{ account_type: string; market_id: string }>(
      "SELECT account_type, market_id FROM accounts WHERE id = ANY($1::uuid[]) ORDER BY account_type",
      [[feeAccountId, collateralAccountId]]
    );
    expect(accounts.rows).toEqual([
      { account_type: "market_collateral", market_id: marketId },
      { account_type: "market_fees", market_id: marketId },
    ]);

    await expect(
      appPool.query(
        "INSERT INTO accounts (id, account_type) VALUES ($1, 'market_fees')",
        [randomUUID()]
      )
    ).rejects.toMatchObject({ code: "23514", constraint: "accounts_shape" });
  });
});

describe("idempotent faucet grants", () => {
  it("posts once and replays the original result without double-applying", async () => {
    const user = await createUser(appPool);
    const key = randomUUID();

    const first = await grant(user.availableAccountId, 10_000n, { key });
    expect(first.replayed).toBe(false);
    expect(first.txType).toBe("faucet_grant");
    expect(first.currency).toBe("PLAY");
    expect(first.createdAt.endsWith("Z")).toBe(true);
    expect(first.entries.reduce((sum, entry) => sum + BigInt(entry.amountCents), 0n)).toBe(0n);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(10_000n);

    const replay = await grant(user.availableAccountId, 10_000n, { key });
    expect(replay.replayed).toBe(true);
    expect(replay.transactionId).toBe(first.transactionId);
    expect(replay.entries).toEqual(first.entries);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(10_000n);

    const completed = await appPool.query<{ completed_at: Date | null; request_hash: string }>(
      "SELECT completed_at, request_hash FROM idempotency_keys WHERE actor_id = $1 AND idempotency_key = $2",
      [SYSTEM_USER_ID, key]
    );
    expect(completed.rowCount).toBe(1);
    expect(completed.rows[0]?.completed_at).not.toBeNull();
    expect(completed.rows[0]?.request_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("scopes idempotency per actor", async () => {
    const user = await createUser(appPool);
    const otherActor = await createUser(appPool);
    const key = randomUUID();

    const systemGrant = await grant(user.availableAccountId, 700n, { key });
    const actorGrant = await grant(user.availableAccountId, 900n, {
      key,
      actorId: otherActor.userId,
    });

    expect(actorGrant.transactionId).not.toBe(systemGrant.transactionId);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(1_600n);
    expect(await idempotencyCount(SYSTEM_USER_ID, key)).toBe(1);
    expect(await idempotencyCount(otherActor.userId, key)).toBe(1);
  });

  it("rejects key reuse with a different amount, path, or operation", async () => {
    const user = await createUser(appPool);
    const key = randomUUID();
    const first = await grant(user.availableAccountId, 1_000n, { key });

    await expect(grant(user.availableAccountId, 2_000n, { key })).rejects.toBeInstanceOf(
      IdempotencyConflictError
    );
    await expect(
      grant(user.availableAccountId, 1_000n, { key, path: "/tests/other-path" })
    ).rejects.toBeInstanceOf(IdempotencyConflictError);
    await expect(
      grant(user.availableAccountId, 1_000n, { key, operation: "faucet.grant.v2" })
    ).rejects.toBeInstanceOf(IdempotencyConflictError);

    expect(await readBalance(appPool, user.availableAccountId)).toBe(1_000n);
    expect(await idempotencyCount(SYSTEM_USER_ID, key)).toBe(1);
    const replay = await grant(user.availableAccountId, 1_000n, { key });
    expect(replay.transactionId).toBe(first.transactionId);
  });

  it("canonicalizes entry order for the request hash", async () => {
    const user = await createUser(appPool);
    const key = randomUUID();

    const first = await grant(user.availableAccountId, 500n, { key });
    const replay = await grant(user.availableAccountId, 500n, {
      key,
      accountIdsOrder: "reversed",
    });

    expect(replay.replayed).toBe(true);
    expect(replay.transactionId).toBe(first.transactionId);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(500n);

    const caseReplay = await grant(user.availableAccountId.toUpperCase(), 500n, { key });
    expect(caseReplay.replayed).toBe(true);
    expect(caseReplay.transactionId).toBe(first.transactionId);
  });

  it("rolls back the idempotency row when a business rule fails, allowing a corrected retry", async () => {
    const user = await createUser(appPool);
    const key = randomUUID();

    await expect(reserve(user, 100n, key)).rejects.toBeInstanceOf(InsufficientFundsError);
    expect(await idempotencyCount(SYSTEM_USER_ID, key)).toBe(0);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(0n);

    await grant(user.availableAccountId, 100n);
    const retried = await reserve(user, 100n, key);
    expect(retried.replayed).toBe(false);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(0n);
    expect(await readBalance(appPool, user.reservedAccountId)).toBe(100n);
    expect(await idempotencyCount(SYSTEM_USER_ID, key)).toBe(1);
    await release(user, 100n);
  });

  it("rejects unbalanced, duplicate-account, single-entry, and non-PLAY requests", async () => {
    const user = await createUser(appPool);

    const base = {
      actorId: SYSTEM_USER_ID,
      operation: "ledger.post",
      path: "/tests/ledger",
      txType: "faucet_grant" as const,
      currency: "PLAY" as const,
    };

    await expect(
      postLedgerTransaction(appPool, {
        ...base,
        idempotencyKey: randomUUID(),
        entries: [
          { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -100n },
          { accountId: user.availableAccountId, amountCents: 99n },
        ],
      })
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      postLedgerTransaction(appPool, {
        ...base,
        idempotencyKey: randomUUID(),
        entries: [
          { accountId: user.availableAccountId, amountCents: 100n },
          { accountId: user.availableAccountId, amountCents: -100n },
        ],
      })
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      postLedgerTransaction(appPool, {
        ...base,
        idempotencyKey: randomUUID(),
        entries: [{ accountId: user.availableAccountId, amountCents: 100n }],
      })
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      postLedgerTransaction(appPool, {
        ...base,
        idempotencyKey: randomUUID(),
        currency: "USD" as "PLAY",
        entries: [
          { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -100n },
          { accountId: user.availableAccountId, amountCents: 100n },
        ],
      })
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      postLedgerTransaction(appPool, {
        ...base,
        idempotencyKey: randomUUID(),
        entries: [
          { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: 9_223_372_036_854_775_808n },
          { accountId: user.availableAccountId, amountCents: -9_223_372_036_854_775_808n },
        ],
      })
    ).rejects.toBeInstanceOf(ValidationError);

    expect(await readBalance(appPool, user.availableAccountId)).toBe(0n);
  });
});

describe("reversals", () => {
  it("posts the exact negation, restores balances, and replays safely", async () => {
    const user = await createUser(appPool);
    const funded = await grant(user.availableAccountId, 10_000n);
    const reserved = await reserve(user, 4_000n);

    const reversalKey = randomUUID();
    const reversal = await reverseLedgerTransaction(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: reversalKey,
      operation: "ledger.reverse",
      path: "/tests/reversals",
      transactionId: reserved.transactionId,
    });

    expect(reversal.txType).toBe("reversal");
    expect(reversal.reversesTransactionId).toBe(reserved.transactionId);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(10_000n);
    expect(await readBalance(appPool, user.reservedAccountId)).toBe(0n);

    const originalEntries = await entriesFor(reserved.transactionId);
    const reversalEntries = await entriesFor(reversal.transactionId);
    expect(reversalEntries).toEqual(
      originalEntries.map((entry) => ({
        accountId: entry.accountId,
        amountCents: -entry.amountCents,
      }))
    );

    const replay = await reverseLedgerTransaction(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: reversalKey,
      operation: "ledger.reverse",
      path: "/tests/reversals",
      transactionId: reserved.transactionId,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.transactionId).toBe(reversal.transactionId);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(10_000n);

    await expect(
      reverseLedgerTransaction(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: randomUUID(),
        operation: "ledger.reverse",
        path: "/tests/reversals",
        transactionId: reserved.transactionId,
      })
    ).rejects.toBeInstanceOf(TransactionAlreadyReversedError);

    await expect(
      reverseLedgerTransaction(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: randomUUID(),
        operation: "ledger.reverse",
        path: "/tests/reversals",
        transactionId: reversal.transactionId,
      })
    ).rejects.toBeInstanceOf(ReversalOfReversalError);

    expect(await readBalance(appPool, user.availableAccountId)).toBe(10_000n);
    expect(await readBalance(appPool, user.reservedAccountId)).toBe(0n);
    expect(funded.transactionId).not.toBe(reserved.transactionId);
  });

  it("rolls back the idempotency row when a deferred reversal check fails", async () => {
    const user = await createUser(appPool);
    const original = await grant(user.availableAccountId, 1_000n);
    const key = randomUUID();

    await expect(
      postLedgerTransaction(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: key,
        operation: "ledger.post",
        path: "/tests/ledger",
        txType: "reversal",
        currency: "PLAY",
        reversesTransactionId: original.transactionId,
        entries: [
          { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: 999n },
          { accountId: user.availableAccountId, amountCents: -999n },
        ],
      })
    ).rejects.toBeInstanceOf(ReversalMismatchError);

    expect(await idempotencyCount(SYSTEM_USER_ID, key)).toBe(0);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(1_000n);

    const retry = await reverseLedgerTransaction(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key,
      operation: "ledger.reverse",
      path: "/tests/reversals",
      transactionId: original.transactionId,
    });
    expect(retry.replayed).toBe(false);
    expect(retry.transactionId).not.toBe(original.transactionId);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(0n);
    expect(await idempotencyCount(SYSTEM_USER_ID, key)).toBe(1);
  });

  it("allows only one winner when two reversals race", async () => {
    const user = await createUser(appPool);
    const original = await grant(user.availableAccountId, 1_000n);

    const results = await Promise.allSettled([
      reverseLedgerTransaction(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: randomUUID(),
        operation: "ledger.reverse",
        path: "/tests/reversals",
        transactionId: original.transactionId,
      }),
      reverseLedgerTransaction(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: randomUUID(),
        operation: "ledger.reverse",
        path: "/tests/reversals",
        transactionId: original.transactionId,
      }),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected"
    );
    expect(rejected).toHaveLength(1);
    // The loser may discover the duplicate either through the reversal unique
    // constraint or by finding the balance already spent. Both are correct.
    expect(
      rejected[0]?.reason instanceof TransactionAlreadyReversedError ||
        rejected[0]?.reason instanceof ReversalWouldNegativeBalanceError
    ).toBe(true);

    const reversalRows = await appPool.query(
      "SELECT 1 FROM ledger_transactions WHERE reverses_transaction_id = $1",
      [original.transactionId]
    );
    expect(reversalRows.rowCount).toBe(1);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(0n);
  });

  it("fails atomically when a reversal would make an account negative", async () => {
    const user = await createUser(appPool);
    const original = await grant(user.availableAccountId, 100n);
    await reserve(user, 100n);

    const key = randomUUID();
    await expect(
      reverseLedgerTransaction(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: key,
        operation: "ledger.reverse",
        path: "/tests/reversals",
        transactionId: original.transactionId,
      })
    ).rejects.toBeInstanceOf(ReversalWouldNegativeBalanceError);

    expect(await idempotencyCount(SYSTEM_USER_ID, key)).toBe(0);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(0n);
    expect(await readBalance(appPool, user.reservedAccountId)).toBe(100n);

    const reversalCount = await appPool.query(
      "SELECT 1 FROM ledger_transactions WHERE reverses_transaction_id = $1",
      [original.transactionId]
    );
    expect(reversalCount.rowCount).toBe(0);
    await release(user, 100n);
  });

  it("rejects mismatched and reversal-of-reversal rows written directly in SQL", async () => {
    const user = await createUser(appPool);
    const original = await grant(user.availableAccountId, 1_000n);

    await expect(
      insertRawLedgerTransaction(ownerPool, {
        actorId: SYSTEM_USER_ID,
        txType: "reversal",
        reversesTransactionId: original.transactionId,
        entries: [
          { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: 999n },
          { accountId: user.availableAccountId, amountCents: -999n },
        ],
      })
    ).rejects.toMatchObject({ code: "23514", constraint: "reversal_entry_mismatch" });

    const reversal = await reverseLedgerTransaction(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: randomUUID(),
      operation: "ledger.reverse",
      path: "/tests/reversals",
      transactionId: original.transactionId,
    });

    await expect(
      insertRawLedgerTransaction(ownerPool, {
        actorId: SYSTEM_USER_ID,
        txType: "reversal",
        reversesTransactionId: reversal.transactionId,
        entries: [
          { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -1_000n },
          { accountId: user.availableAccountId, amountCents: 1_000n },
        ],
      })
    ).rejects.toMatchObject({ code: "23514", constraint: "reversal_of_reversal" });

    expect(await readBalance(appPool, user.availableAccountId)).toBe(0n);
  });
});

describe("database-level invariants", () => {
  it("rejects an unbalanced transaction at commit", async () => {
    const user = await createUser(appPool);

    await expect(
      insertRawLedgerTransaction(ownerPool, {
        actorId: user.userId,
        txType: "faucet_grant",
        entries: [
          { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -100n },
          { accountId: user.availableAccountId, amountCents: 99n },
        ],
      })
    ).rejects.toMatchObject({ code: "23514", constraint: "ledger_transaction_nonzero_sum" });

    const count = await appPool.query(
      "SELECT 1 FROM ledger_transactions WHERE actor_id = $1",
      [user.userId]
    );
    expect(count.rowCount).toBe(0);
  });

  it("rejects transactions with zero or one entry at commit", async () => {
    const user = await createUser(appPool);

    await expect(
      insertRawLedgerTransaction(ownerPool, {
        actorId: user.userId,
        txType: "faucet_grant",
        entries: [],
      })
    ).rejects.toMatchObject({ code: "23514", constraint: "ledger_transaction_min_entries" });

    await expect(
      insertRawLedgerTransaction(ownerPool, {
        actorId: user.userId,
        txType: "faucet_grant",
        entries: [{ accountId: user.availableAccountId, amountCents: 100n }],
      })
    ).rejects.toMatchObject({ code: "23514", constraint: "ledger_transaction_min_entries" });

    const count = await appPool.query(
      "SELECT 1 FROM ledger_transactions WHERE actor_id = $1",
      [user.userId]
    );
    expect(count.rowCount).toBe(0);
  });

  it("enforces non-negative balances in the database itself", async () => {
    const user = await createUser(appPool);

    await expect(
      insertRawLedgerTransaction(ownerPool, {
        actorId: user.userId,
        txType: "faucet_grant",
        entries: [
          { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: 100n },
          { accountId: user.availableAccountId, amountCents: -100n },
        ],
      })
    ).rejects.toMatchObject({ code: "23514", constraint: "accounts_nonnegative" });

    expect(await readBalance(appPool, user.availableAccountId)).toBe(0n);
  });

  it("rejects a balanced transaction without a completed idempotency record", async () => {
    const user = await createUser(appPool);

    await expect(
      insertRawLedgerTransaction(ownerPool, {
        actorId: user.userId,
        txType: "faucet_grant",
        withIdempotency: false,
        entries: [
          { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -100n },
          { accountId: user.availableAccountId, amountCents: 100n },
        ],
      })
    ).rejects.toMatchObject({ code: "23514", constraint: "ledger_transaction_idempotency" });

    expect(await readBalance(appPool, user.availableAccountId)).toBe(0n);
  });

  it("blocks direct balance updates by the app role", async () => {
    const user = await createUser(appPool);
    await grant(user.availableAccountId, 500n);

    await expectPgFailure(
      appPool.query("UPDATE accounts SET balance_cents = balance_cents + 1 WHERE id = $1", [
        user.availableAccountId,
      ]),
      { code: "42501" }
    );

    expect(await readBalance(appPool, user.availableAccountId)).toBe(500n);
  });

  it("blocks app writes to the append-only ledger", async () => {
    const user = await createUser(appPool);
    const funded = await grant(user.availableAccountId, 500n);

    await expectPgFailure(
      appPool.query("DELETE FROM ledger_entries WHERE transaction_id = $1", [
        funded.transactionId,
      ]),
      { code: "42501" }
    );
    await expectPgFailure(
      appPool.query("UPDATE ledger_transactions SET tx_type = 'faucet_grant' WHERE id = $1", [
        funded.transactionId,
      ]),
      { code: "42501" }
    );

    const entryCount = await appPool.query(
      "SELECT 1 FROM ledger_entries WHERE transaction_id = $1",
      [funded.transactionId]
    );
    expect(entryCount.rowCount).toBe(2);
  });

  it("blocks even the owner from mutating committed ledger rows", async () => {
    const user = await createUser(appPool);
    const funded = await grant(user.availableAccountId, 500n);

    await expect(
      ownerPool.query("DELETE FROM ledger_entries WHERE transaction_id = $1", [
        funded.transactionId,
      ])
    ).rejects.toMatchObject({ code: "55000", constraint: "ledger_append_only" });

    await expect(
      ownerPool.query("UPDATE ledger_transactions SET created_at = now() WHERE id = $1", [
        funded.transactionId,
      ])
    ).rejects.toMatchObject({ code: "55000", constraint: "ledger_append_only" });

    await expect(
      ownerPool.query("DELETE FROM ledger_transactions WHERE id = $1", [funded.transactionId])
    ).rejects.toMatchObject({ code: "55000", constraint: "ledger_append_only" });

    await expect(ownerPool.query("TRUNCATE ledger_entries")).rejects.toMatchObject({
      code: "55000",
      constraint: "ledger_append_only",
    });

    expect(await readBalance(appPool, user.availableAccountId)).toBe(500n);
  });

  it("seals completed transactions against appended entries", async () => {
    const user = await createUser(appPool);
    const extraAccounts = await createUser(appPool);
    const funded = await grant(user.availableAccountId, 500n);

    await expect(
      appPool.query(
        `INSERT INTO ledger_entries (transaction_id, account_id, currency, amount_cents)
         VALUES ($1, $2, 'PLAY', 50),
                ($1, $3, 'PLAY', -50)`,
        [funded.transactionId, extraAccounts.availableAccountId, extraAccounts.reservedAccountId]
      )
    ).rejects.toMatchObject({
      code: "55000",
      constraint: "ledger_entry_transaction_closed",
    });

    const entryCount = await appPool.query(
      "SELECT 1 FROM ledger_entries WHERE transaction_id = $1",
      [funded.transactionId]
    );
    expect(entryCount.rowCount).toBe(2);
    expect(await readBalance(appPool, extraAccounts.availableAccountId)).toBe(0n);
    expect(await readBalance(appPool, extraAccounts.reservedAccountId)).toBe(0n);
  });

  it("uses the intended privilege and function-owner model", async () => {
    const functionOwner = await appPool.query<{ prosecdef: boolean; owner: string }>(
      `SELECT p.prosecdef, r.rolname AS owner
         FROM pg_proc p
         JOIN pg_roles r ON r.oid = p.proowner
        WHERE p.proname = 'apply_ledger_entry'`
    );
    expect(functionOwner.rows[0]).toEqual({
      prosecdef: true,
      owner: "praxis_ledger_writer",
    });

    const privileges = await appPool.query<{
      can_update_accounts: boolean;
      can_insert_balance: boolean;
      can_execute_lock: boolean;
    }>(`
      SELECT
        has_table_privilege('praxis_app', 'accounts', 'UPDATE') AS can_update_accounts,
        has_column_privilege('praxis_app', 'accounts', 'balance_cents', 'INSERT') AS can_insert_balance,
        has_function_privilege('praxis_app', 'lock_accounts(uuid[])', 'EXECUTE') AS can_execute_lock
    `);
    expect(privileges.rows[0]).toEqual({
      can_update_accounts: false,
      can_insert_balance: false,
      can_execute_lock: true,
    });
  });

  it("prevents the app from creating an account with a non-zero balance or locking directly", async () => {
    const user = await createUser(appPool);

    await expectPgFailure(
      appPool.query(
        `INSERT INTO accounts (id, account_type, user_id, currency, balance_cents)
         VALUES ($1, 'user_cash_available', $2, 'PLAY', 100)`,
        [randomUUID(), user.userId]
      ),
      { code: "42501" }
    );

    await expectPgFailure(
      appPool.query("SELECT * FROM accounts WHERE id = $1 FOR UPDATE", [
        user.availableAccountId,
      ]),
      { code: "42501" }
    );

    const locked = await appPool.query(
      "SELECT id, balance_cents FROM lock_accounts($1::uuid[])",
      [[user.availableAccountId]]
    );
    expect(locked.rowCount).toBe(1);
  });

  it("makes completed idempotency rows immutable", async () => {
    const user = await createUser(appPool);
    const key = randomUUID();
    await grant(user.availableAccountId, 250n, { key });

    await expect(
      appPool.query(
        "UPDATE idempotency_keys SET response_status = 500 WHERE actor_id = $1 AND idempotency_key = $2",
        [SYSTEM_USER_ID, key]
      )
    ).rejects.toMatchObject({ code: "55000", constraint: "idempotency_completed_immutable" });

    await expectPgFailure(
      appPool.query(
        "DELETE FROM idempotency_keys WHERE actor_id = $1 AND idempotency_key = $2",
        [SYSTEM_USER_ID, key]
      ),
      { code: "42501" }
    );

    await expect(
      ownerPool.query(
        "UPDATE idempotency_keys SET completed_at = now() WHERE actor_id = $1 AND idempotency_key = $2",
        [SYSTEM_USER_ID, key]
      )
    ).rejects.toMatchObject({ code: "55000", constraint: "idempotency_completed_immutable" });

    await expect(
      ownerPool.query(
        "DELETE FROM idempotency_keys WHERE actor_id = $1 AND idempotency_key = $2",
        [SYSTEM_USER_ID, key]
      )
    ).rejects.toMatchObject({ code: "55000", constraint: "idempotency_completed_immutable" });

    const replay = await grant(user.availableAccountId, 250n, { key });
    expect(replay.replayed).toBe(true);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(250n);
  });
});

describe("concurrency", () => {
  it("applies exactly once for 100 concurrent requests with the same key", async () => {
    const user = await createUser(appPool);
    const key = randomUUID();

    const results = await Promise.all(
      Array.from({ length: 100 }, () => grant(user.availableAccountId, 1n, { key }))
    );

    const transactionIds = new Set(results.map((result) => result.transactionId));
    expect(transactionIds.size).toBe(1);
    expect(results.filter((result) => !result.replayed)).toHaveLength(1);
    expect(results.filter((result) => result.replayed)).toHaveLength(99);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(1n);

    const idempotency = await appPool.query(
      "SELECT 1 FROM idempotency_keys WHERE actor_id = $1 AND idempotency_key = $2",
      [SYSTEM_USER_ID, key]
    );
    expect(idempotency.rowCount).toBe(1);
  });

  it("serializes 100 distinct grants without losing cents", async () => {
    const user = await createUser(appPool);

    const results = await Promise.all(
      Array.from({ length: 100 }, () => grant(user.availableAccountId, 1n))
    );

    expect(new Set(results.map((result) => result.transactionId)).size).toBe(100);
    expect(await readBalance(appPool, user.availableAccountId)).toBe(100n);
  });
});

describe("HTTP API", () => {
  it("returns string cents and replays through Fastify", async () => {
    const user = await createUser(appPool);
    const token = await issueTestToken(appPool, user.userId);
    const authHeaders = bearerHeaders(token);
    const key = randomUUID();
    const server = buildServer({ pool: appPool });

    try {
      const first = await server.inject({
        method: "POST",
        url: "/v1/ledger/faucet-grants",
        headers: { ...authHeaders, "idempotency-key": key },
        payload: { userId: user.userId, amountCents: "10000" },
      });
      expect(first.statusCode).toBe(201);
      const firstBody = first.json() as LedgerResult;
      expect(firstBody.entries.every((entry) => typeof entry.amountCents === "string")).toBe(true);
      expect(firstBody.entries.reduce((sum, entry) => sum + BigInt(entry.amountCents), 0n)).toBe(0n);

      const replay = await server.inject({
        method: "POST",
        url: "/v1/ledger/faucet-grants",
        headers: { ...authHeaders, "idempotency-key": key },
        payload: { userId: user.userId, amountCents: "10000" },
      });
      expect(replay.statusCode).toBe(200);
      expect((replay.json() as LedgerResult).transactionId).toBe(firstBody.transactionId);

      const conflict = await server.inject({
        method: "POST",
        url: "/v1/ledger/faucet-grants",
        headers: { ...authHeaders, "idempotency-key": key },
        payload: { userId: user.userId, amountCents: "9999" },
      });
      expect(conflict.statusCode).toBe(409);
      expect((conflict.json() as { error: string }).error).toBe("idempotency_conflict");

      const balance = await server.inject({
        method: "GET",
        url: `/v1/accounts/${user.availableAccountId}/balance`,
        headers: authHeaders,
      });
      expect(balance.statusCode).toBe(200);
      expect((balance.json() as { balanceCents: string }).balanceCents).toBe("10000");
    } finally {
      await server.close();
    }
  });
});

describe("reconciliation", () => {
  it("reports zero mismatches across the whole ledger", async () => {
    const report = await reconcile(appPool);
    expect(report.ok).toBe(true);
    expect(report.mismatchedAccounts).toEqual([]);
    expect(report.invalidTransactions).toEqual([]);
    expect(report.transactionsWithoutIdempotency).toEqual([]);
    expect(report.accountsChecked).toBeGreaterThan(0);
    expect(report.transactionsChecked).toBeGreaterThan(0);
  });

  it("detects a cached balance that no longer matches the entries", async () => {
    const user = await createUser(appPool);
    await grant(user.availableAccountId, 42n);

    await ownerPool.query(
      "UPDATE accounts SET balance_cents = balance_cents + 1 WHERE id = $1",
      [user.availableAccountId]
    );

    try {
      const tampered = await reconcile(appPool);
      expect(tampered.ok).toBe(false);
      expect(tampered.mismatchedAccounts).toHaveLength(1);
      expect(tampered.mismatchedAccounts[0]?.accountId).toBe(user.availableAccountId);
      expect(tampered.mismatchedAccounts[0]?.storedBalanceCents).toBe("43");
      expect(tampered.mismatchedAccounts[0]?.computedBalanceCents).toBe("42");
    } finally {
      await ownerPool.query(
        "UPDATE accounts SET balance_cents = balance_cents - 1 WHERE id = $1",
        [user.availableAccountId]
      );
    }

    const restored = await reconcile(appPool);
    expect(restored.ok).toBe(true);
    expect(restored.mismatchedAccounts).toEqual([]);
  });
});

describe("account lookup", () => {
  it("returns null or rejects for unknown ids", async () => {
    expect(await getAccountBalance(appPool, randomUUID())).toBeNull();
    await expect(getAccountBalance(appPool, "not-a-uuid")).rejects.toBeInstanceOf(ValidationError);
    await expect(
      postLedgerTransaction(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: randomUUID(),
        operation: "ledger.post",
        path: "/tests/ledger",
        txType: "faucet_grant",
        entries: [
          { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -1n },
          { accountId: randomUUID(), amountCents: 1n },
        ],
      })
    ).rejects.toBeInstanceOf(AccountNotFoundError);
  });
});
