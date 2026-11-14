-- PRAXIS M3 — invariants, state machine, hash chain, audit, surveillance.

-- ---------------------------------------------------------------------------
-- Role helpers
-- ---------------------------------------------------------------------------

CREATE FUNCTION has_admin_role(p_user UUID, p_role admin_role)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT CASE
        WHEN p_role = 'system'
            THEN p_user = '00000000-0000-0000-0000-000000000001'
        ELSE EXISTS (
            SELECT 1 FROM admin_roles
             WHERE user_id = p_user AND role = p_role
        )
    END;
$$;

CREATE FUNCTION assert_admin_role(p_user UUID, p_role admin_role)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NOT has_admin_role(p_user, p_role) THEN
        RAISE EXCEPTION 'actor % does not hold admin role %', p_user, p_role
            USING ERRCODE = '23514',
                  CONSTRAINT = 'admin_role_required';
    END IF;
END;
$$;

CREATE FUNCTION set_admin_context(
    p_actor UUID,
    p_role admin_role,
    p_action admin_action_type
)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM set_config('praxis.actor_id', p_actor::text, true);
    PERFORM set_config('praxis.admin_role', p_role::text, true);
    PERFORM set_config('praxis.action', p_action::text, true);
END;
$$;

-- ---------------------------------------------------------------------------
-- Spec completeness and immutability
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_market_openable(p_market UUID)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    m markets%ROWTYPE;
    s market_specs%ROWTYPE;
BEGIN
    SELECT * INTO m FROM markets WHERE id = p_market;
    IF NOT FOUND OR m.status = 'draft' THEN
        RETURN;
    END IF;

    SELECT * INTO s FROM market_specs WHERE market_id = p_market;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'market % has no market spec', p_market
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_spec_missing';
    END IF;

    IF s.question IS NULL
       OR s.primary_source_name IS NULL
       OR s.primary_source_url IS NULL
       OR s.fallback_source_name IS NULL
       OR s.fallback_source_url IS NULL
       OR s.resolution_timezone IS NULL
       OR s.close_time IS NULL
       OR s.tie_break_rule IS NULL
       OR s.postponement_rule IS NULL
       OR s.cancellation_rule IS NULL
       OR s.max_resolution_time IS NULL
       OR s.dispute_window_minutes IS NULL THEN
        RAISE EXCEPTION 'market % has an incomplete market spec', p_market
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_spec_incomplete';
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_timezone_names
         WHERE name = s.resolution_timezone
    ) THEN
        RAISE EXCEPTION 'market % has unknown timezone %', p_market, s.resolution_timezone
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_spec_timezone';
    END IF;

    IF s.close_time <= now() THEN
        RAISE EXCEPTION 'market % close_time must be in the future', p_market
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_spec_close_time';
    END IF;

    IF s.max_resolution_time <= s.close_time THEN
        RAISE EXCEPTION 'market % max_resolution_time must follow close_time', p_market
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_spec_times';
    END IF;
END;
$$;

CREATE FUNCTION assert_market_spec_complete() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    -- The rulebook is checked when the market leaves draft. Later lifecycle
    -- updates must not re-run the "close_time is in the future" check.
    IF TG_OP = 'INSERT' THEN
        IF NEW.status <> 'draft' THEN
            PERFORM assert_market_openable(NEW.id);
        END IF;
    ELSIF OLD.status = 'draft' AND NEW.status <> 'draft' THEN
        PERFORM assert_market_openable(NEW.id);
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER markets_spec_complete
    AFTER INSERT OR UPDATE ON markets
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_market_spec_complete();

CREATE FUNCTION assert_spec_mutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    market UUID;
    status market_status;
BEGIN
    market := CASE WHEN TG_OP = 'DELETE' THEN OLD.market_id ELSE NEW.market_id END;

    SELECT m.status INTO status FROM markets m WHERE m.id = market;
    IF NOT FOUND THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;

    IF status <> 'draft' THEN
        RAISE EXCEPTION 'market spec % is immutable after open', market
            USING ERRCODE = '55000',
                  CONSTRAINT = 'market_spec_immutable';
    END IF;

    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE TRIGGER market_specs_mutable_only_in_draft
    BEFORE INSERT OR UPDATE OR DELETE ON market_specs
    FOR EACH ROW EXECUTE FUNCTION assert_spec_mutable();

-- ---------------------------------------------------------------------------
-- Market state machine
-- ---------------------------------------------------------------------------

CREATE FUNCTION enforce_market_transition() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    roles admin_role[];
    actor UUID;
    allowed BOOLEAN;
BEGIN
    IF NEW.status = OLD.status THEN
        RETURN NEW;
    END IF;

    SELECT allowed_roles INTO roles
      FROM market_status_transitions
     WHERE from_status = OLD.status
       AND to_status = NEW.status;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'illegal market transition % -> %', OLD.status, NEW.status
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_transition_illegal';
    END IF;

    actor := CASE NEW.status
        WHEN 'open' THEN NEW.opened_by
        WHEN 'closed' THEN NEW.closed_by
        WHEN 'proposed' THEN (
            SELECT proposed_by FROM resolution_proposals WHERE market_id = NEW.id
        )
        WHEN 'resolved' THEN NEW.resolved_by
        WHEN 'voided' THEN NEW.voided_by
        ELSE NULL
    END;

    IF actor IS NULL THEN
        RAISE EXCEPTION 'transition % -> % for market % has no acting user',
            OLD.status, NEW.status, NEW.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_transition_actor_missing';
    END IF;

    IF actor = '00000000-0000-0000-0000-000000000001' THEN
        allowed := 'system' = ANY(roles);
    ELSE
        allowed := EXISTS (
            SELECT 1 FROM admin_roles
             WHERE user_id = actor
               AND role = ANY(roles)
        );
    END IF;

    IF NOT allowed THEN
        RAISE EXCEPTION 'actor % may not move market % from % to %',
            actor, NEW.id, OLD.status, NEW.status
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_transition_role';
    END IF;

    IF NEW.status = 'proposed' AND NOT EXISTS (
        SELECT 1 FROM resolution_proposals WHERE market_id = NEW.id
    ) THEN
        RAISE EXCEPTION 'market % cannot be proposed without a proposal', NEW.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'proposal_missing';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER markets_enforce_transition
    BEFORE UPDATE OF status ON markets
    FOR EACH ROW EXECUTE FUNCTION enforce_market_transition();

