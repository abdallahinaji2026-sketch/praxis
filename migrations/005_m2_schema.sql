-- PRAXIS M2 — markets, orders, trades, share ledger, settlement.
--
-- Money remains integer cents. Shares are integer whole shares. Prices are
-- integer cents in 1..99. Nothing in this migration introduces a real-money
-- path: the only currency remains PLAY.

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

CREATE TYPE outcome AS ENUM ('YES', 'NO');
CREATE TYPE market_resolution AS ENUM ('YES', 'NO', 'VOID');
CREATE TYPE order_side AS ENUM ('buy', 'sell');
CREATE TYPE order_status AS ENUM ('open', 'partially_filled', 'filled', 'cancelled');
CREATE TYPE trade_kind AS ENUM ('transfer', 'mint');
CREATE TYPE trade_role AS ENUM ('maker', 'taker');
CREATE TYPE share_account_type AS ENUM ('user_position', 'market_issuer');
CREATE TYPE share_tx_type AS ENUM ('mint', 'transfer', 'burn');
CREATE TYPE transaction_kind AS ENUM ('cash', 'share');
CREATE TYPE order_event_type AS ENUM ('placed', 'filled', 'cancelled', 'self_trade_cancelled');

-- ---------------------------------------------------------------------------
-- Markets
-- ---------------------------------------------------------------------------

ALTER TABLE markets
    ADD COLUMN taker_fee_bps INTEGER NOT NULL DEFAULT 700
        CHECK (taker_fee_bps BETWEEN 0 AND 10000),
    ADD COLUMN resolution market_resolution,
    ADD COLUMN resolved_at TIMESTAMPTZ,
    ADD COLUMN resolved_by UUID REFERENCES users(id);

ALTER TABLE markets
    ADD CONSTRAINT markets_resolution_consistent CHECK (
        (status = 'resolved' AND resolution IN ('YES', 'NO'))
        OR (status = 'voided' AND resolution = 'VOID')
        OR (status NOT IN ('resolved', 'voided') AND resolution IS NULL)
    ),
    ADD CONSTRAINT markets_resolved_by_consistent CHECK (
        (resolution IS NOT NULL) = (resolved_at IS NOT NULL)
        AND (resolution IS NOT NULL) = (resolved_by IS NOT NULL)
    );

-- One cash account of each market-scoped type per market, and one cash
-- account of each user-scoped type per user. This makes account selection
-- deterministic for the engine and for reconciliation.
CREATE UNIQUE INDEX accounts_one_collateral_per_market
    ON accounts (market_id)
    WHERE account_type = 'market_collateral';
CREATE UNIQUE INDEX accounts_one_fees_per_market
    ON accounts (market_id)
    WHERE account_type = 'market_fees';
CREATE UNIQUE INDEX accounts_one_available_per_user
    ON accounts (user_id)
    WHERE account_type = 'user_cash_available';
CREATE UNIQUE INDEX accounts_one_reserved_per_user
    ON accounts (user_id)
    WHERE account_type = 'user_cash_reserved';

