import type { Pool, PoolClient } from "pg";
import type {
  MarketStatus,
  Outcome,
  ProductType,
  Resolution,
} from "./market.js";
import { MarketNotFoundError } from "./marketErrors.js";
import { ValidationError } from "./ledger.js";
import {
  assertKnownSlugs,
  type TaxonomyEntry,
} from "./catalogue.js";
import {
  decodeCursor,
  encodeCursor,
  filterHash,
  limitFrom,
  type CursorKeyType,
} from "./pagination.js";
import {
  decidePermissions,
  loadPermissionContext,
  type MarketPermissionRow,
  type PermissionDecision,
} from "./permissions.js";

type Db = Pool | PoolClient;

export const MARKET_SORTS = [
  "recent",
  "closing_soon",
  "volume_24h",
  "symbol",
] as const;
export type MarketSort = (typeof MARKET_SORTS)[number];

export const LIST_STATUSES: MarketStatus[] = [
  "open",
  "closed",
  "proposed",
  "resolved",
  "voided",
];

export type ImpliedProbabilitySource =
  | "book_midpoint"
  | "last_trade"
  | "unavailable";

export interface PricingSummary {
  lastTradeYesPriceCents: number | null;
  impliedProbabilityBps: number | null;
  impliedProbabilitySource: ImpliedProbabilitySource;
  change24hBps: number | null;
  volume24hShares: string;
  volume24hCents: string;
  bestBidCents: number | null;
  bestAskCents: number | null;
  spreadCents: number | null;
}

export interface MarketListItem {
  marketId: string;
  symbol: string;
  question: string | null;
  status: MarketStatus;
  visibility: "global" | "local";
  countryCode: string | null;
  productType: ProductType | null;
  closeTime: string | null;
  categories: TaxonomyEntry[];
  tags: TaxonomyEntry[];
  pricing: PricingSummary;
  permissions: PermissionDecision;
}

export interface MarketListResponse {
  country: string;
  region: string | null;
  sort: MarketSort;
  limit: number;
  nextCursor: string | null;
  filters: {
    status: MarketStatus[];
    category: string | null;
    search: string | null;
    tags: string[];
    tagMode: "any" | "all";
    productType: ProductType | null;
    visibility: "global" | "local" | null;
  };
  markets: MarketListItem[];
}

export interface ListMarketsOptions {
  userId: string;
  locationCountry?: string | null;
  locationRegion?: string | null;
  statuses?: MarketStatus[];
  category?: string | null;
  search?: string | null;
  tags?: string[];
  tagMode?: "any" | "all";
  productType?: ProductType | null;
  visibility?: "global" | "local" | null;
  sort?: MarketSort;
  limit?: number | string;
  cursor?: string | null;
}

export interface DetailBookLevel {
  priceCents: number;
  quantity: string;
}

export interface DetailBookSide {
  bids: DetailBookLevel[];
  asks: DetailBookLevel[];
}

export type DepthThresholds = { "1": string | null; "2": string | null; "5": string | null };

export interface DetailDepth {
  yes: { bid: DepthThresholds; ask: DepthThresholds };
  no: { bid: DepthThresholds; ask: DepthThresholds };
}

export interface MarketDetail {
  marketId: string;
  symbol: string;
  question: string | null;
  status: MarketStatus;
  resolution: Resolution | null;
  resolvedAt: string | null;
  visibility: "global" | "local";
  countryCode: string | null;
  productType: ProductType | null;
  takerFeeBps: number;
  createdAt: string;
  openedAt: string | null;
  closedAt: string | null;
  proposedAt: string | null;
  voidedAt: string | null;
  closeTime: string | null;
  maxResolutionTime: string | null;
  resolutionTimezone: string | null;
  sources: {
    primary: { name: string | null; url: string | null };
    fallback: { name: string | null; url: string | null };
  };
  rules: {
    tieBreakRule: string | null;
    postponementRule: string | null;
    cancellationRule: string | null;
    cancellationVoidPriceCents: number | null;
    lastTradeFallbackPriceCents: number | null;
    disputeWindowMinutes: number | null;
    disputeDecisionDeadlineMinutes: number | null;
  };
  categories: TaxonomyEntry[];
  tags: TaxonomyEntry[];
  pricing: PricingSummary & {
    lastTrade: {
      tradeId: string;
      at: string;
      takerOutcome: Outcome;
      yesPriceCents: number;
      noPriceCents: number;
    } | null;
    lastTradeNoPriceCents: number | null;
    lastTradeAt: string | null;
    prior24hYesPriceCents: number | null;
    bookVersion: string;
    book: { yes: DetailBookSide; no: DetailBookSide };
    depth: DetailDepth;
  };
  publicLog: {
    url: string;
    headSequence: string | null;
    headHash: string | null;
    entryCount: number;
  };
  generatedAt: string;
}

