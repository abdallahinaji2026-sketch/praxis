import type { Pool, PoolClient } from "pg";
import { feeBufferCents, takerFeeCents } from "./fees.js";
import {
  InsufficientFundsError,
  LedgerError,
  ValidationError,
  isUuid,
  postCashWithin,
  type LedgerResult,
  type LedgerTransactionType,
} from "./ledger.js";
import {
  AdminRoleRequiredError,
  InvalidCursorError,
  MarketAlreadyResolvedError,
  MarketInvariantError,
  MarketNotFoundError,
  MarketNotOpenError,
  OrderNotCancellableError,
  OrderNotFoundError,
  StaleOrderQuoteError,
} from "./marketErrors.js";
import { runIdempotentOperation, translateM2DatabaseError, type OperationContext } from "./operations.js";
import { InsufficientSharesError, postShareWithin } from "./shareLedger.js";
import { assertCanTrade } from "./permissions.js";
import { normalizeCountryCode, optionalCountryCode } from "./countries.js";
import {
  MAX_CATEGORIES_PER_MARKET,
  MAX_TAGS_PER_MARKET,
  parseSlugList,
  replaceMarketAssignments,
} from "./catalogue.js";
import {
  chooseBestMaker,
  takerPriceForFill,
  type MatchingOrder,
} from "./matching.js";
import {
  decodeCursor,
  encodeCursor,
  filterHash,
  limitFrom,
} from "./pagination.js";
import {
  MARKET_CREATOR_BOT_ID,
  SYSTEM_USER_ID,
  appendPublicLog,
  adminActor,
  getAdminRole,
  setAdminContext,
  systemActor,
  type AdminRole,
} from "./m3Context.js";

export type MarketStatus =
  | "draft"
  | "open"
  | "closed"
  | "proposed"
  | "resolved"
  | "voided";
export type Side = "buy" | "sell";
export type Outcome = "YES" | "NO";
export type Resolution = "YES" | "NO" | "VOID";
export type OrderStatus = "open" | "partially_filled" | "filled" | "cancelled";
export type ProductType =
  | "event_contract"
  | "sports_contract"
  | "financial_contract";
export type MarketVisibility = "global" | "local";

export interface MarketAccounts {
  marketId: string;
  collateralAccountId: string;
  feeAccountId: string;
  issuerYesAccountId: string;
  issuerNoAccountId: string;
}

export interface MarketSpecInput {
  productType?: ProductType;
  question: string;
  primarySourceName: string;
  primarySourceUrl: string;
  fallbackSourceName: string;
  fallbackSourceUrl: string;
  resolutionTimezone: string;
  closeTime: Date | string;
  tieBreakRule: string;
  postponementRule: string;
  cancellationRule: "void_at_price" | "last_trade_before_close";
  cancellationVoidPriceCents?: number;
  lastTradeFallbackPriceCents?: number;
  maxResolutionTime: Date | string;
  disputeWindowMinutes: number;
  disputeDecisionDeadlineMinutes?: number;
}

export interface CreateMarketInput {
  symbol: string;
  takerFeeBps?: number;
  status?: MarketStatus;
  actorId?: string;
  visibility?: MarketVisibility;
  countryCode?: string | null;
  spec?: Partial<MarketSpecInput>;
  categories?: string[];
  tags?: string[];
}

export interface PlaceOrderInput {
  actorId: string;
  idempotencyKey: string;
  marketId: string;
  side: Side;
  outcome: Outcome;
  priceCents: number;
  quantity: bigint;
  expectedBookVersion?: string;
  /** Trusted server-derived country; never accepted from an order body. */
  locationCountry?: string | null;
  /** Trusted server-derived state/region; never accepted from an order body. */
  locationRegion?: string | null;
}

export interface CancelOrderInput {
  actorId: string;
  idempotencyKey: string;
  orderId: string;
}

export interface CloseMarketInput {
  actorId: string;
  idempotencyKey: string;
  marketId: string;
}

export interface OrderView {
  id: string;
  sequence: string;
  userId: string;
  marketId: string;
  side: Side;
  outcome: Outcome;
  priceCents: number;
  quantity: string;
  filledQuantity: string;
  remainingQuantity: string;
  reservedCents: string;
  reservedShares: string;
  feeBps: number;
  feeBufferCents: number;
  status: OrderStatus;
  createdAt: string;
}

export interface TradeLegView {
  orderId: string;
  role: "maker" | "taker";
  side: Side;
  outcome: Outcome;
  priceCents: number;
  quantity: string;
  cashCents: string;
  feeCents: string;
}

export interface TradeView {
  id: string;
  marketId: string;
  kind: "transfer" | "mint";
  quantity: string;
  feeBps: number;
  takerOrderId: string;
  makerOrderId: string;
  legs: TradeLegView[];
  createdAt: string;
}

export interface PlaceOrderResult {
  order: OrderView;
  trades: TradeView[];
  selfTradeCancellations: string[];
}

export interface CancelOrderResult {
  order: OrderView;
  cancelled: boolean;
}

export interface CloseMarketResult {
  marketId: string;
  status: "closed";
  cancelledOrderIds: string[];
}

export interface SettlementView {
  marketId: string;
  resolution: Resolution;
  settlementPriceCents: number;
  totalPairs: string;
  totalPayoutCents: string;
  payoutTransactionId: string | null;
  burnTransactionId: string | null;
  createdAt: string;
}

export interface ResolveMarketResult {
  settlement: SettlementView;
  cancelledOrderIds: string[];
}

export interface SettleMarketWithinInput {
  marketId: string;
  resolution: Resolution;
  settlementPriceCents: number;
  finalStatus: "resolved" | "voided";
  voidSource?: "proposal" | "dispute" | "timeout" | "emergency";
  voidReason?: string;
  effectiveNow?: Date | null;
}

interface MarketContext {
  id: string;
  status: MarketStatus;
  takerFeeBps: number;
  collateralAccountId: string;
  feeAccountId: string;
  issuerYesAccountId: string;
  issuerNoAccountId: string;
}

interface OrderRow {
  id: string;
  sequence: string;
  user_id: string;
  market_id: string;
  side: Side;
  outcome: Outcome;
  price_cents: number;
  quantity: string;
  filled_quantity: string;
  remaining_quantity: string;
  reserved_cents: string;
  reserved_shares: string;
  fee_bps: number;
  fee_buffer_cents: number;
  status: OrderStatus;
  created_at: Date;
}

interface CashAccountRow {
  id: string;
  account_type: "user_cash_available" | "user_cash_reserved";
  balance_cents: string;
}

interface ShareAccountRow {
  id: string;
  outcome: Outcome;
  balance_shares: string;
}

interface PositionRow {
  user_id: string;
  outcome: Outcome;
  balance_shares: string;
}

interface SettlementRow {
  market_id: string;
  resolution: Resolution;
  settlement_price_cents: number;
  total_pairs: string;
  total_payout_cents: string;
  payout_transaction_id: string | null;
  burn_transaction_id: string | null;
  created_at: Date;
}

const MARKET_LOCK_NAMESPACE = "praxis:market:";
const MAX_PRICE = 99;
const MIN_PRICE = 1;

function assertUuid(value: unknown, field: string): string {
  if (!isUuid(value)) {
    throw new ValidationError(`${field} must be a UUID`);
  }
  return value.toLowerCase();
}

function assertIdempotencyKey(value: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > 255) {
    throw new ValidationError("idempotencyKey must be 1..255 characters");
  }
}

function assertPrice(value: number): number {
  if (!Number.isInteger(value) || value < MIN_PRICE || value > MAX_PRICE) {
    throw new ValidationError("priceCents must be an integer in 1..99");
  }
  return value;
}

function assertQuantity(value: bigint): bigint {
  if (typeof value !== "bigint" || value <= 0n) {
    throw new ValidationError("quantity must be a positive integer");
  }
  if (value > 9_223_372_036_854_775_807n) {
    throw new ValidationError("quantity is outside the signed 64-bit range");
  }
  return value;
}

function assertBookVersion(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (
    typeof value !== "string" ||
    value.length > 19 ||
    !/^(0|[1-9]\d*)$/.test(value) ||
    BigInt(value) > 9_223_372_036_854_775_807n
  ) {
    throw new ValidationError(
      "expectedBookVersion must be a non-negative signed 64-bit integer string"
    );
  }
  return value;
}

function assertFeeBps(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 10_000) {
    throw new ValidationError("takerFeeBps must be an integer in 0..10000");
  }
  return value;
}

function orderView(row: OrderRow): OrderView {
  return {
    id: row.id,
    sequence: row.sequence,
    userId: row.user_id,
    marketId: row.market_id,
    side: row.side,
    outcome: row.outcome,
    priceCents: row.price_cents,
    quantity: row.quantity,
    filledQuantity: row.filled_quantity,
    remainingQuantity: row.remaining_quantity,
    reservedCents: row.reserved_cents,
    reservedShares: row.reserved_shares,
    feeBps: row.fee_bps,
    feeBufferCents: row.fee_buffer_cents,
    status: row.status,
    createdAt: row.created_at.toISOString(),
  };
}

