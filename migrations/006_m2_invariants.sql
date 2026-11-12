-- PRAXIS M2 — invariants, append-only enforcement, and deferred checks.

-- ---------------------------------------------------------------------------
-- Idempotency coverage (replaces the M1 single-transaction check)
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION assert_ledger_transaction_has_idempotency() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM transaction_idempotency ti
          JOIN idempotency_keys i
            ON i.actor_id = ti.actor_id
           AND i.idempotency_key = ti.idempotency_key
         WHERE ti.transaction_kind = 'cash'
           AND ti.transaction_id = NEW.id
           AND ti.actor_id = NEW.actor_id
           AND i.completed_at IS NOT NULL
    ) THEN
        RAISE EXCEPTION
            'ledger transaction % has no completed idempotency record for actor %',
            NEW.id, NEW.actor_id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'ledger_transaction_idempotency';
    END IF;

    RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION assert_entry_targets_open_transaction() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF EXISTS (
        SELECT 1
          FROM transaction_idempotency ti
          JOIN idempotency_keys i
            ON i.actor_id = ti.actor_id
           AND i.idempotency_key = ti.idempotency_key
         WHERE ti.transaction_kind = 'cash'
           AND ti.transaction_id = NEW.transaction_id
           AND i.completed_at IS NOT NULL
    ) OR EXISTS (
        SELECT 1
          FROM idempotency_keys
         WHERE transaction_id = NEW.transaction_id
           AND completed_at IS NOT NULL
    ) THEN
        RAISE EXCEPTION
            'ledger transaction % is completed and cannot accept new entries',
            NEW.transaction_id
            USING ERRCODE = '55000',
                  CONSTRAINT = 'ledger_entry_transaction_closed';
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION assert_share_transaction_has_idempotency() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM transaction_idempotency ti
          JOIN idempotency_keys i
            ON i.actor_id = ti.actor_id
           AND i.idempotency_key = ti.idempotency_key
         WHERE ti.transaction_kind = 'share'
           AND ti.transaction_id = NEW.id
           AND ti.actor_id = NEW.actor_id
           AND i.completed_at IS NOT NULL
    ) THEN
        RAISE EXCEPTION
            'share transaction % has no completed idempotency record for actor %',
            NEW.id, NEW.actor_id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'share_transaction_idempotency';
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER share_transactions_require_idempotency
    AFTER INSERT ON share_transactions
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_share_transaction_has_idempotency();

-- ---------------------------------------------------------------------------
-- Append-only guards
-- ---------------------------------------------------------------------------

CREATE FUNCTION reject_m2_mutation() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION
        '% is append-only; % is not permitted', TG_TABLE_NAME, TG_OP
        USING ERRCODE = '55000',
              CONSTRAINT = 'm2_append_only';
END;
$$;

CREATE TRIGGER share_transactions_append_only
    BEFORE UPDATE OR DELETE ON share_transactions
    FOR EACH ROW EXECUTE FUNCTION reject_m2_mutation();
CREATE TRIGGER share_transactions_no_truncate
    BEFORE TRUNCATE ON share_transactions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_m2_mutation();
CREATE TRIGGER share_entries_append_only
    BEFORE UPDATE OR DELETE ON share_entries
    FOR EACH ROW EXECUTE FUNCTION reject_m2_mutation();
CREATE TRIGGER share_entries_no_truncate
    BEFORE TRUNCATE ON share_entries
    FOR EACH STATEMENT EXECUTE FUNCTION reject_m2_mutation();

CREATE TRIGGER trades_append_only
    BEFORE UPDATE OR DELETE ON trades
    FOR EACH ROW EXECUTE FUNCTION reject_m2_mutation();
CREATE TRIGGER trades_no_truncate
    BEFORE TRUNCATE ON trades
    FOR EACH STATEMENT EXECUTE FUNCTION reject_m2_mutation();
CREATE TRIGGER trade_legs_append_only
    BEFORE UPDATE OR DELETE ON trade_legs
    FOR EACH ROW EXECUTE FUNCTION reject_m2_mutation();
CREATE TRIGGER trade_legs_no_truncate
    BEFORE TRUNCATE ON trade_legs
    FOR EACH STATEMENT EXECUTE FUNCTION reject_m2_mutation();

CREATE TRIGGER settlements_append_only
    BEFORE UPDATE OR DELETE ON settlements
    FOR EACH ROW EXECUTE FUNCTION reject_m2_mutation();
