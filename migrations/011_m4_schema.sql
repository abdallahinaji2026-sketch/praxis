-- M4: identity, jurisdiction policy, account restrictions, and sessions.
--
-- M4 keeps accounting untouched. It adds the data needed to answer one
-- question before any value-moving request: may this authenticated actor do
-- this, here, now? The answer is always computed by the server from database
-- state; the client only receives the result.

-- Compliance officers may review KYC and residency. M3 roles stay scoped to
-- market lifecycle actions.
ALTER TYPE admin_role ADD VALUE IF NOT EXISTS 'compliance';

CREATE TYPE kyc_status AS ENUM ('unverified', 'pending', 'verified', 'rejected');

CREATE TYPE product_type AS ENUM (
    'event_contract',
    'sports_contract',
    'financial_contract'
);

CREATE TYPE market_visibility AS ENUM ('global', 'local');

CREATE TYPE withdrawal_status AS ENUM (
    'unavailable',
    'pending',
    'approved',
    'rejected'
);

CREATE TYPE restriction_type AS ENUM ('compliance', 'risk', 'account');

-- ---------------------------------------------------------------------------
-- User profile and residency
-- ---------------------------------------------------------------------------

CREATE TABLE user_profiles (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    residency_country CHAR(2) NOT NULL DEFAULT 'US'
        CHECK (residency_country ~ '^[A-Z]{2}$'),
    kyc_status kyc_status NOT NULL DEFAULT 'unverified',
    kyc_verified_at TIMESTAMPTZ,
    date_of_birth DATE,
    withdrawal_status withdrawal_status NOT NULL DEFAULT 'unavailable',
    -- Null means no daily cap. A cap is the first concrete risk limit; it is
    -- enforced against today's taker notional in the order transaction.
    daily_trade_limit_cents BIGINT
        CHECK (daily_trade_limit_cents IS NULL OR daily_trade_limit_cents >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT user_profiles_kyc_timestamp CHECK (
        (kyc_status = 'verified') = (kyc_verified_at IS NOT NULL)
    )
);

-- Existing users get a profile during the migration. New users get one from
-- the trigger in 012. The default is deliberately unverified: identity is not
-- implied by the existence of a row.
INSERT INTO user_profiles (user_id)
SELECT id FROM users
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Jurisdiction policy
-- ---------------------------------------------------------------------------

CREATE TABLE jurisdiction_policies (
    country_code CHAR(2) NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
    product_type product_type NOT NULL,
    allowed BOOLEAN NOT NULL,
    reason TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (country_code, product_type)
);

-- The policy table is intentionally explicit. A missing row is a deny, so a
-- new country cannot become available because of an omission.
INSERT INTO jurisdiction_policies (country_code, product_type, allowed, reason)
VALUES
    ('US', 'event_contract', TRUE, 'Available in the United States.'),
    ('US', 'sports_contract', TRUE, 'Available in the United States.'),
    ('US', 'financial_contract', TRUE, 'Available in the United States.'),
    ('GB', 'event_contract', TRUE, 'Available in the United Kingdom.'),
    ('GB', 'sports_contract', TRUE, 'Available in the United Kingdom.'),
    ('GB', 'financial_contract', TRUE, 'Available in the United Kingdom.'),
    ('CA', 'event_contract', TRUE, 'Available in Canada.'),
    ('CA', 'sports_contract', TRUE, 'Available in Canada.'),
    ('AU', 'event_contract', TRUE, 'Available in Australia.'),
    ('AU', 'sports_contract', TRUE, 'Available in Australia.'),
    ('FR', 'event_contract', TRUE, 'Available in France.'),
    ('DE', 'event_contract', TRUE, 'Available in Germany.'),
    ('ES', 'event_contract', TRUE, 'Available in Spain.'),
    ('IT', 'event_contract', TRUE, 'Available in Italy.'),
    ('NL', 'event_contract', TRUE, 'Available in the Netherlands.'),
    ('MA', 'event_contract', TRUE, 'Available in Morocco.'),
    ('AE', 'event_contract', TRUE, 'Available in the United Arab Emirates.'),
    ('SA', 'event_contract', TRUE, 'Available in Saudi Arabia.'),
    ('EG', 'event_contract', TRUE, 'Available in Egypt.'),
    ('JO', 'event_contract', TRUE, 'Available in Jordan.'),
    ('KW', 'event_contract', TRUE, 'Available in Kuwait.'),
    ('QA', 'event_contract', TRUE, 'Available in Qatar.'),
    ('BH', 'event_contract', TRUE, 'Available in Bahrain.'),
    ('OM', 'event_contract', TRUE, 'Available in Oman.'),
    ('TR', 'event_contract', TRUE, 'Available in Türkiye.'),
    ('JP', 'event_contract', TRUE, 'Available in Japan.'),
    ('KR', 'event_contract', TRUE, 'Available in South Korea.'),
    ('SG', 'event_contract', TRUE, 'Available in Singapore.'),
    ('BR', 'event_contract', TRUE, 'Available in Brazil.'),
    ('MX', 'event_contract', TRUE, 'Available in Mexico.'),
    ('IN', 'event_contract', TRUE, 'Available in India.'),
    ('ZA', 'event_contract', TRUE, 'Available in South Africa.'),
    ('NG', 'event_contract', TRUE, 'Available in Nigeria.'),
    ('KE', 'event_contract', TRUE, 'Available in Kenya.'),
    ('KP', 'event_contract', FALSE, 'This product is not available in your country.'),
    ('IR', 'event_contract', FALSE, 'This product is not available in your country.'),
    ('SY', 'event_contract', FALSE, 'This product is not available in your country.'),
    ('CU', 'event_contract', FALSE, 'This product is not available in your country.')
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Restrictions
-- ---------------------------------------------------------------------------

CREATE TABLE account_restrictions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    restriction_type restriction_type NOT NULL DEFAULT 'compliance',
    market_id UUID REFERENCES markets(id),
    product_type product_type,
    reason TEXT NOT NULL CHECK (length(btrim(reason)) > 0),
    starts_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    ends_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT account_restrictions_window CHECK (
        ends_at IS NULL OR ends_at > starts_at
    )
);