function settlementView(row: SettlementRow): SettlementView {
  return {
    marketId: row.market_id,
    resolution: row.resolution,
    settlementPriceCents: row.settlement_price_cents,
    totalPairs: row.total_pairs,
    totalPayoutCents: row.total_payout_cents,
    payoutTransactionId: row.payout_transaction_id,
    burnTransactionId: row.burn_transaction_id,
    createdAt: row.created_at.toISOString(),
  };
}

async function advisoryLockMarket(client: PoolClient, marketId: string): Promise<void> {
  await client.query(
    `SELECT pg_advisory_xact_lock(
       hashtextextended($1 || $2::text, 0)
     )`,
    [MARKET_LOCK_NAMESPACE, marketId]
  );
}

/**
 * The single market lock entry point for lifecycle mutations. Every operation
 * that needs a market row lock takes the market advisory lock first, then the
 * row. This keeps the global order:
 *   market advisory -> market row -> profile row -> cash accounts -> share accounts.
 */
export async function lockMarketForUpdate(
  client: PoolClient,
  marketId: string
): Promise<{ id: string; status: MarketStatus; symbol: string }> {
  await advisoryLockMarket(client, marketId);
  const result = await client.query<{
    id: string;
    status: MarketStatus;
    symbol: string;
  }>(
    `SELECT id, status, symbol FROM markets WHERE id = $1 FOR UPDATE`,
    [marketId]
  );
  const row = result.rows[0];
  if (!row) {
    throw new MarketNotFoundError(marketId);
  }
  return row;
}

async function loadMarketForWrite(
  client: PoolClient,
  marketId: string
): Promise<MarketContext> {
  await advisoryLockMarket(client, marketId);

  const market = await client.query<{
    id: string;
    status: MarketStatus;
    taker_fee_bps: number;
  }>(
    `SELECT id, status, taker_fee_bps FROM markets WHERE id = $1`,
    [marketId]
  );
  const row = market.rows[0];
  if (!row) {
    throw new MarketNotFoundError(marketId);
  }

  const cash = await client.query<{ id: string; account_type: string }>(
    `SELECT id, account_type
       FROM accounts
      WHERE market_id = $1
        AND account_type IN ('market_collateral', 'market_fees')`,
    [marketId]
  );
  const collateral = cash.rows.find((entry) => entry.account_type === "market_collateral");
  const fees = cash.rows.find((entry) => entry.account_type === "market_fees");

  const issuers = await client.query<{ id: string; outcome: Outcome }>(
    `SELECT id, outcome
       FROM share_accounts
      WHERE market_id = $1
        AND account_type = 'market_issuer'`,
    [marketId]
  );
  const issuerYes = issuers.rows.find((entry) => entry.outcome === "YES");
  const issuerNo = issuers.rows.find((entry) => entry.outcome === "NO");

  if (!collateral || !fees || !issuerYes || !issuerNo) {
    throw new MarketInvariantError(`Market ${marketId} does not have its four fixed accounts`);
  }

  return {
    id: row.id,
    status: row.status,
    takerFeeBps: row.taker_fee_bps,
    collateralAccountId: collateral.id,
    feeAccountId: fees.id,
    issuerYesAccountId: issuerYes.id,
    issuerNoAccountId: issuerNo.id,
  };
}

async function ensureShareAccounts(
  client: PoolClient,
  marketId: string,
  userIds: readonly string[]
): Promise<void> {
  if (userIds.length === 0) return;

  await client.query(
    `INSERT INTO share_accounts (account_type, user_id, market_id, outcome)
     SELECT 'user_position', users.id, $2, outcomes.outcome
       FROM unnest($1::uuid[]) AS users(id)
      CROSS JOIN (VALUES ('YES'::outcome), ('NO'::outcome)) AS outcomes(outcome)
     ON CONFLICT DO NOTHING`,
    [[...new Set(userIds)], marketId]
  );
}

/**
 * Enforce the single global lock order for every value-moving operation:
 *
 *   1. per-market transaction advisory lock
 *   2. market row (lifecycle transitions and finalize only)
 *   3. per-user profile row (order admission only)
 *   4. cash accounts, ordered by id (lock_accounts)
 *   5. share accounts, ordered by id (lock_share_accounts)
 *
 * An operation may skip a step it does not need, but it may never acquire an
 * earlier step after a later one. In particular, no operation may take a cash
 * lock after a share lock. Call this after the market lock, after the profile
 * lock when the operation admits an order, and after the participant set is
 * known.
 */
async function lockOperationAccounts(
  client: PoolClient,
  marketId: string,
  userIds: readonly string[]
): Promise<void> {
  const users = [...new Set(userIds)];
  await ensureShareAccounts(client, marketId, users);

  const cash = await client.query<{ id: string }>(
    `SELECT id
       FROM accounts
      WHERE (user_id = ANY($1::uuid[])
             AND account_type IN ('user_cash_available', 'user_cash_reserved'))
         OR (market_id = $2
             AND account_type IN ('market_collateral', 'market_fees'))`,
    [users, marketId]
  );
  const cashIds = cash.rows.map((row) => row.id).sort();

  const lockedCash = await client.query<{ id: string }>(
    `SELECT id FROM lock_accounts($1::uuid[])`,
    [cashIds]
  );
  if (lockedCash.rowCount !== cashIds.length) {
    throw new MarketInvariantError(`Market ${marketId} has a missing cash account`);
  }

  const shares = await client.query<{ id: string }>(
    `SELECT id
       FROM share_accounts
      WHERE market_id = $1
        AND (user_id = ANY($2::uuid[]) OR account_type = 'market_issuer')`,
    [marketId, users]
  );
  const shareIds = shares.rows.map((row) => row.id).sort();

  const lockedShares = await client.query<{ id: string }>(
    `SELECT id FROM lock_share_accounts($1::uuid[])`,
    [shareIds]
  );
  if (lockedShares.rowCount !== shareIds.length) {
    throw new MarketInvariantError(`Market ${marketId} has a missing share account`);
  }
}

async function getUserCashAccounts(
  client: PoolClient,
  userId: string
): Promise<Map<"available" | "reserved", CashAccountRow>> {
  const result = await client.query<CashAccountRow>(
    `SELECT id, account_type, balance_cents
       FROM accounts
      WHERE user_id = $1
        AND account_type IN ('user_cash_available', 'user_cash_reserved')`,
    [userId]
  );

  const map = new Map<"available" | "reserved", CashAccountRow>();
  for (const row of result.rows) {
    map.set(row.account_type === "user_cash_available" ? "available" : "reserved", row);
  }
  const available = map.get("available");
  const reserved = map.get("reserved");
  if (!available || !reserved) {
    throw new MarketInvariantError(`User ${userId} does not have both cash accounts`);
  }
  return map;
}

async function getShareAccount(
  client: PoolClient,
  marketId: string,
  userId: string,
  outcome: Outcome
): Promise<ShareAccountRow> {
  const result = await client.query<ShareAccountRow>(
    `SELECT id, outcome, balance_shares
       FROM share_accounts
      WHERE market_id = $1
        AND user_id = $2
        AND outcome = $3
        AND account_type = 'user_position'`,
    [marketId, userId, outcome]
  );
  const row = result.rows[0];
  if (!row) {
    throw new MarketInvariantError(`User ${userId} has no ${outcome} position account`);
  }
  return row;
}

async function getOrder(client: PoolClient, orderId: string): Promise<OrderRow> {
  const result = await client.query<OrderRow>(
    `SELECT id, sequence::text AS sequence, user_id, market_id, side, outcome,
            price_cents, quantity::text AS quantity,
            filled_quantity::text AS filled_quantity,
            remaining_quantity::text AS remaining_quantity,
            reserved_cents::text AS reserved_cents,
            reserved_shares::text AS reserved_shares,
            fee_bps, fee_buffer_cents, status, created_at
       FROM orders
      WHERE id = $1`,
    [orderId]
  );
  const row = result.rows[0];
  if (!row) {
    throw new OrderNotFoundError(orderId);
  }
  return row;
}

type OrderRowQuery = Omit<OrderRow, "sequence" | "quantity" | "filled_quantity" | "remaining_quantity" | "reserved_cents" | "reserved_shares" | "fee_buffer_cents"> & {
  sequence: string;
  quantity: string;
  filled_quantity: string;
  remaining_quantity: string;
  reserved_cents: string;
  reserved_shares: string;
  fee_buffer_cents: number;
};

const ORDER_COLUMNS = `
  id, sequence::text AS sequence, user_id, market_id, side, outcome,
  price_cents, quantity::text AS quantity,
  filled_quantity::text AS filled_quantity,
  remaining_quantity::text AS remaining_quantity,
  reserved_cents::text AS reserved_cents,
  reserved_shares::text AS reserved_shares,
  fee_bps, fee_buffer_cents, status, created_at
`;

