import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cancelOrder,
  closeMarket,
  createMarket,
  getOrderBook,
  getPositions,
  getTrades,
  placeOrder,
  resolveMarket,
} from "../src/market.js";
import { InsufficientSharesError } from "../src/shareLedger.js";
import { reconcile } from "../src/reconcile.js";
import { MarketNotOpenError } from "../src/marketErrors.js";
import {
  SYSTEM_USER_ID,
  appDatabaseUrl,
  ownerDatabaseUrl,
  resetAndMigrate,
  type TestUser,
} from "./helpers.js";
import { createFundedUsers, snapshotMarket } from "./m2-helpers.js";

let ownerPool: Pool;
let appPool: Pool;

beforeAll(async () => {
  await resetAndMigrate();
  ownerPool = new Pool({ connectionString: ownerDatabaseUrl, max: 60 });
  appPool = new Pool({ connectionString: appDatabaseUrl, max: 60 });
});

afterAll(async () => {
  await ownerPool.end();
  await appPool.end();
});

async function makeMarket(takerFeeBps = 700): Promise<string> {
  const market = await createMarket(appPool, {
    symbol: `MKT_${randomUUID().replace(/-/g, "")}`,
    takerFeeBps,
  });
  return market.marketId;
}

async function fund(count: number, cashEach = 10_000n): Promise<TestUser[]> {
  return createFundedUsers(ownerPool, appPool, count, cashEach);
}

function key(): string {
  return randomUUID();
}

async function cash(pool: Pool, accountId: string): Promise<bigint> {
  const result = await pool.query<{ balance_cents: string }>(
    "SELECT balance_cents FROM accounts WHERE id = $1",
    [accountId]
  );
  return BigInt(result.rows[0]?.balance_cents ?? "0");
}

async function position(user: TestUser, marketId: string, outcome: "YES" | "NO"): Promise<bigint> {
  const result = await appPool.query<{ balance_shares: string }>(
    `SELECT balance_shares
       FROM share_accounts
      WHERE user_id = $1 AND market_id = $2 AND outcome = $3
        AND account_type = 'user_position'`,
    [user.userId, marketId, outcome]
  );
  return BigInt(result.rows[0]?.balance_shares ?? "0");
}

async function orderedQuantity(marketId: string, outcome: "YES" | "NO", side: "buy" | "sell"): Promise<bigint> {
  const result = await appPool.query<{ total: string }>(
    `SELECT COALESCE(SUM(remaining_quantity), 0)::text AS total
       FROM orders
      WHERE market_id = $1 AND outcome = $2 AND side = $3
        AND status IN ('open', 'partially_filled')`,
    [marketId, outcome, side]
  );
  return BigInt(result.rows[0]?.total ?? "0");
}

/**
 * Give a user YES shares by minting against a dedicated counterparty's NO
 * order. The user rests a YES bid, the counterparty takes it with a NO bid.
 */
async function seedYes(
  user: TestUser,
  marketId: string,
  quantity: bigint,
  priceCents: number
): Promise<TestUser> {
  const [counterparty] = await fund(1);
  await placeOrder(appPool, {
    actorId: user.userId,
    idempotencyKey: key(),
    marketId,
    side: "buy",
    outcome: "YES",
    priceCents,
    quantity,
  });
  await placeOrder(appPool, {
    actorId: counterparty!.userId,
    idempotencyKey: key(),
    marketId,
    side: "buy",
    outcome: "NO",
    priceCents: 100 - priceCents,
    quantity,
  });
  return counterparty!;
}