CREATE FUNCTION assert_market_lifecycle_records() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.status IN ('proposed', 'resolved') THEN
        IF NOT EXISTS (
            SELECT 1 FROM resolution_proposals WHERE market_id = NEW.id
        ) THEN
            RAISE EXCEPTION 'market % is % without a resolution proposal',
                NEW.id, NEW.status
                USING ERRCODE = '23514',
                      CONSTRAINT = 'proposal_missing';
        END IF;
    END IF;

    IF NEW.status = 'resolved' AND EXISTS (
        SELECT 1 FROM resolution_proposals
         WHERE market_id = NEW.id AND status <> 'finalized'
    ) THEN
        RAISE EXCEPTION 'market % is resolved but its proposal is not finalized', NEW.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'proposal_not_finalized';
    END IF;

    IF NEW.status = 'voided' AND NEW.proposed_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM resolution_proposals
         WHERE market_id = NEW.id AND status <> 'finalized'
    ) THEN
        RAISE EXCEPTION 'market % is voided but its proposal is not finalized', NEW.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'proposal_not_finalized';
    END IF;

    IF NEW.status = 'voided' AND NOT EXISTS (
        SELECT 1 FROM market_voids WHERE market_id = NEW.id
    ) THEN
        RAISE EXCEPTION 'market % is voided without a written void record', NEW.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_void_missing';
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER markets_lifecycle_records
    AFTER INSERT OR UPDATE ON markets
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_market_lifecycle_records();

-- ---------------------------------------------------------------------------
-- Conflict of interest
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_no_market_conflict(p_user UUID, p_market UUID)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM assert_admin_role(p_user, 'resolver');

    IF EXISTS (
        SELECT 1 FROM share_accounts
         WHERE user_id = p_user AND market_id = p_market
           AND balance_shares <> 0
    ) THEN
        RAISE EXCEPTION 'admin conflict of interest: position'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'admin_conflict_of_interest';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM trade_legs tl
          JOIN orders o ON o.id = tl.order_id
         WHERE o.market_id = p_market AND o.user_id = p_user
    ) THEN
        RAISE EXCEPTION 'admin conflict of interest: trade'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'admin_conflict_of_interest';
    END IF;

    IF EXISTS (
        SELECT 1 FROM orders
         WHERE user_id = p_user AND market_id = p_market
           AND status IN ('open', 'partially_filled')
    ) THEN
        RAISE EXCEPTION 'admin conflict of interest: open order'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'admin_conflict_of_interest';
    END IF;
END;
$$;

-- A reviewer need not hold the resolver role. This variant checks conflict
-- without assuming which admin role the caller holds.
CREATE FUNCTION assert_no_market_position(p_user UUID, p_market UUID)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM share_accounts
         WHERE user_id = p_user AND market_id = p_market
           AND balance_shares <> 0
    ) THEN
        RAISE EXCEPTION 'admin conflict of interest: position'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'admin_conflict_of_interest';
    END IF;

    IF EXISTS (
        SELECT 1
          FROM trade_legs tl
          JOIN orders o ON o.id = tl.order_id
         WHERE o.market_id = p_market AND o.user_id = p_user
    ) THEN
        RAISE EXCEPTION 'admin conflict of interest: trade'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'admin_conflict_of_interest';
    END IF;

    IF EXISTS (
        SELECT 1 FROM orders
         WHERE user_id = p_user AND market_id = p_market
           AND status IN ('open', 'partially_filled')
    ) THEN
        RAISE EXCEPTION 'admin conflict of interest: open order'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'admin_conflict_of_interest';
    END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- Cancellation price
-- ---------------------------------------------------------------------------

CREATE FUNCTION cancellation_price(p_market UUID, p_at TIMESTAMPTZ)
RETURNS SMALLINT
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    s market_specs%ROWTYPE;
    m markets%ROWTYPE;
    price SMALLINT;
    cutoff TIMESTAMPTZ;
BEGIN
    SELECT * INTO s FROM market_specs WHERE market_id = p_market;
    IF NOT FOUND OR s.cancellation_rule IS NULL THEN
        RAISE EXCEPTION 'market % has no cancellation rule', p_market
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_spec_incomplete';
    END IF;

    IF s.cancellation_rule = 'void_at_price' THEN
        RETURN s.cancellation_void_price_cents;
    END IF;

    SELECT * INTO m FROM markets WHERE id = p_market;
    cutoff := COALESCE(m.closed_at, p_at);

    SELECT tl.price_cents INTO price
      FROM trades t
      JOIN trade_legs tl ON tl.trade_id = t.id AND tl.role = 'taker'
     WHERE t.market_id = p_market
       AND t.created_at <= cutoff
     ORDER BY t.created_at DESC, t.id DESC
     LIMIT 1;

    RETURN COALESCE(price, s.last_trade_fallback_price_cents, 50);
