import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cancelOrder, createMarket, placeOrder } from "../src/market.js";
import { quoteOrder } from "../src/quote.js";
import { closeProposeFinalize } from "./m3-helpers.js";
import {
  resetAndMigrate,
  getTestDatabaseUrls,
  type TestUser,
  cleanupTestDatabase,
} from "./helpers.js";
import { createFundedUsers, snapshotMarket, type DbMarketSnapshot } from "./m2-helpers.js";
import { ReferenceMarket } from "./reference-model.js";

let ownerPool: Pool;
let appPool: Pool;

beforeAll(async () => {
  await resetAndMigrate();
  const dbUrls = getTestDatabaseUrls();
  ownerPool = new Pool({ connectionString: dbUrls.ownerDatabaseUrl, max: 20 });
  appPool = new Pool({ connectionString: dbUrls.appDatabaseUrl, max: 20 });
});

afterAll(async () => {
  await ownerPool.end();
  await appPool.end();
  await cleanupTestDatabase();
});

type Action =
  | {
      type: "place";
      userIndex: number;
      side: "buy" | "sell";
      outcome: "YES" | "NO";
      price: number;
      quantity: number;
    }
  | { type: "cancel"; orderIndex: number }
  | {
      type: "quote";
      userIndex: number;
      side: "buy" | "sell";
      outcome: "YES" | "NO";
      price: number;
      quantity: number;
    };

const actionArbitrary: fc.Arbitrary<Action> = fc.oneof(
  fc.record({
    type: fc.constant("place" as const),
    userIndex: fc.integer({ min: 0, max: 4 }),
    side: fc.constantFrom("buy" as const, "sell" as const),
    outcome: fc.constantFrom("YES" as const, "NO" as const),
    price: fc.integer({ min: 1, max: 99 }),
    quantity: fc.integer({ min: 1, max: 6 }),
  }),
  fc.record({
    type: fc.constant("cancel" as const),
    orderIndex: fc.integer({ min: 0, max: 40 }),
  }),
  fc.record({
    type: fc.constant("quote" as const),
    userIndex: fc.integer({ min: 0, max: 4 }),
    side: fc.constantFrom("buy" as const, "sell" as const),
    outcome: fc.constantFrom("YES" as const, "NO" as const),
    price: fc.integer({ min: 1, max: 99 }),
    quantity: fc.integer({ min: 1, max: 6 }),
  })
);

interface NormalizedSnapshot {
  users: Array<{
    id: string;
    available: string;
    reserved: string;
    yes: string;
    no: string;
  }>;
  orders: Array<{
    sequence: number;
    userId: string;
    side: string;
    outcome: string;
    price: number;
    quantity: string;
    filled: string;
    remaining: string;
    feeBps: number;
    feeBuffer: number;
    reservedCents: string;
    reservedShares: string;
    status: string;
  }>;
  trades: Array<{
    kind: string;
    quantity: string;
    takerSequence: number;
    makerSequence: number;
    takerPrice: number;
    makerPrice: number;
    fee: string;
  }>;
  selfTradeEvents: Array<{
    orderSequence: number;
    relatedSequence: number | null;
    quantity: string | null;
  }>;
  collateral: string;
  fees: string;
  status: string;
  settlement: {
    resolution: string;
    settlementPrice: number;
    totalPairs: string;
    totalPayout: string;
  } | null;
}

