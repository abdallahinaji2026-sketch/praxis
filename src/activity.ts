import type { Pool } from "pg";

export type PlayActivityKind =
  | "grant"
  | "order"
  | "fill"
  | "settlement";

export interface PlayActivityItem {
  id: string;
  kind: PlayActivityKind;
  label: string;
  amountCents: string | null;
  quantity: string | null;
  side: string | null;
  outcome: string | null;
  priceCents: number | null;
  marketSymbol: string | null;
  createdAt: string;
}

interface ActivityRow {
  id: string;
  kind: PlayActivityKind;
  label: string;
  amount_cents: string | null;
  quantity: string | null;
  side: string | null;
  outcome: string | null;
  price_cents: number | null;
  market_symbol: string | null;
  created_at: Date;
}

export async function getUserPlayActivity(
  pool: Pool,
  userId: string
): Promise<{ items: PlayActivityItem[] }> {
  const result = await pool.query<ActivityRow>(
    `SELECT id, kind, label, amount_cents, quantity, side, outcome,
            price_cents, market_symbol, created_at
       FROM (
         SELECT ledger_tx.id::text AS id,
                'grant'::text AS kind,
                'PLAY grant'::text AS label,
                SUM(entry.amount_cents)::text AS amount_cents,
                NULL::text AS quantity,
                NULL::text AS side,
                NULL::text AS outcome,
                NULL::integer AS price_cents,
                NULL::text AS market_symbol,
                ledger_tx.created_at
           FROM ledger_transactions ledger_tx
           JOIN ledger_entries entry ON entry.transaction_id = ledger_tx.id
           JOIN accounts acct ON acct.id = entry.account_id
          WHERE acct.user_id = $1
            AND acct.account_type = 'user_cash_available'
            AND ledger_tx.tx_type = 'faucet_grant'
          GROUP BY ledger_tx.id

         UNION ALL

         SELECT order_event.id::text,
                'order'::text,
                CASE order_event.event_type
                  WHEN 'placed' THEN 'Order placed'
                  WHEN 'cancelled' THEN 'Order cancelled'
                  ELSE 'Order cancelled to prevent self-trading'
                END::text,
                NULL::text,
                order_event.quantity::text,
                orders.side::text,
                orders.outcome::text,
                orders.price_cents::integer,
                markets.symbol::text,
                order_event.created_at
           FROM order_events order_event
           JOIN orders ON orders.id = order_event.order_id
           JOIN markets ON markets.id = order_event.market_id
          WHERE orders.user_id = $1
            AND order_event.event_type IN ('placed', 'cancelled', 'self_trade_cancelled')

         UNION ALL

         SELECT (trade.id::text || ':' || leg.order_id::text),
                'fill'::text,
                (initcap(leg.side::text) || ' ' || leg.outcome::text || ' filled')::text,
                leg.cash_cents::text,
                leg.quantity::text,
                leg.side::text,
                leg.outcome::text,
                leg.price_cents::integer,
                markets.symbol::text,
                trade.created_at
           FROM trades trade
           JOIN trade_legs leg ON leg.trade_id = trade.id
           JOIN orders ON orders.id = leg.order_id
           JOIN markets ON markets.id = trade.market_id
          WHERE orders.user_id = $1

         UNION ALL

         SELECT (settlement.market_id::text || ':settlement'),
                'settlement'::text,
                ('Market settled ' || settlement.resolution::text)::text,
                COALESCE((
                  SELECT SUM(entry.amount_cents)::text
                    FROM ledger_entries entry
                    JOIN accounts acct ON acct.id = entry.account_id
                   WHERE entry.transaction_id = settlement.payout_transaction_id
                     AND acct.user_id = $1
                     AND acct.account_type IN (
                       'user_cash_available',
                       'user_cash_reserved'
                     )
                ), '0')::text,
                NULL::text,
                NULL::text,
                NULL::text,
                NULL::integer,
                markets.symbol::text,
                settlement.created_at
           FROM settlements settlement
           JOIN markets ON markets.id = settlement.market_id
          WHERE EXISTS (
            SELECT 1
              FROM share_accounts share_position
             WHERE share_position.user_id = $1
               AND share_position.market_id = settlement.market_id
               AND share_position.account_type = 'user_position'
          )
       ) activity
      ORDER BY created_at DESC, id DESC
      LIMIT 100`,
    [userId]
  );

  return {
    items: result.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      label: row.label,
      amountCents: row.amount_cents,
      quantity: row.quantity,
      side: row.side,
      outcome: row.outcome,
      priceCents: row.price_cents,
      marketSymbol: row.market_symbol,
      createdAt: row.created_at.toISOString(),
    })),
  };
}