END;
$$;

-- ---------------------------------------------------------------------------
-- Resolution proposals
-- ---------------------------------------------------------------------------

CREATE FUNCTION prepare_resolution_proposal() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    status market_status;
    s market_specs%ROWTYPE;
    expected SMALLINT;
BEGIN
    SELECT markets.status INTO status FROM markets WHERE id = NEW.market_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'market % does not exist', NEW.market_id
            USING ERRCODE = '23503';
    END IF;

    IF status <> 'closed' THEN
        RAISE EXCEPTION 'resolution can be proposed only for a closed market (market is %)', status
            USING ERRCODE = '23514',
                  CONSTRAINT = 'proposal_market_not_closed';
    END IF;

    PERFORM assert_admin_role(NEW.proposed_by, 'resolver');
    PERFORM assert_no_market_position(NEW.proposed_by, NEW.market_id);

    SELECT * INTO s FROM market_specs WHERE market_id = NEW.market_id;
    IF NOT FOUND OR s.dispute_window_minutes IS NULL THEN
        RAISE EXCEPTION 'market % has an incomplete spec', NEW.market_id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_spec_incomplete';
    END IF;

    NEW.proposed_at := clock_timestamp();
    NEW.dispute_window_ends_at := NEW.proposed_at
        + make_interval(mins => s.dispute_window_minutes);
    NEW.status := 'pending';
    NEW.finalized_at := NULL;
    NEW.finalized_by := NULL;

    IF NEW.outcome = 'VOID' THEN
        expected := cancellation_price(NEW.market_id, NEW.proposed_at);
        IF NEW.settlement_price_cents <> expected THEN
            RAISE EXCEPTION 'VOID proposal price % does not match cancellation price %',
                NEW.settlement_price_cents, expected
                USING ERRCODE = '23514',
                      CONSTRAINT = 'proposal_void_price_mismatch';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER resolution_proposals_prepare
    BEFORE INSERT ON resolution_proposals
    FOR EACH ROW EXECUTE FUNCTION prepare_resolution_proposal();

CREATE FUNCTION assert_proposal_update() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.market_id IS DISTINCT FROM OLD.market_id
       OR NEW.outcome IS DISTINCT FROM OLD.outcome
       OR NEW.evidence_url IS DISTINCT FROM OLD.evidence_url
       OR NEW.notes IS DISTINCT FROM OLD.notes
       OR NEW.settlement_price_cents IS DISTINCT FROM OLD.settlement_price_cents
       OR NEW.proposed_by IS DISTINCT FROM OLD.proposed_by
       OR NEW.proposed_at IS DISTINCT FROM OLD.proposed_at
       OR NEW.dispute_window_ends_at IS DISTINCT FROM OLD.dispute_window_ends_at THEN
        RAISE EXCEPTION 'resolution proposal % is immutable', OLD.id
            USING ERRCODE = '55000',
                  CONSTRAINT = 'proposal_immutable';
    END IF;

    IF NEW.status <> OLD.status THEN
        IF NOT (
            (OLD.status = 'pending' AND NEW.status IN ('disputed', 'finalized'))
            OR (OLD.status = 'disputed' AND NEW.status = 'finalized')
        ) THEN
            RAISE EXCEPTION 'illegal proposal transition % -> %', OLD.status, NEW.status
                USING ERRCODE = '23514',
                      CONSTRAINT = 'proposal_transition_illegal';
        END IF;
    END IF;

    IF NEW.status = 'disputed' AND NOT EXISTS (
        SELECT 1 FROM disputes WHERE proposal_id = NEW.id
    ) THEN
        RAISE EXCEPTION 'proposal % is disputed without a dispute row', NEW.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'dispute_missing';
    END IF;

    IF NEW.status = 'finalized' THEN
        IF EXISTS (
            SELECT 1 FROM disputes
             WHERE proposal_id = NEW.id AND status = 'open'
        ) THEN
            RAISE EXCEPTION 'proposal % cannot finalize while a dispute is open', NEW.id
                USING ERRCODE = '23514',
                      CONSTRAINT = 'proposal_dispute_open';
        END IF;

        IF NEW.finalized_by <> '00000000-0000-0000-0000-000000000001' THEN
            IF NOT (
                has_admin_role(NEW.finalized_by, 'resolver')
                OR has_admin_role(NEW.finalized_by, 'dispute_reviewer')
            ) THEN
                RAISE EXCEPTION 'actor % may not finalize a proposal', NEW.finalized_by
                    USING ERRCODE = '23514',
                          CONSTRAINT = 'admin_role_required';
            END IF;
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER resolution_proposals_update_guard
    BEFORE UPDATE ON resolution_proposals
    FOR EACH ROW EXECUTE FUNCTION assert_proposal_update();

CREATE FUNCTION reject_proposal_delete() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'resolution proposals are append-only'
        USING ERRCODE = '55000',
              CONSTRAINT = 'm3_append_only';
END;
$$;

CREATE TRIGGER resolution_proposals_no_delete
    BEFORE DELETE ON resolution_proposals
    FOR EACH ROW EXECUTE FUNCTION reject_proposal_delete();

-- ---------------------------------------------------------------------------
-- Disputes
-- ---------------------------------------------------------------------------

CREATE FUNCTION prepare_dispute() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    m markets%ROWTYPE;
    p resolution_proposals%ROWTYPE;
    s market_specs%ROWTYPE;
    eligible BOOLEAN;
