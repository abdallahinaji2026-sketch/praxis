import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { getMarketHistory } from "../src/history.js";
import { getOrderBook } from "../src/market.js";
import {
  assertLocalSeedTarget,
  loadOrCreateDemoCredentials,
  runM6DemoSeed,
} from "../scripts/seed-m6-demo.js";
import { closeProposeFinalize } from "./m3-helpers.js";
import {
  cleanupTestDatabase,
  resetAndMigrate,
} from "./helpers.js";

let ownerPool: Pool;
let appPool: Pool;
let databaseUrls: { ownerDatabaseUrl: string; appDatabaseUrl: string };
const tempDirectories: string[] = [];

beforeAll(async () => {
  databaseUrls = await resetAndMigrate();
  ownerPool = new Pool({ connectionString: databaseUrls.ownerDatabaseUrl });
  appPool = new Pool({ connectionString: databaseUrls.appDatabaseUrl });
});

afterAll(async () => {
  await Promise.all([ownerPool?.end(), appPool?.end()]);
  await cleanupTestDatabase();
});

afterEach(async () => {
  await Promise.all(
    tempDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  );
});

describe("M6 local demo seed", () => {
  it("refuses production, remote, and mismatched database targets", () => {
    const ownerDatabaseUrl = "postgres://praxis:praxis@localhost:5435/praxis";
    const appDatabaseUrl = "postgres://praxis_app:praxis_app@localhost:5435/praxis";

    expect(() =>
      assertLocalSeedTarget({
        nodeEnv: "development",
        ownerDatabaseUrl,
        appDatabaseUrl,
      })
    ).toThrow(/M6_DEMO_SEED_ALLOW_LOCAL=1/);
    expect(() =>
      assertLocalSeedTarget({
        nodeEnv: "production",
        allowLocalSeed: true,
        ownerDatabaseUrl,
        appDatabaseUrl,
      })
    ).toThrow(/production/i);
    expect(() =>
      assertLocalSeedTarget({
        nodeEnv: "development",
        allowLocalSeed: true,
        ownerDatabaseUrl: "postgres://praxis:secret@db.example:5435/praxis",
        appDatabaseUrl,
      })
    ).toThrow(/loopback/i);
    expect(() =>
      assertLocalSeedTarget({
        nodeEnv: "development",
        allowLocalSeed: true,
        ownerDatabaseUrl:
          "postgres://praxis:praxis@localhost:5435/praxis?host=db.example",
        appDatabaseUrl,
      })
    ).toThrow(/target in the URL/i);
    expect(() =>
      assertLocalSeedTarget({
        nodeEnv: "development",
        allowLocalSeed: true,
        ownerDatabaseUrl,
        appDatabaseUrl: "postgres://praxis_app:praxis_app@localhost:5435/other",
      })
    ).toThrow(/same local database/i);
    expect(() =>
      assertLocalSeedTarget({
        nodeEnv: "development",
        allowLocalSeed: true,
        ownerDatabaseUrl,
        appDatabaseUrl,
      })
    ).not.toThrow();
  });

  it("persists generated credentials and reuses them on reruns", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "praxis-m6-demo-seed-")
    );
    const credentialsPath = path.join(tempDirectory, "credentials.json");
    try {
      const first = await loadOrCreateDemoCredentials(credentialsPath, {});
      const second = await loadOrCreateDemoCredentials(credentialsPath, {});
      expect(second).toEqual(first);
      expect(new Set(Object.values(first)).size).toBe(6);
      await expect(
        loadOrCreateDemoCredentials(credentialsPath, {
          M6_DEMO_PASSWORD_CREATOR: "a-different-password-value",
        })
      ).rejects.toThrow(/differs from the password saved/i);
      expect(JSON.parse(await readFile(credentialsPath, "utf8"))).toEqual({
        version: 1,
        credentials: first,
      });
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });

  it("creates distinct roles, demo contracts, and a priced two-sided book idempotently", async () => {
    const tempDirectory = await mkdtemp(
      path.join(os.tmpdir(), "praxis-m6-demo-seed-run-")
    );
    tempDirectories.push(tempDirectory);
    const credentialsPath = path.join(tempDirectory, "credentials.json");
    const target = {
      nodeEnv: "test",
      allowLocalSeed: true,
      ownerDatabaseUrl: databaseUrls.ownerDatabaseUrl,
      appDatabaseUrl: databaseUrls.appDatabaseUrl,
    };
    const savedCredentials = await loadOrCreateDemoCredentials(credentialsPath, {});
    const first = await runM6DemoSeed(target, credentialsPath, {});
    const firstMarket = first.markets[0];
    expect(firstMarket).toBeDefined();
    expect(new Set(Object.values(first.accounts).map((account) => account.id)).size).toBe(6);
    expect(first.markets).toHaveLength(3);

    const roles = await ownerPool.query<{ role: string; user_id: string }>(
      `SELECT role, user_id
         FROM admin_roles
        WHERE user_id = ANY($1::uuid[])
        ORDER BY role`,
      [
        [
          first.accounts.creator.id,
          first.accounts.resolver.id,
          first.accounts.reviewer.id,
          first.accounts.compliance.id,
        ],
      ]
    );
    expect(roles.rows).toEqual(
      expect.arrayContaining([
        { role: "market_creator", user_id: first.accounts.creator.id },
        { role: "resolver", user_id: first.accounts.resolver.id },
        { role: "dispute_reviewer", user_id: first.accounts.reviewer.id },
        { role: "compliance", user_id: first.accounts.compliance.id },
      ])
    );

    const specs = await appPool.query<{
      symbol: string;
      status: string;
      dispute_window_minutes: number;
      question: string;
      primary_source_url: string;
      fallback_source_url: string;
    }>(
      `SELECT m.symbol, m.status, s.dispute_window_minutes, s.question,
              s.primary_source_url, s.fallback_source_url
         FROM markets m
         JOIN market_specs s ON s.market_id = m.id
        WHERE m.id = ANY($1::uuid[])
        ORDER BY m.symbol`,
      [first.markets.map((market) => market.marketId)]
    );
    expect(specs.rows).toHaveLength(3);
    for (const spec of specs.rows) {
      expect(spec.status).toBe("open");
      expect(spec.dispute_window_minutes).toBe(1);
      expect(spec.question.length).toBeGreaterThan(20);
      expect(spec.primary_source_url).toMatch(/^https:\/\//);
      expect(spec.fallback_source_url).toMatch(/^https:\/\//);
    }

    for (const market of first.markets) {
      const book = await getOrderBook(appPool, market.marketId);
      expect(book.bids.YES.length).toBeGreaterThan(0);
      expect(book.bids.NO.length).toBeGreaterThan(0);
      expect(book.asks.YES.length).toBeGreaterThan(0);
      expect(book.asks.NO.length).toBeGreaterThan(0);
    }
    const history = await getMarketHistory(appPool, firstMarket!.marketId, {
      outcome: "YES",
      bucket: "1h",
    });
    expect(history.buckets.length).toBeGreaterThan(0);
    expect(history.buckets[0]?.lastPriceCents).toBeGreaterThan(0);

    const before = await appPool.query<{
      users: string;
      markets: string;
      orders: string;
      trades: string;
      grants: string;
      granted_cents: string;
    }>(
      `SELECT
         (SELECT count(*) FROM users WHERE handle LIKE 'm6demo_%')::text AS users,
         (SELECT count(*) FROM markets WHERE symbol LIKE 'M6_DEMO_%')::text AS markets,
         (SELECT count(*) FROM orders WHERE market_id = $1)::text AS orders,
         (SELECT count(*) FROM trades WHERE market_id = $1)::text AS trades,
         (SELECT count(DISTINCT tx.id)
            FROM ledger_transactions tx
            JOIN ledger_entries le ON le.transaction_id = tx.id
            JOIN accounts a ON a.id = le.account_id
           WHERE tx.tx_type = 'faucet_grant'
             AND a.user_id = ANY($2::uuid[]))::text AS grants,
         (SELECT COALESCE(sum(le.amount_cents), 0)
            FROM ledger_transactions tx
            JOIN ledger_entries le ON le.transaction_id = tx.id
            JOIN accounts a ON a.id = le.account_id
           WHERE tx.tx_type = 'faucet_grant'
             AND a.account_type = 'user_cash_available'
             AND a.user_id = ANY($2::uuid[]))::text AS granted_cents`,
      [
        firstMarket!.marketId,
        Object.values(first.accounts).map((account) => account.id),
      ]
    );

    const second = await runM6DemoSeed(target, credentialsPath, {});
    const after = await appPool.query(
      `SELECT
         (SELECT count(*) FROM users WHERE handle LIKE 'm6demo_%')::text AS users,
         (SELECT count(*) FROM markets WHERE symbol LIKE 'M6_DEMO_%')::text AS markets,
         (SELECT count(*) FROM orders WHERE market_id = $1)::text AS orders,
         (SELECT count(*) FROM trades WHERE market_id = $1)::text AS trades,
         (SELECT count(DISTINCT tx.id)
            FROM ledger_transactions tx
            JOIN ledger_entries le ON le.transaction_id = tx.id
            JOIN accounts a ON a.id = le.account_id
           WHERE tx.tx_type = 'faucet_grant'
             AND a.user_id = ANY($2::uuid[]))::text AS grants,
         (SELECT COALESCE(sum(le.amount_cents), 0)
            FROM ledger_transactions tx
            JOIN ledger_entries le ON le.transaction_id = tx.id
            JOIN accounts a ON a.id = le.account_id
           WHERE tx.tx_type = 'faucet_grant'
             AND a.account_type = 'user_cash_available'
             AND a.user_id = ANY($2::uuid[]))::text AS granted_cents`,
      [
        firstMarket!.marketId,
        Object.values(first.accounts).map((account) => account.id),
      ]
    );
    expect(second.accounts).toEqual(first.accounts);
    expect(second.markets).toEqual(first.markets);
    expect(after.rows[0]).toEqual(before.rows[0]);
    expect(before.rows[0]).toMatchObject({
      users: "6",
      markets: "3",
      orders: "6",
      trades: "1",
      grants: "6",
      granted_cents: "600000",
    });
    expect(savedCredentials).toEqual(
      await loadOrCreateDemoCredentials(credentialsPath, {})
    );

    const journey = await closeProposeFinalize(appPool, firstMarket!.marketId, {
      actorId: first.accounts.resolver.id,
      outcome: "YES",
    });
    expect(journey).toMatchObject({
      status: "resolved",
      resolution: "YES",
      settlement: { settlementPriceCents: 100 },
    });
    const lifecycle = await appPool.query<{
      status: string;
      resolution: string | null;
      public_events: string[];
    }>(
      `SELECT m.status, s.resolution,
              ARRAY(
                SELECT event_type::text
                  FROM public_log_entries e
                 WHERE e.market_id = m.id
                 ORDER BY e.sequence
              ) AS public_events
         FROM markets m
         JOIN settlements s ON s.market_id = m.id
        WHERE m.id = $1`,
      [firstMarket!.marketId]
    );
    expect(lifecycle.rows[0]).toMatchObject({
      status: "resolved",
      resolution: "YES",
    });
    expect(lifecycle.rows[0]?.public_events).toEqual(
      expect.arrayContaining([
        "market_closed",
        "resolution_proposed",
        "market_resolved",
        "settlement_completed",
      ])
    );
  });
});