function orderBySql(sort: MarketSort, prefix: string): string {
  switch (sort) {
    case "recent":
      return `date_trunc('milliseconds', ${prefix}created_at) DESC, ${prefix}id DESC`;
    case "closing_soon":
      return `date_trunc('milliseconds', ${prefix}close_time) ASC NULLS LAST, ${prefix}id ASC`;
    case "volume_24h":
      return `${prefix}volume_cents::numeric DESC, ${prefix}id ASC`;
    case "symbol":
      return `lower(${prefix}symbol) ASC, ${prefix}id ASC`;
  }
}

function keysetSql(
  sort: MarketSort,
  add: (value: unknown) => string,
  cursorKey: readonly (string | number | null)[],
  volumePrefix = "c."
): string {
  const key = cursorKey as [string | null, string];
  const first = key[0];
  const id = add(key[1]);
  switch (sort) {
    case "recent": {
      const ts = add(first);
      return `(date_trunc('milliseconds', c.created_at), c.id) < (${ts}::timestamptz, ${id}::uuid)`;
    }
    case "closing_soon": {
      const ts = add(first === "" || first === null ? null : first);
      return `(
        (${ts}::timestamptz IS NULL AND c.close_time IS NULL AND c.id > ${id}::uuid)
        OR (${ts}::timestamptz IS NOT NULL AND (
             (c.close_time IS NOT NULL AND
               (date_trunc('milliseconds', c.close_time) > ${ts}::timestamptz
                OR (date_trunc('milliseconds', c.close_time) = ${ts}::timestamptz AND c.id > ${id}::uuid)))
             OR c.close_time IS NULL
           ))
      )`;
    }
    case "volume_24h": {
      const volume = add(first === null ? "0" : first);
      return `(${volumePrefix}volume_cents::numeric < ${volume}::numeric
               OR (${volumePrefix}volume_cents::numeric = ${volume}::numeric AND c.id > ${id}::uuid))`;
    }
    case "symbol": {
      const symbol = add(first ?? "");
      return `(lower(c.symbol), c.id) > (${symbol}::text, ${id}::uuid)`;
    }
  }
}

function cursorKeyForRow(
  sort: MarketSort,
  row: {
    id: string;
    created_at: Date;
    close_time: Date | null;
    symbol: string;
    volume_cents: string | null;
  }
): (string | null)[] {
  switch (sort) {
    case "recent":
      return [row.created_at.toISOString(), row.id];
    case "closing_soon":
      return [row.close_time === null ? null : row.close_time.toISOString(), row.id];
    case "volume_24h":
      return [row.volume_cents ?? "0", row.id];
    case "symbol":
      return [row.symbol.toLowerCase(), row.id];
  }
}

function cursorKeyTypesForSort(sort: MarketSort): readonly CursorKeyType[] {
  switch (sort) {
    case "recent":
      return ["timestamp", "uuid"];
    case "closing_soon":
      return ["nullable-timestamp", "uuid"];
    case "volume_24h":
      return ["integer-string", "uuid"];
    case "symbol":
      return ["string", "uuid"];
  }
}

function impliedProbability(
  bestBidCents: number | null,
  bestAskCents: number | null,
  lastTradeYesPriceCents: number | null
): { bps: number | null; source: ImpliedProbabilitySource } {
  if (bestBidCents !== null && bestAskCents !== null) {
    return { bps: (bestBidCents + bestAskCents) * 50, source: "book_midpoint" };
  }
  if (lastTradeYesPriceCents !== null) {
    return { bps: lastTradeYesPriceCents * 100, source: "last_trade" };
  }
  return { bps: null, source: "unavailable" };
}

function asNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return Number(value);
}

/**
 * One page query plus four permission-context queries (profile, restrictions,
 * sanctions, executed notional). Pricing is computed for the page inside the
 * page query; no per-market query is issued.
 */