async function crossingOrders(
  client: PoolClient,
  marketId: string,
  side: Side,
  outcome: Outcome,
  priceCents: number
): Promise<OrderRow[]> {
  const result = await client.query<OrderRow>(
    `SELECT ${ORDER_COLUMNS}
       FROM orders
      WHERE market_id = $1
        AND status IN ('open', 'partially_filled')
        AND (
          ($2 = 'buy' AND side = 'sell' AND outcome = $3 AND price_cents <= $4)
          OR ($2 = 'buy' AND side = 'buy' AND outcome <> $3
              AND (100 - price_cents) <= $4)
          OR ($2 = 'sell' AND side = 'buy' AND outcome = $3 AND price_cents >= $4)
        )`,
    [marketId, side, outcome, priceCents]
  );
  return result.rows;
}

async function openOrders(
  client: PoolClient,
  marketId: string
): Promise<OrderRow[]> {
  const result = await client.query<OrderRow>(
    `SELECT ${ORDER_COLUMNS}
       FROM orders
      WHERE market_id = $1
        AND status IN ('open', 'partially_filled')
      ORDER BY orders.sequence`,
    [marketId]
  );
  return result.rows;
}

async function bestTransfer(
  client: PoolClient,
  marketId: string,
  taker: OrderRow
): Promise<OrderRow | null> {
  const result = await client.query<OrderRow>(
    `SELECT ${ORDER_COLUMNS}
       FROM orders
      WHERE market_id = $1
        AND status IN ('open', 'partially_filled')
        AND outcome = $2
        AND (
          ($3 = 'buy' AND side = 'sell' AND price_cents <= $4)
          OR ($3 = 'sell' AND side = 'buy' AND price_cents >= $4)
        )
      ORDER BY
        CASE WHEN $3 = 'buy' THEN price_cents ELSE -price_cents END,
        orders.sequence
      LIMIT 1`,
    [marketId, taker.outcome, taker.side, taker.price_cents]
  );
  return result.rows[0] ?? null;
}

async function bestMint(
  client: PoolClient,
  marketId: string,
  taker: OrderRow
): Promise<OrderRow | null> {
  if (taker.side !== "buy") return null;

  const result = await client.query<OrderRow>(
    `SELECT ${ORDER_COLUMNS}
       FROM orders
      WHERE market_id = $1
        AND status IN ('open', 'partially_filled')
        AND side = 'buy'
        AND outcome <> $2
        AND (100 - price_cents) <= $3
      ORDER BY (100 - price_cents), orders.sequence
      LIMIT 1`,
    [marketId, taker.outcome, taker.price_cents]
  );
  return result.rows[0] ?? null;
}

async function postCash(
  client: PoolClient,
  context: OperationContext,
  txType: LedgerTransactionType,
  entries: Array<{ accountId: string; amountCents: bigint }>
): Promise<LedgerResult> {
  return postCashWithin(client, {
    actorId: context.actorId,
    idempotencyKey: context.idempotencyKey,
    txType,
    currency: "PLAY",
    entries,
  });
}

async function recordOrderEvent(
  client: PoolClient,
  context: OperationContext,
  marketId: string,
  orderId: string,
  eventType: "placed" | "filled" | "cancelled" | "self_trade_cancelled",
  relatedOrderId: string | null,
  quantity: bigint | null
): Promise<void> {
  await client.query(
    `INSERT INTO order_events
       (order_id, market_id, event_type, related_order_id, quantity,
        actor_id, idempotency_actor_id, idempotency_key)
     VALUES ($1, $2, $3, $4, $5, $6, $6, $7)`,
    [
      orderId,
      marketId,
      eventType,
      relatedOrderId,
      quantity === null ? null : quantity.toString(),
      context.actorId,
      context.idempotencyKey,
    ]
  );
}

async function cancelOrderRows(
  client: PoolClient,
  context: OperationContext,
  market: MarketContext,
  orders: readonly OrderRow[],
  eventType: "cancelled" | "self_trade_cancelled",
  relatedOrderId: string | null
): Promise<void> {
  if (orders.length === 0) return;

  const buyReservations = new Map<string, bigint>();
  for (const order of orders) {
    if (order.side === "buy") {
      buyReservations.set(
        order.user_id,
        (buyReservations.get(order.user_id) ?? 0n) + BigInt(order.reserved_cents)
      );
    }
  }

  if (buyReservations.size > 0) {
    const entries: Array<{ accountId: string; amountCents: bigint }> = [];
    for (const [userId, amount] of buyReservations) {
      if (amount === 0n) continue;
      const accounts = await getUserCashAccounts(client, userId);
      const available = accounts.get("available");
      const reserved = accounts.get("reserved");
      if (!available || !reserved) {
        throw new MarketInvariantError(`User ${userId} has no cash accounts`);
      }
      entries.push(
        { accountId: reserved.id, amountCents: -amount },
        { accountId: available.id, amountCents: amount }
      );
    }
    if (entries.length > 0) {
      await postCash(client, context, "order_release", entries);
    }
  }

  const ids = orders.map((order) => order.id);
  await client.query(
    `UPDATE orders
        SET status = 'cancelled',
            reserved_cents = 0,
            reserved_shares = 0,
            cancelled_by = $2,
            cancel_idempotency_key = $3,
            updated_at = now()
      WHERE id = ANY($1::uuid[])`,
    [ids, context.actorId, context.idempotencyKey]
  );

  for (const order of orders) {
    await recordOrderEvent(
      client,
      context,
      market.id,
      order.id,
      eventType,
      relatedOrderId ?? null,
      BigInt(order.remaining_quantity)
    );
  }
}

async function updateOrderFill(
  client: PoolClient,
  order: OrderRow,
  quantity: bigint,
  fillKind: "maker" | "taker"
): Promise<void> {
  const remaining = BigInt(order.remaining_quantity) - quantity;
  const filled = BigInt(order.filled_quantity) + quantity;
  const reservedCents =
    order.side === "buy"
      ? BigInt(order.reserved_cents) -
        quantity * BigInt(order.price_cents + order.fee_buffer_cents)
      : 0n;
  const reservedShares =
    order.side === "sell" ? BigInt(order.reserved_shares) - quantity : 0n;
  const status: OrderStatus =
    remaining === 0n ? "filled" : filled > 0n ? "partially_filled" : "open";

  await client.query(
    `UPDATE orders
        SET filled_quantity = $2,
            remaining_quantity = $3,
            reserved_cents = $4,
            reserved_shares = $5,
            status = $6,
            updated_at = now()
      WHERE id = $1`,
    [
      order.id,
      filled.toString(),
      remaining.toString(),
      reservedCents.toString(),
      reservedShares.toString(),
      status,
    ]
  );

  void fillKind;
}

