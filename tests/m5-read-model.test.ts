import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { placeOrder } from "../src/market.js";
import { createOpenMarket } from "../src/lifecycle.js";
import type { MarketSpecInput } from "../src/market.js";
import {
  evaluatePermissions,
  type PermissionDecision,
} from "../src/permissions.js";
import {
  getMarketDetail,
  listMarkets,
  type MarketDetail,
  type MarketListItem,
} from "../src/readModel.js";
import { encodeCursor, filterHash } from "../src/pagination.js";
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
  return `m5rm_${token}_${label}`.toLowerCase();
}

function fullSpec(overrides: Partial<MarketSpecInput> = {}): MarketSpecInput {
  const now = Date.now();
  return {
    productType: "event_contract",
    question: "Will the M5 read model return real data?",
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
    ...overrides,
  };
}

async function makeMarket(options: {
  label: string;
  categories?: string[];
  tags?: string[];
  spec?: Partial<MarketSpecInput>;
  visibility?: "global" | "local";
  countryCode?: string | null;
}): Promise<string> {
  const market = await createOpenMarket(appPool, {
    symbol: symbol(options.label),
    actorId: MARKET_CREATOR_BOT_ID,
    categories: options.categories,
    tags: options.tags,
    visibility: options.visibility,
    countryCode: options.countryCode,
    spec: fullSpec(options.spec),
  });
  return market.marketId;
}

function server(limits: {
  readRateLimitPerMinute?: number;
  quoteRateLimitPerMinute?: number;
  adminReadRateLimitPerMinute?: number;
}) {
  return buildServer({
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
      ...limits,
    },
  });
}

async function buy(
  userId: string,
  marketId: string,
  outcome: "YES" | "NO",
  priceCents: number,
  quantity: bigint
): Promise<void> {
  await placeOrder(appPool, {
    actorId: userId,
    idempotencyKey: randomUUID(),
    marketId,
    side: "buy",
    outcome,
    priceCents,
    quantity,
  });
}