export async function listMarkets(
  db: Db,
  input: ListMarketsOptions
): Promise<MarketListResponse> {
  const sort = input.sort ?? "recent";
  if (!MARKET_SORTS.includes(sort)) {
    throw new ValidationError("sort must be recent, closing_soon, volume_24h, or symbol");
  }
  const limit = limitFrom(input.limit, 25, 100);
  const tagMode = input.tagMode ?? "any";
  if (tagMode !== "any" && tagMode !== "all") {
    throw new ValidationError("tagMode must be any or all");
  }
  const statuses = [...new Set(input.statuses ?? LIST_STATUSES)].sort() as MarketStatus[];
  if (statuses.length === 0) {
    throw new ValidationError("status must contain at least one status");
  }
  const search = input.search?.trim() ?? "";
  if (search.length > 100) {
    throw new ValidationError("search may contain at most 100 characters");
  }
  if (statuses.includes("draft")) {
    throw new ValidationError("draft markets are never visible in the catalogue");
  }
  const tags = [...new Set(input.tags ?? [])].sort();
  if (tags.length > 10) {
    throw new ValidationError("tags may contain at most 10 slugs");
  }
  const category = input.category ?? null;
  const visibility = input.visibility ?? null;

  await assertKnownSlugs(db, {
    categories: category === null ? [] : [category],
    tags,
  });

  const context = await loadPermissionContext(db, {
    userId: input.userId,
    locationCountry: input.locationCountry ?? null,
    locationRegion: input.locationRegion ?? null,
  });

  const hash = filterHash({
    status: statuses,
    category,
    search,
    tags,
    tagMode,
    productType: input.productType ?? null,
    visibility,
  });
  const cursor =
    input.cursor === undefined || input.cursor === null
      ? null
      : decodeCursor(input.cursor, sort, hash, cursorKeyTypesForSort(sort));

  const params: unknown[] = [];
  const add = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };

  const where: string[] = [
    "m.status <> 'draft'",
    "(m.visibility = 'global' OR (m.visibility = 'local' AND m.country_code = $country))",
    "m.status = ANY($statuses::market_status[])",
  ];
  const countryParam = add(context.effectiveCountry);
  where[1] = where[1].replace("$country", countryParam);
  const statusesParam = add(statuses);
  where[2] = where[2].replace("$statuses", statusesParam);

  if (search !== "") {
    const searchParam = add(search);
    where.push(
      `(strpos(lower(coalesce(s.question, '')), lower(${searchParam})) > 0
         OR strpos(lower(m.symbol), lower(${searchParam})) > 0)`
    );
  }

  if (input.productType !== undefined && input.productType !== null) {
    where.push(`s.product_type = ${add(input.productType)}::product_type`);
  }
  if (visibility !== null) {
    where.push(`m.visibility = ${add(visibility)}::market_visibility`);
  }
  if (category !== null) {
    where.push(
      `EXISTS (SELECT 1 FROM market_category_assignments ca
                WHERE ca.market_id = m.id AND ca.category_slug = ${add(category)})`
    );
  }
  if (tags.length > 0) {
    const tagsParam = add(tags);
    if (tagMode === "any") {
      where.push(
        `EXISTS (SELECT 1 FROM market_tag_assignments ta
                  WHERE ta.market_id = m.id AND ta.tag_slug = ANY(${tagsParam}::text[]))`
      );
    } else {
      where.push(
        `(SELECT count(*) FROM market_tag_assignments ta
           WHERE ta.market_id = m.id AND ta.tag_slug = ANY(${tagsParam}::text[])) = ${add(tags.length)}`
      );
    }
  }

  let keyset = "";
  if (cursor !== null) {
    const candidateParams = [...params];
    const nestedAdd = (value: unknown): string => {
      candidateParams.push(value);
      return `$${candidateParams.length}`;
    };
    keyset = keysetSql(
      sort,
      nestedAdd,
      cursor.k,
      sort === "volume_24h" ? "vc." : "c."
    );
    params.length = 0;
    params.push(...candidateParams);
  }

  // Keep the limit + 1 probe row in the page so the caller can tell whether a
  // further page exists; the extra row is sliced off in JavaScript.
  const extraLimit = add(limit + 1);

  const baseCte = `
    candidates AS (
      SELECT m.id, m.symbol, m.status, m.visibility, m.country_code,
             m.created_at, s.question, s.product_type, s.close_time
        FROM markets m
        LEFT JOIN market_specs s ON s.market_id = m.id
       WHERE ${where.join(" AND ")}
    )`;

  const pricingCtes = `
    book_levels AS (
      SELECT o.market_id, o.side, o.outcome, o.price_cents,
             SUM(o.remaining_quantity)::text AS quantity
        FROM orders o
        JOIN page p ON p.id = o.market_id
       WHERE o.status IN ('open', 'partially_filled')
       GROUP BY o.market_id, o.side, o.outcome, o.price_cents
    ),
    book_effective AS (
      SELECT market_id, outcome, 'bid'::text AS side, price_cents, quantity::numeric AS quantity
        FROM book_levels WHERE side = 'buy'
      UNION ALL
      SELECT market_id, outcome, 'ask'::text, price_cents, quantity::numeric
        FROM book_levels WHERE side = 'sell'
      UNION ALL
      SELECT market_id,
             CASE WHEN outcome = 'YES' THEN 'NO' ELSE 'YES' END::outcome,
             'ask'::text, 100 - price_cents, quantity::numeric
        FROM book_levels WHERE side = 'buy'
    ),
    book_tops AS (
      SELECT market_id,
             MAX(price_cents) FILTER (WHERE outcome = 'YES' AND side = 'bid') AS best_bid,
             MIN(price_cents) FILTER (WHERE outcome = 'YES' AND side = 'ask') AS best_ask
        FROM book_effective
       GROUP BY market_id
    ),
    trade_yes AS (
      SELECT t.id, t.market_id, t.created_at,
             CASE
               WHEN bool_or(tl.outcome = 'YES') THEN
                 CASE WHEN count(*) FILTER (WHERE tl.outcome = 'YES') = 2
                      THEN max(tl.price_cents) FILTER (WHERE tl.outcome = 'YES' AND tl.role = 'taker')
                      ELSE max(tl.price_cents) FILTER (WHERE tl.outcome = 'YES')
                 END
               ELSE
                 CASE WHEN count(*) FILTER (WHERE tl.outcome = 'NO') = 2
                      THEN 100 - max(tl.price_cents) FILTER (WHERE tl.outcome = 'NO' AND tl.role = 'taker')
                      ELSE 100 - max(tl.price_cents) FILTER (WHERE tl.outcome = 'NO')
                 END
             END AS yes_price
        FROM trades t
        JOIN page p ON p.id = t.market_id
        JOIN trade_legs tl ON tl.trade_id = t.id
       GROUP BY t.id, t.market_id, t.created_at
    ),
    last_yes AS (
      SELECT DISTINCT ON (market_id) market_id, yes_price
        FROM trade_yes
       ORDER BY market_id, created_at DESC, id DESC
    ),
    prior_yes AS (
      SELECT DISTINCT ON (market_id) market_id, yes_price
        FROM trade_yes
       WHERE created_at <= now() - interval '24 hours'
       ORDER BY market_id, created_at DESC, id DESC
    ),
    taxonomy AS (
      SELECT p.id AS market_id,
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object('slug', c.slug, 'name', c.name)
                                ORDER BY c.display_order, c.slug)
                 FROM market_category_assignments a
                 JOIN market_categories c ON c.slug = a.category_slug
                WHERE a.market_id = p.id
             ), '[]'::jsonb) AS categories,
             COALESCE((
               SELECT jsonb_agg(jsonb_build_object('slug', t.slug, 'name', t.name)
                                ORDER BY t.name, t.slug)
                 FROM market_tag_assignments a
                 JOIN market_tags t ON t.slug = a.tag_slug
                WHERE a.market_id = p.id
             ), '[]'::jsonb) AS tags
        FROM page p
    )`;

  const finalSelect = `
    SELECT p.id, p.symbol, p.question, p.status, p.visibility,
           p.country_code, p.product_type, p.close_time, p.created_at,
           tx.categories, tx.tags,
           bt.best_bid, bt.best_ask,
           ly.yes_price AS last_yes,
           py.yes_price AS prior_yes,
           vp.volume_shares, vp.volume_cents
      FROM page p
      LEFT JOIN taxonomy tx ON tx.market_id = p.id
      LEFT JOIN book_tops bt ON bt.market_id = p.id
      LEFT JOIN last_yes ly ON ly.market_id = p.id
      LEFT JOIN prior_yes py ON py.market_id = p.id
      LEFT JOIN volume_page vp ON vp.market_id = p.id
     ORDER BY ${orderBySql(sort, "p.")}`;

  const sql =
    sort === "volume_24h"
      ? `WITH ${baseCte},
         volume_candidates AS (
           SELECT c.id,
                  COALESCE(v.volume_shares, '0') AS volume_shares,
                  COALESCE(v.volume_cents, '0') AS volume_cents
             FROM candidates c
             LEFT JOIN (
               SELECT t.market_id,
                      SUM(tl.quantity)::text AS volume_shares,
                      SUM(tl.price_cents::bigint * tl.quantity)::text AS volume_cents
                 FROM trades t
                 JOIN trade_legs tl ON tl.trade_id = t.id AND tl.role = 'taker'
                WHERE t.created_at >= now() - interval '24 hours'
                GROUP BY t.market_id
             ) v ON v.market_id = c.id
         ),
         ordered AS (
           SELECT c.*, vc.volume_shares, vc.volume_cents
             FROM candidates c
             JOIN volume_candidates vc ON vc.id = c.id
            ${keyset === "" ? "" : `WHERE ${keyset}`}
            ORDER BY vc.volume_cents::numeric DESC, c.id ASC
            LIMIT ${extraLimit}
         ),
         page AS (SELECT * FROM ordered),
         volume_page AS (
           SELECT id AS market_id, volume_shares, volume_cents FROM page
         ),
         ${pricingCtes}
         ${finalSelect}`
      : `WITH ${baseCte},
         ordered AS (
           SELECT c.* FROM candidates c
            ${keyset === "" ? "" : `WHERE ${keyset}`}
            ORDER BY ${orderBySql(sort, "c.")}
            LIMIT ${extraLimit}
         ),
         page AS (SELECT * FROM ordered),
         volume_page AS (
           SELECT t.market_id,
                  COALESCE(SUM(tl.quantity), 0)::text AS volume_shares,
                  COALESCE(SUM(tl.price_cents::bigint * tl.quantity), 0)::text AS volume_cents
             FROM trades t
             JOIN page p ON p.id = t.market_id
             JOIN trade_legs tl ON tl.trade_id = t.id AND tl.role = 'taker'
            WHERE t.created_at >= now() - interval '24 hours'
            GROUP BY t.market_id
         ),
         ${pricingCtes}
         ${finalSelect}`;

  const result = await db.query<{
    id: string;
    symbol: string;
    question: string | null;
    status: MarketStatus;
    visibility: "global" | "local";
    country_code: string | null;
    product_type: ProductType | null;
    close_time: Date | null;
    created_at: Date;
    categories: TaxonomyEntry[];
    tags: TaxonomyEntry[];
    best_bid: number | null;
    best_ask: number | null;
    last_yes: number | string | null;
    prior_yes: number | string | null;
    volume_shares: string;
    volume_cents: string;
  }>(sql, params);

  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const lastRow = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && lastRow
      ? encodeCursor(sort, hash, cursorKeyForRow(sort, lastRow))
      : null;

  const markets: MarketListItem[] = pageRows.map((row) => {
    const bestBid = asNumber(row.best_bid);
    const bestAsk = asNumber(row.best_ask);
    const lastYes = asNumber(row.last_yes);
    const priorYes = asNumber(row.prior_yes);
    const probability = impliedProbability(bestBid, bestAsk, lastYes);
    const marketRow: MarketPermissionRow = {
      id: row.id,
      symbol: row.symbol,
      status: row.status,
      visibility: row.visibility,
      country_code: row.country_code,
      product_type: row.product_type,
      question: row.question,
    };
    return {
      marketId: row.id,
      symbol: row.symbol,
      question: row.question,
      status: row.status,
      visibility: row.visibility,
      countryCode: row.country_code,
      productType: row.product_type,
      closeTime: row.close_time === null ? null : row.close_time.toISOString(),
      categories: row.categories ?? [],
      tags: row.tags ?? [],
      pricing: {
        lastTradeYesPriceCents: lastYes,
        impliedProbabilityBps: probability.bps,
        impliedProbabilitySource: probability.source,
        change24hBps:
          lastYes !== null && priorYes !== null ? (lastYes - priorYes) * 100 : null,
        volume24hShares: row.volume_shares ?? "0",
        volume24hCents: row.volume_cents ?? "0",
        bestBidCents: bestBid,
        bestAskCents: bestAsk,
        spreadCents:
          bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null,
      },
      permissions: decidePermissions(context, marketRow),
    };
  });

  return {
    country: context.effectiveCountry,
    region: context.effectiveRegion,
    sort,
    limit,
    nextCursor,
    filters: {
      status: statuses,
      category,
      search: search === "" ? null : search,
      tags,
      tagMode,
      productType: input.productType ?? null,
      visibility,
    },
    markets,
  };
}