async function executeFill(
  client: PoolClient,
  context: OperationContext,
  market: MarketContext,
  taker: OrderRow,
  maker: OrderRow,
  kind: "transfer" | "mint",
  quantity: bigint
): Promise<TradeView> {
  const takerPrice = takerPriceForFill(kind, maker.price_cents);
  const makerPrice = maker.price_cents;
  const takerCash =
    kind === "transfer" && taker.side === "sell"
      ? takerPrice * Number(quantity)
      : -takerPrice * Number(quantity);
  const makerCash =
    kind === "transfer" && maker.side === "sell"
      ? makerPrice * Number(quantity)
      : -makerPrice * Number(quantity);

  const releaseEntries: Array<{ accountId: string; amountCents: bigint }> = [];
  for (const order of [taker, maker]) {
    if (order.side !== "buy") continue;
    const accounts = await getUserCashAccounts(client, order.user_id);
    const available = accounts.get("available");
    const reserved = accounts.get("reserved");
    if (!available || !reserved) {
      throw new MarketInvariantError(`User ${order.user_id} has no cash accounts`);
    }
    const amount =
      quantity * BigInt(order.price_cents + order.fee_buffer_cents);
    releaseEntries.push(
      { accountId: reserved.id, amountCents: -amount },
      { accountId: available.id, amountCents: amount }
    );
  }
  if (releaseEntries.length > 0) {
    await postCash(client, context, "order_release", releaseEntries);
  }

  let principalTransactionId: string;
  if (kind === "transfer") {
    const buyerId = taker.side === "buy" ? taker.user_id : maker.user_id;
    const sellerId = taker.side === "sell" ? taker.user_id : maker.user_id;
    const buyer = await getUserCashAccounts(client, buyerId);
    const seller = await getUserCashAccounts(client, sellerId);
    const buyerAvailable = buyer.get("available");
    const sellerAvailable = seller.get("available");
    if (!buyerAvailable || !sellerAvailable) {
      throw new MarketInvariantError("Transfer participant has no available cash account");
    }
    const amount = BigInt(takerPrice) * quantity;
    const principal = await postCash(client, context, "trade_cash", [
      { accountId: buyerAvailable.id, amountCents: -amount },
      { accountId: sellerAvailable.id, amountCents: amount },
    ]);
    principalTransactionId = principal.transactionId;
  } else {
    const takerCashAccount = await getUserCashAccounts(client, taker.user_id);
    const makerCashAccount = await getUserCashAccounts(client, maker.user_id);
    const takerAvailable = takerCashAccount.get("available");
    const makerAvailable = makerCashAccount.get("available");
    if (!takerAvailable || !makerAvailable) {
      throw new MarketInvariantError("Mint participant has no available cash account");
    }
    const total = BigInt(takerPrice) * quantity + BigInt(makerPrice) * quantity;
    const principal = await postCash(client, context, "trade_cash", [
      { accountId: takerAvailable.id, amountCents: -BigInt(takerPrice) * quantity },
      { accountId: makerAvailable.id, amountCents: -BigInt(makerPrice) * quantity },
      { accountId: market.collateralAccountId, amountCents: total },
    ]);
    principalTransactionId = principal.transactionId;
  }

  const fee = takerFeeCents(quantity, takerPrice, taker.fee_bps);
  let feeTransactionId: string | null = null;
  if (fee > 0n) {
    const takerCashAccount = await getUserCashAccounts(client, taker.user_id);
    const takerAvailable = takerCashAccount.get("available");
    if (!takerAvailable) {
      throw new MarketInvariantError("Taker has no available cash account");
    }
    const feeResult = await postCash(client, context, "fee_charge", [
      { accountId: takerAvailable.id, amountCents: -fee },
      { accountId: market.feeAccountId, amountCents: fee },
    ]);
    feeTransactionId = feeResult.transactionId;
  }

  let shareTransactionId: string;
  if (kind === "transfer") {
    const sellerId = taker.side === "sell" ? taker.user_id : maker.user_id;
    const buyerId = taker.side === "buy" ? taker.user_id : maker.user_id;
    const sellerPosition = await getShareAccount(
      client,
      market.id,
      sellerId,
      maker.outcome
    );
    const buyerPosition = await getShareAccount(
      client,
      market.id,
      buyerId,
      maker.outcome
    );
    const shareResult = await postShareWithin(client, {
      actorId: context.actorId,
      idempotencyKey: context.idempotencyKey,
      marketId: market.id,
      txType: "transfer",
      entries: [
        { accountId: sellerPosition.id, amountShares: -quantity },
        { accountId: buyerPosition.id, amountShares: quantity },
      ],
    });
    shareTransactionId = shareResult.transactionId;
  } else {
    const takerPosition = await getShareAccount(
      client,
      market.id,
      taker.user_id,
      taker.outcome
    );
    const makerPosition = await getShareAccount(
      client,
      market.id,
      maker.user_id,
      maker.outcome
    );
    const shareResult = await postShareWithin(client, {
      actorId: context.actorId,
      idempotencyKey: context.idempotencyKey,
      marketId: market.id,
      txType: "mint",
      entries: [
        { accountId: takerPosition.id, amountShares: quantity },
        { accountId: makerPosition.id, amountShares: quantity },
        { accountId: market.issuerYesAccountId, amountShares: -quantity },
        { accountId: market.issuerNoAccountId, amountShares: -quantity },
      ],
    });
    shareTransactionId = shareResult.transactionId;
  }

  const trade = await client.query<{ id: string; created_at: Date }>(
    `INSERT INTO trades
       (market_id, kind, quantity, fee_bps, taker_order_id, maker_order_id,
        principal_transaction_id, share_transaction_id, fee_transaction_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id, created_at`,
    [
      market.id,
      kind,
      quantity.toString(),
      taker.fee_bps,
      taker.id,
      maker.id,
      principalTransactionId,
      shareTransactionId,
      feeTransactionId,
    ]
  );
  const tradeRow = trade.rows[0];
  if (!tradeRow) {
    throw new MarketInvariantError("Trade insert returned no row");
  }

  await client.query(
    `INSERT INTO trade_legs
       (trade_id, order_id, role, side, outcome, price_cents, quantity,
        cash_cents, fee_cents)
     VALUES ($1, $2, 'taker', $3, $4, $5, $6, $7, $8),
            ($1, $9, 'maker', $10, $11, $12, $6, $13, 0)`,
    [
      tradeRow.id,
      taker.id,
      taker.side,
      taker.outcome,
      takerPrice,
      quantity.toString(),
      takerCash.toString(),
      fee.toString(),
      maker.id,
      maker.side,
      maker.outcome,
      makerPrice,
      makerCash.toString(),
    ]
  );

  await updateOrderFill(client, taker, quantity, "taker");
  await updateOrderFill(client, maker, quantity, "maker");

  await recordOrderEvent(
    client,
    context,
    market.id,
    taker.id,
    "filled",
    maker.id,
    quantity
  );
  await recordOrderEvent(
    client,
    context,
    market.id,
    maker.id,
    "filled",
    taker.id,
    quantity
  );

  const legs = await client.query<{
    order_id: string;
    role: "maker" | "taker";
    side: Side;
    outcome: Outcome;
    price_cents: number;
    quantity: string;
    cash_cents: string;
    fee_cents: string;
  }>(
    `SELECT order_id, role, side, outcome, price_cents,
            quantity::text AS quantity,
            cash_cents::text AS cash_cents,
            fee_cents::text AS fee_cents
       FROM trade_legs
      WHERE trade_id = $1
      ORDER BY role`,
    [tradeRow.id]
  );

  return {
    id: tradeRow.id,
    marketId: market.id,
    kind,
    quantity: quantity.toString(),
    feeBps: taker.fee_bps,
    takerOrderId: taker.id,
    makerOrderId: maker.id,
    legs: legs.rows.map((leg) => ({
      orderId: leg.order_id,
      role: leg.role,
      side: leg.side,
      outcome: leg.outcome,
      priceCents: leg.price_cents,
      quantity: leg.quantity,
      cashCents: leg.cash_cents,
      feeCents: leg.fee_cents,
    })),
    createdAt: tradeRow.created_at.toISOString(),
  };
}

async function matchTaker(
  client: PoolClient,
  context: OperationContext,
  market: MarketContext,
  takerId: string,
  selfTradeCancellations: string[]
): Promise<TradeView[]> {
  const trades: TradeView[] = [];
  let taker = await getOrder(client, takerId);

  while (BigInt(taker.remaining_quantity) > 0n) {
    const transfer = await bestTransfer(client, market.id, taker);
    const mint = await bestMint(client, market.id, taker);

    const choice = chooseBestMaker(
      taker as MatchingOrder,
      transfer,
      mint
    );
    if (choice === null) {
      break;
    }
    const maker = choice.maker;
    const kind = choice.kind;

    if (maker.user_id === taker.user_id) {
      await cancelOrderRows(
        client,
        context,
        market,
        [maker],
        "self_trade_cancelled",
        taker.id
      );
      selfTradeCancellations.push(maker.id);
      taker = await getOrder(client, takerId);
      continue;
    }

    const quantity =
      BigInt(taker.remaining_quantity) < BigInt(maker.remaining_quantity)
        ? BigInt(taker.remaining_quantity)
        : BigInt(maker.remaining_quantity);

    const trade = await executeFill(
      client,
      context,
      market,
      taker,
      maker,
      kind,
      quantity
    );
    trades.push(trade);
    taker = await getOrder(client, takerId);
  }

  return trades;
}