describe("M5 market read model", () => {
  it("returns null pricing rather than inventing a 50% market", async () => {
    const user = await createUser(appPool);
    const marketId = await makeMarket({
      label: "empty",
      categories: ["culture"],
    });

    const page = await listMarkets(appPool, {
      userId: user.userId,
      tags: [],
      category: "culture",
      limit: 100,
    });
    const item = page.markets.find((market) => market.marketId === marketId);
    expect(item).toBeDefined();
    expect(item!.pricing).toEqual({
      lastTradeYesPriceCents: null,
      impliedProbabilityBps: null,
      impliedProbabilitySource: "unavailable",
      change24hBps: null,
      volume24hShares: "0",
      volume24hCents: "0",
      bestBidCents: null,
      bestAskCents: null,
      spreadCents: null,
    });
    expect(item).not.toHaveProperty("book");
    expect(item).not.toHaveProperty("depth");

    const detail = await getMarketDetail(appPool, marketId);
    expect(detail.pricing).toMatchObject({
      lastTrade: null,
      lastTradeYesPriceCents: null,
      lastTradeNoPriceCents: null,
      lastTradeAt: null,
      prior24hYesPriceCents: null,
      change24hBps: null,
      impliedProbabilityBps: null,
      impliedProbabilitySource: "unavailable",
      volume24hShares: "0",
      volume24hCents: "0",
      bestBidCents: null,
      bestAskCents: null,
      spreadCents: null,
    });
    expect(detail.pricing.book).toEqual({
      yes: { bids: [], asks: [] },
      no: { bids: [], asks: [] },
    });
    expect(detail.pricing.depth).toEqual({
      yes: {
        bid: { "1": null, "2": null, "5": null },
        ask: { "1": null, "2": null, "5": null },
      },
      no: {
        bid: { "1": null, "2": null, "5": null },
        ask: { "1": null, "2": null, "5": null },
      },
    });
    expect(detail).not.toHaveProperty("permissions");
    expect(detail.publicLog.url).toBe(`/v1/markets/${marketId}/log`);
    expect(detail.publicLog.entryCount).toBeGreaterThanOrEqual(1);
  });

  it("searches visible market questions and symbols without revealing hidden local markets", async () => {
    const user = await createUser(appPool);
    const visibleQuestion = await makeMarket({
      label: "orionsignalquestion",
      categories: ["culture"],
      spec: { question: "Will the public OrionSignal event happen?" },
    });
    const visibleSymbol = await makeMarket({
      label: "orionsignal",
      categories: ["culture"],
      spec: { question: "Does the second visible test market pass?" },
    });
    const hiddenLocal = await makeMarket({
      label: "hiddenorionsignal",
      categories: ["culture"],
      visibility: "local",
      countryCode: "CA",
      spec: { question: "Will HiddenOnlyZZ and OrionSignal appear?" },
    });

    const page = await listMarkets(appPool, {
      userId: user.userId,
      search: "  ORIONSIGNAL ",
      category: "culture",
      sort: "symbol",
      limit: 100,
    });
    const visibleIds = page.markets.map((market) => market.marketId);
    expect(page.filters.search).toBe("ORIONSIGNAL");
    expect(visibleIds).toContain(visibleQuestion);
    expect(visibleIds).toContain(visibleSymbol);
    expect(visibleIds).not.toContain(hiddenLocal);
    expect(
      page.markets.some((market) => market.question?.includes("HiddenOnlyZZ"))
    ).toBe(false);

    const hiddenOnly = await listMarkets(appPool, {
      userId: user.userId,
      search: "HiddenOnlyZZ",
      category: "culture",
      limit: 100,
    });
    expect(hiddenOnly.markets).toEqual([]);

    const firstPage = await listMarkets(appPool, {
      userId: user.userId,
      search: "orionsignal",
      category: "culture",
      sort: "symbol",
      limit: 1,
    });
    expect(firstPage.nextCursor).not.toBeNull();
    await expect(
      listMarkets(appPool, {
        userId: user.userId,
        search: "second",
        category: "culture",
        sort: "symbol",
        limit: 1,
        cursor: firstPage.nextCursor,
      })
    ).rejects.toMatchObject({ code: "invalid_cursor", httpStatus: 400 });
    await expect(
      listMarkets(appPool, {
        userId: user.userId,
        search: "x".repeat(101),
        category: "culture",
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    const tokenValue = await issueTestToken(appPool, user.userId);
    const app = server({});
    try {
      const response = await app.inject({
        method: "GET",
        url: "/v1/markets?search=OrionSignal&category=culture&limit=100",
        headers: {
          ...bearerHeaders(tokenValue),
          "x-praxis-country": "US",
          "x-praxis-region": "NV",
        },
      });
      expect(response.statusCode).toBe(200);
      const responseMarkets = response.json().markets as Array<{
        marketId: string;
        question: string | null;
      }>;
      expect(responseMarkets.map((market) => market.marketId)).toContain(
        visibleQuestion
      );
      expect(responseMarkets.map((market) => market.marketId)).toContain(
        visibleSymbol
      );
      expect(responseMarkets.map((market) => market.marketId)).not.toContain(
        hiddenLocal
      );
      expect(
        responseMarkets.some((market) =>
          market.question?.includes("HiddenOnlyZZ")
        )
      ).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("derives the implied probability from the effective-book midpoint", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 2, 1_000_000n);
    const marketId = await makeMarket({
      label: "midpoint",
      categories: ["culture"],
      tags: ["policy"],
    });

    // A buy YES at 60 is a YES bid at 60 and an effective NO ask at 40.
    await buy(users[0]!.userId, marketId, "YES", 60, 500n);
    // A buy NO at 39 is a NO bid at 39 and an effective YES ask at 61.
    await buy(users[1]!.userId, marketId, "NO", 39, 300n);

    const detail = await getMarketDetail(appPool, marketId);
    expect(detail.pricing.bestBidCents).toBe(60);
    expect(detail.pricing.bestAskCents).toBe(61);
    expect(detail.pricing.spreadCents).toBe(1);
    expect(detail.pricing.impliedProbabilityBps).toBe(6050);
    expect(detail.pricing.impliedProbabilitySource).toBe("book_midpoint");
    expect(detail.pricing.lastTradeYesPriceCents).toBeNull();
    expect(detail.pricing.book).toEqual({
      yes: {
        bids: [{ priceCents: 60, quantity: "500" }],
        asks: [{ priceCents: 61, quantity: "300" }],
      },
      no: {
        bids: [{ priceCents: 39, quantity: "300" }],
        asks: [{ priceCents: 40, quantity: "500" }],
      },
    });
    expect(detail.pricing.depth).toEqual({
      yes: {
        bid: { "1": "500", "2": "500", "5": "500" },
        ask: { "1": "300", "2": "300", "5": "300" },
      },
      no: {
        bid: { "1": "300", "2": "300", "5": "300" },
        ask: { "1": "500", "2": "500", "5": "500" },
      },
    });

    const page = await listMarkets(appPool, {
      userId: users[0]!.userId,
      tags: ["policy"],
      limit: 100,
    });
    const item = page.markets.find((market) => market.marketId === marketId);
    expect(item!.pricing).toMatchObject({
      bestBidCents: 60,
      bestAskCents: 61,
      spreadCents: 1,
      impliedProbabilityBps: 6050,
      impliedProbabilitySource: "book_midpoint",
    });

    const empty = await listMarkets(appPool, {
      userId: users[0]!.userId,
      tags: ["health"],
      limit: 100,
    });
    expect(empty.markets).toHaveLength(0);
  });

  it("falls back to the last executed YES price and computes 24h change and taker volume", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 3, 1_000_000n);
    const marketId = await makeMarket({
      label: "lasttrade",
      tags: ["economy"],
    });

    // Mint at YES 58, then age the trade past the 24h window. Trades are
    // append-only in production, so the fixture briefly disables the
    // append-only triggers to place an already-executed trade in the past.
    await buy(users[0]!.userId, marketId, "YES", 58, 5n);
    await buy(users[1]!.userId, marketId, "NO", 42, 5n);
    await ownerPool.query("ALTER TABLE trades DISABLE TRIGGER USER");
    try {
      await ownerPool.query(
        `UPDATE trades SET created_at = now() - interval '25 hours'
          WHERE market_id = $1`,
        [marketId]
      );
    } finally {
      await ownerPool.query("ALTER TABLE trades ENABLE TRIGGER USER");
    }

    // Mint at YES 61 inside the 24h window.
    await buy(users[0]!.userId, marketId, "YES", 61, 10n);
    await buy(users[2]!.userId, marketId, "NO", 39, 10n);

    const detail = await getMarketDetail(appPool, marketId);
    expect(detail.pricing.book.yes).toEqual({ bids: [], asks: [] });
    expect(detail.pricing.book.no).toEqual({ bids: [], asks: [] });
    expect(detail.pricing.lastTradeYesPriceCents).toBe(61);
    expect(detail.pricing.lastTradeNoPriceCents).toBe(39);
    expect(detail.pricing.lastTrade).toMatchObject({
      takerOutcome: "NO",
      yesPriceCents: 61,
      noPriceCents: 39,
    });
    expect(detail.pricing.prior24hYesPriceCents).toBe(58);
    expect(detail.pricing.change24hBps).toBe(300);
    expect(detail.pricing.impliedProbabilityBps).toBe(6100);
    expect(detail.pricing.impliedProbabilitySource).toBe("last_trade");
    expect(detail.pricing.volume24hShares).toBe("10");
    expect(detail.pricing.volume24hCents).toBe("390");

    const page = await listMarkets(appPool, {
      userId: users[0]!.userId,
      tags: ["economy"],
      limit: 100,
    });
    const item = page.markets.find((market) => market.marketId === marketId);
    expect(item!.pricing).toMatchObject({
      lastTradeYesPriceCents: 61,
      impliedProbabilityBps: 6100,
      impliedProbabilitySource: "last_trade",
      change24hBps: 300,
      volume24hShares: "10",
      volume24hCents: "390",
      bestBidCents: null,
      bestAskCents: null,
      spreadCents: null,
    });
  });

  it("reflects NO transfers in implied probability and pricing", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 3, 1_000_000n);
    const marketId = await makeMarket({
      label: "notransfer",
      tags: ["economy"],
    });

    // Mint 10 pairs at 50c so user 1 holds 10 NO shares.
    await buy(users[0]!.userId, marketId, "YES", 50, 10n);
    await buy(users[1]!.userId, marketId, "NO", 50, 10n);

    // User 1 sells 5 NO to User 2 at 40c (a NO transfer).
    await placeOrder(appPool, {
      actorId: users[1]!.userId,
      idempotencyKey: randomUUID(),
      marketId,
      side: "sell",
      outcome: "NO",
      priceCents: 40,
      quantity: 5n,
    });
    await placeOrder(appPool, {
      actorId: users[2]!.userId,
      idempotencyKey: randomUUID(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 5n,
    });

    const detail = await getMarketDetail(appPool, marketId);
    expect(detail.pricing.lastTradeYesPriceCents).toBe(60);
    expect(detail.pricing.lastTradeNoPriceCents).toBe(40);
    expect(detail.pricing.impliedProbabilityBps).toBe(6000);
    expect(detail.pricing.impliedProbabilitySource).toBe("last_trade");
    expect(detail.pricing.lastTrade).toMatchObject({
      takerOutcome: "NO",
      yesPriceCents: 60,
      noPriceCents: 40,
    });
  });

  it("reports a one-sided book as unavailable instead of 50%", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 1, 1_000_000n);
    const marketId = await makeMarket({
      label: "onesided",
      tags: ["health"],
    });
    await buy(users[0]!.userId, marketId, "YES", 63, 7n);

    const detail = await getMarketDetail(appPool, marketId);
    expect(detail.pricing.bestBidCents).toBe(63);
    expect(detail.pricing.bestAskCents).toBeNull();
    expect(detail.pricing.spreadCents).toBeNull();
    expect(detail.pricing.impliedProbabilityBps).toBeNull();
    expect(detail.pricing.impliedProbabilitySource).toBe("unavailable");
    expect(detail.pricing.depth.yes.bid).toEqual({
      "1": "7",
      "2": "7",
      "5": "7",
    });
    expect(detail.pricing.depth.yes.ask).toEqual({
      "1": null,
      "2": null,
      "5": null,
    });
    // The same resting buy is an effective NO ask at 37, not a NO bid.
    expect(detail.pricing.depth.no.bid).toEqual({
      "1": null,
      "2": null,
      "5": null,
    });
    expect(detail.pricing.depth.no.ask).toEqual({
      "1": "7",
      "2": "7",
      "5": "7",
    });

    const page = await listMarkets(appPool, {
      userId: users[0]!.userId,
      tags: ["health"],
      limit: 100,
    });
    const item = page.markets.find((market) => market.marketId === marketId);
    expect(item!.pricing).toMatchObject({
      bestBidCents: 63,
      bestAskCents: null,
      spreadCents: null,
      impliedProbabilityBps: null,
      impliedProbabilitySource: "unavailable",
    });
  });

  it("caps each effective side at 20 levels", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 1, 1_000_000n);
    const marketId = await makeMarket({
      label: "depthcap",
      tags: ["regulation"],
    });
    for (let price = 99; price >= 79; price -= 1) {
      await buy(users[0]!.userId, marketId, "YES", price, 1n);
    }

    const detail = await getMarketDetail(appPool, marketId);
    expect(detail.pricing.book.yes.bids).toHaveLength(20);
    expect(detail.pricing.book.yes.bids[0]).toEqual({
      priceCents: 99,
      quantity: "1",
    });
    expect(detail.pricing.book.yes.bids[19]).toEqual({
      priceCents: 80,
      quantity: "1",
    });
    expect(
      detail.pricing.book.yes.bids.some((level) => level.priceCents === 79)
    ).toBe(false);
    expect(detail.pricing.book.no.asks).toHaveLength(20);
    expect(detail.pricing.depth.yes.bid).toEqual({
      "1": "2",
      "2": "3",
      "5": "6",
    });
  });

  it("filters, sorts, pages, and rejects malformed cursors", async () => {
    const user = await createUser(appPool);
    const now = Date.now();
    const closeOffsets = [5, 1, 3, 2, 4];
    const labels = ["a", "b", "c", "d", "e"];
    const tagSets: string[][] = [["ai"], ["ai", "climate"], ["climate"], ["ai"], []];
    for (let index = 0; index < labels.length; index += 1) {
      await makeMarket({
        label: `sort${labels[index]}`,
        categories: ["science"],
        tags: tagSets[index]!,
        spec: {
          closeTime: new Date(
            now + closeOffsets[index]! * 24 * 60 * 60 * 1000
          ).toISOString(),
        },
      });
    }

    const bySymbol = await listMarkets(appPool, {
      userId: user.userId,
      category: "science",
      sort: "symbol",
      limit: 2,
    });
    expect(bySymbol.markets.map((market) => market.symbol)).toEqual([
      symbol("sorta"),
      symbol("sortb"),
    ]);
    expect(bySymbol.nextCursor).not.toBeNull();

    const page2 = await listMarkets(appPool, {
      userId: user.userId,
      category: "science",
      sort: "symbol",
      limit: 2,
      cursor: bySymbol.nextCursor,
    });
    expect(page2.markets.map((market) => market.symbol)).toEqual([
      symbol("sortc"),
      symbol("sortd"),
    ]);
    const page3 = await listMarkets(appPool, {
      userId: user.userId,
      category: "science",
      sort: "symbol",
      limit: 2,
      cursor: page2.nextCursor,
    });
    expect(page3.markets.map((market) => market.symbol)).toEqual([
      symbol("sorte"),
    ]);
    expect(page3.nextCursor).toBeNull();

    const anyAi = await listMarkets(appPool, {
      userId: user.userId,
      category: "science",
      tags: ["ai"],
      tagMode: "any",
      sort: "symbol",
      limit: 100,
    });
    expect(anyAi.markets.map((market) => market.symbol)).toEqual([
      symbol("sorta"),
      symbol("sortb"),
      symbol("sortd"),
    ]);

    const allAiClimate = await listMarkets(appPool, {
      userId: user.userId,
      category: "science",
      tags: ["ai", "climate"],
      tagMode: "all",
      sort: "symbol",
      limit: 100,
    });
    expect(allAiClimate.markets.map((market) => market.symbol)).toEqual([
      symbol("sortb"),
    ]);

    const closing = await listMarkets(appPool, {
      userId: user.userId,
      category: "science",
      sort: "closing_soon",
      limit: 2,
    });
    expect(closing.markets.map((market) => market.symbol)).toEqual([
      symbol("sortb"),
      symbol("sortd"),
    ]);
    expect(closing.nextCursor).not.toBeNull();

    await expect(
      listMarkets(appPool, {
        userId: user.userId,
        category: "science",
        sort: "symbol",
        limit: 2,
        cursor: bySymbol.nextCursor,
      }).then(() => undefined)
    ).resolves.toBeUndefined();

    await expect(
      listMarkets(appPool, {
        userId: user.userId,
        category: "weather",
        sort: "symbol",
        limit: 2,
        cursor: bySymbol.nextCursor,
      })
    ).rejects.toMatchObject({ code: "invalid_cursor", httpStatus: 400 });

    await expect(
      listMarkets(appPool, {
        userId: user.userId,
        tags: [],
        cursor: "not-a-cursor",
      })
    ).rejects.toMatchObject({ code: "invalid_cursor", httpStatus: 400 });

    await expect(
      listMarkets(appPool, {
        userId: user.userId,
        statuses: ["draft" as never],
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      listMarkets(appPool, {
        userId: user.userId,
        category: "not-a-category",
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      listMarkets(appPool, {
        userId: user.userId,
        tags: ["not-a-tag"],
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    const deduped = await listMarkets(appPool, {
      userId: user.userId,
      category: "science",
      tags: ["ai", "ai"],
      sort: "symbol",
      limit: 100,
    });
    expect(deduped.filters.tags).toEqual(["ai"]);
    expect(deduped.markets.map((market) => market.symbol)).toEqual([
      symbol("sorta"),
      symbol("sortb"),
      symbol("sortd"),
    ]);

    await expect(
      listMarkets(appPool, {
        userId: user.userId,
        tags: [
          "ai",
          "awards",
          "climate",
          "conflict",
          "crypto",
          "economy",
          "election",
          "health",
          "policy",
          "regulation",
          "unknown-tag",
        ],
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      listMarkets(appPool, { userId: user.userId, limit: 0 })
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      listMarkets(appPool, { userId: user.userId, limit: 101 })
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      listMarkets(appPool, { userId: user.userId, limit: "2.5" })
    ).rejects.toMatchObject({ code: "validation_error" });
  });

  it("sorts by the taker notional of the last 24 hours", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 2, 1_000_000n);
    const high = await makeMarket({ label: "volhigh", categories: ["other"] });
    const low = await makeMarket({ label: "vollaw", categories: ["other"] });

    await buy(users[0]!.userId, high, "YES", 60, 10n);
    await buy(users[1]!.userId, high, "NO", 40, 10n);
    await buy(users[0]!.userId, low, "YES", 40, 5n);
    await buy(users[1]!.userId, low, "NO", 60, 5n);

    const first = await listMarkets(appPool, {
      userId: users[0]!.userId,
      category: "other",
      sort: "volume_24h",
      limit: 1,
    });
    expect(first.markets.map((market) => market.marketId)).toEqual([high]);
    expect(first.markets[0]!.pricing.volume24hShares).toBe("10");
    expect(first.markets[0]!.pricing.volume24hCents).toBe("400");
    expect(first.nextCursor).not.toBeNull();

    const second = await listMarkets(appPool, {
      userId: users[0]!.userId,
      category: "other",
      sort: "volume_24h",
      limit: 1,
      cursor: first.nextCursor,
    });
    expect(second.markets.map((market) => market.marketId)).toEqual([low]);
    expect(second.markets[0]!.pricing.volume24hShares).toBe("5");
    expect(second.markets[0]!.pricing.volume24hCents).toBe("300");
    expect(second.nextCursor).toBeNull();
  });

  it("matches batch permissions with the single-market decision", async () => {
    const normal = await createUser(appPool);
    const restricted = await createUser(appPool);
    await ownerPool.query(
      `INSERT INTO account_restrictions (user_id, restriction_type, reason, starts_at)
       VALUES ($1, 'compliance', 'M5 batch permission test', clock_timestamp() - interval '1 hour')`,
      [restricted.userId]
    );
    const sanctioned = await createUser(appPool, { residencyCountry: "IR" });
    const marketId = await makeMarket({
      label: "batchperm",
      categories: ["weather"],
    });

    for (const user of [normal, restricted, sanctioned]) {
      const page = await listMarkets(appPool, {
        userId: user.userId,
        category: "weather",
        limit: 100,
      });
      const item = page.markets.find(
        (market: MarketListItem) => market.marketId === marketId
      );
      expect(item).toBeDefined();
      const single: PermissionDecision = await evaluatePermissions(appPool, {
        userId: user.userId,
        marketId,
      });
      expect(item!.permissions).toEqual(single);
    }

    const restrictedPage = await listMarkets(appPool, {
      userId: restricted.userId,
      category: "weather",
      limit: 100,
    });
    expect(
      restrictedPage.markets.find((market) => market.marketId === marketId)!
        .permissions.can_trade
    ).toBe(false);
    expect(
      restrictedPage.markets.find((market) => market.marketId === marketId)!
        .permissions.restriction_reason
    ).toBe("M5 batch permission test");
  });

  it("uses a constant number of queries for list and detail", async () => {
    const user = await createUser(appPool);
    await makeMarket({ label: "budget", categories: ["weather"] });

    let count = 0;
    const counting = {
      query: (text: string, values?: unknown[]) => {
        count += 1;
        return values === undefined
          ? appPool.query(text)
          : appPool.query(text, values);
      },
    } as unknown as Pool;

    await listMarkets(counting, {
      userId: user.userId,
      statuses: ["open"],
      limit: 5,
    });
    expect(count).toBe(5);

    const marketId = await makeMarket({
      label: "budgetdetail",
      categories: ["weather"],
    });
    count = 0;
    const detail = await getMarketDetail(counting, marketId);
    expect(detail.marketId).toBe(marketId);
    expect(count).toBe(4);
  });

  it("serves detail over HTTP, hides another country's local market, and rate-limits reads", async () => {
    const user = await createUser(appPool);
    const tokenValue = await issueTestToken(appPool, user.userId);
    const usMarket = await makeMarket({
      label: "localus",
      categories: ["weather"],
      spec: {},
      visibility: "local",
      countryCode: "US",
    });
    const caMarket = await makeMarket({
      label: "localca",
      categories: ["weather"],
      spec: {},
      visibility: "local",
      countryCode: "CA",
    });

    const app = server({});
    try {
      const headers = {
        ...bearerHeaders(tokenValue),
        "x-praxis-country": "US",
        "x-praxis-region": "NV",
      };
      const us = await app.inject({
        method: "GET",
        url: `/v1/markets/${usMarket}`,
        headers,
      });
      expect(us.statusCode).toBe(200);
      expect(us.json().marketId).toBe(usMarket);
      expect(us.json()).not.toHaveProperty("permissions");
      expect(us.json().pricing.impliedProbabilitySource).toBe("unavailable");

      const ca = await app.inject({
        method: "GET",
        url: `/v1/markets/${caMarket}`,
        headers,
      });
      expect(ca.statusCode).toBe(403);
      expect(ca.json().error).toBe("permission_denied");

      const missing = await app.inject({
        method: "GET",
        url: `/v1/markets/${randomUUID()}`,
        headers,
      });
      expect(missing.statusCode).toBe(404);
      expect(missing.json().error).toBe("market_not_found");

      const localScope = await app.inject({
        method: "GET",
        url: "/v1/markets?scope=local&limit=100",
        headers,
      });
      expect(localScope.statusCode).toBe(200);
      const ids = localScope
        .json()
        .markets.map((market: { marketId: string }) => market.marketId);
      expect(ids).toContain(usMarket);
      expect(ids).not.toContain(caMarket);

      const unauthenticated = await app.inject({
        method: "GET",
        url: `/v1/markets/${usMarket}`,
      });
      expect(unauthenticated.statusCode).toBe(401);
    } finally {
      await app.close();
    }

    const limited = server({ readRateLimitPerMinute: 2 });
    try {
      const tokenHeader = bearerHeaders(tokenValue);
      expect(
        (
          await limited.inject({
            method: "GET",
            url: "/v1/categories",
            headers: tokenHeader,
          })
        ).statusCode
      ).toBe(200);
      expect(
        (
          await limited.inject({
            method: "GET",
            url: "/v1/tags",
            headers: tokenHeader,
          })
        ).statusCode
      ).toBe(200);
      const blocked = await limited.inject({
        method: "GET",
        url: "/v1/categories",
        headers: tokenHeader,
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json().error).toBe("rate_limited");
      expect(blocked.headers["retry-after"]).toBe("60");
    } finally {
      await limited.close();
    }
  }, 60_000);
});

describe("M5 public log verification read limit", () => {
  it("applies the configured read limit to public-log verification", async () => {
    const user = await createUser(appPool);
    const tokenValue = await issueTestToken(appPool, user.userId);
    const marketId = await makeMarket({ label: "verifylimit" });
    const app = server({ readRateLimitPerMinute: 1 });
    const headers = bearerHeaders(tokenValue);

    try {
      const first = await app.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/log/verify`,
        headers,
      });
      const second = await app.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/log/verify`,
        headers,
      });
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(429);
    } finally {
      await app.close();
    }
  });
});

describe("M5 cursor validation", () => {
  it("rejects a cursor with the wrong key tuple before querying", async () => {
    const user = await createUser(appPool);
    const statuses = ["closed", "open", "proposed", "resolved", "voided"];
    const hash = filterHash({
      status: statuses,
      category: null,
      tags: [],
      tagMode: "any",
      productType: null,
      visibility: null,
    });
    const cursor = encodeCursor("recent", hash, [
      "2025-01-01T00:00:00.000Z",
      "not-a-uuid",
    ]);

    await expect(
      listMarkets(appPool, { userId: user.userId, cursor })
    ).rejects.toMatchObject({ code: "invalid_cursor" });
  });

  it("rejects a cursor with the wrong number of keys", async () => {
    const user = await createUser(appPool);
    const statuses = ["closed", "open", "proposed", "resolved", "voided"];
    const hash = filterHash({
      status: statuses,
      category: null,
      tags: [],
      tagMode: "any",
      productType: null,
      visibility: null,
    });
    const cursor = encodeCursor("recent", hash, [
      "2025-01-01T00:00:00.000Z",
    ]);

    await expect(
      listMarkets(appPool, { userId: user.userId, cursor })
    ).rejects.toMatchObject({ code: "invalid_cursor" });
  });
});
