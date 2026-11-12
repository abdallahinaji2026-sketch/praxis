-- PRAXIS M1 — seal completed transactions against appended entries.
--
-- The completeness trigger on ledger_transactions runs when the header is
-- inserted, not when entries are inserted later. Without this guard, a role
-- with INSERT on ledger_entries could append entries to an already committed
-- transaction and break its zero-sum/idempotency guarantees.
--
-- Entries are therefore only accepted while the transaction's idempotency row
-- is still pending. The service inserts entries before completing the row;
-- after COMMIT the row is completed and the transaction is sealed forever.

CREATE FUNCTION assert_entry_targets_open_transaction() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF EXISTS (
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

CREATE TRIGGER ledger_entries_only_open_transactions
    BEFORE INSERT ON ledger_entries
    FOR EACH ROW EXECUTE FUNCTION assert_entry_targets_open_transaction();

REVOKE EXECUTE ON FUNCTION assert_entry_targets_open_transaction() FROM PUBLIC;