function normalizeModel(model: ReferenceMarket): NormalizedSnapshot {
  const raw = model.snapshot() as {
    users: Array<{
      id: string;
      available: number;
      reserved: number;
      yes: number;
      no: number;
    }>;
    orders: Array<{
      sequence: number;
      userId: string;
      side: string;
      outcome: string;
      price: number;
      quantity: number;
      filled: number;
      remaining: number;
      feeBps: number;
      feeBuffer: number;
      reservedCents: number;
      reservedShares: number;
      status: string;
    }>;
    trades: Array<{
      kind: string;
      quantity: number;
      takerOrderId: number;
      makerOrderId: number;
      takerPrice: number;
      makerPrice: number;
      fee: number;
    }>;
    events: Array<{
      type: string;
      orderId: number;
      relatedOrderId?: number;
      quantity?: number;
    }>;
    collateral: number;
    fees: number;
    status: string;
    settlement: {
      resolution: string;
      settlementPrice: number;
      totalPairs: number;
      totalPayout: number;
    } | null;
  };

  const trades = raw.trades
    .map((trade) => ({
      kind: trade.kind,
      quantity: String(trade.quantity),
      takerSequence: trade.takerOrderId,
      makerSequence: trade.makerOrderId,
      takerPrice: trade.takerPrice,
      makerPrice: trade.makerPrice,
      fee: String(trade.fee),
    }))
    .sort(
      (a, b) =>
        a.takerSequence - b.takerSequence || a.makerSequence - b.makerSequence
    );

  return {
    users: raw.users.map((user) => ({
      id: user.id,
      available: String(user.available),
      reserved: String(user.reserved),
      yes: String(user.yes),
      no: String(user.no),
    })),
    orders: raw.orders.map((order) => ({
      sequence: order.sequence,
      userId: order.userId,
      side: order.side,
      outcome: order.outcome,
      price: order.price,
      quantity: String(order.quantity),
      filled: String(order.filled),
      remaining: String(order.remaining),
      feeBps: order.feeBps,
      feeBuffer: order.feeBuffer,
      reservedCents: String(order.reservedCents),
      reservedShares: String(order.reservedShares),
      status: order.status,
    })),
    trades,
    selfTradeEvents: raw.events
      .filter((event) => event.type === "self_trade_cancelled")
      .map((event) => ({
        orderSequence: event.orderId,
        relatedSequence: event.relatedOrderId ?? null,
        quantity: event.quantity === undefined ? null : String(event.quantity),
      })),
    collateral: String(raw.collateral),
    fees: String(raw.fees),
    status: raw.status,
    settlement: raw.settlement
      ? {
          resolution: raw.settlement.resolution,
          settlementPrice: raw.settlement.settlementPrice,
          totalPairs: String(raw.settlement.totalPairs),
          totalPayout: String(raw.settlement.totalPayout),
        }
      : null,
  };
}

function expectSameState(model: ReferenceMarket, db: DbMarketSnapshot): void {
  expect(db).toEqual(normalizeModel(model));
}

const fuzzRuns = Number(process.env.FUZZ_RUNS ?? "50");
const fuzzSeed =
  process.env.FUZZ_SEED === undefined ? undefined : Number(process.env.FUZZ_SEED);

if (!Number.isInteger(fuzzRuns) || fuzzRuns <= 0) {
  throw new Error("FUZZ_RUNS must be a positive integer");
}

