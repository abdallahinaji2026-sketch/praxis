import type { Pool } from "pg";

export interface MismatchedAccount {
  accountId: string;
  storedBalanceCents: string;
  computedBalanceCents: string;
}

export interface InvalidTransaction {
  transactionId: string;
  entryCount: number;
  sumCents: string;
}

export interface MismatchedShareAccount {
  accountId: string;
  storedShares: string;
  computedShares: string;
}

export interface InvalidShareTransaction {
  transactionId: string;
  entryCount: number;
  sumShares: string;
}

export interface MarketCollateralMismatch {
  marketId: string;
  collateralCents: string;
  expectedCollateralCents: string;
  yesPairs: string;
  noPairs: string;
  issuerYes: string;
  issuerNo: string;
}

export interface ReservationMismatch {
  userId: string;
  storedReservedCents: string;
  expectedReservedCents: string;
}

export interface ShareReservationMismatch {
  userId: string;
  marketId: string;
  outcome: string;
  reservedShares: string;
  positionShares: string;
}

export interface SettlementMismatch {
  marketId: string;
  status: string;
  collateralCents: string;
  positions: string;
  openOrders: number;
  totalPairs: string;
  totalPayoutCents: string;
}

export interface BookViolation {
  marketId: string;
  reason: string;
}

export interface ReconciliationReport {
  ok: boolean;
  checkedAt: string;
  accountsChecked: number;
  entriesChecked: number;
  transactionsChecked: number;
  shareAccountsChecked: number;
  shareEntriesChecked: number;
  shareTransactionsChecked: number;
  ordersChecked: number;
  tradesChecked: number;
  settlementsChecked: number;
  mismatchedAccounts: MismatchedAccount[];
  invalidTransactions: InvalidTransaction[];
  transactionsWithoutIdempotency: string[];
  mismatchedShareAccounts: MismatchedShareAccount[];
  invalidShareTransactions: InvalidShareTransaction[];
  shareTransactionsWithoutIdempotency: string[];
  marketCollateralMismatches: MarketCollateralMismatch[];
  reservationMismatches: ReservationMismatch[];
  shareReservationMismatches: ShareReservationMismatch[];
  settlementMismatches: SettlementMismatch[];
  bookViolations: BookViolation[];
}

/**
 * Recompute every cached balance from the immutable entries and compare it
 * with the incrementally maintained value. This also recomputes the share
 * ledger, market collateral, order reservations, settlement close-out, and
 * the public order-book shape. It is deliberately a full scan, not the
 * hot-path update.
 */
