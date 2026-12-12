-- Reject orders at the scheduled close time even if the tick has not yet
-- updated the market status.
CREATE OR REPLACE FUNCTION assert_order_market_open() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    market_status market_status;
    market_fee INTEGER;
    market_close_time TIMESTAMPTZ;
BEGIN
    SELECT m.status, m.taker_fee_bps, s.close_time
      INTO market_status, market_fee, market_close_time
      FROM markets m
      LEFT JOIN market_specs s ON s.market_id = m.id
     WHERE m.id = NEW.market_id;

    IF NOT FOUND THEN
        RETURN NEW;
    END IF;

    IF market_status <> 'open' THEN
        RAISE EXCEPTION
            'orders are accepted only while a market is open (market % is %)',
            NEW.market_id, market_status
            USING ERRCODE = '23514',
                  CONSTRAINT = 'orders_market_not_open';
    END IF;

    IF market_close_time IS NOT NULL
       AND market_close_time <= clock_timestamp() THEN
        RAISE EXCEPTION
            'orders are accepted only before market close_time (market % closed at %)',
            NEW.market_id, market_close_time
            USING ERRCODE = '23514',
                  CONSTRAINT = 'orders_market_not_open';
    END IF;

    IF NEW.fee_bps <> market_fee THEN
        RAISE EXCEPTION
            'order fee snapshot % does not match market fee %',
            NEW.fee_bps, market_fee
            USING ERRCODE = '23514',
                  CONSTRAINT = 'orders_fee_snapshot_mismatch';
    END IF;

    RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION assert_order_market_open() FROM PUBLIC;
