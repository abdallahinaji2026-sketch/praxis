import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  ADMIN_ROLE_MATRIX,
  getMarketAudit,
  requireAdminRole,
  type AdminAuditPage,
} from "../src/adminReads.js";
import { getMarketHistory, type HistoryPage } from "../src/history.js";
import { placeOrder } from "../src/market.js";
import {
  getMarketDetail,
  listMarkets,
  type MarketDetail,
  type MarketListResponse,
} from "../src/readModel.js";
import { createFundedUsers } from "./m2-helpers.js";
import { grantRole } from "./m3-helpers.js";
import { createUser, type TestUser } from "./helpers.js";

export const M5_SCALE_MARKET_COUNT = 10_000;
const DETAIL_SYMBOL = "m5scale_00001";
const AUDIT_MARKET_LIMIT = 200;
const AUDIT_ROWS_PER_MARKET = 100;

export interface M5ScaleFixture {
  creator: TestUser;
  reader: TestUser;
  traders: TestUser[];
  detailMarketId: string;
  marketIds: string[];
}

export interface PlanNode {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Loops"?: number;
  "Actual Rows"?: number;
  "Actual Total Time"?: number;
  "Plan Rows"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: PlanNode[];
  [key: string]: unknown;
}

export interface ExplainDocument {
  Plan: PlanNode;
  "Planning Time": number;
  "Execution Time": number;
  Triggers?: unknown[];
}

export interface RecordedQuery {
  sql: string;
  values: readonly unknown[];
}

export interface RecordedPlan {
  label: string;
  sql: string;
  values: readonly unknown[];
  document: ExplainDocument;
}

export interface M5ScalePlans {
  selectiveList: {
    result: MarketListResponse;
    queryCount: number;
    plan: RecordedPlan;
  };
  recentList: {
    result: MarketListResponse;
    queryCount: number;
    plan: RecordedPlan;
  };
  detail: {
    result: MarketDetail;
    queryCount: number;
    plans: {
      market: RecordedPlan;
      book: RecordedPlan;
      pricing: RecordedPlan;
      log: RecordedPlan;
    };
  };
  history: {
    result: HistoryPage;
    queryCount: number;
    plan: RecordedPlan;
  };
  adminAudit: {
    result: AdminAuditPage;
    queryCount: number;
    plan: RecordedPlan;
  };
}

interface RecordingPool {
  db: Pool;
  queries: RecordedQuery[];
  drain(): RecordedQuery[];
}

/**
 * Wrap a pool so a service call's exact statements can be captured and then
 * replayed under EXPLAIN. The wrapper forwards every call transparently.
 */
export function recordingPool(pool: Pool): RecordingPool {
  const queries: RecordedQuery[] = [];
  const record = (sql: string, values?: readonly unknown[]): void => {
    queries.push({ sql, values: values ?? [] });
  };

  const db = {
    query: ((textOrConfig: unknown, values?: readonly unknown[]) => {
      if (typeof textOrConfig === "string") {
        record(textOrConfig, values);
        return values === undefined
          ? pool.query(textOrConfig)
          : pool.query(textOrConfig, values as unknown[]);
      }
      const config = textOrConfig as { text: string; values?: readonly unknown[] };
      record(config.text, config.values);
      return pool.query(config as never);
    }) as Pool["query"],
  } as unknown as Pool;

  return {
    db,
    queries,
    drain(): RecordedQuery[] {
      const drained = [...queries];
      queries.length = 0;
      return drained;
    },
  };
}

async function explainQuery(
  pool: Pool,
  label: string,
  query: RecordedQuery
): Promise<RecordedPlan> {
  const text = `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.sql}`;
  const result =
    query.values.length === 0
      ? await pool.query<{ "QUERY PLAN": ExplainDocument[] }>(text)
      : await pool.query<{ "QUERY PLAN": ExplainDocument[] }>(text, [
          ...query.values,
        ]);
  const document = result.rows[0]?.["QUERY PLAN"]?.[0];
  if (!document) {
    throw new Error(`EXPLAIN returned no plan for ${label}`);
  }
  return {
    label,
    sql: query.sql,
    values: query.values,
    document,
  };
}

function lastQuery(queries: RecordedQuery[], label: string): RecordedQuery {
  const query = queries[queries.length - 1];
  if (!query) {
    throw new Error(`No query captured for ${label}`);
  }
  return query;
}