describe("market creation", () => {
  it("creates the cash and share accounts atomically and enforces completeness", async () => {
    const market = await createMarket(appPool, {
      symbol: `MKT_${randomUUID().replace(/-/g, "")}`,
      takerFeeBps: 700,
    });

    const cashAccounts = await appPool.query<{ account_type: string }>(
      `SELECT account_type
         FROM accounts
        WHERE market_id = $1
        ORDER BY account_type`,
      [market.marketId]
    );
    expect(cashAccounts.rows.map((row) => row.account_type)).toEqual([
      "market_collateral",
      "market_fees",
    ]);

    const issuerAccounts = await appPool.query<{ outcome: string }>(
      `SELECT outcome
         FROM share_accounts
        WHERE market_id = $1 AND account_type = 'market_issuer'
        ORDER BY outcome`,
      [market.marketId]
    );
    expect(issuerAccounts.rows.map((row) => row.outcome)).toEqual(["YES", "NO"]);

    const bookState = await appPool.query(
      "SELECT 1 FROM market_book_state WHERE market_id = $1",
      [market.marketId]
    );
    expect(bookState.rowCount).toBe(1);

    const symbol = await appPool.query<{ symbol: string }>(
      "SELECT symbol FROM markets WHERE id = $1",
      [market.marketId]
    );
    const duplicateSymbol = await createMarket(appPool, {
      symbol: symbol.rows[0]!.symbol,
      takerFeeBps: 700,
    }).catch((error: unknown) => error);
    expect(duplicateSymbol).toMatchObject({ code: "23505" });

    await expect(
      appPool.query("INSERT INTO markets (symbol) VALUES ($1)", [`ORPHAN_${randomUUID()}`])
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "market_accounts_incomplete",
    });

    const orphan = await appPool.query(
      "SELECT COUNT(*)::int AS count FROM markets WHERE symbol LIKE 'ORPHAN_%'"
    );
    expect(orphan.rows[0]?.count).toBe(0);
  });

  it("rolls back the market row when account creation cannot complete", async () => {
    const symbol = `MKT_${randomUUID().replace(/-/g, "")}`;
    // Insert only the market and its collateral account. The deferred
    // completeness check must reject the whole statement.
    await expect(
      appPool.query(
        `WITH m AS (
           INSERT INTO markets (symbol) VALUES ($1) RETURNING id
         )
         INSERT INTO accounts (account_type, market_id)
         SELECT 'market_collateral', id FROM m`,
        [symbol]
      )
    ).rejects.toMatchObject({ constraint: "market_accounts_incomplete" });

    const markets = await appPool.query(
      "SELECT COUNT(*)::int AS count FROM markets WHERE symbol = $1",
      [symbol]
    );
    expect(markets.rows[0]?.count).toBe(0);
  });
});

