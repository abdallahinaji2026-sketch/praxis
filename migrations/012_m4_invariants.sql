-- M4 invariants: profile bootstrap, profile timestamps, session immutability,
-- and market visibility freezing.

-- ---------------------------------------------------------------------------
-- Every user has a profile, but the default is unverified.
-- ---------------------------------------------------------------------------

CREATE FUNCTION create_default_user_profile() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    INSERT INTO user_profiles (user_id)
    VALUES (NEW.id)
    ON CONFLICT (user_id) DO NOTHING;
    RETURN NEW;
END;
$$;

CREATE TRIGGER users_default_profile
    AFTER INSERT ON users
    FOR EACH ROW EXECUTE FUNCTION create_default_user_profile();

CREATE FUNCTION touch_user_profile() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
END;
$$;

CREATE TRIGGER user_profiles_touch
    BEFORE UPDATE ON user_profiles
    FOR EACH ROW EXECUTE FUNCTION touch_user_profile();

-- ---------------------------------------------------------------------------
-- Sessions are identity records. Only revocation and last-seen may change.
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_session_immutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    IF NEW.id <> OLD.id
       OR NEW.user_id <> OLD.user_id
       OR NEW.token_hash <> OLD.token_hash
       OR NEW.issued_at <> OLD.issued_at
       OR NEW.expires_at <> OLD.expires_at THEN
        RAISE EXCEPTION 'auth session identity fields are immutable'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'auth_session_immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER auth_sessions_immutable
    BEFORE UPDATE ON auth_sessions
    FOR EACH ROW EXECUTE FUNCTION assert_session_immutable();

-- ---------------------------------------------------------------------------
-- Market visibility is catalogue data. Changing it after trading starts would
-- silently move the market between the global and local surfaces.
-- ---------------------------------------------------------------------------

CREATE FUNCTION assert_market_visibility_mutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    current_status market_status;
BEGIN
    IF NEW.visibility = OLD.visibility
       AND NEW.country_code IS NOT DISTINCT FROM OLD.country_code THEN
        RETURN NEW;
    END IF;

    SELECT status INTO current_status FROM markets WHERE id = OLD.id;
    IF current_status <> 'draft' THEN
        RAISE EXCEPTION 'market visibility is immutable after draft'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_visibility_immutable';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER markets_visibility_immutable
    BEFORE UPDATE OF visibility, country_code ON markets
    FOR EACH ROW EXECUTE FUNCTION assert_market_visibility_mutable();

-- ---------------------------------------------------------------------------
-- Restrictions are history. An administrator ends one by setting ends_at;
-- the row is never deleted.
-- ---------------------------------------------------------------------------

CREATE FUNCTION reject_restriction_delete() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    RAISE EXCEPTION 'account restrictions are append-only; set ends_at instead'
        USING ERRCODE = '23514',
              CONSTRAINT = 'account_restrictions_no_delete';
END;
$$;

CREATE TRIGGER account_restrictions_no_delete
    BEFORE DELETE ON account_restrictions
    FOR EACH ROW EXECUTE FUNCTION reject_restriction_delete();
