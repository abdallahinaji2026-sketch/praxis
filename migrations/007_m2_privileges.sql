-- PRAXIS M2 — runtime privileges and security-definer ownership.

-- The writer owns no tables and has no login. It may update cached balances.
GRANT SELECT, UPDATE ON accounts TO praxis_ledger_writer;
GRANT SELECT, UPDATE ON share_accounts TO praxis_ledger_writer;

-- Start from no access on the new objects.
REVOKE ALL ON
    market_book_state,
    transaction_idempotency,
    share_accounts,
    share_transactions,
    share_entries,
    orders,
    trades,
    trade_legs,
    settlements,
    order_events
FROM praxis_app;

-- Operational order-book marker. The bump trigger runs as the inserting role,
-- so the app needs INSERT/UPDATE here; it is not a money-bearing table.
GRANT SELECT, INSERT, UPDATE ON market_book_state TO praxis_app;

-- One completed idempotency key may cover many transactions.
GRANT SELECT, INSERT ON transaction_idempotency TO praxis_app;

-- Positions: balances are trigger-maintained and not insertable/updateable.
GRANT SELECT ON share_accounts TO praxis_app;
GRANT INSERT (id, account_type, user_id, market_id, outcome)
    ON share_accounts TO praxis_app;

-- Share ledger rows are insert-only.
GRANT SELECT, INSERT ON share_transactions TO praxis_app;
GRANT SELECT, INSERT ON share_entries TO praxis_app;
GRANT USAGE ON SEQUENCE share_entries_id_seq TO praxis_app;

-- Orders are mutable operational state; the engine updates fills,
-- reservations, and cancellation state. No DELETE.
GRANT SELECT, INSERT, UPDATE ON orders TO praxis_app;
GRANT USAGE ON SEQUENCE orders_sequence_seq TO praxis_app;

-- Trades and settlement records are immutable audit rows.
GRANT SELECT, INSERT ON trades TO praxis_app;
GRANT SELECT, INSERT ON trade_legs TO praxis_app;
GRANT SELECT, INSERT ON settlements TO praxis_app;
GRANT SELECT, INSERT ON order_events TO praxis_app;
GRANT USAGE ON SEQUENCE order_events_id_seq TO praxis_app;

-- Market lifecycle is M3. M2 needs only status/resolution/close fields for
-- the temporary admin functions; symbol and fee configuration stay fixed.
GRANT UPDATE (status, resolution, resolved_at, resolved_by)
    ON markets TO praxis_app;

GRANT EXECUTE ON FUNCTION lock_share_accounts(UUID[]) TO praxis_app;

-- The app must not be able to edit or delete ledger/share audit rows or the
-- idempotency mapping, even if a future grant is added carelessly.
REVOKE UPDATE, DELETE, TRUNCATE ON
    transaction_idempotency,
    share_accounts,
    share_transactions,
    share_entries,
    trades,
    trade_legs,
    settlements,
    order_events
FROM praxis_app;

REVOKE UPDATE, DELETE, TRUNCATE ON orders FROM praxis_app;
GRANT UPDATE ON orders TO praxis_app;

-- Keep the M1 account restrictions explicit after the new grants.
REVOKE UPDATE, DELETE, TRUNCATE ON accounts FROM praxis_app;
