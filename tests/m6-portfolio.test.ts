import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOpenMarket } from "../src/lifecycle.js";
import {
  calculatePortfolioPositions,
  getUserPortfolioPositions,
  type PortfolioMarketInfo,
} from "../src/portfolio.js";
import { closeProposeFinalize, MARKET_CREATOR_BOT_ID } from "./m3-helpers.js";
import {
  bearerHeaders,
  cleanupTestDatabase,
  issueTestToken,
  resetAndMigrate,
  type TestUser,
} from "./helpers.js";
import { createFundedUsers } from "./m2-helpers.js";
import { buildServer } from "../src/server.js";
import { placeOrder, type MarketSpecInput } from "../src/market.js";

let ownerPool: Pool;
let appPool: Pool;

beforeAll(async () => {
  const databaseUrls = await resetAndMigrate();
  ownerPool = new Pool({ connectionString: databaseUrls.ownerDatabaseUrl, max: 30 });
  appPool = new Pool({ connectionString: databaseUrls.appDatabaseUrl, max: 30 });
});

afterAll(async () => {
  await Promise.all([ownerPool?.end(), appPool?.end()]);
  await cleanupTestDatabase();
});

function key(): string {
  return randomUUID();
}

function spec(): MarketSpecInput {
  const now = Date.now();
  return {
    question: "Will the M6 portfolio fixture resolve YES?",
    primarySourceName: "Test primary source",
    primarySourceUrl: "https://example.com/primary",
    fallbackSourceName: "Test fallback source",
    fallbackSourceUrl: "https://example.com/fallback",
    resolutionTimezone: "UTC",
    closeTime: new Date(now + 3_600_000).toISOString(),
    tieBreakRule: "Use the primary source; use the fallback if unavailable.",
    postponementRule: "There is no postponement.",
    cancellationRule: "void_at_price",
    cancellationVoidPriceCents: 50,
    lastTradeFallbackPriceCents: 50,
    maxResolutionTime: new Date(now + 7_200_000).toISOString(),
    disputeWindowMinutes: 5,
    disputeDecisionDeadlineMinutes: 4320,
  };
}