function isoTime(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function assertProductType(value: unknown): ProductType {
  if (
    value !== "event_contract" &&
    value !== "sports_contract" &&
    value !== "financial_contract"
  ) {
    throw new ValidationError(
      "productType must be event_contract, sports_contract, or financial_contract"
    );
  }
  return value;
}

function defaultMarketSpec(
  symbol: string,
  overrides: Partial<MarketSpecInput> | undefined
): MarketSpecInput {
  const now = Date.now();
  const closeTime = overrides?.closeTime ?? new Date(now + 24 * 60 * 60 * 1000);
  const closeMillis =
    closeTime instanceof Date ? closeTime.getTime() : Date.parse(closeTime);
  const maxResolutionTime =
    overrides?.maxResolutionTime ??
    new Date(closeMillis + 24 * 60 * 60 * 1000);

  return {
    productType: overrides?.productType ?? "event_contract",
    question: `Will ${symbol} resolve YES?`,
    primarySourceName: "Test primary source",
    primarySourceUrl: "https://example.com/primary",
    fallbackSourceName: "Test fallback source",
    fallbackSourceUrl: "https://example.com/fallback",
    resolutionTimezone: "UTC",
    closeTime,
    tieBreakRule: "Earliest matching trade",
    postponementRule: "Market remains open until the event is resolved",
    cancellationRule: "void_at_price",
    cancellationVoidPriceCents: 50,
    lastTradeFallbackPriceCents: 50,
    maxResolutionTime,
    disputeWindowMinutes: 1,
    disputeDecisionDeadlineMinutes: 4320,
    ...overrides,
  };
}

export async function insertMarketSpec(
  client: PoolClient,
  marketId: string,
  spec: MarketSpecInput
): Promise<void> {
  const productType = assertProductType(spec.productType ?? "event_contract");
  await client.query(
    `INSERT INTO market_specs
       (market_id, product_type, question, primary_source_name,
        primary_source_url, fallback_source_name, fallback_source_url,
        resolution_timezone, close_time, tie_break_rule, postponement_rule,
        cancellation_rule, cancellation_void_price_cents,
        last_trade_fallback_price_cents, max_resolution_time,
        dispute_window_minutes, dispute_decision_deadline_minutes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
             $14, $15, $16, $17)
     ON CONFLICT (market_id) DO UPDATE SET
       product_type = EXCLUDED.product_type,
       question = EXCLUDED.question,
       primary_source_name = EXCLUDED.primary_source_name,
       primary_source_url = EXCLUDED.primary_source_url,
       fallback_source_name = EXCLUDED.fallback_source_name,
       fallback_source_url = EXCLUDED.fallback_source_url,
       resolution_timezone = EXCLUDED.resolution_timezone,
       close_time = EXCLUDED.close_time,
       tie_break_rule = EXCLUDED.tie_break_rule,
       postponement_rule = EXCLUDED.postponement_rule,
       cancellation_rule = EXCLUDED.cancellation_rule,
       cancellation_void_price_cents = EXCLUDED.cancellation_void_price_cents,
       last_trade_fallback_price_cents = EXCLUDED.last_trade_fallback_price_cents,
       max_resolution_time = EXCLUDED.max_resolution_time,
       dispute_window_minutes = EXCLUDED.dispute_window_minutes,
       dispute_decision_deadline_minutes = EXCLUDED.dispute_decision_deadline_minutes,
       updated_at = now()`,
    [
      marketId,
      productType,
      spec.question,
      spec.primarySourceName,
      spec.primarySourceUrl,
      spec.fallbackSourceName,
      spec.fallbackSourceUrl,
      spec.resolutionTimezone,
      isoTime(spec.closeTime),
      spec.tieBreakRule,
      spec.postponementRule,
      spec.cancellationRule,
      spec.cancellationRule === "void_at_price"
        ? (spec.cancellationVoidPriceCents ?? 50)
        : null,
      spec.lastTradeFallbackPriceCents ?? 50,
      isoTime(spec.maxResolutionTime),
      spec.disputeWindowMinutes,
      spec.disputeDecisionDeadlineMinutes ?? 4320,
    ]
  );
}

export async function createMarket(
  pool: Pool,
  input: CreateMarketInput
): Promise<MarketAccounts> {
  if (typeof input.symbol !== "string" || input.symbol.length === 0) {
    throw new ValidationError("symbol must be a non-empty string");
  }
  const feeBps = input.takerFeeBps === undefined ? 700 : assertFeeBps(input.takerFeeBps);
  const status = input.status ?? "open";
  if (status !== "draft" && status !== "open") {
    throw new ValidationError("createMarket supports only draft or open status");
  }
  const actorId = input.actorId ?? MARKET_CREATOR_BOT_ID;
  const visibility = input.visibility ?? "global";
  if (visibility !== "global" && visibility !== "local") {
    throw new ValidationError("visibility must be global or local");
  }
  let countryCode: string | null = null;
  if (visibility === "local") {
    countryCode = normalizeCountryCode(input.countryCode, "countryCode");
  } else if (
    input.countryCode !== undefined &&
    input.countryCode !== null &&
    input.countryCode !== ""
  ) {
    throw new ValidationError("countryCode is only allowed for local markets");
  }
  const spec =
    input.spec === undefined && status === "draft"
      ? null
      : defaultMarketSpec(input.symbol, input.spec);
  const categories =
    input.categories === undefined
      ? undefined
      : parseSlugList(
          input.categories,
          "categories",
          MAX_CATEGORIES_PER_MARKET
        );
  const tags =
    input.tags === undefined
      ? undefined
      : parseSlugList(input.tags, "tags", MAX_TAGS_PER_MARKET);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const creatorRole = await getAdminRole(client, actorId);
    if (creatorRole !== "market_creator" && creatorRole !== "system") {
      throw new AdminRoleRequiredError(
        "Only a market_creator or the system actor may create markets"
      );
    }
    await setAdminContext(client, actorId, "market_creator", "market.create");

    const market = await client.query<{ id: string }>(
      `INSERT INTO markets (symbol, status, taker_fee_bps, visibility, country_code)
       VALUES ($1, 'draft', $2, $3, $4)
       RETURNING id`,
      [input.symbol, feeBps, visibility, countryCode]
    );
    const marketId = market.rows[0]?.id;
    if (!marketId) {
      throw new MarketInvariantError("Market insert returned no row");
    }

    const cash = await client.query<{ id: string; account_type: string }>(
      `INSERT INTO accounts (account_type, market_id)
       VALUES ('market_collateral', $1), ('market_fees', $1)
       RETURNING id, account_type`,
      [marketId]
    );
    const collateral = cash.rows.find((row) => row.account_type === "market_collateral");
    const fees = cash.rows.find((row) => row.account_type === "market_fees");

    const issuers = await client.query<{ id: string; outcome: Outcome }>(
      `INSERT INTO share_accounts (account_type, market_id, outcome)
       VALUES ('market_issuer', $1, 'YES'), ('market_issuer', $1, 'NO')
       RETURNING id, outcome`,
      [marketId]
    );
    const issuerYes = issuers.rows.find((row) => row.outcome === "YES");
    const issuerNo = issuers.rows.find((row) => row.outcome === "NO");

    if (!collateral || !fees || !issuerYes || !issuerNo) {
      throw new MarketInvariantError("Market account creation returned incomplete rows");
    }

    if (spec) {
      await insertMarketSpec(client, marketId, spec);
    }
    await replaceMarketAssignments(client, marketId, { categories, tags });
    if (status === "open") {
      await setAdminContext(client, actorId, "market_creator", "market.open");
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
        payload: { symbol: input.symbol },
      });
    }

    await client.query("COMMIT");
    return {
      marketId,
      collateralAccountId: collateral.id,
      feeAccountId: fees.id,
      issuerYesAccountId: issuerYes.id,
      issuerNoAccountId: issuerNo.id,
    };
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