BEGIN
    SELECT * INTO m FROM markets WHERE id = NEW.market_id;
    SELECT * INTO p FROM resolution_proposals WHERE id = NEW.proposal_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'proposal % does not exist', NEW.proposal_id
            USING ERRCODE = '23503';
    END IF;

    IF m.status <> 'proposed' OR p.status <> 'pending' THEN
        RAISE EXCEPTION 'a dispute can be opened only while the market is proposed and the proposal is pending'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'dispute_market_not_proposed';
    END IF;

    IF clock_timestamp() > p.dispute_window_ends_at THEN
        RAISE EXCEPTION 'the dispute window for market % has closed', NEW.market_id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'dispute_window_closed';
    END IF;

    IF NEW.opened_by = p.proposed_by THEN
        RAISE EXCEPTION 'the proposal author cannot open a dispute on the same market'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'dispute_self';
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM share_accounts
         WHERE user_id = NEW.opened_by AND market_id = NEW.market_id
           AND balance_shares <> 0
    ) OR EXISTS (
        SELECT 1
          FROM trade_legs tl
          JOIN orders o ON o.id = tl.order_id
         WHERE o.market_id = NEW.market_id AND o.user_id = NEW.opened_by
    ) INTO eligible;

    IF NOT eligible THEN
        RAISE EXCEPTION 'user % has no position or trade history in market %',
            NEW.opened_by, NEW.market_id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'dispute_opener_ineligible';
    END IF;

    SELECT * INTO s FROM market_specs WHERE market_id = NEW.market_id;
    IF NOT FOUND OR s.dispute_decision_deadline_minutes IS NULL THEN
        RAISE EXCEPTION 'market % has an incomplete spec', NEW.market_id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_spec_incomplete';
    END IF;

    NEW.opened_at := clock_timestamp();
    NEW.decision_deadline_at := NEW.opened_at
        + make_interval(mins => s.dispute_decision_deadline_minutes);
    NEW.status := 'open';
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.reasoning := NULL;
    NEW.decision_outcome := NULL;

    RETURN NEW;
END;
$$;

CREATE TRIGGER disputes_prepare
    BEFORE INSERT ON disputes
    FOR EACH ROW EXECUTE FUNCTION prepare_dispute();

CREATE FUNCTION assert_dispute_update() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    p resolution_proposals%ROWTYPE;
BEGIN
    IF NEW.market_id IS DISTINCT FROM OLD.market_id
       OR NEW.proposal_id IS DISTINCT FROM OLD.proposal_id
       OR NEW.opened_by IS DISTINCT FROM OLD.opened_by
       OR NEW.reason IS DISTINCT FROM OLD.reason
       OR NEW.opened_at IS DISTINCT FROM OLD.opened_at
       OR NEW.decision_deadline_at IS DISTINCT FROM OLD.decision_deadline_at THEN
        RAISE EXCEPTION 'dispute % identity fields are immutable', OLD.id
            USING ERRCODE = '55000',
                  CONSTRAINT = 'dispute_immutable';
    END IF;

    IF OLD.status <> 'open' THEN
        RAISE EXCEPTION 'dispute % is already decided', OLD.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'dispute_not_open';
    END IF;

    IF NEW.status = 'open' THEN
        RETURN NEW;
    END IF;

    SELECT * INTO p FROM resolution_proposals WHERE id = NEW.proposal_id;

    IF NEW.status = 'auto_rejected' THEN
        IF NEW.decided_by IS NOT NULL THEN
            RAISE EXCEPTION 'an auto-rejected dispute has no human decider'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'dispute_decision_shape';
        END IF;
        IF NEW.decision_outcome IS NOT NULL THEN
            RAISE EXCEPTION 'an auto-rejected dispute has no new outcome'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'dispute_decision_shape';
        END IF;
    ELSE
        IF NEW.decided_by IS NULL THEN
            RAISE EXCEPTION 'a human dispute decision requires a reviewer'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'dispute_decision_shape';
        END IF;

        PERFORM assert_admin_role(NEW.decided_by, 'dispute_reviewer');
        PERFORM assert_no_market_position(NEW.decided_by, NEW.market_id);

        IF NEW.decided_by = p.proposed_by THEN
            RAISE EXCEPTION 'the proposal author cannot decide the dispute'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'dispute_self_decision';
        END IF;

        IF NEW.decided_by = NEW.opened_by THEN
            RAISE EXCEPTION 'the dispute opener cannot decide the dispute'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'dispute_self_decision';
        END IF;

        IF NEW.decided_at IS NULL OR NEW.decided_at > NEW.decision_deadline_at THEN
            RAISE EXCEPTION 'the dispute decision deadline has passed'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'dispute_decision_late';
        END IF;

        IF NEW.status = 'upheld' AND NEW.decision_outcome IS NULL THEN
            RAISE EXCEPTION 'an upheld dispute requires a new outcome'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'dispute_decision_shape';
        END IF;

        IF NEW.status = 'rejected' AND NEW.decision_outcome IS NOT NULL THEN
            RAISE EXCEPTION 'a rejected dispute keeps the proposal outcome'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'dispute_decision_shape';
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER disputes_update_guard
    BEFORE UPDATE ON disputes
    FOR EACH ROW EXECUTE FUNCTION assert_dispute_update();

CREATE TRIGGER disputes_no_delete
    BEFORE DELETE ON disputes
    FOR EACH ROW EXECUTE FUNCTION reject_proposal_delete();

