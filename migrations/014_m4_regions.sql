-- M4 review: jurisdiction policy is keyed by country and region/state.
--
-- A missing row is a deny. US policy is state-level only: there is no
-- country-wide US row, so a US profile without a verified state is denied.
-- Non-US policy may use the explicit country-wide `*` region.

ALTER TABLE user_profiles
    ADD COLUMN residency_region TEXT
        CHECK (residency_region IS NULL OR residency_region ~ '^[A-Z0-9]{1,3}$');

ALTER TABLE jurisdiction_policies
    ADD COLUMN region_code TEXT NOT NULL DEFAULT '*'
        CHECK (region_code = '*' OR region_code ~ '^[A-Z0-9]{1,3}$');

ALTER TABLE jurisdiction_policies
    DROP CONSTRAINT jurisdiction_policies_pkey;

-- Old US rows were country-wide. US must now be explicit per state, so remove
-- them and seed state rows below.
DELETE FROM jurisdiction_policies WHERE country_code = 'US';

ALTER TABLE jurisdiction_policies
    ADD CONSTRAINT jurisdiction_policies_pkey
    PRIMARY KEY (country_code, region_code, product_type);

ALTER TABLE jurisdiction_policies
    ADD CONSTRAINT jurisdiction_us_requires_state
    CHECK (country_code <> 'US' OR region_code <> '*');

-- Event and sports contracts are enabled in every US state, DC, and territory
-- for this play-money release. This is illustrative product policy, not legal
-- advice; production must replace it after state-by-state legal review.
INSERT INTO jurisdiction_policies
    (country_code, region_code, product_type, allowed, reason)
SELECT 'US', state_code, product_type, TRUE, 'Available in the United States.'
  FROM (VALUES
    ('AL'), ('AK'), ('AZ'), ('AR'), ('CA'), ('CO'), ('CT'), ('DE'),
    ('FL'), ('GA'), ('HI'), ('ID'), ('IL'), ('IN'), ('IA'), ('KS'),
    ('KY'), ('LA'), ('ME'), ('MD'), ('MA'), ('MI'), ('MN'), ('MS'),
    ('MO'), ('MT'), ('NE'), ('NV'), ('NH'), ('NJ'), ('NM'), ('NY'),
    ('NC'), ('ND'), ('OH'), ('OK'), ('OR'), ('PA'), ('RI'), ('SC'),
    ('SD'), ('TN'), ('TX'), ('UT'), ('VT'), ('VA'), ('WA'), ('WV'),
    ('WI'), ('WY'), ('DC'), ('AS'), ('GU'), ('MP'), ('PR'), ('VI')
  ) AS us_states(state_code)
  CROSS JOIN (VALUES
    ('event_contract'::product_type),
    ('sports_contract'::product_type)
  ) AS products(product_type)
ON CONFLICT DO NOTHING;

-- Financial contracts are an illustrative state-level allow. Every other US
-- state or territory has no financial row, which is a deny.
INSERT INTO jurisdiction_policies
    (country_code, region_code, product_type, allowed, reason)
VALUES
    ('US', 'NV', 'financial_contract', TRUE, 'Available in Nevada.'),
    ('US', 'NY', 'financial_contract', TRUE, 'Available in New York.')
ON CONFLICT DO NOTHING;

COMMENT ON COLUMN user_profiles.residency_region IS
    'Verified state/region code, without the country prefix (e.g. NV for US-NV).';
COMMENT ON COLUMN jurisdiction_policies.region_code IS
    'State/region code, or * for an explicit non-US country-wide policy. US rows must name a state.';
