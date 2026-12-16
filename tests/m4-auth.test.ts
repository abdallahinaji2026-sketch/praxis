import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  grantSignupPlayMoney,
  hashPassword,
  hashSessionToken,
  verifyPassword,
} from "../src/auth.js";
import { loadAuthConfig, type AuthConfig } from "../src/config.js";
import { closeMarket, placeOrder } from "../src/market.js";
import { createDraftMarket, createOpenMarket } from "../src/lifecycle.js";
import { evaluatePermissions } from "../src/permissions.js";
import { buildServer } from "../src/server.js";
import { postLedgerTransaction } from "../src/ledger.js";
import { utcDayRange } from "../src/faucetPolicy.js";
import {
  MARKET_CREATOR_BOT_ID,
} from "./m3-helpers.js";
import {
  SYSTEM_FAUCET_ACCOUNT_ID,
  SYSTEM_USER_ID,
  bearerHeaders,
  createUser,
  issueTestToken,
  resetAndMigrate,
  getTestDatabaseUrls,
  type TestUser,
  cleanupTestDatabase,
} from "./helpers.js";

let ownerPool: Pool;
let appPool: Pool;

const BROWSER_ORIGIN = "http://localhost:3000";
const SESSION_COOKIE = "__Host-praxis_session";
const PRE_AUTH_COOKIE = "__Host-praxis_pre_auth";
const CSRF_COOKIE = "__Host-praxis_csrf";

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

function key(): string {
  return randomUUID();
}

