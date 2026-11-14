-- PRAXIS M3 — market specs, resolution lifecycle, public log, disputes, audit.
--
-- M2 accounting is untouched. M3 adds the immutable rulebook, the enforced
-- state machine, the public hash-chained log, disputes, admin audit, and a
-- surveillance capture table. Every VOID records a written market_voids row.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- Roles
-- ---------------------------------------------------------------------------

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'praxis_m3_writer') THEN
        EXECUTE 'CREATE ROLE praxis_m3_writer NOLOGIN';
    END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO praxis_m3_writer;

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

CREATE TYPE admin_role AS ENUM (
    'market_creator',
    'resolver',
    'dispute_reviewer',
    'system'            -- internal only; rejected by admin_roles
);
CREATE TYPE cancellation_rule AS ENUM (
    'void_at_price',
    'last_trade_before_close'
);
CREATE TYPE proposal_status AS ENUM ('pending', 'disputed', 'finalized');
CREATE TYPE dispute_status AS ENUM ('open', 'upheld', 'rejected', 'auto_rejected');
CREATE TYPE void_source AS ENUM ('proposal', 'dispute', 'timeout', 'emergency');
CREATE TYPE public_actor_kind AS ENUM ('admin', 'participant', 'system');
CREATE TYPE public_log_event_type AS ENUM (
    'market_opened',
    'market_closed',
    'resolution_proposed',
    'dispute_opened',
    'dispute_rejected',
    'dispute_upheld',
    'dispute_auto_rejected',
    'market_resolved',
    'market_voided',
    'settlement_completed'
);
CREATE TYPE admin_action_type AS ENUM (
    'market.create',
    'market.spec.update',
    'market.open',
    'market.auto_close',
    'market.close',
    'resolution.propose',
    'resolution.finalize',
    'dispute.decide',
    'dispute.auto_reject',
    'market.timeout_void',
    'market.emergency_void',
    'admin_role.grant',
    'admin_role.revoke'
);
CREATE TYPE surveillance_event_type AS ENUM (
    'order_placed',
    'order_updated',
    'trade'
);
CREATE TYPE ops_alert_type AS ENUM ('tick_stale');

-- ---------------------------------------------------------------------------
-- Admin roles
-- ---------------------------------------------------------------------------

CREATE TABLE admin_roles (
    user_id UUID NOT NULL REFERENCES users(id),
    role admin_role NOT NULL,
    granted_by UUID REFERENCES users(id),
    granted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, role),
    CONSTRAINT admin_roles_no_system CHECK (role <> 'system')
);

CREATE INDEX admin_roles_role_idx ON admin_roles (role, user_id);

-- ---------------------------------------------------------------------------
-- Market lifecycle
-- ---------------------------------------------------------------------------

ALTER TABLE markets
    ADD COLUMN opened_at TIMESTAMPTZ,
    ADD COLUMN opened_by UUID REFERENCES users(id),
    ADD COLUMN closed_at TIMESTAMPTZ,
    ADD COLUMN closed_by UUID REFERENCES users(id),
    ADD COLUMN proposed_at TIMESTAMPTZ,
    ADD COLUMN voided_at TIMESTAMPTZ,
    ADD COLUMN voided_by UUID REFERENCES users(id);

ALTER TABLE markets
    ADD CONSTRAINT markets_lifecycle_consistent CHECK (
        (status = 'draft'
            AND opened_at IS NULL AND closed_at IS NULL
            AND proposed_at IS NULL AND voided_at IS NULL)
        OR (status = 'open'
            AND opened_at IS NOT NULL AND closed_at IS NULL
            AND proposed_at IS NULL AND voided_at IS NULL)
        OR (status = 'closed'
            AND opened_at IS NOT NULL AND closed_at IS NOT NULL
            AND proposed_at IS NULL AND voided_at IS NULL)
        OR (status = 'proposed'
            AND opened_at IS NOT NULL AND closed_at IS NOT NULL
            AND proposed_at IS NOT NULL AND voided_at IS NULL)
        OR (status = 'resolved'
            AND opened_at IS NOT NULL AND closed_at IS NOT NULL
            AND proposed_at IS NOT NULL AND voided_at IS NULL)
        OR (status = 'voided'
            AND opened_at IS NOT NULL AND voided_at IS NOT NULL)
    );

