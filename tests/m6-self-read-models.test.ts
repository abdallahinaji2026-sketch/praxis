import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeMarket, placeOrder, type MarketSpecInput } from "../src/market.js";
import { createOpenMarket, proposeResolution } from "../src/lifecycle.js";
import { buildServer } from "../src/server.js";
import {
  bearerHeaders,
  cleanupTestDatabase,
  issueTestToken,
  resetAndMigrate,
  SYSTEM_USER_ID,
  type TestUser,
} from "./helpers.js";
import {
  MARKET_CREATOR_BOT_ID,
  RESOLVER_BOT_ID,
} from "./m3-helpers.js";
import { createFundedUsers } from "./m2-helpers.js";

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
    question: "Will the M6 read-model fixture resolve YES?",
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

async function makeOpenMarket(): Promise<string> {
  const created = await createOpenMarket(appPool, {
    symbol: `M6_READ_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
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

async function tradeBothOutcomes(
  marketId: string,
  first: TestUser,
  second: TestUser
): Promise<void> {
  await buy(first, marketId, "YES", 50, 10n);
  await buy(second, marketId, "NO", 50, 10n);
  await buy(first, marketId, "NO", 40, 10n);
  await buy(second, marketId, "YES", 60, 10n);
}

describe("M6 self-scoped read models", () => {
  it("pages only the authenticated user's current positions and open orders", async () => {
    const [alice, bob] = await createFundedUsers(ownerPool, appPool, 2, 20_000n);
    const marketId = await makeOpenMarket();
    await tradeBothOutcomes(marketId, alice!, bob!);
    await buy(alice!, marketId, "YES", 25, 2n);
    await buy(alice!, marketId, "NO", 25, 2n);
    await buy(bob!, marketId, "YES", 20, 2n);

    const server = buildServer({ pool: appPool });
    const aliceToken = await issueTestToken(appPool, alice!.userId);
    const bobToken = await issueTestToken(appPool, bob!.userId);
    try {
      const positionsPage1 = await server.inject({
        method: "GET",
        url: "/v1/me/positions?limit=1",
        headers: bearerHeaders(aliceToken),
      });
      expect(positionsPage1.statusCode).toBe(200);
      const firstPositions = JSON.parse(positionsPage1.body) as {
        positions: Array<{ userId: string; marketId: string; outcome: string }>;
        nextCursor: string | null;
      };
      expect(firstPositions.positions).toHaveLength(1);
      expect(firstPositions.positions[0]?.userId).toBe(alice!.userId);
      expect(firstPositions.positions[0]?.marketId).toBe(marketId);
      expect(firstPositions.nextCursor).toBeTruthy();

      const positionsPage2 = await server.inject({
        method: "GET",
        url: `/v1/me/positions?limit=1&cursor=${firstPositions.nextCursor}`,
        headers: bearerHeaders(aliceToken),
      });
      const secondPositions = JSON.parse(positionsPage2.body) as {
        positions: Array<{ userId: string; marketId: string; outcome: string }>;
        nextCursor: string | null;
      };
      expect(positionsPage2.statusCode).toBe(200);
      expect(secondPositions.positions).toHaveLength(1);
      expect(secondPositions.positions[0]?.userId).toBe(alice!.userId);
      expect(new Set([
        firstPositions.positions[0]?.outcome,
        secondPositions.positions[0]?.outcome,
      ])).toEqual(new Set(["YES", "NO"]));
      expect(secondPositions.nextCursor).toBeNull();

      const ordersPage1 = await server.inject({
        method: "GET",
        url: "/v1/me/open-orders?limit=1",
        headers: bearerHeaders(aliceToken),
      });
      const firstOrders = JSON.parse(ordersPage1.body) as {
        orders: Array<{ id: string; userId: string; marketId: string }>;
        nextCursor: string | null;
      };
      expect(ordersPage1.statusCode).toBe(200);
      expect(firstOrders.orders).toHaveLength(1);
      expect(firstOrders.orders[0]?.userId).toBe(alice!.userId);
      expect(firstOrders.nextCursor).toBeTruthy();

      const ordersPage2 = await server.inject({
        method: "GET",
        url: `/v1/me/open-orders?limit=1&cursor=${firstOrders.nextCursor}`,
        headers: bearerHeaders(aliceToken),
      });
      const secondOrders = JSON.parse(ordersPage2.body) as {
        orders: Array<{ id: string; userId: string; marketId: string }>;
        nextCursor: string | null;
      };
      expect(ordersPage2.statusCode).toBe(200);
      expect(secondOrders.orders).toHaveLength(1);
      expect(secondOrders.orders[0]?.userId).toBe(alice!.userId);
      expect(secondOrders.orders[0]?.id).not.toBe(firstOrders.orders[0]?.id);

      for (const url of [
        `/v1/me/positions?userId=${bob!.userId}`,
        `/v1/me/open-orders?userId=${bob!.userId}`,
      ]) {
        const response = await server.inject({
          method: "GET",
          url,
          headers: bearerHeaders(aliceToken),
        });
        expect(response.statusCode).toBe(400);
        expect(response.body).not.toContain(bob!.userId);
      }

      const bobOrders = await server.inject({
        method: "GET",
        url: "/v1/me/open-orders",
        headers: bearerHeaders(bobToken),
      });
      const ownOrders = JSON.parse(bobOrders.body) as {
        orders: Array<{ userId: string }>;
      };
      expect(bobOrders.statusCode).toBe(200);
      expect(ownOrders.orders).toHaveLength(1);
      expect(ownOrders.orders[0]?.userId).toBe(bob!.userId);
    } finally {
      await server.close();
    }
  });
});

describe("M6 current-position dispute eligibility", () => {
  it("rejects users with only trade history in both the API and database", async () => {
    const [pastHolder, currentHolder, noHistory] = await createFundedUsers(
      ownerPool,
      appPool,
      3,
      20_000n
    );
    const marketId = await makeOpenMarket();
    await tradeBothOutcomes(marketId, pastHolder!, currentHolder!);

    await placeOrder(appPool, {
      actorId: pastHolder!.userId,
      idempotencyKey: key(),
      marketId,
      side: "sell",
      outcome: "YES",
      priceCents: 50,
      quantity: 10n,
    });
    await buy(currentHolder!, marketId, "YES", 50, 10n);
    await placeOrder(appPool, {
      actorId: pastHolder!.userId,
      idempotencyKey: key(),
      marketId,
      side: "sell",
      outcome: "NO",
      priceCents: 50,
      quantity: 10n,
    });
    await buy(currentHolder!, marketId, "NO", 50, 10n);

    const holdings = await ownerPool.query<{ open_positions: string }>(
      `SELECT count(*)::text AS open_positions
         FROM share_accounts
        WHERE user_id = $1
          AND market_id = $2
          AND account_type = 'user_position'
          AND balance_shares <> 0`,
      [pastHolder!.userId, marketId]
    );
    expect(holdings.rows[0]?.open_positions).toBe("0");
    const historicalTrades = await ownerPool.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM trade_legs tl
         JOIN orders o ON o.id = tl.order_id
        WHERE o.user_id = $1 AND o.market_id = $2`,
      [pastHolder!.userId, marketId]
    );
    expect(Number(historicalTrades.rows[0]?.count)).toBeGreaterThan(0);

    await closeMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key(),
      marketId,
    });
    const proposal = await proposeResolution(appPool, {
      actorId: RESOLVER_BOT_ID,
      idempotencyKey: key(),
      marketId,
      outcome: "YES",
      evidenceUrl: "https://example.com/evidence",
      notes: "Test proposal",
    });

    await expect(
      ownerPool.query(
        `INSERT INTO disputes
           (market_id, proposal_id, opened_by, reason, opened_at, decision_deadline_at)
         VALUES ($1, $2, $3, 'Past trade only', clock_timestamp(), clock_timestamp())`,
        [marketId, proposal.result.proposal.id, pastHolder!.userId]
      )
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "dispute_opener_ineligible",
    });

    const server = buildServer({ pool: appPool });
    const pastHolderToken = await issueTestToken(appPool, pastHolder!.userId);
    const noHistoryToken = await issueTestToken(appPool, noHistory!.userId);
    const currentHolderToken = await issueTestToken(appPool, currentHolder!.userId);
    try {
      for (const token of [pastHolderToken, noHistoryToken]) {
        const response = await server.inject({
          method: "POST",
          url: `/v1/markets/${marketId}/disputes`,
          headers: {
            ...bearerHeaders(token),
            "idempotency-key": key(),
          },
          payload: { reason: "I do not hold shares now" },
        });
        expect(response.statusCode).toBe(409);
        expect(JSON.parse(response.body).error).toBe("dispute_error");
      }

      const currentHolderResponse = await server.inject({
        method: "POST",
        url: `/v1/markets/${marketId}/disputes`,
        headers: {
          ...bearerHeaders(currentHolderToken),
          "idempotency-key": key(),
        },
        payload: { reason: "I still hold a position" },
      });
      expect(currentHolderResponse.statusCode).toBe(201);
      expect(JSON.parse(currentHolderResponse.body).status).toBe("open");
    } finally {
      await server.close();
    }
  });
});