interface RawBookRow {
  side: "buy" | "sell";
  outcome: Outcome;
  price_cents: number;
  quantity: string;
}

interface EffectiveLevels {
  bids: DetailBookLevel[];
  asks: DetailBookLevel[];
}

function buildEffectiveBook(rows: readonly RawBookRow[]): Record<Outcome, EffectiveLevels> {
  const levels = new Map<string, { outcome: Outcome; side: "bid" | "ask"; price: number; quantity: bigint }>();
  const addLevel = (outcome: Outcome, side: "bid" | "ask", price: number, quantity: string): void => {
    const key = `${outcome}:${side}:${price}`;
    const current = levels.get(key);
    const amount = BigInt(quantity);
    if (current) {
      current.quantity += amount;
    } else {
      levels.set(key, { outcome, side, price, quantity: amount });
    }
  };

  for (const row of rows) {
    if (row.side === "buy") {
      addLevel(row.outcome, "bid", row.price_cents, row.quantity);
      const complement: Outcome = row.outcome === "YES" ? "NO" : "YES";
      addLevel(complement, "ask", 100 - row.price_cents, row.quantity);
    } else {
      addLevel(row.outcome, "ask", row.price_cents, row.quantity);
    }
  }

  const result: Record<Outcome, EffectiveLevels> = {
    YES: { bids: [], asks: [] },
    NO: { bids: [], asks: [] },
  };
  for (const level of levels.values()) {
    result[level.outcome][level.side === "bid" ? "bids" : "asks"].push({
      priceCents: level.price,
      quantity: level.quantity.toString(),
    });
  }
  for (const outcome of ["YES", "NO"] as const) {
    result[outcome].bids.sort((a, b) => b.priceCents - a.priceCents);
    result[outcome].asks.sort((a, b) => a.priceCents - b.priceCents);
  }
  return result;
}

