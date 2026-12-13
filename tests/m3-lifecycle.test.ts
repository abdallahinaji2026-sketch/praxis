import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  closeMarket,
  placeOrder,
  type MarketSpecInput,
} from "../src/market.js";
import {
  alertIfTickIsStale,
  createDraftMarket,
  createOpenMarket,
  decideDispute,
  emergencyVoid,
  finalizeResolution,
  getMarketLifecycle,
  getPublicLog,
  getPublicLogPage,
  openDispute,
  openMarket,
  proposeResolution,
  tick,
  updateMarketSpec,
  verifyPublicLog,
} from "../src/lifecycle.js";
import { reconcile } from "../src/reconcile.js";
import { buildServer } from "../src/server.js";
import {
  verifyPublicLogChain,
  verifyPublicLogEntry,
  type PublicLogVerificationEntry,
} from "../src/publicLogVerifier.js";
import {
  SYSTEM_USER_ID,
  bearerHeaders,
  issueTestToken,
  resetAndMigrate,
  getTestDatabaseUrls,
  type TestUser,
  cleanupTestDatabase,
} from "./helpers.js";
import { createFundedUsers } from "./m2-helpers.js";
import {
  DISPUTE_REVIEWER_BOT_ID,
  MARKET_CREATOR_BOT_ID,
  RESOLVER_BOT_ID,
  afterDisputeWindow,
  grantRole,
} from "./m3-helpers.js";

let ownerPool: Pool;
let appPool: Pool;

beforeAll(async () => {
  await resetAndMigrate();
  const dbUrls = getTestDatabaseUrls();
  ownerPool = new Pool({ connectionString: dbUrls.ownerDatabaseUrl, max: 30 });
  appPool = new Pool({ connectionString: dbUrls.appDatabaseUrl, max: 30 });
});

afterAll(async () => {
  await ownerPool.end();
  await appPool.end();
  await cleanupTestDatabase();
});

function key(): string {
  return randomUUID();
}

function pauseAfterCancellationPrice(pool: Pool): {
  pool: Pool;
  priced: Promise<void>;
  resume: () => void;
} {
  let markPriced!: () => void;
  let resumePricing!: () => void;
  const priced = new Promise<void>((resolve) => {
    markPriced = resolve;
  });
  const resumePromise = new Promise<void>((resolve) => {
    resumePricing = resolve;
  });
  const gatedPool = {
    async connect() {
      const client = await pool.connect();
      const originalQuery = client.query.bind(client) as (
        text: string,
        values?: unknown[]
      ) => Promise<unknown>;
      const query = async (text: string, values?: unknown[]) => {
        const result = await originalQuery(text, values);
        if (text.includes("cancellation_price(")) {
          markPriced();
          await resumePromise;
        }
        return result;
      };
      return new Proxy(client, {
        get(target, property, receiver) {
          if (property === "query") return query;
          if (property === "release") return target.release.bind(target);
          return Reflect.get(target, property, receiver);
        },
      }) as PoolClient;
    },
  } as unknown as Pool;
  return { pool: gatedPool, priced, resume: resumePricing };
}

function failSettlementInsertOnce(pool: Pool, marketId: string): Pool {
  let failed = false;
  return {
    query: pool.query.bind(pool),
    async connect() {
      const client = await pool.connect();
      const originalQuery = client.query.bind(client) as (
        text: string,
        values?: unknown[]
      ) => Promise<unknown>;
      return new Proxy(client, {
        get(target, property, receiver) {
          if (property === "query") {
            return async (text: string, values?: unknown[]) => {
              if (
                !failed &&
                text.includes("INSERT INTO settlements") &&
                values?.[0] === marketId
              ) {
                failed = true;
                throw new Error("Injected settlement persistence failure");
              }
              return originalQuery(text, values);
            };
          }
          if (property === "release") return target.release.bind(target);
          return Reflect.get(target, property, receiver);
        },
      }) as PoolClient;
    },
  } as unknown as Pool;
}

function symbol(): string {
  return `M3_${randomUUID().replace(/-/g, "")}`;
}

function fullSpec(overrides: Partial<MarketSpecInput> = {}): MarketSpecInput {
  const now = Date.now();
  return {
    question: "Will the test event occur?",
    primarySourceName: "Test primary source",
    primarySourceUrl: "https://example.com/primary",
    fallbackSourceName: "Test fallback source",
    fallbackSourceUrl: "https://example.com/fallback",
    resolutionTimezone: "UTC",
    closeTime: new Date(now + 3_600_000).toISOString(),
    tieBreakRule: "Earliest matching trade",
    postponementRule: "The market stays open until the event is resolved",
    cancellationRule: "void_at_price",
    cancellationVoidPriceCents: 50,
    lastTradeFallbackPriceCents: 50,
    maxResolutionTime: new Date(now + 7_200_000).toISOString(),
    disputeWindowMinutes: 1,
    disputeDecisionDeadlineMinutes: 4320,
    ...overrides,
  };
}

async function fund(count: number): Promise<TestUser[]> {
  return createFundedUsers(ownerPool, appPool, count, 10_000n);
}

async function makeOpen(overrides: Partial<MarketSpecInput> = {}): Promise<string> {
  const market = await createOpenMarket(appPool, {
    symbol: symbol(),
    spec: fullSpec(overrides),
  });
  return market.marketId;
}

async function tradePair(
  marketId: string,
  yesUser: TestUser,
  noUser: TestUser,
  quantity = 10n
): Promise<void> {
  await placeOrder(appPool, {
    actorId: yesUser.userId,
    idempotencyKey: key(),
    marketId,
    side: "buy",
    outcome: "YES",
    priceCents: 50,
    quantity,
  });
  await placeOrder(appPool, {
    actorId: noUser.userId,
    idempotencyKey: key(),
    marketId,
    side: "buy",
    outcome: "NO",
    priceCents: 50,
    quantity,
  });
}

async function closeAndPropose(
  marketId: string,
  outcome: "YES" | "NO" | "VOID"
): Promise<string> {
  await closeMarket(appPool, {
    actorId: SYSTEM_USER_ID,
    idempotencyKey: key(),
    marketId,
  });
  const proposal = await proposeResolution(appPool, {
    actorId: RESOLVER_BOT_ID,
    idempotencyKey: key(),
    marketId,
    outcome,
    evidenceUrl: "https://example.com/evidence",
    notes: `Proposed ${outcome}`,
  });
  return proposal.result.proposal.id;
}

async function marketInStatus(
  status: "draft" | "open" | "closed" | "proposed" | "resolved" | "voided"
): Promise<string> {
  switch (status) {
    case "draft":
      return (
        await createDraftMarket(appPool, { symbol: symbol(), spec: fullSpec() })
      ).marketId;
    case "open":
      return makeOpen();
    case "closed": {
      const marketId = await makeOpen();
      await closeMarket(appPool, {
        actorId: SYSTEM_USER_ID,
        idempotencyKey: key(),
        marketId,
      });
      return marketId;
    }
    case "proposed": {
      const marketId = await makeOpen();
      await closeAndPropose(marketId, "YES");
      return marketId;
    }
    case "resolved": {
      const marketId = await makeOpen();
      await closeAndPropose(marketId, "YES");
      await finalizeResolution(appPool, {
        actorId: RESOLVER_BOT_ID,
        idempotencyKey: key(),
        marketId,
        effectiveNow: afterDisputeWindow(),
      });
      return marketId;
    }
    case "voided": {
      const marketId = await makeOpen();
      await emergencyVoid(appPool, {
        actorId: DISPUTE_REVIEWER_BOT_ID,
        idempotencyKey: key(),
        marketId,
        reason: "Emergency void for transition matrix",
      });
      return marketId;
    }
  }
}

