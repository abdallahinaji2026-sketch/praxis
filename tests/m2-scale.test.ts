import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createMarket, placeOrder } from "../src/market.js";
import { reconcile } from "../src/reconcile.js";
import {
  resetAndMigrate,
  getTestDatabaseUrls,
  cleanupTestDatabase,
} from "./helpers.js";
import { createFundedUsers } from "./m2-helpers.js";
import { closeProposeFinalize } from "./m3-helpers.js";

let ownerPool: Pool;
let appPool: Pool;

beforeAll(async () => {
  await resetAndMigrate();
  const dbUrls = getTestDatabaseUrls();
  ownerPool = new Pool({ connectionString: dbUrls.ownerDatabaseUrl, max: 60 });
  appPool = new Pool({ connectionString: dbUrls.appDatabaseUrl, max: 60 });
});

afterAll(async () => {
  await ownerPool.end();
  await appPool.end();
  await cleanupTestDatabase();
});

function key(): string {
  return randomUUID();
}

it(
  "settles a market with about 1000 positions and records the duration",
  async () => {
    const userCount = 1_000;
    const users = await createFundedUsers(ownerPool, appPool, userCount, 1_000n);
    const marketId = (
      await createMarket(appPool, {
        symbol: `SCALE_${randomUUID().replace(/-/g, "")}`,
        takerFeeBps: 700,
      })
    ).marketId;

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
    const settled = await closeProposeFinalize(appPool, marketId, {
      outcome: "YES",
    });
    const durationMs = performance.now() - started;
    console.log(
      `[scale] settlement of ${settled.settlement.totalPairs} pairs across ` +
        `${positions.rows[0]?.count} positions took ${durationMs.toFixed(0)} ms`
    );

    expect(settled.settlement.totalPairs).toBe("500");
    expect(settled.settlement.totalPayoutCents).toBe("50000");
    expect(durationMs).toBeLessThan(30_000);
    expect((await reconcile(appPool)).ok).toBe(true);
  },
  300_000
);
