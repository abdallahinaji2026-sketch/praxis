import type { Pool, PoolClient } from "pg";
import type {
  MarketStatus,
  ProductType,
  Resolution,
} from "./market.js";
import { AdminRoleRequiredError } from "./marketErrors.js";
import { ValidationError, isUuid } from "./ledger.js";
import {
  decodeCursor,
  encodeCursor,
  filterHash,
  limitFrom,
  type CursorKeyType,
} from "./pagination.js";
import {
  getAdminRoles,
  type AdminRole,
} from "./m3Context.js";

type Db = Pool | PoolClient;

export const ADMIN_MARKET_SORTS = ["recent", "closing_soon", "symbol"] as const;
export type AdminMarketSort = (typeof ADMIN_MARKET_SORTS)[number];

export const ADMIN_MARKET_STATUSES = [
  "draft",
  "open",
  "closed",
  "proposed",
  "resolved",
  "voided",
] as const;

export const ADMIN_ROLE_MATRIX = {
  markets: ["market_creator", "resolver", "dispute_reviewer", "compliance", "system"],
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
} as const satisfies Record<string, readonly AdminRole[]>;

/**
 * Per-route allow-list check. Role checks happen after authentication and
 * rate limiting, before the read query. The system actor is allowed
 * everywhere; an actor with any matching role is allowed.
 */
export async function requireAdminRole(
  db: Db,
  userId: string,
  allowed: readonly AdminRole[]
): Promise<AdminRole[]> {
  if (!isUuid(userId)) {
    throw new ValidationError("userId must be a UUID");
  }
  const roles = await getAdminRoles(db, userId);
  if (roles.includes("system") || roles.some((role) => allowed.includes(role))) {
    return roles;
  }
  throw new AdminRoleRequiredError();
}

export interface AdminPage<T> {
  limit: number;
  nextCursor: string | null;
  items: T[];
}

export interface KycQueueItem {
  userId: string;
  residencyCountry: string;
  residencyRegion: string | null;
}

export async function requireComplianceQueueRole(
  db: Db,
  userId: string
): Promise<void> {
  if (!isUuid(userId)) {
    throw new ValidationError("userId must be a UUID");
  }
  const roles = await getAdminRoles(db, userId);
  if (!roles.includes("compliance")) {
    throw new AdminRoleRequiredError();
  }
}

export async function getKycQueue(
  db: Db,
  options: { limit?: number | string; cursor?: string | null } = {}
): Promise<AdminPage<KycQueueItem>> {
  const limit = limitFrom(options.limit, 50, 100);
  const sort = "admin:kyc-queue";
  const hash = filterHash({});
  const cursor =
    options.cursor === undefined || options.cursor === null
      ? null
      : decodeCursor(options.cursor, sort, hash, ["uuid"]);
  const params: unknown[] = [];
  let keyset = "";
  if (cursor !== null) {
    params.push(cursor.k[0]);
    keyset = `AND user_id > $${params.length}::uuid`;
  }
  params.push(limit + 1);
  const result = await db.query<{
    user_id: string;
    residency_country: string;
    residency_region: string | null;
  }>(
    `SELECT user_id, residency_country, residency_region
       FROM user_profiles
      WHERE kyc_status = 'pending'
        ${keyset}
      ORDER BY user_id ASC
      LIMIT $${params.length}`,
    params
  );
  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    limit,
    nextCursor:
      hasMore && last
        ? encodeCursor(sort, hash, [last.user_id])
        : null,
    items: pageRows.map((row) => ({
      userId: row.user_id,
      residencyCountry: row.residency_country,
      residencyRegion: row.residency_region,
    })),
  };
}

export interface FinalizationQueueItem {
  marketId: string;
  symbol: string;
  proposalOutcome: Resolution;
  disputeStatus: string | null;
  disputeDecisionOutcome: Resolution | null;
  disputeWindowEndsAt: string;
}

