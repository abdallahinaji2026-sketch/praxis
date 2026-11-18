import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { LOCAL_APP_DATABASE_URL, LOCAL_OWNER_DATABASE_URL } from "../src/config.js";
import { createPool } from "../src/db.js";
import { resetDatabase } from "../src/dev.js";
import {
  grantSignupPlayMoney,
  hashSessionToken,
  issueSession,
} from "../src/auth.js";
import { postLedgerTransaction } from "../src/ledger.js";
import { createOpenMarket } from "../src/lifecycle.js";
import type { Outcome, ProductType } from "../src/market.js";
import { evaluatePermissions } from "../src/permissions.js";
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
    remoteAddress?: string;
  }) => Promise<{ statusCode: number; json: () => unknown }>;
  close: () => Promise<void>;
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function idempotency(): Record<string, string> {
  return { "idempotency-key": randomUUID() };
}

async function issueDirectToken(pool: Pool, userId: string): Promise<string> {
  const issued = await issueSession(pool, { userId, ttlSeconds: 3600 });
  return issued.token;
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
    "\n=== PRAXIS M4 demo: identity, PLAY/REAL permissions, sanctions, restrictions, limits ===\n"
  );

  console.log("=== 1. Reset, migrate, seed identities ===\n");
  await resetDatabase(ownerDatabaseUrl);
  await runMigrations(ownerDatabaseUrl);
  pass("database reset and all 16 migrations applied");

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
      userId: string;
      handle: string;
      playGrant: {
        amountCents: string;
        currency: string;
        transactionId: string | null;
        replayed: boolean;
      };
      profile: { residencyRegion: string | null; kycStatus: string };
    };
    check(
      signup.statusCode === 201 &&
        signupBody.handle === "demo_signup" &&
        signupBody.profile.residencyRegion === "NV" &&
        signupBody.profile.kycStatus === "unverified",
      "signup created an unverified US-NV account and normalized the handle"
    );
    check(
      signupBody.playGrant.amountCents === "1000" &&
        signupBody.playGrant.currency === "PLAY" &&
        signupBody.playGrant.transactionId !== null &&
        signupBody.playGrant.replayed === false,
      "signup automatically granted 1,000 PLAY cents in one ledger transaction"
    );

    const demoAccount = await ownerPool.query<{ id: string }>(
      `SELECT id FROM accounts
        WHERE user_id = $1 AND account_type = 'user_cash_available'`,
      [signupBody.userId]
    );
    const demoAccountId = demoAccount.rows[0]?.id ?? "";
    const grantClient = await appPool.connect();
    try {
      await grantClient.query("BEGIN");
      const replay = await grantSignupPlayMoney(grantClient, {
        userId: signupBody.userId,
        availableAccountId: demoAccountId,
        amountCents: 1_000,
      });
      await grantClient.query("COMMIT");
      const balance = await ownerPool.query<{ balance_cents: string }>(
        `SELECT balance_cents::text FROM accounts WHERE id = $1`,
        [demoAccountId]
      );
      check(
        replay.replayed === true &&
          replay.transactionId === signupBody.playGrant.transactionId &&
          balance.rows[0]?.balance_cents === "1000",
        "replaying the signup grant returned the original transaction and did not double-credit"
      );
    } finally {
      grantClient.release();
    }

    const issuerDisabled = buildServer({
      pool: appPool,
      auth: { developmentIssuer: false, sessionTtlSeconds: 3600 },
    }) as unknown as DemoServer;
    try {
      const refused = await issuerDisabled.inject({
        method: "POST",
        url: "/v1/auth/dev-session",
        payload: { userId: aliceBase.userId },
      });
      check(
        refused.statusCode === 403 &&
          (refused.json() as JsonObject).error === "auth_issuer_disabled",
        "the dev-session issuer is disabled unless explicitly enabled"
      );
    } finally {
      await issuerDisabled.close();
    }

    const issuedDev = await server.inject({
      method: "POST",
      url: "/v1/auth/dev-session",
      payload: { userId: aliceBase.userId },
    });
    const systemDev = await server.inject({
      method: "POST",
      url: "/v1/auth/dev-session",
      payload: { userId: SYSTEM_USER_ID },
    });
    const adminDev = await server.inject({
      method: "POST",
      url: "/v1/auth/dev-session",
      payload: { userId: reviewerBase.userId },
    });
    check(
      issuedDev.statusCode === 201 &&
        systemDev.statusCode === 403 &&
        adminDev.statusCode === 403 &&
        (systemDev.json() as JsonObject).error === "dev_session_forbidden" &&
        (adminDev.json() as JsonObject).error === "dev_session_forbidden",
      "the enabled dev issuer serves a normal demo user but refuses system and admin accounts"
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
      const attackerIp = "203.0.113.50";
      const ownerIp = "203.0.113.51";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await lockoutServer.inject({
          method: "POST",
          url: "/v1/auth/login",
          remoteAddress: attackerIp,
          payload: { handle: "demo_signup", password: "wrong password" },
        });
      }
      const locked = await lockoutServer.inject({
        method: "POST",
        url: "/v1/auth/login",
        remoteAddress: attackerIp,
        payload: { handle: "demo_signup", password: demoPassword },
      });
      check(
        locked.statusCode === 401 &&
          (locked.json() as JsonObject).error === "invalid_credentials",
        "two failures from one IP locked that (account, IP) pair, even for the right password"
      );

      const ownerLogin = await lockoutServer.inject({
        method: "POST",
        url: "/v1/auth/login",
        remoteAddress: ownerIp,
        payload: { handle: "demo_signup", password: demoPassword },
      });
      const buckets = await ownerPool.query<{
        ip: string;
        failed_attempts: number;
        locked: boolean;
      }>(
        `SELECT host(ip) AS ip,
                failed_attempts,
                locked_until IS NOT NULL AS locked
           FROM login_failure_buckets
          WHERE user_id = $1
          ORDER BY host(ip)`,
        [signupBody.userId]
      );
      check(
        ownerLogin.statusCode === 200 &&
          buckets.rows.some(
            (row) => row.ip === attackerIp && row.failed_attempts === 2 && row.locked
          ) &&
          buckets.rows.some(
            (row) => row.ip === ownerIp && row.failed_attempts === 0 && !row.locked
          ),
        "the owner still logged in from another IP; the lock is per (account, IP)"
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

    const aliceToken = await issueDirectToken(appPool, aliceBase.userId);
    const bobToken = await issueDirectToken(appPool, bobBase.userId);
    const reviewerToken = await issueDirectToken(appPool, reviewerBase.userId);
    const frenchToken = await issueDirectToken(appPool, frenchBase.userId);
    const alice: DemoUser = { ...aliceBase, token: aliceToken };
    pass("issued direct test sessions for the pre-seeded demo accounts");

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

    const throwaway = await issueDirectToken(appPool, alice.userId);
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

    console.log("\n=== 4. PLAY mode trades without KYC; REAL mode keeps the KYC gate ===\n");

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
      beforeKyc.permission_mode === "play" &&
        beforeKyc.kyc_status === "unverified" &&
        beforeKyc.eligibility === "eligible" &&
        beforeKyc.can_view_market === true &&
        beforeKyc.can_simulate === true &&
        beforeKyc.can_trade === true &&
        beforeKyc.can_deposit === true,
      "PLAY mode lets unverified Alice view, trade, and use the faucet"
    );

    const realBeforeKyc = await evaluatePermissions(appPool, {
      userId: alice.userId,
      marketId: eventMarket,
      mode: "real",
    });
    check(
      realBeforeKyc.can_trade === false &&
        realBeforeKyc.eligibility === "kyc_required" &&
        realBeforeKyc.restriction_reason ===
          "Verify your identity before trading.",
      "direct REAL evaluation still requires KYC for the same account and market"
    );

    const playFaucet = await server.inject({
      method: "POST",
      url: "/v1/ledger/faucet-grants",
      headers: { ...bearer(alice.token), ...idempotency() },
      payload: { amountCents: "500" },
    });
    check(
      playFaucet.statusCode === 201,
      "an unverified faucet grant was accepted in PLAY mode"
    );

    const playOrder = await server.inject({
      method: "POST",
      url: "/v1/orders",
      headers: { ...bearer(alice.token), ...idempotency() },
      payload: placeOrderBody(eventMarket, "YES", 60, "1"),
    });
    check(
      playOrder.statusCode === 201,
      "an unverified order was accepted in PLAY mode"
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

    const realAfterKyc = await evaluatePermissions(appPool, {
      userId: alice.userId,
      marketId: eventMarket,
      mode: "real",
    });
    check(
      realAfterKyc.can_trade === true &&
        realAfterKyc.can_deposit === true &&
        realAfterKyc.eligibility === "eligible",
      "after compliance verification, REAL evaluation permits the US-NV event contract"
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

    console.log(
      "\n=== 5. PLAY ignores state/product policy; REAL enforces it; sanctions deny both ===\n"
    );

    const financialMarket = await openMarket(appPool, {
      productType: "financial_contract",
    });

    const nevadaPlay = await eligibility(server, alice.token, financialMarket);
    check(
      nevadaPlay.permission_mode === "play" &&
        nevadaPlay.residency_region === "NV" &&
        nevadaPlay.eligibility === "eligible" &&
        nevadaPlay.can_trade === true,
      "PLAY permits a US-NV trader to use the financial market"
    );

    const californiaPlay = await eligibility(
      server,
      alice.token,
      financialMarket,
      { "x-praxis-country": "US", "x-praxis-region": "CA" }
    );
    check(
      californiaPlay.permission_mode === "play" &&
        californiaPlay.location_region === "CA" &&
        californiaPlay.can_trade === true,
      "PLAY ignores the trusted US-CA actual location for the same financial market"
    );

    const californiaReal = await evaluatePermissions(appPool, {
      userId: alice.userId,
      marketId: financialMarket,
      mode: "real",
      locationCountry: "US",
      locationRegion: "CA",
    });
    check(
      californiaReal.permission_mode === "real" &&
        californiaReal.effective_region === "CA" &&
        californiaReal.can_trade === false &&
        String(californiaReal.restriction_reason).includes("US-CA"),
      "REAL denies the financial contract from US-CA even for a US-NV resident"
    );

    const nevadaReal = await evaluatePermissions(appPool, {
      userId: alice.userId,
      marketId: financialMarket,
      mode: "real",
    });
    check(
      nevadaReal.can_trade === true &&
        nevadaReal.eligibility === "eligible" &&
        nevadaReal.product_type === "financial_contract",
      "REAL permits Nevada's seeded financial-contract policy"
    );

    const countryOnlyReal = await evaluatePermissions(appPool, {
      userId: alice.userId,
      marketId: eventMarket,
      mode: "real",
      locationCountry: "US",
    });
    check(
      countryOnlyReal.location_country === "US" &&
        countryOnlyReal.location_region === null &&
        countryOnlyReal.effective_region === null &&
        countryOnlyReal.can_trade === false,
      "REAL fails closed for a US country-only location because no state was supplied"
    );

    const countryOnlyPlay = await eligibility(server, alice.token, eventMarket, {
      "x-praxis-country": "US",
    });
    check(
      countryOnlyPlay.permission_mode === "play" &&
        countryOnlyPlay.location_country === "US" &&
        countryOnlyPlay.effective_region === null &&
        countryOnlyPlay.can_trade === true,
      "PLAY does not fail closed on a country-only location because policy is skipped"
    );

    const frenchPlay = await eligibility(
      server,
      frenchToken,
      financialMarket
    );
    check(
      frenchPlay.permission_mode === "play" &&
        frenchPlay.product_type === "financial_contract" &&
        frenchPlay.can_trade === true,
      "PLAY lets a French trader use a financial market with no seeded FR policy"
    );

    const frenchReal = await evaluatePermissions(appPool, {
      userId: frenchBase.userId,
      marketId: financialMarket,
      mode: "real",
    });
    check(
      frenchReal.can_trade === false &&
        frenchReal.product_type === "financial_contract" &&
        String(frenchReal.restriction_reason).includes("FR"),
      "REAL denies the French trader because there is no FR financial-contract policy"
    );

    const locationDenied = await eligibility(server, alice.token, eventMarket, {
      "x-praxis-country": "KP",
    });
    check(
      locationDenied.permission_mode === "play" &&
        locationDenied.can_trade === false &&
        locationDenied.residency_country === "US" &&
        locationDenied.location_country === "KP" &&
        String(locationDenied.restriction_reason).includes("KP"),
      "PLAY denies a sanctioned actual location even though it skips product policy"
    );

    const sanctionedReal = await evaluatePermissions(appPool, {
      userId: alice.userId,
      marketId: eventMarket,
      mode: "real",
      locationCountry: "KP",
    });
    check(
      sanctionedReal.can_trade === false &&
        sanctionedReal.eligibility === "restricted" &&
        String(sanctionedReal.restriction_reason).includes("KP"),
      "REAL also denies the sanctioned actual location"
    );

    const sanctionedResident = await createDemoUser(appPool, {
      label: "sanctioned",
      residencyCountry: "KP",
      residencyRegion: null,
    });
    const sanctionedResidentPlay = await evaluatePermissions(appPool, {
      userId: sanctionedResident.userId,
      marketId: eventMarket,
      mode: "play",
    });
    const sanctionedResidentReal = await evaluatePermissions(appPool, {
      userId: sanctionedResident.userId,
      marketId: eventMarket,
      mode: "real",
    });
    check(
      sanctionedResidentPlay.can_trade === false &&
        sanctionedResidentPlay.can_deposit === false &&
        sanctionedResidentReal.can_trade === false &&
        String(sanctionedResidentPlay.restriction_reason).includes("KP") &&
        String(sanctionedResidentReal.restriction_reason).includes("KP"),
      "a sanctioned-country resident is denied trade and deposit in both PLAY and REAL"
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

    const systemToken = await issueDirectToken(appPool, SYSTEM_USER_ID);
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
    "\nDEMO PASSED: first-party auth, opt-in dev sessions, the PLAY/REAL permission split, sanctions, per-(account, IP) lockout, visibility, restrictions, total executed notional, and permanent real-money denial are server-authoritative.\n"
  );
}

await main();
