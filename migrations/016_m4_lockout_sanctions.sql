-- M4 close-out: sanctions list and per-(account, IP) login lockout.
--
-- The previous lockout was global per account. Anyone who knew a handle could
-- lock the owner out from any address. Failures are now bucketed by the
-- (account, client IP) pair: one source can be slowed without denying a
-- successful login from a different address.

CREATE TABLE sanctioned_countries (
    country_code CHAR(2) PRIMARY KEY
        CHECK (country_code ~ '^[A-Z]{2}$'),
    reason TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO sanctioned_countries (country_code, reason) VALUES
    ('KP', 'Sanctions policy denies service in the Democratic People''s Republic of Korea.'),
    ('IR', 'Sanctions policy denies service in Iran.'),
    ('SY', 'Sanctions policy denies service in Syria.'),
    ('CU', 'Sanctions policy denies service in Cuba.');

CREATE TABLE login_failure_buckets (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    ip INET NOT NULL,
    failed_attempts INTEGER NOT NULL DEFAULT 0
        CHECK (failed_attempts >= 0),
    locked_until TIMESTAMPTZ,
    last_failed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (user_id, ip),
    CONSTRAINT login_failure_buckets_lock_after_failure
        CHECK (locked_until IS NULL OR failed_attempts > 0)
);

CREATE INDEX login_failure_buckets_locked_idx
    ON login_failure_buckets (locked_until)
    WHERE locked_until IS NOT NULL;

CREATE INDEX login_failure_buckets_last_failed_idx
    ON login_failure_buckets (last_failed_at);

-- Remove the old account-global counters. Keeping them would leave a second,
-- weaker lockout path and a misleading global "locked account" state.
DROP INDEX IF EXISTS user_credentials_locked_idx;

ALTER TABLE user_credentials
    DROP COLUMN failed_login_attempts,
    DROP COLUMN locked_until,
    DROP COLUMN last_failed_at;

COMMENT ON TABLE user_credentials IS
    'One Argon2id password hash per first-party account.';
COMMENT ON TABLE login_failure_buckets IS
    'Failed login counters keyed by account and client IP.';

REVOKE ALL ON sanctioned_countries, login_failure_buckets FROM praxis_app;

-- The sanctions list is owner/migration data, read-only to the runtime.
GRANT SELECT ON sanctioned_countries TO praxis_app;

-- The auth service records and resets one bucket for the presented pair.
GRANT SELECT, INSERT ON login_failure_buckets TO praxis_app;
GRANT UPDATE (failed_attempts, locked_until, last_failed_at)
    ON login_failure_buckets TO praxis_app;

REVOKE DELETE, TRUNCATE ON sanctioned_countries, login_failure_buckets
FROM praxis_app;
