import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { LOCAL_APP_DATABASE_URL, LOCAL_OWNER_DATABASE_URL } from "../src/config.js";
import { createPool } from "../src/db.js";
import { resetDatabase } from "../src/dev.js";
import { LedgerError, postLedgerTransaction } from "../src/ledger.js";
import { closeMarket, placeOrder, type Outcome } from "../src/market.js";
import {
  createDraftMarket,
  decideDispute,
  finalizeResolution,
  getMarketLifecycle,
  getPublicLog,
  openDispute,
  openMarket,
  proposeResolution,
  updateMarketSpec,
  verifyPublicLog,
} from "../src/lifecycle.js";
import { runMigrations } from "../src/migrate.js";
import { reconcile } from "../src/reconcile.js";
import type { MarketSpecInput } from "../src/market.js";

const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000001";
const SYSTEM_FAUCET_ACCOUNT_ID = "00000000-0000-0000-0000-000000000002";
const RESOLVER_BOT_ID = "00000000-0000-0000-0000-000000000003";
const MARKET_CREATOR_BOT_ID = "00000000-0000-0000-0000-000000000004";
const DISPUTE_REVIEWER_BOT_ID = "00000000-0000-0000-0000-000000000005";

const ownerDatabaseUrl = process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL;
const appDatabaseUrl = process.env.APP_DATABASE_URL ?? LOCAL_APP_DATABASE_URL;

let failures = 0;

function pass(message: string): void {
  console.log(`  [PASS] ${message}`);
}

function fail(message: string): void {
  failures += 1;
  console.error(`  [FAIL] ${message}`);
}

function check(condition: boolean, message: string): void {
  if (condition) pass(message);
  else fail(message);
}

function errorSummary(error: unknown): string {
  if (error instanceof LedgerError) {
    return `${error.code}: ${error.message}`;
  }
  if (error !== null && typeof error === "object" && "code" in error) {
    const pg = error as { code?: string; constraint?: string; message?: string };
    return `PostgreSQL ${pg.code}${pg.constraint ? ` (${pg.constraint})` : ""}: ${pg.message ?? ""}`;
  }
  return error instanceof Error ? error.message : String(error);
}

async function expectFailure(
  name: string,
  operation: () => Promise<unknown>
): Promise<void> {
  try {
    await operation();
    fail(`${name} unexpectedly succeeded`);
  } catch (error) {
    pass(`${name} was rejected — ${errorSummary(error)}`);
  }
}

interface DemoUser {
  userId: string;
  availableAccountId: string;
  reservedAccountId: string;
}

async function createDemoUser(pool: Pool): Promise<DemoUser> {
  const userId = randomUUID();
  const availableAccountId = randomUUID();
  const reservedAccountId = randomUUID();

  await pool.query("INSERT INTO users (id, handle) VALUES ($1, $2)", [
    userId,
    `m3_demo_${userId.replace(/-/g, "").slice(0, 18)}`,
  ]);
  await pool.query(
    `UPDATE user_profiles
        SET residency_region = 'NV',
            kyc_status = 'verified',
            kyc_verified_at = clock_timestamp()
      WHERE user_id = $1`,
    [userId]
  );
  await pool.query(
    `INSERT INTO accounts (id, account_type, user_id)
     VALUES ($1, 'user_cash_available', $2),
            ($3, 'user_cash_reserved', $2)`,
    [availableAccountId, userId, reservedAccountId]
  );

  return { userId, availableAccountId, reservedAccountId };
}

function demoSpec(): MarketSpecInput {
  const now = Date.now();
  return {
    question: "Will the demo event happen before the deadline?",
    primarySourceName: "Demo Primary Source",
    primarySourceUrl: "https://example.com/demo/primary",
    fallbackSourceName: "Demo Fallback Source",
    fallbackSourceUrl: "https://example.com/demo/fallback",
    resolutionTimezone: "UTC",
    closeTime: new Date(now + 3_600_000).toISOString(),
    tieBreakRule: "Earliest matching trade",
    postponementRule: "The market stays open until the event occurs",
    cancellationRule: "void_at_price",
    cancellationVoidPriceCents: 50,
    lastTradeFallbackPriceCents: 50,
    maxResolutionTime: new Date(now + 7_200_000).toISOString(),
    disputeWindowMinutes: 1,
    disputeDecisionDeadlineMinutes: 4320,
  };
}

function actorLabel(entry: {
  actor_kind: string;
  actor_id: string | null;
  actor_role: string | null;
}): string {
  if (entry.actor_kind === "participant") {
    return "participant (identity redacted)";
  }
  if (entry.actor_kind === "system") {
    return `system ${entry.actor_id}`;
  }
  return `${entry.actor_role} ${entry.actor_id}`;
}