export async function reconcile(pool: Pool): Promise<ReconciliationReport> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");

    const counts = await client.query<{
      accounts: string;
      entries: string;
      transactions: string;
      share_accounts: string;
      share_entries: string;
      share_transactions: string;
      orders: string;
      trades: string;
      settlements: string;
    }>(`
      SELECT
        (SELECT COUNT(*) FROM accounts) AS accounts,
        (SELECT COUNT(*) FROM ledger_entries) AS entries,
        (SELECT COUNT(*) FROM ledger_transactions) AS transactions,
        (SELECT COUNT(*) FROM share_accounts) AS share_accounts,
        (SELECT COUNT(*) FROM share_entries) AS share_entries,
        (SELECT COUNT(*) FROM share_transactions) AS share_transactions,
        (SELECT COUNT(*) FROM orders) AS orders,
        (SELECT COUNT(*) FROM trades) AS trades,
        (SELECT COUNT(*) FROM settlements) AS settlements
    `);

    const mismatches = await client.query<{
      id: string;
      balance_cents: string;
      computed_balance_cents: string;
    }>(`
      WITH totals AS (
        SELECT account_id, SUM(amount_cents) AS total
          FROM ledger_entries
         GROUP BY account_id
      )
      SELECT a.id,
             a.balance_cents,
             COALESCE(t.total, 0)::text AS computed_balance_cents
        FROM accounts a
        LEFT JOIN totals t ON t.account_id = a.id
       WHERE a.balance_cents <> COALESCE(t.total, 0)
       ORDER BY a.id
    `);

    const invalidTransactions = await client.query<{
      id: string;
      entry_count: number;
      sum_cents: string;
    }>(`
      SELECT t.id,
             COUNT(e.id)::int AS entry_count,
             COALESCE(SUM(e.amount_cents), 0)::text AS sum_cents
        FROM ledger_transactions t
        LEFT JOIN ledger_entries e ON e.transaction_id = t.id
       GROUP BY t.id
      HAVING COUNT(e.id) < 2 OR COALESCE(SUM(e.amount_cents), 0) <> 0
       ORDER BY t.id
    `);

    const withoutIdempotency = await client.query<{ id: string }>(`
      SELECT t.id
        FROM ledger_transactions t
       WHERE NOT EXISTS (
             SELECT 1
               FROM transaction_idempotency ti
               JOIN idempotency_keys i
                 ON i.actor_id = ti.actor_id
                AND i.idempotency_key = ti.idempotency_key
              WHERE ti.transaction_kind = 'cash'
                AND ti.transaction_id = t.id
                AND i.completed_at IS NOT NULL
       )
       ORDER BY t.id
    `);

    const mismatchedShareAccounts = await client.query<{
      id: string;
      balance_shares: string;
      computed_shares: string;
    }>(`
      WITH totals AS (
        SELECT account_id, SUM(amount_shares) AS total
          FROM share_entries
         GROUP BY account_id
      )
      SELECT a.id,
             a.balance_shares,
             COALESCE(t.total, 0)::text AS computed_shares
        FROM share_accounts a
        LEFT JOIN totals t ON t.account_id = a.id
       WHERE a.balance_shares <> COALESCE(t.total, 0)
       ORDER BY a.id
    `);

    const invalidShareTransactions = await client.query<{
      id: string;
      entry_count: number;
      sum_shares: string;
    }>(`
      SELECT t.id,
             COUNT(e.id)::int AS entry_count,
             COALESCE(SUM(e.amount_shares), 0)::text AS sum_shares
        FROM share_transactions t
        LEFT JOIN share_entries e ON e.transaction_id = t.id
       GROUP BY t.id
      HAVING COUNT(e.id) < 2 OR COALESCE(SUM(e.amount_shares), 0) <> 0
       ORDER BY t.id
    `);

    const shareWithoutIdempotency = await client.query<{ id: string }>(`
      SELECT t.id
        FROM share_transactions t
       WHERE NOT EXISTS (
             SELECT 1
               FROM transaction_idempotency ti
               JOIN idempotency_keys i
                 ON i.actor_id = ti.actor_id
                AND i.idempotency_key = ti.idempotency_key
              WHERE ti.transaction_kind = 'share'
                AND ti.transaction_id = t.id
                AND i.completed_at IS NOT NULL
       )
       ORDER BY t.id
    `);

    const collateralMismatches = await client.query<{
      market_id: string;
      collateral_cents: string;
      yes_pairs: string;
      no_pairs: string;
      issuer_yes: string;
      issuer_no: string;
    }>(`
      WITH share_totals AS (
        SELECT market_id,
               COALESCE(SUM(balance_shares) FILTER (
                   WHERE account_type = 'user_position' AND outcome = 'YES'), 0) AS yes_pairs,
               COALESCE(SUM(balance_shares) FILTER (
                   WHERE account_type = 'user_position' AND outcome = 'NO'), 0) AS no_pairs,
               COALESCE(SUM(balance_shares) FILTER (
                   WHERE account_type = 'market_issuer' AND outcome = 'YES'), 0) AS issuer_yes,
               COALESCE(SUM(balance_shares) FILTER (
                   WHERE account_type = 'market_issuer' AND outcome = 'NO'), 0) AS issuer_no
          FROM share_accounts
         GROUP BY market_id
      ),
      cash_totals AS (
        SELECT market_id, COALESCE(SUM(balance_cents), 0) AS collateral
          FROM accounts
         WHERE account_type = 'market_collateral'
         GROUP BY market_id
      )
      SELECT m.id AS market_id,
             COALESCE(c.collateral, 0)::text AS collateral_cents,
             COALESCE(s.yes_pairs, 0)::text AS yes_pairs,
             COALESCE(s.no_pairs, 0)::text AS no_pairs,
             COALESCE(s.issuer_yes, 0)::text AS issuer_yes,
             COALESCE(s.issuer_no, 0)::text AS issuer_no
        FROM markets m
        LEFT JOIN share_totals s ON s.market_id = m.id
        LEFT JOIN cash_totals c ON c.market_id = m.id
       WHERE COALESCE(s.yes_pairs, 0) <> COALESCE(s.no_pairs, 0)
          OR COALESCE(c.collateral, 0) <> 100 * COALESCE(s.yes_pairs, 0)
          OR COALESCE(s.issuer_yes, 0) <> -COALESCE(s.yes_pairs, 0)
          OR COALESCE(s.issuer_no, 0) <> -COALESCE(s.no_pairs, 0)
       ORDER BY m.id
    `);

    const reservationMismatches = await client.query<{
      user_id: string;
      stored_cents: string;
      expected_cents: string;
    }>(`
      WITH open_buys AS (
        SELECT user_id, SUM(reserved_cents) AS expected
          FROM orders
         WHERE side = 'buy'
           AND status IN ('open', 'partially_filled')
         GROUP BY user_id
      )
      SELECT u.id AS user_id,
             COALESCE(r.balance_cents, 0)::text AS stored_cents,
             COALESCE(b.expected, 0)::text AS expected_cents
        FROM users u
        LEFT JOIN accounts r
          ON r.user_id = u.id AND r.account_type = 'user_cash_reserved'
        LEFT JOIN open_buys b ON b.user_id = u.id
       WHERE COALESCE(r.balance_cents, 0) <> COALESCE(b.expected, 0)
       ORDER BY u.id
    `);

    const shareReservationMismatches = await client.query<{
      user_id: string;
      market_id: string;
      outcome: string;
      reserved_shares: string;
      position_shares: string;
    }>(`
      WITH open_sells AS (
        SELECT user_id, market_id, outcome, SUM(reserved_shares) AS reserved
          FROM orders
         WHERE side = 'sell'
           AND status IN ('open', 'partially_filled')
         GROUP BY user_id, market_id, outcome
      )
      SELECT o.user_id,
             o.market_id,
             o.outcome::text AS outcome,
             o.reserved::text AS reserved_shares,
             COALESCE(a.balance_shares, 0)::text AS position_shares
        FROM open_sells o
        LEFT JOIN share_accounts a
          ON a.user_id = o.user_id
         AND a.market_id = o.market_id
         AND a.outcome = o.outcome
         AND a.account_type = 'user_position'
       WHERE COALESCE(a.balance_shares, 0) < o.reserved
       ORDER BY o.user_id, o.market_id, o.outcome
    `);

    const settlementMismatches = await client.query<{
      market_id: string;
      status: string;
      collateral_cents: string;
      positions: string;
      open_orders: number;
      total_pairs: string;
      total_payout_cents: string;
    }>(`
      SELECT m.id AS market_id,
             m.status::text AS status,
             COALESCE(c.balance_cents, 0)::text AS collateral_cents,
             COALESCE(s.positions, 0)::text AS positions,
             COALESCE((SELECT COUNT(*) FROM orders o
                        WHERE o.market_id = m.id
                          AND o.status IN ('open', 'partially_filled')), 0)::int AS open_orders,
             COALESCE(st.total_pairs, 0)::text AS total_pairs,
             COALESCE(st.total_payout_cents, 0)::text AS total_payout_cents
        FROM markets m
        LEFT JOIN accounts c
          ON c.market_id = m.id AND c.account_type = 'market_collateral'
        LEFT JOIN (
          SELECT market_id, SUM(balance_shares) AS positions
            FROM share_accounts
           WHERE account_type = 'user_position'
           GROUP BY market_id
        ) s ON s.market_id = m.id
        LEFT JOIN settlements st ON st.market_id = m.id
       WHERE m.status IN ('resolved', 'voided')
         AND (
           st.market_id IS NULL
           OR COALESCE(c.balance_cents, 0) <> 0
           OR COALESCE(s.positions, 0) <> 0
           OR COALESCE((SELECT COUNT(*) FROM orders o
                        WHERE o.market_id = m.id
                          AND o.status IN ('open', 'partially_filled')), 0) <> 0
           OR COALESCE(st.total_payout_cents, 0) <> 100 * COALESCE(st.total_pairs, 0)
         )
       ORDER BY m.id
    `);

    const bookViolations = await client.query<{ market_id: string; reason: string }>(`
      WITH open_orders AS (
        SELECT market_id,
               COUNT(*) FILTER (WHERE status IN ('open', 'partially_filled')) AS open_count,
               MAX(price_cents) FILTER (
                   WHERE outcome = 'YES' AND side = 'buy'
                     AND status IN ('open', 'partially_filled')) AS best_yes_bid,
               MIN(price_cents) FILTER (
                   WHERE outcome = 'YES' AND side = 'sell'
                     AND status IN ('open', 'partially_filled')) AS best_yes_ask,
               MAX(price_cents) FILTER (
                   WHERE outcome = 'NO' AND side = 'buy'
                     AND status IN ('open', 'partially_filled')) AS best_no_bid,
               MIN(price_cents) FILTER (
                   WHERE outcome = 'NO' AND side = 'sell'
                     AND status IN ('open', 'partially_filled')) AS best_no_ask
          FROM orders
         GROUP BY market_id
      )
      SELECT m.id AS market_id,
             CASE
               WHEN m.status <> 'open' AND COALESCE(o.open_count, 0) > 0
                 THEN 'non-open market has open orders'
               WHEN o.best_yes_bid IS NOT NULL AND o.best_yes_ask IS NOT NULL
                    AND o.best_yes_bid >= o.best_yes_ask
                 THEN 'crossed YES book'
               WHEN o.best_no_bid IS NOT NULL AND o.best_no_ask IS NOT NULL
                    AND o.best_no_bid >= o.best_no_ask
                 THEN 'crossed NO book'
               WHEN o.best_yes_bid IS NOT NULL AND o.best_no_bid IS NOT NULL
                    AND o.best_yes_bid + o.best_no_bid >= 100
                 THEN 'mintable crossed book'
               ELSE NULL
             END AS reason
        FROM markets m
        LEFT JOIN open_orders o ON o.market_id = m.id
       WHERE (m.status <> 'open' AND COALESCE(o.open_count, 0) > 0)
          OR (o.best_yes_bid IS NOT NULL AND o.best_yes_ask IS NOT NULL
              AND o.best_yes_bid >= o.best_yes_ask)
          OR (o.best_no_bid IS NOT NULL AND o.best_no_ask IS NOT NULL
              AND o.best_no_bid >= o.best_no_ask)
          OR (o.best_yes_bid IS NOT NULL AND o.best_no_bid IS NOT NULL
              AND o.best_yes_bid + o.best_no_bid >= 100)
       ORDER BY m.id
    `);

    await client.query("COMMIT");

    const countRow = counts.rows[0];
    if (!countRow) {
      throw new Error("Reconciliation count query returned no row");
    }

    const mismatchedAccounts = mismatches.rows.map((row) => ({
      accountId: row.id,
      storedBalanceCents: row.balance_cents,
      computedBalanceCents: row.computed_balance_cents,
    }));

    const invalid = invalidTransactions.rows.map((row) => ({
      transactionId: row.id,
      entryCount: row.entry_count,
      sumCents: row.sum_cents,
    }));

    const marketCollateralMismatches = collateralMismatches.rows.map((row) => {
      const yes = BigInt(row.yes_pairs);
      return {
        marketId: row.market_id,
        collateralCents: row.collateral_cents,
        expectedCollateralCents: (100n * yes).toString(),
        yesPairs: row.yes_pairs,
        noPairs: row.no_pairs,
        issuerYes: row.issuer_yes,
        issuerNo: row.issuer_no,
      };
    });

    const shareAccounts = mismatchedShareAccounts.rows.map((row) => ({
      accountId: row.id,
      storedShares: row.balance_shares,
      computedShares: row.computed_shares,
    }));

    const invalidShare = invalidShareTransactions.rows.map((row) => ({
      transactionId: row.id,
      entryCount: row.entry_count,
      sumShares: row.sum_shares,
    }));

    const reservationRows = reservationMismatches.rows.map((row) => ({
      userId: row.user_id,
      storedReservedCents: row.stored_cents,
      expectedReservedCents: row.expected_cents,
    }));

    const shareReservationRows = shareReservationMismatches.rows.map((row) => ({
      userId: row.user_id,
      marketId: row.market_id,
      outcome: row.outcome,
      reservedShares: row.reserved_shares,
      positionShares: row.position_shares,
    }));

    const settlementRows = settlementMismatches.rows.map((row) => ({
      marketId: row.market_id,
      status: row.status,
      collateralCents: row.collateral_cents,
      positions: row.positions,
      openOrders: row.open_orders,
      totalPairs: row.total_pairs,
      totalPayoutCents: row.total_payout_cents,
    }));

    const books = bookViolations.rows.map((row) => ({
      marketId: row.market_id,
      reason: row.reason,
    }));

    const transactionsWithoutIdempotency = withoutIdempotency.rows.map((row) => row.id);

    return {
      ok:
        mismatchedAccounts.length === 0 &&
        invalid.length === 0 &&
        transactionsWithoutIdempotency.length === 0 &&
        shareAccounts.length === 0 &&
        invalidShare.length === 0 &&
        shareWithoutIdempotency.rows.length === 0 &&
        marketCollateralMismatches.length === 0 &&
        reservationRows.length === 0 &&
        shareReservationRows.length === 0 &&
        settlementRows.length === 0 &&
        books.length === 0,
      checkedAt: new Date().toISOString(),
      accountsChecked: Number(countRow.accounts),
      entriesChecked: Number(countRow.entries),
      transactionsChecked: Number(countRow.transactions),
      shareAccountsChecked: Number(countRow.share_accounts),
      shareEntriesChecked: Number(countRow.share_entries),
      shareTransactionsChecked: Number(countRow.share_transactions),
      ordersChecked: Number(countRow.orders),
      tradesChecked: Number(countRow.trades),
      settlementsChecked: Number(countRow.settlements),
      mismatchedAccounts,
      invalidTransactions: invalid,
      transactionsWithoutIdempotency,
      mismatchedShareAccounts: shareAccounts,
      invalidShareTransactions: invalidShare,
      shareTransactionsWithoutIdempotency: shareWithoutIdempotency.rows.map((row) => row.id),
      marketCollateralMismatches,
      reservationMismatches: reservationRows,
      shareReservationMismatches: shareReservationRows,
      settlementMismatches: settlementRows,
      bookViolations: books,
    };
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Keep the original failure.
    }
    throw error;
  } finally {
    client.release();
  }
}