/**
 * Seed the ten-thousand-market fixture. All writes are bulk inserts through the
 * owner pool; the only exercise of runtime code is the small book and trade set
 * on the detail market.
 */
export async function seedM5ScaleFixture(
  ownerPool: Pool,
  appPool: Pool
): Promise<M5ScaleFixture> {
  const creator = await createUser(appPool);
  await grantRole(ownerPool, creator.userId, "market_creator");
  const reader = await createUser(appPool);
  const traders = await createFundedUsers(ownerPool, appPool, 8, 1_000_000n);

  await ownerPool.query(
    `INSERT INTO markets (symbol, status, visibility, country_code, created_at)
     SELECT 'm5scale_' || lpad(i::text, 5, '0'),
            'draft'::market_status,
            (CASE WHEN i % 10 = 0 THEN 'local' ELSE 'global' END)::market_visibility,
            (CASE WHEN i % 10 = 0 THEN 'US' ELSE NULL END)::char(2),
            now() - make_interval(mins => i)
       FROM generate_series(1, $1::int) AS i`,
    [M5_SCALE_MARKET_COUNT]
  );

  await ownerPool.query(
    `INSERT INTO market_specs (
       market_id, question, primary_source_name, primary_source_url,
       fallback_source_name, fallback_source_url, resolution_timezone,
       close_time, tie_break_rule, postponement_rule, cancellation_rule,
       cancellation_void_price_cents, last_trade_fallback_price_cents,
       max_resolution_time, dispute_window_minutes,
       dispute_decision_deadline_minutes, product_type
     )
     SELECT m.id,
            'Scale market ' || m.symbol || '?',
            'Primary source',
            'https://primary.example/' || m.symbol,
            'Fallback source',
            'https://fallback.example/' || m.symbol,
            'UTC',
            now() + make_interval(days => ((m.n * 7) % 120) + 1),
            'Nearest official result',
            'Wait for official confirmation',
            'void_at_price'::cancellation_rule,
            50,
            50,
            now() + make_interval(days => ((m.n * 7) % 120) + 8),
            60,
            4320,
            (ARRAY['event_contract', 'sports_contract', 'financial_contract'])
              [1 + (m.n % 3)]::product_type
       FROM (
         SELECT id, symbol, substring(symbol from 9)::int AS n
           FROM markets
          WHERE symbol LIKE 'm5scale_%'
       ) m`,
    []
  );

  // "weather" and "health" are deliberately sparse so the selective list plan
  // must use the assignment indexes instead of scanning all ten thousand rows.
  await ownerPool.query(
    `WITH base AS (
       SELECT id, substring(symbol from 9)::int AS n
         FROM markets
        WHERE symbol LIKE 'm5scale_%'
     )
     INSERT INTO market_category_assignments (market_id, category_slug)
     SELECT id,
            CASE WHEN n % 50 = 0 THEN 'weather'
                 ELSE (ARRAY['politics', 'sports', 'finance', 'science',
                             'culture', 'other'])[1 + (n % 6)]
            END
       FROM base`
  );

  await ownerPool.query(
    `WITH base AS (
       SELECT id, substring(symbol from 9)::int AS n
         FROM markets
        WHERE symbol LIKE 'm5scale_%'
     ),
     expanded AS (
       SELECT id, n, 0 AS slot FROM base
       UNION ALL SELECT id, n, 1 FROM base
       UNION ALL SELECT id, n, 2 FROM base
     )
     INSERT INTO market_tag_assignments (market_id, tag_slug)
     SELECT DISTINCT id,
            CASE
              WHEN slot = 0 AND n % 37 = 0 THEN 'health'
              ELSE (ARRAY['election', 'policy', 'crypto', 'ai', 'climate',
                          'economy', 'regulation', 'conflict', 'awards',
                          'health'])[1 + ((n + slot * 3) % 10)]
            END
       FROM expanded
     ON CONFLICT (market_id, tag_slug) DO NOTHING`
  );

  await ownerPool.query(
    `UPDATE markets
        SET status = 'open',
            opened_by = $1,
            opened_at = now()
      WHERE symbol LIKE 'm5scale_%'`,
    [creator.userId]
  );

  const ids = await ownerPool.query<{ id: string; symbol: string }>(
    `SELECT id, symbol FROM markets
      WHERE symbol LIKE 'm5scale_%'
      ORDER BY symbol`
  );
  const marketIds = ids.rows.map((row) => row.id);
  const detailMarketId = ids.rows.find(
    (row) => row.symbol === DETAIL_SYMBOL
  )?.id;
  if (!detailMarketId) {
    throw new Error("scale fixture detail market was not seeded");
  }

  await ownerPool.query(
    `INSERT INTO admin_audit_log (
       actor_id, actor_role, action, market_id, target_table, target_id,
       before_state, after_state, created_at
     )
     SELECT $1, 'market_creator'::admin_role, 'market.spec.update', m.id,
            'market_specs', m.id::text,
            jsonb_build_object('version', g),
            jsonb_build_object('version', g + 1),
            now() - make_interval(secs => g * 7)
       FROM (
         SELECT id FROM markets
          WHERE symbol LIKE 'm5scale_%'
          ORDER BY symbol
          LIMIT $2
       ) m
       CROSS JOIN generate_series(1, $3::int) AS g`,
    [creator.userId, AUDIT_MARKET_LIMIT, AUDIT_ROWS_PER_MARKET]
  );

  await seedDetailBook(appPool, detailMarketId, traders);

  return { creator, reader, traders, detailMarketId, marketIds };
}