CREATE TRIGGER settlements_no_truncate
    BEFORE TRUNCATE ON settlements
    FOR EACH STATEMENT EXECUTE FUNCTION reject_m2_mutation();

CREATE TRIGGER order_events_append_only
    BEFORE UPDATE OR DELETE ON order_events
    FOR EACH ROW EXECUTE FUNCTION reject_m2_mutation();
CREATE TRIGGER order_events_no_truncate
    BEFORE TRUNCATE ON order_events
    FOR EACH STATEMENT EXECUTE FUNCTION reject_m2_mutation();

CREATE TRIGGER transaction_idempotency_append_only
    BEFORE UPDATE OR DELETE ON transaction_idempotency
    FOR EACH ROW EXECUTE FUNCTION reject_m2_mutation();
CREATE TRIGGER transaction_idempotency_no_truncate
    BEFORE TRUNCATE ON transaction_idempotency
    FOR EACH STATEMENT EXECUTE FUNCTION reject_m2_mutation();

-- ---------------------------------------------------------------------------
-- Share transaction completeness and pair semantics
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_share_transaction_complete() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    entry_count INTEGER;
    entry_sum BIGINT;
    user_yes_count INTEGER;
    user_no_count INTEGER;
    issuer_yes_count INTEGER;
    issuer_no_count INTEGER;
    user_yes_sum BIGINT;
    user_no_sum BIGINT;
    issuer_yes_sum BIGINT;
    issuer_no_sum BIGINT;
    invalid_count INTEGER;
