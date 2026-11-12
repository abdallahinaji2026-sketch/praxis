import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { postLedgerTransaction } from "../src/ledger.js";
import { SYSTEM_FAUCET_ACCOUNT_ID, SYSTEM_USER_ID, createUser, type TestUser } from "./helpers.js";

/**
 * Create `count` users with the standard available/reserved cash accounts and
 * fund them with one faucet transaction. One ledger transaction keeps setup
 * fast even for the settlement scale test.
 */
export async function createFundedUsers(
  ownerPool: Pool,
  appPool: Pool,
  count: number,
  cashEach: bigint
): Promise<TestUser[]> {
  const users: TestUser[] = [];
  for (let index = 0; index < count; index += 1) {
    users.push(await createUser(ownerPool));
  }

  const entries = [
    { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -cashEach * BigInt(count) },
    ...users.map((user) => ({
      accountId: user.availableAccountId,
      amountCents: cashEach,
    })),
  ];

  await postLedgerTransaction(appPool, {
    actorId: SYSTEM_USER_ID,
    idempotencyKey: randomUUID(),
    operation: "tests.fund-users",
    path: "/tests/fund-users",
    txType: "faucet_grant",
    currency: "PLAY",
    entries,
  });

  return users;
}

export interface DbOrderState {
  sequence: number;
  userId: string;
  side: "buy" | "sell";
  outcome: "YES" | "NO";
  price: number;
  quantity: string;
  filled: string;
  remaining: string;
  feeBps: number;
  feeBuffer: number;
  reservedCents: string;
  reservedShares: string;
  status: string;
}

export interface DbTradeState {
  kind: "transfer" | "mint";
  quantity: string;
  takerSequence: number;
  makerSequence: number;
  takerPrice: number;
  makerPrice: number;
  fee: string;
}

export interface DbUserState {
  id: string;
  available: string;
  reserved: string;
  yes: string;
  no: string;
}

export interface DbSelfTradeEvent {
  orderSequence: number;
  relatedSequence: number | null;
  quantity: string | null;
}

