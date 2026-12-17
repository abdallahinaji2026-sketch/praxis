import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MarketSpecInput } from "../src/market.js";
import { createOpenMarket, tick } from "../src/lifecycle.js";
import { buildServer } from "../src/server.js";
import { createFundedUsers } from "./m2-helpers.js";
import { afterDisputeWindow, grantRole } from "./m3-helpers.js";
import {
  bearerHeaders,
  cleanupTestDatabase,
  createUser,
  issueTestToken,
  resetAndMigrate,
} from "./helpers.js";

const BROWSER_ORIGIN = "http://localhost:3000";
const SESSION_COOKIE = "__Host-praxis_session";
const PRE_AUTH_COOKIE = "__Host-praxis_pre_auth";
const CSRF_COOKIE = "__Host-praxis_csrf";

let ownerPool: Pool;
let appPool: Pool;

beforeAll(async () => {
  const databaseUrls = await resetAndMigrate();
  ownerPool = new Pool({ connectionString: databaseUrls.ownerDatabaseUrl });
  appPool = new Pool({ connectionString: databaseUrls.appDatabaseUrl });
});

afterAll(async () => {
  await Promise.all([appPool.end(), ownerPool.end()]);
  await cleanupTestDatabase();
});

function idempotencyKey(): string {
  return randomUUID();
}

function cookiePair(
  response: { headers: { "set-cookie"?: string | string[] } },
  name: string
): string {
  const value = response.headers["set-cookie"];
  const cookies = value === undefined ? [] : Array.isArray(value) ? value : [value];
  const cookie = cookies.find((item) => item.startsWith(`${name}=`));
  if (!cookie) {
    throw new Error(`Missing ${name} Set-Cookie header`);
  }
  return cookie.split(";", 1)[0]!;
}

function marketSpec(): MarketSpecInput {
  const now = Date.now();
  return {
    productType: "event_contract",
    question: "Will the signup-to-settlement test resolve YES?",
    primarySourceName: "Test primary source",
    primarySourceUrl: "https://example.com/primary",
    fallbackSourceName: "Test fallback source",
    fallbackSourceUrl: "https://example.com/fallback",
    resolutionTimezone: "UTC",
    closeTime: new Date(now + 3_600_000).toISOString(),
    tieBreakRule: "Use the official result",
    postponementRule: "Wait for the official result",
    cancellationRule: "void_at_price",
    cancellationVoidPriceCents: 50,
    lastTradeFallbackPriceCents: 50,
    maxResolutionTime: new Date(now + 7_200_000).toISOString(),
    disputeWindowMinutes: 1,
    disputeDecisionDeadlineMinutes: 4320,
  };
}