describe("M3 market spec", () => {
  it("refuses to open an incomplete spec and freezes the spec after open", async () => {
    const draft = await createDraftMarket(appPool, { symbol: symbol() });

    await expect(
      openMarket(appPool, {
        actorId: MARKET_CREATOR_BOT_ID,
        marketId: draft.marketId,
      })
    ).rejects.toMatchObject({ code: "market_spec_error" });

    await updateMarketSpec(appPool, {
      actorId: MARKET_CREATOR_BOT_ID,
      marketId: draft.marketId,
      spec: fullSpec(),
    });
    await openMarket(appPool, {
      actorId: MARKET_CREATOR_BOT_ID,
      marketId: draft.marketId,
    });

    await expect(
      updateMarketSpec(appPool, {
        actorId: MARKET_CREATOR_BOT_ID,
        marketId: draft.marketId,
        spec: fullSpec({ question: "A different question" }),
      })
    ).rejects.toMatchObject({ code: "market_spec_error" });

    // The database trigger, not just the service, enforces immutability.
    await expect(
      ownerPool.query(
        `UPDATE market_specs SET question = 'tampered' WHERE market_id = $1`,
        [draft.marketId]
      )
    ).rejects.toMatchObject({ constraint: "market_spec_immutable" });

    const lifecycle = await getMarketLifecycle(appPool, draft.marketId);
    expect(lifecycle.status).toBe("open");
    expect(lifecycle.spec?.question).toBe("Will the test event occur?");
    expect(lifecycle.spec?.disputeDecisionDeadlineMinutes).toBe(4320);
  });

  it("enforces every illegal transition while the legal matrix stays fixed", async () => {
    const statuses = [
      "draft",
      "open",
      "closed",
      "proposed",
      "resolved",
      "voided",
    ] as const;
    const legal = new Set([
      "draft->open",
      "open->closed",
      "open->voided",
      "closed->proposed",
      "closed->voided",
      "proposed->resolved",
      "proposed->voided",
    ]);

    const rows = await ownerPool.query<{
      from_status: string;
      to_status: string;
    }>(
      `SELECT from_status::text AS from_status, to_status::text AS to_status
         FROM market_status_transitions`
    );
    expect(
      new Set(rows.rows.map((row) => `${row.from_status}->${row.to_status}`))
    ).toEqual(legal);

    const ids = new Map<string, string>();
    for (const status of statuses) {
      ids.set(status, await marketInStatus(status));
    }

    for (const from of statuses) {
      for (const to of statuses) {
        if (from === to || legal.has(`${from}->${to}`)) {
          continue;
        }
        await expect(
          ownerPool.query(
            `UPDATE markets SET status = $2::market_status WHERE id = $1`,
            [ids.get(from), to]
          )
        ).rejects.toMatchObject({ constraint: "market_transition_illegal" });
      }
    }
  });
});

describe("M3 resolution lifecycle", () => {
  it("resolves without a dispute and produces a verifiable public log", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);

    await closeAndPropose(marketId, "YES");
    const finalized = await finalizeResolution(appPool, {
      actorId: RESOLVER_BOT_ID,
      idempotencyKey: key(),
      marketId,
      effectiveNow: afterDisputeWindow(),
    });

    expect(finalized.result.status).toBe("resolved");
    expect(finalized.result.resolution).toBe("YES");
    expect(finalized.result.settlement.totalPairs).toBe("10");
    expect(finalized.result.settlement.totalPayoutCents).toBe("1000");

    const lifecycle = await getMarketLifecycle(appPool, marketId);
    expect(lifecycle.status).toBe("resolved");
    expect(lifecycle.proposal?.status).toBe("finalized");
    expect(lifecycle.dispute).toBeNull();

    const log = await getPublicLog(appPool, marketId);
    expect(log.map((entry) => entry.event_type)).toEqual([
      "market_opened",
      "market_closed",
      "resolution_proposed",
      "market_resolved",
      "settlement_completed",
    ]);
    expect(log[0]?.actor_role).toBe("market_creator");
    expect(log[1]?.actor_role).toBe("system");
    expect(log[2]?.actor_role).toBe("resolver");

    const verified = await verifyPublicLog(appPool, marketId);
    expect(verified).toEqual({
      ok: true,
      entriesChecked: 5,
      firstBrokenSequence: null,
      reason: null,
    });
  });

  it("lets an upheld dispute override the proposal and a rejected dispute keep it", async () => {
    const [yesUser, noUser] = await fund(2);

    const upheldMarket = await makeOpen();
    await tradePair(upheldMarket, yesUser!, noUser!);
    await closeAndPropose(upheldMarket, "NO");
    await openDispute(appPool, {
      actorId: yesUser!.userId,
      idempotencyKey: key(),
      marketId: upheldMarket,
      reason: "The primary source was misread",
    });

    await expect(
      finalizeResolution(appPool, {
        actorId: RESOLVER_BOT_ID,
        idempotencyKey: key(),
        marketId: upheldMarket,
        effectiveNow: afterDisputeWindow(),
      })
    ).rejects.toMatchObject({ code: "dispute_error" });

    await decideDispute(appPool, {
      actorId: DISPUTE_REVIEWER_BOT_ID,
      idempotencyKey: key(),
      marketId: upheldMarket,
      decision: "upheld",
      outcome: "YES",
      reasoning: "The rule says the higher value wins",
    });
    const upheld = await finalizeResolution(appPool, {
      actorId: RESOLVER_BOT_ID,
      idempotencyKey: key(),
      marketId: upheldMarket,
      effectiveNow: afterDisputeWindow(),
    });
    expect(upheld.result.resolution).toBe("YES");
    expect(upheld.result.settlement.settlementPriceCents).toBe(100);

    const [yes2, no2] = await fund(2);
    const rejectedMarket = await makeOpen();
    await tradePair(rejectedMarket, yes2!, no2!);
    await closeAndPropose(rejectedMarket, "NO");
    await openDispute(appPool, {
      actorId: yes2!.userId,
      idempotencyKey: key(),
      marketId: rejectedMarket,
      reason: "A weak objection",
    });
    await decideDispute(appPool, {
      actorId: DISPUTE_REVIEWER_BOT_ID,
      idempotencyKey: key(),
      marketId: rejectedMarket,
      decision: "rejected",
      reasoning: "The proposal follows the stated source",
    });
    const rejected = await finalizeResolution(appPool, {
      actorId: RESOLVER_BOT_ID,
      idempotencyKey: key(),
      marketId: rejectedMarket,
      effectiveNow: afterDisputeWindow(),
    });
    expect(rejected.result.resolution).toBe("NO");

    const upheldLog = await getPublicLog(appPool, upheldMarket);
    expect(upheldLog.map((entry) => entry.event_type)).toContain(
      "dispute_upheld"
    );
    const rejectedLog = await getPublicLog(appPool, rejectedMarket);
    expect(rejectedLog.map((entry) => entry.event_type)).toContain(
      "dispute_rejected"
    );
  });

  it("refuses a second dispute on the same market", async () => {
    const [yesUser, noUser, other] = await fund(3);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);
    await closeAndPropose(marketId, "YES");
    await openDispute(appPool, {
      actorId: yesUser!.userId,
      idempotencyKey: key(),
      marketId,
      reason: "First dispute",
    });

    await expect(
      openDispute(appPool, {
        actorId: other!.userId,
        idempotencyKey: key(),
        marketId,
        reason: "Second dispute",
      })
    ).rejects.toMatchObject({ code: "dispute_error" });
  });
});

