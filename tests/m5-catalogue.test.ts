import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listCategories, listTags, loadMarketTaxonomy } from "../src/catalogue.js";
import {
  createDraftMarket,
  createOpenMarket,
  openMarket,
  updateMarketSpec,
} from "../src/lifecycle.js";
import { listMarkets } from "../src/readModel.js";
import { buildServer } from "../src/server.js";
import { grantRole, MARKET_CREATOR_BOT_ID } from "./m3-helpers.js";
import {
  bearerHeaders,
  cleanupTestDatabase,
  createUser,
  getTestDatabaseUrls,
  issueTestToken,
  resetAndMigrate,
} from "./helpers.js";

let ownerPool: Pool;
let appPool: Pool;

beforeAll(async () => {
  await resetAndMigrate();
  const dbUrls = getTestDatabaseUrls();
  ownerPool = new Pool({ connectionString: dbUrls.ownerDatabaseUrl });
  appPool = new Pool({ connectionString: dbUrls.appDatabaseUrl });
});

afterAll(async () => {
  await ownerPool.end();
  await appPool.end();
  await cleanupTestDatabase();
});

function symbol(): string {
  return `m5cat_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

function fullSpec(): Record<string, unknown> {
  const now = Date.now();
  return {
    productType: "event_contract",
    question: "Will the M5 catalogue test pass?",
    primarySourceName: "Primary",
    primarySourceUrl: "https://primary.example/result",
    fallbackSourceName: "Fallback",
    fallbackSourceUrl: "https://fallback.example/result",
    resolutionTimezone: "UTC",
    closeTime: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
    tieBreakRule: "Nearest official result",
    postponementRule: "Wait for official confirmation",
    cancellationRule: "void_at_price",
    cancellationVoidPriceCents: 50,
    maxResolutionTime: new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString(),
    disputeWindowMinutes: 60,
  };
}

function server() {
  return buildServer({
    pool: appPool,
    auth: {
      developmentIssuer: false,
      trustedCountryHeader: "x-praxis-country",
      trustedRegionHeader: "x-praxis-region",
      sessionTtlSeconds: 3600,
      passwordMinLength: 12,
      loginRateLimitPerMinute: 10_000,
      signupRateLimitPerHour: 10_000,
    },
    limits: {
      readRateLimitPerMinute: 10_000,
      quoteRateLimitPerMinute: 10_000,
      adminReadRateLimitPerMinute: 10_000,
    },
  });
}

describe("M5 catalogue and draft-only assignments", () => {
  it("serves the seeded taxonomy in a stable order", async () => {
    const categories = await listCategories(appPool);
    expect(categories.map((category) => category.slug)).toEqual([
      "politics",
      "sports",
      "finance",
      "science",
      "culture",
      "weather",
      "other",
    ]);
    expect(categories[0]).toMatchObject({ name: "Politics", displayOrder: 10 });

    const tags = await listTags(appPool);
    expect(tags.map((tag) => tag.slug)).toEqual([
      "ai",
      "awards",
      "climate",
      "conflict",
      "crypto",
      "economy",
      "election",
      "health",
      "policy",
      "regulation",
    ]);
  });

  it("assigns and replaces categories/tags only while draft", async () => {
    const draft = await createDraftMarket(appPool, {
      symbol: symbol(),
      spec: fullSpec(),
      categories: ["politics"],
      tags: ["election", "policy"],
    });
    expect(await loadMarketTaxonomy(appPool, draft.marketId)).toEqual({
      categories: [{ slug: "politics", name: "Politics" }],
      tags: [
        { slug: "election", name: "Election" },
        { slug: "policy", name: "Policy" },
      ],
    });

    const updated = await updateMarketSpec(appPool, {
      actorId: MARKET_CREATOR_BOT_ID,
      marketId: draft.marketId,
      categories: ["sports"],
      tags: [],
    });
    expect(updated?.question).toBe("Will the M5 catalogue test pass?");
    expect(await loadMarketTaxonomy(appPool, draft.marketId)).toEqual({
      categories: [{ slug: "sports", name: "Sports" }],
      tags: [],
    });

    await updateMarketSpec(appPool, {
      actorId: MARKET_CREATOR_BOT_ID,
      marketId: draft.marketId,
      tags: ["economy"],
    });
    expect(await loadMarketTaxonomy(appPool, draft.marketId)).toEqual({
      categories: [{ slug: "sports", name: "Sports" }],
      tags: [{ slug: "economy", name: "Economy" }],
    });

    await openMarket(appPool, {
      actorId: MARKET_CREATOR_BOT_ID,
      marketId: draft.marketId,
    });
    await expect(
      updateMarketSpec(appPool, {
        actorId: MARKET_CREATOR_BOT_ID,
        marketId: draft.marketId,
        tags: ["policy"],
      })
    ).rejects.toMatchObject({
      code: "market_spec_error",
      httpStatus: 422,
      message: expect.stringContaining("immutable"),
    });
    expect(await loadMarketTaxonomy(appPool, draft.marketId)).toEqual({
      categories: [{ slug: "sports", name: "Sports" }],
      tags: [{ slug: "economy", name: "Economy" }],
    });
  });

  it("enforces the draft freeze in the database, not only the service", async () => {
    const draft = await createDraftMarket(appPool, {
      symbol: symbol(),
      spec: fullSpec(),
      categories: ["science"],
      tags: ["ai"],
    });
    await openMarket(appPool, {
      actorId: MARKET_CREATOR_BOT_ID,
      marketId: draft.marketId,
    });

    await expect(
      ownerPool.query(
        `INSERT INTO market_category_assignments (market_id, category_slug)
         VALUES ($1, 'culture')`,
        [draft.marketId]
      )
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "market_metadata_immutable",
    });
    await expect(
      ownerPool.query(
        `DELETE FROM market_tag_assignments WHERE market_id = $1`,
        [draft.marketId]
      )
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "market_metadata_immutable",
    });
  });

  it("rejects unknown, duplicate, and over-limit assignments before insertion", async () => {
    const unknownCategory = createDraftMarket(appPool, {
      symbol: symbol(),
      categories: ["not-a-category"],
    });
    await expect(unknownCategory).rejects.toMatchObject({
      code: "validation_error",
      message: expect.stringContaining("Unknown category"),
    });

    const unknownTag = createDraftMarket(appPool, {
      symbol: symbol(),
      tags: ["not-a-tag"],
    });
    await expect(unknownTag).rejects.toMatchObject({
      code: "validation_error",
      message: expect.stringContaining("Unknown tag"),
    });

    await expect(
      createDraftMarket(appPool, {
        symbol: symbol(),
        tags: ["economy", "economy"],
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      createDraftMarket(appPool, {
        symbol: symbol(),
        categories: ["politics", "sports", "finance", "science"],
      })
    ).rejects.toMatchObject({ code: "validation_error" });

    await expect(
      createDraftMarket(appPool, {
        symbol: symbol(),
        tags: [
          "election",
          "policy",
          "crypto",
          "ai",
          "climate",
          "economy",
          "regulation",
          "conflict",
          "awards",
          "health",
          "election",
        ],
      })
    ).rejects.toMatchObject({ code: "validation_error" });
  });

  it("keeps taxonomy owner-managed: the runtime has no write grant", async () => {
    await expect(
      appPool.query(
        `INSERT INTO market_categories (slug, name) VALUES ('invented', 'Invented')`
      )
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      appPool.query(`UPDATE market_tags SET name = 'Changed' WHERE slug = 'ai'`)
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      appPool.query(`DELETE FROM market_categories WHERE slug = 'other'`)
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("creates open markets with assignments and hides drafts from the list", async () => {
    const user = await createUser(appPool);
    const draft = await createDraftMarket(appPool, {
      symbol: symbol(),
      categories: ["weather"],
      tags: ["climate"],
    });
    const open = await createOpenMarket(appPool, {
      symbol: symbol(),
      categories: ["weather"],
      tags: ["climate"],
    });

    const draftPage = await listMarkets(appPool, {
      userId: user.userId,
      category: "weather",
      tags: ["climate"],
      limit: 100,
    });
    expect(
      draftPage.markets.some((market) => market.marketId === draft.marketId)
    ).toBe(false);

    const openPage = await listMarkets(appPool, {
      userId: user.userId,
      category: "weather",
      tags: ["climate"],
      limit: 100,
    });
    const found = openPage.markets.find(
      (market) => market.marketId === open.marketId
    );
    expect(found).toMatchObject({
      categories: [{ slug: "weather", name: "Weather" }],
      tags: [{ slug: "climate", name: "Climate" }],
    });
  });

  it("wires create, patch, and taxonomy reads through the HTTP routes", async () => {
    const creator = await createUser(appPool);
    await grantRole(ownerPool, creator.userId, "market_creator");
    const token = await issueTestToken(appPool, creator.userId);
    const app = server();

    try {
      const categoriesResponse = await app.inject({
        method: "GET",
        url: "/v1/categories",
        headers: bearerHeaders(token),
      });
      expect(categoriesResponse.statusCode).toBe(200);
      expect(categoriesResponse.json().categories).toHaveLength(7);

      const tagsResponse = await app.inject({
        method: "GET",
        url: "/v1/tags",
        headers: bearerHeaders(token),
      });
      expect(tagsResponse.statusCode).toBe(200);
      expect(tagsResponse.json().tags).toHaveLength(10);

      const created = await app.inject({
        method: "POST",
        url: "/v1/markets/drafts",
        headers: bearerHeaders(token),
        payload: {
          symbol: symbol(),
          categories: ["politics"],
          tags: ["election"],
          spec: fullSpec(),
        },
      });
      expect(created.statusCode).toBe(201);
      const marketId = created.json().marketId as string;

      const patched = await app.inject({
        method: "PATCH",
        url: `/v1/markets/${marketId}/spec`,
        headers: bearerHeaders(token),
        payload: { tags: ["economy", "policy"] },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json()).toMatchObject({
        status: "draft",
        spec: { question: "Will the M5 catalogue test pass?" },
      });
      expect(await loadMarketTaxonomy(appPool, marketId)).toEqual({
        categories: [{ slug: "politics", name: "Politics" }],
        tags: [
          { slug: "economy", name: "Economy" },
          { slug: "policy", name: "Policy" },
        ],
      });

      const invalid = await app.inject({
        method: "POST",
        url: "/v1/markets/drafts",
        headers: bearerHeaders(token),
        payload: { symbol: symbol(), tags: ["nope"] },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error).toBe("validation_error");

      const opened = await app.inject({
        method: "POST",
        url: `/v1/markets/${marketId}/open`,
        headers: bearerHeaders(token),
      });
      expect(opened.statusCode).toBe(200);

      const frozen = await app.inject({
        method: "PATCH",
        url: `/v1/markets/${marketId}/spec`,
        headers: bearerHeaders(token),
        payload: { tags: ["climate"] },
      });
      expect(frozen.statusCode).toBe(422);
      expect(frozen.json().error).toBe("market_spec_error");

      const listed = await app.inject({
        method: "GET",
        url: "/v1/markets?category=politics&tags=economy,policy&tagMode=all",
        headers: bearerHeaders(token),
      });
      expect(listed.statusCode).toBe(200);
      expect(
        listed
          .json()
          .markets.some((market: { marketId: string }) => market.marketId === marketId)
      ).toBe(true);
    } finally {
      await app.close();
    }
  });
});
