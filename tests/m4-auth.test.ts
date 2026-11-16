import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashSessionToken } from "../src/auth.js";
import { closeMarket, placeOrder } from "../src/market.js";
import { createOpenMarket } from "../src/lifecycle.js";
import { buildServer } from "../src/server.js";
import { postLedgerTransaction } from "../src/ledger.js";
import {
  MARKET_CREATOR_BOT_ID,
} from "./m3-helpers.js";
import {
  SYSTEM_FAUCET_ACCOUNT_ID,
  SYSTEM_USER_ID,
  appDatabaseUrl,
  bearerHeaders,
  createUser,
  issueTestToken,
  ownerDatabaseUrl,
  resetAndMigrate,
  type TestUser,
} from "./helpers.js";

let ownerPool: Pool;
let appPool: Pool;

beforeAll(async () => {
  await resetAndMigrate();
  ownerPool = new Pool({ connectionString: ownerDatabaseUrl });
  appPool = new Pool({ connectionString: appDatabaseUrl });
});

afterAll(async () => {
  await ownerPool.end();
  await appPool.end();
});

function key(): string {
  return randomUUID();
}

function makeServer(options: {
  trustedCountryHeader?: string | null;
  developmentIssuer?: boolean;
} = {}) {
  return buildServer({
    pool: appPool,
    auth: {
      developmentIssuer: options.developmentIssuer ?? true,
      trustedCountryHeader:
        options.trustedCountryHeader === undefined
          ? "x-praxis-country"
          : options.trustedCountryHeader,
      sessionTtlSeconds: 3600,
    },
  });
}

async function fund(user: TestUser, cents = 10_000n): Promise<void> {
  await postLedgerTransaction(appPool, {
    actorId: SYSTEM_USER_ID,
    idempotencyKey: key(),
    operation: "tests.m4.fund",
    path: "/tests/m4/fund",
    txType: "faucet_grant",
    currency: "PLAY",
    entries: [
      { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -cents },
      { accountId: user.availableAccountId, amountCents: cents },
    ],
  });
}