describe("M3 tick", () => {
  it("does not finalize before the dispute window ends and finalizes at its deadline", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);
    await closeAndPropose(marketId, "YES");
    const lifecycle = await getMarketLifecycle(appPool, marketId);
    const deadline = lifecycle.proposal?.disputeWindowEndsAt;
    if (!deadline) {
      throw new Error("Expected a proposal deadline");
    }

    const before = await tick(appPool, {
      now: new Date(new Date(deadline).getTime() - 2),
    });
    expect(
      before.actions.some(
        (action) =>
          action.marketId === marketId &&
          action.phase === "proposal_deadline" &&
          action.changed
      )
    ).toBe(false);
    expect((await getMarketLifecycle(appPool, marketId)).status).toBe("proposed");

    const due = await tick(appPool, {
      now: new Date(new Date(deadline).getTime() + 2),
    });
    expect(
      due.actions.some(
        (action) =>
          action.marketId === marketId &&
          action.phase === "proposal_deadline" &&
          action.operation === "resolution.auto_finalize" &&
          action.changed
      )
    ).toBe(true);
    expect((await getMarketLifecycle(appPool, marketId)).status).toBe("resolved");
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("does not finalize a proposal with an open dispute", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);
    await closeAndPropose(marketId, "YES");
    await openDispute(appPool, {
      actorId: yesUser!.userId,
      idempotencyKey: key(),
      marketId,
      reason: "The result needs review",
    });
    const lifecycle = await getMarketLifecycle(appPool, marketId);
    const deadline = lifecycle.proposal?.disputeWindowEndsAt;
    if (!deadline) {
      throw new Error("Expected a proposal deadline");
    }

    const result = await tick(appPool, {
      now: new Date(new Date(deadline).getTime() + 60_000),
    });
    expect(
      result.actions.some(
        (action) => action.marketId === marketId && action.changed
      )
    ).toBe(false);
    expect((await getMarketLifecycle(appPool, marketId)).status).toBe("proposed");
    expect((await getMarketLifecycle(appPool, marketId)).dispute?.status).toBe(
      "open"
    );
    const settlement = await ownerPool.query(
      "SELECT 1 FROM settlements WHERE market_id = $1",
      [marketId]
    );
    expect(settlement.rowCount).toBe(0);
  });

  it("rejects a dispute at the deadline and resolves the tick race consistently", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);
    await closeAndPropose(marketId, "YES");
    const lifecycle = await getMarketLifecycle(appPool, marketId);
    const deadline = lifecycle.proposal?.disputeWindowEndsAt;
    if (!deadline) {
      throw new Error("Expected a proposal deadline");
    }
    const atDeadline = new Date(deadline);
    const afterDeadline = new Date(atDeadline.getTime() + 2);

    const [disputeAttempt, tickResult] = await Promise.allSettled([
      openDispute(appPool, {
        actorId: yesUser!.userId,
        idempotencyKey: key(),
        marketId,
        reason: "Submitted at the deadline",
        effectiveNow: atDeadline,
      }),
      tick(appPool, { now: afterDeadline }),
    ]);

    expect(disputeAttempt.status).toBe("rejected");
    if (disputeAttempt.status === "rejected") {
      expect(disputeAttempt.reason).toMatchObject({ code: "dispute_error" });
    }
    expect(tickResult.status).toBe("fulfilled");
    const finalLifecycle = await getMarketLifecycle(appPool, marketId);
    expect(finalLifecycle.status).toBe("resolved");
    expect(finalLifecycle.dispute).toBeNull();
    const settlement = await ownerPool.query<{
      count: number;
      payout_count: number;
    }>(
      `SELECT COUNT(*)::int AS count,
              COUNT(payout_transaction_id)::int AS payout_count
         FROM settlements WHERE market_id = $1`,
      [marketId]
    );
    expect(settlement.rows[0]).toEqual({ count: 1, payout_count: 1 });
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("settles only once when two ticks race", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);
    await closeAndPropose(marketId, "YES");
    const lifecycle = await getMarketLifecycle(appPool, marketId);
    const deadline = lifecycle.proposal?.disputeWindowEndsAt;
    if (!deadline) {
      throw new Error("Expected a proposal deadline");
    }
    const now = new Date(new Date(deadline).getTime() + 2);

    const [first, second] = await Promise.all([
      tick(appPool, { now }),
      tick(appPool, { now }),
    ]);
    expect(
      [...first.actions, ...second.actions].filter(
        (action) => action.marketId === marketId && action.changed
      )
    ).toHaveLength(1);

    const settlement = await ownerPool.query<{
      count: number;
      payout_count: number;
    }>(
      `SELECT COUNT(*)::int AS count,
              COUNT(payout_transaction_id)::int AS payout_count
         FROM settlements WHERE market_id = $1`,
      [marketId]
    );
    expect(settlement.rows[0]).toEqual({ count: 1, payout_count: 1 });
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("settles only once when a tick races manual finalization", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);
    await closeAndPropose(marketId, "YES");
    const lifecycle = await getMarketLifecycle(appPool, marketId);
    const deadline = lifecycle.proposal?.disputeWindowEndsAt;
    if (!deadline) {
      throw new Error("Expected a proposal deadline");
    }
    const now = new Date(new Date(deadline).getTime() + 2);

    const [tickResult, manualResult] = await Promise.all([
      tick(appPool, { now }),
      finalizeResolution(appPool, {
        actorId: RESOLVER_BOT_ID,
        idempotencyKey: key(),
        marketId,
        effectiveNow: now,
      }),
    ]);
    expect(tickResult.errors).toEqual([]);
    expect(manualResult.result.status).toBe("resolved");
    const settlement = await ownerPool.query<{
      count: number;
      payout_count: number;
    }>(
      `SELECT COUNT(*)::int AS count,
              COUNT(payout_transaction_id)::int AS payout_count
         FROM settlements WHERE market_id = $1`,
      [marketId]
    );
    expect(settlement.rows[0]).toEqual({ count: 1, payout_count: 1 });
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("continues after one market fails and safely retries it, including VOID", async () => {
    const [yesUser, noUser] = await fund(2);
    const failedMarket = await makeOpen();
    const successfulMarket = await makeOpen();
    await tradePair(failedMarket, yesUser!, noUser!);
    await tradePair(successfulMarket, yesUser!, noUser!);
    await closeAndPropose(failedMarket, "YES");
    await closeAndPropose(successfulMarket, "VOID");

    const failedLifecycle = await getMarketLifecycle(appPool, failedMarket);
    const successfulLifecycle = await getMarketLifecycle(appPool, successfulMarket);
    const failedDeadline = failedLifecycle.proposal?.disputeWindowEndsAt;
    const successfulDeadline = successfulLifecycle.proposal?.disputeWindowEndsAt;
    if (!failedDeadline || !successfulDeadline) {
      throw new Error("Expected deadlines for both proposals");
    }
    const now = new Date(
      Math.max(
        new Date(failedDeadline).getTime(),
        new Date(successfulDeadline).getTime()
      ) + 2
    );

    const partial = await tick(failSettlementInsertOnce(appPool, failedMarket), {
      now,
    });
    expect(partial.errors).toHaveLength(1);
    expect(partial.errors[0]?.marketId).toBe(failedMarket);
    expect(
      partial.actions.some(
        (action) => action.marketId === successfulMarket && action.changed
      )
    ).toBe(true);
    expect((await getMarketLifecycle(appPool, successfulMarket)).status).toBe(
      "voided"
    );
    expect((await getMarketLifecycle(appPool, failedMarket)).status).toBe(
      "proposed"
    );
    const rolledBackTransactions = await ownerPool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
         FROM transaction_idempotency
        WHERE actor_id = $1 AND idempotency_key = $2`,
      [SYSTEM_USER_ID, `tick:proposal:${failedMarket}`]
    );
    expect(rolledBackTransactions.rows[0]?.count).toBe(0);
    const voidLifecycle = await getMarketLifecycle(appPool, successfulMarket);
    expect(voidLifecycle.voidRecord).toMatchObject({
      source: "proposal",
      voidPriceCents: 50,
    });

    const retry = await tick(appPool, { now });
    expect(retry.errors).toEqual([]);
    expect(
      retry.actions.some(
        (action) => action.marketId === failedMarket && action.changed
      )
    ).toBe(true);
    expect((await getMarketLifecycle(appPool, failedMarket)).status).toBe(
      "resolved"
    );
    const settlementRows = await ownerPool.query<{
      market_id: string;
      resolution: string;
      count: number;
      payout_count: number;
    }>(
      `SELECT market_id, resolution, COUNT(*)::int AS count,
              COUNT(payout_transaction_id)::int AS payout_count
         FROM settlements
        WHERE market_id = ANY($1::uuid[])
        GROUP BY market_id, resolution`,
      [[failedMarket, successfulMarket]]
    );
    expect(settlementRows.rows).toHaveLength(2);
    expect(settlementRows.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          market_id: failedMarket,
          resolution: "YES",
          count: 1,
          payout_count: 1,
        }),
        expect.objectContaining({
          market_id: successfulMarket,
          resolution: "VOID",
          count: 1,
          payout_count: 1,
        }),
      ])
    );
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("closes at close_time and escalates an unanswered market to a timeout void", async () => {
    const marketId = await makeOpen({
      closeTime: new Date(Date.now() + 5_000).toISOString(),
      maxResolutionTime: new Date(Date.now() + 10_000).toISOString(),
      cancellationRule: "void_at_price",
      cancellationVoidPriceCents: 40,
    });

    const closed = await tick(appPool, {
      now: new Date(Date.now() + 6_000),
    });
    expect(
      closed.actions.some(
        (action) =>
          action.marketId === marketId &&
          action.phase === "close" &&
          action.changed
      )
    ).toBe(true);

    const timedOut = await tick(appPool, {
      now: new Date(Date.now() + 11_000),
    });
    expect(
      timedOut.actions.some(
        (action) =>
          action.marketId === marketId &&
          action.phase === "timeout" &&
          action.changed
      )
    ).toBe(true);

    const lifecycle = await getMarketLifecycle(appPool, marketId);
    expect(lifecycle.status).toBe("voided");
    expect(lifecycle.voidRecord?.source).toBe("timeout");
    expect(lifecycle.voidRecord?.voidPriceCents).toBe(40);

    const log = await getPublicLog(appPool, marketId);
    expect(log.map((entry) => entry.event_type)).toEqual([
      "market_opened",
      "market_closed",
      "market_voided",
      "settlement_completed",
    ]);
    expect((await verifyPublicLog(appPool, marketId)).ok).toBe(true);
  });

  it("auto-rejects a dispute past its decision deadline and finalizes the proposal", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen({ disputeDecisionDeadlineMinutes: 60 });
    await tradePair(marketId, yesUser!, noUser!);
    await closeAndPropose(marketId, "YES");
    await openDispute(appPool, {
      actorId: yesUser!.userId,
      idempotencyKey: key(),
      marketId,
      reason: "Reviewer should decide this",
    });

    const result = await tick(appPool, {
      now: new Date(Date.now() + 2 * 60 * 60 * 1000),
    });
    expect(
      result.actions.some(
        (action) =>
          action.marketId === marketId &&
          action.phase === "dispute_deadline" &&
          action.changed
      )
    ).toBe(true);

    const lifecycle = await getMarketLifecycle(appPool, marketId);
    expect(lifecycle.status).toBe("resolved");
    expect(lifecycle.dispute?.status).toBe("auto_rejected");
    expect(lifecycle.proposal?.status).toBe("finalized");

    const log = await getPublicLog(appPool, marketId);
    expect(log.map((entry) => entry.event_type)).toContain(
      "dispute_auto_rejected"
    );
    expect((await verifyPublicLog(appPool, marketId)).ok).toBe(true);
  });

  it("alerts when an overdue market is left unprocessed for more than five minutes", async () => {
    const marketId = await makeOpen({
      closeTime: new Date(Date.now() + 5_000).toISOString(),
    });

    const late = new Date(Date.now() + 10 * 60 * 1000);
    expect(await alertIfTickIsStale(appPool, late)).toBe(1);
    expect(await alertIfTickIsStale(appPool, late)).toBe(0);

    const alerts = await ownerPool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
         FROM ops_alerts
        WHERE alert_type = 'tick_stale' AND market_id = $1`,
      [marketId]
    );
    expect(alerts.rows[0]?.count).toBe(1);
  });
});