function setCookieValues(response: {
  headers: { "set-cookie"?: string | string[] };
}): string[] {
  const value = response.headers["set-cookie"];
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

function cookiePair(
  response: { headers: { "set-cookie"?: string | string[] } },
  name: string
): string {
  const value = setCookieValues(response).find((cookie) =>
    cookie.startsWith(`${name}=`)
  );
  if (!value) {
    throw new Error(`Missing ${name} Set-Cookie header`);
  }
  return value.split(";", 1)[0]!;
}

function cookiePairValue(pair: string): string {
  return pair.slice(pair.indexOf("=") + 1);
}

function makeServer(options: {
  trustedCountryHeader?: string | null;
  trustedRegionHeader?: string | null;
  developmentIssuer?: boolean;
  auth?: Partial<AuthConfig>;
} = {}) {
  return buildServer({
    pool: appPool,
    auth: {
      developmentIssuer: options.developmentIssuer ?? false,
      trustedCountryHeader:
        options.trustedCountryHeader === undefined
          ? "x-praxis-country"
          : options.trustedCountryHeader,
      trustedRegionHeader:
        options.trustedRegionHeader === undefined
          ? "x-praxis-region"
          : options.trustedRegionHeader,
      sessionTtlSeconds: 3600,
      passwordMinLength: 12,
      loginRateLimitPerMinute: 10_000,
      signupRateLimitPerHour: 10_000,
      ...options.auth,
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
    closeTime?: string;
  } = {}
): Promise<string> {
  const created = await createOpenMarket(appPool, {
    symbol: `m4_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
    actorId: MARKET_CREATOR_BOT_ID,
    visibility: options.visibility,
    countryCode: options.countryCode,
    spec: {
      productType: options.productType ?? "event_contract",
      ...(options.closeTime === undefined ? {} : { closeTime: options.closeTime }),
    },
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
        profile: {
          kycStatus: "verified",
          residencyCountry: "US",
          residencyRegion: "NV",
        },
        permissions: {
          can_view_wallet: true,
          can_deposit: true,
          can_withdraw: false,
          real_money_enabled: false,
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

  it("refuses a normal user at every admin and KYC endpoint", async () => {
    const user = await createUser(appPool);
    const marketId = await market();
    const draftMarket = await createDraftMarket(appPool, {
      symbol: `m4_draft_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      actorId: MARKET_CREATOR_BOT_ID,
    });
    const token = await authToken(user.userId);
    const server = makeServer();
    try {
      const selfRoles = await server.inject({
        method: "GET",
        url: "/v1/me/admin-roles",
        headers: bearerHeaders(token),
      });
      expect(selfRoles.statusCode).toBe(200);
      expect(selfRoles.json()).toMatchObject({ roles: [] });

      const requests: Array<{
        method: "GET" | "PATCH" | "POST";
        url: string;
        payload?: Record<string, unknown>;
      }> = [
        {
          method: "PATCH",
          url: `/v1/admin/users/${user.userId}/kyc`,
          payload: { kycStatus: "pending" },
        },
        { method: "GET", url: "/v1/admin/markets" },
        { method: "GET", url: `/v1/admin/markets/${marketId}/audit` },
        { method: "GET", url: "/v1/admin/resolution-queue" },
        { method: "GET", url: "/v1/admin/disputes" },
        { method: "GET", url: `/v1/admin/users/${user.userId}/restrictions` },
        { method: "GET", url: "/v1/admin/sanctions" },
        {
          method: "POST",
          url: "/v1/markets",
          payload: { symbol: `DENIED_${randomUUID().replace(/-/g, "").slice(0, 12)}` },
        },
        {
          method: "POST",
          url: "/v1/markets/drafts",
          payload: { symbol: `DENIED_${randomUUID().replace(/-/g, "").slice(0, 12)}` },
        },
        {
          method: "PATCH",
          url: `/v1/markets/${draftMarket.marketId}/spec`,
          payload: { tags: [] },
        },
        { method: "POST", url: `/v1/markets/${marketId}/open`, payload: {} },
        { method: "POST", url: `/v1/markets/${marketId}/close`, payload: {} },
        {
          method: "POST",
          url: `/v1/markets/${marketId}/proposals`,
          payload: {
            outcome: "YES",
            evidenceUrl: "https://example.com/evidence",
            notes: "Authorization test",
          },
        },
        {
          method: "POST",
          url: `/v1/markets/${marketId}/disputes/decision`,
          payload: { decision: "rejected", reasoning: "Authorization test" },
        },
        { method: "POST", url: `/v1/markets/${marketId}/finalize`, payload: {} },
        {
          method: "POST",
          url: `/v1/markets/${marketId}/void`,
          payload: { reason: "Authorization test" },
        },
      ];

      for (const route of requests) {
        const response = await server.inject({
          method: route.method,
          url: route.url,
          headers: {
            ...bearerHeaders(token),
            ...(route.method === "GET" ? {} : { "idempotency-key": key() }),
          },
          payload: route.payload,
        });
        expect({
          method: route.method,
          url: route.url,
          status: response.statusCode,
          error: response.json().error,
        }).toEqual({
          method: route.method,
          url: route.url,
          status: 403,
          error: "admin_role_required",
        });
      }
    } finally {
      await server.close();
    }
  });

  it("stores only token hashes, revokes sessions, and rejects expired sessions", async () => {
    const user = await createUser(appPool);
    const server = makeServer({ developmentIssuer: true });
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
        payload: { amountCents: "10000" },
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
        availableCents: "10000",
      });

      const unverifiedFaucet = await server.inject({
        method: "POST",
        url: "/v1/ledger/faucet-grants",
        headers: {
          ...bearerHeaders(unverifiedToken),
          "idempotency-key": key(),
        },
        payload: { amountCents: "10000" },
      });
      expect(unverifiedFaucet.statusCode).toBe(201);

      const unverifiedWallet = await server.inject({
        method: "GET",
        url: "/v1/me/wallet",
        headers: bearerHeaders(unverifiedToken),
      });
      expect(unverifiedWallet.statusCode).toBe(200);
      expect(unverifiedWallet.json()).toMatchObject({
        can_view_wallet: true,
        can_deposit: true,
        can_withdraw: false,
        availableCents: "10000",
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

  it("rejects self-service faucet amounts that differ from the fixed grant", async () => {
    const user = await createUser(appPool);
    const token = await authToken(user.userId);
    const server = makeServer();

    try {
      const mismatched = await server.inject({
        method: "POST",
        url: "/v1/ledger/faucet-grants",
        headers: {
          ...bearerHeaders(token),
          "idempotency-key": key(),
        },
        payload: { amountCents: "999" },
      });
      expect(mismatched.statusCode).toBe(400);

      const oversized = await server.inject({
        method: "POST",
        url: "/v1/ledger/faucet-grants",
        headers: {
          ...bearerHeaders(token),
          "idempotency-key": key(),
        },
        payload: { amountCents: "1000000000000" },
      });
      expect(oversized.statusCode).toBe(400);

      const wallet = await server.inject({
        method: "GET",
        url: "/v1/me/wallet",
        headers: bearerHeaders(token),
      });
      expect(wallet.json()).toMatchObject({ availableCents: "0" });
    } finally {
      await server.close();
    }
  });

  it("limits fixed grants per UTC day and serializes concurrent requests", async () => {
    const user = await createUser(appPool);
    const token = await authToken(user.userId);
    const server = makeServer({ auth: { faucetDailyLimitCents: 20_000 } });
    const headers = bearerHeaders(token);
    const firstKey = key();
    const secondKey = key();
    const requestGrant = (idempotencyKey: string) =>
      server.inject({
        method: "POST",
        url: "/v1/ledger/faucet-grants",
        headers: { ...headers, "idempotency-key": idempotencyKey },
        payload: { amountCents: "10000" },
      });

    try {
      const concurrent = await Promise.all([
        requestGrant(firstKey),
        requestGrant(secondKey),
      ]);
      expect(concurrent.map((response) => response.statusCode).sort()).toEqual([
        201,
        429,
      ]);

      const successfulKey =
        concurrent[0]!.statusCode === 201 ? firstKey : secondKey;
      const replay = await requestGrant(successfulKey);
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({ replayed: true });

      const anotherGrant = await requestGrant(key());
      expect(anotherGrant.statusCode).toBe(429);

      const wallet = await server.inject({
        method: "GET",
        url: "/v1/me/wallet",
        headers,
      });
      expect(wallet.json()).toMatchObject({ availableCents: "10000" });
    } finally {
      await server.close();
    }
  });

  it("uses UTC midnight as the faucet daily-limit boundary", () => {
    expect(utcDayRange(new Date("2025-01-01T23:59:59.999Z"))).toEqual({
      start: new Date("2025-01-01T00:00:00.000Z"),
      end: new Date("2025-01-02T00:00:00.000Z"),
    });
    expect(utcDayRange(new Date("2025-01-02T00:00:00.000Z"))).toEqual({
      start: new Date("2025-01-02T00:00:00.000Z"),
      end: new Date("2025-01-03T00:00:00.000Z"),
    });
    expect(utcDayRange(new Date("2025-01-02T01:00:00.000+01:00"))).toEqual({
      start: new Date("2025-01-02T00:00:00.000Z"),
      end: new Date("2025-01-03T00:00:00.000Z"),
    });
  });

  it("checks available plus reserved balance strictly below 50 PLAY before top-up", async () => {
    const [below, at, above, reserved] = await Promise.all([
      createUser(appPool),
      createUser(appPool),
      createUser(appPool),
      createUser(appPool),
    ]);
    await fund(below, 4_999n);
    await fund(at, 5_000n);
    await fund(above, 5_001n);
    await fund(reserved, 6_000n);

    const marketId = await market();
    await placeOrder(appPool, {
      actorId: reserved.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 49,
      quantity: 20n,
    });

    const server = makeServer();
    try {
      const users = [below, at, above, reserved];
      const tokens = await Promise.all(users.map((user) => authToken(user.userId)));
      const responses = await Promise.all(
        users.map((user, index) =>
          server.inject({
            method: "POST",
            url: "/v1/ledger/faucet-grants",
            headers: {
              ...bearerHeaders(tokens[index]!),
              "idempotency-key": key(),
            },
            payload: { amountCents: "10000" },
          })
        )
      );
      expect(responses.map((response) => response.statusCode)).toEqual([
        201, 400, 400, 400,
      ]);
      expect(responses[1]!.json().message).toContain(
        "available plus reserved balance below 5000 cents"
      );
      expect(responses[2]!.json().message).toContain(
        "available plus reserved balance below 5000 cents"
      );
      const reservedWallet = await server.inject({
        method: "GET",
        url: "/v1/me/wallet",
        headers: bearerHeaders(tokens[3]!),
      });
      expect(reservedWallet.json()).toMatchObject({
        availableCents: "4980",
        reservedCents: "1020",
      });
      expect(responses[3]!.json().message).toContain(
        "available plus reserved balance below 5000 cents"
      );
      const belowWallet = await server.inject({
        method: "GET",
        url: "/v1/me/wallet",
        headers: bearerHeaders(tokens[0]!),
      });
      expect(belowWallet.json()).toMatchObject({ availableCents: "14999" });
    } finally {
      await server.close();
    }
  });

  it("does not count the signup grant toward the self-service daily cap", async () => {
    const user = await createUser(appPool);
    const account = await ownerPool.query<{ id: string }>(
      `SELECT id FROM accounts
        WHERE user_id = $1 AND account_type = 'user_cash_available'`,
      [user.userId]
    );
    const client = await appPool.connect();
    try {
      await client.query("BEGIN");
      await grantSignupPlayMoney(client, {
        userId: user.userId,
        availableAccountId: account.rows[0]!.id,
        amountCents: 1_000,
      });
      await client.query("COMMIT");
    } finally {
      client.release();
    }

    const token = await authToken(user.userId);
    const server = makeServer();
    try {
      const grant = await server.inject({
        method: "POST",
        url: "/v1/ledger/faucet-grants",
        headers: {
          ...bearerHeaders(token),
          "idempotency-key": key(),
        },
        payload: { amountCents: "10000" },
      });
      expect(grant.statusCode).toBe(201);

      const wallet = await server.inject({
        method: "GET",
        url: "/v1/me/wallet",
        headers: bearerHeaders(token),
      });
      expect(wallet.json()).toMatchObject({ availableCents: "11000" });
    } finally {
      await server.close();
    }
  });

  it("allows only ledgered system-role grants to bypass the self-service cap", async () => {
    const target = await createUser(appPool);
    const systemToken = await authToken(SYSTEM_USER_ID);
    const server = makeServer();
    try {
      const grants = await Promise.all(
        [key(), key()].map((idempotencyKey) =>
          server.inject({
            method: "POST",
            url: "/v1/ledger/faucet-grants",
            headers: {
              ...bearerHeaders(systemToken),
              "idempotency-key": idempotencyKey,
            },
            payload: { userId: target.userId, amountCents: "1000" },
          })
        )
      );
      expect(grants.map((grant) => grant.statusCode)).toEqual([201, 201]);
      expect(grants[0]!.json()).toMatchObject({
        actorId: SYSTEM_USER_ID,
        txType: "faucet_grant",
      });
      expect(grants[1]!.json()).toMatchObject({
        actorId: SYSTEM_USER_ID,
        txType: "faucet_grant",
      });
      const balance = await ownerPool.query<{ balance_cents: string }>(
        `SELECT balance_cents::text
           FROM accounts
          WHERE user_id = $1 AND account_type = 'user_cash_available'`,
        [target.userId]
      );
      expect(balance.rows[0]?.balance_cents).toBe("2000");
    } finally {
      await server.close();
    }
  });

  it("rate limits faucet requests separately by user and by IP", async () => {
    const users = await Promise.all(
      Array.from({ length: 6 }, () => createUser(appPool))
    );
    const userServer = makeServer({
      auth: { faucetRateLimitPerMinute: 5 },
    });

    const userToken = await authToken(users[0]!.userId);
    try {
      const userAttempts = await Promise.all(
        Array.from({ length: 6 }, (_, index) =>
          userServer.inject({
            method: "POST",
            url: "/v1/ledger/faucet-grants",
            remoteAddress: `192.0.2.${index + 1}`,
            headers: {
              ...bearerHeaders(userToken),
              "idempotency-key": key(),
            },
            payload: { amountCents: "999" },
          })
        )
      );
      expect(userAttempts.map((response) => response.statusCode).sort()).toEqual([
        400,
        400,
        400,
        400,
        400,
        429,
      ]);
    } finally {
      await userServer.close();
    }

    const ipServer = makeServer({
      auth: { faucetRateLimitPerMinute: 5 },
    });
    try {
      const ipAttempts = await Promise.all(
        users.map(async (user) =>
          ipServer.inject({
            method: "POST",
            url: "/v1/ledger/faucet-grants",
            remoteAddress: "192.0.2.100",
            headers: {
              ...bearerHeaders(await authToken(user.userId)),
              "idempotency-key": key(),
            },
            payload: { amountCents: "999" },
          })
        )
      );
      expect(ipAttempts.map((response) => response.statusCode).sort()).toEqual([
        400,
        400,
        400,
        400,
        400,
        429,
      ]);
    } finally {
      await ipServer.close();
    }
  });

  it("keeps the dev-session issuer opt-in and refuses privileged actors", async () => {
    const normal = await createUser(appPool);
    const admin = await createUser(appPool);
    await ownerPool.query(
      `INSERT INTO admin_roles (user_id, role) VALUES ($1, 'compliance')`,
      [admin.userId]
    );

    const savedIssuer = process.env.AUTH_DEV_SESSION_ISSUER;
    const savedNodeEnv = process.env.NODE_ENV;
    try {
      delete process.env.AUTH_DEV_SESSION_ISSUER;
      process.env.NODE_ENV = "test";
      expect(loadAuthConfig().developmentIssuer).toBe(false);
      process.env.AUTH_DEV_SESSION_ISSUER = "true";
      expect(loadAuthConfig().developmentIssuer).toBe(true);
      process.env.NODE_ENV = "production";
      expect(loadAuthConfig().developmentIssuer).toBe(false);
    } finally {
      if (savedIssuer === undefined) {
        delete process.env.AUTH_DEV_SESSION_ISSUER;
      } else {
        process.env.AUTH_DEV_SESSION_ISSUER = savedIssuer;
      }
      if (savedNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = savedNodeEnv;
      }
    }

    const disabled = makeServer();
    try {
      const refused = await disabled.inject({
        method: "POST",
        url: "/v1/auth/dev-session",
        payload: { userId: normal.userId },
      });
      expect(refused.statusCode).toBe(403);
      expect(refused.json()).toMatchObject({ error: "auth_issuer_disabled" });
    } finally {
      await disabled.close();
    }

    const enabled = makeServer({ developmentIssuer: true });
    try {
      const allowed = await enabled.inject({
        method: "POST",
        url: "/v1/auth/dev-session",
        payload: { userId: normal.userId },
      });
      expect(allowed.statusCode).toBe(201);

      const system = await enabled.inject({
        method: "POST",
        url: "/v1/auth/dev-session",
        payload: { userId: SYSTEM_USER_ID },
      });
      expect(system.statusCode).toBe(403);
      expect(system.json()).toMatchObject({ error: "dev_session_forbidden" });

      const adminRefused = await enabled.inject({
        method: "POST",
        url: "/v1/auth/dev-session",
        payload: { userId: admin.userId },
      });
      expect(adminRefused.statusCode).toBe(403);
      expect(adminRefused.json()).toMatchObject({
        error: "dev_session_forbidden",
      });
    } finally {
      await enabled.close();
    }
  });
});

describe("M4 first-party auth", () => {
  it("signs up with Argon2id, normalizes identity, and never exposes hashes", async () => {
    const server = makeServer();
    const password = "correct horse battery staple";
    try {
      const signup = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        payload: {
          handle: "Alice_01",
          password,
          residencyCountry: "US",
          residencyRegion: "US-NV",
        },
      });
      expect(signup.statusCode).toBe(201);
      const body = signup.json() as {
        token: string;
        userId: string;
        handle: string;
        playGrant: {
          amountCents: string;
          currency: string;
          transactionId: string | null;
          replayed: boolean;
        };
        profile: {
          residencyCountry: string;
          residencyRegion: string | null;
          kycStatus: string;
        };
      };
      expect(body.handle).toBe("alice_01");
      expect(body.profile).toMatchObject({
        residencyCountry: "US",
        residencyRegion: "NV",
        kycStatus: "unverified",
      });
      expect(body.token.length).toBeGreaterThan(32);
      expect(JSON.stringify(body)).not.toContain("$argon2");
      expect(body.playGrant).toMatchObject({
        amountCents: "100000",
        currency: "PLAY",
        replayed: false,
      });
      expect(body.playGrant.transactionId).not.toBeNull();

      const startingWallet = await server.inject({
        method: "GET",
        url: "/v1/me/wallet",
        headers: bearerHeaders(body.token),
      });
      expect(startingWallet.json()).toMatchObject({
        availableCents: "100000",
        currency: "PLAY",
      });

      const credentials = await ownerPool.query<{ password_hash: string }>(
        `SELECT password_hash FROM user_credentials WHERE user_id = $1`,
        [body.userId]
      );
      const passwordHash = credentials.rows[0]?.password_hash;
      expect(passwordHash?.startsWith("$argon2id$")).toBe(true);
      expect(passwordHash).not.toContain(password);
      expect(await verifyPassword(passwordHash!, password)).toBe(true);
      expect(await verifyPassword(passwordHash!, "wrong password")).toBe(false);

      const direct = await hashPassword(password);
      expect(direct.startsWith("$argon2id$")).toBe(true);
      expect(direct).not.toBe(passwordHash);

      const session = await ownerPool.query<{ token_hash: string }>(
        `SELECT token_hash FROM auth_sessions WHERE user_id = $1`,
        [body.userId]
      );
      expect(session.rows[0]?.token_hash).toBe(hashSessionToken(body.token));
      expect(session.rows[0]?.token_hash).not.toContain(body.token);

      const me = await server.inject({
        method: "GET",
        url: "/v1/me",
        headers: bearerHeaders(body.token),
      });
      expect(me.statusCode).toBe(200);

      const duplicate = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        payload: { handle: "alice_01", password },
      });
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json()).toMatchObject({ error: "handle_taken" });

      const weak = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        payload: { handle: "short_password", password: "too-short" },
      });
      expect(weak.statusCode).toBe(400);
      expect(weak.json()).toMatchObject({ error: "weak_password" });

      const badRegion = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        payload: {
          handle: "bad_region",
          password,
          residencyCountry: "US",
          residencyRegion: "XX",
        },
      });
      expect(badRegion.statusCode).toBe(400);
      expect(badRegion.json()).toMatchObject({ error: "validation_error" });

      const wrong = await server.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: { handle: "alice_01", password: "not the password" },
      });
      expect(wrong.statusCode).toBe(401);
      expect(wrong.json()).toMatchObject({ error: "invalid_credentials" });

      const unknown = await server.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: { handle: "nobody_here", password: "not the password" },
      });
      expect(unknown.statusCode).toBe(401);
      expect(unknown.json()).toEqual(wrong.json());

      const login = await server.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: { handle: "Alice_01", password },
      });
      expect(login.statusCode).toBe(200);
      const loginBody = login.json() as { token: string };
      expect(loginBody.token).not.toBe(body.token);
      expect(JSON.stringify(loginBody)).not.toContain("$argon2");

      const loginMe = await server.inject({
        method: "GET",
        url: "/v1/me",
        headers: bearerHeaders(loginBody.token),
      });
      expect(loginMe.statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("replays the signup play grant without double-crediting", async () => {
    const server = makeServer();
    const password = "correct horse battery staple";
    try {
      const signup = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        payload: { handle: "grant_replay_user", password },
      });
      expect(signup.statusCode).toBe(201);
      const body = signup.json() as {
        userId: string;
        playGrant: { amountCents: string; transactionId: string };
      };

      const account = await ownerPool.query<{ id: string }>(
        `SELECT id FROM accounts
          WHERE user_id = $1 AND account_type = 'user_cash_available'`,
        [body.userId]
      );
      expect(account.rows[0]?.id).toBeTruthy();
      const balanceBefore = await ownerPool.query<{ balance_cents: string }>(
        `SELECT balance_cents::text FROM accounts WHERE id = $1`,
        [account.rows[0]!.id]
      );

      const client = await appPool.connect();
      try {
        await client.query("BEGIN");
        const replay = await grantSignupPlayMoney(client, {
          userId: body.userId,
          availableAccountId: account.rows[0]!.id,
          amountCents: 100_000,
        });
        await client.query("COMMIT");
        expect(replay).toMatchObject({
          amountCents: "100000",
          transactionId: body.playGrant.transactionId,
          replayed: true,
        });
      } finally {
        client.release();
      }

      const balanceAfter = await ownerPool.query<{ balance_cents: string }>(
        `SELECT balance_cents::text FROM accounts WHERE id = $1`,
        [account.rows[0]!.id]
      );
      expect(balanceAfter.rows[0]?.balance_cents).toBe(
        balanceBefore.rows[0]?.balance_cents
      );

      const entries = await ownerPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM ledger_entries WHERE account_id = $1`,
        [account.rows[0]!.id]
      );
      expect(entries.rows[0]?.count).toBe("1");

      const conflictClient = await appPool.connect();
      try {
        await conflictClient.query("BEGIN");
        await expect(
          grantSignupPlayMoney(conflictClient, {
            userId: body.userId,
            availableAccountId: account.rows[0]!.id,
            amountCents: 2_000,
          })
        ).rejects.toMatchObject({ code: "idempotency_conflict" });
        await conflictClient.query("ROLLBACK");
      } finally {
        conflictClient.release();
      }
    } finally {
      await server.close();
    }
  });

  it("locks one account and IP pair without locking the account everywhere", async () => {
    const server = makeServer({
      auth: { loginMaxFailures: 3, lockoutSeconds: 3600 },
    });
    const password = "a sufficiently long password";
    try {
      const signup = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        payload: {
          handle: "lockout_user",
          password,
          residencyCountry: "US",
          residencyRegion: "NV",
        },
      });
      expect(signup.statusCode).toBe(201);
      const userId = (signup.json() as { userId: string }).userId;
      const attackerIp = "203.0.113.10";
      const ownerIp = "203.0.113.11";

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const failed = await server.inject({
          method: "POST",
          url: "/v1/auth/login",
          remoteAddress: attackerIp,
          payload: { handle: "lockout_user", password: "wrong password" },
        });
        expect(failed.statusCode).toBe(401);
        expect(failed.json()).toMatchObject({ error: "invalid_credentials" });
      }

      const lockedOut = await server.inject({
        method: "POST",
        url: "/v1/auth/login",
        remoteAddress: attackerIp,
        payload: { handle: "lockout_user", password },
      });
      expect(lockedOut.statusCode).toBe(401);
      expect(lockedOut.json()).toMatchObject({ error: "invalid_credentials" });

      const lockedBucket = await ownerPool.query<{
        failed_attempts: number;
        locked_until: Date | null;
      }>(
        `SELECT failed_attempts, locked_until
           FROM login_failure_buckets
          WHERE user_id = $1 AND ip = $2::inet`,
        [userId, attackerIp]
      );
      expect(lockedBucket.rows[0]?.failed_attempts).toBe(3);
      expect(lockedBucket.rows[0]?.locked_until).not.toBeNull();

      // The same account from another address is not locked: an attacker
      // cannot deny the owner's login by burning the counter from elsewhere.
      const fromOwnerIp = await server.inject({
        method: "POST",
        url: "/v1/auth/login",
        remoteAddress: ownerIp,
        payload: { handle: "lockout_user", password },
      });
      expect(fromOwnerIp.statusCode).toBe(200);

      const ownerBucket = await ownerPool.query<{
        failed_attempts: number;
        locked_until: Date | null;
      }>(
        `SELECT failed_attempts, locked_until
           FROM login_failure_buckets
          WHERE user_id = $1 AND ip = $2::inet`,
        [userId, ownerIp]
      );
      expect(ownerBucket.rows[0]?.failed_attempts).toBe(0);
      expect(ownerBucket.rows[0]?.locked_until).toBeNull();

      // Simulate the attacker's lock elapsing without slowing the suite down.
      await ownerPool.query(
        `UPDATE login_failure_buckets
            SET locked_until = clock_timestamp() - interval '1 second'
          WHERE user_id = $1 AND ip = $2::inet`,
        [userId, attackerIp]
      );

      const afterLock = await server.inject({
        method: "POST",
        url: "/v1/auth/login",
        remoteAddress: attackerIp,
        payload: { handle: "lockout_user", password },
      });
      expect(afterLock.statusCode).toBe(200);

      const reset = await ownerPool.query<{
        failed_attempts: number;
        locked_until: Date | null;
      }>(
        `SELECT failed_attempts, locked_until
           FROM login_failure_buckets
          WHERE user_id = $1 AND ip = $2::inet`,
        [userId, attackerIp]
      );
      expect(reset.rows[0]?.failed_attempts).toBe(0);
      expect(reset.rows[0]?.locked_until).toBeNull();
    } finally {
      await server.close();
    }
  });

  it("rate limits signup and login per process window", async () => {
    const server = makeServer({
      auth: {
        signupRateLimitPerHour: 1,
        loginRateLimitPerMinute: 2,
      },
    });
    const password = "a sufficiently long password";
    try {
      const first = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        payload: { handle: "rate_one", password },
      });
      expect(first.statusCode).toBe(201);

      const second = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        payload: { handle: "rate_two", password },
      });
      expect(second.statusCode).toBe(429);
      expect(second.json()).toMatchObject({ error: "rate_limited" });

      const loginOne = await server.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: { handle: "rate_one", password: "wrong password" },
      });
      expect(loginOne.statusCode).toBe(401);

      const loginTwo = await server.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: { handle: "rate_one", password: "wrong password" },
      });
      expect(loginTwo.statusCode).toBe(401);

      const loginThree = await server.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: { handle: "rate_one", password },
      });
      expect(loginThree.statusCode).toBe(429);
      expect(loginThree.json()).toMatchObject({ error: "rate_limited" });
    } finally {
      await server.close();
    }
  });

  it("rotates a session so the old bearer token is immediately dead", async () => {
    const server = makeServer();
    const password = "a sufficiently long password";
    try {
      const signup = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        payload: { handle: "rotate_user", password },
      });
      const signupBody = signup.json() as {
        token: string;
        sessionId: string;
        userId: string;
      };

      const rotated = await server.inject({
        method: "POST",
        url: "/v1/auth/rotate",
        headers: bearerHeaders(signupBody.token),
      });
      expect(rotated.statusCode).toBe(200);
      const rotatedBody = rotated.json() as {
        token: string;
        sessionId: string;
        rotatedFrom: string;
      };
      expect(rotatedBody.token).not.toBe(signupBody.token);
      expect(rotatedBody.rotatedFrom).toBe(signupBody.sessionId);

      const oldToken = await server.inject({
        method: "GET",
        url: "/v1/me",
        headers: bearerHeaders(signupBody.token),
      });
      expect(oldToken.statusCode).toBe(401);

      const newToken = await server.inject({
        method: "GET",
        url: "/v1/me",
        headers: bearerHeaders(rotatedBody.token),
      });
      expect(newToken.statusCode).toBe(200);

      const chain = await ownerPool.query<{
        id: string;
        revoked_at: Date | null;
        rotated_from: string | null;
      }>(
        `SELECT id, revoked_at, rotated_from
           FROM auth_sessions
          WHERE user_id = $1
          ORDER BY issued_at`,
        [signupBody.userId]
      );
      const oldRow = chain.rows.find((row) => row.id === signupBody.sessionId);
      const newRow = chain.rows.find((row) => row.id === rotatedBody.sessionId);
      expect(oldRow?.revoked_at).not.toBeNull();
      expect(newRow?.rotated_from).toBe(signupBody.sessionId);

      const replayOld = await server.inject({
        method: "POST",
        url: "/v1/auth/rotate",
        headers: bearerHeaders(signupBody.token),
      });
      expect(replayOld.statusCode).toBe(401);
    } finally {
      await server.close();
    }
  });

  it("permanently denies real-money deposit and withdrawal", async () => {
    const user = await createUser(appPool);
    const token = await authToken(user.userId);
    const server = makeServer();
    try {
      const wallet = await server.inject({
        method: "GET",
        url: "/v1/me/wallet",
        headers: bearerHeaders(token),
      });
      expect(wallet.statusCode).toBe(200);
      expect(wallet.json()).toMatchObject({
        real_money_enabled: false,
        real_money_error: "real_money_not_enabled",
        can_withdraw: false,
      });

      for (const path of ["/v1/wallet/deposits", "/v1/wallet/withdrawals"]) {
        const denied = await server.inject({
          method: "POST",
          url: path,
          headers: {
            ...bearerHeaders(token),
            "idempotency-key": key(),
          },
          payload: { amountCents: "1000", currency: "USD" },
        });
        expect(denied.statusCode).toBe(403);
        expect(denied.json()).toMatchObject({
          error: "real_money_not_enabled",
        });
      }

      const unauthenticated = await server.inject({
        method: "POST",
        url: "/v1/wallet/deposits",
        payload: { amountCents: "1000" },
      });
      expect(unauthenticated.statusCode).toBe(401);
    } finally {
      await server.close();
    }
  });
});

describe("M4 KYC and jurisdiction permissions", () => {
  it("submits only the authenticated user's residency and fixes the status to pending", async () => {
    const user = await createUser(appPool, { verified: false });
    const token = await authToken(user.userId);
    const server = makeServer();
    try {
      const submitted = await server.inject({
        method: "PATCH",
        url: "/v1/me/kyc",
        headers: bearerHeaders(token),
        payload: {
          residencyCountry: "ca",
          residencyRegion: "ON",
          kycStatus: "verified",
          userId: randomUUID(),
        },
      });
      expect(submitted.statusCode).toBe(200);
      expect(submitted.json()).toMatchObject({
        userId: user.userId,
        residencyCountry: "CA",
        residencyRegion: "ON",
        kycStatus: "pending",
        kycVerifiedAt: null,
      });

      const duplicate = await server.inject({
        method: "PATCH",
        url: "/v1/me/kyc",
        headers: bearerHeaders(token),
        payload: {
          residencyCountry: "US",
          residencyRegion: "NV",
          kycStatus: "verified",
        },
      });
      expect(duplicate.statusCode).toBe(409);
      expect(duplicate.json()).toMatchObject({
        error: "kyc_submission_not_allowed",
      });
    } finally {
      await server.close();
    }
  });

  it("trades without KYC in PLAY while REAL keeps the KYC gate", async () => {
    const user = await createUser(appPool, { verified: false });
    const reviewer = await createUser(appPool);
    await fund(user, 10_000n);
    const userToken = await authToken(user.userId);
    const reviewerToken = await authToken(reviewer.userId);
    const marketId = await market();
    const server = makeServer();

    try {
      const play = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/eligibility`,
        headers: bearerHeaders(userToken),
      });
      expect(play.json()).toMatchObject({
        permission_mode: "play",
        kyc_status: "unverified",
        eligibility: "eligible",
        can_view_market: true,
        can_simulate: true,
        can_trade: true,
        can_deposit: true,
        can_view_wallet: true,
      });

      const playOrder = await server.inject({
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
      expect(playOrder.statusCode).toBe(201);

      const realBeforeKyc = await evaluatePermissions(appPool, {
        userId: user.userId,
        marketId,
        mode: "real",
      });
      expect(realBeforeKyc).toMatchObject({
        permission_mode: "real",
        kyc_status: "unverified",
        eligibility: "kyc_required",
        can_trade: false,
        can_deposit: false,
        can_receive_payout: false,
      });
      expect(realBeforeKyc.restriction_reason).toBe(
        "Verify your identity before trading."
      );

      const selfKyc = await server.inject({
        method: "PATCH",
        url: `/v1/admin/users/${user.userId}/kyc`,
        headers: bearerHeaders(userToken),
        payload: { kycStatus: "verified" },
      });
      expect(selfKyc.statusCode).toBe(403);
      expect(selfKyc.json()).toMatchObject({ error: "admin_role_required" });

      await ownerPool.query(
        `INSERT INTO admin_roles (user_id, role) VALUES ($1, 'compliance')`,
        [reviewer.userId]
      );
      const verified = await server.inject({
        method: "PATCH",
        url: `/v1/admin/users/${user.userId}/kyc`,
        headers: bearerHeaders(reviewerToken),
        payload: {
          kycStatus: "verified",
          residencyCountry: "US",
          residencyRegion: "NV",
        },
      });
      expect(verified.statusCode).toBe(200);
      expect(verified.json()).toMatchObject({ kycStatus: "verified" });

      const realAfterKyc = await evaluatePermissions(appPool, {
        userId: user.userId,
        marketId,
        mode: "real",
      });
      expect(realAfterKyc).toMatchObject({
        kyc_status: "verified",
        eligibility: "eligible",
        can_trade: true,
        can_deposit: true,
      });

      const moved = await server.inject({
        method: "PATCH",
        url: "/v1/me/profile",
        headers: bearerHeaders(userToken),
        payload: { residencyCountry: "GB" },
      });
      expect(moved.statusCode).toBe(200);
      expect(moved.json()).toMatchObject({
        residencyCountry: "GB",
        kycStatus: "unverified",
      });

      const playAfterMove = await evaluatePermissions(appPool, {
        userId: user.userId,
        marketId,
        mode: "play",
      });
      expect(playAfterMove).toMatchObject({
        eligibility: "eligible",
        can_trade: true,
      });

      const realAfterMove = await evaluatePermissions(appPool, {
        userId: user.userId,
        marketId,
        mode: "real",
      });
      expect(realAfterMove).toMatchObject({
        eligibility: "kyc_required",
        can_trade: false,
      });
    } finally {
      await server.close();
    }
  });

  it("ignores state and product policy in PLAY while REAL enforces both", async () => {
    const california = await createUser(appPool, { residencyRegion: "CA" });
    const nevada = await createUser(appPool, { residencyRegion: "NV" });
    const noState = await createUser(appPool, {
      residencyCountry: "US",
      residencyRegion: null,
    });
    const french = await createUser(appPool, { residencyCountry: "FR" });
    const british = await createUser(appPool, { residencyCountry: "GB" });
    const eventMarket = await market();
    const financialMarket = await market({ productType: "financial_contract" });
    const server = makeServer();

    try {
      const californiaToken = await authToken(california.userId);
      const frenchToken = await authToken(french.userId);
      const noStateToken = await authToken(noState.userId);
      for (const token of [californiaToken, frenchToken, noStateToken]) {
        const play = await server.inject({
          method: "GET",
          url: `/v1/markets/${financialMarket}/eligibility`,
          headers: bearerHeaders(token),
        });
        expect(play.json()).toMatchObject({
          permission_mode: "play",
          can_trade: true,
          eligibility: "eligible",
        });
      }

      const realCalifornia = await evaluatePermissions(appPool, {
        userId: california.userId,
        marketId: financialMarket,
        mode: "real",
      });
      expect(realCalifornia).toMatchObject({
        residency_region: "CA",
        product_type: "financial_contract",
        can_trade: false,
        eligibility: "restricted",
      });
      expect(realCalifornia.restriction_reason).toContain("US-CA");

      const realNevada = await evaluatePermissions(appPool, {
        userId: nevada.userId,
        marketId: financialMarket,
        mode: "real",
      });
      expect(realNevada).toMatchObject({ can_trade: true });

      const realNoState = await evaluatePermissions(appPool, {
        userId: noState.userId,
        marketId: eventMarket,
        mode: "real",
      });
      expect(realNoState).toMatchObject({
        residency_region: null,
        can_trade: false,
        eligibility: "restricted",
      });
      expect(realNoState.restriction_reason).toContain("US");

      const realFrench = await evaluatePermissions(appPool, {
        userId: french.userId,
        marketId: financialMarket,
        mode: "real",
      });
      expect(realFrench).toMatchObject({
        product_type: "financial_contract",
        can_trade: false,
      });
      expect(realFrench.restriction_reason).toContain("FR");

      const realBritish = await evaluatePermissions(appPool, {
        userId: british.userId,
        marketId: eventMarket,
        mode: "real",
      });
      expect(realBritish).toMatchObject({ can_trade: true });

      const realLocationDenied = await evaluatePermissions(appPool, {
        userId: nevada.userId,
        marketId: financialMarket,
        mode: "real",
        locationCountry: "US",
        locationRegion: "CA",
      });
      expect(realLocationDenied).toMatchObject({
        location_region: "CA",
        effective_region: "CA",
        can_trade: false,
      });

      const playLocationIgnored = await evaluatePermissions(appPool, {
        userId: nevada.userId,
        marketId: financialMarket,
        mode: "play",
        locationCountry: "US",
        locationRegion: "CA",
      });
      expect(playLocationIgnored).toMatchObject({
        permission_mode: "play",
        effective_region: "CA",
        can_trade: true,
      });

      const countryOnly = await evaluatePermissions(appPool, {
        userId: nevada.userId,
        marketId: eventMarket,
        mode: "real",
        locationCountry: "US",
      });
      expect(countryOnly).toMatchObject({
        location_region: null,
        effective_region: null,
        can_trade: false,
      });

      const regionWithoutCountry = await evaluatePermissions(appPool, {
        userId: nevada.userId,
        marketId: eventMarket,
        mode: "real",
        locationRegion: "CA",
      });
      expect(regionWithoutCountry).toMatchObject({
        location_country: null,
        location_region: null,
        can_trade: true,
      });

      await expect(
        ownerPool.query(
          `INSERT INTO jurisdiction_policies
             (country_code, region_code, product_type, allowed, reason)
           VALUES ('US', '*', 'event_contract', TRUE, 'not allowed')`
        )
      ).rejects.toThrow();
    } finally {
      await server.close();
    }
  });

  it("denies sanctioned countries in PLAY and REAL from residency or location", async () => {
    const sanctionedUser = await createUser(appPool, { residencyCountry: "KP" });
    const usUser = await createUser(appPool);
    const marketId = await market();
    const sanctionedToken = await authToken(sanctionedUser.userId);
    const usToken = await authToken(usUser.userId);
    const server = makeServer();

    try {
      const list = await ownerPool.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM sanctioned_countries`
      );
      expect(Number(list.rows[0]?.count)).toBeGreaterThanOrEqual(4);

      const playSanctioned = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/eligibility`,
        headers: bearerHeaders(sanctionedToken),
      });
      expect(playSanctioned.json()).toMatchObject({
        permission_mode: "play",
        residency_country: "KP",
        can_trade: false,
        can_deposit: false,
        eligibility: "restricted",
      });
      expect(
        (playSanctioned.json() as { restriction_reason: string })
          .restriction_reason
      ).toContain("KP");

      const realSanctioned = await evaluatePermissions(appPool, {
        userId: sanctionedUser.userId,
        marketId,
        mode: "real",
      });
      expect(realSanctioned).toMatchObject({
        can_trade: false,
        eligibility: "restricted",
      });
      expect(realSanctioned.restriction_reason).toContain("KP");

      const locationDenied = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/eligibility`,
        headers: {
          ...bearerHeaders(usToken),
          "x-praxis-country": "KP",
        },
      });
      expect(locationDenied.json()).toMatchObject({
        residency_country: "US",
        location_country: "KP",
        can_trade: false,
      });

      const realLocationDenied = await evaluatePermissions(appPool, {
        userId: usUser.userId,
        marketId,
        mode: "real",
        locationCountry: "KP",
      });
      expect(realLocationDenied).toMatchObject({ can_trade: false });

      const morocco = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/eligibility`,
        headers: {
          ...bearerHeaders(usToken),
          "x-praxis-country": "MA",
        },
      });
      expect(morocco.json()).toMatchObject({ can_trade: true });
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
      const missingMarketId = randomUUID();
      const missing = await server.inject({
        method: "GET",
        url: `/v1/markets/${missingMarketId}/eligibility`,
        headers: bearerHeaders(token),
      });
      expect(hidden.statusCode).toBe(404);
      expect(hidden.json()).toMatchObject({
        error: "market_not_found",
        message: `Market ${localMarket} was not found`,
      });
      expect(missing.json()).toMatchObject({
        error: "market_not_found",
        message: `Market ${missingMarketId} was not found`,
      });

      const hiddenBook = await server.inject({
        method: "GET",
        url: `/v1/markets/${localMarket}/book`,
        headers: bearerHeaders(token),
      });
      expect(hiddenBook.statusCode).toBe(403);

      const hiddenLog = await server.inject({
        method: "GET",
        url: `/v1/markets/${localMarket}/log`,
        headers: bearerHeaders(token),
      });
      expect(hiddenLog.statusCode).toBe(403);
      expect(hiddenLog.body).not.toContain("hashInput");

      const anonymousGlobalSummary = await server.inject({
        method: "GET",
        url: `/v1/markets/${globalMarket}/log/summary`,
      });
      expect(anonymousGlobalSummary.statusCode).toBe(200);
      const summary = anonymousGlobalSummary.json() as {
        marketId: string;
        symbol: string;
        question: string | null;
        publicLog: {
          url: string;
          headSequence: string | null;
          headHash: string | null;
          entryCount: number;
        };
      };
      expect(Object.keys(summary).sort()).toEqual([
        "marketId",
        "publicLog",
        "question",
        "symbol",
      ]);
      expect(Object.keys(summary.publicLog).sort()).toEqual([
        "entryCount",
        "headHash",
        "headSequence",
        "url",
      ]);
      expect(summary).toMatchObject({
        marketId: globalMarket,
        publicLog: { url: `/v1/markets/${globalMarket}/log` },
      });
      expect(summary.symbol).toMatch(/^m4_/);
      expect(summary.publicLog.entryCount).toBeGreaterThanOrEqual(1);
      expect(typeof summary.publicLog.headSequence).toBe("string");
      expect(typeof summary.publicLog.headHash).toBe("string");

      const anonymousLocalSummary = await server.inject({
        method: "GET",
        url: `/v1/markets/${localMarket}/log/summary`,
      });
      expect(anonymousLocalSummary.statusCode).toBe(401);

      const hiddenLocalSummary = await server.inject({
        method: "GET",
        url: `/v1/markets/${localMarket}/log/summary`,
        headers: bearerHeaders(token),
      });
      expect(hiddenLocalSummary.statusCode).toBe(403);
      expect(hiddenLocalSummary.body).not.toContain("headHash");

      const missingSummary = await server.inject({
        method: "GET",
        url: `/v1/markets/${missingMarketId}/log/summary`,
      });
      expect(missingSummary.statusCode).toBe(404);
      expect(missingSummary.json()).toMatchObject({
        error: "market_not_found",
      });

      const hiddenLogVerification = await server.inject({
        method: "GET",
        url: `/v1/markets/${localMarket}/log/verify`,
        headers: bearerHeaders(token),
      });
      expect(hiddenLogVerification.statusCode).toBe(403);
      expect(hiddenLogVerification.body).not.toContain("entriesChecked");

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
  it("enforces today's executed notional against the daily limit", async () => {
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

  it("counts maker fills against the daily limit, not taker flow only", async () => {
    const alice = await createUser(appPool);
    const bob = await createUser(appPool);
    await fund(alice, 10_000n);
    await fund(bob, 10_000n);
    const token = await authToken(alice.userId);
    const marketId = await market();

    // Alice rests YES at 60; Bob takes it at 40. Alice is the maker.
    await placeOrder(appPool, {
      actorId: alice.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "YES",
      priceCents: 60,
      quantity: 10n,
    });
    await placeOrder(appPool, {
      actorId: bob.userId,
      idempotencyKey: key(),
      marketId,
      side: "buy",
      outcome: "NO",
      priceCents: 40,
      quantity: 10n,
    });

    const legs = await ownerPool.query<{ role: string; notional: string }>(
      `SELECT tl.role, (tl.price_cents::bigint * tl.quantity)::text AS notional
         FROM trade_legs tl
         JOIN orders o ON o.id = tl.order_id
        WHERE o.user_id = $1 AND o.market_id = $2`,
      [alice.userId, marketId]
    );
    expect(legs.rows).toEqual([{ role: "maker", notional: "600" }]);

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

      await ownerPool.query(
        `UPDATE user_profiles SET daily_trade_limit_cents = 601 WHERE user_id = $1`,
        [alice.userId]
      );
      const justUnder = await server.inject({
        method: "GET",
        url: `/v1/markets/${marketId}/eligibility`,
        headers: bearerHeaders(token),
      });
      expect(justUnder.json()).toMatchObject({
        can_trade: true,
        daily_trade_notional_cents: "600",
        daily_trade_remaining_cents: "1",
      });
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

  it("rejects orders after scheduled close_time before the tick changes status", async () => {
    const user = await createUser(appPool);
    await fund(user);
    const token = await authToken(user.userId);
    const closeAt = Date.now() + 2_000;
    const marketId = await market({ closeTime: new Date(closeAt).toISOString() });
    const server = makeServer();

    try {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, closeAt - Date.now() + 100))
      );
      const response = await server.inject({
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
      expect(response.statusCode).not.toBe(201);

      await expect(
        appPool.query(
          `INSERT INTO orders
             (user_id, market_id, side, outcome, price_cents, quantity,
              remaining_quantity, fee_bps, placement_actor_id,
              placement_idempotency_key)
           SELECT $1, m.id, 'buy', 'YES', 60, 1, 1, m.taker_fee_bps, $1, $3
             FROM markets m
            WHERE m.id = $2`,
          [user.userId, marketId, key()]
        )
      ).rejects.toMatchObject({ constraint: "orders_market_not_open" });
    } finally {
      await server.close();
    }
  });
});

describe("cookie authentication CSRF and Origin checks", () => {
  it("accepts only exact browser origins and requires HTTPS in production", () => {
    const savedOrigin = process.env.AUTH_BROWSER_ORIGIN;
    const savedNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "test";
      process.env.AUTH_BROWSER_ORIGIN = "https://praxis.example/path";
      expect(() => loadAuthConfig()).toThrow(
        "AUTH_BROWSER_ORIGIN must be an exact HTTP(S) origin"
      );

      process.env.NODE_ENV = "production";
      process.env.AUTH_BROWSER_ORIGIN = "http://praxis.example";
      expect(() => loadAuthConfig()).toThrow(
        "AUTH_BROWSER_ORIGIN must use HTTPS in production"
      );
    } finally {
      if (savedOrigin === undefined) {
        delete process.env.AUTH_BROWSER_ORIGIN;
      } else {
        process.env.AUTH_BROWSER_ORIGIN = savedOrigin;
      }
      if (savedNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = savedNodeEnv;
      }
    }
  });

  it("never returns bearer tokens to browser-Origin auth requests without cookie mode", async () => {
    const server = makeServer({
      developmentIssuer: true,
      auth: { browserOrigin: BROWSER_ORIGIN },
    });
    const password = "correct horse battery staple";

    try {
      const apiSignup = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        payload: { handle: "bearer_origin_user", password },
      });
      expect(apiSignup.statusCode).toBe(201);
      const apiSignupBody = apiSignup.json() as {
        token: string;
        userId: string;
      };
      expect(apiSignupBody.token).toBeTruthy();

      const browserSignup = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        headers: { origin: BROWSER_ORIGIN },
        payload: { handle: "origin_without_cookie", password },
      });
      expect(browserSignup.statusCode).toBe(403);
      expect(browserSignup.json()).not.toHaveProperty("token");

      const browserLogin = await server.inject({
        method: "POST",
        url: "/v1/auth/login",
        headers: { origin: BROWSER_ORIGIN },
        payload: { handle: "bearer_origin_user", password },
      });
      expect(browserLogin.statusCode).toBe(403);
      expect(browserLogin.json()).not.toHaveProperty("token");

      const browserRotate = await server.inject({
        method: "POST",
        url: "/v1/auth/rotate",
        headers: {
          origin: BROWSER_ORIGIN,
          ...bearerHeaders(apiSignupBody.token),
        },
      });
      expect(browserRotate.statusCode).toBe(403);
      expect(browserRotate.json()).not.toHaveProperty("token");

      const apiRotate = await server.inject({
        method: "POST",
        url: "/v1/auth/rotate",
        headers: bearerHeaders(apiSignupBody.token),
      });
      expect(apiRotate.statusCode).toBe(200);
      expect((apiRotate.json() as { token: string }).token).toBeTruthy();

      const browserDevSession = await server.inject({
        method: "POST",
        url: "/v1/auth/dev-session",
        headers: { origin: BROWSER_ORIGIN },
        payload: { userId: apiSignupBody.userId },
      });
      expect(browserDevSession.statusCode).toBe(403);
      expect(browserDevSession.json()).not.toHaveProperty("token");

      const apiDevSession = await server.inject({
        method: "POST",
        url: "/v1/auth/dev-session",
        payload: { userId: apiSignupBody.userId },
      });
      expect(apiDevSession.statusCode).toBe(201);
      expect((apiDevSession.json() as { token: string }).token).toBeTruthy();
    } finally {
      await server.close();
    }
  });

  it("checks Origin and CSRF for every cookie-context mutation method", async () => {
    const server = makeServer({ auth: { browserOrigin: BROWSER_ORIGIN } });
    server.route({
      method: ["POST", "PUT", "PATCH", "DELETE"],
      url: "/tests/cookie-mutation",
      handler: async () => ({ ok: true }),
    });

    try {
      const bootstrap = await server.inject({
        method: "GET",
        url: "/v1/auth/csrf",
      });
      expect(bootstrap.statusCode).toBe(200);
      const csrfToken = (bootstrap.json() as { csrfToken: string }).csrfToken;
      const csrfCookie = cookiePair(bootstrap, CSRF_COOKIE);
      const preAuthCookie = cookiePair(bootstrap, PRE_AUTH_COOKIE);

      for (const method of ["POST", "PUT", "PATCH", "DELETE"] as const) {
        const valid = await server.inject({
          method,
          url: "/tests/cookie-mutation",
          headers: {
            origin: BROWSER_ORIGIN,
            cookie: `${csrfCookie}; ${preAuthCookie}`,
            "x-csrf-token": csrfToken,
          },
        });
        expect(valid.statusCode, `${method} with valid Origin and CSRF`).toBe(200);

        const missingOrigin = await server.inject({
          method,
          url: "/tests/cookie-mutation",
          headers: {
            cookie: `${csrfCookie}; ${preAuthCookie}`,
            "x-csrf-token": csrfToken,
          },
        });
        expect(missingOrigin.statusCode).toBe(403);
        expect(missingOrigin.json()).toMatchObject({ error: "origin_not_allowed" });

        const wrongOrigin = await server.inject({
          method,
          url: "/tests/cookie-mutation",
          headers: {
            origin: "https://attacker.example",
            cookie: `${csrfCookie}; ${preAuthCookie}`,
            "x-csrf-token": csrfToken,
          },
        });
        expect(wrongOrigin.statusCode).toBe(403);
        expect(wrongOrigin.json()).toMatchObject({ error: "origin_not_allowed" });

        const missingCsrf = await server.inject({
          method,
          url: "/tests/cookie-mutation",
          headers: {
            origin: BROWSER_ORIGIN,
            cookie: `${csrfCookie}; ${preAuthCookie}`,
          },
        });
        expect(missingCsrf.statusCode).toBe(403);
        expect(missingCsrf.json()).toMatchObject({
          error: "csrf_validation_failed",
        });

        const wrongToken =
          csrfToken.slice(0, -1) + (csrfToken.endsWith("A") ? "B" : "A");
        const wrongCsrf = await server.inject({
          method,
          url: "/tests/cookie-mutation",
          headers: {
            origin: BROWSER_ORIGIN,
            cookie: `${csrfCookie}; ${preAuthCookie}`,
            "x-csrf-token": wrongToken,
          },
        });
        expect(wrongCsrf.statusCode).toBe(403);
        expect(wrongCsrf.json()).toMatchObject({
          error: "csrf_validation_failed",
        });
      }
    } finally {
      await server.close();
    }
  });

  it("keeps signup, login, rotation, and logout tokens out of browser response bodies", async () => {
    const server = makeServer({ auth: { browserOrigin: BROWSER_ORIGIN } });
    const password = "correct horse battery staple";

    async function csrfBootstrap(): Promise<{
      token: string;
      cookie: string;
    }> {
      const response = await server.inject({
        method: "GET",
        url: "/v1/auth/csrf",
      });
      expect(response.statusCode).toBe(200);
      const token = (response.json() as { csrfToken: string }).csrfToken;
      const cookie = cookiePair(response, CSRF_COOKIE);
      const preAuthCookie = cookiePair(response, PRE_AUTH_COOKIE);
      expect(cookiePairValue(cookie)).toBe(token);
      expect(setCookieValues(response).find((value) =>
        value.startsWith(`${PRE_AUTH_COOKIE}=`)
      )).toContain("HttpOnly");
      expect(setCookieValues(response).find((value) =>
        value.startsWith(`${CSRF_COOKIE}=`)
      )).not.toContain("HttpOnly");
      expect(setCookieValues(response).join(";")).toContain("Secure");
      expect(setCookieValues(response).join(";")).toContain("SameSite=Strict");
      return { token, cookie: `${cookie}; ${preAuthCookie}` };
    }

    try {
      const initialCsrf = await csrfBootstrap();
      const signup = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        headers: {
          origin: BROWSER_ORIGIN,
          cookie: initialCsrf.cookie,
          "x-csrf-token": initialCsrf.token,
          "x-auth-transport": "cookie",
        },
        payload: { handle: "cookie_user", password },
      });
      expect(signup.statusCode).toBe(201);
      const signupBody = signup.json() as {
        csrfToken: string;
        userId: string;
      };
      expect(signupBody.userId).toBeTruthy();
      expect(signupBody).not.toHaveProperty("token");
      expect(signupBody).not.toHaveProperty("tokenType");

      let sessionCookie = cookiePair(signup, SESSION_COOKIE);
      let csrfCookie = cookiePair(signup, CSRF_COOKIE);
      expect(cookiePairValue(csrfCookie)).toBe(signupBody.csrfToken);
      const sessionHeader = `${sessionCookie}; ${csrfCookie}`;
      const sessionFlags = setCookieValues(signup).find((cookie) =>
        cookie.startsWith(`${SESSION_COOKIE}=`)
      );
      expect(sessionFlags).toContain("HttpOnly");
      expect(sessionFlags).toContain("Secure");
      expect(sessionFlags).toContain("SameSite=Lax");
      expect(sessionFlags).toContain("Path=/");

      const me = await server.inject({
        method: "GET",
        url: "/v1/me",
        headers: { cookie: sessionHeader },
      });
      expect(me.statusCode).toBe(200);
      expect(me.json()).toMatchObject({ user: { id: signupBody.userId } });

      const rotateCsrf = (signup.json() as { csrfToken: string }).csrfToken;
      const rotate = await server.inject({
        method: "POST",
        url: "/v1/auth/rotate",
        headers: {
          origin: BROWSER_ORIGIN,
          cookie: sessionHeader,
          "x-csrf-token": rotateCsrf,
        },
      });
      expect(rotate.statusCode).toBe(200);
      const rotateBody = rotate.json() as { csrfToken: string };
      expect(rotateBody).not.toHaveProperty("token");
      expect(rotateBody).not.toHaveProperty("tokenType");
      const rotatedSessionCookie = cookiePair(rotate, SESSION_COOKIE);
      expect(rotatedSessionCookie).not.toBe(sessionCookie);

      const oldSession = await server.inject({
        method: "GET",
        url: "/v1/me",
        headers: { cookie: sessionHeader },
      });
      expect(oldSession.statusCode).toBe(401);

      sessionCookie = rotatedSessionCookie;
      csrfCookie = cookiePair(rotate, CSRF_COOKIE);
      const rotatedHeader = `${sessionCookie}; ${csrfCookie}`;
      const logout = await server.inject({
        method: "POST",
        url: "/v1/auth/revoke",
        headers: {
          origin: BROWSER_ORIGIN,
          cookie: rotatedHeader,
          "x-csrf-token": rotateBody.csrfToken,
        },
      });
      expect(logout.statusCode).toBe(200);
      expect(setCookieValues(logout).join(";")).toContain(`${SESSION_COOKIE}=;`);
      expect(setCookieValues(logout).join(";")).toContain("Max-Age=0");

      const afterLogout = await server.inject({
        method: "GET",
        url: "/v1/me",
        headers: { cookie: rotatedHeader },
      });
      expect(afterLogout.statusCode).toBe(401);

      const loginCsrf = await csrfBootstrap();
      const login = await server.inject({
        method: "POST",
        url: "/v1/auth/login",
        headers: {
          origin: BROWSER_ORIGIN,
          cookie: loginCsrf.cookie,
          "x-csrf-token": loginCsrf.token,
          "x-auth-transport": "cookie",
        },
        payload: { handle: "cookie_user", password },
      });
      expect(login.statusCode).toBe(200);
      expect(login.json()).not.toHaveProperty("token");
      expect(login.json()).not.toHaveProperty("tokenType");
    } finally {
      await server.close();
    }
  });

  it("uses fresh pre-auth CSRF when an old same-host session cookie remains at login", async () => {
    const server = makeServer({ auth: { browserOrigin: BROWSER_ORIGIN } });
    const password = "correct horse battery staple";

    try {
      const signup = await server.inject({
        method: "POST",
        url: "/v1/auth/signup",
        payload: {
          handle: `m6csrf_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          password,
        },
      });
      expect(signup.statusCode).toBe(201);
      const userId = (signup.json() as { userId: string }).userId;
      const expiredSession = await issueTestToken(appPool, userId, 1);
      const previousPortSession = await issueTestToken(appPool, userId);
      await new Promise<void>((resolve) => setTimeout(resolve, 1_100));

      const expiredCheck = await server.inject({
        method: "GET",
        url: "/v1/me",
        headers: { cookie: `${SESSION_COOKIE}=${expiredSession}` },
      });
      expect(expiredCheck.statusCode).toBe(401);

      const outcomes: Array<{
        label: string;
        statusCode: number;
        error: string | undefined;
      }> = [];
      for (const [label, oldSession] of [
        ["expired session", expiredSession],
        ["session from another localhost port", previousPortSession],
      ] as const) {
        const bootstrap = await server.inject({
          method: "GET",
          url: "/v1/auth/csrf",
        });
        const csrfToken = (bootstrap.json() as { csrfToken: string }).csrfToken;
        const cookie =
          `${SESSION_COOKIE}=${oldSession}; ` +
          `${cookiePair(bootstrap, CSRF_COOKIE)}; ` +
          `${cookiePair(bootstrap, PRE_AUTH_COOKIE)}`;

        const login = await server.inject({
          method: "POST",
          url: "/v1/auth/login",
          headers: {
            origin: BROWSER_ORIGIN,
            cookie,
            "x-csrf-token": csrfToken,
            "x-auth-transport": "cookie",
          },
          payload: {
            handle: (signup.json() as { handle: string }).handle,
            password,
          },
        });
        const body = login.json() as {
          error?: string;
          token?: string;
          tokenType?: string;
        };
        outcomes.push({ label, statusCode: login.statusCode, error: body.error });
        expect(body).not.toHaveProperty("token");
        expect(body).not.toHaveProperty("tokenType");
      }
      expect(outcomes).toEqual([
        { label: "expired session", statusCode: 200, error: undefined },
        {
          label: "session from another localhost port",
          statusCode: 200,
          error: undefined,
        },
      ]);
    } finally {
      await server.close();
    }
  });
});
