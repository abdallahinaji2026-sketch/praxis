import type { Pool, PoolClient } from "pg";
import { ValidationError, isUuid } from "./ledger.js";
import {
  AdminRoleRequiredError,
  DisputeError,
  LifecycleTransitionError,
  MarketInvariantError,
  MarketNotFoundError,
  MarketSpecError,
} from "./marketErrors.js";
import {
  closeMarketWithin,
  createMarket,
  insertMarketSpec,
  lockMarketForUpdate,
  settleMarketWithin,
  type CreateMarketInput,
  type MarketSpecInput,
  type MarketStatus,
  type ProductType,
  type Resolution,
  type ResolveMarketResult,
  type SettlementView,
} from "./market.js";
import {
  DISPUTE_REVIEWER_BOT_ID,
  MARKET_CREATOR_BOT_ID,
  RESOLVER_BOT_ID,
  SYSTEM_USER_ID,
  adminActor,
  appendPublicLog,
  getAdminRole,
  participantActor,
  setAdminContext,
  systemActor,
  type AdminRole,
  type PublicLogEntry,
} from "./m3Context.js";
import { runIdempotentOperation, translateM2DatabaseError, type OperationContext } from "./operations.js";
import {
  MAX_CATEGORIES_PER_MARKET,
  MAX_TAGS_PER_MARKET,
  parseSlugList,
  replaceMarketAssignments,
} from "./catalogue.js";
import { limitFrom } from "./pagination.js";

type Db = Pool | PoolClient;

const STALE_AFTER_MS = 5 * 60 * 1000;

function assertUuid(value: unknown, field: string): string {
  if (!isUuid(value)) {
    throw new ValidationError(`${field} must be a UUID`);
  }
  return value.toLowerCase();
}

function assertNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`${field} must be a non-empty string`);
  }
  return value;
}

function assertUrl(value: unknown, field: string): string {
  if (typeof value !== "string" || !/^https?:\/\//.test(value)) {
    throw new ValidationError(`${field} must be an http(s) URL`);
  }
  return value;
}