-- A per-market row that is bumped by a statement-level trigger whenever the
-- order book changes. The deferred consistency check runs once per bump, not
-- once per order, which keeps settlement cancellation scaling linear.
CREATE TABLE market_book_state (
    market_id UUID PRIMARY KEY REFERENCES markets(id),
    version BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Idempotency coverage for multi-transaction operations
-- ---------------------------------------------------------------------------
--
-- M1 tied one idempotency row to one ledger transaction through
-- idempotency_keys.transaction_id. A trade or settlement legitimately writes
-- several cash transactions plus a share transaction under one key. This
-- mapping lets one completed key cover all of them. The M1 column remains for
-- compatibility and M1 backfill; coverage is now enforced through this table.

CREATE TABLE transaction_idempotency (
    transaction_kind transaction_kind NOT NULL,
    transaction_id UUID NOT NULL,
    actor_id UUID NOT NULL,
    idempotency_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (transaction_kind, transaction_id),
    FOREIGN KEY (actor_id, idempotency_key)
        REFERENCES idempotency_keys (actor_id, idempotency_key)
);

INSERT INTO transaction_idempotency
    (transaction_kind, transaction_id, actor_id, idempotency_key)
SELECT 'cash', transaction_id, actor_id, idempotency_key
  FROM idempotency_keys
 WHERE transaction_id IS NOT NULL
ON CONFLICT DO NOTHING;

-- A completed business operation need not point at a single transaction.
ALTER TABLE idempotency_keys DROP CONSTRAINT idempotency_keys_completion;
ALTER TABLE idempotency_keys
    ADD CONSTRAINT idempotency_keys_completion CHECK (
        (
            completed_at IS NULL
            AND response_status IS NULL
            AND response_body IS NULL
        )
        OR (
            completed_at IS NOT NULL
            AND response_status IS NOT NULL
            AND response_body IS NOT NULL
        )
    );

CREATE INDEX transaction_idempotency_key_idx
    ON transaction_idempotency (actor_id, idempotency_key);

-- ---------------------------------------------------------------------------
-- Share ledger
-- ---------------------------------------------------------------------------

CREATE TABLE share_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_type share_account_type NOT NULL,
    user_id UUID REFERENCES users(id),
    market_id UUID NOT NULL REFERENCES markets(id),
    outcome outcome NOT NULL,
    balance_shares BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT share_accounts_shape CHECK (
        (account_type = 'user_position' AND user_id IS NOT NULL)
        OR (account_type = 'market_issuer' AND user_id IS NULL)
    ),
    CONSTRAINT share_accounts_nonnegative CHECK (
        balance_shares >= 0 OR account_type = 'market_issuer'
    ),
    UNIQUE (id, market_id, outcome)
);

CREATE UNIQUE INDEX share_accounts_one_position
    ON share_accounts (user_id, market_id, outcome)
    WHERE account_type = 'user_position';
CREATE UNIQUE INDEX share_accounts_one_issuer
    ON share_accounts (market_id, outcome)
    WHERE account_type = 'market_issuer';

CREATE TABLE share_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tx_type share_tx_type NOT NULL,
    market_id UUID NOT NULL REFERENCES markets(id),
    actor_id UUID NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (id, market_id)
);

CREATE TABLE share_entries (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    transaction_id UUID NOT NULL,
    account_id UUID NOT NULL,
    market_id UUID NOT NULL,
    outcome outcome NOT NULL,
    amount_shares BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT share_entries_nonzero CHECK (amount_shares <> 0),
    UNIQUE (transaction_id, account_id),
    FOREIGN KEY (transaction_id, market_id)
        REFERENCES share_transactions (id, market_id),
    FOREIGN KEY (account_id, market_id, outcome)
        REFERENCES share_accounts (id, market_id, outcome)
);

CREATE INDEX share_entries_account_idx ON share_entries (account_id);
CREATE INDEX share_transactions_market_idx ON share_transactions (market_id);

-- ---------------------------------------------------------------------------
-- Orders
-- ---------------------------------------------------------------------------