describe("M2 fuzz against an independent reference model", () => {
  it(
    "agrees on orders, fills, fees, reservations, self-trades, and settlement",
    async () => {
      console.log(
        `[fuzz] numRuns=${fuzzRuns} seed=${fuzzSeed === undefined ? "random" : fuzzSeed} ` +
          "(a failing run prints [fuzz] failing seed; set FUZZ_SEED to replay it)"
      );
      try {
        await fc.assert(
          fc.asyncProperty(
          fc.array(actionArbitrary, { minLength: 6, maxLength: 18 }),
          fc.boolean(),
          fc.constantFrom("YES" as const, "NO" as const, "VOID" as const),
          fc.integer({ min: 1, max: 99 }),
          async (actions, shouldResolve, resolution, voidPrice) => {
            const users: TestUser[] = await createFundedUsers(
              ownerPool,
              appPool,
              5,
              1_000_000n
            );
            const marketId = (
              await createMarket(appPool, {
                symbol: `FUZZ_${randomUUID().replace(/-/g, "")}`,
                takerFeeBps: 700,
                spec: {
                  cancellationRule: "void_at_price",
                  cancellationVoidPriceCents: voidPrice,
                },
              })
            ).marketId;

            const model = new ReferenceMarket(
              users.map((user) => ({ id: user.userId, available: 1_000_000 })),
              700
            );
            const dbOrderIdByModelId = new Map<number, string>();
            const userIdByModelId = new Map(
              users.map((user) => [user.userId, user.userId])
            );

            let placeCounter = 0;

            for (const action of actions) {
              if (action.type === "place") {
                const user = users[action.userIndex]!;
                let modelError: unknown = null;
                let dbError: unknown = null;
                let modelOrderId: number | null = null;

                try {
                  const result = model.place(
                    user.userId,
                    action.side,
                    action.outcome,
                    action.price,
                    action.quantity
                  );
                  modelOrderId = result.order.id;
                } catch (error) {
                  modelError = error;
                }

                const idempotencyKey = randomUUID();
                placeCounter += 1;

                try {
                  const result = await placeOrder(appPool, {
                    actorId: user.userId,
                    idempotencyKey,
                    marketId,
                    side: action.side,
                    outcome: action.outcome,
                    priceCents: action.price,
                    quantity: BigInt(action.quantity),
                  });
                  if (modelOrderId !== null) {
                    dbOrderIdByModelId.set(modelOrderId, result.result.order.id);
                  }
                } catch (error) {
                  dbError = error;
                }

                if (modelError !== null || dbError !== null) {
                  if (modelError === null || dbError === null) {
                    throw new Error(
                      `placement disagreement at action ${placeCounter}: ` +
                        `model=${modelError ? String(modelError) : "ok"} ` +
                        `db=${dbError ? String(dbError) : "ok"}`
                    );
                  }
                }
              } else if (action.type === "cancel") {
                if (model.orders.length === 0) continue;
                const target =
                  model.orders[action.orderIndex % model.orders.length]!;
                const actorId = userIdByModelId.get(target.userId);
                if (!actorId) {
                  throw new Error(`reference order references unknown user ${target.userId}`);
                }
                const dbOrderId = dbOrderIdByModelId.get(target.id);
                if (!dbOrderId) {
                  throw new Error(`no database order mapped to reference order ${target.id}`);
                }

                let modelError: unknown = null;
                let dbError: unknown = null;
                try {
                  model.cancel(target.id);
                } catch (error) {
                  modelError = error;
                }
                try {
                  await cancelOrder(appPool, {
                    actorId,
                    idempotencyKey: randomUUID(),
                    orderId: dbOrderId,
                  });
                } catch (error) {
                  dbError = error;
                }

                if ((modelError === null) !== (dbError === null)) {
                  throw new Error(
                    `cancellation disagreement on reference order ${target.id}: ` +
                      `model=${modelError ? String(modelError) : "ok"} ` +
                      `db=${dbError ? String(dbError) : "ok"}`
                  );
                }
              } else {
                const user = users[action.userIndex]!;
                const before = await snapshotMarket(
                  appPool,
                  marketId,
                  users.map((candidate) => candidate.userId)
                );
                const modelBefore = JSON.stringify(model.snapshot());
                const expected = model.quote(
                  user.userId,
                  action.side,
                  action.outcome,
                  action.price,
                  action.quantity
                );
                const quoted = await quoteOrder(appPool, {
                  marketId,
                  actorId: user.userId,
                  side: action.side,
                  outcome: action.outcome,
                  priceCents: action.price,
                  quantity: String(action.quantity),
                });

                expect(JSON.stringify(model.snapshot())).toBe(modelBefore);
                expect(
                  await snapshotMarket(
                    appPool,
                    marketId,
                    users.map((candidate) => candidate.userId)
                  )
                ).toEqual(before);

                expect(
                  quoted.fills.map((fill) => ({
                    kind: fill.kind,
                    price: fill.priceCents,
                    quantity: fill.quantity,
                    fee: fill.takerFeeCents,
                  }))
                ).toEqual(
                  expected.fills.map((fill) => ({
                    kind: fill.kind,
                    price: fill.price,
                    quantity: String(fill.quantity),
                    fee: String(fill.fee),
                  }))
                );
                expect(quoted.totals).toEqual({
                  filledQuantity: String(expected.filledQuantity),
                  unfilledQuantity: String(expected.unfilledQuantity),
                  takerPrincipalCents: String(expected.takerPrincipalCents),
                  takerFeeCents: String(expected.takerFeeCents),
                  netCashCents: String(expected.netCashCents),
                  requiredAvailableCents: String(expected.requiredAvailableCents),
                  requiredFreeShares: String(expected.requiredFreeShares),
                });
                expect(
                  quoted.selfTradeCancellations.map((cancellation) => ({
                    orderId: cancellation.orderId,
                    quantity: cancellation.quantity,
                  }))
                ).toEqual(
                  expected.selfTradeCancellations.map((cancellation) => ({
                    orderId: dbOrderIdByModelId.get(cancellation.orderId),
                    quantity: String(cancellation.quantity),
                  }))
                );

                const serialized = JSON.stringify(quoted);
                for (const candidate of users) {
                  expect(serialized).not.toContain(candidate.userId);
                }
              }

              expectSameState(
                model,
                await snapshotMarket(
                  appPool,
                  marketId,
                  users.map((user) => user.userId)
                )
              );
            }

            if (shouldResolve) {
              model.resolve(resolution, voidPrice);
              await closeProposeFinalize(appPool, marketId, {
                outcome: resolution,
              });
            }

            expectSameState(
              model,
              await snapshotMarket(
                appPool,
                marketId,
                users.map((user) => user.userId)
              )
            );
          }
        ),
        { numRuns: fuzzRuns, seed: fuzzSeed, verbose: false }
      );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const match = /seed:\s*(-?\d+)/.exec(message);
        const seed =
          match?.[1] ?? (fuzzSeed === undefined ? "unknown" : String(fuzzSeed));
        console.error(`[fuzz] failing seed: ${seed}`);
        throw error;
      }
    },
    300_000
  );
});
