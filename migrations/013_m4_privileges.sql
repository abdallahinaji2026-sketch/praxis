-- M4 runtime privileges.

REVOKE ALL ON
    user_profiles,
    jurisdiction_policies,
    account_restrictions,
    auth_sessions
FROM praxis_app;

-- Profiles are readable by the app; the app may update self-service fields and
-- the KYC columns through the audited admin route. There is no DELETE.
GRANT SELECT ON user_profiles TO praxis_app;
GRANT UPDATE (
    residency_country,
    date_of_birth,
    kyc_status,
    kyc_verified_at,
    withdrawal_status,
    daily_trade_limit_cents
) ON user_profiles TO praxis_app;

-- Policy and restriction rows are read-only to the runtime. They are managed
-- by migrations or the owner role.
GRANT SELECT ON jurisdiction_policies, account_restrictions TO praxis_app;

-- Sessions are created by the auth service and may be revoked or touched.
GRANT SELECT, INSERT ON auth_sessions TO praxis_app;
GRANT UPDATE (revoked_at, last_seen_at) ON auth_sessions TO praxis_app;

REVOKE DELETE, TRUNCATE ON
    user_profiles,
    jurisdiction_policies,
    account_restrictions,
    auth_sessions
FROM praxis_app;

-- Profile rows may only be created by the SECURITY DEFINER bootstrap trigger.
REVOKE INSERT ON user_profiles FROM praxis_app;
REVOKE INSERT, UPDATE ON jurisdiction_policies, account_restrictions FROM praxis_app;

-- Existing grants keep the catalogue readable, but visibility metadata is not
-- silently editable at runtime.
REVOKE UPDATE ON markets FROM praxis_app;
GRANT UPDATE (
    status,
    resolution,
    resolved_at,
    resolved_by,
    opened_at,
    opened_by,
    closed_at,
    closed_by,
    proposed_at,
    voided_at,
    voided_by
) ON markets TO praxis_app;