async function market(
  options: {
    productType?: "event_contract" | "sports_contract" | "financial_contract";
    visibility?: "global" | "local";
    countryCode?: string;
  } = {}
): Promise<string> {
  const created = await createOpenMarket(appPool, {
    symbol: `m4_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    actorId: MARKET_CREATOR_BOT_ID,
    visibility: options.visibility,
    countryCode: options.countryCode,
    spec: { productType: options.productType ?? "event_contract" },
  });
  return created.marketId;
}

async function authToken(userId: string): Promise<string> {
  return issueTestToken(appPool, userId);
}

describe("M4 authenticated identity", () => {
  it("requires a bearer token and never trusts a body actor", async () => {
    const alice = await createUser(appPool);
    const bob = await createUser(appPool);
    await fund(alice, 10_000n);
    const marketId = await market();
    const token = await authToken(alice.userId);
    const server = makeServer();

    try {
      const missing = await server.inject({
        method: "GET",
        url: "/v1/me",
      });
      expect(missing.statusCode).toBe(401);
      expect(missing.json()).toMatchObject({ error: "authentication_required" });

      const invalid = await server.inject({
        method: "GET",
        url: "/v1/me",
        headers: { authorization: "Bearer not-a-real-token" },
      });
      expect(invalid.statusCode).toBe(401);

      const me = await server.inject({
        method: "GET",
        url: "/v1/me",
        headers: bearerHeaders(token),
      });
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({
        user: { id: alice.userId },
        profile: { kycStatus: "verified", residencyCountry: "US" },
        permissions: {
          can_view_wallet: true,
          can_deposit: true,
          can_withdraw: false,
        },
      });

      const order = await server.inject({
        method: "POST",
        url: "/v1/orders",
        headers: {
          ...bearerHeaders(token),
          "idempotency-key": key(),
        },
        payload: {
          actorId: bob.userId,
          marketId,
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          quantity: "1",
        },
      });
      expect(order.statusCode).toBe(201);
      expect(order.json()).toMatchObject({
        order: { userId: alice.userId, marketId },
      });

      const stored = await ownerPool.query<{ user_id: string }>(
        "SELECT user_id FROM orders WHERE id = $1",
        [(order.json() as { order: { id: string } }).order.id]
      );
      expect(stored.rows[0]?.user_id).toBe(alice.userId);

      const foreignBalance = await server.inject({
        method: "GET",
        url: `/v1/accounts/${bob.availableAccountId}/balance`,
        headers: bearerHeaders(token),
      });
      expect(foreignBalance.statusCode).toBe(404);

      const foreignPositions = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/positions?userId=${bob.userId}`,
        headers: bearerHeaders(token),
      });
      expect(foreignPositions.statusCode).toBe(403);

      const foreignFaucet = await server.inject({
        method: "POST",
        url: "/v1/ledger/faucet-grants",
        headers: {
          ...bearerHeaders(token),
          "idempotency-key": key(),
        },
        payload: { userId: bob.userId, amountCents: "100" },
      });
      expect(foreignFaucet.statusCode).toBe(403);

      const rawLedger = await server.inject({
        method: "POST",
        url: "/v1/ledger/transactions",
        headers: {
          ...bearerHeaders(token),
          "idempotency-key": key(),
        },
        payload: { txType: "faucet_grant", entries: [] },
      });
      expect(rawLedger.statusCode).toBe(403);
      expect(rawLedger.json()).toMatchObject({ error: "permission_denied" });

      const reconciliation = await server.inject({
        method: "GET",
        url: "/v1/reconciliation",
        headers: bearerHeaders(token),
      });
      expect(reconciliation.statusCode).toBe(403);

      const createMarket = await server.inject({
        method: "POST",
        url: "/v1/markets",
        headers: bearerHeaders(token),
        payload: {
          symbol: `DENIED_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        },
      });
      expect(createMarket.statusCode).toBe(403);
      expect(createMarket.json()).toMatchObject({ error: "admin_role_required" });

      const closeMarket = await server.inject({
        method: "POST",
        url: `/v1/markets/${marketId}/close`,
        headers: {
          ...bearerHeaders(token),
          "idempotency-key": key(),
        },
      });
      expect(closeMarket.statusCode).toBe(403);
      expect(closeMarket.json()).toMatchObject({ error: "admin_role_required" });
    } finally {
      await server.close();
    }
  });

  it("stores only token hashes, revokes sessions, and rejects expired sessions", async () => {
    const user = await createUser(appPool);
    const server = makeServer();
    try {
      const issued = await server.inject({
        method: "POST",
        url: "/v1/auth/dev-session",
        payload: { userId: user.userId },
      });
      expect(issued.statusCode).toBe(201);
      const body = issued.json() as { token: string; expiresAt: string };
      expect(body.token.length).toBeGreaterThan(32);
      expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false);

      const stored = await ownerPool.query<{ token_hash: string }>(
        `SELECT token_hash FROM auth_sessions
          WHERE user_id = $1
          ORDER BY issued_at DESC
          LIMIT 1`,
        [user.userId]
      );
      expect(stored.rows[0]?.token_hash).toBe(hashSessionToken(body.token));
      expect(stored.rows[0]?.token_hash).not.toContain(body.token);

      const revoke = await server.inject({
        method: "POST",
        url: "/v1/auth/revoke",
        headers: bearerHeaders(body.token),
      });
      expect(revoke.statusCode).toBe(200);

      const afterRevoke = await server.inject({
        method: "GET",
        url: "/v1/me",
        headers: bearerHeaders(body.token),
      });
      expect(afterRevoke.statusCode).toBe(401);

      const expiredToken = `expired_${randomUUID()}`;
      await ownerPool.query(
        `INSERT INTO auth_sessions (user_id, token_hash, issued_at, expires_at)
         VALUES ($1, $2, clock_timestamp() - interval '2 hours',
                 clock_timestamp() - interval '1 hour')`,
        [user.userId, hashSessionToken(expiredToken)]
      );
      const expired = await server.inject({
        method: "GET",
        url: "/v1/me",
        headers: bearerHeaders(expiredToken),
      });
      expect(expired.statusCode).toBe(401);
      expect(expired.json()).toMatchObject({ error: "authentication_required" });
    } finally {
      await server.close();
    }
  });

  it("scopes wallet views and the faucet to the authenticated account", async () => {
    const verified = await createUser(appPool, { verified: true });
    const unverified = await createUser(appPool, { verified: false });
    const verifiedToken = await authToken(verified.userId);
    const unverifiedToken = await authToken(unverified.userId);
    const server = makeServer();

    try {
      const faucet = await server.inject({
        method: "POST",
        url: "/v1/ledger/faucet-grants",
        headers: {
          ...bearerHeaders(verifiedToken),
          "idempotency-key": key(),
        },
        payload: { amountCents: "500" },
      });
      expect(faucet.statusCode).toBe(201);

      const wallet = await server.inject({
        method: "GET",
        url: "/v1/me/wallet",
        headers: bearerHeaders(verifiedToken),
      });
      expect(wallet.statusCode).toBe(200);
      expect(wallet.json()).toMatchObject({
        can_view_wallet: true,
        can_deposit: true,
        can_withdraw: false,
        availableCents: "500",
      });

      const deniedFaucet = await server.inject({
        method: "POST",
        url: "/v1/ledger/faucet-grants",
        headers: {
          ...bearerHeaders(unverifiedToken),
          "idempotency-key": key(),
        },
        payload: { amountCents: "500" },
      });
      expect(deniedFaucet.statusCode).toBe(403);
      expect(deniedFaucet.json()).toMatchObject({
        error: "permission_denied",
        message: "Verify your identity before trading.",
      });

      const systemToken = await authToken(SYSTEM_USER_ID);
      const reconciliation = await server.inject({
        method: "GET",
        url: "/v1/reconciliation",
        headers: bearerHeaders(systemToken),
      });
      expect(reconciliation.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe("M4 KYC and jurisdiction permissions", () => {
  it("denies trading before KYC and accepts a compliance verification", async () => {
    const user = await createUser(appPool, { verified: false });
    const reviewer = await createUser(appPool);
    await fund(user, 10_000n);
    const userToken = await authToken(user.userId);
    const reviewerToken = await authToken(reviewer.userId);
    const marketId = await market();
    const server = makeServer();

    try {
      const before = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/eligibility`,
        headers: bearerHeaders(userToken),
      });
      expect(before.statusCode).toBe(200);
      expect(before.json()).toMatchObject({
        kyc_status: "unverified",
        eligibility: "kyc_required",
        can_view_market: true,
        can_simulate: true,
        can_trade: false,
        can_deposit: false,
        can_view_wallet: true,
      });

      const deniedOrder = await server.inject({
        method: "POST",
        url: "/v1/orders",
        headers: {
          ...bearerHeaders(userToken),
          "idempotency-key": key(),
        },
        payload: {
          marketId,
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          quantity: "1",
        },
      });
      expect(deniedOrder.statusCode).toBe(403);
      expect(deniedOrder.json()).toMatchObject({
        error: "permission_denied",
        message: "Verify your identity before trading.",
      });

      const unauthorizedKyc = await server.inject({
        method: "PATCH",
        url: `/v1/admin/users/${user.userId}/kyc`,
        headers: bearerHeaders(userToken),
        payload: { kycStatus: "verified" },
      });
      expect(unauthorizedKyc.statusCode).toBe(403);
      expect(unauthorizedKyc.json()).toMatchObject({
        error: "admin_role_required",
      });

      await ownerPool.query(
        `INSERT INTO admin_roles (user_id, role) VALUES ($1, 'compliance')`,
        [reviewer.userId]
      );
      const verified = await server.inject({
        method: "PATCH",
        url: `/v1/admin/users/${user.userId}/kyc`,
        headers: bearerHeaders(reviewerToken),
        payload: { kycStatus: "verified", residencyCountry: "US" },
      });
      expect(verified.statusCode).toBe(200);
      expect(verified.json()).toMatchObject({
        kycStatus: "verified",
        residencyCountry: "US",
      });

      const acceptedOrder = await server.inject({
        method: "POST",
        url: "/v1/orders",
        headers: {
          ...bearerHeaders(userToken),
          "idempotency-key": key(),
        },
        payload: {
          marketId,
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          quantity: "1",
        },
      });
      expect(acceptedOrder.statusCode).toBe(201);

      const changedResidency = await server.inject({
        method: "PATCH",
        url: "/v1/me/profile",
        headers: bearerHeaders(userToken),
        payload: { residencyCountry: "GB" },
      });
      expect(changedResidency.statusCode).toBe(200);
      expect(changedResidency.json()).toMatchObject({
        residencyCountry: "GB",
        kycStatus: "unverified",
      });

      const afterMove = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/eligibility`,
        headers: bearerHeaders(userToken),
      });
      expect(afterMove.json()).toMatchObject({
        can_trade: false,
        eligibility: "kyc_required",
      });
    } finally {
      await server.close();
    }
  });

  it("checks residency, product policy, and trusted actual location", async () => {
    const usUser = await createUser(appPool);
    const financialUser = await createUser(appPool, {
      residencyCountry: "FR",
    });
    const sanctionedUser = await createUser(appPool, {
      residencyCountry: "KP",
    });
    const usToken = await authToken(usUser.userId);
    const financialToken = await authToken(financialUser.userId);
    const sanctionedToken = await authToken(sanctionedUser.userId);
    const eventMarket = await market();
    const financialMarket = await market({ productType: "financial_contract" });
    const server = makeServer();

    try {
      const allowed = await server.inject({
        method: "GET",
        url: `/v1/markets/${eventMarket}/eligibility`,
        headers: bearerHeaders(usToken),
      });
      expect(allowed.json()).toMatchObject({
        can_trade: true,
        product_type: "event_contract",
        residency_country: "US",
      });

      const productDenied = await server.inject({
        method: "GET",
        url: `/v1/markets/${financialMarket}/eligibility`,
        headers: bearerHeaders(financialToken),
      });
      expect(productDenied.json()).toMatchObject({
        can_trade: false,
        product_type: "financial_contract",
        residency_country: "FR",
      });
      expect((productDenied.json() as { restriction_reason: string }).restriction_reason)
        .toContain("FR");

      const sanctioned = await server.inject({
        method: "GET",
        url: `/v1/markets/${eventMarket}/eligibility`,
        headers: bearerHeaders(sanctionedToken),
      });
      expect(sanctioned.json()).toMatchObject({
        can_trade: false,
        residency_country: "KP",
        eligibility: "restricted",
      });

      const locationDenied = await server.inject({
        method: "GET",
        url: `/v1/markets/${eventMarket}/eligibility`,
        headers: {
          ...bearerHeaders(usToken),
          "x-praxis-country": "KP",
        },
      });
      expect(locationDenied.json()).toMatchObject({
        can_trade: false,
        residency_country: "US",
        location_country: "KP",
      });

      const untrustedServer = makeServer({ trustedCountryHeader: null });
      try {
        const ignored = await untrustedServer.inject({
          method: "GET",
          url: `/v1/markets/${eventMarket}/eligibility`,
          headers: {
            ...bearerHeaders(usToken),
            "x-praxis-country": "KP",
          },
        });
        expect(ignored.json()).toMatchObject({
          can_trade: true,
          location_country: null,
        });
      } finally {
        await untrustedServer.close();
      }
    } finally {
      await server.close();
    }
  });

  it("uses active restrictions and lets them expire", async () => {
    const user = await createUser(appPool);
    await fund(user, 10_000n);
    const token = await authToken(user.userId);
    const marketId = await market();
    const server = makeServer();

    try {
      await ownerPool.query(
        `INSERT INTO account_restrictions
           (user_id, restriction_type, reason, starts_at)
         VALUES ($1, 'compliance', 'A compliance review is in progress',
                 clock_timestamp() - interval '2 hours')`,
        [user.userId]
      );

      const restricted = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/eligibility`,
        headers: bearerHeaders(token),
      });
      expect(restricted.json()).toMatchObject({
        can_view_market: true,
        can_trade: false,
        eligibility: "restricted",
        restriction_reason: "A compliance review is in progress",
      });

      const denied = await server.inject({
        method: "POST",
        url: "/v1/orders",
        headers: {
          ...bearerHeaders(token),
          "idempotency-key": key(),
        },
        payload: {
          marketId,
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          quantity: "1",
        },
      });
      expect(denied.statusCode).toBe(403);

      await ownerPool.query(
        `UPDATE account_restrictions
            SET ends_at = clock_timestamp() - interval '1 hour'
          WHERE user_id = $1`,
        [user.userId]
      );

      const afterExpiry = await server.inject({
        method: "POST",
        url: "/v1/orders",
        headers: {
          ...bearerHeaders(token),
          "idempotency-key": key(),
        },
        payload: {
          marketId,
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          quantity: "1",
        },
      });
      expect(afterExpiry.statusCode).toBe(201);
    } finally {
      await server.close();
    }
  });

  it("shows local markets only from the effective country", async () => {
    const user = await createUser(appPool);
    const token = await authToken(user.userId);
    const globalMarket = await market();
    const localMarket = await market({ visibility: "local", countryCode: "MA" });
    const server = makeServer();

    try {
      const home = await server.inject({
        method: "GET",
        url: "/v1/markets",
        headers: bearerHeaders(token),
      });
      expect(home.statusCode).toBe(200);
      const homeBody = home.json() as {
        country: string;
        markets: Array<{ marketId: string }>;
      };
      expect(homeBody.country).toBe("US");
      expect(homeBody.markets.map((entry) => entry.marketId)).toContain(globalMarket);
      expect(homeBody.markets.map((entry) => entry.marketId)).not.toContain(localMarket);

      const hidden = await server.inject({
        method: "GET",
        url: `/v1/markets/${localMarket}/eligibility`,
        headers: bearerHeaders(token),
      });
      expect(hidden.json()).toMatchObject({
        can_view_market: false,
        can_simulate: false,
        can_trade: false,
        eligibility: "unavailable",
      });
      expect((hidden.json() as { restriction_reason: string }).restriction_reason)
        .toContain("MA");

      const hiddenBook = await server.inject({
        method: "GET",
        url: `/v1/markets/${localMarket}/book`,
        headers: bearerHeaders(token),
      });
      expect(hiddenBook.statusCode).toBe(403);

      const travelling = await server.inject({
        method: "GET",
        url: "/v1/markets?scope=local",
        headers: {
          ...bearerHeaders(token),
          "x-praxis-country": "MA",
        },
      });
      expect(travelling.statusCode).toBe(200);
      expect(travelling.json()).toMatchObject({
        country: "MA",
        markets: [{ marketId: localMarket }],
      });

      const eligible = await server.inject({
        method: "GET",
        url: `/v1/markets/${localMarket}/eligibility`,
        headers: {
          ...bearerHeaders(token),
          "x-praxis-country": "MA",
        },
      });
      expect(eligible.json()).toMatchObject({
        can_view_market: true,
        can_trade: true,
        location_country: "MA",
      });
    } finally {
      await server.close();
    }
  });
});