async function makeMarket(): Promise<string> {
  const created = await createOpenMarket(appPool, {
    symbol: `M6_PORT_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    takerFeeBps: 700,
    actorId: MARKET_CREATOR_BOT_ID,
    spec: spec(),
  });
  return created.marketId;
}

async function buy(
  user: TestUser,
  marketId: string,
  outcome: "YES" | "NO",
  priceCents: number,
  quantity: bigint
): Promise<void> {
  await placeOrder(appPool, {
    actorId: user.userId,
    idempotencyKey: key(),
    marketId,
    side: "buy",
    outcome,
    priceCents,
    quantity,
  });
}

const noMarkMarket: PortfolioMarketInfo = {
  marketId: "market",
  symbol: "NO_MARK",
  question: "No reliable mark",
  status: "open",
  takerFeeBps: 700,
  markYesPriceBps: null,
  settlementPriceCents: null,
};

describe("M6 portfolio PnL", () => {
  it("keeps PnL unavailable when an open position has no reliable mark", () => {
    const [position] = calculatePortfolioPositions(
      [
        {
          marketId: "market",
          outcome: "YES",
          side: "buy",
          priceCents: 60,
          quantity: "2",
          cashCents: "-120",
          feeCents: "4",
        },
      ],
      new Map([["market", noMarkMarket]])
    );

    expect(position).toMatchObject({
      shares: "2",
      costBasisCents: { numerator: "124", denominator: "1" },
      realizedPnlCents: { numerator: "0", denominator: "1" },
      unrealizedPnlCents: null,
      markPriceBps: null,
      estimatedExitFeeCents: null,
    });
  });

  it("marks NO at the complement of the current YES price", () => {
    const [position] = calculatePortfolioPositions(
      [
        {
          marketId: "market",
          outcome: "NO",
          side: "buy",
          priceCents: 30,
          quantity: "2",
          cashCents: "-60",
          feeCents: "4",
        },
      ],
      new Map([
        [
          "market",
          {
            ...noMarkMarket,
            markYesPriceBps: 7000,
          },
        ],
      ])
    );

    expect(position).toMatchObject({
      markPriceBps: 3000,
      estimatedExitFeeCents: "3",
      costBasisCents: { numerator: "64", denominator: "1" },
      unrealizedPnlCents: { numerator: "-7", denominator: "1" },
    });
  });

  it("includes VOID proceeds for NO shares and clears the settled position", () => {
    const [position] = calculatePortfolioPositions(
      [
        {
          marketId: "market",
          outcome: "NO",
          side: "buy",
          priceCents: 40,
          quantity: "2",
          cashCents: "-80",
          feeCents: "4",
        },
      ],
      new Map([
        [
          "market",
          {
            ...noMarkMarket,
            status: "voided",
            settlementPriceCents: 35,
          },
        ],
      ])
    );

    expect(position).toMatchObject({
      shares: "0",
      costBasisCents: { numerator: "0", denominator: "1" },
      realizedPnlCents: { numerator: "46", denominator: "1" },
      unrealizedPnlCents: { numerator: "0", denominator: "1" },
      estimatedExitFeeCents: "0",
    });
  });

  it("serves self-scoped fee-inclusive PnL through partial fills, sells, and settlement", async () => {
    const [alice, bob] = await createFundedUsers(ownerPool, appPool, 2, 20_000n);
    const marketId = await makeMarket();

    await buy(bob!, marketId, "NO", 40, 4n);
    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 10n,
    });
    await buy(bob!, marketId, "NO", 50, 6n);
    await buy(bob!, marketId, "NO", 60, 5n);
    await buy(alice!, marketId, "YES", 40, 5n);
    await placeOrder(appPool, {
      actorId: alice!.userId,
      idempotencyKey: key(),
      marketId,
      side: "sell",
      outcome: "YES",
      priceCents: 70,
      quantity: 4n,
    });
    await buy(bob!, marketId, "YES", 80, 4n);

    const server = buildServer({ pool: appPool });
    const aliceToken = await issueTestToken(appPool, alice!.userId);
    const bobToken = await issueTestToken(appPool, bob!.userId);
    try {
      const aliceResponse = await server.inject({
        method: "GET",
        url: "/v1/me/portfolio",
        headers: bearerHeaders(aliceToken),
      });
      expect(aliceResponse.statusCode).toBe(200);
      const aliceData = JSON.parse(aliceResponse.body) as {
        positions: Array<{
          marketId: string;
          outcome: string;
          shares: string;
          costBasisCents: { numerator: string; denominator: string };
          realizedPnlCents: { numerator: string; denominator: string };
          unrealizedPnlCents: { numerator: string; denominator: string } | null;
          markPriceBps: number | null;
          estimatedExitFeeCents: string | null;
          feesPaidCents: string;
        }>;
      };
      expect(aliceData.positions).toEqual([
        expect.objectContaining({
          marketId,
          outcome: "YES",
          shares: "11",
          costBasisCents: { numerator: "2992", denominator: "5" },
          realizedPnlCents: { numerator: "312", denominator: "5" },
          unrealizedPnlCents: { numerator: "773", denominator: "5" },
          markPriceBps: 7000,
          estimatedExitFeeCents: "17",
          feesPaidCents: "16",
        }),
      ]);
      expect(aliceResponse.body).not.toContain(bob!.userId);

      const anotherUserResponse = await server.inject({
        method: "GET",
        url: "/v1/me/portfolio",
        headers: bearerHeaders(bobToken),
      });
      expect(anotherUserResponse.statusCode).toBe(200);
      expect(anotherUserResponse.body).not.toContain(alice!.userId);

      const crossUserRequest = await server.inject({
        method: "GET",
        url: `/v1/me/portfolio?userId=${bob!.userId}`,
        headers: bearerHeaders(aliceToken),
      });
      expect(crossUserRequest.statusCode).toBe(400);

      await closeProposeFinalize(appPool, marketId, { outcome: "YES" });
      const settledResponse = await server.inject({
        method: "GET",
        url: "/v1/me/portfolio",
        headers: bearerHeaders(aliceToken),
      });
      const settledData = JSON.parse(settledResponse.body) as {
        positions: Array<{
          shares: string;
          costBasisCents: { numerator: string; denominator: string };
          realizedPnlCents: { numerator: string; denominator: string };
          unrealizedPnlCents: { numerator: string; denominator: string } | null;
        }>;
      };
      expect(settledResponse.statusCode).toBe(200);
      expect(settledData.positions).toEqual([
        expect.objectContaining({
          shares: "0",
          costBasisCents: { numerator: "0", denominator: "1" },
          realizedPnlCents: { numerator: "564", denominator: "1" },
          unrealizedPnlCents: { numerator: "0", denominator: "1" },
        }),
      ]);
    } finally {
      await server.close();
    }
  });
});