export async function getFinalizationQueue(
  db: Db,
  options: { limit?: number | string; cursor?: string | null } = {}
): Promise<AdminPage<FinalizationQueueItem>> {
  const limit = limitFrom(options.limit, 50, 100);
  const sort = "admin:finalization-queue";
  const hash = filterHash({});
  const cursor =
    options.cursor === undefined || options.cursor === null
      ? null
      : decodeCursor(options.cursor, sort, hash, ["uuid"]);
  const params: unknown[] = [];
  let keyset = "";
  if (cursor !== null) {
    params.push(cursor.k[0]);
    keyset = `AND m.id > $${params.length}::uuid`;
  }
  params.push(limit + 1);
  const result = await db.query<{
    market_id: string;
    symbol: string;
    proposal_outcome: Resolution;
    dispute_status: string | null;
    dispute_decision_outcome: Resolution | null;
    dispute_window_ends_at: Date;
  }>(
    `SELECT m.id AS market_id, m.symbol,
            rp.outcome AS proposal_outcome,
            d.status AS dispute_status,
            d.decision_outcome AS dispute_decision_outcome,
            rp.dispute_window_ends_at
       FROM markets m
       JOIN resolution_proposals rp ON rp.market_id = m.id
       LEFT JOIN disputes d ON d.market_id = m.id
      WHERE m.status = 'proposed'
        AND rp.status IN ('pending', 'disputed')
        AND (
          (d.id IS NULL AND clock_timestamp() >= rp.dispute_window_ends_at)
          OR d.status = 'rejected'
          OR (
            d.status = 'upheld'
            AND d.decision_outcome IS NOT NULL
          )
        )
        ${keyset}
      ORDER BY m.id ASC
      LIMIT $${params.length}`,
    params
  );
  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    limit,
    nextCursor:
      hasMore && last ? encodeCursor(sort, hash, [last.market_id]) : null,
    items: pageRows.map((row) => ({
      marketId: row.market_id,
      symbol: row.symbol,
      proposalOutcome: row.proposal_outcome,
      disputeStatus: row.dispute_status,
      disputeDecisionOutcome: row.dispute_decision_outcome,
      disputeWindowEndsAt: row.dispute_window_ends_at.toISOString(),
    })),
  };
}

export interface AdminMarketItem {
  marketId: string;
  symbol: string;
  question: string | null;
  status: MarketStatus;
  productType: ProductType | null;
  visibility: "global" | "local";
  countryCode: string | null;
  closeTime: string | null;
  openedAt: string | null;
  closedAt: string | null;
  proposedAt: string | null;
  categories: string[];
  tags: string[];
}

export interface AdminMarketsOptions {
  statuses?: MarketStatus[];
  sort?: AdminMarketSort;
  limit?: number | string;
  cursor?: string | null;
}

function adminMarketOrder(sort: AdminMarketSort, prefix: string): string {
  switch (sort) {
    case "recent":
      return `date_trunc('milliseconds', ${prefix}created_at) DESC, ${prefix}id DESC`;
    case "closing_soon":
      return `date_trunc('milliseconds', ${prefix}close_time) ASC NULLS LAST, ${prefix}id ASC`;
    case "symbol":
      return `lower(${prefix}symbol) ASC, ${prefix}id ASC`;
  }
}

function adminMarketKeyset(
  sort: AdminMarketSort,
  add: (value: unknown) => string,
  key: readonly (string | number | null)[]
): string {
  const [first, idValue] = key as [string | null, string];
  const id = add(idValue);
  switch (sort) {
    case "recent": {
      const ts = add(first);
      return `(date_trunc('milliseconds', m.created_at), m.id) < (${ts}::timestamptz, ${id}::uuid)`;
    }
    case "closing_soon": {
      const ts = add(first === "" || first === null ? null : first);
      return `(
        (${ts}::timestamptz IS NULL AND s.close_time IS NULL AND m.id > ${id}::uuid)
        OR (${ts}::timestamptz IS NOT NULL AND (
             (s.close_time IS NOT NULL AND
               (date_trunc('milliseconds', s.close_time) > ${ts}::timestamptz
                OR (date_trunc('milliseconds', s.close_time) = ${ts}::timestamptz AND m.id > ${id}::uuid)))
             OR s.close_time IS NULL
           ))
      )`;
    }
    case "symbol": {
      const symbol = add(first ?? "");
      return `(lower(m.symbol), m.id) > (${symbol}::text, ${id}::uuid)`;
    }
  }
}