describe("M4 risk and lifecycle gates", () => {
  it("enforces today's taker notional against the daily limit", async () => {
    const alice = await createUser(appPool);
    const bob = await createUser(appPool);
    await fund(alice, 10_000n);
    await fund(bob, 10_000n);
    const token = await authToken(alice.userId);
    const marketId = await market();

    // Bob rests NO at 40; Alice takes YES at 60 and mints 10 pairs.
    await placeOrder(appPool, {
      actorId: bob.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 10n,
    });
    await placeOrder(appPool, {
      actorId: alice.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 10n,
    });

    await ownerPool.query(
      `UPDATE user_profiles SET daily_trade_limit_cents = 600 WHERE user_id = $1`,
      [alice.userId]
    );

    const server = makeServer();
    try {
      const limited = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/eligibility`,
        headers: bearerHeaders(token),
      });
      expect(limited.json()).toMatchObject({
        can_trade: false,
        daily_trade_limit_cents: "600",
        daily_trade_notional_cents: "600",
        daily_trade_remaining_cents: "0",
      });
      expect((limited.json() as { restriction_reason: string }).restriction_reason)
        .toContain("daily trading limit");

      const denied = await server.inject({
        method: "POST",
        url: "/v1/orders",
        headers: {
          ...bearerHeaders(token),
          "idempotency-key": key(),
        },
        payload: {
          marketId,
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          quantity: "1",
        },
      });
      expect(denied.statusCode).toBe(403);

      await ownerPool.query(
        `UPDATE user_profiles SET daily_trade_limit_cents = NULL WHERE user_id = $1`,
        [alice.userId]
      );
      const allowed = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/eligibility`,
        headers: bearerHeaders(token),
      });
      expect(allowed.json()).toMatchObject({ can_trade: true });
    } finally {
      await server.close();
    }
  });

  it("serializes concurrent orders so the daily limit cannot be raced", async () => {
    const alice = await createUser(appPool);
    const bob = await createUser(appPool);
    await fund(alice, 10_000n);
    await fund(bob, 10_000n);
    const firstMarket = await market();
    const secondMarket = await market();

    for (const marketId of [firstMarket, secondMarket]) {
      await placeOrder(appPool, {
        actorId: bob.userId,
        idempotencyKey: key(),
        marketId,
        side: "buy",
        outcome: "NO",
        priceCents: 40,
        quantity: 10n,
      });
    }

    await ownerPool.query(
      `UPDATE user_profiles SET daily_trade_limit_cents = 600 WHERE user_id = $1`,
      [alice.userId]
    );

    const token = await authToken(alice.userId);
    const server = makeServer();
    try {
      const place = (marketId: string) =>
        server.inject({
          method: "POST",
          url: "/v1/orders",
          headers: {
            ...bearerHeaders(token),
            "idempotency-key": key(),
          },
          payload: {
            marketId,
            side: "buy",
            outcome: "YES",
            priceCents: 60,
            quantity: "10",
          },
        });

      const results = await Promise.all([place(firstMarket), place(secondMarket)]);
      expect(results.map((result) => result.statusCode).sort()).toEqual([
        201, 403,
      ]);
      expect(
        results.find((result) => result.statusCode === 403)?.json()
      ).toMatchObject({ error: "permission_denied" });

      const eligibilityAfter = await server.inject({
        method: "GET",
        url: `/v1/markets/${firstMarket}/eligibility`,
        headers: bearerHeaders(token),
      });
      expect(eligibilityAfter.json()).toMatchObject({
        can_trade: false,
        daily_trade_limit_cents: "600",
        daily_trade_notional_cents: "600",
      });
    } finally {
      await server.close();
    }
  });

  it("keeps closed markets viewable but not tradable", async () => {
    const user = await createUser(appPool);
    const token = await authToken(user.userId);
    const marketId = await market();
    await closeMarket(appPool, {
      actorId: MARKET_CREATOR_BOT_ID,
      idempotencyKey: key(),
      marketId,
    });

    const server = makeServer();
    try {
      const status = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/eligibility`,
        headers: bearerHeaders(token),
      });
      expect(status.json()).toMatchObject({
        market_status: "closed",
        can_view_market: true,
        can_simulate: false,
        can_trade: false,
        restriction_reason: "Trading is closed for this market.",
      });

      const denied = await server.inject({
        method: "POST",
        url: "/v1/orders",
        headers: {
          ...bearerHeaders(token),
          "idempotency-key": key(),
        },
        payload: {
          marketId,
          side: "buy",
          outcome: "YES",
          priceCents: 60,
          quantity: "1",
        },
      });
      expect(denied.statusCode).toBe(422);
      expect(denied.json()).toMatchObject({ error: "market_not_open" });
    } finally {
      await server.close();
    }
  });
});