BEGIN
    SELECT COUNT(*), COALESCE(SUM(amount_shares), 0)
      INTO entry_count, entry_sum
      FROM share_entries
     WHERE transaction_id = NEW.id;

    IF entry_count < 2 THEN
        RAISE EXCEPTION
            'share transaction % must have at least 2 entries (found %)',
            NEW.id, entry_count
            USING ERRCODE = '23514',
                  CONSTRAINT = 'share_transaction_min_entries';
    END IF;

    IF entry_sum <> 0 THEN
        RAISE EXCEPTION
            'share transaction % is unbalanced: entries sum to % shares',
            NEW.id, entry_sum
            USING ERRCODE = '23514',
                  CONSTRAINT = 'share_transaction_nonzero_sum';
    END IF;

    SELECT
        COUNT(*) FILTER (WHERE sa.account_type = 'user_position'
                           AND sa.outcome = 'YES' AND se.amount_shares > 0),
        COUNT(*) FILTER (WHERE sa.account_type = 'user_position'
                           AND sa.outcome = 'NO' AND se.amount_shares > 0),
        COUNT(*) FILTER (WHERE sa.account_type = 'market_issuer'
                           AND sa.outcome = 'YES' AND se.amount_shares < 0),
        COUNT(*) FILTER (WHERE sa.account_type = 'market_issuer'
                           AND sa.outcome = 'NO' AND se.amount_shares < 0),
        COALESCE(SUM(se.amount_shares) FILTER (
            WHERE sa.account_type = 'user_position' AND sa.outcome = 'YES'), 0),
        COALESCE(SUM(se.amount_shares) FILTER (
            WHERE sa.account_type = 'user_position' AND sa.outcome = 'NO'), 0),
        COALESCE(SUM(se.amount_shares) FILTER (
            WHERE sa.account_type = 'market_issuer' AND sa.outcome = 'YES'), 0),
        COALESCE(SUM(se.amount_shares) FILTER (
            WHERE sa.account_type = 'market_issuer' AND sa.outcome = 'NO'), 0),
        COUNT(*) FILTER (WHERE
            (sa.account_type = 'user_position' AND se.amount_shares < 0)
            OR (sa.account_type = 'market_issuer' AND se.amount_shares > 0))
      INTO user_yes_count, user_no_count, issuer_yes_count, issuer_no_count,
           user_yes_sum, user_no_sum, issuer_yes_sum, issuer_no_sum, invalid_count
      FROM share_entries se
      JOIN share_accounts sa ON sa.id = se.account_id
     WHERE se.transaction_id = NEW.id;

    IF NEW.tx_type = 'mint' THEN
        IF entry_count <> 4
           OR user_yes_count <> 1 OR user_no_count <> 1
           OR issuer_yes_count <> 1 OR issuer_no_count <> 1
           OR invalid_count <> 0
           OR user_yes_sum <= 0 OR user_yes_sum <> user_no_sum
           OR issuer_yes_sum <> -user_yes_sum
           OR issuer_no_sum <> -user_no_sum THEN
            RAISE EXCEPTION
                'share mint % must credit one YES and one NO position equally and debit both issuers',
                NEW.id
                USING ERRCODE = '23514',
                      CONSTRAINT = 'share_transaction_pair_mismatch';
        END IF;
    ELSIF NEW.tx_type = 'transfer' THEN
        SELECT COUNT(*),
               COUNT(*) FILTER (WHERE sa.account_type = 'user_position'),
               COUNT(DISTINCT sa.outcome),
               COUNT(*) FILTER (WHERE se.amount_shares > 0),
               COUNT(*) FILTER (WHERE se.amount_shares < 0)
          INTO entry_count, user_yes_count, user_no_count,
               issuer_yes_count, issuer_no_count
          FROM share_entries se
          JOIN share_accounts sa ON sa.id = se.account_id
         WHERE se.transaction_id = NEW.id;

        IF entry_count <> 2
           OR user_yes_count <> 2
           OR user_no_count <> 1
           OR issuer_yes_count <> 1
           OR issuer_no_count <> 1 THEN
            RAISE EXCEPTION
                'share transfer % must be exactly one debit and one credit in the same outcome',
                NEW.id
                USING ERRCODE = '23514',
                      CONSTRAINT = 'share_transfer_mismatch';
        END IF;
    ELSIF NEW.tx_type = 'burn' THEN
        SELECT
            COUNT(*) FILTER (WHERE sa.account_type = 'market_issuer'
                               AND sa.outcome = 'YES' AND se.amount_shares > 0),
            COUNT(*) FILTER (WHERE sa.account_type = 'market_issuer'
                               AND sa.outcome = 'NO' AND se.amount_shares > 0),
            COALESCE(SUM(se.amount_shares) FILTER (
                WHERE sa.account_type = 'market_issuer' AND sa.outcome = 'YES'), 0),
            COALESCE(SUM(se.amount_shares) FILTER (
                WHERE sa.account_type = 'market_issuer' AND sa.outcome = 'NO'), 0),
            COALESCE(SUM(se.amount_shares) FILTER (
                WHERE sa.account_type = 'user_position' AND sa.outcome = 'YES'), 0),
            COALESCE(SUM(se.amount_shares) FILTER (
                WHERE sa.account_type = 'user_position' AND sa.outcome = 'NO'), 0),
            COUNT(*) FILTER (WHERE
                (sa.account_type = 'user_position' AND se.amount_shares > 0)
                OR (sa.account_type = 'market_issuer' AND se.amount_shares < 0))
          INTO issuer_yes_count, issuer_no_count, issuer_yes_sum,
               issuer_no_sum, user_yes_sum, user_no_sum, invalid_count
          FROM share_entries se
          JOIN share_accounts sa ON sa.id = se.account_id
         WHERE se.transaction_id = NEW.id;

        IF issuer_yes_count <> 1 OR issuer_no_count <> 1
           OR invalid_count <> 0
           OR issuer_yes_sum <= 0 OR issuer_yes_sum <> issuer_no_sum
           OR user_yes_sum <> -issuer_yes_sum
           OR user_no_sum <> -issuer_no_sum THEN
            RAISE EXCEPTION
                'share burn % must extinguish equal YES and NO pairs and credit both issuers',
                NEW.id
                USING ERRCODE = '23514',
                      CONSTRAINT = 'share_burn_mismatch';
        END IF;
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER share_transactions_complete
    AFTER INSERT ON share_transactions
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_share_transaction_complete();

-- ---------------------------------------------------------------------------
-- Share entries belong to the header's own DB transaction
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_share_entry_same_transaction_as_header() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    header_xmin XID;
    current_xid BIGINT;
BEGIN
    SELECT xmin INTO header_xmin
      FROM share_transactions
     WHERE id = NEW.transaction_id;

    IF NOT FOUND THEN
        RETURN NEW;
    END IF;

    current_xid := pg_current_xact_id()::text::bigint % 4294967296;

    IF header_xmin::text::bigint <> current_xid THEN
        RAISE EXCEPTION
            'entries for share transaction % must be inserted in the same database transaction as its header',
            NEW.transaction_id
            USING ERRCODE = '55000',
                  CONSTRAINT = 'share_entry_not_same_transaction';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER share_entries_same_transaction_as_header
    BEFORE INSERT ON share_entries
    FOR EACH ROW EXECUTE FUNCTION assert_share_entry_same_transaction_as_header();

