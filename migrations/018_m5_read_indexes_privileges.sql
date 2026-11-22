-- M5 read indexes and runtime privileges.

-- Assignment lookups by slug, plus the per-market tag lookup.
CREATE INDEX IF NOT EXISTS market_category_assignments_slug_idx
    ON market_category_assignments (category_slug, market_id);
CREATE INDEX IF NOT EXISTS market_tag_assignments_slug_idx
    ON market_tag_assignments (tag_slug, market_id);
CREATE INDEX IF NOT EXISTS market_tag_assignments_market_idx
    ON market_tag_assignments (market_id);

-- Catalogue and administrative list sorts.
CREATE INDEX IF NOT EXISTS markets_created_idx
    ON markets (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS markets_status_created_idx
    ON markets (status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS market_specs_close_time_idx
    ON market_specs (close_time, market_id)
    WHERE close_time IS NOT NULL;

-- Executed-trade history and rolling 24h aggregates.
CREATE INDEX IF NOT EXISTS trades_market_created_idx
    ON trades (market_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS trades_created_market_idx
    ON trades (created_at, market_id);
CREATE INDEX IF NOT EXISTS trade_legs_trade_outcome_idx
    ON trade_legs (trade_id, outcome)
    INCLUDE (role, price_cents, quantity);

-- Admin read paths.
CREATE INDEX IF NOT EXISTS admin_audit_market_created_idx
    ON admin_audit_log (market_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS account_restrictions_user_started_idx
    ON account_restrictions (user_id, starts_at DESC, id DESC);

-- Runtime catalogue access. Taxonomy rows are read-only.
GRANT SELECT ON
    market_categories,
    market_tags,
    market_category_assignments,
    market_tag_assignments
TO praxis_app;

-- Assignment writes are limited to the existing market transaction. There is
-- no runtime INSERT/UPDATE/DELETE path for taxonomy rows.
GRANT INSERT, DELETE ON
    market_category_assignments,
    market_tag_assignments
TO praxis_app;

-- Admin audit is append-only and owner-written. The role-checked read service
-- is the only HTTP surface, and it needs SELECT.
GRANT SELECT ON admin_audit_log TO praxis_app;

REVOKE UPDATE, TRUNCATE ON
    market_categories,
    market_tags,
    market_category_assignments,
    market_tag_assignments,
    admin_audit_log
FROM praxis_app;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON
    market_categories,
    market_tags
FROM praxis_app;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON admin_audit_log FROM praxis_app;