describe("signup-to-settlement HTTP journey", () => {
  it("signs up, completes KYC, trades, and receives a settled payout", async () => {
    const marketCreator = await createUser(ownerPool);
    const resolver = await createUser(ownerPool);
    const complianceReviewer = await createUser(ownerPool);
    await Promise.all([
      grantRole(ownerPool, marketCreator.userId, "market_creator"),
      grantRole(ownerPool, resolver.userId, "resolver"),
      grantRole(ownerPool, complianceReviewer.userId, "compliance"),
    ]);

    const market = await createOpenMarket(appPool, {
      actorId: marketCreator.userId,
      symbol: `E2E_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
      spec: marketSpec(),
    });
    const [counterparty] = await createFundedUsers(
      ownerPool,
      appPool,
      1,
      10_000n
    );
    if (!counterparty) {
      throw new Error("Counterparty setup did not return a user");
    }

    const server = buildServer({
      pool: appPool,
      auth: {
        browserOrigin: BROWSER_ORIGIN,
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

    try {
      const csrfBootstrap = await server.inject({
        method: "GET",
        url: "/v1/auth/csrf",
      });
      expect(csrfBootstrap.statusCode).toBe(200);
      const initialCsrfToken = (
        csrfBootstrap.json() as { csrfToken: string }
      ).csrfToken;
      const initialCookie = [
        cookiePair(csrfBootstrap, CSRF_COOKIE),
        cookiePair(csrfBootstrap, PRE_AUTH_COOKIE),
      ].join("; ");

      const signup = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        headers: {
          origin: BROWSER_ORIGIN,
          cookie: initialCookie,
          "x-csrf-token": initialCsrfToken,
          "x-auth-transport": "cookie",
        },
        payload: {
          handle: `journey_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
          password: "correct horse battery staple",
          residencyCountry: "US",
          residencyRegion: "NV",
        },
      });
      expect(signup.statusCode).toBe(201);
      const signupBody = signup.json() as {
        userId: string;
        csrfToken: string;
        playGrant: { amountCents: string; currency: string };
      };
      expect(signupBody.playGrant).toMatchObject({
        amountCents: "100000",
        currency: "PLAY",
      });

      const userCookie = [
        cookiePair(signup, SESSION_COOKIE),
        cookiePair(signup, CSRF_COOKIE),
      ].join("; ");
      const userMutationHeaders = () => ({
        origin: BROWSER_ORIGIN,
        cookie: userCookie,
        "x-csrf-token": signupBody.csrfToken,
        "x-auth-transport": "cookie",
      });

      const signupWallet = await server.inject({
        method: "GET",
        url: "/v1/me/wallet",
        headers: { cookie: userCookie },
      });
      expect(signupWallet.statusCode).toBe(200);
      expect(signupWallet.json()).toMatchObject({
        availableCents: "100000",
        reservedCents: "0",
        faucet: {
          canRequest: false,
          grantAmountCents: "10000",
        },
      });
      const initialActivity = await server.inject({
        method: "GET",
        url: "/v1/me/activity",
        headers: { cookie: userCookie },
      });
      expect(initialActivity.statusCode).toBe(200);
      expect(initialActivity.json().items).toContainEqual(
        expect.objectContaining({ kind: "grant", amountCents: "100000" })
      );

      const kycSubmission = await server.inject({
        method: "PATCH",
        url: "/v1/me/kyc",
        headers: userMutationHeaders(),
        payload: { residencyCountry: "US", residencyRegion: "NV" },
      });
      expect(kycSubmission.statusCode).toBe(200);
      expect(kycSubmission.json()).toMatchObject({
        userId: signupBody.userId,
        kycStatus: "pending",
      });

      const complianceToken = await issueTestToken(
        appPool,
        complianceReviewer.userId
      );
      const approvedKyc = await server.inject({
        method: "PATCH",
        url: `/v1/admin/users/${signupBody.userId}/kyc`,
        headers: bearerHeaders(complianceToken),
        payload: { kycStatus: "verified" },
      });
      expect(approvedKyc.statusCode).toBe(200);
      expect(approvedKyc.json()).toMatchObject({
        userId: signupBody.userId,
        kycStatus: "verified",
      });

      const counterpartyToken = await issueTestToken(appPool, counterparty.userId);
      const counterpartyOrder = await server.inject({
        method: "POST",
        url: "/v1/orders",
        headers: {
          ...bearerHeaders(counterpartyToken),
          "idempotency-key": idempotencyKey(),
        },
        payload: {
          marketId: market.marketId,
          side: "buy",
          outcome: "NO",
          priceCents: 50,
          quantity: "10",
        },
      });
      expect(counterpartyOrder.statusCode).toBe(201);

      const quote = await server.inject({
        method: "POST",
        url: `/v1/markets/${market.marketId}/quote`,
        headers: userMutationHeaders(),
        payload: {
          side: "buy",
          outcome: "YES",
          priceCents: 50,
          quantity: "10",
        },
      });
      expect(quote.statusCode).toBe(200);
      const quoteBody = quote.json() as { bookVersion: string };

      const order = await server.inject({
        method: "POST",
        url: "/v1/orders",
        headers: {
          ...userMutationHeaders(),
          "idempotency-key": idempotencyKey(),
        },
        payload: {
          marketId: market.marketId,
          side: "buy",
          outcome: "YES",
          priceCents: 50,
          quantity: "10",
          expectedBookVersion: quoteBody.bookVersion,
        },
      });
      expect(order.statusCode).toBe(201);
      const tradeActivity = await server.inject({
        method: "GET",
        url: "/v1/me/activity",
        headers: { cookie: userCookie },
      });
      expect(tradeActivity.json().items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: "order", label: "Order placed" }),
          expect.objectContaining({ kind: "fill", label: "Buy YES filled" }),
        ])
      );

      const creatorToken = await issueTestToken(appPool, marketCreator.userId);
      const closed = await server.inject({
        method: "POST",
        url: `/v1/markets/${market.marketId}/close`,
        headers: {
          ...bearerHeaders(creatorToken),
          "idempotency-key": idempotencyKey(),
        },
      });
      expect(closed.statusCode).toBe(200);

      const resolverToken = await issueTestToken(appPool, resolver.userId);
      const proposal = await server.inject({
        method: "POST",
        url: `/v1/markets/${market.marketId}/proposals`,
        headers: {
          ...bearerHeaders(resolverToken),
          "idempotency-key": idempotencyKey(),
        },
        payload: {
          outcome: "YES",
          evidenceUrl: "https://example.com/result",
          notes: "The test event occurred.",
        },
      });
      expect(proposal.statusCode).toBe(201);

      const scheduler = await tick(appPool, {
        now: afterDisputeWindow(2 * 60 * 1000),
      });
      expect(scheduler.errors).toEqual([]);
      expect(scheduler.actions).toContainEqual(
        expect.objectContaining({
          marketId: market.marketId,
          phase: "proposal_deadline",
          operation: "resolution.auto_finalize",
          changed: true,
        })
      );

      const detail = await server.inject({
        method: "GET",
        url: `/v1/markets/${market.marketId}`,
        headers: { cookie: userCookie },
      });
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({
        status: "resolved",
        resolution: "YES",
      });

      const portfolio = await server.inject({
        method: "GET",
        url: "/v1/me/portfolio",
        headers: { cookie: userCookie },
      });
      expect(portfolio.statusCode).toBe(200);
      const portfolioBody = portfolio.json() as {
        positions: Array<{
          marketId: string;
          outcome: string;
          shares: string;
          status: string;
          realizedPnlCents: { numerator: string; denominator: string };
        }>;
      };
      expect(portfolioBody.positions).toContainEqual(
        expect.objectContaining({
          marketId: market.marketId,
          outcome: "YES",
          shares: "0",
          status: "resolved",
        })
      );
      const position = portfolioBody.positions.find(
        (item) => item.marketId === market.marketId
      )!;
      expect(BigInt(position.realizedPnlCents.numerator)).toBeGreaterThan(0n);

      const wallet = await server.inject({
        method: "GET",
        url: "/v1/me/wallet",
        headers: { cookie: userCookie },
      });
      expect(wallet.statusCode).toBe(200);
      expect(
        BigInt((wallet.json() as { availableCents: string }).availableCents)
      ).toBeGreaterThan(100_000n);
      const settledActivity = await server.inject({
        method: "GET",
        url: "/v1/me/activity",
        headers: { cookie: userCookie },
      });
      expect(settledActivity.json().items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "settlement",
            label: "Market settled YES",
          }),
        ])
      );
    } finally {
      await server.close();
    }
  });
});
