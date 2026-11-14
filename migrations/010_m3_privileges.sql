-- PRAXIS M3 — runtime privileges and security-definer ownership.

-- ---------------------------------------------------------------------------
-- M3 writer owns the trigger functions that write protected tables
-- ---------------------------------------------------------------------------

ALTER FUNCTION append_public_log(
    UUID, public_log_event_type, public_actor_kind, UUID, admin_role, JSONB
) OWNER TO praxis_m3_writer;

ALTER FUNCTION prepare_public_log_entry() OWNER TO praxis_m3_writer;

GRANT SELECT, INSERT ON public_log_entries TO praxis_m3_writer;
GRANT SELECT, INSERT ON admin_audit_log TO praxis_m3_writer;
GRANT SELECT, INSERT ON surveillance_events TO praxis_m3_writer;
GRANT USAGE ON SEQUENCE public_log_entries_id_seq TO praxis_m3_writer;
GRANT USAGE ON SEQUENCE admin_audit_log_id_seq TO praxis_m3_writer;
GRANT USAGE ON SEQUENCE surveillance_events_id_seq TO praxis_m3_writer;

GRANT SELECT ON
    markets,
    users,
    market_specs,
    resolution_proposals,
    disputes,
    market_voids,
    admin_roles,
    share_accounts,
    orders,
    trade_legs,
    trades
TO praxis_m3_writer;

-- Functions called by trigger functions that run as the app role.
GRANT EXECUTE ON FUNCTION has_admin_role(UUID, admin_role) TO praxis_app, praxis_m3_writer;
GRANT EXECUTE ON FUNCTION assert_admin_role(UUID, admin_role) TO praxis_app, praxis_m3_writer;
GRANT EXECUTE ON FUNCTION assert_market_openable(UUID) TO praxis_app, praxis_m3_writer;
GRANT EXECUTE ON FUNCTION assert_no_market_conflict(UUID, UUID) TO praxis_app;
GRANT EXECUTE ON FUNCTION assert_no_market_position(UUID, UUID) TO praxis_app, praxis_m3_writer;
GRANT EXECUTE ON FUNCTION cancellation_price(UUID, TIMESTAMPTZ) TO praxis_app, praxis_m3_writer;
GRANT EXECUTE ON FUNCTION public_log_payload_hash(
    UUID, BIGINT, public_log_event_type, public_actor_kind, UUID, admin_role,
    JSONB, TEXT, TIMESTAMPTZ
) TO praxis_m3_writer, praxis_app;
GRANT EXECUTE ON FUNCTION append_public_log(
    UUID, public_log_event_type, public_actor_kind, UUID, admin_role, JSONB
) TO praxis_app;
GRANT EXECUTE ON FUNCTION verify_public_log(UUID) TO praxis_app;
GRANT EXECUTE ON FUNCTION set_admin_context(UUID, admin_role, admin_action_type) TO praxis_app;
GRANT EXECUTE ON FUNCTION oldest_due_market(TIMESTAMPTZ) TO praxis_app;

-- ---------------------------------------------------------------------------
-- App privileges
-- ---------------------------------------------------------------------------

REVOKE ALL ON
    admin_roles,
    market_status_transitions,
    market_specs,
    resolution_proposals,
    disputes,
    market_voids,
    public_log_entries,
    admin_audit_log,
    surveillance_events,
    ops_alerts
FROM praxis_app;

GRANT SELECT ON
    admin_roles,
    market_status_transitions,
    market_specs,
    resolution_proposals,
    disputes,
    market_voids,
    public_log_entries,
    ops_alerts
TO praxis_app;

-- Draft specs are edited by the app; the immutability trigger rejects any
-- change once the market leaves draft.
GRANT INSERT, UPDATE ON market_specs TO praxis_app;

-- Proposal/dispute lifecycle rows are mutable only through their guard
-- triggers.
GRANT INSERT, UPDATE ON resolution_proposals TO praxis_app;
GRANT INSERT, UPDATE ON disputes TO praxis_app;
GRANT INSERT ON market_voids TO praxis_app;

-- Tick writes a staleness alert through the app role. The table is append-only.
GRANT SELECT, INSERT ON ops_alerts TO praxis_app;
GRANT USAGE ON SEQUENCE ops_alerts_id_seq TO praxis_app;

-- Markets: lifecycle columns become app-updatable; the transition trigger is
-- what actually enforces legal edges and role separation.
GRANT UPDATE (
    status,
    resolution,
    resolved_at,
    resolved_by,
    opened_at,
    opened_by,
    closed_at,
    closed_by,
    proposed_at,
    voided_at,
    voided_by
) ON markets TO praxis_app;

-- Keep the protected tables explicitly out of reach.
REVOKE UPDATE, DELETE, TRUNCATE ON public_log_entries FROM praxis_app;
REVOKE UPDATE, DELETE, TRUNCATE ON admin_audit_log FROM praxis_app;
REVOKE UPDATE, DELETE, TRUNCATE ON surveillance_events FROM praxis_app;
REVOKE UPDATE, DELETE, TRUNCATE ON market_voids FROM praxis_app;
REVOKE UPDATE, DELETE, TRUNCATE ON ops_alerts FROM praxis_app;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON admin_roles FROM praxis_app;

-- Role grants and revokes are owner/migration-only.
REVOKE EXECUTE ON FUNCTION grant_admin_role(UUID, UUID, admin_role) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION revoke_admin_role(UUID, UUID, admin_role) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION grant_admin_role(UUID, UUID, admin_role) FROM praxis_app;
REVOKE EXECUTE ON FUNCTION revoke_admin_role(UUID, UUID, admin_role) FROM praxis_app;