export async function placeOrder(
  pool: Pool,
  input: PlaceOrderInput
): Promise<{ result: PlaceOrderResult; replayed: boolean }> {
  const actorId = assertUuid(input.actorId, "actorId");
  const marketId = assertUuid(input.marketId, "marketId");
  assertIdempotencyKey(input.idempotencyKey);
  const priceCents = assertPrice(input.priceCents);
  const quantity = assertQuantity(input.quantity);
  const expectedBookVersion = assertBookVersion(input.expectedBookVersion);
  if (input.side !== "buy" && input.side !== "sell") {
    throw new ValidationError("side must be buy or sell");
  }
  if (input.outcome !== "YES" && input.outcome !== "NO") {
    throw new ValidationError("outcome must be YES or NO");
  }

  const operation = await runIdempotentOperation<PlaceOrderResult>(
    pool,
    {
      actorId,
      idempotencyKey: input.idempotencyKey,
      operation: "order.place",
      path: "/v1/orders",
      payload: {
        marketId,
        side: input.side,
        outcome: input.outcome,
        priceCents: priceCents.toString(),
        quantity: quantity.toString(),
        ...(expectedBookVersion === undefined
          ? {}
          : { expectedBookVersion }),
      },
    },
    async (context) => {
      const market = await loadMarketForWrite(context.client, marketId);
      if (expectedBookVersion !== undefined) {
        const book = await context.client.query<{ version: string }>(
          `SELECT COALESCE(version, 0)::text AS version
             FROM market_book_state
            WHERE market_id = $1`,
          [marketId]
        );
        if ((book.rows[0]?.version ?? "0") !== expectedBookVersion) {
          throw new StaleOrderQuoteError();
        }
      }
      if (market.status !== "open") {
        throw new MarketNotOpenError(market.status);
      }
      const deadline = await context.client.query<{ closed: boolean }>(
        `SELECT close_time IS NOT NULL AND close_time <= clock_timestamp() AS closed
           FROM market_specs
          WHERE market_id = $1`,
        [marketId]
      );
      if (deadline.rows[0]?.closed) {
        throw new MarketNotOpenError("closed");
      }

      // This is the authorization gate, not the UI. It shares the order
      // transaction and therefore the same snapshot as reservations, trades,
      // and the ledger writes that follow.
      await assertCanTrade(context.client, {
        actorId,
        marketId,
        locationCountry: input.locationCountry ?? null,
        locationRegion: input.locationRegion ?? null,
        prospectiveNotionalCents: BigInt(priceCents) * quantity,
      });

      const candidates = await crossingOrders(
        context.client,
        marketId,
        input.side,
        input.outcome,
        priceCents
      );
      const participants = [
        actorId,
        ...candidates.map((candidate) => candidate.user_id),
      ];
      await lockOperationAccounts(context.client, marketId, participants);

      const cashAccounts = await getUserCashAccounts(context.client, actorId);
      const available = cashAccounts.get("available");
      const reserved = cashAccounts.get("reserved");
      if (!available || !reserved) {
        throw new MarketInvariantError(`User ${actorId} has no cash accounts`);
      }

      const buffer = feeBufferCents(market.takerFeeBps);
      let reservedCents = 0n;
      let reservedShares = 0n;

      if (input.side === "buy") {
        reservedCents = quantity * BigInt(priceCents + buffer);
        if (BigInt(available.balance_cents) < reservedCents) {
          throw new InsufficientFundsError(available.id);
        }
      } else {
        const position = await getShareAccount(
          context.client,
          marketId,
          actorId,
          input.outcome
        );
        const openSellReserved = await context.client.query<{ reserved: string }>(
          `SELECT COALESCE(SUM(reserved_shares), 0)::text AS reserved
             FROM orders
            WHERE user_id = $1
              AND market_id = $2
              AND side = 'sell'
              AND outcome = $3
              AND status IN ('open', 'partially_filled')`,
          [actorId, marketId, input.outcome]
        );
        const free =
          BigInt(position.balance_shares) -
          BigInt(openSellReserved.rows[0]?.reserved ?? "0");
        if (free < quantity) {
          throw new InsufficientSharesError(position.id);
        }
        reservedShares = quantity;
      }

      const order = await context.client.query<OrderRow>(
        `INSERT INTO orders
           (user_id, market_id, side, outcome, price_cents, quantity,
            remaining_quantity, fee_bps, reserved_cents, reserved_shares,
            status, placement_actor_id, placement_idempotency_key)
         VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8, $9, 'open', $1, $10)
         RETURNING ${ORDER_COLUMNS}`,
        [
          actorId,
          marketId,
          input.side,
          input.outcome,
          priceCents,
          quantity.toString(),
          market.takerFeeBps,
          reservedCents.toString(),
          reservedShares.toString(),
          input.idempotencyKey,
        ]
      );
      const orderRow = order.rows[0];
      if (!orderRow) {
        throw new MarketInvariantError("Order insert returned no row");
      }

      if (input.side === "buy") {
        await postCash(context.client, context, "order_reserve", [
          { accountId: available.id, amountCents: -reservedCents },
          { accountId: reserved.id, amountCents: reservedCents },
        ]);
      }

      await recordOrderEvent(
        context.client,
        context,
        marketId,
        orderRow.id,
        "placed",
        null,
        quantity
      );

      const selfTradeCancellations: string[] = [];
      const trades = await matchTaker(
        context.client,
        context,
        market,
        orderRow.id,
        selfTradeCancellations
      );

      const finalOrder = await getOrder(context.client, orderRow.id);
      return {
        status: 201,
        body: {
          order: orderView(finalOrder),
          trades,
          selfTradeCancellations,
        },
      };
    }
  );

  return { result: operation.body, replayed: operation.replayed };
}

export async function cancelOrder(
  pool: Pool,
  input: CancelOrderInput
): Promise<{ result: CancelOrderResult; replayed: boolean }> {
  const actorId = assertUuid(input.actorId, "actorId");
  const orderId = assertUuid(input.orderId, "orderId");
  assertIdempotencyKey(input.idempotencyKey);

  const operation = await runIdempotentOperation<CancelOrderResult>(
    pool,
    {
      actorId,
      idempotencyKey: input.idempotencyKey,
      operation: "order.cancel",
      path: "/v1/orders/:orderId/cancel",
      payload: { orderId },
    },
    async (context) => {
      const marketLookup = await context.client.query<{ market_id: string }>(
        `SELECT market_id FROM orders WHERE id = $1`,
        [orderId]
      );
      const marketId = marketLookup.rows[0]?.market_id;
      if (!marketId) {
        throw new OrderNotFoundError(orderId);
      }

      const market = await loadMarketForWrite(context.client, marketId);
      await lockOperationAccounts(context.client, marketId, [actorId]);

      const order = await getOrder(context.client, orderId);
      if (order.user_id !== actorId) {
        throw new ValidationError("Only the order owner may cancel this order");
      }
      if (order.status === "filled") {
        throw new OrderNotCancellableError(order.status);
      }
      if (order.status === "cancelled") {
        return {
          status: 200,
          body: { order: orderView(order), cancelled: false },
        };
      }
      if (market.status !== "open" && market.status !== "closed") {
        throw new OrderNotCancellableError(`market ${market.status}`);
      }

      await cancelOrderRows(
        context.client,
        context,
        market,
        [order],
        "cancelled",
        null
      );

      const finalOrder = await getOrder(context.client, orderId);
      return {
        status: 200,
        body: { order: orderView(finalOrder), cancelled: true },
      };
    }
  );

  return { result: operation.body, replayed: operation.replayed };
}

export async function closeMarketWithin(
  client: PoolClient,
  context: OperationContext,
  marketId: string,
  effectiveNow: Date | null = null
): Promise<{ result: CloseMarketResult; changed: boolean }> {
  const market = await loadMarketForWrite(client, marketId);
  if (market.status === "closed") {
    return {
      result: { marketId, status: "closed", cancelledOrderIds: [] },
      changed: false,
    };
  }
  if (market.status === "resolved" || market.status === "voided") {
    throw new MarketAlreadyResolvedError();
  }
  if (market.status !== "open") {
    throw new MarketNotOpenError(market.status);
  }

  const orders = await openOrders(client, marketId);
  const participants = [...new Set(orders.map((order) => order.user_id))];
  await lockOperationAccounts(client, marketId, participants);
  await cancelOrderRows(client, context, market, orders, "cancelled", null);

  await client.query(
    `UPDATE markets
        SET status = 'closed',
            closed_at = COALESCE($2::timestamptz, clock_timestamp()),
            closed_by = $3
      WHERE id = $1`,
    [marketId, effectiveNow ? effectiveNow.toISOString() : null, context.actorId]
  );

  return {
    result: {
      marketId,
      status: "closed",
      cancelledOrderIds: orders.map((order) => order.id),
    },
    changed: true,
  };
}

export async function closeMarket(
  pool: Pool,
  input: CloseMarketInput
): Promise<{ result: CloseMarketResult; replayed: boolean }> {
  const actorId = assertUuid(input.actorId, "actorId");
  const marketId = assertUuid(input.marketId, "marketId");
  assertIdempotencyKey(input.idempotencyKey);

  const operation = await runIdempotentOperation<CloseMarketResult>(
    pool,
    {
      actorId,
      idempotencyKey: input.idempotencyKey,
      operation: "market.close",
      path: "/v1/markets/:marketId/close",
      payload: { marketId },
    },
    async (context) => {
      const role = await getAdminRole(context.client, actorId);
      if (role !== "market_creator" && role !== "system") {
        throw new AdminRoleRequiredError(
          "Only a market_creator or the system actor may close markets"
        );
      }
      await setAdminContext(context.client, actorId, role, "market.close");

      const { result, changed } = await closeMarketWithin(
        context.client,
        context,
        marketId
      );

      if (changed) {
        await appendPublicLog(context.client, {
          marketId,
          eventType: "market_closed",
          actor:
            role === "system"
              ? systemActor()
              : adminActor(actorId, role as Exclude<AdminRole, "system">),
          payload: { trigger: "manual" },
        });
      }

      return { status: 200, body: result };
    }
  );

  return { result: operation.body, replayed: operation.replayed };
}

async function positionsForMarket(
  client: PoolClient,
  marketId: string
): Promise<PositionRow[]> {
  const result = await client.query<PositionRow>(
    `SELECT user_id, outcome, balance_shares::text AS balance_shares
       FROM share_accounts
      WHERE market_id = $1
        AND account_type = 'user_position'
        AND balance_shares > 0
      ORDER BY user_id, outcome`,
    [marketId]
  );
  return result.rows;
}

async function existingSettlement(
  client: PoolClient,
  marketId: string
): Promise<SettlementRow | null> {
  const result = await client.query<SettlementRow>(
    `SELECT market_id, resolution, settlement_price_cents,
            total_pairs::text AS total_pairs,
            total_payout_cents::text AS total_payout_cents,
            payout_transaction_id, burn_transaction_id, created_at
       FROM settlements
      WHERE market_id = $1`,
    [marketId]
  );
  return result.rows[0] ?? null;
}