function adminMarketCursorKey(
  sort: AdminMarketSort,
  row: { id: string; created_at: Date; close_time: Date | null; symbol: string }
): (string | null)[] {
  switch (sort) {
    case "recent":
      return [row.created_at.toISOString(), row.id];
    case "closing_soon":
      return [row.close_time === null ? null : row.close_time.toISOString(), row.id];
    case "symbol":
      return [row.symbol.toLowerCase(), row.id];
  }
}

function adminMarketCursorTypes(
  sort: AdminMarketSort
): readonly CursorKeyType[] {
  switch (sort) {
    case "recent":
      return ["timestamp", "uuid"];
    case "closing_soon":
      return ["nullable-timestamp", "uuid"];
    case "symbol":
      return ["string", "uuid"];
  }
}

interface AdminMarketRow {
  id: string;
  symbol: string;
  question: string | null;
  status: MarketStatus;
  product_type: ProductType | null;
  visibility: "global" | "local";
  country_code: string | null;
  close_time: Date | null;
  opened_at: Date | null;
  closed_at: Date | null;
  proposed_at: Date | null;
  created_at: Date;
  resolution: Resolution | null;
  proposal_status: "pending" | "disputed" | "finalized" | null;
  dispute_status: "open" | "upheld" | "rejected" | "auto_rejected" | null;
  category_slugs: string[];
  tag_slugs: string[];
  spec_exists: boolean;
  primary_source_name: string | null;
  primary_source_url: string | null;
  fallback_source_name: string | null;
  fallback_source_url: string | null;
  resolution_timezone: string | null;
  tie_break_rule: string | null;
  postponement_rule: string | null;
  max_resolution_time: Date | null;
}