-- ---------------------------------------------------------------------------
-- Written void record
-- ---------------------------------------------------------------------------

CREATE FUNCTION prepare_market_void() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    status market_status;
    expected SMALLINT;
BEGIN
    SELECT markets.status INTO status FROM markets WHERE id = NEW.market_id;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'market % does not exist', NEW.market_id
            USING ERRCODE = '23503';
    END IF;

    expected := cancellation_price(
        NEW.market_id,
        clock_timestamp()
    );

    IF NEW.void_price_cents <> expected THEN
        RAISE EXCEPTION 'void price % does not match cancellation price %',
            NEW.void_price_cents, expected
            USING ERRCODE = '23514',
                  CONSTRAINT = 'void_price_mismatch';
    END IF;

    IF NEW.source = 'timeout' THEN
        IF NEW.actor_id <> '00000000-0000-0000-0000-000000000001' THEN
            RAISE EXCEPTION 'a timeout void is written by the system actor'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'void_actor_invalid';
        END IF;
    ELSIF NEW.source = 'emergency' THEN
        PERFORM assert_admin_role(NEW.actor_id, 'dispute_reviewer');
        PERFORM assert_no_market_position(NEW.actor_id, NEW.market_id);
        IF status NOT IN ('open', 'closed') THEN
            RAISE EXCEPTION 'emergency void requires an open or closed market'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'void_actor_invalid';
        END IF;
    ELSIF NEW.source = 'dispute' THEN
        IF NEW.actor_id <> '00000000-0000-0000-0000-000000000001' THEN
            PERFORM assert_admin_role(NEW.actor_id, 'dispute_reviewer');
        END IF;
    ELSE
        IF NEW.actor_id <> '00000000-0000-0000-0000-000000000001' THEN
            IF NOT (
                has_admin_role(NEW.actor_id, 'resolver')
                OR has_admin_role(NEW.actor_id, 'dispute_reviewer')
            ) THEN
                RAISE EXCEPTION 'actor % may not write a proposal void', NEW.actor_id
                    USING ERRCODE = '23514',
                          CONSTRAINT = 'admin_role_required';
            END IF;
        END IF;
    END IF;

    NEW.created_at := clock_timestamp();
    RETURN NEW;
END;
$$;

CREATE TRIGGER market_voids_prepare
    BEFORE INSERT ON market_voids
    FOR EACH ROW EXECUTE FUNCTION prepare_market_void();

CREATE FUNCTION assert_void_settlement_price() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    void_price SMALLINT;
BEGIN
    IF NEW.resolution <> 'VOID' THEN
        RETURN NULL;
    END IF;

    SELECT void_price_cents INTO void_price
      FROM market_voids WHERE market_id = NEW.market_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'VOID settlement for market % has no market_voids row', NEW.market_id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_void_missing';
    END IF;

    IF NEW.settlement_price_cents <> void_price THEN
        RAISE EXCEPTION 'VOID settlement price % does not match written void price %',
            NEW.settlement_price_cents, void_price
            USING ERRCODE = '23514',
                  CONSTRAINT = 'settlement_void_price_mismatch';
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER settlements_void_price_matches
    AFTER INSERT ON settlements
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_void_settlement_price();

-- ---------------------------------------------------------------------------
-- Public log hash chain
-- ---------------------------------------------------------------------------

CREATE FUNCTION public_log_payload_hash(
    p_market UUID,
    p_sequence BIGINT,
    p_event_type public_log_event_type,
    p_actor_kind public_actor_kind,
    p_actor_id UUID,
    p_actor_role admin_role,
    p_payload JSONB,
    p_previous_hash TEXT,
    p_created_at TIMESTAMPTZ
)
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT encode(
        digest(
            convert_to(
                jsonb_build_object(
                    'version', 1,
                    'marketId', p_market,
                    'sequence', p_sequence,
                    'eventType', p_event_type,
                    'actor', CASE
                        WHEN p_actor_kind = 'participant'
                            THEN jsonb_build_object(
                                'kind', 'participant',
                                'label', 'market participant'
                            )
                        ELSE jsonb_build_object(
                            'kind', p_actor_kind,
                            'id', p_actor_id,
                            'role', p_actor_role
                        )
                    END,
                    'payload', p_payload,
                    'previousHash', p_previous_hash,
                    'createdAt', to_char(
                        p_created_at AT TIME ZONE 'UTC',
                        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                    )
                )::text,
                'UTF8'
            ),
            'sha256'
        ),
        'hex'
    );
$$;

CREATE FUNCTION prepare_public_log_entry() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    previous public_log_entries%ROWTYPE;
BEGIN
    PERFORM pg_advisory_xact_lock(
        hashtextextended('praxis:public-log:' || NEW.market_id::text, 0)
    );

    SELECT * INTO previous
      FROM public_log_entries
     WHERE market_id = NEW.market_id
     ORDER BY sequence DESC
     LIMIT 1;

    IF FOUND THEN
        NEW.sequence := previous.sequence + 1;
        NEW.previous_hash := previous.entry_hash;
    ELSE
        NEW.sequence := 1;
        NEW.previous_hash := repeat('0', 64);
    END IF;

    NEW.created_at := clock_timestamp();
    NEW.entry_hash := public_log_payload_hash(
        NEW.market_id,
        NEW.sequence,
        NEW.event_type,
        NEW.actor_kind,
        NEW.actor_id,
        NEW.actor_role,
        NEW.payload,
        NEW.previous_hash,
        NEW.created_at
    );

    RETURN NEW;
END;
$$;

