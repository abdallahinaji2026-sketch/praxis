-- PRAXIS M1 — entries must belong to the transaction that created the header.
--
-- The completion check in migration 003 blocks appends to a committed
-- transaction. This check closes the concurrent race: an entry may only be
-- inserted by the same database transaction that inserted its header, so an
-- entry can never be attached to a header owned by another (possibly still
-- uncommitted) transaction.

CREATE FUNCTION assert_entry_same_transaction_as_header() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    header_xmin XID;
    current_xid BIGINT;
BEGIN
    SELECT xmin INTO header_xmin
      FROM ledger_transactions
     WHERE id = NEW.transaction_id;

    IF NOT FOUND THEN
        -- The foreign key will report the missing transaction.
        RETURN NEW;
    END IF;

    -- xid is 32-bit; pg_current_xact_id() is xid8. Compare the low 32 bits.
    current_xid := pg_current_xact_id()::text::bigint % 4294967296;

    IF header_xmin::text::bigint <> current_xid THEN
        RAISE EXCEPTION
            'entries for ledger transaction % must be inserted in the same database transaction as its header',
            NEW.transaction_id
            USING ERRCODE = '55000',
                  CONSTRAINT = 'ledger_entry_not_same_transaction';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER ledger_entries_same_transaction_as_header
    BEFORE INSERT ON ledger_entries
    FOR EACH ROW EXECUTE FUNCTION assert_entry_same_transaction_as_header();

REVOKE EXECUTE ON FUNCTION assert_entry_same_transaction_as_header() FROM PUBLIC;