export async function getAdminMarkets(
  db: Db,
  options: AdminMarketsOptions = {}
): Promise<AdminPage<AdminMarketItem>> {
  const sort = options.sort ?? "recent";
  if (!ADMIN_MARKET_SORTS.includes(sort)) {
    throw new ValidationError("sort must be recent, closing_soon, or symbol");
  }
  const limit = limitFrom(options.limit, 50, 100);
  const requestedStatuses = options.statuses ?? [];
  for (const status of requestedStatuses) {
    if (!ADMIN_MARKET_STATUSES.includes(status)) {
      throw new ValidationError(
        "status must be draft, open, closed, proposed, resolved, or voided"
      );
    }
  }
  const statuses = [...new Set(requestedStatuses)].sort() as MarketStatus[];
  const hash = filterHash({ statuses, sort });
  const cursor =
    options.cursor === undefined || options.cursor === null
      ? null
      : decodeCursor(
          options.cursor,
          `admin:markets:${sort}`,
          hash,
          adminMarketCursorTypes(sort)
        );

  const params: unknown[] = [];
  const add = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  const where: string[] = [];
  if (statuses.length > 0) {
    where.push(`m.status = ANY(${add(statuses)}::market_status[])`);
  }
  if (cursor !== null) {
    where.push(adminMarketKeyset(sort, add, cursor.k));
  }
  const limitParam = add(limit + 1);
  const now = new Date();

  const result = await db.query<AdminMarketRow>(
    `WITH candidates AS (
       SELECT m.id, m.symbol, m.status, m.visibility, m.country_code,
              m.created_at, m.opened_at, m.closed_at, m.proposed_at,
              m.resolution, s.question, s.product_type, s.close_time,
              s.max_resolution_time, s.primary_source_name,
              s.primary_source_url, s.fallback_source_name,
              s.fallback_source_url, s.resolution_timezone, s.tie_break_rule,
              s.postponement_rule, (s.market_id IS NOT NULL) AS spec_exists,
              p.status AS proposal_status, d.status AS dispute_status,
              COALESCE((
                SELECT jsonb_agg(a.category_slug ORDER BY a.category_slug)
                  FROM market_category_assignments a
                 WHERE a.market_id = m.id
              ), '[]'::jsonb) AS category_slugs,
              COALESCE((
                SELECT jsonb_agg(a.tag_slug ORDER BY a.tag_slug)
                  FROM market_tag_assignments a
                 WHERE a.market_id = m.id
              ), '[]'::jsonb) AS tag_slugs
         FROM markets m
         LEFT JOIN market_specs s ON s.market_id = m.id
         LEFT JOIN resolution_proposals p ON p.market_id = m.id
         LEFT JOIN disputes d ON d.market_id = m.id
        ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}
     )
     SELECT * FROM candidates c
      ORDER BY ${adminMarketOrder(sort, "c.")}
      LIMIT ${limitParam}`,
    params
  );

  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  const nextCursor =
    hasMore && last
      ? encodeCursor(
          `admin:markets:${sort}`,
          hash,
          adminMarketCursorKey(sort, last)
        )
      : null;

  return {
    limit,
    nextCursor,
    items: pageRows.map((row) => ({
      marketId: row.id,
      symbol: row.symbol,
      question: row.question,
      status: row.status,
      productType: row.product_type,
      visibility: row.visibility,
      countryCode: row.country_code,
      closeTime: row.close_time === null ? null : row.close_time.toISOString(),
      openedAt: row.opened_at === null ? null : row.opened_at.toISOString(),
      closedAt: row.closed_at === null ? null : row.closed_at.toISOString(),
      proposedAt: row.proposed_at === null ? null : row.proposed_at.toISOString(),
      categories: row.category_slugs ?? [],
      tags: row.tag_slugs ?? [],
    })),
  };
}

export interface AdminAuditEntry {
  id: string;
  actorId: string;
  actorRole: AdminRole;
  action: string;
  targetTable: string | null;
  targetId: string | null;
  beforeState: Record<string, unknown> | null;
  afterState: Record<string, unknown> | null;
  createdAt: string;
}

export interface AdminAuditPage {
  marketId: string;
  limit: number;
  nextCursor: string | null;
  entries: AdminAuditEntry[];
}

export async function getMarketAudit(
  db: Db,
  marketId: string,
  options: { limit?: number | string; cursor?: string | null } = {}
): Promise<AdminAuditPage> {
  if (!isUuid(marketId)) {
    throw new ValidationError("marketId must be a UUID");
  }
  const limit = limitFrom(options.limit, 50, 100);
  const sort = `admin:audit:${marketId}`;
  const hash = filterHash({ marketId });
  const cursor =
    options.cursor === undefined || options.cursor === null
      ? null
      : decodeCursor(options.cursor, sort, hash, [
          "timestamp",
          "integer-string",
        ]);

  const params: unknown[] = [marketId];
  let keyset = "";
  if (cursor !== null) {
    const [createdAt, id] = cursor.k as [string, string];
    params.push(createdAt, id);
    keyset = `AND (date_trunc('milliseconds', created_at), id) < ($2::timestamptz, $3::bigint)`;
  }
  params.push(limit + 1);

  const result = await db.query<{
    id: string;
    actor_id: string;
    actor_role: AdminRole;
    action: string;
    target_table: string | null;
    target_id: string | null;
    before_state: Record<string, unknown> | null;
    after_state: Record<string, unknown> | null;
    created_at: Date;
  }>(
    `SELECT id::text AS id, actor_id, actor_role, action, target_table,
            target_id, before_state, after_state, created_at
       FROM admin_audit_log
      WHERE market_id = $1 ${keyset}
      ORDER BY date_trunc('milliseconds', created_at) DESC, id DESC
      LIMIT $${params.length}`,
    params
  );

  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    marketId,
    limit,
    nextCursor:
      hasMore && last
        ? encodeCursor(sort, hash, [last.created_at.toISOString(), last.id])
        : null,
    entries: pageRows.map((row) => ({
      id: row.id,
      actorId: row.actor_id,
      actorRole: row.actor_role,
      action: row.action,
      targetTable: row.target_table,
      targetId: row.target_id,
      beforeState: row.before_state,
      afterState: row.after_state,
      createdAt: row.created_at.toISOString(),
    })),
  };
}

