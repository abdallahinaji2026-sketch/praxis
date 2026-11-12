-- PRAXIS M1 — core schema.
--
-- Phase 0 is play money only. The single-value currency enum is deliberate:
-- adding a real-money value is a schema migration, not a runtime possibility.

CREATE TYPE currency AS ENUM ('PLAY');
CREATE TYPE account_type AS ENUM (
    'user_cash_available',
    'user_cash_reserved',
    'market_collateral',
    'market_fees',
    'system_faucet'
);
CREATE TYPE ledger_tx_type AS ENUM (
    'faucet_grant',
    'order_reserve',
    'order_release',
    'trade_cash',
    'fee_charge',
    'market_settlement',
    'market_void_refund',
    'reversal'
);
CREATE TYPE market_status AS ENUM (
    'draft',
    'open',
    'closed',
    'proposed',
    'resolved',
    'voided'
);

-- The runtime connects as praxis_app. Balances are changed only by the
-- SECURITY DEFINER trigger function owned by praxis_ledger_writer.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'praxis_ledger_writer') THEN
        EXECUTE 'CREATE ROLE praxis_ledger_writer NOLOGIN';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'praxis_app') THEN
        EXECUTE 'CREATE ROLE praxis_app LOGIN PASSWORD ''praxis_app''';
    END IF;
END
$$;

CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    handle TEXT NOT NULL UNIQUE,
    is_bot BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- M1 only needs a market stub so market-scoped accounts can reference one.
-- Orders, positions, resolution, and market lifecycle are M2.
CREATE TABLE markets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    symbol TEXT NOT NULL UNIQUE,
    status market_status NOT NULL DEFAULT 'draft',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_type account_type NOT NULL,
    user_id UUID REFERENCES users(id),
    market_id UUID REFERENCES markets(id),
    currency currency NOT NULL DEFAULT 'PLAY',
    balance_cents BIGINT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT accounts_shape CHECK (
        (
            account_type IN ('user_cash_available', 'user_cash_reserved')
            AND user_id IS NOT NULL
            AND market_id IS NULL
        )
        OR (
            account_type IN ('market_collateral', 'market_fees')
            AND user_id IS NULL
            AND market_id IS NOT NULL
        )
        OR (
            account_type = 'system_faucet'
            AND user_id IS NULL
            AND market_id IS NULL
        )
    ),
    CONSTRAINT accounts_nonnegative CHECK (
        balance_cents >= 0 OR account_type = 'system_faucet'
    ),
    -- Target for the composite FK that keeps an entry's currency equal to
    -- its account's currency.
    UNIQUE (id, currency)
);

CREATE TABLE ledger_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tx_type ledger_tx_type NOT NULL,
    currency currency NOT NULL DEFAULT 'PLAY',
    actor_id UUID NOT NULL REFERENCES users(id),
    reverses_transaction_id UUID UNIQUE REFERENCES ledger_transactions(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ledger_transactions_reversal_link CHECK (
        (tx_type = 'reversal') = (reverses_transaction_id IS NOT NULL)
    ),
    CONSTRAINT ledger_transactions_reversal_not_self CHECK (
        reverses_transaction_id IS NULL OR reverses_transaction_id <> id
    ),
    -- Composite FK targets. UNIQUE (id, currency) makes it impossible for an
    -- entry to carry a currency different from its transaction; UNIQUE
    -- (id, actor_id) scopes idempotency to the transaction's actor.
    UNIQUE (id, currency),
    UNIQUE (id, actor_id)
);

CREATE TABLE ledger_entries (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    transaction_id UUID NOT NULL,
    account_id UUID NOT NULL,
    currency currency NOT NULL DEFAULT 'PLAY',
    amount_cents BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ledger_entries_amount_nonzero CHECK (amount_cents <> 0),
    -- One touch per account per transaction. This is what makes the
    -- incremental balance trigger safe: each account's delta is applied once.
    UNIQUE (transaction_id, account_id),
    FOREIGN KEY (transaction_id, currency)
        REFERENCES ledger_transactions(id, currency),
    FOREIGN KEY (account_id, currency)
        REFERENCES accounts(id, currency)
);

CREATE TABLE idempotency_keys (
    actor_id UUID NOT NULL REFERENCES users(id),
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    response_status INTEGER,
    response_body JSONB,
    transaction_id UUID,
    completed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (actor_id, idempotency_key),
    CONSTRAINT idempotency_keys_key_length CHECK (
        length(idempotency_key) BETWEEN 1 AND 255
    ),
    -- One idempotency record per ledger transaction.
    CONSTRAINT idempotency_keys_transaction_unique UNIQUE (transaction_id),
    -- The transaction must belong to the same actor that owns the key.
    CONSTRAINT idempotency_keys_transaction_actor_fk
        FOREIGN KEY (transaction_id, actor_id)
        REFERENCES ledger_transactions(id, actor_id),
    CONSTRAINT idempotency_keys_completion CHECK (
        (
            completed_at IS NULL
            AND transaction_id IS NULL
            AND response_status IS NULL
            AND response_body IS NULL
        )
        OR (
            completed_at IS NOT NULL
            AND transaction_id IS NOT NULL
            AND response_status IS NOT NULL
            AND response_body IS NOT NULL
        )
    ),
    CONSTRAINT idempotency_keys_status CHECK (
        response_status IS NULL OR response_status BETWEEN 200 AND 599
    )
);

CREATE INDEX ledger_entries_account_id_idx ON ledger_entries (account_id);
CREATE INDEX ledger_transactions_actor_id_idx ON ledger_transactions (actor_id);

-- A system actor is seeded so system-initiated ledger transactions (faucet
-- grants, settlement, fees) have a real actor for idempotency scoping.
INSERT INTO users (id, handle, is_bot)
VALUES ('00000000-0000-0000-0000-000000000001', 'system', TRUE);

-- The only account allowed to hold a negative balance. A faucet grant debits
-- it and credits a user; a reversal credits it back.
INSERT INTO accounts (id, account_type, currency, balance_cents)
VALUES (
    '00000000-0000-0000-0000-000000000002',
    'system_faucet',
    'PLAY',
    0
);

COMMENT ON TABLE ledger_transactions IS
    'Append-only transaction headers. Every row needs >= 2 entries summing to 0 and a completed idempotency record; enforced at commit.';
COMMENT ON TABLE ledger_entries IS
    'Append-only signed cents. Positive credits, negative debits. One entry per account per transaction.';
COMMENT ON COLUMN accounts.balance_cents IS
    'Cached balance maintained incrementally by apply_ledger_entry; reconciliation recomputes it from entries.';