describe("M3 public log integrity", () => {
  it("uses decimal cursors without losing 64-bit log sequence precision", async () => {
    const calls: unknown[][] = [];
    const db = {
      async query(_sql: string, values: unknown[] = []) {
        calls.push(values);
        return { rows: [] };
      },
    } as unknown as Pool;
    const marketId = randomUUID();

    await getPublicLogPage(db, marketId, {
      afterSequence: "9007199254740993",
    });
    expect(calls[0]?.[1]).toBe("9007199254740993");
    await expect(
      getPublicLogPage(db, marketId, {
        afterSequence: "9223372036854775808",
      })
    ).rejects.toThrow("signed 64-bit");
    expect(calls).toHaveLength(1);
  });

  it("verifies database-generated UTF-8 inputs and lossless 64-bit sequences", async () => {
    const marketId = randomUUID();
    const sequence = "9007199254740993";
    const previousHash = "a".repeat(64);
    const createdAt = "2025-07-14T12:34:56.123456Z";
    const payload = {
      nested: {
        message: 'A "quoted" path C:\\temp — café 世界',
        cents: 125,
        probability: 0.625,
      },
      items: ["quote: \"", "slash: \\", null, true],
    };
    const vectors = [
      {
        actor_kind: "admin" as const,
        actor_id: RESOLVER_BOT_ID,
        actor_role: "resolver",
        event_type: "resolution_proposed",
      },
      {
        actor_kind: "system" as const,
        actor_id: SYSTEM_USER_ID,
        actor_role: "system",
        event_type: "market_closed",
      },
    ];

    for (const vector of vectors) {
      const generated = await ownerPool.query<{
        hash_input: string;
        entry_hash: string;
      }>(
        `SELECT public_log_hash_input(
                  $1::uuid, $2::bigint, $3::public_log_event_type,
                  $4::public_actor_kind, $5::uuid, $6::admin_role,
                  $7::jsonb, $8::text, $9::timestamptz
                ) AS hash_input,
                public_log_payload_hash(
                  $1::uuid, $2::bigint, $3::public_log_event_type,
                  $4::public_actor_kind, $5::uuid, $6::admin_role,
                  $7::jsonb, $8::text, $9::timestamptz
                ) AS entry_hash`,
        [
          marketId,
          sequence,
          vector.event_type,
          vector.actor_kind,
          vector.actor_id,
          vector.actor_role,
          JSON.stringify(payload),
          previousHash,
          createdAt,
        ]
      );
      const hash = generated.rows[0];
      if (!hash) {
        throw new Error("Database hash vector was not returned");
      }
      const entry: PublicLogVerificationEntry = {
        market_id: marketId,
        sequence,
        event_type: vector.event_type,
        actor_kind: vector.actor_kind,
        actor_id: vector.actor_id,
        actor_role: vector.actor_role,
        payload,
        previous_hash: previousHash,
        entry_hash: hash.entry_hash,
        created_at: createdAt,
        hashInput: hash.hash_input,
      };
      expect(await verifyPublicLogEntry(entry)).toEqual({
        ok: true,
        reason: null,
      });
    }
  });

  it("detects a tampered hash chain and refuses app writes", async () => {
    const marketId = await makeOpen();
    await closeAndPropose(marketId, "YES");
    await finalizeResolution(appPool, {
      actorId: RESOLVER_BOT_ID,
      idempotencyKey: key(),
      marketId,
      effectiveNow: afterDisputeWindow(),
    });

    expect((await verifyPublicLog(appPool, marketId)).ok).toBe(true);

    await expect(
      appPool.query(
        `UPDATE public_log_entries SET payload = '{"tampered":true}'::jsonb
          WHERE market_id = $1 AND sequence = 2`,
        [marketId]
      )
    ).rejects.toBeTruthy();

    const client = await ownerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE public_log_entries DISABLE TRIGGER USER");
      await client.query(
        `UPDATE public_log_entries
            SET payload = payload || '{"tampered":true}'::jsonb
          WHERE market_id = $1 AND sequence = 2`,
        [marketId]
      );
      await client.query("ALTER TABLE public_log_entries ENABLE TRIGGER USER");

      const broken = await client.query<{
        ok: boolean;
        reason: string | null;
      }>("SELECT * FROM verify_public_log($1)", [marketId]);
      expect(broken.rows[0]?.ok).toBe(false);
      expect(broken.rows[0]?.reason).toMatch(/hash mismatch|previous hash/);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    expect((await verifyPublicLog(appPool, marketId)).ok).toBe(true);
  });

  it("hides participant identities while keeping admin actors public", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);
    await closeAndPropose(marketId, "YES");
    await openDispute(appPool, {
      actorId: yesUser!.userId,
      idempotencyKey: key(),
      marketId,
      reason: "A public reason",
    });

    const log = await getPublicLog(appPool, marketId);
    const head = log.at(-1);
    if (!head) {
      throw new Error("Expected lifecycle log entries");
    }
    expect(
      await verifyPublicLogChain(log, {
        expectedHead: { sequence: head.sequence, hash: head.entry_hash },
      })
    ).toEqual({
      ok: true,
      entriesChecked: log.length,
      firstBrokenSequence: null,
      reason: null,
    });
    expect(await verifyPublicLogChain([...log].reverse())).toMatchObject({
      ok: false,
      reason: "sequence_gap",
    });
    expect(
      await verifyPublicLogChain(log, {
        expectedHead: { sequence: head.sequence, hash: "0".repeat(64) },
      })
    ).toMatchObject({ ok: false, reason: "chain_head_mismatch" });

    const disputeEntry = log.find((entry) => entry.event_type === "dispute_opened");
    expect(disputeEntry).toBeDefined();
    if (!disputeEntry) {
      throw new Error("Missing dispute log entry");
    }
    expect(disputeEntry?.actor_kind).toBe("participant");
    expect(disputeEntry?.actor_id).toBeNull();
    expect(disputeEntry?.actor_role).toBeNull();
    expect(JSON.stringify(log)).not.toContain(yesUser!.userId);
    expect(JSON.stringify(log)).not.toContain(noUser!.userId);

    const hashInput = JSON.parse(disputeEntry.hashInput) as {
      actor: Record<string, unknown>;
    };
    expect(hashInput.actor).toEqual({
      kind: "participant",
      label: "market participant",
    });
    expect(await verifyPublicLogEntry(disputeEntry)).toEqual({
      ok: true,
      reason: null,
    });

    const mismatches: Array<{
      entry: PublicLogVerificationEntry;
      reason: string;
    }> = [
      {
        entry: { ...disputeEntry, market_id: randomUUID() },
        reason: "market_mismatch",
      },
      {
        entry: { ...disputeEntry, sequence: "999" },
        reason: "sequence_mismatch",
      },
      {
        entry: { ...disputeEntry, event_type: "market_closed" },
        reason: "event_mismatch",
      },
      {
        entry: { ...disputeEntry, actor_id: yesUser!.userId },
        reason: "actor_mismatch",
      },
      {
        entry: { ...disputeEntry, actor_kind: "system" },
        reason: "actor_mismatch",
      },
      {
        entry: { ...disputeEntry, actor_role: "resolver" },
        reason: "actor_mismatch",
      },
      {
        entry: { ...disputeEntry, payload: { reason: "tampered" } },
        reason: "payload_mismatch",
      },
      {
        entry: { ...disputeEntry, previous_hash: "f".repeat(64) },
        reason: "previous_hash_mismatch",
      },
      {
        entry: { ...disputeEntry, created_at: "2025-01-01T00:00:00.000000Z" },
        reason: "created_at_mismatch",
      },
    ];
    for (const mismatch of mismatches) {
      expect(await verifyPublicLogEntry(mismatch.entry)).toEqual({
        ok: false,
        reason: mismatch.reason,
      });
    }

    const parsedHashInput = JSON.parse(disputeEntry.hashInput) as Record<
      string,
      unknown
    >;
    const missingPayload = { ...parsedHashInput };
    delete missingPayload.payload;
    const extraField = { ...parsedHashInput, unrecognized: true };
    expect(
      await verifyPublicLogEntry({
        ...disputeEntry,
        hashInput: JSON.stringify(missingPayload),
      })
    ).toEqual({ ok: false, reason: "invalid_hash_input_fields" });
    expect(
      await verifyPublicLogEntry({
        ...disputeEntry,
        hashInput: JSON.stringify(extraField),
      })
    ).toEqual({ ok: false, reason: "invalid_hash_input_fields" });
    expect(
      await verifyPublicLogEntry({ ...disputeEntry, hashInput: "{" })
    ).toEqual({ ok: false, reason: "invalid_hash_input" });

    const proposeEntry = log.find(
      (entry) => entry.event_type === "resolution_proposed"
    );
    expect(proposeEntry?.actor_id).toBe(RESOLVER_BOT_ID);
    expect(proposeEntry?.actor_role).toBe("resolver");
    if (!proposeEntry) {
      throw new Error("Missing resolution proposal log entry");
    }
    expect(await verifyPublicLogEntry(proposeEntry)).toEqual({
      ok: true,
      reason: null,
    });
    expect((await verifyPublicLog(appPool, marketId)).ok).toBe(true);

    const server = buildServer({ pool: appPool });
    try {
      const response = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/log`,
      });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain(yesUser!.userId);
      expect(response.body).not.toContain(noUser!.userId);
      expect(response.json().entries[0].hashInput).toBeTruthy();
    } finally {
      await server.close();
    }
  });
});

describe("M3 role separation and conflicts", () => {
  it("rejects non-admin proposers, creators, and self-conflicted resolvers", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);
    await closeMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key(),
      marketId,
    });

    const proposal = {
      outcome: "YES" as const,
      evidenceUrl: "https://example.com/evidence",
      notes: "Role check",
    };
    await expect(
      proposeResolution(appPool, {
        actorId: yesUser!.userId,
        idempotencyKey: key(),
        marketId,
        ...proposal,
      })
    ).rejects.toMatchObject({ code: "admin_role_required" });
    await expect(
      proposeResolution(appPool, {
        actorId: MARKET_CREATOR_BOT_ID,
        idempotencyKey: key(),
        marketId,
        ...proposal,
      })
    ).rejects.toMatchObject({ code: "admin_role_required" });

    const [conflicted] = await fund(1);
    const [counterparty] = await fund(1);
    const conflictedMarket = await makeOpen();
    await tradePair(conflictedMarket, conflicted!, counterparty!);
    await grantRole(ownerPool, conflicted!.userId, "resolver");
    await closeMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key(),
      marketId: conflictedMarket,
    });
    await expect(
      proposeResolution(appPool, {
        actorId: conflicted!.userId,
        idempotencyKey: key(),
        marketId: conflictedMarket,
        ...proposal,
      })
    ).rejects.toMatchObject({ code: "conflict_of_interest" });

    const creatorProposal = await proposeResolution(appPool, {
      actorId: RESOLVER_BOT_ID,
      idempotencyKey: key(),
      marketId,
      ...proposal,
    });
    expect(creatorProposal.result.marketStatus).toBe("proposed");
    await expect(
      finalizeResolution(appPool, {
        actorId: MARKET_CREATOR_BOT_ID,
        idempotencyKey: key(),
        marketId,
        effectiveNow: afterDisputeWindow(),
      })
    ).rejects.toMatchObject({ code: "admin_role_required" });
  });

  it("rejects a disputed reviewer who holds a position", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);
    await closeAndPropose(marketId, "YES");
    await openDispute(appPool, {
      actorId: noUser!.userId,
      idempotencyKey: key(),
      marketId,
      reason: "Contest",
    });

    await grantRole(ownerPool, yesUser!.userId, "dispute_reviewer");
    await expect(
      decideDispute(appPool, {
        actorId: yesUser!.userId,
        idempotencyKey: key(),
        marketId,
        decision: "rejected",
        reasoning: "I hold a position but will be fair",
      })
    ).rejects.toMatchObject({ code: "conflict_of_interest" });
  });
});

describe("M3 concurrency and audit", () => {
  it("settles exactly once when two finalize requests race", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);
    await closeAndPropose(marketId, "YES");

    const results = await Promise.allSettled([
      finalizeResolution(appPool, {
        actorId: RESOLVER_BOT_ID,
        idempotencyKey: key(),
        marketId,
        effectiveNow: afterDisputeWindow(),
      }),
      finalizeResolution(appPool, {
        actorId: RESOLVER_BOT_ID,
        idempotencyKey: key(),
        marketId,
        effectiveNow: afterDisputeWindow(),
      }),
    ]);

    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "fulfilled",
    ]);
    const settlements = await appPool.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM settlements WHERE market_id = $1`,
      [marketId]
    );
    expect(settlements.rows[0]?.count).toBe(1);

    const log = await getPublicLog(appPool, marketId);
    expect(
      log.filter((entry) => entry.event_type === "settlement_completed")
    ).toHaveLength(1);
    expect((await verifyPublicLog(appPool, marketId)).ok).toBe(true);
  });

  it("settles two markets concurrently without interference", async () => {
    const [a, b, c, d] = await fund(4);
    const first = await makeOpen();
    const second = await makeOpen();
    await tradePair(first, a!, b!);
    await tradePair(second, c!, d!);
    await closeAndPropose(first, "YES");
    await closeAndPropose(second, "NO");

    const results = await Promise.all([
      finalizeResolution(appPool, {
        actorId: RESOLVER_BOT_ID,
        idempotencyKey: key(),
        marketId: first,
        effectiveNow: afterDisputeWindow(),
      }),
      finalizeResolution(appPool, {
        actorId: RESOLVER_BOT_ID,
        idempotencyKey: key(),
        marketId: second,
        effectiveNow: afterDisputeWindow(),
      }),
    ]);
    expect(results.map((result) => result.result.resolution)).toEqual([
      "YES",
      "NO",
    ]);
    expect((await reconcile(appPool)).ok).toBe(true);
  });

  it("writes an append-only audit record with before and after state", async () => {
    const draft = await createDraftMarket(appPool, { symbol: symbol() });
    await updateMarketSpec(appPool, {
      actorId: MARKET_CREATOR_BOT_ID,
      marketId: draft.marketId,
      spec: fullSpec(),
    });
    await updateMarketSpec(appPool, {
      actorId: MARKET_CREATOR_BOT_ID,
      marketId: draft.marketId,
      spec: fullSpec({ question: "An edited question" }),
    });

    const audit = await ownerPool.query<{
      id: string;
      actor_id: string;
      actor_role: string;
      action: string;
      before_state: Record<string, unknown> | null;
      after_state: Record<string, unknown> | null;
    }>(
      `SELECT id, actor_id, actor_role, action, before_state, after_state
         FROM admin_audit_log
        WHERE market_id = $1
        ORDER BY id`,
      [draft.marketId]
    );
    const specRows = audit.rows.filter(
      (row) => row.action === "market.spec.update"
    );
    expect(specRows).toHaveLength(2);
    expect(specRows[0]?.actor_id).toBe(MARKET_CREATOR_BOT_ID);
    expect(specRows[0]?.actor_role).toBe("market_creator");
    expect(specRows[1]?.before_state?.question).toBe("Will the test event occur?");
    expect(specRows[1]?.after_state?.question).toBe("An edited question");

    await expect(
      ownerPool.query(
        `UPDATE admin_audit_log SET action = 'market.create' WHERE market_id = $1`,
        [draft.marketId]
      )
    ).rejects.toMatchObject({ constraint: "m3_append_only" });
  });
});

