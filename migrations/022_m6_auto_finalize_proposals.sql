CREATE OR REPLACE FUNCTION prepare_dispute() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    m markets%ROWTYPE;
    p resolution_proposals%ROWTYPE;
    s market_specs%ROWTYPE;
    eligible BOOLEAN;
BEGIN
    SELECT * INTO m
      FROM markets
     WHERE id = NEW.market_id
     FOR UPDATE;
    SELECT * INTO p
      FROM resolution_proposals
     WHERE id = NEW.proposal_id
     FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'proposal % does not exist', NEW.proposal_id
            USING ERRCODE = '23503';
    END IF;

    IF m.status <> 'proposed' OR p.status <> 'pending' THEN
        RAISE EXCEPTION 'a dispute can be opened only while the market is proposed and the proposal is pending'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'dispute_market_not_proposed';
    END IF;

    IF clock_timestamp() >= p.dispute_window_ends_at THEN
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
         WHERE user_id = NEW.opened_by
           AND market_id = NEW.market_id
           AND account_type = 'user_position'
           AND balance_shares <> 0
    ) INTO eligible;

    IF NOT eligible THEN
        RAISE EXCEPTION 'user % has no current position in market %',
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
    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION oldest_due_market(p_now TIMESTAMPTZ DEFAULT clock_timestamp())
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
        SELECT m.id, p.dispute_window_ends_at, 'proposal_deadline'::text
          FROM markets m
          JOIN resolution_proposals p ON p.market_id = m.id
         WHERE m.status = 'proposed'
           AND p.status = 'pending'
           AND NOT EXISTS (
               SELECT 1 FROM disputes d WHERE d.proposal_id = p.id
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
