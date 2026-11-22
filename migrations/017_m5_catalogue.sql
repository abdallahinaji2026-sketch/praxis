-- M5 catalogue: curated categories, tags, and draft-only assignments.
--
-- Taxonomy rows are owner/migration-managed. The runtime may read them and may
-- insert/delete assignments while a market is a draft, but it may never invent
-- a category or tag and never edit taxonomy rows.

CREATE TABLE market_categories (
    slug TEXT PRIMARY KEY
        CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,31}$'),
    name TEXT NOT NULL UNIQUE
        CHECK (length(btrim(name)) > 0),
    description TEXT,
    display_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE market_tags (
    slug TEXT PRIMARY KEY
        CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,31}$'),
    name TEXT NOT NULL UNIQUE
        CHECK (length(btrim(name)) > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE market_category_assignments (
    market_id UUID NOT NULL REFERENCES markets(id) ON DELETE RESTRICT,
    category_slug TEXT NOT NULL REFERENCES market_categories(slug)
        ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (market_id, category_slug)
);

CREATE TABLE market_tag_assignments (
    market_id UUID NOT NULL REFERENCES markets(id) ON DELETE RESTRICT,
    tag_slug TEXT NOT NULL REFERENCES market_tags(slug)
        ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (market_id, tag_slug)
);

-- A market may have at most 3 categories and 20 tags. The service enforces the
-- limits before insert so the API can return validation_error. The database
-- owns uniqueness, referential integrity, and the draft freeze.
CREATE FUNCTION assert_market_metadata_mutable() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    target_market UUID;
    current_status market_status;
BEGIN
    target_market := COALESCE(NEW.market_id, OLD.market_id);
    SELECT status INTO current_status FROM markets WHERE id = target_market;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'market % does not exist', target_market
            USING ERRCODE = '23503';
    END IF;
    IF current_status <> 'draft' THEN
        RAISE EXCEPTION 'market categories and tags are immutable after draft'
            USING ERRCODE = '23514',
                  CONSTRAINT = 'market_metadata_immutable';
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE TRIGGER market_category_assignments_draft_only
    BEFORE INSERT OR UPDATE OR DELETE ON market_category_assignments
    FOR EACH ROW EXECUTE FUNCTION assert_market_metadata_mutable();

CREATE TRIGGER market_tag_assignments_draft_only
    BEFORE INSERT OR UPDATE OR DELETE ON market_tag_assignments
    FOR EACH ROW EXECUTE FUNCTION assert_market_metadata_mutable();

INSERT INTO market_categories (slug, name, description, display_order) VALUES
    ('politics', 'Politics', 'Elections, legislation, and public policy.', 10),
    ('sports', 'Sports', 'Games, leagues, and sporting events.', 20),
    ('finance', 'Finance', 'Markets, companies, and economic indicators.', 30),
    ('science', 'Science', 'Research, space, and technology outcomes.', 40),
    ('culture', 'Culture', 'Entertainment, awards, and public life.', 50),
    ('weather', 'Weather', 'Weather and climate outcomes.', 60),
    ('other', 'Other', 'Markets that do not fit another category.', 70);

INSERT INTO market_tags (slug, name) VALUES
    ('election', 'Election'),
    ('policy', 'Policy'),
    ('crypto', 'Crypto'),
    ('ai', 'AI'),
    ('climate', 'Climate'),
    ('economy', 'Economy'),
    ('regulation', 'Regulation'),
    ('conflict', 'Conflict'),
    ('awards', 'Awards'),
    ('health', 'Health');

COMMENT ON TABLE market_categories IS
    'Curated category taxonomy. Owner/migration managed; no runtime CRUD.';
COMMENT ON TABLE market_tags IS
    'Curated tag taxonomy. Owner/migration managed; no runtime CRUD.';
COMMENT ON TABLE market_category_assignments IS
    'Draft-only category assignments, frozen when the market leaves draft.';
COMMENT ON TABLE market_tag_assignments IS
    'Draft-only tag assignments, frozen when the market leaves draft.';