describe("limit orders, reservations, and matching", () => {
  it("breaks same-price time ties by numeric order sequence across 9/10", async () => {
    const [seller, counterparty, firstBuyer, secondBuyer] = await fund(4);
    const marketId = await makeMarket();

    // Give the seller two YES shares by minting a pair.
    await placeOrder(appPool, {
      actorId: seller!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 50,
      quantity: 2n,
    });
    await placeOrder(appPool, {
      actorId: counterparty!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 50,
      quantity: 2n,
    });

    // Force the next two orders to receive sequence 9 and 10. Ordering the
    // text form of those values would put "10" before "9"; price-time
    // priority must use the numeric BIGINT column.
    await ownerPool.query(
      "SELECT setval(pg_get_serial_sequence('orders', 'sequence'), 8, true)"
    );

    const first = await placeOrder(appPool, {
      actorId: firstBuyer!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 50,
      quantity: 1n,
    });
    const second = await placeOrder(appPool, {
      actorId: secondBuyer!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 50,
      quantity: 1n,
    });

    const sequences = await appPool.query<{ id: string; sequence: string }>(
      "SELECT id, sequence FROM orders WHERE id = ANY($1::uuid[]) ORDER BY orders.sequence",
      [[first.result.order.id, second.result.order.id]]
    );
    expect(sequences.rows).toEqual([
      { id: first.result.order.id, sequence: "9" },
      { id: second.result.order.id, sequence: "10" },
    ]);

    const fill = await placeOrder(appPool, {
      actorId: seller!.userId,
      idempotencyKey: key(),
      marketId,
      side: "sell",
      outcome: "YES",
      priceCents: 50,
      quantity: 2n,
    });

    expect(fill.result.trades.map((trade) => trade.makerOrderId)).toEqual([
      first.result.order.id,
      second.result.order.id,
    ]);
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("reserves cash on buy orders and shares on sell orders", async () => {
    const [alice] = await fund(1);
    const marketId = await makeMarket();

    const placed = await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 10n,
    });

    expect(placed.result.order.status).toBe("open");
    expect(placed.result.order.feeBps).toBe(700);
    // ceil(700 / 400) = 2 cents per share of worst-case taker fee.
    expect(placed.result.order.feeBufferCents).toBe(2);
    expect(placed.result.order.reservedCents).toBe("620");
    expect(await cash(appPool, alice!.availableAccountId)).toBe(9_380n);
    expect(await cash(appPool, alice!.reservedAccountId)).toBe(620n);

    await expect(
      placeOrder(appPool, {
        actorId: alice!.userId,
        idempotencyKey: key(),
        marketId,
        side: "sell",
        outcome: "YES",
        priceCents: 60,
        quantity: 10n,
      })
    ).rejects.toBeInstanceOf(InsufficientSharesError);

    const cancelled = await cancelOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      orderId: placed.result.order.id,
    });
    expect(cancelled.result.cancelled).toBe(true);
    expect(await cash(appPool, alice!.availableAccountId)).toBe(10_000n);
    expect(await cash(appPool, alice!.reservedAccountId)).toBe(0n);
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("matches a YES buy against a NO buy by minting a collateralized pair", async () => {
    const [alice, bob] = await fund(2);
    const marketId = await makeMarket();

    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 10n,
    });

    const minted = await placeOrder(appPool, {
      actorId: bob!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 10n,
    });

    expect(minted.result.order.status).toBe("filled");
    expect(minted.result.trades).toHaveLength(1);
    expect(minted.result.trades[0]?.kind).toBe("mint");
    expect(minted.result.trades[0]?.feeBps).toBe(700);
    // ceil(700 * 10 * 40 * 60 / 1,000,000) = 17
    expect(minted.result.trades[0]?.legs.find((leg) => leg.role === "taker")?.feeCents).toBe("17");

    expect(await position(alice!, marketId, "YES")).toBe(10n);
    expect(await position(bob!, marketId, "NO")).toBe(10n);
    expect(await cash(appPool, alice!.availableAccountId)).toBe(9_400n);
    expect(await cash(appPool, bob!.availableAccountId)).toBe(9_583n);

    const collateral = await appPool.query<{ balance_cents: string }>(
      `SELECT balance_cents FROM accounts
        WHERE market_id = $1 AND account_type = 'market_collateral'`,
      [marketId]
    );
    expect(BigInt(collateral.rows[0]?.balance_cents ?? "0")).toBe(1_000n);
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("trades a seller's shares through a transfer without changing collateral", async () => {
    const [alice] = await fund(1);
    const [carol] = await fund(1);
    const marketId = await makeMarket();

    const counterparty = await seedYes(alice!, marketId, 10n, 60);
    const collateralBefore = await appPool.query<{ balance_cents: string }>(
      `SELECT balance_cents FROM accounts
        WHERE market_id = $1 AND account_type = 'market_collateral'`,
      [marketId]
    );

    const sell = await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "sell",
      outcome: "YES",
      priceCents: 60,
      quantity: 5n,
    });
    expect(sell.result.order.reservedShares).toBe("5");
    expect(await position(alice!, marketId, "YES")).toBe(10n);

    const buy = await placeOrder(appPool, {
      actorId: carol!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 5n,
    });

    expect(buy.result.trades).toHaveLength(1);
    expect(buy.result.trades[0]?.kind).toBe("transfer");
    // ceil(700 * 5 * 60 * 40 / 1,000,000) = 9
    expect(buy.result.trades[0]?.legs.find((leg) => leg.role === "taker")?.feeCents).toBe("9");
    expect(await position(alice!, marketId, "YES")).toBe(5n);
    expect(await position(carol!, marketId, "YES")).toBe(5n);
    expect(await position(counterparty, marketId, "NO")).toBe(10n);

    const collateralAfter = await appPool.query<{ balance_cents: string }>(
      `SELECT balance_cents FROM accounts
        WHERE market_id = $1 AND account_type = 'market_collateral'`,
      [marketId]
    );
    expect(collateralAfter.rows[0]?.balance_cents).toBe(collateralBefore.rows[0]?.balance_cents);
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("fills best price first, then earliest sequence", async () => {
    const [s1, s2, buyer] = await fund(3);
    const marketId = await makeMarket();
    await seedYes(s1!, marketId, 10n, 50);
    await seedYes(s2!, marketId, 10n, 50);

    const firstAt61 = await placeOrder(appPool, {
      actorId: s1!.userId,
      idempotencyKey: key(),
      marketId,
      side: "sell",
      outcome: "YES",
      priceCents: 61,
      quantity: 5n,
    });
    const at60 = await placeOrder(appPool, {
      actorId: s1!.userId,
      idempotencyKey: key(),
      marketId,
      side: "sell",
      outcome: "YES",
      priceCents: 60,
      quantity: 5n,
    });
    const secondAt61 = await placeOrder(appPool, {
      actorId: s2!.userId,
      idempotencyKey: key(),
      marketId,
      side: "sell",
      outcome: "YES",
      priceCents: 61,
      quantity: 5n,
    });

    const fill = await placeOrder(appPool, {
      actorId: buyer!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 65,
      quantity: 8n,
    });

    expect(fill.result.trades).toHaveLength(2);
    expect(fill.result.trades[0]?.makerOrderId).toBe(at60.result.order.id);
    expect(fill.result.trades[0]?.quantity).toBe("5");
    expect(fill.result.trades[0]?.legs.find((leg) => leg.role === "taker")?.priceCents).toBe(60);
    expect(fill.result.trades[1]?.makerOrderId).toBe(firstAt61.result.order.id);
    expect(fill.result.trades[1]?.quantity).toBe("3");

    const statuses = await appPool.query<{ id: string; status: string; filled: string; remaining: string }>(
      `SELECT id, status::text AS status,
              filled_quantity::text AS filled,
              remaining_quantity::text AS remaining
         FROM orders
        WHERE market_id = $1 AND id = ANY($2::uuid[])
        ORDER BY sequence`,
      [marketId, [firstAt61.result.order.id, at60.result.order.id, secondAt61.result.order.id]]
    );
    expect(statuses.rows).toEqual([
      { id: firstAt61.result.order.id, status: "partially_filled", filled: "3", remaining: "2" },
      { id: at60.result.order.id, status: "filled", filled: "5", remaining: "0" },
      { id: secondAt61.result.order.id, status: "open", filled: "0", remaining: "5" },
    ]);
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("uses the taker fee snapshot stored at placement", async () => {
    const [alice, bob] = await fund(2);
    const marketId = await makeMarket(700);

    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 10n,
    });

    await ownerPool.query("UPDATE markets SET taker_fee_bps = 900 WHERE id = $1", [marketId]);

    const taker = await placeOrder(appPool, {
      actorId: bob!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 10n,
    });

    expect(taker.result.order.feeBps).toBe(900);
    expect(taker.result.order.feeBufferCents).toBe(3);
    expect(taker.result.trades[0]?.feeBps).toBe(900);
    // ceil(900 * 10 * 40 * 60 / 1,000,000) = 22
    expect(taker.result.trades[0]?.legs.find((leg) => leg.role === "taker")?.feeCents).toBe("22");
    expect(taker.result.trades[0]?.legs.find((leg) => leg.role === "maker")?.feeCents).toBe("0");
  });

  it("cancels a self-trade maker explicitly and keeps matching", async () => {
    const [alice, bob] = await fund(2);
    const marketId = await makeMarket();
    await seedYes(alice!, marketId, 5n, 50);
    await seedYes(bob!, marketId, 3n, 50);

    const resting = await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "sell",
      outcome: "YES",
      priceCents: 60,
      quantity: 5n,
    });

    const selfCross = await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 5n,
    });

    expect(selfCross.result.trades).toHaveLength(0);
    expect(selfCross.result.selfTradeCancellations).toEqual([resting.result.order.id]);
    expect(selfCross.result.order.status).toBe("open");

    const events = await appPool.query<{
      event_type: string;
      order_id: string;
      related_order_id: string;
      quantity: string;
    }>(
      `SELECT event_type::text AS event_type, order_id, related_order_id,
              quantity::text AS quantity
         FROM order_events
        WHERE market_id = $1 AND event_type = 'self_trade_cancelled'`,
      [marketId]
    );
    expect(events.rows).toEqual([
      {
        event_type: "self_trade_cancelled",
        order_id: resting.result.order.id,
        related_order_id: selfCross.result.order.id,
        quantity: "5",
      },
    ]);

    // The cancelled maker's shares are free again, and the surviving taker
    // bid can still be filled by another participant.
    const fill = await placeOrder(appPool, {
      actorId: bob!.userId,
      idempotencyKey: key(),
      marketId,
      side: "sell",
      outcome: "YES",
      priceCents: 60,
      quantity: 3n,
    });
    expect(fill.result.trades).toHaveLength(1);
    expect(fill.result.trades[0]?.makerOrderId).toBe(selfCross.result.order.id);
    // Alice kept her 5 seeded YES shares and bought 3 more from Bob.
    expect(await position(alice!, marketId, "YES")).toBe(8n);
    expect((await reconcile(appPool)).ok).toBe(true);
  });
});