function depthForSide(
  levels: readonly DetailBookLevel[],
  side: "bid" | "ask"
): DepthThresholds {
  if (levels.length === 0) {
    return { "1": null, "2": null, "5": null };
  }
  const best = side === "bid" ? levels[0].priceCents : levels[0].priceCents;
  const result: DepthThresholds = { "1": "0", "2": "0", "5": "0" };
  for (const threshold of [1, 2, 5] as const) {
    let sum = 0n;
    for (const level of levels) {
      const within =
        side === "bid"
          ? level.priceCents >= best - threshold
          : level.priceCents <= best + threshold;
      if (within) sum += BigInt(level.quantity);
    }
    result[String(threshold) as "1" | "2" | "5"] = sum.toString();
  }
  return result;
}

function capSide(levels: readonly DetailBookLevel[]): DetailBookLevel[] {
  return levels.slice(0, 20);
}

function detailBook(rows: readonly RawBookRow[]): {
  book: { yes: DetailBookSide; no: DetailBookSide };
  depth: DetailDepth;
} {
  const effective = buildEffectiveBook(rows);
  return {
    book: {
      yes: {
        bids: capSide(effective.YES.bids),
        asks: capSide(effective.YES.asks),
      },
      no: {
        bids: capSide(effective.NO.bids),
        asks: capSide(effective.NO.asks),
      },
    },
    depth: {
      yes: {
        bid: depthForSide(effective.YES.bids, "bid"),
        ask: depthForSide(effective.YES.asks, "ask"),
      },
      no: {
        bid: depthForSide(effective.NO.bids, "bid"),
        ask: depthForSide(effective.NO.asks, "ask"),
      },
    },
  };
}