function assertResolution(value: unknown): Resolution {
  if (value !== "YES" && value !== "NO" && value !== "VOID") {
    throw new ValidationError("resolution must be YES, NO, or VOID");
  }
  return value;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

async function requireRole(
  client: PoolClient,
  actorId: string,
  role: AdminRole
): Promise<AdminRole> {
  if (actorId === SYSTEM_USER_ID) {
    return "system";
  }
  const result = await client.query(
    `SELECT 1 FROM admin_roles WHERE user_id = $1 AND role = $2`,
    [actorId, role]
  );
  if (result.rowCount === 0) {
    throw new AdminRoleRequiredError(`Actor ${actorId} does not hold the ${role} role`);
  }
  return role;
}

async function requireAnyRole(
  client: PoolClient,
  actorId: string
): Promise<AdminRole> {
  const role = await getAdminRole(client, actorId);
  if (!role) {
    throw new AdminRoleRequiredError();
  }
  return role;
}

async function dbNow(db: Db): Promise<Date> {
  const result = await db.query<{ now: Date }>("SELECT clock_timestamp() AS now");
  const now = result.rows[0]?.now;
  if (!now) {
    throw new MarketInvariantError("Database clock returned no row");
  }
  return now;
}

async function cancellationPrice(
  db: Db,
  marketId: string,
  at: Date | null
): Promise<number> {
  const result = await db.query<{ price: number }>(
    `SELECT cancellation_price($1, COALESCE($2::timestamptz, clock_timestamp())) AS price`,
    [marketId, at ? at.toISOString() : null]
  );
  const price = result.rows[0]?.price;
  if (price === undefined) {
    throw new MarketSpecError(`Market ${marketId} has no cancellation price`);
  }
  return price;
}

// ---------------------------------------------------------------------------
// Spec and lifecycle views
// ---------------------------------------------------------------------------

export interface MarketSpecView {
  marketId: string;
  productType: ProductType;
  question: string | null;
  primarySourceName: string | null;
  primarySourceUrl: string | null;
  fallbackSourceName: string | null;
  fallbackSourceUrl: string | null;
  resolutionTimezone: string | null;
  closeTime: string | null;
  tieBreakRule: string | null;
  postponementRule: string | null;
  cancellationRule: "void_at_price" | "last_trade_before_close" | null;
  cancellationVoidPriceCents: number | null;
  lastTradeFallbackPriceCents: number | null;
  maxResolutionTime: string | null;
  disputeWindowMinutes: number | null;
  disputeDecisionDeadlineMinutes: number;
  createdAt: string;
  updatedAt: string;
}

interface SpecRow {
  market_id: string;
  product_type: ProductType;
  question: string | null;
  primary_source_name: string | null;
  primary_source_url: string | null;
  fallback_source_name: string | null;
  fallback_source_url: string | null;
  resolution_timezone: string | null;
  close_time: Date | null;
  tie_break_rule: string | null;
  postponement_rule: string | null;
  cancellation_rule: "void_at_price" | "last_trade_before_close" | null;
  cancellation_void_price_cents: number | null;
  last_trade_fallback_price_cents: number | null;
  max_resolution_time: Date | null;
  dispute_window_minutes: number | null;
  dispute_decision_deadline_minutes: number;
  created_at: Date;
  updated_at: Date;
}

function specView(row: SpecRow): MarketSpecView {
  return {
    marketId: row.market_id,
    productType: row.product_type,
    question: row.question,
    primarySourceName: row.primary_source_name,
    primarySourceUrl: row.primary_source_url,
    fallbackSourceName: row.fallback_source_name,
    fallbackSourceUrl: row.fallback_source_url,
    resolutionTimezone: row.resolution_timezone,
    closeTime: row.close_time ? iso(row.close_time) : null,
    tieBreakRule: row.tie_break_rule,
    postponementRule: row.postponement_rule,
    cancellationRule: row.cancellation_rule,
    cancellationVoidPriceCents: row.cancellation_void_price_cents,
    lastTradeFallbackPriceCents: row.last_trade_fallback_price_cents,
    maxResolutionTime: row.max_resolution_time ? iso(row.max_resolution_time) : null,
    disputeWindowMinutes: row.dispute_window_minutes,
    disputeDecisionDeadlineMinutes: row.dispute_decision_deadline_minutes,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export interface ProposalView {
  id: string;
  marketId: string;
  outcome: Resolution;
  evidenceUrl: string;
  notes: string;
  settlementPriceCents: number;
  proposedBy: string;
  proposedAt: string;
  disputeWindowEndsAt: string;
  status: "pending" | "disputed" | "finalized";
  finalizedAt: string | null;
  finalizedBy: string | null;
}

interface ProposalRow {
  id: string;
  market_id: string;
  outcome: Resolution;
  evidence_url: string;
  notes: string;
  settlement_price_cents: number;
  proposed_by: string;
  proposed_at: Date;
  dispute_window_ends_at: Date;
  status: "pending" | "disputed" | "finalized";
  finalized_at: Date | null;
  finalized_by: string | null;
}

function proposalView(row: ProposalRow): ProposalView {
  return {
    id: row.id,
    marketId: row.market_id,
    outcome: row.outcome,
    evidenceUrl: row.evidence_url,
    notes: row.notes,
    settlementPriceCents: row.settlement_price_cents,
    proposedBy: row.proposed_by,
    proposedAt: iso(row.proposed_at),
    disputeWindowEndsAt: iso(row.dispute_window_ends_at),
    status: row.status,
    finalizedAt: row.finalized_at ? iso(row.finalized_at) : null,
    finalizedBy: row.finalized_by,
  };
}

export interface DisputeView {
  id: string;
  marketId: string;
  proposalId: string;
  openedBy: string;
  reason: string;
  openedAt: string;
  decisionDeadlineAt: string;
  status: "open" | "upheld" | "rejected" | "auto_rejected";
  decidedBy: string | null;
  decidedAt: string | null;
  reasoning: string | null;
  decisionOutcome: Resolution | null;
}

interface DisputeRow {
  id: string;
  market_id: string;
  proposal_id: string;
  opened_by: string;
  reason: string;
  opened_at: Date;
  decision_deadline_at: Date;
  status: "open" | "upheld" | "rejected" | "auto_rejected";
  decided_by: string | null;
  decided_at: Date | null;
  reasoning: string | null;
  decision_outcome: Resolution | null;
}

function disputeView(row: DisputeRow): DisputeView {
  return {
    id: row.id,
    marketId: row.market_id,
    proposalId: row.proposal_id,
    openedBy: row.opened_by,
    reason: row.reason,
    openedAt: iso(row.opened_at),
    decisionDeadlineAt: iso(row.decision_deadline_at),
    status: row.status,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at ? iso(row.decided_at) : null,
    reasoning: row.reasoning,
    decisionOutcome: row.decision_outcome,
  };
}

export interface MarketVoidView {
  marketId: string;
  source: "proposal" | "dispute" | "timeout" | "emergency";
  reason: string;
  voidPriceCents: number;
  actorId: string;
  createdAt: string;
}

export interface MarketLifecycleView {
  marketId: string;
  symbol: string;
  status: MarketStatus;
  takerFeeBps: number;
  openedAt: string | null;
  closedAt: string | null;
  proposedAt: string | null;
  resolvedAt: string | null;
  resolution: Resolution | null;
  voidedAt: string | null;
  spec: MarketSpecView | null;
  proposal: ProposalView | null;
  dispute: DisputeView | null;
  voidRecord: MarketVoidView | null;
}

export async function getMarketLifecycle(
  db: Db,
  marketId: string
): Promise<MarketLifecycleView> {
  const id = assertUuid(marketId, "marketId");

  const market = await db.query<{
    id: string;
    symbol: string;
    status: MarketStatus;
    taker_fee_bps: number;
    opened_at: Date | null;
    closed_at: Date | null;
    proposed_at: Date | null;
    resolved_at: Date | null;
    resolution: Resolution | null;
    voided_at: Date | null;
  }>(
    `SELECT id, symbol, status, taker_fee_bps, opened_at, closed_at,
            proposed_at, resolved_at, resolution, voided_at
       FROM markets WHERE id = $1`,
    [id]
  );
  const marketRow = market.rows[0];
  if (!marketRow) {
    throw new MarketNotFoundError(id);
  }

  const spec = await db.query<SpecRow>(
    `SELECT * FROM market_specs WHERE market_id = $1`,
    [id]
  );
  const proposal = await db.query<ProposalRow>(
    `SELECT * FROM resolution_proposals WHERE market_id = $1`,
    [id]
  );
  const dispute = await db.query<DisputeRow>(
    `SELECT * FROM disputes WHERE market_id = $1`,
    [id]
  );
  const voidRecord = await db.query<{
    market_id: string;
    source: "proposal" | "dispute" | "timeout" | "emergency";
    reason: string;
    void_price_cents: number;
    actor_id: string;
    created_at: Date;
  }>(`SELECT * FROM market_voids WHERE market_id = $1`, [id]);

  const voidRow = voidRecord.rows[0];
  return {
    marketId: marketRow.id,
    symbol: marketRow.symbol,
    status: marketRow.status,
    takerFeeBps: marketRow.taker_fee_bps,
    openedAt: marketRow.opened_at ? iso(marketRow.opened_at) : null,
    closedAt: marketRow.closed_at ? iso(marketRow.closed_at) : null,
    proposedAt: marketRow.proposed_at ? iso(marketRow.proposed_at) : null,
    resolvedAt: marketRow.resolved_at ? iso(marketRow.resolved_at) : null,
    resolution: marketRow.resolution,
    voidedAt: marketRow.voided_at ? iso(marketRow.voided_at) : null,
    spec: spec.rows[0] ? specView(spec.rows[0]) : null,
    proposal: proposal.rows[0] ? proposalView(proposal.rows[0]) : null,
    dispute: dispute.rows[0] ? disputeView(dispute.rows[0]) : null,
    voidRecord: voidRow
      ? {
          marketId: voidRow.market_id,
          source: voidRow.source,
          reason: voidRow.reason,
          voidPriceCents: voidRow.void_price_cents,
          actorId: voidRow.actor_id,
          createdAt: iso(voidRow.created_at),
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Draft and open
// ---------------------------------------------------------------------------

export async function createDraftMarket(
  pool: Pool,
  input: Omit<CreateMarketInput, "status">
) {
  return createMarket(pool, { ...input, status: "draft" });
}

export async function createOpenMarket(
  pool: Pool,
  input: Omit<CreateMarketInput, "status">
) {
  return createMarket(pool, { ...input, status: "open" });
}

export interface UpdateMarketSpecInput {
  actorId: string;
  marketId: string;
  spec?: MarketSpecInput;
  categories?: string[];
  tags?: string[];
}

/**
 * Edit a draft market's spec and/or its category/tag assignments. At least one
 * of the three inputs must be present. The M5 catalogue is writable only while
 * the market is a draft; the database trigger enforces the same freeze.
 */
export async function updateMarketSpec(
  pool: Pool,
  input: UpdateMarketSpecInput
): Promise<MarketSpecView | null> {
  const actorId = assertUuid(input.actorId, "actorId");
  const marketId = assertUuid(input.marketId, "marketId");
  if (
    input.spec === undefined &&
    input.categories === undefined &&
    input.tags === undefined
  ) {
    throw new ValidationError(
      "At least one of spec, categories, or tags must be provided"
    );
  }
  const categories =
    input.categories === undefined
      ? undefined
      : parseSlugList(input.categories, "categories", MAX_CATEGORIES_PER_MARKET);
  const tags =
    input.tags === undefined
      ? undefined
      : parseSlugList(input.tags, "tags", MAX_TAGS_PER_MARKET);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await requireRole(client, actorId, "market_creator");
    await setAdminContext(client, actorId, "market_creator", "market.spec.update");

    const market = await lockMarketForUpdate(client, marketId);
    if (market.status !== "draft") {
      throw new MarketSpecError("A market spec is immutable after the market leaves draft");
    }

    if (input.spec !== undefined) {
      await insertMarketSpec(client, marketId, input.spec);
    }
    await replaceMarketAssignments(client, marketId, { categories, tags });

    const stored = await client.query<SpecRow>(
      `SELECT * FROM market_specs WHERE market_id = $1`,
      [marketId]
    );
    const row = stored.rows[0];
    await client.query("COMMIT");
    return row ? specView(row) : null;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Keep the original failure.
    }
    throw translateM2DatabaseError(error);
  } finally {
    client.release();
  }
}

export interface OpenMarketInput {
  actorId: string;
  marketId: string;
}

export async function openMarket(
  pool: Pool,
  input: OpenMarketInput
): Promise<{ marketId: string; status: "open" }> {
  const actorId = assertUuid(input.actorId, "actorId");
  const marketId = assertUuid(input.marketId, "marketId");

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await requireRole(client, actorId, "market_creator");
    await setAdminContext(client, actorId, "market_creator", "market.open");

    const row = await lockMarketForUpdate(client, marketId);
    if (row.status === "open") {
      await client.query("COMMIT");
      return { marketId, status: "open" };
    }
    if (row.status !== "draft") {
      throw new LifecycleTransitionError(
        `Only a draft market can be opened (market is ${row.status})`
      );
    }

    await client.query(
      `UPDATE markets
          SET status = 'open',
              opened_at = clock_timestamp(),
              opened_by = $2
        WHERE id = $1`,
      [marketId, actorId]
    );
    await appendPublicLog(client, {
      marketId,
      eventType: "market_opened",
      actor: adminActor(actorId, "market_creator"),
      payload: { symbol: row.symbol },
    });

    await client.query("COMMIT");
    return { marketId, status: "open" };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Keep the original failure.
    }
    throw translateM2DatabaseError(error);
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// Resolution proposal
// ---------------------------------------------------------------------------

export interface ProposeResolutionInput {
  actorId: string;
  idempotencyKey: string;
  marketId: string;
  outcome: Resolution;
  evidenceUrl: string;
  notes: string;
}

export interface ProposeResolutionResult {
  proposal: ProposalView;
  marketStatus: "proposed";
}

export async function proposeResolution(
  pool: Pool,
  input: ProposeResolutionInput
): Promise<{ result: ProposeResolutionResult; replayed: boolean }> {
  const actorId = assertUuid(input.actorId, "actorId");
  const marketId = assertUuid(input.marketId, "marketId");
  const outcome = assertResolution(input.outcome);
  const evidenceUrl = assertUrl(input.evidenceUrl, "evidenceUrl");
  const notes = assertNonEmpty(input.notes, "notes");

  const operation = await runIdempotentOperation<ProposeResolutionResult>(
    pool,
    {
      actorId,
      idempotencyKey: input.idempotencyKey,
      operation: "resolution.propose",
      path: "/v1/markets/:marketId/proposals",
      payload: { marketId, outcome, evidenceUrl, notes },
    },
    async (context) => {
      await requireRole(context.client, actorId, "resolver");
      await setAdminContext(context.client, actorId, "resolver", "resolution.propose");

      const marketRow = await lockMarketForUpdate(context.client, marketId);
      if (marketRow.status !== "closed") {
        throw new LifecycleTransitionError(
          `A resolution can be proposed only for a closed market (market is ${marketRow.status})`
        );
      }

      const price =
        outcome === "YES"
          ? 100
          : outcome === "NO"
            ? 0
            : await cancellationPrice(context.client, marketId, null);

      const proposal = await context.client.query<ProposalRow>(
        `INSERT INTO resolution_proposals
           (market_id, outcome, evidence_url, notes, settlement_price_cents,
            proposed_by, proposed_at, dispute_window_ends_at)
         VALUES ($1, $2, $3, $4, $5, $6, clock_timestamp(), clock_timestamp())
         RETURNING *`,
        [marketId, outcome, evidenceUrl, notes, price, actorId]
      );
      const proposalRow = proposal.rows[0];
      if (!proposalRow) {
        throw new MarketInvariantError("Proposal insert returned no row");
      }

      await context.client.query(
        `UPDATE markets
            SET status = 'proposed',
                proposed_at = $2
          WHERE id = $1`,
        [marketId, proposalRow.proposed_at]
      );

      await appendPublicLog(context.client, {
        marketId,
        eventType: "resolution_proposed",
        actor: adminActor(actorId, "resolver"),
        payload: {
          outcome,
          settlementPriceCents: price,
          evidenceUrl,
          notes,
          disputeWindowEndsAt: iso(proposalRow.dispute_window_ends_at),
        },
      });

      return {
        status: 201,
        body: {
          proposal: proposalView(proposalRow),
          marketStatus: "proposed" as const,
        },
      };
    }
  );

  return { result: operation.body, replayed: operation.replayed };
}

// ---------------------------------------------------------------------------
// Disputes
// ---------------------------------------------------------------------------

export interface OpenDisputeInput {
  actorId: string;
  idempotencyKey: string;
  marketId: string;
  reason: string;
  /** Test-only clock injection. HTTP routes never forward this value. */
  effectiveNow?: Date;
}

export interface OpenDisputeResult {
  disputeId: string;
  marketId: string;
  status: "open";
  decisionDeadlineAt: string;
}

export async function openDispute(
  pool: Pool,
  input: OpenDisputeInput
): Promise<{ result: OpenDisputeResult; replayed: boolean }> {
  const actorId = assertUuid(input.actorId, "actorId");
  const marketId = assertUuid(input.marketId, "marketId");
  const reason = assertNonEmpty(input.reason, "reason");

  const operation = await runIdempotentOperation<OpenDisputeResult>(
    pool,
    {
      actorId,
      idempotencyKey: input.idempotencyKey,
      operation: "dispute.open",
      path: "/v1/markets/:marketId/disputes",
      payload: { marketId, reason },
    },
    async (context) => {
      const market = await lockMarketForUpdate(context.client, marketId);
      const proposal = await context.client.query<ProposalRow>(
        `SELECT p.*
           FROM resolution_proposals p
          WHERE p.market_id = $1
            FOR UPDATE`,
        [marketId]
      );
      const proposalRow = proposal.rows[0];
      if (!proposalRow) {
        throw new LifecycleTransitionError(
          "A dispute can be opened only after a resolution is proposed"
        );
      }

      if (
        !(await disputeWindowIsOpen(
          context.client,
          proposalRow,
          input.effectiveNow
        ))
      ) {
        throw new DisputeError("The dispute window has closed");
      }
      if (proposalRow.status !== "pending") {
        throw new DisputeError("A dispute has already been opened");
      }
      if (market.status !== "proposed") {
        throw new LifecycleTransitionError(
          "A dispute can be opened only while the proposal is pending"
        );
      }

      const position = await context.client.query<{ eligible: boolean }>(
        `SELECT EXISTS (
           SELECT 1
             FROM share_accounts
            WHERE user_id = $1
              AND market_id = $2
              AND account_type = 'user_position'
              AND balance_shares <> 0
         ) AS eligible`,
        [actorId, marketId]
      );
      if (!position.rows[0]?.eligible) {
        throw new DisputeError(
          "A dispute can be opened only by a user who currently holds a position in this market"
        );
      }

      const dispute = await context.client.query<DisputeRow>(
        `INSERT INTO disputes
           (market_id, proposal_id, opened_by, reason, opened_at,
            decision_deadline_at)
         VALUES ($1, $2, $3, $4, clock_timestamp(), clock_timestamp())
         RETURNING *`,
        [marketId, proposalRow.id, actorId, reason]
      );
      const disputeRow = dispute.rows[0];
      if (!disputeRow) {
        throw new MarketInvariantError("Dispute insert returned no row");
      }

      await context.client.query(
        `UPDATE resolution_proposals SET status = 'disputed' WHERE id = $1`,
        [proposalRow.id]
      );

      await appendPublicLog(context.client, {
        marketId,
        eventType: "dispute_opened",
        actor: participantActor(),
        payload: {
          reason,
          decisionDeadlineAt: iso(disputeRow.decision_deadline_at),
        },
      });

      return {
        status: 201,
        body: {
          disputeId: disputeRow.id,
          marketId,
          status: "open" as const,
          decisionDeadlineAt: iso(disputeRow.decision_deadline_at),
        },
      };
    }
  );

  return { result: operation.body, replayed: operation.replayed };
}

export interface DecideDisputeInput {
  actorId: string;
  idempotencyKey: string;
  marketId: string;
  decision: "upheld" | "rejected";
  outcome?: Resolution;
  reasoning: string;
}

export interface DecideDisputeResult {
  dispute: DisputeView;
}

export async function decideDispute(
  pool: Pool,
  input: DecideDisputeInput
): Promise<{ result: DecideDisputeResult; replayed: boolean }> {
  const actorId = assertUuid(input.actorId, "actorId");
  const marketId = assertUuid(input.marketId, "marketId");
  const reasoning = assertNonEmpty(input.reasoning, "reasoning");
  if (input.decision !== "upheld" && input.decision !== "rejected") {
    throw new ValidationError("decision must be upheld or rejected");
  }
  const outcome = input.outcome === undefined ? undefined : assertResolution(input.outcome);
  if (input.decision === "upheld" && outcome === undefined) {
    throw new ValidationError("an upheld dispute requires the new outcome");
  }
  if (input.decision === "rejected" && outcome !== undefined) {
    throw new ValidationError("a rejected dispute keeps the proposal outcome");
  }

  const operation = await runIdempotentOperation<DecideDisputeResult>(
    pool,
    {
      actorId,
      idempotencyKey: input.idempotencyKey,
      operation: "dispute.decide",
      path: "/v1/markets/:marketId/disputes/decision",
      payload: {
        marketId,
        decision: input.decision,
        outcome: outcome ?? null,
        reasoning,
      },
    },
    async (context) => {
      await requireRole(context.client, actorId, "dispute_reviewer");
      await setAdminContext(
        context.client,
        actorId,
        "dispute_reviewer",
        "dispute.decide"
      );

      const dispute = await context.client.query<DisputeRow>(
        `SELECT * FROM disputes WHERE market_id = $1 FOR UPDATE`,
        [marketId]
      );
      const disputeRow = dispute.rows[0];
      if (!disputeRow) {
        throw new DisputeError("No dispute exists for that market");
      }
      if (disputeRow.status !== "open") {
        throw new DisputeError(`The dispute is already ${disputeRow.status}`);
      }

      const updated = await context.client.query<DisputeRow>(
        `UPDATE disputes
            SET status = $2,
                decided_by = $3,
                decided_at = clock_timestamp(),
                reasoning = $4,
                decision_outcome = $5
          WHERE id = $1
          RETURNING *`,
        [
          disputeRow.id,
          input.decision,
          actorId,
          reasoning,
          input.decision === "upheld" ? outcome : null,
        ]
      );
      const updatedRow = updated.rows[0];
      if (!updatedRow) {
        throw new MarketInvariantError("Dispute update returned no row");
      }

      await appendPublicLog(context.client, {
        marketId,
        eventType:
          input.decision === "upheld" ? "dispute_upheld" : "dispute_rejected",
        actor: adminActor(actorId, "dispute_reviewer"),
        payload: {
          reasoning,
          outcome: input.decision === "upheld" ? outcome : null,
        },
      });

      return { status: 200, body: { dispute: disputeView(updatedRow) } };
    }
  );

  return { result: operation.body, replayed: operation.replayed };
}

// ---------------------------------------------------------------------------
// Finalization
// ---------------------------------------------------------------------------

export interface FinalizeResolutionInput {
  actorId: string;
  idempotencyKey: string;
  marketId: string;
  /**
   * Test-only clock injection. HTTP routes never forward a caller-supplied
   * `now`; production finalization uses the database clock.
   */
  effectiveNow?: Date;
}

export interface FinalizeResolutionResult {
  settlement: SettlementView;
  status: "resolved" | "voided";
  resolution: Resolution;
}

interface SettlementPricePlan {
  outcome: Resolution;
  price: number;
  finalStatus: "resolved" | "voided";
  voidSource?: "proposal" | "dispute" | "timeout" | "emergency";
  voidReason?: string;
}

async function disputeWindowIsOpen(
  client: PoolClient,
  proposal: ProposalRow,
  effectiveNow?: Date
): Promise<boolean> {
  if (effectiveNow) {
    return effectiveNow.getTime() < proposal.dispute_window_ends_at.getTime();
  }
  const result = await client.query<{ is_open: boolean }>(
    `SELECT clock_timestamp() < dispute_window_ends_at AS is_open
       FROM resolution_proposals
      WHERE id = $1`,
    [proposal.id]
  );
  const isOpen = result.rows[0]?.is_open;
  if (isOpen === undefined) {
    throw new MarketInvariantError("Unable to check the dispute-window deadline");
  }
  return isOpen;
}

async function planFromProposal(
  client: PoolClient,
  proposal: ProposalRow,
  dispute: DisputeRow | null,
  now: Date,
  disputeWindowOpen: boolean
): Promise<SettlementPricePlan> {
  if (dispute && dispute.status === "open") {
    throw new DisputeError("The proposal cannot be finalized while a dispute is open");
  }

  if (!dispute && disputeWindowOpen) {
    throw new DisputeError("The dispute window has not closed yet");
  }

  if (dispute && dispute.status === "upheld") {
    const outcome = dispute.decision_outcome;
    if (!outcome) {
      throw new DisputeError("The upheld dispute has no outcome");
    }
    const voidPrice =
      outcome === "VOID"
        ? proposal.outcome === "VOID"
          ? proposal.settlement_price_cents
          : await cancellationPrice(client, proposal.market_id, now)
        : 0;
    return {
      outcome,
      price:
        outcome === "YES" ? 100 : outcome === "NO" ? 0 : voidPrice,
      finalStatus: outcome === "VOID" ? "voided" : "resolved",
      voidSource: outcome === "VOID" ? "dispute" : undefined,
      voidReason:
        outcome === "VOID" ? (dispute.reasoning ?? proposal.notes) : undefined,
    };
  }

  return {
    outcome: proposal.outcome,
    price:
      proposal.outcome === "YES"
        ? 100
        : proposal.outcome === "NO"
          ? 0
          : proposal.settlement_price_cents,
    finalStatus: proposal.outcome === "VOID" ? "voided" : "resolved",
    voidSource: proposal.outcome === "VOID" ? "proposal" : undefined,
    voidReason: proposal.outcome === "VOID" ? proposal.notes : undefined,
  };
}

async function logSettlement(
  client: PoolClient,
  actor: ReturnType<typeof adminActor> | ReturnType<typeof systemActor>,
  marketId: string,
  plan: SettlementPricePlan,
  result: ResolveMarketResult
): Promise<void> {
  if (plan.finalStatus === "voided") {
    await appendPublicLog(client, {
      marketId,
      eventType: "market_voided",
      actor,
      payload: {
        source: plan.voidSource,
        reason: plan.voidReason,
        settlementPriceCents: plan.price,
      },
    });
  } else {
    await appendPublicLog(client, {
      marketId,
      eventType: "market_resolved",
      actor,
      payload: {
        outcome: plan.outcome,
        settlementPriceCents: plan.price,
      },
    });
  }

  await appendPublicLog(client, {
    marketId,
    eventType: "settlement_completed",
    actor,
    payload: {
      resolution: result.settlement.resolution,
      settlementPriceCents: result.settlement.settlementPriceCents,
      totalPairs: result.settlement.totalPairs,
      totalPayoutCents: result.settlement.totalPayoutCents,
      payoutTransactionId: result.settlement.payoutTransactionId,
      burnTransactionId: result.settlement.burnTransactionId,
    },
  });
}

export async function finalizeResolution(
  pool: Pool,
  input: FinalizeResolutionInput
): Promise<{ result: FinalizeResolutionResult; replayed: boolean }> {
  const actorId = assertUuid(input.actorId, "actorId");
  const marketId = assertUuid(input.marketId, "marketId");

  const operation = await runIdempotentOperation<FinalizeResolutionResult>(
    pool,
    {
      actorId,
      idempotencyKey: input.idempotencyKey,
      operation: "resolution.finalize",
      path: "/v1/markets/:marketId/finalize",
      payload: { marketId },
    },
    async (context) => {
      const role = await requireAnyRole(context.client, actorId);
      await setAdminContext(context.client, actorId, role, "resolution.finalize");

      const marketRow = await lockMarketForUpdate(context.client, marketId);

      if (marketRow.status === "resolved" || marketRow.status === "voided") {
        const existing = await context.client.query<{
          resolution: Resolution;
          settlement_price_cents: number;
        }>(
          `SELECT resolution, settlement_price_cents
             FROM settlements WHERE market_id = $1`,
          [marketId]
        );
        const settlementRow = existing.rows[0];
        if (!settlementRow) {
          throw new MarketInvariantError("Resolved market has no settlement row");
        }
        const { result } = await settleMarketWithin(context.client, context, {
          marketId,
          resolution: settlementRow.resolution,
          settlementPriceCents: settlementRow.settlement_price_cents,
          finalStatus: marketRow.status,
        });
        return {
          status: 200,
          body: {
            settlement: result.settlement,
            status: marketRow.status,
            resolution: result.settlement.resolution,
          },
        };
      }

      const proposalResult = await context.client.query<ProposalRow>(
        `SELECT * FROM resolution_proposals WHERE market_id = $1 FOR UPDATE`,
        [marketId]
      );
      const proposal = proposalResult.rows[0];
      if (!proposal) {
        throw new LifecycleTransitionError("The market has no resolution proposal");
      }
      if (proposal.status === "finalized") {
        throw new MarketInvariantError(
          "The proposal is finalized but the market is not settled"
        );
      }

      const disputeResult = await context.client.query<DisputeRow>(
        `SELECT * FROM disputes WHERE market_id = $1`,
        [marketId]
      );
      const dispute = disputeResult.rows[0] ?? null;

      const now = input.effectiveNow ?? (await dbNow(context.client));
      const disputeWindowOpen = dispute
        ? false
        : await disputeWindowIsOpen(
            context.client,
            proposal,
            input.effectiveNow
          );
      const plan = await planFromProposal(
        context.client,
        proposal,
        dispute,
        now,
        disputeWindowOpen
      );

      await context.client.query(
        `UPDATE resolution_proposals
            SET status = 'finalized',
                finalized_at = COALESCE($2::timestamptz, clock_timestamp()),
                finalized_by = $3
          WHERE id = $1`,
        [proposal.id, input.effectiveNow?.toISOString() ?? null, actorId]
      );

      const { result, changed } = await settleMarketWithin(context.client, context, {
        marketId,
        resolution: plan.outcome,
        settlementPriceCents: plan.price,
        finalStatus: plan.finalStatus,
        voidSource: plan.voidSource,
        voidReason: plan.voidReason,
        effectiveNow: input.effectiveNow ?? null,
      });

      if (changed) {
        const actor =
          role === "system"
            ? systemActor()
            : adminActor(actorId, role as Exclude<AdminRole, "system">);
        await logSettlement(context.client, actor, marketId, plan, result);
      }

      return {
        status: 200,
        body: {
          settlement: result.settlement,
          status: plan.finalStatus,
          resolution: plan.outcome,
        },
      };
    }
  );

  return { result: operation.body, replayed: operation.replayed };
}

// ---------------------------------------------------------------------------
// Emergency and timeout voids
// ---------------------------------------------------------------------------

export interface EmergencyVoidInput {
  actorId: string;
  idempotencyKey: string;
  marketId: string;
  reason: string;
  effectiveNow?: Date;
}

export async function emergencyVoid(
  pool: Pool,
  input: EmergencyVoidInput
): Promise<{ result: FinalizeResolutionResult; replayed: boolean }> {
  const actorId = assertUuid(input.actorId, "actorId");
  const marketId = assertUuid(input.marketId, "marketId");
  const reason = assertNonEmpty(input.reason, "reason");

  const operation = await runIdempotentOperation<FinalizeResolutionResult>(
    pool,
    {
      actorId,
      idempotencyKey: input.idempotencyKey,
      operation: "market.emergency_void",
      path: "/v1/markets/:marketId/void",
      payload: { marketId, reason },
    },
    async (context) => {
      await requireRole(context.client, actorId, "dispute_reviewer");
      await setAdminContext(
        context.client,
        actorId,
        "dispute_reviewer",
        "market.emergency_void"
      );

      await lockMarketForUpdate(context.client, marketId);
      const price = await cancellationPrice(context.client, marketId, null);
      const plan: SettlementPricePlan = {
        outcome: "VOID",
        price,
        finalStatus: "voided",
        voidSource: "emergency",
        voidReason: reason,
      };

      const { result, changed } = await settleMarketWithin(context.client, context, {
        marketId,
        resolution: "VOID",
        settlementPriceCents: price,
        finalStatus: "voided",
        voidSource: "emergency",
        voidReason: reason,
        effectiveNow: input.effectiveNow ?? null,
      });

      if (changed) {
        await logSettlement(
          context.client,
          adminActor(actorId, "dispute_reviewer"),
          marketId,
          plan,
          result
        );
      }

      return {
        status: 200,
        body: {
          settlement: result.settlement,
          status: "voided" as const,
          resolution: "VOID" as const,
        },
      };
    }
  );

  return { result: operation.body, replayed: operation.replayed };
}

// ---------------------------------------------------------------------------
// Public log
// ---------------------------------------------------------------------------

interface PublicLogRow {
  id: string;
  market_id: string;
  sequence: string;
  event_type: PublicLogEntry["event_type"];
  actor_kind: PublicLogEntry["actor_kind"];
  actor_id: string | null;
  actor_role: AdminRole | null;
  payload: Record<string, unknown>;
  previous_hash: string;
  entry_hash: string;
  hash_input: string;
  created_at: string;
}

export interface PublicLogReadEntry extends Omit<PublicLogEntry, "created_at"> {
  hashInput: string;
  created_at: string;
}

function publicLogView(row: PublicLogRow): PublicLogReadEntry {
  return {
    id: row.id,
    market_id: row.market_id,
    sequence: row.sequence,
    event_type: row.event_type,
    actor_kind: row.actor_kind,
    actor_id: row.actor_id,
    actor_role: row.actor_role,
    payload: row.payload,
    previous_hash: row.previous_hash,
    entry_hash: row.entry_hash,
    hashInput: row.hash_input,
    created_at: row.created_at,
  };
}

export async function getPublicLog(
  db: Db,
  marketId: string,
  options: { afterSequence?: number } = {}
): Promise<PublicLogReadEntry[]> {
  const id = assertUuid(marketId, "marketId");
  const after = options.afterSequence ?? 0;
  const result = await db.query<PublicLogRow>(
    `SELECT id, market_id, sequence, event_type, actor_kind, actor_id,
            actor_role, payload, previous_hash, entry_hash,
            public_log_hash_input(
              market_id, sequence, event_type, actor_kind, actor_id, actor_role,
              payload, previous_hash, created_at
            ) AS hash_input,
            to_char(
              created_at AT TIME ZONE 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
            ) AS created_at
       FROM public_log_entries
      WHERE market_id = $1 AND sequence > $2
      ORDER BY sequence`,
    [id, after]
  );
  return result.rows.map(publicLogView);
}

export interface PublicLogPage {
  marketId: string;
  entries: PublicLogReadEntry[];
  limit: number;
  nextSequence: string | null;
}

/**
 * One bounded public-log page ordered by sequence. `nextSequence` is the
 * sequence of the last returned entry when another page exists, and is safe to
 * pass back as `afterSequence`.
 */
export async function getPublicLogPage(
  db: Db,
  marketId: string,
  options: { limit?: number | string; afterSequence?: number | string } = {}
): Promise<PublicLogPage> {
  const id = assertUuid(marketId, "marketId");
  const limit = limitFrom(options.limit, 100, 500);
  let after = 0n;
  if (options.afterSequence !== undefined) {
    const raw = options.afterSequence;
    if (
      typeof raw === "number" &&
      Number.isSafeInteger(raw) &&
      raw >= 0
    ) {
      after = BigInt(raw);
    } else if (
      typeof raw === "string" &&
      raw.length <= 19 &&
      /^\d+$/.test(raw)
    ) {
      after = BigInt(raw);
    } else {
      throw new ValidationError("afterSequence must be a non-negative integer");
    }
    if (after > 9_223_372_036_854_775_807n) {
      throw new ValidationError("afterSequence must fit in a signed 64-bit integer");
    }
  }

  const result = await db.query<PublicLogRow>(
    `SELECT id, market_id, sequence, event_type, actor_kind, actor_id,
            actor_role, payload, previous_hash, entry_hash,
            public_log_hash_input(
              market_id, sequence, event_type, actor_kind, actor_id, actor_role,
              payload, previous_hash, created_at
            ) AS hash_input,
            to_char(
              created_at AT TIME ZONE 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
            ) AS created_at
       FROM public_log_entries
      WHERE market_id = $1 AND sequence > $2
      ORDER BY sequence
      LIMIT $3`,
    [id, after.toString(), limit + 1]
  );

  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    marketId: id,
    limit,
    nextSequence: hasMore && last ? last.sequence : null,
    entries: pageRows.map(publicLogView),
  };
}

export interface PublicLogVerification {
  ok: boolean;
  entriesChecked: number;
  firstBrokenSequence: string | null;
  reason: string | null;
}

export async function verifyPublicLog(
  db: Db,
  marketId: string
): Promise<PublicLogVerification> {
  const id = assertUuid(marketId, "marketId");
  const result = await db.query<{
    ok: boolean;
    entries_checked: number;
    first_broken_sequence: string | null;
    reason: string | null;
  }>(`SELECT * FROM verify_public_log($1)`, [id]);
  const row = result.rows[0];
  if (!row) {
    throw new MarketInvariantError("verify_public_log returned no row");
  }
  return {
    ok: row.ok,
    entriesChecked: row.entries_checked,
    firstBrokenSequence: row.first_broken_sequence,
    reason: row.reason,
  };
}

// ---------------------------------------------------------------------------
// Tick: close, timeout, dispute deadline, staleness
// ---------------------------------------------------------------------------

export interface TickOptions {
  /**
   * Test-only clock injection. Production callers omit this and the database
   * clock drives every due-time comparison.
   */
  now?: Date;
}

export interface TickAction {
  marketId: string;
  phase: "close" | "timeout" | "dispute_deadline" | "proposal_deadline";
  operation:
    | "market.auto_close"
    | "market.timeout_void"
    | "dispute.auto_reject"
    | "resolution.auto_finalize";
  idempotencyKey: string;
  changed: boolean;
}

export interface TickResult {
  now: string;
  actions: TickAction[];
  errors: Array<{ marketId: string; phase: string; message: string }>;
  alerts: number;
}

interface DueRow {
  market_id: string;
  due_at: Date;
  phase: "close" | "timeout" | "dispute_deadline" | "proposal_deadline";
}

const DUE_QUERY = `
    SELECT m.id AS market_id, s.close_time AS due_at, 'close'::text AS phase
      FROM markets m
      JOIN market_specs s ON s.market_id = m.id
     WHERE m.status = 'open'
       AND s.close_time IS NOT NULL
       AND s.close_time <= $1
    UNION ALL
    SELECT m.id, s.max_resolution_time, 'timeout'::text
      FROM markets m
      JOIN market_specs s ON s.market_id = m.id
     WHERE m.status = 'closed'
       AND s.max_resolution_time IS NOT NULL
       AND s.max_resolution_time <= $1
       AND NOT EXISTS (
           SELECT 1 FROM resolution_proposals p WHERE p.market_id = m.id
       )
    UNION ALL
    SELECT m.id, p.dispute_window_ends_at, 'proposal_deadline'::text
      FROM markets m
      JOIN resolution_proposals p ON p.market_id = m.id
     WHERE m.status = 'proposed'
       AND p.status = 'pending'
       AND p.dispute_window_ends_at <= $1
       AND NOT EXISTS (
           SELECT 1 FROM disputes d WHERE d.proposal_id = p.id
       )
    UNION ALL
    SELECT m.id, d.decision_deadline_at, 'dispute_deadline'::text
      FROM markets m
      JOIN disputes d ON d.market_id = m.id
     WHERE m.status = 'proposed'
       AND d.status = 'open'
       AND d.decision_deadline_at <= $1
    ORDER BY due_at, market_id
    LIMIT 100
`;

async function recordStaleAlert(
  pool: Pool,
  now: Date,
  detail: Record<string, unknown> = {}
): Promise<number> {  const oldest = await pool.query<{
    market_id: string;
    due_at: Date;
    phase: string;
  }>(`SELECT * FROM oldest_due_market($1)`, [now.toISOString()]);
  const row = oldest.rows[0];
  if (!row) {
    return 0;
  }
  if (new Date(row.due_at).getTime() >= now.getTime() - STALE_AFTER_MS) {
    return 0;
  }
  const inserted = await pool.query(
    `INSERT INTO ops_alerts (alert_type, market_id, due_at, details)
     VALUES ('tick_stale', $1, $2, $3::jsonb)
     ON CONFLICT (alert_type, market_id, due_at) DO NOTHING
     RETURNING id`,
    [
      row.market_id,
      new Date(row.due_at).toISOString(),
      JSON.stringify({ phase: row.phase, observedAt: now.toISOString(), ...detail }),
    ]
  );
  return inserted.rowCount ?? 0;
}

async function runTickClose(
  pool: Pool,
  marketId: string,
  now: Date
): Promise<boolean> {
  const operation = await runIdempotentOperation<{ changed: boolean }>(
    pool,
    {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: `tick:close:${marketId}`,
      operation: "market.auto_close",
      path: "/internal/tick/close",
      payload: { marketId },
    },
    async (context) => {
      await setAdminContext(context.client, SYSTEM_USER_ID, "system", "market.auto_close");
      const { result, changed } = await closeMarketWithin(
        context.client,
        context,
        marketId,
        now
      );
      if (changed) {
        await appendPublicLog(context.client, {
          marketId,
          eventType: "market_closed",
          actor: systemActor(),
          payload: { trigger: "clock", cancelledOrderIds: result.cancelledOrderIds },
        });
      }
      return { status: 200, body: { changed } };
    }
  );
  return operation.replayed ? false : operation.body.changed;
}

async function runTickTimeout(
  pool: Pool,
  marketId: string,
  now: Date
): Promise<boolean> {
  const operation = await runIdempotentOperation<{ changed: boolean }>(
    pool,
    {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: `tick:timeout:${marketId}`,
      operation: "market.timeout_void",
      path: "/internal/tick/timeout",
      payload: { marketId },
    },
    async (context) => {
      await setAdminContext(
        context.client,
        SYSTEM_USER_ID,
        "system",
        "market.timeout_void"
      );
      const price = await cancellationPrice(context.client, marketId, now);
      const plan: SettlementPricePlan = {
        outcome: "VOID",
        price,
        finalStatus: "voided",
        voidSource: "timeout",
        voidReason: "Maximum resolution time passed without a resolution proposal",
      };
      const { result, changed } = await settleMarketWithin(context.client, context, {
        marketId,
        resolution: "VOID",
        settlementPriceCents: price,
        finalStatus: "voided",
        voidSource: "timeout",
        voidReason: plan.voidReason,
        effectiveNow: now,
      });
      if (changed) {
        await logSettlement(context.client, systemActor(), marketId, plan, result);
      }
      return { status: 200, body: { changed } };
    }
  );
  return operation.replayed ? false : operation.body.changed;
}

async function runTickDisputeDeadline(
  pool: Pool,
  marketId: string,
  now: Date
): Promise<boolean> {
  const operation = await runIdempotentOperation<{ changed: boolean }>(
    pool,
    {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: `tick:dispute:${marketId}`,
      operation: "dispute.auto_reject",
      path: "/internal/tick/dispute-deadline",
      payload: { marketId },
    },
    async (context) => {
      await setAdminContext(
        context.client,
        SYSTEM_USER_ID,
        "system",
        "dispute.auto_reject"
      );

      const disputeResult = await context.client.query<DisputeRow>(
        `SELECT * FROM disputes WHERE market_id = $1 FOR UPDATE`,
        [marketId]
      );
      const dispute = disputeResult.rows[0];
      if (!dispute || dispute.status !== "open") {
        return { status: 200, body: { changed: false } };
      }

      const reasoning =
        "The dispute decision deadline passed without a reviewer decision";
      await context.client.query(
        `UPDATE disputes
            SET status = 'auto_rejected',
                decided_by = NULL,
                decided_at = $2,
                reasoning = $3,
                decision_outcome = NULL
          WHERE id = $1`,
        [dispute.id, now.toISOString(), reasoning]
      );

      const proposalResult = await context.client.query<ProposalRow>(
        `SELECT * FROM resolution_proposals WHERE market_id = $1 FOR UPDATE`,
        [marketId]
      );
      const proposal = proposalResult.rows[0];
      if (!proposal) {
        throw new MarketInvariantError("An open dispute has no proposal");
      }

      await context.client.query(
        `UPDATE resolution_proposals
            SET status = 'finalized',
                finalized_at = $2,
                finalized_by = $3
          WHERE id = $1`,
        [proposal.id, now.toISOString(), SYSTEM_USER_ID]
      );

      const plan: SettlementPricePlan = {
        outcome: proposal.outcome,
        price:
          proposal.outcome === "YES"
            ? 100
            : proposal.outcome === "NO"
              ? 0
              : proposal.settlement_price_cents,
        finalStatus: proposal.outcome === "VOID" ? "voided" : "resolved",
        voidSource: proposal.outcome === "VOID" ? "dispute" : undefined,
        voidReason: proposal.outcome === "VOID" ? proposal.notes : undefined,
      };

      const { result, changed } = await settleMarketWithin(context.client, context, {
        marketId,
        resolution: plan.outcome,
        settlementPriceCents: plan.price,
        finalStatus: plan.finalStatus,
        voidSource: plan.voidSource,
        voidReason: plan.voidReason,
        effectiveNow: now,
      });

      if (changed) {
        await appendPublicLog(context.client, {
          marketId,
          eventType: "dispute_auto_rejected",
          actor: systemActor(),
          payload: { reasoning, decisionDeadlineAt: iso(dispute.decision_deadline_at) },
        });
        await logSettlement(context.client, systemActor(), marketId, plan, result);
      }

      return { status: 200, body: { changed } };
    }
  );
  return operation.replayed ? false : operation.body.changed;
}

async function runTickProposalDeadline(
  pool: Pool,
  marketId: string,
  effectiveNow?: Date
): Promise<boolean> {
  const operation = await runIdempotentOperation<{ changed: boolean }>(
    pool,
    {
      actorId: SYSTEM_USER_ID,
      idempotencyKey: `tick:proposal:${marketId}`,
      operation: "resolution.auto_finalize",
      path: "/internal/tick/proposal-deadline",
      payload: { marketId },
    },
    async (context) => {
      await setAdminContext(
        context.client,
        SYSTEM_USER_ID,
        "system",
        "resolution.finalize"
      );

      const market = await lockMarketForUpdate(context.client, marketId);
      if (market.status !== "proposed") {
        return { status: 200, body: { changed: false } };
      }

      const proposalResult = await context.client.query<ProposalRow>(
        `SELECT * FROM resolution_proposals WHERE market_id = $1 FOR UPDATE`,
        [marketId]
      );
      const proposal = proposalResult.rows[0];
      if (!proposal || proposal.status !== "pending") {
        return { status: 200, body: { changed: false } };
      }

      const disputeResult = await context.client.query<DisputeRow>(
        `SELECT * FROM disputes WHERE market_id = $1`,
        [marketId]
      );
      if (disputeResult.rows[0]) {
        return { status: 200, body: { changed: false } };
      }

      if (
        await disputeWindowIsOpen(context.client, proposal, effectiveNow)
      ) {
        return { status: 200, body: { changed: false } };
      }
      const now = effectiveNow ?? (await dbNow(context.client));

      const plan = await planFromProposal(
        context.client,
        proposal,
        null,
        now,
        false
      );
      await context.client.query(
        `UPDATE resolution_proposals
            SET status = 'finalized',
                finalized_at = COALESCE($2::timestamptz, clock_timestamp()),
                finalized_by = $3
          WHERE id = $1`,
        [proposal.id, effectiveNow?.toISOString() ?? null, SYSTEM_USER_ID]
      );

      const { result, changed } = await settleMarketWithin(context.client, context, {
        marketId,
        resolution: plan.outcome,
        settlementPriceCents: plan.price,
        finalStatus: plan.finalStatus,
        voidSource: plan.voidSource,
        voidReason: plan.voidReason,
        effectiveNow: effectiveNow ?? null,
      });
      if (changed) {
        await logSettlement(context.client, systemActor(), marketId, plan, result);
      }

      return { status: 200, body: { changed } };
    }
  );
  return operation.replayed ? false : operation.body.changed;
}

export async function alertIfTickIsStale(
  pool: Pool,
  now: Date = new Date()
): Promise<number> {
  return recordStaleAlert(pool, now, { stage: "manual-check" });
}

export async function tick(pool: Pool, options: TickOptions = {}): Promise<TickResult> {
  const now = options.now ?? (await dbNow(pool));
  const result: TickResult = {
    now: now.toISOString(),
    actions: [],
    errors: [],
    alerts: 0,
  };

  result.alerts += await recordStaleAlert(pool, now, { stage: "before" });

  const due = await pool.query<DueRow>(DUE_QUERY, [now.toISOString()]);

  for (const row of due.rows) {
    const idempotencyKey =
      row.phase === "close"
        ? `tick:close:${row.market_id}`
        : row.phase === "timeout"
          ? `tick:timeout:${row.market_id}`
          : row.phase === "dispute_deadline"
            ? `tick:dispute:${row.market_id}`
            : `tick:proposal:${row.market_id}`;
    try {
      const changed =
        row.phase === "close"
          ? await runTickClose(pool, row.market_id, now)
          : row.phase === "timeout"
            ? await runTickTimeout(pool, row.market_id, now)
            : row.phase === "dispute_deadline"
              ? await runTickDisputeDeadline(pool, row.market_id, now)
              : await runTickProposalDeadline(
                  pool,
                  row.market_id,
                  options.now
                );
      result.actions.push({
        marketId: row.market_id,
        phase: row.phase,
        operation:
          row.phase === "close"
            ? "market.auto_close"
            : row.phase === "timeout"
              ? "market.timeout_void"
              : row.phase === "dispute_deadline"
                ? "dispute.auto_reject"
                : "resolution.auto_finalize",
        idempotencyKey,
        changed,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.errors.push({ marketId: row.market_id, phase: row.phase, message });
      result.alerts += await recordStaleAlert(pool, now, {
        stage: "failed",
        phase: row.phase,
        error: message,
      });
    }
  }

  result.alerts += await recordStaleAlert(pool, now, { stage: "after" });

  return result;
}

const DEFAULT_TICK_INTERVAL_MS = 5_000;

export function startTickLoop(
  pool: Pool,
  options: { intervalMs?: number; onError?: (error: unknown) => void } = {}
): () => void {
  const intervalMs = options.intervalMs ?? DEFAULT_TICK_INTERVAL_MS;
  let running = false;

  const timer = setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    void tick(pool)
      .catch((error) => {
        options.onError?.(error);
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);

  timer.unref();

  return () => clearInterval(timer);
}

export const M3_BOTS = {
  resolver: RESOLVER_BOT_ID,
  marketCreator: MARKET_CREATOR_BOT_ID,
  disputeReviewer: DISPUTE_REVIEWER_BOT_ID,
} as const;
