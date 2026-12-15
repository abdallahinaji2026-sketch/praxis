import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ADMIN_ROLE_MATRIX,
  getAdminDisputes,
  getAdminMarkets,
  getMarketAudit,
  getResolutionQueue,
  getSanctions,
  getUserRestrictions,
  requireAdminRole,
} from "../src/adminReads.js";
import {
  closeMarket,
  placeOrder,
  type MarketSpecInput,
} from "../src/market.js";
import {
  createDraftMarket,
  createOpenMarket,
  openDispute,
  proposeResolution,
} from "../src/lifecycle.js";
import type { AdminRole } from "../src/m3Context.js";
import { buildServer } from "../src/server.js";
import { createFundedUsers } from "./m2-helpers.js";
import {
  MARKET_CREATOR_BOT_ID,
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
  return `m5adm_${token}_${label}`.toLowerCase();
}

function fullSpec(overrides: Partial<MarketSpecInput> = {}): MarketSpecInput {
  const now = Date.now();
  return {
    productType: "event_contract",
    question: "Will the M5 admin read API enforce its role matrix?",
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
    disputeDecisionDeadlineMinutes: 4320,
    ...overrides,
  };
}

function key(): string {
  return randomUUID();
}

async function makeOpen(overrides: Partial<MarketSpecInput> = {}): Promise<string> {
  const market = await createOpenMarket(appPool, {
    symbol: symbol(`open_${randomUUID().slice(0, 8)}`),
    spec: fullSpec(overrides),
  });
  return market.marketId;
}

async function makeDraft(
  label: string,
  specOverrides: Partial<MarketSpecInput> = {},
  categories?: string[],
  tags?: string[]
): Promise<string> {
  const market = await createDraftMarket(appPool, {
    symbol: symbol(label),
    spec: fullSpec(specOverrides),
    categories,
    tags,
  });
  return market.marketId;
}

async function tradePair(marketId: string, yesUser: string, noUser: string): Promise<void> {
  await placeOrder(appPool, {
    actorId: yesUser,
    idempotencyKey: key(),
    marketId,
    side: "buy",
    outcome: "YES",
    priceCents: 50,
    quantity: 10n,
  });
  await placeOrder(appPool, {
    actorId: noUser,
    idempotencyKey: key(),
    marketId,
    side: "buy",
    outcome: "NO",
    priceCents: 50,
    quantity: 10n,
  });
}

function buildApp(opts: { adminLimit?: number } = {}) {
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
      adminReadRateLimitPerMinute: opts.adminLimit ?? 10_000,
    },
  });
}