async function main(): Promise<void> {
  console.log("\n=== PRAXIS M3 demo: spec, lifecycle, public log, disputes, audit ===\n");

  console.log("=== 1. Reset and migrate ===\n");
  await resetDatabase(ownerDatabaseUrl);
  await runMigrations(ownerDatabaseUrl);
  pass("database reset and all 16 migrations applied");

  const ownerPool = createPool(ownerDatabaseUrl, "praxis-demo3-owner");
  const appPool = createPool(appDatabaseUrl, "praxis-demo3-app");

  try {
    const alice = await createDemoUser(appPool);
    const bob = await createDemoUser(appPool);

    await postLedgerTransaction(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: randomUUID(),
      operation: "demo.m3.faucet",
      path: "/demo/m3/faucet",
      txType: "faucet_grant",
      currency: "PLAY",
      entries: [
        { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -20_000n },
        { accountId: alice.availableAccountId, amountCents: 10_000n },
        { accountId: bob.availableAccountId, amountCents: 10_000n },
      ],
    });
    pass("funded Alice and Bob with 10,000 PLAY cents each");

    console.log("\n=== 2. Draft, spec, and open ===\n");
    const draft = await createDraftMarket(appPool, {
      symbol: `M3_DEMO_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      actorId: MARKET_CREATOR_BOT_ID,
    });
    pass(`created draft market ${draft.marketId.slice(0, 8)}… with no spec`);

    await expectFailure("opening a market without a complete spec", () =>
      openMarket(appPool, {
        actorId: MARKET_CREATOR_BOT_ID,
        marketId: draft.marketId,
      })
    );

    await updateMarketSpec(appPool, {
      actorId: MARKET_CREATOR_BOT_ID,
      marketId: draft.marketId,
      spec: demoSpec(),
    });
    pass("wrote the full rulebook: sources, timezone, close time, rules, windows");

    await openMarket(appPool, {
      actorId: MARKET_CREATOR_BOT_ID,
      marketId: draft.marketId,
    });
    pass("opened the market; the spec is now immutable");

    await expectFailure("editing the spec after open", () =>
      updateMarketSpec(appPool, {
        actorId: MARKET_CREATOR_BOT_ID,
        marketId: draft.marketId,
        spec: { ...demoSpec(), question: "A rewritten question" },
      })
    );

    console.log("\n=== 3. Trade, close, propose, dispute, finalize ===\n");
    await placeOrder(appPool, {
      actorId: alice.userId,
      idempotencyKey: randomUUID(),
      marketId: draft.marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 100n,
    });
    await placeOrder(appPool, {
      actorId: bob.userId,
      idempotencyKey: randomUUID(),
      marketId: draft.marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 100n,
    });
    pass("Alice bought 100 YES at 60c; Bob bought 100 NO at 40c; 100 pairs minted");

    const closed = await closeMarket(appPool, {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: randomUUID(),
      marketId: draft.marketId,
    });
    check(closed.result.status === "closed", "closed the market; no more orders are accepted");

    const proposal = await proposeResolution(appPool, {
      actorId: RESOLVER_BOT_ID,
      idempotencyKey: randomUUID(),
      marketId: draft.marketId,
      outcome: "YES",
      evidenceUrl: "https://example.com/demo/evidence",
      notes: "The primary source says YES",
    });
    pass(
      `resolver proposed YES (proposal ${proposal.result.proposal.id.slice(0, 8)}…, dispute window open)`
    );

    const dispute = await openDispute(appPool, {
      actorId: bob.userId,
      idempotencyKey: randomUUID(),
      marketId: draft.marketId,
      reason: "The fallback source read the rule differently",
    });
    pass(
      `Bob (a participant) opened a dispute; deadline ${dispute.result.decisionDeadlineAt}`
    );

    await decideDispute(appPool, {
      actorId: DISPUTE_REVIEWER_BOT_ID,
      idempotencyKey: randomUUID(),
      marketId: draft.marketId,
      decision: "rejected",
      reasoning: "The primary source is unambiguous: YES",
    });
    pass("the independent reviewer rejected the dispute; the proposal stands");

    const finalized = await finalizeResolution(appPool, {
      actorId: RESOLVER_BOT_ID,
      idempotencyKey: randomUUID(),
      marketId: draft.marketId,
      effectiveNow: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    });
    pass(
      `settled ${finalized.result.resolution} via the M2 engine: ` +
        `${finalized.result.settlement.totalPairs} pairs paid ` +
        `${finalized.result.settlement.totalPayoutCents} cents`
    );

    const lifecycle = await getMarketLifecycle(appPool, draft.marketId);
    check(lifecycle.status === "resolved", "market status is resolved");
    check(lifecycle.proposal?.status === "finalized", "proposal is finalized");
    check(lifecycle.dispute?.status === "rejected", "dispute is rejected");

    console.log("\n=== 4. Public hash-chained log ===\n");
    const log = await getPublicLog(appPool, draft.marketId);
    for (const entry of log) {
      const payload = JSON.stringify(entry.payload);
      console.log(
        `  #${entry.sequence} ${entry.event_type.padEnd(22)} ` +
          `${actorLabel(entry)}  ${payload.slice(0, 110)}`
      );
    }
    const participantEntries = log.filter(
      (entry) => entry.actor_kind === "participant"
    );
    check(
      participantEntries.length > 0 &&
        participantEntries.every(
          (entry) => entry.actor_id === null && entry.actor_role === null
        ),
      "participant log entries carry no identity"
    );

    const verified = await verifyPublicLog(appPool, draft.marketId);
    check(
      verified.ok && verified.entriesChecked === log.length,
      `hash chain verified across ${verified.entriesChecked} entries`
    );
    check(
      log.every(
        (entry, index) =>
          index === 0 || entry.previous_hash === log[index - 1]?.entry_hash
      ),
      "each entry links to the previous entry hash"
    );

    console.log("\n=== 5. Tampering attempts ===\n");
    await expectFailure("changing a public log row as the app role", () =>
      appPool.query(
        `UPDATE public_log_entries SET payload = '{"tampered":true}'::jsonb
          WHERE market_id = $1 AND sequence = 2`,
        [draft.marketId]
      )
    );

    const tamperClient = await ownerPool.connect();
    try {
      await tamperClient.query("BEGIN");
      await tamperClient.query("ALTER TABLE public_log_entries DISABLE TRIGGER USER");
      await tamperClient.query(
        `UPDATE public_log_entries
            SET payload = payload || '{"tampered":true}'::jsonb
          WHERE market_id = $1 AND sequence = 2`,
        [draft.marketId]
      );
      await tamperClient.query("ALTER TABLE public_log_entries ENABLE TRIGGER USER");
      const broken = await tamperClient.query<{ ok: boolean; reason: string | null }>(
        "SELECT * FROM verify_public_log($1)",
        [draft.marketId]
      );
      check(
        broken.rows[0]?.ok === false,
        `the verifier caught the tampered payload: ${broken.rows[0]?.reason}`
      );
      await tamperClient.query("ROLLBACK");
    } finally {
      tamperClient.release();
    }
    check(
      (await verifyPublicLog(appPool, draft.marketId)).ok,
      "rolled the tamper back; the chain verifies again"
    );

    console.log("\n=== 6. Admin audit ===\n");
    const audit = await ownerPool.query<{
      actor_role: string;
      action: string;
      target_table: string;
      before_state: Record<string, unknown> | null;
      after_state: Record<string, unknown> | null;
    }>(
      `SELECT actor_role::text, action::text, target_table, before_state, after_state
         FROM admin_audit_log
        WHERE market_id = $1
        ORDER BY id`,
      [draft.marketId]
    );
    for (const row of audit.rows) {
      console.log(
        `  ${row.actor_role.padEnd(16)} ${row.action.padEnd(22)} ${row.target_table.padEnd(22)} ` +
          `before=${row.before_state ? "yes" : "no"} after=${row.after_state ? "yes" : "no"}`
      );
    }
    check(
      audit.rows.some(
        (row) => row.action === "market.spec.update" && row.after_state !== null
      ),
      "audit recorded who changed the spec and the resulting state"
    );

    console.log("\n=== 7. Reconciliation ===\n");
    const report = await reconcile(appPool);
    check(report.ok, "reconciliation found zero mismatches after the M3 lifecycle");
    console.log(
      `  cash accounts=${report.accountsChecked} share accounts=${report.shareAccountsChecked} ` +
        `trades=${report.tradesChecked} ledger transactions=${report.transactionsChecked}`
    );
  } finally {
    await ownerPool.end();
    await appPool.end();
  }

  if (failures > 0) {
    console.error(`\nDEMO FAILED: ${failures} check(s) failed.`);
    process.exit(1);
  }

  console.log(
    "\nDEMO PASSED: M3 spec, lifecycle, public log, disputes, audit, and settlement are clean."
  );
}

await main();