interface DetailMarketRow {
  id: string;
  symbol: string;
  status: MarketStatus;
  resolution: Resolution | null;
  resolved_at: Date | null;
  visibility: "global" | "local";
  country_code: string | null;
  taker_fee_bps: number;
  created_at: Date;
  opened_at: Date | null;
  closed_at: Date | null;
  proposed_at: Date | null;
  voided_at: Date | null;
  question: string | null;
  primary_source_name: string | null;
  primary_source_url: string | null;
  fallback_source_name: string | null;
  fallback_source_url: string | null;
  resolution_timezone: string | null;
  close_time: Date | null;
  tie_break_rule: string | null;
  postponement_rule: string | null;
  cancellation_rule: string | null;
  cancellation_void_price_cents: number | null;
  last_trade_fallback_price_cents: number | null;
  max_resolution_time: Date | null;
  dispute_window_minutes: number | null;
  dispute_decision_deadline_minutes: number | null;
  product_type: ProductType | null;
  proposal_status: "pending" | "disputed" | "finalized" | null;
  dispute_status: "open" | "upheld" | "rejected" | "auto_rejected" | null;
  book_version: string;
  spec_exists: boolean;
  categories: TaxonomyEntry[];
  tags: TaxonomyEntry[];
}

export interface PublicLogSummary {
  marketId: string;
  symbol: string;
  question: string | null;
  publicLog: {
    url: string;
    headSequence: string | null;
    headHash: string | null;
    entryCount: number;
  };
}

export async function getPublicLogSummary(
  db: Db,
  marketId: string
): Promise<PublicLogSummary> {
  const market = await db.query<{
    id: string;
    symbol: string;
    question: string | null;
  }>(
    `SELECT m.id, m.symbol, s.question
       FROM markets m
       LEFT JOIN market_specs s ON s.market_id = m.id
      WHERE m.id = $1`,
    [marketId]
  );
  const row = market.rows[0];
  if (!row) {
    throw new MarketNotFoundError(marketId);
  }
  const log = await db.query<{
    head_sequence: string;
    head_hash: string;
    entry_count: number;
  }>(
    `SELECT e.sequence::text AS head_sequence, e.entry_hash AS head_hash,
            (SELECT count(*)::int FROM public_log_entries
              WHERE market_id = $1) AS entry_count
       FROM public_log_entries e
      WHERE e.market_id = $1
      ORDER BY e.sequence DESC
      LIMIT 1`,
    [marketId]
  );
  const logHead = log.rows[0];
  return {
    marketId: row.id,
    symbol: row.symbol,
    question: row.question,
    publicLog: {
      url: `/v1/markets/${row.id}/log`,
      headSequence: logHead?.head_sequence ?? null,
      headHash: logHead?.head_hash ?? null,
      entryCount: logHead?.entry_count ?? 0,
    },
  };
}