CREATE TABLE orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sequence BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    user_id UUID NOT NULL REFERENCES users(id),
    market_id UUID NOT NULL REFERENCES markets(id),
    side order_side NOT NULL,
    outcome outcome NOT NULL,
    price_cents SMALLINT NOT NULL CHECK (price_cents BETWEEN 1 AND 99),
    quantity BIGINT NOT NULL CHECK (quantity > 0),
    filled_quantity BIGINT NOT NULL DEFAULT 0 CHECK (filled_quantity >= 0),
    remaining_quantity BIGINT NOT NULL CHECK (remaining_quantity >= 0),
    -- Snapshot of the market's taker fee at placement. Reservations and the
    -- taker fee on each fill use this value, not the market's current value.
    fee_bps INTEGER NOT NULL CHECK (fee_bps BETWEEN 0 AND 10000),
    fee_buffer_cents INTEGER GENERATED ALWAYS AS ((fee_bps + 399) / 400) STORED,
    reserved_cents BIGINT NOT NULL DEFAULT 0 CHECK (reserved_cents >= 0),
    reserved_shares BIGINT NOT NULL DEFAULT 0 CHECK (reserved_shares >= 0),
    status order_status NOT NULL DEFAULT 'open',
    placement_actor_id UUID NOT NULL,
    placement_idempotency_key TEXT NOT NULL,
    cancelled_by UUID,
    cancel_idempotency_key TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT orders_quantities CHECK (
        filled_quantity + remaining_quantity = quantity
    ),
    CONSTRAINT orders_remaining_within_quantity CHECK (
        remaining_quantity <= quantity
    ),
    CONSTRAINT orders_placement_actor CHECK (placement_actor_id = user_id),
    CONSTRAINT orders_reservation_side CHECK (
        (side = 'buy' AND reserved_shares = 0)
        OR (side = 'sell' AND reserved_cents = 0)
    ),
    -- Per-order reservation tracking: a resting buy order reserves its limit
    -- principal plus the maximum fee for the remaining shares; a resting sell
    -- order reserves exactly its remaining shares.
    CONSTRAINT orders_open_reservation CHECK (
        status NOT IN ('open', 'partially_filled')
        OR (side = 'buy' AND reserved_cents =
            remaining_quantity * (price_cents + fee_buffer_cents))
        OR (side = 'sell' AND reserved_shares = remaining_quantity)
    ),
    CONSTRAINT orders_status_shape CHECK (
        (status = 'open' AND filled_quantity = 0 AND remaining_quantity > 0)
        OR (status = 'partially_filled' AND filled_quantity > 0 AND remaining_quantity > 0)
        OR (status = 'filled' AND remaining_quantity = 0)
        OR (status = 'cancelled')
    ),
    CONSTRAINT orders_closed_reservations CHECK (
        status NOT IN ('filled', 'cancelled')
        OR (reserved_cents = 0 AND reserved_shares = 0)
    ),
    CONSTRAINT orders_cancel_identity CHECK (
        (cancelled_by IS NULL) = (cancel_idempotency_key IS NULL)
    ),
    CONSTRAINT orders_cancelled_identity CHECK (
        status <> 'cancelled'
        OR (cancelled_by IS NOT NULL AND cancel_idempotency_key IS NOT NULL)
    ),
    FOREIGN KEY (placement_actor_id, placement_idempotency_key)
        REFERENCES idempotency_keys (actor_id, idempotency_key),
    FOREIGN KEY (cancelled_by, cancel_idempotency_key)
        REFERENCES idempotency_keys (actor_id, idempotency_key)
);

CREATE INDEX orders_book_buy_idx
    ON orders (market_id, outcome, price_cents DESC, sequence)
    WHERE status IN ('open', 'partially_filled') AND side = 'buy';
CREATE INDEX orders_book_sell_idx
    ON orders (market_id, outcome, price_cents, sequence)
    WHERE status IN ('open', 'partially_filled') AND side = 'sell';
CREATE INDEX orders_user_idx ON orders (user_id);

-- ---------------------------------------------------------------------------
-- Trades
-- ---------------------------------------------------------------------------

