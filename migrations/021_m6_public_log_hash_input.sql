CREATE FUNCTION public_log_hash_input(
    p_market UUID,
    p_sequence BIGINT,
    p_event_type public_log_event_type,
    p_actor_kind public_actor_kind,
    p_actor_id UUID,
    p_actor_role admin_role,
    p_payload JSONB,
    p_previous_hash TEXT,
    p_created_at TIMESTAMPTZ
)
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT jsonb_build_object(
        'version', 1,
        'marketId', p_market,
        'sequence', p_sequence,
        'eventType', p_event_type,
        'actor', CASE
            WHEN p_actor_kind = 'participant'
                THEN jsonb_build_object(
                    'kind', 'participant',
                    'label', 'market participant'
                )
            ELSE jsonb_build_object(
                'kind', p_actor_kind,
                'id', p_actor_id,
                'role', p_actor_role
            )
        END,
        'payload', p_payload,
        'previousHash', p_previous_hash,
        'createdAt', to_char(
            p_created_at AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
        )
    )::text;
$$;

CREATE OR REPLACE FUNCTION public_log_payload_hash(
    p_market UUID,
    p_sequence BIGINT,
    p_event_type public_log_event_type,
    p_actor_kind public_actor_kind,
    p_actor_id UUID,
    p_actor_role admin_role,
    p_payload JSONB,
    p_previous_hash TEXT,
    p_created_at TIMESTAMPTZ
)
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = public, pg_temp
AS $$
    SELECT encode(
        digest(
            convert_to(
                public_log_hash_input(
                    p_market,
                    p_sequence,
                    p_event_type,
                    p_actor_kind,
                    p_actor_id,
                    p_actor_role,
                    p_payload,
                    p_previous_hash,
                    p_created_at
                ),
                'UTF8'
            ),
            'sha256'
        ),
        'hex'
    );
$$;

ALTER FUNCTION public_log_hash_input(
    UUID, BIGINT, public_log_event_type, public_actor_kind, UUID, admin_role,
    JSONB, TEXT, TIMESTAMPTZ
) OWNER TO praxis_m3_writer;

REVOKE EXECUTE ON FUNCTION public_log_hash_input(
    UUID, BIGINT, public_log_event_type, public_actor_kind, UUID, admin_role,
    JSONB, TEXT, TIMESTAMPTZ
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public_log_hash_input(
    UUID, BIGINT, public_log_event_type, public_actor_kind, UUID, admin_role,
    JSONB, TEXT, TIMESTAMPTZ
) TO praxis_app, praxis_m3_writer;