export interface ResolutionQueueItem {
  marketId: string;
  symbol: string;
  status: MarketStatus;
  closeTime: string | null;
  maxResolutionTime: string | null;
  proposalOutcome: Resolution | null;
  proposalStatus: string | null;
  disputeStatus: string | null;
  decisionDeadlineAt: string | null;
  deadlineAt: string | null;
}

export async function getResolutionQueue(
  db: Db,
  options: { limit?: number | string; cursor?: string | null } = {}
): Promise<AdminPage<ResolutionQueueItem>> {
  const limit = limitFrom(options.limit, 50, 100);
  const sort = "admin:resolution-queue";
  const hash = filterHash({});
  const cursor =
    options.cursor === undefined || options.cursor === null
      ? null
      : decodeCursor(options.cursor, sort, hash, [
          "nullable-timestamp",
          "uuid",
        ]);

  const params: unknown[] = [];
  const add = (value: unknown): string => {
    params.push(value);
    return `$${params.length}`;
  };
  let keyset = "";
  if (cursor !== null) {
    const [deadline, id] = cursor.k as [string | null, string];
    const ts = deadline === "" || deadline === null ? null : deadline;
    const deadlineParam = add(ts);
    const idParam = add(id);
    keyset = `WHERE (
      (${deadlineParam}::timestamptz IS NULL AND c.deadline_at IS NULL AND c.id > ${idParam}::uuid)
      OR (${deadlineParam}::timestamptz IS NOT NULL AND (
           (c.deadline_at IS NOT NULL AND
             (date_trunc('milliseconds', c.deadline_at) > ${deadlineParam}::timestamptz
              OR (date_trunc('milliseconds', c.deadline_at) = ${deadlineParam}::timestamptz AND c.id > ${idParam}::uuid)))
           OR c.deadline_at IS NULL
         ))
    )`;
  }
  const limitParam = add(limit + 1);
  const now = new Date();

  const result = await db.query<{
    id: string;
    symbol: string;
    status: MarketStatus;
    close_time: Date | null;
    max_resolution_time: Date | null;
    proposal_outcome: Resolution | null;
    proposal_status: string | null;
    dispute_status: string | null;
    decision_deadline_at: Date | null;
    deadline_at: Date | null;
    resolution: Resolution | null;
    product_type: ProductType | null;
    spec_exists: boolean;
    primary_source_name: string | null;
    primary_source_url: string | null;
    fallback_source_name: string | null;
    fallback_source_url: string | null;
    resolution_timezone: string | null;
    tie_break_rule: string | null;
    postponement_rule: string | null;
  }>(
    `WITH queue AS (
       SELECT m.id, m.symbol, m.status, m.resolution, s.close_time,
              s.max_resolution_time, s.product_type,
              (s.market_id IS NOT NULL) AS spec_exists,
              s.primary_source_name, s.primary_source_url,
              s.fallback_source_name, s.fallback_source_url,
              s.resolution_timezone, s.tie_break_rule, s.postponement_rule,
              rp.outcome AS proposal_outcome, rp.status AS proposal_status,
              d.status AS dispute_status, d.decision_deadline_at,
              CASE
                WHEN m.status = 'closed' AND rp.id IS NULL THEN s.max_resolution_time
                WHEN d.status = 'open' THEN d.decision_deadline_at
                ELSE rp.dispute_window_ends_at
              END AS deadline_at
         FROM markets m
         JOIN market_specs s ON s.market_id = m.id
         LEFT JOIN resolution_proposals rp ON rp.market_id = m.id
         LEFT JOIN disputes d ON d.market_id = m.id
        WHERE (m.status = 'closed' AND rp.id IS NULL)
           OR (m.status = 'proposed' AND d.status = 'open')
           OR (m.status = 'proposed' AND rp.status = 'pending'
               AND d.id IS NULL AND now() < rp.dispute_window_ends_at)
     )
     SELECT * FROM queue c
      ${keyset}
      ORDER BY date_trunc('milliseconds', c.deadline_at) ASC NULLS LAST, c.id ASC
      LIMIT ${limitParam}`,
    params
  );

  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    limit,
    nextCursor:
      hasMore && last
        ? encodeCursor(sort, hash, [
            last.deadline_at === null ? null : last.deadline_at.toISOString(),
            last.id,
          ])
        : null,
    items: pageRows.map((row) => ({
      marketId: row.id,
      symbol: row.symbol,
      status: row.status,
      closeTime: row.close_time === null ? null : row.close_time.toISOString(),
      maxResolutionTime:
        row.max_resolution_time === null
          ? null
          : row.max_resolution_time.toISOString(),
      proposalOutcome: row.proposal_outcome,
      proposalStatus: row.proposal_status,
      disputeStatus: row.dispute_status,
      decisionDeadlineAt:
        row.decision_deadline_at === null
          ? null
          : row.decision_deadline_at.toISOString(),
      deadlineAt:
        row.deadline_at === null ? null : row.deadline_at.toISOString(),
    })),
  };
}