CREATE TABLE market_status_transitions (
    from_status market_status NOT NULL,
    to_status market_status NOT NULL,
    allowed_roles admin_role[] NOT NULL,
    PRIMARY KEY (from_status, to_status),
    CONSTRAINT market_status_transitions_distinct CHECK (from_status <> to_status)
);

INSERT INTO market_status_transitions (from_status, to_status, allowed_roles) VALUES
    ('draft',    'open',     ARRAY['market_creator']::admin_role[]),
    ('open',     'closed',   ARRAY['market_creator', 'system']::admin_role[]),
    ('open',     'voided',   ARRAY['dispute_reviewer']::admin_role[]),
    ('closed',   'proposed', ARRAY['resolver']::admin_role[]),
    ('closed',   'voided',   ARRAY['dispute_reviewer', 'system']::admin_role[]),
    ('proposed', 'resolved', ARRAY['resolver', 'dispute_reviewer', 'system']::admin_role[]),
    ('proposed', 'voided',   ARRAY['resolver', 'dispute_reviewer', 'system']::admin_role[]);

-- ---------------------------------------------------------------------------
-- Market spec
-- ---------------------------------------------------------------------------

CREATE TABLE market_specs (
    market_id UUID PRIMARY KEY REFERENCES markets(id) ON DELETE RESTRICT,

    question TEXT,
    primary_source_name TEXT,
    primary_source_url TEXT,
    fallback_source_name TEXT,
    fallback_source_url TEXT,
    resolution_timezone TEXT,
    close_time TIMESTAMPTZ,
    tie_break_rule TEXT,
    postponement_rule TEXT,
    cancellation_rule cancellation_rule,
    cancellation_void_price_cents SMALLINT,
    last_trade_fallback_price_cents SMALLINT DEFAULT 50,
    max_resolution_time TIMESTAMPTZ,
    dispute_window_minutes INTEGER,
    dispute_decision_deadline_minutes INTEGER NOT NULL DEFAULT 4320,

    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

    CONSTRAINT spec_text_nonempty CHECK (
        (question IS NULL OR length(btrim(question)) > 0)
        AND (primary_source_name IS NULL OR length(btrim(primary_source_name)) > 0)
        AND (primary_source_url IS NULL OR primary_source_url ~ '^https?://')
        AND (fallback_source_name IS NULL OR length(btrim(fallback_source_name)) > 0)
        AND (fallback_source_url IS NULL OR fallback_source_url ~ '^https?://')
        AND (resolution_timezone IS NULL OR length(btrim(resolution_timezone)) > 0)
        AND (tie_break_rule IS NULL OR length(btrim(tie_break_rule)) > 0)
        AND (postponement_rule IS NULL OR length(btrim(postponement_rule)) > 0)
    ),
    CONSTRAINT spec_fallback_pair CHECK (
        (fallback_source_name IS NULL) = (fallback_source_url IS NULL)
    ),
    CONSTRAINT spec_cancellation_shape CHECK (
        (cancellation_rule IS NULL AND cancellation_void_price_cents IS NULL)
        OR (cancellation_rule = 'void_at_price'
            AND cancellation_void_price_cents BETWEEN 1 AND 99)
        OR (cancellation_rule = 'last_trade_before_close'
            AND cancellation_void_price_cents IS NULL
            AND last_trade_fallback_price_cents BETWEEN 1 AND 99)
    ),
    CONSTRAINT spec_window_positive CHECK (
        dispute_window_minutes IS NULL
        OR dispute_window_minutes BETWEEN 1 AND 10080
    ),
    CONSTRAINT spec_decision_deadline_positive CHECK (
        dispute_decision_deadline_minutes BETWEEN 1 AND 10080
    ),
    CONSTRAINT spec_times_ordered CHECK (
        close_time IS NULL OR max_resolution_time IS NULL
        OR max_resolution_time > close_time
    )
);

-- ---------------------------------------------------------------------------
-- Resolution proposal
-- ---------------------------------------------------------------------------