describe("cancellation, closing, and idempotency", () => {
  it("replays place and cancel responses under the same key", async () => {
    const [alice] = await fund(1);
    const marketId = await makeMarket();
    const placementKey = key();

    const first = await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: placementKey,
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 55,
      quantity: 2n,
    });
    const replay = await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: placementKey,
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 55,
      quantity: 2n,
    });

    expect(first.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.result.order.id).toBe(first.result.order.id);
    const count = await appPool.query("SELECT COUNT(*)::int AS count FROM orders WHERE market_id = $1", [marketId]);
    expect(count.rows[0]?.count).toBe(1);

    const cancelKey = key();
    const cancelled = await cancelOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: cancelKey,
      orderId: first.result.order.id,
    });
    const cancelReplay = await cancelOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: cancelKey,
      orderId: first.result.order.id,
    });
    const otherKey = await cancelOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      orderId: first.result.order.id,
    });

    expect(cancelled.result.cancelled).toBe(true);
    expect(cancelReplay.replayed).toBe(true);
    expect(cancelReplay.result).toEqual(cancelled.result);
    expect(otherKey.result.cancelled).toBe(false);
    expect(await cash(appPool, alice!.availableAccountId)).toBe(10_000n);
  });

  it("serializes concurrent placement of the same idempotency key", async () => {
    const [alice] = await fund(1);
    const marketId = await makeMarket();
    const sharedKey = key();

    const [left, right] = await Promise.all([
      placeOrder(appPool, {
        actorId: alice!.userId,
        idempotencyKey: sharedKey,
        marketId,
        side: "buy",
        outcome: "YES",
        priceCents: 45,
        quantity: 4n,
      }),
      placeOrder(appPool, {
        actorId: alice!.userId,
        idempotencyKey: sharedKey,
        marketId,
        side: "buy",
        outcome: "YES",
        priceCents: 45,
        quantity: 4n,
      }),
    ]);

    expect(left.result.order.id).toBe(right.result.order.id);
    expect([left.replayed, right.replayed].sort()).toEqual([false, true]);
    const count = await appPool.query("SELECT COUNT(*)::int AS count FROM orders WHERE market_id = $1", [marketId]);
    expect(count.rows[0]?.count).toBe(1);
  });

  it("rejects non-owners before exposing cancellation state", async () => {
    const [alice, bob] = await fund(2);
    const marketId = await makeMarket();
    const placed = await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 45,
      quantity: 1n,
    });

    await expect(
      cancelOrder(appPool, {
        actorId: bob!.userId,
        idempotencyKey: key(),
        orderId: placed.result.order.id,
      })
    ).rejects.toMatchObject({ code: "validation_error" });
  });

  it("closes a market by cancelling every resting order and releasing reservations", async () => {
    const [alice, bob] = await fund(2);
    const marketId = await makeMarket();

    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 10n,
    });
    await placeOrder(appPool, {
      actorId: bob!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 10n,
    });
    const resting = await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 30,
      quantity: 5n,
    });
    expect(await cash(appPool, alice!.reservedAccountId)).toBe(160n);

    const closed = await closeMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key(),
      marketId,
    });
    expect(closed.result.cancelledOrderIds).toEqual([resting.result.order.id]);
    expect(await cash(appPool, alice!.reservedAccountId)).toBe(0n);

    await expect(
      placeOrder(appPool, {
        actorId: alice!.userId,
        idempotencyKey: key(),
        marketId,
        side: "buy",
        outcome: "YES",
        priceCents: 30,
        quantity: 1n,
      })
    ).rejects.toBeInstanceOf(MarketNotOpenError);

    const status = await appPool.query<{ status: string }>(
      "SELECT status::text AS status FROM markets WHERE id = $1",
      [marketId]
    );
    expect(status.rows[0]?.status).toBe("closed");
    expect((await reconcile(appPool)).ok).toBe(true);
  });
});