export async function settleMarketWithin(
  client: PoolClient,
  context: OperationContext,
  input: SettleMarketWithinInput
): Promise<{ result: ResolveMarketResult; changed: boolean }> {
  const market = await loadMarketForWrite(client, input.marketId);
  const existing = await existingSettlement(client, input.marketId);

  if (market.status === "resolved" || market.status === "voided") {
    if (!existing) {
      throw new MarketInvariantError("Resolved market has no settlement row");
    }
    if (
      existing.resolution !== input.resolution ||
      existing.settlement_price_cents !== input.settlementPriceCents
    ) {
      throw new MarketAlreadyResolvedError();
    }
    return {
      result: { settlement: settlementView(existing), cancelledOrderIds: [] },
      changed: false,
    };
  }

  if (input.finalStatus !== "resolved" && input.finalStatus !== "voided") {
    throw new ValidationError("finalStatus must be resolved or voided");
  }

  if (input.finalStatus === "voided") {
    if (
      input.voidSource === undefined ||
      typeof input.voidReason !== "string" ||
      input.voidReason.trim().length === 0
    ) {
      throw new ValidationError("A VOID requires a source and a written reason");
    }

    const allowed =
      input.voidSource === "emergency"
        ? market.status === "open" || market.status === "closed"
        : input.voidSource === "timeout"
          ? market.status === "closed"
          : market.status === "proposed";

    if (!allowed) {
      throw new MarketNotOpenError(market.status);
    }
  } else if (market.status !== "proposed") {
    throw new MarketNotOpenError(market.status);
  }

  if (
    input.resolution !== "YES" &&
    input.resolution !== "NO" &&
    input.resolution !== "VOID"
  ) {
    throw new ValidationError("resolution must be YES, NO, or VOID");
  }

  const expectedPrice =
    input.resolution === "YES"
      ? 100
      : input.resolution === "NO"
        ? 0
        : input.settlementPriceCents;
  if (expectedPrice !== input.settlementPriceCents) {
    throw new ValidationError(
      "YES settles at 100 and NO settles at 0; VOID carries its written price"
    );
  }
  if (
    input.resolution === "VOID" &&
    (!Number.isInteger(input.settlementPriceCents) ||
      input.settlementPriceCents < 1 ||
      input.settlementPriceCents > 99)
  ) {
    throw new ValidationError("VOID settlement price must be an integer in 1..99");
  }

  const price = input.settlementPriceCents;
  const settledAt = input.effectiveNow ?? null;

  if (input.resolution === "VOID") {
    await client.query(
      `INSERT INTO market_voids
         (market_id, source, reason, void_price_cents, actor_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        input.marketId,
        input.voidSource,
        input.voidReason,
        price,
        context.actorId,
      ]
    );
  }

  const orders = await openOrders(client, input.marketId);
  const positions = await positionsForMarket(client, input.marketId);
  const participants = [
    ...new Set([
      ...orders.map((order) => order.user_id),
      ...positions.map((position) => position.user_id),
    ]),
  ];

  await lockOperationAccounts(client, input.marketId, participants);
  await cancelOrderRows(client, context, market, orders, "cancelled", null);

  const currentPositions = await positionsForMarket(client, input.marketId);
  const pairsYes = currentPositions
    .filter((position) => position.outcome === "YES")
    .reduce((sum, position) => sum + BigInt(position.balance_shares), 0n);
  const pairsNo = currentPositions
    .filter((position) => position.outcome === "NO")
    .reduce((sum, position) => sum + BigInt(position.balance_shares), 0n);
  if (pairsYes !== pairsNo) {
    throw new MarketInvariantError(
      `Market ${input.marketId} has ${pairsYes} YES shares but ${pairsNo} NO shares`
    );
  }

  const payouts = new Map<string, bigint>();
  for (const position of currentPositions) {
    const shares = BigInt(position.balance_shares);
    const payout =
      position.outcome === "YES"
        ? shares * BigInt(price)
        : shares * BigInt(100 - price);
    if (payout > 0n) {
      payouts.set(position.user_id, (payouts.get(position.user_id) ?? 0n) + payout);
    }
  }

  const totalPayout = [...payouts.values()].reduce((sum, value) => sum + value, 0n);

  const collateral = await client.query<{ balance_cents: string }>(
    `SELECT balance_cents FROM accounts WHERE id = $1`,
    [market.collateralAccountId]
  );
  const collateralBalance = BigInt(collateral.rows[0]?.balance_cents ?? "0");
  if (collateralBalance !== totalPayout) {
    throw new MarketInvariantError(
      `Market ${input.marketId} collateral ${collateralBalance} does not equal payout ${totalPayout}`
    );
  }

  let payoutTransactionId: string | null = null;
  if (totalPayout > 0n) {
    const entries: Array<{ accountId: string; amountCents: bigint }> = [
      { accountId: market.collateralAccountId, amountCents: -totalPayout },
    ];
    for (const [userId, payout] of payouts) {
      const accounts = await getUserCashAccounts(client, userId);
      const available = accounts.get("available");
      if (!available) {
        throw new MarketInvariantError(`User ${userId} has no available cash account`);
      }
      entries.push({ accountId: available.id, amountCents: payout });
    }
    const txType: LedgerTransactionType =
      input.resolution === "VOID" ? "market_void_refund" : "market_settlement";
    const payoutTx = await postCash(client, context, txType, entries);
    payoutTransactionId = payoutTx.transactionId;
  }

  let burnTransactionId: string | null = null;
  if (pairsYes > 0n) {
    const entries: Array<{ accountId: string; amountShares: bigint }> = [];
    for (const position of currentPositions) {
      const shareAccount = await getShareAccount(
        client,
        input.marketId,
        position.user_id,
        position.outcome
      );
      entries.push({
        accountId: shareAccount.id,
        amountShares: -BigInt(position.balance_shares),
      });
    }
    entries.push(
      { accountId: market.issuerYesAccountId, amountShares: pairsYes },
      { accountId: market.issuerNoAccountId, amountShares: pairsNo }
    );
    const burn = await postShareWithin(client, {
      actorId: context.actorId,
      idempotencyKey: context.idempotencyKey,
      marketId: input.marketId,
      txType: "burn",
      entries,
    });
    burnTransactionId = burn.transactionId;
  }

  const settlement = await client.query<SettlementRow>(
    `INSERT INTO settlements
       (market_id, resolution, settlement_price_cents, actor_id,
        idempotency_actor_id, idempotency_key, payout_transaction_id,
        burn_transaction_id, total_pairs, total_payout_cents)
     VALUES ($1, $2, $3, $4, $4, $5, $6, $7, $8, $9)
     RETURNING market_id, resolution, settlement_price_cents,
               total_pairs::text AS total_pairs,
               total_payout_cents::text AS total_payout_cents,
               payout_transaction_id, burn_transaction_id, created_at`,
    [
      input.marketId,
      input.resolution,
      price,
      context.actorId,
      context.idempotencyKey,
      payoutTransactionId,
      burnTransactionId,
      pairsYes.toString(),
      totalPayout.toString(),
    ]
  );
  const settlementRow = settlement.rows[0];
  if (!settlementRow) {
    throw new MarketInvariantError("Settlement insert returned no row");
  }

  await client.query(
    `UPDATE markets
        SET status = $2::market_status,
            resolution = $3::market_resolution,
            resolved_at = COALESCE($4::timestamptz, clock_timestamp()),
            resolved_by = $5::uuid,
            voided_at = CASE WHEN $2::market_status = 'voided' THEN COALESCE($4::timestamptz, clock_timestamp()) END,
            voided_by = CASE WHEN $2::market_status = 'voided' THEN $5::uuid END
      WHERE id = $1`,
    [
      input.marketId,
      input.finalStatus,
      input.resolution,
      settledAt ? settledAt.toISOString() : null,
      context.actorId,
    ]
  );

  return {
    result: {
      settlement: settlementView(settlementRow),
      cancelledOrderIds: orders.map((order) => order.id),
    },
    changed: true,
  };
}

export interface OrderBookLevel {
  priceCents: number;
  quantity: string;
}

export interface OrderBook {
  marketId: string;
  bids: Record<Outcome, OrderBookLevel[]>;
  asks: Record<Outcome, OrderBookLevel[]>;
}

export async function getOrderBook(pool: Pool, marketId: string): Promise<OrderBook> {
  const id = assertUuid(marketId, "marketId");
  const result = await pool.query<{
    side: Side;
    outcome: Outcome;
    price_cents: number;
    quantity: string;
  }>(
    `SELECT side, outcome, price_cents,
            SUM(remaining_quantity)::text AS quantity
       FROM orders
      WHERE market_id = $1
        AND status IN ('open', 'partially_filled')
      GROUP BY side, outcome, price_cents
      ORDER BY outcome, side, price_cents`,
    [id]
  );

  const book: OrderBook = {
    marketId: id,
    bids: { YES: [], NO: [] },
    asks: { YES: [], NO: [] },
  };

  for (const row of result.rows) {
    const level = { priceCents: row.price_cents, quantity: row.quantity };
    if (row.side === "buy") book.bids[row.outcome].push(level);
    else book.asks[row.outcome].push(level);
  }

  for (const outcome of ["YES", "NO"] as const) {
    book.bids[outcome].sort((a, b) => b.priceCents - a.priceCents);
    book.asks[outcome].sort((a, b) => a.priceCents - b.priceCents);
    // M5 read contract: at most 20 levels on each side.
    book.bids[outcome] = book.bids[outcome].slice(0, 20);
    book.asks[outcome] = book.asks[outcome].slice(0, 20);
  }

  return book;
}

export interface PositionView {
  userId: string;
  marketId: string;
  outcome: Outcome;
  shares: string;
}

export interface UserPositionsPage {
  positions: PositionView[];
  nextCursor: string | null;
}

export interface UserOpenOrdersPage {
  orders: OrderView[];
  nextCursor: string | null;
}

export interface UserReadOptions {
  limit?: number;
  cursor?: string | null;
}

export async function getPositions(
  pool: Pool,
  marketId: string,
  userId?: string
): Promise<PositionView[]> {
  const id = assertUuid(marketId, "marketId");
  const params: string[] = [id];
  let userFilter = "";
  if (userId !== undefined) {
    params.push(assertUuid(userId, "userId"));
    userFilter = " AND user_id = $2";
  }

  const result = await pool.query<{
    user_id: string;
    outcome: Outcome;
    balance_shares: string;
  }>(
    `SELECT user_id, outcome, balance_shares::text AS balance_shares
       FROM share_accounts
      WHERE market_id = $1
        AND account_type = 'user_position'
        AND balance_shares > 0${userFilter}
      ORDER BY user_id, outcome`,
    params
  );

  return result.rows.map((row) => ({
    userId: row.user_id,
    marketId: id,
    outcome: row.outcome,
    shares: row.balance_shares,
  }));
}

export async function getUserPositions(
  pool: Pool,
  userId: string,
  visibleMarketIds: readonly string[],
  options: UserReadOptions = {}
): Promise<UserPositionsPage> {
  const actorId = assertUuid(userId, "userId");
  const marketIds = [...new Set(visibleMarketIds.map((id) => assertUuid(id, "marketId")))].sort();
  const limit = limitFrom(options.limit, 100, 500);
  const sort = "user-positions";
  const hash = filterHash({ userId: actorId, marketIds });
  const cursor =
    options.cursor === undefined || options.cursor === null
      ? null
      : decodeCursor(options.cursor, sort, hash, ["uuid", "string"]);
  const afterMarketId = cursor?.k[0] ?? null;
  const afterOutcome = cursor?.k[1] ?? null;
  if (
    cursor !== null &&
    (typeof afterMarketId !== "string" ||
      (afterOutcome !== "YES" && afterOutcome !== "NO"))
  ) {
    throw new InvalidCursorError();
  }

  const result = await pool.query<{
    user_id: string;
    market_id: string;
    outcome: Outcome;
    balance_shares: string;
  }>(
    `SELECT user_id, market_id, outcome, balance_shares::text AS balance_shares
       FROM share_accounts
      WHERE user_id = $1
        AND market_id = ANY($2::uuid[])
        AND account_type = 'user_position'
        AND balance_shares <> 0
        AND (
          $3::uuid IS NULL
          OR market_id > $3::uuid
          OR (market_id = $3::uuid AND outcome > $4::outcome)
        )
      ORDER BY market_id, outcome
      LIMIT $5`,
    [actorId, marketIds, afterMarketId, afterOutcome, limit + 1]
  );
  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    positions: pageRows.map((row) => ({
      userId: row.user_id,
      marketId: row.market_id,
      outcome: row.outcome,
      shares: row.balance_shares,
    })),
    nextCursor:
      hasMore && last
        ? encodeCursor(sort, hash, [last.market_id, last.outcome])
        : null,
  };
}

export async function getUserOpenOrders(
  pool: Pool,
  userId: string,
  visibleMarketIds: readonly string[],
  options: UserReadOptions = {}
): Promise<UserOpenOrdersPage> {
  const actorId = assertUuid(userId, "userId");
  const marketIds = [...new Set(visibleMarketIds.map((id) => assertUuid(id, "marketId")))].sort();
  const limit = limitFrom(options.limit, 100, 500);
  const sort = "user-open-orders";
  const hash = filterHash({ userId: actorId, marketIds });
  const cursor =
    options.cursor === undefined || options.cursor === null
      ? null
      : decodeCursor(options.cursor, sort, hash, ["integer-string"]);
  const afterSequence = cursor?.k[0] ?? null;
  if (cursor !== null && typeof afterSequence !== "string") {
    throw new InvalidCursorError();
  }

  const result = await pool.query<OrderRow>(
    `SELECT ${ORDER_COLUMNS}
       FROM orders
      WHERE user_id = $1
        AND market_id = ANY($2::uuid[])
        AND status IN ('open', 'partially_filled')
        AND ($3::bigint IS NULL OR sequence < $3::bigint)
      ORDER BY sequence DESC
      LIMIT $4`,
    [actorId, marketIds, afterSequence, limit + 1]
  );
  const hasMore = result.rows.length > limit;
  const pageRows = result.rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  return {
    orders: pageRows.map(orderView),
    nextCursor:
      hasMore && last
        ? encodeCursor(sort, hash, [last.sequence])
        : null,
  };
}

export interface TradesPage {
  trades: TradeView[];
  nextCursor: string | null;
}

export interface GetTradesOptions {
  limit?: number;
  cursor?: string | null;
}

/**
 * One trade page plus one legs query, regardless of the page size.
 */
export async function getTradesPage(
  pool: Pool,
  marketId: string,
  options: GetTradesOptions = {}
): Promise<TradesPage> {
  const id = assertUuid(marketId, "marketId");
  const limit = limitFrom(options.limit, 100, 500);
  const sort = "trades";
  const hash = filterHash({ marketId: id, sort });
  const cursor =
    options.cursor === undefined || options.cursor === null
      ? null
      : decodeCursor(options.cursor, sort, hash, ["timestamp", "uuid"]);
  const afterCreatedAt =
    cursor === null ? null : (cursor.k[0] as string | null);
  const afterId = cursor === null ? null : (cursor.k[1] as string | null);
  if (cursor !== null && (afterCreatedAt === null || afterId === null)) {
    throw new InvalidCursorError();
  }

  const trades = await pool.query<{
    id: string;
    market_id: string;
    kind: "transfer" | "mint";
    quantity: string;
    fee_bps: number;
    taker_order_id: string;
    maker_order_id: string;
    created_at: Date;
  }>(
    `SELECT id, market_id, kind, quantity::text AS quantity, fee_bps,
            taker_order_id, maker_order_id, created_at
       FROM trades
      WHERE market_id = $1
        AND ($2::timestamptz IS NULL
             OR (date_trunc('milliseconds', created_at), id)
                > ($2::timestamptz, $3::uuid))
      ORDER BY date_trunc('milliseconds', created_at), id
      LIMIT $4`,
    [id, afterCreatedAt, afterId, limit + 1]
  );

  const pageRows = trades.rows.slice(0, limit);
  const hasMore = trades.rows.length > limit;
  const nextCursor =
    hasMore && pageRows.length > 0
      ? encodeCursor(sort, hash, [
          pageRows[pageRows.length - 1].created_at.toISOString(),
          pageRows[pageRows.length - 1].id,
        ])
      : null;

  if (pageRows.length === 0) {
    return { trades: [], nextCursor: null };
  }

  const legs = await pool.query<{
    trade_id: string;
    order_id: string;
    role: "maker" | "taker";
    side: Side;
    outcome: Outcome;
    price_cents: number;
    quantity: string;
    cash_cents: string;
    fee_cents: string;
  }>(
    `SELECT trade_id, order_id, role, side, outcome, price_cents,
            quantity::text AS quantity,
            cash_cents::text AS cash_cents,
            fee_cents::text AS fee_cents
       FROM trade_legs
      WHERE trade_id = ANY($1::uuid[])
      ORDER BY trade_id, role`,
    [pageRows.map((trade) => trade.id)]
  );
  const legsByTrade = new Map<string, TradeLegView[]>();
  for (const leg of legs.rows) {
    const list = legsByTrade.get(leg.trade_id) ?? [];
    list.push({
      orderId: leg.order_id,
      role: leg.role,
      side: leg.side,
      outcome: leg.outcome,
      priceCents: leg.price_cents,
      quantity: leg.quantity,
      cashCents: leg.cash_cents,
      feeCents: leg.fee_cents,
    });
    legsByTrade.set(leg.trade_id, list);
  }

  return {
    trades: pageRows.map((trade) => ({
      id: trade.id,
      marketId: trade.market_id,
      kind: trade.kind,
      quantity: trade.quantity,
      feeBps: trade.fee_bps,
      takerOrderId: trade.taker_order_id,
      makerOrderId: trade.maker_order_id,
      legs: legsByTrade.get(trade.id) ?? [],
      createdAt: trade.created_at.toISOString(),
    })),
    nextCursor,
  };
}

export async function getTrades(pool: Pool, marketId: string): Promise<TradeView[]> {
  const page = await getTradesPage(pool, marketId, { limit: 500 });
  return page.trades;
}
