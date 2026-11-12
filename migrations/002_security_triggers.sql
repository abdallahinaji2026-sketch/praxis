-- PRAXIS M1 — invariants, append-only enforcement, and role privileges.

-- ---------------------------------------------------------------------------
-- Append-only guards
-- ---------------------------------------------------------------------------

CREATE FUNCTION reject_ledger_mutation() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION
        '% is append-only; % is not permitted', TG_TABLE_NAME, TG_OP
        USING ERRCODE = '55000',
              CONSTRAINT = 'ledger_append_only';
END;
$$;

CREATE TRIGGER ledger_transactions_append_only
    BEFORE UPDATE OR DELETE ON ledger_transactions
    FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();

CREATE TRIGGER ledger_transactions_no_truncate
    BEFORE TRUNCATE ON ledger_transactions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();

CREATE TRIGGER ledger_entries_append_only
    BEFORE UPDATE OR DELETE ON ledger_entries
    FOR EACH ROW EXECUTE FUNCTION reject_ledger_mutation();

CREATE TRIGGER ledger_entries_no_truncate
    BEFORE TRUNCATE ON ledger_entries
    FOR EACH STATEMENT EXECUTE FUNCTION reject_ledger_mutation();

-- ---------------------------------------------------------------------------
-- Deferred transaction completeness
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_ledger_transaction_complete() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    entry_count INTEGER;
    entry_sum BIGINT;
BEGIN
    SELECT COUNT(*), COALESCE(SUM(amount_cents), 0)
      INTO entry_count, entry_sum
      FROM ledger_entries
     WHERE transaction_id = NEW.id;

    IF entry_count < 2 THEN
        RAISE EXCEPTION
            'ledger transaction % must have at least 2 entries (found %)',
            NEW.id, entry_count
            USING ERRCODE = '23514',
                  CONSTRAINT = 'ledger_transaction_min_entries';
    END IF;

    IF entry_sum <> 0 THEN
        RAISE EXCEPTION
            'ledger transaction % is unbalanced: entries sum to % cents',
            NEW.id, entry_sum
            USING ERRCODE = '23514',
                  CONSTRAINT = 'ledger_transaction_nonzero_sum';
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_transactions_complete
    AFTER INSERT ON ledger_transactions
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_ledger_transaction_complete();

-- A committed ledger transaction must also have a completed idempotency
-- record owned by the same actor. This is deferred so the service can insert
-- the placeholder, post the transaction, then complete the record in one
-- database transaction.
CREATE FUNCTION assert_ledger_transaction_has_idempotency() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM idempotency_keys
         WHERE transaction_id = NEW.id
           AND actor_id = NEW.actor_id
           AND completed_at IS NOT NULL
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

CREATE CONSTRAINT TRIGGER ledger_transactions_require_idempotency
    AFTER INSERT ON ledger_transactions
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_ledger_transaction_has_idempotency();

-- ---------------------------------------------------------------------------
-- Reversal correctness
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_reversal_matches_original() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    original ledger_transactions%ROWTYPE;
BEGIN
    IF NEW.tx_type <> 'reversal' THEN
        RETURN NULL;
    END IF;

    SELECT * INTO original
      FROM ledger_transactions
     WHERE id = NEW.reverses_transaction_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'reversal % references missing transaction %',
            NEW.id, NEW.reverses_transaction_id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'reversal_missing_original';
    END IF;

    IF original.tx_type = 'reversal' THEN
        RAISE EXCEPTION
            'transaction % is itself a reversal; reversing a reversal is not allowed',
            original.id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'reversal_of_reversal';
    END IF;

    IF original.currency <> NEW.currency THEN
        RAISE EXCEPTION
            'reversal currency % does not match original currency %',
            NEW.currency, original.currency
            USING ERRCODE = '23514',
                  CONSTRAINT = 'reversal_currency_mismatch';
    END IF;

    -- Both directions must match exactly: the reversal may neither omit an
    -- original account nor add an extra one, and every amount must be the
    -- opposite of the original.
    IF EXISTS (
        SELECT account_id, amount_cents
          FROM ledger_entries
         WHERE transaction_id = NEW.id
        EXCEPT
        SELECT account_id, -amount_cents
          FROM ledger_entries
         WHERE transaction_id = NEW.reverses_transaction_id
    ) OR EXISTS (
        SELECT account_id, -amount_cents
          FROM ledger_entries
         WHERE transaction_id = NEW.reverses_transaction_id
        EXCEPT
        SELECT account_id, amount_cents
          FROM ledger_entries
         WHERE transaction_id = NEW.id
    ) THEN
        RAISE EXCEPTION
            'reversal % entries are not the exact negation of transaction %',
            NEW.id, NEW.reverses_transaction_id
            USING ERRCODE = '23514',
                  CONSTRAINT = 'reversal_entry_mismatch';
    END IF;

    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_transactions_reversal_matches
    AFTER INSERT ON ledger_transactions
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION assert_reversal_matches_original();

