import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  getFinalizationQueue,
  getKycQueue,
  requireComplianceQueueRole,
} from "../src/adminReads.js";
import { submitKyc } from "../src/auth.js";
import {
  closeMarket,
  placeOrder,
  type MarketSpecInput,
} from "../src/market.js";
import {
  createOpenMarket,
  decideDispute,
  openDispute,
  proposeResolution,
} from "../src/lifecycle.js";
import { buildServer } from "../src/server.js";
import { createFundedUsers } from "./m2-helpers.js";
import {
  DISPUTE_REVIEWER_BOT_ID,
  RESOLVER_BOT_ID,
  grantRole,
} from "./m3-helpers.js";
import {
  SYSTEM_USER_ID,
  bearerHeaders,
  cleanupTestDatabase,
  createUser,
  getTestDatabaseUrls,
  issueTestToken,
  resetAndMigrate,
} from "./helpers.js";

let ownerPool: Pool;
let appPool: Pool;

beforeAll(async () => {
  await resetAndMigrate();
  const databaseUrls = getTestDatabaseUrls();
  ownerPool = new Pool({ connectionString: databaseUrls.ownerDatabaseUrl });
  appPool = new Pool({ connectionString: databaseUrls.appDatabaseUrl });
});

afterAll(async () => {
  await ownerPool.end();
  await appPool.end();
  await cleanupTestDatabase();
});

function key(): string {
  return randomUUID();
}

function fullSpec(overrides: Partial<MarketSpecInput> = {}): MarketSpecInput {
  const now = Date.now();
  return {
    productType: "event_contract",
    question: "Will the manual finalization queue include this proposal?",
    primarySourceName: "Primary",
    primarySourceUrl: "https://primary.example/result",
    fallbackSourceName: "Fallback",
    fallbackSourceUrl: "https://fallback.example/result",
    resolutionTimezone: "UTC",
    closeTime: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
    tieBreakRule: "Use the primary source.",
    postponementRule: "There is no postponement.",
    cancellationRule: "void_at_price",
    cancellationVoidPriceCents: 50,
    maxResolutionTime: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
    disputeWindowMinutes: 60,
    disputeDecisionDeadlineMinutes: 4320,
    ...overrides,
  };
}

async function makeOpen(label: string): Promise<string> {
  const market = await createOpenMarket(appPool, {
    symbol: `m6q_${randomUUID().replace(/-/g, "").slice(0, 12)}_${label}`,
    spec: fullSpec(),
  });
  return market.marketId;
}

async function tradePair(
  marketId: string,
  yesUserId: string,
  noUserId: string
): Promise<void> {
  await placeOrder(appPool, {
    actorId: yesUserId,
    idempotencyKey: key(),
    marketId,
    side: "buy",
    outcome: "YES",
    priceCents: 50,
    quantity: 1n,
  });
  await placeOrder(appPool, {
    actorId: noUserId,
    idempotencyKey: key(),
    marketId,
    side: "buy",
    outcome: "NO",
    priceCents: 50,
    quantity: 1n,
  });
}

async function proposeClosedMarket(marketId: string): Promise<void> {
  await closeMarket(appPool, {
    actorId: SYSTEM_USER_ID,
    idempotencyKey: key(),
    marketId,
  });
  await proposeResolution(appPool, {
    actorId: RESOLVER_BOT_ID,
    idempotencyKey: key(),
    marketId,
    outcome: "YES",
    evidenceUrl: "https://example.com/evidence",
    notes: "Queue fixture",
  });
}