CREATE FUNCTION assert_share_entry_targets_open_transaction() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF EXISTS (
        SELECT 1
          FROM transaction_idempotency ti
          JOIN idempotency_keys i
            ON i.actor_id = ti.actor_id
           AND i.idempotency_key = ti.idempotency_key
         WHERE ti.transaction_kind = 'share'
           AND ti.transaction_id = NEW.transaction_id
           AND i.completed_at IS NOT NULL
    ) THEN
        RAISE EXCEPTION
            'share transaction % is completed and cannot accept new entries',
            NEW.transaction_id
            USING ERRCODE = '55000',
                  CONSTRAINT = 'share_entry_transaction_closed';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER share_entries_only_open_transactions
    BEFORE INSERT ON share_entries
    FOR EACH ROW EXECUTE FUNCTION assert_share_entry_targets_open_transaction();

-- ---------------------------------------------------------------------------
-- Incremental share balances
-- ---------------------------------------------------------------------------

CREATE FUNCTION apply_share_entry() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    UPDATE share_accounts
       SET balance_shares = balance_shares + NEW.amount_shares
     WHERE id = NEW.account_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'share account % does not exist', NEW.account_id
            USING ERRCODE = '23503';
    END IF;

    RETURN NEW;
END;
$$;

ALTER FUNCTION apply_share_entry() OWNER TO praxis_ledger_writer;

CREATE TRIGGER share_entries_apply_balance
    AFTER INSERT ON share_entries
    FOR EACH ROW EXECUTE FUNCTION apply_share_entry();