describe("settlement and void", () => {
  it("settles the 100 YES at 60c scenario and clears collateral", async () => {
    const [alice, bob] = await fund(2);
    const marketId = await makeMarket();

    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 100n,
    });
    const mint = await placeOrder(appPool, {
      actorId: bob!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 100n,
    });
    expect(mint.result.trades[0]?.kind).toBe("mint");

    const resolveKey = key();
    const settled = await resolveMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: resolveKey,
      marketId,
      resolution: "YES",
    });

    expect(settled.result.settlement.resolution).toBe("YES");
    expect(settled.result.settlement.settlementPriceCents).toBe(100);
    expect(settled.result.settlement.totalPairs).toBe("100");
    expect(settled.result.settlement.totalPayoutCents).toBe("10000");
    expect(await cash(appPool, alice!.availableAccountId)).toBe(14_000n);
    expect(await cash(appPool, bob!.availableAccountId)).toBe(5_832n);
    expect(await position(alice!, marketId, "YES")).toBe(0n);
    expect(await position(bob!, marketId, "NO")).toBe(0n);

    const collateral = await appPool.query<{ balance_cents: string }>(
      `SELECT balance_cents FROM accounts
        WHERE market_id = $1 AND account_type = 'market_collateral'`,
      [marketId]
    );
    expect(collateral.rows[0]?.balance_cents).toBe("0");

    const replay = await resolveMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: resolveKey,
      marketId,
      resolution: "YES",
    });
    expect(replay.replayed).toBe(true);
    expect(replay.result.settlement).toEqual(settled.result.settlement);
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("settles NO so NO shares receive the full pair payout", async () => {
    const [alice, bob] = await fund(2);
    const marketId = await makeMarket();

    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 70,
      quantity: 10n,
    });
    await placeOrder(appPool, {
      actorId: bob!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 30,
      quantity: 10n,
    });

    await resolveMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key(),
      marketId,
      resolution: "NO",
    });

    expect(await cash(appPool, bob!.availableAccountId)).toBe(10_685n);
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("voids at a settlement price and never claws back secondary gains", async () => {
    const [alice, bob, carol] = await fund(3);
    const marketId = await makeMarket();

    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 100n,
    });
    await placeOrder(appPool, {
      actorId: bob!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 100n,
    });

    // Carol buys Alice's YES at 80. A refund-at-last-price rule would owe
    // Carol 8,000 and Bob 4,000 against only 10,000 of collateral.
    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "sell",
      outcome: "YES",
      priceCents: 80,
      quantity: 100n,
    });
    await placeOrder(appPool, {
      actorId: carol!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 80,
      quantity: 100n,
    });

    const settled = await resolveMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key(),
      marketId,
      resolution: "VOID",
      voidPriceCents: 50,
    });

    expect(settled.result.settlement.resolution).toBe("VOID");
    expect(settled.result.settlement.settlementPriceCents).toBe(50);
    expect(settled.result.settlement.totalPayoutCents).toBe("10000");
    expect(await cash(appPool, carol!.availableAccountId)).toBe(6_888n);
    expect(await cash(appPool, bob!.availableAccountId)).toBe(10_832n);

    const collateral = await appPool.query<{ balance_cents: string }>(
      `SELECT balance_cents FROM accounts
        WHERE market_id = $1 AND account_type = 'market_collateral'`,
      [marketId]
    );
    expect(collateral.rows[0]?.balance_cents).toBe("0");
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("requires a 1..99 settlement price for VOID", async () => {
    const marketId = await makeMarket();

    await expect(
      resolveMarket(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: key(),
        marketId,
        resolution: "VOID",
        voidPriceCents: 0,
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      resolveMarket(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: key(),
        marketId,
        resolution: "VOID",
        voidPriceCents: 100,
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      resolveMarket(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: key(),
        marketId,
        resolution: "YES",
        voidPriceCents: 50,
      })
    ).rejects.toMatchObject({ code: "validation_error" });
  });

  it("rejects a second settlement with a conflicting outcome", async () => {
    const [alice, bob] = await fund(2);
    const marketId = await makeMarket();

    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 50,
      quantity: 5n,
    });
    await placeOrder(appPool, {
      actorId: bob!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 50,
      quantity: 5n,
    });

    await resolveMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key(),
      marketId,
      resolution: "YES",
    });

    await expect(
      resolveMarket(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: key(),
        marketId,
        resolution: "NO",
      })
    ).rejects.toMatchObject({ code: "market_already_resolved" });
  });
});