describe("M5 admin reads", () => {
  it("implements the exact proposal role matrix for every admin route", async () => {
    expect(ADMIN_ROLE_MATRIX).toEqual({
      markets: [
        "market_creator",
        "resolver",
        "dispute_reviewer",
        "compliance",
        "system",
      ],
      audit: ["market_creator", "resolver", "dispute_reviewer", "system"],
      resolutionQueue: ["resolver", "dispute_reviewer", "system"],
      finalizationQueue: [
        "market_creator",
        "resolver",
        "dispute_reviewer",
        "compliance",
        "system",
      ],
      disputes: ["dispute_reviewer", "system"],
      restrictions: ["compliance", "system"],
      sanctions: ["compliance", "system"],
    });

    const roles = [
      "market_creator",
      "resolver",
      "dispute_reviewer",
      "compliance",
    ] as const;
    const roleUsers = {} as Record<(typeof roles)[number], TestUser>;
    for (const role of roles) {
      const user = await createUser(appPool);
      await grantRole(ownerPool, user.userId, role);
      roleUsers[role] = user;
    }
    const nobody = await createUser(appPool);

    const routes = [
      ["markets", ADMIN_ROLE_MATRIX.markets],
      ["audit", ADMIN_ROLE_MATRIX.audit],
      ["resolutionQueue", ADMIN_ROLE_MATRIX.resolutionQueue],
      ["finalizationQueue", ADMIN_ROLE_MATRIX.finalizationQueue],
      ["disputes", ADMIN_ROLE_MATRIX.disputes],
      ["restrictions", ADMIN_ROLE_MATRIX.restrictions],
      ["sanctions", ADMIN_ROLE_MATRIX.sanctions],
    ] as const;

    for (const [, allowed] of routes) {
      for (const role of roles) {
        const userId = roleUsers[role].userId;
        if ((allowed as readonly AdminRole[]).includes(role)) {
          await expect(requireAdminRole(appPool, userId, allowed)).resolves.toContain(
            role
          );
        } else {
          await expect(
            requireAdminRole(appPool, userId, allowed)
          ).rejects.toMatchObject({
            code: "admin_role_required",
            httpStatus: 403,
          });
        }
      }
      await expect(
        requireAdminRole(appPool, SYSTEM_USER_ID, allowed)
      ).resolves.toEqual(["system"]);
      await expect(
        requireAdminRole(appPool, nobody.userId, allowed)
      ).rejects.toMatchObject({ code: "admin_role_required", httpStatus: 403 });
    }

    // A multi-role actor is matched on the whole set, not a priority role.
    const multi = await createUser(appPool);
    await grantRole(ownerPool, multi.userId, "resolver");
    await grantRole(ownerPool, multi.userId, "compliance");
    await expect(
      requireAdminRole(appPool, multi.userId, ADMIN_ROLE_MATRIX.markets)
    ).resolves.toEqual(["resolver", "compliance"]);
    await expect(
      requireAdminRole(appPool, multi.userId, ADMIN_ROLE_MATRIX.sanctions)
    ).resolves.toEqual(["resolver", "compliance"]);
    await expect(
      requireAdminRole(appPool, multi.userId, ADMIN_ROLE_MATRIX.disputes)
    ).rejects.toMatchObject({ code: "admin_role_required" });

    // The HTTP surface returns 200 for an allowed role and 403 for a denial,
    // and authentication still comes first.
    const tokens: Record<string, string> = {};
    for (const role of roles) {
      tokens[role] = await issueTestToken(appPool, roleUsers[role].userId);
    }
    tokens.none = await issueTestToken(appPool, nobody.userId);
    const app = buildApp();
    try {
      const httpRoutes = [
        {
          url: "/v1/admin/markets",
          allowed: "market_creator",
          denied: "none",
        },
        {
          url: `/v1/admin/markets/${randomUUID()}/audit`,
          allowed: "resolver",
          denied: "compliance",
        },
        {
          url: "/v1/admin/resolution-queue",
          allowed: "dispute_reviewer",
          denied: "market_creator",
        },
        {
          url: "/v1/admin/finalization-queue",
          allowed: "compliance",
          denied: "none",
        },
        {
          url: "/v1/admin/kyc-queue",
          allowed: "compliance",
          denied: "resolver",
        },
        {
          url: "/v1/admin/disputes",
          allowed: "dispute_reviewer",
          denied: "resolver",
        },
        {
          url: `/v1/admin/users/${randomUUID()}/restrictions`,
          allowed: "compliance",
          denied: "resolver",
        },
        {
          url: "/v1/admin/sanctions",
          allowed: "compliance",
          denied: "resolver",
        },
      ] as const;

      for (const route of httpRoutes) {
        const allowed = await app.inject({
          method: "GET",
          url: route.url,
          headers: bearerHeaders(tokens[route.allowed]!),
        });
        expect(allowed.statusCode).toBe(200);

        const denied = await app.inject({
          method: "GET",
          url: route.url,
          headers: bearerHeaders(tokens[route.denied]!),
        });
        expect(denied.statusCode).toBe(403);
        expect(denied.json().error).toBe("admin_role_required");

        const anonymous = await app.inject({ method: "GET", url: route.url });
        expect(anonymous.statusCode).toBe(401);
      }
    } finally {
      await app.close();
    }
  });

  it("lists admin markets with status filters, sorts, and cursor pagination", async () => {
    const draftA = await makeDraft("drafta", {}, ["science"], ["ai"]);
    const draftB = await makeDraft("draftb");
    const openSoon = await makeOpen({
      closeTime: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });
    const openLater = await makeOpen({
      closeTime: new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString(),
    });

    const draftCount = await ownerPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM markets WHERE status = 'draft'`
    );
    const seen: string[] = [];
    const seenSymbols: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await getAdminMarkets(appPool, {
        statuses: ["draft"],
        sort: "symbol",
        limit: 2,
        cursor,
      });
      expect(page.limit).toBe(2);
      for (const item of page.items) {
        expect(item.status).toBe("draft");
        seen.push(item.marketId);
        seenSymbols.push(item.symbol);
      }
      cursor = page.nextCursor;
    } while (cursor !== null);

    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toHaveLength(draftCount.rows[0]!.n);
    expect(seen).toEqual(expect.arrayContaining([draftA, draftB]));
    expect(seenSymbols).toEqual([...seenSymbols].sort());

    const filtered = await getAdminMarkets(appPool, {
      statuses: ["draft"],
      sort: "symbol",
      limit: 100,
    });
    const itemA = filtered.items.find((item) => item.marketId === draftA);
    expect(itemA).toMatchObject({
      status: "draft",
      categories: ["science"],
      tags: ["ai"],
    });

    const openPage = await getAdminMarkets(appPool, {
      statuses: ["open"],
      sort: "closing_soon",
      limit: 100,
    });
    expect(openPage.items.map((item) => item.marketId)).toEqual(
      expect.arrayContaining([openSoon, openLater])
    );
    const openTimes = openPage.items.map((item) =>
      item.closeTime === null ? Number.POSITIVE_INFINITY : Date.parse(item.closeTime)
    );
    expect(openTimes).toEqual([...openTimes].sort((a, b) => a - b));

    // Test keyset pagination on closing_soon with null close_time (e.g. drafts)
    const draftClosingSoon = await getAdminMarkets(appPool, {
      statuses: ["draft"],
      sort: "closing_soon",
      limit: 1,
    });
    expect(draftClosingSoon.nextCursor).not.toBeNull();
    const draftPage2 = await getAdminMarkets(appPool, {
      statuses: ["draft"],
      sort: "closing_soon",
      limit: 1,
      cursor: draftClosingSoon.nextCursor,
    });
    expect(draftPage2.items).toHaveLength(1);

    await expect(
      getAdminMarkets(appPool, { sort: "nope" as never })
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      getAdminMarkets(appPool, { statuses: ["bogus" as never] })
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      getAdminMarkets(appPool, { limit: 0 })
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      getAdminMarkets(appPool, { limit: 101 })
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      getAdminMarkets(appPool, { cursor: "broken" })
    ).rejects.toMatchObject({ code: "invalid_cursor", httpStatus: 400 });

    const firstDraftPage = await getAdminMarkets(appPool, {
      statuses: ["draft"],
      sort: "symbol",
      limit: 1,
    });
    expect(firstDraftPage.nextCursor).not.toBeNull();
    await expect(
      getAdminMarkets(appPool, {
        statuses: ["open"],
        sort: "symbol",
        limit: 1,
        cursor: firstDraftPage.nextCursor,
      })
    ).rejects.toMatchObject({ code: "invalid_cursor" });
  });

  it("paginates the per-market admin audit and keeps before/after state", async () => {
    const marketId = await makeDraft("audit");
    await ownerPool.query(
      `INSERT INTO admin_audit_log
         (actor_id, actor_role, action, market_id, target_table, target_id,
          before_state, after_state, created_at)
       VALUES
         ($1, 'market_creator', 'market.spec.update', $2, 'market_specs', $3::text,
          '{"version":1}'::jsonb, '{"version":2}'::jsonb, now() + interval '1 minute'),
         ($1, 'market_creator', 'market.spec.update', $2, 'market_specs', $3::text,
          '{"version":2}'::jsonb, '{"version":3}'::jsonb, now() + interval '2 minutes')`,
      [MARKET_CREATOR_BOT_ID, marketId, marketId]
    );

    const total = await ownerPool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM admin_audit_log WHERE market_id = $1`,
      [marketId]
    );
    expect(total.rows[0]!.n).toBeGreaterThanOrEqual(2);

    const page1 = await getMarketAudit(appPool, marketId, { limit: 1 });
    expect(page1.marketId).toBe(marketId);
    expect(page1.limit).toBe(1);
    expect(page1.entries).toHaveLength(1);
    expect(page1.nextCursor).not.toBeNull();
    expect(page1.entries[0]?.actorRole).toBe("market_creator");
    expect(page1.entries[0]?.beforeState).toEqual({ version: 2 });
    expect(page1.entries[0]?.afterState).toEqual({ version: 3 });

    const page2 = await getMarketAudit(appPool, marketId, {
      limit: 1,
      cursor: page1.nextCursor,
    });
    expect(page2.entries).toHaveLength(1);
    expect(page2.entries[0]?.id).not.toBe(page1.entries[0]?.id);
    expect(
      new Date(page1.entries[0]!.createdAt).getTime()
    ).toBeGreaterThanOrEqual(new Date(page2.entries[0]!.createdAt).getTime());

    await expect(
      getMarketAudit(appPool, "not-a-uuid")
    ).rejects.toMatchObject({ code: "validation_error" });
    await expect(
      getMarketAudit(appPool, marketId, { cursor: "broken" })
    ).rejects.toMatchObject({ code: "invalid_cursor" });

    const otherMarket = await makeDraft("audit_bound");
    const otherCursor = await getMarketAudit(appPool, otherMarket, { limit: 1 });
    await expect(
      getMarketAudit(appPool, marketId, { cursor: otherCursor.nextCursor })
    ).rejects.toMatchObject({ code: "invalid_cursor" });
  });

  it("returns the resolution queue and disputes with stable pagination", async () => {
    const users = await createFundedUsers(ownerPool, appPool, 4, 10_000n);
    const closedNoProposal = await makeOpen({
      closeTime: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      maxResolutionTime: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
    });
    await closeMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key(),
      marketId: closedNoProposal,
    });

    const proposedMarket = await makeOpen({
      closeTime: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      maxResolutionTime: new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
    });
    await tradePair(proposedMarket, users[0]!.userId, users[1]!.userId);
    await closeMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key(),
      marketId: proposedMarket,
    });
    await proposeResolution(appPool, {
      actorId: RESOLVER_BOT_ID,
      idempotencyKey: key(),
      marketId: proposedMarket,
      outcome: "YES",
      evidenceUrl: "https://example.com/evidence",
      notes: "Queue fixture",
    });

    const queueSeen: string[] = [];
    let queueCursor: string | null = null;
    do {
      const page = await getResolutionQueue(appPool, {
        limit: 1,
        cursor: queueCursor,
      });
      expect(page.limit).toBe(1);
      for (const item of page.items) {
        queueSeen.push(item.marketId);
      }
      queueCursor = page.nextCursor;
    } while (queueCursor !== null);
    expect(new Set(queueSeen).size).toBe(queueSeen.length);
    expect(queueSeen).toEqual(
      expect.arrayContaining([closedNoProposal, proposedMarket])
    );

    const proposedPage = await getResolutionQueue(appPool, { limit: 100 });
    const proposed = proposedPage.items.find(
      (item) => item.marketId === proposedMarket
    );
    expect(proposed).toMatchObject({
      status: "proposed",
      proposalOutcome: "YES",
      proposalStatus: "pending",
      disputeStatus: null,
    });

    await expect(
      getResolutionQueue(appPool, { cursor: "broken" })
    ).rejects.toMatchObject({ code: "invalid_cursor" });

    const disputeMarketA = await makeOpen({ disputeDecisionDeadlineMinutes: 10 });
    const disputeMarketB = await makeOpen({ disputeDecisionDeadlineMinutes: 20 });
    for (const marketId of [disputeMarketA, disputeMarketB]) {
      await tradePair(marketId, users[0]!.userId, users[1]!.userId);
      await closeMarket(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: key(),
        marketId,
      });
      await proposeResolution(appPool, {
        actorId: RESOLVER_BOT_ID,
        idempotencyKey: key(),
        marketId,
        outcome: "NO",
        evidenceUrl: "https://example.com/evidence",
        notes: "Dispute fixture",
      });
      await openDispute(appPool, {
        actorId: users[0]!.userId,
        idempotencyKey: key(),
        marketId,
        reason: "The source needs a second look",
      });
    }

    const disputesSeen: string[] = [];
    let disputesCursor: string | null = null;
    do {
      const page = await getAdminDisputes(appPool, {
        limit: 1,
        cursor: disputesCursor,
      });
      for (const item of page.items) {
        expect(item.status).toBe("open");
        expect(item.reason).toBe("The source needs a second look");
        expect(item.proposalOutcome).toBe("NO");
        disputesSeen.push(item.marketId);
      }
      disputesCursor = page.nextCursor;
    } while (disputesCursor !== null);
    expect(new Set(disputesSeen).size).toBe(disputesSeen.length);
    expect(disputesSeen).toEqual(
      expect.arrayContaining([disputeMarketA, disputeMarketB])
    );

    await expect(
      getAdminDisputes(appPool, { cursor: "broken" })
    ).rejects.toMatchObject({ code: "invalid_cursor" });
  });

  it("paginates user restrictions and sanctions, binding cursors to their filter", async () => {
    const target = await createUser(appPool);
    const other = await createUser(appPool);
    await ownerPool.query(
      `INSERT INTO account_restrictions
         (user_id, restriction_type, reason, starts_at, ends_at, created_by)
       VALUES
         ($1, 'compliance', 'First review', now() - interval '3 hours',
          now() + interval '3 hours', $2),
         ($1, 'risk', 'Second review', now() - interval '2 hours', NULL, $2),
         ($1, 'account', 'Third review', now() - interval '1 hour', NULL, $2)`,
      [target.userId, MARKET_CREATOR_BOT_ID]
    );

    const restrictionSeen: string[] = [];
    let restrictionCursor: string | null = null;
    do {
      const page = await getUserRestrictions(appPool, target.userId, {
        limit: 2,
        cursor: restrictionCursor,
      });
      expect(page.items.length).toBeGreaterThanOrEqual(1);
      for (const item of page.items) {
        restrictionSeen.push(item.restrictionId);
      }
      restrictionCursor = page.nextCursor;
    } while (restrictionCursor !== null);
    expect(restrictionSeen).toHaveLength(3);
    expect(new Set(restrictionSeen).size).toBe(3);

    const firstRestrictionPage = await getUserRestrictions(
      appPool,
      target.userId,
      { limit: 1 }
    );
    expect(firstRestrictionPage.nextCursor).not.toBeNull();
    await expect(
      getUserRestrictions(appPool, other.userId, {
        cursor: firstRestrictionPage.nextCursor,
      })
    ).rejects.toMatchObject({ code: "invalid_cursor" });
    await expect(
      getUserRestrictions(appPool, "not-a-uuid")
    ).rejects.toMatchObject({ code: "validation_error" });

    const firstSanctions = await getSanctions(appPool, { limit: 2 });
    expect(firstSanctions.items).toHaveLength(2);
    expect(firstSanctions.nextCursor).not.toBeNull();
    const secondSanctions = await getSanctions(appPool, {
      limit: 2,
      cursor: firstSanctions.nextCursor,
    });
    const countryCodes = [
      ...firstSanctions.items.map((item) => item.countryCode),
      ...secondSanctions.items.map((item) => item.countryCode),
    ];
    expect(countryCodes).toEqual(["CU", "IR", "KP", "SY"]);
    expect(secondSanctions.nextCursor).toBeNull();

    await expect(
      getSanctions(appPool, { cursor: "broken" })
    ).rejects.toMatchObject({ code: "invalid_cursor" });
    await expect(
      getSanctions(appPool, { cursor: firstRestrictionPage.nextCursor })
    ).rejects.toMatchObject({ code: "invalid_cursor" });
  });

  it("applies the admin actor limit with Retry-After", async () => {
    const admin = await createUser(appPool);
    await grantRole(ownerPool, admin.userId, "market_creator");
    const adminToken = await issueTestToken(appPool, admin.userId);
    const app = buildApp({ adminLimit: 1 });
    try {
      const first = await app.inject({
        method: "GET",
        url: "/v1/admin/markets",
        headers: bearerHeaders(adminToken),
      });
      expect(first.statusCode).toBe(200);

      const blocked = await app.inject({
        method: "GET",
        url: "/v1/admin/markets",
        headers: bearerHeaders(adminToken),
      });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json().error).toBe("rate_limited");
      expect(blocked.headers["retry-after"]).toBe("60");

      // A denial still consumed the actor's window before the role check.
      const deniedAdmin = await createUser(appPool);
      const deniedToken = await issueTestToken(appPool, deniedAdmin.userId);
      const deniedFirst = await app.inject({
        method: "GET",
        url: "/v1/admin/markets",
        headers: bearerHeaders(deniedToken),
      });
      expect(deniedFirst.statusCode).toBe(403);
      const deniedSecond = await app.inject({
        method: "GET",
        url: "/v1/admin/markets",
        headers: bearerHeaders(deniedToken),
      });
      expect(deniedSecond.statusCode).toBe(429);
    } finally {
      await app.close();
    }
  });
});