CREATE TRIGGER public_log_entries_prepare
    BEFORE INSERT ON public_log_entries
    FOR EACH ROW EXECUTE FUNCTION prepare_public_log_entry();

CREATE FUNCTION append_public_log(
    p_market UUID,
    p_event_type public_log_event_type,
    p_actor_kind public_actor_kind,
    p_actor_id UUID,
    p_actor_role admin_role,
    p_payload JSONB
)
RETURNS public_log_entries
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    entry public_log_entries%ROWTYPE;
BEGIN
    IF p_actor_kind = 'participant' THEN
        IF p_actor_id IS NOT NULL OR p_actor_role IS NOT NULL THEN
            RAISE EXCEPTION 'participant log events must not carry an identity'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'public_log_actor_shape';
        END IF;
    ELSIF p_actor_kind = 'admin' THEN
        IF p_actor_id IS NULL OR p_actor_role IS NULL
           OR p_actor_role = 'system' THEN
            RAISE EXCEPTION 'admin log events require an id and non-system role'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'public_log_actor_shape';
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM admin_roles
             WHERE user_id = p_actor_id AND role = p_actor_role
        ) THEN
            RAISE EXCEPTION 'actor % does not hold role %', p_actor_id, p_actor_role
                USING ERRCODE = '23514',
                      CONSTRAINT = 'admin_role_required';
        END IF;
    ELSIF p_actor_kind = 'system' THEN
        IF p_actor_id <> '00000000-0000-0000-0000-000000000001'
           OR p_actor_role <> 'system' THEN
            RAISE EXCEPTION 'system log events use the seeded system actor'
                USING ERRCODE = '23514',
                      CONSTRAINT = 'public_log_actor_shape';
        END IF;
    ELSE
        RAISE EXCEPTION 'unknown public actor kind'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'public_log_actor_shape';
    END IF;

    INSERT INTO public_log_entries
        (market_id, sequence, event_type, actor_kind, actor_id, actor_role,
         payload, previous_hash, entry_hash)
    VALUES
        (p_market, 0, p_event_type, p_actor_kind, p_actor_id, p_actor_role,
         COALESCE(p_payload, '{}'::jsonb), repeat('0', 64), repeat('0', 64))
    RETURNING * INTO entry;

    RETURN entry;
END;
$$;

CREATE FUNCTION verify_public_log(p_market UUID)
RETURNS TABLE (
    ok BOOLEAN,
    entries_checked INTEGER,
    first_broken_sequence BIGINT,
    reason TEXT
)
LANGUAGE plpgsql
STABLE
SET search_path = public, pg_temp
AS $$
DECLARE
    entry public_log_entries%ROWTYPE;
    expected_previous TEXT := repeat('0', 64);
    expected_sequence BIGINT := 1;
    checked INTEGER := 0;
    computed TEXT;
BEGIN
    FOR entry IN
        SELECT * FROM public_log_entries
         WHERE market_id = p_market
         ORDER BY sequence
    LOOP
        checked := checked + 1;

        IF entry.sequence <> expected_sequence THEN
            RETURN QUERY SELECT false, checked, entry.sequence, 'sequence gap'::text;
            RETURN;
        END IF;

        IF entry.previous_hash::text <> expected_previous THEN
            RETURN QUERY SELECT false, checked, entry.sequence, 'previous hash mismatch'::text;
            RETURN;
        END IF;

        computed := public_log_payload_hash(
            entry.market_id,
            entry.sequence,
            entry.event_type,
            entry.actor_kind,
            entry.actor_id,
            entry.actor_role,
            entry.payload,
            entry.previous_hash,
            entry.created_at
        );

        IF entry.entry_hash::text <> computed THEN
            RETURN QUERY SELECT false, checked, entry.sequence, 'entry hash mismatch'::text;
            RETURN;
        END IF;

        expected_previous := entry.entry_hash::text;
        expected_sequence := expected_sequence + 1;
    END LOOP;

    RETURN QUERY SELECT true, checked, NULL::bigint, NULL::text;
END;
$$;

-- ---------------------------------------------------------------------------
-- Append-only guards
-- ---------------------------------------------------------------------------

CREATE FUNCTION reject_m3_mutation() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION
        '% is append-only; % is not permitted', TG_TABLE_NAME, TG_OP
        USING ERRCODE = '55000',
              CONSTRAINT = 'm3_append_only';
END;
$$;

CREATE TRIGGER public_log_entries_append_only
    BEFORE UPDATE OR DELETE ON public_log_entries
    FOR EACH ROW EXECUTE FUNCTION reject_m3_mutation();
CREATE TRIGGER public_log_entries_no_truncate
    BEFORE TRUNCATE ON public_log_entries
    FOR EACH STATEMENT EXECUTE FUNCTION reject_m3_mutation();

CREATE TRIGGER admin_audit_log_append_only
    BEFORE UPDATE OR DELETE ON admin_audit_log
    FOR EACH ROW EXECUTE FUNCTION reject_m3_mutation();
CREATE TRIGGER admin_audit_log_no_truncate
    BEFORE TRUNCATE ON admin_audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION reject_m3_mutation();

CREATE TRIGGER surveillance_events_append_only
    BEFORE UPDATE OR DELETE ON surveillance_events
    FOR EACH ROW EXECUTE FUNCTION reject_m3_mutation();
CREATE TRIGGER surveillance_events_no_truncate
    BEFORE TRUNCATE ON surveillance_events
    FOR EACH STATEMENT EXECUTE FUNCTION reject_m3_mutation();

