import type { Pool, PoolClient } from "pg";
import type { Outcome } from "./market.js";
import { RangeTooLargeError } from "./marketErrors.js";
import { ValidationError, isUuid } from "./ledger.js";
import {
  decodeCursor,
  encodeCursor,
  filterHash,
  limitFrom,
} from "./pagination.js";

type Db = Pool | PoolClient;

export const HISTORY_BUCKETS = ["1m", "5m", "15m", "1h", "6h", "1d"] as const;
export type HistoryBucket = (typeof HISTORY_BUCKETS)[number];

const BUCKET_SECONDS: Record<HistoryBucket, number> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3_600,
  "6h": 21_600,
  "1d": 86_400,
};

const MAX_WINDOW_MS = 90 * 24 * 60 * 60 * 1_000;
const MAX_DENSE_BUCKETS = 1_000;

export interface HistoryOptions {
  outcome?: Outcome;
  bucket?: HistoryBucket;
  from?: string | null;
  to?: string | null;
  limit?: number | string;
  cursor?: string | null;
}

export interface HistoryBucketPoint {
  start: string;
  end: string;
  lastPriceCents: number;
  tradeCount: number;
  volumeShares: string;
  volumeCents: string;
}

export interface HistoryPage {
  marketId: string;
  outcome: Outcome;
  bucket: HistoryBucket;
  from: string;
  to: string;
  buckets: HistoryBucketPoint[];
  nextCursor: string | null;
}

function isoOrNull(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be an ISO-8601 timestamp`);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new ValidationError(`${field} must be an ISO-8601 timestamp`);
  }
  return new Date(parsed).toISOString();
}

function outcomeFrom(value: unknown): Outcome {
  if (value === undefined || value === null) {
    return "YES";
  }
  if (value !== "YES" && value !== "NO") {
    throw new ValidationError("outcome must be YES or NO");
  }
  return value;
}

function bucketFrom(value: unknown): HistoryBucket {
  if (value === undefined || value === null) {
    return "1h";
  }
  if (
    typeof value !== "string" ||
    !HISTORY_BUCKETS.includes(value as HistoryBucket)
  ) {
    throw new ValidationError(
      "bucket must be one of 1m, 5m, 15m, 1h, 6h, or 1d"
    );
  }
  return value as HistoryBucket;
}

/**
 * Executed-trade price history. One query, executed-trade data only, no
 * participant identities. Empty buckets are omitted rather than filled.
 */
export async function getMarketHistory(
  db: Db,
  marketId: string,
  options: HistoryOptions = {}
): Promise<HistoryPage> {
  if (!isUuid(marketId)) {
    throw new ValidationError("marketId must be a UUID");
  }
  const outcome = outcomeFrom(options.outcome);
  const bucket = bucketFrom(options.bucket);
  const from = isoOrNull(options.from, "from");
  const to = isoOrNull(options.to, "to");
  const limit = limitFrom(options.limit, 200, 500);

  const sort = `history:${outcome}:${bucket}`;
  const hash = filterHash({ marketId, outcome, bucket });
  const cursor =
    options.cursor === undefined || options.cursor === null
      ? null
      : decodeCursor(options.cursor, sort, hash, ["timestamp"]);
  const afterStart =
    cursor === null || cursor.k[0] === null || cursor.k[0] === ""
      ? null
      : (cursor.k[0] as string);
  if (cursor !== null && afterStart === null) {
    throw new ValidationError("invalid history cursor");
  }

  const result = await db.query<{
    from_ts: Date;
    to_ts: Date;
    bucket_count: number;
    start: Date | null;
    end: Date | null;
    last_price: number | string | null;
    trade_count: number | null;
    volume_shares: string | null;
    volume_cents: string | null;
  }>(
    `WITH bounds AS (
       SELECT COALESCE($3::timestamptz,
                       COALESCE($4::timestamptz, now()) - interval '7 days') AS from_ts,
              COALESCE($4::timestamptz, now()) AS to_ts,
              ${BUCKET_SECONDS[bucket]}::int AS bucket_seconds
     ),
     params AS (
       SELECT from_ts, to_ts, bucket_seconds,
              CEIL(extract(epoch from (to_ts - from_ts)) / bucket_seconds)::int
                AS bucket_count
         FROM bounds
     ),
     trade_prices AS (
       SELECT t.id, t.market_id, t.created_at,
              CASE WHEN count(*) = 2
                   THEN max(tl.price_cents) FILTER (WHERE tl.role = 'taker')
                   ELSE max(tl.price_cents) END AS price_cents,
              max(tl.quantity) AS quantity
         FROM trades t
         JOIN bounds b ON true
         JOIN trade_legs tl ON tl.trade_id = t.id AND tl.outcome = $2::outcome
        WHERE t.market_id = $1
          AND t.created_at >= b.from_ts
          AND t.created_at < b.to_ts
        GROUP BY t.id, t.market_id, t.created_at
     ),
     bucketed AS (
       SELECT date_trunc('milliseconds',
                date_bin(make_interval(secs => p.bucket_seconds), tp.created_at,
                         '2000-01-01T00:00:00Z'::timestamptz)) AS start,
              count(*)::int AS trade_count,
              sum(tp.quantity)::text AS volume_shares,
              sum(tp.price_cents::bigint * tp.quantity)::text AS volume_cents,
              (array_agg(tp.price_cents ORDER BY tp.created_at DESC, tp.id DESC))[1]
                AS last_price
         FROM trade_prices tp
         CROSS JOIN params p
        WHERE tp.created_at >= p.from_ts
          AND tp.created_at < p.to_ts
        GROUP BY start
     ),
     page AS (
       SELECT * FROM bucketed
        WHERE ($5::timestamptz IS NULL OR start > $5::timestamptz)
        ORDER BY start
        LIMIT $6
     )
     SELECT p.from_ts, p.to_ts, p.bucket_count,
            pg.start, pg.start + make_interval(secs => p.bucket_seconds) AS end,
            pg.last_price, pg.trade_count, pg.volume_shares, pg.volume_cents
       FROM params p
       LEFT JOIN page pg ON true
      ORDER BY pg.start`,
    [marketId, outcome, from, to, afterStart, limit + 1]
  );

  const bounds = result.rows[0];
  if (!bounds) {
    throw new ValidationError("history bounds were not returned");
  }
  const windowMs = bounds.to_ts.getTime() - bounds.from_ts.getTime();
  if (windowMs <= 0) {
    throw new ValidationError("from must be before to");
  }
  if (windowMs > MAX_WINDOW_MS) {
    throw new RangeTooLargeError("history window must be at most 90 days");
  }
  if (bounds.bucket_count > MAX_DENSE_BUCKETS) {
    throw new RangeTooLargeError(
      "history window must contain at most 1000 buckets; choose a coarser bucket or a shorter window"
    );
  }

  const rows = result.rows.filter((row) => row.start !== null && row.end !== null);
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && last && last.start !== null
      ? encodeCursor(sort, hash, [last.start.toISOString()])
      : null;

  return {
    marketId,
    outcome,
    bucket,
    from: bounds.from_ts.toISOString(),
    to: bounds.to_ts.toISOString(),
    buckets: pageRows.map((row) => ({
      start: (row.start as Date).toISOString(),
      end: (row.end as Date).toISOString(),
      lastPriceCents: Number(row.last_price),
      tradeCount: row.trade_count ?? 0,
      volumeShares: row.volume_shares ?? "0",
      volumeCents: row.volume_cents ?? "0",
    })),
    nextCursor,
  };
}