describe("concurrency and scale", () => {
  it("accepts 120 concurrent orders and remains reconcilable", async () => {
    const users = await fund(120, 5_000n);
    const marketId = await makeMarket(500);

    const results = await Promise.allSettled(
      users.map((user, index) =>
        placeOrder(appPool, {
          actorId: user.userId,
          idempotencyKey: key(),
          marketId,
          side: "buy",
          outcome: index % 2 === 0 ? "YES" : "NO",
          priceCents: 1 + ((index * 37) % 99),
          quantity: 1n,
        })
      )
    );

    const rejected = results.filter((result) => result.status === "rejected");
    expect(rejected).toEqual([]);

    const orderCount = await appPool.query<{ count: number }>(
      "SELECT COUNT(*)::int AS count FROM orders WHERE market_id = $1",
      [marketId]
    );
    expect(orderCount.rows[0]?.count).toBe(120);

    const report = await reconcile(appPool);
    expect(report.ok).toBe(true);
    expect(report.bookViolations).toEqual([]);
  });

  it("settles a market with about 1000 positions and records the duration", async () => {
    const userCount = 1_000;
    const users = await fund(userCount, 1_000n);
    const marketId = await makeMarket(700);

    for (let index = 0; index < userCount; index += 2) {
      await placeOrder(appPool, {
        actorId: users[index]!.userId,
        idempotencyKey: key(),
        marketId,
        side: "buy",
        outcome: "YES",
        priceCents: 50,
        quantity: 1n,
      });
      await placeOrder(appPool, {
        actorId: users[index + 1]!.userId,
        idempotencyKey: key(),
        marketId,
        side: "buy",
        outcome: "NO",
        priceCents: 50,
        quantity: 1n,
      });
    }

    const positions = await appPool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
         FROM share_accounts
        WHERE market_id = $1 AND account_type = 'user_position' AND balance_shares > 0`,
      [marketId]
    );
    expect(positions.rows[0]?.count).toBe(1_000);

    const started = performance.now();
    const settled = await resolveMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key(),
      marketId,
      resolution: "YES",
    });
    const durationMs = performance.now() - started;
    console.log(
      `[scale] settlement of ${settled.result.settlement.totalPairs} pairs across ` +
        `${positions.rows[0]?.count} positions took ${durationMs.toFixed(0)} ms`
    );

    expect(settled.result.settlement.totalPairs).toBe("500");
    expect(settled.result.settlement.totalPayoutCents).toBe("50000");
    expect(durationMs).toBeLessThan(30_000);
    expect((await reconcile(appPool)).ok).toBe(true);
  }, 300_000);
});

describe("tamper detection", () => {
  it("detects a tampered share balance and enforces append-only share rows", async () => {
    const [alice, bob] = await fund(2);
    const marketId = await makeMarket();

    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 50,
      quantity: 1n,
    });
    await placeOrder(appPool, {
      actorId: bob!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 50,
      quantity: 1n,
    });

    const shareAccount = await appPool.query<{ id: string; balance_shares: string }>(
      `SELECT id, balance_shares
         FROM share_accounts
        WHERE user_id = $1 AND market_id = $2 AND outcome = 'YES'`,
      [alice!.userId, marketId]
    );
    const row = shareAccount.rows[0]!;
    await ownerPool.query("UPDATE share_accounts SET balance_shares = balance_shares + 1 WHERE id = $1", [
      row.id,
    ]);

    const tampered = await reconcile(appPool);
    expect(tampered.ok).toBe(false);
    expect(tampered.mismatchedShareAccounts).toEqual([
      {
        accountId: row.id,
        storedShares: "2",
        computedShares: "1",
      },
    ]);

    await ownerPool.query("UPDATE share_accounts SET balance_shares = balance_shares - 1 WHERE id = $1", [
      row.id,
    ]);
    expect((await reconcile(appPool)).ok).toBe(true);

    await expect(
      appPool.query("UPDATE share_entries SET amount_shares = amount_shares + 1 WHERE account_id = $1", [
        row.id,
      ])
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      ownerPool.query("UPDATE share_entries SET amount_shares = amount_shares + 1 WHERE account_id = $1", [
        row.id,
      ])
    ).rejects.toMatchObject({ code: "55000", constraint: "m2_append_only" });

    await expect(
      ownerPool.query("DELETE FROM share_transactions WHERE market_id = $1", [marketId])
    ).rejects.toMatchObject({ code: "55000", constraint: "m2_append_only" });
  });

  it("exposes the order book and market trades read models", async () => {
    const [alice] = await fund(1);
    const marketId = await makeMarket();
    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 42,
      quantity: 7n,
    });

    const book = await getOrderBook(appPool, marketId);
    expect(book.bids.YES).toEqual([{ priceCents: 42, quantity: "7" }]);
    expect(book.asks.YES).toEqual([]);
    expect(book.bids.NO).toEqual([]);
    expect(book.asks.NO).toEqual([]);

    const positions = await getPositions(appPool, marketId);
    expect(positions).toEqual([]);

    const trades = await getTrades(appPool, marketId);
    expect(trades).toEqual([]);
  });
});

describe("accounting equations", () => {
  it("keeps total cash conserved and every ledger in balance after a full lifecycle", async () => {
    const [alice, bob, carol] = await fund(3, 20_000n);
    const marketId = await makeMarket();

    const snapshot = await snapshotMarket(appPool, marketId, [alice!.userId, bob!.userId, carol!.userId]);
    expect(snapshot.orders).toEqual([]);

    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 55,
      quantity: 20n,
    });
    await placeOrder(appPool, {
      actorId: bob!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 45,
      quantity: 20n,
    });
    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "sell",
      outcome: "YES",
      priceCents: 70,
      quantity: 5n,
    });
    await placeOrder(appPool, {
      actorId: carol!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 70,
      quantity: 5n,
    });

    const cashBefore = await appPool.query<{ total: string }>(
      "SELECT COALESCE(SUM(balance_cents), 0)::text AS total FROM accounts"
    );
    const sharesBefore = await appPool.query<{ total: string }>(
      "SELECT COALESCE(SUM(balance_shares), 0)::text AS total FROM share_accounts"
    );
    expect(cashBefore.rows[0]?.total).toBe("0");
    expect(sharesBefore.rows[0]?.total).toBe("0");

    await resolveMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key(),
      marketId,
      resolution: "VOID",
      voidPriceCents: 35,
    });

    const cashAfter = await appPool.query<{ total: string }>(
      "SELECT COALESCE(SUM(balance_cents), 0)::text AS total FROM accounts"
    );
    const sharesAfter = await appPool.query<{ total: string }>(
      "SELECT COALESCE(SUM(balance_shares), 0)::text AS total FROM share_accounts"
    );
    expect(cashAfter.rows[0]?.total).toBe("0");
    expect(sharesAfter.rows[0]?.total).toBe("0");

    const report = await reconcile(appPool);
    expect(report.ok).toBe(true);
    expect(report.marketCollateralMismatches).toEqual([]);
    expect(report.reservationMismatches).toEqual([]);
  });
});
