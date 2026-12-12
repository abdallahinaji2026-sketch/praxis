import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getMarketHistory,
  type HistoryPage,
} from "../src/history.js";
import { createOpenMarket } from "../src/lifecycle.js";
import { placeOrder, type MarketSpecInput, type Outcome } from "../src/market.js";
import { buildServer } from "../src/server.js";
import { createFundedUsers } from "./m2-helpers.js";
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
  return `m5hist_${token}_${label}`.toLowerCase();
}

function fullSpec(): MarketSpecInput {
  const now = Date.now();
  return {
    productType: "event_contract",
    question: "Will the M5 history endpoint aggregate executed trades?",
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

async function makeMarket(label: string): Promise<string> {
  const market = await createOpenMarket(appPool, {
    symbol: symbol(label),
    actorId: MARKET_CREATOR_BOT_ID,
    spec: fullSpec(),
  });
  return market.marketId;
}

async function order(
  userId: string,
  marketId: string,
  side: "buy" | "sell",
  outcome: Outcome,
  priceCents: number,
  quantity: bigint
): Promise<string[]> {
  const placed = await placeOrder(appPool, {
    actorId: userId,
    idempotencyKey: randomUUID(),
    marketId,
    side,
    outcome,
    priceCents,
    quantity,
  });
  return placed.result.trades.map((trade) => trade.id);
}

async function mint(
  buyer: string,
  other: string,
  marketId: string,
  yesPrice: number,
  quantity: bigint
): Promise<string> {
  // buyer rests a buy YES at yesPrice; other buys NO at 100 - yesPrice and
  // mints against it. The executed YES price is the maker YES leg.
  await order(buyer, marketId, "buy", "YES", yesPrice, quantity);
  const trades = await order(
    other,
    marketId,
    "buy",
    "NO",
    100 - yesPrice,
    quantity
  );
  expect(trades).toHaveLength(1);
  return trades[0]!;
}

async function setTradeTime(tradeId: string, sqlOffset: string): Promise<void> {
  await ownerPool.query(
    `UPDATE trades SET created_at = ${sqlOffset} WHERE id = $1`,
    [tradeId]
  );
}

function isoMinutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString();
}

function bucketAt(page: HistoryPage, price: number) {
  return page.buckets.find((bucket) => bucket.lastPriceCents === price);
}

describe("M5 price history", () => {
  it("aggregates executed trades by bucket and omits empty buckets", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 3, 1_000_000n);
    const marketId = await makeMarket("aggregate");
    const t1 = await mint(users[0]!.userId, users[1]!.userId, marketId, 50, 10n);
    const t2 = await mint(users[0]!.userId, users[1]!.userId, marketId, 60, 20n);
    const t3 = await mint(users[0]!.userId, users[2]!.userId, marketId, 55, 5n);
    const t4 = await mint(users[0]!.userId, users[2]!.userId, marketId, 65, 8n);
    const t5 = await mint(users[0]!.userId, users[1]!.userId, marketId, 58, 3n);

    await ownerPool.query("ALTER TABLE trades DISABLE TRIGGER USER");
    try {
      await setTradeTime(
        t1,
        "date_trunc('hour', now()) - interval '3 hours' + interval '5 minutes'"
      );
      await setTradeTime(
        t2,
        "date_trunc('hour', now()) - interval '3 hours' + interval '10 minutes'"
      );
      await setTradeTime(
        t3,
        "date_trunc('hour', now()) - interval '2 hours' + interval '15 minutes'"
      );
      await setTradeTime(
        t4,
        "date_trunc('hour', now()) - interval '26 hours' + interval '30 minutes'"
      );
      await setTradeTime(
        t5,
        "date_trunc('hour', now()) - interval '4 days' + interval '20 minutes'"
      );
    } finally {
      await ownerPool.query("ALTER TABLE trades ENABLE TRIGGER USER");
    }

    const page = await getMarketHistory(appPool, marketId, {
      outcome: "YES",
      bucket: "1h",
      from: isoMinutesAgo(5 * 60),
      to: isoMinutesAgo(-1),
      limit: 200,
    });

    expect(page.marketId).toBe(marketId);
    expect(page.outcome).toBe("YES");
    expect(page.bucket).toBe("1h");
    expect(page.buckets.map((bucket) => bucket.lastPriceCents)).toEqual([60, 55]);
    expect(page.buckets[0]).toMatchObject({
      tradeCount: 2,
      volumeShares: "30",
      volumeCents: "1700",
    });
    expect(page.buckets[1]).toMatchObject({
      tradeCount: 1,
      lastPriceCents: 55,
      volumeShares: "5",
      volumeCents: "275",
    });
    for (const bucket of page.buckets) {
      expect(new Date(bucket.end).getTime()).toBeGreaterThan(
        new Date(bucket.start).getTime()
      );
    }
    expect(page.nextCursor).toBeNull();

    const serialized = JSON.stringify(page);
    for (const user of users) {
      expect(serialized).not.toContain(user.userId);
    }
    expect(serialized).not.toContain("orderId");
    expect(serialized).not.toContain("userId");
  });

  it("uses the NO leg price for the NO outcome", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 2, 1_000_000n);
    const marketId = await makeMarket("nooutcome");
    const t1 = await mint(users[0]!.userId, users[1]!.userId, marketId, 50, 10n);
    const t2 = await mint(users[0]!.userId, users[1]!.userId, marketId, 60, 20n);

    await ownerPool.query("ALTER TABLE trades DISABLE TRIGGER USER");
    try {
      await setTradeTime(
        t1,
        "date_trunc('hour', now()) - interval '2 hours' + interval '5 minutes'"
      );
      await setTradeTime(
        t2,
        "date_trunc('hour', now()) - interval '2 hours' + interval '10 minutes'"
      );
    } finally {
      await ownerPool.query("ALTER TABLE trades ENABLE TRIGGER USER");
    }

    const page = await getMarketHistory(appPool, marketId, {
      outcome: "NO",
      bucket: "1h",
      from: isoMinutesAgo(3 * 60),
      to: isoMinutesAgo(-1),
    });
    expect(page.buckets).toHaveLength(1);
    expect(page.buckets[0]).toMatchObject({
      lastPriceCents: 40,
      tradeCount: 2,
      volumeShares: "30",
      volumeCents: "1300",
    });
  });

  it("uses the taker leg price for a transfer", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 3, 1_000_000n);
    const marketId = await makeMarket("transfer");
    const mintTrade = await mint(
      users[0]!.userId,
      users[1]!.userId,
      marketId,
      50,
      10n
    );
    // users[0] now holds 10 YES shares. Sell 4 to users[2] at 70.
    await order(users[0]!.userId, marketId, "sell", "YES", 70, 4n);
    const transferTrades = await order(
      users[2]!.userId,
      marketId,
      "buy",
      "YES",
      70,
      4n
    );
    expect(transferTrades).toHaveLength(1);

    await ownerPool.query("ALTER TABLE trades DISABLE TRIGGER USER");
    try {
      await setTradeTime(
        mintTrade,
        "date_trunc('hour', now()) - interval '2 hours' + interval '5 minutes'"
      );
      await setTradeTime(
        transferTrades[0]!,
        "date_trunc('hour', now()) - interval '2 hours' + interval '10 minutes'"
      );
    } finally {
      await ownerPool.query("ALTER TABLE trades ENABLE TRIGGER USER");
    }

    const page = await getMarketHistory(appPool, marketId, {
      outcome: "YES",
      bucket: "1h",
      to: isoMinutesAgo(-1),
    });
    expect(page.buckets).toHaveLength(1);
    expect(page.buckets[0]).toMatchObject({
      lastPriceCents: 70,
      tradeCount: 2,
      volumeShares: "14",
      volumeCents: "780",
    });
  });

  it("returns 1d buckets and the default 7-day window", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 2, 1_000_000n);
    const marketId = await makeMarket("daily");
    const old = await mint(
      users[0]!.userId,
      users[1]!.userId,
      marketId,
      58,
      3n
    );
    const yesterday = await mint(
      users[0]!.userId,
      users[1]!.userId,
      marketId,
      65,
      8n
    );

    await ownerPool.query("ALTER TABLE trades DISABLE TRIGGER USER");
    try {
      await setTradeTime(
        old,
        "date_trunc('hour', now()) - interval '4 days' + interval '20 minutes'"
      );
      await setTradeTime(
        yesterday,
        "date_trunc('hour', now()) - interval '26 hours' + interval '30 minutes'"
      );
    } finally {
      await ownerPool.query("ALTER TABLE trades ENABLE TRIGGER USER");
    }

    const page = await getMarketHistory(appPool, marketId, {
      bucket: "1d",
    });
    expect(page.bucket).toBe("1d");
    expect(page.outcome).toBe("YES");
    expect(new Date(page.to).getTime()).toBeGreaterThan(
      new Date(page.from).getTime()
    );
    expect(page.buckets.map((bucket) => bucket.lastPriceCents)).toEqual([
      58, 65,
    ]);
    expect(page.buckets.map((bucket) => bucket.tradeCount)).toEqual([1, 1]);
    expect(page.nextCursor).toBeNull();
  });

  it("paginates buckets and binds the cursor to outcome and bucket", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 2, 1_000_000n);
    const marketId = await makeMarket("cursor");
    const first = await mint(
      users[0]!.userId,
      users[1]!.userId,
      marketId,
      52,
      4n
    );
    const second = await mint(
      users[0]!.userId,
      users[1]!.userId,
      marketId,
      57,
      6n
    );

    await ownerPool.query("ALTER TABLE trades DISABLE TRIGGER USER");
    try {
      await setTradeTime(
        first,
        "date_trunc('hour', now()) - interval '3 hours' + interval '5 minutes'"
      );
      await setTradeTime(
        second,
        "date_trunc('hour', now()) - interval '2 hours' + interval '10 minutes'"
      );
    } finally {
      await ownerPool.query("ALTER TABLE trades ENABLE TRIGGER USER");
    }

    const page1 = await getMarketHistory(appPool, marketId, {
      bucket: "1h",
      from: isoMinutesAgo(4 * 60),
      to: isoMinutesAgo(-1),
      limit: 1,
    });
    expect(page1.buckets.map((bucket) => bucket.lastPriceCents)).toEqual([52]);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await getMarketHistory(appPool, marketId, {
      bucket: "1h",
      from: isoMinutesAgo(4 * 60),
      to: isoMinutesAgo(-1),
      limit: 1,
      cursor: page1.nextCursor,
    });
    expect(page2.buckets.map((bucket) => bucket.lastPriceCents)).toEqual([57]);
    expect(page2.nextCursor).toBeNull();

    await expect(
      getMarketHistory(appPool, marketId, {
        outcome: "NO",
        bucket: "1h",
        from: isoMinutesAgo(4 * 60),
        to: isoMinutesAgo(-1),
        limit: 1,
        cursor: page1.nextCursor,
      })
    ).rejects.toMatchObject({ code: "invalid_cursor", httpStatus: 400 });

    await expect(
      getMarketHistory(appPool, marketId, {
        outcome: "YES",
        bucket: "5m",
        from: isoMinutesAgo(4 * 60),
        to: isoMinutesAgo(-1),
        limit: 1,
        cursor: page1.nextCursor,
      })
    ).rejects.toMatchObject({ code: "invalid_cursor", httpStatus: 400 });
  });

  it("enforces the window, density, and parameter limits", async () => {
    const user = await createUser(appPool);
    const marketId = await makeMarket("limits");

    await expect(
      getMarketHistory(appPool, marketId, {
        from: isoMinutesAgo(91 * 24 * 60),
        to: isoMinutesAgo(-1),
      })
    ).rejects.toMatchObject({ code: "range_too_large", httpStatus: 400 });

    await expect(
      getMarketHistory(appPool, marketId, {
        bucket: "1m",
        from: isoMinutesAgo(2 * 24 * 60),
        to: isoMinutesAgo(-1),
      })
    ).rejects.toMatchObject({ code: "range_too_large", httpStatus: 400 });

    await expect(
      getMarketHistory(appPool, marketId, {
        from: isoMinutesAgo(0),
        to: isoMinutesAgo(60),
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      getMarketHistory(appPool, marketId, {
        bucket: "2h" as never,
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      getMarketHistory(appPool, marketId, {
        outcome: "MAYBE" as never,
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      getMarketHistory(appPool, marketId, {
        from: "not-a-date",
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      getMarketHistory(appPool, marketId, { limit: 0 })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      getMarketHistory(appPool, marketId, { limit: 501 })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      getMarketHistory(appPool, marketId, { cursor: "broken" })
    ).rejects.toMatchObject({ code: "invalid_cursor" });

    expect(user.userId).toBeTruthy();
  });

  it("serves the history route over HTTP", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 2, 1_000_000n);
    const marketId = await makeMarket("http");
    await mint(users[0]!.userId, users[1]!.userId, marketId, 63, 9n);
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
      const response = await app.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/history?outcome=YES&bucket=1h&limit=10`,
        headers: bearerHeaders(viewerToken),
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.marketId).toBe(marketId);
      expect(body.outcome).toBe("YES");
      expect(body.bucket).toBe("1h");
      expect(body.buckets.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(body)).not.toContain(users[0]!.userId);

      const invalid = await app.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/history?bucket=2h`,
        headers: bearerHeaders(viewerToken),
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error).toBe("validation_error");

      const unauthenticated = await app.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/history`,
      });
      expect(unauthenticated.statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });
});