CREATE TABLE resolution_proposals (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    market_id UUID NOT NULL UNIQUE REFERENCES markets(id),

    outcome market_resolution NOT NULL,
    evidence_url TEXT NOT NULL CHECK (evidence_url ~ '^https?://'),
    notes TEXT NOT NULL CHECK (length(btrim(notes)) > 0),

    settlement_price_cents SMALLINT NOT NULL
        CHECK (settlement_price_cents BETWEEN 0 AND 100),
    CONSTRAINT proposal_price_shape CHECK (
        (outcome = 'YES' AND settlement_price_cents = 100)
        OR (outcome = 'NO' AND settlement_price_cents = 0)
        OR (outcome = 'VOID' AND settlement_price_cents BETWEEN 1 AND 99)
    ),

    proposed_by UUID NOT NULL REFERENCES users(id),
    proposed_at TIMESTAMPTZ NOT NULL,
    dispute_window_ends_at TIMESTAMPTZ NOT NULL,

    status proposal_status NOT NULL DEFAULT 'pending',
    finalized_at TIMESTAMPTZ,
    finalized_by UUID REFERENCES users(id),

    CONSTRAINT proposal_finalized_shape CHECK (
        (status = 'finalized'
            AND finalized_at IS NOT NULL AND finalized_by IS NOT NULL)
        OR (status <> 'finalized'
            AND finalized_at IS NULL AND finalized_by IS NULL)
    )
);

CREATE INDEX resolution_proposals_status_idx
    ON resolution_proposals (status, dispute_window_ends_at);

-- ---------------------------------------------------------------------------
-- Disputes
-- ---------------------------------------------------------------------------

CREATE TABLE disputes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    market_id UUID NOT NULL UNIQUE REFERENCES markets(id),
    proposal_id UUID NOT NULL UNIQUE REFERENCES resolution_proposals(id),

    opened_by UUID NOT NULL REFERENCES users(id),
    reason TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
    opened_at TIMESTAMPTZ NOT NULL,

    decision_deadline_at TIMESTAMPTZ NOT NULL,

    status dispute_status NOT NULL DEFAULT 'open',
    decided_by UUID REFERENCES users(id),
    decided_at TIMESTAMPTZ,
    reasoning TEXT,
    decision_outcome market_resolution,

    CONSTRAINT dispute_decision_shape CHECK (
        (status = 'open'
            AND decided_by IS NULL AND decided_at IS NULL
            AND reasoning IS NULL AND decision_outcome IS NULL)
        OR (status = 'auto_rejected'
            AND decided_by IS NULL AND decided_at IS NOT NULL
            AND length(btrim(reasoning)) > 0
            AND decision_outcome IS NULL)
        OR (status = 'rejected'
            AND decided_by IS NOT NULL AND decided_at IS NOT NULL
            AND length(btrim(reasoning)) > 0
            AND decision_outcome IS NULL)
        OR (status = 'upheld'
            AND decided_by IS NOT NULL AND decided_at IS NOT NULL
            AND length(btrim(reasoning)) > 0
            AND decision_outcome IN ('YES', 'NO', 'VOID'))
    )
);

CREATE INDEX disputes_deadline_idx
    ON disputes (decision_deadline_at)
    WHERE status = 'open';

-- ---------------------------------------------------------------------------
-- Written void record
-- ---------------------------------------------------------------------------

CREATE TABLE market_voids (
    market_id UUID PRIMARY KEY REFERENCES markets(id),

    source void_source NOT NULL,
    reason TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
    void_price_cents SMALLINT NOT NULL CHECK (void_price_cents BETWEEN 1 AND 99),
    actor_id UUID NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),

    CONSTRAINT market_voids_source_actor CHECK (
        source IN ('proposal', 'dispute', 'emergency')
        OR actor_id = '00000000-0000-0000-0000-000000000001'
    )
);

-- ---------------------------------------------------------------------------
-- Public hash-chained log
-- ---------------------------------------------------------------------------