export async function getMarketDetail(
  db: Db,
  marketId: string,
  options: { now?: Date } = {}
): Promise<MarketDetail> {
  const market = await db.query<DetailMarketRow>(
    `SELECT m.id, m.symbol, m.status, m.resolution, m.resolved_at,
            m.visibility, m.country_code, m.taker_fee_bps, m.created_at,
            m.opened_at, m.closed_at, m.proposed_at, m.voided_at,
            s.question, s.primary_source_name, s.primary_source_url,
            s.fallback_source_name, s.fallback_source_url,
            s.resolution_timezone, s.close_time, s.tie_break_rule,
            s.postponement_rule, s.cancellation_rule,
            s.cancellation_void_price_cents,
            s.last_trade_fallback_price_cents, s.max_resolution_time,
            s.dispute_window_minutes, s.dispute_decision_deadline_minutes,
            s.product_type,
            (s.market_id IS NOT NULL) AS spec_exists,
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object('slug', c.slug, 'name', c.name)
                               ORDER BY c.display_order, c.slug)
                FROM market_category_assignments a
                JOIN market_categories c ON c.slug = a.category_slug
               WHERE a.market_id = m.id
            ), '[]'::jsonb) AS categories,
            COALESCE((
              SELECT jsonb_agg(jsonb_build_object('slug', t.slug, 'name', t.name)
                               ORDER BY t.name, t.slug)
                FROM market_tag_assignments a
                JOIN market_tags t ON t.slug = a.tag_slug
               WHERE a.market_id = m.id
            ), '[]'::jsonb) AS tags,
            p.status AS proposal_status, d.status AS dispute_status,
            COALESCE(b.version, 0)::text AS book_version
       FROM markets m
       LEFT JOIN market_specs s ON s.market_id = m.id
       LEFT JOIN resolution_proposals p ON p.market_id = m.id
       LEFT JOIN disputes d ON d.market_id = m.id
       LEFT JOIN market_book_state b ON b.market_id = m.id
      WHERE m.id = $1`,
    [marketId]
  );
  const row = market.rows[0];
  if (!row) {
    throw new MarketNotFoundError(marketId);
  }

  const bookRows = await db.query<RawBookRow>(
    `SELECT side, outcome, price_cents,
            SUM(remaining_quantity)::text AS quantity
       FROM orders
      WHERE market_id = $1
        AND status IN ('open', 'partially_filled')
      GROUP BY side, outcome, price_cents`,
    [marketId]
  );

  const pricing = await db.query<{
    last_trade_id: string | null;
    last_trade_at: Date | null;
    last_yes: number | string | null;
    taker_outcome: Outcome | null;
    prior_yes: number | string | null;
    volume_shares: string;
    volume_cents: string;
  }>(
    `WITH trade_yes AS (
       SELECT t.id, t.market_id, t.created_at, t.taker_order_id,
              CASE
                WHEN bool_or(tl.outcome = 'YES') THEN
                  CASE WHEN count(*) FILTER (WHERE tl.outcome = 'YES') = 2
                       THEN max(tl.price_cents) FILTER (WHERE tl.outcome = 'YES' AND tl.role = 'taker')
                       ELSE max(tl.price_cents) FILTER (WHERE tl.outcome = 'YES')
                  END
                ELSE
                  CASE WHEN count(*) FILTER (WHERE tl.outcome = 'NO') = 2
                       THEN 100 - max(tl.price_cents) FILTER (WHERE tl.outcome = 'NO' AND tl.role = 'taker')
                       ELSE 100 - max(tl.price_cents) FILTER (WHERE tl.outcome = 'NO')
                  END
              END AS yes_price
         FROM trades t
         JOIN trade_legs tl ON tl.trade_id = t.id
        WHERE t.market_id = $1
        GROUP BY t.id, t.market_id, t.created_at, t.taker_order_id
     ),
     last_yes AS (
       SELECT DISTINCT ON (market_id) *
         FROM trade_yes
        ORDER BY market_id, created_at DESC, id DESC
     ),
     prior_yes AS (
       SELECT DISTINCT ON (market_id) market_id, yes_price
         FROM trade_yes
        WHERE created_at <= now() - interval '24 hours'
        ORDER BY market_id, created_at DESC, id DESC
     ),
     volume AS (
       SELECT COALESCE(SUM(tl.quantity), 0)::text AS volume_shares,
              COALESCE(SUM(tl.price_cents::bigint * tl.quantity), 0)::text AS volume_cents
         FROM trades t
         JOIN trade_legs tl ON tl.trade_id = t.id AND tl.role = 'taker'
        WHERE t.market_id = $1
          AND t.created_at >= now() - interval '24 hours'
     )
     SELECT ly.id AS last_trade_id, ly.created_at AS last_trade_at,
            ly.yes_price AS last_yes, o.outcome AS taker_outcome,
            py.yes_price AS prior_yes,
            v.volume_shares, v.volume_cents
       FROM volume v
       LEFT JOIN last_yes ly ON true
       LEFT JOIN orders o ON o.id = ly.taker_order_id
       LEFT JOIN prior_yes py ON true`,
    [marketId]
  );
  const priceRow = pricing.rows[0];

  const log = await db.query<{
    head_sequence: string;
    head_hash: string;
    entry_count: number;
  }>(
    `SELECT e.sequence::text AS head_sequence, e.entry_hash AS head_hash,
            (SELECT count(*)::int FROM public_log_entries
              WHERE market_id = $1) AS entry_count
       FROM public_log_entries e
      WHERE e.market_id = $1
      ORDER BY e.sequence DESC
      LIMIT 1`,
    [marketId]
  );
  const logHead = log.rows[0];

  const { book, depth } = detailBook(bookRows.rows);
  const bestBid = book.yes.bids[0]?.priceCents ?? null;
  const bestAsk = book.yes.asks[0]?.priceCents ?? null;
  const lastYes = asNumber(priceRow?.last_yes ?? null);
  const priorYes = asNumber(priceRow?.prior_yes ?? null);
  const probability = impliedProbability(bestBid, bestAsk, lastYes);
  const now = options.now ?? new Date();

  return {
    marketId: row.id,
    symbol: row.symbol,
    question: row.question,
    status: row.status,
    resolution: row.resolution,
    resolvedAt: row.resolved_at === null ? null : row.resolved_at.toISOString(),
    visibility: row.visibility,
    countryCode: row.country_code,
    productType: row.product_type,
    takerFeeBps: row.taker_fee_bps,
    createdAt: row.created_at.toISOString(),
    openedAt: row.opened_at === null ? null : row.opened_at.toISOString(),
    closedAt: row.closed_at === null ? null : row.closed_at.toISOString(),
    proposedAt: row.proposed_at === null ? null : row.proposed_at.toISOString(),
    voidedAt: row.voided_at === null ? null : row.voided_at.toISOString(),
    closeTime: row.close_time === null ? null : row.close_time.toISOString(),
    maxResolutionTime:
      row.max_resolution_time === null ? null : row.max_resolution_time.toISOString(),
    resolutionTimezone: row.resolution_timezone,
    sources: {
      primary: { name: row.primary_source_name, url: row.primary_source_url },
      fallback: { name: row.fallback_source_name, url: row.fallback_source_url },
    },
    rules: {
      tieBreakRule: row.tie_break_rule,
      postponementRule: row.postponement_rule,
      cancellationRule: row.cancellation_rule,
      cancellationVoidPriceCents: row.cancellation_void_price_cents,
      lastTradeFallbackPriceCents: row.last_trade_fallback_price_cents,
      disputeWindowMinutes: row.dispute_window_minutes,
      disputeDecisionDeadlineMinutes: row.dispute_decision_deadline_minutes,
    },
    categories: row.categories ?? [],
    tags: row.tags ?? [],
    pricing: {
      lastTradeYesPriceCents: lastYes,
      impliedProbabilityBps: probability.bps,
      impliedProbabilitySource: probability.source,
      change24hBps:
        lastYes !== null && priorYes !== null ? (lastYes - priorYes) * 100 : null,
      volume24hShares: priceRow?.volume_shares ?? "0",
      volume24hCents: priceRow?.volume_cents ?? "0",
      bestBidCents: bestBid,
      bestAskCents: bestAsk,
      spreadCents:
        bestBid !== null && bestAsk !== null ? bestAsk - bestBid : null,
      lastTrade:
        priceRow?.last_trade_id && priceRow.last_trade_at && priceRow.taker_outcome
          ? {
              tradeId: priceRow.last_trade_id,
              at: priceRow.last_trade_at.toISOString(),
              takerOutcome: priceRow.taker_outcome,
              yesPriceCents: Number(priceRow.last_yes),
              noPriceCents: 100 - Number(priceRow.last_yes),
            }
          : null,
      lastTradeNoPriceCents: lastYes === null ? null : 100 - lastYes,
      lastTradeAt:
        priceRow?.last_trade_at === null || priceRow?.last_trade_at === undefined
          ? null
          : priceRow.last_trade_at.toISOString(),
      prior24hYesPriceCents: priorYes,
      bookVersion: row.book_version,
      book: {
        yes: book.yes,
        no: book.no,
      },
      depth,
    },
    publicLog: {
      url: `/v1/markets/${row.id}/log`,
      headSequence: logHead?.head_sequence ?? null,
      headHash: logHead?.head_hash ?? null,
      entryCount: logHead?.entry_count ?? 0,
    },
    generatedAt: now.toISOString(),
  };
}