describe("M6 workflow queues", () => {
  it("paginates minimal pending residency data and requires compliance for reads", async () => {
    const first = await createUser(appPool, { verified: false });
    const second = await createUser(appPool, { verified: false });
    const unsubmitted = await createUser(appPool, { verified: false });
    await submitKyc(appPool, first.userId, {
      residencyCountry: "US",
      residencyRegion: "NV",
    });
    await submitKyc(appPool, second.userId, {
      residencyCountry: "CA",
      residencyRegion: "ON",
    });

    const firstPage = await getKycQueue(appPool, { limit: 1 });
    expect(firstPage.items).toHaveLength(1);
    expect(Object.keys(firstPage.items[0]!).sort()).toEqual([
      "residencyCountry",
      "residencyRegion",
      "userId",
    ]);
    expect(firstPage.nextCursor).not.toBeNull();
    const secondPage = await getKycQueue(appPool, {
      limit: 1,
      cursor: firstPage.nextCursor,
    });
    const items = [...firstPage.items, ...secondPage.items];
    expect(items).toEqual(
      expect.arrayContaining([
        {
          userId: first.userId,
          residencyCountry: "US",
          residencyRegion: "NV",
        },
        {
          userId: second.userId,
          residencyCountry: "CA",
          residencyRegion: "ON",
        },
      ])
    );
    expect(items.map((item) => item.userId)).not.toContain(unsubmitted.userId);

    const compliance = await createUser(appPool);
    await grantRole(ownerPool, compliance.userId, "compliance");
    const resolver = await createUser(appPool);
    await grantRole(ownerPool, resolver.userId, "resolver");
    await expect(
      requireComplianceQueueRole(appPool, compliance.userId)
    ).resolves.toBeUndefined();
    await expect(
      requireComplianceQueueRole(appPool, resolver.userId)
    ).rejects.toMatchObject({ code: "admin_role_required", httpStatus: 403 });
    await expect(
      requireComplianceQueueRole(appPool, SYSTEM_USER_ID)
    ).rejects.toMatchObject({ code: "admin_role_required", httpStatus: 403 });

    const server = buildServer({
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
    });
    try {
      const allowed = await server.inject({
        method: "GET",
        url: "/v1/admin/kyc-queue?limit=1",
        headers: bearerHeaders(await issueTestToken(appPool, compliance.userId)),
      });
      expect(allowed.statusCode).toBe(200);
      expect(Object.keys(allowed.json().items[0]).sort()).toEqual([
        "residencyCountry",
        "residencyRegion",
        "userId",
      ]);

      for (const user of [resolver, unsubmitted]) {
        const denied = await server.inject({
          method: "GET",
          url: "/v1/admin/kyc-queue",
          headers: bearerHeaders(await issueTestToken(appPool, user.userId)),
        });
        expect(denied.statusCode).toBe(403);
        expect(denied.json().error).toBe("admin_role_required");
      }
    } finally {
      await server.close();
    }
  });

  it("lists finalized-dispute outcomes but excludes open disputes and live windows", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 2, 10_000n);
    const rejectedMarket = await makeOpen("rejected");
    const upheldMarket = await makeOpen("upheld");
    const openDisputeMarket = await makeOpen("open");
    const waitingMarket = await makeOpen("waiting");
    const markets = [
      rejectedMarket,
      upheldMarket,
      openDisputeMarket,
      waitingMarket,
    ];

    for (const marketId of markets) {
      await tradePair(marketId, users[0]!.userId, users[1]!.userId);
      await proposeClosedMarket(marketId);
    }
    for (const marketId of [
      rejectedMarket,
      upheldMarket,
      openDisputeMarket,
    ]) {
      await openDispute(appPool, {
        actorId: users[0]!.userId,
        idempotencyKey: key(),
        marketId,
        reason: "Review the evidence",
      });
    }
    await decideDispute(appPool, {
      actorId: DISPUTE_REVIEWER_BOT_ID,
      idempotencyKey: key(),
      marketId: rejectedMarket,
      decision: "rejected",
      reasoning: "The original source supports the proposal.",
    });
    await decideDispute(appPool, {
      actorId: DISPUTE_REVIEWER_BOT_ID,
      idempotencyKey: key(),
      marketId: upheldMarket,
      decision: "upheld",
      outcome: "NO",
      reasoning: "The replacement outcome is supported.",
    });

    const items = [];
    let cursor: string | null = null;
    do {
      const page = await getFinalizationQueue(appPool, {
        limit: 1,
        cursor,
      });
      expect(page.limit).toBe(1);
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    const ids = items.map((item) => item.marketId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(
      expect.arrayContaining([rejectedMarket, upheldMarket])
    );
    expect(ids).not.toContain(openDisputeMarket);
    expect(ids).not.toContain(waitingMarket);
    expect(items.find((item) => item.marketId === rejectedMarket)).toMatchObject({
      proposalOutcome: "YES",
      disputeStatus: "rejected",
      disputeDecisionOutcome: null,
    });
    expect(items.find((item) => item.marketId === upheldMarket)).toMatchObject({
      proposalOutcome: "YES",
      disputeStatus: "upheld",
      disputeDecisionOutcome: "NO",
    });
    await expect(
      getFinalizationQueue(appPool, { cursor: "broken" })
    ).rejects.toMatchObject({ code: "invalid_cursor", httpStatus: 400 });
  });
});