describe("M3 hardening", () => {
  it("captures append-only surveillance data for orders and trades", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);

    const events = await ownerPool.query<{
      event_type: string;
      user_id: string | null;
      order_id: string | null;
      trade_id: string | null;
    }>(
      `SELECT event_type::text AS event_type, user_id, order_id, trade_id
         FROM surveillance_events
        WHERE market_id = $1
        ORDER BY id`,
      [marketId]
    );
    const types = events.rows.map((row) => row.event_type);
    expect(types.filter((type) => type === "order_placed")).toHaveLength(2);
    expect(types).toContain("order_updated");
    expect(types).toContain("trade");
    expect(
      events.rows.some(
        (row) =>
          row.event_type === "order_placed" &&
          row.user_id === yesUser!.userId &&
          row.order_id !== null
      )
    ).toBe(true);
    expect(
      events.rows.some(
        (row) => row.event_type === "trade" && row.trade_id !== null
      )
    ).toBe(true);

    await expect(
      appPool.query(
        `UPDATE surveillance_events SET details = '{"tampered":true}'::jsonb
          WHERE market_id = $1`,
        [marketId]
      )
    ).rejects.toBeTruthy();
  });

  it("processes a due market once under repeated and concurrent ticks", async () => {
    const first = await makeOpen({
      closeTime: new Date(Date.now() + 5_000).toISOString(),
      maxResolutionTime: new Date(Date.now() + 60_000).toISOString(),
    });
    const firstTick = await tick(appPool, { now: new Date(Date.now() + 6_000) });
    expect(
      firstTick.actions.some(
        (action) =>
          action.marketId === first && action.phase === "close" && action.changed
      )
    ).toBe(true);

    const repeated = await tick(appPool, {
      now: new Date(Date.now() + 6_000),
    });
    expect(
      repeated.actions.some(
        (action) => action.marketId === first && action.phase === "close"
      )
    ).toBe(false);

    const second = await makeOpen({
      closeTime: new Date(Date.now() + 5_000).toISOString(),
      maxResolutionTime: new Date(Date.now() + 60_000).toISOString(),
    });
    const [left, right] = await Promise.all([
      tick(appPool, { now: new Date(Date.now() + 6_000) }),
      tick(appPool, { now: new Date(Date.now() + 6_000) }),
    ]);
    expect(left.errors).toEqual([]);
    expect(right.errors).toEqual([]);
    const closeActions = [...left.actions, ...right.actions].filter(
      (action) => action.marketId === second && action.phase === "close"
    );
    expect(closeActions.filter((action) => action.changed)).toHaveLength(1);

    const lifecycle = await getMarketLifecycle(appPool, second);
    expect(lifecycle.status).toBe("closed");
    const log = await getPublicLog(appPool, second);
    expect(
      log.filter((entry) => entry.event_type === "market_closed")
    ).toHaveLength(1);
  });

  it("settles exactly once under concurrent timeout ticks, independent of changed", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen({
      closeTime: new Date(Date.now() + 5_000).toISOString(),
      maxResolutionTime: new Date(Date.now() + 8_000).toISOString(),
    });
    await tradePair(marketId, yesUser!, noUser!, 10n);
    await closeMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: key(),
      marketId,
    });

    // Hold the market advisory lock so both tick transactions fetch the same
    // due row and then queue behind the lock. The first one to acquire it
    // settles; the second replays the stored operation and must report
    // changed=false without touching the settlement again.
    const lockClient = await appPool.connect();
    try {
      await lockClient.query(
        `SELECT pg_advisory_lock(
           hashtextextended('praxis:market:' || $1::text, 0)
         )`,
        [marketId]
      );

      const now = new Date(Date.now() + 9_000);
      const first = tick(appPool, { now });
      const second = tick(appPool, { now });

      let waiters = 0;
      for (let attempt = 0; attempt < 100 && waiters < 2; attempt += 1) {
        const waiting = await ownerPool.query<{ count: number }>(
          `SELECT count(*)::int AS count
             FROM pg_locks
            WHERE NOT granted`
        );
        waiters = waiting.rows[0]?.count ?? 0;
        if (waiters < 2) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      expect(waiters).toBeGreaterThanOrEqual(2);

      await lockClient.query(
        `SELECT pg_advisory_unlock(
           hashtextextended('praxis:market:' || $1::text, 0)
         )`,
        [marketId]
      );

      const [left, right] = await Promise.all([first, second]);
      expect(left.errors).toEqual([]);
      expect(right.errors).toEqual([]);
      const actions = [...left.actions, ...right.actions].filter(
        (action) => action.marketId === marketId && action.phase === "timeout"
      );
      expect(actions).toHaveLength(2);
      expect(actions.map((action) => action.changed).sort()).toEqual([
        false,
        true,
      ]);

      const settlement = await ownerPool.query<{
        count: number;
        total_pairs: string;
        total_payout_cents: string;
      }>(
        `SELECT count(*)::int AS count,
                max(total_pairs)::text AS total_pairs,
                max(total_payout_cents)::text AS total_payout_cents
           FROM settlements WHERE market_id = $1`,
        [marketId]
      );
      expect(settlement.rows[0]).toMatchObject({
        count: 1,
        total_pairs: "10",
        total_payout_cents: "1000",
      });

      const collateral = await ownerPool.query<{ balance: string }>(
        `SELECT COALESCE(SUM(balance_cents), 0)::text AS balance
           FROM accounts
          WHERE market_id = $1 AND account_type = 'market_collateral'`,
        [marketId]
      );
      expect(collateral.rows[0]?.balance).toBe("0");

      const lifecycle = await getMarketLifecycle(appPool, marketId);
      expect(lifecycle.status).toBe("voided");
      const log = await getPublicLog(appPool, marketId);
      expect(
        log.filter((entry) => entry.event_type === "settlement_completed")
      ).toHaveLength(1);
      expect(
        log.filter((entry) => entry.event_type === "market_voided")
      ).toHaveLength(1);
    } finally {
      try {
        await lockClient.query(
          `SELECT pg_advisory_unlock(
             hashtextextended('praxis:market:' || $1::text, 0)
           )`,
          [marketId]
        );
      } catch {
        // The lock may already be released.
      }
      lockClient.release();
    }
  });

  it("mixes settlement and order placement on shared users without deadlock", async () => {
    const [alice, bob] = await fund(2);
    const settlementMarkets: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const marketId = await makeOpen();
      await tradePair(marketId, alice!, bob!, 5n);
      await closeAndPropose(marketId, "YES");
      settlementMarkets.push(marketId);
    }
    const orderMarkets: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      orderMarkets.push(await makeOpen());
    }

    // Force both operation families to contend on the same user: settlement
    // needs Alice's cash/share accounts; order admission needs her profile row
    // and then the same cash accounts. The global order is market advisory ->
    // market row -> profile -> cash by id -> share by id, so releasing the
    // barrier cannot produce a cycle.
    const barrier = await ownerPool.connect();
    try {
      await barrier.query("BEGIN");
      await barrier.query(
        `SELECT 1 FROM user_profiles WHERE user_id = $1 FOR UPDATE`,
        [alice!.userId]
      );
      await barrier.query(
        `SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE`,
        [alice!.availableAccountId]
      );

      const settlements = settlementMarkets.map((marketId) =>
        finalizeResolution(appPool, {
          actorId: RESOLVER_BOT_ID,
          idempotencyKey: key(),
          marketId,
          effectiveNow: afterDisputeWindow(),
        })
      );
      const orders = orderMarkets.map((marketId) =>
        placeOrder(appPool, {
          actorId: alice!.userId,
          idempotencyKey: key(),
          marketId,
          side: "buy",
          outcome: "YES",
          priceCents: 50,
          quantity: 5n,
        })
      );

      await new Promise((resolve) => setTimeout(resolve, 500));
      await barrier.query("COMMIT");

      const results = await Promise.allSettled([...settlements, ...orders]);
      expect(results.map((result) => result.status)).toEqual([
        "fulfilled",
        "fulfilled",
        "fulfilled",
        "fulfilled",
      ]);
    } finally {
      try {
        await barrier.query("ROLLBACK");
      } catch {
        // Already committed.
      }
      barrier.release();
    }

    for (const marketId of settlementMarkets) {
      const settlement = await ownerPool.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM settlements WHERE market_id = $1`,
        [marketId]
      );
      expect(settlement.rows[0]?.count).toBe(1);
      const collateral = await ownerPool.query<{ balance: string }>(
        `SELECT COALESCE(SUM(balance_cents), 0)::text AS balance
           FROM accounts
          WHERE market_id = $1 AND account_type = 'market_collateral'`,
        [marketId]
      );
      expect(collateral.rows[0]?.balance).toBe("0");
    }
    for (const marketId of orderMarkets) {
      const order = await ownerPool.query<{ count: number }>(
        `SELECT count(*)::int AS count
           FROM orders WHERE market_id = $1 AND user_id = $2`,
        [marketId, alice!.userId]
      );
      expect(order.rows[0]?.count).toBe(1);
    }
  });

  it("snapshots the last trade price for VOID and falls back without a trade", async () => {
    const [yesUser, noUser] = await fund(2);
    const traded = await makeOpen({
      cancellationRule: "last_trade_before_close",
      lastTradeFallbackPriceCents: 50,
    });
    // The NO order rests first; the YES taker mints at 100 - 40 = 60.
    await placeOrder(appPool, {
      actorId: noUser!.userId,
      idempotencyKey: key(),
      marketId: traded,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 10n,
    });
    await placeOrder(appPool, {
      actorId: yesUser!.userId,
      idempotencyKey: key(),
      marketId: traded,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 10n,
    });

    await closeAndPropose(traded, "VOID");
    const tradedLifecycle = await getMarketLifecycle(appPool, traded);
    expect(tradedLifecycle.proposal?.settlementPriceCents).toBe(60);
    const tradedFinal = await finalizeResolution(appPool, {
      actorId: RESOLVER_BOT_ID,
      idempotencyKey: key(),
      marketId: traded,
      effectiveNow: afterDisputeWindow(),
    });
    expect(tradedFinal.result.status).toBe("voided");
    expect(tradedFinal.result.settlement.settlementPriceCents).toBe(60);
    expect(tradedFinal.result.settlement.totalPayoutCents).toBe("1000");
    expect((await getMarketLifecycle(appPool, traded)).voidRecord?.source).toBe(
      "proposal"
    );

    const untraded = await makeOpen({
      cancellationRule: "last_trade_before_close",
      lastTradeFallbackPriceCents: 47,
    });
    await closeAndPropose(untraded, "VOID");
    const untradedLifecycle = await getMarketLifecycle(appPool, untraded);
    expect(untradedLifecycle.proposal?.settlementPriceCents).toBe(47);
    const untradedFinal = await finalizeResolution(appPool, {
      actorId: RESOLVER_BOT_ID,
      idempotencyKey: key(),
      marketId: untraded,
      effectiveNow: afterDisputeWindow(),
    });
    expect(untradedFinal.result.settlement.settlementPriceCents).toBe(47);
    expect(untradedFinal.result.settlement.totalPairs).toBe("0");
  });

  it("serializes an emergency VOID price snapshot with concurrent orders", async () => {
    const [initialNo, initialYes, nextNo, nextYes] = await fund(4);
    const marketId = await makeOpen({
      cancellationRule: "last_trade_before_close",
      lastTradeFallbackPriceCents: 50,
    });
    await placeOrder(appPool, {
      actorId: initialNo!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 1n,
    });
    await placeOrder(appPool, {
      actorId: initialYes!.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 1n,
    });

    const gate = pauseAfterCancellationPrice(appPool);
    const voidPromise = emergencyVoid(gate.pool, {
      actorId: DISPUTE_REVIEWER_BOT_ID,
      idempotencyKey: key(),
      marketId,
      reason: "Concurrent order regression",
    });
    await gate.priced;

    const nextTrade = (async () => {
      await placeOrder(appPool, {
        actorId: nextNo!.userId,
        idempotencyKey: key(),
        marketId,
        side: "buy",
        outcome: "NO",
        priceCents: 30,
        quantity: 1n,
      });
      await placeOrder(appPool, {
        actorId: nextYes!.userId,
        idempotencyKey: key(),
        marketId,
        side: "buy",
        outcome: "YES",
        priceCents: 70,
        quantity: 1n,
      });
      return true;
    })().catch(() => false);

    const completedBeforeVoid = await Promise.race([
      nextTrade,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000)),
    ]);
    gate.resume();
    const [voidResult, tradeAccepted] = await Promise.all([
      voidPromise,
      nextTrade,
    ]);

    expect(completedBeforeVoid).toBeNull();
    expect(tradeAccepted).toBe(false);
    expect(voidResult.result.settlement.settlementPriceCents).toBe(60);
  });
});

describe("M3 HTTP surface", () => {
  it("ignores a public now field and uses the database clock", async () => {
    const [yesUser, noUser] = await fund(2);
    const marketId = await makeOpen();
    await tradePair(marketId, yesUser!, noUser!);
    await closeAndPropose(marketId, "YES");

    const server = buildServer({ pool: appPool });
    const token = await issueTestToken(appPool, RESOLVER_BOT_ID);
    try {
      const response = await server.inject({
        method: "POST",
        url: `/v1/markets/${marketId}/finalize`,
        headers: {
          ...bearerHeaders(token),
          "idempotency-key": key(),
        },
        payload: {
          now: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        },
      });
      expect(response.statusCode).toBe(409);
      expect(JSON.parse(response.body).error).toBe("dispute_error");

      const logResponse = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/log`,
      });
      expect(logResponse.statusCode).toBe(200);
      const verifyResponse = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/log/verify`,
      });
      expect(JSON.parse(verifyResponse.body).ok).toBe(true);
    } finally {
      await server.close();
    }
  });
});
