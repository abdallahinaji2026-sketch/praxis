import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { LOCAL_APP_DATABASE_URL, LOCAL_OWNER_DATABASE_URL } from "../src/config.js";
import { createPool } from "../src/db.js";
import { resetDatabase } from "../src/dev.js";
import { hashSessionToken } from "../src/auth.js";
import { postLedgerTransaction } from "../src/ledger.js";
import { createOpenMarket } from "../src/lifecycle.js";
import type { Outcome, ProductType } from "../src/market.js";
import { runMigrations } from "../src/migrate.js";
import { reconcile } from "../src/reconcile.js";
import { buildServer } from "../src/server.js";

const SYSTEM_USER_ID = "00000000-0000-0000-0000-000000000001";
const SYSTEM_FAUCET_ACCOUNT_ID = "00000000-0000-0000-0000-000000000002";
const MARKET_CREATOR_BOT_ID = "00000000-0000-0000-0000-000000000004";

const ownerDatabaseUrl = process.env.DATABASE_URL ?? LOCAL_OWNER_DATABASE_URL;
const appDatabaseUrl = process.env.APP_DATABASE_URL ?? LOCAL_APP_DATABASE_URL;

let failures = 0;

function pass(message: string): void {
  console.log(`  [PASS] ${message}`);
}

function fail(message: string): void {
  failures += 1;
  console.error(`  [FAIL] ${message}`);
}

function check(condition: boolean, message: string): void {
  if (condition) pass(message);
  else fail(message);
}

interface DemoUser {
  userId: string;
  availableAccountId: string;
  reservedAccountId: string;
  token: string;
}

async function createDemoUser(
  pool: Pool,
  options: {
    residencyCountry?: string;
    residencyRegion?: string | null;
    verified?: boolean;
    label: string;
  }
): Promise<Omit<DemoUser, "token">> {
  const userId = randomUUID();
  const availableAccountId = randomUUID();
  const reservedAccountId = randomUUID();
  const verified = options.verified ?? true;
  const residencyCountry = options.residencyCountry ?? "US";
  const residencyRegion =
    options.residencyRegion === undefined
      ? residencyCountry === "US"
        ? "NV"
        : null
      : options.residencyRegion;

  await pool.query("INSERT INTO users (id, handle) VALUES ($1, $2)", [
    userId,
    `m4_demo_${options.label}_${userId.replace(/-/g, "").slice(0, 10)}`,
  ]);
  await pool.query(
    `UPDATE user_profiles
        SET residency_country = $2,
            residency_region = $3,
            kyc_status = $4::kyc_status,
            kyc_verified_at = CASE
              WHEN $4 = 'verified' THEN clock_timestamp()
              ELSE NULL
            END
      WHERE user_id = $1`,
    [
      userId,
      residencyCountry,
      residencyRegion,
      verified ? "verified" : "unverified",
    ]
  );
  await pool.query(
    `INSERT INTO accounts (id, account_type, user_id)
     VALUES ($1, 'user_cash_available', $2),
            ($3, 'user_cash_reserved', $2)`,
    [availableAccountId, userId, reservedAccountId]
  );

  return { userId, availableAccountId, reservedAccountId };
}

async function fund(pool: Pool, user: DemoUser, cents: bigint): Promise<void> {
  await postLedgerTransaction(pool, {
    actorId: SYSTEM_USER_ID,
    idempotencyKey: randomUUID(),
    operation: "demo.m4.faucet",
    path: "/demo/m4/faucet",
    txType: "faucet_grant",
    currency: "PLAY",
    entries: [
      { accountId: SYSTEM_FAUCET_ACCOUNT_ID, amountCents: -cents },
      { accountId: user.availableAccountId, amountCents: cents },
    ],
  });
}