CREATE TRIGGER market_voids_append_only
    BEFORE UPDATE OR DELETE ON market_voids
    FOR EACH ROW EXECUTE FUNCTION reject_m3_mutation();
CREATE TRIGGER market_voids_no_truncate
    BEFORE TRUNCATE ON market_voids
    FOR EACH STATEMENT EXECUTE FUNCTION reject_m3_mutation();

CREATE TRIGGER ops_alerts_append_only
    BEFORE UPDATE OR DELETE ON ops_alerts
    FOR EACH ROW EXECUTE FUNCTION reject_m3_mutation();
CREATE TRIGGER ops_alerts_no_truncate
    BEFORE TRUNCATE ON ops_alerts
    FOR EACH STATEMENT EXECUTE FUNCTION reject_m3_mutation();

-- ---------------------------------------------------------------------------
-- Audit triggers
-- ---------------------------------------------------------------------------

CREATE FUNCTION write_admin_audit() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    actor_text TEXT;
    role_text TEXT;
    action_text TEXT;
    audit_market UUID;
    audit_target TEXT;
    audit_target_id TEXT;
    new_json JSONB;
    old_json JSONB;
    row_json JSONB;
BEGIN
    actor_text := current_setting('praxis.actor_id', true);
    role_text := current_setting('praxis.admin_role', true);
    action_text := current_setting('praxis.action', true);

    IF actor_text IS NULL OR actor_text = ''
       OR role_text IS NULL OR role_text = ''
       OR action_text IS NULL OR action_text = '' THEN
        RETURN NULL;
    END IF;

    IF TG_OP IN ('INSERT', 'UPDATE') THEN
        new_json := to_jsonb(NEW);
        row_json := new_json;
    END IF;
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
        old_json := to_jsonb(OLD);
        row_json := old_json;
    END IF;

    IF TG_TABLE_NAME = 'markets' THEN
        audit_market := (row_json->>'id')::uuid;
        audit_target := 'markets';
        audit_target_id := row_json->>'id';
    ELSIF TG_TABLE_NAME = 'market_specs' THEN
        audit_market := (row_json->>'market_id')::uuid;
        audit_target := 'market_specs';
        audit_target_id := row_json->>'market_id';
    ELSIF TG_TABLE_NAME = 'resolution_proposals' THEN
        audit_market := (row_json->>'market_id')::uuid;
        audit_target := 'resolution_proposals';
        audit_target_id := row_json->>'id';
    ELSIF TG_TABLE_NAME = 'disputes' THEN
        audit_market := (row_json->>'market_id')::uuid;
        audit_target := 'disputes';
        audit_target_id := row_json->>'id';
    ELSIF TG_TABLE_NAME = 'market_voids' THEN
        audit_market := (row_json->>'market_id')::uuid;
        audit_target := 'market_voids';
        audit_target_id := row_json->>'market_id';
    ELSIF TG_TABLE_NAME = 'admin_roles' THEN
        audit_market := NULL;
        audit_target := 'admin_roles';
        audit_target_id := (row_json->>'user_id') || ':' || (row_json->>'role');
    ELSE
        RETURN NULL;
    END IF;

    INSERT INTO admin_audit_log
        (actor_id, actor_role, action, market_id, target_table, target_id,
         before_state, after_state)
    VALUES
        (actor_text::uuid, role_text::admin_role, action_text::admin_action_type,
         audit_market, audit_target, audit_target_id,
         old_json, new_json);

    RETURN NULL;
END;
$$;

ALTER FUNCTION write_admin_audit() OWNER TO praxis_m3_writer;

CREATE TRIGGER markets_admin_audit
    AFTER INSERT OR UPDATE OR DELETE ON markets
    FOR EACH ROW EXECUTE FUNCTION write_admin_audit();
CREATE TRIGGER market_specs_admin_audit
    AFTER INSERT OR UPDATE OR DELETE ON market_specs
    FOR EACH ROW EXECUTE FUNCTION write_admin_audit();
CREATE TRIGGER resolution_proposals_admin_audit
    AFTER INSERT OR UPDATE OR DELETE ON resolution_proposals
    FOR EACH ROW EXECUTE FUNCTION write_admin_audit();
CREATE TRIGGER disputes_admin_audit
    AFTER INSERT OR UPDATE OR DELETE ON disputes
    FOR EACH ROW EXECUTE FUNCTION write_admin_audit();
CREATE TRIGGER market_voids_admin_audit
    AFTER INSERT OR DELETE ON market_voids
    FOR EACH ROW EXECUTE FUNCTION write_admin_audit();
CREATE TRIGGER admin_roles_admin_audit
    AFTER INSERT OR UPDATE OR DELETE ON admin_roles
    FOR EACH ROW EXECUTE FUNCTION write_admin_audit();

-- ---------------------------------------------------------------------------
-- Surveillance capture
-- ---------------------------------------------------------------------------