CREATE FUNCTION lock_share_accounts(account_ids UUID[])
RETURNS TABLE (
    id UUID,
    account_type share_account_type,
    market_id UUID,
    outcome outcome,
    balance_shares BIGINT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT a.id, a.account_type, a.market_id, a.outcome, a.balance_shares
      FROM share_accounts a
     WHERE a.id = ANY(account_ids)
     ORDER BY a.id
       FOR UPDATE;
$$;

ALTER FUNCTION lock_share_accounts(UUID[]) OWNER TO praxis_ledger_writer;

-- ---------------------------------------------------------------------------
-- Market creation completeness
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_market_accounts_complete() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    collateral_count INTEGER;
    fee_count INTEGER;
    issuer_yes_count INTEGER;
    issuer_no_count INTEGER;
BEGIN
    SELECT
        COUNT(*) FILTER (WHERE account_type = 'market_collateral'),
        COUNT(*) FILTER (WHERE account_type = 'market_fees')
      INTO collateral_count, fee_count
      FROM accounts
     WHERE market_id = NEW.id;

    SELECT
        COUNT(*) FILTER (WHERE outcome = 'YES'),
        COUNT(*) FILTER (WHERE outcome = 'NO')
      INTO issuer_yes_count, issuer_no_count
      FROM share_accounts
     WHERE market_id = NEW.id
       AND account_type = 'market_issuer';

    IF collateral_count <> 1 OR fee_count <> 1
       OR issuer_yes_count <> 1 OR issuer_no_count <> 1 THEN
        RAISE EXCEPTION
            'market % must have one collateral, one fees, and one issuer account per outcome',
            NEW.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_accounts_incomplete';
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER markets_accounts_complete
    AFTER INSERT ON markets
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_market_accounts_complete();

-- ---------------------------------------------------------------------------
-- Market book dirty marker and deferred book checks
-- ---------------------------------------------------------------------------

CREATE FUNCTION create_market_book_state() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO market_book_state (market_id)
    VALUES (NEW.id)
    ON CONFLICT (market_id) DO NOTHING;
    RETURN NEW;
END;
$$;

CREATE TRIGGER markets_create_book_state
    AFTER INSERT ON markets
    FOR EACH ROW EXECUTE FUNCTION create_market_book_state();

CREATE FUNCTION bump_market_book_state_insert() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO market_book_state (market_id, version, updated_at)
    SELECT DISTINCT market_id, 1, now() FROM new_rows
    ON CONFLICT (market_id) DO UPDATE
       SET version = market_book_state.version + 1,
           updated_at = now();
    RETURN NULL;
END;
$$;

CREATE FUNCTION bump_market_book_state_update() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    INSERT INTO market_book_state (market_id, version, updated_at)
    SELECT market_id, 1, now()
      FROM (
            SELECT market_id FROM new_rows
            UNION
            SELECT market_id FROM old_rows
           ) changed
    ON CONFLICT (market_id) DO UPDATE
       SET version = market_book_state.version + 1,
           updated_at = now();
    RETURN NULL;
END;
$$;

CREATE TRIGGER orders_book_state_insert
    AFTER INSERT ON orders
    REFERENCING NEW TABLE AS new_rows
    FOR EACH STATEMENT EXECUTE FUNCTION bump_market_book_state_insert();

CREATE TRIGGER orders_book_state_update
    AFTER UPDATE ON orders
    REFERENCING NEW TABLE AS new_rows OLD TABLE AS old_rows
    FOR EACH STATEMENT EXECUTE FUNCTION bump_market_book_state_update();

CREATE FUNCTION assert_market_book_consistent(p_market_id UUID) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
    market_status market_status;
    best_buy_yes SMALLINT;
    best_sell_yes SMALLINT;
    best_buy_no SMALLINT;
    best_sell_no SMALLINT;
    open_count INTEGER;
BEGIN
    SELECT status INTO market_status FROM markets WHERE id = p_market_id;
    IF NOT FOUND THEN
        RETURN;
    END IF;

    SELECT COUNT(*) INTO open_count
      FROM orders
     WHERE market_id = p_market_id
       AND status IN ('open', 'partially_filled');

    IF market_status <> 'open' AND open_count > 0 THEN
        RAISE EXCEPTION
            'market % is % but still has % open order(s)',
            p_market_id, market_status, open_count
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_has_open_orders';
    END IF;

    IF market_status = 'open' THEN
        SELECT MAX(price_cents) FILTER (WHERE side = 'buy'),
               MIN(price_cents) FILTER (WHERE side = 'sell')
          INTO best_buy_yes, best_sell_yes
          FROM orders
         WHERE market_id = p_market_id
           AND outcome = 'YES'
           AND status IN ('open', 'partially_filled');

        SELECT MAX(price_cents) FILTER (WHERE side = 'buy'),
               MIN(price_cents) FILTER (WHERE side = 'sell')
          INTO best_buy_no, best_sell_no
          FROM orders
         WHERE market_id = p_market_id
           AND outcome = 'NO'
           AND status IN ('open', 'partially_filled');

        IF best_buy_yes IS NOT NULL AND best_sell_yes IS NOT NULL
           AND best_buy_yes >= best_sell_yes THEN
            RAISE EXCEPTION
                'market % has a crossed YES book: bid % >= ask %',
                p_market_id, best_buy_yes, best_sell_yes
                USING ERRCODE = '23514',
                      CONSTRAINT = 'crossed_book';
        END IF;

        IF best_buy_no IS NOT NULL AND best_sell_no IS NOT NULL
           AND best_buy_no >= best_sell_no THEN
            RAISE EXCEPTION
                'market % has a crossed NO book: bid % >= ask %',
                p_market_id, best_buy_no, best_sell_no
                USING ERRCODE = '23514',
                      CONSTRAINT = 'crossed_book';
        END IF;

        IF best_buy_yes IS NOT NULL AND best_buy_no IS NOT NULL
           AND best_buy_yes + best_buy_no >= 100 THEN
            RAISE EXCEPTION
                'market % has a mintable crossed book: YES bid % + NO bid % >= 100',
                p_market_id, best_buy_yes, best_buy_no
                USING ERRCODE = '23514',
                      CONSTRAINT = 'crossed_book_mint';
        END IF;
    END IF;
END;
$$;

CREATE FUNCTION assert_market_book_trigger() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    PERFORM assert_market_book_consistent(NEW.market_id);
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER market_book_state_consistent
    AFTER UPDATE ON market_book_state
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_market_book_trigger();

-- ---------------------------------------------------------------------------
-- Order placement and reservations
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_order_market_open() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    market_status market_status;
    market_fee INTEGER;
BEGIN
    SELECT status, taker_fee_bps
      INTO market_status, market_fee
      FROM markets
     WHERE id = NEW.market_id;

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

CREATE TRIGGER orders_market_open
    BEFORE INSERT ON orders
    FOR EACH ROW EXECUTE FUNCTION assert_order_market_open();

CREATE FUNCTION assert_order_reservations() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    uid UUID;
    reserved_total BIGINT;
    reserved_balance BIGINT;
    sell_row RECORD;
    position_balance BIGINT;
BEGIN
    uid := COALESCE(NEW.user_id, OLD.user_id);

    SELECT COALESCE(SUM(reserved_cents), 0)
      INTO reserved_total
      FROM orders
     WHERE user_id = uid
       AND side = 'buy'
       AND status IN ('open', 'partially_filled');

    SELECT balance_cents
      INTO reserved_balance
      FROM accounts
     WHERE user_id = uid
       AND account_type = 'user_cash_reserved';

    IF reserved_total > 0 THEN
        IF reserved_balance IS NULL OR reserved_balance <> reserved_total THEN
            RAISE EXCEPTION
                'user % has % cents of open buy reservations but a reserved balance of %',
                uid, reserved_total, COALESCE(reserved_balance, 0)
                USING ERRCODE = '23514',
                      CONSTRAINT = 'orders_reservation_mismatch';
        END IF;
    ELSIF reserved_balance IS NOT NULL AND reserved_balance <> 0 THEN
        RAISE EXCEPTION
            'user % has no open buy reservations but a reserved balance of %',
            uid, reserved_balance
            USING ERRCODE = '23514',
                  CONSTRAINT = 'orders_reservation_mismatch';
    END IF;

    FOR sell_row IN
        SELECT market_id, outcome, SUM(reserved_shares) AS reserved
          FROM orders
         WHERE user_id = uid
           AND side = 'sell'
           AND status IN ('open', 'partially_filled')
         GROUP BY market_id, outcome
    LOOP
        SELECT balance_shares
          INTO position_balance
          FROM share_accounts
         WHERE user_id = uid
           AND market_id = sell_row.market_id
           AND outcome = sell_row.outcome
           AND account_type = 'user_position';

        IF COALESCE(position_balance, 0) < sell_row.reserved THEN
            RAISE EXCEPTION
                'user % has % reserved sell shares but only % position shares in market % (%)',
                uid, sell_row.reserved, COALESCE(position_balance, 0),
                sell_row.market_id, sell_row.outcome
                USING ERRCODE = '23514',
                      CONSTRAINT = 'orders_share_reservation_exceeded';
        END IF;
    END LOOP;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER orders_reservations_match
    AFTER INSERT OR UPDATE ON orders
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_order_reservations();

CREATE FUNCTION assert_order_fill_totals() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    expected BIGINT;
    actual BIGINT;
BEGIN
    SELECT filled_quantity INTO expected FROM orders WHERE id = NEW.order_id;
    SELECT COALESCE(SUM(quantity), 0) INTO actual
      FROM trade_legs
     WHERE order_id = NEW.order_id;

    IF expected IS NULL OR expected <> actual THEN
        RAISE EXCEPTION
            'order % has filled_quantity % but trade legs total %',
            NEW.order_id, COALESCE(expected, 0), actual
            USING ERRCODE = '23514',
                  CONSTRAINT = 'trade_leg_fill_mismatch';
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trade_legs_fill_totals
    AFTER INSERT ON trade_legs
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_order_fill_totals();

-- ---------------------------------------------------------------------------
-- Trade consistency
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_trade_legs_consistent() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    leg_count INTEGER;
    maker RECORD;
    taker RECORD;
    maker_order_market UUID;
    taker_order_market UUID;
    share_type share_tx_type;
    share_market UUID;
    expected_fee BIGINT;
BEGIN
    SELECT COUNT(*) INTO leg_count FROM trade_legs WHERE trade_id = NEW.id;
    IF leg_count <> 2 THEN
        RAISE EXCEPTION
            'trade % must have exactly 2 legs (found %)', NEW.id, leg_count
            USING ERRCODE = '23514',
                  CONSTRAINT = 'trade_legs_mismatch';
    END IF;

    SELECT * INTO maker FROM trade_legs
     WHERE trade_id = NEW.id AND role = 'maker';
    SELECT * INTO taker FROM trade_legs
     WHERE trade_id = NEW.id AND role = 'taker';

    IF maker.order_id IS NULL OR taker.order_id IS NULL
       OR maker.quantity <> NEW.quantity
       OR taker.quantity <> NEW.quantity
       OR maker.order_id <> NEW.maker_order_id
       OR taker.order_id <> NEW.taker_order_id THEN
        RAISE EXCEPTION
            'trade % legs do not match the trade header', NEW.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'trade_legs_mismatch';
    END IF;

    IF maker.fee_cents <> 0 THEN
        RAISE EXCEPTION
            'maker leg of trade % must not carry a fee', NEW.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'trade_fee_mismatch';
    END IF;

    expected_fee := (NEW.fee_bps::bigint * taker.quantity * taker.price_cents
                     * (100 - taker.price_cents) + 999999) / 1000000;
    IF taker.fee_cents <> expected_fee THEN
        RAISE EXCEPTION
            'taker fee for trade % is %, expected %',
            NEW.id, taker.fee_cents, expected_fee
            USING ERRCODE = '23514',
                  CONSTRAINT = 'trade_fee_mismatch';
    END IF;

    IF (taker.fee_cents = 0) <> (NEW.fee_transaction_id IS NULL) THEN
        RAISE EXCEPTION
            'trade % fee transaction presence does not match its fee',
            NEW.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'trade_fee_mismatch';
    END IF;

    IF NEW.kind = 'transfer' THEN
        IF maker.outcome <> taker.outcome
           OR maker.side = taker.side
           OR maker.price_cents <> taker.price_cents
           OR maker.cash_cents + taker.cash_cents <> 0 THEN
            RAISE EXCEPTION
                'transfer trade % legs are inconsistent', NEW.id
                USING ERRCODE = '23514',
                      CONSTRAINT = 'trade_legs_mismatch';
        END IF;
    ELSIF NEW.kind = 'mint' THEN
        IF maker.side <> 'buy' OR taker.side <> 'buy'
           OR maker.outcome = taker.outcome
           OR maker.price_cents + taker.price_cents <> 100
           OR maker.cash_cents + taker.cash_cents <> -100 * NEW.quantity THEN
            RAISE EXCEPTION
                'mint trade % legs are inconsistent', NEW.id
                USING ERRCODE = '23514',
                      CONSTRAINT = 'trade_legs_mismatch';
        END IF;
    ELSE
        RAISE EXCEPTION 'unknown trade kind on trade %', NEW.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'trade_legs_mismatch';
    END IF;

    SELECT market_id INTO maker_order_market FROM orders WHERE id = NEW.maker_order_id;
    SELECT market_id INTO taker_order_market FROM orders WHERE id = NEW.taker_order_id;
    IF maker_order_market <> NEW.market_id OR taker_order_market <> NEW.market_id THEN
        RAISE EXCEPTION
            'trade % orders do not belong to market %', NEW.id, NEW.market_id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'trade_legs_mismatch';
    END IF;

    SELECT tx_type, market_id INTO share_type, share_market
      FROM share_transactions
     WHERE id = NEW.share_transaction_id;

    IF share_market <> NEW.market_id
       OR (NEW.kind = 'mint' AND share_type <> 'mint')
       OR (NEW.kind = 'transfer' AND share_type <> 'transfer') THEN
        RAISE EXCEPTION
            'trade % share transaction does not match its kind or market', NEW.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'trade_ledger_mismatch';
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trades_legs_consistent
    AFTER INSERT ON trades
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_trade_legs_consistent();

-- ---------------------------------------------------------------------------
-- Market collateral and pair invariants
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_market_collateral(p_market_id UUID) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
    pairs_yes BIGINT;
    pairs_no BIGINT;
    issuer_yes BIGINT;
    issuer_no BIGINT;
    collateral BIGINT;
BEGIN
    SELECT
        COALESCE(SUM(balance_shares) FILTER (
            WHERE account_type = 'user_position' AND outcome = 'YES'), 0),
        COALESCE(SUM(balance_shares) FILTER (
            WHERE account_type = 'user_position' AND outcome = 'NO'), 0),
        COALESCE(SUM(balance_shares) FILTER (
            WHERE account_type = 'market_issuer' AND outcome = 'YES'), 0),
        COALESCE(SUM(balance_shares) FILTER (
            WHERE account_type = 'market_issuer' AND outcome = 'NO'), 0)
      INTO pairs_yes, pairs_no, issuer_yes, issuer_no
      FROM share_accounts
     WHERE market_id = p_market_id;

    SELECT COALESCE(SUM(balance_cents), 0)
      INTO collateral
      FROM accounts
     WHERE market_id = p_market_id
       AND account_type = 'market_collateral';

    IF pairs_yes <> pairs_no
       OR collateral <> 100 * pairs_yes
       OR issuer_yes <> -pairs_yes
       OR issuer_no <> -pairs_no THEN
        RAISE EXCEPTION
            'market % collateral/pair invariant failed: YES %, NO %, issuer YES %, issuer NO %, collateral %',
            p_market_id, pairs_yes, pairs_no, issuer_yes, issuer_no, collateral
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_collateral_mismatch';
    END IF;
END;
$$;

CREATE FUNCTION assert_trade_collateral() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    PERFORM assert_market_collateral(NEW.market_id);
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trades_collateral
    AFTER INSERT ON trades
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_trade_collateral();

-- ---------------------------------------------------------------------------
-- Settlement state
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_market_settlement_state(p_market_id UUID) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
    collateral BIGINT;
    positions BIGINT;
    issuers BIGINT;
    open_count INTEGER;
BEGIN
    SELECT COALESCE(SUM(balance_cents), 0) INTO collateral
      FROM accounts
     WHERE market_id = p_market_id
       AND account_type = 'market_collateral';

    SELECT COALESCE(SUM(balance_shares), 0) INTO positions
      FROM share_accounts
     WHERE market_id = p_market_id
       AND account_type = 'user_position';

    SELECT COALESCE(SUM(balance_shares), 0) INTO issuers
      FROM share_accounts
     WHERE market_id = p_market_id
       AND account_type = 'market_issuer';

    SELECT COUNT(*) INTO open_count
      FROM orders
     WHERE market_id = p_market_id
       AND status IN ('open', 'partially_filled');

    IF collateral <> 0 OR positions <> 0 OR issuers <> 0 OR open_count <> 0 THEN
        RAISE EXCEPTION
            'settled market % is not closed out: collateral %, positions %, issuers %, open orders %',
            p_market_id, collateral, positions, issuers, open_count
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_settlement_incomplete';
    END IF;
END;
$$;

CREATE FUNCTION assert_settlement_complete() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    PERFORM assert_market_settlement_state(NEW.market_id);

    IF NEW.total_payout_cents <> 100 * NEW.total_pairs THEN
        RAISE EXCEPTION
            'settlement % payout % does not equal 100 * pairs %',
            NEW.market_id, NEW.total_payout_cents, NEW.total_pairs
            USING ERRCODE = '23514',
                  CONSTRAINT = 'settlement_total_mismatch';
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER settlements_complete
    AFTER INSERT ON settlements
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_settlement_complete();

CREATE FUNCTION assert_market_state() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    PERFORM assert_market_collateral(NEW.id);
    PERFORM assert_market_book_consistent(NEW.id);

    IF NEW.status IN ('resolved', 'voided') THEN
        IF NOT EXISTS (
            SELECT 1 FROM settlements WHERE market_id = NEW.id
        ) THEN
            RAISE EXCEPTION
                'market % is % without a settlement row',
                NEW.id, NEW.status
                USING ERRCODE = '23514',
                      CONSTRAINT = 'market_settlement_missing';
        END IF;
        PERFORM assert_market_settlement_state(NEW.id);
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER markets_state_consistent
    AFTER UPDATE ON markets
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_market_state();

-- ---------------------------------------------------------------------------
-- Public execute revocation for internal trigger functions
-- ---------------------------------------------------------------------------

REVOKE EXECUTE ON FUNCTION reject_m2_mutation() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_share_transaction_complete() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_share_transaction_has_idempotency() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_share_entry_same_transaction_as_header() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_share_entry_targets_open_transaction() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION apply_share_entry() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION lock_share_accounts(UUID[]) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_market_accounts_complete() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION create_market_book_state() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION bump_market_book_state_insert() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION bump_market_book_state_update() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_market_book_trigger() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_order_market_open() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_order_reservations() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_order_fill_totals() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_trade_legs_consistent() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_trade_collateral() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_settlement_complete() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_market_state() FROM PUBLIC;

-- assert_market_book_consistent, assert_market_collateral, and
-- assert_market_settlement_state are ordinary helpers called from trigger
-- functions, so the invoking role needs EXECUTE on them. They are read-only.