export interface AdminDisputeItem {
  disputeId: string;
  marketId: string;
  symbol: string;
  proposalOutcome: Resolution;
  reason: string;
  openedAt: string;
  decisionDeadlineAt: string;
  evidenceUrl: string;
  status: string;
}

export async function getAdminDisputes(
  db: Db,
  options: { limit?: number | string; cursor?: string | null } = {}
): Promise<AdminPage<AdminDisputeItem>> {
  const limit = limitFrom(options.limit, 50, 100);
  const sort = "admin:disputes";
  const hash = filterHash({});
  const cursor =
    options.cursor === undefined || options.cursor === null
      ? null
      : decodeCursor(options.cursor, sort, hash, ["timestamp", "uuid"]);

  const params: unknown[] = [];
  let keyset = "";
  if (cursor !== null) {
    const [deadline, id] = cursor.k as [string, string];
    params.push(deadline, id);
    keyset = `AND (date_trunc('milliseconds', d.decision_deadline_at), d.id) > ($1::timestamptz, $2::uuid)`;
  }
  params.push(limit + 1);

  const result = await db.query<{
    id: string;
    market_id: string;
    symbol: string;
    proposal_outcome: Resolution;
    reason: string;
    opened_at: Date;
    decision_deadline_at: Date;
    evidence_url: string;
    status: string;
  }>(
    `SELECT d.id, d.market_id, m.symbol, rp.outcome AS proposal_outcome,
            d.reason, d.opened_at, d.decision_deadline_at,
            rp.evidence_url, d.status
       FROM disputes d
       JOIN markets m ON m.id = d.market_id
       JOIN resolution_proposals rp ON rp.id = d.proposal_id
      WHERE d.status = 'open' ${keyset}
      ORDER BY date_trunc('milliseconds', d.decision_deadline_at) ASC, d.id ASC
      LIMIT $${params.length}`,
    params
  );

  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    limit,
    nextCursor:
      hasMore && last
        ? encodeCursor(sort, hash, [
            last.decision_deadline_at.toISOString(),
            last.id,
          ])
        : null,
    items: pageRows.map((row) => ({
      disputeId: row.id,
      marketId: row.market_id,
      symbol: row.symbol,
      proposalOutcome: row.proposal_outcome,
      reason: row.reason,
      openedAt: row.opened_at.toISOString(),
      decisionDeadlineAt: row.decision_deadline_at.toISOString(),
      evidenceUrl: row.evidence_url,
      status: row.status,
    })),
  };
}

