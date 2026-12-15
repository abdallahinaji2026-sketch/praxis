import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cancelOrder,
  closeMarket,
  placeOrder,
  type MarketSpecInput,
  type OrderView,
  type TradeView,
} from "../src/market.js";
import { createOpenMarket } from "../src/lifecycle.js";
import { quoteOrder, QUOTE_VERSION, type QuoteResult } from "../src/quote.js";
import { reconcile } from "../src/reconcile.js";
import { buildServer } from "../src/server.js";
import { createFundedUsers, snapshotMarket } from "./m2-helpers.js";
import { MARKET_CREATOR_BOT_ID } from "./m3-helpers.js";
import {
  bearerHeaders,
  cleanupTestDatabase,
  createUser,
  getTestDatabaseUrls,
  issueTestToken,
  resetAndMigrate,
  type TestUser,
} from "./helpers.js";

let ownerPool: Pool;
let appPool: Pool;

beforeAll(async () => {
  await resetAndMigrate();
  const dbUrls = getTestDatabaseUrls();
  ownerPool = new Pool({ connectionString: dbUrls.ownerDatabaseUrl });
  appPool = new Pool({ connectionString: dbUrls.appDatabaseUrl });
});

afterAll(async () => {
  await ownerPool.end();
  await appPool.end();
  await cleanupTestDatabase();
});

const token = randomUUID().replace(/-/g, "").slice(0, 10);

function symbol(label: string): string {
  return `m5quote_${token}_${label}`.toLowerCase();
}

function fullSpec(): MarketSpecInput {
  const now = Date.now();
  return {
    productType: "event_contract",
    question: "Will the M5 quote match execution?",
    primarySourceName: "Primary",
    primarySourceUrl: "https://primary.example/result",
    fallbackSourceName: "Fallback",
    fallbackSourceUrl: "https://fallback.example/result",
    resolutionTimezone: "UTC",
    closeTime: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
    tieBreakRule: "Nearest official result",
    postponementRule: "Wait for official confirmation",
    cancellationRule: "void_at_price",
    cancellationVoidPriceCents: 50,
    maxResolutionTime: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
    disputeWindowMinutes: 60,
  };
}

async function makeMarket(label: string, takerFeeBps = 250): Promise<string> {
  const market = await createOpenMarket(appPool, {
    symbol: symbol(label),
    actorId: MARKET_CREATOR_BOT_ID,
    takerFeeBps,
    spec: fullSpec(),
  });
  return market.marketId;
}

async function place(
  userId: string,
  marketId: string,
  side: "buy" | "sell",
  outcome: "YES" | "NO",
  priceCents: number,
  quantity: bigint,
  expectedBookVersion?: string
): Promise<{ order: OrderView; trades: TradeView[] }> {
  const placed = await placeOrder(appPool, {
    actorId: userId,
    idempotencyKey: randomUUID(),
    marketId,
    side,
    outcome,
    priceCents,
    quantity,
    expectedBookVersion,
  });
  return placed.result;
}

function executedFills(trades: readonly TradeView[]): Array<{
  kind: string;
  price: number;
  quantity: string;
  fee: string;
}> {
  return trades.map((trade) => {
    const taker = trade.legs.find((leg) => leg.role === "taker");
    if (!taker) {
      throw new Error("trade has no taker leg");
    }
    return {
      kind: trade.kind,
      price: taker.priceCents,
      quantity: taker.quantity,
      fee: taker.feeCents,
    };
  });
}

async function fullSnapshot(marketId: string, userIds: readonly string[]) {
  const market = await snapshotMarket(appPool, marketId, userIds);
  const log = await ownerPool.query(
    `SELECT id, sequence, actor_kind, event_type, entry_hash
       FROM public_log_entries
      WHERE market_id = $1
      ORDER BY sequence`,
    [marketId]
  );
  const book = await ownerPool.query(
    `SELECT version::text AS version FROM market_book_state WHERE market_id = $1`,
    [marketId]
  );
  return { market, log: log.rows, book: book.rows };
}