CREATE FUNCTION capture_surveillance_event() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF TG_TABLE_NAME = 'orders' AND TG_OP = 'INSERT' THEN
        INSERT INTO surveillance_events
            (market_id, event_type, user_id, order_id, details)
        VALUES (
            NEW.market_id,
            'order_placed',
            NEW.user_id,
            NEW.id,
            jsonb_build_object(
                'side', NEW.side,
                'outcome', NEW.outcome,
                'priceCents', NEW.price_cents,
                'quantity', NEW.quantity,
                'remainingQuantity', NEW.remaining_quantity,
                'status', NEW.status,
                'feeBps', NEW.fee_bps
            )
        );
    ELSIF TG_TABLE_NAME = 'orders' THEN
        INSERT INTO surveillance_events
            (market_id, event_type, user_id, order_id, details)
        VALUES (
            NEW.market_id,
            'order_updated',
            NEW.user_id,
            NEW.id,
            jsonb_build_object(
                'side', NEW.side,
                'outcome', NEW.outcome,
                'priceCents', NEW.price_cents,
                'quantity', NEW.quantity,
                'filledQuantity', NEW.filled_quantity,
                'remainingQuantity', NEW.remaining_quantity,
                'reservedCents', NEW.reserved_cents,
                'reservedShares', NEW.reserved_shares,
                'status', NEW.status
            )
        );
    ELSIF TG_TABLE_NAME = 'trades' THEN
        INSERT INTO surveillance_events
            (market_id, event_type, trade_id, details)
        VALUES (
            NEW.market_id,
            'trade',
            NEW.id,
            jsonb_build_object(
                'kind', NEW.kind,
                'quantity', NEW.quantity,
                'feeBps', NEW.fee_bps,
                'takerOrderId', NEW.taker_order_id,
                'makerOrderId', NEW.maker_order_id
            )
        );
    END IF;

    RETURN NULL;
END;
$$;

ALTER FUNCTION capture_surveillance_event() OWNER TO praxis_m3_writer;

CREATE TRIGGER orders_surveillance_insert
    AFTER INSERT ON orders
    FOR EACH ROW EXECUTE FUNCTION capture_surveillance_event();
CREATE TRIGGER orders_surveillance_update
    AFTER UPDATE OF status, filled_quantity, remaining_quantity ON orders
    FOR EACH ROW EXECUTE FUNCTION capture_surveillance_event();
CREATE TRIGGER trades_surveillance_insert
    AFTER INSERT ON trades
    FOR EACH ROW EXECUTE FUNCTION capture_surveillance_event();

-- ---------------------------------------------------------------------------
-- Owner-only role grant/revoke helpers (audited)
-- ---------------------------------------------------------------------------

CREATE FUNCTION grant_admin_role(
    p_actor UUID,
    p_target UUID,
    p_role admin_role
)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_role = 'system' THEN
        RAISE EXCEPTION 'the system role cannot be granted'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'admin_roles_no_system';
    END IF;

    PERFORM set_admin_context(p_actor, p_role, 'admin_role.grant');

    INSERT INTO admin_roles (user_id, role, granted_by)
    VALUES (p_target, p_role, p_actor)
    ON CONFLICT DO NOTHING;
END;
$$;

CREATE FUNCTION revoke_admin_role(
    p_actor UUID,
    p_target UUID,
    p_role admin_role
)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    PERFORM set_admin_context(p_actor, p_role, 'admin_role.revoke');

    DELETE FROM admin_roles
     WHERE user_id = p_target AND role = p_role;
END;
$$;

-- ---------------------------------------------------------------------------
-- Due-market query used by tick and staleness alerting
-- ---------------------------------------------------------------------------

CREATE FUNCTION oldest_due_market(p_now TIMESTAMPTZ DEFAULT clock_timestamp())
RETURNS TABLE (market_id UUID, due_at TIMESTAMPTZ, phase TEXT)
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    WITH due AS (
        SELECT m.id AS market_id, s.close_time AS due_at, 'close'::text AS phase
          FROM markets m
          JOIN market_specs s ON s.market_id = m.id
         WHERE m.status = 'open'
           AND s.close_time IS NOT NULL
        UNION ALL
        SELECT m.id, s.max_resolution_time, 'timeout'::text
          FROM markets m
          JOIN market_specs s ON s.market_id = m.id
         WHERE m.status = 'closed'
           AND s.max_resolution_time IS NOT NULL
           AND NOT EXISTS (
               SELECT 1 FROM resolution_proposals p WHERE p.market_id = m.id
           )
        UNION ALL
        SELECT m.id, d.decision_deadline_at, 'dispute_deadline'::text
          FROM markets m
          JOIN disputes d ON d.market_id = m.id
         WHERE m.status = 'proposed'
           AND d.status = 'open'
    )
    SELECT due.market_id, due.due_at, due.phase
      FROM due
     WHERE due.due_at <= p_now
     ORDER BY due.due_at, due.market_id
     LIMIT 1;
$$;

-- ---------------------------------------------------------------------------
-- Internal function execute revocation
-- ---------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION has_admin_role(UUID, admin_role) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_admin_role(UUID, admin_role) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_market_openable(UUID) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_market_spec_complete() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_spec_mutable() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION enforce_market_transition() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_market_lifecycle_records() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_no_market_conflict(UUID, UUID) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_no_market_position(UUID, UUID) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION cancellation_price(UUID, TIMESTAMPTZ) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION prepare_resolution_proposal() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_proposal_update() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION reject_proposal_delete() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION prepare_dispute() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_dispute_update() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION prepare_market_void() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_void_settlement_price() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public_log_payload_hash(UUID, BIGINT, public_log_event_type, public_actor_kind, UUID, admin_role, JSONB, TEXT, TIMESTAMPTZ) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION prepare_public_log_entry() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION append_public_log(UUID, public_log_event_type, public_actor_kind, UUID, admin_role, JSONB) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION verify_public_log(UUID) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION reject_m3_mutation() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION write_admin_audit() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION capture_surveillance_event() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION grant_admin_role(UUID, UUID, admin_role) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION revoke_admin_role(UUID, UUID, admin_role) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION oldest_due_market(TIMESTAMPTZ) FROM PUBLIC;
