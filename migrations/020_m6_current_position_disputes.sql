-- M6: a dispute requires a current position, not merely a historical trade.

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