CREATE INDEX account_restrictions_user_idx
    ON account_restrictions (user_id, starts_at, ends_at);
CREATE INDEX account_restrictions_market_idx
    ON account_restrictions (market_id)
    WHERE market_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Bearer sessions
-- ---------------------------------------------------------------------------

CREATE TABLE auth_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash CHAR(64) NOT NULL UNIQUE
        CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    issued_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    last_seen_at TIMESTAMPTZ,
    user_agent TEXT,
    ip INET,
    CONSTRAINT auth_sessions_expiry CHECK (expires_at > issued_at),
    CONSTRAINT auth_sessions_revocation CHECK (
        revoked_at IS NULL OR revoked_at >= issued_at
    )
);

CREATE INDEX auth_sessions_user_idx
    ON auth_sessions (user_id, issued_at DESC);
CREATE INDEX auth_sessions_expiry_idx
    ON auth_sessions (expires_at)
    WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- Market catalogue metadata
-- ---------------------------------------------------------------------------

ALTER TABLE markets
    ADD COLUMN visibility market_visibility NOT NULL DEFAULT 'global',
    ADD COLUMN country_code CHAR(2);

ALTER TABLE markets
    ADD CONSTRAINT markets_local_country CHECK (
        (visibility = 'global' AND country_code IS NULL)
        OR (visibility = 'local' AND country_code IS NOT NULL
            AND country_code ~ '^[A-Z]{2}$')
    );

ALTER TABLE market_specs
    ADD COLUMN product_type product_type NOT NULL DEFAULT 'event_contract';

CREATE INDEX markets_catalogue_idx
    ON markets (visibility, country_code, status);
CREATE INDEX markets_status_idx ON markets (status);