export interface AdminRestrictionItem {
  restrictionId: string;
  restrictionType: string;
  marketId: string | null;
  productType: ProductType | null;
  reason: string;
  startsAt: string;
  endsAt: string | null;
  createdBy: string | null;
  createdAt: string;
}

export async function getUserRestrictions(
  db: Db,
  userId: string,
  options: { limit?: number | string; cursor?: string | null } = {}
): Promise<AdminPage<AdminRestrictionItem>> {
  if (!isUuid(userId)) {
    throw new ValidationError("userId must be a UUID");
  }
  const limit = limitFrom(options.limit, 50, 100);
  const sort = `admin:restrictions:${userId}`;
  const hash = filterHash({ userId });
  const cursor =
    options.cursor === undefined || options.cursor === null
      ? null
      : decodeCursor(options.cursor, sort, hash, ["timestamp", "uuid"]);

  const params: unknown[] = [userId];
  let keyset = "";
  if (cursor !== null) {
    const [startedAt, id] = cursor.k as [string, string];
    params.push(startedAt, id);
    keyset = `AND (date_trunc('milliseconds', starts_at), id) < ($2::timestamptz, $3::uuid)`;
  }
  params.push(limit + 1);

  const result = await db.query<{
    id: string;
    restriction_type: string;
    market_id: string | null;
    product_type: ProductType | null;
    reason: string;
    starts_at: Date;
    ends_at: Date | null;
    created_by: string | null;
    created_at: Date;
  }>(
    `SELECT id, restriction_type, market_id, product_type, reason,
            starts_at, ends_at, created_by, created_at
       FROM account_restrictions
      WHERE user_id = $1 ${keyset}
      ORDER BY date_trunc('milliseconds', starts_at) DESC, id DESC
      LIMIT $${params.length}`,
    params
  );

  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    limit,
    nextCursor:
      hasMore && last
        ? encodeCursor(sort, hash, [last.starts_at.toISOString(), last.id])
        : null,
    items: pageRows.map((row) => ({
      restrictionId: row.id,
      restrictionType: row.restriction_type,
      marketId: row.market_id,
      productType: row.product_type,
      reason: row.reason,
      startsAt: row.starts_at.toISOString(),
      endsAt: row.ends_at === null ? null : row.ends_at.toISOString(),
      createdBy: row.created_by,
      createdAt: row.created_at.toISOString(),
    })),
  };
}

export interface AdminSanctionItem {
  countryCode: string;
  reason: string;
  createdAt: string;
}

export async function getSanctions(
  db: Db,
  options: { limit?: number | string; cursor?: string | null } = {}
): Promise<AdminPage<AdminSanctionItem>> {
  const limit = limitFrom(options.limit, 50, 100);
  const sort = "admin:sanctions";
  const hash = filterHash({});
  const cursor =
    options.cursor === undefined || options.cursor === null
      ? null
      : decodeCursor(options.cursor, sort, hash, ["string"]);

  const params: unknown[] = [];
  let keyset = "";
  if (cursor !== null) {
    params.push(cursor.k[0]);
    keyset = `AND country_code > $1::text`;
  }
  params.push(limit + 1);

  const result = await db.query<{
    country_code: string;
    reason: string;
    created_at: Date;
  }>(
    `SELECT country_code, reason, created_at
       FROM sanctioned_countries
      WHERE true ${keyset}
      ORDER BY country_code ASC
      LIMIT $${params.length}`,
    params
  );

  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    limit,
    nextCursor:
      hasMore && last
        ? encodeCursor(sort, hash, [last.country_code])
        : null,
    items: pageRows.map((row) => ({
      countryCode: row.country_code,
      reason: row.reason,
      createdAt: row.created_at.toISOString(),
    })),
  };
}