-- ---------------------------------------------------------------------------
-- Incremental balance maintenance
-- ---------------------------------------------------------------------------
--
-- The app role has no UPDATE privilege on accounts. This function is owned by
-- praxis_ledger_writer, so it is the only runtime path that changes a balance.
-- It applies only this entry's delta; reconciliation does the full recompute.

CREATE FUNCTION apply_ledger_entry() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    UPDATE accounts
       SET balance_cents = balance_cents + NEW.amount_cents
     WHERE id = NEW.account_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'account % does not exist', NEW.account_id
            USING ERRCODE = '23503';
    END IF;

    RETURN NEW;
END;
$$;

ALTER FUNCTION apply_ledger_entry() OWNER TO praxis_ledger_writer;

CREATE TRIGGER ledger_entries_apply_balance
    AFTER INSERT ON ledger_entries
    FOR EACH ROW EXECUTE FUNCTION apply_ledger_entry();

-- The app cannot run SELECT ... FOR UPDATE on accounts (PostgreSQL requires
-- UPDATE privilege for that). This SECURITY DEFINER helper takes the locks in
-- a deterministic order to prevent deadlocks and to let the service read the
-- locked balances it uses for sufficiency checks.
CREATE FUNCTION lock_accounts(account_ids UUID[])
RETURNS TABLE (
    id UUID,
    account_type account_type,
    currency currency,
    balance_cents BIGINT
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT a.id, a.account_type, a.currency, a.balance_cents
      FROM accounts a
     WHERE a.id = ANY(account_ids)
     ORDER BY a.id
       FOR UPDATE;
$$;

ALTER FUNCTION lock_accounts(UUID[]) OWNER TO praxis_ledger_writer;

-- ---------------------------------------------------------------------------
-- Idempotency immutability
-- ---------------------------------------------------------------------------

CREATE FUNCTION reject_completed_idempotency_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF OLD.completed_at IS NOT NULL THEN
            RAISE EXCEPTION
                'idempotency record (%, %) is immutable once completed',
                OLD.actor_id, OLD.idempotency_key
                USING ERRCODE = '55000',
                      CONSTRAINT = 'idempotency_completed_immutable';
        END IF;

        IF NEW.actor_id <> OLD.actor_id
           OR NEW.idempotency_key <> OLD.idempotency_key
           OR NEW.request_hash <> OLD.request_hash THEN
            RAISE EXCEPTION
                'pending idempotency identity fields cannot be changed'
                USING ERRCODE = '55000',
                      CONSTRAINT = 'idempotency_pending_identity_immutable';
        END IF;

        RETURN NEW;
    END IF;

    IF OLD.completed_at IS NOT NULL THEN
        RAISE EXCEPTION
            'idempotency record (%, %) is immutable once completed',
            OLD.actor_id, OLD.idempotency_key
            USING ERRCODE = '55000',
                  CONSTRAINT = 'idempotency_completed_immutable';
    END IF;

    RETURN OLD;
END;
$$;

CREATE TRIGGER idempotency_keys_immutable_after_completion
    BEFORE UPDATE OR DELETE ON idempotency_keys
    FOR EACH ROW EXECUTE FUNCTION reject_completed_idempotency_change();

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO praxis_app, praxis_ledger_writer;

-- The writer function owner may read and update account balances. It owns no
-- tables and has no login.
GRANT SELECT, UPDATE ON accounts TO praxis_ledger_writer;

-- Runtime privileges: ledger rows are insert-only. Accounts are read-only for
-- the app; new accounts may be created with a zero default balance (the
-- balance_cents column is deliberately not insertable).
REVOKE ALL ON users, markets, accounts, ledger_transactions, ledger_entries, idempotency_keys
    FROM praxis_app;

GRANT SELECT, INSERT ON users TO praxis_app;
GRANT SELECT, INSERT ON markets TO praxis_app;
GRANT SELECT ON accounts TO praxis_app;
GRANT INSERT (id, account_type, user_id, market_id, currency) ON accounts TO praxis_app;
GRANT SELECT, INSERT ON ledger_transactions TO praxis_app;
GRANT SELECT, INSERT ON ledger_entries TO praxis_app;
GRANT USAGE ON SEQUENCE ledger_entries_id_seq TO praxis_app;
GRANT SELECT, INSERT, UPDATE ON idempotency_keys TO praxis_app;

REVOKE EXECUTE ON FUNCTION apply_ledger_entry() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION reject_ledger_mutation() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_ledger_transaction_complete() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_ledger_transaction_has_idempotency() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION assert_reversal_matches_original() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION reject_completed_idempotency_change() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION lock_accounts(UUID[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION lock_accounts(UUID[]) TO praxis_app;