CREATE TABLE public_log_entries (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    market_id UUID NOT NULL REFERENCES markets(id),

    sequence BIGINT NOT NULL,
    event_type public_log_event_type NOT NULL,

    actor_kind public_actor_kind NOT NULL,
    actor_id UUID REFERENCES users(id),
    actor_role admin_role,

    payload JSONB NOT NULL,

    previous_hash CHAR(64) NOT NULL,
    entry_hash CHAR(64) NOT NULL,

    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),

    UNIQUE (market_id, sequence),
    UNIQUE (market_id, entry_hash),
    CONSTRAINT public_log_hashes_hex CHECK (
        previous_hash ~ '^[0-9a-f]{64}$' AND entry_hash ~ '^[0-9a-f]{64}$'
    ),
    CONSTRAINT public_log_actor_shape CHECK (
        (actor_kind = 'participant'
            AND actor_id IS NULL AND actor_role IS NULL)
        OR (actor_kind = 'admin'
            AND actor_id IS NOT NULL
            AND actor_role IN ('market_creator', 'resolver', 'dispute_reviewer'))
        OR (actor_kind = 'system'
            AND actor_id IS NOT NULL AND actor_role = 'system')
    )
);

CREATE INDEX public_log_market_idx
    ON public_log_entries (market_id, sequence);

-- ---------------------------------------------------------------------------
-- Admin audit
-- ---------------------------------------------------------------------------

CREATE TABLE admin_audit_log (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    actor_id UUID NOT NULL REFERENCES users(id),
    actor_role admin_role NOT NULL,
    action admin_action_type NOT NULL,
    market_id UUID REFERENCES markets(id),
    target_table TEXT,
    target_id TEXT,
    before_state JSONB,
    after_state JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX admin_audit_market_idx ON admin_audit_log (market_id, created_at);
CREATE INDEX admin_audit_actor_idx ON admin_audit_log (actor_id, created_at);

-- ---------------------------------------------------------------------------
-- Surveillance capture (data only; no detection logic)
-- ---------------------------------------------------------------------------

CREATE TABLE surveillance_events (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    market_id UUID NOT NULL REFERENCES markets(id),
    event_type surveillance_event_type NOT NULL,
    user_id UUID REFERENCES users(id),
    order_id UUID REFERENCES orders(id),
    trade_id UUID REFERENCES trades(id),
    details JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX surveillance_market_idx
    ON surveillance_events (market_id, created_at);
CREATE INDEX surveillance_user_idx
    ON surveillance_events (user_id, created_at);

-- ---------------------------------------------------------------------------
-- Tick observability
-- ---------------------------------------------------------------------------

CREATE TABLE ops_alerts (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    alert_type ops_alert_type NOT NULL,
    market_id UUID REFERENCES markets(id),
    due_at TIMESTAMPTZ,
    observed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    UNIQUE (alert_type, market_id, due_at)
);

-- ---------------------------------------------------------------------------
-- Seeded administrative actors
-- ---------------------------------------------------------------------------
-- These are real users so ledger/idempotency rows keep a real actor. The
-- system user was seeded by M1. Roles are migration/owner-only.

INSERT INTO users (id, handle, is_bot) VALUES
    ('00000000-0000-0000-0000-000000000003', 'resolver_bot', TRUE),
    ('00000000-0000-0000-0000-000000000004', 'market_creator_bot', TRUE),
    ('00000000-0000-0000-0000-000000000005', 'dispute_reviewer_bot', TRUE)
ON CONFLICT (id) DO NOTHING;

INSERT INTO admin_roles (user_id, role) VALUES
    ('00000000-0000-0000-0000-000000000003', 'resolver'),
    ('00000000-0000-0000-0000-000000000004', 'market_creator'),
    ('00000000-0000-0000-0000-000000000005', 'dispute_reviewer')
ON CONFLICT DO NOTHING;

COMMENT ON TABLE market_specs IS
    'Immutable after the market leaves draft. Every field is required before open.';
COMMENT ON TABLE market_voids IS
    'One written reason and price for every VOID settlement.';
COMMENT ON TABLE public_log_entries IS
    'Append-only, per-market hash chain. Participant identities are not stored.';
COMMENT ON TABLE admin_audit_log IS
    'Append-only admin audit written by triggers from transaction-local context.';
COMMENT ON TABLE surveillance_events IS
    'Capture-only order and trade observations. No detection or enforcement.';
