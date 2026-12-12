import type { Pool, PoolClient } from "pg";
import { ValidationError } from "./ledger.js";

type Db = Pool | PoolClient;

export interface TaxonomyEntry {
  slug: string;
  name: string;
}

export interface CategoryEntry extends TaxonomyEntry {
  description: string | null;
  displayOrder: number;
}

export interface MarketTaxonomy {
  categories: TaxonomyEntry[];
  tags: TaxonomyEntry[];
}

export interface AssignmentInput {
  categories?: string[];
  tags?: string[];
}

export const MAX_CATEGORIES_PER_MARKET = 3;
export const MAX_TAGS_PER_MARKET = 20;

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/;

export function normalizeSlug(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be a string`);
  }
  const slug = value.trim().toLowerCase();
  if (!SLUG_PATTERN.test(slug)) {
    throw new ValidationError(
      `${field} must be 2..32 lowercase letters, digits, or hyphens`
    );
  }
  return slug;
}

export function parseSlugList(
  value: unknown,
  field: string,
  max: number
): string[] {
  if (!Array.isArray(value)) {
    throw new ValidationError(`${field} must be an array of slugs`);
  }
  if (value.length > max) {
    throw new ValidationError(`${field} may contain at most ${max} slugs`);
  }
  const normalized = value.map((entry, index) =>
    normalizeSlug(entry, `${field}[${index}]`)
  );
  if (new Set(normalized).size !== normalized.length) {
    throw new ValidationError(`${field} must not contain duplicate slugs`);
  }
  return normalized;
}

export function parseAssignmentInput(
  body: Record<string, unknown>
): AssignmentInput {
  const result: AssignmentInput = {};
  if (body.categories !== undefined) {
    result.categories = parseSlugList(
      body.categories,
      "categories",
      MAX_CATEGORIES_PER_MARKET
    );
  }
  if (body.tags !== undefined) {
    result.tags = parseSlugList(body.tags, "tags", MAX_TAGS_PER_MARKET);
  }
  return result;
}

export function parseListCsv(value: unknown, field: string): string[] {
  if (value === undefined) {
    return [];
  }
  if (typeof value !== "string") {
    throw new ValidationError(`${field} must be a comma-separated string`);
  }
  if (value.trim() === "") {
    return [];
  }
  return value.split(",").map((entry, index) =>
    normalizeSlug(entry, `${field}[${index}]`)
  );
}

interface TaxonomyRow {
  slug: string;
  name: string;
  description?: string | null;
  display_order?: number;
}

export async function listCategories(db: Db): Promise<CategoryEntry[]> {
  const result = await db.query<TaxonomyRow>(
    `SELECT slug, name, description, display_order
       FROM market_categories
      ORDER BY display_order, slug`
  );
  return result.rows.map((row) => ({
    slug: row.slug,
    name: row.name,
    description: row.description ?? null,
    displayOrder: row.display_order ?? 0,
  }));
}

export async function listTags(db: Db): Promise<TaxonomyEntry[]> {
  const result = await db.query<TaxonomyRow>(
    `SELECT slug, name FROM market_tags ORDER BY name, slug`
  );
  return result.rows.map((row) => ({ slug: row.slug, name: row.name }));
}

/**
 * Validate category and tag slugs in one query. Duplicates and limits are
 * rejected by parseSlugList before this function is reached.
 */
export async function assertKnownSlugs(
  db: Db,
  input: { categories?: string[]; tags?: string[] }
): Promise<void> {
  const categories = input.categories ?? [];
  const tags = input.tags ?? [];
  if (categories.length === 0 && tags.length === 0) {
    return;
  }

  const result = await db.query<{ kind: "category" | "tag"; slug: string }>(
    `SELECT 'category'::text AS kind, slug
       FROM market_categories
      WHERE slug = ANY($1::text[])
     UNION ALL
     SELECT 'tag'::text AS kind, slug
       FROM market_tags
      WHERE slug = ANY($2::text[])`,
    [categories, tags]
  );
  const knownCategories = new Set(
    result.rows.filter((row) => row.kind === "category").map((row) => row.slug)
  );
  const knownTags = new Set(
    result.rows.filter((row) => row.kind === "tag").map((row) => row.slug)
  );
  const missingCategory = categories.find((slug) => !knownCategories.has(slug));
  if (missingCategory !== undefined) {
    throw new ValidationError(`Unknown category slug: ${missingCategory}`);
  }
  const missingTag = tags.find((slug) => !knownTags.has(slug));
  if (missingTag !== undefined) {
    throw new ValidationError(`Unknown tag slug: ${missingTag}`);
  }
}

/**
 * Replace one or both assignment sets inside the caller's draft transaction.
 * `undefined` leaves that side unchanged; `[]` clears it. The caller already
 * holds the market row lock and has checked that the market is a draft.
 */
export async function replaceMarketAssignments(
  client: PoolClient,
  marketId: string,
  input: AssignmentInput
): Promise<void> {
  const categories = input.categories;
  const tags = input.tags;
  if (categories === undefined && tags === undefined) {
    return;
  }
  if (categories !== undefined && categories.length > MAX_CATEGORIES_PER_MARKET) {
    throw new ValidationError(
      `A market may have at most ${MAX_CATEGORIES_PER_MARKET} categories`
    );
  }
  if (tags !== undefined && tags.length > MAX_TAGS_PER_MARKET) {
    throw new ValidationError(`A market may have at most ${MAX_TAGS_PER_MARKET} tags`);
  }
  if (new Set(categories ?? []).size !== (categories ?? []).length) {
    throw new ValidationError("categories must not contain duplicate slugs");
  }
  if (new Set(tags ?? []).size !== (tags ?? []).length) {
    throw new ValidationError("tags must not contain duplicate slugs");
  }

  await assertKnownSlugs(client, { categories, tags });

  if (categories !== undefined) {
    await client.query(
      `DELETE FROM market_category_assignments WHERE market_id = $1`,
      [marketId]
    );
    if (categories.length > 0) {
      await client.query(
        `INSERT INTO market_category_assignments (market_id, category_slug)
         SELECT $1, slug FROM unnest($2::text[]) AS slug`,
        [marketId, categories]
      );
    }
  }
  if (tags !== undefined) {
    await client.query(`DELETE FROM market_tag_assignments WHERE market_id = $1`, [
      marketId,
    ]);
    if (tags.length > 0) {
      await client.query(
        `INSERT INTO market_tag_assignments (market_id, tag_slug)
         SELECT $1, slug FROM unnest($2::text[]) AS slug`,
        [marketId, tags]
      );
    }
  }
}

export async function loadMarketTaxonomy(
  db: Db,
  marketId: string
): Promise<MarketTaxonomy> {
  const result = await db.query<{
    categories: TaxonomyEntry[];
    tags: TaxonomyEntry[];
  }>(
    `SELECT
       COALESCE((
         SELECT jsonb_agg(jsonb_build_object('slug', c.slug, 'name', c.name)
                          ORDER BY c.display_order, c.slug)
           FROM market_category_assignments a
           JOIN market_categories c ON c.slug = a.category_slug
          WHERE a.market_id = $1
       ), '[]'::jsonb) AS categories,
       COALESCE((
         SELECT jsonb_agg(jsonb_build_object('slug', t.slug, 'name', t.name)
                          ORDER BY t.name, t.slug)
           FROM market_tag_assignments a
           JOIN market_tags t ON t.slug = a.tag_slug
          WHERE a.market_id = $1
       ), '[]'::jsonb) AS tags`,
    [marketId]
  );
  return result.rows[0] ?? { categories: [], tags: [] };
}