CREATE TABLE trades (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    market_id UUID NOT NULL REFERENCES markets(id),
    kind trade_kind NOT NULL,
    quantity BIGINT NOT NULL CHECK (quantity > 0),
    fee_bps INTEGER NOT NULL CHECK (fee_bps BETWEEN 0 AND 10000),
    taker_order_id UUID NOT NULL REFERENCES orders(id),
    maker_order_id UUID NOT NULL REFERENCES orders(id),
    principal_transaction_id UUID NOT NULL UNIQUE
        REFERENCES ledger_transactions(id),
    share_transaction_id UUID NOT NULL UNIQUE
        REFERENCES share_transactions(id),
    fee_transaction_id UUID UNIQUE REFERENCES ledger_transactions(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT trades_distinct_orders CHECK (taker_order_id <> maker_order_id)
);

CREATE TABLE trade_legs (
    trade_id UUID NOT NULL REFERENCES trades(id),
    order_id UUID NOT NULL REFERENCES orders(id),
    role trade_role NOT NULL,
    side order_side NOT NULL,
    outcome outcome NOT NULL,
    price_cents SMALLINT NOT NULL CHECK (price_cents BETWEEN 1 AND 99),
    quantity BIGINT NOT NULL CHECK (quantity > 0),
    cash_cents BIGINT NOT NULL,
    fee_cents BIGINT NOT NULL DEFAULT 0 CHECK (fee_cents >= 0),
    PRIMARY KEY (trade_id, order_id),
    UNIQUE (trade_id, role)
);

CREATE INDEX trade_legs_order_idx ON trade_legs (order_id);

-- ---------------------------------------------------------------------------
-- Settlement
-- ---------------------------------------------------------------------------

CREATE TABLE settlements (
    market_id UUID PRIMARY KEY REFERENCES markets(id),
    resolution market_resolution NOT NULL,
    -- Payout per YES share. NO pays 100 - this. YES/NO resolutions use 100/0;
    -- VOID uses an admin-supplied value in 1..99.
    settlement_price_cents SMALLINT NOT NULL
        CHECK (settlement_price_cents BETWEEN 0 AND 100),
    actor_id UUID NOT NULL REFERENCES users(id),
    idempotency_actor_id UUID NOT NULL,
    idempotency_key TEXT NOT NULL,
    payout_transaction_id UUID UNIQUE REFERENCES ledger_transactions(id),
    burn_transaction_id UUID UNIQUE REFERENCES share_transactions(id),
    total_pairs BIGINT NOT NULL CHECK (total_pairs >= 0),
    total_payout_cents BIGINT NOT NULL CHECK (total_payout_cents >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT settlements_price_shape CHECK (
        (resolution = 'YES' AND settlement_price_cents = 100)
        OR (resolution = 'NO' AND settlement_price_cents = 0)
        OR (resolution = 'VOID' AND settlement_price_cents BETWEEN 1 AND 99)
    ),
    CONSTRAINT settlements_payout_shape CHECK (
        (total_pairs = 0 AND payout_transaction_id IS NULL AND burn_transaction_id IS NULL)
        OR (total_pairs > 0 AND payout_transaction_id IS NOT NULL AND burn_transaction_id IS NOT NULL)
    ),
    UNIQUE (idempotency_actor_id, idempotency_key),
    FOREIGN KEY (idempotency_actor_id, idempotency_key)
        REFERENCES idempotency_keys (actor_id, idempotency_key)
);

-- ---------------------------------------------------------------------------
-- Internal order event log
-- ---------------------------------------------------------------------------
--
-- This is not the public M3 log. It exists so self-trade-prevention
-- cancellations are explicit events that tests and reconciliation can see.

CREATE TABLE order_events (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    order_id UUID NOT NULL REFERENCES orders(id),
    market_id UUID NOT NULL REFERENCES markets(id),
    event_type order_event_type NOT NULL,
    related_order_id UUID REFERENCES orders(id),
    quantity BIGINT CHECK (quantity IS NULL OR quantity > 0),
    actor_id UUID NOT NULL REFERENCES users(id),
    idempotency_actor_id UUID NOT NULL,
    idempotency_key TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (idempotency_actor_id, idempotency_key)
        REFERENCES idempotency_keys (actor_id, idempotency_key)
);

CREATE INDEX order_events_market_idx ON order_events (market_id, id);
CREATE INDEX order_events_order_idx ON order_events (order_id, id);

COMMENT ON TABLE transaction_idempotency IS
    'Maps each ledger or share transaction to the one completed idempotency key that covers it.';
COMMENT ON TABLE market_book_state IS
    'Dirty marker bumped by order statements; deferred book checks run once per bump.';
COMMENT ON COLUMN orders.fee_bps IS
    'Taker fee snapshot at placement. Fills use this order snapshot, not the current market rate.';
COMMENT ON COLUMN settlements.settlement_price_cents IS
    'YES payout per share. NO receives 100 minus this. VOID price is supplied by the admin resolve call.';