async function seedDetailBook(
  appPool: Pool,
  marketId: string,
  users: TestUser[]
): Promise<void> {
  const order = async (
    user: TestUser,
    side: "buy" | "sell",
    outcome: "YES" | "NO",
    priceCents: number,
    quantity: bigint
  ): Promise<void> => {
    await placeOrder(appPool, {
      actorId: user.userId,
      idempotencyKey: randomUUID(),
      marketId,
      side,
      outcome,
      priceCents,
      quantity,
    });
  };

  // Mint a pair, then transfer shares across the book. The final resting
  // orders leave a two-sided book with several levels.
  await order(users[0]!, "buy", "YES", 60, 30n);
  await order(users[1]!, "buy", "NO", 40, 30n);
  await order(users[0]!, "sell", "YES", 62, 10n);
  await order(users[2]!, "buy", "YES", 63, 4n);
  await order(users[3]!, "buy", "YES", 62, 6n);
  await order(users[4]!, "buy", "YES", 55, 10n);
  await order(users[5]!, "buy", "NO", 45, 10n);
  await order(users[4]!, "sell", "YES", 65, 5n);
  await order(users[6]!, "buy", "YES", 65, 5n);
  await order(users[4]!, "sell", "YES", 70, 5n);
  await order(users[7]!, "buy", "YES", 70, 2n);
  await order(users[6]!, "buy", "YES", 50, 10n);
  await order(users[7]!, "buy", "YES", 48, 5n);

  // Spread the executed trades over the 90-day history window. The append-only
  // guard is toggled only for this fixture timestamp rewrite.
  await appPool.query("ALTER TABLE trades DISABLE TRIGGER USER");
  try {
    await appPool.query(
      `WITH ranked AS (
         SELECT id,
                row_number() OVER (ORDER BY created_at, id)::int AS rn
           FROM trades
          WHERE market_id = $1
       )
       UPDATE trades t
          SET created_at = now() - make_interval(
                days => COALESCE((ARRAY[80, 60, 45, 20, 3, 1])[ranked.rn], 1)
              )
         FROM ranked
        WHERE t.id = ranked.id`,
      [marketId]
    );
  } finally {
    await appPool.query("ALTER TABLE trades ENABLE TRIGGER USER");
  }
}

/**
 * Run the real read services once and capture their exact SQL, then replay the
 * selected statements under EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON).
 */