export interface DbMarketSnapshot {
  users: DbUserState[];
  orders: DbOrderState[];
  trades: DbTradeState[];
  selfTradeEvents: DbSelfTradeEvent[];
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

interface OrderRow {
  id: string;
  sequence: string;
  user_id: string;
  side: "buy" | "sell";
  outcome: "YES" | "NO";
  price_cents: number;
  quantity: string;
  filled_quantity: string;
  remaining_quantity: string;
  fee_bps: number;
  fee_buffer_cents: number;
  reserved_cents: string;
  reserved_shares: string;
  status: string;
}

/**
 * Read the observable M2 state in a canonical form. Order sequences are
 * remapped to 1..n within this market so the snapshot is independent of other
 * markets that share the database.
 */
export async function snapshotMarket(
  pool: Pool,
  marketId: string,
  userIds: readonly string[]
): Promise<DbMarketSnapshot> {
  const orderRows = await pool.query<OrderRow>(
    `SELECT id, sequence, user_id, side, outcome,
            price_cents, quantity::text AS quantity,
            filled_quantity::text AS filled_quantity,
            remaining_quantity::text AS remaining_quantity,
            fee_bps, fee_buffer_cents,
            reserved_cents::text AS reserved_cents,
            reserved_shares::text AS reserved_shares,
            status
       FROM orders
      WHERE market_id = $1
      ORDER BY sequence`,
    [marketId]
  );

  const sequenceByOrderId = new Map<string, number>();
  orderRows.rows.forEach((row, index) => {
    sequenceByOrderId.set(row.id, index + 1);
  });

  const orders: DbOrderState[] = orderRows.rows.map((row) => ({
    sequence: sequenceByOrderId.get(row.id) as number,
    userId: row.user_id,
    side: row.side,
    outcome: row.outcome,
    price: row.price_cents,
    quantity: row.quantity,
    filled: row.filled_quantity,
    remaining: row.remaining_quantity,
    feeBps: row.fee_bps,
    feeBuffer: row.fee_buffer_cents,
    reservedCents: row.reserved_cents,
    reservedShares: row.reserved_shares,
    status: row.status,
  }));

  const userRows = await pool.query<{
    id: string;
    available: string;
    reserved: string;
    yes: string;
    no: string;
  }>(
    `SELECT u.id,
            COALESCE(ca.balance_cents, 0)::text AS available,
            COALESCE(cr.balance_cents, 0)::text AS reserved,
            COALESCE(sy.balance_shares, 0)::text AS yes,
            COALESCE(sn.balance_shares, 0)::text AS no
       FROM users u
       LEFT JOIN accounts ca
         ON ca.user_id = u.id AND ca.account_type = 'user_cash_available'
       LEFT JOIN accounts cr
         ON cr.user_id = u.id AND cr.account_type = 'user_cash_reserved'
       LEFT JOIN share_accounts sy
         ON sy.user_id = u.id AND sy.market_id = $1
        AND sy.outcome = 'YES' AND sy.account_type = 'user_position'
       LEFT JOIN share_accounts sn
         ON sn.user_id = u.id AND sn.market_id = $1
        AND sn.outcome = 'NO' AND sn.account_type = 'user_position'
      WHERE u.id = ANY($2::uuid[])
      ORDER BY u.id`,
    [marketId, userIds]
  );

  const tradeRows = await pool.query<{
    id: string;
    kind: "transfer" | "mint";
    quantity: string;
    taker_order_id: string;
    maker_order_id: string;
  }>(
    `SELECT id, kind, quantity::text AS quantity, taker_order_id, maker_order_id
       FROM trades
      WHERE market_id = $1`,
    [marketId]
  );

  const legs = await pool.query<{
    trade_id: string;
    role: "maker" | "taker";
    price_cents: number;
    fee_cents: string;
  }>(
    `SELECT tl.trade_id, tl.role, tl.price_cents, tl.fee_cents::text AS fee_cents
       FROM trade_legs tl
       JOIN trades t ON t.id = tl.trade_id
      WHERE t.market_id = $1`,
    [marketId]
  );

  const legByTradeRole = new Map<string, { price: number; fee: string }>();
  for (const leg of legs.rows) {
    legByTradeRole.set(`${leg.trade_id}:${leg.role}`, {
      price: leg.price_cents,
      fee: leg.fee_cents,
    });
  }

  const trades: DbTradeState[] = tradeRows.rows.map((row) => {
    const taker = legByTradeRole.get(`${row.id}:taker`);
    const maker = legByTradeRole.get(`${row.id}:maker`);
    if (!taker || !maker) {
      throw new Error(`Trade ${row.id} is missing a leg`);
    }
    return {
      kind: row.kind,
      quantity: row.quantity,
      takerSequence: sequenceByOrderId.get(row.taker_order_id) as number,
      makerSequence: sequenceByOrderId.get(row.maker_order_id) as number,
      takerPrice: taker.price,
      makerPrice: maker.price,
      fee: taker.fee,
    };
  });

  trades.sort((a, b) =>
    a.takerSequence - b.takerSequence || a.makerSequence - b.makerSequence
  );

  const eventRows = await pool.query<{
    order_id: string;
    related_order_id: string | null;
    quantity: string | null;
  }>(
    `SELECT order_id, related_order_id, quantity::text AS quantity
       FROM order_events
      WHERE market_id = $1 AND event_type = 'self_trade_cancelled'
      ORDER BY id`,
    [marketId]
  );

  const selfTradeEvents: DbSelfTradeEvent[] = eventRows.rows.map((row) => ({
    orderSequence: sequenceByOrderId.get(row.order_id) as number,
    relatedSequence: row.related_order_id
      ? (sequenceByOrderId.get(row.related_order_id) as number)
      : null,
    quantity: row.quantity,
  }));

  const market = await pool.query<{ status: string }>(
    "SELECT status::text AS status FROM markets WHERE id = $1",
    [marketId]
  );

  const totals = await pool.query<{ collateral: string; fees: string }>(
    `SELECT COALESCE(SUM(balance_cents) FILTER (
                WHERE account_type = 'market_collateral'), 0)::text AS collateral,
            COALESCE(SUM(balance_cents) FILTER (
                WHERE account_type = 'market_fees'), 0)::text AS fees
       FROM accounts
      WHERE market_id = $1`,
    [marketId]
  );

  const settlement = await pool.query<{
    resolution: string;
    settlement_price_cents: number;
    total_pairs: string;
    total_payout_cents: string;
  }>(
    `SELECT resolution::text AS resolution, settlement_price_cents,
            total_pairs::text AS total_pairs,
            total_payout_cents::text AS total_payout_cents
       FROM settlements
      WHERE market_id = $1`,
    [marketId]
  );

  const totalsRow = totals.rows[0];
  const settlementRow = settlement.rows[0];

  return {
    users: userRows.rows,
    orders,
    trades,
    selfTradeEvents,
    collateral: totalsRow?.collateral ?? "0",
    fees: totalsRow?.fees ?? "0",
    status: market.rows[0]?.status ?? "missing",
    settlement: settlementRow
      ? {
          resolution: settlementRow.resolution,
          settlementPrice: settlementRow.settlement_price_cents,
          totalPairs: settlementRow.total_pairs,
          totalPayout: settlementRow.total_payout_cents,
        }
      : null,
  };
}