async function openMarket(
  pool: Pool,
  options: {
    productType?: ProductType;
    visibility?: "global" | "local";
    countryCode?: string;
  } = {}
): Promise<string> {
  const created = await createOpenMarket(pool, {
    symbol: `M4_DEMO_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
    actorId: MARKET_CREATOR_BOT_ID,
    visibility: options.visibility,
    countryCode: options.countryCode,
    spec: { productType: options.productType ?? "event_contract" },
  });
  return created.marketId;
}

interface JsonObject {
  [key: string]: unknown;
}

interface DemoServer {
  inject: (options: {
    method: "GET" | "POST" | "PATCH";
    url: string;
    headers?: Record<string, string>;
    payload?: unknown;
  }) => Promise<{ statusCode: number; json: () => unknown }>;
  close: () => Promise<void>;
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function idempotency(): Record<string, string> {
  return { "idempotency-key": randomUUID() };
}

async function issueToken(
  server: DemoServer,
  userId: string
): Promise<string> {
  const response = await server.inject({
    method: "POST",
    url: "/v1/auth/dev-session",
    payload: { userId },
  });
  if (response.statusCode !== 201) {
    throw new Error(
      `dev-session failed with ${response.statusCode}: ${JSON.stringify(response.json())}`
    );
  }
  return (response.json() as { token: string }).token;
}

async function eligibility(
  server: DemoServer,
  token: string,
  marketId: string,
  extraHeaders: Record<string, string> = {}
): Promise<JsonObject> {
  const response = await server.inject({
    method: "GET",
    url: `/v1/markets/${marketId}/eligibility`,
    headers: { ...bearer(token), ...extraHeaders },
  });
  check(
    response.statusCode === 200,
    `eligibility returned 200 for market ${marketId.slice(0, 8)}…`
  );
  return response.json() as JsonObject;
}

function placeOrderBody(
  marketId: string,
  outcome: Outcome,
  priceCents: number,
  quantity: string
): JsonObject {
  return {
    marketId,
    side: "buy",
    outcome,
    priceCents,
    quantity,
  };
}

async function main(): Promise<void> {
  console.log(
    "\n=== PRAXIS M4 demo: identity, KYC, jurisdiction, restrictions, limits ===\n"
  );

  console.log("=== 1. Reset, migrate, seed identities ===\n");
  await resetDatabase(ownerDatabaseUrl);
  await runMigrations(ownerDatabaseUrl);
  pass("database reset and all 15 migrations applied");

  const ownerPool = createPool(ownerDatabaseUrl, "praxis-demo4-owner");
  const appPool = createPool(appDatabaseUrl, "praxis-demo4-app");
  let server: DemoServer | null = null;

  try {
    const aliceBase = await createDemoUser(appPool, {
      label: "alice",
      verified: false,
    });
    const bobBase = await createDemoUser(appPool, { label: "bob" });
    const reviewerBase = await createDemoUser(appPool, { label: "reviewer" });
    const frenchBase = await createDemoUser(appPool, {
      label: "french",
      residencyCountry: "FR",
    });

    // Compliance roles are owner data, never runtime data. The app role can
    // read the role table but cannot grant itself a role.
    await ownerPool.query(
      `INSERT INTO admin_roles (user_id, role) VALUES ($1, 'compliance')`,
      [reviewerBase.userId]
    );
    pass("seeded Alice (unverified), Bob, a compliance reviewer, and a French trader");

    await fund(appPool, { ...aliceBase, token: "" }, 20_000n);
    await fund(appPool, { ...bobBase, token: "" }, 20_000n);
    pass("seeded 20,000 PLAY cents for Alice and Bob");

    server = buildServer({
      pool: appPool,
      auth: {
        developmentIssuer: true,
        trustedCountryHeader: "x-praxis-country",
        trustedRegionHeader: "x-praxis-region",
        sessionTtlSeconds: 3600,
      },
    }) as unknown as DemoServer;

    console.log("\n=== 2. First-party signup, Argon2id, login, rotation ===\n");

    const demoPassword = "correct horse battery staple";
    const signup = await server.inject({
      method: "POST",
      url: "/v1/auth/signup",
      payload: {
        handle: "Demo_Signup",
        password: demoPassword,
        residencyCountry: "US",
        residencyRegion: "US-NV",
      },
    });
    const signupBody = signup.json() as {
      token: string;
      sessionId: string;
      handle: string;
      profile: { residencyRegion: string | null; kycStatus: string };
    };
    check(
      signup.statusCode === 201 &&
        signupBody.handle === "demo_signup" &&
        signupBody.profile.residencyRegion === "NV" &&
        signupBody.profile.kycStatus === "unverified",
      "signup created an unverified US-NV account and normalized the handle"
    );

    const credentials = await ownerPool.query<{ password_hash: string }>(
      `SELECT password_hash FROM user_credentials WHERE user_id = (
         SELECT id FROM users WHERE handle = 'demo_signup'
       )`
    );
    const storedHash = credentials.rows[0]?.password_hash ?? "";
    check(
      storedHash.startsWith("$argon2id$") &&
        !storedHash.includes(demoPassword) &&
        !JSON.stringify(signupBody).includes("$argon2"),
      "the password is stored as an Argon2id PHC hash and never returned by HTTP"
    );

    const wrongLogin = await server.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { handle: "demo_signup", password: "wrong password" },
    });
    const unknownLogin = await server.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { handle: "unknown_handle", password: "wrong password" },
    });
    check(
      wrongLogin.statusCode === 401 &&
        unknownLogin.statusCode === 401 &&
        JSON.stringify(wrongLogin.json()) === JSON.stringify(unknownLogin.json()) &&
        (wrongLogin.json() as JsonObject).error === "invalid_credentials",
      "wrong passwords and unknown handles return the same generic 401"
    );

    const login = await server.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { handle: "Demo_Signup", password: demoPassword },
    });
    const loginBody = login.json() as { token: string };
    check(
      login.statusCode === 200 && loginBody.token !== signupBody.token,
      "login issued a fresh opaque bearer session"
    );

    const rotated = await server.inject({
      method: "POST",
      url: "/v1/auth/rotate",
      headers: bearer(signupBody.token),
    });
    const rotatedBody = rotated.json() as {
      token: string;
      rotatedFrom: string;
    };
    const oldAfterRotate = await server.inject({
      method: "GET",
      url: "/v1/me",
      headers: bearer(signupBody.token),
    });
    const newAfterRotate = await server.inject({
      method: "GET",
      url: "/v1/me",
      headers: bearer(rotatedBody.token),
    });
    check(
      rotated.statusCode === 200 &&
        rotatedBody.rotatedFrom === signupBody.sessionId &&
        oldAfterRotate.statusCode === 401 &&
        newAfterRotate.statusCode === 200,
      "rotation revoked the old token atomically and the new token works"
    );

    const lockoutServer = buildServer({
      pool: appPool,
      auth: {
        developmentIssuer: true,
        trustedCountryHeader: "x-praxis-country",
        trustedRegionHeader: "x-praxis-region",
        sessionTtlSeconds: 3600,
        loginMaxFailures: 2,
        lockoutSeconds: 900,
        loginRateLimitPerMinute: 1000,
      },
    }) as unknown as DemoServer;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await lockoutServer.inject({
          method: "POST",
          url: "/v1/auth/login",
          payload: { handle: "demo_signup", password: "wrong password" },
        });
      }
      const locked = await lockoutServer.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: { handle: "demo_signup", password: demoPassword },
      });
      check(
        locked.statusCode === 401 &&
          (locked.json() as JsonObject).error === "invalid_credentials",
        "two failed logins locked the account, and even the right password is denied"
      );
    } finally {
      await lockoutServer.close();
    }

    const rateServer = buildServer({
      pool: appPool,
      auth: {
        developmentIssuer: true,
        trustedCountryHeader: "x-praxis-country",
        trustedRegionHeader: "x-praxis-region",
        sessionTtlSeconds: 3600,
        loginRateLimitPerMinute: 2,
      },
    }) as unknown as DemoServer;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await rateServer.inject({
          method: "POST",
          url: "/v1/auth/login",
          payload: { handle: "demo_signup", password: "wrong password" },
        });
      }
      const rateLimited = await rateServer.inject({
        method: "POST",
        url: "/v1/auth/login",
        payload: { handle: "demo_signup", password: demoPassword },
      });
      check(
        rateLimited.statusCode === 429 &&
          (rateLimited.json() as JsonObject).error === "rate_limited",
        "the third login in a two-per-minute window returned 429 rate_limited"
      );
    } finally {
      await rateServer.close();
    }

    const aliceToken = await issueToken(server, aliceBase.userId);
    const bobToken = await issueToken(server, bobBase.userId);
    const reviewerToken = await issueToken(server, reviewerBase.userId);
    const frenchToken = await issueToken(server, frenchBase.userId);
    const alice: DemoUser = { ...aliceBase, token: aliceToken };
    pass("issued dev-only sessions for the pre-seeded demo accounts");

    console.log("\n=== 3. Sessions are hashed and revocable ===\n");

    const anonymous = await server.inject({ method: "GET", url: "/v1/me" });
    check(
      anonymous.statusCode === 401,
      "an unauthenticated request was rejected with 401"
    );

    const me = await server.inject({
      method: "GET",
      url: "/v1/me",
      headers: bearer(alice.token),
    });
    const meBody = me.json() as JsonObject;
    const meProfile = meBody.profile as JsonObject;
    check(
      me.statusCode === 200 &&
        (meBody.user as JsonObject).id === alice.userId &&
        meProfile.kycStatus === "unverified",
      "GET /v1/me resolved Alice's identity and unverified KYC state"
    );

    const stored = await ownerPool.query<{ token_hash: string }>(
      `SELECT token_hash FROM auth_sessions
        WHERE user_id = $1 ORDER BY issued_at DESC LIMIT 1`,
      [alice.userId]
    );
    const tokenHash = stored.rows[0]?.token_hash ?? "";
    check(
      tokenHash === hashSessionToken(alice.token) &&
        tokenHash.length === 64 &&
        !tokenHash.includes(alice.token),
      "the database stores only the SHA-256 token hash"
    );

    const throwaway = await issueToken(server, alice.userId);
    const revoked = await server.inject({
      method: "POST",
      url: "/v1/auth/revoke",
      headers: bearer(throwaway),
    });
    const afterRevoke = await server.inject({
      method: "GET",
      url: "/v1/me",
      headers: bearer(throwaway),
    });
    check(
      revoked.statusCode === 200 && afterRevoke.statusCode === 401,
      "a revoked session can no longer authenticate"
    );

    console.log("\n=== 4. KYC gates deposits and trading ===\n");

    const eventMarket = await openMarket(appPool);
    pass(`created global event market ${eventMarket.slice(0, 8)}…`);

    const deniedCreate = await server.inject({
      method: "POST",
      url: "/v1/markets",
      headers: bearer(alice.token),
      payload: { symbol: `DENIED_${randomUUID().replace(/-/g, "").slice(0, 10)}` },
    });
    check(
      deniedCreate.statusCode === 403 &&
        (deniedCreate.json() as JsonObject).error === "admin_role_required",
      "a normal user could not create a market without the market_creator role"
    );

    const beforeKyc = await eligibility(server, alice.token, eventMarket);
    check(
      beforeKyc.kyc_status === "unverified" &&
        beforeKyc.eligibility === "kyc_required" &&
        beforeKyc.can_view_market === true &&
        beforeKyc.can_simulate === true &&
        beforeKyc.can_trade === false &&
        beforeKyc.can_deposit === false,
      "unverified Alice may view and simulate but cannot trade or deposit"
    );

    const deniedDeposit = await server.inject({
      method: "POST",
      url: "/v1/ledger/faucet-grants",
      headers: { ...bearer(alice.token), ...idempotency() },
      payload: { amountCents: "500" },
    });
    check(
      deniedDeposit.statusCode === 403 &&
        (deniedDeposit.json() as JsonObject).message ===
          "Verify your identity before trading.",
      "an unverified faucet grant was rejected with the KYC reason"
    );

    const deniedOrder = await server.inject({
      method: "POST",
      url: "/v1/orders",
      headers: { ...bearer(alice.token), ...idempotency() },
      payload: placeOrderBody(eventMarket, "YES", 60, "1"),
    });
    check(
      deniedOrder.statusCode === 403,
      "an unverified order was rejected inside the order transaction"
    );

    const selfVerify = await server.inject({
      method: "PATCH",
      url: `/v1/admin/users/${alice.userId}/kyc`,
      headers: bearer(alice.token),
      payload: { kycStatus: "verified" },
    });
    check(
      selfVerify.statusCode === 403,
      "Alice could not approve her own KYC without the compliance role"
    );

    const approved = await server.inject({
      method: "PATCH",
      url: `/v1/admin/users/${alice.userId}/kyc`,
      headers: bearer(reviewerToken),
      payload: { kycStatus: "verified", residencyCountry: "US", residencyRegion: "NV" },
    });
    check(
      approved.statusCode === 200 &&
        (approved.json() as JsonObject).kycStatus === "verified",
      "the compliance reviewer verified Alice's identity"
    );

    const acceptedFaucet = await server.inject({
      method: "POST",
      url: "/v1/ledger/faucet-grants",
      headers: { ...bearer(alice.token), ...idempotency() },
      payload: { amountCents: "500" },
    });
    check(
      acceptedFaucet.statusCode === 201,
      "the verified faucet grant was accepted"
    );

    const acceptedOrder = await server.inject({
      method: "POST",
      url: "/v1/orders",
      headers: { ...bearer(alice.token), ...idempotency() },
      payload: {
        ...placeOrderBody(eventMarket, "YES", 60, "1"),
        // A body actor must never override the authenticated identity.
        actorId: bobBase.userId,
      },
    });
    const acceptedOrderId = (acceptedOrder.json() as { order?: { id?: string } })
      .order?.id;
    const storedOrder = await ownerPool.query<{ user_id: string }>(
      "SELECT user_id FROM orders WHERE id = $1",
      [acceptedOrderId ?? ""]
    );
    check(
      acceptedOrder.statusCode === 201 &&
        storedOrder.rows[0]?.user_id === alice.userId,
      "the order was accepted and owned by Alice, not the body actorId"
    );

    console.log("\n=== 5. Residency state policy and actual location ===\n");

    const financialMarket = await openMarket(appPool, {
      productType: "financial_contract",
    });

    const nevadaFinancial = await eligibility(
      server,
      alice.token,
      financialMarket
    );
    check(
      nevadaFinancial.residency_region === "NV" &&
        nevadaFinancial.can_trade === true,
      "US-NV residency permits the seeded financial-contract policy"
    );

    const californiaFinancial = await eligibility(
      server,
      alice.token,
      financialMarket,
      { "x-praxis-country": "US", "x-praxis-region": "CA" }
    );
    check(
      californiaFinancial.location_region === "CA" &&
        californiaFinancial.effective_region === "CA" &&
        californiaFinancial.can_trade === false &&
        String(californiaFinancial.restriction_reason).includes("US-CA"),
      "actual location US-CA denies financial contracts even for a US-NV resident"
    );

    const countryOnly = await eligibility(server, alice.token, eventMarket, {
      "x-praxis-country": "US",
    });
    check(
      countryOnly.location_country === "US" &&
        countryOnly.location_region === null &&
        countryOnly.effective_region === null &&
        countryOnly.can_trade === false,
      "a US country-only location fails closed because no state was supplied"
    );

    const frenchFinancial = await eligibility(
      server,
      frenchToken,
      financialMarket
    );
    check(
      frenchFinancial.can_trade === false &&
        frenchFinancial.product_type === "financial_contract" &&
        String(frenchFinancial.restriction_reason).includes("FR"),
      "France has no financial-contract policy, so the product is denied"
    );

    const locationDenied = await eligibility(server, alice.token, eventMarket, {
      "x-praxis-country": "KP",
    });
    check(
      locationDenied.can_trade === false &&
        locationDenied.residency_country === "US" &&
        locationDenied.location_country === "KP",
      "a trusted actual-location header moved Alice to a sanctioned jurisdiction"
    );

    const noTrustedHeaderServer = buildServer({
      pool: appPool,
      auth: {
        developmentIssuer: true,
        trustedCountryHeader: null,
        trustedRegionHeader: null,
        sessionTtlSeconds: 3600,
      },
    }) as unknown as DemoServer;
    try {
      const ignoredHeader = await noTrustedHeaderServer.inject({
        method: "GET",
        url: `/v1/markets/${eventMarket}/eligibility`,
        headers: {
          ...bearer(alice.token),
          "x-praxis-country": "KP",
          "x-praxis-region": "NV",
        },
      });
      const ignoredBody = ignoredHeader.json() as JsonObject;
      check(
        ignoredBody.location_country === null &&
          ignoredBody.location_region === null &&
          ignoredBody.can_trade === true,
        "with no trusted proxy configured, client country and region headers are ignored"
      );
    } finally {
      await noTrustedHeaderServer.close();
    }

    console.log("\n=== 6. Local markets follow the effective country ===\n");

    const localMarket = await openMarket(appPool, {
      visibility: "local",
      countryCode: "MA",
    });
    const catalogue = await server.inject({
      method: "GET",
      url: "/v1/markets",
      headers: bearer(alice.token),
    });
    const catalogueBody = catalogue.json() as {
      country: string;
      markets: Array<{ marketId: string }>;
    };
    const homeIds = catalogueBody.markets.map((entry) => entry.marketId);
    check(
      catalogue.statusCode === 200 &&
        catalogueBody.country === "US" &&
        homeIds.includes(eventMarket) &&
        !homeIds.includes(localMarket),
      "the US catalogue contains the global market but not the Morocco-only market"
    );

    const hiddenLocal = await eligibility(server, alice.token, localMarket);
    check(
      hiddenLocal.can_view_market === false &&
        hiddenLocal.can_trade === false &&
        hiddenLocal.eligibility === "unavailable" &&
        String(hiddenLocal.restriction_reason).includes("MA"),
      "the local market is unavailable outside Morocco"
    );

    const travellingCatalogue = await server.inject({
      method: "GET",
      url: "/v1/markets?scope=local",
      headers: { ...bearer(alice.token), "x-praxis-country": "MA" },
    });
    const travellingBody = travellingCatalogue.json() as {
      country: string;
      markets: Array<{ marketId: string }>;
    };
    check(
      travellingBody.country === "MA" &&
        travellingBody.markets.map((entry) => entry.marketId).includes(localMarket),
      "a trusted location in Morocco reveals the local catalogue"
    );

    const eligibleLocal = await eligibility(server, alice.token, localMarket, {
      "x-praxis-country": "MA",
    });
    check(
      eligibleLocal.can_view_market === true && eligibleLocal.can_trade === true,
      "the local market is visible and tradable from Morocco"
    );

    console.log("\n=== 7. Restrictions are authoritative and expire ===\n");

    await ownerPool.query(
      `INSERT INTO account_restrictions
         (user_id, restriction_type, reason, starts_at)
       VALUES ($1, 'compliance',
               'A compliance review is in progress',
               clock_timestamp() - interval '1 hour')`,
      [alice.userId]
    );
    const restricted = await eligibility(server, alice.token, eventMarket);
    check(
      restricted.can_view_market === true &&
        restricted.can_trade === false &&
        restricted.eligibility === "restricted" &&
        restricted.restriction_reason === "A compliance review is in progress",
      "an active restriction blocks trading but not viewing"
    );

    const restrictedOrder = await server.inject({
      method: "POST",
      url: "/v1/orders",
      headers: { ...bearer(alice.token), ...idempotency() },
      payload: placeOrderBody(eventMarket, "YES", 60, "1"),
    });
    check(
      restrictedOrder.statusCode === 403,
      "the restricted order was rejected before any ledger write"
    );

    await ownerPool.query(
      `UPDATE account_restrictions
          SET ends_at = clock_timestamp() - interval '1 minute'
        WHERE user_id = $1`,
      [alice.userId]
    );
    const afterRestriction = await eligibility(server, alice.token, eventMarket);
    check(
      afterRestriction.can_trade === true,
      "the expired restriction no longer affects eligibility"
    );

    console.log("\n=== 8. Daily limits use total executed notional ===\n");

    const riskMarket = await openMarket(appPool);
    const bobRest = await server.inject({
      method: "POST",
      url: "/v1/orders",
      headers: { ...bearer(bobToken), ...idempotency() },
      payload: placeOrderBody(riskMarket, "NO", 40, "10"),
    });
    check(bobRest.statusCode === 201, "Bob rested a 10-lot NO bid at 40c");

    const aliceTrade = await server.inject({
      method: "POST",
      url: "/v1/orders",
      headers: { ...bearer(alice.token), ...idempotency() },
      payload: placeOrderBody(riskMarket, "YES", 60, "10"),
    });
    check(
      aliceTrade.statusCode === 201,
      "Alice took 10 pairs at 60c inside the same permission-checked transaction"
    );

    await ownerPool.query(
      `UPDATE user_profiles
          SET daily_trade_limit_cents = 400
        WHERE user_id = $1`,
      [bobBase.userId]
    );
    const bobAtLimit = await eligibility(server, bobToken, riskMarket);
    check(
      bobAtLimit.can_trade === false &&
        bobAtLimit.daily_trade_notional_cents === "400" &&
        bobAtLimit.daily_trade_remaining_cents === "0",
      "Bob's 400-cent maker fill counted against his 400-cent limit"
    );
    await ownerPool.query(
      `UPDATE user_profiles SET daily_trade_limit_cents = NULL WHERE user_id = $1`,
      [bobBase.userId]
    );

    await ownerPool.query(
      `UPDATE user_profiles
          SET daily_trade_limit_cents = 600
        WHERE user_id = $1`,
      [alice.userId]
    );
    const atLimit = await eligibility(server, alice.token, riskMarket);
    check(
      atLimit.can_trade === false &&
        atLimit.daily_trade_limit_cents === "600" &&
        atLimit.daily_trade_notional_cents === "600" &&
        atLimit.daily_trade_remaining_cents === "0" &&
        String(atLimit.restriction_reason).includes("daily trading limit"),
      "Alice's 600-cent taker notional consumed the 600-cent limit"
    );

    const overLimit = await server.inject({
      method: "POST",
      url: "/v1/orders",
      headers: { ...bearer(alice.token), ...idempotency() },
      payload: placeOrderBody(riskMarket, "YES", 60, "1"),
    });
    check(
      overLimit.statusCode === 403,
      "an order that would exceed the daily limit was rejected"
    );

    await ownerPool.query(
      `UPDATE user_profiles SET daily_trade_limit_cents = NULL WHERE user_id = $1`,
      [alice.userId]
    );
    const unlimited = await eligibility(server, alice.token, riskMarket);
    check(
      unlimited.can_trade === true,
      "removing the limit restores eligibility"
    );

    console.log("\n=== 9. Wallet flags and privileged surfaces ===\n");

    const wallet = await server.inject({
      method: "GET",
      url: "/v1/me/wallet",
      headers: bearer(alice.token),
    });
    check(
      wallet.statusCode === 200 &&
        (wallet.json() as JsonObject).can_view_wallet === true &&
        (wallet.json() as JsonObject).can_deposit === true &&
        (wallet.json() as JsonObject).can_withdraw === false &&
        (wallet.json() as JsonObject).can_receive_payout === true &&
        (wallet.json() as JsonObject).real_money_enabled === false &&
        (wallet.json() as JsonObject).real_money_error ===
          "real_money_not_enabled",
      "the wallet reports play-money deposit yes, withdrawal no, and real money disabled"
    );

    for (const path of ["/v1/wallet/deposits", "/v1/wallet/withdrawals"]) {
      const realMoney = await server.inject({
        method: "POST",
        url: path,
        headers: { ...bearer(alice.token), ...idempotency() },
        payload: { amountCents: "1000", currency: "USD" },
      });
      check(
        realMoney.statusCode === 403 &&
          (realMoney.json() as JsonObject).error === "real_money_not_enabled",
        `${path} is permanently denied with real_money_not_enabled`
      );
    }

    const rawLedger = await server.inject({
      method: "POST",
      url: "/v1/ledger/transactions",
      headers: { ...bearer(alice.token), ...idempotency() },
      payload: { txType: "faucet_grant", entries: [] },
    });
    check(
      rawLedger.statusCode === 403,
      "the raw ledger endpoint stayed restricted to the system actor"
    );

    const systemToken = await issueToken(server, SYSTEM_USER_ID);
    const reconciliation = await server.inject({
      method: "GET",
      url: "/v1/reconciliation",
      headers: bearer(systemToken),
    });
    check(
      reconciliation.statusCode === 200 &&
        (reconciliation.json() as JsonObject).ok === true,
      "the system actor can still read a clean reconciliation report"
    );

    const report = await reconcile(appPool);
    check(
      report.ok &&
        report.mismatchedAccounts.length === 0 &&
        report.mismatchedShareAccounts.length === 0,
      "M4 permissions left the M1/M2 accounting invariants untouched"
    );
  } finally {
    if (server !== null) {
      await server.close();
    }
    await ownerPool.end();
    await appPool.end();
  }

  if (failures > 0) {
    console.error(`\nDEMO FAILED: ${failures} check(s) failed.`);
    process.exitCode = 1;
    return;
  }
  console.log(
    "\nDEMO PASSED: first-party auth, Argon2id, KYC, state-level jurisdiction, visibility, restrictions, total executed notional, and permanent real-money denial are server-authoritative.\n"
  );
}

await main();
