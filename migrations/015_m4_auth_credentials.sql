-- M4 review: first-party password credentials, login lockout, and token
-- rotation audit. Passwords are stored only as Argon2id PHC strings.

CREATE TABLE user_credentials (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    password_hash TEXT NOT NULL
        CHECK (password_hash LIKE '$argon2id$%'),
    password_updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    failed_login_attempts INTEGER NOT NULL DEFAULT 0
        CHECK (failed_login_attempts >= 0),
    locked_until TIMESTAMPTZ,
    last_failed_at TIMESTAMPTZ,
    last_login_at TIMESTAMPTZ
);

CREATE INDEX user_credentials_locked_idx
    ON user_credentials (locked_until)
    WHERE locked_until IS NOT NULL;

CREATE FUNCTION touch_user_credentials() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.password_hash IS DISTINCT FROM OLD.password_hash THEN
        NEW.password_updated_at := clock_timestamp();
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER user_credentials_touch
    BEFORE UPDATE ON user_credentials
    FOR EACH ROW EXECUTE FUNCTION touch_user_credentials();

-- A rotated session points at the session it replaced, so an operator can
-- follow a token chain without storing plaintext tokens.
ALTER TABLE auth_sessions
    ADD COLUMN rotated_from UUID REFERENCES auth_sessions(id);

CREATE OR REPLACE FUNCTION assert_session_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.id <> OLD.id
       OR NEW.user_id <> OLD.user_id
       OR NEW.token_hash <> OLD.token_hash
       OR NEW.issued_at <> OLD.issued_at
       OR NEW.expires_at <> OLD.expires_at
       OR NEW.rotated_from IS DISTINCT FROM OLD.rotated_from THEN
        RAISE EXCEPTION 'auth session identity fields are immutable'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'auth_session_immutable';
    END IF;
    RETURN NEW;
END;
$$;

REVOKE ALL ON user_credentials FROM praxis_app;
GRANT SELECT, INSERT ON user_credentials TO praxis_app;
GRANT UPDATE (
    password_hash,
    password_updated_at,
    failed_login_attempts,
    locked_until,
    last_failed_at,
    last_login_at
) ON user_credentials TO praxis_app;
REVOKE DELETE, TRUNCATE ON user_credentials FROM praxis_app;

GRANT UPDATE (residency_region) ON user_profiles TO praxis_app;

COMMENT ON TABLE user_credentials IS
    'One Argon2id password hash and lockout counters per first-party account.';
COMMENT ON COLUMN auth_sessions.rotated_from IS
    'The revoked session replaced by this session, or NULL for a fresh login.';