export async function captureM5ScalePlans(
  appPool: Pool,
  fixture: M5ScaleFixture
): Promise<M5ScalePlans> {
  const recording = recordingPool(appPool);

  const selective = await listMarkets(recording.db, {
    userId: fixture.reader.userId,
    statuses: ["open"],
    category: "weather",
    tags: ["health"],
    tagMode: "any",
    sort: "closing_soon",
    limit: 10,
  });
  const selectiveQueries = recording.drain();
  const selectivePlan = await explainQuery(
    appPool,
    "selective category + tag list (closing_soon)",
    lastQuery(selectiveQueries, "selective list")
  );

  const recent = await listMarkets(recording.db, {
    userId: fixture.reader.userId,
    statuses: ["open"],
    sort: "recent",
    limit: 10,
  });
  const recentQueries = recording.drain();
  const recentPlan = await explainQuery(
    appPool,
    "recent list page",
    lastQuery(recentQueries, "recent list")
  );

  const detail = await getMarketDetail(recording.db, fixture.detailMarketId);
  const detailQueries = recording.drain();
  const detailPlan = {
    market: await explainQuery(
      appPool,
      "market detail: market/spec/taxonomy",
      detailQueries[0]!
    ),
    book: await explainQuery(
      appPool,
      "market detail: effective book",
      detailQueries[1]!
    ),
    pricing: await explainQuery(
      appPool,
      "market detail: 24-hour pricing and volume",
      detailQueries[2]!
    ),
    log: await explainQuery(
      appPool,
      "market detail: public-log head",
      detailQueries[3]!
    ),
  };

  const from = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
  const to = new Date().toISOString();
  const history = await getMarketHistory(recording.db, fixture.detailMarketId, {
    outcome: "YES",
    bucket: "1d",
    from,
    to,
    limit: 90,
  });
  const historyQueries = recording.drain();
  const historyPlan = await explainQuery(
    appPool,
    "90-day price history",
    lastQuery(historyQueries, "history")
  );

  await requireAdminRole(
    recording.db,
    fixture.creator.userId,
    ADMIN_ROLE_MATRIX.audit
  );
  const audit = await getMarketAudit(
    recording.db,
    fixture.detailMarketId,
    { limit: 50 }
  );
  const auditQueries = recording.drain();
  const auditPlan = await explainQuery(
    appPool,
    "admin audit page",
    lastQuery(auditQueries, "admin audit")
  );

  return {
    selectiveList: {
      result: selective,
      queryCount: selectiveQueries.length,
      plan: selectivePlan,
    },
    recentList: {
      result: recent,
      queryCount: recentQueries.length,
      plan: recentPlan,
    },
    detail: {
      result: detail,
      queryCount: detailQueries.length,
      plans: detailPlan,
    },
    history: {
      result: history,
      queryCount: historyQueries.length,
      plan: historyPlan,
    },
    adminAudit: {
      result: audit,
      queryCount: auditQueries.length,
      plan: auditPlan,
    },
  };
}

export function walkPlan(node: PlanNode, visit: (node: PlanNode) => void): void {
  visit(node);
  for (const child of node.Plans ?? []) {
    walkPlan(child, visit);
  }
}

export function planNodes(document: ExplainDocument): PlanNode[] {
  const nodes: PlanNode[] = [];
  walkPlan(document.Plan, (node) => nodes.push(node));
  return nodes;
}

export function planIndexes(document: ExplainDocument): string[] {
  return [
    ...new Set(
      planNodes(document)
        .map((node) => node["Index Name"])
        .filter((name): name is string => typeof name === "string")
    ),
  ];
}

export function planRelations(document: ExplainDocument): string[] {
  return [
    ...new Set(
      planNodes(document)
        .map((node) => node["Relation Name"])
        .filter((name): name is string => typeof name === "string")
    ),
  ];
}

export function planContainsRelation(
  node: PlanNode,
  relation: string
): boolean {
  if (node["Relation Name"] === relation) {
    return true;
  }
  return (node.Plans ?? []).some((child) =>
    planContainsRelation(child, relation)
  );
}

/** Plan nodes that touch a relation more than once per outer row. */
export function expensivePerRowScans(
  document: ExplainDocument,
  relations: readonly string[]
): PlanNode[] {
  const findings: PlanNode[] = [];
  for (const node of planNodes(document)) {
    if (node["Node Type"] !== "Nested Loop") continue;
    const inner = node.Plans?.[1];
    if (!inner) continue;
    const loops = inner["Actual Loops"] ?? 1;
    if (loops <= 100) continue;
    if (relations.some((relation) => planContainsRelation(inner, relation))) {
      findings.push(node);
    }
  }
  return findings;
}

export function planSummary(document: ExplainDocument): string[] {
  return planNodes(document).map((node) => {
    const parts = [node["Node Type"]];
    if (node["Relation Name"]) parts.push(`relation=${node["Relation Name"]}`);
    if (node["Index Name"]) parts.push(`index=${node["Index Name"]}`);
    if (node["Actual Loops"] !== undefined) {
      parts.push(`loops=${node["Actual Loops"]}`);
    }
    if (node["Actual Rows"] !== undefined) {
      parts.push(`rows=${node["Actual Rows"]}`);
    }
    if (node["Actual Total Time"] !== undefined) {
      parts.push(`time=${node["Actual Total Time"].toFixed(3)}ms`);
    }
    return parts.join(" ");
  });
}