describe("M5 quote", () => {
  it("matches execution one-for-one, reports self-trade cancellations, and writes nothing", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 4, 1_000_000n);
    const [makerA, makerB, taker, makerC] = users;
    const marketId = await makeMarket("parity", 250);

    // Effective YES asks: 70 (maker A, 5), 72 (taker's own order, 4),
    // 75 (maker B, 10).
    await place(makerA!.userId, marketId, "buy", "NO", 30, 5n);
    await place(taker!.userId, marketId, "buy", "NO", 28, 4n);
    await place(makerB!.userId, marketId, "buy", "NO", 25, 10n);

    const userIds = users.map((user) => user.userId);
    const before = await fullSnapshot(marketId, userIds);

    const quote = await quoteOrder(appPool, {
      marketId,
      actorId: taker!.userId,
      side: "buy",
      outcome: "YES",
      priceCents: 75,
      quantity: "20",
    });

    const after = await fullSnapshot(marketId, userIds);
    expect(after).toEqual(before);

    expect(quote.quoteVersion).toBe(QUOTE_VERSION);
    expect(quote.marketId).toBe(marketId);
    expect(quote.side).toBe("buy");
    expect(quote.outcome).toBe("YES");
    expect(quote.limitPriceCents).toBe(75);
    expect(quote.quantity).toBe("20");
    expect(quote.fills).toEqual([
      { kind: "mint", priceCents: 70, quantity: "5", takerFeeCents: "3" },
      { kind: "mint", priceCents: 75, quantity: "10", takerFeeCents: "5" },
    ]);
    expect(quote.selfTradeCancellations).toEqual([
      { orderId: expect.any(String), quantity: "4" },
    ]);
    expect(quote.totals).toEqual({
      filledQuantity: "15",
      unfilledQuantity: "5",
      takerPrincipalCents: "-1100",
      takerFeeCents: "8",
      netCashCents: "-1108",
      requiredAvailableCents: "1520",
      requiredFreeShares: "0",
    });
    expect(quote.resting.wouldRest).toBe(true);
    expect(quote.resting.quantity).toBe("5");
    expect(quote.resting.reservedShares).toBe("0");
    expect(quote.resting.reservedCents).toBe("380");

    const serialized = JSON.stringify(quote);
    for (const user of users) {
      expect(serialized).not.toContain(user.userId);
    }

    // The own maker order is still untouched by the quote.
    const ownOrderId = quote.selfTradeCancellations[0]!.orderId;
    const beforeOwn = await ownerPool.query(
      `SELECT status::text AS status, remaining_quantity::text AS remaining
         FROM orders WHERE id = $1`,
      [ownOrderId]
    );
    expect(beforeOwn.rows[0]).toEqual({ status: "open", remaining: "4" });

    const executed = await place(
      taker!.userId,
      marketId,
      "buy",
      "YES",
      75,
      20n
    );
    expect(executedFills(executed.trades)).toEqual(
      quote.fills.map((fill) => ({
        kind: fill.kind,
        price: fill.priceCents,
        quantity: fill.quantity,
        fee: fill.takerFeeCents,
      }))
    );

    const executedPrincipal = executed.trades.reduce(
      (sum, trade) =>
        sum +
        BigInt(
          trade.legs.find((leg) => leg.role === "taker")!.cashCents
        ),
      0n
    );
    const executedFees = executed.trades.reduce(
      (sum, trade) =>
        sum + BigInt(trade.legs.find((leg) => leg.role === "taker")!.feeCents),
      0n
    );
    const filled = executed.trades.reduce(
      (sum, trade) => sum + BigInt(trade.quantity),
      0n
    );
    expect(filled.toString()).toBe(quote.totals.filledQuantity);
    expect(executedPrincipal.toString()).toBe(quote.totals.takerPrincipalCents);
    expect(executedFees.toString()).toBe(quote.totals.takerFeeCents);
    expect((executedPrincipal - executedFees).toString()).toBe(
      quote.totals.netCashCents
    );
    expect(executed.order.remainingQuantity).toBe(quote.resting.quantity);
    expect(executed.order.reservedCents).toBe(quote.resting.reservedCents);
    expect(executed.order.reservedShares).toBe(quote.resting.reservedShares);
    expect(executed.order.feeBufferCents + 75).toBe(76);
    expect(
      (BigInt(executed.order.feeBufferCents + 75) * 20n).toString()
    ).toBe(quote.totals.requiredAvailableCents);

    const ownAfter = await ownerPool.query(
      `SELECT status::text AS status, remaining_quantity::text AS remaining
         FROM orders WHERE id = $1`,
      [ownOrderId]
    );
    // Cancellation releases reservations but preserves the audit trail of the
    // remaining quantity, so remaining_quantity stays 4.
    expect(ownAfter.rows[0]).toEqual({ status: "cancelled", remaining: "4" });
    const selfTradeTrades = await ownerPool.query(
      `SELECT count(*)::int AS n FROM trades WHERE maker_order_id = $1`,
      [ownOrderId]
    );
    expect(selfTradeTrades.rows[0]!.n).toBe(0);
    const selfTradeEvent = await ownerPool.query(
      `SELECT count(*)::int AS n FROM order_events
        WHERE order_id = $1 AND event_type = 'self_trade_cancelled'`,
      [ownOrderId]
    );
    expect(selfTradeEvent.rows[0]!.n).toBe(1);

    expect(makerC!.userId).not.toBe(taker!.userId);
  });

  it("is a snapshot: a changed book makes the quote stale and execution rechecks state", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 3, 1_000_000n);
    const [maker, taker, observer] = users;
    const marketId = await makeMarket("stale");

    const makerOrder = await place(
      maker!.userId,
      marketId,
      "buy",
      "NO",
      30,
      5n
    );
    const before = await ownerPool.query(
      `SELECT version::text AS version FROM market_book_state WHERE market_id = $1`,
      [marketId]
    );

    const quote = await quoteOrder(appPool, {
      marketId,
      actorId: taker!.userId,
      side: "buy",
      outcome: "YES",
      priceCents: 70,
      quantity: "5",
    });
    expect(quote.fills).toEqual([
      { kind: "mint", priceCents: 70, quantity: "5", takerFeeCents: "3" },
    ]);
    expect(quote.bookVersion).toBe(before.rows[0]!.version);
    expect(quote.totals.unfilledQuantity).toBe("0");

    await cancelOrder(appPool, {
      actorId: maker!.userId,
      idempotencyKey: randomUUID(),
      orderId: makerOrder.order.id,
    });

    const quoteAfterCancel = await quoteOrder(appPool, {
      marketId,
      actorId: observer!.userId,
      side: "buy",
      outcome: "YES",
      priceCents: 70,
      quantity: "5",
    });
    expect(quoteAfterCancel.fills).toEqual([]);
    expect(quoteAfterCancel.totals.unfilledQuantity).toBe("5");
    expect(quoteAfterCancel.bookVersion).not.toBe(quote.bookVersion);

    const executed = await place(
      taker!.userId,
      marketId,
      "buy",
      "YES",
      70,
      5n
    );
    expect(executed.trades).toEqual([]);
    expect(executed.order.status).toBe("open");
    expect(executed.order.remainingQuantity).toBe("5");
    // The old quote's fill was not reused by execution.
    expect(quote.fills).toHaveLength(1);
    expect(executed.order.remainingQuantity).not.toBe(
      quote.totals.unfilledQuantity
    );
  });

  it("rejects a stale confirmed book version and replays a successful order once", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 3, 1_000_000n);
    const [maker, taker, other] = users;
    const marketId = await makeMarket("confirmed-version");
    const makerOrder = await place(
      maker!.userId,
      marketId,
      "buy",
      "NO",
      30,
      5n
    );
    const quote = await quoteOrder(appPool, {
      marketId,
      actorId: taker!.userId,
      side: "buy",
      outcome: "YES",
      priceCents: 70,
      quantity: "5",
    });

    await place(other!.userId, marketId, "buy", "NO", 20, 1n);
    const beforeStaleAttempt = await fullSnapshot(
      marketId,
      users.map((user) => user!.userId)
    );
    await expect(
      placeOrder(appPool, {
        actorId: taker!.userId,
        idempotencyKey: randomUUID(),
        marketId,
        side: "buy",
        outcome: "YES",
        priceCents: 70,
        quantity: 5n,
        expectedBookVersion: quote.bookVersion,
      })
    ).rejects.toMatchObject({ code: "quote_stale", httpStatus: 409 });
    const afterStaleAttempt = await fullSnapshot(
      marketId,
      users.map((user) => user!.userId)
    );
    expect(afterStaleAttempt).toEqual(beforeStaleAttempt);

    const freshQuote = await quoteOrder(appPool, {
      marketId,
      actorId: taker!.userId,
      side: "buy",
      outcome: "YES",
      priceCents: 70,
      quantity: "5",
    });
    const idempotencyKey = randomUUID();
    const request = {
      actorId: taker!.userId,
      idempotencyKey,
      marketId,
      side: "buy" as const,
      outcome: "YES" as const,
      priceCents: 70,
      quantity: 5n,
      expectedBookVersion: freshQuote.bookVersion,
    };
    const first = await placeOrder(appPool, request);
    const afterFirst = await fullSnapshot(
      marketId,
      users.map((user) => user!.userId)
    );
    const replay = await placeOrder(appPool, request);
    expect(first.replayed).toBe(false);
    expect(replay.replayed).toBe(true);
    expect(replay.result).toEqual(first.result);
    expect(
      await fullSnapshot(
        marketId,
        users.map((user) => user!.userId)
      )
    ).toEqual(afterFirst);
    expect(makerOrder.order.status).toBe("open");
  });

  it("allows only one concurrent order to consume the same confirmed book version", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 2, 1_000_000n);
    const marketId = await makeMarket("concurrent-confirmation");
    const quote = await quoteOrder(appPool, {
      marketId,
      actorId: users[0]!.userId,
      side: "buy",
      outcome: "YES",
      priceCents: 50,
      quantity: "1",
    });
    const results = await Promise.allSettled(
      users.map((user) =>
        placeOrder(appPool, {
          actorId: user!.userId,
          idempotencyKey: randomUUID(),
          marketId,
          side: "buy",
          outcome: "YES",
          priceCents: 50,
          quantity: 1n,
          expectedBookVersion: quote.bookVersion,
        })
      )
    );

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: { code: "quote_stale", httpStatus: 409 },
    });
    const orderCount = await ownerPool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM orders WHERE market_id = $1`,
      [marketId]
    );
    expect(orderCount.rows[0]?.count).toBe(1);
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("quotes the sell side with share reservation", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 3, 1_000_000n);
    const [seller, minter, buyer] = users;
    const marketId = await makeMarket("sell");

    // Give the seller 10 YES shares through a mint.
    await place(seller!.userId, marketId, "buy", "YES", 50, 10n);
    await place(minter!.userId, marketId, "buy", "NO", 50, 10n);
    // A resting bid to sell into.
    await place(buyer!.userId, marketId, "buy", "YES", 68, 10n);

    const before = await fullSnapshot(marketId, users.map((user) => user.userId));
    const quote = await quoteOrder(appPool, {
      marketId,
      actorId: seller!.userId,
      side: "sell",
      outcome: "YES",
      priceCents: 68,
      quantity: "10",
    });
    const after = await fullSnapshot(marketId, users.map((user) => user.userId));
    expect(after).toEqual(before);

    expect(quote.fills).toEqual([
      { kind: "transfer", priceCents: 68, quantity: "10", takerFeeCents: "6" },
    ]);
    expect(quote.totals).toEqual({
      filledQuantity: "10",
      unfilledQuantity: "0",
      takerPrincipalCents: "680",
      takerFeeCents: "6",
      netCashCents: "674",
      requiredAvailableCents: "0",
      requiredFreeShares: "10",
    });
    expect(quote.resting).toEqual({
      wouldRest: false,
      quantity: "0",
      reservedCents: "0",
      reservedShares: "0",
    });

    const executed = await place(
      seller!.userId,
      marketId,
      "sell",
      "YES",
      68,
      10n
    );
    expect(executedFills(executed.trades)).toEqual([
      { kind: "transfer", price: 68, quantity: "10", fee: "6" },
    ]);
    expect(executed.order.reservedShares).toBe("0");
    expect(executed.order.status).toBe("filled");
  });

  it("quotes the maximum whole-share buy quantity within budget including the fee reserve", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 2, 1_000_000n);
    const marketId = await makeMarket("budget", 250);
    await place(users[0]!.userId, marketId, "buy", "NO", 30, 1n);

    const quote = await quoteOrder(appPool, {
      marketId,
      actorId: users[1]!.userId,
      side: "buy",
      outcome: "YES",
      priceCents: 75,
      budgetCents: "152",
    });
    expect(quote).toMatchObject({
      requestedBudgetCents: "152",
      quantity: "2",
    });
    expect(quote.fills).toEqual([
      { kind: "mint", priceCents: 70, quantity: "1", takerFeeCents: "1" },
    ]);
    expect(quote.totals).toMatchObject({
      requiredAvailableCents: "152",
      takerFeeCents: "1",
      unfilledQuantity: "1",
    });
    expect(quote.resting).toMatchObject({
      quantity: "1",
      reservedCents: "76",
    });

    const roundedDown = await quoteOrder(appPool, {
      marketId,
      actorId: users[1]!.userId,
      side: "buy",
      outcome: "YES",
      priceCents: 75,
      budgetCents: "151",
    });
    expect(roundedDown.quantity).toBe("1");
    expect(roundedDown.totals.requiredAvailableCents).toBe("76");

    await expect(
      quoteOrder(appPool, {
        marketId,
        actorId: users[1]!.userId,
        side: "buy",
        outcome: "YES",
        priceCents: 75,
        budgetCents: "75",
      })
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      quoteOrder(appPool, {
        marketId,
        actorId: users[1]!.userId,
        side: "sell",
        outcome: "YES",
        priceCents: 75,
        budgetCents: "152",
      })
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      quoteOrder(appPool, {
        marketId,
        actorId: users[1]!.userId,
        side: "buy",
        outcome: "YES",
        priceCents: 75,
        budgetCents: "9223372036854775808",
      })
    ).rejects.toMatchObject({ code: "validation_error" });
  });

  it("rejects invalid input, unknown markets, and non-open markets", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 1, 1_000_000n);
    const marketId = await makeMarket("errors");

    await expect(
      quoteOrder(appPool, {
        marketId: randomUUID(),
        actorId: users[0]!.userId,
        side: "buy",
        outcome: "YES",
        priceCents: 50,
        quantity: "1",
      })
    ).rejects.toMatchObject({ code: "market_not_found", httpStatus: 404 });

    await expect(
      quoteOrder(appPool, {
        marketId,
        actorId: users[0]!.userId,
        side: "buy",
        outcome: "YES",
        priceCents: 0,
        quantity: "1",
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      quoteOrder(appPool, {
        marketId,
        actorId: users[0]!.userId,
        side: "buy",
        outcome: "YES",
        priceCents: 100,
        quantity: "1",
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    for (const quantity of ["0", "-1", "1.5", "abc", ""]) {
      await expect(
        quoteOrder(appPool, {
          marketId,
          actorId: users[0]!.userId,
          side: "buy",
          outcome: "YES",
          priceCents: 50,
          quantity,
        })
      ).rejects.toMatchObject({ code: "validation_error" });
    }

    await expect(
      quoteOrder(appPool, {
        marketId,
        actorId: users[0]!.userId,
        side: "hold" as never,
        outcome: "YES",
        priceCents: 50,
        quantity: "1",
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      quoteOrder(appPool, {
        marketId,
        actorId: users[0]!.userId,
        side: "buy",
        outcome: "MAYBE" as never,
        priceCents: 50,
        quantity: "1",
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await closeMarket(appPool, {
      actorId: MARKET_CREATOR_BOT_ID,
      idempotencyKey: randomUUID(),
      marketId,
    });
    await expect(
      quoteOrder(appPool, {
        marketId,
        actorId: users[0]!.userId,
        side: "buy",
        outcome: "YES",
        priceCents: 50,
        quantity: "1",
      })
    ).rejects.toMatchObject({ code: "market_not_open", httpStatus: 422 });
  });

  it("serves the authenticated quote route and enforces visibility and its actor limit", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 2, 1_000_000n);
    const marketId = await makeMarket("http");
    await place(users[0]!.userId, marketId, "buy", "NO", 40, 5n);
    const viewer: TestUser = await createUser(appPool);
    const viewerToken = await issueTestToken(appPool, viewer.userId);
    const app = buildServer({
      pool: appPool,
      auth: {
        developmentIssuer: false,
        trustedCountryHeader: "x-praxis-country",
        trustedRegionHeader: "x-praxis-region",
        sessionTtlSeconds: 3600,
        passwordMinLength: 12,
        loginRateLimitPerMinute: 10_000,
        signupRateLimitPerHour: 10_000,
      },
      limits: {
        readRateLimitPerMinute: 10_000,
        quoteRateLimitPerMinute: 10_000,
        adminReadRateLimitPerMinute: 10_000,
      },
    });
    try {
      const quoted = await app.inject({
        method: "POST",
        url: `/v1/markets/${marketId}/quote`,
        headers: bearerHeaders(viewerToken),
        payload: {
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          quantity: "5",
        },
      });
      expect(quoted.statusCode).toBe(200);
      expect(quoted.json().quoteVersion).toBe(QUOTE_VERSION);
      expect(quoted.json().fills).toEqual([
        { kind: "mint", priceCents: 60, quantity: "5", takerFeeCents: "3" },
      ]);
      expect(JSON.stringify(quoted.json())).not.toContain(users[0]!.userId);

      const budgetQuote = await app.inject({
        method: "POST",
        url: `/v1/markets/${marketId}/quote`,
        headers: bearerHeaders(viewerToken),
        payload: {
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          budgetCents: "306",
        },
      });
      expect(budgetQuote.statusCode).toBe(200);
      expect(budgetQuote.json()).toMatchObject({
        requestedBudgetCents: "306",
        quantity: "5",
        totals: { requiredAvailableCents: "305" },
      });

      const invalidBody = await app.inject({
        method: "POST",
        url: `/v1/markets/${marketId}/quote`,
        headers: bearerHeaders(viewerToken),
        payload: {
          side: "buy",
          outcome: "YES",
          priceCents: "60",
          quantity: "5",
        },
      });
      expect(invalidBody.statusCode).toBe(400);
      expect(invalidBody.json().error).toBe("validation_error");

      const unsafeNumericQuantity = await app.inject({
        method: "POST",
        url: `/v1/markets/${marketId}/quote`,
        headers: bearerHeaders(viewerToken),
        payload: {
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          quantity: Number.MAX_SAFE_INTEGER + 1,
        },
      });
      expect(unsafeNumericQuantity.statusCode).toBe(400);

      const conflictingQuoteInputs = await app.inject({
        method: "POST",
        url: `/v1/markets/${marketId}/quote`,
        headers: bearerHeaders(viewerToken),
        payload: {
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          quantity: "5",
          budgetCents: "306",
        },
      });
      expect(conflictingQuoteInputs.statusCode).toBe(400);

      const unauthenticated = await app.inject({
        method: "POST",
        url: `/v1/markets/${marketId}/quote`,
        payload: {
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          quantity: "5",
        },
      });
      expect(unauthenticated.statusCode).toBe(401);

      const hiddenId = await createOpenMarket(appPool, {
        symbol: symbol("hidden"),
        actorId: MARKET_CREATOR_BOT_ID,
        visibility: "local",
        countryCode: "CA",
        spec: fullSpec(),
      }).then((market) => market.marketId);
      const hidden = await app.inject({
        method: "POST",
        url: `/v1/markets/${hiddenId}/quote`,
        headers: {
          ...bearerHeaders(viewerToken),
          "x-praxis-country": "US",
          "x-praxis-region": "NV",
        },
        payload: {
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          quantity: "5",
        },
      });
      expect(hidden.statusCode).toBe(403);
      expect(hidden.json().error).toBe("permission_denied");
    } finally {
      await app.close();
    }

    const limited = buildServer({
      pool: appPool,
      auth: {
        developmentIssuer: false,
        trustedCountryHeader: "x-praxis-country",
        trustedRegionHeader: "x-praxis-region",
        sessionTtlSeconds: 3600,
        passwordMinLength: 12,
        loginRateLimitPerMinute: 10_000,
        signupRateLimitPerHour: 10_000,
      },
      limits: {
        readRateLimitPerMinute: 10_000,
        quoteRateLimitPerMinute: 1,
        adminReadRateLimitPerMinute: 10_000,
      },
    });
    try {
      const headers = bearerHeaders(viewerToken);
      const payload = {
        side: "buy",
        outcome: "YES",
        priceCents: 60,
        quantity: "5",
      };
      expect(
        (
          await limited.inject({
            method: "POST",
            url: `/v1/markets/${marketId}/quote`,
            headers,
            payload,
          })
        ).statusCode
      ).toBe(200);
      const blocked = await limited.inject({
        method: "POST",
        url: `/v1/markets/${marketId}/quote`,
        headers,
        payload,
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json().error).toBe("rate_limited");
      expect(blocked.headers["retry-after"]).toBe("60");
    } finally {
      await limited.close();
    }
  });
});
